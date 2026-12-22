// The error table of the large-field ICM estimator (#472 PR-A): how far the sampler is from the exact answer of the
// same model, with the sampling error and the calibration of the reported standard errors, per cell and per stratum.
//
// A cell is one request whose field is a single group of equal stacks, so the exact kernel gives the reference (up to
// 10,000 players) and the sampler can be forced onto the very same request. A cell is run `reps` times with
// independent seeds; the repetition is the unit of the statistics (the seats of one repetition are not independent:
// the prizes add up to the pool).
//
// Strata come from the EXACT distribution of one sample's prize of a seat (the kernel run on the prizes after the
// guaranteed floor is taken off, and on their squares), not from what a run happens to show:
//   constant    the exact variance is 0 (relative to the second moment): nothing to estimate;
//   regular     n * variance / R^2 >= 50, R the largest distance of a possible prize from the mean (a Bernstein-type
//               sufficient condition: a deviation as large as any that can occur is expected about 50 times or more,
//               so the normal approximation of the mean and the sample variance can be trusted). Judged;
//   sparse      otherwise: a rare prize may never be seen. Reported with the share of repetitions that are unresolved
//               (reported standard error 0) and flagged `thin`; never judged.
// Every repetition stays in the denominators: unresolved ones are counted, not dropped. Pure.
import { estimateFieldIcm, estimateFieldModels } from './field-icm.js';
import { FIELD_LIMITS, FieldIcmError } from './field-model.js';
import { readList } from './input.js';
import { oracleEquities } from './exact-oracle.js';
import { exactEqualField } from './field-exact.js';

// seeds of the repetitions: integer arithmetic only
const mix = (seed, rep) => (Math.imul(seed >>> 0, 2654435761) + Math.imul(rep + 1, 1013904223)) >>> 0;
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;

function moments(stacks, field, prizes, players) {
  const floor = prizes.length < players ? 0 : prizes[prizes.length - 1];
  const shifted = prizes.map((p) => p - floor);
  const first = exactEqualField(stacks, field.count, field.stack, shifted).equities;
  const second = exactEqualField(stacks, field.count, field.stack, shifted.map((p) => p * p)).equities;
  const top = shifted[0];
  return stacks.map((_, i) => {
    const variance = second[i] - first[i] * first[i];
    const range = Math.max(top - first[i], first[i]);
    return { variance, second: second[i], range };
  });
}

// A cell's scalars and lists read once: the reference and the estimates must describe the same table.
function snapshotCell(cell, needField) {
  const copy = {};
  try {
    for (const key of ['name', 'players', 'totalChips', 'hero']) copy[key] = cell[key];
    for (const key of ['stacks', 'prizes', 'fieldStacks']) {
      const list = cell[key];
      if (list === undefined) {
        if (key === 'fieldStacks' && !needField) continue;
        throw invalid(`${key} must be a list`);
      }
      copy[key] = readList(list, 1, 100000, `${key} must be a list of 1 to 100000 numbers`, invalid);
    }
  } catch {
    throw invalid('a cell cannot be read');
  }
  const positive = (x) => typeof x === 'number' && x > 0 && Number.isFinite(x);
  if (!copy.stacks.every(positive) || (copy.fieldStacks !== undefined && !copy.fieldStacks.every(positive))) throw invalid('stacks must be positive finite numbers');
  if (!copy.prizes.every((p) => Number.isSafeInteger(p) && p >= 0)) throw invalid('prizes must be non-negative whole units');
  return copy;
}

const invalid = (message) => new FieldIcmError('FIELD_ICM_INVALID', message);
const snapshotCells = (cells, needField) => readList(cells, 1, 100000, 'cells must be a list', invalid).map((cell) => snapshotCell(cell, needField));

// The exact sum of positive finite doubles, in units of 2^-1074 (every finite double is a whole number of them): a sum
// of doubles is rounded, so `2^52 + 0.25` would pass a whole-number check after it.
function exactUnits(values) {
  const view = new DataView(new ArrayBuffer(8));
  let units = 0n;
  for (const value of values) {
    view.setFloat64(0, value);
    const bits = view.getBigUint64(0);
    const exponent = (bits >> 52n) & 0x7ffn;
    const fraction = bits & 0xfffffffffffffn;
    units += exponent === 0n ? fraction : (fraction | 0x10000000000000n) << (exponent - 1n);
  }
  return units;
}

// The number of chips `units` stands for, or null when it is not a whole safe number of chips.
function wholeChips(units) {
  const chips = units >> 1074n;
  return chips << 1074n === units && chips <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(chips) : null;
}

/**
 * `cells`: `[{ name, players, totalChips, stacks, hero, prizes }]`; `reps`, `samples`, `seed`. Returns
 * `{ cells: [{ name, stratum[], seats[], bubble[] }] }` where a seat row is
 * `{ seat, exact, stratum, meanEstimate, zBias, biasT, spreadRatio, within2, within3, unresolved, thin }` and a
 * bubble row `{ villain, exact, ok, noisy, coverage95, zBias }`.
 */
