// #472 PR-B: the double precision limit of the FGS, closed as a property rather than case by case. Large prizes, payouts with
// three levels or a satellite, and two actions that are almost equal are drawn from a fixed seed; the value, the paired gain and
// the standard error of fgs.js are compared with an exact rational reference written in this file (BigInt fractions over the
// exact whole-chip stacks the module settled). Every case has to be (a) inside the resolution the module declares, and a gain
// published as resolved has to have the sign of the exact gain; there is no third outcome.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { FgsError, fgs, fgsDecision, fgsRules } from '../training/icm/fgs.js';

const dir = new URL('../training/data/', import.meta.url);
const pairTable = openAllin2(
  fs.readFileSync(new URL('allin2-v1.bin', dir)),
  fs.readFileSync(new URL('allin2-v1.sha256', dir), 'utf8').split(/\s+/)[0],
);

// ---------------------------------------------------------------- exact rationals (BigInt fractions)

const gcd = (a, b) => { let x = a < 0n ? -a : a; let y = b < 0n ? -b : b; while (y !== 0n) [x, y] = [y, x % y]; return x; };
const q = (n, d = 1n) => {
  if (d < 0n) { n = -n; d = -d; } // eslint-disable-line no-param-reassign
  const g = gcd(n, d) || 1n;
  return { n: n / g, d: d / g };
};
const add = (a, b) => q(a.n * b.d + b.n * a.d, a.d * b.d);
const sub = (a, b) => q(a.n * b.d - b.n * a.d, a.d * b.d);
const mul = (a, b) => q(a.n * b.n, a.d * b.d);
const div = (a, b) => q(a.n * b.d, a.d * b.n);
const ZERO = q(0n);
/** A rational as a double (scaled to 2^400 first: a value of 1e-30 keeps 40 digits, the rounding is the one of Number). */
const toNumber = (a) => Number((a.n * (1n << 400n)) / a.d) / 2 ** 400;

/**
 * The exact value of every seat of a hand that started with `start` and ended with `end` (whole chips), by the rules of the
 * module: the seats with chips share the top places by the Malmuth-Harville ICM, the seats the hand busted take the places
 * below them (a larger start stack finishes higher, equal ones share the places they cover). `prizes` is by place.
 */
const cache = new Map(); // the same settled stacks recur across samples and across the two actions
function exactValues(start, end, prizes) {
  const key = `${start}|${end}|${prizes}`;
  if (!cache.has(key)) cache.set(key, exactValuesOf(start, end, prizes));
  return cache.get(key);
}
function exactValuesOf(start, end, prizes) {
  const n = start.length;
  const out = new Array(n).fill(ZERO);
  const alive = [];
  const busted = [];
  for (let seat = 0; seat < n; seat += 1) (end[seat] > 0 ? alive : busted).push(seat);
  const prize = (place) => q(BigInt(prizes[place] ?? 0));
  if (alive.length === 1) out[alive[0]] = prize(0);
  else {
    const rest = (remaining, weight, place) => {
      const total = remaining.reduce((sum, seat) => sum + BigInt(end[seat]), 0n);
      for (const seat of remaining) {
        const w = mul(weight, q(BigInt(end[seat]), total));
        out[seat] = add(out[seat], mul(w, prize(place)));
        if (remaining.length > 1) rest(remaining.filter((other) => other !== seat), w, place + 1);
      }
    };
    rest(alive, q(1n), 0);
  }
  const order = [...busted].sort((a, b) => start[a] - start[b]); // the worst first
  let worst = n; // places are 1-based; `worst` is the last place of the group
  for (let i = 0; i < order.length;) {
    let j = i + 1;
    while (j < order.length && start[order[j]] === start[order[i]]) j += 1;
    const best = worst - (j - i) + 1;
    let sum = ZERO;
    for (let place = best; place <= worst; place += 1) sum = add(sum, prize(place - 1));
    for (let k = i; k < j; k += 1) out[order[k]] = div(sum, q(BigInt(j - i)));
    worst = best - 1;
    i = j;
  }
  return out;
}

