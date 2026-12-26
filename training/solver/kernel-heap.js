// Where a shard part of the kernel keeps what the hot loops of kernel-hot.js work on (pure: no I/O, no clock, no
// randomness): one or more WebAssembly memories, "heaps", laid out by heapPlan. The part that makes them (kernel.js) and
// the estimate of what a solve takes (kernel-split.js) read the same plan, so they cannot say different sizes.
//
// What the two of them and the traversal share is here as well: the terminal lanes, the runouts and the levels.
import { NODE, isObject } from './kernel-base.js';
import { FRAME, MOST_ACTIONS, hotModule, hotOn } from './kernel-hot.js';

const { DECISION, SHOWDOWN, EXIT } = NODE;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Terminal batching: a block's showdowns are swept LANES at a time when it has at least LANE_THRESHOLDS.showdown of them.
// A last group of fewer is swept one by one, since an empty lane costs as much as a full one. Folds are batched only when
// lanes are forced.
// Measured (shared lock, a new process per configuration, one worker, ms per iteration; turn: median of 3 interleaved
// rounds, flop: one round), showdowns one by one / in eights (blocks of 5 or more) / in fours:
//     turn standard, Node 22 (V8 12.4)       152 / 164 / 157
//     turn standard, Node 26 (V8 14.6)       147 / 110 / 113
//     flop light 40BB, Node 26             4,788 / 3,845 / 3,865
//     flop minimal 20BB, Node 26           1,463 / 1,366 / 1,217
//     flop minimal 100BB, Node 26          1,028 / 1,021 / 908
//   Fours are never the slowest and close to the best in both versions, with half the code of eights. A fold sweep is one
//   pass already: batched folds did not pay when they were measured in eights (flop light 40BB 8,264 against 7,866).
// (Of the JavaScript kernel. The hot loops take every terminal of every block in lanes: hotChoice.)
export const LANES = 4;
export const LANE_THRESHOLDS = Object.freeze({ showdown: 3 });
// Bytes of one runout's strength table per hand: the order (Int32), the two bounds of its sweeps in that order (Uint16
// each: a range has 1,326 hands at most) and its two cards in that order (Uint8 each).
export const TABLE_BYTES_PER_HAND = 10;

/** Key of the runout `dealt` (the cards dealt below the root, as a set: a turn and river in either order are one). */
export function runoutKey(dealt) {
  if (dealt.length === 0) return 0;
  if (dealt.length === 1) return 1 + dealt[0];
  const a = dealt[0];
  const b = dealt[1];
  return 53 + (a < b ? a * 52 + b : b * 52 + a);
}
export const RUNOUT_KEYS = 53 + 52 * 52;

/**
 * Which blocks are walked in three passes, and with which lanes. A block is a template with decisions and no exit
 * (a river betting tree). `lanes`: 0 none, LANES every block (both kinds of terminal), null the showdowns of the blocks
 * with enough of them. A general utility walks every block recursively (P1 batches chip EV only).
 */
export function laneChoice(templates, lanes, general) {
  if (lanes !== null && lanes !== 0 && lanes !== LANES) throw coded('SOLVER_SPEC_INVALID', 'lanes');
  if (general && lanes) throw coded('SOLVER_SPEC_INVALID', 'lanes with a general utility');
  return templates.map((T) => {
    if (T.exits !== 0 || T.decisions === 0 || general || lanes === 0) return null;
    if (lanes === LANES) return { fold: true, showdown: true };
    let shows = 0;
    for (let node = 0; node < T.size; node += 1) if (T.kind[node] === SHOWDOWN) shows += 1;
    return shows >= LANE_THRESHOLDS.showdown ? { fold: false, showdown: true } : null;
  });
}
/** The same of a part on heaps: every block in three passes, every terminal in lanes. */
export const hotChoice = (templates) => laneChoice(templates, LANES, false);

// The runouts below an entry. depths[t]: how many more cards are dealt below an instance of t before each of its showdowns.
function showdownDepths(spot) {
  const { templates } = spot.templateSet;
  const depths = new Array(templates.length);
  const order = [...templates.keys()].sort((a, b) => templates[b].street - templates[a].street);
  for (const t of order) {
    const T = templates[t];
    const own = new Set();
    for (let node = 0; node < T.size; node += 1) if (T.kind[node] === SHOWDOWN) own.add(0);
    for (let e = 0; e < T.exits; e += 1) for (const d of depths[T.exitTemplate[e]]) own.add(d + 1);
    depths[t] = own;
  }
  return depths;
}
// The runouts of a growing list of entries, as keys: `add(entry)`, `size`, and `start()` to begin another list.
function runoutCounter(spot) {
  const { templates, root, deck } = spot.templateSet;
  const depths = showdownDepths(spot);
  const keys = new Set();
  const seen = new Set(); // a card with a depth below it: every entry of the card with that depth has the same ones
  return {
    start() {
      keys.clear();
      seen.clear();
      if (depths[root].has(0)) keys.add(runoutKey([]));
    },
    add({ slot, card }) {
      for (const d of depths[templates[root].exitTemplate[slot]]) {
        if (seen.has(3 * card + d)) continue;
        seen.add(3 * card + d);
        if (d === 0) keys.add(runoutKey([card]));
        // From the flop: the turn card of the entry and any river card.
        else for (const other of deck) { if (other !== card) keys.add(runoutKey([card, other])); }
      }
    },
    get size() { return keys.size; },
  };
}
/**
 * How many runouts a holder of `entries` reaches. A first street that shows down itself is a river, whose one holder has
 * the upper part as well.
 */
