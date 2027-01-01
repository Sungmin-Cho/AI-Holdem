// A flop solve whose hot loops run in WebAssembly (#502), as the lab solves one: on worker threads or in this one
// (tools/solver-workers.js), after a check of the machine (tools/solver-hot-check.js), within the limit it was admitted with
// (training/solver/flop-limits.js), and on the JavaScript kernel wherever WebAssembly cannot be had, with the same numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FLOP_CHILD_BYTES, FLOP_HOT, admitFlop, admitFlopAt, flopBytes, flopQueryBytes, perIterationMs } from '../training/solver/flop-limits.js';
import { HOT_LIMIT, heapPlan, hotChoice, laneChoice } from '../training/solver/kernel-heap.js';
import { NODE } from '../training/solver/kernel-base.js';
import { forgetHotModule } from '../training/solver/kernel-hot.js';
import { BASE_BYTES, estimateKernelBytes, exportNeed, kernelBudget, planSplit, queryArenaVectors, queryTableBytes } from '../training/solver/kernel-split.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { chipUtility } from '../training/solver/kernel-utility.js';
import { createPart } from '../training/solver/kernel.js';
import { packLocks } from '../training/solver/locks.js';
import { normalizeSpec } from '../training/solver/spot.js';
import { createLabSolve } from '../tools/lab-solver-job.js';
import { CHECK, checkAnswer, forgetHotCheck, hotCheck, hotCheckBytes } from '../tools/solver-hot-check.js';
import { createLocalSolver } from '../training/solver/kernel-split.js';
import { createWorkerSolver, engineOf } from '../tools/solver-workers.js';
import { fakeWorkers } from './helpers/fake-solver-worker.mjs';
import { kernelBytes, spec } from './helpers/solver-kernel-fixtures.mjs';

const HOT = { limit: HOT_LIMIT };
const PAGE = 65_536;
const FLOP = spec({ street: 'flop', board: ['Ks', '9d', '4c'], pot: 5.5, stack: 5,
  ranges: [{ AA: 1, KQs: 1, T9s: 0.5, '76s': 1 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0 } });
const TURN = { ...FLOP, street: 'turn', board: [...FLOP.board, '7h'] };
const RIVER = { ...FLOP, street: 'river', board: [...TURN.board, '2h'] };
const ICM = { ...FLOP, utility: { kind: 'icm', stacks: [5, 7.5, 9], payouts: [6500, 3500], seats: [0, 1] } };
const codeOf = async (fn) => { try { await fn(); return null; } catch (error) { return error.code ?? error.message; } };
const engineIs = (solver, name, reason = null) => assert.deepEqual(solver.engine, { name, reason });

async function solve(kernelSpot, options, iterations = 3) {
  const solver = await createWorkerSolver({ kernelSpot, ...options });
  const gaps = [];
  for (let k = 0; k < iterations; k += 1) { await solver.iterate(); gaps.push(await solver.exploitability()); }
  return { solver, gaps, bytes: kernelBytes(await solver.exportFinal()) };
}
const sameAs = (js, run, label) => {
  assert.deepEqual(run.gaps, js.gaps, label);
  assert.ok(run.bytes.regrets.equals(js.bytes.regrets) && run.bytes.sums.equals(js.bytes.sums), label);
};
/** Runs `run` with members of WebAssembly replaced (null: without it), and what was learnt of it forgotten before and after. */
async function withWasm(changes, run) {
  const real = globalThis.WebAssembly;
  const fresh = () => { forgetHotModule(); forgetHotCheck(); };
  fresh();
  globalThis.WebAssembly = changes === null ? undefined : { ...Object.fromEntries(Object.getOwnPropertyNames(real).map((key) => [key, real[key]])), ...changes(real) };
  try { return await run(); } finally { globalThis.WebAssembly = real; fresh(); }
}
/**
 * WebAssembly instances of which `change(name, args)` runs after a function did (its arguments; the memory is the heap's):
 * after any of them, or after the one named `only`, the others called as they are (a check makes millions of calls).
 */
const tampered = (change, only = null) => (real) => ({ Instance: function Instance(module, imports) {
  const { exports } = new real.Instance(module, imports);
  return { exports: Object.fromEntries(Object.entries(exports).map(([name, fn]) => [name, only !== null && name !== only ? fn : (...args) => { fn(...args); change(name, args, imports.m.memory.buffer); }])) };
} });

test('a hot solve on 0, 1, 2 and 5 threads is the JavaScript one bit for bit, every shard in a heap', async () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const js = await solve(kernelSpot, { threads: 0 });
  assert.equal(js.solver.engine, null);
  for (const threads of [0, 1, 2, 5]) {
    const run = await solve(kernelSpot, { threads, hot: HOT });
    engineIs(run.solver, 'wasm');
    sameAs(js, run, `${threads} threads`);
  }
});

