// The solver kernel's coordinator (tools/solver-workers.js): split solves on worker threads give the bytes of cfr.js
// whatever the thread count, one operation runs at a time, and every way a worker can fail leaves nothing half done
// (fail-closed): the iteration is not counted, every worker it started is ended (or kept owned when its end is not
// seen), and later operations are refused. Faults are injected through fake workers that run the real worker
// handler (test/helpers/fake-solver-worker.mjs); the bit-for-bit runs use real worker threads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { Worker } from 'node:worker_threads';
import { LANES, createPart } from '../training/solver/kernel.js';
import { ownSpot } from '../training/solver/kernel-spot.js';
import { KERNEL_LIMITS, prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { BASE_BYTES, estimateKernelBytes, planSplit } from '../training/solver/kernel-split.js';
import { chipUtility, spotUtility } from '../training/solver/kernel-utility.js';
import { spotIcm } from '../training/solver/icm-table.js';
import { WORKER_LIMITS, createWorkerSolver, defaultCreateWorker, workerOptions } from '../tools/solver-workers.js';
import { PROTOCOL, createWorkerHandler } from '../tools/solver-worker-thread.js';
import { fakeWorkers } from './helpers/fake-solver-worker.mjs';
import { CHIP, FILL, beforeCalls, copyOf, deafen, kernelBytes, presetSpec, referenceBytes, referenceFor, ruin, spec, utilityTable } from './helpers/solver-kernel-fixtures.mjs';

const FLOP = spec({ street: 'flop', board: ['Ks', '9d', '4c'], pot: 5.5, stack: 5,
  ranges: [{ AA: 1, KQs: 1, T9s: 0.5, '76s': 1 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0 } });
const TURN = spec({ street: 'turn', board: ['Ks', '9d', '4c', '7h'], pot: 6, stack: 9,
  ranges: [{ AA: 1, KQs: 1, T9s: 0.5 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1, '98s': 1, JTs: 1 }], tree: { bet: [0.75], raise: [], maxRaises: 0 } });
// Nothing behind: cards to deal, no decision on any street.
const ALL_IN = { ...TURN, stack: 0 };
const FAST = { terminateMs: 300 };
// The same spots as tournament spots (#445 PR-C): solved with no lanes, whatever the templates' showdowns.
const ICM_FLOP = { ...FLOP, utility: { kind: 'icm', stacks: [5, 7.5, 9], payouts: [6500, 3500], seats: [0, 1] } };
const ICM_TURN = { ...TURN, utility: { kind: 'icm', stacks: [9, 12, 40], payouts: [6500, 3500], seats: [0, 1] } };
// The utility a spot's solve runs with, and the lanes it can be given (none forced with a general one).
const utilityOf = (kernelSpot) => (spotIcm(kernelSpot) ? spotUtility(kernelSpot) : chipUtility(kernelSpot));
const lanesOf = (kernelSpot) => (spotIcm(kernelSpot) ? [null, 0] : [null, 0, LANES]);

async function solveFor(kernelSpot, options, iterations) {
  const solver = await createWorkerSolver({ kernelSpot, ...options });
  const gaps = [];
  for (let it = 0; it < iterations; it += 1) { await solver.iterate(); gaps.push(await solver.exploitability()); }
  const pages = await solver.exportFinal();
  return { solver, gaps, bytes: kernelBytes(pages) };
}

test('split solves are cfr.js bit for bit with 0, 1, 2 and 4 threads, lanes chosen or forced, at every checkpoint', async () => {
  for (const [name, description] of [['flop', FLOP], ['turn', TURN]]) {
    const kernelSpot = prepareKernelSpot(description);
    for (const checkpoint of [1, 3]) {
      const reference = referenceFor(kernelSpot, description);
      const gaps = [];
      for (let it = 0; it < checkpoint; it += 1) { reference.solver.iterate(); gaps.push(reference.solver.exploitability()); }
      const expected = referenceBytes(reference.nodes);
      for (const threads of [0, 1, 2, 4]) {
        for (const lanes of [null, 0, LANES]) {
          const run = await solveFor(kernelSpot, { threads, lanes }, checkpoint);
          const label = `${name} threads ${threads} lanes ${lanes} after ${checkpoint}`;
          assert.ok(run.bytes.regrets.equals(expected.regrets) && run.bytes.sums.equals(expected.sums), label);
          run.gaps.forEach((gap, k) => assert.ok(Object.is(gap, gaps[k]), `${label}: exploitability at ${k + 1}`));
          assert.equal(run.solver.role, threads === 0 ? 'local' : threads === 1 ? 'whole' : 'shard');
          assert.equal(run.solver.threads, threads);
          // Every part took the lanes it was given.
          assert.ok(run.solver.diagnostics.lanes.length >= 2 && run.solver.diagnostics.lanes.every((entry) => entry.forced === lanes), label);
          assert.deepEqual(await run.solver.close(), { confirmed: true });
        }
      }
    }
  }
});

test('a turn preset split over two and four workers is cfr.js bit for bit', async () => {
  // The design's own check of the split on a real preset (the matrix above uses small trees to reach every lane).
  const description = presetSpec('turn', 'light');
  const kernelSpot = prepareKernelSpot(description);
  const reference = referenceFor(kernelSpot, description);
  const gaps = [];
  for (let it = 0; it < 2; it += 1) { reference.solver.iterate(); gaps.push(reference.solver.exploitability()); }
  const expected = referenceBytes(reference.nodes);
  for (const threads of [2, 4]) {
    const run = await solveFor(kernelSpot, { threads }, 2);
    assert.equal(run.solver.role, 'shard');
    assert.ok(run.bytes.regrets.equals(expected.regrets) && run.bytes.sums.equals(expected.sums), `threads ${threads}`);
    run.gaps.forEach((gap, k) => assert.ok(Object.is(gap, gaps[k]), `threads ${threads}: exploitability at ${k + 1}`));
    assert.deepEqual(await run.solver.close(), { confirmed: true });
  }
});

test('a river spot has nothing to split: any thread count runs one whole worker', async () => {
  const kernelSpot = prepareKernelSpot(presetSpec('river', 'light'));
  const whole = await solveFor(kernelSpot, { threads: 4 }, 2);
  const local = await solveFor(kernelSpot, { threads: 0 }, 2);
  assert.equal(whole.solver.role, 'whole');
  assert.equal(whole.solver.threads, 1);
  // What every part chose, one entry per part, named by who holds it.
  const named = (solver) => solver.diagnostics.lanes.map(({ role, worker }) => [role, worker]);
  assert.deepEqual(named(whole.solver), [['upper', 0], ['shard', 0]]);
  assert.deepEqual(named(local.solver), [['upper', undefined], ['shard', undefined]]);
  const split = await createWorkerSolver({ kernelSpot: prepareKernelSpot(TURN), threads: 2, createWorker: fakeWorkers().createWorker, ...FAST });
  assert.deepEqual(named(split), [['upper', undefined], ['shard', 0], ['shard', 1]]);
  await split.close();
  assert.ok(whole.bytes.regrets.equals(local.bytes.regrets) && whole.bytes.sums.equals(local.bytes.sums));
});

test('a solve says how many blocks each part takes in lanes, and which of their terminals', async () => {
  // A river block with five showdowns: those are batched when nothing is forced, its folds never are.
  const river = prepareKernelSpot(presetSpec('river', 'light'));
  const turn = prepareKernelSpot({ ...presetSpec('turn', 'light'), ranges: TURN.ranges });
  for (const [label, kernelSpot, threads, parts] of [['river', river, 0, 2], ['river', river, 1, 2], ['turn', turn, 0, 2], ['turn', turn, 1, 2], ['turn', turn, 2, 3]]) {
    for (const lanes of [null, 0, LANES]) {
      const solver = await createWorkerSolver({ kernelSpot, threads, lanes, createWorker: fakeWorkers().createWorker, ...FAST });
      const seen = solver.diagnostics.lanes;
      assert.equal(seen.length, parts);
      for (const { role, forced, blocks, fold, showdown } of seen) {
        const at = `${label}, threads ${threads}, lanes ${lanes}, ${role}`;
        assert.equal(forced, lanes, at);
        // A part has the blocks it walks: the one of a river is the upper part's, those below a turn are the shards'.
        const any = lanes !== 0 && role === (label === 'river' ? 'upper' : 'shard');
        assert.deepEqual([blocks > 0, fold, showdown], [any, lanes === LANES ? blocks : 0, blocks], at);
      }
      await solver.close();
    }
  }
});

test('a first street that decides nothing (both all in) runs one whole worker whatever the thread count', async () => {
  const description = { ...TURN, stack: 0 };
  const kernelSpot = prepareKernelSpot(description);
  const reference = referenceFor(kernelSpot, description);
  const fakes = fakeWorkers();
  const solver = await createWorkerSolver({ kernelSpot, threads: 4, createWorker: fakes.createWorker, ...FAST });
  assert.deepEqual(fakes.created.map((worker) => worker.role), ['whole']);
  assert.deepEqual([solver.role, solver.threads], ['whole', 1]);
  assert.equal(await solver.iterate(), 1);
  reference.solver.iterate();
  assert.ok(Object.is(await solver.exploitability(), reference.solver.exploitability()));
  assert.deepEqual(await solver.close(), { confirmed: true });
});

test('one operation at a time: a second one is refused with SOLVER_BUSY and changes nothing', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  for (const threads of [1, 2]) {
    const { createWorker } = fakeWorkers();
    const solver = await createWorkerSolver({ kernelSpot, threads, createWorker, ...FAST });
    const first = solver.iterate();
    assert.equal(solver.state, 'busy');
    await assert.rejects(solver.iterate(), { code: 'SOLVER_BUSY' });
    await assert.rejects(solver.exploitability(), { code: 'SOLVER_BUSY' });
    await assert.rejects(solver.exportFinal(), { code: 'SOLVER_BUSY' });
    assert.equal(await first, 1);
    assert.equal(solver.state, 'ready');
    assert.equal(solver.iteration, 1);
    await solver.iterate();
    assert.equal(solver.iteration, 2);
    assert.deepEqual(await solver.close(), { confirmed: true });
  }
});

// ------------------------------------------------------------ fail-closed
/**
 * Runs `scenario` on a fresh solver with fake workers and checks what every failure must leave: the iteration as it
 * was committed, every worker ended (or kept owned), the three operations refused with `code`.
 */
async function failing({ threads, tamper = null, terminate = null, kernelSpot = prepareKernelSpot(TURN), before = 1, act, code, confirmed = true, options = {} }) {
  // The fault is armed once the iterations before it are done (from the start when there are none).
  let armed = before === 0;
  const fakes = fakeWorkers({ tamper: tamper && ((context) => (armed ? tamper(context) : context.message)), terminate });
  const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, ...FAST, ...options });
  for (let it = 0; it < before; it += 1) await solver.iterate();
  armed = true;
  const committed = solver.iteration;
  await assert.rejects(act(solver, fakes), { code });
  assert.equal(solver.iteration, committed, 'the iteration was not counted');
  assert.equal(solver.state, code === 'SOLVER_CLOSED' ? 'closed' : 'broken');
  for (const operation of ['iterate', 'exploitability', 'exportFinal']) await assert.rejects(solver[operation](), { code });
  const end = await solver.close();
  assert.deepEqual(end, { confirmed });
  // The first reason stays, whatever comes after it.
  assert.equal(solver.state, code === 'SOLVER_CLOSED' ? 'closed' : 'broken');
  await assert.rejects(solver.iterate(), { code });
  if (confirmed) assert.ok(fakes.created.every((worker) => worker.exited), 'every worker ended');
  return { solver, fakes };
}

const onEval = (change) => ({ worker, message }) => (message.type === 'outs' ? change(message, worker) : message);

test('child values out of any traversal range fail the solve before the upper part is updated', async () => {
  // Finite, but two of them sum to Infinity, or one is past what any reach and utility can give.
  for (const value of [Number.MAX_VALUE, 1e50]) {
    await failing({ threads: 2, act: (solver) => solver.iterate(), code: 'SOLVER_WORKER_FAILED',
      tamper: onEval((message) => { message.buffer[0] = value; return message; }) });
  }
  await failing({ threads: 2, act: (solver) => solver.iterate(), code: 'SOLVER_WORKER_FAILED',
    tamper: onEval((message) => { message.buffer[0] = NaN; return message; }) });
  // The range is inclusive: its last value is taken, the next one is not.
  const kernelSpot = prepareKernelSpot(TURN);
  const bound = kernelSpot.pot + 2 * kernelSpot.stack;
  assert.notEqual(kernelSpot.hands[0].c1.length, kernelSpot.hands[1].c1.length);
  for (const [player, factor, accepted] of [0, 1].flatMap((p) => [[p, 1, true], [p, 1 + Number.EPSILON, false]])) {
    const { createWorker } = fakeWorkers({ tamper: onEval((message, worker) => {
      const { pl } = worker.log.findLast((entry) => entry.type === 'eval');
      if (pl === player) message.buffer[0] = factor * 2 * bound * kernelSpot.hands[1 - pl].c1.length;
      return message;
    }) });
    const solver = await createWorkerSolver({ kernelSpot, threads: 2, createWorker, ...FAST });
    if (accepted) assert.equal(await solver.iterate(), 1);
    else await assert.rejects(solver.iterate(), { code: 'SOLVER_WORKER_FAILED' });
    assert.deepEqual(await solver.close(), { confirmed: true });
  }
});

