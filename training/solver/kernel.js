// The solver kernel (pure: no I/O, no clock, no randomness): discounted CFR over the templates of kernel-tree.js,
// the same algorithm as cfr.js and, by construction, the same numbers. Every regret and strategy sum, and every value
// a traversal returns, is computed by the expression cfr.js uses, in the order it uses: the kernel is checked bit for
// bit against cfr.js (test/solver-kernel.test.js). What differs is where things are kept and how a tree is walked.
//   - The tree is not built: a block of it is an instance of a template, and its storage offset is arithmetic.
//   - Storage is f32 (regrets and strategy sums), computation f64, as in cfr.js.
//   - A river block may be walked in three passes (the opponent's reach top-down, the terminals a group of lanes at a
//     time, values bottom-up): every node gets the same inputs and does the same arithmetic, only the order of the
//     nodes changes (walkBlock).
//   - Showdown strengths are kept per runout in strength order, so a sweep reads them in sequence.
//
// A part is what one thread solves: the upper part (the first street's block, whose deal exits are external: the
// shards evaluate what lies below them, kernel-split.js sums it), or a shard (entries: one child block of an exit for
// one card each). Storage is either pages (Float32Array pairs, one per part root) or shared: the arrays of another
// solver's decision nodes, by kernel ordinal (kernel-tree.js bindStorage), written in place.
import { scoreCards } from '../../shared/poker-eval.js';
import { BOARD_CARDS } from './tree.js';

export const NODE = Object.freeze({ DECISION: 0, FOLD: 1, SHOWDOWN: 2, EXIT: 3 });
const { DECISION, FOLD, SHOWDOWN, EXIT } = NODE;

const ALPHA = 1.5;
const GAMMA = 2;
const NEGATIVE_DISCOUNT = 0.5;
// Terminal batching: a block's showdowns are swept LANES at a time when it has at least this many of them (fewer leave
// lanes empty, and an empty lane costs as much as a full one); its folds only when lanes are forced.
// Measured (Node 26, shared lock, a new process per configuration, median of 3 interleaved rounds, ms per iteration):
//   - Batched folds never paid: flop light 40BB with folds only 8,264 against 7,866 unbatched; turn standard late
//     iterations 188.0 with folds from 8 against 183.2 without. A fold sweep is one pass already.
//   - Batched showdowns from 5 paid everywhere they were chosen: flop light 40BB 6,890 against 7,866, 100BB 8,559
//     against 9,937, turn standard 184 against 227. From 3 they lost on flop minimal 100BB (1,922 against 1,711),
//     whose river blocks have 3 or 4 showdowns; from 5 that spot batches none.
export const LANES = 8;
export const LANE_THRESHOLDS = Object.freeze({ showdown: 5 });
// Bytes of one runout's strength table per hand: the order (Int32), the strengths in that order (Int32) and the two
// cards in that order (Uint8 each).
export const TABLE_BYTES_PER_HAND = 10;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// ------------------------------------------------------------ thrown values
// Anything can be thrown, and converting it to text can throw as well (a symbol, an object without toString, a
// proxy): only a string is ever put into a message, so describing a failure never replaces it.
export const SOLVER_CODE = /^SOLVER_[A-Z_]+$/;

/** Text of a thrown value: a string as it is, an object's string message, otherwise a fixed text. Never throws. */
export function textOf(thrown) {
  try {
    if (typeof thrown === 'string') return thrown;
    const message = thrown?.message;
    if (typeof message === 'string') return message;
  } catch { /* a getter or a proxy trap that throws */ }
  return '(no message)';
}

/**
 * `thrown` as a new error with a SOLVER_ code and a string message: the code of an Error that has one, otherwise
 * SOLVER_TOO_LARGE for a RangeError (an allocation that failed) and SOLVER_INTERNAL for the rest. Always a new one:
 * what was thrown may be a proxy that looks like an error of ours and throws when it is read later.
 */
export function asCoded(thrown) {
  let code = 'SOLVER_INTERNAL';
  try {
    if (thrown instanceof RangeError) code = 'SOLVER_TOO_LARGE';
    // Its own data property: an accessor is not run, and what only converts to a code is none.
    const own = thrown instanceof Error ? Object.getOwnPropertyDescriptor(thrown, 'code')?.value : null;
    if (typeof own === 'string' && SOLVER_CODE.test(own)) code = own;
  } catch { /* a proxy whose traps throw */ }
  return coded(code, textOf(thrown));
}

// ------------------------------------------------------------ typed arrays
// Read through the intrinsic accessors: an object can take a typed array's prototype or own a `length` or `buffer`
// of its own, and a SharedArrayBuffer can be given ArrayBuffer's prototype; the internal slots cannot be changed.
const TYPED = Object.getPrototypeOf(Float32Array.prototype);
const TYPES = { Uint8Array, Float32Array, Float64Array };
// The public members of a typed array (accessors, methods, the iterator): an own property of one of these names
// would answer in its place to whoever reads the array through its interface (cfr.js reads `length`).
const MEMBERS = [...new Set([...Reflect.ownKeys(TYPED), ...Reflect.ownKeys(Float32Array.prototype), ...Reflect.ownKeys(Float64Array.prototype)])];
const accessor = (object, key) => Object.getOwnPropertyDescriptor(object, key)?.get ?? null;
const typedName = accessor(TYPED, Symbol.toStringTag);
const typedLength = accessor(TYPED, 'length');
const typedBuffer = accessor(TYPED, 'buffer');
const plainByteLength = accessor(ArrayBuffer.prototype, 'byteLength');
const plainResizable = accessor(ArrayBuffer.prototype, 'resizable');

