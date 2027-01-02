// Showdown models of the preflop solver (DESIGN §4.3). Pure: the all-in tables are read by the caller (tools/) and
// handed in; this module only turns numbers into the arrays the kernel contracts.
//
//   joint2       two seats with exact card removal: W[a][b] (the ordered card-disjoint deals, normalized to sum 1) and
//                the pair equity e[a][b] (first seat's win + half its ties), both from a pair source's outcome rows,
//                read as Float64 exactly as P2's table solver (pf-solver.js) reads them.
//   joint3       three seats: W[a][b][c] from the triple source's deal weights, and the weighted shares the kernel
//                contracts: WS0, WS1, WS2 (W times the three-way share of each seat, ties split) and WQ01, WQ02, WQ12 (W
//                times the pairwise share of the first seat of a pair against the second with the third's cards
//                removed: side pots, and two seats left after a fold at an all-in), all from the triple source's
//                outcome rows over WEAK_ORDERINGS; and the pair equity of the pair source for a flop end state after a
//                fold (the 'three-seat-flop-pair-equity' simplification).
//   independent  four to nine seats: every seat's class drawn on its own from the marginal m; two-seat equities from
//                P2's model snapshot (Float64) and, from the three-seat rows as P2's snapshot holds them (Float32
//                entries times the row's scale, exactly what pf-indep.js reads), the share S(a|b,c) of the first seat
//                of a cell and the pairwise share Q(a,b|c) of the first seat against the second. The other seats'
//                shares are the same numbers at the permuted cell (the invariants below), so only these two are kept.
//
// For an ICM spec (#498 PR-B2b, DESIGN §13.4.0; `icm: true`) a model keeps more, for the spec's outcomes: every model
// the pair win and tie rows apart (pairWin, pairTie: a two-seat all-in end has three outcomes); joint3 the twelve
// ordering tensors W x P(ordering o) in WEAK_ORDERINGS order (`orders`; the thirteenth is W less them) and the
// pair-tie tensors WT01, WT02, WT12 (W x P(the two seats tie)); independent no Q (ICM reads the orderings) and P2's
// ordering rows outside the model object (orderRowsOf), for the preparation only: a model goes to the worker threads
// as data, and the rows are let go once the decomposition is made (releaseOrderRows; giveBackOrderRows when their memory can
// be given back: ordering-rows.js). A chip model is what it was.
//
// A synthetic model is a bundle of sources of the same shape as P2's ({ players, classes, rankVectors, weight(),
// outcomes() }): a pair source, and a triple source for three seats. Its identity hashes every cell's weight and
// outcome row of every source in the bundle, so two bundles that differ only in a row have different identities.
import { WEAK_ORDERINGS } from '../pushfold/allin-format.js';
import { canonicalJson, float64LeStream, sha256Hex } from './identity.js';
import { MODEL_VERSION } from './versions.js';
import { invalid } from './errors.js';
import { OrderingRows } from './ordering-rows.js';

const PAIR_ORDERINGS = 3;
const TRIPLE_ORDERINGS = 13;
// three-way share of seat i, and pairwise share of seat i against seat j, under each weak ordering (ranks, 0 best)
function sharesOfOrdering(ranks) {
  const best = Math.min(...ranks);
  const winners = ranks.filter((r) => r === best).length;
  const three = ranks.map((r) => (r === best ? 1 / winners : 0));
  const pairShare = (i, j) => (ranks[i] < ranks[j] ? 1 : ranks[i] === ranks[j] ? 0.5 : 0);
  return { three, q01: pairShare(0, 1), q02: pairShare(0, 2), q12: pairShare(1, 2) };
}

const WEAK_SHARES = WEAK_ORDERINGS.map(sharesOfOrdering);
const SHARE_TOLERANCE = 1e-9;

function checkRow(probs, count, where) {
  if (!probs || probs.length !== count) throw invalid(`${where}: outcomes must list ${count} probabilities`);
  let mass = 0;
  for (let o = 0; o < count; o += 1) {
    const p = probs[o];
    if (typeof p !== 'number' || !(p >= 0) || !Number.isFinite(p)) throw invalid(`${where}: outcome ${o} is ${p}`);
    mass += p;
  }
  if (!(Math.abs(mass - 1) <= 1e-6)) throw invalid(`${where}: the outcomes add up to ${mass}, not 1`);
}