test('storage that grows across iterations past one traversal range is accepted, and exported the same everywhere', async () => {
  const oneEach = spec({ street: 'turn', board: ['Ks', 'Kh', '9d', '9c'], pot: 1, stack: 1, ranges: [{ KK: 1 }, { 99: 1 }],
    tree: { bet: [0.5], raise: [], maxRaises: 0 } });
  const tiny = spec({ street: 'river', board: ['2c', '7d', '9h', '3s', '4c'], pot: 0.5, stack: 0.01, ranges: [{ AA: 1 }, { KK: 1 }],
    tree: { bet: [0.5], raise: [], maxRaises: 0 } });
  for (const [description, counts] of [[oneEach, [18, 30]], [tiny, [30]]]) {
    const kernelSpot = prepareKernelSpot(description);
    for (const iterations of counts) {
      const runs = [];
      for (const threads of [0, 1, 2, 4]) for (const lanes of [null, LANES]) runs.push(await solveFor(kernelSpot, { threads, lanes }, iterations));
      for (const run of runs) assert.ok(run.bytes.regrets.equals(runs[0].bytes.regrets) && run.bytes.sums.equals(runs[0].bytes.sums));
      // Past what one traversal can give (2 x utility bound x opponent hands): the cells add up over iterations.
      const sums = new Float32Array(runs[0].bytes.sums.buffer, runs[0].bytes.sums.byteOffset, runs[0].bytes.sums.length / 4);
      const bound = 2 * chipUtility(kernelSpot).bound * Math.max(kernelSpot.hands[0].c1.length, kernelSpot.hands[1].c1.length);
      if (iterations === 30) assert.ok(Math.max(...sums) > bound, `a strategy sum passes ${bound}`);
    }
  }
});

test('malformed storage is refused in both roles: not finite, short, or two pages on one buffer', async () => {
  const breakPages = (change) => ({ message }) => { if (message.type === 'pages') change(message); return message; };
  for (const threads of [1, 2]) {
    await failing({ threads, act: (solver) => solver.exportFinal(), code: 'SOLVER_WORKER_FAILED',
      tamper: breakPages((message) => { message.sums[0][0] = Infinity; }) });
    await failing({ threads, act: (solver) => solver.exportFinal(), code: 'SOLVER_WORKER_FAILED',
      tamper: breakPages((message) => { message.regrets[0] = message.regrets[0].subarray(1); }) });
    await failing({ threads, act: (solver) => solver.exportFinal(), code: 'SOLVER_WORKER_FAILED',
      tamper: breakPages((message) => {
        const length = message.regrets[0].length;
        const buffer = new ArrayBuffer(8 * length);
        message.regrets[0] = new Float32Array(buffer, 0, length);
        message.sums[0] = new Float32Array(buffer, 4 * length, length);
      }) });
    // No list, an object with a length, a page too few, a page too many.
    for (const change of [(m) => { delete m.sums; }, (m) => { m.regrets = { ...m.regrets, length: m.regrets.length }; },
      (m) => { m.sums.pop(); }, (m) => { m.regrets.push(new Float32Array(1)); }]) {
      await failing({ threads, act: (solver) => solver.exportFinal(), code: 'SOLVER_WORKER_FAILED', tamper: breakPages(change) });
    }
    // A list with a hole keeps its length: every page is looked at, not only the ones it holds.
    await failing({ threads, act: (solver) => solver.exportFinal(), code: 'SOLVER_WORKER_FAILED',
      tamper: breakPages((message) => { delete message.regrets[0]; }) });
    await failing({ threads, act: (solver) => solver.exportFinal(), code: 'SOLVER_WORKER_FAILED',
      tamper: breakPages((message) => { delete message.sums[message.sums.length - 1]; }) });
    // Every page of a message is read before any is checked: reading one cannot change another already checked.
    await failing({ threads, act: (solver) => solver.exportFinal(), code: 'SOLVER_WORKER_FAILED',
      tamper: breakPages((message) => {
        const page = message.sums[0];
        Object.defineProperty(message.sums, 0, { get: () => { message.regrets[0][0] = NaN; return page; } });
      }) });
    // The same across two workers' messages: both lists are read before either worker's pages are checked.
    if (threads === 2) {
      const held = [];
      await failing({ threads, act: (solver) => solver.exportFinal(), code: 'SOLVER_WORKER_FAILED',
        tamper: ({ worker, message }) => {
          if (message.type !== 'pages') return message;
          held[worker.index] = message;
          if (worker.index === 1) {
            const page = message.sums[0];
            Object.defineProperty(message.sums, 0, { get: () => { held[0].regrets[0][0] = NaN; return page; } });
          }
          return message;
        } });
      assert.equal(held.length, 2);
    }
    // Nor is a page read again when it is checked: each one is read once, by its place in its list.
    const places = [];
    const reads = [];
    const fakes = fakeWorkers({ tamper: breakPages((message) => {
      for (const name of ['regrets', 'sums']) {
        message[name].forEach((page, k) => {
          const place = `${name} ${places.length}`;
          places.push(place);
          Object.defineProperty(message[name], k, { get: () => { reads.push(place); return page; } });
        });
      }
    }) });
    const solver = await createWorkerSolver({ kernelSpot: prepareKernelSpot(TURN), threads, createWorker: fakes.createWorker, ...FAST });
    await solver.exportFinal();
    assert.ok(places.length > 2 * threads);
    assert.deepEqual(reads, places);
    // A page on shared memory (zeros, the right length): another thread could still write into it.
    await failing({ threads, act: (solver) => solver.exportFinal(), code: 'SOLVER_WORKER_FAILED',
      tamper: breakPages((message) => { message.regrets[0] = new Float32Array(new SharedArrayBuffer(4 * message.regrets[0].length)); }) });
  }
});

test('ranges that cannot be dealt together are refused before any worker starts, whatever the thread count', async () => {
  const prepared = prepareKernelSpot(spec({ street: 'turn', board: ['Ks', 'Kh', '9d', '9c'], pot: 10, stack: 30,
    ranges: [{ KK: 1 }, { 99: 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0 } }));
  const said = JSON.parse(prepared.description);
  const alike = { hands: [prepared.hands[0], prepared.hands[0]] };
  const createWorker = () => assert.fail('a worker was made');
  for (const threads of [0, 1, 2]) {
    await assert.rejects(createWorkerSolver({ kernelSpot: { ...prepared, ...alike }, threads, createWorker }), { code: 'SOLVER_SPEC_INVALID' }, `threads ${threads}`);
    const description = JSON.stringify({ ...said, ranges: [said.ranges[0], said.ranges[0]] });
    await assert.rejects(createWorkerSolver({ kernelSpot: { ...prepared, ...alike, description }, threads, createWorker }), { code: 'SOLVER_RANGE_EMPTY' }, `threads ${threads}`);
  }
});

test('a start that fails ends what it started and rejects; the rejection can retry the end', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  // The second worker cannot be made.
  const second = fakeWorkers({ throwAt: 1 });
  await assert.rejects(createWorkerSolver({ kernelSpot, threads: 2, createWorker: second.createWorker, ...FAST }), (error) => {
    assert.equal(error.code, 'SOLVER_WORKER_FAILED');
    assert.equal(error.confirmed, true);
    assert.equal(typeof error.close, 'function');
    return true;
  });
  assert.equal(second.created.length, 1);
  assert.ok(second.created[0].exited);
  // A worker fails its init with a kernel code.
  const init = fakeWorkers({ tamper: ({ message }) => (message.type === 'ready' ? { protocol: PROTOCOL, seq: message.seq, type: 'error', code: 'SOLVER_TOO_LARGE', message: 'no' } : message) });
  await assert.rejects(createWorkerSolver({ kernelSpot, threads: 2, createWorker: init.createWorker, ...FAST }), { code: 'SOLVER_TOO_LARGE' });
  assert.ok(init.created.every((worker) => worker.exited));
  // A worker reports storage other than the estimate: bytes and cells both, or either one alone.
  for (const change of [{ bytes: 8, cells: 1 }, { bytes: 8, cells: 0 }, { bytes: 0, cells: 1 }]) {
    const bytes = fakeWorkers({ tamper: ({ message }) => (message.type === 'ready' ? { ...message, bytes: message.bytes + change.bytes, cells: message.cells + change.cells } : message) });
    await assert.rejects(createWorkerSolver({ kernelSpot, threads: 2, createWorker: bytes.createWorker, ...FAST }), { code: 'SOLVER_INTERNAL' }, JSON.stringify(change));
    assert.ok(bytes.created.every((worker) => worker.exited));
  }
  // The right numbers as text.
  for (const key of ['bytes', 'cells']) {
    const text = fakeWorkers({ tamper: ({ message }) => (message.type === 'ready' ? { ...message, [key]: String(message[key]) } : message) });
    await assert.rejects(createWorkerSolver({ kernelSpot, threads: 2, createWorker: text.createWorker, ...FAST }), { code: 'SOLVER_INTERNAL' }, key);
  }
  // A lane report with a hole (the whole worker reports two parts).
  const holed = fakeWorkers({ tamper: ({ message }) => (message.type === 'ready' ? { ...message, lanes: [, message.lanes[1]] } : message) }); // eslint-disable-line no-sparse-arrays
  await assert.rejects(createWorkerSolver({ kernelSpot, threads: 1, createWorker: holed.createWorker, ...FAST }), { code: 'SOLVER_WORKER_FAILED' });
  assert.ok(holed.created.every((worker) => worker.exited));
  // No report, an object with a length, a part too many.
  for (const change of [() => undefined, (lanes) => ({ ...lanes, length: lanes.length }), (lanes) => [...lanes, lanes[0]]]) {
    const odd = fakeWorkers({ tamper: ({ message }) => (message.type === 'ready' ? { ...message, lanes: change(message.lanes) } : message) });
    await assert.rejects(createWorkerSolver({ kernelSpot, threads: 1, createWorker: odd.createWorker, ...FAST }), { code: 'SOLVER_WORKER_FAILED' });
  }
  // Aborted inside the making of the second worker: no third one is made, and both that were made are ended.
  const making = fakeWorkers();
  const stop = new AbortController();
  const abortingSecond = (role) => { const worker = making.createWorker(role); if (making.created.length === 2) stop.abort(); return worker; };
  await assert.rejects(createWorkerSolver({ kernelSpot, threads: 3, createWorker: abortingSecond, signal: stop.signal, ...FAST }), (error) => {
    assert.equal(error.code, 'SOLVER_CLOSED');
    assert.equal(error.confirmed, true);
    return true;
  });
  assert.equal(making.created.length, 2);
  assert.ok(making.created.every((worker) => worker.exited && worker.terminateCalls >= 1));
  // A report that cannot be read is a failure with a code (a structured clone has no getter; a test's worker can).
  for (const key of ['bytes', 'lanes']) {
    const unread = fakeWorkers({ tamper: ({ message }) => (message.type === 'ready' ? Object.defineProperty(message, key, { get() { throw new Error('unreadable'); } }) : message) });
    await assert.rejects(createWorkerSolver({ kernelSpot, threads: 2, createWorker: unread.createWorker, ...FAST }), { code: 'SOLVER_INTERNAL', message: 'unreadable' }, key);
  }
  // A worker ignores the lanes it was given, or names them by something that only converts to them.
  for (const [given, forced] of [[0, null], [0, '0'], [0, false], [null, 0], [null, undefined], [LANES, String(LANES)], [LANES, 0]]) {
    const lanes = fakeWorkers({ tamper: ({ message }) => (message.type === 'ready' ? { ...message, lanes: message.lanes.map((entry) => ({ ...entry, forced })) } : message) });
    await assert.rejects(createWorkerSolver({ kernelSpot, threads: 2, lanes: given, createWorker: lanes.createWorker, ...FAST }), { code: 'SOLVER_WORKER_FAILED' }, `${given} as ${forced}`);
  }
  // Aborted while starting.
  const controller = new AbortController();
  const slow = fakeWorkers({ tamper: ({ message }) => { if (message.type === 'ready') controller.abort(); return message; } });
  await assert.rejects(createWorkerSolver({ kernelSpot, threads: 2, createWorker: slow.createWorker, signal: controller.signal, ...FAST }), { code: 'SOLVER_CLOSED' });
  assert.ok(slow.created.every((worker) => worker.exited));
  // An end that is not seen: the rejection says so, and its close() tries again.
  const stuck = fakeWorkers({ throwAt: 1, terminate: () => new Promise(() => {}) });
  let rejection = null;
  await assert.rejects(createWorkerSolver({ kernelSpot, threads: 2, createWorker: stuck.createWorker, ...FAST }), (error) => { rejection = error; return true; });
  assert.equal(rejection.confirmed, false);
  stuck.created[0].terminateOverride = null;
  assert.deepEqual(await rejection.close(), { confirmed: true });
  assert.ok(stuck.created[0].exited);
});

test('a worker that ends by itself breaks an idle solve at once, before any call, and the reason says so', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  for (const threads of [1, 2]) {
    const fakes = fakeWorkers();
    // A round trip far longer than the test: only the exit itself can break the solve this fast.
    const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, terminateMs: 300, roundTripMs: 600_000 });
    await solver.iterate();
    assert.equal(solver.state, 'ready');
    fakes.created[threads - 1].exit(0);
    assert.equal(solver.state, 'broken', `threads ${threads}: broken as the exit is seen`);
    await assert.rejects(solver.iterate(), (error) => error.code === 'SOLVER_WORKER_FAILED' && /exited/.test(error.message));
    assert.equal(solver.iteration, 1);
    assert.deepEqual(await solver.close(), { confirmed: true });
    assert.ok(fakes.created.every((worker) => worker.exited));
    assert.equal(fakes.created[threads - 1].terminateCalls, 0, 'a worker that has ended is not asked to');
  }
});

