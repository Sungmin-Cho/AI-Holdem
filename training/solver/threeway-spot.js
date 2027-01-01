// A three-handed postflop spot: its format, its normal form and what a solve is made of (pure).
//
// Like a heads-up spot (spot.js, kernel-spot.js) it is its description: one string, the normal form of what was asked for,
// from which the hands, the tree and the layout follow. The two formats cannot be taken for each other: this one has a
// `kind`, which the heads-up format refuses as an unknown key.
//
//   { schemaVersion, kind: 'threeway', street, board, pot,
//     stacks   what each player has behind at the start of the street; the players act in this order
//     sidePot  in version 2 alone, and always 'exact' there
//     ranges   { hand class: weight } of each
//     tree     a name of THREEWAY_TREES
//     line, observed   null (a played hand's line, not taken yet; the names of the heads-up format)
//     utility  absent for chips, or { kind: 'icm', stacks (behind, all seats), starts (when the hand began, all seats),
//              payouts (ten-thousandths by place), seats (where the three players sit) } }
//
// The version says how the stacks are played, and so which game it is:
//   1   nobody puts in more than the smallest stack. Where the second smallest has more, that leaves out what the two others could still bet
//       between themselves (`approximate`), and more than 1 BB of it is refused
//   2   everybody can put in all that somebody else has: the two who have more than the third contend for a side pot
// Where the two smallest stacks are the same these are one game, and its normal form is version 1: whoever asks need not compare stacks.
// A version 1 spot is read as it always was.
import { cardInt, cardStr } from '../../shared/poker-eval.js';
import { normalizeRange, rangeHands } from './ranges.js';
import { ICM_LIMITS, SPOT_LIMITS } from './spot.js';
import { atLeast, tripleMass } from './threeway-terminals.js';
import { THREEWAY_TREES, buildThreewayTemplates, threewayLayout } from './threeway-tree.js';
import { playable, threewayModel } from './threeway-utility.js';
import { BOARD_CARDS, STREETS } from './tree.js';

export const THREEWAY_SCHEMA_VERSION = 1;
/** The version of a spot whose side pot is played for. */
export const THREEWAY_SIDE_POT_VERSION = 2;
export const THREEWAY_LIMITS = Object.freeze({
  // How much more than the smallest stack the second smallest may have in version 1, in ten-thousandths of a big blind. The betting is
  // capped at the smallest stack there: what the two others could still bet between themselves is left out (and said so).
  maxSidePot: 10_000,
  // The least share of the products of the three ranges' weights that can be dealt together. The sums that take out shared
  // cards are off by a part of those products (threeway-terminals.js EXACT_BELOW), so a smaller share would leave the values of a solve
  // without their digits.
  minDealShare: 1e-4,
});

function coded(code, message, reason = null) {
  const error = new Error(message);
  error.code = code;
  if (reason !== null) error.reason = reason;
  return error;
}
const invalid = (what, reason) => coded('SOLVER_SPEC_INVALID', what, reason);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
function closed(value, keys, name) {
  if (!isObject(value)) throw invalid(name);
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw invalid(`${name} key ${key}`);
}
// A list of exactly `length`, read by index: a hole is not passed over.
function listed(value, length, name) {
  if (!Array.isArray(value) || value.length !== length) throw invalid(name);
  return Array.from({ length }, (_, k) => value[k]);
}
// Ten-thousandths of a big blind, the unit every amount is rounded to (compared as whole numbers: 4.53 - 3.53 is not 1).
const tenThousandths = (value) => Math.round(value * 10000);
/** A finite number to four decimals, -0 as 0; anything else is NaN, which no range check lets through. */
const amount = (value) => (typeof value === 'number' && Number.isFinite(value) ? tenThousandths(value) / 10000 + 0 : NaN);
const within = (value, low, high) => value >= low && value <= high;

