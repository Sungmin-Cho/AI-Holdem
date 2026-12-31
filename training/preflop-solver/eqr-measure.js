// From solved flops to the share of the pot every hand class takes (#498 PR-C2, DESIGN §14.3.3 and §14.3.4). Pure.
//
// A heads-up flop solve gives each hand what it takes from the pot on one flop. A class's share is its mean over every flop,
// each hand weighted by the opposing range it can meet (`facing`) and each flop by how many flops it stands for up to suits.
// Only a few flops are solved, so the rest is filled by a curve of what is known of a hand without a solve: its chance
// against a random hand (h1), how far that moves on the turn and the river (h2), and its equity against the opposing range (q).
//
//   calibration   the curve is fitted on the solved flops, and what each class leaves of it there is added. The flops were chosen by
//                 their shape and the curve has seen them: nothing says this estimate is unbiased.
//   validation    the curve comes from elsewhere and the class totals are counted, not sampled: each flop drawn (in proportion to
//                 what it stands for) gives an estimate that is right on average, however wrong the curve is.
//
// + - * / and Math.sqrt only: the same input gives the same bytes on every engine.
import { HAND_CLASSES, cardStr, scoreCards } from '../../shared/poker-eval.js';
import { HANDS, HAND_A, HAND_B, HAND_CLASS, canonicalFlop } from './eqr-hands.js';
import { sha256Hex } from './identity.js';
import { invalid } from './errors.js';

export { HANDS, canonicalFlop, facingOf, handClass, handIndex, handShares } from './eqr-hands.js';

export const CLASSES = HAND_CLASSES.length;
/** The least weight a class has in the range of a flop solve: what a hand outside the range would take is wanted as well. */
export const RANGE_FLOOR = 0.0005;
/** Every this many runouts one is counted for the equity against a range (in the order of the deck, the first one included). */
export const EQUITY_STEP = 6;
/** The terms of the curve. */
export const TERMS = 21;

// ---- flops -------------------------------------------------------------------------------------------------------------
const nameOf = (cards) => cards.map(cardStr).join('');
let flops = null;
/** The 1755 flops up to suits, in the order of their names: [{ name, cards, count }]; the counts add up to 22100. */
export function flopClasses() {
  if (flops !== null) return flops;
  const seen = new Map();
  for (let a = 0; a < 52; a += 1) {
    for (let b = a + 1; b < 52; b += 1) {
      for (let c = b + 1; c < 52; c += 1) {
        const cards = canonicalFlop([a, b, c]);
        const name = nameOf(cards);
        const found = seen.get(name);
        if (found === undefined) seen.set(name, { name, cards: Object.freeze(cards), count: 1 }); else found.count += 1;
      }
    }
  }
  flops = Object.freeze([...seen.values()].map(Object.freeze).sort((x, y) => (x.name < y.name ? -1 : 1)));
  return flops;
}

/** The population of a draw: the flops but those named in `without` (canonical names), with their total count. */
export function flopPopulation(without = []) {
  const out = new Set(without);
  const list = flopClasses().filter((flop) => !out.has(flop.name));
  if (list.length !== flopClasses().length - out.size) throw invalid('a flop left out is named by its canonical cards');
  return Object.freeze({ flops: Object.freeze(list), total: list.reduce((sum, flop) => sum + flop.count, 0) });
}

/** The flop a text draws from a population, in proportion to what each stands for (the first 12 hexadecimal digits of its SHA-256). */
export function drawFlop(text, population) {
  let at = Number(BigInt(`0x${sha256Hex(text).slice(0, 12)}`) % BigInt(population.total));
  for (const flop of population.flops) {
    if (at < flop.count) return flop;
    at -= flop.count;
  }
  throw invalid('a population adds up to its total');
}

// ---- ranges ----------------------------------------------------------------------------------------------------------
/** The class weights a flop solve is given for a reach: at least the floor, at most 1, to four decimals. */
export function solveRange(reach) {
  if (reach.length !== CLASSES) throw invalid('a reach has one number per class');
  return Array.from(reach, (x) => {
    if (!(x >= 0 && x <= 1 + 1e-9)) throw invalid('a reach is from 0 to 1');
    return Math.max(RANGE_FLOOR, Math.round(Math.min(1, x) * 1e4) / 1e4);
  });
}

