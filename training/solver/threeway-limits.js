// Which three-player spots the lab solves (pure): how large a tree may be, the memory a solve takes and about how long it lasts.
//
// A spot is taken by the name of its tree, by how many ends that very tree has and by how many hands the three ranges have
// together: THREEWAY_CLASSES lists for each street and name the spots that were solved in the time meant for them, and what is
// taken is no larger than one of these, in its ends and in ends times hands. Anything else borrows no numbers from them: it
// is refused, and what is said of its time is a lower bound. (The starting stack does not decide the size: with a pot of 9 BB
// and 17.5 behind a flop has 547,143 ends, with a pot of 8.5 one more bet can be all in and it has 943,455.)
//
// What is estimated is the time on the machine and of the boards the numbers were measured on. How many iterations a solve takes
// depends on the board as well, and not every board was tried: a solve that was taken may last longer than was said of it. What
// runs it stops it at its deadline, short of the target, and the gains say how much each player could still win.
import { estimateThreewayBytes } from './threeway-split.js';
import { THREEWAY_SCHEMA_VERSION, THREEWAY_SIDE_POT_VERSION, normalizeThreewaySpot, prepareThreewaySpot } from './threeway-spot.js';

/** How long a solve may last, in ms: what runs it stops it then, whatever it has reached. */
export const THREEWAY_DEADLINES = Object.freeze({ flop: 1_800_000, turn: 300_000, river: 300_000 });

/**
 * The least an end takes one thread, per hand of the three ranges together: ns, by street. Nine tenths of the least there was in any solve
 * that was measured, for the boards that were not. It decides nothing about what is taken: only the least time that is said of a size that is not.
 */
export const THREEWAY_FASTEST = Object.freeze({ flop: 33, turn: 28, river: 35 });
const size = (maxEnds, hands, nanos, iterations, measured = true) => Object.freeze({ maxEnds, maxWork: maxEnds * hands, nanos, iterations, measured });
/**
 * By street and tree, the sizes: a spot belongs to the first with room for its ends and its hands. None has less room for ends than the one
 * before it; one with more ends may have been solved for so many fewer hands that it has less room for both together (the medium flop below).
 *   maxEnds     the ends of the trees that were solved for it
 *   maxWork     the most of ends times the hands of the three ranges together, over the solves of such a tree (`size` takes the hands)
 *   nanos       what an end takes one thread, per hand of the three ranges together: the most of its spots, and 5 % more
 *   iterations  how many the slowest of its spots in chips took until no player could gain more than 0.3 % of the pot
 *   measured    false: its spots did not come to 0.5 % of the pot in the time meant for them, and are refused. What is said of
 *               them is a least: `nanos` is that of the street. `iterations`, the fewest that one of them did, is not said: ranges
 *               that are nearly one hand each take fewer
 * Three things were settled after the numbers were seen, and not as the rules written down before them say:
 *   - The medium flop of 688,563 ends is two sizes, by the hands. Two spots were solved: 962 hands, on 2s3s4s, were at 0.5 % of the
 *     pot after 1,020 s and took 160 iterations to 0.3 %; 1,388 hands were there after 703 s, in 80. As one size it would be said to take 1,388 hands
 *     160 iterations, 2,152 s, and what was solved in 703 s would be refused by the deadline. For a board as slow as the first with up to 1,388 hands
 *     nothing was measured. Worked out, not measured: 1,020 s x 1,388 / 962 is about 1,470 s, within the 1,500 meant for it and the deadline of 1,800.
 *   - Rivers on which everybody ties are left out of `nanos`: a royal flush on the board takes 546 ns, four deuces and an ace 243, any other
 *     river 40 to 102. With them every medium river would be said to take about ten times what it does. What is said of those two is
 *     short by as much; no spot is refused or taken for it, as a river is far from its deadline.
 */
