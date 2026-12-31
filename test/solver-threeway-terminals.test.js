// The arithmetic of the ends of a three-handed subgame (threeway-terminals.js, threeway-utility.js) against sums over every
// three hands that can be dealt, and against tournament prizes worked out by hand (issue 521).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HAND_CLASSES, cardInt, cardStr, scoreCards } from '../shared/poker-eval.js';
import { atLeast, createTerminals, terminalBytes, tripleMass } from '../training/solver/threeway-terminals.js';
import { threewayModel } from '../training/solver/threeway-utility.js';
import { even, handsOf, ints, random, rangeOn } from './helpers/solver-threeway-fixtures.mjs';
import { takenBack } from './helpers/solver-threeway-reference.mjs';

const without = (board) => Array.from({ length: 52 }, (_, card) => card).filter((card) => !board.includes(card));

/** `count` different hands out of `cards`, with weights in (0, 1]. */
function randomHands(rnd, cards, count) {
  const pairs = new Map();
  while (pairs.size < count) {
    const a = cards[Math.floor(rnd() * cards.length)];
    const b = cards[Math.floor(rnd() * cards.length)];
    if (a !== b) pairs.set(Math.min(a, b) * 52 + Math.max(a, b), [Math.min(a, b), Math.max(a, b)]);
  }
  const list = [...pairs.values()];
  return { c1: Uint8Array.from(list, (pair) => pair[0]), c2: Uint8Array.from(list, (pair) => pair[1]), weight: Float64Array.from(list, () => 0.05 + 0.95 * rnd()) };
}
const cardsOf = (hands, i) => [hands.c1[i], hands.c2[i]];

/** For every hand of pl, the mass of each set of winners, by looking at every pair of the others' hands. */
function counted({ hands, board, pl, alive, reach }) {
  const strength = hands.map((h) => Array.from(h.c1, (_, i) => { const cards = [...cardsOf(h, i), ...board]; return new Set(cards).size === 7 ? scoreCards(cards) : -1; }));
  const [q, r] = [(pl + 1) % 3, (pl + 2) % 3];
  return Array.from(hands[pl].c1, (_, i) => {
    const mass = new Float64Array(8);
    for (let j = 0; j < hands[q].c1.length; j += 1) {
      for (let k = 0; k < hands[r].c1.length; k += 1) {
        if (new Set([...cardsOf(hands[pl], i), ...cardsOf(hands[q], j), ...cardsOf(hands[r], k)]).size !== 6) continue;
        const own = [];
        own[pl] = strength[pl][i];
        own[q] = strength[q][j];
        own[r] = strength[r][k];
        const best = Math.max(...[0, 1, 2].filter((p) => (alive >> p) & 1).map((p) => own[p]));
        const W = [0, 1, 2].reduce((set, p) => set | ((alive >> p) & 1 && own[p] === best ? 1 << p : 0), 0);
        mass[W] += reach[q][j] * reach[r][k];
      }
    }
    return mass;
  });
}
const sum = (list) => list.reduce((a, b) => a + b, 0);

// Boards where hands tie in different ways: nobody plays the board, everybody can, the two cards hardly count; few cards, so
// that most hands share one.
const CASES = [
  ['a dry board', ['Ks', '9d', '4c', '7h', '2s'], null, 60],
  ['a board most hands play', ['As', 'Kd', 'Qc', 'Jh', 'Ts'], null, 60],
  ['two pair on the board', ['Ks', 'Kd', '9c', '9h', '2s'], null, 60],
  // Two tie with a straight, and the third has a pair of the cards it takes: weaker, with a card of each.
  ['straights', ['7s', '8d', '9h', 'Kc', '2d'], ['5s', '5h', '6s', '6h', '6d', 'Ts', 'Th', 'Js', 'Jh'], 30],
  ['hands of a few cards', ['Ks', '9d', '4c', '7h', '2s'], ['As', 'Ah', 'Ad', 'Ac', 'Kh', 'Kd', 'Kc', 'Qs', 'Qh'], 30],
];
for (const [name, board, few, count] of CASES) {
  test(`masses and shares of the pot are those of every three hands counted one by one: ${name}`, () => {
    const rnd = random(7);
    const cards = few ? ints(few) : without(ints(board));
    let zeros = 0;
    for (let round = 0; round < 3; round += 1) {
      const hands = [0, 1, 2].map(() => randomHands(rnd, cards, count - 7 * round));
      // However few steps it looks for pairs, and has them counted instead: the same.
      const terminals = createTerminals({ hands, board: ints(board), general: true, ...(round === 0 ? {} : { looks: [0, 40][round - 1] }) });
      const strengths = terminals.tableFor([]);
      // A third of the hands is not there at all.
      const reach = hands.map((h) => Float64Array.from(h.weight, (w) => (rnd() < 1 / 3 ? 0 : w * rnd())));
      for (const pl of [0, 1, 2]) {
        const [q, r] = [(pl + 1) % 3, (pl + 2) % 3];
        const [rq, rr] = [reach[q], reach[r]];
        const scale = sum(rq) * sum(rr);
        const n = hands[pl].c1.length;
        const near = (vector, expected, what) => { for (let i = 0; i < n; i += 1) assert.ok(Math.abs(vector[i] - expected(i)) <= 1e-11 * scale, `${what} hand ${i}: ${vector[i]} for ${expected(i)}`); };
        // What no deal adds to is 0 and not next to it.
        const none = (vector, expected, what) => { for (let i = 0; i < n; i += 1) if (expected(i) === 0) { assert.equal(vector[i], 0, `${what} hand ${i}`); zeros += 1; } };
        const mass = new Float64Array(n);
        const out = new Float64Array(n);
        const everyone = counted({ hands, board: ints(board), pl, alive: 7, reach });
        terminals.pairMass(pl, rq, rr, mass);
        near(mass, (i) => sum(everyone[i]), 'mass');
        none(mass, (i) => sum(everyone[i]), 'mass');
        // What a hand has of a pot over an equal part of it.
        const share = (rows, parts) => (i) => sum([...rows[i]].map((m, W) => m * (((W >> pl) & 1 ? 1 / sum([0, 1, 2].map((p) => (W >> p) & 1)) : 0) - 1 / parts)));
        // A showdown is given the mass of the reaches, or leaves it.
        const left = new Float64Array(n);
        terminals.share3(pl, rq, rr, strengths, left, false, out);
        near(left, (i) => sum(everyone[i]), 'mass a showdown of three leaves');
        none(left, (i) => sum(everyone[i]), 'mass a showdown of three leaves');
        near(out, share(everyone, 3), 'share of three, with the mass');
        terminals.share3(pl, rq, rr, strengths, mass, true, out);
        near(out, share(everyone, 3), 'share of three');
        for (const other of [q, r]) {
          const rows = counted({ hands, board: ints(board), pl, alive: (1 << pl) | (1 << other), reach });
          terminals.share2(pl, other, rq, rr, strengths, left.fill(NaN), false, out);
          near(left, (i) => sum(everyone[i]), `mass a showdown against ${other} leaves`);
          near(out, share(rows, 2), `share against ${other}, with the mass`);
          terminals.share2(pl, other, rq, rr, strengths, mass, true, out);
          near(out, share(rows, 2), `share against ${other}`);
        }
        // Every set of players still in, pl among them or not; a utility of 1 for one set of winners gives its mass.
        for (const alive of [3, 5, 6, 7]) {
          const rows = counted({ hands, board: ints(board), pl, alive, reach });
          for (let W = 1; W < 8; W += 1) {
            if ((W & ~alive) !== 0) continue;
            const u = new Float64Array(8);
            u[W] = 1;
            terminals.outcomes(pl, alive, u, rq, rr, mass, strengths, out);
            near(out, (i) => rows[i][W], `winners ${W} of ${alive}`);
            none(out, (i) => rows[i][W], `winners ${W} of ${alive}`);
            // The same of all other winners: what one set of them is worth nothing for leaves nothing, with the mass and without.
            const rest = Float64Array.from(u, (one, k) => (one === 1 ? 0 : 3 + k));
            const others = (i) => sum([...rows[i]].map((m, k) => m * rest[k]));
            terminals.outcomes(pl, alive, rest, rq, rr, mass, strengths, out);
            near(out, others, `all but the winners ${W} of ${alive}`);
            none(out, others, `all but the winners ${W} of ${alive}`);
            if (((alive >> pl) & 1) === 0 || alive === 1 << pl) continue;
            for (const [worth, expected] of [[u, (i) => rows[i][W]], [rest, others]]) {
              terminals.outcomes(pl, alive, worth, rq, rr, left.fill(NaN), strengths, out, false);
              near(out, expected, `winners ${W} of ${alive} or the others, with the mass`);
              none(out, expected, `winners ${W} of ${alive} or the others, with the mass`);
              near(left, (i) => sum(everyone[i]), `mass that ${alive} leave`);
              none(left, (i) => sum(everyone[i]), `mass that ${alive} leave`);
            }
          }
          const u = Float64Array.from({ length: 8 }, () => 20 * rnd() - 10);
          terminals.outcomes(pl, alive, u, rq, rr, mass, strengths, out);
          near(out, (i) => sum([...rows[i]].map((m, W) => m * u[W])), `a utility over ${alive}`);
        }
      }
    }
    assert.ok(zeros > 200, `${zeros}`);
  });
}