export function buildErrorTable({ cells, reps, samples: givenSamples, seed: givenSeed }) {
  const samples = givenSamples === undefined ? FIELD_LIMITS.defaultSamples : givenSamples;
  const seed = givenSeed === undefined ? 1 : givenSeed;
  if (!(Number.isSafeInteger(samples) && samples >= FIELD_LIMITS.minSamples && samples <= FIELD_LIMITS.maxSamples)) throw invalid('samples is a whole number within the limits');
  if (!(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff)) throw invalid('seed is a whole number from 0 to 2^32 - 1');
  const out = [];
  if (!(Number.isSafeInteger(reps) && reps >= 1 && reps <= 1000000)) throw invalid('reps must be a whole number from 1 to 1000000');
  for (const cell of snapshotCells(cells, false)) {
    const request = {
      players: cell.players, totalChips: cell.totalChips, table: { stacks: cell.stacks, hero: cell.hero }, prizes: cell.prizes,
    };
    const options = { minPlayers: 2, forceMonteCarlo: true };
    const exact = estimateFieldIcm(request, { minPlayers: 2 });
    const group = { count: cell.players - cell.stacks.length, stack: (cell.totalChips - cell.stacks.reduce((a, b) => a + b, 0)) / (cell.players - cell.stacks.length) };
        const flat = cell.prizes.every((p) => p === cell.prizes[0]) && cell.prizes.length === cell.players;
    const mom = moments(cell.stacks, group, cell.prizes, cell.players);
    const runs = [];
    for (let r = 0; r < reps; r += 1) runs.push(estimateFieldIcm({ ...request, samples, seed: mix(seed, r) }, options));
    const seats = cell.stacks.map((_, i) => {
      // everything is measured on the excess over the guaranteed prize: a large floor must not hide the variation
      const value = exact.seats[i].equity.excess;
      const stratum = flat ? 'constant'
        : (samples * mom[i].variance / (mom[i].range * mom[i].range) >= 50 ? 'regular' : 'sparse');
      const estimates = runs.map((run) => run.seats[i].equity.excess);
      const ses = runs.map((run) => run.seats[i].equity.se);
      const unresolved = ses.filter((se) => !(se > 0)).length;
      const z = estimates.map((e, r) => (ses[r] > 0 ? (e - value) / ses[r] : null)).filter((v) => v !== null);
      const m = mean(estimates);
      const sd = Math.sqrt(estimates.reduce((a, e) => a + (e - m) ** 2, 0) / Math.max(1, estimates.length - 1));
      // bias against the spread of the repetitions themselves (a t statistic over independent repetitions)
      const biasT = sd > 0 ? (m - value) / (sd / Math.sqrt(estimates.length)) : null;
      const zBias = z.length ? mean(z) : null;
      return {
        seat: i,
        exact: value,
        stratum,
        meanEstimate: m,
        zBias,
        biasT,
        // reported standard error over the real spread of the repetitions (1 = calibrated); unresolved runs count as misses
        meanSe: mean(ses),
        sdOfEstimates: sd,
        spreadRatio: sd > 0 ? mean(ses) / sd : null,
        within2: z.filter((v) => Math.abs(v) <= 2).length / reps,
        within3: z.filter((v) => Math.abs(v) <= 3).length / reps,
        unresolved,
        thin: runs.filter((run) => run.seats[i].thin).length,
        reps,
      };
    });
    const bubble = exact.bubble.map((row, v) => {
      const got = runs.map((run) => run.bubble[v]);
      const ok = got.filter((b) => b.status === 'ok');
      if (row.status !== 'ok') { // no resolved exact reference: counts only, never a coverage or bias made of a missing number
        return {
          villain: row.villain, exact: null, status: row.status, reference: 'unavailable', reps, ok: ok.length, noisy: got.filter((b) => b.status === 'noisy').length, coverage95: null, zBias: null, riskPremiumCoverage95: null,
        };
      }
      const covered = ok.filter((b) => b.sampling95[0] <= row.bf && row.bf <= b.sampling95[1]);
      const z = ok.filter((b) => b.se > 0).map((b) => (b.bf - row.bf) / b.se);
      return {
        villain: row.villain,
        exact: row.bf,
        status: row.status,
        reference: 'resolved',
        reps,
        ok: ok.length,
        noisy: got.filter((b) => b.status === 'noisy').length,
        coverage95: ok.length ? covered.length / ok.length : null,
        zBias: z.length ? mean(z) : null,
        riskPremiumCoverage95: ok.length ? ok.filter((b) => Math.abs(b.riskPremium - row.riskPremium) <= 1.96 * b.riskPremiumSe).length / ok.length : null,
        // what the sampler reports, next to the exact values: the mean estimate and the mean standard error of the ok runs
        exactRiskPremium: row.riskPremium,
        bfMean: ok.length ? mean(ok.map((b) => b.bf)) : null,
        bfMeanSe: ok.length ? mean(ok.map((b) => b.se)) : null,
        riskPremiumMean: ok.length ? mean(ok.map((b) => b.riskPremium)) : null,
        riskPremiumMeanSe: ok.length ? mean(ok.map((b) => b.riskPremiumSe)) : null,
      };
    });
    // a small field has a second, independent reference: the subset oracle on all the stacks the model stands for
    let oracleCheck = null;
    if (cell.players <= 20) {
      const floor = cell.prizes.length < cell.players ? 0 : cell.prizes[cell.prizes.length - 1];
      const fieldStack = group.stack;
      const truth = oracleEquities([...cell.stacks, ...new Array(group.count).fill(fieldStack)], cell.prizes.map((p) => p - floor));
      let worst = 0;
      cell.stacks.forEach((_, i) => { worst = Math.max(worst, Math.abs(truth[i] - exact.seats[i].equity.excess) / Math.max(1, Math.abs(truth[i]))); });
      oracleCheck = { maxRelativeDifference: worst };
    }
    out.push({
      name: cell.name, players: cell.players, paidPlaces: cell.prizes.length, samples, reps, seats, bubble, oracleCheck,
    });
  }
  return { cells: out };
}

