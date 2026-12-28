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
import { fileURLToPath } from 'node:url';
import { createOwnedTempDir, registerOwnedProcess } from './helpers/owned-fixtures.mjs';
import { skipOnWin32, spawnSleeper } from './helpers/platform.js';
import { withNamedLock, withMutation, runExclusive, DELETE_PENDING_WAIT_MS } from '../engine/state.js';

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
// The largest double below a positive `x`: the clock reading just short of a bound, however a bound is computed.
function below(x) {
  const bits = new BigInt64Array(new Float64Array([x]).buffer);
  bits[0] -= 1n;
  return new Float64Array(bits.buffer)[0];
}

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
    // Thrown, and yet left for this process to finish (#578): its next acquire takes the lock back as it is. Before, it
    // was LOCKED for as long as this process lived.
    assert.equal(fs.readFileSync(path.join(root, NAME, 'pid'), 'utf8'), String(process.pid), `${platform} ${code}`);
    assert.equal(await withNamedLock(root, NAME, () => 'back', { timeoutMs: 0 }), 'back', `${platform} ${code}`);
    assert.equal(absent(path.join(root, NAME)), true, `${platform} ${code}`);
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

test('#362: a release deferred by a sharing refusal keeps the critical section\'s own error, and a lock taken back stays held across the timer\'s turns', async () => {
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
  // (left for this process all the same, #578: taken back here, so that no timer goes on with it past this test)
  assert.equal(await withNamedLock(root, NAME, () => 'back', { timeoutMs: 0 }), 'back');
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

// #368: a waiter's read of the lock refused by a sharing violation. A Windows program holding the pid file open
// without sharing reads makes Node's open of it fail EBUSY. The waiter judges that round as it judges a name pending
// deletion (#265, EPERM): it touches nothing at the lock, looks again next round, and the first round that ends past
// its deadline decides. `judgeRead` refuses one of the waiter's judging reads, as such a program would.
const DEAD_PID = 4194300;
const refusal = (code, syscall = 'open') => Object.assign(new Error(`read refused (${code})`), { code, syscall });
// Each judging read fails as its own call does: the directory's lookup a stat, the record an open, the reclaim names a
// directory listing.
const SYSCALL_OF = { present: 'stat', decided: 'open', confirmed: 'open', asides: 'scandir' };
// What a critical section sees when the waiter holds the lock: its own pid in the lock's pid file.
const ownPid = (root) => () => fs.readFileSync(path.join(root, NAME, 'pid'), 'utf8');
function deadLock(root, name = NAME) {
  assert.throws(() => process.kill(DEAD_PID, 0), { code: 'ESRCH' }, 'the dead owner pid must not be running');
  fs.mkdirSync(path.join(root, name));
  fs.writeFileSync(path.join(root, name, 'pid'), String(DEAD_PID));
}
// Refuses the judging read at `stage` its first `times` times with `code` (or what `code` gives for the n-th refusal),
// keeping the last refusal and every read.
function refusedRead(stage, times = Infinity, code = 'EBUSY', syscall = SYSCALL_OF[stage]) {
  const state = { refused: 0, last: null, reads: [], dirs: new Set() };
  state.judgeRead = (at, dir) => {
    // A waiter that never waits would spin forever on a clock only its waits move: fail it (an error not deferred).
    if (state.reads.length > 5000) throw new Error('the waiter reads without waiting');
    state.reads.push(at);
    state.dirs.add(dir);
    if (at === stage && state.refused < times) {
      state.refused += 1;
      state.last = refusal(typeof code === 'function' ? code(state.refused) : code, syscall);
      throw state.last;
    }
  };
  return state;
}
// The judging reads of one round refused at that stage: every round starts over at `present`.
const ROUND_TO = { present: ['present'], decided: ['present', 'decided'], confirmed: ['present', 'decided', 'confirmed'], asides: ['present', 'decided', 'asides'] };
// Runs `call` with Date.now() (a waiter's deadline) on `clock`; an acquire runs before the call returns. The clock moves
// only through the test's wait hook: a waiter that waits otherwise (an engine without the hook) would never reach its
// deadline, and an acquire is synchronous, so no test timeout could end it. It fails after 10 s of real time instead.
function onClock(clock, call) {
  const realNow = Date.now;
  const started = performance.now();
  Date.now = () => {
    if (performance.now() - started > 10_000) throw new Error('the fake clock never moved: the waiter did not wait through hooks.sleep');
    return clock.now;
  };
  try { return call(); } finally { Date.now = realNow; }
}
// Every change `call` makes at the lock directory or inside it before it returns, one undone before the end included:
// every synchronous `fs` function that names a path there, but those known to read only.
const READING = new Set(['accessSync', 'closeSync', 'existsSync', 'fstatSync', 'globSync', 'lstatSync', 'opendirSync', 'readFileSync', 'readSync', 'readdirSync', 'readlinkSync', 'readvSync', 'realpathSync', 'statSync', 'statfsSync']);
function changesAt(dir, call) {
  const changes = [];
  let depth = 0; // a change made by another (writeFileSync opens its file) is recorded once
  const at = (arg) => {
    const name = Buffer.isBuffer(arg) ? arg.toString() : arg instanceof URL && arg.protocol === 'file:' ? fileURLToPath(arg) : arg;
    return typeof name === 'string' && (name === dir || name.startsWith(dir + path.sep));
  };
  const real = new Map(Object.keys(fs).filter((name) => name.endsWith('Sync') && !READING.has(name)).map((name) => [name, fs[name]]));
  for (const [name, fn] of real) {
    fs[name] = (...args) => {
      const reads = name === 'openSync' && (args[1] ?? 'r') === 'r';
      if (depth === 0 && !reads && args.slice(0, 2).some(at)) changes.push(name);
      depth += 1;
      try { return fn(...args); } finally { depth -= 1; }
    };
  }
  try { return [call(), changes]; } finally { for (const [name, fn] of real) fs[name] = fn; }
}
// An acquire on clocks only its own waits move — the wall clock (`clock.now`, Date.now()) and the monotonic one
// (`clock.mono`, hooks.monotonic) — so its rounds up to the deadline are exact, however the test process is scheduled:
// its judging reads and waits land in `read.reads`. Returns its outcome (a promise) and the changes it made at the lock.
function tracedAcquire(root, read, { timeoutMs, hooks = {}, fn = () => { throw new Error('entered'); }, onUnjudged }) {
  const clock = { now: Date.now(), mono: 0 };
  read.clock = clock;
  const sleep = (ms) => { read.reads.push(`wait ${ms}`); clock.now += ms; clock.mono += ms; };
  return changesAt(path.join(root, NAME), () => onClock(clock, () => withNamedLock(root, NAME, fn,
    { hooks: { platform: 'win32', judgeRead: read.judgeRead, sleep, monotonic: () => clock.mono, ...hooks }, timeoutMs, retryMs: 20, onUnjudged })));
}
// The reads and waits of these rounds: one wait between one round and the next.
const traceOf = (...rounds) => rounds.flatMap((round, i) => [...(i ? ['wait 20'] : []), ...round]);

test('#368: a waiter whose judgement of a dead owner\'s lock is refused by a sharing violation judges it again next round, and takes it once the read works', async () => {
  const root = createOwnedTempDir('holdem-mutex-read-refused');
  deadLock(root);
  const read = refusedRead('decided', 3);
  const reclaimsStarted = [];
  const hooks = { platform: 'win32', judgeRead: read.judgeRead, afterJudge: () => { reclaimsStarted.push(read.refused); } };
  assert.equal(await withNamedLock(root, NAME, ownPid(root), { hooks, timeoutMs: 3000, retryMs: 20 }), String(process.pid));
  // Refused three times, and no reclaim started before the read worked.
  assert.deepEqual([read.refused, reclaimsStarted], [3, [3]]);
  assert.deepEqual(read.reads, [...ROUND_TO.decided, ...ROUND_TO.decided, ...ROUND_TO.decided, ...ROUND_TO.confirmed]);
  assert.equal(absent(path.join(root, NAME)), true);
});

test('#368: a judging read refused to the deadline fails the waiter with that EBUSY at its deadline and touches nothing; a waiter that tries once fails at once', async () => {
  for (const stage of ['present', 'decided', 'confirmed', 'asides']) {
    for (const timeoutMs of [400, 25, 0]) {
      const root = createOwnedTempDir('holdem-mutex-read-refused');
      const dir = path.join(root, NAME);
      // The asides listing is read only for a lock without a pid file: here an old one, holding a dead reclaimer's
      // aside, which a judged round would sweep and reclaim at once.
      if (stage === 'asides') {
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, `pid.reclaim.${DEAD_PID}.0123abcd`), String(DEAD_PID));
        const old = new Date(Date.now() - 60_000);
        fs.utimesSync(dir, old, old);
      } else deadLock(root);
      const before = fs.readdirSync(dir).sort();
      const read = refusedRead(stage);
      let installs = 0;
      const started = performance.now();
      const [attempt, changes] = tracedAcquire(root, read, { timeoutMs, hooks: { beforeInstall: () => { installs += 1; } } });
      const took = performance.now() - started;
      await assert.rejects(attempt, (error) => error === read.last && error.code === 'EBUSY', `${stage} ${timeoutMs}: not the last round's refusal`);
      assert.ok(took < 1000, `${stage} ${timeoutMs}: waited ${Math.round(took)} ms outside the traced waits`);
      assert.equal(installs, 0, `${stage}: an install was tried`);
      assert.deepEqual(changes, [], `${stage}: the lock was changed, if only for a while`);
      // Full waits of retryMs; the first round that ends at or past the deadline decides (25 ms: rounds at 0, 20, 40).
      const rounds = Math.ceil(timeoutMs / 20) + 1;
      assert.deepEqual(read.reads, traceOf(...Array(rounds).fill(ROUND_TO[stage])), `${stage} ${timeoutMs}: not one wait between rounds, each ended by its refusal`);
      assert.deepEqual(fs.readdirSync(dir).sort(), before, `${stage}: the lock was touched`);
      assert.deepEqual([...read.dirs], [dir], `${stage}: a judging read named another path`);
      if (stage !== 'asides') assert.equal(fs.readFileSync(path.join(dir, 'pid'), 'utf8'), String(DEAD_PID));
      assert.deepEqual(fs.readdirSync(root), [NAME], `${stage}: something was left beside the lock`);
    }
  }
});

test('#368: a refused round after a lost install race leaves only the lock it lost to; the last refusal decides the error', async () => {
  // The path was free when looked at; another acquirer (a dead one, here) installed first; the judgement is refused.
  const root = createOwnedTempDir('holdem-mutex-read-refused');
  const read = refusedRead('decided');
  let raced = 0;
  const [attempt, changes] = tracedAcquire(root, read, { timeoutMs: 300, hooks: { beforeInstall: () => { if (raced++ === 0) deadLock(root); } } });
  await assert.rejects(attempt, (error) => error === read.last && error.code === 'EBUSY');
  assert.deepEqual(read.reads, traceOf(...Array(16).fill(ROUND_TO.decided)));
  // The other acquirer's lock (made by the test), and the waiter's own install that lost to it: nothing after that.
  assert.deepEqual(changes, ['mkdirSync', 'writeFileSync', 'renameSync']);
  assert.deepEqual(fs.readdirSync(root), [NAME], 'its own temporary directory was left beside the lock');
  assert.equal(fs.readFileSync(path.join(root, NAME, 'pid'), 'utf8'), String(DEAD_PID));
  // Refusals of either kind: the error the last round met is the one thrown, at the deadline (200 ms: eleven rounds).
  const root2 = createOwnedTempDir('holdem-mutex-read-refused');
  deadLock(root2);
  const mixed = refusedRead('decided', Infinity, (n) => (n === 1 ? 'EBUSY' : 'EPERM'));
  const [second, secondChanges] = tracedAcquire(root2, mixed, { timeoutMs: 200 });
  await assert.rejects(second, (error) => error === mixed.last && error.code === 'EPERM');
  assert.deepEqual([mixed.reads, secondChanges], [traceOf(...Array(11).fill(ROUND_TO.decided)), []]);
});

test('#368: a judging read refused past the deadline decides: the waiter does not take another round', async () => {
  for (const past of [300, 301]) {
    const root = createOwnedTempDir('holdem-mutex-read-refused');
    deadLock(root);
    const read = refusedRead('decided');
    // The clock reaches the deadline (or passes it) while the first judging read is refused.
    const judgeRead = (at, dir) => { if (at === 'decided') read.clock.now += past; read.judgeRead(at, dir); };
    const [attempt, changes] = tracedAcquire(root, read, { timeoutMs: 300, hooks: { judgeRead } });
    await assert.rejects(attempt, (error) => error === read.last && error.code === 'EBUSY', `refused at ${past}`);
    assert.deepEqual([read.reads, changes], [ROUND_TO.decided, []], `refused at ${past}`);
  }
});

test('#368: a waiter refused until its deadline takes the lock when the round that ends past the deadline can judge it', async () => {
  // The waiter's deadline is on the wall clock: the test drives it, and the wait between rounds, so which round falls
  // past the deadline is not left to the scheduler. The first round is refused at once and the second right before the
  // deadline; the clock reaches the deadline (or passes it) while the waiter waits after the second round, so the third
  // round starts at or past the deadline, and reads.
  for (const wake of [300, 301]) {
    const root = createOwnedTempDir('holdem-mutex-read-refused');
    deadLock(root);
    const clock = { now: Date.now() };
    const base = clock.now;
    // The script only moves the clock forward: a schedule it does not expect fails at once, never spins.
    const to = (at) => { assert.ok(base + at >= clock.now, `the clock would move back to ${at}`); clock.now = base + at; };
    const trace = [];
    let refused = 0, waits = 0;
    const judgeRead = (stage) => {
      if (stage === 'decided' && refused === 1) to(299);
      trace.push(`${stage} ${clock.now - base}`);
      if (stage === 'decided' && refused < 2) { refused += 1; throw refusal('EBUSY'); }
    };
    const sleep = (ms) => { trace.push(`wait ${ms}`); if (++waits === 2) to(wake); };
    // The monotonic clock moves with the script too (it only moves forward), so the scheduler decides nothing (#385).
    const monotonic = () => clock.now - base;
    const entered = onClock(clock, () => withNamedLock(root, NAME, ownPid(root), { hooks: { platform: 'win32', judgeRead, sleep, monotonic }, timeoutMs: 300, retryMs: 1 }));
    assert.equal(await entered, String(process.pid), `woken at ${wake}`);
    assert.deepEqual(trace, ['present 0', 'decided 0', 'wait 1', 'present 0', 'decided 299', 'wait 1', `present ${wake}`, `decided ${wake}`, `confirmed ${wake}`], `woken at ${wake}`);
    assert.equal(absent(path.join(root, NAME)), true);
  }
});

test('#368: a waiter refused in the confirming read judges the lock from the start next round: it takes one cleared while it waited', async () => {
  const root = createOwnedTempDir('holdem-mutex-read-refused');
  const dir = path.join(root, NAME);
  deadLock(root);
  const read = refusedRead('confirmed', 1);
  // While the waiter waits after the refused round, the lock is cleared and the clock reaches the deadline.
  const sleep = (ms) => { read.reads.push(`wait ${ms}`); fs.rmSync(dir, { recursive: true }); read.clock.now += 300; };
  const [entered] = tracedAcquire(root, read, { timeoutMs: 300, hooks: { sleep }, fn: ownPid(root) });
  assert.equal(await entered, String(process.pid));
  assert.deepEqual(read.reads, ['present', 'decided', 'confirmed', 'wait 20', 'present']);
  assert.equal(absent(dir), true);
});

test('#368: a waiter whose last round reads a live owner fails LOCKED, though earlier rounds were refused', async (t) => {
  const root = createOwnedTempDir('holdem-mutex-read-refused');
  const sleeper = registerOwnedProcess(spawnSleeper(30_000), 'mutex owner');
  t.after(() => { sleeper.kill(); });
  fs.mkdirSync(path.join(root, NAME));
  fs.writeFileSync(path.join(root, NAME, 'pid'), String(sleeper.pid));
  const read = refusedRead('decided', 2);
  const [attempt, changes] = tracedAcquire(root, read, { timeoutMs: 400 });
  await assert.rejects(attempt, { code: 'LOCKED' });
  assert.deepEqual([read.refused, changes], [2, []]);
  assert.deepEqual(read.reads, traceOf(...Array(21).fill(ROUND_TO.decided)), 'not LOCKED in the first round that ends at the deadline');
  assert.equal(fs.readFileSync(path.join(root, NAME, 'pid'), 'utf8'), String(sleeper.pid));
});

test('#368: only a Windows sharing violation or pending deletion is judged again: another error of a judging read, or EBUSY elsewhere, is thrown at once', async () => {
  for (const [platform, code] of [['win32', 'EIO'], ['win32', 'EACCES'], ['linux', 'EBUSY'], ['darwin', 'EBUSY'], ['linux', 'EPERM']]) {
    const root = createOwnedTempDir('holdem-mutex-read-refused');
    deadLock(root);
    const read = refusedRead('decided', Infinity, code);
    const started = performance.now();
    // The very error the read threw, not another one with the same code (#384).
    await assert.rejects(withNamedLock(root, NAME, () => { throw new Error('entered'); }, { hooks: { platform, judgeRead: read.judgeRead }, timeoutMs: 3000 }),
      (error) => { assert.equal(error.code, code, `${platform} ${code}`); assert.strictEqual(error, read.last, `${platform} ${code}: not the error the read threw`); return true; }, `${platform} ${code}`);
    assert.equal(read.refused, 1, `${platform} ${code}`);
    assert.ok(performance.now() - started < 1000, `${platform} ${code} waited`);
  }
});

// #384: the same with no hooks at all, as production callers pass none: on Windows (stood in) the judging open of a
// dead owner's pid file refused another way (`EACCES`, `EIO`) at `fs.openSync` is thrown at once as that very object —
// one open, no wait (`Atomics.wait` observed), the pid file kept — through each waiting wrapper.
test('#384: with no hooks, a judging open refused another way on Windows is thrown at once as that very object', async (t) => {
  const entries = [
    ['withNamedLock', NAME, (root, options) => withNamedLock(root, NAME, () => 'entered', options)],
    ['withMutation', '.mutex', (root, options) => withMutation(root, () => 'entered', options)],
    ['runExclusive', '.mutex', (root, options) => runExclusive(root, () => 'entered', options)],
  ];
  for (const [entry, name, call] of entries) {
    for (const code of ['EACCES', 'EIO']) {
      await t.test(`${entry}: ${code}`, async (t) => {
        const root = createOwnedTempDir('holdem-mutex-read-refused');
        deadLock(root, name);
        const pidFile = path.join(root, name, 'pid');
        let opens = 0, waits = 0, refusal = null;
        const realOpen = fs.openSync;
        t.mock.method(fs, 'openSync', function openSeen(file, ...rest) {
          if (typeof file === 'string' && path.resolve(file) === path.resolve(pidFile)) {
            opens += 1;
            refusal = Object.assign(new Error(`${code}: refused, open '${file}'`), { code, syscall: 'open', path: file });
            throw refusal;
          }
          return realOpen.call(this, file, ...rest);
        });
        t.mock.method(Atomics, 'wait', () => { waits += 1; return 'timed-out'; });
        const platform = Object.getOwnPropertyDescriptor(process, 'platform');
        Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
        let error;
        try {
          error = await Promise.resolve().then(() => call(root, { timeoutMs: 3000 })).then(() => null, (e) => e);
        } finally { Object.defineProperty(process, 'platform', platform); }
        t.mock.restoreAll();
        assert.deepEqual([error === refusal && refusal !== null, error?.code, opens, waits, fs.readFileSync(pidFile, 'utf8')], [true, code, 1, 0, String(DEAD_PID)]);
      });
    }
  }
});

test('#368: a reclaim step refused by a sharing violation is still thrown at once, never retried as a refused read', async () => {
  const root = createOwnedTempDir('holdem-mutex-read-refused');
  deadLock(root);
  let entered = false, linked = 0, unlinks = 0, waits = 0;
  const started = performance.now();
  await assert.rejects(withNamedLock(root, NAME, () => { entered = true; }, {
    timeoutMs: 3000,
    hooks: {
      platform: 'win32',
      sleep: () => { waits += 1; },
      afterLink: (lockDir, aside) => { linked += fs.existsSync(aside) ? 1 : 0; },
      beforeUnlinkPid: () => { unlinks += 1; throw Object.assign(new Error('EBUSY: resource busy or locked, unlink'), { code: 'EBUSY', syscall: 'unlink' }); },
    },
  }), { code: 'EBUSY', syscall: 'unlink' });
  assert.ok(performance.now() - started < 1000, 'the reclaim step\'s refusal was not thrown at once');
  assert.deepEqual([entered, linked, unlinks, waits], [false, 1, 1, 0]);
  assert.deepEqual(fs.readdirSync(path.join(root, NAME)), ['pid']);
});

