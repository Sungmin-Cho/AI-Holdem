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
 * The exact values of a rollout that played `hands` (each with its start and end stacks in whole chips) and ended with
 * `last`, by the rules of the module: every hand banks the prize of each seat it busted, which takes the places below the
 * seats still in (a larger start stack finishes higher, equal ones share the places they cover), and the seats that hold
 * chips at the end share the top places by the Malmuth-Harville ICM. `prizes` is by place.
 */
const bits = (mask) => { let n = 0; for (let m = mask; m > 0; m &= m - 1) n += 1; return n; };
const prizeOf = (prizes, place) => q(BigInt(prizes[place] ?? 0));
function bustValues(start, end, prizes) {
  const out = new Array(start.length).fill(ZERO);
  const busted = [];
  let playing = 0;
  for (let seat = 0; seat < start.length; seat += 1) {
    if (start[seat] === 0) continue;
    playing += 1;
    if (end[seat] === 0) busted.push(seat);
  }
  const order = busted.sort((a, b) => start[a] - start[b]); // the worst first
  let worst = playing; // places are 1-based; `worst` is the last place of the group
  for (let i = 0; i < order.length;) {
    let j = i + 1;
    while (j < order.length && start[order[j]] === start[order[i]]) j += 1;
    const best = worst - (j - i) + 1;
    let sum = ZERO;
    for (let place = best; place <= worst; place += 1) sum = add(sum, prizeOf(prizes, place - 1));
    for (let k = i; k < j; k += 1) out[order[k]] = div(sum, q(BigInt(j - i)));
    worst = best - 1;
    i = j;
  }
  return out;
}
const cache = new Map(); // the same settled stacks recur across samples and across the two actions
/** The ICM of the seats that hold chips, over the subsets of the seats that took the top places (no order is listed). */
function icmExact(stacks, prizes) {
  const key = `${stacks}|${prizes}`;
  let out = cache.get(key);
  if (out !== undefined) return out;
  out = new Array(stacks.length).fill(ZERO);
  const alive = stacks.map((_, seat) => seat).filter((seat) => stacks[seat] > 0);
  const probability = new Array(1 << alive.length).fill(ZERO);
  probability[0] = q(1n);
  for (let mask = 0; mask < probability.length - 1; mask += 1) {
    if (probability[mask].n === 0n) continue;
    const rest = alive.reduce((total, seat, j) => (mask & (1 << j) ? total : total + BigInt(stacks[seat])), 0n);
    for (let j = 0; j < alive.length; j += 1) {
      if (mask & (1 << j)) continue;
      const w = mul(probability[mask], q(BigInt(stacks[alive[j]]), rest));
      probability[mask | (1 << j)] = add(probability[mask | (1 << j)], w);
      out[alive[j]] = add(out[alive[j]], mul(w, prizeOf(prizes, bits(mask))));
    }
  }
  cache.set(key, out);
  return out;
}
function exactRollout(hands, last, prizes) {
  let out = icmExact(last, prizes);
  for (const { start, end } of hands) {
    if (!start.some((chips, seat) => chips > 0 && end[seat] === 0)) continue;
    const banked = bustValues(start, end, prizes);
    out = out.map((value, seat) => add(value, banked[seat]));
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
  // two to five seats, five (120 finishing orders for the reference) the rarest: its cases cost the most
  const seats = pick([2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 5]);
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
  const prizes = drawPrizes(rand, seats);
  return {
    stacks, prizes, bb, seats, button: int(0, seats - 1), seed: int(1, 1000000), hand: pick(HANDS),
  };
}

// prizes: winner-take-all, satellite (equal top places), three levels, near-flat with a large base, or random
function drawPrizes(rand, seats) {
  const int = (low, high) => low + Math.floor(rand() * (high - low + 1));
  const pick = (list) => list[int(0, list.length - 1)];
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
  return prizes;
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
  // nine seats, the largest roster, in two other geometries: a final table with every place paid on a ladder and stacks of
  // 1 to 14 big blinds, and a satellite of three tickets where two near-equal leaders sit among seven crumbs. The chips are
  // small (the ICM of nine stacks of large distinct chips has denominators of thousands of bits); the prizes are large.
  // `complete`: both APIs must answer for these (a refusal is not a reason to skip them).
  {
    stacks: [18, 4, 28, 6, 14, 2, 10, 22, 8], prizes: [500000000, 300000000, 200000000, 150000000, 110000000, 80000000, 60000000, 40000000, 30000000],
    sb: 1, bb: 2, seats: 9, button: 4, seed: 7, hand: 'AKs', complete: true,
  },
  {
    stacks: [3, 40, 1, 2, 5, 41, 4, 1, 2], prizes: [1000000000, 1000000000, 1000000000], sb: 1, bb: 2, seats: 9, button: 1, seed: 3, hand: 'AA', complete: true,
  },
];
const SAMPLES = 100;

function judge(label, published, exact, resolution) {
  assert.ok(within(published, exact, resolution), `${label}: published ${published}, exact ${toNumber(exact)}, resolution ${resolution}`);
}

test('property: every published value, gain and standard error is inside its resolution of the exact rational (no third outcome)', () => {
  const rand = mulberry32(472);
  let kept = 0;
  let fiveSeats = 0; // cases of five seats that reached the checks of both APIs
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
    try { table = fgsRules.probing((event) => settled.push(event), () => fgs(base)); } catch (error) { if (refuses(error) && !draw.complete) continue; throw error; }
    assert.equal(settled.length, samples);
    const exact = settled.map((event) => exactRollout(event.hands, event.stacks, draw.prizes));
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
    } catch (error) { if (refuses(error) && !draw.complete) continue; throw error; }
    assert.equal(pairs.length, samples);
    const folds = pairs.map((event) => exactRollout(event.foldHands, event.foldLast, draw.prizes)[hero]);
    const shoves = pairs.map((event) => exactRollout(event.shoveHands, event.shoveLast, draw.prizes)[hero]);
    const gains = shoves.map((value, k) => sub(value, folds[k]));
    const one = out.afterOneHand;
    judge(`case ${c} fold`, one.fold.value, mean(folds), one.fold.resolution);
    judge(`case ${c} shove`, one.shove.value, mean(shoves), one.shove.resolution);
    judge(`case ${c} gain`, one.gain.value, mean(gains), one.gain.resolution);
    assert.ok(seWithin(one.gain.se, squaredError(gains), one.gain.resolution), `case ${c} gain se ${one.gain.se} resolution ${one.gain.resolution}`);
    assert.ok(seWithin(one.fold.se, squaredError(folds), one.fold.resolution), `case ${c} fold se ${one.fold.se} resolution ${one.fold.resolution}`);
    assert.ok(seWithin(one.shove.se, squaredError(shoves), one.shove.resolution), `case ${c} shove se ${one.shove.se} resolution ${one.shove.resolution}`);
    const exactGain = mean(gains);
    if (draw.seats === 5) fiveSeats += 1;
    if (draw.unresolved) assert.equal(one.gain.resolved, false, 'the hard case is reported as unresolved');
    if (draw.resolved) assert.equal(one.gain.resolved, true, 'a gain a double can carry is resolved');
    if (one.gain.resolved) {
      resolvedCases += 1;
      assert.ok(Math.sign(one.gain.value) === Math.sign(Number(exactGain.n)) && exactGain.n !== 0n, `case ${c}: a resolved gain has the sign of the exact one`);
    } else unresolved += 1;
  }
  // the generator has to reach both outcomes, otherwise the property proves nothing
  assert.ok(kept >= CASES * 0.5, `kept ${kept}`);
  assert.ok(fiveSeats >= 10, `five-seat cases checked ${fiveSeats}`);
  assert.ok(resolvedCases >= 10, `resolved ${resolvedCases}`);
  assert.ok(unresolved >= 1, `unresolved ${unresolved}`);
  console.log(`property cases kept ${kept}, five-seat ${fiveSeats}, resolved ${resolvedCases}, unresolved ${unresolved}`);
});

