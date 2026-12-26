// B1 of #498 PR-A (DESIGN §3.2, §4.10, coordinator rulings J7): the preflop solver of the pushfold shape is P2's
// push/fold solver. The test runs P2's own functions (training/pushfold/, not a copy) on the same input.
//
// Two tiers (J7). On inputs without exact indifference the average strategy and the gains agree to 1e-9 at the same
// iteration, within a count of iterations set for each fixture. On inputs where a seat's two actions have exactly the
// same value P2's answer is set by the rounding of its sums; there both reach the gain target, the EVs agree within it,
// and the decision that is not indifferent agrees to 1e-9 — the indifferent decision's frequency is not asserted.
//
// The count (J7 ruling A). DCFR can grow a rounding-sized change of the input: on some inputs P2 against P2 on the
// same source with every weight moved by a relative 1e-15 differs by more than 1e-9 after a few hundred iterations, and
// then two exact implementations differ by as much. Each fixture runs a set count (a gain target no solve reaches) well
// before that iteration and asserts 1e-9 and the same converged and iterations only up to it; beside each fixture are
// the curves measured to 3000 iterations: `self` is P2 against the nudged P2 at the count, `p5` is P5 against P2 at the
// count, each with the first iteration past 1e-9 ("never": not through 3000). The margin check (P2 against the nudged
// P2 at the count at most MARGIN) breaks first if a later change moves the amplification earlier. Each fixture also
// runs at the products' default target (0.009, at most P2's lab limit), where both stop at the same check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

