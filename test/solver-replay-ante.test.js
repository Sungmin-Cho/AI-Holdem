// A played hand with a big-blind ante as the tournament analysis replays it (#545 PR-C; training/solver/from-replay.js with
// `{ ante: true }`): every hand here is played by the engine, and every row it recorded must agree with the replay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyAction, createGame, legalFor, startHand } from '../engine/hand.js';
import { newDeck } from '../engine/cards.js';
import { positionsOf } from '../engine/positions.js';
import { replayRecord } from '../shared/hand-replay.js';
import { FLOP_STREETS, HOST_ID, REPLAY_STREETS, replayChips, replayDecisions, replayPrefix, replaySpot } from '../training/solver/from-replay.js';
import { handInput } from '../training/solver/analysis-plan.js';
import { chartOf } from './helpers/solver-kernel-fixtures.mjs';
import { mulberry32 } from './helpers/fixtures.js';

const ANTE = { ante: true };
/** One hand of an ante game: `act(legal, label)` says what each player does. */
function play({ stacks, blinds0 = [25, 50], percent = 100, act, button = 0 }) {
  const game = createGame({ aiCount: stacks.length - 1, levelEvery: 1000, startStack: 5000, button, blinds0, ...(percent === null ? {} : { ante: { format: 'bb', bbPercent: percent } }), replayReveal: 'all', showdownPolicy: 'open' });
  game.seats.forEach((seat, k) => { seat.stack = stacks[k]; });
  let { state } = startHand(game, { deck: newDeck() });
  const labels = positionsOf(state);
  const seen = [];
  while (!legalFor(state).handOver) {
    const legal = legalFor(state);
    // What the engine has at that moment, for the row this makes.
    seen.push({ pid: legal.toAct, stacks: Object.fromEntries(state.seats.map((seat) => [seat.playerId, seat.stack])), contribs: { ...state.hand.contribs }, pot: legal.potTotal });
    const [action, amount] = act(legal, labels[legal.toAct], state);
    state = applyAction(state, legal.toAct, action, amount).state;
  }
  return { record: state.lastHand, replay: replayRecord(state.lastHand, { reveal: 'all' }), seen, labels };
}
const passive = (legal) => [legal.canCheck ? 'check' : 'call'];
const reduced = (replay) => handInput(replay, []);
const lastOf = (replay) => replay.actions.filter((action) => action.playerId === HOST_ID).at(-1)?.decisionId;

test('every row of a random ante hand agrees with its replay, stack for stack and chip for chip', () => {
  const random = mulberry32(545);
  const pick = (list) => list[Math.floor(random() * list.length)];
  let rows = 0;
  let short = 0;
  let shoves = 0;
  let none = 0;
  for (let k = 0; k < 600; k += 1) {
    const seats = 2 + (k % 8);
    const [sb, bb] = pick([[25, 50], [15, 30], [20, 40], [50, 100]]);
    const stacks = Array.from({ length: seats }, () => (random() < 0.35 ? 1 + Math.floor(random() * 3 * bb) : Math.floor(bb * (2 + random() * 60))));
    const percent = 10 + (k % 91);
    const { replay, seen, labels } = play({ stacks, blinds0: [sb, bb], percent, button: k % seats, act: (legal) => {
      const roll = random();
      if (legal.canRaise && roll < 0.3) return ['raise', roll < 0.08 ? legal.maxRaiseTo : Math.min(legal.maxRaiseTo, legal.minRaiseTo + Math.floor(random() * 2 * bb))];
      if (!legal.canCheck && roll > 0.75) return ['fold'];
      return passive(legal);
    } });
    const decision = lastOf(replay);
    const paid = replay.antes[0];
    if (!paid) none += 1; else if (paid.allIn) shoves += 1; else if (paid.amount < bb) short += 1;
    if (decision === undefined) continue;
    for (const hand of [replay, reduced(replay)]) {
      const prefix = replayPrefix(hand, decision, ANTE);
      assert.deepEqual(prefix.antes, replay.antes);
      const before = replayChips(prefix, ANTE);
      assert.ok(before, `hand ${k} is not replayed`);
      before.forEach((state, row) => {
        rows += 1;
        assert.deepEqual(state.stack, Object.fromEntries(Object.keys(state.stack).map((pid) => [pid, seen[row].stacks[pid]])), `hand ${k} row ${row}`);
        assert.deepEqual(state.contrib, Object.fromEntries(Object.keys(state.contrib).map((pid) => [pid, seen[row].contribs[pid] ?? 0])), `hand ${k} row ${row}`);
        assert.equal(state.pot, seen[row].pot);
        // The ante is in the pot and in nobody's bet.
        assert.equal(state.pot - Object.values(state.contrib).reduce((a, b) => a + b, 0), paid?.amount ?? 0);
      });
    }
    assert.ok(Object.values(labels).length === seats);
  }
  // The sweep has met what it is for.
  for (const [what, count] of Object.entries({ rows: rows / 100, short, shoves, none })) assert.ok(count >= 5, `${what}: ${count}`);
});