test('what leaves a hot solve is a copy on buffers of its own, and the solve goes on after one', async () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  for (const threads of [0, 1, 2]) {
    const solver = await createWorkerSolver({ kernelSpot, threads, hot: HOT });
    await solver.iterate();
    const copy = await solver.copyStorage();
    const first = kernelBytes(copy);
    await solver.iterate();
    assert.ok(kernelBytes(copy).sums.equals(first.sums), 'a later iteration does not change it');
    const pages = await solver.exportFinal();
    for (const page of [...copy.regrets, ...copy.sums, ...pages.regrets, ...pages.sums]) assert.equal(page.byteLength, page.buffer.byteLength);
    assert.ok(!kernelBytes(pages).sums.equals(first.sums));
    assert.deepEqual([solver.state, solver.iteration], ['closed', 2], 'an ended solve still says how far it came');
    engineIs(solver, 'wasm');
    assert.equal(await codeOf(() => solver.iterate()), 'SOLVER_CLOSED');
  }
});

test('an export whose copy does not fit the limit is refused before anything is asked for, and the solve goes on; at the limit it is given', async () => {
  hotCheck(); // (made: these limits are for the solve)
  const kernelSpot = prepareKernelSpot(FLOP);
  for (const threads of [0, 1, 2]) {
    const budget = kernelBudget(kernelSpot, { threads, general: false, hot: HOT });
    const need = exportNeed(budget.hot, budget.total, () => true);
    // What is held when it is exported: the solve, a copy of every heap's storage (all but the upper part's), and what queries left.
    const holders = threads === 0 ? [budget.hot.coordinator] : budget.hot.workers;
    const inHeaps = kernelSpot.layout.cells * 8 - 8 * planSplit(kernelSpot, { threads }).pageCells.upper;
    assert.ok(budget.hot.kept > 0);
    assert.equal(holders.reduce((sum, { hot }) => sum + hot.storage, 0), inHeaps);
    assert.equal(need, budget.total + budget.hot.kept + inHeaps);
    assert.ok(budget.hot.exportBytes <= need);
    assert.equal(budget.hot.exportBytes, budget.hot.total + budget.hot.kept + inHeaps);
    const tight = await createWorkerSolver({ kernelSpot, threads, hot: HOT, maxBytes: need - 1 });
    engineIs(tight, 'wasm');
    await tight.iterate();
    assert.equal(await codeOf(() => tight.exportFinal()), 'SOLVER_TOO_LARGE');
    assert.equal(tight.state, 'ready');
    assert.equal(await tight.iterate(), 2);
    await tight.close();
    const fits = await createWorkerSolver({ kernelSpot, threads, hot: HOT, maxBytes: need });
    await fits.iterate();
    assert.equal((await fits.exportFinal()).regrets.length > 0, true);
    // The JavaScript kernel hands its storage over: its limit is what it was.
    const plain = await createWorkerSolver({ kernelSpot, threads, maxBytes: budget.plain.total });
    await plain.iterate();
    assert.equal(await codeOf(() => plain.exportFinal()), null);
  }
});

test('the check has let go of its heap when it returns, whichever answer it is compared with', () => {
  // Collected by the check itself: nothing here asks for it, and a registry (unlike a WeakRef) keeps nothing until the job ends.
  const script = `
    import { hotCheck } from './tools/solver-hot-check.js';
    const Real = WebAssembly.Memory; let made = 0; const gone = [];
    const registry = new FinalizationRegistry((k) => gone.push(k));
    WebAssembly.Memory = function Memory(options) { const memory = new Real(options); registry.register(memory, made); made += 1; return memory; };
    const said = hotCheck(...JSON.parse(process.argv[1]));
    for (let k = 0; k < 400 && gone.length < made; k += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    console.log(JSON.stringify([said, made, gone]));`;
  for (const [args, reason] of [[[], null], [['another answer'], 'pin-stale']]) {
    const run = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script, JSON.stringify(args)], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 60_000 });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), [{ passed: true, reason }, 1, [0]]);
  }
});

test('an ended local solve lets go of its heaps though its handle is kept', () => {
  const script = `
    import { createWorkerSolver } from './tools/solver-workers.js';
    import { prepareKernelSpot } from './training/solver/kernel-tree.js';
    const refs = []; const Real = WebAssembly.Memory;
    WebAssembly.Memory = function Memory(options) { const memory = new Real(options); refs.push(new WeakRef(memory.buffer)); return memory; };
    const kernelSpot = prepareKernelSpot(${JSON.stringify(FLOP)});
    const kept = [];
    for (const end of ['close', 'exportFinal']) { const solver = await createWorkerSolver({ kernelSpot, hot: { limit: 2 ** 31 } }); await solver.iterate(); await solver[end](); kept.push(solver); }
    // (What deref() gave stays until the end of its job: look once, after the collections.)
    for (let k = 0; k < 5; k += 1) { await new Promise((resolve) => setTimeout(resolve, 5)); gc(); }
    console.log(JSON.stringify([refs.length, refs.filter((ref) => ref.deref()).length, kept.map(({ iteration, state, engine }) => [iteration, state, engine.name])]));`;
  const run = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  // One memory of the check, one of each solve.
  assert.deepEqual(JSON.parse(run.stdout), [3, 0, [[1, 'closed', 'wasm'], [1, 'closed', 'wasm']]]);
});

