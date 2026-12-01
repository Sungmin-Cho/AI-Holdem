// Reading a solved spot (pure): what the average strategies say at one node.
// A path is an array of action indexes (numbers) and dealt cards (strings such
// as "7h"). Everything is computed at query time from the solver's strategy
// sums and returned as plain owned values.
import { HAND_CLASSES, cardInt, cardStr } from '../../shared/poker-eval.js';
import { handCards, handIndex } from './ranges.js';

export const SOLUTION_LIMITS = Object.freeze({
  maxPath: 24,
  // An action the whole range takes less often than this leads to opponent
  // decisions the solve never trained: its value is not reported.
  supportShare: 0.005,
  // A node the two ranges reach less often than this (as a share of all deals)
  // has no trained strategy at all.
  reachShare: 0.001,
  maxSampleTries: 16,
});
// Display bands for the gap between two actions, as shares of the pot at the
// decision. They colour the screen; they are not error bounds.
export const DISPLAY_BANDS = Object.freeze({ close: 0.01, clear: 0.05 });
// A solve further than this from equilibrium (share of the starting pot) is shown as unfinished.
export const CONVERGED_SHARE = 0.005;
const TINY = 1e-12;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
const round = (value, digits) => { const k = 10 ** digits; return Math.round(value * k) / k; };