test('the big blind that its blind or its ante puts all in, by hand', () => {
  const hand = (stacks, blinds0, percent) => {
    // Three seats, the host on the button; everybody calls.
    const { replay } = play({ stacks, blinds0, percent, button: 2, act: passive });
    const id = replay.actions.find((action) => action.playerId === HOST_ID).decisionId;
    const prefix = replayPrefix(reduced(replay), id, ANTE);
    return { replay, prefix, before: replayChips(prefix, ANTE), big: replay.posts[1].playerId };
  };
  // Less than the blind: 25 of 40. There is no ante, and what is to be matched is still the whole blind.
  const lessThan = hand([5000, 5000, 25], [20, 40], 100);
  assert.deepEqual(lessThan.replay.posts[1], { playerId: lessThan.big, amount: 25, allIn: true });
  assert.deepEqual([lessThan.prefix.antes, lessThan.before[0].pot, lessThan.prefix.actions[0].callAmount], [[], 45, 40]);
  // Exactly the blind: no ante either.
  const exactly = hand([5000, 5000, 40], [20, 40], 100);
  assert.deepEqual([exactly.prefix.antes, exactly.before[0].pot, exactly.before[0].stack[exactly.big]], [[], 60, 0]);
  // Part of the ante, and all of it: all in, with the ante in the pot and not in the bet.
  const part = hand([5000, 5000, 41], [20, 40], 100);
  assert.deepEqual([part.prefix.antes, part.before[0].pot], [[{ playerId: part.big, amount: 1, allIn: true }], 61]);
  const whole = hand([5000, 5000, 60], [15, 30], 100);
  assert.deepEqual([whole.prefix.antes, whole.before[0].pot, whole.before[0].contrib[whole.big], whole.before[0].stack[whole.big]], [[{ playerId: whole.big, amount: 30, allIn: true }], 75, 30, 0]);
});

test('a player alone against a big blind that is all in matches what it has bet, not the blind', () => {
  // Two seats, the host on the button with the small blind; the ante is no part of what is matched.
  const facing = (big, blinds0) => {
    const { replay } = play({ stacks: [5000, big], blinds0, button: 1, act: passive });
    const prefix = replayPrefix(reduced(replay), replay.actions[0].decisionId, ANTE);
    return [replay.actions[0].potTotal, replay.actions[0].callAmount, replayChips(prefix, ANTE) !== null, prefix.posts[0].playerId];
  };
  assert.deepEqual(facing(25, [20, 40]), [45, 5, true, HOST_ID]);
  assert.deepEqual(facing(60, [15, 30]), [75, 15, true, HOST_ID]);
});

// A pot two players see to the river: the host opens on the button, the big blind calls.
const SRP = { stacks: [5000, 5000, 5000, 5000, 5000, 5000], act: (legal, label, state) => {
  if (state.hand.street === 'preflop') return label === 'BTN' ? ['raise', 125] : label === 'BB' ? ['call'] : ['fold'];
  if (state.hand.street === 'flop' && label === 'BTN') return ['raise', 100];
  return passive(legal);
} };
const seatedBtn = (options = {}) => { for (let button = 0; button < 6; button += 1) { const hand = play({ ...SRP, button, ...options }); if (hand.labels[HOST_ID] === 'BTN') return hand.replay; } return assert.fail('no button'); };
const idOn = (replay, street) => replay.actions.find((action) => action.playerId === HOST_ID && action.street === street).decisionId;

test('a postflop decision of an ante hand becomes a spot with the ante in its pot and in its projection', () => {
  const [replay, plain] = [seatedBtn(), seatedBtn({ percent: null })];
  for (const [street, streets] of [['flop', FLOP_STREETS], ['turn', REPLAY_STREETS], ['river', REPLAY_STREETS]]) {
    const tree = street === 'flop' ? 'light' : 'standard';
    const made = replaySpot(reduced(replay), idOn(replay, street), chartOf, { tree, streets, ...ANTE });
    const without = replaySpot(plain, idOn(plain, street), chartOf, { tree, streets });
    assert.equal(made.eligible, true, `${street} ${made.reason}`);
    assert.equal(made.spec.pot, without.spec.pot + 1, street);
    assert.equal(made.spec.stack, Math.min(made.spec.stack, without.spec.stack), 'the ante is the big blind\'s');
    assert.equal(without.spec.stack - made.spec.stack, 1);
    // The chart's ranges, as for the same line without an ante; what of the line there is before the street, it reweights.
    if (street === 'flop') assert.deepEqual(made.spec.ranges, without.spec.ranges);
    assert.deepEqual([made.context.ranges.projection, made.context.ranges.projected], [['ante'], true]);
    assert.deepEqual(without.context.ranges.projection, []);
    // The spot of a whole record is the spot of the reduced one.
    assert.deepEqual(replaySpot(replay, idOn(replay, street), chartOf, { tree, streets, ...ANTE }), made);
  }
});

