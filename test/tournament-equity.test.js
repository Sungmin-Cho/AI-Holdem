// Issue 406 (part B): a tournament's placements, prizes and ICM equities as its displays
// read them (shared/tournament-equity.js), and the responses that carry them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { handEquities, placementsOf, standingsOf } from '../shared/tournament-equity.js';
import { icmEquities } from '../shared/icm.js';
import { normalizePayouts, payoutsOf, remainingPrizes } from '../shared/payouts.js';
import { applyAction, createGame, legalFor, startHand } from '../engine/hand.js';
import { hudFromState } from '../tools/host-insights.js';
import { shareText } from '../server/public/final-summary.js';

const SNG = payoutsOf({ payouts: { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] } });
const WTA = payoutsOf({});
const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 1e-6, `${label}: ${actual} is not ${expected}`);
const total = (shares) => Object.values(shares).reduce((sum, share) => sum + share, 0);

// A three-handed 50/30/20 game with these stacks, the hand not started.
function game(stacks, { payouts = 'sng-50-30-20', ...options } = {}) {
  const state = createGame({ aiCount: stacks.length - 1, startStack: 1000, levelEvery: 50, payouts, ...options });
  state.button = 0;
  state.seats.forEach((seat, index) => { seat.stack = stacks[index]; });
  return state;
}
function playOut(state, choose, deck) {
  let next = startHand(state, deck ? { deck } : {}).state;
  while (!legalFor(next).handOver) {
    const legal = legalFor(next);
    const [action, amount] = choose(legal);
    next = applyAction(next, legal.toAct, action, amount).state;
  }
  return next;
}
const foldRound = (legal) => [legal.canCheck ? 'check' : 'fold'];
const shove = (legal) => (legal.canRaise ? ['raise', legal.maxRaiseTo] : [legal.canCheck ? 'check' : 'call']);
// Three-handed with the button moving to p1: cards go round p2, user, p1, then the board.
const FULL_DECK = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'].flatMap((rank) => ['c', 'd', 'h', 's'].map((suit) => rank + suit));
const deckWith = (front) => [...front, ...FULL_DECK.filter((card) => !front.includes(card))];
const P1_WINS = deckWith(['7h', 'Ks', 'As', '2c', 'Kd', 'Ah', '3d', '8s', '9c', 'Jd', '4h']);
const USER_WINS = deckWith(['7h', 'As', 'Ks', '2c', 'Ah', 'Kd', '3d', '8s', '9c', 'Jd', '4h']);

