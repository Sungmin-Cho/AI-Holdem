// Side pots of the three-player solver (issue 523): who contends for what, what an end is worth in chips and in prize money, and games
// whose answer is known: by hand, by the heads-up solver, or by counting every deal. (The betting is held against the engine in
// solver-threeway-engine.test.js, whole solves against counting deals in solver-threeway-reference.test.js.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { scoreCards } from '../shared/poker-eval.js';
import { createLocalSolver } from '../training/solver/kernel-split.js';
import { NODE } from '../training/solver/kernel-base.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { admitThreeway, THREEWAY_CLASSES, threewayEstimate, threewayHands, threewayMostEnds } from '../training/solver/threeway-limits.js';
import { describeThreeway, makeThreeway, normalizeThreewaySpot, prepareThreewaySpot, threewaySpotOf } from '../training/solver/threeway-spot.js';
import { createLocalThreeway } from '../training/solver/threeway-split.js';
import { createTerminals } from '../training/solver/threeway-terminals.js';
import { THREEWAY_TREES } from '../training/solver/threeway-tree.js';
import { SIDE_VALUES, hasSidePot, settle, threewayModel, threewayTables } from '../training/solver/threeway-utility.js';
import { spec } from './helpers/solver-kernel-fixtures.mjs';
import { EMPTY_SEAT, cellsOf, decisionsOf, even, farthest, handsOf, ints, random, rangeOn, writeStrategy } from './helpers/solver-threeway-fixtures.mjs';
import { takenBack } from './helpers/solver-threeway-reference.mjs';

const LOW = ['8s', '3d', '4c', '7h', '2s'];
const sum = (list) => list.reduce((a, b) => a + b, 0);

// ------------------------------------------------------------ who contends for what
test('the main pot is for everyone still in, the side pot for the two who put in more, and what nobody else put in goes back', () => {
  const none = { main: 0, side: 0, deep: 0, sure: 0, sureTo: -1 };
  for (const [what, commit, alive, expected] of [
    ['checked down', [0, 0, 0], 7, { main: 9 }],
    ['all three put in the same', [4, 4, 4], 7, { main: 21 }],
    ['one was all in before the street', [0, 5, 5], 7, { main: 9, side: 10, deep: 6 }],
    ['one is all in for less', [2, 5, 5], 7, { main: 15, side: 6, deep: 6 }],
    ['... in the middle', [5, 2, 5], 7, { main: 15, side: 6, deep: 5 }],
    ['... and last', [5, 5, 2], 7, { main: 15, side: 6, deep: 3 }],
    ['all but one folded', [5, 2, 3], 1, { sure: 19, sureTo: 0 }],
    ['one of the deep two folded to the last bet: what is above the short stack is the other\'s', [2, 8, 5], 3, { main: 15, sure: 9, sureTo: 1 }],
    ['a bet that was not called in full', [5, 0, 2.5], 5, { main: 14, sure: 2.5, sureTo: 0 }],
    ['the short one folded: one pot', [2, 5, 5], 6, { main: 21 }],
    ['who folded put in less than the short stack', [1, 2, 5], 6, { main: 14, sure: 3, sureTo: 2 }],
  ]) {
    assert.deepEqual(settle(9, commit, alive), { ...none, ...expected }, what);
  }
  for (const [commit, alive] of [[[1, 2, 3], 7], [[5, 2, 2], 6], [[0, 0, 0], 0]]) assert.throws(() => settle(9, commit, alive), { code: 'SOLVER_INTERNAL' }, `${commit} ${alive}`);
});

test('what everyone has in chips, by hand', () => {
  // A pot of 9 and 2, 5 and 5 put in: 15 for all, 6 for players 1 and 2. A third of the 9 is what each began with.
  const model = threewayModel({ pot: 9, stacks: [2, 5, 5] });
  const at = (W, V, commit = [2, 5, 5], alive = 7) => [0, 1, 2].map((p) => model.value(p, commit, alive, W, V));
  assert.deepEqual(at(1, 2), [15 - 5, 6 - 8, -8], 'the short stack has the best hand and player 1 the next');
  assert.deepEqual(at(1, 6), [10, 3 - 8, 3 - 8], '... the two others the same one');
  assert.deepEqual(at(2, 2), [-5, 21 - 8, -8], 'player 1 has both');
  assert.deepEqual(at(3, 2), [7.5 - 5, 7.5 + 6 - 8, -8], 'the main pot is shared, the side pot is not');
  assert.deepEqual(at(6, 6), [-5, 10.5 - 8, 10.5 - 8], 'both are shared by the same two');
  assert.deepEqual(at(7, 6), [0, 0, 0], 'everyone the same hand: as at the start');
  assert.deepEqual(at(2, 2, [0, 5, 5]), [-3, 19 - 8, -8], 'one who has put in nothing contends for what was there');
  assert.deepEqual(at(1, 0, [2, 8, 5], 3), [15 - 5, 9 - 11, -8], 'the best hand is the short one\'s, what is above goes to the one who is left');
  assert.throws(() => at(1, 0), { code: 'SOLVER_INTERNAL' }, 'a side pot nobody wins');
  assert.equal(model.bound, 21);
});