// ---- what is known of a hand without a solve --------------------------------------------------------------------------
/**
 * Goes through the runouts of a flop (every `step`-th turn and river pair of the live deck, in its order): for each, the hands still
 * live from weak to strong with where the runs of equal hands end, `visit(order, count, ends, runs)`.
 */
function eachRunout(cards, step, visit) {
  const deck = [];
  for (let card = 0; card < 52; card += 1) if (!cards.includes(card)) deck.push(card);
  const seven = [0, 0, cards[0], cards[1], cards[2], 0, 0];
  const keys = new Float64Array(HANDS);
  const order = new Int16Array(HANDS);
  const ends = new Int16Array(HANDS);
  let at = 0;
  for (let i = 0; i < deck.length; i += 1) {
    for (let j = i + 1; j < deck.length; j += 1, at += 1) {
      if (at % step !== 0) continue;
      const turn = deck[i];
      const river = deck[j];
      seven[5] = turn;
      seven[6] = river;
      let count = 0;
      for (let h = 0; h < HANDS; h += 1) {
        const a = HAND_A[h];
        const b = HAND_B[h];
        if (a === turn || a === river || b === turn || b === river || a === cards[0] || a === cards[1] || a === cards[2] || b === cards[0] || b === cards[1] || b === cards[2]) continue;
        seven[0] = a;
        seven[1] = b;
        // (the hand's score and its index in one number: a sort of numbers, and equal scores in the order of the hands)
        keys[count] = scoreCards(seven) * HANDS + h;
        count += 1;
      }
      const live = keys.subarray(0, count).sort();
      let runs = 0;
      let last = -1;
      for (let k = 0; k < count; k += 1) {
        const h = live[k] % HANDS;
        const score = (live[k] - h) / HANDS;
        if (k > 0 && score !== last) { ends[runs] = k; runs += 1; }
        last = score;
        order[k] = h;
      }
      ends[runs] = count;
      runs += 1;
      visit(order, count, ends, runs);
    }
  }
}

/** Per hand, what it wins of the opposing weight on one runout (a tie half) and that weight, added to `won` and `met`. */
function sweep(order, count, ends, runs, weight, won, met, square) {
  const by = new Float64Array(52); // the weight of weaker hands, by card
  const all = new Float64Array(52);
  const tie = new Float64Array(52);
  let total = 0;
  for (let k = 0; k < count; k += 1) {
    const h = order[k];
    const w = weight === null ? 1 : weight[h];
    total += w;
    all[HAND_A[h]] += w;
    all[HAND_B[h]] += w;
  }
  let under = 0;
  let from = 0;
  for (let run = 0; run < runs; run += 1) {
    const to = ends[run];
    let even = 0;
    for (let k = from; k < to; k += 1) {
      const h = order[k];
      const w = weight === null ? 1 : weight[h];
      even += w;
      tie[HAND_A[h]] += w;
      tie[HAND_B[h]] += w;
    }
    for (let k = from; k < to; k += 1) {
      const h = order[k];
      const a = HAND_A[h];
      const b = HAND_B[h];
      const w = weight === null ? 1 : weight[h];
      const win = under - by[a] - by[b] + (even - tie[a] - tie[b] + w) / 2;
      const faced = total - all[a] - all[b] + w;
      if (square === null) { won[h] += win; met[h] += faced; } else { const x = win / faced; won[h] += x; square[h] += x * x; met[h] += 1; }
    }
    for (let k = from; k < to; k += 1) {
      const h = order[k];
      const w = weight === null ? 1 : weight[h];
      by[HAND_A[h]] += w;
      by[HAND_B[h]] += w;
      tie[HAND_A[h]] = 0;
      tie[HAND_B[h]] = 0;
    }
    under += even;
    from = to;
  }
}

/** Of each hand on a flop, over every turn and river: its chance against a random hand (`h1`, a tie half) and the mean of its square (`h2`); NaN for a hand the flop holds a card of. */
export function strengthOf(cards) {
  const h1 = new Float64Array(HANDS);
  const h2 = new Float64Array(HANDS);
  const n = new Float64Array(HANDS);
  eachRunout(cards, 1, (order, count, ends, runs) => sweep(order, count, ends, runs, null, h1, n, h2));
  for (let h = 0; h < HANDS; h += 1) { h1[h] /= n[h]; h2[h] /= n[h]; }
  return { h1, h2 };
}