// ------------------------------------------------------------ what a worker says of itself
test('a worker is asked for hot loops and says how it runs; one that was not asked says nothing, and one that says it wrongly fails the start', async () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const asked = fakeWorkers();
  const hot = await createWorkerSolver({ kernelSpot, threads: 2, hot: HOT, createWorker: asked.createWorker });
  engineIs(hot, 'wasm');
  for (const worker of asked.created) {
    assert.deepEqual(worker.received[0].hot, HOT);
    assert.deepEqual(worker.answers[0].engine, { name: 'wasm', reason: null });
  }
  await hot.close();
  for (const options of [{}, { hot: false }]) {
    const fakes = fakeWorkers();
    const plain = await createWorkerSolver({ kernelSpot, threads: 2, ...options, createWorker: fakes.createWorker });
    assert.equal(plain.engine, null);
    for (const worker of fakes.created) assert.ok(!('hot' in worker.received[0]) && !('engine' in worker.answers[0]), 'the messages are those of before');
    await plain.close();
  }
  for (const engine of [undefined, null, 'wasm', {}, { name: 'wasm', reason: 'shape' }, { name: 'js', reason: null }, { name: 'js', reason: 'check-failed' }, { name: 'other', reason: null }]) {
    const fakes = fakeWorkers({ tamper: ({ worker, message }) => { if (worker.index === 1 && message.type === 'ready') { if (engine === undefined) delete message.engine; else message.engine = engine; } return message; } });
    assert.equal(await codeOf(() => createWorkerSolver({ kernelSpot, threads: 2, hot: HOT, createWorker: fakes.createWorker })), 'SOLVER_WORKER_FAILED', JSON.stringify(engine));
  }
  for (const wrong of [true, null, {}, { limit: 1 }, { limit: HOT_LIMIT + PAGE }]) assert.equal(await codeOf(() => createWorkerSolver({ kernelSpot, hot: wrong })), 'SOLVER_SPEC_INVALID', JSON.stringify(wrong));
});

test('a worker without memory for its heap solves on ordinary arrays beside one with: a mixed solve, the same numbers', async () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const js = await solve(kernelSpot, { threads: 0 });
  // The check has one memory, the first worker the second, the other worker none.
  let made = 0;
  const mixed = await withWasm((real) => ({ Memory: function Memory(options) { made += 1; if (made > 2) throw new RangeError('injected'); return new real.Memory(options); } }),
    () => solve(kernelSpot, { threads: 2, hot: HOT, createWorker: fakeWorkers().createWorker }));
  engineIs(mixed.solver, 'mixed', 'no-memory');
  sameAs(js, mixed, 'mixed');
  // Only what is in a heap is copied when it is exported.
  made = 0;
  await withWasm((real) => ({ Memory: function Memory(options) { made += 1; if (made > 2) throw new RangeError('injected'); return new real.Memory(options); } }), async () => {
    const budget = kernelBudget(kernelSpot, { threads: 2, general: false, hot: HOT });
    const need = exportNeed(budget.hot, budget.total, (h) => h === 0);
    assert.ok(need < exportNeed(budget.hot, budget.total, () => true));
    // Which worker's it is counts: the other one's storage is not as large.
    assert.notEqual(need, exportNeed(budget.hot, budget.total, (h) => h === 1));
    const fakes = fakeWorkers();
    const tight = await createWorkerSolver({ kernelSpot, threads: 2, hot: HOT, maxBytes: need - 1, createWorker: fakes.createWorker });
    engineIs(tight, 'mixed', 'no-memory');
    await tight.iterate();
    assert.equal(await codeOf(() => tight.exportFinal()), 'SOLVER_TOO_LARGE');
    assert.ok(fakes.created.every(({ received }) => received.every(({ type }) => type !== 'export')), 'no worker was asked');
    assert.equal(tight.state, 'ready');
    assert.equal(await tight.iterate(), 2);
    await tight.close();
    // (The check is known by now and makes no memory again.)
    made = 1;
    const solver = await createWorkerSolver({ kernelSpot, threads: 2, hot: HOT, maxBytes: need, createWorker: fakeWorkers().createWorker });
    engineIs(solver, 'mixed', 'no-memory');
    await solver.iterate();
    assert.equal(await codeOf(() => solver.exportFinal()), null);
  });
});

