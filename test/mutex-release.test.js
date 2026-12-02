// #362: a short mutex whose release cannot remove its own pid file (engine/state.js). On Windows another
// program can hold the file open without sharing delete (Node never does: it opens sharing delete), and the
// unlink fails until it lets go. Before, the release threw over the critical section's outcome and left a lock
// naming this live process, which no process could take — this one included — for the rest of its life.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { createOwnedTempDir, registerOwnedProcess } from './helpers/owned-fixtures.mjs';
import { skipOnWin32, spawnSleeper } from './helpers/platform.js';
import { withNamedLock, runExclusive, DELETE_PENDING_WAIT_MS } from '../engine/state.js';

const STATE_HREF = new URL('../engine/state.js', import.meta.url).href;
const NAME = 'drill.lock.d';
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const absent = (file) => { try { fs.lstatSync(file); return false; } catch (error) { return error.code === 'ENOENT'; } };
const coded = (code) => Object.assign(new Error(`unlink refused (${code})`), { code });
// Node's own setTimeout can measure a millisecond short of what it waited (Date/performance granularity).
const SLACK_MS = 25;

// What another process gets when it asks for the lock once, waiting `timeoutMs`.
const TAKER = `
import { withNamedLock } from ${JSON.stringify(STATE_HREF)};
const [root, name, timeoutMs] = process.argv.slice(1);
try { await withNamedLock(root, name, () => {}, { timeoutMs: Number(timeoutMs), retryMs: 20 }); process.stdout.write('acquired'); }
catch (error) { process.stdout.write('failed ' + (error.code ?? error.message)); }`;
async function takeFromAnotherProcess(root, timeoutMs) {
  const child = registerOwnedProcess(spawn(process.execPath, ['--input-type=module', '-e', TAKER, root, NAME, String(timeoutMs)], { stdio: ['ignore', 'pipe', 'pipe'] }), 'mutex taker');
  let out = '', err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const code = await new Promise((resolve) => { child.on('close', resolve); });
  assert.equal(code, 0, err);
  return out;
}

// A pid file unlink that refuses while `held` says so, as a Windows program holding the file would.
function heldUnlink(code = 'EBUSY') {
  const state = { held: true, refused: 0, unlinked: 0, files: [] };
  state.hooks = { platform: 'win32', unlinkPid(file) { if (state.held) { state.refused += 1; throw coded(code); } fs.unlinkSync(file); state.unlinked += 1; state.files.push(file); } };
  return state;
}

test('#362: a release whose pid file stays held past the wait keeps the critical section\'s outcome, and this process takes its lock back at once', async () => {
  const root = createOwnedTempDir('holdem-mutex-release');
  const dir = path.join(root, NAME);
  const unlink = heldUnlink();
  const started = performance.now();
  // The outcome of the critical section stands: the release's failure is not thrown over it.
  assert.equal(await withNamedLock(root, NAME, () => 'done', { hooks: unlink.hooks }), 'done');
  const took = performance.now() - started;
  assert.ok(took >= DELETE_PENDING_WAIT_MS - SLACK_MS, `the release waited ${Math.round(took)} ms for the holder`);
  assert.ok(unlink.refused > 1, 'the release tried again while it waited');
  // The lock is still there, naming this live process: another process may not have it.
  assert.equal(fs.readFileSync(path.join(dir, 'pid'), 'utf8'), String(process.pid));
  assert.equal(await takeFromAnotherProcess(root, 300), 'failed LOCKED');
  // This process takes it back as it is, without waiting (a lock tried once, as the lab's is, gets it too).
  const again = performance.now();
  assert.equal(await withNamedLock(root, NAME, () => { unlink.held = false; return 'again'; }, { hooks: unlink.hooks, timeoutMs: 0 }), 'again');
  assert.ok(performance.now() - again < 1000, `the take-back waited ${Math.round(performance.now() - again)} ms`);
  // Released with the holder gone: nothing is left, and another process has it at once.
  assert.equal(absent(dir), true, 'the lock directory remains');
  assert.equal(await takeFromAnotherProcess(root, 0), 'acquired');
});