/** A double as the exact rational it is (the published numbers are compared with the exact ones without rounding either side). */
const fromNumber = (x) => {
  let scaled = x;
  let k = 0n;
  while (!Number.isInteger(scaled)) { scaled *= 2; k += 1n; }
  return q(BigInt(scaled), 1n << k);
};
const within = (published, exact, resolution) => {
  const gap = sub(fromNumber(published), exact);
  const abs = gap.n < 0n ? q(-gap.n, gap.d) : gap;
  const limit = fromNumber(resolution);
  return abs.n * limit.d <= limit.n * abs.d;
};

const mean = (list) => div(list.reduce((sum, x) => add(sum, x), ZERO), q(BigInt(list.length)));
/** The exact squared standard error of the mean of `list` (sample variance over n): a rational, the root is never taken. */
const squaredError = (list) => {
  const m = mean(list);
  const squares = list.reduce((sum, x) => add(sum, mul(sub(x, m), sub(x, m))), ZERO);
  return div(squares, q(BigInt((list.length - 1) * list.length)));
};
/** |published - sqrt(exact)| <= resolution without a root: max(0, published - resolution)^2 <= exact <= (published + resolution)^2. */
const seWithin = (published, exact, resolution) => {
  const low = published - resolution <= 0 ? ZERO : mul(sub(fromNumber(published), fromNumber(resolution)), sub(fromNumber(published), fromNumber(resolution)));
  const high = mul(add(fromNumber(published), fromNumber(resolution)), add(fromNumber(published), fromNumber(resolution)));
  const le = (a, b) => a.n * b.d <= b.n * a.d;
  return le(low, exact) && le(exact, high);
};

// ---------------------------------------------------------------- the generator (fixed seed)

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const POOL = 2 ** 32;
const HANDS = ['AA', 'KK', 'AKs', 'T9s', '72o', 'J2o', '55', 'A5s'];

function drawCase(rand) {
  const int = (low, high) => low + Math.floor(rand() * (high - low + 1));
  const pick = (list) => list[int(0, list.length - 1)];
  // the geometry that broke a first version: two equal leaders and two crumbs, three payout levels around 1e9
  if (rand() < 0.15) {
    const lead = int(10 ** 8, 4.1 * 10 ** 8);
    const level = int(5 * 10 ** 8, 10 ** 9);
    const bb = Math.ceil(lead / 25);
    return {
      stacks: [lead, int(1, 3), int(1, 3), lead + int(0, 1)], prizes: [2 * level, level, level], bb, seats: 4, button: int(0, 3), seed: int(1, 1000000), hand: pick(HANDS),
    };
  }
  const seats = int(2, 4);
  // stacks: a leader much larger than the rest, a table of equals, a short stack among big ones, or small chips
  const style = pick(['leader', 'leader', 'equal', 'short', 'tiny']);
  let stacks;
  if (style === 'leader') {
    const top = pick([int(10 ** 6, 10 ** 9), int(10 ** 8, 10 ** 9), 1000000000]);
    stacks = Array.from({ length: seats }, (_, k) => (k === 0 ? top : int(1, pick([3, 100, 10000]))));
  } else if (style === 'equal') {
    const each = int(1, 10 ** 8);
    stacks = new Array(seats).fill(each).map((x) => x + pick([0, 0, 1, 7]));
  } else if (style === 'short') {
    const big = int(10 ** 5, 10 ** 8);
    stacks = Array.from({ length: seats }, (_, k) => (k === 0 ? int(1, 3) : big + int(0, 9)));
  } else stacks = Array.from({ length: seats }, () => int(1, 40));
  // shuffle which seat is the big one
  for (let k = stacks.length - 1; k > 0; k -= 1) { const j = int(0, k); [stacks[k], stacks[j]] = [stacks[j], stacks[k]]; }
  const sorted = [...stacks].sort((a, b) => b - a);
  const bb = Math.max(2, Math.ceil(sorted[1] / 25), Math.ceil(sorted[0] / 1000));
  // prizes: winner-take-all, satellite (equal top places), three levels, near-flat with a large base, or random
  const kind = pick(['wta', 'sat', 'three', 'base', 'random', 'three']);
  const cap = Math.floor(POOL / Math.max(2, seats));
  let prizes;
  if (kind === 'wta') prizes = [pick([1, int(1, 10 ** 6), int(2 ** 30, POOL - 1), POOL])];
  else if (kind === 'sat') {
    const each = pick([int(1, 1000), int(2 ** 30, cap), 2 ** 31, cap]);
    prizes = new Array(int(1, Math.max(1, seats - 1))).fill(each);
  } else if (kind === 'three') {
    const low = int(0, Math.floor(cap / 4));
    prizes = [low + int(1, Math.floor(cap / 2)), low + int(0, Math.floor(cap / 4)), low].slice(0, Math.min(3, seats));
    prizes.sort((a, b) => b - a);
  } else if (kind === 'base') {
    const base = int(2 ** 28, cap - 8);
    prizes = Array.from({ length: seats }, (_, k) => base + (seats - 1 - k) * int(0, 3));
  } else {
    prizes = Array.from({ length: int(1, seats) }, () => int(0, cap));
    prizes.sort((a, b) => b - a);
  }
  if (prizes.reduce((sum, x) => sum + x, 0) > POOL) prizes = [Math.floor(POOL / 2)];
  return {
    stacks, prizes, bb, seats, button: int(0, seats - 1), seed: int(1, 1000000), hand: pick(HANDS),
  };
}