test('every protocol fault breaks the solve: an exit, a wrong answer, a stale answer, a worker error, silence', async () => {
  // The end comes after the answer has been delivered.
  const exitAfter = (type, code) => ({ worker, message }) => { if (message.type === type) setImmediate(() => setImmediate(() => worker.exit(code))); return message; };
  // A worker ends just after answering (even with code 0).
  await failing({ threads: 2, before: 0, tamper: exitAfter('ready', 0), act: async (solver) => { await new Promise((resolve) => { setImmediate(resolve); }); return solver.iterate(); }, code: 'SOLVER_WORKER_FAILED' });
  await failing({ threads: 1, before: 0, tamper: exitAfter('ready', 0), act: async (solver) => { await new Promise((resolve) => { setImmediate(resolve); }); return solver.iterate(); }, code: 'SOLVER_WORKER_FAILED' });
  // Another kind of answer, another length, an answer to an older request.
  await failing({ threads: 2, act: (solver) => solver.iterate(), code: 'SOLVER_WORKER_FAILED', tamper: onEval((message) => ({ ...message, type: 'pages' })) });
  await failing({ threads: 2, act: (solver) => solver.iterate(), code: 'SOLVER_WORKER_FAILED', tamper: onEval((message) => ({ ...message, buffer: message.buffer.subarray(1) })) });
  await failing({ threads: 2, act: (solver) => solver.iterate(), code: 'SOLVER_WORKER_FAILED', tamper: onEval((message) => ({ ...message, seq: message.seq - 1 })) });
  await failing({ threads: 2, act: (solver) => solver.iterate(), code: 'SOLVER_WORKER_FAILED', tamper: onEval((message) => ({ ...message, protocol: PROTOCOL + 1 })) });
  // No message at all, and a function that carries an answer's fields.
  for (const change of [() => 7, (message) => Object.assign(() => {}, message)]) {
    await failing({ threads: 2, act: (solver) => solver.iterate(), code: 'SOLVER_WORKER_FAILED', tamper: onEval(change) });
  }
  // The right number as text, wherever a number is compared: an answer's sequence number and protocol, its iteration.
  for (const key of ['seq', 'protocol']) {
    for (const threads of [1, 2]) {
      await failing({ threads, act: (solver) => solver.iterate(), code: 'SOLVER_WORKER_FAILED',
        tamper: ({ message }) => (message.type === 'outs' || message.type === 'done' ? { ...message, [key]: String(message[key]) } : message) });
    }
  }
  for (const iteration of ['2', [2], { valueOf: () => 2 }, true, null, undefined, 2.5]) {
    await failing({ threads: 1, act: (solver) => solver.iterate(), code: 'SOLVER_WORKER_FAILED', tamper: ({ message }) => (message.type === 'done' ? { ...message, iteration } : message) });
  }
  for (const [threads, type, key, act] of [[1, 'done', 'iteration', 'iterate'], [2, 'outs', 'buffer', 'iterate'], [1, 'value', 'gap', 'exploitability'], [1, 'pages', 'regrets', 'exportFinal'], [2, 'pages', 'sums', 'exportFinal']]) {
    await failing({ threads, act: (solver) => solver[act](), code: 'SOLVER_INTERNAL',
      tamper: ({ message }) => (message.type === type ? Object.defineProperty(message, key, { get() { throw new Error('unreadable'); } }) : message) });
  }
  // A vector whose own `length` hides its NaN from a loop over `length`.
  await failing({ threads: 2, act: (solver) => solver.iterate(), code: 'SOLVER_WORKER_FAILED',
    tamper: onEval((message) => { message.buffer[0] = NaN; Object.defineProperty(message.buffer, 'length', { value: 0 }); return message; }) });
  // Child vectors on shared memory (the right length, values in range): another thread could still write into them.
  await failing({ threads: 2, act: (solver) => solver.iterate(), code: 'SOLVER_WORKER_FAILED',
    tamper: onEval((message) => ({ ...message, buffer: new Float64Array(new SharedArrayBuffer(8 * message.buffer.length)) })) });
  // The whole worker's values: another iteration count, a gap that is not a number, gains of the wrong shape.
  for (const iteration of [0, 7]) {
    await failing({ threads: 1, act: (solver) => solver.iterate(), code: 'SOLVER_WORKER_FAILED', tamper: ({ message }) => (message.type === 'done' ? { ...message, iteration } : message) });
  }
  await failing({ threads: 1, act: (solver) => solver.exploitability(), code: 'SOLVER_WORKER_FAILED', tamper: ({ message }) => (message.type === 'value' ? { ...message, gap: NaN } : message) });
  await failing({ threads: 1, act: (solver) => solver.exploitability(), code: 'SOLVER_WORKER_FAILED', tamper: ({ message }) => (message.type === 'value' ? { protocol: PROTOCOL, seq: message.seq, type: 'value', gains: [0.1] } : message) });
  // The two gains of a general utility, one of them a hole.
  const general = prepareKernelSpot(TURN);
  await failing({ threads: 1, kernelSpot: general, options: { utility: utilityTable(general, CHIP) }, act: (solver) => solver.exploitability(), code: 'SOLVER_WORKER_FAILED',
    tamper: ({ message }) => (message.type === 'value' ? { protocol: PROTOCOL, seq: message.seq, type: 'value', gains: [, 0.25] } : message) }); // eslint-disable-line no-sparse-arrays
  // A worker's own error and a message it sent that cannot be read (Worker events, not protocol messages).
  for (const threads of [1, 2]) {
    await failing({ threads, code: 'SOLVER_WORKER_FAILED',
      act: (solver, fakes) => { const running = solver.iterate(); fakes.created[threads - 1].emit('error', new Error('uncaught in the worker')); return running; } });
    await failing({ threads, code: 'SOLVER_WORKER_FAILED',
      act: (solver, fakes) => { const running = solver.iterate(); fakes.created[0].emit('messageerror', new Error('could not deserialize')); return running; } });
  }
  // What a worker can throw that is no error with a message (a thrown value is structured-cloned to the listener),
  // and what a Worker's own calls could throw: the solve still fails and its workers are still ended.
  for (const thrown of [Symbol('odd'), Object.create(null), { message: { toString: null, valueOf: null } }, undefined]) {
    for (const threads of [1, 2]) {
      await failing({ threads, code: 'SOLVER_WORKER_FAILED',
        act: (solver, fakes) => { const running = solver.iterate(); fakes.created[threads - 1].emit('error', thrown); return running; } });
      await failing({ threads, code: 'SOLVER_WORKER_FAILED',
        act: (solver, fakes) => { fakes.created[threads - 1].postMessage = () => { throw thrown; }; return solver.iterate(); } });
    }
    const spotOf = prepareKernelSpot(TURN);
    await assert.rejects(createWorkerSolver({ kernelSpot: spotOf, threads: 1, ...FAST, createWorker: () => { throw thrown; } }), { code: 'SOLVER_WORKER_FAILED' });
    const deaf = fakeWorkers();
    await assert.rejects(createWorkerSolver({ kernelSpot: spotOf, threads: 1, ...FAST,
      createWorker: (role) => { const worker = deaf.createWorker(role); worker.on = () => { throw thrown; }; return worker; } }), { code: 'SOLVER_WORKER_FAILED' });
    assert.ok(deaf.created.every((worker) => worker.terminateCalls >= 1), 'a worker that could not be watched is ended');
  }
  // The second gain alone a hole, or not a number; the first alone not a number; a finite negative gap.
  for (const gains of [[0.25, , ], [0.25, NaN], [NaN, 0.25], [0.25, -0.5]]) { // eslint-disable-line no-sparse-arrays
    await failing({ threads: 1, kernelSpot: general, options: { utility: utilityTable(general, CHIP) }, act: (solver) => solver.exploitability(), code: 'SOLVER_WORKER_FAILED',
      tamper: ({ message }) => (message.type === 'value' ? { protocol: PROTOCOL, seq: message.seq, type: 'value', gains } : message) });
  }
  const onValue = (change) => ({ message }) => (message.type === 'value' ? { ...message, ...change } : message);
  for (const change of [{ gap: -0.5 }, { gap: Infinity }, { gap: '0.5' }, { gains: [0.25, 0.25] }, { gains: null }]) {
    await failing({ threads: 1, act: (solver) => solver.exploitability(), code: 'SOLVER_WORKER_FAILED', tamper: onValue(change) });
  }
  for (const change of [{ gap: 0.5 }, { gap: null }, { gains: { 0: 0.25, 1: 0.25, length: 2 } }, { gains: [0.25, 0.25, 0.25] }, { gains: undefined }]) {
    await failing({ threads: 1, kernelSpot: general, options: { utility: utilityTable(general, CHIP) }, act: (solver) => solver.exploitability(), code: 'SOLVER_WORKER_FAILED', tamper: onValue(change) });
  }
  // A gap of exactly zero is one.
  const solved = await createWorkerSolver({ kernelSpot: general, threads: 1, ...FAST, createWorker: fakeWorkers({ tamper: onValue({ gap: 0 }) }).createWorker });
  assert.equal(await solved.exploitability(), 0);
  await solved.close();
  // What arrives is no message at all, or one that cannot be read.
  for (const message of [null, undefined, 'text', 7, { get protocol() { throw new Error('a getter'); } }]) {
    await failing({ threads: 2, code: 'SOLVER_WORKER_FAILED',
      act: (solver, fakes) => { const running = solver.iterate(); fakes.created[1].emit('message', message); return running; } });
  }
  // Fields of another type, as a structured clone can carry them: a type, or an error's message, whose conversion
  // to text throws. A protocol error like any other, not an exception out of the message handler.
  const unprintable = () => structuredClone({ toString: null, valueOf: null });
  for (const threads of [1, 2]) {
    await failing({ threads, act: (solver) => solver.iterate(), code: 'SOLVER_WORKER_FAILED',
      tamper: ({ message }) => (message.type === 'done' || message.type === 'outs' ? { ...message, type: unprintable() } : message) });
    await failing({ threads, act: (solver) => solver.iterate(), code: 'SOLVER_WORKER_FAILED',
      tamper: ({ message }) => (message.type === 'done' || message.type === 'outs' ? { protocol: PROTOCOL, seq: message.seq, type: 'error', message: unprintable() } : message) });
    // A type in a list, which reads as it: neither the answer asked for nor a worker's error with a code.
    for (const change of [(message) => ({ type: [message.type] }), () => ({ type: ['error'], code: 'SOLVER_TOO_LARGE', message: 'no' })]) {
      await failing({ threads, act: (solver) => solver.iterate(), code: 'SOLVER_WORKER_FAILED',
        tamper: ({ message }) => (message.type === 'done' || message.type === 'outs' ? { ...message, ...change(message) } : message) });
    }
    // A request that cannot be sent (postMessage throws: a value that cannot be cloned, a worker gone).
    await failing({ threads, code: 'SOLVER_WORKER_FAILED',
      act: (solver, fakes) => { fakes.created[threads - 1].postMessage = () => { throw new Error('could not be cloned'); }; return solver.iterate(); } });
  }
  // A worker error with a kernel code passes that code on, and only such a one: another code, or a list that reads as one,
  // is no reason of ours.
  for (const threads of [1, 2]) {
    for (const [given, code] of [['SOLVER_TOO_LARGE', 'SOLVER_TOO_LARGE'], ['ERR_OTHER', 'SOLVER_WORKER_FAILED'], [['SOLVER_TOO_LARGE'], 'SOLVER_WORKER_FAILED'], [undefined, 'SOLVER_WORKER_FAILED']]) {
      await failing({ threads, act: (solver) => solver.iterate(), code,
        tamper: ({ message }) => (message.type === 'done' || message.type === 'outs' ? { protocol: PROTOCOL, seq: message.seq, type: 'error', code: given, message: 'no' } : message) });
    }
  }
  // Silence past the round trip.
  await failing({ threads: 2, act: (solver) => solver.iterate(), code: 'SOLVER_WORKER_FAILED', tamper: onEval(() => null), options: { roundTripMs: 200 } });
  // A second copy of an answer: one nobody asked for (the solve idle), or not the answer to the request now pending.
  for (const [threads, type, reason] of [[1, 'done', /nobody asked/], [2, 'outs', /protocol error/]]) {
    let copies = 0;
    const twice = fakeWorkers({ tamper: ({ worker, message }) => {
      if (message.type === type && copies === 0) { copies += 1; setImmediate(() => setImmediate(() => worker.emit('message', message))); }
      return message;
    } });
    const solver = await createWorkerSolver({ kernelSpot: prepareKernelSpot(TURN), threads, createWorker: twice.createWorker, ...FAST });
    for (let turn = 0; solver.state === 'ready' && turn < 1000; turn += 1) {
      if (solver.iteration === 0) await solver.iterate().catch(() => {});
      await new Promise((resolve) => { setImmediate(resolve); });
    }
    assert.equal(solver.state, 'broken', `threads ${threads}`);
    await assert.rejects(solver.iterate(), (error) => error.code === 'SOLVER_WORKER_FAILED' && reason.test(error.message));
    assert.deepEqual(await solver.close(), { confirmed: true });
  }
});

