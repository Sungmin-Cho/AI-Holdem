// #472 PR-B: what the future game simulation estimates. Exact enumeration of the heads-up hand, the prize pool kept in
// every rollout, the frozen policy set, the one decision of fgsDecision and fixed vectors.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { buildGame, settleScaled } from '../training/pushfold/pf-game.js';
import { createSolver } from '../training/pushfold/pf-solver.js';
import { pairSource } from '../training/pushfold/pf-source.js';
import { HAND_CLASSES } from '../shared/poker-eval.js';
import { FgsError, fgs, fgsDecision, fgsRules } from '../training/icm/fgs.js';

const dir = new URL('../training/data/', import.meta.url);
const pairTable = openAllin2(
  fs.readFileSync(new URL('allin2-v1.bin', dir)),
  fs.readFileSync(new URL('allin2-v1.sha256', dir), 'utf8').split(/\s+/)[0],
);
const level = [{ sb: 50, bb: 100, ante: 0 }];
const request = (extra) => ({
  stacks: [1000, 1000, 1000], button: 0, depth: 1, prizes: [50, 30, 20], samples: 200, seed: 11, blinds: level, pairTable, ...extra,
});
const four0 = () => ({ stacks: [2400, 600, 600, 600], button: 3, prizes: [50, 30, 20] });
const refuses = (fn, code) => assert.throws(fn, (error) => error instanceof FgsError && error.code === code, code);
const near = (a, b, tolerance, message) => assert.ok(Math.abs(a - b) <= tolerance, `${message ?? ''} ${a} vs ${b} (±${tolerance})`);

/**
 * The exact FGS value of seat 0 of a heads-up table at depth 1 with winner takes all (the value is the chip share): the
 * solved policy of the state, every pair of hand classes weighted by its disjoint combos, every end state settled by the
 * game's own chip settlement. `button` is the seat that is the small blind and acts first.
 */
function exactHeadsUp({ stacks, button, level }) {
  const order = button === 0 ? [0, 1] : [1, 0];
  const spec = {
    players: 2, sb: level.sb, bb: level.bb, ante: level.ante, stacks: order.map((seat) => stacks[seat]), utility: { kind: 'icm', prizes: [1] }, maxIterations: 300, gainTarget: 0.009,
  };
  const solver = createSolver(spec, pairSource(pairTable));
  while (!solver.progress().done) solver.step(25);
  const rows = new Map(solver.result().nodes.map((node) => [node.key, node.act]));
  const game = buildGame(spec);
  assert.deepEqual(game.nodes.map((node) => node.key), ['0:', '1:1'], 'both seats have a decision');
  const total = stacks[0] + stacks[1];
  const share = (bits, ranks) => { // the share of seat 0 after the end state `bits` with the showdown `ranks`
    const end = fgsRules.endStacks(spec.stacks, settleScaled(game, bits, ranks), order);
    return end[order.indexOf(0)] / total;
  };
  const folded = share(0, [0, 0]);
  const taken = share(1, [0, 0]);
  const wins = share(3, [0, 1]);
  const ties = share(3, [0, 0]);
  const loses = share(3, [1, 0]);
  let weight = 0;
  let value = 0;
  for (let a = 0; a < 169; a += 1) {
    for (let b = 0; b < 169; b += 1) {
      const cell = pairTable.lookup(a, b);
      if (cell.combos === 0) continue;
      const call = rows.get('1:1')[b];
      const shove = rows.get('0:')[a];
      const called = (cell.win * wins + cell.tie * ties + cell.lose * loses) / cell.total;
      const small = shove * (call * called + (1 - call) * taken) + (1 - shove) * folded;
      value += cell.combos * small;
      weight += cell.combos;
    }
  }
  return value / weight; // the share of seat 0, whichever blind it is
}

