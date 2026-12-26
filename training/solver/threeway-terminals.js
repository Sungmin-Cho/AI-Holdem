// What the ends of a three-handed subgame are worth, hand by hand (pure).
//
// For a hand h of player `pl` an end sums over the pairs of hands (j, k) of the two others, q = pl + 1 and r = pl + 2 (mod
// 3), that share no card with h or with each other, each weighted by the product of their reaches. The pairs are not
// walked: the sum is taken over all of them and those that share a card are taken out by sums per card and per two cards
// (inclusion and exclusion), so that an end costs the hands times the hands that hold one card, not the hands cubed. A
// showdown reads those sums while the opponents' hands are added in order of strength.
//
// Taking out leaves a rounding error that goes with the product of the two reaches, however little is left (how much: EXACT_BELOW).
// The traversal lives with it: its values are divided by the weight of all deals, which a spot has enough of (threeway-spot.js).
// Whoever divides hand by hand asks for exactMass.
import { scoreCards } from '../../shared/poker-eval.js';
import { runoutKey } from './kernel.js';

// Cards 0..51, and 52 and 53: what the empty seat of an oracle game holds (in no deck, in nobody else's hand).
const D = 54;
// At most 51 hands hold a card; one row of the per-card lists.
const ROW = 64;
/** Bytes of a strength table per hand of the three players: order and strength (4 each), cards (2), four bounds (2 each). */
export const TABLE_BYTES = 18;
/**
 * Below this share of what it was taken from, a difference is summed again (exactMass).
 *
 * How far a mass can be off is counted here from its additions; it is not a number that was measured. u = 2^-53. n: the hands of a
 * player, at most 1,176 (two of the 49 cards that a flop leaves). P: the product of the two reaches. A sum of k numbers, none of them
 * negative, is off by at most (k - 1) u of itself, and at most 51 hands hold a card. What pairMass takes its result from is off by,
 * in u x P:
 *   the two totals without the hands that hold c or d, multiplied      2 (n + 102) + 1
 *   W, over the 54 cards, at most 2 P                                  2 x 154
 *   UA and UB of c and d, at most 4 P together                         4 x 101
 *   E                                                                  n
 *   EC of c and d, twice, at most 4 P                                  4 x 51
 *   cross, of at most 102 pairs                                        102
 *   the two products of what holds c and what holds d                  2 x 103
 *   x y, and the twelve last steps between numbers below 7 P           1 + 84
 * Together 3 n + 1,514, for the most hands 5,042 u = 5.6e-13. So a mass that is not summed again, more than 1e-3 of P, is off by at
 * most 5.6e-10 of itself. One that is summed again is off by less: its rests, (n + 102) u of what they are taken from, are held to
 * the same share: 1.5e-10.
 */
const EXACT_BELOW = 1e-3;
/**
 * Whether a share worked out from these masses is at least `least`. One that is exactly the least counts, on whichever side of
 * it rounding leaves it. A share is one sum of such masses over another, or over a product of reaches: it is off by at most
 * 2 x 5.6e-10 = 1.2e-9 of itself (EXACT_BELOW), and 1e-8 is allowed.
 */
const SHARE_ROUNDING = 1e-8;
export const atLeast = (share, least) => share >= least * (1 - SHARE_ROUNDING);

/** Fixed bytes of the arrays createTerminals makes for hands of at most `maxN` a player (`general`: with `beats`). */
export const terminalBytes = (maxN, general) => 8 * (5 * D + 2 * D * D + 2 * D * ROW) + 2 * (4 * D + D * ROW)
  + (general ? 8 * (3 * maxN + maxN * D + 3 * D + 2 * D * D) : 0);

/**
 * The arithmetic of the ends for the hands of a spot. `rq` and `rr` are always the reaches of pl + 1 and pl + 2, vectors
 * over their hands; `table` is tableFor of the cards dealt, and a hand that holds a dealt card must have no reach. Results
 * go into `out`, over pl's hands.
 */
