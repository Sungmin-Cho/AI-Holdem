// B13 and B3 of #498 PR-A (DESIGN §4.10, §4.11): the preflop solver against a reference written again in the test
// (explicit DCFR over the histories, a best response by every pure plan, pot layers, shares, SPR and EQR of its own),
// and against a toy game with a known answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveSpec } from '../training/preflop-solver/spec.js';
import { createPreflopSolver } from '../training/preflop-solver/solver.js';
import { evaluateProfile } from '../training/preflop-solver/profile.js';
import { independentModel, jointModel } from '../training/preflop-solver/model.js';
import { buildEqrTable } from '../training/preflop-solver/eqr.js';
import { buildTree } from '../training/preflop-solver/tree.js';
import { independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import { PAIR_RANKS } from './helpers/pushfold-fixtures.mjs';
import { independentInput, syntheticBundle } from './helpers/preflop-sources.mjs';
import { createReference, potsOf } from './helpers/preflop-reference.mjs';

const TOL = 1e-9;
const TINY_TARGET = 1e-12; // never reached: the solve runs to its last iteration

/** The largest |a[i] - b[i]|; Infinity when the lengths differ or a number is not finite (no NaN passes a <= check). */
const maxDiff = (a, b) => {
  if (a.length !== b.length) return Infinity;
  let d = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) return Infinity;
    d = Math.max(d, Math.abs(a[i] - b[i]));
  }
  return d;
};

test('B13: the comparison sees a length difference and a NaN', () => {
  assert.equal(maxDiff(Float64Array.of(1, 2), Float64Array.of(1)), Infinity);
  assert.equal(maxDiff(Float64Array.of(1, Number.NaN), Float64Array.of(1, 2)), Infinity);
  assert.equal(maxDiff(Float64Array.of(1, 2), Float64Array.of(1, 2.5)), 0.5);
});

function specOf({ seats, stack, ante = 0, eqr = null, caps, maxIterations, gainTarget = TINY_TARGET }) {
  return resolveSpec({
    schema: 1,
    seats,
    stacks: new Array(seats).fill(stack),
    ante,
    ...(caps === undefined ? {} : { tree: { caps } }),
    eqr: eqr === null ? 'none' : { id: eqr.id, hash: eqr.hash },
    maxIterations,
    gainTarget,
  }, eqr === null ? {} : { eqrTable: eqr });
}

const syntheticEqr = (C, seed) => {
  const play = Array.from({ length: C }, (_, c) => ((c * 7 + seed) % 9) / 30 - 0.13);
  return buildEqrTable({ id: `syn-${C}-${seed}`, status: 'test', position: 0.1, classes: C, playByClass: play });
};

// --- the reference's view of each model

function jointTuples(model, seats) {
  const C = model.classes;
  const out = [];
  if (seats === 2) {
    for (let a = 0; a < C; a += 1) for (let b = 0; b < C; b += 1) if (model.pairW[a * C + b] > 0) out.push({ cls: [a, b], w: model.pairW[a * C + b] });
  } else {
    for (let a = 0; a < C; a += 1) {
      for (let b = 0; b < C; b += 1) {
        for (let c = 0; c < C; c += 1) {
          const w = model.W3[(a * C + b) * C + c];
          if (w > 0) out.push({ cls: [a, b, c], w });
        }
      }
    }
  }
  return out;
}

function independentTuples(m, seats) {
  const C = m.length;
  const out = [];
  const cls = new Array(seats).fill(0);
  const visit = (s, w) => {
    if (s === seats) { out.push({ cls: [...cls], w }); return; }
    for (let c = 0; c < C; c += 1) {
      if (m[c] === 0) continue;
      cls[s] = c;
      visit(s + 1, w * m[c]);
    }
  };
  visit(0, 1);
  return out;
}

const equityOfRow = (row) => row[0] + 0.5 * row[1];

function jointReferenceModel(bundle, seats, eqr) {
  return {
    kind: seats === 2 ? 'joint2' : 'joint3',
    pairEquity: (a, b) => equityOfRow(bundle.pair.outcomes(a, b)),
    flopAfterFold3: (a, b) => equityOfRow(bundle.pair.outcomes(a, b)),
    tripleRow: (a, b, c) => bundle.triple.outcomes(a, b, c),
    eqr: eqr === null ? null : eqr.definition,
  };
}

function independentReferenceModel(snapshot, eqr) {
  const C = snapshot.weight.length;
  return {
    kind: 'independent',
    pairEquity: (a, b) => snapshot.pair[(a * C + b) * 3] + 0.5 * snapshot.pair[(a * C + b) * 3 + 1],
    tripleRow: (a, b, c) => {
      const cell = (a * C + b) * C + c;
      return Array.from({ length: 13 }, (_, o) => snapshot.triple.probs[cell * 13 + o] * snapshot.triple.scale[cell]);
    },
    eqr: eqr === null ? null : eqr.definition,
  };
}

