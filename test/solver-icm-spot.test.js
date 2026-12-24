// A tournament spot and the turn's and river's new inputs (#445 PR-C): what a preset spot is made of with a starting
// depth, a big-blind ante and every seat's stack with the payouts, what is refused and why, and which utility the kernel
// solves a spot with. The pots and stacks below are written out by hand from the chart's sizes.
import crypto from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SIZES_V3 } from '../training/ranges/charts-v3.js';
import { icmModel, icmTable } from '../training/solver/icm-table.js';
import { createSolver } from '../training/solver/cfr.js';
import { createLocalSolver, createSplitSolver, planSplit, sameThreadTransport } from '../training/solver/kernel-split.js';
import { createPart } from '../training/solver/kernel.js';
import { lazyTree, prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { createKernelView } from '../training/solver/kernel-view.js';
import { createSolution } from '../training/solver/solution.js';
import { checkUtility, chipUtility, generalUtility, spotUtility } from '../training/solver/kernel-utility.js';
import { presetOptions, presetSpot, STREET_DEPTHS } from '../training/solver/presets.js';
import { normalizeSpec, prepareSpot, specDigest } from '../training/solver/spot.js';
import { createWorkerSolver } from '../tools/solver-workers.js';
import { CHIP, chartOf, utilityTable } from './helpers/solver-kernel-fixtures.mjs';

const OPEN = SIZES_V3.openBb;
const THREE_BET = SIZES_V3.threeBetBb;
const round4 = (value) => Math.round(value * 10000) / 10000;
const refused = (run, code, reason) => {
  try { run(); } catch (error) {
    assert.equal(error.code, code, error.message);
    assert.equal(error.reason, reason, error.message);
    return;
  }
  assert.fail(`not refused (${code} ${reason})`);
};

const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' };
const TURN = { seated: 6, potType: 'srp', opener: 'CO', defender: 'BTN', street: 'turn', flopLine: 'bet33-call', board: ['Qs', '8d', '3c', '7h'], tree: 'light' };
// Six seats in the preflop order: UTG, HJ, CO, BTN, SB, BB.
const STACKS = [30, 25, 20, 10, 15, 12];

// Chip spots as the main branch before this change made them (8c36097): the hashes of their normal form, their digest,
// their kernel description and their preset context.
const BEFORE = {
  river: { spec: '8880bf71415dc8679b051c510c008f05c09bc917b9964f26f82a71b52b24590f', digest: 'a8fbbebe4a4aa69706b07d87a52a622fb8ac05edc54af51d024c6551432d97e9',
    description: '5ce01f29ceaa5de26f03f94eb0a60b97e7da092b2326e1c1b23ce1f82dd3147f', context: 'b711874f30d27fea920276c686642572536d087fc213201fa0fe90d3e88a7f93' },
  turn: { spec: '9b99d8934278546bd0b6f47cb15685de3ca822a524ca7c3d3c6ff7d571180685', digest: '61b333c3bdbbd0d3243958151cdd1489335baaa2693a371a0ba5a24369d0d9c7',
    description: '513b32d279baf04107209912233b5e35f18f908af49fa9f63bd04a23055d87a3', context: 'b6ecd33617b1b5018f2b15cd577d2daafdbaad9d4407a7ea0fbd46dc96a5ff72' },
  river3bp: { spec: '61b31e3fcb33352613349c115b1f97c9b0606f822b9df4db64fd6c3f5054972d', digest: 'a1780c6e45ffc9eba28c2d9e71ad10e15de28ba570c55d99d401975014d86852',
    description: '51e7beee2a353162e6918b0dbfe7aca8a9e02dfb9441495f37b60ae7835009aa', context: '2169aa384ba799a59c155bc81c89a41eb4b930c92dde357a11fb358a43e81edd' },
  flop: { spec: 'a3dc8ed3b6fdd16a2928f84d71c064fa43279feb32a15d59d599d18f88f0a69e', digest: '8079da6d7accdc41a1fdcb49105ff3e9561c4cc4525b9c6ff2e5c29be21f54cf',
    description: '86b1a1c1ece46916bd72a5253284c28cc6374c20b78f1ae6f66f32879834f8a2', context: '6a2342d7c3f4443bb10b81caf2e2a377aaee53b81065aec12c2455340f1d8395' },
  flop9: { spec: '08ebe17636d5287244766d610bdc466aab93c0c6996d9962f948534fb4cab62f', digest: '9198e825568064225635333ef2e7deea3631aa04aaf66815ae9358a5e7e39516',
    description: 'e079181c6499e81b9fd2687db6c1e0c70dd44896e6c11eac7f9ec293d61ca654', context: '602ba594a32d5f8fac1c7b87ac0e9945086197aa406e7ced4b96d1c90598605c' },
};
const CHIP_INPUTS = {
  river: RIVER,
  turn: { ...TURN, tree: 'standard' },
  river3bp: { seated: 6, potType: '3bp', opener: 'CO', defender: 'BTN', street: 'river', flopLine: 'bet33-call', turnLine: 'bet75-call', board: ['Qs', '8d', '3c', '7h', '2d'], tree: 'light' },
  flop: { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'flop', board: ['Ks', '9d', '4c'], tree: 'light', depth: 40 },
  flop9: { seated: 9, potType: 'srp', opener: 'UTG', defender: 'BB', street: 'flop', board: ['Ah', '7c', '2d'], tree: 'minimal', depth: 20 },
};

test('chip spots are the spots they were before this change, byte for byte', () => {
  const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
  assert.deepEqual(Object.keys(CHIP_INPUTS), Object.keys(BEFORE));
  for (const [name, input] of Object.entries(CHIP_INPUTS)) {
    const made = presetSpot(input, chartOf);
    const spec = normalizeSpec(made.spec);
    assert.deepEqual({ spec: sha(JSON.stringify(spec)), digest: specDigest(spec), description: sha(prepareKernelSpot(spec, { maxBytes: Infinity }).description), context: sha(JSON.stringify(made.context)) },
      BEFORE[name], name);
  }
});

test('a turn or river spot of 100 big blinds, no ante and chips is what it was, key for key', () => {
  for (const input of [RIVER, TURN, { ...TURN, street: 'river', turnLine: 'bet75-call', board: ['Qs', '8d', '3c', '7h', '2d'] }]) {
    const before = presetSpot(input, chartOf);
    const named = presetSpot({ ...input, depth: 100 }, chartOf);
    assert.equal(JSON.stringify(named.spec), JSON.stringify(before.spec));
    assert.equal(JSON.stringify(named.context), JSON.stringify(before.context));
    assert.deepEqual(Object.keys(before.context), ['origin', 'seated', 'potType', 'positions', 'opener', 'defender', 'aggressor', 'lines', 'tree', 'ranges']);
    assert.equal(normalizeSpec(before.spec).utility, undefined);
  }
  const options = presetOptions();
  assert.deepEqual(options.streetDepths, [5, 10, 20, 40, 60, 100, 150, 200]);
  assert.deepEqual(STREET_DEPTHS, options.streetDepths);
  assert.deepEqual(options.positions[3], ['BTN', 'SB', 'BB']);
  assert.deepEqual(options.positions[6], ['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB']);
  assert.deepEqual(Object.keys(options.positions).map(Number), [3, 4, 5, 6, 7, 8, 9]);
});

test('depth and ante: the pot and the stacks by hand', () => {
  // 150 deep, the button against the big blind: the small blind's half a big blind is dead.
  const deep = presetSpot({ ...RIVER, depth: 150 }, chartOf);
  assert.deepEqual([deep.spec.pot, deep.spec.stack, deep.context.depth, deep.context.ante], [2 * OPEN + 0.5, 150 - OPEN, 150, undefined]);
  // An ante with the big blind in the hand: it pays it beside its blind, from its own stack.
  const inside = presetSpot({ ...RIVER, depth: 20, ante: 'bb' }, chartOf);
  assert.deepEqual([inside.spec.pot, inside.spec.stack, inside.context.ante], [2 * OPEN + 0.5 + 1, 20 - OPEN - 1, 'bb']);
  // With the big blind out of it, both blinds and the ante are dead and both players have the same behind.
  const outside = presetSpot({ ...TURN, depth: 40, ante: 'bb' }, chartOf);
  const flopBet = round4(0.33 * (2 * OPEN + 2.5));
  assert.deepEqual([outside.spec.pot, outside.spec.stack], [round4(2 * OPEN + 2.5 + 2 * flopBet), round4(40 - OPEN - flopBet)]);
  // A three-bet pot: the three-bettor's and the caller's 8.5 each.
  const threeBet = presetSpot({ ...RIVER, potType: '3bp', depth: 60, ante: 'bb' }, chartOf);
  assert.deepEqual([threeBet.spec.pot, threeBet.spec.stack], [2 * THREE_BET + 0.5 + 1, 60 - THREE_BET - 1]);
});

test('a tournament spot: every seat\'s stack behind, the payouts, and the two players among the seats', () => {
  const made = presetSpot({ ...RIVER, depth: 10, ante: 'bb', icm: { stacks: STACKS, payouts: 'sng-50-30-20' } }, chartOf);
  // The button (10) opened to 2.5; the big blind (12) called with its blind in and paid the ante; the small blind (15)
  // folded its half; the others had nothing in.
  assert.deepEqual(made.spec.utility, { kind: 'icm', stacks: [30, 25, 20, 7.5, 14.5, 8.5], payouts: [5000, 3000, 2000], seats: [5, 3] });
  assert.deepEqual([made.spec.pot, made.spec.stack], [6.5, 7.5]);
  assert.deepEqual(made.context.icm, { stacks: STACKS, payouts: { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] }, positions: ['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB'] });
  const spec = normalizeSpec(made.spec);
  assert.deepEqual(spec.utility, made.spec.utility);
  // The bigger stack keeps what can never be put in: the big blind's 8.5 against a stack of 7.5.
  assert.equal(spec.utility.stacks[5] - spec.stack, 1);
  // Bets on earlier streets come off both players.
  const turn = presetSpot({ ...TURN, depth: 20, icm: { stacks: [30, 25, 20, 24, 15, 12], payouts: [5000, 3000, 2000] } }, chartOf);
  const flopBet = round4(0.33 * (2 * OPEN + 1.5));
  assert.deepEqual(turn.spec.utility.stacks, [30, 25, round4(20 - OPEN - flopBet), round4(24 - OPEN - flopBet), 14.5, 11]);
  assert.deepEqual(turn.spec.utility.seats, [2, 3]);
  // Two earlier streets of bets, with the ante and both blinds dead (the big blind folded): by hand, the cutoff (20) and
  // the button (24) each put in 2.5, then 2.475 (a third of 7.5, as 0.33), then 9.3375 (0.75 of 12.45).
  const river = presetSpot({ ...TURN, street: 'river', turnLine: 'bet75-call', board: ['Qs', '8d', '3c', '7h', '2d'], depth: 20, ante: 'bb',
    icm: { stacks: [30, 25, 20, 24, 15, 12], payouts: [5000, 3000, 2000] } }, chartOf);
  assert.deepEqual([river.spec.pot, river.spec.stack, river.spec.utility.stacks, river.spec.utility.seats],
    [31.125, 5.6875, [30, 25, 5.6875, 9.6875, 14.5, 10], [2, 3]]);
  // ... and in a three-bet pot (8.5 each): 6.435 on the flop (0.33 of 19.5), 24.2775 on the turn (0.75 of 32.37).
  const threeBet = presetSpot({ ...TURN, potType: '3bp', street: 'river', turnLine: 'bet75-call', board: ['Qs', '8d', '3c', '7h', '2d'], depth: 60, ante: 'bb',
    icm: { stacks: [70, 65, 60, 64, 15, 12], payouts: [5000, 3000, 2000] } }, chartOf);
  assert.deepEqual([threeBet.spec.pot, threeBet.spec.stack, threeBet.spec.utility.stacks],
    [80.925, 20.7875, [70, 65, 20.7875, 24.7875, 14.5, 10]]);
  assert.deepEqual(normalizeSpec(threeBet.spec).utility, threeBet.spec.utility);
  // A spot in chips, and the same in a tournament, are different spots.
  const chips = normalizeSpec(presetSpot({ ...RIVER, depth: 10, ante: 'bb' }, chartOf).spec);
  assert.notEqual(specDigest(chips), specDigest(spec));
  // ... and so are one geometry in chips and in two payout structures: only the utility tells them apart.
  const { utility: _utility, ...geometry } = spec;
  const variants = [normalizeSpec(geometry), spec, normalizeSpec({ ...spec, utility: { ...spec.utility, payouts: [6000, 4000] } })];
  assert.equal(new Set(variants.map((one) => specDigest(one))).size, 3);
  // (In chips every seat is 10 deep, and the big blind, which paid the ante, has the less behind.)
  assert.deepEqual([chips.pot, chips.stack], [6.5, 10 - OPEN - 1]);
});

