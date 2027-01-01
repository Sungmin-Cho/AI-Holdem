// What the tab of a tournament's analysis says (#545 PR-B): the form, a game's record, every record as one sum, and what a link names.
// The page is the real one on a small DOM; the rows and the sums are those of the record module itself. When the tab asks what, and
// what comes off when, is test/lab-analysis-controller.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANALYSIS_ANTE_RANGES_KO, ANALYSIS_BOUNDS_KO, ANALYSIS_EXPOSURE_KO, ANALYSIS_HONESTY_KO, ANALYSIS_NONE_KO, ANALYSIS_NO_VALUE_KO, ANALYSIS_OUTDATED_KO, ANALYSIS_RESUME_KO, ANALYSIS_ROUNDED_KO, ANALYSIS_SMALL_KO, ANALYSIS_SOURCE_KO,
  ANALYSIS_UNIT_KO, LAB_HONESTY_KO, analysisDecisionView, analysisGameLabel, analysisOutcome, analysisReasonRows, analysisSummaryView } from '../server/drill-public/lab-format.js';
import { GAMES, SNG_50_30_20, allOf, analysisService, analysisTab, beforePrizes, gameRow, recordOf, running } from './helpers/lab-analysis-page.mjs';
import { HTML, PRESETS, TOKEN, open } from './helpers/lab-page-harness.mjs';
import { ICM, LINEAR, notSolved, plannedRow, pushedRow, solvedRow, unsolvedRow } from './helpers/lab-analysis-rows.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { playScriptedHands } from './helpers/solver-replay-fixture.mjs';
import { startDrillServer } from '../tools/drill-server.js';

const [A, B, C] = GAMES;
const excluded = (reason, extra = {}) => plannedRow({ status: 'excluded', reason, ...extra });
/** The page with this record of the first game on screen. */
async function reading(t, rows, { record = recordOf(A, rows), ...options } = {}) {
  const svc = options.svc ?? analysisService(options);
  svc.an.records[A] = record;
  const page = await analysisTab(t, { svc });
  await page.read();
  return page;
}
const buttons = (page) => [...page.$('lab-view').querySelectorAll('button')];
const labels = (page) => buttons(page).map((b) => b.textContent);
const rowsOf = (page) => buttons(page).filter((b) => b.dataset.labCell?.startsWith('an:row:'));
const press = (page, key) => { const b = buttons(page).find((node) => node.dataset.labCell === `an:${key}`); assert.ok(b, `no ${key}`); b.click(); };
const cells = (page) => [...page.$('lab-view').querySelectorAll('tr')].map((tr) => tr.children.map((cell) => cell.textContent));