/** Solve k iterations for every k in `ks`, and compare with the reference's k iterations. */
function compareRun({
  spec, tables, model, refModel, tuples, ks, exact = true, rank = null, br = 'plans',
}) {
  const tree = buildTree(spec, tables);
  const C = model.classes;
  const ref = createReference(tree, C, tuples, refModel);
  let done = 0;
  for (const k of ks) {
    while (done < k) { done += 1; ref.iterate(done); }
    const solver = createPreflopSolver({ ...spec, maxIterations: k }, tables, model, { exact, rank });
    solver.step(k);
    const result = solver.result();
    assert.equal(result.iterations, k);
    const avg = ref.average();
    const label = `${spec.seats} seats, ${k} iterations`;
    assert.ok(maxDiff(result.strategy, avg) <= TOL, `${label}: average strategy ${maxDiff(result.strategy, avg)}`);
    const gains = br === 'plans' ? ref.gainsOf(avg) : ref.gainsBySequence(avg);
    assert.ok(maxDiff(result.gains, gains) <= TOL, `${label}: gains ${result.gains} vs ${gains}`);
    const ev = ref.evOf(avg);
    assert.ok(maxDiff(result.ev, ev) <= TOL, `${label}: EV ${result.ev} vs ${ev}`);
    const outputs = ref.nodeOutputs(avg);
    for (const name of ['ownReach', 'cfMass', 'classValue']) assert.ok(maxDiff(result[name], outputs[name]) <= TOL, `${label}: ${name} ${maxDiff(result[name], outputs[name])}`);
  }
  return { tree, ref };
}

const KS = [1, 2, 3, 7, 25, 26, 40];

test('B13: two seats at 100 BB with an ante (the small blind decides twice) follow the reference DCFR and best response', () => {
  const C = 3;
  const bundle = syntheticBundle(C, 17);
  const model = jointModel(2, { pair: bundle.pair });
  for (const eqr of [null, syntheticEqr(C, 2)]) {
    const { spec, tables } = specOf({ seats: 2, stack: 10000, ante: 100, eqr, maxIterations: 40 });
    const tree = buildTree(spec, tables);
    const again = tree.nodes.find((node) => node.history === '0r300 1r1200');
    assert.ok(again !== undefined && again.seat === 0 && again.prev >= 0, 'the small blind decides again after 0r300 1r1200');
    compareRun({
      spec, tables, model, refModel: jointReferenceModel(bundle, 2, eqr), tuples: jointTuples(model, 2), ks: KS,
    });
  }
});

test('B13: three seats at 15 BB with an ante follow the reference (layers 250 and 300 after 0r200 1f 2c)', () => {
  const C = 3;
  const bundle = syntheticBundle(C, 29);
  const model = jointModel(3, bundle);
  for (const eqr of [null, syntheticEqr(C, 5)]) {
    const { spec, tables } = specOf({ seats: 3, stack: 1500, ante: 100, eqr, maxIterations: 40 });
    const tree = buildTree(spec, tables);
    const end = tree.terminals.find((t) => t.history === '0r200 1f 2c');
    assert.ok(end !== undefined && end.kind === 'flop');
    const layers = potsOf(tree, { ...end, kind: 'allin' }).map((x) => x.size);
    assert.deepEqual(layers, [250, 300]);
    assert.deepEqual(potsOf(tree, end).map((x) => x.size), [550]);
    compareRun({
      spec, tables, model, refModel: jointReferenceModel(bundle, 3, eqr), tuples: jointTuples(model, 3), ks: KS,
    });
  }
});

test('B13: four independent seats with an ante and an uneven EQR table follow the reference, exact and r = C', () => {
  const C = 3;
  const snapshot = modelSnapshot(p2IndependentModel(independentInput(C, 13)));
  const model = independentModel(snapshot);
  const eqr = syntheticEqr(C, 4);
  const { spec, tables } = specOf({ seats: 4, stack: 1500, ante: 100, eqr, maxIterations: 26 });
  const tree = buildTree(spec, tables);
  // the tree has three-seat flop ends and three-seat all-ins with a side pot (the big blind's ante)
  assert.ok(tree.terminals.some((t) => t.kind === 'flop' && t.inSeats.length === 3));
  assert.ok(tree.terminals.some((t) => t.kind === 'allin' && t.inSeats.length === 3 && potsOf(tree, t).some((p) => p.eligible.length === 2)));
  const tuples = independentTuples(model.m, 4);
  const refModel = independentReferenceModel(snapshot, eqr);
  compareRun({
    spec, tables, model, refModel, tuples, ks: [1, 3, 26], exact: true, br: 'sequence',
  });
  compareRun({
    spec, tables, model, refModel, tuples, ks: [1, 3, 26], exact: false, rank: C, br: 'sequence',
  });
});