/**
 * The judgement of the regular rows: the bias t statistic within 4 (with 200 repetitions it separates a bias of half a
 * standard error with >99% power; a smaller bias is not detectable and not claimed), the reported-to-actual spread
 * ratio in [0.85, 1.15] and the 2-sigma rate at least 0.9, the last two from 100 repetitions on.
 */
export function judgeRegular(table, { reps }) {
  const failures = [];
  for (const cell of table.cells) {
    for (const row of cell.seats) {
      if (row.stratum !== 'regular') continue;
      if (row.biasT !== null && Math.abs(row.biasT) > 4) failures.push(`${cell.name} seat ${row.seat}: bias t ${row.biasT.toFixed(2)}`);
      if (reps >= 100 && !(row.spreadRatio >= 0.85 && row.spreadRatio <= 1.15)) failures.push(`${cell.name} seat ${row.seat}: spread ratio ${row.spreadRatio}`);
      if (reps >= 100 && !(row.within2 >= 0.9)) failures.push(`${cell.name} seat ${row.seat}: within 2 sigma ${row.within2}`);
    }
  }
  return failures;
}

/**
 * The model error beside the sampling error, for fields small enough for the subset oracle (at most 20 players):
 * `cells`: `[{ name, stacks (the table), fieldStacks (the real stacks behind it), hero, prizes }]`. The truth is the oracle
 * on all the real stacks; the two models see only the average of `fieldStacks` (equal, exact) and the spread of it
 * (sampled). `inRange` says whether the truth lies between the two models' values, `gap` how far apart they are. It is a
 * sensitivity table: nothing promises that the truth is inside.
 */
export function buildModelTable({ cells, samples, seed }) {
  return {
    cells: snapshotCells(cells, true).map((cell) => {
      const all = [...cell.stacks, ...cell.fieldStacks];
      const floor = cell.prizes.length < all.length ? 0 : cell.prizes[cell.prizes.length - 1];
      const truth = oracleEquities(all, cell.prizes.map((p) => p - floor)); // the excess over the guaranteed prize
      // table (whole chips) and field apart: the subtotals and the total are checked on their exact sums
      const tableUnits = exactUnits(cell.stacks);
      const fieldUnits = exactUnits(cell.fieldStacks);
      const totalChips = wholeChips(tableUnits + fieldUnits);
      if (wholeChips(tableUnits) === null || wholeChips(fieldUnits) === null || totalChips === null) throw invalid('the chips of the table and of the field must each add up to a whole safe number of chips');
      const models = estimateFieldModels({
        players: all.length, totalChips, table: { stacks: cell.stacks, hero: cell.hero }, prizes: cell.prizes, samples, seed,
      }, { minPlayers: 2 });
      return {
        name: cell.name,
        players: all.length,
        seats: cell.stacks.map((stack, i) => {
          const range = models.modelRange[i];
          const slack = 1e-9 * Math.max(1, Math.abs(truth[i]), Math.abs(range.low), Math.abs(range.high)); // rounding of the three routes, scaled to the number
          return {
            seat: i, stack, floor, truth: truth[i], equal: models.equal.seats[i].equity.excess, spread: models.spread.seats[i].equity.excess,
            gap: range.gap, gapSe: range.gapSe, inRange: truth[i] >= range.low - slack && truth[i] <= range.high + slack,
          };
        }),
      };
    }),
  };
}