test('heads-up depth 1, winner takes all: the estimate is the exact enumeration over the 169 x 169 class pairs of the solved policy (antes, odd chips and the button included)', () => {
  const cases = [
    { stacks: [1000, 1000], button: 0, level: { sb: 50, bb: 100, ante: 0 } },
    { stacks: [1200, 800], button: 1, level: { sb: 50, bb: 100, ante: 30 } },
    { stacks: [4, 4], button: 1, level: { sb: 1, bb: 2, ante: 1 } },
    { stacks: [900, 1100], button: 0, level: { sb: 50, bb: 100, ante: 0 } },
  ];
  for (const { stacks, button, level: blinds } of cases) {
    const exact = exactHeadsUp({ stacks, button, level: blinds });
    const out = fgs(request({
      stacks, button, prizes: [1], blinds: [blinds], samples: 6000, seed: 3,
    }));
    const [first, second] = out.values;
    const total = stacks[0] + stacks[1];
    near(first.value, exact, 4 * first.se, `seat 0 of ${JSON.stringify({ stacks, button, blinds })}`);
    near(first.value + second.value, 1, 1e-9, 'the prize is shared out');
    assert.ok(first.se > 0 && first.se < 0.01 && total > 0);
    assert.equal(out.unconverged, 0);
  }
});

test('every rollout keeps the whole prize pool: busts bank their place, the chips on the table are the chips of the start', () => {
  const cases = [
    request({ depth: 3, samples: 200 }),
    request({ stacks: [1500, 1200, 900, 600], depth: 2, prizes: [50, 30, 20] }),
    request({ stacks: [500, 500, 500, 500, 500, 500], depth: 2, prizes: [40, 25, 15, 10, 6, 4] }),
    request({ stacks: [300, 300], depth: 4, prizes: [1], samples: 300 }),
    request({ stacks: [250, 400, 150, 700, 300], button: 3, depth: 2, prizes: [50, 30, 20, 0, 0] }),
  ];
  for (const input of cases) {
    const out = fgs(input);
    const pool = input.prizes.reduce((a, b) => a + b, 0);
    near(out.values.reduce((sum, v) => sum + v.value, 0), pool, 1e-9 * pool, `pool of ${input.stacks}`);
    assert.ok(out.values.every((v) => v.value >= -1e-12 && v.value <= input.prizes[0] + 1e-12 && v.se >= 0));
    // a rollout that ends because one player is left, or because seats bust, never counts as leaving the range
    assert.deepEqual(out.truncated.range, new Array(input.depth).fill(0), `range of ${input.stacks}`);
  }
});

test('the policy set is frozen before anything is scored: the scoring rollouts only read it and a state outside it ends with the table ICM', () => {
  const tight = fgs(request({ stacks: [300, 300], prizes: [1], depth: 2, maxSolves: 1, samples: 400 }));
  assert.equal(tight.solves, 1);
  assert.ok(tight.truncated.policySet[1] > 0, 'the second hand reaches states the one solve does not cover');
  assert.equal(tight.truncated.policySet[0], 0);
  assert.equal(tight.lowCoverage, tight.truncated.policySet.reduce((a, b) => a + b, 0) > 0.25 * 400);
  near(tight.values[0].value + tight.values[1].value, 1, 1e-9);
  const wide = fgs(request({ stacks: [300, 300], prizes: [1], depth: 2, maxSolves: 200, samples: 400 }));
  assert.ok(wide.solves > tight.solves);
  assert.equal(wide.truncated.policySet[1], 0);
  assert.equal(wide.lowCoverage, false);
  // the set is a function of the pilot only: more scoring samples (same 200 pilot) solve the same states
  const four = { stacks: [1500, 1200, 900, 600], depth: 2, maxSolves: 200 };
  assert.equal(fgs(request({ ...four, samples: 800 })).solves, fgs(request({ ...four, samples: 200 })).solves);
  assert.ok(fgs(request({ ...four, samples: 200 })).solves > 3);
});

test('low coverage: more than a quarter of the scoring rollouts ended at the table ICM of a state the policy set does not hold', () => {
  const run = (maxSolves, extra = {}) => fgs(request({
    depth: 2, maxSolves, samples: 400, ...extra,
  }));
  const cutOf = (out) => out.truncated.policySet.reduce((a, b) => a + b, 0);
  const some = run(3); // 112 of 400
  assert.equal(cutOf(some), 112);
  assert.equal(some.lowCoverage, true);
  const none = run(4); // 61 of 400
  assert.equal(cutOf(none), 61);
  assert.equal(none.lowCoverage, false);
  const edge = fgs(request({
    stacks: [300, 300], prizes: [1], depth: 3, maxSolves: 1, samples: 400,
  })); // exactly a quarter is not more than a quarter
  assert.equal(cutOf(edge), 100);
  assert.equal(edge.lowCoverage, false);
});