test('the tab has a form of its own, and what the page says of postflop solves is not said on it', async (t) => {
  const page = await analysisTab(t, { tab: false });
  assert.deepEqual([page.$('an-panel').hidden, page.$('help-an').hidden, page.$('lab-honesty').textContent], [true, true, LAB_HONESTY_KO]);
  page.$('tab-analysis').click();
  await page.settled();
  assert.equal(page.$('tab-analysis').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(['spot-form', 'solve-panel', 'hand-panel', 'pf-form', 'pre-form', 'an-panel'].map((id) => page.$(id).hidden), [true, true, true, true, true, false]);
  assert.deepEqual([page.$('an-source').textContent, page.$('an-resume').textContent, page.$('an-exposure').textContent, page.$('lab-honesty').textContent], [ANALYSIS_SOURCE_KO, ANALYSIS_RESUME_KO, ANALYSIS_EXPOSURE_KO, ANALYSIS_HONESTY_KO]);
  // The help: its own item, and none of those that are about a postflop solve alone.
  const items = [...HTML.matchAll(/<li id="(help-[a-z-]+)"/g)].map(([, id]) => id);
  assert.ok(items.includes('help-an') && items.length > 1);
  assert.equal(page.$('help-an').hidden, false);
  const postflop = items.filter((id) => id.startsWith('help-post-'));
  assert.deepEqual([postflop.length, postflop.filter((id) => page.$(id).hidden === false)], [8, []]);
  await page.controller.setMode('spot');
  await page.settled();
  assert.deepEqual([page.$('an-panel').hidden, page.$('help-an').hidden, page.$('lab-honesty').textContent, page.$('spot-form').hidden], [true, true, LAB_HONESTY_KO, false]);
  assert.deepEqual(postflop.filter((id) => page.$(id).hidden), []);
  assert.match(page.$('an-games').children[0].textContent, /2026.*6인 · 40핸드/);
});

test('a game’s record: how many of all decisions have a value, both losses, why the others have none, the limits, and where it comes from', async (t) => {
  const rows = [solvedRow({ hand: 1, at: 1, loss: 1.25, best: 'bet' }), pushedRow({ hand: 2, at: 1, loss: 0.5, best: 'allin' }), solvedRow({ hand: 3, at: 1, loss: 6, best: 'bet', outside: true }), solvedRow({ hand: 4, at: 1, compared: 1 }),
    excluded('stack-range', { hand: 5, at: 1 }), excluded('stack-range', { hand: 6, at: 1 }), excluded('multiway', { hand: 7, at: 1 }), notSolved(plannedRow({ hand: 8, at: 1 }), 'deadline')];
  const page = await reading(t, rows, { record: recordOf(A, rows, { unreadableHands: 3 }) });
  const view = page.view();
  for (const text of [ANALYSIS_SOURCE_KO, '전체 8개 결정 가운데 지원 4개', '견줄 행동이 없던 결정은 1개입니다', '칩 EV 손실 1.75BB · $EV 손실 1.75BB', '레인지 밖 가상 비교 1개는 합계에 넣지 않았습니다', '시한 안에 풀지 못함', '읽지 못한 핸드 3개',
    ANALYSIS_NO_VALUE_KO, '프리플랍에서 5~25BB 밖인 좌석이 있음(더 깊은 판의 프리플랍 풀이는 아직 분석에 잇지 않음), 또는 플랍부터의 스택·팟이 푸는 범위 밖: 2개', '플랍을 세 명 이상이 봄: 1개', ANALYSIS_SMALL_KO, ANALYSIS_ROUNDED_KO, ...ANALYSIS_BOUNDS_KO]) assert.ok(view.includes(text), text);
  assert.doesNotMatch(view, /올인 에퀴티 표/, 'nothing is said of a table no decision wants');
  // The seven axes, one at a time; the largest decision of a cell opens it.
  assert.deepEqual(cells(page).slice(1), [['프리플랍', '1', '칩 EV 손실 0.5BB · $EV 손실 0.5BB', '핸드 2 · 0.5BB'], ['턴', '1', '칩 EV 손실 1.25BB · $EV 손실 1.25BB', '핸드 1 · 1.25BB']]);
  const axes = buttons(page).filter((b) => b.dataset.labCell?.startsWith('an:axis:'));
  assert.equal(axes.length, 7);
  for (const axis of axes.map((b) => b.dataset.labCell.slice('an:axis:'.length))) {
    press(page, `axis:${axis}`);
    assert.deepEqual(buttons(page).filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.labCell), [`an:axis:${axis}`]);
    assert.ok(cells(page).length > 1, axis);
  }
  assert.equal(page.svc.values(), 1, 'looking at it another way asks for nothing');
});

test('the decisions: the largest loss first, those outside the sum after them and marked, and those without a value when asked for', async (t) => {
  const rows = [solvedRow({ hand: 1, at: 1, loss: 0.2, best: 'bet' }), solvedRow({ hand: 2, at: 1, loss: 9, best: 'bet', outside: true }), pushedRow({ hand: 3, at: 1, loss: 1.1, best: 'allin' }), excluded('ante', { hand: 4, at: 1 }), solvedRow({ hand: 5, at: 1, compared: 1 }),
    plannedRow({ hand: 6, at: 1 })];
  const page = await reading(t, rows);
  assert.deepEqual(rowsOf(page).map((b) => b.dataset.labCell), ['an:row:3:1', 'an:row:1:1', 'an:row:2:1', 'an:row:5:1']);
  assert.match(rowsOf(page)[2].textContent, /레인지 밖/);
  assert.doesNotMatch(rowsOf(page)[3].textContent, /0BB/, 'nothing to compare it to is not a loss of nothing');
  press(page, 'valueless');
  assert.deepEqual(rowsOf(page).map((b) => b.dataset.labCell).slice(4), ['an:row:4:1', 'an:row:6:1']);
  assert.match(rowsOf(page)[4].textContent, /앤티를 BB의 100%로 정하지 않은 게임/);
  press(page, 'valueless');
  assert.equal(rowsOf(page).length, 4);
});

test('one decision under its row: what was held and played, both losses, how it was solved, and the two ways to look closer', async (t) => {
  const rows = [solvedRow({ hand: 12, at: 2, loss: 1.25, best: 'bet', board: ['Qs', '7h', '2d', '3c'] }), pushedRow({ hand: 13, at: 1, loss: 0.5, best: 'allin' })];
  rows[1] = { ...rows[1], measured: { ...rows[1].measured, stacks: { played: [1003, 2000], bb: 150, solved: [669, 1333], rounded: true, tied: false } } };
  const page = await reading(t, rows);
  assert.deepEqual(rowsOf(page).map((b) => b.getAttribute('aria-expanded')), ['false', 'false']);
  press(page, 'row:12:2');
  assert.deepEqual(rowsOf(page).map((b) => b.getAttribute('aria-expanded')), ['true', 'false']);
  assert.match(page.view(), /칩 EV 손실 1\.25BB/);
  assert.match(page.view(), /0\.290%/, 'the exploitability of its solve');
  const link = [...page.$('lab-view').querySelectorAll('a')].find((a) => a.textContent === '이 핸드 복기');
  assert.equal(link.href, `/replay.html?game=${A}&hand=12#token=${TOKEN}`);
  assert.ok(labels(page).includes('내 핸드에서 보기'));
  // A push/fold decision: its stacks as they were rounded; and "my hands" solves none of it.
  press(page, 'row:13:1');
  assert.match(page.view(), /1,003칩 → 푼 스택 6\.69BB/);
  assert.match(page.view(), /반올림/);
  assert.equal(labels(page).includes('내 핸드에서 보기'), false);
  press(page, 'row:13:1');
  assert.deepEqual(rowsOf(page).map((b) => b.getAttribute('aria-expanded')), ['false', 'false']);
  // To the hand in "my hands", this page's own tab: the values stay behind.
  press(page, 'row:12:2');
  press(page, 'hand');
  await page.settled();
  assert.equal(page.controller.state.mode, 'mine');
  assert.deepEqual(page.svc.sent('/api/lab/hand').map(({ search }) => new URLSearchParams(search).get('hand')), ['12']);
  assert.deepEqual([page.an().record, page.$('an-panel').hidden], [null, true]);
});

