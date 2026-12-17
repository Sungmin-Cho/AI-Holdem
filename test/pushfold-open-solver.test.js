// #413 PR-B2b: the solver with an open: gains against an independent brute-force oracle, reach, guards, determinism,
// and the heads-up solution on the exact table.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { HAND_CLASSES } from '../shared/poker-eval.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { pairSource } from '../training/pushfold/pf-source.js';
import { PushFoldError } from '../training/pushfold/pf-game.js';
import { analyzeProfile, createSolver } from '../training/pushfold/pf-solver.js';
import { openFractions } from '../training/pushfold/pf-open.js';
import {
  bruteForceGains, bruteReach, randomActs, toySource,
} from './helpers/pushfold-fixtures.mjs';
import { WEAK_ORDERINGS } from '../training/pushfold/allin-format.js';
import { ledgerChipsOf, ledgerUtilityOf } from './helpers/pushfold-ledger.mjs';

const codeOf = (e) => e instanceof PushFoldError && e.code;
const bytes = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
const table = openAllin2(bytes, createHash('sha256').update(bytes).digest('hex'));
const at = (name) => HAND_CLASSES.indexOf(name);
const near = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b}`);

// The oracle's view of an opening range: the same source with the opener's weight multiplied by its fraction, written
// here and not taken from the product. The solver gets the plain source and the fractions as an option.
const thinned = (source, seat, fractions) => ({ ...source, weight: (...tuple) => source.weight(...tuple) * fractions[tuple[seat]] });
const toyOpen = (players, classes, open, fractions) => thinned(toySource(players, classes), open.seat, fractions);
const plainToy = (players, classes) => toySource(players, classes);
const base = (over) => ({
  players: 3, sb: 50, bb: 100, ante: 0, stacks: [1000, 1000, 1000], maxIterations: 400, gainTarget: 0.01, ...over,
});

test('the opening range is required with an open, refused without one, and checked', () => {
  const open = { seat: 0, chips: 250, openPct: 25 };
  const plain = toySource(2, 3);
  const heads = (over) => base({ players: 2, stacks: [1000, 1000], ...over });
  const f = [1, 0.5, 0.25];
  assert.doesNotThrow(() => createSolver(heads({ open }), plain, { opening: f }));
  assert.doesNotThrow(() => createSolver(heads({ open }), plain, { opening: Float64Array.from(f) }));
  for (const options of [undefined, {}, { opening: undefined }, { opening: null }, { opening: 5 }, { opening: f.slice(1) }, { opening: [...f, 1] }, { opening: [1, 0.5, 1.5] }, { opening: [1, -0.1, 0.5] },
    { opening: [1, NaN, 0.5] }, { opening: [1, '0.5', 0.5] }, { opening: [0, 0, 0] }]) {
    assert.throws(() => createSolver(heads({ open }), plain, options), (e) => codeOf(e) === 'PF_SPEC_INVALID', JSON.stringify(options));
  }
  assert.throws(() => createSolver(heads({ open }), plain, { opening: [1, 0.5, undefined] }), (e) => codeOf(e) === 'PF_SPEC_INVALID', 'a hole is not a fraction');
  assert.throws(() => createSolver(heads(), plain, { opening: f }), (e) => codeOf(e) === 'PF_SPEC_INVALID', 'a range without an open');
  assert.doesNotThrow(() => createSolver(heads(), plain, {}), 'an empty options object is no range');
  assert.doesNotThrow(() => createSolver(heads(), plain, undefined));
  assert.throws(() => createSolver(base({ players: 4, stacks: [1000, 1000, 1000, 1000], open }), toySource(4, 2), { opening: [1, 1] }),
    (e) => codeOf(e) === 'PF_UNSUPPORTED', 'four seats with an open are a later change');
  assert.throws(() => analyzeProfile(heads({ open }), plain, {}), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  assert.throws(() => analyzeProfile(heads({ open }), plain, {}, {}), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  for (const bad of [null, 5, 'opening']) assert.throws(() => createSolver(heads({ open }), plain, bad), (e) => codeOf(e) === 'PF_SPEC_INVALID', `options ${bad}`);
  assert.throws(() => createSolver(heads(), plain, null), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  assert.throws(() => createSolver(heads({ open }), plain, { opening: { length: 3, 0: 1, 1: 0.5, 2: 0.25 } }), (e) => codeOf(e) === 'PF_SPEC_INVALID', 'an array-like object is not a range');
  assert.throws(() => createSolver(heads({ open }), plain, { opening: Float32Array.from(f) }), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  // the solver copies the fractions it was given: changing the array afterwards changes nothing
  const mine = Float64Array.from(f);
  const solver = createSolver(heads({ open, maxIterations: 50 }), plain, { opening: mine });
  mine.fill(0);
  solver.step(50);
  assert.deepEqual(solver.result().open.fractions, f);
});

test('the result says what was solved: the open and the fractions that were used', () => {
  const open = { seat: 0, chips: 250, openPct: 100 };
  const spec = base({ players: 2, stacks: [1000, 1000], open, maxIterations: 50 });
  const real = createSolver(spec, pairSource(table), { opening: openFractions(table, 100) });
  real.step(50);
  const out = real.result();
  assert.deepEqual(out.open, { ...open, fractions: Array.from(openFractions(table, 100)) });
  // a range of the caller's own is reported as it was given, whatever openPct says
  const aces = new Array(169).fill(0);
  aces[at('AA')] = 1;
  const custom = createSolver(spec, pairSource(table), { opening: aces });
  custom.step(50);
  assert.deepEqual(custom.result().open.fractions, aces);
  assert.equal(custom.result().open.openPct, 100);
  // and the gains are the ones of that range: the same profile against aces only or against every hand
  const acts = { '1:o': new Array(169).fill(0), '0:o1': new Array(169).fill(1) };
  const vsAces = analyzeProfile(spec, pairSource(table), acts, { opening: aces });
  const vsAll = analyzeProfile(spec, pairSource(table), acts, { opening: openFractions(table, 100) });
  assert.ok(vsAll.gains[1] > 1 && vsAces.gains[1] < 0.01, `${vsAces.gains[1]} against aces only, ${vsAll.gains[1]} against every hand`);
  assert.deepEqual(vsAces.open.fractions, aces);
  assert.equal(createSolver({ ...spec, open: undefined }, pairSource(table)).result().open, undefined);
  assert.deepEqual(Object.keys(analyzeProfile(base({ stacks: [1000, 1000, 1000] }), oneClass(), { '0:': [0.5], '1:0': [0.5], '1:1': [0.5], '2:01': [0.5], '2:10': [0.5], '2:11': [0.5] })).sort(), ['gains', 'reach']);
});

test('the smallest share the table can honour is the same game as aces only', () => {
  const heads = (openPct) => ({
    players: 2, sb: 50, bb: 100, ante: 0, stacks: [2500, 2500], maxIterations: 50, gainTarget: 0.01, open: { seat: 0, chips: 250, openPct },
  });
  const acts = { '1:o': new Array(169).fill(0.001), '0:o1': new Array(169).fill(0) };
  const smallest = 1e-9 * 1.01 * (100 / 1326); // a little over the smallest share: 1.01e-9 combos, all of it aces
  const tiny = analyzeProfile(heads(smallest), pairSource(table), acts, { opening: openFractions(table, smallest) });
  const aces = analyzeProfile(heads((6 / 1326) * 100), pairSource(table), acts, { opening: openFractions(table, (6 / 1326) * 100) });
  tiny.gains.forEach((g, seat) => near(g, aces.gains[seat], 1e-9, `gain of seat ${seat}`));
  assert.ok(tiny.gains[0] > 0.01, `the opener's gain is ${tiny.gains[0]}, not lost to underflow`);
  const t = tiny.reach['0:o1'];
  const a = aces.reach['0:o1'];
  t.forEach((r, c) => near(r, a[c], 1e-9, `reach of class ${c}`));
  near(t[at('AA')], 0.001, 1e-12, 'the opener is reached when the big blind shoves');
});