test('an ante, an odd pot and a short stack: settled and solved as the rules say', () => {
  const run = (stacks, button, prizes, blind, extra = {}) => fgs(request({
    stacks, button, prizes, blinds: [blind], samples: 100, seed: 1, ...extra,
  }));
  // the ante is paid by the big blind and is part of the pot (without it the same request is worth something else)
  const withAnte = run([1, 3], 0, [4], { sb: 1, bb: 2, ante: 1 });
  withAnte.values.forEach((v, k) => near(v.value, [1.66, 2.34][k], 1e-9, `ante, seat ${k}`));
  const noAnte = run([1, 3], 0, [4], { sb: 1, bb: 2, ante: 0 });
  assert.ok(Math.abs(noAnte.values[0].value - withAnte.values[0].value) > 0.1);
  // an odd chip of a split pot goes to the seat with the lower NUMBER among equal fractions, not the lower place in the hand's order
  const odd = run([4, 4], 1, [8], { sb: 1, bb: 2, ante: 1 });
  odd.values.forEach((v, k) => near(v.value, [3.86, 4.14][k], 1e-9, `odd chip, seat ${k}`));
  // a 10 chip stack rounds to nothing on the half-blind grid: the policy is solved for the stacks as they are
  const short = run([10, 1000, 1000], 0, [50, 30, 20], { sb: 50, bb: 100, ante: 0 });
  near(short.values[0].value, 21.333206258579402, 1e-9, 'the short stack');
  refuses(() => fgsDecision(request({
    stacks: [10, 1000, 1000], hero: 1, hand: '72o', history: '1', samples: 100, seed: 1,
  })), 'FGS_HISTORY_UNREACHED');
});

test('a guaranteed prize changes nothing but the level: values are centred on the last place, differences are kept, a constant has no variance', () => {
  const decision = (prizes, extra = {}) => fgsDecision(request({
    stacks: [4, 67999996], blinds: [{ sb: 1, bb: 100000, ante: 0 }], prizes, hero: 0, hand: 'AA', history: '', samples: 100, seed: 1, ...extra,
  }));
  const big = decision([2147483648, 2147483647]);
  const small = decision([1]);
  assert.deepEqual(big.afterOneHand.gain, small.afterOneHand.gain, 'the big blind has no decision: the same deals and settlements, the same gain');
  near(big.afterOneHand.gain.value, 5.352941176470588e-8, 1e-15);
  assert.equal(big.afterOneHand.fold.value, 2147483647 + 4.411764705882353e-8);
  // a constant fold value leaves no variance, and the variance of the shove is that of the difference
  const constant = fgsDecision(request({
    stacks: [8, 67108856], blinds: [{ sb: 1, bb: 100000, ante: 0 }], prizes: [1073741825, 1073741824], hero: 0, hand: 'AA', history: '', samples: 100, seed: 6,
  }));
  assert.equal(constant.afterOneHand.fold.se, 0);
  near(constant.afterOneHand.shove.se, 7.786718186642894e-9, 1e-17);
  assert.equal(constant.afterOneHand.shove.se, constant.afterOneHand.gain.se);
  // values of the size of the pool: with a constant fold the shove's variance is the gain's, to the last digit (the running mean is centred)
  const huge = fgsDecision(request({
    stacks: [8, 67108856], blinds: [{ sb: 1, bb: 100000, ante: 0 }], prizes: [4294967295, 0], hero: 0, hand: 'AA', history: '', samples: 100, seed: 1,
  }));
  assert.equal(huge.afterOneHand.fold.se, 0);
  assert.equal(huge.afterOneHand.shove.se, huge.afterOneHand.gain.se);
  // the same shift on the whole table (fgs): the values move by the guaranteed prize
  const level0 = fgs(request({ prizes: [50, 30, 20], samples: 100, seed: 4 }));
  const level1 = fgs(request({ prizes: [150, 130, 120], samples: 100, seed: 4 }));
  level0.values.forEach((v, k) => { near(level1.values[k].value, v.value + 100, 1e-9); near(level1.values[k].se, v.se, 1e-12); });
  refuses(() => fgs(request({ prizes: [5, 5, 5] })), 'FGS_INVALID'); // nothing to play for
  assert.deepEqual(fgs(request({ prizes: [5, 5, 5], depth: 0 })).values.map((v) => v.value), [5, 5, 5]);
});

