// #413 PR-B2c: the independent-seats solver (training/pushfold/pf-model.js, pf-indep.js) against an independent oracle:
// every class tuple and every ledger leaf enumerated, the showdown tables read as plain numbers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import * as modelModule from '../training/pushfold/pf-model.js';
import { buildIndependentModel, independentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import { analyzeIndependentProfile, createIndependentSolver } from '../training/pushfold/pf-indep.js';
import { createSolver } from '../training/pushfold/pf-solver.js';
import { PushFoldError } from '../training/pushfold/pf-game.js';
import { WEAK_ORDERINGS } from '../training/pushfold/allin-format.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { cappedLeaves, indepOracle } from './helpers/pushfold-indep-oracle.mjs';
import { prng } from './helpers/pushfold-fixtures.mjs';

const codeOf = (e) => e instanceof PushFoldError && e.code;

/** Raw numbers of a lopsided model of `classes` classes: random weights, rows with zeros and one impossible tuple. */
function rawModel(classes, seed, { triple = true } = {}) {
  const rand = prng(seed);
  const weight = Array.from({ length: classes }, () => 1 + Math.floor(rand() * 5));
  const pair = [];
  for (let a = 0; a < classes; a += 1) {
    for (let b = 0; b < classes; b += 1) {
      const w = Math.floor(rand() * 4); const t = Math.floor(rand() * 3); const l = Math.floor(rand() * 4);
      pair.push(...(w + t + l === 0 ? [0, 0, 0] : [w, t, l])); // an all-zero row is a chop
    }
  }
  let tri = null;
  if (triple) {
    tri = [];
    for (let a = 0; a < classes; a += 1) {
      for (let b = 0; b < classes; b += 1) {
        for (let c = 0; c < classes; c += 1) {
          if (a === 0 && b === 0 && c === 0) { tri.push(...new Array(13).fill(0)); continue; }
          const row = Array.from({ length: 13 }, () => (rand() < 0.5 ? 0 : 1 + Math.floor(rand() * 5000) / 7));
          if (row.every((x) => x === 0)) row[Math.floor(rand() * 13)] = 3;
          tri.push(...row);
        }
      }
    }
  }
  return {
    classes, weight, pair, triple: tri, stdErrBound: 0.001,
  };
}

const randomActs = (keys, classes, seed) => {
  const rand = prng(seed);
  return Object.fromEntries(keys.map((key) => [key, Array.from({ length: classes }, () => {
    const r = rand();
    return r < 0.15 ? 0 : r < 0.3 ? 1 : r < 0.4 ? 0.005 : rand();
  })]));
};

const near = (a, b, eps, what) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b)), `${what}: ${a} vs ${b}`);

const SPECS = [
  { players: 4, sb: 50, bb: 100, stacks: [1500, 1500, 1500, 1500], maxIn: 2 },
  { players: 4, sb: 50, bb: 100, stacks: [1500, 1500, 1500, 1500], maxIn: 3 },
  { players: 4, sb: 50, bb: 100, ante: 100, stacks: [800, 1000, 1200, 1500], maxIn: 3, utility: { kind: 'icm', prizes: [50, 30, 20] } },
  { players: 4, sb: 50, bb: 100, stacks: [500, 1000, 1500, 2000], maxIn: 2 },
  { players: 5, sb: 50, bb: 100, stacks: [1200, 90, 800, 2500, 600], maxIn: 3 },
  { players: 5, sb: 50, bb: 100, ante: 50, stacks: [1500, 1100, 1700, 900, 1500], maxIn: 3, utility: { kind: 'icm', prizes: [40, 30, 20, 10] } },
  { players: 6, sb: 50, bb: 100, stacks: [1500, 1500, 1500, 1500, 1500, 1500], maxIn: 2 },
  { players: 6, sb: 50, bb: 100, stacks: [1500, 1500, 1500, 1500, 1500, 1500], maxIn: 3, utility: { kind: 'icm', prizes: [40, 30, 20, 10] } },
  {
    players: 5, sb: 50, bb: 100, stacks: [1500, 1500, 1500, 1500, 1500], maxIn: 3, open: { seat: 1, chips: 250, openPct: 20 },
  },
  {
    players: 5, sb: 50, bb: 100, stacks: [1500, 800, 2000, 1500, 1500], maxIn: 2, utility: { kind: 'icm', prizes: [50, 30, 20] }, open: { seat: 0, chips: 220, openPct: 30 },
  },
  // nine seats, both caps, with and without an open, in chips (the exact rational ICM of the oracle is too slow for nine seats)
  { players: 9, sb: 50, bb: 100, stacks: new Array(9).fill(1500), maxIn: 2 },
  { players: 9, sb: 50, bb: 100, ante: 100, stacks: [500, 900, 1500, 700, 1200, 1500, 800, 1100, 600], maxIn: 3 },
  {
    players: 9, sb: 50, bb: 100, stacks: [900, 1200, 600, 1500, 800, 1000, 700, 1500, 1100], maxIn: 3, open: { seat: 4, chips: 250, openPct: 25 },
  },
  {
    players: 9, sb: 50, bb: 100, stacks: new Array(9).fill(1000), maxIn: 2, open: { seat: 2, chips: 200, openPct: 15 },
  },
];

