// What holds of a three-player solve whatever the spot (issue 521): chips add up, a best response gains, the suits have no
// names, a table of values is the chips it was made of, and neither threads nor the order of their answers change a byte.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardInt, cardStr } from '../shared/poker-eval.js';
import { FLOP_CHILD_BYTES } from '../training/solver/flop-limits.js';
import { BASE_BYTES, planSplit } from '../training/solver/kernel-split.js';
import { rangeHands } from '../training/solver/ranges.js';
import { ICM_LIMITS, SPOT_LIMITS } from '../training/solver/spot.js';
import { createThreewayPart, partScratchBytes } from '../training/solver/threeway-kernel.js';
import { CHILD_BYTES, checkedGains, checkedStrategy, createLocalThreeway, createOperations, createThreewaySolver, estimateThreewayBytes, valuesQuery } from '../training/solver/threeway-split.js';
import { THREEWAY_VIEW } from '../training/solver/threeway-solution.js';
import { THREEWAY_LIMITS, makeThreeway, prepareThreewaySpot } from '../training/solver/threeway-spot.js';
import { TABLE_BYTES } from '../training/solver/threeway-terminals.js';
import { THREEWAY_TREES } from '../training/solver/threeway-tree.js';
import { tablesBytes, threewayModel, threewayTables } from '../training/solver/threeway-utility.js';
import { even, LEAST_SHARE, cellsOf, decisionsOf, farthest, handsOf, ints, moneyOf, random, within, writeStrategy } from './helpers/solver-threeway-fixtures.mjs';

const solved = (spot, iterations, options = {}) => {
  const solve = createLocalThreeway({ spot, ...options });
  for (let it = 0; it < iterations; it += 1) solve.solver.iterate();
  return solve;
};
const sum = (list) => list.reduce((a, b) => a + b, 0);

test('in chips the three values add up to 0, nobody gains less than nothing, and every strategy adds up to 1', () => {
  const spots = [
    prepareThreewaySpot({ schemaVersion: 1, kind: 'threeway', street: 'river', board: ['Ks', '9d', '4c', '7h', '2s'], pot: 9, stacks: [17.5, 17.5, 16.5], tree: 'large', line: null, observed: null,
      ranges: [{ AA: 1, KQs: 1, T9s: 0.5, 88: 0.4 }, { QQ: 1, AKs: 1, JTs: 0.75 }, { 99: 1, 88: 1, A5s: 1 }] }),
    // Three ranges of which hardly any three hands can be dealt together (a share of 0.00011).
    prepareThreewaySpot({ schemaVersion: 1, kind: 'threeway', street: 'turn', board: ['Ks', '9d', '4c', '7h'], pot: 9, stacks: [5, 5, 5], tree: 'medium', line: null, observed: null,
      ranges: [{ AA: 1 }, { AA: 1 }, { AA: 1, KK: 0.0013 }] }),
  ];
  for (const spot of spots) {
    const { solver } = createLocalThreeway({ spot });
    let last = Infinity;
    for (const more of [0, 1, 4, 45]) {
      for (let it = 0; it < more; it += 1) solver.iterate();
      const { gains, values } = solver.gains();
      assert.ok(Math.abs(sum(values)) <= within.solve(spot), `${values}`);
      assert.ok(gains.every((gain) => gain >= 0), `${gains}`);
      last = Math.max(...gains);
    }
    assert.ok(last < 0.05 * spot.pot, `it learns: ${last}`);
    const decisions = [...decisionsOf(spot, { cards: ['As', '2h'] }).values()];
    solver.strategies(decisions.map(({ address }) => address)).forEach((strategy, k) => {
      const { player, actions } = decisions[k];
      const n = spot.hands[player].c1.length;
      assert.equal(strategy.length, n * actions.length);
      for (let i = 0; i < n; i += 1) assert.ok(Math.abs(sum(actions.map((_, a) => strategy[a * n + i])) - 1) <= 1e-12);
    });
  }
});

test('what a card leaves of a range may be next to nothing: the answer is right, and is taken', () => {
  // After the ace of spades the second player has the twos alone, which take the line with 1e-17 of their reach.
  const hands = [handsOf(['KsKh', 'KdKc']), handsOf(['AsAh', '2s2h']), handsOf(['JsJh', 'JdJc'])];
  const spot = makeThreeway({ street: 'turn', board: ints(['Ac', 'Ad', '9h', '3s']), pot: 8, stacks: even(5), hands, sizes: THREEWAY_TREES.small });
  const { solver, pages } = solved(spot, 1);
  for (const { address, player, actions } of [...decisionsOf(spot, { cards: [] }).values()].filter((at) => at.player === 1)) {
    writeStrategy(spot, pages(), address, Float64Array.from({ length: 2 * actions.length }, (_, x) => (x % 2 === 0 ? 1 / actions.length : x === 1 ? 1 : 1e-17)));
  }
  const { gains, values } = solver.gains();
  assert.ok(gains.every(Number.isFinite) && Math.abs(sum(values)) <= within.solve(spot));
});

