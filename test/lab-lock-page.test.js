// Locks set by hand on the lab page (#487 PR-C design 4.8), as the user sees them, against a scripted study service
// (test/helpers/lab-page-harness.mjs): a service that says `locks: 1` is offered them, one that does not (an older study
// service, which would refuse the request) is not; what a lock is sent with, what the locked solve says of itself, going on
// with it, letting go of it, asking again after a refusal, and why a lock was refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LAB_LOCK_FULL_KO, LAB_LOCK_HONESTY_KO, LAB_VIEWS_READING_KO, labError } from '../server/drill-public/lab-format.js';
import { GAME, PRESETS, open, service, stoppedFlop } from './helpers/lab-page-harness.mjs';
import { treePreset } from '../training/solver/presets.js';

const LOCKS = { ...PRESETS, locks: 1 };
const HASH = 'a'.repeat(64);
const lockOf = (paths) => ({ paths, nodes: paths.length });
/** The scripted service: a start with locks is another solve that says them (going on with that one when they are all kept and
 * it is named), and its nodes say which of them are locked, with the basis each was made from. */
function lockService({ presets = LOCKS, answers = {} } = {}) {
  let made = 0;
  return service({ presets, answers: {
    ...answers,
    '/api/lab/solve': (body, query, svc, base) => {
      if (body === undefined || !Array.isArray(body.locks)) return base(body, query);
      if (svc.locked) return { ok: false, code: svc.locked };
      const paths = body.locks.map((lock) => lock.path);
      const kept = body.locks.every((lock) => lock.frequencies === null);
      if (kept && svc.solve?.solveId === body.replace) { svc.at(svc.solve.iteration, 'running', { target: body.iterations ?? 300, locks: lockOf(paths) }); return { ok: true, solve: svc.solve }; }
      made += 1;
      svc.solve = { solveId: `locked-${made}`, spotId: body.spotId, state: 'running', locks: lockOf(paths) };
      return { ok: true, solve: svc.solve };
    },
    '/api/lab/node': (body, query, svc, base) => {
      const said = base(body, query);
      if (!said.ok || !svc.solve.locks) return said;
      const locked = svc.solve.locks.paths.some((path) => JSON.stringify(path) === JSON.stringify(body.path));
      return { ...said, node: { ...said.node, ...(locked ? { locked: true } : {}) }, locked: { nodes: svc.solve.locks.nodes, hash: HASH },
        lockBases: svc.solve.locks.paths.map((path) => ({ path, iteration: 40, gapShare: 0.004 })) };
    },
  } });
}
async function riverSolved(page) {
  page.pick('f-street', 'river');
  page.$('spot-form').dispatch('submit');
  await page.settled();
  page.svc.at(40, 'done');
  await page.poll();
  assert.match(page.view(), /팟 40001BB/);
}
const lockButton = (page) => [...page.$('lab-view').querySelectorAll('button')].find((node) => node.textContent === '이 노드 고정') ?? null;
const input = (page, a) => page.$('lab-view').querySelector(`[data-lab="lock-pct-${a}"]`);
const write = (page, values) => values.forEach((value, a) => { const node = input(page, a); node.value = value; node.dispatch('input'); });
const starts = (page) => page.svc.sent('/api/lab/solve', 'POST').map((request) => request.body);
// That a node is not on the screen, said as a yes or no: a failing `assert.equal(node, null)` prints the node with the whole small
// DOM it hangs in, which on this page takes minutes and all the run's memory instead of failing (mutation testing ran into it).
const gone = (node, what) => assert.equal(node === null, true, `${what} is on the screen`);

test('an older study service, which says nothing of locks, is offered none, and asked for none; tendencies only beside locks', async (t) => {
  // (Main's presets; and a service that would say `tendency` and not `locks`, which none does: no lock, so no tendency either.)
  for (const presets of [PRESETS, { ...PRESETS, tendency: true }]) {
    const page = await open(t, { svc: lockService({ presets }) });
    await riverSolved(page);
    gone(lockButton(page), 'the lock button');
    gone(page.$('lab-view').querySelector('[data-lab="lock"]'), 'the lock panel');
    gone(page.$('lab-view').querySelector('[data-lab="tendency"]'), 'the tendency panel');
    assert.ok(starts(page).every((body) => !('locks' in body) && !('basis' in body)));
    assert.equal(page.svc.sent('/api/lab/tendency-seats').length + page.svc.sent('/api/lab/tendency').length, 0);
  }
  // `locks: 1` without `tendency`: the lock, and no tendency panel.
  const page = await open(t, { svc: lockService() });
  await riverSolved(page);
  assert.notEqual(lockButton(page), null);
  gone(page.$('lab-view').querySelector('[data-lab="tendency"]'), 'the tendency panel');
  // With both: the panel.
  const both = await open(t, { svc: lockService({ presets: { ...LOCKS, tendency: true } }) });
  await riverSolved(both);
  assert.notEqual(both.$('lab-view').querySelector('[data-lab="tendency"]'), null);
});

test('a node is locked at the frequencies written, the spot solved again with it; the solve says what it is, goes on as itself, and lets go of it', async (t) => {
  const page = await open(t, { svc: lockService() });
  await riverSolved(page);
  lockButton(page).click();
  await page.settled();
  // The inputs start at the node's overall frequencies, with the basis said.
  assert.deepEqual([input(page, 0).value, input(page, 1).value], ['50', '50']);
  assert.match(page.view(), /기준 풀이: 반복 40회/);
  // A sum other than 100 is not sent.
  write(page, ['90', '0']);
  page.press('고정하고 다시 풀기');
  await page.settled();
  assert.match(page.view(), /빈도의 합이 100%여야 합니다\(지금 90%\)/);
  assert.equal(starts(page).length, 1, 'nothing sent');
  write(page, ['100', '0']);
  page.press('고정하고 다시 풀기');
  await page.settled();
  assert.deepEqual(starts(page).at(-1), { spotId: 'spot-1', replace: 'solve-1', locks: [{ path: [], frequencies: [1, 0] }], basis: { revision: 40 } });
  page.svc.at(80, 'done', { locks: lockOf([[]]) });
  await page.poll();
  const view = page.view();
  assert.match(view, /고정한 노드 1개/);
  assert.match(view, /고정 1: 첫 결정/);
  assert.match(view, /직접 정한 고정입니다: 강도 순으로 채워 블러프가 없습니다\. 빈도는 반복 40회 풀이의 도달 기준입니다\./);
  assert.doesNotMatch(view, /봇의 결정/);
  assert.ok(page.$('lab-honesty').textContent.includes(LAB_LOCK_HONESTY_KO));
  gone(lockButton(page), 'the lock button of a locked node (let go of, not locked again)');
  // More of it: the same solve, by its id, with its locks kept (to its target and a hundred more: 300 + 100 over 2 × 80).
  page.$('solve-more').click();
  await page.settled();
  assert.deepEqual(starts(page).at(-1), { spotId: 'spot-1', iterations: 400, locks: [{ path: [], frequencies: null }], replace: 'locked-1' });
  page.svc.at(400, 'done', { locks: lockOf([[]]) });
  await page.poll();
  assert.match(page.view(), /고정한 노드 1개/);
  // Let go of it: the spot solved again without it.
  page.press('이 노드 고정 풀기');
  await page.settled();
  assert.deepEqual(starts(page).at(-1), { spotId: 'spot-1', replace: 'locked-1' });
});