test('a shard with no entries says nothing of how it runs, and what the shards are together passes it over (#568)', () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const { engine } = createPart({ spot: kernelSpot, utility: chipUtility(kernelSpot), role: 'shard', entries: [], hot: HOT });
  assert.equal(engine, null);
  const wasm = { name: 'wasm', reason: null };
  assert.deepEqual(engineOf([engine, wasm]), wasm);
  assert.deepEqual(engineOf([engine, { name: 'js', reason: 'shape' }], 'pin-stale'), { name: 'js', reason: 'shape' });
  assert.equal(engineOf([engine], 'pin-stale'), null);
});

// ------------------------------------------------------------ the check
test('workers whose heaps cannot take the shape of the spot solve on ordinary arrays and say so', async () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const js = await solve(kernelSpot, { threads: 0 }, 2);
  const run = await solve(kernelSpot, { threads: 2, hot: { limit: 3 * PAGE } }, 2);
  engineIs(run.solver, 'js', 'shape');
  sameAs(js, run, 'shape');
});

test('a flop with a locked decision is the JavaScript kernel\'s though hot loops are asked for', async () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const { templateSet: { templates, root }, layout, hands } = kernelSpot;
  const T = templates[root];
  assert.equal(T.kind[0], NODE.DECISION);
  const count = hands[T.player[0]].c1.length;
  // The first decision of the tree is the first by ordinal: every hand of it takes the first action.
  const strategy = new Float64Array(T.childCount[0] * count).fill(1, 0, count);
  const nodes = Array.from({ length: layout.decisionInstances }, () => ({}));
  const locks = packLocks(nodes, new Map([[nodes[0], strategy]]));
  const js = await solve(kernelSpot, { threads: 0, locks });
  assert.notDeepEqual(js.gaps, (await solve(kernelSpot, { threads: 0 })).gaps, 'the lock is in force');
  for (const threads of [0, 2]) {
    const fakes = fakeWorkers();
    const run = await solve(kernelSpot, { threads, locks, hot: HOT, createWorker: fakes.createWorker });
    assert.equal(run.solver.engine, null);
    assert.ok(fakes.created.every(({ received: [init] }) => !('hot' in init)));
    sameAs(js, run, `${threads} threads`);
  }
});

test('the check of the machine: its written answer is the JavaScript kernel\'s here, and WebAssembly gives it', () => {
  const kernelSpot = prepareKernelSpot(CHECK.spec);
  assert.equal(checkAnswer(createLocalSolver({ spot: kernelSpot })), CHECK.pin);
  // Hands of both parities, decisions of two, three and four actions: what the check has to go through.
  assert.deepEqual(kernelSpot.layout.counts.map((n) => n % 2).sort(), [0, 1]);
  assert.deepEqual([...new Set(kernelSpot.templateSet.templates.flatMap((T) => Array.from(T.childCount)))].filter((count) => count > 1).sort(), [2, 3, 4]);
  forgetHotCheck();
  assert.deepEqual(hotCheck(), { passed: true, reason: null });
  assert.equal(hotCheck(), hotCheck(), 'asked once');
});

test('loops that give another number, whichever they are, do not pass the check, and the solve runs on the JavaScript kernel', async () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const js = await solve(kernelSpot, { threads: 0 }, 2);
  // Each function the check goes through, its result changed by the last bit of one number. Of `learn` also the discount
  // of the other sign: what a wrong selection would do.
  const last = (buffer, at) => { const bits = new BigInt64Array(buffer, at, 1); bits[0] ^= 1n << 30n; };
  const names = new Set();
  await withWasm(tampered((name) => { names.add(name); }), () => hotCheck());
  const families = [...names].sort();
  assert.deepEqual(families, ['add2', 'add3', 'add4', 'addTo', 'average2', 'average3', 'average4', 'best2', 'best3', 'best4', 'copy', 'fold2', 'fold4', 'fold8',
    'learn2', 'learn3', 'learn4', 'showdown2', 'showdown4', 'showdown8', 'split2', 'split3', 'split4']);
  const written = (name, args, buffer) => {
    if (/^(learn|add\d|best)/.test(name)) return name.startsWith('learn') ? args[4] : args[3];
    if (/^(split|average)/.test(name)) return name.startsWith('split') ? args[4] : args[4];
    if (/^(fold|showdown)/.test(name)) return new Int32Array(buffer, args[0], 48)[24];
    return args[0];
  };
  for (const family of families) {
    const verdict = await withWasm(tampered((name, args, buffer) => last(buffer, written(name, args, buffer)), family), () => hotCheck());
    assert.deepEqual(verdict, { passed: false, reason: 'check-failed' }, family);
  }
  const failed = await withWasm((real) => ({ Instance: function Instance(module, imports) {
    const { exports } = new real.Instance(module, imports);
    return { exports: { ...exports, learn2: (r, n, v, stride, out, discount) => exports.learn2(r, n, v, stride, out, discount === 0 ? 0 : 0.5) } };
  } }), async () => {
    assert.deepEqual(hotCheck(), { passed: false, reason: 'check-failed' });
    const run = await solve(kernelSpot, { threads: 0, hot: HOT }, 2);
    assert.equal(hotCheck(), hotCheck(), 'and that is kept');
    return run;
  });
  engineIs(failed.solver, 'js', 'check-failed');
  sameAs(js, failed, 'after a failed check');
});

