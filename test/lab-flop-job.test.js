// The solver child's job (tools/lab-solver-job.js) on a flop spot (#445): its answers come from the kernel's workers, so
// they come later than their questions. What waits meanwhile, what a lost worker ends, and what an answer is made of.
// The workers here are stand-ins that run the real handler in this thread (test/helpers/fake-solver-worker.mjs).
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createLabJob, createLabSolve, FLOP_LAZY_NODES } from '../tools/lab-solver-job.js';
import { FLOP_HOT, flopBytes } from '../training/solver/flop-limits.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { createSolution } from '../training/solver/solution.js';
import { normalizeSpec } from '../training/solver/spot.js';
import { cardStr } from '../shared/poker-eval.js';
import { fakeWorkers } from './helpers/fake-solver-worker.mjs';
import { referenceFor, spec as spotOf } from './helpers/solver-kernel-fixtures.mjs';

const SPEC = normalizeSpec(spotOf({ street: 'flop', board: ['Ks', '9d', '4c'], pot: 5.5, stack: 2.5,
  ranges: [{ AA: 1, KQs: 0.5, T9s: 1, '87s': 0.75 }, { QQ: 1, AKo: 0.3, 'JTs': 1, 99: 0.5 }], tree: { bet: [0.5], raise: [], maxRaises: 0 } }));