test('satellite payouts: a seat near first place is valued by what it falls short (the difference of two actions survives the size of the prize)', () => {
  // two prizes of 2^31 for three seats: the leader's value is near 2^31 and its ulp is larger than the difference of its actions
  const lead = fgsDecision(request({
    stacks: [1000000000, 1, 1], prizes: [2147483648, 2147483648], blinds: { sb: 1, bb: 1000000, ante: 0 }, hero: 0, hand: 'AA', history: '', samples: 1000, maxSolves: 1, seed: 1,
  }));
  // references: the third-place probability of the hero computed directly from the settled stacks of the 1000 scoring deals
  near(lead.afterOneHand.gain.value, 1.54619e-10, 1e-15);
  near(lead.afterOneHand.gain.se, 2.8731e-11, 1e-15);
  near(lead.afterOneHand.fold.value, 2147483648, 1e-6);
  const second = fgsDecision(request({
    stacks: [1, 1000000041, 2], prizes: [2000000000, 2000000000], blinds: { sb: 1, bb: 10000000, ante: 0 }, hero: 1, hand: 'AA', history: '0', samples: 100, seed: 1,
  }));
  assert.deepEqual([second.accepted, second.attempts], [100, 4549]);
  near(second.afterOneHand.gain.value, 9.439999186880052e-9, 1e-15); // the shortfall of the fold, the win and the loss of the shove: 84 wins, 16 losses
  near(second.afterOneHand.gain.se, 5.895246682795927e-10, 1e-15);
  assert.equal(second.afterOneHand.fold.se, 0);
  assert.ok(second.afterOneHand.fold.value <= 2000000000 + 1e-6, 'never above first prize');
  // the same table in a small unit: a seat is valued in the domain in which its table value is nearer to zero, and the sum is the pool
  const lowest = fgs(request({ stacks: [9000, 100, 100], prizes: [2, 2], samples: 100, seed: 1 }));
  near(lowest.values.reduce((sum, v) => sum + v.value, 0), 4, 1e-9);
});

test('numerical resolution: a difference below the rounding noise of the values it is taken from is published as unresolved, never as an estimate', () => {
  // three payout levels around 1e9: the first-place premium cancels in the paired mean, and the double precision values of the
  // leaves (about 1.5e9, one ulp 2e-7) cannot carry a gain of 2e-10 (the exact value, computed from the settled stacks)
  const hard = fgsDecision(request({
    stacks: [410000000, 1, 1, 410000000], prizes: [2000000000, 1000000000, 1000000000], blinds: { sb: 1, bb: 16400000, ante: 0 },
    button: 0, hero: 0, hand: 'J2o', history: '0', depth: 1, samples: 100, seed: 10,
  }));
  assert.equal(hard.afterOneHand.gain.resolved, false);
  assert.ok(Math.abs(hard.afterOneHand.gain.value) <= hard.afterOneHand.gain.resolution, 'the published gain is inside its own noise');
  assert.ok(Math.abs(2.082093972265348e-10 - hard.afterOneHand.gain.value) <= hard.afterOneHand.gain.resolution, 'the exact gain is inside it too');
  assert.ok(hard.afterOneHand.fold.se <= hard.afterOneHand.fold.resolution, 'an se below the resolution is noise, not zero variance');
  // an ordinary table is resolved and its noise bound is many orders below the estimate
  const plain = fgsDecision(request({ stacks: [1000, 1000], prizes: [1], hero: 1, hand: 'AA', history: '1', samples: 300, seed: 3 }));
  assert.equal(plain.afterOneHand.gain.resolved, true);
  assert.ok(plain.afterOneHand.gain.resolution < 1e-12);
  // the bound: the leaf (n 2^(n-1) x 5 + 2n + 4 (hands + 1) ulps of the largest value), the running mean (samples + 2 ulps) and
  // the prize offset added back; the gain is centred and takes two of the first two
  near(plain.afterOneHand.fold.resolution, 7.460698725481052e-14, 1e-24);
  near(plain.afterOneHand.shove.resolution, 7.460698725481052e-14, 1e-24);
  near(plain.afterOneHand.gain.resolution, 1.4832579608992091e-13, 1e-24);
  const deeper = fgsDecision(request({ stacks: [800, 800, 800], prizes: [50, 30, 20], hero: 0, hand: 'AKs', history: '', depth: 2, samples: 600, seed: 1 }));
  near(deeper.afterOneHand.gain.resolution, 7.254937391583857e-12, 1e-22);
  near(deeper.afterDepth.gain.resolution, 9.059419880941277e-12, 1e-22);
  // the satellite cases of the earlier rounds are resolved
  const lead = fgsDecision(request({
    stacks: [1000000000, 1, 1], prizes: [2147483648, 2147483648], blinds: { sb: 1, bb: 1000000, ante: 0 }, hero: 0, hand: 'AA', history: '', samples: 1000, maxSolves: 1, seed: 1,
  }));
  assert.equal(lead.afterOneHand.gain.resolved, true);
  // fgs carries a resolution per seat; the seats that are exactly equal on every sample have se 0 and a resolution above it
  const table = fgs(request({ stacks: [1000, 1000, 1000], prizes: [50, 30, 20], blinds: [{ sb: 50, bb: 100, ante: 0 }], depth: 1, samples: 200, seed: 7 }));
  table.values.forEach((v) => assert.ok(v.resolution > 0 && v.resolution < 1e-9));
});

