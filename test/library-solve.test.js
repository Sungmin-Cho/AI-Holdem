// One library item asked of a solver child (#577): one start, the end of the solve, every decision of the flop, and nothing taken
// that is not of that solve. A child that says what it likes (`scripted`), and the child's own job in this process (flopWorkers).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { SOLVE_LIMITS, solveItem, systemClock } from '../tools/library-solve.js';
import { icmModel } from '../training/solver/icm-table.js';
import { admitFlop } from '../training/solver/flop-limits.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { decodeItem, encodeItem, flopLines, makeItem } from '../training/solver/library/item.js';
import { flopWorkers } from './helpers/lab-flop-worker.mjs';
import { madeUpAnswers, presetItem } from './helpers/library-item.mjs';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const ITEM = presetItem({ tree: 'light', depth: 20 });
const PRIZES = { stacks: Array(6).fill(5), payouts: [5000, 3000, 2000] };
const TOURNAMENT = presetItem({ icm: PRIZES });
const ADMITTED = { fits: true, workers: 5, maxBytes: 1e9, decisions: 1234, hands: [400, 500] };
const turn = () => new Promise((resolve) => { setImmediate(resolve); });
const turns = async (count) => { for (let k = 0; k < count; k += 1) await turn(); };

/** A clock that moves when it is told to. */
function handClock() {
  let at = 0;
  const waiting = new Set();
  return { now: () => at, waiting,
    after(ms, run) { const entry = { due: at + ms, run }; waiting.add(entry); return () => waiting.delete(entry); },
    pass(ms) { at += ms; for (const entry of [...waiting].sort((a, b) => a.due - b.due)) if (entry.due <= at && waiting.delete(entry)) entry.run(); } };
}
const endOf = (item, change = {}) => {
  const { utility } = item.spec.spot;
  const model = utility === undefined ? null : icmModel(item.spec.spot);
  return { iteration: 120, revision: 120, target: 1000, running: false, stopped: 'goal', exploitabilityBb: 0.01, exploitabilityShare: 0.0028, measuredAt: 120, converged: true, elapsedMs: 5, decisions: ADMITTED.decisions, hands: [...ADMITTED.hands],
    ...(model ? { icm: { potValues: [0, 1].map((p) => model.potValue(p, [0, 0])), gains: [0, 0], gainShares: [0, 0] } } : { engine: 'wasm' }), ...change };
};
/**
 * A worker that answers as a child whose solve ended as `end` says. `on(message, reply, worker)` may answer in its place (true: it did).
 */
function scripted(item, { end = endOf(item), on = () => false, answers = madeUpAnswers(item) } = {}) {
  const lines = flopLines(item.spec.spot);
  const worker = Object.assign(new EventEmitter(), { posted: [], terminated: 0 });
  worker.say = (message) => worker.emit('message', structuredClone(message));
  worker.postMessage = (message) => {
    worker.posted.push(structuredClone(message));
    setImmediate(() => {
      const reply = (result) => worker.say({ id: message.id, ok: true, result, notices: 0 });
      if (on(message, reply, worker)) return;
      if (message.type === 'start') {
        reply({ bytes: 1, status: { ...end, iteration: 0, revision: 0, running: true, stopped: null, exploitabilityBb: null, exploitabilityShare: null, measuredAt: null } });
        worker.say({ event: 'heard', notices: 0 });
        worker.say({ event: 'progress', status: { ...end, running: true, stopped: null }, notices: 0 });
        worker.say({ event: 'done', status: end, notices: 0 });
      } else reply({ ...answers[lines.findIndex(({ path }) => path.join() === message.path.join())], status: end });
    });
  };
  worker.terminate = async () => { worker.terminated += 1; };
  return worker;
}
const solve = (worker, item = ITEM, options = {}) => solveItem(worker, { spec: item.spec, admitted: ADMITTED, signal: new AbortController().signal, clock: handClock(), ...options });

