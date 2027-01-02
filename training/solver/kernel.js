// The solver kernel (pure: no I/O, no clock, no randomness): discounted CFR over the templates of kernel-tree.js,
// the same algorithm as cfr.js and, by construction, the same numbers. Every regret and strategy sum, and every value
// a traversal returns, is computed by the expression cfr.js uses, in the order it uses: the kernel is checked bit for
// bit against cfr.js (test/solver-kernel.test.js). What differs is where things are kept and how a tree is walked.
//   - The tree is not built: a block of it is an instance of a template, and its storage offset is arithmetic.
//   - Storage is f32 (regrets and strategy sums), computation f64, as in cfr.js.
//   - A river block may be walked in three passes (the opponent's reach top-down, the terminals a group of lanes at a
//     time, values bottom-up): every node gets the same inputs and does the same arithmetic, only the order of the
//     nodes changes (walkBlock).
//   - A decision is one pass over its hands: strategy, value and update of a hand together, with no strategy buffer.
//   - The order of a runout's hands is kept in strength order with how many opponent hands each beats and loses to, so a
//     sweep compares no strengths.
//
// A part is what one thread solves: the upper part (the first street's block, whose deal exits are external: the
// shards evaluate what lies below them, kernel-split.js sums it), or a shard (entries: one child block of an exit for
// one card each). Storage is either pages (Float32Array pairs, one per part root) or shared: the arrays of another
// solver's decision nodes, by kernel ordinal (kernel-tree.js bindStorage), written in place.
//
// A shard of a flop solve in chips can be asked to run its loops over hands and terminals in WebAssembly (`hot`): the same
// expressions in the same order (kernel-hot.js), over storage, tables and vectors laid out in one or more WebAssembly
// memories (kernel-heap.js). The walk, the split and the queries stay here. Where that cannot be had, the shard is an
// ordinary one and says why (`engine`).
import { scoreCards } from '../../shared/poker-eval.js';
import { NODE, isObject, listOf, plainTyped, textOf, typedLengthOf } from './kernel-base.js';
import { ownSpot } from './kernel-spot.js';
import { pairMass } from './cfr.js';
import { checkBlocking, checkStrategy } from './locks.js';
import { utilityOfPart } from './kernel-utility.js';
import { LANES, LANE_THRESHOLDS, RUNOUT_KEYS, TABLE_BYTES_PER_HAND, hotChoice, hotEligible, hotOf, laneChoice, openHeaps, pagePlaces, runoutKey } from './kernel-heap.js';
import { FRAME } from './kernel-hot.js';

export { LANES, LANE_THRESHOLDS, TABLE_BYTES_PER_HAND, laneChoice, runoutKey };

const { DECISION, FOLD, SHOWDOWN, EXIT } = NODE;

const ALPHA = 1.5;
const GAMMA = 2;
const NEGATIVE_DISCOUNT = 0.5;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Every decision instance of a spot: visit(kernel ordinal, number of actions, player).
function eachDecision({ templateSet: set, layout }, visit) {
  (function walk(t, ord) {
    const T = set.templates[t];
    const L = layout.templates[t];
    for (let node = 0; node < T.size; node += 1) {
      if (T.kind[node] === DECISION) visit(ord + T.decisionIndex[node], T.childCount[node], T.player[node]);
    }
    for (let e = 0; e < T.exits; e += 1) {
      const child = T.exitTemplate[e];
      for (let k = 0; k < L.cardCount; k += 1) walk(child, ord + L.exitDBase[e] + k * layout.templates[child].dsize);
    }
  })(set.root, 0);
}

/** Cells of each decision instance (actions x the acting player's hands), by kernel ordinal. */
export function decisionCells(spot) {
  const out = new Int32Array(spot.layout.decisionInstances);
  eachDecision(spot, (k, actions, player) => { out[k] = actions * spot.layout.counts[player]; });
  return out;
}

// ------------------------------------------------------------ locked strategies
/**
 * The locks of a solve (locks.js packLocks) if they are locks of this spot, otherwise SOLVER_SPEC_INVALID: both arrays the
 * whole of a shared buffer of their own, an entry for every decision instance, the strategies one after another in the
 * order of the ordinals with nothing between or after them, each of them probabilities (checkStrategy), at least one; and
 * ranges that a solve with locks takes (checkBlocking).
 */
export function checkLocks(spot, locks) {
  const bad = () => coded('SOLVER_SPEC_INVALID', 'the locks do not fit the spot');
  const whole = (array, Type) => array instanceof Type && array.buffer instanceof SharedArrayBuffer && array.byteLength === array.buffer.byteLength;
  const { index, cells } = isObject(locks) ? locks : {};
  if (!whole(index, Int32Array) || !whole(cells, Float64Array) || index.length !== spot.layout.decisionInstances) throw bad();
  // Read as the decisions are walked, which is in the order of their ordinals (a block's decisions before the blocks
  // below it, kernel-spot.js), and with no table of them: a worker holds nothing per decision instance but the index.
  let at = 0;
  eachDecision(spot, (k, actions, player) => {
    if (index[k] === -1) return;
    const n = spot.layout.counts[player];
    if (index[k] !== at) throw bad();
    checkStrategy(cells.subarray(at, at + actions * n), actions, n);
    at += actions * n;
  });
  if (at === 0 || at !== cells.length) throw bad();
  checkBlocking(spot.hands, pairMass(spot.hands));
  return { index, cells };
}

// ------------------------------------------------------------ shared storage
// Every binding sealBinding made, with the description of the spot it was made for and each array's cells: createPart
// takes no other binding, and no other spot for it.
const SEALED = new WeakMap();
// The memory of every array bound so far, with the description of its spot: it holds that game's solve from then on.
const BOUND = new WeakMap();

/**
 * Shared storage over `nodes` (the decision nodes of another solver's tree by kernel ordinal: kernel-tree.js
 * bindTree pairs them with the spot), for createPart. Each node's `regret` and `sum` are read once, all of them before
 * any is checked (an accessor runs code, and nothing may run between a check and what it protects). Every one must
 * be a Float32Array of exactly the node's cells on an ordinary ArrayBuffer of its own (plainTyped), since two
 * decisions on one buffer would pass every length check and still write into each other, and one that was bound before
 * must have been bound to this spot (another game's solve would be written over it). SOLVER_INTERNAL otherwise, before
 * anything is written. From there on the memory is this spot's, even if the binding is refused below: what follows can
 * run code of the nodes, which must not bind it to another game meanwhile.
 *
 * Then what was checked is fixed: no property can be added to the arrays, nor their prototype changed (first, since
 * fixing a node can run code of its own); each node's `regret` and `sum` become data properties holding the checked
 * arrays, not writable, not configurable (an array put there later would be read by the tree's queries and never
 * written by the kernel, so assigning or redefining either one throws instead; this module and cfr.js are strict);
 * and the binding and its lists are frozen (the kernel reads them for as long as it runs). The arrays' cells are
 * written as before. A property that cannot be fixed (an accessor that cannot be redefined) refuses the binding; the
 * nodes fixed before it stay fixed. What cannot be prevented, the transfer of an array's buffer elsewhere, is checked
 * before every operation (assertBinding).
 */
export function sealBinding(given, nodes) {
  const bad = () => coded('SOLVER_INTERNAL', 'the storage of the tree does not match the spot');
  const spot = ownSpot(given);
  const cells = decisionCells(spot);
  const held = listOf(nodes, cells.length);
  if (held === null || !held.every(isObject)) throw bad();
  const regret = held.map((node) => node.regret);
  const sum = held.map((node) => node.sum);
  const buffers = new Set();
  for (const arrays of [regret, sum]) {
    for (let k = 0; k < cells.length; k += 1) {
      const typed = plainTyped(arrays[k], 'Float32Array');
      if (!typed || typed.length !== cells[k] || buffers.has(typed.buffer)) throw bad();
      if ((BOUND.get(typed.buffer) ?? spot.description) !== spot.description) throw bad();
      buffers.add(typed.buffer);
    }
  }
  for (const buffer of buffers) BOUND.set(buffer, spot.description);
  for (const arrays of [regret, sum]) arrays.forEach((array) => Object.preventExtensions(array));
  for (let k = 0; k < cells.length; k += 1) {
    try {
      Object.defineProperty(held[k], 'regret', { value: regret[k], writable: false, configurable: false, enumerable: true });
      Object.defineProperty(held[k], 'sum', { value: sum[k], writable: false, configurable: false, enumerable: true });
    } catch (error) {
      throw coded('SOLVER_INTERNAL', `the storage of the tree cannot be fixed in place: ${textOf(error)}`);
    }
  }
  const binding = Object.freeze({ nodes: Object.freeze(held), regret: Object.freeze(regret), sum: Object.freeze(sum) });
  SEALED.set(binding, { description: spot.description, cells });
  return binding;
}

/**
 * SOLVER_INTERNAL unless every array of a sealed binding still holds its cells: a buffer transferred elsewhere leaves
 * its array empty, which would be written and read as nothing.
 */
export function assertBinding(binding) {
  const sealed = SEALED.get(binding);
  if (!sealed) throw coded('SOLVER_INTERNAL', 'shared storage that was not bound');
  for (const arrays of [binding.regret, binding.sum]) {
    for (let k = 0; k < arrays.length; k += 1) {
      if (typedLengthOf(arrays[k]) !== sealed.cells[k]) throw coded('SOLVER_INTERNAL', 'shared storage whose memory was taken away');
    }
  }
}

/** The discounts of the iteration after `previous` iterations, as cfr.js computes them. */
export function discountsAfter(previous) {
  const power = previous ** ALPHA;
  return { positive: power / (power + 1), sum: (previous / (previous + 1)) ** GAMMA };
}

/**
 * One part of a solve. Arguments:
 *   spot     a kernel spot (kernel-tree.js prepareKernelSpot), taken as ownSpot takes it
 *   utility  the internal utility, as checkUtility (kernel-utility.js) returns it: { general, bound, tables }; a
 *            tournament spot's the one made for it (utilityOfPart)
 *   lanes    0, LANES or null (see laneChoice)
 *   role     'upper' (the root block; its exits are external) or 'shard'
 *   entries  a shard's roots: [{ slot, card, ord }] (the child block of root exit `slot` for `card`; its first
 *            decision's kernel ordinal)
 *   binding  shared storage: what sealBinding (kernel-tree.js bindStorage) made for this spot, or null for pages
 *   locks    the locked decisions (see checkLocks), or null. A locked decision is on its strategy in every mode, as in
 *            cfr.js, and its storage stays zero
 *   hot      false, or { limit } to run a shard's loops in WebAssembly, in heaps of at most `limit` bytes (kernel-heap.js
 *            hotOf), where it is eligible (hotEligible: otherwise nothing is tried and nothing said)
 * `engine` of the part: null, or how a shard that was to be hot runs: { name: 'wasm', reason: null }, or { name: 'js',
 * reason } (openHeaps). The bytes and the values are the same. `heaps`: the bytes of each of its heaps.
 */
