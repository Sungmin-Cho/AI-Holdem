// The three-player spot and its tree (threeway-spot.js, threeway-tree.js): amounts worked out by hand, what is refused, and what
// the split of the heads-up kernel reads of them (issue 521).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NODE } from '../training/solver/kernel-base.js';
import { planSplit, resolveAddress, sumSlot } from '../training/solver/kernel-split.js';
import { SPOT_LIMITS, normalizeSpec } from '../training/solver/spot.js';
import { describeThreeway, makeThreeway, normalizeThreewaySpot, prepareThreewaySpot, threewaySpotOf } from '../training/solver/threeway-spot.js';
import { MAX_TEMPLATE_NODES, THREEWAY_TREES, buildThreewayTemplates, threewayLayout, threewayShape } from '../training/solver/threeway-tree.js';
import { threewayModel } from '../training/solver/threeway-utility.js';
import { even, boardOn, decisionsOf, handsOf, ints } from './helpers/solver-threeway-fixtures.mjs';

// ------------------------------------------------------------ the tree
/** The actions of a street's first block along a line of action texts, as texts: 'check', 'fold', 'bet 4.5', ... */
function actionsAlong(set, line) {
  const T = set.templates[set.root];
  let node = 0;
  const text = ({ kind, to }) => (to === null ? kind : `${kind} ${to}`);
  for (const step of line) {
    const at = T.meta[T.decisionIndex[node]].actions.map(text).indexOf(step);
    assert.ok(at >= 0, `${step} after ${line}`);
    node = T.kids[T.childStart[node] + at];
  }
  const decision = T.kind[node] === NODE.DECISION;
  return { node, kind: T.kind[node], alive: T.aliveAt[node], commit: [...T.commitAt.subarray(3 * node, 3 * node + 3)], ...(decision
    ? { player: T.player[node], actions: T.meta[T.decisionIndex[node]].actions.map(text), pot: T.meta[T.decisionIndex[node]].pot, toCall: T.meta[T.decisionIndex[node]].toCall } : {}) };
}

test('the amounts of a street are those worked out by hand', () => {
  // The pot is 9 and each has 100 behind; bets of a half, raises of 0.6 of the pot after the call; one raise.
  const set = buildThreewayTemplates({ street: 'river', pot: 9, stacks: even(100), sizes: THREEWAY_TREES.medium, deck: [] });
  const at = (...line) => actionsAlong(set, line);
  assert.deepEqual(at(), { node: 0, kind: NODE.DECISION, alive: 7, commit: [0, 0, 0], player: 0, actions: ['check', 'bet 4.5'], pot: 9, toCall: 0 });
  const facing = at('check', 'bet 4.5');
  // 9 + 4.5 and 4.5 to call: 18; 0.6 of it on top of 4.5.
  assert.deepEqual([facing.player, facing.actions, facing.pot, facing.toCall], [2, ['fold', 'call 4.5', 'raise 15.3'], 13.5, 4.5]);
  // With a call in between the pot after the call is 22.5: 4.5 + 13.5.
  const squeeze = at('bet 4.5', 'call 4.5');
  assert.deepEqual([squeeze.player, squeeze.actions, squeeze.pot], [2, ['fold', 'call 4.5', 'raise 18'], 18]);
  // The raise comes back to the bettor, then to the caller: no second raise.
  const back = at('bet 4.5', 'call 4.5', 'raise 18');
  assert.deepEqual([back.player, back.actions, back.toCall, back.commit], [0, ['fold', 'call 18'], 13.5, [4.5, 4.5, 18]]);
  // After a fold the pot still holds the money of the one who folded, and the raises go on being counted.
  const headsUp = at('bet 4.5', 'raise 15.3', 'fold');
  assert.deepEqual([headsUp.player, headsUp.alive, headsUp.actions, headsUp.pot], [0, 3, ['fold', 'call 15.3'], 28.8]);
  // Everyone but one gone: the end is a fold, with what each has put in. Everyone in: a showdown.
  assert.deepEqual([at('bet 4.5', 'fold', 'fold')].map((x) => [x.kind, x.alive, x.commit]), [[NODE.FOLD, 1, [4.5, 0, 0]]]);
  assert.deepEqual([at('bet 4.5', 'call 4.5', 'fold')].map((x) => [x.kind, x.alive, x.commit]), [[NODE.SHOWDOWN, 3, [4.5, 4.5, 0]]]);
  assert.deepEqual([at('check', 'check', 'check')].map((x) => [x.kind, x.alive, x.commit]), [[NODE.SHOWDOWN, 7, [0, 0, 0]]]);
});