test('T1: a hand\'s equities are ICM before it and, after it, each place paid plus ICM for the rest', () => {
  // Hand-worked: stacks 50/30/20 for 50/30/20 (parts of 10000).
  const { start } = handEquities(SNG, { startStacks: { user: 50, p1: 30, p2: 20 }, endStacks: { user: 50, p1: 30, p2: 20 } });
  near(start.user, (25 + 375 / 28) * 100, 'first');
  near(start.p1, 3275, 'second');
  near(start.p2, (10 + 132 / 7) * 100, 'third');
  // p2 busts third and takes 20%; the two left play for 50% and 30%.
  const bust = handEquities(SNG, { startStacks: { user: 50, p1: 30, p2: 20 }, endStacks: { user: 75, p1: 25, p2: 0 } });
  assert.deepEqual(bust.start, start);
  near(bust.end.p2, 2000, 'third place');
  near(bust.end.user, 3000 + 2000 * 0.75, 'three quarters of the chips');
  near(bust.end.p1, 3000 + 2000 * 0.25, 'a quarter of the chips');
  // Two bust with equal starting stacks: places 2 and 3 are shared, the survivor takes first.
  const shared = handEquities(SNG, { startStacks: { user: 60, p1: 20, p2: 20 }, endStacks: { user: 100, p1: 0, p2: 0 } });
  assert.deepEqual(shared.end, { user: 5000, p1: 2500, p2: 2500 });
  // A larger starting stack finishes higher.
  assert.deepEqual(handEquities(SNG, { startStacks: { user: 50, p1: 30, p2: 20 }, endStacks: { user: 100, p1: 0, p2: 0 } }).end, { user: 5000, p1: 3000, p2: 2000 });
  // One chip is a player's still in, before the hand and after it.
  assert.deepEqual(handEquities(SNG, { startStacks: { user: 99, p1: 1 }, endStacks: { user: 98, p1: 2 } }).end, { user: 4960, p1: 3040 });
  assert.deepEqual(handEquities(SNG, { startStacks: { user: 98, p1: 2 }, endStacks: { user: 99, p1: 1 } }).end, { user: 4980, p1: 3020 });
  // Winner-take-all equity is the chip share.
  assert.deepEqual(handEquities(WTA, { startStacks: { user: 50, p1: 30, p2: 20 }, endStacks: { user: 80, p1: 20, p2: 0 } }),
    { start: { user: 5000, p1: 3000, p2: 2000 }, end: { user: 8000, p1: 2000, p2: 0 } });
  for (const { start: before, end } of [bust, shared]) near(total(before), total(end), 'nothing is paid twice');
  // A seat whose stack after the hand is not given did not bust: the hand has no equities.
  const whole = { startStacks: { user: 50, p1: 30, p2: 20 }, endStacks: { user: 75, p1: 25, p2: 0 } };
  const torn = {
    'no end stack': (hand) => { delete hand.endStacks.p2; },
    'an end stack that is no number': (hand) => { hand.endStacks.p2 = '0'; },
    'a negative end stack': (hand) => { hand.endStacks = { user: 125, p1: 25, p2: -50 }; },
    'a fraction of a chip': (hand) => { hand.endStacks = { user: 75.5, p1: 24.5, p2: 0 }; },
    'a negative start stack': (hand) => { hand.startStacks = { user: 150, p1: 30, p2: -80 }; },
    'more chips than the hand began with': (hand) => { hand.endStacks.user = 76; },
    'fewer chips than the hand began with': (hand) => { hand.endStacks.user = 74; },
    // The two dealt in balance: 75 before, 75 after. The third still holds 25.
    'chips after it with a player who had none before it': (hand) => { hand.startStacks = { user: 55, p1: 0, p2: 20 }; },
    'chips after it with a player it did not deal in': (hand) => { hand.startStacks = { user: 55, p2: 20 }; },
  };
  for (const [label, damage] of Object.entries(torn)) {
    const hand = structuredClone(whole);
    damage(hand);
    assert.throws(() => handEquities(SNG, hand), TypeError, label);
  }
});

test('T2: seats out before the hand are not in it, and the prizes left are those of the seats that are', () => {
  // Heads-up for 50% and 30%: third place is paid already. The engine lists an out seat's
  // end stack (zero), never its start stack.
  const { start, end } = handEquities(SNG, { startStacks: { user: 60, p1: 40 }, endStacks: { user: 100, p1: 0, p2: 0 } });
  near(start.user, 3000 + 2000 * 0.6, 'the prizes of two places');
  near(start.p1, 3000 + 2000 * 0.4, 'the prizes of two places');
  assert.deepEqual(end, { user: 5000, p1: 3000 });
  // A record that lists an out seat with no chips reads the same.
  assert.deepEqual(handEquities(SNG, { startStacks: { user: 60, p1: 40, p2: 0 }, endStacks: { user: 100, p1: 0, p2: 0 } }), { start, end });
});