/** The pairs of the others' hands that a hand can be dealt with, each with its reach and how its two hands stand to it (-1, 0, 1). */
function* pairsWith({ hands, board, reach }, pl, i) {
  const [q, r] = [(pl + 1) % 3, (pl + 2) % 3];
  const [Q, R, H] = [hands[q], hands[r], hands[pl]];
  const score = (h, k) => scoreCards([h.c1[k], h.c2[k], ...board]);
  const own = score(H, i);
  const apart = (a, b, h, k) => h.c1[k] !== a && h.c1[k] !== b && h.c2[k] !== a && h.c2[k] !== b;
  const [c, d] = cardsOf(H, i);
  const rest = Array.from(R.c1, (_, k) => k).filter((k) => reach[r][k] !== 0 && apart(c, d, R, k)).map((k) => [k, Math.sign(score(R, k) - own)]);
  for (let j = 0; j < Q.c1.length; j += 1) {
    if (reach[q][j] === 0 || !apart(c, d, Q, j)) continue;
    const s = Math.sign(score(Q, j) - own);
    for (const [k, t] of rest) if (apart(Q.c1[j], Q.c2[j], R, k)) yield [reach[q][j] * reach[r][k], s, t];
  }
}
/** Hundreds of thousands of small numbers and a large one, added with what each step rounds away kept apart. */
function longSum(list) {
  let [total, lost] = [0, 0];
  for (const x of list) { const next = total + x; lost += Math.abs(total) >= Math.abs(x) ? (total - next) + x : (x - next) + total; total = next; }
  return total + lost;
}
const royal = ['As', 'Ks', 'Qs', 'Js', 'Ts'];
const LOOKED = [0, 16384, 65536];

test('where all three always tie a pot is worth its equal part, to the bit', () => {
  const board = ints(royal);
  const lists = [
    [{ 22: 1 }, { A9s: 1 }, { '92o': 1 }], [{ 22: 1 }, { A9s: 0.7 }, { '92o': 0.3 }], [{ A2s: 1 }, { AA: 1 }, { 22: 1, K2s: 1, Q2s: 1 }], [{ 22: 0.37, A2o: 0.11 }, { T9s: 1, '93s': 1e-7 }, { K9o: 0.63 }],
  ];
  for (const ranges of lists) {
    const hands = ranges.map((range) => rangeOn(range, royal));
    for (const looks of LOOKED) {
      const terminals = createTerminals({ hands, board, general: true, looks });
      for (const pl of [0, 1, 2]) {
        const [q, r] = [(pl + 1) % 3, (pl + 2) % 3];
        const [mass, out] = [new Float64Array(hands[pl].c1.length), new Float64Array(hands[pl].c1.length).fill(NaN)];
        for (const ready of [false, true]) {
          terminals.share3(pl, hands[q].weight, hands[r].weight, terminals.tableFor([]), mass, ready, out);
          assert.ok(mass.some((m) => m > 0));
          assert.deepEqual([...out], [...out].map(() => 0), `${JSON.stringify(ranges)} ${pl}`);
        }
        // Any order but that one is worth something, and none of it comes in.
        terminals.outcomes(pl, 7, Float64Array.of(0, 5, 5, 5, 5, 5, 5, 0), hands[q].weight, hands[r].weight, mass, terminals.tableFor([]), out);
        assert.deepEqual([...out], [...out].map(() => 0), `prizes, ${JSON.stringify(ranges)} ${pl}`);
      }
    }
  }
});

