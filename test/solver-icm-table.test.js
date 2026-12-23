// The ICM utility of a tournament spot (#445 PR-C): what each terminal of the subgame is worth to each player, in big blinds
// of prize-equivalent chips, against the state where the two players split the starting pot. The expectations below are
// computed here, from every finishing order (no shared/icm.js, no icm-value.js), on stacks written out by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import { icmModel } from '../training/solver/icm-table.js';

const sum = (values) => values.reduce((a, b) => a + b, 0);

// Every finishing order of the seats with chips, each with its Malmuth-Harville probability; a seat with none finished
// below them (in this subgame at most one seat busts in a hand, so there is no order among the busted to settle).
function prizeValues(stacks, prizes) {
  const out = stacks.map(() => 0);
  const live = stacks.map((stack, seat) => seat).filter((seat) => stacks[seat] > 0);
  const walk = (left, place, probability) => {
    if (left.length === 0) return;
    const total = sum(left.map((seat) => stacks[seat]));
    for (const seat of left) {
      const p = probability * stacks[seat] / total;
      out[seat] += p * (prizes[place] ?? 0);
      walk(left.filter((other) => other !== seat), place + 1, p);
    }
  };
  walk(live, 0, 1);
  const busted = stacks.map((stack, seat) => seat).filter((seat) => stacks[seat] === 0);
  assert.ok(busted.length <= 1, 'one bust at most');
  for (const seat of busted) out[seat] = prizes[live.length] ?? 0;
  return out;
}

// What a player's end stacks are worth against the half-pot state, in big blinds of prize-equivalent chips.
function expected({ stacks, pot, seats, payouts }, end) {
  const base = stacks.map((stack, seat) => (seats.includes(seat) ? stack + pot / 2 : stack));
  const chips = sum(base);
  assert.ok(Math.abs(sum(end) - chips) < 1e-9, 'no chip is made or lost');
  const before = prizeValues(base, payouts);
  const after = prizeValues(end, payouts);
  const pool = sum(payouts);
  return seats.map((seat) => (after[seat] - before[seat]) * chips / pool);
}

const close = (actual, want, what) => {
  assert.equal(actual.length, want.length, what);
  // Every index, each a finite number (a hole or a null is no value, not a zero).
  for (let i = 0; i < want.length; i += 1) {
    assert.ok(Number.isFinite(actual[i]) && Math.abs(actual[i] - want[i]) <= 1e-9 * Math.max(1, Math.abs(want[i])), `${what} [${i}]: ${actual[i]} against ${want[i]}`);
  }
};

// Three seats, two paid: the third seat is the bubble. Player 0 (seat 0) has 10 behind, player 1 (seat 1) 15 (5 of them
// can never be put in: the effective stack is 10), seat 2 folded with 20 behind; 10 in the pot.
const BUBBLE = { stacks: [10, 15, 20], pot: 10, seats: [0, 1], payouts: [6500, 3500] };
const spotOf = ({ stacks, pot, seats, payouts }) => ({ pot, stack: Math.min(stacks[seats[0]], stacks[seats[1]]),
  utility: { kind: 'icm', stacks, payouts, seats } });

test('a fold: the folder keeps what it did not put in, the other gets the pot and its own chips back', () => {
  const model = icmModel(spotOf(BUBBLE));
  // Player 0 folds having put in nothing (amount = pot/2 + 0): 10, 15 + 10, 20.
  close(model.terminal('fold', 0, 5).u, expected(BUBBLE, [10, 25, 20]), 'p0 folds at 0');
  // Player 1 folds having put in 3 (amount 5 + 3): player 0 has 10 + 10 + 3, player 1 15 - 3.
  close(model.terminal('fold', 1, 8).u, expected(BUBBLE, [23, 12, 20]), 'p1 folds at 3');
  // Player 0 folds having put in 6.5 against a raise: 3.5 left; player 1 15 + 10 + 6.5.
  close(model.terminal('fold', 0, 11.5).u, expected(BUBBLE, [3.5, 31.5, 20]), 'p0 folds at 6.5');
});

test('a showdown: the winner takes the pot and the other\'s chips, a tie splits the pot; an all-in loser busts and takes the place below', () => {
  const model = icmModel(spotOf(BUBBLE));
  // Both put in 4 (amount 9).
  const four = model.terminal('showdown', null, 9);
  close([four.win[0], four.lose[1]], expected(BUBBLE, [24, 11, 20]), 'p0 wins at 4');
  close([four.lose[0], four.win[1]], expected(BUBBLE, [6, 29, 20]), 'p1 wins at 4');
  close(four.tie, expected(BUBBLE, [15, 20, 20]), 'tie at 4');
  assert.deepEqual(four.tie, [0, 0], 'a tie is the half-pot state itself');
  // All in (10 each, amount 15): player 0 loses everything and finishes third, which pays nothing.
  const all = model.terminal('showdown', null, 15);
  close([all.lose[0], all.win[1]], expected(BUBBLE, [0, 35, 20]), 'p1 wins all in');
  close([all.win[0], all.lose[1]], expected(BUBBLE, [30, 5, 20]), 'p0 wins all in');
  // The bubble: losing all in costs player 0 more than winning it gains.
  assert.ok(-all.lose[0] > all.win[0]);
});

