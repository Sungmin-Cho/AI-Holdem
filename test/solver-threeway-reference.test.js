// The three-player solver against one that counts deals one by one (helpers/solver-threeway-reference.mjs), and what must
// hold of its answers whatever the spot (issue 521).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HAND_CLASSES, cardStr } from '../shared/poker-eval.js';
import { createLocalThreeway } from '../training/solver/threeway-split.js';
import { makeThreeway, prepareThreewaySpot } from '../training/solver/threeway-spot.js';
import { THREEWAY_TREES } from '../training/solver/threeway-tree.js';
import { threewayModel } from '../training/solver/threeway-utility.js';
import { even, cellsOf, decisionsOf, farthest, handsOf, ints, measuredSpec, rangeOn, writeStrategy } from './helpers/solver-threeway-fixtures.mjs';
import { slowThreeway } from './helpers/solver-threeway-reference.mjs';

const LOW = ['8s', '3d', '4c', '7h', '2s'];
/** The reference's key of a decision of decisionsOf: the actions by number and the cards. */
function keysOf(spot) {
  const byNumber = new Map();
  const { templates, root, deck } = spot.templateSet;
  const visit = (t, node, where, key, dealt) => {
    const T = templates[t];
    if (T.decisionIndex[node] >= 0) {
      byNumber.set(key, { address: { ...where, node }, player: T.player[node], actions: T.childCount[node], dealt });
      for (let a = 0; a < T.childCount[node]; a += 1) visit(t, T.kids[T.childStart[node] + a], where, `${key} ${a}`, dealt);
    } else if (T.exitIndex[node] >= 0) {
      const e = T.exitIndex[node];
      Array.from(deck).filter((card) => !dealt.includes(card)).forEach((card, k) => visit(T.exitTemplate[e], 0,
        where.slot === -1 ? { slot: e, deal: k, exit: -1, next: -1 } : { ...where, exit: e, next: k }, `${key} ${card}`, [...dealt, card]));
    }
  };
  visit(root, 0, { slot: -1, deal: -1, exit: -1, next: -1 }, '', []);
  return byNumber;
}

