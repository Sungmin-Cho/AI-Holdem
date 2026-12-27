// #498 PR-B2b (DESIGN §13.4.3–§13.4.6, §13.5, §13.8, §13.10 O2 (2), O7, O8, O9, O10, O13, O14): the decomposed ICM path
// of the independent-seats model. The five ordering families rebuild each weak ordering's probability and each winner
// set's; at full rank the decomposed solve is the exact one, clipped three-seat flop shares included through the
// correction lists; the 16-term result is pinned; two exchangeable seats keep their symmetry with 16 terms; a seat
// whose utility is the same at every outcome gets that constant times its mass; the published range of an EV widens
// for a decomposed solve; the per-unit clipping figures add up in unit order whatever the order they arrive in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { buildTree } from '../training/preflop-solver/tree.js';
import { endState } from '../training/preflop-solver/endstate.js';
import { createPreflopSolver, prepareSolve } from '../training/preflop-solver/solver.js';
import { createPart } from '../training/preflop-solver/kernel.js';
import { evaluateProfile } from '../training/preflop-solver/profile.js';
import { encodeResult } from '../training/preflop-solver/result.js';
import { SLOT_ROOT_VECTOR, SLOT_ROOT_SCALAR } from '../training/preflop-solver/tree.js';
import { independentModel, orderRowsOf } from '../training/preflop-solver/model.js';
import {
  CLIP_WIDTH, FAMILIES, ORDERINGS, ORDERING_TERMS, WINNER_GROUPS, clipLists, decomposeIcm, familyEntry, flopKeyOf, sumByUnit,
} from '../training/preflop-solver/icm-prep.js';
import { independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import { handValues, SCALE } from '../training/pushfold/icm-value.js';
import { WEAK_ORDERINGS } from '../training/pushfold/allin-format.js';
import { independentInput } from './helpers/preflop-sources.mjs';
import { flopOf, potsOf, realizationOf, rowShares } from './helpers/preflop-reference.mjs';
import { shuffled, splitSolve } from './helpers/preflop-split.mjs';
import {
  icmSpec, maxDiff, profileOf, syntheticEqr,
} from './helpers/preflop-icm.mjs';

const TOL = 1e-9;
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const PRIZES = [5000, 3000, 2000];

const modelOf = (C, seed, extra = {}) => {
  const snapshot = modelSnapshot(p2IndependentModel(independentInput(C, seed, extra)));
  return independentModel(snapshot, null, { icm: true });
};

// the matrices of a family in decomposeIcm's `icm.mats` and `icm.vals`
const MATS = Object.freeze({
  A1: [0, 1], A2: [2, 3], A3: [4, 5], A4: [6, 6], T1: [7, 7],
});
/** A family's entry rebuilt from its rank-r factors: sum over h of L[row] * value * R[col] of the owner class. */
function rebuilt(F, family, owner, row, col) {
  const C = F.classes;
  const { r } = F;
  const [l, rr] = MATS[family];
  const L = F.icm.mats[l];
  const R = F.icm.mats[rr];
  const v = F.icm.vals[FAMILIES.indexOf(family)];
  let s = 0;
  for (let h = 0; h < r; h += 1) s += L[(row * C + owner) * r + h] * v[owner * r + h] * R[(col * C + owner) * r + h];
  return s;
}

/** P(ordering o) of the cell (a, b, c) of the ordering rows. */
const rowProb = (rows, C, cls, o) => {
  const cell = (cls[0] * C + cls[1]) * C + cls[2];
  return rows.probs[cell * ORDERINGS + o] * rows.scale[cell];
};

/** The terms' sum for the classes of positions 0, 1, 2 (`entry(family, owner, row, col)` of classes). */
const termsSum = (terms, cls, entry) => sum(terms.map((t) => t.weight * entry(t.family, cls[t.owner], cls[t.row], cls[t.col])));

// --- O8: the families rebuild the table

test('O8: the families rebuild every weak ordering\'s and every winner set\'s probability of every cell', () => {
  const C = 5;
  const model = modelOf(C, 13);
  const rows = orderRowsOf(model);
  // the role table is fixed: a strict order's owner is the middle seat; two tied behind or ahead average their owners
  assert.deepEqual(ORDERING_TERMS[WEAK_ORDERINGS.findIndex((r) => r.join() === '2,0,1')].map((t) => [t.family, t.owner, t.row, t.col, t.weight]), [['A1', 2, 1, 0, 1]]);
  assert.deepEqual(ORDERING_TERMS[WEAK_ORDERINGS.findIndex((r) => r.join() === '1,0,1')].map((t) => [t.family, t.owner, t.row, t.col, t.weight]), [['A2', 0, 1, 2, 0.5], ['A2', 2, 1, 0, 0.5]]);
  assert.deepEqual(ORDERING_TERMS[WEAK_ORDERINGS.findIndex((r) => r.join() === '0,1,0')].map((t) => [t.family, t.owner, t.row, t.col, t.weight]), [['A3', 0, 2, 1, 0.5], ['A3', 2, 0, 1, 0.5]]);
  assert.equal(WINNER_GROUPS.length, 7);
  const entry = (family, owner, row, col) => familyEntry(rows, C, family, owner, row, col);
  let cells = 0;
  for (let a = 0; a < C; a += 1) {
    for (let b = 0; b < C; b += 1) {
      for (let c = 0; c < C; c += 1) {
        const cls = [a, b, c];
        if (rows.scale[(a * C + b) * C + c] === 0) continue;
        cells += 1;
        ORDERING_TERMS.forEach((terms, o) => {
          const want = rowProb(rows, C, cls, o);
          assert.ok(Math.abs(termsSum(terms, cls, entry) - want) <= 1e-15, `cell ${cls} ordering ${WEAK_ORDERINGS[o]}`);
        });
        for (const group of WINNER_GROUPS) {
          const want = sum(group.orderings.map((o) => rowProb(rows, C, cls, o)));
          assert.ok(Math.abs(termsSum(group.terms, cls, entry) - want) <= 1e-15, `cell ${cls} winners ${group.winners}`);
        }
      }
    }
  }
  assert.ok(cells > 50);
  // at full rank the factors give back the families' entries of every active class
  const F = decomposeIcm(model, rows, { rank: C, orders: true });
  for (const family of FAMILIES) {
    for (let owner = 0; owner < C; owner += 1) {
      for (let row = 0; row < C; row += 1) {
        for (let col = 0; col < C; col += 1) {
          assert.ok(Math.abs(rebuilt(F, family, owner, row, col) - entry(family, owner, row, col)) <= 1e-12, `${family} ${owner} ${row} ${col}`);
        }
      }
    }
  }
});

test('O8: at full rank the decomposed ICM solve is the exact one (20 classes; side pots, a main pot only, three-seat flops)', () => {
  const C = 20;
  const model = modelOf(C, 7);
  const k = 8;
  const { spec, tables } = icmSpec({ stacks: [1500, 3000, 1500, 2500], prizes: PRIZES, maxIterations: k });
  const tree = buildTree(spec, tables);
  const three = tree.terminals.filter((t) => t.inSeats.length === 3);
  assert.ok(three.some((t) => t.kind === 'allin' && potsOf(tree, t).length >= 2), 'a three-seat all-in with a side pot');
  assert.ok(three.some((t) => t.kind === 'allin' && potsOf(tree, t).length === 1), 'a three-seat all-in with a main pot only');
  assert.ok(three.some((t) => t.kind === 'flop'), 'a three-seat flop end');
  const exact = createPreflopSolver(spec, tables, model, { exact: true });
  const full = createPreflopSolver(spec, tables, model, { exact: false, rank: C });
  exact.step(k);
  full.step(k);
  const a = exact.result();
  const b = full.result();
  assert.ok(b.abstraction.some((x) => x.includes(`rank-${C}`)), b.abstraction.join(','));
  assert.ok(maxDiff(a.strategy, b.strategy) <= TOL, `strategy ${maxDiff(a.strategy, b.strategy)}`);
  assert.ok(maxDiff(a.ev, b.ev) <= TOL, `EV ${maxDiff(a.ev, b.ev)}`);
  assert.ok(maxDiff(a.classValue, b.classValue) <= TOL, 'node values');
  assert.ok(Math.abs(sum(b.ev)) <= TOL, `EV sum ${sum(b.ev)}`);
});

// --- O7: clipping through the correction lists

const C3 = 3;
const tiltedModel = modelOf(C3, 13, { tilt: 30 });
const clipEqr = syntheticEqr(C3, 4, { clip: true });
const clipSpec = icmSpec({
  stacks: [1500, 1700, 1500, 1500], prizes: PRIZES, eqr: clipEqr, maxIterations: 26,
});

test('O7: the correction lists hold exactly the cells whose additive share is below 0, with the clipped share\'s difference', () => {
  const { spec, tables } = clipSpec;
  const tree = buildTree(spec, tables);
  const lists = clipLists(tree, tables, tiltedModel);
  assert.ok(lists.keys.length > 0 && lists.cells.length > 0, 'the fixture clips');
  const rows = orderRowsOf(tiltedModel);
  const m = tiltedModel.m;
  for (const key of lists.keys) {
    const t = tree.terminals.find((x) => x.kind === 'flop' && x.inSeats.length === 3 && flopKeyOf(tables, endState(tree, x).flop) === key.key);
    const flop = flopOf(tree, t);
    const trio = [...t.inSeats];
    const listed = new Map();
    for (let i = key.start; i < key.start + key.count; i += 1) {
      const x = lists.cells.subarray(i * CLIP_WIDTH, (i + 1) * CLIP_WIDTH);
      listed.set(`${x[0]},${x[1]},${x[2]}`, [x[3], x[4], x[5]]);
    }
    let weight = 0;
    for (let a = 0; a < C3; a += 1) {
      for (let b = 0; b < C3; b += 1) {
        for (let c = 0; c < C3; c += 1) {
          const cls = [a, b, c];
          // the reference's shares (rowShares of the ordering row) and realization (the synthetic definition)
          const raw = rowShares(Array.from({ length: ORDERINGS }, (_, o) => rowProb(rows, C3, cls, o)), [0, 1, 2], [0, 1, 2]);
          const er = raw.map((x, i) => x * realizationOf(clipEqr.definition, flop.band, flop.rel[trio[i]], cls[i]));
          const add = er.map((x) => x + (1 - sum(er)) / 3);
          const got = listed.get(cls.join());
          if (!add.some((x) => x < 0)) {
            assert.equal(got, undefined, `cell ${cls} has no share below 0 and is not listed`);
            continue;
          }
          assert.ok(got !== undefined, `cell ${cls} is listed`);
          const kept = add.map((x) => Math.max(0, x));
          const clipped = kept.map((x) => x / sum(kept));
          assert.ok(maxDiff(got, clipped.map((x, i) => x - add[i])) <= 1e-12, `cell ${cls}: the correction`);
          weight += m[a] * m[b] * m[c];
        }
      }
    }
    assert.ok(Math.abs(weight - key.weight) <= 1e-12, `${key.key}: the list's weight`);
  }
  // a list longer than its bound ends the preparation
  const longest = Math.max(...lists.keys.map((k) => k.count));
  assert.throws(() => clipLists(tree, tables, tiltedModel, { max: longest - 1 }), { code: 'PREFLOP_INTERNAL' });
  assert.doesNotThrow(() => clipLists(tree, tables, tiltedModel, { max: longest }));
});

test('O7: at full rank the decomposed solve with the correction lists is the exact per-cell clipped solve (1e-12)', () => {
  const { spec, tables } = clipSpec;
  const exact = createPreflopSolver(spec, tables, tiltedModel, { exact: true });
  const full = createPreflopSolver(spec, tables, tiltedModel, { exact: false, rank: C3 });
  exact.step(spec.maxIterations);
  full.step(spec.maxIterations);
  const a = exact.result();
  const b = full.result();
  assert.ok(a.icmClip.clippedMass > 0 && b.icmClip.cells > 0, 'the fixture clips');
  assert.ok(maxDiff(a.strategy, b.strategy) <= 1e-12, `strategy ${maxDiff(a.strategy, b.strategy)}`);
  assert.ok(maxDiff(a.ev, b.ev) <= 1e-12, `EV ${maxDiff(a.ev, b.ev)}`);
  assert.ok(maxDiff(a.classValue, b.classValue) <= 1e-12, 'node values');
  // the clipping figures of the last pass, each one: four seats, so every three-seat flop end has a folded seat whose
  // mass weighs the end's flop mass, clipped mass and correction alike in both paths
  for (const key of ['flopMass', 'clippedMass', 'correction', 'clippedShare']) {
    assert.ok(Math.abs(a.icmClip[key] - b.icmClip[key]) <= 1e-12, `the ${key} counted: ${a.icmClip[key]}, ${b.icmClip[key]}`);
  }
  assert.ok(a.icmClip.clippedMass < a.icmClip.flopMass, 'a clipped mass below the flop mass');
});

test('O7: clipping figures a holder answers outside what a part can compute break the solver before the pass counts: NaN, below 0, above the bound', () => {
  const { spec, tables } = clipSpec;
  // each pass's figures are reach masses of at most one and a correction below 4 per unit of mass (split.js CLIP_BOUNDS; the
  // masses' bound is one since implementation review r2)
  const run = (slot, value) => {
    const solve = splitSolve(spec, tables, tiltedModel, {
      threads: 2,
      tamper: (reply) => {
        if (reply.kind === 'bestResponse' && reply.iteration === 25 && slot !== null) reply.units[reply.units.length - 1].clip[slot] = value;
        return reply;
      },
    });
    let error = null;
    try { solve.step(25); } catch (e) { error = e; }
    return { error, state: solve.core.state };
  };
  const honest = run(null, 0);
  assert.equal(honest.error, null);
  assert.equal(honest.state.t, 25, 'the honest pass counts');
  assert.ok(honest.state.clip[1] > 0, 'the fixture clips');
  for (const [slot, bound] of [[0, 1], [1, 1], [2, 4]]) {
    for (const value of [Number.NaN, -1e-6, bound + 1e-8, Number.POSITIVE_INFINITY]) {
      const { error, state } = run(slot, value);
      assert.equal(error?.code, 'PREFLOP_WORKER_FAILED', `figure ${slot} = ${value}`);
      assert.equal(state.t, 24, `figure ${slot} = ${value}: the pass is not counted`);
      assert.equal(state.clip, null, `figure ${slot} = ${value}: no figures kept`);
    }
    // the bound itself is a figure a part can answer
    const atBound = run(slot, bound);
    assert.equal(atBound.error, null, `figure ${slot} = ${bound}`);
    assert.equal(atBound.state.t, 25, `figure ${slot} = ${bound} counts`);
  }
});

test('a three-seat end is never in the root part (two seats have entered the pot before it): the root\'s clipping figures are zero', () => {
  // why the root part's term in the clipping sums (split.js, profile.js) is zero in every supported tree: a unit
  // starts where the second seat enters the pot by an action of its own, a third seat in the pot is one more, and
  // no blind is all in by posting (15 BB at least, a blind and an ante at most 2 BB)
  for (const [stacks, ante] of [
    [[1500, 2200, 1800], 0], [[1500, 2200, 1800], 100], [[1500, 1700, 1500, 1500], 100],
    [[1500, 2000, 2500, 3000, 3500, 4000], 100], [new Array(9).fill(1500), 100], [new Array(9).fill(10000), 0],
  ]) {
    const { spec, tables } = icmSpec({ stacks, prizes: PRIZES, ante, eqr: clipEqr, maxIterations: 1 });
    const tree = buildTree(spec, tables);
    const three = tree.terminals.filter((t) => t.inSeats.length === 3);
    assert.ok(three.length > 0, `${stacks.length} seats: three-seat ends`);
    assert.ok(three.every((t) => t.unit >= 0), `${stacks.length} seats, ante ${ante}: every three-seat end is in a unit`);
  }
  const { spec, tables } = clipSpec;
  const prep = prepareSolve(spec, tables, tiltedModel, { exact: false });
  const root = createPart(prep.shared, -1);
  const tree = buildTree(spec, tables);
  const uniform = profileOf(tree, C3);
  root.edgeList.forEach((e, le) => root.average.set(uniform.subarray(e * C3, e * C3 + C3), le * C3));
  root.forward(root.average, null);
  root.leaves();
  assert.deepEqual([...root.clipStats], [0, 0, 0]);
});

// --- O9: the 16-term ICM path is pinned

test('O9: the 16-term ICM path is pinned: a four-seat solve on 20 classes (rank 16, mixed ends) gives the blocks it gave', () => {
  const model = modelOf(20, 7);
  const { spec, tables } = icmSpec({ stacks: [10000, 10000, 10000, 1500], prizes: PRIZES, maxIterations: 12 });
  const solver = createPreflopSolver(spec, tables, model, { exact: false });
  while (!solver.step(4).done);
  const bytes = encodeResult(solver.result());
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + length)));
  assert.ok(header.abstraction.includes('three-way-rank-16'), header.abstraction.join(','));
  assert.equal(header.utility.kind, 'icm');
  assert.equal(header.iterations, 12);
  assert.equal(sha(bytes.subarray(12 + length)), 'b79cd92d91d2225535ee56d6c5321671a9232e9a4635de962d5cd1b7ae3bcdfb');
});