const turns = async (count = 40) => { for (let k = 0; k < count; k += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const kernels = new Set();
afterEach(async () => { for (const kernel of kernels) { kernels.delete(kernel); await kernel.close(); } });

/**
 * A job in this thread. `log` is everything it said, in order: an answer as [id, 'ok' or its code], an event as its name.
 * `pauses` (when asked for) holds the job at each pause until released.
 */
function drive({ held = false, fakes = fakeWorkers(), solveOptions = {}, wrap = (made) => made } = {}) {
  const log = [];
  const said = [];
  const waiting = [];
  const pauses = [];
  let solve = null;
  const job = createLabJob({ now: () => 0,
    pause: () => new Promise((resolve) => { if (held) pauses.push(resolve); else setImmediate(resolve); }),
    makeSolve: async (given, options) => { solve = wrap(await createLabSolve(given, { ...options, createWorker: fakes.createWorker, ...solveOptions })); kernels.add(solve.kernel); return solve; },
    post: (message) => {
      said.push(structuredClone(message));
      log.push(message.event ?? [message.id, message.ok ? 'ok' : message.code]);
      for (const wake of waiting.splice(0)) wake();
    } });
  let next = 0;
  const until = async (found) => { for (;;) { const at = said.find(found); if (at) return at; await new Promise((resolve) => { waiting.push(resolve); }); } };
  const lab = {
    log, said, fakes, pauses,
    get solve() { return solve; },
    tell: (message) => job.handle(message),
    /** Asks and does not wait; the answer is a promise. */
    ask(type, body = {}) { const id = (next += 1); job.handle({ id, type, ...body }); return until((message) => message.id === id); },
    /** The next `done` or `failed` after what was said so far (`heard` and `progress` end nothing). */
    async ends(from = said.length) { return until((message) => said.indexOf(message) >= from && (message.event === 'done' || message.event === 'failed')); },
    async release() { while (pauses.length === 0) await turns(1); pauses.shift()(); },
  };
  return lab;
}
async function solvedTo(target, { workers = 2, ...options } = {}) {
  const lab = drive(options);
  const ended = lab.ends(0);
  const started = await lab.ask('start', { spec: SPEC, target, goal: 0, deadlineMs: 1e9, workers, active: workers });
  assert.equal(started.ok, true, started.code);
  const done = await ended;
  assert.equal(done.event, 'done');
  return { lab, started, done };
}

/** The same spot iterated by cfr.js on the whole tree: what an answer must say. */
function reference(iterations) {
  const kernelSpot = prepareKernelSpot(SPEC);
  const { tree, solver } = referenceFor(kernelSpot, SPEC);
  for (let k = 0; k < iterations; k += 1) solver.iterate();
  const solution = createSolution({ spec: SPEC, tree, solver, hands: kernelSpot.hands });
  const paths = [];
  (function walk(node, path, deals) {
    paths.push(path);
    if (node.type === 'decision') node.children.forEach((child, action) => walk(child, [...path, action], deals));
    // (a card near each end of the deck and one between: below a deal the tree repeats)
    else if (node.type === 'chance') for (const k of deals === 0 ? [0, 20, node.cards.length - 1] : [3, node.cards.length - 2]) walk(node.children[k], [...path, cardStr(node.cards[k])], deals + 1);
  })(tree.root, [], 0);
  return { tree, paths, node: (path, options = {}) => solution.node(path, { side: null, hand: null, detail: null, ...options }) };
}

test('a flop solve answers as cfr.js on the whole tree does, on any number of workers, and again after it went on', async () => {
  const at = { 7: reference(7), 12: reference(12) };
  for (const workers of [1, 2, 3]) {
    const { lab, started, done } = await solvedTo(7, { workers });
    assert.equal(started.result.status.decisions, at[7].tree.decisions.length, 'every decision of the tree, none of which was made');
    assert.equal(done.status.decisions, at[7].tree.decisions.length);
    assert.ok(done.status.exploitabilityBb > 0);
    const compare = async (iterations) => {
      const { paths, node } = at[iterations];
      let decisions = 0;
      for (let k = 0; k < paths.length; k += 1) {
        const path = paths[k];
        const expected = node(path);
        if (expected.kind === 'decision') decisions += 1;
        // Every node of the flop, and one in five below it.
        if (path.some((step) => typeof step === 'string') && k % 5) continue;
        const answer = await lab.ask('node', { path, revision: iterations });
        assert.equal(answer.ok, true, `${JSON.stringify(path)}: ${answer.code}`);
        assert.equal(JSON.stringify(answer.result.node), JSON.stringify(expected), JSON.stringify(path));
      }
      assert.ok(decisions > 20);
      const detail = await lab.ask('node', { path: [], detail: 'AA' });
      assert.equal(JSON.stringify(detail.result.node), JSON.stringify(node([], { detail: 'AA' })));
    };
    await compare(7);
    const again = lab.ends();
    assert.equal((await lab.ask('more', { target: 12, deadlineMs: 1e9 })).ok, true);
    assert.equal((await again).status.iteration, 12);
    await compare(12);
  }
});

test('what comes while an answer is being made waits its turn: every answer in the order it was asked for', async () => {
  const { lab } = await solvedTo(4);
  lab.log.length = 0;
  const ended = lab.ends();
  const asked = [lab.ask('node', { path: [] }), lab.ask('node', { path: [0] }), lab.ask('status'), lab.ask('more', { target: 9, deadlineMs: 1e9 }), lab.ask('node', { path: [1] }), lab.ask('stop'), lab.ask('status')];
  assert.deepEqual(lab.log, [], 'nothing is answered at once: the first question is the workers\'');
  const [root, second, status, more, refused, stop, last] = await Promise.all(asked);
  assert.deepEqual([root.ok, second.ok, status.ok, more.ok, refused.code, stop.ok, last.ok], [true, true, true, true, 'LAB_NOT_READY', true, true]);
  assert.deepEqual([root.result.status.revision, second.result.status.running, status.result.status.running, more.result.status.running, stop.result.status.running], [4, false, false, true, true]);
  await ended;
  const ids = lab.log.filter(Array.isArray).map(([id]) => id);
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b), JSON.stringify(lab.log));
  // Asked again, the root is what was kept: answered then and there.
  const { revision } = (await lab.ask('status')).result.status;
  await lab.ask('node', { path: [], revision });
  lab.log.length = 0;
  void lab.ask('node', { path: [], revision });
  assert.equal(lab.log.length, 1);
});

