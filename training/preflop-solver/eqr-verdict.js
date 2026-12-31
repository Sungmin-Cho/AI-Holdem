// Whether a calibrated EQR table is taken instead of v1 (#498 PR-C2, DESIGN §14.3.6). Pure: one function of what the validation measured.
//
// Each situation of the validation was solved on flops drawn at random, and each draw gives an estimate of every class's share that is
// right on average. A table's squared error is then the mean, over pairs of different draws, of the product of its errors against
// both: that too is right on average, with no noise to take off, and it may come out below 0 when the error is smaller than the
// noise. The conditions were fixed before anything was measured. They judge a sample: what is different on flops that were never drawn, none
// of them sees.
import { invalid } from './errors.js';

export const VERDICT = Object.freeze({
  ratio: 0.6, // 1: the error of the candidate is below this part of v1's
  sureness: 1.9, // standard errors a bound stands off
  bias: Object.freeze({ mean: 0.025, most: 0.05 }), // 2: of what the range out of position takes
  plainMean: 0.05, // 3: v1's error is above this
  plain: 0.03, // 4: of the situations where v1's error is above this (at least half of all), the candidate wins three quarters
  plainShare: 0.5,
  wins: 0.75,
});

/** The nearest whole number, a half away from 0 (and no -0). */
export const wholeOf = (x) => { const whole = Math.floor(Math.abs(x) + 0.5); return x < 0 && whole > 0 ? -whole : whole; };
/**
 * What a decision is made on: whole parts of a hundred millionth. Each situation's errors and biases are made whole first, every sum over the situations is
 * then one of whole numbers, and what is held against a bound (`T + 1.9 se`) is made whole before it is: a bound is met or not, whatever floating point
 * makes of it. (A standard error is a floating number.)
 */
export const UNIT = 1e8;
const units = (x) => wholeOf(x * UNIT);
/** Whether a candidate may be validated, by what it does on the data it was fitted to: `{ ratio, bias }` as they are, not rounded. */
export const mayBeValidated = ({ ratio, bias }) => ratio <= VERDICT.ratio && bias <= VERDICT.bias.mean;

// ---- without floating point ------------------------------------------------------------------------------------------------
// The draws are whole millionths, and a double is a whole number over a power of two: a situation's squared error and bias are sums of whole numbers over
// one denominator, and are rounded once, from their exact value.
/** How often a number is doubled until it is whole. */
function halvings(x) {
  if (!Number.isFinite(x)) throw invalid('a prediction or a weight is not a number');
  let times = 0;
  for (let v = x; !Number.isInteger(v); v *= 2) times += 1;
  return times;
}
/** x doubled `times` times, whole. */
function doubled(x, times) {
  let v = x;
  let left = times;
  for (; left > 1000; left -= 1000) v *= 2 ** 1000;
  return BigInt(v * 2 ** left);
}
/** The nearest whole number to a / b (b > 0), a half away from 0. */
function nearest(a, b) {
  const size = (2n * (a < 0n ? -a : a) + b) / (2n * b);
  return Number(a < 0n ? -size : size);
}
const MILLION = 1_000_000n;
/**
 * What a table's predictions are off by, in whole UNITs: `squared`, the mean over pairs of different draws of the products of the errors, the deals
 * weighing the classes (both players: 1), and `bias`, what the range of the first player is given too much of, on the mean of the draws.
 */
