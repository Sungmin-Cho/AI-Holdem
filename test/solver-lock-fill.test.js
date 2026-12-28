// Frequencies set by hand at one decision, turned into a strategy per hand (issue 487 PR-C, design §4.4): the actions take
// the hands in order of strength — bets and raises from the strongest (the larger size first), then the call or the check,
// the fold the weakest — and a hand is weighed by what it is worth to the node's overall frequency (its reach times the
// opponent reach it meets). So the overall frequency of each action is the one asked for, whatever the weights.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LOCK_LIMITS, checkStrategy, fillByStrength } from '../training/solver/locks.js';
import { mulberry32 } from './helpers/fixtures.js';

const FACING = [{ kind: 'fold', to: null }, { kind: 'call', to: null }, { kind: 'raise', to: 30 }];
const OPEN = [{ kind: 'check', to: null }, { kind: 'bet', to: 10 }, { kind: 'bet', to: 20 }];
const f64 = (values) => Float64Array.from(values);
const codeOf = (run) => { try { run(); } catch (error) { return error.code; } return null; };
/** The overall frequency of each action of `rows` under `weight`. */
function overall(rows, weight) {
  const total = weight.reduce((sum, w) => sum + w, 0);
  return rows.map((row) => row.reduce((sum, x, i) => sum + x * weight[i], 0) / total);
}

test('the bands: raise from the strongest, then call, fold the weakest, and the hand on a boundary mixed', () => {
  const rows = fillByStrength({ actions: FACING, frequencies: [0.3, 0.5, 0.2], strength: f64([0.9, 0.7, 0.5, 0.3, 0.1]), weight: f64([1, 1, 1, 1, 1]) });
  // Weight 5: raise [0, 1), call [1, 3.5), fold [3.5, 5). Hand 3 holds [3, 4): half call, half fold.
  assert.deepEqual(rows, [[0, 0, 0, 0.5, 1], [0, 1, 1, 0.5, 0], [1, 0, 0, 0, 0]]);
});

test('the overall frequency is the one asked for, weighed by reach times the opponent reach met', () => {
  const random = mulberry32(487);
  for (let k = 0; k < 200; k += 1) {
    const n = 1 + Math.floor(random() * 30);
    const weight = f64(Array.from({ length: n }, () => (random() < 0.2 ? 0 : random() * 3)));
    if (!weight.some((w) => w > 0)) weight[0] = 1;
    const strength = f64(Array.from({ length: n }, () => (random() < 0.1 ? NaN : random())));
    const raw = [random(), random(), random()].map((x) => (x < 0.15 ? 0 : x));
    if (raw.every((x) => x === 0)) raw[1] = 1;
    const sum = raw.reduce((s, x) => s + x, 0);
    const frequencies = raw.map((x) => x / sum);
    const actions = k % 2 ? FACING : OPEN;
    const rows = fillByStrength({ actions, frequencies, strength, weight });
    const seen = overall(rows, weight);
    seen.forEach((x, a) => assert.ok(Math.abs(x - frequencies[a]) < 1e-12, `case ${k} action ${a}: ${x}, not ${frequencies[a]}`));
    checkStrategy(Float64Array.from(rows.flat()), actions.length, n);
  }
});

test('filled by weight, not by count: the example of the design (v8) asks 50% and gets 50%, not 44.4%', () => {
  // River 2c 7d 9h 3s 4c, OOP AA and QQ (6 combos each) first to act, IP KK (6) and AKs (4). An AA combo meets the 6 KK
  // and the 2 AKs that hold neither of its aces: weight 8; a QQ combo meets all 10. Total 6 x 8 + 6 x 10 = 108. A fill by
  // count bets the 6 strongest combos, the aces: 48 / 108 = 44.4%. By weight: the aces, then 6 of the first queen's 10.
  const strength = f64([...Array(6).fill(0.75), ...Array(6).fill(0.4)]);
  const weight = f64([...Array(6).fill(8), ...Array(6).fill(10)]);
  const rows = fillByStrength({ actions: [{ kind: 'check', to: null }, { kind: 'bet', to: 5 }], frequencies: [0.5, 0.5], strength, weight });
  assert.deepEqual(rows[1], [1, 1, 1, 1, 1, 1, 0.6, 0, 0, 0, 0, 0]);
  assert.ok(Math.abs(overall(rows, weight)[1] - 0.5) < 1e-15);
});