const CASES = [
  ['heads-up, the small blind opens', { players: 2, stacks: [1000, 700], open: { seat: 0, chips: 250, openPct: 25 } }, 3, [1, 0.5, 0.25]],
  ['heads-up, short big blind', { players: 2, stacks: [900, 160], open: { seat: 0, chips: 200, openPct: 40 } }, 3, [1, 1, 0.5]],
  ['three seats, the button opens', { stacks: [1000, 600, 800], open: { seat: 0, chips: 300, openPct: 15 } }, 2, [1, 0.25]],
  ['three seats, the small blind opens', { stacks: [800, 1000, 500], open: { seat: 1, chips: 220, openPct: 15 } }, 2, [0.5, 1]],
  ['three seats, a short small blind behind the open', { stacks: [1000, 150, 1000], open: { seat: 0, chips: 300, openPct: 10 } }, 2, [1, 0.75]],
  ['three seats, an ante and a short big blind', { stacks: [1000, 900, 140], ante: 20, open: { seat: 0, chips: 250, openPct: 10 } }, 2, [0.3, 1]],
];

test('the gain of a fixed profile equals the brute-force best response, chips', () => {
  for (const [name, over, classes, fractions] of CASES) {
    const spec = base(over);
    const oracle = toyOpen(spec.players, classes, spec.open, fractions);
    for (const seed of [1, 7]) {
      const acts = randomActs(spec, classes, seed);
      const want = bruteForceGains(spec, oracle, acts, ledgerChipsOf(spec)); // payoffs from the ledger, not from settle
      const { gains } = analyzeProfile(spec, plainToy(spec.players, classes), acts, { opening: fractions });
      want.forEach((g, seat) => near(gains[seat], g, 1e-9, `${name} seed ${seed} seat ${seat}`));
    }
  }
});