// ------------------------------------------------------------ prize money
const PRIZES = { kind: 'icm', stacks: [2.5, 5, 5, 8], starts: [5, 7.5, 8, 8], payouts: [5000, 3000, 2000], seats: [0, 1, 2] };
test('in prize money the ends are those of the stacks they leave, and who goes out with who by the stacks before the hand', () => {
  // 28.5 chips and prizes of 10,000: a chip of prize money is worth 28.5 / 10,000 of them. The pot of 8 is what was put in before.
  const model = threewayModel({ pot: 8, stacks: [2.5, 5, 5], utility: PRIZES });
  // The chance of each place goes by the chips that are left (Malmuth-Harville), worked out here for two and three seats with chips.
  const three = (chips) => chips.map((own, p) => {
    const all = sum(chips);
    const second = sum(chips.map((x, w) => (w === p ? 0 : (x / all) * (own / (all - x)))));
    return (own / all) * 5000 + second * 3000 + (1 - own / all - second) * 2000;
  });
  const begins = [0, 1, 2].map((p) => { // all four with their share of the pot, by going through every order of the places
    const chips = [2.5, 5, 5, 8].map((x, seat) => x + (seat < 3 ? 8 / 3 : 0));
    let worth = 0;
    const go = (left, chance, place) => { if (place === 3) return; const all = sum(left.map((seat) => chips[seat])); for (const seat of left) { const c = (chance * chips[seat]) / all; if (seat === p) worth += c * PRIZES.payouts[place]; else go(left.filter((x) => x !== seat), c, place + 1); } };
    go([0, 1, 2, 3], 1, 0);
    return worth;
  });
  const expect = (what, W, V, prizes) => [0, 1, 2].forEach((p) => { const got = model.value(p, [2.5, 5, 5], 7, W, V); const wanted = ((prizes[p] - begins[p]) * 28.5) / 10_000; assert.ok(Math.abs(got - wanted) <= 1e-12, `${what}: ${got} for ${wanted} of player ${p}`); });
  // 0 wins 8 + 3 x 2.5, 1 wins the 5 of the side pot, 2 is out: fourth of four, no prize.
  const shortBest = three([15.5, 5, 8]);
  expect('the short stack best, then player 1', 1, 2, [shortBest[0], shortBest[1], 0]);
  // 1 has everything: 20.5, against the 8 of the seat that is not in the hand. 0 and 2 are out in one hand; 2 began it with more.
  expect('two go out, the one who began with more is third', 2, 2, [0, 5000 * (20.5 / 28.5) + 3000 * (8 / 28.5), 2000]);
  // 0 and 1 share the main pot, 1 has the side pot.
  const shared = three([7.75, 12.75, 8]);
  expect('the main pot shared', 3, 2, [shared[0], shared[1], 0]);
});

/** Every way three hands can stand to each other, as strengths: 13 orders. */
const ORDERS = [];
for (const a of [0, 1, 2]) for (const b of [0, 1, 2]) for (const c of [0, 1, 2]) { const used = new Set([a, b, c]); if ([...used].every((x) => x === 0 || used.has(x - 1))) ORDERS.push([a, b, c]); }
const best = (strength, among) => { const top = Math.max(...among.map((p) => strength[p])); return sum(among.filter((p) => strength[p] === top).map((p) => 1 << p)); };

test('prizes for first place alone are the chips, whoever is short and however the hands stand', () => {
  assert.equal(ORDERS.length, 13);
  for (const short of [0, 1, 2]) {
    const stacks = [0, 1, 2].map((p) => (p === short ? 3.5 : 11));
    const pot = 9;
    const icm = threewayModel({ pot, stacks, utility: { kind: 'icm', stacks: [...stacks.map((x, p) => x + p), 4], starts: [...stacks.map((x, p) => x + p + 3), 4], payouts: [10000], seats: [0, 1, 2] } });
    const chips = threewayModel({ pot, stacks });
    const commit = [...stacks];
    for (const strength of ORDERS) {
      const [W, V] = [best(strength, [0, 1, 2]), best(strength, [0, 1, 2].filter((p) => p !== short))];
      const back = takenBack(pot, commit, strength);
      const values = [0, 1, 2].map((p) => chips.value(p, commit, 7, W, V));
      assert.ok(Math.abs(sum(values)) <= 1e-12);
      values.forEach((value, p) => {
        assert.ok(Math.abs(value - (back[p] - commit[p] - pot / 3)) <= 1e-12, `${short} ${strength} ${p}`);
        assert.ok(Math.abs(icm.value(p, commit, 7, W, V) - value) <= 1e-11, `${short} ${strength} ${p}`);
      });
    }
  }
});