// #384: with no hooks (production), a judging read of a dead owner's pid file refused by the file system itself — at
// its open, or at the read of the descriptor it opened (a byte-range lock) — is deferred on Windows and thrown at the
// deadline as that very object, told once to `onUnjudged`; the pid file is kept. The platform is stood in as Windows;
// `fs.openSync` and `fs.readFileSync` refuse only the lock's pid file and its descriptors.
// Through each of the three waiting wrappers, each told by `onUnjudged` once, with that object. The same for a lock with
// no pid file at all, whose judging read is the listing of its reclaim names (`fs.readdirSync` of the lock's directory);
// for the first look at the lock's directory (`present`, `fs.statSync`); and for the read that confirms a dead owner
// (`confirmed`: the pid file's opens after the first, which proved the owner dead, refused).
test('#384: with no hooks, a pid file read refused at its open or at its descriptor\'s read is deferred and thrown as that very object', async (t) => {
  const entries = [
    ['withNamedLock', NAME, (root, options) => withNamedLock(root, NAME, () => 'entered', options)],
    ['withMutation', '.mutex', (root, options) => withMutation(root, () => 'entered', options)],
    ['runExclusive', '.mutex', (root, options) => runExclusive(root, () => 'entered', options)],
  ];
  const cases = [['open', 'EBUSY'], ['open', 'EPERM'], ['read', 'EBUSY'], ['read', 'EPERM'], ['listing', 'EBUSY'], ['listing', 'EPERM'],
    ['look', 'EBUSY'], ['look', 'EPERM'], ['confirmation', 'EBUSY'], ['confirmation', 'EPERM'], ['confirmation read', 'EBUSY'], ['confirmation read', 'EPERM']];
  for (const [[entry, name, call], [at, code]] of entries.flatMap((e) => cases.map((c) => [e, c]))) {
    await t.test(`${entry}: at its ${at}, ${code}`, async (t) => {
      const root = createOwnedTempDir('holdem-mutex-unjudged');
      const lockDir = path.join(root, name);
      if (at === 'listing') fs.mkdirSync(lockDir);
      else deadLock(root, name);
      const pidFile = path.join(lockDir, 'pid');
      const syscall = { listing: 'scandir', look: 'stat', confirmation: 'open', 'confirmation read': 'read' }[at] ?? at;
      const refusal = Object.assign(new Error(`${code}: refused`), { code, syscall });
      const fds = new Set();
      let refused = 0, opens = 0, reads = 0;
      const realOpen = fs.openSync, realRead = fs.readFileSync, realList = fs.readdirSync, realStat = fs.statSync;
      t.mock.method(fs, 'statSync', function statSeen(file, ...rest) {
        if (at === 'look' && typeof file === 'string' && path.resolve(file) === path.resolve(lockDir)) { refused += 1; throw refusal; }
        return realStat.call(this, file, ...rest);
      });
      t.mock.method(fs, 'readdirSync', function listSeen(file, ...rest) {
        if (at === 'listing' && typeof file === 'string' && path.resolve(file) === path.resolve(lockDir)) { refused += 1; throw refusal; }
        return realList.call(this, file, ...rest);
      });
      t.mock.method(fs, 'openSync', function openSeen(file, ...rest) {
        if (typeof file === 'string' && path.resolve(file) === path.resolve(pidFile)) {
          opens += 1;
          if (at === 'open' || (at === 'confirmation' && opens > 1)) { refused += 1; throw refusal; }
          const fd = realOpen.call(this, file, ...rest);
          fds.add(fd);
          return fd;
        }
        return realOpen.call(this, file, ...rest);
      });
      t.mock.method(fs, 'readFileSync', function readSeen(file, ...rest) {
        if (typeof file === 'number' && fds.has(file)) {
          reads += 1;
          if (at === 'read' || (at === 'confirmation read' && reads > 1)) { refused += 1; throw refusal; }
        }
        return realRead.call(this, file, ...rest);
      });
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      const told = [];
      let error;
      try {
        // The synchronous wrappers throw where they are called; each outcome is read the same way.
        error = await Promise.resolve().then(() => call(root, { timeoutMs: 0, onUnjudged: (e) => { told.push(e); } }))
          .then(() => null, (e) => e);
      } finally { Object.defineProperty(process, 'platform', platform); }
      t.mock.restoreAll();
      // The confirmation cells are refused at the confirming read itself, the first read having proved its owner dead:
      // the record's second open, or that open's descriptor read — once.
      const confirming = at.startsWith('confirmation');
      assert.deepEqual([error === refusal, told.length, told[0] === refusal, refused > 0, at === 'listing' ? fs.readdirSync(lockDir) : fs.readFileSync(pidFile, 'utf8'),
        confirming ? [opens, reads, refused] : null],
      [true, 1, true, true, at === 'listing' ? [] : String(DEAD_PID), confirming ? [2, at === 'confirmation' ? 1 : 2, 1] : null]);
    });
  }
});

// #384, #385: the same at the monotonic cap — the wall clock set back an hour at the first refused read, so the wall
// deadline is never reached and the cap ends the wait. No hooks, Windows stood in; a zero budget (one round, the real
// monotonic clock, `Atomics.wait` observed: no wait) and a 300 ms one (`performance.now()` moved only by the engine's
// waits, `Atomics.wait`). The judging
// read refused at every round: a lock with no pid file, whose listing of its reclaim names (`fs.readdirSync` of the
// lock's directory, `scandir`) is refused; the first look at the lock's directory (`fs.statSync`, `stat`); the dead
// owner's pid file read through its descriptor (`fs.readFileSync` of the descriptor, `read`); and the read confirming
// the owner dead (in every round, that file's second descriptor read, the first having proved it dead). Through each of the three
// waiting wrappers: that very object thrown, and told to `onUnjudged` once. Each refusal is its own object, and the
// monotonic reading at each is recorded: the one thrown is the last round's, and that round is the first at or past the
// cap (the round before it below the cap).
test('#384: with no hooks, a judging read refused to the monotonic cap under a wall clock set back is thrown and told once, as that very object', async (t) => {
  const HOUR = 3_600_000;
  const entries = [
    ['withNamedLock', NAME, (root, options) => withNamedLock(root, NAME, () => 'entered', options)],
    ['withMutation', '.mutex', (root, options) => withMutation(root, () => 'entered', options)],
    ['runExclusive', '.mutex', (root, options) => runExclusive(root, () => 'entered', options)],
  ];
  const stages = [['listing', 'scandir'], ['look', 'stat'], ['read', 'read'], ['confirmation read', 'read']];
  for (const [entry, name, call] of entries) {
    for (const [at, syscall] of stages) {
      for (const code of ['EBUSY', 'EPERM']) {
        for (const budget of [0, 300]) {
          await t.test(`${entry}: at its ${at}, ${code}, a budget of ${budget} ms`, async (t) => {
            const root = createOwnedTempDir('holdem-mutex-unjudged');
            const lockDir = path.join(root, name);
            if (at === 'listing') fs.mkdirSync(lockDir);
            else deadLock(root, name);
            const pidFile = path.join(lockDir, 'pid');
            const START = 1_000_000;
            const realList = fs.readdirSync, realStat = fs.statSync, realOpen = fs.openSync, realRead = fs.readFileSync, realNow = Date.now;
            let refused = 0, reads = 0, setBack = false, mono = START, waits = 0, refusal = null, roundAt = null;
            const refusedAt = [], fds = new Set(), readsByRound = new Map();
            const refuse = () => {
              refused += 1;
              setBack = true;
              refusedAt.push(mono);
              refusal = Object.assign(new Error(`${code}: refused (${refused})`), { code, syscall });
              throw refusal;
            };
            const isLockDir = (file) => typeof file === 'string' && path.resolve(file) === path.resolve(lockDir);
            t.mock.method(fs, 'readdirSync', function listSeen(file, ...rest) {
              if (at === 'listing' && isLockDir(file)) refuse();
              return realList.call(this, file, ...rest);
            });
            t.mock.method(fs, 'statSync', function statSeen(file, ...rest) {
              if (at === 'look' && isLockDir(file)) refuse();
              return realStat.call(this, file, ...rest);
            });
            t.mock.method(fs, 'openSync', function openSeen(file, ...rest) {
              const fd = realOpen.call(this, file, ...rest);
              if (typeof file === 'string' && path.resolve(file) === path.resolve(pidFile)) fds.add(fd);
              return fd;
            });
            t.mock.method(fs, 'readFileSync', function readSeen(file, ...rest) {
              if (typeof file === 'number' && fds.has(file)) {
                // The pid file's descriptor reads counted per round (a round's own monotonic reading).
                if (mono !== roundAt) { roundAt = mono; reads = 0; }
                reads += 1;
                const outcomes = readsByRound.get(mono) ?? [];
                readsByRound.set(mono, outcomes);
                if (at === 'read' || (at === 'confirmation read' && reads > 1)) { outcomes.push('refused'); refuse(); }
                outcomes.push('read');
              }
              return realRead.call(this, file, ...rest);
            });
            t.mock.method(Date, 'now', () => realNow() - (setBack ? HOUR : 0));
            if (budget > 0) t.mock.method(performance, 'now', () => mono);
            // Every wait is observed; with a budget, it moves the driven monotonic clock.
            t.mock.method(Atomics, 'wait', (array, index, value, ms) => { waits += 1; if (budget > 0) mono += ms; return 'timed-out'; });
            const platform = Object.getOwnPropertyDescriptor(process, 'platform');
            Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
            const told = [];
            let error;
            try {
              error = await Promise.resolve().then(() => call(root, { timeoutMs: budget, onUnjudged: (e) => { told.push(e); } }))
                .then(() => null, (e) => e);
            } finally { Object.defineProperty(process, 'platform', platform); }
            t.mock.restoreAll();
            // The rounds' monotonic readings: the last at or past the cap, the one before it below.
            const rounds = [...new Set(refusedAt)];
            const ended = budget === 0 ? rounds.length === 1 : rounds.at(-1) >= START + budget && rounds.at(-2) < START + budget;
            // Each round refused once, at the read it names: the descriptor read its first; the confirming read its second,
            // after a first read that proved the owner dead.
            const perRound = { read: ['refused'], 'confirmation read': ['read', 'refused'] }[at];
            const readsHeld = perRound ? [...readsByRound.values()].every((outcomes) => outcomes.join() === perRound.join()) && readsByRound.size === rounds.length : true;
            assert.deepEqual([error === refusal, told.length, told[0] === refusal, budget === 0 ? refused === 1 : rounds.length > 1 && refused === rounds.length,
              budget === 0 ? waits === 0 : waits > 0, ended, readsHeld, at === 'listing' ? fs.readdirSync(lockDir) : fs.readFileSync(pidFile, 'utf8')],
            [true, 1, true, true, true, true, true, at === 'listing' ? [] : String(DEAD_PID)],
            `${error?.code} told ${told.length}, refused ${refused}, waits ${waits}, rounds ${rounds.map((r) => r - START).join(',')}, reads ${JSON.stringify([...readsByRound.values()])}`);
          });
        }
      }
    }
  }
});

// #384: a caller that tries a lock once (the lab gate) tells a judging read the engine deferred and then threw from
// every other failure by `onUnjudged`: the acquire calls it with that very object right before throwing it, once — and
// never for the same code thrown at once elsewhere, by a reclaim step, or by the critical section.
test('#384: onUnjudged is called with the very judging read a waiter deferred and then threw, and for nothing else', async () => {
  const attempt = async (platform, hooks, fn = () => { throw new Error('entered'); }) => {
    const root = createOwnedTempDir('holdem-mutex-unjudged');
    deadLock(root);
    const told = [];
    const error = await withNamedLock(root, NAME, fn, { hooks: { platform, ...hooks }, timeoutMs: 0, onUnjudged: (e) => { told.push(e); } })
      .then(() => null, (e) => e);
    return { error, told };
  };
  // Through each of the three waiting entry points: the same object is thrown and told once.
  const entries = [
    ['withNamedLock', NAME, (root, options) => withNamedLock(root, NAME, () => 'entered', options)],
    ['withMutation', '.mutex', async (root, options) => withMutation(root, () => { throw new Error('entered'); }, options)],
    ['runExclusive', '.mutex', async (root, options) => runExclusive(root, () => 'entered', options)],
  ];
  for (const [entry, name, call] of entries) {
    for (const code of ['EBUSY', 'EPERM']) {
      const root = createOwnedTempDir('holdem-mutex-unjudged');
      deadLock(root, name);
      const read = refusedRead('decided', Infinity, code);
      const told = [];
      const error = await call(root, { hooks: { platform: 'win32', judgeRead: read.judgeRead }, timeoutMs: 0, onUnjudged: (e) => { told.push(e); } })
        .then(() => null, (e) => e);
      assert.deepEqual([error === read.last, told.length, told[0] === read.last], [true, 1, true], `${entry} ${code}`);
    }
  }
  // At each of the four judging reads (the directory's lookup, the record judged, the record confirmed, the reclaim
  // names of a directory without a pid file), refused either way — a record's at its open or, once open, at its read
  // (a byte-range lock): the same object thrown and told once.
  const DEAD_RECLAIMER_PIN = `pid.reclaim.${DEAD_PID - 1}.0badc0de`;
  const reads = [['present', 'stat'], ['decided', 'open'], ['decided', 'read'], ['confirmed', 'open'], ['confirmed', 'read'], ['asides', 'scandir']];
  for (const [stage, syscall, code] of reads.flatMap(([at, call]) => [[at, call, 'EPERM'], [at, call, 'EBUSY']])) {
    const root = createOwnedTempDir('holdem-mutex-unjudged');
    if (stage === 'asides') {
      assert.throws(() => process.kill(DEAD_PID - 1, 0), { code: 'ESRCH' }, 'the dead reclaimer pid must not be running');
      fs.mkdirSync(path.join(root, NAME));
      fs.writeFileSync(path.join(root, NAME, DEAD_RECLAIMER_PIN), String(DEAD_PID));
    } else deadLock(root);
    const read = refusedRead(stage, Infinity, code, syscall);
    const told = [];
    const error = await withNamedLock(root, NAME, () => 'entered', { hooks: { platform: 'win32', judgeRead: read.judgeRead }, timeoutMs: 0, onUnjudged: (e) => { told.push(e); } })
      .then(() => null, (e) => e);
    assert.deepEqual([error === read.last, read.last?.code, read.last?.syscall, told.length, told[0] === read.last, read.refused > 0],
      [true, code, syscall, 1, true, true], `the ${stage} read, ${code} at its ${syscall}`);
  }
  const elsewhere = refusedRead('decided');
  assert.deepEqual((await attempt('linux', { judgeRead: elsewhere.judgeRead })).told, [], 'EBUSY elsewhere is thrown at once');
  const step = await attempt('win32', { beforeRmdir: () => { throw coded('EBUSY'); } });
  assert.deepEqual([step.error?.code, step.told], ['EBUSY', []], 'a reclaim step');
  const inside = coded('EBUSY');
  const section = await attempt('win32', {}, () => { throw inside; });
  assert.deepEqual([section.error === inside, section.told], [true, []], 'the critical section');
  // An observer that throws changes nothing: it is called once, and the acquire throws the deferred read itself.
  // `EBUSY` and `EPERM`.
  for (const code of ['EBUSY', 'EPERM']) {
    const root = createOwnedTempDir('holdem-mutex-unjudged');
    deadLock(root);
    const read = refusedRead('decided', Infinity, code);
    let calls = 0;
    const error = await withNamedLock(root, NAME, () => 'entered', {
      hooks: { platform: 'win32', judgeRead: read.judgeRead }, timeoutMs: 0, onUnjudged: () => { calls += 1; throw new Error('observer'); },
    }).then(() => null, (e) => e);
    assert.deepEqual([error === read.last, error?.code, calls], [true, code, 1], `an observer that throws, ${code}`);
  }
  // The same with no hooks, through each waiting wrapper: Windows stood in, the pid file's open refused by the file
  // system itself (`fs.openSync`, `EBUSY` and `EPERM`), and an observer that throws: called once, the refusal itself
  // thrown.
  for (const [entry, name, call, code] of [
    ['withNamedLock', NAME, (root, options) => withNamedLock(root, NAME, () => 'entered', options)],
    ['withMutation', '.mutex', (root, options) => withMutation(root, () => 'entered', options)],
    ['runExclusive', '.mutex', (root, options) => runExclusive(root, () => 'entered', options)],
  ].flatMap((entry) => ['EBUSY', 'EPERM'].map((code) => [...entry, code]))) {
    const root = createOwnedTempDir('holdem-mutex-unjudged');
    deadLock(root, name);
    const pidFile = path.join(root, name, 'pid');
    const refusal = Object.assign(new Error(`${code}: refused`), { code, syscall: 'open' });
    const realOpen = fs.openSync;
    fs.openSync = function openRefused(file, ...rest) {
      if (typeof file === 'string' && path.resolve(file) === path.resolve(pidFile)) throw refusal;
      return realOpen.call(this, file, ...rest);
    };
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    let calls = 0, error;
    try {
      error = await Promise.resolve().then(() => call(root, { timeoutMs: 0, onUnjudged: () => { calls += 1; throw new Error('observer'); } }))
        .then(() => null, (e) => e);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      fs.openSync = realOpen;
    }
    assert.deepEqual([error === refusal, calls], [true, 1], `${entry}: an observer that throws, with no hooks, ${code}`);
  }
  // Refused, then judged to the end of the wait as held by a live owner (this test's parent process): the wait ends
  // LOCKED, with no judging read deferred, and nothing is told.
  {
    const root = createOwnedTempDir('holdem-mutex-unjudged');
    fs.mkdirSync(path.join(root, NAME));
    fs.writeFileSync(path.join(root, NAME, 'pid'), String(process.ppid));
    const read = refusedRead('decided', 2);
    const told = [];
    const error = await withNamedLock(root, NAME, () => 'entered', {
      hooks: { platform: 'win32', judgeRead: read.judgeRead }, timeoutMs: 300, retryMs: 20, onUnjudged: (e) => { told.push(e); },
    }).then(() => null, (e) => e);
    assert.deepEqual([error?.code, read.refused, told], ['LOCKED', 2, []], 'refused, then a live owner to the end');
  }
  // Refused, then judged within the wait: the lock is taken and nothing is told.
  const root = createOwnedTempDir('holdem-mutex-unjudged');
  deadLock(root);
  const twice = refusedRead('decided', 2);
  const told = [];
  assert.equal(await withNamedLock(root, NAME, ownPid(root), { hooks: { platform: 'win32', judgeRead: twice.judgeRead }, timeoutMs: 3000, retryMs: 20, onUnjudged: (e) => { told.push(e); } }), String(process.pid));
  assert.deepEqual(told, []);
});

test('#368: a lock this process left is taken back although its holder refuses reads for a while (PR 366 review)', async () => {
  const root = createOwnedTempDir('holdem-mutex-release');
  const dir = path.join(root, NAME);
  const unlink = heldUnlink();
  await withNamedLock(root, NAME, () => {}, { hooks: unlink.hooks });
  // The holder now refuses reads too: the take-back's look and the waiter's judgement of the same pid file both
  // meet EBUSY, four times in all, before a read works.
  let refusals = 4;
  const refused = { look: 0, judgement: 0 };
  unlink.hooks.readPid = (file) => {
    if (refusals > 0) { refusals -= 1; refused.look += 1; throw refusal('EBUSY'); }
    return fs.readFileSync(file, 'utf8');
  };
  unlink.hooks.judgeRead = (stage) => {
    if (stage === 'decided' && refusals > 0) { refusals -= 1; refused.judgement += 1; throw refusal('EBUSY'); }
  };
  assert.equal(await withNamedLock(root, NAME, () => { unlink.held = false; return 'back'; }, { hooks: unlink.hooks, timeoutMs: 2000, retryMs: 20 }), 'back');
  assert.deepEqual(refused, { look: 2, judgement: 2 });
  assert.equal(absent(dir), true);
});

// #369 (disposition): a lock taken through a relative path is looked for again at that relative path, in whatever
// directory the process is in by then — the paths are not anchored. A process that moves elsewhere after leaving a
// release for later (#362) does not reach another lock at the same relative path: the timer finds a directory that is
// not the one this process installed and forgets the record. Its own lock stays this live process's until it exits;
// another process then reclaims it as a dead owner's. In a child: the working directory belongs to the whole process.
const CWD_CHILD = `
import fs from 'node:fs';
import path from 'node:path';
import { withNamedLock } from ${JSON.stringify(STATE_HREF)};
const [first, second] = process.argv.slice(1);
const report = {};
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
process.chdir(first);
let held = true;
let there = null;
const looked = [];
const hooks = { platform: 'win32',
  unlinkPid(file) {
    if (held) throw Object.assign(new Error('unlink refused (EBUSY)'), { code: 'EBUSY' });
    fs.unlinkSync(file);
  },
  identity(file) {
    if (there) looked.push(path.relative(there, path.resolve(file)));
    try { const st = fs.statSync(file, { bigint: true }); return { dev: st.dev, ino: st.ino }; }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  } };
await withNamedLock('game', 'drill.lock.d', () => {}, { hooks });
report.left = fs.readFileSync(path.join(first, 'game', 'drill.lock.d', 'pid'), 'utf8') === String(process.pid);
process.chdir(second);
there = process.cwd(); // the real path (a temp directory can sit behind a symlink)
held = false;
const deadline = Date.now() + 10_000;
while (looked.length === 0 && Date.now() < deadline) await sleep(20);
await sleep(1500); // further turns of the timer, if any
report.looked = looked;
report.firstKept = fs.readFileSync(path.join(first, 'game', 'drill.lock.d', 'pid'), 'utf8') === String(process.pid);
report.otherKept = fs.readFileSync(path.join(second, 'game', 'drill.lock.d', 'pid'), 'utf8');
// Forgotten, not set aside: back in the first directory the same key is judged like any lock — this live process's.
process.chdir(first);
try { await withNamedLock('game', 'drill.lock.d', () => {}, { timeoutMs: 0 }); report.again = 'acquired'; }
catch (error) { report.again = 'failed ' + (error.code ?? error.message); }
process.stdout.write(JSON.stringify(report));`;

