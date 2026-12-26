// The lab's views of a node (#445 PR-D, training/solver/views.js): the equity of the acting range against the opponent's
// reach, each value within 1e-6 of the exact rational value of the reaches given (design 3.2), checked against an exact
// enumeration in BigInt; what a class's mix is worth; the hand categories. The cases are the counterexamples the design
// reviews found (named by where they came from), and the mutations the guarantee rests on are shown to be caught here:
// the second sweep off (`direct: false`) and the class weights unscaled (`scale: false`). A slack of 1 for 4 is shown to
// keep the guarantee (the estimate bounds the error: the slack is margin, not correctness).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EQUITY_LIMITS, DRAW_CATEGORIES, MADE_CATEGORIES, classMixValues, computeEquity, drawCategories, equitySteps, equityView, equityWork,
  madeCategory, rangeCategories,
} from '../training/solver/views.js';
import { rangeHands } from '../training/solver/ranges.js';
import { HAND_CLASSES, cardInt, categoryOfScore, scoreCards, toCardInts } from '../shared/poker-eval.js';

// A double as an exact rational: its numerator over 2^1100 (every finite double, subnormals too, is a whole multiple of 2^-1074).
function big(x) {
  if (x === 0) return 0n;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, x);
  const hi = view.getUint32(0);
  const lo = view.getUint32(4);
  const exp = (hi >>> 20) & 0x7ff;
  const mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  const m = exp === 0 ? mant : mant | (1n << 52n);
  const e = exp === 0 ? -1074 : exp - 1075;
  return m << BigInt(e + 1100);
}
const run = (steps) => { for (;;) { const step = steps.next(); if (step.done) return step.value; } };
// The exact value of hand i of the acting player: twice the reach it beats plus the reach it ties, over twice the reach it meets,
// over every runout (null when it meets none).
function exactOf({ hands, p, reach, board }, i) {
  const mine = hands[p];
  const them = hands[1 - p];
  const deck = [];
  for (let card = 0; card < 52; card += 1) if (!board.includes(card)) deck.push(card);
  const missing = 5 - board.length;
  const runouts = [];
  if (missing === 0) runouts.push([]);
  else if (missing === 1) for (const card of deck) runouts.push([card]);
  else for (let x = 0; x < deck.length; x += 1) for (let y = x + 1; y < deck.length; y += 1) runouts.push([deck[x], deck[y]]);
  let num = 0n;
  let den = 0n;
  const a = mine.c1[i];
  const b = mine.c2[i];
  for (const runout of runouts) {
    if (runout.includes(a) || runout.includes(b)) continue;
    const full = [...board, ...runout];
    const s = scoreCards([a, b, ...full]);
    for (let j = 0; j < them.c1.length; j += 1) {
      if (!(reach[1 - p][j] > 0)) continue;
      const c = them.c1[j];
      const d = them.c2[j];
      if ([a, b, ...runout].includes(c) || [a, b, ...runout].includes(d)) continue;
      const w = big(reach[1 - p][j]);
      const t = scoreCards([c, d, ...full]);
      den += 2n * w;
      if (t < s) num += 2n * w; else if (t === s) num += w;
    }
  }
  return den === 0n ? null : [num, den];
}
const ratio = ([num, den]) => Number((num * 10n ** 18n) / den) / 1e18;

function spot(boardText, range0, range1, adjust) {
  const board = boardText.split(' ').map(cardInt);
  const hands = [rangeHands(range0, board), rangeHands(range1, board)];
  const reach = [Float64Array.from(hands[0].weight), Float64Array.from(hands[1].weight)];
  if (adjust) adjust(hands, reach);
  return { hands, p: 0, reach, board };
}
/** What is wrong of the equity of `input` (with `tune`), against the exact values: hands and classes past the bound, and exact ones not exact. */
function faults(input, tune) {
  const out = run(equitySteps(input, tune));
  const { hands, reach } = input;
  const bad = [];
  let worst = 0;
  const classes = new Map();
  for (let i = 0; i < hands[0].c1.length; i += 1) {
    if (!(reach[0][i] > 0)) continue;
    const exact = exactOf(input, i);
    const value = out.combos[i];
    if (exact === null) { if (!Number.isNaN(value)) bad.push(['none', i, value]); continue; }
    if (typeof value !== 'number') { bad.push(['hand not a number', i, value]); continue; }
    const e = ratio(exact);
    worst = Math.max(worst, Math.abs(value - e));
    if (!(Math.abs(value - e) <= EQUITY_LIMITS.bound)) bad.push(['hand', i, value, e]);
    // A value that is 0 or 1 exactly is that, exactly. (½ is exact when the hand only ties: the case of the same class both ways.)
    if ((exact[0] === 0n || exact[0] === exact[1]) && value !== e) bad.push(['exact', i, value, e]);
    const k = hands[0].cls[i];
    const sum = classes.get(k) ?? [0n, 0n];
    const r = big(reach[0][i]);
    sum[0] += r * exact[0];
    sum[1] += r * exact[1];
    classes.set(k, sum);
  }
  for (const [k, sum] of classes) {
    const value = out.classes.get(k);
    const e = ratio(sum);
    // (A number, compared as one: a class's null would otherwise pass as 0.)
    if (typeof value !== 'number' || !(Math.abs(value - e) <= EQUITY_LIMITS.bound)) bad.push(['class', HAND_CLASSES[k], value, e]);
    // A class all of whose hands win (or lose) against all they meet is 1 (or 0) exactly.
    if ((sum[0] === 0n || sum[0] === sum[1]) && value !== e) bad.push(['class exact', HAND_CLASSES[k], value, e]);
  }
  // A class of the range none of whose hands meets an opponent hand has no value — and is there with none.
  for (const [k, value] of out.classes) if (!classes.has(k) && value !== null) bad.push(['class none', HAND_CLASSES[k], value]);
  const present = new Set();
  for (let i = 0; i < hands[0].c1.length; i += 1) if (reach[0][i] > 0) present.add(hands[0].cls[i]);
  for (const k of present) if (!out.classes.has(k)) bad.push(['class missing', HAND_CLASSES[k]]);
  for (const k of out.classes.keys()) if (!present.has(k)) bad.push(['class not of the range', HAND_CLASSES[k]]);
  return { bad, worst };
}

