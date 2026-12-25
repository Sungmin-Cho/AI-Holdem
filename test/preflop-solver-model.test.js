// B4 and B16 of #498 PR-A (DESIGN §4.3): the joint models keep exact card removal in their weights, read the
// sources' outcome rows as given, check the share invariants, and carry an identity that tells apart any two bundles
// whose rows differ.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

import { independentModel, jointModel, tableModelIdentity } from '../training/preflop-solver/model.js';
import { createPreflopSolver } from '../training/preflop-solver/solver.js';
import { resolveSpec } from '../training/preflop-solver/spec.js';
import { specHash } from '../training/preflop-solver/identity.js';
import { pairSource } from '../training/pushfold/pf-source.js';
import { disjointPairCount, disjointTripleCount, openAllin2 } from '../training/pushfold/allin-tables.js';
import { independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import { WEAK_ORDERINGS } from '../training/pushfold/allin-format.js';
import { HAND_CLASS_INDEX, combosOfClass } from '../shared/poker-eval.js';
import { guarded } from './helpers/pushfold-fixtures.mjs';
import { independentInput, syntheticBundle } from './helpers/preflop-sources.mjs';

const pairBytes = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
const pairSha = createHash('sha256').update(pairBytes).digest('hex');
const realPair = pairSource(openAllin2(pairBytes, pairSha));

test('B4: the two-seat joint weights are the card-disjoint deal counts, not the product of the marginals', () => {
  const model = jointModel(2, { pair: realPair }, { pair: pairSha });
  const C = model.classes;
  const AA = HAND_CLASS_INDEX.AA;
  const KK = HAND_CLASS_INDEX.KK;
  const AKs = HAND_CLASS_INDEX.AKs;
  const o72 = HAND_CLASS_INDEX['72o'];
  const total = 1326 * 1225; // ordered card-disjoint deals of two hands
  for (const [a, b] of [[AA, AA], [AA, KK], [AA, AKs], [AKs, AKs], [o72, AA]]) {
    assert.equal(model.pairW[a * C + b] * total, disjointPairCount(a, b), `${a},${b}`);
  }
  assert.equal(disjointPairCount(AA, AA), 6);
  const product = (combosOfClass('AA').length / 1326) ** 2;
  assert.ok(Math.abs(model.pairW[AA * C + AA] - product) > 1e-6); // card removal is in the weight
  // the pair equity is the first seat's wins plus half its ties, complementary across the two orders
  assert.ok(Math.abs(model.pairE[AA * C + o72] + model.pairE[o72 * C + AA] - 1) < 1e-12);
  assert.ok(model.pairE[AA * C + o72] > 0.8);
  assert.deepEqual(model.identity, { kind: 'tables', players: 2, classes: 169, builder: 1, pair: pairSha, triple: null });
});

test('B4: the three-seat joint weights follow disjointTripleCount; a weightless cell is never asked for outcomes', () => {
  const real = [HAND_CLASS_INDEX.AA, HAND_CLASS_INDEX.KK, HAND_CLASS_INDEX.AKs, HAND_CLASS_INDEX['72o']];
  const C = real.length;
  const bundle = syntheticBundle(C, 11, {
    pairWeight: (a, b) => disjointPairCount(real[a], real[b]),
    tripleWeight: (a, b, c) => disjointTripleCount(real[a], real[b], real[c]),
  });
  const pair = guarded(bundle.pair);
  const triple = guarded(bundle.triple);
  const model = jointModel(3, { pair, triple });
  let total = 0;
  for (let a = 0; a < C; a += 1) for (let b = 0; b < C; b += 1) for (let c = 0; c < C; c += 1) total += disjointTripleCount(real[a], real[b], real[c]);
  const at = (a, b, c) => (a * C + b) * C + c;
  assert.equal(model.W3[at(0, 0, 0)], 0); // three aces' hands cannot be dealt
  assert.equal(model.W3[at(0, 0, 1)] * total, disjointTripleCount(real[0], real[0], real[1]));
  assert.ok(triple.calls.outcomes > 0 && triple.calls.outcomes < C ** 3);
  const x = at(0, 1, 2);
  assert.ok(Math.abs(model.WS[0][x] + model.WS[1][x] + model.WS[2][x] - model.W3[x]) < 1e-15);
  assert.ok(Math.abs(model.WQ01[x] / model.W3[x] + model.WQ01[at(1, 0, 2)] / model.W3[at(1, 0, 2)] - 1) < 1e-12);
});

test('a joint model may weigh the seats asymmetrically (the B3 toy: the small blind holds H or L, the big blind M)', () => {
  const H = 0; const L = 1; const M = 2;
  const bundle = syntheticBundle(3, 5, { pairWeight: (a, b) => ((a === H || a === L) && b === M ? 1 : 0) });
  const model = jointModel(2, { pair: bundle.pair });
  assert.equal(model.pairW[H * 3 + M], 0.5);
  assert.equal(model.pairW[M * 3 + H], 0);
  assert.equal(model.pairW[L * 3 + M], 0.5);
});

test('three seats: a flop end after a fold reads the pair equity of a pair the pair source deals only the other way round', () => {
  // the triple source deals only (1, 2, 0): seats 0 and 2 hold classes 1 and 0, a pair the pair source deals only as
  // (0, 1); its equity is the complement, not the 0 of an empty cell
  const onlyTriple = (a, b, c) => (a === 1 && b === 2 && c === 0 ? 1 : 0);
  const oneWay = syntheticBundle(3, 17, { pairWeight: (a, b) => (a === 1 && b === 0 ? 0 : 1), tripleWeight: onlyTriple });
  const bothWays = syntheticBundle(3, 17, { pairWeight: () => 1, tripleWeight: onlyTriple });
  const model = jointModel(3, oneWay);
  assert.equal(model.pairW[1 * 3 + 0], 0);
  assert.ok(Math.abs(model.pairE[1 * 3 + 0] - (1 - model.pairE[0 * 3 + 1])) <= 1e-15);
  assert.ok(model.pairE[1 * 3 + 0] > 0.5, 'class 1 is the stronger');
  // the solve is the one whose pair source deals the pair both ways
  const { spec, tables } = resolveSpec({
    schema: 1, seats: 3, stacks: [1500, 1500, 1500], ante: 100, eqr: 'none', maxIterations: 30, gainTarget: 1e-12,
  });
  const solve = (bundle) => {
    const solver = createPreflopSolver(spec, tables, jointModel(3, bundle), { exact: true });
    solver.step(30);
    return solver.result();
  };
  const a = solve(oneWay);
  const b = solve(bothWays);
  for (let s = 0; s < 3; s += 1) assert.ok(Math.abs(a.ev[s] - b.ev[s]) <= 1e-9, `EV of seat ${s}: ${a.ev[s]} and ${b.ev[s]}`);
  // a pair a dealt triple needs that the pair source deals neither way is refused
  const neither = syntheticBundle(3, 17, { pairWeight: (x, y) => (x + y === 1 ? 0 : 1), tripleWeight: onlyTriple });
  assert.throws(() => jointModel(3, neither), { code: 'PREFLOP_SPEC_INVALID' });
});

test('a source that breaks a share invariant is refused', () => {
  const bundle = syntheticBundle(3, 9);
  const skewedPair = { ...bundle.pair, outcomes: (a, b) => (a === 0 && b === 1 ? [0.9, 0, 0.1] : bundle.pair.outcomes(a, b)) };
  assert.throws(() => jointModel(2, { pair: skewedPair }), { code: 'PREFLOP_SPEC_INVALID' });
  const order = bundle.triple.outcomes;
  const skewedTriple = {
    ...bundle.triple,
    // the cell (0,1,2) gets a row that is not the sorted row laid out again
    outcomes: (a, b, c) => (a === 0 && b === 1 && c === 2 ? Array.from({ length: 13 }, (_, o) => (o === 4 ? 1 : 0)) : order(a, b, c)),
  };
  assert.throws(() => jointModel(3, { pair: bundle.pair, triple: skewedTriple }), { code: 'PREFLOP_SPEC_INVALID' });
  assert.throws(() => jointModel(3, { pair: bundle.pair }), { code: 'PREFLOP_SPEC_INVALID' });
  assert.throws(() => jointModel(4, { pair: bundle.pair, triple: bundle.triple }), { code: 'PREFLOP_SPEC_INVALID' });
});

test('weights each finite whose total is not (a double overflows) are refused, not normalized to zeros that deal nothing', () => {
  const huge = () => 1e308;
  assert.throws(() => jointModel(2, syntheticBundle(3, 5, { pairWeight: huge })), { code: 'PREFLOP_SPEC_INVALID', message: /add up/ });
  assert.throws(() => jointModel(3, syntheticBundle(3, 5, { tripleWeight: huge })), { code: 'PREFLOP_SPEC_INVALID', message: /add up/ });
  const C = 3;
  const pair = new Float64Array(C * C * 3);
  for (let cell = 0; cell < C * C; cell += 1) pair[cell * 3 + 1] = 1; // every pair a chop
  assert.throws(() => independentModel({ weight: Float64Array.of(1e308, 1e308, 1e308), pair, triple: null }), { code: 'PREFLOP_SPEC_INVALID', message: /add up/ });
  assert.throws(() => independentModel({ weight: Float64Array.of(0, 0, 0), pair, triple: null }), { code: 'PREFLOP_SPEC_INVALID', message: /add up/ });
  // the same shapes with a total a double holds are models
  assert.equal(jointModel(2, syntheticBundle(3, 5, { pairWeight: () => 1e300 })).classes, 3);
  assert.equal(independentModel({ weight: Float64Array.of(1e300, 1e300, 1e300), pair, triple: null }).classes, 3);
});

test('a pair dealt with a positive weight that normalizes to zero still gives its equity to the three-seat ends', () => {
  // every weight positive and the total finite; the diagonal's share of it is below the smallest double
  const pairWeight = (a, b) => (a === b ? 1e-300 : 1e300);
  const model = jointModel(3, syntheticBundle(2, 33, { pairWeight }));
  assert.equal(model.classes, 2);
  // the equity is the source's own, bit for bit the equity of the same rows dealt with ordinary weights: the diagonal
  // keeps its 0.5, not a zero for a weight that normalized away
  const ordinary = jointModel(3, syntheticBundle(2, 33));
  assert.deepEqual([model.pairW[0], model.pairW[3]], [0, 0]);
  assert.deepEqual(model.pairE, ordinary.pairE);
  assert.deepEqual([model.pairE[0], model.pairE[3]], [0.5, 0.5]);
  // one direction of a pair normalizing to zero keeps its own equity too, not the complement of the other direction
  // (which differs from it by a rounding, and a rounding grows over the iterations)
  const oneWay = jointModel(3, syntheticBundle(2, 5, { pairWeight: (a, b) => (a === 0 && b === 1 ? 1e-300 : 1e300) }));
  const oneWayOrdinary = jointModel(3, syntheticBundle(2, 5));
  assert.equal(oneWay.pairW[1], 0);
  assert.deepEqual(oneWay.pairE, oneWayOrdinary.pairE);
  // such a pair is still held to the share invariants: shares of 0 against 1 and of 1 against 0 that do not add up
  // to one are refused (the two cells normalize to zero here)
  const across = (a, b) => (a === b ? 1e300 : 1e-300);
  const bundle = syntheticBundle(2, 33, { pairWeight: across });
  const skewed = { ...bundle.pair, outcomes: (a, b) => (a === 0 && b === 1 ? [1, 0, 0] : bundle.pair.outcomes(a, b)) };
  assert.throws(() => jointModel(3, { pair: skewed, triple: bundle.triple }), { code: 'PREFLOP_SPEC_INVALID', message: /pair shares/ });
});

test('B16: the identity hashes the rows of every source of the bundle', () => {
  const a = jointModel(3, syntheticBundle(4, 21));
  const again = jointModel(3, syntheticBundle(4, 21));
  assert.deepEqual(again.identity, a.identity);
  assert.equal(a.identity.kind, 'content');
  // the pair rows alone differ: the triple rows (W, S, Q) are the same, the identity is not
  const base = syntheticBundle(4, 21);
  const otherPair = syntheticBundle(4, 22).pair;
  const pairOnly = jointModel(3, { pair: otherPair, triple: base.triple });
  assert.deepEqual(pairOnly.WQ01, a.WQ01);
  assert.notDeepEqual(pairOnly.pairE, a.pairE);
  assert.notEqual(pairOnly.identity.sha, a.identity.sha);
  // the triple rows alone differ
  const tripleOnly = jointModel(3, { pair: base.pair, triple: syntheticBundle(4, 23).triple });
  assert.notEqual(tripleOnly.identity.sha, a.identity.sha);
  assert.notDeepEqual(tripleOnly.WQ01, a.WQ01);
});

const solveOf = (seats, model, iterations = 20) => {
  const { spec, tables } = resolveSpec({
    schema: 1, seats, stacks: new Array(seats).fill(1500), ante: 100, eqr: 'none', maxIterations: iterations, gainTarget: 1e-12,
  });
  const solver = createPreflopSolver(spec, tables, model, { exact: true });
  solver.step(iterations);
  return { hash: specHash(spec, tables, model.identity, { exact: true, rank: 16 }), result: solver.result() };
};
const evGap = (x, y) => Math.max(...x.result.ev.map((v, i) => Math.abs(v - y.result.ev[i])));

test('B16: a change of the pairwise shares alone (second and third places swapped, the winner kept) is another model and another solve', () => {
  const base = syntheticBundle(4, 21);
  // every strict order of the three seats: the seats in second and third place change places
  const swapped = WEAK_ORDERINGS.map((ranks) => {
    const next = new Set(ranks).size === 3 ? ranks.map((r) => (r === 0 ? 0 : 3 - r)) : ranks;
    return WEAK_ORDERINGS.findIndex((w) => w.every((r, i) => r === next[i]));
  });
  assert.ok(swapped.every((o) => o >= 0) && swapped.some((o, i) => o !== i));
  const qOnly = {
    ...base.triple,
    outcomes: (a, b, c) => {
      const row = base.triple.outcomes(a, b, c);
      const out = new Array(13).fill(0);
      row.forEach((p, o) => { out[swapped[o]] += p; });
      return out;
    },
  };
  const a = jointModel(3, base);
  const q = jointModel(3, { pair: base.pair, triple: qOnly });
  for (let s = 0; s < 3; s += 1) for (let i = 0; i < 64; i += 1) assert.ok(Math.abs(a.WS[s][i] - q.WS[s][i]) <= 1e-15, 'the three-way shares are the same');
  assert.ok(['WQ01', 'WQ02', 'WQ12'].some((f) => a[f].some((x, i) => Math.abs(x - q[f][i]) > 1e-6)), 'the pairwise shares are not');
  assert.notEqual(q.identity.sha, a.identity.sha);
  const sa = solveOf(3, a);
  const sq = solveOf(3, q);
  assert.notEqual(sq.hash, sa.hash);
  assert.ok(evGap(sa, sq) > 1e-6, `the side pot of the big blind's ante pays by Q: EV moves by ${evGap(sa, sq)}`);
});

test('B16: a change of the pair rows alone is another spec hash and another value of the flop ends after a fold', () => {
  const base = syntheticBundle(4, 21);
  const a = jointModel(3, base);
  const pairOnly = jointModel(3, { pair: syntheticBundle(4, 22).pair, triple: base.triple });
  const sa = solveOf(3, a);
  const sp = solveOf(3, pairOnly);
  assert.notEqual(sp.hash, sa.hash);
  assert.ok(evGap(sa, sp) > 1e-6, `EV moves by ${evGap(sa, sp)}`);
  // the same bundle again is the same spec hash and the same bytes of value
  const again = solveOf(3, jointModel(3, syntheticBundle(4, 21)));
  assert.equal(again.hash, sa.hash);
  assert.deepEqual(again.result.ev, sa.result.ev);
});

test('B16: the same shares from different outcome distributions are different models', () => {
  const C = 2;
  const weight = (x, y, z) => (x === y && y === z ? 0 : 1);
  const pair = syntheticBundle(C, 3).pair;
  const tieAlways = { players: 3, classes: C, rankVectors: WEAK_ORDERINGS, weight, outcomes: () => WEAK_ORDERINGS.map((_, o) => (o === 0 ? 1 : 0)) };
  const strict = WEAK_ORDERINGS.map((ranks) => (new Set(ranks).size === 3 ? 1 / 6 : 0));
  const sixStrict = { players: 3, classes: C, rankVectors: WEAK_ORDERINGS, weight, outcomes: () => strict.slice() };
  const tie = jointModel(3, { pair, triple: tieAlways });
  const six = jointModel(3, { pair, triple: sixStrict });
  for (const family of ['WQ01', 'WQ02', 'WQ12']) for (let i = 0; i < C ** 3; i += 1) assert.ok(Math.abs(tie[family][i] - six[family][i]) < 1e-15);
  for (let s = 0; s < 3; s += 1) for (let i = 0; i < C ** 3; i += 1) assert.ok(Math.abs(tie.WS[s][i] - six.WS[s][i]) < 1e-15);
  assert.notEqual(tie.identity.sha, six.identity.sha);
  // the identity is in the spec hash: the same spec on the two models is two solves
  const { spec, tables } = resolveSpec({ schema: 1, seats: 3, stacks: [1500, 1500, 1500], eqr: 'none' });
  const hashOf = (model) => specHash(spec, tables, model.identity, { exact: false, rank: 2 });
  assert.notEqual(hashOf(tie), hashOf(six));
  assert.equal(hashOf(jointModel(3, { pair, triple: sixStrict })), hashOf(six));
});

test('the independent model reads P2\'s snapshot: Float32 rows times the row scale, as pf-indep.js does', () => {
  const input = independentInput(5, 13);
  const snapshot = modelSnapshot(p2IndependentModel(input));
  const model = independentModel(snapshot);
  const C = 5;
  const cell = (1 * C + 3) * C + 4;
  let s0 = 0;
  WEAK_ORDERINGS.forEach((ranks, o) => {
    const best = Math.min(...ranks);
    const winners = ranks.filter((r) => r === best).length;
    if (ranks[0] === best) s0 += (snapshot.triple.probs[cell * 13 + o] * snapshot.triple.scale[cell]) / winners;
  });
  assert.ok(Math.abs(model.S[cell] - s0) < 1e-15);
  assert.notEqual(snapshot.triple.scale[cell], 1);
  let mass = 0;
  for (const m of model.m) mass += m;
  assert.ok(Math.abs(mass - 1) < 1e-15);
  assert.equal(model.identity.kind, 'content');
  const other = independentModel(modelSnapshot(p2IndependentModel(independentInput(5, 14))));
  assert.notEqual(other.identity.sha, model.identity.sha);
  assert.deepEqual(independentModel(snapshot, { pair: 'p'.repeat(64), triple: 't'.repeat(64) }).identity,
    { kind: 'tables', players: 'independent', classes: 5, builder: 1, pair: 'p'.repeat(64), triple: 't'.repeat(64) });
});

// #498 PR-B1 (DESIGN §11.4): the lab names a solve before it reads a table, so it makes the identity of a table model from
// the model's kind, its class count and the committed pins alone. The models make theirs with the same function: what the
// service hashes is what the solve hashes. The expected objects are written out here, not made by the function.
test('B1: the identity of a table model is made from its kind, its class count and the pins, as the models carry it', () => {
  const P = 'a'.repeat(64);
  const T = 'b'.repeat(64);
  assert.deepEqual(tableModelIdentity({ kind: 'joint2', classes: 169, pins: { pair: P, triple: T } }),
    { kind: 'tables', players: 2, classes: 169, builder: 1, pair: P, triple: null });
  assert.deepEqual(tableModelIdentity({ kind: 'joint3', classes: 169, pins: { pair: P, triple: T } }),
    { kind: 'tables', players: 3, classes: 169, builder: 1, pair: P, triple: T });
  assert.deepEqual(tableModelIdentity({ kind: 'independent', classes: 169, pins: { pair: P, triple: T } }),
    { kind: 'tables', players: 'independent', classes: 169, builder: 1, pair: P, triple: T });
  assert.deepEqual(tableModelIdentity({ kind: 'independent', classes: 5, pins: { pair: P } }),
    { kind: 'tables', players: 'independent', classes: 5, builder: 1, pair: P, triple: null });
  // every input is in it: one pin, the kind or the class count changed is another identity
  const base = { kind: 'joint3', classes: 169, pins: { pair: P, triple: T } };
  const key = (input) => JSON.stringify(tableModelIdentity(input));
  const variants = [base, { ...base, pins: { pair: 'c'.repeat(64), triple: T } }, { ...base, pins: { pair: P, triple: 'c'.repeat(64) } },
    { ...base, kind: 'independent' }, { ...base, classes: 168 }];
  assert.equal(new Set(variants.map(key)).size, variants.length);
  // what is not a model kind, a class count or a pin is refused, not named
  for (const bad of [{ ...base, kind: 'joint4' }, { ...base, classes: 0 }, { ...base, classes: 1.5 }, { ...base, pins: { pair: 'a'.repeat(63), triple: T } }, { ...base, pins: { pair: 64, triple: T } },
    { ...base, pins: { pair: P, triple: null } }, { kind: 'joint2', classes: 169, pins: {} }]) {
    assert.throws(() => tableModelIdentity(bad), { code: 'PREFLOP_SPEC_INVALID' }, JSON.stringify(bad));
  }
});

test('B1: the joint and independent models of tables carry the identity tableModelIdentity makes', () => {
  const pair = jointModel(2, { pair: realPair }, { pair: pairSha });
  assert.deepEqual(pair.identity, tableModelIdentity({ kind: 'joint2', classes: 169, pins: { pair: pairSha } }));
  const real = [HAND_CLASS_INDEX.AA, HAND_CLASS_INDEX.KK, HAND_CLASS_INDEX.AKs, HAND_CLASS_INDEX['72o']];
  const bundle = syntheticBundle(real.length, 11, {
    pairWeight: (a, b) => disjointPairCount(real[a], real[b]),
    tripleWeight: (a, b, c) => disjointTripleCount(real[a], real[b], real[c]),
  });
  const pins = { pair: 'd'.repeat(64), triple: 'e'.repeat(64) };
  assert.deepEqual(jointModel(3, bundle, pins).identity, tableModelIdentity({ kind: 'joint3', classes: real.length, pins }));
  const snapshot = modelSnapshot(p2IndependentModel(independentInput(5, 13)));
  assert.deepEqual(independentModel(snapshot, pins).identity, tableModelIdentity({ kind: 'independent', classes: 5, pins }));
  // a model of sources without pins keeps its identity by content
  assert.equal(jointModel(3, bundle).identity.kind, 'content');
});