export function createPart({ spot: given, utility, lanes = null, role, entries = [], binding = null, locks = null, hot: asked = false }) {
  const spot = ownSpot(given);
  utilityOfPart(spot, utility);
  const hot = hotOf(asked);
  const options = { spot, utility, lanes, role, binding, locks };
  if (!hot || role !== 'shard' || entries.length === 0 || !hotEligible({ spot, general: utility.general, lanes, locks, binding })) return createOnePart({ ...options, entries });
  const { heaps, reason } = openHeaps(spot, entries, hot.limit);
  if (!heaps) return createOnePart({ ...options, entries, engine: { name: 'js', reason } });
  // They answer one after another, of the same templates: what queries leave is made once for all of them.
  const queries = queryMemory();
  const parts = heaps.map((heap) => createOnePart({ ...options, entries: entries.slice(heap.plan.from, heap.plan.from + heap.plan.count), heap, engine: { name: 'wasm', reason: null }, queries }));
  return parts.length === 1 ? parts[0] : joined(parts, heaps.map(({ plan }) => plan.from), entries.length);
}

// What the queries of a part leave behind (kernel-split.js keptBytes counts it): vectors for each depth, its depth tables,
// and the first level of the query arena. A part on ordinary arrays has the vectors of its traversals there too.
const queryMemory = () => ({ pool: [], depths: null, base: -1 });

// The parts of one shard's heaps as the one part they are: part h has the entries from starts[h] on.
function joined(parts, starts, count) {
  const [first] = parts;
  const total = (key) => parts.reduce((sum, part) => sum + part[key], 0);
  // The part of an entry, and its number there. What is not an entry is left for the part to refuse.
  const placed = (address) => {
    if (!isObject(address)) return [first, address];
    const { entry, exit, next, node } = address;
    if (!Number.isInteger(entry) || entry < 0 || entry >= count) return [first, { entry: -1, exit, next, node }];
    let h = parts.length - 1;
    while (starts[h] > entry) h -= 1;
    return [parts[h], { entry: entry - starts[h], exit, next, node }];
  };
  return {
    ...first,
    get storageBytes() { return total('storageBytes'); },
    get tableBytes() { return total('tableBytes'); },
    get scratchBytes() { return total('scratchBytes'); },
    heaps: parts.flatMap(({ heaps }) => heaps),
    begin(previous) { for (const part of parts) part.begin(previous); },
    evaluate(pl, mode, reach, outs, slots = null) {
      const n = first.size[pl];
      parts.forEach((part, h) => part.evaluate(pl, mode, reach, outs.subarray(starts[h] * n, (starts[h + 1] ?? count) * n), slots));
    },
    pages() {
      const all = parts.map((part) => part.pages());
      return { regrets: all.flatMap(({ regrets }) => regrets), sums: all.flatMap(({ sums }) => sums) };
    },
    averageAt(address) { const [part, at] = placed(address); return part.averageAt(at); },
    valuesFrom(address, pl, opp) { const [part, at] = placed(address); return part.valuesFrom(at, pl, opp); },
    outsideFrom(address, pl, mine, opp) { const [part, at] = placed(address); return part.outsideFrom(at, pl, mine, opp); },
    outsideEvaluate(pl, mine, reach, slots) {
      const out = new Float64Array(count);
      parts.forEach((part, h) => out.set(part.outsideEvaluate(pl, mine, reach, slots), starts[h]));
      return out;
    },
  };
}