const ALL = Object.fromEntries(HAND_CLASSES.map((cls) => [cls, 0.1]));
const EVERY = Object.fromEntries(HAND_CLASSES.map((cls) => [cls, 1]));
// A class held at the least weight there is (Number.MIN_VALUE): its weights underflow unless they are scaled (dc5).
const subnormal = (name) => (hands, reach) => { for (let i = 0; i < hands[0].c1.length; i += 1) if (HAND_CLASSES[hands[0].cls[i]] === name) reach[0][i] = Number.MIN_VALUE; };
// Heavy cancellation: the opponent reach is almost all in the hands the acting hand blocks (the second sweep's case).
const blockedMass = (hands, reach) => {
  const held = [cardInt('As'), cardInt('Ks')];
  for (let j = 0; j < hands[1].c1.length; j += 1) {
    const blocked = held.includes(hands[1].c1[j]) || held.includes(hands[1].c2[j]);
    reach[1][j] = blocked ? 1 : 1e-12 * (1 + (j % 7));
  }
};
// The reaches of named hands, every other hand of both sides at none: `picks` a side each, { 'As Ah': reach }.
const reachOf = (picks) => (hands, reach) => {
  for (const side of [0, 1]) {
    reach[side].fill(0);
    for (const [text, value] of Object.entries(picks[side])) {
      const [a, b] = text.split(' ').map(cardInt);
      const i = hands[side].c1.findIndex((c, k) => (c === a && hands[side].c2[k] === b) || (c === b && hands[side].c2[k] === a));
      assert.ok(i >= 0, `${text} is in the range`);
      reach[side][i] = value;
    }
  }
};
const MIN = Number.MIN_VALUE;
// Ties at the least reach there is (the implementation reviews of #445 PR-D, r1): half of a subnormal reach is none, so a tie
// is counted whole and the half taken after the division, in both sweeps.
const TIES = [
  ['a subnormal tie with a heavy blocked hand (sol r1, the second sweep)', ['2s 3h 4d 8c 9s', { AA: 1 }, { AA: 1, 88: 1, AKo: 1 },
    reachOf([{ 'As Ah': 1 }, { 'Ac Ad': MIN, '8d 8h': MIN, 'As Kd': 1 }])]],
  ['a subnormal tie alone (sol r1, the sweep)', ['2s 3h 4d 8c 9s', { AA: 1 }, { AA: 1, 88: 1 }, reachOf([{ 'As Ah': 1 }, { 'Ac Ad': MIN, '8d 8h': MIN }])]],
  ['a class of a subnormal tie and a loss (astra r1)', ['Ah Ad 8c 3c 2c', { AKs: 1 }, { AKo: 1, 88: 1 },
    reachOf([{ 'As Ks': 1, 'Ac Kc': 1 }, { 'Ac Kh': MIN, '8h 8s': MIN, 'As Kc': 1 }])]],
];
const CASES = [
  ...TIES,
  ['the same class both ways (ties)', ['2s 3h 4d 8c 9s', { AA: 1 }, { AA: 1 }]],
  ['every hand blocked (no value)', ['As Ah Ad Ks Kh', { AKs: 1, QQ: 1 }, { AKs: 0.1, AKo: 0.2, KK: 0.3 }]],
  ['dd2 (sol): one opponent class blocked', ['Ad Kh Kd Kc 2c', { AA: 1 }, { AKs: 0.1, A2s: 0.1 }]],
  ['a class split by suits', ['As Ks 8s 2h Jd', { QJs: 1 }, { AJs: 1 }]],
  ['dd3 (sol): cancellation in the prefix sums', ['Ah Qd Js 8s 3h', { AA: 1 }, { AA: 0.3, KTs: 0.37 }]],
  ['dd3 (astra) 1', ['As Ah Ad Ks Kh', { KK: 1 }, { KQo: 0.1, AQs: 0.0001 }]],
  ['dd3 (astra) 2', ['As Ah Ad Ks Kh', { KK: 1 }, { KQo: 0.1, QQ: 0.0001, AQs: 0.1194 }]],
  ['dd4 (sol)', ['As Ad Kc 7d 2h', { AQo: 1 }, { AA: 1, KK: 0.0341, AJs: 0.0001 }]],
  ['dd4 (astra) 2', ['Ks Qc Qh 2s 2d', { KJs: 1 }, { TT: 0.0099, KK: 0.1454 }]],
  ['dc5 (astra): a subnormal class', ['2c 7d 9h 3s 4c', { KK: 1, JJ: 1 }, { AA: 0.125, QQ: 0.0625 }, subnormal('KK')]],
  ['dc5 (sol): a subnormal class against two', ['As Ah Kd Kc 2s', { KK: 1, 33: 1 }, { AA: 1, AQs: 0.25 }, subnormal('KK')]],
  ['dc5 (sol): a subnormal class against every class', ['As Ah Kd Kc 2s', { KK: 1, 33: 1 }, ALL, subnormal('KK')]],
  ['a turn', ['As Ah Kd 7c', { KK: 1, QQ: 0.5, AKs: 0.3 }, { AA: 0.2, KQs: 0.7, JTs: 1, '72o': 0.4 }]],
  ['cancellation by a heavy blocked class', ['9s 9d Tc Js 2h', { K9s: 0.0001, J9s: 1, 22: 0.01 }, { 99: 1, A9s: 0.0001, '98s': 0.0004, '97s': 0.0002, '96s': 0.0001 }]],
  ['a small flop', ['As 7d 2c', { AKs: 1, 77: 0.5, QJs: 1 }, { KK: 0.5, AQo: 0.3, 22: 1, T9s: 1 }]],
  ['the blocked mass (river)', ['Qh Jd 7c 4s 2h', { AKs: 1 }, EVERY, blockedMass]],
  ['the blocked mass (turn)', ['Qh Jd 7c 4s', { AKs: 1 }, EVERY, blockedMass]],
];