test('the larger size takes the stronger hands; an all-in is a size like any other', () => {
  const rows = fillByStrength({ actions: OPEN, frequencies: [0.5, 0.25, 0.25], strength: f64([0.1, 0.9, 0.5, 0.7]), weight: f64([1, 1, 1, 1]) });
  // Strongest first: hand 1 (0.9) bets 20, hand 3 (0.7) bets 10, hands 2 and 0 check.
  assert.deepEqual(rows, [[1, 0, 1, 0], [0, 0, 0, 1], [0, 1, 0, 0]]);
  const allIn = fillByStrength({ actions: [{ kind: 'fold', to: null }, { kind: 'call', to: null }, { kind: 'raise', to: 30 }, { kind: 'allin', to: 100 }],
    frequencies: [0.25, 0.25, 0.25, 0.25], strength: f64([0.4, 0.3, 0.2, 0.1]), weight: f64([1, 1, 1, 1]) });
  assert.deepEqual(allIn.map((row) => row.indexOf(1)), [3, 2, 1, 0]);
});

test('ties in strength go by the hand\'s place in the range; a hand without an equity is the weakest', () => {
  const tie = fillByStrength({ actions: FACING, frequencies: [0.5, 0, 0.5], strength: f64([0.5, 0.5]), weight: f64([1, 1]) });
  assert.deepEqual(tie, [[0, 1], [0, 0], [1, 0]]);
  const none = fillByStrength({ actions: FACING, frequencies: [0.5, 0, 0.5], strength: f64([NaN, 0.01]), weight: f64([1, 1]) });
  assert.deepEqual(none, [[1, 0], [0, 0], [0, 1]]);
});

test('a hand of no weight takes the action of its place in the order; an action of no frequency takes no hand', () => {
  // Weight 2: bet20 [0, 1), bet10 none, check [1, 2). Hand 1 (weight 0, second strongest) sits at 1: check. Hand 3 (weakest,
  // weight 0) sits at 2, the end: the last band that has a width, check.
  const rows = fillByStrength({ actions: OPEN, frequencies: [0.5, 0, 0.5], strength: f64([0.9, 0.8, 0.5, 0.1]), weight: f64([1, 0, 1, 0]) });
  assert.deepEqual(rows, [[0, 1, 1, 1], [0, 0, 0, 0], [1, 0, 0, 0]]);
  // At 0, before any weight: the first band that has a width.
  const first = fillByStrength({ actions: OPEN, frequencies: [0.5, 0, 0.5], strength: f64([0.99, 0.9, 0.1]), weight: f64([0, 1, 1]) });
  assert.deepEqual(first.map((row) => row[0]), [0, 0, 1]);
});

test('an action of no frequency takes no hand however its frequencies sum in the order of the bands (c1)', () => {
  // Fold 0, call 0.1, raise 0.2, all-in 0.7: 1 summed in the order of the actions, 0.9999999999999999 in the order of the bands
  // (all-in, raise, call, fold). The fold has no width: the two hands of no weight, the weakest, take the call (the last band
  // that has one), and no hand takes any of the fold.
  const actions = [{ kind: 'fold', to: null }, { kind: 'call', to: null }, { kind: 'raise', to: 20 }, { kind: 'allin', to: 100 }];
  const frequencies = [0, 0.1, 0.2, 0.7];
  assert.equal(frequencies.reduce((sum, x) => sum + x, 0), 1);
  assert.notEqual(0.7 + 0.2 + 0.1 + 0, 1);
  const weight = f64([1, 1, 1, 1, 0, 0]);
  const rows = fillByStrength({ actions, frequencies, strength: f64([0.9, 0.8, 0.7, 0.6, 0.2, 0.1]), weight });
  assert.ok(rows[0].every((x) => x === 0), `no fold: ${rows[0]}`);
  assert.deepEqual([rows[1][4], rows[1][5]], [1, 1]);
  assert.ok(Math.abs(overall(rows, weight)[1] - 0.1) < 1e-15);
});