test('one start of the very spot its address was made from, then every decision once, at the revision the solve ended at', async () => {
  for (const item of [ITEM, TOURNAMENT]) {
    const worker = scripted(item);
    const solving = solve(worker, item);
    assert.equal(worker.posted.length, 1, 'sent as it is called');
    const result = await solving;
    const { id, ...start } = worker.posted[0];
    assert.deepEqual(start, { type: 'start', spec: item.spec.spot, target: 1000, goal: 0.003, deadlineMs: 30 * 60_000, workers: 5, active: 5, maxBytes: 1e9 });
    assert.deepEqual(worker.posted.slice(1).map(({ id: _, ...rest }) => rest), flopLines(item.spec.spot).map(({ path }) => ({ type: 'node', path, extra: true, revision: 120 })));
    assert.equal(new Set(worker.posted.map((message) => message.id)).size, worker.posted.length);
    assert.deepEqual(result, { content: makeItem(item.spec, { iterations: 120, gapShare: 0.0028 }, madeUpAnswers(item)) });
    assert.equal(worker.terminated, 0, 'whoever made the child ends it');
  }
});

test('a solve that ran to the last iteration there may be is an item too', async () => {
  const end = endOf(ITEM, { iteration: 1000, revision: 1000, measuredAt: 1000, stopped: 'target', exploitabilityShare: 0.0071, converged: false });
  const { content } = await solve(scripted(ITEM, { end }));
  assert.deepEqual(content.end, { iterations: 1000, gapShare: 7100 });
});

test('a solve that ended just at the goal is one', async () => {
  const { content } = await solve(scripted(ITEM, { end: endOf(ITEM, { exploitabilityShare: 0.003 }) }));
  assert.deepEqual(content.end, { iterations: 120, gapShare: 3000 });
});

test('an end that is not one of a finished solve is no item', async () => {
  const ends = {
    deadline: { stopped: 'deadline' }, stopped: { stopped: 'stopped' }, failed: { stopped: 'failed' }, running: { running: true }, ...Object.fromEntries(['stopped', 'deadline', 'failed', 'goal', null, undefined].map((stopped) => [`${stopped} at the last iteration`, { stopped, iteration: 1000, revision: 1000, measuredAt: 1000, exploitabilityShare: 0.0071 }])),
    'no word on whether it runs': { running: undefined }, 'a larger target': { target: 2000 }, 'a smaller target': { target: 500 }, 'a revision before': { revision: 100 }, 'a revision after': { revision: 140 }, 'measured before': { measuredAt: 100 }, 'measured after': { measuredAt: 140 }, 'never measured': { measuredAt: null, exploitabilityShare: null },
    'the goal said, not reached': { exploitabilityShare: 0.0031 }, 'the goal, as rounded': { exploitabilityShare: 0.0030000001 }, 'past the last iteration': { stopped: 'target', iteration: 1020, revision: 1020, measuredAt: 1020, exploitabilityShare: 0.0071 }, 'the last iteration said at the first': { stopped: 'target', iteration: 20, revision: 20, measuredAt: 20, exploitabilityShare: 0.5 },
    'a gap that is none': { exploitabilityShare: NaN }, 'a larger tree': { decisions: 1235 }, 'a smaller tree': { decisions: 1233 }, 'more hands': { hands: [400, 501] }, 'fewer hands': { hands: [400, 499] }, 'one player': { hands: [400] }, 'prizes, of a spot in chips': { icm: { potValues: [1, 1] } }, 'an iteration no measurement falls on': { iteration: 130, revision: 130, measuredAt: 130 },
  };
  for (const [name, change] of Object.entries(ends)) {
    const worker = scripted(ITEM, { end: endOf(ITEM, change) });
    const result = await solve(worker);
    if (name === 'an iteration no measurement falls on') assert.deepEqual(Object.keys(result), ['failed'], name);
    else assert.deepEqual([result, worker.posted.length], [{ failed: 'LIBRARY_NOT_ENDED' }, 1], `${name}: nothing is asked of it`);
  }
  const { icm } = endOf(TOURNAMENT);
  for (const [name, change] of Object.entries({ 'chips, of a tournament spot': { icm: undefined }, 'a larger pot value': { icm: { ...icm, potValues: [icm.potValues[0], icm.potValues[1] + 1e-9] } }, 'a smaller pot value': { icm: { ...icm, potValues: [icm.potValues[0] - 1e-9, icm.potValues[1]] } }, 'one pot value': { icm: { ...icm, potValues: [icm.potValues[0]] } } })) {
    assert.deepEqual(await solve(scripted(TOURNAMENT, { end: endOf(TOURNAMENT, change) }), TOURNAMENT), { failed: 'LIBRARY_NOT_ENDED' }, name);
  }
});