export function runoutsOf(spot, entries) {
  const runouts = runoutCounter(spot);
  runouts.start();
  for (const entry of entries) runouts.add(entry);
  return runouts.size;
}

/**
 * How many vectors a part makes for the levels of its traversals (kernel.js walk and collect), at each depth it reaches.
 * A decision takes a reach and a value for every action (the opponent's in the traversal of one player is the other's
 * own), an exit that is walked on the reach and the value of its child. A block in three passes has its arenas instead.
 * The upper part goes no further than the exits of the root. A shard has a card of every one of them (planSplit) and
 * starts below, one level under the pair its entries share; it is asked for nothing where there is no exit.
 */
export function levelCounts(spot, choice, shard) {
  const { root, templates } = spot.templateSet;
  const vectors = []; // of each depth
  const take = (depth, count) => { vectors[depth] = Math.max(vectors[depth] ?? 0, count); };
  const entered = templates.map(() => new Set()); // the depths a template is entered at
  const enter = (t, start) => {
    if (choice[t] || entered[t].has(start)) return;
    entered[t].add(start);
    const T = templates[t];
    const below = new Uint16Array(T.size); // a node comes after its parent
    for (let node = 0; node < T.size; node += 1) {
      const depth = start + below[node];
      if (T.kind[node] === DECISION) {
        take(depth, 2 * T.childCount[node]);
        for (let a = 0; a < T.childCount[node]; a += 1) below[T.kids[T.childStart[node] + a]] = below[node] + 1;
      } else if (T.kind[node] === EXIT && shard) {
        take(depth, 2);
        enter(T.exitTemplate[T.exitIndex[node]], depth + 1);
      }
    }
  };
  if (!shard) enter(root, 0);
  else for (const t of templates[root].exitTemplate) { take(0, 2); enter(t, 1); }
  return Array.from(vectors, (count) => count ?? 0);
}
/** The same, all depths together. */
export const levelVectors = (spot, choice, shard) => levelCounts(spot, choice, shard).reduce((sum, count) => sum + count, 0);

// ------------------------------------------------------------ whether a part is on heaps
const PAGE = 65_536;
/** The largest heap, and the default: every address in it is a positive i32. */
export const HOT_LIMIT = 2 ** 31;

/**
 * `hot`, read once: false, or { limit } with the most bytes of one heap (whole WebAssembly pages, HOT_LIMIT at most).
 * SOLVER_SPEC_INVALID for anything else: it is what was asked for, never a reason to solve another way.
 */
export function hotOf(hot) {
  if (hot === false) return false;
  const limit = isObject(hot) ? hot.limit : null;
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > HOT_LIMIT || limit % PAGE !== 0) throw coded('SOLVER_SPEC_INVALID', 'hot');
  return { limit };
}

/**
 * Whether the shards of a solve can run the hot loops: a flop spot in chips, no lanes forced, no locked decision, no shared
 * storage, and every decision with a number of actions there are functions for. `general` as estimateKernelBytes takes it.
 * It reads nothing of the machine: whoever estimates a solve and whoever runs it get the same answer.
 */
export function hotEligible({ spot, general, lanes = null, locks = null, binding = null }) {
  if (spot.street !== 'flop' || general || lanes !== null || locks !== null || binding !== null) return false;
  return spot.templateSet.templates.every((T) => {
    for (let node = 0; node < T.size; node += 1) if (T.kind[node] === DECISION && !(T.childCount[node] >= 2 && T.childCount[node] <= MOST_ACTIONS)) return false;
    return true;
  });
}

// ------------------------------------------------------------ the layout
const up = (x, to) => Math.ceil(x / to) * to;
// One page of an entry: its regrets or its sums, on 64 bytes.
const pageRoom = (cells) => up(4 * cells, 64);

// What the layout of a heap depends on besides its entries.
function shapeOf(spot) {
  const { templates, root } = spot.templateSet;
  const choice = hotChoice(templates);
  const [n0, n1] = spot.layout.counts;
  let largest = 0;
  templates.forEach((T, t) => { if (choice[t] && t !== root) largest = Math.max(largest, T.size); });
  // A vector has a cell more than a hand of either player and an even number of them: vectors start on 16 bytes. The lanes
  // of a terminal have a row more than hands: the row maxN is never written, and is the zeros a hand with no twin reads.
  const row = up(Math.max(n0, n1) + 1, 2);
  return { counts: [n0, n1], row, rowBytes: 8 * row, largest, levels: levelCounts(spot, choice, true), tableStride: up((n0 + n1) * TABLE_BYTES_PER_HAND, 8) };
}

