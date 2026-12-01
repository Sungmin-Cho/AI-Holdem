// The postflop solver core (training/solver): anchors first. Each test names
// what an independent calculation says the answer is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTree, normalizeTreeConfig } from '../training/solver/tree.js';
import { createSolver, estimateBytes } from '../training/solver/cfr.js';
import { cardInt, combosOfClass, scoreCards } from '../shared/poker-eval.js';

const ints = (cards) => cards.map(cardInt);
function handsOf(classes, board, weights = {}) {
  const c1 = [];
  const c2 = [];
  const weight = [];
  for (const cls of classes) {
    for (const [a, b] of combosOfClass(cls)) {
      if (board.includes(a) || board.includes(b)) continue;
      c1.push(Math.min(a, b)); c2.push(Math.max(a, b)); weight.push(weights[cls] ?? 1);
    }
  }
  return { c1: Uint8Array.from(c1), c2: Uint8Array.from(c2), weight: Float64Array.from(weight) };
}
const deckWithout = (board) => Array.from({ length: 52 }, (_, c) => c).filter((c) => !board.includes(c));
function solverFor({ street, board, pot, stack, config, ranges, line = null }) {
  const tree = buildTree({ street, pot, stack, config: normalizeTreeConfig(config), deck: deckWithout(board), line });
  const hands = ranges.map((range) => (Array.isArray(range) ? handsOf(range, board) : handsOf(Object.keys(range), board, range)));
  return { tree, hands, solver: createSolver({ tree, board, hands }) };
}
const run = (solver, n) => { for (let i = 0; i < n; i += 1) solver.iterate(); };
const kindsOf = (node) => node.actions.map((action) => action.kind);

// Mean average-strategy frequency of one action over the hands of a class.
function classFrequency(solver, hands, node, action, cls) {
  const n = hands.c1.length;
  const average = solver.averageStrategy(node);
  const wanted = new Set(combosOfClass(cls).map(([a, b]) => Math.min(a, b) * 64 + Math.max(a, b)));
  let sum = 0;
  let count = 0;
  for (let i = 0; i < n; i += 1) {
    if (!wanted.has(hands.c1[i] * 64 + hands.c2[i])) continue;
    sum += average[action * n + i];
    count += 1;
  }
  assert.ok(count > 0, `${cls} is in the range`);
  return sum / count;
}

const DRY_RIVER = ints(['2c', '7d', '9h', '3s', '4c']);

test('a polarized range against a bluff catcher: half the bluffs bet and half the calls are made', () => {
  // River, pot 10, one bet size of pot (10, all-in), no raise. OOP holds KK, IP holds AA or QQ; every pair is an
  // overpair on this board, so AA > KK > QQ at showdown and no combo blocks another.
  //   IP bets AA always and QQ with frequency f so that KK is indifferent to calling: bluffs / bets = 10 / 30,
  //   so f * 6 / (6 + f * 6) = 1 / 3, f = 1 / 2. OOP calls with frequency c so that QQ is indifferent to bluffing:
  //   (1 - c) * 10 - c * 10 = 0, c = 1 / 2. OOP never bets (a bet folds out QQ and is called by AA: 0 < 2.5).
  //   OOP wins the pot only when QQ checks back: 1/4 of the time, 2.5 of 10, so its zero-sum value is 2.5 - 5.
  const { tree, hands, solver } = solverFor({ street: 'river', board: DRY_RIVER, pot: 10, stack: 10,
    config: { bet: [1], raise: [], maxRaises: 0 }, ranges: [['KK'], ['AA', 'QQ']] });
  run(solver, 3000);
  const root = tree.root;
  assert.deepEqual(kindsOf(root), ['check', 'allin']);
  const afterCheck = root.children[0];
  assert.deepEqual(kindsOf(afterCheck), ['check', 'allin']);
  const facingBet = afterCheck.children[1];
  assert.deepEqual(kindsOf(facingBet), ['fold', 'call']);
  assert.ok(classFrequency(solver, hands[0], root, 0, 'KK') > 0.98, 'KK checks');
  assert.ok(classFrequency(solver, hands[1], afterCheck, 1, 'AA') > 0.98, 'AA bets');
  assert.ok(Math.abs(classFrequency(solver, hands[1], afterCheck, 1, 'QQ') - 0.5) < 0.02, 'QQ bluffs half the time');
  assert.ok(Math.abs(classFrequency(solver, hands[0], facingBet, 1, 'KK') - 0.5) < 0.02, 'KK calls half the time');
  assert.ok(Math.abs(solver.gameValue(0) - (-2.5)) < 0.02);
  assert.ok(Math.abs(solver.gameValue(0) + solver.gameValue(1)) < 1e-9, 'zero-sum');
  assert.ok(solver.exploitability() < 0.02);
});