// --- O2 (2): exchangeable seats with 16 terms

test('O2 (2): two exchangeable seats keep each other\'s values with 16 terms and exact (20 classes whose two A2 owners differ)', () => {
  const C = 20;
  const model = modelOf(C, 7);
  const rows = orderRowsOf(model);
  // the two owners of P(x > y = z) give two different rank-16 approximations of some cell
  const F = decomposeIcm(model, rows, { rank: 16, orders: true });
  let apart = 0;
  for (let x = 0; x < C; x += 1) {
    for (let y = 0; y < C; y += 1) {
      for (let z = 0; z < C; z += 1) apart = Math.max(apart, Math.abs(rebuilt(F, 'A2', y, x, z) - rebuilt(F, 'A2', z, x, y)));
    }
  }
  assert.ok(apart > 1e-6, `the two A2 owners differ by ${apart}`);
  const { spec, tables } = icmSpec({ stacks: [1500, 1500, 1500, 1500], prizes: PRIZES });
  const tree = buildTree(spec, tables);
  // "0a 1c 2f 3c": seats 0 and 1 put 1500 each and are eligible for both pots; the BB (1400 and the ante) is not
  // exchangeable with them
  const end = tree.terminals.find((t) => t.history === '0a 1c 2f 3c');
  assert.ok(end !== undefined && end.kind === 'allin');
  assert.deepEqual([end.live[0], end.live[1]], [1500, 1500]);
  assert.ok(end.live[3] < 1500);
  const pots = potsOf(tree, end);
  assert.ok(pots.length >= 2 && pots.every((pot) => pot.eligible.includes(0) && pot.eligible.includes(1)), JSON.stringify(pots));
  const node = (history) => tree.nodes.find((x) => x.history === history);
  const shove = node('');
  const call = node('0a');
  assert.deepEqual([shove.seat, call.seat], [0, 1]);
  const p = (c) => 0.2 + (0.6 * ((c * 7) % C)) / C;
  const q = (c) => 0.9 - (0.5 * ((c * 3) % C)) / C;
  const f = (c) => 0.3 + 0.02 * c;
  const g = (c) => 0.85 - 0.03 * c;
  const actionOf = (nd, i) => nd.actions[i];
  // seat 0 shoves with p, seat 1 calls with q (or swapped); seat 2 folds with f; the BB calls with g
  const profile = (s0, s1) => profileOf(tree, C, (nd, c, i) => {
    if (nd === shove) return actionOf(nd, i) === 'a' ? s0(c) : actionOf(nd, i) === 'f' ? 1 - s0(c) : 0;
    if (nd === call) return actionOf(nd, i) === 'c' ? s1(c) : 1 - s1(c);
    if (nd.history === '0a 1c') return actionOf(nd, i) === 'f' ? f(c) : (1 - f(c)) / (nd.actions.length - 1);
    if (nd.history.startsWith('0a 1c')) return actionOf(nd, i) === 'c' ? g(c) : actionOf(nd, i) === 'f' ? 1 - g(c) : 0;
    return undefined;
  });
  const edgesAfter = tree.nodes.filter((nd) => nd.history.startsWith('0a 1c')).flatMap((nd) => nd.actions.map((_, i) => nd.edge0 + i));
  assert.ok(edgesAfter.length >= 4);
  const always = () => 1;
  for (const options of [{ exact: true }, { exact: false, rank: 16 }]) {
    const label = options.exact ? 'exact' : '16 terms';
    // swapping the two seats' reaches leaves the other seats' values after "0a 1c"
    const one = evaluateProfile(spec, tables, model, profile(p, q), options);
    const two = evaluateProfile(spec, tables, model, profile(q, p), options);
    for (const e of edgesAfter) {
      // (implementation review r2) the design's 1e-12 on the values themselves, in chips (measured: below 1e-14)
      const de = maxDiff(one.edgeValues.subarray(e * C, e * C + C), two.edgeValues.subarray(e * C, e * C + C));
      assert.ok(de <= 1e-12, `${label}: edge ${e} differs by ${de}`);
    }
    // with both always in, seat 0's value of class c (its shove) is seat 1's (its call)
    const both = evaluateProfile(spec, tables, model, profile(always, always), options);
    const shoveEdge = shove.edge0 + shove.actions.indexOf('a');
    const callEdge = call.edge0 + call.actions.indexOf('c');
    const d = maxDiff(both.edgeValues.subarray(shoveEdge * C, shoveEdge * C + C), both.edgeValues.subarray(callEdge * C, callEdge * C + C));
    assert.ok(d <= 1e-12, `${label}: seat 0 and seat 1 differ by ${d}`);
  }
});