test('#362: once the holder lets go, the release is finished in the background, so another process can have the lock', async () => {
  const root = createOwnedTempDir('holdem-mutex-release');
  const dir = path.join(root, NAME);
  const unlink = heldUnlink('EPERM');
  await withNamedLock(root, NAME, () => {}, { hooks: unlink.hooks });
  assert.equal(fs.existsSync(path.join(dir, 'pid')), true);
  // Still held: the background retries change nothing.
  await sleep(600);
  assert.equal(fs.existsSync(path.join(dir, 'pid')), true);
  unlink.held = false;
  const deadline = performance.now() + 10_000;
  while (!absent(dir)) { assert.ok(performance.now() < deadline, 'the release was never finished'); await sleep(20); }
  assert.equal(await takeFromAnotherProcess(root, 0), 'acquired');
});

test('#362: a holder that lets go within the wait costs only the wait, and leaves nothing behind', async () => {
  const root = createOwnedTempDir('holdem-mutex-release');
  let refusals = 3;
  const hooks = { platform: 'win32', unlinkPid(file) { if (refusals > 0) { refusals -= 1; throw coded('EBUSY'); } fs.unlinkSync(file); } };
  const started = performance.now();
  assert.equal(await withNamedLock(root, NAME, () => 7, { hooks }), 7);
  assert.equal(refusals, 0);
  assert.ok(performance.now() - started < DELETE_PENDING_WAIT_MS, 'it did not wait the whole bound');
  assert.equal(absent(path.join(root, NAME)), true);
});

test('#362: only a Windows sharing refusal is waited for — another error, or the same one elsewhere, is thrown as before', async () => {
  for (const [platform, code] of [['win32', 'EIO'], ['linux', 'EBUSY'], ['darwin', 'EACCES']]) {
    const root = createOwnedTempDir('holdem-mutex-release');
    const hooks = { platform, unlinkPid() { throw coded(code); } };
    const started = performance.now();
    await assert.rejects(withNamedLock(root, NAME, () => {}, { hooks }), { code }, `${platform} ${code}`);
    assert.ok(performance.now() - started < 1000, `${platform} ${code} waited`);
    // Nothing deferred: this process does not take that lock back (it names a live process, as it did before).
    await assert.rejects(withNamedLock(root, NAME, () => {}, { timeoutMs: 0 }), { code: 'LOCKED' }, `${platform} ${code}`);
  }
});

test('#362: only the very lock this process left is taken back: one replaced meanwhile is judged like any other', async (t) => {
  if (skipOnWin32(t, 'the replacement is made by hand, removing a pid file the test itself holds refused')) return;
  const root = createOwnedTempDir('holdem-mutex-release');
  const dir = path.join(root, NAME);
  const unlink = heldUnlink();
  await withNamedLock(root, NAME, () => {}, { hooks: unlink.hooks });
  // Another lock in its place, owned by another live process.
  const sleeper = registerOwnedProcess(spawnSleeper(30_000), 'mutex owner');
  t.after(() => { sleeper.kill(); });
  fs.rmSync(dir, { recursive: true });
  const tmp = `${dir}.${randomUUID()}`;
  fs.mkdirSync(tmp);
  fs.writeFileSync(path.join(tmp, 'pid'), String(sleeper.pid));
  fs.renameSync(tmp, dir);
  await assert.rejects(withNamedLock(root, NAME, () => {}, { timeoutMs: 200 }), { code: 'LOCKED' });
  assert.equal(fs.readFileSync(path.join(dir, 'pid'), 'utf8'), String(sleeper.pid));
});