test('what a preset refuses, by the rule', () => {
  const icm = (stacks, payouts = 'sng-50-30-20', more = {}) => () => presetSpot({ ...RIVER, depth: 10, icm: { stacks, payouts }, ...more }, chartOf);
  // Depths the street does not offer; an ante that is not the big blind's.
  for (const depth of [0, 30, 250, '100']) refused(() => presetSpot({ ...RIVER, depth }, chartOf), 'SOLVER_SPEC_INVALID', undefined);
  refused(() => presetSpot({ ...RIVER, depth: 150, street: 'flop', board: ['Ks', '9d', '4c'] }, chartOf), 'SOLVER_SPEC_INVALID', undefined);
  refused(() => presetSpot({ ...RIVER, ante: 'sb' }, chartOf), 'SOLVER_SPEC_INVALID', undefined);
  // A depth the earlier betting uses up.
  refused(() => presetSpot({ ...RIVER, depth: 5, flopLine: 'bet75-call', turnLine: 'bet75-call' }, chartOf), 'SOLVER_SPEC_INVALID', 'depth');
  refused(() => presetSpot({ ...RIVER, potType: '3bp', depth: 5 }, chartOf), 'SOLVER_SPEC_INVALID', 'depth');
  // ... or leaves less than the least stack a spot has (2.15 behind for the big blind, then a bet of 2.145).
  const short = { seated: 3, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'bet33-call', board: ['Qs', '8d', '3c', '7h'], tree: 'light',
    depth: 5, ante: 'bb' };
  refused(() => presetSpot({ ...short, icm: { stacks: [5, 10, 5.65], payouts: [6500, 3500] } }, chartOf), 'SOLVER_SPEC_INVALID', 'depth');
  assert.equal(presetSpot({ ...short, icm: { stacks: [5, 10, 5.7], payouts: [6500, 3500] } }, chartOf).spec.stack, 0.055);
  // The stacks: one per seat, each a positive number of big blinds, the smaller of the two players' the depth.
  refused(icm([30, 25, 20, 10, 15]), 'SOLVER_SPEC_INVALID', 'icm-stacks');
  refused(icm([30, 25, 20, 10, 15, 12, 9]), 'SOLVER_SPEC_INVALID', 'icm-stacks');
  refused(icm([30, 25, 0, 10, 15, 12]), 'SOLVER_SPEC_INVALID', 'icm-stacks');
  refused(icm([30, 25, '20', 10, 15, 12]), 'SOLVER_SPEC_INVALID', 'icm-stacks');
  refused(icm([30, 2001, 20, 10, 15, 12]), 'SOLVER_SPEC_INVALID', 'icm-stacks');
  // The bound is of the stack a seat starts with: 2000 is taken, a bit more is not, even when a blind would bring it under.
  assert.deepEqual(icm([30, 25, 20, 10, 15, 2000])().spec.utility.stacks, [30, 25, 20, 7.5, 14.5, 1997.5]);
  refused(icm([30, 25, 20, 10, 15, 2000.0001]), 'SOLVER_SPEC_INVALID', 'icm-stacks');
  refused(icm([30, 25, 20, 11, 15, 12]), 'SOLVER_SPEC_INVALID', 'icm-stacks');
  refused(icm([30, 25, 20, 10, 15, 9]), 'SOLVER_SPEC_INVALID', 'icm-stacks');
  refused(() => presetSpot({ ...RIVER, depth: 10, icm: { stacks: STACKS, payouts: 'sng-50-30-20', more: 1 } }, chartOf), 'SOLVER_SPEC_INVALID', 'icm-stacks');
  refused(() => presetSpot({ ...RIVER, depth: 10, icm: [STACKS] }, chartOf), 'SOLVER_SPEC_INVALID', 'icm-stacks');
  // A seat out of the hand that cannot pay its blind and its ante.
  refused(icm([30, 25, 20, 10, 15, 2], 'sng-50-30-20', { opener: 'CO', defender: 'BTN', ante: 'bb' }), 'SOLVER_SPEC_INVALID', 'icm-stacks');
  refused(icm([30, 25, 20, 10, 0.5, 12], 'sng-50-30-20', { opener: 'CO', defender: 'BTN' }), 'SOLVER_SPEC_INVALID', 'icm-stacks');
  // The payouts: shared/payouts.js's rules, at this table size.
  for (const payouts of [[5000, 3000, 1000], [3000, 5000, 2000], [2000, 2000, 2000, 2000, 1000, 500, 500], 'mtt-ft-9', 'nothing', [5000, 3000, 2000.5]]) {
    refused(icm(STACKS, payouts), 'SOLVER_SPEC_INVALID', 'icm-payouts');
  }
  // Winner-take-all is chip EV: asked for as a tournament, it is refused by name.
  refused(icm(STACKS, 'winner-take-all'), 'SOLVER_SPEC_INVALID', 'icm-chip');
  refused(icm(STACKS, [10000]), 'SOLVER_SPEC_INVALID', 'icm-chip');
});