function checkSource(source, players) {
  if (source === null || typeof source !== 'object' || source.players !== players || typeof source.weight !== 'function' || typeof source.outcomes !== 'function') {
    throw invalid(`a ${players}-seat source with weight() and outcomes() is required`);
  }
  if (!Number.isInteger(source.classes) || source.classes < 1 || source.classes > 169) throw invalid('a source has 1 to 169 classes');
  const orderings = players === 2 ? PAIR_ORDERINGS : TRIPLE_ORDERINGS;
  if (!Array.isArray(source.rankVectors) || source.rankVectors.length !== orderings) throw invalid(`a ${players}-seat source has ${orderings} rank vectors`);
}

const near = (x, y) => Math.abs(x - y) <= SHARE_TOLERANCE;

/**
 * The share invariants of §4.3, on every cell both of whose deals have weight (`dealt(cell)`; every cell for an
 * independent model): complementary pair shares, three-way shares adding up to one, and the same values whatever the
 * order the seats are asked in. `shareAt(cell)` gives { s0, s1, s2, q01, q02, q12 } of a cell. A source that breaks
 * one is refused: the solver's values would not be zero-sum.
 */
function checkShares(C, pairE, shareAt, dealt2, dealt3) {
  for (let a = 0; a < C; a += 1) {
    for (let b = 0; b < C; b += 1) {
      const ab = a * C + b;
      const ba = b * C + a;
      if (!dealt2(ab) || !dealt2(ba)) continue;
      if (!near(pairE[ab] + pairE[ba], 1)) throw invalid(`the pair shares of classes ${a} and ${b} add up to ${pairE[ab] + pairE[ba]}`);
    }
  }
  if (shareAt === null) return;
  const at = (a, b, c) => (a * C + b) * C + c;
  for (let a = 0; a < C; a += 1) {
    for (let b = 0; b < C; b += 1) {
      for (let c = 0; c < C; c += 1) {
        const x = at(a, b, c);
        if (!dealt3(x)) continue;
        const where = `the three-way shares of classes ${a}, ${b}, ${c}`;
        const v = shareAt(x);
        if (!near(v.s0 + v.s1 + v.s2, 1)) throw invalid(`${where} add up to ${v.s0 + v.s1 + v.s2}`);
        const acb = at(a, c, b);
        const bac = at(b, a, c);
        const cab = at(c, a, b);
        if (dealt3(acb)) {
          const w = shareAt(acb);
          if (!(near(v.s0, w.s0) && near(v.q01, w.q02))) throw invalid(`${where} change when the last two seats swap`);
        }
        if (dealt3(bac)) {
          const w = shareAt(bac);
          if (!(near(v.s0, w.s1) && near(v.q01 + w.q01, 1))) throw invalid(`${where} change when the first two seats swap`);
        }
        if (dealt3(cab) && !near(v.q01, shareAt(cab).q12)) throw invalid(`${where} change when the seats rotate`);
      }
    }
  }
}

/** The six shares of one outcome row (probabilities times `scale`) over the orderings `shares`. */
function sharesOfRow(probs, offset, scale, shares) {
  let s0 = 0; let s1 = 0; let s2 = 0; let q01 = 0; let q02 = 0; let q12 = 0;
  for (let o = 0; o < TRIPLE_ORDERINGS; o += 1) {
    const p = probs[offset + o] * scale;
    if (p === 0) continue;
    const sh = shares[o];
    s0 += p * sh.three[0]; s1 += p * sh.three[1]; s2 += p * sh.three[2];
    q01 += p * sh.q01; q02 += p * sh.q02; q12 += p * sh.q12;
  }
  return {
    s0, s1, s2, q01, q02, q12,
  };
}

/**
 * The pair arrays of a pair source: W (normalized deals), e (first seat's equity) and `dealt` (1 where the source's own
 * weight is positive: a weight whose normalized share is below the smallest double is still dealt and still has its
 * equity); also the raw rows for hashing.
 */