// The path's identity as the lock code reads it (directory or pid file), for hooks that alter one look.
const identityOf = (file) => { try { const st = fs.statSync(file, { bigint: true }); return { dev: st.dev, ino: st.ino }; } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
// Puts a lock owned by `pid` where the lock directory is, as another process's acquire would (directory renamed in).
// `keep` moves the old lock aside instead of removing it: its directory and pid file stay allocated, so the file
// system cannot hand their identities to the new ones.
function replaceLock(dir, pid, { keep = false } = {}) {
  if (keep) fs.renameSync(dir, `${dir}.retired-${randomUUID()}`); else fs.rmSync(dir, { recursive: true });
  const tmp = `${dir}.${randomUUID()}`;
  fs.mkdirSync(tmp);
  fs.writeFileSync(path.join(tmp, 'pid'), String(pid));
  fs.renameSync(tmp, dir);
}

test('#362: a look at the left lock that fails once does not lose it: the next round takes it back, and the timer still finishes it', async () => {
  const root = createOwnedTempDir('holdem-mutex-release');
  const dir = path.join(root, NAME);
  const pidFile = path.join(dir, 'pid');
  const unlink = heldUnlink();
  let failLooks = 0;
  let looks = 0;
  unlink.hooks.identity = (file) => {
    if (file === dir) { looks += 1; if (failLooks > 0) { failLooks -= 1; throw coded('EPERM'); } }
    return identityOf(file);
  };
  const ours = () => fs.readFileSync(pidFile, 'utf8') === String(process.pid);
  await withNamedLock(root, NAME, () => {}, { hooks: unlink.hooks });
  assert.ok(ours(), 'the release was left (the holder still has the file)');
  // A single round that cannot look at it: not taken back this time (it names this live process)...
  failLooks = 1;
  await assert.rejects(withNamedLock(root, NAME, () => { throw new Error('entered'); }, { timeoutMs: 0, hooks: unlink.hooks }), { code: 'LOCKED' });
  assert.equal(failLooks, 0, 'the failing look was the acquire\'s');
  assert.ok(ours());
  // ...but not forgotten either: the next acquire looks again and takes it back (left again: still held)...
  let before = looks;
  assert.equal(await withNamedLock(root, NAME, () => 'back', { timeoutMs: 0, hooks: unlink.hooks }), 'back');
  assert.ok(looks > before, 'the take-back looked at the lock');
  assert.ok(ours());
  // ...and one that may wait takes it at its next round.
  failLooks = 1;
  before = looks;
  assert.equal(await withNamedLock(root, NAME, () => 'next round', { timeoutMs: 1000, retryMs: 20, hooks: unlink.hooks }), 'next round');
  assert.ok(looks >= before + 2, 'the second round looked again');
  assert.ok(ours());
  // Left again, the timer's look fails once more, then the holder lets go: the timer removes the file itself.
  failLooks = 1;
  unlink.held = false;
  const deadline = performance.now() + 10_000;
  while (!absent(dir)) { assert.ok(performance.now() < deadline, 'the release was never finished'); await sleep(20); }
  assert.equal(failLooks, 0, 'the timer met the failing look');
  assert.equal(unlink.unlinked, 1, 'the timer removed the pid file');
  assert.equal(await takeFromAnotherProcess(root, 0), 'acquired');
});

test('#362: the timer leaves alone a lock replaced before any acquire looked at it, and stops trying it', async (t) => {
  if (skipOnWin32(t, 'the replacement is made by hand, removing a pid file the test itself holds refused')) return;
  const root = createOwnedTempDir('holdem-mutex-release');
  const dir = path.join(root, NAME);
  const pidFile = path.join(dir, 'pid');
  const unlink = heldUnlink();
  const sleeper = registerOwnedProcess(spawnSleeper(30_000), 'mutex owner');
  t.after(() => { sleeper.kill(); });
  await withNamedLock(root, NAME, () => {}, { hooks: unlink.hooks });
  // Replaced at once (before the timer's first turn), reusing both identities: only the file tells it apart.
  const left = { dir: identityOf(dir), pid: identityOf(pidFile) };
  replaceLock(dir, sleeper.pid);
  let looks = 0;
  unlink.hooks.identity = (file) => { if (file === dir) looks += 1; return file === dir ? left.dir : file === pidFile ? left.pid : identityOf(file); };
  unlink.held = false;
  const deadline = performance.now() + 5000;
  while (looks === 0) { assert.ok(performance.now() < deadline, 'the timer never looked'); await sleep(10); }
  const seen = looks;
  await sleep(1500);
  assert.equal(looks, seen, 'the timer kept looking at a lock it found replaced');
  assert.equal(unlink.unlinked, 0, 'the timer removed the new owner\'s pid file');
  assert.equal(fs.readFileSync(pidFile, 'utf8'), String(sleeper.pid));
  await assert.rejects(withNamedLock(root, NAME, () => {}, { timeoutMs: 200 }), { code: 'LOCKED' });
});

test('#362: an attempt the timer fails otherwise than by a sharing refusal is tried a bounded number of turns; the lock still comes back to this process', async () => {
  const root = createOwnedTempDir('holdem-mutex-release');
  const dir = path.join(root, NAME);
  let mode = 'busy';
  let odd = 0;
  const hooks = { platform: 'win32', oddTurns: 2,
    unlinkPid(file) {
      if (mode === 'busy') throw coded('EBUSY');
      if (mode === 'eio') { odd += 1; throw coded('EIO'); }
      fs.unlinkSync(file);
    } };
  await withNamedLock(root, NAME, () => {}, { hooks });
  mode = 'eio';
  // Turns at about 0.25 s and 0.75 s; a third would come at about 1.75 s.
  await sleep(2500);
  assert.equal(odd, 2, 'the timer stopped after its bound');
  assert.equal(fs.readFileSync(path.join(dir, 'pid'), 'utf8'), String(process.pid));
  mode = 'ok';
  assert.equal(await withNamedLock(root, NAME, () => 'back', { hooks, timeoutMs: 0 }), 'back');
  assert.equal(absent(dir), true);
});

test('#362: a lock replaced while the release waits for the holder is left to its new owner', async (t) => {
  if (skipOnWin32(t, 'the replacement is made by hand inside a refused unlink')) return;
  const root = createOwnedTempDir('holdem-mutex-release');
  const dir = path.join(root, NAME);
  const sleeper = registerOwnedProcess(spawnSleeper(30_000), 'mutex owner');
  t.after(() => { sleeper.kill(); });
  let refused = 0;
  // The holder lets go, and before the next attempt another process has taken the lock (here: put in by hand).
  const hooks = { platform: 'win32', unlinkPid() { refused += 1; if (refused === 1) replaceLock(dir, sleeper.pid, { keep: true }); throw coded('EBUSY'); } };
  const started = performance.now();
  assert.equal(await withNamedLock(root, NAME, () => 'done', { hooks }), 'done');
  assert.equal(refused, 1, 'the release tried to remove a pid file that is not its own');
  assert.ok(performance.now() - started < DELETE_PENDING_WAIT_MS, 'it waited for a lock that is not its own');
  assert.equal(fs.readFileSync(path.join(dir, 'pid'), 'utf8'), String(sleeper.pid));
  await sleep(600);
  assert.equal(fs.readFileSync(path.join(dir, 'pid'), 'utf8'), String(sleeper.pid), 'the timer touched the new owner\'s lock');
  await assert.rejects(withNamedLock(root, NAME, () => {}, { timeoutMs: 200 }), { code: 'LOCKED' });
});

test('#362: a replacement that reuses the identities of the directory and of the pid file is still not taken back: the file names another process', async (t) => {
  if (skipOnWin32(t, 'the replacement is made by hand, removing a pid file the test itself holds refused')) return;
  const root = createOwnedTempDir('holdem-mutex-release');
  const dir = path.join(root, NAME);
  const unlink = heldUnlink();
  const sleeper = registerOwnedProcess(spawnSleeper(30_000), 'mutex owner');
  t.after(() => { sleeper.kill(); });
  await withNamedLock(root, NAME, () => {}, { hooks: unlink.hooks });
  const left = { dir: identityOf(dir), pid: identityOf(path.join(dir, 'pid')) };
  replaceLock(dir, sleeper.pid);
  // Both read as the very ones this process installed (inode numbers used again at once, as ext4 does).
  unlink.hooks.identity = (file) => (file === dir ? left.dir : file === path.join(dir, 'pid') ? left.pid : identityOf(file));
  unlink.held = false;
  await assert.rejects(withNamedLock(root, NAME, () => {}, { timeoutMs: 200 }), { code: 'LOCKED' });
  await sleep(600);
  assert.equal(fs.readFileSync(path.join(dir, 'pid'), 'utf8'), String(sleeper.pid));
});

test('#362: the left directory without its pid file is never taken back', async (t) => {
  if (skipOnWin32(t, 'the pid file is removed by hand')) return;
  const root = createOwnedTempDir('holdem-mutex-release');
  const dir = path.join(root, NAME);
  const unlink = heldUnlink();
  await withNamedLock(root, NAME, () => {}, { hooks: unlink.hooks });
  // Its pid file gone, something else in the directory: not a lock of this process any more.
  fs.unlinkSync(path.join(dir, 'pid'));
  fs.writeFileSync(path.join(dir, 'foreign'), 'x');
  await assert.rejects(withNamedLock(root, NAME, () => { throw new Error('entered'); }, { timeoutMs: 200 }), { code: 'LOCKED' });
  assert.equal(fs.readFileSync(path.join(dir, 'foreign'), 'utf8'), 'x');
});

test('#362: a release left for later keeps the critical section\'s own error, and a lock taken back stays held across the timer\'s turns', async () => {
  const root = createOwnedTempDir('holdem-mutex-release');
  const dir = path.join(root, NAME);
  const unlink = heldUnlink();
  await assert.rejects(withNamedLock(root, NAME, () => { throw new Error('the section failed'); }, { hooks: unlink.hooks }), /the section failed/);
  assert.throws(() => runExclusive(root, () => { throw new Error('the sync section failed'); }, { hooks: unlink.hooks }), /the sync section failed/);
  // Taken back, and the holder lets go at once: held across several turns of the timer, it is not finished
  // under the critical section's feet (the timer does finish the other lock, runExclusive's, meanwhile).
  const pidFile = path.join(dir, 'pid');
  const other = path.join(root, '.mutex');
  assert.equal(fs.readFileSync(path.join(other, 'pid'), 'utf8'), String(process.pid), 'runExclusive\'s release was left too');
  await withNamedLock(root, NAME, async () => {
    unlink.held = false;
    await sleep(800);
    assert.deepEqual(unlink.files.filter((file) => file === pidFile), [], 'the timer removed the pid file of a lock taken back');
    assert.deepEqual([unlink.files.includes(path.join(other, 'pid')), absent(other)], [true, true], 'the timer did not finish the other lock meanwhile');
    assert.equal(fs.readFileSync(path.join(dir, 'pid'), 'utf8'), String(process.pid));
    assert.equal(await takeFromAnotherProcess(root, 0), 'failed LOCKED');
  }, { hooks: unlink.hooks, timeoutMs: 0 });
  assert.deepEqual(unlink.files.filter((file) => file === pidFile), [pidFile]);
  assert.equal(absent(dir), true);
});

// The premise, for real: a program that opens the pid file without sharing delete (here PowerShell, through .NET)
// makes Node's unlink fail, on both Node majors, until it closes the file.
test('#362 Windows: a pid file held open without sharing delete refuses the release until it is closed, and the lock is then freed', async (t) => {
  if (process.platform !== 'win32') { t.skip('Windows sharing modes'); return; }
  const root = createOwnedTempDir('holdem-mutex-release');
  const dir = path.join(root, NAME);
  const codes = [];
  const hooks = { unlinkPid(file) { try { fs.unlinkSync(file); } catch (error) { codes.push(error.code); throw error; } } };
  let holder;
  const started = { at: 0 };
  await withNamedLock(root, NAME, async () => {
    const pidFile = path.join(dir, 'pid').replace(/'/g, "''");
    const script = `$f = [System.IO.File]::Open('${pidFile}', 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); Start-Sleep -Milliseconds 6000; $f.Close(); [Console]::Out.WriteLine('closed')`;
    const child = registerOwnedProcess(spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }), 'pid file holder');
    let out = '', err = '';
    child.stderr.on('data', (chunk) => { err += chunk; });
    const closed = new Promise((resolve) => { child.on('close', (code) => resolve({ code, out, err })); });
    await new Promise((resolve, reject) => {
      child.stdout.on('data', (chunk) => { out += chunk; if (out.includes('held')) resolve(); });
      closed.then(({ code }) => reject(new Error(`holder exited ${code}: ${err}`)));
    });
    holder = closed;
    started.at = performance.now();
  }, { hooks });
  const waited = performance.now() - started.at;
  t.diagnostic(`node ${process.versions.node}: unlink refused ${codes.length} times with ${[...new Set(codes)].join(',')} in ${Math.round(waited)} ms`);
  assert.ok(codes.length > 0, 'the held pid file did not refuse the unlink');
  assert.ok(codes.every((code) => ['EBUSY', 'EPERM', 'EACCES'].includes(code)), codes.join(','));
  // Still held after the wait: the lock stays this process's own; another process may not have it yet.
  assert.equal(fs.existsSync(path.join(dir, 'pid')), true);
  assert.equal(await takeFromAnotherProcess(root, 0), 'failed LOCKED');
  const done = await holder;
  assert.equal(done.code, 0, done.err);
  const deadline = performance.now() + 15_000;
  while (!absent(dir)) { assert.ok(performance.now() < deadline, 'the release was never finished'); await sleep(50); }
  assert.equal(await takeFromAnotherProcess(root, 0), 'acquired');
});