/**
 * The places of a heap with `pageBytes` of storage and `runouts` strength tables, and its size, in bytes:
 *   frame, cards[p] (two lists), twins[p]   what a terminal function reads
 *   pages, tables                           the entries' regrets and sums one after another; a table every tableStride
 *   levels[d]                               the vectors of depth d
 *   reach, values                           the arenas of a block: `largest` slots, then a row that stays zero in `reach`
 *                                           and takes what a spare lane writes in `values`
 *   laneReach[w], laneBeaten, laneCards     the lanes: a reach for each width, so that its row of zeros stays
 */
function layoutHeap(shape, pageBytes, runouts) {
  const { counts, row, rowBytes, largest, levels, tableStride } = shape;
  let top = 0;
  const room = (bytes) => { const at = up(top, 64); top = at + bytes; return at; };
  const layout = {
    frame: room(FRAME.bytes),
    cards: counts.map((n) => [room(n), room(n)]),
    twins: counts.map((n) => room(4 * n)),
    pages: room(pageBytes),
    tables: room(runouts * tableStride),
    levels: levels.map((count) => room(count * rowBytes)),
    reach: room((largest + 1) * rowBytes),
    values: room((largest + 1) * rowBytes),
    laneReach: { 2: room(2 * 8 * row), 4: room(4 * 8 * row), 8: room(8 * 8 * row) },
    laneBeaten: room(8 * 8 * row),
    laneCards: room(8 * 8 * 52),
  };
  return { ...layout, bytes: up(top, PAGE) };
}

/**
 * The heaps of a shard with `entries`, or null when one of them does not fit in a heap of `limit` bytes of its own (then
 * the shard is on ordinary arrays): entries are taken in order, and one that would take a heap past the limit begins
 * another. { shape, heaps: [{ from, count, cells (of a page of each of its entries), storage, runouts, layout, bytes }] }.
 */
export function heapPlan(spot, entries, limit) {
  const { templates, root } = spot.templateSet;
  const cellsOf = ({ slot }) => spot.layout.templates[templates[root].exitTemplate[slot]].size;
  const shape = shapeOf(spot);
  const runouts = runoutCounter(spot);
  const heaps = [];
  let open = null;
  const begin = (from) => { runouts.start(); open = { from, cells: [], pageBytes: 0 }; };
  begin(0);
  // The heap with one entry more, or null when that is too much.
  const taking = (entry) => {
    runouts.add(entry);
    const pageBytes = open.pageBytes + 2 * pageRoom(cellsOf(entry));
    const layout = layoutHeap(shape, pageBytes, runouts.size);
    return layout.bytes <= limit ? { pageBytes, layout, runouts: runouts.size } : null;
  };
  const close = () => {
    const { from, cells, layout, runouts: count } = open;
    heaps.push({ from, count: cells.length, cells, storage: cells.reduce((sum, x) => sum + 8 * x, 0), runouts: count, layout, bytes: layout.bytes });
  };
  for (let e = 0; e < entries.length; e += 1) {
    let next = taking(entries[e]);
    if (!next && open.cells.length > 0) {
      close();
      begin(e);
      next = taking(entries[e]);
    }
    if (!next) return null;
    Object.assign(open, next);
    open.cells.push(cellsOf(entries[e]));
  }
  if (open.cells.length > 0) close();
  return heaps.length > 0 ? { shape, heaps } : null;
}

/** Where the pages of a heap's entries are: [address of the regrets, address of the sums] of each. */
export function pagePlaces({ cells, layout }) {
  let at = layout.pages;
  return cells.map((count) => {
    const places = [at, at + pageRoom(count)];
    at += 2 * pageRoom(count);
    return places;
  });
}

/**
 * The heaps of a plan as memories with the hot loops over each: { heaps: [{ plan, shape, buffer, hot }], reason: null }, or
 * { heaps: null, reason } when this machine or this shard has none: 'no-webassembly', 'not-compiled', 'no-memory', 'shape'.
 * All of them are made before any is written. A memory never grows: its views stay.
 */
export function openHeaps(spot, entries, limit) {
  const { module, reason } = hotModule();
  if (!module) return { heaps: null, reason };
  const plan = heapPlan(spot, entries, limit);
  if (!plan) return { heaps: null, reason: 'shape' };
  let memories = [];
  for (const { bytes } of plan.heaps) {
    try { memories.push(new globalThis.WebAssembly.Memory({ initial: bytes / PAGE, maximum: bytes / PAGE })); } catch {
      // What was made is let go of now: the ordinary arrays come next.
      memories = null;
      globalThis.gc?.();
      return { heaps: null, reason: 'no-memory' };
    }
  }
  let loops;
  try { loops = memories.map((memory) => hotOn(module, memory)); } catch {
    memories = null;
    globalThis.gc?.();
    return { heaps: null, reason: 'not-compiled' };
  }
  return { heaps: plan.heaps.map((heap, h) => ({ plan: heap, shape: plan.shape, buffer: memories[h].buffer, hot: loops[h] })), reason: null };
}