// createPart's part of `spot`, its own copy. With `heap` (kernel-heap.js openHeaps) a shard whose storage, tables, levels
// and arenas are in it; `queries` is then the one queryMemory of all the heaps of the shard.
function createOnePart({ spot, utility, lanes, role, entries, binding, locks, heap = null, engine = null, queries = queryMemory() }) {
  if (binding !== null) {
    const sealed = SEALED.get(binding);
    if (sealed?.description !== spot.description) throw coded('SOLVER_INTERNAL', 'shared storage that was not bound to this spot');
  }
  const { hands, board } = spot;
  const { templates, root: rootTemplate } = spot.templateSet;
  const { deck } = spot;
  const Ls = spot.layout.templates;
  const U = listOf(utility.tables, templates.length);
  const size = [hands[0].c1.length, hands[1].c1.length];
  if (role !== 'upper' && role !== 'shard') throw coded('SOLVER_INTERNAL', 'part role');
  if (U === null) throw coded('SOLVER_INTERNAL', 'the utility does not fit the templates');
  const maxN = Math.max(size[0], size[1]);
  const external = role === 'upper';
  const { index: lockIndex, cells: lockCells } = locks === null ? { index: null, cells: null } : checkLocks(spot, locks);

  // same[p][i]: index of the identical two cards in the opponent's range, or -1.
  const same = [0, 1].map((p) => {
    const other = hands[1 - p];
    const index = new Map();
    for (let j = 0; j < other.c1.length; j += 1) index.set(other.c1[j] * 64 + other.c2[j], j);
    const out = new Int32Array(size[p]).fill(-1);
    for (let i = 0; i < size[p]; i += 1) out[i] = index.get(hands[p].c1[i] * 64 + hands[p].c2[i]) ?? -1;
    return out;
  });
  // withCard[p][card]: the hands of player p that hold the card.
  const withCard = [0, 1].map((p) => {
    const lists = Array.from({ length: 52 }, () => []);
    for (let i = 0; i < size[p]; i += 1) { lists[hands[p].c1[i]].push(i); lists[hands[p].c2[i]].push(i); }
    return lists.map((list) => Int32Array.from(list));
  });

  // ------------------------------------------------------------ storage
  // Pages: the upper part has one (the root block); a shard one per entry (the child block with everything below it).
  const pageCells = external ? [Ls[rootTemplate].cells]
    : entries.map(({ slot }) => Ls[templates[rootTemplate].exitTemplate[slot]].size);
  const memory = heap ? heap.buffer : null;
  const places = heap ? pagePlaces(heap.plan) : null;
  const pagesOf = (which) => pageCells.map((cells, e) => (heap ? new Float32Array(memory, places[e][which], cells) : new Float32Array(cells)));
  const regretPages = binding ? null : pagesOf(0);
  const sumPages = binding ? null : pagesOf(1);
  const bindRegret = binding ? binding.regret : null;
  const bindSum = binding ? binding.sum : null;
  const storageBytes = binding ? 0 : pageCells.reduce((total, cells) => total + cells * 8, 0);

  // ------------------------------------------------------------ strength tables, built when a runout is first reached
  const tables = new Array(RUNOUT_KEYS).fill(null);
  let tableBytes = 0;
  let tableCount = 0;
  const seven = new Array(7);
  function tableFor(dealt) {
    const key = runoutKey(dealt);
    const have = tables[key];
    if (have) return have;
    const full = [...board, ...dealt];
    for (let k = 0; k < 5; k += 1) seven[k + 2] = full[k];
    const n0 = size[0];
    const n1 = size[1];
    const bytes = (n0 + n1) * TABLE_BYTES_PER_HAND;
    if (heap && tableCount >= heap.plan.runouts) throw coded('SOLVER_INTERNAL', 'a runout its heap has no place for');
    const buffer = heap ? memory : new ArrayBuffer(bytes);
    const base = heap ? heap.plan.layout.tables + tableCount * heap.shape.tableStride : 0;
    const words = n0 + n1;
    // Per player p, in strength order k: below[k] opponent hands are weaker, above[k] weaker or equal (counts into the
    // opponent's order). Its first `first` hands share a card with the board: no reach, so no sweep of p adds them.
    const table = {
      order: [new Int32Array(buffer, base, n0), new Int32Array(buffer, base + 4 * n0, n1)],
      below: [new Uint16Array(buffer, base + 4 * words, n0), new Uint16Array(buffer, base + 4 * words + 2 * n0, n1)],
      above: [new Uint16Array(buffer, base + 6 * words, n0), new Uint16Array(buffer, base + 6 * words + 2 * n0, n1)],
      first: [0, 0],
      c1: [new Uint8Array(buffer, base + 8 * words, n0), new Uint8Array(buffer, base + 8 * words + n0, n1)],
      c2: [new Uint8Array(buffer, base + 9 * words, n0), new Uint8Array(buffer, base + 9 * words + n0, n1)],
    };
    const strengths = []; // in strength order
    for (let p = 0; p < 2; p += 1) {
      // The strengths and the order cfr.js computes (the same comparison, the same sort): hands of equal strength keep
      // its order, and so do the sums of a sweep.
      const strength = new Int32Array(size[p]);
      for (let i = 0; i < size[p]; i += 1) {
        const a = hands[p].c1[i];
        const b = hands[p].c2[i];
        if (full.includes(a) || full.includes(b)) { strength[i] = -1; continue; }
        seven[0] = a; seven[1] = b;
        strength[i] = scoreCards(seven);
      }
      const order = Int32Array.from({ length: size[p] }, (_, i) => i).sort((x, y) => strength[x] - strength[y]);
      for (let k = 0; k < size[p]; k += 1) {
        const i = order[k];
        table.order[p][k] = i;
        table.c1[p][k] = hands[p].c1[i];
        table.c2[p][k] = hands[p].c2[i];
      }
      strengths.push(Array.from(order, (i) => strength[i]));
    }
    for (let p = 0; p < 2; p += 1) {
      const mine = strengths[p];
      const other = strengths[1 - p];
      let weaker = 0;
      let notStronger = 0;
      for (let k = 0; k < mine.length; k += 1) {
        while (weaker < other.length && other[weaker] < mine[k]) weaker += 1;
        while (notStronger < other.length && other[notStronger] <= mine[k]) notStronger += 1;
        table.below[p][k] = weaker;
        table.above[p][k] = notStronger;
      }
      while (table.first[p] < other.length && other[table.first[p]] < 0) table.first[p] += 1;
    }
    tables[key] = table;
    tableBytes += bytes;
    tableCount += 1;
    return table;
  }

  // ------------------------------------------------------------ scratch
  const { pool } = queries;
  function scratch(depth, slot) {
    const level = pool[depth] ?? (pool[depth] = []);
    return level[slot] ?? (level[slot] = new Float64Array(maxN));
  }
  // The first `count` vectors of a level.
  function levelOf(depth, count) {
    const level = pool[depth] ?? (pool[depth] = []);
    while (level.length < count) level.push(new Float64Array(maxN));
    return level;
  }
  const cardSum = new Float64Array(52);
  const sweepW = new Float64Array(maxN);
  const sweepL = new Float64Array(maxN);
  const sweepC = new Float64Array(maxN);
  const dealt = [];

  let positiveDiscount = 0;
  let sumDiscount = 0;

  // ------------------------------------------------------------ the arithmetic of cfr.js
  // The reach `opp` of player p's hands: their sum (returned), and per card the sum of those that hold it (cardSum).
  function cardSums(p, opp) {
    const { c1, c2 } = hands[p];
    const n = size[p];
    cardSum.fill(0);
    let total = 0;
    for (let j = 0; j < n; j += 1) {
      const reach = opp[j];
      if (reach === 0) continue;
      total += reach;
      cardSum[c1[j]] += reach;
      cardSum[c2[j]] += reach;
    }
    return total;
  }
  // out[i] = sum of the opponent's reach over hands that share no card with i.
  function compatible(pl, opp, out) {
    const total = cardSums(1 - pl, opp);
    const { c1, c2 } = hands[pl];
    const twin = same[pl];
    const n = size[pl];
    for (let i = 0; i < n; i += 1) {
      const t = twin[i];
      out[i] = total - cardSum[c1[i]] - cardSum[c2[i]] + (t >= 0 ? opp[t] : 0);
    }
  }

  // The same times the amount of the fold, in one pass.
  function foldValue(t, node, pl, opp, out) {
    const total = cardSums(1 - pl, opp);
    const { c1, c2 } = hands[pl];
    const twin = same[pl];
    const n = size[pl];
    const amount = U[t][6 * node + 3 * pl];
    for (let i = 0; i < n; i += 1) {
      const j = twin[i];
      out[i] = (total - cardSum[c1[i]] - cardSum[c2[i]] + (j >= 0 ? opp[j] : 0)) * amount;
    }
  }

  // Two merge sweeps in strength order: the reach of the hands each hand beats, then of those it loses to. With chip
  // EV `lose` is -`win` and x + (-a)y is x - ay to the bit, as cfr.js writes it; a tie adds its own term (a general
  // utility only: chip EV ties are worth 0 and add nothing).
  function showdownValue(t, node, pl, opp, out, table) {
    const n = size[pl];
    const m = size[1 - pl];
    const oM = table.order[pl];
    const below = table.below[pl];
    const above = table.above[pl];
    const c1M = table.c1[pl];
    const c2M = table.c2[pl];
    const oO = table.order[1 - pl];
    const c1O = table.c1[1 - pl];
    const c2O = table.c2[1 - pl];
    const u = U[t];
    const at = 6 * node + 3 * pl;
    const win = u[at];
    const lose = u[at + 1];
    const tie = u[at + 2];
    const W = tie === 0 ? out : sweepW;
    cardSum.fill(0);
    let sum = 0;
    let j = table.first[pl];
    for (let k = 0; k < n; k += 1) {
      for (const end = below[k]; j < end; j += 1) {
        const reach = opp[oO[j]];
        if (reach !== 0) { sum += reach; cardSum[c1O[j]] += reach; cardSum[c2O[j]] += reach; }
      }
      const beaten = sum - cardSum[c1M[k]] - cardSum[c2M[k]];
      W[oM[k]] = tie === 0 ? win * beaten : beaten;
    }
    cardSum.fill(0);
    sum = 0;
    j = m - 1;
    for (let k = n - 1; k >= 0; k -= 1) {
      for (const end = above[k]; j >= end; j -= 1) {
        const reach = opp[oO[j]];
        if (reach !== 0) { sum += reach; cardSum[c1O[j]] += reach; cardSum[c2O[j]] += reach; }
      }
      const beating = sum - cardSum[c1M[k]] - cardSum[c2M[k]];
      if (tie === 0) out[oM[k]] += lose * beating;
      else sweepL[oM[k]] = beating;
    }
    if (tie === 0) return;
    compatible(pl, opp, sweepC);
    for (let i = 0; i < n; i += 1) {
      out[i] = win * sweepW[i];
      out[i] += lose * sweepL[i];
      out[i] += tie * (sweepC[i] - sweepW[i] - sweepL[i]);
    }
  }

  // Current strategy by regret matching, written as sigma[a * n + i].
  function matchRegrets(regret, base, actions, n, sigma) {
    for (let i = 0; i < n; i += 1) {
      let positive = 0;
      for (let a = 0; a < actions; a += 1) { const r = regret[base + a * n + i]; if (r > 0) positive += r; }
      if (positive > 0) {
        for (let a = 0; a < actions; a += 1) { const r = regret[base + a * n + i]; sigma[a * n + i] = r > 0 ? r / positive : 0; }
      } else {
        const uniform = 1 / actions;
        for (let a = 0; a < actions; a += 1) sigma[a * n + i] = uniform;
      }
    }
  }

  // The average strategy (cfr.js averageStrategy): a hand that never reached the node gets its regret-matched one.
  function averageStrategy(regret, sum, base, actions, n, out) {
    for (let i = 0; i < n; i += 1) {
      let total = 0;
      for (let a = 0; a < actions; a += 1) total += sum[base + a * n + i];
      if (total > 0) { for (let a = 0; a < actions; a += 1) out[a * n + i] = sum[base + a * n + i] / total; continue; }
      let positive = 0;
      for (let a = 0; a < actions; a += 1) { const r = regret[base + a * n + i]; if (r > 0) positive += r; }
      for (let a = 0; a < actions; a += 1) {
        const r = regret[base + a * n + i];
        out[a * n + i] = positive > 0 ? (r > 0 ? r / positive : 0) : 1 / actions;
      }
    }
    return out;
  }

  // ------------------------------------------------------------ decisions
  // One iteration at a decision (mode 0), a hand at a time: each line is an expression of cfr.js, and what cfr.js keeps
  // in a strategy buffer between two loops is a local here. Written out for two and three actions, nearly every node.
  //
  // learn: the acting player's. Its strategy from the regrets, the node's values (`out`) from the children's
  // (views[at + a]), and the new regrets. The regrets are read after the children were walked, which do not touch them.
  function learn2(regret, base, n, v0, v1, out) {
    const discount = positiveDiscount;
    for (let i = 0, x = base, y = base + n; i < n; i += 1, x += 1, y += 1) {
      const r0 = regret[x];
      const r1 = regret[y];
      const p0 = r0 > 0 ? r0 : 0;
      const p1 = r1 > 0 ? r1 : 0;
      const positive = p0 + p1;
      let s0 = 1 / 2;
      let s1 = 1 / 2;
      if (positive > 0) { s0 = p0 / positive; s1 = p1 / positive; }
      const a0 = v0[i];
      const a1 = v1[i];
      const value = 0 + s0 * a0 + s1 * a1;
      out[i] = value;
      regret[x] = r0 * (r0 > 0 ? discount : NEGATIVE_DISCOUNT) + a0 - value;
      regret[y] = r1 * (r1 > 0 ? discount : NEGATIVE_DISCOUNT) + a1 - value;
    }
  }
  function learn3(regret, base, n, v0, v1, v2, out) {
    const discount = positiveDiscount;
    for (let i = 0, x = base, y = base + n, z = base + 2 * n; i < n; i += 1, x += 1, y += 1, z += 1) {
      const r0 = regret[x];
      const r1 = regret[y];
      const r2 = regret[z];
      const p0 = r0 > 0 ? r0 : 0;
      const p1 = r1 > 0 ? r1 : 0;
      const p2 = r2 > 0 ? r2 : 0;
      const positive = p0 + p1 + p2;
      let s0 = 1 / 3;
      let s1 = 1 / 3;
      let s2 = 1 / 3;
      if (positive > 0) { s0 = p0 / positive; s1 = p1 / positive; s2 = p2 / positive; }
      const a0 = v0[i];
      const a1 = v1[i];
      const a2 = v2[i];
      const value = 0 + s0 * a0 + s1 * a1 + s2 * a2;
      out[i] = value;
      regret[x] = r0 * (r0 > 0 ? discount : NEGATIVE_DISCOUNT) + a0 - value;
      regret[y] = r1 * (r1 > 0 ? discount : NEGATIVE_DISCOUNT) + a1 - value;
      regret[z] = r2 * (r2 > 0 ? discount : NEGATIVE_DISCOUNT) + a2 - value;
    }
  }
  function learn(regret, base, actions, n, views, at, out) {
    if (actions === 2) { learn2(regret, base, n, views[at], views[at + 1], out); return; }
    if (actions === 3) { learn3(regret, base, n, views[at], views[at + 1], views[at + 2], out); return; }
    matchRegrets(regret, base, actions, n, sigma);
    weigh(actions, n, views, at, out);
    for (let a = 0; a < actions; a += 1) {
      const values = views[at + a];
      for (let i = 0, x = base + a * n; i < n; i += 1, x += 1) {
        const before = regret[x];
        regret[x] = before * (before > 0 ? positiveDiscount : NEGATIVE_DISCOUNT) + values[i] - out[i];
      }
    }
  }
  // Where the strategy of a locked decision (its kernel ordinal) starts in lockCells; -1 when it learns.
  const lockAt = (k) => (lockIndex === null ? -1 : lockIndex[k]);
  // That strategy into `sigma`, which the decisions below a node write as well: once they are done, or before the first
  // of them is walked (split, collect).
  function takeLock(at, cells) {
    for (let x = 0; x < cells; x += 1) sigma[x] = lockCells[at + x];
  }
  // out = the children's values under `sigma`.
  function weigh(actions, n, views, at, out) {
    for (let i = 0; i < n; i += 1) out[i] = 0;
    for (let a = 0; a < actions; a += 1) {
      const values = views[at + a];
      for (let i = 0, x = a * n; i < n; i += 1, x += 1) out[i] += sigma[x] * values[i];
    }
  }
  // The best action of each hand.
  function best(actions, n, views, at, out) {
    for (let i = 0; i < n; i += 1) out[i] = -Infinity;
    for (let a = 0; a < actions; a += 1) {
      const values = views[at + a];
      for (let i = 0; i < n; i += 1) { const v = values[i]; if (v > out[i]) out[i] = v; }
    }
  }
  // split: the opponent's. Its strategy splits its reach between the children (views[at + a]), and what each gets is
  // added to the strategy sums.
  function split2(regret, sum, base, m, opp, t0, t1) {
    const discount = sumDiscount;
    for (let j = 0, x = base, y = base + m; j < m; j += 1, x += 1, y += 1) {
      const r0 = regret[x];
      const r1 = regret[y];
      const p0 = r0 > 0 ? r0 : 0;
      const p1 = r1 > 0 ? r1 : 0;
      const positive = p0 + p1;
      let s0 = 1 / 2;
      let s1 = 1 / 2;
      if (positive > 0) { s0 = p0 / positive; s1 = p1 / positive; }
      const reach = opp[j];
      const w0 = reach * s0;
      const w1 = reach * s1;
      t0[j] = w0;
      t1[j] = w1;
      sum[x] = sum[x] * discount + w0;
      sum[y] = sum[y] * discount + w1;
    }
  }
  function split3(regret, sum, base, m, opp, t0, t1, t2) {
    const discount = sumDiscount;
    for (let j = 0, x = base, y = base + m, z = base + 2 * m; j < m; j += 1, x += 1, y += 1, z += 1) {
      const r0 = regret[x];
      const r1 = regret[y];
      const r2 = regret[z];
      const p0 = r0 > 0 ? r0 : 0;
      const p1 = r1 > 0 ? r1 : 0;
      const p2 = r2 > 0 ? r2 : 0;
      const positive = p0 + p1 + p2;
      let s0 = 1 / 3;
      let s1 = 1 / 3;
      let s2 = 1 / 3;
      if (positive > 0) { s0 = p0 / positive; s1 = p1 / positive; s2 = p2 / positive; }
      const reach = opp[j];
      const w0 = reach * s0;
      const w1 = reach * s1;
      const w2 = reach * s2;
      t0[j] = w0;
      t1[j] = w1;
      t2[j] = w2;
      sum[x] = sum[x] * discount + w0;
      sum[y] = sum[y] * discount + w1;
      sum[z] = sum[z] * discount + w2;
    }
  }
  function split(regret, sum, base, actions, m, opp, views, at, mode) {
    if (mode === 0) {
      if (actions === 2) { split2(regret, sum, base, m, opp, views[at], views[at + 1]); return; }
      if (actions === 3) { split3(regret, sum, base, m, opp, views[at], views[at + 1], views[at + 2]); return; }
      matchRegrets(regret, base, actions, m, sigma);
    } else averageStrategy(regret, sum, base, actions, m, sigma);
    for (let a = 0; a < actions; a += 1) {
      const reach = views[at + a];
      for (let j = 0, x = a * m; j < m; j += 1, x += 1) reach[j] = opp[j] * sigma[x];
      if (mode === 0) for (let j = 0, x = base + a * m; j < m; j += 1, x += 1) sum[x] = sum[x] * sumDiscount + reach[j];
    }
  }
  // The opponent's, locked: what each child gets of its reach, and nothing else.
  function splitLocked(at, actions, m, opp, views, from) {
    takeLock(at, actions * m);
    for (let a = 0; a < actions; a += 1) {
      const reach = views[from + a];
      for (let j = 0, x = a * m; j < m; j += 1, x += 1) reach[j] = opp[j] * sigma[x];
    }
  }
  // out = the sum of the children's values: the opponent acts.
  function add(actions, n, views, at, out) {
    const v0 = views[at];
    const v1 = views[at + 1];
    if (actions === 2) { for (let i = 0; i < n; i += 1) out[i] = 0 + v0[i] + v1[i]; return; }
    if (actions === 3) { const v2 = views[at + 2]; for (let i = 0; i < n; i += 1) out[i] = 0 + v0[i] + v1[i] + v2[i]; return; }
    for (let i = 0; i < n; i += 1) out[i] = 0;
    for (let a = 0; a < actions; a += 1) { const values = views[at + a]; for (let i = 0; i < n; i += 1) out[i] += values[i]; }
  }

  // ------------------------------------------------------------ blocks (three passes)
  const choice = heap ? hotChoice(templates) : laneChoice(templates, lanes, utility.general);
  // Only those this part walks: the upper part the first street's, a shard the ones below it.
  const blocks = choice.map((chosen, t) => ((t === rootTemplate) === external ? chosen : null));
  let largest = 0;
  templates.forEach((T, t) => { if (blocks[t] && T.size > largest) largest = T.size; });
  // The block being walked: the slot of each node in the arenas (the root 0, the children of a decision consecutive), and
  // which nodes are folds and which showdowns. One set for all of them, as there can be hundreds of templates.
  const slot = new Int32Array(largest);
  const folds = new Int32Array(largest);
  const shows = new Int32Array(largest);
  let foldCount = 0;
  let showCount = 0;
  let placed = -1;
  function place(t) {
    if (t === placed) return;
    const T = templates[t];
    let next = 1;
    foldCount = 0;
    showCount = 0;
    for (let node = 0; node < T.size; node += 1) {
      if (T.kind[node] === DECISION) {
        for (let a = 0; a < T.childCount[node]; a += 1) { slot[T.kids[T.childStart[node] + a]] = next; next += 1; }
      } else if (T.kind[node] === FOLD) { folds[foldCount] = node; foldCount += 1; } else { shows[showCount] = node; showCount += 1; }
    }
    placed = t;
  }
  // Arenas with stride maxN: slot `largest` of reach is all zeros (spare lanes), of values a sink. (A part on a heap has
  // its own there.)
  const blockOn = largest > 0 && !heap;
  const reachArena = new Float64Array(blockOn ? (largest + 1) * maxN : 0);
  const valArena = new Float64Array(blockOn ? (largest + 1) * maxN : 0);
  const reachViews = [];
  const valViews = [];
  for (let s = 0; blockOn && s <= largest; s += 1) {
    reachViews.push(reachArena.subarray(s * maxN, (s + 1) * maxN));
    valViews.push(valArena.subarray(s * maxN, (s + 1) * maxN));
  }
  const rp = new Int32Array(largest); // the slot of each node's opponent reach: the root's stays at 0
  let maxActions = 1;
  for (const T of templates) for (let node = 0; node < T.size; node += 1) if (T.childCount[node] > maxActions) maxActions = T.childCount[node];
  // A strategy between two loops of one decision: more than three actions, or the average strategy.
  const sigma = new Float64Array(maxActions * maxN);
  const laneR = new Float64Array(blockOn ? LANES * maxN : 0);
  const laneF = new Float64Array(blockOn ? LANES * maxN : 0);
  const laneCs = new Float64Array(blockOn ? LANES * 52 : 0);
  const laneReach = new Int32Array(LANES);
  const laneOut = new Int32Array(LANES);
  const laneAmount = new Float64Array(LANES);

  // ------------------------------------------------------------ lane kernels (LANES lanes, unrolled by hand)
  // Lane k is foldValue() / showdownValue() of the k-th terminal of a group, term by term in the same order. A zero
  // reach is added where cfr.js skips it: every reach is >= +0 and every sum starts at +0, so adding +0 changes no
  // bit. Spare lanes read the all-zero reach slot and write the sink slot.
  function laneFold(pl) {
    const other = hands[1 - pl];
    const mine = hands[pl];
    const twin = same[pl];
    const n = size[pl];
    const m = size[1 - pl];
    const oc1 = other.c1;
    const oc2 = other.c2;
    const mc1 = mine.c1;
    const mc2 = mine.c2;
    const r0 = laneReach[0];
    const r1 = laneReach[1];
    const r2 = laneReach[2];
    const r3 = laneReach[3];
    for (let j = 0, b = 0; j < m; j += 1, b += 4) {
      laneR[b] = reachArena[r0 + j];
      laneR[b + 1] = reachArena[r1 + j];
      laneR[b + 2] = reachArena[r2 + j];
      laneR[b + 3] = reachArena[r3 + j];
    }
    laneCs.fill(0);
    let t0 = 0;
    let t1 = 0;
    let t2 = 0;
    let t3 = 0;
    for (let j = 0, q = 0; j < m; j += 1, q += 4) {
      const a = oc1[j] * 4;
      const b = oc2[j] * 4;
      let x;
      x = laneR[q]; t0 += x; laneCs[a] += x; laneCs[b] += x;
      x = laneR[q + 1]; t1 += x; laneCs[a + 1] += x; laneCs[b + 1] += x;
      x = laneR[q + 2]; t2 += x; laneCs[a + 2] += x; laneCs[b + 2] += x;
      x = laneR[q + 3]; t3 += x; laneCs[a + 3] += x; laneCs[b + 3] += x;
    }
    const A0 = laneAmount[0];
    const A1 = laneAmount[1];
    const A2 = laneAmount[2];
    const A3 = laneAmount[3];
    const o0 = laneOut[0];
    const o1 = laneOut[1];
    const o2 = laneOut[2];
    const o3 = laneOut[3];
    for (let i = 0; i < n; i += 1) {
      const a = mc1[i] * 4;
      const b = mc2[i] * 4;
      const t = twin[i];
      const w = t * 4;
      valArena[o0 + i] = (t0 - laneCs[a] - laneCs[b] + (t >= 0 ? laneR[w] : 0)) * A0;
      valArena[o1 + i] = (t1 - laneCs[a + 1] - laneCs[b + 1] + (t >= 0 ? laneR[w + 1] : 0)) * A1;
      valArena[o2 + i] = (t2 - laneCs[a + 2] - laneCs[b + 2] + (t >= 0 ? laneR[w + 2] : 0)) * A2;
      valArena[o3 + i] = (t3 - laneCs[a + 3] - laneCs[b + 3] + (t >= 0 ? laneR[w + 3] : 0)) * A3;
    }
  }

  // The opponent's reach is interleaved in strength order, so both sweeps read it in sequence.
  function laneShowdown(pl, table) {
    const n = size[pl];
    const m = size[1 - pl];
    const oM = table.order[pl];
    const below = table.below[pl];
    const above = table.above[pl];
    const first = table.first[pl];
    const c1M = table.c1[pl];
    const c2M = table.c2[pl];
    const oO = table.order[1 - pl];
    const c1O = table.c1[1 - pl];
    const c2O = table.c2[1 - pl];
    const r0 = laneReach[0];
    const r1 = laneReach[1];
    const r2 = laneReach[2];
    const r3 = laneReach[3];
    for (let j = first, b = first * 4; j < m; j += 1, b += 4) {
      const o = oO[j];
      laneR[b] = reachArena[r0 + o];
      laneR[b + 1] = reachArena[r1 + o];
      laneR[b + 2] = reachArena[r2 + o];
      laneR[b + 3] = reachArena[r3 + o];
    }
    const A0 = laneAmount[0];
    const A1 = laneAmount[1];
    const A2 = laneAmount[2];
    const A3 = laneAmount[3];
    const o0 = laneOut[0];
    const o1 = laneOut[1];
    const o2 = laneOut[2];
    const o3 = laneOut[3];
    laneCs.fill(0);
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    let j = first;
    for (let k = 0; k < n; k += 1) {
      for (const end = below[k]; j < end; j += 1) {
        const q = j * 4;
        const a = c1O[j] * 4;
        const b = c2O[j] * 4;
        let x;
        x = laneR[q]; s0 += x; laneCs[a] += x; laneCs[b] += x;
        x = laneR[q + 1]; s1 += x; laneCs[a + 1] += x; laneCs[b + 1] += x;
        x = laneR[q + 2]; s2 += x; laneCs[a + 2] += x; laneCs[b + 2] += x;
        x = laneR[q + 3]; s3 += x; laneCs[a + 3] += x; laneCs[b + 3] += x;
      }
      const a = c1M[k] * 4;
      const b = c2M[k] * 4;
      const f = k * 4;
      laneF[f] = A0 * (s0 - laneCs[a] - laneCs[b]);
      laneF[f + 1] = A1 * (s1 - laneCs[a + 1] - laneCs[b + 1]);
      laneF[f + 2] = A2 * (s2 - laneCs[a + 2] - laneCs[b + 2]);
      laneF[f + 3] = A3 * (s3 - laneCs[a + 3] - laneCs[b + 3]);
    }
    laneCs.fill(0);
    s0 = 0;
    s1 = 0;
    s2 = 0;
    s3 = 0;
    j = m - 1;
    for (let k = n - 1; k >= 0; k -= 1) {
      for (const end = above[k]; j >= end; j -= 1) {
        const q = j * 4;
        const a = c1O[j] * 4;
        const b = c2O[j] * 4;
        let x;
        x = laneR[q]; s0 += x; laneCs[a] += x; laneCs[b] += x;
        x = laneR[q + 1]; s1 += x; laneCs[a + 1] += x; laneCs[b + 1] += x;
        x = laneR[q + 2]; s2 += x; laneCs[a + 2] += x; laneCs[b + 2] += x;
        x = laneR[q + 3]; s3 += x; laneCs[a + 3] += x; laneCs[b + 3] += x;
      }
      const i = oM[k];
      const a = c1M[k] * 4;
      const b = c2M[k] * 4;
      const f = k * 4;
      valArena[o0 + i] = laneF[f] - A0 * (s0 - laneCs[a] - laneCs[b]);
      valArena[o1 + i] = laneF[f + 1] - A1 * (s1 - laneCs[a + 1] - laneCs[b + 1]);
      valArena[o2 + i] = laneF[f + 2] - A2 * (s2 - laneCs[a + 2] - laneCs[b + 2]);
      valArena[o3 + i] = laneF[f + 3] - A3 * (s3 - laneCs[a + 3] - laneCs[b + 3]);
    }
  }

  // The terminals of one kind of a block, a group of lanes at a time, or one by one into the same slots: folds, and what
  // is left for a last group that would leave too many lanes empty. Forced lanes take every terminal.
  function terminals(t, pl, list, count, isFold, table) {
    const zero = largest * maxN;
    const u = U[t];
    const least = blocks[t].fold ? 1 : isFold ? Infinity : LANE_THRESHOLDS.showdown;
    for (let start = 0; start < count; start += LANES) {
      if (count - start < least) {
        for (let x = start; x < count; x += 1) {
          const node = list[x];
          const reach = reachViews[rp[node]];
          const values = valViews[slot[node]];
          if (isFold) foldValue(t, node, pl, reach, values); else showdownValue(t, node, pl, reach, values, table);
        }
        return;
      }
      for (let k = 0; k < LANES; k += 1) {
        const at = start + k;
        if (at < count) {
          const node = list[at];
          laneReach[k] = rp[node] * maxN;
          laneOut[k] = slot[node] * maxN;
          laneAmount[k] = u[6 * node + 3 * pl];
        } else { laneReach[k] = zero; laneOut[k] = zero; laneAmount[k] = 0; }
      }
      if (isFold) laneFold(pl); else laneShowdown(pl, table);
    }
  }

  function walkBlock(t, R, S, off, ord, pl, opp, out, mode) {
    const T = templates[t];
    const L = Ls[t];
    place(t);
    const kids = T.kids;
    const n = size[pl];
    const m = size[1 - pl];
    const count = T.size;
    for (let j = 0; j < m; j += 1) reachArena[j] = opp[j];
    for (let li = 0; li < count; li += 1) {
      if (T.kind[li] !== DECISION) continue;
      const first = T.childStart[li];
      const actions = T.childCount[li];
      const here = rp[li];
      if (T.player[li] === pl) { for (let a = 0; a < actions; a += 1) rp[kids[first + a]] = here; continue; }
      const at = slot[kids[first]];
      const locked = lockAt(ord + T.decisionIndex[li]);
      if (locked >= 0) splitLocked(locked, actions, m, reachViews[here], reachViews, at);
      else {
        let regret = R;
        let sum = S;
        let base = off + L.cellOffset[li];
        if (binding) { const k = ord + T.decisionIndex[li]; regret = bindRegret[k]; sum = bindSum[k]; base = 0; }
        split(regret, sum, base, actions, m, reachViews[here], reachViews, at, mode);
      }
      for (let a = 0; a < actions; a += 1) rp[kids[first + a]] = at + a;
    }
    terminals(t, pl, folds, foldCount, true, null);
    terminals(t, pl, shows, showCount, false, tableFor(dealt));
    for (let li = count - 1; li >= 0; li -= 1) {
      if (T.kind[li] !== DECISION) continue;
      const actions = T.childCount[li];
      const at = slot[kids[T.childStart[li]]];
      const to = li === 0 ? out : valViews[slot[li]];
      if (T.player[li] !== pl) { add(actions, n, valViews, at, to); continue; }
      const locked = lockAt(ord + T.decisionIndex[li]);
      if (locked >= 0) { takeLock(locked, actions * n); weigh(actions, n, valViews, at, to); continue; }
      if (mode === 1) { best(actions, n, valViews, at, to); continue; }
      let regret = R;
      let sum = S;
      let base = off + L.cellOffset[li];
      if (binding) { const k = ord + T.decisionIndex[li]; regret = bindRegret[k]; sum = bindSum[k]; base = 0; }
      if (mode === 0) { learn(regret, base, actions, n, valViews, at, to); continue; }
      averageStrategy(regret, sum, base, actions, n, sigma);
      weigh(actions, n, valViews, at, to);
    }
  }

  // ------------------------------------------------------------ the walk of a part on a heap
  // walkBlock, walk and what they call, with the loops of kernel-hot.js. The storage, the tables and every vector here are
  // in the heap (a level vector, a slot of the arenas): the loops take addresses, in bytes. A block has every terminal in
  // lanes. In mode 2 the player's own decisions are weighed by the functions above.
  const hot = heap ? heap.hot : null;
  const layout = heap ? heap.plan.layout : null;
  const rowBytes = heap ? heap.shape.rowBytes : 0;
  const hotLevels = heap ? heap.shape.levels.map((count, d) => Array.from({ length: count }, (_, k) => new Float64Array(memory, layout.levels[d] + k * rowBytes, maxN))) : [];
  const hotValues = Array.from({ length: heap ? largest : 0 }, (_, s) => new Float64Array(memory, layout.values + s * rowBytes, maxN));
  const frame = heap ? new Int32Array(memory, layout.frame, FRAME.bytes / 4) : null;
  const amounts = heap ? new Float64Array(memory, layout.frame + FRAME.amount, 8) : null;
  const zeroRow = heap ? layout.reach + largest * rowBytes : 0;
  const sinkRow = heap ? layout.values + largest * rowBytes : 0;
  const inFrame = (field, value) => { frame[FRAME[field] / 4] = value; };
  if (heap) {
    for (let p = 0; p < 2; p += 1) {
      new Uint8Array(memory, layout.cards[p][0], size[p]).set(hands[p].c1);
      new Uint8Array(memory, layout.cards[p][1], size[p]).set(hands[p].c2);
      new Int32Array(memory, layout.twins[p], size[p]).set(same[p].map((t) => (t >= 0 ? t : maxN)));
    }
    inFrame('laneF', layout.laneBeaten);
    inFrame('laneCs', layout.laneCards);
  }
  // What the terminals of one kind have in common: folds with the hands in the order of the range, showdowns in the order
  // of the runout's table.
  function frameFor(pl, table) {
    const other = 1 - pl;
    inFrame('n', size[pl]);
    inFrame('m', size[other]);
    const [mine, theirs] = table ? [pl, other].map((p) => [table.c1[p].byteOffset, table.c2[p].byteOffset]) : [layout.cards[pl], layout.cards[other]];
    inFrame('c1M', mine[0]);
    inFrame('c2M', mine[1]);
    inFrame('c1O', theirs[0]);
    inFrame('c2O', theirs[1]);
    if (!table) { inFrame('twin', layout.twins[pl]); return; }
    inFrame('order', table.order[pl].byteOffset);
    inFrame('oO', table.order[other].byteOffset);
    inFrame('below', table.below[pl].byteOffset);
    inFrame('above', table.above[pl].byteOffset);
    inFrame('first', table.first[pl]);
  }
  function lane(k, reachAt, valuesAt, amount) {
    frame[FRAME.reach / 4 + k] = reachAt;
    frame[FRAME.out / 4 + k] = valuesAt;
    amounts[k] = amount;
  }
  // One terminal: two lanes, one of them spare.
  function hotTerminal(t, node, pl, opp, out, table) {
    frameFor(pl, table);
    lane(0, opp.byteOffset, out.byteOffset, U[t][6 * node + 3 * pl]);
    lane(1, zeroRow, sinkRow, 0);
    inFrame('laneR', layout.laneReach[2]);
    (table ? hot.showdown : hot.fold)[2](layout.frame);
  }
  // Those of one kind of a block, eight lanes at a time and what is left in the fewest that take it.
  function hotTerminals(t, pl, list, count, table) {
    if (count === 0) return;
    frameFor(pl, table);
    const loops = table ? hot.showdown : hot.fold;
    for (let start = 0; start < count;) {
      const left = count - start;
      const width = left > 4 ? 8 : left > 2 ? 4 : 2;
      for (let k = 0; k < width; k += 1) {
        if (k < left) { const node = list[start + k]; lane(k, rp[node], layout.values + slot[node] * rowBytes, U[t][6 * node + 3 * pl]); } else lane(k, zeroRow, sinkRow, 0);
      }
      inFrame('laneR', layout.laneReach[width]);
      loops[width](layout.frame);
      start += width;
    }
  }
  // (`rp` holds the address of a node's opponent reach.)
  function hotBlock(t, R, S, off, pl, opp, out, mode) {
    const { kids, childStart, childCount, kind, player, size: count } = templates[t];
    const { cellOffset } = Ls[t];
    place(t);
    const n = size[pl];
    const m = size[1 - pl];
    const regrets = R.byteOffset + 4 * off;
    const sums = S.byteOffset + 4 * off;
    rp[0] = opp.byteOffset;
    for (let li = 0; li < count; li += 1) {
      if (kind[li] !== DECISION) continue;
      const first = childStart[li];
      const actions = childCount[li];
      const here = rp[li];
      if (player[li] === pl) { for (let a = 0; a < actions; a += 1) rp[kids[first + a]] = here; continue; }
      const at = layout.reach + slot[kids[first]] * rowBytes;
      const base = 4 * cellOffset[li];
      if (mode === 0) hot.split[actions](regrets + base, sums + base, m, here, at, rowBytes, sumDiscount);
      else hot.average[actions](regrets + base, sums + base, m, here, at, rowBytes);
      for (let a = 0; a < actions; a += 1) rp[kids[first + a]] = at + a * rowBytes;
    }
    hotTerminals(t, pl, folds, foldCount, null);
    hotTerminals(t, pl, shows, showCount, tableFor(dealt));
    for (let li = count - 1; li >= 0; li -= 1) {
      if (kind[li] !== DECISION) continue;
      const actions = childCount[li];
      const from = slot[kids[childStart[li]]];
      const at = layout.values + from * rowBytes;
      const to = li === 0 ? out : hotValues[slot[li]];
      if (player[li] !== pl) hot.add[actions](at, rowBytes, n, to.byteOffset);
      else if (mode === 0) hot.learn[actions](regrets + 4 * cellOffset[li], n, at, rowBytes, to.byteOffset, positiveDiscount);
      else if (mode === 1) hot.best[actions](at, rowBytes, n, to.byteOffset);
      else {
        averageStrategy(R, S, off + cellOffset[li], actions, n, sigma);
        weigh(actions, n, hotValues, from, to);
      }
    }
  }
  function hotWalk(t, node, R, S, off, pl, opp, out, depth, mode) {
    if (blocks[t]) { hotBlock(t, R, S, off, pl, opp, out, mode); return; }
    const T = templates[t];
    const kind = T.kind[node];
    if (kind === FOLD) { hotTerminal(t, node, pl, opp, out, null); return; }
    if (kind === SHOWDOWN) { hotTerminal(t, node, pl, opp, out, tableFor(dealt)); return; }
    const n = size[pl];
    const m = size[1 - pl];
    const level = hotLevels[depth];
    if (kind === EXIT) {
      const e = T.exitIndex[node];
      const c = T.exitTemplate[e];
      const [child, reach] = level;
      const scale = 1 / (52 - board.length - dealt.length - 4);
      out.fill(0, 0, n);
      let childOff = off + Ls[t].exitBase[e];
      for (let x = 0; x < deck.length; x += 1) {
        const card = deck[x];
        if (dealt.includes(card)) continue;
        hot.copy(reach.byteOffset, opp.byteOffset, 8 * m);
        const blockedOpp = withCard[1 - pl][card];
        for (let b = 0; b < blockedOpp.length; b += 1) reach[blockedOpp[b]] = 0;
        dealt.push(card);
        hotWalk(c, 0, R, S, childOff, pl, reach, child, depth + 1, mode);
        dealt.pop();
        const blockedMine = withCard[pl][card];
        for (let b = 0; b < blockedMine.length; b += 1) child[blockedMine[b]] = 0;
        hot.addTo(out.byteOffset, child.byteOffset, n);
        childOff += Ls[c].size;
      }
      for (let i = 0; i < n; i += 1) out[i] *= scale;
      return;
    }
    const actions = T.childCount[node];
    const first = T.childStart[node];
    const base = off + Ls[t].cellOffset[node];
    if (T.player[node] === pl) {
      for (let a = 0; a < actions; a += 1) hotWalk(t, T.kids[first + a], R, S, off, pl, opp, level[a], depth + 1, mode);
      if (mode === 0) hot.learn[actions](R.byteOffset + 4 * base, n, level[0].byteOffset, rowBytes, out.byteOffset, positiveDiscount);
      else if (mode === 1) hot.best[actions](level[0].byteOffset, rowBytes, n, out.byteOffset);
      else {
        averageStrategy(R, S, base, actions, n, sigma);
        weigh(actions, n, level, 0, out);
      }
      return;
    }
    if (mode === 0) hot.split[actions](R.byteOffset + 4 * base, S.byteOffset + 4 * base, m, opp.byteOffset, level[0].byteOffset, rowBytes, sumDiscount);
    else hot.average[actions](R.byteOffset + 4 * base, S.byteOffset + 4 * base, m, opp.byteOffset, level[0].byteOffset, rowBytes);
    for (let a = 0; a < actions; a += 1) hotWalk(t, T.kids[first + a], R, S, off, pl, level[a], level[actions + a], depth + 1, mode);
    hot.add[actions](level[actions].byteOffset, rowBytes, n, out.byteOffset);
  }
  // Where a walk of the heap starts: an array elsewhere has an address too, and the loops would take it for one of theirs.
  function fromHeap(...views) { if (!views.every((view) => view?.buffer === memory)) throw coded('SOLVER_INTERNAL', 'a vector that is not in the heap'); }

  // ------------------------------------------------------------ the recursive walk (cfr.js walk)
  // mode: 0 = DCFR update, 1 = best response of `pl` to the average strategy, 2 = both players on their average
  // strategy (values only). (R, S, off) is the page and offset of the instance, `ord` its first decision's ordinal.
  let slotSums = null;
  let loneRun = null;
  function walk(t, node, R, S, off, ord, pl, opp, out, depth, mode) {
    // A block in three passes starts at its root. A query that starts inside one (below) walks the rest of it here, with
    // the same arithmetic: lanes 0 and LANES give the same bytes.
    if (blocks[t] && node === 0) { walkBlock(t, R, S, off, ord, pl, opp, out, mode); return; }
    const T = templates[t];
    const kind = T.kind[node];
    if (kind === FOLD) { foldValue(t, node, pl, opp, out); return; }
    if (kind === SHOWDOWN) { showdownValue(t, node, pl, opp, out, tableFor(dealt)); return; }
    const n = size[pl];
    const m = size[1 - pl];
    if (kind === EXIT) {
      const e = T.exitIndex[node];
      // Cards left for the dealer once both players hold two.
      const scale = 1 / (52 - board.length - dealt.length - 4);
      if (external) {
        // The chance node of cfr.js, its children summed by the shards in card order (kernel-split.js sumSlot).
        const at = e * n;
        for (let i = 0; i < n; i += 1) out[i] = slotSums[at + i] * scale;
        return;
      }
      const c = T.exitTemplate[e];
      const L = Ls[t];
      const C = Ls[c];
      const child = scratch(depth, 0);
      const reach = scratch(depth, 1);
      out.fill(0, 0, n);
      let childOff = off + L.exitBase[e];
      let childOrd = ord + L.exitDBase[e];
      for (let x = 0; x < deck.length; x += 1) {
        const card = deck[x];
        if (dealt.includes(card)) continue;
        for (let j = 0; j < m; j += 1) reach[j] = opp[j];
        const blockedOpp = withCard[1 - pl][card];
        for (let b = 0; b < blockedOpp.length; b += 1) reach[blockedOpp[b]] = 0;
        dealt.push(card);
        walk(c, 0, R, S, childOff, childOrd, pl, reach, child, depth + 1, mode);
        dealt.pop();
        const blockedMine = withCard[pl][card];
        for (let b = 0; b < blockedMine.length; b += 1) child[blockedMine[b]] = 0;
        for (let i = 0; i < n; i += 1) out[i] += child[i];
        childOff += C.size;
        childOrd += C.dsize;
      }
      for (let i = 0; i < n; i += 1) out[i] *= scale;
      return;
    }
    const actions = T.childCount[node];
    const first = T.childStart[node];
    let regret = R;
    let sum = S;
    let base = off + Ls[t].cellOffset[node];
    if (binding) { const k = ord + T.decisionIndex[node]; regret = bindRegret[k]; sum = bindSum[k]; base = 0; }
    const locked = lockAt(ord + T.decisionIndex[node]);
    if (T.player[node] === pl) {
      const values = levelOf(depth, actions);
      for (let a = 0; a < actions; a += 1) walk(t, T.kids[first + a], R, S, off, ord, pl, opp, values[a], depth + 1, mode);
      if (locked >= 0) { takeLock(locked, actions * n); weigh(actions, n, values, 0, out); return; }
      if (mode === 0) { learn(regret, base, actions, n, values, 0, out); return; }
      if (mode === 1) { best(actions, n, values, 0, out); return; }
      averageStrategy(regret, sum, base, actions, n, sigma);
      weigh(actions, n, values, 0, out);
      return;
    }
    // The opponent acts: the children's reaches, then their values.
    const level = levelOf(depth, 2 * actions);
    if (locked >= 0) splitLocked(locked, actions, m, opp, level, 0); else split(regret, sum, base, actions, m, opp, level, 0, mode);
    for (let a = 0; a < actions; a += 1) walk(t, T.kids[first + a], R, S, off, ord, pl, level[a], level[actions + a], depth + 1, mode);
    add(actions, n, level, actions, out);
  }

  // The upper part's top-down pass: the opponent's reach at every exit, nothing updated, no value computed.
  let reachOut = null;
  function collect(node, R, S, pl, opp, depth, mode) {
    const T = templates[rootTemplate];
    const kind = T.kind[node];
    if (kind === FOLD || kind === SHOWDOWN) return;
    const m = size[1 - pl];
    if (kind === EXIT) {
      const at = T.exitIndex[node] * m;
      for (let j = 0; j < m; j += 1) reachOut[at + j] = opp[j];
      return;
    }
    const actions = T.childCount[node];
    const first = T.childStart[node];
    if (T.player[node] === pl) {
      for (let a = 0; a < actions; a += 1) collect(T.kids[first + a], R, S, pl, opp, depth + 1, mode);
      return;
    }
    let regret = R;
    let sum = S;
    let base = Ls[rootTemplate].cellOffset[node];
    if (binding) { const k = T.decisionIndex[node]; regret = bindRegret[k]; sum = bindSum[k]; base = 0; }
    const locked = lockAt(T.decisionIndex[node]);
    if (locked >= 0) takeLock(locked, actions * m);
    else if (mode === 0) matchRegrets(regret, base, actions, m, sigma); else averageStrategy(regret, sum, base, actions, m, sigma);
    const reaches = levelOf(depth, actions);
    for (let a = 0; a < actions; a += 1) { const reach = reaches[a]; for (let j = 0, x = a * m; j < m; j += 1, x += 1) reach[j] = opp[j] * sigma[x]; }
    for (let a = 0; a < actions; a += 1) collect(T.kids[first + a], R, S, pl, reaches[a], depth + 1, mode);
  }

  // ------------------------------------------------------------ queries (of a stopped solve: nothing is written)
  // A decision of this part by address { entry, exit, next, node }: in the upper part's root block (entry -1); in an
  // entry's block (exit -1); or in the block below exit `exit` of an entry's block for the `next`-th card left once the
  // entry's card is out. Its template, node, storage (page, offset, ordinal) and the cards dealt since the root.
  // SOLVER_SPEC_INVALID for anything else: what is read of the address is read once, as whole numbers. `depth` is where
  // a traversal of this part meets the decision (the root block's root at 0, an entry's at 1, the block below an exit one
  // past the exit): a query walks from there, so each level of scratch vectors is asked for no more than a traversal asks.
  const exitTemplates = templates[rootTemplate].exitTemplate;
  // Per template: each node's depth below the template's root, and the node of each exit.
  function depths() {
    if (queries.depths) return queries.depths;
    queries.depths = templates.map((T) => {
      const below = new Int32Array(T.size);
      const exitNode = new Int32Array(T.exits);
      // A node comes after its parent in a template.
      for (let x = 0; x < T.size; x += 1) {
        if (T.kind[x] === EXIT) exitNode[T.exitIndex[x]] = x;
        if (T.kind[x] !== DECISION) continue;
        for (let a = 0; a < T.childCount[x]; a += 1) below[T.kids[T.childStart[x] + a]] = below[x] + 1;
      }
      return { below, exitNode };
    });
    return queries.depths;
  }
  // The first level of the query arena: one past the deepest a traversal of this part goes (the levels of an exit's
  // child template start one past the exit; a shard meets its entries no deeper than the whole tree does).
  function queryBase() {
    if (queries.base >= 0) return queries.base;
    const all = depths();
    const deepest = new Int32Array(templates.length).fill(-1);
    const from = (t) => {
      if (deepest[t] >= 0) return deepest[t];
      const T = templates[t];
      const { below } = all[t];
      let most = 0;
      for (let x = 0; x < T.size; x += 1) {
        most = Math.max(most, below[x]);
        if (T.kind[x] === EXIT) most = Math.max(most, below[x] + 1 + from(T.exitTemplate[T.exitIndex[x]]));
      }
      deepest[t] = most;
      return most;
    };
    queries.base = from(rootTemplate) + 1;
    return queries.base;
  }
  function instanceOf(address) {
    const bad = () => coded('SOLVER_SPEC_INVALID', 'address');
    if (!isObject(address)) throw bad();
    const { entry, exit, next, node } = address;
    if (![entry, exit, next, node].every(Number.isInteger)) throw bad();
    let t = rootTemplate;
    let R = null;
    let S = null;
    let off = 0;
    let ord = 0;
    let depth = 0;
    const cards = [];
    if (external) {
      if (entry !== -1 || exit !== -1 || next !== -1) throw bad();
      R = upperR;
      S = upperS;
    } else {
      if (entry < 0 || entry >= entries.length) throw bad();
      const { slot, card, ord: first } = entries[entry];
      t = exitTemplates[slot];
      if (!binding) { R = regretPages[entry]; S = sumPages[entry]; }
      ord = first;
      cards.push(card);
      depth = 1;
      if (exit === -1) {
        if (next !== -1) throw bad();
      } else {
        const T = templates[t];
        const L = Ls[t];
        if (exit < 0 || exit >= T.exits || next < 0 || next >= L.cardCount) throw bad();
        const child = T.exitTemplate[exit];
        off = L.exitBase[exit] + next * Ls[child].size;
        ord += L.exitDBase[exit] + next * Ls[child].dsize;
        const { below, exitNode } = depths()[t];
        depth += below[exitNode[exit]] + 1;
        // The card of walk's deal loop: the deck in order, the entry's card left out.
        let k = 0;
        for (const other of deck) {
          if (other === card) continue;
          if (k === next) { cards.push(other); break; }
          k += 1;
        }
        t = child;
      }
    }
    if (node < 0 || node >= templates[t].size || templates[t].kind[node] !== DECISION) throw bad();
    return { t, node, R, S, off, ord, cards, depth: depth + depths()[t].below[node] };
  }
  // The values of player `pl` (who acts at the decision) at each of its children, both players on their average strategies
  // (mode 2): what cfr.js valuesAt gives for each child, from the opponent's reach `opp` at the decision.
  // A query's player and opponent reach, as kernel-split.js valuesQuery checks them before anything runs: checked again
  // here, where a part takes them (a worker's message included). Each reach is in [0, 1], and 0 for a hand holding a card
  // dealt since the root (the kernel's showdowns count on it, cfr.js's do not).
  // A reach of the wrong kind or length, or a player who is neither, is refused before anything is looked up: the first
  // query of a part makes its depth tables (instanceOf), and a refused one makes nothing.
  function checkShape(pl, opp) {
    if (pl !== 0 && pl !== 1) throw coded('SOLVER_SPEC_INVALID', 'the player does not act there');
    if (plainTyped(opp, 'Float64Array')?.length !== size[1 - pl]) throw coded('SOLVER_SPEC_INVALID', 'reach');
  }
  function checkQuery(at, pl, opp) {
    if ((pl !== 0 && pl !== 1) || templates[at.t].player[at.node] !== pl) throw coded('SOLVER_SPEC_INVALID', 'the player does not act there');
    if (plainTyped(opp, 'Float64Array')?.length !== size[1 - pl]) throw coded('SOLVER_SPEC_INVALID', 'reach');
    const { c1, c2 } = hands[1 - pl];
    for (let j = 0; j < opp.length; j += 1) {
      const r = opp[j];
      if (!(r >= 0 && r <= 1)) throw coded('SOLVER_SPEC_INVALID', 'reach');
      if (r !== 0 && (at.cards.includes(c1[j]) || at.cards.includes(c2[j]))) throw coded('SOLVER_SPEC_INVALID', 'reach for a hand holding a dealt card');
    }
  }
  function childValues(at, pl, opp) {
    const T = templates[at.t];
    checkQuery(at, pl, opp);
    const first = T.childStart[at.node];
    // A traversal makes no levels inside a block (walkBlock has its arenas), and meets one template's block at as many
    // depths as lines lead to it. A query that starts inside one walks below every level a traversal makes, at the depth
    // of each node under the block's root, wherever the block was met: the query arena (kernel-split.js
    // queryArenaVectors counts it).
    // A part on a heap walks a block's rest there too, with the functions above (the storage and the tables are views like
    // any other); a query that starts above a block walks the heap, from the vectors of the decision's own level, which
    // nothing below it uses: the reach in the first, what each child gives in the second.
    const onHeap = heap && !blocks[at.t];
    const depth = blocks[at.t] ? queryBase() + depths()[at.t].below[at.node] : at.depth;
    const outs = [];
    const [from, to] = onHeap ? hotLevels[depth] : [];
    if (onHeap) { fromHeap(from, to, at.R, at.S); from.set(opp); }
    for (const card of at.cards) dealt.push(card);
    try {
      for (let a = 0; a < T.childCount[at.node]; a += 1) {
        if (onHeap) {
          hotWalk(at.t, T.kids[first + a], at.R, at.S, at.off, pl, from, to, depth + 1, 2);
          outs.push(to.slice(0, size[pl]));
          continue;
        }
        const out = new Float64Array(size[pl]);
        walk(at.t, T.kids[first + a], at.R, at.S, at.off, at.ord, pl, opp, out, depth + 1, 2);
        outs.push(out);
      }
    } finally { for (let k = 0; k < at.cards.length; k += 1) dealt.pop(); }
    return outs;
  }
  // ------------------------------------------------------------ one hand that is not of the range (#542)
  // Its value is a hypothetical: the opponent keeps its average strategy and the hand takes its best action at every
  // later decision (solution.js outsideNumbers). The sums are the same ones in the same order, so the values are cfr.js's
  // to the byte: `mine` is the hand's two cards, `opp` the opponent's reach with 0 for every hand that holds one of them.
  // Nothing is written; the vectors are those of a query (a level of a traversal, or the query arena inside a block).
  // `loneRun` keeps the signs of the runout read last (+1 the hand beats, 0 splits, -1 loses) and that runout.
  function loneStrength(q, k, full) {
    const table = loneRun.table;
    seven[0] = table.c1[q][k];
    seven[1] = table.c2[q][k];
    for (let x = 0; x < full.length; x += 1) seven[x + 2] = full[x];
    return scoreCards(seven);
  }
  // The signs of the opponent's hands on this board: the place of the two cards in the strength order of its table.
  function loneSigns(pl) {
    const key = runoutKey(dealt);
    if (loneRun.key === key) return loneRun.signs;
    const table = tableFor(dealt);
    const q = 1 - pl;
    const full = [...board, ...dealt];
    const [a1, a2] = loneRun.mine;
    loneRun.table = table;
    const score = scoreCards([a1, a2, ...full]);
    // The first place that is not weaker, then the first that is stronger (`first` hands hold a card of the board).
    const bound = (past) => {
      let low = table.first[pl];
      let high = size[q];
      while (low < high) {
        const mid = (low + high) >> 1;
        const other = loneStrength(q, mid, full);
        if (past ? other <= score : other < score) low = mid + 1; else high = mid;
      }
      return low;
    };
    const ties = bound(false);
    const beaten = bound(true);
    const order = table.order[q];
    for (let k = 0; k < size[q]; k += 1) loneRun.signs[order[k]] = k < ties ? 1 : k < beaten ? 0 : -1;
    loneRun.key = key;
    return loneRun.signs;
  }
  // The value of the terminal: what cfr.js's walk of outsideNumbers sums, hand by hand in the opponent's order.
  function loneTerminal(t, node, pl, opp, showdown) {
    const m = size[1 - pl];
    const u = U[t];
    const at = 6 * node + 3 * pl;
    let total = 0;
    if (!showdown) {
      for (let j = 0; j < m; j += 1) total += opp[j];
      return u[at] * total;
    }
    const signs = loneSigns(pl);
    if (!utility.general) {
      for (let j = 0; j < m; j += 1) total += opp[j] * signs[j];
      return u[at] * total;
    }
    const win = u[at];
    const lose = u[at + 1];
    const tie = u[at + 2];
    for (let j = 0; j < m; j += 1) if (opp[j] > 0) total += opp[j] * (signs[j] > 0 ? win : signs[j] < 0 ? lose : tie);
    return total;
  }
  // The opponent's reaches at the root of a block: a traversal makes no level there and the query arena counts none (its
  // vectors are below the root). The arena of the three passes holds them (a part on a heap has its own in the heap);
  // nothing walks a block in passes during this.
  const loneRoots = heap ? Array.from({ length: largest }, (_, a) => new Float64Array(memory, layout.reach + a * rowBytes, maxN)) : reachViews;
  function lone(t, node, R, S, off, ord, pl, opp, depth) {
    // Entering a block: its vectors are the query arena's, as a query that starts inside one takes them.
    const within = blocks[t] && node === 0 ? queryBase() : depth;
    const T = templates[t];
    const kind = T.kind[node];
    if (kind === FOLD || kind === SHOWDOWN) return loneTerminal(t, node, pl, opp, kind === SHOWDOWN);
    const m = size[1 - pl];
    const levels = heap && !blocks[t] ? hotLevels[within] : null;
    if (kind === EXIT) {
      // The upper part's exits: the values the shards answered for each slot.
      if (external) return loneRun.exits[T.exitIndex[node]];
      const e = T.exitIndex[node];
      const c = T.exitTemplate[e];
      const C = Ls[c];
      const reach = levels ? levels[1] : scratch(within, 1);
      const cards = 52 - board.length - dealt.length - 4;
      const [a1, a2] = loneRun.mine;
      let childOff = off + Ls[t].exitBase[e];
      let childOrd = ord + Ls[t].exitDBase[e];
      let total = 0;
      for (let x = 0; x < deck.length; x += 1) {
        const card = deck[x];
        if (dealt.includes(card)) continue;
        if (card !== a1 && card !== a2) {
          for (let j = 0; j < m; j += 1) reach[j] = opp[j];
          const blockedOpp = withCard[1 - pl][card];
          for (let b = 0; b < blockedOpp.length; b += 1) reach[blockedOpp[b]] = 0;
          dealt.push(card);
          total += lone(c, 0, R, S, childOff, childOrd, pl, reach, within + 1);
          dealt.pop();
        }
        childOff += C.size;
        childOrd += C.dsize;
      }
      return total / cards;
    }
    const actions = T.childCount[node];
    const first = T.childStart[node];
    if (T.player[node] === pl) {
      let best = -Infinity;
      for (let a = 0; a < actions; a += 1) {
        const value = lone(t, T.kids[first + a], R, S, off, ord, pl, opp, within + 1);
        if (value > best) best = value;
      }
      return best;
    }
    let regret = R;
    let sum = S;
    let base = off + Ls[t].cellOffset[node];
    if (binding) { const k = ord + T.decisionIndex[node]; regret = bindRegret[k]; sum = bindSum[k]; base = 0; }
    const locked = lockAt(ord + T.decisionIndex[node]);
    const reaches = levels ?? (blocks[t] && node === 0 ? loneRoots : levelOf(within, actions));
    if (locked >= 0) splitLocked(locked, actions, m, opp, reaches, 0); else split(regret, sum, base, actions, m, opp, reaches, 0, 2);
    let total = 0;
    for (let a = 0; a < actions; a += 1) total += lone(t, T.kids[first + a], R, S, off, ord, pl, reaches[a], within + 1);
    return total;
  }
  // The values of the hand at each child of the decision `at` (instanceOf), from the opponent's reach `opp` there.
  function loneChildren(at, pl, mine, opp, exits = null) {
    checkQuery(at, pl, opp);
    const T = templates[at.t];
    const first = T.childStart[at.node];
    const depth = blocks[at.t] ? queryBase() + depths()[at.t].below[at.node] : at.depth;
    const out = new Float64Array(T.childCount[at.node]);
    loneRun = { mine, exits, signs: sweepW, key: -1, table: null };
    for (const card of at.cards) dealt.push(card);
    try {
      for (let a = 0; a < out.length; a += 1) out[a] = lone(at.t, T.kids[first + a], at.R, at.S, at.off, at.ord, pl, opp, depth + 1);
    } finally { for (let k = 0; k < at.cards.length; k += 1) dealt.pop(); loneRun = null; }
    return out;
  }
  // The root block's exits below a node of it, in order.
  function slotsBelow(start) {
    const T = templates[rootTemplate];
    const out = [];
    (function visit(node) {
      if (T.kind[node] === EXIT) { out.push(T.exitIndex[node]); return; }
      if (T.kind[node] !== DECISION) return;
      for (let a = 0; a < T.childCount[node]; a += 1) visit(T.kids[T.childStart[node] + a]);
    })(start);
    return out.sort((x, y) => x - y);
  }

  const rootReach = [Float64Array.from(hands[0].weight), Float64Array.from(hands[1].weight)];
  const rootOut = [new Float64Array(size[0]), new Float64Array(size[1])];
  const upperR = external ? (binding ? null : regretPages[0]) : null;
  const upperS = external ? (binding ? null : sumPages[0]) : null;
  // The scratch arrays made so far: all there is but the pages and the spot this part made for itself. The vectors of the
  // levels come on top, as a traversal reaches them: estimateKernelBytes (kernel-split.js) counts both. (Of a part on a
  // heap also what the heap has besides its pages and tables: the levels, the arenas, the lanes and what is left over.)
  const heapRest = heap ? heap.plan.bytes - storageBytes - heap.plan.runouts * (size[0] + size[1]) * TABLE_BYTES_PER_HAND : 0;
  const scratchBytes = heapRest + [...same, ...withCard.flat(), cardSum, sweepW, sweepL, sweepC, sigma, reachArena, valArena, rp, slot, folds, shows,
    laneR, laneF, laneCs, laneReach, laneOut, laneAmount, ...rootReach, ...rootOut]
    .reduce((total, { byteLength }) => total + byteLength, 0);
  const checkMode = (mode) => { if (mode !== 0 && mode !== 1 && mode !== 2) throw coded('SOLVER_INTERNAL', 'traversal mode'); };

  return {
    size,
    get storageBytes() { return storageBytes; },
    get tableBytes() { return tableBytes; },
    scratchBytes,
    lanes: { forced: lanes, blocks: blocks.filter(Boolean).length, fold: blocks.filter((b) => b?.fold).length,
      showdown: blocks.filter((b) => b?.showdown).length },
    engine,
    heaps: heap ? [heap.plan.bytes] : [],
    /** The discounts of the iteration after `previous` (cfr.js iterate does this first). */
    begin(previous) {
      const discounts = discountsAfter(previous);
      positiveDiscount = discounts.positive;
      sumDiscount = discounts.sum;
    },
    /** Upper part: the opponent's reach at every exit into `out` (slot e at e x m). */
    topDown(pl, mode, out) {
      if (!external) throw coded('SOLVER_INTERNAL', 'topDown on a shard');
      checkMode(mode);
      reachOut = out;
      try { collect(0, upperR, upperS, pl, rootReach[1 - pl], 0, mode); } finally { reachOut = null; }
    },
    /** Upper part: the traversal with the exits' child sums (slot e at e x n), updating; returns sum(rootOut x rootReach). */
    bottomUp(pl, mode, sums) {
      if (!external) throw coded('SOLVER_INTERNAL', 'bottomUp on a shard');
      checkMode(mode);
      slotSums = sums;
      try { walk(rootTemplate, 0, upperR, upperS, 0, 0, pl, rootReach[1 - pl], rootOut[pl], 0, mode); } finally { slotSums = null; }
      let total = 0;
      for (let i = 0; i < size[pl]; i += 1) total += rootOut[pl][i] * rootReach[pl][i];
      return total;
    },
    /**
     * Shard: the child vector of every entry into `outs` (entry e at e x n), as the chance loop of cfr.js computes it
     * for that card, from the opponent's reach at the entry's exit (`reach`, slot s at s x m).
     */
    evaluate(pl, mode, reach, outs, slots = null) {
      if (external) throw coded('SOLVER_INTERNAL', 'evaluate on the upper part');
      checkMode(mode);
      const n = size[pl];
      const m = size[1 - pl];
      const [child, opp] = heap ? hotLevels[0] : [scratch(0, 0), scratch(0, 1)];
      if (heap) fromHeap(child, opp, ...regretPages, ...sumPages);
      const exits = templates[rootTemplate].exitTemplate;
      const wanted = slots === null ? null : new Set(slots);
      for (let e = 0; e < entries.length; e += 1) {
        const { slot, card, ord } = entries[e];
        if (wanted !== null && !wanted.has(slot)) { outs.fill(0, e * n, (e + 1) * n); continue; }
        for (let j = 0; j < m; j += 1) opp[j] = reach[slot * m + j];
        const blockedOpp = withCard[1 - pl][card];
        for (let b = 0; b < blockedOpp.length; b += 1) opp[blockedOpp[b]] = 0;
        dealt.push(card);
        try {
          if (heap) hotWalk(exits[slot], 0, regretPages[e], sumPages[e], 0, pl, opp, child, 1, mode);
          else walk(exits[slot], 0, binding ? null : regretPages[e], binding ? null : sumPages[e], 0, ord, pl, opp, child, 1, mode);
        } finally { dealt.pop(); }
        const blockedMine = withCard[pl][card];
        for (let b = 0; b < blockedMine.length; b += 1) child[blockedMine[b]] = 0;
        for (let i = 0; i < n; i += 1) outs[e * n + i] = child[i];
      }
    },
    /** The pages (the arrays themselves): { regrets, sums }, null with shared storage. */
    pages() { return binding ? null : { regrets: regretPages, sums: sumPages }; },
    /** The average strategy of the decision at `address` (see instanceOf), as cfr.js averageStrategy gives it. */
    averageAt(address) {
      const at = instanceOf(address);
      const T = templates[at.t];
      let regret = at.R;
      let sum = at.S;
      let base = at.off + Ls[at.t].cellOffset[at.node];
      if (binding) { const k = at.ord + T.decisionIndex[at.node]; regret = bindRegret[k]; sum = bindSum[k]; base = 0; }
      const actions = T.childCount[at.node];
      const n = size[T.player[at.node]];
      const locked = lockAt(at.ord + T.decisionIndex[at.node]);
      // A copy, on memory of its own: what is answered leaves with the message, or is the caller's.
      if (locked >= 0) return Float64Array.from(lockCells.subarray(locked, locked + actions * n));
      return averageStrategy(regret, sum, base, actions, n, new Float64Array(actions * n));
    },
    /** Shard: player `pl`'s values at each child of its decision at `address`, from the opponent's reach `opp` there. */
    valuesFrom(address, pl, opp) {
      if (external) throw coded('SOLVER_INTERNAL', 'valuesFrom on the upper part');
      checkShape(pl, opp);
      return childValues(instanceOf(address), pl, opp);
    },
    /** Shard: the value of the hand `mine` at each child of its decision at `address` (a block of an entry). */
    outsideFrom(address, pl, mine, opp) {
      if (external) throw coded('SOLVER_INTERNAL', 'outsideFrom on the upper part');
      checkShape(pl, opp);
      return loneChildren(instanceOf(address), pl, mine, opp);
    },
    /**
     * Shard: the value of the hand `mine` in every entry (0 for a slot not asked for, and for a card it holds), from the
     * opponent's reach at the entry's exit (slot s at s x m), into the front of `out`: a traversal's vector of child
     * values (`entries x hands`), which the next one writes again.
     */
    outsideEvaluate(pl, mine, reach, slots, out) {
      if (external) throw coded('SOLVER_INTERNAL', 'outsideEvaluate on the upper part');
      const m = size[1 - pl];
      const opp = heap ? hotLevels[0][1] : scratch(0, 1);
      const exits = templates[rootTemplate].exitTemplate;
      const wanted = new Set(slots);
      out.fill(0, 0, entries.length);
      const [a1, a2] = mine;
      loneRun = { mine, exits: null, signs: sweepW, key: -1, table: null };
      try {
        for (let e = 0; e < entries.length; e += 1) {
          const { slot, card, ord } = entries[e];
          if (!wanted.has(slot) || card === a1 || card === a2) continue;
          for (let j = 0; j < m; j += 1) opp[j] = reach[slot * m + j];
          const blocked = withCard[1 - pl][card];
          for (let b = 0; b < blocked.length; b += 1) opp[blocked[b]] = 0;
          dealt.push(card);
          try { out[e] = lone(exits[slot], 0, binding ? null : regretPages[e], binding ? null : sumPages[e], 0, ord, pl, opp, 1); } finally { dealt.pop(); }
        }
      } finally { loneRun = null; }
      return out;
    },
    /** Upper part: the value of the hand at each child of that decision; `exits[s]` is slot s's, below the chance node. */
    outsideUpFrom(address, pl, mine, opp, exits) {
      if (!external) throw coded('SOLVER_INTERNAL', 'outsideUpFrom on a shard');
      checkShape(pl, opp);
      return loneChildren(instanceOf(address), pl, mine, opp, exits);
    },
    /**
     * Upper part, a query's top-down pass from player `pl`'s decision at `address` (opponent's reach `opp` there): the
     * opponent's reach at every exit below it into `out` (slot e at e x m). Returns those slots, in order; the others are
     * not written.
     */
    topDownFrom(address, pl, opp, out) {
      if (!external) throw coded('SOLVER_INTERNAL', 'topDownFrom on a shard');
      checkShape(pl, opp);
      const at = instanceOf(address);
      checkQuery(at, pl, opp);
      // No exit below it (none at all in a river spot, whose traversal never walks collect): there is nothing to bring
      // down, and collect is not walked, so a query makes no level of it that a traversal does not.
      const slots = slotsBelow(at.node);
      if (slots.length === 0) return slots;
      reachOut = out;
      try { collect(at.node, upperR, upperS, pl, opp, at.depth, 2); } finally { reachOut = null; }
      return slots;
    },
    /** Upper part: the values at each child of that decision, with the exits' child sums (slot e at e x n) below it. */
    bottomUpFrom(address, pl, opp, sums) {
      if (!external) throw coded('SOLVER_INTERNAL', 'bottomUpFrom on a shard');
      checkShape(pl, opp);
      slotSums = sums;
      try { return childValues(instanceOf(address), pl, opp); } finally { slotSums = null; }
    },
  };
}
