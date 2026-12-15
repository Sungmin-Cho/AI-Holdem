// A record, not a judgement: how long one iteration of the turn standard preset takes on one thread with cfr.js and
// with the solver kernel on one whole worker (threads: 1, the issue's single-thread row: the request and the answer
// of every iteration included), on each CI runner. Nothing here is asserted beyond the two solvers doing the same
// work; the numbers are for comparing runners and releases (the measured ratios are in the pull request that added
// the kernel).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { createWorkerSolver } from '../tools/solver-workers.js';
import { kernelBytes, presetSpec, referenceBytes, referenceFor } from './helpers/solver-kernel-fixtures.mjs';

const WARMUP = 1;
const TIMED = 3;

test('turn standard, one thread: milliseconds per iteration of cfr.js and of the kernel on one worker (diagnostic only)', async (t) => {
  const description = presetSpec('turn', 'standard');
  const kernelSpot = prepareKernelSpot(description);
  const reference = referenceFor(kernelSpot, description);
  const kernel = await createWorkerSolver({ kernelSpot, threads: 1 });
  const time = async (iterate) => {
    for (let it = 0; it < WARMUP; it += 1) await iterate();
    const start = performance.now();
    for (let it = 0; it < TIMED; it += 1) await iterate();
    return (performance.now() - start) / TIMED;
  };
  const cfr = await time(() => reference.solver.iterate());
  const fast = await time(() => kernel.iterate());
  // The same work: the same storage after the same number of iterations.
  const expected = referenceBytes(reference.nodes);
  const actual = kernelBytes(await kernel.exportFinal());
  assert.ok(actual.regrets.equals(expected.regrets) && actual.sums.equals(expected.sums));
  t.diagnostic(`node ${process.version} ${process.platform}-${process.arch}`);
  t.diagnostic(`cfr.js ${cfr.toFixed(1)} ms per iteration, kernel on one worker ${fast.toFixed(1)} ms (${(cfr / fast).toFixed(2)}x)`);
});