for (const [name, args] of CASES) {
  test(`equity within ${EQUITY_LIMITS.bound} of the exact value, 0, 1 and none exactly: ${name}`, () => {
    const { bad } = faults(spot(...args));
    assert.deepEqual(bad, []);
  });
}

test('mutations: the second sweep off and the class weights unscaled are caught; a slack of 1 keeps the guarantee', () => {
  const heavyRiver = spot('Qh Jd 7c 4s 2h', { AKs: 1 }, EVERY, blockedMass);
  const heavyTurn = spot('Qh Jd 7c 4s', { AKs: 1 }, EVERY, blockedMass);
  assert.ok(faults(heavyRiver, { direct: false }).bad.some(([kind]) => kind === 'hand'), 'no second sweep: a hand is off by more than the bound');
  assert.ok(faults(heavyTurn, { direct: false }).bad.some(([kind]) => kind === 'hand'));
  const tiny = spot('2c 7d 9h 3s 4c', { KK: 1, JJ: 1 }, { AA: 0.125, QQ: 0.0625 }, subnormal('KK'));
  assert.ok(faults(tiny, { scale: false }).bad.some(([kind, cls]) => kind === 'class' && cls === 'KK'), 'unscaled: the subnormal class loses its value');
  for (const input of [heavyRiver, heavyTurn, tiny]) assert.deepEqual(faults(input, { slack: 1 }).bad, []);
});

test('subnormal ties: the second sweep alone gives the exact value (a quarter, a sixth of the class), so does the first where nothing heavy is blocked, and each with a slack of 1', () => {
  for (const [name, args] of TIES) {
    const input = spot(...args);
    // (Where a heavy blocked hand cancels the prefix sums, the first sweep alone has nothing left: that is the second's case.)
    const tunes = [{ threshold: -1 }, { slack: 1 }, ...(name.includes('alone') ? [{ threshold: Infinity }] : [])];
    for (const tune of tunes) assert.deepEqual(faults(input, tune).bad, [], `${name} ${JSON.stringify(tune)}`);
  }
  // The values themselves: As Ah ties one of two opponent hands of the same reach and loses to the other; of the AKs class,
  // As Ks does that and Ac Kc loses to the one it meets, which is half the reach.
  const sol = run(equitySteps(spot(...TIES[1][1])));
  assert.deepEqual([...sol.combos].filter((value) => !Number.isNaN(value)), [0.25]);
  const astra = run(equitySteps(spot(...TIES[2][1])));
  assert.deepEqual([...astra.combos].filter((value) => !Number.isNaN(value)).sort(), [0, 0.25]);
  assert.ok(Math.abs(astra.classes.get(HAND_CLASSES.indexOf('AKs')) - 1 / 6) <= 1e-15);
});