test('an answer of another state of the solve, of another decision, or none is no item', async () => {
  const last = flopLines(ITEM.spec.spot).at(-1).path.join();
  const answers = madeUpAnswers(ITEM);
  const lines = flopLines(ITEM.spec.spot);
  const instead = (path, change) => ({ on: (message, reply) => { if (message.type !== 'node' || message.path.join() !== path) return false; reply(change({ ...structuredClone(answers[lines.findIndex((line) => line.path.join() === path)]), status: endOf(ITEM) })); return true; } });
  const status = (change) => (result) => ({ ...result, status: endOf(ITEM, change) });
  const cases = {
    'ended otherwise': status({ stopped: 'deadline' }), 'another target': status({ target: 500 }), 'gone on': status({ iteration: 140, revision: 140, measuredAt: 140 }), 'another iteration': status({ iteration: 140 }), 'another revision': status({ revision: 140 }), 'measured otherwise': status({ measuredAt: 100 }), 'another gap': status({ exploitabilityShare: 0.0027 }), running: status({ running: true }),
    'no status': ({ node, extra }) => ({ node, extra }), 'no node': (result) => ({ ...result, node: null }), 'no values': ({ node, status: at }) => ({ node, status: at }), nothing: () => null,
    'another decision': (result) => ({ ...answers[lines.findIndex(({ path }) => path.join() === '1,2')], status: result.status }),
  };
  for (const [name, change] of Object.entries(cases)) assert.deepEqual(await solve(scripted(ITEM, instead(last, change))), { failed: 'LIBRARY_ANSWER_INVALID' }, name);
  assert.ok((await solve(scripted(ITEM, instead(last, (result) => result)))).content, 'as it is, it is one');
});

test('a refusal, a failure, a death or a trouble of the child ends it at once', async () => {
  const refuse = (type) => ({ on: (message, _, worker) => { if (message.type !== type) return false; worker.say({ id: message.id, ok: false, code: 'SOLVER_TOO_LARGE', notices: 0 }); return true; } });
  assert.deepEqual(await solve(scripted(ITEM, refuse('start'))), { failed: 'SOLVER_TOO_LARGE' });
  assert.deepEqual(await solve(scripted(ITEM, refuse('node'))), { failed: 'SOLVER_TOO_LARGE' });
  for (const type of ['start', 'node']) for (const [failed, ...event] of [['SOLVER_INTERNAL', 'message', { event: 'failed', code: 'SOLVER_INTERNAL', status: {}, notices: 0 }], ['LIBRARY_CHILD_LOST', 'error', Object.assign(new Error('gone'), { code: 'LAB_CHILD_ENDED' })], ['LIBRARY_CHILD_LOST', 'exit', 1]]) {
    const worker = scripted(ITEM, { on: (message, _, at) => { if (message.type !== type) return false; at.emit(...event); return true; } });
    assert.deepEqual(await solve(worker), { failed }, `${type} ${event[0]}`);
    assert.doesNotThrow(() => worker.emit('error', new Error('and once more')), 'a trouble said later has a listener');
  }
  const unposted = scripted(ITEM);
  unposted.postMessage = () => { throw new Error('the port is closed'); };
  assert.deepEqual(await solve(unposted), { failed: 'LIBRARY_SOLVE_FAILED' });
});

