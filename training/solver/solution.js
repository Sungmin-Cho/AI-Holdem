// Reading a solved spot (pure): what the average strategies say at one node.
// A path is an array of action indexes (numbers) and dealt cards (strings such
// as "7h"). Everything is computed at query time from the solver's strategy
// sums and returned as plain owned values.
//
// A value here is a comparison inside one solve: both players follow the
// solve's average strategies from the node on. It carries no error bound; the
// solve's exploitability is a range-wide number and is reported separately.
//
// A tournament spot (icm-table.js) is valued in prize-equivalent big blinds: an action's value is what it is worth to
// the player against folding now, and a gap is a share of what the pot is worth to the player now (icmModel potValue),
// where chip EV has the pot itself.
import { HAND_CLASSES, cardInt, cardStr, scoreCards } from '../../shared/poker-eval.js';
import { handCards, handIndex } from './ranges.js';
import { icmKey } from './icm-table.js';
import { classMixValues, rangeCategories } from './views.js';

export const SOLUTION_LIMITS = Object.freeze({
  maxPath: 24,
  // An action the whole range takes less often than this leads to opponent
  // decisions the solve hardly trained: its value is not reported. A display
  // rule, not a guarantee about everything below a more frequent action.
  supportShare: 0.005,
  // A line that happens less often than this, on the board it is played on,
  // has no trained strategy to show.
  reachShare: 0.001,
  // A hand that can meet less than this share of the opponent's reach has no
  // well-conditioned value.
  facingShare: 1e-9,
  maxSampleTries: 256,
});
// Display bands for the gap between two actions, as shares of the pot at the
// decision. They colour the screen; they are not error bounds.
export const DISPLAY_BANDS = Object.freeze({ close: 0.01, clear: 0.05 });
// A solve further than this from equilibrium (share of the starting pot) is shown as unfinished, without bands.
export const CONVERGED_SHARE = 0.005;
/**
 * A share that is exactly the least one (supportShare, reachShare) counts, on whichever side of it rounding leaves it. A share
 * here is one sum of reach x (opponent reach a hand can meet) over another, over at most n = 1,326 hands a side. u = 2^-53.
 * What a hand can meet is either summed hand by hand (off by (m - 1) u of itself, m the opponent's hands), or is what is left
 * of the sum over the opponent's whole reach R after the hands that hold its two cards are taken out (cfr.js `compatible`),
 * off by at most (m + 103) u R: the total, the two per-card sums of at most 51 hands, the twin and the three subtractions. The
 * latter is taken only when it is more than SHARE_SUMMED_BELOW of R, so either is off by at most (m + 103) x 1,000 u = 1.6e-10
 * of itself. The reach of a hand (a weight times the strategy entries of its path) and the n additions of a sum add about
 * 2e-13. A share is one sum over another: 3.3e-10 at most, and SHARE_ROUNDING is allowed.
 */
const SHARE_ROUNDING = 1e-9;
const SHARE_SUMMED_BELOW = 1e-3;
export const atLeast = (share, least, rounding = SHARE_ROUNDING) => share >= least * (1 - rounding);

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
const round = (value, digits) => { const k = 10 ** digits; return Math.round(value * k) / k; };

// The rules of a path: which child each step leads to. SOLVER_PATH_INVALID for a step that leads nowhere.
function checkPath(path) {
  if (!Array.isArray(path) || path.length > SOLUTION_LIMITS.maxPath) throw coded('SOLVER_PATH_INVALID', 'path');
}
function childIndex(node, step) {
  if (node.type === 'decision') {
    if (!Number.isInteger(step) || step < 0 || step >= node.actions.length) throw coded('SOLVER_PATH_INVALID', 'action index');
    return step;
  }
  if (node.type !== 'chance') throw coded('SOLVER_PATH_INVALID', 'the path continues past the end of the hand');
  const card = typeof step === 'string' ? cardInt(step) : -1;
  const index = node.cards.indexOf(card);
  if (card < 0 || index < 0) throw coded('SOLVER_PATH_INVALID', 'dealt card');
  return index;
}

/** The node a path leads to, by the tree alone: no strategy is read. */
export function nodeAt(tree, path) {
  checkPath(path);
  let node = tree.root;
  for (const step of path) node = node.children[childIndex(node, step)];
  return node;
}