test('what is wrong with the ante or the pot of a reduced hand leaves nothing to read', () => {
  const replay = seatedBtn();
  const id = idOn(replay, 'turn');
  const read = (change) => {
    const hand = structuredClone(reduced(replay));
    change(hand);
    const prefix = replayPrefix(hand, id, ANTE);
    return [prefix !== null, prefix !== null && replayChips(prefix, ANTE) !== null, replaySpot(hand, id, chartOf, ANTE).reason ?? null];
  };
  assert.deepEqual(read(() => {}), [true, true, null]);
  const refused = [false, false, 'evidence'];
  assert.deepEqual(read((hand) => { hand.antes[0].amount = 100; }), refused);
  assert.deepEqual(read((hand) => { hand.antes[0].allIn = true; }), refused);
  assert.deepEqual(read((hand) => { hand.antes[0].playerId = HOST_ID; }), refused);
  assert.deepEqual(read((hand) => { hand.antes = []; }), refused);
  assert.deepEqual(read((hand) => { delete hand.antes; }), refused);
  assert.deepEqual(read((hand) => { hand.antes = null; }), refused);
  // An ante that may be, and is not what was in the pot; a pot that is not the hand's; an ante on a hand of rules without one.
  assert.deepEqual(read((hand) => { hand.antes[0].amount = 45; }), [true, false, 'evidence']);
  assert.deepEqual(read((hand) => { hand.actions[0].potTotal += 1; }), [true, false, 'evidence']);
  assert.deepEqual(read((hand) => { hand.rulesVersion = 2; }), refused);
  assert.deepEqual(read((hand) => { hand.rulesVersion = 2; delete hand.antes; }), [true, false, 'evidence']);
  assert.deepEqual(read((hand) => { hand.rulesVersion = 4; }), refused);
  // A row of rules v3 carries every field, as one of v2.
  assert.deepEqual(read((hand) => { delete hand.actions[0].minRaiseTo; }), [true, false, 'evidence']);
  // The two that are read apart from the blinds: the button and the all-in mark of a post.
  assert.deepEqual(read((hand) => { delete hand.button; }), [true, false, 'evidence']);
  assert.deepEqual(read((hand) => { delete hand.posts[0].allIn; }), [true, false, 'evidence']);
});

test('nobody who does not ask for ante hands is given one', () => {
  const replay = seatedBtn();
  const id = idOn(replay, 'turn');
  const prefix = replayPrefix(replay, id);
  assert.notEqual(prefix, null);
  assert.equal(Object.hasOwn(prefix, 'antes'), false);
  assert.equal(replayPrefix(reduced(replay), id), null, 'a reduced one is not proved');
  assert.equal(replayChips(prefix), null);
  assert.equal(replayChips(replayPrefix(replay, id, ANTE)), null);
  // Rows of an ante with rules that have none, and rules that have one without its rows: neither is a hand.
  assert.equal(replayChips(prefix, ANTE), null);
  assert.equal(replayChips({ ...replayPrefix(replay, id, ANTE), rulesVersion: 2 }, ANTE), null);
  assert.deepEqual(replaySpot(replay, id, chartOf), { eligible: false, reason: 'ante' });
  assert.deepEqual(replaySpot(replay, idOn(replay, 'flop'), chartOf, { tree: 'light', streets: FLOP_STREETS }), { eligible: false, reason: 'ante' });
  assert.ok(replayDecisions(replay, chartOf).every((row) => row.eligible === false && row.reason === 'ante'));
  // A hand without an ante is the same whether it was asked for or not.
  const plain = seatedBtn({ percent: null });
  const turn = idOn(plain, 'turn');
  assert.deepEqual(replayPrefix(plain, turn, ANTE), replayPrefix(plain, turn));
  assert.deepEqual(replayChips(replayPrefix(plain, turn), ANTE), replayChips(replayPrefix(plain, turn)));
  assert.deepEqual(replaySpot(plain, turn, chartOf, ANTE), replaySpot(plain, turn, chartOf));
});