function normalizeUtility(utility, pot, stacks, played) {
  if (utility === undefined || utility === null) return null;
  closed(utility, ['kind', 'stacks', 'starts', 'payouts', 'seats'], 'utility');
  if (utility.kind !== 'icm') throw invalid('utility kind');
  const count = Array.isArray(utility.stacks) ? utility.stacks.length : 0;
  if (!within(count, ICM_LIMITS.minSeats, ICM_LIMITS.maxSeats)) throw invalid('utility stacks');
  const behind = listed(utility.stacks, count, 'utility stacks').map(amount);
  const starts = listed(utility.starts, count, 'utility starts').map(amount);
  const seats = listed(utility.seats, 3, 'utility seats').map((seat) => (typeof seat === 'number' ? seat + 0 : seat));
  if (!seats.every((seat) => Number.isInteger(seat) && within(seat, 0, count - 1)) || new Set(seats).size !== 3) throw invalid('utility seats');
  // A seat out of the hand has chips: it would have no place to finish in otherwise.
  if (!behind.every((value) => within(value, SPOT_LIMITS.minStackBb, SPOT_LIMITS.maxStackBb))) throw invalid('utility stacks');
  if (!starts.every((value, seat) => value >= behind[seat] && value <= SPOT_LIMITS.maxStackBb)) throw invalid('utility starts');
  if (seats.some((seat, p) => behind[seat] !== stacks[p])) throw invalid('utility stacks: a player has another stack than in the spot');
  const total = (list) => list.reduce((sum, value) => sum + tenThousandths(value), 0);
  if (total(starts) !== total(behind) + tenThousandths(pot)) throw invalid('utility starts: the pot is not what the seats have put in');
  if (!Array.isArray(utility.payouts) || !within(utility.payouts.length, 1, count)) throw invalid('utility payouts');
  const payouts = listed(utility.payouts, utility.payouts.length, 'utility payouts');
  if (!payouts.every((share, place) => Number.isSafeInteger(share) && share >= 0 && (place === 0 || share <= payouts[place - 1]))
    || payouts.reduce((sum, share) => sum + share, 0) !== ICM_LIMITS.payoutTotal) throw invalid('utility payouts');
  while (payouts[payouts.length - 1] === 0) payouts.pop();
  // Winner takes all: prize money is chips, so this is the chip game and has its description.
  if (payouts.length === 1) return null;
  const normalized = { kind: 'icm', stacks: behind, starts, payouts, seats };
  const model = threewayModel({ pot, stacks: played, utility: normalized });
  for (const p of [0, 1, 2]) {
    if (!(model.potValue(p) >= ICM_LIMITS.minPotValue * pot)) throw invalid('utility: the pot is worth next to nothing to a player', 'icm-flat');
  }
  return normalized;
}

/** The normal form of a spot, or SOLVER_SPEC_INVALID (with a `reason` where the lab says more than "invalid"). */
export function normalizeThreewaySpot(spec) {
  closed(spec, ['schemaVersion', 'kind', 'street', 'board', 'pot', 'stacks', 'sidePot', 'ranges', 'tree', 'line', 'observed', 'utility'], 'spot');
  if (spec.schemaVersion !== THREEWAY_SCHEMA_VERSION && spec.schemaVersion !== THREEWAY_SIDE_POT_VERSION) throw invalid('schemaVersion');
  if (spec.schemaVersion === THREEWAY_SIDE_POT_VERSION ? spec.sidePot !== 'exact' : Object.hasOwn(spec, 'sidePot')) throw invalid('sidePot');
  if (spec.kind !== 'threeway') throw invalid('kind');
  if (!STREETS.includes(spec.street)) throw invalid('street');
  const board = listed(spec.board, BOARD_CARDS[spec.street], 'board').map((card) => cardInt(card));
  if (board.some((card) => card < 0) || new Set(board).size !== board.length) throw invalid('board');
  const pot = amount(spec.pot);
  if (!within(pot, SPOT_LIMITS.minPotBb, SPOT_LIMITS.maxPotBb)) throw invalid('pot');
  const stacks = listed(spec.stacks, 3, 'stacks').map(amount);
  if (!stacks.every((stack) => within(stack, SPOT_LIMITS.minStackBb, SPOT_LIMITS.maxStackBb))) throw invalid('stacks');
  const exact = spec.schemaVersion === THREEWAY_SIDE_POT_VERSION && sidePot(stacks) > 0;
  if (!exact && sidePot(stacks) > THREEWAY_LIMITS.maxSidePot) throw invalid('stacks: a side pot', 'side-pot');
  const ranges = listed(spec.ranges, 3, 'ranges').map((range) => normalizeRange(range));
  if (typeof spec.tree !== 'string' || !Object.hasOwn(THREEWAY_TREES, spec.tree)) throw invalid('tree');
  for (const key of ['line', 'observed']) if (spec[key] !== undefined && spec[key] !== null) throw invalid(key);
  const utility = normalizeUtility(spec.utility, pot, stacks, playedStacks(stacks, exact));
  return { schemaVersion: exact ? THREEWAY_SIDE_POT_VERSION : THREEWAY_SCHEMA_VERSION, kind: 'threeway', street: spec.street, board: board.map((card) => cardStr(card)), pot, stacks,
    ...(exact ? { sidePot: 'exact' } : {}), ranges,
    tree: spec.tree, line: null, observed: null, ...(utility === null ? {} : { utility }) };
}
// The second smallest stack less the smallest, in ten-thousandths.
function sidePot(stacks) {
  const [low, next] = stacks.map(tenThousandths).sort((a, b) => a - b);
  return next - low;
}

