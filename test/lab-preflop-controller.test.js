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
// A hit: the service's record of a result that was there (nothing was solved: it has no deadline and no elapsed time).
const HIT = (extra = {}) => META('done', { elapsedMs: null, limitMs: null, ...extra });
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
    requests.push({ path, method: options.method ?? 'GET', body: options.body, waitMs: options.waitMs });
    const route = `${options.method ?? 'GET'} ${path.split('?')[0]}`;
    const reply = script[route] ?? script[path.split('?')[0]];
    const answer = typeof reply === 'function' ? await reply(path, options) : reply;
    return answer ?? { ok: false, code: 'NOT_FOUND' };
  };
  const withdrawn = [];
  const cleared = [];   // the handles of the polls the controller called off (a handle is the count of polls set by then)
  let set = 0;
  const controller = createLabController({
    api, now: () => clock.now, onWithdraw: (kind) => withdrawn.push(kind),
    setTimer: (fn) => { timers.push(fn); set += 1; return set; }, clearTimer: (handle) => { cleared.push(handle); },
    setDeadline: (fn, ms) => { const handle = { at: clock.now + ms, fn }; deadlines.add(handle); return handle; }, clearDeadline: (handle) => { deadlines.delete(handle); },
  });
  // (A poll that is due: the latest one set, as the controller sets one at a time.)
  const tick = async () => { const next = timers.pop(); timers.length = 0; if (next) await next(); await controller.settled(); };
  const elapse = (ms) => { clock.now += ms; for (const handle of [...deadlines]) if (clock.now >= handle.at) { deadlines.delete(handle); handle.fn(); } };
  const sent = (method, route) => requests.filter((r) => r.method === method && r.path.split('?')[0] === route);
  return { controller, state: controller.state, requests, timers, tick, elapse, clock, deadlines, sent, withdrawn, cleared, set: () => set };
}
/** Turns until `seen()` holds: a request the controller queued is on its way (its queue runs on promise turns). */
async function sentBy(seen, what) {
  for (let k = 0; k < 200 && !seen(); k += 1) await new Promise((resolve) => { setImmediate(resolve); });
  assert.ok(seen(), `${what} is on its way`);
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
  // the node is asked for before the minute is up, and answered after it
  await sentBy(() => h.sent('POST', '/api/lab/preflop-node').some((r) => r.body.node === 2), 'the node');
  assert.ok(h.state.pre.summary, 'still on screen while it is asked for');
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
  const gates = h.requests.filter((r) => r.path.startsWith('/api/lab/gate')).length;
  const checking = h.controller.checkGate();
  // the check is on its way, unanswered, all through the minute
  await sentBy(() => h.requests.filter((r) => r.path.startsWith('/api/lab/gate')).length === gates + 1, 'the gate check');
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
  let preAnswer = { ok: true, preflop: HIT() };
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

test('a preflop start queued behind a postflop start that lets the held preflop solve go keeps its turn: sent naming the solve it meant to replace, the service\'s LAB_OCCUPIED said', async () => {
  // (The controller's own: the form sends no preflop start while one runs. As the form sends it, once the solve is over: the test
  // 'from the form, a preflop start queued behind ...' below.)
  const river = deferred();
  let starts = 0;
  const h = harness({ 'POST /api/lab/preflop-solve': () => ((starts += 1) === 1 ? { ok: true, preflop: META('starting') } : { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: 'p'.repeat(24) } }),
    'GET /api/lab/preflop-solve': { ok: true, preflop: META('running') },
    'POST /api/lab/spot': { ok: true, spotId: 's'.repeat(24), spec: { street: 'river' }, context: { origin: 'preset', positions: ['BB', 'BTN'] } },
    'POST /api/lab/solve': () => river.promise, '/api/lab/gate': GATE_OPEN });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  await h.controller.setMode('spot');
  const building = h.controller.build({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' });
  await sentBy(() => h.sent('POST', '/api/lab/solve').length === 1, 'the postflop start');
  const back = h.controller.setMode('preflop');
  const starting = h.controller.preStart({ ...INPUT, stacksBb: [50, 50] });
  river.resolve({ ok: true, solve: { solveId: 'p'.repeat(24), state: 'running', revision: 1, iterations: 1 } });
  await Promise.all([building, back, starting]);
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/solve')[0].body.replace, ID);
  assert.deepEqual(h.sent('POST', '/api/lab/preflop-solve').map((r) => r.body.replace), [undefined, ID], 'sent, naming the solve it meant to replace');
  assert.deepEqual([h.state.pre.solve, h.state.pre.starting, h.state.pre.error], [null, false, 'LAB_OCCUPIED']);
  assert.deepEqual(h.state.pre.occupied, { id: 'p'.repeat(24), input: { ...INPUT, stacksBb: [50, 50] } });
  assert.equal(h.state.solve.solveId, 'p'.repeat(24), 'the postflop solve stands');
});

test('the refusals of a start: in the tab\'s own notice with what the service said; LAB_OCCUPIED offers to replace by name; a result that is gone is solved again as it was asked', async () => {
  let answer;
  const h = harness({ 'POST /api/lab/preflop-solve': () => answer, '/api/lab/gate': GATE_OPEN,
    'GET /api/lab/preflop-solve': { ok: false, code: 'LAB_NOT_FOUND', reason: 'gone' } });
  await h.controller.setMode('preflop');
  for (const reason of ['stacks', 'payouts', 'icm-flat']) {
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
  answer = { ok: true, preflop: HIT() };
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

// ---- each way the lane holds (one or more per line of it) -----------------------------------------------------------------
const settle = () => new Promise((resolve) => { setImmediate(resolve); });
const PF_RUNNING = { ok: true, pushfold: { id: 'pf-held', phase: 'running', iterations: 1, maxIterations: 500, converged: false, done: false } };
const PF_INPUT = { seats: 2, stacksBb: [10, 10], ante: false, payouts: null };
const PF_DONE = { ok: true, pushfold: { phase: 'done', iterations: 25, maxIterations: 500, converged: true, done: true } };
const RIVER_FORM = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' };
const RIVER_SPOT = { ok: true, spotId: 's'.repeat(24), spec: { street: 'river' }, context: { origin: 'preset', positions: ['BB', 'BTN'] } };

test('a solve told as finishing is still live: polled on until it is done, and it can be stopped meanwhile', async () => {
  let polls = 0;
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') },
    'GET /api/lab/preflop-solve': () => ((polls += 1) === 1 ? { ok: true, preflop: META('finishing') } : { ok: true, preflop: META('done'), summary: SUMMARY }),
    '/api/lab/preflop-node': nodeAnswer, 'POST /api/lab/preflop-stop': { ok: true, preflop: META('done') } });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  await h.tick();
  assert.equal(h.state.pre.solve.state, 'finishing');
  assert.equal(h.timers.length, 1, 'a finishing solve is polled on');
  assert.equal(h.state.pre.summary, null, 'with no content yet');
  await h.controller.preStop();
  await h.controller.settled();
  assert.deepEqual(h.sent('POST', '/api/lab/preflop-stop').map((r) => r.body), [{ id: ID }]);
});

test('leaving the preflop tab, or coming to it, takes what a tab showed off the screen at once, a live solve\'s line too', async () => {
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('running') } });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  h.withdrawn.length = 0;
  void h.controller.setMode('spot');
  assert.deepEqual(h.withdrawn, ['tab'], 'left, with no content on screen: its line still comes off');
  h.withdrawn.length = 0;
  void h.controller.setMode('preflop');
  assert.deepEqual(h.withdrawn, ['tab'], 'come to');
  await h.controller.settled();
});

