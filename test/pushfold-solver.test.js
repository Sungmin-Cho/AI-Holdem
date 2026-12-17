// #413 PR-B1: the chip-EV push/fold solver on toy showdowns — gains against brute force, stopping, determinism.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { PushFoldError } from '../training/pushfold/pf-game.js';
import { analyzeProfile, createSolver } from '../training/pushfold/pf-solver.js';
import { pairSource } from '../training/pushfold/pf-source.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { HAND_CLASSES } from '../shared/poker-eval.js';
import { WEAK_ORDERINGS } from '../training/pushfold/allin-format.js';
import {
  bruteForceGains, bruteReach, guarded, randomActs, referenceDcfr, toySource,
} from './helpers/pushfold-fixtures.mjs';

const spec = (over) => ({ players: 2, sb: 50, bb: 100, ante: 0, stacks: [1000, 1000], ...over });
const close = (a, b, label, tolerance = 1e-9) => assert.ok(Math.abs(a - b) <= tolerance * Math.max(1, Math.abs(b)), `${label}: ${a} vs ${b}`);
const bytesOf = (result) => Buffer.concat([
  Buffer.from(Float64Array.from(result.gains).buffer),
  ...result.nodes.flatMap((node) => [Buffer.from(Float64Array.from(node.act).buffer), Buffer.from(Float64Array.from(node.reach).buffer)]),
  Buffer.from(JSON.stringify([result.iterations, result.converged, result.done, result.nodes.map((n) => n.key)])),
]);

const GAMES = [
  { name: 'heads-up', spec: spec(), source: toySource(2, 3, { noise: 0.1 }) },
  { name: 'heads-up with an ante and a short blind stack', spec: spec({ ante: 30, stacks: [400, 1700] }), source: toySource(2, 3) },
  { name: 'three seats', spec: spec({ players: 3, stacks: [1000, 1000, 1000] }), source: toySource(3, 3, { noise: 0.15 }) },
  { name: 'three seats, ante, unequal stacks', spec: spec({ players: 3, ante: 25, stacks: [900, 350, 1500] }), source: toySource(3, 3) },
];

test('the reported gain of any profile equals the best pure deviation found by brute force', () => {
  for (const game of GAMES) {
    for (const seed of [1, 7, 99]) {
      const acts = randomActs(game.spec, game.source.classes, seed);
      const { gains } = analyzeProfile(game.spec, game.source, acts);
      const expected = bruteForceGains(game.spec, game.source, acts);
      assert.equal(gains.length, game.spec.players);
      expected.forEach((value, seat) => close(gains[seat], value, `${game.name} seed ${seed} seat ${seat}`));
    }
  }
});

test('a node reached by half a percent of the hands counts for half a percent of the gain', () => {
  // The big blind folds always although calling wins at the nodes it reaches; the small blind pushes 0.5%.
  const game = GAMES[0];
  const acts = { '0:': [0.005, 0.005, 0.005], '1:1': [0, 0, 0] };
  const { gains } = analyzeProfile(game.spec, game.source, acts);
  close(gains[1], bruteForceGains(game.spec, game.source, acts)[1], 'big blind');
  assert.ok(gains[1] < 0.06, 'at most 0.5% of the hands times an 11 BB swing: the unreached part does not inflate the gain');
});

test('an exact difference of a chip stays exact next to stacks of 1000 big blinds', () => {
  // blinds 1/2, no ante, stacks [2^30, 2^30, 3]; the button shoves and the big blind calls always;
  // the showdown ranks 001, 012, 210 come up 1/2, 1/4, 1/4: the small blind's call is worth −0.75, its fold −1.
  const toy = {
    players: 3, classes: 1, cardModel: 'toy', stdErrBound: 0,
    rankVectors: toySource(3, 1).rankVectors,
    weight: () => 1,
    outcomes: () => {
      const out = new Array(13).fill(0);
      const at = (r) => toySource(3, 1).rankVectors.findIndex((x) => x.join('') === r);
      out[at('001')] = 0.5; out[at('012')] = 0.25; out[at('210')] = 0.25;
      return out;
    },
  };
  const big = spec({ players: 3, sb: 1, bb: 2, stacks: [2000, 2000, 3] });
  const acts = { '0:': [1], '1:0': [1], '1:1': [0], '2:01': [1], '2:10': [1], '2:11': [1] };
  const { gains } = analyzeProfile(big, toy, acts);
  close(gains[1], 0.125, 'small blind gives up 0.125 BB a hand by folding', 1e-12);
});