/**
 * `x` if it is a typed array of type `name` (one of TYPES) on an ordinary ArrayBuffer of fixed
 * length, with the type's own prototype and no property in place of a member: { length, buffer } from its internal
 * slots, which is then also what its interface says. Otherwise null: a SharedArrayBuffer can share its bytes with
 * another buffer object (a structured clone of it), which no identity check sees, and a resizable one can change the
 * array's length after it was checked. An array whose buffer was transferred elsewhere has no cells to hold.
 */
export function plainTyped(x, name) {
  if (typedName.call(x) !== name) return null;
  if (Object.getPrototypeOf(x) !== TYPES[name].prototype) return null;
  for (const member of MEMBERS) if (Object.hasOwn(x, member)) return null;
  const buffer = typedBuffer.call(x);
  try { plainByteLength.call(buffer); } catch { return null; } // shared
  if (plainResizable.call(buffer)) return null;
  try { new Uint8Array(buffer, 0, 0); } catch { return null; } // detached (Node 20 has no accessor for it)
  return { length: typedLength.call(x), buffer };
}

/** Whether `x` is an object. A function that carries the right fields is none. */
export const isObject = (x) => typeof x === 'object' && x !== null;

/**
 * The first `length` entries of `list`, each read once (by index: a list with a hole keeps its length). A list is read
 * whole before any entry is checked: an accessor runs code, which could change an entry that was already checked.
 */
export const entriesOf = (list, length) => Array.from({ length }, (_, k) => list[k]);

// ------------------------------------------------------------ the spot
/**
 * The spot a solve computes on: what was dealt and what is at stake, each read once from `given` into arrays of its own
 * and checked there, so what was checked is what is solved, whatever is done to `given` later. SOLVER_SPEC_INVALID
 * unless
 *   - pot and stack are numbers a street can be built for;
 *   - the board and the deck are the 52 cards, each once;
 *   - each player has as many hands as the storage is laid out for, every one two different cards off the board, lower
 *     card first, listed once, with a weight in (0, 1] (SOLVER_RANGE_EMPTY for none).
 * The templates and their layout, the kernel's own product, are not copied. A spot it made is taken like any other: it
 * has been in its caller's hands, so each part of a solve makes its own.
 */
export function ownSpot(given) {
  const bad = (what) => coded('SOLVER_SPEC_INVALID', what);
  if (!isObject(given)) throw bad('a spot');
  const { pot, stack, board: cards, hands: ranges, templateSet, layout } = given;
  if (typeof pot !== 'number' || typeof stack !== 'number' || !(pot > 0 && pot < Infinity && stack >= 0 && stack < Infinity)) throw bad('pot/stack');
  const deck = plainTyped(templateSet?.deck, 'Uint8Array');
  if (!deck || !Array.isArray(layout?.counts) || !Array.isArray(cards) || !Array.isArray(ranges) || ranges.length !== 2) throw bad('a spot');
  const board = entriesOf(cards, cards.length);
  const dealt = new Set([...board, ...templateSet.deck]);
  for (let card = 0; card < 52; card += 1) if (!dealt.has(card)) throw bad('the board and the deck are not the 52 cards');
  if (board.length + deck.length !== 52) throw bad('the board and the deck are not the 52 cards');
  const copyOf = (array, name) => (plainTyped(array, name) ? new TYPES[name](array) : null);
  const hands = entriesOf(ranges, 2).map((range) => (isObject(range)
    ? { c1: copyOf(range.c1, 'Uint8Array'), c2: copyOf(range.c2, 'Uint8Array'), weight: copyOf(range.weight, 'Float64Array') } : {}));
  hands.forEach(({ c1, c2, weight }, p) => {
    const count = layout.counts[p];
    if (!c1 || !c2 || !weight) throw bad('a range is malformed');
    if (c1.length === 0) throw coded('SOLVER_RANGE_EMPTY', 'a range has no hand left');
    if (c1.length !== count || c2.length !== count || weight.length !== count) throw bad('a range of another size than the storage is laid out for');
    const seen = new Set();
    for (let i = 0; i < count; i += 1) {
      const a = c1[i];
      const b = c2[i];
      if (!(a < b) || b > 51 || board.includes(a) || board.includes(b) || seen.has(a * 64 + b)
        || !(weight[i] > 0) || !(weight[i] <= 1)) throw bad('a range holds a malformed hand');
      seen.add(a * 64 + b);
    }
  });
  return { pot, stack, board, hands, templateSet, layout };
}

/** Whether two spots ownSpot made are one: the same stakes, board and hands in the same order, on the same templates and layout. */
function sameSpot(a, b) {
  const same = (x, y) => x.length === y.length && x.every((value, i) => value === y[i]);
  return a.pot === b.pot && a.stack === b.stack && a.templateSet === b.templateSet && a.layout === b.layout && same(a.board, b.board)
    && a.hands.every((range, p) => ['c1', 'c2', 'weight'].every((key) => same(range[key], b.hands[p][key])));
}

/** Cells of each decision instance (actions x the acting player's hands), by kernel ordinal. */
export function decisionCells(spot) {
  const { templateSet: set, layout } = spot;
  const out = new Int32Array(layout.decisionInstances);
  (function walk(t, ord) {
    const T = set.templates[t];
    const L = layout.templates[t];
    for (let node = 0; node < T.size; node += 1) {
      if (T.kind[node] === DECISION) out[ord + T.decisionIndex[node]] = T.childCount[node] * layout.counts[T.player[node]];
    }
    for (let e = 0; e < T.exits; e += 1) {
      const child = T.exitTemplate[e];
      for (let k = 0; k < L.cardCount; k += 1) walk(child, ord + L.exitDBase[e] + k * layout.templates[child].dsize);
    }
  })(set.root, 0);
  return out;
}

