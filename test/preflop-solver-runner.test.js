// B5 and B11 of #498 PR-A with the thread runner (DESIGN §4.9, §4.10): the same bytes with any number of workers and
// any `active`; a worker that fails, throws, answers wrongly or too late, or dies breaks the solver and no value leaves;
// a start that fails reports whether its workers were seen to end; the estimate is exact for the typed arrays and the
// admission starts nothing when the allowance is one byte short.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveSpec } from '../training/preflop-solver/spec.js';
import { independentModel, jointModel } from '../training/preflop-solver/model.js';
import { createPreflopSolver, prepareSolve } from '../training/preflop-solver/solver.js';
import { encodeResult } from '../training/preflop-solver/result.js';
import { HEADER_REST, estimatePreflopBytes, modelBytes } from '../training/preflop-solver/footprint.js';
import { createCore, planSplit } from '../training/preflop-solver/split.js';
import { independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import {
  createPreflopWorkerSolver, descriptorOf, ownerRanges, startPreflopSolve,
} from '../tools/lab-solver-preflop.js';
import { BASE_BYTES } from '../training/preflop-solver/footprint.js';
import { independentInput, syntheticBundle } from './helpers/preflop-sources.mjs';
import { fakeWorkerFactory } from './helpers/preflop-workers.mjs';
import { allocationsOf } from './helpers/preflop-allocations.mjs';
import { decompose } from '../training/preflop-solver/lowrank.js';
import { familiesOf } from '../training/preflop-solver/solver.js';
import { buildTree } from '../training/preflop-solver/tree.js';

const snapshot = modelSnapshot(p2IndependentModel(independentInput(5, 41)));
const six = resolveSpec({
  schema: 1, seats: 6, stacks: new Array(6).fill(1500), ante: 100, eqr: 'none', maxIterations: 50, gainTarget: 1e-12,
});
const sixModel = (shared) => independentModel(snapshot, null, { shared });
const three = resolveSpec({
  schema: 1, seats: 3, stacks: [3000, 3000, 3000], ante: 100, eqr: 'none', maxIterations: 50, gainTarget: 1e-12,
});
const threeModel = (shared) => jointModel(3, syntheticBundle(4, 33), null, { shared });
const failed = (code) => (error) => error?.code === code;

function localBytes({ spec, tables }, model) {
  const solver = createPreflopSolver(spec, tables, model);
  solver.step(spec.maxIterations);
  return encodeResult(solver.result());
}

async function solveWith(options) {
  const solver = await createPreflopWorkerSolver(options);
  try {
    await solver.step(options.spec.maxIterations);
    return { bytes: encodeResult(await solver.result()), solver };
  } finally {
    await solver.close();
  }
}

test('B5 runner: real worker threads 1 to 3 and active 1 give the bytes of the solve in this thread; workers read the model in place', async () => {
  for (const [{ spec, tables }, model] of [[six, sixModel], [three, threeModel]]) {
    const expected = localBytes({ spec, tables }, model(false));
    for (const threads of [0, 1, 2, 3]) {
      const { bytes, solver } = await solveWith({
        spec, tables, model: model(threads > 0), threads,
      });
      assert.deepEqual(bytes, expected, `${spec.seats} seats, ${threads} threads`);
      assert.equal(solver.threads, threads);
      if (threads > 0) assert.deepEqual(solver.sharedInputs(), new Array(threads).fill(true), 'every worker reads the shared arrays without a copy');
    }
    const { bytes, solver } = await solveWith({
      spec, tables, model: model(true), threads: 3, active: 1,
    });
    assert.deepEqual(bytes, expected, 'active 1 before the first iteration');
    assert.equal(solver.threads, 3);
    assert.equal(solver.active, 1);
  }
});

test('B11: active changed between iterations changes no byte; five workers at active 1 are told apart from one worker', async () => {
  const { spec, tables } = six;
  const expected = localBytes(six, sixModel(false));
  const solver = await createPreflopWorkerSolver({
    spec, tables, model: sixModel(true), threads: 5, createWorker: fakeWorkerFactory(),
  });
  assert.equal(solver.active, 5);
  await solver.step(7);
  solver.setActive(1);
  assert.equal(solver.active, 1);
  assert.equal(solver.threads, 5);
  await solver.step(20);
  solver.setActive(2);
  await solver.step(50);
  assert.deepEqual(encodeResult(await solver.result()), expected);
  await solver.close();
  const one = await createPreflopWorkerSolver({
    spec, tables, model: sixModel(true), threads: 1, createWorker: fakeWorkerFactory(),
  });
  assert.equal(one.threads, 1);
  assert.equal(one.active, 1);
  await one.close();
  assert.throws(() => one.setActive(0), failed('PREFLOP_SPEC_INVALID'));
});

test('B11: the typed arrays each holder allocates are the estimate, byte for byte; the model, factors and result too', async () => {
  for (const [{ spec, tables }, model] of [[six, sixModel], [three, threeModel]]) {
    for (const threads of [0, 2, 5]) {
      const solver = await createPreflopWorkerSolver({
        spec, tables, model: model(threads > 0), threads, createWorker: fakeWorkerFactory(),
      });
      await solver.step(spec.maxIterations);
      const actual = [solver.coordinatorBytes(), ...(threads > 0 ? await solver.workerBytes() : [])];
      assert.deepEqual(actual, solver.estimate.typed, `${spec.seats} seats, ${threads} threads`);
      const result = await solver.result();
      const arrays = ['strategy', 'ownReach', 'cfMass', 'classValue'].reduce((s, name) => s + result[name].byteLength, 0);
      assert.equal(solver.estimate.arrays.result, arrays);
      await solver.close();
    }
    const built = model(false);
    const kept = Object.values(built).flatMap((x) => (ArrayBuffer.isView(x) ? [x] : Array.isArray(x) ? x : [])).reduce((s, x) => s + x.byteLength, 0);
    assert.equal(modelBytes(descriptorOf(built)).kept, kept, `${spec.seats} seats: the model's arrays`);
  }
  for (const exact of [false, true]) {
    const prep = prepareSolve(six.spec, six.tables, sixModel(true), { exact, shared: true });
    const estimate = estimatePreflopBytes(six.spec, six.tables, descriptorOf(prep.model), { threads: 2, exact });
    const factors = prep.factors === null ? 0 : ['U', 'lam', 'P', 'Qr', 'sig'].reduce((s, name) => s + (prep.factors[name]?.byteLength ?? 0), 0);
    assert.equal(estimate.arrays.factors, factors, `factors, exact ${exact}`);
    assert.equal(estimate.arrays.Ssym, prep.Ssym === null ? 0 : prep.Ssym.byteLength, `symmetrized S, exact ${exact}`);
  }
});

test('B11 allocations counted apart: the coordinator\'s arrays, and the result phase with the header the encoder holds three times', () => {
  const cases = [
    ['3 seats, 100 BB', 3, 10000, 100, jointModel(3, syntheticBundle(4, 33))],
    ['2 seats, 15 BB', 2, 1500, 0, jointModel(2, { pair: syntheticBundle(3, 21).pair })],
    // the widest tree of the supported range: its header is the longest
    ['9 seats, 100 BB', 9, 10000, 100, independentModel(modelSnapshot(p2IndependentModel(independentInput(2, 41))))],
  ];
  for (const [label, seats, stack, ante, model] of cases) {
    const { spec, tables } = resolveSpec({
      schema: 1, seats, stacks: new Array(seats).fill(stack), ante, eqr: 'none', maxIterations: 1, gainTarget: 1e-12,
    });
    const estimate = estimatePreflopBytes(spec, tables, descriptorOf(model), { threads: 0 });
    // the coordinator's arrays besides the root part: the plan's holders and the core's class weights
    const prep = prepareSolve(spec, tables, model);
    const planned = allocationsOf(() => planSplit(prep.tree, { threads: 0 }));
    const core = allocationsOf(() => createCore(prep.shared, planned.value, { maxIterations: 1, gainTarget: 1e-12, bb: 100 }));
    assert.equal(planned.bytes + core.bytes - core.value.root.bytes(), estimate.arrays.coordinator, `${label}: the coordinator's arrays`);
    // the result phase: what the result and its bytes allocate, and the header's UTF-8 bytes and string the counter
    // cannot see (TextEncoder makes its array inside), are within what the estimate adds to the run for it
    const solver = createPreflopSolver(spec, tables, model);
    solver.step(1);
    const result = allocationsOf(() => solver.result());
    const bytes = allocationsOf(() => encodeResult(result.value));
    const header = new DataView(bytes.value.buffer).getUint32(8, true);
    assert.ok(header <= estimate.arrays.header && header > estimate.arrays.header - HEADER_REST, `${label}: header ${header} bytes, estimated ${estimate.arrays.header}`);
    assert.equal(estimate.arrays.encoding, 12 + 3 * estimate.arrays.header + estimate.arrays.result);
    const counted = result.bytes + bytes.bytes + 2 * header;
    assert.ok(counted <= estimate.phases.result - estimate.phases.run, `${label}: the result phase allocates ${counted} bytes, estimated ${estimate.phases.result - estimate.phases.run}`);
  }
});

test('B11 allocations counted apart: building a model, decomposing one owner and the replies are within the estimate', async () => {
  // a three-seat model from content: everything it makes while it is built (the rows, the hashed rows, the tensors)
  for (const C of [5, 12]) {
    const bundle = syntheticBundle(C, 33);
    for (const seats of [2, 3]) {
      const { value: built, bytes } = allocationsOf(() => jointModel(seats, seats === 2 ? { pair: bundle.pair } : bundle));
      assert.equal(modelBytes(descriptorOf(built)).peak, bytes, `${seats} seats, C=${C}: what building the model allocates`);
    }
  }
  // an independent model: P2's model and its snapshot, then (P2's let go) this model from the snapshot
  {
    const input = independentInput(7, 41);
    const p2 = allocationsOf(() => p2IndependentModel(input));
    const snap = allocationsOf(() => modelSnapshot(p2.value));
    const mine = allocationsOf(() => independentModel(snap.value));
    assert.equal(modelBytes(descriptorOf(mine.value)).peak, Math.max(p2.bytes + snap.bytes, snap.bytes + mine.bytes));
  }
  // the decomposition of one owner, each family apart (the estimate holds the larger): the full-length factor arrays
  // of that family, and one owner's temporaries, which the power steps reuse
  {
    const model = independentModel(modelSnapshot(p2IndependentModel(independentInput(40, 41))));
    const estimate = estimatePreflopBytes(six.spec, six.tables, descriptorOf(model), { threads: 0 });
    const { decomposing } = estimate.arrays;
    const factorBytes = (f) => ['U', 'lam', 'P', 'Qr', 'sig'].reduce((s, name) => s + (f[name]?.byteLength ?? 0), 0);
    for (const families of [{ S: true, Q: false }, { S: false, Q: true }]) {
      const { value, bytes } = allocationsOf(() => decompose(model, { rank: estimate.rank, families, owners: [2, 3] }));
      const bound = decomposing + factorBytes(value);
      assert.ok(bytes <= bound, `${JSON.stringify(families)}: ${bytes} of ${bound}`);
      // the Q family is the larger: its typed arrays are the estimate but for the JS arrays counted in it (the Jacobi
      // values and the two owner lists)
      if (families.Q) assert.equal(bound - bytes, 8 * (estimate.rank + 8) + 2 * 8 * 40);
    }
  }
  // no three-way end: no symmetrized S is made and none is counted
  {
    const capped = resolveSpec({
      schema: 1, seats: 6, stacks: new Array(6).fill(1500), ante: 100, eqr: 'none', tree: { caps: [2, 2, 2, 2] }, maxIterations: 5,
    });
    const model = sixModel(true);
    assert.equal(familiesOf(buildTree(capped.spec, capped.tables)).S, false);
    for (const exact of [false, true]) {
      const prep = prepareSolve(capped.spec, capped.tables, model, { exact, shared: true });
      assert.equal(prep.Ssym, null, `exact ${exact}`);
      assert.equal(estimatePreflopBytes(capped.spec, capped.tables, descriptorOf(model), { threads: 2, exact }).arrays.Ssym, 0);
      // in this thread the kernel makes none of its own either
      const local = await createPreflopWorkerSolver({
        spec: capped.spec, tables: capped.tables, model: sixModel(false), threads: 0, exact,
      });
      await local.step(capped.spec.maxIterations); // the caches fill as the iterations pass
      assert.deepEqual([local.coordinatorBytes()], local.estimate.typed, `exact ${exact}, this thread`);
      await local.close();
    }
  }
  // the EQR grid is alive from the tables on: in the preparation and the decomposition, here and with workers
  {
    const withEqr = resolveSpec({
      schema: 1, seats: 6, stacks: new Array(6).fill(1500), ante: 100, eqr: 'v1', maxIterations: 5,
    });
    const without = resolveSpec({
      schema: 1, seats: 6, stacks: new Array(6).fill(1500), ante: 100, eqr: 'none', maxIterations: 5,
    });
    const descriptor = {
      kind: 'independent', classes: 169, source: 'tables', triple: true, tableBytes: { pair: 1000, triple: 2000 },
    };
    for (const threads of [0, 2]) {
      const a = estimatePreflopBytes(withEqr.spec, withEqr.tables, descriptor, { threads });
      const b = estimatePreflopBytes(without.spec, without.tables, descriptor, { threads });
      for (const phase of ['prepare', 'decompose']) assert.equal(a.phases[phase] - b.phases[phase], withEqr.tables.eqr.R.byteLength, `${phase}, ${threads} threads`);
    }
  }
  // the requests and replies as they pass: each worker's inputs and its best-response answer, byte for byte
  for (const [{ spec, tables }, model] of [[six, sixModel], [three, threeModel]]) {
    const seen = [];
    const createWorker = fakeWorkerFactory({
      onRequest: (m, index) => {
        if (m.type !== 'request' || m.request.kind !== 'bestResponse') return;
        (seen[index] ??= { inputs: 0, answers: 0 }).inputs = m.request.units.reduce((s, x) => s + x.inputs.byteLength, 0);
      },
      answer: (m, index) => {
        if (m.type === 'answer' && m.reply.kind === 'bestResponse') seen[index].answers = m.reply.units.reduce((s, x) => s + x.t.byteLength + x.b.byteLength, 0);
        return m;
      },
    });
    const solver = await createPreflopWorkerSolver({
      spec, tables, model: model(true), threads: 2, createWorker,
    });
    await solver.step(25);
    assert.deepEqual(seen, solver.estimate.messages.slice(1), `${spec.seats} seats`);
    await solver.close();
  }
});

test('B11: the admission starts when the allowance is the estimate and reads, builds and starts nothing one byte below', async () => {
  const { spec, tables } = six;
  const descriptor = descriptorOf(sixModel(false));
  const calls = { load: 0, worker: 0 };
  const createWorker = fakeWorkerFactory();
  const counted = () => { calls.worker += 1; return createWorker(); };
  const loadModel = async () => { calls.load += 1; return sixModel(true); };
  const probe = await startPreflopSolve({
    spec, tables, descriptor, loadModel, maxBytes: Infinity, threads: 2, createWorker: counted,
  });
  const total = probe.estimate.total;
  await probe.close();
  calls.load = 0;
  calls.worker = 0;
  await assert.rejects(startPreflopSolve({
    spec, tables, descriptor, loadModel, maxBytes: total - 1, threads: 2, createWorker: counted,
  }), failed('PREFLOP_TOO_LARGE'));
  assert.deepEqual(calls, { load: 0, worker: 0 }, 'nothing read, built or started');
  const solver = await startPreflopSolve({
    spec, tables, descriptor, loadModel, maxBytes: total, threads: 2, createWorker: counted,
  });
  assert.deepEqual(calls, { load: 1, worker: 2 });
  await solver.step(3);
  await solver.close();
});

test('B11: with workers the workers decompose consecutive owner ranges that cover every class once; the estimate holds them', async () => {
  assert.deepEqual(ownerRanges(10, 3), [[0, 4], [4, 7], [7, 10]]);
  assert.deepEqual(ownerRanges(2, 4), [[0, 1], [1, 2], [2, 2], [2, 2]]);
  const { spec, tables } = six;
  const local = estimatePreflopBytes(spec, tables, descriptorOf(sixModel(false)), { threads: 0 });
  const one = estimatePreflopBytes(spec, tables, descriptorOf(sixModel(false)), { threads: 1 });
  const ownBytes = (arrays) => arrays.reduce((s, x) => s + (ArrayBuffer.isView(x) && !(x.buffer instanceof SharedArrayBuffer) ? x.byteLength : 0), 0);
  for (const threads of [1, 2, 5]) {
    const asked = [];
    const copied = [];
    const answered = [];
    const createWorker = fakeWorkerFactory({
      onRequest: (m, index) => {
        if (m.type !== 'decompose') return;
        asked.push([index, m.owners]);
        copied[index] = ownBytes(Object.values(m.model)); // what the message copies: the arrays not on shared memory
      },
      answer: (m, index) => {
        if (m.type === 'factors') answered[index] = ownBytes(Object.values(m.factors));
        return m;
      },
    });
    const solver = await createPreflopWorkerSolver({
      spec, tables, model: sixModel(true), threads, createWorker,
    });
    const classes = sixModel(false).classes;
    assert.deepEqual(asked.sort((a, b) => a[0] - b[0]).map((x) => x[1]), ownerRanges(classes, threads), `${threads} workers`);
    // every worker holds its copies of the model's small arrays, one owner's temporaries (counted apart by the
    // allocation test) and its full-length factors; the coordinator its own phase, every range as it arrives and the join
    const { phases, arrays } = solver.estimate;
    assert.ok(arrays.decomposing > 0 && copied[0] > 0);
    assert.deepEqual(answered, new Array(threads).fill(arrays.factors), 'each worker answers the full-length factors');
    assert.equal(one.phases.decompose - local.phases.decompose, BASE_BYTES.worker + copied[0] + arrays.factors);
    assert.equal(phases.decompose - one.phases.decompose, (threads - 1) * (BASE_BYTES.worker + copied[0] + arrays.decomposing + arrays.factors));
    await solver.step(spec.maxIterations);
    assert.deepEqual(encodeResult(await solver.result()), localBytes(six, sixModel(false)));
    await solver.close();
  }
  // a model whose three-seat ends are solved exactly is not decomposed
  const exactAsked = [];
  const exact = await createPreflopWorkerSolver({
    spec, tables, model: sixModel(true), threads: 2, exact: true, createWorker: fakeWorkerFactory({ onRequest: (m) => { if (m.type === 'decompose') exactAsked.push(m); } }),
  });
  assert.equal(exactAsked.length, 0);
  await exact.close();
});

test('B11: factors from one worker that are not its range break the start: NaN, other owners, short, long, missing, another rank, a plain array, shared or repeated memory, numbers outside its range, a skipped owner, a worker error', async () => {
  const { spec, tables } = six;
  // the first owner of the worker's range, and the index of term h of class b in a wide array of owner a
  const at = (m, b, a, h) => (b * m.factors.classes + a) * m.factors.r + h;
  const zeroOwner = (m, a, names) => {
    const { classes: C, r } = m.factors;
    for (const name of names) {
      const x = m.factors[name];
      if (name === 'lam' || name === 'sig') x.fill(0, a * r, (a + 1) * r);
      else for (let b = 0; b < C; b += 1) x.fill(0, (b * C + a) * r, (b * C + a + 1) * r);
    }
  };
  const cases = [
    ['a number for an owner of the other worker', (m) => { m.factors.U[at(m, 2, 0, 0)] = 0.25; return m; }, 'PREFLOP_WORKER_FAILED', /owner 0, term 0, class 2, which is not computed/],
    ['a value for an owner of the other worker', (m) => { m.factors.lam[0] = 0.5; return m; }, 'PREFLOP_WORKER_FAILED', /lam of owner 0/],
    ['an owner of its range skipped', (m) => { zeroOwner(m, m.factors.owners[0], ['U', 'lam', 'P', 'Qr', 'sig']); return m; }, 'PREFLOP_WORKER_FAILED', /U of owner \d+, term 0, is not a unit vector/],
    ['a vector that is not of norm one', (m) => {
      const a = m.factors.owners[0];
      for (let b = 0; b < m.factors.classes; b += 1) m.factors.U[at(m, b, a, 1)] *= 1 + 1e-6;
      return m;
    }, 'PREFLOP_WORKER_FAILED', /term 1, is not a unit vector/],
    ['the side-pot family of an owner skipped', (m) => { zeroOwner(m, m.factors.owners[0], ['P', 'Qr', 'sig']); return m; }, 'PREFLOP_WORKER_FAILED', /has a Q block but no singular value/],
    ['a left vector without its singular value', (m) => { zeroOwner(m, m.factors.owners[0], ['sig']); return m; }, 'PREFLOP_WORKER_FAILED', /P of owner \d+, term 0, is not zero/],
    ['NaN', (m) => { m.factors.U[m.factors.U.length - 1] = Number.NaN; return m; }, 'PREFLOP_WORKER_FAILED'],
    ['infinite', (m) => { m.factors.sig[0] = Infinity; return m; }, 'PREFLOP_WORKER_FAILED'],
    ['other owners', (m) => { m.factors.owners = [m.factors.owners[0], m.factors.owners[1] + 1]; return m; }, 'PREFLOP_WORKER_FAILED'],
    ['short', (m) => { m.factors.lam = m.factors.lam.slice(1); return m; }, 'PREFLOP_WORKER_FAILED'],
    ['long', (m) => { m.factors.lam = Float64Array.from([...m.factors.lam, 0]); return m; }, 'PREFLOP_WORKER_FAILED'],
    ['missing', (m) => { m.factors.P = null; return m; }, 'PREFLOP_WORKER_FAILED'],
    ['another rank', (m) => { m.factors.r += 1; return m; }, 'PREFLOP_WORKER_FAILED'],
    ['a plain array', (m) => { m.factors.Qr = Array.from(m.factors.Qr); return m; }, 'PREFLOP_WORKER_FAILED'],
    ['shared memory', (m) => {
      const x = new Float64Array(new SharedArrayBuffer(m.factors.U.byteLength));
      x.set(m.factors.U);
      m.factors.U = x;
      return m;
    }, 'PREFLOP_WORKER_FAILED'],
    ['two arrays on one buffer', (m) => {
      const both = new Float64Array(m.factors.lam.length + m.factors.sig.length);
      both.set(m.factors.lam);
      both.set(m.factors.sig, m.factors.lam.length);
      m.factors.lam = both.subarray(0, m.factors.lam.length);
      m.factors.sig = both.subarray(m.factors.lam.length);
      return m;
    }, 'PREFLOP_WORKER_FAILED'],
    ['a worker error', (m) => ({
      protocol: m.protocol, seq: m.seq, type: 'error', code: 'PREFLOP_TOO_LARGE', message: 'no memory',
    }), 'PREFLOP_TOO_LARGE'],
  ];
  // without an ante no side pot of three seats is reached: the factors of the Q family are not asked for
  const noAnte = resolveSpec({
    schema: 1, seats: 6, stacks: new Array(6).fill(1500), ante: 0, eqr: 'none', maxIterations: 5, gainTarget: 1e-12,
  });
  let unasked = null;
  try {
    await createPreflopWorkerSolver({
      spec: noAnte.spec,
      tables: noAnte.tables,
      model: sixModel(true),
      threads: 2,
      createWorker: fakeWorkerFactory({
        answer: (m, index) => {
          if (m.type !== 'factors' || index !== 1) return m;
          assert.equal(m.factors.P, null);
          m.factors.P = new Float64Array(m.factors.U.length);
          return m;
        },
      }),
    });
  } catch (caught) { unasked = caught; }
  assert.equal(unasked?.code, 'PREFLOP_WORKER_FAILED');
  assert.match(unasked.message, /P that was not asked for/);
  for (const [name, change, code, message = null] of cases) {
    const createWorker = fakeWorkerFactory({ answer: (m, index) => (m.type === 'factors' && index === 1 ? change(m) : m) });
    let error = null;
    try {
      await createPreflopWorkerSolver({
        spec, tables, model: sixModel(true), threads: 2, createWorker,
      });
    } catch (caught) { error = caught; }
    assert.equal(error?.code, code, name);
    if (message !== null) assert.match(error.message, message, name);
    assert.equal(error.confirmed, true, name);
  }
});

/** A solver over fake workers whose answers to `kind` at `iteration` are changed by `change(reply)`. */
async function brokenBy(kind, iteration, change, extra = {}) {
  const { spec, tables } = three;
  const createWorker = fakeWorkerFactory({
    answer: (message, index) => {
      const reply = message.reply;
      if (message.type !== 'answer' || reply.kind !== kind || reply.iteration !== iteration || index !== 0) return message;
      return change(message);
    },
  });
  const solver = await createPreflopWorkerSolver({
    spec, tables, model: threeModel(true), threads: 2, createWorker, ...extra,
  });
  await solver.step(iteration - 1);
  return { solver, createWorker };
}

async function assertBroken(solver, code, before) {
  await assert.rejects(solver.step(1), failed(code));
  assert.equal(solver.state, 'broken');
  assert.throws(() => solver.progress(), failed(code));
  await assert.rejects(solver.result(), failed(code));
  await assert.rejects(solver.step(1), failed(code), 'every later call is refused with the failure');
  assert.throws(() => solver.setActive(1), failed(code), 'a broken solver takes no new active count');
  assert.equal(solver.active, before.active);
  const { confirmed } = await solver.close();
  assert.equal(confirmed, true);
}

test('B11: a wrong answer from one worker after the other has updated its units breaks the solver: length, NaN, a unit missing or doubled or not its own, another request, shared memory', async () => {
  const cases = [
    ['short slots', (m) => { m.reply.units[0].slots = m.reply.units[0].slots.slice(1); return m; }],
    ['NaN', (m) => { m.reply.units[0].slots[0] = Number.NaN; return m; }],
    ['infinite', (m) => { m.reply.units[0].slots[0] = -Infinity; return m; }],
    ['a missing unit', (m) => { m.reply.units = m.reply.units.slice(1); return m; }],
    ['a doubled unit', (m) => { m.reply.units = [m.reply.units[0], ...m.reply.units.slice(0, -1)]; return m; }],
    ['a unit of the other worker', (m) => { m.reply.units[0] = { ...m.reply.units[0], unit: 1 + Math.max(...m.reply.units.map((x) => x.unit)) }; return m; }],
    ['a stale iteration', (m) => { m.reply.iteration -= 1; return m; }],
    ['another kind', (m) => { m.reply.kind = 'bestResponse'; return m; }],
    ['another sequence number of the order', (m) => { m.reply.seq += 1; return m; }],
    ['another message sequence number', (m) => { m.seq += 1; return m; }],
    ['shared memory', (m) => {
      const x = m.reply.units[0].slots;
      const shared = new Float64Array(new SharedArrayBuffer(x.byteLength));
      shared.set(x);
      m.reply.units[0].slots = shared;
      return m;
    }],
    ['a worker error', (m) => ({
      protocol: m.protocol, seq: m.seq, type: 'error', code: 'PREFLOP_INTERNAL', message: 'thrown',
    })],
  ];
  for (const [name, change] of cases) {
    const { solver } = await brokenBy('eval', 5, change);
    assert.equal(solver.progress().iterations, 4, name);
    const expectCode = name === 'a worker error' ? 'PREFLOP_INTERNAL' : 'PREFLOP_WORKER_FAILED';
    await assertBroken(solver, expectCode, { active: solver.active });
  }
});

test('B11: a result page out of range or zero for a unit with decisions breaks the solver; the iteration is not counted', async () => {
  for (const [name, change] of [
    ['negative strategy sum', (m) => { const p = m.reply.units.find((x) => x.strategySum.length > 0); p.strategySum[0] = -1; return m; }],
    ['own reach above one', (m) => { const p = m.reply.units.find((x) => x.ownReach.length > 0); p.ownReach[0] = 1.5; return m; }],
    ['zero page', (m) => { const p = m.reply.units.find((x) => x.strategySum.length > 0); p.strategySum.fill(0); return m; }],
    ['strategy sums whose total overflows', (m) => { const p = m.reply.units.find((x) => x.strategySum.length > 0); p.strategySum.fill(Number.MAX_VALUE); return m; }],
  ]) {
    const { solver } = await brokenBy('result', 50, change);
    assert.equal(solver.progress().iterations, 49, name);
    await assertBroken(solver, 'PREFLOP_WORKER_FAILED', { active: solver.active });
  }
});

test('B11: a worker that dies, exits or answers too late breaks the solver', async () => {
  const { spec, tables } = three;
  for (const how of ['error', 'exit']) {
    const createWorker = fakeWorkerFactory({ answer: (m, index) => (m.type === 'answer' && m.reply.iteration === 3 && index === 1 ? null : m) });
    const solver = await createPreflopWorkerSolver({
      spec, tables, model: threeModel(true), threads: 2, createWorker,
    });
    await solver.step(2);
    const step = solver.step(1);
    setImmediate(() => createWorker.workers[1].kill(how, how === 'error' ? new Error('died') : 3));
    await assert.rejects(step, failed('PREFLOP_WORKER_FAILED'));
    assert.equal(solver.state, 'broken');
    await solver.close();
  }
  const silent = fakeWorkerFactory({ answer: (m) => (m.type === 'answer' && m.reply.iteration === 2 ? null : m) });
  const late = await createPreflopWorkerSolver({
    spec, tables, model: threeModel(true), threads: 2, createWorker: silent, roundTripMs: 200,
  });
  await late.step(1);
  await assert.rejects(late.step(1), (error) => error.code === 'PREFLOP_WORKER_FAILED' && /in time/.test(error.message));
  assert.equal((await late.close()).confirmed, true);
});

test('B11: two workers that answer for each other\'s units (same lengths, every unit once overall) break the solver', async () => {
  const { spec, tables } = three;
  for (const kind of ['eval', 'bestResponse']) {
    const held = [];
    let swapped = false;
    const createWorker = fakeWorkerFactory({
      answer: (message, index) => {
        if (message.type !== 'answer' || message.reply.kind !== kind || message.reply.iteration !== 25) return message;
        held[index] = message;
        if (held.filter(Boolean).length < 2) return null;
        // a unit of each worker with answers of the same length: exchange their numbers, deliver both
        const slotsOf = (x) => (kind === 'eval' ? x.slots.length : x.t.length);
        const pair = held[0].reply.units.flatMap((x) => held[1].reply.units.filter((y) => slotsOf(y) === slotsOf(x)).map((y) => [x, y]))[0];
        assert.ok(pair, `${kind}: two units of equal length on the two workers`);
        [pair[0].unit, pair[1].unit] = [pair[1].unit, pair[0].unit];
        swapped = true;
        const other = 1 - index;
        setImmediate(() => createWorker.workers[other].emit('message', held[other]));
        return held[index];
      },
    });
    const solver = await createPreflopWorkerSolver({
      spec, tables, model: threeModel(true), threads: 2, createWorker,
    });
    await solver.step(24);
    await assert.rejects(solver.step(1), (error) => error.code === 'PREFLOP_WORKER_FAILED' && /does not hold/.test(error.message), kind);
    assert.ok(swapped);
    assert.equal(solver.state, 'broken');
    await solver.close();
  }
});

test('B11: an answer that arrives after the deadline breaks the solver even when its timer has not run yet', async () => {
  const { spec, tables } = three;
  const createWorker = fakeWorkerFactory({
    answer: (m, index) => {
      if (m.type === 'answer' && m.reply.iteration === 2 && index === 0) {
        // hold the event loop past the deadline, then deliver: the message comes before the timer can run
        const until = performance.now() + 1300;
        while (performance.now() < until) { /* busy */ }
      }
      return m;
    },
  });
  const solver = await createPreflopWorkerSolver({
    spec, tables, model: threeModel(true), threads: 2, createWorker, roundTripMs: 1000,
  });
  await solver.step(1);
  await assert.rejects(solver.step(1), (error) => error.code === 'PREFLOP_WORKER_FAILED' && /in time/.test(error.message));
  assert.equal(solver.state, 'broken');
  await assert.rejects(solver.result(), failed('PREFLOP_WORKER_FAILED'));
  await solver.close();
});

test('B11: a closed solver takes no new active count; an invalid count is refused either way', async () => {
  const { spec, tables } = three;
  for (const threads of [0, 2]) {
    const solver = await createPreflopWorkerSolver({
      spec, tables, model: threeModel(threads > 0), threads, createWorker: fakeWorkerFactory(),
    });
    await solver.step(1);
    await solver.close();
    assert.throws(() => solver.setActive(1), failed('PREFLOP_CLOSED'), `${threads} threads`);
    assert.throws(() => solver.setActive(0), failed('PREFLOP_SPEC_INVALID'));
  }
});

test('B11: with active 1 the workers decompose and start one at a time', async () => {
  const { spec, tables } = six;
  for (const [active, most] of [[1, 1], [Infinity, 3]]) {
    let inFlight = 0;
    let peak = 0;
    const createWorker = fakeWorkerFactory({
      onRequest: (m) => { if (m.type === 'decompose' || m.type === 'init') { inFlight += 1; peak = Math.max(peak, inFlight); } },
      answer: (m) => { if (m.type === 'factors' || m.type === 'ready') inFlight -= 1; return m; },
    });
    const solver = await createPreflopWorkerSolver({
      spec, tables, model: sixModel(true), threads: 3, active, createWorker,
    });
    assert.equal(peak, most, `active ${active}`);
    await solver.close();
  }
});

test('B11: a start that fails (the second worker cannot start, the first is not seen to end) carries confirmed and close()', async () => {
  const { spec, tables } = three;
  // the first terminate() never settles and its worker never exits; only a second terminate() ends it
  let calls = 0;
  const made = fakeWorkerFactory({
    terminate: (index, finish) => {
      calls += 1;
      if (calls === 1) return new Promise(() => {});
      finish();
      return Promise.resolve(1);
    },
  });
  let count = 0;
  const createWorker = () => {
    count += 1;
    if (count === 2) throw new Error('no second worker');
    return made();
  };
  let error = null;
  try {
    await createPreflopWorkerSolver({
      spec, tables, model: threeModel(true), threads: 2, createWorker, terminateMs: 50,
    });
  } catch (caught) { error = caught; }
  assert.equal(error?.code, 'PREFLOP_WORKER_FAILED');
  assert.equal(error.confirmed, false);
  assert.equal(typeof error.close, 'function');
  assert.equal(calls, 1, 'the start asked once');
  assert.deepEqual(await error.close(), { confirmed: true });
  assert.equal(calls, 2, 'close() asked the worker that was not seen to end again');
  assert.deepEqual(await error.close(), { confirmed: true });
  assert.equal(calls, 2, 'and not again once it has ended');
});

test('B11: one operation at a time; a result before the stop is refused without breaking; a close racing the last answer gives nothing', async () => {
  const { spec, tables } = three;
  const solver = await createPreflopWorkerSolver({
    spec, tables, model: threeModel(true), threads: 2, createWorker: fakeWorkerFactory(),
  });
  const first = solver.step(3);
  await assert.rejects(solver.step(1), failed('PREFLOP_BUSY'));
  await first;
  assert.equal(solver.progress().iterations, 3);
  await assert.rejects(solver.result(), failed('PREFLOP_NOT_DONE'));
  assert.equal(solver.state, 'ready');
  await solver.step(1);
  await solver.close();

  // the close lands before the last answer arrives, and (second case) right after the runner took it
  for (const when of ['before', 'after']) {
    let closeNow = null;
    const racing = fakeWorkerFactory({
      answer: (m) => {
        if (when === 'before' && m.type === 'answer' && m.reply.kind === 'result') closeNow();
        return m;
      },
    });
    const last = await createPreflopWorkerSolver({
      spec, tables, model: threeModel(true), threads: 2, createWorker: racing,
    });
    closeNow = () => { void last.close(); };
    if (when === 'after') {
      // a listener added after the runner's: it runs once the runner has taken the last answer of the solve (the
      // result page of the second worker), before the step goes on
      let pages = 0;
      for (const worker of racing.workers) {
        worker.on('message', (m) => {
          if (m.type === 'answer' && m.reply.kind === 'result') pages += 1;
          if (pages === racing.workers.length) closeNow();
        });
      }
    }
    await assert.rejects(last.step(50), failed('PREFLOP_CLOSED'), when);
    await assert.rejects(last.result(), failed('PREFLOP_CLOSED'));
    assert.throws(() => last.progress(), failed('PREFLOP_CLOSED'));
  }
});

test('B11: a worker that says it copied the model instead of reading it in place fails the start', async () => {
  const { spec, tables } = three;
  const createWorker = fakeWorkerFactory({ answer: (m) => (m.type === 'ready' ? { ...m, sharedInputs: false } : m) });
  let error = null;
  try {
    await createPreflopWorkerSolver({
      spec, tables, model: threeModel(true), threads: 2, createWorker,
    });
  } catch (caught) { error = caught; }
  assert.equal(error?.code, 'PREFLOP_INTERNAL');
  assert.equal(error.confirmed, true);
});

test('B11: a threaded solve needs its model on shared memory; an aborted signal closes the solver', async () => {
  const { spec, tables } = three;
  await assert.rejects(createPreflopWorkerSolver({
    spec, tables, model: threeModel(false), threads: 2, createWorker: fakeWorkerFactory(),
  }), failed('PREFLOP_SPEC_INVALID'));
  const controller = new AbortController();
  const solver = await createPreflopWorkerSolver({
    spec, tables, model: threeModel(true), threads: 2, createWorker: fakeWorkerFactory(), signal: controller.signal,
  });
  await solver.step(2);
  controller.abort();
  await assert.rejects(solver.step(1), failed('PREFLOP_CLOSED'));
  assert.equal(solver.state, 'closed');
});
