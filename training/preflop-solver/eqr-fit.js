// From the class shares of solved flops to the realization R of an EQR table (#498 PR-C2, DESIGN §14.3.5). Pure.
//
// One cell of the table (a pot type and an SPR band) has a row of R for the player out of position and one for the player in
// position. Both rules are fitted to every situation of the cell at once, on the same measured shares:
//
//   two seats    the rule of eqr.js twoShare: a share is e Ra / (e Ra + (1 - e) Rb)
//   three seats  the rule of threeShare as it is with two: 1/2 + (e Ra - (1 - e) Rb) / 2. No three-seat flop was measured: these
//                rows are carried over from heads-up. Their bound (THREE_BOUNDS) keeps the clipping lists of ICM short enough for
//                any table inside it.
//
// The table is what the procedure gives: a fixed number of sweeps from R = 1, every class reading the sweep before, sums in the order of
// the situations, the seats and the classes. It must stand still at the end (a check, not a proof that there is one answer). The numbers
// that go in are whole parts of 10000 and those that come out whole thousandths, by + - * / alone, so any engine gives the same table.
import { invalid } from './errors.js';

export const TWO_BOUNDS = Object.freeze([0.25, 4]);
export const THREE_BOUNDS = Object.freeze([0.5, 1.07]);
export const SWEEPS = 400;
const STEP = 0.5;
const FACTOR = Object.freeze([0.5, 2]); // the most one sweep changes a proportional R
const TARGET = Object.freeze([0.02, 0.985]); // a share the proportional rule can come near to
const PULL = 0.02; // of the additive rule towards 1, for each situation
const STILL = 1e-6;

const within = (x, [low, high]) => (x < low ? low : x > high ? high : x);
export const thousandths = (x) => Math.floor(x * 1000 + 0.5);

/**
 * The share each class of two players has by a rule of R, against the other's range: [out of position, in position].
 * `pair`: { classes, W, E } (class by class: the weight of dealing both, and the first's share of a showdown); `ranges`: two class weights.
 * `marginal`: null for the deal of real cards (W); the class weights of a model of independent seats, which leaves out that two
 * hands may share a card, for what the solver reads with four seats and more.
 */
export function predictedShares(rule, pair, ranges, R, marginal = null) {
  const { classes: C, W, E } = pair;
  const taken = [new Float64Array(C), new Float64Array(C)];
  const met = [new Float64Array(C), new Float64Array(C)];
  for (let a = 0; a < C; a += 1) {
    const ra = R[0][a];
    for (let b = 0; b < C; b += 1) {
      const cell = a * C + b;
      const w = marginal === null ? W[cell] : 1;
      if (w === 0) continue;
      const e = E[cell];
      let share;
      if (rule === 'proportional') share = e === 0 ? 0 : (e * ra) / (e * ra + (1 - e) * R[1][b]);
      else share = 0.5 + (e * ra - (1 - e) * R[1][b]) / 2;
      const wa = (marginal === null ? w : marginal[b]) * ranges[1][b];
      const wb = (marginal === null ? w : marginal[a]) * ranges[0][a];
      taken[0][a] += wa * share;
      met[0][a] += wa;
      taken[1][b] += wb * (1 - share);
      met[1][b] += wb;
    }
  }
  return taken.map((list, p) => list.map((x, c) => (met[p][c] > 0 ? x / met[p][c] : 0)));
}

/** The showdown equity of each class against the other's range. */
export const rawShares = (pair, ranges) => {
  const one = new Float64Array(pair.classes).fill(1);
  return predictedShares('proportional', pair, ranges, [one, one]);
};

/** How much of the deals each class of a player is in, by two reaches: [out of position, in position], each adding up to 1. */
export function dealWeights({ classes: C, W }, reach) {
  const out = [new Float64Array(C), new Float64Array(C)];
  let total = 0;
  for (let a = 0; a < C; a += 1) {
    for (let b = 0; b < C; b += 1) {
      const w = W[a * C + b] * reach[0][a] * reach[1][b];
      out[0][a] += w;
      out[1][b] += w;
      total += w;
    }
  }
  if (!(total > 0)) throw invalid('the two ranges are never dealt together');
  return out.map((list) => list.map((x) => x / total));
}

function stands(kept, last, before, what) {
  for (const p of [0, 1]) {
    for (let c = 0; c < last[p].length; c += 1) {
      const x = thousandths(last[p][c]);
      if (x !== kept[p][c] || x !== thousandths(before[p][c]) || Math.abs(last[p][c] - before[p][c]) > STILL) throw invalid(`${what}: the fit does not stand still`);
    }
  }
}

