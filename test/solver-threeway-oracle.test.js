// The three-player solver against games whose answer is known (issue 521).
//
// Reduction: with one seat empty, or held by a player who only checks and folds a hand that loses, the game is a
// heads-up game, which the heads-up solver of this repository solves with other code. Kuhn poker for three (Szafron,
// Gibson and Sturtevant, "A Parameterized Family of Equilibrium Profiles for Three-Player Kuhn Poker", AAMAS 2013):
// a family of equilibria given in closed form, played here as a river spot of four hands a player.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalSolver } from '../training/solver/kernel-split.js';
import { NODE } from '../training/solver/kernel-base.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { buildTree } from '../training/solver/tree.js';
import { makeThreeway } from '../training/solver/threeway-spot.js';
import { createThreewaySolution } from '../training/solver/threeway-solution.js';
import { createLocalThreeway } from '../training/solver/threeway-split.js';
import { THREEWAY_TREES, buildThreewayTemplates } from '../training/solver/threeway-tree.js';
import { spec } from './helpers/solver-kernel-fixtures.mjs';
import { even, EMPTY_SEAT, boardOn, cellsOf, decisionsOf, farthest, handsOf, ints, random, rangeOn, writeStrategy } from './helpers/solver-threeway-fixtures.mjs';

// (Sizes at which no hand's price is one of the equities that a few hands can have: at a pot of 6 and stacks of 17 one is, and
// rounding then decides the sign of a regret of 1e-15.)
const POT = 6.37;
const RANGES = [{ AA: 1, KQs: 1, T9s: 0.5, '76s': 1, 99: 0.25, A5s: 0.7 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1, JTs: 0.75 }];
// `medium` has the same sizes with three players in as with two: leaving out a player without a choice leaves the
// heads-up tree. (`small` has not: with three in, a bet cannot be raised.)
const TREE = THREEWAY_TREES.medium;
const HEADS_UP_TREE = { bet: [...TREE[2].bet], raise: [...TREE[2].raise], maxRaises: TREE[2].maxRaises };
// Which seats play: the first is the player out of position.
const SEATS = [[0, 1], [0, 2], [1, 2]];

/** With seat `third` empty: the values, gains and strategies of the two solves as they are now, held together. */
function sameAnswers({ three, two, seats, ours, theirs, cards }) {
  const { gains, values } = ours.solver.gains();
  const expected = [theirs.solver.gameValue(0), theirs.solver.gameValue(1)];
  assert.ok(farthest(seats.map((s) => values[s]), expected) <= 1e-12, `values ${values} for ${expected}`);
  const gap = theirs.solver.exploitability();
  assert.ok(gap > 1e-6, 'the solve is not finished: a gain of 0 would say nothing');
  assert.ok(Math.abs((gains[seats[0]] + gains[seats[1]]) / 2 - gap) <= 1e-12, `gains ${gains} for ${gap}`);
  const absent = [0, 1, 2].find((s) => !seats.includes(s));
  const at2 = decisionsOf(two, { seat: (p) => seats[p], cards });
  const at3 = decisionsOf(three, { silent: (p) => p === absent, cards });
  assert.deepEqual([...at3.keys()], [...at2.keys()], 'the same decisions');
  const a = ours.solver.strategies([...at3.values()].map(({ address }) => address));
  const b = theirs.solver.strategies([...at2.values()].map(({ address }) => address));
  assert.ok(Math.max(...a.map((strategy, k) => farthest(strategy, b[k]))) <= 1e-12, 'strategies');
}

