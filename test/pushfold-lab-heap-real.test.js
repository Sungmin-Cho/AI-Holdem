// #413 PR-C: the memory bound on the real three-seat table, in a real thread with the heap limit it is given (local only: the
// table is not committed; PF_ALLIN3_DIR names the folder with allin3-v1.bin; the nine-seat solve takes minutes, so run it under the
// heavy lock). The figures to compare are in the design memo's "memory bound" table.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLabService } from '../tools/lab-service.js';
import { createPushFoldLab, PUSHFOLD_LIMITS, startPushFoldWorker } from '../tools/pushfold-lab-service.js';
import { labMemoryBoundMb, validatePushFoldRequest } from '../training/pushfold/pf-lab-job.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const DIR = process.env.PF_ALLIN3_DIR;
const skip = DIR ? false : 'PF_ALLIN3_DIR is not set';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function solved(t, request) {
  const real = [];
  const spawn = (options) => { const worker = startPushFoldWorker(options); real.push(worker); return worker; };
  const pf = createPushFoldLab({ spawn, tablesDir: DIR });
  const service = createLabService({ storeDir: createOwnedTempDir('pushfold-heap-real'), pushFold: pf, pushFoldTablesDir: DIR });
  t.after(() => service.dispose().catch(() => {}));
  const started = (await service.pushfoldSolve(request)).pushfold;
  let last;
  for (let k = 0; k < 6000; k += 1) {
    const sink = { sent: [], send(payload) { this.sent.push(payload); } };
    await service.pushfoldStatus(started.id, sink.send);
    last = sink.sent[0];
    if (last.pushfold.done) break;
    await sleep(100);
  }
  assert.equal(last.pushfold.done, true);
  // Every grid is read, as the page does.
  for (const node of last.result.nodes) await service.pushfoldNode({ id: started.id, key: node.key }, () => {});
  return { entry: pf.entryOf(started.id), limit: real[0].resourceLimits.maxOldGenerationSizeMb, result: last.result };
}

const CASES = [
  ['three seats, 25 BB, ante, 50/30/20', { seats: 3, stacksBb: [25, 25, 25], ante: true, payouts: 'sng-50-30-20' }],
  ['nine seats, mixed stacks, ante, final table prizes', { seats: 9, stacksBb: [5, 8, 12, 15, 18, 20, 22, 24, 25], ante: true, payouts: 'mtt-ft-9' }],
];
for (const [name, request] of CASES) {
  test(`${name}: the thread's heap peak is within its bound and its limit, and the solve claims`, { skip, timeout: 900_000 }, async (t) => {
    const { entry, limit, result } = await solved(t, request);
    const bound = labMemoryBoundMb(validatePushFoldRequest(request));
    assert.ok(entry.heapPeakMb > 0 && entry.heapPeakMb <= bound.heap, `peak ${entry.heapPeakMb} MB, bound ${bound.heap} MB`);
    assert.equal(limit, Math.ceil(bound.heap * PUSHFOLD_LIMITS.headroom));
    assert.equal(typeof result.claim, 'boolean');
    console.log(`# ${name}: heap peak ${entry.heapPeakMb} MB, bound ${bound.heap} MB, limit ${limit} MB`);
  });
}