function pairArrays(source, hashing, icm = false) {
  const C = source.classes;
  const W = new Float64Array(C * C);
  const E = new Float64Array(C * C);
  const win = icm ? new Float64Array(C * C) : null;
  const tie = icm ? new Float64Array(C * C) : null;
  const dealt = new Uint8Array(C * C);
  const raw = hashing ? new Float64Array(C * C * (1 + PAIR_ORDERINGS)) : null;
  let total = 0;
  for (let a = 0; a < C; a += 1) {
    for (let b = 0; b < C; b += 1) {
      const w = source.weight(a, b);
      if (typeof w !== 'number' || !(w >= 0) || !Number.isFinite(w)) throw invalid(`the pair weight of ${a},${b} is ${w}`);
      const cell = a * C + b;
      if (raw !== null) raw[cell * 4] = w;
      if (w === 0) continue;
      const probs = source.outcomes(a, b);
      checkRow(probs, PAIR_ORDERINGS, `pair ${a},${b}`);
      W[cell] = w;
      dealt[cell] = 1;
      E[cell] = probs[0] + 0.5 * probs[1];
      if (win !== null) { win[cell] = probs[0]; tie[cell] = probs[1]; }
      if (raw !== null) for (let o = 0; o < PAIR_ORDERINGS; o += 1) raw[cell * 4 + 1 + o] = probs[o];
      total += w;
    }
  }
  if (!(total > 0)) throw invalid('the pair source deals no hand');
  if (!Number.isFinite(total)) throw invalid('the pair weights add up to more than a double holds');
  for (let cell = 0; cell < C * C; cell += 1) W[cell] /= total;
  return {
    W, E, dealt, raw, win, tie,
  };
}

/**
 * The triple arrays of a triple source: W and the weighted shares WS0..WS2, WQ01, WQ02, WQ12 per ordered class cell,
 * and a reader of the unweighted shares of a dealt cell (for the invariants).
 */
function tripleArrays(source, hashing, alloc, icm = false) {
  const C = source.classes;
  const cells = C * C * C;
  const W = alloc(cells);
  const WS = [alloc(cells), alloc(cells), alloc(cells)];
  const WQ01 = alloc(cells);
  const WQ02 = alloc(cells);
  const WQ12 = alloc(cells);
  const rows = new Float64Array(cells * TRIPLE_ORDERINGS);
  // ICM: the source's orderings in WEAK_ORDERINGS order, and the tensors of the twelve first ones and of the pair ties
  const weakOf = icm ? source.rankVectors.map(weakIndex) : null;
  if (weakOf !== null && new Set(weakOf).size !== TRIPLE_ORDERINGS) throw invalid('a triple source lists every weak ordering once');
  const orders = icm ? Array.from({ length: TRIPLE_ORDERINGS - 1 }, () => alloc(cells)) : null;
  const ties = icm ? [alloc(cells), alloc(cells), alloc(cells)] : null;
  const raw = hashing ? new Float64Array(cells * (1 + TRIPLE_ORDERINGS)) : null;
  const shares = source.rankVectors.map(sharesOfOrdering);
  let total = 0;
  for (let a = 0; a < C; a += 1) {
    for (let b = 0; b < C; b += 1) {
      for (let c = 0; c < C; c += 1) {
        const cell = (a * C + b) * C + c;
        const w = source.weight(a, b, c);
        if (typeof w !== 'number' || !(w >= 0) || !Number.isFinite(w)) throw invalid(`the triple weight of ${a},${b},${c} is ${w}`);
        if (raw !== null) raw[cell * 14] = w;
        if (w === 0) continue; // a cell that cannot be dealt is never read (P2 skips it the same way)
        const probs = source.outcomes(a, b, c);
        checkRow(probs, TRIPLE_ORDERINGS, `triple ${a},${b},${c}`);
        W[cell] = w;
        for (let o = 0; o < TRIPLE_ORDERINGS; o += 1) {
          rows[cell * TRIPLE_ORDERINGS + o] = probs[o];
          if (raw !== null) raw[cell * 14 + 1 + o] = probs[o];
        }
        total += w;
      }
    }
  }
  if (!(total > 0)) throw invalid('the triple source deals no hand');
  if (!Number.isFinite(total)) throw invalid('the triple weights add up to more than a double holds');
  const shareAt = (cell) => sharesOfRow(rows, cell * TRIPLE_ORDERINGS, 1, shares);
  for (let cell = 0; cell < cells; cell += 1) {
    if (W[cell] === 0) continue;
    const w = W[cell] / total;
    W[cell] = w;
    const v = shareAt(cell);
    WS[0][cell] = w * v.s0; WS[1][cell] = w * v.s1; WS[2][cell] = w * v.s2;
    WQ01[cell] = w * v.q01; WQ02[cell] = w * v.q02; WQ12[cell] = w * v.q12;
    if (orders === null) continue;
    let t01 = 0; let t02 = 0; let t12 = 0;
    for (let o = 0; o < TRIPLE_ORDERINGS; o += 1) {
      const p = rows[cell * TRIPLE_ORDERINGS + o];
      const k = weakOf[o];
      if (k < TRIPLE_ORDERINGS - 1) orders[k][cell] = w * p;
      const ranks = WEAK_ORDERINGS[k];
      if (ranks[0] === ranks[1]) t01 += p;
      if (ranks[0] === ranks[2]) t02 += p;
      if (ranks[1] === ranks[2]) t12 += p;
    }
    ties[0][cell] = w * t01; ties[1][cell] = w * t02; ties[2][cell] = w * t12;
  }
  return {
    W, WS, WQ01, WQ02, WQ12, raw, shareAt, orders, ties,
  };
}