export function createSolution({ spec, tree, solver, hands }) {
  const size = solver.size;
  const opponentActs = new Map();
  // Whether the opponent of `p` still has a decision somewhere below a node.
  function opponentDecides(node, p) {
    if (node.type !== 'decision' && node.type !== 'chance') return false;
    let memo = opponentActs.get(node);
    if (!memo) opponentActs.set(node, memo = [null, null]);
    if (memo[p] === null) memo[p] = (node.type === 'decision' && node.player !== p) || node.children.some((child) => opponentDecides(child, p));
    return memo[p];
  }

  /** Follows a path and returns the node, both reaches and the cards dealt on the way. */
  function locate(path) {
    if (!Array.isArray(path) || path.length > SOLUTION_LIMITS.maxPath) throw coded('SOLVER_PATH_INVALID', 'path');
    const reach = [Float64Array.from(hands[0].weight), Float64Array.from(hands[1].weight)];
    const dealt = [];
    let node = tree.root;
    for (const step of path) {
      if (node.type === 'decision') {
        if (!Number.isInteger(step) || step < 0 || step >= node.actions.length) throw coded('SOLVER_PATH_INVALID', 'action index');
        const n = size[node.player];
        const average = solver.averageStrategy(node);
        const mine = reach[node.player];
        for (let i = 0; i < n; i += 1) mine[i] *= average[step * n + i];
        node = node.children[step];
      } else if (node.type === 'chance') {
        const card = typeof step === 'string' ? cardInt(step) : -1;
        const index = node.cards.indexOf(card);
        if (card < 0 || index < 0) throw coded('SOLVER_PATH_INVALID', 'dealt card');
        for (let p = 0; p < 2; p += 1) {
          for (let i = 0; i < size[p]; i += 1) if (hands[p].c1[i] === card || hands[p].c2[i] === card) reach[p][i] = 0;
        }
        dealt.push(card);
        node = node.children[index];
      } else {
        throw coded('SOLVER_PATH_INVALID', 'the path continues past the end of the hand');
      }
    }
    return { node, reach, dealt };
  }

  const boardOf = (dealt) => [...spec.board, ...dealt.map((card) => cardStr(card))];

  /** Per-hand numbers of the acting player at a decision node. */
  function decisionNumbers({ node, reach, dealt }) {
    const p = node.player;
    const n = size[p];
    const actions = node.actions.length;
    const average = solver.averageStrategy(node);
    // Opponent reach each hand can meet, exact at zero.
    const facing = solver.compatibleExact(p, reach[1 - p], new Float64Array(n));
    // A hand's share of the acting range here: its own reach times the opponent reach it can meet.
    const weight = new Float64Array(n);
    let mass = 0;
    for (let i = 0; i < n; i += 1) { weight[i] = reach[p][i] * facing[i]; mass += weight[i]; }
    const reached = mass / solver.pairs >= SOLUTION_LIMITS.reachShare;
    const overall = new Float64Array(actions);
    if (mass > 0) {
      for (let a = 0; a < actions; a += 1) {
        let sum = 0;
        for (let i = 0; i < n; i += 1) sum += weight[i] * average[a * n + i];
        overall[a] = sum / mass;
      }
    }
    // An action is comparable when the range takes it often enough for the opponent's reply to be trained, or when
    // the opponent has nothing left to decide below it (a fold, a call that ends the betting).
    const supported = node.children.map((child, a) => reached && (overall[a] >= SOLUTION_LIMITS.supportShare || !opponentDecides(child, p)));
    // Value of an action for each hand: the opponent on its average strategy below, the hand on its best line.
    const values = node.children.map((child, a) => (supported[a] ? solver.valuesAt(child, p, reach[1 - p], dealt, { best: true }) : null));
    // Chips expected from here on: the zero-sum value is centred on half the starting pot and counts what the player
    // already put in as lost, so both are added back. Folding is 0 at every node.
    const offset = spec.pot / 2 + node.commit[p];
    // A hand that holds a card dealt since the root cannot be held here, whatever the opponent's reach.
    const possible = (i) => facing[i] > TINY && !dealt.includes(hands[p].c1[i]) && !dealt.includes(hands[p].c2[i]);
    const ev = (a, i) => (values[a] && possible(i) ? values[a][i] / facing[i] + offset : null);
    return { p, n, actions, average, facing, weight, mass, reached, overall, supported, possible, ev };
  }

  function handNumbers(numbers, reach, i) {
    const { p, n, actions, average, reached, possible, ev } = numbers;
    const cards = handCards(hands[p], i);
    if (!reached || !possible(i)) return { cards, reached: false };
    const evs = [];
    const freq = [];
    for (let a = 0; a < actions; a += 1) {
      const value = ev(a, i);
      evs.push(value === null ? null : round(value, 3));
      freq.push(round(average[a * n + i], 4));
    }
    // A hand its own strategy never brings here still has values; its mix is the uniform fallback and is not shown.
    const played = reach[p][i] > TINY;
    return { cards, reached: true, played, reach: round(reach[p][i], 4), freq: played ? freq : null, ev: evs };
  }

  function nodeView(at, { side = null, hand = null, detail = null } = {}) {
    const base = { board: boardOf(at.dealt) };
    if (at.node.type === 'chance') return { ...base, kind: 'chance', street: at.node.street, cards: at.node.cards.map((card) => cardStr(card)) };
    if (at.node.type !== 'decision') return { ...base, kind: at.node.type };
    const numbers = decisionNumbers(at);
    const { p, n, actions, average, weight, reached, overall, supported, ev } = numbers;
    const out = {
      ...base,
      kind: 'decision',
      street: at.node.street,
      player: p,
      pot: at.node.pot,
      toCall: at.node.toCall,
      commit: [...at.node.commit],
      actions: at.node.actions.map((action, a) => ({ kind: action.kind, to: action.to, supported: supported[a] })),
      reached,
      share: round(numbers.mass / solver.pairs, 6),
      overall: reached ? [...overall].map((x) => round(x, 4)) : null,
      classes: [],
      opponent: [],
    };
    if (reached) {
      const byClass = new Map();
      for (let i = 0; i < n; i += 1) {
        if (!(weight[i] > 0)) continue;
        let row = byClass.get(hands[p].cls[i]);
        if (!row) byClass.set(hands[p].cls[i], row = { combos: 0, weight: 0, freq: new Float64Array(actions), ev: new Float64Array(actions) });
        row.combos += at.reach[p][i];
        row.weight += weight[i];
        for (let a = 0; a < actions; a += 1) {
          row.freq[a] += weight[i] * average[a * n + i];
          if (supported[a]) row.ev[a] += weight[i] * ev(a, i);
        }
      }
      out.classes = [...byClass.entries()].sort((x, y) => x[0] - y[0]).map(([k, row]) => ({
        cls: HAND_CLASSES[k],
        combos: round(row.combos, 3),
        freq: [...row.freq].map((x) => round(x / row.weight, 4)),
        ev: [...row.ev].map((x, a) => (supported[a] ? round(x / row.weight, 3) : null)),
      }));
      const opponent = new Map();
      for (let j = 0; j < size[1 - p]; j += 1) {
        const r = at.reach[1 - p][j];
        if (r > TINY) opponent.set(hands[1 - p].cls[j], (opponent.get(hands[1 - p].cls[j]) ?? 0) + r);
      }
      out.opponent = [...opponent.entries()].sort((x, y) => x[0] - y[0]).map(([k, combos]) => ({ cls: HAND_CLASSES[k], combos: round(combos, 3) }));
    }
    if (hand !== null) {
      if (side !== p) throw coded('SOLVER_PATH_INVALID', 'the hand does not act at this node');
      const index = handIndex(hands[p], hand);
      out.hand = index < 0 ? { cards: [...hand], reached: false, unknown: true } : handNumbers(numbers, at.reach, index);
    }
    if (detail !== null) {
      const k = HAND_CLASSES.indexOf(detail);
      if (k < 0) throw coded('SOLVER_PATH_INVALID', 'detail class');
      out.detail = [];
      for (let i = 0; i < n; i += 1) if (hands[p].cls[i] === k) out.detail.push(handNumbers(numbers, at.reach, i));
    }
    return out;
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
   * One action of one hand against that hand's best action here. The gap is a
   * comparison inside this solve (the opponent on its average strategy, the
   * hand on its best line afterwards); it carries no error bound.
   */
  function grade(path, { side, hand, action }) {
    const at = locate(path);
    if (at.node.type !== 'decision' || at.node.player !== side) throw coded('SOLVER_PATH_INVALID', 'not a decision of that side');
    if (!Number.isInteger(action) || action < 0 || action >= at.node.actions.length) throw coded('SOLVER_PATH_INVALID', 'action index');
    const view = nodeView(at, { side, hand });
    const row = view.hand;
    const out = { node: view, action, comparable: false, reason: null };
    if (row.unknown) return { ...out, reason: 'hand-not-in-range' };
    if (!view.reached) return { ...out, reason: 'line-not-reached' };
    if (!row.reached) return { ...out, reason: 'hand-not-possible' };
    if (!view.actions[action].supported) return { ...out, reason: 'action-not-supported' };
    let best = -Infinity;
    let bestAction = -1;
    row.ev.forEach((value, a) => { if (value !== null && value > best) { best = value; bestAction = a; } });
    const gap = Math.max(0, round(best - row.ev[action], 3));
    const share = gap / view.pot;
    return { ...out, comparable: true, best: round(best, 3), bestAction, gap, gapShare: round(share, 4),
      band: share <= DISPLAY_BANDS.close ? 'close' : share <= DISPLAY_BANDS.clear ? 'clear' : 'wide',
      frequency: row.freq ? row.freq[action] : null };
  }

  /**
   * A training question: one decision of `side` on a hand played out by the
   * solution itself. A pair of hands that can be dealt together is drawn by
   * weight, both players follow their average strategies and the river comes
   * from the cards neither holds; one of the decisions `side` met on the way
   * is picked evenly. `uniform()` returns numbers in [0, 1). Returns
   * { side, hand, path, history, node } with no strategy in `node`, or null
   * when no decision came up.
   */
  function sampleQuestion({ side = null, uniform }) {
    const want = side === 0 || side === 1 ? side : (uniform() < 0.5 ? 0 : 1);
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
        if (p === want) met.push({ path: [...path], history: history.map((entry) => ({ ...entry })), node, dealt: [...dealt] });
        const n = size[p];
        const average = solver.averageStrategy(node);
        const index = pair.index[p];
        let pick = uniform();
        let a = 0;
        while (a < node.actions.length - 1 && (pick -= average[a * n + index]) >= 0) a += 1;
        path.push(a);
        history.push({ player: p, kind: node.actions[a].kind, to: node.actions[a].to });
        node = node.children[a];
      }
      if (!met.length) continue;
      const chosen = met[Math.min(met.length - 1, Math.floor(uniform() * met.length))];
      return { side: want, hand: handCards(hands[want], pair.index[want]), path: chosen.path, history: chosen.history,
        node: { kind: 'decision', street: chosen.node.street, player: want, board: boardOf(chosen.dealt), pot: chosen.node.pot,
          toCall: chosen.node.toCall, commit: [...chosen.node.commit],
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

  return { locate, node, grade, sampleQuestion };
}