test('a long tournament is drawn a hundred rows at a time, and the largest decision of a cell is opened wherever it is', async (t) => {
  const rows = Array.from({ length: 230 }, (_, k) => solvedRow({ hand: k + 1, at: 1, loss: (230 - k) / 100, best: 'bet', street: k === 205 ? 'river' : 'turn' }));
  const page = await reading(t, [...rows, ...Array.from({ length: 5 }, (_, k) => excluded('ante', { hand: 300 + k, at: 1 }))]);
  assert.deepEqual([rowsOf(page).length, labels(page).includes('더 보기(130개 남음)')], [100, true]);
  press(page, 'more');
  assert.equal(rowsOf(page).length, 200);
  press(page, 'largest:리버');
  assert.deepEqual([page.an().picked, rowsOf(page).length, page.doc.activeElement.dataset.labCell], ['206:1', 206, 'an:row:206:1']);
  press(page, 'more');
  assert.equal(rowsOf(page).length, 230);
  press(page, 'valueless');
  assert.equal(rowsOf(page).length, 235);
  assert.equal(page.svc.values(), 1);
  // Another reading of it starts from the first hundred.
  await page.read();
  assert.deepEqual([rowsOf(page).length, page.an().picked], [100, null]);
});

test('decisions that want the three-seat table say how it is made, by the service’s own commands', async (t) => {
  const page = await reading(t, [excluded('table-missing')]);
  assert.match(page.view(), /3인 올인 표가 없음: 1개/);
  assert.match(page.view(), /allin3-v1\.bin/);
  assert.equal([...page.$('lab-view').querySelectorAll('pre')].map((pre) => pre.textContent).join('|'), 'node a\nnode b');
});

test('decisions that only wait or could not be solved have no value either, and that is said where no reason is listed', async (t) => {
  for (const [name, rows] of Object.entries({ waiting: [plannedRow()], unsolved: [notSolved(plannedRow(), 'deadline')] })) {
    const page = await reading(t, rows);
    assert.ok(page.view().includes(ANALYSIS_NO_VALUE_KO), name);
    const svc = analysisService();
    svc.an.all = allOf(rows, [{ gameId: A }]);
    const merged = await analysisTab(t, { svc });
    merged.$('an-all').click();
    await merged.settled();
    assert.ok(merged.view().includes(ANALYSIS_NO_VALUE_KO), `${name}, merged`);
    assert.doesNotMatch(merged.view(), /undefined|: 0개/);
  }
  const valued = await reading(t, [solvedRow({ loss: 1, best: 'bet' })]);
  assert.equal(valued.view().includes(ANALYSIS_NO_VALUE_KO), false, 'every decision has a value');
});

test('the largest decision of a cell says of its loss what its row says, one that rounds to nothing too', async (t) => {
  const page = await reading(t, [solvedRow({ hand: 4, at: 2, loss: 0, chosen: 'check', best: 'bet' })]);
  press(page, 'row:4:2');
  const said = labels(page).filter((label) => label.startsWith('핸드 4'));
  assert.equal(said.length, 2);
  for (const label of said) assert.match(label, /0\.001BB 미만/);
  assert.match(page.view(), /칩 EV 손실 0\.001BB 미만 · \$EV 손실 0\.001BB 미만\./);
});

test('no record and one of other rules are told apart, and neither has a number', async (t) => {
  const none = await reading(t, [], { record: { analysis: null, summary: null } });
  assert.ok(none.view().includes(ANALYSIS_NONE_KO));
  const old = await reading(t, [], { record: { analysis: { gameId: A, outdated: true }, summary: null } });
  assert.ok(old.view().includes(ANALYSIS_OUTDATED_KO));
  for (const page of [none, old]) assert.doesNotMatch(page.view(), /BB|0개/);
});