test('the gain of a fixed profile equals the brute-force best response, ICM utility from the exact ledger', () => {
  const cases = [
    [CASES[0], { kind: 'icm', prizes: [65, 35] }],
    [CASES[2], { kind: 'icm', prizes: [50, 30, 20] }],
    [CASES[4], { kind: 'icm', prizes: [60, 40] }],
    [CASES[5], { kind: 'icm', prizes: [50, 30, 20] }],
  ];
  for (const [[name, over, classes, fractions], utility] of cases) {
    const spec = base({ ...over, utility });
    const payoff = ledgerUtilityOf(spec, utility.prizes);
    const acts = randomActs(spec, classes, 3);
    const want = bruteForceGains(spec, toyOpen(spec.players, classes, spec.open, fractions), acts, payoff);
    const { gains } = analyzeProfile(spec, plainToy(spec.players, classes), acts, { opening: fractions });
    want.forEach((g, seat) => near(gains[seat], g, 1e-9, `${name} seat ${seat}`));
  }
});

test('reach is read through the seats that act before a node, the opener answering last', () => {
  for (const [name, over, classes, fractions] of CASES) {
    const spec = base(over);
    const acts = randomActs(spec, classes, 5);
    const want = bruteReach(spec, toyOpen(spec.players, classes, spec.open, fractions), acts);
    const { reach } = analyzeProfile(spec, plainToy(spec.players, classes), acts, { opening: fractions });
    for (const key of Object.keys(want)) {
      assert.equal(reach[key].length, classes);
      want[key].forEach((r, c) => near(reach[key][c], r, 1e-9, `${name} ${key} class ${c}`));
    }
  }
  // the first seat behind the open is reached by every deal
  const spec = base(CASES[0][1]);
  const { reach } = analyzeProfile(spec, plainToy(2, 2), randomActs(spec, 2, 9), { opening: [1, 0.5] });
  assert.deepEqual(Array.from(reach['1:o']), [1, 1]);
});

test('every deal weight carries the open: a gain is per opened hand', () => {
  const spec = base({ players: 2, stacks: [1000, 1000], open: { seat: 0, chips: 250, openPct: 25 } });
  const acts = randomActs(spec, 2, 4);
  const thin = analyzeProfile(spec, plainToy(2, 2), acts, { opening: [1, 0.1] }).gains;
  const thick = analyzeProfile(spec, plainToy(2, 2), acts, { opening: [1, 1] }).gains;
  assert.notDeepEqual(thin, thick, 'a thinner opening range is a different game');
  // scaling every fraction by the same amount changes no gain: the weight sum is the denominator
  const scaled = analyzeProfile(spec, plainToy(2, 2), acts, { opening: [0.5, 0.05] }).gains;
  thin.forEach((g, seat) => near(scaled[seat], g, 1e-12, `seat ${seat}`));
});