// What each player can put in.
const playedStacks = (stacks, exact) => (exact ? playable(stacks) : stacks.map(() => Math.min(...stacks)));

/** The description of a normalized spot: one string for one game. */
export const describeThreeway = (normalized) => JSON.stringify(normalized);

/**
 * What a solve is made of: { description, street, pot, stacks (what each can put in), board (ints), hands, templateSet, layout, triples (the weight of
 * all deals), utility, alive, held (the cards in the players' hands: what is left of the deck when a card is dealt) }.
 * SOLVER_RANGE_EMPTY when the three hands cannot be dealt.
 *
 * `alive`, `held` and `passive` are for oracle games alone (test/solver-threeway-*.test.js): an empty seat, whose range is one
 * hand of two cards that are in no deck, and a player without a choice (threeway-tree.js). A spot of the lab goes through
 * threewaySpotOf, which gives none of them.
 */
export function makeThreeway({ street, board, pot, stacks, hands, sizes, alive = 7, held = 6, passive = null, utility = null, description = null }) {
  if (hands.some((h) => h.c1.length === 0)) throw coded('SOLVER_RANGE_EMPTY', 'a range has no hand on this board');
  const triples = tripleMass(hands);
  if (!(triples > 0)) throw coded('SOLVER_RANGE_EMPTY', 'the three ranges cannot be dealt together on this board');
  const deck = [];
  for (let card = 0; card < 52; card += 1) if (!board.includes(card)) deck.push(card);
  const templateSet = buildThreewayTemplates({ street, pot, stacks, sizes, deck, alive, passive });
  const layout = threewayLayout(templateSet, hands.map((h) => h.c1.length));
  return { description, street, pot, stacks: [...stacks], board, hands, templateSet, layout, triples, utility, alive, held };
}

/**
 * The spot a description names, everything made here, with the name of its `tree`, `sidePots` (whether it is one of version 2, which
 * other limits go for) and `approximate`: { sidePot } where the game leaves betting out that the players could do. Any string but the one describeThreeway gives for that spot is refused: spots are compared by it.
 */
export function threewaySpotOf(description) {
  let fields = null;
  try { fields = JSON.parse(description); } catch { /* not a description */ }
  if (!isObject(fields)) throw invalid('a spot without its description');
  const normalized = normalizeThreewaySpot(fields);
  if (describeThreeway(normalized) !== description) throw invalid('a description that is not in its normal form');
  const board = normalized.board.map((card) => cardInt(card));
  const hands = normalized.ranges.map((range) => rangeHands(range, board));
  const sidePots = normalized.schemaVersion === THREEWAY_SIDE_POT_VERSION;
  const spot = makeThreeway({ street: normalized.street, board, pot: normalized.pot, stacks: playedStacks(normalized.stacks, sidePots), hands,
    sizes: THREEWAY_TREES[normalized.tree], utility: normalized.utility ?? null, description });
  const products = hands.reduce((product, h) => product * h.weight.reduce((sum, w) => sum + w, 0), 1);
  if (!atLeast(spot.triples / products, THREEWAY_LIMITS.minDealShare)) {
    throw coded('SOLVER_RANGE_EMPTY', 'the three ranges can hardly be dealt together on this board', 'threeway-ranges');
  }
  return { ...spot, tree: normalized.tree, sidePots, approximate: Object.freeze({ sidePot: !sidePots && sidePot(normalized.stacks) > 0 }) };
}

/** The spot of a request: normalized, described and made. */
export const prepareThreewaySpot = (spec) => threewaySpotOf(describeThreeway(normalizeThreewaySpot(spec)));