export const THREEWAY_CLASSES = Object.freeze({
  flop: Object.freeze({
    small: Object.freeze([size(73_062, 1523, 68, 20), size(73_062, 3528, 64, 20), size(547_143, 1388, 42, 120)]),
    medium: Object.freeze([size(73_062, 1523, 68, 20), size(73_062, 3528, 64, 20), size(688_563, 962, 45, 160), size(688_563, 1388, 43, 80)]),
    large: Object.freeze([]),
  }),
  turn: Object.freeze({
    small: Object.freeze([size(5385, 1346, 62, 80), size(11_433, 1506, 78, 120), size(11_433, 3384, 39, 120)]),
    medium: Object.freeze([size(7407, 1346, 50, 80), size(41_532, 1506, 41, 160)]),
    large: Object.freeze([size(7407, 1346, 53, 60), size(36_813, 1506, 50, 180), size(47_898, 1346, 39, 180)]),
  }),
  river: Object.freeze({
    small: Object.freeze([size(19, 1325, 102, 40), size(31, 1325, 74, 80), size(31, 3243, 72, 60)]),
    medium: Object.freeze([size(13, 1325, 102, 40), size(73, 3243, 61, 100)]),
    large: Object.freeze([size(13, 1325, 102, 40), size(97, 1325, 59, 100), size(181, 3243, 58, 120)]),
  }),
  // The same of the spots whose side pot is played for (threeway-spot.js version 2): an end with two pots takes longer.
  sidePots: Object.freeze({
    flop: Object.freeze({
      small: Object.freeze([size(101_286, 1388, 61, 20), size(101_286, 3528, 79, 20), size(436_156, 1388, 63, 40)]),
      medium: Object.freeze([size(129_510, 1388, 66, 20), size(129_510, 3528, 76, 20), size(327_474, 1388, 66, 20)]),
      large: Object.freeze([]),
    }),
    turn: Object.freeze({
      small: Object.freeze([size(11_433, 1506, 49, 140), size(11_433, 3384, 42, 120)]),
      medium: Object.freeze([size(21_666, 1346, 43, 120), size(42_684, 1506, 43, 160)]),
      large: Object.freeze([size(23_935, 1346, 47, 100), size(47_851, 1506, 51, 160)]),
    }),
    river: Object.freeze({
      small: Object.freeze([size(31, 3243, 84, 80)]),
      medium: Object.freeze([size(73, 3243, 79, 200)]),
      large: Object.freeze([size(181, 3243, 65, 140)]),
    }),
  }),
});
/** How many times faster two to five workers are than one; more count as five. A river is solved by one. */
export const THREEWAY_SPEEDUP = Object.freeze({ flop: Object.freeze([1, 1.74, 2.52, 3.1, 3.71]), turn: Object.freeze([1, 1.92, 2.81, 3.57, 3.92]), river: Object.freeze([1]) });
/**
 * How much longer an iteration is in a tournament spot than the chip times above say, by street: what is below a fold counts too, and who
 * wins it. Those times are of the sums before issue 548; with the sums since, a tournament spot takes up to 1.9 times what the chip spot
 * took before on the flop, 2.16 on the turn (three aces) and 2.3 on the river (two pairs, where many hands tie and the chip time above is
 * somewhat short as well). The next tenth above; no flop on which many hands tie was measured, and it has the number of the turn. It was one
 * number until this was measured: a river lasts seconds, and turns would have been refused for it. On a river that everybody ties on it is
 * 3 times. It says whether a solve may start; what ends one that takes longer is its deadline.
 */
export const THREEWAY_ICM_FACTOR = Object.freeze({ flop: 2.6, turn: 2.2, river: 2.4, sidePots: Object.freeze({ flop: 2.3, turn: 2.3, river: 2.4 }) });
/** The gains are looked at every twentieth iteration: six traversals, and one iteration's work again. */
const CHECKED = 1.16;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
// The sizes of a tree. A spot whose side pot is played for (threeway-spot.js version 2) is of none of the sizes of those without one, whatever its
// ends and hands: its own stand under `sidePots`.
const sizesOf = (classes, { street, tree, sidePots = false }) => (sidePots ? classes.sidePots : classes)?.[street]?.[tree] ?? [];
const icmFactor = ({ street, sidePots = false }) => (sidePots ? THREEWAY_ICM_FACTOR.sidePots : THREEWAY_ICM_FACTOR)[street];
const speedup = (street, threads) => THREEWAY_SPEEDUP[street][Math.min(threads, THREEWAY_SPEEDUP[street].length) - 1];

/** The size a spot belongs to, or null: { maxEnds, maxWork, nanos, iterations, measured }. `hands`: of the three ranges together; `sidePots`: threeway-spot.js. */
export function threewayClass({ street, tree, sidePots, ends, hands }, classes = THREEWAY_CLASSES) {
  return sizesOf(classes, { street, tree, sidePots }).find(({ maxEnds, maxWork }) => ends <= maxEnds && ends * hands <= maxWork) ?? null;
}