test('what a child says besides is not taken for an answer, nor for the end of the solve', async () => {
  const lines = flopLines(ITEM.spec.spot);
  const answers = madeUpAnswers(ITEM);
  const besides = (at, id) => { at.say({ event: 'heard', notices: 0 }); at.say({ event: 'progress', status: endOf(ITEM, { running: true, stopped: null }), notices: 0 }); at.say({ id: id - 1, ok: true, result: null, notices: 0 }); at.say({ id: id + 1, ok: false, code: 'SOLVER_INTERNAL', notices: 0 }); };
  const worker = scripted(ITEM, { on: (message, reply, at) => {
    besides(at, message.id);
    if (message.type === 'node') { reply({ ...answers[lines.findIndex(({ path }) => path.join() === message.path.join())], status: endOf(ITEM) }); return true; }
    reply({ bytes: 1, status: endOf(ITEM, { running: true }) });
    besides(at, message.id);
    setImmediate(() => { besides(at, message.id); at.say({ event: 'done', status: endOf(ITEM), notices: 0 }); });
    return true;
  } });
  assert.deepEqual(await solve(worker), { content: makeItem(ITEM.spec, { iterations: 120, gapShare: 0.0028 }, answers) });
});

test('once it is over nothing listens to the child or the signal any more, but for a trouble told late', async () => {
  const gives = { item: {}, refusal: { on: (message, _, worker) => { worker.say({ id: message.id, ok: false, code: 'SOLVER_TOO_LARGE', notices: 0 }); return true; } }, death: { on: (message, _, worker) => { worker.emit('exit', 1); return true; } } };
  for (const [name, options] of Object.entries(gives)) {
    const worker = scripted(ITEM, options);
    const { signal } = new AbortController();
    const solving = solve(worker, ITEM, { signal });
    const listening = () => [...['message', 'exit', 'error'].map((event) => worker.listenerCount(event)), getEventListeners(signal, 'abort').length];
    assert.deepEqual(listening(), [1, 1, 1, 1], name);
    await solving;
    assert.deepEqual(listening(), [0, 0, 1, 0], name);
  }
});

test('a child that says nothing is given up: ten minutes for an answer, the deadline and five for the solve', async () => {
  const { deadlineMs, graceMs, replyMs } = SOLVE_LIMITS;
  assert.deepEqual([deadlineMs, graceMs, replyMs], [30 * 60_000, 5 * 60_000, 10 * 60_000]);
  const silentAt = (which) => { let nodes = 0; return { on: (message, reply) => {
    if (message.type === 'node') { nodes += 1; return which === 'last' && nodes === flopLines(ITEM.spec.spot).length; }
    if (which === 'start') return true;
    if (which === 'solve') { reply({ bytes: 1, status: endOf(ITEM, { running: true }) }); return true; }
    return false;
  } }; };
  for (const [which, ms] of [['start', replyMs], ['solve', deadlineMs + graceMs], ['last', replyMs]]) {
    const clock = handClock();
    let result = null;
    void solve(scripted(ITEM, silentAt(which)), ITEM, { clock }).then((said) => { result = said; });
    await turns(60);
    clock.pass(ms - 1);
    await turns(3);
    assert.equal(result, null, `${which}: not yet`);
    clock.pass(1);
    await turns(3);
    assert.deepEqual(result, { failed: 'LIBRARY_CHILD_SILENT' }, which);
    assert.equal(clock.waiting.size, 0);
  }
});

test('one that was ended on purpose has not failed, and is over at once, though the child never says so', async () => {
  for (const when of ['start', 'solve', 'node']) {
    const controller = new AbortController();
    const clock = handClock();
    const worker = scripted(ITEM, { on: (message, reply) => {
      if (when === 'solve' && message.type === 'start') { reply({ bytes: 1, status: endOf(ITEM, { running: true }) }); return true; }
      return message.type === when;
    } });
    let result = null;
    void solve(worker, ITEM, { signal: controller.signal, clock }).then((said) => { result = said; });
    await turns(30);
    assert.equal(result, null, when);
    controller.abort();
    await Promise.resolve(); await turn();
    assert.deepEqual(result, { ended: true }, when);
    assert.equal(clock.waiting.size, 0, 'nothing is waited for any more');
    worker.emit('error', new Error('killed'));
    worker.emit('exit', 1);
    assert.deepEqual(result, { ended: true });
  }
});