test('counterfactual values, gains and reach match the enumeration oracle on lopsided models', () => {
  for (const [i, spec] of SPECS.entries()) {
    const classes = spec.players >= 6 ? 2 : 3;
    const raw = rawModel(classes, 100 + i);
    const model = independentModel(raw);
    const opening = spec.open === undefined ? undefined : Array.from({ length: classes }, (_, c) => [1, i % 2 === 0 ? 0.5 : 0, 0.25][c]); // odd specs: a class it never opens with
    const { keys } = cappedLeaves(spec).decisions.size > 0 ? { keys: [...cappedLeaves(spec).decisions].sort() } : { keys: [] };
    const acts = randomActs(keys, classes, 7 + i);
    const mine = analyzeIndependentProfile(spec, model, acts, opening === undefined ? undefined : { opening });
    const want = indepOracle(spec, raw, acts, opening);
    assert.deepEqual(Object.keys(mine.values).sort(), want.keys, `nodes of spec ${i}`);
    for (const key of want.keys) {
      for (let k = 0; k < classes * 2; k += 1) near(mine.values[key][k], want.values[key][k], 1e-11, `spec ${i} node ${key} slot ${k}`);
    }
    mine.gains.forEach((g, seat) => near(g, want.gains[seat], 1e-10, `spec ${i} seat ${seat} gain`));
    for (const key of want.keys) {
      const seat = Number(key.slice(0, key.indexOf(':')));
      for (let c = 0; c < classes; c += 1) near(mine.reach[key][c], want.marginals[seat][c] > 0 ? want.reach[key] : 0, 1e-12, `spec ${i} node ${key} class ${c} reach`);
    }
  }
});

test('a lone profitable deviation is found: the small blind that should call', () => {
  // [500,1000,1500,2000], blinds 50/100, cap 2. Seat 0 shoves, seat 1 folds, the small blind folds half the time and the
  // big blind calls only when the small blind folds. One class; the small blind wins a heads-up call 19/44 of the time:
  // calling is worth 1100 x 19/44 - 500 = -25 chips, folding -50, so the gain is (-25 - (-37.5)) / 100 = 0.125 BB.
  const spec = {
    players: 4, sb: 50, bb: 100, stacks: [500, 1000, 1500, 2000], maxIn: 2,
  };
  const model = independentModel({
    classes: 1, weight: [1], pair: [25, 0, 19], triple: null,
  });
  const acts = {
    '0:': [1], '1:1': [0], '1:0': [0], '2:10': [0.5], '2:00': [0], '2:01': [0], '3:100': [1], '3:101': [0], '3:010': [0], '3:001': [0],
  };
  const r = analyzeIndependentProfile(spec, model, acts);
  near(r.values['2:10'][0], -50, 1e-12, 'the small blind folds');
  near(r.values['2:10'][1], -25, 1e-12, 'the small blind calls');
  near(r.gains[2], 0.125, 1e-12, 'its gain');
  assert.deepEqual(Array.from(r.reach['2:10']), [1]);
});

test('rows and marginals are probabilities after normalisation: a Float32 row that does not add up to one is rescaled', () => {
  const classes = 2;
  const triple = [];
  for (let cell = 0; cell < classes ** 3; cell += 1) {
    const row = new Array(13).fill(0);
    row[0] = 0.3386; row[1] = 0.3386; row[2] = 0.3228; // Float32 of these adds up to 1.0000000298
    triple.push(...row);
  }
  const model = independentModel({
    classes, weight: [3, 1], pair: [1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1], triple,
  });
  const inside = model.inspect();
  for (let cell = 0; cell < classes ** 3; cell += 1) {
    let sum = 0;
    for (let o = 0; o < 13; o += 1) sum += inside.triple.probs[cell * 13 + o];
    near(sum * inside.triple.scale[cell], 1, 1e-15, `row ${cell}`);
  }
  assert.ok(Math.abs(inside.weight[0] + inside.weight[1] - 1) < 1e-15);
  assert.ok(Object.isFrozen(model));
  const raw = { classes, weight: [3, 1], pair: [1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1], triple };
  const spec = {
    players: 4, sb: 50, bb: 100, stacks: [2500, 2500, 2500, 2500], maxIn: 3,
  };
  const acts = randomActs([...cappedLeaves(spec).decisions].sort(), classes, 3);
  const mine = analyzeIndependentProfile(spec, model, acts);
  const want = indepOracle(spec, raw, acts);
  mine.gains.forEach((g, seat) => near(g, want.gains[seat], 1e-10, `seat ${seat}`));
});