test('a check that could not be made is not one that passed: it says why and is made again', async () => {
  for (const [reason, changes] of [['no-webassembly', null], ['not-compiled', () => ({ validate: () => false })], ['no-memory', () => ({ Memory: function Memory() { throw new RangeError('injected'); } })]]) {
    await withWasm(changes, () => {
      const first = hotCheck();
      assert.deepEqual(first, { passed: false, reason });
      assert.notEqual(hotCheck(), first);
    });
  }
  assert.deepEqual(hotCheck(), { passed: true, reason: null });
});

test('a written answer that is not this engine\'s own is said, and does not stop the hot loops; what a worker lacks is said before it', async () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const js = await solve(kernelSpot, { threads: 0 }, 2);
  forgetHotCheck();
  try {
    assert.deepEqual(hotCheck('another answer'), { passed: true, reason: 'pin-stale' });
    const run = await solve(kernelSpot, { threads: 2, hot: HOT }, 2);
    engineIs(run.solver, 'wasm', 'pin-stale');
    sameAs(js, run, 'pin-stale');
  } finally { forgetHotCheck(); }
  let made = 0;
  const mixed = await withWasm((real) => ({ Memory: function Memory(options) { made += 1; if (made > 2) throw new RangeError('injected'); return new real.Memory(options); } }), () => {
    hotCheck('another answer');
    return solve(kernelSpot, { threads: 2, hot: HOT, createWorker: fakeWorkers().createWorker }, 2);
  });
  engineIs(mixed.solver, 'mixed', 'no-memory');
  sameAs(js, mixed, 'both');
});

test('without WebAssembly at all (--jitless) a hot solve runs, says why it is not, and gives the same numbers', () => {
  const script = `
    import { createWorkerSolver } from './tools/solver-workers.js';
    import { prepareKernelSpot } from './training/solver/kernel-tree.js';
    const solver = await createWorkerSolver({ kernelSpot: prepareKernelSpot(${JSON.stringify({ ...FLOP, stack: 2, ranges: [{ AA: 1 }, { '76s': 1 }] })}), hot: { limit: 2 ** 31 } });
    await solver.iterate();
    console.log(JSON.stringify([typeof WebAssembly, solver.engine, await solver.exploitability()]));`;
  const run = (...flags) => {
    const child = spawnSync(process.execPath, [...flags, '--input-type=module', '-e', script], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 100_000 });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  const [without, withIt] = [run('--jitless'), run()];
  assert.deepEqual(without.slice(0, 2), ['undefined', { name: 'js', reason: 'no-webassembly' }]);
  assert.deepEqual(withIt.slice(0, 2), ['object', { name: 'wasm', reason: null }]);
  assert.equal(without[2], withIt[2]);
});

// ------------------------------------------------------------ limits and admission
test('a solve that is not a flop in chips is not touched: no check, no engine, the bytes and the limit it had', async () => {
  forgetHotCheck();
  let compiled = 0;
  await withWasm((real) => ({ validate: (bytes) => { compiled += 1; return real.validate(bytes); } }), async () => {
    for (const [description, options] of [[TURN, {}], [RIVER, {}], [ICM, {}], [FLOP, { lanes: 0 }]]) {
      const kernelSpot = prepareKernelSpot(description);
      const { total, exportBytes } = estimateKernelBytes(kernelSpot, { lanes: options.lanes ?? null });
      assert.equal(exportBytes, undefined);
      const solver = await createWorkerSolver({ kernelSpot, hot: HOT, maxBytes: total, ...options });
      assert.deepEqual([solver.engine, solver.bytes], [null, total]);
      await solver.close();
      // (An export at that limit is given.)
      const [asked, plain] = [await solve(kernelSpot, { hot: HOT, maxBytes: total, ...options }), await solve(kernelSpot, options)];
      assert.equal(asked.solver.engine, null);
      sameAs(plain, asked, description.street);
    }
  });
  assert.equal(compiled, 0);
});