const heroOf = (seats, button) => (seats === 2 ? button : (button + 3) % seats); // the first to act

const refuses = (error) => error instanceof FgsError && ['FGS_INVALID', 'FGS_HISTORY_UNREACHED', 'FGS_OUT_OF_RANGE'].includes(error.code);

// ---------------------------------------------------------------- the property

const CASES = 250;
// the cases of the reviews that found the limits, each before any random case: three payout levels where the first-place premium
// cancels in the paired mean (unresolved), a prize offset of 2^31 added back to a centred value of 4e-8, and 19899 samples whose
// running mean has to stay inside its own bound
const FIXED = [
  {
    stacks: [410000000, 1, 1, 410000000], prizes: [2000000000, 1000000000, 1000000000], sb: 1, bb: 16400000, seats: 4, button: 0, seed: 10, hand: 'J2o', hero: 0, history: '0', unresolved: true,
  },
  {
    stacks: [4, 67999996], prizes: [2147483648, 2147483647], sb: 1, bb: 100000, seats: 2, button: 0, seed: 1, hand: 'AA',
  },
  {
    stacks: [1, 1], prizes: [539], sb: 1, bb: 2, seats: 2, button: 0, seed: 1, hand: 'AA', samples: 19899,
  },
  // satellites whose gain is resolvable and has to be resolved: a leader near first prize (2^31), and a seat of 1e9 chips
  {
    stacks: [1000000000, 1, 1], prizes: [2147483648, 2147483648], sb: 1, bb: 1000000, seats: 3, button: 0, seed: 1, hand: 'AA', hero: 0, history: '', resolved: true,
  },
  // six seats, a satellite of five equal prizes and a leader of 1e12 chips: the exact variance is about 1e-150 (a root of a
  // rounded variance would be zero)
  {
    stacks: [1099511627740, 1, 2, 3, 4, 5], prizes: new Array(5).fill(536870912), sb: 1, bb: 1099511628, seats: 6, button: 3, seed: 1, hand: 'AA', hero: 0, history: '', resolved: true,
  },
  {
    stacks: [1, 1000000041, 2], prizes: [2000000000, 2000000000], sb: 1, bb: 10000000, seats: 3, button: 0, seed: 1, hand: 'AA', hero: 1, history: '0', resolved: true,
  },
];
const SAMPLES = 100;

function judge(label, published, exact, resolution) {
  assert.ok(within(published, exact, resolution), `${label}: published ${published}, exact ${toNumber(exact)}, resolution ${resolution}`);
}