test('a lock asked again after a refusal that may pass is asked with its locks and basis; a refusal with a reason says it', async (t) => {
  const page = await open(t, { svc: lockService() });
  await riverSolved(page);
  lockButton(page).click();
  await page.settled();
  write(page, ['100', '0']);
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_BUSY' };
  page.press('고정하고 다시 풀기');
  await page.settled();
  assert.equal(page.$('lab-retry-change').hidden, false);
  page.$('lab-retry-change').click();
  await page.settled();
  const [first, again] = starts(page).slice(-2);
  assert.deepEqual(again, first);
  assert.deepEqual(again.locks, [{ path: [], frequencies: [1, 0] }]);
  // Refused for a reason of its own: said in its words.
  page.svc.at(80, 'done', { locks: lockOf([[]]) });
  await page.poll();
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_STALE', reason: 'lock-basis' };
  page.$('solve-more').click();
  await page.settled();
  assert.ok(page.status().includes(labError('LAB_STALE', { code: 'LAB_STALE', reason: 'lock-basis' })), page.status());
});

test('a flop solve, a tournament spot and a solve against a bot are offered no lock, by a service that takes locks', async (t) => {
  const flop = await open(t, { svc: lockService() });
  await stoppedFlop(flop);
  gone(lockButton(flop), 'the lock button of a flop solve');
  gone(flop.$('lab-view').querySelector('[data-lab="lock"]'), 'the lock panel of a flop solve');
  // A tournament spot: its spec says the utility it is solved with.
  const icm = await open(t, { svc: lockService({ answers: { '/api/lab/spot': (body, query, svc, base) => {
    const made = base(body, query);
    return { ...made, spec: { ...made.spec, utility: { kind: 'icm', stacks: [30, 25, 20], payouts: [5000, 3000, 2000], seats: [0, 1] } } };
  } } }) });
  await riverSolved(icm);
  gone(lockButton(icm), 'the lock button of a tournament spot');
  // A solve against a bot, ended.
  const bot = await open(t, { svc: lockService({ presets: { ...LOCKS, exploit: { policies: ['calling-station-v3'] } } }) });
  bot.pick('f-street', 'river');
  bot.pick('f-bot', 'calling-station-v3');
  bot.$('f-bot-side').value = '0';
  bot.$('spot-form').dispatch('submit');
  await bot.settled();
  assert.deepEqual(starts(bot).at(-1).exploit, { policyId: 'calling-station-v3', side: 0 });
  bot.svc.at(40, 'done', { exploit: { policyId: 'calling-station-v3', side: 0, phase: 'done' } });
  await bot.poll();
  assert.match(bot.view(), /팟 40001BB/);
  gone(lockButton(bot), 'the lock button of a solve against a bot');
  // (The same service offers one on a river solve in chips of no bot.)
  const plain = await open(t, { svc: lockService() });
  await riverSolved(plain);
  assert.notEqual(lockButton(plain), null);
});

test('a lock being written is of the revision it was opened on; a node held is not opened again; a second lock keeps the first', async (t) => {
  const page = await open(t, { svc: lockService() });
  await riverSolved(page);
  lockButton(page).click();
  await page.settled();
  assert.notEqual(input(page, 0), null);
  // The solve goes on before anything is locked: what was being written was of revision 40, and goes.
  page.$('solve-more').click();
  await page.settled();
  page.svc.at(400, 'done');
  await page.poll();
  gone(input(page, 0), 'the lock opened on an earlier revision');
  assert.notEqual(lockButton(page), null);
  lockButton(page).click();
  await page.settled();
  write(page, ['100', '0']);
  page.press('고정하고 다시 풀기');
  await page.settled();
  assert.deepEqual(starts(page).at(-1), { spotId: 'spot-1', replace: 'solve-1', locks: [{ path: [], frequencies: [1, 0] }], basis: { revision: 400 } });
  page.svc.at(480, 'done', { locks: lockOf([[]]) });
  await page.poll();
  // The root is held: asked to open its lock, nothing opens.
  page.controller.openLock();
  assert.equal(page.controller.lockDraft(), null);
  gone(input(page, 0), 'a lock opened on a node held');
  // A second node locked: the first is kept, by its path, with no frequencies.
  await page.controller.descend(0);
  await page.settled();
  assert.deepEqual(page.controller.state.path, [0]);
  lockButton(page).click();
  await page.settled();
  write(page, ['0', '100']);
  page.press('고정하고 다시 풀기');
  await page.settled();
  assert.deepEqual(starts(page).at(-1), { spotId: 'spot-1', replace: 'locked-1', locks: [{ path: [], frequencies: null }, { path: [0], frequencies: [0, 1] }], basis: { revision: 480 } });
});

test('a lock waiting its turn behind a check that finds a measurement run open is not sent', async (t) => {
  const page = await open(t, { svc: lockService() });
  await riverSolved(page);
  lockButton(page).click();
  await page.settled();
  write(page, ['100', '0']);
  const before = starts(page).length;
  page.svc.locked = 'GRID_LOCKED';
  page.checkGate();
  await page.controller.lockNode();
  await page.settled();
  assert.equal(starts(page).length, before);
  assert.equal(page.controller.state.locked, true);
});

