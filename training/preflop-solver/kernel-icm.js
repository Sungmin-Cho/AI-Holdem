// The end states of an ICM spec (#498 PR-B2b, DESIGN §13.3, §13.4), for kernel.js: what a part computes at its end
// states when the spec's utility is ICM (icm-outcome-v1). The chip path of kernel.js does not run through here.
//
// An end state has outcomes o (icm-ends.js: one for a fold end; win, tie, loss of the lower seat for a two-seat all-in;
// the 13 weak orderings of a three-seat all-in; one per seat in the pot for a flop end) and V[o][s], what outcome o pays
// seat s in chips of the ICM utility. Every seat's value, in the pot or folded, is the expected V under the outcome
// distribution; a folded seat's value is written once per end state, to its last edge (its fold, or its last decision
// before a forced fold) or to its root scalar V0, and fold edges and forced folds write nothing (§13.4.1). Written with
// the baseline B[s] (the mean of V[o][s] over the outcomes): sum_o P_o (V[o][s] - B[s]) + W B[s], so a seat paid the same
// whatever the outcome gets its value without the error of an approximate distribution (§13.3).
//
// Weights are those of the chip kernel: a seat's value includes the marginal (or the joint weight) of its own class and
// the other seats' reach, never its own. For the independent model a folded seat's value is class-independent (a scalar)
// and its weight is the other folded seats' masses times the outcome masses of the seats in the pot.
import { WEAK_ORDERINGS } from '../pushfold/allin-format.js';
import {
  CLIP_WIDTH, ORDERING_TERMS, WINNER_GROUPS, flopKeyOf, flopShares,
} from './icm-prep.js';
import { internal } from './errors.js';

// projection and cross kinds of the ICM families (kernel.js: 0..2 are the chip's S, Q left, Q right)
const KIND = Object.freeze({
  A1: [3, 4, 0], A2: [5, 6, 1], A3: [7, 8, 2], A4: [9, 9, 3], T1: [10, 10, 4],
}); // [left kind, right kind, values index]
export const ICM_KIND_BASE = 3;

/**
 * What a terminal of an ICM solve prepares (once per part): its value table and baselines, the destinations of its
 * folded seats, the outcome events of a three-seat all-in of the decomposed model, and the clipping list of a
 * three-seat flop end.
 */
export function icmTermOf(shared, ti, end, p, foldedDests) {
  const { n, icm } = shared;
  const table = icm.values[ti];
  const { O, V, B } = table;
  const coef = new Float64Array(O * n);
  for (let o = 0; o < O; o += 1) for (let s = 0; s < n; s += 1) coef[o * n + s] = V[o * n + s] - B[s];
  let events = null;
  if (p.kind !== 'flop' && p.k === 3 && shared.mode === 'independent' && !shared.exact && shared.factors !== null) {
    // the winner sets when the value table does not tell the orderings of one set apart (a single pot: whoever loses,
    // loses its stake), else the 13 orderings
    const same = (x, y) => {
      for (let s = 0; s < n; s += 1) if (!Object.is(V[x * n + s], V[y * n + s])) return false;
      return true;
    };
    const grouped = WINNER_GROUPS.every((g) => g.orderings.every((o) => same(o, g.orderings[0])));
    events = (grouped ? WINNER_GROUPS.map((g) => ({ o: g.orderings[0], terms: g.terms })) : ORDERING_TERMS.map((terms, o) => ({ o, terms })))
      .map(({ o, terms }) => Object.freeze({ o, terms: Object.freeze(terms.map((t) => Object.freeze({ ...t, kinds: KIND[t.family] }))) }));
  }
  let clip = null;
  if (p.kind === 'flop' && p.k === 3) {
    clip = icm.lists.get(flopKeyOf(shared.tables, end.flop));
    if (clip === undefined) throw internal(`no clipping list for the flop end "${p.t.history}"`);
  }
  return {
    O, V, B, coef, foldedDests, events, clip,
  };
}

/**
 * The ICM end-state pass of one part. `env` is the part's own state and helpers (kernel.js createPart). Returns
 * { term(p) }; `env.clipStats` receives the flop mass, the clipped mass and the correction of this pass (§13.4.6).
 */
