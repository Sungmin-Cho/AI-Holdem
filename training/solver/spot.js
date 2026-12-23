// A solver spot: everything the solver needs to build and solve one heads-up
// postflop subgame (pure). The normal form of a spot has one byte
// representation, so its digest names the solve.
import { cardInt, cardStr } from '../../shared/poker-eval.js';
import { hashCanonical } from '../../shared/decision-observation.js';
import { BOARD_CARDS, TREE_LIMITS, actionIndex, buildTree, normalizeTreeConfig, pathOfLine } from './tree.js';
import { normalizeRange, rangeHands } from './ranges.js';
import { estimateBytes, pairMass } from './cfr.js';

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

/**
 * The normal form of a spot whose street is one of `streets`, or SOLVER_SPEC_INVALID. The lab passes the streets it
 * solves (normalizeSpec); the solver kernel (kernel-tree.js) passes every postflop street and so shares every other
 * check: the board, the pot and stack limits, the two ranges, the tree config and the line.
 */
export function normalizeSpotFields(spec, streets) {
  closed(spec, ['schemaVersion', 'street', 'board', 'pot', 'stack', 'ranges', 'tree', 'line', 'observed'], 'spot');
  if (spec.schemaVersion !== SPOT_SCHEMA_VERSION) throw coded('SOLVER_SPEC_INVALID', 'schemaVersion');
  if (!streets.includes(spec.street)) throw coded('SOLVER_SPEC_INVALID', 'street');
  if (!Array.isArray(spec.board) || spec.board.length !== BOARD_CARDS[spec.street]) throw coded('SOLVER_SPEC_INVALID', 'board');
  const board = everyIndex(spec.board).map((card) => cardInt(card));
  if (board.some((card) => card < 0) || new Set(board).size !== board.length) throw coded('SOLVER_SPEC_INVALID', 'board');
  const number = (key) => (typeof spec[key] === 'number' && Number.isFinite(spec[key]) ? round4(spec[key]) : NaN);
  const pot = number('pot');
  const stack = number('stack');
  if (!(pot >= SPOT_LIMITS.minPotBb && pot <= SPOT_LIMITS.maxPotBb)) throw coded('SOLVER_SPEC_INVALID', 'pot');
  if (!(stack === 0 || (stack >= SPOT_LIMITS.minStackBb && stack <= SPOT_LIMITS.maxStackBb))) throw coded('SOLVER_SPEC_INVALID', 'stack');
  if (!Array.isArray(spec.ranges) || spec.ranges.length !== 2) throw coded('SOLVER_SPEC_INVALID', 'ranges');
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