test('of the widest ranges, light and heavy, a hand that blocks every tie has none', () => {
  // On a royal board all of the hands tie; with a straight on the board that two cards of the hand itself keep others from, none do.
  const wide = (light) => Object.fromEntries(HAND_CLASSES.filter((cls) => !cls.includes('2')).map((cls) => [cls, cls === 'AA' ? 1 : light]));
  for (const [text, own] of [[royal, ['2c2d', '2h9c', '9c9d']], [['As', 'Ks', 'Qs', 'Jd', 'Th'], ['2c2d', '9c2d', 'AcAd']]]) {
    const board = ints(text);
    const range = rangeOn(wide(0.0001), text);
    const hands = [handsOf(own), range, rangeOn({ ...wide(0.0001), 22: 0.3 }, text)];
    const reach = hands.map((h) => h.weight);
    const scale = sum(reach[1]) * sum(reach[2]);
    for (const looks of LOOKED) {
      const terminals = createTerminals({ hands, board, general: true, looks });
      const [mass, out] = [new Float64Array(3), new Float64Array(3)];
      terminals.pairMass(0, reach[1], reach[2], mass);
      own.forEach((_, i) => {
        const pairs = [...pairsWith({ hands, board, reach }, 0, i)];
        const holds = (W, s, t) => ((s <= 0 && t <= 0) ? 1 | (s === 0 ? 2 : 0) | (t === 0 ? 4 : 0) : null) === W;
        for (const W of [1, 3, 5, 7]) {
          const u = new Float64Array(8);
          u[W] = 1;
          terminals.outcomes(0, 7, u, reach[1], reach[2], mass, terminals.tableFor([]), out);
          const expected = longSum(pairs.filter(([, s, t]) => holds(W, s, t)).map(([w]) => w));
          assert.ok(Math.abs(out[i] - expected) <= 1e-12 * scale, `${own[i]} ${W}: ${out[i]} for ${expected}`);
          if (expected === 0) assert.equal(out[i], 0, `${own[i]} ${W}`);
        }
      });
    }
  }
});

test('with whole reaches every sum is whole: the orders add up to the mass, however many hands go in', () => {
  // The long sums change levels every 128 hands.
  const board = ints(['Ks', '9d', '4c', '7h', '2s']);
  const all = rangeOn(Object.fromEntries(HAND_CLASSES.map((cls) => [cls, 1])), ['Ks', '9d', '4c', '7h', '2s']);
  const some = (count) => ({ c1: all.c1.slice(0, count), c2: all.c2.slice(0, count), weight: new Float64Array(count).fill(1) });
  for (const [a, b] of [[127, 1], [128, 1], [129, 127], [64, 64], [64, 65], [1081, 1081]]) {
    const hands = [all, some(a), some(b)];
    const terminals = createTerminals({ hands, board, general: true });
    const n = all.c1.length;
    const [mass, left, out, total] = Array.from({ length: 4 }, () => new Float64Array(n));
    terminals.pairMass(0, hands[1].weight, hands[2].weight, mass);
    for (let W = 1; W < 8; W += 1) {
      const u = new Float64Array(8);
      u[W] = 1;
      terminals.outcomes(0, 7, u, hands[1].weight, hands[2].weight, left, terminals.tableFor([]), out, false);
      assert.deepEqual(left, mass);
      out.forEach((m, i) => { assert.ok(Number.isInteger(m) && m >= 0); total[i] += m; });
    }
    assert.deepEqual(total, mass, `${a} and ${b} hands`);
    terminals.share3(0, hands[1].weight, hands[2].weight, terminals.tableFor([]), left.fill(NaN), false, out);
    assert.deepEqual(left, mass);
    terminals.share2(0, 2, hands[1].weight, hands[2].weight, terminals.tableFor([]), left.fill(NaN), false, out);
    assert.deepEqual(left, mass);
  }
});

test('a deal that hardly ever comes is not nothing: what is lost with it is lost, whoever made the mass first', () => {
  const x = (weight) => Object.fromEntries(HAND_CLASSES.filter((cls) => cls.includes('2')).map((cls) => [cls, weight]));
  const spots = [
    // Two deuces are left and it holds both: the others can only have the threes and the fours, 3e-8 of 8,000, and it loses.
    [['2s', '2h', '3s', '3h', '4s'], '2c2d', [{ ...x(1), TT: 1 }, { ...x(0.99), 33: 0.0001 }, { ...x(0.99), 44: 0.0001 }], { deals: 3, share: -1 / 3 }],
    // Of the aces it leaves one, which nobody else can share: nothing can be dealt with it but kings and queens it beats.
    [['As', 'Ah', 'Ks', 'Kh', 'Qs'], 'AcAd', [{ AA: 1 }, { ...Object.fromEntries(HAND_CLASSES.filter((cls) => cls[0] === 'A').map((cls) => [cls, 1])), KJs: 0.0001 },
      { ...Object.fromEntries(HAND_CLASSES.filter((cls) => cls[0] === 'A').map((cls) => [cls, 1])), KTs: 0.0001 }], { deals: 2, share: 2 / 3 }],
  ];
  for (const [text, own, ranges, { deals, share }] of spots) {
    const board = ints(text);
    const hands = ranges.map((range) => rangeOn(range, text));
    const i = Array.from(hands[0].c1, (_, k) => k).find((k) => ints([own.slice(0, 2), own.slice(2)]).every((card) => cardsOf(hands[0], k).includes(card)));
    const reach = hands.map((h) => h.weight);
    const pairs = [...pairsWith({ hands, board, reach }, 0, i)];
    assert.equal(pairs.length, deals, own);
    const expected = sum(pairs.map(([w]) => w));
    assert.ok(expected < 4e-12 * sum(reach[1]) * sum(reach[2]) * 4, `${own}: ${expected} is within the rounding`);
    for (const looks of LOOKED) {
      const terminals = createTerminals({ hands, board, general: true, looks });
      const table = terminals.tableFor([]);
      const n = hands[0].c1.length;
      const [mass, out] = [new Float64Array(n), new Float64Array(n)];
      const u = Float64Array.of(0, 2 / 3, -1 / 3, 1 / 6, -1 / 3, 1 / 6, -1 / 3, 0);
      const makers = {
        pairMass: () => terminals.pairMass(0, reach[1], reach[2], mass),
        share2: () => terminals.share2(0, 1, reach[1], reach[2], table, mass.fill(NaN), false, out),
        share3: () => terminals.share3(0, reach[1], reach[2], table, mass.fill(NaN), false, out),
        orders: () => terminals.outcomes(0, 7, u, reach[1], reach[2], mass.fill(NaN), table, out, false),
      };
      for (const [maker, make] of Object.entries(makers)) {
        make();
        const close = (value, of, what) => assert.ok(Math.abs(value / of - 1) <= 1e-2, `${own}, ${looks} steps, ${what} after ${maker}: ${value} for ${of}`);
        close(mass[i], expected, 'mass');
        if (maker === 'share3' || maker === 'orders') close(out[i], share * expected, 'in one');
        terminals.share3(0, reach[1], reach[2], table, mass, true, out);
        close(out[i], share * expected, 'share of three');
        terminals.outcomes(0, 7, u, reach[1], reach[2], mass, table, out);
        close(out[i], share * expected, 'by the orders');
        terminals.share2(0, 1, reach[1], reach[2], table, mass, true, out);
        close(out[i], (Math.sign(share) / 2) * expected, 'share of two');
      }
    }
  }
});