test('another start takes the content of the solve on screen off at once, before its answer', async () => {
  const hold = deferred();
  let starts = 0;
  const h = await solved({ 'POST /api/lab/preflop-solve': () => ((starts += 1) === 1 ? { ok: true, preflop: META('starting') } : hold.promise) });
  assert.ok(h.state.pre.summary);
  h.withdrawn.length = 0;
  const starting = h.controller.preStart({ ...INPUT, stacksBb: [40, 40] });
  assert.deepEqual(h.withdrawn, ['tab']);
  assert.deepEqual([h.state.pre.summary, h.state.pre.node], [null, null]);
  hold.resolve({ ok: true, preflop: META('starting', { solveId: OTHER }) });
  await starting;
  await h.controller.settled();
});

test('what was asked for before the content came off is not put on screen nor told: a node, its refusal, a summary, a summary a look brought', async () => {
  // A node, and its refusal, asked for before a cover.
  const hold = deferred();
  const h = await solved({ '/api/lab/preflop-node': (path, options) => (options.body.node === 2 ? hold.promise : nodeAnswer(path, options)) });
  const asking = h.controller.preDescend(2);
  await settle();
  assert.equal(h.sent('POST', '/api/lab/preflop-node').length, 2, 'the node was asked for before the cover');
  h.elapse(60_000);
  assert.equal(h.state.veiled, true);
  hold.resolve({ ok: false, code: 'LAB_SPEC_INVALID' });
  await asking;
  await h.controller.settled();
  assert.equal(h.state.pre.error, null);
  // A node asked for before the tab was left and come back to: not shown; the tab reads it again.
  const node = deferred();
  const g = await solved({ '/api/lab/preflop-node': (path, options) => (options.body.node === 2 ? node.promise : nodeAnswer(path, options)) });
  const down = g.controller.preDescend(2);
  await settle();
  void g.controller.setMode('spot');
  const back = g.controller.setMode('preflop');
  node.resolve({ ok: true, node: NODES[2] });
  await Promise.all([down, back]);
  await g.controller.settled();
  assert.equal(g.sent('GET', '/api/lab/preflop-solve').length, 3, 'the summary is asked for again');
  assert.deepEqual([g.state.pre.node.index, g.state.pre.trail], [0, [0]], 'from the first decision, as the tab is read anew');
  // A summary asked for before the tab was left and come back to: asked for again.
  const summary = deferred();
  let polls = 0;
  const k = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: HIT() },
    'GET /api/lab/preflop-solve': () => ((polls += 1) === 1 ? summary.promise : { ok: true, preflop: META('done'), summary: SUMMARY }), '/api/lab/preflop-node': nodeAnswer });
  await k.controller.setMode('preflop');
  const hit = k.controller.preStart(INPUT);
  await settle(); await settle();
  assert.equal(k.sent('GET', '/api/lab/preflop-solve').length, 1);
  void k.controller.setMode('spot');
  const again = k.controller.setMode('preflop');
  summary.resolve({ ok: true, preflop: META('done'), summary: SUMMARY });
  await Promise.all([hit, again]);
  await k.controller.settled();
  assert.equal(k.sent('GET', '/api/lab/preflop-solve').length, 2, 'asked for again');
  assert.deepEqual(k.state.pre.summary, SUMMARY);
  // A summary a look brought, the tab left and come back to while it was on its way: asked for again.
  const look = deferred();
  let looks = 0;
  const m = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') },
    'GET /api/lab/preflop-solve': () => ((looks += 1) === 1 ? look.promise : { ok: true, preflop: META('done'), summary: SUMMARY }), '/api/lab/preflop-node': nodeAnswer });
  await m.controller.setMode('preflop');
  await m.controller.preStart(INPUT);
  await m.controller.settled();
  const due = m.timers.pop();
  due();
  await settle();
  assert.equal(m.sent('GET', '/api/lab/preflop-solve').length, 1);
  void m.controller.setMode('spot');
  const returning = m.controller.setMode('preflop');
  look.resolve({ ok: true, preflop: META('done'), summary: SUMMARY });
  await returning;
  await m.controller.settled();
  assert.equal(m.sent('GET', '/api/lab/preflop-solve').length, 2, 'the summary of the look is not the one shown: it is asked for again');
  assert.deepEqual(m.state.pre.summary, SUMMARY);
});

test('a poll that cannot reach the service: the solve\'s own notice (not the tab\'s), the page told it is lost, no more polls; looking again asks once more', async () => {
  let reply = { ok: false, code: 'CONNECTION' };
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': () => reply });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  await h.tick();
  assert.deepEqual([h.state.pre.solveError, h.state.pre.error, h.state.pre.stalled, h.state.lost], ['CONNECTION', null, true, true]);
  assert.equal(h.timers.length, 0, 'no poll is set');
  reply = { ok: true, preflop: META('running') };
  await h.controller.preRecheck();
  assert.equal(h.state.pre.stalled, false);
  assert.equal(h.timers.length, 1, 'a look is set');
  await h.tick();
  assert.deepEqual([h.state.pre.solveError, h.state.pre.solveAnswer, h.state.pre.solve.state], [null, null, 'running']);
  assert.equal(h.timers.length, 1, 'polled on');
});

test('a poll the service refuses for a while: the solve\'s notice, polled on; the next answer takes the notice back', async () => {
  let reply = { ok: false, code: 'LAB_BUSY' };
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': () => reply });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  await h.tick();
  assert.deepEqual([h.state.pre.solveError, h.state.pre.error, h.state.pre.stalled, h.timers.length], ['LAB_BUSY', null, false, 1]);
  reply = { ok: true, preflop: META('running') };
  await h.tick();
  assert.deepEqual([h.state.pre.solveError, h.state.pre.solveAnswer], [null, null]);
});

test('a node the service cannot be reached for: the tab says so, and the page is told the service is lost', async () => {
  const h = await solved({ '/api/lab/preflop-node': (path, options) => (options.body.node === 2 ? { ok: false, code: 'CONNECTION' } : nodeAnswer(path, options)) });
  await h.controller.preDescend(2);
  await h.controller.settled();
  assert.deepEqual([h.state.pre.error, h.state.lost], ['CONNECTION', true]);
});

test('a solve the service no longer has goes from the page, why stays said, and it is not named by the next start', async () => {
  let polls = 0;
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') },
    'GET /api/lab/preflop-solve': () => ((polls += 1) === 1 ? { ok: false, code: 'LAB_NOT_FOUND' } : { ok: true, preflop: META('running') }) });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  await h.tick();
  assert.deepEqual([h.state.pre.solve, h.state.pre.solveError, h.state.pre.error, h.timers.length], [null, 'LAB_NOT_FOUND', null, 0]);
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/preflop-solve')[1].body.replace, undefined);
});

test('a preflop solve a push/fold start replaced is not named by the next preflop start: the push/fold solve is; its due look went with it', async () => {
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('running') },
    'POST /api/lab/pushfold-solve': PF_RUNNING, 'GET /api/lab/pushfold-solve': PF_RUNNING });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  const due = h.set();
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(PF_INPUT);
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/pushfold-solve')[0].body.replace, ID);
  assert.equal(h.state.pre.solve, null);
  assert.ok(h.cleared.includes(due), 'the preflop look went with the solve');
  await h.controller.setMode('preflop');
  await h.controller.preStart({ ...INPUT, stacksBb: [50, 50] });
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/preflop-solve')[1].body.replace, 'pf-held');
});

