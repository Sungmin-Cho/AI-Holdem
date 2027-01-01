// Large-field ICM (#472 PR-A): the equities, bubble factors and risk premiums of a table of up to nine seats inside a
// tournament of 10 to 10,000 players whose other stacks are only summarised, with the errors shown apart.
//
// Two errors are never mixed. The SAMPLING error is the standard error of a Monte Carlo mean inside one field model; a
// field of equal stacks is solved exactly and has none. The MODEL error is the distance between field models (what
// the unknown stacks might do); `estimateFieldModels` shows it as the range between two named models, a sensitivity
// and not a bound. Every number is a Malmuth-Harville ICM estimate from public stacks and a payout list: it is not a
// proof of skill or of profit. Pure; imports training and shared modules only.
import { riskPremium } from '../pushfold/icm-value.js';
import { exactEqualField } from './field-exact.js';
import { sampleField } from './field-mc.js';
import {
  FIELD_LIMITS, FieldIcmError, checkWork, estimateWork, readRequest,
} from './field-model.js';

export { FIELD_LIMITS, FieldIcmError };

/** The resolution rules and the bubble-factor guard on their own, for the tests that pin their thresholds. */
export const resolutionRules = Object.freeze({
  isThin: (...args) => isThin(...args),
  pairResolved: (...args) => pairResolved(...args),
  bubbleOf: (...args) => bubbleOf(...args),
  pilotTells: (...args) => pilotTells(...args),
});

const ASSUMPTIONS = Object.freeze([
  'Malmuth-Harville: the next place goes to a player with probability equal to its share of the chips still in play.',
  'The players behind the table are modelled as groups of equal stacks; their real stacks are not known.',
  'A value is an estimate from public stacks and the payout list, not a proof of skill or profit.',
]);

const EPS = 2 ** -52;
const RELATIVE_WIDTH = 1e-6;
const THIN_HITS = 30;
// how many square roots of an observed crossing count lie between it and the expected count that is trusted
const CROSSING_Z = 2;
const UNSIZED_SHARE = 0.05;

// The prizes every kernel works on: each place shifted down by the smallest prize every finisher gets (the last place's
// when all N places pay, 0 otherwise; the rule of training/pushfold/icm-value.js). A constant added to every place moves
// every equity by that constant and changes no difference, and the smaller numbers keep the arithmetic clear of the
// size of the guaranteed prize. The floor is added back only in the displayed value; `excess` keeps the centred one.
function floorOf(request) {
  return request.prizes.length < request.players ? 0 : request.prizes[request.prizes.length - 1];
}

// The heads-up all-in used for a bubble factor: hero risks min(hero, villain) chips against the villain.
function wagerConfigurations(stacks, hero, villain) {
  const e = Math.min(stacks[hero], stacks[villain]);
  const win = stacks.slice();
  win[hero] += e; win[villain] -= e;
  const lose = stacks.slice();
  lose[hero] -= e; lose[villain] += e;
  return { win, lose };
}

// A sample cannot show what it never saw: when few samples finished on one side of a place, a jump in the prize list
// there can move the true mean by more than the standard error, and the standard error is no warning. For every place
// q the jump is shifted[q - 1] - shifted[q] (the unpaid places pay 0); `above` samples finished above it and the rest
// at or under it, and the rule of three bounds what could be unseen on the thinner side by jump * (min + 3) / n. The
// bounds of all the boundaries whose thinner side has fewer than THIN_HITS samples ADD UP (a staircase of small jumps
// nobody reached is as blind as one big jump); a seat is `thin` when the sum is over three standard errors. Both sides
// count: a rare first prize and a rare last place (a bust that pays nothing) are the same kind of blind spot.
function isThin(places, shifted, n, se) {
  const k = shifted.length;
  let above = 0;
  let unseen = 0; // what the rule of three allows to be missing, summed over every boundary that is thin on either side
  for (let q = 1; q <= k; q += 1) {
    above += places[q - 1];
    const thinner = Math.min(above, n - above);
    if (thinner >= THIN_HITS) continue;
    unseen += (shifted[q - 1] - (q < k ? shifted[q] : 0)) * (thinner + 3) / n;
  }
  return unseen > 3 * se;
}