test('a model is checked: lengths, entries, classes; an unusable cap or spec is refused', () => {
  const ok = { classes: 2, weight: [1, 1], pair: new Array(12).fill(1) };
  assert.doesNotThrow(() => independentModel(ok));
  for (const bad of [
    { ...ok, classes: 0 }, { ...ok, classes: 256 }, { ...ok, weight: [1] }, { ...ok, weight: [1, -1] }, { ...ok, weight: [0, 0] },
    { ...ok, weight: [1, NaN] }, { ...ok, pair: new Array(11).fill(1) }, { ...ok, pair: new Array(12).fill(Infinity) },
    { ...ok, triple: new Array(5).fill(1) }, { ...ok, stdErrBound: -1 }, { ...ok, weight: [1, 1, , ] },
  ]) assert.throws(() => independentModel(bad), (e) => codeOf(e) === 'PF_SPEC_INVALID', JSON.stringify(bad));
  const model = independentModel(ok);
  const spec = { players: 4, sb: 50, bb: 100, stacks: [1500, 1500, 1500, 1500] };
  // no cap given: the model has showdowns of at most two seats, the game could have four
  assert.throws(() => createIndependentSolver(spec, model), (e) => codeOf(e) === 'PF_UNSUPPORTED');
  assert.throws(() => createIndependentSolver({ ...spec, maxIn: 3 }, model), (e) => codeOf(e) === 'PF_UNSUPPORTED');
  assert.doesNotThrow(() => createIndependentSolver({ ...spec, maxIn: 2 }, model));
  assert.throws(() => createIndependentSolver({ ...spec, maxIn: 2 }, null), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  assert.throws(() => createIndependentSolver({ ...spec, maxIn: 2 }, {}), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  // an opening range belongs to a spec with an open and the other way round
  assert.throws(() => createIndependentSolver({ ...spec, maxIn: 2 }, model, { opening: [1, 1] }), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  const opened = { ...spec, maxIn: 2, open: { seat: 0, chips: 250, openPct: 20 } };
  assert.throws(() => createIndependentSolver(opened, model), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  assert.throws(() => createIndependentSolver(opened, model, { opening: [1] }), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  assert.throws(() => createIndependentSolver(opened, model, { opening: [1, 2] }), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  assert.throws(() => createIndependentSolver(opened, model, { opening: [0, 0] }), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  assert.doesNotThrow(() => createIndependentSolver(opened, model, { opening: [1, 0] }));
  // the table solver does not take a cap
  assert.throws(() => createSolver({ players: 3, sb: 50, bb: 100, stacks: [1500, 1500, 1500], maxIn: 2 }, {}), (e) => codeOf(e) === 'PF_UNSUPPORTED');
});

test('extreme scales of a model\'s numbers change nothing: only the shapes count; a model cannot be reached into', () => {
  const spec = {
    players: 4, sb: 50, bb: 100, stacks: [1500, 1500, 1500, 1500], maxIn: 3, maxIterations: 60,
  };
  const base = rawModel(2, 31);
  const solveWith = (raw) => { const sv = createIndependentSolver(spec, independentModel(raw)); sv.step(60); return sv.result(); };
  const reference = solveWith(base);
  // weights and rows blown up to the edge of Float64, and shrunk to the bottom of it
  const huge = { ...base, weight: base.weight.map((x) => x * 2 ** 1000), pair: base.pair.map((x) => x * 2 ** 1000), triple: base.triple.map((x) => x * 2 ** 1000) };
  const tiny = { ...base, weight: base.weight.map((x) => x * 2 ** -1000), pair: base.pair.map((x) => x * 2 ** -1000), triple: base.triple.map((x) => x * 2 ** -1000) };
  for (const raw of [huge, tiny]) {
    const out = solveWith(raw);
    assert.deepEqual(out.gains, reference.gains);
    assert.deepEqual(out.nodes.map((nd) => Array.from(nd.act)), reference.nodes.map((nd) => Array.from(nd.act)));
  }
  // the largest finite weights are a shape too
  const flat = { classes: 2, weight: [Number.MAX_VALUE, Number.MAX_VALUE], pair: new Array(12).fill(0).map((x, i) => (i % 3 === 0 ? 1 : 0)) };
  const small = { ...flat, weight: [1, 1] };
  const cap2 = { ...spec, maxIn: 2, maxIterations: 1 };
  const a = createIndependentSolver(cap2, independentModel(flat)); a.step(1);
  const b = createIndependentSolver(cap2, independentModel(small)); b.step(1);
  assert.deepEqual(a.result().gains, b.result().gains);
  assert.ok(b.result().gains.some((g) => g > 0.1), 'the uniform first profile has a large gain, whatever the scale');
  // a lone entry that Float32 could not hold keeps its row: it is the whole shape
  const lone = (x) => { const t = new Array(8 * 13).fill(0); t[4] = x; return { classes: 2, weight: [1, 1], pair: new Array(12).fill(1), triple: [...t] }; };
  for (const x of [1e40, 1e-50, 1]) {
    const inside = independentModel(lone(x)).inspect();
    assert.equal(inside.triple.probs[4], 1, `a lone entry of ${x} is the row's weight 1`);
    assert.equal(inside.triple.scale[0], 1);
  }
  // an input that is not a number, or a row of nothing but zeros (a chop), is handled by the rules of the design
  assert.throws(() => independentModel({ ...flat, pair: new Array(12).fill(0).map((x, i) => (i === 3 ? -1 : 1)) }), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  // nobody can reach the numbers a model holds: neither by its fields nor through what it hands out
  const model = independentModel({ ...base, stdErrBound: 0.001 });
  assert.deepEqual(Object.keys(model).sort(), ['classes', 'inspect', 'maxIn', 'stdErrBound', 'tables']);
  const one = createIndependentSolver(spec, model); one.step(60);
  const copy = model.inspect();
  copy.pair.fill(0); copy.weight.fill(0); copy.triple.probs.fill(0); copy.triple.scale.fill(0);
  const two = createIndependentSolver(spec, model); two.step(60);
  assert.deepEqual(two.result().gains, one.result().gains);
  assert.deepEqual(one.result().gains, reference.gains);
  // nor through any export of the module, in the middle of a solve: what leaves the module is a copy
  const midway = createIndependentSolver(spec, model);
  midway.step(1);
  const stolen = modelSnapshot(model);
  stolen.pair.fill(0); stolen.weight.fill(0); stolen.given.fill(0); stolen.triple.probs.fill(0); stolen.triple.scale.fill(0);
  midway.step(59);
  assert.deepEqual(midway.result().gains, reference.gains);
  assert.deepEqual(Object.keys(modelModule).sort(), ['buildIndependentModel', 'independentModel', 'modelSnapshot']);
  // the weights as given, too, are out of reach: an opening range conditions on them when a solver is made
  const openSpec = { ...spec, maxIn: 2, open: { seat: 2, chips: 250, openPct: 20 }, maxIterations: 40 };
  const openRef = createIndependentSolver(openSpec, model, { opening: [1, 0.5] }); openRef.step(40);
  const taken = modelSnapshot(model);
  taken.given.fill(0); taken.weight.fill(0);
  const openAgain = createIndependentSolver(openSpec, model, { opening: [1, 0.5] }); openAgain.step(40);
  assert.deepEqual(openAgain.result().gains, openRef.result().gains);
  // only models of this module are models
  const fake = { classes: 2, maxIn: 2, stdErrBound: 0, weight: new Float64Array([0.5, 0.5]), pair: new Float64Array(12).fill(1 / 3) };
  assert.throws(() => createIndependentSolver({ ...spec, maxIn: 2 }, fake), (e) => codeOf(e) === 'PF_SPEC_INVALID');
});

test('the opener is conditioned on the weights as given: a tiny opening range inside a huge model keeps its shape', () => {
  // seat 0 opens with classes 1 and 2 only; their weights are 1e-23 and 6e-24 next to a class of 1e300 that it never opens with
  const pair = []; // class 1 beats class 0 beats class 2, ties within a class
  const rank = [1, 0, 2];
  for (let a = 0; a < 3; a += 1) for (let b = 0; b < 3; b += 1) pair.push(...(rank[a] === rank[b] ? [0, 1, 0] : rank[a] < rank[b] ? [1, 0, 0] : [0, 0, 1]));
  const spec = {
    players: 4, sb: 50, bb: 100, stacks: [1500, 1500, 1500, 1500], maxIn: 2, open: { seat: 2, chips: 250, openPct: 20 }, maxIterations: 400,
  };
  for (const weight of [[1e300, 1.4e-23, 6e-24], [1e50, 2.6e-274, 1.2e-273]]) {
    const raw = { classes: 3, weight, pair };
    const opening = [0, 1, 1];
    const solver = createIndependentSolver(spec, independentModel(raw), { opening });
    solver.step(400);
    const result = solver.result();
    const acts = Object.fromEntries(result.nodes.map((nd) => [nd.key, Array.from(nd.act)]));
    // what the solver reports is the gain of the strategy it returns, under the law the weights as given define
    const gains = analyzeIndependentProfile(spec, independentModel(raw), acts, { opening }).gains;
    assert.deepEqual(gains, result.gains);
    assert.equal(result.converged, true);
    for (const g of gains) assert.ok(g <= 0.009 + 1e-9, `gain ${g}`);
    // and an enumeration of the specified law says the same (the oracle conditions the opener on the classes it opens with)
    const oracle = indepOracle(spec, raw, acts, opening);
    gains.forEach((g, seat) => near(g, oracle.gains[seat], 1e-9, `gain of seat ${seat}`));
  }
});

test('a dealt class whose weight cannot be told apart from the largest is refused, not dealt as nothing', () => {
  const pair = new Array(12).fill(1);
  assert.throws(() => independentModel({ classes: 2, weight: [1e300, 1e-25], pair }), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  assert.throws(() => independentModel({ classes: 2, weight: [1e300, 1e-300], pair }), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  assert.doesNotThrow(() => independentModel({ classes: 2, weight: [1e300, 1e-23], pair })); // a share of 1e-323 is still a number
});

test('the builder reads three-seat rows from the reader and scales each before its first Float32 write', () => {
  const bytes = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
  const pairTable = openAllin2(bytes, createHash('sha256').update(bytes).digest('hex'));
  const row = (head, scale = 1) => { const r = new Array(13).fill(0); head.forEach((x, o) => { r[o] = x * scale; }); return r; };
  const special = new Map([
    ['0,1,2', row([0.1, 0.3, 0.6])], ['1,2,3', row([1, 2, 3], 1e-40)], ['2,3,4', row([1, 2, 3], 1e30)], ['3,4,5', row([0, 0, 0, 7])],
  ]);
  const tripleTable = {
    samples: 4e6,
    lookup(a, b, c) {
      if (a === b && b === c) return { possible: false, prob: new Array(13).fill(0) };
      const fixed = special.get(`${a},${b},${c}`);
      if (fixed) return { possible: true, prob: fixed };
      const r = new Array(13).fill(0); r[(a + 2 * b + 3 * c) % 13] = 0.5;
      return { possible: true, prob: r };
    },
  };
  const model = buildIndependentModel({ pairTable, tripleTable });
  assert.equal(model.maxIn, 3);
  near(model.stdErrBound, 0.5 / Math.sqrt(4e6), 1e-15, 'bound');
  const { triple } = model.inspect();
  const at = (a, b, c) => ((a * 169 + b) * 169 + c) * 13;
  for (const [key, given] of special) {
    const [a, b, c] = key.split(',').map(Number);
    const top = Math.max(...given);
    const probs = given.map((x) => Math.fround(x / top));
    const total = probs.reduce((x, y) => x + y, 0);
    assert.deepEqual(Array.from(triple.probs.subarray(at(a, b, c), at(a, b, c) + 13)), probs, `cell ${key}`);
    assert.equal(triple.scale[(a * 169 + b) * 169 + c], 1 / total, `scale of cell ${key}`);
  }
  // an impossible deal is a chop; a row of one half is a row of one
  const dead = at(5, 5, 5);
  assert.equal(triple.probs[dead], 1);
  assert.equal(triple.scale[(5 * 169 + 5) * 169 + 5], 1);
  assert.equal(triple.probs[at(4, 4, 5) + (4 + 8 + 15) % 13], 1);
});

test('an opening range whose classes would lose their shape to rounding is refused, never solved wrongly', () => {
  const model = independentModel({ classes: 3, weight: [0.5, 0.5, Number.MIN_VALUE], pair: new Array(27).fill(1) });
  const spec = {
    players: 4, sb: 50, bb: 100, stacks: [1500, 1500, 200, 100], maxIn: 2, open: { seat: 1, chips: 250, openPct: 20 },
  };
  assert.throws(() => createIndependentSolver(spec, model, { opening: [Number.MIN_VALUE, 0, 1] }), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  const mixed = independentModel({ classes: 3, weight: [Number.MIN_VALUE, 0.5, 0.5], pair: new Array(27).fill(1) });
  assert.throws(() => createIndependentSolver(spec, mixed, { opening: [1, Number.MIN_VALUE, Number.MIN_VALUE] }), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  const flat = independentModel({ classes: 3, weight: [1, 1, 1], pair: new Array(27).fill(1) });
  assert.throws(() => createIndependentSolver(spec, flat, { opening: [1, 1e-322, 0] }), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  assert.doesNotThrow(() => createIndependentSolver(spec, flat, { opening: [1, 1e-11, 0] }));
  // a class the model never deals does not count, and one class alone may be as small as a number can be
  assert.doesNotThrow(() => createIndependentSolver(spec, independentModel({ classes: 3, weight: [1, 1, 0], pair: new Array(27).fill(1) }), { opening: [1, 1, 1] }));
  assert.doesNotThrow(() => createIndependentSolver(spec, flat, { opening: [Number.MIN_VALUE, 0, 0] }));
});

test('a tiny opening range keeps its shape: the opener holds only the class it opens with', () => {
  const classes = 2;
  const model = independentModel({ classes, weight: [1, 1], pair: new Array(12).fill(1) });
  const spec = {
    players: 4, sb: 50, bb: 100, stacks: [1500, 1500, 1500, 1500], maxIn: 2, open: { seat: 0, chips: 250, openPct: 5 },
  };
  const a = createIndependentSolver(spec, model, { opening: [Number.MIN_VALUE, 0] });
  a.step(25);
  const b = createIndependentSolver(spec, model, { opening: [1, 0] });
  b.step(25);
  assert.deepEqual(a.result().gains, b.result().gains);
  assert.deepEqual(a.result().nodes.map((n) => Array.from(n.act)), b.result().nodes.map((n) => Array.from(n.act)));
  const c = createIndependentSolver(spec, model, { opening: [1e-9, 5e-10] });
  const d = createIndependentSolver(spec, model, { opening: [1, 0.5] });
  c.step(25); d.step(25);
  for (const [x, y] of c.result().gains.map((g, i) => [g, d.result().gains[i]])) near(x, y, 1e-9, 'a common scale does not matter');
});

test('the solver agrees with the table solver on factorised toy games (chips, ICM, ante, open; 2 and 3 seats)', () => {
  const classes = 4;
  const w = [3, 1, 2, 4];
  const total = w.reduce((a, b) => a + b, 0);
  const pair = [];
  for (let a = 0; a < classes; a += 1) for (let b = 0; b < classes; b += 1) pair.push(a > b ? 1 : 0, a === b ? 1 : 0, a < b ? 1 : 0);
  const dense = (c) => c.map((x) => [...new Set(c)].filter((y) => y > x).length);
  const orderingOf = (c) => WEAK_ORDERINGS.findIndex((r) => r.every((x, i) => x === dense(c)[i]));
  const triple = [];
  for (let a = 0; a < classes; a += 1) {
    for (let b = 0; b < classes; b += 1) {
      for (let c = 0; c < classes; c += 1) { const row = new Array(13).fill(0); row[orderingOf([a, b, c])] = 1; triple.push(...row); }
    }
  }
  const model = independentModel({
    classes, weight: w, pair, triple,
  });
  const source = (players) => ({
    players,
    classes,
    rankVectors: players === 2 ? [[0, 1], [0, 0], [1, 0]] : WEAK_ORDERINGS,
    cardModel: 'toy',
    stdErrBound: 0,
    weight: (...c) => c.reduce((p, x) => p * w[x] / total, 1),
    outcomes: (...c) => {
      if (players === 2) return c[0] > c[1] ? [1, 0, 0] : c[0] < c[1] ? [0, 0, 1] : [0, 1, 0];
      const row = new Array(13).fill(0);
      row[orderingOf(c)] = 1;
      return row;
    },
  });
  for (const spec of [
    { players: 2, sb: 50, bb: 100, stacks: [1500, 1500] },
    { players: 3, sb: 50, bb: 100, stacks: [1500, 1500, 1500] },
    { players: 3, sb: 50, bb: 100, stacks: [800, 1500, 300], utility: { kind: 'icm', prizes: [50, 30, 20] } },
    {
      players: 3, sb: 50, bb: 100, ante: 10, stacks: [800, 1500, 900], open: { seat: 0, chips: 250, openPct: 30 },
    },
  ]) {
    const options = spec.open === undefined ? undefined : { opening: [1, 0.5, 0.2, 0.7] };
    const table = createSolver(spec, source(spec.players), options);
    table.step(100);
    const mine = createIndependentSolver(spec, model, options);
    mine.step(100);
    const a = table.result();
    const b = mine.result();
    assert.equal(a.iterations, b.iterations);
    a.gains.forEach((g, i) => near(g, b.gains[i], 1e-12, `gain ${i}`));
    a.nodes.forEach((node, k) => {
      assert.equal(node.key, b.nodes[k].key);
      node.act.forEach((x, c) => near(x, b.nodes[k].act[c], 1e-12, `${node.key} class ${c}`));
    });
  }
});

test('the same input gives the same bytes however the iterations are cut up; callers get fresh arrays', () => {
  const raw = rawModel(3, 55);
  const model = independentModel(raw);
  const spec = {
    players: 5, sb: 50, bb: 100, stacks: [1500, 1500, 900, 1500, 1500], maxIn: 3, maxIterations: 200, gainTarget: 0.00001,
  };
  const frozen = JSON.stringify(spec);
  const one = createIndependentSolver(spec, model);
  one.step(60);
  const two = createIndependentSolver(spec, model);
  for (let i = 0; i < 6; i += 1) { two.step(10); two.result(); }
  const bytes = (r) => JSON.stringify({ ...r, nodes: r.nodes.map((nd) => ({ ...nd, act: Array.from(nd.act), reach: Array.from(nd.reach) })) });
  assert.equal(bytes(one.result()), bytes(two.result()));
  assert.equal(JSON.stringify(spec), frozen);
  const first = one.result();
  first.nodes[0].act[0] = 99; first.gains[0] = 99; first.model.assumptions.push('x');
  const again = one.result();
  assert.ok(again.nodes[0].act[0] !== 99 && again.gains[0] !== 99 && !again.model.assumptions.includes('x'));
});

test('a result names its model and what it approximated', () => {
  const model = independentModel(rawModel(2, 8));
  const spec = {
    players: 6, sb: 50, bb: 100, stacks: new Array(6).fill(1500), maxIn: 3, maxIterations: 50,
  };
  const solver = createIndependentSolver(spec, model);
  solver.step(50);
  const result = solver.result();
  assert.equal(result.cardModel, 'independent-seats');
  assert.equal(result.maxIn, 3);
  assert.deepEqual(result.model, {
    name: 'independent-seats',
    maxIn: 3,
    showdowns: { 2: 'exact-table', 3: 'sampled-table' },
    tables: null,
    assumptions: ['independent-hands', 'pair-and-triple-showdown-tables', 'impossible-deal-chop', 'pot-cap'],
  });
  assert.equal(result.tableStdErrBound, 0.001 === model.stdErrBound ? 0.001 : model.stdErrBound);
  assert.equal(result.gains.length, 6);
  assert.equal(result.nodes.every((nd) => nd.reach.length === 2 && nd.act.length === 2), true);
  const pairOnly = createIndependentSolver({ ...spec, maxIn: 2 }, independentModel({ classes: 2, weight: [1, 1], pair: new Array(12).fill(1) }));
  pairOnly.step(25);
  assert.deepEqual(pairOnly.result().model.showdowns, { 2: 'exact-table', 3: null });
  // a solve that never reads the three-seat table does not name it, nor its uncertainty (the model holds both)
  assert.deepEqual(pairOnly.result().model.assumptions, ['independent-hands', 'pair-showdown-table', 'impossible-deal-chop', 'pot-cap']);
  assert.equal(pairOnly.result().tableStdErrBound, 0);
  assert.throws(() => analyzeIndependentProfile({ ...spec, maxIn: 2 }, model, { '0:': [null, null] }), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  const rows = Object.fromEntries(pairOnly.result().nodes.map((nd) => [nd.key, Array.from(nd.act)]));
  rows['0:'] = ['1', '1'];
  assert.throws(() => analyzeIndependentProfile({ ...spec, maxIn: 2 }, model, rows), (e) => codeOf(e) === 'PF_SPEC_INVALID', 'numeric strings are not probabilities');
});

test('a result names the tables the game can read, not the cap it was given: a re-shove with no pot of three never reads the three-seat table', () => {
  const model = independentModel(rawModel(2, 12));
  assert.equal(model.maxIn, 3);
  // four 15 BB stacks, 2.5 BB open from seat 2: the pot never has more than two seats, whatever the cap says
  const spec = {
    players: 4, sb: 50, bb: 100, stacks: [1500, 1500, 1500, 1500], maxIn: 3, open: { seat: 2, chips: 250, openPct: 20 }, maxIterations: 50,
  };
  const opening = [1, 0.5];
  const solver = createIndependentSolver(spec, model, { opening });
  solver.step(50);
  const result = solver.result();
  assert.equal(result.maxIn, 3);
  assert.deepEqual(result.model.showdowns, { 2: 'exact-table', 3: null });
  assert.equal(result.model.maxIn, 3, 'the configured cap is kept');
  assert.deepEqual(result.model.assumptions, ['independent-hands', 'pair-showdown-table', 'impossible-deal-chop', 'pot-cap']);
  assert.equal(result.tableStdErrBound, 0);
  // and the three-seat row really is never read: another model with the same pair table and a different triple gives the same bytes
  const other = rawModel(2, 12);
  other.triple = other.triple.map((x, i) => (i % 13 === 0 ? x + 1 : x));
  const again = createIndependentSolver(spec, independentModel(other), { opening });
  again.step(50);
  assert.deepEqual(again.result().gains, result.gains);
  assert.deepEqual(again.result().nodes.map((nd) => Array.from(nd.act)), result.nodes.map((nd) => Array.from(nd.act)));
  // an open from the button leaves a pot of three: that one names the three-seat table and its bound
  const wide = createIndependentSolver({ ...spec, players: 5, stacks: new Array(5).fill(1500), open: { seat: 0, chips: 250, openPct: 20 } }, model, { opening });
  wide.step(25);
  assert.deepEqual(wide.result().model.showdowns, { 2: 'exact-table', 3: 'sampled-table' });
  assert.equal(wide.result().tableStdErrBound, 0.001);
});

test('a game whose pots all have three seats reads only the three-seat table, and says so', () => {
  const model = independentModel(rawModel(2, 14));
  // forced blinds of 50 and 100 with stacks of 50 and 100: seats 2 and 3 are all in before anybody acts, so seat 0's open leaves pots of three
  const spec = {
    players: 4, sb: 50, bb: 100, stacks: [1500, 1500, 50, 100], maxIn: 3, open: { seat: 0, chips: 250, openPct: 20 }, maxIterations: 50,
  };
  const solver = createIndependentSolver(spec, model, { opening: [1, 0.5] });
  solver.step(50);
  const out = solver.result();
  assert.deepEqual(out.model.showdowns, { 2: null, 3: 'sampled-table' });
  assert.deepEqual(out.model.assumptions, ['independent-hands', 'triple-showdown-table', 'impossible-deal-chop', 'pot-cap']);
  assert.equal(out.tableStdErrBound, model.stdErrBound);
  const flipped = rawModel(2, 14);
  for (let i = 0; i < flipped.pair.length; i += 3) [flipped.pair[i], flipped.pair[i + 2]] = [flipped.pair[i + 2], flipped.pair[i]]; // every pair outcome reversed
  const again = createIndependentSolver(spec, independentModel(flipped), { opening: [1, 0.5] });
  again.step(50);
  assert.deepEqual(again.result().gains, out.gains, 'no pair row is read');
});

test('a result says which table files it is exact in, and only the tables its game reads', () => {
  const raw = rawModel(2, 16);
  const sha = (c) => c.repeat(64);
  const tables = { pair: { file: 'allin2-v1.bin', sha256: sha('a') }, triple: { file: 'allin3-v1.bin', sha256: sha('b') } };
  const model = independentModel({ ...raw, tables });
  assert.deepEqual(model.tables, tables);
  assert.ok(Object.isFrozen(model.tables) && Object.isFrozen(model.tables.pair));
  const run = (spec, m, options) => { const sv = createIndependentSolver(spec, m, options); sv.step(25); return sv.result(); };
  const six = { players: 6, sb: 50, bb: 100, stacks: new Array(6).fill(1500), maxIn: 3 };
  assert.deepEqual(run(six, model).model.tables, tables);
  assert.deepEqual(run({ ...six, maxIn: 2 }, model).model.tables, { pair: tables.pair });
  // the open of PR 452's kind that leaves no pot of three names the pair table only
  assert.deepEqual(run({ players: 4, sb: 50, bb: 100, stacks: new Array(4).fill(1500), maxIn: 3, open: { seat: 2, chips: 250, openPct: 20 } }, model, { opening: [1, 0.5] }).model.tables, { pair: tables.pair });
  // a result is a copy: changing it changes nothing later
  const first = run(six, model);
  first.model.tables.pair.sha256 = 'x';
  assert.equal(run(six, model).model.tables.pair.sha256, sha('a'));
  // a model made without saying has no file names in its results
  assert.equal(run(six, independentModel(raw)).model.tables, null);
  for (const bad of [{ pair: { file: 'f', sha256: 'abc' } }, { pair: { file: '', sha256: sha('a') } }, { triple: tables.triple }, { pair: tables.pair }, { ...tables, extra: 1 }, [], 5]) {
    assert.throws(() => independentModel({ ...raw, tables: bad }), (e) => codeOf(e) === 'PF_SPEC_INVALID', JSON.stringify(bad));
  }
  assert.throws(() => independentModel({ ...rawModel(2, 16, { triple: false }), tables }), (e) => codeOf(e) === 'PF_SPEC_INVALID', 'a triple table the model does not have');
});

test('a game with nobody to decide is done at once; a stopped solve says it did not converge', () => {
  const model = independentModel({ classes: 2, weight: [1, 1], pair: new Array(12).fill(1) });
  const none = createIndependentSolver({
    players: 4, sb: 50, bb: 100, stacks: [1500, 150, 50, 100], maxIn: 2,
  }, model);
  assert.deepEqual(none.progress(), { iterations: 0, done: true, converged: true });
  const r = none.result();
  assert.deepEqual(r.nodes, []);
  assert.deepEqual(r.gains, [0, 0, 0, 0]);
  const tight = createIndependentSolver({
    players: 4, sb: 50, bb: 100, stacks: new Array(4).fill(1500), maxIn: 2, maxIterations: 25, gainTarget: 1e-12,
  }, independentModel({ classes: 3, weight: [1, 2, 3], pair: rawModel(3, 4, { triple: false }).pair }));
  tight.step(1000);
  const out = tight.result();
  assert.equal(out.done, true);
  assert.equal(out.converged, false);
  assert.equal(out.iterations, 25);
  assert.ok(out.gains.every((g) => g > 1e-12 && Number.isFinite(g)));
});

// ---- the real committed pair table ----
const pairBytes = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
const pairTable = openAllin2(pairBytes, createHash('sha256').update(pairBytes).digest('hex'));

test('the model of the real pair table has the table rows; 4, 6 and 9 seats at 15 BB reach the target in this model', () => {
  const model = buildIndependentModel({ pairTable });
  assert.equal(model.classes, 169);
  assert.equal(model.maxIn, 2);
  const inside = model.inspect();
  assert.equal(inside.triple, null);
  const cell = pairTable.lookup(0, 5); // AA against another class
  const at = (0 * 169 + 5) * 3;
  near(inside.pair[at], cell.win / cell.total, 1e-15, 'win');
  near(inside.pair[at + 1], cell.tie / cell.total, 1e-15, 'tie');
  near(inside.pair[at + 2], cell.lose / cell.total, 1e-15, 'lose');
  near(inside.weight.reduce((a, b) => a + b, 0), 1, 1e-14, 'marginal');
  for (const players of [4, 6, 9]) {
    const spec = {
      players, sb: 50, bb: 100, stacks: new Array(players).fill(1500), maxIn: 2, maxIterations: 3000,
    };
    const solver = createIndependentSolver(spec, model);
    solver.step(3000);
    const result = solver.result();
    assert.equal(result.converged, true, `${players} seats: gains ${result.gains}`);
    for (const g of result.gains) assert.ok(g <= 0.009, `gain ${g}`);
  }
});
