// Prints the error table of the large-field ICM estimator (#472): node scripts/icm-field-error-table.mjs
//   [--reps R] [--samples N] [--seed S] [--cases ci|full] [--json]
// The `full` cases include fields of up to 10,000 players and are for offline runs, not for CI.
import { buildErrorTable, buildModelTable, judgeRegular } from '../training/icm/error-table.js';

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? fallback : process.argv[at + 1];
};
const reps = Number(arg('reps', 200));
const samples = Number(arg('samples', 20000));
const seed = Number(arg('seed', 1));
const which = arg('cases', 'ci');
const json = process.argv.includes('--json');
for (const [name, value] of [['reps', reps], ['samples', samples], ['seed', seed]]) {
  if (!Number.isSafeInteger(value) || value < 1) { process.stderr.write(`--${name} must be a positive whole number\n`); process.exit(2); }
}

const ladder = (places, top) => Array.from({ length: places }, (_, i) => Math.max(1, Math.round(top / ((i + 1) * Math.sqrt(i + 1)))));
const CI = [
  { name: 'N=30 K=5', players: 30, totalChips: 3000, stacks: [160, 90, 70, 120], hero: 0, prizes: [500, 300, 200, 120, 80] },
  { name: 'N=60 K=9 bubble', players: 60, totalChips: 6000, stacks: [200, 120, 80, 60, 150, 90], hero: 1, prizes: ladder(9, 600) },
  { name: 'N=100 WTA-heavy', players: 100, totalChips: 10000, stacks: [300, 150, 80, 120, 60, 90], hero: 0, prizes: [3000, 2000, 1200, 800, 500, 300, 200, 100] },
];
const FULL = [
  ...CI,
  { name: 'N=1000 K=150', players: 1000, totalChips: 100000, stacks: [400, 100, 60, 250, 90, 130, 75, 120, 100], hero: 0, prizes: ladder(150, 20000) },
  { name: 'N=10000 K=1500', players: 10000, totalChips: 1000000, stacks: [300, 100, 60, 250, 90, 130, 75, 120, 100], hero: 0, prizes: ladder(1500, 200000) },
  { name: 'N=10000 sparse top (asymmetric)', players: 10000, totalChips: 500000, stacks: [50, 50], hero: 0, prizes: [1000000, ...new Array(4999).fill(1)] },
];
const MODEL = [
  { name: '16 players, even field', stacks: [300, 150, 80], fieldStacks: [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100], hero: 0, prizes: [500, 300, 200, 100] },
  { name: '16 players, one big stack behind', stacks: [300, 150, 80], fieldStacks: [600, 60, 60, 60, 60, 50, 50, 40, 40, 40, 40, 30, 30], hero: 0, prizes: [500, 300, 200, 100] },
  { name: '14 players, short field', stacks: [200, 100], fieldStacks: [150, 120, 100, 90, 80, 60, 50, 40, 30, 20, 10, 10], hero: 1, prizes: [400, 250, 150, 100, 50] },
];
const table = buildErrorTable({ cells: which === 'full' ? FULL : CI, reps, samples, seed });
const models = buildModelTable({ cells: MODEL, samples, seed });
if (json) {
  process.stdout.write(`${JSON.stringify({ ...table, models })}\n`);
} else {
  for (const cell of table.cells) {
    process.stdout.write(`\n${cell.name}: players ${cell.players}, paid ${cell.paidPlaces}, samples ${cell.samples}, repetitions ${cell.reps}\n`);
    for (const row of cell.seats) {
      process.stdout.write(`  seat ${row.seat} [${row.stratum}] exact ${row.exact.toFixed(4)} mean ${row.meanEstimate.toFixed(4)} biasT ${row.biasT === null ? '-' : row.biasT.toFixed(2)} zBias ${row.zBias === null ? '-' : row.zBias.toFixed(3)} spread ${row.spreadRatio === null ? '-' : row.spreadRatio.toFixed(3)} se ${row.meanSe.toFixed(4)} sd ${row.sdOfEstimates.toFixed(4)} <=2s ${row.within2 === null ? '-' : row.within2.toFixed(3)} <=3s ${row.within3 === null ? '-' : row.within3.toFixed(3)} unresolved ${row.unresolved} thin ${row.thin}\n`);
    }
    if (cell.oracleCheck !== null) process.stdout.write(`  oracle cross-check: largest relative difference ${cell.oracleCheck.maxRelativeDifference.toExponential(2)}\n`);
    for (const b of cell.bubble) {
      process.stdout.write(`  bf vs seat ${b.villain}: exact ${b.exact === null ? b.status : b.exact.toFixed(4)} ok ${b.ok}/${b.reps} noisy ${b.noisy} coverage95 ${b.coverage95 === null ? '-' : b.coverage95.toFixed(3)} rpCoverage95 ${b.riskPremiumCoverage95 === null ? '-' : b.riskPremiumCoverage95.toFixed(3)} zBias ${b.zBias === null ? '-' : b.zBias.toFixed(3)} bf ${b.bfMean === null || b.bfMean === undefined ? '-' : `${b.bfMean.toFixed(4)} se ${b.bfMeanSe.toFixed(4)}`} rp ${b.riskPremiumMean === null || b.riskPremiumMean === undefined ? '-' : `${b.riskPremiumMean.toFixed(5)} (exact ${b.exactRiskPremium.toFixed(5)}) se ${b.riskPremiumMeanSe.toFixed(5)}`}${b.reference === 'unavailable' ? ' (no resolved exact reference)' : ''}\n`);
    }
  }
  process.stdout.write('\nmodel error (the oracle on the real stacks against the two field models; a sensitivity, not a bound)\n');
  for (const cell of models.cells) {
    for (const row of cell.seats) {
      process.stdout.write(`  ${cell.name} seat ${row.seat}: truth ${row.truth.toFixed(3)} equal ${row.equal.toFixed(3)} spread ${row.spread.toFixed(3)} gap ${row.gap.toFixed(3)} +- ${row.gapSe.toFixed(3)} inRange ${row.inRange}\n`);
    }
  }
  const failures = judgeRegular(table, { reps });
  process.stdout.write(failures.length ? `\nJUDGEMENT FAILED\n${failures.join('\n')}\n` : '\nregular rows: judged, none failed\n');
  if (failures.length) process.exitCode = 1;
}