test('... and the same strategies are worth the same and gain the same under both', () => {
  const rnd = random(13);
  const hands = [handsOf(['AsAd', 'KhQh', '8h7d', '6c5c', 'JcTc'], [1, 0.8, 0.45, 1, 0.33]), handsOf(['KsKd', 'AhQh', '8d7s', '6c5d'], [1, 0.7, 1, 0.21]), handsOf(['QsQd', 'JhTh', '9h9d', 'AsKh'], [0.9, 1, 0.35, 1])];
  for (const [street, tree] of [['river', 'medium'], ['turn', 'small']]) for (const short of [0, 1, 2]) {
    const stacks = [0, 1, 2].map((p) => (p === short ? 2.2 : 6.1));
    const utility = { kind: 'icm', stacks: [...stacks, 14, 3], starts: [...stacks.map((x) => x + 2.5), 14, 3], payouts: [10000], seats: [0, 1, 2] };
    const [icm, chips] = [utility, null].map((one) => { const spot = makeThreeway({ street, board: ints(LOW.slice(0, street === 'river' ? 5 : 4)), pot: 7.5, stacks, hands, sizes: THREEWAY_TREES[tree], utility: one }); return { spot, ...createLocalThreeway({ spot }) }; });
    assert.ok(hasSidePot(icm.spot) && threewayTables(icm.spot).sides.some(Boolean) && threewayTables(chips.spot).tables === null);
    const [mine, theirs] = [icm.pages(), chips.pages()];
    mine.sums.forEach((page, k) => page.forEach((_, x) => { page[x] = rnd() < 0.2 ? 0 : rnd(); theirs.sums[k][x] = page[x]; }));
    const [a, b] = [icm.solver.gains(), chips.solver.gains()];
    assert.ok(farthest(a.values, b.values) <= 1e-9 && farthest(a.gains, b.gains) <= 1e-9, `${street}, ${short} is short: ${a.values} for ${b.values}`);
    assert.ok(Math.max(...b.gains) > 0.01 && Math.abs(sum(b.values)) <= 1e-9);
  }
});

test('the empty seat of a game of two has nothing in the table of chips, as in the model', () => {
  for (const alive of [3, 5, 6]) {
    const absent = [0, 1, 2].find((p) => !((alive >> p) & 1));
    const spot = makeThreeway({ street: 'river', board: ints(LOW), pot: 9, stacks: even(17), hands: [0, 1, 2].map((p) => (p === absent ? EMPTY_SEAT : handsOf([['AsAd'], ['KsKd'], ['QsQd']][p]))), sizes: THREEWAY_TREES.small, alive, held: 4 });
    const model = threewayModel(spot);
    const { chips } = threewayTables(spot);
    let ends = 0;
    spot.templateSet.templates.forEach((T, t) => {
      for (let node = 0; node < T.size; node += 1) {
        if (T.kind[node] !== NODE.FOLD && T.kind[node] !== NODE.SHOWDOWN) continue;
        ends += 1;
        const commit = Array.from(T.commitAt.subarray(3 * node, 3 * node + 3));
        // Shared equally by who is in, or all of it for the one who is left.
        for (const p of [0, 1, 2]) assert.ok(Math.abs(chips[t][5 * node + p] - model.value(p, commit, T.aliveAt[node], T.aliveAt[node])) <= 1e-12, `${alive}, ${commit}, player ${p}`);
        assert.equal(chips[t][5 * node + absent], 0);
      }
    });
    assert.ok(ends > 5);
  }
});

// ------------------------------------------------------------ the pairs of hands behind every order
/** `count` different hands out of `cards`, with weights in (0, 1]. */
function randomHands(rnd, cards, count) {
  const pairs = new Map();
  while (pairs.size < count) { const [a, b] = [0, 1].map(() => cards[Math.floor(rnd() * cards.length)]); if (a !== b) pairs.set(Math.min(a, b) * 52 + Math.max(a, b), [Math.min(a, b), Math.max(a, b)]); }
  const list = [...pairs.values()];
  return { c1: Uint8Array.from(list, ([c]) => c), c2: Uint8Array.from(list, ([, d]) => d), weight: Float64Array.from(list, () => 0.05 + 0.95 * rnd()) };
}
const place = (strength) => ORDERS.findIndex((order) => [[0, 1], [0, 2], [1, 2]].every(([x, y]) => Math.sign(order[x] - order[y]) === Math.sign(strength[x] - strength[y])));

