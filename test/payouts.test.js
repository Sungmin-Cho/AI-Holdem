import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PAYOUT_PRESETS, PAYOUT_SCALE, normalizePayouts, payoutsOf, placeBusts, prizeForPlace, remainingPrizes,
} from '../shared/payouts.js';

const invalid = (error) => error.code === 'PAYOUTS_INVALID';

test('presets are non-increasing positive integer shares that add up to the scale', () => {
  assert.equal(PAYOUT_SCALE, 10000);
  assert.deepEqual(Object.keys(PAYOUT_PRESETS), ['winner-take-all', 'sng-50-30-20', 'mtt-ft-9']);
  assert.deepEqual(PAYOUT_PRESETS['winner-take-all'], [10000]);
  assert.deepEqual(PAYOUT_PRESETS['sng-50-30-20'], [5000, 3000, 2000]);
  assert.deepEqual(PAYOUT_PRESETS['mtt-ft-9'], [2800, 1850, 1350, 1050, 850, 700, 580, 450, 370]);
  // The table of presets itself cannot be changed, only read.
  assert.ok(Object.isFrozen(PAYOUT_PRESETS));
  for (const shares of Object.values(PAYOUT_PRESETS)) {
    assert.ok(Object.isFrozen(shares));
    assert.equal(shares.reduce((a, b) => a + b, 0), PAYOUT_SCALE);
    shares.forEach((share, i) => assert.ok(Number.isInteger(share) && share > 0 && (i === 0 || share <= shares[i - 1])));
  }
});

test('a preset id, a custom share list or a stored record normalizes to one shape', () => {
  assert.deepEqual(normalizePayouts('winner-take-all', { seats: 2 }), { presetId: 'winner-take-all', shares: [10000] });
  assert.deepEqual(normalizePayouts('sng-50-30-20', { seats: 6 }), { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] });
  assert.deepEqual(normalizePayouts('mtt-ft-9', { seats: 9 }).shares, [2800, 1850, 1350, 1050, 850, 700, 580, 450, 370]);
  assert.deepEqual(normalizePayouts([6000, 4000], { seats: 3 }), { presetId: 'custom', shares: [6000, 4000] });
  // Equal shares for neighbouring places are allowed (a lower place pays no more).
  assert.deepEqual(normalizePayouts([5000, 5000], { seats: 2 }), { presetId: 'custom', shares: [5000, 5000] });
  assert.deepEqual(normalizePayouts({ presetId: 'custom', shares: [7000, 3000] }, { seats: 2 }), { presetId: 'custom', shares: [7000, 3000] });
  assert.deepEqual(normalizePayouts({ presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] }, { seats: 3 }), { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] });
  // A list that matches a preset in its length and first share only stays custom; a list
  // equal to a preset becomes that preset.
  assert.deepEqual(normalizePayouts([5000, 3500, 1500], { seats: 3 }), { presetId: 'custom', shares: [5000, 3500, 1500] });
  assert.deepEqual(normalizePayouts({ presetId: 'custom', shares: [5000, 3500, 1500] }, { seats: 3 }), { presetId: 'custom', shares: [5000, 3500, 1500] });
  assert.deepEqual(normalizePayouts([5000, 3000, 2000], { seats: 3 }), { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] });
  // The result never aliases the frozen preset or the caller's array.
  const input = [6000, 4000];
  const out = normalizePayouts(input, { seats: 2 });
  input[0] = 1;
  assert.deepEqual(out.shares, [6000, 4000]);
  normalizePayouts('winner-take-all', { seats: 2 }).shares.push(1);
  assert.deepEqual(PAYOUT_PRESETS['winner-take-all'], [10000]);
});

