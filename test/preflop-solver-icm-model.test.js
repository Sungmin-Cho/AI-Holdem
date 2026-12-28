// #498 PR-B2b (DESIGN §13.4.0; the model part of O17): what a model keeps for an ICM spec. ICM reads wins and ties
// apart and the three-seat orderings apart, so an ICM model keeps the pair win and tie rows, and (three seats) the
// twelve ordering tensors and the three pair-tie tensors, or (independent seats) the ordering rows of P2's snapshot
// outside the model object for the preparation. A chip model keeps exactly what it kept before.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  independentModel, jointModel, orderRowsOf, releaseOrderRows,
} from '../training/preflop-solver/model.js';
import { independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import { WEAK_ORDERINGS } from '../training/pushfold/allin-format.js';
import { createPreflopSolver } from '../training/preflop-solver/solver.js';
import { independentInput, syntheticBundle } from './helpers/preflop-sources.mjs';
import { icmSpec } from './helpers/preflop-icm.mjs';

const close = (x, y, tol = 1e-15) => Math.abs(x - y) <= tol;
const CHIP_JOINT_KEYS = ['kind', 'seats', 'classes', 'identity', 'sampledTriple', 'pairW', 'pairE', 'W3', 'WS', 'WQ01', 'WQ02', 'WQ12'];
const CHIP_INDEPENDENT_KEYS = ['kind', 'classes', 'identity', 'sampledTriple', 'm', 'pairE', 'S', 'Q'];

test('a chip model keeps what it kept before: no ICM arrays, the same keys', () => {
  const bundle = syntheticBundle(4, 31);
  assert.deepEqual(Object.keys(jointModel(2, { pair: bundle.pair })), CHIP_JOINT_KEYS);
  assert.deepEqual(Object.keys(jointModel(3, bundle)), CHIP_JOINT_KEYS);
  assert.deepEqual(Object.keys(independentModel(modelSnapshot(p2IndependentModel(independentInput(4, 31))))), CHIP_INDEPENDENT_KEYS);
});

test('an ICM joint model keeps the pair win and tie rows apart, and the ordering and pair-tie tensors of three seats', () => {
  const C = 4;
  const bundle = syntheticBundle(C, 31);
  const two = jointModel(2, { pair: bundle.pair }, null, { icm: true });
  const chip2 = jointModel(2, { pair: bundle.pair });
  assert.deepEqual(two.identity, chip2.identity, 'the same sources are the same model identity: the spec carries the utility');
  assert.deepEqual(two.pairE, chip2.pairE);
  for (let a = 0; a < C; a += 1) {
    for (let b = 0; b < C; b += 1) {
      const row = bundle.pair.outcomes(a, b);
      assert.equal(two.pairWin[a * C + b], row[0]);
      assert.equal(two.pairTie[a * C + b], row[1]);
    }
  }
  const three = jointModel(3, bundle, null, { icm: true, shared: true });
  assert.equal(three.orders.length, 12);
  for (const x of [...three.orders, three.WT01, three.WT02, three.WT12]) assert.ok(x.buffer instanceof SharedArrayBuffer);
  const at = (a, b, c) => (a * C + b) * C + c;
  let checked = 0;
  for (let a = 0; a < C; a += 1) {
    for (let b = 0; b < C; b += 1) {
      for (let c = 0; c < C; c += 1) {
        const cell = at(a, b, c);
        const w = three.W3[cell];
        if (w === 0) { for (const x of three.orders) assert.equal(x[cell], 0); continue; }
        const row = bundle.triple.outcomes(a, b, c);
        let rest = w;
        for (let o = 0; o < 12; o += 1) {
          assert.equal(three.orders[o][cell], w * row[o], `ordering ${o} of ${a},${b},${c}`);
          rest -= three.orders[o][cell];
        }
        assert.ok(close(rest, w * row[12], 1e-15), 'the thirteenth ordering is W less the twelve');
        const tie = (x, y) => WEAK_ORDERINGS.reduce((s, ranks, o) => s + (ranks[x] === ranks[y] ? row[o] : 0), 0);
        assert.ok(close(three.WT01[cell], w * tie(0, 1)) && close(three.WT02[cell], w * tie(0, 2)) && close(three.WT12[cell], w * tie(1, 2)));
        checked += 1;
      }
    }
  }
  assert.ok(checked > 20);
  // the chip tensors are those of the chip model
  const chip3 = jointModel(3, bundle);
  assert.deepEqual(three.WS, chip3.WS);
  assert.deepEqual(three.WQ01, chip3.WQ01);
});

test('an ICM joint model reads a source\'s orderings in its own order: rank vectors listed otherwise give the same tensors', () => {
  const C = 3;
  const bundle = syntheticBundle(C, 7);
  const order = [...WEAK_ORDERINGS.keys()].reverse();
  const reordered = {
    ...bundle.triple,
    rankVectors: order.map((o) => WEAK_ORDERINGS[o]),
    outcomes: (a, b, c) => { const row = bundle.triple.outcomes(a, b, c); return order.map((o) => row[o]); },
  };
  const plain = jointModel(3, bundle, null, { icm: true });
  const other = jointModel(3, { pair: bundle.pair, triple: reordered }, null, { icm: true });
  for (let o = 0; o < 12; o += 1) assert.deepEqual(other.orders[o], plain.orders[o]);
  const bad = { ...bundle.triple, rankVectors: WEAK_ORDERINGS.map((r, o) => (o === 3 ? WEAK_ORDERINGS[4] : r)) };
  assert.throws(() => jointModel(3, { pair: bundle.pair, triple: bad }, null, { icm: true }), { code: 'PREFLOP_SPEC_INVALID' });
});

test('an ICM three-seat model completes the win and tie of a pair the pair source deals only the other way round', () => {
  const onlyTriple = (a, b, c) => (a === 1 && b === 2 && c === 0 ? 1 : 0);
  const oneWay = syntheticBundle(3, 17, { pairWeight: (a, b) => (a === 1 && b === 0 ? 0 : 1), tripleWeight: onlyTriple });
  const model = jointModel(3, oneWay, null, { icm: true });
  const row = oneWay.pair.outcomes(0, 1);
  assert.equal(model.pairTie[1 * 3 + 0], row[1]);
  assert.ok(close(model.pairWin[1 * 3 + 0], row[2], 1e-15), 'the win of (1, 0) is the loss of (0, 1)');
});

test('an ICM independent model keeps the pair rows apart, no Q, and its ordering rows outside the model until let go', () => {
  const snapshot = modelSnapshot(p2IndependentModel(independentInput(5, 13)));
  const chip = independentModel(snapshot);
  const model = independentModel(snapshot, null, { icm: true });
  assert.equal(model.Q, null, 'ICM reads the orderings, not the pairwise shares');
  assert.deepEqual(model.S, chip.S);
  assert.deepEqual(model.identity, chip.identity);
  const C = 5;
  for (let cell = 0; cell < C * C; cell += 1) {
    assert.equal(model.pairWin[cell], snapshot.pair[cell * 3]);
    assert.equal(model.pairTie[cell], snapshot.pair[cell * 3 + 1]);
  }
  const rows = orderRowsOf(model);
  assert.equal(rows.probs, snapshot.triple.probs);
  assert.equal(rows.scale, snapshot.triple.scale);
  assert.equal(Object.keys(model).includes('orders'), false, 'the rows are not a key of the model: they never go to a worker');
  assert.equal(orderRowsOf(chip), null);
  releaseOrderRows(model);
  assert.equal(orderRowsOf(model), null);
});

test('a solve refuses a model made for another utility than its spec\'s: an ICM spec with a chip model, a chip spec with an ICM model', () => {
  const bundle = syntheticBundle(4, 31);
  const snap = modelSnapshot(p2IndependentModel(independentInput(4, 31)));
  for (const [label, stacks, prizes, modelOf] of [
    ['2 seats', [1500, 2500], [6500, 3500], (icm) => jointModel(2, { pair: bundle.pair }, null, { icm })],
    ['3 seats', [1500, 3000, 2500], [5000, 3000, 2000], (icm) => jointModel(3, bundle, null, { icm })],
    ['4 seats', [1500, 3000, 2500, 2000], [5000, 3000, 2000], (icm) => independentModel(snap, null, { icm })],
  ]) {
    const icm = icmSpec({ stacks, prizes, maxIterations: 2 });
    const chip = icmSpec({ stacks, maxIterations: 2 });
    assert.throws(() => createPreflopSolver(icm.spec, icm.tables, modelOf(false)), {
      code: 'PREFLOP_SPEC_INVALID', message: 'an ICM spec is solved with a model made for ICM',
    }, `${label}: ICM spec, chip model`);
    assert.throws(() => createPreflopSolver(chip.spec, chip.tables, modelOf(true)), {
      code: 'PREFLOP_SPEC_INVALID', message: 'a chip spec is solved with a model made for chip EV',
    }, `${label}: chip spec, ICM model`);
    // the matching pairs solve
    for (const [spec, tables, model] of [[icm.spec, icm.tables, modelOf(true)], [chip.spec, chip.tables, modelOf(false)]]) {
      const solver = createPreflopSolver(spec, tables, model);
      solver.step(2);
      assert.ok(solver.result().ev.every(Number.isFinite), label);
    }
  }
});
