// Fixtures and slow independent calculations for the tests of the three-player solver (training/solver/threeway-*.js):
// small games, the decisions of a spot by the line that leads to them (the same for a heads-up spot, so that two
// solves can be compared decision by decision), and strategies written into a solve.
import { cardInt, cardStr } from '../../shared/poker-eval.js';
import { chartForKey } from '../../training/ranges/charts-v3.js';
import { NODE } from '../../training/solver/kernel-base.js';
import { rangeFromFrequencies, rangeHands } from '../../training/solver/ranges.js';
import { STREETS } from '../../training/solver/tree.js';

export const ints = (cards) => cards.map((card) => cardInt(card));

/** The hands of a list of two-card combos ('AsAh') with their weights. */
export function handsOf(combos, weights = combos.map(() => 1)) {
  const pairs = combos.map((text) => [cardInt(text.slice(0, 2)), cardInt(text.slice(2, 4))].sort((a, b) => a - b));
  return { c1: Uint8Array.from(pairs, (pair) => pair[0]), c2: Uint8Array.from(pairs, (pair) => pair[1]), weight: Float64Array.from(weights),
    cls: new Uint8Array(pairs.length) };
}
export const rangeOn = (range, board) => rangeHands(range, ints(board));
/** The seat nobody sits in: one hand of two cards that are in no deck, so that it blocks nothing. */
export const EMPTY_SEAT = Object.freeze({ c1: Uint8Array.of(52), c2: Uint8Array.of(53), weight: Float64Array.of(1), cls: new Uint8Array(1) });

/**
 * Every decision of a spot (heads-up or three-player), by the line that leads to it: a Map from a key such as
 * '0:check 1:bet3.75 As 0:check' to { address, player, actions }. `seat` renames the players of the key; the actions of a
 * player for whom `silent` is true are left out of it (a player who has no choice). `cards` limits the cards dealt.
 */
export function decisionsOf(spot, { seat = (p) => p, silent = () => false, cards = null } = {}) {
  const { templates, root, deck } = spot.templateSet;
  const found = new Map();
  const visit = (t, node, where, key, dealt) => {
    const T = templates[t];
    if (T.kind[node] === NODE.DECISION) {
      const p = T.player[node];
      const { actions } = T.meta[T.decisionIndex[node]];
      if (!silent(p)) {
        if (found.has(key)) throw new Error(`two decisions on one line: ${key}`);
        found.set(key, { address: { ...where, node }, player: p, actions });
      }
      actions.forEach((action, a) => {
        const step = silent(p) ? '' : ` ${seat(p)}:${action.kind}${['bet', 'raise', 'allin'].includes(action.kind) ? action.to : ''}`;
        visit(t, T.kids[T.childStart[node] + a], where, key + step, dealt);
      });
    } else if (T.kind[node] === NODE.EXIT) {
      const e = T.exitIndex[node];
      const left = Array.from(deck).filter((card) => !dealt.includes(card));
      left.forEach((card, k) => {
        if (cards !== null && !cards.includes(cardStr(card))) return;
        const below = where.slot === -1 ? { slot: e, deal: k, exit: -1, next: -1 } : { ...where, exit: e, next: k };
        visit(T.exitTemplate[e], 0, below, `${key} ${cardStr(card)}`, [...dealt, card]);
      });
    }
  };
  visit(root, 0, { slot: -1, deal: -1, exit: -1, next: -1 }, '', []);
  return found;
}

/** Where the cells of a decision are: { page (of pages(): the first street's block, then exit by exit, card by card), at }. */
export function cellsOf(spot, { slot, deal, exit, next, node }) {
  const { templates, root, deck } = spot.templateSet;
  const Ls = spot.layout.templates;
  if (slot === -1) return { page: 0, at: Ls[root].cellOffset[node] };
  const t = templates[root].exitTemplate[slot];
  const page = 1 + slot * deck.length + deal;
  if (exit === -1) return { page, at: Ls[t].cellOffset[node] };
  const child = templates[t].exitTemplate[exit];
  return { page, at: Ls[t].exitBase[exit] + next * Ls[child].size + Ls[child].cellOffset[node] };
}

