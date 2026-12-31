// The betting of a three-player spot with different stacks against the game engine's (issue 523): the same hands are played in both, by
// lines drawn at random and by lines written out, and who acts, what is allowed, what a call costs and what everyone has in the end agree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyAction, createGame, legalFor, startHand } from '../engine/hand.js';
import { cardInt, cardStr, scoreCards } from '../shared/poker-eval.js';
import { NODE } from '../training/solver/kernel-base.js';
import { buildThreewayTemplates } from '../training/solver/threeway-tree.js';
import { settle } from '../training/solver/threeway-utility.js';
import { random } from './helpers/solver-threeway-fixtures.mjs';

// Chips of a big blind: a chip is the unit of the solver's amounts.
const UNIT = 10_000;
const chips = (bb) => Math.round(bb * UNIT);
const sizes = (bet, raise, maxRaises) => ({ bet, raise, maxRaises });
const MENU = { 3: sizes([0.33, 0.75], [0.6], 2), 2: sizes([0.5], [0.6], 3) };
const DECK = Array.from({ length: 49 }, (_, card) => card);

/**
 * A hand of three in the engine, at its flop: everyone has called one big blind, and `behind` (chips) is what each has left, in the order
 * they act (small blind, big blind, button). `cards`: the deck.
 */
function flopOf(behind, cards) {
  const game = createGame({ aiCount: 2, blinds0: [UNIT / 2, UNIT], startStack: 200 * UNIT });
  const button = (game.button + 1) % 3;
  const seats = [1, 2, 3].map((k) => (button + k) % 3);
  seats.forEach((seat, p) => { game.seats[seat].stack = behind[p] + UNIT; });
  let state = startHand(game, { deck: cards.map(cardStr) }).state;
  assert.equal(state.button, button);
  const ids = seats.map((seat) => state.seats[seat].playerId);
  const table = {
    ids,
    get state() { return state; },
    act(p, action, to) { state = applyAction(state, ids[p], action, to).state; },
    legal: () => legalFor(state),
    stacks: () => ids.map((id) => state.seats.find(({ playerId }) => playerId === id).stack),
  };
  table.act(2, 'call');
  table.act(0, 'call');
  table.act(1, 'check');
  return table;
}

/** What each has at an end by the solver's settlement: the hands' strengths say who wins each part. */
function stacksAt(behind, pot, commit, alive, strength) {
  const { main, side, deep, sure, sureTo } = settle(pot, commit, alive);
  const back = [0, 0, 0];
  const share = (money, set) => {
    if (!(money > 0)) return;
    const among = [0, 1, 2].filter((p) => (set >> p) & 1);
    const best = Math.max(...among.map((p) => strength[p]));
    const winners = among.filter((p) => strength[p] === best);
    for (const p of winners) back[p] += money / winners.length;
  };
  share(main, alive);
  share(side, deep);
  if (sureTo >= 0) back[sureTo] += sure;
  assert.equal(main + side + sure, pot + commit[0] + commit[1] + commit[2], 'every chip is somebody\'s');
  return behind.map((stack, p) => stack - commit[p] + back[p]);
}

/**
 * Plays one hand through the engine and the tree together. `choose(actions, player)`: the index of the action. Counts in `seen` what the
 * hand came to. Fails at the first difference.
 */
