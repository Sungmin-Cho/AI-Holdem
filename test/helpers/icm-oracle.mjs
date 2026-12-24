// An oracle of a tournament spot's answers (#445 PR-C), written apart from training/solver/icm-table.js: the end stacks of
// every seat at each terminal from the chips the subgame moves (a terminal's `amount`), priced by every finishing order
// (Malmuth-Harville), the opponent on the solve's average strategy and the hand itself on its own strategy (in its range)
// or its best line (outside), as test/helpers/solver-oracle.mjs naiveHandValue does in chips.
import assert from 'node:assert/strict';
import { cardInt, scoreCards } from '../../shared/poker-eval.js';
import { createSolver } from '../../training/solver/cfr.js';
import { icmModel } from '../../training/solver/icm-table.js';
import { handIndex } from '../../training/solver/ranges.js';
import { createSolution } from '../../training/solver/solution.js';
import { prepareKernelSpot } from '../../training/solver/kernel-tree.js';
import { prepareSpot } from '../../training/solver/spot.js';
import { treeFor } from './solver-kernel-fixtures.mjs';
import { naiveFacing, naiveLocate } from './solver-oracle.mjs';

const sum = (values) => values.reduce((a, b) => a + b, 0);

// Every finishing order of the seats with chips, each with its Malmuth-Harville probability; a seat with none finished
// below them (in a hand at most one seat busts here).
export function prizeValues(stacks, prizes) {
  const out = stacks.map(() => 0);
  const live = stacks.map((stack, seat) => seat).filter((seat) => stacks[seat] > 0);
  const walk = (left, place, probability) => {
    const total = sum(left.map((seat) => stacks[seat]));
    for (const seat of left) {
      const p = probability * stacks[seat] / total;
      out[seat] += p * (prizes[place] ?? 0);
      walk(left.filter((other) => other !== seat), place + 1, p);
    }
  };
  walk(live, 0, 1);
  const busted = stacks.map((stack, seat) => seat).filter((seat) => !(stacks[seat] > 0));
  assert.ok(busted.length <= 1, 'one bust at most');
  for (const seat of busted) out[seat] = prizes[live.length] ?? 0;
  return out;
}

/** What `end` (every seat's chips) is worth to player `p`, in big blinds of prize-equivalent chips. */
export function worth(spec, end, p) {
  const { stacks, payouts, seats } = spec.utility;
  const chips = sum(stacks) + spec.pot;
  assert.ok(Math.abs(sum(end) - chips) < 1e-9, 'no chip is made or lost');
  return prizeValues(end, payouts)[seats[p]] * chips / sum(payouts);
}
/** The seats' chips once the two players have `mine` and `theirs` (player p's and the other's), the rest as they were. */
function endOf(spec, p, mine, theirs) {
  const { stacks, seats } = spec.utility;
  const end = [...stacks];
  end[seats[p]] = mine;
  end[seats[1 - p]] = theirs;
  return end;
}
// A terminal's `amount` is what the folder, or the loser, gives up against the state where both have half the pot
// (the chip value of the subgame: tree.js). From it, the stacks.
const worths = new WeakMap();
function terminalWorth(spec, node, p, outcome) {
  // (The same amount and outcome are the same stacks: priced once.)
  let known = worths.get(spec);
  if (!known) worths.set(spec, known = new Map());
  const key = `${p}:${outcome}:${node.amount}`;
  if (!known.has(key)) known.set(key, priced(spec, node, p, outcome));
  return known.get(key);
}
function priced(spec, node, p, outcome) {
  const [mine, theirs] = spec.utility.seats.map((seat) => spec.utility.stacks[seat] + spec.pot / 2);
  const [own, other] = p === 0 ? [mine, theirs] : [theirs, mine];
  if (outcome === 0) return worth(spec, endOf(spec, p, own, other), p);
  const moved = outcome > 0 ? node.amount : -node.amount;
  return worth(spec, endOf(spec, p, own + moved, other - moved), p);
}
/** What player p has if it folds at a decision with these commitments, and if the other does. */
export function foldNow(spec, p, commit) {
  const [s0, s1] = spec.utility.seats.map((seat) => spec.utility.stacks[seat]);
  const own = p === 0 ? s0 : s1;
  const other = p === 0 ? s1 : s0;
  return worth(spec, endOf(spec, p, own - commit[p], other + spec.pot + commit[p]), p);
}
export function otherFoldsNow(spec, p, commit) {
  const [s0, s1] = spec.utility.seats.map((seat) => spec.utility.stacks[seat]);
  const own = p === 0 ? s0 : s1;
  const other = p === 0 ? s1 : s0;
  return worth(spec, endOf(spec, p, own + spec.pot + commit[1 - p], other - commit[1 - p]), p);
}

