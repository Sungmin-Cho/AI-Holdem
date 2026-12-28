// What is still played for in a tournament hand, and what a loss in the solved game's money is of the whole prize pool
// (#545 PR-C; training/solver/analysis-prizes.js), with the one form of a payout list that two solver inputs take for it
// (`contested`: training/solver/spot.js, training/pushfold/pf-lab-job.js).
import crypto from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newDeck } from '../engine/cards.js';
import { applyAction, createGame, legalFor, startHand } from '../engine/hand.js';
import { positionsOf } from '../engine/positions.js';
import { PAYOUT_PRESETS, remainingPrizes } from '../shared/payouts.js';
import { createPushFoldJob, validatePushFoldRequest } from '../training/pushfold/pf-lab-job.js';
import { preflopOrder, prizeLoss, prizeRequest, prizeSpec, prizesOf } from '../training/solver/analysis-prizes.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { presetSpot } from '../training/solver/presets.js';
import { SOLVED_STREETS, normalizeSpec, normalizeSpotFields, specDigest } from '../training/solver/spot.js';
import { readPushFoldTables } from '../tools/pushfold-tables.js';
import { mulberry32 } from './helpers/fixtures.js';
import { prizeValues } from './helpers/icm-oracle.mjs';
import { chartOf } from './helpers/solver-kernel-fixtures.mjs';

const SNG = PAYOUT_PRESETS['sng-50-30-20'];
const FT = PAYOUT_PRESETS['mtt-ft-9'];
const ODD = [7500, 1250, 1250];

// ---- what is still played for --------------------------------------------------------------------------------------

test('prizesOf says of every structure and table what is contested, and which game that is', () => {
  const rows = [
    [[10000], 2, 'winner-take-all', 10000, [10000]], [[10000], 9, 'winner-take-all', 10000, [10000]],
    // Up to the bubble the whole pool is contested, as it stands.
    [SNG, 6, 'icm', 10000, [5000, 3000, 2000]], [SNG, 4, 'icm', 10000, [5000, 3000, 2000]],
    [SNG, 3, 'icm', 4000, [3000, 1000]], [SNG, 2, 'linear', 2000, [2000]],
    [FT, 9, 'icm', 6670, [2430, 1480, 980, 680, 480, 330, 210, 80]], [FT, 3, 'icm', 1950, [1450, 500]], [FT, 2, 'linear', 950, [950]],
    // The lower places pay the same: with those two left out of what is contested only the first is worth more.
    [[6000, 2000, 2000], 4, 'icm', 10000, [6000, 2000, 2000]], [[6000, 2000, 2000], 3, 'linear', 4000, [4000]], [[6000, 2000, 2000], 2, 'linear', 4000, [4000]],
    [[5000, 5000], 3, 'icm', 10000, [5000, 5000]], [[5000, 5000], 2, 'flat', 0, []], [[2500, 2500, 2500, 2500], 3, 'flat', 0, []],
    [[4000, 3000, 3000], 2, 'linear', 1000, [1000]], [ODD, 3, 'linear', 6250, [6250]], [[5001, 4999], 2, 'linear', 2, [2]],
  ];
  for (const [shares, alive, basis, contested, rest] of rows) assert.deepEqual(prizesOf(shares, alive), { basis, contested, rest }, `${shares} ${alive}`);
  assert.notEqual(prizesOf([10000], 2).rest, prizesOf([10000], 2).rest, 'a list of its own');
});

