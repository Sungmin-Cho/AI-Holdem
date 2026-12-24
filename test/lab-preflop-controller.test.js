// #498 PR-B1: the preflop tab of the lab page's controller (createLabController in lab.js), against a scripted service. What is
// checked: the routes the page asks and what it puts on screen; that a live solve shows metadata only and its poll does not arm the
// minute; that a summary and a node come off with a cover, a lock, a tab change and a refused authorization (the metadata and the stop
// staying through the first three); that an answer that comes after the cover is dropped; the solve a start names; a hit that leaves
// the live solve of another kind alone; the refusals the tab says in its own words.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLabController } from '../server/drill-public/lab.js';

const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const ID = `preflop-${'a'.repeat(24)}`;
const OTHER = `preflop-${'b'.repeat(24)}`;
const META = (state, extra = {}) => ({ solveId: ID, specHash: 'f'.repeat(64), state, phase: state === 'running' ? 'iterating' : null, iteration: state === 'done' ? 150 : 3,
  maxIterations: state === 'running' ? 3000 : null, elapsedMs: 40, limitMs: 60_000, code: null, ...extra });
const SUMMARY = { specHash: 'f'.repeat(64), seats: 2, stacksBb: [100, 100], anteBbPercent: 0, iterations: 150, converged: true, stopReason: 'converged', gainTarget: 0.009,
  gains: [0.004, 0.003], exploitability: 0.0035, ev: [-0.12, 0.12], claim: true, abstraction: ['tree-v1', 'eqr-v1-uncalibrated'], positions: ['SB', 'BB'], root: 0 };
const classes = (strategy) => ({ AA: { mass: 1, strategy, value: 3.2 }, '72o': { mass: 0, strategy: strategy.map(() => 0), value: null } });
const NODES = {
  0: { index: 0, seat: 0, position: 'SB', history: '', actions: [{ code: 'f', label: '폴드', child: null }, { code: 'l', label: '림프', child: 1 }, { code: 'r250', label: '레이즈 2.5BB', child: 2 }], classes: classes([0, 0.2, 0.8]) },
  1: { index: 1, seat: 1, position: 'BB', history: '0l', actions: [{ code: 'k', label: '체크', child: null }, { code: 'r350', label: '레이즈 3.5BB', child: 5 }], classes: classes([0.5, 0.5]) },
  2: { index: 2, seat: 1, position: 'BB', history: '0r250', actions: [{ code: 'f', label: '폴드', child: null }, { code: 'c', label: '콜', child: null }, { code: 'a', label: '올인', child: 7 }], classes: classes([0.1, 0.6, 0.3]) },
};
const INPUT = { seats: 2, stacksBb: [100, 100], anteBbPercent: 0, payouts: null };
const GATE_OPEN = { ok: true, locked: false };

/** The controller against `script` (route → answer or function). A start, a status and a node have their own answers. */
function harness(script = {}) {
  const requests = [];
  const timers = [];
  const deadlines = new Set();
  const clock = { now: 1_000_000 };
  const api = async (path, options = {}) => {
    requests.push({ path, method: options.method ?? 'GET', body: options.body });
    const route = `${options.method ?? 'GET'} ${path.split('?')[0]}`;
    const reply = script[route] ?? script[path.split('?')[0]];
    const answer = typeof reply === 'function' ? await reply(path, options) : reply;
    return answer ?? { ok: false, code: 'NOT_FOUND' };
  };
  const withdrawn = [];
  const controller = createLabController({
    api, now: () => clock.now, onWithdraw: (kind) => withdrawn.push(kind),
    setTimer: (fn) => { timers.push(fn); return timers.length; }, clearTimer: () => {},
    setDeadline: (fn, ms) => { const handle = { at: clock.now + ms, fn }; deadlines.add(handle); return handle; }, clearDeadline: (handle) => { deadlines.delete(handle); },
  });
  // (A poll that is due: the latest one set, as the controller sets one at a time.)
  const tick = async () => { const next = timers.pop(); timers.length = 0; if (next) await next(); await controller.settled(); };
  const elapse = (ms) => { clock.now += ms; for (const handle of [...deadlines]) if (clock.now >= handle.at) { deadlines.delete(handle); handle.fn(); } };
  const sent = (method, route) => requests.filter((r) => r.method === method && r.path.split('?')[0] === route);
  return { controller, state: controller.state, requests, timers, tick, elapse, clock, deadlines, sent, withdrawn };
}
const nodeAnswer = (path, options) => (NODES[options.body.node] ? { ok: true, node: NODES[options.body.node] } : { ok: false, code: 'LAB_SPEC_INVALID' });
/** A page on the preflop tab whose solve was started and is done: its summary and its first node are on screen. */
async function solved(script = {}) {
  let polls = 0;
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': () => ((polls += 1) === 1 ? { ok: true, preflop: META('running') } : { ok: true, preflop: META('done'), summary: SUMMARY }),
    '/api/lab/preflop-node': nodeAnswer, '/api/lab/gate': GATE_OPEN, ...script });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  await h.tick();
  await h.tick();
  return h;
}