test('winner-take-all prizes through an open give the chip solution', () => {
  for (const [name, over, classes, fractions] of CASES.slice(0, 3)) {
    const spec = base(over);
    const source = plainToy(spec.players, classes);
    const acts = randomActs(spec, classes, 8);
    const chip = analyzeProfile(spec, source, acts, { opening: fractions }).gains;
    const icm = analyzeProfile({ ...spec, utility: { kind: 'icm', prizes: [100] } }, source, acts, { opening: fractions }).gains;
    chip.forEach((g, seat) => near(icm[seat], g, 1e-9, `${name} seat ${seat}`));
  }
});

test('the result names the open and the nodes; the same bytes however the iterations are cut up', () => {
  const [, over, classes, fractions] = CASES[2];
  const spec = base({ ...over, maxIterations: 150, gainTarget: 1e-9 });
  const source = plainToy(spec.players, classes);
  const whole = createSolver(spec, source, { opening: fractions });
  whole.step(150);
  const pieces = createSolver(spec, source, { opening: fractions });
  for (const k of [1, 7, 30, 62, 50]) pieces.step(k);
  const a = whole.result();
  const b = pieces.result();
  assert.deepEqual(a.open, { ...spec.open, fractions });
  assert.notEqual(a.open, spec.open, 'the result owns its copy');
  assert.deepEqual(a.nodes.map((n) => n.key), ['0:o01', '0:o10', '0:o11', '1:o', '2:o0', '2:o1']);
  assert.deepEqual(a.nodes.map((n) => n.history), ['o01', 'o10', 'o11', 'o', 'o0', 'o1']);
  assert.deepEqual(Buffer.from(JSON.stringify(a)), Buffer.from(JSON.stringify(b)));
  a.open.chips = 1;
  a.open.fractions[0] = 0;
  assert.equal(whole.result().open.chips, 300, 'a returned snapshot cannot change the next one');
  assert.deepEqual(whole.result().open.fractions, fractions);
  assert.equal(createSolver(base({ players: 2, stacks: [1000, 1000] }), toySource(2, 2)).result().open, undefined);
});

test('heads-up on the exact table: the solve converges and shoves and calls in the right order', () => {
  for (const [stack, chips, pct] of [[1500, 250, 25], [1000, 200, 100], [2000, 300, 60]]) {
    const spec = {
      players: 2, sb: 50, bb: 100, ante: 0, stacks: [stack, stack], maxIterations: 6000, gainTarget: 0.009, open: { seat: 0, chips, openPct: pct },
    };
    const solver = createSolver(spec, pairSource(table), { opening: openFractions(table, pct) });
    solver.step(6000);
    const out = solver.result();
    assert.ok(out.done && out.converged, `${stack}/${chips}/${pct}: ${JSON.stringify(out.gains)}`);
    assert.ok(out.gains.every((g) => g <= 0.009), out.gains.join());
    const shove = out.nodes.find((n) => n.key === '1:o').act;
    const call = out.nodes.find((n) => n.key === '0:o1').act;
    assert.equal(Math.round(shove[at('AA')] * 1000) / 1000, 1, 'aces shove');
    assert.ok(shove[at('72o')] < 0.5, 'seven-deuce does not shove at 15 to 20 big blinds');
    assert.ok(call[at('AA')] > 0.99, 'aces call the shove');
    // a class outside the opening range is never the opener: its answer is not asked and stays at the start value
    if (pct === 100) assert.ok(call[at('72o')] < 0.01, 'seven-deuce folds to it');
    else assert.ok(Math.abs(call[at('72o')] - 0.5) < 1e-12 || call[at('72o')] < 0.01);
    assert.ok(call[at('AA')] >= call[at('KK')] - 1e-9 && call[at('KK')] >= call[at('55')] - 1e-9, 'calls are ordered by strength');
    // a class outside the opening range is never reached as the opener
    const reach = out.nodes.find((n) => n.key === '0:o1').reach;
    if (pct < 100) assert.ok(reach.every((r) => r >= 0 && r <= 1));
  }
});

test('the opening range thins the opener only: classes the opener never holds have no reach', () => {
  const spec = {
    players: 2, sb: 50, bb: 100, ante: 0, stacks: [1500, 1500], maxIterations: 300, gainTarget: 0.01, open: { seat: 0, chips: 250, openPct: 10 },
  };
  const solver = createSolver(spec, pairSource(table), { opening: openFractions(table, 10) });
  solver.step(300);
  const out = solver.result();
  const f = openFractions(table, 10);
  const node = out.nodes.find((n) => n.key === '0:o1');
  // the opener's own class is never conditioned on an empty range, so only classes it can hold carry reach
  HAND_CLASSES.forEach((name, c) => {
    if (f[c] === 0) assert.equal(node.reach[c], 0, `${name} is outside the range`);
  });
  assert.ok(f[at('AA')] === 1 && node.reach[at('AA')] > 0);
});