test('a strength that both others have, and only with one and the same card, is a strength of nobody', () => {
  // Three aces on the board: whoever has the fourth has quads, and they cannot both. Nor is there anything left for who holds it.
  const text = ['As', 'Ah', 'Ad', 'Kc', 'Qs'];
  const ace = (more) => ({ ...Object.fromEntries(HAND_CLASSES.filter((cls) => cls[0] === 'A').map((cls) => [cls, 1])), ...more });
  const hands = [handsOf(['Ac2c', '2h2d', 'KsKh', '3c4d', '5h7c']), rangeOn(ace({ 22: 1 }), text), rangeOn(ace({ 33: 1 }), text)];
  const reach = hands.map((h, p) => Float64Array.from(h.weight, (w, i) => w * (p === 0 ? 1 : 0.3 + 0.01 * (i % 37))));
  const scale = sum(reach[1]) * sum(reach[2]);
  for (const looks of LOOKED) {
    const terminals = createTerminals({ hands, board: ints(text), general: true, looks });
    const [mass, out] = [new Float64Array(5), new Float64Array(5)];
    for (let i = 0; i < 5; i += 1) {
      const pairs = [...pairsWith({ hands, board: ints(text), reach }, 0, i)];
      const u = Float64Array.of(0, 0, 0, 0, 0, 0, 1, 0);
      terminals.outcomes(0, 7, u, reach[1], reach[2], mass, terminals.tableFor([]), out, false);
      assert.equal(out[i], 0, `both with the ace, hand ${i}`);
      terminals.share3(0, reach[1], reach[2], terminals.tableFor([]), mass, true, out);
      const expected = sum(pairs.map(([w, s, t]) => w * (s > 0 || t > 0 ? -1 / 3 : 1 / (1 + (s === 0) + (t === 0)) - 1 / 3)));
      assert.ok(Math.abs(out[i] - expected) <= 1e-12 * scale, `hand ${i}: ${out[i]} for ${expected}`);
    }
  }
});

test('a mass that hangs on one light hand of each is found, whichever of them is the stronger', () => {
  // The hero holds 9s8s. All the weight is on hands that share a card with it; of what is left each of the others has one hand, so that
  // one pair can be dealt, a ten-trillionth of them all by weight: once for each way they stand to the hero.
  const text = ['Ks', '9d', '4c', '7h', '2d'];
  const board = ints(text);
  const heavy = (card) => without(ints([...text, card, '9s', '8s', '9h', '9c', '8h', '8c', 'Ah', 'Ac', 'Kd', 'Kh', '6h', '6c'])).map((other) => [...ints([card]), other].sort((a, b) => a - b));
  const [strong, equal, weak] = [['AhKd', 'AcKh'], ['9h8h', '9c8c'], ['6h5h', '6c5c']];
  const listOf = (pairs, light) => ({ c1: Uint8Array.from(pairs, ([a]) => a), c2: Uint8Array.from(pairs, ([, b]) => b), weight: Float64Array.from(pairs, (_, k) => (k === light ? 1e-5 : 1)) });
  for (const [s, of] of [[1, strong], [0, equal], [-1, weak]]) for (const [t, and] of [[1, strong], [0, equal], [-1, weak]]) {
    const cards = (hand) => ints([hand.slice(0, 2), hand.slice(2)]).sort((a, b) => a - b);
    const hands = [handsOf(['9s8s']), listOf([...heavy('9s'), cards(of[0])], heavy('9s').length), listOf([...heavy('8s'), cards(and[1])], heavy('8s').length)];
    const reach = hands.map((h) => h.weight);
    const pairs = [...pairsWith({ hands, board, reach }, 0, 0)];
    assert.deepEqual(pairs.map(([, a, b]) => [a, b]), [[s, t]]);
    const deal = pairs[0][0];
    assert.ok(deal < 4e-12 * sum(reach[1]) * sum(reach[2]), 'less than is told apart from nothing');
    const share = s > 0 || t > 0 ? -1 / 3 : 1 / (1 + (s === 0) + (t === 0)) - 1 / 3;
    for (const looks of LOOKED) {
      const terminals = createTerminals({ hands, board, general: true, looks });
      const [mass, out] = [new Float64Array(1), new Float64Array(1)];
      const close = (of1, what) => (of1 === 0 ? assert.equal(out[0], 0, what) : assert.ok(Math.abs(out[0] / (of1 * deal) - 1) <= 1e-2, `${what}, ${s} ${t}, ${looks} steps: ${out[0]} for ${of1 * deal}`));
      terminals.share3(0, reach[1], reach[2], terminals.tableFor([]), mass, false, out);
      close(share, 'share of three');
      terminals.share2(0, 1, reach[1], reach[2], terminals.tableFor([]), mass, true, out);
      close(-s / 2, 'share against the next');
      terminals.share2(0, 2, reach[1], reach[2], terminals.tableFor([]), mass, true, out);
      close(-t / 2, 'share against the last');
      // Each set of winners has another value, so that no order passes for another; the two others level is an order of its own.
      const value = [0, 2, 3, 5, 7, 11, 13, 17];
      terminals.outcomes(0, 7, Float64Array.from(value), reach[1], reach[2], mass, terminals.tableFor([]), out);
      const [a, b] = [0, 1].map((k) => scoreCards([...cards([of[0], and[1]][k]), ...board]));
      const winners = s <= 0 && t <= 0 ? 1 | (s === 0 ? 2 : 0) | (t === 0 ? 4 : 0) : (a >= b ? 2 : 0) | (b >= a ? 4 : 0);
      close(value[winners], 'by the orders');
    }
  }
});

test('a mass of no pair is nothing also when it has to be counted, whoever makes it', () => {
  // The two aces are the last: the second player has nothing but aces, and so none that can be dealt with them, whatever the third has.
  const text = ['Ac', 'Ad', '9h', '3s', '8c'];
  const board = ints(text);
  const aces = (more) => ({ ...Object.fromEntries(HAND_CLASSES.filter((cls) => cls[0] === 'A').map((cls, k) => [cls, 0.31 + 0.017 * k])), ...more });
  const hands = [handsOf(['AsAh', '7d6d']), rangeOn(aces({}), text), rangeOn(aces({ QQ: 0.77, JJ: 0.41 }), text)];
  const reach = hands.map((h) => h.weight);
  assert.equal([...pairsWith({ hands, board, reach }, 0, 0)].length, 0);
  for (const looks of LOOKED) {
    const terminals = createTerminals({ hands, board, general: true, looks });
    const table = terminals.tableFor([]);
    const [mass, out] = [new Float64Array(2), new Float64Array(2)];
    const u = Float64Array.of(0, 5, 3, 2, 7, 1, 4, 6);
    for (const [maker, make] of [['pairMass', () => terminals.pairMass(0, reach[1], reach[2], mass)], ['share2', () => terminals.share2(0, 1, reach[1], reach[2], table, mass, false, out)],
      ['share3', () => terminals.share3(0, reach[1], reach[2], table, mass, false, out)], ['orders', () => terminals.outcomes(0, 7, u, reach[1], reach[2], mass, table, out, false)]]) {
      mass.fill(NaN);
      make();
      assert.equal(mass[0], 0, `${maker}, ${looks} steps`);
      assert.ok(mass[1] > 100);
      if (maker !== 'pairMass') assert.equal(out[0], 0, `${maker}, ${looks} steps`);
    }
  }
});

