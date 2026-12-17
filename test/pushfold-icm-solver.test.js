// #413 PR-B2a: the push/fold solver with short stacks, forced all-ins and an ICM utility, on synthetic sources.
import test from 'node:test';
import assert from 'node:assert/strict';
import { WEAK_ORDERINGS } from '../training/pushfold/allin-format.js';
import { PushFoldError, buildGame, settle } from '../training/pushfold/pf-game.js';
import { analyzeProfile, createSolver } from '../training/pushfold/pf-solver.js';
import { payoffOf } from '../training/pushfold/pf-utility.js';
import {
  PAIR_RANKS, toySource, prng,
} from './helpers/pushfold-fixtures.mjs';
import {
  SCALE, exactUtility, ledgerLeaves, ledgerNetsScaled, leafBits, leafNodeKey,
} from './helpers/pushfold-ledger.mjs';

const codeOf = (e) => e instanceof PushFoldError && e.code;
const close = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b}`);

/** One class, one outcome distribution: `onehot` indexes the source's rank vectors. */
function fixedSource(players, rankIndex) {
  const rankVectors = players === 2 ? PAIR_RANKS : WEAK_ORDERINGS;
  const out = new Array(rankVectors.length).fill(0);
  out[rankIndex] = 1;
  return {
    players, classes: 1, rankVectors, cardModel: 'toy', stdErrBound: 0, weight: () => 1, outcomes: () => out,
  };
}
const rankIndexOf = (vector) => WEAK_ORDERINGS.findIndex((r) => r.every((x, i) => x === vector[i]));

// ---- an independent best-response oracle for any utility, over ledger leaves ----

function utilityTable(spec, source, utility) {
  const { leaves, setup } = ledgerLeaves(spec);
  const start = spec.stacks;
  return {
    leaves,
    table: leaves.map((leaf) => source.rankVectors.map((ranks) => {
      const nets = ledgerNetsScaled(setup, leaf, ranks);
      if (utility.kind === 'chip') return nets.map((v) => v / SCALE);
      return exactUtility(start, nets.map((v, s) => start[s] * SCALE + v), utility.prizes);
    })),
  };
}

function expectedUtility(spec, source, tab, acts, seat, override = {}) {
  const n = spec.players;
  const K = source.classes;
  let total = 0;
  let weights = 0;
  const cell = new Array(n).fill(0);
  const visit = (depth) => {
    if (depth < n) { for (let c = 0; c < K; c += 1) { cell[depth] = c; visit(depth + 1); } return; }
    const w = source.weight(...cell);
    if (w === 0) return;
    weights += w;
    const dist = source.outcomes(...cell);
    tab.leaves.forEach((leaf, li) => {
      let p = 1;
      for (const a of leaf.actions) {
        const key = leafNodeKey(leaf, a.seat);
        const row = override[key] ?? acts[key];
        const q = row[cell[a.seat]];
        p *= a.act === 'in' ? q : 1 - q;
      }
      if (p === 0) return;
      let value = 0;
      dist.forEach((prob, o) => { if (prob > 0) value += prob * tab.table[li][o][seat]; });
      total += w * p * value;
    });
  };
  visit(0);
  return { total, weights };
}

function bruteGains(spec, source, acts, utility) {
  const tab = utilityTable(spec, source, utility);
  const K = source.classes;
  const keys = new Set();
  tab.leaves.forEach((leaf) => leaf.actions.forEach((a) => keys.add(`${a.seat}|${leafNodeKey(leaf, a.seat)}`)));
  const gains = [];
  for (let seat = 0; seat < spec.players; seat += 1) {
    const mine = [...keys].filter((k) => Number(k.split('|')[0]) === seat).map((k) => k.split('|')[1]);
    const base = expectedUtility(spec, source, tab, acts, seat);
    let best = -Infinity;
    for (let mask = 0; mask < 2 ** (mine.length * K); mask += 1) {
      const override = {};
      mine.forEach((key, k) => { override[key] = Array.from({ length: K }, (_, c) => (mask >> (k * K + c)) & 1); });
      best = Math.max(best, expectedUtility(spec, source, tab, acts, seat, override).total);
    }
    gains.push(base.weights > 0 ? (best - base.total) / base.weights / spec.bb : 0);
  }
  return gains;
}

const specOf = (over) => ({
  players: 2, sb: 50, bb: 100, ante: 0, stacks: [1000, 75], ...over,
});

test('a forced big blind is a showdown: shoving loses 75, folding 50 (chips) and 0.3 of that under prizes 65/35', () => {
  const spec = specOf();
  const bbWins = fixedSource(2, 2);
  const shove = { '0:': [1] };
  close(analyzeProfile(spec, bbWins, shove).gains[0], 0.25, 1e-12, 'chip gain of folding');
  close(analyzeProfile(spec, bbWins, { '0:': [0.5] }).gains[0], 0.125, 1e-12, 'half the probability, half the gain');
  const icm = { ...spec, utility: { kind: 'icm', prizes: [65, 35] } };
  close(analyzeProfile(icm, bbWins, shove).gains[0], 0.075, 1e-12, 'heads-up ICM scales the chip difference by (65-35)/(65+35)');
  close(analyzeProfile(icm, bbWins, { '0:': [0.5] }).gains[0], 0.0375, 1e-12, 'half');
  // the same holds when the source decides differently
  const sbWins = fixedSource(2, 0);
  close(analyzeProfile(spec, sbWins, { '0:': [0] }).gains[0], 1.25, 1e-12, 'always folding loses 50 where shoving wins 75');
  close(analyzeProfile(spec, fixedSource(2, 1), { '0:': [1] }).gains[0], 0, 1e-12, 'a tie: shoving (0) already beats folding (-50)');
});

test('the solver walks away from a lost showdown and converges on a source where the forced big blind wins', () => {
  const solver = createSolver(specOf(), fixedSource(2, 2));
  solver.step(200);
  const out = solver.result();
  assert.equal(out.done, true);
  assert.equal(out.converged, true);
  assert.ok(out.nodes[0].act[0] < 0.01, `the small blind folds: ${out.nodes[0].act[0]}`);
});

test('a game with no decision at all settles by rank and finishes at once', () => {
  const spec = specOf({ stacks: [1000, 20] });
  const solver = createSolver(spec, toySource(2, 3));
  const out = solver.result();
  assert.deepEqual(out.nodes, []);
  assert.deepEqual(out.gains, [0, 0]);
  assert.deepEqual([out.done, out.converged, out.iterations], [true, true, 0]);
  solver.step(1);
  assert.deepEqual(solver.progress(), { iterations: 0, done: true, converged: true });
});

test('the folded seat keeps an outcome-dependent ICM share: the B1 constant-fold shortcut would mis-state the gain', () => {
  const spec = {
    players: 3, sb: 50, bb: 100, ante: 0, stacks: [800, 1000, 1200], utility: { kind: 'icm', prizes: [50, 30, 20] },
  };
  const source = fixedSource(3, rankIndexOf([2, 0, 1]));
  // the button always shoves, the small blind always folds, the big blind always calls
  const acts = Object.fromEntries(buildGame(spec).nodes.map((node) => [node.key, [[1, 0, 1][node.seat]]]));
  const got = analyzeProfile(spec, source, acts).gains;
  const want = bruteGains(spec, source, acts, spec.utility);
  got.forEach((g, i) => close(g, want[i], 1e-9, `seat ${i} against the independent oracle`));
  close(got[1], 3.3, 1e-6, 'the small blind folds a winning hand: 3.3 BB');
});

test('payoffOf is the chip settlement for chips and the exact ICM utility for an ICM spec, on random end states', () => {
  const rand = prng(99);
  const pools = [[800, 1000, 1200], [75, 1000, 400], [20, 500, 25], [1000, 50, 1000], [300, 300, 300]];
  for (let round = 0; round < 60; round += 1) {
    const stacks = pools[round % pools.length];
    const spec = {
      players: 3, sb: 50, bb: 100, ante: round % 2 === 0 ? 0 : 10, stacks,
    };
    const game = buildGame(spec);
    const { leaves, setup } = ledgerLeaves(spec);
    for (const leaf of leaves) {
      const bits = leafBits(leaf);
      const ranks = Array.from({ length: 3 }, () => Math.floor(rand() * 3));
      assert.deepEqual(Array.from(payoffOf(game, { kind: 'chip' }, bits, ranks)), Array.from(settle(game, bits, ranks)));
      const prizes = [50, 30, 20];
      const nets = ledgerNetsScaled(setup, leaf, ranks);
      const want = exactUtility(stacks, nets.map((v, s) => stacks[s] * SCALE + v), prizes);
      const got = payoffOf(game, { kind: 'icm', prizes }, bits, ranks);
      got.forEach((u, s) => close(u, want[s], 1e-11 * 3000, `seat ${s} bits ${bits} ${stacks}`));
    }
  }
});

test('winner-take-all prizes take the chip path: the same bytes as a chip solve', () => {
  const spec = { players: 2, sb: 50, bb: 100, ante: 0, stacks: [800, 150] };
  const source = toySource(2, 3);
  const a = createSolver(spec, source);
  const b = createSolver({ ...spec, utility: { kind: 'icm', prizes: [100, 0] } }, source);
  a.step(60); b.step(60);
  const ra = a.result();
  const rb = b.result();
  assert.deepEqual(rb.utility, { kind: 'icm', prizes: [100, 0] });
  delete rb.utility;
  assert.deepEqual(rb, ra);
  assert.equal('utility' in ra, false, 'a chip spec adds no new field to the result');
});

test('an ICM solve reaches an independent best-response gain below its target (two and three seats, short stacks)', () => {
  const cases = [
    { spec: { players: 2, sb: 50, bb: 100, ante: 0, stacks: [260, 140], utility: { kind: 'icm', prizes: [65, 35] } }, classes: 3 },
    { spec: { players: 2, sb: 50, bb: 100, ante: 20, stacks: [75, 400], utility: { kind: 'icm', prizes: [70, 30] } }, classes: 3 },
    { spec: { players: 2, sb: 50, bb: 100, ante: 0, stacks: [1000, 75], utility: { kind: 'icm', prizes: [65, 35] } }, classes: 3 },
    { spec: { players: 3, sb: 50, bb: 100, ante: 0, stacks: [300, 500, 700], utility: { kind: 'icm', prizes: [50, 30, 20] } }, classes: 2 },
    { spec: { players: 3, sb: 50, bb: 100, ante: 10, stacks: [60, 1000, 25], utility: { kind: 'icm', prizes: [50, 30, 20] } }, classes: 2 },
  ];
  for (const { spec, classes } of cases) {
    const source = toySource(spec.players, classes);
    const solver = createSolver(spec, source);
    solver.step(spec.maxIterations ?? 3000);
    const out = solver.result();
    assert.equal(out.done, true);
    const acts = Object.fromEntries(out.nodes.map((node) => [node.key, Array.from(node.act)]));
    const want = bruteGains(spec, source, acts, spec.utility);
    out.gains.forEach((g, i) => close(g, want[i], 1e-9, `${JSON.stringify(spec.stacks)} seat ${i}`));
    assert.equal(out.converged, true, `${JSON.stringify(spec.stacks)} converged: ${out.gains}`);
    assert.ok(out.gains.every((g) => g <= 0.009 + 1e-12), `${JSON.stringify(spec.stacks)} gains ${out.gains}`);
    assert.ok(want.every((g) => g <= 0.009 + 1e-9), `independent gains ${want}`);
    assert.ok(out.gains.every((g) => Number.isFinite(g)), 'finite gains');
  }
});

test('chip gains with short stacks and forced seats match the independent oracle', () => {
  const rand = prng(5);
  const specs = [
    { players: 2, sb: 50, bb: 100, ante: 0, stacks: [1000, 75] },
    { players: 2, sb: 50, bb: 100, ante: 0, stacks: [60, 1000] },
    { players: 3, sb: 50, bb: 100, ante: 0, stacks: [20, 1000, 25] },
    { players: 3, sb: 50, bb: 100, ante: 0, stacks: [1000, 50, 1000] },
    { players: 3, sb: 50, bb: 100, ante: 100, stacks: [1500, 800, 90] },
    { players: 3, sb: 50, bb: 100, ante: 0, stacks: [80, 1000, 1000] },
  ];
  for (const spec of specs) {
    const source = toySource(spec.players, 2);
    const nodes = buildGame(spec).nodes;
    const acts = Object.fromEntries(nodes.map((node) => [node.key, Array.from({ length: 2 }, () => {
      const r = rand();
      return r < 0.2 ? 0 : r < 0.4 ? 1 : r;
    })]));
    const got = analyzeProfile(spec, source, acts).gains;
    const want = bruteGains(spec, source, acts, { kind: 'chip' });
    got.forEach((g, i) => close(g, want[i], 1e-9, `${JSON.stringify(spec.stacks)} seat ${i}`));
  }
});

test('reach through a seat that has no decision is finite and the solver stays deterministic across step sizes', () => {
  const spec = { players: 3, sb: 50, bb: 100, ante: 0, stacks: [1000, 50, 1000] };
  const source = toySource(3, 2);
  const a = createSolver(spec, source);
  a.step(40);
  const ra = a.result();
  assert.deepEqual(ra.nodes.map((n) => n.key), ['0:', '2:10']);
  for (const node of ra.nodes) assert.ok(node.reach.every(Number.isFinite), `reach of ${node.key}`);
  const b = createSolver(spec, source);
  for (let i = 0; i < 40; i += 1) b.step(1);
  assert.deepEqual(b.result(), ra);
});

test('an ICM solve is the same bytes however the iterations are cut up and however often the result is read', () => {
  const spec = { players: 3, sb: 50, bb: 100, ante: 10, stacks: [600, 350, 900], utility: { kind: 'icm', prizes: [50, 30, 20] } };
  const source = toySource(3, 2);
  const whole = createSolver(spec, source);
  whole.step(75);
  const want = whole.result();
  const cut = createSolver(spec, source);
  for (const k of [1, 7, 1, 30, 36]) { cut.step(k); cut.result(); cut.progress(); }
  assert.deepEqual(cut.result(), want);
  assert.deepEqual(cut.result(), want);
});

test('reach through a seat with no decision is the product of the decisions only', () => {
  const spec = { players: 3, sb: 50, bb: 100, ante: 0, stacks: [1000, 50, 1000] };
  const source = toySource(3, 1, { weightOf: () => 1 });
  const { reach } = analyzeProfile(spec, source, { '0:': [0.25], '2:10': [1] });
  assert.deepEqual(Array.from(reach['0:']), [1]);
  close(reach['2:10'][0], 0.25, 1e-15, 'the button shoves with 1/4; the forced small blind adds no factor');
  const spec2 = { players: 3, sb: 50, bb: 100, ante: 0, stacks: [80, 1000, 1000] };
  const r2 = analyzeProfile(spec2, source, Object.fromEntries(buildGame(spec2).nodes.map((n) => [n.key, [0.5]]))).reach;
  close(r2['1:1'][0], 0.5, 1e-15, 'a small blind after a covered shove still sees the shove with 1/2');
  close(r2['1:0'][0], 0.5, 1e-15, 'and the fold with 1/2');
});

test('fractional outcome distributions and weights: ICM gains match the independent oracle on a random profile', () => {
  const rand = prng(21);
  const spec = { players: 3, sb: 50, bb: 100, ante: 10, stacks: [600, 350, 900], utility: { kind: 'icm', prizes: [50, 30, 20] } };
  const source = toySource(3, 2, { noise: 0.37, weightOf: (...c) => (c.every((x) => x === c[0]) ? 0 : 0.35 + 0.41 * c[0] + 0.23 * c[1] + 0.17 * c[2]) });
  for (let round = 0; round < 3; round += 1) {
    const acts = Object.fromEntries(buildGame(spec).nodes.map((node) => [node.key, [rand(), rand()]]));
    const got = analyzeProfile(spec, source, acts).gains;
    const want = bruteGains(spec, source, acts, spec.utility);
    got.forEach((g, i) => close(g, want[i], 1e-9, `round ${round} seat ${i}`));
  }
});

test('unsupported inputs are refused, never solved as something else', () => {
  const fourSeatsHeadsUpSource = { ...specOf(), players: 4, stacks: [1000, 1000, 1000, 1000] };
  assert.throws(() => createSolver(fourSeatsHeadsUpSource, toySource(2, 3)), (e) => codeOf(e) === 'PF_UNSUPPORTED', 'a four-seat spec is unsupported whatever the source');
  const four = {
    players: 4, sb: 50, bb: 100, ante: 0, stacks: [1000, 1000, 1000, 1000],
  };
  const fakeSource = {
    players: 4, classes: 1, rankVectors: [[0, 0, 0, 0]], cardModel: 'toy', stdErrBound: 0, weight: () => 1, outcomes: () => [1],
  };
  assert.throws(() => createSolver(four, fakeSource), (e) => codeOf(e) === 'PF_UNSUPPORTED');
  assert.throws(() => analyzeProfile(four, fakeSource, {}), (e) => codeOf(e) === 'PF_UNSUPPORTED');
  assert.throws(
    () => createSolver({ ...specOf({ stacks: [1000, 1000] }), open: { seat: 0, chips: 250, openPct: 20 } }, toySource(2, 3)),
    (e) => codeOf(e) === 'PF_SPEC_INVALID', // a re-shove needs options.opening (B2b)
  );
  const bad = (utility) => assert.throws(
    () => createSolver({ ...specOf({ stacks: [500, 500] }), utility }, toySource(2, 3)),
    (e) => codeOf(e) === 'PF_SPEC_INVALID',
    JSON.stringify(utility),
  );
  bad({ kind: 'icm' });
  bad({ kind: 'icm', prizes: [] });
  bad({ kind: 'icm', prizes: [0, 0] });
  bad({ kind: 'icm', prizes: [50, 30, 20] });
  bad({ kind: 'icm', prizes: [50.5, 20] });
  bad({ kind: 'icm', prizes: [-1, 5] });
  bad({ kind: 'power' });
  bad('chip');
});

test('a result is a snapshot the caller owns, utility included', () => {
  const spec = { ...specOf({ stacks: [400, 300] }), utility: { kind: 'icm', prizes: [65, 35] } };
  const solver = createSolver(spec, toySource(2, 3));
  solver.step(30);
  const first = solver.result();
  first.utility.prizes[0] = 1;
  first.gains[0] = 99;
  const second = solver.result();
  assert.deepEqual(second.utility, { kind: 'icm', prizes: [65, 35] });
  assert.notEqual(second.gains[0], 99);
});
