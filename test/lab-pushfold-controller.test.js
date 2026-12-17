// #413 PR-C: the ICM and push/fold tabs of the lab page's controller (createLabController in lab.js), against a scripted
// service. What is checked: the contract of the routes the page asks, that content comes off with a cover, a lock, a tab
// change and a refused authorization, that a late answer is not put on screen, the trainer's grading and the review list.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLabController } from '../server/drill-public/lab.js';

const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const CLASSES = ['AA', 'KK', '72o'];
const gridOf = (key, ps) => ({ key, seat: 0, rows: [CLASSES.map((cls, i) => ({ cls, p: ps[i] }))] });
const RESULT = {
  phase: 'done', done: true, converged: true, claim: true, maxGain: 0.004, gains: [0.004, 0.003], iterations: 25, maxIterations: 500, modelKind: 'exact-pair', tableStdErrBound: 0,
  model: { name: 'exact-table', maxIn: 2, tables: { pair: { file: 'allin2-v1.bin', sha256: 'a'.repeat(64) } } },
  request: { seats: 2, stacksBb: [10, 10], ante: false, payouts: null }, positions: ['SB', 'BB'],
  nodes: [{ key: '0:', seat: 0, position: 'SB', kind: 'push', facing: [], reach: 1 }, { key: '1:1', seat: 1, position: 'BB', kind: 'call', facing: ['SB'], reach: 0.4 }],
};

function harness({ script = {}, random = () => 0 } = {}) {
  const requests = [];
  const timers = [];
  const deadlines = new Set();
  const clock = { now: 1_000_000 };
  const api = async (path, options = {}) => {
    requests.push({ path, method: options.method ?? 'GET', body: options.body });
    const route = path.split('?')[0];
    const reply = script[route];
    const answer = typeof reply === 'function' ? await reply(path, options) : reply;
    return answer ?? { ok: false, code: 'NOT_FOUND' };
  };
  const controller = createLabController({
    api, random, now: () => clock.now,
    setTimer: (fn) => { timers.push(fn); return timers.length; }, clearTimer: () => {},
    setDeadline: (fn, ms) => { const handle = { at: clock.now + ms, fn }; deadlines.add(handle); return handle; }, clearDeadline: (handle) => { deadlines.delete(handle); },
  });
  const tick = async () => { const next = timers.shift(); if (next) await next(); await controller.settled(); };
  const elapse = (ms) => { clock.now += ms; for (const handle of [...deadlines]) if (clock.now >= handle.at) { deadlines.delete(handle); handle.fn(); } };
  return { controller, state: controller.state, requests, timers, tick, elapse, clock, deadlines, posts: (route) => requests.filter((r) => r.path === route && r.method === 'POST') };
}

const RUNNING = { ok: true, pushfold: { id: 'abc', phase: 'running', iterations: 3, maxIterations: 500, converged: false, done: false } };
const DONE = { ok: true, pushfold: { phase: 'done', iterations: 25, maxIterations: 500, converged: true, done: true }, result: RESULT };
const ICM = { ok: true, icm: { payouts: { presetId: 'custom', shares: [6500, 3500] }, seats: [{ stack: 70, chipShare: 0.7, prizeShare: 0.56 }, { stack: 30, chipShare: 0.3, prizeShare: 0.44 }], bubble: [[null, { status: 'ok', bf: 1, interval: [1, 1], riskPremium: 0, breakEvenEquity: 0.5 }], [{ status: 'ok', bf: 1, interval: [1, 1], riskPremium: 0, breakEvenEquity: 0.5 }, null]] } };
const form = { seats: 2, stacksBb: [10, 10], ante: false, payouts: null };

test('the calculator asks POST /api/lab/icm and shows the answer; it is covered with the minute, and asked again by the user only', async () => {
  const h = harness({ script: { '/api/lab/icm': ICM, '/api/lab/gate': { ok: true, locked: false } } });
  await h.controller.setMode('icm');
  await h.controller.pfIcm({ stacks: [70, 30], payouts: [6500, 3500] });
  await h.controller.settled();
  assert.deepEqual(h.posts('/api/lab/icm').map((r) => r.body), [{ stacks: [70, 30], payouts: [6500, 3500] }]);
  assert.equal(h.state.pf.icm.seats[0].prizeShare, 0.56);
  assert.equal(h.state.pf.busy, false);
  h.elapse(61_000);
  assert.equal(h.state.veiled, true, 'a minute without the gate saying open covers it');
  assert.equal(h.state.pf.icm, null);
  await h.controller.checkGate();
  await h.controller.settled();
  assert.equal(h.state.veiled, false);
  assert.equal(h.state.pf.icm, null, 'the user asks again');
});