test('with three in `small` has no raise, and with two it has one', () => {
  const set = buildThreewayTemplates({ street: 'river', pot: 9, stacks: even(100), sizes: THREEWAY_TREES.small, deck: [] });
  assert.deepEqual(actionsAlong(set, ['bet 4.5']).actions, ['fold', 'call 4.5']);
  assert.deepEqual(actionsAlong(set, ['bet 4.5', 'fold']).actions, ['fold', 'call 4.5', 'raise 15.3']);
  assert.deepEqual(actionsAlong(set, ['bet 4.5', 'call 4.5']).actions, ['fold', 'call 4.5'], 'the one who called is still in');
});

test('a raise is at least as large as the bet or raise before it', () => {
  // A tenth of the pot, which is less than the bet: 5 more than 5, then 5 more than 10. (The named sizes never come to this.)
  const sizes = { bet: [0.5], raise: [0.1], maxRaises: 2 };
  const set = buildThreewayTemplates({ street: 'river', pot: 10, stacks: even(1000), sizes: { 3: sizes, 2: sizes }, deck: [] });
  assert.deepEqual(actionsAlong(set, ['bet 5']).actions, ['fold', 'call 5', 'raise 10']);
  assert.deepEqual(actionsAlong(set, ['bet 5', 'raise 10']).actions, ['fold', 'call 10', 'raise 15']);
});

test('an all-in takes the place of a size that comes near it, and is offered when the stacks are short', () => {
  // Two thirds of 6.7 is 4.489, so that a bet of 4.5 is all in; of 6.8 it is 4.556, and 4.5 stays a bet beside the all-in
  // that a stack of no more than two and a half pots offers.
  const at = (stack) => actionsAlong(buildThreewayTemplates({ street: 'river', pot: 9, stacks: even(stack), sizes: THREEWAY_TREES.medium, deck: [] }), []).actions;
  assert.deepEqual(at(6.7), ['check', 'allin 6.7']);
  assert.deepEqual(at(6.8), ['check', 'bet 4.5', 'allin 6.8']);
  assert.deepEqual(at(22.5), ['check', 'bet 4.5', 'allin 22.5']);
  assert.deepEqual(at(22.5001), ['check', 'bet 4.5']);
  // An all-in can be called and not raised.
  assert.deepEqual(actionsAlong(buildThreewayTemplates({ street: 'river', pot: 9, stacks: even(6.7), sizes: THREEWAY_TREES.medium, deck: [] }), ['allin 6.7']).actions, ['fold', 'call 6.7']);
  // The least bet is one big blind.
  assert.deepEqual(actionsAlong(buildThreewayTemplates({ street: 'river', pot: 1, stacks: even(40), sizes: THREEWAY_TREES.medium, deck: [] }), []).actions, ['check', 'bet 1']);
});

test('the next street is that of the players left, with what everyone put in', () => {
  const deck = Array.from({ length: 48 }, (_, card) => card);
  const set = buildThreewayTemplates({ street: 'turn', pot: 9, stacks: even(40), sizes: THREEWAY_TREES.medium, deck });
  const root = set.templates[set.root];
  const nextOf = (...line) => { const { node, kind } = actionsAlong(set, line); assert.equal(kind, NODE.EXIT); return set.templates[root.exitTemplate[root.exitIndex[node]]]; };
  const three = nextOf('check', 'check', 'check');
  assert.deepEqual([three.alive, three.player[0], three.meta[0].pot, three.meta[0].base], [7, 0, 9, 0]);
  const two = nextOf('bet 4.5', 'fold', 'call 4.5');
  assert.deepEqual([two.alive, two.player[0], two.meta[0].pot, two.meta[0].commit, two.meta[0].base], [5, 0, 18, [4.5, 0, 4.5], 4.5]);
  assert.equal(two.meta[0].actions[1].to, 13.5, 'half of the pot of 18 on top of 4.5');
  const others = nextOf('check', 'bet 4.5', 'call 4.5', 'fold');
  assert.deepEqual([others.alive, others.player[0]], [6, 1], 'the first of those left');
  // The same money in the middle, put in by others, is another game: players 0 and 2 here, 1 and 2 there.
  assert.notEqual(two.id, others.id);
  // All in: the card is dealt and the hands are shown.
  const short = buildThreewayTemplates({ street: 'turn', pot: 9, stacks: even(6), sizes: THREEWAY_TREES.medium, deck });
  const { node } = actionsAlong(short, ['allin 6', 'call 6', 'fold']);
  const T = short.templates[short.root];
  const runout = short.templates[T.exitTemplate[T.exitIndex[node]]];
  assert.deepEqual([runout.size, runout.decisions, runout.kind[0], runout.aliveAt[0], [...runout.commitAt]], [1, 0, NODE.SHOWDOWN, 3, [6, 6, 0]]);
});

