// Discounted counterfactual regret minimization over a heads-up postflop
// betting tree (pure: no I/O, no clock, no randomness). Every hand of a range
// is carried through the tree as one vector entry, so a traversal costs
// (nodes x hands) and card removal between the two ranges is exact.
//
// Utilities are zero-sum around the starting pot: winning a pot is worth half
// the starting pot plus what the loser added, losing it costs the same. A
// general utility (an ICM spot: training/solver/icm-table.js) gives each player
// its own value at every terminal instead; the kernel's general utility
// (kernel-utility.js) holds the same values, and kernel.js computes with them in
// the order used here.
import { scoreCards } from '../../shared/poker-eval.js';
import { checkBlocking, checkStrategy } from './locks.js';
import { BOARD_CARDS } from './tree.js';

const ALPHA = 1.5;
const GAMMA = 2;
const NEGATIVE_DISCOUNT = 0.5;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Bytes the solver allocates for a tree: regrets and strategy sums of every
 * decision node, plus the strengths of every runout.
 */
export function estimateBytes({ decisions, hands, runouts }) {
  let bytes = 0;
  for (const node of decisions) bytes += node.actions.length * hands[node.player] * 8;
  bytes += runouts * (hands[0] + hands[1]) * 8;
  return bytes;
}

/** Total weight of the pairs of hands, one of each range, that share no card: zero when the ranges cannot be dealt together. */
export function pairMass(hands) {
  let total = 0;
  for (let i = 0; i < hands[0].c1.length; i += 1) {
    const a = hands[0].c1[i];
    const b = hands[0].c2[i];
    let facing = 0;
    for (let j = 0; j < hands[1].c1.length; j += 1) {
      const c = hands[1].c1[j];
      const d = hands[1].c2[j];
      if (a !== c && a !== d && b !== c && b !== d) facing += hands[1].weight[j];
    }
    total += hands[0].weight[i] * facing;
  }
  return total;
}

/**
 * hands[p] = { c1: Uint8Array, c2: Uint8Array, weight: Float64Array } for
 * player p, with no hand touching the board. Returns a solver whose
 * `iterate()` runs one DCFR iteration (both players).
 *
 * `locks`, if given, is a Map of decision nodes of `tree` to the strategy each keeps (locks.js): it becomes the node's
 * `lock`, and the traversals read it there. A lock left on the tree by an earlier solve is taken off.
 *
 * `utility`, if given, is a general utility: `terminal(type, folder, amount)` gives a fold { u: [u0, u1] } and a
 * showdown { win, lose, tie }, each [player 0's, player 1's] (icm-table.js icmModel). Read once per terminal node. Its
 * exploitability is then { gains: [g0, g1] }, and there is no exact best response (`bestResponse`). Without it, chip EV.
 */