test('invalid payout structures are refused with PAYOUTS_INVALID', () => {
  const cases = [
    ['unknown-preset', 9], ['custom', 9], ['', 9], [[], 3], [[5000, 4000], 3], [[5000, 5001], 3], [[4000, 6000], 3],
    [[10000, 0], 3], [[5000, 5000.5], 3], [[-1, 10001], 3], [['5000', '5000'], 3], [[2500, 2500, 2500, 2500], 3],
    ['sng-50-30-20', 2], ['mtt-ft-9', 8], ['sng-50-30-20', 3.5], [[6000, 4000], 2.5], [{ presetId: 'sng-50-30-20', shares: [6000, 4000] }, 3],
    // Each rule alone: ordered whole shares that add up to more than the scale, and
    // ordered shares that add up to it but are not whole.
    [[6000, 5000], 3], [[6000.5, 3999.5], 3],
    // The order holds between every pair of places, not only the first two.
    [[5000, 2000, 3000], 3],
    // A negative last share, in order, adding up to the scale.
    [[10001, -1], 3],
    // A stored custom record is held to the same share rules.
    [{ presetId: 'custom', shares: [7000, 2000] }, 3],
    // A preset's id with shares that agree in length and first place only.
    [{ presetId: 'sng-50-30-20', shares: [5000, 3500, 1500] }, 3], [{ presetId: 'sng-50-30-20', shares: [5000, 3000, 1500, 500] }, 4],
    [{ presetId: 'custom' }, 3], [{ presetId: 'custom', shares: [10000], extra: 1 }, 3], [{ shares: [10000] }, 3],
    [null, 3], [10000, 3], [[10000], 1], [[10000], 10],
    // A preset id is a string, not an array that holds one; a sparse list has a hole.
    [{ presetId: ['sng-50-30-20'], shares: [5000, 3000, 2000] }, 3], [{ presetId: ['custom'], shares: [7000, 3000] }, 3],
    // eslint-disable-next-line no-sparse-arrays
    [[6000, , 4000], 3],
  ];
  for (const [input, seats] of cases) {
    assert.throws(() => normalizePayouts(input, { seats }), invalid, JSON.stringify([input, seats]));
  }
});

test('a game without a payout record reads as winner-take-all', () => {
  assert.deepEqual(payoutsOf({}), { presetId: 'winner-take-all', shares: [10000] });
  assert.deepEqual(payoutsOf({ payouts: { presetId: 'custom', shares: [7000, 3000] } }), { presetId: 'custom', shares: [7000, 3000] });
});

test('a place takes its share; a shared place takes the average of the places it covers', () => {
  const payouts = { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] };
  assert.equal(prizeForPlace(payouts, 1), 5000);
  assert.equal(prizeForPlace(payouts, 3), 2000);
  assert.equal(prizeForPlace(payouts, 4), 0);
  assert.equal(prizeForPlace(payouts, 2, 3), 2500);
  assert.equal(prizeForPlace(payouts, 3, 4), 1000);
  assert.equal(prizeForPlace(payouts, 5, 6), 0);
  // A game's config read back names the preset its share list matched.
  assert.deepEqual(payoutsOf({ payouts: normalizePayouts([5000, 3000, 2000], { seats: 3 }) }), { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] });
  // The average is exact, half units included.
  assert.equal(prizeForPlace({ presetId: 'custom', shares: [5001, 2999, 2000] }, 2, 3), 2499.5);
  for (const [place, placeTo] of [[0, 0], [0, 1], [2, 1], [1.5, 2], [1, 10], [1, 1.5]]) {
    assert.throws(() => prizeForPlace(payouts, place, placeTo), invalid);
  }
  // The ninth place is a place: a final table pays it, alone or shared with the eighth.
  const finalTable = normalizePayouts('mtt-ft-9', { seats: 9 });
  assert.equal(prizeForPlace(finalTable, 9), 370);
  assert.equal(prizeForPlace(finalTable, 8, 9), 410);
});