test('a tendency answer that restricts the page takes the content off whatever was asked for since; only one let through renews the minute (c1)', async (t) => {
  const page = await open(t, { svc: lockService({ presets: { ...LOCKS, tendency: true }, answers: {
    '/api/lab/tendency-seats': () => ({ ok: true, seats: [{ playerId: 'p2', name: '봇 2' }], hands: 12, running: false }),
    '/api/lab/tendency': () => ({ ok: true, seats: [{ name: '봇 2' }], games: 1, hands: 12, skipped: 0, streets: {} }),
  } }) });
  await riverSolved(page);
  // A lost connection, the drill lock not to be had, a refusal: nothing says that the gate let anything through.
  for (const code of ['CONNECTION', 'LOCKED', 'LAB_BUSY']) {
    const minutes = page.minutes();
    page.svc.refusals['/api/lab/tendency-seats'] = { ok: false, code };
    await page.controller.tendencyGame(GAME);
    await page.settled();
    assert.equal(page.minutes(), minutes, `seats: ${code}`);
  }
  let minutes = page.minutes();
  await page.controller.tendencyGame(GAME);
  await page.settled();
  assert.equal(page.minutes(), minutes + 1, 'the seats came through the gate');
  page.controller.pickTendencySeat('p2', true);
  for (const code of ['CONNECTION', 'LOCKED', 'LAB_BUSY']) {
    minutes = page.minutes();
    page.svc.refusals['/api/lab/tendency'] = { ok: false, code };
    await page.controller.readTendency();
    await page.settled();
    assert.equal(page.minutes(), minutes, `counts: ${code}`);
  }
  minutes = page.minutes();
  await page.controller.readTendency();
  await page.settled();
  assert.equal(page.minutes(), minutes + 1, 'the counts came through the gate');
  // A game's seats are asked for, and another game (none) before the answer comes: the answer is that a measurement run is
  // open, and the strategy comes off all the same.
  const held = page.svc.hold('/api/lab/tendency-seats');
  page.svc.refusals['/api/lab/tendency-seats'] = { ok: false, code: 'GRID_LOCKED' };
  const asked = page.controller.tendencyGame(GAME);
  await held.reached;
  await page.controller.tendencyGame('');
  held.go();
  await asked;
  await page.settled();
  assert.equal(page.controller.state.locked, true);
  assert.ok(page.view().includes(labError('GRID_LOCKED')));
  gone(lockButton(page), 'the lock button');
});

test('the seats picked are pairs of a game and a seat, of games from the replay library; a result is of the pairs it was read for (c1)', async (t) => {
  const OTHER = '9f8e7d6c-1111-4222-8333-444455556666';
  const BIG = '5a5a5a5a-1111-4222-8333-444455556666';
  const counts = { flop: { first: { headsUp: cellOf(25, { check: 0.6, bet: 0.4 }), all: cellOf(25, { check: 0.6, bet: 0.4 }) } } };
  const page = await open(t, { svc: lockService({ presets: { ...LOCKS, tendency: true }, answers: {
    '/api/lab/tendency-seats': (_, query) => (query.get('game') === BIG
      ? { ok: true, seats: Array.from({ length: 21 }, (_, k) => ({ playerId: `p${k + 1}`, name: `봇 ${k + 1}` })), hands: 3, running: false }
      : { ok: true, seats: [{ playerId: 'p2', name: 'Ari' }], hands: 12, running: false }),
    '/api/lab/tendency': (body) => ({ ok: true, seats: body.seats.map(() => ({ name: 'Ari' })), games: new Set(body.seats.map((seat) => seat.gameId)).size, hands: 12, skipped: 0, streets: counts }),
    '/api/replays/games': () => ({ ok: true, schemaVersion: 1, nextOffset: null, legacyPresent: false, games: [
      { gameId: GAME, savedAt: '2026-12-01T10:00:00.000Z', mode: 'cash-training', status: 'completed', seatCount: 6, completedHandCount: 12, unavailableCode: null },
      { gameId: OTHER, savedAt: '2026-12-02T10:00:00.000Z', mode: 'tournament', status: 'completed', seatCount: 6, completedHandCount: 30, unavailableCode: null },
      { gameId: BIG, savedAt: '2026-12-03T10:00:00.000Z', mode: 'cash-training', status: 'paused', seatCount: 22, completedHandCount: 3, unavailableCode: null },
      { gameId: '1b1b1b1b-1111-4222-8333-444455556666', savedAt: '2026-12-04T10:00:00.000Z', mode: 'cash-training', status: 'paused', seatCount: 6, completedHandCount: 0, unavailableCode: null },
      { gameId: '2c2c2c2c-1111-4222-8333-444455556666', savedAt: null, mode: null, status: 'unavailable', seatCount: null, completedHandCount: null, unavailableCode: 'REPLAY_CORRUPT' },
    ] }),
  } }) });
  await riverSolved(page);
  // The games to add seats from: the replay library's own list, those that have finished hands (a refusal of it, in its words).
  const unread = { ok: false, code: 'REPLAY_UNAVAILABLE' };
  page.svc.refusals['/api/replays/games'] = unread;
  inTendency(page, 'tendency-games').click();
  await page.settled();
  assert.ok(page.view().includes(labError(unread.code, unread)), page.view());
  inTendency(page, 'tendency-games').click();
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/replays/games').map((request) => request.search), ['offset=0&limit=50', 'offset=0&limit=50']);
  const games = () => [...tendencyOf(page).querySelectorAll('[data-lab="tendency-pick-game"]')];
  assert.equal(games().length, 3);
  assert.match(games()[0].textContent, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} · 0a1b2c3d · 핸드 12개$/);
  const tick = (k = 0) => { const box = tendencyOf(page).querySelectorAll('.lab-tendency-seat')[k].querySelector('input'); box.checked = !box.checked; box.dispatch('change'); };
  // A seat of one game, then the same name in another: two seats, both picked, the first kept as the second game is looked at.
  games()[0].click();
  await page.settled();
  assert.deepEqual(games().map((game) => game.getAttribute('aria-pressed')), ['true', 'false', 'false']);
  // Only a seat of those the page was given for the game it looks at is picked: one not among them, or any while that
  // game's seats are still being asked for, picks nothing.
  page.controller.pickTendencySeat('p9', true);
  const again = page.controller.tendencyGame(GAME);
  page.controller.pickTendencySeat('p2', true);
  await again;
  await page.settled();
  assert.deepEqual(page.controller.state.tendency.picked, []);
  tick();
  games()[1].click();
  await page.settled();
  tick();
  const picked = () => [...tendencyOf(page).querySelectorAll('[data-lab="tendency-drop"]')];
  assert.equal(picked().length, 2);
  assert.match(tendencyOf(page).querySelector('[data-lab="tendency-picked"]').textContent, /Ari · 게임 0a1b2c3d.*Ari · 게임 9f8e7d6c/);
  inTendency(page, 'tendency-read').click();
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/lab/tendency').at(-1).body, { seats: [{ gameId: GAME, playerId: 'p2' }, { gameId: OTHER, playerId: 'p2' }] });
  assert.notEqual(inTendency(page, 'tendency-table'), null);
  // A seat ticked off: the result goes; ticked again and read again, it is back.
  tick();
  await page.settled();
  gone(inTendency(page, 'tendency-table'), 'a result of seats no longer picked');
  tick();
  inTendency(page, 'tendency-read').click();
  await page.settled();
  assert.notEqual(inTendency(page, 'tendency-table'), null);
  // One of them let go of: the result, of both, goes.
  picked()[0].click();
  await page.settled();
  gone(inTendency(page, 'tendency-table'), 'a result of seats no longer picked');
  // A reading whose seats change before its answer comes: the answer is not shown as theirs.
  const held = page.svc.hold('/api/lab/tendency');
  const read = page.controller.readTendency();
  await held.reached;
  tick();
  held.go();
  await read;
  await page.settled();
  gone(inTendency(page, 'tendency-table'), 'a result read for other seats');
  // Twenty pairs at most: the twenty-first seat cannot be ticked.
  games()[2].click();
  await page.settled();
  for (let k = 0; k < 21; k += 1) tick(k);
  await page.settled();
  assert.equal(picked().length, 20);
  assert.equal(tendencyOf(page).querySelectorAll('.lab-tendency-seat')[20].querySelector('input').disabled, true);
  // A reading of seats that changed before its answer, which is that a measurement run is open: the content comes off all the same.
  page.svc.refusals['/api/lab/tendency'] = { ok: false, code: 'GRID_LOCKED' };
  const late = page.svc.hold('/api/lab/tendency');
  const locked = page.controller.readTendency();
  await late.reached;
  tick();
  late.go();
  await locked;
  await page.settled();
  assert.equal(page.controller.state.locked, true);
  gone(lockButton(page), 'the lock button');
});

