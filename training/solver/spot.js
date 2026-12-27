// A solver spot: everything the solver needs to build and solve one heads-up
// postflop subgame (pure). The normal form of a spot has one byte
// representation, so its digest names the solve.
import { cardInt, cardStr } from '../../shared/poker-eval.js';
import { hashCanonical } from '../../shared/decision-observation.js';
import { BOARD_CARDS, TREE_LIMITS, actionIndex, buildTree, normalizeTreeConfig, pathOfLine } from './tree.js';
import { normalizeRange, rangeHands } from './ranges.js';
import { estimateBytes, pairMass } from './cfr.js';
import { icmModel } from './icm-table.js';

export const SPOT_SCHEMA_VERSION = 1;
// The streets a spot may start on. A flop subgame is two orders of magnitude larger than the others: what one may be
// is decided by its shape and its memory (flop-limits.js), not by the limits below, which are prepareSpot's.
export const SOLVED_STREETS = Object.freeze(['flop', 'turn', 'river']);
export const SPOT_LIMITS = Object.freeze({
  minPotBb: 0.5,
  maxPotBb: 2000,
  minStackBb: 0.01,
  maxStackBb: 2000,
  maxDecisions: 20000,
  maxBytes: 192 * 1024 * 1024,
  maxLineSteps: TREE_LIMITS.maxLineSteps,
});
// A tournament spot's ICM utility (icm-table.js): the stacks behind of every seat at the start of the street, the payout
// shares (shared/payouts.js: whole parts of 10000, a place never paid more than the one above it) and the two seats in
// the hand, player 0's then player 1's. Winner-take-all is chip EV (the utility is dropped); a pot that is worth
// next to nothing to a player is refused, as the units of the solve (training/solver/solution.js) divide by it.
// `contested` (#545 PR-C) is there when part of the pool is every player's already: the payouts are then what is left of each
// place above that, as they are (nothing is rounded to make them whole parts of 10000), and add up to `contested`, 1 to 9999.
// The values of the solve are those of the contested money alone. Only the analysis makes such a spot (analysis-prizes.js).
export const ICM_LIMITS = Object.freeze({ minSeats: 3, maxSeats: 9, payoutTotal: 10000, minPotValue: 1e-6 });
const LINE_KINDS = Object.freeze(['check', 'call', 'bet', 'raise', 'allin']);
const SIZED = new Set(['bet', 'raise', 'allin']);
const round4 = (value) => Math.round(value * 10000) / 10000;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
function closed(value, keys, name) {
  if (!isObject(value)) throw coded('SOLVER_SPEC_INVALID', name);
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw coded('SOLVER_SPEC_INVALID', `${name} key ${key}`);
}

function normalizeStep(step, sizedOnly) {
  closed(step, ['player', 'kind', 'to'], 'line step');
  if (step.player !== 0 && step.player !== 1) throw coded('SOLVER_SPEC_INVALID', 'line player');
  if (!LINE_KINDS.includes(step.kind) || (sizedOnly && !SIZED.has(step.kind))) throw coded('SOLVER_SPEC_INVALID', 'line kind');
  if (!SIZED.has(step.kind)) {
    if (step.to !== undefined && step.to !== null) throw coded('SOLVER_SPEC_INVALID', 'line amount');
    return { player: step.player, kind: step.kind };
  }
  if (typeof step.to !== 'number' || !Number.isFinite(step.to) || step.to <= 0) throw coded('SOLVER_SPEC_INVALID', 'line amount');
  return { player: step.player, kind: step.kind, to: round4(step.to) };
}

function normalizeLine(line) {
  if (line === null || line === undefined) return null;
  if (!Array.isArray(line) || line.length > SPOT_LIMITS.maxLineSteps) throw coded('SOLVER_SPEC_INVALID', 'line');
  return everyIndex(line).map((step) => normalizeStep(step, false));
}

// The elements of an array read index by index: map, some and Set skip or pass over the holes of a sparse array, so
// a hole would otherwise go through every check as if it were not there.
const everyIndex = (array) => Array.from({ length: array.length }, (_, i) => array[i]);
// A number as its normal form writes it: -0 is 0 (canonicalJson, which digests the spec, refuses -0). `+ 0` does the same
// to a number and changes no other.
const plainZero = (value) => (typeof value === 'number' ? value + 0 : value);

