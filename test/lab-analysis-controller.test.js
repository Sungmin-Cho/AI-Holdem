// The tab of a tournament's analysis on the solver lab page (#545 PR-B): what it asks the service, when, and what of the answers it
// keeps. The page is the real one on a small DOM (test/helpers/lab-page-harness.mjs), against a scripted service whose answers have the
// shapes of tools/lab-service.js. What the screen says of a record is test/lab-analysis-page.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANALYSIS_FOUND_KO, ANALYSIS_LIVE_KO, ANALYSIS_NONE_KO, ANALYSIS_STALLED_KO, ANALYSIS_STOP_SENT_KO, ANALYSIS_UNKNOWN_KO, ANALYSIS_UNSEEN_KO, ANALYSIS_UNSURE_KO } from '../server/drill-public/lab-format.js';
import { GAMES, allOf, analysisService, analysisTab, gameRow, recordOf, running } from './helpers/lab-analysis-page.mjs';
import { PRESETS, flopSpot, open, riverThenFlopForm, stoppedFlop } from './helpers/lab-page-harness.mjs';
import { solvedRow } from './helpers/lab-analysis-rows.mjs';

const [A, B, C] = GAMES;
const rows = (...losses) => losses.map((loss, k) => solvedRow({ hand: k + 1, at: k + 1, loss, best: 'bet' }));
/** A service with records of the first two games, told apart by their sums (1.5 and 2.5). */
const recorded = (options) => { const svc = analysisService(options); svc.an.records = { [A]: recordOf(A, rows(1.5)), [B]: recordOf(B, rows(2.5)) }; svc.an.all = allOf(rows(1.5, 2.5), [{ gameId: A }, { gameId: B }]); return svc; };
const HELD = { ok: false, code: 'CONNECTION' };

test('whether the service analyses tournaments is asked once, of a service with a play record only, and a service that does not say so has no such tab', async (t) => {
  const page = await analysisTab(t, { tab: false });
  assert.deepEqual(page.svc.requests.map(({ route }) => route), ['/api/lab/presets', '/api/health']);
  assert.equal(page.$('tab-analysis').hidden, false);
  for (const options of [{ capabilities: undefined }, { capabilities: { labAnalysis: 3 } }, { capabilities: { labAnalysis: true } }, { capabilities: { solverLab: 1 } }, { answers: { '/api/health': () => ({ ok: false, code: 'CONNECTION' }) } }]) {
    const svc = analysisService(options);
    if (options.capabilities === undefined && !options.answers) svc.answers['/api/health'] = () => ({ ok: true });
    const other = await analysisTab(t, { svc, tab: false });
    assert.deepEqual([other.$('tab-analysis').hidden, other.svc.requests.length, other.status()], [true, 2, ''], JSON.stringify(options));
  }
  // (1: a service of before the prizes, whose answers the page reads as well.)
  assert.equal((await analysisTab(t, { svc: analysisService({ capabilities: { labAnalysis: 1 } }), tab: false })).$('tab-analysis').hidden, false);
  const bare = await analysisTab(t, { svc: analysisService({ presets: { ...PRESETS, replay: false } }), tab: false });
  assert.deepEqual([bare.svc.requests.map(({ route }) => route), bare.$('tab-analysis').hidden], [['/api/lab/presets'], true]);
  const refused = await analysisTab(t, { svc: analysisService({ answers: { '/api/health': () => ({ ok: false, code: 'UNAUTHORIZED' }) } }), tab: false });
  assert.deepEqual([refused.$('tab-analysis').hidden, refused.controller.state.error], [true, 'UNAUTHORIZED']);
});

test('a study service of an earlier version, which serves this page from the disk: no such tab, whatever its health has or lacks, and the lab works as it did', async (t) => {
  const inherited = { study: true, playReport: 1, replayLibrary: 1, solverLab: 1, pushFoldLab: 1, labViews: 1 };
  for (const [name, health] of Object.entries({
    'the version before': { ok: true, protocolVersion: 1, capabilities: inherited },
    'one without capabilities': { ok: true, protocolVersion: 1 },
    'one with none of them': { ok: true, protocolVersion: 1, capabilities: null },
    'one that has no such route': { ok: false, code: 'NOT_FOUND' },
  })) {
    const page = await open(t, { svc: analysisService({ answers: { '/api/health': () => health } }), search: `?analysis=${A}` });
    assert.deepEqual([page.$('tab-analysis').hidden, page.controller.state.mode, page.controller.state.error, page.status()], [true, 'spot', null, ''], name);
    await riverThenFlopForm(page);
    assert.equal(page.controller.state.solve.solveId, 'solve-1', name);
    assert.deepEqual(page.svc.asked(), [], `${name}: it is asked for no analysis`);
  }
});

test('opening the tab lists the finished tournaments and asks nothing of the lab: no value is read and nothing is started', async (t) => {
  const svc = recorded();
  svc.an.games = [gameRow('99999999-9999-4999-8999-999999999999', { status: 'active' }), gameRow(A), gameRow('88888888-8888-4888-8888-888888888888', { mode: 'cash' }), gameRow(B),
    { ...gameRow('77777777-7777-4777-8777-777777777777'), mode: null, status: 'unavailable', unavailableCode: 'REPLAY_UNAVAILABLE' }];
  const page = await analysisTab(t, { svc });
  assert.deepEqual(page.an().games.map(({ gameId }) => gameId), [A, B]);
  assert.deepEqual([page.an().gameId, page.$('an-games').value, page.$('an-more').hidden], [A, A, true]);
  assert.deepEqual(svc.asked(), []);
  assert.equal(page.minutes(), 0, 'the list is not the lab’s: no minute of its own');
  // The list stays as the tab is left and opened again; it is not read again.
  await page.controller.setMode('spot');
  await page.controller.setMode('analysis');
  await page.settled();
  assert.deepEqual([svc.sent('/api/replays/games').length, svc.asked()], [1, []]);
});

test('a longer list is read page by page, each game once; a page that cannot be read is asked for again, of half as many games where they were too much', async (t) => {
  const svc = analysisService();
  const id = (k) => `${String(k).padStart(8, '0')}-0000-4000-8000-000000000000`;
  svc.an.games = Array.from({ length: 60 }, (_, k) => gameRow(id(k), k < 25 ? { mode: 'cash' } : {}));
  const page = await analysisTab(t, { svc });
  assert.deepEqual([page.an().games, page.an().gameId, page.$('an-more').hidden, page.$('an-start').disabled], [[], null, false, true]);
  assert.match(page.$('an-list').textContent, /여기까지는 끝난 토너먼트가 없습니다/);
  // (A game finished meanwhile moves the rest down: the last one of the page before comes again.)
  await page.controller.anMoreGames();
  svc.an.games.unshift(gameRow(id(99), { mode: 'cash' }));
  svc.refusals['/api/replays/games'] = { ok: false, code: 'REPLAY_LIMIT_EXCEEDED' };
  page.$('an-more').click();
  await page.settled();
  assert.deepEqual([page.an().games.length, page.an().listError, page.$('an-more').textContent], [25, 'REPLAY_LIMIT_EXCEEDED', '줄여서 다시 읽기']);
  page.$('an-more').click();
  await page.settled();
  assert.deepEqual(svc.sent('/api/replays/games').map(({ search }) => search), ['offset=0&limit=25', 'offset=25&limit=25', 'offset=50&limit=25', 'offset=50&limit=12']);
  assert.deepEqual([page.an().games.length, new Set(page.an().games.map(({ gameId }) => gameId)).size, page.an().next, page.$('an-more').hidden], [35, 35, null, true]);
  const asked = svc.requests.length;
  await page.controller.anMoreGames();
  assert.equal(svc.requests.length, asked, 'there is no more');
  // One at a time is as few as there are: the list is asked for again, and no fewer are promised.
  const none = await analysisTab(t, { svc: analysisService({ answers: { '/api/replays/games': () => ({ ok: false, code: 'REPLAY_LIMIT_EXCEEDED' }) } }) });
  const said = [];
  for (let k = 0; k < 6; k += 1) { said.push(none.$('an-more').textContent); none.$('an-more').click(); await none.settled(); }
  assert.deepEqual(none.svc.sent('/api/replays/games').map(({ search }) => search.split('limit=')[1]), ['25', '12', '6', '3', '1', '1', '1']);
  assert.deepEqual(said, [...Array(4).fill('줄여서 다시 읽기'), '목록 다시 읽기', '목록 다시 읽기']);
  // Nor by a click that waits its turn: what the button says is what the next one does.
  const slow = await analysisTab(t, { svc: analysisService({ answers: { '/api/replays/games': () => ({ ok: false, code: 'REPLAY_LIMIT_EXCEEDED' }) } }) });
  for (let k = 0; k < 3; k += 1) { slow.$('an-more').click(); await slow.settled(); }
  const all = slow.svc.hold('/api/lab/analyses');
  slow.$('an-all').click();
  await all.reached;
  assert.equal(slow.$('an-more').textContent, '줄여서 다시 읽기');
  slow.$('an-more').click();
  assert.deepEqual([slow.an().limit, slow.$('an-more').textContent], [1, '목록 다시 읽기']);
  all.go();
  await slow.settled();
  // A connection that is lost: said beside the list, and the list can be asked for again.
  const lost = await analysisTab(t, { svc: analysisService({ answers: { '/api/replays/games': (_b, _q, s, base) => { s.lists = (s.lists ?? 0) + 1; return s.lists === 1 ? HELD : { ok: true, games: s.an.games, nextOffset: null }; } } }) });
  assert.deepEqual([lost.an().games, lost.$('an-more').textContent], [null, '목록 다시 읽기']);
  assert.notEqual(lost.$('an-list').textContent, '');
  lost.$('an-more').click();
  await lost.settled();
  assert.deepEqual([lost.an().games.length, lost.$('an-list').textContent], [3, '']);
});

test('an analysis is started once, looked at every second and told as it goes; its end is told and no value is read for it', async (t) => {
  const page = await analysisTab(t, { svc: recorded() });
  const { svc } = page;
  await page.start();
  assert.deepEqual(svc.sent('/api/lab/analysis-start').map(({ body }) => body), [{ gameId: A }]);
  assert.match(page.runLine(), /^게임 11111111|^2026/);
  assert.match(page.runLine(), /분석 중 · 결정 0\/10개/);
  assert.deepEqual([page.$('an-start').disabled, page.$('an-stop').hidden, page.$('an-stop').disabled], [true, false, false]);
  await page.controller.anStart(B);
  assert.equal(svc.sent('/api/lab/analysis-start').length, 1, 'there is one at a time');
  svc.an.at(4, { current: { id: '7:12', street: 'turn', kind: 'postflop' } });
  const minutes = page.minutes();
  await page.poll();
  assert.match(page.runLine(), /결정 4\/10개 · 지금 턴 결정을 풀고 있습니다$/);
  assert.equal(page.minutes(), minutes + 1, 'what the gate let through may be shown for a minute');
  svc.an.end('done', null, { done: 10 });
  await page.poll();
  assert.match(page.runLine(), /분석이 끝났습니다\. 결정 10\/10개까지/);
  assert.deepEqual([page.live().length, page.$('an-stop').hidden, page.$('an-start').disabled], [0, true, false]);
  assert.equal(svc.values(), 0);
  // How it ended stays until something else is started; what was read of it is beside it.
  const looks = svc.sent('/api/lab/analysis-run').length;
  await page.read();
  assert.match(page.runLine(), /분석이 끝났습니다/);
  assert.deepEqual([page.an().record.gameId, svc.sent('/api/lab/analysis-run').length], [A, looks], 'one that is over is not looked at');
  await page.start();
  assert.match(page.runLine(), /분석 중/);
  assert.equal(page.an().record.gameId, A, 'the values on screen stay as another run of it begins');
});