const QUESTION = { side: 0, hand: ['As', 'Ad'], path: [], history: [],
  node: { kind: 'decision', street: 'river', player: 0, pot: 5.5, toCall: 0, commit: [0, 0], base: 0, board: ['Ks', '9d', '4c', '7h', '2s'], actions: [{ kind: 'check', to: null }, { kind: 'bet', to: 2.75 }] } };
const graded = (action) => ({ node: { ...QUESTION.node, actions: [{ kind: 'check', to: null, supported: true }, { kind: 'bet', to: 2.75, supported: true }], overall: [0.5, 0.5], classes: [], opponent: [],
  reached: true, lineShare: 1, hand: { cards: ['As', 'Ad'], reached: true, reach: 1, freq: [0.25, 0.75], ev: [1, 2] } }, action, comparable: true, reason: null, outside: false, best: 2, bestAction: 1,
  alternatives: 2, gap: action === 1 ? 0 : 1, gapShare: action === 1 ? 0 : 0.18, band: 'clear', frequency: [0.25, 0.75][action] });
const DECISION = { decisionId: 'd-3-turn-7', street: 'turn', action: 'bet', amount: 90, eligible: true, reason: null };
const HERO = { side: 1, hand: ['As', 'Kd'], line: [{ player: 0, kind: 'check' }], chosen: { player: 1, kind: 'bet', to: 1.8 }, path: [0], action: 1 };
// Questions and their grades, and a played turn decision made into a spot.
const PLAYED = {
  '/api/lab/deal': (body, query, svc) => (body.revision !== svc.solve.revision ? { ok: false, code: 'LAB_STALE' } : { ok: true, question: QUESTION, solve: svc.solve }),
  '/api/lab/grade': (body, query, svc) => (body.revision !== svc.solve.revision ? { ok: false, code: 'LAB_STALE' } : { ok: true, grade: graded(body.action), solve: svc.solve }),
  '/api/lab/hand': (body, query) => ({ ok: true, gameId: GAME, handNo: 3, bigBlind: 100, tournament: false, decisions: query.get('street') === 'flop' ? [] : [DECISION] }),
  '/api/lab/hand-spot': (body, query, svc) => {
    svc.spot = { spotId: 'spot-h1', street: 'turn' };
    svc.streets['spot-h1'] = 'turn';
    return { ok: true, eligible: true, spotId: 'spot-h1',
      spec: { street: 'turn', board: ['Ks', '9d', '4c', '7h'], pot: 5.5, stack: 37.5, tree: treePreset('light', 'turn'), line: [{ player: 0, kind: 'check' }], observed: { player: 1, kind: 'bet', to: 1.8 } },
      context: { origin: 'replay', seated: 6, potType: 'srp', positions: ['BB', 'BTN'], lines: [], tree: 'light', gameId: GAME, handNo: 3, decisionId: DECISION.decisionId, depthBb: 40 }, hero: HERO };
  },
};

test('an answer in the trainer on a solve with locks set by hand is kept apart from the practice mean', async (t) => {
  const page = await open(t, { svc: lockService({ answers: PLAYED }) });
  await riverSolved(page);
  lockButton(page).click();
  await page.settled();
  write(page, ['100', '0']);
  page.press('고정하고 다시 풀기');
  await page.settled();
  page.svc.at(80, 'done', { locks: lockOf([[]]), converged: true });
  await page.poll();
  page.$('tab-trainer').click();
  await page.settled();
  page.press('체크');
  await page.settled();
  assert.match(page.view(), /이 창의 연습: 문제 0개 · 견줄 수 있었던 답 0개 · 고정한 상대로 답한 1개는 이 평균과 따로입니다/);
});

test('a decision of the host\'s locked by hand is not compared again: its node is read in its place, said as set by hand and not graded (c2)', async (t) => {
  const page = await open(t, { svc: lockService({ answers: PLAYED }), search: `?game=${GAME}&hand=3` });
  await page.settled();
  await page.controller.pick(DECISION.decisionId, 'light', null);
  await page.settled();
  assert.doesNotMatch(page.view(), /채점하지 않습니다/);
  page.svc.at(40, 'done');
  await page.poll();
  await page.settled();
  const grades = () => page.svc.sent('/api/lab/grade').length;
  assert.equal(grades(), 1);
  assert.deepEqual(page.controller.state.path, [0]);
  assert.doesNotMatch(page.view(), /채점하지 않습니다/);
  lockButton(page).click();
  await page.settled();
  write(page, ['100', '0']);
  page.press('고정하고 다시 풀기');
  await page.settled();
  assert.deepEqual(starts(page).at(-1).locks, [{ path: [0], frequencies: [1, 0] }]);
  page.svc.at(80, 'done', { locks: lockOf([[0]]) });
  await page.poll();
  await page.settled();
  assert.equal(grades(), 1, 'not compared');
  assert.deepEqual(page.controller.state.path, [0]);
  assert.match(page.view(), /직접 정한 고정입니다/);
  assert.match(page.view(), /고정한 노드는 채점하지 않습니다/);
  assert.equal(page.$('lab-view').querySelectorAll('.lab-lock-ungraded').length, 1);
});

// What the lab's views say of a node (as test/lab-views-page.test.js has them), for a service of the views.
const VIEWED = { classes: [{ cls: 'AA', value: 1.5 }], categories: { made: [{ id: 'overpair', combos: 6, share: 1, classes: ['AA'] }], draws: [] } };
const EQUITIES = { classes: [{ cls: 'AA', value: 0.8276 }] };
const equityCell = (page) => page.$('lab-view').querySelector('[data-lab-cell="node:equity:AA"]')?.getAttribute('aria-label') ?? null;
const viewsAgain = (page) => page.$('lab-view').querySelector('[data-lab="views-again"]');

/** A played hand on a service of the views, its host's decision (`[0]`) compared, then locked by hand and solved again (revision 80):
 * the page, the reads of the locked solve's nodes, and how many comparisons were asked for. */
