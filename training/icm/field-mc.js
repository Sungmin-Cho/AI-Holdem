// Monte Carlo Malmuth-Harville equities of a table inside a field of stack groups (#472 PR-A).
//
// The order of finish of the Malmuth-Harville model is the order of the clocks of an exponential race: every player
// holds a clock that rings after Exp(1) / stack, and the first to ring finishes first, the next finishes second, and
// so on (the winner of a race among rates is chosen in proportion to the rates, and what is left starts anew by the
// lack of memory). The table seats get their own clocks. The field's clocks are one merged stream: with R the summed
// stack of the field players whose clocks have not rung, the next ring comes after Exp(1) / R and belongs to group g
// with probability remaining(g) stack(g) / R. Only the first min(K, field players) rings are needed (K = paid places),
// and a table seat's place is its table rivals that rang before it plus the field rings before its own clock.
//
// Ties are decided by one total order over the table keys and the field's rings: at the same instant a table seat
// comes before a field ring, and table seats come in seat order. Finite arithmetic can produce equal instants; without
// one order both sides could claim the same place and the prizes of a sample would add up to more than the pool.
// A sample gives every table seat the prize of its place, so the mean over samples is an unbiased estimate of its
// equity and the standard error is the sample standard deviation over sqrt(n). Several table "configurations" (the
// stacks now, and after hero wins or loses a heads-up all-in at the table) share one set of Exp(1) draws and one
// field stream: the field does not change when chips move inside the table, so the differences between the
// configurations have a far smaller variance than independent runs. Pure; it imports the random stream only.
import { createRng } from './prng.js';

/**
 * `configurations`: arrays of table stacks (whole chips, one per seat; 0 = busted, at most one per configuration), the
 * first is the base. `series`: `{ seat, plus, minus }` = the prize of `seat` in configuration `plus` minus that in
 * configuration `minus`, tracked sample by sample. `pairs`: `[a, b]` series indices whose covariance is wanted. `watch`: `{ cfg, seat }` pairs whose place histogram is
 * returned (`places[w][p]` = samples in which the seat finished p-th, the last cell counts every unpaid place).
 * `pilot`: the first `pilot` samples are a PILOT for the series: their moments and the crossing counts are kept apart
 * (`pilotSeries`, `crossings`) from the moments of the remaining samples (`series`, `covariance`), which are drawn from the
 * same stream but are a different set of samples. What is published is decided on the pilot and estimated on the rest, so
 * the decision cannot select the estimate. `base`, `fieldMean` and `places` use every sample.
 * `rng` is the seam of tests (a stream with `exp()` and `unit()`; a constant one makes every tie of the total order
 * happen at once); the public estimator never passes it.
 * Returns `{ base: [{ mean, variance }], fieldMean, series: [{ mean, variance, min }], covariance: [number], places,
 * crossings }` where a variance is the unbiased sample variance of one sample's value (the standard error is
 * sqrt(variance / samples)) and `crossings[t][q]` (q = 1..K) counts the samples in which the two prizes of series t lay
 * on different sides of the boundary after place q: the paired events a rare big prize needs to be seen at all.
 * Variances are taken on values relative to the first sample's, so that prizes of 1e15 that differ by 1 keep their spread.
 */