function playBoth({ behind, cards, choose, menu = MENU, seen = {} }) {
  const count = (what) => { seen[what] = (seen[what] ?? 0) + 1; };
  const what = `behind ${behind}`;
  const table = flopOf(behind, cards);
  const pot = 3 * UNIT;
  const set = buildThreewayTemplates({ street: 'flop', pot: 3, stacks: behind.map((stack) => stack / UNIT), sizes: menu, deck: DECK });
  let t = set.root;
  let node = 0;
  let raises = 0;
  const line = [];
  for (;;) {
    const T = set.templates[t];
    const commit = [0, 1, 2].map((p) => chips(T.commitAt[3 * node + p]));
    const alive = T.aliveAt[node];
    const where = `${what}, ${line.join(' ')}`;
    if (T.kind[node] === NODE.EXIT) { t = T.exitTemplate[T.exitIndex[node]]; node = 0; raises = 0; line.push('/'); continue; }
    if (T.kind[node] !== NODE.DECISION) {
      const { state } = table;
      assert.ok(state.hand === null || legalFor(state).handOver === true || !legalFor(state).toAct, `${where}: the engine goes on`);
      const { board, holes } = state.hand ?? state.lastHand;
      const strength = table.ids.map((id) => (T.kind[node] === NODE.SHOWDOWN ? scoreCards([...holes[id], ...board].map(cardInt)) : 1));
      const expected = stacksAt(behind, pot, commit, alive, strength);
      // (An odd chip of a pot that is shared goes to one of the winners.)
      table.stacks().forEach((stack, p) => assert.ok(Math.abs(stack - expected[p]) < 1, `${where}: the engine leaves ${table.stacks()}, the tree ${expected}`));
      const { side, sure } = settle(pot, commit, alive);
      if (T.kind[node] === NODE.SHOWDOWN) count(side > 0 ? 'side pot' : sure > 0 ? 'left over' : 'one pot');
      return { stacks: table.stacks(), commit, alive, line };
    }
    const p = T.player[node];
    const { actions, toCall } = T.meta[T.decisionIndex[node]];
    const legal = table.legal();
    count('decisions');
    assert.equal(legal.toAct, table.ids[p], `${where}: who acts`);
    const call = actions.find(({ kind }) => kind === 'call');
    assert.equal(legal.canCheck, call === undefined, `${where}: a check`);
    assert.equal(chips(toCall), call ? legal.callAmount : 0, `${where}: what a call costs`);
    if (call) assert.equal(chips(call.to) - commit[p], legal.callAmount, `${where}: what a call comes to`);
    const up = actions.filter(({ kind }) => ['bet', 'raise', 'allin'].includes(kind));
    const others = [0, 1, 2].filter((q) => q !== p && (alive >> q) & 1);
    const cap = Math.min(behind[p], Math.max(...others.map((q) => behind[q])));
    if (!legal.canRaise) {
      assert.deepEqual(up, [], `${where}: a raise the engine does not allow`);
      if (call && cap > Math.max(...commit)) count('not open again');
    } else if (cap > Math.max(...commit)) {
      // Money that somebody could still call: it can be raised unless the menu's raises are used up.
      if (up.length > 0) count('raise offered');
      else { assert.ok(call && raises >= menu[others.length + 1].maxRaises, `${where}: the engine allows a raise and the tree has none`); count('raises used up'); }
    }
    const a = choose(actions, p, { commit, raises });
    const action = actions[a];
    line.push(`${p}:${action.kind}${action.to ?? ''}`);
    if (!up.includes(action)) table.act(p, action.kind);
    else {
      if (call) raises += 1;
      // The engine counts from the start of the street.
      const before = commit[p] - (table.state.hand.bets[table.ids[p]] ?? 0);
      let to = chips(action.to) - before;
      if (to < legal.minRaiseTo) {
        if (to === legal.maxRaiseTo) count('short all-in');
        else {
          // All that anybody can call, less than the engine's least raise: it is made that much, or all in, and what is above comes back.
          assert.equal(chips(action.to), cap, `${where}: ${to} is no raise, the least is ${legal.minRaiseTo}`);
          to = Math.min(legal.minRaiseTo, legal.maxRaiseTo);
          count('above what can be called');
        }
      }
      table.act(p, 'raise', to);
    }
    node = T.kids[T.childStart[node] + a];
  }
}

const shuffled = (rnd) => {
  const deck = Array.from({ length: 52 }, (_, card) => card);
  for (let i = 51; i > 0; i -= 1) { const j = Math.floor(rnd() * (i + 1)); [deck[i], deck[j]] = [deck[j], deck[i]]; }
  return deck;
};

test('lines drawn at random go the same way in the engine: who acts, what is allowed, what a call costs, what everyone has in the end', () => {
  const rnd = random(3);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const seen = {};
  for (let hand = 0; hand < 3000; hand += 1) {
    const behind = [0, 1, 2].map(() => Math.round(rnd() * pick([1, 4, 12, 40]) * UNIT) + pick([UNIT, 3000, 2 * UNIT]));
    if (hand % 3 === 0) behind[1] = behind[0];
    playBoth({ behind, cards: shuffled(rnd), choose: (actions) => Math.floor(rnd() * actions.length), seen });
  }
  // Each of these came up, and often enough to mean something.
  for (const [what, least] of Object.entries({ decisions: 5000, 'side pot': 300, 'left over': 50, 'one pot': 100, 'raise offered': 3000, 'not open again': 50, 'short all-in': 150, 'above what can be called': 30, 'raises used up': 5 })) {
    assert.ok(seen[what] >= least, `${what}: ${seen[what]} times`);
  }
});

