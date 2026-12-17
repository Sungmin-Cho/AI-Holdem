// #413 PR-B2c: the acceptance matrix of the independent-seats solver on the real, SHA-pinned tables.
// The 19.7 MB three-way table is not committed (build it with tools/build-allin-tables.js and point PF_ALLIN3_FILE at
// it), so CI skips this file; its run is the acceptance of the PR. The cases were fixed before they were measured. Every
// case must finish within its time budget with `converged === true`, one finite gain per seat, every gain at most
// the target (and the 0.01 BB of the issue), and the whole run must stay within the memory budget; a miss fails the case.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openAllin2, openAllin3 } from '../training/pushfold/allin-tables.js';
import { openFractions } from '../training/pushfold/pf-open.js';
import { buildIndependentModel } from '../training/pushfold/pf-model.js';
import { analyzeIndependentProfile, createIndependentSolver } from '../training/pushfold/pf-indep.js';

const pairBytes = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
const pairPin = fs.readFileSync(new URL('../training/data/allin2-v1.sha256', import.meta.url), 'utf8').split(/\s+/)[0]; // the committed pin, not the bytes' own digest
const pairTable = openAllin2(pairBytes, pairPin);
const FILE = process.env.PF_ALLIN3_FILE;
const pinned = fs.readFileSync(new URL('../training/data/allin3-v1.sha256', import.meta.url), 'utf8').split(/\s+/)[0];
const skip = FILE ? false : 'set PF_ALLIN3_FILE to the built three-way table to run this check';

const TARGET = 0.009;
const BUDGET_SECONDS = 600; // per case, one core, the build of the model (shared by every case) included
const CHUNK = 25; // iterations between two looks at the clock: the deadline is cooperative, the heavy-run lock is the hard stop
const BUDGET_RSS_KB = 1.5 * 1024 * 1024; // the whole process, three-way matrix included

const even = (n, bb) => new Array(n).fill(bb * 100);
const bb = (...list) => list.map((x) => x * 100);
const ICM4 = [50, 30, 20];
const ICM6 = [40, 25, 15, 10, 6, 4];
const ICM9 = [40, 25, 15, 10, 6, 4]; // six paid places, three unpaid ones
const spec = (players, stacks, extra = {}) => ({
  players, sb: 50, bb: 100, ante: 0, stacks, maxIn: 3, maxIterations: 3000, gainTarget: TARGET, ...extra,
});
const open = (seat, openPct) => ({ seat, chips: 250, openPct });

export const CASES = [
  ['4 seats, 15 BB, chips', spec(4, even(4, 15))],
  ['4 seats, 25 BB, ICM, cap 2', spec(4, even(4, 25), { maxIn: 2, utility: { kind: 'icm', prizes: ICM4 } })],
  ['4 seats, 5 BB, big blind ante', spec(4, even(4, 5), { ante: 100 })],
  ['4 seats, unequal 6-24 BB, ICM', spec(4, bb(6, 24, 12, 18), { utility: { kind: 'icm', prizes: ICM4 } })],
  ['4 seats, 15 BB, opener 20 percent, chips', spec(4, even(4, 15), { open: open(0, 20) })],
  ['5 seats, unequal 8-20 BB, chips', spec(5, bb(8, 20, 12, 16, 10))],
  ['5 seats, 20 BB, ICM, ante', spec(5, even(5, 20), { ante: 50, utility: { kind: 'icm', prizes: [40, 30, 20, 10] } })],
  ['6 seats, 15 BB, chips', spec(6, even(6, 15))],
  ['6 seats, 25 BB, ICM', spec(6, even(6, 25), { utility: { kind: 'icm', prizes: ICM6 } })],
  ['6 seats, 5 BB, cap 2, chips', spec(6, even(6, 5), { maxIn: 2 })],
  ['6 seats, unequal 5-25 BB, ICM, opener 25 percent', spec(6, bb(5, 25, 14, 9, 20, 17), { utility: { kind: 'icm', prizes: ICM6 }, open: open(2, 25) })],
  ['7 seats, 12 BB, ante, chips', spec(7, [1200, 800, 2400, 1500, 600, 1900, 1200], { ante: 100 })],
  ['8 seats, 20 BB, ICM', spec(8, even(8, 20), { utility: { kind: 'icm', prizes: [35, 25, 18, 12, 6, 4] } })],
  ['9 seats, 15 BB, chips', spec(9, even(9, 15))],
  ['9 seats, 25 BB, chips, cap 2', spec(9, even(9, 25), { maxIn: 2 })],
  ['9 seats, 5 BB, ante, chips', spec(9, even(9, 5), { ante: 100 })],
  ['9 seats, unequal 5-25 BB, ICM', spec(9, bb(5, 25, 14, 9, 20, 17, 11, 7, 22), { utility: { kind: 'icm', prizes: ICM9 } })],
  ['9 seats, unequal, ante, opener 30 percent, ICM', spec(9, bb(10, 22, 14, 9, 25, 17, 11, 7, 19), { ante: 100, utility: { kind: 'icm', prizes: ICM9 }, open: open(3, 30) })],
];