test('#362: a lock that keeps being left again does not hold off the finishing of another one', async () => {
  const root = createOwnedTempDir('holdem-mutex-release');
  const [a, b] = ['a.lock.d', 'b.lock.d'];
  const ua = heldUnlink();
  const ub = heldUnlink();
  await withNamedLock(root, a, () => {}, { hooks: ua.hooks });
  await withNamedLock(root, b, () => {}, { hooks: ub.hooks });
  // A's holder lets go; B's keeps its file, and B is taken back and left again over and over, with only short turns
  // of the event loop in between (each release of B waits for its holder first).
  ua.held = false;
  for (let round = 0; round < 3 && !absent(path.join(root, a)); round += 1) {
    assert.equal(await withNamedLock(root, b, () => 'b', { hooks: ub.hooks, timeoutMs: 0 }), 'b');
    await sleep(5);
  }
  assert.equal(absent(path.join(root, a)), true, 'A was never finished while B kept being left');
  assert.equal(fs.readFileSync(path.join(root, b, 'pid'), 'utf8'), String(process.pid), 'B is still left, as its holder has the file');
  ub.held = false;
  const deadline = performance.now() + 10_000;
  while (!absent(path.join(root, b))) { assert.ok(performance.now() < deadline, 'B was never finished'); await sleep(20); }
});

