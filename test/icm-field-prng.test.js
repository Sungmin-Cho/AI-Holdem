// #472 PR-A: the random stream of the ICM estimators and its own logarithm.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRng, lnPlain } from '../training/icm/prng.js';

const words = (seed, count) => {
  const rng = createRng(seed);
  return Array.from({ length: count }, () => rng.word());
};

test('the stream of a seed is fixed: pinned words, Exp(1) draws and logarithms (the same on every Node, the suite runs on 20, 22 and 26)', () => {
  assert.deepEqual(words(1, 8), [2442144158, 3238099751, 3819917871, 2104621829, 2021136066, 4223536128, 1515984730, 2298887649]);
  assert.deepEqual(words(0, 6), [3809008728, 1133695204, 53579671, 2891528803, 139681546, 2203266335]);
  assert.deepEqual(words(0xffffffff, 6), [835879718, 1921286648, 2356205009, 1885780724, 980451116, 1053911718]);
  const rng = createRng(12345);
  assert.deepEqual([rng.exp(), rng.exp(), rng.unit()], [2.1139362757070876, 0.0145582526089667, 0.9171242811587097]);
  assert.deepEqual([lnPlain(2), lnPlain(0.1), lnPlain(1e-300)], [0.6931471805599453, -2.3025850929940455, -690.7755278982137]);
});

test('lnPlain agrees with Math.log to a few ulps over a grid, and near 1 where the series is exact', () => {
  for (let i = 1; i <= 4000; i += 1) {
    const x = i / 997;
    const a = lnPlain(x);
    const b = Math.log(x);
    assert.ok(Math.abs(a - b) <= 4e-16 * Math.abs(b) + 1e-300 || Math.abs(a - b) <= 2e-16, `ln(${x}): ${a} vs ${b}`);
  }
  for (const k of [1, 2, 3, 7, 100, 12345]) {
    for (const x of [1 - k * 2 ** -53, 1 + k * 2 ** -52, 1 - k * 2 ** -40]) {
      assert.ok(Math.abs(lnPlain(x) - Math.log(x)) <= 2e-16 * Math.abs(Math.log(x)) + 1e-300, `ln(${x})`);
    }
  }
  assert.equal(lnPlain(1), 0);
  assert.ok(Math.abs(lnPlain(5e-324) - Math.log(5e-324)) < 1e-12, 'a subnormal');
  assert.ok(Math.abs(lnPlain(1.7976931348623157e308) - Math.log(1.7976931348623157e308)) < 1e-12);
  for (const bad of [0, -1, Infinity, NaN]) assert.throws(() => lnPlain(bad), RangeError);
});

test('Exp(1) draws have mean 1 and variance 1 and are never negative', () => {
  const rng = createRng(11);
  const n = 400000;
  let sum = 0;
  let square = 0;
  for (let i = 0; i < n; i += 1) {
    const e = rng.exp();
    assert.ok(e >= 0 && Number.isFinite(e));
    sum += e; square += e * e;
  }
  const mean = sum / n;
  const variance = square / n - mean * mean;
  assert.ok(Math.abs(mean - 1) < 4.5 / Math.sqrt(n), `mean ${mean}`);
  assert.ok(Math.abs(variance - 1) < 0.02, `variance ${variance}`);
});

test('unit() is in [0, 1) and uses 53 bits; below(k) is uniform and refuses a bad k', () => {
  const rng = createRng(3);
  let high = 0;
  for (let i = 0; i < 20000; i += 1) {
    const u = rng.unit();
    assert.ok(u >= 0 && u < 1);
    if (u > 0.5) high += 1;
  }
  assert.ok(Math.abs(high - 10000) < 4.5 * Math.sqrt(5000));
  const counts = new Array(7).fill(0);
  const r2 = createRng(4);
  for (let i = 0; i < 70000; i += 1) counts[r2.below(7)] += 1;
  for (const c of counts) assert.ok(Math.abs(c - 10000) < 4.5 * Math.sqrt(10000 * 6 / 7), `counts ${counts}`);
  for (const bad of [0, -1, 1.5, 2 ** 32 + 1]) assert.throws(() => r2.below(bad), RangeError);
  assert.equal(r2.below(1), 0);
});

test('a seed is a whole number from 0 to 2^32 - 1; two seeds give two streams; the same seed the same stream', () => {
  for (const bad of [-1, 1.5, 2 ** 32, NaN, '1', null, undefined]) assert.throws(() => createRng(bad), RangeError);
  assert.deepEqual(words(5, 6), words(5, 6));
  assert.notDeepEqual(words(5, 6), words(6, 6));
  assert.doesNotThrow(() => createRng(0));
  assert.doesNotThrow(() => createRng(0xffffffff));
});