test('an answer that has a `then` is an answer: nobody waits for it, whole or in one of its fields', async () => {
  // Nothing that came from a worker is what a promise is resolved with: it would wait for a `then` that never calls back,
  // past every timeout. A worker cannot send a function; what stands in for one here can.
  const within = (running) => {
    let timer;
    return Promise.race([running, new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('still waiting')), 5000); })]).finally(() => clearTimeout(timer));
  };
  const kernelSpot = prepareKernelSpot(TURN);
  const then = () => {};
  const asked = { iterate: ['done', 'outs'], exploitability: ['value', 'outs'], exportFinal: ['pages'] };
  const plain = {};
  for (const threads of [1, 2]) {
    for (const [operation, types] of Object.entries(asked)) {
      // On the message itself, there from the start or put there while it is read: the same answer.
      for (const late of [null, false, true]) {
        const add = (message) => {
          if (late === null || (!types.includes(message.type) && message.type !== 'ready')) return message;
          if (message.buffer) message.buffer.then = then;
          if (!late) return { ...message, then };
          const { type } = message;
          return Object.defineProperty(message, 'type', { get() { message.then = then; return type; } });
        };
        const { createWorker } = fakeWorkers({ tamper: ({ message }) => add(message) });
        const solver = await within(createWorkerSolver({ kernelSpot, threads, createWorker, ...FAST }));
        const got = await within(solver[operation]());
        const value = operation === 'exportFinal' ? kernelBytes(got).regrets.toString('hex') : got;
        if (late === null) plain[operation] ??= value;
        assert.ok(Object.is(value, plain[operation]), `threads ${threads}: ${operation}`);
        assert.deepEqual(await solver.close(), { confirmed: true });
      }
    }
  }
  // In a field: what was asked for is not there.
  const fields = [[1, 'iterate', 'done', { iteration: { then } }], [1, 'exploitability', 'value', { gap: { then } }], [2, 'iterate', 'outs', { buffer: { then } }], [1, 'exportFinal', 'pages', { sums: { then } }]];
  for (const [threads, operation, type, change] of fields) {
    await failing({ threads, act: (solver) => within(solver[operation]()), code: 'SOLVER_WORKER_FAILED', tamper: ({ message }) => (message.type === type ? { ...message, ...change } : message) });
  }
});

test('a close that lands while the last answer of an iteration is on its way: refused and uncounted, or counted and returned', async () => {
  // The close is queued k microtasks after the last answer arrives, for every k up to well past the steps between
  // that answer and the operation's end: whichever step it lands on, a refused iteration is never counted.
  const kernelSpot = prepareKernelSpot(TURN);
  const after = (k, run) => { if (k === 0) run(); else queueMicrotask(() => after(k - 1, run)); };
  for (const threads of [1, 2]) {
    let refused = 0;
    for (let k = 0; k <= 60; k += 1) {
      const fakes = fakeWorkers();
      const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, ...FAST });
      await solver.iterate();
      // Counts what is computed from here on: after the last answer only the coordinator's own part is left to.
      let computed = 0;
      let computedAtClose = null;
      const stop = beforeCalls(...FILL, () => { computed += 1; });
      // The last answer: the whole worker's 'done', or the fourth child vector (two traversals of two shards).
      const last = threads === 1 ? 1 : 4;
      let seen = 0;
      let closing = null;
      for (const worker of fakes.created) {
        worker.on('message', (message) => {
          if (message.type !== 'done' && message.type !== 'outs') return;
          seen += 1;
          if (seen === last) { computed = 0; after(k, () => { computedAtClose = computed; closing = solver.close(); }); }
        });
      }
      const outcome = await solver.iterate().then((value) => ({ value }), (error) => ({ error }));
      for (let turn = 0; closing === null && turn < 100; turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
      assert.deepEqual(await closing, { confirmed: true });
      stop();
      const label = `threads ${threads}, close after ${k} microtasks`;
      assert.equal(computed, computedAtClose, `${label}: a closed solver computes nothing more`);
      if (threads === 2 && !outcome.error) assert.ok(computed > 0, `${label}: the coordinator's part ran`);
      if (outcome.error) {
        refused += 1;
        assert.equal(outcome.error.code, 'SOLVER_CLOSED', label);
        assert.equal(solver.iteration, 1, `${label}: refused, so not counted`);
      } else {
        assert.equal(outcome.value, 2, label);
        assert.equal(solver.iteration, 2, label);
      }
      assert.equal(solver.state, 'closed', label);
    }
    if (threads === 2) assert.ok(refused > 0, 'some close landed before the iteration was complete');
  }
});

test('timeouts a Node timer cannot keep are refused: past 2^31 - 1 ms a timer fires at once', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  for (const options of [{ roundTripMs: 2 ** 31 }, { terminateMs: 2 ** 31 }, { terminateMs: Infinity }, { roundTripMs: '1000' }, { roundTripMs: -Infinity }, { terminateMs: 0 }]) {
    await assert.rejects(createWorkerSolver({ kernelSpot, threads: 1, createWorker: fakeWorkers().createWorker, ...options }), { code: 'SOLVER_SPEC_INVALID' }, JSON.stringify(options));
  }
  // Any time above none is one: less than a millisecond too (no worker, so nothing has to answer in it).
  for (const ms of [0.5, 1]) assert.deepEqual(await (await createWorkerSolver({ kernelSpot, roundTripMs: ms, terminateMs: ms })).close(), { confirmed: true });
  // The longest a timer keeps is accepted, and a start then does not time out.
  const fakes = fakeWorkers();
  const solver = await createWorkerSolver({ kernelSpot, threads: 1, createWorker: fakes.createWorker, roundTripMs: 2 ** 31 - 1, terminateMs: 2 ** 31 - 1 });
  assert.equal(await solver.iterate(), 1);
  assert.deepEqual(await solver.close(), { confirmed: true });
  // A round trip of Infinity is no timer at all (the lab's solve, whose service decides: tools/lab-solver-job.js).
  const untimed = await createWorkerSolver({ kernelSpot, threads: 1, createWorker: fakeWorkers().createWorker, roundTripMs: Infinity });
  assert.equal(await untimed.iterate(), 1);
  assert.deepEqual(await untimed.close(), { confirmed: true });
});

test('the coordinator own failure (outside any worker) breaks the solve the same way', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const fakes = fakeWorkers();
  const solver = await createWorkerSolver({ kernelSpot, threads: 2, createWorker: fakes.createWorker, ...FAST });
  await solver.iterate();
  const committed = solver.iteration;
  // What the coordinator computes itself, its upper part, once the first traversal's last answer is in (no worker
  // computes then): it throws what looks like an error of the kernel but cannot be read.
  const thrown = new Proxy(Object.assign(new Error('boom'), { code: 'SOLVER_INTERNAL' }), { get() { throw new Error('a trap'); } });
  let answers = 0;
  let threw = 0;
  for (const worker of fakes.created) worker.on('message', ({ type }) => { if (type === 'outs') answers += 1; });
  const stop = beforeCalls(...FILL, () => { if (answers === 2) { threw += 1; throw thrown; } });
  try { await assert.rejects(solver.iterate(), { code: 'SOLVER_INTERNAL' }); } finally { stop(); }
  assert.deepEqual([answers, threw], [2, 1]);
  assert.equal(solver.iteration, committed);
  assert.equal(solver.state, 'broken');
  for (const operation of ['iterate', 'exploitability', 'exportFinal']) await assert.rejects(solver[operation](), { code: 'SOLVER_INTERNAL' });
  assert.deepEqual(await solver.close(), { confirmed: true });
  assert.ok(fakes.created.every((worker) => worker.exited));
});

test('cancelling: an abort during an operation, a close() over the last answer', async () => {
  const controller = new AbortController();
  await failing({ threads: 2, code: 'SOLVER_CLOSED', options: { signal: controller.signal },
    tamper: onEval((message) => { controller.abort(); return message; }), act: (solver) => solver.iterate() });
  // The abort lands while the whole worker's answer is read: the answer is not committed.
  for (const [type, field, act] of [['done', 'iteration', (solver) => solver.iterate()], ['value', 'gap', (solver) => solver.exploitability()]]) {
    const reading = new AbortController();
    await failing({ threads: 1, code: 'SOLVER_CLOSED', options: { signal: reading.signal }, act,
      tamper: ({ message }) => {
        if (message.type !== type) return message;
        const value = message[field];
        return Object.defineProperty(message, field, { get: () => { reading.abort(); return value; } });
      } });
  }
  // close() while the answer that would complete the iteration is on its way.
  let solverRef = null;
  let closing = null;
  await failing({ threads: 1, code: 'SOLVER_CLOSED', before: 1,
    tamper: ({ message }) => { if (message.type === 'done' && message.iteration === 2) closing = solverRef.close(); return message; },
    act: (solver) => { solverRef = solver; return solver.iterate(); } });
  assert.deepEqual(await closing, { confirmed: true });
});

test('an already aborted signal starts nothing; a signal that is none is refused', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  for (const threads of [0, 1, 2]) {
    const fakes = fakeWorkers();
    await assert.rejects(createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, signal: AbortSignal.abort(), ...FAST }), { code: 'SOLVER_CLOSED' });
    const claims = Object.assign(Object.create(AbortSignal.prototype, { aborted: { value: false } }), { addEventListener() {}, removeEventListener() {} });
    // It can be listened to, but nothing can be told of it being aborted.
    const poses = Object.setPrototypeOf(new EventTarget(), AbortSignal.prototype);
    for (const signal of [{ aborted: false }, new EventTarget(), 1, Object.create(AbortSignal.prototype), claims, poses]) {
      await assert.rejects(createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, signal, ...FAST }), { code: 'SOLVER_SPEC_INVALID' });
    }
    // A signal that says of itself it is not aborted, while it is.
    const denies = Object.defineProperty(AbortSignal.abort(), 'aborted', { value: false });
    assert.equal(denies.aborted, false);
    await assert.rejects(createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, signal: denies, ...FAST }), { code: 'SOLVER_CLOSED' });
    assert.equal(fakes.created.length, 0, `threads ${threads}: no worker was made`);
  }
});

test('an abort is seen even when an earlier listener stops the event, and no listener outlives the solve', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const listeners = (controller) => getEventListeners(controller.signal, 'abort').length;
  for (const threads of [0, 1, 2]) {
    const controller = new AbortController();
    controller.signal.addEventListener('abort', (event) => event.stopImmediatePropagation());
    const fakes = fakeWorkers();
    const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, signal: controller.signal, ...FAST });
    await solver.iterate();
    controller.abort();
    assert.equal(solver.state, 'closed', `threads ${threads}`);
    for (const operation of ['iterate', 'exploitability', 'exportFinal']) await assert.rejects(solver[operation](), { code: 'SOLVER_CLOSED' });
    assert.equal(solver.iteration, 1);
    assert.deepEqual(await solver.close(), { confirmed: true });
    assert.ok(fakes.created.every((worker) => worker.exited));
    // Closed, or its storage exported: the signal keeps nothing of the solver.
    for (const end of ['close', 'exportFinal']) {
      const other = new AbortController();
      const ended = await createWorkerSolver({ kernelSpot, threads, createWorker: fakeWorkers().createWorker, signal: other.signal, ...FAST });
      assert.equal(listeners(other), 1);
      await ended[end]();
      assert.equal(listeners(other), 0, `threads ${threads}: ${end}`);
    }
  }
});

test('only the signal itself says it is aborted: an event or a member that claims so ends nothing', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  for (const threads of [0, 1, 2]) {
    const { createWorker } = fakeWorkers();
    const controller = new AbortController();
    Object.defineProperty(controller.signal, 'aborted', { value: true, configurable: true });
    const solver = await createWorkerSolver({ kernelSpot, threads, createWorker, signal: controller.signal, ...FAST });
    await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(await solver.iterate(), 1);
    assert.equal(solver.state, 'ready');
    controller.abort();
    await assert.rejects(solver.iterate(), { code: 'SOLVER_CLOSED' });
    assert.deepEqual([solver.iteration, await solver.close()], [1, { confirmed: true }]);
    const other = new AbortController();
    const heard = await createWorkerSolver({ kernelSpot, threads, createWorker, signal: other.signal, ...FAST });
    other.signal.dispatchEvent(new Event('abort'));
    assert.equal(await heard.iterate(), 1, 'an event that is no abort');
    assert.deepEqual(await heard.close(), { confirmed: true });
  }
});

test('an abort ends an idle solve at once, whatever its signal was made to say before', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const fake = (signal) => signal.dispatchEvent(new Event('abort'));
  const own = (signal, key, value) => Object.defineProperty(signal, key, { value, configurable: true });
  const throwing = () => { throw new Error('not yours to call'); };
  const ways = {
    'nothing': {},
    'an event that is no abort': { later: fake },
    'several of them': { later: (signal) => { for (let k = 0; k < 3; k += 1) fake(signal); } },
    'aborted, before the start': { before: (signal) => own(signal, 'aborted', true) },
    'aborted, after it': { later: (signal) => own(signal, 'aborted', true) },
    'never aborted': { before: (signal) => own(signal, 'aborted', false) },
    'listening that does nothing': { before: (signal) => own(signal, 'addEventListener', () => {}) },
    'listening that throws': { before: (signal) => own(signal, 'addEventListener', throwing) },
    'leaving that throws': { before: (signal) => own(signal, 'removeEventListener', throwing) },
    'an event stopped by an earlier listener': { before: (signal) => signal.addEventListener('abort', (event) => event.stopImmediatePropagation()), later: fake },
  };
  for (const threads of [0, 1, 2]) {
    for (const [label, { before = () => {}, later = () => {} }] of Object.entries(ways)) {
      const controller = new AbortController();
      before(controller.signal);
      const fakes = fakeWorkers();
      const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, signal: controller.signal, ...FAST });
      await solver.iterate();
      later(controller.signal);
      await new Promise((resolve) => { setImmediate(resolve); });
      assert.equal(solver.state, 'ready', `threads ${threads}, ${label}`);
      const listening = getEventListeners(controller.signal, 'abort').length;
      controller.abort();
      // Asked of nothing but its state: no operation has looked at the signal since.
      assert.equal(solver.state, 'closed', `threads ${threads}, ${label}`);
      assert.ok(fakes.created.every((worker) => worker.terminateCalls === 1), `threads ${threads}, ${label}: its workers were ended`);
      assert.equal(getEventListeners(controller.signal, 'abort').length, listening - 1, `threads ${threads}, ${label}: it listens no more`);
      await assert.rejects(solver.iterate(), { code: 'SOLVER_CLOSED' });
      assert.deepEqual([solver.iteration, await solver.close()], [1, { confirmed: true }]);
    }
  }
});