// --- O13: the baseline

test('O13: a seat of the same utility at every outcome gets that constant times its mass with 4 terms; the EV adds up to zero', () => {
  const C = 20;
  const model = modelOf(C, 7);
  const rank = 4;
  // the rank-4 orderings of some cell do not add up to the row's total
  const F = decomposeIcm(model, orderRowsOf(model), { rank, orders: true });
  const rows = orderRowsOf(model);
  let off = 0;
  for (let a = 0; a < C; a += 1) {
    for (let b = 0; b < C; b += 1) {
      const cls = [a, b, (a + 2 * b) % C];
      const approx = sum(ORDERING_TERMS.map((terms) => termsSum(terms, cls, (family, owner, row, col) => rebuilt(F, family, owner, row, col))));
      const exact = sum(Array.from({ length: ORDERINGS }, (_, o) => rowProb(rows, C, cls, o)));
      off = Math.max(off, Math.abs(approx - exact));
    }
  }
  assert.ok(off > 1e-6, `the approximated orderings miss the total by ${off}`);
  // winner-take-all on the ICM path: a folded seat's utility is minus what it put in, whatever the outcome; its fold
  // edges take that constant times the others' mass, as the chip solve writes them
  const stacks = [1500, 3000, 2500, 2000];
  const wta = icmSpec({ stacks, prizes: [10000] });
  const chip = icmSpec({ stacks });
  const chipModel = independentModel(modelSnapshot(p2IndependentModel(independentInput(C, 7))));
  const tree = buildTree(wta.spec, wta.tables);
  const strategy = profileOf(tree, C);
  const a = evaluateProfile(wta.spec, wta.tables, model, strategy, { exact: false, rank });
  const b = evaluateProfile(chip.spec, chip.tables, chipModel, strategy, { exact: false, rank });
  const folds = tree.nodes.flatMap((nd) => nd.actions.map((x, i) => (x === 'f' ? nd.edge0 + i : -1))).filter((e) => e >= 0);
  assert.ok(folds.length > 10);
  for (const e of folds) {
    // (implementation review r2: the design's 1e-12, in chips; measured below 1e-14)
    const df = maxDiff(a.edgeValues.subarray(e * C, e * C + C), b.edgeValues.subarray(e * C, e * C + C));
    assert.ok(df <= 1e-12, `fold edge ${e} differs by ${df}`);
  }
  // the four-term values of the seats in the pot are not chip EV: the approximation is used
  assert.ok(maxDiff(a.edgeValues, b.edgeValues) > 1e-6);
  // with prizes below first place the EV still adds up to zero, solve and fixed profile
  const icm = icmSpec({ stacks, prizes: PRIZES, maxIterations: 4 });
  const solver = createPreflopSolver(icm.spec, icm.tables, model, { exact: false, rank });
  solver.step(4);
  assert.ok(Math.abs(sum(solver.result().ev)) <= TOL, `EV sum ${sum(solver.result().ev)}`);
  assert.ok(Math.abs(sum(evaluateProfile(icm.spec, icm.tables, model, strategy, { exact: false, rank }).ev)) <= TOL);
  // (implementation review r1) end by end, so that errors of opposite sign at two ends cannot cancel: a pure profile that every
  // class plays down to one end reaches that end alone, and the seats' values there add up to zero on the decomposed path
  const icmTree = buildTree(icm.spec, icm.tables);
  const pathTo = (t) => {
    const tokens = t.history === '' ? [] : t.history.split(' ');
    return (node, c, i) => {
      const h = node.history === '' ? [] : node.history.split(' ');
      if (h.length >= tokens.length || h.some((x, j) => x !== tokens[j])) return undefined;
      return Number(node.actions[i] === tokens[h.length].slice(String(node.seat).length));
    };
  };
  // (the three-seat ends are the decomposed ones: all-in and flop)
  const decomposed = icmTree.terminals.filter((t) => t.inSeats.length === 3);
  assert.ok(decomposed.some((t) => t.kind === 'allin') && decomposed.some((t) => t.kind === 'flop'), 'three-seat all-in and flop ends');
  for (const t of decomposed) {
    const pure = profileOf(icmTree, C, pathTo(t));
    const ev = evaluateProfile(icm.spec, icm.tables, model, pure, { exact: false, rank }).ev;
    assert.ok(Math.abs(sum(ev)) <= TOL, `the end "${t.history}": EV sum ${sum(ev)}`);
    assert.ok(ev.some((x) => Math.abs(x) > 1e-6), `the end "${t.history}" is reached`);
  }
});

