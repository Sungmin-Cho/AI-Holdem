// What an ICM solve prepares before its first iteration (#498 PR-B2b, DESIGN §13.4.3, §13.4.6, §13.5), pure:
//
//   the roles of a three-seat outcome   which family approximates the probability of each weak ordering (and of each
//                                       winner set), with which seat as the owner class of the family's matrices
//   the family matrices                 read from P2's ordering rows ({ probs, scale }), and their decomposition
//                                       (LOWRANK_ICM_VERSION 1): A1 x>y>z, A2 x>y=z, A3 x=y>z (not symmetric:
//                                       topSingular), A4 x=y=z and T1 x alone first (symmetric: topEigen)
//   the clipping lists                  the cells of a three-seat flop end whose additive realized share (EQR) is below
//                                       0 for some seat, with the correction to the clipped and renormalized share
//
// Positions 0, 1, 2 are the seats in the pot in seat order. A family's matrix of owner class a is laid out as the chip
// families of lowrank.js: left factor L[(x * C + a) * r + h], right factor R[(x * C + a) * r + h], values
// vals[a * r + h] (sigma, or lambda of a symmetric family whose single factor U is both).
import { WEAK_ORDERINGS } from '../pushfold/allin-format.js';
import { endState } from './endstate.js';
import { decompose, topEigen, topSingular } from './lowrank.js';
import { internal, invalid } from './errors.js';
import { LOWRANK_ICM_VERSION } from './versions.js';

export const ORDERINGS = WEAK_ORDERINGS.length;
// the most cells of one clipping list (DESIGN §13.4.6): a list longer than this ends the preparation
export const CLIP_CELLS_MAX = 4096;
// a list cell: the classes of positions 0, 1, 2 and the corrections of the three shares
export const CLIP_WIDTH = 6;
export const FAMILIES = Object.freeze(['A1', 'A2', 'A3', 'A4', 'T1']);
const SYMMETRIC = Object.freeze({ A1: false, A2: false, A3: false, A4: true, T1: true });

const orderingOf = (ranks) => WEAK_ORDERINGS.findIndex((w) => w.every((r, i) => r === ranks[i]));
const STRICT = orderingOf([0, 1, 2]);
const TOP_ALONE_TIED = orderingOf([0, 1, 1]);
const TIED_ABOVE = orderingOf([0, 0, 1]);
const ALL_TIED = orderingOf([0, 0, 0]);
// the orderings in which position 0 is first alone (T1)
const FIRST_ALONE = Object.freeze(WEAK_ORDERINGS.map((r, o) => (r[0] < r[1] && r[0] < r[2] ? o : -1)).filter((o) => o >= 0));

/**
 * The terms of a weak ordering of positions 0..2 (ranks, 0 best): [{ family, owner, row, col, weight }]. The owner is
 * the role compared with both other seats; a role that names two or three seats (tied seats) averages the terms of each
 * (DESIGN §13.4.3: the owner is chosen by role, never by seat number).
 */
function termsOfRanks(ranks) {
  const positions = [0, 1, 2];
  const distinct = new Set(ranks).size;
  if (distinct === 3) {
    const [x, y, z] = [...positions].sort((i, j) => ranks[i] - ranks[j]);
    return [{ family: 'A1', owner: y, row: x, col: z, weight: 1 }];
  }
  if (distinct === 1) {
    return [0, 1, 2].map((owner) => {
      const [row, col] = positions.filter((i) => i !== owner);
      return { family: 'A4', owner, row, col, weight: 1 / 3 };
    });
  }
  const alone = positions.find((i) => ranks.filter((r) => r === ranks[i]).length === 1);
  const [t1, t2] = positions.filter((i) => i !== alone);
  if (ranks[alone] < ranks[t1]) {
    return [{ family: 'A2', owner: t1, row: alone, col: t2, weight: 0.5 }, { family: 'A2', owner: t2, row: alone, col: t1, weight: 0.5 }];
  }
  return [{ family: 'A3', owner: t1, row: t2, col: alone, weight: 0.5 }, { family: 'A3', owner: t2, row: t1, col: alone, weight: 0.5 }];
}

const freezeTerms = (terms) => Object.freeze(terms.map((t) => Object.freeze(t)));
/** The terms of every weak ordering, in WEAK_ORDERINGS order. */
export const ORDERING_TERMS = Object.freeze(WEAK_ORDERINGS.map((ranks) => freezeTerms(termsOfRanks(ranks))));