test('the sizes of the trees the limits were set by', () => {
  const ends = (street, tree, pot, stack) => threewayShape({ street, pot, stacks: even(stack), tree }).ends;
  // A blind of 2.5 called twice, with the big blind's ante (9) or without the small blind's fold (8.5 and less).
  assert.deepEqual(['small', 'medium'].map((tree) => ends('flop', tree, 9, 17.5)), [547143, 688563]);
  assert.deepEqual(['small', 'medium'].map((tree) => ends('flop', tree, 8.5, 17.5)), [943455, 1084875]);
  assert.deepEqual(['small', 'medium', 'large'].map((tree) => ends('flop', tree, 7.5, 2.5)), [73062, 73062, 73062], 'one game under three names');
  assert.deepEqual(threewayShape({ street: 'river', pot: 9, stacks: even(17.5), tree: 'medium' }), { decisions: 42, ends: 55 });
  assert.throws(() => threewayShape({ street: 'river', pot: 9, stacks: even(17.5), tree: 'toString' }), { code: 'SOLVER_SPEC_INVALID' });
});

test('what no tree can be made of, or addressed in, is refused', () => {
  const sizes = THREEWAY_TREES.small;
  const river = { street: 'river', pot: 9, stacks: even(17.5), sizes, deck: [] };
  for (const change of [{ street: 'preflop' }, { pot: 0 }, { pot: NaN }, { pot: Infinity }, { stacks: even(-1) }, { stacks: even(NaN) }, { stacks: even(Infinity) }, { stacks: [17.5, 17.5] }, { stacks: 17.5 }, { stacks: [17.5, 17.5, -1] }, { alive: 0 }, { alive: 1 }, { alive: 4 }, { alive: 8 }]) {
    assert.throws(() => buildThreewayTemplates({ ...river, ...change }), { code: 'SOLVER_SPEC_INVALID' }, String(Object.entries(change)));
  }
  // Offsets inside a street's block are 32-bit: the largest block that fits is addressed, one hand more for everybody is refused.
  const set = buildThreewayTemplates(river);
  const perHand = threewayLayout(set, [1, 1, 1]).cells;
  const most = Math.floor((2 ** 31 - 1) / perHand);
  assert.equal(threewayLayout(set, [most, most, most]).cells, most * perHand);
  assert.throws(() => threewayLayout(set, [most + 1, most + 1, most + 1]), { code: 'SOLVER_TOO_LARGE' });
  // So is a size that is no exact number of cells.
  for (const counts of [[NaN, 1, 1], [1, undefined, 1], [1, 1, 0.3]]) assert.throws(() => threewayLayout(set, counts), { code: 'SOLVER_TOO_LARGE' }, String(counts));
});