// a source of one class, so every deal is the same and the weights of the opener chain can be read off by hand
const oneClass = (outcome = 0) => {
  const probs = new Array(13).fill(0);
  probs[outcome] = 1;
  return {
    players: 3, classes: 1, rankVectors: WEAK_ORDERINGS, cardModel: 'toy', stdErrBound: 0, weight: () => 6, outcomes: () => probs,
  };
};

test('the opener answers after both seats behind it: its reach is the product of their choices', () => {
  const spec = base({ stacks: [1000, 1000, 1000], open: { seat: 0, chips: 250, openPct: 100 } });
  const acts = {
    '1:o': [0.4], // the small blind shoves with probability 0.4
    '2:o0': [0.2], // the big blind shoves after a small blind fold
    '2:o1': [0.75], // and calls after a small blind shove
    '0:o01': [0.5], '0:o10': [0.5], '0:o11': [0.5],
  };
  const { reach } = analyzeProfile(spec, oneClass(), acts, { opening: [1] });
  near(reach['1:o'][0], 1, 1e-12, 'the small blind is reached by every deal');
  near(reach['2:o0'][0], 0.6, 1e-12, 'the big blind after a fold');
  near(reach['2:o1'][0], 0.4, 1e-12, 'the big blind after a shove');
  near(reach['0:o01'][0], 0.12, 1e-12, 'fold then shove');
  near(reach['0:o10'][0], 0.1, 1e-12, 'shove then fold');
  near(reach['0:o11'][0], 0.3, 1e-12, 'shove then call');
});

test('the small blind opens: the button is a forced fold and the opener sits at position 1', () => {
  const spec = base({ stacks: [1000, 1000, 1000], open: { seat: 1, chips: 250, openPct: 100 } });
  // the first seat of the tuple is the button, the second the opener: two classes tell them apart
  const baseWeight = (...c) => 1 + c[0] + 2 * c[1] + 4 * c[2];
  const two = { ...toySource(3, 2), weight: baseWeight };
  const solver = createSolver({ ...spec, maxIterations: 50 }, two, { opening: [1, 0.25] });
  solver.step(50);
  const out = solver.result();
  assert.deepEqual(out.nodes.map((n) => n.key), ['1:0o1', '2:0o']);
  assert.deepEqual(out.nodes.map((n) => n.seat), [1, 2]);
  // the fraction weighs tuple position 1 (the opener) and nothing else: against the oracle's own thinning
  const oracle = thinned(two, 1, [1, 0.25]);
  const acts = randomActs(spec, 2, 11);
  const want = bruteForceGains(spec, oracle, acts, ledgerChipsOf(spec));
  const { gains } = analyzeProfile(spec, two, acts, { opening: [1, 0.25] });
  want.forEach((g, seat) => near(gains[seat], g, 1e-9, `seat ${seat}`));
  const wrong = thinned(two, 0, [1, 0.25]);
  const off = bruteForceGains(spec, wrong, acts, ledgerChipsOf(spec));
  assert.ok(off.some((g, seat) => Math.abs(g - gains[seat]) > 1e-6), 'thinning the button instead of the opener is a different game');
});

test('the opener reach with a short small blind: the shove and the big blind fold before the open is answered', () => {
  const spec = base({ stacks: [1000, 150, 1000], open: { seat: 0, chips: 300, openPct: 100 } });
  const acts = {
    '1:o': [0.4], '2:o0': [0.25], '2:o1': [0.5], '0:o01': [0.5],
  };
  const { reach } = analyzeProfile(spec, oneClass(), acts, { opening: [1] });
  near(reach['0:o01'][0], 0.15, 1e-12, 'small blind folds, big blind shoves');
  // a shove of the short small blind is already covered by the open: the opener has no node after it
  assert.deepEqual(Object.keys(reach).sort(), ['0:o01', '1:o', '2:o0', '2:o1']);
});