test('reach is conditional on the acting seat\'s own class, with the card removal of the deal', () => {
  const bytes = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
  const sha = createHash('sha256').update(bytes).digest('hex');
  const source = pairSource(openAllin2(bytes, sha));
  const AA = HAND_CLASSES.indexOf('AA');
  const push = new Array(169).fill(0); push[AA] = 1;
  const { reach } = analyzeProfile(spec(), source, { '0:': push, '1:1': new Array(169).fill(0) });
  close(reach['1:1'][AA], 1 / 1225, 'big blind holding AA', 1e-12);
  close(reach['1:1'][HAND_CLASSES.indexOf('72o')], 6 / 1225, 'big blind holding 72o', 1e-12);
  assert.equal(reach['0:'][AA], 1, 'the first seat always reaches its own node');
});

test('what the solver returns is a profile whose gain brute force confirms, and it is quiet in the right places', () => {
  for (const game of GAMES) {
    const solver = createSolver({ ...game.spec, maxIterations: 600, gainTarget: 0.0005 }, game.source);
    solver.step(10000);
    const result = solver.result();
    assert.equal(result.done, true, game.name);
    assert.equal(result.converged, true, `${game.name} converges: ${result.gains}`);
    const acts = Object.fromEntries(result.nodes.map((n) => [n.key, Array.from(n.act)]));
    bruteForceGains(game.spec, game.source, acts).forEach((value, seat) => {
      close(result.gains[seat], value, `${game.name} seat ${seat}`, 1e-9);
      assert.ok(value <= 0.0005, `${game.name} seat ${seat} gain ${value}`);
    });
    for (const node of result.nodes) {
      assert.equal(node.act.length, game.source.classes);
      assert.equal(node.reach.length, game.source.classes);
      node.act.forEach((p) => assert.ok(p >= 0 && p <= 1));
    }
  }
});

test('a dominated class folds and a dominant class shoves, up to the leftover of the first uniform strategy', () => {
  const dominant = {
    players: 2, classes: 2, cardModel: 'toy', stdErrBound: 0, rankVectors: toySource(2, 2).rankVectors,
    weight: () => 1,
    outcomes: (a, b) => (a === b ? [0, 1, 0] : a > b ? [1, 0, 0] : [0, 0, 1]),
  };
  const solver = createSolver(spec({ maxIterations: 25, gainTarget: 1e-9 }), dominant);
  solver.step(25);
  const { nodes, iterations } = solver.result();
  assert.equal(iterations, 25);
  const first = nodes.find((n) => n.key === '0:');
  // The strong class never loses by shoving, so the SB average is 1 − 0.5/Σ t² (t = 1..25), not exactly 1.
  assert.ok(first.act[1] > 0.999 && first.act[1] < 1, `strong class ${first.act[1]}`);
  close(first.act[1], 1 - 0.5 / 5525, 'finite-average leftover', 1e-6);
});