test('#362: a retry of the release reads the pid file: a lock replaced during the wait under both identities is left to its new owner', async (t) => {
  if (skipOnWin32(t, 'the replacement is made by hand inside a refused unlink')) return;
  const root = createOwnedTempDir('holdem-mutex-release');
  const dir = path.join(root, NAME);
  const pidFile = path.join(dir, 'pid');
  const sleeper = registerOwnedProcess(spawnSleeper(30_000), 'mutex owner');
  t.after(() => { sleeper.kill(); });
  let refused = 0;
  let left = null;
  const hooks = { platform: 'win32',
    // Both read as the very ones this process installed, as if the file system had handed the numbers out again.
    identity: (file) => (left && file === dir ? left.dir : left && file === pidFile ? left.pid : identityOf(file)),
    unlinkPid(file) {
      refused += 1;
      if (refused === 1) { left = { dir: identityOf(dir), pid: identityOf(pidFile) }; replaceLock(dir, sleeper.pid); throw coded('EBUSY'); }
      fs.unlinkSync(file);
    } };
  assert.equal(await withNamedLock(root, NAME, () => 'done', { hooks }), 'done');
  assert.equal(refused, 1, 'the retry removed the new owner\'s pid file');
  assert.equal(fs.readFileSync(pidFile, 'utf8'), String(sleeper.pid));
});