// The same blindness in a PAIRED difference. The first half of the samples is a PILOT: it decides whether the bubble
// factor is published, and only the second half estimates it. A rule on the very samples that estimate a ratio selects
// them (the ones that missed a rare crossing look the most resolved, and a count gate admits only the lucky counts);
// with the decision taken on independent samples the published estimate is not selected by it.
// A bubble factor is a ratio of two paired differences (hero's prize before
// minus after losing the wager, after winning minus before), and the shared clocks make the configurations nested: a
// big prize is changed by the wager in only a few samples even where each configuration reached it often. `crossings[q]`
// counts the PILOT samples in which the two prizes lay on different sides of the boundary after place q. What the
// estimating half (never fewer samples) can expect to see is what matters, not this one count: a pilot that happens to
// count 30 where 20 are expected would publish, and the estimating half may then see almost none. So a boundary is
// trusted only when a lower bound for the expected count, count - CROSSING_Z * sqrt(count), is THIN_HITS or more (a
// count of 44 or more). That makes such a miss rarer; it does not rule it out. A boundary not trusted may carry up to
// jump * (count + 3) / n that the sample cannot size.
// The difference is `resolved` only when those amounts, added up, stay under three of its standard errors AND under
// UNSIZED_SHARE of the difference itself: the first alone lets a sample that missed a crossing by luck through (its
// standard error is small exactly because the crossing is missing), the second caps what the answer may rest on
// but cannot see. The count + 3 is a diagnostic size, not a confidence bound (for a count that is not 0).
function pairResolved(crossings, shifted, n, se, magnitude) {
  const k = shifted.length;
  let unseen = 0;
  for (let q = 1; q <= k; q += 1) {
    if (crossings[q] - CROSSING_Z * Math.sqrt(crossings[q]) >= THIN_HITS) continue;
    unseen += (shifted[q - 1] - (q < k ? shifted[q] : 0)) * (crossings[q] + 3) / n;
  }
  return unseen <= 3 * se && unseen <= UNSIZED_SHARE * Math.abs(magnitude);
}

function exactResult(request, villains, shifted) {
  const { stacks, hero, groups } = request;
  const { count, stack } = groups[0];
  const base = exactEqualField(stacks, count, stack, shifted);
  if (shifted.every((p) => p === 0) || shifted.slice(1).every((p) => p === 0)) return { base, bubble: villains.map((villain) => ({ villain })) };
  const now = base.equities[hero];
  const bubble = villains.map((villain) => {
    const { win, lose } = wagerConfigurations(stacks, hero, villain);
    const dLose = now - exactEqualField(lose, count, stack, shifted).equities[hero];
    const dWin = exactEqualField(win, count, stack, shifted).equities[hero] - now;
    return { villain, dLose, dWin };
  });
  return { base, bubble };
}

// The first floor(samples / 2) samples are the pilot: the only ones publication is decided on (and the only ones that
// count crossings). The rest estimate, never fewer, so a count the pilot trusts is expected at least as often there.
function sampledResult(request, villains, shifted) {
  const { stacks, hero, groups, samples, seed } = request;
  const configurations = [stacks];
  const series = [];
  const pairs = [];
  for (const villain of villains) {
    const { win, lose } = wagerConfigurations(stacks, hero, villain);
    const loseAt = configurations.push(lose) - 1;
    const winAt = configurations.push(win) - 1;
    const first = series.length;
    series.push({ seat: hero, plus: 0, minus: loseAt }, { seat: hero, plus: winAt, minus: 0 });
    pairs.push([first, first + 1]);
  }
  // the place histograms the rare-prize check reads: every seat in the base configuration, the hero in the others
  const watch = stacks.map((_, seat) => ({ cfg: 0, seat }));
  for (let cfg = 1; cfg < configurations.length; cfg += 1) watch.push({ cfg, seat: hero });
  return sampleField({
    configurations, groups, prizes: shifted, samples, seed, series, pairs, watch, pilot: Math.floor(samples / 2),
  });
}