// Share of the pot hero's range wins against villain's over every river card, by plain enumeration.
function enumeratedEdge(board, mine, theirs) {
  let total = 0;
  let pairs = 0;
  for (let i = 0; i < mine.c1.length; i += 1) {
    for (let j = 0; j < theirs.c1.length; j += 1) {
      const cards = [mine.c1[i], mine.c2[i], theirs.c1[j], theirs.c2[j]];
      if (new Set(cards).size !== 4) continue;
      const weight = mine.weight[i] * theirs.weight[j];
      let edge = 0;
      let rivers = 0;
      for (let river = 0; river < 52; river += 1) {
        if (board.includes(river) || cards.includes(river)) continue;
        const a = scoreCards([cards[0], cards[1], ...board, river]);
        const b = scoreCards([cards[2], cards[3], ...board, river]);
        edge += Math.sign(a - b);
        rivers += 1;
      }
      assert.equal(rivers, 44);
      total += weight * (edge / rivers);
      pairs += weight;
    }
  }
  return total / pairs;
}

test('with nothing behind on the turn the value is the enumerated showdown edge over all 44 rivers', () => {
  const board = ints(['Ks', '9d', '4c', '7h']);
  const ranges = [{ AKs: 1, QJs: 0.5, 99: 1, '76s': 1, KQo: 0.25, T8s: 1 }, { AA: 1, KJs: 1, 44: 0.5, JTs: 1, A5s: 1, '98o': 0.75 }];
  const { tree, hands, solver } = solverFor({ street: 'turn', board, pot: 12, stack: 0, config: {}, ranges });
  assert.equal(tree.root.type, 'chance');
  assert.equal(tree.root.children.length, 48);
  assert.equal(tree.decisions.length, 0);
  const expected = 6 * enumeratedEdge(board, hands[0], hands[1]);
  assert.ok(Math.abs(solver.gameValue(0) - expected) < 1e-9, `${solver.gameValue(0)} vs ${expected}`);
  assert.ok(Math.abs(solver.gameValue(1) + expected) < 1e-9);
  assert.ok(Math.abs(solver.exploitability()) < 1e-9, 'nobody has a decision');
});

// An independent per-hand-pair evaluation of the average strategies (no vectors, no card-sum tricks).
function naiveValue({ tree, hands, solver, board, pot }) {
  const average = new Map(tree.decisions.map((node) => [node, solver.averageStrategy(node)]));
  let total = 0;
  let pairs = 0;
  const walk = (node, i, j, dealt) => {
    if (node.type === 'fold') return node.folder === 0 ? -node.amount : node.amount;
    if (node.type === 'showdown') {
      const full = [...board, ...dealt];
      const a = scoreCards([hands[0].c1[i], hands[0].c2[i], ...full]);
      const b = scoreCards([hands[1].c1[j], hands[1].c2[j], ...full]);
      return Math.sign(a - b) * node.amount;
    }
    if (node.type === 'chance') {
      const held = [hands[0].c1[i], hands[0].c2[i], hands[1].c1[j], hands[1].c2[j]];
      let sum = 0;
      let count = 0;
      node.cards.forEach((card, k) => {
        if (held.includes(card)) return;
        sum += walk(node.children[k], i, j, [...dealt, card]);
        count += 1;
      });
      return sum / count;
    }
    const index = node.player === 0 ? i : j;
    const n = hands[node.player].c1.length;
    const sigma = average.get(node);
    let value = 0;
    node.children.forEach((child, a) => {
      const p = sigma[a * n + index];
      if (p > 0) value += p * walk(child, i, j, dealt);
    });
    return value;
  };
  for (let i = 0; i < hands[0].c1.length; i += 1) {
    for (let j = 0; j < hands[1].c1.length; j += 1) {
      const cards = [hands[0].c1[i], hands[0].c2[i], hands[1].c1[j], hands[1].c2[j]];
      if (new Set(cards).size !== 4) continue;
      const weight = hands[0].weight[i] * hands[1].weight[j];
      total += weight * walk(tree.root, i, j, []);
      pairs += weight;
    }
  }
  assert.ok(pot > 0);
  return total / pairs;
}