test('#362: a pid file gone by the time the timer removes it was not removed by this process: what is left at the path is not taken apart', async (t) => {
  if (skipOnWin32(t, 'the pid file is removed by hand inside the timer\'s attempt')) return;
  const root = createOwnedTempDir('holdem-mutex-release');
  const dir = path.join(root, NAME);
  const unlink = heldUnlink();
  await withNamedLock(root, NAME, () => {}, { hooks: unlink.hooks });
  // The timer's next attempt finds the file gone at the removal itself (removed by something else after the look).
  let calls = 0;
  unlink.hooks.unlinkPid = (file) => { calls += 1; fs.unlinkSync(file); fs.unlinkSync(file); };
  const deadline = performance.now() + 5000;
  while (calls === 0) { assert.ok(performance.now() < deadline, 'the timer never tried'); await sleep(10); }
  await sleep(300);
  // The directory (empty now) was not removed by the timer: an empty directory is never ours to take apart later.
  assert.deepEqual([absent(path.join(dir, 'pid')), absent(dir)], [true, false]);
});

test('#362: a look at the pid file that fails after a refusal leaves the lock for later and keeps the outcome; the timer finishes it once the look works', async () => {
  for (const throwing of [false, true]) {
    const root = createOwnedTempDir('holdem-mutex-release');
    const dir = path.join(root, NAME);
    let refused = 0;
    let failedReads = 0;
    let unlinked = 0;
    const hooks = { platform: 'win32',
      unlinkPid(file) { if (refused === 0) { refused += 1; throw coded('EBUSY'); } fs.unlinkSync(file); unlinked += 1; },
      readPid(file) { if (failedReads === 0) { failedReads += 1; throw coded('EMFILE'); } return fs.readFileSync(file, 'utf8'); } };
    const section = () => { if (throwing) throw new Error('the section failed'); return 'done'; };
    const started = performance.now();
    if (throwing) await assert.rejects(withNamedLock(root, NAME, section, { hooks }), /the section failed/);
    else assert.equal(await withNamedLock(root, NAME, section, { hooks }), 'done');
    assert.ok(performance.now() - started < DELETE_PENDING_WAIT_MS, 'left at the failed look, not after the whole wait');
    assert.deepEqual([refused, failedReads, unlinked], [1, 1, 0]);
    // The timer looks again (the read works now) and finishes it: another process has the lock, this one not restarted.
    const deadline = performance.now() + 10_000;
    while (!absent(dir)) { assert.ok(performance.now() < deadline, 'the release was never finished'); await sleep(20); }
    assert.equal(unlinked, 1);
    assert.equal(await takeFromAnotherProcess(root, 0), 'acquired');
  }
  // The control: an unlink that fails otherwise after a refusal is still thrown, as before.
  const root = createOwnedTempDir('holdem-mutex-release');
  let tries = 0;
  const hooks = { platform: 'win32', unlinkPid() { tries += 1; throw coded(tries === 1 ? 'EBUSY' : 'EIO'); } };
  await assert.rejects(withNamedLock(root, NAME, () => 'done', { hooks }), (error) => error.code === 'EIO');
});

test('#362: the release of a lock that was taken away meanwhile leaves alone the record of the replacement this process left', async (t) => {
  if (skipOnWin32(t, 'the first lock is moved away by hand while it is held')) return;
  const root = createOwnedTempDir('holdem-mutex-release');
  const dir = path.join(root, NAME);
  const unlink = heldUnlink();
  await withNamedLock(root, NAME, async () => {
    // The first lock goes (moved away, as by hand); the same process takes the path again, and its release of that
    // replacement is left for later (the pid file held).
    fs.renameSync(dir, path.join(root, 'moved-away'));
    assert.equal(await withNamedLock(root, NAME, () => 'replacement', { hooks: unlink.hooks }), 'replacement');
    assert.equal(fs.readFileSync(path.join(dir, 'pid'), 'utf8'), String(process.pid));
  });
  // The first release found another lock at the path and left it — and its record: once the holder lets go, the
  // timer finishes it, and another process has the lock.
  unlink.held = false;
  const deadline = performance.now() + 10_000;
  while (!absent(dir)) { assert.ok(performance.now() < deadline, 'the replacement was never finished'); await sleep(20); }
  assert.equal(await takeFromAnotherProcess(root, 0), 'acquired');
});