test('the stop rule: checkpoints every 25 iterations and at the cap, one evaluation of the returned profile', () => {
  const source = toySource(2, 3);
  const loose = (over) => createSolver(spec({ gainTarget: 0.01, ...over }), source);
  // Nothing is evaluated before the first checkpoint, even if the uniform strategy already qualifies.
  const quick = loose({ maxIterations: 1000 });
  quick.step(1);
  assert.equal(quick.progress().iterations, 1);
  assert.equal(quick.progress().done, false);
  quick.step(10000);
  const done = quick.result();
  assert.equal(done.done, true);
  assert.equal(quick.progress().done, true);
  assert.equal(done.iterations % 25, 0, `stopped at ${done.iterations}`);
  assert.equal(done.converged, true);
  // The cap off the checkpoint grid is evaluated at the cap.
  for (const cap of [1, 24, 25, 26]) {
    const solver = createSolver(spec({ maxIterations: cap, gainTarget: 1e-12 }), source);
    solver.step(1000);
    const result = solver.result();
    assert.equal(result.iterations, cap, `cap ${cap}`);
    assert.equal(result.done, true);
    assert.equal(result.converged, false, 'an unreachable target is reported as unconverged');
    const acts = Object.fromEntries(result.nodes.map((n) => [n.key, Array.from(n.act)]));
    bruteForceGains(spec({ maxIterations: cap }), source, acts)
      .forEach((value, seat) => close(result.gains[seat], value, `gains describe the returned profile at cap ${cap}`));
  }
  // A loose target is satisfied at the cap when the profile qualifies there.
  const capped = createSolver(spec({ maxIterations: 24, gainTarget: 0.01 }), toySource(2, 3));
  capped.step(100);
  assert.equal(capped.result().iterations, 24);
  assert.equal(capped.result().converged, capped.result().gains.every((g) => g <= 0.01));
});

test('before any iteration the result is the uniform profile and does not divide zero by zero', () => {
  const solver = createSolver(spec(), toySource(2, 3));
  const result = solver.result();
  assert.deepEqual([result.iterations, result.done, result.converged], [0, false, false]);
  result.nodes.forEach((node) => node.act.forEach((p) => assert.equal(p, 0.5)));
  result.gains.forEach((g) => assert.ok(Number.isFinite(g)));
});

test('the same input gives the same bytes however the iterations are cut up', () => {
  for (const game of [GAMES[1], GAMES[2]]) {
    const run = (cuts, peek) => {
      const solver = createSolver({ ...game.spec, maxIterations: 130, gainTarget: 1e-12 }, game.source);
      for (const k of cuts) { solver.step(k); if (peek) solver.result(); }
      solver.step(10000);
      return bytesOf(solver.result());
    };
    const once = run([], false);
    assert.ok(once.equals(run([], false)), `${game.name}: two runs`);
    assert.ok(once.equals(run([1, 1, 1, 7, 24, 31], false)), `${game.name}: stepping`);
    assert.ok(once.equals(run([1, 3, 50, 30], true)), `${game.name}: peeking at result() changes nothing`);
  }
});

test('the source is asked about outcomes only for cells with weight', () => {
  const source = guarded(toySource(3, 3));
  const solver = createSolver(spec({ players: 3, stacks: [1000, 1000, 1000], maxIterations: 30 }), source);
  solver.step(30);
  assert.ok(source.calls.outcomes > 0);
  assert.equal(source.calls.outcomes, 27 - 3, 'three equal-class cells have weight zero in the toy source');
});

test('bad arguments are refused with the same error as a bad spec', () => {
  const refuses = (fn) => assert.throws(fn, (e) => e instanceof PushFoldError && e.code === 'PF_SPEC_INVALID');
  refuses(() => createSolver(spec({ players: 3, stacks: [1000, 1000, 1000] }), toySource(2, 3)));
  refuses(() => createSolver(spec(), { ...toySource(2, 3), classes: 0 }));
  refuses(() => createSolver(spec({ maxIterations: 25.5 }), toySource(2, 3)));
  const solver = createSolver(spec(), toySource(2, 3));
  assert.throws(() => solver.step(0), RangeError);
  assert.throws(() => solver.step(1.5), RangeError);
});