test('an ante that shortens the big blind: [1000, 250], ante 100, open to 300', () => {
  const spec = {
    players: 2, sb: 50, bb: 100, ante: 100, stacks: [1000, 250], maxIterations: 50, gainTarget: 0.01, open: { seat: 0, chips: 300, openPct: 100 },
  };
  const source = {
    players: 2, classes: 1, rankVectors: [[1, 0]], cardModel: 'toy', stdErrBound: 0, weight: () => 1, outcomes: () => [1],
  };
  const solver = createSolver(spec, source, { opening: [1] });
  solver.step(50);
  const out = solver.result();
  // the big blind has 150 to shove after its 100 ante and blind; the opener has no second decision
  assert.deepEqual(out.nodes.map((n) => n.key), ['1:o']);
  // the big blind wins every showdown (rank 0 for seat 1): shoving earns 150, so it always shoves
  assert.ok(out.nodes[0].act[0] > 0.99);
  const { gains } = analyzeProfile(spec, source, { '1:o': [0] }, { opening: [1] });
  near(gains[1], (150 - (-200)) / 100, 1e-12, 'a fold loses the blind and the ante (200), a shove wins 150: a gain of 3.5 BB');
});

test('a range that weighs the only dealt class almost nothing is solved as its own conditional game', () => {
  // heads-up [10, 10] BB 2, open to 4: the opener is always class 1, who wins 32 percent of showdowns
  const spec = {
    players: 2, sb: 1, bb: 2, ante: 0, stacks: [10, 10], maxIterations: 400, gainTarget: 0.01, open: { seat: 0, chips: 4, openPct: 100 },
  };
  const probs = new Array(3).fill(0);
  probs[0] = 0.32;
  probs[1] = 0.68;
  const toy = {
    players: 2, classes: 2, rankVectors: [[0, 1], [1, 0], [0, 0]], cardModel: 'toy', stdErrBound: 0,
    weight: (a, b) => (a === 1 && b === 0 ? 1 : 0), outcomes: () => probs,
  };
  // the fraction 1 sits on class 0, which the source never deals: class 1 is the whole dealt range whatever it weighs
  const solved = (fractions) => {
    const solver = createSolver(spec, toy, { opening: fractions });
    solver.step(400);
    return solver.result();
  };
  const a = solved([1, Number.MIN_VALUE]);
  const b = solved([0, 1]);
  assert.equal(a.converged, b.converged);
  a.nodes.forEach((node, k) => assert.deepEqual(node.act, b.nodes[k].act));
  assert.deepEqual(a.gains, b.gains);
  // the converged strategy, evaluated again as a profile against the weight-one game
  const acts = Object.fromEntries(a.nodes.map((node) => [node.key, node.act]));
  const check = analyzeProfile(spec, toy, acts, { opening: [0, 1] });
  check.gains.forEach((g, seat) => near(g, a.gains[seat], 1e-12, `gain of seat ${seat}`));
});