export function createIcmTerms(env) {
  const {
    shared, C, n, mode, mu, own, wv, mass, tg, target, settle, supA, supB, supportOf, axpyRows, dot3, clipStats,
  } = env;
  const { icm } = shared;
  const F = shared.factors;
  const r = F === null ? 0 : F.r;
  const yW = new Float64Array(C);
  const yT = new Float64Array(C);
  const yS = new Float64Array(C);
  const acc = [new Float64Array(C), new Float64Array(C), new Float64Array(C)];
  const sh = new Float64Array(3);
  const P = new Float64Array(3);
  const D = new Float64Array(n);
  const Mf = new Float64Array(n);
  const Me = new Float64Array(WEAK_ORDERINGS.length);
  const E = new Float64Array(3);
  const pBuf = new Float64Array(WEAK_ORDERINGS.length);

  /** The product of the masses of the folded seats of p other than `skip` (-1: all of them). */
  const foldedMass = (p, skip) => {
    let q = 1;
    for (const f of p.folded) if (f !== skip) q *= mass[p.rowsOf[f]];
    return q;
  };
  /** Into a scalar destination: x (no write when 0). */
  const scalarInto = (dest, x) => {
    if (x === 0) return;
    target(dest);
    tg.s[tg.so] += x;
    settle();
  };

  // ---- independent model
  function independent(p) {
    const { inSeats, k, rowsOf } = p;
    const x = p.icm;
    const q = foldedMass(p, -1);
    const folded = p.folded.length > 0;
    let anyFolded = false;
    for (const f of p.folded) if (foldedMass(p, f) !== 0) anyFolded = true;
    if (q === 0 && !anyFolded) return;
    if (k === 1) {
      const i = inSeats[0];
      scalarInto(p.dests[0], q * x.V[i]);
      const M = mass[rowsOf[i]];
      p.folded.forEach((f, j) => scalarInto(x.foldedDests[j], foldedMass(p, f) * M * x.V[f]));
      return;
    }
    if (k === 2) { two(p, q, folded && anyFolded); return; }
    if (shared.exact || F === null) threeExact(p, q, folded && anyFolded);
    else if (p.kind === 'flop') flopLowrank(p, q, folded && anyFolded);
    else allinLowrank(p, q, folded && anyFolded);
  }

  /** A two-seat end of the independent model: all-in (win, tie, loss of the lower seat) or flop (the lower seat wins or not). */
  function two(p, q, anyFolded) {
    const { inSeats, rowsOf } = p;
    const { V } = p.icm;
    const [lo, hi] = inSeats;
    const rLo = rowsOf[lo];
    const rHi = rowsOf[hi];
    const mLo = mass[rLo];
    const mHi = mass[rHi];
    const M = mLo * mHi;
    const flop = p.kind === 'flop';
    // the anchor outcome: the higher seat wins (all-in outcome 2, flop outcome 1)
    const last = flop ? 1 : 2;
    const at = (o, s) => V[o * n + s];
    const mats = flop ? shared.flopPair(p.flop.potType, p.flop.band, p.flop.rels[0], p.flop.rels[1]) : icm.pair();
    Me.fill(0, 0, 3);
    if (mHi !== 0) {
      const ns = supportOf(wv, rHi * C, C, supA);
      yW.fill(0);
      axpyRows(yW, 0, C, flop ? mats.lo : mats.loW, 0, wv, rHi * C, supA, ns, 1);
      if (!flop) { yT.fill(0); axpyRows(yT, 0, C, mats.loT, 0, wv, rHi * C, supA, ns, 1); }
      if (q !== 0) {
        target(p.dests[0]);
        const gW = q * (at(0, lo) - at(last, lo));
        const gT = flop ? 0 : q * (at(1, lo) - at(last, lo));
        for (let a = 0; a < C; a += 1) tg.v[tg.vo + a] += flop ? gW * yW[a] : gW * yW[a] + gT * yT[a];
        tg.s[tg.so] += q * at(last, lo) * mHi;
        settle();
      }
      if (anyFolded && mLo !== 0) {
        let mw = 0;
        let mt = 0;
        for (let a = 0; a < C; a += 1) {
          const w = own[rLo * C + a];
          if (w === 0) continue;
          mw += w * yW[a];
          if (!flop) mt += w * yT[a];
        }
        Me[0] = mw;
        Me[1] = mt;
      }
    }
    if (mLo !== 0 && q !== 0) {
      const ns = supportOf(wv, rLo * C, C, supA);
      yW.fill(0);
      axpyRows(yW, 0, C, flop ? mats.hi : mats.hiW, 0, wv, rLo * C, supA, ns, 1);
      if (!flop) { yT.fill(0); axpyRows(yT, 0, C, mats.hiT, 0, wv, rLo * C, supA, ns, 1); }
      target(p.dests[1]);
      if (flop) {
        // mats.hi is the higher seat's own share: anchored at the lower seat winning (outcome 0)
        const g = q * (at(1, hi) - at(0, hi));
        for (let b = 0; b < C; b += 1) tg.v[tg.vo + b] += g * yW[b];
        tg.s[tg.so] += q * at(0, hi) * mLo;
      } else {
        const gW = q * (at(0, hi) - at(2, hi));
        const gT = q * (at(1, hi) - at(2, hi));
        for (let b = 0; b < C; b += 1) tg.v[tg.vo + b] += gW * yW[b] + gT * yT[b];
        tg.s[tg.so] += q * at(2, hi) * mLo;
      }
      settle();
    }
    if (!anyFolded) return;
    // anchored outcome masses: Me[0] (lower seat wins), Me[1] (tie), the rest of M
    p.folded.forEach((f, j) => {
      const qx = foldedMass(p, f);
      if (qx === 0) return;
      const v = flop
        ? at(1, f) * M + (at(0, f) - at(1, f)) * Me[0]
        : at(2, f) * M + (at(0, f) - at(2, f)) * Me[0] + (at(1, f) - at(2, f)) * Me[1];
      scalarInto(p.icm.foldedDests[j], qx * v);
    });
  }

  /** The probabilities of the outcomes of a three-seat end at the cell (a, b, c) of positions 0..2 into pBuf. */
  function cellOutcomes(p, a, b, c, clipAt) {
    if (p.kind !== 'flop') {
      const rows = icm.orderRows;
      const cell = (a * C + b) * C + c;
      const scale = rows.scale[cell];
      for (let o = 0; o < WEAK_ORDERINGS.length; o += 1) pBuf[o] = rows.probs[cell * WEAK_ORDERINGS.length + o] * scale;
      return WEAK_ORDERINGS.length;
    }
    const Ss = shared.Ssym;
    const e0 = Ss[(a * C + b) * C + c];
    const e1 = Ss[(b * C + a) * C + c];
    const e2 = Ss[(c * C + a) * C + b];
    const R = p.R;
    const clipped = flopShares(e0, e1, e2, R === null ? 1 : R[0][a], R === null ? 1 : R[1][b], R === null ? 1 : R[2][c], sh, P);
    pBuf[0] = P[0]; pBuf[1] = P[1]; pBuf[2] = P[2];
    clipAt.clipped = clipped;
    clipAt.size = clipped ? Math.abs(P[0] - sh[0]) + Math.abs(P[1] - sh[1]) + Math.abs(P[2] - sh[2]) : 0;
    return 3;
  }

  /** A three-seat end of the independent model in the exact mode: every cell, its outcome distribution (clipped). */
  function threeExact(p, q, anyFolded) {
    const { inSeats, rowsOf, icm: x } = p;
    const [s0, s1, s2] = inSeats;
    const [r0, r1, r2] = [rowsOf[s0], rowsOf[s1], rowsOf[s2]];
    const flop = p.kind === 'flop';
    if (!flop && icm.orderRows === null) throw internal('the exact mode of an ICM three-seat all-in reads the ordering rows');
    const seats = [...inSeats, ...p.folded];
    for (const v of acc) v.fill(0);
    Mf.fill(0);
    const clipAt = { clipped: false, size: 0 };
    let clippedMass = 0;
    let correction = 0;
    for (let a = 0; a < C; a += 1) {
      if (mu[a] === 0) continue;
      const w0 = wv[r0 * C + a];
      for (let b = 0; b < C; b += 1) {
        if (mu[b] === 0) continue;
        const w1 = wv[r1 * C + b];
        for (let c = 0; c < C; c += 1) {
          if (mu[c] === 0) continue;
          const w2 = wv[r2 * C + c];
          const O = cellOutcomes(p, a, b, c, clipAt);
          for (const s of seats) {
            let d = 0;
            for (let o = 0; o < O; o += 1) d += pBuf[o] * x.coef[o * n + s];
            D[s] = d;
          }
          acc[0][a] += w1 * w2 * D[s0];
          acc[1][b] += w0 * w2 * D[s1];
          acc[2][c] += w0 * w1 * D[s2];
          const w = w0 * w1 * w2;
          if (anyFolded) for (const f of p.folded) Mf[f] += w * D[f];
          if (flop && clipAt.clipped) {
            clippedMass += w;
            correction += w * clipAt.size;
          }
        }
      }
    }
    const m = [mass[r0], mass[r1], mass[r2]];
    if (q !== 0) {
      for (let i = 0; i < 3; i += 1) {
        target(p.dests[i]);
        const v = acc[i];
        for (let c = 0; c < C; c += 1) tg.v[tg.vo + c] += q * mu[c] * v[c];
        tg.s[tg.so] += q * x.B[inSeats[i]] * m[(i + 1) % 3] * m[(i + 2) % 3];
        settle();
      }
    }
    const M = m[0] * m[1] * m[2];
    if (anyFolded) {
      p.folded.forEach((f, j) => {
        const qx = foldedMass(p, f);
        if (qx === 0) return;
        scalarInto(x.foldedDests[j], qx * (Mf[f] + x.B[f] * M));
      });
    }
    if (flop) {
      clipStats[0] += q * M;
      clipStats[1] += q * clippedMass;
      clipStats[2] += q * correction;
    }
  }

  /** A three-seat all-in end of the independent model, decomposed: the events' family terms (DESIGN §13.4.3). */
  function allinLowrank(p, q, anyFolded) {
    const { inSeats, rowsOf, icm: x } = p;
    const { mats, vals } = F.icm;
    const projOf = (kind, pos) => env.projection(kind, inSeats[pos], rowsOf[inSeats[pos]]);
    const destRowOf = (seat) => (p.t.lasts[seat] < 0 ? -1 : rowsOf[seat]);
    x.events.forEach((ev, e) => {
      Me[e] = 0;
      const coefRow = ev.o * n;
      for (const term of ev.terms) {
        const [leftKind, rightKind, vi] = term.kinds;
        const sv = vals[vi];
        const owner = inSeats[term.owner];
        const rowSeat = inSeats[term.row];
        const colSeat = inSeats[term.col];
        const Yr = projOf(leftKind, term.row);
        const Yc = projOf(rightKind, term.col);
        const ro = rowsOf[owner];
        // the owner's own term y[a] = mu[a] sum_h vals[a, h] Yr[a, h] Yc[a, h] (the other two seats' weights in it)
        for (let a = 0; a < C; a += 1) yS[a] = mu[a] === 0 ? 0 : mu[a] * dot3(sv, a * r, Yr, a * r, Yc, a * r, r);
        if (q !== 0) {
          const g = q * term.weight * x.coef[coefRow + owner];
          if (g !== 0) {
            target(p.dests[term.owner]);
            for (let a = 0; a < C; a += 1) tg.v[tg.vo + a] += g * yS[a];
            settle();
          }
        }
        if (anyFolded) {
          let m = 0;
          for (let a = 0; a < C; a += 1) m += own[ro * C + a] * yS[a];
          Me[e] += term.weight * m;
        }
        if (q === 0) continue;
        // the row and the column seats: the owner's family as a function of their own class (cross terms)
        const ns = supportOf(wv, ro * C, C, supA);
        for (const [seat, pos, kind, Yo] of [[rowSeat, term.row, leftKind, Yc], [colSeat, term.col, rightKind, Yr]]) {
          const g = q * term.weight * x.coef[coefRow + seat];
          if (g === 0) continue;
          const slot = env.cross(kind, seat, destRowOf(seat), p.dests[pos]);
          for (let t2 = 0; t2 < ns; t2 += 1) {
            const b = supA[t2];
            const y = g * wv[ro * C + b];
            slot.hit[b] = 1;
            const bo = b * r;
            for (let h = 0; h < r; h += 1) slot.Z[bo + h] += y * sv[bo + h] * Yo[bo + h];
          }
        }
      }
    });
    const m = [mass[rowsOf[inSeats[0]]], mass[rowsOf[inSeats[1]]], mass[rowsOf[inSeats[2]]]];
    if (q !== 0) for (let i = 0; i < 3; i += 1) scalarInto(p.dests[i], q * x.B[inSeats[i]] * m[(i + 1) % 3] * m[(i + 2) % 3]);
    if (anyFolded) {
      const M = m[0] * m[1] * m[2];
      p.folded.forEach((f, j) => {
        const qx = foldedMass(p, f);
        if (qx === 0) return;
        let v = 0;
        x.events.forEach((ev, e) => { v += Me[e] * x.coef[ev.o * n + f]; });
        scalarInto(x.foldedDests[j], qx * (v + x.B[f] * M));
      });
    }
  }

  /** A three-seat flop end of the independent model, decomposed: the linear part from the S family, then the clipping. */
  function flopLowrank(p, q, anyFolded) {
    const { inSeats, rowsOf, icm: x } = p;
    const { lam } = F;
    const rows = [rowsOf[inSeats[0]], rowsOf[inSeats[1]], rowsOf[inSeats[2]]];
    const m = [mass[rows[0]], mass[rows[1]], mass[rows[2]]];
    const Y = [0, 1, 2].map((k) => env.projection(0, inSeats[k], rows[k]));
    for (let k = 0; k < 3; k += 1) {
      const j = (k + 1) % 3;
      const l = (k + 2) % 3;
      const Rk = p.R === null ? null : p.R[k];
      // position k's share as a function of its own class: y[a] = mu[a] R_k[a] sum_h lam[a, h] Y_j[a, h] Y_l[a, h]
      for (let a = 0; a < C; a += 1) yS[a] = mu[a] === 0 ? 0 : mu[a] * (Rk === null ? 1 : Rk[a]) * dot3(lam, a * r, Y[j], a * r, Y[l], a * r, r);
      if (anyFolded) {
        let e = 0;
        for (let a = 0; a < C; a += 1) e += own[rows[k] * C + a] * yS[a];
        E[k] = e;
      }
      if (q === 0) continue;
      const sk = inSeats[k];
      const g = q * x.coef[k * n + sk];
      if (g !== 0) {
        target(p.dests[k]);
        for (let a = 0; a < C; a += 1) tg.v[tg.vo + a] += g * yS[a];
        settle();
      }
      // position k's share as a function of the class of each other position
      const ns = supportOf(wv, rows[k] * C, C, supA);
      for (const [pos, partner] of [[j, l], [l, j]]) {
        const seat = inSeats[pos];
        const h0 = q * x.coef[k * n + seat];
        if (h0 === 0) continue;
        const slot = env.cross(0, seat, p.t.lasts[seat] < 0 ? -1 : rows[pos], p.dests[pos]);
        for (let t2 = 0; t2 < ns; t2 += 1) {
          const b = supA[t2];
          const y = h0 * wv[rows[k] * C + b] * (Rk === null ? 1 : Rk[b]);
          slot.hit[b] = 1;
          const bo = b * r;
          for (let h = 0; h < r; h += 1) slot.Z[bo + h] += y * lam[bo + h] * Y[partner][bo + h];
        }
      }
    }
    if (q !== 0) for (let i = 0; i < 3; i += 1) scalarInto(p.dests[i], q * x.B[inSeats[i]] * m[(i + 1) % 3] * m[(i + 2) % 3]);
    // the clipping: the corrections of the listed cells, exact
    for (const v of acc) v.fill(0);
    Mf.fill(0);
    const cells = icm.clipCells;
    const list = x.clip;
    let clippedMass = 0;
    let correction = 0;
    for (let i = 0; i < list.count; i += 1) {
      const o = (list.start + i) * CLIP_WIDTH;
      const a = cells[o];
      const b = cells[o + 1];
      const c = cells[o + 2];
      const w0 = wv[rows[0] * C + a];
      const w1 = wv[rows[1] * C + b];
      const w2 = wv[rows[2] * C + c];
      const d0 = cells[o + 3];
      const d1 = cells[o + 4];
      const d2 = cells[o + 5];
      const delta = (s) => d0 * x.coef[s] + d1 * x.coef[n + s] + d2 * x.coef[2 * n + s];
      acc[0][a] += w1 * w2 * delta(inSeats[0]);
      acc[1][b] += w0 * w2 * delta(inSeats[1]);
      acc[2][c] += w0 * w1 * delta(inSeats[2]);
      const w = w0 * w1 * w2;
      if (anyFolded) for (const f of p.folded) Mf[f] += w * delta(f);
      clippedMass += w;
      correction += w * (Math.abs(d0) + Math.abs(d1) + Math.abs(d2));
    }
    if (q !== 0 && list.count > 0) {
      for (let i = 0; i < 3; i += 1) {
        target(p.dests[i]);
        const v = acc[i];
        for (let c = 0; c < C; c += 1) if (v[c] !== 0) tg.v[tg.vo + c] += q * mu[c] * v[c];
        settle();
      }
    }
    const M = m[0] * m[1] * m[2];
    if (anyFolded) {
      p.folded.forEach((f, j) => {
        const qx = foldedMass(p, f);
        if (qx === 0) return;
        const v = x.coef[f] * E[0] + x.coef[n + f] * E[1] + x.coef[2 * n + f] * E[2];
        scalarInto(x.foldedDests[j], qx * (v + Mf[f] + x.B[f] * M));
      });
    }
    clipStats[0] += q * M;
    clipStats[1] += q * clippedMass;
    clipStats[2] += q * correction;
  }

  // ---- joint models
  /** A fold end: every seat's value is its constant times its weight (the other seats' reach). */
  function jointFold(p) {
    const { inSeats, rowsOf, icm: x } = p;
    target(p.dests[0]);
    env.weightInto(inSeats[0], rowsOf, x.V[inSeats[0]]);
    settle();
    p.folded.forEach((f, j) => {
      target(x.foldedDests[j]);
      env.weightInto(f, rowsOf, x.V[f]);
      settle();
    });
  }

  function joint2(p) {
    if (p.k === 1) { jointFold(p); return; }
    const { inSeats, rowsOf, icm: x } = p;
    const flop = p.kind === 'flop';
    const at = (o, s) => x.V[o * n + s];
    const W2 = shared.weight2;
    const mats = flop ? shared.flopPair(p.flop.potType, p.flop.band, p.flop.rels[0], p.flop.rels[1]) : icm.pair();
    for (let i = 0; i < 2; i += 1) {
      const seat = inSeats[i];
      const o = rowsOf[inSeats[1 - i]];
      target(p.dests[i]);
      const ns = supportOf(own, o * C, C, supA);
      if (flop) {
        // i = 0: anchored at the higher seat winning (outcome 1); i = 1: at the lower seat winning (outcome 0)
        const base = i === 0 ? at(1, seat) : at(0, seat);
        const g = i === 0 ? at(0, seat) - at(1, seat) : at(1, seat) - at(0, seat);
        axpyRows(tg.v, tg.vo, C, i === 0 ? W2.lo : W2.hi, 0, own, o * C, supA, ns, base);
        axpyRows(tg.v, tg.vo, C, i === 0 ? mats.lo : mats.hi, 0, own, o * C, supA, ns, g);
      } else {
        axpyRows(tg.v, tg.vo, C, i === 0 ? W2.lo : W2.hi, 0, own, o * C, supA, ns, at(2, seat));
        axpyRows(tg.v, tg.vo, C, i === 0 ? mats.loW : mats.hiW, 0, own, o * C, supA, ns, at(0, seat) - at(2, seat));
        axpyRows(tg.v, tg.vo, C, i === 0 ? mats.loT : mats.hiT, 0, own, o * C, supA, ns, at(1, seat) - at(2, seat));
      }
      settle();
    }
  }

  const tieTensor = (x, y) => (x === 0 && y === 1 ? 'T01' : x === 0 && y === 2 ? 'T02' : 'T12');
  const pairTensor = (x, y) => (x === 0 && y === 1 ? 'Q01' : x === 0 && y === 2 ? 'Q02' : 'Q12');

  function joint3(p) {
    if (p.k === 1) { jointFold(p); return; }
    const { inSeats, rowsOf, icm: x } = p;
    const at = (o, s) => x.V[o * n + s];
    if (p.k === 2) {
      const [lo, hi] = inSeats;
      const z = p.folded[0];
      const XW = env.contract('W', z, rowsOf[z], null, '');
      if (p.kind === 'flop') {
        const Fm = shared.flopShare3(p.flop.potType, p.flop.band, p.flop.rels[0], p.flop.rels[1]);
        // the seats in the pot: anchored at the other seat winning
        target(p.dests[0]);
        env.apply(XW, lo, hi, rowsOf[hi], at(1, lo), null, null);
        env.applyShare(XW, lo, hi, rowsOf[hi], at(0, lo) - at(1, lo), Fm, false);
        settle();
        target(p.dests[1]);
        env.apply(XW, hi, lo, rowsOf[lo], at(0, hi), null, null);
        env.applyShare(XW, hi, lo, rowsOf[lo], at(1, hi) - at(0, hi), Fm, true);
        settle();
        // the folded seat: W over the seats in the pot, and W times the lower seat's share
        const Xlo = env.contract('W', lo, rowsOf[lo], null, '');
        const Xs = env.contractShare(Fm, `${p.flop.potType}:${p.flop.band}:${p.flop.rels[0]}:${p.flop.rels[1]}`, lo, rowsOf[lo], hi);
        target(x.foldedDests[0]);
        env.apply(Xlo, z, hi, rowsOf[hi], at(1, z), null, null);
        env.apply(Xs, z, hi, rowsOf[hi], at(0, z) - at(1, z), null, null);
        settle();
        return;
      }
      // all-in after a fold: outcomes the lower seat wins (WQ less half the tie WT), ties (WT), loses; every seat's
      // value anchored at the lower seat losing: V2 W + (V0 - V2) WQ + ((V1 - V2) - (V0 - V2) / 2) WT
      const allIn = (seat, other, X, dest) => {
        const gW = at(0, seat) - at(2, seat);
        target(dest);
        env.apply(X.W, seat, other, rowsOf[other], at(2, seat), null, null);
        env.apply(X.Q, seat, other, rowsOf[other], gW, null, null);
        env.apply(X.T, seat, other, rowsOf[other], at(1, seat) - at(2, seat) - 0.5 * gW, null, null);
        settle();
      };
      const overZ = {
        W: XW, Q: env.contract(pairTensor(lo, hi), z, rowsOf[z], null, ''), T: env.contract(tieTensor(lo, hi), z, rowsOf[z], null, ''),
      };
      allIn(lo, hi, overZ, p.dests[0]);
      allIn(hi, lo, overZ, p.dests[1]);
      const overLo = {
        W: env.contract('W', lo, rowsOf[lo], null, ''),
        Q: env.contract(pairTensor(lo, hi), lo, rowsOf[lo], null, ''),
        T: env.contract(tieTensor(lo, hi), lo, rowsOf[lo], null, ''),
      };
      allIn(z, hi, overLo, x.foldedDests[0]);
      return;
    }
    if (p.kind === 'flop') { joint3Flop(p); return; }
    // three seats all-in: the twelve ordering tensors and W (the thirteenth ordering is W less the twelve)
    const last = WEAK_ORDERINGS.length - 1;
    for (let i = 0; i < 3; i += 1) {
      const si = inSeats[i];
      const [o1, z] = [0, 1, 2].filter((s) => s !== si);
      target(p.dests[i]);
      env.apply(env.contract('W', z, rowsOf[z], null, ''), si, o1, rowsOf[o1], at(last, si), null, null);
      for (let o = 0; o < last; o += 1) {
        const g = at(o, si) - at(last, si);
        if (g === 0) continue;
        env.apply(env.contract(`O${o}`, z, rowsOf[z], null, ''), si, o1, rowsOf[o1], g, null, null);
      }
      settle();
    }
  }

  /** A three-seat flop end of the joint model: the linear part from the weighted shares, then the clipping. */
  function joint3Flop(p) {
    const { rowsOf, icm: x } = p;
    const Rs = p.R;
    const rk = `${p.flop.potType}:${p.flop.band}`;
    for (let si = 0; si < 3; si += 1) {
      const [o1, z] = [0, 1, 2].filter((s) => s !== si);
      target(p.dests[si]);
      env.apply(env.contract(`S${si}`, z, rowsOf[z], null, ''), si, o1, rowsOf[o1], x.coef[si * n + si], Rs === null ? null : Rs[si], null);
      env.apply(env.contract(`S${o1}`, z, rowsOf[z], null, ''), si, o1, rowsOf[o1], x.coef[o1 * n + si], null, Rs === null ? null : Rs[o1]);
      env.apply(env.contract(`S${z}`, z, rowsOf[z], Rs === null ? null : Rs[z], Rs === null ? '' : `${rk}:${p.flop.rels[z]}`), si, o1, rowsOf[o1], x.coef[z * n + si], null, null);
      env.apply(env.contract('W', z, rowsOf[z], null, ''), si, o1, rowsOf[o1], x.B[si], null, null);
      settle();
    }
    // the reach of the end: sum over the cells of W times the three own reaches
    const XW = env.contract('W', 2, rowsOf[2], null, '');
    let reach = 0;
    for (let a = 0; a < C; a += 1) {
      const w0 = own[rowsOf[0] * C + a];
      if (w0 === 0) continue;
      let v = 0;
      for (let b = 0; b < C; b += 1) v += own[rowsOf[1] * C + b] * XW[a * C + b];
      reach += w0 * v;
    }
    for (const v of acc) v.fill(0);
    const cells = icm.clipCells;
    const list = x.clip;
    const W3 = shared.model.W3;
    let clippedMass = 0;
    let correction = 0;
    for (let i = 0; i < list.count; i += 1) {
      const o = (list.start + i) * CLIP_WIDTH;
      const a = cells[o];
      const b = cells[o + 1];
      const c = cells[o + 2];
      const w = W3[(a * C + b) * C + c];
      const w0 = own[rowsOf[0] * C + a];
      const w1 = own[rowsOf[1] * C + b];
      const w2 = own[rowsOf[2] * C + c];
      const d0 = cells[o + 3];
      const d1 = cells[o + 4];
      const d2 = cells[o + 5];
      const delta = (s) => d0 * x.coef[s] + d1 * x.coef[n + s] + d2 * x.coef[2 * n + s];
      acc[0][a] += w * w1 * w2 * delta(0);
      acc[1][b] += w * w0 * w2 * delta(1);
      acc[2][c] += w * w0 * w1 * delta(2);
      const reachCell = w * w0 * w1 * w2;
      clippedMass += reachCell;
      correction += reachCell * (Math.abs(d0) + Math.abs(d1) + Math.abs(d2));
    }
    if (list.count > 0) {
      for (let i = 0; i < 3; i += 1) {
        target(p.dests[i]);
        const v = acc[i];
        for (let c = 0; c < C; c += 1) if (v[c] !== 0) tg.v[tg.vo + c] += v[c];
        settle();
      }
    }
    clipStats[0] += reach;
    clipStats[1] += clippedMass;
    clipStats[2] += correction;
  }

  const term = mode === 'independent' ? independent : mode === 'joint2' ? joint2 : joint3;
  const scratch = [yW, yT, yS, ...acc, sh, P, D, Mf, Me, E, pBuf];
  return { term, scratchBytes: () => scratch.reduce((x, a) => x + a.byteLength, 0) };
}
