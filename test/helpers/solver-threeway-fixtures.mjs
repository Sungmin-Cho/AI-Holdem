// Fixtures and slow independent calculations for the tests of the three-player solver (training/solver/threeway-*.js):
// small games, the decisions of a spot by the line that leads to them (the same for a heads-up spot, so that two
// solves can be compared decision by decision), and strategies written into a solve.
import { HAND_CLASSES, cardInt, cardStr } from '../../shared/poker-eval.js';
import { chartForKey } from '../../training/ranges/charts-v3.js';
import { NODE } from '../../training/solver/kernel-base.js';
import { rangeFromFrequencies, rangeHands } from '../../training/solver/ranges.js';
import { THREEWAY_CLASSES, THREEWAY_DEADLINES, THREEWAY_ICM_FACTOR, THREEWAY_SPEEDUP } from '../../training/solver/threeway-limits.js';
import { STREETS } from '../../training/solver/tree.js';

/** Three stacks of the same size. */
export const even = (stack) => [stack, stack, stack];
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
 * The largest value there can be in a spot, in big blinds: in chips the pot and what the three can put in, in a tournament all the chips in it
 * (just before the prizes staying in is worth that much, however small the pot). Worked out here from the spot: were it read from
 * the solver, a bound that is too large there would let more rounding pass here. That the two agree is a test of its own.
 */
export const moneyOf = ({ pot, stacks, utility }) => (utility ? utility.starts.reduce((a, b) => a + b, 0) : stacks.reduce((a, b) => a + b, pot));
/**
 * How far rounding may take two ways to the same number apart, in big blinds: ROUNDING x money / share, but never less than a fixed
 * amount, which is what counts while there is little money.
 *   ROUNDING  what the sums that take out shared cards may err by where the least share is left, as a share of the product of the
 *             reaches they are of. Set by what was measured (below); it is no bound. Ranges built for it go beyond: 720 hands of weight
 *             0.0001 next to 72 blocked ones of weight 1 left a mass 3.3e-14 of the product off. The bound, counted from the
 *             additions, is 5.7e-13 (threeway-terminals.js), and tests of such ranges are held to that one
 *   share     how much of that product can be dealt. A value is such a sum divided by it, so the less is left the fewer digits
 *             the value has. The least that is taken: for the values and gains of a solve (`solve`) the least share of a spot's
 *             deals, for a value of a hand that is shown (`read`) the least a hand must meet
 * Values are shown to 0.001, and `read` allows a thousandth of that: in the largest spots there are the first amount is 4e-7 (chips) and
 * 9e-7 (a tournament), less than the fixed one. Where the true value lies next to the edge between two such steps the last digit may
 * be one off; no larger difference passes. (The two shares are written out here: read from the product, a lower one there would let
 * more rounding pass.)
 *
 * What was measured, on rivers alone: the largest error / allowed of all samples; how many samples had at most twice the least share;
 * the largest error x share / money of all samples, which is above ROUNDING only where more than twice the least share is left (the
 * error is held to the least one, so it is the first number that counts).
 *                      run 1, blocked       run 1, mixed         run 2, mixed         run 3, blocked       run 3, mixed
 *   add up to 0        0.287 5063 2.13e-15  0.264 1989 7.67e-15  0.240 4859 1.21e-14  0.277 4994 1.75e-15  0.205 3969 1.31e-14
 *     in prize money   0.186 3948 1.26e-15  0.162 1508 5.62e-15  0.115 3760 7.42e-15  0.159 4089 1.37e-15  0.121 3253 5.88e-15
 *   names of suits     0.039 5063 2.16e-16  0.032 1989 2.65e-16  0.030 4859 1.80e-16  0.037 4994 3.47e-16  0.038 3969 2.90e-16
 *     in prize money   0.020 4923 1.84e-16  0.018 1859 1.51e-16  0.018 4796 1.52e-16  0.018 5090 1.45e-16  0.019 4059 1.28e-16
 *   a value read       0.354 4008 4.28e-15  0.271  947 5.35e-15  0.254 2421 5.97e-15  0.080 9462 4.37e-15  0.047 7577 1.49e-14
 *     in prize money   0.182 4077 1.11e-15  0.111  973 3.70e-15  0.134 2310 1.48e-15  0.022 9122 1.67e-15  0.015 7539 4.43e-15
 * add up to 0: the three values of a spot; names of suits: the same spot under other names of them. blocked: a pair on the board and
 * the other two cards of its rank with one player, so that nearly every hand the others hold is blocked. mixed: the same, and 4 to 41
 * classes of next to no weight in it. Seeds, numbers of spots and the rule were written down before each run: error / allowed at most
 * 0.5 where there are 1,000 samples near the least share, otherwise the last number at most 2.5e-15. Run 1 (25,000 and 8,000 spots) did
 * not pass it: the values that are read had 947 and 973 such samples in the mixed spots, and 5.35e-15 and 3.70e-15. Run 2 (20,000 spots,
 * new seeds) was added after that was seen, for want of samples; its own are enough. In both a hand was valued down to a ten-millionth of
 * the others' reaches (`read` 1e-7). Run 3 (25,000 and 20,000 spots, new seeds) is of the code as it is, with 1e-4; it passed. Two
 * hands' strategies exchanged are off by 3,333,249 times what `solve` allows at least, in six spots.
 */
