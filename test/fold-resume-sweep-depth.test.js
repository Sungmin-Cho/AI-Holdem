// #396: #383's sweep (test/helpers/fold-resume-sweep.mjs) with the depth its Windows time bound leaves
// out of test/table-ux.test.js: MORE with the resume's D, the controller's 8 s deadline with MORE or with
// the resume's D, and MORE and a resume read's timeout in path 3. Each flag of DEPTH_FLAGS runs on its
// own, on each path its header names, in a worker thread (node:test's async hooks slow the sweep in its
// own thread); the checks are the sweep's own (its header). Each run must also explore more transitions
// than the same path without the flag, so a flag that no longer reaches its events fails here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { DEPTH_FLAGS } from './helpers/fold-resume-sweep.mjs';

const RUNS = [
  { path: 1, flag: 'moreWithResumeD' },
  { path: 1, flag: 'timeoutWithMore' },
  { path: 1, flag: 'timeoutWithResumeD' },
  { path: 3, flag: 'timeoutWithResumeD' },
  { path: 3, flag: 'moreInPath3' },
  { path: 3, flag: 'readTimeoutInPath3' },
];
// Above the largest the header records (86,652), with room for the model to grow.
const LIMIT = 200000;

function sweep(path, depth) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./helpers/fold-resume-sweep.mjs', import.meta.url),
      { workerData: { foldResumeSweep: true, path, depth, limit: LIMIT } });
    worker.once('message', (result) => { resolve(result); void worker.terminate(); });
    worker.once('error', reject);
    worker.once('exit', (code) => reject(new Error(`the path ${path} sweep exited with ${code} before it answered`)));
  });
}

test('#396 sweep depth: every flag the time bound leaves out names a run here', () => {
  assert.deepEqual([...new Set(RUNS.map(({ flag }) => flag))].sort(), [...DEPTH_FLAGS].sort());
});

test('#396 sweep depth: paths 1 and 3 with each depth flag keep every check of the #383 sweep', async (t) => {
  // Two workers at a time: the base runs, then the flags in pairs.
  const base = Object.fromEntries(await Promise.all([1, 3].map(async (path) => [path, await sweep(path, {})])));
  for (let i = 0; i < RUNS.length; i += 2) {
    const pair = RUNS.slice(i, i + 2);
    const results = await Promise.all(pair.map(({ path, flag }) => sweep(path, { [flag]: true })));
    for (const [j, { path, flag }] of pair.entries()) await t.test(`path ${path}, ${flag}`, () => {
      const { states, transitions, replays, ms, ends, failures, failed } = results[j];
      t.diagnostic(`path ${path} ${flag}: ${states} states, ${transitions} transitions (${replays} replayed from the start, ${ms} ms), ${ends} reach the next decision; without it ${base[path].transitions}`);
      assert.equal(failures, 0, `path ${path} ${flag}: ${failures} failing orderings, the first: ${failed.join(' | ')}`);
      assert.ok(ends > 0, `path ${path} ${flag}: some ordering reaches the next decision`);
      assert.ok(transitions > base[path].transitions, `path ${path} ${flag}: the flag adds orderings (${transitions} against ${base[path].transitions})`);
    });
  }
});