test('T3: standings read the stacks a hand started with, the settled stacks between hands, and the last finished hand of an aborted game', () => {
  const state = game([500, 300, 200]);
  const settled = standingsOf(state);
  assert.equal(settled.basis, 'settled');
  assert.deepEqual(settled.payouts, { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] });
  assert.deepEqual(settled.seats.map((row) => [row.playerId, row.stack, row.chipShare]), [['user', 500, 5000], ['p1', 300, 3000], ['p2', 200, 2000]]);
  near(settled.seats[0].equity, (25 + 375 / 28) * 100, 'equity');
  assert.deepEqual(standingsOf(game([999, 1], { payouts: 'winner-take-all' })).seats.map((row) => row.equity), [9990, 10]);
  // In a hand the blinds are in the pot; the equity is still the one the hand began with.
  const live = startHand(state).state;
  assert.notEqual(live.seats.map((seat) => seat.stack).join(), '500,300,200');
  const during = standingsOf(live);
  assert.equal(during.basis, 'hand-start');
  assert.deepEqual(during.seats, settled.seats);
  // An abort leaves the open hand's chips nowhere: before any finished hand there is nothing to say.
  const abort = (current) => ({ ...current, gameOver: true, result: 'abort', hand: null, phase: 'idle' });
  assert.deepEqual([standingsOf(abort(live)).basis, standingsOf(abort(live)).seats], [null, []]);
  const played = playOut(state, foldRound);
  const reopened = startHand(played).state;
  const stopped = standingsOf(abort(reopened));
  assert.equal(stopped.basis, 'last-hand');
  assert.deepEqual(stopped.seats.map((row) => row.stack), Object.values(played.lastHand.endStacks));
  near(stopped.seats.reduce((sum, row) => sum + row.equity, 0), 10000, 'the whole pool');
  // Without every stack there is no equity, and no basis to name; the places and prizes stay.
  for (const damage of [(stacks) => { delete stacks.p1; }, (stacks) => { stacks.p1 = '300'; }, (stacks) => { stacks.p1 = 0; }, (stacks) => { stacks.p1 = 0.5; }]) {
    const changed = structuredClone(live);
    damage(changed.hand.startStacks);
    assert.deepEqual(standingsOf(changed), { ...placementsOf(live), basis: null, seats: [] });
  }
  const headless = structuredClone(live);
  delete headless.hand.startStacks;
  assert.deepEqual(standingsOf(headless), { ...placementsOf(live), basis: null, seats: [] });
});