test('a tree is not built past the most nodes there may be', () => {
  // One street with a bet, four raises and stacks nobody comes near: the nodes below a player who faces a bet, `next` of the
  // `alive` still to act and `left` raises to come, and those before anybody has bet.
  const facing = (next, alive, left) => (alive === 1 || next === 0 ? 1 : 1 + facing(next - 1, alive - 1, left) + facing(next - 1, alive, left) + (left > 0 ? 4 * facing(alive - 1, alive, left - 1) : 0));
  const nodes = (raises, next = 3) => (next === 0 ? 1 : 1 + nodes(raises, next - 1) + facing(2, 3, raises));
  const build = (maxRaises) => { const sizes = { bet: [1], raise: [0.5, 1, 1.5, 2], maxRaises }; return buildThreewayTemplates({ street: 'river', pot: 1, stacks: even(1e7), sizes: { 3: sizes, 2: sizes }, deck: [] }); };
  for (const raises of [0, 1, 2, 3]) assert.equal(build(raises).templates[0].size, nodes(raises), `${raises}`);
  assert.deepEqual([MAX_TEMPLATE_NODES, nodes(5)], [1_000_000, 1_111_189]);
  assert.throws(() => build(5), { code: 'SOLVER_TOO_LARGE' });
});

// ------------------------------------------------------------ the spot
const RANGES = [{ AA: 1, KQs: 1, T9s: 0.5 }, { QQ: 1, AKs: 1, JTs: 0.75 }, { 99: 1, 88: 1, A5s: 1 }];
const SPOT = Object.freeze({ schemaVersion: 1, kind: 'threeway', street: 'turn', board: ['Ks', '9d', '4c', '7h'], pot: 9, stacks: [17.5, 17.5, 16.5], ranges: RANGES, tree: 'medium', line: null, observed: null });
const ICM = Object.freeze({ kind: 'icm', stacks: [30, 17.5, 17.5, 16.5, 12], starts: [30.5, 20, 20, 20, 12], payouts: [5000, 3000, 2000], seats: [1, 2, 3] });

test('a spot is its normal form, and comes back from its description', () => {
  const normalized = normalizeThreewaySpot({ ...SPOT, pot: 9.00004, stacks: [17.5, 17.50001, 16.5], line: undefined, observed: undefined, utility: null });
  assert.deepEqual(normalized, SPOT);
  const description = describeThreeway(normalized);
  const spot = threewaySpotOf(description);
  assert.deepEqual(threewaySpotOf(spot.description), spot);
  assert.deepEqual([spot.stacks, spot.pot, spot.street, spot.alive, spot.held, spot.utility, spot.approximate], [even(16.5), 9, 'turn', 7, 6, null, { sidePot: true }]);
  assert.equal(spot.templateSet.deck.length, 48);
  assert.ok(spot.triples > 0 && spot.triples < 1e6);
  // Another string for the same game is not its description.
  assert.throws(() => threewaySpotOf(JSON.stringify({ ...SPOT, pot: 9.00004 })), { code: 'SOLVER_SPEC_INVALID' });
  assert.throws(() => threewaySpotOf(` ${description}`), { code: 'SOLVER_SPEC_INVALID' });
  for (const other of [undefined, null, 'x', '[]', '7', {}]) assert.throws(() => threewaySpotOf(other), { code: 'SOLVER_SPEC_INVALID' });
  // The heads-up format does not take it, nor this one a heads-up spot.
  assert.throws(() => normalizeSpec(SPOT), { code: 'SOLVER_SPEC_INVALID' });
  assert.throws(() => normalizeThreewaySpot({ schemaVersion: 1, street: 'turn', board: SPOT.board, pot: 9, stack: 17, ranges: RANGES.slice(0, 2), tree: {}, line: null, observed: null }), { code: 'SOLVER_SPEC_INVALID' });
});