/** The WEAK_ORDERINGS index of a rank vector of three seats (ranks 0 best, dense); refused when it is none. */
function weakIndex(ranks) {
  const index = WEAK_ORDERINGS.findIndex((w) => Array.isArray(ranks) && ranks.length === 3 && w.every((r, i) => r === ranks[i]));
  if (index < 0) throw invalid(`a triple source's rank vector ${JSON.stringify(ranks)} is no weak ordering`);
  return index;
}

/**
 * A three-seat flop end after a fold reads the pair equity of the two seats left, in seat order, for every dealt
 * triple. A pair the pair source deals only the other way round takes the complement of that equity (an undealt cell
 * of the pair source is never read for outcomes and its equity is 0); a pair it deals neither way is refused.
 */
function completePairs(C, dealt, E, W3, win = null, tie = null) {
  const need = (a, b) => {
    const ab = a * C + b;
    if (dealt[ab] === 1) return;
    const ba = b * C + a;
    if (dealt[ba] !== 1) throw invalid(`classes ${a} and ${b} are dealt together by the triple source but not by the pair source`);
    E[ab] = 1 - E[ba];
    // (ICM) the win of (a, b) is the loss of (b, a); the tie is the same tie
    if (win !== null) { win[ab] = 1 - win[ba] - tie[ba]; tie[ab] = tie[ba]; }
  };
  for (let a = 0; a < C; a += 1) {
    for (let b = 0; b < C; b += 1) {
      for (let c = 0; c < C; c += 1) {
        if (!(W3[(a * C + b) * C + c] > 0)) continue;
        need(a, b);
        need(a, c);
        need(b, c);
      }
    }
  }
}

const MODEL_PLAYERS = Object.freeze({ joint2: 2, joint3: 3, independent: 'independent' });
const pinOk = (pin) => typeof pin === 'string' && pin.length === 64;

/**
 * The identity of a model of the committed all-in tables, from its kind ('joint2', 'joint3' or 'independent'), its
 * class count and the tables' SHA-256 pins, without the tables (#498 PR-B1, DESIGN §11.4): the lab names a solve by
 * its spec hash before it reads a table. The models of tables make their identity here, so the two are the same. A
 * two-seat joint model reads the pair table only; the others read the triple one as well (an independent model of
 * a snapshot without triple rows has no triple pin).
 */
