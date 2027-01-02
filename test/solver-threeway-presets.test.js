// The preset spots of three players (training/solver/threeway-presets.js, issue 521): who can be in one, what is in the pot
// and behind, whose range is whose and what it was reweighted by, what is refused and why, and which of them the lab solves.
// The pots and stacks are written out by hand from the chart's raise of 2.5 big blinds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HAND_CLASSES, cardInt } from '../shared/poker-eval.js';
import { PREFLOP_ORDERS_V3 } from '../shared/preflop-key.js';
import { chartForKey } from '../training/ranges/charts-v3.js';
import { reweightRange } from '../training/ranges/coach-estimate.js';
import { STREET_LINES, presetOptions } from '../training/solver/presets.js';
import { rangeFromFrequencies } from '../training/solver/ranges.js';
import * as limits from '../training/solver/threeway-limits.js';
import { editedThreewayContext, threewayPresetKeys, threewayPresetOptions, threewayPresetSpot, threewayTrios } from '../training/solver/threeway-presets.js';
import { normalizeThreewaySpot, prepareThreewaySpot } from '../training/solver/threeway-spot.js';
import { THREEWAY_TREES, threewayShape } from '../training/solver/threeway-tree.js';
import { chartOf } from './helpers/solver-kernel-fixtures.mjs';
import { even } from './helpers/solver-threeway-fixtures.mjs';

const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
const CARDS = { flop: 3, turn: 4, river: 5 };
const LINES = Object.keys(STREET_LINES);
// Six seats, the cutoff raises, the button calls, the big blind calls; the turn after nobody bet the flop.
const BASE = { players: 3, seated: 6, opener: 'CO', caller: 'BTN', street: 'turn', flopLine: 'xx', turnLine: 'xx', tree: 'small', depth: 40 };
const made = (change = {}) => {
  const input = { ...BASE, ...change };
  return threewayPresetSpot({ board: BOARD.slice(0, CARDS[input.street]), ...input }, chartOf);
};
const refused = (change, reason, code = 'SOLVER_SPEC_INVALID') => {
  assert.throws(() => (typeof change === 'function' ? change() : made(change)), (error) => {
    assert.deepEqual([error.code, error.reason], [code, reason], `${JSON.stringify(change)}: ${error.message}`);
    return true;
  });
};
const chart = (key, action) => rangeFromFrequencies(chartForKey(key)[action]);

test('three are a raiser, a caller behind it and the big blind, at every table of three to nine', () => {
  assert.deepEqual(threewayTrios(3), [{ opener: 'BTN', caller: 'SB' }]);
  assert.deepEqual(threewayTrios(4), [{ opener: 'CO', caller: 'BTN' }, { opener: 'CO', caller: 'SB' }, { opener: 'BTN', caller: 'SB' }]);
  assert.deepEqual([3, 4, 5, 6, 7, 8, 9].map((seated) => threewayTrios(seated).length), [1, 3, 6, 10, 15, 21, 28]);
  for (const seated of [2, 10, '6', undefined]) assert.deepEqual(threewayTrios(seated), []);
  const options = threewayPresetOptions();
  assert.deepEqual([options.seated, options.third, options.streets, options.lines], [[3, 4, 5, 6, 7, 8, 9], 'BB', ['flop', 'turn', 'river'], ['xx', 'bet33-call', 'bet75-call']]);
  assert.deepEqual(options.trios[6], threewayTrios(6));
  assert.deepEqual(options.trees, JSON.parse(JSON.stringify(THREEWAY_TREES)));
  assert.deepEqual(options.depths, { flop: [5, 10, 20, 40, 60, 100], turn: [5, 10, 20, 40, 60, 100, 150, 200], river: [5, 10, 20, 40, 60, 100, 150, 200] });
  // What the heads-up lab offers is said as it was: nothing of three players is in it.
  assert.ok(!JSON.stringify(presetOptions()).includes('trios'));
});