test('the players still in play compete for the first places', () => {
  const payouts = { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] };
  assert.deepEqual(remainingPrizes(payouts, 5), [5000, 3000, 2000, 0, 0]);
  assert.deepEqual(remainingPrizes(payouts, 2), [5000, 3000]);
  assert.deepEqual(remainingPrizes(payouts, 1), [5000]);
  assert.throws(() => remainingPrizes(payouts, 0), invalid);
  assert.throws(() => remainingPrizes(payouts, 10), invalid);
  assert.throws(() => remainingPrizes(payouts, 2.5), invalid);
  // Nine players at a final table still compete for all nine prizes.
  assert.deepEqual(remainingPrizes(normalizePayouts('mtt-ft-9', { seats: 9 }), 9), [2800, 1850, 1350, 1050, 850, 700, 580, 450, 370]);
});

test('busts are placed from their starting stacks; a player without a stack in chips is refused', () => {
  const p = (playerId, startStack) => ({ playerId, startStack });
  assert.deepEqual(placeBusts({ busted: [p('a', 600), p('b', 300), p('c', 300)], survivors: [p('d', 900)] }), [
    { playerId: 'b', place: 3, placeTo: 4, startStack: 300 },
    { playerId: 'c', place: 3, placeTo: 4, startStack: 300 },
    { playerId: 'a', place: 2, placeTo: 2, startStack: 600 },
    { playerId: 'd', place: 1, placeTo: 1, startStack: 900 },
  ]);
  assert.deepEqual(placeBusts({ busted: [p('a', 0)], survivors: [p('b', 5), p('c', 5)] }), [{ playerId: 'a', place: 3, placeTo: 3, startStack: 0 }]);
  // A tie above a smaller bust shares the places it covers.
  assert.deepEqual(placeBusts({ busted: [p('a', 100), p('b', 300), p('c', 300)], survivors: [p('d', 900)] }), [
    { playerId: 'a', place: 4, placeTo: 4, startStack: 100 },
    { playerId: 'b', place: 2, placeTo: 3, startStack: 300 },
    { playerId: 'c', place: 2, placeTo: 3, startStack: 300 },
    { playerId: 'd', place: 1, placeTo: 1, startStack: 900 },
  ]);
  for (const [busted, survivors] of [[[p('a', Number.NaN)], []], [[p('a', 1.5)], []], [[p('a', '300')], []], [[p('a', -1)], []],
    [[{ startStack: 5 }], []], [[null], []], [[], [p('b', Number.NaN)]], [[], [p(7, 5)]],
    // Each argument is a list on its own, and a starting stack is a safe chip count.
    ['', [p('b', 5)]], [[p('a', 5)], ''], [[p('a', 2 ** 53)], [p('b', 5)]]]) {
    assert.throws(() => placeBusts({ busted, survivors }), invalid, JSON.stringify([busted, survivors]));
  }
});

// Issue 406 (round i23): a share list is copied by index, one to nine places; a stored
// record's shares are a list too, never an object that only looks like one.
test('a share list of nine places is a list; ten, or an object shaped as a list, is refused', () => {
  const nine = [2000, 1500, 1200, 1000, 1000, 900, 900, 800, 700];
  assert.deepEqual(normalizePayouts(nine, { seats: 9 }).shares, nine);
  assert.deepEqual(normalizePayouts({ presetId: 'mtt-ft-9', shares: [...PAYOUT_PRESETS['mtt-ft-9']] }, { seats: 9 }),
    { presetId: 'mtt-ft-9', shares: PAYOUT_PRESETS['mtt-ft-9'] });
  assert.throws(() => normalizePayouts([...nine.slice(0, 8), 400, 300], { seats: 9 }), invalid);
  const shaped = { length: 2, 0: 6000, 1: 4000 };
  assert.throws(() => normalizePayouts({ presetId: 'custom', shares: shaped }, { seats: 3 }), invalid);
  assert.throws(() => normalizePayouts({ presetId: 'sng-50-30-20', shares: { length: 3, 0: 5000, 1: 3000, 2: 2000 } }, { seats: 3 }), invalid);
  // A share that cannot be read is not skipped, whatever the others add up to.
  const unreadable = [6000, 0, 4000];
  Object.defineProperty(unreadable, 1, { get() { throw new Error('unreadable share'); }, enumerable: true });
  assert.throws(() => normalizePayouts(unreadable, { seats: 3 }), invalid);
});