test('taking what is certain out of the prizes changes no seat\'s equity but by that share', () => {
  let state = 7;
  const next = (n) => { state = (state * 48271) % 2147483647; return state % n; };
  let kinds = new Set();
  for (let k = 0; k < 400; k += 1) {
    const alive = 2 + next(6);
    const places = 1 + next(alive + 1);
    // A payout list of `places` parts of 10000, none more than the one above it.
    const parts = Array.from({ length: places }, () => 1 + next(6)).sort((a, b) => b - a);
    const all = parts.reduce((a, b) => a + b, 0);
    const shares = parts.map((part) => Math.floor((part * 10000) / all));
    shares[0] += 10000 - shares.reduce((a, b) => a + b, 0);
    const { basis, contested, rest } = prizesOf(shares, alive);
    kinds.add(basis);
    assert.equal(rest.reduce((a, b) => a + b, 0), contested);
    const left = remainingPrizes({ shares }, alive);
    const low = left[alive - 1];
    const stacks = Array.from({ length: alive }, () => 1 + next(40));
    if (next(3) === 0) stacks[next(alive)] = 0;
    const whole = prizeValues(stacks, left);
    const part = prizeValues(stacks, [...rest, ...new Array(alive - rest.length).fill(0)]);
    whole.forEach((value, seat) => assert.ok(Math.abs(value - low - part[seat]) < 1e-9, `${shares} ${stacks}`));
    // Where only the first place is worth more, a change of equity is a change of the share of the chips.
    if (basis === 'linear') {
      const chips = stacks.reduce((a, b) => a + b, 0);
      part.forEach((value, seat) => assert.ok(Math.abs(value - (contested * stacks[seat]) / chips) < 1e-9));
    }
    if (basis === 'flat') assert.ok(part.every((value) => value === 0));
    if (basis === 'icm') assert.ok(alive >= 3 && rest.length >= 2);
  }
  assert.deepEqual([...kinds].sort(), ['flat', 'icm', 'linear', 'winner-take-all']);
});

test('prizesOf takes no other table and no other list', () => {
  for (const [shares, alive] of [[SNG, 1], [SNG, 10], [SNG, 2.5], [SNG, '3'], [[], 3], [null, 3]]) assert.throws(() => prizesOf(shares, alive), TypeError, `${shares} ${alive}`);
});

// ---- the loss of the whole pool --------------------------------------------------------------------------------------

const milli = (bb) => Math.round(bb * 1000) / 1000;
test('a loss is said of the whole pool from the unrounded one, and rounded once', () => {
  // 1.75274 of what is contested (62.5%): 1.095, and not the 1.096 of 1.753.
  assert.equal(milli(prizeLoss(1.75274, prizesOf(ODD, 3))), 1.095);
  assert.equal(milli(milli(1.75274) * 0.625), 1.096);
  // 2.75 BB at 25%: a half way that only the exact number keeps.
  assert.equal(milli(prizeLoss(2.75, { basis: 'icm', contested: 2500, rest: [2000, 500] })), 0.688);
  // A game for the whole pool is its own: not a bit is changed. (Ten thousand times the first, over ten thousand, is another number.)
  for (const gap of [1.75274, 3.313, 0.1 + 0.2, 1e-9]) {
    assert.ok(Object.is(prizeLoss(gap, prizesOf([10000], 2)), gap));
    assert.ok(Object.is(prizeLoss(gap, prizesOf(SNG, 5)), gap));
  }
  assert.equal(prizeLoss(4, prizesOf([5000, 5000], 2)), 0);
  assert.equal(prizeLoss(0, prizesOf(SNG, 3)), 0);
});
test('a loss that is no number is an error, never a loss of nothing', () => {
  for (const gap of [undefined, null, NaN, Infinity, '1']) for (const prizes of [prizesOf([10000], 2), prizesOf(SNG, 3), prizesOf([5000, 5000], 2)]) {
    assert.throws(() => prizeLoss(gap, prizes), (error) => error.code === 'LAB_FAILED', `${gap} ${prizes.basis}`);
  }
});

// ---- the table -------------------------------------------------------------------------------------------------------

test('the seats are in the order they act before the flop, whatever order the record names them in', () => {
  const random = mulberry32(17);
  for (let seats = 2; seats <= 9; seats += 1) for (let k = 0; k < 12; k += 1) {
    const { state } = startHand(createGame({ aiCount: seats - 1, startStack: 5000, button: k % seats, blinds0: [25, 50] }), { deck: newDeck() });
    const labels = positionsOf(state);
    // As the engine asks them: everybody calls, and the big blind checks.
    const asked = [];
    for (let now = state; now.hand.street === 'preflop' && asked.length < seats;) {
      const legal = legalFor(now);
      asked.push(legal.toAct);
      now = applyAction(now, legal.toAct, legal.canCheck ? 'check' : 'call').state;
    }
    const names = Object.keys(labels).map((pid) => [random(), pid]).sort(([a], [b]) => a - b).map(([, pid]) => pid);
    // One that is out of the tournament has a label still, and no stack.
    const positions = { gone: 'UTG', ...Object.fromEntries(names.map((pid) => [pid, labels[pid]])) };
    assert.deepEqual(preflopOrder({ positions, startStacks: Object.fromEntries([...names].reverse().map((pid) => [pid, 5000])) }), asked, `${seats} seats`);
  }
});