test('what a signal carries of its own takes nothing from the end of a solve, however it ends', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const throwing = () => { throw new Error('unlisten failed'); };
  const leave = (signal) => EventTarget.prototype.removeEventListener.call(signal, 'abort', () => {});
  // A method of its own is not called; without a constructor not even the platform's method takes the signal.
  for (const threads of [0, 1, 2]) for (const own of ['removeEventListener', 'constructor']) {
    for (const end of ['close', 'exportFinal', 'abort', 'worker', 'request']) {
      if (threads === 0 && (end === 'worker' || end === 'request')) continue;
      if (own === 'constructor' && end === 'abort') continue; // nor can it be aborted then
      const controller = new AbortController();
      const fakes = fakeWorkers({ tamper: ({ message }) => (end === 'request' && message.type !== 'ready' ? null : message) });
      const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, signal: controller.signal, ...FAST });
      controller.signal[own] = own === 'constructor' ? null : throwing;
      if (own === 'constructor') assert.throws(() => leave(controller.signal));
      const label = `threads ${threads}, ${own}: ${end}`;
      let code = 'SOLVER_CLOSED';
      if (end === 'close') assert.deepEqual(await solver.close(), { confirmed: true }, label);
      else if (end === 'exportFinal') assert.equal((await solver.exportFinal()).sums.length > 0, true, label);
      else if (end === 'abort') controller.abort();
      else if (end === 'worker') { fakes.created[0].exit(1); code = 'SOLVER_WORKER_FAILED'; } else {
        // A request is out: it is refused as ever, not left waiting.
        const running = assert.rejects(solver.iterate(), { code: 'SOLVER_CLOSED' }, label);
        assert.deepEqual(await solver.close(), { confirmed: true }, label);
        await running;
      }
      for (const operation of ['iterate', 'exploitability', 'exportFinal']) await assert.rejects(solver[operation](), { code }, label);
      // It listens no more (or could not be left), and an abort now ends nothing again.
      delete controller.signal.constructor;
      assert.equal(getEventListeners(controller.signal, 'abort').length, own === 'constructor' ? 1 : 0, label);
      const { state } = solver;
      controller.abort();
      assert.deepEqual([solver.state, await solver.close()], [state, { confirmed: true }], label);
      assert.ok(fakes.created.every((worker) => worker.exited), label);
    }
  }
  for (const threads of [0, 1, 2]) {
    // One that cannot be listened to is refused, before any worker is made.
    const { signal } = new AbortController();
    signal.constructor = null;
    const none = fakeWorkers();
    await assert.rejects(createWorkerSolver({ kernelSpot, threads, createWorker: none.createWorker, signal, ...FAST }), { code: 'SOLVER_SPEC_INVALID', message: 'signal' }, `threads ${threads}`);
    assert.equal(none.created.length, 0);
    // And it is left last: every worker has been asked to end by then.
    if (threads === 0) continue;
    const controller = new AbortController();
    const fakes = fakeWorkers();
    const asked = [];
    const stop = beforeCalls(EventTarget.prototype, 'removeEventListener', () => { asked.push(fakes.created.map((worker) => worker.terminateCalls)); });
    try {
      const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, signal: controller.signal, ...FAST });
      asked.length = 0;
      const closing = solver.close();
      assert.deepEqual(asked, [Array(threads).fill(1)]);
      assert.deepEqual(await closing, { confirmed: true });
    } finally { stop(); }
  }
});

test('a solve whose signal is aborted does nothing more, whether or not its own listener has run', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const OPERATIONS = ['iterate', 'exploitability', 'exportFinal'];
  for (const threads of [0, 1, 2]) {
    // A listener added before the solver's runs first: what it asks for is asked of a cancelled solve.
    for (const operation of [...OPERATIONS, 'peekStorage']) {
      if (operation === 'peekStorage' && threads > 0) continue;
      const controller = new AbortController();
      const fakes = fakeWorkers();
      let asked = null;
      let solver = null;
      let sent = [];
      controller.signal.addEventListener('abort', () => {
        sent = fakes.created.map((worker) => worker.handed.length);
        asked = assert.rejects(async () => solver[operation](), { code: 'SOLVER_CLOSED' }, `threads ${threads}: ${operation}`);
        assert.equal(solver.state, 'closed');
      });
      solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, signal: controller.signal, ...FAST });
      await solver.iterate();
      controller.abort();
      await asked;
      assert.equal(solver.iteration, 1);
      const later = fakes.created.flatMap((worker, k) => worker.handed.slice(sent[k])).map(({ type }) => type);
      assert.ok(later.every((type) => type === 'close'), `nothing was asked of a worker: ${later}`);
      assert.deepEqual(await solver.close(), { confirmed: true });
    }
    // A solve whose listener is gone (somebody took every listener off the signal): the signal's state decides, when an
    // operation starts and again when its result is taken.
    for (const operation of OPERATIONS) {
      for (const when of threads === 0 ? ['before'] : ['before', 'during']) {
        const controller = new AbortController();
        const fakes = fakeWorkers({ tamper: ({ message }) => { if (when === 'during' && ['done', 'value', 'outs', 'pages'].includes(message.type)) controller.abort(); return message; } });
        const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, signal: controller.signal, ...FAST });
        assert.equal(deafen(controller.signal), 1);
        if (when === 'before') controller.abort();
        await assert.rejects(solver[operation](), { code: 'SOLVER_CLOSED' }, `threads ${threads}: ${operation}, aborted ${when}`);
        assert.deepEqual([solver.iteration, solver.state], [0, 'closed']);
        assert.deepEqual(await solver.close(), { confirmed: true });
        assert.ok(fakes.created.every((worker) => worker.exited));
      }
    }
    if (threads === 0) continue;
    // The same while the workers start.
    const controller = new AbortController();
    const fakes = fakeWorkers({ tamper: ({ message }) => { deafen(controller.signal); controller.abort(); return message; } });
    await assert.rejects(createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, signal: controller.signal, ...FAST }), { code: 'SOLVER_CLOSED' });
    assert.ok(fakes.created.length === threads && fakes.created.every((worker) => worker.exited));
    // A cancelled solve whose workers were not seen to end: a refused operation does not try to end them again.
    const late = new AbortController();
    const stuck = fakeWorkers({ terminate: () => new Promise(() => {}) });
    const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: stuck.createWorker, signal: late.signal, terminateMs: 20 });
    late.abort();
    assert.deepEqual(await solver.close(), { confirmed: false });
    const tries = () => stuck.created.map((worker) => worker.terminateCalls);
    const before = tries();
    for (const operation of OPERATIONS) await assert.rejects(solver[operation](), { code: 'SOLVER_CLOSED' });
    assert.deepEqual(tries(), before);
    assert.ok(before.every((calls) => calls >= 1));
  }
});

test('a spot is taken when a solve is asked for: what is written into it while the workers start changes nothing', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const solved = async (threads, change) => {
    const given = copyOf(kernelSpot);
    const fakes = fakeWorkers();
    const starting = createWorkerSolver({ kernelSpot: given, threads, createWorker: fakes.createWorker, ...FAST });
    change(given);
    const solver = await starting;
    for (let it = 0; it < 2; it += 1) await solver.iterate();
    const gap = await solver.exploitability();
    const pages = await solver.exportFinal();
    return [gap, kernelBytes(pages).regrets.toString('hex')];
  };
  for (const threads of [0, 1, 2]) {
    const want = await solved(threads, () => {});
    for (const change of [(given) => given.board.reverse().pop(), (given) => given.hands.forEach(({ weight }) => weight.fill(0)), (given) => { given.hands = []; given.pot = NaN; }, ruin]) {
      assert.deepEqual(await solved(threads, change), want, `threads ${threads}: ${change}`);
    }
  }
});

test('options that are none are refused before any worker starts', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const fakes = fakeWorkers();
  for (const options of [{ threads: -1 }, { threads: 1.5 }, { threads: '2' }, { lanes: 8 }, { lanes: '4' }, { lanes: '0' }, { lanes: false }, { lanes: '' }, { lanes: [LANES] }, { lanes: undefined, threads: NaN }, { maxBytes: 0 }, { maxBytes: -1 }, { maxBytes: NaN }]) {
    await assert.rejects(createWorkerSolver({ kernelSpot, threads: 2, createWorker: fakes.createWorker, ...options }), { code: 'SOLVER_SPEC_INVALID' }, JSON.stringify(options));
  }
  // A pot and a stack that are numbers, whose sum is none a utility can be bounded by.
  for (const threads of [0, 2]) {
    await assert.rejects(createWorkerSolver({ kernelSpot: { ...kernelSpot, pot: 1.7e308, stack: 1.7e308 }, threads, createWorker: fakes.createWorker }), { code: 'SOLVER_SPEC_INVALID' });
  }
  // Whichever is looked at first, each refusal has a code.
  for (const threads of [-1, 0, 1, 2]) {
    for (const change of [{ templateSet: { ...kernelSpot.templateSet, templates: null } }, { layout: null }, { hands: null }, { description: null }]) {
      await assert.rejects(createWorkerSolver({ kernelSpot: { ...kernelSpot, ...change }, threads, createWorker: fakes.createWorker }), { code: 'SOLVER_SPEC_INVALID' }, `threads ${threads}: ${Object.keys(change)}`);
    }
  }
  assert.equal(fakes.created.length, 0);
});

test('an abort that lands as the start completes is a refusal or a closed solver, never a ready one', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const after = (k, run) => { if (k === 0) run(); else queueMicrotask(() => after(k - 1, run)); };
  for (const threads of [1, 2]) {
    const seen = { refused: 0, closed: 0 };
    for (let k = 0; k <= 40; k += 1) {
      const controller = new AbortController();
      const fakes = fakeWorkers();
      let ready = 0;
      const createWorker = (role) => {
        const worker = fakes.createWorker(role);
        // Counted after the coordinator's own listener has taken the answer.
        setImmediate(() => worker.on('message', (message) => { if (message.type === 'ready') { ready += 1; if (ready === threads) after(k, () => controller.abort()); } }));
        return worker;
      };
      const outcome = await createWorkerSolver({ kernelSpot, threads, createWorker, signal: controller.signal, ...FAST }).then((solver) => ({ solver }), (error) => ({ error }));
      while (!controller.signal.aborted) await new Promise((resolve) => { setImmediate(resolve); });
      if (outcome.error) { seen.refused += 1; assert.equal(outcome.error.code, 'SOLVER_CLOSED', `after ${k}`); } else {
        seen.closed += 1;
        assert.equal(outcome.solver.state, 'closed', `threads ${threads}, after ${k} microtasks`);
        await assert.rejects(outcome.solver.iterate(), { code: 'SOLVER_CLOSED' });
        assert.deepEqual(await outcome.solver.close(), { confirmed: true });
      }
      assert.ok(fakes.created.every((worker) => worker.exited));
    }
    assert.ok(seen.refused > 0 && seen.closed > 0, JSON.stringify(seen));
  }
});

test('the limits a solve runs under when none are given: two minutes an answer, five seconds an end, a worker heap of 512 MB', async (t) => {
  assert.deepEqual(WORKER_LIMITS, { roundTripMs: 120_000, terminateMs: 5_000, maxOldGenerationSizeMb: 512 });
  assert.ok(Object.isFrozen(WORKER_LIMITS));
  for (const role of ['whole', 'shard']) assert.deepEqual(workerOptions(role), { execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 512 }, workerData: { role } });
  // The worker made by default has that heap.
  const worker = defaultCreateWorker('whole');
  try {
    await new Promise((resolve, reject) => { worker.once('online', resolve); worker.once('error', reject); });
    assert.equal(worker.resourceLimits.maxOldGenerationSizeMb, 512);
  } finally { await worker.terminate(); }
  // Every delay asked of a timer, by the solver alone.
  const kernelSpot = prepareKernelSpot(TURN);
  const { setTimeout: real } = globalThis;
  const delays = (until) => {
    const seen = [];
    t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => { seen.push(ms); return real(run, ms, ...rest); });
    return until().finally(() => t.mock.restoreAll()).then(() => seen);
  };
  for (const threads of [1, 2]) {
    let solver = null;
    const { createWorker } = fakeWorkers();
    assert.deepEqual(new Set(await delays(async () => { solver = await createWorkerSolver({ kernelSpot, threads, createWorker }); await solver.iterate(); })), new Set([120_000]));
    assert.deepEqual(await delays(() => solver.close()), [5_000]);
  }
});