test('#369: a process that moves elsewhere after leaving a lock taken through a relative path leaves the lock now at that path alone; its own lock stays until it exits', async () => {
  const root = createOwnedTempDir('holdem-mutex-cwd');
  const first = path.join(root, 'first'), second = path.join(root, 'second');
  fs.mkdirSync(path.join(first, 'game'), { recursive: true });
  // Another lock at the same relative path under the second directory, owned by a process that is running (this one).
  fs.mkdirSync(path.join(second, 'game', 'drill.lock.d'), { recursive: true });
  fs.writeFileSync(path.join(second, 'game', 'drill.lock.d', 'pid'), String(process.pid));
  const child = registerOwnedProcess(spawn(process.execPath, ['--input-type=module', '-e', CWD_CHILD, first, second], { stdio: ['ignore', 'pipe', 'pipe'] }), 'cwd mover');
  let out = '', err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const code = await new Promise((resolve) => { child.on('close', resolve); });
  assert.equal(code, 0, err);
  assert.deepEqual(JSON.parse(out), {
    left: true,
    // One look of the timer, at the directory: not the one the child installed, so the record is forgotten.
    looked: [path.join('game', 'drill.lock.d')],
    firstKept: true,
    otherKept: String(process.pid),
    again: 'failed LOCKED',
  });
  // The child is gone: its lock is a dead owner's, which another process takes at once.
  assert.equal(await takeFromAnotherProcess(path.join(first, 'game'), 0), 'acquired');
  assert.equal(absent(path.join(first, 'game', 'drill.lock.d')), true);
});

// #369: the release's own directory after its pid file went missing — removed from outside the protocol, or by a narrow
// race of cooperating processes. The directory left at the path is no longer told apart from another acquirer's empty
// one. The foreground release leaves it, as the timer always did: it goes stale
// like any empty lock directory (6 s after its last change), and the critical section's outcome stands.
test('#369: a pid file gone when the release looks, or when it removes it, leaves the directory to go stale', async (t) => {
  if (skipOnWin32(t, 'the pid file is removed by hand while the lock is held')) return;
  // Each case removes the pid file at one point of the release and counts that the release got there.
  const cases = [
    ['missing at the first look', (dir, at) => ({ section: () => { fs.unlinkSync(path.join(dir, 'pid')); at.push('section'); } })],
    ['gone at the removal itself', (dir, at) => ({ hooks: { unlinkPid(file) { fs.unlinkSync(file); at.push('unlink'); fs.unlinkSync(file); } } })],
    ['gone with a refusal, missing at the retry', (dir, at) => ({ hooks: { platform: 'win32',
      unlinkPid(file) { fs.unlinkSync(file); at.push('refused'); throw coded('EBUSY'); },
      identity(file) { const id = identityOf(file); if (!id && path.basename(file) === 'pid') at.push('looked: gone'); return id; } } })],
    ['gone between the retry\'s look and its read', (dir, at) => ({ hooks: { platform: 'win32',
      unlinkPid() { at.push('refused'); throw coded('EBUSY'); },
      readPid(file) { fs.unlinkSync(file); at.push('read'); return fs.readFileSync(file, 'utf8'); } } })],
  ];
  const expected = { 'missing at the first look': ['section'], 'gone at the removal itself': ['unlink'],
    'gone with a refusal, missing at the retry': ['refused', 'looked: gone'], 'gone between the retry\'s look and its read': ['refused', 'read'] };
  for (const [label, make] of cases) {
    const root = createOwnedTempDir('holdem-mutex-pid-gone');
    const dir = path.join(root, NAME);
    const at = [];
    const { section, hooks } = make(dir, at);
    assert.equal(await withNamedLock(root, NAME, () => { section?.(); return 'done'; }, { hooks }), 'done', label);
    assert.deepEqual(at, expected[label], label);
    assert.deepEqual([absent(dir), fs.readdirSync(dir)], [false, []], label);
    // Young and without an owner: no process takes it before it is stale...
    assert.equal(await takeFromAnotherProcess(root, 0), 'failed LOCKED', label);
    // ...and once it is (6 s after its last change), the next acquire reclaims it.
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(dir, old, old);
    assert.equal(await takeFromAnotherProcess(root, 0), 'acquired', label);
    assert.equal(absent(dir), true, label);
  }
  // The control: a pid file this release removes itself takes its directory with it, at once.
  const root = createOwnedTempDir('holdem-mutex-pid-gone');
  assert.equal(await withNamedLock(root, NAME, () => 'done'), 'done');
  assert.equal(absent(path.join(root, NAME)), true);
});

// What this process gets when it asks for the lock once more, without waiting.
async function takeFromThisProcess(root, hooks) {
  try { await withNamedLock(root, NAME, () => {}, { hooks, timeoutMs: 0 }); return 'acquired'; }
  catch (error) { return `failed ${error.code ?? error.message}`; }
}

// #369 (1), disposition: another spelling of a left lock is not taken back — a relative and an absolute spelling of the
// same lock included; the spelling it was left through takes it back. In a child whose working directory is the
// fixture's parent, so the relative spelling is truly relative.
const SPELLING_CHILD = `
import fs from 'node:fs';
import path from 'node:path';
import { withNamedLock } from ${JSON.stringify(STATE_HREF)};
const [relative, name] = process.argv.slice(1);
if (path.isAbsolute(relative)) throw new Error('the relative spelling is absolute: ' + relative);
const absolute = path.join(process.cwd(), relative);
let held = true;
const hooks = { platform: 'win32', unlinkPid(file) { if (held) throw Object.assign(new Error('unlink refused (EBUSY)'), { code: 'EBUSY' }); fs.unlinkSync(file); } };
const take = async (dir) => {
  try { return await withNamedLock(dir, name, () => { held = false; return 'back'; }, { hooks, timeoutMs: 0 }); }
  catch (error) { return 'failed ' + (error.code ?? error.message); }
};
await withNamedLock(relative, name, () => {}, { hooks });
const asAbsolute = await take(absolute);
const asRelative = await take(relative);
process.stdout.write(JSON.stringify([asAbsolute, asRelative, fs.existsSync(path.join(absolute, name))]));`;

test('#369: a lock left through a relative path is not taken back through its absolute spelling, and is through the relative one', async () => {
  const root = createOwnedTempDir('holdem-mutex-release');
  const child = registerOwnedProcess(spawn(process.execPath, ['--input-type=module', '-e', SPELLING_CHILD, path.basename(root), NAME],
    { cwd: path.dirname(root), stdio: ['ignore', 'pipe', 'pipe'] }), 'spelling child');
  let out = '', err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const code = await new Promise((resolve) => { child.on('close', resolve); });
  assert.equal(code, 0, err);
  assert.deepEqual(JSON.parse(out), ['failed LOCKED', 'back', false]);
});

// #369: a lock this process installs ends the record of a lock left under another key whose directory reads as the new
// one's — the file system handed the number out again, or reports one it cannot map (ReFS: -1). Otherwise the left
// record, reached through a real alias of the new lock's path, could be taken back while the new lock is held, or its
// timer could remove the new lock's pid file. Separate trials for each: a take-back consumes the record when it
// succeeds, so it cannot also test the timer.
test('#369: a new lock that reads as the left one ends the left record: neither a take-back nor the timer reaches the new lock', async (t) => {
  if (skipOnWin32(t, 'the left lock is moved away by hand and taken again through a symbolic link')) return;
  const tmpFile = /\.tmp(?:[\\/]pid)?$/;
  for (const trial of ['take-back', 'timer']) {
    for (const ids of ['reused', 'unmapped']) {
      const label = `${trial}, ${ids}`;
      const root = createOwnedTempDir('holdem-mutex-release');
      const dir = path.join(root, NAME);
      const alias = path.join(createOwnedTempDir('holdem-mutex-alias'), 'root');
      fs.symlinkSync(root, alias, 'dir');
      // A witness left for later, under its own identities, whose refused attempts count the timer's turns.
      const witness = heldUnlink();
      await withNamedLock(root, 'witness.lock.d', () => {}, { hooks: witness.hooks });
      const unlink = heldUnlink();
      // reused: the new lock's directory and pid file read as the left one's. unmapped: everything at this lock name
      // reads as {dev, -1} from the start.
      let reuse = null;
      let installs = -1; // counted from the new lock's install on
      unlink.hooks.identity = (file) => {
        const real = identityOf(file);
        if (!real || !(file.startsWith(dir) || file.startsWith(path.join(alias, NAME)))) return real;
        if (ids === 'reused' && !reuse) return real;
        if (installs >= 0 && tmpFile.test(file)) installs += 1;
        if (ids === 'unmapped') return { dev: real.dev, ino: -1n };
        return path.basename(file) === 'pid' ? reuse.pid : reuse.dir;
      };
      await withNamedLock(root, NAME, () => {}, { hooks: unlink.hooks });
      assert.deepEqual([unlink.refused > 0, fs.readFileSync(path.join(dir, 'pid'), 'utf8')], [true, String(process.pid)], `${label}: not left`);
      // The left lock goes (moved away by hand, kept so no number of it is handed out again by accident) and, in the
      // same breath, this process takes the lock again through the link.
      if (ids === 'reused') reuse = { dir: identityOf(dir), pid: identityOf(path.join(dir, 'pid')) };
      fs.renameSync(dir, path.join(root, 'retired'));
      installs = 0;
      await withNamedLock(alias, NAME, async () => {
        assert.equal(installs, 2, `${label}: the install did not read its directory and pid file through the hook`);
        if (trial === 'take-back') {
          // Asked for under the left record's own key: no record to take back, so the lock is judged — it names this
          // live process, and is not entered twice.
          assert.equal(await takeFromThisProcess(root, unlink.hooks), 'failed LOCKED', label);
          unlink.held = false;
          return;
        }
        unlink.held = false;
        const turns = witness.refused;
        const deadline = performance.now() + 10_000;
        while (witness.refused < turns + 2) { assert.ok(performance.now() < deadline, `${label}: the timer did not turn`); await sleep(20); }
        assert.equal(fs.readFileSync(path.join(dir, 'pid'), 'utf8'), String(process.pid), `${label}: the left record's timer removed the new lock's pid file`);
        assert.deepEqual(unlink.files, [], label);
      }, { hooks: unlink.hooks, timeoutMs: 0 });
      witness.held = false;
    }
  }
});

// #369: the rule is the directory alone: a new lock at another path whose directory reads as the left one's (and whose
// pid file does not) ends the left record too. Asked for again under its own key, the left lock is then judged like
// any other — it names this live process — and is not taken back: the fail-closed cost of the rule, which keeps a
// lock whose directory number came back from being taken for this process's own.
test('#369: a new lock elsewhere whose directory reads as the left one\'s ends the left record, though its pid file reads otherwise', async () => {
  const root = createOwnedTempDir('holdem-mutex-release');
  const other = path.join(root, 'other.lock.d');
  const unlink = heldUnlink();
  let leftDir = null;
  unlink.hooks.identity = (file) => {
    const real = identityOf(file);
    if (!real || !leftDir || !file.startsWith(other) || path.basename(file) === 'pid') return real;
    return leftDir; // the new lock's temporary directory, then its directory
  };
  await withNamedLock(root, NAME, () => {}, { hooks: unlink.hooks });
  assert.equal(fs.readFileSync(path.join(root, NAME, 'pid'), 'utf8'), String(process.pid), 'not left');
  leftDir = identityOf(path.join(root, NAME));
  await withNamedLock(root, path.basename(other), async () => {
    assert.equal(await takeFromThisProcess(root, unlink.hooks), 'failed LOCKED');
    unlink.held = false;
  }, { hooks: unlink.hooks, timeoutMs: 0 });
  assert.equal(absent(other), true);
  assert.equal(fs.readFileSync(path.join(root, NAME, 'pid'), 'utf8'), String(process.pid), 'the left lock stays this process\'s');
});

// A hooks object whose identity is null (or absent) means the real identities, as ownLock has always read it.
test('#369: a short mutex given a null identity hook uses the real identities', async () => {
  const root = createOwnedTempDir('holdem-mutex-null-identity');
  assert.equal(await withNamedLock(root, NAME, () => fs.readFileSync(path.join(root, NAME, 'pid'), 'utf8'), { hooks: { identity: null } }), String(process.pid));
  assert.equal(absent(path.join(root, NAME)), true);
});

// The lifetime lock does not take the short mutex's seams: its install and its judgement see real identities and
// real reads — a fresh install, and the reclaim of a directory a dead reclaimer left holding only its aside (whose
// listing is a judging read of the short mutex). Its release takes no hooks.
test('#369: the lifetime lock does not call the short mutex\'s identity or judgement seams', async () => {
  const { acquireOwnedLock, releaseOwnedLock } = await import('../engine/state.js');
  const calls = [];
  const hooks = { identity: (file) => { calls.push(['identity', file]); return identityOf(file); }, judgeRead: (stage) => { calls.push(['judgeRead', stage]); } };
  releaseOwnedLock(acquireOwnedLock(createOwnedTempDir('holdem-mutex-owned'), 'owned.lock.d', { hooks }));
  const root = createOwnedTempDir('holdem-mutex-owned');
  const dir = path.join(root, 'owned.lock.d');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, `pid.reclaim.${DEAD_PID}.0123abcd`), String(DEAD_PID));
  const handle = acquireOwnedLock(root, 'owned.lock.d', { hooks });
  assert.deepEqual(fs.readdirSync(dir), ['pid'], 'the aside was swept and the lock installed');
  releaseOwnedLock(handle);
  assert.equal(absent(dir), true);
  assert.deepEqual(calls, []);
});

// #385: the release of a lock that was taken away while it was held, arriving after this process installed another
// lock at the same path. Installing that one needed the path empty, so the first lock's directory was gone from it by
// then: whatever its release finds there now is not its own, though the file system may have handed its identities out
// again (ext4 does) — here a hook reads them so.
test('#385: the late release of a lock taken away meanwhile leaves alone the lock this process installed at the path since, though both identities were handed out again', async (t) => {
  if (skipOnWin32(t, 'the first lock is removed by hand while it is held')) return;
  const root = createOwnedTempDir('holdem-mutex-generation');
  const dir = path.join(root, NAME);
  const pidFile = path.join(dir, 'pid');
  let first = null; // the first lock's directory and pid file, as the second's read while `first` is set
  // From its temporary name on: the second lock records the first's identities as its own, so a guard that compares
  // identities cannot tell the two apart — only which install is this process's current one can.
  const isTmp = (file) => path.dirname(file) === root && path.basename(file).startsWith(`${NAME}.`) && file.endsWith('.tmp');
  const ofDir = (file) => file === dir || isTmp(file);
  const ofPid = (file) => path.basename(file) === 'pid' && ofDir(path.dirname(file));
  const hooks = { identity: (file) => (first && ofDir(file) ? first.dir : first && ofPid(file) ? first.pid : identityOf(file)) };
  let letGo, second;
  await withNamedLock(root, NAME, async () => {
    first = { dir: identityOf(dir), pid: identityOf(pidFile) };
    fs.rmSync(dir, { recursive: true });
    // The same process takes the path again and holds it (its acquire runs before the call returns).
    second = withNamedLock(root, NAME, () => new Promise((resolve) => { letGo = resolve; }), { hooks });
    assert.equal(typeof letGo, 'function', 'the second lock was not entered');
  }, { hooks });
  // The first release is done; the second lock is still held: nothing of it may be gone.
  const kept = [absent(pidFile), absent(dir)];
  const other = await takeFromAnotherProcess(root, 0);
  // The second lock's record holds the identities read for it: they stay so through its own release.
  letGo();
  await second;
  first = null;
  assert.deepEqual(kept, [false, false], 'the late release removed the lock this process holds');
  assert.equal(other, 'failed LOCKED', 'another process took the lock this process holds');
  assert.equal(absent(dir), true, 'the second release did not remove its own lock');
});

// The same schedule with no hooks at all, as production callers pass none: the reused identities are what the file
// system's own stat reports (`fs.statSync`, the engine's default identity read), so the guard needs no test seam. It
// runs on this host's platform and with the platform stood in as Windows for both locks' acquires and releases (the
// guard is for every platform).
test('#385: with no hooks, the late release of a lock taken away meanwhile leaves alone the lock this process installed at the path since', async (t) => {
  if (skipOnWin32(t, 'the first lock is removed by hand while it is held')) return;
  for (const asWindows of [false, true]) {
    await t.test(asWindows ? 'the platform stood in as Windows' : 'this host\'s platform', (t) => lateReleaseSchedule(t, asWindows));
  }
});
async function lateReleaseSchedule(t, asWindows) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const standIn = (on) => { if (asWindows) Object.defineProperty(process, 'platform', on ? { ...platform, value: 'win32' } : platform); };
  t.after(() => { Object.defineProperty(process, 'platform', platform); });
  const root = createOwnedTempDir('holdem-mutex-generation');
  const dir = path.join(root, NAME);
  const pidFile = path.join(dir, 'pid');
  let first = null;
  const isTmp = (file) => path.dirname(file) === root && path.basename(file).startsWith(`${NAME}.`) && file.endsWith('.tmp');
  const ofDir = (file) => file === dir || isTmp(file);
  const ofPid = (file) => path.basename(file) === 'pid' && ofDir(path.dirname(file));
  const realStat = fs.statSync;
  t.mock.method(fs, 'statSync', function statReused(file, ...rest) {
    const st = realStat.call(this, file, ...rest);
    const name = path.resolve(String(file));
    const reused = first && (ofDir(name) ? first.dir : ofPid(name) ? first.pid : null);
    if (!reused) return st;
    const big = typeof st.dev === 'bigint';
    return Object.assign(Object.create(Object.getPrototypeOf(st)), st,
      { dev: big ? reused.dev : Number(reused.dev), ino: big ? reused.ino : Number(reused.ino) });
  });
  let letGo, second;
  standIn(true);
  await withNamedLock(root, NAME, async () => {
    const ids = { dir: identityOf(dir), pid: identityOf(pidFile) };
    first = ids;
    fs.rmSync(dir, { recursive: true });
    second = withNamedLock(root, NAME, () => new Promise((resolve) => { letGo = resolve; }));
    assert.equal(typeof letGo, 'function', 'the second lock was not entered');
    assert.deepEqual(identityOf(dir), ids.dir, 'the second lock\'s directory reads as the first\'s');
  });
  standIn(false);
  const kept = [absent(pidFile), absent(dir)];
  const other = await takeFromAnotherProcess(root, 0);
  standIn(true);
  letGo();
  await second;
  standIn(false);
  first = null;
  assert.deepEqual(kept, [false, false], 'the late release removed the lock this process holds');
  assert.equal(other, 'failed LOCKED', 'another process took the lock this process holds');
  assert.equal(absent(dir), true, 'the second release did not remove its own lock');
}