// `source` says what the ratio is from: 'exact' (computed, or known in closed form) or 'sampled'. A sample whose estimate
// has no observed variance (se 0) is still 'sampled': its values agreed, which does not make them exact.
const withRisk = (villain, bf, se, interval, source) => ({
  villain,
  status: 'ok',
  source,
  bf,
  se,
  sampling95: interval,
  riskPremium: riskPremium(bf),
  riskPremiumSe: se === 0 ? 0 : se / ((1 + bf) * (1 + bf)),
});

// a pilot difference is a tell of its own when its mean is over three of its standard errors
const pilotTells = (series, count) => series.mean > 3 * Math.sqrt(series.variance / count);

// `noise` is null for an exact result (`exact` = the rounding-error bound of one equity) or the moments of a sample.
function bubbleOf(villain, shifted, dLose, dWin, noise, exact) {
  const none = (status) => ({
    villain, status, bf: null, se: null, sampling95: null, riskPremium: null, riskPremiumSe: null,
  });
  if (shifted.every((p) => p === 0)) return none('flat');
  if (shifted.slice(1).every((p) => p === 0)) return withRisk(villain, 1, 0, [1, 1], 'exact');
  if (noise === null) {
    const eps = exact.units * EPS * exact.pool;
    if (!(dWin > 2 * eps && dLose > 2 * eps)) return none('numerical-limit');
    const lo = (dLose - 2 * eps) / (dWin + 2 * eps);
    const hi = (dLose + 2 * eps) / (dWin - 2 * eps);
    if (!((hi - lo) / lo <= RELATIVE_WIDTH)) return none('numerical-limit');
    const bf = dLose / dWin;
    return withRisk(villain, bf, 0, [bf, bf], 'exact');
  }
  const {
    n, varW, varL, cov, resolved,
  } = noise;
  const seW = Math.sqrt(varW / n);
  const seL = Math.sqrt(varL / n);
  // the ratio is only told when the PILOT found both differences to be tells of their own (each over three standard
  // errors, no rare crossing of a payout boundary left unseen: `resolved`); the estimating half only has to give a
  // defined ratio, so that what is published does not select the sample it is estimated from
  // So the pilot decides what is resolved and the estimating half still checks the signs: it can find a difference at or
  // under 0 where the pilot found it over three standard errors. The sign is then not determined, no ratio is published
  // and the row is 'noisy' like any other. Rare by construction: for one difference under the normal approximation, the
  // chance of both (the pilot finding it, the estimating half not) is at most about 0.45% whatever its true mean (the
  // worst is a mean of 1.5 standard errors, where both halves have to miss by 1.5), so at most about 0.9% for the two.
  if (!(resolved && dWin > 0 && dLose > 0 && Number.isFinite(seW) && Number.isFinite(seL))) return none('noisy');
  const bf = dLose / dWin;
  const variance = (varL - 2 * bf * cov + bf * bf * varW) / (n * dWin * dWin);
  const se = Math.sqrt(Math.max(0, variance));
  return withRisk(villain, bf, se, [bf - 1.96 * se, bf + 1.96 * se], 'sampled');
}