export function sampleField({
  configurations, groups, prizes, samples, seed, series = [], pairs = [], watch = [], pilot = 0, rng = createRng(seed),
}) {
  const seats = configurations[0].length;
  const nConfigs = configurations.length;
  const k = prizes.length;
  const g = groups.length;
  let fieldPlayers = 0;
  for (const group of groups) fieldPlayers += group.count;
  const events = Math.min(k, fieldPlayers);
  const stackOf = Float64Array.from(groups, (group) => group.stack);
  const countOf = Float64Array.from(groups, (group) => group.count);
  const remaining = new Float64Array(g);
  const eventTime = new Float64Array(events);
  const clock = new Float64Array(seats); // the Exp(1) draw of each table seat, shared by every configuration
  const keys = new Float64Array(seats * nConfigs);
  const prize = new Float64Array(seats * nConfigs); // the prize of each seat in each configuration, this sample
  const live = new Int32Array(nConfigs); // table seats with chips, per configuration
  const dead = new Int32Array(nConfigs);
  for (let cfg = 0; cfg < nConfigs; cfg += 1) {
    for (let i = 0; i < seats; i += 1) if (configurations[cfg][i] > 0) live[cfg] += 1; else dead[cfg] += 1;
  }
  const prizeAt = (place) => (place < k ? prizes[place] : 0);
  const sortedKeys = new Float64Array(seats);
  const placeOf = new Int32Array(seats * nConfigs); // the place of each seat in each configuration, this sample

  // Welford state: mean and sum of squared deviations per base seat and per series, and the co-moment of each pair.
  const baseMean = new Float64Array(seats);
  const baseM2 = new Float64Array(seats);
  // the reported means are compensated (Neumaier) sums over n: a running mean drifts by many units when the prizes are
  // 1e15 and nearly equal, and the table and field totals would no longer add up to the pool
  const baseSum = new Float64Array(seats);
  const baseLost = new Float64Array(seats);
  let fieldSum = 0;
  let fieldLost = 0;
  const serMean = new Float64Array(series.length);
  const serM2 = new Float64Array(series.length);
  const pilMean = new Float64Array(series.length);
  const pilM2 = new Float64Array(series.length);
  const pairC = new Float64Array(pairs.length);
  const serValue = new Float64Array(series.length);
  const baseAnchor = new Float64Array(seats); // the first sample's values: variances are computed on values relative to them
  const serAnchor = new Float64Array(series.length);
  const crossings = series.map(() => new Int32Array(k + 2));
  const serMin = new Float64Array(series.length).fill(Infinity);
  // place histograms of the watched (configuration, seat) pairs: index = place, K = every place past the paid ones
  const places = watch.map(() => new Int32Array(k + 1));

  for (let n = 1; n <= samples; n += 1) {
    for (let i = 0; i < seats; i += 1) clock[i] = rng.exp();
    // the field's merged stream
    let sumStacks = 0;
    for (let q = 0; q < g; q += 1) { remaining[q] = countOf[q]; sumStacks += countOf[q] * stackOf[q]; }
    let time = 0;
    for (let e = 0; e < events; e += 1) {
      time += rng.exp() / sumStacks;
      eventTime[e] = time;
      let pick = 0;
      if (g > 1) {
        let target = rng.unit() * sumStacks;
        pick = g - 1;
        for (let q = 0; q < g; q += 1) {
          const weight = remaining[q] * stackOf[q];
          if (target < weight) { pick = q; break; }
          target -= weight;
        }
        if (remaining[pick] === 0) { // a rounding edge at the top of the range: take the last group with players left
          for (let q = g - 1; q >= 0; q -= 1) if (remaining[q] > 0) { pick = q; break; }
        }
      }
      remaining[pick] -= 1;
      sumStacks = 0;
      for (let q = 0; q < g; q += 1) sumStacks += remaining[q] * stackOf[q];
    }
    // places per configuration
    for (let cfg = 0; cfg < nConfigs; cfg += 1) {
      const stacks = configurations[cfg];
      for (let i = 0; i < seats; i += 1) keys[cfg * seats + i] = stacks[i] > 0 ? clock[i] / stacks[i] : Infinity;
      for (let i = 0; i < seats; i += 1) {
        const at = cfg * seats + i;
        if (stacks[i] <= 0) { const place = live[cfg] + fieldPlayers; placeOf[at] = Math.min(place, k); prize[at] = prizeAt(place); continue; }
        const key = keys[at];
        let ahead = 0;
        for (let j = 0; j < seats; j += 1) {
          if (j === i || stacks[j] <= 0) continue;
          const other = keys[cfg * seats + j];
          if (other < key || (other === key && j < i)) ahead += 1;
        }
        let lo = 0;
        let hi = events;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (eventTime[mid] < key) lo = mid + 1; else hi = mid; }
        placeOf[at] = Math.min(ahead + lo, k);
        prize[at] = prizeAt(ahead + lo);
      }
    }
    // the field's own prize in the base configuration, from its rings and the table keys that rang before each
    let fieldPrize = 0;
    {
      let before = 0;
      let count = 0;
      for (let i = 0; i < seats; i += 1) {
        if (!(configurations[0][i] > 0)) continue;
        let at = count;
        while (at > 0 && sortedKeys[at - 1] > keys[i]) { sortedKeys[at] = sortedKeys[at - 1]; at -= 1; }
        sortedKeys[at] = keys[i];
        count += 1;
      }
      for (let e = 0; e < events; e += 1) {
        while (before < count && sortedKeys[before] <= eventTime[e]) before += 1; // a table key at the same instant came first
        fieldPrize += prizeAt(e + before);
      }
    }
    for (let w = 0; w < watch.length; w += 1) places[w][placeOf[watch[w].cfg * seats + watch[w].seat]] += 1;
    for (let i = 0; i < seats; i += 1) {
      if (n === 1) baseAnchor[i] = prize[i];
      const x = prize[i] - baseAnchor[i];
      const d = x - baseMean[i];
      baseMean[i] += d / n;
      baseM2[i] += d * (x - baseMean[i]);
      const y = prize[i];
      const total = baseSum[i] + y;
      baseLost[i] += Math.abs(baseSum[i]) >= Math.abs(y) ? (baseSum[i] - total) + y : (y - total) + baseSum[i];
      baseSum[i] = total;
    }
    {
      const sum = fieldSum + fieldPrize;
      fieldLost += Math.abs(fieldSum) >= Math.abs(fieldPrize) ? (fieldSum - sum) + fieldPrize : (fieldPrize - sum) + fieldSum;
      fieldSum = sum;
    }
    const inPilot = n <= pilot;
    const m = inPilot ? n : n - pilot; // the index of this sample inside its own phase
    for (let t = 0; t < series.length; t += 1) {
      const { seat, plus, minus } = series[t];
      const x = prize[plus * seats + seat] - prize[minus * seats + seat];
      if (n === 1) serAnchor[t] = x;
      serValue[t] = x - serAnchor[t];
      if (x < serMin[t]) serMin[t] = x;
      if (inPilot) {
        const pa = placeOf[plus * seats + seat];
        const pb = placeOf[minus * seats + seat];
        if (pa !== pb) { // the boundaries after places lo+1 .. hi lie between the two finishes
          const lo = pa < pb ? pa : pb;
          const hi = pa < pb ? pb : pa;
          crossings[t][lo + 1] += 1;
          crossings[t][hi + 1] -= 1;
        }
      }
    }
    if (!inPilot) {
      for (let p = 0; p < pairs.length; p += 1) {
        const [a, b] = pairs[p];
        pairC[p] += (serValue[a] - serMean[a]) * (serValue[b] - serMean[b]) * (m - 1) / m;
      }
    }
    for (let t = 0; t < series.length; t += 1) {
      const x = serValue[t];
      const mean = inPilot ? pilMean : serMean;
      const m2 = inPilot ? pilM2 : serM2;
      const d = x - mean[t];
      mean[t] += d / m;
      m2[t] += d * (x - mean[t]);
    }
  }
  const scored = samples - pilot;
  const denominator = Math.max(1, scored - 1);
  const pilotDenominator = Math.max(1, pilot - 1);
  const sampleDenominator = Math.max(1, samples - 1);
  return {
    samples,
    base: Array.from(baseMean, (_, i) => ({ mean: baseSum[i] / samples + baseLost[i] / samples, variance: baseM2[i] / sampleDenominator })),
    fieldMean: fieldSum / samples + fieldLost / samples,
    pilotSamples: pilot,
    scoredSamples: scored,
    series: Array.from(serMean, (mean, t) => ({ mean: serAnchor[t] + mean, variance: serM2[t] / denominator, min: serMin[t] })),
    pilotSeries: Array.from(pilMean, (mean, t) => ({ mean: serAnchor[t] + mean, variance: pilM2[t] / pilotDenominator })),
    covariance: Array.from(pairC, (c) => c / denominator),
    places,
    crossings: crossings.map((diff) => {
      const counts = new Int32Array(k + 1); // counts[q] for q = 1..K
      let running = 0;
      for (let q = 1; q <= k; q += 1) { running += diff[q]; counts[q] = running; }
      return counts;
    }),
  };
}