for (const [name, board, few, count] of [['a dry board', ['Ks', '9d', '4c', '7h', '2s'], null, 40], ['a board many hands play', ['8s', '7d', '6c', '5h', '4s'], null, 40],
  ['straights', ['7s', '8d', '9h', 'Kc', '2d'], ['5s', '5h', '6s', '6h', '6d', 'Ts', 'Th', 'Js', 'Jh'], 28], ['hands of a few cards', ['Ks', '9d', '4c', '7h', '2s'], ['As', 'Ah', 'Ad', 'Ac', 'Kh', 'Kd', 'Kc', 'Qs', 'Qh'], 28]]) {
  test(`with a side pot the mass of every order of the hands is that of counting the deals, and nothing where there is none: ${name}`, () => {
    const rnd = random(29);
    const cards = few ? ints(few) : Array.from({ length: 52 }, (_, card) => card).filter((card) => !ints(board).includes(card));
    let zeros = 0;
    const came = new Set();
    for (let round = 0; round < 3; round += 1) {
      const hands = [0, 1, 2].map(() => randomHands(rnd, cards, count - 5 * round));
      const terminals = createTerminals({ hands, board: ints(board), general: true, sided: true, ...(round === 0 ? {} : { looks: [0, 40][round - 1] }) });
      const strengths = terminals.tableFor([]);
      const reach = hands.map((h) => Float64Array.from(h.weight, (w) => (rnd() < 1 / 3 ? 0 : w * rnd())));
      const strength = hands.map((h) => Array.from(h.c1, (c, i) => scoreCards([c, h.c2[i], ...ints(board)])));
      for (const pl of [0, 1, 2]) {
        const [q, r] = [(pl + 1) % 3, (pl + 2) % 3];
        const n = hands[pl].c1.length;
        // By order (of the strengths of players 0, 1 and 2), hand by hand.
        const mass = ORDERS.map(() => new Float64Array(n));
        for (let i = 0; i < n; i += 1) for (let j = 0; j < hands[q].c1.length; j += 1) for (let k = 0; k < hands[r].c1.length; k += 1) {
          if (new Set([[pl, i], [q, j], [r, k]].flatMap(([p, x]) => [hands[p].c1[x], hands[p].c2[x]])).size !== 6) continue;
          const own = []; own[pl] = strength[pl][i]; own[q] = strength[q][j]; own[r] = strength[r][k];
          mass[place(own)][i] += reach[q][j] * reach[r][k];
        }
        const scale = sum(reach[q]) * sum(reach[r]);
        const total = new Float64Array(n);
        terminals.pairMass(pl, reach[q], reach[r], total);
        for (const short of [0, 1, 2]) {
          // The model says which order each value is of: one that is 1 in one of the 13 orders and 0 in the others. Two orders the player
          // cannot tell apart (it loses both pots either way) have one value, and so one mass.
          const deep = 7 & ~(1 << short);
          const told = new Map();
          ORDERS.forEach((order, k) => { const key = `${best(order, [0, 1, 2])} ${best(order, [0, 1, 2].filter((p) => p !== short))}`; told.set(key, [...(told.get(key) ?? []), k]); });
          for (const orders of told.values()) {
            const [W, V] = [best(ORDERS[orders[0]], [0, 1, 2]), best(ORDERS[orders[0]], [0, 1, 2].filter((p) => p !== short))];
            const values = sideValues(pl, short, deep, (w, v) => (w === W && v === V ? 1 : 0));
            const expected = Array.from({ length: n }, (_, i) => sum(orders.map((k) => mass[k][i])));
            for (const ready of [true, false]) {
              const out = new Float64Array(n);
              const left = ready ? total : new Float64Array(n).fill(NaN);
              terminals.sideOutcomes(pl, short, values, reach[q], reach[r], left, strengths, out, ready);
              for (let i = 0; i < n; i += 1) {
                assert.ok(Math.abs(out[i] - expected[i]) <= 1e-11 * scale, `player ${pl}, ${short} short, winners ${W} and ${V}, hand ${i}: ${out[i]} for ${expected[i]}`);
                if (expected[i] === 0) { assert.equal(out[i], 0, `player ${pl}, ${short} short, winners ${W} and ${V}, hand ${i}`); zeros += 1; } else came.add(`${pl} ${short} ${W} ${V}`);
                assert.ok(Math.abs(left[i] - total[i]) <= 1e-11 * scale);
              }
            }
          }
          // Every order its own number.
          const numbers = Array.from({ length: 64 }, () => 20 * rnd() - 10);
          const out = new Float64Array(n);
          terminals.sideOutcomes(pl, short, sideValues(pl, short, deep, (w, v) => numbers[8 * w + v]), reach[q], reach[r], total, strengths, out);
          for (let i = 0; i < n; i += 1) {
            const expected = sum(ORDERS.map((order, k) => mass[k][i] * numbers[8 * best(order, [0, 1, 2]) + best(order, [0, 1, 2].filter((p) => p !== short))]));
            assert.ok(Math.abs(out[i] - expected) <= 1e-10 * scale, `player ${pl}, ${short} short, hand ${i}: ${out[i]} for ${expected}`);
          }
        }
      }
    }
    assert.ok(zeros > 1000 && came.size >= 60, `${zeros} ${came.size}`);
  });
}
test('a pair of hands that is hardly ever there counts in each of the three orders that a side pot tells apart', () => {
  // Player 0 has a pair of nines. The one with less beats it with kings a millionth of the time, and its other hand shares a nine with it;
  // of the third player's hands one shares the eight, and one, a millionth as well, is weaker, as strong or stronger. That is a pair of
  // 1e-12 of the reaches, less than rounding may leave of nothing.
  const board = ['Ks', '9d', '4c', '7h', '2d'];
  for (const [other, order] of [['6c5c', [1, 2, 0]], ['9c8c', [0, 1, 0]], ['Qc9h', [0, 2, 1]]]) for (const short of [1, 2]) for (const looks of [0, 16384]) {
    const deep = 3 - short;
    const hands = [handsOf(['9s8s'])];
    hands[short] = handsOf(['9s6d', 'AhKd'], [1, 1e-6]);
    hands[deep] = handsOf(['8s5d', other], [1, 1e-6]);
    const terminals = createTerminals({ hands, board: ints(board), general: true, sided: true, looks });
    const strength = []; [strength[0], strength[short], strength[deep]] = order;
    const [W, V] = [best(strength, [0, 1, 2]), best(strength, [0, deep])];
    const out = new Float64Array(1);
    const left = new Float64Array(1);
    terminals.sideOutcomes(0, short, sideValues(0, short, 1 | (1 << deep), (w, v) => (w === W && v === V ? 1 : 0)), hands[1].weight, hands[2].weight, left, terminals.tableFor([]), out, false);
    assert.ok(Math.abs(out[0] - 1e-12) <= 1e-14, `${other}, ${short} short, ${looks}: ${out[0]}`);
  }
});