function normalizeUtility(utility, pot, stack) {
  if (utility === undefined || utility === null) return null;
  closed(utility, ['kind', 'stacks', 'payouts', 'seats', 'contested'], 'utility');
  if (utility.kind !== 'icm') throw coded('SOLVER_SPEC_INVALID', 'utility kind');
  if (!Array.isArray(utility.stacks) || utility.stacks.length < ICM_LIMITS.minSeats || utility.stacks.length > ICM_LIMITS.maxSeats) {
    throw coded('SOLVER_SPEC_INVALID', 'utility stacks');
  }
  const stacks = everyIndex(utility.stacks).map((value) => (typeof value === 'number' && Number.isFinite(value) ? round4(value) + 0 : NaN));
  if (!Array.isArray(utility.seats) || utility.seats.length !== 2) throw coded('SOLVER_SPEC_INVALID', 'utility seats');
  const seats = everyIndex(utility.seats).map(plainZero);
  if (!seats.every((seat) => Number.isInteger(seat) && seat >= 0 && seat < stacks.length) || seats[0] === seats[1]) throw coded('SOLVER_SPEC_INVALID', 'utility seats');
  // A seat out of the hand has chips (it would have no place to finish in otherwise); one in it may have put all in.
  stacks.forEach((value, seat) => {
    if (!(value >= (seats.includes(seat) ? 0 : SPOT_LIMITS.minStackBb) && value <= SPOT_LIMITS.maxStackBb)) throw coded('SOLVER_SPEC_INVALID', 'utility stacks');
  });
  if (Math.min(stacks[seats[0]], stacks[seats[1]]) !== stack) throw coded('SOLVER_SPEC_INVALID', 'utility stacks: the effective stack is not the spot\'s');
  if (!Array.isArray(utility.payouts) || utility.payouts.length < 1 || utility.payouts.length > stacks.length) throw coded('SOLVER_SPEC_INVALID', 'utility payouts');
  // (A share of -0 can only be last, after shares of 0 or none: it goes with the empty places below.)
  const payouts = everyIndex(utility.payouts);
  let total = 0;
  payouts.forEach((share, place) => {
    if (!Number.isSafeInteger(share) || share < 0 || (place > 0 && share > payouts[place - 1])) throw coded('SOLVER_SPEC_INVALID', 'utility payouts');
    total += share;
  });
  const { contested } = utility;
  if (contested !== undefined && !(Number.isInteger(contested) && contested >= 1 && contested < ICM_LIMITS.payoutTotal)) throw coded('SOLVER_SPEC_INVALID', 'utility contested');
  if (total !== (contested ?? ICM_LIMITS.payoutTotal)) throw coded('SOLVER_SPEC_INVALID', 'utility payouts');
  while (payouts[payouts.length - 1] === 0) payouts.pop();
  if (payouts.length === 1) {
    // (One place left to play for is chip EV too, but in the money of that place: who names it knows that and solves the chips.)
    if (contested !== undefined) throw coded('SOLVER_SPEC_INVALID', 'utility contested: one place is chip EV');
    return null;
  }
  const normalized = { kind: 'icm', stacks, payouts, seats, ...(contested === undefined ? {} : { contested }) };
  const model = icmModel({ pot, utility: normalized });
  for (const p of [0, 1]) {
    if (!(model.potValue(p, [0, 0]) >= ICM_LIMITS.minPotValue * pot)) {
      throw Object.assign(coded('SOLVER_SPEC_INVALID', 'utility: the pot is worth next to nothing to a player'), { reason: 'icm-flat' });
    }
  }
  return normalized;
}

/**
 * The normal form of a spot whose street is one of `streets`, or SOLVER_SPEC_INVALID. The lab passes the streets it
 * solves (normalizeSpec); the solver kernel (kernel-tree.js) passes every postflop street and so shares every other
 * check: the board, the pot and stack limits, the two ranges, the tree config and the line.
 */
export function normalizeSpotFields(spec, streets) {
  closed(spec, ['schemaVersion', 'street', 'board', 'pot', 'stack', 'ranges', 'tree', 'line', 'observed', 'utility'], 'spot');
  if (spec.schemaVersion !== SPOT_SCHEMA_VERSION) throw coded('SOLVER_SPEC_INVALID', 'schemaVersion');
  if (!streets.includes(spec.street)) throw coded('SOLVER_SPEC_INVALID', 'street');
  if (!Array.isArray(spec.board) || spec.board.length !== BOARD_CARDS[spec.street]) throw coded('SOLVER_SPEC_INVALID', 'board');
  const board = everyIndex(spec.board).map((card) => cardInt(card));
  if (board.some((card) => card < 0) || new Set(board).size !== board.length) throw coded('SOLVER_SPEC_INVALID', 'board');
  const number = (key) => (typeof spec[key] === 'number' && Number.isFinite(spec[key]) ? round4(spec[key]) + 0 : NaN);
  const pot = number('pot');
  const stack = number('stack');
  if (!(pot >= SPOT_LIMITS.minPotBb && pot <= SPOT_LIMITS.maxPotBb)) throw coded('SOLVER_SPEC_INVALID', 'pot');
  if (!(stack === 0 || (stack >= SPOT_LIMITS.minStackBb && stack <= SPOT_LIMITS.maxStackBb))) throw coded('SOLVER_SPEC_INVALID', 'stack');
  if (!Array.isArray(spec.ranges) || spec.ranges.length !== 2) throw coded('SOLVER_SPEC_INVALID', 'ranges');
  const utility = normalizeUtility(spec.utility, pot, stack);
  return {
    schemaVersion: SPOT_SCHEMA_VERSION,
    street: spec.street,
    board: board.map((card) => cardStr(card)),
    pot,
    stack,
    ranges: everyIndex(spec.ranges).map((range) => normalizeRange(range)),
    tree: normalizeTreeConfig(spec.tree ?? {}),
    line: normalizeLine(spec.line),
    observed: spec.observed === null || spec.observed === undefined ? null : normalizeStep(spec.observed, true),
    // A chip-EV spot has no key: its normal form, digest and description are what they were before tournaments.
    ...(utility === null ? {} : { utility }),
  };
}

