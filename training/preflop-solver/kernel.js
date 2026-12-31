// The preflop solver's kernel (DESIGN §4.4, §4.6): what one part of the tree computes in one pass. A part is the
// root part (every node, end state and forced fold outside the units) or one unit. The root part and the units use
// the same code; a worker thread runs this module for the units it holds.
//
// Values are chips and include the probability that the seat holds the class (P2's convention): summing a seat's
// root values over the classes gives its EV, with no marginal multiplied again. A value never includes the seat's
// own action probabilities (counterfactual values), so a continuation the seat itself never reaches still has one.
//
// Arrays of a part, indexed by its "rows": its own edges (0..L-1), then the seats whose reach comes from outside it
// (a unit's inputs, seat order), then one row for "no decision yet" (own reach 1, weight the marginal, mass 1).
//   own[row * C + c]  the seat's own reach (its own action probabilities only)
//   wv[row * C + c]   the weighted reach: marginal times own reach (independent model); own reach (joint models,
//                     whose weights live in the tensors)
//   mass[row]         sum of wv (independent model)
// Values of a part's edges go to T (per class) and Ts (class-independent, multiplied by the marginal when it is
// brought into T); values for places outside the part go to its `out` buffer: a unit's outside slots in the tree's
// list order (vector slots: C values then a Ts entry; scalar slots: 1), or the root part's per-seat root vectors
// (C + 1 each) and root scalars V0 (1 each).
//
// An ICM spec (#498 PR-B2b, DESIGN §13.4; the tree's `utility`) values its end states with kernel-icm.js: fold edges
// and forced folds write nothing, and every end state writes the value of each seat, in the pot or folded. The chip
// path below is the same code, byte for byte, as without ICM.
import { internal } from './errors.js';
import { endState } from './endstate.js';
import { twoShare } from './eqr.js';
import { NEAR_FLOOR, offsetShares, offsetsOf } from './eqr-offset.js';
import { lastRaiser } from './flop-ends.js';
import { SLOT_EDGE, SLOT_ROOT_SCALAR, SLOT_ROOT_VECTOR } from './tree.js';
import { usageOfEnds } from './labels.js';
import { valueTable } from './icm-ends.js';
import { CLIP_WIDTH, clipLists, icmEndsOf } from './icm-prep.js';
import { ICM_KIND_BASE, createIcmTerms, icmTermOf } from './kernel-icm.js';
import { orderRowsOf } from './model.js';

const DEST_EDGE = 0;
const DEST_VECTOR = 1;
const DEST_SCALAR = 2;

/** y[yo + k] += f * sum over the support s (ns entries) of x[xo + s] * M[s * len + mo + k], k < len (four rows at a time). */
function axpyRows(y, yo, len, M, mo, x, xo, s, ns, f) {
  let i = 0;
  for (; i + 3 < ns; i += 4) {
    const w0 = f * x[xo + s[i]];
    const w1 = f * x[xo + s[i + 1]];
    const w2 = f * x[xo + s[i + 2]];
    const w3 = f * x[xo + s[i + 3]];
    const o0 = s[i] * len + mo;
    const o1 = s[i + 1] * len + mo;
    const o2 = s[i + 2] * len + mo;
    const o3 = s[i + 3] * len + mo;
    for (let k = 0; k < len; k += 1) y[yo + k] += (w0 * M[o0 + k] + w1 * M[o1 + k]) + (w2 * M[o2 + k] + w3 * M[o3 + k]);
  }
  for (; i < ns; i += 1) {
    const w = f * x[xo + s[i]];
    const o = s[i] * len + mo;
    for (let k = 0; k < len; k += 1) y[yo + k] += w * M[o + k];
  }
}

/** sum over h < r of x[xo + h] * y[yo + h] * z[zo + h], in four running sums (a fixed order). */
function dot3(x, xo, y, yo, z, zo, r) {
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let h = 0;
  for (; h + 3 < r; h += 4) {
    s0 += x[xo + h] * y[yo + h] * z[zo + h];
    s1 += x[xo + h + 1] * y[yo + h + 1] * z[zo + h + 1];
    s2 += x[xo + h + 2] * y[yo + h + 2] * z[zo + h + 2];
    s3 += x[xo + h + 3] * y[yo + h + 3] * z[zo + h + 3];
  }
  for (; h < r; h += 1) s0 += x[xo + h] * y[yo + h] * z[zo + h];
  return (s0 + s1) + (s2 + s3);
}

/** The classes of non-zero entries of x[xo .. xo + C), ascending, into `out`; returns their count. */
function supportOf(x, xo, C, out) {
  let k = 0;
  for (let c = 0; c < C; c += 1) {
    if (x[xo + c] !== 0) {
      out[k] = c;
      k += 1;
    }
  }
  return k;
}

/**
 * What every part shares, read-only: the tree, the model's arrays, the share matrices of the two-seat end states and
 * the EQR rows. `factors` are the decomposition of lowrank.js (independent model, not exact), or null. (ICM) `values`: the
 * end-state value table of this tree (icm-ends.js valueTable), made once for the memory estimate's holders; a solve's holder makes
 * its own.
 */