test('B13: a continuation the seat itself never reaches still has its value, reach and mass', () => {
  const C = 3;
  const bundle = syntheticBundle(C, 17);
  const model = jointModel(2, { pair: bundle.pair });
  const { spec, tables } = specOf({ seats: 2, stack: 10000, maxIterations: 40 });
  const tree = buildTree(spec, tables);
  const ref = createReference(tree, C, jointTuples(model, 2), jointReferenceModel(bundle, 2, null));
  const strategy = new Float64Array(tree.edges * C);
  for (const node of tree.nodes) {
    for (let c = 0; c < C; c += 1) {
      const A = node.actions.length;
      for (let i = 0; i < A; i += 1) strategy[(node.edge0 + i) * C + c] = 1 / A;
      if (node.history === '') { // the small blind always folds at the root
        for (let i = 0; i < A; i += 1) strategy[(node.edge0 + i) * C + c] = i === 0 ? 1 : 0;
      }
      if (node.history === '0r300') { // the big blind 3-bets with its best class only, never with class 0
        const three = node.actions.indexOf('r1200');
        for (let i = 0; i < A; i += 1) strategy[(node.edge0 + i) * C + c] = (c === 2) === (i === three) ? 1 : 0;
        if (c !== 2) for (let i = 0; i < A; i += 1) strategy[(node.edge0 + i) * C + c] = i === 1 ? 1 : 0;
      }
    }
  }
  const mine = evaluateProfile(spec, tables, model, strategy, { exact: true });
  const theirs = ref.nodeOutputs(strategy);
  const k = tree.nodes.findIndex((node) => node.history === '0r300 1r1200');
  for (let c = 0; c < C; c += 1) {
    assert.equal(mine.ownReach[k * C + c], 0, 'the small blind never opens');
    assert.notEqual(mine.classValue[k * C + c], 0, 'yet the 4-bet continuation has a value');
  }
  // the opponent's 3-bet comes from class 2 only: the mass there is that class's, and 0 is a node the 3-bet never reaches
  for (const name of ['ownReach', 'cfMass', 'classValue']) assert.ok(maxDiff(mine[name], theirs[name]) <= TOL, `${name} ${maxDiff(mine[name], theirs[name])}`);
  assert.ok(maxDiff(mine.gains, ref.gainsOf(strategy)) <= TOL, `gains ${mine.gains} vs ${ref.gainsOf(strategy)}`);
  // the two best responses of the reference agree (the sequence one stands in for plans where they are too many)
  assert.ok(maxDiff(ref.gainsOf(strategy), ref.gainsBySequence(strategy)) <= TOL);
  assert.ok(maxDiff(mine.ev, ref.evOf(strategy)) <= TOL);
});

// --- B3: the half-street toy of DESIGN §4.11

const H = 0;
const L = 1;
const M = 2;
const toySource = {
  players: 2, classes: 3, rankVectors: PAIR_RANKS, cardModel: 'toy', stdErrBound: 0,
  weight: (a, b) => ((a === H || a === L) && b === M ? 1 : 0),
  outcomes: (a, b) => {
    if (b !== M || a === M) throw new RangeError('not dealt');
    return a === H ? [1, 0, 0] : [0, 0, 1];
  },
};
const toyModel = jointModel(2, { pair: toySource });
const V_STAR = 0.25 + 0.75 * (19 / 21);

test('B3 pushfold: 3000 iterations find the game value and the bluff and call frequencies', () => {
  const { spec, tables } = resolveSpec({
    schema: 1, seats: 2, stacks: [2000, 2000], tree: { shape: 'pushfold', caps: [2, 2, 2, 2] }, maxIterations: 3000, gainTarget: TINY_TARGET,
  });
  const solver = createPreflopSolver(spec, tables, toyModel);
  solver.step(3000);
  const result = solver.result();
  const C = 3;
  const root = solver.tree.nodes.find((node) => node.history === '');
  const bb = solver.tree.nodes.find((node) => node.seat === 1);
  assert.ok(Math.abs(result.ev[0] - V_STAR) <= 0.005, `value ${result.ev[0]}`);
  assert.ok(Math.abs(result.strategy[(root.edge0 + 1) * C + L] - 19 / 21) <= 0.02, 'L shoves 19/21');
  assert.ok(Math.abs(result.strategy[(root.edge0 + 1) * C + H] - 1) <= 0.02, 'H shoves');
  assert.ok(Math.abs(result.strategy[(bb.edge0 + 1) * C + M] - 1.5 / 21) <= 0.02, 'M calls 1.5/21');
});

test('B3 full tree: the value is within the gains of the answer, and the gains fall over 100, 250 and 500 iterations', () => {
  const tops = [];
  for (const k of [100, 250, 500]) {
    const { spec, tables } = specOf({ seats: 2, stack: 2000, maxIterations: k });
    const solver = createPreflopSolver(spec, tables, toyModel);
    solver.step(k);
    const result = solver.result();
    const top = Math.max(...result.gains);
    assert.ok(Math.abs(result.ev[0] - V_STAR) <= top + TOL, `${k}: value ${result.ev[0]}, gains ${result.gains}`);
    tops.push(top);
  }
  assert.ok(tops[0] > tops[1] && tops[1] > tops[2], `gains ${tops}`);
});