/**
 * The values sideOutcomes is given for player pl, from a value of (who wins the main pot, who wins the side pot). Written out here as
 * the strengths of pl's own hand and the two others': `a` first, the short one's unless that is pl.
 */
function sideValues(pl, short, deep, value) {
  const a = pl === short ? (pl + 1) % 3 : short;
  const b = 3 - pl - a;
  const rows = [[2, 0, 1], [1, 0, 0], [2, 1, 0], [1, 1, 0], [1, 0, 1], [0, 0, 0], [1, 2, 0], [0, 1, 2], [0, 1, 1], [0, 1, 0], [0, 2, 1]];
  assert.equal(rows.length, SIDE_VALUES);
  return Float64Array.from(rows, (row) => { const strength = []; strength[pl] = row[0]; strength[a] = row[1]; strength[b] = row[2]; return value(best(strength, [0, 1, 2]), best(strength, [0, 1, 2].filter((p) => (deep >> p) & 1))); });
}

test('where all three always tie nobody gains by a bet that is called, with a side pot as well: exactly nothing', () => {
  const royal = ['As', 'Ks', 'Qs', 'Js', 'Ts'];
  const lists = [[{ 22: 1 }, { A9s: 0.7 }, { '92o': 0.3 }], [{ A2s: 0.9 }, { AA: 0.37 }, { 22: 0.11, K2s: 1, Q2s: 0.6 }]];
  for (const short of [0, 1, 2]) for (const icm of [false, true]) for (const ranges of lists) for (const turn of [0, 1, 2]) {
    const stacks = [0, 1, 2].map((p) => (p === short ? 2.5 : 5));
    const utility = icm ? { kind: 'icm', stacks, starts: stacks.map((x) => x + 2.5), payouts: [6000, 2800, 1200], seats: [0, 1, 2] } : null;
    const hands = [0, 1, 2].map((p) => rangeOn(ranges[(p + turn) % 3], royal));
    const spot = makeThreeway({ street: 'river', board: ints(royal), pot: 7.5, stacks, hands, sizes: THREEWAY_TREES.small, utility });
    const { solver, pages } = createLocalThreeway({ spot });
    for (const { address, player, actions } of decisionsOf(spot).values()) {
      if (player === 0) continue;
      const { page, at } = cellsOf(spot, address);
      const n = hands[player].c1.length;
      actions.forEach(({ kind }, a) => { if (kind === 'check' || kind === 'call') pages().regrets[page].fill(1, at + a * n, at + (a + 1) * n); });
    }
    solver.iterate();
    const first = [...decisionsOf(spot).values()][0];
    const { page, at } = cellsOf(spot, first.address);
    const regrets = [...pages().regrets[page].slice(at, at + first.actions.length * hands[0].c1.length)];
    assert.ok(first.actions.length > 1 && regrets.every((regret) => regret === 0), `${short} is short, ${icm ? 'prizes' : 'chips'}: ${regrets.filter(Boolean).slice(0, 3)}`);
  }
});

