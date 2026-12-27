// #498 PR-B2b (DESIGN §13.4, §13.10 O1, O3b, O4, O5, O15, O16, O17): the exact ICM path of the preflop kernel. A
// pushfold solve is P2's ICM solve (strategy and gains, and every edge's value at fixed strategies against P2's own
// payoffOf); a full tree (flop ends, side pots, clipped three-seat shares, units, forced folds) is the reference
// enumeration of icm-outcome-v1 written again in the test helpers; winner-take-all forced onto the ICM path is chip EV;
// linear prizes are a multiple of chip EV; a folded seat's value comes from the end it folded out of, once.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BB } from '../training/preflop-solver/spec.js';
import { buildTree } from '../training/preflop-solver/tree.js';
import { createPreflopSolver, prepareSolve } from '../training/preflop-solver/solver.js';
import { createPart } from '../training/preflop-solver/kernel.js';
import { evaluateProfile } from '../training/preflop-solver/profile.js';
import { independentModel, jointModel } from '../training/preflop-solver/model.js';
import { valueTable } from '../training/preflop-solver/icm-ends.js';
import { createSolver } from '../training/pushfold/pf-solver.js';
import { createIndependentSolver } from '../training/pushfold/pf-indep.js';
import { independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import { buildGame } from '../training/pushfold/pf-game.js';
import { payoffOf } from '../training/pushfold/pf-utility.js';
import { icmUtility as p2IcmUtility, SCALE } from '../training/pushfold/icm-value.js';
import { WEAK_ORDERINGS } from '../training/pushfold/allin-format.js';
import { PAIR_RANKS, expectedNet } from './helpers/pushfold-fixtures.mjs';
import { independentInput, syntheticBundle } from './helpers/preflop-sources.mjs';
import { compareWithP2, nodeMap, solveBoth } from './helpers/preflop-p2.mjs';
import { createReference, potsOf } from './helpers/preflop-reference.mjs';
import {
  icmSpec, independentReference, independentTuples, jointReference, jointTuples, maxDiff, profileOf, syntheticEqr,
} from './helpers/preflop-icm.mjs';

const TOL = 1e-9;
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

// --- P2's payoffOf as the reference's nets (O1's edge values)

/**
 * The nets of every seat at a pushfold end state from P2's ICM payoffOf: the P2 end state with the same seats in the
 * pot, each outcome of `outcomesOf(t, cls)` ([{ p, ranks (a rank per seat) }]) paid by payoffOf.
 */
function p2Nets(p2Spec, outcomesOf) {
  const game = buildGame(p2Spec);
  const byMask = new Map(game.terminals.map((x) => [x.inMask, x]));
  const n = p2Spec.players;
  return (t, cls) => {
    const end = byMask.get(t.inMask);
    assert.ok(end !== undefined, `P2 has an end state with the seats of "${t.history}" in the pot`);
    const nets = new Array(n).fill(0);
    if (t.inSeats.length === 1) {
      const pay = payoffOf(game, p2Spec.utility, end.bits, new Array(n).fill(0));
      for (let s = 0; s < n; s += 1) nets[s] = pay[s];
      return nets;
    }
    for (const { p, ranks } of outcomesOf(t, cls)) {
      if (p === 0) continue;
      const pay = payoffOf(game, p2Spec.utility, end.bits, ranks);
      for (let s = 0; s < n; s += 1) nets[s] += p * pay[s];
    }
    return nets;
  };
}

/** The outcomes of a joint source (P2's createSolver): its rank vectors with its rows' probabilities. */
const jointOutcomes = (source) => (t, cls) => {
  const row = source.outcomes(...cls);
  return source.rankVectors.map((ranks, o) => ({ p: row[o], ranks: [...ranks] }));
};

/** The outcomes of P2's independent model (pf-indep.js): the pair or triple row of the seats in the pot. */
const independentOutcomes = (snapshot, n) => (t, cls) => {
  const C = snapshot.weight.length;
  const S = t.inSeats;
  const at = (vector) => {
    const ranks = new Array(n).fill(0);
    S.forEach((seat, i) => { ranks[seat] = vector[i]; });
    return ranks;
  };
  if (S.length === 2) {
    const base = (cls[S[0]] * C + cls[S[1]]) * 3;
    return PAIR_RANKS.map((vector, o) => ({ p: snapshot.pair[base + o], ranks: at(vector) }));
  }
  const cell = (cls[S[0]] * C + cls[S[1]]) * C + cls[S[2]];
  return WEAK_ORDERINGS.map((vector, o) => ({ p: snapshot.triple.probs[cell * 13 + o] * snapshot.triple.scale[cell], ranks: at(vector) }));
};

const p2SpecOf = ({ stacks, ante, prizes }, { maxIterations = 50, gainTarget = 1e-12, maxIn } = {}) => ({
  players: stacks.length,
  sb: 50,
  bb: 100,
  ante,
  stacks: [...stacks],
  maxIterations,
  gainTarget,
  utility: { kind: 'icm', prizes: [...prizes] },
  ...(maxIn === undefined ? {} : { maxIn }),
});

// --- O1: the exact pushfold ICM solve is P2's

/** The same source with every weight moved by a relative 1e-15 (the J7 margin of the B1 test). */
const NUDGE = 1e-15;
const MARGIN = 1e-11;
const nudged = (source) => {
  const out = Object.create(source);
  out.weight = (a, b, c = 0) => source.weight(a, b, c) * (1 + NUDGE * (1 + ((a * 7 + b * 3 + c) % 5)));
  return out;
};
const nudgedInput = (input) => {
  const move = (values, k) => Float64Array.from(values, (v, i) => v * (1 + NUDGE * (1 + ((i * 7 + k) % 5))));
  return {
    ...input, weight: Array.from(input.weight, (v, i) => v * (1 + NUDGE * (1 + (i % 5)))), pair: move(input.pair, 1), triple: move(input.triple, 2),
  };
};
const p2Gap = (left, right) => {
  const byKey = new Map(right.nodes.map((node) => [node.key, node.act]));
  let d = 0;
  for (const node of left.nodes) {
    const other = byKey.get(node.key);
    if (other === undefined) return Infinity;
    for (let c = 0; c < node.act.length; c += 1) {
      const x = Math.abs(node.act[c] - other[c]);
      if (!(x <= d)) d = Number.isNaN(x) ? Infinity : x;
    }
  }
  return d;
};

const b533 = syntheticBundle(5, 33);
const b452 = syntheticBundle(4, 52);
const input413 = independentInput(4, 13);
const p2m413 = p2IndependentModel(input413);
const snap413 = modelSnapshot(p2m413);
const p2m413n = p2IndependentModel(nudgedInput(input413));

// [label, shape, count, model, P2, nudged P2, outcomes of the edge check, tuples]; counts measured: P5 against P2 and
// P2 against the nudged P2 (self) at the count, the first past 1e-9 when it is not "never through 500"
const O1_FIXTURES = [
  {
    // p5 4.4e-16, self 2.0e-15 at 500
    label: '2 seats [1500, 2500] ante 100, prizes [6000, 4000]',
    shape: { stacks: [1500, 2500], ante: 100, prizes: [6000, 4000] },
    count: 500,
    model: jointModel(2, { pair: b533.pair }, null, { icm: true }),
    makeP2: (s) => createSolver(s, b533.pair),
    makeNudged: (s) => createSolver(s, nudged(b533.pair)),
    outcomes: jointOutcomes(b533.pair),
    tuples: (model) => jointTuples(model, 2),
  },
  {
    // p5 5.0e-17, self 0 at 500
    label: '3 seats [1500, 2000, 2500] ante 100, prizes [5000, 3000, 2000]',
    shape: { stacks: [1500, 2000, 2500], ante: 100, prizes: [5000, 3000, 2000] },
    count: 500,
    model: jointModel(3, b533, null, { icm: true }),
    makeP2: (s) => createSolver(s, b533.triple),
    makeNudged: (s) => createSolver(s, nudged(b533.triple)),
    outcomes: jointOutcomes(b533.triple),
    tuples: (model) => jointTuples(model, 3),
  },
  {
    // p5 8.1e-17, self 0 at 500
    label: '3 seats [2000, 1800, 2200] ante 50, prizes [6000, 4000]',
    shape: { stacks: [2000, 1800, 2200], ante: 50, prizes: [6000, 4000] },
    count: 500,
    model: jointModel(3, b452, null, { icm: true }),
    makeP2: (s) => createSolver(s, b452.triple),
    makeNudged: (s) => createSolver(s, nudged(b452.triple)),
    outcomes: jointOutcomes(b452.triple),
    tuples: (model) => jointTuples(model, 3),
  },
  {
    // p5 1.1e-14, self 4.9e-15 at 300
    label: '4 seats [1500, 2000, 2500, 1800] ante 100, prizes [5000, 3000, 2000] (independent seats)',
    shape: { stacks: [1500, 2000, 2500, 1800], ante: 100, prizes: [5000, 3000, 2000] },
    count: 300,
    maxIn: 3,
    model: independentModel(snap413, null, { icm: true }),
    makeP2: (s) => createIndependentSolver(s, p2m413),
    makeNudged: (s) => createIndependentSolver(s, p2m413n),
    outcomes: independentOutcomes(snap413, 4),
    tuples: (model) => independentTuples(model.m, 4),
  },
  {
    // DESIGN §5.4-5: the forced fold of the BB at "0a 1c 2c"; p5 1.0e-13, self 4.4e-13 at 60 (self 4.0e-11 at 100,
    // first past 1e-9 between 100 and 200: equal stacks make decisions nearly indifferent)
    label: '4 seats [1500 x 4] ante 100, prizes [5000, 3000, 2000] (independent seats, a forced fold)',
    shape: { stacks: [1500, 1500, 1500, 1500], ante: 100, prizes: [5000, 3000, 2000] },
    count: 60,
    maxIn: 3,
    model: independentModel(snap413, null, { icm: true }),
    makeP2: (s) => createIndependentSolver(s, p2m413),
    makeNudged: (s) => createIndependentSolver(s, p2m413n),
    outcomes: independentOutcomes(snap413, 4),
    tuples: (model) => independentTuples(model.m, 4),
  },
];

const pushfold = (shape, extra = {}) => icmSpec({ ...shape, shape: 'pushfold', ...extra });

test('O1: the forced fold of §5.4-5 is in the four-seat equal-stack fixture, and the two-seat source has ties', () => {
  const { spec, tables } = pushfold(O1_FIXTURES[4].shape);
  const tree = buildTree(spec, tables);
  const forced = tree.forced.filter((f) => f.history === '0a 1c 2c');
  assert.deepEqual(forced.map((f) => f.seat), [3], 'the BB is forced to fold at "0a 1c 2c"');
  assert.equal(forced[0].edge, -1, 'the BB had no decision before');
  const t = tree.terminals.find((x) => x.history === '0a 1c 2c');
  assert.ok(t !== undefined && t.kind === 'allin' && t.inSeats.join() === '0,1,2', 'the end of "0a 1c 2c" has three seats all-in');
  // a two-seat all-in with a tie: the pair rows of the two-seat fixture tie with positive weight
  const model = O1_FIXTURES[0].model;
  let ties = 0;
  for (let a = 0; a < model.classes; a += 1) for (let b = 0; b < model.classes; b += 1) ties += model.pairW[a * model.classes + b] * b533.pair.outcomes(a, b)[1];
  assert.ok(ties > 0, `tie mass ${ties}`);
  // the marginals of the independent fixture are not uniform
  assert.ok(new Set(snap413.weight).size > 1);
});

for (const f of O1_FIXTURES) {
  test(`O1: ${f.label}: the exact ICM solve is P2's at ${f.count} iterations (1e-9), and P2 keeps its margin`, () => {
    const forced = pushfold(f.shape, { maxIterations: f.count, gainTarget: 1e-12 });
    const p2Spec = p2SpecOf(f.shape, { maxIterations: f.count, maxIn: f.maxIn });
    const run = solveBoth({
      spec: forced.spec, tables: forced.tables, model: f.model, p2Spec, makeP2: f.makeP2,
    });
    assert.deepEqual(run.diff.missing, []);
    assert.ok(run.diff.strategy <= TOL, `strategy ${run.diff.strategy}`);
    assert.ok(run.diff.gains <= TOL, `gains ${run.diff.gains}`);
    assert.equal(run.result.iterations, f.count);
    assert.equal(run.result.iterations, run.p2Result.iterations);
    assert.equal(run.result.converged, run.p2Result.converged);
    const other = f.makeNudged(p2Spec);
    other.step(f.count);
    const self = p2Gap(run.p2Result, other.result());
    assert.ok(self <= MARGIN, `P2 against the nudged P2 is ${self} at ${f.count}`);
    // the products' default target: both stop at the same check
    const lab = pushfold(f.shape, { maxIterations: f.shape.stacks.length > 3 ? 100 : 500, gainTarget: null });
    const atDefault = solveBoth({
      spec: lab.spec, tables: lab.tables, model: f.model, p2Spec: { ...p2SpecOf(f.shape, { maxIterations: lab.spec.maxIterations, maxIn: f.maxIn }), gainTarget: lab.spec.gainTarget }, makeP2: f.makeP2,
    });
    assert.ok(atDefault.diff.strategy <= TOL && atDefault.diff.gains <= TOL, `default target: ${atDefault.diff.strategy}, ${atDefault.diff.gains}`);
    assert.equal(atDefault.result.iterations, atDefault.p2Result.iterations);
  });

  test(`O1: ${f.label}: every edge's value, every seat's EV and node value at fixed strategies are P2's payoffOf enumerated`, () => {
    const { spec, tables } = pushfold(f.shape);
    const tree = buildTree(spec, tables);
    const C = f.model.classes;
    const reference = (strategy) => {
      const ref = createReference(tree, C, f.tuples(f.model), { nets: p2Nets(p2SpecOf(f.shape, { maxIn: f.maxIn }), f.outcomes) });
      return { edges: ref.actionValues(strategy), ev: ref.evOf(strategy), nodes: ref.nodeOutputs(strategy) };
    };
    // uniform; then class 0 never folds (its fold edges have no own reach: a folded seat's value with own reach 0)
    const strategies = [
      ['uniform', profileOf(tree, C)],
      ['class 0 always in', profileOf(tree, C, (node, c, i) => (c === 0 ? Number(i === node.actions.length - 1) : undefined))],
    ];
    for (const [name, strategy] of strategies) {
      const got = evaluateProfile(spec, tables, f.model, strategy, { exact: true });
      const want = reference(strategy);
      assert.ok(maxDiff(got.edgeValues, want.edges) <= TOL, `${name}: edge values differ by ${maxDiff(got.edgeValues, want.edges)}`);
      assert.ok(maxDiff(got.ev, want.ev) <= 1e-12, `${name}: EV differs by ${maxDiff(got.ev, want.ev)}`);
      assert.ok(maxDiff(got.classValue, want.nodes.classValue) <= TOL, `${name}: node values`);
      assert.ok(Math.abs(sum(got.ev)) <= TOL, `${name}: EV sum ${sum(got.ev)}`);
    }
  });
}

// --- O1's weak tier (J7) in prize money (implementation review r2): the chip tier's two exactly indifferent fixtures
// (preflop-solver-p2.test.js) under the prizes [6000, 4000]. Heads-up, those prizes pay the chips linearly (a seat's equity is
// 4000 + 2000 times its share of the chips), so the big blind's call is still worth exactly its fold: its frequency is not
// asserted; both reach the gain target, the seats' EVs agree within it and the small blind's all-in agrees to 1e-9.

/** One deal: the small blind holds class 0, the big blind class 1, and `row` is the outcome of their all-in. */
const indifferentSource = (row) => ({
  players: 2, classes: 2, rankVectors: PAIR_RANKS, cardModel: 'toy', stdErrBound: 0,
  weight: (a, b) => (a === 0 && b === 1 ? 1 : 0),
  outcomes: (a, b) => {
    if (!(a === 0 && b === 1)) throw new RangeError('not dealt');
    return row;
  },
});

function weakIcmCase(stack, row) {
  const prizes = [6000, 4000];
  const shape = { stacks: [stack, stack], ante: 0, prizes };
  // the premise, in P2's ICM utility: the big blind's call (lose, tie, win: the rows' order) is worth its fold
  const util = (after) => p2IcmUtility([stack, stack], after.map((chips) => chips * SCALE), prizes)[1];
  const call = row[0] * util([2 * stack, 0]) + row[1] * util([stack, stack]) + row[2] * util([0, 2 * stack]);
  const fold = util([stack + 100, stack - 100]);
  assert.ok(Math.abs(call - fold) <= 1e-9, `the call is worth ${call}, the fold ${fold}`);
  const { spec, tables } = pushfold(shape, { maxIterations: 3000, gainTarget: null });
  const source = indifferentSource(row);
  const solver = createPreflopSolver(spec, tables, jointModel(2, { pair: source }, null, { icm: true }), { exact: true });
  solver.step(3000);
  const result = solver.result();
  const p2Spec = { ...p2SpecOf(shape, { maxIterations: 3000 }), gainTarget: spec.gainTarget };
  const p2 = createSolver(p2Spec, source);
  p2.step(3000);
  const p2Result = p2.result();
  // 1. both reach the gain target
  assert.equal(result.converged, true);
  assert.equal(p2Result.converged, true);
  // 2. the EVs agree within the gain target: P2's from its own average strategy, enumerated and paid by its ICM payoffOf
  const game = buildGame(p2Spec);
  const acts = Object.fromEntries(p2Result.nodes.map((node) => [node.key, node.act]));
  const pay = (bits, ranks) => payoffOf(game, p2Spec.utility, bits, ranks);
  for (let seat = 0; seat < 2; seat += 1) {
    const { total, weights } = expectedNet(game, source, acts, seat, {}, pay);
    const ev2 = total / weights / p2Spec.bb;
    assert.ok(Math.abs(result.ev[seat] - ev2) <= spec.gainTarget, `seat ${seat} EV ${result.ev[seat]} vs P2 ${ev2}`);
  }
  // 3. the small blind's all-in (not indifferent) agrees to 1e-9
  const sb = nodeMap(solver.tree).find((x) => x.seat === 0);
  const p2Sb = p2Result.nodes.find((node) => node.seat === 0);
  assert.ok(Math.abs(result.strategy[sb.inEdge * 2 + 0] - p2Sb.act[0]) <= TOL, `the small blind's all-in ${result.strategy[sb.inEdge * 2 + 0]} vs P2 ${p2Sb.act[0]}`);
}

test('O1 weak tier in prize money, the big blind call frequency is not asserted: 20 BB, the call is worth exactly the fold', () => {
  weakIcmCase(2000, [0.525, 0, 0.475]);
});

test('O1 weak tier in prize money, the big blind call frequency is not asserted: 25 BB, two rows of the same equity', () => {
  for (const row of [[0.405, 0.23, 0.365], [0.52, 0, 0.48]]) weakIcmCase(2500, row);
});

// --- full trees against the reference enumeration (flop ends, side pots, clipping, units)

const C3 = 3;
const tilted = syntheticBundle(C3, 29, { tilt: 30 });
const snapTilted = modelSnapshot(p2IndependentModel(independentInput(C3, 13, { tilt: 30 })));

const FULL_FIXTURES = [
  {
    label: '2 seats [10000, 6000] ante 100, prizes [6500, 3500], a synthetic EQR',
    stacks: [10000, 6000],
    prizes: [6500, 3500],
    eqr: syntheticEqr(C3, 2),
    model: jointModel(2, { pair: syntheticBundle(C3, 17).pair }, null, { icm: true }),
    reference: (model, eqr, prizes) => jointReference(syntheticBundle(C3, 17), 2, eqr, prizes),
    tuples: (model) => jointTuples(model, 2),
  },
  {
    label: '3 seats [1500, 2200, 1800] ante 100, prizes [5000, 3000, 2000], an EQR whose three-seat shares clip',
    stacks: [1500, 2200, 1800],
    prizes: [5000, 3000, 2000],
    eqr: syntheticEqr(C3, 5, { clip: true }),
    model: jointModel(3, tilted, null, { icm: true }),
    reference: (model, eqr, prizes) => jointReference(tilted, 3, eqr, prizes),
    tuples: (model) => jointTuples(model, 3),
    clips: true,
  },
  {
    label: '4 seats [1500, 1700, 1500, 1500] ante 100, prizes [5000, 3000, 2000], independent seats, clipping',
    stacks: [1500, 1700, 1500, 1500],
    prizes: [5000, 3000, 2000],
    eqr: syntheticEqr(C3, 4, { clip: true }),
    model: independentModel(snapTilted, null, { icm: true }),
    reference: (model, eqr, prizes) => independentReference(snapTilted, eqr, prizes),
    tuples: (model) => independentTuples(model.m, 4),
    clips: true,
  },
];

for (const f of FULL_FIXTURES) {
  test(`full tree: ${f.label}: the exact solve is the reference enumeration (strategy, EV, gains, node and edge values)`, () => {
    const k = 25;
    const { spec, tables } = icmSpec({
      stacks: f.stacks, prizes: f.prizes, eqr: f.eqr, maxIterations: k,
    });
    const tree = buildTree(spec, tables);
    const ref = createReference(tree, C3, f.tuples(f.model), f.reference(f.model, f.eqr, f.prizes));
    for (let t = 1; t <= k; t += 1) ref.iterate(t);
    const solver = createPreflopSolver(spec, tables, f.model, { exact: true });
    solver.step(k);
    const result = solver.result();
    const average = ref.average();
    assert.ok(maxDiff(result.strategy, average) <= 1e-11, `strategy ${maxDiff(result.strategy, average)}`);
    assert.ok(maxDiff(result.ev, ref.evOf(average)) <= 1e-12, 'EV');
    assert.ok(maxDiff(result.gains, ref.gainsBySequence(average)) <= 1e-12, 'gains');
    assert.ok(maxDiff(result.classValue, ref.nodeOutputs(average).classValue) <= 1e-11, 'node values');
    const got = evaluateProfile(spec, tables, f.model, Float64Array.from(average), { exact: true });
    assert.ok(maxDiff(got.edgeValues, ref.actionValues(average)) <= TOL, `edge values ${maxDiff(got.edgeValues, ref.actionValues(average))}`);
    assert.ok(Math.abs(sum(result.ev)) <= TOL, `EV sum ${sum(result.ev)}`);
    if (f.clips) {
      // the fixture clips: the first iteration's uniform profile reaches clipped cells with a non-zero correction
      const first = evaluateProfile(spec, tables, f.model, profileOf(tree, C3), { exact: true });
      assert.ok(first.clip[1] > 0 && first.clip[2] > 0, `clipped mass and correction ${first.clip}`);
      assert.ok(result.icmClip.clippedMass > 0, 'the result counts clipped mass');
    }
  });
}

// --- O3b: winner-take-all forced onto the ICM path is chip EV

test('O3b: winner-take-all [10000] on the ICM path is the chip solve (exact; joint two and three seats, independent four)', () => {
  const C = 5;
  const k = 40;
  const fixtures = [
    ['2 seats', [1500, 2500], (icm) => jointModel(2, { pair: b533.pair }, null, { icm })],
    ['3 seats', [1500, 3000, 2500], (icm) => jointModel(3, b533, null, { icm })],
    ['4 seats', [1500, 3000, 2500, 2000], (icm) => independentModel(modelSnapshot(p2IndependentModel(independentInput(C, 13))), null, { icm })],
  ];
  for (const [label, stacks, modelOf] of fixtures) {
    const chip = icmSpec({ stacks, maxIterations: k });
    const wta = icmSpec({ stacks, prizes: [10000], maxIterations: k });
    const tree = buildTree(wta.spec, wta.tables);
    if (stacks.length >= 3) {
      // a three-seat all-in with a side pot: the short seat wins the main pot and the order of the other two the side pot
      assert.ok(tree.terminals.some((t) => t.kind === 'allin' && t.inSeats.length === 3 && potsOf(tree, t).length >= 2), `${label}: a three-seat side pot`);
    }
    const a = createPreflopSolver(chip.spec, chip.tables, modelOf(false), { exact: true });
    const b = createPreflopSolver(wta.spec, wta.tables, modelOf(true), { exact: true });
    a.step(k);
    b.step(k);
    const ra = a.result();
    const rb = b.result();
    assert.equal(rb.utility.kind, 'icm');
    assert.ok(maxDiff(ra.strategy, rb.strategy) <= TOL, `${label}: strategy ${maxDiff(ra.strategy, rb.strategy)}`);
    assert.ok(maxDiff(ra.classValue, rb.classValue) <= TOL, `${label}: node values`);
    assert.ok(maxDiff(ra.ev, rb.ev) <= TOL, `${label}: EV`);
  }
});

// --- O4: linear prizes are a multiple of chip EV

test('O4: linear prizes value a fully mixed fixed strategy at a multiple of chip EV (2 seats x 0.2, 3 seats x 0.4)', () => {
  const C = 5;
  for (const [label, stacks, prizes, factor, modelOf, eqr] of [
    ['2 seats', [1500, 2500], [6000, 4000], 0.2, (icm) => jointModel(2, { pair: b533.pair }, null, { icm }), syntheticEqr(C, 3)],
    ['3 seats', [1500, 3000, 2500], [6000, 2000, 2000], 0.4, (icm) => jointModel(3, b533, null, { icm }), null],
  ]) {
    const chip = icmSpec({ stacks, eqr });
    const icm = icmSpec({ stacks, eqr, prizes });
    const tree = buildTree(icm.spec, icm.tables);
    const strategy = profileOf(tree, C);
    // every action has a positive probability: every end is reached; the two-seat all-ins tie with positive mass
    assert.ok(strategy.every((x) => x > 0));
    // (implementation review r1) the source's own ties, so that a reached tie is there to be split: the pair's tie weight, and for
    // three seats the joint model's two-seat tie weights too
    const tied = modelOf(true);
    assert.ok(tied.pairW.reduce((s, w, i) => s + w * tied.pairTie[i], 0) > 1e-6, `${label}: the pair source ties`);
    if (stacks.length === 3) assert.ok([tied.WT01, tied.WT02, tied.WT12].every((t) => t.reduce((s, x) => s + x, 0) > 1e-6), `${label}: the joint source's pairs tie`);
    const a = evaluateProfile(chip.spec, chip.tables, modelOf(false), strategy, { exact: true });
    const b = evaluateProfile(icm.spec, icm.tables, modelOf(true), strategy, { exact: true });
    const scaled = (xs) => Float64Array.from(xs, (x) => x * factor);
    assert.ok(maxDiff(b.ev, scaled(a.ev)) <= TOL, `${label}: EV ${maxDiff(b.ev, scaled(a.ev))}`);
    assert.ok(maxDiff(b.gains, scaled(a.gains)) <= TOL, `${label}: gains`);
    // (implementation review r1) the node and edge values at the oracle's own tolerance, not 100 times it
    assert.ok(maxDiff(b.classValue, scaled(a.classValue)) <= TOL, `${label}: node values ${maxDiff(b.classValue, scaled(a.classValue))}`);
    assert.ok(maxDiff(b.edgeValues, scaled(a.edgeValues)) <= TOL, `${label}: edge values ${maxDiff(b.edgeValues, scaled(a.edgeValues))}`);
  }
  // with clipped three-seat shares the ICM values are not chip x 0.4 (chip EV does not clip)
  const eqr = syntheticEqr(C3, 5, { clip: true });
  const chip = icmSpec({ stacks: [1500, 2200, 1800], eqr });
  const icm = icmSpec({ stacks: [1500, 2200, 1800], eqr, prizes: [6000, 2000, 2000] });
  const strategy = profileOf(buildTree(icm.spec, icm.tables), C3);
  const a = evaluateProfile(chip.spec, chip.tables, jointModel(3, tilted), strategy, { exact: true });
  const b = evaluateProfile(icm.spec, icm.tables, jointModel(3, tilted, null, { icm: true }), strategy, { exact: true });
  assert.ok(b.clip[2] > 0, 'the fixture clips');
  assert.ok(maxDiff(b.ev, Float64Array.from(a.ev, (x) => x * 0.4)) > 1e-6, 'clipping moves the values off chip x 0.4');
});

// --- O5: a folded seat's value is counted once

test('O5: the EV adds up to zero with forced folds, seats without a decision and seats folded before a unit', () => {
  const C = 4;
  const model = independentModel(modelSnapshot(p2IndependentModel(independentInput(C, 13))), null, { icm: true });
  const fixtures = [
    ['pushfold 4 x 1500 cap 3', icmSpec({
      stacks: [1500, 1500, 1500, 1500], prizes: [5000, 3000, 2000], shape: 'pushfold', cap: 3, maxIterations: 20,
    })],
    ['standard [1500, 3000, 2500, 2000]', icmSpec({ stacks: [1500, 3000, 2500, 2000], prizes: [5000, 3000, 2000], maxIterations: 6 })],
    ['standard 5 x 2000', icmSpec({ stacks: [2000, 2000, 2000, 2000, 2000], prizes: [5000, 3000, 2000], maxIterations: 3 })],
  ];
  for (const [label, { spec, tables }] of fixtures) {
    const tree = buildTree(spec, tables);
    // the utilities of every outcome add up to zero (the value table)
    for (const end of valueTable(tree, spec.utility.prizes)) {
      for (let o = 0; o < end.O; o += 1) assert.ok(Math.abs(sum(end.V.subarray(o * spec.seats, (o + 1) * spec.seats))) <= 1e-9);
    }
    const walk = tree.terminals.find((t) => t.kind === 'fold' && t.inSeats[0] === spec.seats - 1);
    assert.ok(walk !== undefined && walk.lasts[spec.seats - 1] === -1, `${label}: the BB wins without a decision`);
    if (label.startsWith('pushfold')) assert.ok(tree.forced.length > 0, `${label}: forced folds`);
    else {
      // a seat folded on a root-part edge before a unit's end state
      const before = tree.units.some((unit) => unit.terminals.some((ti) => {
        const t = tree.terminals[ti];
        return [...t.lasts].some((edge, seat) => edge >= 0 && !t.inSeats.includes(seat) && tree.edgeUnit[edge] === -1);
      }));
      assert.ok(before, `${label}: a seat folded before a unit`);
    }
    const solver = createPreflopSolver(spec, tables, model, { exact: true });
    solver.step(spec.maxIterations);
    const { ev } = solver.result();
    assert.ok(Math.abs(sum(ev)) <= TOL, `${label}: EV sum ${sum(ev)}`);
    const profile = evaluateProfile(spec, tables, model, profileOf(tree, C), { exact: true });
    assert.ok(Math.abs(sum(profile.ev)) <= TOL, `${label}: the uniform profile's EV sum ${sum(profile.ev)}`);
  }
});

// --- O15: the outcome mass of a two-seat all-in among independent seats, and a folded seat of own mass 0

test('O15: independent seats: a folded seat\'s value at a two-seat all-in is the enumeration, its own mass 0 included', () => {
  const C = 4;
  const snapshot = modelSnapshot(p2IndependentModel(independentInput(C, 13)));
  const model = independentModel(snapshot, null, { icm: true });
  const shape = { stacks: [1500, 2000, 2500, 1800], ante: 100, prizes: [5000, 3000, 2000] };
  const { spec, tables } = pushfold(shape);
  const tree = buildTree(spec, tables);
  // seat 0 always folds: every end has it folded; seat 1 always shoves and seat 2 always folds, so the two-seat
  // all-in "0f 1a 2f 3c" carries the folded seats 0 and 2; seat 0's class 0 never folds at its own node in the second
  // profile (its fold edge has own mass 0 for that class)
  const node0 = tree.nodes.find((node) => node.seat === 0 && node.history === '');
  const end = tree.terminals.find((t) => t.history === '0f 1a 2f 3c');
  assert.ok(node0 !== undefined && end !== undefined && end.kind === 'allin' && end.inSeats.join() === '1,3');
  const ref = createReference(tree, C, independentTuples(model.m, 4), { nets: p2Nets(p2SpecOf(shape, { maxIn: 3 }), independentOutcomes(snapshot, 4)) });
  // (implementation review r1) the third profile pins every seat on the way to "0f 1a 2f 3c" and seat 0 never folds, for any
  // class: its own fold mass is 0, and its fold edge still has the enumeration's (nonzero) counterfactual value
  const isolated = (node, c, i) => {
    if (node.seat === 0 && node.history === '') return Number(i === 1);
    if (node.history === '0f') return Number(i === 1);
    if (node.history === '0f 1a') return Number(i === 0);
    if (node.history === '0f 1a 2f') return Number(i === 1);
    return undefined;
  };
  const fold0 = node0.edge0 * C;
  // (implementation review r3) seat 2's fold edge on the way to "0f 1a 2f 3c" too: with seat 0's it pins both outcome masses
  const node2 = tree.nodes.find((node) => node.seat === 2 && node.history === '0f 1a');
  assert.ok(node2 !== undefined && node2.actions[0] === 'f');
  const fold2 = node2.edge0 * C;
  const ownFoldMass = (strategy) => model.m.reduce((s, m, c) => s + m * strategy[fold0 + c], 0);
  // (implementation review r4) every seat pinned on the way to "0f 1a 2f 3c" and both folds taken: seat 0's and seat 2's fold edges are
  // reached and lead to that end alone, so each is that end's value to its seat — two measurements of its two outcome masses
  const both = (node, c, i) => {
    if (node.seat === 0 && node.history === '') return Number(i === 0);
    if (node.history === '0f') return Number(i === 1);
    if (node.history === '0f 1a') return Number(i === 0);
    if (node.history === '0f 1a 2f') return Number(i === 1);
    return undefined;
  };
  for (const [name, pin] of [
    ['seat 0 folds', (node, c, i) => (node.seat === 0 ? Number(i === 0) : node.seat === 1 && node.history === '0f' ? Number(i === 1) : undefined)],
    ['seat 0 class 0 never folds', (node, c, i) => (node.seat === 0 ? Number(i === (c === 0 ? 1 : 0)) : undefined)],
    ['seat 0 never folds, the way to "0f 1a 2f 3c" pinned', isolated],
    ['seats 0 and 2 fold, the way to "0f 1a 2f 3c" pinned', both],
  ]) {
    const strategy = profileOf(tree, C, pin);
    const got = evaluateProfile(spec, tables, model, strategy, { exact: true });
    const want = ref.actionValues(strategy);
    if (pin === both) {
      const ownMass = (at) => model.m.reduce((sum, m, c) => sum + m * strategy[at + c], 0);
      assert.ok(ownMass(fold0) > 0.99 && ownMass(fold2) > 0.99, `${name}: both folds taken`);
      for (const at of [fold0, fold2]) assert.ok(Math.max(...want.slice(at, at + C).map(Math.abs)) > 1e-6, `${name}: a value to compare`);
    }
    if (pin === isolated) {
      assert.equal(ownFoldMass(strategy), 0, `${name}: seat 0's own fold mass`);
      assert.ok(Math.max(...want.slice(fold0, fold0 + C).map(Math.abs)) > 1e-6, `${name}: a counterfactual value to compare`);
    }
    // (implementation review r3) DESIGN §13.10 O15's 1e-12, in chips, on the two folded seats' fold edges and every edge (measured
    // at most 4.3e-14, 2.2e-14 and 8.2e-14): the masses' differences move these values by the hundreds of chips their outcomes' values
    // differ by, so a mass off by 1e-12 is a value off by about 1e-10
    for (const [who, at] of [['seat 0', fold0], ['seat 2', fold2]]) {
      const diff = maxDiff(got.edgeValues.subarray(at, at + C), want.slice(at, at + C));
      assert.ok(diff <= 1e-12, `${name}: ${who}'s fold edge ${diff}`);
    }
    assert.ok(maxDiff(got.edgeValues, want) <= 1e-12, `${name}: every edge ${maxDiff(got.edgeValues, want)}`);
  }
  // The outcome masses of "0f 1a 2f 3c" (lower seat wins, tie; the higher seat's win is the anchor): in the first profile both
  // folded seats, 0 and 2, reach it, and their fold edges' values are q x (sum over the two outcomes of M_o x (V[o] - V[anchor])
  // + M x V[anchor]); with the two seats' differences independent, those two values equal to the enumeration's pin both masses.
  const V = valueTable(tree, spec.utility.prizes)[tree.terminals.indexOf(end)];
  const n = spec.seats;
  const d = (o, s) => V.V[o * n + s] - V.V[2 * n + s];
  assert.equal(V.O, 3);
  assert.ok(Math.abs(d(0, 0) * d(1, 2) - d(1, 0) * d(0, 2)) > 1e-6, 'the folded seats\' differences are independent');
});

// --- O16: the folded seat of the three-seat joint model

test('O16 (1): joint three seats: the folded seat\'s value at a two-seat flop end and a two-seat all-in is the enumeration', () => {
  const C = 3;
  // an asymmetric joint source (seat-dependent weights) and three different stacks
  const bundle = syntheticBundle(C, 41, { tripleWeight: (a, b, c) => 1 + a + 2 * b * b + 3 * c + (a === b ? 1 : 0) });
  const model = jointModel(3, bundle, null, { icm: true });
  const stacks = [1500, 3000, 2200];
  const prizes = [5000, 3000, 2000];
  const { spec, tables } = icmSpec({ stacks, prizes, eqr: syntheticEqr(C, 6) });
  const tree = buildTree(spec, tables);
  const root = tree.nodes.find((node) => node.seat === 0 && node.history === '');
  const fold = root.edge0;
  assert.equal(root.actions[0], 'f');
  const ref = createReference(tree, C, jointTuples(model, 3), jointReference(bundle, 3, tables.eqr, prizes));
  const values = valueTable(tree, prizes);
  for (const [kind, sbAction, bbAction] of [['flop', 'l', 'k'], ['allin', 'a', 'c']]) {
    // after seat 0's fold the small blind takes sbAction and the big blind bbAction: one end
    const pin = (node, c, i) => {
      if (node.history === '0f') return Number(node.actions[i] === sbAction);
      if (node.history === `0f 1${sbAction}`) return Number(node.actions[i] === bbAction);
      return undefined;
    };
    const end = tree.terminals.find((t) => t.history === `0f 1${sbAction} 2${bbAction}`);
    assert.ok(end !== undefined && end.kind === kind && end.inSeats.join() === '1,2', `the end of ${kind}`);
    const row = values[end.index];
    // the folded seat's utility differs with the winner (the lower seat wins: outcome 0; the higher: the last)
    assert.notEqual(row.V[0 * 3 + 0], row.V[(row.O - 1) * 3 + 0], `${kind}: the folded seat's value depends on who wins`);
    const strategy = profileOf(tree, C, pin);
    const got = evaluateProfile(spec, tables, model, strategy, { exact: true });
    const want = ref.actionValues(strategy);
    // (implementation review r2: the design's 1e-12 on the values themselves, in chips; measured below 1e-13)
    const dk = maxDiff(got.edgeValues.subarray(fold * C, fold * C + C), want.slice(fold * C, fold * C + C));
    assert.ok(dk <= 1e-12, `${kind}: the fold edge differs by ${dk}`);
    assert.ok(maxDiff(got.edgeValues, want) <= TOL, `${kind}: every edge`);
  }
});

test('O16 (2): the share contraction\'s cache tells two share matrices of the same seats and row apart', () => {
  const C = 3;
  const model = jointModel(3, syntheticBundle(C, 41), null, { icm: true });
  const { spec, tables } = icmSpec({ stacks: [1500, 3000, 2200], prizes: [5000, 3000, 2000] });
  const prep = prepareSolve(spec, tables, model, { exact: true });
  const root = createPart(prep.shared, -1);
  const strategy = profileOf(prep.tree, C);
  root.edgeList.forEach((e, le) => root.average.set(strategy.subarray(e * C, e * C + C), le * C));
  root.forward(root.average, null);
  const one = Float64Array.from({ length: C * C }, (_, i) => 0.2 + 0.05 * i);
  const two = Float64Array.from({ length: C * C }, (_, i) => 0.9 - 0.07 * i);
  const a = Float64Array.from(root.contractShare(one, 'one', 0, 0, 1));
  const b = Float64Array.from(root.contractShare(two, 'two', 0, 0, 1));
  assert.ok(a.some((x) => x > 0), 'the contraction has positive cells');
  assert.ok(maxDiff(a, b) > 1e-6, 'two share matrices are two contractions');
  assert.deepEqual([...root.contractShare(one, 'one', 0, 0, 1)], [...a], 'the same matrix is the cached contraction');
});

// --- O17: the ordering rows, not the chip shares

test('O17: the same chip shares with other ordering rows give the forced-fold BB another ICM value (DESIGN §5.4-5)', () => {
  const shape = { stacks: [1500, 1500, 1500, 1500], ante: 100, prizes: [5000, 3000, 2000] };
  const { spec, tables } = pushfold(shape);
  const tree = buildTree(spec, tables);
  const allTied = WEAK_ORDERINGS.findIndex((r) => r.every((x) => x === 0));
  const strict = WEAK_ORDERINGS.map((r, o) => (new Set(r).size === 3 ? o : -1)).filter((o) => o >= 0);
  assert.equal(strict.length, 6);
  const inputOf = (row) => ({ classes: 1, weight: [1], pair: Float64Array.of(0.45, 0.1, 0.45), triple: Float64Array.from(row) });
  const tied = new Array(13).fill(0);
  tied[allTied] = 1;
  const six = new Array(13).fill(0);
  for (const o of strict) six[o] = 1 / 6;
  // seat 0 shoves, seats 1 and 2 call: "0a 1c 2c", the BB forced to fold, with probability 1
  const strategy = profileOf(tree, 1, (node, c, i) => Number(i === node.actions.length - 1));
  const p2Spec = p2SpecOf(shape, { maxIn: 3 });
  const game = buildGame(p2Spec);
  const bits = game.terminals.find((x) => x.inMask === 0b0111).bits;
  const results = [];
  for (const row of [tied, six]) {
    const snapshot = modelSnapshot(p2IndependentModel(inputOf(row)));
    const model = independentModel(snapshot, null, { icm: true });
    const chipModel = independentModel(snapshot);
    const got = evaluateProfile(spec, tables, model, strategy, { exact: true });
    // P2's payoffOf of the end with the row's outcomes
    let want = 0;
    WEAK_ORDERINGS.forEach((ranks, o) => {
      if (row[o] === 0) return;
      want += row[o] * payoffOf(game, p2Spec.utility, bits, [...ranks, 3])[3];
    });
    assert.ok(Math.abs(got.ev[3] - want / BB) <= 1e-9, `BB ${got.ev[3]} against P2 ${want / BB}`);
    results.push({ ev: got.ev[3], chipS: chipModel.S, chipQ: chipModel.Q });
  }
  assert.deepEqual([...results[0].chipS], [...results[1].chipS], 'the chip shares are the same');
  assert.deepEqual([...results[0].chipQ], [...results[1].chipQ], 'the chip Q is the same');
  // §5.4-5: about -135.26 chips when the three tie, +560 chips with one winner (the BB second)
  assert.ok(Math.abs(results[0].ev * BB - -135.26) < 0.01, `all tied: ${results[0].ev * BB}`);
  assert.ok(Math.abs(results[1].ev * BB - 560) < 0.01, `strict orders: ${results[1].ev * BB}`);
});
