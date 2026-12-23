// What a solve may take of the machine (tools/solver-resources.js): threads, memory, and whether a game comes first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { gameRunning, isMemoryShare, lookUpSolverThreads, MEMORY_SHARES, performanceCores, solverMemory, solverThreads } from '../tools/solver-resources.js';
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

/** Blocks this thread for `ms` (children end meanwhile, and are collected together once it is free). */
const blockFor = (ms) => { const start = performance.now(); while (performance.now() - start < ms); };
/** Whether no process has that pid now (signal 0 sends nothing). */
const goneAtOS = (pid) => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };

/** Resolves on the check phase after the next one: what was deferred to it has run. */
const checkPhase = () => new Promise((resolve) => { setImmediate(() => setImmediate(resolve)); });
/** Whether an `exit` (or a spawn `error`) of the child comes within `ms`. */
const ended = (child, ms) => new Promise((resolve) => {
  if (child.exitCode !== null || child.signalCode !== null) { resolve(true); return; }
  const timer = setTimeout(() => resolve(false), ms);
  const done = () => { clearTimeout(timer); resolve(true); };
  child.once('exit', done);
  child.once('error', done);
});

// (No pids are reused across this on Windows, where a process is held by its handle.)
test('an abort from another child\'s exit, in the batch where libuv collected the helper too, signals nothing: its pid may be another process\'s by then', { skip: process.platform === 'win32' }, async () => {
  // r4, both seats: libuv collects every ended child of a batch before it announces any. An abort from the first one's
  // exit callback (a microtask after it too) finds the helper collected but not announced: no exit on its handle, and its
  // pid free for another process. The kill decision waits for the check phase, by when the helper's end is known: an exit
  // of its own, or a signal (r5, astra).
  const dir = createOwnedTempDir('solver-resources');
  const programs = {
    exits: path.join(dir, 'exits.mjs'),
    killed: path.join(dir, 'killed.mjs'),
  };
  fs.writeFileSync(programs.exits, `process.stdout.write('5');`);
  fs.writeFileSync(programs.killed, `process.stdout.write('5', () => process.kill(process.pid, 'SIGKILL'));`);
  for (const [how, program] of Object.entries(programs)) {
    const runs = [];
    let held = false;
    for (let run = 1; run <= 3 && !held; run += 1) {
      const abort = new AbortController();
      const kills = [];
      let helper = null;
      let kill = null;
      let premise = null;
      // The sibling first: libuv announces a batch in the order the children were made.
      const sibling = execFile(process.execPath, ['-e', ''], { windowsHide: true });
      try {
        const siblingEnded = new Promise((resolve) => {
          sibling.once('exit', () => {
            premise = helper !== null && helper.exitCode === null && helper.signalCode === null && goneAtOS(helper.pid);
            abort.abort();
            resolve(true);
          });
          sibling.once('error', () => resolve(false));
        });
        // Its own bound past the hold below: what the lookup's timer would kill is not what this test is about.
        const looking = performanceCores({ platform: 'darwin', program: process.execPath, args: [program], timeoutMs: 10_000, signal: abort.signal, spawned: (child) => {
          helper = child;
          kill = child.kill.bind(child);
          // Recorded, never sent: in the window the pid may be another process's.
          child.kill = (signal) => { kills.push({ signal, gone: goneAtOS(child.pid), exitCode: child.exitCode, signalCode: child.signalCode }); return false; };
        } });
        // Both end while this thread is held, and are collected in one batch when it is free.
        blockFor(1500);
        let bound;
        const cores = await Promise.race([looking, new Promise((resolve) => { bound = setTimeout(() => resolve('no answer within 10 s'), 10_000); })]);
        clearTimeout(bound);
        let siblingBound;
        assert.equal(await Promise.race([siblingEnded, new Promise((resolve) => { siblingBound = setTimeout(() => resolve('no end'), 10_000); })]), true, `${how}, run ${run}: the sibling ended`);
        clearTimeout(siblingBound);
        // What the abort deferred has run (r5, astra: the answer can come before the check phase).
        await checkPhase();
        runs.push({ run, premise, cores, kills });
        if (!premise) continue;
        held = true;
        assert.deepEqual(kills, [], `${how}, run ${run}: nothing was signalled`);
        assert.equal(cores, null, `${how}, run ${run}: aborted, what the helper said does not count`);
        assert.deepEqual([helper.exitCode, helper.signalCode], how === 'exits' ? [0, null] : [null, 'SIGKILL'], `${how}, run ${run}: it ended of itself`);
      } finally {
        // Through their own handles, from the check phase, if they have not ended (r5, sol): a sibling that failed to
        // start, a helper whose bound the recorder took.
        await checkPhase();
        for (const [child, signal] of [[sibling, (s) => sibling.kill(s)], [helper, kill]]) {
          if (child && signal && child.pid > 0 && child.exitCode === null && child.signalCode === null) { signal('SIGKILL'); await ended(child, 5000); }
        }
      }
    }
    assert.ok(held, `${how}: premise not met (retried 3 times): the helper was not collected unannounced in the sibling's batch: ${JSON.stringify(runs)}`);
  }
});

test('an abort of a lookup whose helper was never made signals nothing', async () => {
  const dir = createOwnedTempDir('solver-resources');
  const abort = new AbortController();
  const kills = [];
  let helper = null;
  const looking = performanceCores({ platform: 'darwin', program: path.join(dir, 'missing'), signal: abort.signal, spawned: (child) => {
    helper = child;
    child.kill = (signal) => { kills.push({ signal, pid: child.pid }); return false; };
  } });
  // At once, before Node has told the helper's failure.
  abort.abort();
  assert.equal(await looking, null);
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(helper.pid, undefined);
  assert.deepEqual(kills, []);
});

test('memory: 40% of the machine, at most 16 GiB', () => {
  for (const [total, limit] of [[2 * GIB, Math.floor(0.8 * GIB)], [8 * GIB, Math.floor(3.2 * GIB)], [40 * GIB, 16 * GIB], [48 * GIB, 16 * GIB]]) assert.equal(solverMemory(total), limit);
  assert.ok(solverMemory() > 0);
});

test('memory a flop solve may be given on request: a share of the machine, with no other limit', () => {
  assert.deepEqual(MEMORY_SHARES, { least: 0.4, most: 0.6 });
  assert.equal(solverMemory(48 * GIB, null), 16 * GIB, 'without a share, as before');
  assert.equal(solverMemory(48 * GIB, 0.6), Math.floor(48 * GIB * 0.6));
  assert.equal(solverMemory(48 * GIB, 0.4), Math.floor(48 * GIB * 0.4));
  assert.equal(solverMemory(8 * GIB, 0.55), Math.floor(8 * GIB * 0.55));
  for (const share of [0.4, 0.41, 0.5, 0.57, 0.6]) assert.equal(isMemoryShare(share), true, String(share));
  for (const share of [0.39, 0.61, 0.405, 0.4001, 0, 1, -0.5, NaN, Infinity, '0.5', null, undefined]) assert.equal(isMemoryShare(share), false, String(share));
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