test('a start is sent only from the preflop tab, while content may be shown, and one at a time', async () => {
  const hold = deferred();
  const h = harness({ 'POST /api/lab/preflop-solve': () => hold.promise, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('running') } });
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/preflop-solve').length, 0, 'not from another tab');
  await h.controller.setMode('preflop');
  const first = h.controller.preStart(INPUT);
  assert.equal(h.state.pre.starting, true);
  await h.controller.preStart({ ...INPUT, stacksBb: [50, 50] });
  hold.resolve({ ok: true, preflop: META('starting') });
  await first;
  await h.controller.settled();
  assert.deepEqual(h.sent('POST', '/api/lab/preflop-solve').map((r) => r.body), [INPUT], 'a second start while one is on its way is not sent');
  assert.equal(h.state.pre.solve.solveId, ID);
  // A lock (a poll that hears a measurement run): no start is sent until it is over.
  const locked = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': { ok: false, code: 'GRID_LOCKED' } });
  await locked.controller.setMode('preflop');
  await locked.controller.preStart(INPUT);
  await locked.controller.settled();
  await locked.tick();
  assert.equal(locked.state.locked, true);
  await locked.controller.preStart({ ...INPUT, stacksBb: [50, 50] });
  await locked.controller.settled();
  assert.equal(locked.sent('POST', '/api/lab/preflop-solve').length, 1);
});

test('a start that is refused leaves the solve the page held as it was: the next start names it', async () => {
  let answer = { ok: true, preflop: META('starting') };
  const h = harness({ 'POST /api/lab/preflop-solve': () => answer, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('running') } });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  answer = { ok: false, code: 'LAB_TOO_LARGE', reason: 'memory', needed: 5e9, limit: 1e9 };
  await h.controller.preStart({ ...INPUT, stacksBb: [50, 50] });
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/preflop-solve')[1].body.replace, ID, 'the live one, named');
  answer = { ok: true, preflop: META('starting', { solveId: OTHER }) };
  await h.controller.preStart({ ...INPUT, stacksBb: [60, 60] });
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/preflop-solve')[2].body.replace, ID, 'still held after the refusal');
});

test('a finished solve the page started is still the one a start names', async () => {
  let starts = 0;
  const h = await solved({ 'POST /api/lab/preflop-solve': () => ({ ok: true, preflop: (starts += 1) === 1 ? META('starting') : META('starting', { solveId: OTHER }) }) });
  assert.equal(h.state.pre.solve.state, 'done');
  await h.controller.preStart({ ...INPUT, stacksBb: [50, 50] });
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/preflop-solve')[1].body.replace, ID);
});

test('a start waits for its answer as long as a river request and the queue allow; a table it lacks is kept as refused, the push/fold tab\'s table status left as it is', async () => {
  let answer = { ok: false, code: 'PFLAB_TABLE_MISSING', table: 'triple' };
  const h = harness({ 'POST /api/lab/preflop-solve': () => answer });
  const TABLES = { pair: 'present', triple: 'present', tripleFile: 'allin3-v1.bin', build: ['x'] };
  h.state.presets = { limits: { streets: { river: { replyMs: 30_000 } }, queueMs: 600_000 }, pushFold: { tables: structuredClone(TABLES) } };
  await h.controller.setMode('preflop');
  await h.controller.preStart({ ...INPUT, seats: 3, stacksBb: [40, 40, 40] });
  await h.controller.settled();
  assert.equal(h.requests.at(-1).waitMs, 30_000 + 10_000 + 600_000, 'the river\'s reply time, the margin and the queue\'s allowance');
  assert.deepEqual([h.state.pre.error, h.state.pre.errorAnswer.table], ['PFLAB_TABLE_MISSING', 'triple']);
  answer = { ok: false, code: 'PFLAB_TABLE_MISMATCH', table: 'pair' };
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  assert.deepEqual([h.state.pre.error, h.state.pre.errorAnswer.table], ['PFLAB_TABLE_MISMATCH', 'pair']);
  // (what the service said of the tables at the page's opening is the push/fold tab's: a preflop refusal changes none of it)
  assert.deepEqual(h.state.presets.pushFold.tables, TABLES);
});

test('a preflop start queued behind a push/fold start that lets the held preflop solve go keeps its turn: sent naming the solve it meant to replace, the service\'s LAB_OCCUPIED said with the solve to replace by name', async () => {
  // (The controller's own: the form sends no preflop start while one runs. As the form sends it, once the solve is over: the test
  // 'from the form, a preflop start queued behind ...' below.)
  const pf = deferred();
  let starts = 0;
  const h = harness({ 'POST /api/lab/preflop-solve': () => ((starts += 1) === 1 ? { ok: true, preflop: META('starting') } : { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: 'pf-held' } }),
    'GET /api/lab/preflop-solve': { ok: true, preflop: META('running') }, 'POST /api/lab/pushfold-solve': () => pf.promise, 'GET /api/lab/pushfold-solve': PF_RUNNING });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  await h.controller.setMode('pushfold');
  const pushing = h.controller.pfStart(PF_INPUT);
  const back = h.controller.setMode('preflop');      // (its read waits behind the push/fold start)
  const starting = h.controller.preStart({ ...INPUT, stacksBb: [50, 50] });
  pf.resolve(PF_RUNNING);
  await Promise.all([pushing, back, starting]);
  await h.controller.settled();
  assert.deepEqual(h.sent('POST', '/api/lab/preflop-solve').map((r) => r.body.replace), [undefined, ID], 'sent, naming the solve it meant to replace');
  assert.equal(h.state.pf.solve.id, 'pf-held', 'the push/fold solve stands');
  assert.deepEqual([h.state.pre.solve, h.state.pre.starting, h.state.pre.error], [null, false, 'LAB_OCCUPIED']);
  assert.deepEqual(h.state.pre.occupied, { id: 'pf-held', input: { ...INPUT, stacksBb: [50, 50] } });
  // the preflop solve that was replaced is no longer the page's: the next start names the push/fold solve the page holds
  await h.controller.preStart({ ...INPUT, stacksBb: [60, 60] });
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/preflop-solve')[2].body.replace, 'pf-held');
});

