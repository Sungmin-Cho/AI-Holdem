// #498 PR-C2 (DESIGN §14.3.5, §14.3.10 E4): class shares by the proportional rule, and the rows of R that are fitted to them (the reference forms).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

import { SWEEPS, TWO_BOUNDS, dealWeights, fitProportional, predictedShares, rawShares, readSituation, thousandths } from '../training/preflop-solver/eqr-fit.js';
import { solveRange } from '../training/preflop-solver/eqr-measure.js';
import { jointModel } from '../training/preflop-solver/model.js';
import { pairSource } from '../training/pushfold/pf-source.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { HAND_CLASS_INDEX, HAND_CLASSES } from '../shared/poker-eval.js';

const bytes = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
const model = jointModel(2, { pair: pairSource(openAllin2(bytes, createHash('sha256').update(bytes).digest('hex'))) });
const PAIR = Object.freeze({ classes: 169, W: model.pairW, E: model.pairE });
const near = (got, want, by, what) => assert.ok(Math.abs(got - want) <= by, `${what}: ${got} and ${want}`);
const scatter = (...ints) => { let x = 2166136261; for (const i of ints) x = Math.imul(x ^ i, 16777619) >>> 0; x ^= x >>> 13; x = Math.imul(x, 2654435761) >>> 0; return x / 2 ** 32; };
/** A situation: a wide and a narrow range, by the strength of a class against a random hand. */
const strength = rawShares(PAIR, [new Array(169).fill(1), new Array(169).fill(1)])[0];
const situation = (low, high, shares) => {
  const reach = [0, 1].map((p) => Array.from(strength, (e) => (e > (p === 0 ? low : high) ? 1 : 0)));
  const ranges = reach.map(solveRange);
  return { reach, ranges, shares: shares(ranges) };
};
const byRule = (R) => (ranges) => predictedShares(PAIR, ranges, R);
const TINY = (e) => ({ classes: 1, W: [1], E: [e] });
const tiny = (shares, reach = [[1], [1]]) => ({ reach, ranges: [[1], [1]], shares: shares.map((x) => [x]) });

test('E4: a realization is found again from the shares it gives in two situations, each of which alone would say another', () => {
  const R = [0, 1].map((p) => Float64Array.from({ length: 169 }, (_, c) => 0.7 + 0.6 * scatter(c, p)));
  const two = [situation(0.42, 0.55, byRule(R)), situation(0.52, 0.4, byRule(R))];
  const rows = fitProportional(PAIR, two);
  for (const one of two) {
    const got = predictedShares(PAIR, one.ranges, rows.map((row) => row.map((x) => x / 1000)));
    for (const p of [0, 1]) for (let c = 0; c < 169; c += 1) near(got[p][c], one.shares[p][c], 2e-3, `${HAND_CLASSES[c]} of player ${p}`);
  }
  // (the rows themselves, up to the factor common to both)
  const factor = rows[0][0] / R[0][0];
  for (const p of [0, 1]) for (let c = 0; c < 169; c += 1) near(rows[p][c] / R[p][c] / factor, 1, 0.01, HAND_CLASSES[c]);
  // situations that disagree: the fit of both is neither one's own
  const other = [0, 1].map((p) => R[p].map((x, c) => x * (0.8 + 0.4 * scatter(c, p, 3))));
  const mixed = [two[0], situation(0.52, 0.4, byRule(other))];
  const [first, second, both] = [[mixed[0]], [mixed[1]], mixed].map((list) => fitProportional(PAIR, list));
  const apart = (a, b) => a[0].reduce((most, x, c) => Math.max(most, Math.abs(x - b[0][c])), 0);
  assert.ok(apart(first, both) > 30 && apart(second, both) > 30 && apart(first, second) > 60);
});

test('E4: with the shares of a showdown every realization is 1', () => {
  const plain = [situation(0.45, 0.5, (ranges) => rawShares(PAIR, ranges))];
  for (const row of fitProportional(PAIR, plain)) assert.deepEqual([Math.min(...row), Math.max(...row)], [1000, 1000]);
});

test('E4: a share no realization gives ends at the bound, and the others are still found', () => {
  const R = [0, 1].map(() => new Float64Array(169).fill(1));
  const one = situation(0.4, 0.45, byRule(R));
  one.shares[1][HAND_CLASS_INDEX.AA] = 1.3;
  const rows = fitProportional(PAIR, [one]);
  assert.equal(rows[1][HAND_CLASS_INDEX.AA], TWO_BOUNDS[1] * 1000);
  assert.ok(rows.flat().every((x) => x >= TWO_BOUNDS[0] * 1000 && x <= TWO_BOUNDS[1] * 1000));
  const got = predictedShares(PAIR, one.ranges, rows.map((row) => row.map((x) => x / 1000)));
  near(got[1][HAND_CLASS_INDEX.T9s], one.shares[1][HAND_CLASS_INDEX.T9s], 2e-3, 'T9s');
});