test('the published value stays inside its own resolution: offset restored, running mean, deficit bank, default samples', () => {
  // a prize offset near 2^31 added to a centred value of 4.4e-8 (the exact value is 2147483647 + 3/68000000)
  const restore = fgsDecision(request({
    stacks: [4, 67999996], prizes: [2147483648, 2147483647], blinds: { sb: 1, bb: 100000, ante: 0 }, hero: 0, hand: 'AA', history: '', samples: 100, maxSolves: 1, seed: 1,
  }));
  assert.ok(Math.abs(restore.afterOneHand.fold.value - (2147483647 + 3 / 68000000)) <= restore.afterOneHand.fold.resolution);
  // the same for the table values of fgs: the offset of 2^31 is one ulp of 4.7e-7 and no value is claimed finer than that
  const table = fgs(request({ stacks: [4, 67999996], prizes: [2147483648, 2147483647], blinds: [{ sb: 1, bb: 100000, ante: 0 }], samples: 100, maxSolves: 1, seed: 1 }));
  table.values.forEach((v) => assert.ok(v.resolution >= 2 ** -52 * 2147483647));
  near(table.values.reduce((sum, v) => sum + v.value, 0), 4294967295, table.values.reduce((sum, v) => sum + v.resolution, 0));
  // 19899 samples of a heads-up winner-take-all: 9571 losses, 790 ties and 9538 wins, the mean is exactly 5353887 / 19899
  const mean = fgs(request({ stacks: [1, 1], prizes: [539], blinds: [{ sb: 1, bb: 2, ante: 0 }], samples: 19899, maxSolves: 1, seed: 1 }));
  assert.ok(Math.abs(mean.values[0].value - 5353887 / 19899) <= mean.values[0].resolution);
  // the leader of a satellite busts on 26 of the shoves: the deficit of the bust is banked (without it the shove would be worth 100)
  const bank = fgsDecision(request({
    stacks: [1000, 1000, 1], prizes: [100, 100], hero: 1, hand: '72o', history: '1', samples: 100, maxSolves: 1, seed: 1,
  }));
  assert.deepEqual([bank.accepted, bank.attempts], [100, 1133]);
  near(bank.afterOneHand.shove.value, 74, 1e-9);
  near(bank.afterOneHand.fold.value, 99.92044860775096, 1e-9);
  near(bank.afterOneHand.gain.value, -25.92044860775096, 1e-9);
  assert.equal(bank.afterOneHand.gain.resolved, true);
  // the default is 1000 samples, for both public functions
  const base = { stacks: [1000, 1000], prizes: [1], button: 0, depth: 1, blinds: { sb: 50, bb: 100, ante: 0 }, maxSolves: 1, seed: 1, pairTable };
  near(fgs(base).values[0].value, 0.486425, 1e-12);
  near(fgsDecision({ ...base, hero: 0, hand: 'AA', history: '' }).afterOneHand.shove.value, 0.64255, 1e-12);
  near(fgs({ ...base, samples: 1000 }).values[0].value, 0.486425, 1e-12);
});