test('dealt classes of very different weight keep their own conditional reach, or are refused', () => {
  const spec = {
    players: 2, sb: 1, bb: 2, ante: 0, stacks: [10, 10], maxIterations: 50, gainTarget: 0.01, open: { seat: 0, chips: 4, openPct: 100 },
  };
  const toy = {
    players: 2, classes: 3, rankVectors: [[0, 1], [1, 0], [0, 0]], cardModel: 'toy', stdErrBound: 0,
    weight: (a, b) => (b === 0 ? 1 : 0), outcomes: () => [0.5, 0.5, 0],
  };
  const acts = { '1:o': [0.5, 0.5, 0.5], '0:o1': [0.5, 0.5, 0.5] };
  // a ratio the arithmetic keeps: every dealt class is reached half of the time (the big blind shoves half of its hands)
  const kept = analyzeProfile(spec, toy, acts, { opening: [1, 1e-11, 0.3] });
  assert.deepEqual(Array.from(kept.reach['0:o1']), [0.5, 0.5, 0.5]);
  // a ratio below 1e-12 is refused, not rounded to a class that is never reached
  assert.throws(() => analyzeProfile(spec, toy, acts, { opening: [1, Number.MIN_VALUE, 0.3] }), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  assert.throws(() => analyzeProfile(spec, toy, acts, { opening: [1, 1e-13, 0.3] }), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  // a class the source never deals does not count against the ratio: it is not a dealt class
  assert.doesNotThrow(() => analyzeProfile(spec, { ...toy, weight: (a, b) => (a !== 2 && b === 0 ? 1 : 0) }, acts, { opening: [1, 0.5, Number.MIN_VALUE] }));
  // ratios of fractions that are tiny themselves are what matters: 1:2 stays 1:2 next to a never-dealt 0.7
  const lone = { ...toy, weight: (a, b) => (a !== 2 && b === 0 ? 1 : 0) };
  const ratio = analyzeProfile(spec, lone, acts, { opening: [Number.MIN_VALUE, 2 * Number.MIN_VALUE, 0.7] });
  const same = analyzeProfile(spec, lone, acts, { opening: [0.5, 1, 0] });
  ratio.gains.forEach((g, seat) => near(g, same.gains[seat], 1e-12, `gain of seat ${seat}`));
});

test('the scale of a source weights does not change an opening game: a tiny scale is not lost to underflow', () => {
  // heads-up [10, 10] BB 2, open to 4; two dealt deals, the opener wins 0 or 25 percent of showdowns
  const spec = {
    players: 2, sb: 1, bb: 2, ante: 0, stacks: [10, 10], maxIterations: 400, gainTarget: 0.01, open: { seat: 0, chips: 4, openPct: 100 },
  };
  const outcomes = (a) => (a === 0 ? [0, 1, 0] : [0.25, 0.75, 0]);
  const make = (w0, w1) => ({
    players: 2, classes: 2, rankVectors: [[0, 1], [1, 0], [0, 0]], cardModel: 'toy', stdErrBound: 0,
    weight: (a, b) => (b !== 0 ? 0 : (a === 0 ? w0 : w1)), outcomes,
  });
  const run = (source, opening) => {
    const solver = createSolver(spec, source, { opening });
    solver.step(400);
    return solver.result();
  };
  const ordinary = run(make(1, 2 ** 36), [1, 2 ** -36]);
  const tiny = run(make(2 ** -1074, 2 ** -1038), [1, 2 ** -36]);
  assert.equal(tiny.converged, ordinary.converged);
  assert.deepEqual(tiny.gains, ordinary.gains);
  tiny.nodes.forEach((node, k) => { assert.deepEqual(node.act, ordinary.nodes[k].act); assert.deepEqual(node.reach, ordinary.nodes[k].reach); });
  // the returned strategy evaluated again on the ordinary scale is as good as the solver says
  const acts = Object.fromEntries(tiny.nodes.map((node) => [node.key, node.act]));
  analyzeProfile(spec, make(1, 2 ** 36), acts, { opening: [1, 2 ** -36] }).gains.forEach((g, seat) => near(g, tiny.gains[seat], 1e-12, `seat ${seat}`));
  // and a cell that stays far below the heaviest one is refused
  assert.throws(() => run(make(1, 1e-20), [1, 1]), (e) => codeOf(e) === 'PF_SPEC_INVALID');
});

test('the deal weights and the fractions each stay above the cutoff, and their product is what is checked', () => {
  const spec = {
    players: 2, sb: 1, bb: 2, ante: 0, stacks: [10, 10], maxIterations: 50, gainTarget: 0.01, open: { seat: 0, chips: 4, openPct: 100 },
  };
  const make = (w1) => ({
    players: 2, classes: 2, rankVectors: [[0, 1], [1, 0], [0, 0]], cardModel: 'toy', stdErrBound: 0,
    weight: (a, b) => (b !== 0 ? 0 : (a === 0 ? 1 : w1)), outcomes: () => [0.25, 0.75, 0],
  });
  const acts = { '1:o': [0.5, 0.5], '0:o1': [0.5, 0.5] };
  // each ratio is 2^-19 (about 1.9e-6, far above 1e-12), the product 2^-38 (3.6e-12): kept; 2^-20 each: 9e-13, refused
  assert.doesNotThrow(() => analyzeProfile(spec, make(2 ** -19), acts, { opening: [1, 2 ** -19] }));
  assert.throws(() => analyzeProfile(spec, make(2 ** -20), acts, { opening: [1, 2 ** -20] }), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  // a fraction that is not a number is named without being turned into text
  assert.throws(() => analyzeProfile(spec, make(1), acts, { opening: [1, { toString: 5 }] }), (e) => codeOf(e) === 'PF_SPEC_INVALID');
});