/**
 * The winner sets of a three-seat showdown (seven), each with the orderings it gathers and its terms: one seat first
 * alone (T1, owner the winner), two tied first (A3's terms), three tied (A4's). In the order of their first ordering.
 */
export const WINNER_GROUPS = Object.freeze((() => {
  const groups = new Map();
  WEAK_ORDERINGS.forEach((ranks, o) => {
    const key = [0, 1, 2].filter((i) => ranks[i] === 0).join('');
    if (!groups.has(key)) groups.set(key, { winners: key.split('').map(Number), orderings: [] });
    groups.get(key).orderings.push(o);
  });
  return [...groups.values()].map(({ winners, orderings }) => {
    let terms;
    if (winners.length === 1) {
      const [row, col] = [0, 1, 2].filter((i) => i !== winners[0]);
      terms = [{ family: 'T1', owner: winners[0], row, col, weight: 1 }];
    } else terms = termsOfRanks([0, 1, 2].map((i) => (winners.includes(i) ? 0 : 1)));
    return Object.freeze({ winners: Object.freeze(winners), orderings: Object.freeze(orderings), terms: freezeTerms(terms) });
  });
})());

/** P(ordering o) of the cell (a, b, c) of P2's rows, as pf-indep.js reads it. */
const rowProb = (rows, C, a, b, c, o) => {
  const cell = (a * C + b) * C + c;
  return rows.probs[cell * ORDERINGS + o] * rows.scale[cell];
};

/** The entry of a family's matrix of owner class `owner` at (row class, col class), from P2's ordering rows. */
export function familyEntry(rows, C, family, owner, row, col) {
  if (family === 'A1') return rowProb(rows, C, row, owner, col, STRICT);
  if (family === 'A2') return rowProb(rows, C, row, owner, col, TOP_ALONE_TIED);
  if (family === 'A3') return rowProb(rows, C, owner, row, col, TIED_ABOVE);
  if (family === 'A4') return 0.5 * (rowProb(rows, C, owner, row, col, ALL_TIED) + rowProb(rows, C, owner, col, row, ALL_TIED));
  if (family === 'T1') {
    let x = 0;
    let y = 0;
    for (const o of FIRST_ALONE) {
      x += rowProb(rows, C, owner, row, col, o);
      y += rowProb(rows, C, owner, col, row, o);
    }
    return 0.5 * (x + y);
  }
  throw internal(`no family ${family}`);
}

/** Which kinds of three-seat end states a tree has: { flop3, allin3 }. */
export function icmEndsOf(tree) {
  let flop3 = false;
  let allin3 = false;
  for (const t of tree.terminals) {
    if (t.inSeats.length !== 3) continue;
    if (t.kind === 'flop') flop3 = true;
    else allin3 = true;
  }
  return { flop3, allin3 };
}

/**
 * The decomposition of an ICM solve of the independent-seats model (DESIGN §13.5): the S family of the chip solve for
 * the three-seat flop ends (`S`), and the five ordering families from the ordering rows (`orders`). Returns the factors
 * in lowrank.js's form ({ version, r, classes, U, lam, P: null, Qr: null, sig: null }) with `icm`: { version, mats
 * [A1 L, A1 R, A2 L, A2 R, A3 L, A3 R, A4 U, T1 U], vals [A1, A2, A3 sigma; A4, T1 lambda] } (null without orders).
 */
