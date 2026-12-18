// What a solve may take of the machine (tools/solver-resources.js): threads, memory, and whether a game comes first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gameRunning, lookUpSolverThreads, performanceCores, solverMemory, solverThreads } from '../tools/solver-resources.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const GIB = 1024 ** 3;

test('threads: the performance cores where the system names them, else half the logical cores less two, at least one', async () => {
  assert.equal(solverThreads({ cores: 5, logical: 15 }), 5);
  for (const [logical, threads] of [[1, 1], [4, 1], [6, 1], [8, 2], [9, 2], [16, 6], [32, 14]]) assert.equal(solverThreads({ cores: null, logical }), threads, String(logical));
  const here = await lookUpSolverThreads();
  assert.ok(Number.isSafeInteger(here) && here >= 1 && here <= 1024);
});

test('the performance cores are what the system says, and none on another system', async () => {
  const dir = createOwnedTempDir('solver-resources');
  let made = 0;
  const says = (text) => { const file = path.join(dir, `says-${made += 1}.mjs`); fs.writeFileSync(file, `process.stdout.write(${JSON.stringify(text)});`); return file; };
  assert.equal(await performanceCores({ platform: 'darwin', program: process.execPath, args: [says('5\n')] }), 5);
  for (const text of ['', '0', 'x', '2.5']) assert.equal(await performanceCores({ platform: 'darwin', program: process.execPath, args: [says(text)] }), null, text);
  assert.equal(await performanceCores({ platform: 'darwin', program: path.join(dir, 'missing') }), null);
  assert.equal(await performanceCores({ platform: 'linux', program: process.execPath, args: [says('5')] }), null);
});

/**
 * A lookup with a stand-in `sysctl` that stops itself (SIGSTOP, its own process), raced against a wall-clock bound.
 * The helper is held through its own ChildProcess handle only: it is never signalled by number (r3, both seats).
 */
async function stoppedLookup(options) {
  const dir = createOwnedTempDir('solver-resources');
  const stops = path.join(dir, 'stops.mjs');
  fs.writeFileSync(stops, `process.kill(process.pid, 'SIGSTOP'); process.stdout.write('5');`);
  let helper = null;
  let turns = 0;
  const ticking = setInterval(() => { turns += 1; }, 20);
  const start = performance.now();
  try {
    let bound;
    const cores = await Promise.race([performanceCores({ platform: 'darwin', program: process.execPath, args: [stops], spawned: (child) => { helper = child; }, ...options }),
      new Promise((resolve) => { bound = setTimeout(() => resolve('no answer within 10 s'), 10_000); })]);
    clearTimeout(bound);
    const took = performance.now() - start;
    // An aborted lookup answers as it kills its helper: the end is then seen on the handle, a little later.
    if (helper && helper.exitCode === null && helper.signalCode === null) {
      let wait;
      await Promise.race([new Promise((resolve) => { helper.once('exit', resolve); }), new Promise((resolve) => { wait = setTimeout(resolve, 2000); })]);
      clearTimeout(wait);
    }
    return { cores, took, turns, ended: helper && { code: helper.exitCode, signal: helper.signalCode } };
  } finally {
    clearInterval(ticking);
    // Through its handle, if it has not ended: a handle whose process was reaped signals nothing.
    if (helper && helper.exitCode === null && helper.signalCode === null) {
      const exited = new Promise((resolve) => { helper.once('exit', resolve); });
      helper.kill('SIGKILL');
      let bound;
      await Promise.race([exited, new Promise((resolve) => { bound = setTimeout(resolve, 5000); })]);
      clearTimeout(bound);
    }
  }
}

// (No signal stops a process on Windows.)
test('the performance cores are asked without holding the thread, and a helper that does not answer in time ends, a stopped one too', { skip: process.platform === 'win32' }, async () => {
  const { cores, took, turns, ended } = await stoppedLookup({ timeoutMs: 500 });
  assert.equal(cores, null);
  // Its time (500 ms) and the start and end of a Node process, far less than a shutdown waits for the listener (3 s).
  assert.ok(took < 2500, `answered after ${took.toFixed(0)} ms`);
  assert.ok(turns >= 5, `the thread went on meanwhile (${turns} turns of a 20 ms timer in ${took.toFixed(0)} ms)`);
  assert.deepEqual(ended, { code: null, signal: 'SIGKILL' }, 'the stopped helper was killed, and had ended by the answer');
});

test('a lookup that is aborted answers at once, its helper killed, a stopped one too', { skip: process.platform === 'win32' }, async () => {
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 200);
  const { cores, took, ended } = await stoppedLookup({ timeoutMs: 5000, signal: abort.signal });
  assert.equal(cores, null);
  assert.ok(took < 2500, `answered after ${took.toFixed(0)} ms, its own bound 5 s`);
  assert.deepEqual(ended, { code: null, signal: 'SIGKILL' });
  // Already aborted: no helper at all.
  let made = 0;
  assert.equal(await performanceCores({ platform: 'darwin', program: process.execPath, signal: abort.signal, spawned: () => { made += 1; } }), null);
  assert.equal(made, 0);
});

test('memory: 40% of the machine, at most 16 GiB', () => {
  for (const [total, limit] of [[2 * GIB, Math.floor(0.8 * GIB)], [8 * GIB, Math.floor(3.2 * GIB)], [40 * GIB, 16 * GIB], [48 * GIB, 16 * GIB]]) assert.equal(solverMemory(total), limit);
  assert.ok(solverMemory() > 0);
});

test('a game is under way as long as its loop holds the lock of the store; what cannot be told is taken for one', () => {
  const store = createOwnedTempDir('solver-resources');
  assert.equal(gameRunning(store), false);
  fs.mkdirSync(path.join(store, 'loop.lock.d'));
  assert.equal(gameRunning(store), true);
  fs.rmdirSync(path.join(store, 'loop.lock.d'));
  assert.equal(gameRunning(store), false);
  for (const code of ['EACCES', 'EPERM', 'EIO', 'ENOTDIR', undefined]) assert.equal(gameRunning(store, { lstat: () => { throw Object.assign(new Error('injected'), { code }); } }), true, String(code));
});