async function heldHand(t) {
  const svc = lockService({ presets: { ...LOCKS, labViews: 1 }, answers: PLAYED });
  const node = svc.answers['/api/lab/node'];
  // (As the service does: the combos of a class only when one is asked for.)
  svc.answers['/api/lab/node'] = (body, query) => {
    const said = node(body, query);
    return !said.ok ? said : { ...said, ...(body.extra ? { extra: { ...VIEWED, ...(body.detail ? { detail: [{ value: 1.5, made: 'overpair', draws: [] }] } : {}) } } : {}),
      ...(body.equity ? { equity: { ...EQUITIES, ...(body.detail ? { detail: [0.8276] } : {}) } } : {}) };
  };
  const page = await open(t, { svc, search: `?game=${GAME}&hand=3` });
  await page.settled();
  await page.controller.pick(DECISION.decisionId, 'light', null);
  await page.settled();
  page.svc.at(40, 'done');
  await page.poll();
  await page.settled();
  const grades = () => page.svc.sent('/api/lab/grade').length;
  assert.equal(grades(), 1);
  lockButton(page).click();
  await page.settled();
  write(page, ['100', '0']);
  page.press('고정하고 다시 풀기');
  await page.settled();
  page.svc.at(80, 'done', { locks: lockOf([[0]]) });
  await page.poll();
  await page.settled();
  const reads = () => page.svc.sent('/api/lab/node').map((request) => request.body).filter((body) => body.solveId === 'locked-1');
  return { page, reads, grades };
}

test('a decision of the host\'s locked by hand has the views asked of it: another view, or one picked while covered, reads its node again, not compared (c3)', async (t) => {
  // (Its comparison's views are read beside the comparison; a locked one has none, and was read in the comparison's way: the
  // answer was dropped, and the read again with it — astra c3.)
  const { page, reads, grades } = await heldHand(t);
  const { state } = page.controller;
  assert.deepEqual(reads(), [{ solveId: 'locked-1', revision: 80, path: [0], extra: true }]);
  assert.ok(state.more?.extra, 'its values are on the page');
  // A view picked while the page is covered: read once it is back. While that read waits its turn (behind another gate
  // check), the view says it is on its way.
  page.hide();
  await page.settled();
  page.controller.setView('equity');
  await page.settled();
  assert.equal(reads().length, 1, 'not read while the page is covered');
  const first = page.svc.hold((route) => route === '/api/lab/gate');
  page.back();
  await first.reached;
  const second = page.svc.hold((route) => route === '/api/lab/gate');
  const checked = page.controller.checkGate();
  first.go();
  await second.reached;
  assert.equal(reads().length, 1, 'its read waits its turn');
  assert.ok(page.view().includes(LAB_VIEWS_READING_KO), page.view());
  assert.equal(viewsAgain(page) === null, true, 'no "read again" while its read waits its turn');
  second.go();
  await checked;
  await page.settled();
  assert.deepEqual(reads().at(-1), { solveId: 'locked-1', revision: 80, path: [0], extra: true, equity: true });
  assert.equal(equityCell(page), 'AA: 승률 83%', page.view());
  // Another view picked on screen, at a node of the hand below it: that node is read again with what the view asks of it.
  page.press('전략');
  await page.settled();
  await page.controller.descend(0);
  await page.settled();
  assert.deepEqual(reads().at(-1), { solveId: 'locked-1', revision: 80, path: [0, 0], extra: true });
  page.press('에퀴티');
  await page.settled();
  assert.deepEqual(reads().at(-1), { solveId: 'locked-1', revision: 80, path: [0, 0], extra: true, equity: true });
  assert.equal(equityCell(page), 'AA: 승률 83%', page.view());
  assert.equal(grades(), 1, 'not compared');
  page.controller.back(1);
  await page.settled();
  assert.match(page.view(), /고정한 노드는 채점하지 않습니다/);
});

test('the views owed to another node of a hand locked by hand are read of that node, with the class open there (c4)', async (t) => {
  // (Read of the host's own decision in its place, or without the class: astra c4.)
  const { page, reads, grades } = await heldHand(t);
  const { state } = page.controller;
  await page.controller.back(0);
  await page.settled();
  await page.controller.select('AA');
  await page.settled();
  assert.deepEqual(reads().at(-1), { solveId: 'locked-1', revision: 80, path: [], detail: 'AA', extra: true });
  const before = reads().length;
  page.hide();
  page.controller.setView('equity');
  await page.settled();
  assert.equal(reads().length, before, 'not read while the page is covered');
  page.back();
  await page.settled();
  assert.deepEqual(reads().slice(before), [{ solveId: 'locked-1', revision: 80, path: [], detail: 'AA', extra: true, equity: true }]);
  assert.deepEqual([state.path, state.steps, state.detail], [[], [], 'AA']);
  assert.equal(equityCell(page), 'AA: 승률 83%', page.view());
  assert.equal(grades(), 1, 'not compared');
});

test('a hand locked by hand, a class open, whose views went with a failure: the opponent\'s view reads its node again, without the class (c4)', async (t) => {
  // (That view has no class: a read asked with one is not sent, and the page stayed without the views — sol c4.)
  const { page, reads } = await heldHand(t);
  const { state } = page.controller;
  await page.controller.select('AA');
  await page.settled();
  page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_FAILED' };
  page.press('에퀴티');
  await page.settled();
  assert.deepEqual(reads().at(-1), { solveId: 'locked-1', revision: 80, path: [0], detail: 'AA', extra: true, equity: true }, 'asked with the class open');
  assert.deepEqual([state.more, state.detail], [null, 'AA'], 'its views went with the failure, the class did not');
  const before = reads().length;
  page.press('상대 레인지');
  await page.settled();
  assert.deepEqual(reads().slice(before), [{ solveId: 'locked-1', revision: 80, path: [0], extra: true }]);
  assert.ok(state.more?.extra, 'its values are on the page again');
});

test('the opponent\'s view of another node of a hand locked by hand, a class open, is read again without the class too: of the hand, not of the locked node (c5)', async (t) => {
  // (The hand is the one with a locked decision; the node on screen, its root, is not locked — astra c5.)
  const { page, reads } = await heldHand(t);
  const { state } = page.controller;
  await page.controller.back(0);
  await page.settled();
  await page.controller.select('AA');
  await page.settled();
  assert.deepEqual([page.controller.heldAt([0]), page.controller.heldAt(state.path)].map(Boolean), [true, false], 'the root is not the locked node');
  page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_FAILED' };
  page.press('에퀴티');
  await page.settled();
  assert.deepEqual([state.more, state.detail], [null, 'AA'], 'its views went with the failure, the class did not');
  const before = reads().length;
  page.press('상대 레인지');
  await page.settled();
  assert.deepEqual(reads().slice(before), [{ solveId: 'locked-1', revision: 80, path: [], extra: true }]);
  assert.deepEqual([Boolean(state.more?.extra), state.detail], [true, null], 'its values are on the page again, no class open');
});