test('a page that has not read anything says how, and that values are read when asked for', async (t) => {
  const page = await analysisTab(t);
  assert.match(page.view(), /누를 때만 읽습니다/);
  const none = await analysisTab(t, { svc: Object.assign(analysisService(), {}), tab: false });
  none.svc.an.games = [];
  none.$('tab-analysis').click();
  await none.settled();
  assert.match(none.$('an-list').textContent, /끝난 토너먼트의 기록이 없습니다/);
  assert.deepEqual([none.$('an-games').disabled, none.$('an-start').disabled, none.$('an-read').disabled, none.$('an-all').disabled], [true, true, true, false]);
});

test('every record as one sum: which games are in it and which are not, no single decision, and each game’s own record a button away', async (t) => {
  const rows = [solvedRow({ hand: 1, at: 1, loss: 1.25, best: 'bet' }), pushedRow({ hand: 2, at: 1, loss: 0.5, best: 'allin' }), excluded('ante', { hand: 3, at: 1 })];
  const svc = analysisService();
  svc.an.records[B] = recordOf(B, [rows[1]]);
  svc.an.all = allOf(rows, [{ gameId: A }, { gameId: B }, { gameId: C, state: 'outdated', savedAt: null }], { unread: 2, unreadableHands: 1 });
  const page = await analysisTab(t, { svc });
  page.$('an-all').click();
  await page.settled();
  for (const text of ['전체 3개 결정 가운데 지원 2개', '칩 EV 손실 1.75BB', ANALYSIS_SMALL_KO, ANALYSIS_ROUNDED_KO, ANALYSIS_NO_VALUE_KO, ANALYSIS_SOURCE_KO, ...ANALYSIS_BOUNDS_KO]) assert.ok(page.view().includes(text), text);
  assert.match(page.view(), /2개/);
  assert.equal(rowsOf(page).length, 0);
  assert.equal(cells(page)[0].some((head) => head.includes('가장 큰 결정')), false);
  press(page, `game:${B}`);
  await page.settled();
  assert.deepEqual(svc.asked(), ['analyses', `analysis?game=${B}`]);
  assert.deepEqual([page.an().gameId, page.$('an-games').value, page.an().all, page.an().record.gameId], [B, B, null, B]);
  assert.match(page.view(), /칩 EV 손실 0\.5BB/);

  svc.an.all = { games: [{ gameId: C, state: 'corrupt', savedAt: null }], summary: null, unread: 0 };
  page.$('an-all').click();
  await page.settled();
  assert.match(page.view(), /합칠 수 있는 기록이 없습니다/);
  assert.doesNotMatch(page.view(), /BB/);
});

test('a tournament of several prizes: what was played for and won, both units, what each solve says, and the limits of what is on screen', async (t) => {
  const rows = [solvedRow({ hand: 1, at: 1, prizes: ICM, loss: 0.2, prize: 0.9, best: 'bet', seats: 4, paid: 3, second: { best: 'bet' } }), pushedRow({ hand: 2, at: 1, prizes: LINEAR, loss: 1.5, prize: 0.3, best: 'allin', seats: 2, paid: 3 }),
    unsolvedRow('deadline', { hand: 3, at: 1, side: 'prize', projected: ['ante'], anteBb: 1 })];
  const terms = { shares: [...SNG_50_30_20], result: { place: 2, placeTo: 2, share: 0.3 } };
  const page = await reading(t, rows, { record: recordOf(A, rows, { terms }) });
  const view = page.view();
  for (const text of ['칩 EV 손실 1.7BB · $EV 손실 1.2BB · 전체 상금의 1.20%.', '상금: 1위부터 50% · 30% · 20%. 실제 결과: 2위, 전체 상금의 30%.', ANALYSIS_UNIT_KO, '$EV 풀이를 따로 한 결정 1개는', ANALYSIS_ANTE_RANGES_KO]) assert.ok(view.includes(text), text);
  assert.doesNotMatch(view, /승자 독식이라/);
  // The largest loss of prize money first, though it lost fewer chips.
  assert.deepEqual(rowsOf(page).map((b) => b.dataset.labCell), ['an:row:1:1', 'an:row:2:1']);
  assert.equal(cells(page)[0].at(-1), '$EV 손실이 가장 큰 결정');
  press(page, 'axis:pressure');
  assert.deepEqual(cells(page).slice(1).map(([name, count]) => [name, count]), [['버블', '1'], ['상금권', '1']]);
  press(page, 'row:1:1');
  assert.match(page.view(), /\$EV: 고른 행동 체크 → 값이 가장 높은 행동 벳\. 손실 0\.9BB/);
  press(page, 'valueless');
  press(page, 'row:3:1');
  assert.match(page.view(), /BB 앤티 1BB/);
  assert.match(page.view(), /\$EV 풀이: 시한 안에 끝나지 않아 값을 내지 않았습니다/);
  // Of several games: the limits are those of what is in the sum, and no one game's result is there.
  const svc = analysisService();
  const winner = [solvedRow({ hand: 5, at: 1, loss: 1, best: 'bet' })];
  svc.an.all = allOf([...rows, ...winner], [{ gameId: A }, { gameId: B }]);
  const merged = await analysisTab(t, { svc });
  merged.$('an-all').click();
  await merged.settled();
  for (const text of ['전체 상금의 비율은 토너먼트마다', ANALYSIS_UNIT_KO, '$EV 풀이를 따로 한 결정 1개는']) assert.ok(merged.view().includes(text), text);
  assert.doesNotMatch(merged.view(), /실제 결과|앤티 없는 기준표|승자 독식이라/);
});