const OVERLAP = [{ AKs: 1, AQs: 0.5, KQs: 1, JJ: 1, TT: 0.5, '98s': 1, A5s: 0.75, KJo: 0.5 }, { AA: 0.5, AKo: 1, KQs: 1, QQ: 1, JTs: 1, '87s': 0.5, A4s: 1, KTs: 1 }];

test('the game value under the average strategies matches a per-hand-pair evaluation (river, overlapping ranges)', () => {
  const board = ints(['Kd', 'Qh', '8c', '5s', '2d']);
  const spot = { street: 'river', board, pot: 8, stack: 30, config: { bet: [0.5, 1], raise: [0.75], maxRaises: 1 }, ranges: OVERLAP };
  const built = solverFor(spot);
  run(built.solver, 150);
  const naive = naiveValue({ ...built, board, pot: spot.pot });
  assert.ok(Math.abs(built.solver.gameValue(0) - naive) < 1e-6, `${built.solver.gameValue(0)} vs ${naive}`);
  assert.ok(Math.abs(built.solver.gameValue(0) + built.solver.gameValue(1)) < 1e-9);
});

test('the same holds through the river deal (turn, overlapping ranges)', () => {
  const board = ints(['Kd', 'Qh', '8c', '5s']);
  const spot = { street: 'turn', board, pot: 8, stack: 20, config: { bet: [0.75], raise: [], maxRaises: 0 }, ranges: OVERLAP };
  const built = solverFor(spot);
  run(built.solver, 30);
  const naive = naiveValue({ ...built, board, pot: spot.pot });
  assert.ok(Math.abs(built.solver.gameValue(0) - naive) < 1e-6, `${built.solver.gameValue(0)} vs ${naive}`);
});

test('exploitability is never negative and falls as iterations are added', () => {
  const board = ints(['Kd', 'Qh', '8c', '5s', '2d']);
  const { solver } = solverFor({ street: 'river', board, pot: 8, stack: 30, config: { bet: [0.5, 1], raise: [0.75], maxRaises: 1 }, ranges: OVERLAP });
  run(solver, 1);
  const first = solver.exploitability();
  run(solver, 299);
  const last = solver.exploitability();
  assert.ok(first > 0.05 * 8, `one iteration is far from equilibrium: ${first}`);
  assert.ok(last >= -1e-9);
  assert.ok(last < 0.002 * 8, `300 iterations are within 0.2% of the pot: ${last}`);
});

test('a turn subgame with a light tree converges within half a percent of the pot in 100 iterations', () => {
  const board = ints(['Kd', 'Qh', '8c', '5s']);
  const { solver } = solverFor({ street: 'turn', board, pot: 8, stack: 40, config: { bet: [0.5], raise: [0.6], maxRaises: 1 }, ranges: OVERLAP });
  run(solver, 100);
  const left = solver.exploitability();
  assert.ok(left >= -1e-9 && left < 0.005 * 8, `left ${left}`);
});

test('the nuts never fold to a bet and the worst hand never calls an all-in', () => {
  const board = ints(['Kd', 'Qh', '8c', '5s', '2d']);
  // KK is the nuts here (no straight or flush is possible). 43s plays the board's K Q 8 5 with a four: it loses to
  // every hand of the bettor's range, 76s (K Q 8 7 6) included, so a call can never win.
  const { tree, hands, solver } = solverFor({ street: 'river', board, pot: 10, stack: 10,
    config: { bet: [1], raise: [], maxRaises: 0 }, ranges: [{ KK: 1, AQs: 1, JTs: 1, '76s': 1 }, { QQ: 1, AKs: 1, T9s: 1, '43s': 1 }] });
  run(solver, 1500);
  const facing = tree.root.children[1];
  assert.equal(facing.player, 1);
  assert.deepEqual(kindsOf(facing), ['fold', 'call']);
  const oopFacing = tree.root.children[0].children[1];
  assert.equal(oopFacing.player, 0);
  assert.ok(classFrequency(solver, hands[0], oopFacing, 0, 'KK') < 0.005, 'the nuts do not fold');
  assert.ok(classFrequency(solver, hands[1], facing, 1, '43s') < 0.005, 'a hand that beats nothing does not call');
});