// ------------------------------------------------------------ shared storage
// Every binding sealBinding made, with its own copy of the spot it was made for (ownSpot) and each array's cells:
// createPart takes no other binding, and no other spot for it.
const SEALED = new WeakMap();

/**
 * Shared storage over `nodes` (the decision nodes of another solver's tree by kernel ordinal: kernel-tree.js
 * bindTree pairs them with the spot), for createPart. Each node's `regret` and `sum` are read once, all of them before
 * any is checked (an accessor runs code, and nothing may run between a check and what it protects). Every one must
 * be a Float32Array of exactly the node's cells on an ordinary ArrayBuffer of its own (plainTyped), since two
 * decisions on one buffer would pass every length check and still write into each other. SOLVER_INTERNAL otherwise,
 * before anything is written.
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
  if (!Array.isArray(nodes) || nodes.length !== cells.length) throw bad();
  const held = new Array(cells.length);
  const regret = new Array(cells.length);
  const sum = new Array(cells.length);
  for (let k = 0; k < cells.length; k += 1) {
    const node = nodes[k];
    if (!isObject(node)) throw bad();
    held[k] = node;
    regret[k] = node.regret;
    sum[k] = node.sum;
  }
  const buffers = new Set();
  for (const arrays of [regret, sum]) {
    for (let k = 0; k < cells.length; k += 1) {
      const typed = plainTyped(arrays[k], 'Float32Array');
      if (!typed || typed.length !== cells[k] || buffers.has(typed.buffer)) throw bad();
      buffers.add(typed.buffer);
    }
  }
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
  SEALED.set(binding, { spot, cells });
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
      if (typedLength.call(arrays[k]) !== sealed.cells[k]) throw coded('SOLVER_INTERNAL', 'shared storage whose memory was taken away');
    }
  }
}

/** The discounts of the iteration after `previous` iterations, as cfr.js computes them. */
export function discountsAfter(previous) {
  const power = previous ** ALPHA;
  return { positive: power / (power + 1), sum: (previous / (previous + 1)) ** GAMMA };
}

/** Key of the runout `dealt` (the cards dealt below the root, as a set: a turn and river in either order are one). */
export function runoutKey(dealt) {
  if (dealt.length === 0) return 0;
  if (dealt.length === 1) return 1 + dealt[0];
  const a = dealt[0];
  const b = dealt[1];
  return 53 + (a < b ? a * 52 + b : b * 52 + a);
}
const RUNOUT_KEYS = 53 + 52 * 52;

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

/**
 * One part of a solve. Arguments:
 *   spot     a kernel spot (kernel-tree.js prepareKernelSpot), taken as ownSpot takes it
 *   utility  the internal utility (kernel-utility.js): { general, bound, tables }
 *   lanes    0, LANES or null (see laneChoice)
 *   role     'upper' (the root block; its exits are external) or 'shard'
 *   entries  a shard's roots: [{ slot, card, ord }] (the child block of root exit `slot` for `card`; its first
 *            decision's kernel ordinal)
 *   binding  shared storage: what sealBinding (kernel-tree.js bindStorage) made for this spot, or null for pages
 */
