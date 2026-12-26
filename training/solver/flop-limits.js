// What a flop solve of the lab may be (pure): the shape its tree may have, the memory it takes, and about how long one
// iteration lasts.
//
// The shape rule decides which spots are made. It reads the tree, the pot and the stacks only, never a range or a card,
// so a refusal says nothing a chart holds. The memory rule decides which solves start: what it says comes from the
// ranges (how many hands there are), so the lab says it inside its gate only (tools/lab-service.js).
import { NODE } from './kernel-base.js';
import { spotIcm } from './icm-table.js';
import { buildTemplates, layoutOf } from './kernel-spot.js';
import { estimateKernelBytes, queryArenaVectors, queryTableBytes } from './kernel-split.js';
import { laneChoice } from './kernel.js';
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
 * answers with, and what it keeps from its first query on: its arena and its tables.
 */
export function flopQueryBytes(kernelSpot, threads) {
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
  // One worker has both parts; of more, each has a shard and the main thread the upper part.
  if (threads <= 1) return main + answer + part(false) + part(true) + 2 * reach;
  return main + answer + part(false) + threads * (answer + part(true) + 2 * reach);
}

/** Everything a flop solve on `threads` workers holds at once, in bytes. No copy of the storage is made: the workers answer. */
export const flopBytes = (kernelSpot, threads) => estimateKernelBytes(kernelSpot, { threads }).total + FLOP_CHILD_BYTES + flopQueryBytes(kernelSpot, threads);

/**
 * Whether a flop solve fits in `limit` bytes, on the most workers up to `threads` with which it does: { fits, threads,
 * bytes, limit }. One that does not fit on one says what one takes. (Of more workers than the flop deals cards none gets
 * a shard: kernel-split.js planSplit makes no more.)
 */
export function admitFlop(kernelSpot, { threads, limit }) {
  for (let count = Math.min(threads, kernelSpot.templateSet.deck.length); count > 1; count -= 1) {
    const bytes = flopBytes(kernelSpot, count);
    if (bytes <= limit) return { fits: true, threads: count, bytes, limit };
  }
  const bytes = flopBytes(kernelSpot, 1);
  return { fits: bytes <= limit, threads: 1, bytes, limit };
}

// An iteration's time on this project's reference machine (an Apple M-series with five performance cores; #445): the
// nanoseconds a cell takes on one thread, and how many times faster more threads are. Between what Node 26 and Node 22 took
// for the light tree at 40BB and 100BB and the standard one at 20BB, the measurement every twentieth iteration included: on one
// thread 10.3 to 17.1 ns a cell, on five 2.2 to 3.2. (A tree of ten million cells takes twice as long a cell.)
const NS_PER_CELL = 12.5;
const SPEEDUP = Object.freeze([1, 2, 2.9, 3.6, 4.4]);
// A tournament spot's terminals are valued by its prize model and its kernel runs without lanes: about twice as long an
// iteration as in chips (#445 PR-D, the ruling of the measurement that confirms it). A rougher number than the chips'.
export const ICM_FACTOR = 2;
/**
 * About how long one iteration over `cells` cells lasts on `threads` threads, in ms: an order of magnitude, not a promise.
 * `utility` 'icm' is a tournament spot's: the rounded number in chips, ICM_FACTOR times.
 */
export function perIterationMs(cells, threads, utility = 'chip') {
  const at = Math.min(threads, SPEEDUP.length) - 1;
  const chips = Math.round(cells * NS_PER_CELL / SPEEDUP[at] / 1e6);
  return utility === 'icm' ? chips * ICM_FACTOR : chips;
}