test('a service of before the prizes, whose answers name no rules: the page says of them what it said then, and makes up nothing', async (t) => {
  const rows = [solvedRow({ hand: 1, at: 1, loss: 1.25, best: 'bet', board: ['Qs', '7h', '2d', '3c'] }), pushedRow({ hand: 2, at: 1, loss: 0, chosen: 'fold', best: 'allin' }), excluded('ante', { hand: 3, at: 1 }), excluded('payouts', { hand: 4, at: 1 }), notSolved(plannedRow({ hand: 5, at: 1 }), 'deadline')];
  const svc = analysisService({ capabilities: { labAnalysis: 1 } });
  svc.an.all = beforePrizes(allOf(rows, [{ gameId: A }]));
  const page = await reading(t, rows, { svc, record: beforePrizes(recordOf(A, rows)) });
  const checked = (view) => {
    for (const text of ['칩 EV 손실 1.25BB · $EV 손실 1.25BB (승자 독식이라 두 값이 같습니다).', '앤티가 있는 핸드: 1개', '여러 순위에 상금이 있는 토너먼트: 1개', ...ANALYSIS_BOUNDS_KO]) assert.ok(view.includes(text), text);
    assert.doesNotMatch(view, /전체 상금의|실제 결과|상금까지|100%로 정하지 않은|undefined|NaN|\$EV 풀이/);
  };
  checked(page.view());
  assert.equal(buttons(page).filter((b) => b.dataset.labCell?.startsWith('an:axis:')).length, 6);
  assert.deepEqual(cells(page).slice(1).map((row) => row.at(-1)), ['핸드 2 · 0.001BB 미만', '핸드 1 · 1.25BB']);
  press(page, 'valueless');
  for (const id of ['1:1', '2:1', '3:1', '5:1']) { press(page, `row:${id}`); checked(page.view()); }
  page.$('an-all').click();
  await page.settled();
  checked(page.view());
  // (A page left at the axis of the prizes when the service was put back: these sums have none, and are shown by the first there is.)
  const kept = await reading(t, rows);
  press(kept, 'axis:pressure');
  assert.equal(cells(kept)[0][0], '상금까지');
  kept.svc.an.records[A] = beforePrizes(recordOf(A, rows));
  kept.$('an-read').click();
  await kept.settled();
  checked(kept.view());
  assert.deepEqual([cells(kept)[0][0], cells(kept).length > 1], ['거리', true]);
});

test('what the service says is read for what it is by the words alone: a page that was loaded before the prizes gets the words of both', () => {
  // The page and its words are two files, read as they are asked for: over an update the one can be of before and the other of after.
  const rows = [solvedRow({ hand: 1, at: 1, loss: 1.25, best: 'bet' }), excluded('ante', { hand: 3, at: 1 })];
  const { summary: { totals }, analysis: { decisions } } = beforePrizes(recordOf(A, rows));
  assert.match(analysisSummaryView({ totals }).loss, /칩 EV 손실 1\.25BB · \$EV 손실 1\.25BB \(승자 독식이라 두 값이 같습니다\)\.$/);
  assert.deepEqual(analysisReasonRows(totals).map(({ label }) => label), ['앤티가 있는 핸드']);
  assert.deepEqual(decisions.map((row) => analysisOutcome(row)), ['칩 EV 손실 1.25BB · $EV 손실 1.25BB', '앤티가 있는 핸드']);
  assert.match(analysisDecisionView(decisions[1]).result[0], /^값 없음 — 앤티가 있는 핸드\.$/);
});

