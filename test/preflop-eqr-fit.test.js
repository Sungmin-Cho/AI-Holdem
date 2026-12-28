// #498 PR-C2 (DESIGN §14.3.5, §14.3.10 E4, E6): the rows of an EQR table from class shares, and a grid of them as a table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

import { SWEEPS, THREE_BOUNDS, TWO_BOUNDS, cellsOf, dealWeights, fitAdditive, fitProportional, predictedShares, rawShares, readSituation, thousandths } from '../training/preflop-solver/eqr-fit.js';
import { solveRange } from '../training/preflop-solver/eqr-measure.js';
import { PRODUCT_EQR, RELS, SPR_MID, buildEqrTable, realization } from '../training/preflop-solver/eqr.js';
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
const byRule = (rule, R) => (ranges) => predictedShares(rule, PAIR, ranges, R);
const TINY = (e) => ({ classes: 1, W: [1], E: [e] });
const tiny = (shares, reach = [[1], [1]]) => ({ reach, ranges: [[1], [1]], shares: shares.map((x) => [x]) });

test('E4: a realization is found again from the shares it gives in two situations, each of which alone would say another', () => {
  const R = [0, 1].map((p) => Float64Array.from({ length: 169 }, (_, c) => 0.7 + 0.6 * scatter(c, p)));
  const two = [situation(0.42, 0.55, byRule('proportional', R)), situation(0.52, 0.4, byRule('proportional', R))];
  const rows = fitProportional(PAIR, two);
  for (const one of two) {
    const got = predictedShares('proportional', PAIR, one.ranges, rows.map((row) => row.map((x) => x / 1000)));
    for (const p of [0, 1]) for (let c = 0; c < 169; c += 1) near(got[p][c], one.shares[p][c], 2e-3, `${HAND_CLASSES[c]} of player ${p}`);
  }
  // (the rows themselves, up to the factor common to both)
  const factor = rows[0][0] / R[0][0];
  for (const p of [0, 1]) for (let c = 0; c < 169; c += 1) near(rows[p][c] / R[p][c] / factor, 1, 0.01, HAND_CLASSES[c]);
  // situations that disagree: the fit of both is neither one's own
  const other = [0, 1].map((p) => R[p].map((x, c) => x * (0.8 + 0.4 * scatter(c, p, 3))));
  const mixed = [two[0], situation(0.52, 0.4, byRule('proportional', other))];
  const [first, second, both] = [[mixed[0]], [mixed[1]], mixed].map((list) => fitProportional(PAIR, list));
  const apart = (a, b) => a[0].reduce((most, x, c) => Math.max(most, Math.abs(x - b[0][c])), 0);
  assert.ok(apart(first, both) > 30 && apart(second, both) > 30 && apart(first, second) > 60);
});

test('E4: with the shares of a showdown every realization is 1, by both rules', () => {
  const plain = [situation(0.45, 0.5, (ranges) => rawShares(PAIR, ranges))];
  for (const row of [...fitProportional(PAIR, plain), ...fitAdditive(PAIR, plain)]) assert.deepEqual([Math.min(...row), Math.max(...row)], [1000, 1000]);
});

test('E4: a share no realization gives ends at the bound, and the others are still found', () => {
  const R = [0, 1].map(() => new Float64Array(169).fill(1));
  const one = situation(0.4, 0.45, byRule('proportional', R));
  one.shares[1][HAND_CLASS_INDEX.AA] = 1.3;
  const rows = fitProportional(PAIR, [one]);
  assert.equal(rows[1][HAND_CLASS_INDEX.AA], TWO_BOUNDS[1] * 1000);
  assert.ok(rows.flat().every((x) => x >= TWO_BOUNDS[0] * 1000 && x <= TWO_BOUNDS[1] * 1000));
  const got = predictedShares('proportional', PAIR, one.ranges, rows.map((row) => row.map((x) => x / 1000)));
  near(got[1][HAND_CLASS_INDEX.T9s], one.shares[1][HAND_CLASS_INDEX.T9s], 2e-3, 'T9s');
});