test('a calculation submitted while a preflop start that replaces the page\'s push/fold solve is on its way is sent and answered; the push/fold solve goes', async () => {
  const pre = deferred();
  const h = harness({ 'POST /api/lab/preflop-solve': () => pre.promise, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('running') },
    'POST /api/lab/pushfold-solve': PF_RUNNING, 'GET /api/lab/pushfold-solve': PF_RUNNING, '/api/lab/icm': { ok: true, icm: { equities: [0.6, 0.4] } } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(PF_INPUT);
  await h.controller.settled();
  const due = h.set();
  await h.controller.setMode('preflop');
  const starting = h.controller.preStart(INPUT);
  await sentBy(() => h.sent('POST', '/api/lab/preflop-solve').length === 1, 'the preflop start');
  const away = h.controller.setMode('icm');
  const calc = h.controller.pfIcm({ stacks: [70, 30], payouts: [6500, 3500] });
  pre.resolve({ ok: true, preflop: META('starting') });
  await Promise.all([starting, away, calc]);
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/preflop-solve')[0].body.replace, 'pf-held');
  assert.equal(h.sent('POST', '/api/lab/icm').length, 1, 'the calculation was sent');
  assert.deepEqual([h.state.pf.icm, h.state.pf.error, h.state.pf.busy], [{ equities: [0.6, 0.4] }, null, false]);
  assert.deepEqual([h.state.pf.solve, h.state.pf.solveError], [null, null], 'the push/fold solve went, with no notice');
  assert.ok(h.cleared.includes(due), 'its look went with it');
  assert.equal(h.state.pre.solve.solveId, ID);
});

test('a push/fold start queued behind a preflop start that replaces the page\'s push/fold solve keeps its turn: sent from the form as it is once that solve is done, naming it; the service\'s LAB_OCCUPIED said with the preflop solve by name', async () => {
  const pre = deferred();
  let pfStarts = 0;
  const h = harness({ 'POST /api/lab/preflop-solve': () => pre.promise, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('running') },
    'POST /api/lab/pushfold-solve': () => ((pfStarts += 1) === 1 ? PF_RUNNING : { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: ID, kind: 'preflop', state: 'running' } }),
    'GET /api/lab/pushfold-solve': PF_DONE });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(PF_INPUT);
  await h.controller.settled();
  await h.tick();
  // (the form sends a start only while none runs: the push/fold solve is done, and still the page's)
  assert.deepEqual([h.state.pf.solve.phase, h.state.pf.starting], ['done', false]);
  await h.controller.setMode('preflop');
  const starting = h.controller.preStart(INPUT);
  await sentBy(() => h.sent('POST', '/api/lab/preflop-solve').length === 1, 'the preflop start');
  const away = h.controller.setMode('pushfold');
  const pushing = h.controller.pfStart({ ...PF_INPUT, stacksBb: [20, 20] });
  pre.resolve({ ok: true, preflop: META('starting') });
  await Promise.all([starting, away, pushing]);
  await h.controller.settled();
  assert.deepEqual(h.sent('POST', '/api/lab/pushfold-solve').map((r) => r.body.replace), [undefined, 'pf-held'], 'sent, naming the solve it meant to replace');
  assert.deepEqual([h.state.pf.solve, h.state.pf.starting, h.state.pf.busy, h.state.pf.error], [null, false, false, 'LAB_OCCUPIED']);
  assert.deepEqual(h.state.pf.occupied, { id: ID, input: { ...PF_INPUT, stacksBb: [20, 20] }, kind: 'preflop' });
  assert.equal(h.state.pre.solve.solveId, ID, 'the preflop solve stands');
  // the push/fold solve that was replaced is no longer the page's: the next start names the preflop solve the page holds
  await h.controller.pfStart({ ...PF_INPUT, stacksBb: [12, 12] });
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/pushfold-solve')[2].body.replace, ID);
});

// (#535) What a preflop start leaves alone, a postflop start leaves alone too: what the user asked of the push/fold and ICM tabs since.
const RIVER_ON = { 'POST /api/lab/spot': { ok: true, spotId: 'spot1', spec: {}, context: {} } };
const riverStart = { ok: true, solve: { solveId: 'c'.repeat(24), state: 'running', revision: 1, iterations: 5 } };
test('a calculation submitted while a postflop start that replaces the page\'s push/fold solve is on its way is sent and answered; the push/fold solve goes', async () => {
  const river = deferred();
  const h = harness({ ...RIVER_ON, 'POST /api/lab/solve': () => river.promise, 'GET /api/lab/solve': riverStart,
    'POST /api/lab/pushfold-solve': PF_RUNNING, 'GET /api/lab/pushfold-solve': PF_RUNNING, '/api/lab/icm': { ok: true, icm: { equities: [0.6, 0.4] } } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(PF_INPUT);
  await h.controller.settled();
  const due = h.set();
  await h.controller.setMode('spot');
  const starting = h.controller.build({ seated: 6 });
  await sentBy(() => h.sent('POST', '/api/lab/solve').length === 1, 'the postflop start');
  const away = h.controller.setMode('icm');
  const calc = h.controller.pfIcm({ stacks: [70, 30], payouts: [6500, 3500] });
  river.resolve(riverStart);
  await Promise.all([starting, away, calc]);
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/solve')[0].body.replace, 'pf-held');
  assert.equal(h.sent('POST', '/api/lab/icm').length, 1, 'the calculation was sent');
  assert.deepEqual([h.state.pf.icm, h.state.pf.error, h.state.pf.busy], [{ equities: [0.6, 0.4] }, null, false]);
  assert.deepEqual([h.state.pf.solve, h.state.pf.solveError], [null, null], 'the push/fold solve went, with no notice');
  assert.ok(h.cleared.includes(due), 'its look went with it');
  assert.equal(h.state.solve.solveId, 'c'.repeat(24));
});

test('a push/fold start queued behind a postflop start that replaces the page\'s push/fold solve keeps its turn: sent, naming that solve; the service\'s LAB_OCCUPIED is said', async () => {
  const river = deferred();
  let pfStarts = 0;
  const RIVER_ID = 'c'.repeat(24);
  const h = harness({ ...RIVER_ON, 'POST /api/lab/solve': () => river.promise, 'GET /api/lab/solve': riverStart,
    'POST /api/lab/pushfold-solve': () => ((pfStarts += 1) === 1 ? PF_RUNNING : { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: RIVER_ID, state: 'running' } }), 'GET /api/lab/pushfold-solve': PF_DONE });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(PF_INPUT);
  await h.controller.settled();
  await h.tick();
  assert.deepEqual([h.state.pf.solve.phase, h.state.pf.starting], ['done', false]);
  await h.controller.setMode('spot');
  const starting = h.controller.build({ seated: 6 });
  await sentBy(() => h.sent('POST', '/api/lab/solve').length === 1, 'the postflop start');
  const away = h.controller.setMode('pushfold');
  const pushing = h.controller.pfStart({ ...PF_INPUT, stacksBb: [20, 20] });
  river.resolve(riverStart);
  await Promise.all([starting, away, pushing]);
  await h.controller.settled();
  assert.deepEqual(h.sent('POST', '/api/lab/pushfold-solve').map((r) => r.body.replace), [undefined, 'pf-held'], 'sent, naming the solve it meant to replace');
  assert.deepEqual([h.state.pf.solve, h.state.pf.starting, h.state.pf.busy, h.state.pf.error], [null, false, false, 'LAB_OCCUPIED']);
  assert.equal(h.state.pf.occupied.id, RIVER_ID);
  assert.equal(h.state.solve.solveId, RIVER_ID, 'the postflop solve stands');
});

test('a postflop solve that finishes while the preflop tab shows a hit\'s node: its show asks nothing of the preflop result again, and the minute is the one the node armed', async () => {
  const RIVER_ID = 'c'.repeat(24);
  const h = harness({ '/api/lab/spot': { ok: true, spotId: 'spot1', spec: {}, context: {} },
    'POST /api/lab/solve': { ok: true, solve: { solveId: RIVER_ID, state: 'running', revision: 1, iterations: 5 } },
    'GET /api/lab/solve': { ok: true, solve: { solveId: RIVER_ID, state: 'done', revision: 1, iterations: 100 } },
    'POST /api/lab/preflop-solve': { ok: true, preflop: HIT() }, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('done'), summary: SUMMARY },
    '/api/lab/preflop-node': nodeAnswer, '/api/lab/gate': GATE_OPEN });
  await h.controller.build({ seated: 6 });
  await h.controller.settled();
  assert.equal(h.state.solve.state, 'running');
  assert.equal(h.timers.length, 1, 'the postflop solve is watched');
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  assert.equal(h.state.pre.node.index, 0, 'the hit\'s first node is on screen');
  assert.equal(h.state.solve.solveId, RIVER_ID, 'a hit replaces nothing');
  const armed = [...h.deadlines];
  // the postflop solve's look finds it done: it stands, and the tab on screen is shown
  await h.tick();
  assert.equal(h.sent('GET', '/api/lab/solve').length, 1, 'the postflop solve was looked at');
  assert.equal(h.state.solve.state, 'done');
  assert.equal(h.sent('POST', '/api/lab/preflop-node').length, 1, 'the node on screen is not asked for again');
  assert.deepEqual([...h.deadlines], armed, 'the minute the node armed, and no other');
});