function offBy(predicted, draws, weights) {
  const counted = [];
  let ofWeights = 0;
  let ofPredictions = 0;
  for (const p of [0, 1]) for (let c = 0; c < weights[p].length; c += 1) {
    const [w, m] = [weights[p][c], predicted[p][c]];
    if (w === 0) continue;
    counted.push({ p, c, w, m });
    ofWeights = Math.max(ofWeights, halvings(w));
    ofPredictions = Math.max(ofPredictions, halvings(m));
  }
  let pairs = 0n;
  let first = 0n;
  for (const { p, c, w, m } of counted) {
    const [weight, prediction] = [doubled(w, ofWeights), doubled(m, ofPredictions) * MILLION];
    let sum = 0n;
    let squares = 0n;
    for (const shares of draws) { const error = prediction - (BigInt(shares[p][c]) << BigInt(ofPredictions)); sum += error; squares += error * error; }
    // (the products of every two, less each with itself)
    pairs += weight * (sum * sum - squares);
    if (p === 0) first += weight * sum;
  }
  const n = BigInt(draws.length);
  const one = MILLION << BigInt(ofPredictions);
  const all = 1n << BigInt(ofWeights);
  return { squared: nearest(pairs * BigInt(UNIT), 2n * all * one * one * n * (n - 1n)), bias: nearest(first * BigInt(UNIT), all * one * n) };
}

// ---- the standard errors ---------------------------------------------------------------------------------------------------
/** Products of the errors of a table against every two draws: g[k][l], the deals weighing the classes (both players: 1). */
function products(predicted, draws, weights) {
  const errors = draws.map((shares) => [0, 1].map((p) => shares[p].map((x, c) => predicted[p][c] - x / 1e6)));
  return errors.map((a) => errors.map((b) => {
    let sum = 0;
    for (const p of [0, 1]) for (let c = 0; c < weights[p].length; c += 1) sum += (weights[p][c] / 2) * a[p][c] * b[p][c];
    return sum;
  }));
}

/** The squared error from the draws `use` of a table of products. */
function squared(g, use) {
  let sum = 0;
  for (const k of use) for (const l of use) if (k !== l) sum += g[k][l];
  return sum / (use.length * (use.length - 1));
}

/** The jackknife variance of a statistic of the draws. */
function spread(n, statistic) {
  const all = Array.from({ length: n }, (_, k) => k);
  const without = all.map((k) => statistic(all.filter((x) => x !== k)));
  const mean = without.reduce((sum, x) => sum + x, 0) / n;
  return ((n - 1) / n) * without.reduce((sum, x) => sum + (x - mean) * (x - mean), 0);
}

/**
 * `situations`: [{ name, draws: [[shares, shares], ...] (one a draw, in the order of the plan, whole millionths), weights: [w, w] (each 1), v1: [m, m],
 * candidate: [m, m] }]. `plan`: { situations: [names], draws: how many each has }. A validation that is not whole has no verdict (throws).
 * Returns { adopted, conditions: [4 booleans], v1, candidate: { squared, se }, difference: { value, se }, bias: { mean, most }, plain, wins, rows }:
 * whole UNITs throughout, squared errors with their sign. The conditions are decided on those.
 */