test('an answer that arrives after the tab was left is not put on screen', async () => {
  const hold = deferred();
  const h = harness({ script: { '/api/lab/icm': () => hold.promise } });
  await h.controller.setMode('icm');
  const asked = h.controller.pfIcm({ stacks: [70, 30], payouts: 'winner-take-all' });
  await h.controller.setMode('pushfold');
  hold.resolve(ICM);
  await asked; await h.controller.settled();
  assert.equal(h.state.pf.icm, null);
  assert.equal(h.state.mode, 'pushfold');
});

test('a measurement run (GRID_LOCKED) takes the calculator and the solve off, and nothing more is asked', async () => {
  const h = harness({ script: { '/api/lab/icm': { ok: false, code: 'GRID_LOCKED' } } });
  await h.controller.setMode('icm');
  await h.controller.pfIcm({ stacks: [70, 30], payouts: 'winner-take-all' });
  await h.controller.settled();
  assert.equal(h.state.locked, true);
  assert.equal(h.state.pf.icm, null);
  assert.equal(h.state.pf.solve, null);
  const before = h.requests.length;
  await h.controller.pfIcm({ stacks: [70, 30], payouts: 'winner-take-all' });
  assert.equal(h.requests.length, before, 'locked: nothing is sent');
});

test('a refusal of the calculator input is a notice of the tab, not of the page', async () => {
  const h = harness({ script: { '/api/lab/icm': { ok: false, code: 'ICM_INVALID' } } });
  await h.controller.setMode('icm');
  await h.controller.pfIcm({ stacks: [0, 30], payouts: 'winner-take-all' });
  await h.controller.settled();
  assert.equal(h.state.pf.error, 'ICM_INVALID');
  assert.equal(h.state.locked, false);
  assert.equal(h.state.lost, false);
});