test('E4: one class a seat, worked out by hand: the bounds of a sweep, the mean over the situations alike', () => {
  // shares of .8 and .2 of an even showdown: rows four to one, with a mean of 1
  assert.deepEqual(fitProportional(TINY(0.5), [tiny([0.8, 0.2])]), [[1600], [400]]);
  // .9 and .1 would be nine to one: with a mean of 1 the lower row ends at its bound first
  assert.equal(fitProportional(TINY(0.5), [tiny([0.9, 0.1])])[1][0], TWO_BOUNDS[0] * 1000);
  // (two situations of unlike mass: the mean of R is taken over the situations alike, whatever each one's deals weigh)
  const pair = { classes: 2, W: [1, 1, 1, 1], E: [0.5, 0.5, 0.5, 0.5] };
  const at = (reach, shares) => ({ reach, ranges: [[1, 1], [1, 1]], shares });
  const R = [[1.6, 0.8], [1, 1]];
  const shares = predictedShares(pair, [[1, 1], [1, 1]], R).map((row) => Array.from(row));
  const light = at([[0.001, 0], [0.001, 0.001]], shares);
  const heavy = at([[0, 1], [1, 1]], shares);
  const [oop, ip] = fitProportional(pair, [light, heavy]);
  near((oop[0] + oop[1]) / 2 / 2 + (ip[0] + ip[1]) / 2 / 2, 1000, 1, 'the mean over both');
});

test('E4: a fit that does not stand still makes no table', () => {
  assert.equal(SWEEPS, 400);
  // (shares that change from one reading to the next stand for an update that goes back and forth)
  let read = 0;
  const swinging = { reach: [[1], [1]], ranges: [[1], [1]], get shares() { read += 1; return read % 2 === 0 ? [[0.52], [0.48]] : [[0.48], [0.52]]; } };
  assert.throws(() => fitProportional(TINY(0.5), [swinging]), /does not stand still/);
  let sweep = 0;
  const late = { reach: [[1], [1]], ranges: [[1], [1]], get shares() { sweep += 1; return sweep <= 230 ? [[0.52], [0.48]] : [[0.51], [0.49]]; } };
  assert.throws(() => fitProportional(TINY(0.5), [late]), /does not stand still/, 'it stood still at half the sweeps, elsewhere');
  // the last sweep moves a row by less than its last figure and by more than a millionth: the whole numbers are the same all along
  for (const [by, still] of [[2e-5, false], [1e-7, true]]) {
    let n = 0;
    const stirred = { reach: [[1], [1]], ranges: [[1], [1]], get shares() { n += 1; return n < SWEEPS ? [[0.52], [0.48]] : [[0.52 + by], [0.48 - by]]; } };
    if (still) assert.deepEqual(fitProportional(TINY(0.5), [stirred]), fitProportional(TINY(0.5), [tiny([0.52, 0.48])])); else assert.throws(() => fitProportional(TINY(0.5), [stirred]), /does not stand still/);
    assert.equal(n, SWEEPS);
  }
});

test('the deals weigh the classes of both ranges, each adding up to 1', () => {
  const w = dealWeights({ classes: 2, W: [1, 3, 2, 4] }, [[1, 0.5], [0, 1]]);
  assert.deepEqual(w.map((row) => Array.from(row)), [[3 / 5, 2 / 5], [0, 1]]);
  assert.throws(() => dealWeights({ classes: 1, W: [0] }, [[1], [1]]), { code: 'PREFLOP_SPEC_INVALID' });
});

test('independent seats leave out that two hands may share a card', () => {
  const ranges = [0, 1].map(() => Array.from(HAND_CLASSES, (name) => (name === 'AA' || name === 'KK' ? 1 : 0)));
  const one = [new Float64Array(169).fill(1), new Float64Array(169).fill(1)];
  const combos = HAND_CLASSES.map((name) => (name.length === 2 ? 6 : name[2] === 's' ? 4 : 12));
  const aa = HAND_CLASS_INDEX.AA;
  const [real] = predictedShares(PAIR, ranges, one);
  const [apart] = predictedShares(PAIR, ranges, one, combos);
  // (beside a pair of aces there is one more, and six of kings; without that, six of either)
  const over = PAIR.E[aa * 169 + HAND_CLASS_INDEX.KK];
  near(real[aa], (0.5 + 6 * over) / 7, 1e-9, 'real cards');
  near(apart[aa], (0.5 + over) / 2, 1e-9, 'independent seats');
  assert.ok(real[aa] > 0.77 && apart[aa] < 0.67);
});

test('a situation of a measured file: whole numbers read as shares, the ranges its own', () => {
  assert.equal(thousandths(0.9995), 1000);
  // (they are not made from the reach again)
  const read = readSituation({ reach: [[3450], [1e6]], ranges: [[34], [5]], shares: [[5000], [2500]] });
  assert.deepEqual(read, { reach: [[0.00345], [1]], ranges: [[0.0034], [0.0005]], shares: [[0.5], [0.25]] });
});