test('a constant payoff has no variance in any prize layout, and nine seats keep their own streams', () => {
  // the hero folds for nothing: its winner-take-all equity is the same on every deal (the excess form sums nothing)
  const constant = fgsDecision(request({
    stacks: [5001, 1000, 1000], prizes: [4294967296], blinds: { sb: 1, bb: 100, ante: 0 }, hero: 0, hand: 'AA', history: '', samples: 100, maxSolves: 1, seed: 1,
  }));
  assert.equal(constant.afterOneHand.fold.se, 0);
  near(constant.afterOneHand.fold.value, 4294967296 * 5001 / 7001, 1e-3);
  // nine seats: every seat has a stream of its own (a seat number masked to eight would share one)
  const nine = fgs(request({ stacks: new Array(9).fill(500), samples: 100, maxSolves: 1, seed: 1 }));
  const expected = [10.4017702497205, 10.949705732271841, 9.728506839391414, 11.228496631268749, 11.870309678907768, 11.729354175621634, 11.09587975972598, 12.147222842274312, 10.848754090817772];
  nine.values.forEach((v, k) => near(v.value, expected[k], 1e-9, `seat ${k}`));
  assert.equal(nine.solves, 1);
});

test('a decision reports the range counters of the scoring phase, not those of the pilot', () => {
  const out = fgsDecision(request({
    stacks: [1000, 1000], prizes: [1], blinds: [{ sb: 50, bb: 100, ante: 0 }, { sb: 1, bb: 2, ante: 0 }], hero: 0, hand: 'AA', history: '', depth: 2, samples: 600, maxSolves: 1, seed: 1,
  }));
  assert.deepEqual(out.truncated, { range: [0, 1020], policySet: [0, 0] });
});

test('simultaneous busts take the places by their start stacks: the forced three-way hand of 2, 1 and 2 chips', () => {
  const out = fgsDecision(request({
    stacks: [2, 1, 2], blinds: [{ sb: 1, bb: 2, ante: 0 }], prizes: [50, 30, 20], hero: 0, hand: '72o', history: '', samples: 100, seed: 1,
  }));
  near(out.afterOneHand.shove.value, 32.38666666666667, 1e-9);
  near(out.afterOneHand.fold.value, 36.74, 1e-9);
  // every decision of this forced hand is one the pot cap took away: fgs reports that fraction
  assert.equal(fgs(request({
    stacks: [2, 1, 2], blinds: [{ sb: 1, bb: 2, ante: 0 }], prizes: [50, 30, 20], samples: 100, seed: 1,
  })).outsideModel, 1);
});

test('a decision two hands deep: the pilot (phase 0) picks the policy set, the scoring draws (phase 1) never reach it', () => {
  const out = fgsDecision(request({
    stacks: [800, 800, 800], depth: 2, hero: 0, hand: 'AKs', history: '', samples: 600, seed: 1,
  }));
  near(out.afterDepth.gain.value, 1.4522131095325916, 1e-9);
  near(out.afterDepth.gain.se, 0.22443082989275004, 1e-9);
  near(out.afterOneHand.gain.value, 1.3060401675332889, 1e-9); // the first hand alone, not the two hands
  near(out.afterOneHand.gain.se, 0.1967404753477875, 1e-9);
  // a history that throws deals away: the continuation of both actions still draws from the stream of the accepted deal
  const after = fgsDecision(request({
    stacks: [800, 800, 800], depth: 2, hero: 1, hand: 'AA', history: '1', samples: 100, seed: 1,
  }));
  assert.deepEqual([after.accepted, after.attempts], [100, 565]);
  near(after.afterDepth.gain.value, 7.300713243787138, 1e-9);
  near(after.afterDepth.gain.se, 0.8638124710499495, 1e-9);
  assert.deepEqual(out.truncated, { range: [0, 0], policySet: [0, 4] });
  assert.equal(out.solves, 9);
});

test('blind levels: one per hand, the last one repeats; a single level is accepted as an object', () => {
  const L1 = { sb: 1, bb: 2, ante: 0 };
  const L2 = { sb: 2, bb: 4, ante: 0 };
  const run = (blinds) => fgs(request({
    stacks: [20, 20], prizes: [100], blinds, depth: 3, samples: 100, maxSolves: 10, seed: 1,
  }));
  const two = run([L1, L2]);
  near(two.values[0].value, 46.00000000000002, 1e-9);
  near(two.values[0].se, 4.200018037479304, 1e-9);
  assert.equal(two.solves, 8);
  assert.deepEqual(run([L1, L2, L2]), two, 'the last level repeats (it does not wrap round)');
  assert.notDeepEqual(run([L1, L2, L1]).values, two.values);
  assert.deepEqual(run(L1), run([L1]));
});