test('a preflop start in the place of the page\'s postflop solve lets it go once accepted: the next postflop start names the preflop solve', async () => {
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('running') },
    '/api/lab/spot': { ok: true, spotId: 'spot1', spec: {}, context: {} }, '/api/lab/solve': { ok: true, solve: { solveId: 'c'.repeat(24), state: 'running', revision: 1, iterations: 5 } } });
  await h.controller.build({ seated: 6 });
  await h.controller.settled();
  assert.ok(h.state.solve);
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/preflop-solve')[0].body.replace, 'c'.repeat(24));
  assert.equal(h.state.solve, null, 'the postflop solve is gone from the page with its replacement');
  await h.controller.setMode('spot');
  await h.controller.build({ seated: 6 });
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/solve').at(-1).body.replace, ID);
});

test('a look that was due and waited its turn behind a stop is not sent once another start let the solve go; one on its way does not bring it back', async () => {
  const stop = deferred();
  let starts = 0;
  const h = harness({ 'POST /api/lab/preflop-solve': () => ({ ok: true, preflop: (starts += 1) === 1 ? META('starting') : META('starting', { solveId: OTHER }) }),
    'GET /api/lab/preflop-solve': { ok: true, preflop: META('running') }, 'POST /api/lab/preflop-stop': () => stop.promise });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  const due = h.timers.pop();
  const stopping = h.controller.preStop();
  due();
  const starting = h.controller.preStart({ ...INPUT, stacksBb: [50, 50] });
  stop.resolve({ ok: true, preflop: META('stopped', { code: 'LAB_STOPPED' }) });
  await Promise.all([stopping, starting]);
  await h.controller.settled();
  assert.equal(h.sent('GET', '/api/lab/preflop-solve').length, 0, 'the look at the solve let go of is not sent');
  assert.equal(h.state.pre.solve.solveId, OTHER);
  // A look on its way as another start is pressed.
  const look = deferred();
  const start = deferred();
  let made = 0;
  const g = harness({ 'POST /api/lab/preflop-solve': () => ((made += 1) === 1 ? { ok: true, preflop: META('starting') } : start.promise), 'GET /api/lab/preflop-solve': () => look.promise });
  await g.controller.setMode('preflop');
  await g.controller.preStart(INPUT);
  await g.controller.settled();
  g.timers.pop()();
  await settle();
  assert.equal(g.sent('GET', '/api/lab/preflop-solve').length, 1);
  const restarting = g.controller.preStart({ ...INPUT, stacksBb: [50, 50] });
  look.resolve({ ok: true, preflop: META('running') });
  await settle();
  assert.equal(g.state.pre.solve, null, 'the answer of the look at the solve let go of is not taken');
  start.resolve({ ok: true, preflop: META('starting', { solveId: OTHER }) });
  await restarting;
  await g.controller.settled();
  assert.equal(g.state.pre.solve.solveId, OTHER);
  assert.equal(g.timers.length, 1, 'one look, at the new solve');
});

test('looking again twice sets one look: the first is called off', async () => {
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': { ok: false, code: 'CONNECTION' } });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  await h.tick();
  assert.equal(h.state.pre.stalled, true);
  await h.controller.preRecheck();
  const first = h.set();
  await h.controller.preRecheck();
  assert.deepEqual(h.cleared, [first]);
});

test('a stop: the look that was due goes, the solve is no longer the one a start names; one that turned out done shows its result on the tab, and nothing of it is read on another tab or through a lock', async () => {
  let stopAnswer = { ok: true, preflop: META('stopped', { code: 'LAB_STOPPED' }) };
  let starts = 0;
  const h = harness({ 'POST /api/lab/preflop-solve': () => ({ ok: true, preflop: (starts += 1) === 1 ? META('starting') : META('starting', { solveId: OTHER }) }),
    'GET /api/lab/preflop-solve': { ok: true, preflop: META('done'), summary: SUMMARY }, 'POST /api/lab/preflop-stop': () => stopAnswer, '/api/lab/preflop-node': nodeAnswer });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  const due = h.set();
  await h.controller.preStop();
  await h.controller.settled();
  assert.deepEqual([h.state.pre.solve.state, h.cleared.includes(due)], ['stopped', true]);
  await h.controller.preStart({ ...INPUT, stacksBb: [50, 50] });
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/preflop-solve')[1].body.replace, undefined, 'a stopped solve is not named');
  // It was over before the stop came: what it came to is shown.
  stopAnswer = { ok: true, preflop: META('done', { solveId: OTHER }) };
  await h.controller.preStop();
  await h.controller.settled();
  assert.deepEqual([h.state.pre.summary, h.state.pre.node.index], [SUMMARY, 0]);
  // On another tab: nothing of it is read.
  const g = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('done'), summary: SUMMARY },
    'POST /api/lab/preflop-stop': { ok: true, preflop: META('done') }, '/api/lab/preflop-node': nodeAnswer });
  await g.controller.setMode('preflop');
  await g.controller.preStart(INPUT);
  await g.controller.settled();
  await g.controller.setMode('spot');
  await g.controller.preStop();
  await g.controller.settled();
  assert.deepEqual([g.sent('GET', '/api/lab/preflop-solve').length, g.state.pre.summary], [0, null]);
  // Through a lock: nothing either.
  let looks = 0;
  const k = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': () => ((looks += 1) === 1 ? { ok: false, code: 'GRID_LOCKED' } : { ok: true, preflop: META('done'), summary: SUMMARY }),
    'POST /api/lab/preflop-stop': { ok: true, preflop: META('done') } });
  await k.controller.setMode('preflop');
  await k.controller.preStart(INPUT);
  await k.controller.settled();
  await k.tick();
  assert.equal(k.state.locked, true);
  await k.controller.preStop();
  await k.controller.settled();
  assert.deepEqual([k.sent('GET', '/api/lab/preflop-solve').length, k.state.pre.summary], [1, null]);
});

test('a stop that finds the solve gone, and a node that finds its result gone: the solve goes from the page, why stays said', async () => {
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('running') },
    'POST /api/lab/preflop-stop': { ok: false, code: 'LAB_NOT_FOUND' } });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  await h.controller.preStop();
  await h.controller.settled();
  assert.deepEqual([h.state.pre.solve, h.state.pre.solveError], [null, 'LAB_NOT_FOUND']);
  const g = await solved({ '/api/lab/preflop-node': (path, options) => (options.body.node === 2 ? { ok: false, code: 'LAB_NOT_FOUND', reason: 'gone' } : nodeAnswer(path, options)) });
  await g.controller.preDescend(2);
  await g.controller.settled();
  assert.deepEqual([g.state.pre.solve, g.state.pre.summary, g.state.pre.error, g.state.pre.solveError, g.state.pre.solveAnswer.reason], [null, null, null, 'LAB_NOT_FOUND', 'gone']);
});

