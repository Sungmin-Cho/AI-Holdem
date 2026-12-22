// #472 PR-A: the subset-DP oracle and the exact equal-field DP, against each other and against shared/icm.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { icmEquities } from '../shared/icm.js';
import { oracleEquities, ORACLE_MAX_PLAYERS } from '../training/icm/exact-oracle.js';
import { exactEqualField } from '../training/icm/field-exact.js';
import { createRng } from '../training/icm/prng.js';

const near = (a, b, tolerance, what) => assert.ok(Math.abs(a - b) <= tolerance, `${what}: ${a} vs ${b}`);
const sum = (list) => list.reduce((x, y) => x + y, 0);

// How far the exact sum of the doubles of `values` is from `whole`, relative to `whole`. The sum is taken in units of
// 2^-1074 (every finite non-negative double is a whole number of them), so that the check adds no rounding of its own.
const unitsOf = (value) => {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const exponent = (bits >> 52n) & 0x7ffn;
  const fraction = bits & 0xfffffffffffffn;
  return exponent === 0n ? fraction : (fraction | 0x10000000000000n) << (exponent - 1n);
};
const relativeSumError = (values, whole) => {
  const gap = values.reduce((total, value) => total + unitsOf(value), 0n) - unitsOf(whole);
  return Number((gap < 0n ? -gap : gap) * 10n ** 30n / unitsOf(whole)) / 1e30;
};
// The largest error of that sum measured for up to twenty equal stacks (whole and fractional, short and full payout lists)
// is 1.9e-15 of the pool; without the carried low bits it is up to 6.7e-12.
const MEASURED_SUM_ERROR = 1.9e-15;
const SUM_ERROR_MARGIN = 5;

test('the oracle is exactly shared/icm.js for 1 to 9 players (bit for bit), and keeps the order of the sums', () => {
  const rng = createRng(2024);
  for (let n = 1; n <= 9; n += 1) {
    for (let trial = 0; trial < 6; trial += 1) {
      const stacks = Array.from({ length: n }, () => 1 + rng.below(500));
      const prizes = Array.from({ length: 1 + rng.below(n) }, () => rng.below(1000)).sort((a, b) => b - a);
      assert.deepEqual(oracleEquities(stacks, prizes), icmEquities(stacks, prizes), `${n} players, trial ${trial}`);
    }
  }
});

test('the oracle reproduces the hand-computed Malmuth-Harville values of the epic (P0)', () => {
  near(oracleEquities([70, 30], [65, 35])[0], 56, 1e-12, '2 players');
  const three = oracleEquities([50, 30, 20], [50, 30, 20]);
  near(three[0], 1075 / 28, 1e-12, 'first of three');
  near(three[1], 131 / 4, 1e-12, 'second of three');
  near(three[2], 202 / 7, 1e-12, 'third of three');
  oracleEquities([100, 100, 100, 100], [50, 30, 20, 0]).forEach((v, i) => near(v, 25, 1e-12, `equal seat ${i}`));
  const wta = oracleEquities([60, 25, 15], [100]);
  near(wta[0], 60, 1e-12, 'winner takes all'); near(wta[1], 25, 1e-12, 'wta 2'); near(wta[2], 15, 1e-12, 'wta 3');
});

test('the oracle goes to 20 players, refuses 21 and every bad input', () => {
  assert.equal(ORACLE_MAX_PLAYERS, 20);
  const twenty = oracleEquities(Array.from({ length: 20 }, (_, i) => 10 + i), [100, 60, 40, 20]);
  assert.ok(relativeSumError(twenty, 220) <= MEASURED_SUM_ERROR * SUM_ERROR_MARGIN, 'twenty players share the pool');
  const refuse = (stacks, prizes) => assert.throws(() => oracleEquities(stacks, prizes), (e) => e.code === 'FIELD_ICM_INVALID');
  refuse(new Array(21).fill(1), [1]);
  refuse([], [1]);
  refuse([1, 0], [1]);
  refuse([1, NaN], [1]);
  refuse([1, Infinity], [1]);
  refuse([1, -2], [1]);
  refuse([1, 1], []);
  refuse([1, 1], [-1]);
  refuse([1, 1], [2 ** 53]);
  refuse('12', [1]);
});