/** Of each hand on a flop, its equity against each opposing range (class weights), over every EQUITY_STEP-th runout; NaN where it meets nothing. */
export function equitiesOf(cards, ranges) {
  const weights = ranges.map((range) => Float64Array.from({ length: HANDS }, (_, h) => range[HAND_CLASS[h]]));
  const won = ranges.map(() => new Float64Array(HANDS));
  const met = ranges.map(() => new Float64Array(HANDS));
  eachRunout(cards, EQUITY_STEP, (order, count, ends, runs) => weights.forEach((weight, r) => sweep(order, count, ends, runs, weight, won[r], met[r], null)));
  return won.map((list, r) => list.map((x, h) => x / met[r][h]));
}

/** The terms of the curve for one hand, written into `out` from `at`. */
export function termsOf(h1, h2, q, out, at = 0) {
  const u = 2 * h1 - 1;
  const z = 4 * Math.sqrt(Math.max(h2 - h1 * h1, 0)) - 1;
  const t = 2 * q - 1;
  let x = 1;
  for (let k = 0; k <= 6; k += 1) { out[at + k] = x; x *= u; }
  out[at + 7] = z;
  out[at + 8] = z * u;
  out[at + 9] = z * u * u;
  out[at + 10] = z * u * u * u;
  out[at + 11] = z * z;
  out[at + 12] = z * z * u;
  x = t;
  for (let k = 13; k <= 18; k += 1) { out[at + k] = x; x *= t; }
  out[at + 19] = t * u;
  out[at + 20] = t * t * u;
  return out;
}

// ---- the sums over the flops ----------------------------------------------------------------------------------------
/** What the flops of a situation add up to for one player: per class the weight met (`mass`) and the terms of the curve weighted by it (`terms`, class by class). */
export const emptySums = () => ({ mass: new Float64Array(CLASSES), terms: new Float64Array(CLASSES * TERMS) });

/** Adds one flop (standing for `count`) to a player's sums: `facing`, `strength` and `equity` of its hands there. */
export function addFlop(sums, count, facing, strength, equity) {
  const x = new Float64Array(TERMS);
  for (let h = 0; h < HANDS; h += 1) {
    if (!(facing[h] > 0)) continue;
    const c = HAND_CLASS[h];
    const w = count * facing[h];
    termsOf(strength.h1[h], strength.h2[h], equity[h], x);
    sums.mass[c] += w;
    for (let k = 0; k < TERMS; k += 1) sums.terms[c * TERMS + k] += w * x[k];
  }
  return sums;
}

/** The sums of parts of the flops, in the order given. */
export function joinSums(parts) {
  const out = emptySums();
  for (const part of parts) {
    for (let c = 0; c < CLASSES; c += 1) out.mass[c] += part.mass[c];
    for (let k = 0; k < out.terms.length; k += 1) out.terms[k] += part.terms[k];
  }
  return out;
}

// ---- a solved flop -------------------------------------------------------------------------------------------------
/**
 * One player's hands on a solved flop as the estimates read them: `{ count, facing, share, strength, equity }`, all by hand
 * index. `share` is NaN for a hand that meets nothing.
 */
const readHands = ({ facing, share }, visit) => {
  for (let h = 0; h < HANDS; h += 1) if (facing[h] > 0) { if (!Number.isFinite(share[h])) throw invalid('a hand that meets the other range has a share'); visit(h); }
};

/**
 * Least squares by Householder reflections: the x that brings the rows of `columns` (one Float64Array a term, `n` rows) nearest to `target`. Both are
 * overwritten. A term that the others make up on these rows leaves the answer open: that is an error, not a choice.
 */