test('in a large pot the three values add up to 0 but for a rounding that goes with the money', () => {
  for (const [pot, stack] of [[600, 2], [600, 200], [1500, 1500], [2000, 20]]) {
    const spot = prepareThreewaySpot({ schemaVersion: 1, kind: 'threeway', street: 'river', board: ['Ks', '9d', '4c', '7h', '2s'], pot, stacks: [stack, stack, stack], tree: 'medium', line: null, observed: null,
      ranges: [{ AA: 1 }, { AA: 1 }, { AA: 1, KK: 0.0013 }] });
    const { values } = solved(spot, 20).solver.gains();
    assert.ok(Math.abs(sum(values)) <= within.solve(spot), `${values}`);
  }
});

test('ranges of which nearly every hand is blocked are solved, and their values add up to 0 within the rounding', () => {
  // Two aces are on the board and the first player has the others: of all the aces of the two others none can be dealt, and what
  // is left is kings against kings, a share of 0.0001000 of the deals: the first sum is 4.29e-9 big blinds off, of the 1.5e-8 that
  // are allowed for this money. In the second spot the pot is the smallest there is and
  // the stacks the deepest: the solver itself holds the sum of the values against the pot, and must not take rounding for a defect.
  const aces = (weight) => Object.fromEntries([...'KQJT98765432'].flatMap((rank) => [[`A${rank}s`, weight], [`A${rank}o`, weight]]));
  for (const [pot, stack] of [[300, 1], [SPOT_LIMITS.minPotBb, SPOT_LIMITS.maxStackBb]]) {
    const others = { ...aces(0.975), KK: 0.3673 };
    const spot = prepareThreewaySpot({ schemaVersion: 1, kind: 'threeway', street: 'river', board: ['Ac', 'Ad', '9h', '3s', '8c'], pot, stacks: [stack, stack, stack], tree: 'small', line: null, observed: null,
      ranges: [{ AA: 1 }, others, others] });
    const share = spot.triples / spot.hands.reduce((product, h) => product * sum([...h.weight]), 1);
    assert.ok(share > 1e-4 && share < 1.001e-4, `${share}`);
    const { gains, values } = solved(spot, 20).solver.gains();
    assert.ok(Math.abs(sum(values)) <= within.solve(spot), `${values}`);
    assert.ok(gains.every((gain) => gain >= 0) && values[0] > 0, `${gains} ${values}`);
  }
});

// ------------------------------------------------------------ the suits
const PERMUTATIONS = [];
for (let code = 0; code < 256; code += 1) { const p = [code & 3, (code >> 2) & 3, (code >> 4) & 3, code >> 6]; if (new Set(p).size === 4) PERMUTATIONS.push(p); }
const moved = (perm) => (card) => (card & ~3) + perm[card & 3];
const spotOf = ({ street = 'river', board, ranges, pot, stack, stacks = even(stack), tree, utility = null }, perm) => {
  const cards = ints(board).map(moved(perm));
  return makeThreeway({ street, board: cards, pot, stacks, hands: ranges.map((range) => rangeHands(range, cards)), sizes: THREEWAY_TREES[tree], utility });
};
/** For every hand of `from`, where it is in `to` once its suits are renamed. */
const places = (from, to, perm) => from.hands.map((h, p) => {
  const at = new Map(Array.from(to.hands[p].c1, (c1, i) => [`${c1} ${to.hands[p].c2[i]}`, i]));
  return Array.from(h.c1, (c1, i) => at.get([c1, h.c2[i]].map(moved(perm)).sort((a, b) => a - b).join(' ')));
});
const renamed = (key, perm) => key.replace(/(^| )([2-9TJQKA][shdc])(?= |$)/g, (_, before, card) => before + cardStr(moved(perm)(cardInt(card))));

// The price of a call is the equity of a hand here: KQ, on this board, against the two ranges.
const TIE = { board: ['Ac', 'Qd', 'Kh', '3s', '5c'], pot: 7.5, stack: 2.5, tree: 'small', ranges: [{ KQo: 0.1, JTo: 0.2 }, { JJ: 0.3, QQ: 0.75 }, { JJ: 0.3, QQ: 0.75 }] };
const NO_TIE = { board: ['Ac', 'Qd', 'Kh', '3s', '5c'], pot: 7.93, stack: 13.37, tree: 'medium',
  ranges: [{ KQs: 0.91, T9s: 0.53, 99: 0.27, A5s: 0.71, JTs: 0.33 }, { QQ: 0.87, AJs: 0.93, 55: 0.61, JTs: 0.77 }, { KJs: 0.81, 88: 0.49, AQs: 0.37, 33: 0.59 }] };
const TURN = { street: 'turn', board: ['Ac', 'Qd', 'Kh', '3s'], pot: 7.5, stack: 2.5, tree: 'small', ranges: [{ KQs: 0.1, JTs: 0.2 }, { JJ: 0.3, QQ: 0.75 }, { TT: 0.3, 33: 0.75 }] };