test('the solver is deterministic', () => {
  const board = ints(['Kd', 'Qh', '8c', '5s', '2d']);
  const spot = { street: 'river', board, pot: 8, stack: 30, config: {}, ranges: OVERLAP };
  const digest = () => {
    const { tree, solver } = solverFor(spot);
    run(solver, 40);
    return JSON.stringify(tree.decisions.map((node) => [...solver.averageStrategy(node)]));
  };
  assert.equal(digest(), digest());
});

test('ranges that cannot be dealt together are refused', () => {
  const board = ints(['Kd', 'Qh', '8c', '5s', '2d']);
  assert.throws(() => solverFor({ street: 'river', board, pot: 8, stack: 30, config: {}, ranges: [['KK'], ['KK']] }).solver,
    (error) => error.code === 'SOLVER_RANGE_EMPTY');
  assert.throws(() => solverFor({ street: 'river', board, pot: 8, stack: 30, config: {}, ranges: [[], ['AA']] }),
    (error) => error.code === 'SOLVER_RANGE_EMPTY');
});

test('the memory estimate counts every decision node and every runout', () => {
  const board = ints(['Kd', 'Qh', '8c', '5s']);
  const { tree, hands } = solverFor({ street: 'turn', board, pot: 8, stack: 40, config: { bet: [0.5], raise: [], maxRaises: 0 }, ranges: OVERLAP });
  const sizes = [hands[0].c1.length, hands[1].c1.length];
  const expected = tree.decisions.reduce((sum, node) => sum + node.actions.length * sizes[node.player] * 8, 0) + 48 * (sizes[0] + sizes[1]) * 8;
  assert.equal(estimateBytes({ decisions: tree.decisions, hands: sizes, runouts: 48 }), expected);
});