test('computeEquity: a clock past the limit once the work is done is refused, nothing given; a second sweep is weighed before it starts', async () => {
  // A river spot with no hand summed again: one runout, one step. The clock passes the limit only as the work ends.
  const plain = spot('Qh Jd 7c 4s 2h', { AKs: 1, QJs: 1, 77: 0.5 }, { AA: 0.3, KQs: 1, JTs: 0.7, 44: 1, '72o': 0.2 });
  let again = null;
  run(equitySteps(plain, { report: (seen) => { again = seen.again; } }));
  assert.deepEqual(again, []);
  let calls = 0;
  await assert.rejects(computeEquity(plain, { now: () => ((calls += 1) >= 3 ? 2001 : 0), pause: async () => {} }),
    (error) => error.code === 'LAB_SPEC_INVALID' && error.reason === 'equity-cost' && error.needed === 2001 && error.limit === 2000);
  // A spot whose hand is summed again: with more than half the limit gone by the end of the first sweep, it is refused before
  // the second (twice as long), and with less it is done. A spot with no second sweep at the same clock is done.
  const heavy = spot('Qh Jd 7c 4s 2h', { AKs: 1 }, EVERY, blockedMass);
  run(equitySteps(heavy, { report: (seen) => { again = seen.again; } }));
  assert.ok(again.length > 0);
  const after = (ms) => { let n = 0; return () => ((n += 1) === 1 ? 0 : ms); };
  await assert.rejects(computeEquity(heavy, { now: after(1100), pause: async () => {} }),
    (error) => error.code === 'LAB_SPEC_INVALID' && error.reason === 'equity-cost' && error.needed === 2200 && error.limit === 2000);
  const done = await computeEquity(heavy, { now: after(900), pause: async () => {} });
  assert.deepEqual([...done.combos].map(String), [...run(equitySteps(heavy)).combos].map(String));
  assert.ok(await computeEquity(plain, { now: after(1100), pause: async () => {} }));
});

test('the threshold between the sweep and the second sweep: a hand just past it is summed again, one at it is not, both within the bound', () => {
  const input = spot('Qh Jd 7c 4s 2h', { AKs: 1, QJs: 1, 77: 0.5 }, { AA: 0.3, KQs: 1, JTs: 0.7, 44: 1, '72o': 0.2 });
  let heard = null;
  run(equitySteps(input, { report: (seen) => { heard = seen; } }));
  // The hand with the largest estimate, and a threshold right at it and right under it.
  const [hand, estimate] = [...heard.estimates.entries()].filter(([, value]) => Number.isFinite(value)).reduce((most, entry) => (entry[1] > most[1] ? entry : most));
  assert.ok(estimate > 0);
  let at = null;
  let under = null;
  const fast = faults(input, { threshold: estimate, report: (seen) => { at = seen; } });
  const direct = faults(input, { threshold: estimate * (1 - 1e-9), report: (seen) => { under = seen; } });
  assert.equal(at.again.includes(hand), false);
  assert.equal(under.again.includes(hand), true);
  assert.deepEqual(fast.bad, []);
  assert.deepEqual(direct.bad, []);
});

test('computeEquity: refused for what it would take before any is done, refused past the limit with nothing of it given, and a stop gives nothing', async () => {
  const input = spot('As 7d 2c', { AKs: 1, 77: 0.5, QJs: 1 }, { KK: 0.5, AQo: 0.3, 22: 1, T9s: 1 });
  const { ms, evaluations } = equityWork(input);
  assert.ok(evaluations > 0 && ms >= 1);
  // Before: the estimate is past the limit.
  await assert.rejects(computeEquity(input, { now: () => 0, pause: async () => {}, limitMs: ms - 1 }),
    (error) => error.code === 'LAB_SPEC_INVALID' && error.reason === 'equity-cost' && error.needed === ms && error.limit === ms - 1);
  // While: the clock goes past the limit between two runouts.
  let clock = 0;
  await assert.rejects(computeEquity(input, { now: () => (clock += 400), pause: async () => {}, limitMs: 2000 }),
    (error) => error.code === 'LAB_SPEC_INVALID' && error.reason === 'equity-cost' && error.needed > 2000 && error.limit === 2000);
  // Stopped (the solve failed): the check throws at a pause, and nothing is returned.
  let paused = 0;
  let time = 0;
  const stopped = Object.assign(new Error('gone'), { code: 'LAB_FAILED' });
  await assert.rejects(computeEquity(input, { now: () => (time += EQUITY_LIMITS.sliceMs), pause: async () => { paused += 1; }, check: () => { if (paused > 0) throw stopped; }, limitMs: 1e9 }),
    (error) => error === stopped);
  // Given time, the values are the generator's.
  const done = await computeEquity(input, { now: () => 0, pause: async () => {} });
  const direct = run(equitySteps(input));
  assert.deepEqual([...done.combos].map(String), [...direct.combos].map(String));
  assert.deepEqual([...done.classes], [...direct.classes]);
  // The view rounds to 6 places and names the classes in HAND_CLASSES order; a hand without a value is null.
  const view = equityView(done, { indexes: new Set([0, 1]) });
  assert.deepEqual(view.classes.map((row) => row.cls), [...done.classes.keys()].sort((x, y) => x - y).map((k) => HAND_CLASSES[k]));
  for (const row of view.classes) {
    const value = done.classes.get(HAND_CLASSES.indexOf(row.cls));
    assert.equal(row.value, value === null ? null : Math.round(value * 1e6) / 1e6);
  }
  // So are the hands asked about one by one (r3): every one of the range's, to the same 6 places.
  const all = new Set(Array.from({ length: done.combos.length }, (_, i) => i));
  const each = equityView(done, { indexes: all });
  assert.equal(each.combos.size, done.combos.length);
  let fractional = 0;
  for (const [i, value] of each.combos) {
    assert.equal(value, Number.isNaN(done.combos[i]) ? null : Math.round(done.combos[i] * 1e6) / 1e6, String(i));
    if (value !== null && Math.round(value * 1e5) !== value * 1e5) fractional += 1;
  }
  assert.ok(fractional > 0, 'some value has a sixth decimal to keep');
});

