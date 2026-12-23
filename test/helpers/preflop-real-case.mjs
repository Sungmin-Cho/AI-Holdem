// One B10 configuration of #498 PR-A (DESIGN §4.10, §8) in this process: the product modules and the product thread
// runner (tools/lab-solver-preflop.js), started as the solve child is (node --expose-gc), its workers with the
// runner's own limits. Prints one JSON line; test/preflop-solver-real.test.js runs it once per configuration so that the
// process's largest RSS is the configuration's. Without its six arguments it does nothing: the Linux CI runs every
// module under test/ that no shard names, this one included.
//   PF_ALLIN3_FILE=<three-way table> node --expose-gc preflop-real-case.mjs <seats> <stack BB> <ante chips> <gain target> <threads|perf> <active|all>
import crypto from 'node:crypto';
import { resolveSpec } from '../../training/preflop-solver/spec.js';
import { encodeResult } from '../../training/preflop-solver/result.js';
import { startPreflopSolve } from '../../tools/lab-solver-preflop.js';
import { performanceCores, solverMemory } from '../../tools/solver-resources.js';
import { realDescriptor, realModel } from './preflop-real.mjs';

const args = process.argv.slice(2);
if (args.length === 6) await runCase(...args);

async function runCase(seatsArg, stackArg, anteArg, targetArg, threadsArg, activeArg) {
const seats = Number(seatsArg);
const ms = () => Number(process.hrtime.bigint() / 1000n) / 1000;

const t0 = ms();
const { spec, tables } = resolveSpec({
  schema: 1, seats, stacks: new Array(seats).fill(Number(stackArg) * 100), ante: Number(anteArg), gainTarget: Number(targetArg),
});
const cores = await performanceCores();
const threads = threadsArg === 'perf' ? cores : Number(threadsArg);
const active = activeArg === 'all' ? Infinity : Number(activeArg);
let tLoaded = null;
const solver = await startPreflopSolve({
  spec,
  tables,
  descriptor: realDescriptor(seats),
  maxBytes: solverMemory(),
  threads,
  active,
  loadModel: async () => {
    const model = realModel(seats, { shared: threads > 0 });
    globalThis.gc?.(); // the snapshot an independent model is made from is let go here, as the solve child would
    tLoaded = ms();
    return model;
  },
  roundTripMs: 600_000,
});
const tReady = ms();
let state;
do state = await solver.step(25); while (!state.done);
const tStopped = ms();
// the run phase's RSS, the workers still holding their parts (B11 compares one worker with five on it); the collection
// and the reading are B11's, so their time is taken out of B10's encode and total
globalThis.gc?.();
const rssRunMiB = process.memoryUsage().rss / 2 ** 20;
const probeSeconds = (ms() - tStopped) / 1000;
const progress = solver.progress();
const result = await solver.result();
const bytes = encodeResult(result);
const tEnd = ms();
await solver.close();
console.log(JSON.stringify({
  seats,
  stackBB: Number(stackArg),
  ante: Number(anteArg),
  target: Number(targetArg),
  node: process.version,
  cores,
  threads: solver.threads,
  active: solver.active,
  iterations: progress.iterations,
  converged: progress.converged,
  gains: progress.gains,
  stop: progress.converged ? 'converged' : 'max iterations',
  seconds: {
    total: (tEnd - t0) / 1000 - probeSeconds,
    tables: (tLoaded - t0) / 1000,
    prepare: (tReady - t0) / 1000,
    iterations: (tStopped - tReady) / 1000,
    perIteration: (tStopped - tReady) / 1000 / progress.iterations,
    encode: (tEnd - tStopped) / 1000 - probeSeconds,
    rssProbe: probeSeconds,
  },
  maxRssMiB: process.resourceUsage().maxRSS / 1024,
  rssRunMiB,
  estimateSharedMiB: solver.estimate.shared / 2 ** 20,
  // what a worker would add by copying the arrays on shared memory: the shared data less what every worker already
  // receives as a copy (the EQR grid and the model's small arrays, counted in the run phase's estimate)
  estimateSharedArraysMiB: solver.estimate.copies.length > 1 ? (solver.estimate.shared - solver.estimate.copies[1]) / 2 ** 20 : null,
  estimateMiB: solver.estimate.total / 2 ** 20,
  estimatePhasesMiB: Object.fromEntries(Object.entries(solver.estimate.phases).map(([k, v]) => [k, v / 2 ** 20])),
  resultBytes: bytes.length,
  resultSha: crypto.createHash('sha256').update(bytes).digest('hex'),
  labels: result.abstraction,
}));
}