// ---- an independent scalar reference -------------------------------------------------------------------------
// Discounted CFR written the slow way: one information set at a time, every opponent hand enumerated, no vectors,
// no card sums, double precision. It follows the convention the solver documents: in iteration t the out-of-position
// player is traversed first, then the in-position player; a traversal updates the traverser's regrets and the other
// player's strategy sums, each discounted with t - 1 just before the new term is added.
function scalarReference({ tree, hands, board }, iterations) {
  const regret = new Map();
  const sum = new Map();
  const size = [hands[0].c1.length, hands[1].c1.length];
  for (const node of tree.decisions) {
    regret.set(node, Array.from({ length: size[node.player] }, () => new Float64Array(node.actions.length)));
    sum.set(node, Array.from({ length: size[node.player] }, () => new Float64Array(node.actions.length)));
  }
  const match = (node, h) => {
    const r = regret.get(node)[h];
    let positive = 0;
    for (const x of r) if (x > 0) positive += x;
    return Array.from(r, (x) => (positive > 0 ? (x > 0 ? x / positive : 0) : 1 / r.length));
  };
  const disjoint = (i, j) => new Set([hands[0].c1[i], hands[0].c2[i], hands[1].c1[j], hands[1].c2[j]]).size === 4;
  // Utility of player 0 for one pair of hands when both follow `sigma` from `node` on.
  const utility = (node, i, j, sigma) => {
    if (node.type === 'fold') return node.folder === 0 ? -node.amount : node.amount;
    if (node.type === 'showdown') {
      const a = scoreCards([hands[0].c1[i], hands[0].c2[i], ...board]);
      const b = scoreCards([hands[1].c1[j], hands[1].c2[j], ...board]);
      return Math.sign(a - b) * node.amount;
    }
    const h = node.player === 0 ? i : j;
    const s = sigma(node, h);
    let value = 0;
    node.children.forEach((child, a) => { if (s[a] !== 0) value += s[a] * utility(child, i, j, sigma); });
    return value;
  };
  // Every decision node with the probability each player's hand has of playing to it.
  const visits = (sigma) => {
    const out = [];
    const walk = (node, reach) => {
      if (node.type !== 'decision') return;
      out.push({ node, reach });
      node.children.forEach((child, a) => {
        const next = [reach[0], reach[1]];
        next[node.player] = reach[node.player].map((x, h) => x * sigma(node, h)[a]);
        walk(child, next);
      });
    };
    walk(tree.root, [Array.from(hands[0].weight), Array.from(hands[1].weight)]);
    return out;
  };
  for (let t = 1; t <= iterations; t += 1) {
    const previous = t - 1;
    const positive = previous ** 1.5 / (previous ** 1.5 + 1);
    const sumDiscount = (previous / (previous + 1)) ** 2;
    for (let pl = 0; pl < 2; pl += 1) {
      // The whole traversal uses the strategies as they stood when it began.
      const frozen = new Map(tree.decisions.map((node) => [node, Array.from({ length: size[node.player] }, (_, h) => match(node, h))]));
      const sigma = (node, h) => frozen.get(node)[h];
      for (const { node, reach } of visits(sigma)) {
        if (node.player === pl) {
          for (let h = 0; h < size[pl]; h += 1) {
            const values = node.children.map((child) => {
              let total = 0;
              for (let o = 0; o < size[1 - pl]; o += 1) {
                const [i, j] = pl === 0 ? [h, o] : [o, h];
                if (!disjoint(i, j) || reach[1 - pl][o] === 0) continue;
                const u = utility(child, i, j, sigma);
                total += reach[1 - pl][o] * (pl === 0 ? u : -u);
              }
              return total;
            });
            const s = sigma(node, h);
            const value = values.reduce((acc, v, a) => acc + s[a] * v, 0);
            const r = regret.get(node)[h];
            values.forEach((v, a) => { r[a] = r[a] * (r[a] > 0 ? positive : 0.5) + v - value; });
          }
        } else {
          for (let h = 0; h < size[1 - pl]; h += 1) {
            const s = sigma(node, h);
            const acc = sum.get(node)[h];
            s.forEach((p, a) => { acc[a] = acc[a] * sumDiscount + reach[1 - pl][h] * p; });
          }
        }
      }
    }
  }
  return { regret, sum };
}

test('the first three iterations match an independent scalar implementation, regret by regret', () => {
  const board = ints(['Kd', 'Qh', '8c', '5s', '2d']);
  const ranges = [{ KQs: 1, AKs: 0.5, JJ: 1, '98s': 0.75 }, { AA: 0.5, KQs: 1, QJs: 1, '87s': 0.25 }];
  for (const iterations of [1, 2, 3]) {
    const tree = buildTree({ street: 'river', pot: 6, stack: 20, config: normalizeTreeConfig({ bet: [0.5, 1], raise: [1], maxRaises: 1 }), deck: deckWithout(board) });
    const hands = ranges.map((range) => handsOf(Object.keys(range), board, range));
    const solver = createSolver({ tree, board, hands, float64: true });
    run(solver, iterations);
    const reference = scalarReference({ tree, hands, board }, iterations);
    let crossed = false;
    for (const node of tree.decisions) {
      const n = hands[node.player].c1.length;
      for (let h = 0; h < n; h += 1) {
        for (let a = 0; a < node.actions.length; a += 1) {
          const expectedRegret = reference.regret.get(node)[h][a];
          const expectedSum = reference.sum.get(node)[h][a];
          assert.ok(Math.abs(node.regret[a * n + h] - expectedRegret) < 1e-9, `regret t=${iterations} node=${node.id} h=${h} a=${a}`);
          assert.ok(Math.abs(node.sum[a * n + h] - expectedSum) < 1e-9, `sum t=${iterations} node=${node.id} h=${h} a=${a}`);
          if (iterations === 3 && expectedRegret < 0) crossed = true;
        }
      }
    }
    if (iterations === 3) assert.ok(crossed, 'some regret is negative by the third iteration, so both discounts were exercised');
  }
});