test('the diagnostics of a thrown-away deal are not counted even when it passed a node the pot cap removed (forced all-in seats)', () => {
  const out = fgsDecision(request({
    stacks: [1, 10, 10, 1], prizes: [50, 30, 20], blinds: { sb: 2, bb: 4, ante: 0 }, button: 1, hero: 2, hand: 'AA', history: '01', samples: 100, maxSolves: 1, seed: 1,
  }));
  assert.deepEqual([out.accepted, out.attempts, out.outsideModel], [100, 186, 0.6666666666666666]);
});

test('the first hand has to be inside the range of the policy; a later hand outside it is counted and ends there', () => {
  refuses(() => fgs(request({ stacks: [3000, 3000, 3000] })), 'FGS_OUT_OF_RANGE'); // second stack 30 BB
  refuses(() => fgs(request({ stacks: [200000, 100, 200] })), 'FGS_OUT_OF_RANGE'); // 2000 BB
  const wide = fgs(request({ stacks: [20000, 500, 500], samples: 100 })); // 200 BB against two short stacks is inside
  assert.equal(wide.truncated.range[0], 0);
  const out = fgs(request({ stacks: [2500, 2500, 100], depth: 3, samples: 200 })); // second stack exactly 25 BB
  assert.deepEqual(out.truncated.range, [0, 0, 47]);
  near(out.values.reduce((s, v) => s + v.value, 0), 100, 1e-9);
  for (const stacks of [[3000, 3000, 3000], [200000, 100, 200], [100001, 1000]]) {
    refuses(() => fgsDecision(request({
      stacks, prizes: stacks.length === 2 ? [1] : [50, 30, 20], hero: 0, hand: 'AA', history: '',
    })), 'FGS_OUT_OF_RANGE'); // a stack over 1000 BB is out of range, not a spec the game refuses
  }
});

test('a decision: all in against fold for the hero, after the seats before it acted, paired on the same deals', () => {
  const heads = (extra) => fgsDecision(request({
    stacks: [1000, 1000], prizes: [1], samples: 400, ...extra,
  }));
  const strong = heads({ hero: 1, hand: 'AA', history: '1' });
  const weak = heads({ hero: 1, hand: '72o', history: '1' });
  assert.ok(strong.afterOneHand.gain.value > 4 * strong.afterOneHand.gain.se, 'calling a shove with aces');
  assert.ok(weak.afterOneHand.gain.value < -4 * weak.afterOneHand.gain.se, 'calling a shove with 72o');
  assert.deepEqual(strong.afterDepth, strong.afterOneHand, 'depth 1: the two readings are the same');
  assert.equal(strong.hand, 'AA');
  assert.equal(strong.hero, 1);
  assert.ok(strong.accepted >= 30 && strong.accepted <= strong.attempts);
  const first = heads({ hero: 0, hand: 'AA', history: '' });
  assert.ok(first.afterOneHand.gain.value > 0);
  assert.equal(first.accepted, 400); // nobody acts before the small blind: no deal is thrown away
  // the paired difference is tighter than the two values taken apart
  const { fold, shove, gain } = strong.afterOneHand;
  assert.ok(gain.se <= Math.hypot(fold.se, shove.se) + 1e-15, 'paired');
  near(gain.value, shove.value - fold.value, 1e-12);
  // the same request gives the same bytes
  assert.deepEqual(heads({ hero: 1, hand: 'AA', history: '1' }), strong);
  assert.notDeepEqual(heads({ hero: 1, hand: 'AA', history: '1', seed: 12 }).afterOneHand, strong.afterOneHand);
});

test('a decision deeper than one hand follows both actions through the same later draws', () => {
  const out = fgsDecision(request({
    stacks: [800, 800, 800], depth: 2, hero: 0, hand: 'AKs', history: '', samples: 600, seed: 1,
  }));
  assert.equal(out.depth, 2);
  assert.ok(Number.isFinite(out.afterDepth.gain.value) && out.afterDepth.gain.se >= 0);
  const { fold, shove, gain } = out.afterDepth;
  near(gain.value, shove.value - fold.value, 1e-9);
  assert.equal(out.truncated.policySet.length, 2);
  // the same cards come after both actions, so the difference varies less than the two values taken apart (about 0.75 of it;
  // another draw after the shove would give 1)
  assert.ok(gain.se < 0.9 * Math.hypot(fold.se, shove.se), `paired ${gain.se} vs ${Math.hypot(fold.se, shove.se)}`);
});