test('a solve that holds as many locks as it may offers no other: the lock of a node says why, and none is opened or sent (c3)', async (t) => {
  // (The route takes at most 64 decisions; a 65th was sent, and refused for its form — astra c3.)
  const page = await open(t, { svc: lockService() });
  await riverSolved(page);
  const held = (n) => Array.from({ length: n }, (_, i) => [1, i]);
  const locked = async (n, iteration) => {
    lockButton(page).click();
    await page.settled();
    write(page, ['100', '0']);
    page.press('고정하고 다시 풀기');
    await page.settled();
    page.svc.at(iteration, 'done', { locks: lockOf(held(n)) });
    await page.poll();
    await page.settled();
  };
  // One short of the limit: another may be locked, and is sent with the others kept.
  await locked(63, 80);
  assert.equal(page.controller.heldLocks().length, 63);
  assert.ok(lockButton(page), page.view());
  assert.equal(page.view().includes(LAB_LOCK_FULL_KO), false);
  await locked(64, 120);
  assert.equal(starts(page).at(-1).locks.length, 64);
  // At the limit: no lock to open, and why.
  assert.equal(page.controller.heldLocks().length, 64);
  gone(lockButton(page), 'the lock button');
  assert.equal(page.$('lab-view').querySelectorAll('.lab-lock-full').length, 1, page.view());
  assert.ok(page.view().includes(LAB_LOCK_FULL_KO), page.view());
  const sent = starts(page).length;
  page.controller.openLock();
  await page.settled();
  assert.equal(page.controller.lockDraft(), null, 'nothing opened');
  assert.equal(starts(page).length, sent, 'nothing sent');
});

test('at the limit of locks a locked decision is let go of as at any other number: the limit is of the others (c4)', async (t) => {
  const page = await open(t, { svc: lockService() });
  await riverSolved(page);
  const others = Array.from({ length: 63 }, (_, i) => [1, i]);
  const stands = async (iteration, paths) => { page.svc.at(iteration, 'done', { locks: lockOf(paths) }); await page.poll(); await page.settled(); };
  lockButton(page).click();
  await page.settled();
  write(page, ['100', '0']);
  page.press('고정하고 다시 풀기');
  await page.settled();
  await stands(80, [[], ...others]);
  assert.equal(page.controller.heldLocks().length, 64);
  assert.equal(page.view().includes(LAB_LOCK_FULL_KO), false, page.view());
  // (The button of the node, not one of the list of locks.)
  page.press('이 노드 고정 풀기');
  await page.settled();
  assert.deepEqual(starts(page).at(-1).locks, others.map((path) => ({ path, frequencies: null })));
  await stands(120, others);
  assert.ok(lockButton(page), 'and may be locked again');
});

const cellOf = (n, shares) => ({ n, actions: Object.fromEntries(Object.entries(shares).map(([kind, share]) => [kind, { k: Math.round(share * n), share, low: 0, high: 1 }])) });
const tendencyOf = (page) => page.$('lab-view').querySelector('[data-lab="tendency"]');
const inTendency = (page, mark) => tendencyOf(page).querySelector(`[data-lab="${mark}"]`);

test('an opponent\'s observed tendency: a game in play is said so, a refusal says why, and a lock is filled from it, or told why not', async (t) => {
  const told = { running: true, n: 19 };
  const page = await open(t, { svc: lockService({ presets: { ...LOCKS, tendency: true }, answers: {
    '/api/lab/tendency-seats': () => ({ ok: true, seats: [{ playerId: 'p2', name: '봇 2' }], hands: 12, running: told.running }),
    '/api/lab/tendency': (body) => ({ ok: true, seats: body.seats.map((seat) => ({ ...seat, name: '봇 2' })), games: 1, hands: 12, skipped: 0,
      streets: { flop: { first: { headsUp: cellOf(told.n, { check: 0.6, bet: 0.4 }), all: cellOf(told.n, { check: 0.6, bet: 0.4 }) } } } }),
  } }) });
  await riverSolved(page);
  inTendency(page, 'tendency-game').value = GAME;
  inTendency(page, 'tendency-seats').click();
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/lab/tendency-seats').map((request) => request.search), [`game=${GAME}`]);
  assert.match(page.view(), /이 게임은 진행 중이라 행동을 세지 않습니다/);
  told.running = false;
  inTendency(page, 'tendency-seats').click();
  await page.settled();
  assert.doesNotMatch(page.view(), /이 게임은 진행 중이라/);
  assert.match(page.view(), /끝난 핸드 12개/);
  const seat = tendencyOf(page).querySelector('.lab-tendency-seat').querySelector('input');
  seat.checked = true;
  seat.dispatch('change');
  // Refused: why, in its words, and nothing counted on screen.
  const refusal = { ok: false, code: 'LAB_SPEC_INVALID', reason: 'tendency-running' };
  page.svc.refusals['/api/lab/tendency'] = refusal;
  inTendency(page, 'tendency-read').click();
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/lab/tendency').map((request) => request.body), [{ seats: [{ gameId: GAME, playerId: 'p2' }] }]);
  assert.ok(page.view().includes(labError(refusal.code, refusal)), page.view());
  gone(page.$('lab-view').querySelector('[data-lab="tendency-table"]'), 'the tendency table after a refusal');
  // Counted, too few times to fill a lock with: why, and the inputs as they were.
  inTendency(page, 'tendency-read').click();
  await page.settled();
  assert.notEqual(page.$('lab-view').querySelector('[data-lab="tendency-table"]'), null);
  lockButton(page).click();
  await page.settled();
  page.press('관측 성향으로 채우기');
  await page.settled();
  assert.match(page.view(), /관측이 20번보다 적어\(헤즈업 19번, 전체 19번\) 채우지 않았습니다/);
  assert.deepEqual([input(page, 0).value, input(page, 1).value], ['50', '50']);
  // Enough of them: filled, and said where from.
  told.n = 25;
  inTendency(page, 'tendency-read').click();
  await page.settled();
  page.press('관측 성향으로 채우기');
  await page.settled();
  assert.deepEqual([input(page, 0).value, input(page, 1).value], ['60', '40']);
  assert.match(page.view(), /관측 성향으로 채웠습니다\(헤즈업, 25번\)/);
});

test('a lock let go of from the list is that lock, whatever node is on the screen: the others are kept (c2)', async (t) => {
  const page = await open(t, { svc: lockService() });
  await riverSolved(page);
  lockButton(page).click();
  await page.settled();
  write(page, ['100', '0']);
  page.press('고정하고 다시 풀기');
  await page.settled();
  // It holds the first decision and the one after a check (as a second lock made since says); the first is on the screen.
  page.svc.at(80, 'done', { locks: lockOf([[], [0]]) });
  await page.poll();
  assert.deepEqual(page.controller.state.path, []);
  const items = [...page.$('lab-view').querySelectorAll('.lab-lock-item')];
  assert.deepEqual(items.map((item) => item.querySelector('span').textContent), ['고정 1: 첫 결정', '고정 2: 0']);
  items[1].querySelector('button').click();
  await page.settled();
  assert.deepEqual(starts(page).at(-1), { spotId: 'spot-1', replace: 'locked-1', locks: [{ path: [], frequencies: null }] });
});