test('a link of the play record chooses its tournament on the tab: nothing is read, nothing is started, and a game the list does not hold has an entry', async (t) => {
  const far = 'abcdef01-1111-4111-8111-111111111111';
  for (const gameId of [B, far]) {
    const page = await analysisTab(t, { search: `?analysis=${gameId}`, tab: false });
    assert.deepEqual([page.controller.state.mode, page.an().gameId, page.$('an-games').value], ['analysis', gameId, gameId]);
    assert.deepEqual(page.svc.asked(), []);
    assert.equal(page.$('an-games').children.length, gameId === far ? 4 : 3);
    if (gameId === far) assert.match(page.$('an-games').children[0].textContent, /^게임 abcdef01$/);
    await page.start();
    assert.deepEqual(page.svc.sent('/api/lab/analysis-start').map(({ body }) => body), [{ gameId }]);
  }
  // The one tournament there is: its entry says what the list says of it once that is read.
  const svc = analysisService();
  svc.an.games = [gameRow(B)];
  const one = await analysisTab(t, { svc, search: `?analysis=${B}`, tab: false });
  assert.deepEqual([...one.$('an-games').children].map((node) => node.textContent), [analysisGameLabel(gameRow(B))]);
  const old = await analysisTab(t, { svc: analysisService({ capabilities: { solverLab: 1 } }), search: `?analysis=${B}`, tab: false });
  assert.deepEqual([old.controller.state.mode, old.$('tab-analysis').hidden, old.svc.requests.length], ['spot', true, 2]);
  const odd = await analysisTab(t, { search: '?analysis=../etc', tab: false });
  assert.equal(odd.controller.state.mode, 'spot');
});

test('a paint that fails leaves nothing of the analysis on screen where it had to come off', async (t) => {
  const rows = [solvedRow({ hand: 1, at: 1, loss: 1.25, best: 'bet' })];
  for (const [name, off] of [['minute', (page) => page.hide()], ['lock', async (page) => { page.svc.locked = 'GRID_LOCKED'; page.checkGate(); await page.settled(); }], ['tab', (page) => page.controller.setMode('spot')],
    ['game', (page) => page.pick('an-games', B)], ['refused', async (page) => { page.svc.refusals['/api/lab/analysis-run'] = { ok: false, code: 'UNAUTHORIZED' }; await page.poll(); }]]) {
    const svc = analysisService();
    svc.an.records[A] = recordOf(A, rows);
    const page = await running(t, { svc });
    await page.read();
    assert.match(page.view(), /1\.25BB/);
    const mend = page.breakPaint('solve-line');
    await off(page);
    await page.settled();
    assert.doesNotMatch(page.view(), /1\.25BB/, name);
    if (name !== 'game') assert.doesNotMatch(page.runLine(), /3\/10/, name);
    if (name === 'refused') assert.deepEqual([page.$('an-games').children.length, page.$('an-stop').hidden, page.$('an-list').textContent], [0, true, '']);
    mend({ paint: name !== 'refused' });
  }
});

test('the run’s line names the tournament only with how it stands', async (t) => {
  const svc = analysisService();
  svc.an.games = GAMES.map((gameId, k) => gameRow(gameId, { completedHandCount: 10 + k }));
  const page = await running(t, { svc });
  assert.match(page.runLine(), /10핸드 — 분석 중/);
  page.hide();
  assert.doesNotMatch(page.runLine(), /핸드 —/);
  page.svc.locked = 'GRID_LOCKED';
  page.back();
  await page.settled();
  assert.doesNotMatch(page.runLine(), /핸드 —|\d\/\d/);
  assert.equal(page.$('an-stop').disabled, false);
});

test('the page against the real service: a finished tournament listed, analysed, and its record on screen', async (t) => {
  const store = createOwnedTempDir('lab-analysis-page');
  const hand = (script) => ({ hero: 'BTN/SB', holes: { user: ['As', 'Ad'], p1: ['Qh', '3h'] }, board: ['Ks', '9d', '4c', '7h', '2s'], script: { preflop: script } });
  const { gameId } = await playScriptedHands(store, { aiCount: 1, startStack: 1000, blinds0: [50, 100], stacks: { user: 1500, p1: 1000 },
    hands: [hand({ 'BTN/SB': [['fold']] }), hand({ 'BTN/SB': [['raise', 200]] }), hand({ 'BTN/SB': [['raise', 1500]], BB: [['call']] })] });
  const server = await startDrillServer({ storeDir: store, token: TOKEN });
  t.after(() => server.close());
  const asked = [];
  const page = await open(t, { svc: { fetcher: (path, init) => { asked.push(path); return fetch(`http://127.0.0.1:${server.port}${path}`, init); } } });
  assert.equal(page.$('tab-analysis').hidden, false);
  page.$('tab-analysis').click();
  await page.settled();
  assert.deepEqual([page.controller.state.an.gameId, page.$('an-games').children.length], [gameId, 1]);
  assert.match(page.$('an-games').children[0].textContent, /2인 · 3핸드$/);
  assert.equal(asked.some((path) => path.startsWith('/api/lab/analys')), false);
  page.$('an-start').click();
  await page.settled();
  const until = Date.now() + 60_000;
  while (page.controller.state.an.run) { assert.ok(Date.now() < until, 'the analysis ends'); await new Promise((resolve) => { setTimeout(resolve, 25); }); await page.poll(); }
  assert.match(page.$('an-line').textContent, /분석이 끝났습니다\. 결정 3\/3개까지/);
  page.$('an-read').click();
  await page.settled();
  assert.match(page.view(), /전체 3개 결정 가운데 지원 2개/);
  assert.deepEqual(rowsOf(page).map((b) => b.dataset.labCell), ['an:row:1:0', 'an:row:3:0']);
  press(page, 'valueless');
  assert.match(rowsOf(page)[2].textContent, /핸드 2 .*내 행동이 푸는 게임에 없음/);
  press(page, 'row:1:0');
  assert.match(page.view(), /고른 행동 폴드 → 값이 가장 높은 행동 올인/);
  assert.match(page.view(), /1,500칩 → 푼 스택 15\.00BB/);
  assert.equal(page.view().includes('Q'), false, 'nothing of the other seat’s cards');
  page.$('an-all').click();
  await page.settled();
  assert.match(page.view(), /저장된 분석을 합친 것/);
  assert.match(page.view(), /전체 3개 결정 가운데 지원 2개/);
});