export function decomposeIcm(model, rows, {
  rank, S = false, orders = false, shared = false, owners = null,
}) {
  if (model.kind !== 'independent') throw internal('only the independent-seats model is decomposed');
  const C = model.classes;
  const r = rank;
  const chip = S ? decompose(model, { rank, families: { S: true, Q: false }, owners, shared }) : null;
  if (!orders) {
    return {
      version: chip?.version ?? null, r, classes: C, owners: chip?.owners ?? [0, C], U: chip?.U ?? null, lam: chip?.lam ?? null, P: null, Qr: null, sig: null, icm: null,
    };
  }
  if (rows === null || rows === undefined) throw internal('an ICM decomposition reads the ordering rows');
  if (rows.probs.length !== C * C * C * ORDERINGS || rows.scale.length !== C * C * C) throw invalid('the ordering rows have another size');
  if (!Number.isInteger(rank) || rank < 1 || rank > C) throw invalid(`the decomposition rank is 1 to ${C}`);
  const [from, to] = owners === null ? [0, C] : owners;
  const active = [];
  for (let c = 0; c < C; c += 1) if (model.m[c] > 0) active.push(c);
  const n = active.length;
  const root = active.map((c) => Math.sqrt(model.m[c]));
  const alloc = shared ? (length) => new Float64Array(new SharedArrayBuffer(length * 8)) : (length) => new Float64Array(length);
  const mats = [];
  const vals = [];
  for (const family of FAMILIES) {
    if (SYMMETRIC[family]) mats.push(alloc(C * C * r));
    else mats.push(alloc(C * C * r), alloc(C * C * r));
    vals.push(alloc(C * r));
  }
  const A = new Float64Array(n * n);
  const keep = Math.min(r, n);
  for (let a = from; a < to; a += 1) {
    if (!(model.m[a] > 0)) continue;
    let at = 0;
    FAMILIES.forEach((family, f) => {
      for (let i = 0; i < n; i += 1) {
        for (let j = 0; j < n; j += 1) A[i * n + j] = familyEntry(rows, C, family, a, active[i], active[j]) * root[i] * root[j];
      }
      if (SYMMETRIC[family]) {
        const U = mats[at];
        at += 1;
        const { lambdas, vectors } = topEigen(A, n, keep);
        for (let h = 0; h < keep; h += 1) {
          vals[f][a * r + h] = lambdas[h];
          for (let i = 0; i < n; i += 1) U[(active[i] * C + a) * r + h] = vectors[h][i] / root[i];
        }
      } else {
        const L = mats[at];
        const R = mats[at + 1];
        at += 2;
        const { sigmas, left, right } = topSingular(A, n, keep);
        for (let h = 0; h < keep; h += 1) {
          vals[f][a * r + h] = sigmas[h];
          for (let i = 0; i < n; i += 1) {
            L[(active[i] * C + a) * r + h] = left[h][i] / root[i];
            R[(active[i] * C + a) * r + h] = right[h][i] / root[i];
          }
        }
      }
    });
  }
  return {
    version: chip?.version ?? null,
    r,
    classes: C,
    owners: [from, to],
    U: chip?.U ?? null,
    lam: chip?.lam ?? null,
    P: null,
    Qr: null,
    sig: null,
    icm: Object.freeze({ version: LOWRANK_ICM_VERSION, mats: Object.freeze(mats), vals: Object.freeze(vals) }),
  };
}

/**
 * The shares of a three-seat flop end at one cell (DESIGN §13.4.6) into `out` (3 numbers): the additive realized
 * share sh_k = R_k e_k + (1 - sum_m R_m e_m) / 3 (R 1 without an EQR table), and, when one of them is below 0, the
 * clipped and renormalized share max(0, sh_k) / sum max(0, sh). Returns whether it clipped. `sh` (3 numbers) receives
 * the additive shares.
 */
export function flopShares(e0, e1, e2, R0, R1, R2, sh, out) {
  const x0 = R0 * e0;
  const x1 = R1 * e1;
  const x2 = R2 * e2;
  const rest = (1 - (x0 + x1 + x2)) / 3;
  sh[0] = x0 + rest;
  sh[1] = x1 + rest;
  sh[2] = x2 + rest;
  if (!(sh[0] < 0 || sh[1] < 0 || sh[2] < 0)) {
    out[0] = sh[0]; out[1] = sh[1]; out[2] = sh[2];
    return false;
  }
  const p0 = sh[0] > 0 ? sh[0] : 0;
  const p1 = sh[1] > 0 ? sh[1] : 0;
  const p2 = sh[2] > 0 ? sh[2] : 0;
  const total = p0 + p1 + p2;
  out[0] = p0 / total; out[1] = p1 / total; out[2] = p2 / total;
  return true;
}

/**
 * The clipping list key of a three-seat flop end: its R rows. Two pot types whose rows are the same numbers are one key
 * (EQR v1's rows do not depend on the pot type: its 42 keys are the band and the positions); 'none' without an EQR table.
 */
export function flopKeyOf(tables, flop) {
  const eqr = tables.eqr;
  if (eqr === null) return 'none';
  const C = eqr.classes;
  const rowAt = (potType, rel) => {
    const start = ((((3 - 2) * 4 + potType) * 7 + flop.band) * 3 + rel) * C;
    return eqr.R.subarray(start, start + C);
  };
  const canonical = (rel) => {
    const mine = rowAt(flop.potType, rel);
    for (let p = 0; p < flop.potType; p += 1) {
      const other = rowAt(p, rel);
      let same = true;
      for (let c = 0; c < C && same; c += 1) if (!Object.is(other[c], mine[c])) same = false;
      if (same) return p;
    }
    return flop.potType;
  };
  return `${flop.band}|${flop.rels.map((rel) => `${canonical(rel)}.${rel}`).join('|')}`;
}