function leastSquares(columns, target, n) {
  const m = columns.length;
  const reflect = (v, from, y) => {
    let along = 0;
    let size = 0;
    for (let i = from; i < n; i += 1) { along += v[i] * y[i]; size += v[i] * v[i]; }
    const by = (2 * along) / size;
    for (let i = from; i < n; i += 1) y[i] -= by * v[i];
  };
  const top = new Float64Array(m); // what is on the diagonal once a column is reflected
  for (let k = 0; k < m; k += 1) {
    const v = columns[k];
    let whole = 0;
    let rest = 0;
    for (let i = 0; i < n; i += 1) { whole += v[i] * v[i]; if (i >= k) rest += v[i] * v[i]; }
    if (!(k < n && rest > 1e-20 * whole)) throw invalid('the solved flops do not fix the curve');
    const size = Math.sqrt(rest);
    top[k] = v[k] > 0 ? -size : size;
    v[k] -= top[k];
    for (let j = k + 1; j < m; j += 1) reflect(v, k, columns[j]);
    reflect(v, k, target);
  }
  const x = new Float64Array(m);
  for (let k = m - 1; k >= 0; k -= 1) {
    let sum = target[k];
    for (let j = k + 1; j < m; j += 1) sum -= columns[j][k] * x[j];
    x[k] = sum / top[k];
  }
  return x;
}

/** The curve of one player's shares on its solved flops: least squares, each hand weighted by what it meets (not by its own weight: a hand outside the range counts too). */
export function fitCurve(solved) {
  const most = solved.length * HANDS;
  const columns = Array.from({ length: TERMS }, () => new Float64Array(most));
  const target = new Float64Array(most);
  const x = new Float64Array(TERMS);
  let n = 0;
  for (const one of solved) {
    readHands(one, (h) => {
      const root = Math.sqrt(one.facing[h]);
      termsOf(one.strength.h1[h], one.strength.h2[h], one.equity[h], x);
      for (let k = 0; k < TERMS; k += 1) columns[k][n] = root * x[k];
      target[n] = root * one.share[h];
      n += 1;
    });
  }
  return leastSquares(columns, target, n);
}

/** Of one solved flop, what each class leaves of a curve, weighted by what its hands meet (`left`), and that weight (`met`). */
export function leftOf(one, curve) {
  const left = new Float64Array(CLASSES);
  const met = new Float64Array(CLASSES);
  const x = new Float64Array(TERMS);
  readHands(one, (h) => {
    termsOf(one.strength.h1[h], one.strength.h2[h], one.equity[h], x);
    let g = 0;
    for (let k = 0; k < TERMS; k += 1) g += curve[k] * x[k];
    left[HAND_CLASS[h]] += one.facing[h] * (one.share[h] - g);
    met[HAND_CLASS[h]] += one.facing[h];
  });
  return { left, met };
}

/** The mean of a curve over every flop, by class. */
function curveMeans(sums, curve) {
  return Float64Array.from({ length: CLASSES }, (_, c) => {
    let g = 0;
    for (let k = 0; k < TERMS; k += 1) g += curve[k] * sums.terms[c * TERMS + k];
    return g / sums.mass[c];
  });
}

/**
 * The class shares of one player from flops chosen for the calibration: the curve's mean over every flop, and the mean of what the
 * class leaves of it on the solved ones (hands by what they meet, flops by what they stand for).
 */
export function calibrationShares(sums, solved, curve = fitCurve(solved)) {
  const mean = curveMeans(sums, curve);
  const left = new Float64Array(CLASSES);
  const met = new Float64Array(CLASSES);
  for (const one of solved) {
    const part = leftOf(one, curve);
    for (let c = 0; c < CLASSES; c += 1) { left[c] += one.count * part.left[c]; met[c] += one.count * part.met[c]; }
  }
  return mean.map((g, c) => (met[c] > 0 ? g + left[c] / met[c] : g));
}

/** The class shares one drawn flop says of one player: `total` is the population's count, `curve` one that has not seen the flop. */
export function drawnShares(sums, total, one, curve) {
  const mean = curveMeans(sums, curve);
  const { left } = leftOf(one, curve);
  return mean.map((g, c) => g + (total * left[c]) / sums.mass[c]);
}

/**
 * Moves both players' shares by the same amount so that together they take the pot. The weights are of the ranges the solve was
 * given (`ranges`) and of the same flops as the sums: with these, and only these, the true shares add up to one, so an estimate that
 * was right on average still is. Returns { shares, moved }.
 */
export function centred(shares, ranges, sums) {
  let taken = 0;
  for (const p of [0, 1]) {
    let all = 0;
    let part = 0;
    for (let c = 0; c < CLASSES; c += 1) { const u = ranges[p][c] * sums[p].mass[c]; all += u; part += u * shares[p][c]; }
    taken += part / all;
  }
  const moved = (1 - taken) / 2;
  return { shares: shares.map((list) => list.map((x) => x + moved)), moved };
}