// ---- #596 -----------------------------------------------------------------------------------------------------------
test('a hand come to from its analysis is solved with the bet sizes the analysis solved it with, until the user picks others (#596)', async (t) => {
  const listed = ['turn', 'river'].map((street, k) => ({ decisionId: `d-${street}`, street, action: 'check', amount: 0, eligible: true, reason: null, at: k }));
  const flop = { decisionId: 'd-flop', street: 'flop', action: 'check', amount: 0, eligible: true, reason: null };
  const presets = { ...PRESETS, labViews: 1 };
  const answers = { '/api/lab/hand': (_body, query) => ({ ok: true, bigBlind: 100, tournament: true, decisions: query.get('street') === 'flop' ? [flop] : listed }) };
  const rows = [solvedRow({ hand: 12, at: 1, street: 'flop' }), solvedRow({ hand: 12, at: 2, street: 'turn', loss: 1.25, best: 'bet' }), solvedRow({ hand: 12, at: 3, street: 'river' }), solvedRow({ hand: 13, at: 1, street: 'river' })];
  // (The record's word for each street of the hand, whatever another hand's is.)
  for (const [k, tree] of [[0, 'minimal'], [2, 'light']]) rows[k] = { ...rows[k], measured: { ...rows[k].measured, tree } };
  const come = async () => {
    const page = await reading(t, rows, { presets, answers });
    press(page, 'row:12:2');
    press(page, 'hand');
    await page.settled();
    assert.equal(page.controller.state.mode, 'mine');
    return page;
  };
  const asked = async (page, box, nth = 0) => {
    [...page.$(box).querySelectorAll('button')][nth].click();
    await page.settled();
    return page.svc.sent('/api/lab/hand-spot').at(-1).body.tree;
  };
  const page = await come();
  // (The form is at the turn, at its light setting as it opens.)
  assert.equal(await asked(page, 'hand-panel'), 'standard', 'the turn, as the record says');
  assert.equal(await asked(page, 'flop-hand-panel'), 'minimal', 'the flop, though the form is at the turn');
  assert.equal(await asked(page, 'hand-panel', 1), 'light', 'the river, as well');
  // A spot of the form's own is made with what the user has on it.
  page.$('tab-spot').click();
  await page.settled();
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.deepEqual([page.$('f-tree').value, page.svc.sent('/api/lab/spot').at(-1).body.tree], ['light', 'light']);
  page.$('tab-mine').click();
  await page.settled();
  assert.equal(await asked(page, 'hand-panel'), 'standard', 'the hand is still the one come to');
  // A setting picked on the form since is the one.
  page.pick('f-tree', 'light');
  assert.equal(await asked(page, 'hand-panel'), 'light');
  assert.equal(await asked(page, 'flop-hand-panel'), 'light');
  // So is a street picked, with the setting the form has there; and another hand is not the one that was come to.
  const other = await come();
  other.pick('f-street', 'flop');
  other.pick('f-tree', 'light');
  assert.equal(await asked(other, 'flop-hand-panel'), 'light');
  const next = await come();
  await next.controller.openHand(A, 13);
  await next.settled();
  assert.equal(await asked(next, 'flop-hand-panel'), 'light', 'of another hand nothing is known');
  // One that was not come to from an analysis: as before.
  const plain = await open(t, { svc: analysisService({ presets, answers }), search: `?game=${A}&hand=12` });
  await plain.settled();
  assert.equal(await asked(plain, 'hand-panel'), 'light');
});

