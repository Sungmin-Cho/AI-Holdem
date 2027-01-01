// #397, #479: the two sweeps behind the cases of test/table-display-contract.test.js, in a file of their own so the
// two can run in different CI shards. Each plays 1,000 seeds with the button on each seat, and its lists
// (test/helpers/policy-shapes.mjs) are held to what it finds.
import { strict as assert } from 'node:assert';
import test from 'node:test';
import { LOOP_RUNS, LOOP_SHAPES, POLICY_RUNS, POLICY_SHAPES, SWEPT_SEEDS, TABLE_TOKEN, sweepShapes } from './helpers/policy-shapes.mjs';

test(`#397 the shapes the table is held to are those ${SWEPT_SEEDS} seeds of the lobby's policy meet, the button on each seat`, { timeout: 900_000 }, async (t) => {
  const { runs, shapes } = await sweepShapes('policy', SWEPT_SEEDS, { signal: t.signal });
  assert.deepEqual({ runs, shapes }, { runs: POLICY_RUNS, shapes: POLICY_SHAPES },
    `test/helpers/policy-shapes.mjs holds another sweep's lists; this one's:\nPOLICY_RUNS = ${JSON.stringify(runs)}\nPOLICY_SHAPES = ${JSON.stringify(shapes)}`);
});
test(`#397 the shapes the table is held to are those ${SWEPT_SEEDS} seeds of the loop's play meet, the button on each seat`, { timeout: 900_000 }, async (t) => {
  const { runs, shapes } = await sweepShapes('loop', SWEPT_SEEDS, { sessionToken: TABLE_TOKEN, signal: t.signal });
  assert.deepEqual({ runs, shapes }, { runs: LOOP_RUNS, shapes: LOOP_SHAPES },
    `test/helpers/policy-shapes.mjs holds another sweep's lists; this one's:\nLOOP_RUNS = ${JSON.stringify(runs)}\nLOOP_SHAPES = ${JSON.stringify(shapes, null, 2)}`);
});

// A sweep that played fewer games than it was asked to would find fewer shapes and could still match a list: each
// way a worker can fall short fails it. The workers here answer two seeds, twelve games, as `body` says.
const workerThat = (body) => new URL(`data:text/javascript,${encodeURIComponent(`import { parentPort, workerData } from 'node:worker_threads';
const { first, step, end } = workerData, answer = [];
for (let index = first; index < end; index += step) answer.push([index, ['a', 'b']]);
${body}`)}`);
const sweepOf = (body, signal) => sweepShapes('policy', 2, { workers: 2, script: workerThat(body), signal });

test('#479 a sweep takes every game of its workers once, and fails where one is missing, doubled or not answered', async () => {
  assert.deepEqual(await sweepOf('parentPort.postMessage(answer);'), { runs: [[0, 1]], shapes: [['f', 'a'], ['n', 'b']] });
  await assert.rejects(sweepOf('if (first === 1) answer.pop(); parentPort.postMessage(answer);'), /played 11 of 12 games/);
  await assert.rejects(sweepOf('if (first === 1) answer.push([0, [\'a\', \'b\']]); parentPort.postMessage(answer);'), /game 0 was played twice/);
  await assert.rejects(sweepOf('if (first === 1) answer.push([12, [\'a\', \'b\']]); parentPort.postMessage(answer);'), /no game 12/);
  await assert.rejects(sweepOf('if (first === 1) answer[0] = [1, [\'a\']]; parentPort.postMessage(answer);'), /game 1 answers two shapes/);
  await assert.rejects(sweepOf('if (first === 1) throw new Error(\'a worker dies\'); parentPort.postMessage(answer);'), /a worker dies/);
  await assert.rejects(sweepOf('if (first !== 1) parentPort.postMessage(answer);'), /sweep worker 1 of 2 ended with 0 after 0 answers/);
  await assert.rejects(sweepOf('parentPort.postMessage(answer); if (first === 1) setTimeout(() => parentPort.postMessage(answer), 20);'), /sweep worker 1 of 2 ended with 0 after 2 answers/);
  await assert.rejects(sweepOf('parentPort.postMessage(answer); if (first === 1) process.exit(3);'), /sweep worker 1 of 2 ended with 3 after 1 answers/);
  // A worker that stays up without answering: the sweep ends when it is stopped, and takes the worker with it.
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Error('the sweep was stopped')), 500);
  await assert.rejects(sweepOf('if (first === 1) setInterval(() => {}, 1000); else parentPort.postMessage(answer);', stop.signal), /the sweep was stopped/);
  await assert.rejects(sweepOf('parentPort.postMessage(answer);', AbortSignal.abort(new Error('stopped before it began'))), /stopped before it began/);
});