test('past nine players every equity carries the low bits of its sum: eleven, twelve and twenty equal stacks give the pool back to 1e-14 of it', () => {
  // the plain sums miss the bound from eleven equal stacks on (1.6e-14 of the pool at eleven, 3.4e-12 at twenty)
  for (const n of [11, 12, 20]) {
    const lists = {
      'four places': [100, 60, 40, 20],
      'every place, falling': Array.from({ length: n }, (_, i) => 1000 * (n - i)),
      'every place, nearly flat': Array.from({ length: n }, (_, i) => 100000 - i),
      'every place, huge': Array.from({ length: n }, (_, i) => Math.floor(1e14 / (i + 1))),
      'every place, falling, huge': Array.from({ length: n }, (_, i) => (n - i) * 1e12),
      'every place, one unit': new Array(n).fill(1),
    };
    for (const [name, prizes] of Object.entries(lists)) {
      for (const stack of [1000, 7, 0.3]) {
        const got = oracleEquities(new Array(n).fill(stack), prizes);
        const error = relativeSumError(got, sum(prizes));
        assert.ok(error <= MEASURED_SUM_ERROR * SUM_ERROR_MARGIN, `${n} players, ${name}, stacks of ${stack}: ${error}`);
      }
    }
  }
});

test('the equal-field DP is the oracle on the same players written out (cases: seats, field size, payouts, K = N, no payout past 1st)', () => {
  const cases = [
    { table: [120, 80, 150, 60], M: 10, m: 100, prizes: [500, 300, 200, 100, 50, 25, 10] },
    { table: [500], M: 9, m: 50, prizes: [100, 60, 40, 30, 20, 10, 5, 3, 2, 1] }, // one seat, K = N
    { table: [30, 30, 30], M: 5, m: 30, prizes: [10] },
    { table: [7, 200], M: 12, m: 11, prizes: [40, 30, 20, 10, 5, 5, 5, 0, 0, 0, 0] },
    { table: [1, 2, 3, 4, 5, 6, 7], M: 6, m: 4, prizes: [64, 32, 16, 8, 4, 2, 1] },
    { table: [999, 1], M: 1, m: 500, prizes: [7, 3, 1] },
  ];
  for (const { table, M, m, prizes } of cases) {
    const want = oracleEquities([...table, ...new Array(M).fill(m)], prizes);
    const got = exactEqualField(table, M, m, prizes);
    const pool = sum(prizes);
    table.forEach((_, i) => near(got.equities[i], want[i], 1e-9 * pool, `seat ${i} of ${table}`));
    near(got.fieldEquity, sum(want.slice(table.length)), 1e-9 * pool, 'the field together');
  }
});

test('a field average that is not a whole number gives the same equities as the same chips doubled', () => {
  const a = exactEqualField([10, 20], 4, 2.5, [30, 20, 10]);
  const b = exactEqualField([20, 40], 4, 5, [30, 20, 10]);
  a.equities.forEach((value, i) => near(value, b.equities[i], 1e-12, `seat ${i}`));
  near(a.fieldEquity, b.fieldEquity, 1e-12, 'field');
});

test('table equities + the field + a busted seat always add up to the pool, whatever the payouts and sizes', () => {
  const rng = createRng(77);
  for (let trial = 0; trial < 60; trial += 1) {
    const seats = 1 + rng.below(6);
    const M = 1 + rng.below(40);
    const table = Array.from({ length: seats }, () => 1 + rng.below(5000));
    const m = 1 + rng.below(3000) / 7;
    const K = 1 + rng.below(seats + M);
    const prizes = Array.from({ length: K }, () => rng.below(10000)).sort((a, b) => b - a);
    const pool = sum(prizes);
    const got = exactEqualField(table, M, m, prizes);
    near(sum(got.equities) + got.fieldEquity, pool, 1e-12 * Math.max(1, pool), `trial ${trial}`);
  }
});

test('conservation holds at the largest prize pool and a total near 2^53 (the field mass is summed from parts, no cancellation)', () => {
  const total = 2 ** 53 - 1;
  const stacks = [1];
  const M = 25;
  const m = (total - 1) / M;
  const prizes = new Array(26).fill(0).map((_, i) => Math.floor((2 ** 53 - 1) / 26) - (i === 0 ? 0 : 0));
  const pool = sum(prizes);
  assert.ok(Number.isSafeInteger(pool));
  const got = exactEqualField(stacks, M, m, prizes);
  assert.ok(Number.isFinite(got.equities[0]) && Number.isFinite(got.fieldEquity));
  near(sum(got.equities) + got.fieldEquity, pool, 1e-12 * pool, 'conservation');
});