test('classMixValues: a class is its hands\' Σ freq × value weighted by reach; one using an action without a value has none', () => {
  const hands = [{ cls: [0, 0, 1, 1, 2] }, { cls: [] }];
  // Two actions; hand 4 uses action 1, which has no value for it.
  const average = [0.25, 1, 0.5, 0, 0, /* action 1 */ 0.75, 0, 0.5, 1, 1];
  const values = [[1, 2, -1, 3, 0], [-2, 0, 1, 0.5, null]];
  const numbers = { p: 0, n: 5, actions: 2, average, weight: [1, 3, 0.5, 0.5, 2], possible: () => true, ev: (a, i) => values[a][i] };
  const { classes, combos } = classMixValues(numbers, hands, { indexes: new Set([0, 4]) });
  const mix = (i) => average[i] * values[0][i] + average[5 + i] * values[1][i];
  assert.deepEqual(classes, [
    { cls: HAND_CLASSES[0], value: Math.round(((1 * mix(0) + 3 * mix(1)) / 4) * 1000) / 1000 },
    { cls: HAND_CLASSES[1], value: Math.round(((0.5 * mix(2) + 0.5 * mix(3)) / 1) * 1000) / 1000 },
    { cls: HAND_CLASSES[2], value: null },
  ]);
  assert.equal(combos.get(0), Math.round(mix(0) * 1000) / 1000);
  assert.equal(combos.get(4), null);
  // A hand without reach is not a part of its class.
  const unreached = classMixValues({ ...numbers, weight: [1, 0, 0.5, 0.5, 2] }, hands);
  assert.equal(unreached.classes[0].value, Math.round(mix(0) * 1000) / 1000);
});

test('classMixValues: a hand of the class that plays an action the solve did not train makes it none, even a hand whose own values are left out (r1 of #445 PR-D)', () => {
  // AA: hand 0 meets too little of the opponent to have values of its own (`possible` false), and shoves; the shove is not
  // trained (`supported` false). Hand 1 folds (0). The class's mix has no value, not hand 1's 0.
  const hands = [{ cls: [0, 0] }, { cls: [] }];
  const average = [0, 1, /* shove */ 1, 0];
  const numbers = { p: 0, n: 2, actions: 2, average, weight: [1e-12, 1], supported: [true, false],
    possible: (i) => i === 1, ev: (a, i) => (a === 1 || i === 0 ? null : 0) };
  const { classes, combos } = classMixValues(numbers, hands, { indexes: new Set([0, 1]) });
  assert.deepEqual(classes, [{ cls: HAND_CLASSES[0], value: null }]);
  assert.deepEqual([combos.get(0), combos.get(1)], [null, 0]);
  // The same hand not shoving: the class is the folding hand's.
  const folds = classMixValues({ ...numbers, average: [1, 1, 0, 0] }, hands);
  assert.deepEqual(folds.classes, [{ cls: HAND_CLASSES[0], value: 0 }]);
  // A trained action the hand plays with a sliver of the opponent's reach is left out with the hand, as before.
  const trained = classMixValues({ ...numbers, supported: [true, true] }, hands);
  assert.deepEqual(trained.classes, [{ cls: HAND_CLASSES[0], value: 0 }]);
});