// A river spot of five seats given as its normal form: the two players are seats 3 and 4.
const flatSpec = (stacks, payouts, seats = [3, 4]) => ({ schemaVersion: 1, street: 'river', board: ['Ks', '9d', '4c', '7h', '2s'], pot: 4,
  stack: Math.min(stacks[seats[0]], stacks[seats[1]]), ranges: [{ AA: 1, '72o': 1 }, { KK: 1, '32o': 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0 },
  line: null, observed: null, utility: { kind: 'icm', stacks, payouts, seats } });

test('a tournament spot\'s normal form: what is refused, and the pot worth nothing to either player', () => {
  const EVEN = [2500, 2500, 2500, 2500];
  // The pot is worth something to both: accepted. Worth next to nothing to the big stack alone, whichever player it is,
  // or to both (every paid place pays the same): refused.
  assert.deepEqual(normalizeSpec(flatSpec([10, 10, 10, 30, 3], EVEN)).utility.seats, [3, 4]);
  for (const [stacks, seats, flat] of [[[10, 10, 10, 2000, 3], [3, 4], [true, false]], [[10, 10, 10, 3, 2000], [3, 4], [false, true]], [[3, 3, 3, 3], [2, 3], [true, true]]]) {
    const potValues = [0, 1].map((p) => icmModel({ pot: 4, utility: { stacks, payouts: EVEN, seats } }).potValue(p, [0, 0]) / 4);
    assert.deepEqual(potValues.map((value) => value < 1e-6), flat, JSON.stringify(potValues));
    refused(() => normalizeSpec(flatSpec(stacks, EVEN, seats)), 'SOLVER_SPEC_INVALID', 'icm-flat');
  }
  // Winner-take-all, and a list that ends in empty places, are the shorter structure (winner-take-all is chips).
  assert.equal(normalizeSpec(flatSpec([10, 10, 10, 30, 3], [10000, 0, 0])).utility, undefined);
  assert.deepEqual(normalizeSpec(flatSpec([10, 10, 10, 30, 3], [6000, 4000, 0])).utility.payouts, [6000, 4000]);
  const bad = (change) => () => normalizeSpec({ ...flatSpec([10, 10, 10, 30, 3], [5000, 3000, 2000]), ...change });
  for (const utility of [
    { kind: 'icm', stacks: [10, 30, 3], payouts: [5000, 5000], seats: [1, 2], more: 1 },
    { kind: 'chip', stacks: [10, 30, 3], payouts: [5000, 5000], seats: [1, 2] },
    { kind: 'icm', stacks: [30, 3], payouts: [10000], seats: [0, 1] },
    { kind: 'icm', stacks: [0.001, 30, 3], payouts: [5000, 5000], seats: [1, 2] },
    { kind: 'icm', stacks: [10, 30, 3], payouts: [5000, 5000], seats: [1, 1] },
    { kind: 'icm', stacks: [10, 30, 3], payouts: [5000, 5000], seats: [1, 3] },
    { kind: 'icm', stacks: [10, 30, 4], payouts: [5000, 5000], seats: [1, 2] },
    { kind: 'icm', stacks: [10, 30, 3], payouts: [4000, 6000], seats: [1, 2] },
    { kind: 'icm', stacks: [10, 30, 3], payouts: [5000, 4000], seats: [1, 2] },
    { kind: 'icm', stacks: [10, 30, 3], payouts: [5000, 3000, 1000, 1000], seats: [1, 2] },
  ]) refused(bad({ utility }), 'SOLVER_SPEC_INVALID', undefined);
});

// The utility a kernel solves a spot with is the spot's own: a tournament spot's ICM, never chips, never a table given.
const KERNEL_RANGES = [{ AA: 1, KQs: 1, '76s': 1, '22': 1 }, { KK: 1, AQo: 1, JTs: 1, '99': 1 }];
const icmTurn = (payouts) => normalizeSpec({ ...presetSpot({ ...TURN, depth: 20, icm: { stacks: [30, 25, 20, 24, 15, 12], payouts } }, chartOf).spec, ranges: KERNEL_RANGES });

test('the kernel solves a tournament spot with its own ICM, on any number of threads', async () => {
  const spec = icmTurn('sng-50-30-20');
  const { utility: _dropped, ...rest } = spec;
  const chipSpec = normalizeSpec(rest);
  const spot = prepareKernelSpot(spec);
  const chipSpot = prepareKernelSpot(chipSpec);
  assert.equal(planSplit(spot, { threads: 2 }).split, true, 'two threads split the turn at the river');
  const own = createLocalSolver({ spot });
  const table = createLocalSolver({ spot, utility: generalUtility(spot, icmTable(spot)) });
  const chips = createLocalSolver({ spot: chipSpot });
  for (const solver of [own, table, chips]) solver.solver.iterate();
  const gains = own.solver.exploitability().gains;
  assert.deepEqual(gains.map(String), table.solver.exploitability().gains.map(String));
  assert.equal(typeof chips.solver.exploitability(), 'number');
  assert.notEqual(gains[0], gains[1]);
  for (const threads of [0, 1, 2]) {
    const solver = await createWorkerSolver({ kernelSpot: spot, threads });
    try {
      await solver.iterate();
      assert.deepEqual((await solver.exploitability()).gains.map(String), gains.map(String), `${threads} threads`);
    } finally { await solver.close(); }
  }
  // Nothing else is taken for it: no table given, no chip EV, no general table of chips, no ICM of other payouts. A copy
  // of its own table is its own.
  const internal = spotUtility(spot);
  assert.throws(() => spotUtility(spot, icmTable(spot)), { code: 'SOLVER_SPEC_INVALID' });
  for (const utility of [chipUtility(spot), generalUtility(spot, utilityTable(spot, CHIP)), generalUtility(spot, icmTable(prepareKernelSpot(icmTurn([6000, 4000]))))]) {
    assert.throws(() => checkUtility(spot, utility), { code: 'SOLVER_SPEC_INVALID' });
    assert.throws(() => createLocalSolver({ spot, utility }), { code: 'SOLVER_SPEC_INVALID' });
  }
  assert.deepEqual(checkUtility(spot, structuredClone(internal)).tables.map((t) => [...t]), internal.tables.map((t) => [...t]));
  await assert.rejects(createWorkerSolver({ kernelSpot: spot, threads: 1, utility: icmTable(spot) }), { code: 'SOLVER_SPEC_INVALID' });
  // A spot in chips may still be given a table of its own.
  const general = createLocalSolver({ spot: chipSpot, utility: generalUtility(chipSpot, icmTable(spot)) });
  general.solver.iterate();
  assert.deepEqual(general.solver.exploitability().gains.map(String), gains.map(String));
});

test('an answer is read only from a solver of the spot\'s own game, with the model of that game', () => {
  // Two tournament spots that differ only in the payouts, and the chip spot of the same geometry.
  const spec = icmTurn('sng-50-30-20');
  const other = icmTurn([6500, 3500]);
  const { utility: _dropped, ...rest } = spec;
  const chips = normalizeSpec(rest);
  const { tree, board, hands } = prepareSpot(spec);
  const model = icmModel(spec);
  const foreign = icmModel(other);
  assert.notEqual(model.key, foreign.key);
  assert.equal(icmModel(structuredClone(spec)).key, model.key, 'the key is the game, not the object');
  // Each part of the game is in the key: the pot, a seat's stack, the payouts, which seats play.
  const out = spec.utility.stacks.findIndex((_, seat) => !spec.utility.seats.includes(seat));
  const others = [{ ...spec, pot: spec.pot + 0.5 }, { ...spec, utility: { ...spec.utility, stacks: spec.utility.stacks.map((value, seat) => (seat === out ? value + 1 : value)) } },
    { ...spec, utility: { ...spec.utility, payouts: [6000, 3000, 1000] } }, { ...spec, utility: { ...spec.utility, seats: [...spec.utility.seats].reverse() } }];
  assert.equal(new Set([model.key, ...others.map((one) => icmModel(one).key)]).size, 5);
  // The model keeps the game it was made of: what becomes of the arrays it was given does not reach it.
  // (Terminals it has not valued yet: a model remembers those it has.)
  const given = structuredClone(spec);
  const kept = icmModel(given);
  given.utility.payouts.splice(0, Infinity, 6500, 3500);
  given.utility.stacks[0] += 5;
  given.utility.seats.reverse();
  assert.equal(kept.key, model.key);
  for (const [type, folder, amount] of [['fold', 0, spec.pot / 2 + 1], ['fold', 1, spec.pot / 2 + 2], ['showdown', null, spec.pot / 2 + 3]]) {
    assert.deepEqual(kept.terminal(type, folder, amount), model.terminal(type, folder, amount), `${type} ${amount}`);
  }
  assert.deepEqual([0, 1].map((p) => kept.potValue(p, [1, 1])), [0, 1].map((p) => model.potValue(p, [1, 1])));
  const valued = createSolver({ tree, board, hands, utility: model });
  assert.equal(valued.utility, model);
  assert.equal(createSolution({ spec, tree, solver: valued, hands, utility: model }).node([]).kind, 'decision');
  // cfr.js: a solver of chips, or of another model object of the same game, beside the spot's model; or another game's
  // model on both sides (the solver and the answer agree, the spot does not); or none.
  for (const [solver, utility] of [[createSolver({ tree, board, hands }), model], [createSolver({ tree, board, hands, utility: icmModel(spec) }), model],
    [createSolver({ tree, board, hands, utility: foreign }), foreign], [createSolver({ tree, board, hands }), null],
    ...others.map((one) => icmModel(one)).map((one) => [createSolver({ tree, board, hands, utility: one }), one])]) {
    assert.throws(() => createSolution({ spec, tree, solver, hands, utility }), { code: 'SOLVER_INTERNAL' });
  }
  // ... and a chip spot is answered with no model at all.
  const chipPrepared = prepareSpot(chips);
  assert.throws(() => createSolution({ spec: chips, tree: chipPrepared.tree, solver: createSolver({ ...chipPrepared, utility: model }), hands: chipPrepared.hands, utility: model }), { code: 'SOLVER_INTERNAL' });
  assert.equal(createSolution({ spec: chips, tree: chipPrepared.tree, solver: createSolver(chipPrepared), hands: chipPrepared.hands }).node([]).kind, 'decision');

  // The kernel: a view of a tournament spot reads that spot's own solve (the kernel's description) with that game's model.
  const spot = prepareKernelSpot(spec);
  const otherSpot = prepareKernelSpot(other);
  const chipSpot = prepareKernelSpot(chips);
  const lazy = lazyTree(spot);
  const own = createLocalSolver({ spot }).solver;
  assert.equal(own.description, spot.description);
  assert.equal(createKernelView({ lazy, kernel: own, spot, utility: model }).view.utility, model);
  for (const [kernel, utility] of [[own, null], [own, foreign], [createLocalSolver({ spot: chipSpot }).solver, model], [createLocalSolver({ spot: otherSpot }).solver, model], [{}, model]]) {
    assert.throws(() => createKernelView({ lazy, kernel, spot, utility }), { code: 'SOLVER_INTERNAL' });
  }
  // A chip spot's view is as it was: no model, whatever the kernel says of itself.
  assert.throws(() => createKernelView({ lazy: lazyTree(chipSpot), kernel: {}, spot: chipSpot, utility: model }), { code: 'SOLVER_INTERNAL' });
  assert.equal(createKernelView({ lazy: lazyTree(chipSpot), kernel: {}, spot: chipSpot }).view.utility, null);
});

test('a part or a split solver of a tournament spot takes only the utility made for that spot', () => {
  const spec = icmTurn('sng-50-30-20');
  const { utility: _dropped, ...rest } = spec;
  const spot = prepareKernelSpot(spec);
  const otherSpot = prepareKernelSpot(icmTurn([6500, 3500]));
  const chipSpot = prepareKernelSpot(normalizeSpec(rest));
  const plan = planSplit(spot, { threads: 0 });
  const entries = plan.entries[0];
  // Its own: made by spotUtility, or checked by checkUtility (from the same table made by hand).
  const own = spotUtility(spot);
  const checked = checkUtility(spot, generalUtility(spot, icmTable(spot)));
  for (const utility of [own, checked]) {
    const upper = createPart({ spot, utility, role: 'upper' });
    const transport = sameThreadTransport({ spot, plan, utility });
    assert.equal(createSplitSolver({ spot, plan, upper, transport, utility }).description, spot.description);
  }
  // Not its own: chip EV (its own chips, or the chip spot's checked table), another payout's ICM table, the same table
  // not made or checked for it.
  for (const [label, utility] of [['chips', chipUtility(spot)], ['the chip spot\'s', checkUtility(chipSpot, chipUtility(chipSpot))], ['another payout\'s', spotUtility(otherSpot)],
    ['unchecked', generalUtility(spot, icmTable(spot))]]) {
    assert.throws(() => createPart({ spot, utility, role: 'upper' }), { code: 'SOLVER_INTERNAL' }, label);
    assert.throws(() => createPart({ spot, utility, role: 'shard', entries }), { code: 'SOLVER_INTERNAL' }, label);
    assert.throws(() => sameThreadTransport({ spot, plan, utility }), { code: 'SOLVER_INTERNAL' }, label);
    const upper = createPart({ spot, utility: own, role: 'upper' });
    const transport = sameThreadTransport({ spot, plan, utility: own });
    assert.throws(() => createSplitSolver({ spot, plan, upper, transport, utility }), { code: 'SOLVER_INTERNAL' }, label);
  }
  // A chip spot's parts take what they took: chip EV, or a general table given.
  const chipPlan = planSplit(chipSpot, { threads: 0 });
  for (const utility of [chipUtility(chipSpot), generalUtility(chipSpot, utilityTable(chipSpot, CHIP))]) {
    const upper = createPart({ spot: chipSpot, utility, role: 'upper' });
    const transport = sameThreadTransport({ spot: chipSpot, plan: chipPlan, utility });
    assert.equal(createSplitSolver({ spot: chipSpot, plan: chipPlan, upper, transport, utility }).description, chipSpot.description);
  }
});

test('a seat, a stack or a share of -0 is written 0: the spot has one normal form and one digest', () => {
  // Three seats (BTN, SB, BB): the button is seat 0.
  const made = presetSpot({ ...RIVER, seated: 3, depth: 10, icm: { stacks: [10, 20, 12], payouts: [6500, 3500] } }, chartOf).spec;
  assert.ok(made.utility.seats.includes(0));
  const signed = normalizeSpec({ ...made, utility: { ...made.utility, seats: made.utility.seats.map((seat) => (seat === 0 ? -0 : seat)), payouts: [6500, 3500, -0] } });
  const plain = normalizeSpec(made);
  assert.equal(JSON.stringify(signed), JSON.stringify(plain));
  assert.equal(specDigest(signed), specDigest(plain));
  // A player all in at the start of the street has a stack of 0, never -0; nor has a spot in chips.
  const { utility: _utility, ...geometry } = plain;
  for (const spec of [{ ...plain, stack: -0, utility: { ...plain.utility, stacks: plain.utility.stacks.map((value, seat) => (plain.utility.seats.includes(seat) && value === plain.stack ? -0 : value)) } },
    { ...geometry, stack: -0 }]) {
    const zero = normalizeSpec(spec);
    assert.ok(Object.is(zero.stack, 0) && (zero.utility?.stacks ?? []).every((value) => !Object.is(value, -0)));
    assert.equal(specDigest(zero), specDigest(normalizeSpec({ ...spec, stack: 0, ...(spec.utility ? { utility: { ...spec.utility, stacks: spec.utility.stacks.map((value) => value + 0) } } : {}) })));
  }
});