test('the pot has the three calls, a folded small blind and the ante, and the players act from the small blind on', () => {
  const amounts = (change) => { const { spec, context } = made(change); return [context.positions, context.aggressor, spec.pot, spec.stacks]; };
  assert.deepEqual(amounts({}), [['BB', 'CO', 'BTN'], 1, 8, [37.5, 37.5, 37.5]]);
  assert.deepEqual(amounts({ ante: 'bb' }), [['BB', 'CO', 'BTN'], 1, 9, [36.5, 37.5, 37.5]]);
  assert.deepEqual(amounts({ opener: 'BTN', caller: 'SB' }), [['SB', 'BB', 'BTN'], 2, 7.5, [37.5, 37.5, 37.5]]);
  assert.deepEqual(amounts({ opener: 'BTN', caller: 'SB', ante: 'bb' }), [['SB', 'BB', 'BTN'], 2, 8.5, [37.5, 36.5, 37.5]]);
  assert.deepEqual(amounts({ street: 'flop', opener: 'UTG', caller: 'HJ', depth: 5 }), [['BB', 'UTG', 'HJ'], 1, 8, [2.5, 2.5, 2.5]]);
  // A third of 8 is 2.64, three times; three quarters of 15.92 are 11.94.
  assert.deepEqual(amounts({ flopLine: 'bet33-call', depth: 100 }), [['BB', 'CO', 'BTN'], 1, 15.92, [94.86, 94.86, 94.86]]);
  assert.deepEqual(amounts({ street: 'river', flopLine: 'bet33-call', turnLine: 'bet75-call', depth: 100 }), [['BB', 'CO', 'BTN'], 1, 51.74, [82.92, 82.92, 82.92]]);
  assert.deepEqual(amounts({ street: 'river', flopLine: 'xx', turnLine: 'bet75-call', depth: 20, ante: 'bb' }), [['BB', 'CO', 'BTN'], 1, 29.25, [9.75, 10.75, 10.75]]);
  // 0.025 big blinds are left: still a spot.
  const { spec } = made({ opener: 'BTN', caller: 'SB', depth: 5, flopLine: 'bet33-call' });
  assert.deepEqual([spec.pot, spec.stacks], [14.925, [0.025, 0.025, 0.025]]);
  assert.deepEqual(prepareThreewaySpot(spec).stacks, even(0.025));
  // The big blind that paid an ante has a big blind less than the others: they leave that much betting out, and it is said.
  assert.deepEqual([{}, { ante: 'bb' }].map((change) => prepareThreewaySpot(made({ street: 'river', ...change }).spec).approximate), [{ sidePot: false }, { sidePot: true }]);
});

test('every range is its own seat\'s, reweighted by what that seat did on the board of then', () => {
  const keys = ['6max-100bb-co-rfi-v3', '6max-100bb-btn-vs-co-open-v3', '6max-100bb-bb-vs-co-open-v3'];
  const [co, btn, bb] = [chart(keys[0], 'raise'), chart(keys[1], 'call'), chart(keys[2], 'call')];
  assert.deepEqual(threewayPresetKeys(BASE), keys);
  assert.deepEqual(made().spotKeys, keys);
  const flop = BOARD.slice(0, 3).map((card) => cardInt(card));
  const turn = BOARD.slice(0, 4).map((card) => cardInt(card));
  const check = (board) => ({ action: 'check', board });
  const bet = (board, share) => ({ action: 'raise', board, share, callAmount: 0 });
  const call = (board, potTotal, callAmount) => ({ action: 'call', board, potTotal, callAmount });
  assert.deepEqual(made({ street: 'flop', depth: 20 }).spec.ranges, [reweightRange(bb, []), reweightRange(co, []), reweightRange(btn, [])]);
  // The big blind checks first; the button calls 2.64 into 10.64, the big blind after it into 13.28. Nobody bets the turn.
  assert.deepEqual(made({ street: 'river', flopLine: 'bet33-call', turnLine: 'xx' }).spec.ranges, [
    reweightRange(bb, [check(flop), call(flop, 8 + 2 * 0.33 * 8, 0.33 * 8), check(turn)]),
    reweightRange(co, [bet(flop, 0.33), check(turn)]),
    reweightRange(btn, [call(flop, 8 + 0.33 * 8, 0.33 * 8), check(turn)]),
  ]);
  // The small blind is before the big blind: it calls first.
  const [open, small, big] = [chart('6max-100bb-btn-rfi-v3', 'raise'), chart('6max-100bb-sb-vs-btn-open-v3', 'call'), chart('6max-100bb-bb-vs-btn-open-v3', 'call')];
  assert.deepEqual(made({ opener: 'BTN', caller: 'SB', flopLine: 'bet75-call' }).spec.ranges, [
    reweightRange(small, [check(flop), call(flop, 7.5 + 5.625, 5.625)]),
    reweightRange(big, [check(flop), call(flop, 7.5 + 2 * 5.625, 5.625)]),
    reweightRange(open, [bet(flop, 0.75)]),
  ]);
  // A third of 14.925 is 4.92525: a chip is no smaller than 0.0001, so 4.9253 goes in; the ranges read the share itself.
  const twice = made({ street: 'river', opener: 'BTN', caller: 'SB', flopLine: 'bet33-call', turnLine: 'bet33-call' });
  assert.deepEqual([twice.context.lines.map((line) => line.bet), twice.spec.pot, twice.spec.stacks], [[2.475, 4.9253], 29.7009, [30.0997, 30.0997, 30.0997]]);
  const third = 0.33 * 14.925;
  assert.notEqual(third, 4.9253);
  assert.deepEqual(twice.spec.ranges, [
    reweightRange(small, [check(flop), call(flop, 7.5 + 2.475, 2.475), check(turn), call(turn, 14.925 + third, third)]),
    reweightRange(big, [check(flop), call(flop, 7.5 + 2 * 2.475, 2.475), check(turn), call(turn, 14.925 + 2 * third, third)]),
    reweightRange(open, [bet(flop, 0.33), bet(turn, 0.33)]),
  ]);
});