const cardsOf = (hands, h) => [hands.c1[h], hands.c2[h]];
/** naiveHandValue (solver-oracle.mjs) with the prize values of the end stacks at the terminals. */
export function handValue({ spec, hands, solver, board }, pl, mine, own, node, reach, dealt) {
  const m = hands[1 - pl].c1.length;
  const n = hands[pl].c1.length;
  const value = (at, opp, seen) => {
    if (at.type === 'fold' || at.type === 'showdown') {
      let total = 0;
      for (let o = 0; o < m; o += 1) {
        if (!(opp[o] > 0)) continue;
        const theirs = cardsOf(hands[1 - pl], o);
        if (new Set([...mine, ...theirs, ...seen]).size !== 4 + seen.length) continue;
        const outcome = at.type === 'fold' ? (at.folder === pl ? -1 : 1)
          : Math.sign(scoreCards([...mine, ...board, ...seen]) - scoreCards([...theirs, ...board, ...seen]));
        total += opp[o] * terminalWorth(spec, at, pl, outcome);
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
    const sigma = solver.averageStrategy(at);
    if (at.player === pl) {
      const below = at.children.map((child) => value(child, opp, seen));
      if (own === null) return Math.max(...below);
      return below.reduce((total, v, a) => total + sigma[a * n + own] * v, 0);
    }
    let total = 0;
    at.children.forEach((child, a) => { total += value(child, opp.map((x, o) => x * sigma[a * m + o]), seen); });
    return total;
  };
  return value(node, reach, dealt);
}

// `whole`: the tree as the kernel builds it (a flop's, past what prepareSpot takes), with the kernel spot's hands.
export function solveIcm(spec, iterations, { whole = false } = {}) {
  let tree;
  let board;
  let hands;
  if (whole) {
    const kernelSpot = prepareKernelSpot(spec);
    ({ board, hands } = kernelSpot);
    tree = treeFor(kernelSpot, spec);
  } else ({ tree, board, hands } = prepareSpot(spec));
  const utility = icmModel(spec);
  const solver = createSolver({ tree, board, hands, utility });
  for (let i = 0; i < iterations; i += 1) solver.iterate();
  return { spec, tree, board, hands, solver, solution: createSolution({ spec, tree, solver, hands, utility }) };
}

/** What the oracle says the actions of `hand` at `path` are worth, against folding there, and the pot's worth there. */
export function expectedAt(solved, path, side, hand) {
  const at = naiveLocate(solved, path, cardInt);
  const mine = hand.map(cardInt);
  const index = handIndex(solved.hands[side], hand);
  const facing = naiveFacing(solved, side, mine, at.reach[1 - side]);
  const fold = foldNow(solved.spec, side, at.node.commit);
  const ev = at.node.children.map((child) => handValue(solved, side, mine, index < 0 ? null : index, child, at.reach[1 - side], at.dealt) / facing - fold);
  return { ev, potValue: otherFoldsNow(solved.spec, side, at.node.commit) - fold, outside: index < 0 };
}