test('a question refused on the way lets the next one through, and leaves nothing kept', async () => {
  const { lab } = await solvedTo(4);
  const asked = [lab.ask('node', { path: [9] }), lab.ask('node', { path: [0] }), lab.ask('node', { path: [9] }), lab.ask('node', { path: [], revision: 3 })];
  const answers = await Promise.all(asked);
  assert.deepEqual(answers.map(({ ok, code }) => (ok ? 'ok' : code)), ['SOLVER_PATH_INVALID', 'ok', 'SOLVER_PATH_INVALID', 'LAB_STALE']);
  // Whether an answer is there at once tells a kept one from one the workers make.
  const atOnce = async (path) => { lab.log.length = 0; const answer = lab.ask('node', { path }); const kept = lab.log.length === 1; return [kept, (await answer).code ?? 'ok']; };
  const { node } = reference(4);
  // What was answered is kept; what was refused is asked of the tree again, and refused again; the root, refused as of another
  // revision, is made now, and is the root as it stands.
  assert.deepEqual([await atOnce([0]), await atOnce([9]), await atOnce([9]), await atOnce([]), await atOnce([])], [[true, 'ok'], [false, 'SOLVER_PATH_INVALID'], [false, 'SOLVER_PATH_INVALID'], [false, 'ok'], [true, 'ok']]);
  assert.equal(JSON.stringify((await lab.ask('node', { path: [] })).result.node), JSON.stringify(node([])));
});

test('a notice of the threads is said to be heard at once, during an iteration and during an answer, and counts from the next traversal on', async () => {
  const active = [];
  const { lab } = await solvedTo(3, { wrap: (made) => { const { setActive } = made.kernel; made.kernel.setActive = (count) => { active.push(count); setActive(count); }; return made; } });
  const heard = () => lab.said.filter((message) => message.event === 'heard').map((message) => message.notices);
  assert.deepEqual(heard(), [], 'nothing was told');
  const node = lab.ask('node', { path: [0] });
  lab.tell({ type: 'threads', active: 1 });
  assert.deepEqual([heard(), active], [[1], [1]], 'while the question is being answered');
  assert.equal((await node).ok, true);
  const ended = lab.ends();
  void lab.ask('more', { target: 6, deadlineMs: 1e9 });
  await turns(3);
  lab.tell({ type: 'threads', active: 2 });
  lab.tell({ type: 'threads', active: 1 });
  assert.deepEqual([heard(), active], [[1, 2, 3], [1, 2, 1]], 'while it iterates, each one');
  assert.equal((await ended).event, 'done', 'being heard ends nothing');
});

test('a worker lost while the solve stands still ends it at once: nothing is answered any more, what was kept neither', async () => {
  for (const how of ['exit', 'error']) {
    const { lab } = await solvedTo(3);
    const kept = await lab.ask('node', { path: [] });
    assert.equal(kept.ok, true);
    const ended = lab.ends();
    if (how === 'exit') lab.fakes.created[1].exit(1); else lab.fakes.created[1].emit('error', new Error('injected'));
    const failed = await ended;
    assert.deepEqual([failed.event, failed.code, failed.status.stopped, failed.status.iteration, failed.status.revision], ['failed', 'SOLVER_INTERNAL', 'failed', 3, 3], how);
    assert.equal(failed.status.decisions, reference(0).tree.decisions.length);
    for (const [type, body] of [['node', { path: [] }], ['node', { path: [0] }], ['more', { target: 9, deadlineMs: 1e9 }]]) assert.equal((await lab.ask(type, body)).code, 'LAB_FAILED', `${how}: ${type}`);
    assert.equal((await lab.ask('status')).result.status.stopped, 'failed');
    // Nobody is told of threads any more, and nothing breaks on it.
    lab.tell({ type: 'threads', active: 1 });
    await turns();
    assert.equal(lab.log.filter((entry) => entry === 'failed').length, 1, `${how}: told once`);
    assert.ok(lab.fakes.created.every((worker) => worker.exited));
  }
});