// --- O14: the published range

test('O14: an EV outside the prize range fails before it is published; a decomposed solve widens the range', () => {
  const C = 5;
  const model = modelOf(C, 13);
  const stacks = [10000, 10000, 10000, 1500];
  const short = 3;
  const { spec, tables } = icmSpec({ stacks, prizes: PRIZES, maxIterations: 50 });
  const tree = buildTree(spec, tables);
  // the range of DESIGN §13.8: minus the short seat's start equity in prize-equivalent BB, widened by a tenth of the
  // chips in play
  const chips = sum(stacks);
  const equity = handValues(stacks, stacks.map((x) => x * SCALE), PRIZES)[short];
  const low = (-equity * chips) / sum(PRIZES) / 100;
  assert.ok(Math.abs(low - -21.06) < 0.01, `the exact lower end ${low}`);
  assert.ok(Math.abs(low - chips / 1000 - -52.56) < 0.01, 'the widened lower end');
  // a unit's root-vector slot of the short seat moves its EV one BB per BB
  let found = null;
  tree.units.forEach((unit, u) => {
    let at = 0;
    for (const slot of unit.outside) {
      if (found === null && slot.kind === SLOT_ROOT_VECTOR && slot.dest === short) found = [u, at];
      at += slot.kind === SLOT_ROOT_SCALAR ? 1 : C + 1;
    }
  });
  assert.ok(found !== null, 'the short seat has a root-vector slot');
  const [u, at] = found;
  const run = (options, value) => {
    const solve = splitSolve(spec, tables, model, {
      ...options,
      threads: 2,
      tamper: (reply) => {
        if (reply.kind === 'bestResponse' && reply.iteration === 25 && value !== null) {
          const x = reply.units.find((y) => y.unit === u);
          x.t[at] = value(x.t[at]);
        }
        return reply;
      },
    });
    try { solve.step(25); } catch (error) { assert.equal(error.code, 'PREFLOP_WORKER_FAILED'); }
    return solve.core.state;
  };
  for (const [label, options, passes] of [
    ['exact', { exact: true }, { '-20': true, '-22': false, '-53': false }],
    ['decomposed', { exact: false }, { '-20': true, '-22': true, '-53': false }],
  ]) {
    const base = run(options, null);
    assert.ok(base.ev !== null && base.ev[short] > -20, `${label}: the honest EV ${base.ev?.[short]}`);
    for (const [target, ok] of Object.entries(passes)) {
      const state = run(options, (t) => t + (Number(target) - base.ev[short]) * 100);
      if (ok) {
        assert.equal(state.t, 25, `${label}: ${target} BB is counted`);
        assert.ok(Math.abs(state.ev[short] - Number(target)) < 1e-6, `${label}: the EV is ${state.ev[short]}`);
      } else {
        assert.equal(state.ev, null, `${label}: ${target} BB is not published`);
        assert.equal(state.t, 24, `${label}: ${target} BB is not counted`);
      }
    }
  }
});

