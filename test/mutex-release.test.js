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
import { withNamedLock, DELETE_PENDING_WAIT_MS } from '../engine/state.js';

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
  const state = { held: true, refused: 0 };
  state.hooks = { platform: 'win32', unlinkPid(file) { if (state.held) { state.refused += 1; throw coded(code); } fs.unlinkSync(file); } };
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