test('a worker lost while a question is being answered fails that question and those behind it', async () => {
  const { lab } = await solvedTo(3);
  lab.log.length = 0;
  // The second question is lost with the worker that was to answer it.
  const first = lab.ask('node', { path: [] });
  const second = lab.ask('node', { path: [0] });
  const third = lab.ask('node', { path: [] });
  const status = lab.ask('status');
  assert.equal((await first).ok, true);
  lab.fakes.created[0].exit(1);
  assert.deepEqual([(await second).code, (await third).code, (await status).result.status.stopped], ['LAB_FAILED', 'LAB_FAILED', 'failed']);
  assert.deepEqual(lab.log.map((entry) => (Array.isArray(entry) ? entry[1] : entry)), ['ok', 'failed', 'LAB_FAILED', 'LAB_FAILED', 'ok'], 'the failure is said before the answers it fails');
});

test('a worker lost with a question it was asked and has not answered: that question fails, as do those behind it', async () => {
  let silent = false;
  const { lab } = await solvedTo(3, { fakes: fakeWorkers({ tamper: ({ message }) => (silent ? null : message) }) });
  assert.equal((await lab.ask('node', { path: [] })).ok, true);
  lab.log.length = 0;
  const heard = () => lab.fakes.created.map((worker) => worker.received.length);
  const before = heard();
  silent = true;
  const asked = [lab.ask('node', { path: [0] }), lab.ask('node', { path: [] }), lab.ask('status')];
  await turns();
  const at = heard().findIndex((count, k) => count > before[k]);
  assert.ok(at >= 0, 'the question is with a worker');
  assert.deepEqual(lab.log, [], 'and not answered');
  lab.fakes.created[at].exit(1);
  const [second, third, status] = await Promise.all(asked);
  assert.deepEqual([second.code, third.code, status.result.status.stopped], ['LAB_FAILED', 'LAB_FAILED', 'failed']);
  assert.deepEqual(lab.log.map((entry) => (Array.isArray(entry) ? entry[1] : entry)), ['failed', 'LAB_FAILED', 'LAB_FAILED', 'ok']);
});

test('a solve told to go on and stopped before its first new iteration stands where it stood, and answers as it did', async () => {
  const { lab } = await solvedTo(3);
  const before = await lab.ask('node', { path: [0] });
  const ended = lab.ends();
  const [more, stop] = await Promise.all([lab.ask('more', { target: 9, deadlineMs: 1e9 }), lab.ask('stop')]);
  assert.deepEqual([more.result.status.running, stop.result.status.running], [true, true]);
  const { event, status } = await ended;
  assert.deepEqual([event, status.stopped, status.iteration, status.revision, status.target, status.measuredAt], ['done', 'stopped', 3, 3, 9, 3]);
  const after = await lab.ask('node', { path: [0], revision: 3 });
  assert.equal(JSON.stringify(after.result.node), JSON.stringify(before.result.node));
});

test('a flop solve that runs, told to stop and then to go further, goes on: the later request takes the place of the stop (a turn or river solve stops, as in main)', async () => {
  // (A job whose answers do not come from the kernel's workers is the turn's and the river's: `live` is what tells them apart.)
  const heard = {};
  for (const done of [0, 2]) for (const live of [true, false]) {
    const lab = drive({ held: true, wrap: (made) => Object.assign(made, { live }) });
    let over = null;
    void lab.ends(0).then((message) => { over = message; });
    assert.equal((await lab.ask('start', { spec: SPEC, target: 3, goal: 0, deadlineMs: 1e9, workers: 2, active: 2 })).ok, true);
    // At a pause, before any iteration or after two: a stop, then a request to go further.
    for (let k = 0; k < done; k += 1) await lab.release();
    while (lab.pauses.length === 0) await turns(1);
    const asked = [lab.ask('stop'), lab.ask('more', { target: 5, deadlineMs: 1e9 })];
    assert.deepEqual((await Promise.all(asked)).map((answer) => [answer.ok, answer.result.status.target]), [[true, 3], [true, 5]]);
    while (!over) { if (lab.pauses.length) lab.pauses.shift()(); await turns(1); }
    heard[`${done}, ${live}`] = [over.event, over.status.stopped, over.status.iteration];
  }
  assert.deepEqual(heard, { '0, true': ['done', 'target', 5], '0, false': ['done', 'stopped', 0], '2, true': ['done', 'target', 5], '2, false': ['done', 'stopped', 2] });
});

