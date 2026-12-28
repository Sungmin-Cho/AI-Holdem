// The arithmetic of the ends of a three-handed subgame (threeway-terminals.js, threeway-utility.js) against sums over every
// three hands that can be dealt, and against tournament prizes worked out by hand (issue 521).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardInt, cardStr, scoreCards } from '../shared/poker-eval.js';
import { atLeast, createTerminals, terminalBytes, tripleMass } from '../training/solver/threeway-terminals.js';
import { threewayModel } from '../training/solver/threeway-utility.js';
import { handsOf, ints, random } from './helpers/solver-threeway-fixtures.mjs';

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
    for (let round = 0; round < 3; round += 1) {
      const hands = [0, 1, 2].map(() => randomHands(rnd, cards, count - 7 * round));
      const terminals = createTerminals({ hands, board: ints(board), general: true });
      const strengths = terminals.tableFor([]);
      // A third of the hands is not there at all.
      const reach = hands.map((h) => Float64Array.from(h.weight, (w) => (rnd() < 1 / 3 ? 0 : w * rnd())));
      for (const pl of [0, 1, 2]) {
        const [q, r] = [(pl + 1) % 3, (pl + 2) % 3];
        const [rq, rr] = [reach[q], reach[r]];
        const scale = sum(rq) * sum(rr);
        const n = hands[pl].c1.length;
        const near = (vector, expected, what) => { for (let i = 0; i < n; i += 1) assert.ok(Math.abs(vector[i] - expected(i)) <= 1e-11 * scale, `${what} hand ${i}: ${vector[i]} for ${expected(i)}`); };
        const mass = new Float64Array(n);
        const out = new Float64Array(n);
        const everyone = counted({ hands, board: ints(board), pl, alive: 7, reach });
        terminals.pairMass(pl, rq, rr, mass);
        near(mass, (i) => sum(everyone[i]), 'mass');
        const share = (rows) => (i) => sum([...rows[i]].map((m, W) => ((W >> pl) & 1 ? m / sum([0, 1, 2].map((p) => (W >> p) & 1)) : 0)));
        terminals.share3(pl, rq, rr, strengths, out);
        near(out, share(everyone), 'share of three');
        for (const other of [q, r]) {
          terminals.share2(pl, other, rq, rr, strengths, out);
          near(out, share(counted({ hands, board: ints(board), pl, alive: (1 << pl) | (1 << other), reach })), `share against ${other}`);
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
          }
          const u = Float64Array.from({ length: 8 }, () => 20 * rnd() - 10);
          terminals.outcomes(pl, alive, u, rq, rr, mass, strengths, out);
          near(out, (i) => sum([...rows[i]].map((m, W) => m * u[W])), `a utility over ${alive}`);
        }
      }
    }
  });
}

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
    terminals.share3(pl, reach[(pl + 1) % 3], reach[(pl + 2) % 3], table, share);
    const rows = counted({ hands, board: [...turn, river], pl, alive: 7, reach });
    hands[pl].c1.forEach((_, i) => {
      if (cardsOf(hands[pl], i).includes(river)) { assert.equal(share[i], 0); return; }
      const expected = sum([...rows[i]].map((m, W) => ((W >> pl) & 1 ? m / sum([0, 1, 2].map((p) => (W >> p) & 1)) : 0)));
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
  // that is left of a subtraction. Of the counted 5.6e-10 of a mass (EXACT_BELOW) some 3e-11 is seen.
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
      assert.ok(Math.abs(mass[0] / (720 * weight) - 1) <= 5.6e-10, `${who}, ${weight}: ${mass[0]} for ${720 * weight}`);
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
  for (const general of [false, true]) {
    let made = 0;
    let terminals;
    // Every typed array that is made meanwhile is counted.
    for (const kind of kinds) globalThis[kind] = class extends real[kind] { constructor(...given) { super(...given); made += this.byteLength; } };
    try { terminals = createTerminals({ hands, board: ints(['Ks', '9d', '4c', '7h', '2s']), general }); } finally { Object.assign(globalThis, real); }
    assert.ok(made > 0);
    assert.equal(terminalBytes(30, general), made, `${general}`);
    // A strength table is its columns and nothing else.
    const columns = terminals.tableFor([]).flatMap(({ order, strength, c1, c2, below, above }) => [order, strength, c1, c2, ...below, ...above].filter(Boolean));
    assert.equal(terminals.tableBytes, sum(columns.map(({ byteLength }) => byteLength)));
  }
});