test('a solve: started, polled with metadata only (no minute armed), then its summary and the first node through the gate; down an action, back, and an end has no node', async () => {
  let polls = 0;
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': () => ((polls += 1) < 3 ? { ok: true, preflop: META('running') } : { ok: true, preflop: META('done'), summary: SUMMARY }),
    '/api/lab/preflop-node': nodeAnswer });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  assert.deepEqual(h.sent('POST', '/api/lab/preflop-solve').map((r) => r.body), [INPUT], 'nothing was held: nothing is named');
  assert.equal(h.state.pre.solve.state, 'starting');
  await h.tick();
  await h.tick();
  assert.equal(h.state.pre.solve.state, 'running');
  assert.equal(h.state.pre.summary, null);
  assert.equal(h.deadlines.size, 0, 'metadata arms no minute');
  await h.tick();
  assert.deepEqual(h.state.pre.summary, SUMMARY);
  assert.equal(h.state.pre.node.index, 0);
  assert.deepEqual(h.sent('POST', '/api/lab/preflop-node').map((r) => r.body), [{ id: ID, node: 0 }]);
  assert.equal(h.deadlines.size, 1, 'content arms the minute');
  assert.equal(h.timers.length, 0, 'a finished solve is not polled');
  await h.controller.preDescend(2);
  await h.controller.settled();
  assert.deepEqual([h.state.pre.node.index, h.state.pre.trail], [2, [0, 2]]);
  const asked = h.requests.length;
  await h.controller.preDescend(0);
  await h.controller.preDescend(1);
  assert.equal(h.requests.length, asked, 'a fold and a call end the hand here: nothing is asked');
  await h.controller.preDescend(2);
  await h.controller.settled();
  assert.equal(h.state.pre.node, null, 'a node the service does not know is not shown');
  assert.equal(h.state.pre.error, 'LAB_SPEC_INVALID');
  await h.controller.preBack(0);
  await h.controller.settled();
  assert.deepEqual([h.state.pre.node.index, h.state.pre.trail, h.state.pre.error], [0, [0], null]);
  h.controller.prePick('AA');
  assert.equal(h.state.pre.picked, 'AA');
  h.controller.prePick('AA');
  assert.equal(h.state.pre.picked, null);
  h.controller.prePick('KK');
  assert.equal(h.state.pre.picked, null, 'a class the node does not hold is not picked');
});

test('a cover a minute after the content came: the summary and the node come off, the metadata stays; a node answer that comes after it is dropped', async () => {
  const hold = deferred();
  const h = await solved({ '/api/lab/preflop-node': (path, options) => (options.body.node === 2 ? hold.promise : nodeAnswer(path, options)) });
  assert.ok(h.state.pre.summary);
  const asking = h.controller.preDescend(2);
  h.elapse(60_000);
  assert.equal(h.state.veiled, true);
  assert.deepEqual([h.state.pre.summary, h.state.pre.node, h.state.pre.trail], [null, null, []]);
  assert.equal(h.state.pre.solve.state, 'done', 'the metadata stays');
  hold.resolve({ ok: true, node: NODES[2] });
  await asking;
  await h.controller.settled();
  assert.equal(h.state.pre.node, null, 'what came after the cover is not shown');
  // The gate says open again: the tab reads its content again, from the first decision.
  await h.controller.checkGate();
  await h.controller.settled();
  assert.equal(h.state.veiled, false);
  assert.deepEqual([h.state.pre.summary, h.state.pre.node.index], [SUMMARY, 0]);
});

test('the gate held for over a minute after the content came: it is covered by the minute\'s own timer, whatever the check says later', async () => {
  const gate = deferred();
  const h = await solved({ '/api/lab/gate': () => gate.promise });
  const checking = h.controller.checkGate();
  h.elapse(59_000);
  assert.ok(h.state.pre.summary, 'not before the minute');
  h.elapse(1_000);
  assert.deepEqual([h.state.veiled, h.state.pre.summary, h.state.pre.node], [true, null, null]);
  gate.resolve({ ok: true, locked: true });
  await checking;
  await h.controller.settled();
  assert.equal(h.state.locked, true);
  assert.equal(h.state.pre.summary, null);
});