test('the strategy after n iterations is the DCFR recurrence written out from its definition', () => {
  const cases = [[GAMES[0], [1, 2, 9, 40, 130]], [GAMES[2], [1, 2, 9, 31]]];
  for (const [game, horizons] of cases) {
    const solver = createSolver({ ...game.spec, maxIterations: 3000, gainTarget: 1e-12 }, game.source);
    let done = 0;
    for (const n of horizons) {
      solver.step(n - done);
      done = n;
      const mine = solver.result(); // taken between checkpoints, with the solver still running
      assert.equal(mine.iterations, n);
      assert.equal(mine.done, false);
      const expected = referenceDcfr(game.spec, game.source, n);
      for (const node of mine.nodes) {
        node.act.forEach((p, c) => close(p, expected[node.key][c], `${game.name} after ${n}, node ${node.key} class ${c}`, 1e-9));
      }
    }
  }
});

test('reach of every node and class matches an enumeration, and a class that is never dealt stays at one half', () => {
  for (const game of GAMES) {
    const acts = randomActs(game.spec, game.source.classes, 5);
    const expected = bruteReach(game.spec, game.source, acts);
    const { reach } = analyzeProfile(game.spec, game.source, acts);
    for (const [key, row] of Object.entries(expected)) row.forEach((x, c) => close(reach[key][c], x, `${game.name} ${key} class ${c}`, 1e-12));
  }
  // Class 2 never appears: no reach (zero, not NaN), and no push/fold preference either.
  const base = toySource(3, 3);
  const without = { ...base, weight: (...c) => (c.includes(2) ? 0 : base.weight(...c)) };
  const gameSpec = spec({ players: 3, stacks: [1000, 1000, 1000], maxIterations: 40, gainTarget: 1e-12 });
  const solver = createSolver(gameSpec, without);
  solver.step(40);
  for (const node of solver.result().nodes) {
    assert.equal(node.reach[2], 0, `${node.key} reach of a class that is never dealt`);
    assert.equal(node.act[2], 0.5, `${node.key} act of a class that is never dealt`);
  }
});

test('a result is a snapshot: later iterations do not rewrite it', () => {
  const solver = createSolver(spec({ maxIterations: 3000, gainTarget: 1e-12 }), toySource(2, 3));
  solver.step(7);
  const first = solver.result();
  const frozen = first.nodes.map((n) => Array.from(n.act));
  solver.step(30);
  solver.result();
  first.nodes.forEach((n, i) => assert.deepEqual(Array.from(n.act), frozen[i]));
  assert.equal(first.iterations, 7);
});

test('the first checkpoint at which the returned profile qualifies is where the solver stops', () => {
  const source = toySource(2, 3);
  const loose = createSolver(spec({ maxIterations: 1000, gainTarget: 0.01 }), source);
  loose.step(100000);
  assert.deepEqual([loose.progress().done, loose.progress().converged], [true, true]);
  assert.ok(loose.progress().iterations < 1000, 'it stops at a checkpoint, not at the cap');
  let first = null;
  for (let t = 25; first === null && t <= 1000; t += 25) {
    const probe = createSolver(spec({ maxIterations: t, gainTarget: 1e-12 }), source);
    probe.step(t);
    if (probe.result().gains.every((g) => g <= 0.01)) first = t;
  }
  assert.equal(loose.progress().iterations, first, 'checkpoints are 25, 50, 75, ...');
});

test('a source whose weights are partly negative, and a profile with a long row, are refused', () => {
  const good = toySource(2, 3);
  assert.throws(
    () => createSolver(spec(), { ...good, weight: (a, b) => (a === 0 && b === 0 ? -1 : good.weight(a, b)) }),
    (e) => e instanceof PushFoldError && e.code === 'PF_SPEC_INVALID',
  );
  assert.throws(
    () => analyzeProfile(spec(), good, { '0:': [1, 1, 1, 1], '1:1': [0, 0, 0] }),
    (e) => e instanceof PushFoldError && e.code === 'PF_SPEC_INVALID',
  );
});

test('a result carries the standard error bound of its source', () => {
  const solver = createSolver(spec({ maxIterations: 1 }), { ...toySource(2, 3), stdErrBound: 0.005 });
  solver.step(1);
  assert.equal(solver.result().tableStdErrBound, 0.005);
  assert.deepEqual([solver.progress().done, solver.progress().converged, solver.progress().iterations], [true, solver.result().converged, 1]);
});