test('a reading of the record that failed can be made again with the page\'s own button, and only as the user says so (#596)', async (t) => {
  const svc = analysisService();
  svc.an.records[A] = recordOf(A, [solvedRow({ hand: 1, at: 1, loss: 1.25, best: 'bet' })]);
  const page = await analysisTab(t, { svc });
  const retry = page.$('lab-retry');
  assert.equal(retry.hidden, true);
  for (const [route, read, sent] of [['/api/lab/analysis', 'an-read', `analysis?game=${A}`], ['/api/lab/analyses', 'an-all', 'analyses']]) {
    svc.refusals[route] = { ok: false, code: 'LOCKED' };
    page.$(read).click();
    await page.settled();
    assert.deepEqual([page.an().error, retry.hidden], ['LOCKED', false], route);
    const before = svc.values();
    // Coming round by itself, a gate check or a look at the tab reads nothing.
    await page.controller.checkGate();
    await page.settled();
    assert.equal(svc.values(), before, route);
    retry.click();
    await page.settled();
    assert.deepEqual([svc.values(), svc.asked().at(-1)], [before + 1, sent], route);
    assert.deepEqual([page.an().error, retry.hidden, Boolean(page.an().record ?? page.an().all)], [null, true, true], route);
  }
  // It goes with what it was of: another game picked, a start, a cover, another tab.
  const fail = async () => { svc.refusals['/api/lab/analysis'] = { ok: false, code: 'LOCKED' }; await page.read(); assert.equal(retry.hidden, false); };
  for (const [what, leave] of [['another game', () => page.controller.anChoose(B)], ['a cover', () => { page.hide(); page.back(); }], ['another tab', async () => { await page.controller.setMode('spot'); await page.controller.setMode('analysis'); }], ['a start', () => page.start()]]) {
    await fail();
    const before = svc.values();
    await leave();
    await page.settled();
    assert.deepEqual([page.an().error, page.controller.state.retryContent, retry.hidden, svc.values()], [null, null, true, before], what);
  }
  // One the authorization went with leaves nothing to press.
  svc.refusals['/api/lab/analysis'] = { ok: false, code: 'UNAUTHORIZED' };
  await page.controller.anRead(A);
  await page.settled();
  assert.deepEqual([page.controller.state.retryContent, retry.hidden], [null, true]);
});

test('the button of a tab\'s own read that failed stays through what is heard of the turn or river solve meanwhile (#596)', async (t) => {
  const failed = async (page) => {
    page.svc.refusals['/api/lab/analysis'] = { ok: false, code: 'LOCKED' };
    await page.read();
    assert.deepEqual([page.an().error, page.$('lab-retry').hidden], ['LOCKED', false]);
  };
  const still = async (page, said) => {
    assert.deepEqual([page.an().error, page.$('lab-retry').hidden], ['LOCKED', false], said);
    page.$('lab-retry').click();
    await page.settled();
    assert.deepEqual([page.an().error, page.$('lab-retry').hidden, Boolean(page.an().record)], [null, true, true], said);
  };
  const solving = async () => {
    const page = await analysisTab(t, { tab: false });
    page.$('spot-form').dispatch('submit');
    await page.settled();
    page.svc.at(10, 'running');
    page.$('tab-analysis').click();
    await page.settled();
    return page;
  };
  // It goes on, and is over.
  const turn = await solving();
  await failed(turn);
  turn.svc.at(20, 'done');
  await turn.poll();
  assert.equal(turn.controller.state.solve.revision, 20);
  await still(turn, 'a solve that went on');
  // Its progress could not be read, and is asked for again.
  const stalled = await solving();
  // (The page gives up after some looks in a row that failed.)
  for (let looks = 0; !stalled.controller.state.stalled && looks < 20; looks += 1) {
    stalled.svc.refusals['/api/lab/solve'] = { ok: false, code: 'CONNECTION' };
    await stalled.poll();
  }
  assert.equal(stalled.controller.state.stalled, true);
  await failed(stalled);
  await stalled.controller.recheck();
  await stalled.settled();
  await still(stalled, 'a solve looked at again');
  // It is gone.
  const gone = await solving();
  await failed(gone);
  gone.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_NOT_FOUND' };
  await gone.poll();
  assert.equal(gone.controller.state.solve, null);
  await still(gone, 'a solve that is gone');
});

test('the button of a tab\'s own read that failed goes with a cover and with its tab also when the paint after it fails (#596)', async (t) => {
  for (const [what, leave] of [['a cover', (page) => page.hide()], ['another tab', (page) => page.controller.setMode('spot')]]) {
    const page = await analysisTab(t);
    page.svc.refusals['/api/lab/analysis'] = { ok: false, code: 'LOCKED' };
    await page.read();
    const retry = page.$('lab-retry'); // (read off the element itself: the page is kept from finding it)
    assert.equal(retry.hidden, false);
    const mend = page.breakPaint('lab-retry');
    await leave(page);
    await page.settled();
    assert.equal(retry.hidden, true, what);
    mend();
  }
});

test('a reading on its way as an analysis is started says nothing of its failure beside the analysis (#596)', async (t) => {
  const page = await analysisTab(t);
  page.svc.refusals['/api/lab/analysis'] = { ok: false, code: 'LOCKED' };
  const held = page.svc.hold('/api/lab/analysis');
  page.$('an-read').click();
  await held.reached;
  page.$('an-start').click();
  held.go();
  await page.settled();
  assert.deepEqual([page.an().run?.id, page.an().error, page.controller.state.retryContent, page.$('lab-retry').hidden], ['flop-run-1', null, null, true]);
});
