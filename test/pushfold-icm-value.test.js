// #413 PR-B2a: the ICM hand values, the chip-equivalent utility, the bubble factor and the risk premium.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SCALE, bubbleFactor, handValues, icmUtility, riskPremium, winnerTakeAll,
} from '../training/pushfold/icm-value.js';
import {
  exactHandValues, exactUtility, frac, mul, sub, div, toNum,
} from './helpers/pushfold-ledger.mjs';
import { prng } from './helpers/pushfold-fixtures.mjs';

const scaledOf = (stacks) => stacks.map((s) => s * SCALE);
const close = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b}`);

test('the five ICM values of issue 413 (no chips move, so nothing busts)', () => {
  const v1 = handValues([70, 30], scaledOf([70, 30]), [65, 35]);
  close(v1[0], 56, 1e-9, 'two seats 70/30 for 65/35');
  close(v1[1], 44, 1e-9, 'two seats');
  const v2 = handValues([50, 30, 20], scaledOf([50, 30, 20]), [50, 30, 20]);
  close(v2[0], 1075 / 28, 1e-9, 'three seats seat 0');
  close(v2[1], 131 / 4, 1e-9, 'three seats seat 1');
  close(v2[2], 202 / 7, 1e-9, 'three seats seat 2');
  handValues([100, 100, 100, 100], scaledOf([100, 100, 100, 100]), [50, 30, 20, 0]).forEach((v) => close(v, 25, 1e-9, 'four equal seats'));
  const wta = handValues([60, 25, 15], scaledOf([60, 25, 15]), [100]);
  [60, 25, 15].forEach((chips, i) => close(wta[i], chips, 1e-9, 'winner takes all is proportional to chips'));
  for (const prizes of [[65, 35], [50, 30, 20]]) {
    const stacks = [70, 30, 20].slice(0, prizes.length);
    const sum = handValues(stacks, scaledOf(stacks), prizes).reduce((a, b) => a + b, 0);
    close(sum, prizes.reduce((a, b) => a + b, 0), 1e-9, 'the values add up to the prizes');
  }
});

test('a seat that goes out in the hand takes the places below the survivors', () => {
  // stacks 50/30/20, prizes 50/30/20; seat 2 busts to seat 0: survivors 0 and 1 share places 1-2 by ICM, seat 2 is third.
  const values = handValues([50, 30, 20], scaledOf([70, 30, 0]), [50, 30, 20]);
  close(values[2], 20, 1e-12, 'third place');
  close(values[0] + values[1], 80, 1e-9, 'the survivors split the top two prizes');
  // two seats bust at once with equal starting stacks: they share the places they cover
  const shared = handValues([100, 40, 40], scaledOf([180, 0, 0]), [50, 30, 20]);
  close(shared[1], 25, 1e-12, 'places two and three average 30 and 20');
  close(shared[2], 25, 1e-12, 'the same');
  close(shared[0], 50, 1e-12, 'a lone survivor wins first place');
  // two seats bust at once with different starting stacks: the larger one finishes higher
  const split = handValues([100, 60, 40], scaledOf([200, 0, 0]), [50, 30, 20]);
  close(split[1], 30, 1e-12, 'the larger start stack takes second');
  close(split[2], 20, 1e-12, 'the smaller takes third');
});

test('hand values and the chip-equivalent utility match an exact rational ICM on random end states', () => {
  const rand = prng(7);
  const priceLists = [[100], [65, 35], [50, 30, 20], [50, 30, 20, 0], [40, 30, 20, 10]];
  for (let round = 0; round < 300; round += 1) {
    const n = 2 + Math.floor(rand() * 3);
    const start = Array.from({ length: n }, () => 20 + Math.floor(rand() * 400));
    const total = start.reduce((a, b) => a + b, 0) * SCALE;
    // a random redistribution of the chips in whole scaled units, some seats at zero
    const cuts = Array.from({ length: n - 1 }, () => Math.floor(rand() * (total + 1))).sort((a, b) => a - b);
    let end = [cuts[0], ...cuts.slice(1).map((c, i) => c - cuts[i]), total - cuts[n - 2]];
    if (rand() < 0.5) end = end.map((e, i) => (i === 0 ? e + end[1] : i === 1 ? 0 : e));
    const prizes = priceLists[Math.floor(rand() * priceLists.length)];
    const pool = prizes.reduce((a, b) => a + b, 0);
    const want = exactHandValues(start, end, prizes).map(toNum);
    const got = handValues(start, end, prizes);
    got.forEach((v, i) => close(v, want[i], 1e-9 * pool, `value ${i} of ${JSON.stringify({ start, end, prizes })}`));
    const wantU = exactUtility(start, end, prizes);
    const gotU = icmUtility(start, end, prizes);
    const chips = start.reduce((a, b) => a + b, 0);
    gotU.forEach((u, i) => close(u, wantU[i], 1e-11 * chips, `utility ${i} of ${JSON.stringify({ start, end, prizes })}`));
    close(gotU.reduce((a, b) => a + b, 0), 0, 1e-9 * chips, 'the utilities add up to zero');
  }
});

test('a seat that starts with no chips is not at the table', () => {
  assert.deepEqual(handValues([100, 100, 0], [504000, 0, 0], [50, 30, 20]), [50, 30, 0]);
  assert.deepEqual(handValues([100, 100, 0], scaledOf([100, 100, 0]), [50, 30, 20]).map((v) => Math.round(v * 1e9) / 1e9), [40, 40, 0]);
  assert.throws(() => handValues([100, 0], [0, 252000], [60, 40]), /ICM_INVALID/, 'chips from nowhere');
});

test('the utility of an unchanged table is exactly zero and winner-take-all utility is the chip change', () => {
  assert.deepEqual(icmUtility([300, 500, 700], scaledOf([300, 500, 700]), [50, 30, 20]), [0, 0, 0]);
  const start = [300, 500, 700];
  const end = scaledOf([300, 500, 700]).map((v, i) => v + [-100, 40, 60][i] * SCALE);
  icmUtility(start, end, [100]).forEach((u, i) => close(u, [-100, 40, 60][i], 1e-9 * 1500, 'chip change'));
  // winner-take-all through the ICM formula itself, not a shortcut: the scale-aware tolerance of the design
  for (const [big, move] of [[[2 ** 38, 2 ** 38, 2 ** 38 + 1], [-5, 2, 3]], [[1, 2 ** 40 - 3, 1], [-1, 0, 1]]]) {
    const chips = big.reduce((a, b) => a + b, 0);
    const moved = scaledOf(big).map((v, i) => v + move[i] * SCALE);
    icmUtility(big, moved, [100, 0, 0]).forEach((u, i) => close(u, move[i], 1e-9 + 64 * 2 ** -52 * chips, `large stacks ${big} seat ${i}`));
  }
  // nothing is validated away by a shortcut
  assert.throws(() => icmUtility([100, 100], scaledOf([100, 100]), []), /ICM_INVALID/);
  assert.throws(() => icmUtility([100, 100], scaledOf([100, 100]), [0, 0]), /ICM_INVALID/);
  assert.throws(() => icmUtility([70, 30], [252000, 0], [0, 0]), /ICM_INVALID/);
  assert.throws(() => icmUtility(new Array(10).fill(100), new Array(10).fill(SCALE * 100), [100]), /ICM_INVALID/);
  assert.equal(winnerTakeAll([100]), true);
  assert.equal(winnerTakeAll([100, 0, 0]), true);
  assert.equal(winnerTakeAll([65, 35]), false);
  assert.equal(winnerTakeAll([0, 0]), true, 'a pool with nothing below the first place');
});

// ---- bubble factor ----
const exactBubble = (stacks, prizes, hero, villain) => {
  const e = Math.min(stacks[hero], stacks[villain]);
  const win = stacks.map((s, i) => s + (i === hero ? e : i === villain ? -e : 0));
  const lose = stacks.map((s, i) => s + (i === hero ? -e : i === villain ? e : 0));
  const value = (end) => exactHandValues(stacks, scaledOf(end), prizes)[hero];
  const now = value(stacks);
  return toNum(div(sub(now, value(lose)), sub(value(win), now)));
};

test('bubble factor: textbook cases', () => {
  let r = bubbleFactor([100, 100, 100], [5000, 5000], 0, 1);
  assert.equal(r.status, 'ok');
  close(r.bf, 2, 1e-9, 'three equal stacks, two paid');
  r = bubbleFactor([100, 100, 100], [5000, 5000, 0], 0, 1);
  assert.equal(r.status, 'ok');
  close(r.bf, 2, 1e-9, 'a zero-padded list is the same input');
  r = bubbleFactor([30, 70], [65, 35], 0, 1);
  assert.deepEqual([r.status, r.bf], ['ok', 1]);
  r = bubbleFactor([100, 100, 100], [10000], 0, 1);
  assert.deepEqual([r.status, r.bf], ['ok', 1], '[10000] is winner-take-all, not a flat payout');
  r = bubbleFactor([100, 100, 100], [100, 0, 0], 0, 1);
  assert.deepEqual([r.status, r.bf], ['ok', 1]);
  r = bubbleFactor([100, 100, 100], [100, 100, 100], 0, 1);
  assert.deepEqual([r.status, r.bf], ['flat', null]);
  r = bubbleFactor([100, 100, 100], [0, 0, 0], 0, 1);
  assert.deepEqual([r.status, r.bf], ['flat', null]);
  assert.deepEqual(bubbleFactor([100, 100, 100], [5000, 5000], 0, 0).status, 'no-contest');
  assert.deepEqual(bubbleFactor([100, 0, 100], [5000, 5000], 0, 1).status, 'no-contest', 'a villain without chips risks nothing');
  assert.deepEqual(bubbleFactor([0, 100, 100], [5000, 5000], 0, 1).status, 'no-contest', 'a hero without chips');
  // a guaranteed prize changes nothing
  const a = bubbleFactor([120, 80, 60], [50, 30, 20], 0, 1);
  const b = bubbleFactor([120, 80, 60], [150, 130, 120], 0, 1);
  assert.equal(a.status, 'ok');
  close(a.bf, b.bf, 1e-9 * a.bf, 'the same bubble factor with 100 added to every place');
  close(a.bf, exactBubble([120, 80, 60], [50, 30, 20], 0, 1), 1e-9 * a.bf, 'against the exact value');
  // BF is not monotone in the stack: with 30/30 opponents and prizes 50/30/20, 30 -> 40 lowers it from 4/3 to 1.225
  close(bubbleFactor([30, 30, 30], [50, 30, 20], 0, 1).bf, 4 / 3, 1e-9, '30/30/30');
  close(bubbleFactor([40, 30, 30], [50, 30, 20], 0, 1).bf, 1.225, 1e-9, '40/30/30');
  // a list shorter than the seats still alive is padded with zero prizes, with unequal stacks too
  assert.deepEqual(bubbleFactor([120, 80, 60], [60, 40], 0, 1), bubbleFactor([120, 80, 60], [60, 40, 0], 0, 1));
  assert.deepEqual(bubbleFactor([120, 80, 60], [60, 40], 0, 2), bubbleFactor([120, 80, 60], [60, 40, 0], 0, 2));
  assert.notDeepEqual(bubbleFactor([120, 80, 60], [60, 40], 0, 1), bubbleFactor([120, 80, 60], [60, 40, 1], 0, 1));
  // nothing below first place: the factor is exactly 1 with the zero-width interval, not a computed estimate
  assert.deepEqual(bubbleFactor([120, 80, 60], [100, 0, 0], 0, 1), { status: 'ok', bf: 1, interval: [1, 1] });
  assert.deepEqual(bubbleFactor([120, 80, 60, 40], [70, 0], 2, 3), { status: 'ok', bf: 1, interval: [1, 1] });
  assert.equal(riskPremium(2), 2 / 3 - 0.5);
  assert.equal(riskPremium(1), 0);
  assert.equal(riskPremium(null), null);
});

test('bubble factor: the numerical limit is reported, never a wrong number', () => {
  const steep = [
    { stacks: [156, 1, 1, 1, 1, 1, 1, 1, 1], prizes: [1, 1, 1, 1, 1, 1, 1, 1, 0] },
    { stacks: [12000000, 1, 1], prizes: [50, 30, 20] },
    { stacks: [1000000, 1, 1], prizes: [1, 1, 0] },
    { stacks: [8527, 1, 1], prizes: [50, 30, 20] },
    { stacks: [8529, 1, 1], prizes: [50, 30, 20] },
    { stacks: [5821, 45, 45], prizes: [5000, 5000, 0] },
  ];
  for (const { stacks, prizes } of steep) {
    const r = bubbleFactor(stacks, prizes, 0, 1);
    const exact = exactBubble(stacks, prizes, 0, 1);
    if (r.interval !== null) {
      assert.ok(r.interval[0] <= exact * (1 + 1e-12) && exact <= r.interval[1] * (1 + 1e-12), `the interval holds the exact ${exact}: ${r.interval}`);
    }
    if (r.status === 'ok') close(r.bf, exact, 1e-9 * exact, `bf of ${JSON.stringify(stacks)}`);
    else assert.deepEqual([r.status, r.bf], ['numerical-limit', null], JSON.stringify(stacks));
  }
  // the acceptance gate is a relative interval width of 1e-9: pairs on both sides of it
  const pairs = [
    [[4263, 1, 1], [50, 30, 20], 'ok'], [[4264, 1, 1], [50, 30, 20], 'numerical-limit'],
    [[4099, 45, 45], [5000, 5000, 0], 'ok'], [[4100, 45, 45], [5000, 5000, 0], 'numerical-limit'],
    [[8527, 1, 1], [50, 30, 20], 'numerical-limit'], [[8529, 1, 1], [50, 30, 20], 'numerical-limit'],
  ];
  for (const [stacks, prizes, status] of pairs) {
    const r = bubbleFactor(stacks, prizes, 0, 1);
    assert.equal(r.status, status, `${JSON.stringify(stacks)} ${JSON.stringify(prizes)}`);
    const exact = exactBubble(stacks, prizes, 0, 1);
    if (r.interval !== null) assert.ok(r.interval[0] <= exact * (1 + 1e-12) && exact <= r.interval[1] * (1 + 1e-12), `interval holds ${exact}: ${r.interval}`);
    if (status === 'ok') close(r.bf, exact, 1e-9 * r.bf, 'an accepted value is accurate');
  }
});

test('bubble factor and values reject input the ICM module refuses', () => {
  assert.throws(() => handValues([1.5, 2], [1, 2], [100]), /ICM_INVALID|integer/);
  assert.throws(() => handValues([1, 2], [1], [100]), TypeError);
  assert.throws(() => handValues(new Array(10).fill(1), new Array(10).fill(SCALE), [100]), /ICM_INVALID|seats/);
  assert.throws(() => bubbleFactor([100, 100], [0.5, 1], 0, 1), /ICM_INVALID|integer/);
  assert.throws(() => bubbleFactor([100, 100], [100], 0, 5), RangeError);
  assert.throws(() => bubbleFactor([100, 100, 100], [2 ** 53, 1], 0, 1), /ICM_INVALID/, 'an unsafe prize');
  assert.throws(() => bubbleFactor([100, 100, 100], [100, 2 ** 53], 0, 1), /ICM_INVALID/, 'an unsafe prize below first');
  assert.throws(() => bubbleFactor([2 ** 53, 1], [100], 0, 1), /ICM_INVALID/, 'an unsafe stack');
  assert.throws(() => bubbleFactor(new Array(10).fill(100), [100], 0, 1), /ICM_INVALID/, 'ten seats, winner-take-all');
  assert.throws(() => bubbleFactor([100, 100, 100], [], 0, 1), /ICM_INVALID/, 'no prizes');
  assert.throws(() => bubbleFactor([100, 100, 100], new Array(10).fill(1), 0, 1), /ICM_INVALID/, 'ten places');
  frac(1n); mul(frac(1n), frac(2n)); // keep the exact-rational helpers exercised by this file
});