test('a result says which model it rests on', () => {
  const solver = createSolver(spec({ maxIterations: 1 }), toySource(2, 3));
  solver.step(1);
  const result = solver.result();
  assert.equal(result.cardModel, 'toy');
  assert.equal(result.tableStdErrBound, 0);
  assert.deepEqual(result.nodes.map((n) => [n.seat, n.history]), [[0, ''], [1, '1']]);
});

test('a source that breaks its contract is refused before any solving', () => {
  const good = toySource(2, 3);
  const refuses = (source, what) => assert.throws(
    () => createSolver(spec(), source),
    (e) => e instanceof PushFoldError && e.code === 'PF_SPEC_INVALID',
    what,
  );
  refuses({ ...good, classes: 300 }, 'more classes than a byte holds');
  refuses({ ...good, classes: 2.5 }, 'a fractional class count');
  refuses({ ...good, weight: undefined }, 'no weight function');
  refuses({ ...good, outcomes: undefined }, 'no outcomes function');
  refuses({ ...good, rankVectors: [] }, 'no rank vectors');
  refuses({ ...good, rankVectors: undefined }, 'rank vectors missing');
  refuses({ ...good, weight: () => NaN }, 'NaN weight');
  refuses({ ...good, weight: () => -1 }, 'negative weight');
  refuses({ ...good, weight: () => Infinity }, 'infinite weight');
  refuses({ ...good, weight: () => 0 }, 'no hand can be dealt');
  refuses({ ...good, outcomes: () => [1, 0] }, 'outcomes of the wrong length');
  refuses({ ...good, outcomes: () => null }, 'outcomes missing');
  refuses(null, 'no source');
});

test('a profile that does not fit the game is refused', () => {
  const game = GAMES[0];
  const refuses = (acts, what) => assert.throws(
    () => analyzeProfile(game.spec, game.source, acts),
    (e) => e instanceof PushFoldError && e.code === 'PF_SPEC_INVALID',
    what,
  );
  refuses({ '0:': [1, 1, 1] }, 'a node is missing');
  refuses({ '0:': [1, 1], '1:1': [0, 0, 0] }, 'a row of the wrong length');
  refuses({ '0:': [1, 1, 1.5], '1:1': [0, 0, 0] }, 'a probability above one');
  refuses({ '0:': [1, 1, -0.1], '1:1': [0, 0, 0] }, 'a negative probability');
  refuses({ '0:': [1, 1, Number.NaN], '1:1': [0, 0, 0] }, 'NaN');
  refuses(undefined, 'no profile');
});

test('regrets that fall below zero and come back are discounted by one half on both actions (eight classes, three seats)', () => {
  const cases = [
    [spec(), toySource(2, 8), [10, 40]],
    [spec({ players: 3, stacks: [800, 1200, 500], ante: 20 }), toySource(3, 5, { noise: 0.4 }), [10, 120]],
  ];
  for (const [gameSpec, source, horizons] of cases) {
    for (const n of horizons) {
      const solver = createSolver({ ...gameSpec, maxIterations: 3000, gainTarget: 1e-12 }, source);
      solver.step(n);
      const expected = referenceDcfr(gameSpec, source, n);
      for (const node of solver.result().nodes) {
        node.act.forEach((p, c) => close(p, expected[node.key][c], `${gameSpec.players} seats after ${n}, node ${node.key} class ${c}`, 1e-9));
      }
    }
  }
});

test('a source with a fractional class count, or with no rank vectors, is refused', () => {
  const good = toySource(2, 3);
  for (const bad of [{ classes: 2.5 }, { classes: 0 }, { rankVectors: [] }]) {
    assert.throws(
      () => createSolver(spec(), { ...good, ...bad }),
      (e) => e instanceof PushFoldError && e.code === 'PF_SPEC_INVALID',
      JSON.stringify(bad),
    );
  }
});

