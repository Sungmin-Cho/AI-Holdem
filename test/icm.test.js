import test from 'node:test';
import assert from 'node:assert/strict';
import { icmEquities } from '../shared/icm.js';

const close = (actual, expected, tolerance = 1e-9) => {
  assert.equal(actual.length, expected.length);
  actual.forEach((value, i) => assert.ok(Math.abs(value - expected[i]) <= tolerance * Math.max(1, Math.abs(expected[i])),
    `index ${i}: ${value} vs ${expected[i]}`));
};
const sum = (values) => values.reduce((a, b) => a + b, 0);

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Oracle: every finishing order, each with its Malmuth-Harville probability.
function bruteForce(stacks, prizes) {
  const out = stacks.map(() => 0);
  const live = stacks.map((stack, i) => i).filter((i) => stacks[i] > 0);
  const walk = (left, place, probability) => {
    if (left.length === 0) return;
    const total = sum(left.map((i) => stacks[i]));
    for (const i of left) {
      const p = probability * stacks[i] / total;
      out[i] += p * (prizes[place] ?? 0);
      walk(left.filter((j) => j !== i), place + 1, p);
    }
  };
  walk(live, 0, 1);
  return out;
}

test('two players: chip share of the difference plus second prize', () => {
  close(icmEquities([3000, 1000], [7000, 3000]), [0.75 * 7000 + 0.25 * 3000, 0.25 * 7000 + 0.75 * 3000]);
  close(icmEquities([1, 1], [6000, 4000]), [5000, 5000]);
});

test('three players match the hand calculation for 50/30/20 stacks and prizes', () => {
  // A: 25 + 30·19/56 + 20·9/56; B: 15 + 30·3/8 + 20·13/40; C: 10 + 30·2/7 + 20·18/35.
  close(icmEquities([50, 30, 20], [50, 30, 20]), [25 + 375 / 28, 32.75, 10 + 132 / 7]);
});

test('the ICM oracle table of the solver epic (P0) holds as written', () => {
  // Stacks, prizes and equities as the P0 report fixed them for this module.
  close(icmEquities([70, 30], [65, 35]), [56, 44]);
  close(icmEquities([50, 30, 20], [50, 30, 20]), [1075 / 28, 131 / 4, 202 / 7]);
  close(icmEquities([25, 25, 25, 25], [50, 30, 20, 0]), [25, 25, 25, 25]);
  close(icmEquities([60, 25, 15], [100, 0, 0]), [60, 25, 15]);
});

test('equal stacks split the prize pool equally', () => {
  for (let n = 2; n <= 9; n += 1) {
    const prizes = [5000, 3000, 2000];
    close(icmEquities(Array(n).fill(1500), prizes), Array(n).fill(sum(prizes.slice(0, n)) / n));
  }
});

test('winner-take-all equity is the chip share of the prize', () => {
  const stacks = [1200, 300, 4500, 2000, 2000];
  close(icmEquities(stacks, [10000]), stacks.map((s) => 10000 * s / sum(stacks)));
});

test('equities always add up to the prizes the remaining players can win', () => {
  const rng = mulberry32(406);
  for (let round = 0; round < 300; round += 1) {
    const n = 2 + Math.floor(rng() * 8);
    const stacks = Array.from({ length: n }, () => 1 + Math.floor(rng() * 20000));
    const prizes = Array.from({ length: 1 + Math.floor(rng() * 9) }, () => Math.floor(rng() * 5000)).sort((a, b) => b - a);
    const equities = icmEquities(stacks, prizes);
    assert.ok(Math.abs(sum(equities) - sum(prizes.slice(0, n))) < 1e-6, `round ${round}`);
    equities.forEach((e) => assert.ok(e >= 0));
  }
});

test('every shape up to six players matches the full finishing-order enumeration', () => {
  const rng = mulberry32(20261214);
  for (let round = 0; round < 200; round += 1) {
    const n = 1 + Math.floor(rng() * 6);
    const stacks = Array.from({ length: n }, () => (rng() < 0.15 ? 0 : 1 + Math.floor(rng() * 9000)));
    if (stacks.every((s) => s === 0)) stacks[0] = 10;
    const prizes = Array.from({ length: 1 + Math.floor(rng() * 7) }, () => Math.floor(rng() * 4000)).sort((a, b) => b - a);
    close(icmEquities(stacks, prizes), bruteForce(stacks, prizes), 1e-12);
  }
});

test('nine players match the enumeration and finish quickly', () => {
  const stacks = [12000, 300, 4500, 2200, 8000, 150, 600, 9900, 3100];
  const prizes = [2800, 1850, 1350, 1050, 850, 700, 580, 450, 370];
  const started = performance.now();
  const equities = icmEquities(stacks, prizes);
  assert.ok(performance.now() - started < 200);
  close(equities, bruteForce(stacks, prizes), 1e-12);
});

test('a busted seat (zero chips) has no equity and does not change the others', () => {
  const withZero = icmEquities([0, 4000, 0, 2000], [5000, 3000, 2000]);
  const without = icmEquities([4000, 2000], [5000, 3000, 2000]);
  close(withZero, [0, without[0], 0, without[1]], 1e-15);
});

test('one player left takes the first prize', () => {
  close(icmEquities([0, 9000, 0], [5000, 3000, 2000]), [0, 5000, 0]);
});