test('what was read comes off with the minute, a lock, a hidden page and another tab, and none of it is read again unasked', async (t) => {
  for (const [name, off, on] of [
    ['minute', (page) => page.endMinute(), (page) => page.checkGate()],
    ['hidden', (page) => page.hide(), (page) => page.back()],
    ['lock', async (page) => { page.svc.locked = 'GRID_LOCKED'; page.checkGate(); await page.settled(); }, (page) => { page.svc.locked = null; page.checkGate(); }],
    ['tab', (page) => page.controller.setMode('spot'), (page) => page.controller.setMode('analysis')],
  ]) {
    for (const what of ['record', 'all']) {
      const page = await analysisTab(t, { svc: recorded() });
      await page.start();
      page.$(what === 'record' ? 'an-read' : 'an-all').click();
      await page.settled();
      assert.ok(page.an()[what], `${name}: ${what} was read`);
      assert.match(page.view(), what === 'record' ? /1\.5BB/ : /4BB/);
      const values = page.svc.values();
      const looks = page.svc.sent('/api/lab/analysis-run').length;
      await off(page);
      assert.deepEqual([page.an().record, page.an().all, page.an().ended, page.an().run.seen], [null, null, null, null], name);
      assert.doesNotMatch(page.view(), /BB/, name);
      assert.equal(page.live().length, 0, `${name}: nothing is looked at meanwhile`);
      assert.doesNotMatch(page.runLine(), /\d\/\d/, name);
      await page.settled();
      await on(page);
      await page.settled();
      assert.deepEqual([page.an().record, page.an().all, page.svc.values()], [null, null, values], `${name}: no value is read by the page itself`);
      assert.equal(page.svc.sent('/api/lab/analysis-run').length, looks + 1, `${name}: where the run stands is asked once`);
      assert.match(page.runLine(), /분석 중 · 결정 0\/10개/, name);
      assert.equal(page.live().length, 1, name);
    }
  }
});

test('an answer that comes after its content was taken off is not shown: a hidden page, another tab, another game, a later reading', async (t) => {
  const cases = [
    ['hidden', (page) => page.hide()],
    ['tab', (page) => page.controller.setMode('spot')],
    ['game', (page) => page.pick('an-games', B)],
    ['reading', (page) => { assert.equal(page.$('an-all').disabled, true); return page.controller.anReadAll(); }],
  ];
  for (const [name, change] of cases) {
    const page = await analysisTab(t, { svc: recorded() });
    const hold = page.svc.hold('/api/lab/analysis');
    page.$('an-read').click();
    await hold.reached;
    void change(page);
    hold.go();
    await page.settled();
    assert.equal(page.an().record, null, name);
    assert.doesNotMatch(page.views.join('\n'), /1\.5BB/, `${name}: it was never on screen`);
    if (name === 'reading') assert.match(page.view(), /4BB/, 'the later one is');
    if (name === 'game') assert.deepEqual([page.an().gameId, page.an().reading], [B, false]);
  }
  // The same of a look at a run.
  const page = await running(t);
  const hold = page.svc.hold('/api/lab/analysis-run');
  page.svc.an.at(8);
  await page.poll({ wait: false });
  await hold.reached;
  page.hide();
  hold.go();
  await page.settled();
  assert.equal(page.an().run.seen, null);
  assert.equal(page.runLine(), ANALYSIS_UNSEEN_KO);
  assert.equal(page.live().length, 0);
});

test('an answer that says an analysis of the game goes on makes it this page’s to stop, even where its values may not be shown any more', async (t) => {
  for (const late of [false, true]) {
    const svc = recorded();
    svc.an.begin(A);
    const page = await analysisTab(t, { svc });
    assert.equal(page.an().run, null, 'the page does not know of it');
    const hold = svc.hold('/api/lab/analysis');
    page.$('an-read').click();
    await hold.reached;
    if (late) page.pick('an-games', B);
    hold.go();
    await page.settled();
    assert.equal(page.an().run.id, svc.an.run.id);
    assert.equal(page.an().record === null, late);
    assert.match(page.runLine(), /분석 중/);
    page.$('an-stop').click();
    await page.settled();
    assert.deepEqual(svc.sent('/api/lab/analysis-stop').map(({ body }) => body), [{ solveId: 'flop-run-1' }]);
    assert.match(page.runLine(), /중단/);
    assert.equal(page.an().run, null);
  }
});

test('a start that finds another solve in its place says so and starts nothing; the user’s word names that solve and that game', async (t) => {
  const svc = recorded();
  svc.an.holder = { solveId: 'pf-7' };
  const page = await analysisTab(t, { svc });
  await page.start();
  assert.deepEqual(page.an().occupied, { id: 'pf-7', gameId: A });
  assert.equal(page.an().run, null);
  assert.match(page.view(), /열려 있는 풀이가 있습니다/);
  // (Another game chosen: the offer was for the first one.)
  page.pick('an-games', B);
  assert.equal(page.an().occupied, null);
  assert.doesNotMatch(page.view(), /열려 있는 풀이/);
  await page.start();
  page.press('그 풀이를 닫고 분석 시작');
  await page.settled();
  assert.deepEqual(svc.sent('/api/lab/analysis-start').map(({ body }) => body), [{ gameId: A }, { gameId: B }, { gameId: B, replace: 'pf-7' }]);
  assert.match(page.runLine(), /분석 중/);
  assert.equal(page.an().occupied, null);
});

test('a start that finds an analysis going on takes that one up: it is told, looked at and can be stopped, and no second one is started', async (t) => {
  const svc = recorded();
  svc.an.begin(C);
  const page = await analysisTab(t, { svc });
  await page.start();
  assert.deepEqual([page.an().run.id, page.an().run.gameId, page.an().occupied], ['flop-run-1', C, null]);
  assert.match(page.view(), new RegExp(ANALYSIS_FOUND_KO));
  assert.match(page.runLine(), /분석 중/);
  assert.equal(page.svc.sent('/api/lab/analysis-start').length, 1);
  // Its end takes the notice off with it.
  svc.an.end('done', null, { done: 10 });
  await page.poll();
  assert.doesNotMatch(page.view(), new RegExp(ANALYSIS_FOUND_KO));
});

test('a start whose answer never came is told as not known; asked again, the one that did start is found', async (t) => {
  const page = await analysisTab(t, { svc: recorded() });
  const { svc } = page;
  svc.answerWith = HELD;
  const hold = svc.hold('/api/lab/analysis-start');
  page.$('an-start').click();
  await hold.reached;
  hold.go();
  await page.settled();
  assert.match(page.view(), new RegExp(ANALYSIS_UNSURE_KO));
  assert.deepEqual([page.an().run, page.an().starting, svc.an.run.state], [null, false, 'running']);
  await page.start();
  assert.equal(page.an().run.id, svc.an.run.id);
  assert.match(page.view(), new RegExp(ANALYSIS_FOUND_KO));
});

test('a refusal is said in its own words, and one that came through the gate comes off with the content', async (t) => {
  for (const [code, text, content] of [['LAB_ANALYSIS_TOO_LARGE', /2,000개/, true], ['LAB_ANALYSIS_NEWER', /더 새 버전/, true], ['REPLAY_NOT_FOUND', /기록을 찾을 수 없습니다/, true], ['LOCKED', /./, false], ['LAB_BUSY', /./, false]]) {
    for (const route of ['/api/lab/analysis-start', '/api/lab/analysis']) {
      const page = await analysisTab(t, { svc: recorded() });
      page.svc.refusals[route] = { ok: false, code };
      const minutes = page.minutes();
      if (route.endsWith('start')) await page.start(); else await page.read();
      assert.deepEqual([page.an().error, page.an().run, page.an().record], [code, null, null]);
      assert.match(page.view(), text, code);
      assert.equal(page.minutes(), minutes + (content ? 1 : 0), `${code}: a minute for what the gate let through`);
      page.hide();
      assert.equal(page.an().error, null, code);
    }
  }
});

test('a measurement run that is open: whatever the tab asks, nothing of it is shown, and the values that were go', async (t) => {
  for (const id of ['an-read', 'an-all', 'an-start']) {
    const page = await analysisTab(t, { svc: recorded() });
    await page.read();
    assert.match(page.view(), /1\.5BB/);
    page.svc.locked = 'GRID_LOCKED';
    page.$(id).click();
    await page.settled();
    assert.deepEqual([page.controller.state.locked, page.an().record, page.an().all, page.an().run, page.an().error], [true, null, null, null, null], id);
    assert.doesNotMatch(page.view(), /BB/, id);
    assert.deepEqual([page.$('an-read').disabled, page.$('an-all').disabled, page.$('an-start').disabled], [true, true, true], id);
    const asked = page.svc.asked().length;
    page.svc.locked = null;
    page.checkGate();
    await page.settled();
    assert.deepEqual([page.controller.state.locked, page.svc.asked().length, page.$('an-read').disabled], [false, asked, false], `${id}: nothing is asked again by itself`);
  }
});

test('an analysis that started is this page’s to stop and holds the place, however late the page hears of it', async (t) => {
  for (const [name, change] of [['tab', (page) => page.controller.setMode('spot')], ['hidden', (page) => page.hide()]]) {
    const page = await analysisTab(t, { svc: recorded() });
    const hold = page.svc.hold('/api/lab/analysis-start');
    page.$('an-start').click();
    await hold.reached;
    void change(page);
    hold.go();
    await page.settled();
    assert.deepEqual([page.an().run.id, page.an().run.seen, page.live().length], ['flop-run-1', null, 0], name);
    if (name === 'hidden') { assert.equal(page.runLine(), ANALYSIS_UNSEEN_KO); page.back(); } else await page.controller.setMode('analysis');
    await page.settled();
    assert.match(page.runLine(), /분석 중/, name);
  }
});