test('why a lock was refused, when it says something of the basis\'s reaches, goes with a cover or a lock, and is not put on the screen when heard while covered (c2)', async (t) => {
  // Each case on a page of its own: a solve that stands, and a lock of its first decision that the service refuses so.
  const solved = async () => { const page = await open(t, { svc: lockService() }); await riverSolved(page); return page; };
  const lockRefused = async (page, refusal) => {
    lockButton(page).click();
    await page.settled();
    write(page, ['100', '0']);
    page.svc.refusals['/api/lab/solve'] = refusal;
    page.press('고정하고 다시 풀기');
  };
  // (Its code alone, without the refusal it came with, is said as the code is: words of another refusal.)
  const bare = labError('LAB_SPEC_INVALID');
  for (const refusal of [{ ok: false, code: 'LAB_SPEC_INVALID', reason: 'lock-unreached' }, { ok: false, code: 'LAB_SPEC_INVALID', reason: 'equity-cost', needed: 9000, limit: 4000 }]) {
    const words = labError(refusal.code, refusal);
    const what = refusal.reason;
    const said = (page) => page.status().includes(words);
    const coded = (page) => page.status().includes(bare);
    // Said; the page is covered: it goes, its code too, and does not come back with the content.
    {
      const page = await solved();
      await lockRefused(page, refusal);
      await page.settled();
      assert.equal(said(page), true, `${what}: said`);
      page.hide();
      await page.settled();
      assert.deepEqual([said(page), coded(page)], [false, false], `${what}: gone with the cover`);
      page.back();
      await page.settled();
      assert.deepEqual([said(page), coded(page)], [false, false], `${what}: not said again`);
    }
    // Heard while the page is covered: not put on the screen, then or after.
    {
      const page = await solved();
      const held = page.svc.hold((route, body) => route === '/api/lab/solve' && Array.isArray(body?.locks));
      await lockRefused(page, refusal);
      await held.reached;
      page.hide();
      held.go();
      await page.settled();
      assert.equal(page.svc.sent('/api/lab/solve', 'POST').filter((request) => Array.isArray(request.body.locks)).length, 1, `${what}: the lock was asked for`);
      assert.deepEqual([said(page), coded(page), page.controller.state.spotRefused], [false, false, null], `${what}: heard while covered`);
      page.back();
      await page.settled();
      assert.deepEqual([said(page), coded(page)], [false, false], `${what}: nor after`);
    }
    // Said; a measurement run opens: it goes, and is not kept to be said again.
    {
      const page = await solved();
      await lockRefused(page, refusal);
      await page.settled();
      assert.equal(said(page), true, `${what}: said again`);
      page.svc.locked = 'GRID_LOCKED';
      page.checkGate();
      await page.settled();
      assert.deepEqual([said(page), page.controller.state.spotRefused], [false, null], `${what}: gone with the lock`);
      page.svc.locked = null;
      page.checkGate();
      await page.settled();
      assert.equal(said(page), false, `${what}: not said after the lock`);
    }
  }
  // A refusal that says nothing of a solve's reaches (the two ranges block each other: of the spot) stays under a cover, as
  // the page's other refusals do.
  {
    const refusal = { ok: false, code: 'LAB_SPEC_INVALID', reason: 'lock-blocking' };
    const page = await solved();
    await lockRefused(page, refusal);
    await page.settled();
    page.hide();
    await page.settled();
    assert.equal(page.status().includes(labError(refusal.code, refusal)), true, 'lock-blocking: kept under the cover');
  }
});

test('a lock filled from a tendency is said to be of it only while that tendency is on the screen; a reading again that is refused takes the table off (c2)', async (t) => {
  const page = await open(t, { svc: lockService({ presets: { ...LOCKS, tendency: true }, answers: {
    '/api/lab/tendency-seats': () => ({ ok: true, seats: [{ playerId: 'p2', name: '봇 2' }, { playerId: 'p3', name: '봇 3' }], hands: 30, running: false }),
    '/api/lab/tendency': (body) => ({ ok: true, seats: body.seats.map(() => ({ name: '봇 2' })), games: 1, hands: 30, skipped: 0,
      streets: { flop: { first: { headsUp: cellOf(25, { check: 0.6, bet: 0.4 }), all: cellOf(25, { check: 0.6, bet: 0.4 }) } } } }),
  } }) });
  await riverSolved(page);
  inTendency(page, 'tendency-game').value = GAME;
  inTendency(page, 'tendency-seats').click();
  await page.settled();
  const tick = (k) => { const box = tendencyOf(page).querySelectorAll('.lab-tendency-seat')[k].querySelector('input'); box.checked = !box.checked; box.dispatch('change'); };
  const read = async () => { inTendency(page, 'tendency-read').click(); await page.settled(); };
  const fill = async () => { await read(); page.press('관측 성향으로 채우기'); await page.settled(); };
  const FROM = /관측 성향으로 채웠습니다/;
  tick(0);
  lockButton(page).click();
  await page.settled();
  await fill();
  assert.match(page.view(), FROM);
  // Another seat picked: the table goes, and with it what the lock says it was filled from; its numbers stay.
  tick(1);
  await page.settled();
  assert.doesNotMatch(page.view(), FROM);
  assert.deepEqual([input(page, 0).value, input(page, 1).value], ['60', '40']);
  // Filled, then read again: the reading on the screen is another one.
  await fill();
  assert.match(page.view(), FROM);
  await read();
  assert.doesNotMatch(page.view(), FROM);
  // Filled, then a pair let go of from the list of those picked: the same.
  await fill();
  assert.match(page.view(), FROM);
  [...page.$('lab-view').querySelectorAll('button')].find((node) => node.textContent === '빼기').click();
  await page.settled();
  assert.doesNotMatch(page.view(), FROM);
  // Filled, then a reading again that is refused (its game was resumed since): the table it was of goes too.
  await fill();
  const refusal = { ok: false, code: 'LAB_SPEC_INVALID', reason: 'tendency-running' };
  page.svc.refusals['/api/lab/tendency'] = refusal;
  await read();
  assert.ok(page.view().includes(labError(refusal.code, refusal)), page.view());
  gone(page.$('lab-view').querySelector('[data-lab="tendency-table"]'), 'the table of a reading refused again');
  assert.doesNotMatch(page.view(), FROM);
});

