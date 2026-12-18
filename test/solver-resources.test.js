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

/** Whether a process of that pid is there. */
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

test('the performance cores are what the system says, and none on another system', async () => {
  const dir = createOwnedTempDir('solver-resources');
  let made = 0;
  const says = (text) => { const file = path.join(dir, `says-${made += 1}.mjs`); fs.writeFileSync(file, `process.stdout.write(${JSON.stringify(text)});`); return file; };
  assert.equal(await performanceCores({ platform: 'darwin', program: process.execPath, args: [says('5\n')] }), 5);
  for (const text of ['', '0', 'x', '2.5']) assert.equal(await performanceCores({ platform: 'darwin', program: process.execPath, args: [says(text)] }), null, text);
  assert.equal(await performanceCores({ platform: 'darwin', program: path.join(dir, 'missing') }), null);
  assert.equal(await performanceCores({ platform: 'linux', program: process.execPath, args: [says('5')] }), null);
});

// (No signal stops a process on Windows.)
test('the performance cores are asked without holding the thread, and a helper that does not answer in time ends, a stopped one too', { skip: process.platform === 'win32' }, async () => {
  const dir = createOwnedTempDir('solver-resources');
  const pidFile = path.join(dir, 'pid');
  const stops = path.join(dir, 'stops.mjs');
  fs.writeFileSync(stops, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.kill(process.pid, 'SIGSTOP'); process.stdout.write('5');`);
  let turns = 0;
  const ticking = setInterval(() => { turns += 1; }, 20);
  const start = performance.now();
  try {
    // Raced against a wall-clock bound: a lookup that never answers fails here, and the helper is ended below.
    let bound;
    const cores = await Promise.race([performanceCores({ platform: 'darwin', program: process.execPath, args: [stops], timeoutMs: 500 }),
      new Promise((resolve) => { bound = setTimeout(() => resolve('no answer within 10 s'), 10_000); })]);
    clearTimeout(bound);
    const took = performance.now() - start;
    assert.equal(cores, null);
    // Its time (500 ms) and the start and end of a Node process, far less than a shutdown waits for the listener (3 s).
    assert.ok(took < 2500, `answered after ${took.toFixed(0)} ms`);
    assert.ok(turns >= 5, `the thread went on meanwhile (${turns} turns of a 20 ms timer in ${took.toFixed(0)} ms)`);
    assert.equal(alive(Number(fs.readFileSync(pidFile, 'utf8'))), false, 'the stopped helper is gone');
  } finally {
    clearInterval(ticking);
    // The helper this test started, if it is still there.
    const pid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : 0;
    if (pid > 0 && alive(pid)) process.kill(pid, 'SIGKILL');
  }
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