test('a history the policy never plays, or one with no decision for the hero, is refused', () => {
  const four = (extra) => fgsDecision(request({
    stacks: [2400, 600, 600, 600], button: 3, samples: 100, ...extra,
  }));
  // UTG is seat 2: the pot cap of the policy (two seats at most) folds the third seat in, so three shoves never happen
  refuses(() => four({ hero: 1, hand: 'AA', history: '111' }), 'FGS_HISTORY_UNREACHED');
  refuses(() => four({ hero: 1, hand: 'AA', history: '000' }), 'FGS_INVALID');
  refuses(() => fgsDecision(request({
    stacks: [1000, 1000], prizes: [1], hero: 1, hand: 'AA', history: '0',
  })), 'FGS_INVALID'); // the small blind folded: the big blind has nothing to decide
  const ok = four({ hero: 3, hand: 'AA', history: '1' });
  assert.ok(ok.accepted >= 30);
  // a rare history: the scoring phase alone decides (30 accepted deals in 20,000 attempts; the pilot only solves states)
  const rare = { stacks: [2400, 2400, 2400, 2400], hero: 1, hand: '72o', history: '11' };
  const counts = new Map([[11, 41], [12, 35], [13, 33], [17, 45]]);
  for (const seed of [11, 12, 13, 14, 15, 16, 17, 18]) {
    if (counts.has(seed)) {
      const out = fgsDecision(request({ ...rare, samples: 100, seed }));
      assert.deepEqual([out.accepted, out.attempts], [counts.get(seed), 20000], `seed ${seed}`);
    } else {
      assert.throws(() => fgsDecision(request({ ...rare, samples: 100, seed })), (error) => error instanceof FgsError && error.code === 'FGS_HISTORY_UNREACHED' && /only \d+ of 20000 deals/.test(error.message), `seed ${seed}`);
    }
  }
  const found = fgsDecision(request({ ...four0(), hero: 0, hand: '72o', history: '11', samples: 300 }));
  assert.deepEqual([found.accepted, found.attempts], [285, 60000]);
  // the deals thrown away leave no trace in the diagnostics: only the accepted ones are counted
  assert.equal(found.outsideModel, 0.5);
  const counted = fgsDecision(request({
    stacks: [600, 600, 600, 600], button: 1, hero: 1, hand: '72o', history: '1', samples: 100, seed: 1,
  }));
  assert.deepEqual([counted.accepted, counted.attempts, counted.outsideModel], [100, 307, 0.26]);
});

test('fixed vectors: the estimate of a request does not move with the Node, the platform or the order of the tests', () => {
  const three = fgs(request({ samples: 200, seed: 7 }));
  const values = [34.0788981717897, 33.23384763884768, 32.687254189362676];
  const errors = [0.10610986579299085, 0.3024116916378646, 0.3108616614361928];
  three.values.forEach((v, k) => { near(v.value, values[k], 1e-9, `value ${k}`); near(v.se, errors[k], 1e-9, `se ${k}`); });
  const four = fgs(request({
    stacks: [1500, 1200, 900, 600], button: 1, depth: 2, samples: 200, seed: 9, blinds: [{ sb: 50, bb: 100, ante: 0 }, { sb: 75, bb: 150, ante: 0 }],
  }));
  [30.560738978183824, 29.501743078657412, 24.482276771179837, 15.455241171978905].forEach((v, k) => near(four.values[k].value, v, 1e-9, `4 seats, value ${k}`));
  assert.equal(four.solves, 18);
  assert.deepEqual(four.truncated, { range: [0, 0], policySet: [0, 0] });
  const one = fgsDecision(request({
    stacks: [1000, 1000], prizes: [1], samples: 300, seed: 3, hero: 1, hand: 'AA', history: '1',
  }));
  assert.deepEqual([one.afterOneHand.fold.value, one.afterOneHand.fold.se], [0.45, 0]);
  near(one.afterOneHand.shove.value, 0.8516666666666666, 1e-12);
  near(one.afterOneHand.gain.se, 0.02035065146957148, 1e-12);
  assert.deepEqual([one.accepted, one.attempts], [300, 559]);
  assert.equal(HAND_CLASSES.length, 169);
});