// ------------------------------------------------------------ games of two
const POT = 6.37;
const STACK = 17.23;
const TREE = THREEWAY_TREES.medium;
const HEADS_UP_TREE = { bet: [...TREE[2].bet], raise: [...TREE[2].raise], maxRaises: TREE[2].maxRaises };
const LOSER = handsOf(['3h3d']);
const RANGES = [{ AA: 1, KQs: 1, T9s: 0.5, 99: 0.25, 77: 0.7 }, { QQ: 1, AKs: 1, '97s': 1, 55: 1, 44: 0.75 }];
const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
for (const [name, left] of [['folds to any bet', 3.1], ['was all in before', 0]]) for (const seats of [[0, 1], [0, 2], [1, 2]]) {
  test(`a short stack with a losing hand that ${name} leaves seats ${seats.join(' and ')} the heads-up game of their own stacks`, () => {
    const third = 3 - seats[0] - seats[1];
    const hands = [LOSER, LOSER, LOSER];
    seats.forEach((s, p) => { hands[s] = rangeOn(RANGES[p], BOARD); });
    const three = makeThreeway({ street: 'river', board: ints(BOARD), pot: POT, stacks: [0, 1, 2].map((p) => (p === third ? left : STACK)), hands, sizes: TREE, passive: left > 0 ? third : null });
    const two = prepareKernelSpot(spec({ street: 'river', board: BOARD, pot: POT, stack: STACK, ranges: RANGES, tree: HEADS_UP_TREE }));
    assert.equal(hasSidePot(three), left === 0);
    const { solver: solver2 } = createLocalSolver({ spot: two });
    for (let it = 0; it < 30; it += 1) solver2.iterate();
    const theirs = decisionsOf(two, { seat: (p) => seats[p] });
    const mine = decisionsOf(three, { silent: (p) => p === third });
    assert.deepEqual([...mine.keys()], [...theirs.keys()], 'the same decisions, up to both stacks');
    const ours = createLocalThreeway({ spot: three });
    const again = createLocalSolver({ spot: two });
    const strategies = solver2.strategies([...theirs.values()].map(({ address }) => address));
    [...theirs].forEach(([key, { address }], k) => { writeStrategy(three, ours.pages(), mine.get(key).address, strategies[k]); writeStrategy(two, again.pages(), address, strategies[k]); });
    const { gains, values } = ours.solver.gains();
    // (A value is counted from a third of the pot here and from half of it there.)
    assert.ok(farthest(seats.map((s) => values[s] - POT / 6), [again.solver.gameValue(0), again.solver.gameValue(1)]) <= 1e-12, `${values}`);
    assert.ok(Math.abs(values[third] + POT / 3) <= 1e-12 && gains[third] === 0);
    assert.ok(Math.abs((gains[seats[0]] + gains[seats[1]]) / 2 - again.solver.exploitability()) <= 1e-12 && Math.max(...gains) > 1e-6);
  });
}

/** What everyone has and could gain when each plays one action everywhere: `play(player, key, actions)` gives its kind. */
function played({ hands, stacks, pot, play }) {
  const spot = makeThreeway({ street: 'river', board: ints(LOW), pot, stacks, hands: hands.map((hand) => handsOf([hand])), sizes: THREEWAY_TREES.small });
  const { solver, pages } = createLocalThreeway({ spot });
  for (const [key, { address, player, actions }] of decisionsOf(spot)) {
    const kind = play(player, key, actions);
    assert.ok(actions.some((action) => action.kind === kind), `${kind} at ${key}`);
    writeStrategy(spot, pages(), address, actions.map((action) => (action.kind === kind ? 1 : 0)));
  }
  return solver.gains();
}
const facing = (actions) => actions.some(({ kind }) => kind === 'fold');

test('what a player could gain is counted against what the two others do, by hand', () => {
  const near = (got, expected, what) => assert.ok(farthest(got, expected) <= 1e-12, `${what}: ${got} for ${expected}`);
  // A pot of 6. The last player has aces and 2 left, the two others kings and queens and 10. Everyone checks; any bet is called.
  const calls = played({ hands: ['KsKd', 'QsQd', 'AsAd'], stacks: [10, 10, 2], pot: 6, play: (p, key, actions) => (facing(actions) ? 'call' : 'check') });
  near(calls.values, [-2, -2, 4], 'checked down');
  // Kings all in: 12 for the aces, 16 for the kings, which put in 10. Queens have nothing better than to check. Aces win 4 more all in.
  near(calls.gains, [6, 0, 4], 'when bets are called');
  // If the aces fold to a bet the kings win all of it, 6 and the 10 of the queens, where they had nothing: 16 more.
  const folds = played({ hands: ['KsKd', 'QsQd', 'AsAd'], stacks: [10, 10, 2], pot: 6, play: (p, key, actions) => (!facing(actions) ? 'check' : p === 2 ? 'fold' : 'call') });
  near(folds.gains, [16, 0, 4], 'when the short stack folds');
  // The aces have nothing left: the pot is theirs whatever happens, and the two others play for the side pot alone.
  const allIn = played({ hands: ['KsKd', 'QsQd', 'AsAd'], stacks: [10, 10, 0], pot: 6, play: (p, key, actions) => (facing(actions) ? 'call' : 'check') });
  near(allIn.values, [-2, -2, 4], 'the pot is the aces\'');
  near(allIn.gains, [10, 0, 0], 'and a call the kings\'');
  const bets = played({ hands: ['KsKd', 'QsQd', 'AsAd'], stacks: [10, 10, 0], pot: 6, play: (p, key, actions) => (facing(actions) ? 'call' : 'allin') });
  near(bets.values, [8, -12, 4], 'the kings all in and called');
  near(bets.gains, [0, 10, 0], 'the queens would fold');
});

