// Which three-player spots the lab solves (pure): how large a tree may be, the memory a solve takes and about how long it lasts.
//
// A tree is taken by its name and by how many ends the tree of the very spot has, never by a range: THREEWAY_CLASSES lists
// for each street and name the sizes that were solved to the target, with what those solves took. A size nobody solved borrows no
// numbers from another: it is refused, and what is said of its time is a lower bound. (The starting stack does not decide
// the size: with a pot of 9 BB and 17.5 behind a flop has 547,143 ends, with a pot of 8.5 one more bet can be all in and it
// has 943,455.)
//
// What is estimated is the time on the machine the numbers were measured on. A slower one may run into the deadline of a solve
// that was taken; the solve then stops short of its target and says how much each player could still gain.
import { estimateThreewayBytes } from './threeway-split.js';

/** When a solve stops whatever it has reached, in ms. */
export const THREEWAY_DEADLINES = Object.freeze({ flop: 1_800_000, turn: 300_000, river: 300_000 });

const size = (maxEnds, nanos, iterations, measured = true) => Object.freeze({ maxEnds, nanos, iterations, measured });
/**
 * By street and tree, the sizes in rising order; a spot belongs to the first with room for its ends.
 *   maxEnds     the ends of the trees that were solved for it
 *   nanos       what an end takes one thread, per hand of the three ranges together
 *   iterations  how many the slowest of its spots took until no player could gain more than 0.3 % of the pot
 *   measured    false: solved until the deadline without getting there (`iterations` is then what it did); refused
 */
export const THREEWAY_CLASSES = Object.freeze({
  flop: Object.freeze({
    small: Object.freeze([size(73_062, 70, 80), size(547_143, 70, 80)]),
    medium: Object.freeze([size(73_062, 70, 80), size(688_563, 77, 100)]),
    large: Object.freeze([]),
  }),
  turn: Object.freeze({
    small: Object.freeze([size(11_433, 70, 100)]),
    medium: Object.freeze([size(41_532, 77, 140)]),
    large: Object.freeze([size(47_898, 77, 160)]),
  }),
  river: Object.freeze({
    small: Object.freeze([size(31, 70, 140)]),
    medium: Object.freeze([size(73, 77, 140)]),
    large: Object.freeze([size(181, 77, 140)]),
  }),
});
/** How many times faster two to five workers are than one; more count as five. A river is solved by one. */
export const THREEWAY_SPEEDUP = Object.freeze({ flop: Object.freeze([1, 1.9, 2.8, 3.7, 4.6]), turn: Object.freeze([1, 1.8, 2.5, 3.1, 3.7]), river: Object.freeze([1]) });
/** How much longer an iteration is in a tournament spot, at the most: what is below a fold counts too, and who wins it. */
export const THREEWAY_ICM_FACTOR = 2;
/** The gains are looked at every twentieth iteration: six traversals, and one iteration's work again. */
const CHECKED = 1.14;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
const speedup = (street, threads) => THREEWAY_SPEEDUP[street][Math.min(threads, THREEWAY_SPEEDUP[street].length) - 1];

/** The size a tree belongs to, or null: { maxEnds, nanos, iterations, measured }. Reads no range. */
export function threewayClass({ street, tree, ends }, classes = THREEWAY_CLASSES) {
  return classes[street]?.[tree]?.find(({ maxEnds }) => ends <= maxEnds) ?? null;
}

/** Whether a tree of this name with so many ends is one the lab solves. */
export function threewayTaken(shape, classes = THREEWAY_CLASSES) {
  return threewayClass(shape, classes)?.measured === true;
}

/**
 * What a spot (threeway-spot.js threewaySpotOf) takes on `threads` workers: { decisions, ends, cells, bytes, perIterationMs, solveMs,
 * solveBound }. `solveBound` says what `solveMs` is:
 *   'about'      the size was solved to the target: its time, somewhat rounded up
 *   'at-least'   it was not: the least that a tree of so many ends took on this street, for the iterations it did (or, of
 *                a size nobody tried, the fewest any took). Never more than the solve would take
 */
export function threewayEstimate(spot, { threads }, classes = THREEWAY_CLASSES) {
  const { street, layout } = spot;
  const hands = spot.hands.reduce((sum, h) => sum + h.c1.length, 0);
  const shape = { street, tree: spot.tree, ends: layout.ends };
  const found = threewayClass(shape, classes);
  const taken = threewayTaken(shape, classes);
  const known = Object.values(classes[street]).flat();
  const least = (key) => known.reduce((low, one) => Math.min(low, one[key]), Infinity);
  const nanos = taken ? found.nanos : least('nanos');
  const iterations = taken ? found.iterations * CHECKED : (found?.iterations ?? least('iterations'));
  const perIterationMs = (layout.ends * hands * nanos) / speedup(street, threads) / 1e6 * (taken && spot.utility !== null ? THREEWAY_ICM_FACTOR : 1);
  const estimate = { decisions: layout.decisionInstances, ends: layout.ends, cells: layout.cells, bytes: estimateThreewayBytes(spot, { threads }).total,
    perIterationMs, solveMs: perIterationMs * iterations, solveBound: taken ? 'about' : 'at-least' };
  for (const key of ['decisions', 'ends', 'cells', 'bytes', 'perIterationMs', 'solveMs']) {
    if (!(estimate[key] > 0 && estimate[key] < Infinity)) throw coded('SOLVER_INTERNAL', `an estimate without its ${key}`);
  }
  return estimate;
}

/**
 * Whether a solve of the spot may start, on the most workers up to `threads` with which it stays within `limit` bytes:
 *   { fits, reason, threads, limit, limitMs, ...threewayEstimate on those workers }
 * `reason` is the first of these that holds, or null:
 *   'threeway-tree'   the tree is too large for its name, or the name is not solved on this street
 *   'threeway-game'   a flop while a game is being played (`playing`): the game leaves the solver one thread
 *   'memory'          it does not fit on one worker either
 *   'threeway-time'   on these workers it would not be done by the deadline (THREEWAY_DEADLINES)
 */
export function admitThreeway(spot, { threads, limit, playing = false }, classes = THREEWAY_CLASSES) {
  if (!Number.isInteger(threads) || threads < 1 || !(limit > 0)) throw coded('SOLVER_INTERNAL', 'threads or limit');
  let count = spot.street === 'river' ? 1 : Math.min(threads, spot.templateSet.deck.length);
  while (count > 1 && estimateThreewayBytes(spot, { threads: count }).total > limit) count -= 1;
  const estimate = threewayEstimate(spot, { threads: count }, classes);
  const limitMs = THREEWAY_DEADLINES[spot.street];
  const reason = estimate.solveBound !== 'about' ? 'threeway-tree'
    : playing && spot.street === 'flop' ? 'threeway-game'
      : estimate.bytes > limit ? 'memory'
        : estimate.solveMs > limitMs ? 'threeway-time' : null;
  return { fits: reason === null, reason, threads: count, limit, limitMs, ...estimate };
}