test('the place an analysis takes was another solve’s of this page: that one is gone from its own tab, with its values', async (t) => {
  for (const make of [riverThenFlopForm, stoppedFlop]) {
    const page = await open(t, { svc: analysisService() });
    await make(page);
    const { solveId } = page.controller.state.solve;
    page.svc.an.holder = { solveId };
    await page.controller.setMode('analysis');
    await page.settled();
    page.$('an-start').click();
    await page.settled();
    assert.equal(page.controller.state.an.occupied.id, solveId, 'the page’s own solve is not closed unasked');
    assert.equal(page.controller.state.solve.solveId, solveId);
    page.press('그 풀이를 닫고 분석 시작');
    await page.settled();
    assert.deepEqual([page.controller.state.solve, page.controller.state.detail, page.controller.state.an.run.id], [null, null, 'flop-run-1']);
    const asked = page.svc.requests.length;
    await page.controller.setMode('spot');
    await page.settled();
    assert.equal(page.$('lab-view').querySelectorAll('.lab-node').length, 0, 'no node of it on screen');
    assert.equal(page.svc.requests.slice(asked).filter(({ route }) => route === '/api/lab/node').length, 0);
  }
});

test('a stop names the run its button was drawn for, works through a lock and a cover, and is told once it may be', async (t) => {
  for (const [name, off, on] of [
    ['lock', async (page) => { page.svc.locked = 'GRID_LOCKED'; page.checkGate(); await page.settled(); }, (page) => { page.svc.locked = null; page.checkGate(); }],
    ['hidden', (page) => page.hide(), (page) => page.back()],
  ]) {
    const page = await running(t);
    await off(page);
    assert.deepEqual([page.$('an-stop').hidden, page.$('an-stop').disabled, page.runLine()], [false, false, ANALYSIS_UNSEEN_KO], name);
    page.$('an-stop').click();
    await page.settled();
    assert.equal(page.svc.an.run.state, 'stopped', name);
    assert.deepEqual([page.runLine(), page.live().length], [ANALYSIS_STOP_SENT_KO, 0], name);
    assert.equal(page.svc.sent('/api/lab/analysis-run').length, 1, `${name}: where it stands is not asked while it may not be shown`);
    await on(page);
    await page.settled();
    assert.match(page.runLine(), /결정 3\/10개까지/, name);
    assert.deepEqual([page.an().run, page.live().length], [null, 0], name);
    assert.equal(page.svc.sent('/api/lab/analysis-run').length, 2, name);
  }
});

test('a stop the service could not answer: busy, it is looked at again; the measurement run it met takes the content off; lost, it can be asked again', async (t) => {
  const busy = await running(t);
  busy.svc.refusals['/api/lab/analysis-stop'] = { ok: false, code: 'LOCKED' };
  busy.svc.an.end('stopped', 'USER');
  busy.$('an-stop').click();
  await busy.settled();
  assert.equal(busy.runLine(), ANALYSIS_STOP_SENT_KO);
  await busy.poll();
  assert.match(busy.runLine(), /결정 3\/10개까지/, 'the look that was due says how it ended');
  assert.equal(busy.an().run, null);

  // Busy, and the tab is left as it is said: nothing is looked at from there, and once as the tab is back.
  const left = await running(t);
  left.svc.refusals['/api/lab/analysis-stop'] = { ok: false, code: 'LOCKED' };
  const hold = left.svc.hold('/api/lab/analysis-stop');
  left.$('an-stop').click();
  await hold.reached;
  const gone = left.controller.setMode('spot');
  hold.go();
  await gone;
  await left.settled();
  assert.deepEqual([left.an().run.stopSent, left.live().length, left.svc.sent('/api/lab/analysis-run').length], [true, 0, 1]);
  await left.controller.setMode('analysis');
  await left.settled();
  assert.equal(left.svc.sent('/api/lab/analysis-run').length, 2);
  assert.equal(left.svc.values(), 0);

  const locked = await running(t, { svc: recorded() });
  await locked.read();
  locked.svc.locked = 'GRID_LOCKED';
  locked.$('an-stop').click();
  await locked.settled();
  assert.deepEqual([locked.an().record, locked.controller.state.locked, locked.runLine()], [null, true, ANALYSIS_STOP_SENT_KO]);
  assert.doesNotMatch(locked.view(), /BB/);

  const lost = await running(t);
  lost.svc.refusals['/api/lab/analysis-stop'] = HELD;
  lost.$('an-stop').click();
  await lost.settled();
  assert.deepEqual([lost.an().run.stopSent, lost.$('an-stop').disabled, lost.svc.an.run.state], [false, false, 'running'], 'nothing is said to have been asked');
  lost.$('an-stop').click();
  await lost.settled();
  assert.equal(lost.svc.an.run.state, 'stopped');
});

test('a run the service no longer knows is told as such, once; a lost connection stops the looks until the user asks', async (t) => {
  const unknown = await running(t);
  unknown.svc.an.run = null;
  await unknown.poll();
  assert.match(unknown.runLine(), new RegExp(ANALYSIS_UNKNOWN_KO));
  assert.deepEqual([unknown.an().run, unknown.live().length, unknown.svc.values()], [null, 0, 0]);

  const lost = await running(t);
  lost.svc.refusals['/api/lab/analysis-run'] = HELD;
  await lost.poll();
  assert.equal(lost.live().length, 0);
  assert.equal(lost.an().stalled, true);
  assert.equal(lost.$('an-recheck').hidden, false);
  lost.svc.an.at(6);
  lost.$('an-recheck').click();
  await lost.settled();
  assert.match(lost.runLine(), /6\/10개/);
  assert.deepEqual([lost.live().length, lost.$('an-recheck').hidden], [1, true]);

  // A run not yet heard of, and no connection: what is said is that it could not be looked at.
  const unseen = await running(t);
  unseen.hide();
  unseen.svc.refusals['/api/lab/analysis-run'] = HELD;
  unseen.back();
  await unseen.settled();
  assert.equal(unseen.runLine(), ANALYSIS_STALLED_KO);

  // Busy: it is asked again by itself.
  const busy = await running(t);
  busy.svc.refusals['/api/lab/analysis-run'] = { ok: false, code: 'LOCKED' };
  await busy.poll();
  assert.match(busy.runLine(), /3\/10개/);
  busy.svc.an.at(5);
  await busy.poll();
  assert.match(busy.runLine(), /5\/10개/);
});

test('what is asked of a run that is over says nothing of the one that followed it', async (t) => {
  // A look at the first is on its way while a second is found.
  for (const answered of [true, false]) {
    const page = await running(t, { svc: recorded() });
    const { svc } = page;
    const look = svc.hold('/api/lab/analysis-run', { answered });
    await page.poll({ wait: false });
    await look.reached;
    svc.an.end('done', null, { done: 10 });
    svc.an.begin(B);
    svc.an.at(2);
    page.pick('an-games', B);
    page.$('an-read').click();
    look.go();
    await page.settled();
    assert.deepEqual([page.an().run?.id, page.an().record?.gameId], ['flop-run-2', B], `answered ${answered}`);
    assert.match(page.runLine(), /2\/10개/);
    assert.equal(page.live().length, 1, 'one look is due');
    // A stop of the first one's button does nothing to the second.
    await page.controller.anStop('flop-run-1');
    assert.equal(svc.sent('/api/lab/analysis-stop').length, 0);
  }
});

test('a button left on screen by a paint that failed stops the run it was drawn for and no other', async (t) => {
  const page = await running(t, { svc: recorded() });
  const { svc } = page;
  const mend = page.breakPaint('solve-line');
  svc.an.end('done', null, { done: 10 });
  svc.an.begin(B);
  await page.poll();
  await page.controller.anRead(B);
  await page.settled();
  assert.equal(page.an().run.id, 'flop-run-2');
  assert.equal(page.$('an-stop').dataset.run, 'flop-run-1', 'the paint did fail');
  page.$('an-stop').click();
  assert.equal(page.an().stopping, false, 'the second one can be stopped meanwhile');
  await page.settled();
  assert.deepEqual([svc.sent('/api/lab/analysis-stop').length, svc.an.run.state], [0, 'running']);
  mend();
  page.$('an-stop').click();
  await page.settled();
  assert.deepEqual(svc.sent('/api/lab/analysis-stop').map(({ body }) => body), [{ solveId: 'flop-run-2' }]);
});

test('nor does one that a paint left halfway: it is of the new run only once the whole of it is painted', async (t) => {
  const page = await running(t, { svc: recorded() });
  const { svc } = page;
  const button = page.$('an-stop');
  let broken = true;
  Object.defineProperty(button, 'hidden', { configurable: true, get: () => false, set: () => { if (broken) throw new Error('a paint that fails'); } });
  svc.an.end('done', null, { done: 10 });
  svc.an.begin(B);
  await page.controller.anRead(B);
  await page.settled();
  assert.deepEqual([page.an().run.id, button.dataset.run], ['flop-run-2', 'flop-run-1'], 'the paint did fail');
  button.click();
  await page.settled();
  assert.deepEqual([svc.sent('/api/lab/analysis-stop').length, svc.an.run.state], [0, 'running']);
  broken = false;
  page.clearPaintErrors();
  page.controller.repaint();
  assert.equal(button.dataset.run, 'flop-run-2');
});

test('a refused authorization empties the tab, the list of games too, and nothing more is asked', async (t) => {
  for (const [route, act] of [['/api/lab/analysis', (page) => page.$('an-read').click()], ['/api/lab/analyses', (page) => page.$('an-all').click()], ['/api/lab/analysis-stop', (page) => page.$('an-stop').click()],
    ['/api/lab/analysis-run', (page) => page.poll()], ['/api/replays/games', (page) => { page.an().next = 25; return page.controller.anMoreGames(); }]]) {
    const page = await running(t, { svc: recorded() });
    await page.read();
    page.svc.refusals[route] = { ok: false, code: 'UNAUTHORIZED' };
    await act(page);
    await page.settled();
    const an = page.an();
    assert.deepEqual([an.record, an.games, an.gameId, an.run, an.ended, an.error, page.live().length], [null, null, null, null, null, null, 0], route);
    assert.doesNotMatch(page.view(), /BB/, route);
    assert.deepEqual([page.$('an-games').children.length, page.runLine(), page.$('an-stop').hidden], [0, '', true], route);
    const asked = page.svc.requests.length;
    page.$('an-read').click(); page.$('an-all').click(); page.$('an-start').click();
    await page.controller.anRead(A);
    await page.controller.anStart(A);
    await page.settled();
    assert.equal(page.svc.requests.length, asked, `${route}: nothing more is asked`);
  }
});

test('a page that is left asks nothing more and keeps nothing', async (t) => {
  const page = await running(t, { svc: recorded() });
  await page.read();
  const hold = page.svc.hold('/api/lab/analysis-run');
  await page.poll({ wait: false });
  await hold.reached;
  page.doc.defaultView.fire('pagehide', { persisted: false });
  hold.go();
  await page.settled();
  assert.deepEqual([page.an().record, page.an().run, page.an().games, page.live().length], [null, null, null, 0]);
});