test('the context says who is who, where the ranges are from and that one of them is an approximation', () => {
  const { context } = made({ street: 'river', flopLine: 'bet33-call', ante: 'bb', tree: 'medium' });
  assert.deepEqual(context, { origin: 'preset', players: 3, seated: 6, potType: 'srp', positions: ['BB', 'CO', 'BTN'], opener: 'CO', caller: 'BTN', aggressor: 1,
    lines: [{ street: 'flop', line: 'bet33-call', bet: 2.97 }, { street: 'turn', line: 'xx', bet: null }], tree: 'medium', depth: 40, ante: 'bb',
    ranges: { source: 'local-preflop-baseline@3.0.0', method: 'coach-public-action-heuristic', calibrated: false, projected: false, projection: [], heroOutside: false,
      actions: ['overcall', 'raise', 'call'], overcall: 'approximated' } });
  // A range somebody set is not the chart's approximation; another player's edit leaves it one.
  const others = editedThreewayContext(context, [false, true, true]);
  assert.deepEqual(others, { ...context, edited: [false, true, true] });
  const own = editedThreewayContext(context, [true, false, false]);
  assert.deepEqual([own.edited, Object.hasOwn(own.ranges, 'overcall'), own.ranges.source], [[true, false, false], false, context.ranges.source]);
  assert.equal(context.ranges.overcall, 'approximated', 'the preset\'s own context is not changed');
  assert.deepEqual(editedThreewayContext(own, [false, false, false]), { ...context, edited: [false, false, false] }, 'the big blind has the preset\'s range again');
  const small = made({ opener: 'BTN', caller: 'SB' }).context;
  assert.deepEqual(small.ranges.actions, ['call', 'overcall', 'raise']);
  assert.equal(Object.hasOwn(editedThreewayContext(small, [false, true, false]).ranges, 'overcall'), false);
});