export const ROUNDING = 5e-15;
export const LEAST_SHARE = Object.freeze({ solve: 1e-4, read: 1e-4 });
export const within = {
  solve: (spot) => Math.max(1e-9, (ROUNDING / LEAST_SHARE.solve) * moneyOf(spot)),
  read: (spot) => Math.max(1e-6, (ROUNDING / LEAST_SHARE.read) * moneyOf(spot)),
};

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

/**
 * How long a request about a solve may take, in ms: six iterations of work on one thread and a minute, of the largest spot of every size that is taken, in chips
 * and, where a tournament spot of that size may start (on the most workers it is done by its deadline), in prize money.
 */
export function threewayRounds() {
  return [[THREEWAY_CLASSES, THREEWAY_ICM_FACTOR], [THREEWAY_CLASSES.sidePots, THREEWAY_ICM_FACTOR.sidePots]].flatMap(([classes, factors]) => Object.keys(THREEWAY_DEADLINES).flatMap((street) => (
    Object.values(classes[street]).flat().filter(({ measured }) => measured).flatMap(({ maxWork, nanos, iterations }) => {
      const once = (maxWork * nanos) / 1e6;
      // (In prize money the largest of a size may be past its deadline, and one for fewer hands not: as long as one may be that still starts.)
      const prizes = Math.min(once * factors[street], (THREEWAY_DEADLINES[street] * THREEWAY_SPEEDUP[street].at(-1)) / (iterations * 1.16));
      return [once, prizes].map((ms) => ms * 6 + 60_000);
    }))));
}

// The spots that were measured (test/fixtures/solver-threeway-measured.json): single-raised pots of the v3 charts.
const POTS = { co: 'co-btn-6', utg: 'utg-btn-6', btn: 'btn-sb-6' };
const BOARD = 'Ks9d4c7h2s';
/**
 * The spot of a measured row { trio, street, tree, depth, icm }. `trio` says who opened and who called (the big blind called too), at a
 * table of how many, as 'co-btn-6' or the short names above, with '+1' or '+2' behind it if the last one or two of the three have
 * every hand, or 'all' if each has; and the board after an @, if it is not the one above. `depth` is the starting stack of a pot of 9 (2.5 each and 1.5 dead), or 'behind/pot'.
 * With `starts` instead, the three starting stacks in the order they act, and the `pot` (2.5 of each in it), it is a spot whose side pot is
 * played for. In a tournament three more seats are at the table.
 */
export function measuredSpec({ trio, street, tree, depth, icm, starts = null, pot: pots = null }) {
  const [named, cards = BOARD] = trio.split('@');
  const [who, more = '0'] = named.split('+');
  const board = cards.match(/../g).slice(0, { flop: 3, turn: 4, river: 5 }[street]);
  const [opens, calls, seated] = (POTS[who] ?? who).split('-');
  const every = Object.fromEntries(HAND_CLASSES.map((cls) => [cls, 1]));
  const range = (key, action) => (who === 'all' ? every : rangeFromFrequencies(chartForKey(`${seated}max-100bb-${key}-v3`)[action]));
  const opener = range(`${opens}-rfi`, 'raise');
  const caller = range(`${calls}-vs-${opens}-open`, 'call');
  const bb = range(`bb-vs-${opens}-open`, 'call');
  const [size, given] = starts === null ? depth.split('/').map(Number) : [0, pots];
  const pot = given ?? 9;
  const behind = given === undefined ? size - 2.5 : size;
  // What each of the three has put in; the rest of the pot is a folded blind and the ante.
  const paid = pot < 7.5 ? 2 : 2.5;
  const dead = Math.round((pot - 3 * paid) * 10_000) / 10_000;
  const stacks = starts === null ? even(behind) : starts.map((start) => start - paid);
  const utility = { kind: 'icm', stacks: [...stacks, 15, 32, 7], starts: [...stacks.map((stack) => stack + paid), 15 + dead, 32, 7], payouts: [5000, 3000, 2000], seats: [0, 1, 2] };
  return { ...(starts === null ? { schemaVersion: 1 } : { schemaVersion: 2, sidePot: 'exact' }), kind: 'threeway', street, board, pot, stacks,
    ranges: (calls === 'sb' ? [caller, bb, opener] : [bb, opener, caller]).map((one, p) => (p < 3 - Number(more) ? one : every)), tree, line: null, observed: null, ...(icm ? { utility } : {}) };
}