let model = null;
let modelSeconds = 0;
const getModel = () => {
  if (model === null) {
    const t0 = process.hrtime.bigint();
    model = buildIndependentModel({
      pairTable,
      tripleTable: openAllin3(fs.readFileSync(FILE), pinned),
      tables: { pair: { file: 'allin2-v1.bin', sha256: pairPin }, triple: { file: 'allin3-v1.bin', sha256: pinned } },
    });
    modelSeconds = Number(process.hrtime.bigint() - t0) / 1e9;
  }
  return model;
};

for (const [name, caseSpec] of CASES) {
  test(`real tables: ${name} reaches ${TARGET} BB a hand for every seat within the budget`, { skip, timeout: 1_500_000 }, () => {
    const m = getModel();
    const t0 = process.hrtime.bigint();
    const elapsed = () => Number(process.hrtime.bigint() - t0) / 1e9;
    const options = caseSpec.open === undefined ? undefined : { opening: openFractions(pairTable, caseSpec.open.openPct) };
    const solver = createIndependentSolver(caseSpec, m, options);
    while (!solver.progress().done && modelSeconds + elapsed() <= BUDGET_SECONDS) solver.step(CHUNK);
    const result = solver.result();
    const seconds = elapsed();
    // the dense check of the returned strategy, by itself (what every 25th iteration costs), and an independent reading of its gains
    const tCheck = process.hrtime.bigint();
    const acts = Object.fromEntries(result.nodes.map((node) => [node.key, Array.from(node.act)]));
    const again = analyzeIndependentProfile(caseSpec, m, acts, options).gains;
    const checkSeconds = Number(process.hrtime.bigint() - tCheck) / 1e9;
    console.log(JSON.stringify({
      name, iterations: result.iterations, seconds: Math.round(seconds * 10) / 10, gains: result.gains.map((g) => Math.round(g * 1e6) / 1e6), maxGain: Math.max(...result.gains), checkSeconds: Math.round(checkSeconds * 10) / 10, rssMB: Math.round(process.resourceUsage().maxRSS / 1024), modelSeconds: Math.round(modelSeconds * 10) / 10,
    }));
    assert.equal(result.cardModel, 'independent-seats');
    assert.deepEqual(result.model.tables.pair, { file: 'allin2-v1.bin', sha256: pairPin });
    assert.equal(result.converged, true, `gains ${result.gains}, ${result.iterations} iterations`);
    assert.equal(result.gains.length, caseSpec.players);
    assert.deepEqual(again, result.gains, 'the strategy that is returned has the gains that are reported');
    for (const g of result.gains) assert.ok(Number.isFinite(g) && g <= TARGET && g <= 0.01, `gain ${g}`);
    assert.ok(modelSeconds + seconds <= BUDGET_SECONDS, `${modelSeconds} s of model and ${seconds} s of solving are over the budget of ${BUDGET_SECONDS} s`);
    assert.ok(process.resourceUsage().maxRSS <= BUDGET_RSS_KB, `peak memory ${process.resourceUsage().maxRSS} KB is over the budget`);
    assert.ok(result.tableStdErrBound <= 0.005);
  });
}