test('with an empty seat the menus are those of the heads-up tree, also where a size lies exactly on a limit', () => {
  const menu = (actions) => actions.map(({ kind, to }) => `${kind}${to ?? ''}`).join(' ');
  const three = (built) => {
    const T = built.templates[built.root];
    const out = [];
    const visit = (node, path) => { if (T.kind[node] !== NODE.DECISION) return; const { actions } = T.meta[T.decisionIndex[node]]; out.push(`${path} ${menu(actions)}`); actions.forEach((_, a) => visit(T.kids[T.childStart[node] + a], `${path}${a}`)); };
    visit(0, '');
    return out;
  };
  const two = ({ root }) => {
    const out = [];
    const visit = (node, path) => { if (node.type !== 'decision') return; out.push(`${path} ${menu(node.actions)}`); node.children.forEach((child, a) => visit(child, `${path}${a}`)); };
    visit(root, '');
    return out;
  };
  const round4 = (value) => Math.round(value * 10000) / 10000;
  const deck = Array.from({ length: 47 }, (_, k) => k);
  for (const [name, { 2: sizes }] of Object.entries(THREEWAY_TREES)) for (const share of sizes.bet) for (let pot = 4.01; pot < 19; pot = round4(pot + 0.13)) {
    const bet = round4(share * pot);
    // After the bet 2.5 pots are left; the bet is 67% of the stack; and neither.
    for (const stack of [round4(bet + 2.5 * (pot + 2 * bet)), round4(bet / 0.67), 17.5]) {
      const config = { bet: [...sizes.bet], raise: [...sizes.raise], maxRaises: sizes.maxRaises, allInThreshold: 0.67, allInMaxSpr: 2.5 };
      const expected = two(buildTree({ street: 'river', pot, stack, config, deck: [] }));
      for (const alive of [3, 5, 6]) assert.deepEqual(three(buildThreewayTemplates({ street: 'river', pot, stacks: even(stack), sizes: { 3: sizes, 2: sizes }, deck, alive })), expected, `${name} ${pot} ${stack} ${alive}`);
    }
  }
  // Three in, `large`: after a bet of 5.88 into 7.84 there are 49 left, 2.5 times 19.6; one more fold changes nothing.
  const built = buildThreewayTemplates({ street: 'river', pot: 7.84, stacks: even(54.88), sizes: THREEWAY_TREES.large, deck });
  const menus = three(built);
  assert.ok(menus.includes('2 fold call5.88 raise17.64 allin54.88') && menus.includes('20 fold call5.88 raise17.64 allin54.88'), menus.slice(0, 12).join('; '));
});

// Left to themselves the two solves stay together on a river. On the earlier streets a cell in some millions rounds the other
// way into its 32 bits sooner or later, so there each traversal is compared from one storage: the heads-up solver's, which has
// the same order (the first street's block, then exit by exit, card by card).
for (const [street, stack, iterations, all, cards] of [['river', 17.23, 200, SEATS, null], ['turn', 17.23, 12, SEATS, ['As', 'Td', '7c']], ['flop', 9.11, 2, [SEATS[1]], ['As', 'Td', '2h']]]) {
  for (const seats of all) {
    test(`with an empty seat the ${street} game of seats ${seats.join(' and ')} is the heads-up solver's`, () => {
      const board = boardOn(street);
      const hands = [EMPTY_SEAT, EMPTY_SEAT, EMPTY_SEAT];
      seats.forEach((s, p) => { hands[s] = rangeOn(RANGES[p], board); });
      const three = makeThreeway({ street, board: ints(board), pot: POT, stacks: even(stack), hands, sizes: TREE, alive: (1 << seats[0]) | (1 << seats[1]), held: 4 });
      const two = prepareKernelSpot(spec({ street, board, pot: POT, stack, ranges: RANGES, tree: HEADS_UP_TREE }));
      const ours = createLocalThreeway({ spot: three });
      const theirs = createLocalSolver({ spot: two });
      for (let it = 0; it < iterations; it += 1) { ours.solver.iterate(); theirs.solver.iterate(); }
      const [mine, reference] = [ours.pages(), theirs.pages()];
      if (street !== 'river') {
        for (const kind of ['regrets', 'sums']) {
          assert.deepEqual(mine[kind].map((page) => page.length), reference[kind].map((page) => page.length));
          mine[kind].forEach((page, k) => page.set(reference[kind][k]));
        }
      }
      sameAnswers({ three, two, seats, ours, theirs, cards });
      ours.solver.iterate();
      theirs.solver.iterate();
      // One more iteration writes the same cells, to the rounding of 32 bits: those of every hand that can be there. What the cells of a
      // hand that holds a card dealt since the start say changes nothing (the test after this one), and the two solvers write other things
      // into them.
      const absent = [0, 1, 2].find((s) => !seats.includes(s));
      const looked = { cells: 0, dealt: 0, all: 2 * mine.regrets.reduce((total, page) => total + page.length, 0) };
      for (const [key, { address, player, actions }] of decisionsOf(three, { silent: (p) => p === absent })) {
        const { page, at } = cellsOf(three, address);
        const { c1, c2 } = three.hands[player];
        const dealt = ints(key.split(' ').filter((step) => /^[2-9TJQKA][shdc]$/.test(step)));
        for (const kind of ['regrets', 'sums']) for (let i = 0; i < c1.length; i += 1) {
          if (dealt.includes(c1[i]) || dealt.includes(c2[i])) { looked.dealt += actions.length; continue; }
          for (let x = at + i, a = 0; a < actions.length; a += 1, x += c1.length) {
            const [one, other] = [mine[kind][page][x], reference[kind][page][x]];
            const off = Math.abs(one - other) / (1e-9 + Math.max(Math.abs(one), Math.abs(other)));
            if (!(off <= 2.5e-7)) assert.fail(`${kind} ${key} hand ${i} action ${a}: ${one} for ${other}`);
          }
          looked.cells += actions.length;
        }
      }
      assert.equal(looked.cells + looked.dealt, looked.all, 'every cell there is');
      assert.ok(street === 'river' ? looked.dealt === 0 : looked.dealt > 0 && looked.dealt < looked.all / 10, `${looked.dealt} of ${looked.all}`);
    });
  }
}

