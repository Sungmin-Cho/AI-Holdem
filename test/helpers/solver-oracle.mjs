// Slow, independent calculations the solver's query tests compare against: one hand and one opponent hand at a
// time, no vectors and no card-sum shortcuts.
import { scoreCards } from '../../shared/poker-eval.js';
import { normalizeSpec, prepareSpot } from '../../training/solver/spot.js';
import { createSolver } from '../../training/solver/cfr.js';
import { createSolution } from '../../training/solver/solution.js';

/** A solved spot: { spec, tree, hands, board, solver, solution }. */
export function solveSpot(raw, iterations, options = {}) {
  const spec = normalizeSpec({ schemaVersion: 1, tree: {}, line: null, observed: null, ...raw });
  const { tree, hands, board } = prepareSpot(spec);
  const solver = createSolver({ tree, board, hands, ...options });
  for (let i = 0; i < iterations; i += 1) solver.iterate();
  return { spec, tree, hands, board, solver, solution: createSolution({ spec, tree, solver, hands }) };
}

const cardsOf = (hands, h) => [hands.c1[h], hands.c2[h]];

/** Each player's reach (per hand) at the node a path leads to, the node and the cards dealt on the way. */
export function naiveLocate({ tree, hands, solver }, path, cardInt) {
  const reach = [Array.from(hands[0].weight), Array.from(hands[1].weight)];
  const dealt = [];
  let node = tree.root;
  for (const step of path) {
    if (node.type === 'decision') {
      const n = hands[node.player].c1.length;
      const sigma = solver.averageStrategy(node);
      reach[node.player] = reach[node.player].map((x, h) => x * sigma[step * n + h]);
      node = node.children[step];
    } else {
      const card = cardInt(step);
      for (const p of [0, 1]) reach[p] = reach[p].map((x, h) => (cardsOf(hands[p], h).includes(card) ? 0 : x));
      dealt.push(card);
      node = node.children[node.cards.indexOf(card)];
    }
  }
  return { node, reach, dealt };
}

/**
 * Counterfactual value of hand `h` of player `pl` at `node`: the opponent on its average strategy, `pl` choosing
 * the best action for this hand at every later node of its own. Not divided by the opponent's reach.
 */
export function naiveBestValue({ hands, solver, board }, pl, h, node, reach, dealt) {
  const m = hands[1 - pl].c1.length;
  const mine = cardsOf(hands[pl], h);
  const value = (at, opp, seen) => {
    if (at.type === 'fold' || at.type === 'showdown') {
      let total = 0;
      for (let o = 0; o < m; o += 1) {
        if (!(opp[o] > 0)) continue;
        const theirs = cardsOf(hands[1 - pl], o);
        if (new Set([...mine, ...theirs, ...seen]).size !== 4 + seen.length) continue;
        const u = at.type === 'fold' ? (at.folder === pl ? -at.amount : at.amount)
          : Math.sign(scoreCards([...mine, ...board, ...seen]) - scoreCards([...theirs, ...board, ...seen])) * at.amount;
        total += opp[o] * u;
      }
      return total;
    }
    if (at.type === 'chance') {
      let total = 0;
      at.cards.forEach((card, k) => {
        if (mine.includes(card)) return;
        total += value(at.children[k], opp.map((x, o) => (cardsOf(hands[1 - pl], o).includes(card) ? 0 : x)), [...seen, card]);
      });
      return total / (52 - board.length - seen.length - 4);
    }
    if (at.player === pl) return Math.max(...at.children.map((child) => value(child, opp, seen)));
    const sigma = solver.averageStrategy(at);
    let total = 0;
    at.children.forEach((child, a) => { total += value(child, opp.map((x, o) => x * sigma[a * m + o]), seen); });
    return total;
  };
  return value(node, reach, dealt);
}

/** Opponent reach a hand can meet: every opponent hand that shares no card with it. */
export function naiveFacing({ hands }, pl, h, reach) {
  const mine = cardsOf(hands[pl], h);
  let total = 0;
  for (let o = 0; o < hands[1 - pl].c1.length; o += 1) {
    const theirs = cardsOf(hands[1 - pl], o);
    if (!mine.includes(theirs[0]) && !mine.includes(theirs[1])) total += reach[o];
  }
  return total;
}

/**
 * The exact distribution of training questions for `side`: Map of JSON([hand index, path]) -> probability,
 * by enumerating every pair of hands and every way the hand can be played out.
 */
export function questionDistribution({ tree, hands, solver, board }, side, cardStr) {
  const out = new Map();
  let pairs = 0;
  const average = new Map(tree.decisions.map((node) => [node, solver.averageStrategy(node)]));
  for (let i = 0; i < hands[0].c1.length; i += 1) {
    for (let j = 0; j < hands[1].c1.length; j += 1) {
      const held = [...cardsOf(hands[0], i), ...cardsOf(hands[1], j)];
      if (new Set(held).size !== 4) continue;
      const weight = hands[0].weight[i] * hands[1].weight[j];
      pairs += weight;
      const index = [i, j];
      const walk = (node, probability, path, met, dealt) => {
        if (!(probability > 0)) return;
        if (node.type === 'chance') {
          const free = node.cards.filter((card) => !held.includes(card));
          for (const card of free) walk(node.children[node.cards.indexOf(card)], probability / free.length, [...path, cardStr(card)], met, dealt + 1);
          return;
        }
        if (node.type !== 'decision') {
          for (const key of met) out.set(key, (out.get(key) ?? 0) + probability / met.length);
          return;
        }
        const n = hands[node.player].c1.length;
        const sigma = average.get(node);
        const here = node.player === side ? [...met, JSON.stringify([index[side], path])] : met;
        node.children.forEach((child, a) => walk(child, probability * sigma[a * n + index[node.player]], [...path, a], here, dealt));
      };
      walk(tree.root, weight, [], [], 0);
    }
  }
  assert(board.length >= 4);
  let total = 0;
  for (const [key, value] of out) { out.set(key, value / pairs); total += value / pairs; }
  return { distribution: out, total };
}
function assert(condition) { if (!condition) throw new Error('oracle precondition'); }