export function createTerminals({ hands, board, general = false }) {
  const size = hands.map((h) => h.c1.length);
  const maxN = Math.max(...size);

  // ------------------------------------------------------------ strength tables, one per runout, made when first reached
  const tables = new Map();
  let tableBytes = 0;
  function tableFor(dealt) {
    const key = runoutKey(dealt);
    const have = tables.get(key);
    if (have) return have;
    const full = [...board, ...dealt];
    const seven = [0, 0, ...full];
    const total = size[0] + size[1] + size[2];
    const buffer = new ArrayBuffer(TABLE_BYTES * total);
    let from = 0;
    const players = hands.map((h, p) => {
      const n = size[p];
      const strength = new Int32Array(n);
      for (let i = 0; i < n; i += 1) {
        const a = h.c1[i];
        const b = h.c2[i];
        if (a > 51) continue; // the empty seat: never read, it is in no showdown
        if (full.includes(a) || full.includes(b)) { strength[i] = -1; continue; }
        seven[0] = a;
        seven[1] = b;
        strength[i] = scoreCards(seven) + 1;
      }
      const at = (Type, column, k = 0) => new Type(buffer, column * total + Type.BYTES_PER_ELEMENT * from + k, n);
      const player = { first: 0, order: at(Int32Array, 0), strength: at(Int32Array, 4), c1: at(Uint8Array, 16), c2: at(Uint8Array, 17), below: [null, null, null], above: [null, null, null] };
      // The hands from the weakest; of equal ones, in the order of the range. The first `first` hold a card of the board.
      player.order.set(Int32Array.from({ length: n }, (_, i) => i).sort((x, y) => strength[x] - strength[y]));
      for (let k = 0; k < n; k += 1) { const i = player.order[k]; player.strength[k] = strength[i]; player.c1[k] = h.c1[i]; player.c2[k] = h.c2[i]; }
      while (player.first < n && player.strength[player.first] < 0) player.first += 1;
      [1, 2].forEach((step, x) => { const q = (p + step) % 3; player.below[q] = at(Uint16Array, 8 + 4 * x); player.above[q] = at(Uint16Array, 10 + 4 * x); });
      from += n;
      return player;
    });
    // below[q][k]: how many hands of q are weaker than the k-th of p; above[q][k]: weaker or equal.
    players.forEach((P, p) => players.forEach((Q, q) => {
      if (p === q) return;
      let weaker = 0;
      let notStronger = 0;
      for (let k = 0; k < size[p]; k += 1) {
        while (weaker < size[q] && Q.strength[weaker] < P.strength[k]) weaker += 1;
        while (notStronger < size[q] && Q.strength[notStronger] <= P.strength[k]) notStronger += 1;
        P.below[q][k] = weaker;
        P.above[q][k] = notStronger;
      }
    }));
    tables.set(key, players);
    tableBytes += buffer.byteLength;
    return players;
  }

  // ------------------------------------------------------------ sums over the two opponents
  // A and B: the opponents' hands added so far. T: their reach; S[c]: of those that hold card c; R[c x D + d]: of the hand
  // (c, d). Of the pairs (one of A, one of B): W = sum over the cards of SA x SB; UA[c] = sum over A's hands {c, x} of their
  // reach x SB[x] (UB the other way round); E: both hold the same two cards, EC[c] those with card c among them.
  const SA = new Float64Array(D);
  const SB = new Float64Array(D);
  const UA = new Float64Array(D);
  const UB = new Float64Array(D);
  const EC = new Float64Array(D);
  const RA = new Float64Array(D * D);
  const RB = new Float64Array(D * D);
  let TA = 0;
  let TB = 0;
  let W = 0;
  let E = 0;
  // Per card, the hands that hold it: the other card, and the reach.
  const nA = new Int32Array(D);
  const pA = new Uint8Array(D * ROW);
  const wA = new Float64Array(D * ROW);
  const nB = new Int32Array(D);
  const pB = new Uint8Array(D * ROW);
  const wB = new Float64Array(D * ROW);

  const note = (n, partner, reach, x, y, w) => {
    let at = x * ROW + n[x];
    n[x] += 1;
    partner[at] = y;
    reach[at] = w;
    at = y * ROW + n[y];
    n[y] += 1;
    partner[at] = x;
    reach[at] = w;
  };

  /** out[h] = the weight of the pairs of the opponents' hands that can be dealt with h. */
  function pairMass(pl, rq, rr, out) {
    // B is the narrower range: the loops per hand run over its hands.
    let a = (pl + 1) % 3;
    let b = (pl + 2) % 3;
    let ra = rq;
    let rb = rr;
    if (size[a] < size[b]) { [a, b] = [b, a]; [ra, rb] = [rb, ra]; }
    SA.fill(0); SB.fill(0); UA.fill(0); UB.fill(0); EC.fill(0); RA.fill(0); RB.fill(0); nB.fill(0);
    TA = 0; TB = 0; W = 0; E = 0;
    const { c1: a1, c2: a2 } = hands[a];
    const { c1: b1, c2: b2 } = hands[b];
    for (let j = 0; j < size[a]; j += 1) {
      const w = ra[j];
      const x = a1[j];
      const y = a2[j];
      TA += w; SA[x] += w; SA[y] += w; RA[x * D + y] = w; RA[y * D + x] = w;
    }
    for (let k = 0; k < size[b]; k += 1) {
      const w = rb[k];
      if (w === 0) continue;
      const x = b1[k];
      const y = b2[k];
      TB += w; SB[x] += w; SB[y] += w; RB[x * D + y] = w; RB[y * D + x] = w;
      note(nB, pB, wB, x, y, w);
      const t = w * RA[x * D + y];
      E += t; EC[x] += t; EC[y] += t;
      UB[x] += w * SA[y]; UB[y] += w * SA[x];
    }
    for (let j = 0; j < size[a]; j += 1) { const w = ra[j]; UA[a1[j]] += w * SB[a2[j]]; UA[a2[j]] += w * SB[a1[j]]; }
    for (let c = 0; c < D; c += 1) W += SA[c] * SB[c];
    const { c1, c2 } = hands[pl];
    for (let i = 0; i < size[pl]; i += 1) {
      const c = c1[i];
      const d = c2[i];
      const x = RA[c * D + d];
      const y = RB[c * D + d];
      let cross = 0;
      let row = d * D;
      for (let z = c * ROW, to = z + nB[c]; z < to; z += 1) cross += wB[z] * RA[row + pB[z]];
      row = c * D;
      for (let z = d * ROW, to = z + nB[d]; z < to; z += 1) cross += wB[z] * RA[row + pB[z]];
      const sc = SA[c];
      const sd = SA[d];
      const tc = SB[c];
      const td = SB[d];
      out[i] = (TA - sc - sd + x) * (TB - tc - td + y)
        - (W - UA[c] - UA[d] - UB[c] - UB[d] + 2 * (EC[c] + EC[d]) + cross - (sc - x) * (tc - y) - (sd - x) * (td - y)) + E + x * y;
    }
  }

  /**
   * pairMass, exact where it is small: a mass within EXACT_BELOW of the product of the reaches is summed again hand by hand of
   * q, over what r has apart from both hands. That rest is a sum with the shared cards taken out, or, where hardly anything
   * is left of it, a sum of what is left: no small number comes out of a subtraction, and a hand which cannot be dealt with
   * any pair has a mass of exactly 0.
   */
  function exactMass(pl, rq, rr, out) {
    pairMass(pl, rq, rr, out);
    const [q, r] = [(pl + 1) % 3, (pl + 2) % 3];
    const listOf = (p, reach) => { const list = []; for (let j = 0; j < size[p]; j += 1) if (reach[j] !== 0) list.push(j); return list; };
    const [listQ, listR] = [listOf(q, rq), listOf(r, rr)];
    const limit = EXACT_BELOW * listQ.reduce((sum, j) => sum + rq[j], 0) * listR.reduce((sum, k) => sum + rr[k], 0);
    const { c1: q1, c2: q2 } = hands[q];
    const { c1: r1, c2: r2 } = hands[r];
    const held = new Float64Array(D * D);
    for (const k of listR) { held[r1[k] * D + r2[k]] = rr[k]; held[r2[k] * D + r1[k]] = rr[k]; }
    const withCard = new Float64Array(D);
    for (let i = 0; i < size[pl]; i += 1) {
      if (out[i] > limit) continue;
      const a = hands[pl].c1[i];
      const b = hands[pl].c2[i];
      withCard.fill(0);
      let all = 0;
      for (const k of listR) {
        const x = r1[k];
        const y = r2[k];
        if (x === a || x === b || y === a || y === b) continue;
        all += rr[k]; withCard[x] += rr[k]; withCard[y] += rr[k];
      }
      let total = 0;
      for (const j of listQ) {
        const c = q1[j];
        const d = q2[j];
        if (c === a || c === b || d === a || d === b) continue;
        let rest = all - withCard[c] - withCard[d] + held[c * D + d];
        if (!(rest > EXACT_BELOW * all)) {
          rest = 0;
          for (const k of listR) {
            const x = r1[k];
            const y = r2[k];
            if (x !== a && x !== b && y !== a && y !== b && x !== c && x !== d && y !== c && y !== d) rest += rr[k];
          }
        }
        total += rq[j] * rest;
      }
      out[i] = total;
    }
  }

  // ------------------------------------------------------------ showdowns
  const clear = () => {
    SA.fill(0); SB.fill(0); UA.fill(0); EC.fill(0); RA.fill(0); RB.fill(0); nA.fill(0); nB.fill(0);
    TA = 0; TB = 0; W = 0; E = 0;
  };

  /**
   * The hand against `q`'s, the third player having folded (its cards still count):
   *   out[h] = below x (mass where q is weaker) + upTo x (mass where q is weaker or equal)
   * 1/2 and 1/2 is the share of the pot.
   */
  function showdown2(pl, q, rq, rr, table, below, upTo, out) {
    const r = 3 - pl - q;
    const reachQ = q === (pl + 1) % 3 ? rq : rr;
    const reachR = q === (pl + 1) % 3 ? rr : rq;
    const n = size[pl];
    const P = table[pl];
    const Q = table[q];
    const weaker = P.below[q];
    const notStronger = P.above[q];
    const { order: oP, c1: p1, c2: p2, strength } = P;
    const { order: oQ, c1: q1, c2: q2 } = Q;
    const { c1: r1, c2: r2 } = hands[r];
    clear();
    for (let k = 0; k < size[r]; k += 1) {
      const w = reachR[k];
      if (w === 0) continue;
      const x = r1[k];
      const y = r2[k];
      TB += w; SB[x] += w; SB[y] += w; RB[x * D + y] = w; RB[y * D + x] = w;
      note(nB, pB, wB, x, y, w);
    }
    let j = Q.first;
    const add = (end) => {
      for (; j < end; j += 1) {
        const w = reachQ[oQ[j]];
        if (w === 0) continue;
        const x = q1[j];
        const y = q2[j];
        TA += w; SA[x] += w; SA[y] += w; RA[x * D + y] = w; RA[y * D + x] = w;
        const tx = SB[x];
        const ty = SB[y];
        W += w * (tx + ty); UA[x] += w * ty; UA[y] += w * tx;
        const t = w * RB[x * D + y];
        E += t; EC[x] += t; EC[y] += t;
      }
    };
    const read = (k) => {
      const c = p1[k];
      const d = p2[k];
      const x = RA[c * D + d];
      const y = RB[c * D + d];
      let cross = 0;
      let row = d * D;
      for (let z = c * ROW, to = z + nB[c]; z < to; z += 1) { const e = pB[z]; cross += wB[z] * (RA[row + e] - SA[e]); }
      row = c * D;
      for (let z = d * ROW, to = z + nB[d]; z < to; z += 1) { const e = pB[z]; cross += wB[z] * (RA[row + e] - SA[e]); }
      const sc = SA[c];
      const sd = SA[d];
      const tc = SB[c];
      const td = SB[d];
      return (TA - sc - sd + x) * (TB - tc - td + y)
        - (W - UA[c] - UA[d] + 2 * (EC[c] + EC[d]) + cross - (sc - x) * (tc - y) - (sd - x) * (td - y)) + E + x * y;
    };
    const both = below + upTo;
    for (let k = 0; k < P.first; k += 1) out[oP[k]] = 0;
    for (let k = P.first; k < n;) {
      let end = k + 1;
      while (end < n && strength[end] === strength[k]) end += 1;
      add(weaker[k]);
      const tied = notStronger[k] > weaker[k];
      for (let g = k; g < end; g += 1) out[oP[g]] = (tied ? below : both) * read(g);
      if (tied) { add(notStronger[k]); for (let g = k; g < end; g += 1) out[oP[g]] += upTo * read(g); }
      k = end;
    }
  }

  /**
   * The hand against both opponents' (q = pl + 1, r = pl + 2), all three in:
   *   out[h] = below x (both weaker) + tiedQ x (q equal, r weaker) + upToR x (q weaker, r weaker or equal)
   *          + upTo x (both weaker or equal)
   * 1/2, 1/6, 1/6 and 1/3 is the share of the pot.
   */
  function showdown3(pl, rq, rr, table, below, tiedQ, upToR, upTo, out) {
    const n = size[pl];
    const q = (pl + 1) % 3;
    const r = (pl + 2) % 3;
    const P = table[pl];
    const Q = table[q];
    const R = table[r];
    const { order: oP, c1: p1, c2: p2, strength } = P;
    const { order: oQ, c1: q1, c2: q2 } = Q;
    const { order: oR, c1: r1, c2: r2 } = R;
    clear();
    let j = Q.first;
    let m = R.first;
    const addQ = (end) => {
      for (; j < end; j += 1) {
        const w = rq[oQ[j]];
        if (w === 0) continue;
        const x = q1[j];
        const y = q2[j];
        TA += w; SA[x] += w; SA[y] += w; RA[x * D + y] = w; RA[y * D + x] = w;
        W += w * (SB[x] + SB[y]);
        note(nA, pA, wA, x, y, w);
        const t = w * RB[x * D + y];
        if (t !== 0) { E += t; EC[x] += t; EC[y] += t; }
      }
    };
    const addR = (end) => {
      for (; m < end; m += 1) {
        const w = rr[oR[m]];
        if (w === 0) continue;
        const x = r1[m];
        const y = r2[m];
        TB += w; SB[x] += w; SB[y] += w; RB[x * D + y] = w; RB[y * D + x] = w;
        W += w * (SA[x] + SA[y]);
        note(nB, pB, wB, x, y, w);
        const t = w * RA[x * D + y];
        if (t !== 0) { E += t; EC[x] += t; EC[y] += t; }
      }
    };
    const read = (k) => {
      const c = p1[k];
      const d = p2[k];
      const x = RA[c * D + d];
      const y = RB[c * D + d];
      let cross = 0;
      let row = d * D;
      for (let z = c * ROW, to = z + nB[c]; z < to; z += 1) { const e = pB[z]; cross += wB[z] * (RA[row + e] - SA[e]); }
      row = c * D;
      for (let z = d * ROW, to = z + nB[d]; z < to; z += 1) { const e = pB[z]; cross += wB[z] * (RA[row + e] - SA[e]); }
      for (let z = c * ROW, to = z + nA[c]; z < to; z += 1) cross -= wA[z] * SB[pA[z]];
      for (let z = d * ROW, to = z + nA[d]; z < to; z += 1) cross -= wA[z] * SB[pA[z]];
      const sc = SA[c];
      const sd = SA[d];
      const tc = SB[c];
      const td = SB[d];
      return (TA - sc - sd + x) * (TB - tc - td + y)
        - (W + 2 * (EC[c] + EC[d]) + cross - (sc - x) * (tc - y) - (sd - x) * (td - y)) + E + x * y;
    };
    // q's hands equal to h (positions from..to of its order) with what r has weaker, all apart.
    const equalQ = (k, from, to) => {
      const c = p1[k];
      const d = p2[k];
      const rest = TB - SB[c] - SB[d] + RB[c * D + d];
      let total = 0;
      for (let s = from; s < to; s += 1) {
        const w = rq[oQ[s]];
        const x = q1[s];
        const y = q2[s];
        if (w === 0 || x === c || x === d || y === c || y === d) continue;
        total += w * (rest - SB[x] - SB[y] + RB[x * D + y] + RB[c * D + x] + RB[c * D + y] + RB[d * D + x] + RB[d * D + y]);
      }
      return total;
    };
    const [qBelow, qAbove, rBelow, rAbove] = [P.below[q], P.above[q], P.below[r], P.above[r]];
    const all = below + upToR + upTo;
    for (let k = 0; k < P.first; k += 1) out[oP[k]] = 0;
    for (let k = P.first; k < n;) {
      let end = k + 1;
      while (end < n && strength[end] === strength[k]) end += 1;
      addQ(qBelow[k]);
      addR(rBelow[k]);
      const equalToQ = qAbove[k] > qBelow[k];
      const equalToR = rAbove[k] > rBelow[k];
      if (!equalToQ && !equalToR) {
        for (let g = k; g < end; g += 1) out[oP[g]] = all * read(g);
      } else {
        for (let g = k; g < end; g += 1) out[oP[g]] = below * read(g) + (equalToQ ? tiedQ * equalQ(g, qBelow[k], qAbove[k]) : 0);
        if (equalToR) addR(rAbove[k]);
        for (let g = k; g < end; g += 1) out[oP[g]] += upToR * read(g);
        if (equalToQ) addQ(qAbove[k]);
        for (let g = k; g < end; g += 1) out[oP[g]] += upTo * read(g);
      }
      k = end;
    }
  }

  // ------------------------------------------------------------ who wins when pl does not (a general utility only)
  const under = general ? new Float64Array(maxN) : null;
  const underWith = general ? new Float64Array(maxN * D) : null;
  const [F1, G, QS] = general ? Array.from({ length: 3 }, () => new Float64Array(D)) : [];
  const F2 = general ? new Float64Array(D * D) : null;
  const H = general ? new Float64Array(D * D) : null;
  const [first, second] = general ? [new Float64Array(maxN), new Float64Array(maxN)] : [];

  /**
   * out[h] = the mass where opponent q beats opponent r, and h too when pl is still in (`live`).
   * For each hand j of q the hands of r it beats are summed first (all of them, and those with a given card); these are then
   * added over j from the strongest down, and read for h with the j's that share a card with it taken out.
   */
  function beats(pl, q, rq, rr, table, live, out) {
    const r = 3 - pl - q;
    const reachQ = q === (pl + 1) % 3 ? rq : rr;
    const reachR = q === (pl + 1) % 3 ? rr : rq;
    const P = table[pl];
    const Q = table[q];
    const R = table[r];
    SB.fill(0); RB.fill(0);
    TB = 0;
    const weaker = Q.below[r];
    let m = R.first;
    for (let s = Q.first; s < size[q]; s += 1) {
      for (const end = weaker[s]; m < end; m += 1) {
        const w = reachR[R.order[m]];
        if (w === 0) continue;
        const x = R.c1[m];
        const y = R.c2[m];
        TB += w; SB[x] += w; SB[y] += w; RB[x * D + y] = w; RB[y * D + x] = w;
      }
      if (reachQ[Q.order[s]] === 0) continue;
      const x = Q.c1[s];
      const y = Q.c2[s];
      under[s] = TB - SB[x] - SB[y] + RB[x * D + y];
      const row = s * D;
      for (let c = 0; c < D; c += 1) underWith[row + c] = SB[c] - RB[x * D + c] - RB[y * D + c];
      underWith[row + x] = 0;
      underWith[row + y] = 0;
    }
    // Over the j's added: F = sum of reach x under, F1 and F2 of those with one card and with two; G[c] = sum of reach x
    // underWith[c], H[x][c] of those with card x. QT and QS: the reach of the j's stronger than h.
    let F = 0;
    let QT = 0;
    F1.fill(0); F2.fill(0); G.fill(0); H.fill(0); QS.fill(0);
    let s = size[q];
    const addUnder = (end) => {
      while (s > end) {
        s -= 1;
        const w = reachQ[Q.order[s]];
        if (w === 0) continue;
        const x = Q.c1[s];
        const y = Q.c2[s];
        const t = w * under[s];
        F += t; F1[x] += t; F1[y] += t; F2[x * D + y] = t; F2[y * D + x] = t;
        const row = s * D;
        const [rowX, rowY] = [x * D, y * D];
        for (let c = 0; c < D; c += 1) { const u = w * underWith[row + c]; G[c] += u; H[rowX + c] += u; H[rowY + c] += u; }
      }
    };
    if (!live) addUnder(Q.first);
    let z = size[q];
    const stronger = P.above[q];
    for (let k = size[pl] - 1; k >= P.first; k -= 1) {
      if (live) addUnder(stronger[k]);
      for (const end = stronger[k]; z > end;) { z -= 1; const w = reachQ[Q.order[z]]; QT += w; QS[Q.c1[z]] += w; QS[Q.c2[z]] += w; }
      const c = P.c1[k];
      const d = P.c2[k];
      // The last term: r's hand with h's own two cards was taken out twice of what every j stronger than it beats.
      out[P.order[k]] = F - F1[c] - F1[d] + F2[c * D + d] - (G[c] - H[d * D + c]) - (G[d] - H[c * D + d]) + RB[c * D + d] * (QT - QS[c] - QS[d]);
    }
    for (let k = 0; k < P.first; k += 1) out[P.order[k]] = 0;
  }

  /**
   * out[h] = the value of an end to pl under any utility: `u[W]` is its value when the players of the set W (bits) share the
   * pot, `alive` the players still in, `mass` pairMass of these reaches. With one player left the pot is its own.
   * The masses are summed so that they only ever multiply differences of values: an error in one is an error of what the
   * outcomes differ by, not of what they are.
   */
  function outcomes(pl, alive, u, rq, rr, mass, table, out) {
    const n = size[pl];
    const [me, bitQ, bitR] = [1 << pl, 1 << ((pl + 1) % 3), 1 << ((pl + 2) % 3)];
    if (alive === me || alive === bitQ || alive === bitR) {
      const value = u[alive];
      for (let i = 0; i < n; i += 1) out[i] = value * mass[i];
      return;
    }
    const others = alive & ~me;
    if ((alive & me) && others !== (bitQ | bitR)) {
      const q = others === bitQ ? (pl + 1) % 3 : (pl + 2) % 3;
      const [lose, tie] = [u[others], u[alive]];
      showdown2(pl, q, rq, rr, table, u[me] - tie, tie - lose, out);
      for (let i = 0; i < n; i += 1) out[i] += lose * mass[i];
      return;
    }
    // Both opponents are in. What pl has when it wins nothing depends on which of them wins.
    const lose = u[bitQ | bitR];
    const [byQ, byR] = [u[bitQ] - lose, u[bitR] - lose];
    const live = (alive & me) !== 0;
    if (live) {
      const all = u[alive];
      const withR = u[me | bitR];
      showdown3(pl, rq, rr, table, u[me] - withR, u[me | bitQ] - all, withR - all, all - lose, out);
    } else out.fill(0, 0, n);
    if (byQ !== 0) { beats(pl, (pl + 1) % 3, rq, rr, table, live, first); for (let i = 0; i < n; i += 1) out[i] += byQ * first[i]; }
    if (byR !== 0) { beats(pl, (pl + 2) % 3, rq, rr, table, live, second); for (let i = 0; i < n; i += 1) out[i] += byR * second[i]; }
    for (let i = 0; i < n; i += 1) out[i] += lose * mass[i];
  }

  return {
    tableFor, pairMass, exactMass, outcomes, beats,
    /** The share of the pot of each hand against q's alone, and against both. */
    share2: (pl, q, rq, rr, table, out) => showdown2(pl, q, rq, rr, table, 1 / 2, 1 / 2, out),
    share3: (pl, rq, rr, table, out) => showdown3(pl, rq, rr, table, 1 / 2, 1 / 6, 1 / 6, 1 / 3, out),
    get tableBytes() { return tableBytes; },
  };
}

/** The weight of all deals of three hands that share no card: exactly 0 when there is none. */
export function tripleMass(hands) {
  const mass = new Float64Array(hands[0].c1.length);
  createTerminals({ hands, board: [] }).exactMass(0, hands[1].weight, hands[2].weight, mass);
  let total = 0;
  for (let i = 0; i < mass.length; i += 1) total += hands[0].weight[i] * mass[i];
  return total;
}