// Three ranges of which hardly any three hands can be dealt together, where rounding shows most: as deep as the lab solves
// (200 big blinds), and in a pot far beyond that, where it goes with the money.
const HARDLY = { board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'medium', ranges: [{ AA: 1 }, { AA: 1 }, { AA: 1, KK: 0.0013 }] };
const [DEEP, HUGE] = [{ ...HARDLY, pot: 100, stack: 170 }, { ...HARDLY, pot: 1500, stack: 1500 }];
// Three short stacks among nine, just before the prizes: one of them wins two thousand big blinds' worth by staying in.
const others = Array(6).fill(1999);
const BUBBLE = { ...HARDLY, tree: 'small', pot: 7.5, stack: 2.5, utility: { kind: 'icm', seats: [0, 1, 2], stacks: [2.5, 1997.5, 2.5, ...others], starts: [5, 2000, 5, ...others], payouts: Array(8).fill(1250) } };
// One stack is smaller, and the two others play for a side pot.
const SIDE = { ...NO_TIE, stacks: [13.37, 4.1, 13.37] };
const SIDE_PRIZES = { ...SIDE, stacks: [4.1, 13.37, 13.37], utility: { kind: 'icm', seats: [0, 1, 2], stacks: [4.1, 13.37, 15, 11], starts: [6.6, 16.37, 17.43, 11], payouts: [5000, 3000, 2000] } };

for (const [name, fixture, perms, iterations] of [['with price ties', TIE, PERMUTATIONS, 20], ['without', NO_TIE, PERMUTATIONS, 20], ['on the turn', TURN, [[1, 0, 2, 3], [0, 3, 1, 2], [3, 2, 1, 0]], 5],
  ['two hundred big blinds deep', DEEP, PERMUTATIONS, 20], ['in a huge pot', HUGE, PERMUTATIONS, 20], ['on the bubble of a tournament', BUBBLE, PERMUTATIONS, 20],
  ['with a side pot', SIDE, PERMUTATIONS, 20], ['with a side pot in prize money', SIDE_PRIZES, PERMUTATIONS, 20]]) {
  test(`the same strategies are worth the same and could gain the same under any names of the suits, ${name}`, () => {
    assert.equal(PERMUTATIONS.length, 24);
    const base = spotOf(fixture, [0, 1, 2, 3]);
    const decisions = decisionsOf(base);
    const learnt = solved(base, iterations);
    const rnd = random(3);
    for (const kind of ['learnt', 'by the place of the hand', 'random']) {
      if (kind === 'random') for (const page of learnt.pages().sums) for (let x = 0; x < page.length; x += 1) page[x] = rnd();
      // (On the bubble these were 2.2e-9 big blinds apart: more than a share of the pot and the stacks allows, far less than one of the chips.)
      if (kind === 'by the place of the hand') for (const { address, player, actions } of decisions.values()) { const n = base.hands[player].c1.length; writeStrategy(base, learnt.pages(), address, Float64Array.from({ length: n * actions.length }, (_, x) => (x < n ? x + 1 : 100))); }
      const expected = learnt.solver.gains();
      // How far the values and the gains are from the base's when every hand's strategies are written where `to` says.
      const apart = (spot, perm, to) => {
        const other = createLocalThreeway({ spot });
        const there = decisionsOf(spot);
        assert.equal(there.size, decisions.size);
        for (const [key, { address, player, actions }] of decisions) {
          const n = base.hands[player].c1.length;
          const { page, at } = cellsOf(base, address);
          // (The regrets are what is read where no sum was added.)
          for (const cells of ['sums', 'regrets']) {
            const row = new Float64Array(n * actions.length);
            for (let a = 0; a < actions.length; a += 1) for (let i = 0; i < n; i += 1) row[a * n + to[player][i]] = learnt.pages()[cells][page][at + a * n + i];
            writeStrategy(spot, { sums: other.pages()[cells] }, there.get(renamed(key, perm)).address, row);
          }
        }
        const { gains, values } = other.solver.gains();
        return Math.max(farthest(values, expected.values), farthest(gains, expected.gains));
      };
      for (const perm of perms) {
        const spot = spotOf(fixture, perm);
        const off = apart(spot, perm, places(base, spot, perm));
        assert.ok(off <= within.solve(spot), `${perm}: ${off}`);
      }
      if (kind !== 'random') continue;
      // One hand taken for another one of the same player is seen, by far.
      const spot = spotOf(fixture, perms[1]);
      const wrong = places(base, spot, perms[1]).map((at, p) => (p === 1 ? [at[1], at[0], ...at.slice(2)] : at));
      const off = apart(spot, perms[1], wrong);
      assert.ok(off > 1e6 * within.solve(spot), `two hands exchanged: ${off}`);
    }
  });
}

/** Every regret of the spot's cells, in the order of the base's decisions and hands. */
function regretsIn(base, spot, solve, perm) {
  const to = places(base, spot, perm);
  const there = decisionsOf(spot);
  const out = [];
  for (const [key, { player, actions }] of decisionsOf(base)) {
    const { page, at } = cellsOf(spot, there.get(renamed(key, perm)).address);
    const n = to[player].length;
    for (let a = 0; a < actions.length; a += 1) for (let i = 0; i < n; i += 1) out.push(solve.pages().regrets[page][at + a * n + to[player][i]]);
  }
  return out;
}