test('an analysis in the place of a postflop, a push/fold or a preflop solve: the box says what goes on, its button names that run, and its end takes the box off', async (t) => {
  const presets = { ...PRESETS, preflop: { seats: { min: 2, max: 9 }, stacksBb: { min: 15, max: 100 }, ante: { min: 10, max: 100 }, deadlines: { headsUp: 60_000, more: 480_000, graceMs: 60_000 } } };
  const holding = (_body, _query, { an }) => ({ ok: false, code: 'LAB_OCCUPIED', solve: an.holder });
  const answers = { '/api/lab/pushfold-solve': holding, '/api/lab/preflop-solve': holding, '/api/lab/solve': (body, query, s, base) => (body !== undefined && s.an.holder && body.replace !== s.an.holder.solveId ? holding(body, query, s) : base(body, query)) };
  const tabs = [
    ['spot', async (page) => { page.pick('f-street', 'river'); page.$('spot-form').dispatch('submit'); await page.settled(); }, (page) => page.controller.state.occupied?.solveId, '/api/lab/solve'],
    ['pushfold', async (page) => { page.$('pf-form').dispatch('submit'); await page.settled(); }, (page) => page.controller.state.pf.occupied?.id, '/api/lab/pushfold-solve'],
    ['preflop', async (page) => { page.$('pre-form').dispatch('submit'); await page.settled(); }, (page) => page.controller.state.pre.occupied?.id, '/api/lab/preflop-solve'],
  ];
  for (const [mode, ask, held, route] of tabs) {
    const page = await running(t, { svc: analysisService({ presets, answers }) });
    await page.controller.setMode(mode);
    await page.settled();
    await ask(page);
    assert.equal(held(page), 'flop-run-1', mode);
    const said = mode === 'spot' ? page.$('occupied-text').textContent : page.view();
    assert.ok(said.includes(ANALYSIS_LIVE_KO), mode);
    assert.doesNotMatch(said, /다른 창에서 연 풀이|열려 있는 풀이가 있습니다/, mode);
    const press = () => { if (mode === 'spot') page.$('occupied-replace').click(); else page.press('분석을 멈추고 풀기'); };
    if (mode === 'spot') assert.equal(page.$('occupied-replace').textContent, '분석을 멈추고 풀기');
    press();
    await page.settled();
    assert.equal(page.svc.sent(route, 'POST').at(-1).body.replace, 'flop-run-1', mode);

    // Its end, heard of on its own tab, takes the offer off this one.
    const over = await running(t, { svc: analysisService({ presets, answers }) });
    await over.controller.setMode(mode);
    await over.settled();
    await ask(over);
    assert.equal(held(over), 'flop-run-1', mode);
    over.svc.an.end('done', null, { done: 10 });
    const kept = mode === 'spot';
    await over.controller.setMode('analysis');
    await over.settled();
    if (kept) assert.equal(held(over), undefined, `${mode}: nobody holds the place`);
    assert.equal(over.an().run, null);
    await over.controller.setMode(mode);
    await over.settled();
    assert.equal(held(over), undefined, mode);
  }
});

test('the box of a postflop start left on screen by a paint that failed names the solve it was drawn for', async (t) => {
  const page = await open(t, { svc: analysisService({ answers: { '/api/lab/solve': (body, query, s, base) => (body !== undefined && s.an.holder && body.replace !== s.an.holder.solveId ? { ok: false, code: 'LAB_OCCUPIED', solve: s.an.holder } : base(body, query)) } }) });
  const { svc } = page;
  svc.an.holder = { solveId: 'pf-1' };
  page.pick('f-street', 'river');
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.deepEqual([page.controller.state.occupied.solveId, page.$('occupied').hidden, page.$('occupied-replace').textContent], ['pf-1', false, '그 풀이를 닫고 풀기']);
  const mend = page.breakPaint('solve-line');
  svc.an.begin(A);
  await page.controller.solve();
  await page.settled();
  assert.equal(page.controller.state.occupied.solveId, 'flop-run-1');
  page.$('occupied-replace').click();
  await page.settled();
  assert.equal(svc.sent('/api/lab/solve', 'POST').at(-1).body.replace, 'pf-1', 'not the analysis: nobody was asked about it');
  assert.equal(svc.an.run.state, 'running');
  mend();
  assert.equal(page.$('occupied-replace').dataset.solve, 'flop-run-1');
});

test('the box of a postflop start is changed as one: wherever a paint of it fails, no button closes what its words do not name', async (t) => {
  const base = { '/api/lab/solve': (body, query, s, solve) => (body !== undefined && s.an.holder && body.replace !== s.an.holder.solveId ? { ok: false, code: 'LAB_OCCUPIED', solve: s.an.holder } : solve(body, query, s)) };
  for (const [name, node, key] of [['the words', 'occupied-text', 'textContent'], ['the label', 'occupied-replace', 'textContent'], ['the box', 'occupied', 'hidden']]) {
    const page = await open(t, { svc: analysisService({ answers: base }) });
    const { svc } = page;
    svc.an.holder = { solveId: 'pf-1' };
    page.pick('f-street', 'river');
    page.$('spot-form').dispatch('submit');
    await page.settled();
    const [box, button] = [page.$(node), page.$('occupied-replace')];
    const said = () => [page.$('occupied-text').textContent, button.textContent];
    const before = said();
    // Another window closes that solve for an analysis; this page's user goes on with what the box said.
    svc.an.begin(A);
    Object.defineProperty(box, key, { configurable: true, get: () => (key === 'hidden' ? false : before[node === 'occupied-text' ? 0 : 1]), set: () => { throw new Error('a paint that fails'); } });
    button.click();
    await page.settled();
    assert.equal(page.controller.state.occupied.solveId, 'flop-run-1', name);
    button.click();
    await page.settled();
    const closes = svc.sent('/api/lab/solve', 'POST').filter(({ body }) => body.replace === 'flop-run-1').length;
    if (key === 'textContent') assert.deepEqual([closes, svc.an.run.state], [0, 'running'], `${name}: nobody was asked about the analysis`);
    delete box[key];
    page.clearPaintErrors();
    page.controller.repaint();
    assert.deepEqual([...said(), button.disabled, button.dataset.solve], [ANALYSIS_LIVE_KO, '분석을 멈추고 풀기', false, 'flop-run-1'], name);
  }
});

test('a paint that fails leaves no refusal, no offer and no end of a run that the state let go of', async (t) => {
  const made = {
    refusal: async (page) => { page.svc.refusals['/api/lab/analysis'] = { ok: false, code: 'LAB_ANALYSIS_CORRUPT' }; await page.read(); return /손상/; },
    offer: async (page) => { page.svc.an.holder = { solveId: 'other-1' }; await page.start(); return /닫/; },
    end: async (page) => { await page.start(); page.svc.an.end('done', null, { done: 10 }); await page.poll(); return /분석이 끝났습니다/; },
  };
  // The first paint of an analysis too: what it wrote before it failed is taken off as it fails.
  const first = await analysisTab(t);
  const view = first.$('lab-view');
  Object.defineProperty(view, 'append', { configurable: true, value: () => { throw new Error('a paint that fails'); } });
  await first.start();
  assert.equal(first.an().run.seen.state, 'running');
  assert.equal(first.runLine(), '');
  delete view.append;
  first.clearPaintErrors();
  first.controller.repaint();
  assert.match(first.runLine(), /분석 중/);
  const text = (page) => `${page.view()} ${page.runLine()}`;
  for (const [name, make] of Object.entries(made)) {
    const page = await analysisTab(t, { svc: recorded() });
    const words = await make(page);
    assert.match(text(page), words, name);
    const mend = page.breakPaint('solve-line');
    if (name === 'end') { const hold = page.svc.hold('/api/lab/analysis-start'); page.$('an-start').click(); await hold.reached; assert.doesNotMatch(text(page), words, name); hold.go(); await page.settled(); } else {
      page.pick('an-games', B);
      assert.doesNotMatch(text(page), words, name);
    }
    mend();
  }
});

test('a reading that says the run it held is over ends it here: after a connection that was lost too', async (t) => {
  const page = await running(t, { svc: recorded() });
  page.svc.refusals['/api/lab/analysis-run'] = HELD;
  await page.poll();
  assert.equal(page.runLine(), ANALYSIS_STALLED_KO, 'how far it was is not how far it is');
  page.svc.an.end('stopped', 'USER', { done: 6 });
  await page.read();
  assert.match(page.runLine(), /중단.*결정 6\/10개까지 기록했습니다/);
  assert.match(page.view(), /1\.5BB/);
  assert.deepEqual([page.an().run, page.an().stalled, page.$('an-start').disabled, page.$('an-stop').hidden, page.$('an-recheck').hidden, page.live().length], [null, false, false, true, true, 0]);
  // Read of a game that is not the picked one any more: its values are not shown, how its run ended is.
  const left = await running(t, { svc: recorded() });
  const hold = left.svc.hold('/api/lab/analysis', { answered: false });
  left.$('an-read').click();
  await hold.reached;
  left.svc.an.end('done', null, { done: 10 });
  left.pick('an-games', B);
  hold.go();
  await left.settled();
  assert.deepEqual([left.an().run, left.an().record, left.an().ended?.state], [null, null, 'done']);
  // Heard under a cover it is not told, and it is asked about again when it may be.
  const covered = await running(t, { svc: recorded() });
  const held = covered.svc.hold('/api/lab/analysis', { answered: false });
  covered.$('an-read').click();
  await held.reached;
  covered.svc.an.end('done', null, { done: 10 });
  covered.hide();
  held.go();
  await covered.settled();
  assert.deepEqual([covered.an().run?.id, covered.an().ended], ['flop-run-1', null]);
  covered.back();
  await covered.settled();
  assert.match(covered.runLine(), /분석이 끝났습니다/);
  // Another run of the same game that is over is not the one held.
  const other = await running(t, { svc: recorded() });
  other.svc.refusals['/api/lab/analysis'] = { ok: true, ...recordOf(A, rows(1.5)), run: { id: 'flop-run-0', gameId: A, state: 'stopped', code: 'USER', done: 1, total: 10, current: null } };
  await other.read();
  assert.deepEqual([other.an().run?.id, other.an().ended], ['flop-run-1', null]);
});