// ------------------------------------------------------------ values
test('chips: what each has at an end, and nothing made or lost', () => {
  const model = threewayModel({ pot: 9, stack: 20 });
  // Players 0 and 2 put in 5 each, player 1 folded with 2 in: 21 in the middle.
  assert.deepEqual([0, 1, 2].map((p) => model.value(p, [5, 2, 5], 1)), [-3 - 5 + 21, -3 - 2, -3 - 5]);
  assert.deepEqual([0, 1, 2].map((p) => model.value(p, [5, 2, 5], 5)), [-3 - 5 + 10.5, -5, -3 - 5 + 10.5]);
  assert.deepEqual([0, 1, 2].map((p) => model.value(p, [5, 5, 5], 7)), [0, 0, 0]);
  assert.deepEqual([0, 1, 2].map((p) => model.potValue(p)), [9, 9, 9]);
  assert.equal(model.bound, 69);
  // An empty seat: the two others start from half the pot, and it has nothing.
  const two = threewayModel({ pot: 9, stack: 20, alive: 5 });
  assert.deepEqual([0, 1, 2].map((p) => two.value(p, [5, 0, 5], 4)), [-9.5, 0, 9.5]);
});

// Prizes of 60 and 40 (per cent) for three players of 5 BB who are all in for 2.5 more after putting in 2.5 each. All the
// chips are 15 BB and all the prizes 10000, so a prize of x is worth 15 x / 10000 BB, and the start (each a third) 5 BB.
const UTILITY = { kind: 'icm', stacks: [2.5, 2.5, 2.5], starts: [5, 5, 5], payouts: [6000, 4000], seats: [0, 1, 2] };
const near = (list, expected, what) => list.forEach((value, k) => assert.ok(Math.abs(value - expected[k]) <= 1e-12, `${what}: ${list} for ${expected}`));
const valuesOf = (model, commit, W) => [0, 1, 2].map((p) => model.value(p, commit, W));