test('a limit the check of the machine does not fit in is not exceeded by making it: the JavaScript kernel solves, until the check was made within one that holds it', async () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const { total, plain, hot } = kernelBudget(kernelSpot, { threads: 0, hot: HOT });
  let made = 0;
  const bytes = [];
  await withWasm((real) => ({ Memory: function Memory(...args) { made += 1; const memory = new real.Memory(...args); bytes.push(memory.buffer.byteLength); return memory; } }), async () => {
    const need = hotCheckBytes();
    // The check's heap, and beside it the JavaScript kernel's solve of the same spot: more than this small solve takes.
    const check = kernelBudget(prepareKernelSpot(CHECK.spec), { threads: 0, hot: HOT });
    assert.equal(need, check.total + check.plain.total - BASE_BYTES.process);
    assert.ok(total < need && need < FLOP_CHILD_BYTES, `${total} ${need}: what the lab admits always holds it`);
    for (const maxBytes of [total, need - 1]) {
      const { solver } = await solve(kernelSpot, { hot: HOT, maxBytes }, 1);
      engineIs(solver, 'js', 'not-admitted');
      assert.equal(solver.bytes, plain.total);
    }
    assert.equal(made, 0, 'no heap was made');
    const checked = await createWorkerSolver({ kernelSpot, hot: HOT, maxBytes: need });
    engineIs(checked, 'wasm');
    await checked.close();
    assert.equal(made, 2, 'the check\'s and the solve\'s');
    assert.deepEqual(bytes, [...check.hot.coordinator.hot.heaps, ...hot.coordinator.hot.heaps]);
    assert.equal(hotCheckBytes(), 0);
    const known = await createWorkerSolver({ kernelSpot, hot: HOT, maxBytes: total });
    engineIs(known, 'wasm');
    await known.close();
  });
});
test('a limit that holds only the JavaScript kernel is solved by it: the lab chooses fewer workers first, a solve with its workers chosen does not', async () => {
  hotCheck(); // (made: these limits are for the solve)
  const kernelSpot = prepareKernelSpot(FLOP);
  for (const threads of [1, 2]) {
    const { total, plain } = kernelBudget(kernelSpot, { threads, general: false, hot: HOT });
    assert.ok(plain.total < total, `${threads}: ${plain.total} ${total}`);
    for (const maxBytes of [plain.total, total - 1]) {
      const solver = await createWorkerSolver({ kernelSpot, threads, hot: HOT, maxBytes, createWorker: fakeWorkers().createWorker });
      engineIs(solver, 'js', 'not-admitted');
      assert.equal(solver.bytes, plain.total);
      await solver.close();
    }
    const hot = await createWorkerSolver({ kernelSpot, threads, hot: HOT, maxBytes: total, createWorker: fakeWorkers().createWorker });
    engineIs(hot, 'wasm');
    assert.equal(hot.bytes, total);
    await hot.close();
    assert.equal(await codeOf(() => createWorkerSolver({ kernelSpot, threads, hot: HOT, maxBytes: plain.total - 1, createWorker: fakeWorkers().createWorker })), 'SOLVER_TOO_LARGE');
  }
  const [js1, hot1, js2, hot2] = [flopBytes(kernelSpot, 1, false), flopBytes(kernelSpot, 1), flopBytes(kernelSpot, 2, false), flopBytes(kernelSpot, 2)];
  assert.ok(js1 < hot1 && hot1 < js2 && js2 < hot2, [js1, hot1, js2, hot2].join());
  const admitted = (limit, threads = 2) => { const { fits, threads: count, bytes, hot } = admitFlop(kernelSpot, { threads, limit }); return [fits, count, bytes, hot]; };
  assert.deepEqual(admitted(hot2), [true, 2, hot2, true]);
  assert.deepEqual(admitted(hot2 - 1), [true, 1, hot1, true]);
  assert.deepEqual(admitted(js2), [true, 1, hot1, true], 'the hot loops on one worker rather than two without');
  assert.deepEqual(admitted(hot1 - 1), [true, 1, js1, false]);
  assert.deepEqual(admitted(js1), [true, 1, js1, false]);
  assert.deepEqual(admitted(js1 - 1), [false, 1, js1, false]);
});

test('the child takes what the service admits, on as many workers, for every limit: with this code\'s numbers and with those before it', () => {
  // A service that was started before this code admits by the JavaScript numbers. Its child checks the limit again with what
  // will run: within it with the hot loops, or as the JavaScript kernel, never past it and never on fewer workers.
  for (const description of [FLOP, { ...FLOP, stack: 2 }, ICM]) {
    const kernelSpot = prepareKernelSpot(description);
    const icm = description === ICM;
    const sizes = [1, 2, 3, 4, 5].flatMap((count) => [flopBytes(kernelSpot, count, false), flopBytes(kernelSpot, count)]);
    const seen = new Set();
    for (const limit of [...new Set(sizes.flatMap((bytes) => [bytes - 1, bytes, bytes + 1, bytes + 3_000_000]))]) {
      for (const threads of [1, 2, 5]) {
        for (const service of [FLOP_HOT, false]) {
          const admitted = admitFlop(kernelSpot, { threads, limit, hot: service });
          if (!admitted.fits) { assert.ok(limit < flopBytes(kernelSpot, 1, false)); continue; }
          const child = admitFlopAt(kernelSpot, { threads: admitted.threads, limit });
          assert.ok(child.fits && child.bytes <= limit, `${limit}: ${JSON.stringify([admitted, child])}`);
          assert.equal(child.reason, child.hot || icm ? null : 'not-admitted');
          assert.equal(child.bytes, flopBytes(kernelSpot, admitted.threads, child.hot && FLOP_HOT));
          if (service) assert.deepEqual([child.hot, child.bytes], [admitted.hot, admitted.bytes]);
          seen.add(`${service ? 'this' : 'before'} ${child.hot}`);
          // Taken back to the code before, a solve this service admits is admitted on as many workers at least.
          assert.ok(admitFlop(kernelSpot, { threads, limit, hot: false }).threads >= admitted.threads);
        }
      }
    }
    assert.deepEqual([...seen].sort(), icm ? ['before false', 'this false'] : ['before false', 'before true', 'this false', 'this true']);
  }
});