test('a start that was refused says of which tournament, whichever is on screen by then', async (t) => {
  for (const [code, words] of [['LAB_ANALYSIS_TOO_LARGE', /2,000개/], ['LAB_BUSY', /./]]) {
    const svc = recorded();
    svc.an.games = GAMES.map((gameId, k) => gameRow(gameId, { completedHandCount: 10 + k }));
    const page = await analysisTab(t, { svc });
    const hold = svc.hold('/api/lab/analysis-start');
    svc.refusals['/api/lab/analysis-start'] = { ok: false, code };
    page.$('an-start').click();
    await hold.reached;
    page.pick('an-games', B);
    page.$('an-read').click();
    hold.go();
    await page.settled();
    assert.equal(page.an().record.gameId, B);
    const banner = page.$('lab-view').querySelector('.ui-banner--warn').textContent;
    assert.match(banner, /10핸드 — /, code);
    assert.match(banner, words);
    // A reading that is refused is of the game that is picked: it goes with it, and says no name. (One behind such a start, too.)
    svc.refusals['/api/lab/analysis'] = { ok: false, code: 'LAB_ANALYSIS_CORRUPT' };
    await page.read();
    assert.doesNotMatch(page.$('lab-view').querySelector('.ui-banner--warn').textContent, /핸드 — /);
    const again = svc.hold('/api/lab/analysis-start');
    svc.refusals['/api/lab/analysis-start'] = { ok: false, code };
    page.$('an-start').click();
    await again.reached;
    svc.refusals['/api/lab/analysis'] = { ok: false, code: 'LAB_ANALYSIS_CORRUPT' };
    page.$('an-read').click();
    again.go();
    await page.settled();
    assert.equal(page.an().error, 'LAB_ANALYSIS_CORRUPT');
    assert.doesNotMatch(page.$('lab-view').querySelector('.ui-banner--warn').textContent, /핸드 — /);
  }
});

test('what the page says by itself is no content: no minute begins with it, and the gate is not asked for it', async (t) => {
  const cases = {
    'a reading that was lost': ['/api/lab/analysis', 'CONNECTION', 'an-read', 'CONNECTION'], 'a start that was lost': ['/api/lab/analysis-start', 'CONNECTION', 'an-start', 'ANALYSIS_UNSURE'],
    'a drill that holds the lock': ['/api/lab/analysis', 'LOCKED', 'an-read', 'LOCKED'], 'a busy service': ['/api/lab/analysis-start', 'LAB_BUSY', 'an-start', 'LAB_BUSY'],
  };
  for (const [name, [route, code, button, error]] of Object.entries(cases)) {
    const page = await analysisTab(t, { svc: recorded() });
    const before = page.minutes();
    page.svc.refusals[route] = { ok: false, code };
    page.$(button).click();
    await page.settled();
    assert.equal(page.an().error, error, name);
    assert.equal(page.minutes(), before, name);
    const checks = page.svc.sent('/api/lab/gate').length;
    page.checkGate();
    await page.settled();
    assert.equal(page.svc.sent('/api/lab/gate').length, checks, name);
  }
});

test('a sum that comes after its content was taken off is not shown: a cover, a hidden page, another tab, another game, a page that is left', async (t) => {
  const cases = {
    minute: (page) => page.endMinute(), hidden: (page) => page.hide(), tab: (page) => page.controller.setMode('spot'), game: (page) => page.pick('an-games', B),
    left: (page) => page.doc.defaultView.fire('pagehide', { persisted: false }),
  };
  for (const [name, change] of Object.entries(cases)) {
    const page = await running(t, { svc: recorded() });
    const hold = page.svc.hold('/api/lab/analyses');
    page.$('an-all').click();
    await hold.reached;
    void change(page);
    hold.go();
    await page.settled();
    assert.equal(page.an().all, null, name);
    assert.doesNotMatch(page.views.join('\n'), /4BB/, `${name}: it was never on screen`);
  }
});

test('two windows: an analysis the other one stopped is told here as the user stopped it, and one it replaced as replaced', async (t) => {
  for (const [state, code, text] of [['stopped', 'USER', /중단/], ['stopped', 'REPLACED', /다른 풀이|새 풀이|바뀌/], ['failed', 'LAB_ANALYSIS_UNWRITTEN', /./]]) {
    const page = await running(t);
    page.svc.an.end(state, code);
    await page.poll();
    assert.match(page.runLine(), text, code);
    assert.equal(page.an().run, null, code);
  }
});

test('a look the busy service cannot answer keeps the minute as it was: only what came through the gate begins a new one', async (t) => {
  const page = await running(t, { svc: recorded() });
  await page.read();
  const minutes = page.minutes();
  for (let k = 0; k < 3; k += 1) {
    page.svc.refusals['/api/lab/analysis-run'] = { ok: false, code: 'LOCKED' };
    await page.poll();
  }
  assert.equal(page.minutes(), minutes, 'nothing new may be shown for longer');
  assert.deepEqual([page.an().record.gameId, page.live().length], [A, 1]);
  page.endMinute();
  assert.equal(page.an().record, null);
});

// The push/fold and the preflop solve this page holds, as their own tabs start them.
const PF_LIVE = { ok: true, pushfold: { id: 'pf-held', phase: 'running', iterations: 3, maxIterations: 500, converged: false, done: false } };
const PRE_META = (state, extra = {}) => ({ solveId: `preflop-${'a'.repeat(24)}`, specHash: 'f'.repeat(64), state, phase: state === 'running' ? 'iterating' : null, iteration: 3, maxIterations: state === 'running' ? 3000 : null, elapsedMs: 40, limitMs: 60_000, code: null, ...extra });
const PRE_SUMMARY = { specHash: 'f'.repeat(64), seats: 2, stacksBb: [100, 100], anteBbPercent: 0, iterations: 150, converged: true, stopReason: 'converged', gainTarget: 0.009, gains: [0.004, 0.003], exploitability: 0.0035, ev: [-0.12, 0.12],
  claim: true, abstraction: ['tree-v1', 'eqr-v1-uncalibrated'], positions: ['SB', 'BB'], root: 0 };
const PRE_NODE = { index: 0, seat: 0, position: 'SB', history: '', actions: [{ code: 'f', label: '폴드', child: null }, { code: 'l', label: '림프', child: 1 }], classes: { AA: { mass: 1, strategy: [0, 1], value: 3.2 } } };
const WITH_PREFLOP = { ...PRESETS, preflop: { seats: { min: 2, max: 9 }, stacksBb: { min: 15, max: 100 }, ante: { min: 10, max: 100 }, deadlines: { headsUp: 60_000, more: 480_000, graceMs: 60_000 } } };

test('the push/fold or preflop solve of this page that an analysis takes the place of is gone from its own tab, and not named by what is started next', async (t) => {
  for (const [mode, route, live, held] of [
    ['pushfold', '/api/lab/pushfold-solve', PF_LIVE, (state) => state.pf.solve],
    ['preflop', '/api/lab/preflop-solve', { ok: true, preflop: PRE_META('running') }, (state) => state.pre.solve],
  ]) {
    const page = await open(t, { svc: analysisService({ presets: WITH_PREFLOP, answers: { [route]: () => live } }) });
    await page.controller.setMode(mode);
    await page.settled();
    page.$(mode === 'pushfold' ? 'pf-form' : 'pre-form').dispatch('submit');
    await page.settled();
    const { state } = page.controller;
    assert.ok(held(state), `${mode}: it runs`);
    const id = held(state).id ?? held(state).solveId;
    page.svc.an.holder = { solveId: id };
    await page.controller.setMode('analysis');
    await page.settled();
    page.$('an-start').click();
    await page.settled();
    assert.deepEqual([state.an.occupied.id, (held(state).id ?? held(state).solveId)], [id, id], `${mode}: not closed unasked`);
    page.press('그 풀이를 닫고 분석 시작');
    await page.settled();
    assert.equal(page.svc.sent('/api/lab/analysis-start').at(-1).body.replace, id, mode);
    assert.deepEqual([held(state), state.an.run.id], [null, 'flop-run-1'], mode);
    assert.equal(page.live().length, 1, `${mode}: the run alone is looked at`);
    // A postflop start names nothing it holds: the service says what goes on.
    await page.controller.setMode('spot');
    page.pick('f-street', 'river');
    page.$('spot-form').dispatch('submit');
    await page.settled();
    assert.equal(page.svc.sent('/api/lab/solve', 'POST').at(-1).body.replace, undefined, mode);
  }
});

test('a preflop result that was there takes nothing: the analysis goes on, and is this page’s still', async (t) => {
  const page = await running(t, { svc: analysisService({ presets: WITH_PREFLOP, answers: {
    '/api/lab/preflop-solve': (body) => ({ ok: true, preflop: PRE_META('done', { elapsedMs: null, limitMs: null }), ...(body === undefined ? { summary: PRE_SUMMARY } : {}) }), '/api/lab/preflop-node': () => ({ ok: true, node: PRE_NODE }) } }) });
  await page.controller.setMode('preflop');
  await page.settled();
  page.$('pre-form').dispatch('submit');
  await page.settled();
  assert.deepEqual([page.controller.state.pre.summary?.converged, page.controller.state.pre.node?.index], [true, 0]);
  assert.equal(page.an().run.id, 'flop-run-1');
  page.svc.an.at(7);
  await page.controller.setMode('analysis');
  await page.settled();
  assert.match(page.runLine(), /7\/10개/);
});

test('an analysis found by a reading, or as the holder of the place: what the views read of the solve it closed is not shown again', async (t) => {
  const answers = { '/api/lab/node': (body, query, _svc, base) => { const said = base(body, query); return said.ok ? { ...said, ...(body.extra ? { extra: { classes: [{ cls: 'AA', value: 1.5 }], categories: { made: [], draws: [] } } } : {}), ...(body.equity ? { equity: { classes: [{ cls: 'AA', value: 0.8276 }] } } : {}) } : said; } };
  for (const id of ['an-read', 'an-start']) {
    const svc = analysisService({ presets: { ...PRESETS, labViews: 1 }, answers });
    svc.an.records = { [A]: recordOf(A, rows(1.5)) };
    const page = await open(t, { svc });
    await riverThenFlopForm(page);
    page.press('에퀴티');
    await page.settled();
    assert.ok(page.controller.state.more?.equity, id);
    svc.an.begin(A);   // (another window's start: it closed the solve on this page)
    await page.controller.setMode('analysis');
    await page.settled();
    page.$(id).click();
    await page.settled();
    assert.deepEqual([page.controller.state.more, page.controller.state.an.run?.id], [null, 'flop-run-1'], id);
  }
});

