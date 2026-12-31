// What the ends of a three-handed subgame are worth, hand by hand (pure).
//
// For a hand h of player `pl` an end sums over the pairs of hands (j, k) of the two others, q = pl + 1 and r = pl + 2 (mod
// 3), that share no card with h or with each other, each weighted by the product of their reaches. The pairs are not
// walked: the sum is taken over all of them and those that share a card are taken out by sums per card and per two cards
// (inclusion and exclusion). The sums are kept up as hands are added, so that reading one for a hand takes the same few
// steps whatever is in: an end costs the pairs of hands that share a card, once. A showdown adds the opponents' hands in
// order of strength and reads on the way; what ties is walked pair by pair, so it costs the pairs of equal strength too, which are
// all of them on a board that everybody plays.
//
// Taking out leaves a rounding error that goes with the product of the two reaches, however little is left (how much: EXACT_BELOW,
// NOTHING). The traversal lives with it where something is left: its values are divided by the weight of all deals, which a spot has
// enough of (threeway-spot.js). Where nothing is, it does not: a mass of no pair at all is exactly 0 here (NOTHING), or a hand
// that cannot be dealt with anything would take one action over another for the sake of a remainder. Whoever divides hand by hand
// asks for exactMass.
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
 *   U of c and d, at most 4 P together                                 4 x 102
 *   E                                                                  n
 *   EC of c and d, twice, at most 4 P                                  4 x 51
 *   M of c and d, both ways, of at most 102 pairs                      102
 *   the two products of what holds c and what holds d                  2 x 103
 *   a b, and the twelve last steps between numbers below 7 P           1 + 84
 * Together 3 n + 1,518, for the most hands 5,046 u = 5.7e-13. So a mass that is not summed again, more than 1e-3 of P, is off by at
 * most 5.7e-10 of itself. One that is summed again is off by less: its rests, (n + 102) u of what they are taken from, are held to
 * the same share: 1.5e-10.
 */
const EXACT_BELOW = 1e-3;
/**
 * A mass read on the way through a showdown that is more than this share of P is a mass of something; one that is not may be what
 * rounding leaves of nothing, and it is found out which. How far such a mass can be off, counted as above:
 *   both reaches added side by side, each long sum in two levels (LEVEL)
 *     the two totals 480, W 652, the four U 1,304, EC 212, M 206, products 420, last steps 90, E n                    4,540
 *     with one player's hands all in from the start, in one row                                          + 1,326     5,866
 *   pairs as strong as each other: the total 240, by card 480, a hand's own n + 104, last steps 100                   2,100
 *   pairs of which q has the stronger: 380 + 600, the pairs by the weaker one's card 500 + 1,720, both cards 1,320    4,520
 *   pairs of which r has the stronger: all, less those two                                                           11,162
 *   what one of them is more than it was before                                                                     22,325
 * A showdown takes one or two of these from another; with those subtractions that is up to 11,733. The largest, 22,325, is 2.5e-12.
 * Where there is a side pot (sideParts) the pairs of the one hand that is contended with alone, 5,866, less what is in them of the pairs
 * so far, 4,540, less what q has grown by, 9,041: 19,449 with the two subtractions; and that taken from two of the first kinds again, 29,857,
 * which is 3.3e-12.
 */
const NOTHING = 4e-12;
/**
 * Two reaches can be so small that their product is not held in full (below 1e-308), and then what rounding leaves is no share of it:
 * at most half of 5e-324 a step. A mass that is not above this either is not told from nothing by its size. (It changes no bit of a
 * limit that is above 1e-284.)
 */
const TINIEST = 1e-300;
/** Hands that are added to the lower level of a long sum before it goes into the upper one. */
const LEVEL = 128;
/** Steps a showdown looks for pairs before it has them counted instead. It decides what is faster, not what comes out. */
const LOOKS = 16384;
/**
 * Whether a share worked out from these masses is at least `least`. One that is exactly the least counts, on whichever side of
 * it rounding leaves it. A share is one sum of such masses over another, or over a product of reaches: it is off by at most
 * 2 x 5.7e-10 = 1.2e-9 of itself (EXACT_BELOW), and 1e-8 is allowed.
 */
const SHARE_ROUNDING = 1e-8;
export const atLeast = (share, least) => share >= least * (1 - SHARE_ROUNDING);

/** Fixed bytes of the arrays createTerminals makes for hands of at most `maxN` a player (`general`: with `orders`; `sided`: with its three more). */
export const terminalBytes = (maxN, general, sided = false) => 8 * (6 * D + 4 * D * D + (4 + 4) * maxN) + 2 * (D + D * ROW) + 3 * (6 * maxN + 2)
  + (general ? 8 * (7 * D + 6 * D * D + (3 + 6) * maxN) + D + (sided ? 8 * (3 + 3) * maxN : 0) : 0);

/**
 * The arithmetic of the ends for the hands of a spot. `rq` and `rr` are always the reaches of pl + 1 and pl + 2, vectors
 * over their hands; `table` is tableFor of the cards dealt, and a hand that holds a dealt card must have no reach. Results
 * go into `out`, over pl's hands. `sided`: some end has a side pot (it matters under a general utility alone). `looks`: LOOKS, for tests.
 */