test('a lock takes the content off and leaves the metadata and the stop; a tab change likewise, and coming back reads it again', async () => {
  let polls = 0;
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': () => ((polls += 1) === 1 ? { ok: true, preflop: META('running') } : { ok: true, preflop: META('done'), summary: SUMMARY }),
    '/api/lab/preflop-node': () => ({ ok: false, code: 'GRID_LOCKED' }), 'POST /api/lab/preflop-stop': { ok: true, preflop: META('stopped') }, '/api/lab/gate': GATE_OPEN });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  await h.tick();
  assert.equal(h.state.pre.solve.state, 'running');
  await h.tick();
  assert.equal(h.state.locked, true, 'the node was refused for a measurement run');
  assert.deepEqual([h.state.pre.summary, h.state.pre.node], [null, null]);
  assert.equal(h.state.pre.solve.state, 'done', 'the metadata stays');
  // A tab change: the content was off already; the metadata stays. Coming back to the tab after the run is over reads it again.
  const h2 = await solved();
  await h2.controller.setMode('spot');
  assert.deepEqual([h2.state.pre.summary, h2.state.pre.node], [null, null]);
  assert.equal(h2.state.pre.solve.state, 'done');
  assert.ok(h2.withdrawn.includes('tab'));
  const reads = h2.sent('GET', '/api/lab/preflop-solve').length;
  await h2.controller.setMode('preflop');
  await h2.controller.settled();
  assert.equal(h2.sent('GET', '/api/lab/preflop-solve').length, reads + 1);
  assert.deepEqual([h2.state.pre.summary, h2.state.pre.node.index], [SUMMARY, 0]);
  // A live solve's stop goes through a lock.
  // (A run that opens while it runs is heard by its poll.)
  let looks = 0;
  const h3 = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': () => ((looks += 1) === 1 ? { ok: true, preflop: META('running') } : { ok: false, code: 'GRID_LOCKED' }),
    'POST /api/lab/preflop-stop': { ok: true, preflop: META('stopped') } });
  await h3.controller.setMode('preflop');
  await h3.controller.preStart(INPUT);
  await h3.controller.settled();
  await h3.tick();
  await h3.tick();
  assert.equal(h3.state.locked, true);
  assert.equal(h3.state.pre.solve.state, 'running');
  await h3.controller.preStop();
  await h3.controller.settled();
  assert.deepEqual(h3.sent('POST', '/api/lab/preflop-stop').map((r) => r.body), [{ id: ID }]);
  assert.equal(h3.state.pre.solve.state, 'stopped');
});

test('a refused authorization takes everything of the tab off, the metadata too, and nothing more is asked', async () => {
  const h = await solved();
  await h.controller.preDescend(2);
  await h.controller.settled();
  const h2 = await solved({ '/api/lab/preflop-node': () => ({ ok: false, code: 'UNAUTHORIZED' }) });
  assert.deepEqual([h2.state.pre.summary, h2.state.pre.node, h2.state.pre.solve], [null, null, null]);
  assert.ok(h2.withdrawn.includes('withdraw'));
  const before = h2.requests.length;
  await h2.controller.preStart(INPUT);
  assert.equal(h2.requests.length, before);
});

