// From the class shares of solved flops to the numbers of an additive table (#498 PR-C2, DESIGN §14.5.4). Pure.
//
// The numbers x (each effect, each player, each class) that make least
//
//   sum over situations, players and classes of  v (t - m)^2   +   sum of  l x^2
//
// where t is the measured share, m the linear part of the rule (the equity against the other's range, plus the class's correction, less the mean of the
// other's; the floor is left out here and in every score), v how far a class counts (one that is seldom there counts less, but it does), and l the pull
// towards 0. The pull makes the equations positive definite: there is one answer, and the shift that both players share is part of it. They are solved
// as they stand. (A sweep that moves every class at once can run away: each player's numbers are read by the other's.) By + - * / alone and in a fixed
// order, so any engine gives the same whole thousandths.
import { invalid } from './errors.js';
import { OFFSET_FORMS, effectsAt, signedThousandths } from './eqr-offset.js';
import { dealWeights } from './eqr-fit.js';

export const PULL = Object.freeze({ base: 0.2, other: 2 });
const SELDOM = 0.1; // how far a class counts that is never there
const EXACT = 1e-9; // of the right side: how far the answer may leave the equations

/** x of A x = b for a symmetric positive definite A (n x n by rows, the lower half is read and overwritten), without square roots. */
function solveDefinite(A, b, n) {
  const D = new Float64Array(n);
  const row = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const at = i * n;
    for (let j = 0; j < i; j += 1) {
      const over = j * n;
      let sum = A[at + j];
      for (let k = 0; k < j; k += 1) sum -= row[k] * A[over + k];
      row[j] = sum; // (L D of this row; L below)
    }
    let d = A[at + i];
    for (let j = 0; j < i; j += 1) { const l = row[j] / D[j]; d -= l * row[j]; A[at + j] = l; }
    if (!(d > 0)) throw invalid('the equations of the fit have no one answer');
    D[i] = d;
  }
  const x = Float64Array.from(b);
  for (let i = 0; i < n; i += 1) { let sum = x[i]; for (let k = 0; k < i; k += 1) sum -= A[i * n + k] * x[k]; x[i] = sum; }
  for (let i = 0; i < n; i += 1) x[i] /= D[i];
  for (let i = n - 1; i >= 0; i -= 1) { const xi = x[i]; for (let k = 0; k < i; k += 1) x[k] -= A[i * n + k] * xi; }
  return x;
}

/**
 * What a situation adds to the equations, for effects that count 1 at it: { B (2C x 2C), g (2C) }, the player out of position first. The deals are of
 * the real deck and against the ranges the flops were solved with; how far a class counts is by its reach.
 */
export function equationsOf(pair, { ranges, reach, shares }) {
  const { classes: C, W, E, combos } = pair;
  const N = 2 * C;
  const B = new Float64Array(N * N);
  const g = new Float64Array(N);
  const held = dealWeights(pair, reach);
  const q = new Float64Array(C);
  for (const p of [0, 1]) {
    const [own, other] = [p * C, (1 - p) * C];
    for (let c = 0; c < C; c += 1) {
      let met = 0;
      let won = 0;
      for (let o = 0; o < C; o += 1) {
        const cell = p === 0 ? c * C + o : o * C + c;
        const w = W[cell] * ranges[1 - p][o];
        q[o] = w;
        met += w;
        won += w * (p === 0 ? E[cell] : 1 - E[cell]);
      }
      if (!(met > 0)) continue; // (nobody to meet: nothing was measured of it)
      const v = SELDOM + (1 - SELDOM) * Math.min(1, held[p][c] / combos[c]);
      const rest = shares[p][c] - won / met;
      const i = own + c;
      B[i * N + i] += v;
      g[i] += v * rest;
      for (let o = 0; o < C; o += 1) {
        const share = q[o] / met;
        if (share === 0) continue;
        const vs = v * share;
        B[i * N + other + o] -= vs;
        B[(other + o) * N + i] -= vs;
        g[other + o] -= vs * rest;
        for (let z = 0; z < C; z += 1) B[(other + o) * N + other + z] += vs * (q[z] / met);
      }
    }
  }
  return { B, g };
}

/**
 * The table of a form from situations: [{ potType, band, side, seats, ranges, reach, shares }] (two players' class numbers each, out of position first).
 * `pair`: { classes, W, E, combos (each class's part of the hands) }. `made`: the situations' equations if they are there already (equationsOf), one for each.
 * Returns { effects: [{ name, oop, ip }] (whole thousandths), values (as they came out: [effect][player]), residual }.
 */
export function fitOffset(pair, situations, form, made = situations.map((one) => equationsOf(pair, one))) {
  if (!Object.hasOwn(OFFSET_FORMS, form)) throw invalid(`no form is called ${form}`);
  if (situations.length === 0) throw invalid('a fit is of one situation or more');
  const names = OFFSET_FORMS[form];
  const K = names.length;
  const N = 2 * pair.classes;
  const n = K * N;
  const A = new Float64Array(n * n);
  const b = new Float64Array(n);
  situations.forEach((one, s) => {
    const x = effectsAt(names, one);
    const { B, g } = made[s];
    for (let k = 0; k < K; k += 1) {
      if (x[k] === 0) continue;
      for (let i = 0; i < N; i += 1) b[k * N + i] += x[k] * g[i];
      for (let l = 0; l < K; l += 1) {
        const by = x[k] * x[l];
        if (by === 0) continue;
        for (let i = 0; i < N; i += 1) { const [to, from] = [(k * N + i) * n + l * N, i * N]; for (let j = 0; j < N; j += 1) A[to + j] += by * B[from + j]; }
      }
    }
  });
  for (let i = 0; i < n; i += 1) A[i * n + i] += i < N ? PULL.base : PULL.other;
  const x = solveDefinite(Float64Array.from(A), b, n);
  let [residual, most] = [0, 1];
  for (let i = 0; i < n; i += 1) { let sum = -b[i]; for (let j = 0; j < n; j += 1) sum += A[i * n + j] * x[j]; residual = Math.max(residual, Math.abs(sum)); most = Math.max(most, Math.abs(b[i])); }
  if (!(residual <= EXACT * most)) throw invalid('the fit is not what its equations say');
  if (x.some((one) => Math.abs(one) > 1)) throw invalid('a correction of the fit is more than the pot');
  const values = names.map((_, k) => [0, 1].map((p) => x.slice(k * N + p * pair.classes, k * N + (p + 1) * pair.classes)));
  return { effects: names.map((name, k) => ({ name, oop: Array.from(values[k][0], signedThousandths), ip: Array.from(values[k][1], signedThousandths) })), values, residual };
}

/**
 * The effects of a form (whole thousandths) from situations, as fitOffset has them: the equations have one answer, whatever order they are added up in, so the
 * fit is made both ways round, and one whose whole numbers read the order is an error. Every table and every score is made of these.
 */
export function effectsOfForm(pair, situations, form, made = situations.map((one) => equationsOf(pair, one))) {
  const [effects, turned] = [fitOffset(pair, situations, form, made), fitOffset(pair, [...situations].reverse(), form, [...made].reverse())].map((fit) => fit.effects);
  if (effects.some((one, k) => ['oop', 'ip'].some((who) => one[who].some((x, c) => x !== turned[k][who][c])))) throw invalid('the fit reads the order of the situations');
  return effects;
}