test('property: every published value, gain and standard error is inside its resolution of the exact rational (no third outcome)', () => {
  const rand = mulberry32(472);
  let kept = 0;
  let unresolved = 0;
  let resolvedCases = 0;
  for (let c = 0; c < CASES; c += 1) {
    const draw = c < FIXED.length ? FIXED[c] : drawCase(rand);
    const blinds = { sb: draw.sb ?? Math.max(1, Math.floor(draw.bb / 2)), bb: draw.bb, ante: 0 };
    const samples = draw.samples ?? SAMPLES;
    const base = {
      stacks: draw.stacks, prizes: draw.prizes, blinds, button: draw.button, depth: 1, samples, maxSolves: 1, seed: draw.seed, pairTable,
    };
    // fgs: the value of every seat
    const settled = [];
    let table;
    try { table = fgsRules.probing((event) => settled.push(event.stacks), () => fgs(base)); } catch (error) { if (refuses(error)) continue; throw error; }
    assert.equal(settled.length, samples);
    const exact = settled.map((end) => exactValues(draw.stacks, end, draw.prizes));
    table.values.forEach((v, seat) => {
      const list = exact.map((row) => row[seat]);
      judge(`case ${c} seat ${seat} value`, v.value, mean(list), v.resolution);
      assert.ok(seWithin(v.se, squaredError(list), v.resolution), `case ${c} seat ${seat} se ${v.se} (exact ${Math.sqrt(toNumber(squaredError(list)))}) resolution ${v.resolution}`);
    });
    kept += 1;
    // fgsDecision: the first actor, fold against all in
    const hero = draw.hero ?? heroOf(draw.seats, draw.button);
    const pairs = [];
    let out;
    try {
      out = fgsRules.probing((event) => pairs.push(event), () => fgsDecision({ ...base, hero, hand: draw.hand, history: draw.history ?? '' }));
    } catch (error) { if (refuses(error)) continue; throw error; }
    const folds = pairs.map((event) => exactValues(draw.stacks, event.fold, draw.prizes)[hero]);
    const shoves = pairs.map((event) => exactValues(draw.stacks, event.shove, draw.prizes)[hero]);
    const gains = shoves.map((value, k) => sub(value, folds[k]));
    const one = out.afterOneHand;
    judge(`case ${c} fold`, one.fold.value, mean(folds), one.fold.resolution);
    judge(`case ${c} shove`, one.shove.value, mean(shoves), one.shove.resolution);
    judge(`case ${c} gain`, one.gain.value, mean(gains), one.gain.resolution);
    assert.ok(seWithin(one.gain.se, squaredError(gains), one.gain.resolution), `case ${c} gain se ${one.gain.se} resolution ${one.gain.resolution}`);
    assert.ok(seWithin(one.fold.se, squaredError(folds), one.fold.resolution), `case ${c} fold se ${one.fold.se} resolution ${one.fold.resolution}`);
    assert.ok(seWithin(one.shove.se, squaredError(shoves), one.shove.resolution), `case ${c} shove se ${one.shove.se} resolution ${one.shove.resolution}`);
    const exactGain = mean(gains);
    if (draw.unresolved) assert.equal(one.gain.resolved, false, 'the hard case is reported as unresolved');
    if (draw.resolved) assert.equal(one.gain.resolved, true, 'a gain a double can carry is resolved');
    if (one.gain.resolved) {
      resolvedCases += 1;
      assert.ok(Math.sign(one.gain.value) === Math.sign(Number(exactGain.n)) && exactGain.n !== 0n, `case ${c}: a resolved gain has the sign of the exact one`);
    } else unresolved += 1;
  }
  // the generator has to reach both outcomes, otherwise the property proves nothing
  assert.ok(kept >= CASES * 0.5, `kept ${kept}`);
  assert.ok(resolvedCases >= 10, `resolved ${resolvedCases}`);
  assert.ok(unresolved >= 1, `unresolved ${unresolved}`);
  console.log(`property cases kept ${kept}, resolved ${resolvedCases}, unresolved ${unresolved}`);
});