test('a solve stopped before its next iteration, its worker lost meanwhile, failed: no "done", and nothing kept is answered', async () => {
  const { lab } = await solvedTo(3);
  assert.equal((await lab.ask('node', { path: [] })).ok, true);
  const from = lab.said.length;
  const ended = lab.ends(from);
  const more = lab.ask('more', { target: 9, deadlineMs: 1e9 });
  const stop = lab.ask('stop');
  lab.fakes.created[1].exit(1);
  assert.deepEqual([(await more).ok, (await stop).ok], [true, true]);
  assert.equal((await ended).event, 'failed');
  assert.equal((await lab.ask('node', { path: [] })).code, 'LAB_FAILED');
  await turns();
  assert.deepEqual(lab.said.slice(from).filter((message) => message.event).map((message) => message.event), ['failed']);
});

test('while it runs, a solve whose worker was lost at a pause answers nothing kept, and fails once', async () => {
  const lab = drive({ held: true });
  const ended = lab.ends(0);
  assert.equal((await lab.ask('start', { spec: SPEC, target: 9, goal: 0, deadlineMs: 1e9, workers: 2, active: 2 })).ok, true);
  // At its very first pause: nothing ran.
  while (lab.pauses.length === 0) await turns(1);
  lab.fakes.created[1].exit(1);
  await turns();
  assert.equal((await lab.ask('node', { path: [] })).code, 'LAB_FAILED');
  assert.equal((await lab.ask('stop')).ok, true);
  await lab.release();
  const failed = await ended;
  assert.deepEqual([failed.event, failed.status.iteration], ['failed', 0]);
  await turns();
  assert.deepEqual(lab.log.filter((entry) => !Array.isArray(entry)), ['failed']);
});

test('the tree a flop solve has read is let go of when it grew past its limit, and the next answers are the same', async () => {
  const LIMIT = 250;
  const at = reference(5);
  const { lab } = await solvedTo(5, { solveOptions: { lazyNodes: LIMIT } });
  const deep = at.paths.filter((path) => path.filter((step) => typeof step === 'string').length === 2);
  assert.ok(deep.length > 40);
  // Each a path that was not read before: some on the tree of the question before, some on one started afresh.
  let afresh = 0;
  const seen = [];
  for (let k = 0; k < deep.length; k += 3) {
    const before = lab.solve.nodes;
    const answer = await lab.ask('node', { path: deep[k] });
    assert.equal(JSON.stringify(answer.result?.node), JSON.stringify(at.node(deep[k])), JSON.stringify(deep[k]));
    seen.push(lab.solve.nodes);
    if (before > LIMIT) { afresh += 1; assert.ok(lab.solve.nodes < before, 'past its limit it is let go of'); } else assert.ok(lab.solve.nodes >= before, 'within its limit it is kept');
  }
  assert.ok(afresh >= 3 && afresh < seen.length / 2, `${afresh} trees: ${seen}`);
  assert.equal(FLOP_LAZY_NODES, 200_000);
});

test('a flop solve starts on the workers it was admitted with, or not at all; a worker that cannot be made fails it', async () => {
  const kernelSpot = prepareKernelSpot(SPEC);
  const start = async (options, extra = {}) => { const lab = drive(extra); return lab.ask('start', { spec: SPEC, target: 1, goal: 0, deadlineMs: 1e9, active: 1, ...options }); };
  assert.equal((await start({ workers: 2, maxBytes: flopBytes(kernelSpot, 2) })).ok, true);
  // Below what the JavaScript kernel takes there would be fewer workers: the service does not ask for that.
  for (const options of [{ workers: 2, maxBytes: flopBytes(kernelSpot, 2, false) - 1 }, { workers: 1, maxBytes: flopBytes(kernelSpot, 1, false) - 1 }]) {
    assert.equal((await start(options)).code, 'SOLVER_INTERNAL', JSON.stringify(options));
  }
  const none = fakeWorkers({ throwAt: 1 });
  assert.equal((await start({ workers: 2 }, { fakes: none })).ok, false);
  // A thread that cannot make an array as it starts: past the admission, the solve failed (as a turn's does), it is not too large.
  const tight = fakeWorkers({ tamper: ({ worker, message }) => (worker.index === 1 && message.type === 'ready' ? { ...message, type: 'error', code: 'SOLVER_TOO_LARGE', message: 'injected' } : message) });
  assert.equal((await start({ workers: 2, maxBytes: flopBytes(kernelSpot, 2) }, { fakes: tight })).code, 'SOLVER_INTERNAL');
});