// (On the flop one card is dealt after the other: a hand may hold either.)
const SMALL = [['AsAd', 'KhQh', '6c5c'], ['KdQd', 'AhQs', '8d7s'], ['QcJd', 'JhTh', 'AsKh']];
for (const [name, street, stacks, sizes, hands, dealt] of [
  ['a turn', 'turn', even(9.11), TREE, [0, 1, 1].map((p) => rangeOn(RANGES[p], boardOn('turn'))), ['Qs']],
  ['a flop with a side pot', 'flop', [1.2, 2.63, 2.63], THREEWAY_TREES.small, SMALL.map((combos) => handsOf(combos)), ['Qs', 'Ah']]]) {
  test(`what stands in the cells of a hand that holds a dealt card changes nothing: ${name}`, async () => {
    const three = makeThreeway({ street, board: ints(boardOn(street)), pot: POT, stacks, hands, sizes });
    const [clean, other] = [0, 1].map(() => createLocalThreeway({ spot: three }));
    for (let it = 0; it < 3; it += 1) { clean.solver.iterate(); other.solver.iterate(); }
    const [mine, theirs] = [clean.pages(), other.pages()];
    const cells = { there: [], held: [] };
    for (const [key, { address, player, actions }] of decisionsOf(three)) {
      const { page, at } = cellsOf(three, address);
      const { c1, c2 } = three.hands[player];
      const out = ints(key.split(' ').filter((step) => /^[2-9TJQKA][shdc]$/.test(step)));
      for (let i = 0; i < c1.length; i += 1) for (let a = 0; a < actions.length; a += 1) cells[out.includes(c1[i]) || out.includes(c2[i]) ? 'held' : 'there'].push([page, at + a * c1.length + i]);
    }
    assert.ok(cells.held.length > 1000 && cells.there.length > cells.held.length, `${cells.held.length} ${cells.there.length}`);
    cells.held.forEach(([page, x], k) => { theirs.regrets[page][x] = 1 + (k % 7); theirs.sums[page][x] = 1 + (k % 5); });
    const same = async (when) => {
      assert.deepEqual(other.solver.gains(), clean.solver.gains(), when);
      // What is said of the first decision of each street, all three having checked.
      const [a, b] = [clean, other].map(({ solver }) => createThreewaySolution({ spot: three, solver }));
      for (let cards = 0; cards <= dealt.length; cards += 1) {
        const path = dealt.slice(0, cards).flatMap((card) => [0, 0, 0, card]);
        assert.deepEqual(await b.numbers(path), await a.numbers(path), `${when}: ${path}`);
      }
    };
    await same('before another step');
    for (let it = 0; it < 2; it += 1) { clean.solver.iterate(); other.solver.iterate(); }
    for (const kind of ['regrets', 'sums']) for (const [page, x] of cells.there) if (!Object.is(mine[kind][page][x], theirs[kind][page][x])) assert.fail(`${kind} ${page} ${x}: ${mine[kind][page][x]} ${theirs[kind][page][x]}`);
    await same('after it');
  });
}