// The same with no hooks, the second lock's release left for later before the first's late release: Windows stood in,
// the second release's unlink of its pid file refused (`EBUSY`, by `fs.unlinkSync` itself) through its wait on the
// default clock, driven (`performance.now()`, `Atomics.wait`); the refusal lifts right after, before the first lock's
// late release. The path's current lock is then recorded only as left for later — and the late release still leaves it
// alone, though both identities read as the first lock's. The next acquire takes it back as it is (no rename into the
// path), and its release frees the path.
test('#385: with no hooks, the late release of a lock taken away meanwhile leaves alone the lock installed since and left for later', async (t) => {
  if (skipOnWin32(t, 'the first lock is removed by hand while it is held')) return;
  const root = createOwnedTempDir('holdem-mutex-generation');
  const dir = path.join(root, NAME);
  const pidFile = path.join(dir, 'pid');
  let first = null;
  const isTmp = (file) => path.dirname(file) === root && path.basename(file).startsWith(`${NAME}.`) && file.endsWith('.tmp');
  const ofDir = (file) => file === dir || isTmp(file);
  const ofPid = (file) => path.basename(file) === 'pid' && ofDir(path.dirname(file));
  const realStat = fs.statSync, realUnlink = fs.unlinkSync, realRename = fs.renameSync;
  t.mock.method(fs, 'statSync', function statReused(file, ...rest) {
    const st = realStat.call(this, file, ...rest);
    const name = path.resolve(String(file));
    const reused = first && (ofDir(name) ? first.dir : ofPid(name) ? first.pid : null);
    if (!reused) return st;
    const big = typeof st.dev === 'bigint';
    return Object.assign(Object.create(Object.getPrototypeOf(st)), st,
      { dev: big ? reused.dev : Number(reused.dev), ino: big ? reused.ino : Number(reused.ino) });
  });
  const busy = Object.assign(new Error('EBUSY: resource busy or locked, unlink'), { code: 'EBUSY', syscall: 'unlink' });
  let held = false, refused = 0, installs = 0, mono = 1_000_000;
  t.mock.method(fs, 'unlinkSync', function unlinkHeld(file, ...rest) {
    if (held && path.resolve(String(file)) === path.resolve(pidFile)) { refused += 1; throw busy; }
    return realUnlink.call(this, file, ...rest);
  });
  t.mock.method(fs, 'renameSync', function renameSeen(from, to, ...rest) {
    if (path.resolve(String(to)) === path.resolve(dir) && String(from).endsWith('.tmp')) installs += 1;
    return realRename.call(this, from, to, ...rest);
  });
  t.mock.method(performance, 'now', () => mono);
  t.mock.method(Atomics, 'wait', (array, index, value, ms) => { mono += ms; return 'timed-out'; });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => { Object.defineProperty(process, 'platform', platform); });
  let second, afterLate, back;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try {
    await withNamedLock(root, NAME, async () => {
      first = { dir: identityOf(dir), pid: identityOf(pidFile) };
      fs.rmSync(dir, { recursive: true });
      held = true;
      second = await withNamedLock(root, NAME, () => 'second');
      held = false;
    });
    afterLate = [(() => { try { return fs.readFileSync(pidFile, 'utf8'); } catch (error) { return error.code; } })(), refused > 1, installs];
    back = await withNamedLock(root, NAME, () => ['taken back', installs], { timeoutMs: 0 }).catch((error) => `failed ${error.code ?? error.message}`);
  } finally { Object.defineProperty(process, 'platform', platform); }
  first = null;
  t.mock.restoreAll();
  assert.deepEqual([second, afterLate, back, absent(pidFile), absent(dir)], ['second', [String(process.pid), true, 2], ['taken back', 2], true, true]);
});

// #385 (1), with no hooks at all, as production callers pass none: a take-back registers its install, so the release
// that follows it dismantles the lock. The platform is stood in as Windows around the lock calls. The release's unlink of
// its pid file is refused (`EBUSY`) by `fs.unlinkSync` itself, so that release leaves the lock for later (#362) after its
// wait — on the default clock, driven: `performance.now()` and the engine's synchronous sleep (`Atomics.wait`). The next
// acquire takes it back as it is: no install (every rename into the path is counted). Once the pid file can be
// unlinked, the take-back's own release frees the path.
test('#385: with no hooks, a lock this process left and took back is dismantled by the take-back\'s release', async (t) => {
  const root = createOwnedTempDir('holdem-mutex-generation');
  const dir = path.join(root, NAME);
  const pidFile = path.join(dir, 'pid');
  const busy = Object.assign(new Error('EBUSY: resource busy or locked, unlink'), { code: 'EBUSY', syscall: 'unlink' });
  let held = true, refused = 0, installs = 0, mono = 1_000_000;
  const realUnlink = fs.unlinkSync, realRename = fs.renameSync;
  t.mock.method(fs, 'unlinkSync', function unlinkHeld(file, ...rest) {
    if (held && path.resolve(String(file)) === path.resolve(pidFile)) { refused += 1; throw busy; }
    return realUnlink.call(this, file, ...rest);
  });
  t.mock.method(fs, 'renameSync', function renameSeen(from, to, ...rest) {
    if (path.resolve(String(to)) === path.resolve(dir) && String(from).endsWith('.tmp')) installs += 1;
    return realRename.call(this, from, to, ...rest);
  });
  t.mock.method(performance, 'now', () => mono);
  t.mock.method(Atomics, 'wait', (array, index, value, ms) => { mono += ms; return 'timed-out'; });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => { Object.defineProperty(process, 'platform', platform); });
  let first, left, back;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try {
    first = await withNamedLock(root, NAME, () => 'first');
    left = [fs.readFileSync(pidFile, 'utf8'), refused > 1, installs];
    back = await withNamedLock(root, NAME, () => { held = false; return ['taken back', installs]; }, { timeoutMs: 0 })
      .catch((error) => `failed ${error.code ?? error.message}`);
  } finally { Object.defineProperty(process, 'platform', platform); }
  t.mock.restoreAll();
  assert.deepEqual([first, left, back, absent(pidFile), absent(dir)], ['first', [String(process.pid), true, 1], ['taken back', 1], true, true]);
});

test('#385: the late release of a lock taken away meanwhile does not drop the record of the lock this process installed and left at the path since, whose directory reads as the first', async (t) => {
  if (skipOnWin32(t, 'the first lock is moved away by hand while it is held')) return;
  const root = createOwnedTempDir('holdem-mutex-generation');
  const dir = path.join(root, NAME);
  const pidFile = path.join(dir, 'pid');
  const unlink = heldUnlink();
  let first = null;
  // The second lock's directory, from its temporary name on, reads as the first's (its number handed out again); its
  // pid file keeps its own identity.
  const ofSecond = (file) => file === dir || (file.startsWith(`${dir}.`) && file.endsWith('.tmp'));
  unlink.hooks.identity = (file) => (first && ofSecond(file) ? first.dir : identityOf(file));
  await withNamedLock(root, NAME, async () => {
    first = { dir: identityOf(dir) };
    // Moved away, not removed: the first lock's pid file stays allocated, so the second's cannot be handed its number.
    fs.renameSync(dir, path.join(root, 'moved-away'));
    // The second lock's release is left for later: its pid file is held.
    assert.equal(await withNamedLock(root, NAME, () => 'second', { hooks: unlink.hooks }), 'second');
  });
  // The second lock is still there, and so is its record: this process takes it back at once, as it is (no install —
  // a lock removed by the late release would be installed afresh instead).
  assert.equal(fs.readFileSync(pidFile, 'utf8'), String(process.pid), 'the late release removed the second lock\'s pid file');
  let installs = 0;
  const back = await withNamedLock(root, NAME, () => { unlink.held = false; return 'taken back'; },
    { hooks: { ...unlink.hooks, beforeInstall: () => { installs += 1; } }, timeoutMs: 0 })
    .catch((error) => `failed ${error.code ?? error.message}`);
  assert.deepEqual([back, installs], ['taken back', 0], 'the record of the lock left at the path was dropped');
  first = null;
  assert.equal(absent(dir), true);
});

test('#385: the late release of a lock taken away meanwhile, which cannot look at the path, does not overwrite the record of the lock this process left there since', async (t) => {
  if (skipOnWin32(t, 'the first lock is moved away by hand while it is held')) return;
  const root = createOwnedTempDir('holdem-mutex-generation');
  const dir = path.join(root, NAME);
  const unlink = heldUnlink();
  let refuseLook = false;
  // The first lock's release looks at the path through this hook, and is refused while `refuseLook` is set.
  const firstHooks = { platform: 'win32', identity: (file) => { if (refuseLook && file === dir) throw coded('EBUSY'); return identityOf(file); } };
  await withNamedLock(root, NAME, async () => {
    fs.renameSync(dir, path.join(root, 'moved-away'));
    assert.equal(await withNamedLock(root, NAME, () => 'second', { hooks: unlink.hooks }), 'second');
    refuseLook = true;
  }, { hooks: firstHooks });
  refuseLook = false;
  let installs = 0;
  const back = await withNamedLock(root, NAME, () => { unlink.held = false; return 'taken back'; },
    { hooks: { ...unlink.hooks, beforeInstall: () => { installs += 1; } }, timeoutMs: 0 })
    .catch((error) => `failed ${error.code ?? error.message}`);
  assert.deepEqual([back, installs], ['taken back', 0], 'the record of the lock left at the path was overwritten');
  assert.equal(absent(dir), true);
});

// #385: a take-back is not an install. Two locks left for later whose directories read alike (a file system that hands
// out the same identity twice, as ReFS can): taking one back leaves the other's record, which is then taken back too.
// And both ways of installing register the lock as this process's current one at its path: its own release dismantles it.
test('#385: taking back one left lock leaves the record of another left lock whose directory reads alike; both installs register their lock', async () => {
  const root = createOwnedTempDir('holdem-mutex-generation');
  const unlink = heldUnlink();
  const alike = { dev: 1n, ino: 77n };
  const hooks = { ...unlink.hooks, identity: (file) => (identityOf(file) && path.basename(file) !== 'pid' ? alike : identityOf(file)) };
  // Both held at once, so neither install meets the other's record (an install ends a record that reads alike, #369 D2);
  // then both are left.
  assert.equal(await withNamedLock(root, 'a.lock.d', () => withNamedLock(root, 'b.lock.d', () => 'both', { hooks }), { hooks }), 'both');
  for (const name of ['a.lock.d', 'b.lock.d']) assert.equal(fs.readFileSync(path.join(root, name, 'pid'), 'utf8'), String(process.pid), `${name} not left`);
  unlink.held = false;
  for (const name of ['a.lock.d', 'b.lock.d']) {
    let installs = 0;
    const back = await withNamedLock(root, name, () => 'taken back', { hooks: { ...hooks, beforeInstall: () => { installs += 1; } }, timeoutMs: 0 })
      .catch((error) => `failed ${error.code ?? error.message}`);
    assert.deepEqual([back, installs], ['taken back', 0], name);
    assert.equal(absent(path.join(root, name)), true, `${name} was not dismantled by its release`);
  }
  // Installed on a free path, and installed after reclaiming a dead owner's lock: each release dismantles its own lock.
  deadLock(root);
  for (const how of ['after a reclaim', 'on a free path']) {
    assert.equal(await withNamedLock(root, NAME, ownPid(root), { timeoutMs: 3000 }), String(process.pid), how);
    assert.equal(absent(path.join(root, NAME)), true, `${how}: the release did not dismantle the lock`);
  }
});

// The same with no hooks, as production callers pass none: each release is left for later by its pid file's unlink
// refusing (`EBUSY`) on Windows (`process.platform` stood in around the critical sections), and the two directories
// read alike at `fs.statSync` itself. Each take-back is the lock as it was — no rename installs it — and its release
// dismantles it.
test('#385: with no hooks, taking back one left lock leaves the record of another left lock whose directory reads alike', async (t) => {
  const root = createOwnedTempDir('holdem-mutex-generation');
  const lockish = /^[ab]\.lock\.d(?:\.\d+\.[0-9a-f]{8}\.tmp)?$/;
  const inRoot = (file) => path.dirname(path.resolve(String(file))) === path.resolve(root);
  const realStat = fs.statSync, realUnlink = fs.unlinkSync, realRename = fs.renameSync;
  t.mock.method(fs, 'statSync', function statAlike(file, options, ...rest) {
    const st = realStat.call(this, file, options, ...rest);
    if (st && options?.bigint && inRoot(file) && lockish.test(path.basename(String(file)))) { st.dev = 1n; st.ino = 77n; }
    return st;
  });
  let held = true, refused = 0;
  t.mock.method(fs, 'unlinkSync', function unlinkHeld(file, ...rest) {
    if (held && path.basename(String(file)) === 'pid' && inRoot(path.dirname(String(file))) && lockish.test(path.basename(path.dirname(String(file))))) {
      refused += 1;
      throw coded('EBUSY');
    }
    return realUnlink.call(this, file, ...rest);
  });
  // Both held at once, so neither install meets the other's record; then both are left.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  let both;
  try { both = await withNamedLock(root, 'a.lock.d', () => withNamedLock(root, 'b.lock.d', () => 'both')); }
  finally { Object.defineProperty(process, 'platform', platform); }
  assert.deepEqual([both, refused > 1, ['a.lock.d', 'b.lock.d'].map((name) => fs.readFileSync(path.join(root, name, 'pid'), 'utf8'))],
    ['both', true, [String(process.pid), String(process.pid)]]);
  // The two directories read alike.
  assert.deepEqual(['a.lock.d', 'b.lock.d'].map((name) => { const st = fs.statSync(path.join(root, name), { bigint: true }); return [st.dev, st.ino]; }),
    [[1n, 77n], [1n, 77n]]);
  held = false;
  let installs = 0;
  t.mock.method(fs, 'renameSync', function renameSeen(from, to, ...rest) {
    if (String(from).endsWith('.tmp') && inRoot(to) && lockish.test(path.basename(String(to)))) installs += 1;
    return realRename.call(this, from, to, ...rest);
  });
  const outcomes = [];
  for (const name of ['a.lock.d', 'b.lock.d']) {
    installs = 0;
    const back = await withNamedLock(root, name, () => 'taken back', { timeoutMs: 0 }).catch((error) => `failed ${error.code ?? error.message}`);
    outcomes.push([name, back, installs, absent(path.join(root, name))]);
  }
  assert.deepEqual(outcomes, [['a.lock.d', 'taken back', 0, true], ['b.lock.d', 'taken back', 0, true]]);
});

// #385: a waiter's deadline is on the wall clock, which can be set back while it waits — and the wait is synchronous:
// the process's event loop is stopped all along. The wait also ends once `timeoutMs` has passed on a monotonic clock,
// taken with the deadline before anything else; a clock set forward still ends it early, as it always did. The first
// round that ends past either decides, as #368 has it. Both clocks move only through the test's waits (tracedAcquire);
// `wall` moves the wall clock after a wait, `judged` before a judging read, `swept` during the sweep before the first
// round.
const HOUR = 3_600_000;
function clockedAcquire(root, read, { timeoutMs = 300, wall = () => {}, judged = () => {}, swept = null, fn, onUnjudged } = {}) {
  let waits = 0;
  const sleep = (ms) => { read.reads.push(`wait ${ms}`); read.clock.now += ms; read.clock.mono += ms; wall(read.clock, ++waits); };
  const judgeRead = (at, dir) => { judged(read.clock, at); read.judgeRead(at, dir); };
  if (!swept) return tracedAcquire(root, read, { timeoutMs, fn, onUnjudged, hooks: { sleep, judgeRead } });
  // The sweep lists the lock's parent first thing: that first listing stands in for the moment.
  const realReaddir = fs.readdirSync;
  fs.readdirSync = function readdirWatched(...args) {
    fs.readdirSync = realReaddir;
    swept(read.clock);
    return realReaddir.apply(this, args);
  };
  try { return tracedAcquire(root, read, { timeoutMs, fn, onUnjudged, hooks: { sleep, judgeRead } }); } finally { fs.readdirSync = realReaddir; }
}
// Each clock step marks the clock, so a step that never ran (one the engine swallowed, say) fails the case.
const stepBack = (clock) => { clock.now -= HOUR; clock.steps = (clock.steps ?? 0) + 1; };
const stepForward = (clock) => { clock.now += HOUR; clock.steps = (clock.steps ?? 0) + 1; };
test('#385: a waiter on a live owner whose wall clock is set back ends at the monotonic cap; one set forward ends at once', async (t) => {
  const sleeper = registerOwnedProcess(spawnSleeper(30_000), 'mutex owner');
  t.after(() => { sleeper.kill(); });
  const cases = [
    // [label, options, rounds, steps]. 300 in waits of 20: the 16th round ends at the cap.
    ['set back within the third wait', { wall: (clock, waits) => { if (waits === 3) stepBack(clock); } }, 16, 1],
    ['set forward within the third wait', { wall: (clock, waits) => { if (waits === 3) stepForward(clock); } }, 4, 1],
    ['set back during the sweep, before the first round', { swept: stepBack }, 16, 1],
    ['set back within the first round', { judged: (clock, at) => { if (at === 'present' && !clock.steps) stepBack(clock); } }, 16, 1],
    ['set back to the same reading at every wait', { judged: (clock) => { clock.base ??= clock.now; }, wall: (clock) => { clock.now = clock.base; clock.steps = (clock.steps ?? 0) + 1; } }, 16, 15],
    ['set back, trying once', { timeoutMs: 0, swept: stepBack }, 1, 1],
    // The cap is taken before the sweep: monotonic time spent sweeping counts. (300 − 100) in waits of 20: 11 rounds.
    ['monotonic time spent in the sweep, the wall clock set back', { swept: (clock) => { clock.mono += 100; stepBack(clock); } }, 11, 1],
    // A wait that ends past the cap, not on it: the round after it is the last. 60 + 250 > 300 after the third wait.
    ['one wait overshoots the cap, the wall clock set back', { wall: (clock, waits) => { if (waits === 3) { clock.mono += 250; stepBack(clock); } } }, 4, 1],
  ];
  // Every case runs, then all are compared at once: a first failure does not hide the controls.
  const seen = [], wanted = [];
  for (const [label, options, rounds, steps] of cases) {
    const root = createOwnedTempDir('holdem-mutex-clock');
    fs.mkdirSync(path.join(root, NAME));
    fs.writeFileSync(path.join(root, NAME, 'pid'), String(sleeper.pid));
    const read = refusedRead('none');
    let outcome, changes;
    try {
      let attempt;
      [attempt, changes] = clockedAcquire(root, read, options);
      outcome = await attempt.then(() => 'entered', (error) => error.code ?? error.message);
    } catch (error) { outcome = `threw ${error.message}`; changes = null; }
    const roundsRead = read.reads.filter((entry) => entry === 'present').length;
    const exact = JSON.stringify(read.reads) === JSON.stringify(traceOf(...Array(roundsRead).fill(ROUND_TO.decided)));
    seen.push([label, outcome, roundsRead, exact, read.clock?.steps ?? 0, changes, fs.readFileSync(path.join(root, NAME, 'pid'), 'utf8')]);
    wanted.push([label, 'LOCKED', rounds, true, steps, [], String(sleeper.pid)]);
  }
  assert.deepEqual(seen, wanted);
});

const stepBackAtThirdWait = (clock, waits) => { if (waits === 3) stepBack(clock); };
test('#385: at the monotonic cap the last round decides as at the deadline — the refusal it met', async () => {
  const back = stepBackAtThirdWait;
  // Refused to the end: the error the last round's read threw, that very object — and told as such (onUnjudged, once),
  // as at the deadline: the cap, not the wall clock, ended this wait.
  const root = createOwnedTempDir('holdem-mutex-clock');
  deadLock(root);
  const refused = refusedRead('decided');
  const told = [];
  const [attempt, changes] = clockedAcquire(root, refused, { wall: back, onUnjudged: (error) => { told.push(error); } });
  await assert.rejects(attempt, (error) => { assert.strictEqual(error, refused.last); return true; });
  assert.deepEqual([refused.reads, refused.clock.steps, told.length, told[0] === refused.last],
    [traceOf(...Array(16).fill(ROUND_TO.decided)), 1, 1, true]);
  assert.deepEqual(changes, []);
});

// Passes on main too, where the waiter goes on past the cap and its 16th round takes the lock just the same: it guards
// the cap's last round against refusing a lock it could take.
test('#385: at the monotonic cap the last round decides as at the deadline — the lock it took', async () => {
  const back = stepBackAtThirdWait;
  // Refused through the 15th round only: the 16th, which ends at the cap, judges the dead owner's lock and takes it —
  // the section reads this process's pid in it.
  const second = createOwnedTempDir('holdem-mutex-clock');
  deadLock(second);
  const lastWorks = refusedRead('decided', 15);
  const [taken] = clockedAcquire(second, lastWorks, { wall: back, fn: ownPid(second) });
  assert.equal(await taken, String(process.pid));
  assert.deepEqual([lastWorks.reads, lastWorks.clock.steps], [traceOf(...Array(15).fill(ROUND_TO.decided), ROUND_TO.confirmed), 1]);
  assert.equal(absent(path.join(second, NAME)), true);
});

// And each ends at once, at its wall-clock deadline, when the clock is set forward instead: the deadline is in force
// beside the cap.
test('#385: every waiting wrapper ends at the monotonic cap with its wall clock set back', async (t) => {
  const sleeper = registerOwnedProcess(spawnSleeper(30_000), 'mutex owner');
  t.after(() => { sleeper.kill(); });
  const seen = [], wanted = [];
  for (const [wrapper, step, waitsWanted] of [['withMutation', stepBack, 15], ['runExclusive', stepBack, 15], ['withMutation', stepForward, 3], ['runExclusive', stepForward, 3]]) {
    const gameDir = createOwnedTempDir('holdem-mutex-clock');
    const dir = path.join(gameDir, '.mutex');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'pid'), String(sleeper.pid));
    const clock = { now: Date.now(), mono: 0 };
    let waits = 0;
    // A waiter that waits past the cap fails at once rather than spinning for the hour it was set back.
    const hooks = { sleep: (ms) => { if (++waits > 1000) throw new Error('waited past the monotonic cap'); clock.now += ms; clock.mono += ms; if (waits === 3) step(clock); }, monotonic: () => clock.mono };
    const call = wrapper === 'withMutation'
      ? () => withMutation(gameDir, () => { throw new Error('entered'); }, { hooks, timeoutMs: 300, retryMs: 20 })
      : () => runExclusive(gameDir, () => { throw new Error('entered'); }, { hooks, timeoutMs: 300, retryMs: 20 });
    let outcome;
    try { onClock(clock, call); outcome = 'returned'; } catch (error) { outcome = error.code ?? error.message; }
    // Set back: 16 rounds, 15 waits between them. Set forward within the third wait: the round after it is the last.
    // Each case runs; they are compared at once.
    seen.push([wrapper, step.name, outcome, waits, clock.steps, fs.readFileSync(path.join(dir, 'pid'), 'utf8')]);
    wanted.push([wrapper, step.name, 'LOCKED', waitsWanted, 1, String(sleeper.pid)]);
  }
  assert.deepEqual(seen, wanted);
});