test('a gain is exact at the deepest stacks the spec allows: a short third stack, and a nearly pure profile with a large dead ante', () => {
  // Three seats, one class: ordering probabilities fixed by hand; BB (5 chips) folds a profitable call.
  const order = (key) => WEAK_ORDERINGS.findIndex((r) => r.join('') === key);
  const toy = {
    players: 3, classes: 1, cardModel: 'toy', stdErrBound: 0, rankVectors: WEAK_ORDERINGS, weight: () => 1,
    outcomes: () => {
      const out = new Array(13).fill(0);
      out[order('012')] = 0.48; out[order('102')] = 0.3186665; out[order('120')] = 0.02; out[order('210')] = 0.1813335;
      return out;
    },
  };
  const three = spec({ players: 3, sb: 1, bb: 2, stacks: [2000, 2000, 5] });
  const acts = { '0:': [1], '1:0': [1], '1:1': [1], '2:01': [0], '2:10': [0], '2:11': [0] };
  close(analyzeProfile(three, toy, acts).gains[2], (15 * 0.2013335 - 5 + 2) / 2, 'the short big blind', 1e-12);
  // Heads-up, the big blind's ante makes its call a gap of ante/2 + bb chips; both seats mix with p, both ways exact.
  const one = { ...pairSource({ lookup: () => ({ combos: 1, total: 2, win: 1, tie: 0, lose: 1 }) }), classes: 1 };
  const deep = spec({ sb: 1, bb: 3, ante: 2995, stacks: [4, 2999] });
  const p = 1 - 2e-5;
  const gains = analyzeProfile(deep, one, { '0:': [p], '1:1': [p] }).gains;
  close(gains[1], (p * (1 - p) * (2995 / 2 + 3)) / 3, 'the big blind at the stopping boundary', 1e-12);
});

test('a result belongs to the caller: changing it changes neither the solver nor the next result', () => {
  const solver = createSolver(spec({ maxIterations: 1000, gainTarget: 0.01 }), toySource(2, 3));
  solver.step(100000);
  const first = solver.result();
  const kept = bytesOf(first);
  first.nodes[0].act.fill(0);
  first.nodes[0].reach.fill(7);
  first.gains[0] = 99;
  first.nodes.pop();
  assert.deepEqual(bytesOf(solver.result()), kept, 'a done result is not shared');
  const second = solver.result();
  second.nodes[0].act.fill(1);
  assert.deepEqual(bytesOf(solver.result()), kept);
});

test('a source with a rank vector of the wrong size, or outcomes that are not a distribution, is refused', () => {
  const good = toySource(2, 3);
  const one = () => [1];
  const sparse = new Array(2); // a hole: `every` skips it, so it used to pass
  sparse[0] = 0;
  const bad = [
    { rankVectors: [sparse], outcomes: one },
    { rankVectors: [['0', '1']], outcomes: one },
    { outcomes: () => ['1.000000', '0', '0'] },
    { outcomes: () => [true, false, false] },
    { outcomes: () => [1, null, 0] },
    { rankVectors: [[0, 1, 2]], outcomes: one },
    { rankVectors: [[0, -1]], outcomes: one },
    { rankVectors: [[0.5, 1]], outcomes: one },
    { rankVectors: [{ length: 2, every: () => true }], outcomes: one },
    { outcomes: () => [0, 0, 0] },
    { outcomes: () => [0.5, 0.4, 0.2] },
    { outcomes: () => [1.5, -0.5, 0] },
    { outcomes: () => [-0.5, 0.75, 0.75] },
    { outcomes: () => [0.5, 0.3, 0.2, 0] },
    { outcomes: () => [Number.NaN, 0.5, 0.5] },
    { players: 3 },
  ];
  for (const change of bad) {
    assert.throws(
      () => createSolver(spec(), { ...good, ...change }),
      (e) => e instanceof PushFoldError && e.code === 'PF_SPEC_INVALID',
      Object.keys(change).join(),
    );
  }
});