// The third player checks, and folds to a bet. Its hand (3h3d on K 9 4 7 2) loses to every hand of the other two and its
// cards are in neither range: it takes nothing from the pot and blocks nothing. A value is counted from an equal share of
// the starting pot: a third of it with three players, half of it heads-up, which is a sixth of the pot more.
const LOSER = handsOf(['3h3d']);
const STACK = 17.23;
const SHIFT = POT / 2 - POT / 3;
function passivePair(seats) {
  const third = [0, 1, 2].find((s) => !seats.includes(s));
  // (Every hand of the two ranges has a better pair than threes.)
  const board = ['Ks', '9d', '4c', '7h', '2s'];
  const ranges = [{ AA: 1, KQs: 1, T9s: 0.5, 99: 0.25, 77: 0.7 }, { QQ: 1, AKs: 1, '97s': 1, 55: 1, 44: 0.75 }];
  const hands = [LOSER, LOSER, LOSER];
  seats.forEach((s, p) => { hands[s] = rangeOn(ranges[p], board); });
  const three = makeThreeway({ street: 'river', board: ints(board), pot: POT, stacks: even(STACK), hands, sizes: TREE, passive: third });
  const two = prepareKernelSpot(spec({ street: 'river', board, pot: POT, stack: STACK, ranges, tree: HEADS_UP_TREE }));
  return { three, two, third };
}

for (const seats of SEATS) {
  test(`a third player who only checks and folds a losing hand leaves the heads-up game of seats ${seats.join(' and ')}: the same strategies are worth the same`, () => {
    const { three, two, third } = passivePair(seats);
    const ours = createLocalThreeway({ spot: three });
    const { solver: solver2 } = createLocalSolver({ spot: two });
    for (let it = 0; it < 30; it += 1) solver2.iterate();
    const theirs = decisionsOf(two, { seat: (p) => seats[p] });
    const mine = decisionsOf(three, { silent: (p) => p === third });
    assert.deepEqual([...mine.keys()], [...theirs.keys()], 'the same decisions');
    const pages = ours.pages();
    const strategies = solver2.strategies([...theirs.values()].map(({ address }) => address));
    [...theirs.keys()].forEach((key, k) => writeStrategy(three, pages, mine.get(key).address, strategies[k]));
    const { gains, values } = ours.solver.gains();
    // The strategies went through 32-bit cells on their way: compared with a heads-up solve that read the same cells.
    const again = createLocalSolver({ spot: two });
    const cells = again.pages();
    [...theirs.values()].forEach(({ address }, k) => writeStrategy(two, cells, address, strategies[k]));
    const expected = [again.solver.gameValue(0), again.solver.gameValue(1)];
    assert.ok(farthest(seats.map((s) => values[s] - SHIFT), expected) <= 1e-12, `values ${values} for ${expected}`);
    assert.ok(Math.abs(values[third] + POT / 3) <= 1e-12, 'the third player gives up its third of the pot');
    assert.ok(Math.abs((gains[seats[0]] + gains[seats[1]]) / 2 - again.solver.exploitability()) <= 1e-12);
    assert.equal(gains[third], 0, 'a player without a choice gains nothing by choosing');
  });
}

test('the same game solved apart by the two solvers comes to the same values', () => {
  // The two solves add up their strategies in different traversals (the next player in is not the same one), so they do
  // not go through the same iterations: this holds of this spot after this many of them, not of any number.
  const seats = SEATS[1];
  const { three, two, third } = passivePair(seats);
  const { solver: solver3 } = createLocalThreeway({ spot: three });
  const { solver: solver2 } = createLocalSolver({ spot: two });
  for (let it = 0; it < 5000; it += 1) { solver3.iterate(); solver2.iterate(); }
  const { gains, values } = solver3.gains();
  assert.ok(farthest(seats.map((s) => values[s] - SHIFT), [solver2.gameValue(0), solver2.gameValue(1)]) <= 1e-6, String(values));
  assert.ok(Math.max(...gains) <= 1e-4 && gains[third] === 0, String(gains));
});