// #385: with no hooks.monotonic the cap is on the process's own monotonic clock. A wall clock set back an hour within
// the first round leaves the deadline ahead; the real time that round took — more than the whole budget, spent by
// blocking this thread — ends the acquire there, without a wait. A clock that stands still, runs slow, or follows the
// wall clock would wait. The wall clock is the test's in every form the engine could read it (`Date.now()` and
// `new Date()`), and the engine is a fresh copy loaded once it is, so that a clock taken at load is the test's too.
test('#385: by default the cap is on the real monotonic clock: a wall clock set back does not stretch a budget already spent', async (t) => {
  const sleeper = registerOwnedProcess(spawnSleeper(30_000), 'mutex owner');
  t.after(() => { sleeper.kill(); });
  const root = createOwnedTempDir('holdem-mutex-clock');
  fs.mkdirSync(path.join(root, NAME));
  fs.writeFileSync(path.join(root, NAME, 'pid'), String(sleeper.pid));
  const RealDate = Date, realNow = Date.now;
  let back = 0, waits = 0;
  class SetBackDate extends RealDate {
    constructor(...args) { if (args.length === 0) super(realNow() - back); else super(...args); }
    static now() { return realNow() - back; }
  }
  const BUDGET_MS = 40, SPENT_MS = 120;
  const hooks = {
    judgeRead: (at) => {
      if (at !== 'present' || back !== 0) return;
      back = HOUR;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SPENT_MS);
    },
    sleep: () => { waits += 1; throw new Error('waited'); },
  };
  let outcome;
  globalThis.Date = SetBackDate;
  try {
    const engine = await import(`${STATE_HREF}?clock=${randomUUID()}`);
    outcome = await engine.withNamedLock(root, NAME, () => 'entered', { hooks, timeoutMs: BUDGET_MS })
      .then(() => 'entered', (error) => error.code ?? error.message);
  } finally { globalThis.Date = RealDate; }
  assert.deepEqual([outcome, waits, back, fs.readFileSync(path.join(root, NAME, 'pid'), 'utf8')], ['LOCKED', 0, HOUR, String(sleeper.pid)]);
});

// #385: the same, with no hooks at all, as production callers pass none: the cap needs no test seam to be in force, and
// it is the budget asked for. The process's monotonic clock (`performance.now()`, the default) is driven from outside:
// the first look at the lock's directory (`fs.statSync`) sets the wall clock back an hour and moves the monotonic clock
// on by exactly the budget, past it, or by less (one millisecond, or half of one on a clock read in fractions, as
// `performance.now()` is). The engine's wait between rounds (`Atomics.wait`, its synchronous sleep) is seen from outside
// and refused: at or past the budget the acquire ends without one, short of it it waits. Through each of the three waiting
// wrappers. The time can also be spent during the sweep of dead temporary directories that comes before the first
// round (its listing of the lock's parent, `fs.readdirSync`, moves the clocks instead). And with no options argument at
// all — as the production callers of the synchronous wrappers call them — the budget is the default one. And when the
// rounds' judging read is refused (Windows stood in; the owner's pid file refused at its open, `EBUSY`, `EPERM`), the
// cap ends the wait as the deadline would: that refusal is thrown and told once, with no wait. A wall clock set forward
// instead ends the wait at its deadline, with no hooks either.
test('#385: by default the cap is in force with no hooks: a wall clock set back does not stretch a budget already spent', async (t) => {
  const BUDGET_MS = 40;
  const DEFAULT_BUDGET_MS = 3000; // engine/state.js MUTEX_TIMEOUT_MS
  const rows = [
    // [label, the monotonic clock's start, the time spent, the outcome and the waits, { at: where it is spent, options }]
    ['the budget spent', 1_000_000, BUDGET_MS, ['LOCKED', 0]],
    ['one millisecond short of it', 1_000_000, BUDGET_MS - 1, ['waited', 1]],
    ['the budget spent, on a clock read in fractions', 1_000_000.75, BUDGET_MS, ['LOCKED', 0]],
    // The clock past the budget, not at it (a monotonic reading that jumps over it): with options and with none.
    ['the budget overshot by a millisecond', 1_000_000, BUDGET_MS + 1, ['LOCKED', 0]],
    ['the budget overshot by half a millisecond, on a clock read in fractions', 1_000_000.75, BUDGET_MS + 0.5, ['LOCKED', 0]],
    ['no options argument: the default budget overshot by a millisecond', 1_000_000, DEFAULT_BUDGET_MS + 1, ['LOCKED', 0], { options: false }],
    ['half a millisecond short of it, on a clock read in fractions', 1_000_000.75, BUDGET_MS - 0.5, ['waited', 1]],
    ['half a millisecond short of it, from a quarter of a millisecond', 1_000_000.25, BUDGET_MS - 0.5, ['waited', 1]],
    ['the budget spent during the sweep', 1_000_000, BUDGET_MS, ['LOCKED', 0], { at: 'sweep' }],
    ['no options argument: the default budget spent', 1_000_000, DEFAULT_BUDGET_MS, ['LOCKED', 0], { options: false }],
    ['no options argument: one millisecond short of the default budget', 1_000_000, DEFAULT_BUDGET_MS - 1, ['waited', 1], { options: false }],
    ['no options argument: half a millisecond short of the default budget, on a clock read in fractions', 1_000_000.75, DEFAULT_BUDGET_MS - 0.5, ['waited', 1], { options: false }],
    // The clock reading just below the budget (the largest double short of it), from a clock read in fractions: with
    // options and with none.
    ['the clock just below the budget, from a clock read in fractions', 1_000_000.75, below(1_000_000.75 + BUDGET_MS) - 1_000_000.75, ['waited', 1]],
    ['no options argument: the clock just below the default budget, from a clock read in fractions', 1_000_000.75,
      below(1_000_000.75 + DEFAULT_BUDGET_MS) - 1_000_000.75, ['waited', 1], { options: false }],
    ['the pid file refused (EBUSY), the budget spent', 1_000_000, BUDGET_MS, ['EBUSY', 0], { refused: 'EBUSY' }],
    ['the pid file refused (EPERM), the budget spent', 1_000_000, BUDGET_MS, ['EPERM', 0], { refused: 'EPERM' }],
    ['the pid file refused (EBUSY), one millisecond short of the budget', 1_000_000, BUDGET_MS - 1, ['waited', 1], { refused: 'EBUSY' }],
    ['the pid file refused (EPERM), one millisecond short of the budget', 1_000_000, BUDGET_MS - 1, ['waited', 1], { refused: 'EPERM' }],
    // The same with no observer passed, as an ordinary caller passes none: the refusal itself, at once.
    ['the pid file refused (EBUSY), the budget spent, no observer', 1_000_000, BUDGET_MS, ['EBUSY', 0], { refused: 'EBUSY', observer: false }],
    ['the pid file refused (EPERM), the budget spent, no observer', 1_000_000, BUDGET_MS, ['EPERM', 0], { refused: 'EPERM', observer: false }],
    // The wall clock set forward an hour at the first look instead, the monotonic clock not moved: the deadline ends the
    // wait at once, with options and with none.
    ['the wall clock set forward, the budget not spent', 1_000_000, 0, ['LOCKED', 0], { forward: true }],
    ['no options argument: the wall clock set forward', 1_000_000, 0, ['LOCKED', 0], { forward: true, options: false }],
    // The owner dies during the wait that reaches the cap, its record left as it was (from the wait on, the liveness
    // lookup of its pid, `process.kill(pid, 0)`, answers ESRCH, as for a process that has exited): the round at the cap
    // still judges and reclaims it, and enters holding the lock — its section reads this process's own record — with
    // options and with none.
    ['the owner dies in the wait that reaches the cap', 1_000_000, 0, ['entered', 1], { dies: true }],
    ['no options argument: the owner dies in the wait that reaches the default cap', 1_000_000, 0, ['entered', 1], { dies: true, options: false }],
  ];
  // `args`: the options argument, or none at all. `section`: what the critical section does (it reads the lock's record).
  const entries = [
    ['withNamedLock', NAME, (engine, root, args, section) => engine.withNamedLock(root, NAME, section, ...args)],
    // withMutation saves the state its section returns: one with a version to count up.
    ['withMutation', '.mutex', (engine, root, args, section) => engine.withMutation(root, () => { section(); return { state: { stateVersion: 0 } }; }, ...args)],
    ['runExclusive', '.mutex', (engine, root, args, section) => engine.runExclusive(root, section, ...args)],
  ];
  for (const [[entry, name, call], [label, start, spent, expected, { at = 'look', options = true, refused = null, forward = false, observer = true, dies = false } = {}]] of entries.flatMap((e) => rows.map((r) => [e, r]))) {
    await t.test(`${entry}: ${label}`, async (t) => {
      const sleeper = registerOwnedProcess(spawnSleeper(30_000), 'mutex owner');
      t.after(() => { sleeper.kill(); });
      const root = createOwnedTempDir('holdem-mutex-clock');
      const dir = path.join(root, name);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'pid'), String(sleeper.pid));
      const RealDate = Date, realNow = Date.now, realStat = fs.statSync, realReaddir = fs.readdirSync, realOpen = fs.openSync;
      let back = 0, waits = 0, mono = start, dead = false;
      let refusal = null, thrown = null;
      const told = [], inside = [];
      const section = () => {
        inside.push(fs.existsSync(path.join(dir, 'pid')) ? fs.readFileSync(path.join(dir, 'pid'), 'utf8') : null);
        return 'entered';
      };
      const spend = () => { if (back === 0) { back = forward ? -HOUR : HOUR; mono += spent; } };
      class SetBackDate extends RealDate {
        constructor(...args) { if (args.length === 0) super(realNow() - back); else super(...args); }
        static now() { return realNow() - back; }
      }
      let outcome;
      globalThis.Date = SetBackDate;
      try {
        const engine = await import(`${STATE_HREF}?clock=${randomUUID()}`);
        const stat = t.mock.method(fs, 'statSync', function statSeen(file, ...rest) {
          if (at === 'look' && path.resolve(String(file)) === path.resolve(dir)) spend();
          return realStat.call(this, file, ...rest);
        });
        const listing = t.mock.method(fs, 'readdirSync', function readdirSeen(file, ...rest) {
          if (at === 'sweep' && path.resolve(String(file)) === path.resolve(root)) spend();
          return realReaddir.call(this, file, ...rest);
        });
        const opened = refused ? t.mock.method(fs, 'openSync', function openSeen(file, ...rest) {
          if (typeof file === 'string' && path.resolve(file) === path.resolve(path.join(dir, 'pid'))) {
            refusal = Object.assign(new Error(`${refused}: refused`), { code: refused, syscall: 'open' });
            throw refusal;
          }
          return realOpen.call(this, file, ...rest);
        }) : null;
        const clock = t.mock.method(performance, 'now', () => mono);
        const wait = t.mock.method(Atomics, 'wait', function waitSeen() {
          waits += 1;
          if (!dies) throw new Error('waited');
          dead = true;
          mono = start + (options ? BUDGET_MS : DEFAULT_BUDGET_MS);
          return 'timed-out';
        });
        const realKill = process.kill;
        const liveness = t.mock.method(process, 'kill', function killSeen(pid, signal, ...rest) {
          if (dead && Number(pid) === sleeper.pid && signal === 0) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH', errno: -3, syscall: 'kill' });
          return realKill.call(this, pid, signal, ...rest);
        });
        const platform = Object.getOwnPropertyDescriptor(process, 'platform');
        if (refused) Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
        try {
          const passed = refused && observer ? [{ timeoutMs: BUDGET_MS, onUnjudged: (e) => { told.push(e); } }] : options ? [{ timeoutMs: BUDGET_MS }] : [];
          // The synchronous wrappers throw where they are called; each outcome is read the same way.
          outcome = await Promise.resolve().then(() => call(engine, root, passed, section))
            .then(() => 'entered', (error) => { thrown = error; return error.code ?? error.message; });
        } finally {
          Object.defineProperty(process, 'platform', platform);
          liveness.mock.restore();
          wait.mock.restore();
          clock.mock.restore();
          opened?.mock.restore();
          listing.mock.restore();
          stat.mock.restore();
        }
      } finally { globalThis.Date = RealDate; }
      // A refusal at the cap is thrown as that very object, told once to an observer passed; none is told otherwise.
      const toldRight = refused && expected[0] === refused
        ? thrown === refusal && told.length === (observer ? 1 : 0) && (!observer || told[0] === refusal) : told.length === 0;
      const record = fs.existsSync(path.join(dir, 'pid')) ? fs.readFileSync(path.join(dir, 'pid'), 'utf8') : null;
      // A section that ran held the lock: the record it read is this process's own.
      assert.deepEqual([outcome, waits, back, toldRight, record, inside],
        [...expected, forward ? -HOUR : HOUR, true, dies ? null : String(sleeper.pid), expected[0] === 'entered' ? [String(process.pid)] : []]);
    });
  }
});

// #385 (6), a stated cost of the cap (design §6): a lock directory with no pid file — one a release left empty (D4) reads
// the same — is judged by its age on the wall clock (main's 6 s rule). Set back an hour, the clock makes one a minute
// old look young again. The waiter does not wait that out: with no hooks it ends LOCKED at its monotonic cap
// (`performance.now()`, moved by its wait), nothing removed; a later acquisition, the clock as it was, reads the age
// again and takes the lock.
test('#385: a lock with no pid file that a wall clock set back makes look young ends the wait at the cap; a later acquisition takes it', async (t) => {
  const BUDGET_MS = 40;
  for (const options of [true, false]) {
    await t.test(options ? 'with options' : 'no options argument', async (t) => {
      const budget = options ? BUDGET_MS : 3000; // engine/state.js MUTEX_TIMEOUT_MS
      const root = createOwnedTempDir('holdem-mutex-young');
      const dir = path.join(root, NAME);
      fs.mkdirSync(dir);
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(dir, old, old);
      const RealDate = Date, realNow = Date.now;
      class SetBackDate extends RealDate {
        constructor(...args) { if (args.length === 0) super(realNow() - HOUR); else super(...args); }
        static now() { return realNow() - HOUR; }
      }
      let mono = 1_000_000, waits = 0, outcome;
      globalThis.Date = SetBackDate;
      try {
        const engine = await import(`${STATE_HREF}?young=${randomUUID()}`);
        const clock = t.mock.method(performance, 'now', () => mono);
        const wait = t.mock.method(Atomics, 'wait', () => { waits += 1; mono += budget; return 'timed-out'; });
        try {
          outcome = await engine.withNamedLock(root, NAME, () => 'entered', ...(options ? [{ timeoutMs: BUDGET_MS }] : []))
            .then((value) => value, (error) => error.code ?? error.message);
        } finally {
          wait.mock.restore();
          clock.mock.restore();
        }
      } finally { globalThis.Date = RealDate; }
      const kept = fs.existsSync(dir) ? fs.readdirSync(dir) : null;
      const later = await withNamedLock(root, NAME, () => 'entered', { timeoutMs: 0 }).catch((error) => `failed ${error.code}`);
      assert.deepEqual([outcome, waits, kept, later, fs.existsSync(dir)], ['LOCKED', 1, [], 'entered', false]);
    });
  }
});

