// B4 and B16 of #498 PR-A (DESIGN §4.3): the joint models keep exact card removal in their weights, read the
// sources' outcome rows as given, check the share invariants, and carry an identity that tells apart any two bundles
// whose rows differ.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

import { independentModel, jointModel } from '../training/preflop-solver/model.js';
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
