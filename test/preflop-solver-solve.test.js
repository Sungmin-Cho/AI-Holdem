// B2, B5 and B15 of #498 PR-A (DESIGN §4.7, §4.10): chip EV adds up to zero on every tree (walks, forced folds before
// and after a decision and inside units), the bytes of a result do not depend on the number of holders or the order
// their answers come in, and the simplification labels follow what was solved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

import { resolveSpec } from '../training/preflop-solver/spec.js';
import { createPreflopSolver, prepareSolve } from '../training/preflop-solver/solver.js';
import { evaluateProfile } from '../training/preflop-solver/profile.js';
import { independentModel, jointModel } from '../training/preflop-solver/model.js';
import { buildEqrTable } from '../training/preflop-solver/eqr.js';
import { buildTree, SLOT_ROOT_SCALAR, SLOT_ROOT_VECTOR } from '../training/preflop-solver/tree.js';
import { encodeResult } from '../training/preflop-solver/result.js';
import { abstractionOf, usageOfEnds } from '../training/preflop-solver/labels.js';
import { independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import { pairSource } from '../training/pushfold/pf-source.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { independentInput, syntheticBundle } from './helpers/preflop-sources.mjs';
import { shuffled, splitSolve } from './helpers/preflop-split.mjs';

const ZERO = 1e-9;
const TINY_TARGET = 1e-12;
const pairBytes = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
const pairSha = createHash('sha256').update(pairBytes).digest('hex');
const realPair = pairSource(openAllin2(pairBytes, pairSha));
const realPairModel = jointModel(2, { pair: realPair }, { pair: pairSha });

const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function specOf({
  seats, stack, ante = 0, caps, shape, eqr = 'none', eqrTable, maxIterations, gainTarget = TINY_TARGET,
}) {
  const tree = {};
  if (caps !== undefined) tree.caps = caps;
  if (shape !== undefined) tree.shape = shape;
  return resolveSpec({
    schema: 1, seats, stacks: new Array(seats).fill(stack), ante, tree, eqr, maxIterations, gainTarget,
  }, eqrTable === undefined ? {} : { eqrTable });
}

const C20 = independentModel(modelSnapshot(p2IndependentModel(independentInput(20, 9))));

/** The kinds of forced folds of a tree: before any decision, after one, inside a unit. */
function forcedKinds(tree) {
  return {
    walk: tree.terminals.some((t) => t.kind === 'fold' && t.inSeats.length === 1 && t.inSeats[0] === tree.seats - 1 && t.unit < 0),
    beforeDecision: tree.forced.some((f) => f.edge < 0),
    afterDecision: tree.forced.some((f) => f.edge >= 0),
    inUnit: tree.forced.some((f) => f.unit >= 0),
  };
}

// --- B2

test('B2: on the real pair table at 100 BB the EVs add up to zero, every gain is at least zero, and exploitability falls', () => {
  const tops = [];
  for (const k of [50, 100, 200]) {
    const { spec, tables } = specOf({ seats: 2, stack: 10000, maxIterations: k, eqr: 'v1' });
    const solver = createPreflopSolver(spec, tables, realPairModel);
    solver.step(k);
    const result = solver.result();
    assert.ok(Math.abs(sum(result.ev)) <= ZERO, `${k}: EV sum ${sum(result.ev)}`);
    for (const g of result.gains) assert.ok(Number.isFinite(g) && g >= 0, `${k}: gain ${g}`);
    tops.push(sum(result.gains));
  }
  assert.ok(tops[0] > tops[1] && tops[1] > tops[2], `exploitability ${tops}`);
});

test('B2: six and nine seats, 15 and 100 BB with an ante, add up to zero for iterations 1 to 3 and the average, exact and 16 terms', () => {
  const seen = {
    walk: false, beforeDecision: false, afterDecision: false, inUnit: false,
  };
  for (const seats of [6, 9]) {
    for (const stack of [1500, 10000]) {
      const { spec, tables } = specOf({ seats, stack, ante: 100, maxIterations: 3 });
      const kinds = forcedKinds(buildTree(spec, tables));
      for (const key of Object.keys(seen)) seen[key] ||= kinds[key];
      for (const exact of [true, false]) {
        const label = `${seats} seats ${stack / 100} BB ${exact ? 'exact' : '16 terms'}`;
        const sigmas = [];
        const solver = createPreflopSolver(spec, tables, C20, { exact, trace: ({ sigma }) => sigmas.push(sigma) });
        solver.step(3);
        const result = solver.result();
        assert.ok(Math.abs(sum(result.ev)) <= ZERO, `${label}: the average's EV sum ${sum(result.ev)}`);
        assert.equal(sigmas.length, 3);
        sigmas.forEach((sigma, i) => {
          const { ev, gains } = evaluateProfile(spec, tables, C20, sigma, { exact });
          assert.ok(Math.abs(sum(ev)) <= ZERO, `${label}: iteration ${i + 1}'s EV sum ${sum(ev)}`);
          for (const g of gains) assert.ok(g >= -ZERO, `${label}: iteration ${i + 1}'s gain ${g}`);
        });
      }
    }
  }
  assert.deepEqual(seen, {
    walk: true, beforeDecision: true, afterDecision: true, inUnit: true,
  }, 'the trees have walks and forced folds of every kind');
});

test('B2: the big blind folds by force inside a unit after 0f 1f 2a 3c 4c (six seats, 15 BB, caps 3/3/2/2), and the EVs add up to zero', () => {
  const { spec, tables } = specOf({
    seats: 6, stack: 1500, ante: 100, caps: { table: null, tableHash: null, values: [3, 3, 2, 2] }, maxIterations: 3,
  });
  const tree = buildTree(spec, tables);
  const forced = tree.forced.find((f) => f.history === '0f 1f 2a 3c 4c');
  assert.ok(forced !== undefined && forced.seat === 5 && forced.unit >= 0, 'a forced fold of the big blind in a unit');
  for (const exact of [true, false]) {
    const solver = createPreflopSolver(spec, tables, C20, { exact });
    solver.step(3);
    assert.ok(Math.abs(sum(solver.result().ev)) <= ZERO);
  }
});

// --- B5

const B5_CASES = {
  'two seats 15 BB on the real pair table': () => ({
    ...specOf({ seats: 2, stack: 1500, maxIterations: 100, eqr: 'v1' }), model: realPairModel,
  }),
  'three seats synthetic': () => ({
    ...specOf({ seats: 3, stack: 2500, ante: 100, maxIterations: 75 }), model: jointModel(3, syntheticBundle(5, 33)),
  }),
  'six seats synthetic with an ante': () => ({
    ...specOf({
      seats: 6, stack: 1500, ante: 100, caps: { table: null, tableHash: null, values: [3, 3, 2, 2] }, maxIterations: 50,
    }),
    model: independentModel(modelSnapshot(p2IndependentModel(independentInput(5, 41)))),
  }),
};

// the result bytes of the three fixed cases; a change here is a change of every answer of this solver
const PINNED = {
  'two seats 15 BB on the real pair table': 'b0e4e4229904c9a4397a9d18ea52836849affecce90b6932bdce1bb3d7f3f2ce',
  'three seats synthetic': '5a05a26612a12ae5bc076d8105d1043a6a15b377d1a28d42cd0d56cb3f4b9821',
  'six seats synthetic with an ante': '1b982eadb1c5e4bb1bcadf5e384cd05834b79ca4f212cd0c62501d8359c9985d',
};

test('B5: the six-seat case adds three or more units into one root slot, with forced folds in units and after a decision', () => {
  const { spec, tables } = B5_CASES['six seats synthetic with an ante']();
  const tree = buildTree(spec, tables);
  const writers = new Map();
  tree.units.forEach((unit, u) => {
    for (const slot of unit.outside) {
      if (slot.kind !== SLOT_ROOT_VECTOR && slot.kind !== SLOT_ROOT_SCALAR) continue;
      const key = `${slot.kind}:${slot.dest}`;
      writers.set(key, [...(writers.get(key) ?? []), u]);
    }
  });
  assert.ok([...writers.values()].some((units) => units.length >= 3), 'one root slot has three writers');
  const kinds = forcedKinds(tree);
  assert.ok(kinds.inUnit && kinds.afterDecision);
});

test('B5: the same spec gives the same bytes; one to three holders and any answer order give the same bytes and requests', () => {
  for (const [name, make] of Object.entries(B5_CASES)) {
    const { spec, tables, model } = make();
    const solver = createPreflopSolver(spec, tables, model);
    solver.step(spec.maxIterations);
    const bytes = encodeResult(solver.result());
    const again = createPreflopSolver(spec, tables, model);
    again.step(spec.maxIterations);
    assert.deepEqual(encodeResult(again.result()), bytes, `${name}: twice`);
    let firstLog = null;
    let vectorTs = false;
    for (const threads of [0, 1, 2, 3]) {
      for (const [how, arrange] of [['as answered', null], ['reversed', (units) => [...units].reverse()], ['shuffled', shuffled(threads + 7)]]) {
        const log = [];
        const run = splitSolve(spec, tables, model, {
          threads,
          arrange,
          log,
          tamper: (reply) => {
            if (reply.kind === 'eval') {
              for (const x of reply.units) if (x.slots.length > model.classes && x.slots[model.classes] !== 0) vectorTs = true;
            }
            return reply;
          },
        });
        run.step();
        assert.deepEqual(encodeResult(run.result()), bytes, `${name}: ${threads} threads, ${how}`);
        if (firstLog === null) firstLog = log;
        else assert.deepEqual(log, firstLog, `${name}: ${threads} threads, ${how}: the requests`);
      }
    }
    assert.ok(firstLog.every(([seq], i) => seq === i + 1), 'requests are numbered from 1');
    if (name.startsWith('six')) assert.ok(vectorTs, 'a vector slot carries a class-independent part');
    assert.equal(sha(bytes), PINNED[name], `${name}: the pinned bytes`);
  }
});

// --- B15

const syntheticEqr = (C) => buildEqrTable({
  id: `labels-${C}`, status: 'test', position: 0.1, classes: C, playByClass: new Array(C).fill(0),
});

function labelsOf(spec, tables, model, options = {}) {
  const solver = createPreflopSolver({ ...spec, maxIterations: 1 }, tables, model, options);
  solver.step(1);
  return solver.result().abstraction;
}

test('B15: six seats: no rank label when exact, the rank asked for otherwise; independent seats and no equilibrium guarantee', () => {
  const model = independentModel(modelSnapshot(p2IndependentModel(independentInput(4, 41))));
  const { spec, tables } = specOf({ seats: 6, stack: 1500, ante: 100, maxIterations: 1 });
  assert.deepEqual(labelsOf(spec, tables, model, { exact: true }), ['tree-v1', 'caps-3333', 'independent-seats', 'no-equilibrium-guarantee']);
  assert.deepEqual(labelsOf(spec, tables, model, { rank: 3 }), ['tree-v1', 'caps-3333', 'independent-seats', 'three-way-rank-3', 'no-equilibrium-guarantee']);
  assert.deepEqual(labelsOf(spec, tables, model), ['tree-v1', 'caps-3333', 'independent-seats', 'three-way-rank-4', 'no-equilibrium-guarantee']);
  // the same snapshot as a table model (the identity the real tables give): the sample label (the real-table positive
  // case is B9 and B10, which CI cannot run without the three-way table)
  const tableModel = independentModel(modelSnapshot(p2IndependentModel(independentInput(4, 41))), { pair: 'a'.repeat(64), triple: 'b'.repeat(64) });
  assert.equal(tableModel.identity.kind, 'tables');
  assert.deepEqual(labelsOf(spec, tables, tableModel), ['tree-v1', 'caps-3333', 'independent-seats', 'triple-table-sampled', 'three-way-rank-4', 'no-equilibrium-guarantee']);
});

test('B15: two seats: tree-v1 and the EQR label of the table solved with; pushfold and none give neither; no equilibrium label', () => {
  const C = realPairModel.classes;
  const full = specOf({ seats: 2, stack: 4000, maxIterations: 1, eqr: 'v1' });
  assert.deepEqual(labelsOf(full.spec, full.tables, realPairModel), ['tree-v1', 'eqr-v1-uncalibrated']);
  const none = specOf({ seats: 2, stack: 4000, maxIterations: 1 });
  assert.deepEqual(labelsOf(none.spec, none.tables, realPairModel), ['tree-v1']);
  const pushfold = specOf({
    seats: 2, stack: 1500, shape: 'pushfold', caps: { table: null, tableHash: null, values: [2, 2, 2, 2] }, maxIterations: 1,
  });
  assert.deepEqual(labelsOf(pushfold.spec, pushfold.tables, realPairModel), []);
  const table = syntheticEqr(C);
  const injected = specOf({
    seats: 2, stack: 4000, maxIterations: 1, eqr: { id: table.id, hash: table.hash }, eqrTable: table,
  });
  assert.deepEqual(labelsOf(injected.spec, injected.tables, realPairModel), ['tree-v1', `eqr-${table.id}-test`]);
});

test('B15: three seats: a synthetic bundle has no sample label; a table model has it, with the flop pair label and the three-seat EQR', () => {
  const bundle = syntheticBundle(4, 33);
  const synthetic = jointModel(3, bundle);
  const tableModel = jointModel(3, bundle, { pair: 'a'.repeat(64), triple: 'b'.repeat(64) });
  const table = syntheticEqr(4);
  const { spec, tables } = specOf({
    seats: 3, stack: 4000, ante: 100, maxIterations: 1, eqr: { id: table.id, hash: table.hash }, eqrTable: table,
  });
  const rest = ['three-seat-flop-pair-equity', `eqr-${table.id}-test`, 'eqr-three-additive', 'no-equilibrium-guarantee'];
  assert.deepEqual(labelsOf(spec, tables, synthetic), ['tree-v1', ...rest]);
  assert.deepEqual(labelsOf(spec, tables, tableModel), ['tree-v1', 'triple-table-sampled', ...rest]);
});

test('B15: three seats with caps 2: no three-seat pot, yet 0f 1a 2c reads the table (W·Q), so the sample label stays', () => {
  const bundle = syntheticBundle(4, 33);
  const tableModel = jointModel(3, bundle, { pair: 'a'.repeat(64), triple: 'b'.repeat(64) });
  const { spec, tables } = specOf({
    seats: 3, stack: 1500, caps: { table: null, tableHash: null, values: [2, 2, 2, 2] }, maxIterations: 1,
  });
  const tree = buildTree(spec, tables);
  assert.ok(tree.terminals.every((t) => t.inSeats.length <= 2), 'no end state has three seats in the pot');
  assert.ok(tree.terminals.some((t) => t.history === '0f 1a 2c' && t.kind === 'allin'));
  const labels = labelsOf(spec, tables, tableModel);
  assert.ok(labels.includes('triple-table-sampled') && labels.includes('caps-2222'), labels.join());
  // the same through the pure labels, with a table descriptor and the tree's ends (what CI can run without tables)
  const prep = prepareSolve(spec, tables, tableModel);
  const usage = usageOfEnds(tree.terminals.map((t) => ({ kind: t.kind, k: t.inSeats.length })), 'joint3');
  assert.equal(usage.three, false);
  assert.equal(usage.triple, true);
  assert.deepEqual(abstractionOf({ ...prep.descriptor, sampledTriple: true }, usage), abstractionOf(prep.descriptor, usage));
  assert.ok(abstractionOf(prep.descriptor, usage).includes('triple-table-sampled'));
  assert.ok(!abstractionOf({ ...prep.descriptor, sampledTriple: false }, usage).includes('triple-table-sampled'));
});