// A wait that ends: what the promise settles to, or an error once `ms` have passed.
function within(promise, ms, what) {
  let timer;
  const late = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(`${what}: not within ${ms} ms`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// #368 on Windows, for real: PowerShell opens a dead owner's pid file without sharing reads (as a scanner might) and
// says so (or, if it cannot open it, exits 2 without saying so); once `go` exists it holds the file HOLD_MS more, then
// lets go and exits on its own. If its own stopwatch, started before it says `held`, passes GATE_MS before a poll sees
// `go`, it lets go and exits 3: a bound on the holder's life should the test never write `go`, not something the test
// asserts about time (a `go` seen late is still seen). The waiter is this process (the
// acquire is synchronous, so nothing here needs to run while it waits). The lock code's own refused opens of the pid
// file are recorded by wrapping fs.openSync, and the waiting attempt's first one writes `go`: the countdown starts
// only once the refusal the test is about has been met, so neither the holder's registration (a synchronous identity
// probe on Windows, another PowerShell, that can take seconds) nor a pause of this process can use up the hold first.
// The waiting attempt's budget (WAIT_MS) covers the hold with room for a pause of this process within it. A
// `judgeRead` hook that only records lets the test see the rounds: each starts with a `present` read, and the pid file
// is opened only within a `decided` or `confirmed` read.
test('#368 Windows: a waiter refused a dead owner\'s pid file by a program holding it without sharing reads waits and reclaims the lock once it is let go; one that tries once fails EBUSY', async (t) => {
  if (process.platform !== 'win32') { t.skip('Windows sharing modes'); return; }
  const root = createOwnedTempDir('holdem-mutex-read-refused');
  deadLock(root);
  const dir = path.join(root, NAME);
  const pidFile = path.join(dir, 'pid');
  const go = path.join(root, 'go');
  const HOLD_MS = 2000;
  const GATE_MS = 60_000;
  const WAIT_MS = 30_000;
  const quoted = (file) => file.replace(/'/g, "''");
  const script = `try { $f = [System.IO.File]::Open('${quoted(pidFile)}', 'Open', 'Read', 'None') } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 2 }; `
    + `$gate = [System.Diagnostics.Stopwatch]::StartNew(); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); `
    + `while (-not (Test-Path -LiteralPath '${quoted(go)}')) { if ($gate.ElapsedMilliseconds -ge ${GATE_MS}) { $f.Close(); exit 3 }; Start-Sleep -Milliseconds 20 }; `
    + `Start-Sleep -Milliseconds ${HOLD_MS}; $f.Close(); [Console]::Out.WriteLine('closed')`;
  const holder = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  // Listen before anything can fail: a launch that fails reports `error` (and no pid).
  let out = '', err = '', launchError = null;
  const closed = new Promise((resolve) => { holder.on('close', (code) => resolve(code)); });
  const held = new Promise((resolve, reject) => {
    holder.on('error', (error) => { launchError = error; reject(error); });
    // A launch that fails for want of descriptors (EMFILE) has no output streams; its `error` is what the test reports.
    holder.stdout?.on('data', (chunk) => { out += chunk; if (out.includes('held')) resolve(); });
    holder.stderr?.on('data', (chunk) => { err += chunk; });
    closed.then((code) => reject(launchError ?? new Error(`the holder ended (${code}) before it held the pid file: ${out.trim()} ${err}`)));
  });
  held.catch(() => {}); // awaited below
  if (holder.pid) registerOwnedProcess(holder, 'pid file holder');
  try {
    await within(held, 30_000, 'the holder to hold the pid file');
    // The premise: Node's own open of the file is refused with EBUSY while the program holds it.
    assert.throws(() => fs.readFileSync(pidFile), { code: 'EBUSY' });
    const refusals = [];
    const events = []; // judging reads (by stage) and refused opens of the pid file, in order
    const hooks = { judgeRead: (stage) => { events.push(stage); } };
    let waiting = false, started = false;
    const open = fs.openSync;
    fs.openSync = (file, ...rest) => {
      try { return open(file, ...rest); }
      catch (error) {
        if (error.code === 'EBUSY' && path.resolve(String(file)) === path.resolve(pidFile)) {
          refusals.push(error);
          events.push('refused');
          if (waiting && !started) { started = true; fs.closeSync(open(go, 'w')); } // the holder's countdown starts now
        }
        throw error;
      }
    };
    let once, waited, refusedOnce, onceEvents, waitEvents, entries = 0;
    try {
      // Trying once: it must fail with the refusal it met, without entering.
      once = await withNamedLock(root, NAME, () => { entries += 1; throw new Error('entered without the lock'); }, { timeoutMs: 0, retryMs: 20, hooks })
        .then(() => 'returned', (error) => error);
      refusedOnce = refusals.length;
      onceEvents = events.splice(0);
      waiting = true;
      waited = await withNamedLock(root, NAME, ownPid(root), { timeoutMs: WAIT_MS, retryMs: 20, hooks }).catch((error) => `failed ${error.code ?? error.message}`);
      waitEvents = events.splice(0);
    } finally {
      fs.openSync = open;
    }
    const count = (seq, event) => seq.filter((e) => e === event).length;
    t.diagnostic(`node ${process.versions.node}: once ${once?.code ?? once?.message ?? once} (${onceEvents.join(' ')}); `
      + `waiting ${waited} after ${refusals.length - refusedOnce} refused opens in ${count(waitEvents, 'present')} rounds`);
    // Every refused open is a judging read of the pid file of its own (`decided` or `confirmed`, right before it).
    const ownReads = (seq) => seq.every((e, i) => e !== 'refused' || ['decided', 'confirmed'].includes(seq[i - 1]));
    // One round, one refused read: the read is not retried within the round.
    assert.deepEqual([count(onceEvents, 'present'), count(onceEvents, 'refused')], [1, 1], `the attempt that tries once: ${onceEvents.join(' ')}`);
    assert.ok(ownReads(onceEvents), `a refused open of the attempt that tries once was not a judging read of its own: ${onceEvents.join(' ')}`);
    // The lock is judged again in a new round after the first refusal.
    assert.ok(ownReads(waitEvents), 'a refused open of the waiting attempt was not a judging read of its own');
    assert.ok(waitEvents.indexOf('present', waitEvents.indexOf('refused')) > waitEvents.indexOf('refused'),
      'the waiting attempt did not start a new round after the refusal');
    assert.equal(entries, 0, 'the attempt that tries once entered its critical section');
    assert.equal(once?.code, 'EBUSY', 'the attempt that tries once did not fail EBUSY');
    assert.equal(once, refusals[refusedOnce - 1], 'the attempt that tries once did not fail with the refusal it met');
    assert.equal(waited, String(process.pid), 'the waiting attempt did not hold the lock it entered');
    assert.ok(refusals.length > refusedOnce, 'the waiting attempt never met the refusal');
    assert.equal(await within(closed, 30_000, 'the holder to exit'), 0, err);
    assert.equal(absent(dir), true);
  } finally {
    // Whatever failed, the holder does not outlive the test.
    if (holder.pid && holder.exitCode === null && holder.signalCode === null) holder.kill();
    await within(closed, 10_000, 'the holder to exit').catch(() => {});
  }
});

// #385 (2b): a reclaimer preempted after judging a dead owner can wake after another reclaimer finished and a new owner
// was handed the same pid — and, on a file system that hands numbers out again (ext4), the same directory and pid file
// numbers. Pinning and comparing the record then match the dead owner judged; only the pid's being alive tells them
// apart. The short mutex's reclaim asks once, after the pin matched, whether the pid of a valid one-line record is alive
// (hooks.alive stands in for that look): alive, it never unlinks that pid file — it takes its pin away and tries one
// non-recursive rmdir (main's first step, never a sweep), which decides. While the owner holds its pid file the rmdir
// fails and the reclaim backs off (LOCKED), the lock the owner's; an owner that let go while the pin was in place met it
// at its own rmdir, and its directory goes in the same round, as on main. Beside another reclaimer's pin the directory
// stays this round: a dead reclaimer's is cleared by the next round's waiter (main's #347 path), a live one's is left. The pid is dead when judged and alive only once the pin is in place
// (afterLink); the look happens with the pin there. A pin whose unlink is refused is tried once more by the
// best-effort cleanup, as a throw's pin is; refused again (Windows: another program holds the file without delete
// sharing), it is left. The directory is not tried, and the reclaim backs off: LOCKED, never that errno, whichever it
// is. Refused only once, the pin goes, and the owner's later release leaves nothing for a waiter to wait on.
test('#385: a reclaim whose pinned owner\'s pid is alive at the re-check never unlinks that pid file: it unpins and lets its rmdir decide', async (t) => {
  const listing = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : null);
  const record = (dir) => { try { return fs.readFileSync(path.join(dir, 'pid'), 'utf8'); } catch (error) { return error.code; } };
  const ownPin = new RegExp(`^pid\\.reclaim\\.${process.pid}\\.[0-9a-f]{8}$`);
  const otherPin = /^pid\.reclaim\.(\d+)\.[0-9a-f]{8}$/;
  const realRmdir = fs.rmdirSync, realUnlink = fs.unlinkSync;
  // Another reclaimer's pin on the same pid file: a second name for it, under that reclaimer's pid.
  const DEAD_RECLAIMER = DEAD_PID - 1;
  const pinOf = (root, reclaimer) => {
    const dir = path.join(root, NAME);
    fs.linkSync(path.join(dir, 'pid'), path.join(dir, `pid.reclaim.${reclaimer}.0badc0de`));
  };
  // `release`: the owner lets go while the pin is in place, right after the look — its own release, which unlinks
  // its pid file and then meets the pin at its rmdir. The reclaim's own steps are recorded up to its entry (its
  // release after the critical section is not compared), the owner's separately; an entered attempt says whose pid
  // the lock held inside it.
  // `byProcessTable`: no hooks.alive — the engine's own look at the process table (`process.kill(pid, 0)`) is what
  // answers, the owner's pid running only once the pin is in place: 'running' (the signal is allowed) or 'EPERM' (the
  // pid exists but this process may not signal it). `refusePin`: the unlink of this reclaim's pin fails with `code`,
  // `times` times (every time if not given).
  // `release: 'at the refusal'`: the owner lets go right when this reclaim's unpin is refused (between the refusal and
  // the cleanup's retry); `'at the first refusal'`: only at the first of them.
  // `budget`: the acquire's timeoutMs (0: one round); the wait between rounds is counted (`waited`), not slept.
  // Every install attempt is a step of its own ('install'): a reclaim that backs off makes none that round.
  // `rmdirRefusal`: this reclaim's rmdir of the lock directory throws that very error. A failed attempt's error is kept
  // (`lastError`).
  // `bare` (with `byProcessTable`, no budget): no hooks at all, as production callers pass none — the pin's link is seen
  // at `fs.linkSync`, and an install attempt at `fs.renameSync` from a temporary directory to the lock's path.
  let waited = 0, lastError = null, killThrown = null;
  const attempt = async (root, alive, { refusePin = null, release = false, byProcessTable = null, budget = 0, rmdirRefusal = null, bare = false } = {}) => {
    const dir = path.join(root, NAME);
    const asked = [], touched = [], owner = [];
    let linked = false, owning = false, atEntry = null, refusals = 0;
    const seen = (step) => (owning ? owner : touched).push(step);
    // The owner's own release: its pid file, then its rmdir, which meets a pin.
    const letGo = () => {
      owning = true;
      try {
        fs.unlinkSync(path.join(dir, 'pid'));
        try { fs.rmdirSync(dir); } catch (error) { if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error; }
      } finally { owning = false; }
    };
    const rmdir = t.mock.method(fs, 'rmdirSync', function rmdirSeen(file, ...rest) {
      if (path.resolve(String(file)) !== path.resolve(dir)) return realRmdir.call(this, file, ...rest);
      if (rmdirRefusal && !owning) { seen(`rmdir ${rmdirRefusal.code}`); throw rmdirRefusal; }
      try {
        const done = realRmdir.call(this, file, ...rest);
        seen('rmdir');
        return done;
      } catch (error) { seen(`rmdir ${error.code}`); throw error; }
    });
    const unlink = t.mock.method(fs, 'unlinkSync', function unlinkSeen(file, ...rest) {
      const name = path.basename(String(file));
      if (path.dirname(path.resolve(String(file))) === path.resolve(dir)) {
        if (name === 'pid') seen('unlink pid');
        else if (ownPin.test(name)) {
          if (refusePin && refusals < (refusePin.times ?? Infinity)) {
            refusals += 1;
            seen('pin refused');
            if (release === 'at the refusal' || (release === 'at the first refusal' && refusals === 1)) letGo();
            throw Object.assign(new Error(`${refusePin.code}: unlink refused`), { code: refusePin.code });
          }
          seen('unpin');
        } else if (otherPin.test(name)) seen(`sweep ${otherPin.exec(name)[1]}`);
      }
      return realUnlink.call(this, file, ...rest);
    });
    const realKill = process.kill;
    const kill = byProcessTable ? t.mock.method(process, 'kill', function killSeen(pid, signal, ...rest) {
      if (pid !== DEAD_PID || signal !== 0) return realKill.call(this, pid, signal, ...rest);
      if (linked) asked.push([pid, linked, listing(dir).length]);
      // As with hooks.alive: the owner lets go — and with 'pin gone' the pin is gone too — before this reclaim unpins.
      if ((release === true || release === 'pin gone') && linked) letGo();
      if (release === 'pin gone' && linked) realUnlink(path.join(dir, fs.readdirSync(dir).find((name) => ownPin.test(name))));
      if (alive && linked) {
        if (byProcessTable === 'EPERM' || byProcessTable === 'EIO') {
          killThrown = Object.assign(new Error(`kill ${byProcessTable}`), { code: byProcessTable, syscall: 'kill' });
          throw killThrown;
        }
        return true;
      }
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH', syscall: 'kill' });
    }) : null;
    waited = 0;
    const sleep = () => { waited += 1; };
    const beforeInstall = () => { seen('install'); };
    const realLink = fs.linkSync, realRename = fs.renameSync;
    const link = bare ? t.mock.method(fs, 'linkSync', function linkSeen(from, to, ...rest) {
      const done = realLink.call(this, from, to, ...rest);
      if (ownPin.test(path.basename(String(to)))) linked = true;
      return done;
    }) : null;
    const rename = bare ? t.mock.method(fs, 'renameSync', function renameSeen(from, to, ...rest) {
      if (path.resolve(String(to)) === path.resolve(dir) && String(from).endsWith('.tmp')) seen('install');
      return realRename.call(this, from, to, ...rest);
    }) : null;
    const hooks = bare ? undefined : byProcessTable ? { afterLink: () => { linked = true; }, sleep, beforeInstall } : {
      sleep,
      beforeInstall,
      afterLink: () => { linked = true; },
      alive: (pid) => {
        asked.push([pid, linked, listing(dir).length]);
        if ((release === true || release === 'pin gone') && linked) letGo();
        // The pin gone too (by whatever means) before this reclaim unpins: its unpin meets ENOENT.
        if (release === 'pin gone' && linked) realUnlink(path.join(dir, fs.readdirSync(dir).find((name) => ownPin.test(name))));
        return alive && linked;
      },
    };
    const inside = () => { atEntry = [...touched]; return `entered ${record(dir)}`; };
    try {
      return await withNamedLock(root, NAME, inside, { hooks, timeoutMs: budget })
        .then((value) => [value, asked, atEntry, owner], (error) => { lastError = error; return [`failed ${error.code ?? error.message}`, asked, touched, owner]; });
    } finally {
      rmdir.mock.restore();
      unlink.mock.restore();
      kill?.mock.restore();
      link?.mock.restore();
      rename?.mock.restore();
    }
  };
  const looked = [[DEAD_PID, true, 2]];
  const entered = `entered ${process.pid}`;
  // Each case is its own subtest, so that a failure in one does not hide the others.
  // (가) The owner lets go while the pin is in place: its directory goes in the same round, and this very acquire —
  // with no budget to wait — enters.
  await t.test('the owner lets go while the pin is in place', async () => {
    const root = createOwnedTempDir('holdem-mutex-recheck');
    deadLock(root);
    assert.deepEqual([await attempt(root, true, { release: true }), absent(path.join(root, NAME))],
      [[entered, looked, ['unpin', 'rmdir', 'install'], ['unlink pid', 'rmdir ENOTEMPTY']], true]);
  });
  // The same when the pin is gone by the time this reclaim unpins (its unlink answers ENOENT): that is the pin gone, not
  // a refused unpin — the directory goes, and this acquire enters in the same round.
  await t.test('the owner lets go and the pin is already gone at the unpin', async () => {
    const root = createOwnedTempDir('holdem-mutex-recheck');
    deadLock(root);
    assert.deepEqual([await attempt(root, true, { release: 'pin gone' }), absent(path.join(root, NAME))],
      [[entered, looked, ['unpin', 'rmdir', 'install'], ['unlink pid', 'rmdir ENOTEMPTY']], true]);
  });
  // The same with no hooks at all: the process table answers, the pin and the install are seen at the file system.
  await t.test('the owner lets go and the pin is already gone at the unpin, with no hooks', async () => {
    const root = createOwnedTempDir('holdem-mutex-recheck');
    deadLock(root);
    assert.deepEqual([await attempt(root, true, { release: 'pin gone', byProcessTable: 'running', bare: true }), absent(path.join(root, NAME))],
      [[entered, looked, ['unpin', 'rmdir', 'install'], ['unlink pid', 'rmdir ENOTEMPTY']], true]);
  });
  // (나) The owner keeps its lock: the rmdir after the unpin meets its pid file, and everything stays as it was. The
  // owner lets go later, by its own release, and an installer takes the free path.
  await t.test('the owner keeps its lock', async () => {
    const root = createOwnedTempDir('holdem-mutex-recheck');
    deadLock(root);
    const dir = path.join(root, NAME);
    const backedOff = await attempt(root, true);
    const left = [listing(dir), record(dir)];
    if (!absent(path.join(dir, 'pid'))) fs.unlinkSync(path.join(dir, 'pid'));
    if (!absent(dir)) fs.rmdirSync(dir);
    const installer = await withNamedLock(root, NAME, ownPid(root), { timeoutMs: 0 }).catch((error) => `failed ${error.code}`);
    assert.deepEqual([backedOff, left, installer, absent(dir)],
      [['failed LOCKED', looked, ['unpin', 'rmdir ENOTEMPTY'], []], [['pid'], String(DEAD_PID)], String(process.pid), true]);
  });
  // The same with no hooks.alive: the reclaim looks at the process table itself — a pid it may not signal (EPERM)
  // exists, and is alive as much as one it may.
  for (const [answer, name] of [['running', 'its pid running in the process table'], ['EPERM', 'its pid there but not this process\'s to signal']]) {
    await t.test(`the owner keeps its lock, ${name}`, async () => {
      const root = createOwnedTempDir('holdem-mutex-recheck');
      deadLock(root);
      const dir = path.join(root, NAME);
      const backedOff = await attempt(root, true, { byProcessTable: answer });
      const left = [listing(dir), record(dir)];
      if (!absent(path.join(dir, 'pid'))) fs.unlinkSync(path.join(dir, 'pid'));
      if (!absent(dir)) fs.rmdirSync(dir);
      assert.deepEqual([backedOff, left], [['failed LOCKED', looked, ['unpin', 'rmdir ENOTEMPTY'], []], [['pid'], String(DEAD_PID)]]);
    });
  }
  // With no hooks at all (production): the owner keeping its lock makes no install attempt after the failed rmdir; a
  // refused unpin, once or twice, backs off without the rmdir; an owner that let go at a refusal once leaves its
  // directory to the 6 s rule.
  await t.test('with no hooks: the owner keeps its lock', async () => {
    const root = createOwnedTempDir('holdem-mutex-recheck');
    deadLock(root);
    const dir = path.join(root, NAME);
    const backedOff = await attempt(root, true, { byProcessTable: 'running', bare: true });
    const left = [listing(dir), record(dir)];
    if (!absent(path.join(dir, 'pid'))) fs.unlinkSync(path.join(dir, 'pid'));
    if (!absent(dir)) fs.rmdirSync(dir);
    assert.deepEqual([backedOff, left], [['failed LOCKED', looked, ['unpin', 'rmdir ENOTEMPTY'], []], [['pid'], String(DEAD_PID)]]);
  });
  // The process table answering EPERM at the re-check (the pid exists; this process may not signal it) is alive, with no
  // hooks too: the same back-off, the pid file kept. Any other error from it leaves as itself, the pin gone, the pid
  // file kept.
  await t.test('with no hooks: the process table answers EPERM at the re-check', async () => {
    const root = createOwnedTempDir('holdem-mutex-recheck');
    deadLock(root);
    const dir = path.join(root, NAME);
    const backedOff = await attempt(root, true, { byProcessTable: 'EPERM', bare: true });
    const left = [listing(dir), record(dir)];
    if (!absent(path.join(dir, 'pid'))) fs.unlinkSync(path.join(dir, 'pid'));
    if (!absent(dir)) fs.rmdirSync(dir);
    assert.deepEqual([backedOff, left], [['failed LOCKED', looked, ['unpin', 'rmdir ENOTEMPTY'], []], [['pid'], String(DEAD_PID)]]);
  });
  await t.test('with no hooks: the process table fails another way at the re-check (EIO)', async () => {
    const root = createOwnedTempDir('holdem-mutex-recheck');
    deadLock(root);
    const dir = path.join(root, NAME);
    const thrown = await attempt(root, true, { byProcessTable: 'EIO', bare: true });
    const left = [listing(dir), record(dir), lastError === killThrown && killThrown !== null];
    if (!absent(path.join(dir, 'pid'))) fs.unlinkSync(path.join(dir, 'pid'));
    if (!absent(dir)) fs.rmdirSync(dir);
    // The error thrown is the very one the process table threw.
    assert.deepEqual([thrown, left], [['failed EIO', looked, ['unpin'], []], [['pid'], String(DEAD_PID), true]]);
  });
  // The same with the cleanup's unpin refused (`EBUSY`, `EPERM`, `EIO`): the error thrown is still the very one the
  // process table threw, after one unpin attempt; the pid file and the pin are left.
  for (const code of ['EBUSY', 'EPERM', 'EIO']) {
    await t.test(`with no hooks: the process table fails another way at the re-check (EIO), the cleanup's unpin refused (${code})`, async () => {
      const root = createOwnedTempDir('holdem-mutex-recheck');
      deadLock(root);
      const dir = path.join(root, NAME);
      const thrown = await attempt(root, true, { byProcessTable: 'EIO', bare: true, refusePin: { code } });
      const names = listing(dir) ?? [];
      const left = [names.filter((name) => name === 'pid' || ownPin.test(name)).length, names.length, record(dir), lastError === killThrown && killThrown !== null];
      for (const name of names) if (ownPin.test(name)) fs.unlinkSync(path.join(dir, name));
      assert.deepEqual([thrown, left], [['failed EIO', looked, ['pin refused'], []], [2, 2, String(DEAD_PID), true]]);
    });
  }
  // The unlink's refusal: a sharing violation, a pending deletion, or an I/O error — each one tried once more.
  for (const [code, times] of ['EBUSY', 'EPERM', 'EIO'].flatMap((code) => [[code, 1], [code, 2]])) {
    await t.test(`with no hooks: an unpin refused ${times === 1 ? 'once' : 'twice'} (${code})`, async () => {
      const root = createOwnedTempDir('holdem-mutex-recheck');
      deadLock(root);
      const dir = path.join(root, NAME);
      const backedOff = await attempt(root, true, { byProcessTable: 'running', bare: true, refusePin: { code, times } });
      const names = listing(dir) ?? [];
      const keptRecord = record(dir);
      for (const name of names) if (name !== 'pid') fs.unlinkSync(path.join(dir, name));
      assert.deepEqual([backedOff, names.filter((name) => ownPin.test(name)).length, keptRecord],
        [['failed LOCKED', looked, times === 1 ? ['pin refused', 'unpin'] : ['pin refused', 'pin refused'], []], times === 1 ? 0 : 1, String(DEAD_PID)]);
    });
  }
  // The owner lets go at the unpin's refusal, for each refusal the unpin can meet: the cleanup's unpin then succeeds, and
  // the reclaim still backs off — the empty directory left, a later waiter LOCKED.
  for (const code of ['EBUSY', 'EPERM', 'EIO']) {
    await t.test(`with no hooks: an unpin refused once (${code}) while the owner lets go`, async () => {
      const root = createOwnedTempDir('holdem-mutex-recheck');
      deadLock(root);
      const dir = path.join(root, NAME);
      const backedOff = await attempt(root, true, { byProcessTable: 'running', bare: true, refusePin: { code, times: 1 }, release: 'at the refusal' });
      const left = listing(dir);
      const later = await withNamedLock(root, NAME, ownPid(root), { timeoutMs: 0 }).catch((error) => `failed ${error.code}`);
      if (!absent(dir)) fs.rmdirSync(dir);
      assert.deepEqual([backedOff, left, later],
        [['failed LOCKED', looked, ['pin refused', 'unpin'], ['unlink pid', 'rmdir ENOTEMPTY']], [], 'failed LOCKED']);
    });
  }
  // The owner lets go at the first refusal and the cleanup's retry is refused too, for each refusal: the pin is left,
  // nothing else is tried — no rmdir, no install — and the reclaim backs off (`LOCKED`), not thrown.
  for (const code of ['EBUSY', 'EPERM', 'EIO']) {
    await t.test(`with no hooks: an unpin refused twice (${code}), the owner letting go at the first refusal`, async () => {
      const root = createOwnedTempDir('holdem-mutex-recheck');
      deadLock(root);
      const dir = path.join(root, NAME);
      const backedOff = await attempt(root, true, { byProcessTable: 'running', bare: true, refusePin: { code, times: 2 }, release: 'at the first refusal' });
      const names = listing(dir) ?? [];
      const keptRecord = record(dir);
      for (const name of names) fs.unlinkSync(path.join(dir, name));
      if (!absent(dir)) fs.rmdirSync(dir);
      assert.deepEqual([backedOff, names.filter((name) => ownPin.test(name)).length, names.length, keptRecord],
        [['failed LOCKED', looked, ['pin refused', 'pin refused'], ['unlink pid', 'rmdir ENOTEMPTY']], 1, 1, 'ENOENT']);
    });
  }
  // The rmdir after the unpin fails another way (EIO): that very error leaves, with no install attempt and no sweep,
  // the owner's lock as it was — as main's first rmdir throws it. A dead reclaimer's pin beside the owner's record stays.
  // With hooks, and with none (the process table answering, the pin and the install seen at the file system).
  await t.test('its rmdir fails another way, with no hooks', async () => {
    assert.throws(() => process.kill(DEAD_RECLAIMER, 0), { code: 'ESRCH' }, 'the dead reclaimer pid must not be running');
    const root = createOwnedTempDir('holdem-mutex-recheck');
    deadLock(root);
    pinOf(root, DEAD_RECLAIMER);
    const dir = path.join(root, NAME);
    const refusal = coded('EIO');
    const outcome = await attempt(root, true, { rmdirRefusal: refusal, byProcessTable: 'running', bare: true });
    assert.deepEqual([outcome, lastError === refusal, listing(dir), record(dir)],
      [['failed EIO', [[DEAD_PID, true, 3]], ['unpin', 'rmdir EIO'], []], true, ['pid', `pid.reclaim.${DEAD_RECLAIMER}.0badc0de`], String(DEAD_PID)]);
  });
  await t.test('its rmdir fails another way', async () => {
    assert.throws(() => process.kill(DEAD_RECLAIMER, 0), { code: 'ESRCH' }, 'the dead reclaimer pid must not be running');
    const root = createOwnedTempDir('holdem-mutex-recheck');
    deadLock(root);
    pinOf(root, DEAD_RECLAIMER);
    const dir = path.join(root, NAME);
    const refusal = coded('EIO');
    const outcome = await attempt(root, true, { rmdirRefusal: refusal });
    assert.deepEqual([outcome, lastError === refusal, listing(dir), record(dir)],
      [['failed EIO', [[DEAD_PID, true, 3]], ['unpin', 'rmdir EIO'], []], true, ['pid', `pid.reclaim.${DEAD_RECLAIMER}.0badc0de`], String(DEAD_PID)]);
  });
  // The rmdir after the unpin answers EEXIST, as some file systems say "not empty": the helper reads it as not empty —
  // LOCKED this round, one removal attempt, no install, the owner's record as it was. With hooks, and with none.
  for (const bare of [false, true]) {
    await t.test(`its rmdir answers EEXIST${bare ? ', with no hooks' : ''}`, async () => {
      const root = createOwnedTempDir('holdem-mutex-recheck');
      deadLock(root);
      const dir = path.join(root, NAME);
      const refusal = coded('EEXIST');
      const outcome = await attempt(root, true, bare ? { rmdirRefusal: refusal, byProcessTable: 'running', bare: true } : { rmdirRefusal: refusal });
      assert.deepEqual([outcome, listing(dir), record(dir)], [['failed LOCKED', looked, ['unpin', 'rmdir EEXIST'], []], ['pid'], String(DEAD_PID)]);
    });
  }
  // Or another reclaimer finds the owner dead after all, and takes the lock as main does.
  await t.test('another reclaimer finds the owner dead after all', async () => {
    const root = createOwnedTempDir('holdem-mutex-recheck');
    deadLock(root);
    const first = await attempt(root, true);
    const then = await attempt(root, false);
    assert.deepEqual([first, then, absent(path.join(root, NAME))],
      [['failed LOCKED', looked, ['unpin', 'rmdir ENOTEMPTY'], []], [entered, looked, ['unlink pid', 'unpin', 'rmdir', 'install'], []], true]);
  });
  // (다) A pin whose unlink is refused, and refused again at the cleanup, is left; the directory is not tried, and the
  // reclaim backs off all the same, whatever the errno.
  for (const code of ['EBUSY', 'EPERM', 'EIO']) {
    await t.test(`a refused unpin (${code})`, async () => {
      const root = createOwnedTempDir('holdem-mutex-recheck');
      deadLock(root);
      const dir = path.join(root, NAME);
      const kept = await attempt(root, true, { refusePin: { code } });
      const names = listing(dir) ?? [];
      const keptRecord = record(dir);
      for (const name of names) if (ownPin.test(name)) fs.unlinkSync(path.join(dir, name));
      assert.deepEqual([kept, names.length, names.filter((name) => ownPin.test(name)).length, keptRecord],
        [['failed LOCKED', looked, ['pin refused', 'pin refused'], []], 2, 1, String(DEAD_PID)]);
    });
  }
  // An unpin refused only once (a passing I/O error): the cleanup's second try removes the pin, the reclaim backs off,
  // and once the owner lets go — its rmdir meeting no pin — a waiter enters while this reclaimer (this process) lives.
  await t.test('an unpin refused once', async () => {
    const root = createOwnedTempDir('holdem-mutex-recheck');
    deadLock(root);
    const dir = path.join(root, NAME);
    const backedOff = await attempt(root, true, { refusePin: { code: 'EIO', times: 1 } });
    const left = listing(dir);
    let ownerLetGo;
    try {
      fs.unlinkSync(path.join(dir, 'pid'));
      fs.rmdirSync(dir);
      ownerLetGo = 'removed';
    } catch (error) { ownerLetGo = error.code; }
    const waiter = await withNamedLock(root, NAME, ownPid(root), { timeoutMs: 0 }).catch((error) => `failed ${error.code}`);
    for (const name of listing(dir) ?? []) fs.unlinkSync(path.join(dir, name));
    if (!absent(dir)) fs.rmdirSync(dir);
    assert.deepEqual([backedOff, left, ownerLetGo, waiter],
      [['failed LOCKED', looked, ['pin refused', 'unpin'], []], ['pid'], 'removed', String(process.pid)]);
  });
  // Cost (2): an unpin refused once while the owner lets go meanwhile. The cleanup's retry removes the pin, but the
  // reclaim backs off without its rmdir all the same (the coordinator's decision): the owner's directory is left empty,
  // and a later waiter judges it by the 6 s rule — LOCKED while it is young.
  await t.test('an unpin refused once while the owner lets go', async () => {
    const root = createOwnedTempDir('holdem-mutex-recheck');
    deadLock(root);
    const dir = path.join(root, NAME);
    const backedOff = await attempt(root, true, { refusePin: { code: 'EBUSY', times: 1 }, release: 'at the refusal' });
    const left = listing(dir);
    const later = await withNamedLock(root, NAME, ownPid(root), { timeoutMs: 0 }).catch((error) => `failed ${error.code}`);
    if (!absent(dir)) fs.rmdirSync(dir);
    assert.deepEqual([backedOff, left, later],
      [['failed LOCKED', looked, ['pin refused', 'unpin'], ['unlink pid', 'rmdir ENOTEMPTY']], [], 'failed LOCKED']);
  });
  // (라) Another reclaimer — its own pid, not the owner's — pinned the same record and died: once the owner lets go,
  // this reclaim's rmdir meets that dead reclaimer's pin and it does not sweep: LOCKED this round, the directory holding
  // only that pin. With budget left, the next round clears it as main's #347 path does (the pid-less directory's dead
  // reclaimer names swept, then the rmdir) and this acquire enters — one round later than main, which sweeps at once.
  for (const [budget, label] of [[0, 'no budget'], [60_000, 'budget left']]) {
    await t.test(`the owner lets go while a dead reclaimer's pin is also there (${label})`, async () => {
      assert.throws(() => process.kill(DEAD_RECLAIMER, 0), { code: 'ESRCH' }, 'the dead reclaimer pid must not be running');
      const root = createOwnedTempDir('holdem-mutex-recheck');
      deadLock(root);
      pinOf(root, DEAD_RECLAIMER);
      const outcome = await attempt(root, true, { release: true, budget });
      const names = listing(path.join(root, NAME));
      const owner = ['unlink pid', 'rmdir ENOTEMPTY'];
      assert.deepEqual([outcome, names, waited], budget === 0
        ? [['failed LOCKED', [[DEAD_PID, true, 3]], ['unpin', 'rmdir ENOTEMPTY'], owner], [`pid.reclaim.${DEAD_RECLAIMER}.0badc0de`], 0]
        : [[entered, [[DEAD_PID, true, 3]], ['unpin', 'rmdir ENOTEMPTY', `sweep ${DEAD_RECLAIMER}`, 'rmdir', 'install'], owner], null, 1]);
    });
  }
  // (라) with no hooks, as production callers pass none: the process table answers, the pin's link and every install
  // attempt are seen at the file system. The same outcome: LOCKED this round, no sweep, no install attempt, the dead
  // reclaimer's pin left.
  await t.test('the owner lets go while a dead reclaimer\'s pin is also there, with no hooks', async () => {
    assert.throws(() => process.kill(DEAD_RECLAIMER, 0), { code: 'ESRCH' }, 'the dead reclaimer pid must not be running');
    const root = createOwnedTempDir('holdem-mutex-recheck');
    deadLock(root);
    pinOf(root, DEAD_RECLAIMER);
    const outcome = await attempt(root, true, { release: true, byProcessTable: 'running', bare: true });
    assert.deepEqual([outcome, listing(path.join(root, NAME))],
      [['failed LOCKED', [[DEAD_PID, true, 3]], ['unpin', 'rmdir ENOTEMPTY'], ['unlink pid', 'rmdir ENOTEMPTY']], [`pid.reclaim.${DEAD_RECLAIMER}.0badc0de`]]);
  });
  // (마) The control: a live reclaimer's pin is not swept — the directory stays, holding only that pin, LOCKED.
  await t.test('the owner lets go while a live reclaimer\'s pin is also there', async () => {
    const root = createOwnedTempDir('holdem-mutex-recheck');
    deadLock(root);
    pinOf(root, process.ppid);
    const dir = path.join(root, NAME);
    const outcome = await attempt(root, true, { release: true });
    const names = listing(dir);
    for (const name of names ?? []) fs.unlinkSync(path.join(dir, name));
    assert.deepEqual([outcome, names],
      [['failed LOCKED', [[DEAD_PID, true, 3]], ['unpin', 'rmdir ENOTEMPTY'], ['unlink pid', 'rmdir ENOTEMPTY']], [`pid.reclaim.${process.ppid}.0badc0de`]]);
  });
});

// #385 (2b): once its pin is gone nothing holds the directory for a reclaim that found the owner alive, so it removes
// by path no more than main's first rmdir — never a sweep. The schedule a review found: the path comes to name another
// directory — a dead owner X's record beside the pin of a reclaimer Q, dead when looked at, whose pid and pin name a new
// reclaimer Q′ is handed right after (Q′ then running, its pin live). A sweep there by name would take Q′'s live pin
// away, and a waiter Y would then reclaim X and enter beside Q′. Here the directory is left as it is: Q′'s pin stays,
// and Y backs off. Both outcomes of the rmdir: it fails (the owner keeps its lock; the other directory takes the path
// after), or it succeeds (the owner let go during the look; the other directory takes the path right after). No hooks
// at all, as production callers pass none: the process table answers, the owner's pid running once this reclaim's pin
// is in place (seen as its link succeeding).
test('#385: a reclaim that found the owner alive never sweeps: a directory that took the lock\'s place is left as it is', async (t) => {
  const Q = DEAD_PID - 1, X = DEAD_PID - 2;
  for (const pid of [Q, X]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `pid ${pid} must not be running`);
  const qPin = `pid.reclaim.${Q}.0badc0de`;
  for (const rmdir of ['fails', 'succeeds']) {
    await t.test(`its rmdir ${rmdir}`, async (t) => {
      const root = createOwnedTempDir('holdem-mutex-recheck');
      deadLock(root);
      const dir = path.join(root, NAME);
      let phase = 'R', replaced = false, linked = false, owning = false, letGo = false;
      const realKill = process.kill, realRmdir = fs.rmdirSync, realLink = fs.linkSync;
      const ownPin = new RegExp(`^pid\\.reclaim\\.${process.pid}\\.[0-9a-f]{8}$`);
      t.mock.method(fs, 'linkSync', function linkSeen(from, to, ...rest) {
        const done = realLink.call(this, from, to, ...rest);
        if (phase === 'R' && ownPin.test(path.basename(String(to)))) linked = true;
        return done;
      });
      const replace = () => {
        replaced = true;
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'pid'), String(X));
        fs.linkSync(path.join(dir, 'pid'), path.join(dir, qPin));
      };
      t.mock.method(process, 'kill', function killSeen(pid, signal, ...rest) {
        if (signal === 0 && pid === DEAD_PID && phase === 'R' && linked) {
          if (rmdir === 'succeeds' && !letGo) {
            // The owner lets go: its pid file goes, and its rmdir meets the pin.
            letGo = true;
            owning = true;
            try {
              fs.unlinkSync(path.join(dir, 'pid'));
              try { fs.rmdirSync(dir); } catch (error) { if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error; }
            } finally { owning = false; }
          }
          return true;
        }
        if (signal === 0 && pid === Q && phase !== 'R') return true; // Q′, handed Q's pid, is running
        return realKill.call(this, pid, signal, ...rest);
      });
      t.mock.method(fs, 'rmdirSync', function rmdirSeen(file, ...rest) {
        const reclaims = phase === 'R' && !owning && !replaced && path.resolve(String(file)) === path.resolve(dir);
        let done;
        try { done = realRmdir.call(this, file, ...rest); } catch (error) {
          if (reclaims && rmdir === 'fails') { fs.renameSync(dir, `${dir}.first`); replace(); }
          throw error;
        }
        if (reclaims && rmdir === 'succeeds') replace();
        return done;
      });
      const r = await withNamedLock(root, NAME, () => 'R entered', { timeoutMs: 0 })
        .catch((error) => `R ${error.code}`);
      phase = 'Y';
      const names = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : null;
      const y = await withNamedLock(root, NAME, () => 'Y entered', { timeoutMs: 0 }).catch((error) => `Y ${error.code}`);
      const left = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : null;
      assert.deepEqual([r, replaced, names, y, left], ['R LOCKED', true, ['pid', qPin], 'Y LOCKED', [qPin]]);
    });
  }
});