/**
 * Estimates for one field model. Input: see `readRequest` (field-model.js). Output (all numbers are prize units):
 *   `seats[i]`    `{ seat, stack, equity: { value, se, excess }, share, thin? }`: `excess` is the equity above the
 *                 guaranteed prize `floor` (the number the error is measured on), `thin` (sampled only) says a rare
 *                 prize no sample could have seen may move the true value by more than its standard error
 *   `fieldEquity` what all the players behind the table get together, counted on its own
 *   `bubble`      for the hero against each other table seat: `{ villain, status, bf, se, sampling95, riskPremium,
 *                 riskPremiumSe }`; status 'ok', 'flat', 'noisy' (a sample too thin to tell the ratio) or
 *                 'numerical-limit' (the exact arithmetic cannot tell it to 1e-6); an 'ok' row also has `source`,
 *                 'exact' or 'sampled' (not the same as `se` 0: a sample may observe no variance)
 *   `method`      'closed-form' (winner takes all: the chip share, `se` 0), 'exact' (field of equal stacks, `se` 0) or
 *                 'monte-carlo'
 * `options` is the seam of tests and of the error table, not of the public input: `minPlayers` (a smaller field than
 * the public minimum) and `forceMonteCarlo` (the sampler even where an exact answer exists).
 */
export function estimateFieldIcm(raw, options = {}) {
  const { minPlayers: given, forceMonteCarlo: forced } = options;
  const minPlayers = given === undefined ? FIELD_LIMITS.minPlayers : given;
  const forceMonteCarlo = forced === true;
  const request = readRequest(raw, { minPlayers });
  const estimate = estimateWork(request, { forceMonteCarlo });
  checkWork(estimate);
  return estimateChecked(request, estimate);
}

function estimateChecked(request, estimate) {
  const { stacks, hero } = request;
  const villains = [];
  for (let seat = 0; seat < stacks.length; seat += 1) if (seat !== hero) villains.push(seat);
  const floor = floorOf(request);
  const shifted = request.prizes.map((p) => p - floor);
  const shiftedPool = shifted.reduce((a, b) => a + b, 0);
  let seats;
  let fieldEquity;
  let bubble;
  if (estimate.method === 'closed-form') {
    const first = request.prizes[0];
    seats = stacks.map((stack, seat) => {
      const value = first * stack / request.totalChips;
      return { seat, stack, equity: { value, se: 0, excess: value }, share: stack / request.totalChips };
    });
    { const value = first * request.fieldChips / request.totalChips; fieldEquity = { value, se: 0, excess: value }; }
    bubble = villains.map((villain) => bubbleOf(villain, shifted, 0, 0, null, null));
  } else if (estimate.method === 'exact') {
    const { base, bubble: rows } = exactResult(request, villains, shifted);
    seats = stacks.map((stack, seat) => ({
      seat, stack, equity: { value: floor + base.equities[seat], se: 0, excess: base.equities[seat] }, share: (floor + base.equities[seat]) / request.pool,
    }));
    fieldEquity = { value: request.fieldPlayers * floor + base.fieldEquity, se: 0, excess: base.fieldEquity };
    const steps = Math.min(request.fieldPlayers, request.prizes.length - 1);
    const units = steps + stacks.length + 3 + (steps + 1) * 2 ** (stacks.length - 1);
    bubble = rows.map((row) => bubbleOf(row.villain, shifted, row.dLose, row.dWin, null, { units, pool: shiftedPool }));
  } else {
    const run = sampledResult(request, villains, shifted);
    const n = run.samples;
    seats = stacks.map((stack, seat) => ({
      seat,
      stack,
      equity: { value: floor + run.base[seat].mean, se: Math.sqrt(run.base[seat].variance / n), excess: run.base[seat].mean },
      share: (floor + run.base[seat].mean) / request.pool,
    }));
    seats.forEach((seat, i) => { seat.thin = isThin(run.places[i], shifted, n, seat.equity.se); });
    fieldEquity = { value: request.fieldPlayers * floor + run.fieldMean, se: null, excess: run.fieldMean };
    bubble = villains.map((villain, v) => {
      // decided on the pilot half, estimated on the other half: what is published cannot select the estimate
      const lose = run.series[2 * v];
      const win = run.series[2 * v + 1];
      const pilotLose = run.pilotSeries[2 * v];
      const pilotWin = run.pilotSeries[2 * v + 1];
      const np = run.pilotSamples;
      const resolved = pilotTells(pilotLose, np) && pilotTells(pilotWin, np) && pairResolved(run.crossings[2 * v], shifted, np, Math.sqrt(pilotLose.variance / np), pilotLose.mean)
        && pairResolved(run.crossings[2 * v + 1], shifted, np, Math.sqrt(pilotWin.variance / np), pilotWin.mean);
      return bubbleOf(villain, shifted, lose.mean, win.mean, {
        n: run.scoredSamples, varL: lose.variance, varW: win.variance, cov: run.covariance[v], resolved,
      }, null);
    });
  }
  return {
    version: 1,
    method: estimate.method,
    model: { kind: request.model, cv: request.cv, groups: request.groups.map((group) => ({ ...group })) },
    players: request.players,
    paidPlaces: request.prizes.length,
    pool: request.pool,
    floor,
    hero,
    seats,
    fieldEquity,
    bubble,
    sampling: estimate.method === 'monte-carlo' ? { samples: request.samples, seed: request.seed, work: estimate.work } : { samples: null, seed: null, work: estimate.work },
    assumptions: [...ASSUMPTIONS],
  };
}