/** Whether the lab solves a tree of this name with so many ends for ranges of so many hands. */
export function threewayTaken(shape, classes = THREEWAY_CLASSES) {
  return threewayClass(shape, classes)?.measured === true;
}

/** The most ends a tree of this name may have on a street; 0: no tree of this name is solved there. */
export function threewayMostEnds({ street, tree, sidePots }, classes = THREEWAY_CLASSES) {
  return sizesOf(classes, { street, tree, sidePots }).reduce((most, { maxEnds, measured }) => (measured ? Math.max(most, maxEnds) : most), 0);
}

/** How many hands the three ranges may have together for a tree of this name with so many ends; 0: the lab does not solve it. */
export function threewayHands({ street, tree, sidePots, ends }, classes = THREEWAY_CLASSES) {
  return sizesOf(classes, { street, tree, sidePots }).reduce((most, { maxEnds, maxWork, measured }) => (measured === true && ends <= maxEnds ? Math.max(most, Math.floor(maxWork / ends)) : most), 0);
}

/**
 * Which game the lab makes of a spot somebody asks for, where the stacks leave a side pot: { spec, spot }, its normal form and what a solve of
 * it is made of (threeway-spot.js). The side pot is played for (version 2) where that tree is of a size that is solved for so many hands. Where
 * it is not, and the game without it (version 1, which is there up to 1 BB of a side pot) comes nearer to being taken, it is that one, and its
 * `approximate` says so. Where neither is taken it is the one whose tree would be, for fewer hands, and else the one with its side pot:
 * admitThreeway then says why not. Without a side pot there is one game, and no choice.
 *
 * It reads the trees, the hands and the sizes alone: not the workers, the memory or a game being played, on which the same request would be
 * another game from one time to the next. Which version `asked` has does not matter, so edited ranges go through it again as the spot itself did.
 */
export function threewayPlan(asked, classes = THREEWAY_CLASSES) {
  const { sidePot: _said, ...fields } = asked;
  const made = (version) => { const spec = normalizeThreewaySpot({ ...fields, ...version }); return { spec, spot: prepareThreewaySpot(spec) }; };
  const exact = made({ schemaVersion: THREEWAY_SIDE_POT_VERSION, sidePot: 'exact' });
  if (!exact.spot.sidePots) return exact;
  let capped;
  try { capped = made({ schemaVersion: THREEWAY_SCHEMA_VERSION }); } catch (error) { if (error.reason === 'side-pot') return exact; throw error; }
  // 2: taken; 1: its tree is, for fewer hands; 0: no such tree is.
  const near = ({ spot }) => {
    const shape = { street: spot.street, tree: spot.tree, sidePots: spot.sidePots, ends: spot.layout.ends };
    const hands = spot.hands.reduce((sum, h) => sum + h.c1.length, 0);
    return threewayTaken({ ...shape, hands }, classes) ? 2 : threewayHands(shape, classes) > 0 ? 1 : 0;
  };
  return near(capped) > near(exact) ? capped : exact;
}

/**
 * At which of the starting stacks the lab offers (threeway-presets.js) its chip spots are of a size that is solved, by street and
 * tree: `all`, at every one (whoever is in, whatever the line and the ante); `some`, at some; at any other, none. It says what
 * can be picked. What decides is the tree of the very spot (threewayHands), and then the ranges, the threads and the memory.
 * test/solver-threeway-presets.test.js counts it again from the trees, of tournaments too.
 */
const takes = (all, some = []) => Object.freeze({ all: Object.freeze(all), some: Object.freeze(some) });
const EVERY_DEPTH = [5, 10, 20, 40, 60, 100, 150, 200];
export const THREEWAY_TAKES = Object.freeze({
  flop: Object.freeze({ small: takes([5, 10], [20]), medium: takes([5, 10], [20]), large: takes([]) }),
  turn: Object.freeze({ small: takes([...EVERY_DEPTH]), medium: takes([...EVERY_DEPTH]), large: takes([5, 10, 20], [40, 60, 100]) }),
  river: Object.freeze({ small: takes([...EVERY_DEPTH]), medium: takes([...EVERY_DEPTH]), large: takes([...EVERY_DEPTH]) }),
  // The same of spots that are played for a side pot, by the smallest of the three starting stacks, whatever the two others are: which of those
  // above it there are decides too, so that few flops are taken at every one. (Above, a spot whose side pot is left out counts as taken.)
  sidePots: Object.freeze({
    flop: Object.freeze({ small: takes([], [5, 10]), medium: takes([], [5]), large: takes([]) }),
    turn: Object.freeze({ small: takes([...EVERY_DEPTH]), medium: takes([...EVERY_DEPTH]), large: takes([5], [10, 20, 40, 60]) }),
    river: Object.freeze({ small: takes([...EVERY_DEPTH]), medium: takes([...EVERY_DEPTH]), large: takes([...EVERY_DEPTH]) }),
  }),
});