test('what is not a spot is refused, field by field', () => {
  const hole = [17.5, 17.5, 17.5];
  delete hole[1];
  const cases = {
    'a key too many': { extra: 1 }, version: { schemaVersion: 2 }, kind: { kind: 'icm' }, street: { street: 'preflop' }, 'too few cards': { board: ['Ks', '9d', '4c'] },
    'a card twice': { board: ['Ks', '9d', '4c', 'Ks'] }, 'no card': { board: ['Ks', '9d', '4c', '1x'] }, 'a pot of text': { pot: '9' }, 'a pot of nothing': { pot: 0 }, 'a pot of NaN': { pot: NaN },
    'a large pot': { pot: 2001 }, 'two stacks': { stacks: [17, 17] }, 'a hole in the stacks': { stacks: hole }, 'no stack': { stacks: [0, 17, 17] }, 'a large stack': { stacks: [2001, 2001, 2001] },
    'two ranges': { ranges: RANGES.slice(0, 2) }, 'a weight over 1': { ranges: [{ AA: 2 }, RANGES[1], RANGES[2]] }, 'no hand class': { ranges: [{ ZZ: 1 }, RANGES[1], RANGES[2]] },
    'a card too many': { board: [...SPOT.board, '2s'] }, 'a stack too many': { stacks: [...SPOT.stacks, 17.5] }, 'a range too many': { ranges: [...RANGES, { TT: 1 }] }, 'stacks that are no list': { stacks: { 0: 17.5, 1: 17.5, 2: 16.5, length: 3 } },
    'a tree of numbers': { tree: {} }, 'a tree without a name': { tree: 'huge' }, 'a name of every object': { tree: 'constructor' }, 'a line': { line: [] }, 'an observed action': { observed: { player: 0, kind: 'check' } },
  };
  for (const [name, change] of Object.entries(cases)) assert.throws(() => normalizeThreewaySpot({ ...SPOT, ...change }), { code: 'SOLVER_SPEC_INVALID' }, name);
  for (const other of [null, undefined, [], 'spot']) assert.throws(() => normalizeThreewaySpot(other), { code: 'SOLVER_SPEC_INVALID' });
  assert.equal(normalizeThreewaySpot({ ...SPOT, ranges: [{ AA: 1, KK: -0 }, RANGES[1], RANGES[2]] }).ranges[0].KK, undefined);
});

test('two stacks that could bet on past the smallest are refused beyond a big blind', () => {
  const gap = (stacks) => { try { return prepareThreewaySpot({ ...SPOT, stacks }).approximate.sidePot; } catch (error) { return error.reason; } };
  assert.equal(gap([17, 17, 17]), false);
  assert.equal(gap([17, 60, 17]), false, 'one deeper stack has nobody to bet it with');
  assert.equal(gap([17, 18, 18]), true);
  assert.equal(gap([4.53, 3.53, 9]), true, 'one big blind apart, whatever the two numbers leave in floating point');
  assert.equal(gap([17, 18.0001, 18.0001]), 'side-pot');
  assert.equal(gap([30, 17, 40]), 'side-pot');
  assert.equal(gap([17, 17.0001, 18]), true);
});

test('ranges that cannot be dealt together are refused', () => {
  const refused = (change) => { try { prepareThreewaySpot({ ...SPOT, ...change }); return null; } catch (error) { return [error.code, error.reason ?? null]; } };
  assert.deepEqual(refused({ ranges: [{}, RANGES[1], RANGES[2]] }), ['SOLVER_RANGE_EMPTY', null]);
  // The board holds three aces: nobody has two of them. (No hand at all, before any share is taken of nothing.)
  assert.deepEqual(refused({ board: ['As', 'Ah', 'Ad', '2c'], ranges: [{ AA: 1 }, RANGES[0], RANGES[1]] }), ['SOLVER_RANGE_EMPTY', null]);
  assert.deepEqual(refused({ ranges: [{ AA: 1 }, { AA: 1 }, { AA: 1 }] }), ['SOLVER_RANGE_EMPTY', null]);
  // Aces twice, and once with a few kings (of three combos on this board): 6 x 3 x w of the 36 x (6 + 3 x w) deals.
  const shareAt = (w) => refused({ ranges: [{ AA: 1 }, { AA: 1 }, { AA: 1, KK: w }] });
  assert.deepEqual(shareAt(0.0011), ['SOLVER_RANGE_EMPTY', 'threeway-ranges'], 'a share of 0.000092');
  assert.equal(shareAt(0.0013), null, 'a share of 0.00011');
  // Exactly the least share, 3 deals of 0.9 x 0.0001 out of 2.7: taken in all suits, or a spot would be refused under other names.
  const least = { street: 'river', ranges: [{ KK: 1 }, { AA: 0.9 }, { AKs: 0.9997, KQs: 0.0001 }] };
  const names = ['s', 'h', 'd', 'c'];
  const orders = names.flatMap((a) => names.flatMap((b) => names.flatMap((c) => names.map((d) => [a, b, c, d])))).filter((order) => new Set(order).size === 4);
  assert.equal(orders.length, 24);
  for (const order of orders) assert.equal(refused({ ...least, board: ['Ac', 'Ad', '9h', '3s', 'Ks'].map((card) => card[0] + order[names.indexOf(card[1])]) }), null, order.join(''));
  // Aces that leave queens against tens alone: 9.3e-8 of itself below the least share is below it; 9.2e-10 and 7.4e-9 are not told
  // from it.
  const aces = (second, third) => refused({ street: 'river', board: ['Ac', 'Ad', '9h', '3s', '8c'], ranges: [{ AA: 1 }, second, third] });
  assert.deepEqual(aces({ AKs: 0.9013, QQ: 0.0001 }, { AJs: 0.6689, TT: 0.0958 }), ['SOLVER_RANGE_EMPTY', 'threeway-ranges']);
  assert.equal(aces({ AKo: 1, AKs: 0.2065, QQ: 0.0124 }, { AKo: 1, AKs: 0.3082, TT: 0.0097 }), null);
  assert.equal(aces({ AKo: 1, AKs: 0.1204, QQ: 0.0124 }, { AKo: 1, AKs: 0.3992, TT: 0.0097 }), null);
});

