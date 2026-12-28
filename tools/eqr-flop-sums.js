// What every flop adds up to for the ranges of a calibration (#498 PR-C2, DESIGN §14.3.4-2), on worker threads: tools/calibrate-eqr.js asks, and keeps the
// sums under the digest of its code.
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { addFlop, emptySums, equitiesOf, facingOf, joinSums, strengthOf } from '../training/preflop-solver/eqr-measure.js';

const SHARDS = 40;
/** What a shard of a population adds up to for each situation and player (the opposing range is what the player faces). */
function sumShard({ flops, situations }, shard) {
  const sums = situations.map(() => [emptySums(), emptySums()]);
  const faced = situations.flatMap((ranges) => [ranges[1], ranges[0]]);
  for (let f = shard; f < flops.length; f += SHARDS) {
    const { cards, count } = flops[f];
    const strength = strengthOf(cards);
    const equities = equitiesOf(cards, faced);
    faced.forEach((range, i) => addFlop(sums[i >> 1][i & 1], count, facingOf(cards, range), strength, equities[i]));
  }
  return sums;
}

/** The sums of a pass over the flops but those `without`, on worker threads; the parts are added in their order, whoever made them. */
export async function everyFlop({ flops, situations }, threads) {
  const parts = new Array(SHARDS);
  let next = 0;
  await Promise.all(Array.from({ length: threads }, () => new Promise((resolve, reject) => {
    const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { role: 'eqr-sums', flops: flops.map(({ cards, count }) => ({ cards, count })), situations }, execArgv: [] });
    const give = () => { if (next < SHARDS) { worker.postMessage(next); next += 1; } else worker.postMessage(null); };
    worker.on('message', ({ shard, sums }) => { parts[shard] = sums; give(); });
    worker.on('error', reject);
    worker.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`a worker ended with ${code}`))));
    give();
  })));
  return situations.map((_, s) => [0, 1].map((p) => joinSums(parts.map((part) => part[s][p]))));
}

if (!isMainThread && workerData?.role === 'eqr-sums') {
  parentPort.on('message', (shard) => {
    if (shard === null) { parentPort.close(); return; }
    parentPort.postMessage({ shard, sums: sumShard(workerData, shard) });
  });
}