/**
 * The rows of a cell by the two-seat rule. `situations`: [{ ranges, reach, shares }] (each two players' class numbers). Returns the
 * whole thousandths of [out of position, in position]. A factor common to both rows changes no share of two seats: each sweep divides
 * by the mean of R over the deals, the situations alike.
 */
export function fitProportional(pair, situations) {
  const C = pair.classes;
  const weights = situations.map(({ reach }) => dealWeights(pair, reach));
  let R = [new Float64Array(C).fill(1), new Float64Array(C).fill(1)];
  let before = R;
  let kept = null;
  for (let sweep = 1; sweep <= SWEEPS; sweep += 1) {
    before = R;
    const up = [new Float64Array(C), new Float64Array(C)];
    const down = [new Float64Array(C), new Float64Array(C)];
    for (const { ranges, shares } of situations) {
      const m = predictedShares('proportional', pair, ranges, before);
      for (const p of [0, 1]) for (let c = 0; c < C; c += 1) { up[p][c] += within(shares[p][c], TARGET) - m[p][c]; down[p][c] += m[p][c] * (1 - m[p][c]); }
    }
    R = before.map((row, p) => row.map((x, c) => (down[p][c] > 0 ? x * within(1 + (STEP * up[p][c]) / down[p][c], FACTOR) : x)));
    let mean = 0;
    for (const w of weights) {
      let one = 0;
      for (const p of [0, 1]) for (let c = 0; c < C; c += 1) one += w[p][c] * R[p][c];
      mean += one / 2;
    }
    mean /= situations.length;
    R = R.map((row) => row.map((x) => within(x / mean, TWO_BOUNDS)));
    if (sweep === SWEEPS / 2) kept = R.map((row) => Array.from(row, thousandths));
  }
  stands(kept, R, before, 'two seats');
  return R.map((row) => Array.from(row, thousandths));
}

/**
 * The rows of a cell by the three-seat rule, from the same situations. Two seats fix how large these R are only weakly (with an equity of
 * one half, both rows larger give the same shares), so each class is pulled a little towards 1.
 */
export function fitAdditive(pair, situations) {
  const C = pair.classes;
  const equity = situations.map(({ ranges }) => rawShares(pair, ranges));
  const pull = PULL * situations.length;
  const bottom = [0, 1].map((p) => Float64Array.from({ length: C }, (_, c) => equity.reduce((sum, e) => sum + (e[p][c] * e[p][c]) / 4, pull)));
  let R = [new Float64Array(C).fill(1), new Float64Array(C).fill(1)];
  let before = R;
  let kept = null;
  for (let sweep = 1; sweep <= SWEEPS; sweep += 1) {
    before = R;
    const up = before.map((row) => row.map((x) => pull * (1 - x)));
    situations.forEach(({ ranges, shares }, s) => {
      const m = predictedShares('additive', pair, ranges, before);
      for (const p of [0, 1]) for (let c = 0; c < C; c += 1) up[p][c] += ((within(shares[p][c], [0, 1]) - m[p][c]) * equity[s][p][c]) / 2;
    });
    R = before.map((row, p) => row.map((x, c) => within(x + (STEP * up[p][c]) / bottom[p][c], THREE_BOUNDS)));
    if (sweep === SWEEPS / 2) kept = R.map((row) => Array.from(row, thousandths));
  }
  stands(kept, R, before, 'three seats');
  return R.map((row) => Array.from(row, thousandths));
}

/**
 * A situation of a measured file (eqr-v2-measured.json) as the fits read it: its whole numbers as shares. `reach` (millionths) is what weighs the
 * deals; `ranges` (ten-thousandths) is what the flops were solved with, each made from the solve's own numbers: neither is made from the other. The
 * shares were measured against `ranges`, so it is against `ranges` that a rule of R is held to them.
 */
export function readSituation({ reach, ranges, shares }) {
  const parts = (rows, unit) => rows.map((row) => row.map((x) => x / unit));
  return { reach: parts(reach, 1e6), ranges: parts(ranges, 1e4), shares: parts(shares, 1e4) };
}

/** The cells of a table from the situations measured (in the order of the file): [{ potType, band, two, three }], by pot type and band. */
export function cellsOf(pair, situations) {
  const cells = new Map();
  for (const one of situations) {
    const key = one.potType * 100 + one.band;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(readSituation(one));
  }
  return [...cells.keys()].sort((a, b) => a - b).map((key) => ({
    potType: Math.floor(key / 100), band: key % 100, two: fitProportional(pair, cells.get(key)), three: fitAdditive(pair, cells.get(key)),
  }));
}