test('a tournament spot has every seat\'s stack before and after, and no chip is lost', () => {
  // UTG, HJ, CO, BTN, SB, BB. The small blind folds its half, the big blind pays 2.5 and the ante.
  const stacks = [30, 25, 20, 20, 15, 21];
  const icm = { stacks, payouts: 'sng-50-30-20' };
  const { spec, context } = made({ depth: 20, ante: 'bb', icm });
  assert.deepEqual([spec.pot, spec.stacks], [9, [17.5, 17.5, 17.5]]);
  assert.deepEqual(spec.utility, { kind: 'icm', stacks: [30, 25, 17.5, 17.5, 14.5, 17.5], starts: stacks, payouts: [5000, 3000, 2000], seats: [5, 2, 3] });
  assert.deepEqual(context.icm, { stacks, payouts: { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] }, positions: ['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB'] });
  // A third of 9 is 2.97.
  const later = made({ depth: 20, ante: 'bb', icm, flopLine: 'bet33-call' }).spec;
  assert.deepEqual([later.pot, later.stacks, later.utility.stacks, later.utility.starts], [17.91, [14.53, 14.53, 14.53], [30, 25, 14.53, 14.53, 14.5, 14.53], stacks]);
  // The normal form takes both: it adds the chips up again.
  for (const one of [spec, later]) assert.deepEqual(normalizeThreewaySpot(one).utility.seats, [5, 2, 3]);
  // A stack is a number to the fourth decimal, the depth of the three as well.
  const fine = made({ depth: 20, icm: { ...icm, stacks: [30.00004, 25, 20.00004, 20, 15, 21] } });
  assert.deepEqual([fine.spec.utility.starts, fine.context.icm.stacks], [stacks, stacks]);
  // The depth is the smallest of the three; two small stacks more than a big blind apart make a side pot.
  const trio = (btn, sb, bb, change = {}) => made({ opener: 'BTN', caller: 'SB', depth: 10, icm: { stacks: [30, 25, 20, btn, sb, bb], payouts: 'sng-50-30-20' }, ...change });
  assert.deepEqual(trio(10, 15, 11).spec.stacks, [12.5, 8.5, 7.5]);
  assert.deepEqual(prepareThreewaySpot(trio(10, 15, 11).spec).approximate, { sidePot: true });
  assert.deepEqual(prepareThreewaySpot(trio(10, 15, 11, { ante: 'bb' }).spec).approximate, { sidePot: false });
  refused(() => normalizeThreewaySpot(trio(10, 15, 11.0001).spec), 'side-pot');
  refused(() => trio(11, 15, 11), 'icm-stacks');
  refused(() => trio(9, 15, 11), 'icm-stacks');
  // A folded seat that cannot pay its blind, too few seats, no such payouts, a prize for the winner alone.
  refused({ depth: 20, icm: { ...icm, stacks: [30, 25, 20, 20, 0.5, 21] } }, 'icm-stacks');
  // A hundredth of a big blind is left to it, and is enough; less is not. The same of the three once a bet was called: the big blind
  // has 10.26 less the 2.5, the ante and three quarters of the 9.
  assert.deepEqual(normalizeThreewaySpot(made({ depth: 20, icm: { ...icm, stacks: [30, 25, 20, 20, 0.51, 21] } }).spec).utility.stacks, [30, 25, 17.5, 17.5, 0.01, 18.5]);
  refused({ depth: 20, icm: { ...icm, stacks: [30, 25, 20, 20, 0.5099, 21] } }, 'icm-stacks');
  const called = (bb) => ({ depth: 10, ante: 'bb', flopLine: 'bet75-call', icm: { ...icm, stacks: [30, 25, 10, 10, 8, bb] } });
  assert.deepEqual(normalizeThreewaySpot(made(called(10.26)).spec).stacks, [0.01, 0.75, 0.75]);
  refused(called(10.2599), 'depth');
  refused({ depth: 20, icm: { ...icm, stacks: stacks.slice(1) } }, 'icm-stacks');
  refused({ depth: 20, icm: { ...icm, payouts: 'mtt-ft-9' } }, 'icm-payouts');
  refused({ depth: 20, icm: { ...icm, payouts: 'winner-take-all' } }, 'icm-chip');
});