test('a busted seat finishes below every player in and takes the prize of that place; the others share the prefix', () => {
  const table = [0, 40, 60];
  const M = 5;
  const m = 20;
  const prizes = [50, 30, 20, 10, 5, 3, 2, 1];
  const live = oracleEquities([40, 60, ...new Array(M).fill(m)], prizes);
  const got = exactEqualField(table, M, m, prizes);
  assert.equal(got.equities[0], prizes[7]); // 7 players in: the busted seat is eighth
  near(got.equities[1], live[0], 1e-9, 'seat 1');
  near(got.equities[2], live[1], 1e-9, 'seat 2');
  near(sum(got.equities) + got.fieldEquity, sum(prizes), 1e-12 * sum(prizes), 'pool');
  // fewer places than players in: the busted seat's place pays nothing
  assert.equal(exactEqualField([0, 5], 3, 5, [10, 4]).equities[0], 0);
  assert.throws(() => exactEqualField([0, 0, 5], 3, 5, [10, 4]), RangeError);
});

test('same stack, same equity; winner takes all is the chip share; a bigger stack never lowers its own equity', () => {
  const equal = exactEqualField([100, 100, 100], 7, 100, [40, 25, 15, 10, 6, 4]);
  near(equal.equities[0], equal.equities[1], 1e-12, 'seats 0 and 1');
  near(equal.equities[1], equal.equities[2], 1e-12, 'seats 1 and 2');
  near(equal.equities[0], equal.fieldEquity / 7, 1e-12, 'a field player is the same');
  const wta = exactEqualField([30, 70], 8, 25, [1000]);
  near(wta.equities[0], 1000 * 30 / 300, 1e-9, 'chip share 30');
  near(wta.equities[1], 1000 * 70 / 300, 1e-9, 'chip share 70');
  let previous = 0;
  for (let hero = 10; hero <= 400; hero += 10) { // the field keeps its chips
    const value = exactEqualField([hero, 100], 6, 100, [50, 30, 20, 10, 5]).equities[0];
    assert.ok(value >= previous - 1e-12, `hero ${hero}: ${value} after ${previous}`);
    previous = value;
  }
});

test('a field of 10,000 one-chip players keeps the pool to 1e-12 (compensated sums), for a long descending payout list and a short one', () => {
  const table = new Array(9).fill(1);
  const descending = Array.from({ length: 10000 }, (_, i) => 10000 - i);
  const a = exactEqualField(table, 9991, 1, descending);
  near(sum(a.equities) + a.fieldEquity, sum(descending), 1e-12 * sum(descending), 'descending to the last place');
  const lopsided = [3, 2, ...new Array(9998).fill(1)];
  const b = exactEqualField(new Array(9).fill(3), 9991, 1, lopsided);
  near(sum(b.equities) + b.fieldEquity, sum(lopsided), 1e-12 * sum(lopsided), 'two big places and a floor of ones');
});

test('fractional stacks: the remaining chips are summed from the players still in, so stacks of very different sizes do not cancel', () => {
  // the reviewers' counter-examples: a 99-chip player with eight 1e-20 players, and a huge stack with eight 1.25 stacks
  const tiny = oracleEquities([1, 99, ...new Array(8).fill(1e-20)], new Array(10).fill(1));
  tiny.forEach((v, i) => near(v, 1, 1e-9, `player ${i}`));
  const T = Number.MAX_SAFE_INTEGER;
  const big = oracleEquities([T - 11, ...new Array(8).fill(1.25)], [1, 1]);
  near(sum(big), 2, 1e-12, 'pool');
  const grouped = exactEqualField([T - 11], 8, 1.25, [1, 1]);
  near(big[0], grouped.equities[0], 1e-9, 'the grouped kernel and the oracle agree on a fractional field');
  // whole-chip stacks keep the arithmetic of shared/icm.js: the nine-player parity test above is the anchor
  const half = oracleEquities([10, 20, 2.5, 2.5], [60, 30, 10]);
  const doubled = oracleEquities([20, 40, 5, 5], [60, 30, 10]);
  half.forEach((v, i) => near(v, doubled[i], 1e-12, `seat ${i}`));
});

test('an extremely small field stack does not underflow the transition products of the fractional path', () => {
  const tiny = oracleEquities([1, 99, ...new Array(8).fill(Number.MIN_VALUE)], new Array(10).fill(1));
  near(sum(tiny), 10, 1e-9, 'pool');
});
