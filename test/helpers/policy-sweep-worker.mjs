// A worker of `sweepShapes` (test/helpers/policy-shapes.mjs): its share of a sweep's games, answered at once.
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { sweptGame } from './policy-shapes.mjs';

if (!isMainThread) {
  const { kind, sessionToken, first, step, end } = workerData, answer = [];
  for (let index = first; index < end; index += step) answer.push([index, sweptGame(kind, index, sessionToken)]);
  parentPort.postMessage(answer);
}