export function prepareShared({
  tree, tables, model, exact, factors, Ssym: givenSsym = null, clip: givenClip = null, orderRows: givenRows = undefined, values: givenValues = null,
}) {
  const C = model.classes;
  const n = tree.seats;
  const mode = model.kind;
  if (mode === 'joint2' && n !== 2) throw internal('a two-seat joint model solves two seats');
  if (mode === 'joint3' && n !== 3) throw internal('a three-seat joint model solves three seats');
  if (mode === 'independent' && n < 2) throw internal('an independent model solves two seats or more');
  const mu = mode === 'independent' ? model.m : new Float64Array(C).fill(1);
  const eqr = tables.eqr;
  if (eqr !== null && eqr.classes !== C) throw internal(`the EQR table has ${eqr.classes} classes, the model ${C}`);
  const ends = tree.terminals.map((t) => endState(tree, t));
  // EQR `none`: a flop end state is shared by the raw equity (no R rows are read)
  const rowOfR = (players, potType, band, rel) => {
    if (eqr === null) throw internal('no EQR table to read');
    const start = ((((players - 2) * 4 + potType) * 7 + band) * 3 + rel) * C;
    return eqr.R.subarray(start, start + C);
  };
  const ones = new Float64Array(C).fill(1);
  // Two-seat share matrices in the [other][own] layout the kernel reads (y[own] += x[other] * M[other * C + own]),
  // already multiplied by the marginal of the own class (independent model) or by the joint weight (joint2).
  const matrices = new Map();
  const pairMatrices = (key, shareLo) => { // shareLo(a, b): the lower seat's share, a its class, b the higher seat's
    let held = matrices.get(key);
    if (held !== undefined) return held;
    const lo = new Float64Array(C * C); // [b][a]
    const hi = new Float64Array(C * C); // [a][b]
    for (let a = 0; a < C; a += 1) {
      for (let b = 0; b < C; b += 1) {
        const s = shareLo(a, b);
        if (mode === 'joint2') {
          const w = model.pairW[a * C + b];
          lo[b * C + a] = w * s;
          hi[a * C + b] = w * (1 - s);
        } else {
          lo[b * C + a] = mu[a] * s;
          hi[a * C + b] = mu[b] * (1 - s);
        }
      }
    }
    held = { lo, hi };
    matrices.set(key, held);
    return held;
  };
  const E = model.pairE;
  const allInPair = () => pairMatrices('allin', (a, b) => E[a * C + b]);
  const isIcmTree = tree.utility?.kind === 'icm';
  // The additive rule, here and in every branch below: only the calibration tool uses it (tools/calibrate-eqr.js). The product's table is v1.
  /** What the flop end `t` of two seats is to its table: endState's { potType, band, rels }, with `side` and `key` where the table adds (eqr-offset.js). */
  const flopOf = (t, flop) => {
    if (eqr === null || eqr.effects === undefined || t.inSeats.length !== 2) return flop;
    const raiser = lastRaiser(t.history);
    const side = raiser === null ? 0 : flop.rels[t.inSeats.indexOf(raiser)] === 0 ? -1 : 1;
    return Object.freeze({ ...flop, side, key: `${flop.potType}:${flop.band}:${side}:${flop.rels[0]}` });
  };
  // (an additive table) the corrections of an end by its key: { offsets: [lower seat, higher seat], first: which of the two acts first on the flop }
  const added = new Map();
  const offsetOf = (flop) => {
    let held = added.get(flop.key);
    if (held === undefined) {
      const [oop, ip] = offsetsOf(eqr, { potType: flop.potType, band: flop.band, side: flop.side, seats: n });
      held = flop.rels[0] === 0 ? { offsets: [oop, ip], first: 0 } : { offsets: [ip, oop], first: 1 };
      added.set(flop.key, held);
    }
    return held;
  };
  /** The lower seat's share of a deal at a flop end. (In prize money a share is a chance to win the pot: an additive one is cut to 0 and 1 at every deal.) */
  const flopShareOf = (flop) => {
    if (flop.key === undefined) {
      const Rlo = rowOfR(2, flop.potType, flop.band, flop.rels[0]);
      const Rhi = rowOfR(2, flop.potType, flop.band, flop.rels[1]);
      return (a, b) => twoShare(E[a * C + b], Rlo[a], Rhi[b]);
    }
    const { offsets: [lower, higher] } = offsetOf(flop);
    if (isIcmTree) return (a, b) => Math.min(1, Math.max(0, E[a * C + b] + lower[a] - higher[b]));
    return (a, b) => E[a * C + b] + lower[a] - higher[b];
  };
  const flopKeyOf = ({ potType, band, rels, key }) => key ?? `${potType}:${band}:${rels[0]}:${rels[1]}`;
  const flopPair = (flop) => (eqr === null ? allInPair() : pairMatrices(`flop:${flopKeyOf(flop)}`, flopShareOf(flop)));
  // The weight matrices of joint2 ([other][own], joint weight; the constant terms of a seat) and of the independent
  // model (the marginal of the own class).
  let weight2 = null;
  if (mode === 'joint2') {
    const lo = new Float64Array(C * C);
    const hi = new Float64Array(C * C);
    for (let a = 0; a < C; a += 1) {
      for (let b = 0; b < C; b += 1) {
        lo[b * C + a] = model.pairW[a * C + b];
        hi[a * C + b] = model.pairW[a * C + b];
      }
    }
    weight2 = { lo, hi };
  }
  // joint3: the pair equity and flop share of two seats left after a fold (the pair source's equity)
  const pairShare3 = new Map();
  const flopShare3 = (flop) => {
    const key = flopKeyOf(flop);
    let held = pairShare3.get(key);
    if (held !== undefined) return held;
    held = new Float64Array(C * C); // [lo class][hi class]: the lower seat's share
    if (eqr === null) held.set(E);
    else {
      const share = flopShareOf(flop);
      for (let a = 0; a < C; a += 1) for (let b = 0; b < C; b += 1) held[a * C + b] = share(a, b);
    }
    pairShare3.set(key, held);
    return held;
  };
  // the symmetrized three-way share S(a|b,c) of the exact mode, independent model (computed once by the caller of
  // a threaded solve and given here: symmetrizeS)
  // (none when no end has a pot of three seats: nothing would read it; solver.js familiesOf, the S family)
  let Ssym = null;
  const threeWay = ends.some((end, i) => tree.terminals[i].inSeats.length === 3 && end.pots.some((pot) => pot.eligible.length === 3 && pot.size > 0));
  const needsSsym = mode === 'independent' && model.S !== null && threeWay && (exact || factors === null);
  if (needsSsym && givenSsym !== null) {
    if (givenSsym.length !== C * C * C) throw internal('the symmetrized S has another size');
    Ssym = givenSsym;
  } else if (needsSsym) {
    Ssym = new Float64Array(C * C * C);
    for (let a = 0; a < C; a += 1) {
      for (let b = 0; b < C; b += 1) {
        for (let c = 0; c < C; c += 1) Ssym[(a * C + b) * C + c] = 0.5 * (model.S[(a * C + b) * C + c] + model.S[(a * C + c) * C + b]);
      }
    }
  }
  const icm = tree.utility?.kind === 'icm' ? prepareIcm({
    tree, tables, model, exact, factors, mode, mu, C, givenClip, givenRows, givenValues,
  }) : null;
  // the depth of every edge (the number of decisions before its node): the key of the per-(seat, depth) caches
  const depth = new Int32Array(tree.edges);
  let maxDepth = 0;
  for (const node of tree.nodes) {
    const d = node.prev < 0 ? 0 : depth[node.prev] + 1;
    for (let i = 0; i < node.actions.length; i += 1) depth[node.edge0 + i] = d;
    if (d > maxDepth) maxDepth = d;
  }
  /** The counts that size what this thread allocated for the shared arrays (footprint.js sharedBytes). */
  const footprint = () => ({
    edges: tree.edges,
    joint: mode !== 'independent',
    weight2: weight2 !== null,
    matrices: matrices.size,
    pairShare3: pairShare3.size,
    ownSsym: Ssym !== null && Ssym !== givenSsym,
    ...(added.size === 0 ? {} : { added: added.size }),
    ...(icm === null ? {} : { icm: icm.footprint(givenClip) }),
  });
  /** The bytes of every typed array allocated here (the model's and the factors' are the caller's). */
  const bytes = () => {
    let b = depth.byteLength + ones.byteLength + (mode === 'independent' ? 0 : mu.byteLength);
    if (weight2 !== null) b += weight2.lo.byteLength + weight2.hi.byteLength;
    for (const x of matrices.values()) b += x.lo.byteLength + x.hi.byteLength;
    for (const x of pairShare3.values()) b += x.byteLength;
    for (const { offsets } of added.values()) for (const x of offsets) b += x.byteLength;
    if (Ssym !== null && Ssym !== givenSsym) b += Ssym.byteLength;
    if (icm !== null) b += icm.bytes(givenClip);
    return b;
  };
  return {
    tree, tables, model, exact, factors, C, n, mode, mu, ones, ends, rowOfR, allInPair, flopPair, weight2, flopShare3, Ssym, depth, maxDepth,
    icm, footprint, bytes, flopOf, flopKeyOf,
    // (an additive table, chips) what the floor under a share reads of a flop end; null where there is no floor
    floorOf: eqr !== null && eqr.effects !== undefined && !isIcmTree ? offsetOf : null,
  };
}

/**
 * What an ICM solve's parts share (DESIGN §13.4.0): the value table of every end state, the two-seat win and tie
 * matrices, the clipping lists of the three-seat flop ends (given by the caller of a threaded solve, as Ssym) and the
 * ordering rows of the independent model's exact mode (given likewise; the model's own otherwise).
 */
function prepareIcm({
  tree, tables, model, exact, factors, mode, mu, C, givenClip, givenRows, givenValues,
}) {
  // (the memory estimate gives the table it made once for every holder; it counts it as each holder's, as a solve's holder makes
  // its own)
  const values = givenValues === null ? valueTable(tree, tree.utility.prizes) : givenValues;
  if (model.pairWin === undefined || model.pairWin === null) throw internal('an ICM solve reads a model made for ICM');
  const win = model.pairWin;
  const tie = model.pairTie;
  // [other][own], times the marginal of the own class (independent) or the joint weight (joint2); the lower seat's win
  // and tie, laid out for each seat (the higher seat's value is written against the lower seat's outcome)
  let pairs = null;
  const pair = () => {
    if (pairs !== null) return pairs;
    const loW = new Float64Array(C * C);
    const loT = new Float64Array(C * C);
    const hiW = new Float64Array(C * C);
    const hiT = new Float64Array(C * C);
    for (let a = 0; a < C; a += 1) {
      for (let b = 0; b < C; b += 1) {
        const cell = a * C + b;
        const wLo = mode === 'joint2' ? model.pairW[cell] : mu[a];
        const wHi = mode === 'joint2' ? model.pairW[cell] : mu[b];
        loW[b * C + a] = wLo * win[cell];
        loT[b * C + a] = wLo * tie[cell];
        hiW[cell] = wHi * win[cell];
        hiT[cell] = wHi * tie[cell];
      }
    }
    pairs = {
      loW, loT, hiW, hiT,
    };
    return pairs;
  };
  const { flop3, allin3 } = icmEndsOf(tree);
  let clip = givenClip;
  if (clip === null && flop3) clip = clipLists(tree, tables, model);
  const lists = new Map();
  if (clip !== null) for (const list of clip.keys) lists.set(list.key, list);
  const exactRows = mode === 'independent' && allin3 && (exact || factors === null);
  const orderRows = exactRows ? (givenRows === undefined ? orderRowsOf(model) : givenRows) : null;
  if (exactRows && orderRows === null) throw internal('an exact ICM solve of three seats all-in reads the ordering rows');
  if (mode === 'independent' && allin3 && !exactRows && (factors.icm === null || factors.icm === undefined)) {
    throw internal('a decomposed ICM solve of three seats all-in reads the ordering families');
  }
  const footprint = (given) => ({
    seats: tree.seats,
    ends: values.length,
    outcomes: values.reduce((x, v) => x + v.O, 0),
    pairs: pairs !== null,
    clipCells: clip === null || clip === given ? 0 : clip.cells.length / CLIP_WIDTH,
  });
  const bytes = (given) => {
    let b = 0;
    for (const v of values) b += v.V.byteLength + v.B.byteLength;
    if (pairs !== null) b += 4 * pairs.loW.byteLength;
    if (clip !== null && clip !== given) b += clip.cells.byteLength;
    return b;
  };
  return {
    values, pair, clip, lists, clipCells: clip === null ? null : clip.cells, orderRows, footprint, bytes,
  };
}