test('without a tie the answer has no names of suits either', () => {
  const base = spotOf(NO_TIE, [0, 1, 2, 3]);
  const reference = createLocalThreeway({ spot: base });
  let least = Infinity;
  let unmet = 0;
  for (let it = 1; it <= 20; it += 1) {
    reference.solver.iterate();
    for (const { address, player, actions } of decisionsOf(base).values()) {
      const { page, at } = cellsOf(base, address);
      const n = base.hands[player].c1.length;
      for (let i = 0; i < n; i += 1) {
        const regrets = actions.map((_, a) => Math.abs(reference.pages().regrets[page][at + a * n + i]));
        // A hand that nobody has met there yet has 0 for every action (in the first two iterations), and plays them all alike.
        if (regrets.every((regret) => regret === 0)) unmet = it;
        else least = Math.min(least, ...regrets);
      }
    }
  }
  // Otherwise no regret ever came so near to 0 that rounding (1e-14 here) could give it another sign: 1.3e-7 at the least.
  assert.ok(least > 1e-9 && unmet <= 2, `${least} ${unmet}`);
  const expected = reference.solver.gains();
  for (const perm of PERMUTATIONS) {
    const { solver } = solved(spotOf(NO_TIE, perm), 20);
    const { gains, values } = solver.gains();
    assert.ok(farthest(values, expected.values) <= 1e-6 && farthest(gains, expected.gains) <= 1e-6, `${perm}`);
  }
});

test('with a tie the answers may part, each of them within its target', () => {
  // Where an action is worth exactly what the others are, its regret is 0 and rounding decides between playing it and not. The
  // solves then go different ways: 10 of the 24 answers here differ from the first, by at most 0.00132 BB after 20
  // iterations (0.0000065 after 120). What each says it could still gain is exact for the answer it gives.
  const base = spotOf(TIE, [0, 1, 2, 3]);
  const first = PERMUTATIONS.map((perm) => { const spot = spotOf(TIE, perm); return regretsIn(base, spot, solved(spot, 1), perm); });
  // (After one iteration everybody still reaches everything.)
  const ties = first[0].filter((_, x) => first.every((regrets) => Math.abs(regrets[x]) <= 1e-12) && new Set(first.map((regrets) => regrets[x] > 0)).size === 2);
  assert.ok(ties.length > 0, 'a regret of 0 has another sign under another name');
  const answers = PERMUTATIONS.map((perm) => solved(spotOf(TIE, perm), 20).solver.gains());
  for (const { gains, values } of answers) {
    assert.ok(Math.max(...gains) <= 0.003 * TIE.pot, `${gains}`);
    assert.ok(farthest(values, answers[0].values) <= 0.005, `${values} for ${answers[0].values}`);
  }
});

test('the money that rounding goes with is the largest value the solver allows', () => {
  for (const fixture of [TIE, NO_TIE, TURN, DEEP, HUGE, BUBBLE, SIDE, SIDE_PRIZES]) {
    const spot = spotOf(fixture, [0, 1, 2, 3]);
    assert.ok(Math.abs(threewayModel(spot).bound / moneyOf(spot) - 1) <= 1e-12, `${threewayModel(spot).bound} ${moneyOf(spot)}`);
  }
  // The shares it is divided by are the least that are taken. Of a value that is shown a millionth of a big blind is allowed, whatever
  // the money.
  assert.deepEqual(LEAST_SHARE, { solve: THREEWAY_LIMITS.minDealShare, read: THREEWAY_VIEW.facingShare });
  const largest = { pot: SPOT_LIMITS.maxPotBb, stacks: even(SPOT_LIMITS.maxStackBb), utility: null };
  assert.deepEqual([largest, { ...largest, utility: { starts: Array(ICM_LIMITS.maxSeats).fill(SPOT_LIMITS.maxStackBb) } }].map((spot) => within.read(spot)), [1e-6, 1e-6]);
  assert.deepEqual([NO_TIE, HUGE, BUBBLE].map((fixture) => Math.round(moneyOf(spotOf(fixture, [0, 1, 2, 3])) * 100) / 100), [48.04, 6000, 14004]);
});

// ------------------------------------------------------------ values by a table
test('chips by a table of values are the chips', () => {
  for (const [fixture, iterations] of [[NO_TIE, 20], [{ ...TURN, pot: 7.93, stack: 6.21, tree: 'medium' }, 2]]) {
    const spot = spotOf(fixture, [0, 1, 2, 3]);
    const [chips, table] = [solved(spot, iterations), solved(spot, iterations, { general: true })];
    const [a, b] = [chips.solver.gains(), table.solver.gains()];
    assert.ok(farthest(a.values, b.values) <= 1e-9 && farthest(a.gains, b.gains) <= 1e-9, `${a.values} ${b.values}`);
    const addresses = [...decisionsOf(spot, { cards: ['As', '2h'] }).values()].map(({ address }) => address);
    const [x, y] = [chips.solver.strategies(addresses), table.solver.strategies(addresses)];
    assert.ok(Math.max(...x.map((strategy, k) => farthest(strategy, y[k]))) <= 1e-6);
  }
});