test('a tournament spot says where everyone sits, and its chips add up', () => {
  const normalized = normalizeThreewaySpot({ ...SPOT, utility: ICM });
  assert.deepEqual(normalized.utility, ICM);
  assert.deepEqual(prepareThreewaySpot({ ...SPOT, utility: ICM }).utility, ICM);
  const refused = (change, spot = {}) => { try { normalizeThreewaySpot({ ...SPOT, ...spot, utility: { ...ICM, ...change } }); return null; } catch (error) { return error.reason ?? error.code; } };
  const cases = {
    kind: { kind: 'chips' }, 'a key too many': { seat: 1 }, 'two seats': { stacks: [17.5, 17.5], starts: [20, 20] }, 'ten seats': { stacks: [...ICM.stacks, 10, 10, 10, 10, 10], starts: [...ICM.starts, 10, 10, 10, 10, 10] }, 'as many starts as stacks': { starts: [30.5, 20, 20, 20] },
    'the same seat twice': { seats: [1, 1, 3] }, 'no seat': { seats: [1, 2, 5] }, 'two players': { seats: [1, 2] }, 'another stack than the player has': { seats: [0, 2, 3] },
    'a seat without chips': { stacks: [30, 17.5, 17.5, 16.5, 0], starts: [30.5, 20, 20, 20, 0] }, 'more now than at the start': { starts: [29, 21.5, 20, 20, 12] },
    'a pot of other chips': { starts: [30.5, 20, 20, 20, 12.0001] }, 'shares that do not add up': { payouts: [5000, 3000] }, 'a rising share': { payouts: [3000, 5000, 2000] },
    'a share that is no number': { payouts: [5000, 3000, '2000'] }, 'more places than seats': { payouts: [5000, 1000, 1000, 1000, 1000, 1000] },
  };
  for (const [name, change] of Object.entries(cases)) assert.equal(refused(change), 'SOLVER_SPEC_INVALID', name);
  // One seat less than ten, and the least a seat may have: both are taken.
  assert.equal(refused({ stacks: [...ICM.stacks, 10, 10, 10, 10], starts: [...ICM.starts, 10, 10, 10, 10] }), null);
  assert.equal(refused({ stacks: [30, 17.5, 17.5, 16.5, SPOT_LIMITS.minStackBb], starts: [30.5, 20, 20, 20, SPOT_LIMITS.minStackBb] }), null);
  // Every place pays the same: the pot is worth nothing.
  assert.equal(refused({ payouts: [2000, 2000, 2000, 2000, 2000] }), 'icm-flat');
  // Or nothing to one of them, who has nearly all the chips and is paid whatever happens, wherever that one sits.
  for (const rich of [0, 1, 2]) {
    const behind = [0, 1, 2].map((p) => (p === rich ? 1997.5 : 2.5));
    const change = { stacks: [...behind, ...Array(6).fill(10)], starts: [...behind.map((stack) => stack + 2.5), ...Array(6).fill(10)], payouts: Array(8).fill(1250), seats: [0, 1, 2] };
    const model = threewayModel({ pot: 7.5, stacks: even(2.5), utility: { kind: 'icm', ...change } });
    assert.deepEqual([0, 1, 2].map((p) => model.potValue(p) > 1), [0, 1, 2].map((p) => p !== rich), `${rich}`);
    assert.equal(refused(change, { pot: 7.5, stacks: behind }), 'icm-flat', `${rich}`);
  }
  // First place alone: the game in chips, by its description too.
  assert.deepEqual(normalizeThreewaySpot({ ...SPOT, utility: { ...ICM, payouts: [10000, 0, 0] } }), SPOT);
  assert.deepEqual(normalizeThreewaySpot({ ...SPOT, utility: { ...ICM, payouts: [6000, 4000, 0] } }).utility.payouts, [6000, 4000]);
});