test('hands of no weight placed exactly where one band ends take the band that starts there, as the frequencies say (c2)', () => {
  // The largest raise is 50% of a weight of 72: it ends at 36, where the two hands of no weight lie (after a hand of 36), and
  // the smaller raise starts there. The same of 70% all-in of a weight of 1, ending at 0.7. (Divided by the frequencies summed
  // in the order of the bands, 0.9999999999999999, the edges fell at 36.00000000000001 and 0.7000000000000001, and those hands
  // took the largest bet: both c2 seats.)
  const raises = [{ kind: 'fold', to: null }, { kind: 'call', to: null }, { kind: 'raise', to: 20 }, { kind: 'raise', to: 40 }];
  const rows = fillByStrength({ actions: raises, frequencies: [0.01, 0.08, 0.41, 0.5], strength: f64([0.9, 0.5, 0.4, 0.1]), weight: f64([36, 0, 0, 36]) });
  assert.deepEqual(rows.map((row) => [row[1], row[2]]), [[0, 0], [0, 0], [1, 1], [0, 0]]);
  const allin = [{ kind: 'fold', to: null }, { kind: 'call', to: null }, { kind: 'raise', to: 20 }, { kind: 'allin', to: 100 }];
  const again = fillByStrength({ actions: allin, frequencies: [0, 0.1, 0.2, 0.7], strength: f64([0.9, 0.5, 0.1]), weight: f64([0.7, 0, 0.3]) });
  assert.deepEqual(again.map((row) => row[1]), [0, 0, 1, 0]);
});

test('every row sums to 1 within the lock check\'s rounding', () => {
  const rows = fillByStrength({ actions: FACING, frequencies: [0.1, 0.7, 0.2], strength: f64([0.3, 0.6, 0.9, 0.1, 0.45]), weight: f64([0.1, 0.7, 1e-9, 2.5, 1 / 3]) });
  for (let i = 0; i < 5; i += 1) assert.ok(Math.abs(rows.reduce((s, row) => s + row[i], 0) - 1) <= LOCK_LIMITS.rowSum);
});

test('refusals: no weight at all, frequencies that are not probabilities of these actions', () => {
  const base = { actions: FACING, frequencies: [0.3, 0.5, 0.2], strength: f64([0.9, 0.1]), weight: f64([1, 1]) };
  assert.equal(codeOf(() => fillByStrength({ ...base, weight: f64([0, 0]) })), 'SOLVER_SPEC_INVALID');
  assert.equal(codeOf(() => fillByStrength({ ...base, frequencies: [0.3, 0.5] })), 'SOLVER_SPEC_INVALID');
  assert.equal(codeOf(() => fillByStrength({ ...base, frequencies: [0.3, 0.5, 0.3] })), 'SOLVER_SPEC_INVALID');
  assert.equal(codeOf(() => fillByStrength({ ...base, frequencies: [-0.1, 0.9, 0.2] })), 'SOLVER_SPEC_INVALID');
  assert.equal(codeOf(() => fillByStrength({ ...base, frequencies: [NaN, 0.8, 0.2] })), 'SOLVER_SPEC_INVALID');
  assert.equal(codeOf(() => fillByStrength({ ...base, strength: f64([0.9]) })), 'SOLVER_SPEC_INVALID');
  assert.equal(codeOf(() => fillByStrength({ ...base, actions: [...FACING, { kind: 'shove', to: 9 }], frequencies: [0.3, 0.5, 0.2, 0] })), 'SOLVER_SPEC_INVALID');
  assert.equal(codeOf(() => fillByStrength(base)), null);
  // More frequencies than actions, the extra one of none: still not a frequency for every action.
  assert.equal(codeOf(() => fillByStrength({ ...base, frequencies: [0.3, 0.5, 0.2, 0] })), 'SOLVER_SPEC_INVALID');
  // A weight below 0 (the others summing above 0) or without end is no weight of a hand.
  assert.equal(codeOf(() => fillByStrength({ ...base, weight: f64([-0.5, 2]) })), 'SOLVER_SPEC_INVALID');
  assert.equal(codeOf(() => fillByStrength({ ...base, weight: f64([Infinity, 1]) })), 'SOLVER_SPEC_INVALID');
});

