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
  assert.equal(h.state.pf.solveError, 'LAB_NOT_FOUND');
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

const solveScript = (extra = {}) => ({
  '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : DONE),
  '/api/lab/pushfold-node': (path, options) => ({ ok: true, grid: gridOf(options.body.key, [1, 0.9, 0.05]) }),
  ...extra,
});
const later = async (condition) => { for (let i = 0; i < 200 && !condition(); i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };

test('a completion poll that was in flight when the tab was left and came back is not painted: the result is read again', async () => {
  const hold = deferred();
  let gets = 0;
  const h = harness({ script: solveScript({
    '/api/lab/pushfold-solve': (path, options) => {
      if (options.method === 'POST') return RUNNING;
      gets += 1;
      return gets === 1 ? hold.promise.then(() => ({ ...DONE, result: { ...RESULT, maxGain: 0.0099 } })) : { ...DONE, result: { ...RESULT, maxGain: 0.0011 } };
    },
  }) });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.controller.settled();
  const poll = h.tick();
  await later(() => gets === 1);
  const away = h.controller.setMode('icm');       // (queued behind the held look)
  const back = h.controller.setMode('pushfold');
  hold.resolve();
  await poll; await away; await back; await h.controller.settled();
  assert.equal(gets >= 2, true, 'a fresh gated read');
  assert.equal(h.state.pf.result.maxGain, 0.0011, 'what is on screen came from the read made for this view');
});

test('overlapping node selections: only the latest one\'s grid is shown, and a failed latest one leaves no old grid behind', async () => {
  const hold = deferred();
  const h = harness({ script: solveScript({
    '/api/lab/pushfold-node': (path, options) => (options.body.key === '1:1' ? hold.promise.then(() => ({ ok: true, grid: gridOf('1:1', [0, 0, 0]) })) : { ok: true, grid: gridOf(options.body.key, [1, 0.9, 0.05]) }),
  }) });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.tick();
  assert.equal(h.state.pf.grid.key, '0:');
  const slow = h.controller.pfPick('1:1');
  await later(() => h.requests.filter((r) => r.path === '/api/lab/pushfold-node').length === 2);
  const fast = h.controller.pfPick('0:');
  hold.resolve();
  await slow; await fast; await h.controller.settled();
  assert.equal(h.state.pf.nodeKey, '0:');
  assert.equal(h.state.pf.grid.key, '0:');
  // the same again, with the latest one failing
  const hold2 = deferred();
  const h2 = harness({ script: solveScript({
    '/api/lab/pushfold-node': (path, options) => {
      const nth = h2.requests.filter((r) => r.path === '/api/lab/pushfold-node').length;
      if (nth === 1) return { ok: true, grid: gridOf('0:', [1, 0.9, 0.05]) };
      return options.body.key === '1:1' ? hold2.promise.then(() => ({ ok: true, grid: gridOf('1:1', [0, 0, 0]) })) : { ok: false, code: 'CONNECTION' };
    },
  }) });
  await h2.controller.setMode('pushfold');
  await h2.controller.pfStart(form);
  await h2.tick();
  const a = h2.controller.pfPick('1:1');
  await later(() => h2.requests.filter((r) => r.path === '/api/lab/pushfold-node').length === 2);
  const b = h2.controller.pfPick('0:');
  hold2.resolve();
  await a; await b; await h2.controller.settled();
  assert.equal(h2.state.pf.grid, null, 'the old grid of the node that was left is not there to train on');
});

test('a solve that was accepted while the tab was left stays the page\'s: its progress, its stop and its replacement', async () => {
  const hold = deferred();
  const h = harness({ script: solveScript({ '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? hold.promise.then(() => RUNNING) : DONE) }) });
  await h.controller.setMode('pushfold');
  const start = h.controller.pfStart(form);
  await later(() => h.posts('/api/lab/pushfold-solve').length === 1);
  const away = h.controller.setMode('icm');
  const back = h.controller.setMode('pushfold');
  hold.resolve();
  await start; await away; await back; await h.controller.settled();
  assert.equal(h.state.pf.solve.id, 'abc');
  assert.equal(h.timers.length, 1, 'and it is looked at');
  await h.tick();
  assert.equal(h.state.pf.solve.phase, 'done');
});

test('a miss belongs to the solve it was missed in: the same node and hand of another solve is another spot, and review needs the same solve on screen', async () => {
  let which = 'a';
  const requestOf = (stack) => ({ ...RESULT.request, stacksBb: [stack, stack] });
  const h = harness({ random: () => 0, script: {
    '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : { ...DONE, result: { ...RESULT, request: requestOf(which === 'a' ? 5 : 25) } }),
    '/api/lab/pushfold-node': (path, options) => ({ ok: true, grid: gridOf(options.body.key, which === 'a' ? [1, 1, 1] : [0, 0, 0]) }),
  } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart({ ...form, stacksBb: [5, 5] });
  await h.tick();
  h.controller.pfAsk();
  h.controller.pfAnswer('fold');        // wrong in solve a: the push frequency is 100%
  which = 'b';
  await h.controller.pfStart({ ...form, stacksBb: [25, 25] });
  await h.tick();
  h.controller.pfAsk();
  h.controller.pfAnswer('go');          // wrong in solve b: the push frequency is 0%
  assert.equal(h.state.pf.misses.length, 2, 'not one miss for the same node and hand');
  assert.deepEqual(h.state.pf.misses.map((m) => m.setupLabel), ['2인 · 스택 5·5BB · 앤티 없음 · 칩 EV', '2인 · 스택 25·25BB · 앤티 없음 · 칩 EV']);
  const asked = h.requests.length;
  await h.controller.pfReview(0);       // the miss of solve a, with solve b on screen
  await h.controller.settled();
  assert.equal(h.requests.length, asked, 'nothing is read, nothing is graded against the wrong frequencies');
  h.controller.pfAsk();
  assert.equal(h.state.pf.question.p, 0, 'solve b\'s question is untouched');
  await h.controller.pfReview(1);
  await h.controller.settled();
  assert.equal(h.state.pf.question.p, 0);
});

test('a refusal about the whole page is taken even when the answer belongs to a request that was superseded', async () => {
  const hold = deferred();
  const h = harness({ script: solveScript({
    '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : hold.promise.then(() => ({ ok: false, code: 'GRID_LOCKED' }))),
  }) });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.controller.settled();
  const poll = h.tick();
  await later(() => h.requests.some((r) => r.path.startsWith('/api/lab/pushfold-solve?')));
  const again = h.controller.pfStart({ ...form, ante: true });   // supersedes the look that is in flight
  hold.resolve();
  await poll; await again; await h.controller.settled();
  assert.equal(h.state.locked, true, 'the measurement run is not hidden by the superseded look');
});

test('a solve stopped early and a finished one of the same request are two spots for a miss, and a miss is reviewed only against its own', async () => {
  let stopped = true;
  const result = () => (stopped ? { ...RESULT, phase: 'stopped', converged: false, claim: false, iterations: 2 } : RESULT);
  const h = harness({ random: () => 0, script: {
    '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : { ok: true, pushfold: { phase: stopped ? 'stopped' : 'done', iterations: stopped ? 2 : 25, maxIterations: 500, converged: !stopped, done: !stopped }, result: result() }),
    '/api/lab/pushfold-node': (path, options) => ({ ok: true, grid: gridOf(options.body.key, stopped ? [0.9, 0.9, 0.9] : [0.01, 0.01, 0.01]) }),
  } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.tick();
  h.controller.pfAsk(); h.controller.pfAnswer('fold');    // wrong against 90%
  stopped = false;
  await h.controller.pfStart(form);
  await h.tick();
  h.controller.pfAsk(); h.controller.pfAnswer('go');      // wrong against 1%
  assert.equal(h.state.pf.misses.length, 2);
  assert.match(h.state.pf.misses[0].setupLabel, /반복 2에서 중지/);
  assert.doesNotMatch(h.state.pf.misses[1].setupLabel, /중지/);
  const asked = h.requests.length;
  await h.controller.pfReview(0);
  await h.controller.settled();
  assert.equal(h.requests.length, asked, 'the stopped solve\'s miss is not graded against the finished solve');
});

test('a start that is on its way cannot be superseded by another across a tab round trip: the accepted solve keeps its progress and stop', async () => {
  const hold = deferred();
  const h = harness({ script: solveScript({ '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? hold.promise.then(() => RUNNING) : DONE) }) });
  await h.controller.setMode('pushfold');
  const first = h.controller.pfStart(form);
  await later(() => h.posts('/api/lab/pushfold-solve').length === 1);
  const away = h.controller.setMode('icm');
  const back = h.controller.setMode('pushfold');
  const second = h.controller.pfStart({ ...form, ante: true });
  hold.resolve();
  await first; await away; await back; await second; await h.controller.settled();
  assert.equal(h.posts('/api/lab/pushfold-solve').length, 1, 'no second start while the first has no answer');
  assert.equal(h.state.pf.solve.id, 'abc');
  assert.equal(h.timers.length, 1);
});

test('a solve the service lost takes its own result with it, not the calculator\'s answer', async () => {
  const hold = deferred();
  const h = harness({ script: solveScript({
    '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : hold.promise.then(() => ({ ok: false, code: 'LAB_NOT_FOUND' }))),
    '/api/lab/icm': ICM,
  }) });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.controller.settled();
  const poll = h.tick();
  await later(() => h.requests.some((r) => r.path.startsWith('/api/lab/pushfold-solve?')));
  const away = h.controller.setMode('icm');
  hold.resolve();
  await poll; await away;
  await h.controller.pfIcm({ stacks: [70, 30], payouts: [6500, 3500] });
  await h.controller.settled();
  assert.ok(h.state.pf.icm, 'the calculator\'s answer is on screen');
  assert.equal(h.state.pf.solve, null);
});

test('a node read that failed after it was superseded leaves no error beside the grid that succeeded', async () => {
  const hold = deferred();
  const h = harness({ script: solveScript({
    '/api/lab/pushfold-node': (path, options) => {
      const nth = h.requests.filter((r) => r.path === '/api/lab/pushfold-node').length;
      if (nth === 1) return { ok: true, grid: gridOf('0:', [1, 0.9, 0.05]) };
      return options.body.key === '1:1' ? hold.promise.then(() => ({ ok: false, code: 'LAB_BUSY' })) : { ok: true, grid: gridOf('0:', [1, 0.9, 0.05]) };
    },
  }) });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.tick();
  const slow = h.controller.pfPick('1:1');
  await later(() => h.requests.filter((r) => r.path === '/api/lab/pushfold-node').length === 2);
  const fast = h.controller.pfPick('0:');
  hold.resolve();
  await slow; await fast; await h.controller.settled();
  assert.equal(h.state.pf.grid.key, '0:');
  assert.equal(h.state.pf.error, null);
});

test('a calculation submitted while a background look at the solve is held is sent, and answered, when that look finds the solve gone', async () => {
  const hold = deferred();
  const h = harness({ script: solveScript({
    '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : hold.promise.then(() => ({ ok: false, code: 'LAB_NOT_FOUND' }))),
    '/api/lab/icm': ICM,
  }) });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.controller.settled();
  const poll = h.tick();
  await later(() => h.requests.some((r) => r.path.startsWith('/api/lab/pushfold-solve?')));
  const away = h.controller.setMode('icm');
  const calc = h.controller.pfIcm({ stacks: [70, 30], payouts: [6500, 3500] });
  hold.resolve();
  await poll; await away; await calc; await h.controller.settled();
  assert.equal(h.posts('/api/lab/icm').length, 1, 'the calculation was sent');
  assert.ok(h.state.pf.icm);
  assert.equal(h.state.pf.busy, false, 'and the button is free again');
});

test('a background failure of the look at the solve is the push/fold tab\'s notice, not the calculator\'s', async () => {
  const hold = deferred();
  const h = harness({ script: solveScript({
    '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : hold.promise.then(() => ({ ok: false, code: 'LAB_BUSY' }))),
    '/api/lab/icm': ICM,
  }) });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.controller.settled();
  const poll = h.tick();
  await later(() => h.requests.some((r) => r.path.startsWith('/api/lab/pushfold-solve?')));
  const away = h.controller.setMode('icm');
  const calc = h.controller.pfIcm({ stacks: [70, 30], payouts: [6500, 3500] });
  hold.resolve();
  await poll; await away; await calc; await h.controller.settled();
  assert.ok(h.state.pf.icm);
  assert.equal(h.state.pf.error, null);
  assert.equal(h.state.pf.solveError, 'LAB_BUSY');
});

test('an answer is for the question its button was drawn for: a button left over from another question grades nothing', async () => {
  const h = harness({ random: () => 0, script: solveScript() });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.tick();
  h.controller.pfAsk();
  const old = h.state.pf.question;
  h.state.pf.question = { ...old, cls: '72o', p: 0 };         // the question moved on; the old button is still on a screen that did not repaint
  h.controller.pfAnswer('fold', old);
  assert.equal(h.state.pf.graded, null);
  h.controller.pfAnswer('fold', h.state.pf.question);
  assert.equal(h.state.pf.graded.verdict, 'correct');
});

test('a three-seat table that is gone when the solve starts is taken as missing, so the page can say how to build it', async () => {
  const h = harness({ script: { '/api/lab/pushfold-solve': { ok: false, code: 'PFLAB_TABLE_MISSING' } } });
  h.state.presets = { pushFold: { tables: { pair: 'present', triple: 'present', tripleFile: 'allin3-v1.bin', build: ['x'] } } };
  await h.controller.setMode('pushfold');
  await h.controller.pfStart({ ...form, seats: 3, stacksBb: [10, 10, 10] });
  await h.controller.settled();
  assert.equal(h.state.presets.pushFold.tables.triple, 'missing');
  assert.equal(h.state.pf.error, 'PFLAB_TABLE_MISSING');
  const g = harness({ script: { '/api/lab/pushfold-solve': { ok: false, code: 'PFLAB_TABLE_MISMATCH' } } });
  g.state.presets = { pushFold: { tables: { pair: 'present', triple: 'present', tripleFile: 'allin3-v1.bin', build: ['x'] } } };
  await g.controller.setMode('pushfold');
  await g.controller.pfStart({ ...form, seats: 3, stacksBb: [10, 10, 10] });
  await g.controller.settled();
  assert.equal(g.state.presets.pushFold.tables.triple, 'mismatch');
});

test('a start that was refused does not lose the solve the service holds: the retry still names it as the replacement', async () => {
  let refuse = true;
  const h = harness({ script: solveScript({
    '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? (options.body.replace && refuse ? { ok: false, code: 'PFLAB_INVALID' } : RUNNING) : DONE),
  }) });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.tick();
  await h.controller.pfStart({ ...form, seats: 9 });         // refused: the old solve is still the service's
  await h.controller.settled();
  assert.equal(h.state.pf.error, 'PFLAB_INVALID');
  refuse = false;
  await h.controller.pfStart(form);
  await h.controller.settled();
  assert.deepEqual(h.posts('/api/lab/pushfold-solve').map((r) => r.body.replace), [undefined, 'abc', 'abc']);
  // a lock lets it go
  const g = harness({ script: solveScript({ '/api/lab/icm': { ok: false, code: 'GRID_LOCKED' } }) });
  await g.controller.setMode('pushfold');
  await g.controller.pfStart(form);
  await g.controller.settled();
  await g.controller.setMode('icm');
  await g.controller.pfIcm({ stacks: [70, 30], payouts: 'winner-take-all' });
  await g.controller.settled();
  assert.equal(g.state.locked, true);
});

test('a heads-up solve that finds its table wrong does not mark the three-seat table', async () => {
  const h = harness({ script: { '/api/lab/pushfold-solve': { ok: false, code: 'PFLAB_TABLE_MISMATCH' } } });
  h.state.presets = { pushFold: { tables: { pair: 'present', triple: 'present', tripleFile: 'allin3-v1.bin', build: ['x'] } } };
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.controller.settled();
  assert.equal(h.state.presets.pushFold.tables.triple, 'present');
  assert.equal(h.state.pf.error, 'PFLAB_TABLE_MISMATCH');
});

test('a solve the service lost is dropped whichever request finds out: the result read, the node read and the stop; and a newer solve is not touched', async () => {
  for (const route of ['node', 'result', 'stop']) {
    let phase = 'done';
    let gone = false;
    const h = harness({ script: {
      '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : gone && route === 'result' ? { ok: false, code: 'LAB_NOT_FOUND' } : { ok: true, pushfold: { phase, iterations: 25, maxIterations: 500, converged: phase === 'done', done: phase === 'done' }, result: RESULT }),
      '/api/lab/pushfold-node': (path, options) => (gone && route === 'node' ? { ok: false, code: 'LAB_NOT_FOUND' } : { ok: true, grid: gridOf(options.body.key, [1, 0.9, 0.05]) }),
      '/api/lab/pushfold-stop': { ok: false, code: 'LAB_NOT_FOUND' },
    } });
    await h.controller.setMode('pushfold');
    if (route === 'stop') phase = 'running';
    await h.controller.pfStart(form);
    await h.tick();
    if (route === 'node') { gone = true; await h.controller.pfPick('1:1'); }
    if (route === 'result') { gone = true; await h.controller.setMode('icm'); await h.controller.setMode('pushfold'); }
    if (route === 'stop') await h.controller.pfStop();
    await h.controller.settled();
    assert.equal(h.state.pf.solve, null, route);
    assert.equal(h.state.pf.result, null, route);
    assert.equal(h.state.pf.solveError, 'LAB_NOT_FOUND', route);
    await h.controller.pfStart(form);
    await h.controller.settled();
    assert.equal(h.posts('/api/lab/pushfold-solve').at(-1).body.replace, undefined, `${route}: the lost solve is not named as the replacement`);
  }
});

test('a stop queued behind a look that found a measurement run sends nothing', async () => {
  const hold = deferred();
  const h = harness({ script: solveScript({
    '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : hold.promise.then(() => ({ ok: false, code: 'GRID_LOCKED' }))),
    '/api/lab/pushfold-stop': { ok: true, pushfold: RUNNING.pushfold },
  }) });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.controller.settled();
  const poll = h.tick();
  await later(() => h.requests.some((r) => r.path.startsWith('/api/lab/pushfold-solve?')));
  const stop = h.controller.pfStop();
  hold.resolve();
  await poll; await stop; await h.controller.settled();
  assert.equal(h.state.locked, true);
  assert.equal(h.posts('/api/lab/pushfold-stop').length, 0);
});

test('a refusal that names the two-seat table marks that table, and the three-seat one stays', async () => {
  const h = harness({ script: { '/api/lab/pushfold-solve': { ok: false, code: 'PFLAB_TABLE_MISMATCH', table: 'pair' } } });
  h.state.presets = { pushFold: { tables: { pair: 'present', triple: 'present', tripleFile: 'allin3-v1.bin', build: ['x'] } } };
  await h.controller.setMode('pushfold');
  await h.controller.pfStart({ ...form, seats: 4, stacksBb: [10, 10, 10, 10] });
  await h.controller.settled();
  assert.deepEqual(h.state.presets.pushFold.tables, { pair: 'mismatch', triple: 'present', tripleFile: 'allin3-v1.bin', build: ['x'] });
});

test('a disposed page does not keep a queued request counted', async () => {
  const hold = deferred();
  const h = harness({ script: solveScript({ '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? hold.promise.then(() => RUNNING) : RUNNING), '/api/lab/icm': ICM }) });
  await h.controller.setMode('pushfold');
  const start = h.controller.pfStart(form);
  await later(() => h.requests.some((r) => r.path === '/api/lab/pushfold-solve'));
  const away = h.controller.setMode('icm');       // (not awaited: it queues behind the held start)
  const calc = h.controller.pfIcm({ stacks: [70, 30], payouts: [6500, 3500] });
  h.controller.dispose();
  hold.resolve();
  await Promise.race([Promise.all([start, away, calc]), later(() => false)]);
  assert.equal(h.state.pf.busy, false);
});

test('the minute is the postflop view\'s: what is on screen is covered a minute after the last gate pass, and a late answer is shown and arms it again', async () => {
  const hold = deferred();
  let calls = 0;
  const h = harness({ script: { '/api/lab/icm': () => { calls += 1; return calls === 1 ? ICM : hold.promise.then(() => ICM); }, '/api/lab/gate': { ok: false, code: 'GRID_LOCKED' } } });
  await h.controller.setMode('icm');
  await h.controller.pfIcm({ stacks: [70, 30], payouts: [6500, 3500] });
  await h.controller.settled();
  h.elapse(50_000);
  const second = h.controller.pfIcm({ stacks: [30, 70], payouts: [6500, 3500] });   // the first answer is off the screen; this one is on its way
  await later(() => calls === 2);
  h.elapse(15_000);                                                                 // the minute of the first answer ends: nothing on screen to cover
  assert.equal(h.state.veiled, false, 'a request on its way is not content');
  hold.resolve();
  await second; await h.controller.settled();
  assert.ok(h.state.pf.icm, 'the late answer is shown: the service passed its gate when it answered');
  h.elapse(61_000);
  assert.equal(h.state.veiled, true, 'and it is covered a minute after that');
  assert.equal(h.state.pf.icm, null);
});

test('a missed hand is kept as a key; reviewing it asks the service for the node again and grades from that answer', async () => {
  let p = 1;
  const h = harness({ random: () => 0, script: solveScript({ '/api/lab/pushfold-node': (path, options) => ({ ok: true, grid: gridOf(options.body.key, [p, 0.9, 0.05]) }) }) });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.tick();
  await h.controller.settled();
  h.controller.pfAsk();
  h.controller.pfAnswer('fold');                                   // AA, p = 1: wrong, kept as a miss
  assert.deepEqual(Object.keys(h.state.pf.misses[0]).sort(), ['cls', 'key', 'kind', 'label', 'setup', 'setupLabel']);
  await h.controller.pfPick('1:1');                                // another node: the grid of the missed one is no longer held
  await h.controller.settled();
  p = 0.5;                                                         // what the service answers now
  const before = h.posts('/api/lab/pushfold-node').length;
  await h.controller.pfReview(0);
  await h.controller.settled();
  assert.equal(h.posts('/api/lab/pushfold-node').length, before + 1, 'the node is asked again');
  assert.equal(h.state.pf.question.p, 0.5, 'and the question is the fresh answer, not what was held');
});

// ---- one solve of either kind at a time -----------------------------------------------------------------------------

const SPOT = { ok: true, spotId: 'spot1', spec: {}, context: {} };
const CFR_RUNNING = { ok: true, solve: { solveId: 'c'.repeat(24), state: 'running', revision: 1, iterations: 5 } };

test('a postflop solve started while the page holds a push/fold solve names it as the replacement', async () => {
  const h = harness({ script: { '/api/lab/pushfold-solve': RUNNING, '/api/lab/spot': SPOT, '/api/lab/solve': CFR_RUNNING } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.controller.settled();
  await h.controller.setMode('postflop');
  await h.controller.build({ seated: 6 });
  await h.controller.settled();
  assert.deepEqual(h.posts('/api/lab/solve').map((r) => r.body.replace), ['abc']);
});

test('a push/fold solve started while the page holds a postflop solve names it as the replacement', async () => {
  const h = harness({ script: { '/api/lab/pushfold-solve': RUNNING, '/api/lab/spot': SPOT, '/api/lab/solve': CFR_RUNNING } });
  await h.controller.build({ seated: 6 });
  await h.controller.settled();
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.controller.settled();
  assert.equal(h.posts('/api/lab/pushfold-solve')[0].body.replace, 'c'.repeat(24));
  // Once the push/fold solve is the one held, the next postflop start names it, not the replaced one.
  await h.controller.setMode('postflop');
  await h.controller.build({ seated: 6 });
  await h.controller.settled();
  assert.equal(h.posts('/api/lab/solve').at(-1).body.replace, 'abc');
});

// ---- found by the final review (c9) --------------------------------------------------------------------------------------

test('a review of a miss on the node that is on screen asks the service for the node again and grades from that answer', async () => {
  let frequency = 1;
  const h = harness({ script: {
    '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : DONE),
    '/api/lab/pushfold-node': (path, options) => ({ ok: true, grid: gridOf(options.body.key, [frequency, 0.5, 0.02]) }),
    '/api/lab/gate': { ok: true, locked: false },
  } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.tick();
  h.controller.pfAsk(); h.controller.pfAnswer('fold');
  assert.equal(h.state.pf.graded.verdict, 'wrong');
  const nodeReads = () => h.posts('/api/lab/pushfold-node').length;
  const before = nodeReads();
  for (let k = 0; k < 4; k += 1) { h.elapse(20_000); await h.controller.checkGate(); await h.controller.settled(); }   // the gate keeps saying open
  frequency = 0;     // what the service says now
  await h.controller.pfReview(0);
  await h.controller.settled();
  assert.equal(nodeReads(), before + 1, 'the node is asked again, not taken from the screen');
  assert.equal(h.state.pf.question.p, 0, 'the question is the new answer\'s');
});

test('a solve that failed in the service ends there: no more polling, the failure is shown, and a new solve can be started', async () => {
  let failing = false;
  const h = harness({ script: {
    '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : (failing ? { ok: false, code: 'LAB_FAILED' } : RUNNING)),
    '/api/lab/gate': { ok: true, locked: false },
  } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.tick();
  failing = true;
  await h.tick();
  assert.equal(h.state.pf.solve, null, 'the solve is over');
  assert.equal(h.state.pf.solveError, 'LAB_FAILED');
  assert.equal(h.timers.length, 0, 'nothing is polled any more');
  await h.controller.pfStart(form);
  await h.controller.settled();
  assert.equal(h.posts('/api/lab/pushfold-solve').at(-1).body.replace, undefined, 'the failed solve is not named as the replacement');
  assert.equal(h.state.pf.solve.id, 'abc');
});

test('a start refused because another solve is open offers to replace it by its id, also after a lock or a reload took the id from the page', async () => {
  let occupied = true;
  const h = harness({ script: {
    '/api/lab/pushfold-solve': (path, options) => {
      if (options.method !== 'POST') return RUNNING;
      return occupied && !options.body.replace ? { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: 'f'.repeat(24) } } : RUNNING;
    },
    '/api/lab/gate': { ok: true, locked: false },
  } });
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.controller.settled();
  assert.equal(h.state.pf.solveError ?? h.state.pf.error, 'LAB_OCCUPIED');
  assert.deepEqual(h.state.pf.occupied, { id: 'f'.repeat(24), input: form });
  assert.equal(h.posts('/api/lab/pushfold-solve')[0].body.replace, undefined, 'the first start did not name anyone');
  // the user's word for it: the same request again, naming that solve
  await h.controller.pfStart(form, h.state.pf.occupied.id);
  await h.controller.settled();
  assert.equal(h.posts('/api/lab/pushfold-solve').at(-1).body.replace, 'f'.repeat(24));
  assert.equal(h.state.pf.solve.id, 'abc');
  assert.equal(h.state.pf.occupied, null);
});

test('a solve that failed in the service is over for a node read and a stop too', async () => {
  for (const route of ['node', 'stop']) {
    const h = harness({ script: {
      '/api/lab/pushfold-solve': (path, options) => (options.method === 'POST' ? RUNNING : DONE),
      '/api/lab/pushfold-node': { ok: false, code: 'LAB_FAILED' },
      '/api/lab/pushfold-stop': { ok: false, code: 'LAB_FAILED' },
      '/api/lab/gate': { ok: true, locked: false },
    } });
    await h.controller.setMode('pushfold');
    await h.controller.pfStart(form);
    await h.tick();
    if (route === 'node') await h.controller.pfPick('1:1'); else await h.controller.pfStop();
    await h.controller.settled();
    assert.equal(h.state.pf.solve, null, route);
    assert.equal(h.state.pf.solveError, 'LAB_FAILED', route);
    await h.controller.pfStart(form);
    await h.controller.settled();
    assert.equal(h.posts('/api/lab/pushfold-solve').at(-1).body.replace, undefined, `${route}: the failed solve is not named`);
  }
});

test('a solve of one kind that replaced the other\'s takes the other\'s state and poll with it', async () => {
  const h = harness({ script: { '/api/lab/pushfold-solve': RUNNING, '/api/lab/spot': SPOT, '/api/lab/solve': CFR_RUNNING } });
  await h.controller.build({ seated: 6 });
  await h.controller.settled();
  assert.ok(h.state.solve);
  await h.controller.setMode('pushfold');
  await h.controller.pfStart(form);
  await h.controller.settled();
  assert.equal(h.state.solve, null, 'the postflop solve is gone from the page with its replacement');
  assert.equal(h.state.pf.solve.id, 'abc');
  await h.controller.setMode('postflop');
  await h.controller.build({ seated: 6 });
  await h.controller.settled();
  assert.equal(h.state.pf.solve, null, 'the push/fold solve is gone from the page with its replacement');
  assert.ok(h.state.solve);
});
