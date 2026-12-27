// What a flop solve of the lab may be (pure): the shape its tree may have, the memory it takes, and about how long one
// iteration lasts.
//
// The shape rule decides which spots are made. It reads the tree, the pot and the stacks only, never a range or a card,
// so a refusal says nothing a chart holds. The memory rule decides which solves start: what it says comes from the
// ranges (how many hands there are), so the lab says it inside its gate only (tools/lab-service.js).
import { NODE } from './kernel-base.js';
import { spotIcm } from './icm-table.js';
import { buildTemplates, layoutOf } from './kernel-spot.js';
import { HOT_LIMIT, hotEligible, laneChoice } from './kernel-heap.js';
import { estimateKernelBytes, kernelBudget, queryArenaVectors, queryTableBytes } from './kernel-split.js';
import { VIEW_LIMITS } from './kernel-view.js';
import { TREE_PRESETS } from './presets.js';
import { normalizeTreeConfig } from './tree.js';

/**
 * The most actions a flop spot's tree may have (flopActions): the standard tree at 40BB in the pot where it has the most
 * of the presets' eight (single-raised 5, 5.5, 6, 6.5; three-bet 17, 17.5, 18, 18.5), the small blind against the big
 * blind. A test counts them all.
 */
export const FLOP_MAX_ACTIONS = 3_583_512;
/** From this starting stack on, only trees smaller than the standard one of the same pot and stack are taken. */
export const FLOP_DEEP_FROM = 60;
// Counting stops at this many template nodes. (Trees within FLOP_MAX_ACTIONS have about a thousand: a node below a deal
// stands for one of every card.)
const MAX_TEMPLATE_NODES = 20_000;
// What the flop deals from: 49 cards, whichever they are.
const DECK = Object.freeze(Array.from({ length: 49 }, (_, card) => card));

/**
 * The actions of a flop tree: over every decision of the tree the solver walks (a decision again for every card dealt
 * before it), how many actions it has. The work of an iteration and the storage are this times the hands of a player.
 * Counted on the kernel's own templates with the sizes completed as the kernel completes them, as the cells of one hand
 * a side. Infinity past MAX_TEMPLATE_NODES.
 */
export function flopActions({ pot, stack, tree }) {
  try {
    return layoutOf(buildTemplates({ street: 'flop', pot, stack, config: normalizeTreeConfig(tree), deck: DECK, maxTemplateNodes: MAX_TEMPLATE_NODES }), [1, 1]).cells;
  } catch (error) {
    if (error?.code === 'SOLVER_TOO_LARGE') return Infinity;
    throw error;
  }
}

/**
 * Whether a flop spot of this pot, stack and tree, whose players started with `depth` big blinds, is one the lab makes:
 * { actions, maxActions, taken }. `actions` is null when they were not counted to the end.
 */
export function flopShape({ pot, stack, tree, depth }) {
  const actions = flopActions({ pot, stack, tree });
  const maxActions = flopMaxActions({ pot, stack, depth });
  return { actions: Number.isFinite(actions) ? actions : null, maxActions, taken: actions <= maxActions };
}
/** The most actions a flop spot of this pot and stack may have, its players having started with `depth` big blinds. */
export function flopMaxActions({ pot, stack, depth }) {
  return depth >= FLOP_DEEP_FROM ? Math.min(FLOP_MAX_ACTIONS, flopActions({ pot, stack, tree: { ...TREE_PRESETS.standard } }) - 1) : FLOP_MAX_ACTIONS;
}
/**
 * flopShape of a flop spot as the kernel prepared it (kernel-tree.js prepareKernelSpot): the actions of its own templates,
 * which a played decision's line and the size it took are part of (#445 PR-D; counted without them, its tree would be
 * taken for smaller than it is). The same rule of how many it may have.
 */
export function kernelShape(kernelSpot, depth) {
  const actions = layoutOf(kernelSpot.templateSet, [1, 1]).cells;
  const maxActions = flopMaxActions({ pot: kernelSpot.pot, stack: kernelSpot.stack, depth });
  return { actions, maxActions, taken: actions <= maxActions };
}