test('no timer outlives a solve, however it ended', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
  const before = timers();
  const long = { roundTripMs: 600_000, terminateMs: 600_000 };
  for (const threads of [1, 2]) {
    const closed = await createWorkerSolver({ kernelSpot, threads, createWorker: fakeWorkers().createWorker, ...long });
    await closed.iterate();
    await closed.close();
    assert.equal(timers(), before, 'closed');
    // Failed with a request out that nobody will answer.
    const fakes = fakeWorkers({ tamper: ({ message }) => (message.type === 'done' || message.type === 'outs' ? null : message) });
    const failed = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, ...long });
    const running = failed.iterate();
    fakes.created[0].exit(1);
    await assert.rejects(running, { code: 'SOLVER_WORKER_FAILED' });
    await failed.close();
    assert.equal(timers(), before, 'failed');
  }
});

test('threads 0: the first reason stays, and a closed solver is closed', async () => {
  const kernelSpot = prepareKernelSpot(presetSpec('river', 'light'));
  const solver = await createWorkerSolver({ kernelSpot, threads: 0 });
  assert.deepEqual(await solver.close(), { confirmed: true });
  assert.equal(solver.state, 'closed');
  await assert.rejects(solver.iterate(), { code: 'SOLVER_CLOSED' });
  // A failure in the traversal, then a close and an abort: still the failure.
  const controller = new AbortController();
  const failed = await createWorkerSolver({ kernelSpot, threads: 0, signal: controller.signal });
  const stop = beforeCalls(...FILL, () => { throw new Error('injected'); });
  try { await assert.rejects(failed.iterate(), { code: 'SOLVER_INTERNAL', message: 'injected' }); } finally { stop(); }
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  controller.abort();
  await failed.close();
  assert.equal(failed.state, 'broken');
  for (const operation of ['iterate', 'exploitability', 'exportFinal']) await assert.rejects(failed[operation](), { code: 'SOLVER_INTERNAL' });
  assert.throws(() => failed.peekStorage(), { code: 'SOLVER_INTERNAL' });
});

test('a worker takes its messages in turn: init once, the requests of its role, nothing after the end', () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const utility = chipUtility(kernelSpot);
  const { entries } = planSplit(kernelSpot, { threads: 2 });
  const evaluate = { type: 'eval', previous: 0, pl: 0, mode: 0, reach: new Float64Array(planSplit(kernelSpot).slots * kernelSpot.hands[1].c1.length) };
  const talk = (role) => {
    const answers = [];
    const handle = createWorkerHandler(role, (message) => answers.push(message));
    return (message) => { answers.length = 0; handle({ protocol: PROTOCOL, seq: 9, ...message }); return answers.length ? answers[0] : null; };
  };
  const init = { shard: { type: 'init', spot: kernelSpot, utility, entries: entries[0] }, whole: { type: 'init', spot: kernelSpot, utility } };
  const work = { shard: evaluate, whole: { type: 'iterate' } };
  for (const role of ['shard', 'whole']) {
    const refused = (answer, reason) => {
      assert.deepEqual([answer.type, answer.code, answer.seq], ['error', 'SOLVER_INTERNAL', 9]);
      assert.match(answer.message, reason);
    };
    const say = talk(role);
    refused(say(work[role]), /out of turn/);
    for (const type of [['init'], ['close']]) refused(say({ ...init[role], type }), /no type/);
    for (const protocol of [PROTOCOL - 1, PROTOCOL + 1, String(PROTOCOL), true, [PROTOCOL], undefined]) refused(say({ ...init[role], protocol }), /protocol/);
    assert.equal(say(init[role]).type, 'ready');
    refused(say(init[role]), /out of turn/);
    assert.notEqual(say(work[role]).type, 'error');
    // A type that only reads as a name of ours: a list of one is the same property key, and can be sent.
    for (const type of [['init'], [work[role].type], ['export'], ['close'], undefined, null, 0]) refused(say({ ...init[role], ...work[role], type }), /no type/);
    assert.notEqual(say(work[role]).type, 'error', 'none of them ended it');
    // The other role's request, and names every object has.
    for (const type of [role === 'shard' ? 'iterate' : 'eval', 'constructor', '__proto__', 'toString', 'nothing']) refused(say({ type }), /unknown message/);
    assert.equal(say({ type: 'export' }).type, 'pages');
    for (const message of [{ type: 'export' }, work[role], init[role]]) refused(say(message), /out of turn/);
    // Ended before anything, or after the start: no answer, and nothing more is taken.
    for (const before of [[], [init[role]]]) {
      const other = talk(role);
      for (const message of before) other(message);
      assert.equal(other({ type: 'close' }), null);
      for (const message of [init[role], work[role], { type: 'export' }]) refused(other(message), /out of turn/);
    }
  }
  // What an init carries is checked by either role: a utility that is none, or is another spot's, starts nothing, and the
  // spot is read once, before the utility is compared with it.
  const chips = chipUtility(prepareKernelSpot({ ...TURN, pot: 7 }));
  for (const role of ['shard', 'whole']) {
    for (const wrong of [undefined, null, {}, { ...utility, bound: utility.bound + 1 }, { ...utility, tables: utility.tables.slice(1) }, chips]) {
      const say = talk(role);
      const answer = say({ ...init[role], utility: wrong });
      assert.deepEqual([answer.type, answer.code], ['error', 'SOLVER_SPEC_INVALID'], `${role}: ${wrong && Object.keys(wrong)}`);
      assert.equal(say(work[role]).code, 'SOLVER_INTERNAL', 'nothing was started');
    }
    const without = talk(role)({ ...init[role], spot: undefined });
    assert.deepEqual([without.type, without.code], ['error', 'SOLVER_SPEC_INVALID']);
    let reads = 0;
    const turning = Object.defineProperty({ ...kernelSpot }, 'pot', { get() { reads += 1; return kernelSpot.pot + reads - 1; } });
    assert.equal(talk(role)({ ...init[role], spot: turning }).type, 'ready');
    assert.equal(reads, 1, role);
  }
  for (const role of ['other', undefined, ['whole'], ['shard'], new String('whole')]) assert.throws(() => createWorkerHandler(role, () => {}), { code: 'SOLVER_INTERNAL', message: 'worker role' });
  // No message at all is answered too.
  const answers = [];
  for (const message of [null, Object.assign(() => {}, { protocol: PROTOCOL, seq: 4, ...init.whole })]) {
    answers.length = 0;
    createWorkerHandler('whole', (answer) => answers.push(answer))(message);
    assert.deepEqual([answers[0].type, answers[0].code], ['error', 'SOLVER_INTERNAL']);
  }
  // So is one that cannot be read, whichever field.
  for (const field of ['seq', 'protocol', 'type']) {
    answers.length = 0;
    const message = { protocol: PROTOCOL, seq: 4, type: 'init' };
    Object.defineProperty(message, field, { get() { throw new Error('unreadable'); } });
    createWorkerHandler('whole', (answer) => answers.push(answer))(message);
    assert.deepEqual([answers.length, answers[0].type, answers[0].code], [1, 'error', 'SOLVER_INTERNAL'], field);
  }
});

test('a thread that is not a worker of the kernel may import the worker module: it listens to nothing', async () => {
  const url = new URL('../tools/solver-worker-thread.js', import.meta.url).href;
  for (const role of ['lab', undefined, ['whole'], ['shard']]) {
    const worker = new Worker(`import(${JSON.stringify(url)}).then(() => require('node:worker_threads').parentPort.postMessage('imported'))`, { eval: true, execArgv: [], workerData: { role } });
    const seen = [];
    worker.on('message', (message) => seen.push(message));
    // A listener on its port would keep it alive: it ends by itself.
    const code = await new Promise((resolve, reject) => { worker.once('error', reject); worker.once('exit', resolve); });
    assert.deepEqual([code, seen], [0, ['imported']], String(role));
  }
});

test('what goes wrong after the first failure or a close does not replace its reason', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  // The first worker says it ran out of memory; then the other one dies.
  const fakes = fakeWorkers({ tamper: ({ message }) => (message.type === 'outs' ? { protocol: PROTOCOL, seq: message.seq, type: 'error', code: 'SOLVER_TOO_LARGE', message: 'no memory' } : message) });
  const solver = await createWorkerSolver({ kernelSpot, threads: 2, createWorker: fakes.createWorker, ...FAST });
  await assert.rejects(solver.iterate(), { code: 'SOLVER_TOO_LARGE' });
  fakes.created[1].emit('error', new Error('later'));
  assert.equal(solver.state, 'broken');
  await assert.rejects(solver.iterate(), { code: 'SOLVER_TOO_LARGE' });
  await solver.close();
  const other = fakeWorkers();
  const closed = await createWorkerSolver({ kernelSpot, threads: 2, createWorker: other.createWorker, ...FAST });
  await closed.close();
  other.created[0].emit('error', new Error('later'));
  other.created[1].emit('messageerror', new Error('later'));
  assert.equal(closed.state, 'closed');
  await assert.rejects(closed.iterate(), { code: 'SOLVER_CLOSED' });
});

test('a worker answers whatever goes wrong in it: an allocation that failed as too large, the rest as internal', () => {
  for (const role of ['whole', 'shard']) {
    for (const [thrown, code] of [[new RangeError('Array buffer allocation failed'), 'SOLVER_TOO_LARGE'], [new Error('injected'), 'SOLVER_INTERNAL'],
      [Object.assign(new Error('mine'), { code: 'SOLVER_SPEC_INVALID' }), 'SOLVER_SPEC_INVALID'], [Symbol('odd'), 'SOLVER_INTERNAL'], [Object.create(null), 'SOLVER_INTERNAL']]) {
      const answers = [];
      const handle = createWorkerHandler(role, (message) => answers.push(message));
      handle({ protocol: PROTOCOL, seq: 5, type: 'init', get spot() { throw thrown; } });
      assert.equal(answers.length, 1);
      assert.deepEqual([answers[0].type, answers[0].seq, answers[0].code, typeof answers[0].message], ['error', 5, code, 'string']);
    }
  }
});

test('a worker whose end is never seen stays owned: close() says so, and the next close() tries again', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const fakes = fakeWorkers({ terminate: () => new Promise(() => {}) });
  const solver = await createWorkerSolver({ kernelSpot, threads: 2, createWorker: fakes.createWorker, ...FAST });
  await solver.iterate();
  // Two closes at once are one: each worker is asked once, and both see the same answer.
  assert.deepEqual(await Promise.all([solver.close(), solver.close()]), [{ confirmed: false }, { confirmed: false }]);
  assert.ok(fakes.created.every((worker) => worker.terminateCalls === 1));
  await assert.rejects(solver.iterate(), { code: 'SOLVER_CLOSED' });
  // An answer that still arrives from it changes nothing and asks nothing.
  fakes.created[0].emit('message', { protocol: PROTOCOL, seq: 1, type: 'outs' });
  assert.ok(fakes.created.every((worker) => worker.terminateCalls === 1));
  fakes.created.forEach((worker) => { worker.terminateOverride = null; });
  assert.deepEqual(await solver.close(), { confirmed: true });
  assert.ok(fakes.created.every((worker) => worker.exited && worker.terminateCalls >= 2));
  assert.deepEqual(await solver.close(), { confirmed: true });
  // A terminate() that fails says nothing about the worker: only its end does.
  // One that answers at once, with no promise, has answered.
  for (const threads of [1, 2]) {
    const prompt = fakeWorkers({ terminate: () => undefined });
    const closing = await createWorkerSolver({ kernelSpot, threads, createWorker: prompt.createWorker, terminateMs: 20 });
    assert.deepEqual(await closing.close(), { confirmed: true });
  }
  for (const threads of [1, 2]) {
    for (const failed of [() => Promise.reject(new Error('still running')), () => { throw new Error('still running'); }]) {
      const running = fakeWorkers({ terminate: failed });
      const exporting = await createWorkerSolver({ kernelSpot, threads, createWorker: running.createWorker, terminateMs: 20 });
      await exporting.iterate();
      await assert.rejects(exporting.exportFinal(), { code: 'SOLVER_TERMINATION_UNCONFIRMED' }, `threads ${threads}`);
      assert.deepEqual(await exporting.close(), { confirmed: false });
      assert.ok(running.created.every((worker) => !worker.exited));
      running.created.forEach((worker) => { worker.terminateOverride = null; });
      assert.deepEqual(await exporting.close(), { confirmed: true });
    }
  }
});