test('an analysis another window started, found by a reading or as the holder of the place: the solve this page held is over, what a bot’s said and its “더 풀기” with it', async (t) => {
  const BOT = { policyId: 'tag-v3', side: 0 };
  const FOUND = { value: 1.234, valueSe: 0.056, eqValue: 1, eqVsBot: 1.1, gain: 0.432, gainSe: 0.012, indistinguishable: false, eq: { converged: true, gapShare: 0.002 }, blocks: 16, sizes: { mapped: 0, unmapped: 0 }, shares: { value: 0.2, gain: 0.08 } };
  // (A solve that found its best response, and one that stands still between two of its phases: only that one can go on.)
  for (const phase of ['done', 'solve']) for (const id of ['an-read', 'an-start']) {
    const said = `${phase}, ${id}`;
    const svc = analysisService({ answers: { '/api/lab/node': (body, query, _svc, base) => { const answer = base(body, query); return answer.ok && phase === 'done' ? { ...answer, exploit: FOUND } : answer; } } });
    const page = await open(t, { svc });
    const { state } = page.controller;
    page.pick('f-street', 'river');
    page.$('spot-form').dispatch('submit');
    await page.settled();
    svc.at(40, 'done', { exploit: { ...BOT, phase } });
    await page.poll();
    state.spot.exploit = BOT;
    await page.controller.setMode('trainer');
    await page.controller.setMode('spot');
    await page.settled();
    assert.deepEqual([state.solve.solveId, state.botSummary !== null, /봇 공략 결과/.test(page.view()), page.$('solve-more').hidden], ['solve-1', phase === 'done', phase === 'done', phase === 'done'], said);
    svc.solve = null;
    svc.an.begin(A);   // (another window's: it closed the solve on this page)
    await page.controller.setMode('analysis');
    await page.settled();
    page.$(id).click();
    await page.settled();
    assert.deepEqual([page.controller.state.an.run?.id, state.solve, state.botSummary, state.node], ['flop-run-1', null, null, null], said);
    // Nor is it there once the analysis is over.
    svc.an.end('done', null, { done: 10 });
    await page.poll();
    await page.controller.setMode('spot');
    await page.settled();
    assert.deepEqual([page.$('solve-more').hidden, /봇 공략 결과|40001BB/.test(page.view())], [true, false], said);
    assert.equal(svc.sent('/api/lab/solve', 'POST').length, 1, said);
  }
});

// Every look that is due, of whatever solve.
const tick = async (page) => { for (const timer of page.live()) { timer.live = false; timer.fn(); } await page.settled(); };
// The preflop solve of a service whose one solve is this page's until an analysis takes its place: over in `state.over`, it is there to
// be read whatever holds the place; not over by then, it is not there any more.
const prePlace = (it) => ({ '/api/lab/preflop-node': () => ({ ok: true, node: PRE_NODE }),
  '/api/lab/preflop-solve': (body, _query, { an }) => (body && an.holder && an.holder.solveId !== body.replace ? { ok: false, code: 'LAB_OCCUPIED', solve: an.holder }
    : body && !it.saved ? { ok: true, preflop: PRE_META('running') }
      : it.saved || it.over ? { ok: true, preflop: PRE_META('done', body ? { elapsedMs: null, limitMs: null } : {}), ...(body ? {} : { summary: PRE_SUMMARY }) }
        : an.run ? { ok: false, code: 'LAB_NOT_FOUND' } : { ok: true, preflop: PRE_META('running') }) });
async function preflopTab(t, it) {
  const page = await open(t, { svc: analysisService({ presets: WITH_PREFLOP, answers: prePlace(it) }) });
  await page.controller.setMode('preflop');
  await page.settled();
  page.$('pre-form').dispatch('submit');
  await page.settled();
  return page;
}
/** Another window's analysis is found: by a reading, or as what holds the place a start asks for. */
async function found(page, id) {
  await page.controller.setMode('analysis');
  await page.settled();
  page.$(id).click();
  await page.settled();
  assert.equal(page.controller.state.an.run?.id, page.svc.an.run.id, id);
}

test('an analysis another window started takes no preflop result off that is there to be read: it holds no place', async (t) => {
  for (const how of ['saved', 'solved here', 'solved here, then asked for again', 'over since the last look']) for (const id of ['an-read', 'an-start']) {
    const said = `${how}, ${id}`;
    const it = { saved: how === 'saved', over: false };
    const page = await preflopTab(t, it);
    const { state } = page.controller;
    it.over = true;
    if (how.startsWith('solved here')) await page.poll();
    if (how.endsWith('again')) { it.saved = true; page.$('pre-form').dispatch('submit'); await page.settled(); }
    assert.equal(state.pre.summary !== null, how !== 'over since the last look', said);
    page.svc.an.begin(A);
    await found(page, id);
    assert.equal(state.pre.solve?.solveId, PRE_META('done').solveId, said);
    await tick(page);
    await page.controller.setMode('preflop');
    await page.settled();
    assert.deepEqual([state.pre.solve?.state, state.pre.summary?.converged, state.pre.node?.index, state.pre.solveError], ['done', true, 0, null], said);
    // It is not named by what is started next: the analysis is what goes on.
    it.saved = false;
    page.$('pre-form').dispatch('submit');
    await page.settled();
    assert.deepEqual([page.svc.sent('/api/lab/preflop-solve', 'POST').at(-1).body.replace, state.pre.occupied?.id], [undefined, 'flop-run-1'], said);
  }
});

test('an analysis another window started closed the preflop solve this page held: its next look is told so, and it is not on its tab any more', async (t) => {
  for (const id of ['an-read', 'an-start']) {
    const page = await preflopTab(t, { saved: false, over: false });
    const { state } = page.controller;
    assert.equal(state.pre.solve?.state, 'running', id);
    page.svc.an.begin(A);
    await found(page, id);
    await tick(page);
    assert.deepEqual([state.pre.solve, state.pre.solveError, page.live().length], [null, 'LAB_NOT_FOUND', 1], id);
  }
});

test('an analysis found by a reading closed the push/fold solve this page held: it is not on its tab any more', async (t) => {
  const page = await open(t, { svc: analysisService({ presets: WITH_PREFLOP, answers: { '/api/lab/pushfold-solve': () => PF_LIVE } }) });
  await page.controller.setMode('pushfold');
  await page.settled();
  page.$('pf-form').dispatch('submit');
  await page.settled();
  assert.ok(page.controller.state.pf.solve);
  page.svc.an.begin(A);
  await found(page, 'an-read');
  assert.equal(page.controller.state.pf.solve, null);
});

test('an offer to end an analysis stands as that one is found, and goes as another is: whatever this page held before', async (t) => {
  const occupied = (base) => (body, query, svc, own) => (body && svc.an.holder && svc.an.holder.solveId !== body.replace ? { ok: false, code: 'LAB_OCCUPIED', solve: svc.an.holder } : (base ?? own)(body, query, svc, own));
  const offers = { spot: (state) => state.occupied?.solveId, pushfold: (state) => state.pf.occupied?.id, preflop: (state) => state.pre.occupied?.id };
  for (const [mode, form] of [['spot', 'spot-form'], ['pushfold', 'pf-form'], ['preflop', 'pre-form']]) for (const id of ['an-read', 'an-start']) {
    const said = `${mode}, ${id}`;
    const it = { saved: false, over: true };
    const page = await open(t, { svc: analysisService({ presets: WITH_PREFLOP, answers: { ...prePlace(it), '/api/lab/solve': occupied(), '/api/lab/pushfold-solve': occupied(() => PF_LIVE) } }) });
    const { state } = page.controller;
    const submit = async () => { if (mode === 'spot') page.pick('f-street', 'river'); page.$(form).dispatch('submit'); await page.settled(); };
    await page.controller.setMode(mode);
    await page.settled();
    await submit();
    page.svc.solve = null;
    page.svc.an.begin(A);
    // (What this page held, it does not know to be closed. The same is asked for again: the analysis holds the place.)
    if (mode === 'spot') page.pick('f-turn', 'bet75-call');
    await submit();
    assert.equal(offers[mode](state), 'flop-run-1', said);
    await found(page, id);
    assert.equal(offers[mode](state), 'flop-run-1', `${said}: it can be ended from there still`);
    // The next one is found: nobody is asked about the first.
    page.svc.an.begin(B);
    await page.controller.anRead(B);
    await page.settled();
    assert.deepEqual([state.an.run?.id, offers[mode](state)], ['flop-run-2', undefined], said);
  }
});

test('an offer to end an analysis for a flop goes with the flop spot, which goes with its solve as the analysis is found', async (t) => {
  const page = await open(t, { svc: analysisService({ answers: { '/api/lab/solve': (body, query, { an }, base) => (body && an.holder ? { ok: false, code: 'LAB_OCCUPIED', solve: an.holder } : base(body, query)) } }) });
  await stoppedFlop(page);
  const { state } = page.controller;
  page.svc.an.begin(A);
  await page.controller.solve({ replace: state.solve.solveId });
  await page.settled();
  assert.deepEqual([state.occupied?.solveId, state.spot !== null], ['flop-run-1', true]);
  await found(page, 'an-read');
  assert.deepEqual([state.spot, state.solve, state.occupied], [null, null, null]);
});

test('an offer to end another solve goes from every tab as an analysis is found: that solve holds the place no more', async (t) => {
  const other = { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: 'other-1' } };
  const offers = { spot: (state) => state.occupied?.solveId, pushfold: (state) => state.pf.occupied?.id, preflop: (state) => state.pre.occupied?.id };
  for (const [mode, form, route] of [['spot', 'spot-form', '/api/lab/solve'], ['pushfold', 'pf-form', '/api/lab/pushfold-solve'], ['preflop', 'pre-form', '/api/lab/preflop-solve']]) for (const id of ['an-read', 'an-start']) {
    const page = await open(t, { svc: analysisService({ presets: WITH_PREFLOP, answers: { [route]: () => other } }) });
    const { state } = page.controller;
    await page.controller.setMode(mode);
    await page.settled();
    if (mode === 'spot') page.pick('f-street', 'river');
    page.$(form).dispatch('submit');
    await page.settled();
    assert.equal(offers[mode](state), 'other-1', `${mode}, ${id}`);
    page.svc.an.begin(A);
    await found(page, id);
    assert.equal(offers[mode](state), undefined, `${mode}, ${id}`);
  }
  // The tab's own: the start that is refused for the other solve is answered after the reading was asked for.
  const page = await analysisTab(t);
  page.svc.an.holder = { solveId: 'other-1' };
  const start = page.svc.hold('/api/lab/analysis-start');
  const read = page.svc.hold('/api/lab/analysis', { answered: false });
  page.$('an-start').click();
  await start.reached;
  page.$('an-read').click();
  start.go();
  await read.reached;
  assert.equal(page.an().occupied?.id, 'other-1');
  page.svc.an.begin(A);
  read.go();
  await page.settled();
  assert.deepEqual([page.an().run?.id, page.an().occupied], ['flop-run-1', null]);
  assert.doesNotMatch(page.view(), /그 풀이를 닫고 분석 시작/);
});