// Production's own calls, watched from outside, for tests that pass no engine hooks (as production callers pass none):
// `linked` turns true once this process's reclaim pin is linked (fs.linkSync); from then on the process table's look at
// the dead owner's pid (process.kill(pid, 0)) answers alive, after `onAlive`; `installs` counts the renames that would
// install a lock at `dir` from a temporary directory (fs.renameSync), whether or not they succeed.
function watchProduction(t, dir, { onAlive = () => {} } = {}) {
  const ownPin = new RegExp(`^pid\\.reclaim\\.${process.pid}\\.[0-9a-f]{8}$`);
  const seen = { linked: false, installs: 0 };
  const realLink = fs.linkSync, realKill = process.kill, realRename = fs.renameSync;
  t.mock.method(fs, 'linkSync', function linkSeen(from, to, ...rest) {
    const done = realLink.call(this, from, to, ...rest);
    if (ownPin.test(path.basename(String(to)))) seen.linked = true;
    return done;
  });
  t.mock.method(process, 'kill', function killSeen(pid, signal, ...rest) {
    if (pid === DEAD_PID && signal === 0 && seen.linked) { onAlive(); return true; }
    return realKill.call(this, pid, signal, ...rest);
  });
  t.mock.method(fs, 'renameSync', function renameSeen(from, to, ...rest) {
    if (path.resolve(String(to)) === path.resolve(dir) && String(from).endsWith('.tmp')) seen.installs += 1;
    return realRename.call(this, from, to, ...rest);
  });
  return seen;
}

// #385 (2b), boundary D: on Windows an owner that let go while the pin was in place can leave its pid file pending
// deletion behind another program's handle. The reclaim's one rmdir waits for it as main's removal does (#265 A) —
// only while the identity check before each retry sees the directory it judged, which it is given — and enters once
// the name goes, within main's bound (2 s) and no other. The bound decides whether to wait again, not when the last
// try ends: a try begun before it that sees the name gone stands, as in main. That bound is pinned on a clock the test
// drives (`performance.now()`, the helper's default clock; `Atomics.wait`, its sleep, moves it, and each wait asked for
// is recorded: 20 ms each, the helper's own): the waits move it 20 ms up to 1,980 ms, then to 1,999 ms, then 1 ms each,
// so on this clock the tries fall at 0, 20, …, 1,980, 1,999 and 2,000 ms (102 of them) and a bound a millisecond longer
// or shorter makes one more or one fewer. A name that goes at the try at 2,000 ms is waited for; one that outlasts it
// leaves the reclaim LOCKED, the owner's record as it was. A path that names another directory by then (one whose pid
// file is pending deletion too) is left as it is after one rmdir — whether it came during that rmdir or right after the
// unpin, before the helper is called (the identity the helper checks is the one judged before the pin, not one looked
// up again: no wait, no install). The same wait when the rmdir answers `EEXIST` for the name pending deletion (as some
// file systems spell "not empty"): it enters once the name goes. No hooks at all, as production callers pass none
// (`watchProduction`; the platform is Windows, stood in for).
test('#385: on Windows a reclaim that found the owner alive waits for a pid file pending deletion in the directory it judged', async (t) => {
  const LAST = 'the owner lets go during the look, its pid file pending to the last try of the bound';
  const PAST = 'the owner lets go during the look, its pid file pending past the bound';
  const OTHER = 'the path names another directory by its rmdir';
  const AFTER_UNPIN = 'the path names another directory right after the unpin';
  const EEXIST_ALIAS = 'the owner lets go during the look, its rmdir answering EEXIST while the pid file is pending';
  // Its last refused try a fraction of a millisecond short of the bound (1,999.75 ms, and the largest clock reading below
  // 2,000 ms), the next one clear: the helper is given main's whole 2,000 ms bound, so it tries again and the reclaim
  // goes on.
  const FRACTION = 'the owner lets go during the look, its pid file pending to a try a fraction of a millisecond short of the bound';
  const BELOW = 'the owner lets go during the look, its pid file pending to a try at the largest clock reading below the bound';
  for (const by of ['the owner lets go during the look', LAST, PAST, OTHER, AFTER_UNPIN, FRACTION, BELOW, EEXIST_ALIAS]) {
    await t.test(by, async (t) => {
      const clearsAt = by === LAST || by === FRACTION || by === BELOW ? 102 : by === PAST ? Infinity : 2;
      const root = createOwnedTempDir('holdem-mutex-recheck');
      deadLock(root);
      const dir = path.join(root, NAME), pidFile = path.join(dir, 'pid');
      let pending = false, replaced = false, rmdirs = 0, waits = 0;
      const clocksLater = [];
      // Where the owner lets go: its pid file is deleted but stays, pending, behind another program.
      const seen = watchProduction(t, dir, { onAlive: () => { if (by !== OTHER && by !== AFTER_UNPIN) pending = true; } });
      const realLstat = fs.lstatSync, realRmdir = fs.rmdirSync, realUnlink = fs.unlinkSync;
      const ownPin = new RegExp(`^pid\\.reclaim\\.${process.pid}\\.[0-9a-f]{8}$`);
      if (by === AFTER_UNPIN) {
        t.mock.method(fs, 'unlinkSync', function unlinkSeen(file, ...rest) {
          const done = realUnlink.call(this, file, ...rest);
          if (!replaced && path.dirname(path.resolve(String(file))) === path.resolve(dir) && ownPin.test(path.basename(String(file)))) {
            // The owner keeps its lock; right after the unpin the path comes to name another directory, whose pid file
            // is pending deletion behind another program.
            replaced = true;
            fs.renameSync(dir, `${dir}.first`);
            fs.mkdirSync(dir);
            fs.writeFileSync(pidFile, String(DEAD_PID));
            pending = true;
          }
          return done;
        });
        clocksLater.push(t.mock.method(Atomics, 'wait', () => { waits += 1; return 'timed-out'; }));
      }
      t.mock.method(fs, 'lstatSync', function lstatSeen(file, ...rest) {
        if (pending && path.resolve(String(file)) === path.resolve(pidFile)) throw Object.assign(new Error('EPERM: pending deletion'), { code: 'EPERM' });
        return realLstat.call(this, file, ...rest);
      });
      t.mock.method(fs, 'rmdirSync', function rmdirSeen(file, ...rest) {
        if (by === OTHER && seen.linked && !replaced && path.resolve(String(file)) === path.resolve(dir)) {
          // The owner keeps its lock; right before the reclaim's rmdir the path comes to name another directory, whose
          // pid file is pending deletion behind another program.
          replaced = true;
          fs.renameSync(dir, `${dir}.first`);
          fs.mkdirSync(dir);
          fs.writeFileSync(pidFile, String(DEAD_PID));
          pending = true;
        }
        if (pending && path.resolve(String(file)) === path.resolve(dir)) {
          rmdirs += 1;
          if (rmdirs >= clearsAt) { pending = false; fs.unlinkSync(pidFile); } // the other program closes its handle: the name goes
          else if (by === EEXIST_ALIAS) throw Object.assign(new Error('EEXIST: directory not empty'), { code: 'EEXIST', syscall: 'rmdir' });
        }
        return realRmdir.call(this, file, ...rest);
      });
      // The driven clock, for the acquire only.
      // Each wait asked for is kept: the retry interval stays main's 20 ms whatever the clock does.
      const clocks = [...clocksLater], asked = [];
      if (by === LAST || by === PAST || by === FRACTION || by === BELOW) {
        let mono = 0;
        const short = by === FRACTION ? 1999.75 : by === BELOW ? below(2000) : 1999;
        clocks.push(t.mock.method(performance, 'now', () => mono), t.mock.method(Atomics, 'wait', (...args) => {
          asked.push(args[3]);
          mono = mono < 1980 ? mono + 20 : mono < short ? short : mono + 1;
          return 'timed-out';
        }));
      }
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      let outcome;
      try {
        outcome = await withNamedLock(root, NAME, () => `entered ${fs.readFileSync(pidFile, 'utf8')}`, { timeoutMs: 0 })
          .catch((error) => `failed ${error.code}`);
      } finally {
        Object.defineProperty(process, 'platform', platform);
        for (const clock of clocks) clock.mock.restore();
      }
      const left = fs.existsSync(dir) ? fs.readdirSync(dir) : null;
      const kept = left ? fs.readFileSync(pidFile, 'utf8') : null;
      if (by === AFTER_UNPIN) {
        assert.deepEqual([outcome, rmdirs, waits, seen.installs, left, kept, fs.readFileSync(path.join(`${dir}.first`, 'pid'), 'utf8')],
          ['failed LOCKED', 1, 0, 0, ['pid'], String(DEAD_PID), String(DEAD_PID)]);
        return;
      }
      assert.deepEqual([outcome, rmdirs, seen.installs, left, kept], by === OTHER ? ['failed LOCKED', 1, 0, ['pid'], String(DEAD_PID)]
        : by === PAST ? ['failed LOCKED', 102, 0, ['pid'], String(DEAD_PID)]
          : [`entered ${process.pid}`, clearsAt, 1, null, null]);
      if (by === LAST || by === PAST || by === FRACTION || by === BELOW) assert.deepEqual([asked.length, [...new Set(asked)]], [101, [20]], 'the waits asked for');
    });
  }
});