export function createPart({ spot: given, utility, lanes = null, role, entries = [], binding = null }) {
  const spot = ownSpot(given);
  if (binding !== null) {
    const sealed = SEALED.get(binding);
    if (!sealed || !sameSpot(sealed.spot, spot)) throw coded('SOLVER_INTERNAL', 'shared storage that was not bound to this spot');
  }
  const { hands, board } = spot;
  const { templates, deck: deckBytes, root: rootTemplate } = spot.templateSet;
  const deck = Array.from(deckBytes);
  const Ls = spot.layout.templates;
  const U = utility.tables;
  const size = [hands[0].c1.length, hands[1].c1.length];
  if (role !== 'upper' && role !== 'shard') throw coded('SOLVER_INTERNAL', 'part role');
  if (U.length !== templates.length) throw coded('SOLVER_INTERNAL', 'the utility does not fit the templates');
  const boardSize = board.length;
  const maxN = Math.max(size[0], size[1]);
  const external = role === 'upper';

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
  const regretPages = binding ? null : pageCells.map((cells) => new Float32Array(cells));
  const sumPages = binding ? null : pageCells.map((cells) => new Float32Array(cells));
  const bindRegret = binding ? binding.regret : null;
  const bindSum = binding ? binding.sum : null;
  const storageBytes = binding ? 0 : pageCells.reduce((total, cells) => total + cells * 8, 0);

  // ------------------------------------------------------------ strength tables, built when a runout is first reached
  const tables = new Array(RUNOUT_KEYS).fill(null);
  let tableBytes = 0;
  const seven = new Array(7);
  function tableFor(dealt) {
    // Before the lookup: a key names two cards at most, so a longer runout would find the table of its first two. Also
    // what ends a walk over templates that lead back to their own street.
    if (boardSize + dealt.length !== BOARD_CARDS.river) throw coded('SOLVER_INTERNAL', 'a showdown without five board cards');
    const key = runoutKey(dealt);
    const have = tables[key];
    if (have) return have;
    const full = [...board, ...dealt];
    for (let k = 0; k < 5; k += 1) seven[k + 2] = full[k];
    const n0 = size[0];
    const n1 = size[1];
    const buffer = new ArrayBuffer((n0 + n1) * TABLE_BYTES_PER_HAND);
    const words = n0 + n1;
    const table = {
      order: [new Int32Array(buffer, 0, n0), new Int32Array(buffer, 4 * n0, n1)],
      strength: [new Int32Array(buffer, 4 * words, n0), new Int32Array(buffer, 4 * words + 4 * n0, n1)],
      c1: [new Uint8Array(buffer, 8 * words, n0), new Uint8Array(buffer, 8 * words + n0, n1)],
      c2: [new Uint8Array(buffer, 9 * words, n0), new Uint8Array(buffer, 9 * words + n0, n1)],
    };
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
        table.strength[p][k] = strength[i];
        table.c1[p][k] = hands[p].c1[i];
        table.c2[p][k] = hands[p].c2[i];
      }
    }
    tables[key] = table;
    tableBytes += buffer.byteLength;
    return table;
  }

  // ------------------------------------------------------------ scratch
  const pool = [];
  function scratch(depth, slot) {
    const level = pool[depth] ?? (pool[depth] = []);
    return level[slot] ?? (level[slot] = new Float64Array(maxN));
  }
  const sigmaPool = [];
  const valuesPool = [];
  function sized(store, depth, length) {
    const have = store[depth];
    if (have && have.length >= length) return have;
    return (store[depth] = new Float64Array(length));
  }
  const cardSum = new Float64Array(52);
  const sweepW = new Float64Array(maxN);
  const sweepL = new Float64Array(maxN);
  const sweepC = new Float64Array(maxN);
  const dealt = [];

  let positiveDiscount = 0;
  let sumDiscount = 0;

  // ------------------------------------------------------------ the arithmetic of cfr.js
  // out[i] = sum of the opponent's reach over hands that share no card with i.
  function compatible(pl, opp, out) {
    const other = hands[1 - pl];
    const n = size[1 - pl];
    cardSum.fill(0);
    let total = 0;
    for (let j = 0; j < n; j += 1) {
      const reach = opp[j];
      if (reach === 0) continue;
      total += reach;
      cardSum[other.c1[j]] += reach;
      cardSum[other.c2[j]] += reach;
    }
    const mine = hands[pl];
    const twin = same[pl];
    for (let i = 0; i < size[pl]; i += 1) {
      const t = twin[i];
      out[i] = total - cardSum[mine.c1[i]] - cardSum[mine.c2[i]] + (t >= 0 ? opp[t] : 0);
    }
  }

  function foldValue(t, node, pl, opp, out) {
    compatible(pl, opp, out);
    const amount = U[t][6 * node + 3 * pl];
    for (let i = 0; i < size[pl]; i += 1) out[i] *= amount;
  }

  // Two merge sweeps in strength order: the reach of the hands each hand beats, then of those it loses to. With chip
  // EV `lose` is -`win` and x + (-a)y is x - ay to the bit, as cfr.js writes it; a tie adds its own term (a general
  // utility only: chip EV ties are worth 0 and add nothing).
  function showdownValue(t, node, pl, opp, out, table) {
    const n = size[pl];
    const m = size[1 - pl];
    const oM = table.order[pl];
    const sM = table.strength[pl];
    const c1M = table.c1[pl];
    const c2M = table.c2[pl];
    const oO = table.order[1 - pl];
    const sO = table.strength[1 - pl];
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
    let j = 0;
    for (let k = 0; k < n; k += 1) {
      const s = sM[k];
      while (j < m && sO[j] < s) {
        const reach = opp[oO[j]];
        if (reach !== 0) { sum += reach; cardSum[c1O[j]] += reach; cardSum[c2O[j]] += reach; }
        j += 1;
      }
      const beaten = sum - cardSum[c1M[k]] - cardSum[c2M[k]];
      W[oM[k]] = tie === 0 ? win * beaten : beaten;
    }
    cardSum.fill(0);
    sum = 0;
    j = m - 1;
    for (let k = n - 1; k >= 0; k -= 1) {
      const s = sM[k];
      while (j >= 0 && sO[j] > s) {
        const reach = opp[oO[j]];
        if (reach !== 0) { sum += reach; cardSum[c1O[j]] += reach; cardSum[c2O[j]] += reach; }
        j -= 1;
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

  // ------------------------------------------------------------ blocks (three passes)
  const choice = laneChoice(templates, lanes, utility.general);
  let largest = 0;
  const blocks = templates.map((T, t) => {
    if (!choice[t]) return null;
    // Slot of each node in the arenas: the root 0, the children of a decision consecutive.
    const slot = new Int32Array(T.size);
    let next = 1;
    const folds = [];
    const shows = [];
    for (let node = 0; node < T.size; node += 1) {
      if (T.kind[node] === DECISION) {
        for (let a = 0; a < T.childCount[node]; a += 1) { slot[T.kids[T.childStart[node] + a]] = next; next += 1; }
      } else if (T.kind[node] === FOLD) folds.push(node);
      else shows.push(node);
    }
    if (T.size > largest) largest = T.size;
    return { slot, folds: Int32Array.from(folds), shows: Int32Array.from(shows), fold: choice[t].fold, showdown: choice[t].showdown };
  });
  // Arenas with stride maxN: slot `largest` of reach is all zeros (spare lanes), of values a sink.
  const blockOn = largest > 0;
  const reachArena = new Float64Array(blockOn ? (largest + 1) * maxN : 0);
  const valArena = new Float64Array(blockOn ? (largest + 1) * maxN : 0);
  const reachViews = [];
  const valViews = [];
  for (let s = 0; blockOn && s <= largest; s += 1) {
    reachViews.push(reachArena.subarray(s * maxN, (s + 1) * maxN));
    valViews.push(valArena.subarray(s * maxN, (s + 1) * maxN));
  }
  const rp = new Int32Array(largest); // where each node's opponent reach is: the root's stays at 0
  let maxActions = 1;
  for (const T of templates) for (let node = 0; node < T.size; node += 1) if (T.childCount[node] > maxActions) maxActions = T.childCount[node];
  const blockSigma = new Float64Array(blockOn ? maxActions * maxN : 0);
  const laneR = new Float64Array(blockOn ? LANES * maxN : 0);
  const laneF = new Float64Array(blockOn ? LANES * maxN : 0);
  const laneCs = new Float64Array(blockOn ? LANES * 52 : 0);
  const laneReach = new Int32Array(LANES);
  const laneOut = new Int32Array(LANES);
  const laneAmount = new Float64Array(LANES);
  const scratchBytes = 8 * (reachArena.length + valArena.length + blockSigma.length + laneR.length + laneF.length + laneCs.length);

  // ------------------------------------------------------------ lane kernels (8 lanes, unrolled by hand)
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
    const r4 = laneReach[4];
    const r5 = laneReach[5];
    const r6 = laneReach[6];
    const r7 = laneReach[7];
    for (let j = 0, b = 0; j < m; j += 1, b += 8) {
      laneR[b] = reachArena[r0 + j];
      laneR[b + 1] = reachArena[r1 + j];
      laneR[b + 2] = reachArena[r2 + j];
      laneR[b + 3] = reachArena[r3 + j];
      laneR[b + 4] = reachArena[r4 + j];
      laneR[b + 5] = reachArena[r5 + j];
      laneR[b + 6] = reachArena[r6 + j];
      laneR[b + 7] = reachArena[r7 + j];
    }
    laneCs.fill(0);
    let t0 = 0;
    let t1 = 0;
    let t2 = 0;
    let t3 = 0;
    let t4 = 0;
    let t5 = 0;
    let t6 = 0;
    let t7 = 0;
    for (let j = 0, q = 0; j < m; j += 1, q += 8) {
      const a = oc1[j] * 8;
      const b = oc2[j] * 8;
      let x;
      x = laneR[q]; t0 += x; laneCs[a] += x; laneCs[b] += x;
      x = laneR[q + 1]; t1 += x; laneCs[a + 1] += x; laneCs[b + 1] += x;
      x = laneR[q + 2]; t2 += x; laneCs[a + 2] += x; laneCs[b + 2] += x;
      x = laneR[q + 3]; t3 += x; laneCs[a + 3] += x; laneCs[b + 3] += x;
      x = laneR[q + 4]; t4 += x; laneCs[a + 4] += x; laneCs[b + 4] += x;
      x = laneR[q + 5]; t5 += x; laneCs[a + 5] += x; laneCs[b + 5] += x;
      x = laneR[q + 6]; t6 += x; laneCs[a + 6] += x; laneCs[b + 6] += x;
      x = laneR[q + 7]; t7 += x; laneCs[a + 7] += x; laneCs[b + 7] += x;
    }
    const A0 = laneAmount[0];
    const A1 = laneAmount[1];
    const A2 = laneAmount[2];
    const A3 = laneAmount[3];
    const A4 = laneAmount[4];
    const A5 = laneAmount[5];
    const A6 = laneAmount[6];
    const A7 = laneAmount[7];
    const o0 = laneOut[0];
    const o1 = laneOut[1];
    const o2 = laneOut[2];
    const o3 = laneOut[3];
    const o4 = laneOut[4];
    const o5 = laneOut[5];
    const o6 = laneOut[6];
    const o7 = laneOut[7];
    for (let i = 0; i < n; i += 1) {
      const a = mc1[i] * 8;
      const b = mc2[i] * 8;
      const t = twin[i];
      const w = t * 8;
      valArena[o0 + i] = (t0 - laneCs[a] - laneCs[b] + (t >= 0 ? laneR[w] : 0)) * A0;
      valArena[o1 + i] = (t1 - laneCs[a + 1] - laneCs[b + 1] + (t >= 0 ? laneR[w + 1] : 0)) * A1;
      valArena[o2 + i] = (t2 - laneCs[a + 2] - laneCs[b + 2] + (t >= 0 ? laneR[w + 2] : 0)) * A2;
      valArena[o3 + i] = (t3 - laneCs[a + 3] - laneCs[b + 3] + (t >= 0 ? laneR[w + 3] : 0)) * A3;
      valArena[o4 + i] = (t4 - laneCs[a + 4] - laneCs[b + 4] + (t >= 0 ? laneR[w + 4] : 0)) * A4;
      valArena[o5 + i] = (t5 - laneCs[a + 5] - laneCs[b + 5] + (t >= 0 ? laneR[w + 5] : 0)) * A5;
      valArena[o6 + i] = (t6 - laneCs[a + 6] - laneCs[b + 6] + (t >= 0 ? laneR[w + 6] : 0)) * A6;
      valArena[o7 + i] = (t7 - laneCs[a + 7] - laneCs[b + 7] + (t >= 0 ? laneR[w + 7] : 0)) * A7;
    }
  }

  // The opponent's reach is interleaved in strength order, so both sweeps read it in sequence.
  function laneShowdown(pl, table) {
    const n = size[pl];
    const m = size[1 - pl];
    const oM = table.order[pl];
    const sM = table.strength[pl];
    const c1M = table.c1[pl];
    const c2M = table.c2[pl];
    const oO = table.order[1 - pl];
    const sO = table.strength[1 - pl];
    const c1O = table.c1[1 - pl];
    const c2O = table.c2[1 - pl];
    const r0 = laneReach[0];
    const r1 = laneReach[1];
    const r2 = laneReach[2];
    const r3 = laneReach[3];
    const r4 = laneReach[4];
    const r5 = laneReach[5];
    const r6 = laneReach[6];
    const r7 = laneReach[7];
    for (let j = 0, b = 0; j < m; j += 1, b += 8) {
      const o = oO[j];
      laneR[b] = reachArena[r0 + o];
      laneR[b + 1] = reachArena[r1 + o];
      laneR[b + 2] = reachArena[r2 + o];
      laneR[b + 3] = reachArena[r3 + o];
      laneR[b + 4] = reachArena[r4 + o];
      laneR[b + 5] = reachArena[r5 + o];
      laneR[b + 6] = reachArena[r6 + o];
      laneR[b + 7] = reachArena[r7 + o];
    }
    const A0 = laneAmount[0];
    const A1 = laneAmount[1];
    const A2 = laneAmount[2];
    const A3 = laneAmount[3];
    const A4 = laneAmount[4];
    const A5 = laneAmount[5];
    const A6 = laneAmount[6];
    const A7 = laneAmount[7];
    const o0 = laneOut[0];
    const o1 = laneOut[1];
    const o2 = laneOut[2];
    const o3 = laneOut[3];
    const o4 = laneOut[4];
    const o5 = laneOut[5];
    const o6 = laneOut[6];
    const o7 = laneOut[7];
    laneCs.fill(0);
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    let s4 = 0;
    let s5 = 0;
    let s6 = 0;
    let s7 = 0;
    let j = 0;
    for (let k = 0; k < n; k += 1) {
      const s = sM[k];
      while (j < m && sO[j] < s) {
        const q = j * 8;
        const a = c1O[j] * 8;
        const b = c2O[j] * 8;
        let x;
        x = laneR[q]; s0 += x; laneCs[a] += x; laneCs[b] += x;
        x = laneR[q + 1]; s1 += x; laneCs[a + 1] += x; laneCs[b + 1] += x;
        x = laneR[q + 2]; s2 += x; laneCs[a + 2] += x; laneCs[b + 2] += x;
        x = laneR[q + 3]; s3 += x; laneCs[a + 3] += x; laneCs[b + 3] += x;
        x = laneR[q + 4]; s4 += x; laneCs[a + 4] += x; laneCs[b + 4] += x;
        x = laneR[q + 5]; s5 += x; laneCs[a + 5] += x; laneCs[b + 5] += x;
        x = laneR[q + 6]; s6 += x; laneCs[a + 6] += x; laneCs[b + 6] += x;
        x = laneR[q + 7]; s7 += x; laneCs[a + 7] += x; laneCs[b + 7] += x;
        j += 1;
      }
      const a = c1M[k] * 8;
      const b = c2M[k] * 8;
      const f = k * 8;
      laneF[f] = A0 * (s0 - laneCs[a] - laneCs[b]);
      laneF[f + 1] = A1 * (s1 - laneCs[a + 1] - laneCs[b + 1]);
      laneF[f + 2] = A2 * (s2 - laneCs[a + 2] - laneCs[b + 2]);
      laneF[f + 3] = A3 * (s3 - laneCs[a + 3] - laneCs[b + 3]);
      laneF[f + 4] = A4 * (s4 - laneCs[a + 4] - laneCs[b + 4]);
      laneF[f + 5] = A5 * (s5 - laneCs[a + 5] - laneCs[b + 5]);
      laneF[f + 6] = A6 * (s6 - laneCs[a + 6] - laneCs[b + 6]);
      laneF[f + 7] = A7 * (s7 - laneCs[a + 7] - laneCs[b + 7]);
    }
    laneCs.fill(0);
    s0 = 0;
    s1 = 0;
    s2 = 0;
    s3 = 0;
    s4 = 0;
    s5 = 0;
    s6 = 0;
    s7 = 0;
    j = m - 1;
    for (let k = n - 1; k >= 0; k -= 1) {
      const s = sM[k];
      while (j >= 0 && sO[j] > s) {
        const q = j * 8;
        const a = c1O[j] * 8;
        const b = c2O[j] * 8;
        let x;
        x = laneR[q]; s0 += x; laneCs[a] += x; laneCs[b] += x;
        x = laneR[q + 1]; s1 += x; laneCs[a + 1] += x; laneCs[b + 1] += x;
        x = laneR[q + 2]; s2 += x; laneCs[a + 2] += x; laneCs[b + 2] += x;
        x = laneR[q + 3]; s3 += x; laneCs[a + 3] += x; laneCs[b + 3] += x;
        x = laneR[q + 4]; s4 += x; laneCs[a + 4] += x; laneCs[b + 4] += x;
        x = laneR[q + 5]; s5 += x; laneCs[a + 5] += x; laneCs[b + 5] += x;
        x = laneR[q + 6]; s6 += x; laneCs[a + 6] += x; laneCs[b + 6] += x;
        x = laneR[q + 7]; s7 += x; laneCs[a + 7] += x; laneCs[b + 7] += x;
        j -= 1;
      }
      const i = oM[k];
      const a = c1M[k] * 8;
      const b = c2M[k] * 8;
      const f = k * 8;
      valArena[o0 + i] = laneF[f] - A0 * (s0 - laneCs[a] - laneCs[b]);
      valArena[o1 + i] = laneF[f + 1] - A1 * (s1 - laneCs[a + 1] - laneCs[b + 1]);
      valArena[o2 + i] = laneF[f + 2] - A2 * (s2 - laneCs[a + 2] - laneCs[b + 2]);
      valArena[o3 + i] = laneF[f + 3] - A3 * (s3 - laneCs[a + 3] - laneCs[b + 3]);
      valArena[o4 + i] = laneF[f + 4] - A4 * (s4 - laneCs[a + 4] - laneCs[b + 4]);
      valArena[o5 + i] = laneF[f + 5] - A5 * (s5 - laneCs[a + 5] - laneCs[b + 5]);
      valArena[o6 + i] = laneF[f + 6] - A6 * (s6 - laneCs[a + 6] - laneCs[b + 6]);
      valArena[o7 + i] = laneF[f + 7] - A7 * (s7 - laneCs[a + 7] - laneCs[b + 7]);
    }
  }
  // The terminals of one kind of a block, a group of lanes at a time; folds that are not batched are swept node by node
  // into the same slots.
  function terminals(t, block, pl, list, isFold, table) {
    const zero = largest * maxN;
    const u = U[t];
    if (isFold && !block.fold) {
      for (let x = 0; x < list.length; x += 1) foldValue(t, list[x], pl, reachViews[rp[list[x]] / maxN], valViews[block.slot[list[x]]]);
      return;
    }
    for (let start = 0; start < list.length; start += LANES) {
      for (let k = 0; k < LANES; k += 1) {
        const at = start + k;
        if (at < list.length) {
          const node = list[at];
          laneReach[k] = rp[node];
          laneOut[k] = block.slot[node] * maxN;
          laneAmount[k] = u[6 * node + 3 * pl];
        } else { laneReach[k] = zero; laneOut[k] = zero; laneAmount[k] = 0; }
      }
      if (isFold) laneFold(pl); else laneShowdown(pl, table);
    }
  }

  function walkBlock(t, R, S, off, ord, pl, opp, out, mode) {
    const T = templates[t];
    const L = Ls[t];
    const block = blocks[t];
    const { slot } = block;
    const kids = T.kids;
    const n = size[pl];
    const m = size[1 - pl];
    const count = T.size;
    for (let j = 0; j < m; j += 1) reachArena[j] = opp[j];
    const sigma = blockSigma;
    for (let li = 0; li < count; li += 1) {
      if (T.kind[li] !== DECISION) continue;
      const first = T.childStart[li];
      const actions = T.childCount[li];
      const here = rp[li];
      if (T.player[li] === pl) { for (let a = 0; a < actions; a += 1) rp[kids[first + a]] = here; continue; }
      let regret = R;
      let sum = S;
      let base = off + L.cellOffset[li];
      if (binding) { const k = ord + T.decisionIndex[li]; regret = bindRegret[k]; sum = bindSum[k]; base = 0; }
      if (mode === 0) matchRegrets(regret, base, actions, m, sigma); else averageStrategy(regret, sum, base, actions, m, sigma);
      for (let a = 0; a < actions; a += 1) {
        const at = slot[kids[first + a]] * maxN;
        for (let j = 0; j < m; j += 1) reachArena[at + j] = reachArena[here + j] * sigma[a * m + j];
        rp[kids[first + a]] = at;
      }
      if (mode === 0) {
        for (let a = 0; a < actions; a += 1) {
          for (let j = 0; j < m; j += 1) {
            const at = a * m + j;
            sum[base + at] = sum[base + at] * sumDiscount + reachArena[here + j] * sigma[at];
          }
        }
      }
    }
    terminals(t, block, pl, block.folds, true, null);
    terminals(t, block, pl, block.shows, false, tableFor(dealt));
    for (let li = count - 1; li >= 0; li -= 1) {
      if (T.kind[li] !== DECISION) continue;
      const first = T.childStart[li];
      const actions = T.childCount[li];
      const dst = li === 0 ? out : valArena;
      const o = slot[li] * maxN; // 0 for the root
      const v0 = slot[kids[first]] * maxN;
      if (T.player[li] !== pl) {
        for (let i = 0; i < n; i += 1) {
          let x = 0;
          for (let a = 0; a < actions; a += 1) x += valArena[v0 + a * maxN + i];
          dst[o + i] = x;
        }
        continue;
      }
      if (mode === 1) {
        for (let i = 0; i < n; i += 1) {
          let best = -Infinity;
          for (let a = 0; a < actions; a += 1) { const v = valArena[v0 + a * maxN + i]; if (v > best) best = v; }
          dst[o + i] = best;
        }
        continue;
      }
      let regret = R;
      let sum = S;
      let base = off + L.cellOffset[li];
      if (binding) { const k = ord + T.decisionIndex[li]; regret = bindRegret[k]; sum = bindSum[k]; base = 0; }
      if (mode === 0) matchRegrets(regret, base, actions, n, sigma); else averageStrategy(regret, sum, base, actions, n, sigma);
      for (let i = 0; i < n; i += 1) {
        let value = 0;
        for (let a = 0; a < actions; a += 1) value += sigma[a * n + i] * valArena[v0 + a * maxN + i];
        dst[o + i] = value;
      }
      if (mode === 0) {
        for (let a = 0; a < actions; a += 1) {
          for (let i = 0; i < n; i += 1) {
            const at = a * n + i;
            const before = regret[base + at];
            regret[base + at] = before * (before > 0 ? positiveDiscount : NEGATIVE_DISCOUNT) + valArena[v0 + a * maxN + i] - dst[o + i];
          }
        }
      }
    }
  }

  // ------------------------------------------------------------ the recursive walk (cfr.js walk)
  // mode: 0 = DCFR update, 1 = best response of `pl` to the average strategy, 2 = both players on their average
  // strategy (values only). (R, S, off) is the page and offset of the instance, `ord` its first decision's ordinal.
  let slotSums = null;
  function walk(t, node, R, S, off, ord, pl, opp, out, depth, mode) {
    if (blocks[t]) { walkBlock(t, R, S, off, ord, pl, opp, out, mode); return; }
    const T = templates[t];
    const kind = T.kind[node];
    if (kind === FOLD) { foldValue(t, node, pl, opp, out); return; }
    if (kind === SHOWDOWN) { showdownValue(t, node, pl, opp, out, tableFor(dealt)); return; }
    const n = size[pl];
    const m = size[1 - pl];
    if (kind === EXIT) {
      const e = T.exitIndex[node];
      // Cards left for the dealer once both players hold two.
      const scale = 1 / (52 - boardSize - dealt.length - 4);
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
    if (T.player[node] === pl) {
      const values = sized(valuesPool, depth, actions * n);
      const sigma = sized(sigmaPool, depth, actions * n);
      if (mode === 0) matchRegrets(regret, base, actions, n, sigma); else if (mode === 2) averageStrategy(regret, sum, base, actions, n, sigma);
      const child = scratch(depth, 0);
      for (let a = 0; a < actions; a += 1) {
        walk(t, T.kids[first + a], R, S, off, ord, pl, opp, child, depth + 1, mode);
        for (let i = 0; i < n; i += 1) values[a * n + i] = child[i];
      }
      if (mode === 1) {
        for (let i = 0; i < n; i += 1) {
          let best = -Infinity;
          for (let a = 0; a < actions; a += 1) { const v = values[a * n + i]; if (v > best) best = v; }
          out[i] = best;
        }
        return;
      }
      for (let i = 0; i < n; i += 1) {
        let value = 0;
        for (let a = 0; a < actions; a += 1) value += sigma[a * n + i] * values[a * n + i];
        out[i] = value;
      }
      if (mode === 0) {
        for (let a = 0; a < actions; a += 1) {
          for (let i = 0; i < n; i += 1) {
            const at = a * n + i;
            const before = regret[base + at];
            regret[base + at] = before * (before > 0 ? positiveDiscount : NEGATIVE_DISCOUNT) + values[at] - out[i];
          }
        }
      }
      return;
    }
    // The opponent acts: its strategy splits its reach between the children.
    const sigma = sized(sigmaPool, depth, actions * m);
    if (mode === 0) matchRegrets(regret, base, actions, m, sigma); else averageStrategy(regret, sum, base, actions, m, sigma);
    const reach = scratch(depth, 1);
    const child = scratch(depth, 0);
    out.fill(0, 0, n);
    for (let a = 0; a < actions; a += 1) {
      for (let j = 0; j < m; j += 1) reach[j] = opp[j] * sigma[a * m + j];
      walk(t, T.kids[first + a], R, S, off, ord, pl, reach, child, depth + 1, mode);
      for (let i = 0; i < n; i += 1) out[i] += child[i];
    }
    if (mode === 0) {
      for (let a = 0; a < actions; a += 1) {
        for (let j = 0; j < m; j += 1) {
          const at = a * m + j;
          sum[base + at] = sum[base + at] * sumDiscount + opp[j] * sigma[at];
        }
      }
    }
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
    const sigma = sized(sigmaPool, depth, actions * m);
    if (mode === 0) matchRegrets(regret, base, actions, m, sigma); else averageStrategy(regret, sum, base, actions, m, sigma);
    const reach = scratch(depth, 1);
    for (let a = 0; a < actions; a += 1) {
      for (let j = 0; j < m; j += 1) reach[j] = opp[j] * sigma[a * m + j];
      collect(T.kids[first + a], R, S, pl, reach, depth + 1, mode);
    }
  }

  const rootReach = [Float64Array.from(hands[0].weight), Float64Array.from(hands[1].weight)];
  const rootOut = [new Float64Array(size[0]), new Float64Array(size[1])];
  const upperR = external ? (binding ? null : regretPages[0]) : null;
  const upperS = external ? (binding ? null : sumPages[0]) : null;
  const checkMode = (mode) => { if (mode !== 0 && mode !== 1 && mode !== 2) throw coded('SOLVER_INTERNAL', 'traversal mode'); };

  return {
    size,
    get storageBytes() { return storageBytes; },
    get tableBytes() { return tableBytes; },
    scratchBytes,
    lanes: { forced: lanes, blocks: blocks.filter(Boolean).length, fold: blocks.filter((b) => b?.fold).length,
      showdown: blocks.filter((b) => b?.showdown).length },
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
    evaluate(pl, mode, reach, outs) {
      if (external) throw coded('SOLVER_INTERNAL', 'evaluate on the upper part');
      checkMode(mode);
      const n = size[pl];
      const m = size[1 - pl];
      const opp = scratch(0, 1);
      const child = scratch(0, 0);
      const exits = templates[rootTemplate].exitTemplate;
      for (let e = 0; e < entries.length; e += 1) {
        const { slot, card, ord } = entries[e];
        for (let j = 0; j < m; j += 1) opp[j] = reach[slot * m + j];
        const blockedOpp = withCard[1 - pl][card];
        for (let b = 0; b < blockedOpp.length; b += 1) opp[blockedOpp[b]] = 0;
        dealt.push(card);
        try {
          walk(exits[slot], 0, binding ? null : regretPages[e], binding ? null : sumPages[e], 0, ord, pl, opp, child, 1, mode);
        } finally { dealt.pop(); }
        const blockedMine = withCard[pl][card];
        for (let b = 0; b < blockedMine.length; b += 1) child[blockedMine[b]] = 0;
        for (let i = 0; i < n; i += 1) outs[e * n + i] = child[i];
      }
    },
    /** The pages (the arrays themselves): { regrets, sums }, null with shared storage. */
    pages() { return binding ? null : { regrets: regretPages, sums: sumPages }; },
  };
}