// ------------------------------------------------------------ what the heads-up kernel's split reads
/** `value` with every property that is read of an object of ours noted as name.key. */
function watched(value, name, seen) {
  if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value)) return value;
  return new Proxy(value, { get(target, key) {
    const next = target[key];
    if (typeof key === 'symbol' || typeof next === 'function') return next;
    if (Array.isArray(target)) return watched(next, name, seen);
    if (!Array.isArray(target)) seen.add(`${name}.${key}`);
    return watched(next, key, seen);
  } });
}

test('the split and the addresses of the heads-up kernel hold for three players', () => {
  const small = [handsOf(['AsAh', 'QsQh']), handsOf(['JsJh', 'TsTh']), handsOf(['8s8h', '6s6h'])];
  for (const street of ['flop', 'turn', 'river']) {
    const spot = makeThreeway({ street, board: ints(boardOn(street)), pot: 7.5, stacks: even(2.5), hands: small, sizes: THREEWAY_TREES.small });
    for (const threads of [0, 1, 2, 5]) {
      const plan = planSplit(spot, { threads });
      assert.equal(plan.split, street !== 'river' && threads >= 2);
      // Every exit with every card, once, where entryAt says.
      const all = new Set(plan.entries.flatMap((list) => list.map(({ slot, card }) => `${slot} ${card}`)));
      assert.equal(all.size, plan.slots * plan.cards.length);
      assert.equal(plan.entries.reduce((count, list) => count + list.length, 0), all.size);
      const cells = plan.pageCells.upper + plan.entries.flat().reduce((sum, { slot }) => sum + plan.pageCells.slot[slot], 0);
      assert.equal(cells, spot.layout.cells);
      const outs = plan.entries.map((list) => Float64Array.from(list, ({ slot, card }) => 100 * slot + card));
      if (plan.slots > 1) { const sums = new Float64Array(plan.slots); sumSlot(plan, outs, 1, 1, sums); assert.equal(sums[1], plan.cards.reduce((sum, card) => sum + 100 + card, 0)); }
    }
    if (street === 'flop') continue;
    const plan = planSplit(spot, { threads: 2 });
    const decisions = decisionsOf(spot);
    assert.equal(decisions.size, spot.layout.decisionInstances);
    for (const [key, { address, player, actions }] of decisions) {
      const at = resolveAddress(spot, plan, address);
      assert.deepEqual([at.player, at.actions, at.address], [player, actions.length, address], key);
    }
  }
  // What they read is what this repository's three-player spot has, by the same names; if the split comes to read more, this
  // says so before a solve goes wrong.
  const spot = makeThreeway({ street: 'flop', board: ints(boardOn('flop')), pot: 7.5, stacks: even(2.5), hands: small, sizes: THREEWAY_TREES.small });
  const seen = new Set();
  const proxy = watched({ templateSet: spot.templateSet, layout: spot.layout }, 'spot', seen);
  const plan = planSplit(proxy, { threads: 2 });
  const deep = [...decisionsOf(spot, { cards: ['As', '2h'] }).values()].find(({ address }) => address.exit !== -1);
  resolveAddress(proxy, plan, deep.address);
  assert.deepEqual([...seen].sort(), ['layout.templates', 'spot.layout', 'spot.templateSet', 'templateSet.deck', 'templateSet.root', 'templateSet.templates',
    'templates.cardCount', 'templates.cells', 'templates.childCount', 'templates.decisions', 'templates.dsize', 'templates.exitDBase', 'templates.exitTemplate', 'templates.exits',
    'templates.kind', 'templates.player', 'templates.size']);
});