const ICM = { kind: 'icm', stacks: [6.1, 6.1, 6.1, 14, 3], starts: [8.6, 8.8, 8.33, 14.5, 3], payouts: [5000, 3000, 2000], seats: [0, 1, 2] };
const POT = 7.93; // the starts less the stacks
const HANDS = {
  river: [handsOf(['AsAd', 'KhQh', '8h7d', '6c5c', 'JcTc'], [1, 0.8, 0.45, 1, 0.33]), handsOf(['KsKd', 'AhQh', '8d7s', '6c5d'], [1, 0.7, 1, 0.21]), handsOf(['QsQd', 'JhTh', '9h9d', 'AsKh'], [0.9, 1, 0.35, 1])],
  turn: [handsOf(['AsAd', 'KhQh', '6c5c'], [1, 0.8, 0.45]), handsOf(['KsKd', 'AhQh', '8d7s'], [1, 0.7, 1]), handsOf(['QsQd', 'JhTh', 'AsKh'], [0.9, 1, 0.35])],
  flop: [handsOf(['AsAd', '6c5c'], [1, 0.45]), handsOf(['KsKd', 'AhQh'], [1, 0.7]), handsOf(['QsQd', 'AsKh'], [0.9, 0.35])],
};
/** Hands of a spot that was measured, `count` a player: on most lines some hand meets nobody, or nobody in one of the orders. */
function fewOf(count, seed) {
  const full = prepareThreewaySpot(measuredSpec({ trio: 'btn', street: 'turn', tree: 'small', depth: '20', icm: true }));
  let state = seed;
  const next = (n) => { state = (state * 48271) % 2147483647; return Math.floor((state / 2147483647) * n); };
  const hands = full.hands.map((h) => {
    const picked = new Set();
    while (picked.size < count) picked.add(next(h.c1.length));
    const at = [...picked].sort((a, b) => a - b);
    return { c1: Uint8Array.from(at, (i) => h.c1[i]), c2: Uint8Array.from(at, (i) => h.c2[i]), weight: Float64Array.from(at, (i) => h.weight[i]), cls: new Uint8Array(count) };
  });
  return { board: full.board, pot: full.pot, hands, utility: full.utility };
}
// Every iteration starts from the reference's storage. Left alone the two part after a few: where two actions are worth the same
// to a hand but not nothing, its regret is what each of them rounds to, and on the sign of that hangs whether it plays one action
// or both the next time. (Where they are worth nothing both have 0. The hands of `fewOf` are there for that: 1e-17 for it is a
// regret off by a tenth of a big blind an iteration later.) (A regret of the kernel after a card is one of the subgame that begins with that card: the
// chance of the card, the same for every hand, is taken when its value goes up. Hence CHANCE.)
const CHANCE = { river: [1], turn: [1, 52 - 4 - 6], flop: [1, 52 - 3 - 6, (52 - 3 - 6) * (52 - 4 - 6)] };
// On the flop everyone is all in with any bet: the smallest three-street game there is.
for (const [name, street, tree, stack, iterations, utility, other = null] of [['river', 'river', 'large', 23.7, 5, null], ['river in prizes', 'river', 'medium', 6.1, 5, ICM], ['turn', 'turn', 'medium', 6.1, 4, null],
  ['turn in prizes', 'turn', 'small', 6.1, 4, ICM], ['flop', 'flop', 'small', 2.63, 1, null], ['hands that hardly meet', 'turn', 'small', 17.5, 2, ICM, () => fewOf(7, 23)],
  // With a side pot, each player in turn the one with less. (A flop takes long and has every seat, but not every seat in both.)
  ...[0, 1, 2].flatMap((short) => [['river', 'large', 2.2, 23.7, 4], ['river', 'medium', 3.3, 8.1, 5], ['turn', 'small', 2.4, 6.1, 2], ['flop', 'small', 1.2, 2.63, 1]].flatMap(([street, tree, less, more, iterations]) => (street !== 'flop' ? [false, true] : [short > 0]).map((icm) => {
    const stacks = [0, 1, 2].map((p) => (p === short ? less : more));
    // (Each has put in something else before, and one has more than anybody can call.)
    const behind = [...stacks.map((x, p) => (p === (short + 1) % 3 ? x + 3.2 : x)), 14, 3];
    const utility = { kind: 'icm', stacks: behind, starts: behind.map((x, seat) => Math.round((x + [2.5, 2.7, 2.23, 0.5, 0][seat]) * 1e4) / 1e4), payouts: [5000, 3000, 2000], seats: [0, 1, 2] };
    return [`${street}, ${tree}, a side pot over player ${short}${icm ? ' in prizes' : ''}`, street, tree, null, iterations, icm ? utility : null, () => ({ stacks })];
  })))]) {
  test(`every regret, sum, value and gain is that of counting the deals one by one: ${name}`, () => {
    const board = LOW.slice(0, { flop: 3, turn: 4, river: 5 }[street]);
    const spot = makeThreeway({ street, board: ints(board), pot: POT, stacks: even(stack ?? 1), hands: HANDS[street], sizes: THREEWAY_TREES[tree], utility, ...other?.() });
    const slow = slowThreeway(spot);
    assert.ok(Math.abs(slow.weight - spot.triples) <= 1e-12);
    const { solver, pages } = createLocalThreeway({ spot });
    const storage = pages();
    const keys = keysOf(spot);
    const isDealt = (dealt) => slow.some((held) => !dealt.some((card) => held.includes(card)));
    /** fn(kind, the kernel's page, its cell, the reference's cells, its cell, chance) for every cell of a hand that can be there. */
    const everyCell = (fn) => {
      let cells = 0;
      for (const [key, { address, player, actions, dealt }] of keys) {
        const reference = slow.cells.get(key);
        if (!reference) { assert.ok(!isDealt(dealt), `the reference has not been at ${key}`); continue; }
        const { page, at } = cellsOf(spot, address);
        const { c1, c2 } = spot.hands[player];
        const n = c1.length;
        for (let i = 0; i < n; i += 1) {
          // What the cells of a hand that holds a card dealt since the start say is never read.
          if (dealt.includes(c1[i]) || dealt.includes(c2[i])) continue;
          for (let a = 0; a < actions; a += 1) for (const kind of ['regrets', 'sums']) fn(kind, storage[kind][page], at + a * n + i, reference[kind], a * n + i, kind === 'sums' ? 1 : CHANCE[street][dealt.length], key);
          cells += actions;
        }
      }
      return cells;
    };
    for (let it = 0; it < iterations; it += 1) {
      if (it > 0) everyCell((kind, page, x, reference, y, chance) => { page[x] = reference[y] * chance; });
      solver.iterate();
      slow.iterate();
      const cells = everyCell((kind, page, x, reference, y, chance, key) => {
        const expected = reference[y] * chance;
        assert.ok(Math.abs(page[x] - expected) <= 1e-6 * (1 + Math.abs(expected)), `iteration ${it + 1}, ${kind} ${key} cell ${y}: ${page[x]} for ${expected}`);
      });
      assert.ok(cells > (street === 'river' ? 150 : 5000), `${cells} cells`);
      const [mine, theirs] = [solver.gains(), slow.gains()];
      assert.ok(farthest(mine.values, theirs.values) <= 1e-7, `values ${mine.values} for ${theirs.values}`);
      assert.ok(farthest(mine.gains, theirs.gains) <= 1e-7, `gains ${mine.gains} for ${theirs.gains}`);
      assert.ok(Math.min(...theirs.gains) >= 0 && Math.max(...theirs.gains) > 0.01);
    }
    assert.ok(slow.farthestChance <= 1e-12, 'the next card is some card, for every deal');
    assert.ok([...slow.cells.keys()].every((key) => keys.has(key)), 'the same decisions');
  });
}