export function validationVerdict(situations, plan) {
  if (situations.length !== plan.situations.length || situations.some(({ name }, s) => name !== plan.situations[s])) throw invalid('the validation is not the planned one');
  if (situations.some(({ draws }) => draws.length !== plan.draws || draws.some((one) => !one || one.length !== 2))) throw invalid('a situation of the validation lacks a draw');
  if (situations.some(({ draws }) => draws.some((one) => one.some((row) => !row.every(Number.isInteger))))) throw invalid('the draws are whole millionths');
  const { ratio, sureness } = VERDICT;
  const rows = situations.map(({ name, draws, weights, v1, candidate }) => {
    const g1 = products(v1, draws, weights);
    const g2 = products(candidate, draws, weights);
    const difference = (use) => squared(g2, use) - ratio * ratio * squared(g1, use);
    const [mine, before] = [offBy(candidate, draws, weights), offBy(v1, draws, weights)];
    return { name, v1: before.squared, candidate: mine.squared, bias: mine.bias, biasV1: before.bias,
      variance: { v1: spread(plan.draws, (use) => squared(g1, use)), candidate: spread(plan.draws, (use) => squared(g2, use)), difference: spread(plan.draws, difference) } };
  });
  const S = rows.length;
  const told = rows.map(({ name, v1, candidate, bias, biasV1, ...row }) => ({ name, v1, candidate, bias, biasV1,
    se: { v1: units(Math.sqrt(row.variance.v1)), candidate: units(Math.sqrt(row.variance.candidate)), difference: units(Math.sqrt(row.variance.difference)) } }));
  const sum = (read) => told.reduce((all_, row) => all_ + read(row), 0);
  const se = (key) => (UNIT * Math.sqrt(rows.reduce((all_, row) => all_ + row.variance[key], 0))) / S;
  // (0.36 of v1's error, in hundredths: the ratio is one of whole hundredths)
  const part = Math.round(100 * ratio * ratio);
  const sums = { v1: sum((row) => row.v1), candidate: sum((row) => row.candidate), difference: sum((row) => 100 * row.candidate - part * row.v1), bias: sum((row) => Math.abs(row.bias)) };
  const most = told.reduce((largest, row) => Math.max(largest, Math.abs(row.bias)), 0);
  const plain = told.filter((row) => row.v1 > units(VERDICT.plain * VERDICT.plain));
  const wins = plain.filter((row) => row.candidate < row.v1).length;
  const conditions = [
    wholeOf(sums.difference / (100 * S) + sureness * se('difference')) < 0,
    sums.bias <= units(VERDICT.bias.mean) * S && most <= units(VERDICT.bias.most),
    wholeOf(sums.v1 / S - sureness * se('v1')) > units(VERDICT.plainMean * VERDICT.plainMean),
    plain.length >= VERDICT.plainShare * S && wins >= VERDICT.wins * plain.length,
  ];
  const error = (key) => ({ squared: wholeOf(sums[key] / S), se: wholeOf(se(key)) });
  return { adopted: conditions.every(Boolean), conditions, v1: error('v1'), candidate: error('candidate'), difference: { value: wholeOf(sums.difference / (100 * S)), se: wholeOf(se('difference')) },
    bias: { mean: wholeOf(sums.bias / S), most }, plain: plain.length, wins, rows: told };
}

/**
 * The squared error of one more way of saying the shares, and its standard error, by the same pairs of draws and the same jackknife (whole UNITs). `part`:
 * of some classes alone ([class -> boolean, one a player]): their part of the whole error, not an error of their own.
 */
export function errorOf(predicted, { draws, weights }, part = null) {
  const counted = part === null ? weights : weights.map((row, p) => row.map((w, c) => (part[p][c] ? w : 0)));
  const g = products(predicted, draws, counted);
  return { squared: offBy(predicted, draws, counted).squared, se: units(Math.sqrt(spread(draws.length, (use) => squared(g, use)))) };
}

/** How far each draw stands from the mean of its situation's draws, the deals weighing the classes: the largest, `{ k, squared }` (whole UNITs). */
export function widestDraw({ draws, weights }) {
  const mean = [0, 1].map((p) => draws[0][p].map((_, c) => draws.reduce((sum, shares) => sum + shares[p][c], 0) / draws.length));
  let widest = null;
  let most = -1;
  draws.forEach((shares, k) => {
    let sum = 0;
    for (const p of [0, 1]) for (let c = 0; c < mean[p].length; c += 1) { const d = (shares[p][c] - mean[p][c]) / 1e6; sum += (weights[p][c] / 2) * d * d; }
    if (sum > most) { most = sum; widest = { k, squared: units(sum) }; }
  });
  return widest;
}

/**
 * How an error (`{ squared, se }` in whole UNITs) is told: { kind: 'about', rms } when it stands out of its own noise; { kind: 'at-most', rms }, an
 * estimated bound, when it does not; { kind: 'unresolved' } when no bound can be made either. An estimate below 0 is never told as no error.
 */
export function toldError({ squared: value, se }) {
  if (value > VERDICT.sureness * se && value >= 1) return { kind: 'about', rms: Math.sqrt(value / UNIT) };
  const bound = Math.max(value, 0) + VERDICT.sureness * se;
  return bound >= 1 ? { kind: 'at-most', rms: Math.sqrt(bound / UNIT) } : { kind: 'unresolved' };
}