// ---------------------------------------------------------------- depth 2 to 8

/** Short stacks (1 to 4.5 big blinds) in three chip scales, so that busts happen hand after hand. */
function drawDeep(rand, seats) {
  const int = (low, high) => low + Math.floor(rand() * (high - low + 1));
  const unit = [1, 100, 10 ** 7][int(0, 2)];
  const stacks = Array.from({ length: seats }, () => int(2, 9) * unit + int(0, unit > 1 ? 9 : 0));
  return {
    stacks, prizes: drawPrizes(rand, seats), bb: 2 * unit, seats, button: int(0, seats - 1), seed: int(1, 1000000), hand: HANDS[int(0, HANDS.length - 1)],
  };
}

// [seats, depth]. CI runs a few that reach the limit of 8 hands (the time budget); `ICM_FGS_DEEP=1` runs every depth
// and four seats as well, for a change of the rollout or of how busts are banked.
const EVERY_DEPTH = process.env.ICM_FGS_DEEP === '1';
// Four seats with all places paid: a seat busted in an earlier hand holds a banked prize above the floor. With three seats
// only the worst place can bust before the last hand, and its excess over the floor is nothing, so a lost bank would not show.
// CI checks its table values only: both APIs bank in the same rollout, the table already shows a lost bank, and the decision
// would nearly double the case's time. The run of every depth checks the decision too.
const BANKED = [4, 3, { stacks: [3, 3, 12, 12], prizes: [50, 30, 15, 5], bb: 2, button: 0, seed: 5, hand: 'AKs', tableOnly: !EVERY_DEPTH }];
const DEEP = EVERY_DEPTH
  ? [[2, 2], [2, 3], [2, 4], [2, 5], [2, 6], [2, 7], [2, 8], [3, 2], [3, 3], [3, 5], [3, 8], [4, 4], BANKED]
  : [[2, 8], [3, 3], BANKED];