// ------------------------------------------------------------ threads
/** The solve over `threads` parts in this thread, each answering after a while of its own: later ones often first. */
function scattered(spot, threads, rnd) {
  const plan = planSplit(spot, { threads });
  assert.equal(plan.entries.length, threads);
  const utility = threewayTables(spot, {});
  const upper = createThreewayPart({ spot, utility, role: 'upper' });
  const parts = plan.entries.map((entries) => createThreewayPart({ spot, utility, role: 'shard', entries }));
  let turns = 0;
  const later = async (work) => { const wait = Math.floor(rnd() * 6); for (let k = 0; k < wait; k += 1) await new Promise((resolve) => setImmediate(resolve)); turns += wait; return work(); };
  const transport = {
    sync: false,
    eval: ({ previous, pl, mode, reach, slots }) => Promise.all(parts.map((part, h) => later(() => {
      const outs = new Float64Array(plan.entries[h].length * part.size[pl]);
      part.begin(previous);
      part.evaluate(pl, mode, reach, outs, slots);
      return outs;
    }))),
    strategies: ({ groups }) => Promise.all(groups.map(({ holder, addresses }) => later(() => addresses.map((address) => parts[holder].averageAt(address))))),
    values: ({ holder, address, pl, reaches }) => later(() => parts[holder].valuesFrom(address, pl, reaches)),
  };
  return { solver: createThreewaySolver({ spot, plan, upper, transport, utility }), plan, upper, parts, turns: () => turns };
}
const bytes = (lists) => lists.map((list) => Buffer.from(list.buffer, list.byteOffset, list.byteLength).toString('hex'));

test('the parts a solve is split into, and which of them answers first, do not change a byte', async () => {
  const small = [handsOf(['AsAh', 'QsQh', '8c7c'], [1, 0.3, 0.7]), handsOf(['JsJh', 'TsTh', 'AdKd'], [0.2, 1, 0.9]), handsOf(['8s8h', '6s6h', 'QdJd'], [1, 0.6, 0.35])];
  const icm = { kind: 'icm', stacks: [6.1, 6.1, 6.1, 14, 3], starts: [8.6, 8.8, 8.33, 14.5, 3], payouts: [5000, 3000, 2000], seats: [0, 1, 2] };
  for (const [street, board, stack, sizes, utility, splits] of [['turn', ['Ks', '9d', '4c', '7h'], 6.1, 'medium', null, [2, 3, 5]], ['turn', ['Ks', '9d', '4c', '7h'], 6.1, 'small', icm, [2, 5]], ['flop', ['Ks', '9d', '4c'], 2.6, 'small', null, [4]],
    ['turn', ['Ks', '9d', '4c', '7h'], [6.1, 2.3, 6.1], 'small', null, [2, 5]], ['turn', ['Ks', '9d', '4c', '7h'], [6.1, 6.1, 2.3], 'small', { ...icm, stacks: [6.1, 6.1, 2.3, 14, 3], starts: [8.6, 8.8, 4.53, 14.5, 3] }, [5]]]) {
    const spot = makeThreeway({ street, board: ints(board), pot: 7.93, stacks: Array.isArray(stack) ? stack : even(stack), hands: small, sizes: THREEWAY_TREES[sizes], utility });
    // Of the smallest game every decision there is, of the others those after three of the cards.
    const decisions = [...decisionsOf(spot, { cards: utility === null ? ['As', 'Td', '2h'] : null }).values()];
    const addresses = decisions.map(({ address }) => address);
    const dealtAt = ({ cards }, { deal, next }) => (deal === -1 ? [] : next === -1 ? [cards[deal]] : [cards[deal], cards.filter((_, k) => k !== deal)[next]]);
    // One decision of each street, asked for the values below it, the later ones by a player who has a hand with a dealt card.
    const blocked = ({ address, player }) => { const dealt = dealtAt(planSplit(spot, { threads: 0 }), address); return [...spot.hands[player].c1, ...spot.hands[player].c2].some((card) => dealt.includes(card)); };
    const asked = [decisions[0], decisions.find((at) => at.address.deal !== -1 && at.address.next === -1 && blocked(at)), decisions.find((at) => at.address.next !== -1 && blocked(at))].slice(0, street === 'flop' ? 3 : 2);
    assert.ok(asked.every(Boolean));
    const answers = async (solver) => {
      for (let it = 0; it < 3; it += 1) assert.equal(await solver.iterate(), it + 1);
      const out = [JSON.stringify(await solver.gains()), ...bytes(await solver.strategies(addresses))];
      for (const { address, player } of asked) {
        const cards = planSplit(spot, { threads: 0 });
        const reaches = [1, 2].map((step) => spot.hands[(player + step) % 3]).map(({ c1, c2, weight }) => weight.map((w, i) => (dealtAt(cards, address).some((card) => card === c1[i] || card === c2[i]) ? 0 : w)));
        out.push(...bytes(await solver.valuesBelow(address, player, reaches)));
      }
      return out;
    };
    const alone = await answers(createLocalThreeway({ spot }).solver);
    assert.deepEqual(await answers(createLocalThreeway({ spot }).solver), alone, 'the same again');
    const rnd = random(17);
    for (const threads of splits) {
      const { solver, turns } = scattered(spot, threads, rnd);
      assert.deepEqual(await answers(solver), alone, `${street} in ${threads}`);
      assert.ok(turns() > 0);
    }
  }
});

