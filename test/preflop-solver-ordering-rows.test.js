// The ordering rows of an ICM solve of four seats or more (#581): made once, P2's numbers to the bit, and their memory given back
// before a worker starts. What reads them too late fails; what a solve says is what it says with P2's rows, which are never given back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { WEAK_ORDERINGS } from '../training/pushfold/allin-format.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { buildIndependentModel, independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import { OrderingRows, tableRows } from '../training/preflop-solver/ordering-rows.js';
import {
  giveBackOrderRows, independentModel, jointModel, orderRowsOf,
} from '../training/preflop-solver/model.js';
import { decomposeIcm, familyEntry } from '../training/preflop-solver/icm-prep.js';
import { factorsKey, factorsWanted } from '../training/preflop-solver/factors.js';
import { createPreflopSolver, prepareSolve } from '../training/preflop-solver/solver.js';
import { encodeResult } from '../training/preflop-solver/result.js';
import { estimatePreflopBytes, modelBytes } from '../training/preflop-solver/footprint.js';
import { resolveSpec } from '../training/preflop-solver/spec.js';
import {
  createPreflopWorkerSolver, defaultCreateWorker, preflopWorkerOptions, startPreflopSolve,
} from '../tools/lab-solver-preflop.js';
import { modelOf } from '../tools/lab-solver-preflop-job.js';
import { labDescriptor } from '../training/preflop-solver/request.js';
import { independentInput, syntheticBundle } from './helpers/preflop-sources.mjs';
import { fakeWorkerFactory } from './helpers/preflop-workers.mjs';
import { icmSpec, syntheticEqr } from './helpers/preflop-icm.mjs';

const ORDERINGS = WEAK_ORDERINGS.length;
const same = (x, y) => x.length === y.length && Buffer.compare(Buffer.from(x.buffer, x.byteOffset, x.byteLength), Buffer.from(y.buffer, y.byteOffset, y.byteLength)) === 0;

test('a row is P2\'s to the bit, whatever the table gives for it; an entry P2 refuses is refused', () => {
  const row = (...entries) => Array.from({ length: ORDERINGS }, (_, o) => entries[o] ?? 0);
  const rows = [
    { possible: true, prob: row(0.3, 0.1, 0.05, 0.2, 0.15, 0.1, 0.02, 0.03, 0.01, 0.01, 0.01, 0.01, 0.01) },
    { possible: false, prob: row() }, // cannot be dealt: a chop
    { possible: false, prob: row(0.5, 0.5) }, // whatever it says beside that
    { possible: true, prob: row() }, // adds up to nothing: a chop
    { possible: true, prob: row(-1, -2) }, // nothing above 0: a chop
    { possible: true, prob: row(NaN) },
    { possible: true, prob: row(1, -Number.MIN_VALUE) }, // a 0 once it is a float
    { possible: true, prob: row(1 / 3, 1 / 7, 1e-46, 1e-38, 1 / 11) }, // below a float's smallest, and below its normal ones
    { possible: true, prob: row(5e-324, 5e-324) },
    { possible: true, prob: row(1e300, 3e299, 7e298) },
    ...Array.from({ length: 17 }, (_, k) => ({ possible: true, prob: row(...Array.from({ length: ORDERINGS }, (_x, o) => ((k + 3) * (o + 1) * 7919) % 101)) })),
  ];
  assert.equal(rows.length, 27);
  const C = 3;
  const lookup = (a, b, c) => rows[(a * C + b) * C + c];
  // P2's own way to its model (pf-model.js buildIndependentModel): the row over its largest entry, as floats, and then its model of them
  const p2 = (of) => {
    const raw = new Float32Array(C ** 3 * ORDERINGS);
    for (let cell = 0; cell < C ** 3; cell += 1) {
      const { possible, prob } = of(Math.floor(cell / 9), Math.floor(cell / 3) % 3, cell % 3);
      const top = prob.reduce((x, y) => (y > x ? y : x), 0);
      if (possible && top > 0) prob.forEach((x, o) => { raw[cell * ORDERINGS + o] = x / top; });
    }
    return modelSnapshot(p2IndependentModel({ classes: C, weight: [1, 1, 1], pair: new Float64Array(27).fill(1 / 3), triple: raw })).triple;
  };
  const want = p2(lookup);
  const got = tableRows({ lookup }, C);
  assert.ok(got instanceof OrderingRows && got.probs instanceof Float32Array && got.scale instanceof Float64Array);
  assert.deepEqual([same(got.probs, want.probs), same(got.scale, want.scale)], [true, true]);
  assert.ok(Object.is(got.probs[6 * ORDERINGS + 1], -0), 'the row that holds a negative 0');
  for (const bad of [row(1, -0.5), row(1, NaN), row(Infinity), row(1, -Infinity)]) {
    const one = (a, b, c) => (a + b + c === 0 ? { possible: true, prob: bad } : rows[0]);
    assert.throws(() => p2(one), String(bad));
    assert.throws(() => tableRows({ lookup: one }, C), (error) => error.code === 'PREFLOP_SPEC_INVALID', String(bad));
  }
});

