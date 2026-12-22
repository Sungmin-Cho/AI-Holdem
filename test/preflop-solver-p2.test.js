// B1 of #498 PR-A (DESIGN §3.2, §4.10, coordinator ruling J7): the preflop solver of the pushfold shape is P2's
// push/fold solver. The test runs P2's own functions (training/pushfold/, not a copy) on the same input.
//
// Two tiers (J7). On inputs without exact indifference the average strategy and the gains agree to 1e-9 at the same
// iteration. On inputs where a seat's two actions have exactly the same value P2's answer is set by the rounding of
// its sums; there both reach the gain target, the EVs agree within it, and the decision that is not indifferent agrees
// to 1e-9 — the indifferent decision's frequency is not asserted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

import { resolveSpec } from '../training/preflop-solver/spec.js';
import { createPreflopSolver } from '../training/preflop-solver/solver.js';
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

const specOf = ({ seats, stack, ante = 0, cap, maxIterations }) => resolveSpec({
  schema: 1, seats, stacks: new Array(seats).fill(stack), ante, tree: { shape: 'pushfold', caps: new Array(4).fill(cap ?? Math.min(seats, 3)) }, maxIterations,
});
const p2SpecOf = ({ seats, stack, ante = 0, maxIterations }, extra = {}) => ({
  players: seats, sb: 50, bb: 100, ante, stacks: new Array(seats).fill(stack), maxIterations, ...extra,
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

test('B1 tight: two seats on the real pair table, 15/20/25 BB with and without an ante, agree with P2 to 1e-9', () => {
  const model = jointModel(2, { pair: realPair }, { pair: pairSha });
  for (const stack of [1500, 2000, 2500]) {
    for (const ante of [0, 100]) {
      const shape = { seats: 2, stack, ante, maxIterations: 200 };
      const { spec, tables } = specOf(shape);
      const run = solveBoth({
        spec, tables, model, p2Spec: p2SpecOf(shape), makeP2: (s) => createSolver(s, realPair),
      });
      assertTight(`2 seats ${stack / 100} BB ante ${ante}`, run);
    }
  }
});

test('B1 tight: two seats on a synthetic source agree with P2 to 1e-9', () => {
  const { pair } = syntheticBundle(6, 21);
  const model = jointModel(2, { pair });
  for (const [stack, ante] of [[1500, 0], [2000, 50], [2500, 100]]) {
    const shape = { seats: 2, stack, ante, maxIterations: 150 };
    const { spec, tables } = specOf(shape);
    assertTight(`synthetic 2 seats ${stack / 100} BB ante ${ante}`, solveBoth({
      spec, tables, model, p2Spec: p2SpecOf(shape), makeP2: (s) => createSolver(s, pair),
    }));
  }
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
});

test('B1 tight: three seats on a synthetic bundle (Q differs from e, an all-in after a fold) agree with P2 to 1e-9', () => {
  const bundle = syntheticBundle(5, 33);
  const model = jointModel(3, bundle);
  const C = 5;
  // the side-pot share of a and b with c's cards removed is not their pair equity, and moves with c
  const qOf = (a, b, c) => model.WQ01[(a * C + b) * C + c] / model.W3[(a * C + b) * C + c];
  assert.ok(Math.abs(qOf(1, 3, 0) - model.pairE[1 * C + 3]) > 1e-3, 'Q(1,3|0) differs from e(1,3)');
  assert.ok(Math.abs(qOf(1, 3, 0) - qOf(1, 3, 4)) > 1e-3, 'Q(1,3|c) changes with c');
  for (const [stack, ante] of [[1500, 0], [2000, 100], [2500, 0], [2500, 30]]) {
    const shape = { seats: 3, stack, ante, maxIterations: 150 };
    const { spec, tables } = specOf(shape);
    const run = solveBoth({
      spec, tables, model, p2Spec: p2SpecOf(shape), makeP2: (s) => createSolver(s, bundle.triple),
    });
    // an end state with one seat folded and two all-in is part of the comparison
    assert.ok(run.solver.tree.terminals.some((t) => t.kind === 'allin' && t.inSeats.length === 2));
    assertTight(`synthetic 3 seats ${stack / 100} BB ante ${ante}`, run);
  }
});

test('B1 tight: four, six and nine seats of the independent model agree with P2 (maxIn = caps) to 1e-9', () => {
  const input = independentInput(4, 41);
  const p2Model = p2IndependentModel(input);
  const snapshot = modelSnapshot(p2Model);
  // the snapshot keeps P2's Float32 rows over their largest entry: a scale that is not 1
  assert.ok(Array.from(snapshot.triple.scale).some((x) => x !== 0 && Math.abs(x - 1) > 1e-6));
  const model = independentModel(snapshot);
  for (const [seats, cap, stack, ante] of [[4, 3, 1500, 0], [4, 2, 2000, 100], [6, 3, 2000, 100], [6, 2, 2500, 0], [9, 3, 1500, 100], [9, 2, 2000, 0]]) {
    const shape = {
      seats, stack, ante, cap, maxIterations: 100,
    };
    const { spec, tables } = specOf(shape);
    assertTight(`${seats} seats cap ${cap} ${stack / 100} BB ante ${ante}`, solveBoth({
      spec, tables, model, p2Spec: p2SpecOf(shape, { maxIn: cap }), makeP2: (s) => createIndependentSolver(s, p2Model),
    }));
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