test('a mass of no pair is nothing also where the product of two reaches is hardly a number any more', () => {
  // Both the others hold the queens but for one hand, which leaves the jacks nobody and the eights one pair. What rounding leaves here
  // is no share of the product, but some 5e-324s.
  const board = ints(['Ks', '9d', '4c', '7h', '2s']);
  const hands = [handsOf(['JsJh', '8s8d']), handsOf(['QsQh', 'JsTc']), handsOf(['QsQh'])];
  const u = Float64Array.of(0, 5, 3, 2, 7, 1, 4, 6);
  let left = 0;
  for (const looks of LOOKED) for (let k = 0; k < 400; k += 1) {
    // Products from 1e-300 down to 1e-323.
    const [a, b] = [(1 + (k % 13) / 7) * 10 ** -(150 + (k % 7)), (1 + (k % 11) / 3) * 10 ** -(150 + (k % 17))];
    const [rq, rr] = [Float64Array.of(a, a * (0.3 + (k % 5) / 9)), Float64Array.of(b)];
    const terminals = createTerminals({ hands, board, general: true, looks });
    const table = terminals.tableFor([]);
    const makers = { pairMass: (mass) => terminals.pairMass(0, rq, rr, mass), exactMass: (mass) => terminals.exactMass(0, rq, rr, mass), share2: (mass, out) => terminals.share2(0, 1, rq, rr, table, mass, false, out),
      share3: (mass, out) => terminals.share3(0, rq, rr, table, mass, false, out), orders: (mass, out) => terminals.outcomes(0, 7, u, rq, rr, mass, table, out, false) };
    for (const [maker, make] of Object.entries(makers)) {
      const [mass, out] = [new Float64Array(2), new Float64Array(2)];
      make(mass, out);
      assert.deepEqual([mass[0], out[0]], [0, 0], `${maker}, ${looks} steps, ${a} x ${b}`);
      // (The eights: both pairs of hands can be dealt but the queens with the queens.)
      const deal = rq[1] * rr[0];
      if (deal > 1e-310) { left += 1; assert.ok(Math.abs(mass[1] / deal - 1) < 1e-9, `${maker}: ${mass[1]} for ${deal}`); }
    }
  }
  assert.ok(left > 1000, `${left}`);
  // Two pairs of which neither product is a number, and both together are the smallest there is.
  const few = [handsOf(['AsAh']), handsOf(['QsQh', 'JsJd']), handsOf(['8s8h'])];
  for (const looks of LOOKED) for (const maker of ['pairMass', 'exactMass']) {
    const mass = new Float64Array(1);
    createTerminals({ hands: few, board, general: true, looks })[maker](0, Float64Array.of(2e-162, 2e-162), Float64Array.of(1e-162), mass);
    assert.equal(mass[0], Number.MIN_VALUE, `${maker}, ${looks} steps`);
  }
  for (const looks of LOOKED) {
    const [mass, out] = [new Float64Array(1), new Float64Array(1)];
    const terminals = createTerminals({ hands: few, board, general: true, looks });
    terminals.outcomes(0, 7, u, Float64Array.of(2e-162, 2e-162), Float64Array.of(1e-162), mass, terminals.tableFor([]), out, false);
    assert.equal(mass[0], Number.MIN_VALUE, `outcomes, ${looks} steps`);
  }
});

test('what lies behind the hands of a vector of reaches is not looked at', () => {
  const rnd = random(31);
  const board = ints(['Ks', '9d', '4c', '7h', '2s']);
  const hands = [40, 25, 30].map((count) => randomHands(rnd, without(board), count));
  const longer = hands.map((h) => { const list = new Float64Array(60).fill(1e9); list.set(h.weight); return list; });
  const terminals = createTerminals({ hands, board, general: true });
  const results = [hands.map((h) => h.weight), longer].map(([, rq, rr]) => {
    const [mass, share, out] = Array.from({ length: 3 }, () => new Float64Array(40));
    terminals.share3(0, rq, rr, terminals.tableFor([]), mass, false, share);
    terminals.outcomes(0, 7, Float64Array.from({ length: 8 }, (_, W) => W), rq, rr, mass, terminals.tableFor([]), out);
    return [mass, share, out];
  });
  assert.deepEqual(results[1], results[0]);
});

test('a card dealt later takes the hands that hold it out of a showdown', () => {
  const rnd = random(11);
  const [turn, river] = [ints(['Ks', '9d', '4c', '7h']), cardInt('2s')];
  const hands = [0, 1, 2].map(() => randomHands(rnd, [...ints(['2s', '2h', 'As', 'Ad', 'Qs', 'Qd', 'Kh', '9h', '3s', '3d'])], 25));
  const terminals = createTerminals({ hands, board: turn, general: true });
  const reach = hands.map((h) => Float64Array.from(h.weight, (w, i) => (cardsOf(h, i).includes(river) ? 0 : w)));
  const table = terminals.tableFor([river]);
  assert.equal(terminals.tableFor([river]), table, 'made once');
  const share = new Float64Array(25);
  for (const pl of [0, 1, 2]) {
    terminals.share3(pl, reach[(pl + 1) % 3], reach[(pl + 2) % 3], table, new Float64Array(25), false, share);
    const rows = counted({ hands, board: [...turn, river], pl, alive: 7, reach });
    hands[pl].c1.forEach((_, i) => {
      if (cardsOf(hands[pl], i).includes(river)) { assert.equal(share[i], 0); return; }
      const expected = sum([...rows[i]].map((m, W) => m * (((W >> pl) & 1 ? 1 / sum([0, 1, 2].map((p) => (W >> p) & 1)) : 0) - 1 / 3)));
      assert.ok(Math.abs(share[i] - expected) <= 1e-11 * 400, `${pl} ${i}`);
    });
  }
});