test('the lab\'s model in prize money holds such rows, the same as P2\'s over all 169 classes, and the same model; one in chips none', () => {
  const pin = (name) => fs.readFileSync(new URL(`../training/data/${name}`, import.meta.url), 'utf8').split(/\s+/)[0];
  const pins = { pair: pin('allin2-v1.sha256'), triple: pin('allin3-v1.sha256') };
  const pairTable = openAllin2(fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url)), pins.pair);
  // a three-seat table of a strength for each class: the seats come in an order drawn by strength, now and then with a tie
  const strength = Float64Array.from({ length: 169 }, (_, c) => 1 + ((c * 37) % 169) / 20);
  const strict = WEAK_ORDERINGS.map((ranks) => (new Set(ranks).size === 3 ? [0, 1, 2].map((rank) => ranks.indexOf(rank)) : null));
  const prob = new Array(ORDERINGS).fill(0);
  const drawn = [0, 0, 0];
  let asked = 0;
  const tripleTable = {
    samples: 1000,
    lookup(a, b, c) {
      asked += 1;
      if (a === b && b === c && a % 7 === 0) return { possible: false, prob };
      drawn[0] = strength[a]; drawn[1] = strength[b]; drawn[2] = strength[c];
      const all = drawn[0] + drawn[1] + drawn[2];
      for (let o = 0; o < ORDERINGS; o += 1) {
        const seats = strict[o];
        prob[o] = seats === null ? 0.01 : 0.93 * (drawn[seats[0]] / all) * (drawn[seats[1]] / (drawn[seats[1]] + drawn[seats[2]]));
      }
      return { possible: true, prob };
    },
  };
  const snapshot = modelSnapshot(buildIndependentModel({ pairTable, tripleTable }), true);
  asked = 0;
  const model = modelOf(4, { pairTable, tripleTable, pins }, true, true);
  assert.equal(asked, 169 ** 3, 'each cell of the table is read once: the rows are not made a second time');
  const rows = orderRowsOf(model);
  assert.ok(rows instanceof OrderingRows);
  assert.ok(model.S.buffer instanceof SharedArrayBuffer, 'the workers read it in place');
  assert.deepEqual([same(rows.probs, snapshot.triple.probs), same(rows.scale, snapshot.triple.scale)], [true, true]);
  const before = independentModel(snapshot, pins, { icm: true });
  assert.deepEqual(Object.keys(model), Object.keys(before));
  assert.deepEqual(model.identity, before.identity);
  for (const key of ['m', 'pairE', 'S', 'pairWin', 'pairTie']) assert.ok(same(model[key], before[key]), key);
  // what the estimate says of it (footprint.js modelBytes)
  const bytes = (arrays) => arrays.reduce((sum, x) => sum + (ArrayBuffer.isView(x) ? x.byteLength : 0), 0);
  const said = modelBytes(labDescriptor(4, { pair: 1000, triple: 2000 }, { icm: true }), { givenBack: true, given: 500 });
  assert.deepEqual([said.kept, said.shared, said.rows], [bytes(Object.values(model)), model.S.byteLength, bytes([rows.probs, rows.scale])]);
  // the files as they came, their arrays and the readers' copies; the given bytes as they came and their array; P2's model of the pair table and its snapshot
  assert.equal(said.peak - said.kept - said.rows, 3 * 3000 + 2 * 500 + 2 * (3 * 8 * 169 ** 2 + 2 * 8 * 169));
  giveBackOrderRows(model);
  const chips = modelOf(4, { pairTable, tripleTable, pins }, false, false);
  assert.equal(orderRowsOf(chips), null);
  assert.ok(same(chips.S, before.S) && chips.Q.length === 169 ** 3);
});