// ------------------------------------------------------------ questions and answers
/** A solve in this thread whose vectors are changed on their way: `change(outs, request, entries)` gives what is answered. */
function changed(spot, change) {
  const utility = threewayTables(spot);
  const plan = planSplit(spot, { threads: 0 });
  const [entries] = plan.entries;
  const part = createThreewayPart({ spot, utility, role: 'shard', entries });
  const transport = { sync: true, eval(request) {
    const outs = new Float64Array(entries.length * part.size[request.pl]);
    part.begin(request.previous);
    part.evaluate(request.pl, request.mode, request.reach, outs, request.slots);
    return [change(outs, request, entries)];
  } };
  return createThreewaySolver({ spot, plan, upper: createThreewayPart({ spot, utility, role: 'upper' }), transport, utility });
}

test('a question is checked before anything runs, and an answer before it is taken', () => {
  const hands = [handsOf(['AsAh', 'QsQh']), handsOf(['JsJh', 'AdKd']), handsOf(['8s8h', 'AcKc'])];
  const spot = makeThreeway({ street: 'turn', board: ints(['Ks', '9d', '4c', '7h']), pot: 7.93, stacks: even(6.1), hands, sizes: THREEWAY_TREES.small });
  const plan = planSplit(spot, { threads: 0 });
  const [{ address, player }] = [...decisionsOf(spot, { cards: ['Ad'] }).values()].filter(({ address: { slot } }) => slot !== -1);
  assert.equal(player, 0);
  // The second player's AdKd holds the card that was dealt.
  const reaches = [Float64Array.of(1, 0), Float64Array.of(1, 0.5)];
  const query = valuesQuery(spot, plan, address, 0, reaches);
  assert.deepEqual(query.reaches, reaches);
  reaches[0][0] = 7;
  assert.equal(query.reaches[0][0], 1, 'a copy');
  assert.throws(() => valuesQuery(spot, plan, address, 0, [Float64Array.of(1, 0.1), Float64Array.of(1, 0.5)]), { code: 'SOLVER_SPEC_INVALID' });
  assert.throws(() => valuesQuery(spot, plan, address, 1, [Float64Array.of(1, 0), Float64Array.of(1, 0)]), { code: 'SOLVER_SPEC_INVALID' });
  // Two lists, of a number for every hand of the one and of the other.
  const [one, two] = [Float64Array.of(1, 0), Float64Array.of(1, 0.5)];
  for (const bad of [null, [one], [one, two, two], [Float64Array.of(1), two], [one, Float64Array.of(1, 0.5, 0)], [[1, 0], two], [one, Float32Array.of(1, 0.5)]]) {
    assert.throws(() => valuesQuery(spot, plan, address, 0, bad), { code: 'SOLVER_SPEC_INVALID' }, JSON.stringify(bad));
  }
  // The vectors of the entries are as long as the entries are many, and a part is of one of the two kinds.
  assert.equal(changed(spot, (outs) => outs).iterate(), 1);
  for (const [what, change] of Object.entries({ shorter: (outs) => outs.slice(1), longer: (outs) => Float64Array.of(...outs, 0), '32 bits': (outs) => Float32Array.from(outs) })) {
    assert.throws(() => changed(spot, change).iterate(), { code: 'SOLVER_INTERNAL' }, what);
  }
  assert.throws(() => createThreewayPart({ spot, utility: threewayTables(spot), role: 'both' }), { code: 'SOLVER_INTERNAL' });
  // Adds up to 1, and is no strategy.
  assert.deepEqual(checkedStrategy(spot, Float64Array.of(0.25, 1, 0.75, 0), { player: 0, actions: 2 }), Float64Array.of(0.25, 1, 0.75, 0));
  assert.throws(() => checkedStrategy(spot, Float64Array.of(1.5, 1, -0.5, 0), { player: 0, actions: 2 }), { code: 'SOLVER_INTERNAL' });
  // What rounding leaves of a gain of nothing is nothing.
  assert.deepEqual(checkedGains(spot, threewayTables(spot), { gains: [-1e-12, 0.5, 0], values: [1, -0.5, -0.5] }), { gains: [0, 0.5, 0], values: [1, -0.5, -0.5] });
});

test('a check lets rounding pass and nothing beyond it: each a tenth to both sides of its limit', () => {
  const hands = [handsOf(['KhKd', 'QsQh']), handsOf(['AsAh']), handsOf(['8s8h', 'JcTc'])];
  const spot = makeThreeway({ street: 'turn', board: ints(['Ks', '9d', '4c', '7h']), pot: 7.93, stacks: even(6.1), hands, sizes: THREEWAY_TREES.small });
  const utility = threewayTables(spot);
  const most = 7.93 + 3 * 6.1;
  const gainsOf = (gains, values) => () => checkedGains(spot, utility, { gains, values });
  const limits = {
    'all the money, as a value': (by) => gainsOf([0, 0, 0], [most * (1 + by * 1e-9), -most / 2, -most / 2]),
    'all the money, as what could be had': (by) => gainsOf([most * (1 + by * 1e-9) - 1, 0, 0], [1, -0.5, -0.5]),
    'a best response that is no better': (by) => gainsOf([-by * 3e-9, 0, 0], [1, -0.5, -0.5]),
    'the sum of the three': (by) => gainsOf([0, 0, 0], [1 + by * 7.93e-6, -0.5, -0.5]),
    'the sum of a strategy': (by) => () => checkedStrategy(spot, Float64Array.of(0.25 + by * 1e-9, 1, 0.75, 0), { player: 0, actions: 2 }),
    // After the ace of spades the second player has no hand left, and what is worth 0 may be off by rounding of all the pairs.
    'a value after a card that leaves nobody a hand': (by) => () => changed(spot, (outs, { pl, reach }, entries) => {
      if (pl !== 0) return outs;
      const e = entries.findIndex(({ card }) => card === cardInt('As'));
      const from = 3 * entries[e].slot; // (one hand of the second player and two of the third at every exit)
      const pairs = reach[from] * (reach[from + 1] + reach[from + 2]);
      assert.ok(pairs > 0 && outs[2 * e] === 0);
      outs[2 * e] = by * 1e-12 * most * pairs;
      return outs;
    }).iterate(),
  };
  for (const [what, at] of Object.entries(limits)) {
    assert.doesNotThrow(at(0.9), what);
    assert.throws(at(1.1), { code: 'SOLVER_INTERNAL' }, what);
  }
});