test('the child refuses a count of workers the service never admits: none, or more than the flop deals cards', async () => {
  for (const description of [FLOP, ICM]) {
    const kernelSpot = prepareKernelSpot(description);
    const deck = kernelSpot.templateSet.deck.length;
    assert.equal(admitFlop(kernelSpot, { threads: deck + 1, limit: 2 ** 40 }).threads, deck);
    assert.deepEqual([undefined, NaN, 2.5, '2'].map((threads) => admitFlopAt(kernelSpot, { threads, limit: 2 ** 40 }).fits), [false, false, false, false]);
    assert.deepEqual([0, 1, deck, deck + 1].map((threads) => admitFlopAt(kernelSpot, { threads, limit: 2 ** 40 }).fits), [false, true, true, false]);
    const fakes = fakeWorkers();
    assert.equal(await codeOf(() => createLabSolve(description, { workers: deck + 1, active: 1, maxBytes: 2 ** 32, createWorker: fakes.createWorker })), 'SOLVER_INTERNAL');
    assert.equal(fakes.created.length, 0);
  }
});

test('a tournament flop is estimated and timed as before', () => {
  const kernelSpot = prepareKernelSpot(ICM);
  for (const threads of [1, 2, 5]) assert.equal(flopBytes(kernelSpot, threads), flopBytes(kernelSpot, threads, false));
  assert.equal(perIterationMs(1e8, 5, 'icm'), perIterationMs(1e8, 5, 'icm', false));
  assert.equal(perIterationMs(1e8, 5, 'icm'), 2 * perIterationMs(1e8, 5, 'chip', false));
  assert.ok(perIterationMs(1e8, 5) < perIterationMs(1e8, 5, 'chip', false) / 2.5);
});

test('what a flop solve of the lab needs does not count the copy of an export, and it asks for none', async () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  for (const threads of [1, 2]) {
    const { total, hot } = kernelBudget(kernelSpot, { threads, hot: HOT });
    assert.ok(hot.exportBytes > total);
    assert.ok(flopBytes(kernelSpot, threads) - total < 350 * 1024 ** 2 && flopBytes(kernelSpot, threads) >= total);
    // At its admission's limit, which holds no copy, the solve runs to its end and answers.
    const fakes = fakeWorkers();
    const job = await createLabSolve(normalizeSpec(FLOP), { workers: threads, active: threads, maxBytes: flopBytes(kernelSpot, threads), createWorker: fakes.createWorker });
    assert.deepEqual(job.engine, { name: 'wasm', reason: null });
    await job.kernel.iterate();
    await job.kernel.exploitability();
    await job.kernel.close();
    const asked = new Set(fakes.created.flatMap((worker) => worker.received.map(({ type }) => type)));
    assert.ok(!asked.has('export') && !asked.has('copy'), [...asked].join());
  }
});