import { resolveSpec } from '../training/preflop-solver/spec.js';
import { createPreflopSolver, familiesOf } from '../training/preflop-solver/solver.js';
import { independentModel, jointModel } from '../training/preflop-solver/model.js';
import { createSolver } from '../training/pushfold/pf-solver.js';
import { createIndependentSolver } from '../training/pushfold/pf-indep.js';
import { independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import { pairSource } from '../training/pushfold/pf-source.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { buildGame } from '../training/pushfold/pf-game.js';
import { PAIR_RANKS, expectedNet } from './helpers/pushfold-fixtures.mjs';
import { independentInput, syntheticBundle } from './helpers/preflop-sources.mjs';
import {
  compareWithP2, describeDivergence, firstDivergence, nodeMap, solveBoth,
} from './helpers/preflop-p2.mjs';

const TOL = 1e-9;
const pairBytes = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
const pairSha = createHash('sha256').update(pairBytes).digest('hex');
const realPair = pairSource(openAllin2(pairBytes, pairSha));

// `gainTarget` left out is both solvers' default (0.009): they stop at the first check that reaches it
// `stacks` (a stack per seat, #498 PR-B2a) or `stack` (every seat)
const stacksOf = ({ seats, stack, stacks }) => (stacks === undefined ? new Array(seats).fill(stack) : [...stacks]);
const specOf = ({ seats, stack, stacks, ante = 0, cap, maxIterations, gainTarget }) => resolveSpec({
  schema: 1, seats, stacks: stacksOf({ seats, stack, stacks }), ante, tree: { shape: 'pushfold', caps: new Array(4).fill(cap ?? Math.min(seats, 3)) }, maxIterations,
  ...(gainTarget === undefined ? {} : { gainTarget }),
});
const p2SpecOf = ({ seats, stack, stacks, ante = 0, maxIterations, gainTarget }, extra = {}) => ({
  players: seats, sb: 50, bb: 100, ante, stacks: stacksOf({ seats, stack, stacks }), maxIterations, ...(gainTarget === undefined ? {} : { gainTarget }), ...extra,
});

function assertTight(label, run) {
  const { diff, divergence, result, p2Result } = run;
  const where = `${label}: ${describeDivergence(divergence)}; worst ${JSON.stringify(diff.worst)}`;
  assert.deepEqual(diff.missing, [], `${label}: every P2 node has a preflop node and the other way round`);
  assert.ok(diff.strategy <= TOL, `${label}: average strategy differs by ${diff.strategy}. ${where}`);
  assert.ok(diff.gains <= TOL, `${label}: gains differ by ${diff.gains}. ${where}`);
  assert.equal(result.converged, p2Result.converged, `${label}: converged`);
  assert.equal(result.iterations, p2Result.iterations, `${label}: iterations`);
}

// --- the input's own rounding amplification (coordinator ruling J7 A)

/** A gain target no solve reaches: every iteration up to the count is run. */
const FORCED = 1e-12;
/** P2 against the nudged P2 at a fixture's count: two orders below 1e-9. */
const MARGIN = 1e-11;
/** The same source with every weight moved by a relative NUDGE (a rounding-sized change of the input). */
const NUDGE = 1e-15;
const nudged = (source) => {
  const out = Object.create(source);
  out.weight = (a, b, c = 0) => source.weight(a, b, c) * (1 + NUDGE * (1 + ((a * 7 + b * 3 + c) % 5)));
  return out;
};
/**
 * The independent model's input with every number moved by a relative NUDGE. P2's model rounds the triple rows to
 * Float32, which can drop their change; the weights and the pair rows keep theirs.
 */
const nudgedInput = (input) => {
  const move = (values, k) => Float64Array.from(values, (v, i) => v * (1 + NUDGE * (1 + ((i * 7 + k) % 5))));
  return {
    ...input, weight: Array.from(input.weight, (v, i) => v * (1 + NUDGE * (1 + (i % 5)))), pair: move(input.pair, 1), triple: move(input.triple, 2),
  };
};

/** The largest difference of two P2 results' averages and where: { strategy, key, cls }. */
function p2Gap(left, right, C) {
  const byKey = new Map(right.nodes.map((node) => [node.key, node.act]));
  if (byKey.size !== left.nodes.length) return { strategy: Infinity, key: 'the node lists differ' };
  let strategy = 0;
  let at = null;
  for (const node of left.nodes) {
    const other = byKey.get(node.key);
    if (other === undefined) return { strategy: Infinity, key: node.key };
    for (let c = 0; c < C; c += 1) {
      const d = Math.abs(node.act[c] - other[c]);
      // NaN (either side) is no agreement: it would pass every `<=` and fail none
      if (!(d <= strategy)) { strategy = Number.isNaN(d) ? Infinity : d; at = { key: node.key, cls: c }; }
      if (strategy === Infinity) return { strategy, ...at };
    }
  }
  return { strategy, ...at };
}

const p2After = (makeP2, shape, t, extra = {}) => {
  const p2 = makeP2(p2SpecOf({ ...shape, maxIterations: t }, extra));
  p2.step(t);
  const result = p2.result();
  assert.equal(result.iterations, t, `the nudged P2 runs every iteration up to ${t}`);
  return result;
};

/**
 * One fixture (J7 A): at `count` forced iterations P5 and P2 agree to 1e-9 with the same converged and iterations and
 * P2 against the nudged P2 stays within MARGIN; at the default target (at most P2's lab limit: 500 iterations up to
 * three seats, 100 above) both stop at the same check and agree to 1e-9.
 */
function assertFixture(label, {
  shape, count, model, makeP2, makeNudged, C, p2Extra = {},
}) {
  const forced = { ...shape, gainTarget: FORCED, maxIterations: count };
  const atCount = specOf(forced);
  const run = solveBoth({
    spec: atCount.spec, tables: atCount.tables, model, p2Spec: p2SpecOf(forced, p2Extra), makeP2,
  });
  assertTight(`${label}, ${count} iterations`, run);
  assert.equal(run.result.iterations, count, `${label}: every iteration up to ${count} is run`);
  const self = p2Gap(run.p2Result, p2After(makeNudged, forced, count, p2Extra), C).strategy;
  assert.ok(self <= MARGIN, `${label}: P2 against the nudged P2 is ${self} at ${count}: the margin before 1e-9 is gone`);
  const lab = { ...shape, maxIterations: shape.seats <= 3 ? 500 : 100 };
  const atDefault = specOf(lab);
  assertTight(`${label}, default target`, solveBoth({
    spec: atDefault.spec, tables: atDefault.tables, model, p2Spec: p2SpecOf(lab, p2Extra), makeP2,
  }));
}

test('B1 tight: two seats on the real pair table, 15/20/25 BB with and without an ante, agree with P2 to 1e-9', () => {
  const model = jointModel(2, { pair: realPair }, { pair: pairSha });
  const makeP2 = (s) => createSolver(s, realPair);
  const makeNudged = (s) => createSolver(s, nudged(realPair));
  // [stack, ante, count]: self, p5 at the count (first past 1e-9); both products stop converged at 25 (J7 A, item 3)
  for (const [stack, ante, count] of [
    [1500, 0, 500], // self 7.3e-14 (never), p5 7.4e-14 (never)
    [1500, 100, 500], // self 5.8e-14 (never), p5 6.4e-14 (never)
    [2000, 0, 500], // self 9.9e-13 (never), p5 2.8e-13 (never)
    [2000, 100, 500], // self 1.2e-13 (never), p5 1.0e-13 (never)
    [2500, 0, 500], // self 1.4e-14 (never), p5 4.1e-15 (never)
    [2500, 100, 500], // self 3.0e-15 (never), p5 3.4e-16 (never)
  ]) {
    assertFixture(`2 seats ${stack / 100} BB ante ${ante}`, {
      shape: { seats: 2, stack, ante }, count, model, makeP2, makeNudged, C: 169,
    });
  }
});

test('B1 tight: two seats on a synthetic source agree with P2 to 1e-9', () => {
  const { pair } = syntheticBundle(6, 21);
  const model = jointModel(2, { pair });
  // [stack, ante, count]: self, p5 at the count (first past 1e-9); default stops 25, 25, 50
  for (const [stack, ante, count] of [
    [1500, 0, 500], // self 2.8e-16 (never), p5 5.6e-17 (never)
    [2000, 50, 500], // self 3.2e-15 (never), p5 1.2e-15 (never)
    [2500, 100, 500], // self 6.8e-15 (never), p5 1.8e-15 (never)
  ]) {
    assertFixture(`synthetic 2 seats ${stack / 100} BB ante ${ante}`, {
      shape: { seats: 2, stack, ante }, count, model, makeP2: (s) => createSolver(s, pair), makeNudged: (s) => createSolver(s, nudged(pair)), C: 6,
    });
  }
});

test('B1 amplification (J7): a three-seat input grows rounding by itself; P5 and P2 agree to 1e-9 through 250 iterations, and at 500 both differences pass 1e-9 at one information set', () => {
  // measured (J7 curves): P2 against P2 on the nudged source differs by 2.1e-13 at 250 iterations, first passes 1e-9 at
  // 374 and is 2.4e-5 at 500; P5 against P2 differs by 6.7e-12 at 250, first passes 1e-9 at 322 and is 5.8e-5 at 500,
  // every time at the third seat's call after two all-ins (2:11) of class 2. The two action values there differ by at
  // least 0.0037 chips over the trace: no exact indifference. The default stops are 25.
  const C = 4;
  const bundle = syntheticBundle(C, 52);
  const model = jointModel(3, bundle);
  const makeP2 = (s) => createSolver(s, bundle.triple);
  const makeNudged = (s) => createSolver(s, nudged(bundle.triple));
  const shape = { seats: 3, stack: 2000, ante: 93 };
  assertFixture('seed 52', {
    shape, count: 250, model, makeP2, makeNudged, C,
  });
  // at 500 iterations: the same size and place from P2's own input, so P5's difference is the input's, not P5's
  const long = { ...shape, gainTarget: FORCED, maxIterations: 500 };
  const at500 = specOf(long);
  const solver = createPreflopSolver(at500.spec, at500.tables, model, { exact: true });
  solver.step(500);
  const p2 = p2After(makeP2, long, 500);
  const p5Gap = compareWithP2(solver.tree, solver.result(), p2);
  const selfGap = p2Gap(p2, p2After(makeNudged, long, 500), C);
  assert.ok(p5Gap.strategy > 1e-9 && selfGap.strategy > 1e-9, `P5 ${p5Gap.strategy}, P2 nudged ${selfGap.strategy}`);
  const ratio = p5Gap.strategy / selfGap.strategy;
  assert.ok(ratio >= 1e-2 && ratio <= 1e2, `ratio ${ratio}`);
  assert.deepEqual([p5Gap.worst.key, p5Gap.worst.cls], [selfGap.key, selfGap.cls]);
});

test('B1 comparison: a wrong fold probability, a NaN in either action and a NaN gain are differences', () => {
  const { pair } = syntheticBundle(6, 21);
  const shape = { seats: 2, stack: 1500, maxIterations: 50 };
  const { spec, tables } = specOf(shape);
  const run = solveBoth({
    spec, tables, model: jointModel(2, { pair }), p2Spec: p2SpecOf(shape), makeP2: (s) => createSolver(s, pair),
  });
  assert.ok(run.diff.strategy <= TOL && run.diff.gains <= TOL);
  const C = run.result.strategy.length / run.solver.tree.edges;
  const [first] = nodeMap(run.solver.tree);
  const changed = (edit) => {
    const result = { ...run.result, strategy: Float64Array.from(run.result.strategy), gains: [...run.result.gains] };
    edit(result);
    return compareWithP2(run.solver.tree, result, run.p2Result);
  };
  assert.ok(changed((r) => { r.strategy[first.foldEdge * C] += 1e-6; }).strategy > TOL, 'the fold probability');
  assert.equal(changed((r) => { r.strategy[first.inEdge * C] = Number.NaN; }).strategy, Infinity, 'a NaN in action');
  assert.equal(changed((r) => { r.strategy[first.foldEdge * C] = Number.NaN; }).strategy, Infinity, 'a NaN fold');
  assert.equal(changed((r) => { r.gains[1] = Number.NaN; }).gains, Infinity, 'a NaN gain');
  // the class count is P2's: a strategy with a class left out, no strategy, or a P2 row of another length is no match
  const compare = (result, p2 = run.p2Result) => compareWithP2(run.solver.tree, result, p2);
  const withoutLast = Float64Array.from(run.result.strategy.filter((_, i) => i % C !== C - 1));
  assert.equal(compare({ ...run.result, strategy: withoutLast }).strategy, Infinity, 'a class left out');
  assert.equal(compare({ ...run.result, strategy: new Float64Array(0) }).strategy, Infinity, 'no strategy');
  const shortRow = { ...run.p2Result, nodes: run.p2Result.nodes.map((node, k) => (k === 0 ? { ...node, act: node.act.slice(1) } : node)) };
  assert.equal(compare(run.result, shortRow).strategy, Infinity, 'a P2 row of another length');
});

test('B1 tight: three seats on a synthetic bundle (Q differs from e, an all-in after a fold) agree with P2 to 1e-9', () => {
  const bundle = syntheticBundle(5, 33);
  const model = jointModel(3, bundle);
  const C = 5;
  // the side-pot share of a and b with c's cards removed is not their pair equity, and moves with c
  const qOf = (a, b, c) => model.WQ01[(a * C + b) * C + c] / model.W3[(a * C + b) * C + c];
  assert.ok(Math.abs(qOf(1, 3, 0) - model.pairE[1 * C + 3]) > 1e-3, 'Q(1,3|0) differs from e(1,3)');
  assert.ok(Math.abs(qOf(1, 3, 0) - qOf(1, 3, 4)) > 1e-3, 'Q(1,3|c) changes with c');
  // [stack, ante, count]: self, p5 at the count (first past 1e-9); default stops 25
  for (const [stack, ante, count] of [
    [1500, 0, 500], // self 2.7e-14 (never), p5 8.4e-14 (never)
    [2000, 100, 500], // self 0 (never), p5 0 (never)
    [2500, 0, 500], // self 3.8e-13 (never), p5 5.5e-13 (never)
    [2500, 30, 500], // self 8.4e-14 (never), p5 1.2e-13 (never)
  ]) {
    // an end state with one seat folded and two all-in is part of each comparison
    const { spec, tables } = specOf({ seats: 3, stack, ante, maxIterations: 1 });
    assert.ok(createPreflopSolver(spec, tables, model).tree.terminals.some((t) => t.kind === 'allin' && t.inSeats.length === 2), `${stack} ante ${ante}: one folded, two all-in`);
    assertFixture(`synthetic 3 seats ${stack / 100} BB ante ${ante}`, {
      shape: { seats: 3, stack, ante }, count, model, makeP2: (s) => createSolver(s, bundle.triple), makeNudged: (s) => createSolver(s, nudged(bundle.triple)), C,
    });
  }
});

// --- #498 PR-B2a (DESIGN §12.4): a stack per seat. P2 takes a stack per seat; the pushfold shape of the tree v2 is
// its game, and three seats of different stacks make side pots of two seats (the family Q) at equal stacks never seen.

test('B2a tight: two seats of different stacks on the real pair table agree with P2 to 1e-9', () => {
  const model = jointModel(2, { pair: realPair }, { pair: pairSha });
  const makeP2 = (s) => createSolver(s, realPair);
  const makeNudged = (s) => createSolver(s, nudged(realPair));
  // [stacks, ante, count]: self, p5 at the count (first past 1e-9); default stops 25, 25
  for (const [stacks, ante, count] of [
    [[1500, 2500], 0, 500], // self 7.3e-14 (never), p5 7.4e-14 (never)
    [[2500, 1600], 100, 500], // self 9.7e-14 (never), p5 2.2e-14 (never)
  ]) {
    assertFixture(`2 seats ${stacks.map((x) => x / 100).join('/')} BB ante ${ante}`, {
      shape: { seats: 2, stacks, ante }, count, model, makeP2, makeNudged, C: 169,
    });
  }
});

test('B2a tight: three seats of different stacks on a synthetic bundle (side pots of two seats: Q) agree with P2 to 1e-9', () => {
  const bundle = syntheticBundle(5, 33);
  const model = jointModel(3, bundle);
  // [stacks, ante, count]: self, p5 at the count (first past 1e-9); default stops 25, 25
  for (const [stacks, ante, count] of [
    [[1600, 2500, 1500], 0, 500], // self 1.6e-14 (never), p5 5.4e-14 (never)
    [[2500, 1500, 2000], 100, 500], // self 2.6e-22 (never), p5 4.2e-22 (never)
  ]) {
    const { spec, tables } = specOf({ seats: 3, stacks, ante, maxIterations: 1 });
    const tree = createPreflopSolver(spec, tables, model).tree;
    // an all-in of three with a side pot of two: three seats in, their live contributions not all equal (the family Q)
    assert.ok(tree.terminals.some((t) => t.kind === 'allin' && t.inSeats.length === 3 && new Set(t.inSeats.map((seat) => t.live[seat])).size > 1),
      `${stacks}: a three-seat all-in with a side pot`);
    assert.deepEqual(familiesOf(tree), { S: true, Q: true }, `${stacks}: the main pot of three and the side pot of two`);
    assertFixture(`synthetic 3 seats ${stacks.map((x) => x / 100).join('/')} BB ante ${ante}`, {
      shape: { seats: 3, stacks, ante }, count, model, makeP2: (s) => createSolver(s, bundle.triple), makeNudged: (s) => createSolver(s, nudged(bundle.triple)), C: 5,
    });
  }
});

test('B2a tight: four, six and nine seats of different stacks on the independent model agree with P2 (maxIn = caps) to 1e-9', () => {
  const input = independentInput(4, 41);
  const p2Model = p2IndependentModel(input);
  const p2Nudged = p2IndependentModel(nudgedInput(input));
  const model = independentModel(modelSnapshot(p2Model));
  // [stacks, cap, ante, count]: self, p5 at the count (first past 1e-9); default stops 25, 25, 50
  for (const [stacks, cap, ante, count] of [
    [[2500, 1500, 2000, 1800], 3, 100, 500], // self 1.3e-13 (never), p5 1.8e-13 (never)
    [[1500, 2500, 1700, 2500, 2000, 1600], 3, 0, 500], // self 1.6e-15 (never), p5 2.3e-15 (never)
    [[2000, 1500, 2500, 1600, 2500, 1800, 1500, 2200, 1900], 2, 100, 200], // self 8.4e-14 (never), p5 1.8e-14 (never)
  ]) {
    assertFixture(`${stacks.length} seats ${stacks.map((x) => x / 100).join('/')} BB cap ${cap} ante ${ante}`, {
      shape: {
        seats: stacks.length, stacks, ante, cap,
      },
      count,
      model,
      makeP2: (s) => createIndependentSolver(s, p2Model),
      makeNudged: (s) => createIndependentSolver(s, p2Nudged),
      C: 4,
      p2Extra: { maxIn: cap },
    });
  }
});

test('B1 tight: four, six and nine seats of the independent model agree with P2 (maxIn = caps) to 1e-9', () => {
  const input = independentInput(4, 41);
  const p2Model = p2IndependentModel(input);
  const p2Nudged = p2IndependentModel(nudgedInput(input));
  const snapshot = modelSnapshot(p2Model);
  // the snapshot keeps P2's Float32 rows over their largest entry: a scale that is not 1
  assert.ok(Array.from(snapshot.triple.scale).some((x) => x !== 0 && Math.abs(x - 1) > 1e-6));
  const model = independentModel(snapshot);
  // [seats, cap, stack, ante, count]: self, p5 at the count (first past 1e-9); default stops 25, 100, 25, 25, 25, 50
  for (const [seats, cap, stack, ante, count] of [
    [4, 3, 1500, 0, 500], // self 5.4e-14 (never), p5 7.0e-14 (never)
    [4, 2, 2000, 100, 500], // self 5.0e-16 (never), p5 1.1e-15 (never)
    [6, 3, 2000, 100, 500], // self 2.4e-16 (never), p5 7.8e-14 (never)
    [6, 2, 2500, 0, 500], // self 4.9e-21 (never), p5 4.9e-21 (never)
    [9, 3, 1500, 100, 500], // self 3.3e-17 (never), p5 4.5e-17 (never)
    // self 1.4e-13 (308), p5 1.5e-14 (333): the input amplifies at the eighth seat's call after the seventh seat's
    // all-in (7:0000000) of class 1, self 1.3e-11 at 250 and 3.3e-4 at 500, p5 1.4e-12 at 250 and 2.9e-4 at 500
    [9, 2, 2000, 0, 200],
  ]) {
    assertFixture(`${seats} seats cap ${cap} ${stack / 100} BB ante ${ante}`, {
      shape: {
        seats, stack, ante, cap,
      },
      count,
      model,
      makeP2: (s) => createIndependentSolver(s, p2Model),
      makeNudged: (s) => createIndependentSolver(s, p2Nudged),
      C: 4,
      p2Extra: { maxIn: cap },
    });
  }
});

test('B1 stop: one class that always ties stops converged at the first check, as P2 does', () => {
  const tie = {
    players: 2, classes: 1, rankVectors: PAIR_RANKS, cardModel: 'toy', stdErrBound: 0, weight: () => 1, outcomes: () => [0, 1, 0],
  };
  const shape = { seats: 2, stack: 1500, maxIterations: 25 };
  const { spec, tables } = specOf(shape);
  const solver = createPreflopSolver(spec, tables, jointModel(2, { pair: tie }));
  assert.deepEqual(solver.step(1000), { iterations: 25, done: true, converged: true });
  const p2 = createSolver(p2SpecOf(shape), tie);
  assert.deepEqual(p2.step(1000), { iterations: 25, done: true, converged: true });
  assert.equal(solver.result().converged, p2.result().converged);
});

test('B1 diagnostic: a changed action value is reported with its iteration, seat, history, class and value gap', () => {
  const { pair } = syntheticBundle(3, 5);
  const shape = { seats: 2, stack: 2000, maxIterations: 30 };
  const { spec, tables } = specOf(shape);
  const traces = [];
  const solver = createPreflopSolver(spec, tables, jointModel(2, { pair }), { exact: true, trace: (x) => traces.push(x) });
  solver.step(30);
  const C = 3;
  const map = nodeMap(solver.tree);
  const bb = map.find((x) => x.seat === 1);
  // a forged trace: at iteration 7 the big blind's weakest class calls with sigma 1 and its call is worth 12.5 more
  const forged = traces.map((x) => ({ ...x, sigma: Float64Array.from(x.sigma), values: Float64Array.from(x.values) }));
  assert.ok(forged[6].sigma[bb.inEdge * C] < 0.5, 'the weakest class mostly folds there');
  forged[6].sigma[bb.inEdge * C] = 1;
  forged[6].sigma[bb.foldEdge * C] = 0;
  forged[6].values[bb.inEdge * C] = forged[6].values[bb.foldEdge * C] + 12.5;
  const p2At = (t) => {
    const fresh = createSolver(p2SpecOf({ ...shape, maxIterations: t }), pair);
    fresh.step(t);
    return new Map(fresh.result().nodes.map((node) => [node.key, node.act]));
  };
  assert.equal(firstDivergence({ tree: solver.tree, traces, p2At }), null, 'the true trace follows P2');
  const d = firstDivergence({ tree: solver.tree, traces: forged, p2At });
  assert.ok(d !== null);
  assert.equal(d.iteration, 7);
  assert.equal(d.seat, 1);
  assert.equal(d.history, bb.history);
  assert.equal(d.cls, 0);
  assert.equal(d.valueGap, 12.5);
  assert.match(describeDivergence(d), /iteration 7: seat 1 history "0a" class 0/);
});

// --- the weak tier: exactly indifferent inputs (J7)

const indifferentSource = (row) => ({
  players: 2, classes: 2, rankVectors: PAIR_RANKS, cardModel: 'toy', stdErrBound: 0,
  // the small blind holds class 0 and the big blind class 1: one deal
  weight: (a, b) => (a === 0 && b === 1 ? 1 : 0),
  outcomes: (a, b) => {
    if (!(a === 0 && b === 1)) throw new RangeError('not dealt');
    return row;
  },
});

/** P2's EV of each seat in BB from its own average strategy, enumerated with buildGame and settle. */
function p2Ev(p2Spec, source, p2Result) {
  const game = buildGame(p2Spec);
  const acts = Object.fromEntries(p2Result.nodes.map((node) => [node.key, node.act]));
  return [0, 1].map((seat) => {
    const { total, weights } = expectedNet(game, source, acts, seat);
    return total / weights / p2Spec.bb;
  });
}

function weakCase(stack, row) {
  const shape = { seats: 2, stack, maxIterations: 3000 };
  const { spec, tables } = specOf(shape);
  const source = indifferentSource(row);
  const solver = createPreflopSolver(spec, tables, jointModel(2, { pair: source }), { exact: true });
  solver.step(3000);
  const result = solver.result();
  const p2 = createSolver(p2SpecOf(shape), source);
  p2.step(3000);
  const p2Result = p2.result();
  // 1. both reach the gain target
  assert.equal(result.converged, true);
  assert.equal(p2Result.converged, true);
  // 2. the EVs agree within the gain target
  const ev2 = p2Ev(p2SpecOf(shape), source, p2Result);
  for (let seat = 0; seat < 2; seat += 1) assert.ok(Math.abs(result.ev[seat] - ev2[seat]) <= spec.gainTarget, `seat ${seat} EV ${result.ev[seat]} vs P2 ${ev2[seat]}`);
  // 3. the small blind's all-in (not indifferent) agrees to 1e-9
  const sb = nodeMap(solver.tree).find((x) => x.seat === 0);
  const p2Sb = p2Result.nodes.find((node) => node.seat === 0);
  assert.ok(Math.abs(result.strategy[sb.inEdge * 2 + 0] - p2Sb.act[0]) <= TOL);
}

test('B1 weak tier, the big blind call frequency is not asserted: 20 BB, the call is worth exactly the fold', () => {
  const row = [0.525, 0, 0.475];
  // the premise: the big blind's call value equals its fold value of -100 chips
  assert.equal(4000 * (row[2] + row[1] / 2) - 2000, -100);
  weakCase(2000, row);
});

test('B1 weak tier, the big blind call frequency is not asserted: 25 BB, two rows of the same equity', () => {
  for (const row of [[0.405, 0.23, 0.365], [0.52, 0, 0.48]]) {
    assert.equal(5000 * (row[2] + row[1] / 2) - 2500, -100);
    weakCase(2500, row);
  }
});