test('why a lock was refused goes with a cover also when the paint after it fails (#574)', async (t) => {
  for (const refusal of [{ ok: false, code: 'LAB_SPEC_INVALID', reason: 'lock-unreached' }, { ok: false, code: 'LAB_SPEC_INVALID', reason: 'equity-cost', needed: 9000, limit: 4000 }]) {
    const page = await open(t, { svc: lockService() });
    await riverSolved(page);
    lockButton(page).click();
    await page.settled();
    write(page, ['100', '0']);
    page.svc.refusals['/api/lab/solve'] = refusal;
    page.press('고정하고 다시 풀기');
    await page.settled();
    const words = labError(refusal.code, refusal);
    const line = page.$('lab-status'); // (read off the element itself: the page is kept from finding it)
    assert.ok(line.textContent.includes(words), refusal.reason);
    const mend = page.breakPaint('lab-status');
    page.hide();
    await page.settled();
    assert.equal(line.textContent.includes(words), false, `${refusal.reason}: gone though no paint got through`);
    mend();
  }
  // So it does once another change let go of it, when no paint since has taken it off the screen: what is painted counts.
  {
    const refusal = { ok: false, code: 'LAB_SPEC_INVALID', reason: 'lock-unreached' };
    const page = await open(t, { svc: lockService() });
    await riverSolved(page);
    lockButton(page).click();
    await page.settled();
    write(page, ['100', '0']);
    page.svc.refusals['/api/lab/solve'] = refusal;
    page.press('고정하고 다시 풀기');
    await page.settled();
    const line = page.$('lab-status');
    const words = labError(refusal.code, refusal);
    delete page.svc.refusals['/api/lab/solve'];
    const held = page.svc.hold('/api/lab/solve');
    const mend = page.breakPaint('lab-status');
    page.$('solve-more').click();
    await held.reached;
    assert.deepEqual([page.controller.state.spotRefused, line.textContent.includes(words)], [null, true]);
    page.hide();
    assert.equal(line.textContent.includes(words), false, 'gone with the cover');
    held.go();
    await page.settled();
    mend();
  }
  // What else the status says stays: a refused authorization written over it since, by a paint or by what took the content down alone,
  // and another failure said beside it.
  for (const after of ['authorization painted', 'authorization not painted', 'beside it']) {
    const refusal = { ok: false, code: 'LAB_SPEC_INVALID', reason: 'lock-unreached' };
    const page = await open(t, { svc: lockService() });
    await riverSolved(page);
    lockButton(page).click();
    await page.settled();
    write(page, ['100', '0']);
    page.svc.refusals['/api/lab/solve'] = refusal;
    page.press('고정하고 다시 풀기');
    await page.settled();
    const line = page.$('lab-status');
    let mend = after === 'authorization not painted' ? page.breakPaint('lab-status') : null;
    if (after === 'beside it') {
      page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_FAILED' };
      await page.controller.select('AA');
    } else page.controller.heard('UNAUTHORIZED');
    await page.settled();
    const stays = labError(after === 'beside it' ? 'LAB_FAILED' : 'UNAUTHORIZED');
    assert.equal(line.textContent, after === 'beside it' ? `${labError(refusal.code, refusal)} ${stays}` : stays, after);
    mend ??= page.breakPaint('lab-status');
    page.hide();
    await page.settled();
    assert.equal(line.textContent, stays, `${after}: still said under the cover`);
    mend();
  }
  // A refusal that stays under a cover stays where it is, whatever the paint does.
  const page = await open(t, { svc: lockService() });
  await riverSolved(page);
  lockButton(page).click();
  await page.settled();
  write(page, ['100', '0']);
  const blocking = { ok: false, code: 'LAB_SPEC_INVALID', reason: 'lock-blocking' };
  page.svc.refusals['/api/lab/solve'] = blocking;
  page.press('고정하고 다시 풀기');
  await page.settled();
  const line = page.$('lab-status');
  const mend = page.breakPaint('lab-status');
  page.hide();
  await page.settled();
  assert.ok(line.textContent.includes(labError(blocking.code, blocking)));
  mend();
});

test('why a tendency filled nothing goes with the reading it was said of; what is wrong with the numbers written stays (#574)', async (t) => {
  const told = { n: 19 };
  const page = await open(t, { svc: lockService({ presets: { ...LOCKS, tendency: true }, answers: {
    '/api/lab/tendency-seats': () => ({ ok: true, seats: [{ playerId: 'p2', name: '봇 2' }], hands: 12, running: false }),
    '/api/lab/tendency': (body) => ({ ok: true, seats: body.seats.map((seat) => ({ ...seat, name: '봇 2' })), games: 1, hands: 12, skipped: 0,
      streets: { flop: { first: { headsUp: cellOf(told.n, { check: 0.6, bet: 0.4 }), all: cellOf(told.n, { check: 0.6, bet: 0.4 }) } } } }),
  } }) });
  await riverSolved(page);
  inTendency(page, 'tendency-game').value = GAME;
  inTendency(page, 'tendency-seats').click();
  await page.settled();
  const seat = tendencyOf(page).querySelector('.lab-tendency-seat').querySelector('input');
  seat.checked = true;
  seat.dispatch('change');
  const read = async () => { inTendency(page, 'tendency-read').click(); await page.settled(); };
  await read();
  lockButton(page).click();
  await page.settled();
  page.press('관측 성향으로 채우기');
  await page.settled();
  assert.match(page.view(), /관측이 20번보다 적어/);
  told.n = 25;
  await read();
  assert.doesNotMatch(page.view(), /관측이 20번보다 적어/, 'said of the reading before');
  // The sum of the numbers written is of the numbers, also after a reading that filled nothing: another one does not take that away.
  told.n = 19;
  await read();
  page.press('관측 성향으로 채우기');
  await page.settled();
  assert.match(page.view(), /관측이 20번보다 적어/);
  write(page, ['90', '0']);
  page.press('고정하고 다시 풀기');
  await page.settled();
  assert.match(page.view(), /빈도의 합이 100%여야 합니다/);
  await read();
  assert.match(page.view(), /빈도의 합이 100%여야 합니다/);
});

test('a selection made after a read that failed takes that failure off the screen as it is made, not when its own answer comes (#574)', async (t) => {
  for (const paints of [true, false]) {
    const { page } = await heldHand(t);
    const { state } = page.controller;
    await page.controller.select('AA');
    await page.settled();
    page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_FAILED' };
    await page.controller.back(0);
    await page.settled();
    assert.deepEqual([state.readError, page.$('lab-retry').hidden], ['LAB_FAILED', false]);
    assert.ok(page.status().includes(labError('LAB_FAILED')));
    const button = page.$('lab-retry');
    const held = page.svc.hold('/api/lab/node');
    const mend = paints ? null : page.breakPaint('lab-retry');
    page.press('상대 레인지');
    await held.reached;
    assert.deepEqual([page.status().includes(labError('LAB_FAILED')), button.hidden], [false, true], `the failure before, and a button that would do nothing, painted: ${paints}`);
    mend?.({ paint: false });
    held.go();
    await page.settled();
    assert.ok(state.more?.extra);
  }
});