/**
 * The model error shown apart from the sampling error: the same request under two named field models, equal stacks
 * (exact) and a spread (the exponential shape at the same average, sampled). `modelRange[i]` is the interval between
 * the two equities of seat i above the guaranteed prize (`floor`, added back for display only) and the standard error of that gap (the spread run's; the equal run has none). It says
 * how much the answer moves with the unknown stacks; it is neither a bound on the truth nor a coverage claim.
 * The work of both runs is admitted before either starts.
 */
export function estimateFieldModels(raw, options = {}) {
  const { minPlayers: given, forceMonteCarlo: forced } = options;
  const minPlayers = given === undefined ? FIELD_LIMITS.minPlayers : given;
  // the caller's object is read once; both models are then built from that one checked copy
  const forceMonteCarlo = forced === true;
  const equalRequest = readRequest(raw, { minPlayers, field: { model: 'equal' } });
  const common = {
    players: equalRequest.players,
    totalChips: equalRequest.totalChips,
    table: { stacks: equalRequest.stacks, hero: equalRequest.hero },
    prizes: equalRequest.prizes,
    samples: equalRequest.samples,
    seed: equalRequest.seed,
  };
  const spreadRequest = readRequest(common, { minPlayers, field: { model: 'spread', cv: 1 } });
  const equalWork = estimateWork(equalRequest, { forceMonteCarlo });
  const spreadWork = estimateWork(spreadRequest, { forceMonteCarlo });
  checkWork(equalWork);
  checkWork(spreadWork);
  checkWork({ method: 'monte-carlo', work: equalWork.work + spreadWork.work });
  const equal = estimateChecked(equalRequest, equalWork);
  const spread = estimateChecked(spreadRequest, spreadWork);
  const modelRange = equal.seats.map((seat, i) => {
    // distances are taken on the excess over the guaranteed prize (the floor is common to both runs)
    const a = seat.equity.excess;
    const b = spread.seats[i].equity.excess;
    // (The two runs are taken as independent. Only a forced sampler on a field of one player samples both from the same
    // seed and the same one group, so their draws are shared; the covariance left out is positive, so this overstates the
    // standard error of the gap. The public path never forces the sampler.)
    const gapSe = Math.sqrt(seat.equity.se ** 2 + spread.seats[i].equity.se ** 2);
    // `diff` is signed (the spread model minus the equal-stack one); `gap` is its absolute value
    return {
      seat: seat.seat, low: Math.min(a, b), high: Math.max(a, b), gap: Math.abs(a - b), diff: b - a, gapSe, floor: equal.floor,
    };
  });
  return { equal, spread, modelRange };
}