test('an offer to end a solve goes from every tab as another of this page takes its place', async (t) => {
  const forms = { spot: 'spot-form', pushfold: 'pf-form', preflop: 'pre-form' };
  const routes = { spot: '/api/lab/solve', pushfold: '/api/lab/pushfold-solve', preflop: '/api/lab/preflop-solve' };
  const offered = ({ state }) => [state.occupied?.solveId, state.pf.occupied?.id, state.pre.occupied?.id, state.an.occupied?.id].map((id) => id ?? null);
  // A service with one place: a start that does not name what holds it is refused.
  const taking = (told) => (body, query, s, base) => {
    if (body === undefined) return told ?? base(body, query);
    if (s.an.holder && body.replace !== s.an.holder.solveId) return { ok: false, code: 'LAB_OCCUPIED', solve: s.an.holder };
    s.an.holder = null;
    return told ?? base(body, query);
  };
  const answers = { [routes.spot]: taking(null), [routes.pushfold]: taking(PF_LIVE), [routes.preflop]: taking({ ok: true, preflop: PRE_META('running') }) };
  const page = async (holder) => {
    const it = await open(t, { svc: analysisService({ presets: WITH_PREFLOP, answers }) });
    it.svc.an.holder = holder;
    it.ask = async (mode) => {
      await it.controller.setMode(mode);
      await it.settled();
      if (mode === 'spot') it.pick('f-street', 'river');
      it.$(mode === 'analysis' ? 'an-start' : forms[mode])[mode === 'analysis' ? 'click' : 'dispatch']('submit');
      await it.settled();
    };
    it.replace = async (mode, label) => { if (mode === 'spot') it.$('occupied-replace').click(); else it.press(label); await it.settled(); };
    return it;
  };
  for (const second of Object.keys(forms)) {
    // Another window's analysis: each of the tabs was told of it, and the last one takes its place.
    const run = await page({ solveId: 'flop-run-9', kind: 'analysis' });
    for (const mode of [...Object.keys(forms).filter((name) => name !== second), second]) await run.ask(mode);
    assert.deepEqual(offered(run.controller), ['flop-run-9', 'flop-run-9', 'flop-run-9', null], second);
    await run.replace(second, '분석을 멈추고 풀기');
    assert.equal(run.svc.sent(routes[second], 'POST').at(-1).body.replace, 'flop-run-9', second);
    assert.deepEqual(offered(run.controller), [null, null, null, null], second);
    // Another window's solve, which the analysis tab was told of first: its own offer goes as that tab is left.
    const other = await page({ solveId: 'other-1' });
    await other.ask('analysis');
    assert.deepEqual(offered(other.controller), [null, null, null, 'other-1'], second);
    for (const mode of [...Object.keys(forms).filter((name) => name !== second), second]) await other.ask(mode);
    assert.deepEqual(offered(other.controller), ['other-1', 'other-1', 'other-1', null], second);
    await other.replace(second, '그 풀이를 닫고 풀기');
    assert.deepEqual(offered(other.controller), [null, null, null, null], second);
  }
  // A start of this page's that waited to be retried takes the place while another tab is open, which was told of what held it.
  for (const [tab, k] of [['pushfold', 1], ['preflop', 2], ['analysis', 3]]) {
    const late = await page({ solveId: 'other-1' });
    await late.ask('spot');
    late.svc.refusals[routes.spot] = { ok: false, code: 'LAB_BUSY' };
    await late.replace('spot');
    await late.ask(tab);
    assert.equal(offered(late.controller)[k], 'other-1', tab);
    assert.match(late.view(), /풀이가 있습니다/, tab);
    late.$('lab-retry-change').click();
    await late.settled();
    assert.deepEqual([late.controller.state.mode, late.svc.sent(routes.spot, 'POST').at(-1).body.replace, late.controller.state.solve?.solveId], [tab, 'other-1', 'solve-1'], tab);
    assert.deepEqual(offered(late.controller), [null, null, null, null], tab);
    assert.doesNotMatch(late.view(), /풀이가 있습니다|그 풀이를 닫고/, tab);
  }
  // A result that was there takes nothing: what holds the place holds it still.
  const hit = await page({ solveId: 'other-1' });
  await hit.ask('pushfold');
  hit.svc.answers[routes.preflop] = () => ({ ok: true, preflop: PRE_META('done', { limitMs: null }), summary: PRE_SUMMARY });
  await hit.ask('preflop');
  assert.deepEqual(offered(hit.controller), [null, 'other-1', null, null]);
});

test('the box of a postflop start that is refused for an analysis says so when the page may show it, not under a cover', async (t) => {
  const page = await open(t, { svc: analysisService({ answers: { '/api/lab/solve': (body, query, s, base) => (body !== undefined && s.an.holder ? { ok: false, code: 'LAB_OCCUPIED', solve: s.an.holder } : base(body, query)) } }) });
  await flopSpot(page);
  page.svc.an.begin(A);
  const late = page.svc.hold('/api/lab/solve');
  page.$('flop-solve').click();
  await late.reached;
  page.endMinute();
  late.go();
  await page.settled();
  const said = () => [page.$('occupied-text').textContent, page.$('occupied-replace').textContent].join(' ');
  assert.doesNotMatch(said(), /분석/);
  assert.equal(page.$('occupied-replace').disabled, true);
  page.checkGate();
  await page.settled();
  assert.ok(said().includes(ANALYSIS_LIVE_KO), said());
});

test('that nothing is on record of a game is not said on beside the analysis of it that was made since', async (t) => {
  const page = await analysisTab(t);
  await page.read();
  assert.ok(page.view().includes(ANALYSIS_NONE_KO));
  await page.start();
  page.svc.an.end('done', null, { done: 10 });
  await page.poll();
  assert.match(page.runLine(), /분석이 끝났습니다/);
  assert.equal(page.view().includes(ANALYSIS_NONE_KO), false);
  assert.equal(page.svc.values(), 1, 'and nothing is read unasked');
  // Of another game it is still so.
  await page.controller.anRead(B);
  await page.settled();
  page.svc.an.begin(A);
  await page.controller.anStart(A);
  await page.settled();
  assert.equal(page.an().record?.gameId, B);
});

test('the two buttons of the form are of the game the list shows, also where a paint that failed left it at another than the one picked', async (t) => {
  for (const [id, asked] of [['an-start', (svc) => svc.sent('/api/lab/analysis-start').map(({ body }) => body)], ['an-read', (svc) => svc.asked().filter((route) => route.startsWith('analysis?')).slice(1)]]) {
    const svc = recorded();
    const page = await analysisTab(t, { svc });
    page.$('an-all').click();
    await page.settled();
    const ofB = [...page.$('lab-view').querySelectorAll('button')].filter((node) => node.textContent === '결과 보기')[1];
    const late = svc.hold('/api/lab/analysis');
    const mend = page.breakPaint();
    ofB.click();
    await late.reached;
    assert.deepEqual([page.an().gameId, page.$('an-games').value], [B, A], 'the paint did fail');
    page.$(id).click();
    late.go();
    await page.settled();
    assert.deepEqual(asked(svc), id === 'an-start' ? [{ gameId: A }] : [`analysis?game=${A}`], id);
    mend();
  }
});

test('a look that is answered after one that was not: the page says no more that it stopped looking', async (t) => {
  const page = await running(t);
  const { svc } = page;
  // Two looks are on their way: one of the page's own, and one of a reading that found the run going on.
  const read = svc.hold('/api/lab/analysis');
  page.$('an-read').click();
  await read.reached;
  const polled = page.poll();
  svc.refusals['/api/lab/analysis-run'] = HELD;
  svc.an.at(6);
  read.go();
  await polled;
  await page.settled();
  assert.deepEqual([page.an().stalled, page.an().run.seen?.done], [false, 6]);
  assert.match(page.runLine(), /6\/10개/);
});

test('a look that is not answered after one that was: the page looks no more by itself', async (t) => {
  const page = await running(t);
  const { svc } = page;
  // (As above; the page's own look is answered, and that of the reading, which comes after it, is not.)
  const [answer, looks] = [svc.answers['/api/lab/analysis-run'], []];
  const read = svc.hold('/api/lab/analysis');
  page.$('an-read').click();
  await read.reached;
  const polled = page.poll();
  svc.answers['/api/lab/analysis-run'] = (body, query) => { looks.push(query.get('id')); return looks.length === 2 ? HELD : answer(body, query); };
  read.go();
  await polled;
  await page.settled();
  assert.deepEqual([looks.length, page.an().stalled, page.live().length], [2, true, 0]);
});

test('a look that is refused after one that was not answered: the page looks no more by itself, as it says', async (t) => {
  const page = await running(t);
  const { svc } = page;
  const [answer, looks] = [svc.answers['/api/lab/analysis-run'], []];
  const read = svc.hold('/api/lab/analysis');
  page.$('an-read').click();
  await read.reached;
  const polled = page.poll();
  svc.answers['/api/lab/analysis-run'] = (body, query) => { looks.push(query.get('id')); return looks.length === 1 ? HELD : looks.length === 2 ? { ok: false, code: 'LOCKED' } : answer(body, query); };
  read.go();
  await polled;
  await page.settled();
  assert.deepEqual([looks.length, page.an().stalled, page.live().length], [2, true, 0]);
  // Asked to, it looks again, and goes on also where that look is refused.
  svc.answers['/api/lab/analysis-run'] = () => ({ ok: false, code: 'LOCKED' });
  page.$('an-recheck').click();
  await page.settled();
  assert.deepEqual([page.an().stalled, page.live().length], [false, 1]);
});

test('that nothing is on record goes from the screen with the look that says it, also where nothing moved', async (t) => {
  const page = await running(t);
  await page.read();
  assert.ok(page.view().includes(ANALYSIS_NONE_KO));
  await page.poll();
  assert.deepEqual([page.an().record, page.view().includes(ANALYSIS_NONE_KO)], [null, false]);
});

test('a stop answered by a measurement run after the authorization was refused breaks nothing', async (t) => {
  const page = await running(t);
  const { svc } = page;
  const late = svc.hold('/api/lab/analysis-stop', { answered: false });
  const stopped = page.controller.anStop();
  await late.reached;
  page.controller.heard('UNAUTHORIZED');   // (the keepalive's, which waits for nothing)
  svc.locked = 'GRID_LOCKED';
  late.go();
  await assert.doesNotReject(stopped);
  await page.settled();
  assert.deepEqual([page.an().run, page.an().record], [null, null]);
});

test('an offer to end an analysis goes as a reading says that one is over, also where this page never held it', async (t) => {
  const svc = analysisService({ answers: { '/api/lab/solve': (body, query, { an }, base) => (body && an.holder ? { ok: false, code: 'LAB_OCCUPIED', solve: an.holder } : base(body, query)) } });
  svc.an.begin(A);
  const page = await open(t, { svc });
  page.pick('f-street', 'river');
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.deepEqual([page.controller.state.occupied?.solveId, page.controller.state.an.run], ['flop-run-1', null]);
  const other = await open(t, { svc });
  other.pick('f-street', 'river');
  other.$('spot-form').dispatch('submit');
  await other.settled();
  for (const [window, over] of [[page, false], [other, true]]) {
    if (over) svc.an.end('stopped', 'USER');
    await window.controller.setMode('analysis');
    await window.settled();
    window.$('an-read').click();
    await window.settled();
    assert.deepEqual([window.controller.state.occupied?.solveId, window.controller.state.an.run?.id], over ? [undefined, undefined] : ['flop-run-1', 'flop-run-1'], 'it stays an offer while the run goes on');
  }
});

