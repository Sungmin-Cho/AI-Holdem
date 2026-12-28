// The flop ends of a preflop tree with two seats in the pot, and the ranges a finished result brings them there with
// (#498 PR-C2, DESIGN §14.3.3). Pure. A range is each class's reach by the seat's own actions (0 to 1, the same for every
// combo of the class): what a postflop solve takes as a range. It is not multiplied by a number of combos, and nothing of
// the other seats' cards is in it; a postflop solve counts both itself.
import { HAND_CLASSES } from '../../shared/poker-eval.js';
import { endState } from './endstate.js';
import { internal } from './errors.js';

/**
 * Every two-seat flop end of a tree, in the tree's order: { history, seats: [first to act, second], pot, behind (chips),
 * potType, band }.
 */
export function flopEndsOf(tree) {
  const out = [];
  for (const t of tree.terminals) {
    if (t.kind !== 'flop' || t.inSeats.length !== 2) continue;
    const { flop } = endState(tree, t);
    const seats = flop.rels[0] < flop.rels[1] ? [...t.inSeats] : [t.inSeats[1], t.inSeats[0]];
    out.push(Object.freeze({ history: t.history, seats: Object.freeze(seats), pot: flop.pot, behind: flop.behind, potType: flop.potType, band: flop.band }));
  }
  return out;
}

/** A reader of a result's strategy by history: `reachOf(history)` gives every seat's class reach by its own actions (Float64Array each). */
export function reachReader(result, seats) {
  const C = result.hashes.model.classes;
  const at = new Map();
  let edge = 0;
  for (const node of result.nodes) {
    at.set(node.history, { node, edge });
    edge += node.actions.length;
  }
  if (result.strategy.length !== edge * C) throw internal('the strategy is not as long as the tree says');
  return (history) => {
    const reach = Array.from({ length: seats }, () => new Float64Array(C).fill(1));
    let before = '';
    for (const step of history === '' ? [] : history.split(' ')) {
      const found = at.get(before);
      if (found === undefined) throw internal(`no decision after "${before}"`);
      const { node, edge: first } = found;
      const action = node.actions.indexOf(step.slice(1));
      if (action < 0 || Number(step[0]) !== node.seat) throw internal(`"${step}" is no action after "${before}"`);
      const own = reach[node.seat];
      for (let c = 0; c < C; c += 1) own[c] *= result.strategy[(first + action) * C + c];
      before = before === '' ? step : `${before} ${step}`;
    }
    return reach;
  };
}

// ---- a solve's ranges for the lab's postflop spots (#498 PR-C3, DESIGN §14.4.3 to §14.4.5) -----------------------------
/** A reach as the lab's range: { class: weight }, to four decimals, without what rounds to 0 (as the chart's ranges are made). */
export function rangeOfReach(reach) {
  const out = {};
  HAND_CLASSES.forEach((name, c) => {
    const weight = Math.round(Math.min(1, Math.max(0, reach[c])) * 10000) / 10000;
    if (weight > 0) out[name] = weight;
  });
  return out;
}

/** The seat that raised last on the way to a history (an all-in is a raise), or null: a limped pot. */
export function lastRaiser(history) {
  const raises = history.split(' ').filter((step) => /^\d(r|a)/.test(step));
  return raises.length === 0 ? null : Number(raises.at(-1)[0]);
}

const RAISES = Object.freeze(['open-size', '3bet-size', '4bet-size']);
/**
 * Follows a played hand's preflop actions through the tree of a solve: a call, a check and a fold as they are, a raise as the one the tree has
 * at that decision (it has one size there). `actions`: [{ seat, action: 'fold' | 'check' | 'call' | 'raise', to (chips, of a raise), allIn }],
 * `bb` the big blind in chips. Returns { history, projected, raises: [{ name, chips, solved }] } (`chips` as played, `solved` in big
 * blinds; `projected` names the raises more than a tenth off), or null: an action the tree has not, an all-in, a size more than half as large again or less than two thirds, or a hand that is
 * not at one of the tree's flop ends afterwards. Whole numbers throughout: a size at a bound is inside it, whatever the chips.
 */
export function treeLine(tree, actions, bb) {
  const at = new Map(tree.nodes.map((node) => [node.history, node]));
  const projected = [];
  const raises = [];
  let history = '';
  for (const { seat, action, to, allIn } of actions) {
    const node = at.get(history);
    if (node === undefined || node.seat !== seat || allIn === true) return null;
    let code = null;
    if (action === 'fold') code = 'f';
    else if (action === 'check') code = 'k';
    else if (action === 'call') code = node.actions.includes('l') ? 'l' : 'c';
    else if (action === 'raise') {
      code = node.actions.find((one) => one[0] === 'r') ?? null;
      if (code === null) return null;
      const size = BigInt(code.slice(1)); // of a hundredth of a big blind
      const [chips, blind] = [BigInt(to), BigInt(bb)];
      if (300n * chips < 2n * blind * size || 200n * chips > 3n * blind * size) return null;
      const name = RAISES[raises.length];
      if (1000n * chips < 9n * blind * size || 1000n * chips > 11n * blind * size) projected.push(name);
      raises.push({ name, chips: to, solved: Number(size) / 100 });
    }
    if (code === null || !node.actions.includes(code)) return null;
    history = `${history}${history === '' ? '' : ' '}${seat}${code}`;
  }
  return tree.terminals.some((t) => t.history === history && t.kind === 'flop' && t.inSeats.length === 2) ? { history, projected, raises } : null;
}

/** Chips as hundredths of a big blind, the half up (whole numbers: a quotient of large chips can fall on the wrong side of a half). */
export const hundredthsOf = (chips, bb) => Number((200n * BigInt(chips) + BigInt(bb)) / (2n * BigInt(bb)));