test('E4: one class a seat, worked out by hand: the bounds of a sweep, the mean over the situations alike, the pull towards 1', () => {
  // shares of .8 and .2 of an even showdown: rows four to one, with a mean of 1
  assert.deepEqual(fitProportional(TINY(0.5), [tiny([0.8, 0.2])]), [[1600], [400]]);
  // .9 and .1 would be nine to one: with a mean of 1 the lower row ends at its bound first
  assert.equal(fitProportional(TINY(0.5), [tiny([0.9, 0.1])])[1][0], TWO_BOUNDS[0] * 1000);
  // (two situations of unlike mass: the mean of R is taken over the situations alike, whatever each one's deals weigh)
  const pair = { classes: 2, W: [1, 1, 1, 1], E: [0.5, 0.5, 0.5, 0.5] };
  const at = (reach, shares) => ({ reach, ranges: [[1, 1], [1, 1]], shares });
  const R = [[1.6, 0.8], [1, 1]];
  const shares = predictedShares('proportional', pair, [[1, 1], [1, 1]], R).map((row) => Array.from(row));
  const light = at([[0.001, 0], [0.001, 0.001]], shares);
  const heavy = at([[0, 1], [1, 1]], shares);
  const [oop, ip] = fitProportional(pair, [light, heavy]);
  near((oop[0] + oop[1]) / 2 / 2 + (ip[0] + ip[1]) / 2 / 2, 1000, 1, 'the mean over both');
  // the additive rule, e = .5: nothing but the pull says how large the rows are; .52 and .48 are met but for the pull
  assert.deepEqual(fitAdditive(TINY(0.5), [tiny([0.5, 0.5])]), [[1000], [1000]]);
  assert.deepEqual(fitAdditive(TINY(0.5), [tiny([0.52, 0.48])]), [[1034], [966]]);
  assert.deepEqual(fitAdditive(TINY(0.5), [tiny([0.52, 0.48]), tiny([0.52, 0.48])]), [[1034], [966]], 'the pull is of each situation');
  assert.deepEqual(fitAdditive(TINY(0.5), [tiny([0.9, 0.1])]), [[THREE_BOUNDS[1] * 1000], [THREE_BOUNDS[0] * 1000]]);
});