// --- O10: the clipping figures add up in unit order

test('O10: the per-unit sums add up in unit order whatever the order they arrive in', () => {
  const entries = [
    { unit: -1, values: Float64Array.of(1e16, 0, 1) },
    { unit: 0, values: Float64Array.of(1, 1e16, 1) },
    { unit: 1, values: Float64Array.of(-1e16, 1, 1) },
    { unit: 2, values: Float64Array.of(1, -1e16, 1) },
  ];
  const inOrder = sumByUnit(entries, 3);
  // the unit order's sum of the first column: ((1e16 + 1) - 1e16) + 1 = 1; another order gives 2 or 0
  assert.equal(inOrder[0], 1);
  for (const order of [[0, 1, 2, 3], [0, 2, 1, 3], [3, 2, 1, 0], [1, 3, 0, 2]]) {
    assert.deepEqual([...sumByUnit(order.map((i) => entries[i]), 3)], [...inOrder], `arrival order ${order}`);
  }
  let naive = 0;
  for (const i of [0, 2, 1, 3]) naive += entries[i].values[0];
  assert.notEqual(naive, inOrder[0], 'the fixture is one whose sum depends on the order');
  assert.throws(() => sumByUnit([entries[0], entries[1], { ...entries[1] }], 3), { code: 'PREFLOP_INTERNAL' });
});