test('a mass that is small, or none, is exact', () => {
  // Three players with aces: no two of them leave a pair for the third.
  const aces = handsOf(['AsAh', 'AsAd', 'AsAc', 'AhAd', 'AhAc', 'AdAc']);
  assert.equal(tripleMass([aces, aces, aces]), 0);
  // The third one's kings weigh a millionth: what can be dealt is that, of every pair of aces two ways.
  const mixed = handsOf(['AsAh', 'AsAd', 'AsAc', 'AhAd', 'AhAc', 'AdAc', 'KsKh'], [1, 1, 1, 1, 1, 1, 1e-6]);
  assert.ok(Math.abs(tripleMass([aces, aces, mixed]) - 6e-6) <= 1e-20);
  const terminals = createTerminals({ hands: [aces, aces, mixed], board: [] });
  const mass = new Float64Array(6);
  terminals.exactMass(0, aces.weight, mixed.weight, mass);
  assert.deepEqual([...mass], [1e-6, 1e-6, 1e-6, 1e-6, 1e-6, 1e-6]);
  const kings = new Float64Array(7);
  terminals.exactMass(2, aces.weight, aces.weight, kings);
  assert.deepEqual([...kings], [0, 0, 0, 0, 0, 0, 6]);
});

test('small masses among large ones have their digits', () => {
  // Reaches from 1 down to 1e-12, on hands of few cards: whatever is left of them for a hand is what counting gives.
  const rnd = random(23);
  const cards = ints(['As', 'Ah', 'Ad', 'Kh', 'Kd', 'Qs', 'Qh', 'Js', '2c']);
  let small = 0;
  for (let round = 0; round < 60; round += 1) {
    const hands = [0, 1, 2].map(() => randomHands(rnd, cards, 20));
    const reach = hands.map((h) => Float64Array.from(h.weight, () => (rnd() < 0.2 ? 0 : 10 ** (-12 * rnd() ** 0.3))));
    const terminals = createTerminals({ hands, board: [] });
    const mass = new Float64Array(20);
    for (const pl of [0, 1, 2]) {
      const [q, r] = [(pl + 1) % 3, (pl + 2) % 3];
      terminals.exactMass(pl, reach[q], reach[r], mass);
      const scale = sum(reach[q]) * sum(reach[r]);
      mass.forEach((got, i) => {
        let expected = 0;
        for (let j = 0; j < 20; j += 1) for (let k = 0; k < 20; k += 1) if (new Set([...cardsOf(hands[pl], i), ...cardsOf(hands[q], j), ...cardsOf(hands[r], k)]).size === 6) expected += reach[q][j] * reach[r][k];
        if (expected < 1e-6 * scale) small += 1;
        assert.ok(Math.abs(got - expected) <= 1e-8 * expected, `${got} for ${expected} of ${scale}`);
      });
    }
  }
  assert.ok(small > 200, `${small}`);
});

test('a mass is right to what its additions are counted to allow, wherever it stops being summed again', () => {
  // One of the others holds 72 hands of weight 1 that are all blocked, and 720 of the same small weight each, so that the rounding of
  // the sums goes one way. Aces of the hand itself block them, or aces of the third player: then it is the rest for one hand of q
  // that is left of a subtraction. Of the counted 5.7e-10 of a mass (EXACT_BELOW) some 3e-11 is seen.
  const board = ints(['Ac', 'Ad', 'Ks', 'Kc', '2d']);
  const free = without(board).filter((card) => !cardStr(card).startsWith('A') && !cardStr(card).startsWith('K') && !cardStr(card).startsWith('2'));
  const heavy = ['As', 'Ah'].flatMap((ace) => free.filter((card) => !cardStr(card).startsWith('3')).map((card) => [cardStr(card), ace]));
  const light = free.flatMap((a, x) => free.slice(x + 1).filter((b) => cardStr(b)[0] !== cardStr(a)[0]).map((b) => [cardStr(a), cardStr(b)]));
  assert.deepEqual([heavy.length, light.length], [72, 720]);
  const [aces, many, kings] = [handsOf(['AsAh']), handsOf([...heavy, ...light].map((pair) => pair.join(''))), handsOf(['KhKd'])];
  for (const [who, hands] of [['its own aces', [aces, many, kings]], ['aces of q', [kings, aces, many]]]) {
    const terminals = createTerminals({ hands, board });
    const mass = new Float64Array(1);
    let small = 0;
    let otherwise = 0;
    for (let k = 0; k <= 200; k += 1) {
      const weight = 10 ** (-8 + (k * 7) / 200);
      const [rq, rr] = hands.slice(1).map((of) => (of === many ? Float64Array.from({ length: 792 }, (_, j) => (j < 72 ? 1 : weight)) : Float64Array.of(1)));
      terminals.exactMass(0, rq, rr, mass);
      assert.ok(Math.abs(mass[0] / (720 * weight) - 1) <= 5.7e-10, `${who}, ${weight}: ${mass[0]} for ${720 * weight}`);
      if (720 * weight < 1e-3 * 72) small += 1;
      // More than a thousandth of its product is not summed again, which is what takes time: it is the difference, to the bit.
      if (720 * weight < 1.001e-3 * (72 + 720 * weight)) continue;
      const difference = new Float64Array(1);
      terminals.pairMass(0, rq, rr, difference);
      assert.equal(mass[0], difference[0], `${who}, ${weight}`);
      // Counted where a threshold a hundred times as high would sum again: elsewhere the two numbers tell nothing apart.
      if (720 * weight < 0.1 * (72 + 720 * weight) && difference[0] !== sum(new Array(720).fill(weight))) otherwise += 1;
    }
    assert.ok(small > 100 && small < 190, `${small}`);
    assert.ok(otherwise > 10, `${otherwise}: summed again it would be another number`);
  }
});

test('a share that is exactly the least counts, and one a hundred-millionth of itself below it: rounding goes no further', () => {
  for (const least of [1e-4, 0.001, 0.005, 1]) {
    assert.deepEqual([2, 1, 1 - 1e-15, 1 - 0.9e-8].map((part) => atLeast(least * part, least)), [true, true, true, true], `${least}`);
    assert.deepEqual([1 - 1.1e-8, 0.5, 0, NaN].map((part) => atLeast(least * part, least)), [false, false, false, false], `${least}`);
  }
  assert.equal(atLeast(1 - 1e-8, 1), true, 'the last that counts');
});