test('a live solve whose poll a lock stopped is looked at again when its tab is read again; a done one\'s summary is taken from the look that brought it, not asked for twice', async () => {
  let looks = 0;
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') },
    'GET /api/lab/preflop-solve': () => ((looks += 1) === 1 ? { ok: false, code: 'GRID_LOCKED' } : looks === 2 ? { ok: true, preflop: META('running') } : { ok: true, preflop: META('done'), summary: SUMMARY }),
    '/api/lab/preflop-node': nodeAnswer, '/api/lab/gate': GATE_OPEN });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  await h.tick();
  assert.deepEqual([h.state.locked, h.timers.length], [true, 0]);
  await h.controller.checkGate();
  await h.controller.settled();
  assert.equal(h.state.locked, false);
  await h.controller.setMode('spot');
  await h.controller.setMode('preflop');
  await h.controller.settled();
  assert.equal(h.timers.length, 1, 'looked at again');
  await h.tick();
  await h.tick();
  assert.deepEqual(h.state.pre.summary, SUMMARY);
  assert.equal(h.sent('GET', '/api/lab/preflop-solve').length, 3, 'the summary came with the look');
});

test('a hit heard on another tab reads nothing of the result until the tab is come back to', async () => {
  const hold = deferred();
  const h = harness({ 'POST /api/lab/preflop-solve': () => hold.promise, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('done'), summary: SUMMARY }, '/api/lab/preflop-node': nodeAnswer });
  await h.controller.setMode('preflop');
  const hit = h.controller.preStart(INPUT);
  const away = h.controller.setMode('spot');         // (its read waits behind the start)
  hold.resolve({ ok: true, preflop: HIT() });
  await Promise.all([hit, away]);
  await h.controller.settled();
  assert.deepEqual([h.sent('GET', '/api/lab/preflop-solve').length, h.state.pre.solve.state], [0, 'done']);
  await h.controller.setMode('preflop');
  await h.controller.settled();
  assert.deepEqual(h.state.pre.summary, SUMMARY);
});

test('a done answer that brings no summary puts nothing on screen and asks for no node', async () => {
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: HIT() }, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('done') }, '/api/lab/preflop-node': nodeAnswer });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  assert.deepEqual([h.state.pre.summary, h.sent('POST', '/api/lab/preflop-node').length, h.deadlines.size], [null, 0, 0]);
});

test('the minute is armed by the summary even when its first node is refused, and again by each node read', async () => {
  let first = true;
  const h = await solved({ '/api/lab/preflop-node': (path, options) => (first ? ((first = false), { ok: false, code: 'LAB_BUSY' }) : nodeAnswer(path, options)) });
  assert.ok(h.state.pre.summary);
  assert.equal(h.state.pre.node, null);
  assert.equal(h.deadlines.size, 1, 'the summary armed it');
  const g = await solved();
  g.elapse(50_000);
  await g.controller.preDescend(2);
  await g.controller.settled();
  g.elapse(50_000);
  assert.equal(g.state.veiled, false, 'the node read armed it again');
  g.elapse(10_000);
  assert.equal(g.state.veiled, true);
});

test('a node asked for in place of another: an answer or a refusal of the one left is not shown; a node not the one asked for is not shown; a pick the new node lacks goes', async () => {
  const held = {};
  const h = await solved({ '/api/lab/preflop-node': (path, options) => (held[options.body.node] ? held[options.body.node].promise : nodeAnswer(path, options)) });
  held[2] = deferred();
  held[0] = deferred();
  const first = h.controller.preDescend(2);
  await settle();
  const second = h.controller.preBack(0);
  held[2].resolve({ ok: false, code: 'LAB_SPEC_INVALID' });
  await settle();
  assert.equal(h.state.pre.error, null, 'the refusal of the node left is not told');
  held[0].resolve({ ok: true, node: NODES[0] });
  await Promise.all([first, second]);
  await h.controller.settled();
  assert.equal(h.state.pre.node.index, 0);
  held[2] = deferred();
  held[0] = deferred();
  const third = h.controller.preDescend(2);
  await settle();
  const fourth = h.controller.preBack(0);
  held[2].resolve({ ok: true, node: NODES[2] });
  await settle();
  assert.equal(h.state.pre.node, null, 'the answer of the node left is not shown');
  held[0].resolve({ ok: true, node: NODES[0] });
  await Promise.all([third, fourth]);
  await h.controller.settled();
  assert.equal(h.state.pre.node.index, 0);
  // A node that is not the one asked for.
  const g = await solved({ '/api/lab/preflop-node': (path, options) => (options.body.node === 2 ? { ok: true, node: NODES[1] } : nodeAnswer(path, options)) });
  await g.controller.preDescend(2);
  await g.controller.settled();
  assert.equal(g.state.pre.node, null);
  // A pick the new node does not hold goes; one it holds stays.
  const k = await solved({ '/api/lab/preflop-node': (path, options) => (options.body.node === 2 ? { ok: true, node: { ...NODES[2], classes: { AA: NODES[2].classes.AA } } } : nodeAnswer(path, options)) });
  k.controller.prePick('72o');
  assert.equal(k.state.pre.picked, '72o');
  await k.controller.preDescend(2);
  await k.controller.settled();
  assert.equal(k.state.pre.picked, null);
  k.controller.prePick('AA');
  await k.controller.preBack(0);
  await k.controller.settled();
  assert.equal(k.state.pre.picked, 'AA', 'one the node holds stays');
});

test('two moves made at once ask only for the last; going back to where one is asks nothing', async () => {
  const h = await solved();
  void h.controller.preDescend(2);
  void h.controller.preBack(0);
  await h.controller.settled();
  assert.deepEqual(h.sent('POST', '/api/lab/preflop-node').map((r) => r.body.node), [0, 0]);
  await h.controller.preDescend(2);
  await h.controller.settled();
  const asked = h.requests.length;
  await h.controller.preBack(1);
  await h.controller.preBack(2);
  await h.controller.preBack(-1);
  assert.equal(h.requests.length, asked);
  assert.equal(h.state.pre.node.index, 2);
});

test('a page that is left lets its preflop solve go: its look is called off and nothing of it stays', async () => {
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('running') } });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  const due = h.set();
  h.controller.dispose();
  assert.deepEqual([h.state.pre.solve, h.cleared.includes(due)], [null, true]);
});

test('a node that says its result is gone after another start let the solve go is not told: the new solve stands with no notice', async () => {
  const node = deferred();
  let starts = 0;
  const h = await solved({ '/api/lab/preflop-node': (path, options) => (options.body.node === 2 ? node.promise : nodeAnswer(path, options)),
    'POST /api/lab/preflop-solve': () => ({ ok: true, preflop: (starts += 1) === 1 ? META('starting') : META('starting', { solveId: OTHER }) }) });
  const down = h.controller.preDescend(2);
  await settle();
  const starting = h.controller.preStart({ ...INPUT, stacksBb: [50, 50] });
  node.resolve({ ok: false, code: 'LAB_NOT_FOUND', reason: 'gone' });
  await Promise.all([down, starting]);
  await h.controller.settled();
  assert.deepEqual([h.state.pre.solve.solveId, h.state.pre.solveError, h.state.pre.error], [OTHER, null, null]);
});

test('a solve whose result is gone takes the looks waiting behind it with it: none is sent, nothing of it comes back', async () => {
  const gone = deferred();
  const h = await solved({ '/api/lab/preflop-node': (path, options) => (options.body.node === 2 ? gone.promise : nodeAnswer(path, options)) });
  const asked = h.sent('POST', '/api/lab/preflop-node').length;
  const down = h.controller.preDescend(2);
  await settle();
  const back = h.controller.preBack(0);
  gone.resolve({ ok: false, code: 'LAB_NOT_FOUND', reason: 'gone' });
  await Promise.all([down, back]);
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/preflop-node').length, asked + 1, 'the look behind it is not sent');
  assert.deepEqual([h.state.pre.solve, h.state.pre.summary, h.state.pre.node, h.state.pre.solveError], [null, null, null, 'LAB_NOT_FOUND']);
});