test('exportFinal returns the storage only once every worker has ended', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  for (const threads of [1, 2]) {
    // The normal end.
    const fakes = fakeWorkers();
    const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, ...FAST });
    await solver.iterate();
    const exporting = solver.exportFinal();
    assert.equal(solver.state, 'exporting');
    await assert.rejects(solver.iterate(), { code: 'SOLVER_BUSY' });
    const pages = await exporting;
    assert.ok(fakes.created.every((worker) => worker.exited), 'every worker ended before the pages came back');
    // The storage left each worker by transfer, not as a copy: every page's buffer went with the message and is left
    // detached there; so did every child vector a shard sent.
    for (const worker of fakes.created) {
      const sent = worker.sent.find((message) => message.type === 'pages');
      const { transfer } = worker.transfers.find((entry) => entry.type === 'pages');
      assert.equal(transfer.length, sent.regrets.length + sent.sums.length, `threads ${threads}: a buffer per page`);
      assert.equal(new Set(transfer).size, transfer.length);
      assert.ok(transfer.every((buffer) => buffer.byteLength === 0), `threads ${threads}: every page buffer left the worker`);
      for (const { type, transfer: outs } of worker.transfers.filter((entry) => entry.type === 'outs')) {
        assert.ok(outs.length === 1 && outs[0].byteLength === 0, `${type}: the child vector left the worker`);
      }
    }
    assert.equal(solver.state, 'closed');
    assert.ok(pages.regrets.length > 1);
    await assert.rejects(solver.iterate(), { code: 'SOLVER_CLOSED' });
    // close() just before the last page: the pages are dropped.
    let target = null;
    let pagesSeen = 0;
    const dropped = await failing({ threads, code: 'SOLVER_CLOSED',
      tamper: ({ message }) => {
        if (message.type === 'pages') { pagesSeen += 1; if (pagesSeen === threads) void target.close(); }
        return message;
      },
      act: (solver2) => { target = solver2; return solver2.exportFinal(); } });
    assert.ok(dropped);
    // An abort while the workers are ending, every page already in: the pages are dropped.
    const opening = [];
    const slow = fakeWorkers({ terminate: (worker) => new Promise((resolve) => {
      opening.push(() => { worker.exited = true; worker.emit('exit', 1); resolve(1); });
    }) });
    const controller = new AbortController();
    const late = await createWorkerSolver({ kernelSpot, threads, createWorker: slow.createWorker, signal: controller.signal, ...FAST });
    await late.iterate();
    const exportingLate = late.exportFinal();
    for (let turn = 0; opening.length < threads && turn < 1000; turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(opening.length, threads, 'every worker was asked to end');
    controller.abort();
    opening.forEach((open) => open());
    await assert.rejects(exportingLate, { code: 'SOLVER_CLOSED' });
    assert.equal(late.state, 'closed');
    assert.ok(slow.created.every((worker) => worker.exited));
    // An end that is not seen: SOLVER_TERMINATION_UNCONFIRMED, the worker stays owned, close() tries again.
    const stuck = fakeWorkers({ terminate: () => new Promise(() => {}) });
    const held = await createWorkerSolver({ kernelSpot, threads, createWorker: stuck.createWorker, ...FAST });
    await held.iterate();
    await assert.rejects(held.exportFinal(), { code: 'SOLVER_TERMINATION_UNCONFIRMED' });
    assert.equal(held.state, 'broken');
    await assert.rejects(held.iterate(), { code: 'SOLVER_TERMINATION_UNCONFIRMED' });
    assert.deepEqual(await held.close(), { confirmed: false });
    stuck.created.forEach((worker) => { worker.terminateOverride = null; });
    assert.deepEqual(await held.close(), { confirmed: true });
  }
});

test('the spare child-vector buffer goes back to its own player when the two ranges differ in size', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  assert.notEqual(kernelSpot.hands[0].c1.length, kernelSpot.hands[1].c1.length);
  const fakes = fakeWorkers();
  const solver = await createWorkerSolver({ kernelSpot, threads: 2, createWorker: fakes.createWorker, ...FAST });
  for (let it = 0; it < 3; it += 1) await solver.iterate();
  for (const worker of fakes.created) {
    const entries = worker.received.find((m) => m.type === 'init').entries.length;
    const evals = worker.log.filter((entry) => entry.type === 'eval');
    // The first eval of each player has no spare; every later one brings back that player's own buffer.
    assert.equal(evals.filter((entry) => entry.spare === null).length, 2);
    for (const entry of evals.filter((item) => item.spare !== null)) assert.equal(entry.spare, entries * kernelSpot.hands[entry.pl].c1.length);
    // It is the same memory going round, never a copy: the coordinator hands it over (nothing of it stays there),
    // and the worker writes its next answer into it.
    const asked = worker.received.filter((message) => message.type === 'eval');
    const handed = worker.handed.filter((entry) => entry.type === 'eval');
    const answered = worker.answers.filter((message) => message.type === 'outs');
    assert.deepEqual([handed.length, answered.length], [asked.length, asked.length]);
    asked.forEach((message, k) => {
      assert.equal(handed[k].transfer.length, message.spare ? 1 : 0);
      assert.ok(handed[k].transfer.every((buffer) => buffer.byteLength === 0), 'the spare left the coordinator');
      if (message.spare) assert.equal(answered[k].buffer, message.spare, 'the spare is the next answer');
    });
  }
  const reference = referenceFor(kernelSpot, TURN);
  for (let it = 0; it < 3; it += 1) reference.solver.iterate();
  const bytes = kernelBytes(await solver.exportFinal());
  assert.ok(bytes.regrets.equals(referenceBytes(reference.nodes).regrets));
  // One that is not of exactly the answer's length is left alone, and the answer made anew.
  const entries = planSplit(kernelSpot, { threads: 2 }).entries[0];
  const n = kernelSpot.hands.map((hands) => hands.c1.length);
  const reach = new Float64Array(planSplit(kernelSpot).slots * n[1]).fill(1);
  let first = null;
  for (const [more, kept] of [[null, false], [0, true], [1, false], [-1, false]]) {
    const answers = [];
    const handle = createWorkerHandler('shard', (message) => answers.push(message));
    handle({ protocol: PROTOCOL, seq: 1, type: 'init', spot: kernelSpot, utility: chipUtility(kernelSpot), lanes: null, entries });
    const spare = more === null ? undefined : new Float64Array(entries.length * n[0] + more).fill(7);
    handle({ protocol: PROTOCOL, seq: 2, type: 'eval', previous: 0, pl: 0, mode: 0, reach, spare });
    const { type, buffer } = answers[1];
    assert.deepEqual([type, buffer.length, buffer === spare], ['outs', entries.length * n[0], kept], `${more} cells more`);
    first ??= buffer;
    assert.deepEqual(buffer, first);
    if (spare && !kept) assert.ok(spare.every((value) => value === 7));
  }
});

// ------------------------------------------------------------ memory
// The bytes of every typed array of these kinds that `run` makes (a view of memory that was there already adds none).
function madeBy(kinds, run) {
  const own = kinds.map((kind) => globalThis[kind]);
  let bytes = 0;
  kinds.forEach((kind, k) => {
    globalThis[kind] = new Proxy(own[k], { construct(target, args) {
      const array = new target(...args);
      if (!(args[0] instanceof ArrayBuffer)) bytes += array.byteLength;
      return array;
    } });
  });
  try { run(); } finally { kinds.forEach((kind, k) => { globalThis[kind] = own[k]; }); }
  return bytes;
}

// The bytes of the level vectors these parts make in one traversal a player of each mode. (The strength tables a shard
// makes on its way are counted elsewhere, and of other kinds.)
function levelBytes(kernelSpot, slots, { upper, shards }, modes) {
  const n = kernelSpot.hands.map(({ c1 }) => c1.length);
  let bytes = 0;
  for (const part of [upper, ...shards.map(({ part: shard }) => shard)]) part?.begin(0);
  for (const mode of modes) {
    for (const pl of [0, 1]) {
      const reach = new Float64Array(slots * n[1 - pl]);
      const sums = new Float64Array(slots * n[pl]);
      const outs = shards.map(({ entries }) => new Float64Array(entries.length * n[pl]));
      bytes += madeBy(['Float64Array'], () => {
        // (As the split order does it: with no exit there is nothing to bring down, and nobody to ask.)
        if (slots > 0) {
          upper?.topDown(pl, mode, reach);
          shards.forEach(({ part }, k) => part.evaluate(pl, mode, reach, outs[k]));
        }
        upper?.bottomUp(pl, mode, sums);
      });
    }
  }
  return bytes;
}