// ------------------------------------------------------------ three-player Kuhn poker
// Four cards, one each, an ante of 1 each (the pot of 3), one bet of 1. The cards 1..4 are the pairs JsJh, QsQh, KsKh and
// AsAh on a board that helps nobody: every seat's range is the four, and as each is one combo, the seat that holds it keeps
// it from the other two, as a card does.
const KUHN_BOARD = ['2c', '7d', '9h', '3s', '5c'];
const KUHN_HANDS = ['JsJh', 'QsQh', 'KsKh', 'AsAh'];
const KUHN_SIZES = { 3: { bet: [1 / 3], raise: [], maxRaises: 0 }, 2: { bet: [1 / 3], raise: [], maxRaises: 0 } };
const kuhnSpot = () => makeThreeway({ street: 'river', board: ints(KUHN_BOARD), pot: 3, stacks: even(1), hands: [0, 1, 2].map(() => handsOf(KUHN_HANDS)), sizes: KUHN_SIZES });
// The paper's situations of each player by the betting before it (K check, B bet, F fold, C call).
const SITUATIONS = [{ '': 1, KKB: 2, KBF: 3, KBC: 4 }, { K: 1, B: 2, KKBF: 3, KKBC: 4 }, { KK: 1, KB: 2, BF: 3, BC: 4 }];
const LETTER = { check: 'K', fold: 'F', call: 'C', bet: 'B', allin: 'B' };
/** node[player][situation]: the decision of each situation in the spot's one block. */
function situationsOf(spot) {
  const T = spot.templateSet.templates[spot.templateSet.root];
  const nodes = [{}, {}, {}];
  const visit = (node, history) => {
    if (T.kind[node] !== NODE.DECISION) return;
    const { actions } = T.meta[T.decisionIndex[node]];
    nodes[T.player[node]][SITUATIONS[T.player[node]][history]] = node;
    actions.forEach((action, a) => visit(T.kids[T.childStart[node] + a], history + LETTER[action.kind]));
  };
  visit(0, '');
  return nodes;
}
const kuhnAddress = (node) => ({ slot: -1, deal: -1, exit: -1, next: -1, node });
const table = () => Array.from({ length: 5 }, () => new Float64Array(5)); // [card 1..4][situation 1..4]: how often it bets or calls
/**
 * A member of the paper's family (its tables 2 and 3; a, b, c are players 1, 2, 3 there) by its free parameters, with
 * the three values the paper gives, in chips and counted from the ante back.
 */
function family({ b11, b21, b32, c11, c33, c34 = 0, b23 = 0 }) {
  const beta = Math.max(b11, b21);
  const [a, b, c] = [table(), table(), table()];
  for (const x of [a, b, c]) for (const s of [2, 3, 4]) x[4][s] = 1;
  a[3][3] = 0.5;
  b[1][1] = b11; b[2][1] = b21; b[2][3] = b23; b[3][2] = b32;
  b[3][3] = 0.5 + (b11 + b21) / 2 + beta / 2 - b23 * (1 - b21);
  b[4][1] = 2 * (b11 + b21);
  c[1][1] = c11; c[2][1] = 0.5 - c11; c[3][3] = c33; c[3][4] = c34; c[4][1] = 1;
  return { profile: [a, b, c], values: [-(0.5 + beta) / 24, -0.5 / 24, (1 + beta) / 24] };
}
/** A point of the family (one of its three parts) whose parameters meet every condition of the paper. */
function memberOf(part, rnd) {
  let p;
  if (part === 0) { const b21 = rnd() / 4; p = { b11: rnd() * b21, b21, c11: 0 }; }
  else if (part === 1) { const b11 = rnd() / 4; p = { b11, b21: b11, c11: rnd() * Math.min(0.5, (2 - b11) / (3 + 4 * b11)) }; }
  else { const b11 = rnd() / 4; const b21 = rnd() * Math.min(b11, 0.5 - 2 * b11); p = { b11, b21, c11: 0.5, b23: rnd() * Math.max(0, (b11 - b21) / (2 * (1 - b21))) }; }
  const top = 0.5 + 0.75 * (p.b11 + p.b21) + Math.max(p.b11, p.b21) / 4;
  p.b32 = rnd() * Math.min(1, top);
  const low = Math.max(0, 0.5 - p.b32);
  p.c33 = low + rnd() * (Math.min(1, top - p.b32) - low);
  p.c34 = rnd();
  return family(p);
}
/** The gains and values of a profile played as it is. */
function played(profile) {
  const spot = kuhnSpot();
  const nodes = situationsOf(spot);
  const local = createLocalThreeway({ spot });
  const pages = local.pages();
  profile.forEach((x, p) => {
    for (const s of [1, 2, 3, 4]) {
      writeStrategy(spot, pages, kuhnAddress(nodes[p][s]), [...[1, 2, 3, 4].map((card) => 1 - x[card][s]), ...[1, 2, 3, 4].map((card) => x[card][s])]);
    }
  });
  return local.solver.gains();
}