test('what is no spot of three is refused, with the reason where the lab says more than invalid', () => {
  for (const change of [{ opener: 'BTN', caller: 'CO' }, { caller: 'BB' }, { opener: 'BB', caller: 'SB' }, { caller: 'CO' }, { opener: 'LJ' }, { caller: undefined }, { seated: 2, opener: 'SB', caller: 'BB' },
    { seated: 10 }, { potType: '3bp' }, { flopLine: 'bet50-call' }, { flopLine: undefined }, { street: 'river', turnLine: undefined }, { street: 'river', turnLine: 'toString' }]) refused(change, 'threeway-line');
  // A third of 8 is more than the 2.5 behind; with the ante the big blind has 1.5, and a third of 7.5 is more than that.
  refused({ depth: 5, flopLine: 'bet33-call' }, 'depth');
  refused({ opener: 'BTN', caller: 'SB', depth: 5, ante: 'bb', flopLine: 'bet33-call' }, 'depth');
  for (const change of [{ players: 2 }, { players: undefined }, { players: '3' }, { street: 'preflop' }, { depth: 7 }, { depth: undefined }, { street: 'flop', depth: 150 }, { ante: 'sb' }, { tree: 'light' },
    { tree: undefined }, { tree: 'toString' }, { tree: { bet: [0.5], raise: [], maxRaises: 0 } }, { board: BOARD }, { board: ['Ks', 'Ks', '4c', '7h'] }, { board: ['Ks', 'Xd', '4c', '7h'] }, { board: 'Ks9d4c7h' }]) refused(change, undefined);
  for (const input of [null, [], 'preset', undefined]) refused(() => threewayPresetSpot(input, chartOf), undefined);
  refused(() => threewayPresetSpot({ ...BASE, board: BOARD.slice(0, 4) }, (key) => (key.includes('bb-vs') ? null : chartOf(key))), undefined);
  // Three nines on the board: a big blind that calls with nines alone has no hand.
  const nines = (key) => (key.includes('bb-vs') ? { ...chartOf(key), call: HAND_CLASSES.map((cls) => (cls === '99' ? 1 : 0)) } : chartOf(key));
  assert.deepEqual(Object.keys(threewayPresetSpot({ ...BASE, board: BOARD.slice(0, 4) }, nines).spec.ranges[0]), ['99']);
  refused(() => threewayPresetSpot({ ...BASE, board: ['9s', '9d', '9c', '2h'] }, nines), undefined, 'SOLVER_RANGE_EMPTY');
  // The chart is asked for the three keys, once each, and for nothing when there is no spot.
  const asked = [];
  threewayPresetSpot({ ...BASE, board: BOARD.slice(0, 4) }, (key) => { asked.push(key); return chartOf(key); });
  assert.deepEqual(asked, threewayPresetKeys(BASE));
  refused(() => threewayPresetSpot({ ...BASE, caller: 'BB' }, () => assert.fail('asked')), 'threeway-line');
});

test('every three of every table have a range each, and only a small blind that calls changes the pot', () => {
  let looked = 0;
  for (const seated of [3, 4, 5, 6, 7, 8, 9]) {
    for (const { opener, caller } of threewayTrios(seated)) {
      const { spec, context } = made({ seated, opener, caller, street: 'river', depth: 20 });
      const order = PREFLOP_ORDERS_V3[seated];
      const name = `${seated} ${opener} ${caller}`;
      assert.deepEqual(context.positions, caller === 'SB' ? ['SB', 'BB', opener] : ['BB', opener, caller], name);
      assert.ok(order.indexOf(opener) < order.indexOf(caller), name);
      assert.equal(spec.pot, caller === 'SB' ? 7.5 : 8, name);
      assert.ok(spec.ranges.every((range) => Object.keys(range).length > 0), name);
      assert.equal(normalizeThreewaySpot(spec).kind, 'threeway', name);
      looked += 1;
    }
  }
  assert.equal(looked, 84);
});

/** Whether a spot's tree is of a size that is solved on its street (its ranges, the threads and the memory are not asked about). */
const sized = new Map();
function solvable(street, { pot, stacks }, tree) {
  const stack = Math.min(...stacks);
  const key = `${street} ${pot} ${stack} ${tree}`;
  if (!sized.has(key)) sized.set(key, limits.threewayHands({ street, tree, ends: threewayShape({ street, pot, stacks: even(stack), tree }).ends }) > 0);
  return sized.get(key);
}
const round4 = (x) => Math.round(x * 10_000) / 10_000;
/**
 * The pot and what the three have behind when the street begins, in the order they act, counted here: each called 2.5, a small
 * blind that is not in left its half, the big blind paid the ante, and each bet of the line was called twice. null: a bet of
 * the line leaves one of them less than 0.01. `more`: what the big blind, the first and the second of the others (in the order
 * they act) have above the depth. (A preset itself is slow to make by the thousand: it weighs three ranges on every board.)
 */