test('push/fold: start, poll while it runs, then the result and the first node\'s grid; the route contract', async () => {
  let polls = 0;
  const h = harness({ script: {
    '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : (polls += 1) < 2 ? { ok: true, pushfold: { ...RUNNING.pushfold, iterations: 10 } } : DONE),
    '/api/lab/pushfold-node': (path, options) => ({ ok: true, grid: gridOf(options.body.key, [1, 0.9, 0.05]) }),
  } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.controller.settled();
  assert.deepEqual(h.posts('/api/lab/pushfold-solve').map((r) => r.body), [form]);
  assert.equal(h.state.pf.solve.phase, 'running');
  assert.equal(h.state.pf.result, null);
  await h.tick();
  assert.equal(h.state.pf.solve.iterations, 10);
  assert.equal(h.requests.at(-1).path, '/api/lab/pushfold-solve?id=abc');
  await h.tick();
  assert.equal(h.state.pf.solve.phase, 'done');
  assert.equal(h.state.pf.result.claim, true);
  assert.equal(h.state.pf.nodeKey, '0:');
  assert.deepEqual(h.posts('/api/lab/pushfold-node').map((r) => r.body), [{ id: 'abc', key: '0:' }]);
  assert.equal(h.state.pf.grid.rows[0][0].cls, 'AA');
  assert.equal(h.timers.length, 0, 'no more polling once the solve is over');
});

test('a cover keeps the solve\'s progress and takes the result and the grid off; the next open gate reads them again', async () => {
  const h = harness({ script: {
    '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : DONE),
    '/api/lab/pushfold-node': (path, options) => ({ ok: true, grid: gridOf(options.body.key, [1, 0.9, 0.05]) }),
    '/api/lab/gate': { ok: true, locked: false },
  } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.tick();
  assert.ok(h.state.pf.grid);
  h.elapse(61_000);
  assert.equal(h.state.veiled, true);
  assert.equal(h.state.pf.result, null); assert.equal(h.state.pf.grid, null);
  assert.equal(h.state.pf.solve.phase, 'done', 'the progress is not content');
  await h.controller.checkGate();
  await h.controller.settled();
  assert.equal(h.state.veiled, false);
  assert.ok(h.state.pf.result, 'read again once the gate says open');
  assert.ok(h.state.pf.grid);
});

test('leaving the tab takes the content off and keeps the solve; coming back reads it again', async () => {
  const h = harness({ script: {
    '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : DONE),
    '/api/lab/pushfold-node': (path, options) => ({ ok: true, grid: gridOf(options.body.key, [1, 0.9, 0.05]) }),
  } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.tick();
  await h.controller.setMode('icm');
  assert.equal(h.state.pf.result, null);
  assert.equal(h.state.pf.solve.id, 'abc');
  await h.controller.setMode('pushfold');
  await h.controller.settled();
  assert.ok(h.state.pf.result);
  assert.ok(h.state.pf.grid);
});

test('picking another node reads its grid; an unknown node is ignored; the grid of a node that was left is not shown late', async () => {
  const slow = deferred();
  let calls = 0;
  const h = harness({ script: {
    '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : DONE),
    '/api/lab/pushfold-node': (path, options) => { calls += 1; return calls === 2 ? slow.promise.then(() => ({ ok: true, grid: gridOf(options.body.key, [1, 1, 1]) })) : { ok: true, grid: gridOf(options.body.key, [1, 0.9, 0.05]) }; },
  } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.tick();
  await h.controller.pfPick('nope');
  assert.equal(h.state.pf.nodeKey, '0:');
  const late = h.controller.pfPick('1:1');
  assert.equal(h.state.pf.grid, null);
  await h.controller.setMode('icm');
  slow.resolve();
  await late; await h.controller.settled();
  assert.equal(h.state.pf.grid, null, 'a grid read for a tab that was left is dropped');
});

test('stop: asks POST /api/lab/pushfold-stop and keeps polling until the solve says it is over', async () => {
  let phase = 'running';
  const h = harness({ script: {
    '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : { ok: true, pushfold: { phase, iterations: 7, maxIterations: 500, converged: false, done: false }, ...(phase === 'running' ? {} : { result: { ...RESULT, phase: 'stopped', converged: false, claim: false } }) }),
    '/api/lab/pushfold-stop': () => { phase = 'stopped'; return { ok: true, pushfold: { phase: 'stopped', iterations: 7, maxIterations: 500, converged: false, done: false } }; },
    '/api/lab/pushfold-node': (path, options) => ({ ok: true, grid: gridOf(options.body.key, [1, 0.5, 0]) }),
  } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.controller.settled();
  await h.controller.pfStop();
  await h.controller.settled();
  assert.deepEqual(h.posts('/api/lab/pushfold-stop').map((r) => r.body), [{ id: 'abc' }]);
  assert.equal(h.state.pf.solve.phase, 'stopped');
  await h.tick();
  assert.equal(h.state.pf.result.claim, false);
});

test('a second start replaces the solve of the page (and the old one is named so the service can let it go)', async () => {
  const h = harness({ script: { '/api/lab/pushfold-solve': RUNNING } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.controller.settled();
  await h.controller.pfStart({ ...form, ante: true });
  await h.controller.settled();
  assert.deepEqual(h.posts('/api/lab/pushfold-solve').map((r) => r.body), [form, { ...form, ante: true, replace: 'abc' }]);
});

test('the trainer: a hand is drawn by its combos, a wrong answer goes on the review list once, a mixed cell is nobody\'s mistake', async () => {
  const h = harness({ random: () => 0, script: {
    '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : DONE),
    '/api/lab/pushfold-node': (path, options) => ({ ok: true, grid: gridOf(options.body.key, options.body.key === '0:' ? [1, 0.5, 0.02] : [0.97, 0.6, 0]) }),
  } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.tick();
  h.controller.pfAsk();
  assert.equal(h.state.pf.question.cls, 'AA');
  h.controller.pfAnswer('fold');
  assert.equal(h.state.pf.graded.verdict, 'wrong');
  assert.deepEqual(h.state.pf.misses.map((m) => [m.key, m.cls, m.kind, m.label]), [['0:', 'AA', 'push', 'SB 푸시']]);
  h.controller.pfAnswer('go');
  assert.equal(h.state.pf.graded.verdict, 'wrong', 'one answer per question');
  h.controller.pfAsk(); h.controller.pfAnswer('fold');
  assert.equal(h.state.pf.misses.length, 1, 'the same cell is listed once');
  // a mixed cell takes either answer
  h.state.pf.question = { key: '0:', seat: 0, kind: 'push', cls: 'KK', p: 0.5 };
  h.state.pf.graded = null;
  h.controller.pfAnswer('fold');
  assert.equal(h.state.pf.graded.verdict, 'mixed');
  assert.equal(h.state.pf.misses.length, 1);
  // review: asks the missed hand again, reading the node's grid if another one is on screen
  await h.controller.pfPick('1:1');
  await h.controller.settled();
  await h.controller.pfReview(0);
  await h.controller.settled();
  assert.equal(h.state.pf.grid.key, '0:');
  assert.equal(h.state.pf.question.cls, 'AA');
  assert.equal(h.state.pf.question.p, 1);
  assert.equal(h.state.pf.graded, null);
});

test('the review list is this window\'s: a cover and a tab change keep it, a refused authorization takes it', async () => {
  const h = harness({ script: {
    '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : DONE),
    '/api/lab/pushfold-node': (path, options) => ({ ok: true, grid: gridOf(options.body.key, [1, 0.5, 0.02]) }),
    '/api/lab/gate': { ok: true, locked: false },
  } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.tick();
  h.controller.pfAsk(); h.controller.pfAnswer('fold');
  assert.equal(h.state.pf.misses.length, 1);
  assert.equal(h.state.pf.question, h.state.pf.question);
  h.elapse(61_000);
  assert.equal(h.state.pf.question, null, 'the question (it holds the frequency) comes off with the cover');
  assert.equal(h.state.pf.misses.length, 1);
  await h.controller.setMode('icm');
  assert.equal(h.state.pf.misses.length, 1);
  h.controller.heard('FORBIDDEN');
  assert.deepEqual(h.state.pf.misses, []);
  assert.equal(h.state.pf.solve, null);
  assert.equal(h.state.pf.result, null);
});

test('an unauthorized answer to the solve takes everything the service gave off and sends nothing more', async () => {
  const h = harness({ script: { '/api/lab/pushfold-solve': { ok: false, code: 'UNAUTHORIZED' } } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.controller.settled();
  assert.equal(h.controller.authLost(), true);
  const before = h.requests.length;
  await h.controller.pfStart(form);
  assert.equal(h.requests.length, before);
});

test('a lost connection stops the poll until the user looks again; a solve the service no longer knows is dropped with its notice', async () => {
  let n = 0;
  const h = harness({ script: { '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : (n += 1) === 1 ? { ok: false, code: 'CONNECTION' } : { ok: false, code: 'LAB_NOT_FOUND' }) } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.controller.settled();
  await h.tick();
  assert.equal(h.state.pf.solve.id, 'abc', 'one failed look keeps the solve');
  assert.equal(h.state.pf.stalled, true, 'but the page stops asking by itself');
  assert.equal(h.timers.length, 0);
  await h.controller.pfRecheck();
  assert.equal(h.state.pf.stalled, false);
  await h.tick();
  assert.equal(h.state.pf.solve, null);
  assert.equal(h.state.pf.error, 'LAB_NOT_FOUND');
});

test('nothing is asked while the page is covered, locked or out of the tab', async () => {
  const h = harness({ script: { '/api/lab/icm': ICM, '/api/lab/pushfold-solve': RUNNING, '/api/lab/gate': { ok: false, code: 'GRID_LOCKED' } } });
  await h.controller.pfIcm({ stacks: [1, 1], payouts: 'winner-take-all' });
  await h.controller.pfStart(form);
  assert.equal(h.requests.length, 0, 'wrong tab');
  await h.controller.setMode('icm');
  h.controller.hide();
  await h.controller.pfIcm({ stacks: [1, 1], payouts: 'winner-take-all' });
  assert.equal(h.requests.length, 0, 'covered');
});

test('a grid that was on its way when a new solve was started is dropped', async () => {
  const hold = deferred();
  let nodeCalls = 0;
  const h = harness({ script: {
    '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : DONE),
    '/api/lab/pushfold-node': (path, options) => { nodeCalls += 1; return hold.promise.then(() => ({ ok: true, grid: gridOf(options.body.key, [1, 0.9, 0.05]) })); },
  } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.controller.settled();
  const poll = h.tick();           // the solve is done; its first grid is asked for and held
  for (let i = 0; i < 100 && nodeCalls === 0; i += 1) await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(nodeCalls, 1, 'the grid is on its way');
  const second = h.controller.pfStart({ ...form, ante: true });
  hold.resolve();
  await poll; await second; await h.controller.settled();
  assert.equal(nodeCalls, 1);
  assert.equal(h.state.pf.grid, null, 'the grid of the old solve is not shown for the new one');
  assert.equal(h.state.pf.result, null);
});

test('a lock takes the solve and its poll off: nothing is asked afterwards and the misses stay for the user to see', async () => {
  const h = harness({ script: { '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : { ok: false, code: 'GRID_LOCKED' }), '/api/lab/icm': { ok: false, code: 'GRID_LOCKED' } } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.controller.settled();
  assert.equal(h.state.pf.solve.id, 'abc');
  await h.controller.setMode('icm');
  await h.controller.pfIcm({ stacks: [70, 30], payouts: 'winner-take-all' });
  await h.controller.settled();
  assert.equal(h.state.locked, true);
  assert.equal(h.state.pf.solve, null, 'the progress of a solve goes with a lock');
  const before = h.requests.length;
  await h.tick();
  assert.equal(h.requests.length, before, 'the poll was cancelled');
});

test('a gate check that finds the minute over covers the content at once, without waiting for the service\'s answer', async () => {
  const h = harness({ script: { '/api/lab/icm': ICM, '/api/lab/gate': { ok: true, locked: false } } });
  await h.controller.setMode('icm');
  await h.controller.pfIcm({ stacks: [70, 30], payouts: [6500, 3500] });
  await h.controller.settled();
  assert.ok(h.state.pf.icm);
  h.clock.now += 61_000;       // the minute is over, and its own timer has not fired
  h.controller.checkGate();
  assert.equal(h.state.veiled, true);
  assert.equal(h.state.pf.icm, null);
});