test('E4: a fit that does not stand still makes no table', () => {
  assert.equal(SWEEPS, 400);
  // (shares that change from one reading to the next stand for an update that goes back and forth)
  let read = 0;
  const swinging = { reach: [[1], [1]], ranges: [[1], [1]], get shares() { read += 1; return read % 2 === 0 ? [[0.52], [0.48]] : [[0.48], [0.52]]; } };
  for (const fit of [fitProportional, fitAdditive]) assert.throws(() => fit(TINY(0.5), [swinging]), /does not stand still/);
  let sweep = 0;
  const late = { reach: [[1], [1]], ranges: [[1], [1]], get shares() { sweep += 1; return sweep <= 230 ? [[0.52], [0.48]] : [[0.51], [0.49]]; } };
  assert.throws(() => fitAdditive(TINY(0.5), [late]), /does not stand still/, 'it stood still at half the sweeps, elsewhere');
  // the last sweep moves a row by less than its last figure and by more than a millionth: the whole numbers are the same all along
  for (const [fit, by, still] of [[fitAdditive, 2e-5, false], [fitAdditive, 1e-7, true], [fitProportional, 2e-5, false], [fitProportional, 1e-7, true]]) {
    let n = 0;
    const stirred = { reach: [[1], [1]], ranges: [[1], [1]], get shares() { n += 1; return n < SWEEPS ? [[0.52], [0.48]] : [[0.52 + by], [0.48 - by]]; } };
    if (still) assert.deepEqual(fit(TINY(0.5), [stirred]), fit(TINY(0.5), [tiny([0.52, 0.48])])); else assert.throws(() => fit(TINY(0.5), [stirred]), /does not stand still/, `${fit.name}`);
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
  const [real] = predictedShares('proportional', PAIR, ranges, one);
  const [apart] = predictedShares('proportional', PAIR, ranges, one, combos);
  // (beside a pair of aces there is one more, and six of kings; without that, six of either)
  const over = PAIR.E[aa * 169 + HAND_CLASS_INDEX.KK];
  near(real[aa], (0.5 + 6 * over) / 7, 1e-9, 'real cards');
  near(apart[aa], (0.5 + over) / 2, 1e-9, 'independent seats');
  assert.ok(real[aa] > 0.77 && apart[aa] < 0.67);
});

// ---- a grid as a table -----------------------------------------------------------------------------------------------
const GRID = (cells, classes = 2) => ({ id: 'small', status: 'calibrated', rule: 'grid', classes, grid: cells });
const cell = (potType, band, base) => ({ potType, band, two: [[base, base + 1], [base + 10, base + 11]], three: [[500 + potType, 700 + band], [1000 + potType, 1069]] });
const CELLS = [cell(0, 4, 1400), cell(0, 6, 1600), cell(1, 2, 800), cell(1, 3, 900), cell(2, 3, 600), cell(3, 2, 300)];

test('E6: every measured row is read back at its own pot type, band and position; the middle seat has the mean', () => {
  const table = buildEqrTable(GRID(CELLS));
  const [oop, mid, ip] = [0, 0.5, 1].map((rel) => RELS.indexOf(rel));
  for (const { potType, band, two, three } of CELLS) {
    for (const c of [0, 1]) {
      assert.equal(realization(table, 2, potType, band, oop, c), two[0][c] / 1000, `${potType}/${band} out of position`);
      assert.equal(realization(table, 2, potType, band, ip, c), two[1][c] / 1000, `${potType}/${band} in position`);
      assert.equal(realization(table, 3, potType, band, oop, c), three[0][c] / 1000);
      assert.equal(realization(table, 3, potType, band, ip, c), three[1][c] / 1000);
      assert.equal(realization(table, 3, potType, band, mid, c), Math.floor((three[0][c] + three[1][c]) / 2 + 0.5) / 1000);
    }
    assert.equal(table.filled[potType * 7 + band], 0);
  }
  assert.equal(table.carried, true);
  assert.equal(table.filled.reduce((sum, x) => sum + x, 0), 28 - CELLS.length);
  near(table.minThreeShare, (1 - 1.069) / 3, 1e-12, 'the least three-seat share');
});

test('E6: a band that was not measured: deeper as the nearest one, shallower drawn towards 1, in whole thousandths', () => {
  const table = buildEqrTable(GRID(CELLS));
  const share = (band) => SPR_MID[band] / (SPR_MID[band] + 1);
  assert.equal(realization(table, 2, 2, 6, 0, 0), 0.6);
  assert.equal(realization(table, 2, 1, 5, 2, 1), 0.911);
  assert.equal(realization(table, 2, 1, 0, 0, 0), Math.floor(1000 - (200 * share(0)) / share(2) + 0.5) / 1000);
  assert.equal(realization(table, 3, 2, 0, 0, 0), Math.floor(1000 - (498 * share(0)) / share(3) + 0.5) / 1000);
  assert.ok(realization(table, 2, 3, 0, 0, 0) > realization(table, 2, 3, 1, 0, 0), 'nearer to 1 the less there is behind');
  assert.equal(realization(table, 2, 0, 5, 0, 0), 1.4, 'as near to one as to the other: the shallower');
  // the hash is of the definition and of every number it opens into
  assert.equal(buildEqrTable(GRID(CELLS)).hash, table.hash);
  assert.notEqual(buildEqrTable(GRID(CELLS.map((one, k) => (k === 0 ? cell(0, 4, 1401) : one)))).hash, table.hash);
  assert.equal(PRODUCT_EQR.v1().filled, undefined, 'v1 marks nothing');
});

test('E6: a grid that is not whole is refused', () => {
  const bad = (change) => assert.throws(() => buildEqrTable(GRID(change(structuredClone(CELLS)))), { code: 'PREFLOP_SPEC_INVALID' });
  bad((cells) => cells.slice(0, 5)); // a pot type without a measured band
  bad((cells) => [...cells, cells[0]]);
  bad((cells) => { cells[0].two[0][0] = 4001; return cells; });
  bad((cells) => { cells[0].two[1][1] = 1000.5; return cells; });
  bad((cells) => { cells[0].three[1][0] = 1071; return cells; });
  bad((cells) => { cells[0].three[0][0] = 499; return cells; });
  bad((cells) => { cells[0].two[0].pop(); return cells; });
  bad((cells) => { cells[0].band = 7; return cells; });
});

test('the cells of a measured file: its situations by cell, whole numbers in and out', () => {
  const R = [new Float64Array(169).fill(0.9), new Float64Array(169).fill(1.1)];
  const file = [[1, 3], [0, 4], [1, 3]].map(([potType, band], k) => {
    const one = situation(0.4 + 0.04 * k, 0.5, byRule('proportional', R));
    return { potType, band, reach: one.reach.map((row) => row.map((x) => x * 1e6)), ranges: one.ranges.map((row) => row.map((x) => Math.round(x * 1e4))), shares: one.shares.map((row) => Array.from(row, (x) => Math.round(x * 1e4))) };
  });
  const cells = cellsOf(PAIR, file);
  assert.deepEqual(cells.map(({ potType, band }) => [potType, band]), [[0, 4], [1, 3]]);
  for (const { two, three } of cells) {
    near(two[1][50] / two[0][50], 1.1 / 0.9, 0.01, 'the ratio of the rows');
    assert.ok([...two, ...three].flat().every(Number.isInteger));
  }
  assert.equal(thousandths(0.9995), 1000);
  // the ranges of a measured file are its own: they are not made from the reach again
  const read = readSituation({ reach: [[3450], [1e6]], ranges: [[34], [5]], shares: [[5000], [2500]] });
  assert.deepEqual(read, { reach: [[0.00345], [1]], ranges: [[0.0034], [0.0005]], shares: [[0.5], [0.25]] });
});