/**
 * The answers about one solve. With locked decisions (locks.js; a node's `lock`), a hand its own strategy never brings to
 * a locked node has no strategy to show there, and no question is asked at such a node. For those solves:
 *   exact   the player whose decisions are an exact best response to an opponent locked everywhere: every action of a
 *           reached node of theirs has its value, however seldom it is taken (the opponent's reply does not depend on it)
 *   asked   the players a question may be about when none is named (those with a decision of their own left)
 */
export function createSolution({ spec, tree, solver, hands, structure = null, exact = null, asked = [0, 1], utility = null }) {
  // A tournament spot is answered with its own model and no other (the values below would be chip EV, or another game's,
  // otherwise): the model's key is the spec's game.
  if (spec.utility === undefined ? utility !== null : utility?.key !== icmKey(spec)) throw coded('SOLVER_INTERNAL', 'a tournament spot is answered with its ICM model');
  // ... from a solver that values the same game: the values it reads (valuesAt) are the solver's, the rest the model's.
  if ((solver.utility ?? null) !== utility) throw coded('SOLVER_INTERNAL', 'the solver values another game');
  const size = solver.size;
  const rootBoard = spec.board.map((card) => cardInt(card));
  const opponentActs = new Map();
  // Whether the opponent of `p` still has a decision somewhere below a node. A tree made as it is read (kernel-tree.js
  // lazyTree) gives it by template, without walking the tree.
  function opponentDecides(node, p) {
    if (node.type !== 'decision' && node.type !== 'chance') return false;
    if (structure) return structure.opponentDecides(node, p);
    let memo = opponentActs.get(node);
    if (!memo) opponentActs.set(node, memo = [null, null]);
    if (memo[p] === null) memo[p] = (node.type === 'decision' && node.player !== p) || node.children.some((child) => opponentDecides(child, p));
    return memo[p];
  }
  // The most decisions one player can meet between the root and the end of a hand (by template for a lazy tree).
  const deepest = [0, 1].map((p) => {
    if (structure) return structure.deepest(p);
    const depth = (node) => (node.type === 'decision' || node.type === 'chance'
      ? (node.type === 'decision' && node.player === p ? 1 : 0) + Math.max(...node.children.map(depth)) : 0);
    return Math.max(1, depth(tree.root));
  });

  /** Follows a path: the node, both reaches, both ranges with only the dealt cards removed, and those cards. */
  function locate(path) {
    checkPath(path);
    const reach = [Float64Array.from(hands[0].weight), Float64Array.from(hands[1].weight)];
    const dealtRange = [Float64Array.from(hands[0].weight), Float64Array.from(hands[1].weight)];
    const dealt = [];
    let node = tree.root;
    for (const step of path) {
      const index = childIndex(node, step);
      if (node.type === 'decision') {
        const n = size[node.player];
        const average = solver.averageStrategy(node);
        const mine = reach[node.player];
        for (let i = 0; i < n; i += 1) mine[i] *= average[step * n + i];
      } else {
        const card = node.cards[index];
        for (let p = 0; p < 2; p += 1) {
          for (let i = 0; i < size[p]; i += 1) {
            if (hands[p].c1[i] === card || hands[p].c2[i] === card) { reach[p][i] = 0; dealtRange[p][i] = 0; }
          }
        }
        dealt.push(card);
      }
      node = node.children[index];
    }
    return { node, reach, dealtRange, dealt };
  }

  const boardOf = (dealt) => [...spec.board, ...dealt.map((card) => cardStr(card))];
  const mass = (p, mine, facing) => { let total = 0; for (let i = 0; i < size[p]; i += 1) total += mine[i] * facing[i]; return total; };

  /** Per-hand numbers of the acting player at a decision node. */
  function decisionNumbers({ node, reach, dealtRange, dealt }) {
    const p = node.player;
    const n = size[p];
    const actions = node.actions.length;
    const average = solver.averageStrategy(node);
    // Opponent reach each hand can meet, exact at zero.
    const facing = solver.compatibleExact(p, reach[1 - p], new Float64Array(n));
    let opposing = 0;
    for (let j = 0; j < size[1 - p]; j += 1) opposing += reach[1 - p][j];
    // A hand can be held here when it has none of the cards dealt since the root and meets some opponent hand. Its
    // values are well-conditioned only when that meeting is more than a sliver of the opponent's reach.
    const held = (i) => facing[i] > 0 && !dealt.includes(hands[p].c1[i]) && !dealt.includes(hands[p].c2[i]);
    const possible = (i) => held(i) && facing[i] > SOLUTION_LIMITS.facingShare * opposing;
    // A hand's share of the acting range here: its own reach times the opponent reach it can meet. Every pair of
    // hands that can be dealt counts, the same pairs the opponent's side of the node is drawn from.
    const weight = new Float64Array(n);
    let total = 0;
    for (let i = 0; i < n; i += 1) { if (held(i)) { weight[i] = reach[p][i] * facing[i]; total += weight[i]; } }
    // How often this line is played on this board: the deals that reach the node among the deals the board allows.
    const allowed = mass(p, dealtRange[p], solver.compatibleExact(p, dealtRange[1 - p], new Float64Array(n)));
    const lineShare = allowed > 0 ? total / allowed : 0;
    const overall = new Float64Array(actions);
    if (total > 0) {
      for (let a = 0; a < actions; a += 1) {
        let sum = 0;
        for (let i = 0; i < n; i += 1) sum += weight[i] * average[a * n + i];
        overall[a] = sum / total;
      }
    }
    // The two least shares (of the line, of an action) are held against the same sums, made again with what a hand meets
    // summed by itself where little of the opponent's reach is left to it. Only what is decided is read from these: the
    // shares and weights shown, and those a lock is filled by, are the ones above.
    const meets = (opp) => solver.compatibleExact(p, opp, new Float64Array(n), SHARE_SUMMED_BELOW);
    const meeting = meets(reach[1 - p]);
    const taken = new Float64Array(actions);
    let there = 0;
    for (let i = 0; i < n; i += 1) {
      if (!held(i)) continue;
      const mine = reach[p][i] * meeting[i];
      there += mine;
      for (let a = 0; a < actions; a += 1) taken[a] += mine * average[a * n + i];
    }
    const dealable = mass(p, dealtRange[p], meets(dealtRange[1 - p]));
    const reached = atLeast(dealable > 0 ? there / dealable : 0, SOLUTION_LIMITS.reachShare);
    const often = (a) => there > 0 && atLeast(taken[a] / there, SOLUTION_LIMITS.supportShare);
    // An action is comparable when the range takes it often enough for the opponent's reply to have been trained,
    // or when the opponent has nothing left to decide below it (a fold, a call that ends the betting). Every action is
    // when that reply was given to the solve and the player's own play below is the best there is (`exact`).
    const supported = node.children.map((child, a) => reached && (p === exact || often(a) || !opponentDecides(child, p)));
    const values = node.children.map((child, a) => (supported[a] ? solver.valuesAt(child, p, reach[1 - p], dealt) : null));
    // Chips expected from here on: the zero-sum value is centred on half the starting pot and counts what the player
    // already put in as lost, so both are added back. Folding is exactly 0 at every node. With ICM, what folding now is
    // worth is taken away instead (it is what chip EV adds back, with the sign turned).
    const offset = utility === null ? spec.pot / 2 + node.commit[p] : -utility.foldValue(p, node.commit);
    const folds = node.children.map((child) => child.type === 'fold' && child.folder === p);
    const ev = (a, i) => (!values[a] || !possible(i) ? null : folds[a] ? 0 : values[a][i] / facing[i] + offset);
    return { p, n, actions, average, facing, weight, total, lineShare, reached, overall, supported, possible, ev, offset, locked: Boolean(node.lock) };
  }

  function handNumbers(numbers, reach, i) {
    const { p, n, actions, average, reached, possible, ev } = numbers;
    const cards = handCards(hands[p], i);
    if (!reached || !possible(i)) return { cards, reached: false };
    // What a lock says of a hand that its player never brings here fills a row: nobody plays it.
    if (numbers.locked && reach[p][i] === 0) return { cards, reached: false };
    const evs = [];
    const freq = [];
    for (let a = 0; a < actions; a += 1) {
      const value = ev(a, i);
      evs.push(value === null ? null : round(value, 3));
      freq.push(round(average[a * n + i], 4));
    }
    // `reach` is how much of the hand its own strategy brings here; a hand it never brings here still has values and
    // a mix (its trained strategy, see the solver's averageStrategy).
    return { cards, reached: true, reach: round(reach[p][i], 4), freq, ev: evs };
  }

  // ---- a hand outside the range -------------------------------------------------------------------------------
  // The solve holds no strategy for it, so its value is a hypothetical: the opponent keeps its average strategy
  // (which never accounted for this hand) and the hand takes its best action at every later decision.
  // The opponent's reach the hand can meet, and whether that is more than a sliver of it.
  function meeting(at, [a1, a2]) {
    const q = 1 - at.node.player;
    const other = hands[q];
    let facing = 0;
    let opposing = 0;
    for (let j = 0; j < size[q]; j += 1) {
      opposing += at.reach[q][j];
      if (other.c1[j] !== a1 && other.c1[j] !== a2 && other.c2[j] !== a1 && other.c2[j] !== a2) facing += at.reach[q][j];
    }
    return { facing, possible: facing > SOLUTION_LIMITS.facingShare * opposing };
  }

  function outsideNumbers(at, cards) {
    const p = at.node.player;
    // A solve whose answers come from the kernel's workers (kernel-view.js) is asked of them: the whole tree below the node
    // is not read here. The same sums are made there (kernel.js), of the same storage.
    if (solver.outsideValues) {
      const { possible } = meeting(at, cards);
      return { possible, ev: (child, folds, offset) => (folds ? 0
        : solver.outsideValues(at.node, p, cards, at.reach[1 - p])[at.node.children.indexOf(child)] / meeting(at, cards).facing + offset) };
    }
    const m = size[1 - p];
    const other = hands[1 - p];
    const [a1, a2] = cards;
    const strength = new Map();
    const theirs = (dealt) => {
      const key = dealt.join(',');
      let scores = strength.get(key);
      if (!scores) {
        const full = [...rootBoard, ...dealt];
        scores = new Int32Array(m);
        for (let j = 0; j < m; j += 1) scores[j] = full.includes(other.c1[j]) || full.includes(other.c2[j]) ? -1 : scoreCards([other.c1[j], other.c2[j], ...full]);
        strength.set(key, scores);
      }
      return scores;
    };
    const meets = (j) => other.c1[j] !== a1 && other.c1[j] !== a2 && other.c2[j] !== a1 && other.c2[j] !== a2;
    const value = (node, opp, dealt) => {
      if (node.type === 'fold') {
        let total = 0;
        for (let j = 0; j < m; j += 1) if (opp[j] > 0 && meets(j)) total += opp[j];
        if (utility !== null) return utility.terminal('fold', node.folder, node.amount).u[p] * total;
        return (node.folder === p ? -node.amount : node.amount) * total;
      }
      if (node.type === 'showdown') {
        const scores = theirs(dealt);
        const mine = scoreCards([a1, a2, ...rootBoard, ...dealt]);
        let total = 0;
        if (utility !== null) {
          const { win, lose, tie } = utility.terminal('showdown', null, node.amount);
          for (let j = 0; j < m; j += 1) if (opp[j] > 0 && meets(j)) total += opp[j] * (mine > scores[j] ? win[p] : mine < scores[j] ? lose[p] : tie[p]);
          return total;
        }
        for (let j = 0; j < m; j += 1) if (opp[j] > 0 && meets(j)) total += opp[j] * Math.sign(mine - scores[j]);
        return node.amount * total;
      }
      if (node.type === 'chance') {
        let total = 0;
        node.cards.forEach((card, k) => {
          if (card === a1 || card === a2) return;
          const next = Float64Array.from(opp);
          for (let j = 0; j < m; j += 1) if (other.c1[j] === card || other.c2[j] === card) next[j] = 0;
          total += value(node.children[k], next, [...dealt, card]);
        });
        return total / (52 - rootBoard.length - dealt.length - 4);
      }
      if (node.player === p) return Math.max(...node.children.map((child) => value(child, opp, dealt)));
      const sigma = solver.averageStrategy(node);
      let total = 0;
      node.children.forEach((child, a) => {
        const next = new Float64Array(m);
        for (let j = 0; j < m; j += 1) next[j] = opp[j] * sigma[a * m + j];
        total += value(child, next, dealt);
      });
      return total;
    };
    const { facing, possible } = meeting(at, cards);
    return { possible, ev: (child, folds, offset) => (folds ? 0 : value(child, at.reach[1 - p], at.dealt) / facing + offset) };
  }

  function nodeView(at, options) { return viewParts(at, options).view; }
  // The node as an answer says it (`view`), and at a decision the numbers it was read from.
  function viewParts(at, { side = null, hand = null, detail = null } = {}) {
    const base = { board: boardOf(at.dealt) };
    if (at.node.type === 'chance') return { view: { ...base, kind: 'chance', street: at.node.street, cards: at.node.cards.map((card) => cardStr(card)) }, numbers: null };
    if (at.node.type !== 'decision') return { view: { ...base, kind: at.node.type }, numbers: null };
    const numbers = decisionNumbers(at);
    const { p, n, actions, average, weight, total, reached, overall, supported, possible, ev } = numbers;
    const out = {
      ...base,
      kind: 'decision',
      street: at.node.street,
      player: p,
      pot: at.node.pot,
      toCall: at.node.toCall,
      commit: [...at.node.commit],
      // What both players had in when this street began: amounts on screen are read from there.
      base: at.node.base,
      actions: at.node.actions.map((action, a) => ({ kind: action.kind, to: action.to, supported: supported[a] })),
      reached,
      lineShare: round(numbers.lineShare, 6),
      overall: reached ? [...overall].map((x) => round(x, 4)) : null,
      classes: [],
      opponent: [],
      ...(numbers.locked ? { locked: true } : {}),
    };
    if (reached) {
      const byClass = new Map();
      for (let i = 0; i < n; i += 1) {
        if (!(weight[i] > 0)) continue;
        let row = byClass.get(hands[p].cls[i]);
        if (!row) byClass.set(hands[p].cls[i], row = { combos: 0, weight: 0, valued: 0, freq: new Float64Array(actions), ev: new Float64Array(actions) });
        row.combos += at.reach[p][i];
        row.weight += weight[i];
        for (let a = 0; a < actions; a += 1) row.freq[a] += weight[i] * average[a * n + i];
        // Values are averaged over the hands that have one; a missing value is never counted as zero.
        if (possible(i)) {
          row.valued += weight[i];
          for (let a = 0; a < actions; a += 1) if (supported[a]) row.ev[a] += weight[i] * ev(a, i);
        }
      }
      out.classes = [...byClass.entries()].sort((x, y) => x[0] - y[0]).map(([k, row]) => ({
        cls: HAND_CLASSES[k],
        combos: round(row.combos, 3),
        share: round(row.weight / total, 6),
        freq: [...row.freq].map((x) => round(x / row.weight, 4)),
        ev: [...row.ev].map((x, a) => (supported[a] && row.valued > 0 ? round(x / row.valued, 3) : null)),
      }));
      // The opponent's range as the acting range meets it: each hand's reach times the acting reach it can face.
      const q = 1 - p;
      const meeting = solver.compatibleExact(q, at.reach[p], new Float64Array(size[q]));
      const opponent = new Map();
      let sum = 0;
      for (let j = 0; j < size[q]; j += 1) {
        const joint = at.reach[q][j] * meeting[j];
        if (!(joint > 0)) continue;
        sum += joint;
        opponent.set(hands[q].cls[j], (opponent.get(hands[q].cls[j]) ?? 0) + joint);
      }
      out.opponent = [...opponent.entries()].sort((x, y) => x[0] - y[0]).map(([k, joint]) => ({ cls: HAND_CLASSES[k], share: round(joint / sum, 6) }));
    }
    if (hand !== null) {
      if (side !== p) throw coded('SOLVER_PATH_INVALID', 'the hand does not act at this node');
      const index = handIndex(hands[p], hand);
      if (index >= 0) out.hand = handNumbers(numbers, at.reach, index);
      else out.hand = outsideHand(at, numbers, hand);
    }
    if (detail !== null) {
      const k = HAND_CLASSES.indexOf(detail);
      if (k < 0) throw coded('SOLVER_PATH_INVALID', 'detail class');
      out.detail = [];
      for (let i = 0; i < n; i += 1) if (hands[p].cls[i] === k) out.detail.push(handNumbers(numbers, at.reach, i));
    }
    return { view: out, numbers };
  }

  /**
   * What the lab's views read of a node besides its strategy (#445 PR-D design 3–5), asked for by name and never part of
   * the node as `node` says it (`node` is that, byte for byte):
   *   extra    { classes: [{ cls, value }] the value of the mix each reached class plays, categories: { made, draws },
   *            potValue (a tournament spot's: what the pot is worth to the acting player at this node), and of the hands
   *            of `detail` and of `hand` the same, one by one }
   *   equity   what the equity of the node is computed from, once the answer stands (views.js equitySteps): the acting
   *            player, both reaches and the node's board, whether or not the line is shown (its reaches are its own); null
   *            where there is nothing to compute (not a decision)
   * Returns { node, extra (or null), equity (or null) }.
   */
  function nodeMore(path, { side = null, hand = null, detail = null, extra = false, equity = false } = {}) {
    const at = locate(path);
    const { view, numbers } = viewParts(at, { side, hand, detail });
    if (!numbers) return { node: view, extra: extra ? {} : null, equity: null };
    const { p, n } = numbers;
    const board = [...rootBoard, ...at.dealt];
    // The hands one by one: those of the detail's class, in its order, and the hand asked about when it is in the range.
    const listed = [];
    if (detail !== null) { const k = HAND_CLASSES.indexOf(detail); for (let i = 0; i < n; i += 1) if (hands[p].cls[i] === k) listed.push(i); }
    const own = hand !== null ? handIndex(hands[p], hand) : -1;
    const indexes = new Set([...listed, ...(own >= 0 ? [own] : [])]);
    let more = null;
    if (extra) {
      // (A line the strategy display leaves out — played too rarely to show — still has its reaches: its hands' categories
      // and equities are theirs. What a class's mix is worth needs values, which a line that rare does not have.)
      const mix = view.reached ? classMixValues(numbers, hands, { indexes }) : { classes: [], combos: new Map() };
      const kinds = rangeCategories(numbers, hands, board, { indexes });
      const one = (i) => ({ value: mix.combos.get(i) ?? null, ...(kinds.combos.get(i) ?? { made: null, draws: [] }) });
      more = { classes: mix.classes, categories: { made: kinds.made, draws: kinds.draws },
        ...(utility === null ? {} : { potValue: round(utility.potValue(p, at.node.commit), 6) }) };
      if (detail !== null) more.detail = listed.map(one);
      // A hand outside the range has nothing here: no mix of its own, and no category (the views say nothing of a hand the
      // spot's range does not hold, design 4). Its hypothetical values are the node's, as before.
      if (hand !== null) more.hand = own >= 0 ? one(own) : { value: null, made: null, draws: [] };
    }
    // The equity is the node's reaches' whatever the display does with the line (design 3.2: none only where no opponent hand
    // can be met).
    const input = equity ? { p, reach: [Float64Array.from(at.reach[0]), Float64Array.from(at.reach[1])], board, listed, own } : null;
    return { node: view, extra: more, equity: input };
  }

  function outsideHand(at, numbers, hand) {
    const cards = Array.isArray(hand) && hand.length === 2 ? hand.map((card) => cardInt(card)) : [];
    if (cards.length !== 2 || cards.some((card) => card < 0) || cards[0] === cards[1]) throw coded('SOLVER_PATH_INVALID', 'hand');
    const shown = [...hand];
    if (cards.some((card) => rootBoard.includes(card) || at.dealt.includes(card)) || !numbers.reached) return { cards: shown, outside: true, reached: false };
    const outside = outsideNumbers(at, cards);
    if (!outside.possible) return { cards: shown, outside: true, reached: false };
    const evs = at.node.children.map((child, a) => (numbers.supported[a]
      ? round(outside.ev(child, child.type === 'fold' && child.folder === numbers.p, numbers.offset), 3) : null));
    return { cards: shown, outside: true, reached: true, reach: 0, freq: null, ev: evs };
  }

  /**
   * What the solution says at a node.
   *   side, hand   a two-card hand of the acting player: its own mix and values
   *   detail       a hand class of the acting player: its combos one by one
   */
  function node(path, options = {}) {
    return nodeView(locate(path), options);
  }

  /**
   * One action of one hand against that hand's best supported action here.
   * `converged` says whether the solve is close enough to equilibrium for the
   * gap to be put in a display band.
   */
  function grade(path, { side, hand, action, converged = false }) {
    const at = locate(path);
    if (at.node.type !== 'decision' || at.node.player !== side) throw coded('SOLVER_PATH_INVALID', 'not a decision of that side');
    if (!Number.isInteger(action) || action < 0 || action >= at.node.actions.length) throw coded('SOLVER_PATH_INVALID', 'action index');
    if (at.node.lock) throw coded('SOLVER_PATH_INVALID', 'a locked decision is not graded');
    const numbers = decisionNumbers(at);
    const view = nodeView(at, { side, hand });
    const row = view.hand;
    const out = { node: view, action, comparable: false, reason: null, outside: row.outside === true };
    if (!view.reached) return { ...out, reason: 'line-not-reached' };
    if (!row.reached) return { ...out, reason: 'hand-not-possible' };
    if (!view.actions[action].supported) return { ...out, reason: 'action-not-supported' };
    // Compare unrounded values; a hand in the range reads them from the solve, one outside from its hypothetical.
    const index = row.outside ? -1 : handIndex(hands[side], hand);
    const outside = row.outside ? outsideNumbers(at, hand.map((card) => cardInt(card))) : null;
    const raw = at.node.children.map((child, a) => {
      if (!numbers.supported[a]) return null;
      return row.outside ? outside.ev(child, child.type === 'fold' && child.folder === side, numbers.offset) : numbers.ev(a, index);
    });
    let best = -Infinity;
    let bestAction = -1;
    let alternatives = 0;
    raw.forEach((value, a) => { if (value === null) return; alternatives += 1; if (value > best) { best = value; bestAction = a; } });
    const gap = Math.max(0, best - raw[action]);
    // Of what the pot is worth to this player here: the pot itself in chips, its value in prize-equivalent chips with ICM.
    const share = gap / (utility === null ? view.pot : utility.potValue(side, at.node.commit));
    // No band for a hypothetical hand, an unfinished solve, or a node where nothing else can be compared.
    const banded = converged && !row.outside && alternatives >= 2;
    // `exact` is the service's own (the trainer record keeps the unrounded share, banded as here; the tournament analysis makes
    // a loss of the whole prize pool of the unrounded gap): it never leaves the study service.
    return { ...out, comparable: true, best: round(best, 3), bestAction, alternatives, gap: round(gap, 3), gapShare: round(share, 4),
      band: !banded ? null : share <= DISPLAY_BANDS.close ? 'close' : share <= DISPLAY_BANDS.clear ? 'clear' : 'wide',
      frequency: row.freq ? row.freq[action] : null, exact: { gapShare: share, gap } };
  }

  /**
   * A training question: one decision of `side`, drawn the way decisions come
   * up when the solution plays itself. A pair of hands that can be dealt
   * together is drawn by weight, both players follow their average strategies
   * and the river comes from the cards neither holds. A hand played out that
   * way is kept with a probability proportional to the number of decisions
   * `side` met in it, and one of those is picked evenly: every visit of a
   * decision is then equally likely, however long its hand was.
   * `uniform()` returns numbers in [0, 1). Returns { side, hand, path,
   * history, node } with no strategy in `node`, or null when the tries ran out.
   * A locked decision is played through and not asked about.
   */
  function sampleQuestion(options) {
    const steps = questionSteps(options);
    for (let step = steps.next(); ; step = steps.next(solver.averageStrategy(step.value))) if (step.done) return step.value;
  }
  /**
   * sampleQuestion as a generator: it yields each decision whose average strategy it needs, and is given that strategy (as
   * solver.averageStrategy returns it) to go on. So a caller that fetches strategies one at a time (a flop solve's, from its
   * workers) draws the very question sampleQuestion draws from the same strategies and the same `uniform`, which is called
   * in the same order. Returns the question, or null when the tries ran out.
   */
  function* questionSteps({ side = null, uniform }) {
    const want = side === 0 || side === 1 ? side : asked.length === 1 ? asked[0] : (uniform() < 0.5 ? 0 : 1);
    for (let attempt = 0; attempt < SOLUTION_LIMITS.maxSampleTries; attempt += 1) {
      const pair = samplePair(uniform);
      const met = [];
      const path = [];
      const history = [];
      let node = tree.root;
      const dealt = [];
      while (node.type === 'decision' || node.type === 'chance') {
        if (node.type === 'chance') {
          const free = node.cards.filter((card) => !pair.cards.includes(card));
          const card = free[Math.min(free.length - 1, Math.floor(uniform() * free.length))];
          dealt.push(card);
          path.push(cardStr(card));
          history.push({ deal: cardStr(card) });
          node = node.children[node.cards.indexOf(card)];
          continue;
        }
        const p = node.player;
        if (p === want && !node.lock) met.push({ path: [...path], history: history.map((entry) => ({ ...entry })), node, dealt: [...dealt] });
        const n = size[p];
        const average = yield node;
        const index = pair.index[p];
        let pick = uniform();
        let a = 0;
        while (a < node.actions.length - 1 && (pick -= average[a * n + index]) >= 0) a += 1;
        path.push(a);
        history.push({ player: p, kind: node.actions[a].kind, to: node.actions[a].to });
        node = node.children[a];
      }
      if (!met.length || uniform() >= met.length / deepest[want]) continue;
      const chosen = met[Math.min(met.length - 1, Math.floor(uniform() * met.length))];
      return { side: want, hand: handCards(hands[want], pair.index[want]), path: chosen.path, history: chosen.history,
        node: { kind: 'decision', street: chosen.node.street, player: want, board: boardOf(chosen.dealt), pot: chosen.node.pot,
          toCall: chosen.node.toCall, commit: [...chosen.node.commit], base: chosen.node.base,
          actions: chosen.node.actions.map((action) => ({ kind: action.kind, to: action.to })) } };
    }
    return null;
  }

  // One pair of hands that share no card, drawn by the product of their weights.
  let cumulative = null;
  function samplePair(uniform) {
    if (!cumulative) {
      // Weight of each OOP hand times the IP weight it can meet (exact, pair by pair, once).
      cumulative = new Float64Array(size[0]);
      let total = 0;
      for (let i = 0; i < size[0]; i += 1) {
        let facing = 0;
        for (let j = 0; j < size[1]; j += 1) if (disjoint(i, j)) facing += hands[1].weight[j];
        total += hands[0].weight[i] * facing;
        cumulative[i] = total;
      }
    }
    const total = cumulative[size[0] - 1];
    const target = uniform() * total;
    let lo = 0;
    let hi = size[0] - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (cumulative[mid] > target) hi = mid; else lo = mid + 1; }
    const i = lo;
    let facing = 0;
    for (let j = 0; j < size[1]; j += 1) if (disjoint(i, j)) facing += hands[1].weight[j];
    let pick = uniform() * facing;
    let chosen = -1;
    for (let j = 0; j < size[1]; j += 1) {
      if (!disjoint(i, j)) continue;
      chosen = j;
      pick -= hands[1].weight[j];
      if (pick < 0) break;
    }
    return { index: [i, chosen], cards: [hands[0].c1[i], hands[0].c2[i], hands[1].c1[chosen], hands[1].c2[chosen]] };
  }
  function disjoint(i, j) {
    const a = hands[0].c1[i];
    const b = hands[0].c2[i];
    const c = hands[1].c1[j];
    const d = hands[1].c2[j];
    return a !== c && a !== d && b !== c && b !== d;
  }

  /**
   * What frequencies set by hand at a decision are made into a strategy from (issue 487 PR-C; tools/lab-solver-job.js
   * `fill`): its actions and player, each hand's weight in the node's overall frequency (its reach times the opponent reach
   * it meets: decisionNumbers' `weight`, and their sum) and the input of the node's equity, as nodeMore gives it, with every
   * hand the node's board leaves asked about (one that does not reach the node is valued too: a solve that goes on from the
   * lock may bring it there). SOLVER_PATH_INVALID at a node that is no decision.
   */
  function fillInput(path) {
    const at = locate(path);
    if (at.node.type !== 'decision') throw coded('SOLVER_PATH_INVALID', 'not a decision');
    const { p, weight, total } = decisionNumbers(at);
    const board = [...rootBoard, ...at.dealt];
    const asked = [];
    for (let i = 0; i < size[p]; i += 1) if (!board.includes(hands[p].c1[i]) && !board.includes(hands[p].c2[i])) asked.push(i);
    return { actions: at.node.actions.map(({ kind, to }) => ({ kind, to })), p, weight, total,
      equity: { p, reach: [Float64Array.from(at.reach[0]), Float64Array.from(at.reach[1])], board, asked } };
  }

  return { locate, node, nodeMore, grade, sampleQuestion, questionSteps, fillInput };
}