// Value of `pl` best-responding to the other player's average strategy, one hand of `pl` at a time.
function naiveBestResponse({ tree, hands, solver, board }, pl) {
  const average = new Map(tree.decisions.map((node) => [node, solver.averageStrategy(node)]));
  const m = hands[1 - pl].c1.length;
  const cards = (p, h) => [hands[p].c1[h], hands[p].c2[h]];
  // Counterfactual value of hand h at a node, given the opponent's reach there (per opponent hand) and the cards dealt.
  const value = (node, h, reach, dealt) => {
    const mine = cards(pl, h);
    if (node.type === 'fold' || node.type === 'showdown') {
      let total = 0;
      for (let o = 0; o < m; o += 1) {
        if (reach[o] === 0) continue;
        const theirs = cards(1 - pl, o);
        if (new Set([...mine, ...theirs, ...dealt]).size !== 4 + dealt.length) continue;
        let u;
        if (node.type === 'fold') u = node.folder === pl ? -node.amount : node.amount;
        else u = Math.sign(scoreCards([...mine, ...board, ...dealt]) - scoreCards([...theirs, ...board, ...dealt])) * node.amount;
        total += reach[o] * u;
      }
      return total;
    }
    if (node.type === 'chance') {
      let total = 0;
      node.cards.forEach((card, k) => {
        if (mine.includes(card)) return;
        const next = reach.map((x, o) => (cards(1 - pl, o).includes(card) ? 0 : x));
        total += value(node.children[k], h, next, [...dealt, card]);
      });
      return total / (52 - board.length - dealt.length - 4);
    }
    if (node.player === pl) return Math.max(...node.children.map((child) => value(child, h, reach, dealt)));
    const sigma = average.get(node);
    let total = 0;
    node.children.forEach((child, a) => { total += value(child, h, reach.map((x, o) => x * sigma[a * m + o]), dealt); });
    return total;
  };
  let total = 0;
  for (let h = 0; h < hands[pl].c1.length; h += 1) total += hands[pl].weight[h] * value(tree.root, h, Array.from(hands[1 - pl].weight), []);
  let pairs = 0;
  for (let i = 0; i < hands[0].c1.length; i += 1) {
    for (let j = 0; j < hands[1].c1.length; j += 1) {
      if (new Set([hands[0].c1[i], hands[0].c2[i], hands[1].c1[j], hands[1].c2[j]]).size === 4) pairs += hands[0].weight[i] * hands[1].weight[j];
    }
  }
  return total / pairs;
}

test('both best-response values match a hand-by-hand evaluation on an uneven turn game with an all-in runout', () => {
  // Uneven weights, the same combos on both sides (KQs), one-card overlaps (AKs/AKo/AA), ties (KQs against KQs) and
  // hands a river card removes. The stack is small enough for a turn bet to be all-in and run out.
  const board = ints(['Kd', 'Qh', '8c', '5s']);
  const ranges = [{ AKs: 1, KQs: 0.5, JJ: 0.25, '98s': 1, A5s: 0.75 }, { AA: 0.5, AKo: 0.25, KQs: 1, JTs: 1, '76s': 0.5 }];
  const built = solverFor({ street: 'turn', board, pot: 10, stack: 12, config: { bet: [0.5], raise: [], maxRaises: 0 }, ranges });
  const allIn = built.tree.decisions.some((node) => node.actions.some((action) => action.kind === 'allin'));
  assert.ok(allIn, 'the tree has an all-in');
  run(built.solver, 25);
  const responses = [naiveBestResponse({ ...built, board }, 0), naiveBestResponse({ ...built, board }, 1)];
  const naive = naiveValue({ ...built, board, pot: 10 });
  assert.ok(Math.abs(built.solver.gameValue(0) - naive) < 1e-6);
  assert.ok(Math.abs(built.solver.gameValue(1) + naive) < 1e-6);
  assert.ok(Math.abs(built.solver.exploitability() - (responses[0] + responses[1]) / 2) < 1e-6,
    `${built.solver.exploitability()} vs ${(responses[0] + responses[1]) / 2}`);
  assert.ok(responses[0] >= naive - 1e-9 && responses[1] >= -naive - 1e-9, 'a best response is never worse than the strategy');
});