test('rows given back hold no memory, and a read that comes too late fails wherever it is made', (t) => {
  const C = 120;
  const rows = new OrderingRows(C);
  rows.probs.fill(0.5);
  rows.scale.fill(2);
  const { probs, scale } = rows;
  const full = process.memoryUsage().rss;
  rows.giveBack();
  t.diagnostic(`resident set: ${Math.round(full / 2 ** 20)} MiB with ${Math.round((C ** 3 * (ORDERINGS * 4 + 8)) / 2 ** 20)} MiB of rows, ${Math.round(process.memoryUsage().rss / 2 ** 20)} MiB once they were given back (Node ${process.versions.node}, ${process.platform})`);
  assert.deepEqual([probs.buffer.byteLength, scale.buffer.byteLength, probs.length, scale.length], [0, 0, 0, 0]);
  assert.throws(() => rows.probs[0], TypeError);
  assert.throws(() => rows.scale[0], TypeError);
  assert.throws(() => familyEntry(rows, C, 'A1', 0, 1, 2), TypeError);
  rows.giveBack(); // once more is nothing more
});

// A small game of four independent seats with three-seat all-ins and flops: P2's rows, and the same numbers in rows that can be given back.
const C = 4;
const snapshot = modelSnapshot(p2IndependentModel(independentInput(C, 41)));
const GAME = icmSpec({ stacks: [1500, 1700, 1500, 1500], prizes: [5000, 3000, 2000], eqr: syntheticEqr(C, 4, { clip: true }), maxIterations: 30 });
const p2Model = (shared = false) => independentModel(snapshot, null, { shared, icm: true });
function rowsModel(shared = false) {
  const triple = new OrderingRows(C);
  triple.probs.set(snapshot.triple.probs);
  triple.scale.set(snapshot.triple.scale);
  return independentModel({ ...snapshot, triple }, null, { shared, icm: true });
}
const bytesOf = (exact, model) => {
  const solver = createPreflopSolver(GAME.spec, GAME.tables, model, { exact });
  solver.step(30);
  return encodeResult(solver.result());
};

test('a model whose rows were given back has none: what held them fails to read, and no solve is prepared with it; P2\'s rows are left alone', () => {
  const model = rowsModel();
  const held = orderRowsOf(model);
  assert.ok(decomposeIcm(model, held, { rank: C, S: true, orders: true }).icm !== null);
  giveBackOrderRows(model);
  assert.equal(orderRowsOf(model), null);
  assert.throws(() => decomposeIcm(model, held, { rank: C, S: true, orders: true }), TypeError);
  assert.throws(() => prepareSolve(GAME.spec, GAME.tables, model), (error) => error.code === 'PREFLOP_SPEC_INVALID' && /no ordering rows/.test(error.message));
  giveBackOrderRows(model);
  const p2 = p2Model();
  giveBackOrderRows(p2);
  assert.equal(orderRowsOf(p2).probs, snapshot.triple.probs);
  assert.ok(Object.isFrozen(orderRowsOf(p2)));
  assert.equal(snapshot.triple.probs.length, C ** 3 * ORDERINGS);
});