test('T4: placements are the engine\'s rows with their prizes; a missing or damaged row makes them incomplete, never a guess', () => {
  // The short stack busts third; the two left play on.
  const state = playOut(game([500, 300, 200]), shove, P1_WINS);
  assert.deepEqual(state.seats.map((seat) => seat.stack), [200, 800, 0]);
  const read = placementsOf(state);
  assert.deepEqual(read, {
    payouts: { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] },
    ranking: 'recorded',
    placements: [{ playerId: 'p2', place: 3, placeTo: 3, prize: 2000 }],
  });
  const standings = standingsOf(state);
  assert.deepEqual(standings.seats, [
    { playerId: 'user', stack: 200, chipShare: 2000, equity: 3400 },
    { playerId: 'p1', stack: 800, chipShare: 8000, equity: 4600 },
  ]);
  // One winner takes all the chips: every place is paid, the last one standing's too.
  const won = playOut(game([500, 300, 200]), shove, USER_WINS);
  assert.equal(won.result, 'win');
  assert.deepEqual(placementsOf(won).placements.map((row) => [row.playerId, row.place, row.prize]), [['p2', 3, 2000], ['p1', 2, 3000], ['user', 1, 5000]]);
  assert.deepEqual(standingsOf(won).seats, [{ playerId: 'user', stack: 1000, chipShare: 10000, equity: 5000 }]);
  // Equal stacks out in one hand share the prizes of the places they cover.
  const tied = playOut(game([600, 200, 200]), shove, USER_WINS);
  assert.deepEqual(placementsOf(tied).placements.map((row) => [row.playerId, row.place, row.placeTo, row.prize]).sort(),
    [['p1', 2, 3, 2500], ['p2', 2, 3, 2500], ['user', 1, 1, 5000]]);
  const damages = {
    'no row for a seat that is out': (rows) => { rows.shift(); },
    'a seat not at the table': (rows) => { rows[0].playerId = 'p7'; },
    'the same seat twice': (rows) => { rows.push({ ...rows[0] }); },
    'a place past the table': (rows) => { rows[0].placeTo = 4; },
    'a place that is no number': (rows) => { rows[0].place = '3'; },
    'places the wrong way round': (rows) => { rows[0].place = rows[0].placeTo + 1; },
    'a range that ends before it starts': (rows) => { rows[0].placeTo = rows[0].place - 1; },
    'a place that does not compare': (rows) => { rows[0].place = { toString: 0 }; },
    'an end that does not compare': (rows) => { rows[0].placeTo = { toString: 0 }; },
    'no row at all': (rows) => { rows[0] = null; },
    'first place with two still in play': (rows) => { Object.assign(rows[0], { place: 1, placeTo: 1 }); },
    'a shared place nobody shares': (rows) => { rows[0].place = 2; },
  };
  for (const [label, damage] of Object.entries(damages)) {
    const changed = structuredClone(state);
    damage(changed.placements);
    assert.deepEqual([placementsOf(changed).ranking, placementsOf(changed).placements], ['incomplete', []], label);
    assert.deepEqual(standingsOf(changed).seats, standings.seats, label);
  }
  // Once one is left every place is taken, each of them once: no prize is paid twice or not at all.
  const finished = {
    'no row for the winner': (rows) => { rows.splice(rows.findIndex((row) => row.playerId === 'user'), 1); },
    'a place taken twice': (rows) => { rows.find((row) => row.playerId === 'p2').place = 2; },
    'the winner second': (rows) => { for (const row of rows) if (row.place < 3) { row.place = 3 - row.place; row.placeTo = row.place; } },
    'the winner sharing first place': (rows) => { for (const row of rows) if (row.place < 3) Object.assign(row, { place: 1, placeTo: 2 }); },
    'one end of a shared place': (rows) => { Object.assign(rows.find((row) => row.playerId === 'p1'), { place: 2, placeTo: 3 }); },
  };
  for (const [label, damage] of Object.entries(finished)) {
    const changed = structuredClone(won);
    damage(changed.placements);
    assert.deepEqual([placementsOf(changed).ranking, placementsOf(changed).placements], ['incomplete', []], label);
  }
  // Rows of a shared place that disagree on how far it reaches.
  const uneven = structuredClone(tied);
  uneven.placements.find((row) => row.playerId === 'p2').placeTo = 2;
  assert.equal(placementsOf(uneven).ranking, 'incomplete');
  // The structure is this table's own, as normalized, or nothing is said about prizes.
  for (const payouts of [{ presetId: { secret: 1 }, shares: [5000, 3000, 2000] }, { presetId: 'sng-50-30-20', shares: [5000, 3000] }, { presetId: 'custom', shares: [4000, 3000, 2000, 1000] }, 'nothing', null]) {
    const changed = structuredClone(state);
    changed.config.payouts = payouts;
    assert.deepEqual([placementsOf(changed), standingsOf(changed)], [null, null], JSON.stringify(payouts));
    assert.equal(Object.hasOwn(hudFromState(changed), 'tournament'), false);
  }
  // A seat still in play has no place while another one is too.
  const alive = structuredClone(game([500, 300, 200]));
  alive.placements.push({ playerId: 'p1', place: 1, placeTo: 1, handNo: 1, startStack: 300 });
  assert.equal(placementsOf(alive).ranking, 'incomplete');
});

test('T5: a cash game and a tournament from before placements have no standings, and their HUD is as it was', () => {
  const golden = JSON.parse(fs.readFileSync(new URL('./fixtures/rules-v2-golden/golden.json', import.meta.url), 'utf8'));
  for (const { initial } of golden.games) {
    assert.equal(standingsOf(initial), null);
    assert.equal(placementsOf(initial), null);
    assert.deepEqual(Object.keys(hudFromState(initial)), ['schemaVersion', 'handNo', 'players']);
  }
  const cash = createGame({ mode: 'cash-training', aiCount: 2, startStack: 1000, levelEvery: null, handLimit: 3 });
  assert.equal(standingsOf(cash), null);
  assert.deepEqual(Object.keys(hudFromState(cash)), ['schemaVersion', 'handNo', 'players']);
  // A cash game has none even with a list of places in its file.
  assert.deepEqual([placementsOf({ ...cash, placements: [] }), standingsOf({ ...cash, placements: [] })], [null, null]);
  // A new tournament's HUD carries them beside the same counts.
  const state = startHand(game([500, 300, 200])).state;
  const { tournament, ...rest } = hudFromState(state);
  assert.deepEqual(tournament, standingsOf(state));
  assert.deepEqual(Object.keys(rest), ['schemaVersion', 'handNo', 'players']);
});