/** Writes a strategy (actions x hands, one row after the other) into a solve's strategy sums at a decision. */
export function writeStrategy(spot, pages, address, strategy) {
  const { page, at } = cellsOf(spot, address);
  for (let x = 0; x < strategy.length; x += 1) pages.sums[page][at + x] = strategy[x];
}

/**
 * How far rounding may take two ways to the same number apart, in big blinds: a fixed amount while there is little money, and
 * a share of all of it (the pot and three stacks) from then on, because what the sums that take out shared cards err by goes
 * with the money. One formula, so there is no pot at which it jumps.
 *   solve   values and gains of a solve. Worst of the money, over random ranges that can hardly be dealt together: the sum of
 *           the three values 3.0e-12 (some 27,000 spots, 3.3 times below), the same strategies under other names of the suits
 *           1.3e-12 (36,000 comparisons, 7.7 times below).
 *   read    a value of a hand that is shown. Worst 1.55e-9 of the money (the same spots, 3.2 times below), always of a hand just
 *           above the least share it must meet (1e-7 of the others' reaches): dividing by so little makes the rounding as much
 *           larger. In the largest spot there is, 8000 big blinds, that allows 0.00004: values are shown to 0.001.
 */
const moneyOf = ({ pot, stack }) => pot + 3 * stack;
export const within = { solve: (spot) => Math.max(1e-9, 1e-11 * moneyOf(spot)), read: (spot) => Math.max(1e-6, 5e-9 * moneyOf(spot)) };

/** The largest difference between two lists of numbers of the same length. */
export function farthest(a, b) {
  if (a.length !== b.length) throw new Error(`lengths ${a.length} and ${b.length}`);
  let worst = 0;
  for (let i = 0; i < a.length; i += 1) { const d = Math.abs(a[i] - b[i]); if (!(d <= worst)) worst = d; }
  return worst;
}

/** Numbers in [0, 1) from a fixed seed: tests use no other randomness. */
export function random(seed) {
  let state = seed;
  return () => { state = (state * 48271) % 2147483647; return state / 2147483647; };
}

export const boardOn = (street) => ['Ks', '9d', '4c', '7h', '2s'].slice(0, 3 + STREETS.indexOf(street));

// The spots that were measured (test/fixtures/solver-threeway-measured.json): single-raised pots of the v3 charts, six-handed.
const POTS = { co: ['co', 'btn'], utg: ['utg', 'btn'], btn: ['btn', 'sb'] };
const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
/**
 * The spot of a measured row { trio, street, tree, depth, icm }: who opened, called, and called in the big blind. `depth` is
 * the starting stack of a pot of 9 (2.5 each and 1.5 dead), or 'behind/pot'. In a tournament three more seats are at the table.
 */
export function measuredSpec({ trio, street, tree, depth, icm }) {
  const [opens, calls] = POTS[trio];
  const range = (key, action) => rangeFromFrequencies(chartForKey(`6max-100bb-${key}-v3`)[action]);
  const opener = range(`${opens}-rfi`, 'raise');
  const caller = range(`${calls}-vs-${opens}-open`, 'call');
  const bb = range(`bb-vs-${opens}-open`, 'call');
  const [size, given] = depth.split('/').map(Number);
  const pot = given ?? 9;
  const behind = given === undefined ? size - 2.5 : size;
  // What each of the three has put in; the rest of the pot is a folded blind and the ante.
  const paid = pot < 7.5 ? 2 : 2.5;
  const dead = Math.round((pot - 3 * paid) * 10_000) / 10_000;
  const utility = { kind: 'icm', stacks: [behind, behind, behind, 15, 32, 7], starts: [behind + paid, behind + paid, behind + paid, 15 + dead, 32, 7], payouts: [5000, 3000, 2000], seats: [0, 1, 2] };
  return { schemaVersion: 1, kind: 'threeway', street, board: BOARD.slice(0, { flop: 3, turn: 4, river: 5 }[street]), pot, stacks: [behind, behind, behind],
    ranges: calls === 'sb' ? [caller, bb, opener] : [bb, opener, caller], tree, line: null, observed: null, ...(icm ? { utility } : {}) };
}