test('two ranges that cannot be dealt together are refused even when both hold hands', () => {
  // Three aces are left, so every AA of one player shares a card with every AA of the other. The card-sum shortcut
  // leaves a rounding residue above zero here; the pair count is exactly zero.
  const board = ints(['As', '7h', '6c', '2s', '3d']);
  const tree = buildTree({ street: 'river', pot: 8, stack: 30, config: normalizeTreeConfig({}), deck: deckWithout(board) });
  const make = () => [handsOf(['AA'], board, { AA: 0.1 }), handsOf(['AA'], board, { AA: 0.1 })];
  assert.equal(make()[0].c1.length, 3);
  assert.throws(() => createSolver({ tree, board, hands: make() }), (error) => error.code === 'SOLVER_RANGE_EMPTY');
  const board2 = ints(['As', 'Ah', '7c', '5d', '2h']);
  const tree2 = buildTree({ street: 'river', pot: 8, stack: 30, config: normalizeTreeConfig({}), deck: deckWithout(board2) });
  assert.throws(() => createSolver({ tree: tree2, board: board2, hands: [handsOf(['AA'], board2, { AA: 0.1 }), handsOf(['AA', 'AKs'], board2, { AA: 0.1, AKs: 0.1 })] }),
    (error) => error.code === 'SOLVER_RANGE_EMPTY');
});

test('a hand with no possible opponent has an exact zero compatible reach, and a small one stays positive', () => {
  const board = ints(['As', '7h', '6c', '2s', '3d']);
  const tree = buildTree({ street: 'river', pot: 8, stack: 30, config: normalizeTreeConfig({}), deck: deckWithout(board) });
  // The opponent holds only AhAd and AhAc at tiny weights: AhKh meets neither, AdKd meets AhAc only.
  const pair = (x, y) => ints([x, y]).sort((m, n) => m - n);
  const theirs = [pair('Ah', 'Ad'), pair('Ah', 'Ac')];
  const hands = [handsOf(['AKs', 'QQ'], board), { c1: Uint8Array.from(theirs.map((cards) => cards[0])),
    c2: Uint8Array.from(theirs.map((cards) => cards[1])), weight: Float64Array.from([1e-7, 1e-7]) }];
  const solver = createSolver({ tree, board, hands });
  const out = solver.compatibleExact(0, Float64Array.from(hands[1].weight), new Float64Array(hands[0].c1.length));
  const indexOf = (text) => { const [a, b] = ints(text).sort((x, y) => x - y); for (let i = 0; i < hands[0].c1.length; i += 1) if (hands[0].c1[i] === a && hands[0].c2[i] === b) return i; return -1; };
  const held = (j) => [hands[1].c1[j], hands[1].c2[j]];
  const expected = (text) => [0, 1].reduce((sum, j) => sum + (ints(text).some((card) => held(j).includes(card)) ? 0 : hands[1].weight[j]), 0);
  for (const text of [['Ah', 'Kh'], ['Ad', 'Kd'], ['Ac', 'Kc'], ['Qs', 'Qh']]) {
    assert.equal(out[indexOf(text)], expected(text), text.join(''));
  }
  assert.equal(out[indexOf(['Ah', 'Kh'])], 0);
  assert.ok(out[indexOf(['Qs', 'Qh'])] > 0);
});

test('single and double precision storage give the same strategies on a deep-stacked spot', () => {
  const board = ints(['Kd', 'Qh', '8c', '5s', '2d']);
  const spot = { street: 'river', board, pot: 2000, stack: 2000, config: { bet: [0.33, 1], raise: [1], maxRaises: 2 }, ranges: OVERLAP };
  const tree = () => buildTree({ street: spot.street, pot: spot.pot, stack: spot.stack, config: normalizeTreeConfig(spot.config), deck: deckWithout(board) });
  const hands = () => spot.ranges.map((range) => handsOf(Object.keys(range), board, range));
  const single = { tree: tree() };
  const double = { tree: tree() };
  single.solver = createSolver({ tree: single.tree, board, hands: hands() });
  double.solver = createSolver({ tree: double.tree, board, hands: hands(), float64: true });
  run(single.solver, 200);
  run(double.solver, 200);
  let worst = 0;
  single.tree.decisions.forEach((node, k) => {
    const a = single.solver.averageStrategy(node);
    const b = double.solver.averageStrategy(double.tree.decisions[k]);
    for (let x = 0; x < a.length; x += 1) worst = Math.max(worst, Math.abs(a[x] - b[x]));
  });
  assert.ok(worst < 1e-3, `largest strategy difference ${worst}`);
  assert.ok(Math.abs(single.solver.exploitability() - double.solver.exploitability()) < 1e-3 * spot.pot);
});