test('frequencies a little short of 1 (within what a fill takes) are read as their share of their sum', () => {
  // Sum 1 - 8e-10: each action takes its frequency over the sum, not the frequency itself.
  const frequencies = [0.3, 0.5, 0.2 - 8e-10];
  const sum = frequencies.reduce((s, x) => s + x, 0);
  const weight = f64([1, 1, 1, 1, 1]);
  const rows = fillByStrength({ actions: FACING, frequencies, strength: f64([0.9, 0.7, 0.5, 0.3, 0.1]), weight });
  overall(rows, weight).forEach((x, a) => assert.ok(Math.abs(x - frequencies[a] / sum) < 1e-13, `action ${a}: ${x}, not ${frequencies[a] / sum}`));
});

test('the last action that has a frequency takes the hands of no weight at the end, not an action of none after it', () => {
  // Fold has none and comes last: the weakest hand, of no weight, sits at the end and calls (the strongest, the only hand of
  // any weight, takes both frequencies).
  const rows = fillByStrength({ actions: FACING, frequencies: [0, 0.5, 0.5], strength: f64([0.9, 0.1]), weight: f64([1, 0]) });
  assert.deepEqual(rows, [[0, 0], [0.5, 1], [0.5, 0]]);
});

test('a hand of a weight small beside where it lies, across a band\'s edge, sums to 1 all the same', () => {
  // The middle hand lies at 1e6 and is 1e-6 wide: its two shares are each rounded to the doubles near 1e6.
  const weight = f64([1e6, 1e-6, 1e6]);
  const rows = fillByStrength({ actions: [{ kind: 'check', to: null }, { kind: 'bet', to: 5 }], frequencies: [0.5, 0.5], strength: f64([3, 2, 1]), weight });
  checkStrategy(Float64Array.from(rows.flat()), 2, 3);
  assert.ok(rows[0][1] > 0 && rows[1][1] > 0, 'the middle hand is mixed');
});

test('a hand whose weight is lost to rounding where it lies still gets one action: no row is empty (cd3)', () => {
  // The second hand's interval [1, 1 + 1e-17) is [1, 1) in doubles: it takes the action of the band where it lies.
  for (const frequencies of [[0.5, 0.5], [0.5 - 4e-10, 0.5]]) {
    const strategy = fillByStrength({ actions: [{ kind: 'fold' }, { kind: 'call' }], frequencies, strength: [3, 2, 1], weight: [1, 1e-17, 1] });
    for (let i = 0; i < 3; i += 1) assert.ok(Math.abs(strategy[0][i] + strategy[1][i] - 1) < 1e-12, `${frequencies}: hand ${i}`);
    assert.ok(strategy[1][0] === 1 && strategy[0][2] > 0.999, `${frequencies}: the strongest calls, the weakest folds`);
  }
  // Positive weights so small beside where they lie that every one rounds away, after a sum a little short of 1.
  const many = fillByStrength({ actions: [{ kind: 'bet', to: 5 }, { kind: 'check' }], frequencies: [0.07, 0.93 - 5e-10], strength: [5, 4, 3, 2, 1],
    weight: [300 * 0.07, 1.691768418476429e-16, 1.691768418476429e-16, 100, 179] });
  for (let i = 0; i < 5; i += 1) assert.ok(Math.abs(many[0][i] + many[1][i] - 1) < 1e-12, `hand ${i}`);
});