/**
 * The clipping list keys of a tree's three-seat flop ends, in terminal order: [{ key, flop }] (the first end of each key).
 * The estimate (footprint.js) counts a list of CLIP_CELLS_MAX cells for each.
 */
export function clipKeysOf(tree, tables) {
  const out = [];
  const seen = new Set();
  for (const t of tree.terminals) {
    if (t.kind !== 'flop' || t.inSeats.length !== 3) continue;
    const { flop } = endState(tree, t);
    const key = flopKeyOf(tables, flop);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, flop });
  }
  return out;
}

/**
 * The clipping lists of a solve (DESIGN §13.4.6): for every key a tree's three-seat flop ends reach (in terminal order),
 * the cells of positive weight with a share below 0, from the exact shares of the model (independent: the symmetrized S
 * of the model; joint3: WS_k / W). Returns { keys: [{ key, start, count, weight, R: [3 rows or null] }], cells
 * (Float64Array, CLIP_WIDTH per cell; on shared memory when `shared`) }. A list longer than CLIP_CELLS_MAX is an internal
 * error (the preparation ends; no worker starts). `max` is for tests.
 */
export function clipLists(tree, tables, model, { shared = false, max = CLIP_CELLS_MAX } = {}) {
  const C = model.classes;
  const order = [];
  const seen = new Map();
  for (const { key, flop } of clipKeysOf(tree, tables)) {
    const R = tables.eqr === null ? null : flop.rels.map((rel) => {
      const start = ((((3 - 2) * 4 + flop.potType) * 7 + flop.band) * 3 + rel) * C;
      return tables.eqr.R.subarray(start, start + C);
    });
    seen.set(key, R);
    order.push(key);
  }
  const independent = model.kind === 'independent';
  if (!independent && model.kind !== 'joint3') throw internal('a three-seat flop end is solved by joint3 or the independent model');
  if (independent && model.S === null) throw internal('the model has no three-way table');
  const S = model.S;
  const at = (a, b, c) => (a * C + b) * C + c;
  const sym = (a, b, c) => 0.5 * (S[at(a, b, c)] + S[at(a, c, b)]);
  const sh = new Float64Array(3);
  const out = new Float64Array(3);
  const found = [];
  const keys = [];
  for (const key of order) {
    const R = seen.get(key);
    const start = found.length / CLIP_WIDTH;
    let weight = 0;
    for (let a = 0; a < C; a += 1) {
      for (let b = 0; b < C; b += 1) {
        for (let c = 0; c < C; c += 1) {
          const cell = at(a, b, c);
          const w = independent ? model.m[a] * model.m[b] * model.m[c] : model.W3[cell];
          if (!(w > 0)) continue;
          const e0 = independent ? sym(a, b, c) : model.WS[0][cell] / w;
          const e1 = independent ? sym(b, a, c) : model.WS[1][cell] / w;
          const e2 = independent ? sym(c, a, b) : model.WS[2][cell] / w;
          const clipped = flopShares(e0, e1, e2, R === null ? 1 : R[0][a], R === null ? 1 : R[1][b], R === null ? 1 : R[2][c], sh, out);
          if (!clipped) continue;
          found.push(a, b, c, out[0] - sh[0], out[1] - sh[1], out[2] - sh[2]);
          weight += w;
        }
      }
    }
    const count = found.length / CLIP_WIDTH - start;
    if (count > max) throw internal(`the clipping list of flop key ${key} has ${count} cells, more than ${max}`);
    keys.push(Object.freeze({ key, start, count, weight, R }));
  }
  const cells = shared ? new Float64Array(new SharedArrayBuffer(found.length * 8)) : new Float64Array(found.length);
  cells.set(found);
  return { keys: Object.freeze(keys), cells };
}

/**
 * The sum of per-unit partial sums in unit order, whatever the order they arrived in (DESIGN §13.4.6, O10): `entries`
 * [{ unit, values }] (unit -1: the root part), each `values` of `width` numbers. Returns a Float64Array(width).
 */
export function sumByUnit(entries, width) {
  const sorted = [...entries].sort((x, y) => x.unit - y.unit);
  for (let i = 1; i < sorted.length; i += 1) if (sorted[i].unit === sorted[i - 1].unit) throw internal(`two partial sums for unit ${sorted[i].unit}`);
  const total = new Float64Array(width);
  for (const { values } of sorted) for (let k = 0; k < width; k += 1) total[k] += values[k];
  return total;
}