test('the rows are gone when the first worker starts, and the solve gives the bytes it gives with P2\'s, its factors decomposed or given; an exact solve reads them to its end', async () => {
  const want = (() => { const { families, rank } = prepareSolve(GAME.spec, GAME.tables, p2Model()); return factorsWanted({ kind: 'independent', icm: true, families, rank, classes: C }); })();
  const key = factorsKey(want, p2Model().identity);
  const asked = createPreflopSolver(GAME.spec, GAME.tables, p2Model(), { factors: { key, bytes: null } });
  const kept = asked.factors().bytes;
  for (const exact of [false, true]) {
    const expected = bytesOf(exact, p2Model());
    for (const threads of [0, 1, 3]) {
      for (const factors of exact ? [null] : [null, { key, bytes: null }, { key, bytes: kept }]) {
        const name = `exact ${exact}, ${threads} workers, factors ${factors === null ? 'not asked for' : factors.bytes === null ? 'asked for' : 'given'}`;
        const model = rowsModel(threads > 0);
        const held = orderRowsOf(model);
        const buffers = [held.probs.buffer, held.scale.buffer];
        const full = buffers.map((buffer) => buffer.byteLength);
        const left = []; // as each worker starts
        const fake = fakeWorkerFactory();
        const solver = await createPreflopWorkerSolver({ ...GAME, model, threads, exact, factors, createWorker: (...rest) => { left.push(buffers.map((buffer) => buffer.byteLength)); return fake(...rest); } });
        try {
          assert.equal(left.length, threads, name);
          assert.deepEqual(left, left.map(() => (exact ? full : [0, 0])), name);
          if (exact) assert.ok(held.probs.length === C ** 3 * ORDERINGS && orderRowsOf(model) === held, name);
          else assert.deepEqual([held.probs, held.scale, orderRowsOf(model)], [null, null, null], name);
          await solver.step(30);
          assert.equal(Buffer.compare(encodeResult(await solver.result()), expected), 0, name);
          if (exact) assert.equal(held.probs.length, C ** 3 * ORDERINGS, `${name}: to its end`);
        } finally { await solver.close(); }
      }
    }
  }
});

test('startPreflopSolve forgets the rows of an exact solve and takes nothing from under it', async () => {
  const expected = bytesOf(true, p2Model());
  for (const threads of [0, 2]) {
    let held;
    const solver = await startPreflopSolve({
      ...GAME, descriptor: labDescriptor(4, { pair: 0, triple: 0 }, { icm: true }), maxBytes: 2 ** 40, threads, exact: true, createWorker: fakeWorkerFactory(),
      loadModel: () => { const model = rowsModel(threads > 0); held = { model, rows: orderRowsOf(model) }; return model; },
    });
    try {
      assert.deepEqual([orderRowsOf(held.model), held.rows.probs.length], [null, C ** 3 * ORDERINGS]);
      await solver.step(30);
      assert.equal(Buffer.compare(encodeResult(await solver.result()), expected), 0, `${threads} workers`);
    } finally { await solver.close(); }
  }
});

test('an exact solve keeps the rows of its model when no all-in of its tree reads them', async () => {
  const two = icmSpec({
    stacks: [1500, 1700, 1500, 1500], prizes: [5000, 3000, 2000], maxIterations: 30, shape: 'pushfold', cap: 2,
  });
  const model = rowsModel(true);
  const held = orderRowsOf(model);
  for (const threads of [0, 2]) {
    const solver = await createPreflopWorkerSolver({ ...two, model, threads, exact: true, createWorker: fakeWorkerFactory() });
    await solver.close();
    assert.ok(orderRowsOf(model) === held && held.probs.length === C ** 3 * ORDERINGS, `${threads} workers`);
  }
});

