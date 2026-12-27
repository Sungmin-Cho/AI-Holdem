// Locks set by hand on the lab page (#487 PR-C design 4.8), as the user sees them, against a scripted study service
// (test/helpers/lab-page-harness.mjs): a service that says `locks: 1` is offered them, one that does not (an older study
// service, which would refuse the request) is not; what a lock is sent with, what the locked solve says of itself, going on
// with it, letting go of it, asking again after a refusal, and why a lock was refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LAB_LOCK_HONESTY_KO, labError } from '../server/drill-public/lab-format.js';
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

test('a decision of the host\'s locked by hand is not compared again: its node is read in its place, said as set by hand', async (t) => {
  const page = await open(t, { svc: lockService({ answers: PLAYED }), search: `?game=${GAME}&hand=3` });
  await page.settled();
  await page.controller.pick(DECISION.decisionId, 'light', null);
  await page.settled();
  page.svc.at(40, 'done');
  await page.poll();
  await page.settled();
  const grades = () => page.svc.sent('/api/lab/grade').length;
  assert.equal(grades(), 1);
  assert.deepEqual(page.controller.state.path, [0]);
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