test('in prizes a player gains what a better answer is worth', () => {
  // Three players of 5 BB with 2.5 in and prizes of 60 and 40: aces against kings and queens, everyone checks. The aces have
  // the pot (10 chips, the others 2.5) and would have more all in, if the kings call and the queens fold.
  const UTILITY = { kind: 'icm', stacks: [2.5, 2.5, 2.5], starts: [5, 5, 5], payouts: [6000, 4000], seats: [0, 1, 2] };
  const spot = makeThreeway({ street: 'river', board: ints(LOW), pot: 7.5, stacks: even(2.5), hands: [handsOf(['AsAd']), handsOf(['KsKd']), handsOf(['QsQd'])], sizes: THREEWAY_TREES.small, utility: UTILITY });
  const { solver, pages } = createLocalThreeway({ spot });
  for (const [key, { address, player, actions }] of decisionsOf(spot)) {
    const calls = player === 1 && key.includes('allin');
    writeStrategy(spot, pages(), address, actions.map(({ kind }) => (kind === (key.includes('allin') ? (calls ? 'call' : 'fold') : 'check') ? 1 : 0)));
  }
  const { gains, values } = solver.gains();
  // Checked down: 7.6 BB of prizes for 10 chips of 15 against two of 2.5; all in and called by one: 12.5 against 2.5, 8.5 BB.
  assert.ok(farthest(values, [2.6, -1.3, -1.3]) <= 1e-12, String(values));
  assert.ok(Math.abs(gains[0] - 0.9) <= 1e-12, String(gains));
  // The pot is worth 7.6 with it less 41/14 with the others sharing it (2.5 against 6.25 and 6.25): 327/70.
  const worth = threewayModel(spot).potValue(0);
  assert.ok(Math.abs(worth - 327 / 70) <= 1e-12, String(worth));
  assert.ok(Math.abs(gains[0] / worth - 21 / 109) <= 1e-12);
});

test('a hand that holds the card dealt brings nothing up from under it', () => {
  // The first player has one hand, and it holds the ace of spades: with that card dealt there is nothing below for it, whatever
  // stands in its cells there; with the others the pot is its by a bet that is called.
  const spot = makeThreeway({ street: 'turn', board: ints(LOW.slice(0, 4)), pot: POT, stacks: even(6.1), hands: [handsOf(['AsAd']), handsOf(['KsKd', 'AhQh'], [1, 0.7]), handsOf(['QsQd', 'JhTh'])], sizes: THREEWAY_TREES.medium });
  const { solver, pages } = createLocalThreeway({ spot });
  for (let it = 0; it < 4; it += 1) solver.iterate();
  const before = solver.gains();
  let written = 0;
  const holds = ints(['As', 'Ad']);
  for (const { address, player, actions, dealt } of keysOf(spot).values()) {
    if (player !== 0 || !dealt.some((card) => holds.includes(card))) continue;
    const { page, at } = cellsOf(spot, address);
    for (let a = 0; a < actions; a += 1) { pages().regrets[page][at + a] = 100 * (a + 1); pages().sums[page][at + a] = 100 * (actions - a); }
    written += 1;
  }
  assert.ok(written > 20, `${written}`);
  assert.deepEqual(solver.gains(), before);
});