const PINNED = {
  'four seats 16 terms, clipping': '849ae18f95446fc58d355a6605e29e3051193c36e01a74d553bf2009b01dd16e',
};

test('O10: one to three holders and any answer order give the same ICM bytes (four seats 16 terms with clipping)', () => {
  const C = 20;
  const cases = {
    'four seats 16 terms, clipping': () => ({
      ...icmSpec({
        stacks: [1500, 1700, 1500, 1500], prizes: PRIZES, eqr: syntheticEqr(C, 4, { clip: true }), maxIterations: 6,
      }),
      model: modelOf(C, 13, { tilt: 30 }),
      options: { exact: false },
    }),
  };
  for (const [name, make] of Object.entries(cases)) {
    const { spec, tables, model, options } = make();
    const solver = createPreflopSolver(spec, tables, model, options);
    solver.step(spec.maxIterations);
    const result = solver.result();
    assert.ok(result.icmClip.cells > 0, `${name}: clipping lists`);
    const bytes = encodeResult(result);
    for (const threads of [0, 1, 2, 3]) {
      for (const [how, arrange] of [['as answered', null], ['reversed', (units) => [...units].reverse()], ['shuffled', shuffled(threads + 11)]]) {
        const run = splitSolve(spec, tables, model, { ...options, threads, arrange });
        run.step();
        assert.deepEqual(encodeResult(run.result()), bytes, `${name}: ${threads} threads, ${how}`);
      }
    }
    assert.equal(sha(bytes), PINNED[name], `${name}: the pinned bytes`);
  }
});

test('the exact preparation keeps the ordering rows and a decomposed one does not need them after decomposing', () => {
  const model = modelOf(C3, 13);
  const { spec, tables } = icmSpec({ stacks: [1500, 1700, 1500, 1500], prizes: PRIZES });
  const exact = prepareSolve(spec, tables, model, { exact: true });
  assert.ok(exact.shared.icm.orderRows !== null, 'exact: the rows');
  const decomposed = prepareSolve(spec, tables, model, { exact: false, rank: C3 });
  assert.ok(decomposed.shared.factors.icm !== null, 'decomposed: the factors');
});