test('classMixValues: hands of subnormal weight are averaged as any others — a class whose hands are all worth 8.25 is worth 8.25 (r2 of #445 PR-D)', () => {
  // Six AA hands each worth 8.25 BB with weights of Number.MIN_VALUE times 1..6 (a weight is a product of reaches: a lock
  // with the smallest frequency makes one). weight × value rounds to a multiple of MIN_VALUE before it is divided.
  const hands = [{ cls: [0, 0, 0, 0, 0, 0] }, { cls: [] }];
  const weight = [1, 2, 3, 4, 5, 6].map((k) => k * Number.MIN_VALUE);
  const numbers = { p: 0, n: 6, actions: 1, average: [1, 1, 1, 1, 1, 1], weight, possible: () => true, ev: () => 8.25 };
  assert.deepEqual(classMixValues(numbers, hands).classes, [{ cls: HAND_CLASSES[0], value: 8.25 }]);
  // Mixed: one normal weight beside subnormal ones counts as it is, and the subnormal ones as theirs.
  const mixed = classMixValues({ ...numbers, weight: [1e-300, ...weight.slice(1)], ev: (a, i) => (i === 0 ? 2 : 8.25) }, hands);
  assert.deepEqual(mixed.classes, [{ cls: HAND_CLASSES[0], value: 2 }]);
  const halves = classMixValues({ ...numbers, weight: [3 * Number.MIN_VALUE, 3 * Number.MIN_VALUE, 0, 0, 0, 0], ev: (a, i) => (i === 0 ? 1 : 2) }, hands);
  assert.deepEqual(halves.classes, [{ cls: HAND_CLASSES[0], value: 1.5 }]);
});

test('hand categories: a made hand in one category, draws in as many as it has, shares of the node\'s weight', () => {
  const board = ['Ah', '7d', '2c'].map(cardInt);
  const of = (text) => text.split(' ').map(cardInt);
  assert.equal(madeCategory(of('As Ks'), board), 'top-pair');
  assert.equal(madeCategory(of('7s 7h'), board), 'set');
  assert.equal(madeCategory(of('Kd Kc'), board), 'middle-pair');
  assert.equal(madeCategory(of('3s 3h'), ['Ah', '7d', '5c'].map(cardInt)), 'underpair');
  assert.equal(madeCategory(of('Kh Qh'), board), 'high-card');
  assert.deepEqual(drawCategories(of('Kh Qh'), ['Ah', '7h', '2c'].map(cardInt)), ['flush-draw']);
  assert.deepEqual(drawCategories(of('6s 5s'), ['4h', '3d', 'Kc'].map(cardInt)), ['open-ended']);
  assert.deepEqual(drawCategories(of('Ks Qs'), ['Ah', '7d', '2c', '9s', '4h'].map(cardInt)), [], 'no draws on the river');
  assert.equal(madeCategory(of('2s 3s'), ['As', 'Ah', 'Kd', 'Kh', 'Qc'].map(cardInt)), 'plays-board');
  // A range: every made category is one of the list, the made shares are a partition, the draws overlap.
  const hands = [rangeHands({ AKs: 1, 77: 1, KQs: 0.5, '65s': 1, '22': 0.25 }, ['Ah', '7h', '2c'].map(cardInt))];
  const weight = hands[0].weight;
  const total = weight.reduce((sum, w) => sum + w, 0);
  const { made, draws, combos } = rangeCategories({ p: 0, n: weight.length, weight, total }, hands, ['Ah', '7h', '2c'].map(cardInt), { indexes: new Set([0]) });
  for (const row of made) assert.ok(MADE_CATEGORIES.includes(row.id));
  for (const row of draws) assert.ok(DRAW_CATEGORIES.includes(row.id));
  assert.equal(made.reduce((sum, row) => sum + row.combos, 0), weight.length);
  assert.ok(Math.abs(made.reduce((sum, row) => sum + row.share, 0) - 1) <= 1e-5);
  assert.ok(draws.some((row) => row.id === 'flush-draw'));
  assert.deepEqual(Object.keys(combos.get(0)), ['made', 'draws']);
  // Classes are named, in order, and none twice.
  for (const row of [...made, ...draws]) assert.deepEqual(row.classes, [...new Set(row.classes)].sort((x, y) => HAND_CLASSES.indexOf(x) - HAND_CLASSES.indexOf(y)));
});

test('a hand that only ties is ½ exactly', () => {
  const input = spot('2s 3h 4d 8c 9s', { AA: 1 }, { AA: 1 });
  const out = run(equitySteps(input));
  for (let i = 0; i < input.hands[0].c1.length; i += 1) if (!Number.isNaN(out.combos[i])) assert.equal(out.combos[i], 0.5);
  assert.equal(out.classes.get(HAND_CLASSES.indexOf('AA')), 0.5);
});