test('from the form, a preflop start queued behind a start of another kind that takes the place: sent once the preflop solve is over, naming the solve it meant to replace (that one, the page\'s last), and answered (LAB_OCCUPIED by name)', async () => {
  for (const kind of ['postflop', 'pushfold']) {
    const other = deferred();
    let starts = 0;
    const h = await solved({ 'POST /api/lab/preflop-solve': () => ((starts += 1) === 1 ? { ok: true, preflop: META('starting') } : { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: 'o'.repeat(24) } }),
      'POST /api/lab/spot': RIVER_SPOT, 'POST /api/lab/solve': () => other.promise, 'POST /api/lab/pushfold-solve': () => other.promise, 'GET /api/lab/pushfold-solve': PF_RUNNING });
    assert.equal(h.state.pre.solve.state, 'done', `${kind}: the preflop solve is over, the form sends a start`);
    let going;
    if (kind === 'postflop') {
      await h.controller.setMode('spot');
      going = h.controller.build(RIVER_FORM);
      await sentBy(() => h.sent('POST', '/api/lab/solve').length === 1, 'the postflop start');
    } else {
      await h.controller.setMode('pushfold');
      going = h.controller.pfStart(PF_INPUT);
      await sentBy(() => h.sent('POST', '/api/lab/pushfold-solve').length === 1, 'the push/fold start');
    }
    const back = h.controller.setMode('preflop');
    const starting = h.controller.preStart({ ...INPUT, stacksBb: [50, 50] });
    other.resolve(kind === 'postflop' ? { ok: true, solve: { solveId: 'o'.repeat(24), state: 'running', revision: 1, iterations: 1 } }
      : { ok: true, pushfold: { id: 'o'.repeat(24), phase: 'running', iterations: 1, maxIterations: 500 } });
    await Promise.all([going, back, starting]);
    await h.controller.settled();
    assert.deepEqual(h.sent('POST', '/api/lab/preflop-solve').map((r) => r.body.replace), [undefined, ID], `${kind}: sent, naming the solve it meant to replace`);
    assert.deepEqual([h.state.pre.solve, h.state.pre.starting, h.state.pre.error], [null, false, 'LAB_OCCUPIED'], kind);
    assert.deepEqual(h.state.pre.occupied, { id: 'o'.repeat(24), input: { ...INPUT, stacksBb: [50, 50] } }, kind);
  }
});

test('a start of this page that takes the place lets go of every offer to replace the solve that held it, on every tab: the next start names the solve the page holds', async () => {
  const B = 'b'.repeat(24);
  // The push/fold tab's offer and the spot tab's, both naming another tab's solve B, let go of by a preflop start that replaced B.
  let pfStarts = 0;
  const h = harness({ 'POST /api/lab/pushfold-solve': () => ((pfStarts += 1) === 1 ? PF_RUNNING : { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: B } }),
    'GET /api/lab/pushfold-solve': PF_DONE, 'POST /api/lab/spot': RIVER_SPOT, 'POST /api/lab/solve': { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: B, state: 'running' } },
    'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('running') }, '/api/lab/gate': GATE_OPEN });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(PF_INPUT);
  await h.controller.settled();
  await h.tick();
  await h.controller.pfStart({ ...PF_INPUT, stacksBb: [20, 20] });
  await h.controller.settled();
  assert.equal(h.state.pf.occupied?.id, B, 'another tab replaced the page\'s push/fold solve with B');
  await h.controller.setMode('spot');
  await h.controller.build(RIVER_FORM);
  await h.controller.settled();
  assert.equal(h.state.occupied?.solveId, B);
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT, B);
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/preflop-solve')[0].body.replace, B);
  assert.deepEqual([h.state.pf.occupied, h.state.occupied], [null, null], 'no offer names the solve that is gone');
  await h.controller.setMode('pushfold');
  await h.controller.pfStart({ ...PF_INPUT, stacksBb: [12, 12] });
  await h.controller.settled();
  assert.equal(h.sent('POST', '/api/lab/pushfold-solve').at(-1).body.replace, ID, 'a push/fold start names the preflop solve the page holds');
  // The preflop tab's offer, let go of by a push/fold start and by a postflop start of this page.
  for (const kind of ['pushfold', 'postflop']) {
    const g = harness({ 'POST /api/lab/preflop-solve': { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: B } },
      'POST /api/lab/pushfold-solve': PF_RUNNING, 'GET /api/lab/pushfold-solve': PF_RUNNING, 'POST /api/lab/spot': RIVER_SPOT,
      'POST /api/lab/solve': { ok: true, solve: { solveId: 'c'.repeat(24), state: 'running', revision: 1, iterations: 1 } }, '/api/lab/gate': GATE_OPEN });
    await g.controller.setMode('preflop');
    await g.controller.preStart(INPUT);
    await g.controller.settled();
    assert.equal(g.state.pre.occupied?.id, B, kind);
    if (kind === 'pushfold') { await g.controller.setMode('pushfold'); await g.controller.pfStart(PF_INPUT, B); } else { await g.controller.setMode('spot'); await g.controller.build(RIVER_FORM); }
    await g.controller.settled();
    assert.equal(g.state.pre.occupied, null, `${kind}: the preflop tab's offer is gone`);
  }
});

test('a preflop start the service began that is over before its answer came took the place all the same: the solve the page held goes and is not named again; a hit (no deadline) takes nothing', async () => {
  const C = 'c'.repeat(24);
  for (const [label, preflop, took] of [['done', META('done'), true], ['failed', META('failed', { code: 'LAB_FAILED' }), true], ['stopped', META('stopped', { code: 'LAB_STOPPED' }), true], ['a hit', HIT(), false]]) {
    for (const held of ['postflop', 'pushfold']) {
      const what = `${label}, a ${held} solve held`;
      const h = harness({ 'POST /api/lab/spot': RIVER_SPOT, 'POST /api/lab/solve': { ok: true, solve: { solveId: C, state: 'running', revision: 1, iterations: 5 } },
        'POST /api/lab/pushfold-solve': PF_RUNNING, 'GET /api/lab/pushfold-solve': PF_RUNNING,
        'POST /api/lab/preflop-solve': { ok: true, preflop }, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('done'), summary: SUMMARY }, '/api/lab/preflop-node': nodeAnswer, '/api/lab/gate': GATE_OPEN });
      if (held === 'postflop') { await h.controller.setMode('spot'); await h.controller.build(RIVER_FORM); } else { await h.controller.setMode('pushfold'); await h.controller.pfStart(PF_INPUT); }
      await h.controller.settled();
      const named = held === 'postflop' ? C : 'pf-held';
      await h.controller.setMode('preflop');
      await h.controller.preStart(INPUT);
      await h.controller.settled();
      assert.equal(h.sent('POST', '/api/lab/preflop-solve')[0].body.replace, named, what);
      assert.equal(held === 'postflop' ? h.state.solve?.solveId ?? null : h.state.pf.solve?.id ?? null, took ? null : named, what);
      assert.deepEqual(h.state.pre.summary, label === 'done' || label === 'a hit' ? SUMMARY : null, `${what}: what it came to`);
      // the next start names what the page holds: the preflop solve (its last, over or not) once the place was taken; the solve of
      // another kind after a hit
      await h.controller.setMode('pushfold');
      await h.controller.pfStart({ ...PF_INPUT, stacksBb: [12, 12] });
      await h.controller.settled();
      assert.equal(h.sent('POST', '/api/lab/pushfold-solve').at(-1).body.replace, took ? ID : named, `${what}: the next start`);
    }
  }
});