// ------------------------------------------------------------ the spot
const SPOT = Object.freeze({ schemaVersion: 2, sidePot: 'exact', kind: 'threeway', street: 'river', board: LOW, pot: 9, stacks: [17.5, 6, 12.5], ranges: [{ AA: 1, KQs: 1, T9s: 0.5 }, { QQ: 1, AKs: 1, JTs: 0.75 }, { 99: 1, 88: 1, A5s: 1 }], tree: 'medium', line: null, observed: null });
test('a spot with a side pot says so in its description, and is another game than the one that leaves it out', () => {
  const normalized = normalizeThreewaySpot(SPOT);
  assert.deepEqual(normalized, SPOT);
  const spot = threewaySpotOf(describeThreeway(normalized));
  assert.deepEqual([spot.stacks, spot.sidePots, spot.approximate, hasSidePot(spot)], [[12.5, 6, 12.5], true, { sidePot: false }, true]);
  // What each can put in is what somebody else has: the most in the tree is that.
  const most = [0, 1, 2].map((p) => Math.max(...spot.templateSet.templates.flatMap((T) => Array.from({ length: T.size }, (_, node) => T.commitAt[3 * node + p]))));
  assert.deepEqual(most, [12.5, 6, 12.5]);
  const { sidePot, ...without } = SPOT;
  for (const change of [without, { ...SPOT, sidePot: true }, { ...SPOT, sidePot: 'approximate' }, { ...SPOT, sidePot: undefined }, { ...without, schemaVersion: 1, sidePot: 'exact' }, { ...SPOT, schemaVersion: 3 }]) {
    assert.throws(() => normalizeThreewaySpot(change), { code: 'SOLVER_SPEC_INVALID' }, JSON.stringify(change));
  }
  // Prizes are asked of the stacks that are played.
  const utility = { kind: 'icm', stacks: [17.5, 6, 12.5, 9], starts: [20.5, 9, 15.5, 9], payouts: [5000, 3000, 2000], seats: [0, 1, 2] };
  assert.deepEqual(prepareThreewaySpot({ ...SPOT, utility }).utility, utility);
});

test('which of the two games it is goes by whole ten-thousandths of a big blind', () => {
  const { sidePot: _, ...one } = { ...SPOT, schemaVersion: 1 };
  for (const [gap, first, second] of [[0, { version: 1, approximate: false }, { version: 1, approximate: false }], [0.0001, { version: 1, approximate: true }, { version: 2, approximate: false }],
    [1, { version: 1, approximate: true }, { version: 2, approximate: false }], [1.0001, 'side-pot', { version: 2, approximate: false }]]) {
    const stacks = [3.53 + gap, 3.53, 30];
    const said = (spot) => { try { const normalized = normalizeThreewaySpot({ ...spot, stacks }); const made = threewaySpotOf(describeThreeway(normalized)); return { version: normalized.schemaVersion, approximate: made.approximate.sidePot }; } catch (error) { return error.reason; } };
    assert.deepEqual([said(one), said(SPOT)], [first, second], `${gap}`);
  }
  // Nothing to play for besides: asked for either way it is one description.
  assert.equal(describeThreeway(normalizeThreewaySpot({ ...SPOT, stacks: [6, 6, 12.5] })), describeThreeway(normalizeThreewaySpot({ ...one, stacks: [6, 6, 12.5] })));
});