/**
 * The normal form of a spot the lab solves, or SOLVER_SPEC_INVALID. A flop spot has no line and no observed action: only
 * a played hand gives a spot those, and the lab takes its turn and river decisions (from-replay.js).
 */
export function normalizeSpec(spec) {
  const normalized = normalizeSpotFields(spec, SOLVED_STREETS);
  if (normalized.street === 'flop' && (normalized.line !== null || normalized.observed !== null)) throw coded('SOLVER_SPEC_INVALID', 'a flop spot has no line');
  return normalized;
}

/** SHA-256 of the normal form: the same spot has the same digest. */
export function specDigest(normalized) {
  return hashCanonical(normalized);
}

/** Runouts whose showdown strengths the solver caches for a subgame starting on `street`. */
function runoutsFrom(street) {
  return street === 'river' ? 1 : street === 'turn' ? 48 : 49 * 24;
}

/**
 * Builds the tree and the two expanded ranges of a normalized spot and checks
 * them against the limits. Throws SOLVER_RANGE_EMPTY, SOLVER_TOO_LARGE or
 * SOLVER_LINE_INVALID. For the turn and the river: a flop spot's whole tree is
 * not built (kernel-tree.js prepareKernelSpot, lazyTree).
 *
 * A spot with a line is about one decision: `focus` is the path to it and the
 * player who makes it (see focusOf).
 */
export function prepareSpot(normalized) {
  const board = normalized.board.map((card) => cardInt(card));
  const hands = normalized.ranges.map((range) => rangeHands(range, board));
  // The same test the solver applies: some hand of one range must be dealable with some hand of the other.
  if (!hands[0].c1.length || !hands[1].c1.length || !(pairMass(hands) > 0)) throw coded('SOLVER_RANGE_EMPTY', 'the two ranges cannot be dealt together on this board');
  const deck = [];
  for (let card = 0; card < 52; card += 1) if (!board.includes(card)) deck.push(card);
  const tree = buildTree({ street: normalized.street, pot: normalized.pot, stack: normalized.stack, config: normalized.tree,
    deck, line: normalized.line, observed: normalized.observed, maxDecisions: SPOT_LIMITS.maxDecisions });
  const bytes = estimateBytes({ decisions: tree.decisions, hands: [hands[0].c1.length, hands[1].c1.length], runouts: runoutsFrom(normalized.street) });
  if (bytes > SPOT_LIMITS.maxBytes) throw coded('SOLVER_TOO_LARGE', 'the spot needs more memory than the limit');
  return { board, hands, tree, bytes, focus: focusOf(tree, normalized) };
}

/**
 * The decision a spot with a line is about, or null for a spot without one: `path` from the root to it, the player
 * who makes it and the index of the observed action (-1 without one). The line must end at a decision (a check or
 * call that closes the street leads nowhere to decide), and an observed action must be one of that decision's
 * actions; otherwise SOLVER_LINE_INVALID. `tree.root` needs only the first street: the lab passes its whole tree,
 * the solver kernel the first street's block.
 */
export function focusOf(tree, normalized) {
  if (normalized.line === null && normalized.observed === null) return null;
  const path = pathOfLine(tree, normalized.line ?? [], normalized.stack);
  let node = tree.root;
  for (const step of path ?? []) node = node.children[step];
  if (!path || node.type !== 'decision') throw coded('SOLVER_LINE_INVALID', 'the observed line does not lead to a decision');
  const observed = normalized.observed;
  if (observed && (observed.player !== node.player || actionIndex(node, observed, normalized.stack) < 0)) {
    throw coded('SOLVER_LINE_INVALID', 'the observed action is not an action of the decision');
  }
  return { path, player: node.player, observed: observed ? actionIndex(node, observed, normalized.stack) : -1 };
}