test('what queries leave in a shard is counted once, in however many heaps it is: in an export\'s need and in what the lab admits', () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const { entries: [entries] } = planSplit(kernelSpot, { threads: 1 });
  const whole = heapPlan(kernelSpot, entries, HOT_LIMIT).heaps[0].bytes;
  const limit = Math.ceil(whole / 2.5 / PAGE) * PAGE;
  const { length } = heapPlan(kernelSpot, entries, limit).heaps;
  assert.ok(length >= 3, `${length} heaps`);
  // The query arena and the tables, which its heaps share.
  const each = queryArenaVectors(kernelSpot, hotChoice(kernelSpot.templateSet.templates), true) * 8 * Math.max(...kernelSpot.layout.counts) + queryTableBytes(kernelSpot);
  const [one, several] = [HOT, { limit }].map((hot) => kernelBudget(kernelSpot, { threads: 1, hot }));
  assert.deepEqual([one.hot.workers[0].hot.kept, several.hot.workers[0].hot.kept], [each, each]);
  assert.equal(several.hot.kept, one.hot.kept);
  // All of it: the upper part's, and every shard's, whichever thread has it.
  const upper = queryArenaVectors(kernelSpot, laneChoice(kernelSpot.templateSet.templates, null, false), false) * 8 * Math.max(...kernelSpot.layout.counts) + queryTableBytes(kernelSpot);
  for (const threads of [0, 1, 2, 5]) {
    const { hot: { kept, coordinator, workers } } = kernelBudget(kernelSpot, { threads, hot: { limit } });
    const shards = threads === 0 ? [coordinator] : workers;
    assert.equal(shards.length, Math.max(threads, 1));
    assert.equal(kept, upper + shards.length * each, `${threads} threads`);
  }
  // A shard on ordinary arrays keeps the same, so what is admitted counts one number for either (#568).
  const plain = queryArenaVectors(kernelSpot, laneChoice(kernelSpot.templateSet.templates, null, false), true) * 8 * Math.max(...kernelSpot.layout.counts) + queryTableBytes(kernelSpot);
  assert.equal(each, plain);
  assert.equal(flopBytes(kernelSpot, 0, { limit }) - flopBytes(kernelSpot, 0), kernelBudget(kernelSpot, { threads: 0, hot: { limit } }).total - kernelBudget(kernelSpot, { threads: 0, hot: HOT }).total, 'and with no worker');
  assert.equal(flopBytes(kernelSpot, 1, { limit }), several.total + FLOP_CHILD_BYTES + flopQueryBytes(kernelSpot, 1));
});

test('a shard is counted in what a solve keeps however little it stores, in heaps or not (#568)', () => {
  // Nothing behind, so a shard's pages hold nothing, and with ranges this wide its arrays do not go into a heap of one page.
  // (The lab builds no such spot.)
  const classes = (names) => Object.fromEntries(names.split(' ').map((name) => [name, 1]));
  const kernelSpot = prepareKernelSpot({ ...FLOP, stack: 0, ranges: [classes('AA KK QQ JJ TT 99 88 77 AKs AKo AQs AQo AJs AJo ATs KQs KQo KJs QJs JTs T9s 98s 87s 76s'),
    classes('AA KK QQ JJ TT 99 88 77 66 55 AKs AKo AQs AQo AJs ATs A9s KQs KJs KTs QJs QTs JTs T9s 98s 87s')] });
  const choice = laneChoice(kernelSpot.templateSet.templates, null, false);
  const keptOf = (shard) => queryArenaVectors(kernelSpot, choice, shard) * 8 * Math.max(...kernelSpot.layout.counts) + queryTableBytes(kernelSpot);
  for (const threads of [0, 1, 2]) {
    const { hot: { kept, coordinator, workers } } = kernelBudget(kernelSpot, { threads, hot: { limit: PAGE } });
    // (There is no decision to split at: one holds the shard, whatever the threads.)
    assert.equal(workers.length, Math.min(threads, 1), `${threads} threads`);
    const holder = workers[0] ?? coordinator;
    assert.deepEqual([holder.storage, holder.hot], [0, undefined], 'a shard that stores nothing and has no heaps');
    assert.equal(kept, keptOf(false) + keptOf(true), `${threads} threads`);
  }
});

test('of workers with unequal numbers of heaps, what each keeps is counted once', () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const each = queryArenaVectors(kernelSpot, hotChoice(kernelSpot.templateSet.templates), true) * 8 * Math.max(...kernelSpot.layout.counts) + queryTableBytes(kernelSpot);
  const plain = queryArenaVectors(kernelSpot, laneChoice(kernelSpot.templateSet.templates, null, false), true) * 8 * Math.max(...kernelSpot.layout.counts) + queryTableBytes(kernelSpot);
  for (const [threads, pages, heaps] of [[2, 61, [3, 2]], [3, 11, [9, 8, 8]]]) {
    const limit = pages * PAGE;
    const { total, hot } = kernelBudget(kernelSpot, { threads, hot: { limit } });
    assert.deepEqual(hot.workers.map((worker) => worker.hot.heaps.length), heaps);
    assert.equal(each, plain);
    const bytes = total + FLOP_CHILD_BYTES + flopQueryBytes(kernelSpot, threads);
    assert.deepEqual([bytes, bytes - 1].map((at) => admitFlopAt(kernelSpot, { threads, limit: at, hot: { limit } }).hot), [true, false]);
  }
});

test('a heap of every shard: the plan of each worker is what its estimate says', () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  for (const threads of [1, 2, 5]) {
    const { workers } = estimateKernelBytes(kernelSpot, { threads, hot: HOT });
    planSplit(kernelSpot, { threads }).entries.forEach((entries, h) => assert.deepEqual(workers[h].hot.heaps, heapPlan(kernelSpot, entries, HOT_LIMIT).heaps.map(({ bytes }) => bytes)));
  }
});