function counted({ depth, caller, ante, flopLine, turnLine }, more = [0, 0, 0]) {
  let pot = 7.5 + (caller === 'SB' ? 0 : 0.5) + (ante === 'bb' ? 1 : 0);
  let stacks = more.map((extra, k) => round4(depth + extra - 2.5 - (k === 0 && ante === 'bb' ? 1 : 0)));
  for (const line of [flopLine, turnLine]) {
    const bet = round4((STREET_LINES[line] ?? 0) * pot);
    if (bet === 0) continue;
    if (round4(Math.min(...stacks) - bet) < 0.01) return null;
    pot = round4(pot + 3 * bet);
    stacks = stacks.map((stack) => round4(stack - bet));
  }
  const [bb, first, second] = stacks;
  return { pot, stacks: caller === 'SB' ? [first, bb, second] : [bb, first, second] };
}
/** The same of the preset itself; null where it is refused for the depth. */
function presetOf(change) {
  try { const { spec: { pot, stacks } } = made(change); return { pot, stacks }; } catch (error) { assert.equal(error.reason, 'depth', error.message); return null; }
}
const linesOf = (street) => (street === 'flop' ? [{}] : LINES.flatMap((flopLine) => (street === 'turn' ? [{ flopLine }] : LINES.map((turnLine) => ({ flopLine, turnLine })))));

test('the lab solves the presets the limits were set for, by the tree of the very spot', () => {
  // The pot and what can be bet depend on nothing else than whether the small blind called, the ante, the depth and the lines.
  const taken = {};
  for (const street of ['flop', 'turn', 'river']) {
    for (const depth of threewayPresetOptions().depths[street]) {
      for (const [opener, caller] of [['BTN', 'SB'], ['CO', 'BTN']]) for (const ante of [null, 'bb']) for (const line of linesOf(street)) {
        const spot = presetOf({ street, depth, opener, caller, ante, ...line });
        assert.deepEqual(spot, counted({ depth, caller, ante, ...line }), `${street} ${depth} ${caller} ${ante} ${JSON.stringify(line)}`);
        if (spot === null) continue;
        for (const tree of Object.keys(THREEWAY_TREES)) {
          const cell = ((taken[street] ??= {})[tree] ??= {})[depth] ??= [0, 0];
          cell[solvable(street, spot, tree) ? 0 : 1] += 1;
        }
      }
    }
  }
  assert.deepEqual(taken, TAKEN);
  // What the page is told: the depths at which every one of them is, and those at which some are.
  const depthsWhere = (cells, holds) => Object.entries(cells).filter(([, [yes, no]]) => holds(yes, no)).map(([depth]) => Number(depth));
  const takes = Object.fromEntries(Object.entries(taken).map(([street, trees]) => [street, Object.fromEntries(Object.entries(trees).map(([tree, cells]) => [tree,
    { all: depthsWhere(cells, (yes, no) => yes > 0 && no === 0), some: depthsWhere(cells, (yes, no) => yes > 0 && no > 0) }]))]));
  const { sidePots: _apart, ...told } = limits.THREEWAY_TAKES;
  assert.deepEqual(told, takes);
});

test('where every spot with a side pot of a smallest stack is said to be solved, or some, or none, that is what their trees say, whoever has it and whatever the two others have', () => {
  // How much more the second smallest starts with: closely where its bets come and go, then far. (What the third has above it nobody can bet.)
  const ups = (street) => [0.25, 0.5, 1, 1.5, 2, 2.5, 3, 4, 5, 6, 7.5, 9, 11, 13, 16, 20, 25, 30, 36, 43, 50, 60, 80, 100, 130, 170, 220, 300, 500, 1000, 1800].filter((_, k) => street === 'turn' || k % 2 === 0);
  const sized = new Map();
  const taken = (street, tree, { pot, stacks }) => {
    const [least, next] = [...stacks].sort((a, b) => a - b);
    // (Who of the three has the least counts as well: the one who acts first is asked first.)
    const played = stacks.map((stack) => Math.min(stack, next));
    const key = `${street} ${tree} ${pot} ${played}`;
    if (!sized.has(key)) sized.set(key, next === least ? null : limits.threewayHands({ street, tree, sidePots: true, ends: threewayShape({ street, pot, stacks: played, tree }).ends }) > 0);
    return sized.get(key);
  };
  const takes = {};
  for (const street of ['flop', 'turn', 'river']) for (const tree of Object.keys(THREEWAY_TREES)) {
    const found = (takes[street] ??= {})[tree] = { all: [], some: [] };
    for (const depth of threewayPresetOptions().depths[street]) {
      const seen = new Set();
      for (const more of [[0, 0, 0], ...ups(street).flatMap((up) => [[0, up, up], [up, 0, up], [up, up, 0]])]) for (const caller of ['SB', 'BTN']) for (const ante of [null, 'bb']) for (const line of linesOf(street)) {
        if (seen.size === 2) break;
        const spot = counted({ depth, caller, ante, ...line }, more);
        const answer = spot === null ? null : taken(street, tree, spot);
        if (answer !== null) seen.add(answer);
      }
      if (seen.has(true)) found[seen.has(false) ? 'some' : 'all'].push(depth);
    }
  }
  assert.deepEqual(limits.THREEWAY_TAKES.sidePots, takes);
});