export function tableModelIdentity({ kind, classes, pins }) {
  if (!Object.hasOwn(MODEL_PLAYERS, kind)) throw invalid('a table model is joint2, joint3 or independent');
  if (!Number.isSafeInteger(classes) || classes < 1) throw invalid('a model has a whole number of classes');
  if (pins === null || typeof pins !== 'object' || !pinOk(pins.pair)) throw invalid('a table model has the pair table\'s pin');
  const triple = kind === 'joint2' ? null : (pins.triple ?? null);
  if (kind === 'joint3' && !pinOk(triple)) throw invalid('a three-seat joint model has the triple table\'s pin');
  if (triple !== null && !pinOk(triple)) throw invalid('a pin is a SHA-256 in hex');
  return Object.freeze({
    kind: 'tables', players: MODEL_PLAYERS[kind], classes, builder: MODEL_VERSION, pair: pins.pair, triple,
  });
}

/** Float64 arrays on ordinary memory, or (`shared`) on a SharedArrayBuffer that worker threads read without a copy. */
export const float64Alloc = (shared) => (shared
  ? (length) => new Float64Array(new SharedArrayBuffer(length * 8))
  : (length) => new Float64Array(length));

/**
 * A joint model of two or three seats from a bundle of sources: { pair } for two seats, { pair, triple } for three.
 * `tables`: { pair: sha256, triple: sha256 } when the sources are the committed all-in tables (identity by table
 * SHA, kind 'tables'); omitted for a synthetic bundle (identity by content, kind 'content'). `shared`: the three-seat
 * tensors on shared memory (a threaded solve reads them from every worker). `icm`: the arrays of an ICM spec as well.
 */
export function jointModel(seats, { pair, triple = null }, tables = null, { shared = false, icm = false } = {}) {
  if (seats !== 2 && seats !== 3) throw invalid('a joint model has two or three seats');
  checkSource(pair, 2);
  if (seats === 3) {
    checkSource(triple, 3);
    if (triple.classes !== pair.classes) throw invalid('the sources of a bundle have the same classes');
  }
  const hashing = tables === null;
  const two = pairArrays(pair, hashing, icm === true);
  const three = seats === 3 ? tripleArrays(triple, hashing, float64Alloc(shared), icm === true) : null;
  const C = pair.classes;
  checkShares(C, two.E, three === null ? null : three.shareAt, (cell) => two.dealt[cell] === 1, (cell) => three.W[cell] > 0);
  if (three !== null) completePairs(C, two.dealt, two.E, three.W, two.win, two.tie);
  const identity = tables === null
    ? Object.freeze({
      kind: 'content', players: seats, classes: C, builder: MODEL_VERSION,
      sha: sha256Hex(canonicalJson({ seats, classes: C, pair: pair.rankVectors, triple: three === null ? null : triple.rankVectors }),
        float64LeStream(two.raw), three === null ? '' : float64LeStream(three.raw)),
    })
    : tableModelIdentity({ kind: seats === 2 ? 'joint2' : 'joint3', classes: C, pins: tables });
  return Object.freeze({
    kind: seats === 2 ? 'joint2' : 'joint3',
    seats,
    classes: C,
    identity,
    sampledTriple: tables !== null && seats === 3, // a sampled table, not exact enumeration (the label's source)
    pairW: two.W,
    pairE: two.E,
    W3: three === null ? null : three.W,
    WS: three === null ? null : Object.freeze(three.WS),
    WQ01: three === null ? null : three.WQ01,
    WQ02: three === null ? null : three.WQ02,
    WQ12: three === null ? null : three.WQ12,
    ...(icm === true ? {
      pairWin: two.win,
      pairTie: two.tie,
      orders: three === null ? null : Object.freeze(three.orders),
      WT01: three === null ? null : three.ties[0],
      WT02: three === null ? null : three.ties[1],
      WT12: three === null ? null : three.ties[2],
    } : {}),
  });
}