/** The actions of a written line, in order: 'fold', 'check', 'call', 'allin' or an amount in big blinds. */
const written = (steps, offered = []) => {
  const left = [...steps];
  return (actions, p) => {
    const step = left.shift();
    offered.push(`${p}:${actions.map(({ kind, to }) => (to === null ? kind : `${kind}${to}`)).join(' ')}`);
    const at = actions.findIndex(({ kind, to }) => (typeof step === 'number' ? to === step && kind !== 'call' : kind === step));
    assert.ok(at >= 0, `${step} is not one of ${offered.at(-1)}`);
    return at;
  };
};
const LADDER = shuffled(random(11));

test('a bet of less than a big blind is possible all in, and who has yet to act may raise it', () => {
  const offered = [];
  const { commit } = playBoth({ behind: [5000, 20_000, 20_000], cards: LADDER, choose: written(['allin', 'call', 'call', 'check', 'check', 'check', 'check'], offered) });
  assert.deepEqual(commit, [5000, 5000, 5000]);
  assert.match(offered[1], /^1:fold call0\.5 .*allin2$/);
});

test('after an opening all-in of less than a big blind the least raise is a big blind more, where the menu asks for less', () => {
  // (A raise of 0.1 of the pot is less than that. The pot is 3.)
  const menu = { 3: sizes([0.33], [0.1], 2), 2: sizes([0.33], [0.1], 2) };
  const offered = [];
  const { commit } = playBoth({ behind: [1000, 100_000, 100_000], cards: LADDER, menu, choose: written(['allin', 1.1, 'call', 'check', 'check', 'check', 'check'], offered) });
  assert.deepEqual([offered[1], commit], ['1:fold call0.1 raise1.1', [1000, 11_000, 11_000]]);
});

test('a short all-in does not open the betting again; a full raise behind it does', () => {
  const menu = { 3: sizes([0.33], [0.6], 3), 2: sizes([0.33], [0.6], 3) };
  const behind = [100_000, 100_000, 15_000];
  // 1 bets a big blind, 2 is all in for half of one more, 0 calls: 1 may only call that.
  const short = [];
  playBoth({ behind, cards: LADDER, menu, choose: written(['check', 1, 'allin', 'call', 'call', 'check', 'check', 'check', 'check'], short) });
  assert.equal(short[4], '1:fold call1.5');
  // 0 raises instead, by more than a big blind: 1 may raise once more. The third raise is the last that the menu has.
  const full = [];
  playBoth({ behind, cards: LADDER, menu, choose: written(['check', 1, 'allin', 5.7, 'fold'], full) });
  assert.match(full[4], /^1:fold call5\.7 allin10$/);
  assert.match(short[3], /^0:fold call1\.5 raise5\.7/);
});

test('the deepest player bets no more than somebody can call, also where that is less than the engine\'s least bet or raise', () => {
  // The most that the two others have: 0.5. The engine takes 1 of player 0's 3 or, where it has less than 1 itself, all of it.
  for (const first of [30_000, 7500]) {
    const offered = [];
    const { stacks, commit } = playBoth({ behind: [first, 5000, 2500], cards: LADDER, choose: written(['allin', 'call', 'call'], offered) });
    assert.deepEqual([offered[0], commit], ['0:check allin0.5', [5000, 5000, 2500]]);
    assert.equal(stacks.reduce((a, b) => a + b, 0), first + 7500 + 3 * UNIT);
  }
});

test('what a player who folded has put in above the shortest stack goes to the one who is left with it', () => {
  // 0 bets 1 and 1 calls; 2 is all in for half of it. On the next street 0 goes all in and 1 folds.
  const { stacks, commit, alive } = playBoth({ behind: [100_000, 100_000, 5000], cards: LADDER, menu: { 3: sizes([0.33], [1], 2), 2: sizes([0.33], [1], 2) },
    choose: written([1, 'call', 'call', 'allin', 'fold']) });
  assert.deepEqual([commit[1], commit[2], alive], [10_000, 5000, 5]);
  // The main pot is 3 + 3 x 0.5; what is above it, 0.5 of player 1 and all of player 0's, is player 0's.
  assert.ok(stacks[0] >= 100_000 + 5000, `${stacks}`);
});