// ---- hand categories against a rule written out here, combo by combo ----------------------------------------------------
// The categories are the evaluator's (shared/poker-eval.js) under the lab's own names. Here they are worked out again from
// the ranks alone, for every two cards a board leaves, so a name put on the wrong hands (top pair for second pair, a draw
// for another) is seen.
const RANK_CHARS = '23456789TJQKA';
const DECK = [...RANK_CHARS].flatMap((rank) => ['c', 'd', 'h', 's'].map((suit) => `${rank}${suit}`));
const MADE_BY_CATEGORY = ['high-card', null, 'two-pair', null, 'straight', 'flush', 'full-house', 'quads', 'straight-flush'];
function madeByRule(hole, board) {
  const rankOf = (card) => RANK_CHARS.indexOf(card[0]);
  const score = scoreCards(toCardInts([...hole, ...board]));
  const category = categoryOfScore(score);
  if (board.length === 5 && scoreCards(toCardInts(board)) === score) return 'plays-board';
  if (MADE_BY_CATEGORY[category]) return MADE_BY_CATEGORY[category];
  const [a, b] = hole.map(rankOf);
  const ranks = board.map(rankOf);
  const distinct = [...new Set(ranks)].sort((x, y) => y - x);
  if (category === 3) {
    const all = [a, b, ...ranks];
    const tripled = all.find((rank) => all.filter((other) => other === rank).length === 3);
    const fromHole = [a, b].filter((rank) => rank === tripled).length;
    return ['board-trips', 'trips', 'set'][fromHole];
  }
  if (a === b) return a > distinct[0] ? 'overpair' : a < distinct.at(-1) ? 'underpair' : 'middle-pair';
  const paired = [a, b].find((rank) => ranks.includes(rank));
  if (paired === undefined) return 'board-pair';
  return paired === distinct[0] ? 'top-pair' : paired === distinct[1] ? 'second-pair' : 'weak-pair';
}
function drawsByRule(hole, board) {
  if (board.length >= 5) return [];
  const all = [...hole, ...board];
  if (categoryOfScore(scoreCards(toCardInts(all))) >= 5) return [];
  const out = [];
  const suits = (cards) => cards.map((card) => card[1]);
  if (['c', 'd', 'h', 's'].some((suit) => suits(all).filter((each) => each === suit).length === 4 && suits(hole).includes(suit))) out.push('flush-draw');
  // A rank completes a straight when, added to the hand, five in a row are there (the ace low as well), the board alone with it
  // not being one, and the hand not being one already.
  const present = (cards) => { const set = new Set(cards.map((card) => RANK_CHARS.indexOf(card[0]))); if (set.has(12)) set.add(-1); return set; };
  const straight = (set) => { for (let low = -1; low <= 8; low += 1) if ([0, 1, 2, 3, 4].every((k) => set.has(low + k))) return true; return false; };
  const withRank = (cards, rank) => { const set = present(cards); set.add(rank); if (rank === 12) set.add(-1); return set; };
  if (!straight(present(all))) {
    const completing = [];
    for (let rank = 0; rank <= 12; rank += 1) if (straight(withRank(all, rank)) && !straight(withRank(board, rank))) completing.push(rank);
    if (completing.length === 1) out.push('gutshot');
    else if (completing.length >= 2) {
      // Open-ended: four in a row held, both the rank below and the one above completing it.
      const held = present(all);
      const below = (low) => (low === 0 ? 12 : low - 1);
      const open = Array.from({ length: 10 }, (_, k) => k - 1).some((low) => [0, 1, 2, 3].every((k) => held.has(low + k)) && low + 4 <= 12 && low >= 0
        && completing.includes(below(low)) && completing.includes(low + 4));
      out.push(open ? 'open-ended' : 'double-gutshot');
    }
  }
  return out;
}

test('each hand of a board is in the made-hand category, and has the draws, a rule written from its ranks says (every combo, flop to river)', () => {
  const boards = [['Ks', '9d', '4c'], ['7h', '7d', '2c'], ['Jh', '8h', '3h'], ['9c', '8d', '6s'], ['4h', '7h', 'Th'], ['Ks', '9d', '4c', '7h'], ['5c', '4d', '3h', 'Ts'],
    ['Qd', 'Jd', '9s', '2d'], ['Ks', '9d', '4c', '7h', '2s'], ['As', 'Ah', 'Kd', 'Qc', 'Js'], ['8c', '8d', '8h', '3s', '2d'], ['5c', '6d', '7h', '8s', '9c'], ['Ac', 'Kc', 'Qc', 'Jc', '3d']];
  const seen = { made: new Set(), draws: new Set() };
  let combos = 0;
  for (const board of boards) {
    const left = DECK.filter((card) => !board.includes(card));
    const boardInts = toCardInts(board);
    for (let i = 0; i < left.length; i += 1) {
      for (let j = i + 1; j < left.length; j += 1) {
        const hole = [left[i], left[j]];
        const made = madeCategory(toCardInts(hole), boardInts);
        const draws = drawCategories(toCardInts(hole), boardInts);
        assert.equal(made, madeByRule(hole, board), `${hole.join(' ')} on ${board.join(' ')}`);
        assert.deepEqual(draws, drawsByRule(hole, board), `${hole.join(' ')} on ${board.join(' ')}: draws`);
        seen.made.add(made);
        for (const draw of draws) seen.draws.add(draw);
        combos += 1;
      }
    }
  }
  assert.equal(combos, [3, 4, 5].reduce((sum, n) => sum + boards.filter((board) => board.length === n).length * ((52 - n) * (51 - n)) / 2, 0));
  // The boards are chosen so that every category comes up (the test would say nothing of one that never does).
  assert.deepEqual([...seen.made].sort(), [...MADE_CATEGORIES].sort());
  assert.deepEqual([...seen.draws].sort(), [...DRAW_CATEGORIES].sort());
  // The design's example: a high card with a flush draw and a double gutshot.
  assert.deepEqual([madeCategory(toCardInts(['6h', '8d']), toCardInts(['4h', '7h', 'Th'])), drawCategories(toCardInts(['6h', '8d']), toCardInts(['4h', '7h', 'Th']))],
    ['high-card', ['flush-draw', 'double-gutshot']]);
});