test('where every preset of a depth is said to be solved, or none, that holds of tournaments too: whatever the three stacks that make no side pot', () => {
  // What the big blind and the two others have above the depth: the big blind more, the two others more, one of the others less.
  const ways = [0, 0.0001, 0.25, 0.5, 0.75, 0.9999, 1].flatMap((more) => [[more, 0, 0], [0, more, more], [more, 0, more]]);
  const payouts = [5000, 3000, 2000];
  const wrong = [];
  let [looked, compared] = [0, 0];
  for (const street of ['flop', 'turn', 'river']) for (const depth of threewayPresetOptions().depths[street]) for (const [opener, caller] of [['BTN', 'SB'], ['CO', 'BTN']]) for (const ante of [null, 'bb']) {
    for (const line of linesOf(street)) for (const way of ways) {
      const spot = counted({ depth, caller, ante, ...line }, way);
      // The count is the preset's: on every flop, and after a bet where it leaves the least.
      if (street === 'flop' || (depth === 5 && line.flopLine === 'bet33-call' && (line.turnLine ?? 'xx') === 'xx')) {
        const [bb, first, second] = way.map((more) => depth + more);
        const stacks = caller === 'SB' ? [30, 25, depth + 10, second, first, bb] : [30, 25, first, second, 8, bb];
        assert.deepEqual(presetOf({ street, depth, opener, caller, ante, ...line, icm: { stacks, payouts } }), spot, `${street} ${depth} ${caller} ${ante} ${way}`);
        compared += 1;
      }
      if (spot === null) continue;
      const [least, next] = [...spot.stacks].sort((a, b) => a - b);
      if (round4(next - least) > 1) continue; // (a side pot: no spot of the lab)
      for (const tree of Object.keys(THREEWAY_TREES)) {
        looked += 1;
        const { all, some } = limits.THREEWAY_TAKES[street][tree];
        const said = all.includes(depth) ? true : some.includes(depth) ? null : false;
        if (said !== null && said !== solvable(street, spot, tree)) wrong.push(`${street} ${tree} ${depth} ${caller} ${ante} ${JSON.stringify(line)} ${way}`);
      }
    }
  }
  assert.deepEqual([...new Set(wrong)], []);
  assert.ok(looked > 15_000 && compared > 600, `${looked} ${compared}`);
});
// By street, tree and depth: how many of the spots are solved, and how many are refused for their tree. A flop is solved with
// little behind only. A turn of the large tree is solved from 40, 60 and 100 big blinds where a bet on the flop left as little to
// play for as a start from 20: what decides is the tree there is, not the depth's name.
const RIVER = { 5: [6, 0], 10: [19, 0], 20: [32, 0], 40: [36, 0], 60: [36, 0], 100: [36, 0], 150: [36, 0], 200: [36, 0] };
const TURN = { 5: [5, 0], 10: [11, 0], 20: [12, 0], 40: [12, 0], 60: [12, 0], 100: [12, 0], 150: [12, 0], 200: [12, 0] };
const FLOP = { 5: [4, 0], 10: [4, 0], 20: [2, 2], 40: [0, 4], 60: [0, 4], 100: [0, 4] };
const TAKEN = {
  flop: { small: FLOP, medium: FLOP, large: { ...FLOP, 5: [0, 4], 10: [0, 4], 20: [0, 4] } },
  turn: { small: TURN, medium: TURN, large: { ...TURN, 40: [8, 4], 60: [5, 7], 100: [1, 11], 150: [0, 12], 200: [0, 12] } },
  river: { small: RIVER, medium: RIVER, large: RIVER },
};