test('a start names the solve this page holds, of any kind; a hit replaces nothing, so the solve of another kind is still the one named', async () => {
  let preAnswer = { ok: true, preflop: META('done') };
  const h = harness({ 'POST /api/lab/pushfold-solve': { ok: true, pushfold: { id: 'pf-held', phase: 'running', iterations: 1, maxIterations: 500 } },
    'GET /api/lab/pushfold-solve': { ok: true, pushfold: { phase: 'running', iterations: 2, maxIterations: 500 } },
    'POST /api/lab/preflop-solve': () => preAnswer, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('done'), summary: SUMMARY }, '/api/lab/preflop-node': nodeAnswer, '/api/lab/gate': GATE_OPEN });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
  await h.controller.settled();
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/preflop-solve')[0].body.replace, 'pf-held');
  assert.deepEqual(h.state.pre.summary, SUMMARY, 'the hit is shown');
  assert.equal(h.state.pf.solve?.id, 'pf-held', 'the push/fold solve is still this page\'s');
  await h.controller.preStart({ ...INPUT, stacksBb: [50, 50] });
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/preflop-solve')[1].body.replace, 'pf-held', 'still the one named');
  // A start that the service started: the push/fold solve was replaced, and the next start names the preflop one.
  preAnswer = { ok: true, preflop: META('starting', { solveId: OTHER }) };
  await h.controller.preStart({ ...INPUT, stacksBb: [60, 60] });
  await h.controller.settled();
  assert.equal(h.state.pf.solve, null);
  await h.controller.setMode('pushfold');
  await h.controller.pfStart({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/pushfold-solve')[1].body.replace, OTHER);
  assert.equal(h.state.pre.solve, null, 'replaced in turn');
});

test('a postflop start names a live preflop solve, and lets it go once accepted', async () => {
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('running') },
    'POST /api/lab/spot': { ok: true, spotId: 's'.repeat(24), spec: { street: 'river' }, context: { origin: 'preset', positions: ['BB', 'BTN'] } },
    'POST /api/lab/solve': { ok: true, solve: { solveId: 'p'.repeat(24), state: 'done', iteration: 10 } }, '/api/lab/gate': GATE_OPEN });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  await h.controller.setMode('spot');
  await h.controller.build({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' });
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/solve')[0]?.body.replace, ID);
  assert.equal(h.state.pre.solve, null);
});

test('the refusals of a start: in the tab\'s own notice with what the service said; LAB_OCCUPIED offers to replace by name; a result that is gone is solved again as it was asked', async () => {
  let answer;
  const h = harness({ 'POST /api/lab/preflop-solve': () => answer, '/api/lab/gate': GATE_OPEN,
    'GET /api/lab/preflop-solve': { ok: false, code: 'LAB_NOT_FOUND', reason: 'gone' } });
  await h.controller.setMode('preflop');
  for (const reason of ['stacks', 'payouts']) {
    answer = { ok: false, code: 'PREFLOP_UNSUPPORTED', reason };
    await h.controller.preStart({ ...INPUT, stacksBb: [100, 90] });
    await h.controller.settled();
    assert.deepEqual([h.state.pre.error, h.state.pre.errorAnswer?.reason, h.state.locked, h.state.error], ['PREFLOP_UNSUPPORTED', reason, false, null], reason);
  }
  answer = { ok: false, code: 'LAB_TOO_LARGE', reason: 'memory', needed: 5e9, limit: 1e9 };
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  assert.deepEqual([h.state.pre.error, h.state.pre.errorAnswer.needed], ['LAB_TOO_LARGE', 5e9]);
  answer = { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: 'r'.repeat(24) } };
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  assert.deepEqual(h.state.pre.occupied, { id: 'r'.repeat(24), input: INPUT });
  answer = { ok: true, preflop: META('done') };
  await h.controller.preStart(INPUT, h.state.pre.occupied.id);
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/preflop-solve').at(-1).body.replace, 'r'.repeat(24));
  // Its result is gone (the cache was cleared): said so, and "다시 풀기" asks the same request again.
  assert.equal(h.state.pre.solve, null);
  assert.deepEqual([h.state.pre.solveError, h.state.pre.solveAnswer.reason], ['LAB_NOT_FOUND', 'gone']);
  const starts = h.sent('POST', '/api/lab/preflop-solve').length;
  await h.controller.preAgain();
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/preflop-solve').length, starts + 1);
  assert.deepEqual(h.sent('POST', '/api/lab/preflop-solve').at(-1).body, INPUT);
});

test('a poll that hears a measurement run locks the page and stops; the stop of a failed or done solve is not sent', async () => {
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': { ok: false, code: 'GRID_LOCKED' }, '/api/lab/gate': GATE_OPEN });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  await h.tick();
  assert.equal(h.state.locked, true);
  assert.equal(h.timers.length, 0, 'no poll is set');
  assert.equal(h.state.pre.solve.state, 'starting');
  const h2 = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('failed', { code: 'LAB_TIMEOUT' }) } });
  await h2.controller.setMode('preflop');
  await h2.controller.preStart(INPUT);
  await h2.controller.settled();
  await h2.tick();
  assert.deepEqual([h2.state.pre.solve.state, h2.state.pre.solve.code, h2.state.pre.summary], ['failed', 'LAB_TIMEOUT', null]);
  assert.equal(h2.timers.length, 0);
  await h2.controller.preStop();
  assert.equal(h2.sent('POST', '/api/lab/preflop-stop').length, 0);
});