// total, prepare, decompose, run, result and what stays resident: of main before #581 (e2dd14ff) for the first three, by threads
const EXACT = {
  0: [715234724, 667468584, 435068792, 441014028, 443784832, 271449892],
  2: [1059229432, 667468584, 724677332, 785008736, 787779540, 271449892],
};
const PAIR_ONLY = [142887724, 88251504, 67817610, 122209672, 122431900, 20455824];
const GIVEN_BACK = [557068872, 522758068, 430329496, 211826815, 214597619, 126739376]; // before: 775656051 in all

test('the estimate of an exact solve, and of a model without the three-seat table, is what it was when no rows were given back', () => {
  const descriptor = labDescriptor(4, { pair: 114952, triple: 19651352 }, { icm: true });
  const game = icmSpec({ stacks: [1500, 1700, 1500, 1500], prizes: [5000, 3000, 2000] });
  const two = icmSpec({
    stacks: [1500, 1700, 1500, 1500], prizes: [5000, 3000, 2000], shape: 'pushfold', cap: 2,
  });
  const said = (input, of, options) => { const { total, phases, resident } = estimatePreflopBytes(input.spec, input.tables, of, options); return [total, ...Object.values(phases), resident]; };
  assert.deepEqual(said(game, descriptor, { threads: 0, exact: true }), EXACT[0]);
  assert.deepEqual(said(game, descriptor, { threads: 2, exact: true }), EXACT[2]);
  assert.deepEqual(said(two, { ...descriptor, triple: false }, { threads: 2 }), PAIR_ONLY);
  // and the lab's solve of the game counts the rows while it is prepared alone
  assert.deepEqual(said(game, descriptor, { threads: 2 }), GIVEN_BACK);
});

test('a worker of a prize-money solve of four seats or more has 8 MB of young heap, one of any other solve what V8 gives it', async () => {
  const chips = resolveSpec({
    schema: 1, seats: 4, stacks: [1500, 1700, 1500, 1500], ante: 100, eqr: 'none', maxIterations: 30, gainTarget: 1e-12,
  });
  const three = icmSpec({ stacks: [1500, 1700, 1500], prizes: [5000, 3000, 2000], eqr: syntheticEqr(4, 4, { clip: true }), maxIterations: 30 });
  for (const [name, game, model, youngMb] of [
    ['four seats, prizes', GAME, rowsModel(true), 8],
    ['four seats, chips', chips, independentModel(snapshot, null, { shared: true }), null],
    ['three seats, prizes', three, jointModel(3, syntheticBundle(4, 33), null, { shared: true, icm: true }), null],
  ]) {
    const asked = [];
    const fake = fakeWorkerFactory();
    const solver = await createPreflopWorkerSolver({ ...game, model, threads: 2, createWorker: (options) => { asked.push(options); return fake(); } });
    await solver.close();
    assert.deepEqual(asked, [{ youngMb }, { youngMb }], name);
  }
  const asked = [];
  const fake = fakeWorkerFactory();
  const exact = await createPreflopWorkerSolver({ ...GAME, model: rowsModel(true), threads: 1, exact: true, createWorker: (options) => { asked.push(options); return fake(); } });
  await exact.close();
  assert.deepEqual(asked, [{ youngMb: null }], 'an exact solve');
  for (const options of [undefined, { youngMb: null }]) assert.deepEqual(preflopWorkerOptions(options).resourceLimits, { maxOldGenerationSizeMb: 512 });
  // and the threads run with them, as each says once it is online: until it starts, a limit that was not given reads as -1, then as V8's own
  for (const options of [undefined, { youngMb: null }, { youngMb: 8 }]) {
    const worker = defaultCreateWorker(options);
    try {
      await once(worker, 'online');
      const { maxOldGenerationSizeMb: old, maxYoungGenerationSizeMb: young } = worker.resourceLimits;
      assert.deepEqual([old, young === 8], [512, options?.youngMb === 8], `${JSON.stringify(options)}: ${old}, ${young}`);
    } finally { await worker.terminate(); }
  }
});