// #385 (2b), boundary D: on Windows the alive branch's rmdir refused (EPERM, EBUSY) is tried again within main's bound
// only while the identity check before each retry sees the directory it judged. One that sees another directory there
// ends the wait and throws that very refusal, as main's first rmdir does: never LOCKED, nothing installed, no other
// rmdir of the path, the other directory left as it is (an empty one too) and the owner's directory as it was. No hooks
// at all, as production callers pass none (`watchProduction`; the platform is Windows, stood in for).
test('#385: on Windows a reclaim that found the owner alive throws its rmdir\'s refusal when another directory takes the path during the wait', async (t) => {
  for (const [code, other] of [['EPERM', 'with a pid file'], ['EBUSY', 'with a pid file'], ['EPERM', 'empty'], ['EBUSY', 'empty']]) {
    await t.test(`${code}, the other directory ${other}`, async (t) => {
      const root = createOwnedTempDir('holdem-mutex-recheck');
      deadLock(root);
      const dir = path.join(root, NAME);
      const refusal = Object.assign(new Error(`${code}: rmdir refused`), { code, syscall: 'rmdir' });
      let replaced = false, rmdirs = 0;
      const seen = watchProduction(t, dir);
      const realRmdir = fs.rmdirSync;
      t.mock.method(fs, 'rmdirSync', function rmdirSeen(file, ...rest) {
        // Every rmdir of the path once the pin is in place is counted, before and after the other directory came.
        if (seen.linked && path.resolve(String(file)) === path.resolve(dir)) { rmdirs += 1; if (!replaced) throw refusal; }
        return realRmdir.call(this, file, ...rest);
      });
      // The wait between tries: another directory takes the path.
      const wait = t.mock.method(Atomics, 'wait', () => {
        if (!replaced) {
          replaced = true;
          fs.renameSync(dir, `${dir}.first`);
          fs.mkdirSync(dir);
          if (other !== 'empty') fs.writeFileSync(path.join(dir, 'pid'), 'another');
        }
        return 'timed-out';
      });
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      let error;
      try {
        error = await withNamedLock(root, NAME, () => 'entered', { timeoutMs: 0 }).then(() => null, (e) => e);
      } finally {
        Object.defineProperty(process, 'platform', platform);
        wait.mock.restore();
      }
      const left = fs.existsSync(dir) ? fs.readdirSync(dir) : null;
      assert.deepEqual([error === refusal, rmdirs, seen.installs, left, left?.includes('pid') ? fs.readFileSync(path.join(dir, 'pid'), 'utf8') : null,
        fs.readdirSync(`${dir}.first`), fs.readFileSync(path.join(`${dir}.first`, 'pid'), 'utf8')],
      [true, 1, 0, other === 'empty' ? [] : ['pid'], other === 'empty' ? null : 'another', ['pid'], String(DEAD_PID)]);
    });
  }
});

// #385 (2b), boundary D: on Windows the alive branch's rmdir that meets the owner's pid file pending deletion
// (`ENOTEMPTY`, or `EEXIST`; the name answering `EPERM`) waits for it only while the identity check before each retry
// sees the directory it judged. Another directory that takes the path during the wait — an empty one, which a retried rmdir
// would remove — ends the wait: `LOCKED`, one rmdir of the path, nothing installed, the other directory left as it is
// and the owner's as it was. No hooks at all, as production callers pass none (`watchProduction`; the platform is
// Windows, stood in for).
test('#385: on Windows a reclaim that found the owner alive and waits on its pending pid file is LOCKED when another directory takes the path during the wait', async (t) => {
  // The first rmdir meets the pending pid file as `ENOTEMPTY`, or as `EEXIST` (as some file systems spell it).
  for (const answer of ['ENOTEMPTY', 'EEXIST']) {
    await t.test(answer, async (t) => {
      const root = createOwnedTempDir('holdem-mutex-recheck');
      deadLock(root);
      const dir = path.join(root, NAME), pidFile = path.join(dir, 'pid');
      let pending = false, replaced = false, rmdirs = 0;
      // The owner lets go during the look: its pid file is deleted but stays, pending, behind another program.
      const seen = watchProduction(t, dir, { onAlive: () => { pending = true; } });
      const realLstat = fs.lstatSync, realRmdir = fs.rmdirSync;
      t.mock.method(fs, 'lstatSync', function lstatSeen(file, ...rest) {
        if (pending && !replaced && path.resolve(String(file)) === path.resolve(pidFile)) throw Object.assign(new Error('EPERM: pending deletion'), { code: 'EPERM' });
        return realLstat.call(this, file, ...rest);
      });
      t.mock.method(fs, 'rmdirSync', function rmdirSeen(file, ...rest) {
        if (seen.linked && path.resolve(String(file)) === path.resolve(dir)) {
          rmdirs += 1;
          if (answer === 'EEXIST' && pending && !replaced) throw Object.assign(new Error('EEXIST: directory not empty'), { code: 'EEXIST', syscall: 'rmdir' });
        }
        return realRmdir.call(this, file, ...rest);
      });
      // The wait between tries: an empty directory takes the path.
      const wait = t.mock.method(Atomics, 'wait', () => {
        if (pending && !replaced) {
          replaced = true;
          fs.renameSync(dir, `${dir}.first`);
          fs.mkdirSync(dir);
        }
        return 'timed-out';
      });
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      let outcome;
      try {
        outcome = await withNamedLock(root, NAME, () => 'entered', { timeoutMs: 0 }).catch((error) => `failed ${error.code}`);
      } finally {
        Object.defineProperty(process, 'platform', platform);
        wait.mock.restore();
      }
      assert.deepEqual([outcome, replaced, rmdirs, seen.installs, fs.existsSync(dir) ? fs.readdirSync(dir) : null,
        fs.readdirSync(`${dir}.first`), fs.readFileSync(path.join(`${dir}.first`, 'pid'), 'utf8')],
      ['failed LOCKED', true, 1, 0, [], ['pid'], String(DEAD_PID)]);
    });
  }
});

// #385 (2b): the alive branch's rmdir meets a path already gone — the owner let go and another waiter removed the
// directory just before it (ENOENT): that is success, as in main's helper, and this acquire installs in the same round.
// No hooks at all, as production callers pass none: the owner's pid is looked up in the process table, alive once
// this reclaim's own pin is linked.
test('#385: a reclaim that found the owner alive installs in the same round when the directory is gone by its rmdir', async (t) => {
  const root = createOwnedTempDir('holdem-mutex-recheck');
  deadLock(root);
  const dir = path.join(root, NAME);
  const ownPin = new RegExp(`^pid\\.reclaim\\.${process.pid}\\.[0-9a-f]{8}$`);
  let linked = false, gone = false;
  const met = [];
  const realLink = fs.linkSync, realRmdir = fs.rmdirSync, realKill = process.kill;
  t.mock.method(fs, 'linkSync', function linkSeen(from, to, ...rest) {
    const done = realLink.call(this, from, to, ...rest);
    if (ownPin.test(path.basename(String(to)))) linked = true;
    return done;
  });
  t.mock.method(process, 'kill', function killSeen(pid, signal, ...rest) {
    if (pid === DEAD_PID && signal === 0 && linked) return true;
    return realKill.call(this, pid, signal, ...rest);
  });
  t.mock.method(fs, 'rmdirSync', function rmdirSeen(file, ...rest) {
    if (linked && !gone && path.resolve(String(file)) === path.resolve(dir)) {
      // Right before this reclaim's rmdir: the owner lets go and another waiter removes the directory.
      gone = true;
      fs.unlinkSync(path.join(dir, 'pid'));
      realRmdir.call(this, file, ...rest);
    }
    try { return realRmdir.call(this, file, ...rest); } catch (error) { if (path.resolve(String(file)) === path.resolve(dir)) met.push(error.code); throw error; }
  });
  const outcome = await withNamedLock(root, NAME, () => `entered ${fs.readFileSync(path.join(dir, 'pid'), 'utf8')}`, { timeoutMs: 0 })
    .catch((error) => `failed ${error.code ?? error.message}`);
  assert.deepEqual([outcome, met], [`entered ${process.pid}`, ['ENOENT']]);
});

// #385 (2b): a lock directory with no valid pid — no pid file, or a record that is not one — is never re-checked; it
// keeps the age verdict of main: young until 6,000 ms after its directory last changed, stale from then on. No hooks
// (production): the wall clock (`Date.now`) is driven to 5,999 and to 6,000 ms past the directory's own mtime, as the
// engine reads it (`fs.statSync`, whole milliseconds).
test('#385: a lock with no valid pid keeps the 6 s age verdict: young at 5,999 ms, stale at 6,000 ms', async (t) => {
  const records = [['no pid file', null], ['a record that is not a pid', 'not a pid']];
  for (const [[kind, content], [age, expected]] of records.flatMap((r) => [[5_999, 'failed LOCKED'], [6_000, `entered ${process.pid}`]].map((a) => [r, a]))) {
    await t.test(`${kind}, ${age} ms old`, async (t) => {
      const root = createOwnedTempDir('holdem-mutex-age');
      const dir = path.join(root, NAME);
      fs.mkdirSync(dir);
      if (content !== null) fs.writeFileSync(path.join(dir, 'pid'), content);
      const mtime = Number(fs.statSync(dir, { bigint: true }).mtimeMs);
      t.mock.method(Date, 'now', () => mtime + age);
      const outcome = await withNamedLock(root, NAME, () => `entered ${fs.readFileSync(path.join(dir, 'pid'), 'utf8')}`, { timeoutMs: 0 })
        .catch((error) => `failed ${error.code}`);
      t.mock.restoreAll();
      assert.equal(outcome, expected);
    });
  }
});

// #385 (2b): what the re-check leaves alone — the reclaim of an owner still dead at the re-check, records without a
// valid one-line pid (judged by their age, the 6 s rule, as before), the fallback that cannot link (it never pins), and
// the lifetime lock (its record carries a start time). A re-check that throws is thrown at once, unpinned, the record
// as it was.
test('#385: the re-check asks only about the valid one-line pid of a short mutex pinned by link, and a throw leaves no pin', async () => {
  const run = async (prepare, hooks) => {
    const root = createOwnedTempDir('holdem-mutex-recheck');
    prepare(root);
    const asked = [];
    const outcome = await withNamedLock(root, NAME, () => 'entered', { hooks: { alive: (pid) => { asked.push(pid); return false; }, ...hooks }, timeoutMs: 0 })
      .catch((error) => `failed ${error.code ?? error.message}`);
    return [outcome, asked, absent(path.join(root, NAME))];
  };
  const aged = (content) => (root) => {
    const dir = path.join(root, NAME);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'pid'), content);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(dir, old, old);
  };
  assert.deepEqual(await run(deadLock, {}), ['entered', [DEAD_PID], true], 'still dead');
  assert.deepEqual(await run(aged(''), {}), ['entered', [], true], 'an empty record');
  assert.deepEqual(await run(aged('not-a-pid'), {}), ['entered', [], true], 'a malformed record');
  // A two-line record (a start time after the pid) is judged by its own rule, never re-checked: its dead pid reclaims.
  const twoLines = (root) => {
    deadLock(root);
    fs.writeFileSync(path.join(root, NAME, 'pid'), `${DEAD_PID}\nThu Jan  1 00:00:00 1970`);
  };
  assert.deepEqual(await run(twoLines, {}), ['entered', [], true], 'a two-line record');
  // The same with no hooks, as production callers pass none: the process table (`process.kill(pid, 0)`, recorded)
  // answers the pid dead until the pin is linked (`fs.linkSync` in the lock's directory) and alive after it. The record
  // is judged by its own rule before the pin, and never asked about after it: reclaimed.
  {
    const root = createOwnedTempDir('holdem-mutex-recheck');
    twoLines(root);
    const lockDir = path.join(root, NAME);
    const seen = [];
    let linked = false;
    const realLink = fs.linkSync, realKill = process.kill;
    fs.linkSync = function linkSeen(from, to, ...rest) {
      if (path.dirname(path.resolve(String(from))) === path.resolve(lockDir)) { seen.push('link'); linked = true; }
      return realLink.call(this, from, to, ...rest);
    };
    process.kill = function killSeen(pid, signal, ...rest) {
      if (pid !== DEAD_PID || signal !== 0) return realKill.call(this, pid, signal, ...rest);
      seen.push(linked ? 'look after the link' : 'look');
      if (linked) return true;
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH', syscall: 'kill' });
    };
    let outcome;
    try { outcome = await withNamedLock(root, NAME, () => 'entered', { timeoutMs: 0 }).catch((error) => `failed ${error.code ?? error.message}`); }
    finally { fs.linkSync = realLink; process.kill = realKill; }
    assert.deepEqual([outcome, seen.includes('link'), seen.filter((step) => step === 'look after the link'), absent(lockDir)],
      ['entered', true, [], true], `a two-line record, with no hooks: ${seen}`);
  }
  // Each link error that selects the no-link fallback (LINK_UNSUPPORTED): reclaimed, never re-checked.
  for (const code of ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK']) {
    assert.deepEqual(await run(deadLock, { link: () => { throw coded(code); } }), ['entered', [], true], `the fallback without a link (${code})`);
  }
  // The same with no hooks at all, as production callers pass none: `fs.linkSync` itself refuses the pin with each — and
  // with EINVAL three times, and EEXIST then EINVAL twice — and the process table answers (`process.kill(pid, 0)`,
  // recorded): the judging looks come before the links, none after them.
  for (const steps of [['EPERM'], ['ENOTSUP'], ['EOPNOTSUPP'], ['EXDEV'], ['EMLINK'], ['EINVAL', 'EINVAL', 'EINVAL'], ['EEXIST', 'EINVAL', 'EINVAL']]) {
    const root = createOwnedTempDir('holdem-mutex-recheck');
    deadLock(root);
    const lockDir = path.join(root, NAME);
    const seen = [];
    let tried = 0;
    const realLink = fs.linkSync, realKill = process.kill;
    fs.linkSync = function linkRefused(from, to, ...rest) {
      if (path.dirname(path.resolve(String(from))) === path.resolve(lockDir)) { seen.push('link'); throw coded(steps[Math.min(tried++, steps.length - 1)]); }
      return realLink.call(this, from, to, ...rest);
    };
    process.kill = function killSeen(pid, signal, ...rest) {
      if (pid === DEAD_PID && signal === 0) seen.push('look');
      return realKill.call(this, pid, signal, ...rest);
    };
    let outcome;
    try {
      outcome = await withNamedLock(root, NAME, () => 'entered', { timeoutMs: 0 }).catch((error) => `failed ${error.code ?? error.message}`);
    } finally {
      fs.linkSync = realLink;
      process.kill = realKill;
    }
    assert.deepEqual([outcome, seen, absent(lockDir)], ['entered', ['look', 'look', ...steps.map(() => 'link')], true],
      `the fallback without a link (${steps.join(', ')}), with no hooks`);
  }
  // A record rewritten in place with another valid pid (the same file, so both inode numbers match) is no match: the
  // reclaim backs off as for any mismatch, and never asks about the new pid.
  const rewritten = { afterLink: (dir) => { fs.writeFileSync(path.join(dir, 'pid'), String(process.pid)); } };
  assert.deepEqual(await run(deadLock, rewritten), ['failed LOCKED', [], false], 'another pid in the same file');
  // The same fallback reached by a third EINVAL (APFS, the pid file still the one judged): three links, no look.
  let links = 0;
  assert.deepEqual([await run(deadLock, { link: () => { links += 1; throw coded('EINVAL'); } }), links], [['entered', [], true], 3],
    'the fallback after three EINVAL');
  // And after a first link that met another pin's name (EEXIST, tried once more under a new name), then EINVAL twice.
  const sequence = ['EEXIST', 'EINVAL', 'EINVAL'];
  links = 0;
  assert.deepEqual([await run(deadLock, { link: () => { throw coded(sequence[links++]); } }), links], [['entered', [], true], 3],
    'the fallback after EEXIST, EINVAL, EINVAL');
  // No hooks at all: the re-check is the process table's, which answers the dead owner's pid ESRCH — reclaimed. The
  // pin's link (`fs.linkSync`, in the lock's directory) is recorded with the looks: two judging looks before it, and one
  // look after it — the re-check — and no other.
  {
    const bare = createOwnedTempDir('holdem-mutex-recheck');
    deadLock(bare);
    const realKill = process.kill, realLink = fs.linkSync;
    const looks = [];
    process.kill = function killSeen(pid, signal, ...rest) {
      if (pid !== DEAD_PID || signal !== 0) return realKill.call(this, pid, signal, ...rest);
      try { return realKill.call(this, pid, signal, ...rest); } catch (error) { looks.push(error.code); throw error; }
    };
    fs.linkSync = function linkSeen(from, to, ...rest) {
      if (path.dirname(path.resolve(String(from))) === path.resolve(path.join(bare, NAME))) looks.push('link');
      return realLink.call(this, from, to, ...rest);
    };
    let outcome;
    try { outcome = await withNamedLock(bare, NAME, () => 'entered', { timeoutMs: 0 }).catch((error) => `failed ${error.code}`); }
    finally { process.kill = realKill; fs.linkSync = realLink; }
    assert.deepEqual(looks, ['ESRCH', 'ESRCH', 'link', 'ESRCH'], 'two looks before the pin, one after it');
    assert.deepEqual([outcome, absent(path.join(bare, NAME))], ['entered', true], 'the process table answering ESRCH');
  }
  const root = createOwnedTempDir('holdem-mutex-recheck');
  deadLock(root);
  const thrown = coded('EIO');
  const error = await withNamedLock(root, NAME, () => 'entered', { hooks: { alive: () => { throw thrown; } }, timeoutMs: 0 }).then(() => null, (e) => e);
  assert.deepEqual([error === thrown, fs.readdirSync(path.join(root, NAME)), fs.readFileSync(path.join(root, NAME, 'pid'), 'utf8')],
    [true, ['pid'], String(DEAD_PID)], 'a re-check that throws');
  // The lifetime lock: a dead owner's record (a child that took the lock and exited) is reclaimed without the look.
  const { acquireOwnedLock, releaseOwnedLock } = await import('../engine/state.js');
  const owned = createOwnedTempDir('holdem-mutex-recheck');
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `import { acquireOwnedLock } from ${JSON.stringify(STATE_HREF)}; acquireOwnedLock(process.argv[1], 'owned.lock.d');`, owned],
  { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (chunk) => { err += chunk; });
  assert.equal(await new Promise((resolve) => child.on('close', resolve)), 0, err);
  const asked = [];
  releaseOwnedLock(acquireOwnedLock(owned, 'owned.lock.d', { hooks: { alive: (pid) => { asked.push(pid); return true; } } }));
  assert.deepEqual([asked, absent(path.join(owned, 'owned.lock.d'))], [[], true], 'the lifetime lock');
});