/** The regrets of the first decision, hand by hand: [i][action]. */
function firstRegrets(spot, storage) {
  const { page, at } = cellsOf(spot, { slot: -1, deal: -1, exit: -1, next: -1, node: 0 });
  const n = spot.hands[0].c1.length;
  const actions = spot.templateSet.templates[spot.templateSet.root].childCount[0];
  return Array.from({ length: n }, (_, i) => Array.from({ length: actions }, (__, a) => storage.regrets[page][at + a * n + i]));
}

test('where all three always tie, a check and a bet that is called are worth the same: neither is played more', () => {
  const royal = ['As', 'Ks', 'Qs', 'Js', 'Ts'];
  const lists = [[{ 22: 1 }, { A9s: 1 }, { '92o': 1 }], [{ 22: 1 }, { A9s: 0.7 }, { '92o': 0.3 }], [{ A2s: 1 }, { AA: 1 }, { 22: 1, K2s: 1, Q2s: 1 }], [{ A2s: 0.9 }, { AA: 0.37 }, { 22: 0.11, K2s: 1, Q2s: 0.6 }]];
  for (const utility of [null, ICM]) for (const ranges of lists) for (const turn of [0, 1, 2]) {
    const hands = [0, 1, 2].map((p) => rangeOn(ranges[(p + turn) % 3], royal));
    const spot = makeThreeway({ street: 'river', board: ints(royal), pot: POT, stacks: even(6.1), hands, sizes: THREEWAY_TREES.small, utility });
    const { solver, pages } = createLocalThreeway({ spot });
    // The two others check, and call whatever is bet.
    for (const { address, player, actions } of decisionsOf(spot).values()) {
      if (player === 0) continue;
      const { page, at } = cellsOf(spot, address);
      const n = hands[player].c1.length;
      actions.forEach(({ kind }, a) => { if (kind === 'check' || kind === 'call') pages().regrets[page].fill(1, at + a * n, at + (a + 1) * n); });
    }
    solver.iterate();
    for (const regrets of firstRegrets(spot, pages())) {
      assert.ok(regrets.length > 1);
      assert.deepEqual(regrets, regrets.map(() => 0), `${JSON.stringify(ranges)} from ${turn}${utility ? ', in prizes' : ''}`);
    }
  }
});

test('a hand that the others can hardly meet plays by the deals there are', () => {
  // The others have aces nearly always, and AcAd leaves them none: what it meets is KJs and KTs, once in 10^8.
  const text = ['As', 'Ah', 'Ks', 'Kh', 'Qs'];
  const aces = Object.fromEntries(HAND_CLASSES.filter((cls) => cls[0] === 'A').map((cls) => [cls, 1]));
  const hands = [rangeOn({ AA: 1, 22: 0.0001 }, text), rangeOn({ ...aces, KJs: 0.0001 }, text), rangeOn({ ...aces, KTs: 0.0001 }, text)];
  const spot = makeThreeway({ street: 'river', board: ints(text), pot: 9, stacks: even(1), hands, sizes: THREEWAY_TREES.small });
  const i = Array.from(hands[0].c1).findIndex((card) => cardStr(card)[0] === 'A');
  const { solver, pages } = createLocalThreeway({ spot });
  const slow = slowThreeway(spot);
  solver.iterate();
  slow.iterate();
  const root = [...slow.cells.entries()].find(([key]) => key === '')[1];
  const n = hands[0].c1.length;
  firstRegrets(spot, pages())[i].forEach((regret, a) => {
    const expected = root.regrets[a * n + i];
    assert.ok(Math.abs(expected) > 1e-10 && Math.abs(expected) < 1e-6, `${expected}`);
    assert.ok(Math.abs(regret / expected - 1) <= 1e-2, `action ${a}: ${regret} for ${expected}`);
  });
  // ... and what it does from then on is what the deals say.
  const sum = (list) => list.reduce((total, x) => total + x, 0);
  for (let it = 2; it <= 6; it += 1) {
    solver.iterate();
    slow.iterate();
    const cells = firstRegrets(spot, pages())[i].map((x) => Math.max(0, x));
    const theirs = cells.map((_, a) => Math.max(0, root.regrets[a * n + i]));
    assert.ok(sum(cells) > 0 && sum(theirs) > 0, `after ${it}`);
    cells.forEach((x, a) => assert.ok(Math.abs(x / sum(cells) - theirs[a] / sum(theirs)) <= 1e-2, `after ${it}, action ${a}: ${x / sum(cells)} for ${theirs[a] / sum(theirs)}`));
  }
});