/** The symmetrized three-way share of an independent model, into `out` (a threaded solve's shared copy). */
export function symmetrizeS(model, out) {
  const C = model.classes;
  for (let a = 0; a < C; a += 1) {
    for (let b = 0; b < C; b += 1) {
      for (let c = 0; c < C; c += 1) out[(a * C + b) * C + c] = 0.5 * (model.S[(a * C + b) * C + c] + model.S[(a * C + c) * C + b]);
    }
  }
  return out;
}

/**
 * The part of the tree with unit index `unitIndex` (-1: the root part). Returns its arrays and passes:
 *   forward(sigmaOf, inputs)  own reach of its edges under the strategy rows `sigmaOf` (its own sigma or average);
 *                             a unit reads its entry reach from `inputs`
 *   leaves()                  end-state, fold and forced-fold values into T, Ts and out
 *   update(t)                 backward pass of iteration t: regrets, strategy sums, sigma; values to the previous edge
 *   measure()                 backward pass of the best response under the average strategy (values T, excess B)
 */
export function createPart(shared, unitIndex) {
  const {
    tree, model, C, n, mode, mu, ends,
  } = shared;
  const isRoot = unitIndex < 0;
  const unit = isRoot ? null : tree.units[unitIndex];
  if (!isRoot && unit === undefined) throw internal(`no unit ${unitIndex}`);
  const nodeList = isRoot ? tree.nodes.filter((node) => node.unit < 0).map((node) => node.index) : [...unit.nodes];
  const termList = isRoot ? tree.terminals.filter((t) => t.unit < 0).map((t) => t.index) : [...unit.terminals];
  const forcedList = isRoot ? tree.forced.map((f, i) => (f.unit < 0 ? i : -1)).filter((i) => i >= 0) : [...unit.forced];

  // local edges in node order
  const localOf = new Int32Array(tree.edges).fill(-1);
  const edgeList = [];
  for (const k of nodeList) {
    const node = tree.nodes[k];
    for (let i = 0; i < node.actions.length; i += 1) {
      localOf[node.edge0 + i] = edgeList.length;
      edgeList.push(node.edge0 + i);
    }
  }
  const L = edgeList.length;
  // inputs: the seats whose last edge at the unit's entry is outside it
  const inputSeats = [];
  const inputRow = new Int32Array(n).fill(-1);
  if (!isRoot) {
    for (let s = 0; s < n; s += 1) {
      if (unit.entryLasts[s] >= 0) {
        inputRow[s] = L + inputSeats.length;
        inputSeats.push(s);
      }
    }
  }
  const I = inputSeats.length;
  const ROOT = L + I;
  const rows = ROOT + 1;
  const rowOf = (seat, e) => {
    if (e < 0) return ROOT;
    const le = localOf[e];
    if (le >= 0) return le;
    if (!isRoot && unit.entryLasts[seat] === e) return inputRow[seat];
    throw internal(`part ${unitIndex} reads edge ${e} of seat ${seat}, neither its own nor an input`);
  };
  const rowDepth = (seat, row) => (row < L ? shared.depth[edgeList[row]] : row < ROOT ? shared.maxDepth + 1 : shared.maxDepth + 2);

  // the out buffer and destinations
  let outSize;
  let vecSlots = 0;
  let scalarSlots = 0;
  const slotOfEdge = new Map();
  const slotOfRootVector = new Int32Array(n).fill(-1);
  const slotOfRootScalar = new Int32Array(n).fill(-1);
  const VEC = C + 1;
  if (isRoot) {
    outSize = n * VEC + n;
    vecSlots = n;
    scalarSlots = n;
    for (let s = 0; s < n; s += 1) {
      slotOfRootVector[s] = s * VEC;
      slotOfRootScalar[s] = n * VEC + s;
    }
  } else {
    let at = 0;
    for (const slot of unit.outside) {
      if (slot.kind === SLOT_EDGE) {
        slotOfEdge.set(slot.dest, at); at += VEC; vecSlots += 1;
      } else if (slot.kind === SLOT_ROOT_VECTOR) {
        slotOfRootVector[slot.dest] = at; at += VEC; vecSlots += 1;
      } else if (slot.kind === SLOT_ROOT_SCALAR) {
        slotOfRootScalar[slot.dest] = at; at += 1; scalarSlots += 1;
      } else throw internal(`unit ${unitIndex} has an outside slot of kind ${slot.kind}`);
    }
    outSize = at;
  }
  const destOf = (seat, e, scalarIfRoot) => {
    if (e < 0) {
      const off = scalarIfRoot ? slotOfRootScalar[seat] : slotOfRootVector[seat];
      if (off < 0) throw internal(`part ${unitIndex} has no root ${scalarIfRoot ? 'scalar' : 'vector'} slot for seat ${seat}`);
      return { type: scalarIfRoot ? DEST_SCALAR : DEST_VECTOR, idx: off };
    }
    const le = localOf[e];
    if (le >= 0) return { type: DEST_EDGE, idx: le };
    const off = slotOfEdge.get(e);
    if (off === undefined) throw internal(`part ${unitIndex} writes to edge ${e}, which is not one of its outside slots`);
    return { type: DEST_VECTOR, idx: off };
  };

  // storage of the part's edges
  const R = new Float64Array(L * C);
  const S = new Float64Array(L * C);
  const sigma = new Float64Array(L * C);
  const average = new Float64Array(L * C);
  // per-pass arrays
  const own = new Float64Array(rows * C);
  const wv = mode === 'independent' ? new Float64Array(rows * C) : own;
  const mass = new Float64Array(rows);
  const T = new Float64Array(L * C);
  const Ts = new Float64Array(L);
  const B = new Float64Array(L * C);
  const out = new Float64Array(outSize);
  const outB = new Float64Array(outSize);
  own.fill(1, ROOT * C, ROOT * C + C);
  if (mode === 'independent') wv.set(mu, ROOT * C);
  mass[ROOT] = 1;

  // nodes, prepared
  const preparedNodes = nodeList.map((k) => {
    const node = tree.nodes[k];
    const A = node.actions.length;
    const le0 = localOf[node.edge0];
    const lasts = Array.from(node.lasts, (e, s) => rowOf(s, e));
    return {
      node, k, seat: node.seat, A, le0, foldAt: node.actions[0] === 'f' ? le0 : -1, foldPay: node.foldPay,
      prevRow: rowOf(node.seat, node.prev), prevDest: destOf(node.seat, node.prev, false), lasts,
    };
  });
  for (const p of preparedNodes) sigma.fill(1 / p.A, p.le0 * C, (p.le0 + p.A) * C);
  const nodeOutputs = {
    ownReach: new Float64Array(preparedNodes.length * C),
    cfMass: new Float64Array(preparedNodes.length * C),
    classValue: new Float64Array(preparedNodes.length * C),
  };

  const preparedForced = forcedList.map((i) => {
    const f = tree.forced[i];
    return {
      seat: f.seat, pay: f.pay, dest: destOf(f.seat, f.edge, true), lasts: Array.from(f.lasts, (e, s) => rowOf(s, e)),
    };
  });

  const preparedTerms = termList.map((ti) => {
    const t = tree.terminals[ti];
    const end = ends[ti];
    const inSeats = [...t.inSeats];
    const k = inSeats.length;
    const rowsOf = Array.from(t.lasts, (e, s) => rowOf(s, e));
    const dests = inSeats.map((seat) => destOf(seat, t.lasts[seat], true));
    const folded = [];
    for (let s = 0; s < n; s += 1) if (!inSeats.includes(s)) folded.push(s);
    // per in-seat: what the pots pay it alone, and the pots it shares
    const solo = inSeats.map(() => 0);
    let shared2 = null; // { pair: [x, y] seats, size } pots of two seats (one per pair)
    const pairs = [];
    let main = 0;
    for (const pot of end.pots) {
      if (pot.eligible.length === 1) solo[inSeats.indexOf(pot.eligible[0])] += pot.size;
      else if (pot.eligible.length === k) main += pot.size;
      else if (pot.eligible.length === 2) pairs.push({ seats: [...pot.eligible], size: pot.size });
      else throw internal(`end state "${t.history}" has a pot of ${pot.eligible.length} of ${k} seats`);
    }
    shared2 = pairs;
    let R3 = null;
    let flopKey = null;
    if (end.flop !== null) {
      flopKey = shared.flopOf(t, end.flop);
      if (shared.tables.eqr !== null && flopKey.key === undefined) R3 = end.flop.rels.map((rel) => shared.rowOfR(k, end.flop.potType, end.flop.band, rel));
    }
    const prepared = {
      t, kind: t.kind, inSeats, k, rowsOf, dests, folded, solo, main, pairs: shared2, debits: end.debits, flop: flopKey, R: R3,
    };
    // ICM: the value table of the end and where each folded seat's value goes (its last edge, or its root scalar)
    if (shared.icm !== null) prepared.icm = icmTermOf(shared, ti, end, prepared, folded.map((f) => destOf(f, t.lasts[f], true)));
    return prepared;
  });

  // which kinds of end states this part computes (for the labels)
  const usage = usageOfEnds(preparedTerms, mode);

  // ---- scratch
  const supA = new Int32Array(C);
  const supB = new Int32Array(C);
  const tmpV = new Float64Array(C);
  const tmpS = new Float64Array(1);
  const tmpB = new Float64Array(C);
  let pendingScalar = -1;
  const tg = {
    v: null, vo: 0, s: null, so: 0,
  };
  const target = (dest) => {
    if (dest.type === DEST_EDGE) { tg.v = T; tg.vo = dest.idx * C; tg.s = Ts; tg.so = dest.idx; } else if (dest.type === DEST_VECTOR) { tg.v = out; tg.vo = dest.idx; tg.s = out; tg.so = dest.idx + C; } else {
      tg.v = tmpV; tg.vo = 0; tg.s = tmpS; tg.so = 0; pendingScalar = dest.idx;
    }
  };
  const settle = () => {
    if (pendingScalar < 0) return;
    let x = 0;
    const s = tmpS[0];
    for (let c = 0; c < C; c += 1) x += tmpV[c] + mu[c] * s;
    out[pendingScalar] += x;
    tmpV.fill(0);
    tmpS[0] = 0;
    pendingScalar = -1;
  };

  // ---- forward
  function forward(rowsOfSigma, inputs) {
    if (!isRoot) {
      const width = mode === 'independent' ? C + 1 : C;
      if (inputs.length !== I * width) throw internal(`unit ${unitIndex} expects ${I * width} inputs, got ${inputs.length}`);
      for (let i = 0; i < I; i += 1) {
        const r = L + i;
        own.set(inputs.subarray(i * width, i * width + C), r * C);
        if (mode === 'independent') {
          for (let c = 0; c < C; c += 1) wv[r * C + c] = mu[c] * own[r * C + c];
          mass[r] = inputs[i * width + C];
        }
      }
    }
    for (const p of preparedNodes) {
      const po = p.prevRow * C;
      for (let i = 0; i < p.A; i += 1) {
        const le = p.le0 + i;
        const o = le * C;
        if (mode === 'independent') {
          let m = 0;
          for (let c = 0; c < C; c += 1) {
            const x = own[po + c] * rowsOfSigma[o + c];
            own[o + c] = x;
            const y = mu[c] * x;
            wv[o + c] = y;
            m += y;
          }
          mass[le] = m;
        } else {
          for (let c = 0; c < C; c += 1) own[o + c] = own[po + c] * rowsOfSigma[o + c];
        }
      }
    }
  }

  /** The inputs of unit `u` from this (root) part's rows after forward(). */
  function inputsFor(u) {
    const target2 = tree.units[u];
    const width = mode === 'independent' ? C + 1 : C;
    const seats = [];
    for (let s = 0; s < n; s += 1) if (target2.entryLasts[s] >= 0) seats.push(s);
    const buf = new Float64Array(seats.length * width);
    seats.forEach((s, i) => {
      const r = rowOf(s, target2.entryLasts[s]);
      buf.set(own.subarray(r * C, r * C + C), i * width);
      if (mode === 'independent') buf[i * width + C] = mass[r];
    });
    return buf;
  }

  // ---- lowrank caches (independent model): per (family, seat, depth) the projection of a row, recomputed when the
  // row changes; and per (family, seat, depth) the accumulated cross terms of a destination, flushed when it changes
  const F = shared.factors;
  const r = F === null ? 0 : F.r;
  const CR = C * r;
  const Dkeys = shared.maxDepth + 3;
  const projCache = new Map();
  let projGen = 0;
  // family 0: S (U), 1: Q left (P), 2: Q right (Qr); from ICM_KIND_BASE the ICM families' factors (icm-prep.js)
  const matOf = (family) => (family === 0 ? F.U : family === 1 ? F.P : family === 2 ? F.Qr : F.icm.mats[family - ICM_KIND_BASE]);
  const projection = (family, seat, row) => {
    const key = (family * n + seat) * Dkeys + rowDepth(seat, row);
    let slot = projCache.get(key);
    if (slot === undefined) {
      slot = { row: -1, gen: -1, Y: new Float64Array(CR) };
      projCache.set(key, slot);
    }
    if (slot.row !== row || slot.gen !== projGen) {
      slot.Y.fill(0);
      const M = matOf(family);
      const ns = supportOf(wv, row * C, C, supA);
      axpyRows(slot.Y, 0, CR, M, 0, wv, row * C, supA, ns, 1);
      slot.row = row;
      slot.gen = projGen;
    }
    return slot.Y;
  };
  const crossCache = new Map();
  const flushCross = (slot) => {
    if (slot.dest === null) return;
    const M = slot.family === 0 ? F.U : slot.family < ICM_KIND_BASE ? F.P : matOf(slot.family);
    let nb = 0;
    for (let b = 0; b < C; b += 1) {
      if (slot.hit[b] !== 0) {
        supB[nb] = b;
        nb += 1;
      }
    }
    target(slot.dest);
    const { Z } = slot;
    // each row a: sum over the support of Z . M[a], in two running sums (even and odd h); two rows at a time share
    // the loads of Z (a row's sum is the same alone or paired)
    const y = tg.v;
    const yo = tg.vo;
    for (let a = 0; a < C; a += 1) {
      if (mu[a] === 0) continue;
      let a2 = a + 1;
      while (a2 < C && mu[a2] === 0) a2 += 1;
      const ao = a * CR;
      let e0 = 0;
      let o0 = 0;
      if (a2 < C) {
        const ao2 = a2 * CR;
        let e1 = 0;
        let o1 = 0;
        for (let j = 0; j < nb; j += 1) {
          const bo = supB[j] * r;
          const m0 = ao + bo;
          const m1 = ao2 + bo;
          let h = 0;
          for (; h + 1 < r; h += 2) {
            const z0 = Z[bo + h];
            const z1 = Z[bo + h + 1];
            e0 += z0 * M[m0 + h];
            o0 += z1 * M[m0 + h + 1];
            e1 += z0 * M[m1 + h];
            o1 += z1 * M[m1 + h + 1];
          }
          if (h < r) {
            e0 += Z[bo + h] * M[m0 + h];
            e1 += Z[bo + h] * M[m1 + h];
          }
        }
        y[yo + a2] += mu[a2] * (e1 + o1);
      } else {
        for (let j = 0; j < nb; j += 1) {
          const bo = supB[j] * r;
          const m0 = ao + bo;
          let h = 0;
          for (; h + 1 < r; h += 2) {
            e0 += Z[bo + h] * M[m0 + h];
            o0 += Z[bo + h + 1] * M[m0 + h + 1];
          }
          if (h < r) e0 += Z[bo + h] * M[m0 + h];
        }
      }
      y[yo + a] += mu[a] * (e0 + o0);
      a = a2;
    }
    settle();
    for (let j = 0; j < nb; j += 1) Z.fill(0, supB[j] * r, (supB[j] + 1) * r);
    slot.hit.fill(0);
    slot.dest = null;
  };
  const cross = (family, seat, destRow, dest) => {
    const key = (family * n + seat) * Dkeys + (destRow < 0 ? Dkeys - 1 : rowDepth(seat, destRow));
    let slot = crossCache.get(key);
    if (slot === undefined) {
      slot = {
        family, dest: null, Z: new Float64Array(CR), hit: new Uint8Array(C),
      };
      crossCache.set(key, slot);
    }
    if (slot.dest !== null && (slot.dest.type !== dest.type || slot.dest.idx !== dest.idx)) flushCross(slot);
    slot.dest = dest;
    return slot;
  };
  const flushAllCross = () => {
    const keys = [...crossCache.keys()].sort((x, y) => x - y);
    for (const key of keys) flushCross(crossCache.get(key));
  };

  // ---- joint3 contractions, cached for one pass
  const contracted = new Map();
  const pool = [];
  const tensorOf = (name) => {
    if (name === 'W') return model.W3;
    if (name === 'S0') return model.WS[0];
    if (name === 'S1') return model.WS[1];
    if (name === 'S2') return model.WS[2];
    if (name === 'Q01') return model.WQ01;
    if (name === 'Q02') return model.WQ02;
    if (name === 'Q12') return model.WQ12;
    if (name === 'T01') return model.WT01;
    if (name === 'T02') return model.WT02;
    if (name === 'T12') return model.WT12;
    if (name[0] === 'O' && model.orders !== undefined && model.orders !== null) {
      const tensor = model.orders[Number(name.slice(1))];
      if (tensor !== undefined) return tensor;
    }
    throw internal(`no tensor ${name}`);
  };
  /** X over the two seats other than z (seat order): sum over z's class c of tensor * own_z[c] * (Rz[c]). */
  const contract = (name, z, row, Rz, rkey) => {
    const key = `${name}|${z}|${row}|${rkey}`;
    let X = contracted.get(key);
    if (X !== undefined) return X;
    X = pool.pop() ?? new Float64Array(C * C);
    X.fill(0);
    const Tn = tensorOf(name);
    const ns = supportOf(own, row * C, C, supA);
    const o = row * C;
    if (z === 2) {
      for (let i = 0; i < C * C; i += 1) {
        let s = 0;
        const at = i * C;
        for (let q = 0; q < ns; q += 1) {
          const c = supA[q];
          s += own[o + c] * (Rz === null ? 1 : Rz[c]) * Tn[at + c];
        }
        X[i] = s;
      }
    } else if (z === 0) {
      for (let q = 0; q < ns; q += 1) {
        const c = supA[q];
        const f = own[o + c] * (Rz === null ? 1 : Rz[c]);
        const at = c * C * C;
        for (let i = 0; i < C * C; i += 1) X[i] += f * Tn[at + i];
      }
    } else {
      for (let q = 0; q < ns; q += 1) {
        const c = supA[q];
        const f = own[o + c] * (Rz === null ? 1 : Rz[c]);
        for (let x0 = 0; x0 < C; x0 += 1) {
          const at = (x0 * C + c) * C;
          const xo = x0 * C;
          for (let x2 = 0; x2 < C; x2 += 1) X[xo + x2] += f * Tn[at + x2];
        }
      }
    }
    contracted.set(key, X);
    return X;
  };
  /**
   * (ICM, a flop end of two seats after a fold) W contracted over the lower seat `lo` of the pot times its share
   * against the higher seat `hi`: X over the two seats other than lo (seat order) = sum over lo's class c of own_lo[c]
   * * Fm[c][class of hi] * W. `fkey` names the share matrix (the cache key has it: two flop ends of the same seats and
   * rows with other shares are two contractions).
   */
  const contractShare = (Fm, fkey, lo, row, hi) => {
    const key = `share|${fkey}|${lo}|${row}|${hi}`;
    let X = contracted.get(key);
    if (X !== undefined) return X;
    X = pool.pop() ?? new Float64Array(C * C);
    X.fill(0);
    const W = model.W3;
    const ns = supportOf(own, row * C, C, supA);
    const o = row * C;
    const stride = [C * C, C, 1];
    const [u, v] = [0, 1, 2].filter((seat) => seat !== lo);
    const su = stride[u];
    const sv = stride[v];
    const hiIsU = hi === u;
    for (let q = 0; q < ns; q += 1) {
      const c = supA[q];
      const f = own[o + c];
      const base = c * stride[lo];
      const share = c * C;
      for (let x = 0; x < C; x += 1) {
        const xo = base + x * su;
        const at = x * C;
        for (let y = 0; y < C; y += 1) X[at + y] += f * Fm[share + (hiIsU ? x : y)] * W[xo + y * sv];
      }
    }
    contracted.set(key, X);
    return X;
  };
  const releaseContractions = () => {
    for (const X of contracted.values()) pool.push(X);
    contracted.clear();
  };
  /** y[a] += f * Rp[a] * sum_b X[(p, o) ordered](a, b) * own_o[b] * Ro[b], into the current target. */
  const apply = (X, p, o, rowO, f, Rp, Ro) => {
    const ns = supportOf(own, rowO * C, C, supA);
    const xo = rowO * C;
    const y = tg.v;
    const yo = tg.vo;
    if (p < o) {
      for (let a = 0; a < C; a += 1) {
        let v = 0;
        const at = a * C;
        for (let q = 0; q < ns; q += 1) {
          const b = supA[q];
          v += own[xo + b] * (Ro === null ? 1 : Ro[b]) * X[at + b];
        }
        y[yo + a] += f * (Rp === null ? 1 : Rp[a]) * v;
      }
    } else {
      for (let q = 0; q < ns; q += 1) {
        const b = supA[q];
        const g = f * own[xo + b] * (Ro === null ? 1 : Ro[b]);
        const at = b * C;
        if (Rp === null) for (let a = 0; a < C; a += 1) y[yo + a] += g * X[at + a];
        else for (let a = 0; a < C; a += 1) y[yo + a] += g * Rp[a] * X[at + a];
      }
    }
  };
  /** As apply, with a share matrix: y[a] += f * sum_b X(a, b) * share(a, b) * own_o[b]; share = F[lo][hi] (or 1 - F). */
  const applyShare = (X, p, o, rowO, f, Fm, complement) => {
    const ns = supportOf(own, rowO * C, C, supA);
    const xo = rowO * C;
    const y = tg.v;
    const yo = tg.vo;
    if (p < o) {
      for (let a = 0; a < C; a += 1) {
        let v = 0;
        const at = a * C;
        for (let q = 0; q < ns; q += 1) {
          const b = supA[q];
          const sh = complement ? 1 - Fm[at + b] : Fm[at + b];
          v += own[xo + b] * sh * X[at + b];
        }
        y[yo + a] += f * v;
      }
    } else {
      for (let q = 0; q < ns; q += 1) {
        const b = supA[q];
        const g = f * own[xo + b];
        const at = b * C;
        for (let a = 0; a < C; a += 1) {
          const sh = complement ? 1 - Fm[at + a] : Fm[at + a];
          y[yo + a] += g * sh * X[at + a];
        }
      }
    }
  };
  const pairTensor = (x, y) => (x === 0 && y === 1 ? 'Q01' : x === 0 && y === 2 ? 'Q02' : 'Q12');

  // ---- weights of a seat at a point: the other seats' reach (rows `lasts`)
  /** Into the current target: f times the weight of `seat` holding each class at a point with rows `lasts`. */
  function weightInto(seat, lasts, f) {
    if (mode === 'independent') {
      let q = 1;
      for (let j = 0; j < n; j += 1) if (j !== seat) q *= mass[lasts[j]];
      tg.s[tg.so] += f * q;
      return;
    }
    if (mode === 'joint2') {
      const o = 1 - seat;
      const M = seat === 0 ? shared.weight2.lo : shared.weight2.hi;
      const ns = supportOf(own, lasts[o] * C, C, supA);
      axpyRows(tg.v, tg.vo, C, M, 0, own, lasts[o] * C, supA, ns, f);
      return;
    }
    const others = [0, 1, 2].filter((s) => s !== seat);
    const z = others[1];
    const X = contract('W', z, lasts[z], null, '');
    apply(X, seat, others[0], lasts[others[0]], f, null, null);
  }

  function foldsAndForced() {
    if (shared.icm !== null) return; // ICM: the end states write every folded seat's value (DESIGN §13.4.1)
    for (const p of preparedNodes) {
      if (p.foldAt < 0) continue;
      target({ type: DEST_EDGE, idx: p.foldAt });
      weightInto(p.seat, p.lasts, -p.foldPay);
    }
    for (const f of preparedForced) {
      target(f.dest);
      weightInto(f.seat, f.lasts, -f.pay);
      settle();
    }
  }

  // ---- the flop ends of two seats by an additive table (the calibration tool's only, the product is v1's; eqr-offset.js, DESIGN §14.5.2). Their shares are taken by themselves, before a pot, a debit or a
  // folded seat's reach is multiplied in: a class whose share is below nothing gives the pot up. Both seats' values are of the same reaches, so the rule
  // reads what is there. `floorStats`: what of this pass came to such an end, and at how much of it a class gave up.
  const floorStats = shared.floorOf === null ? null : new Float64Array(2);
  const wonOf = floorStats === null ? null : [new Float64Array(C), new Float64Array(C)];
  const metOf = floorStats === null ? null : [new Float64Array(C), new Float64Array(C)];
  /**
   * The two seats' part of the pot at such an end into `wonOf`, by class (what it wins of the weight it meets, which is in `metOf`): `W` the weight of each deal
   * (lower seat first; null where the rows hold the weights), `rows`, `at` the two reaches. `weigh` is what the end's mass is worth in this pass.
   */
  function floorEnd(p, W, rows, at, weigh) {
    let near = false;
    let all = 0;
    for (const i of [0, 1]) for (let c = 0; c < C; c += 1) if (metOf[i][c] > 0 && wonOf[i][c] < NEAR_FLOOR * metOf[i][c]) near = true;
    for (let c = 0; c < C; c += 1) all += rows[at[0] + c] * metOf[0][c];
    floorStats[0] += weigh * all;
    if (!near) return;
    const { offsets, first } = shared.floorOf(p.flop);
    const { shares, marks, floor } = offsetShares({ classes: C, W, E: model.pairE, reach: at.map((o) => rows.subarray(o, o + C)), offsets, first });
    if (!marks.some((row) => row.includes(1))) return;
    for (const i of [0, 1]) for (let c = 0; c < C; c += 1) wonOf[i][c] = shares[i][c] * metOf[i][c];
    floorStats[1] += weigh * all * floor;
  }

  // ---- end states
  function termIndependent(p) {
    const { inSeats, k, rowsOf } = p;
    let q = 1;
    for (const s of p.folded) q *= mass[rowsOf[s]];
    if (q === 0) return;
    if (k === 1) {
      target(p.dests[0]);
      tg.s[tg.so] += q * (p.main + p.solo[0] - p.debits[inSeats[0]]);
      settle();
      return;
    }
    if (k === 2) {
      const [lo, hi] = inSeats;
      const M = p.kind === 'flop' ? shared.flopPair(p.flop) : shared.allInPair();
      const rLo = rowsOf[lo];
      const rHi = rowsOf[hi];
      if (p.kind === 'flop' && floorStats !== null) {
        for (const [i, r, m] of [[0, rHi, M.lo], [1, rLo, M.hi]]) {
          wonOf[i].fill(0);
          metOf[i].fill(mass[r]);
          if (mass[r] !== 0) axpyRows(wonOf[i], 0, C, m, 0, wv, r * C, supA, supportOf(wv, r * C, C, supA), 1);
          for (let c = 0; c < C; c += 1) wonOf[i][c] = mu[c] === 0 ? 0 : wonOf[i][c] / mu[c]; // (the matrices hold the own class's marginal)
        }
        floorEnd(p, null, wv, [rLo * C, rHi * C], q);
        for (const [i, r] of [[0, rHi], [1, rLo]]) {
          target(p.dests[i]);
          if (mass[r] !== 0) {
            for (let c = 0; c < C; c += 1) tg.v[tg.vo + c] += q * p.main * mu[c] * wonOf[i][c];
            tg.s[tg.so] += q * (p.solo[i] - p.debits[inSeats[i]]) * mass[r];
          }
          settle();
        }
        return;
      }
      // the lower seat
      target(p.dests[0]);
      if (mass[rHi] !== 0) {
        const ns = supportOf(wv, rHi * C, C, supA);
        axpyRows(tg.v, tg.vo, C, M.lo, 0, wv, rHi * C, supA, ns, q * p.main);
        tg.s[tg.so] += q * (p.solo[0] - p.debits[lo]) * mass[rHi];
      }
      settle();
      target(p.dests[1]);
      if (mass[rLo] !== 0) {
        const ns = supportOf(wv, rLo * C, C, supA);
        axpyRows(tg.v, tg.vo, C, M.hi, 0, wv, rLo * C, supA, ns, q * p.main);
        tg.s[tg.so] += q * (p.solo[1] - p.debits[hi]) * mass[rLo];
      }
      settle();
      return;
    }
    if (shared.exact || F === null) threeExact(p, q);
    else threeLowrank(p, q);
  }

  /** The share of in-seat position i (class a) against the other two (classes x at position j, y at position l). */
  function exactShare(p, i, j, l, a, x, y) {
    const Ss = shared.Ssym;
    const Q = model.Q;
    const cls = [0, 0, 0];
    cls[i] = a; cls[j] = x; cls[l] = y;
    let v = 0;
    if (p.main !== 0) {
      const si = Ss[(cls[i] * C + cls[j]) * C + cls[l]];
      const sj = Ss[(cls[j] * C + cls[i]) * C + cls[l]];
      const sl = Ss[(cls[l] * C + cls[i]) * C + cls[j]];
      if (p.R === null) v += p.main * ((2 * si + 1 - sj - sl) / 3);
      else v += p.main * ((2 / 3) * p.R[i][a] * si + 1 / 3 - (1 / 3) * p.R[j][x] * sj - (1 / 3) * p.R[l][y] * sl);
    }
    for (const pot of p.pairs) {
      const pi = pot.seats.indexOf(p.inSeats[i]);
      if (pi < 0) continue;
      const other = pot.seats[1 - pi];
      const oi = p.inSeats.indexOf(other);
      const third = 3 - i - oi;
      const qa = Q[(cls[i] * C + cls[oi]) * C + cls[third]];
      const qb = Q[(cls[oi] * C + cls[i]) * C + cls[third]];
      v += pot.size * ((1 + qa - qb) / 2);
    }
    return v;
  }

  function threeExact(p, q) {
    const { inSeats, rowsOf } = p;
    for (let i = 0; i < 3; i += 1) {
      const j = (i + 1) % 3;
      const l = (i + 2) % 3;
      const rj = rowsOf[inSeats[j]];
      const rl = rowsOf[inSeats[l]];
      target(p.dests[i]);
      if (mass[rj] !== 0 && mass[rl] !== 0) {
        const nj = supportOf(wv, rj * C, C, supA);
        const nl = supportOf(wv, rl * C, C, supB);
        for (let a = 0; a < C; a += 1) {
          if (mu[a] === 0) continue;
          let v = 0;
          for (let x = 0; x < nj; x += 1) {
            const cx = supA[x];
            const wx = wv[rj * C + cx];
            for (let y = 0; y < nl; y += 1) {
              const cy = supB[y];
              v += wx * wv[rl * C + cy] * exactShare(p, i, j, l, a, cx, cy);
            }
          }
          tg.v[tg.vo + a] += mu[a] * q * v;
        }
        tg.s[tg.so] += q * (p.solo[i] - p.debits[inSeats[i]]) * mass[rj] * mass[rl];
      }
      settle();
    }
  }

  function threeLowrank(p, q) {
    const { inSeats, rowsOf } = p;
    const { lam, sig } = F;
    for (let i = 0; i < 3; i += 1) {
      const j = (i + 1) % 3;
      const l = (i + 2) % 3;
      const si = inSeats[i];
      const rj = rowsOf[inSeats[j]];
      const rl = rowsOf[inSeats[l]];
      if (mass[rj] === 0 || mass[rl] === 0) { target(p.dests[i]); settle(); continue; }
      const dest = p.dests[i];
      const destRow = p.t.lasts[si] < 0 ? -1 : rowsOf[si];
      // the main pot
      if (p.main !== 0) {
        const Yj = projection(0, inSeats[j], rj);
        const Yl = projection(0, inSeats[l], rl);
        const Ri = p.R === null ? null : p.R[i];
        target(dest);
        const g = (2 / 3) * q * p.main;
        for (let a = 0; a < C; a += 1) {
          if (mu[a] === 0) continue;
          const ao = a * r;
          tg.v[tg.vo + a] += g * mu[a] * (Ri === null ? 1 : Ri[a]) * dot3(lam, ao, Yj, ao, Yl, ao, r);
        }
        tg.s[tg.so] += (1 / 3) * q * p.main * mass[rj] * mass[rl];
        settle();
        // the other seats' shares, as functions of this seat's class: S(x|a,y) for x at j (partner l), and at l
        const h0 = -(1 / 3) * q * p.main;
        const slot = cross(0, si, destRow, dest);
        for (const [rx, Yo, Rx] of [[rj, Yl, p.R === null ? null : p.R[j]], [rl, Yj, p.R === null ? null : p.R[l]]]) {
          const ns = supportOf(wv, rx * C, C, supA);
          for (let t2 = 0; t2 < ns; t2 += 1) {
            const b = supA[t2];
            const y = h0 * wv[rx * C + b] * (Rx === null ? 1 : Rx[b]);
            slot.hit[b] = 1;
            const bo = b * r;
            for (let h = 0; h < r; h += 1) slot.Z[bo + h] += y * lam[bo + h] * Yo[bo + h];
          }
        }
      }
      // pots of two seats with this seat: (1 + Q(a,b|c) - Q(b,a|c)) / 2, b the other seat of the pot, c the third
      for (const pot of p.pairs) {
        const pi = pot.seats.indexOf(si);
        if (pi < 0) continue;
        const other = pot.seats[1 - pi];
        const oi = inSeats.indexOf(other);
        const third = 3 - i - oi;
        const ro = rowsOf[other];
        const rt = rowsOf[inSeats[third]];
        const Po = projection(1, other, ro);
        const Qt = projection(2, inSeats[third], rt);
        target(dest);
        const g = 0.5 * q * pot.size;
        for (let a = 0; a < C; a += 1) {
          if (mu[a] === 0) continue;
          const ao = a * r;
          tg.v[tg.vo + a] += g * mu[a] * dot3(sig, ao, Po, ao, Qt, ao, r);
        }
        tg.s[tg.so] += g * mass[ro] * mass[rt];
        settle();
        const slot = cross(1, si, destRow, dest);
        const ns = supportOf(wv, ro * C, C, supA);
        for (let t2 = 0; t2 < ns; t2 += 1) {
          const b = supA[t2];
          const y = -g * wv[ro * C + b];
          slot.hit[b] = 1;
          const bo = b * r;
          for (let h = 0; h < r; h += 1) slot.Z[bo + h] += y * sig[bo + h] * Qt[bo + h];
        }
      }
      target(dest);
      tg.s[tg.so] += q * (p.solo[i] - p.debits[si]) * mass[rj] * mass[rl];
      settle();
    }
  }

  function termJoint2(p) {
    const { inSeats, rowsOf } = p;
    if (p.k === 1) {
      target(p.dests[0]);
      weightInto(inSeats[0], rowsOf, p.main + p.solo[0] - p.debits[inSeats[0]]);
      settle();
      return;
    }
    const M = p.kind === 'flop' ? shared.flopPair(p.flop) : shared.allInPair();
    const W2 = shared.weight2;
    if (p.kind === 'flop' && floorStats !== null) {
      const at = inSeats.map((seat) => rowsOf[seat] * C);
      for (const i of [0, 1]) {
        const ns = supportOf(own, at[1 - i], C, supA);
        for (const [into, from] of [[wonOf[i], i === 0 ? M.lo : M.hi], [metOf[i], i === 0 ? W2.lo : W2.hi]]) { into.fill(0); axpyRows(into, 0, C, from, 0, own, at[1 - i], supA, ns, 1); }
      }
      floorEnd(p, model.pairW, own, at, 1);
      for (const i of [0, 1]) {
        target(p.dests[i]);
        for (let c = 0; c < C; c += 1) tg.v[tg.vo + c] += p.main * wonOf[i][c] + (p.solo[i] - p.debits[inSeats[i]]) * metOf[i][c];
        settle();
      }
      return;
    }
    for (let i = 0; i < 2; i += 1) {
      const o = rowsOf[inSeats[1 - i]];
      target(p.dests[i]);
      const ns = supportOf(own, o * C, C, supA);
      axpyRows(tg.v, tg.vo, C, i === 0 ? M.lo : M.hi, 0, own, o * C, supA, ns, p.main);
      axpyRows(tg.v, tg.vo, C, i === 0 ? W2.lo : W2.hi, 0, own, o * C, supA, ns, p.solo[i] - p.debits[inSeats[i]]);
      settle();
    }
  }

  function termJoint3(p) {
    const { inSeats, rowsOf } = p;
    if (p.k === 1) {
      target(p.dests[0]);
      weightInto(inSeats[0], rowsOf, p.main + p.solo[0] - p.debits[inSeats[0]]);
      settle();
      return;
    }
    if (p.k === 2) {
      const [lo, hi] = inSeats;
      const z = p.folded[0];
      const XW = contract('W', z, rowsOf[z], null, '');
      if (p.kind === 'flop') {
        const Fm = shared.flopShare3(p.flop);
        if (floorStats !== null) {
          const at = inSeats.map((seat) => rowsOf[seat] * C);
          for (const i of [0, 1]) { wonOf[i].fill(0); metOf[i].fill(0); }
          for (let a = 0; a < C; a += 1) {
            for (let b = 0; b < C; b += 1) {
              const w = XW[a * C + b];
              const share = Fm[a * C + b];
              wonOf[0][a] += w * share * own[at[1] + b];
              metOf[0][a] += w * own[at[1] + b];
              wonOf[1][b] += w * (1 - share) * own[at[0] + a];
              metOf[1][b] += w * own[at[0] + a];
            }
          }
          floorEnd(p, XW, own, at, 1);
          for (const i of [0, 1]) {
            target(p.dests[i]);
            for (let c = 0; c < C; c += 1) tg.v[tg.vo + c] += p.main * wonOf[i][c] + (p.solo[i] - p.debits[inSeats[i]]) * metOf[i][c];
            settle();
          }
          return;
        }
        target(p.dests[0]);
        applyShare(XW, lo, hi, rowsOf[hi], p.main, Fm, false);
        apply(XW, lo, hi, rowsOf[hi], p.solo[0] - p.debits[lo], null, null);
        settle();
        target(p.dests[1]);
        applyShare(XW, hi, lo, rowsOf[lo], p.main, Fm, true);
        apply(XW, hi, lo, rowsOf[lo], p.solo[1] - p.debits[hi], null, null);
        settle();
        return;
      }
      const XQ = contract(pairTensor(lo, hi), z, rowsOf[z], null, '');
      target(p.dests[0]);
      apply(XQ, lo, hi, rowsOf[hi], p.main, null, null);
      apply(XW, lo, hi, rowsOf[hi], p.solo[0] - p.debits[lo], null, null);
      settle();
      target(p.dests[1]);
      apply(XW, hi, lo, rowsOf[lo], p.main + p.solo[1] - p.debits[hi], null, null);
      apply(XQ, hi, lo, rowsOf[lo], -p.main, null, null);
      settle();
      return;
    }
    for (let i = 0; i < 3; i += 1) {
      const si = inSeats[i];
      const others = [0, 1, 2].filter((s) => s !== si);
      const [o1, z] = others; // contract over the higher other seat, apply over the lower
      const XW = contract('W', z, rowsOf[z], null, '');
      target(p.dests[i]);
      if (p.kind === 'flop' && p.R !== null) {
        const Rs = p.R; // by in-seat position = seat here (three seats in the pot)
        const rk = `${p.flop.potType}:${p.flop.band}:${p.flop.rels[z]}`;
        apply(contract(`S${si}`, z, rowsOf[z], null, ''), si, o1, rowsOf[o1], (2 / 3) * p.main, Rs[si], null);
        apply(XW, si, o1, rowsOf[o1], (1 / 3) * p.main, null, null);
        apply(contract(`S${o1}`, z, rowsOf[z], null, ''), si, o1, rowsOf[o1], -(1 / 3) * p.main, null, Rs[o1]);
        apply(contract(`S${z}`, z, rowsOf[z], Rs[z], rk), si, o1, rowsOf[o1], -(1 / 3) * p.main, null, null);
      } else if (p.main !== 0) {
        apply(contract(`S${si}`, z, rowsOf[z], null, ''), si, o1, rowsOf[o1], p.main, null, null);
      }
      for (const pot of p.pairs) {
        if (!pot.seats.includes(si)) continue;
        const [x, y] = pot.seats;
        const third = 3 - x - y;
        const name = pairTensor(x, y);
        // the pair tensor contracted over the third seat, applied over the other seat of the pot
        const XQ = contract(name, third, rowsOf[third], null, '');
        const XW3 = contract('W', third, rowsOf[third], null, '');
        const other = si === x ? y : x;
        if (si === x) apply(XQ, si, other, rowsOf[other], pot.size, null, null);
        else {
          apply(XW3, si, other, rowsOf[other], pot.size, null, null);
          apply(XQ, si, other, rowsOf[other], -pot.size, null, null);
        }
      }
      apply(XW, si, o1, rowsOf[o1], p.solo[i] - p.debits[si], null, null);
      settle();
    }
  }

  // ---- ICM end states (kernel-icm.js); clipStats: the three-seat flop ends' mass, clipped mass and correction of
  // the last pass (DESIGN §13.4.6); a chip part has none, so it allocates what B2a's did
  const clipStats = shared.icm === null ? null : new Float64Array(3);
  const icmTerms = shared.icm === null ? null : createIcmTerms({
    shared, C, n, mode, mu, own, wv, mass, tg, target, settle, supA, supB, supportOf, axpyRows, dot3, clipStats,
    projection, cross, contract, apply, applyShare, contractShare, weightInto,
  });

  function leaves() {
    T.fill(0);
    Ts.fill(0);
    out.fill(0);
    B.fill(0); // the best response's excess: units add theirs (addSlots) before measure() reads them
    outB.fill(0);
    projGen += 1;
    if (clipStats !== null) clipStats.fill(0);
    if (floorStats !== null) floorStats.fill(0);
    foldsAndForced();
    const term = icmTerms !== null ? icmTerms.term : mode === 'independent' ? termIndependent : mode === 'joint2' ? termJoint2 : termJoint3;
    for (const p of preparedTerms) term(p);
    if (F !== null) flushAllCross();
    releaseContractions();
  }

  /** Bring a vector slot of a unit's reply into this (root) part: T and Ts of an edge, or a root vector. */
  function addSlots(u, slots, slotsB) {
    const target2 = tree.units[u];
    let at = 0;
    for (const slot of target2.outside) {
      if (slot.kind === SLOT_EDGE) {
        const le = localOf[slot.dest];
        if (le < 0) throw internal(`unit ${u} writes to edge ${slot.dest}, which is not the root part's`);
        for (let c = 0; c < C; c += 1) T[le * C + c] += slots[at + c];
        Ts[le] += slots[at + C];
        if (slotsB !== null) for (let c = 0; c < C; c += 1) B[le * C + c] += slotsB[at + c];
        at += VEC;
      } else if (slot.kind === SLOT_ROOT_VECTOR) {
        const o = slotOfRootVector[slot.dest];
        for (let c = 0; c <= C; c += 1) out[o + c] += slots[at + c];
        if (slotsB !== null) for (let c = 0; c <= C; c += 1) outB[o + c] += slotsB[at + c];
        at += VEC;
      } else {
        out[slotOfRootScalar[slot.dest]] += slots[at];
        at += 1;
      }
    }
    if (at !== slots.length) throw internal(`unit ${u} replied ${slots.length} numbers for ${at} slots`);
  }

  /** Ts of an edge into its T (times the marginal). */
  const settleEdge = (le) => {
    const s = Ts[le];
    if (s === 0) return;
    const o = le * C;
    for (let c = 0; c < C; c += 1) T[o + c] += mu[c] * s;
    Ts[le] = 0;
  };

  /** The value of a node's prev destination gets v[c]; the vector target of `dest`. */
  const destVector = (dest) => (dest.type === DEST_EDGE ? [T, dest.idx * C, B, dest.idx * C] : [out, dest.idx, outB, dest.idx]);

  function update(t) {
    const wp = (t * Math.sqrt(t)) / (t * Math.sqrt(t) + 1);
    const decay = ((t - 1) * (t - 1)) / (t * t);
    for (let k = preparedNodes.length - 1; k >= 0; k -= 1) {
      const p = preparedNodes[k];
      const { A, le0 } = p;
      for (let i = 0; i < A; i += 1) settleEdge(le0 + i);
      const [pv, po] = destVector(p.prevDest);
      const ownO = p.prevRow * C;
      const e0 = le0 * C;
      for (let c = 0; c < C; c += 1) {
        let v = 0;
        for (let i = 0; i < A; i += 1) v += sigma[e0 + i * C + c] * T[e0 + i * C + c];
        pv[po + c] += v;
        const ownReach = own[ownO + c];
        let pos = 0;
        for (let i = 0; i < A; i += 1) {
          const x = e0 + i * C + c;
          const r0 = R[x];
          const r1 = r0 * (r0 > 0 ? wp : 0.5) + (T[x] - v);
          R[x] = r1;
          S[x] = S[x] * decay + ownReach * sigma[x];
          if (r1 > 0) pos += r1;
        }
        if (pos > 0) for (let i = 0; i < A; i += 1) { const x = e0 + i * C + c; sigma[x] = R[x] > 0 ? R[x] / pos : 0; } else for (let i = 0; i < A; i += 1) sigma[e0 + i * C + c] = 1 / A;
      }
    }
  }

  /** The average strategy of the part's edges from the strategy sums (uniform where they are all 0). */
  function refreshAverage() {
    for (const p of preparedNodes) {
      const e0 = p.le0 * C;
      for (let c = 0; c < C; c += 1) {
        let total = 0;
        for (let i = 0; i < p.A; i += 1) total += S[e0 + i * C + c];
        if (total > 0) for (let i = 0; i < p.A; i += 1) average[e0 + i * C + c] = S[e0 + i * C + c] / total;
        else for (let i = 0; i < p.A; i += 1) average[e0 + i * C + c] = 1 / p.A;
      }
    }
  }

  /** The cfMass of node p (into `into` at `io`): the weight of each class times the others' reach. */
  function cfMassOf(p, into, io) {
    if (mode === 'independent') {
      let q = 1;
      for (let j = 0; j < n; j += 1) if (j !== p.seat) q *= mass[p.lasts[j]];
      for (let c = 0; c < C; c += 1) into[io + c] = mu[c] * q;
      return;
    }
    tg.v = into; tg.vo = io; tg.s = tmpS; tg.so = 0;
    into.fill(0, io, io + C);
    weightInto(p.seat, p.lasts, 1);
  }

  function measure(bb) {
    const o = nodeOutputs;
    for (let k = preparedNodes.length - 1; k >= 0; k -= 1) {
      const p = preparedNodes[k];
      const { A, le0 } = p;
      for (let i = 0; i < A; i += 1) settleEdge(le0 + i);
      const [pv, po, pb, pbo] = destVector(p.prevDest);
      const e0 = le0 * C;
      const ownO = p.prevRow * C;
      for (let c = 0; c < C; c += 1) {
        let v = 0;
        let best = -Infinity;
        for (let i = 0; i < A; i += 1) {
          const x = e0 + i * C + c;
          v += average[x] * T[x];
          const y = T[x] + B[x];
          if (y > best) best = y;
        }
        pv[po + c] += v;
        pb[pbo + c] += best - v;
        o.classValue[k * C + c] = v / bb;
        o.ownReach[k * C + c] = own[ownO + c];
      }
      cfMassOf(p, o.cfMass, k * C);
    }
    releaseContractions();
  }

  /** The counts that size this part's typed arrays (footprint.js partBytes); the caches as they stand. */
  const footprint = () => ({
    edges: tree.edges,
    n,
    L,
    rows,
    nodes: preparedNodes.length,
    vec: vecSlots,
    scalars: scalarSlots,
    independent: mode === 'independent',
    proj: projCache.size,
    cross: crossCache.size,
    pool: pool.length + contracted.size,
    ...(floorStats === null ? {} : { floor: true }),
    // (ICM) the numbers of the end states' V - B rows (C-independent); the pass's scratch is sized by C and the seats
    ...(icmTerms === null ? {} : { icm: { coef: preparedTerms.reduce((x, p) => x + p.icm.coef.length, 0) } }),
  });
  /** The bytes of every typed array this part holds, by their own lengths. */
  const bytes = () => {
    let b = 0;
    for (const x of [localOf, inputRow, slotOfRootVector, slotOfRootScalar, R, S, sigma, average, own, mass, T, Ts, B, out, outB,
      nodeOutputs.ownReach, nodeOutputs.cfMass, nodeOutputs.classValue, supA, supB, tmpV, tmpS, tmpB]) b += x.byteLength;
    if (icmTerms !== null) b += clipStats.byteLength + icmTerms.scratchBytes() + preparedTerms.reduce((x, p) => x + p.icm.coef.byteLength, 0);
    if (floorStats !== null) b += floorStats.byteLength + 4 * C * 8;
    if (wv !== own) b += wv.byteLength;
    for (const slot of projCache.values()) b += slot.Y.byteLength;
    for (const slot of crossCache.values()) b += slot.Z.byteLength + slot.hit.byteLength;
    for (const X of pool) b += X.byteLength;
    for (const X of contracted.values()) b += X.byteLength;
    return b;
  };

  return {
    unitIndex, isRoot, L, I, edgeList, nodeList, preparedNodes, outSize, usage,
    R, S, sigma, average, own, mass, T, Ts, B, out, outB, nodeOutputs,
    forward, inputsFor, leaves, update, refreshAverage, measure, addSlots, footprint, bytes, clipStats, floorStats,
    // (tests, O16) the ICM contraction of a two-seat flop end after a fold, with its cache
    contractShare,
  };
}