export function createTerminals({ hands, board, general = false, sided = false, looks = LOOKS }) {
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
  // A and B: the hands of q and of r added so far. T: their reach; S[c]: of those that hold card c; R[c x D + d]: of the hand (c, d).
  // Of the pairs (one of A, one of B): W = sum over the cards of SA x SB; U[c] = sum over A's hands {c, x} of their reach x SB[x],
  // and the other way round; E: both hold the same two cards, EC[c] those with card c among them; M[c x D + d] = sum over the cards x
  // of A's {c, x} x B's {x, d}. T, W and U are long sums: `low` is their lower level.
  const SA = new Float64Array(D);
  const SB = new Float64Array(D);
  const RA = new Float64Array(D * D);
  const RB = new Float64Array(D * D);
  const U = new Float64Array(D);
  const lowU = new Float64Array(D);
  const EC = new Float64Array(D);
  const M = new Float64Array(D * D);
  let [TA, TB, W, E] = [0, 0, 0, 0];
  let [lowTA, lowTB, lowW] = [0, 0, 0];
  let added = 0;
  // Per card, the hands that hold it: the other card.
  const nA = new Uint8Array(D);
  const nB = new Uint8Array(D);
  const pA = new Uint8Array(D * ROW);
  const pB = new Uint8Array(D * ROW);

  function reset() {
    for (const sums of [SA, SB, RA, RB, U, lowU, EC, M, nA, nB]) sums.fill(0);
    TA = 0; TB = 0; W = 0; E = 0; lowTA = 0; lowTB = 0; lowW = 0; added = 0;
  }
  const list = (n, partner, x, y) => { partner[x * ROW + n[x]] = y; n[x] += 1; partner[y * ROW + n[y]] = x; n[y] += 1; };
  function lift() {
    added = 0;
    TA += lowTA; TB += lowTB; W += lowW;
    lowTA = 0; lowTB = 0; lowW = 0;
    for (let c = 0; c < D; c += 1) { U[c] += lowU[c]; lowU[c] = 0; }
  }
  // The hand {x, y} of A, with everything of B that shares a card with it. (`list` makes it one that B's hands will look at.)
  function addA(x, y, w) {
    lowTA += w;
    const sx = SB[x];
    const sy = SB[y];
    SA[x] += w; SA[y] += w; RA[x * D + y] = w; RA[y * D + x] = w;
    lowW += w * (sx + sy); lowU[x] += w * sy; lowU[y] += w * sx;
    const same = w * RB[x * D + y];
    if (same !== 0) { E += same; EC[x] += same; EC[y] += same; }
    const rowX = x * D;
    const rowY = y * D;
    for (let k = x * ROW, end = k + nB[x]; k < end; k += 1) { const e = pB[k]; const v = w * RB[rowX + e]; lowU[e] += v; M[rowY + e] += v; }
    for (let k = y * ROW, end = k + nB[y]; k < end; k += 1) { const e = pB[k]; const v = w * RB[rowY + e]; lowU[e] += v; M[rowX + e] += v; }
    if ((added += 1) === LEVEL) lift();
  }
  function addB(x, y, w) {
    lowTB += w;
    const sx = SA[x];
    const sy = SA[y];
    SB[x] += w; SB[y] += w; RB[x * D + y] = w; RB[y * D + x] = w;
    lowW += w * (sx + sy); lowU[x] += w * sy; lowU[y] += w * sx;
    const same = w * RA[x * D + y];
    if (same !== 0) { E += same; EC[x] += same; EC[y] += same; }
    const rowX = x * D;
    const rowY = y * D;
    for (let k = x * ROW, end = k + nA[x]; k < end; k += 1) { const e = pA[k]; const v = w * RA[rowX + e]; lowU[e] += v; M[rowY + e] += v; }
    for (let k = y * ROW, end = k + nA[y]; k < end; k += 1) { const e = pA[k]; const v = w * RA[rowY + e]; lowU[e] += v; M[rowX + e] += v; }
    if ((added += 1) === LEVEL) lift();
  }
  // The same hands while the other side has none: there is nothing to share a card with.
  function firstA(x, y, w) { TA += w; SA[x] += w; SA[y] += w; RA[x * D + y] = w; RA[y * D + x] = w; list(nA, pA, x, y); }
  function firstB(x, y, w) { TB += w; SB[x] += w; SB[y] += w; RB[x * D + y] = w; RB[y * D + x] = w; list(nB, pB, x, y); }

  /**
   * The mass of the pairs so far that can be dealt with {c, d}: of all without c and d, those that share a card taken out. A pair that
   * shares both its cards is in W twice, hence E; W, U and M count what holds c or d too, which is why those come back in.
   */
  function read(c, d) {
    const a = RA[c * D + d];
    const b = RB[c * D + d];
    const ac = SA[c];
    const ad = SA[d];
    const bc = SB[c];
    const bd = SB[d];
    return (TA + lowTA - ac - ad + a) * (TB + lowTB - bc - bd + b)
      - ((W + lowW) - ((U[c] + lowU[c]) + (U[d] + lowU[d])) + 2 * (EC[c] + EC[d]) + M[c * D + d] + M[d * D + c] - (ac - a) * (bc - b) - (ad - a) * (bd - b))
      + E + a * b;
  }

  // ------------------------------------------------------------ is a mass 0, or only small?
  // A mass is a mass of no pair, and 0, when none of the hands that have a reach can be dealt together with {c, d} in the order it is
  // about. What was read says so only when it is more than NOTHING; the rest is looked up, hand by hand, `looks` steps a showdown.
  // What those do not settle waits: its part of the result stays out, and the same sums are taken again over reaches of 1. They are
  // whole numbers below 2^53, so the same subtractions give the number of pairs to the unit, and what has any goes in after all.
  // What was read stays as it was read whatever comes of it: other masses are taken from it. Only the result has the 0.
  // It is the nothing that is made exact, not the little: a mass of some pair goes in as it was read, and one that is below what rounding
  // leaves may have been read as 0 or with the wrong sign. Whoever divides by it asks for exactMass.
  const hold = [0, 1, 2].map(() => ({ count: 0, c1: new Uint8Array(maxN), c2: new Uint8Array(maxN), at: new Uint16Array(maxN), before: new Uint16Array(maxN + 1) }));
  const PARTS = general ? (sided ? 13 : 10) : 4;
  const MASS = 0;
  const waiting = new Float64Array(PARTS * maxN);
  const ones = [new Float64Array(maxN), new Float64Array(maxN)];
  let anyWaits = false;
  let counting = false;
  let steps = 0;
  let unlisted = null;

  // The hands of p with a reach, in `order` (null: as they are): their cards, their places, and how many come before a place.
  function listHands(p, { c1, c2, order = null, first = 0 }, reach) {
    const to = hold[p];
    let count = 0;
    for (let k = 0; k < size[p]; k += 1) {
      to.before[k] = count;
      if (k < first || reach[order === null ? k : order[k]] === 0) continue;
      to.c1[count] = c1[k]; to.c2[count] = c2[k]; to.at[count] = k;
      count += 1;
    }
    to.before[size[p]] = count;
    to.count = count;
  }
  // Whether one of X's hands fromX..toX and one of Y's fromY..toY can be dealt with {c, d}: 1, 0, or -1 when the steps have run out.
  function meet(c, d, X, fromX, toX, Y, fromY, toY) {
    if (toY <= fromY) return 0;
    for (let i = fromX; i < toX; i += 1) {
      if ((steps -= 1) < 0) return -1;
      const x = X.c1[i];
      const y = X.c2[i];
      if (x === c || x === d || y === c || y === d) continue;
      for (let k = fromY; k < toY; k += 1) {
        if ((steps -= 1) < 0) return -1;
        const u = Y.c1[k];
        const v = Y.c2[k];
        if (u !== x && u !== y && v !== x && v !== y && u !== c && u !== d && v !== c && v !== d) return 1;
      }
    }
    return 0;
  }
  // The same of the hands of X and those of Y that are weaker (`below`: how many places of Y's order are), or as strong (from
  // `below` to `above`). `floor`: of the weaker ones, only those from this place on.
  function meetInOrder(c, d, X, fromX, toX, Y, below, above, floor = 0) {
    for (let i = fromX; i < toX; i += 1) {
      if ((steps -= 1) < 0) return -1;
      const place = X.at[i];
      const found = above === null ? meet(c, d, X, i, i + 1, Y, Y.before[floor], Y.before[below[place]]) : meet(c, d, X, i, i + 1, Y, Y.before[below[place]], Y.before[above[place]]);
      if (found !== 0) return found;
    }
    return 0;
  }
  const oneOf = (a, b) => (a === 1 || b === 1 ? 1 : Math.min(a, b));
  // What a part of hand k's result comes to, by what `meet` found; and when it is counted, by how many pairs there are.
  function settle(found, part, k, value) {
    if (found === 1) return value;
    if (found === -1) { waiting[part * maxN + k] = value; anyWaits = true; }
    return 0;
  }
  function release(part, k, pairs) {
    const at = part * maxN + k;
    const value = waiting[at];
    waiting[at] = 0;
    return pairs > 0 ? value : 0;
  }
  const waits = (part, k) => waiting[part * maxN + k] !== 0;
  // `pass(rq, rr)` adds the hands and reads them; again with reaches of 1 if anything waits after it.
  function settled(q, r, rq, rr, pass) {
    steps = looks;
    anyWaits = false;
    pass(rq, rr);
    if (!anyWaits) return;
    for (let k = 0; k < size[q]; k += 1) ones[0][k] = rq[k] === 0 ? 0 : 1;
    for (let k = 0; k < size[r]; k += 1) ones[1][k] = rr[k] === 0 ? 0 : 1;
    counting = true;
    pass(ones[0], ones[1]);
    counting = false;
  }
  // (A vector of reaches can be longer than the hands it is of.)
  const product = (q, r, rq, rr) => {
    let [a, b] = [0, 0];
    for (let k = 0; k < size[q]; k += 1) a += rq[k];
    for (let k = 0; k < size[r]; k += 1) b += rr[k];
    return a * b;
  };

  // The mass of every hand once both are in.
  function readMass(pl, q, r, out) {
    const { c1, c2 } = hands[pl];
    const nothing = TINIEST + NOTHING * (TA + lowTA) * (TB + lowTB);
    for (let i = 0; i < size[pl]; i += 1) {
      const m = read(c1[i], c2[i]);
      if (counting) { if (waits(MASS, i) && release(MASS, i, m) === 0) out[i] = 0; continue; }
      out[i] = m;
      if (m > nothing || m === 0) continue;
      if (unlisted !== null) { listHands(q, hands[q], unlisted[0]); listHands(r, hands[r], unlisted[1]); unlisted = null; }
      const found = meet(c1[i], c2[i], hold[q], 0, hold[q].count, hold[r], 0, hold[r].count);
      if (found === 0) out[i] = 0;
      else settle(found, MASS, i, 1);
    }
  }

  /** out[h] = the weight of the pairs of the opponents' hands that can be dealt with h. */
  function pairMass(pl, rq, rr, out) {
    const [q, r] = [(pl + 1) % 3, (pl + 2) % 3];
    unlisted = [rq, rr];
    settled(q, r, rq, rr, (a, b) => sumPairs(pl, q, r, a, b, out));
    unlisted = null;
  }
  function sumPairs(pl, q, r, rq, rr, out) {
    reset();
    const { c1: a1, c2: a2 } = hands[q];
    const { c1: b1, c2: b2 } = hands[r];
    // All of A first: with nothing of B there is nothing to walk.
    for (let j = 0; j < size[q]; j += 1) if (rq[j] !== 0) firstA(a1[j], a2[j], rq[j]);
    for (let k = 0; k < size[r]; k += 1) {
      const w = rr[k];
      if (w === 0) continue;
      const x = b1[k];
      const y = b2[k];
      TB += w; SB[x] += w; SB[y] += w; RB[x * D + y] = w; RB[y * D + x] = w;
      const same = w * RA[x * D + y];
      if (same !== 0) { E += same; EC[x] += same; EC[y] += same; }
      const rowX = x * D;
      const rowY = y * D;
      for (let z = x * ROW, end = z + nA[x]; z < end; z += 1) { const e = pA[z]; M[rowY + e] += w * RA[rowX + e]; }
      for (let z = y * ROW, end = z + nA[y]; z < end; z += 1) { const e = pA[z]; M[rowX + e] += w * RA[rowY + e]; }
    }
    for (let c = 0; c < D; c += 1) {
      W += SA[c] * SB[c];
      const row = c * D;
      for (let x = 0; x < 52; x += 1) U[c] += RA[row + x] * SB[x] + RB[row + x] * SA[x];
    }
    readMass(pl, q, r, out);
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
  const below = new Float64Array(maxN);
  const upTo = new Float64Array(maxN);
  const tieS = new Float64Array(D);
  const tieR = new Float64Array(D * D);
  /**
   * out[h] = win x (pairs that h beats) + tie x (pairs of which h ties one and beats the other) - lose x (pairs that beat h). In chips
   * that is what h has of a pot over an equal part of it: the pairs that tie with h all round get an equal part, and are in none of the
   * three. Where everybody always ties, the result is 0 and not what is left of a pot after three have taken a third.
   * `rival`: the one opponent whose hand counts (the other's cards are out of the deck all the same), or -1 for both. `mass`: pairMass
   * of these reaches, or, if not `ready`, where it goes.
   */
  function showdown(pl, rival, rq, rr, table, win, tie, lose, mass, ready, out) {
    const [q, r] = [(pl + 1) % 3, (pl + 2) % 3];
    listHands(q, table[q], rq);
    listHands(r, table[r], rr);
    for (let i = 0; i < size[pl]; i += 1) out[i] = 0;
    settled(q, r, rq, rr, (a, b) => sumShowdown(pl, q, r, rival, a, b, table, win, tie, lose, mass, ready, out));
  }
  function sumShowdown(pl, q, r, rival, rq, rr, table, win, tie, lose, mass, ready, out) {
    const n = size[pl];
    const { order, c1, c2, strength, first, below: weaker, above: notStronger } = table[pl];
    const [Q, R] = [hold[q], hold[r]];
    const [orderQ, orderR] = [table[q].order, table[r].order];
    const [weakerQ, weakerR, notStrongerQ, notStrongerR] = [weaker[q], weaker[r], notStronger[q], notStronger[r]];
    const [liveQ, liveR] = [rival !== r, rival !== q];
    const nothing = TINIEST + NOTHING * product(q, r, rq, rr);
    let [j, k] = [0, 0];
    reset();
    // One whose hand does not count is in from the start.
    if (!liveQ) for (; j < Q.count; j += 1) firstA(Q.c1[j], Q.c2[j], rq[orderQ[Q.at[j]]]);
    if (!liveR) for (; k < R.count; k += 1) firstB(R.c1[k], R.c2[k], rr[orderR[R.at[k]]]);
    const addQ = (to) => { for (; j < to; j += 1) { const x = Q.c1[j]; const y = Q.c2[j]; addA(x, y, rq[orderQ[Q.at[j]]]); if (liveR) list(nA, pA, x, y); } };
    const addR = (to) => { for (; k < to; k += 1) { const x = R.c1[k]; const y = R.c2[k]; addB(x, y, rr[orderR[R.at[k]]]); if (liveQ) list(nB, pB, x, y); } };
    for (let from = first; from < n;) {
      let end = from + 1;
      while (end < n && strength[end] === strength[from]) end += 1;
      const lowQ = liveQ ? Q.before[weakerQ[from]] : Q.count;
      const highQ = liveQ ? Q.before[notStrongerQ[from]] : Q.count;
      const lowR = liveR ? R.before[weakerR[from]] : R.count;
      const highR = liveR ? R.before[notStrongerR[from]] : R.count;
      addQ(lowQ);
      addR(lowR);
      const some = j > 0 && k > 0;
      for (let g = from; g < end; g += 1) {
        const c = c1[g];
        const d = c2[g];
        const m = some ? read(c, d) : 0;
        below[g] = m;
        upTo[g] = m;
        if (counting) { if (waits(1, g)) out[order[g]] += release(1, g, m); }
        else if (m > nothing) out[order[g]] += win * m;
        else if (m !== 0) out[order[g]] += settle(meet(c, d, Q, 0, lowQ, R, 0, lowR), 1, g, win * m);
      }
      if (highQ > lowQ || highR > lowR) {
        addR(highR);
        addQ(highQ);
        const both = tie !== 0 && highQ > lowQ && highR > lowR;
        let tieT = 0;
        if (both) for (let z = lowR; z < highR; z += 1) { const w = rr[orderR[R.at[z]]]; const x = R.c1[z]; const y = R.c2[z]; tieT += w; tieS[x] += w; tieS[y] += w; tieR[x * D + y] = w; tieR[y * D + x] = w; }
        for (let g = from; g < end; g += 1) {
          const c = c1[g];
          const d = c2[g];
          upTo[g] = read(c, d);
          if (tie === 0) continue;
          // The pairs that both tie with h, hand by hand of q.
          let all = 0;
          if (both) {
            const rest = tieT - tieS[c] - tieS[d] + tieR[c * D + d];
            for (let z = lowQ; z < highQ; z += 1) {
              const x = Q.c1[z];
              const y = Q.c2[z];
              if (x === c || x === d || y === c || y === d) continue;
              all += rq[orderQ[Q.at[z]]] * (rest - tieS[x] - tieS[y] + tieR[x * D + y] + tieR[c * D + x] + tieR[c * D + y] + tieR[d * D + x] + tieR[d * D + y]);
            }
          }
          const m = upTo[g] - below[g] - all;
          if (counting) { if (waits(2, g)) out[order[g]] += release(2, g, m); }
          else if (m > nothing) out[order[g]] += tie * m;
          else if (m !== 0) out[order[g]] += settle(oneOf(meet(c, d, Q, lowQ, highQ, R, 0, lowR), meet(c, d, R, lowR, highR, Q, 0, lowQ)), 2, g, tie * m);
        }
        if (both) for (let z = lowR; z < highR; z += 1) { const x = R.c1[z]; const y = R.c2[z]; tieS[x] = 0; tieS[y] = 0; tieR[x * D + y] = 0; tieR[y * D + x] = 0; }
      }
      from = end;
    }
    if (!ready || counting) { addQ(Q.count); addR(R.count); }
    if (!ready) readMass(pl, q, r, mass);
    for (let g = first; g < n; g += 1) {
      const c = c1[g];
      const d = c2[g];
      if (counting) { if (waits(3, g)) out[order[g]] += release(3, g, read(c, d) - upTo[g]); continue; }
      const m = mass[order[g]] - upTo[g];
      if (m > nothing) { out[order[g]] -= lose * m; continue; }
      if (m === 0) continue;
      const highQ = liveQ ? Q.before[notStrongerQ[g]] : Q.count;
      const highR = liveR ? R.before[notStrongerR[g]] : R.count;
      out[order[g]] += settle(oneOf(meet(c, d, Q, highQ, Q.count, R, 0, R.count), meet(c, d, R, highR, R.count, Q, 0, highQ)), 3, g, -lose * m);
    }
  }

  // ------------------------------------------------------------ every order of the three hands (a general utility)
  // Of the pairs so far, those of which A's hand is the stronger (G) and those as strong as each other (X), each with what is needed to
  // read it for {c, d}. Each pair is met once: a hand of A with the weaker ones of B when it is added, one of B with its equals of A.
  const make = (count, length) => (general ? Array.from({ length: count }, () => new Float64Array(length)) : []);
  // Totals and by one card, in two levels; by two cards.
  const [G1, lowG1, K, lowK, X1, lowX1, ties] = make(7, D);
  const [G2, GA, GB, GM, GZ, X2] = make(6, D * D);
  const [lastR, lastX, lastG] = make(3, maxN);
  const tied = new Uint8Array(general ? D : 0);
  let [G, lowG, X, lowX, addedPairs] = [0, 0, 0, 0, 0];
  function resetOrders() {
    for (const sums of [G1, lowG1, K, lowK, X1, lowX1, G2, GA, GB, GM, GZ, X2, lastR, lastX, lastG]) sums.fill(0);
    G = 0; lowG = 0; X = 0; lowX = 0; addedPairs = 0;
  }
  function liftOrders() {
    if ((addedPairs += 1) < LEVEL) return;
    addedPairs = 0;
    G += lowG; lowG = 0; X += lowX; lowX = 0;
    for (let c = 0; c < D; c += 1) { G1[c] += lowG1[c]; lowG1[c] = 0; K[c] += lowK[c]; lowK[c] = 0; X1[c] += lowX1[c]; lowX1[c] = 0; }
  }
  // {x, y} of A, before it is added: every hand of B so far is weaker. G and G1 are over the pairs that share no card, by the cards of
  // A's hand; K[e], taken from TA x SB[e] when it is read, gathers what is not such a pair among those whose hand of B holds e.
  function strongerA(x, y, w) {
    const sx = SB[x];
    const sy = SB[y];
    // (B's hand of the same two cards is as strong, and not in yet.)
    const f = w * (TB + lowTB - sx - sy);
    lowG += f; lowG1[x] += f; lowG1[y] += f;
    const g = f - w * (sx + sy);
    G2[x * D + y] = g; G2[y * D + x] = g;
    lowK[x] += w * sx; lowK[y] += w * sy;
    const rowX = x * D;
    const rowY = y * D;
    for (let c = 0; c < 52; c += 1) { const v = w * SB[c]; GA[rowX + c] += v; GA[rowY + c] += v; }
    for (let k = x * ROW, end = k + nB[x]; k < end; k += 1) { const e = pB[k]; const v = w * RB[rowX + e]; lowK[e] += v; GM[rowY + e] += v; }
    for (let k = y * ROW, end = k + nB[y]; k < end; k += 1) { const e = pB[k]; const v = w * RB[rowY + e]; lowK[e] += v; GM[rowX + e] += v; }
    liftOrders();
  }
  // {x, y} of B, before it is added: no hand of A so far is stronger, and none of those pairs is one of G.
  function weakerB(x, y, w) {
    const v = w * (TA + lowTA);
    lowK[x] += v; lowK[y] += v;
    GB[x * D + y] = w * SA[x]; GB[y * D + x] = w * SA[y];
    const t = w * (TA + lowTA - SA[x] - SA[y] + RA[x * D + y]);
    GZ[x * D + y] = t; GZ[y * D + x] = t;
  }
  // {x, y} of B with the hands of A as strong, `from` to `to` of A's order: summed by card first.
  function equalB(x, y, w, reach, { order, c1, c2 }, from, to) {
    let total = 0;
    let count = 0;
    for (let k = from; k < to; k += 1) {
      const t = reach[order[k]];
      const u = c1[k];
      const v = c2[k];
      if (t === 0 || u === x || u === y || v === x || v === y) continue;
      if (ties[u] === 0) { tied[count] = u; count += 1; }
      if (ties[v] === 0) { tied[count] = v; count += 1; }
      ties[u] += t; ties[v] += t;
      const f = t * w;
      X2[u * D + v] += f; X2[v * D + u] += f;
    }
    for (let k = 0; k < count; k += 1) {
      const c = tied[k];
      total += ties[c];
      const f = ties[c] * w;
      ties[c] = 0;
      lowX1[c] += f; X2[c * D + x] += f; X2[x * D + c] += f; X2[c * D + y] += f; X2[y * D + c] += f;
    }
    if (total === 0) return;
    const f = (total / 2) * w;
    lowX += f; lowX1[x] += f; lowX1[y] += f; X2[x * D + y] += f; X2[y * D + x] += f;
  }
  const readEqual = (c, d) => (X + lowX) - (X1[c] + lowX1[c]) - (X1[d] + lowX1[d]) + X2[c * D + d];
  function readStronger(c, d) {
    const cd = c * D + d;
    const dc = d * D + c;
    const b = RB[cd];
    const all = TA + lowTA;
    const withC = all * SB[c] - (K[c] + lowK[c]);
    const withD = all * SB[d] - (K[d] + lowK[d]);
    const across = GA[cd] + GA[dc] - (SA[c] + SA[d]) * b + GB[cd] + GB[dc] - GM[cd] - GM[dc];
    return (G + lowG) - (G1[c] + lowG1[c]) - (G1[d] + lowG1[d]) + G2[cd] - withC - withD + across + b * (all - SA[c] - SA[d] + RA[cd]) - GZ[cd];
  }
  /**
   * out[h] = the sum over the nine orders of value x mass. By how the opponents' hands q and r stand to h and to each other:
   *   v[0] q < r < h   v[1] q = r < h   v[2] r < q < h   v[3] q = h > r   v[4] r = h > q   v[5] all equal
   *   v[6] q alone the best   v[7] r alone the best   v[8] q = r > h
   * Each has a mass of its own, read below h, up to h, and at the end; the pairs of which r is the stronger are what the others leave.
   * `compared`: false for one who has folded, whose value does not hang on its own hand: only the end is read. `mass`: where pairMass
   * of these reaches goes, or null. `split`: q alone the best is three orders, by how h stands to r (sideParts): v[6] h > r, v[9] h = r
   * and v[10] h < r. Then q can be either of the two others, and rq is its reach.
   */
  function orders(pl, v, compared, rq, rr, table, mass, out, q = (pl + 1) % 3, split = false) {
    const r = 3 - pl - q;
    listHands(q, table[q], rq);
    listHands(r, table[r], rr);
    for (let i = 0; i < size[pl]; i += 1) out[i] = 0;
    settled(q, r, rq, rr, (a, b) => {
      if (split) sumAgainst(pl, q, r, a, b, table);
      sumOrders(pl, q, r, v, compared, a, b, table, mass, out, split);
    });
  }
  // For each hand h the pairs, whatever q holds, of which r's hand is weaker than h, and of which it is not stronger.
  const [weakerR, upToR, wonQ] = [0, 1, 2].map(() => new Float64Array(general && sided ? maxN : 0));
  function sumAgainst(pl, q, r, rq, rr, table) {
    const n = size[pl];
    const { c1, c2, strength, first, below: weaker, above: notStronger } = table[pl];
    const [Q, R] = [hold[q], hold[r]];
    const [orderQ, orderR] = [table[q].order, table[r].order];
    reset();
    for (let j = 0; j < Q.count; j += 1) firstA(Q.c1[j], Q.c2[j], rq[orderQ[Q.at[j]]]);
    let k = 0;
    const addR = (to) => { for (; k < to; k += 1) addB(R.c1[k], R.c2[k], rr[orderR[R.at[k]]]); };
    for (let from = first; from < n;) {
      let end = from + 1;
      while (end < n && strength[end] === strength[from]) end += 1;
      addR(R.before[weaker[r][from]]);
      for (let g = from; g < end; g += 1) { weakerR[g] = k > 0 ? read(c1[g], c2[g]) : 0; upToR[g] = weakerR[g]; }
      if (notStronger[r][from] > weaker[r][from]) {
        addR(R.before[notStronger[r][from]]);
        for (let g = from; g < end; g += 1) upToR[g] = read(c1[g], c2[g]);
      }
      from = end;
    }
  }
  function sumOrders(pl, q, r, v, compared, rq, rr, table, mass, out, split) {
    const n = size[pl];
    const { order, c1, c2, strength, first, below: weaker, above: notStronger } = table[pl];
    const [tableQ, tableR] = [table[q], table[r]];
    const [Q, R] = [hold[q], hold[r]];
    const nothing = TINIEST + NOTHING * product(q, r, rq, rr);
    reset();
    resetOrders();
    let [j, k] = [tableQ.first, tableR.first];
    // Everything of a strength of at most `top`, by strength: q's hands with the weaker ones of r, then r's with their equals of q.
    const addUpTo = (top) => {
      for (;;) {
        const a = j < size[q] ? tableQ.strength[j] : Infinity;
        const b = k < size[r] ? tableR.strength[k] : Infinity;
        const now = a < b ? a : b;
        if (now > top || now === Infinity) return;
        const from = j;
        let end = j;
        while (end < size[q] && tableQ.strength[end] === now) end += 1;
        for (let z = from; z < end; z += 1) { const w = rq[tableQ.order[z]]; if (w !== 0) strongerA(tableQ.c1[z], tableQ.c2[z], w); }
        for (; j < end; j += 1) { const w = rq[tableQ.order[j]]; if (w !== 0) { addA(tableQ.c1[j], tableQ.c2[j], w); list(nA, pA, tableQ.c1[j], tableQ.c2[j]); } }
        for (; k < size[r] && tableR.strength[k] === now; k += 1) {
          const w = rr[tableR.order[k]];
          if (w === 0) continue;
          const x = tableR.c1[k];
          const y = tableR.c2[k];
          weakerB(x, y, w);
          if (from < end) equalB(x, y, w, rq, tableQ, from, end);
          liftOrders();
          addB(x, y, w);
          list(nB, pB, x, y);
        }
      }
    };
    // A mass m of the pairs whose stronger hand, X's, is at low..high of its order: the other's is weaker, or as strong.
    const part = (id, value, m, g, X, Y, low, high, under, over) => {
      if (value === 0) return 0;
      if (counting) return waits(id, g) ? release(id, g, m) : 0;
      if (m > nothing) return value * m;
      if (m === 0) return 0;
      return settle(meetInOrder(c1[g], c2[g], X, X.before[low], X.before[high], Y, under, over), id, g, value * m);
    };
    // The same of all the pairs that hand g beats, whichever of the two is the stronger.
    const beaten = (value, m, g, lowQ, highQ, lowR, highR) => {
      if (value === 0) return 0;
      if (counting) return waits(1, g) ? release(1, g, m) : 0;
      if (m > nothing) return value * m;
      if (m === 0) return 0;
      return settle(meet(c1[g], c2[g], Q, Q.before[lowQ], Q.before[highQ], R, R.before[lowR], R.before[highR]), 1, g, value * m);
    };
    const [weakerOfR, weakerOfQ, upToOfR] = [tableQ.below[r], tableR.below[q], tableQ.above[r]];
    // Reads every mass for hand g and gives those it has grown by since the last time their values: r stronger, equal, q stronger.
    const readParts = (id, g, valueR, valueX, valueG, lowQ, highQ, lowR, highR) => {
      const c = c1[g];
      const d = c2[g];
      const equal = readEqual(c, d);
      const stronger = readStronger(c, d);
      const all = read(c, d);
      const rest = all - equal - stronger;
      if (id === 1 && valueR === valueX && valueX === valueG) out[order[g]] += beaten(valueR, all, g, lowQ, highQ, lowR, highR);
      else out[order[g]] += part(id, valueR, rest - lastR[g], g, R, Q, lowR, highR, weakerOfQ, null)
        + part(id + 1, valueX, equal - lastX[g], g, Q, R, lowQ, highQ, weakerOfR, upToOfR)
        + part(id + 2, valueG, stronger - lastG[g], g, Q, R, lowQ, highQ, weakerOfR, null);
      if (split) {
        if (id === 1) { below[g] = all; upTo[g] = all; wonQ[g] = 0; }
        else if (id === 4) { upTo[g] = all; wonQ[g] = stronger - lastG[g]; }
        else sideParts(g, stronger - lastG[g], lowQ, highQ, lowR);
      }
      lastR[g] = rest; lastX[g] = equal; lastG[g] = stronger;
    };
    // q alone the best (`alone`), by how h stands to r. The pairs with a weaker hand of r are all there are of those, whatever q holds, less
    // the ones in which q is weaker than h or as strong; so with the ones as strong; and the rest have a hand of r between h and q.
    const sideParts = (g, alone, lowQ, highQ, lowR) => {
      const c = c1[g];
      const d = c2[g];
      const beats = weakerR[g] - below[g] - wonQ[g];
      const upToNow = upToR[g] - upTo[g];
      const place = weaker[r][g];
      const one = (id, value, m, look) => {
        if (value === 0) return 0;
        if (counting) return waits(id, g) ? release(id, g, m) : 0;
        if (m > nothing) return value * m;
        return m === 0 ? 0 : settle(look(), id, g, value * m);
      };
      const [fromQ, toQ] = [Q.before[lowQ], Q.before[highQ]];
      out[order[g]] += one(10, v[6], beats, () => meet(c, d, Q, fromQ, toQ, R, 0, R.before[place]))
        + one(11, v[9], upToNow - beats, () => meet(c, d, Q, fromQ, toQ, R, R.before[place], R.before[lowR]))
        + one(12, v[10], alone - upToNow, () => meetInOrder(c, d, Q, fromQ, toQ, R, weakerOfR, null, lowR));
    };
    for (let from = compared ? first : n; from < n;) {
      let end = from + 1;
      while (end < n && strength[end] === strength[from]) end += 1;
      const [lowQ, highQ, lowR, highR] = [weaker[q][from], notStronger[q][from], weaker[r][from], notStronger[r][from]];
      addUpTo(strength[from] - 1);
      for (let g = from; g < end; g += 1) readParts(1, g, v[0], v[1], v[2], tableQ.first, lowQ, tableR.first, lowR);
      if (highQ > lowQ || highR > lowR) {
        addUpTo(strength[from]);
        for (let g = from; g < end; g += 1) readParts(4, g, v[4], v[5], v[3], lowQ, highQ, lowR, highR);
      }
      from = end;
    }
    addUpTo(Number.MAX_SAFE_INTEGER);
    for (let g = first; g < n; g += 1) {
      readParts(7, g, v[7], v[8], split ? 0 : v[6], compared ? notStronger[q][g] : tableQ.first, size[q], compared ? notStronger[r][g] : tableR.first, size[r]);
    }
    if (mass !== null) readMass(pl, q, r, mass);
  }

  /**
   * out[h] = the value of an end to pl under any utility: `u[W]` is its value when the players of the set W (bits) share the
   * pot, `alive` the players still in, `mass` pairMass of these reaches (if not `ready`, a showdown that pl is in writes it there).
   */
  function outcomes(pl, alive, u, rq, rr, mass, table, out, ready = true) {
    const n = size[pl];
    const [me, bitQ, bitR] = [1 << pl, 1 << ((pl + 1) % 3), 1 << ((pl + 2) % 3)];
    const others = alive & ~me;
    if (alive === me || alive === bitQ || alive === bitR) {
      const value = u[alive];
      for (let i = 0; i < n; i += 1) out[i] = value * mass[i];
    } else if (others !== (bitQ | bitR)) {
      // Won, tied and lost each have their own mass: what is worth nothing leaves nothing, and a hand that meets only such pairs has 0.
      showdown(pl, others === bitQ ? (pl + 1) % 3 : (pl + 2) % 3, rq, rr, table, u[me], u[alive], -u[others], mass, ready, out);
    } else if (alive & me) {
      orders(pl, [u[me], u[me], u[me], u[me | bitQ], u[me | bitR], u[alive], u[bitQ], u[bitR], u[others]], true, rq, rr, table, ready ? null : mass, out);
    } else {
      // Which of the two wins is all that is left to pl.
      orders(pl, [u[bitR], u[others], u[bitQ], u[bitQ], u[bitR], u[others], u[bitQ], u[bitR], u[others]], false, rq, rr, table, null, out);
    }
  }

  /**
   * The same of a showdown of all three with a side pot. `values`: what the end is worth to pl, order by order (threeway-utility.js
   * sideOrders), and `short` the player who has put in less than the two who contend for it.
   */
  function sideOutcomes(pl, short, values, rq, rr, mass, table, out, ready = true) {
    const q = pl === short ? (pl + 1) % 3 : short;
    const [a, b] = q === (pl + 1) % 3 ? [rq, rr] : [rr, rq];
    orders(pl, values, true, a, b, table, ready ? null : mass, out, q, pl !== short);
  }

  return {
    tableFor, pairMass, exactMass, outcomes, sideOutcomes,
    /** What each hand has of a pot over an equal part of it, against `rival` alone and against both. `mass`, `ready`: as in showdown. */
    share2: (pl, rival, rq, rr, table, mass, ready, out) => showdown(pl, rival, rq, rr, table, 1 / 2, 0, 1 / 2, mass, ready, out),
    share3: (pl, rq, rr, table, mass, ready, out) => showdown(pl, -1, rq, rr, table, 2 / 3, 1 / 6, 1 / 3, mass, ready, out),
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