test('nine seats, every place paid (the final table split, written out): folds and showdowns against every order of nine', () => {
  // The cutoff (seat 6, 22.5 behind) against the big blind (seat 8, 14 behind); 9 in the pot; seven seats out of it.
  const table = { stacks: [31, 18, 44.5, 9, 27, 12.5, 22.5, 39, 14], pot: 9, seats: [6, 8], payouts: [2800, 1850, 1350, 1050, 850, 700, 580, 450, 370] };
  const model = icmModel(spotOf(table));
  const end = (cutoff, blind) => table.stacks.map((stack, seat) => (seat === 6 ? cutoff : seat === 8 ? blind : stack));
  // The big blind folds having put in 3 (amount 4.5 + 3); the cutoff calls it all in and both put in 14 (amount 18.5).
  close(model.terminal('fold', 1, 7.5).u, expected(table, end(22.5 + 9 + 3, 11)), 'the big blind folds at 3');
  const all = model.terminal('showdown', null, 18.5);
  close([all.win[0], all.lose[1]], expected(table, end(22.5 + 9 + 14, 0)), 'the cutoff wins all in: the big blind is ninth');
  close([all.lose[0], all.win[1]], expected(table, end(8.5, 14 + 9 + 14)), 'the big blind wins all in');
  // Every place paid: busting is ninth's prize, more than nothing, and still a loss.
  assert.ok(all.lose[1] < 0 && all.lose[1] > -(14 + 4.5));
});

test('a bust in a structure that pays every place is worth the prize of the place below the survivors', () => {
  const paid = { stacks: [8, 8, 30], pot: 6, seats: [1, 0], payouts: [5000, 3000, 2000] };
  const model = icmModel(spotOf(paid));
  // seats [1, 0]: player 0 is seat 1, player 1 seat 0. Both all in for 8 (amount 3 + 8); player 0 (seat 1) wins.
  const all = model.terminal('showdown', null, 11);
  close([all.win[0], all.lose[1]], expected(paid, [0, 22, 30]), 'seat 1 wins, seat 0 busts third');
});

test('winner-take-all is chip EV: every terminal is worth the chips it moves', () => {
  for (const stacks of [[10, 15, 20], [40, 40, 5, 77.5], [3.25, 9, 12, 12, 0.5, 100]]) {
    const spot = { stacks, pot: 7.5, seats: [0, 1], payouts: [10000] };
    const model = icmModel(spotOf(spot));
    const reach = Math.min(stacks[0], stacks[1]);
    for (const c of [0, 1.25, reach / 2, reach]) {
      const amount = spot.pot / 2 + c;
      for (const folder of [0, 1]) {
        const want = folder === 0 ? [-amount, amount] : [amount, -amount];
        close(model.terminal('fold', folder, amount).u, want, `fold ${folder} at ${c}`);
      }
      const showdown = model.terminal('showdown', null, amount);
      close(showdown.win, [amount, amount], `win at ${c}`);
      close(showdown.lose, [-amount, -amount], `lose at ${c}`);
      close(showdown.tie, [0, 0], `tie at ${c}`);
    }
  }
});

test('the value of folding now and of the pot at a decision: chip EV gives the pot at the node', () => {
  const chip = icmModel(spotOf({ stacks: [10, 15, 20], pot: 10, seats: [0, 1], payouts: [10000] }));
  for (const commit of [[0, 0], [3, 0], [3, 9], [10, 10]]) {
    for (const p of [0, 1]) {
      close([chip.foldValue(p, commit)], [-(10 / 2 + commit[p])], `fold value ${p} ${commit}`);
      close([chip.potValue(p, commit)], [10 + commit[0] + commit[1]], `pot value ${p} ${commit}`);
    }
  }
  const bubble = icmModel(spotOf(BUBBLE));
  for (const commit of [[0, 0], [3, 0], [6.5, 3]]) {
    for (const p of [0, 1]) {
      const fold = bubble.terminal('fold', p, 5 + commit[p]).u[p];
      const other = bubble.terminal('fold', 1 - p, 5 + commit[1 - p]).u[p];
      close([bubble.foldValue(p, commit)], [fold], `bubble fold value ${p} ${commit}`);
      close([bubble.potValue(p, commit)], [other - fold], `bubble pot value ${p} ${commit}`);
      assert.ok(bubble.potValue(p, commit) > 0);
    }
  }
});

test('amounts to the fourth decimal, the pot\'s half included, are whole chip units', () => {
  // A pot whose half has a fifth decimal and a bet to the fourth: the values are those of the same chips unscaled.
  const odd = { stacks: [12.3457, 20.0001, 7.0003], pot: 10.0001, seats: [0, 1], payouts: [6000, 4000] };
  const model = icmModel(spotOf(odd));
  const half = odd.pot / 2;
  close(model.terminal('fold', 1, half + 2.0003).u, expected(odd, [12.3457 + 10.0001 + 2.0003, 20.0001 - 2.0003, 7.0003]), 'odd fold');
  const all = model.terminal('showdown', null, half + 12.3457);
  close([all.lose[0], all.win[1]], expected(odd, [0, 20.0001 + 10.0001 + 12.3457, 7.0003]), 'odd all in');
  close(all.tie, [0, 0], 'odd tie');
});