/**
 * What a spot (threeway-spot.js threewaySpotOf) takes on `threads` workers: { decisions, ends, hands, cells, bytes, perIterationMs,
 * solveMs, solveBound }. `solveBound` says what `solveMs` is:
 *   'about'      the size was solved to the target: its time, somewhat rounded up
 *   'at-least'   it was not: the time of one iteration at the fastest seen on this street. No solve ends before its first, and one
 *                may end with it: it is measured at the last iteration it was asked for, and that may be the first
 */
export function threewayEstimate(spot, { threads }, classes = THREEWAY_CLASSES) {
  const { street, layout } = spot;
  const hands = spot.hands.reduce((sum, h) => sum + h.c1.length, 0);
  const shape = { street, tree: spot.tree, sidePots: spot.sidePots, ends: layout.ends, hands };
  const taken = threewayTaken(shape, classes);
  const { nanos, iterations } = threewayClass(shape, classes) ?? { nanos: THREEWAY_FASTEST[street] };
  const perIterationMs = (layout.ends * hands * nanos) / speedup(street, threads) / 1e6 * (taken && spot.utility !== null ? icmFactor(shape) : 1);
  const estimate = { decisions: layout.decisionInstances, ends: layout.ends, hands, cells: layout.cells, bytes: estimateThreewayBytes(spot, { threads }).total,
    perIterationMs, solveMs: taken ? perIterationMs * iterations * CHECKED : perIterationMs, solveBound: taken ? 'about' : 'at-least' };
  for (const key of ['decisions', 'ends', 'hands', 'cells', 'bytes', 'perIterationMs', 'solveMs']) {
    if (!(estimate[key] > 0 && estimate[key] < Infinity)) throw coded('SOLVER_INTERNAL', `an estimate without its ${key}`);
  }
  return estimate;
}

/**
 * Whether a solve of the spot may start, on the most workers up to `threads` with which it stays within `limit` bytes:
 *   { fits, reason, threads, limit, limitMs, mostHands, ...threewayEstimate on those workers }
 * `mostHands` is threewayHands of its tree. `reason` is the first of these that holds, or null:
 *   'threeway-tree'   the tree is too large for its name, or the name is not solved on this street, whatever the ranges
 *   'threeway-game'   a flop while a game is being played (`playing`): the game leaves the solver one thread
 *   'memory'          it does not fit on one worker either
 *   'threeway-time'   the ranges have more hands than were solved in time with such a tree, or on these workers it would not be
 *                     done by the deadline (THREEWAY_DEADLINES)
 */
export function admitThreeway(spot, { threads, limit, playing = false }, classes = THREEWAY_CLASSES) {
  if (!Number.isInteger(threads) || threads < 1 || !(limit > 0)) throw coded('SOLVER_INTERNAL', 'threads or limit');
  let count = spot.street === 'river' ? 1 : Math.min(threads, spot.templateSet.deck.length);
  while (count > 1 && estimateThreewayBytes(spot, { threads: count }).total > limit) count -= 1;
  const estimate = threewayEstimate(spot, { threads: count }, classes);
  const limitMs = THREEWAY_DEADLINES[spot.street];
  const mostHands = threewayHands({ street: spot.street, tree: spot.tree, sidePots: spot.sidePots, ends: estimate.ends }, classes);
  const reason = mostHands === 0 ? 'threeway-tree'
    : playing && spot.street === 'flop' ? 'threeway-game'
      : estimate.bytes > limit ? 'memory'
        : estimate.solveBound !== 'about' || estimate.solveMs > limitMs ? 'threeway-time' : null;
  return { fits: reason === null, reason, threads: count, limit, limitMs, mostHands, ...estimate };
}