test('a solve can be continued: 60 and then 60 iterations equal 120 at once', () => {
  const board = ints(['Kd', 'Qh', '8c', '5s', '2d']);
  const spot = { street: 'river', board, pot: 8, stack: 30, config: {}, ranges: OVERLAP };
  const once = solverFor(spot);
  run(once.solver, 120);
  const twice = solverFor(spot);
  run(twice.solver, 60);
  twice.solver.exploitability();
  twice.solver.valuesAt(twice.tree.root, 0, Float64Array.from(twice.hands[1].weight), [], { best: true });
  run(twice.solver, 60);
  assert.equal(twice.solver.iteration, 120);
  once.tree.decisions.forEach((node, k) => assert.deepEqual([...once.solver.averageStrategy(node)], [...twice.solver.averageStrategy(twice.tree.decisions[k])]));
});

test('malformed hands are refused', () => {
  const board = ints(['Kd', 'Qh', '8c', '5s', '2d']);
  const tree = buildTree({ street: 'river', pot: 8, stack: 30, config: normalizeTreeConfig({}), deck: deckWithout(board) });
  const good = () => handsOf(['AA'], board);
  const bad = (change) => { const hands = good(); change(hands); return hands; };
  for (const broken of [
    bad((h) => { const t = h.c1[0]; h.c1[0] = h.c2[0]; h.c2[0] = t; }),
    bad((h) => { h.c1[1] = h.c1[0]; h.c2[1] = h.c2[0]; }),
    bad((h) => { h.weight[0] = 0; }),
    bad((h) => { h.c1[0] = board[0]; h.c2[0] = 51; }),
  ]) assert.throws(() => createSolver({ tree, board, hands: [broken, handsOf(['QQ'], board)] }), (error) => error.code === 'SOLVER_SPEC_INVALID');
});

test('a hand that never reached a node plays its trained strategy there: regret matching, uniform only without positive regret', () => {
  const board = ints(['Kd', 'Qh', '8c', '5s', '2d']);
  const { tree, hands, solver } = solverFor({ street: 'river', board, pot: 8, stack: 30, config: { bet: [0.5, 1], raise: [], maxRaises: 0 }, ranges: OVERLAP });
  run(solver, 5);
  const node = tree.root;
  const n = hands[0].c1.length;
  assert.equal(node.actions.length, 3);
  // Hand 0 has an average; hands 1 to 3 are given no strategy sum and known regrets.
  const set = (h, sums, regrets) => { for (let a = 0; a < 3; a += 1) { node.sum[a * n + h] = sums[a]; node.regret[a * n + h] = regrets[a]; } };
  set(0, [1, 3, 0], [9, -9, 9]);
  set(1, [0, 0, 0], [3, -2, 1]);
  set(2, [0, 0, 0], [-1, 0, -4]);
  set(3, [0, 0, 0], [0, 5, 0]);
  const average = solver.averageStrategy(node);
  const mix = (h) => [0, 1, 2].map((a) => average[a * n + h]);
  assert.deepEqual(mix(0), [0.25, 0.75, 0], 'a strategy sum is used as it is, whatever the regrets say');
  assert.deepEqual(mix(1), [0.75, 0, 0.25], 'positive regrets, in proportion');
  assert.deepEqual(mix(2), [1 / 3, 1 / 3, 1 / 3], 'no positive regret: uniform');
  assert.deepEqual(mix(3), [0, 1, 0]);
  // The value of a hand below that node follows the same mix: its counterfactual value is the mix of its action values.
  const opp = Float64Array.from(hands[1].weight);
  const below = node.children.map((child) => solver.valuesAt(child, 0, opp, []));
  const at = solver.valuesAt(node, 0, opp, []);
  for (const h of [0, 1, 2, 3]) {
    const expected = mix(h).reduce((sum, p, a) => sum + p * below[a][h], 0);
    assert.ok(Math.abs(at[h] - expected) < 1e-9, `hand ${h}`);
  }
});