// An ICM independent model's ordering rows (P2's snapshot: Float32 entries and the row scales), kept beside the model
// and not in it: a model is sent to the worker threads as data, and the rows (C^3 x 13 entries) are for the preparation
// only (the decomposition of the ordering families and the exact mode).
const ORDER_ROWS = new WeakMap();
/** The ordering rows { probs, scale } of an ICM independent model, or null (a chip model, or rows let go). */
export const orderRowsOf = (model) => ORDER_ROWS.get(model) ?? null;
/** Let go of a model's ordering rows (a solve that keeps no exact mode, once it is prepared). */
export const releaseOrderRows = (model) => { ORDER_ROWS.delete(model); };
/**
 * Gives the memory of a model's ordering rows back (#581) and lets go of them, when they are OrderingRows; others stay as they are. Such
 * rows are one solve's: no other solve of that model that needs them can be prepared afterwards, and one that reads them still would fail.
 */
export function giveBackOrderRows(model) {
  const rows = orderRowsOf(model);
  if (!(rows instanceof OrderingRows)) return;
  releaseOrderRows(model);
  rows.giveBack();
}

/** The marginal of every class, a copy of the given weights normalized to sum 1 (an independent model's weight). */
function normalized(weights) {
  let total = 0;
  for (const w of weights) total += w;
  if (!(total > 0) || !Number.isFinite(total)) throw invalid('the class weights do not add up to a positive number a double holds');
  return Float64Array.from(weights, (w) => w / total);
}

/**
 * An independent-seats model from P2's model snapshot ({ weight, pair, triple: { probs, scale } | null; `triple` may be
 * OrderingRows, the same numbers), with the
 * identity of its tables ({ pair: sha256, triple: sha256 | null }) or of its content (a synthetic snapshot).
 * `shared`: S and Q on shared memory. `icm`: the pair win and tie rows, no Q, and the ordering rows kept beside it.
 */
export function independentModel(snapshot, tables = null, { shared = false, icm = false } = {}) {
  const { weight, pair, triple } = snapshot;
  const C = weight.length;
  if (!(pair instanceof Float64Array) || pair.length !== C * C * 3) throw invalid('the snapshot pair table has classes^2 x 3 numbers');
  const m = normalized(weight);
  const E = new Float64Array(C * C);
  for (let cell = 0; cell < C * C; cell += 1) E[cell] = pair[cell * 3] + 0.5 * pair[cell * 3 + 1];
  const win = icm === true ? new Float64Array(C * C) : null;
  const tie = icm === true ? new Float64Array(C * C) : null;
  if (win !== null) for (let cell = 0; cell < C * C; cell += 1) { win[cell] = pair[cell * 3]; tie[cell] = pair[cell * 3 + 1]; }
  let S = null;
  let Q = null;
  let shareAt = null;
  if (triple !== null) {
    const cells = C * C * C;
    shareAt = (cell) => sharesOfRow(triple.probs, cell * TRIPLE_ORDERINGS, triple.scale[cell], WEAK_SHARES); // P2's reading
    const alloc = float64Alloc(shared);
    S = alloc(cells);
    Q = icm === true ? null : alloc(cells);
    for (let cell = 0; cell < cells; cell += 1) {
      const v = shareAt(cell);
      S[cell] = v.s0;
      if (Q !== null) Q[cell] = v.q01;
    }
  }
  checkShares(C, E, shareAt, () => true, () => true);
  const identity = tables === null
    ? Object.freeze({
      kind: 'content', players: 'independent', classes: C, builder: MODEL_VERSION,
      sha: sha256Hex(float64LeStream(weight), float64LeStream(pair), triple === null ? '' : new Uint8Array(triple.probs.buffer, triple.probs.byteOffset, triple.probs.byteLength), triple === null ? '' : float64LeStream(triple.scale)),
    })
    : tableModelIdentity({ kind: 'independent', classes: C, pins: tables });
  const model = Object.freeze({
    kind: 'independent', classes: C, identity, sampledTriple: tables !== null && triple !== null, m, pairE: E, S, Q,
    ...(icm === true ? { pairWin: win, pairTie: tie } : {}),
  });
  // (OrderingRows as they are: what is given back is then gone for every reader)
  if (icm === true && triple !== null) ORDER_ROWS.set(model, triple instanceof OrderingRows ? triple : Object.freeze({ probs: triple.probs, scale: triple.scale }));
  return model;
}