test('T6: a size of stack has one equity, whatever the seats\' order and wherever it is read', () => {
  // ICM adds the same stacks in another order to a value a few last bits away. The first three
  // tables, all reached by folding to the big blind, have a share on the edge of the decimal
  // shown, where those bits made equal stacks, or the HUD and the replay, read differently. In
  // the last one they fall on either side of a millionth of a part.
  const orders = (rows) => (rows.length < 2 ? [rows] : rows.flatMap((row, i) => orders([...rows.slice(0, i), ...rows.slice(i + 1)]).map((rest) => [row, ...rest])));
  const small = 108172289430043;
  const deep = 1e15;
  for (const [stacks, list] of [
    [[100, 75, 125, 100], [4935, 4330, 735]],
    [[400, 425, 375], [6480, 3520]],
    [[deep, deep - small, deep + small, deep], [5000, 3000, 2000]],
    [[1866, 1727, 1532, 285], [5000, 3000, 2000]],
  ]) {
    const payouts = normalizePayouts(list, { seats: stacks.length });
    const summed = new Map(stacks.map((stack) => [stack, new Set()]));
    const read = new Map(stacks.map((stack) => [stack, new Set()]));
    for (const order of orders(stacks)) {
      const startStacks = Object.fromEntries(order.map((stack, i) => [i ? `p${i}` : 'user', stack]));
      const { start, end } = handEquities(payouts, { startStacks, endStacks: { ...startStacks } });
      const { seats } = standingsOf(game(order, { payouts: list }));
      icmEquities(order, remainingPrizes(payouts, order.length)).forEach((equity, i) => summed.get(order[i]).add(equity));
      for (const row of seats) for (const equity of [row.equity, start[row.playerId], end[row.playerId]]) read.get(row.stack).add(equity);
    }
    assert.ok([...summed.values()].some((values) => values.size > 1), `${stacks}: the order does change the sums`);
    for (const [stack, values] of read) {
      assert.equal(values.size, 1, `${stack}: ${[...values]}`);
      near([...values][0] / [...summed.get(stack)][0], 1, 'the same equity');
    }
  }
  // Worth exactly 34.85%: 64.8% for 17/48 of first place and 35.2% for 119/352 of second. Two
  // folds to the host in the big blind, as the table between hands, the replay and an abort of
  // the next hand read it.
  const played = playOut(game([400, 400, 400], { startStack: 400, payouts: [6480, 3520] }), foldRound);
  assert.deepEqual(played.seats.map((seat) => seat.stack), [425, 400, 375]);
  const equities = [
    standingsOf(played).seats[0].equity,
    handEquities(payoutsOf(played.config), played.lastHand).end.user,
    standingsOf({ ...startHand(played).state, gameOver: true, result: 'abort', hand: null, phase: 'idle' }).seats[0].equity,
  ];
  assert.deepEqual([equities, equities.map((equity) => shareText(equity, 1))], [[3485, 3485, 3485], ['34.9%', '34.9%', '34.9%']]);
  // A prize every player left is sure of is that prize, to the last bit.
  const sure = handEquities(normalizePayouts([2525, 2525, 2525, 2425], { seats: 4 }), { startStacks: { user: 500, p1: 500, p2: 500, p3: 500 }, endStacks: { user: 0, p1: 1075, p2: 475, p3: 450 } });
  assert.deepEqual(sure.end, { user: 2425, p1: 2525, p2: 2525, p3: 2525 });
  // The chips beside it are read the same way: in a winner-take-all game the two are one number.
  for (let stack = 1; stack < 2000; stack += 1) {
    const [row] = standingsOf(game([stack, 2000 - stack], { payouts: 'winner-take-all' })).seats;
    assert.deepEqual([row.chipShare, row.equity], [stack * 5, stack * 5]);
  }
});