test('property at depth 2 to 8: every after-depth value, gain and error is inside its resolution of the exact rational, busts banked hand by hand', () => {
  const rand = mulberry32(480);
  let deepestHand = 0;
  let laterBusts = 0;
  let resolvedCases = 0;
  for (const [seats, depth, fixed] of DEEP) {
    const draw = fixed ? { ...fixed, seats } : drawDeep(rand, seats);
    const label = `${seats} seats, depth ${depth}`;
    const base = {
      stacks: draw.stacks, prizes: draw.prizes, blinds: { sb: draw.bb / 2, bb: draw.bb, ante: 0 }, button: draw.button, depth, samples: SAMPLES, maxSolves: 60, seed: draw.seed, pairTable,
    };
    const noted = (hands) => {
      deepestHand = Math.max(deepestHand, hands.length);
      if (hands.some(({ start, end }, k) => k > 0 && start.some((chips, seat) => chips > 0 && end[seat] === 0))) laterBusts += 1;
    };
    const settled = [];
    const table = fgsRules.probing((event) => settled.push(event), () => fgs(base));
    assert.equal(settled.length, SAMPLES);
    const exact = settled.map((event) => { noted(event.hands); return exactRollout(event.hands, event.stacks, draw.prizes); });
    table.values.forEach((v, seat) => {
      const list = exact.map((row) => row[seat]);
      judge(`${label} seat ${seat} value`, v.value, mean(list), v.resolution);
      assert.ok(seWithin(v.se, squaredError(list), v.resolution), `${label} seat ${seat} se ${v.se} resolution ${v.resolution}`);
    });
    if (draw.tableOnly) continue;
    const hero = heroOf(seats, draw.button);
    const pairs = [];
    const out = fgsRules.probing((event) => pairs.push(event), () => fgsDecision({ ...base, hero, hand: draw.hand, history: '' }));
    assert.deepEqual([pairs.length, out.accepted], [SAMPLES, SAMPLES], `${label}: an empty history takes every deal`);
    const folds = pairs.map((event) => { noted(event.foldHands); return exactRollout(event.foldHands, event.foldLast, draw.prizes)[hero]; });
    const shoves = pairs.map((event) => { noted(event.shoveHands); return exactRollout(event.shoveHands, event.shoveLast, draw.prizes)[hero]; });
    const gains = shoves.map((value, k) => sub(value, folds[k]));
    const after = out.afterDepth;
    for (const [name, list, got] of [['fold', folds, after.fold], ['shove', shoves, after.shove], ['gain', gains, after.gain]]) {
      judge(`${label} ${name}`, got.value, mean(list), got.resolution);
      assert.ok(seWithin(got.se, squaredError(list), got.resolution), `${label} ${name} se ${got.se} resolution ${got.resolution}`);
    }
    if (after.gain.resolved) {
      resolvedCases += 1;
      const exactGain = mean(gains);
      assert.ok(Math.sign(after.gain.value) === Math.sign(Number(exactGain.n)) && exactGain.n !== 0n, `${label}: a resolved gain has the sign of the exact one`);
    }
  }
  // the cases have to reach the limit, bank busts after the first hand, and resolve some gains, or the property proves nothing
  assert.equal(deepestHand, 8, 'a rollout played all eight hands');
  assert.ok(laterBusts >= 400, `busts after the first hand ${laterBusts}`);
  const decisions = DEEP.filter(([, , fixed]) => !fixed?.tableOnly).length;
  assert.equal(resolvedCases, decisions, 'every decision here resolves its gain');
  console.log(`deep cases: rollouts with a later bust ${laterBusts}, resolved gains ${resolvedCases}`);
});