test('a spot of version 1 has the tree it had, and solves to what it did', () => {
  // Taken from the code before side pots (62946efe): the hash of the templates, and the values and gains after a few iterations.
  const before = [
    ['river', 'large', [23.7, 23.7, 23.7], false, 'e03c2dc1623e5e40', [5.324058295, -2.415360782, -2.908697513], [0.523370913, 0.921636723, 1.092504483]],
    ['river', 'medium', [8.1, 7.4, 8.1], false, 'a9316ebbd080fd05', [4.712625745, -2.247108761, -2.465516984], [0.821338346, 0.329908457, 0.343790354]],
    ['river', 'medium', [7.4, 8.1, 8.1], true, 'a9316ebbd080fd05', [2.726192307, -1.536703608, -1.654985872], [0.178184822, 0.089371894, 0.192166874]],
    ['turn', 'small', [6.1, 6.1, 9], false, '3f5d3b2bf5a1624a', [4.743787807, -2.129242091, -2.614545716], [0.503341964, 0.342533416, 0.262265791]],
    ['flop', 'small', [2.6, 2.6, 2.6], false, '0121b1a99658d821', [2.872633005, -0.378285633, -2.494347372], [0.56023142, 0, 0.533895717]],
  ];
  const ranges = [{ AA: 1, QJs: 0.3, '76s': 0.55 }, { JTs: 0.2, KQs: 1, '65s': 0.4 }, { 88: 1, A9s: 0.6, QTs: 0.7 }];
  for (const [street, tree, stacks, prizes, hash, values, gains] of before) {
    const what = `${street} ${tree} ${stacks}`;
    const utility = { kind: 'icm', stacks: [...stacks, 14], starts: [...stacks.map((x, p) => Math.round((x + [2.5, 2.7, 2.73][p]) * 1e4) / 1e4), 14], payouts: [5000, 3000, 2000], seats: [0, 1, 2] };
    const asked = { schemaVersion: 1, kind: 'threeway', street, board: ['Ks', '9d', '4c', '7h', '2s'].slice(0, { flop: 3, turn: 4, river: 5 }[street]), pot: 7.93, stacks, ranges, tree, line: null, observed: null, ...(prizes ? { utility } : {}) };
    const spot = prepareThreewaySpot(asked);
    // Where the two smallest stacks are the same, version 2 asks for the same spot.
    if (new Set([...stacks].sort((a, b) => a - b).slice(0, 2)).size === 1) assert.equal(prepareThreewaySpot({ ...asked, schemaVersion: 2, sidePot: 'exact' }).description, spot.description, what);
    const { templates, root } = spot.templateSet;
    const listed = templates.map((T) => [...[T.kind, T.player, T.childStart, T.childCount, T.kids, T.aliveAt, T.commitAt, T.exitIndex, T.exitTemplate].map((list) => Array.from(list)), T.meta]);
    assert.equal(createHash('sha256').update(JSON.stringify([root, listed])).digest('hex').slice(0, 16), hash, what);
    const { solver } = createLocalThreeway({ spot });
    for (let it = 0; it < (street === 'flop' ? 1 : 6); it += 1) solver.iterate();
    const now = solver.gains();
    assert.ok(farthest(now.values, values) <= 1e-8 && farthest(now.gains, gains) <= 1e-8, `${what}: ${now.values}; ${now.gains}`);
  }
});

test('a spot with a side pot is judged by the sizes of such spots alone: without one it is refused, and told no more than the least time', () => {
  const options = { threads: 5, limit: 16 * 1024 ** 3 };
  const small = { ...SPOT, tree: 'small', stacks: [3, 2.5, 3] };
  const [exact, capped] = [small, (({ sidePot, ...rest }) => ({ ...rest, schemaVersion: 1 }))(small)].map((spot) => prepareThreewaySpot(spot));
  const { sidePots, ...others } = THREEWAY_CLASSES;
  // Its own size says whether it is solved and how long that takes, and nothing of it is said of the spot without the side pot.
  const answer = admitThreeway(exact, options);
  const own = sidePots[exact.street].small.find(({ maxEnds, maxWork }) => answer.ends <= maxEnds && answer.ends * answer.hands <= maxWork);
  assert.deepEqual([answer.fits, answer.reason, answer.solveBound], [true, null, 'about']);
  assert.ok(Math.abs(threewayEstimate(exact, { threads: 1 }).perIterationMs / (answer.ends * answer.hands * own.nanos / 1e6) - 1) < 1e-12);
  assert.deepEqual(admitThreeway(capped, options, others), admitThreeway(capped, options));
  assert.equal(admitThreeway(capped, options).fits, true);
  // Without such sizes it is refused, however small its tree, and is not told the time of the spot without one.
  for (const classes of [others, { ...others, sidePots: {} }]) {
    const refused = admitThreeway(exact, options, classes);
    assert.deepEqual([refused.fits, refused.reason, refused.solveBound, refused.mostHands], [false, 'threeway-tree', 'at-least', 0]);
    assert.ok(refused.solveMs > 0 && Number.isFinite(refused.solveMs) && threewayEstimate(exact, { threads: 1 }, classes).solveBound === 'at-least');
    for (const street of ['flop', 'turn', 'river']) for (const tree of Object.keys(THREEWAY_TREES)) {
      assert.deepEqual([threewayMostEnds({ street, tree, sidePots: true }, classes), threewayHands({ street, tree, sidePots: true, ends: 1 }, classes)], [0, 0], `${street} ${tree}`);
    }
  }
});

test('what a call costs a player with less than the bet is what it has', () => {
  const spot = prepareThreewaySpot(SPOT);
  let short = 0;
  for (const T of spot.templateSet.templates) for (let node = 0; node < T.size; node += 1) {
    if (T.kind[node] !== NODE.DECISION) continue;
    const { actions, toCall, commit } = T.meta[T.decisionIndex[node]];
    const p = T.player[node];
    const call = actions.find(({ kind }) => kind === 'call');
    assert.ok(Math.abs(toCall - (call ? call.to - commit[p] : 0)) <= 1e-9);
    if (call && call.to < Math.max(...commit)) { short += 1; assert.deepEqual([p, call.to, actions.map(({ kind }) => kind)], [1, 6, ['fold', 'call']]); }
  }
  assert.ok(short > 5, `${short}`);
});