test('equity of hands asked about one by one: valued whatever their own reach, counted in the cost, never in their class (r3 of #445 PR-D)', () => {
  // AA against KK on a four-heart river; the AA hands with the ace of hearts have no reach of their own.
  const input = spot('Kh 9h 4h 7h 2s', { AA: 1 }, { KK: 1 }, (hands, reach) => {
    for (let i = 0; i < hands[0].c1.length; i += 1) if (hands[0].c1[i] === cardInt('Ah') || hands[0].c2[i] === cardInt('Ah')) reach[0][i] = 0;
  });
  const hearts = [];
  for (let i = 0; i < input.hands[0].c1.length; i += 1) if (input.reach[0][i] === 0) hearts.push(i);
  assert.equal(hearts.length, 3);
  const bare = run(equitySteps(input));
  assert.ok(hearts.every((i) => Number.isNaN(bare.combos[i])), 'not asked: not valued');
  const asked = run(equitySteps({ ...input, asked: hearts }));
  assert.deepEqual(hearts.map((i) => asked.combos[i]), [1, 1, 1], 'the nut flush beats every set');
  assert.deepEqual([...asked.classes], [...bare.classes], 'the class is the hands that come');
  assert.deepEqual([...asked.classes.values()], [0]);
  // Their work is counted before any is done; a hand asked about that has reach, or that the board blocks, adds none.
  const plain = equityWork(input);
  assert.equal(equityWork({ ...input, asked: hearts }).evaluations, plain.evaluations + plain.runouts * 3);
  const live = input.reach[0].findIndex((x) => x > 0);
  assert.equal(equityWork({ ...input, asked: [live, live, -1, 9999] }).evaluations, plain.evaluations);
  // A hand the board blocks (r4): the range was made on the turn, and the river is the two of spades. Not valued, no work.
  const turn = 'Kh 9h 4h 7h'.split(' ').map(cardInt);
  const ranged = [rangeHands({ AA: 1, 22: 1 }, turn), rangeHands({ KK: 1 }, turn)];
  const river = { hands: ranged, p: 0, reach: [Float64Array.from(ranged[0].weight), Float64Array.from(ranged[1].weight)], board: [...turn, cardInt('2s')] };
  const blocked = [];
  for (let i = 0; i < ranged[0].c1.length; i += 1) if (ranged[0].c1[i] === cardInt('2s') || ranged[0].c2[i] === cardInt('2s')) { blocked.push(i); river.reach[0][i] = 0; }
  assert.equal(blocked.length, 3);
  assert.equal(equityWork({ ...river, asked: blocked }).evaluations, equityWork(river).evaluations);
  const shown = run(equitySteps({ ...river, asked: blocked }));
  assert.ok(blocked.every((i) => Number.isNaN(shown.combos[i])), 'a blocked hand asked about has no equity');
  assert.deepEqual([...shown.classes], [...run(equitySteps(river)).classes]);
});

test('classMixValues: weights are scaled by a power of two, so ordinary ones round as they did and unequal subnormal ones keep their proportions (r3 of #445 PR-D)', () => {
  const hands = [{ cls: [0, 0, 0] }, { cls: [] }];
  // 15/16 exactly: the module rounds it up, as it did before the weights were scaled.
  const tie = classMixValues({ p: 0, n: 3, actions: 1, average: [1, 1, 1], weight: [5, 5, 6], possible: () => true, ev: (a, i) => [0.75, 0.75, 1.25][i] }, hands);
  assert.deepEqual(tie.classes, [{ cls: HAND_CLASSES[0], value: 0.938 }]);
  // Weights of MIN_VALUE × 1, 3, 7 worth 1, 2, 4: (1 + 6 + 28) / 11.
  const tiny = classMixValues({ p: 0, n: 3, actions: 1, average: [1, 1, 1], weight: [1, 3, 7].map((k) => k * Number.MIN_VALUE), possible: () => true, ev: (a, i) => [1, 2, 4][i] }, hands);
  assert.deepEqual(tiny.classes, [{ cls: HAND_CLASSES[0], value: 3.182 }]);
  // A hand asked about without weight has its own value, and none in its class.
  const asked = classMixValues({ p: 0, n: 3, actions: 1, average: [1, 1, 1], weight: [2, 2, 0], possible: () => true, ev: (a, i) => [1, 1, 9][i] }, hands, { indexes: new Set([2]) });
  assert.deepEqual([asked.classes, asked.combos.get(2)], [[{ cls: HAND_CLASSES[0], value: 1 }], 9]);
});