/**
 * Whether the flop solves of the lab run their hot loops in WebAssembly (kernel-hot.js), and how large a heap may be: what
 * is solved, what is admitted and the time that is said all follow it. `false` puts all three back on the JavaScript
 * kernel (a study service that is running keeps the numbers it loaded: it has to be started again).
 */
export const FLOP_HOT = Object.freeze({ limit: HOT_LIMIT });

/**
 * What the solver child of a flop solve holds besides its solver and its queries: node itself, the watching thread, the
 * tree as far as it was read (tools/lab-solver-job.js FLOP_LAZY_NODES: 107 MiB at that many nodes), the tables of the hands
 * and the answers it keeps. Measured (#445, Node 22 and 26, one to five threads, 5BB to 100BB): at its largest, with six
 * questions answered and so little of the tree read, a child took 229 to 294 MiB less than flopBytes says.
 */
export const FLOP_CHILD_BYTES = 256 * 1024 ** 2;

/**
 * What the queries of a flop solve hold at most, on `threads` workers: an answer reads the strategies of a path's
 * decisions and one node's, the values of that node's actions, and the reach they were asked with (kernel-view.js
 * VIEW_LIMITS); the main thread keeps them, and a second set while they arrive. A part that answers has the vectors it
 * answers with, and what it keeps from its first query on: its arena and its tables. The heaps of a shard share
 * them (`shares`: the holders of a shard in kernel-split.js kernelBudget's `hot`, or null); one in heaps is never counted
 * for less than one on ordinary arrays.
 */
export function flopQueryBytes(kernelSpot, threads, shares = null) {
  const { templateSet, layout } = kernelSpot;
  const hands = Math.max(layout.counts[0], layout.counts[1]);
  let actions = 1;
  for (const T of templateSet.templates) for (let node = 0; node < T.size; node += 1) if (T.kind[node] === NODE.DECISION && T.childCount[node] > actions) actions = T.childCount[node];
  const reach = 8 * hands;
  const answer = actions * reach;
  // The lanes the solve runs with: none for a tournament spot's utility (kernel-split.js estimateKernelBytes).
  const choice = laneChoice(templateSet.templates, null, spotIcm(kernelSpot) !== null);
  const part = (shard) => queryArenaVectors(kernelSpot, choice, shard) * reach + queryTableBytes(kernelSpot);
  const main = 2 * (VIEW_LIMITS.strategies + VIEW_LIMITS.valueDecisions) * answer + 3 * reach;
  const shard = part(true);
  const kept = (h) => Math.max(shard, shares?.[h]?.hot?.kept ?? 0);
  // One worker has both parts; of more, each has a shard and the main thread the upper part.
  if (threads <= 1) return main + answer + part(false) + kept(0) + 2 * reach;
  let bytes = main + answer + part(false);
  for (let h = 0; h < threads; h += 1) bytes += answer + kept(h) + 2 * reach;
  return bytes;
}

/**
 * Everything a flop solve on `threads` workers holds at once, in bytes. No copy of the storage is made: the workers answer.
 * With `hot`, what one that may be hot is admitted with (kernelBudget); without, what the JavaScript kernel takes.
 */
export function flopBytes(kernelSpot, threads, hot = FLOP_HOT) {
  if (!hot || !flopHot(kernelSpot)) return estimateKernelBytes(kernelSpot, { threads }).total + FLOP_CHILD_BYTES + flopQueryBytes(kernelSpot, threads);
  const budget = kernelBudget(kernelSpot, { threads, hot });
  return budget.total + FLOP_CHILD_BYTES + flopQueryBytes(kernelSpot, threads, threads === 0 ? [budget.hot.coordinator] : budget.hot.workers);
}
/** Whether a flop solve of the spot can be hot at all: one in chips can, a tournament spot's cannot. */
const flopHot = (kernelSpot) => hotEligible({ spot: kernelSpot, general: spotIcm(kernelSpot) !== null });