// ---- the form a spot takes -------------------------------------------------------------------------------------------

const invalidSpec = (error) => error.code === 'SOLVER_SPEC_INVALID';
const chipSpec = normalizeSpec(presetSpot({ seated: 6, potType: 'srp', opener: 'CO', defender: 'BTN', street: 'turn', flopLine: 'bet33-call', board: ['Qs', '8d', '3c', '7h'], tree: 'light', depth: 20 }, chartOf).spec);
const TABLE = { stacks: [chipSpec.stack + 3, 12.5, chipSpec.stack], seats: [2, 0] };
const withUtility = (fields) => ({ ...chipSpec, utility: { kind: 'icm', stacks: TABLE.stacks, seats: TABLE.seats, ...fields } });

test('a spot may name what is contested, and it stays in its normal form', () => {
  const utility = { payouts: [3000, 1000], contested: 4000 };
  const spec = normalizeSpec(withUtility(utility));
  assert.deepEqual(spec.utility, { kind: 'icm', stacks: TABLE.stacks, payouts: [3000, 1000], seats: [2, 0], contested: 4000 });
  assert.deepEqual(Object.keys(spec.utility), ['kind', 'stacks', 'payouts', 'seats', 'contested']);
  // Through the kernel's description and back it is the same spot; a place that pays nothing is no other game.
  const { rootState: _rootState, ...described } = JSON.parse(prepareKernelSpot(spec, { maxBytes: Infinity }).description);
  assert.deepEqual(normalizeSpotFields(described, SOLVED_STREETS), spec);
  assert.equal(specDigest(normalizeSpec(withUtility({ payouts: [3000, 1000, 0], contested: 4000 }))), specDigest(spec));
  assert.notEqual(specDigest(normalizeSpec(withUtility({ payouts: [6000, 4000] }))), specDigest(spec));
  // Without it nothing is new: the key is not there and the prizes are the whole pool's.
  assert.deepEqual(Object.keys(normalizeSpec(withUtility({ payouts: [6000, 4000] })).utility), ['kind', 'stacks', 'payouts', 'seats']);
  assert.throws(() => normalizeSpec(withUtility({ payouts: [3000, 1000] })), invalidSpec);
});
test('a spot refuses every other thing to be contested', () => {
  for (const [payouts, contested] of [[[3000, 1000], 0], [[6000, 4000], 10000], [[3000, 1000], 4000.5], [[3000, 1000], '4000'], [[3000, 1000], null], [[3000, 1000], 4001], [[3000, 1000], 3999],
    [[4000], 4000], [[4000, 0], 4000], [[1000, 3000], 4000], [[6000, 4000], -10000], [[6001, 4000], 10001], [[2000, 1999.5], 3999.5], [[4000, -1], 3999]]) {
    assert.throws(() => normalizeSpec(withUtility({ payouts, contested })), invalidSpec, `${payouts} of ${contested}`);
  }
  assert.throws(() => normalizeSpec(withUtility({ payouts: [3000, 1000], contested: 4000, contestedBy: 3 })), invalidSpec);
});
// Preset tournament spots as they were made before a spot could name what is contested: their normal form, digest
// and kernel description. (Chip spots are pinned in solver-icm-spot.test.js.)
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const STACKS = [30, 25, 20, 10, 15, 12];
const PRESETS = {
  river: { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light', depth: 10, icm: { stacks: STACKS, payouts: 'sng-50-30-20' } },
  turn: { seated: 6, potType: 'srp', opener: 'CO', defender: 'BTN', street: 'turn', flopLine: 'bet33-call', board: ['Qs', '8d', '3c', '7h'], tree: 'standard', depth: 10, ante: 'bb', icm: { stacks: STACKS, payouts: [6000, 4000] } },
  flop: { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'flop', board: ['Ks', '9d', '4c'], tree: 'light', depth: 10, icm: { stacks: STACKS, payouts: 'sng-50-30-20' } },
};
const PRESET_PINS = {
  river: { spec: '7d2f02e44fb90b95152ce27bb2089976626d4c2c37c6aef958a182d06597484a', digest: '82a1a0c7884a2dd391a6cbfe2826040cd26595fe1f7454940760565c6f0370a9',
    description: 'acee44860a8728e52b144a1e6cf155e41ee8b48e8dee3eb6a1b373b7ee523ee8' },
  turn: { spec: '5101202a3d70f201874d51563b11fa6ffd486ab2c94281c254999991694203f0', digest: '2eb6f1312db40209834601a19658359a3b95c459efd7bf3bc19db58481cce4a2',
    description: '8b64cad000e6735d88b9e93066e2635333a12d44b4902ac1287e9b42a7856c8b' },
  flop: { spec: 'dd4324dd64671eb83d3b7b2ae3c8c56a6f8692a97ea422e2c5b9143639b5ce7d', digest: '5402f359226560850d9431292566247cf793ea1e5cd4b9c75e521146819cb4ee',
    description: 'b4c69efa0f151c0d12855b031bfc1537836eb0b6b339f492e91b0338f099ed07' },
};
test('the tournament spots of a preset are what they were, byte for byte', () => {
  for (const [name, input] of Object.entries(PRESETS)) {
    const spec = normalizeSpec(presetSpot(input, chartOf).spec);
    assert.deepEqual({ spec: sha(JSON.stringify(spec)), digest: specDigest(spec), description: sha(prepareKernelSpot(spec, { maxBytes: Infinity }).description) }, PRESET_PINS[name], name);
  }
});

test('prizeSpec makes the spot of the prizes that are left, or says that there is none', () => {
  const before = structuredClone(chipSpec);
  const bubble = prizeSpec(chipSpec, TABLE, prizesOf(SNG, 4));
  assert.deepEqual(bubble, normalizeSpec(withUtility({ payouts: [5000, 3000, 2000] })), 'the whole pool has no such field');
  const paid = prizeSpec(chipSpec, TABLE, prizesOf(SNG, 3));
  assert.deepEqual(paid, normalizeSpec(withUtility({ payouts: [3000, 1000], contested: 4000 })));
  assert.deepEqual(chipSpec, before);
  const { utility: _utility, ...rest } = paid;
  assert.deepEqual(rest, chipSpec, 'it is the very spot that is solved in chips');
  // A seat out of the hand with next to nothing left, and one that is too deep.
  assert.notEqual(prizeSpec(chipSpec, { ...TABLE, stacks: [TABLE.stacks[0], 0.01, TABLE.stacks[2]] }, prizesOf(SNG, 3)), null);
  assert.equal(prizeSpec(chipSpec, { ...TABLE, stacks: [TABLE.stacks[0], 0.009, TABLE.stacks[2]] }, prizesOf(SNG, 3)), null);
  assert.equal(prizeSpec(chipSpec, { ...TABLE, stacks: [TABLE.stacks[0], 2000.5, TABLE.stacks[2]] }, prizesOf(SNG, 3)), null);
});

// ---- the form a push/fold request takes --------------------------------------------------------------------------------

const invalidRequest = (error) => error.code === 'PFLAB_INVALID';
const REQUEST = Object.freeze({ seats: 3, stacksBb: [8, 10, 12.5], ante: true, payouts: null });
test('a push/fold request may name what is contested', () => {
  assert.deepEqual(validatePushFoldRequest({ ...REQUEST, payouts: [3000, 1000], contested: 4000 }),
    { seats: 3, stacks: [800, 1000, 1250], ante: true, utility: { kind: 'icm', prizes: [3000, 1000] }, contested: 4000 });
  assert.deepEqual(Object.keys(validatePushFoldRequest({ ...REQUEST, payouts: [6000, 4000] })), ['seats', 'stacks', 'ante', 'utility']);
  for (const [payouts, contested] of [[[3000, 1000], 0], [[6000, 4000], 10000], [[3000, 1000], 4000.5], [[3000, 1000], '4000'], [[3000, 1000], null], [[3000, 1000], 4001],
    [[4000], 4000], [[4000, 0], 4000], [[3000, 1000, 0], 4000], [[1000, 3000], 4000], [[2000, 1000, 500, 500], 4000], [[2000, 1999.5], 3999.5], [null, 4000], ['sng-50-30-20', 4000],
    [{ presetId: 'custom', shares: [3000, 1000] }, 4000], [[4001, -1], 4000]]) {
    assert.throws(() => validatePushFoldRequest({ ...REQUEST, payouts, contested }), invalidRequest, `${JSON.stringify(payouts)} of ${contested}`);
  }
  assert.throws(() => validatePushFoldRequest({ ...REQUEST, payouts: [3000, 1000] }), invalidRequest);
  // (A list with a hole is no list of prizes.)
  const holed = [3000, 1000]; delete holed[1];
  assert.throws(() => validatePushFoldRequest({ ...REQUEST, payouts: holed, contested: 3000 }), invalidRequest);
});
test('prizeRequest names the prizes that are left, and what is contested only where that is not the whole pool', () => {
  assert.deepEqual(prizeRequest(REQUEST, prizesOf(SNG, 4)), { ...REQUEST, payouts: [5000, 3000, 2000] });
  assert.deepEqual(prizeRequest(REQUEST, prizesOf(SNG, 3)), { ...REQUEST, payouts: [3000, 1000], contested: 4000 });
  assert.equal(REQUEST.payouts, null);
});

// Heads-up solves of the lab as they were before (every request without what is contested): the normalized request, the
// result a page gets and both grids. (Three seats: lab-analysis-pushfold-real.test.js.)
const SOLVES = {
  chip: [{ seats: 2, stacksBb: [7.26, 22.74], ante: false, payouts: null }, '8cd463972b5efdc5c570f743236e4fb6569493117afe52dc7af6b867209a9001'],
  ante: [{ seats: 2, stacksBb: [10, 12.5], ante: true, payouts: [10000] }, '11a54990483bd680252130d30451ce1ccc7874c0a87adf212c056a968a0ef63e'],
  icm: [{ seats: 2, stacksBb: [10, 12.5], ante: true, payouts: [6500, 3500] }, 'e4a14acc1d7599eeba5e745aecc80d98508a08248173a86734b8fcee7ee69f82'],
};
const solved = (request) => { const job = createPushFoldJob(request, readPushFoldTables()); while (job.progress().phase === 'running') job.advance({ budgetMs: 1000 }); return job; };
const gridsOf = (job) => job.result().nodes.map(({ key }) => job.grid(key));
test('a push/fold solve whose request names nothing contested is what it was, byte for byte', () => {
  for (const [name, [request, pin]] of Object.entries(SOLVES)) {
    const job = solved(request);
    assert.equal(sha(JSON.stringify([validatePushFoldRequest(request), job.result(), gridsOf(job)])), pin, name);
  }
});
test('a push/fold solve of what is contested says so, and the unit of the prizes changes nothing', () => {
  const request = { seats: 2, stacksBb: [10, 12.5], ante: true, payouts: [1300, 700], contested: 2000 };
  const job = solved(request);
  assert.deepEqual(job.result().request, request);
  // The very same shares in units twice as fine: to the last bit. The whole pool's 65/35: the same game to rounding.
  const twice = solved({ ...request, payouts: [2600, 1400], contested: 4000 });
  assert.deepEqual([twice.result().gains, gridsOf(twice)], [job.result().gains, gridsOf(job)]);
  const whole = solved(SOLVES.icm[0]);
  const flat = (one) => gridsOf(one).flatMap(({ rows }) => rows.flat().map(({ p }) => p));
  flat(whole).forEach((p, k) => assert.ok(Math.abs(p - flat(job)[k]) < 1e-9));
});
