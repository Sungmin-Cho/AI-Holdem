// #498 PR-B2b (DESIGN §13.5, §13.6, §13.10 O10 and O18): ICM solves with the thread runner. Any number of workers gives
// the bytes of the solve in this thread, clipping lists and exact ordering rows included; the workers read the ICM arrays
// in place; the estimate counts every typed array each holder allocates, byte for byte, the ordering families' factors,
// the clipping lists at their bound, the joint model's ordering tensors and the ordering rows; a chip estimate is B2a's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';

import { resolveSpec } from '../training/preflop-solver/spec.js';
import { independentModel, jointModel, orderRowsOf } from '../training/preflop-solver/model.js';
import { createPreflopSolver, prepareSolve } from '../training/preflop-solver/solver.js';
import { buildTree } from '../training/preflop-solver/tree.js';
import { encodeResult } from '../training/preflop-solver/result.js';
import {
  BASE_BYTES, estimatePreflopBytes, modelBytes, preflopEstimator,
} from '../training/preflop-solver/footprint.js';
import * as footprint from '../training/preflop-solver/footprint.js';
import { HEADER_BYTES, tableSpec } from '../training/pushfold/allin-format.js';
import { CLIP_CELLS_MAX, CLIP_WIDTH } from '../training/preflop-solver/icm-prep.js';
import { labDescriptor, labSpecOf, preflopLabRequest } from '../training/preflop-solver/request.js';
import { buildEqrTable } from '../training/preflop-solver/eqr.js';
import { independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import { createPreflopWorkerSolver, descriptorOf, startPreflopSolve } from '../tools/lab-solver-preflop.js';
import { createPreflopWorkerHandler, PROTOCOL } from '../tools/lab-solver-preflop-thread.js';
import { independentInput, syntheticBundle } from './helpers/preflop-sources.mjs';
import { fakeWorkerFactory } from './helpers/preflop-workers.mjs';
import { allocationsOf } from './helpers/preflop-allocations.mjs';
import { icmSpec, syntheticEqr } from './helpers/preflop-icm.mjs';

const PRIZES = [5000, 3000, 2000];
const C3 = 3;
const snapshotOf = (C, seed, extra = {}) => modelSnapshot(p2IndependentModel(independentInput(C, seed, extra)));
const tilted = syntheticBundle(C3, 29, { tilt: 30 });
const snapTilted = snapshotOf(C3, 13, { tilt: 30 });
const snapPlain = snapshotOf(4, 41);

// Each case: its spec and tables, a model maker (`shared`: on shared memory, for workers) and the exact modes it runs.
const CASES = {
  'two seats [1500, 2500], prizes [6000, 4000]': () => ({
    ...icmSpec({ stacks: [1500, 2500], prizes: [6000, 4000], maxIterations: 30 }),
    model: (shared) => jointModel(2, { pair: syntheticBundle(4, 21).pair }, null, { shared, icm: true }),
    modes: [false],
  }),
  'three seats [1500, 2200, 1800], an EQR whose three-seat shares clip': () => ({
    ...icmSpec({ stacks: [1500, 2200, 1800], prizes: PRIZES, eqr: syntheticEqr(C3, 5, { clip: true }), maxIterations: 30 }),
    model: (shared) => jointModel(3, tilted, null, { shared, icm: true }),
    modes: [false],
    clips: true,
  }),
  'four seats [1500, 1700, 1500, 1500], independent seats, clipping': () => ({
    ...icmSpec({ stacks: [1500, 1700, 1500, 1500], prizes: PRIZES, eqr: syntheticEqr(C3, 4, { clip: true }), maxIterations: 30 }),
    model: (shared) => independentModel(snapTilted, null, { shared, icm: true }),
    modes: [false, true],
    clips: true,
  }),
  'four seats [1500, 2000, 2500, 1800], independent seats, no EQR: lists that hold no cell': () => ({
    ...icmSpec({ stacks: [1500, 2000, 2500, 1800], prizes: PRIZES, maxIterations: 30 }),
    model: (shared) => independentModel(snapPlain, null, { shared, icm: true }),
    modes: [false, true],
    clips: false,
  }),
};

async function solveWith(options) {
  const solver = await createPreflopWorkerSolver(options);
  try {
    await solver.step(options.spec.maxIterations);
    const result = await solver.result();
    return { bytes: encodeResult(result), result };
  } finally {
    await solver.close();
  }
}

const typedBytes = (values) => values.flatMap((x) => (ArrayBuffer.isView(x) ? [x] : Array.isArray(x) ? x.filter((y) => ArrayBuffer.isView(y)) : []))
  .reduce((s, x) => s + x.byteLength, 0);
const rowsBytes = (rows) => (rows === null ? 0 : rows.probs.byteLength + rows.scale.byteLength);
const factorBytes = (f) => (f === null ? 0 : ['U', 'lam', 'P', 'Qr', 'sig'].reduce((s, name) => s + (f[name]?.byteLength ?? 0), 0) + icmFactorBytes(f));
const icmFactorBytes = (f) => (f?.icm ? [...f.icm.mats, ...f.icm.vals].reduce((s, x) => s + x.byteLength, 0) : 0);

test('O10 runner: one to three workers give the ICM bytes of the solve in this thread, clipping lists and exact ordering rows included', async () => {
  for (const [name, make] of Object.entries(CASES)) {
    const { spec, tables, model, modes, clips } = make();
    for (const exact of modes) {
      const local = createPreflopSolver(spec, tables, model(false), { exact });
      local.step(spec.maxIterations);
      const result = local.result();
      const bytes = encodeResult(result);
      assert.equal(result.utility.kind, 'icm', name);
      if (clips !== undefined) {
        assert.ok(result.icmClip.keys.length > 0, `${name}: three-seat flop ends`);
        assert.equal(result.icmClip.cells > 0, clips, `${name}: ${result.icmClip.cells} clipped cells`);
        assert.ok(Number.isInteger(result.icmClip.cells), `${name}: a whole number of cells`);
      }
      for (const threads of [0, 1, 2, 3]) {
        const run = await solveWith({
          spec, tables, model: model(threads > 0), threads, exact, createWorker: fakeWorkerFactory(),
        });
        assert.deepEqual(run.bytes, bytes, `${name}, exact ${exact}: ${threads} threads`);
      }
    }
  }
});

// The bytes of the two ICM fixtures of O10 (DESIGN §13.10): three seats joint, clipping; four seats independent, 3 terms
// (every class), clipping; side pots and three-seat flop ends in both.
const PINNED = {
  'three seats [1500, 2200, 1800], an EQR whose three-seat shares clip': 'e26175a73307582cf9124e4a9589b29e6cf7ef82110426fac3447ba480cc01ee',
  'four seats [1500, 1700, 1500, 1500], independent seats, clipping': '56b0fdad6042a508ec56b0ca112faabb2b8741275465fbb6e5f7e5c524d3274e',
};

test('O10 runner: real worker threads 1 to 3 and active 1 give the ICM bytes of the solve in this thread (pinned); workers read the ICM arrays in place', async () => {
  const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
  for (const name of Object.keys(PINNED)) {
    const { spec, tables, model } = CASES[name]();
    const local = createPreflopSolver(spec, tables, model(false));
    local.step(spec.maxIterations);
    const expected = encodeResult(local.result());
    for (const [threads, active] of [[1, Infinity], [2, Infinity], [3, Infinity], [3, 1]]) {
      const solver = await createPreflopWorkerSolver({
        spec, tables, model: model(true), threads, active,
      });
      try {
        await solver.step(spec.maxIterations);
        assert.deepEqual(encodeResult(await solver.result()), expected, `${name}: ${threads} threads, active ${active}`);
        assert.deepEqual(solver.sharedInputs(), new Array(solver.threads).fill(true), 'every worker reads the ICM arrays without a copy');
      } finally {
        await solver.close();
      }
    }
    assert.equal(sha(expected), PINNED[name], `${name}: the pinned bytes`);
  }
});

// (implementation review r1) the 16-term fixture of test/preflop-solver-icm-lowrank.test.js (four seats, 20 classes, clipping), now
// through real worker threads: a fault of a worker's own copy of the sixteenth term's factor shows here, not in one thread
const SIXTEEN_PIN = '849ae18f95446fc58d355a6605e29e3051193c36e01a74d553bf2009b01dd16e';
test('O10 runner: real worker threads 1 to 3 and active 1 give the bytes of the 16-term clipping fixture solved in this thread (pinned)', async () => {
  const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const C = 20;
  const snapshot = snapshotOf(C, 13, { tilt: 30 });
  const model = (shared) => independentModel(snapshot, null, { shared, icm: true });
  const { spec, tables } = icmSpec({
    stacks: [1500, 1700, 1500, 1500], prizes: PRIZES, eqr: syntheticEqr(C, 4, { clip: true }), maxIterations: 6,
  });
  const local = createPreflopSolver(spec, tables, model(false));
  local.step(spec.maxIterations);
  const result = local.result();
  assert.ok(result.icmClip.cells > 0, 'clipping lists');
  assert.ok(result.abstraction.includes('three-way-rank-16'), '16 terms');
  const expected = encodeResult(result);
  assert.equal(sha(expected), SIXTEEN_PIN, 'the bytes pinned by the lowrank test');
  for (const [threads, active] of [[1, Infinity], [2, Infinity], [3, Infinity], [3, 1]]) {
    const solver = await createPreflopWorkerSolver({ spec, tables, model: model(true), threads, active });
    try {
      await solver.step(spec.maxIterations);
      assert.deepEqual(encodeResult(await solver.result()), expected, `${threads} threads, active ${active}`);
      assert.deepEqual(solver.sharedInputs(), new Array(solver.threads).fill(true), 'every worker reads the arrays without a copy');
    } finally {
      await solver.close();
    }
  }
});

// the init message of B2a's runner (tools/lab-solver-preflop.js at 310fa48), with the protocol's own fields
const B2A_INIT = ['Ssym', 'exact', 'factors', 'model', 'protocol', 'seq', 'spec', 'tables', 'treeHash', 'type', 'units'];

test('a chip solve\'s init message is B2a\'s (no ICM field); a worker given the ICM fields with a chip spec ignores them: the same bytes', async () => {
  const { spec, tables } = resolveSpec({
    schema: 1, seats: 4, stacks: [1500, 2000, 2500, 1800], ante: 100, eqr: 'none', maxIterations: 30, gainTarget: 1e-12,
  });
  const model = (shared) => independentModel(snapPlain, null, { shared });
  const local = createPreflopSolver(spec, tables, model(false));
  local.step(spec.maxIterations);
  const expected = encodeResult(local.result());
  const inits = [];
  const plain = await solveWith({
    spec, tables, model: model(true), threads: 2, createWorker: fakeWorkerFactory({ onRequest: (m) => { if (m.type === 'init') inits.push(Object.keys(m).sort()); } }),
  });
  assert.deepEqual(plain.bytes, expected);
  assert.deepEqual(inits, [B2A_INIT, B2A_INIT], 'what an old worker is sent is what it was sent');
  // the ICM fields given anyway, values no solve could read: a chip solve does not look at them
  const given = await solveWith({
    spec,
    tables,
    model: model(true),
    threads: 2,
    createWorker: fakeWorkerFactory({
      onRequest: (m) => {
        if (m.type !== 'init') return;
        Object.assign(m, { clip: { cells: new Float64Array([NaN]), keys: 'none' }, orderRows: { probs: 'none', scale: null }, loops: { memory: 'none', at: NaN } });
      },
    }),
  });
  assert.deepEqual(given.bytes, expected);
  // an ICM solve's init message adds exactly the three fields (#583: `loops`, its area of the memory of the loops)
  const icmInits = [];
  const { spec: icmSpecOf, tables: icmTables, model: icmModel } = CASES['four seats [1500, 1700, 1500, 1500], independent seats, clipping']();
  await solveWith({
    spec: icmSpecOf, tables: icmTables, model: icmModel(true), threads: 1, createWorker: fakeWorkerFactory({ onRequest: (m) => { if (m.type === 'init') icmInits.push(Object.keys(m).sort()); } }),
  });
  assert.deepEqual(icmInits, [[...B2A_INIT, 'clip', 'loops', 'orderRows'].sort()]);
});

test('O18: the typed arrays each holder allocates are the estimate, byte for byte; the model, factors, clipping lists and ordering rows too', async () => {
  for (const [name, make] of Object.entries(CASES)) {
    const { spec, tables, model, modes } = make();
    for (const exact of modes) {
      for (const threads of [0, 2]) {
        const solver = await createPreflopWorkerSolver({
          spec, tables, model: model(threads > 0), threads, exact, createWorker: fakeWorkerFactory(),
        });
        await solver.step(spec.maxIterations);
        const actual = [solver.coordinatorBytes(), ...(threads > 0 ? await solver.workerBytes() : [])];
        assert.deepEqual(actual, solver.estimate.typed, `${name}, exact ${exact}, ${threads} threads`);
        await solver.close();
        // what the solve prepares once, beside the holders
        const built = model(threads > 0);
        const prep = prepareSolve(spec, tables, built, { exact, shared: threads > 0 });
        const estimate = estimatePreflopBytes(spec, tables, descriptorOf(built), { threads, exact });
        const label = `${name}, exact ${exact}, ${threads} threads`;
        assert.equal(estimate.arrays.factors, factorBytes(prep.factors), `${label}: the factors`);
        assert.equal(estimate.arrays.icmFactors, icmFactorBytes(prep.factors), `${label}: the ordering families' factors`);
        if (built.kind === 'independent' && !exact) assert.ok(estimate.arrays.icmFactors > 0, `${label}: decomposed`);
        const keys = prep.clip === null ? 0 : prep.clip.keys.length;
        assert.equal(estimate.arrays.clip, keys * CLIP_CELLS_MAX * CLIP_WIDTH * 8, `${label}: the clipping lists at their bound`);
        assert.ok(prep.clip === null || prep.clip.cells.byteLength <= estimate.arrays.clip, `${label}: the lists within it`);
        const copied = threads > 0 && prep.orderRows !== null && prep.orderRows !== orderRowsOf(built);
        assert.equal(estimate.arrays.orderRows, copied ? rowsBytes(prep.orderRows) : 0, `${label}: the shared copy of the ordering rows`);
        if (built.kind === 'independent' && exact && threads > 0) {
          assert.ok(copied, `${label}: an exact threaded solve copies the rows`);
          assert.ok(prep.orderRows.probs.buffer instanceof SharedArrayBuffer && prep.orderRows.scale.buffer instanceof SharedArrayBuffer, `${label}: on shared memory`);
        }
        assert.equal(estimate.arrays.loops ?? 0, 0, `${label}: three or four classes, fewer than the terms the loops are made for (test/preflop-solver-loops.test.js)`);
        assert.equal(estimate.shared, estimate.arrays.model + estimate.arrays.factors + estimate.arrays.Ssym + estimate.arrays.eqr + estimate.arrays.clip + estimate.arrays.orderRows, `${label}: what is held once`);
      }
    }
    // the model as kept: its typed arrays, and the ordering rows it keeps beside them
    const built = model(false);
    assert.equal(modelBytes(descriptorOf(built)).kept, typedBytes(Object.values(built)) + rowsBytes(orderRowsOf(built)), `${name}: the model's arrays`);
  }
});

// (implementation review r1) every typed array a worker's best-response answer carries, the clipping figures of an ICM part
// included, against the estimate's messages: B2a's test counted the two answer buffers only
test('O18 runner: each worker\'s inputs and its whole best-response answer of an ICM solve (clipping figures included) are the estimate\'s messages, byte for byte', async () => {
  const views = (unit) => Object.values(unit).filter((value) => ArrayBuffer.isView(value));
  for (const [name, make] of Object.entries(CASES)) {
    const { spec, tables, model } = make();
    const seen = [];
    let clipViews = 0;
    const createWorker = fakeWorkerFactory({
      onRequest: (m, index) => {
        if (m.type !== 'request' || m.request.kind !== 'bestResponse') return;
        (seen[index] ??= { inputs: 0, answers: 0 }).inputs = m.request.units.reduce((s, x) => s + x.inputs.byteLength, 0);
      },
      answer: (m, index) => {
        if (m.type === 'answer' && m.reply.kind === 'bestResponse') {
          seen[index].answers = m.reply.units.reduce((s, x) => s + views(x).reduce((t, v) => t + v.byteLength, 0), 0);
          clipViews += m.reply.units.filter((x) => ArrayBuffer.isView(x.clip)).length;
        }
        return m;
      },
    });
    const solver = await createPreflopWorkerSolver({
      spec, tables, model: model(true), threads: 2, createWorker,
    });
    try {
      await solver.step(spec.maxIterations);
      assert.ok(clipViews > 0, `${name}: the answers carry clipping figures`);
      assert.deepEqual(seen, solver.estimate.messages.slice(1), name);
      // and the coordinator holds every request's inputs and every worker's answer as it arrives: what its run phase counts
      // besides the shared arrays and the holders is those messages
      const { estimate } = solver;
      const sum = (xs) => xs.reduce((s, x) => s + x, 0);
      assert.equal(estimate.phases.run - estimate.shared - sum(estimate.holders),
        sum(estimate.messages.map((m) => m.inputs)) + sum(seen.map((m) => m.answers)), `${name}: the coordinator's messages`);
    } finally {
      await solver.close();
    }
  }
});

test('O18: building an ICM model allocates its estimated peak; the clipping lists and the joint tensors are in the estimate', () => {
  for (const C of [4, 9]) {
    const bundle = syntheticBundle(C, 33);
    for (const seats of [2, 3]) {
      const { value: built, bytes } = allocationsOf(() => jointModel(seats, seats === 2 ? { pair: bundle.pair } : bundle, null, { icm: true }));
      assert.equal(modelBytes(descriptorOf(built)).peak, bytes, `${seats} seats, C=${C}: what building the model allocates`);
      const chip = jointModel(seats, seats === 2 ? { pair: bundle.pair } : bundle);
      const more = modelBytes(descriptorOf(built)).kept - modelBytes(descriptorOf(chip)).kept;
      // the win and tie rows, and with three seats the twelve ordering and three tie tensors
      assert.equal(more, 2 * 8 * C * C + (seats === 3 ? 15 * 8 * C ** 3 : 0), `${seats} seats, C=${C}: the ICM arrays`);
    }
    // an independent model: P2's model and its snapshot, then (P2's let go) this model from the snapshot, whose ordering
    // rows it keeps (not a copy)
    const input = independentInput(C, 41);
    const p2 = allocationsOf(() => p2IndependentModel(input));
    const snap = allocationsOf(() => modelSnapshot(p2.value));
    const mine = allocationsOf(() => independentModel(snap.value, null, { icm: true }));
    assert.equal(orderRowsOf(mine.value).probs, snap.value.triple.probs, 'the snapshot\'s own rows');
    assert.equal(modelBytes(descriptorOf(mine.value)).peak, Math.max(p2.bytes + snap.bytes, snap.bytes + mine.bytes), `C=${C}: an independent model`);
  }
  // the bound of the clipping lists is in every phase from the decomposition on: one list per key, CLIP_CELLS_MAX cells
  const { spec, tables } = icmSpec({ stacks: [1500, 1700, 1500, 1500], prizes: PRIZES, eqr: syntheticEqr(C3, 4, { clip: true }) });
  const built = independentModel(snapTilted, null, { icm: true });
  const estimate = estimatePreflopBytes(spec, tables, descriptorOf(built), { threads: 2 });
  const keys = prepareSolve(spec, tables, independentModel(snapTilted, null, { icm: true })).clip.keys.length;
  assert.ok(keys > 0);
  assert.equal(estimate.arrays.clip, keys * CLIP_CELLS_MAX * CLIP_WIDTH * 8);
  const { arrays } = estimate;
  assert.equal(estimate.phases.decompose, BASE_BYTES.process + arrays.model + arrays.eqr + arrays.treeObjects + arrays.factors + arrays.Ssym
    + arrays.decomposing + arrays.clip + arrays.orderRows, 'the decomposition phase holds the lists');
});

test('O18: an estimate is refused for a model made for another utility than the spec\'s; the lab descriptor says ICM only for ICM', () => {
  const icm = icmSpec({ stacks: [1500, 2500], prizes: [6000, 4000] });
  const chip = resolveSpec({
    schema: 1, seats: 2, stacks: [1500, 2500], ante: 100, eqr: 'none', maxIterations: 30, gainTarget: 1e-12,
  });
  const icmModel = jointModel(2, { pair: syntheticBundle(4, 21).pair }, null, { icm: true });
  const chipModel = jointModel(2, { pair: syntheticBundle(4, 21).pair });
  assert.throws(() => estimatePreflopBytes(icm.spec, icm.tables, descriptorOf(chipModel)), { code: 'PREFLOP_SPEC_INVALID' });
  assert.throws(() => estimatePreflopBytes(chip.spec, chip.tables, descriptorOf(icmModel)), { code: 'PREFLOP_SPEC_INVALID' });
  assert.doesNotThrow(() => estimatePreflopBytes(icm.spec, icm.tables, descriptorOf(icmModel)));
  assert.equal(descriptorOf(chipModel).icm, undefined);
  assert.equal(descriptorOf(icmModel).icm, true);
  assert.deepEqual(labDescriptor(6, { pair: 10, triple: 20 }, { icm: true }), { ...labDescriptor(6, { pair: 10, triple: 20 }), icm: true });
  assert.equal(Object.hasOwn(labDescriptor(6, { pair: 10, triple: 20 }), 'icm'), false, 'a chip descriptor is what it was');
});

test('O18 runner: a threaded ICM solve reads the ordering tensors from shared memory; the workers say whether every ICM array reached them in place', async () => {
  const { spec, tables } = icmSpec({ stacks: [1500, 2200, 1800], prizes: PRIZES, eqr: syntheticEqr(C3, 5, { clip: true }) });
  const shared = jointModel(3, tilted, null, { shared: true, icm: true });
  // the chip tensors on shared memory, the ordering tensors not: refused before any worker starts
  const halfway = { ...shared, orders: shared.orders.map((x) => x.slice()) };
  const factory = fakeWorkerFactory();
  await assert.rejects(createPreflopWorkerSolver({
    spec, tables, model: halfway, threads: 2, createWorker: factory,
  }), { code: 'PREFLOP_SPEC_INVALID' });
  assert.equal(factory.workers.length, 0);
  // a worker told the arrays of an independent model's solve: in place, or one of them copied
  const four = icmSpec({ stacks: [1500, 1700, 1500, 1500], prizes: PRIZES, eqr: syntheticEqr(C3, 4, { clip: true }) });
  for (const exact of [false, true]) {
    const prep = prepareSolve(four.spec, four.tables, independentModel(snapTilted, null, { shared: true, icm: true }), { exact, shared: true });
    const init = (change = (x) => x) => {
      let answer = null;
      const handle = createPreflopWorkerHandler((message) => { answer = message; });
      handle(change({
        protocol: PROTOCOL, seq: 1, type: 'init', spec: prep.spec, tables: prep.tables, model: prep.model, factors: prep.factors, Ssym: prep.Ssym, exact: prep.exact, units: [0], treeHash: prep.tree.hash, clip: prep.clip, orderRows: prep.orderRows,
      }));
      assert.equal(answer.type, 'ready', JSON.stringify(answer.message ?? ''));
      return answer.sharedInputs;
    };
    assert.equal(init(), true, `exact ${exact}: every array in place`);
    assert.equal(init((m) => ({ ...m, clip: { ...m.clip, cells: m.clip.cells.slice() } })), false, `exact ${exact}: the clipping cells copied`);
    if (exact) {
      assert.equal(init((m) => ({ ...m, orderRows: { ...m.orderRows, probs: m.orderRows.probs.slice() } })), false, 'the ordering rows copied');
    } else {
      const mats = [...prep.factors.icm.mats];
      mats[3] = mats[3].slice();
      assert.equal(init((m) => ({ ...m, factors: { ...m.factors, icm: { ...m.factors.icm, mats } } })), false, 'an ordering family\'s factor copied');
    }
  }
});

test('O18 runner: the admission lets go of the model\'s ordering rows once the solve is prepared; the solve keeps what it reads', async () => {
  const { spec, tables } = icmSpec({ stacks: [1500, 1700, 1500, 1500], prizes: PRIZES, eqr: syntheticEqr(C3, 4, { clip: true }), maxIterations: 30 });
  const expected = (exact) => {
    const solver = createPreflopSolver(spec, tables, independentModel(snapTilted, null, { icm: true }), { exact });
    solver.step(spec.maxIterations);
    return encodeResult(solver.result());
  };
  for (const exact of [false, true]) {
    for (const threads of [0, 2]) {
      let model = null;
      const solver = await startPreflopSolve({
        spec,
        tables,
        descriptor: labDescriptor(4, { pair: 0, triple: 0 }, { icm: true }),
        maxBytes: 2 ** 40,
        threads,
        exact,
        createWorker: fakeWorkerFactory(),
        loadModel: () => {
          model = independentModel(snapTilted, null, { shared: threads > 0, icm: true });
          return model;
        },
      });
      assert.equal(orderRowsOf(model), null, `exact ${exact}, ${threads} threads: let go of`);
      await solver.step(spec.maxIterations);
      assert.deepEqual(encodeResult(await solver.result()), expected(exact), `exact ${exact}, ${threads} threads`);
      await solver.close();
    }
  }
});

// The chip estimates of B2a (#498 PR-B2a, main 310fa48): a set of specs, models, workers and modes, hashed. A chip spec's
// estimate does not change with ICM.
const CHIP_ESTIMATES = 'c707bd774c6e5ad003366d4d12a69416ad29d7d18074372053f90b8c6ab88d6f';

test('O18: a chip estimate is B2a\'s, byte for byte, but for the losses of its nodes (#626) (estimates, the lab descriptors and the model bytes, pinned)', () => {
  const eqr = buildEqrTable({
    id: 'e', status: 'test', position: 0.1, classes: 5, playByClass: [0, 0.1, -0.1, 0.2, 0.05],
  });
  const out = {};
  const specOf = (seats, stacks, ante, withEqr) => resolveSpec({
    schema: 1, seats, stacks, ante, eqr: withEqr ? { id: eqr.id, hash: eqr.hash } : 'none', maxIterations: 50, gainTarget: 1e-12,
  }, withEqr ? { eqrTable: eqr } : {});
  const models = {
    joint2: () => jointModel(2, { pair: syntheticBundle(5, 21).pair }),
    joint3: () => jointModel(3, syntheticBundle(5, 33)),
    independent: () => independentModel(modelSnapshot(p2IndependentModel(independentInput(5, 41)))),
  };
  const cases = [
    ['joint2', [1500, 2500], 100], ['joint2', [10000, 10000], 0],
    ['joint3', [3000, 3000, 3000], 100], ['joint3', [1500, 2200, 1800], 50],
    ['independent', [1500, 2000, 2500, 1800], 100], ['independent', new Array(6).fill(1500), 100], ['independent', new Array(9).fill(10000), 100],
  ];
  for (const [kind, stacks, ante] of cases) {
    for (const withEqr of [false, true]) {
      const { spec, tables } = specOf(stacks.length, stacks, ante, withEqr);
      const model = models[kind]();
      for (const threads of [0, 2, 5]) {
        for (const exact of [false, true]) {
          const estimate = estimatePreflopBytes(spec, tables, descriptorOf(model), { threads, exact });
          const { nodeLosses } = estimate.arrays;
          assert.equal(nodeLosses, 3 * 8 * buildTree(spec, tables).nodes.length);
          assert.equal(estimate.total, estimate.phases.result + estimate.resident, 'the result phase is the largest: they are in the total');
          // without them: the estimate there was
          delete estimate.arrays.nodeLosses;
          estimate.phases.result -= nodeLosses;
          estimate.total = Math.max(estimate.phases.prepare, estimate.phases.decompose + estimate.resident, estimate.phases.run + estimate.resident, estimate.phases.result + estimate.resident);
          out[`${kind} ${stacks} ${ante} eqr ${withEqr} t${threads} exact ${exact}`] = estimate;
        }
      }
    }
  }
  for (const seats of [2, 3, 6, 9]) out[`lab descriptor ${seats}`] = labDescriptor(seats, { pair: 1000, triple: 2000 });
  for (const kind of ['joint2', 'joint3', 'independent']) out[`modelBytes ${kind}`] = modelBytes(descriptorOf(models[kind]()));
  assert.equal(Object.keys(out).length, 91);
  assert.equal(createHash('sha256').update(JSON.stringify(out)).digest('hex'), CHIP_ESTIMATES);
});

// (#498 PR-B2b, DESIGN §8, §13.6, §13.9; the coordinator's ruling on B10) The lab's estimates of real requests, as the admission
// makes them: the lab descriptor (169 classes, the table files' sizes from their format) and the committed table pins.
const labPin = (name) => fs.readFileSync(new URL(`../training/data/${name}`, import.meta.url), 'utf8').split(/\s+/)[0];
const LAB_PINS = { pair: labPin('allin2-v1.sha256'), triple: labPin('allin3-v1.sha256') };
const labTableBytes = (table) => HEADER_BYTES + tableSpec(table).cells * tableSpec(table).recordBytes;
const labEstimators = new Map();
function labEstimate(stacksBb, ante, payouts, threads) {
  const key = `${stacksBb} ${ante} ${payouts}`;
  if (!labEstimators.has(key)) {
    const request = preflopLabRequest({ seats: stacksBb.length, stacksBb, anteBbPercent: ante, payouts });
    const { spec, tables } = labSpecOf(request, { pins: LAB_PINS });
    labEstimators.set(key, preflopEstimator(spec, tables, labDescriptor(stacksBb.length, { pair: labTableBytes(2), triple: labTableBytes(3) }, { icm: payouts !== null })));
  }
  return labEstimators.get(key)({ threads });
}
const NINE_100 = Array(9).fill(100);
const MIXED_9 = [30, 100, 50, 15, 100, 70, 20, 100, 40];

// The largest max RSS of the solver process measured for each setting (#581: gain target 0.009, Node 26, macOS, in the heavy-run lock), in
// whole MiB, without the limit that the workers' young heap has since. A setting measured once is not its largest run.
// Every one is within 1.7 / 1.15 of the estimate it is admitted on.
const MEASURED_ICM = [
  [Array(4).fill(100), 100, 'sng-50-30-20', 5, 577],
  [Array(4).fill(15), 100, 'sng-50-30-20', 5, 627],
  [Array(4).fill(100), 100, 'sng-50-30-20', 1, 565],
  [Array(5).fill(100), 100, 'sng-50-30-20', 5, 833], // 2 runs
  [Array(6).fill(100), 100, 'sng-50-30-20', 5, 1471], // 4 runs
  [Array(6).fill(15), 100, 'sng-50-30-20', 5, 636],
  [Array(6).fill(100), 100, 'sng-50-30-20', 1, 858],
  [Array(7).fill(100), 100, 'sng-50-30-20', 5, 1022],
  [Array(7).fill(100), 0, 'sng-50-30-20', 5, 1046],
  [Array(7).fill(40), 100, 'sng-50-30-20', 5, 877],
  [MIXED_9.slice(0, 7), 100, 'sng-50-30-20', 5, 832],
  [Array(7).fill(100), 100, 'sng-50-30-20', 1, 722],
  [Array(8).fill(100), 100, 'sng-50-30-20', 5, 1761],
  [Array(8).fill(100), 0, 'sng-50-30-20', 5, 1707],
  [Array(8).fill(40), 100, 'sng-50-30-20', 5, 1332],
  [MIXED_9.slice(0, 8), 100, 'sng-50-30-20', 5, 1111],
  [Array(8).fill(100), 100, 'sng-50-30-20', 1, 1042],
  [NINE_100, 100, 'sng-50-30-20', 5, 3393], // 11 runs, the largest with kept factors
  [NINE_100, 0, 'sng-50-30-20', 5, 2902],
  [Array(9).fill(40), 100, 'sng-50-30-20', 5, 2226],
  [MIXED_9, 100, 'sng-50-30-20', 5, 1968],
  [Array(9).fill(15), 100, 'sng-50-30-20', 5, 1058],
  [NINE_100, 100, 'sng-50-30-20', 1, 1583],
  [Array(9).fill(40), 100, 'sng-50-30-20', 1, 1140],
  [MIXED_9, 100, 'sng-50-30-20', 1, 1010],
];

test('B10 (DESIGN §13.6, #581): an ICM estimate of four to nine seats covers the largest max RSS measured of each setting without a limit on the young heap, 115 x RSS <= 170 x estimate', () => {
  const ratios = MEASURED_ICM.map(([stacksBb, ante, payouts, threads, mib]) => {
    const rss = (mib + 0.5) * 2 ** 20;
    const estimate = labEstimate(stacksBb, ante, payouts, threads);
    assert.ok(115 * rss <= 170 * estimate.total, `${stacksBb} ${ante} ${payouts} on ${threads} workers: ${mib} MiB measured, ${estimate.total} bytes estimated (${(rss / estimate.total).toFixed(4)})`);
    return rss / estimate.total;
  });
  // and a share of seven to nine seats 0.05 smaller would not
  const nine = labEstimate(NINE_100, 100, 'sng-50-30-20', 5);
  const workers = nine.holders.slice(1).reduce((s, x) => s + x, 0);
  assert.ok(115 * Math.max(...ratios) * nine.total > 170 * (nine.total - 0.05 * workers));
});

// The estimates of 189b77e1 (before the workers' native bytes were counted), lab-scale: a chip estimate stays these bytes. An ICM one of
// two and three seats does too. Of independent seats it is above them by the loops' working areas (#583: 46,688 bytes for each thread
// and the coordinator, in whole pages with 33,032,064 of factors) and by the native bytes of its workers, and below them by what the
// ordering rows given back before the workers start took (#581): P2's two copies, less what the start brings, which they used to hide.
const LOOPS_AREAS = { 1: 129152, 5: 325760 };
const GIVEN_BACK = 434319056;
const BEFORE_NATIVE = {
  'chip 100,100 100 t1': 98926626, 'chip 100,100 100 t5': 207112866, 'icm 100,100 100 t1': 100362018, 'icm 100,100 100 t5': 212209378,
  'chip 100,100,100 100 t1': 963938858, 'chip 100,100,100 100 t5': 1070707738, 'icm 100,100,100 100 t1': 1658896234, 'icm 100,100,100 100 t5': 1767551866,
  'chip 100,100,100,100,100,100 100 t1': 1135692773, 'chip 100,100,100,100,100,100 100 t5': 1317394461,
  'icm 100,100,100,100,100,100 100 t1': 1239617499, 'icm 100,100,100,100,100,100 100 t5': 1434815955,
  'chip 100,100,100,100,100,100,100 100 t1': 975958943, 'chip 100,100,100,100,100,100,100 100 t5': 1140109399,
  'icm 100,100,100,100,100,100,100 100 t1': 1018610671, 'icm 100,100,100,100,100,100,100 100 t5': 1190022215,
  'chip 100,100,100,100,100,100,100,100 100 t1': 1227388636, 'chip 100,100,100,100,100,100,100,100 100 t5': 1434864404,
  'icm 100,100,100,100,100,100,100,100 100 t1': 1281099115, 'icm 100,100,100,100,100,100,100,100 100 t5': 1500267555,
  'chip 40,40,40,40,40,40,40,40,40 0 t1': 1255638112, 'chip 40,40,40,40,40,40,40,40,40 0 t5': 1467021256,
  'icm 40,40,40,40,40,40,40,40,40 0 t1': 1318124396, 'icm 40,40,40,40,40,40,40,40,40 0 t5': 1542766996,
  'chip 100,100,100,100,100,100,100,100,100 100 t1': 1654574222, 'chip 100,100,100,100,100,100,100,100,100 100 t5': 1935615118,
  'icm 100,100,100,100,100,100,100,100,100 100 t1': 1724105424, 'icm 100,100,100,100,100,100,100,100,100 100 t5': 2025291856,
  'chip 30,100,50,15,100,70,20,100,40 100 t1': 1163877457, 'chip 30,100,50,15,100,70,20,100,40 100 t5': 1376815153,
  'icm 30,100,50,15,100,70,20,100,40 100 t1': 1228840863, 'icm 30,100,50,15,100,70,20,100,40 100 t5': 1453099199,
};
const PIN_CASES = [
  [[100, 100], 100, [6000, 4000]], [[100, 100, 100], 100, 'sng-50-30-20'], [Array(6).fill(100), 100, 'sng-50-30-20'],
  [Array(7).fill(100), 100, 'sng-50-30-20'], [Array(8).fill(100), 100, 'sng-50-30-20'], [Array(9).fill(40), 0, 'sng-50-30-20'],
  [NINE_100, 100, 'mtt-ft-9'], [MIXED_9, 100, 'sng-50-30-20'],
];

test('B10 (DESIGN §13.6): a chip lab estimate keeps its bytes; an ICM one of four seats or more counts no ordering rows once its workers run, and their native bytes (pinned)', () => {
  const cases = PIN_CASES.flatMap(([stacksBb, ante, payouts]) => [1, 5].map((threads) => ({
    stacksBb, threads, chip: labEstimate(stacksBb, ante, null, threads), icm: labEstimate(stacksBb, ante, payouts, threads), name: (kind) => `${kind} ${stacksBb} ${ante} t${threads}`,
  })));
  assert.equal(cases.length, 16);
  // the totals first: a chip one the same bytes, an ICM one of two and three seats too
  // (#626: and the losses of its nodes, where the result phase is the largest)
  const withLosses = ({ total, phases, resident, arrays }) => (total === phases.result + resident ? arrays.nodeLosses : 0);
  for (const { stacksBb, threads, chip, icm, name } of cases) {
    assert.ok(chip.arrays.nodeLosses > 0 && chip.arrays.nodeLosses === icm.arrays.nodeLosses);
    assert.equal(chip.total, BEFORE_NATIVE[name('chip')] + withLosses(chip), name('chip'));
    const before = BEFORE_NATIVE[name('icm')];
    if (stacksBb.length < 4) assert.equal(icm.total, before + withLosses(icm), name('icm'));
    else assert.equal(icm.phases.result + icm.resident, before + LOOPS_AREAS[threads] + icm.arrays.nodeLosses - GIVEN_BACK, name('icm'));
  }
  // then what the ICM ones add: their workers' native bytes, to the result phase (the run phase is part of it); a chip one has none
  const { ICM_WORKER_NATIVE } = footprint;
  assert.deepEqual(ICM_WORKER_NATIVE, { 5: 0.3, 6: 0.3, 7: 0.95, 8: 0.95, 9: 0.95 });
  for (const { stacksBb, chip, icm, name } of cases) {
    assert.equal('native' in chip, false, `${name('chip')}: no native bytes`);
    assert.equal('loops' in chip.arrays, false, `${name('chip')}: no working areas`);
    const workers = icm.holders.slice(1).reduce((s, x) => s + x, 0);
    assert.equal(icm.native, Math.ceil((ICM_WORKER_NATIVE[stacksBb.length] ?? 0) * workers), `${name('icm')}: its workers' native bytes`);
    assert.equal(icm.total, Math.max(icm.phases.prepare, icm.phases.decompose + icm.resident, icm.phases.result + icm.resident + icm.native), name('icm'));
    assert.ok(icm.phases.run < icm.phases.result, `${name('icm')}: the run phase within the result phase`);
  }
  // (#581) a small game's most is before its workers start, while its factors are decomposed from the rows: what it then needs is pinned
  const small = labEstimate(Array(4).fill(15), 100, 'sng-50-30-20', 5);
  assert.deepEqual([small.total, small.phases.decompose + small.resident, small.phases.prepare], [558016904, 558016904, 522985204]);
});