test('more prizes than players: only the first places count; fewer: the rest win nothing', () => {
  close(icmEquities([500, 500], [5000, 3000, 2000]), [4000, 4000]);
  close(icmEquities([100, 100, 100, 100], [10000]), [2500, 2500, 2500, 2500]);
  // A winner-take-all structure padded to the players left: a prize of zero is a prize.
  close(icmEquities([1, 1], [10000, 0]), [5000, 5000]);
});

test('the result is deterministic and follows the seats when they are permuted', () => {
  const stacks = [1234, 5678, 910, 1112, 1314];
  const prizes = [5000, 3000, 2000];
  assert.deepEqual(icmEquities(stacks, prizes), icmEquities(stacks, prizes));
  const order = [3, 0, 4, 2, 1];
  const permuted = icmEquities(order.map((i) => stacks[i]), prizes);
  close(permuted, order.map((i) => icmEquities(stacks, prizes)[i]), 1e-12);
});

test('the largest safe totals are still taken', () => {
  close(icmEquities([1, Number.MAX_SAFE_INTEGER - 1], [10000]), [10000 / Number.MAX_SAFE_INTEGER, 10000 * ((Number.MAX_SAFE_INTEGER - 1) / Number.MAX_SAFE_INTEGER)], 1e-6);
  const prize = icmEquities([100, 100], [Number.MAX_SAFE_INTEGER - 1, 1]);
  assert.equal(prize[0], prize[1]);
});

test('invalid input is refused with ICM_INVALID', () => {
  const bad = [
    [[], [100]], [[0, 0], [100]], [Array(10).fill(100), [100]], [[100, -1], [100]], [[100, 1.5], [100]],
    [[100, Number.NaN], [100]], [[100, '5'], [100]], [[100, 200], []], [[100, 200], [-1]], [[100, 200], [Number.POSITIVE_INFINITY]],
    [null, [100]], [[100, 200], null], [{ length: 2, 0: 70, 1: 30 }, [65, 35]], [[70, 30], { length: 2, 0: 65, 1: 35 }], [[Number.MAX_SAFE_INTEGER + 1, 1], [100]],
    [[Number.MAX_SAFE_INTEGER, 1], [100]], [[100, 200], [Number.MAX_SAFE_INTEGER, 1]],
    [[1, 1], [Number.MIN_VALUE, Number.MIN_VALUE]], [[100, 200], [0.5]],
    // The first seat's stack is checked as the others are.
    [[-1, 100], [100]], [['100', 100], [100]],
    // A later prize is checked as the first one is.
    [[1, 1], [1, -1]], [[1, 1], [1, 0.5]],
    // Holes in a sparse list are refused, not carried into the result.
    // eslint-disable-next-line no-sparse-arrays
    [[100, , 200], [7000, 3000]], [[100, 200], [7000, , 3000]],
  ];
  for (const [stacks, prizes] of bad) {
    assert.throws(() => icmEquities(stacks, prizes), (error) => error.code === 'ICM_INVALID', JSON.stringify([stacks, prizes]));
  }
});

// Issue 406 (round i23): each list is read once - its length once, each element once by index,
// checked as it is read - so what is checked is what is computed with.
test('each list is read once: its length, then each element, checked as it is read', () => {
  const firstLength = (values, length) => {
    let reads = 0;
    return new Proxy(values, { get: (target, key) => (key === 'length' ? (reads++ === 0 ? length : target.length) : target[key]) });
  };
  // Ten equal stacks whose length reads 2 first are two seats; 32 stacks whose length reads 1
  // first are one seat, holding the first prize.
  close(icmEquities(firstLength(Array(10).fill(10), 2), [100]), [50, 50]);
  assert.deepEqual(icmEquities(firstLength(Array(32).fill(10), 1), [10, 5]), [10]);
  close(icmEquities([1, 1], firstLength([6000, 4000, 7, 7, 7], 2)), [5000, 5000]);
  // A read that throws is invalid input; a hole is refused before any later element is read;
  // a tenth place, or a list as long as an array can be, is refused before its elements.
  const noLength = new Proxy([1, 1], { get: (target, key) => {
    if (key === 'length') throw new Error('unreadable length');
    return target[key];
  } });
  const throwingFirst = [1, 1];
  Object.defineProperty(throwingFirst, 0, { get() { throw new Error('unreadable element'); }, enumerable: true });
  const holeThenThrow = [];
  holeThenThrow.length = 2;
  Object.defineProperty(holeThenThrow, 1, { get() { throw new Error('read past a hole'); }, enumerable: true });
  const longest = [];
  longest.length = 2 ** 32 - 1;
  for (const [label, stacks, prizes] of [
    ['stack length throws', noLength, [100]], ['prize length throws', [1, 1], noLength],
    ['stack element throws', throwingFirst, [100]], ['prize element throws', [1, 1], throwingFirst],
    ['stack hole first', holeThenThrow, [100]], ['prize hole first', [1, 1], holeThenThrow],
    ['ten places', [1, 1], Array(10).fill(0)], ['longest prize list', [1, 1], longest],
  ]) {
    assert.throws(() => icmEquities(stacks, prizes), (error) => error.code === 'ICM_INVALID', label);
  }
});