test('ended between an answer and what is made of it: nothing more is asked, nor waited for', async () => {
  for (const type of ['start', 'node']) {
    const controller = new AbortController();
    const clock = handClock();
    const answers = madeUpAnswers(ITEM);
    let posted = null;
    const worker = scripted(ITEM, { on: (message, reply, at) => {
      if (message.type !== type) return false;
      reply(type === 'start' ? { bytes: 1, status: endOf(ITEM, { running: true }) } : { ...answers[0], status: endOf(ITEM) });
      if (type === 'start') at.say({ event: 'done', status: endOf(ITEM), notices: 0 });
      controller.abort();
      posted = at.posted.length;
      return true;
    } });
    assert.deepEqual(await solve(worker, ITEM, { signal: controller.signal, clock }), { ended: true }, type);
    await turns(10);
    assert.equal(worker.posted.length, posted, type);
    assert.equal(clock.waiting.size, 0, type);
  }
});

test('the clock of a service: what is asked for runs once, when it was asked for, unless it was taken back', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ran = [];
  systemClock.after(2000, () => ran.push('two'));
  systemClock.after(600_000, () => ran.push('ten minutes'));
  systemClock.after(1000, () => ran.push('taken back'))();
  t.mock.timers.tick(1999);
  assert.deepEqual(ran, []);
  t.mock.timers.tick(1);
  assert.deepEqual(ran, ['two']);
  t.mock.timers.tick(597_999);
  assert.deepEqual(ran, ['two']);
  t.mock.timers.tick(1);
  assert.deepEqual(ran, ['two', 'ten minutes']);
  const [before, said, after] = [performance.now(), systemClock.now(), performance.now()];
  assert.ok(before <= said && said <= after, 'milliseconds');
});

test('the clock of a service keeps no process going', () => {
  const kept = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
  const before = kept();
  const back = systemClock.after(60_000, () => {});
  assert.equal(kept(), before);
  back();
});

// ---- the child's own job ------------------------------------------------------------------------------------------

const admitted = (item, { threads = 1, limit = 4 * 1024 ** 3 } = {}) => {
  const spot = prepareKernelSpot(item.spec.spot, { maxBytes: Infinity });
  const said = admitFlop(spot, { threads, limit });
  return { fits: said.fits, workers: said.threads, maxBytes: limit, decisions: spot.layout.decisionInstances, hands: spot.hands.map((hand) => hand.c1.length) };
};
async function byJob(item, options = {}) {
  const { createWorker } = flopWorkers();
  const worker = createWorker();
  const result = await solveItem(worker, { spec: item.spec, admitted: { ...admitted(item, options), ...options.admitted }, signal: options.signal ?? new AbortController().signal, ...(options.limits ? { limits: options.limits } : {}) });
  const { engine = null } = worker.said.findLast(({ status, result: answer }) => status ?? answer?.status)?.result?.status ?? {};
  const threads = worker.fakes.created.length;
  await worker.terminate();
  return { ...result, engine, threads };
}

test('a spot solved by the child\'s own job is an item, and the decisions are those of the spot that was solved', async () => {
  const item = presetItem({ potType: '3bp', tree: 'light', depth: 20 });
  const { content, engine, threads } = await byJob(item);
  assert.deepEqual([engine, threads], ['wasm', 1]);
  assert.equal(content.nodes.length, flopLines(item.spec.spot).length);
  assert.ok(content.end.gapShare <= 3000 && content.end.iterations % 20 === 0);
  assert.deepEqual(decodeItem(encodeItem(content), item.hash), content);
  // On as many threads as were admitted, and the same whatever their number.
  const two = await byJob(item, { threads: 2 });
  assert.equal(two.threads, 2);
  assert.deepEqual(two.content, content);
  // The job of another spot of the same shape: what tells them apart is that a child is asked for one spot only. Its counts do
  // where they differ.
  const other = presetItem({ potType: '3bp', tree: 'light', depth: 20, board: ['Kc', 'Kd', '4h'] });
  assert.deepEqual(Object.keys(await byJob(other, { admitted: admitted(item) })).filter((key) => key === 'failed'), ['failed']);
});

test('a solve past its deadline is no item', async () => {
  const item = presetItem({ potType: '3bp', tree: 'light', depth: 20 });
  const { failed } = await byJob(item, { limits: { ...SOLVE_LIMITS, deadlineMs: 0 } });
  assert.equal(failed, 'LIBRARY_NOT_ENDED');
});