test('a push/fold or preflop box left on screen by a paint that failed replaces the solve it was drawn for, not the analysis that came since', async (t) => {
  for (const [mode, form, route] of [['pushfold', 'pf-form', '/api/lab/pushfold-solve'], ['preflop', 'pre-form', '/api/lab/preflop-solve']]) {
    const page = await open(t, { svc: analysisService({ presets: WITH_PREFLOP, answers: { [route]: (_body, _query, { an }) => ({ ok: false, code: 'LAB_OCCUPIED', solve: an.holder }) } }) });
    page.svc.an.holder = { solveId: 'other-1' };
    await page.controller.setMode(mode);
    await page.settled();
    page.$(form).dispatch('submit');
    await page.settled();
    const box = [...page.$('lab-view').querySelectorAll('button')].find((node) => node.textContent === '그 풀이를 닫고 풀기');
    assert.ok(box, mode);
    const mend = page.breakPaint();
    page.svc.an.begin(A);
    page.$(form).dispatch('submit');
    await page.settled();
    assert.equal((mode === 'pushfold' ? page.controller.state.pf : page.controller.state.pre).occupied.id, 'flop-run-1', mode);
    box.click();
    await page.settled();
    assert.equal(page.svc.sent(route, 'POST').at(-1).body.replace, 'other-1', `${mode}: nobody was asked about the analysis`);
    mend();
  }
});

test('a refused authorization heard by a look at the run: nothing of it stays, and nothing more is asked; a restarted service is not asked about it either', async (t) => {
  const page = await running(t, { svc: recorded() });
  await page.read();
  page.svc.refusals['/api/lab/analysis-run'] = { ok: false, code: 'UNAUTHORIZED' };
  await page.poll();
  assert.deepEqual([page.an().run, page.an().record, page.an().games, page.live().length], [null, null, null, 0]);
  assert.doesNotMatch(page.view(), /BB/);
  const asked = page.svc.requests.length;
  page.hide();
  page.back();
  await page.settled();
  assert.equal(page.svc.asked().filter((route) => route.startsWith('analysis-run')).length, 2, 'the looks before it, and no other');
  assert.ok(page.svc.requests.length - asked <= 1, 'the gate at most');
});

test('each thing the service’s gate let through is content by itself: a minute for it, a gate check while it is there, and it comes off', async (t) => {
  const kinds = {
    record: async (page) => { await page.read(); },
    all: async (page) => { page.$('an-all').click(); await page.settled(); },
    seen: async (page) => { await page.start(); },
    ended: async (page) => { await page.start(); page.svc.an.end('done', null, { done: 10 }); await page.poll(); },
    occupied: async (page) => { page.svc.an.holder = { solveId: 'other-1' }; await page.start(); },
    error: async (page) => { page.svc.refusals['/api/lab/analysis'] = { ok: false, code: 'LAB_ANALYSIS_NEWER' }; await page.read(); },
    // (The service writes that a chart was seen inside its gate: that it could not is an answer of the gate's.)
    'error of a view that was not recorded': async (page) => { page.svc.refusals['/api/lab/analysis'] = { ok: false, code: 'LAB_RECORD_FAILED' }; await page.read(); },
    'error of the views of a sum': async (page) => { page.svc.refusals['/api/lab/analyses'] = { ok: false, code: 'LAB_RECORD_FAILED' }; page.$('an-all').click(); await page.settled(); },
  };
  const held = (an) => [an.record && 'record', an.all && 'all', an.run?.seen && 'seen', an.ended && 'ended', an.occupied && 'occupied', an.error && 'error'].filter(Boolean);
  for (const [name, make] of Object.entries(kinds)) {
    const page = await analysisTab(t, { svc: recorded() });
    const before = page.minutes();
    await make(page);
    assert.deepEqual(held(page.an()), [name.split(' ')[0]], 'nothing else is there');
    assert.ok(page.minutes() > before, `${name}: a minute`);
    const checks = page.svc.sent('/api/lab/gate').length;
    page.checkGate();
    await page.settled();
    assert.equal(page.svc.sent('/api/lab/gate').length, checks + 1, `${name}: the gate is asked`);
    page.endMinute();
    assert.deepEqual([page.controller.state.veiled, held(page.an())], [true, []], name);
  }
});

test('what waits its turn is not sent once it is no longer wanted: a reading of a game left, a start behind an analysis that a reading found, a start of a page that is hidden', async (t) => {
  const waiting = async (options) => {
    const page = await analysisTab(t, { svc: recorded(options) });
    const hold = page.svc.hold('/api/lab/analyses');
    page.controller.anReadAll();
    await hold.reached;
    return { page, hold };
  };
  const read = await waiting();
  void read.page.controller.anRead(A);
  read.page.controller.anChoose(B);
  read.hold.go();
  await read.page.settled();
  assert.deepEqual([read.page.svc.sent('/api/lab/analysis').length, read.page.an().record, read.page.an().all], [0, null, null], 'and no chart view goes on record for it');

  const hidden = await waiting();
  void hidden.page.controller.anStart(A);
  hidden.page.hide();
  hidden.hold.go();
  await hidden.page.settled();
  assert.deepEqual([hidden.page.svc.sent('/api/lab/analysis-start').length, hidden.page.an().starting], [0, false]);

  const page = await analysisTab(t, { svc: recorded() });
  page.svc.an.begin(B);
  const hold = page.svc.hold('/api/lab/analysis');
  void page.controller.anRead(B);
  await hold.reached;
  void page.controller.anStart(A);
  hold.go();
  await page.settled();
  assert.deepEqual([page.svc.sent('/api/lab/analysis-start').length, page.an().run.id, page.an().starting], [0, 'flop-run-1', false], 'it is the one there is');
});

test('a look at a run, or a stop of it, that waits its turn while another run is found leaves that one alone', async (t) => {
  for (const what of ['look', 'stop']) {
    const page = await running(t, { svc: recorded() });
    const { svc } = page;
    svc.an.end('done', null, { done: 10 });
    svc.an.begin(B);
    const hold = svc.hold('/api/lab/analysis');
    const looks = svc.sent('/api/lab/analysis-run').length;
    void page.controller.anRead(B);
    await hold.reached;
    if (what === 'look') await page.poll({ wait: false }); else page.$('an-stop').click();
    hold.go();
    await page.settled();
    assert.deepEqual([page.an().run?.id, svc.an.run.state, page.an().stopping], ['flop-run-2', 'running', false], what);
    assert.deepEqual(svc.sent('/api/lab/analysis-stop').map(({ body }) => body), [], what);
    assert.deepEqual(svc.sent('/api/lab/analysis-run').slice(looks).map(({ search }) => search), ['id=flop-run-2'], what);
    page.$('an-stop').click();
    await page.settled();
    assert.equal(svc.an.run.state, 'stopped', what);
  }
});

test('a start that is to close the solve on this page: what the views read of it goes as the start is sent, before its answer', async (t) => {
  const svc = analysisService({ presets: { ...PRESETS, labViews: 1 }, answers: { '/api/lab/node': (body, query, _svc, base) => { const said = base(body, query); return said.ok ? { ...said, ...(body.extra ? { extra: { classes: [{ cls: 'AA', value: 1.5 }], categories: { made: [], draws: [] } } } : {}) } : said; } } });
  const page = await open(t, { svc });
  await riverThenFlopForm(page);
  assert.ok(page.controller.state.more);
  const { solveId } = page.controller.state.solve;
  svc.an.holder = { solveId };
  await page.controller.setMode('analysis');
  await page.settled();
  page.$('an-start').click();
  await page.settled();
  assert.ok(page.controller.state.more, 'not closed yet: the offer alone changes nothing of it');
  const hold = svc.hold('/api/lab/analysis-start');
  page.press('그 풀이를 닫고 분석 시작');
  await hold.reached;
  assert.equal(page.controller.state.more, null);
  hold.go();
  await page.settled();
});

test('the offer to close another solve is for the game whose start was asked for, whichever is picked since', async (t) => {
  const svc = recorded();
  svc.an.games = [gameRow(A, { completedHandCount: 10 }), gameRow(B, { completedHandCount: 11 })];
  const page = await analysisTab(t, { svc });
  page.svc.an.holder = { solveId: 'other-1' };
  const hold = page.svc.hold('/api/lab/analysis-start');
  page.$('an-start').click();
  await hold.reached;
  page.pick('an-games', B);
  hold.go();
  await page.settled();
  assert.deepEqual(page.an().occupied, { id: 'other-1', gameId: A });
  assert.match(page.view(), /10핸드 — 열려 있는 풀이가 있습니다/, 'and says which');
  page.press('그 풀이를 닫고 분석 시작');
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/lab/analysis-start').at(-1).body, { gameId: A, replace: 'other-1' });
});

test('a stop whose answer could not say what came of it: a run the page had given up looking at is looked at again', async (t) => {
  const page = await running(t);
  page.svc.refusals['/api/lab/analysis-run'] = HELD;
  await page.poll();
  assert.deepEqual([page.an().stalled, page.live().length], [true, 0]);
  page.svc.refusals['/api/lab/analysis-stop'] = { ok: false, code: 'LOCKED' };
  page.svc.an.end('stopped', 'USER');
  page.$('an-stop').click();
  await page.settled();
  assert.deepEqual([page.an().run, page.an().stalled], [null, false]);
  assert.match(page.runLine(), /중단했습니다/);
});

test('an analysis started here takes no preflop result off that is there to be read, whether the page has heard that it is over or not; one it replaces goes (#596)', async (t) => {
  const { solveId } = PRE_META('done');
  for (const how of ['over', 'over since the last look', 'replaced']) {
    const it = { saved: false, over: false };
    const page = await preflopTab(t, it);
    const { state } = page.controller;
    it.over = how !== 'replaced';
    if (how === 'over') { await page.poll(); assert.ok(state.pre.summary); }
    await page.controller.setMode('analysis');
    await page.settled();
    if (how === 'replaced') page.svc.an.holder = { solveId, kind: 'preflop' };
    page.$('an-start').click();
    await page.settled();
    if (how === 'replaced') { assert.equal(state.an.occupied?.id, solveId); await page.controller.anStart(state.an.gameId, solveId); await page.settled(); }
    assert.equal(state.an.run?.id, page.svc.an.run.id, how);
    assert.equal(state.pre.solve?.solveId ?? null, how === 'replaced' ? null : solveId, how);
    if (how === 'replaced') continue;
    await tick(page);
    await page.controller.setMode('preflop');
    await page.settled();
    assert.deepEqual([state.pre.solve?.state, state.pre.summary?.converged, state.pre.node?.index, state.pre.solveError], ['done', true, 0, null], how);
    // It holds no place: what is started next does not name it.
    page.$('pre-form').dispatch('submit');
    await page.settled();
    assert.equal(page.svc.sent('/api/lab/preflop-solve', 'POST').at(-1).body.replace, undefined, how);
  }
});