test('the status says how a flop solve runs, the same from its start to its end, and nothing in a tournament spot', async () => {
  const kernelSpot = prepareKernelSpot(SPEC);
  const engines = (lab) => [...new Set(lab.said.map((message) => message.status ?? message.result?.status).filter(Boolean).map(({ engine, engineReason }) => JSON.stringify([engine, engineReason])))];
  for (const [maxBytes, engine, engineReason] of [[flopBytes(kernelSpot, 2), 'wasm'], [flopBytes(kernelSpot, 2) - 1, 'js', 'not-admitted'], [flopBytes(kernelSpot, 2, false), 'js', 'not-admitted']]) {
    const lab = drive();
    const ended = lab.ends(0);
    assert.equal((await lab.ask('start', { spec: SPEC, target: 2, goal: 0, deadlineMs: 1e9, workers: 2, active: 2, maxBytes })).ok, true);
    assert.equal((await ended).event, 'done');
    assert.deepEqual(engines(lab), [JSON.stringify([engine, engineReason])]);
    // And runs so: past the limit no worker is asked for heaps.
    assert.equal(lab.fakes.created.length, 2);
    for (const { received: [init], answers: [ready] } of lab.fakes.created) {
      if (engine === 'wasm') assert.deepEqual([init.hot, ready.engine], [FLOP_HOT, { name: 'wasm', reason: null }]);
      else assert.ok(!('hot' in init) && !('engine' in ready), `${maxBytes}`);
    }
  }
  // A solve that fails still says it.
  const lost = fakeWorkers({ tamper: ({ message }) => (message.type === 'outs' ? null : message) });
  const lab = drive({ fakes: lost });
  const failed = lab.ends(0);
  assert.equal((await lab.ask('start', { spec: SPEC, target: 2, goal: 0, deadlineMs: 1e9, workers: 2, active: 2 })).ok, true);
  await turns(5);
  lost.created[0].exit(1);
  assert.equal((await failed).event, 'failed');
  assert.deepEqual(engines(lab), [JSON.stringify(['wasm', undefined])]);
  const icm = drive();
  const over = icm.ends(0);
  assert.equal((await icm.ask('start', { spec: normalizeSpec({ ...SPEC, utility: { kind: 'icm', stacks: [2.5, 7.5, 9], payouts: [6500, 3500], seats: [0, 1] } }), target: 1, goal: 0, deadlineMs: 1e9, workers: 2, active: 2 })).ok, true);
  await over;
  assert.deepEqual(engines(icm), [JSON.stringify([undefined, undefined])]);
});

test('a flop start with locks is refused before a worker is made, and the next start is taken: locks are a turn or river solve\'s', async () => {
  const fakes = fakeWorkers();
  const lab = drive({ fakes });
  const body = { spec: SPEC, target: 1, goal: 0, deadlineMs: 1e9, workers: 1, active: 1 };
  const refused = await lab.ask('start', { ...body, locks: [{ path: [], strategy: [[1], [0]] }] });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'LAB_SPEC_INVALID');
  assert.equal(fakes.created.length, 0, 'no worker was made');
  const ended = lab.ends();
  assert.equal((await lab.ask('start', body)).ok, true, 'the next start is taken');
  assert.equal((await ended).event, 'done');
});