test('the arrays of the ends take the memory that is said, to the byte', () => {
  const rnd = random(5);
  const hands = [12, 30, 7].map((count) => randomHands(rnd, without(ints(['Ks', '9d', '4c', '7h', '2s'])), count));
  const kinds = ['Float64Array', 'Int32Array', 'Uint8Array', 'Uint16Array'];
  const real = Object.fromEntries(kinds.map((kind) => [kind, globalThis[kind]]));
  for (const [general, sided] of [[false, false], [false, true], [true, false], [true, true]]) {
    let made = 0;
    let terminals;
    // Every typed array that is made meanwhile is counted.
    for (const kind of kinds) globalThis[kind] = class extends real[kind] { constructor(...given) { super(...given); made += this.byteLength; } };
    try { terminals = createTerminals({ hands, board: ints(['Ks', '9d', '4c', '7h', '2s']), general, sided }); } finally { Object.assign(globalThis, real); }
    assert.ok(made > 0);
    assert.equal(terminalBytes(30, general, sided), made, `${general} ${sided}`);
    // A strength table is its columns and nothing else.
    const columns = terminals.tableFor([]).flatMap(({ order, strength, c1, c2, below, above }) => [order, strength, c1, c2, ...below, ...above].filter(Boolean));
    assert.equal(terminals.tableBytes, sum(columns.map(({ byteLength }) => byteLength)));
  }
});

// ------------------------------------------------------------ values
test('chips: what each has at an end, and nothing made or lost', () => {
  const model = threewayModel({ pot: 9, stacks: even(20) });
  // Players 0 and 2 put in 5 each, player 1 folded with 2 in: 21 in the middle.
  assert.deepEqual([0, 1, 2].map((p) => model.value(p, [5, 2, 5], 1, 1)), [-3 - 5 + 21, -3 - 2, -3 - 5]);
  assert.deepEqual([0, 1, 2].map((p) => model.value(p, [5, 2, 5], 5, 5)), [-3 - 5 + 10.5, -5, -3 - 5 + 10.5]);
  assert.deepEqual([0, 1, 2].map((p) => model.value(p, [5, 5, 5], 7, 7)), [0, 0, 0]);
  assert.deepEqual([0, 1, 2].map((p) => model.potValue(p)), [9, 9, 9]);
  assert.equal(model.bound, 69);
  // An empty seat: the two others start from half the pot, and it has nothing.
  const two = threewayModel({ pot: 9, stacks: even(20), alive: 5 });
  assert.deepEqual([0, 1, 2].map((p) => two.value(p, [5, 0, 5], 4, 4)), [-9.5, 0, 9.5]);
});

// Prizes of 60 and 40 (per cent) for three players of 5 BB who are all in for 2.5 more after putting in 2.5 each. All the
// chips are 15 BB and all the prizes 10000, so a prize of x is worth 15 x / 10000 BB, and the start (each a third) 5 BB.
const UTILITY = { kind: 'icm', stacks: [2.5, 2.5, 2.5], starts: [5, 5, 5], payouts: [6000, 4000], seats: [0, 1, 2] };
const near = (list, expected, what) => list.forEach((value, k) => assert.ok(Math.abs(value - expected[k]) <= 1e-12, `${what}: ${list} for ${expected}`));
const valuesOf = (model, commit, W) => [0, 1, 2].map((p) => model.value(p, commit, 7, W));
/** Every way an end can be with these amounts put in: { alive, W, V, back }, by who is in and how strong each hand is (`back`: takenBack). */
function outcomesOf(pot, commit) {
  const found = [];
  const levels = [-1, 0, 1, 2];
  for (const a of levels) for (const b of levels) for (const c of levels) {
    const strength = [a, b, c];
    const seats = [0, 1, 2].filter((p) => strength[p] >= 0);
    const most = Math.max(...commit);
    // Whoever put in the most is still in, and where three are in the two who put in more than the third put in the same.
    if (seats.length === 0 || !seats.some((p) => commit[p] === most)) continue;
    const least = Math.min(...seats.map((p) => commit[p]));
    const deep = seats.filter((p) => commit[p] > least);
    if (deep.length === 2 && commit[deep[0]] !== commit[deep[1]]) continue;
    const best = (among) => { const top = Math.max(...among.map((p) => strength[p])); return sum(among.filter((p) => strength[p] === top).map((p) => 1 << p)); };
    found.push({ alive: sum(seats.map((p) => 1 << p)), W: best(seats), V: deep.length === 2 ? best(deep) : 0, back: takenBack(pot, commit, strength) });
  }
  return found;
}

test('prizes: two players who go out in one hand share the places below the winner by the stacks they began it with', () => {
  const pot = 7.5;
  const all = [2.5, 2.5, 2.5];
  // The same stacks: second and third share 40 and 0.
  near(valuesOf(threewayModel({ pot, stacks: even(2.5), utility: UTILITY }), all, 1), [9 - 5, 3 - 5, 3 - 5], 'equal stacks');
  // One began the hand with more, and has as much behind now (the others put in less before): it is second.
  const more = { ...UTILITY, starts: [4.5, 6, 4.5] };
  const model = threewayModel({ pot, stacks: even(2.5), utility: more });
  near(valuesOf(model, all, 1), [9 - 5, 6 - 5, 0 - 5], 'the larger stack is second');
  near(valuesOf(model, all, 2), [3 - 5, 9 - 5, 3 - 5], 'and the two others share its loss');
  // All three with the same hand have what they started the subgame with; two of them share 7.5 each with the third out.
  near(valuesOf(model, all, 7), [0, 0, 0], 'three share the pot');
  near(valuesOf(model, all, 3), [7.5 - 5, 7.5 - 5, 0 - 5], 'two share it');
  // Nobody goes out: 5 and 2.5 and 7.5 of 15 chips; first by the chips, second behind each other winner by what is left.
  const ends = [5, 2.5, 7.5].map((chips) => chips / 15);
  const second = ends.map((x, p) => sum(ends.map((y, w) => (w === p ? 0 : (y * x) / (1 - y)))));
  near(valuesOf(threewayModel({ pot: 5, stacks: even(2.5), utility: { ...UTILITY, stacks: [5, 2.5, 2.5] } }), [0, 0, 0], 4),
    ends.map((x, p) => 15 * (0.6 * x + 0.4 * second[p])).map((worth, p) => {
      const start = [5 + 5 / 3, 2.5 + 5 / 3, 2.5 + 5 / 3].map((chips) => chips / 15);
      return worth - 15 * (0.6 * start[p] + 0.4 * sum(start.map((y, w) => (w === p ? 0 : (y * start[p]) / (1 - y)))));
    }), 'nobody out');
});

/** The prize money of seat p when the places are drawn one after the other, each seat's chance being its share of the chips left. */
function prizeOf(chips, payouts, p, left = chips.map((_, seat) => seat)) {
  if (payouts.length === 0) return 0;
  const all = sum(left.map((seat) => chips[seat]));
  return sum(left.map((seat) => (chips[seat] / all) * (seat === p ? payouts[0] : prizeOf(chips, payouts.slice(1), p, left.filter((other) => other !== seat)))));
}

