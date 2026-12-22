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
import { estimatePreflopBytes, modelBytes } from '../training/preflop-solver/footprint.js';
import { independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import {
  createPreflopWorkerSolver, descriptorOf, ownerRanges, startPreflopSolve,
} from '../tools/lab-solver-preflop.js';
import { BASE_BYTES } from '../training/preflop-solver/footprint.js';
import { independentInput, syntheticBundle } from './helpers/preflop-sources.mjs';
import { fakeWorkerFactory } from './helpers/preflop-workers.mjs';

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
  for (const threads of [1, 2, 5]) {
    const asked = [];
    const createWorker = fakeWorkerFactory({ onRequest: (m, index) => { if (m.type === 'decompose') asked.push([index, m.owners]); } });
    const solver = await createPreflopWorkerSolver({
      spec, tables, model: sixModel(true), threads, createWorker,
    });
    const classes = sixModel(false).classes;
    assert.deepEqual(asked.sort((a, b) => a[0] - b[0]).map((x) => x[1]), ownerRanges(classes, threads), `${threads} workers`);
    // every worker holds one owner's temporaries and its full-length factors; the coordinator, every range and the join
    const { phases, arrays } = solver.estimate;
    const local = estimatePreflopBytes(spec, tables, descriptorOf(sixModel(false)), { threads: 0 });
    const decomposing = local.phases.decompose - BASE_BYTES.process - arrays.model - arrays.factors;
    assert.ok(decomposing > 0);
    assert.equal(phases.decompose, BASE_BYTES.process + arrays.model + threads * (BASE_BYTES.worker + decomposing) + (threads + 1) * arrays.factors);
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

test('B11: factors from one worker that are not its range break the start: NaN, other owners, short, long, missing, another rank, a plain array, a worker error', async () => {
  const { spec, tables } = six;
  const cases = [
    ['NaN', (m) => { m.factors.U[m.factors.U.length - 1] = Number.NaN; return m; }, 'PREFLOP_WORKER_FAILED'],
    ['infinite', (m) => { m.factors.sig[0] = Infinity; return m; }, 'PREFLOP_WORKER_FAILED'],
    ['other owners', (m) => { m.factors.owners = [m.factors.owners[0], m.factors.owners[1] + 1]; return m; }, 'PREFLOP_WORKER_FAILED'],
    ['short', (m) => { m.factors.lam = m.factors.lam.slice(1); return m; }, 'PREFLOP_WORKER_FAILED'],
    ['long', (m) => { m.factors.lam = Float64Array.from([...m.factors.lam, 0]); return m; }, 'PREFLOP_WORKER_FAILED'],
    ['missing', (m) => { m.factors.P = null; return m; }, 'PREFLOP_WORKER_FAILED'],
    ['another rank', (m) => { m.factors.r += 1; return m; }, 'PREFLOP_WORKER_FAILED'],
    ['a plain array', (m) => { m.factors.Qr = Array.from(m.factors.Qr); return m; }, 'PREFLOP_WORKER_FAILED'],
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
  for (const [name, change, code] of cases) {
    const createWorker = fakeWorkerFactory({ answer: (m, index) => (m.type === 'factors' && index === 1 ? change(m) : m) });
    let error = null;
    try {
      await createPreflopWorkerSolver({
        spec, tables, model: sixModel(true), threads: 2, createWorker,
      });
    } catch (caught) { error = caught; }
    assert.equal(error?.code, code, name);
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
  const { confirmed } = await solver.close();
  assert.equal(confirmed, true);
  assert.ok(before >= 0);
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
    const before = solver.progress().iterations;
    assert.equal(before, 4, name);
    const expectCode = name === 'a worker error' ? 'PREFLOP_INTERNAL' : 'PREFLOP_WORKER_FAILED';
    await assertBroken(solver, expectCode, before);
  }
});

test('B11: a result page out of range or zero for a unit with decisions breaks the solver; the iteration is not counted', async () => {
  for (const [name, change] of [
    ['negative strategy sum', (m) => { const p = m.reply.units.find((x) => x.strategySum.length > 0); p.strategySum[0] = -1; return m; }],
    ['own reach above one', (m) => { const p = m.reply.units.find((x) => x.ownReach.length > 0); p.ownReach[0] = 1.5; return m; }],
    ['zero page', (m) => { const p = m.reply.units.find((x) => x.strategySum.length > 0); p.strategySum.fill(0); return m; }],
  ]) {
    const { solver } = await brokenBy('result', 50, change);
    await assertBroken(solver, 'PREFLOP_WORKER_FAILED', 49);
    assert.ok(name);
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

test('B11: a start that fails (the second worker cannot start, the first is not seen to end) carries confirmed and close()', async () => {
  const { spec, tables } = three;
  let release = null;
  const made = fakeWorkerFactory({
    terminate: (index, finish) => new Promise((resolve) => { release = () => { finish(); resolve(1); }; }),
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
  release();
  assert.deepEqual(await error.close(), { confirmed: true });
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