test('the estimate counts the scratch memory of every holder to the byte, with the lanes chosen, off or forced', () => {
  const depths = new Set();
  // Its turns come to the same river at two depths: after a bet and a call, and after a check, a bet and a call.
  const twice = { ...FLOP, pot: 10, stack: 80, ranges: [{ KK: 1 }, { 99: 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0, allInMaxSpr: 3 } };
  // An answer with seven actions: more than any other here.
  const seven = { ...TURN, pot: 10, stack: 40, ranges: [{ KK: 1 }, { 99: 1 }], tree: { bet: [0.5], raise: [0.25, 0.5, 1], maxRaises: 1, allInMaxSpr: 10 },
    line: [{ player: 0, kind: 'bet', to: 5 }], observed: { player: 1, kind: 'raise', to: 21 } };
  // The last one starts after a check: its first decision has more actions than any other.
  const started = { ...presetSpec('river', 'light'), tree: { bet: [0.33, 0.75, 1.5], raise: [], maxRaises: 0 } };
  for (const [description, options] of [[FLOP], [TURN], [ALL_IN], [presetSpec('river', 'light')], [presetSpec('turn', 'big')], [twice], [seven], [started, { rootState: { player: 1, checked: true } }], [ICM_FLOP], [ICM_TURN]]) {
    const kernelSpot = prepareKernelSpot(description, options);
    const utility = utilityOf(kernelSpot);
    const { templates } = kernelSpot.templateSet;
    const nodes = templates.reduce((sum, T) => sum + T.size, 0);
    const decisions = templates.reduce((sum, T) => sum + T.decisions, 0);
    // The templates and the layout as they are in memory: their typed arrays, 52 bytes a node and 96 a decision for the rest.
    const typed = (value) => (ArrayBuffer.isView(value) ? value.byteLength : Array.isArray(value) || (value && typeof value === 'object') ? Object.values(value).reduce((sum, item) => sum + typed(item), 0) : 0);
    const held = typed(templates) + typed(kernelSpot.layout.templates);
    // A tournament spot's estimate is not the chip one: the lanes a chip solve would take are not taken.
    if (description.utility) assert.notEqual(estimateKernelBytes(kernelSpot).coordinator.scratch, estimateKernelBytes(kernelSpot, { general: false }).coordinator.scratch);
    for (const lanes of lanesOf(kernelSpot)) {
      for (const threads of [0, 1, 2, 4]) {
        const plan = planSplit(kernelSpot, { threads });
        const estimate = estimateKernelBytes(kernelSpot, { threads, lanes });
        const upper = createPart({ spot: kernelSpot, utility, lanes, role: 'upper' });
        const shards = plan.entries.map((entries) => ({ entries, part: createPart({ spot: kernelSpot, utility, lanes, role: 'shard', entries }) }));
        const holders = plan.split ? [{ upper, shards: [] }, ...shards.map((shard) => ({ upper: null, shards: [shard] }))] : [{ upper, shards }];
        const shares = threads === 0 ? [estimate.coordinator] : plan.split ? [estimate.coordinator, ...estimate.workers] : [estimate.workers[0]];
        assert.equal(holders.length, shares.length);
        holders.forEach((holder, h) => {
          const parts = [holder.upper, ...holder.shards.map(({ part }) => part)].filter(Boolean);
          const fixed = parts.reduce((sum, part) => sum + part.scratchBytes, 0);
          const levels = levelBytes(kernelSpot, plan.slots, holder, [0]);
          depths.add(levels);
          const label = `${kernelSpot.street} lanes ${lanes} threads ${threads} holder ${h}`;
          assert.equal(shares[h].scratch, fixed + levels, label);
          // Each part makes them for itself, next to the holder's own and the ones it was given.
          assert.equal(shares[h].templates, (parts.length + 2) * (held + 52 * nodes + 96 * decisions), `${label}: templates`);
        });
        // A coordinator with one whole worker solves nothing itself.
        if (threads === 1) assert.equal(estimate.coordinator.templates, 2 * (held + 52 * nodes + 96 * decisions));
        if (threads === 1) assert.deepEqual([estimate.coordinator.storage, estimate.coordinator.tables, estimate.coordinator.scratch, estimate.coordinator.messages], [0, 0, 0, 0]);
        assert.equal(estimate.storage, kernelSpot.layout.cells * 8);
      }
    }
  }
  assert.ok(depths.size > 10, `${depths.size} different sizes of level vectors`);
});

test('a part makes the scratch memory its estimate says, not a byte more or less, however small the tree or the ranges', () => {
  const KINDS = ['Float64Array', 'Float32Array', 'Int32Array', 'Uint16Array', 'Uint8Array'];
  // Nothing behind (a block of one node) and two hands a player: what every part has besides its levels weighs most.
  const nothing = { ...presetSpec('river', 'light'), stack: 0, ranges: [{ KK: 1, QJs: 1 }, { 99: 1, '65s': 1 }] };
  const tiny = { ...presetSpec('river', 'light'), ranges: [{ KK: 1 }, { 99: 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0 } };
  for (const description of [nothing, { ...nothing, street: 'turn', board: nothing.board.slice(0, 4) }, tiny, FLOP, TURN, ALL_IN, presetSpec('river', 'light'), ICM_FLOP, ICM_TURN]) {
    const kernelSpot = prepareKernelSpot(description);
    const utility = utilityOf(kernelSpot);
    const { slots, entries: [entries] } = planSplit(kernelSpot, { threads: 0 });
    for (const lanes of lanesOf(kernelSpot)) {
      let upper;
      let shard;
      const made = madeBy(KINDS, () => {
        upper = createPart({ spot: kernelSpot, utility, lanes, role: 'upper' });
        shard = createPart({ spot: kernelSpot, utility, lanes, role: 'shard', entries });
      });
      // (Each part makes its spot again: the hands and the templates, counted elsewhere.)
      let bytes = made - 2 * madeBy(KINDS, () => ownSpot(kernelSpot)) - upper.storageBytes - shard.storageBytes;
      assert.equal(bytes, upper.scratchBytes + shard.scratchBytes, `${kernelSpot.street}, stack ${description.stack}, lanes ${lanes}: from the start`);
      bytes += levelBytes(kernelSpot, slots, { upper, shards: [{ part: shard, entries }] }, [0, 1, 2]);
      const { scratch } = estimateKernelBytes(kernelSpot, { lanes }).coordinator;
      assert.equal(bytes, scratch, `${kernelSpot.street}, stack ${description.stack}, lanes ${lanes}`);
    }
  }
});

test('near the default limit a spot is taken as long as what it holds fits', () => {
  const flop = { schemaVersion: 1, street: 'flop', line: null, observed: null };
  const classes = (...list) => Object.fromEntries(list.map((name) => [name, 1]));
  // Few hands and deep trees: hundreds of templates with thousands of nodes, and a part keeps the lists of one block; and
  // levels that no traversal reaches.
  const kings = { ...flop, board: ['Ks', 'Kd', '2c'], tree: { bet: [0.34, 0.67, 1], raise: [0.49, 0.74, 0.99], maxRaises: 3, allInThreshold: 1, allInMaxSpr: 0 } };
  const observed = { ...kings, pot: 17, stack: 850.2667, ranges: [classes('AQs'), classes('KJs', 'J2s')] };
  const capped = { ...kings, tree: { bet: [0.24, 0.71, 1.16], raise: [0.31, 0.76, 1.28], maxRaises: 3, allInThreshold: 0.87, allInMaxSpr: 1.99 } };
  const checked = { rootState: { player: 1, checked: true } };
  const spots = [
    [{ ...flop, board: ['As', '9d', '4c'], pot: 12, stack: 205.2916, ranges: [classes('AKs', 'QJs', 'T8s'), classes('76s', 'JTs')], tree: { bet: [0.22, 0.42, 0.73], raise: [0.32, 0.61, 1.1], maxRaises: 3 } }],
    ...[50, 50.05].map((to) => [{ ...observed, observed: { player: 0, kind: 'bet', to } }]),
    [{ ...kings, pot: 12.1586, stack: 861.2115, ranges: [classes('KQs', 'Q2s'), classes('KJs', 'J2s')] }, checked],
    [{ ...kings, pot: 9.286, stack: 1315.6714, ranges: [classes('KQs'), classes('KJs')] }, checked],
    [{ ...capped, pot: 14.6794, stack: 722.7009, ranges: [classes('KK'), classes('QJs', 'K2s')], observed: { player: 0, kind: 'bet', to: 44.2258 } }],
    [{ ...capped, pot: 14.7877, stack: 1196.5342, ranges: [classes('K2s'), classes('KJs')], observed: { player: 0, kind: 'bet', to: 44.3737 } }],
  ];
  for (const [description, options] of spots) {
    const { total, storage } = estimateKernelBytes(prepareKernelSpot(description, options));
    assert.ok(total <= KERNEL_LIMITS.maxBytes && total > KERNEL_LIMITS.maxBytes - 2 ** 20, `${total} bytes`);
    // One byte less, and it is refused.
    assert.equal(prepareKernelSpot(description, { ...options, maxBytes: total }).layout.cells * 8, storage);
    assert.throws(() => prepareKernelSpot(description, { ...options, maxBytes: total - 1 }), { code: 'SOLVER_TOO_LARGE' });
  }
});

// (All in on the flop: the turn below it has one way on, to the river.)
const FLOP_ALL_IN = { ...ALL_IN, street: 'flop', board: ALL_IN.board.slice(0, 3) };
for (const [street, description] of [['flop', FLOP], ['turn', TURN], ['flop, all in', FLOP_ALL_IN], ['turn, all in', ALL_IN], ['river', presetSpec('river', 'light')]]) test(`the estimate counts each holder storage and strength tables exactly, overlapping runouts included: ${street}`, () => {
  const kernelSpot = prepareKernelSpot(description);
  const utility = chipUtility(kernelSpot);
  const n = [kernelSpot.hands[0].c1.length, kernelSpot.hands[1].c1.length];
  // A table holds, per hand, its place in the order (four bytes), its two sweep bounds (two each) and its two cards (one each).
  assert.equal(estimateKernelBytes(kernelSpot).coordinator.tables % ((n[0] + n[1]) * 10), 0);
  if (street === 'river') assert.equal(estimateKernelBytes(kernelSpot).coordinator.tables, (n[0] + n[1]) * 10);
  // One traversal of each player through a holder's parts builds every strength table it can reach.
  const runUpper = (upper, slots) => {
    upper.begin(0);
    for (const pl of [0, 1]) {
      upper.topDown(pl, 0, new Float64Array(slots * n[1 - pl]));
      upper.bottomUp(pl, 0, new Float64Array(slots * n[pl]));
    }
  };
  const runShard = (shard, slots, entries) => {
    shard.begin(0);
    for (const pl of [0, 1]) shard.evaluate(pl, 0, new Float64Array(slots * n[1 - pl]).fill(1), new Float64Array(entries * n[pl]));
  };
  const total = (parts, key) => parts.reduce((sum, part) => sum + part[key], 0);
  let whole = 0;
  for (const threads of [0, 1, 2, 4]) {
    const plan = planSplit(kernelSpot, { threads });
    const estimate = estimateKernelBytes(kernelSpot, { threads });
    const upper = createPart({ spot: kernelSpot, utility, role: 'upper' });
    runUpper(upper, plan.slots);
    const shards = plan.entries.map((entries) => {
      const shard = createPart({ spot: kernelSpot, utility, role: 'shard', entries });
      runShard(shard, plan.slots, entries.length);
      return shard;
    });
    const holders = plan.split ? [[upper], ...shards.map((shard) => [shard])] : [[upper, shards[0]]];
    const shares = threads === 0 ? [estimate.coordinator] : plan.split ? [estimate.coordinator, ...estimate.workers] : [estimate.workers[0]];
    if (threads === 4 && street === 'flop') assert.deepEqual(plan.entries.map((list) => list.length / plan.slots), [13, 12, 12, 12]);
    // The total is every holder's share, the coordinator's and each worker's, summed from its parts.
    const shareOf = (share) => share.storage + share.tables + share.scratch + share.messages + share.templates + share.base;
    assert.equal(estimate.workers.length, threads === 0 ? 0 : plan.split ? plan.entries.length : 1);
    assert.equal(estimate.total, shareOf(estimate.coordinator) + estimate.workers.reduce((sum, share) => sum + shareOf(share), 0));
    assert.ok(estimate.workers.every((share) => share.base > 0 && share.storage > 0 === kernelSpot.layout.cells > 0));
    // Message buffers, from the plan alone: each holder's child vectors (both players) and the slot reach it reads;
    // the split order's slot reach and sums (both players); with shard workers, every child vector arriving at the
    // coordinator, held twice for a moment by the transfer.
    const maxN = Math.max(n[0], n[1]);
    const order = plan.slots * 16 * (n[0] + n[1]);
    const own = (list) => list.length * 8 * (n[0] + n[1]) + plan.slots * 8 * maxN;
    const entriesAll = plan.entries.reduce((sum, list) => sum + list.length, 0);
    if (threads === 0) assert.equal(estimate.coordinator.messages, own(plan.entries[0]) + order);
    else if (!plan.split) {
      assert.equal(estimate.coordinator.messages, 0);
      assert.equal(estimate.workers[0].messages, own(plan.entries[0]) + order);
    } else {
      assert.equal(estimate.coordinator.messages, plan.slots * 8 * maxN + order + entriesAll * 16 * maxN, `messages of the coordinator with ${threads} threads`);
      plan.entries.forEach((list, h) => assert.equal(estimate.workers[h].messages, own(list), `messages of worker ${h}`));
    }
    holders.forEach((parts, h) => {
      assert.equal(total(parts, 'storageBytes'), shares[h].storage, `storage of holder ${h} with ${threads} threads`);
      assert.equal(total(parts, 'tableBytes'), shares[h].tables, `tables of holder ${h} with ${threads} threads`);
    });
    // A runout two shard workers both reach (a turn of one and a river of the other) is built, and counted, in both.
    if (threads === 0) whole = shards[0].tableBytes;
    else if (plan.split && street === 'flop') assert.ok(shards.reduce((sum, shard) => sum + shard.tableBytes, 0) > whole, 'the workers build overlapping runouts');
  }
});

test('the estimate carries the measured base of the process and of each worker', () => {
  // Measured (PR body): what a process and a worker thread hold before any solve. The other shares are computed above.
  assert.deepEqual(BASE_BYTES, { process: 64 * 1024 ** 2, worker: 24 * 1024 ** 2 });
  const kernelSpot = prepareKernelSpot(TURN);
  for (const [threads, bytes] of [[0, 64], [1, 64 + 24], [2, 64 + 2 * 24], [4, 64 + 4 * 24]]) {
    const { total } = estimateKernelBytes(kernelSpot, { threads });
    assert.ok(total > bytes * 1024 ** 2 && total < (bytes + 8) * 1024 ** 2, `threads ${threads}: ${total}`);
  }
});

test('the coordinator of one whole worker makes nothing to solve with, as its estimate says', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const { Float64Array: wide } = globalThis;
  // From the last worker's answer to its start until the solver is there, only the coordinator runs.
  const madeBy = async (threads) => {
    let made = 0;
    let answers = 0;
    const { createWorker } = fakeWorkers({ tamper: ({ message }) => {
      answers += 1;
      if (answers === threads) globalThis.Float64Array = new Proxy(wide, { construct(target, args) { made += 1; return new target(...args); } });
      return message;
    } });
    try { await (await createWorkerSolver({ kernelSpot, threads, createWorker, ...FAST })).close(); } finally { globalThis.Float64Array = wide; }
    return made;
  };
  assert.equal(await madeBy(1), 0);
  assert.ok(await madeBy(2) > 0, 'the vectors of the split, where there is one');
});

test('a solve over the limit is refused before any worker starts; at the limit it starts', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  for (const threads of [0, 1, 2]) {
    const { total } = estimateKernelBytes(kernelSpot, { threads });
    const fakes = fakeWorkers();
    await assert.rejects(createWorkerSolver({ kernelSpot, threads, maxBytes: total - 1, createWorker: fakes.createWorker }), { code: 'SOLVER_TOO_LARGE' });
    // A limit of a byte, or of less, is a limit.
    for (const maxBytes of [1, 0.5]) await assert.rejects(createWorkerSolver({ kernelSpot, threads, maxBytes, createWorker: fakes.createWorker }), { code: 'SOLVER_TOO_LARGE' });
    assert.equal(fakes.created.length, 0);
    for (const maxBytes of [total, total + 1]) {
      const solver = await createWorkerSolver({ kernelSpot, threads, maxBytes, createWorker: fakes.createWorker, ...FAST });
      assert.equal(solver.bytes, total);
      assert.deepEqual(await solver.close(), { confirmed: true });
    }
  }
});

test('a tournament spot is measured with its general utility: taken at that many bytes, refused at one less', async () => {
  for (const description of [ICM_TURN, ICM_FLOP]) {
    const { geometry } = (({ utility: _utility, ...rest }) => ({ geometry: rest }))(description);
    const general = estimateKernelBytes(prepareKernelSpot(geometry), { threads: 0, general: true }).total;
    const chips = estimateKernelBytes(prepareKernelSpot(geometry), { threads: 0 }).total;
    assert.notEqual(general, chips, `${description.street}: the two utilities differ in what they hold`);
    // The preparation of the spot: at its general size, not its size in chips.
    assert.equal(prepareKernelSpot(description, { maxBytes: general }).bytes, general);
    assert.throws(() => prepareKernelSpot(description, { maxBytes: general - 1 }), { code: 'SOLVER_TOO_LARGE' });
    const kernelSpot = prepareKernelSpot(description);
    for (const threads of [0, 1, 2]) {
      const { total } = estimateKernelBytes(kernelSpot, { threads, general: true });
      assert.equal(total, estimateKernelBytes(kernelSpot, { threads }).total, 'the spot says its utility');
      const fakes = fakeWorkers();
      await assert.rejects(createWorkerSolver({ kernelSpot, threads, maxBytes: total - 1, createWorker: fakes.createWorker }), { code: 'SOLVER_TOO_LARGE' });
      assert.equal(fakes.created.length, 0);
      const solver = await createWorkerSolver({ kernelSpot, threads, maxBytes: total, createWorker: fakes.createWorker, ...FAST });
      assert.equal(solver.bytes, total);
      assert.deepEqual(await solver.close(), { confirmed: true });
    }
  }
});

test('a general utility on workers: the storage and the two gains of the same solve in this thread, whole or split', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  // Each player's own values differ (a mix-up of the two players changes the numbers).
  const table = utilityTable(kernelSpot, {
    fold: (amount, folder, p) => (folder === p ? -amount / 2 - p : amount + 2 * p),
    showdown: (amount, p) => ({ win: amount + 3 * p, lose: -amount + p, tie: 0.4 * amount - p }),
  });
  const local = await createWorkerSolver({ kernelSpot, threads: 0, utility: table });
  for (let it = 0; it < 3; it += 1) await local.iterate();
  const want = await local.exploitability();
  const wantBytes = kernelBytes(await local.exportFinal());
  assert.ok(want.gains[0] !== want.gains[1], 'the two gains differ');
  for (const threads of [1, 2]) {
    const fakes = fakeWorkers();
    const solver = await createWorkerSolver({ kernelSpot, threads, utility: table, createWorker: fakes.createWorker, ...FAST });
    for (let it = 0; it < 3; it += 1) await solver.iterate();
    const got = await solver.exploitability();
    assert.ok(Object.is(got.gains[0], want.gains[0]) && Object.is(got.gains[1], want.gains[1]), `threads ${threads}: ${JSON.stringify(got)}`);
    const bytes = kernelBytes(await solver.exportFinal());
    assert.ok(bytes.regrets.equals(wantBytes.regrets) && bytes.sums.equals(wantBytes.sums), `threads ${threads}: storage`);
  }
});