test('three-player Kuhn poker: every point of the published equilibrium family is one, with the published values', () => {
  const rnd = random(99);
  let gain = 0;
  let value = 0;
  for (let n = 0; n < 600; n += 1) {
    const { profile, values } = memberOf(n % 3, rnd);
    const seen = played(profile);
    gain = Math.max(gain, ...seen.gains);
    value = Math.max(value, farthest(seen.values, values));
  }
  // (The strategies are kept in 32 bits.)
  assert.ok(value <= 1e-7, `values ${value}`);
  assert.ok(gain <= 1e-7, `gains ${gain}`);
});

test('three-player Kuhn poker: a profile with one mistake gains the punisher exactly what it is worth', () => {
  const { profile } = family({ b11: 0.25, b21: 0.25, b32: 0, c11: 0, c33: 0.5 });
  profile[1][3][3] = 0; // player 2 no longer calls player 3 with a K after player 1 folded
  const { gains } = played(profile);
  // By hand, over the 24 deals: only player 3 can use it, for 7/32 of a chip a deal. Half of it, or the gain of
  // another seat, would pass a test that only asks for a gain.
  assert.ok(farthest(gains, [0, 0, 7 / 32]) <= 1e-9, String(gains));
});

test('three-player Kuhn poker: a solve comes to a member of the family', () => {
  // 10,000 iterations, not more: the sums are 32-bit, and after 100,000 iterations what a new one adds is lost in the
  // rounding of the old ones, so the gains grow again (2.3e-5 there, 4.2e-7 here).
  const spot = kuhnSpot();
  const nodes = situationsOf(spot);
  const { solver } = createLocalThreeway({ spot });
  for (let it = 0; it < 10_000; it += 1) solver.iterate();
  const { gains, values } = solver.gains();
  assert.ok(Math.max(...gains) <= 1e-5, String(gains));
  const x = [0, 1, 2].map((p) => {
    const rows = table();
    for (const s of [1, 2, 3, 4]) {
      const [strategy] = solver.strategies([kuhnAddress(nodes[p][s])]);
      for (let h = 0; h < 4; h += 1) rows[h + 1][s] = strategy[4 + h];
    }
    return rows;
  });
  const [, b, c] = x;
  const free = { b11: b[1][1], b21: b[2][1], b32: b[3][2], b23: b[2][3], c11: c[1][1], c33: c[3][3], c34: c[3][4] };
  const { profile, values: published } = family(free);
  assert.ok(farthest(values, published) <= 1e-4, `${values} for ${published}`);
  // How far the solve is from the member with its own free parameters, and those from the family's conditions.
  let far = 0;
  profile.forEach((rows, p) => { for (const card of [1, 2, 3, 4]) for (const s of [1, 2, 3, 4]) far = Math.max(far, Math.abs(rows[card][s] - x[p][card][s])); });
  const beta = Math.max(free.b11, free.b21);
  const top = 0.5 + 0.75 * (free.b11 + free.b21) + beta / 4;
  const beyond = [free.b11 - 0.25, free.b21 - 0.25, free.b32 - top, 0.5 - free.b32 - free.c33, free.b32 + free.c33 - top, free.c11 - 0.5,
    // The family's three parts by c11: 0, between, and one half.
    free.c11 <= 1e-2 ? free.b11 - free.b21 : free.c11 >= 0.5 - 1e-2 ? Math.max(free.b21 - free.b11, 2 * free.b11 + free.b21 - 0.5,
      free.b23 - (free.b11 - free.b21) / (2 * (1 - free.b21))) : Math.max(Math.abs(free.b11 - free.b21), free.c11 - (2 - free.b11) / (3 + 4 * free.b11)),
    free.c11 >= 0.5 - 1e-2 ? 0 : free.b23];
  assert.ok(Math.max(far, ...beyond) <= 1e-2, `${far} ${beyond}`);
});