test('a stop that succeeds after the poll gave up: the poll\'s failure is no longer said, and nothing is looked at again', async () => {
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, 'GET /api/lab/preflop-solve': { ok: false, code: 'CONNECTION' },
    'POST /api/lab/preflop-stop': { ok: true, preflop: META('stopped', { code: 'LAB_STOPPED' }) } });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  await h.tick();
  assert.deepEqual([h.state.pre.solveError, h.state.pre.stalled], ['CONNECTION', true]);
  await h.controller.preStop();
  await h.controller.settled();
  assert.deepEqual([h.state.pre.solve.state, h.state.pre.solveError, h.state.pre.stalled, h.timers.length], ['stopped', null, false, 0]);
});

test('a look that fell due while a stop was on its way, and waited its turn behind it: not sent once the stop succeeded, so nothing of a failed look is said', async () => {
  const stop = deferred();
  let polls = 0;
  const h = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') },
    'GET /api/lab/preflop-solve': () => ((polls += 1) === 1 ? { ok: true, preflop: META('running') } : { ok: false, code: 'CONNECTION' }),
    'POST /api/lab/preflop-stop': () => stop.promise });
  await h.controller.setMode('preflop');
  await h.controller.preStart(INPUT);
  await h.controller.settled();
  await h.tick();
  assert.equal(h.state.pre.solve.state, 'running');
  const stopping = h.controller.preStop();
  await sentBy(() => h.sent('POST', '/api/lab/preflop-stop').length === 1, 'the stop');
  // the next look falls due now: it waits its turn behind the stop
  const due = h.timers.pop();
  h.timers.length = 0;
  due();
  stop.resolve({ ok: true, preflop: META('stopped', { code: 'LAB_STOPPED' }) });
  await stopping;
  await h.controller.settled();
  assert.equal(h.sent('GET', '/api/lab/preflop-solve').length, 1, 'the look that waited is not sent');
  assert.deepEqual([h.state.pre.solve.state, h.state.pre.solveError, h.state.pre.stalled, h.timers.length], ['stopped', null, false, 0]);
});

test('a measurement run that opens and closes while the tab stays on its solve: once the gate says open, a finished solve\'s result is read again, and a live one whose look heard the run is looked at again', async () => {
  let locked = true;
  const gate = () => (locked ? { ok: true, locked: true, code: 'GRID_LOCKED' } : GATE_OPEN);
  const h = await solved({ '/api/lab/gate': gate });
  await h.controller.checkGate();
  await h.controller.settled();
  assert.equal(h.state.locked, true);
  assert.deepEqual([h.state.pre.summary, h.state.pre.node, h.state.pre.solve.state], [null, null, 'done']);
  locked = false;
  const reads = h.sent('GET', '/api/lab/preflop-solve').length;
  await h.controller.checkGate();
  await h.controller.settled();
  assert.equal(h.state.locked, false);
  assert.equal(h.sent('GET', '/api/lab/preflop-solve').length, reads + 1, 'read again');
  assert.deepEqual([h.state.pre.summary, h.state.pre.node.index], [SUMMARY, 0]);
  // a live one, as the service tells it: metadata while it runs, whatever the gate; once it is done its look is content, and hears the
  // run (GRID_LOCKED) and stops; once the gate says open it is looked at again, and what it came to is shown
  locked = true;
  let looks = 0;
  const h2 = harness({ 'POST /api/lab/preflop-solve': { ok: true, preflop: META('starting') }, '/api/lab/gate': gate, '/api/lab/preflop-node': nodeAnswer,
    'GET /api/lab/preflop-solve': () => ((looks += 1) === 1 ? { ok: true, preflop: META('running') } : locked ? { ok: false, code: 'GRID_LOCKED' } : { ok: true, preflop: META('done'), summary: SUMMARY }) });
  await h2.controller.setMode('preflop');
  await h2.controller.preStart(INPUT);
  await h2.controller.settled();
  await h2.tick();
  await h2.tick();
  assert.deepEqual([looks, h2.state.locked, h2.state.pre.solve.state, h2.timers.length], [2, true, 'running', 0], 'the look heard the run: no more looks');
  locked = false;
  await h2.controller.checkGate();
  await h2.controller.settled();
  assert.equal(h2.state.locked, false);
  assert.equal(h2.timers.length, 1, 'looked at again');
  await h2.tick();
  assert.deepEqual([looks, h2.state.pre.solve.state, h2.state.pre.summary, h2.state.pre.node?.index], [3, 'done', SUMMARY, 0]);
  assert.equal(h2.timers.length, 0, 'a finished solve is not polled');
});

test('a postflop start names, as its turn comes, the solve the page holds then, as on main: a preflop solve started before it, as a push/fold one', async () => {
  // (main: a postflop start queued behind a push/fold start names the push/fold solve that start made; a preflop solve is named the same)
  for (const kind of ['preflop', 'pushfold']) {
    const second = deferred();
    let pfStarts = 0;
    const h = harness({ 'POST /api/lab/pushfold-solve': () => ((pfStarts += 1) === 1 ? PF_RUNNING : second.promise), 'GET /api/lab/pushfold-solve': PF_DONE,
      'POST /api/lab/preflop-solve': () => second.promise, 'GET /api/lab/preflop-solve': { ok: true, preflop: META('running') },
      'POST /api/lab/spot': RIVER_SPOT, 'POST /api/lab/solve': { ok: true, solve: { solveId: 'c'.repeat(24), state: 'running', revision: 1, iterations: 1 } }, '/api/lab/gate': GATE_OPEN });
    await h.controller.setMode('pushfold');
    await h.controller.pfStart(PF_INPUT);
    await h.controller.settled();
    await h.tick();
    let starting;
    if (kind === 'preflop') {
      await h.controller.setMode('preflop');
      starting = h.controller.preStart(INPUT);
      await sentBy(() => h.sent('POST', '/api/lab/preflop-solve').length === 1, 'the preflop start');
    } else {
      starting = h.controller.pfStart({ ...PF_INPUT, stacksBb: [20, 20] });
      await sentBy(() => h.sent('POST', '/api/lab/pushfold-solve').length === 2, 'the push/fold start');
    }
    const away = h.controller.setMode('spot');
    const building = h.controller.build(RIVER_FORM);
    second.resolve(kind === 'preflop' ? { ok: true, preflop: META('starting') } : { ok: true, pushfold: { id: 'pf-new', phase: 'running', iterations: 1, maxIterations: 500 } });
    await Promise.all([starting, away, building]);
    await h.controller.settled();
    const startOf = kind === 'preflop' ? h.sent('POST', '/api/lab/preflop-solve')[0] : h.sent('POST', '/api/lab/pushfold-solve')[1];
    assert.equal(startOf.body.replace, 'pf-held', `${kind}: its start named the push/fold solve the page held`);
    assert.equal(h.sent('POST', '/api/lab/solve')[0].body.replace, kind === 'preflop' ? ID : 'pf-new', `${kind}: the postflop start named the solve the page held as its turn came`);
    assert.equal(h.state.solve.solveId, 'c'.repeat(24), kind);
  }
});