test('prizes: two players who go out in one hand share the places below the winner by the stacks they began it with', () => {
  const pot = 7.5;
  const all = [2.5, 2.5, 2.5];
  // The same stacks: second and third share 40 and 0.
  near(valuesOf(threewayModel({ pot, stack: 2.5, utility: UTILITY }), all, 1), [9 - 5, 3 - 5, 3 - 5], 'equal stacks');
  // One began the hand with more, and has as much behind now (the others put in less before): it is second.
  const more = { ...UTILITY, starts: [4.5, 6, 4.5] };
  const model = threewayModel({ pot, stack: 2.5, utility: more });
  near(valuesOf(model, all, 1), [9 - 5, 6 - 5, 0 - 5], 'the larger stack is second');
  near(valuesOf(model, all, 2), [3 - 5, 9 - 5, 3 - 5], 'and the two others share its loss');
  // All three with the same hand have what they started the subgame with; two of them share 7.5 each with the third out.
  near(valuesOf(model, all, 7), [0, 0, 0], 'three share the pot');
  near(valuesOf(model, all, 3), [7.5 - 5, 7.5 - 5, 0 - 5], 'two share it');
  // Nobody goes out: 5 and 2.5 and 7.5 of 15 chips; first by the chips, second behind each other winner by what is left.
  const ends = [5, 2.5, 7.5].map((chips) => chips / 15);
  const second = ends.map((x, p) => sum(ends.map((y, w) => (w === p ? 0 : (y * x) / (1 - y)))));
  near(valuesOf(threewayModel({ pot: 5, stack: 2.5, utility: { ...UTILITY, stacks: [5, 2.5, 2.5] } }), [0, 0, 0], 4),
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
    const model = threewayModel({ pot, stack: 2.5, utility: { kind: 'icm', stacks: behind, starts, payouts, seats } });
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
    const model = threewayModel({ pot: sum(put), stack, utility: { kind: 'icm', stacks: behind, starts, payouts: seats > 4 ? [5000, 3000, 2000] : [6500, 3500], seats: order } });
    assert.ok(Math.abs(model.bound - sum(starts)) <= 1e-9);
    for (const amount of [0, stack / 2, stack].map((bet) => Math.round(bet * 1e4) / 1e4)) {
      const commit = [amount, amount, amount];
      for (let W = 1; W < 8; W += 1) {
        const values = valuesOf(model, commit, W);
        values.forEach((value) => assert.ok(Math.abs(value) <= model.bound));
        if (seats === 3) assert.ok(Math.abs(sum(values)) <= 1e-10, `${values}`);
      }
      for (const p of [0, 1, 2]) for (const q of [0, 1, 2]) if (q !== p) assert.ok(model.value(p, commit, 1 << p) > model.value(p, commit, (1 << p) | (1 << q)));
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
    const model = threewayModel({ pot, stack, utility: { kind: 'icm', stacks: behind, starts, payouts, seats: [0, 1, 2] } });
    const values = [[], [], []];
    let largest = 0;
    const amounts = [0, stack / 2, stack];
    for (const a of amounts) for (const b of amounts) for (const c of amounts) for (let W = 1; W < 8; W += 1) {
      const commit = [a, b, c];
      const winners = [0, 1, 2].filter((p) => (W >> p) & 1);
      const share = (pot + a + b + c) / winners.length;
      largest = Math.max(largest, ...behind.map((chips, seat) => (seat > 2 ? chips : chips - commit[seat] + (winners.includes(seat) ? share : 0))));
      for (const p of [0, 1, 2]) values[p].push(model.value(p, commit, W));
    }
    const apart = Math.max(...values.map((list) => Math.max(...list) - Math.min(...list)));
    assert.ok(apart <= largest * (1 + 1e-9), `${apart} apart, ${largest} at the most`);
    return apart / (pot + 3 * stack);
  });
  assert.ok(spread[0] > 100 && spread[1] > 3, `${spread}: times the pot and the three stacks`);
});

test('prizes: an amount that is no whole unit is not rounded to one', () => {
  // A unit is 0.00005 big blinds: every amount of four decimals lies on one, a fiftieth of a unit more does not.
  const model = threewayModel({ pot: 9, stack: 11, utility: { kind: 'icm', stacks: [11, 11.5, 30, 4], starts: [14, 14.5, 33, 4], payouts: [6500, 3500], seats: [0, 1, 2] } });
  assert.ok(model.value(0, [3.0001, 3.0001, 0], 1) > model.value(0, [3, 3, 0], 1));
  assert.throws(() => model.value(0, [3.000001, 3, 0], 1), { code: 'SOLVER_INTERNAL' });
});

test('prizes for first place alone are the chips', () => {
  const pot = 9;
  const [icm, chips] = [threewayModel({ pot, stack: 11, utility: { kind: 'icm', stacks: [11, 11.5, 30, 4], starts: [14, 14.5, 33, 4], payouts: [10000], seats: [0, 1, 2] } }), threewayModel({ pot, stack: 11 })];
  for (const commit of [[0, 0, 0], [3, 3, 1], [11, 11, 11]]) for (let W = 1; W < 8; W += 1) for (const p of [0, 1, 2]) {
    assert.ok(Math.abs(icm.value(p, commit, W) - chips.value(p, commit, W)) <= 1e-11, `${commit} ${W} ${p}`);
  }
});