test('one operation at a time; the first failure stays, and nothing is taken after it', async () => {
  const waiting = [];
  const operations = createOperations({ sync: false, wait: () => new Promise((resolve) => { waiting.push(resolve); }) });
  const taken = [];
  const run = (last = () => {}) => operations.perform((function* steps() { yield { kind: 'wait' }; last(); return 1; }()), (value) => { taken.push(value); return value; });
  const first = run();
  await assert.rejects(run(), { code: 'SOLVER_BUSY' });
  waiting.shift()();
  assert.equal(await first, 1);
  // It breaks when the last answer is in and the result has not been taken yet.
  const second = run(() => queueMicrotask(() => operations.breakWith(Object.assign(new Error('memory'), { code: 'SOLVER_TOO_LARGE' }))));
  waiting.shift()();
  await assert.rejects(second, { code: 'SOLVER_TOO_LARGE' });
  assert.deepEqual([taken, waiting.length], [[1], 0]);
  operations.breakWith(Object.assign(new Error('later'), { code: 'SOLVER_INTERNAL' }));
  assert.equal(operations.broken.code, 'SOLVER_TOO_LARGE');
  await assert.rejects(run(), { code: 'SOLVER_TOO_LARGE' });
});

// ------------------------------------------------------------ memory
test('a solve takes the memory that was said', async () => {
  const small = [handsOf(['AsAh', 'QsQh', '8c7c']), handsOf(['JsJh', 'TsTh']), handsOf(['8s8h', '6s6h', 'QdJd', '3h3d'])];
  const icm = { kind: 'icm', stacks: [6.1, 6.1, 6.1, 14, 3], starts: [8.6, 8.8, 8.33, 14.5, 3], payouts: [5000, 3000, 2000], seats: [0, 1, 2] };
  const split = async (spot, threads) => { const parts = scattered(spot, threads, random(3)); await parts.solver.iterate(); return parts; };
  // `rest`: what is said besides the arrays the parts make (templates and messages), as a share of them.
  for (const [street, stack, utility, runouts, rest] of [['river', 6.1, null, 1, 0.1], ['turn', 6.1, icm, 48, 0.3], ['turn', 6.1, null, 48, 0.3], ['flop', 2.6, null, (49 * 48) / 2, 0.1],
    ['turn', [6.1, 6.1, 2.3], null, 48, 0.3], ['turn', [2.3, 6.1, 6.1], { ...icm, stacks: [2.3, 6.1, 6.1, 14, 3], starts: [4.8, 8.8, 8.33, 14.5, 3] }, 48, 0.3]]) {
    const board = ['Ks', '9d', '4c', '7h', '2s'].slice(0, { flop: 3, turn: 4, river: 5 }[street]);
    const spot = makeThreeway({ street, board: ints(board), pot: 7.93, stacks: Array.isArray(stack) ? stack : even(stack), hands: small, sizes: THREEWAY_TREES.small, utility });
    const solve = solved(spot, 1);
    const general = utility !== null;
    const scratch = ['upper', 'shard'].reduce((all, role) => all + partScratchBytes(spot, role, general, Array.isArray(stack)), 0);
    assert.deepEqual(solve.bytes, { storage: 8 * spot.layout.cells, tables: TABLE_BYTES * 9 * runouts, scratch }, street);
    // Reading makes nothing that is kept.
    const first = [...decisionsOf(spot).values()][0];
    solve.solver.strategies([first.address]);
    solve.solver.valuesBelow(first.address, first.player, [1, 2].map((step) => spot.hands[(first.player + step) % 3].weight));
    solve.solver.gains();
    assert.deepEqual(solve.bytes, { storage: 8 * spot.layout.cells, tables: TABLE_BYTES * 9 * runouts, scratch });
    const said = estimateThreewayBytes(spot, { threads: 0 });
    assert.equal(said.storage, solve.bytes.storage);
    // What a process takes with nothing in it is a room that hides anything: held together without it.
    const made = said.storage + solve.bytes.tables + solve.bytes.scratch;
    const own = said.total - CHILD_BYTES - BASE_BYTES.process;
    assert.ok(own >= made && own <= (1 + rest) * made, `${street}: ${own} for ${made}`);
    if (street === 'river') continue;
    // Split, every part has working arrays and tables of its own.
    const [two, five] = [2, 5].map((threads) => estimateThreewayBytes(spot, { threads }));
    assert.equal(two.storage, said.storage);
    for (const [threads, { workers }] of [[2, two], [5, five]]) {
      const { parts } = await split(spot, threads);
      const theirs = parts.reduce((all, part) => all + part.storageBytes + part.tableBytes + part.scratchBytes, 0);
      const room = workers - threads * BASE_BYTES.worker;
      assert.ok(room >= theirs && room <= (1 + 2 * rest) * theirs, `${street} in ${threads}: ${room} for ${theirs}`);
    }
    assert.ok(five.total > two.total && five.total === five.coordinator + five.workers);
  }
  // What another hand for each player takes, to the byte: nothing that goes with the hands is hidden behind the templates.
  const more = small.map((h, p) => { const next = handsOf([['5s5h'], ['TdTc'], ['Ac2c']][p]); return Object.fromEntries(['c1', 'c2', 'weight', 'cls'].map((key) => [key, h[key].constructor.from([...h[key], ...next[key]])])); });
  const [few, many] = [small, more].map((hands) => makeThreeway({ street: 'turn', board: ints(['Ks', '9d', '4c', '7h']), pot: 7.93, stacks: even(6.1), hands, sizes: THREEWAY_TREES.small }));
  // What is left of what is said is the process, and the templates: their arrays, a number a node more, 200 bytes a decision and what the
  // ends are worth.
  assert.equal(CHILD_BYTES, FLOP_CHILD_BYTES);
  const { templates } = few.templateSet;
  const arrays = sum([...templates, ...few.layout.templates].flatMap((one) => Object.values(one).filter(ArrayBuffer.isView).map(({ byteLength }) => byteLength)));
  const tablesOf = (spot) => { const { chips, tables, sides } = threewayTables(spot); return sum([...(chips ?? []), ...(tables ?? []), ...(sides ?? []).flatMap((side) => (side === null ? [] : [side.at, side.values]))].map(({ byteLength }) => byteLength)); };
  const ofTemplates = arrays + 4 * sum(templates.map(({ size }) => size)) + 200 * sum(templates.map(({ decisions }) => decisions)) + tablesOf(few);
  for (const threads of [1, 2, 5]) {
    const [a, b] = await Promise.all([few, many].map(async (spot) => {
      const { plan, upper, parts } = await split(spot, threads);
      const hands = sum(spot.hands.map((h) => h.c1.length));
      const made = (part) => part.storageBytes + part.tableBytes + part.scratchBytes;
      // The reaches of two players at every exit for each traversal and what comes back there for the third; a question.
      const order = made(upper) + 8 * plan.slots * 3 * hands + 8 * 32 * Math.max(...spot.hands.map((h) => h.c1.length));
      // And the vectors a worker answers with: one for each player, of all its entries.
      const theirs = sum(parts.map((part, h) => made(part) + 8 * plan.entries[h].length * hands));
      // One worker has it all: the order is kept in it too.
      return threads === 1 ? { coordinator: 0, workers: order + theirs } : { coordinator: order, workers: theirs };
    }));
    assert.deepEqual(estimateThreewayBytes(few, { threads }), { storage: 8 * few.layout.cells, coordinator: BASE_BYTES.process + CHILD_BYTES + ofTemplates + a.coordinator,
      workers: threads * (BASE_BYTES.worker + ofTemplates) + a.workers, total: BASE_BYTES.process + CHILD_BYTES + threads * BASE_BYTES.worker + (threads + 1) * ofTemplates + a.coordinator + a.workers }, `${threads}`);
    const [said, saidMore] = [few, many].map((spot) => estimateThreewayBytes(spot, { threads }));
    for (const key of ['coordinator', 'workers']) assert.equal(saidMore[key] - said[key], b[key] - a[key], `${key} of ${threads}`);
  }
  // A tournament spot takes larger tables of its ends, in every worker, and wider working arrays.
  const [chips, prizes] = [null, icm].map((utility) => makeThreeway({ street: 'turn', board: ints(['Ks', '9d', '4c', '7h']), pot: 7.93, stacks: even(6.1), hands: small, sizes: THREEWAY_TREES.small, utility }));
  assert.equal(threewayTables(chips).tables, null);
  const values = tablesOf(prizes) - tablesOf(chips);
  assert.ok(values > 0);
  // (The tables of a side pot too, to the byte: how many there are, and how large.)
  for (const utility of [null, { ...icm, stacks: [6.1, 2.3, 6.1, 14, 3], starts: [8.6, 5, 8.33, 14.5, 3] }]) {
    const spot = makeThreeway({ street: 'turn', board: ints(['Ks', '9d', '4c', '7h']), pot: 7.93, stacks: [6.1, 2.3, 6.1], hands: small, sizes: THREEWAY_TREES.small, utility });
    assert.equal(tablesBytes(spot), tablesOf(spot));
    assert.equal(utility !== null, threewayTables(spot).sides?.some(Boolean) ?? false);
  }
  const wider = (role) => partScratchBytes(prizes, role, true) - partScratchBytes(chips, role, false);
  for (const threads of [0, 2, 5]) {
    assert.equal(estimateThreewayBytes(prizes, { threads }).total - estimateThreewayBytes(chips, { threads }).total, (1 + threads) * values + wider('upper') + Math.max(1, threads) * wider('shard'), `${threads}`);
  }
});