/**
 * Whether a flop solve fits in `limit` bytes, on the most workers up to `threads` with which it does: { fits, threads,
 * bytes, limit, hot }. Heaps are whole pages and take a little more than arrays, so one that may be hot is asked for twice:
 * first as hot, on as many workers as that fits on, then, if it fits on none, as the JavaScript kernel solves it (`hot`
 * false). What was admitted before there were heaps still is. One that does not fit on one worker says what one takes.
 * (Of more workers than the flop deals cards none gets a shard: kernel-split.js planSplit makes no more.)
 */
export function admitFlop(kernelSpot, { threads, limit, hot = FLOP_HOT }) {
  const most = Math.max(1, Math.min(threads, kernelSpot.templateSet.deck.length));
  for (const way of hot && flopHot(kernelSpot) ? [hot, false] : [false]) {
    for (let count = most; count >= 1; count -= 1) {
      const bytes = flopBytes(kernelSpot, count, way);
      if (bytes <= limit) return { fits: true, threads: count, bytes, limit, hot: way !== false };
      if (count === 1 && way === false) return { fits: false, threads: 1, bytes, limit, hot: false };
    }
  }
  throw new Error('unreachable');
}

/**
 * The same of a solve whose workers are chosen (the solver child, told how many by the service that admitted it):
 * { fits, bytes, hot, reason }. `reason` is 'not-admitted' for one that could be hot and fits only as the JavaScript kernel
 * solves it. A service that was started before this code admits by the numbers it loaded: here the limit is checked
 * again with what will run, and fewer workers are never chosen: a count that admitFlop never gives (none, more than the
 * flop deals cards, or no whole number) does not fit.
 */
export function admitFlopAt(kernelSpot, { threads, limit, hot = FLOP_HOT }) {
  const may = hot && flopHot(kernelSpot);
  if (!Number.isInteger(threads) || threads < 1 || threads > kernelSpot.templateSet.deck.length) return { fits: false, bytes: flopBytes(kernelSpot, 1, false), hot: false, reason: null };
  if (may) {
    const bytes = flopBytes(kernelSpot, threads, hot);
    if (bytes <= limit) return { fits: true, bytes, hot: true, reason: null };
  }
  const bytes = flopBytes(kernelSpot, threads, false);
  return { fits: bytes <= limit, bytes, hot: false, reason: may ? 'not-admitted' : null };
}

// An iteration's time on this project's reference machine (an Apple M-series with five performance cores; #445): the
// nanoseconds a cell takes on one thread, and how many times faster more threads are. Between what Node 26 and Node 22 took
// for the light tree at 40BB and 100BB and the standard one at 20BB, the measurement every twentieth iteration included: on one
// thread 10.3 to 17.1 ns a cell, on five 2.2 to 3.2. (A tree of ten million cells takes twice as long a cell.)
const NS_PER_CELL = 12.5;
// With the hot loops (#502, Node 26, the same spots and two smaller ones): 3.1 to 3.8 on one thread.
const HOT_NS_PER_CELL = 3.6;
const SPEEDUP = Object.freeze([1, 2, 2.9, 3.6, 4.4]);
// A tournament spot's terminals are valued by its prize model and the JavaScript kernel solves it, without lanes: said as
// twice what chips take that kernel (#445 PR-D, a ruling). It is on the long side: on the flop an iteration took about 1.2
// to 1.3 times the number said of the JavaScript kernel in chips, on the turn and river 1.3 to 1.6 times one in chips (#502).
export const ICM_FACTOR = 2;
/**
 * About how long one iteration over `cells` cells lasts on `threads` threads, in ms: an order of magnitude, not a promise.
 * `utility` 'icm' is a tournament spot's: the rounded number of the JavaScript kernel in chips, ICM_FACTOR times. In chips
 * it is said as `hot` solves are, whoever asks: one that then runs on the JavaScript kernel takes longer.
 */
export function perIterationMs(cells, threads, utility = 'chip', hot = FLOP_HOT) {
  const at = Math.min(threads, SPEEDUP.length) - 1;
  const rounded = (nanoseconds) => Math.round(cells * nanoseconds / SPEEDUP[at] / 1e6);
  return utility === 'icm' ? rounded(NS_PER_CELL) * ICM_FACTOR : rounded(hot ? HOT_NS_PER_CELL : NS_PER_CELL);
}