test('prizes: what the pot is worth is worked out for each player', () => {
  const pot = 7.5;
  const behind = [5, 12, 2.5, 8, 30];
  const starts = [7.5, 14.5, 5, 8, 30];
  const payouts = [5000, 3000, 2000];
  for (const seats of [[0, 1, 2], [2, 0, 1], [1, 2, 0]]) {
    const model = threewayModel({ pot, stacks: even(2.5), utility: { kind: 'icm', stacks: behind, starts, payouts, seats } });
    // With all of it, less with the two others sharing it.
    const expected = seats.map((seat) => (sum(starts) / 10000) * (prizeOf(behind.map((chips, k) => chips + (k === seat ? pot : 0)), payouts, seat)
      - prizeOf(behind.map((chips, k) => chips + (seats.includes(k) && k !== seat ? pot / 2 : 0)), payouts, seat)));
    near([0, 1, 2].map((p) => model.potValue(p)), expected, String(seats));
    assert.equal(new Set(expected.map((worth) => worth.toFixed(2))).size, 3, String(expected));
  }
});

test('prizes: a table of three splits the same money whatever happens; the pot is worth something, and more to one than to two', () => {
  const rnd = random(5);
  for (let n = 0; n < 60; n += 1) {
    const seats = 3 + (n % 5);
    const bb = (low, high) => Math.round((low + (high - low) * rnd()) * 100) / 100;
    const behind = Array.from({ length: seats }, () => bb(3, 40));
    const put = behind.map((_, k) => (k < 3 ? 2.5 : k === 3 ? 1 : 0));
    const starts = behind.map((stack, k) => Math.round((stack + put[k]) * 100) / 100);
    const order = [2, 0, 1];
    const stack = Math.min(behind[0], behind[1], behind[2]);
    const model = threewayModel({ pot: sum(put), stacks: even(stack), utility: { kind: 'icm', stacks: behind, starts, payouts: seats > 4 ? [5000, 3000, 2000] : [6500, 3500], seats: order } });
    assert.ok(Math.abs(model.bound - sum(starts)) <= 1e-9);
    for (const amount of [0, stack / 2, stack].map((bet) => Math.round(bet * 1e4) / 1e4)) {
      const commit = [amount, amount, amount];
      for (let W = 1; W < 8; W += 1) {
        const values = valuesOf(model, commit, W);
        values.forEach((value) => assert.ok(Math.abs(value) <= model.bound));
        if (seats === 3) assert.ok(Math.abs(sum(values)) <= 1e-10, `${values}`);
      }
      for (const p of [0, 1, 2]) for (const q of [0, 1, 2]) if (q !== p) assert.ok(model.value(p, commit, 7, 1 << p) > model.value(p, commit, 7, (1 << p) | (1 << q)));
    }
    for (const p of [0, 1, 2]) assert.ok(model.potValue(p) > 0);
  }
});

test('prizes: two ends are no further apart than the largest stack there can be after the hand, a seat out of it counted', () => {
  // What the least share of a mass is chosen by (threeway-solution.js facingShare). In chips it is the pot and the three stacks;
  // with a large stack out of the hand prize money can be further apart than that.
  const spots = [
    { pot: 3, stack: 1, starts: [2, 2, 2, 2000], behind: [1, 1, 1, 2000], payouts: [5000, 5000] },
    { pot: 6, stack: 2, starts: [4, 4, 4, 100], behind: [2, 2, 2, 100], payouts: [6000, 4000] },
    { pot: 9, stack: 17.5, starts: [20, 20, 21, 30, 25, 15], behind: [17.5, 17.5, 17.5, 30, 25, 14.5], payouts: [5000, 3000, 2000] },
    { pot: 8, stack: 5, starts: [7.5, 7.5, 7.5, 0.7], behind: [5, 5, 5, 0.2], payouts: [6500, 3500] },
  ];
  const spread = spots.map(({ pot, stack, starts, behind, payouts }) => {
    assert.ok(Math.abs(sum(starts) - sum(behind) - pot) <= 1e-9, 'every chip of the pot came from a seat');
    const model = threewayModel({ pot, stacks: even(stack), utility: { kind: 'icm', stacks: behind, starts, payouts, seats: [0, 1, 2] } });
    const values = [[], [], []];
    let largest = 0;
    const amounts = [0, stack / 2, stack];
    for (const a of amounts) for (const b of amounts) for (const c of amounts) for (const { alive, W, V, back } of outcomesOf(pot, [a, b, c])) {
      const commit = [a, b, c];
      largest = Math.max(largest, ...behind.map((chips, seat) => (seat > 2 ? chips : chips - commit[seat] + back[seat])));
      for (const p of [0, 1, 2]) values[p].push(model.value(p, commit, alive, W, V));
    }
    const apart = Math.max(...values.map((list) => Math.max(...list) - Math.min(...list)));
    assert.ok(apart <= largest * (1 + 1e-9), `${apart} apart, ${largest} at the most`);
    return apart / (pot + 3 * stack);
  });
  assert.ok(spread[0] > 100 && spread[1] > 3, `${spread}: times the pot and the three stacks`);
});

test('prizes: an amount that is no whole unit is not rounded to one', () => {
  // A unit is 0.00005 big blinds: every amount of four decimals lies on one, a fiftieth of a unit more does not.
  const model = threewayModel({ pot: 9, stacks: even(11), utility: { kind: 'icm', stacks: [11, 11.5, 30, 4], starts: [14, 14.5, 33, 4], payouts: [6500, 3500], seats: [0, 1, 2] } });
  assert.ok(model.value(0, [3.0001, 3.0001, 0], 3, 1) > model.value(0, [3, 3, 0], 3, 1));
  assert.throws(() => model.value(0, [3.000001, 3, 0], 3, 1), { code: 'SOLVER_INTERNAL' });
});

test('prizes for first place alone are the chips', () => {
  const pot = 9;
  const [icm, chips] = [threewayModel({ pot, stacks: even(11), utility: { kind: 'icm', stacks: [11, 11.5, 30, 4], starts: [14, 14.5, 33, 4], payouts: [10000], seats: [0, 1, 2] } }), threewayModel({ pot, stacks: even(11) })];
  for (const commit of [[0, 0, 0], [3, 3, 1], [11, 11, 11], [2, 7, 7], [7, 2, 0]]) for (const { alive, W, V, back } of outcomesOf(pot, commit)) for (const p of [0, 1, 2]) {
    assert.ok(Math.abs(icm.value(p, commit, alive, W, V) - chips.value(p, commit, alive, W, V)) <= 1e-11, `${commit} ${alive} ${W} ${V} ${p}`);
    assert.ok(Math.abs(chips.value(p, commit, alive, W, V) - (back[p] - commit[p] - pot / 3)) <= 1e-11, `${commit} ${alive} ${W} ${V} ${p}`);
  }
});