export function createSolver({ tree, board, hands, float64 = false, locks = null, utility = null }) {
  const size = [hands[0].c1.length, hands[1].c1.length];
  if (!size[0] || !size[1]) throw coded('SOLVER_RANGE_EMPTY', 'a range has no hand left');
  const rootBoardSize = board.length;
  const maxN = Math.max(size[0], size[1]);
  // Every hand is two different cards off the board, lower card first, listed once, with a positive weight.
  for (let p = 0; p < 2; p += 1) {
    const seen = new Set();
    for (let i = 0; i < size[p]; i += 1) {
      const a = hands[p].c1[i];
      const b = hands[p].c2[i];
      const weight = hands[p].weight[i];
      // Weights are range weights, at most 1: larger numbers only invite overflow in the pair mass.
      if (!(a < b) || b > 51 || board.includes(a) || board.includes(b) || seen.has(a * 64 + b)
        || !(weight > 0) || !(weight <= 1)) throw coded('SOLVER_SPEC_INVALID', 'a range holds a malformed hand');
      seen.add(a * 64 + b);
    }
  }
  // Regrets and strategy sums: single precision unless asked otherwise (tests compare the two).
  const Store = float64 ? Float64Array : Float32Array;

  // same[p][i]: index of the identical two cards in the opponent's range, or -1.
  const same = [0, 1].map((p) => {
    const other = hands[1 - p];
    const index = new Map();
    for (let j = 0; j < other.c1.length; j += 1) index.set(other.c1[j] * 64 + other.c2[j], j);
    const out = new Int32Array(size[p]).fill(-1);
    for (let i = 0; i < size[p]; i += 1) out[i] = index.get(hands[p].c1[i] * 64 + hands[p].c2[i]) ?? -1;
    return out;
  });
  // withCard[p][card]: the hands of player p that hold the card.
  const withCard = [0, 1].map((p) => {
    const lists = Array.from({ length: 52 }, () => []);
    for (let i = 0; i < size[p]; i += 1) { lists[hands[p].c1[i]].push(i); lists[hands[p].c2[i]].push(i); }
    return lists.map((list) => Int32Array.from(list));
  });

  for (const node of tree.decisions) {
    const cells = node.actions.length * size[node.player];
    node.regret = new Store(cells);
    node.sum = new Store(cells);
    if (node.lock) node.lock = null;
  }

  // Showdown strengths per full board, computed when a runout is first reached.
  const strengthCache = new Map();
  function strengthsFor(dealt) {
    const key = dealt.length === 2 && dealt[0] > dealt[1] ? `${dealt[1]},${dealt[0]}` : dealt.join(',');
    let entry = strengthCache.get(key);
    if (entry) return entry;
    const full = [...board, ...dealt];
    if (full.length !== BOARD_CARDS.river) throw coded('SOLVER_INTERNAL', 'showdown before the river');
    const cards = new Array(7);
    for (let k = 0; k < 5; k += 1) cards[k + 2] = full[k];
    entry = [0, 1].map((p) => {
      const strength = new Int32Array(size[p]);
      for (let i = 0; i < size[p]; i += 1) {
        const a = hands[p].c1[i];
        const b = hands[p].c2[i];
        if (full.includes(a) || full.includes(b)) { strength[i] = -1; continue; }
        cards[0] = a; cards[1] = b;
        strength[i] = scoreCards(cards);
      }
      const order = Int32Array.from({ length: size[p] }, (_, i) => i).sort((x, y) => strength[x] - strength[y]);
      return { strength, order };
    });
    strengthCache.set(key, entry);
    return entry;
  }

  // Scratch vectors, one stack per recursion depth.
  const pool = [];
  function scratch(depth, slot) {
    const level = pool[depth] ?? (pool[depth] = []);
    return level[slot] ?? (level[slot] = new Float64Array(maxN));
  }
  const cardSum = new Float64Array(52);

  // A general utility's values of a terminal node, read once.
  const general = utility !== null;
  const ends = new WeakMap();
  function endOf(node) {
    let values = ends.get(node);
    if (!values) {
      values = utility.terminal(node.type, node.type === 'fold' ? node.folder : null, node.amount);
      ends.set(node, values);
    }
    return values;
  }
  const sweepW = new Float64Array(maxN);
  const sweepL = new Float64Array(maxN);
  const sweepC = new Float64Array(maxN);

  // out[i] = sum of the opponent's reach over hands that share no card with i.
  function compatible(pl, opp, out) {
    const other = hands[1 - pl];
    const n = size[1 - pl];
    cardSum.fill(0);
    let total = 0;
    for (let j = 0; j < n; j += 1) {
      const reach = opp[j];
      if (reach === 0) continue;
      total += reach;
      cardSum[other.c1[j]] += reach;
      cardSum[other.c2[j]] += reach;
    }
    const mine = hands[pl];
    const twin = same[pl];
    for (let i = 0; i < size[pl]; i += 1) {
      const t = twin[i];
      out[i] = total - cardSum[mine.c1[i]] - cardSum[mine.c2[i]] + (t >= 0 ? opp[t] : 0);
    }
  }

  function foldValue(node, pl, opp, out) {
    compatible(pl, opp, out);
    const amount = general ? endOf(node).u[pl] : node.folder === pl ? -node.amount : node.amount;
    for (let i = 0; i < size[pl]; i += 1) out[i] *= amount;
  }

  function showdownValue(node, pl, opp, out, dealt) {
    if (general) { generalShowdown(node, pl, opp, out, dealt); return; }
    const table = strengthsFor(dealt);
    const mine = hands[pl];
    const other = hands[1 - pl];
    const { strength: sMine, order: oMine } = table[pl];
    const { strength: sOther, order: oOther } = table[1 - pl];
    const n = size[pl];
    const m = size[1 - pl];
    const amount = node.amount;
    cardSum.fill(0);
    let sum = 0;
    let j = 0;
    for (let k = 0; k < n; k += 1) {
      const i = oMine[k];
      const s = sMine[i];
      while (j < m && sOther[oOther[j]] < s) {
        const o = oOther[j];
        const reach = opp[o];
        if (reach !== 0) { sum += reach; cardSum[other.c1[o]] += reach; cardSum[other.c2[o]] += reach; }
        j += 1;
      }
      out[i] = amount * (sum - cardSum[mine.c1[i]] - cardSum[mine.c2[i]]);
    }
    cardSum.fill(0);
    sum = 0;
    j = m - 1;
    for (let k = n - 1; k >= 0; k -= 1) {
      const i = oMine[k];
      const s = sMine[i];
      while (j >= 0 && sOther[oOther[j]] > s) {
        const o = oOther[j];
        const reach = opp[o];
        if (reach !== 0) { sum += reach; cardSum[other.c1[o]] += reach; cardSum[other.c2[o]] += reach; }
        j -= 1;
      }
      out[i] -= amount * (sum - cardSum[mine.c1[i]] - cardSum[mine.c2[i]]);
    }
  }

  // A general utility's showdown, as kernel.js computes it: the reach of the hands each hand beats (W) and of those it
  // loses to (L), in the sweeps above; then win W + lose L, and a tie its share of the rest of the compatible reach.
  function generalShowdown(node, pl, opp, out, dealt) {
    const { win: wins, lose: loses, tie: ties } = endOf(node);
    const win = wins[pl];
    const lose = loses[pl];
    const tie = ties[pl];
    const table = strengthsFor(dealt);
    const mine = hands[pl];
    const other = hands[1 - pl];
    const { strength: sMine, order: oMine } = table[pl];
    const { strength: sOther, order: oOther } = table[1 - pl];
    const n = size[pl];
    const m = size[1 - pl];
    const W = tie === 0 ? out : sweepW;
    cardSum.fill(0);
    let sum = 0;
    let j = 0;
    for (let k = 0; k < n; k += 1) {
      const i = oMine[k];
      const s = sMine[i];
      while (j < m && sOther[oOther[j]] < s) {
        const o = oOther[j];
        const reach = opp[o];
        if (reach !== 0) { sum += reach; cardSum[other.c1[o]] += reach; cardSum[other.c2[o]] += reach; }
        j += 1;
      }
      const beaten = sum - cardSum[mine.c1[i]] - cardSum[mine.c2[i]];
      W[i] = tie === 0 ? win * beaten : beaten;
    }
    cardSum.fill(0);
    sum = 0;
    j = m - 1;
    for (let k = n - 1; k >= 0; k -= 1) {
      const i = oMine[k];
      const s = sMine[i];
      while (j >= 0 && sOther[oOther[j]] > s) {
        const o = oOther[j];
        const reach = opp[o];
        if (reach !== 0) { sum += reach; cardSum[other.c1[o]] += reach; cardSum[other.c2[o]] += reach; }
        j -= 1;
      }
      const beating = sum - cardSum[mine.c1[i]] - cardSum[mine.c2[i]];
      if (tie === 0) out[i] += lose * beating;
      else sweepL[i] = beating;
    }
    if (tie === 0) return;
    compatible(pl, opp, sweepC);
    for (let i = 0; i < n; i += 1) {
      out[i] = win * sweepW[i];
      out[i] += lose * sweepL[i];
      out[i] += tie * (sweepC[i] - sweepW[i] - sweepL[i]);
    }
  }

  // Current strategy by regret matching, written as sigma[a * n + i].
  function matchRegrets(node, sigma) {
    const n = size[node.player];
    const actions = node.actions.length;
    const regret = node.regret;
    for (let i = 0; i < n; i += 1) {
      let positive = 0;
      for (let a = 0; a < actions; a += 1) { const r = regret[a * n + i]; if (r > 0) positive += r; }
      if (positive > 0) {
        for (let a = 0; a < actions; a += 1) { const r = regret[a * n + i]; sigma[a * n + i] = r > 0 ? r / positive : 0; }
      } else {
        const uniform = 1 / actions;
        for (let a = 0; a < actions; a += 1) sigma[a * n + i] = uniform;
      }
    }
  }

  /**
   * The average strategy of a node as an array [a * n + i]. A hand that never
   * reached the node has no average: it gets its current regret-matched
   * strategy instead, which is trained at every node whatever the hand's own
   * reach (and is uniform only when no action has positive regret). A locked
   * node's is the strategy it was given, to the bit.
   */
  function averageStrategy(node, out = new Float64Array(node.actions.length * size[node.player])) {
    if (node.lock) { out.set(node.lock); return out; }
    const n = size[node.player];
    const actions = node.actions.length;
    const sum = node.sum;
    const regret = node.regret;
    for (let i = 0; i < n; i += 1) {
      let total = 0;
      for (let a = 0; a < actions; a += 1) total += sum[a * n + i];
      if (total > 0) { for (let a = 0; a < actions; a += 1) out[a * n + i] = sum[a * n + i] / total; continue; }
      let positive = 0;
      for (let a = 0; a < actions; a += 1) { const r = regret[a * n + i]; if (r > 0) positive += r; }
      for (let a = 0; a < actions; a += 1) {
        const r = regret[a * n + i];
        out[a * n + i] = positive > 0 ? (r > 0 ? r / positive : 0) : 1 / actions;
      }
    }
    return out;
  }

  const sigmaPool = [];
  function sigmaScratch(depth, length) {
    const have = sigmaPool[depth];
    if (have && have.length >= length) return have;
    return (sigmaPool[depth] = new Float64Array(length));
  }

  let iteration = 0;
  let positiveDiscount = 0;
  let sumDiscount = 0;

  // mode: 0 = DCFR update, 1 = best response of `pl` to the average strategy,
  // 2 = both players on their average strategy (values only), 3 = mode 1 that leaves the response behind as the average
  // strategy of pl's decisions (bestResponse). A locked node is on its strategy in every mode, and nothing is written there.
  function walk(node, pl, opp, out, depth, dealt, mode) {
    if (node.type === 'fold') { foldValue(node, pl, opp, out); return; }
    if (node.type === 'showdown') { showdownValue(node, pl, opp, out, dealt); return; }
    const n = size[pl];
    const m = size[1 - pl];
    if (node.type === 'chance') {
      const child = scratch(depth, 0);
      const reach = scratch(depth, 1);
      out.fill(0, 0, n);
      // Cards left for the dealer once both players hold two.
      const scale = 1 / (52 - rootBoardSize - dealt.length - 4);
      for (let k = 0; k < node.children.length; k += 1) {
        const card = node.cards[k];
        for (let j = 0; j < m; j += 1) reach[j] = opp[j];
        const blockedOpp = withCard[1 - pl][card];
        for (let b = 0; b < blockedOpp.length; b += 1) reach[blockedOpp[b]] = 0;
        dealt.push(card);
        walk(node.children[k], pl, reach, child, depth + 1, dealt, mode);
        dealt.pop();
        const blockedMine = withCard[pl][card];
        for (let b = 0; b < blockedMine.length; b += 1) child[blockedMine[b]] = 0;
        for (let i = 0; i < n; i += 1) out[i] += child[i];
      }
      for (let i = 0; i < n; i += 1) out[i] *= scale;
      return;
    }
    const actions = node.actions.length;
    const locked = Boolean(node.lock);
    if (node.player === pl) {
      const values = sigmaScratch(depth, actions * n * 2);
      const sigma = values.subarray(actions * n, actions * n * 2);
      if (locked || mode === 2) averageStrategy(node, sigma); else if (mode === 0) matchRegrets(node, sigma);
      const child = scratch(depth, 0);
      for (let a = 0; a < actions; a += 1) {
        walk(node.children[a], pl, opp, child, depth + 1, dealt, mode);
        values.set(child.subarray(0, n), a * n);
      }
      if (!locked && (mode === 1 || mode === 3)) {
        if (mode === 3) { node.regret.fill(0); node.sum.fill(0); }
        for (let i = 0; i < n; i += 1) {
          let best = -Infinity;
          let first = 0; // the first action of the best value
          for (let a = 0; a < actions; a += 1) { const v = values[a * n + i]; if (v > best) { best = v; first = a; } }
          out[i] = best;
          if (mode === 3) node.sum[first * n + i] = 1;
        }
        return;
      }
      for (let i = 0; i < n; i += 1) {
        let value = 0;
        for (let a = 0; a < actions; a += 1) value += sigma[a * n + i] * values[a * n + i];
        out[i] = value;
      }
      if (mode === 0 && !locked) {
        const regret = node.regret;
        for (let a = 0; a < actions; a += 1) {
          for (let i = 0; i < n; i += 1) {
            const at = a * n + i;
            const before = regret[at];
            regret[at] = before * (before > 0 ? positiveDiscount : NEGATIVE_DISCOUNT) + values[at] - out[i];
          }
        }
      }
      return;
    }
    // The opponent acts: its strategy splits its reach between the children.
    const sigma = sigmaScratch(depth, actions * m);
    if (mode === 0 && !locked) matchRegrets(node, sigma); else averageStrategy(node, sigma);
    const reach = scratch(depth, 1);
    const child = scratch(depth, 0);
    out.fill(0, 0, n);
    for (let a = 0; a < actions; a += 1) {
      for (let j = 0; j < m; j += 1) reach[j] = opp[j] * sigma[a * m + j];
      walk(node.children[a], pl, reach, child, depth + 1, dealt, mode);
      for (let i = 0; i < n; i += 1) out[i] += child[i];
    }
    if (mode === 0 && !locked) {
      const sum = node.sum;
      for (let a = 0; a < actions; a += 1) {
        for (let j = 0; j < m; j += 1) {
          const at = a * m + j;
          sum[at] = sum[at] * sumDiscount + opp[j] * sigma[at];
        }
      }
    }
  }

  const rootOut = [new Float64Array(size[0]), new Float64Array(size[1])];
  const rootReach = [Float64Array.from(hands[0].weight), Float64Array.from(hands[1].weight)];

  // The card-sum shortcut above subtracts nearly equal numbers, and its rounding residue would pass for a deal that
  // does not exist: the pair mass is summed pair by pair.
  const pairs = pairMass(hands);
  if (!(pairs > 0) || !Number.isFinite(pairs)) throw coded('SOLVER_RANGE_EMPTY', 'the two ranges cannot be dealt together');

  if (locks !== null) {
    checkBlocking(hands, pairs);
    const decisions = new Set(tree.decisions);
    if (locks.size === 0) throw coded('SOLVER_SPEC_INVALID', 'no decision is locked');
    for (const [node, strategy] of locks) {
      if (!decisions.has(node)) throw coded('SOLVER_SPEC_INVALID', 'a lock is not on a decision of the tree');
      checkStrategy(strategy, node.actions.length, size[node.player]);
    }
    for (const [node, strategy] of locks) node.lock = strategy;
  }

  /**
   * `compatible`, exact where it matters: a result that is tiny next to the
   * total (`below` of it or less) is recomputed by direct summation, so that
   * "no opponent hand is possible" is an exact zero and a small positive reach
   * stays positive. A caller that holds a share of the result against a least
   * one asks for a higher `below` (solution.js SHARE_SUMMED_BELOW).
   */
  function compatibleExact(pl, opp, out, below = 1e-9) {
    compatible(pl, opp, out);
    const other = hands[1 - pl];
    const m = size[1 - pl];
    let total = 0;
    for (let j = 0; j < m; j += 1) total += opp[j];
    if (!(total > 0)) { out.fill(0, 0, size[pl]); return out; }
    const floor = total * below;
    for (let i = 0; i < size[pl]; i += 1) {
      if (out[i] > floor) continue;
      const a = hands[pl].c1[i];
      const b = hands[pl].c2[i];
      let sum = 0;
      for (let j = 0; j < m; j += 1) {
        if (opp[j] > 0 && other.c1[j] !== a && other.c1[j] !== b && other.c2[j] !== a && other.c2[j] !== b) sum += opp[j];
      }
      out[i] = sum;
    }
    return out;
  }

  function iterate() {
    const previous = iteration;
    iteration += 1;
    const power = previous ** ALPHA;
    positiveDiscount = power / (power + 1);
    sumDiscount = (previous / (previous + 1)) ** GAMMA;
    for (let pl = 0; pl < 2; pl += 1) walk(tree.root, pl, rootReach[1 - pl], rootOut[pl], 0, [], 0);
    return iteration;
  }

  function valueOf(pl, mode) {
    walk(tree.root, pl, rootReach[1 - pl], rootOut[pl], 0, [], mode);
    let total = 0;
    for (let i = 0; i < size[pl]; i += 1) total += rootOut[pl][i] * rootReach[pl][i];
    return total / pairs;
  }

  /**
   * How far the average strategies are from equilibrium: the mean of what each
   * player could gain by best-responding, in big blinds per hand. With locks,
   * of the game they leave: a player cannot gain by leaving a locked strategy.
   */
  function exploitability() {
    if (general) {
      // What each player could gain by best-responding (kernel-split.js exploitabilitySteps, in the same order).
      const gains = [];
      for (let pl = 0; pl < 2; pl += 1) {
        const best = valueOf(pl, 1);
        const value = valueOf(pl, 2);
        const gain = best - value;
        if (!Number.isFinite(gain) || gain < -1e-9 * (1 + Math.abs(best) + Math.abs(value))) throw coded('SOLVER_INTERNAL', 'a best-response gain is not a non-negative number');
        gains.push(Math.max(0, gain));
      }
      return { gains };
    }
    const first = valueOf(0, 1);
    const second = valueOf(1, 1);
    const gap = (first + second) / 2;
    // A best response cannot do worse than the strategy it responds to: both values come from the same strategies in
    // double precision, so anything beyond summation rounding, or a value that is not a number, is a defect.
    if (!Number.isFinite(gap) || gap < -1e-9 * (1 + Math.abs(first) + Math.abs(second))) throw coded('SOLVER_INTERNAL', 'exploitability is not a non-negative number');
    return Math.max(0, gap);
  }

  /**
   * The exact best response of player `pl` to an opponent whose every decision is locked, in one traversal: its value
   * (bb per pair). What `pl` plays is left as the average strategy of its decisions, one action a hand (the first of
   * those of the same value), and nothing is left to gain (exploitability). A hand that cannot be at a decision has a
   * row there too, which says nothing. `decisions` are those whose locks are checked: the tree's, unless the solver was
   * made without them (it then reads the arrays its nodes hold, as the solver lab's job does) and is told them here.
   */
  function bestResponse(pl, decisions = tree.decisions) {
    if (general) throw coded('SOLVER_SPEC_INVALID', 'an exact best response is of chip EV only');
    if (!decisions.every((node) => Boolean(node.lock) === (node.player !== pl))) {
      throw coded('SOLVER_SPEC_INVALID', 'a best response needs every decision of the opponent locked, and none of the player');
    }
    return valueOf(pl, 3);
  }

  /** Value of the game for player p under the average strategies (bb, zero-sum). */
  function gameValue(pl) {
    return valueOf(pl, 2);
  }

  /**
   * Counterfactual values of player `pl`'s hands at `node` as a new array, with
   * both players on their average strategies below it (see averageStrategy for
   * a hand that never reached a node). `opp` is the opponent's reach at the
   * node (dealt cards already zeroed) and `dealt` the cards dealt since the
   * root. Divide by `compatibleExact(pl, opp)` for a value per hand.
   */
  function valuesAt(node, pl, opp, dealt) {
    const out = new Float64Array(size[pl]);
    walk(node, pl, opp, out, 0, [...dealt], 2);
    return out;
  }

  // `utility` says which game the values are of (null: chip EV), for what reads them (solution.js).
  return { size, iterate, exploitability, bestResponse, gameValue, valuesAt, averageStrategy, compatible, compatibleExact,
    get iteration() { return iteration; }, pairs, utility };
}
