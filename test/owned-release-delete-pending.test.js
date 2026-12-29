// #265 A: an owner's cleanup must finish when another process holds a file it deletes.
// Before libuv 1.49 (Node 20) a Windows unlink is delete-on-close: while any other handle
// is open the name stays, every open or lstat of it answers EPERM, and its directory cannot
// be removed (ENOTEMPTY) until that handle closes. Readers of lock and descriptor files are
// everywhere — clients, PowerShell ACL proof children — so an owner meets this in ordinary
// runs, and a cleanup that takes the transient error as final leaves its lock behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createOwnedTempDir, registerOwnedProcess } from './helpers/owned-fixtures.mjs';
import { studyBudget } from './helpers/platform.js';
import { descriptorPath, lockPath, launch, service, until } from './helpers/study-service-fixtures.mjs';
import { acquireOwnedLock, releaseOwnedLock, readOwnedLock, removeDeletedLockDir, withNamedLock, DELETE_PENDING_WAIT_MS } from '../engine/state.js';
import { platformTimeout, platformNow, withPlatformDeadline } from '../shared/platform-files.js';
import { plainIdOf } from '../shared/exact-stat.js';
import { hasLiveLockHolder, LOCK_NAME } from '../tools/coach-control.js';
import { holdWithoutSharing, within } from './helpers/sharing-holder.mjs';
import { untilPremiseHolds } from './helpers/premise-retry.mjs';
// A Windows path can be spelled short (8.3) or long: compare the real paths of the folders, never touching the file
// itself (a program may hold it without sharing).
const sameFile = (file, target) => {
  const real = (name) => { try { return path.join(fs.realpathSync.native(path.dirname(path.resolve(String(name)))), path.basename(String(name))); } catch { return null; } };
  const a = real(file);
  return a !== null && a === real(target);
};

const [UV_MAJOR, UV_MINOR] = process.versions.uv.split('.').map(Number);
// libuv 1.49.0 added POSIX delete semantics on Windows (ChangeLog: "win,fs: use posix
// delete semantics, if supported"). Before it, a deleted name outlives other handles. A newer
// libuv falls back to that on a file system without POSIX delete, so only the old one is a
// certainty; tests that need the behaviour also check what the holder actually saw.
const DELETE_PENDING = process.platform === 'win32' && (UV_MAJOR < 1 || (UV_MAJOR === 1 && UV_MINOR < 49));
const WIN32 = process.platform === 'win32';
const STOP_BUDGET = studyBudget({ coldStarts: 1, warmCalls: 3, extraMs: 30_000 });
// How long a holder keeps a file open after it saw the name deleted. The owner's next step
// follows its delete within milliseconds, so this covers it with room; it is also well inside
// the owner's own bounded wait (DELETE_PENDING_WAIT_MS), which a fixed owner must outlast.
const LINGER_MS = 1000;

// A second process that opens `file` (libuv shares delete, like every reader here; a directory
// through opendir) and keeps it open until it sees the name deleted — EPERM while delete-pending,
// ENOENT where the name went at once, or another entry already in its place — and for `lingerMs`
// after that, then closes it.
const HOLDER = `
const fs = require('node:fs');
const file = process.argv[1], lingerMs = Number(process.argv[2]), maxMs = Number(process.argv[3]), kind = process.argv[4];
const pendingLingerMs = Number(process.argv[5]);
const mine = fs.lstatSync(file, { bigint: true });
const handle = kind === 'dir' ? fs.opendirSync(file) : fs.openSync(file, 'r');
const close = () => (kind === 'dir' ? handle.closeSync() : fs.closeSync(handle));
process.stdout.write('held\\n');
const started = Date.now();
const poll = setInterval(() => {
  let seen = null;
  try {
    const now = fs.lstatSync(file, { bigint: true });
    if (now.dev !== mine.dev || now.ino !== mine.ino) seen = 'replaced';
  } catch (error) { seen = error.code; }
  if (seen === null && Date.now() - started < maxMs) return;
  clearInterval(poll);
  process.stdout.write('seen ' + (seen ?? 'present') + '\\n');
  setTimeout(() => { close(); process.stdout.write('closed\\n'); process.exit(0); }, seen === 'EPERM' ? pendingLingerMs : lingerMs);
}, 5);`;

// `pendingLingerMs` replaces `lingerMs` when the holder saw the name stay behind it (EPERM).
// The largest double below a positive `x`: the clock reading just short of a bound, however a bound is computed.
function below(x) {
  const bits = new BigInt64Array(new Float64Array([x]).buffer);
  bits[0] -= 1n;
  return new Float64Array(bits.buffer)[0];
}

function holdOpen(file, { lingerMs = LINGER_MS, maxMs = 120_000, kind = 'file', pendingLingerMs = lingerMs } = {}) {
  const child = registerOwnedProcess(spawn(process.execPath, ['-e', HOLDER, file, String(lingerMs), String(maxMs), kind, String(pendingLingerMs)],
    { stdio: ['ignore', 'pipe', 'pipe'] }), 'delete-pending holder');
  let out = '', err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const closed = new Promise((resolve) => child.on('close', (code) => resolve({ code, out, err })));
  const held = new Promise((resolve, reject) => {
    child.stdout.on('data', () => { if (out.includes('held\n')) resolve(); });
    closed.then(({ code }) => reject(new Error(`holder exited ${code} before holding: ${err}`)));
  });
  return { held, closed, child };
}

const failureCode = (fn) => { try { fn(); return null; } catch (error) { return error.code; } };
// Absent means lstat answers ENOENT. existsSync is false for a delete-pending name too (EPERM).
const absent = (file) => failureCode(() => fs.lstatSync(file)) === 'ENOENT';
// A killed process may leave a name of its lock held: on Windows Node 20 a process it started (a PowerShell) can outlive it
// with the file open, the name stays until that one closes it, and the directory is not empty till then. Removed until the
// directory's name is gone, within the bound (#560).
async function removeLeftLock(dir) {
  await until(() => {
    const refused = failureCode(() => fs.rmSync(dir, { recursive: true, force: true }));
    if (![null, 'ENOTEMPTY', 'EPERM', 'EBUSY'].includes(refused)) assert.fail(`rm ${dir}: ${refused}`);
    return absent(dir);
  });
}

test('#265 A premise: a name deleted while another process holds it stays delete-pending only before libuv 1.49 on Windows', async (t) => {
  const root = createOwnedTempDir('holdem-delete-pending');
  const dir = path.join(root, 'held'), file = path.join(dir, 'pid');
  fs.mkdirSync(dir); fs.writeFileSync(file, 'x');
  const holder = holdOpen(file, { lingerMs: 200 });
  await holder.held;
  fs.unlinkSync(file);
  const lstatAfterUnlink = failureCode(() => fs.lstatSync(file));
  const listedAfterUnlink = fs.readdirSync(dir).join(',');
  const rmdirAfterUnlink = failureCode(() => fs.rmdirSync(dir));
  const closed = await holder.closed;
  t.diagnostic(`platform=${process.platform} node=${process.version} uv=${process.versions.uv} lstat=${lstatAfterUnlink} readdir=[${listedAfterUnlink}] rmdir=${rmdirAfterUnlink ?? 'ok'} holder=${closed.out.trim().replace(/\n/g, ' | ')}`);
  assert.equal(closed.code, 0);
  if (lstatAfterUnlink === 'EPERM') {
    // Delete-pending: the name stays listed and keeps its directory until the holder closes it.
    assert.equal(WIN32, true, 'only Windows keeps a deleted name behind a holder');
    assert.equal(listedAfterUnlink, 'pid');
    assert.equal(rmdirAfterUnlink, 'ENOTEMPTY');
    assert.equal(absent(file), true, 'the name goes when the last handle closes');
    fs.rmdirSync(dir);
  } else {
    assert.equal(lstatAfterUnlink, 'ENOENT');
    assert.equal(rmdirAfterUnlink, null);
  }
  // The CI premise: Node 20 on Windows (libuv 1.46) has no POSIX delete.
  if (DELETE_PENDING) assert.equal(lstatAfterUnlink, 'EPERM');
  if (!WIN32) assert.equal(lstatAfterUnlink, 'ENOENT');
});

// The decisions of removeDeletedLockDir, on any platform, against scripted file calls.
// By default the directory itself is gone once removed and every name in it is pending (EPERM).
const pendingNames = (file) => { const code = file === '/lock.d' ? 'ENOENT' : 'EPERM'; throw Object.assign(new Error(code), { code }); };
function scriptedOps({ rmdir, readdir = () => ['pid'], lstat = pendingNames, identity = () => ({ dev: 1n, ino: 2n }) }) {
  const calls = [];
  const fail = (code) => { throw Object.assign(new Error(code), { code }); };
  return {
    calls,
    ops: {
      rmdir: (dir) => { calls.push('rmdir'); const code = rmdir(calls.filter((c) => c === 'rmdir').length); if (code) fail(code); },
      readdir: (dir) => { calls.push('readdir'); return readdir(); },
      lstat: (file) => { calls.push(`lstat ${path.basename(file)}`); return lstat(file); },
      identity: (dir) => { calls.push('identity'); return identity(); },
    },
  };
}
function decide(script, options = {}) {
  let clock = 0, slept = 0;
  const scripted = scriptedOps(script);
  let result, error;
  try {
    result = removeDeletedLockDir('/lock.d', { dev: 1n, ino: 2n }, {
      platform: 'win32', ops: scripted.ops, now: () => clock, sleep: (ms) => { clock += ms; slept += 1; }, ...options,
    });
  } catch (caught) { error = caught; }
  return { result, error, slept, calls: scripted.calls };
}

test('#265 A: removeDeletedLockDir waits only for deleted lock names, and only on Windows', () => {
  const aside = 'pid.reclaim.4194300.0badc0de';
  // Emptied after the first ENOTEMPTY: the holder closed in between. Retry at once.
  let r = decide({ rmdir: (n) => (n === 1 ? 'ENOTEMPTY' : null), readdir: () => [] });
  assert.equal(r.result, true); assert.equal(r.slept, 1);
  // The pid, and an aside, still pending (EPERM), then gone — whoever deleted them.
  r = decide({ rmdir: (n) => (n <= 3 ? 'ENOTEMPTY' : null), readdir: () => ['pid', aside] });
  assert.equal(r.result, true); assert.equal(r.slept, 3);
  // The same when the rmdir answers EEXIST for them (as some file systems spell "not empty").
  r = decide({ rmdir: (n) => (n <= 2 ? 'EEXIST' : null), readdir: () => ['pid'] });
  assert.equal(r.result, true); assert.equal(r.slept, 2);
  // A pending name that vanished between readdir and lstat is gone.
  r = decide({ rmdir: (n) => (n === 1 ? 'ENOTEMPTY' : null), lstat: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } });
  assert.equal(r.result, true);
  // A foreign entry, a readable pid or aside (a live owner, a live reclaimer), a replaced or
  // unreadable directory: never waited on.
  for (const script of [
    { rmdir: () => 'ENOTEMPTY', readdir: () => ['pid', 'foreign'] },
    { rmdir: () => 'ENOTEMPTY', readdir: () => ['foreign'] },
    { rmdir: () => 'ENOTEMPTY', lstat: () => ({}) },
    { rmdir: () => 'ENOTEMPTY', readdir: () => [aside], lstat: () => ({}) },
    { rmdir: () => 'ENOTEMPTY', identity: () => ({ dev: 1n, ino: 3n }) },
    { rmdir: () => 'ENOTEMPTY', identity: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); } },
    { rmdir: () => 'EEXIST', readdir: () => ['foreign'] },
  ]) {
    r = decide(script);
    assert.equal(r.result, false); assert.equal(r.slept, 0, JSON.stringify(r.calls));
  }
  // Each name is looked at by its own path: with two names, one gone (ENOENT) and the other readable (a live owner's
  // pid, a live reclaimer's pin), in either order, the readable one ends it at once — one rmdir, no wait, each name
  // looked at once.
  const enoent = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
  for (const [names, gone] of [[['pid', aside], 'pid'], [[aside, 'pid'], aside]]) {
    r = decide({ rmdir: () => 'ENOTEMPTY', readdir: () => names, lstat: (file) => (path.basename(file) === gone ? enoent() : {}) });
    assert.deepEqual([r.result, r.slept, r.calls.filter((call) => call === 'rmdir').length, r.calls.filter((call) => call.startsWith('lstat'))],
      [false, 0, 1, names.map((name) => `lstat ${name}`)], names.join(','));
  }
  // A name that answered EPERM and then reads again (an ACL refusal, a live reclaimer's aside):
  // the wait ends, and nothing but rmdir was ever attempted.
  let asideReads = 0;
  r = decide({ rmdir: () => 'ENOTEMPTY', readdir: () => [aside], lstat: () => { asideReads += 1; if (asideReads === 1) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); return {}; } });
  assert.equal(r.result, false); assert.equal(r.slept, 1);
  assert.deepEqual(r.calls.filter((call) => !call.startsWith('lstat') && call !== 'identity' && call !== 'readdir'), ['rmdir', 'rmdir']);
  // Still pending at the bound: the directory is left, as before.
  r = decide({ rmdir: () => 'ENOTEMPTY' });
  assert.equal(r.result, false); assert.equal(r.slept, DELETE_PENDING_WAIT_MS / 20);
  // The caller's budget caps the wait; none at all when it is spent.
  r = decide({ rmdir: () => 'ENOTEMPTY' }, { waitMs: 100 });
  assert.equal(r.result, false); assert.equal(r.slept, 5);
  r = decide({ rmdir: () => 'ENOTEMPTY' }, { waitMs: -5 });
  assert.equal(r.result, false); assert.equal(r.slept, 0);
  // Other platforms delete names at once: an ENOTEMPTY there is foreign content.
  r = decide({ rmdir: () => 'ENOTEMPTY' }, { platform: 'linux' });
  assert.equal(r.result, false); assert.equal(r.slept, 0);
  assert.deepEqual(r.calls, ['rmdir']);
});

test('#265 A: removeDeletedLockDir retries a held directory only while it is the same one, and waits out its pending removal', () => {
  const enoent = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
  // rmdir refused while another process holds the directory itself, then accepted.
  let r = decide({ rmdir: (n) => (n <= 2 ? 'EBUSY' : null), lstat: enoent });
  assert.equal(r.result, true); assert.equal(r.slept, 2);
  // Refused past the bound: thrown, as it always was.
  r = decide({ rmdir: () => 'EPERM' });
  assert.equal(r.error?.code, 'EPERM'); assert.equal(r.slept, DELETE_PENDING_WAIT_MS / 20);
  // #384 #385: the bound exactly, the same for EPERM and EBUSY. Refused through 2,000 ms (every 20 ms, the last at
  // 2,000) and accepted at the next try: that try is never made — the refusal at the bound is thrown.
  for (const code of ['EPERM', 'EBUSY']) {
    const last = DELETE_PENDING_WAIT_MS / 20 + 1;
    r = decide({ rmdir: (n) => (n <= last ? code : null) });
    assert.deepEqual([r.error?.code, r.slept, r.calls.filter((call) => call === 'rmdir').length], [code, DELETE_PENDING_WAIT_MS / 20, last], code);
  }
  // Off the 20 ms grid: refused at 0 and at 1,999 ms — and at 1,999.75 ms — (the second rmdir itself takes the clock
  // there), accepted at the next try. A refusal short of the bound, by a millisecond or a fraction of one, is tried
  // again: removed. A bound shorter by that much throws.
  for (const code of ['EPERM', 'EBUSY']) {
    for (const short of [1, 0.25]) {
      let clock = 0, tries = 0;
      const scripted = scriptedOps({ rmdir: (n) => { tries = n; if (n === 2) clock = DELETE_PENDING_WAIT_MS - short; return n <= 2 ? code : null; }, lstat: enoent });
      let outcome;
      try {
        outcome = removeDeletedLockDir('/lock.d', { dev: 1n, ino: 2n }, { platform: 'win32', ops: scripted.ops, now: () => clock, sleep: (ms) => { clock += ms; } });
      } catch (error) { outcome = `threw ${error.code}`; }
      assert.deepEqual([outcome, tries, clock], [true, 3, DELETE_PENDING_WAIT_MS - short + 20], `${code} ${short} ms short`);
    }
  }
  // The same, called as the reclaim calls it — no options: the default operations (a real directory, its identity read
  // by `fs.statSync`, `fs.rmdirSync` refusing it twice), the default clock (`performance.now()`, moved here by the
  // second rmdir and by the engine's synchronous wait, `Atomics.wait`), `process.platform` stood in as Windows. Refused
  // at the start and again just short of the bound: at 1,999 ms, at 1,999.75 ms, at the largest clock reading below
  // 2,000 ms, and, from a start at 0.75 ms, at the largest below 2,000.75 ms.
  const shortOfBound = [[0, DELETE_PENDING_WAIT_MS - 1], [0, DELETE_PENDING_WAIT_MS - 0.25], [0, below(DELETE_PENDING_WAIT_MS)],
    [0.75, below(0.75 + DELETE_PENDING_WAIT_MS)]];
  for (const [code, origin, second] of ['EPERM', 'EBUSY'].flatMap((code) => shortOfBound.map((times) => [code, ...times]))) {
    const dir = path.join(createOwnedTempDir('holdem-helper-default'), 'lock.d');
    fs.mkdirSync(dir);
    const judged = fs.statSync(dir, { bigint: true });
    let clock = origin, tries = 0;
    const realRmdir = fs.rmdirSync, realNow = performance.now, realWait = Atomics.wait;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    fs.rmdirSync = function rmdirRefused(file, ...rest) {
      if (path.resolve(String(file)) === path.resolve(dir)) {
        tries += 1;
        if (tries === 2) clock = second;
        if (tries <= 2) throw Object.assign(new Error(`${code}: rmdir refused`), { code, syscall: 'rmdir' });
      }
      return realRmdir.call(this, file, ...rest);
    };
    performance.now = () => clock;
    Atomics.wait = (array, index, value, ms) => { clock += ms; return 'timed-out'; };
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    let outcome;
    try {
      outcome = removeDeletedLockDir(dir, { dev: judged.dev, ino: judged.ino });
    } catch (error) { outcome = `threw ${error.code}`; } finally {
      Object.defineProperty(process, 'platform', platform);
      Atomics.wait = realWait;
      performance.now = realNow;
      fs.rmdirSync = realRmdir;
    }
    assert.deepEqual([outcome, tries, clock, fs.existsSync(dir)], [true, 3, second + 20, false], `${code} from ${origin} to ${second}, no options`);
  }
  // And, on that default path, the replacement seen already before the wait — after the first rmdir's refusal,
  // `fs.statSync` reports the same inode number on another device: no wait at all; one rmdir; after `EBUSY` / `EPERM` that
  // very refusal is thrown, after `ENOTEMPTY` there is no removal; the directory is left.
  for (const code of ['EBUSY', 'EPERM', 'ENOTEMPTY']) {
    const dir = path.join(createOwnedTempDir('holdem-helper-default'), 'lock.d');
    fs.mkdirSync(dir);
    const judged = fs.statSync(dir, { bigint: true });
    let clock = 0, rmdirs = 0, waits = 0;
    const realRmdir = fs.rmdirSync, realStat = fs.statSync, realNow = performance.now, realWait = Atomics.wait;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const refusal = Object.assign(new Error(`${code}: rmdir refused`), { code, syscall: 'rmdir' });
    fs.rmdirSync = function rmdirSeen(file, ...rest) {
      if (path.resolve(String(file)) === path.resolve(dir)) { rmdirs += 1; if (rmdirs === 1) throw refusal; }
      return realRmdir.call(this, file, ...rest);
    };
    fs.statSync = function statSeen(file, ...rest) {
      const st = realStat.call(this, file, ...rest);
      if (rmdirs > 0 && path.resolve(String(file)) === path.resolve(dir)) return { ...st, dev: st.dev + (typeof st.dev === 'bigint' ? 1n : 1) };
      return st;
    };
    performance.now = () => clock;
    Atomics.wait = (array, index, value, ms) => { waits += 1; clock += ms; return 'timed-out'; };
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    let outcome;
    try {
      outcome = removeDeletedLockDir(dir, { dev: judged.dev, ino: judged.ino });
    } catch (error) { outcome = error === refusal ? `threw that ${error.code}` : `threw another ${error.code}`; } finally {
      Object.defineProperty(process, 'platform', platform);
      Atomics.wait = realWait;
      performance.now = realNow;
      fs.statSync = realStat;
      fs.rmdirSync = realRmdir;
    }
    assert.deepEqual([outcome, waits, rmdirs, fs.existsSync(dir)], [code === 'ENOTEMPTY' ? false : `threw that ${code}`, 0, 1, true],
      `${code}, another device before the wait, no options`);
  }
  // And, on that default path, the identity unreadable after the wait (`fs.statSync` refusing, EPERM): not the
  // directory judged, so no second rmdir; that refusal (`EBUSY`, `EPERM`) is thrown, the directory left — and for a
  // directory not empty (`ENOTEMPTY`, only deleted names in it), no removal.
  for (const code of ['EBUSY', 'EPERM', 'ENOTEMPTY']) {
    const dir = path.join(createOwnedTempDir('holdem-helper-default'), 'lock.d');
    fs.mkdirSync(dir);
    const judged = fs.statSync(dir, { bigint: true });
    let clock = 0, rmdirs = 0, waits = 0;
    const realRmdir = fs.rmdirSync, realStat = fs.statSync, realNow = performance.now, realWait = Atomics.wait;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const refusal = Object.assign(new Error(`${code}: rmdir refused`), { code, syscall: 'rmdir' });
    fs.rmdirSync = function rmdirSeen(file, ...rest) {
      if (path.resolve(String(file)) === path.resolve(dir)) { rmdirs += 1; if (rmdirs === 1) throw refusal; }
      return realRmdir.call(this, file, ...rest);
    };
    fs.statSync = function statSeen(file, ...rest) {
      if (waits > 0 && path.resolve(String(file)) === path.resolve(dir)) throw Object.assign(new Error('EPERM: stat refused'), { code: 'EPERM', syscall: 'stat' });
      return realStat.call(this, file, ...rest);
    };
    performance.now = () => clock;
    Atomics.wait = (array, index, value, ms) => { waits += 1; clock += ms; return 'timed-out'; };
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    let outcome;
    try {
      outcome = removeDeletedLockDir(dir, { dev: judged.dev, ino: judged.ino });
    } catch (error) { outcome = error === refusal ? `threw that ${error.code}` : `threw another ${error.code}`; } finally {
      Object.defineProperty(process, 'platform', platform);
      Atomics.wait = realWait;
      performance.now = realNow;
      fs.statSync = realStat;
      fs.rmdirSync = realRmdir;
    }
    assert.deepEqual([outcome, waits, rmdirs, fs.existsSync(dir)], [code === 'ENOTEMPTY' ? false : `threw that ${code}`, 1, 1, true], `${code}, unreadable after the wait, no options`);
  }
  // And refused through exactly 2,000 ms on that default path (every try while the default clock reads at most the
  // bound; the clock moved only by the engine's waits), then accepted: the refusal at the bound itself is thrown, after
  // 100 waits and 101 rmdirs, and the directory is left.
  for (const code of ['EPERM', 'EBUSY']) {
    const dir = path.join(createOwnedTempDir('holdem-helper-default'), 'lock.d');
    fs.mkdirSync(dir);
    const judged = fs.statSync(dir, { bigint: true });
    let clock = 0, tries = 0, waits = 0, last = null;
    const realRmdir = fs.rmdirSync, realNow = performance.now, realWait = Atomics.wait;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    fs.rmdirSync = function rmdirRefused(file, ...rest) {
      if (path.resolve(String(file)) === path.resolve(dir)) {
        tries += 1;
        if (clock <= DELETE_PENDING_WAIT_MS) { last = Object.assign(new Error(`${code}: rmdir refused`), { code, syscall: 'rmdir' }); throw last; }
      }
      return realRmdir.call(this, file, ...rest);
    };
    performance.now = () => clock;
    Atomics.wait = (array, index, value, ms) => { waits += 1; clock += ms; return 'timed-out'; };
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    let outcome;
    try {
      outcome = removeDeletedLockDir(dir, { dev: judged.dev, ino: judged.ino });
    } catch (error) { outcome = error === last ? 'threw that refusal' : `threw ${error.code}`; } finally {
      Object.defineProperty(process, 'platform', platform);
      Atomics.wait = realWait;
      performance.now = realNow;
      fs.rmdirSync = realRmdir;
    }
    assert.deepEqual([outcome, waits, tries, clock, fs.existsSync(dir)], ['threw that refusal', 100, 101, DELETE_PENDING_WAIT_MS, true], `${code} to the bound, no options`);
  }
  // A replaced or unreadable directory is not waited on.
  r = decide({ rmdir: () => 'EBUSY', identity: () => ({ dev: 1n, ino: 3n }) });
  assert.equal(r.error?.code, 'EBUSY'); assert.equal(r.slept, 0);
  r = decide({ rmdir: () => 'EPERM', identity: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); } });
  assert.equal(r.error?.code, 'EPERM'); assert.equal(r.slept, 0);
  // Elsewhere, and for any other code, at once.
  r = decide({ rmdir: () => 'EPERM' }, { platform: 'darwin' });
  assert.equal(r.error?.code, 'EPERM'); assert.equal(r.slept, 0);
  r = decide({ rmdir: () => 'EACCES' });
  assert.equal(r.error?.code, 'EACCES'); assert.equal(r.slept, 0);
  // Removed, but the removal still pending behind a holder: the name answers EPERM until it goes.
  let reads = 0;
  r = decide({ rmdir: () => null, lstat: () => { reads += 1; const code = reads <= 3 ? 'EPERM' : 'ENOENT'; throw Object.assign(new Error(code), { code }); } });
  assert.equal(r.result, true); assert.equal(r.slept, 3);
  // A new owner's lock already at that path is not ours to watch.
  r = decide({ rmdir: () => null, lstat: () => ({}) });
  assert.equal(r.result, true); assert.equal(r.slept, 0);
});

test('#265: removeDeletedLockDir never retries its rmdir on a path that came to name another directory while it waited', () => {
  // The first identity read (before the wait) is the judged directory, every later one another.
  const replacedAfterWait = () => { let reads = 0; return () => { reads += 1; return { dev: 1n, ino: reads === 1 ? 2n : 3n }; }; };
  let r = decide({ rmdir: () => 'ENOTEMPTY', identity: replacedAfterWait() });
  assert.equal(r.result, false); assert.equal(r.slept, 1);
  assert.equal(r.calls.filter((call) => call === 'rmdir').length, 1, JSON.stringify(r.calls));
  r = decide({ rmdir: () => 'EBUSY', identity: replacedAfterWait() });
  assert.equal(r.error?.code, 'EBUSY'); assert.equal(r.slept, 1);
  assert.equal(r.calls.filter((call) => call === 'rmdir').length, 1, JSON.stringify(r.calls));
  // Another directory with the same inode number on another device is another directory too: both numbers decide.
  const otherDeviceAfterWait = () => { let reads = 0; return () => { reads += 1; return { dev: reads === 1 ? 1n : 2n, ino: 2n }; }; };
  for (const code of ['ENOTEMPTY', 'EBUSY']) {
    r = decide({ rmdir: () => code, identity: otherDeviceAfterWait() });
    assert.deepEqual([r.result ?? `threw ${r.error?.code}`, r.slept, r.calls.filter((call) => call === 'rmdir').length],
      [code === 'EBUSY' ? 'threw EBUSY' : false, 1, 1], `${code}, the same inode number on another device`);
  }
  // Unreadable after the wait (EPERM): not known to be the same directory, so treated as replaced.
  const unreadableAfterWait = () => { let reads = 0; return () => { reads += 1; if (reads === 1) return { dev: 1n, ino: 2n }; throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); }; };
  r = decide({ rmdir: () => 'ENOTEMPTY', identity: unreadableAfterWait() });
  assert.equal(r.result, false); assert.equal(r.calls.filter((call) => call === 'rmdir').length, 1);
  r = decide({ rmdir: () => 'EPERM', identity: unreadableAfterWait() });
  assert.equal(r.error?.code, 'EPERM'); assert.equal(r.calls.filter((call) => call === 'rmdir').length, 1);
  // The same called as the reclaim calls it — no options: a real directory, `fs.rmdirSync` refusing it once, the default
  // clock and wait driven, `process.platform` stood in as Windows — and after the wait `fs.statSync` reports the same
  // inode number on another device. One rmdir; after `EBUSY` that refusal is thrown, after `ENOTEMPTY` (an empty
  // listing) it is no removal; the directory is left.
  for (const code of ['ENOTEMPTY', 'EBUSY']) {
    const dir = path.join(createOwnedTempDir('holdem-helper-default'), 'lock.d');
    fs.mkdirSync(dir);
    const judged = fs.statSync(dir, { bigint: true });
    let clock = 0, rmdirs = 0, waited = false;
    const realRmdir = fs.rmdirSync, realStat = fs.statSync, realNow = performance.now, realWait = Atomics.wait;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const refusal = Object.assign(new Error(`${code}: rmdir refused`), { code, syscall: 'rmdir' });
    fs.rmdirSync = function rmdirSeen(file, ...rest) {
      if (path.resolve(String(file)) === path.resolve(dir)) { rmdirs += 1; if (rmdirs === 1) throw refusal; }
      return realRmdir.call(this, file, ...rest);
    };
    fs.statSync = function statSeen(file, ...rest) {
      const st = realStat.call(this, file, ...rest);
      if (waited && path.resolve(String(file)) === path.resolve(dir)) return { ...st, dev: st.dev + (typeof st.dev === 'bigint' ? 1n : 1) };
      return st;
    };
    performance.now = () => clock;
    Atomics.wait = (array, index, value, ms) => { clock += ms; waited = true; return 'timed-out'; };
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    let outcome;
    try {
      outcome = removeDeletedLockDir(dir, { dev: judged.dev, ino: judged.ino });
    } catch (error) { outcome = error === refusal ? `threw that ${error.code}` : `threw another ${error.code}`; } finally {
      Object.defineProperty(process, 'platform', platform);
      Atomics.wait = realWait;
      performance.now = realNow;
      fs.statSync = realStat;
      fs.rmdirSync = realRmdir;
    }
    assert.deepEqual([outcome, rmdirs, fs.existsSync(dir)], [code === 'EBUSY' ? 'threw that EBUSY' : false, 1, true], `${code}, another device, no options`);
  }
  // Gone while it waited — another reclaimer finished it: removed, as the retried rmdir's ENOENT says.
  const goneAfterWait = () => { let reads = 0; return () => { reads += 1; return reads === 1 ? { dev: 1n, ino: 2n } : null; }; };
  for (const code of ['ENOTEMPTY', 'EBUSY', 'EPERM']) {
    r = decide({ rmdir: () => code, identity: goneAfterWait() });
    assert.equal(r.result, true, code); assert.equal(r.slept, 1, code);
    assert.equal(r.calls.filter((call) => call === 'rmdir').length, 1, JSON.stringify(r.calls));
  }
  // The same called as the alive branch of a reclaim calls it — two arguments, no options: a real directory,
  // `fs.rmdirSync` refusing it once, the default clock and wait driven, `process.platform` stood in as Windows — and the
  // directory removed for real during the wait. Removed: one rmdir of its own, the directory gone.
  for (const code of ['ENOTEMPTY', 'EBUSY', 'EPERM']) {
    const dir = path.join(createOwnedTempDir('holdem-helper-default'), 'lock.d');
    fs.mkdirSync(dir);
    const judged = fs.statSync(dir, { bigint: true });
    let clock = 0, rmdirs = 0;
    const realRmdir = fs.rmdirSync, realNow = performance.now, realWait = Atomics.wait;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const refusal = Object.assign(new Error(`${code}: rmdir refused`), { code, syscall: 'rmdir' });
    fs.rmdirSync = function rmdirSeen(file, ...rest) {
      if (path.resolve(String(file)) === path.resolve(dir)) { rmdirs += 1; if (rmdirs === 1) throw refusal; }
      return realRmdir.call(this, file, ...rest);
    };
    performance.now = () => clock;
    Atomics.wait = (array, index, value, ms) => { clock += ms; if (fs.existsSync(dir)) realRmdir(dir); return 'timed-out'; };
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    let outcome;
    try {
      outcome = removeDeletedLockDir(dir, { dev: judged.dev, ino: judged.ino });
    } catch (error) { outcome = `threw ${error === refusal ? 'that' : 'another'} ${error.code}`; } finally {
      Object.defineProperty(process, 'platform', platform);
      Atomics.wait = realWait;
      performance.now = realNow;
      fs.rmdirSync = realRmdir;
    }
    assert.deepEqual([outcome, rmdirs, fs.existsSync(dir)], [true, 1, false], `${code}, gone during the wait, no options`);
  }
});

test('#265 A: releaseOwnedLock removes its directory although another process held the pid file across the release', async () => {
  const root = createOwnedTempDir('holdem-release-held');
  const handle = acquireOwnedLock(root, 'held.lock.d');
  const holder = holdOpen(path.join(handle.dir, 'pid'));
  await holder.held;
  releaseOwnedLock(handle);
  assert.equal((await holder.closed).code, 0);
  // Judged after the holder closed: a directory still here now is the empty leftover that
  // every later reader takes as an unknown owner (LOOP_LOCK_UNKNOWN for the loop lock).
  assert.equal(absent(handle.dir), true, 'the released lock directory remains');
  assert.equal(readOwnedLock(root, 'held.lock.d'), null);
  releaseOwnedLock(acquireOwnedLock(root, 'held.lock.d'));
});

test('#265 A: a release waits a bounded time for a held pid file and then leaves the lock fail-closed', {
  skip: WIN32 ? false : 'only Windows keeps a deleted name behind its holder',
}, async (t) => {
  const root = createOwnedTempDir('holdem-release-bound');
  const handle = acquireOwnedLock(root, 'held.lock.d');
  const holder = holdOpen(path.join(handle.dir, 'pid'), { lingerMs: DELETE_PENDING_WAIT_MS + 4000 });
  await holder.held;
  const started = performance.now();
  releaseOwnedLock(handle);
  const elapsed = performance.now() - started;
  if (absent(handle.dir)) {
    await holder.closed;
    assert.equal(DELETE_PENDING, false, 'libuv 1.46 must keep the deleted name');
    t.skip('this file system deletes names at once');
    return;
  }
  assert.ok(elapsed < DELETE_PENDING_WAIT_MS + 1500, `release waited ${Math.round(elapsed)} ms for a holder that outlives its bound`);
  // While the pid is pending the lock cannot even be read: never reclaimed, never taken.
  assert.equal(readOwnedLock(root, 'held.lock.d')?.status, 'unknown');
  assert.throws(() => acquireOwnedLock(root, 'held.lock.d'), { code: 'EPERM' });
  assert.equal((await holder.closed).code, 0);
  // The empty leftover is an unknown owner, never reclaimed by age; only this test removes it.
  assert.deepEqual(fs.readdirSync(handle.dir), []);
  assert.equal(readOwnedLock(root, 'held.lock.d')?.status, 'unknown');
  assert.throws(() => acquireOwnedLock(root, 'held.lock.d'), { code: 'LOCKED' });
  fs.rmdirSync(handle.dir);
});

test('#265 A: a release returns only once its directory is gone although another process held the directory', async (t) => {
  const root = createOwnedTempDir('holdem-release-dir-held');
  const handle = acquireOwnedLock(root, 'held.lock.d');
  const holder = holdOpen(handle.dir, { kind: 'dir' });
  await holder.held;
  releaseOwnedLock(handle);
  // Judged before the holder closes: a removal still pending would refuse the next owner.
  const gone = absent(handle.dir);
  const next = gone ? acquireOwnedLock(root, 'held.lock.d') : null;
  const closed = await holder.closed;
  t.diagnostic(`holder ${closed.out.trim().replace(/\n/g, ' | ')}`);
  assert.equal(closed.code, 0, closed.err);
  assert.equal(gone, true, 'the released directory was still there when release returned');
  releaseOwnedLock(next);
});

test('#265 A: a release never waits on, or removes, an entry that is not its own pid file', async () => {
  const root = createOwnedTempDir('holdem-release-foreign');
  const handle = acquireOwnedLock(root, 'held.lock.d');
  fs.writeFileSync(path.join(handle.dir, 'foreign'), 'x');
  const holder = holdOpen(path.join(handle.dir, 'pid'));
  await holder.held;
  const started = performance.now();
  releaseOwnedLock(handle);
  const elapsed = performance.now() - started;
  assert.equal((await holder.closed).code, 0);
  assert.ok(elapsed < 500, `release waited ${Math.round(elapsed)} ms beside a foreign entry`);
  assert.deepEqual(fs.readdirSync(handle.dir), ['foreign']);
});

// A lock whose owner died: acquired by a child that exits without releasing it.
async function deadOwnedLock(dir, name) {
  const href = new URL('../engine/state.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `import { acquireOwnedLock } from ${JSON.stringify(href)}; acquireOwnedLock(process.argv[1], process.argv[2]);`,
    dir, name], { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (chunk) => { err += chunk; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, err);
  assert.equal(readOwnedLock(dir, name)?.status, 'dead');
}

test('#265 A: a dead lock is reclaimed although another process held its pid file across the reclaim', async () => {
  const root = createOwnedTempDir('holdem-reclaim-held');
  await deadOwnedLock(root, 'held.lock.d');
  const holder = holdOpen(path.join(root, 'held.lock.d', 'pid'));
  await holder.held;
  const handle = acquireOwnedLock(root, 'held.lock.d');
  assert.equal((await holder.closed).code, 0);
  assert.equal(readOwnedLock(root, 'held.lock.d')?.status, 'alive');
  assert.deepEqual(fs.readdirSync(handle.dir), ['pid']);
  releaseOwnedLock(handle);
  assert.equal(absent(handle.dir), true);
});

test('#265 A: a dead lock is reclaimed although another process held its directory across the reclaim', async (t) => {
  const root = createOwnedTempDir('holdem-reclaim-dir-held');
  await deadOwnedLock(root, 'held.lock.d');
  const holder = holdOpen(path.join(root, 'held.lock.d'), { kind: 'dir' });
  await holder.held;
  const handle = acquireOwnedLock(root, 'held.lock.d');
  const closed = await holder.closed;
  t.diagnostic(`holder ${closed.out.trim().replace(/\n/g, ' | ')}`);
  assert.equal(closed.code, 0, closed.err);
  assert.equal(readOwnedLock(root, 'held.lock.d')?.status, 'alive');
  releaseOwnedLock(handle);
  assert.equal(absent(handle.dir), true);
});

test('#265 A: a dead lock is reclaimed although another process held a dead reclaimer\'s aside the sweep removed', async (t) => {
  const root = createOwnedTempDir('holdem-reclaim-orphan-held');
  await deadOwnedLock(root, 'held.lock.d');
  // An orphan aside of a reclaimer that is not running, linked to the stale pid file as a real one is.
  assert.equal(failureCode(() => process.kill(4194300, 0)), 'ESRCH', 'the orphan reclaimer pid must not be running');
  const orphan = path.join(root, 'held.lock.d', 'pid.reclaim.4194300.0badc0de');
  fs.linkSync(path.join(root, 'held.lock.d', 'pid'), orphan);
  const holder = holdOpen(orphan);
  await holder.held;
  const handle = acquireOwnedLock(root, 'held.lock.d');
  const closed = await holder.closed;
  t.diagnostic(`holder ${closed.out.trim().replace(/\n/g, ' | ')}`);
  assert.equal(closed.code, 0, closed.err);
  assert.equal(readOwnedLock(root, 'held.lock.d')?.status, 'alive');
  assert.deepEqual(fs.readdirSync(handle.dir), ['pid']);
  releaseOwnedLock(handle);
  assert.equal(absent(handle.dir), true);
});

for (const [label, held] of [['descriptor', (storeDir) => descriptorPath(storeDir)], ['lock pid file', (storeDir) => path.join(lockPath(storeDir), 'pid')]]) {
  test(`#265 A: a study stop finishes and leaves no lock or descriptor when another process holds the ${label} across its removal`, { timeout: STOP_BUDGET }, async (t) => {
    const { storeDir, handle, api } = await launch(t);
    const holder = holdOpen(held(storeDir));
    await holder.held;
    const result = await api.stopStudyService(storeDir, { expectedInstanceId: handle.instanceId });
    const closed = await holder.closed;
    t.diagnostic(`holder ${closed.out.trim().replace(/\n/g, ' | ')}`);
    assert.deepEqual(result, { stopped: true, alreadyStopped: false });
    // The stop result alone would also accept a dead lock left behind; the service's own
    // cleanup is what removes both.
    assert.equal(absent(descriptorPath(storeDir)), true, 'descriptor left behind');
    assert.equal(absent(lockPath(storeDir)), true, 'study lock left behind');
  });
}

test('#265 A: a service that cannot release its lock within its deadline leaves it dead, and the stop and the next ensure still converge', { timeout: STOP_BUDGET }, async (t) => {
  // The service's stderr goes to the diagnostics log; CI already sets one, a local run gets its own.
  const before = process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS;
  const diagnostics = before ?? createOwnedTempDir('holdem-study-diagnostics');
  const childLog = path.join(diagnostics, 'study-children.log');
  // Only what this test's service appends: the CI log is shared, and pids are reused.
  const logStart = fs.existsSync(childLog) ? fs.statSync(childLog).size : 0;
  process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS = diagnostics;
  let launched;
  try { launched = await launch(t); }
  finally { if (before === undefined) delete process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS; else process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS = before; }
  const { storeDir, handle, api } = launched;
  // Where the deleted name stays behind the holder, held past the service's cleanup deadline (10 s).
  const holder = holdOpen(descriptorPath(storeDir), { lingerMs: 300, pendingLingerMs: 14_000 });
  await holder.held;
  const result = await api.stopStudyService(storeDir, { expectedInstanceId: handle.instanceId });
  const closed = await holder.closed;
  t.diagnostic(`holder ${closed.out.trim().replace(/\n/g, ' | ')}`);
  assert.equal(closed.code, 0, closed.err);
  assert.deepEqual(result, { stopped: true, alreadyStopped: false });
  assert.equal(absent(descriptorPath(storeDir)), true);
  const lock = readOwnedLock(path.join(storeDir, '.training'), 'study.lock.d');
  if (closed.out.includes('seen EPERM')) {
    assert.equal(lock?.status, 'dead', 'a service that gave up its release leaves a dead lock');
    // It retried the held file until its deadline: the last attempt failed on that file (EPERM)
    // or on the spent budget itself (no errno) — never on anything else, such as the RangeError
    // a broken retry clock threw at once. How many attempts fit depends on the runner.
    const appended = fs.readFileSync(childLog).subarray(logStart).toString('utf8');
    const line = appended.split('\n')
      .find((row) => row.startsWith('STUDY_CHILD_CLEANUP_FAILED step=release') && row.endsWith(` pid=${handle.pid}`));
    assert.ok(line, `the service reported no failed release:\n${appended}`);
    t.diagnostic(line);
    assert.match(line, / code=STUDY_DESCRIPTOR_CORRUPT fs=(EPERM|none) /);
  } else {
    assert.equal(lock, null);
  }
  const second = await launch(t, {}, storeDir);
  assert.notEqual(second.handle.instanceId, handle.instanceId);
});

test('#265 A: only a Windows EPERM or EBUSY from a file call earns a cleanup step another attempt', async () => {
  const { transientCleanupError } = await service();
  const coded = (fsCode) => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode });
  for (const code of ['EPERM', 'EBUSY']) {
    assert.equal(transientCleanupError(coded(code), 'win32'), true, code);
    assert.equal(transientCleanupError(Object.assign(new Error(code), { code }), 'win32'), true, `raw ${code}`);
    assert.equal(transientCleanupError(coded(code), 'linux'), false, `${code} is permanent on POSIX`);
    assert.equal(transientCleanupError(coded(code), 'darwin'), false, `${code} is permanent on macOS`);
  }
  for (const error of [coded('EACCES'), coded('ENOTDIR'), coded(undefined), new Error('STUDY_IDENTITY_MISMATCH'),
    Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT'), { code: 'STUDY_DESCRIPTOR_CORRUPT' }), null, undefined]) {
    assert.equal(transientCleanupError(error, 'win32'), false, String(error?.fsCode ?? error?.message));
  }
});

test('#265 A: a cleanup step retries only a transient failure, inside one deadline, and reports how it ended', async () => {
  const { runCleanupStep } = await service();
  const transient = () => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT fs=EPERM'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' });
  const run = async (fn, { deadline = 1000, platform = 'win32' } = {}) => {
    let clock = 0;
    const lines = [];
    const ok = await runCleanupStep('release', fn, { deadline, platform, now: () => clock,
      wait: async (ms) => { clock += ms; }, report: (line) => lines.push(line) });
    return { ok, lines, clock };
  };
  let tries = 0;
  let r = await run(() => { tries += 1; if (tries < 3) throw transient(); });
  assert.equal(r.ok, true); assert.equal(tries, 3); assert.deepEqual(r.lines, []);
  // Every retry runs under the deadline, on the same clock: its proofs and stat calls see what is
  // left of it, and fail once it is spent.
  const budgets = [];
  tries = 0;
  r = await run(() => {
    tries += 1;
    try { budgets.push(platformTimeout(15_000)); } catch (error) { budgets.push(error.code); }
    if (tries < 2) throw transient();
  }, { deadline: 5_000 });
  assert.deepEqual(budgets, [15_000, 4_950], 'the first attempt keeps the bounds it always had');
  // A failure that is not a held file ends the step at once, reported.
  tries = 0;
  r = await run(() => { tries += 1; throw Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT own lock absent'), { code: 'STUDY_DESCRIPTOR_CORRUPT' }); });
  assert.equal(r.ok, false); assert.equal(tries, 1);
  assert.deepEqual(r.lines, [`STUDY_CHILD_CLEANUP_FAILED step=release code=STUDY_DESCRIPTOR_CORRUPT fs=none tries=1 pid=${process.pid}\n`]);
  // A held file that outlasts the deadline: retried until it is spent, then reported.
  tries = 0;
  r = await run(() => { tries += 1; throw transient(); }, { deadline: 200 });
  assert.equal(r.ok, false); assert.equal(tries, 5); assert.equal(r.clock, 200);
  assert.deepEqual(r.lines, [`STUDY_CHILD_CLEANUP_FAILED step=release code=STUDY_DESCRIPTOR_CORRUPT fs=EPERM tries=5 pid=${process.pid}\n`]);
  // POSIX: EPERM is a refusal, never retried.
  tries = 0;
  r = await run(() => { tries += 1; throw transient(); }, { platform: 'linux' });
  assert.equal(r.ok, false); assert.equal(tries, 1);
  // The two steps of a stop share one deadline: what the first spends, the second cannot retry with.
  let clock = 0;
  const lines = [];
  const shared = { deadline: 120, platform: 'win32', now: () => clock, wait: async (ms) => { clock += ms; }, report: (line) => lines.push(line) };
  let first = 0, second = 0;
  assert.equal(await runCleanupStep('descriptor', () => { first += 1; if (first < 3) throw transient(); }, shared), true);
  assert.equal(await runCleanupStep('release', () => { second += 1; throw transient(); }, shared), false);
  assert.deepEqual([first, second, clock], [3, 2, 120]);
  assert.deepEqual(lines, [`STUDY_CHILD_CLEANUP_FAILED step=release code=STUDY_DESCRIPTOR_CORRUPT fs=EPERM tries=2 pid=${process.pid}\n`]);
});

test('#265 A: a cleanup retry on the default clock reads its deadline without recursing', async () => {
  const { runCleanupStep } = await service();
  const transient = () => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT fs=EPERM'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' });
  const budgets = [];
  const lines = [];
  let tries = 0;
  const ok = await runCleanupStep('release', () => {
    tries += 1;
    budgets.push(platformTimeout(15_000));
    if (tries < 2) throw transient();
  }, { deadline: platformNow() + 5_000, platform: 'win32', report: (line) => lines.push(line) });
  assert.deepEqual(lines, []);
  assert.equal(ok, true);
  assert.equal(budgets[0], 15_000);
  assert.ok(budgets[1] > 0 && budgets[1] <= 5_000, `the retry ran with ${budgets[1]} ms`);
  // Without a clock of its own a cleanup step keeps the clock already in force, an outer test
  // clock included, and a retry that reaches the deadline fails on the spent budget (no errno).
  let clock = 0;
  const seen = [];
  tries = 0;
  const outer = await withPlatformDeadline(10_000, () => runCleanupStep('release', () => {
    tries += 1;
    seen.push(platformTimeout(15_000));
    throw transient();
  }, { deadline: 100, platform: 'win32', wait: async (ms) => { clock += ms; }, report: (line) => lines.push(line) }), { now: () => clock });
  assert.equal(outer, false);
  assert.deepEqual(seen, [10_000, 50], 'the first attempt sees the outer budget, the retry what is left of its deadline');
  assert.deepEqual(lines, [`STUDY_CHILD_CLEANUP_FAILED step=release code=STUDY_DESCRIPTOR_CORRUPT fs=none tries=3 pid=${process.pid}\n`]);
  assert.equal(clock, 100);
});

test('#265 A: a transaction keeps its body\'s errno when its after-proof fails too, and a proof keeps the errno of a path it could not stat', async () => {
  const { aclTransaction } = await service();
  const root = createOwnedTempDir('holdem-acl-errno');
  const ctx = { root, training: path.join(root, '.training') };
  const held = Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT fs=EPERM'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' });
  let proofs = 0;
  const beforeOnly = (entries, { onUnproven }) => { proofs += 1; if (proofs === 1) return true; onUnproven('acl:after'); return false; };
  assert.throws(() => aclTransaction(ctx, () => { throw held; }, { platform: 'win32', prove: beforeOnly }), (error) => error === held);
  assert.equal(proofs > 1, true, 'the after-proof still ran');
  proofs = 0;
  // A body that succeeded still fails on its after-proof, as before.
  assert.throws(() => aclTransaction(ctx, () => 'done', { platform: 'win32', prove: beforeOnly }),
    (error) => error.code === 'STUDY_DESCRIPTOR_CORRUPT' && error.fsCode === undefined);
  const unstatable = (entries, { onUnproven }) => { onUnproven('error:EPERM'); return false; };
  assert.throws(() => aclTransaction(ctx, () => 'never', { platform: 'win32', prove: unstatable }),
    (error) => error.code === 'STUDY_DESCRIPTOR_CORRUPT' && error.fsCode === 'EPERM');
  const refused = (entries, { onUnproven }) => { onUnproven('acl:refused'); return false; };
  assert.throws(() => aclTransaction(ctx, () => 'never', { platform: 'win32', prove: refused }),
    (error) => error.code === 'STUDY_DESCRIPTOR_CORRUPT' && error.fsCode === undefined);
});

test('#265 A: a dead owner that left only its lock is stopped for inspect and stop, and a later ensure replaces it', { timeout: STOP_BUDGET }, async (t) => {
  const first = await launch(t);
  const api = await service();
  await api.stopStudyService(first.storeDir, { expectedInstanceId: first.handle.instanceId });
  assert.equal(absent(lockPath(first.storeDir)), true);
  await deadOwnedLock(path.join(first.storeDir, '.training'), 'study.lock.d');
  assert.equal(absent(descriptorPath(first.storeDir)), true);
  assert.deepEqual(await api.inspectStudyService(first.storeDir), { status: 'stopped' });
  assert.deepEqual(await api.stopStudyService(first.storeDir, { expectedInstanceId: randomUUID() }), { stopped: true, alreadyStopped: true });
  const second = await launch(t, {}, first.storeDir);
  assert.notEqual(second.handle.instanceId, first.handle.instanceId);
  assert.equal((await api.inspectStudyService(first.storeDir)).instanceId, second.handle.instanceId);
});

// #319 F4: a refused file names the check that refused it — never its path. A dead owner's pid
// file with a second name is refused by its link count, before any ACL proof.
test('#319 F4: a refused lock pid file names the failed check in the error detail, never the path', { timeout: STOP_BUDGET }, async (t) => {
  const first = await launch(t);
  const api = await service();
  await api.stopStudyService(first.storeDir, { expectedInstanceId: first.handle.instanceId });
  await deadOwnedLock(path.join(first.storeDir, '.training'), 'study.lock.d');
  const second = path.join(first.storeDir, 'pid-second-name');
  fs.linkSync(path.join(lockPath(first.storeDir), 'pid'), second);
  t.after(() => fs.rmSync(second, { force: true }));
  for (const call of [() => api.inspectStudyService(first.storeDir),
    () => api.stopStudyService(first.storeDir, { expectedInstanceId: first.handle.instanceId })]) {
    const error = await call().then(() => null, (failure) => failure);
    assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT', String(error?.stack ?? error));
    assert.match(error.message, /^STUDY_DESCRIPTOR_CORRUPT read:before:nlink$/);
  }
});

test('#319 F4: a proof refusal keeps its kind, status and errno but no path or SID', async () => {
  const { proofRefusalToken } = await service();
  const file = 'C:\\Users\\runner admin\\AppData\\Local\\Temp\\store\\.training\\study.lock.d\\pid';
  const cases = [
    [`powershell:status=null error=ETIMEDOUT stderr=${file}`, 'proof-powershell-null-ETIMEDOUT'],
    ['powershell:status=1 error=none stderr=Access denied', 'proof-powershell-1-none'],
    [`acl:${file} {"user":"S-1-5-21-1","owner":"S-1-5-21-2","rules":[]}`, 'proof-acl'],
    [`shape:${file}`, 'proof-shape'],
    ['proofs:0/3', 'proof-proofs'],
    ['error:SyntaxError', 'proof-error-SyntaxError'],
    ['error:C:\\secret path', 'proof-error-unknown'],
    [`stat:${file} ENOENT`, 'proof-stat-ENOENT'],
    [`mode:/tmp/x 644`, 'proof-mode'],
    ['something else', 'proof-unknown'],
    [null, 'proof-unknown'],
  ];
  for (const [reason, token] of cases) {
    assert.equal(proofRefusalToken(reason), token, String(reason));
    assert.match(token, /^[A-Za-z0-9_-]+$/);
  }
});

test('#265 A: a live owner without a descriptor is never reported stopped', { timeout: STOP_BUDGET }, async (t) => {
  const { storeDir, handle, api } = await launch(t);
  await api.stopStudyService(storeDir, { expectedInstanceId: handle.instanceId });
  // This process holds the lock and publishes nothing: a live owner before its first publish.
  const own = acquireOwnedLock(path.join(storeDir, '.training'), 'study.lock.d');
  try {
    assert.equal(readOwnedLock(path.join(storeDir, '.training'), 'study.lock.d')?.status, 'alive');
    // Under a short outer budget both calls wait for a publish that never comes and fail.
    const budget = WIN32 ? 20_000 : 2_000;
    await assert.rejects(withPlatformDeadline(platformNow() + budget, () => api.inspectStudyService(storeDir)), { code: 'STUDY_DESCRIPTOR_CORRUPT' });
    await assert.rejects(withPlatformDeadline(platformNow() + budget,
      () => api.stopStudyService(storeDir, { expectedInstanceId: handle.instanceId })), { code: 'STUDY_DESCRIPTOR_CORRUPT' });
  } finally { releaseOwnedLock(own); }
});

test('#265 A: a lock directory without a readable owner still fails closed for inspect and stop', { timeout: STOP_BUDGET }, async (t) => {
  const { storeDir, handle, api } = await launch(t);
  await api.stopStudyService(storeDir, { expectedInstanceId: handle.instanceId });
  fs.mkdirSync(lockPath(storeDir));
  t.after(() => fs.rmSync(lockPath(storeDir), { recursive: true, force: true }));
  await assert.rejects(api.inspectStudyService(storeDir), { code: 'STUDY_DESCRIPTOR_CORRUPT' });
  await assert.rejects(api.stopStudyService(storeDir, { expectedInstanceId: handle.instanceId }), { code: 'STUDY_DESCRIPTOR_CORRUPT' });
  assert.deepEqual(fs.readdirSync(lockPath(storeDir)), [], 'an unknown owner is preserved');
});

// #265: the short mutex (withNamedLock, withMutation, runExclusive) — publish.lock.d, which every
// coach-control and publish child takes, .mutex, the training and drill locks. Its waiters poll the
// owner's pid file every retry, so on a contended lock a waiter often has it open when the owner
// releases. Before libuv 1.49 on Windows that leaves the name pending behind the waiter: a release
// that took the directory's ENOTEMPTY as final left an empty directory, which every waiter then takes
// for a lock inside its mkdir→pid window until it is 6 s old (MUTEX_STALE_MS) — past the 3 s default
// wait, and a 6 s stall for a coach child under a finalization deadline. A third process opening the
// pending name meanwhile got EPERM, and its acquire threw it.
const STATE_HREF = new URL('../engine/state.js', import.meta.url).href;

// Takes the mutex `name` under `root` once, polling every `retryMs`, and reports how it went. It
// starts once `go` exists: registering the child can take a while on Windows (a synchronous identity
// probe), and its deadline must not run before the test is ready to act on it.
const WAITER = `
import fs from 'node:fs';
import { withNamedLock } from ${JSON.stringify(STATE_HREF)};
import { performance } from 'node:perf_hooks';
const [root, name, retryMs, timeoutMs, go] = process.argv.slice(1);
while (!fs.existsSync(go)) await new Promise((resolve) => setTimeout(resolve, 2));
process.stdout.write('waiting\\n');
const started = performance.now();
try {
  await withNamedLock(root, name, () => {}, { retryMs: Number(retryMs), timeoutMs: Number(timeoutMs) });
  process.stdout.write('acquired ' + Math.round(performance.now() - started) + '\\n');
} catch (error) {
  process.stdout.write('failed ' + (error.code ?? error.message) + ' ' + Math.round(performance.now() - started) + '\\n');
}`;

function waitForMutex(root, name, { retryMs = 5, timeoutMs = 15_000 } = {}) {
  const go = path.join(root, `waiter-go-${randomUUID()}`);
  const child = registerOwnedProcess(spawn(process.execPath, ['--input-type=module', '-e', WAITER, root, name, String(retryMs), String(timeoutMs), go],
    { stdio: ['ignore', 'pipe', 'pipe'] }), 'short mutex waiter');
  fs.writeFileSync(go, '');
  let out = '', err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const closed = new Promise((resolve) => child.on('close', (code) => resolve({ code, out, err })));
  const waiting = new Promise((resolve, reject) => {
    child.stdout.on('data', () => { if (out.includes('waiting\n')) resolve(); });
    closed.then(({ code }) => reject(new Error(`waiter exited ${code} before waiting: ${err}`)));
  });
  return { waiting, closed };
}

test('#265 short mutex: a release leaves no lock directory although another process held its pid file across it', async (t) => {
  const root = createOwnedTempDir('holdem-mutex-release-held');
  const dir = path.join(root, 'held.lock.d');
  let holder;
  await withNamedLock(root, 'held.lock.d', async () => {
    holder = holdOpen(path.join(dir, 'pid'), { lingerMs: 300 });
    await holder.held;
  });
  const closed = await holder.closed;
  t.diagnostic(`holder ${closed.out.trim().replace(/\n/g, ' | ')}`);
  assert.equal(closed.code, 0, closed.err);
  // Judged after the holder closed: what is still here is the empty leftover.
  assert.equal(absent(dir), true, `the released lock directory remains: [${fs.existsSync(dir) ? fs.readdirSync(dir).join(',') : ''}]`);
  // The next owner, on the default 3 s wait, takes it at once.
  const started = performance.now();
  await withNamedLock(root, 'held.lock.d', () => {});
  assert.ok(performance.now() - started < 1000, `the next acquire waited ${Math.round(performance.now() - started)} ms`);
});

test('#265 short mutex: a waiter that meets the pid file pending deletion behind another reader waits for the release instead of failing', async (t) => {
  const root = createOwnedTempDir('holdem-mutex-waiter-pending');
  const dir = path.join(root, 'held.lock.d');
  let holder, waiter;
  await withNamedLock(root, 'held.lock.d', async () => {
    // The reader keeps the deleted name for a second; the waiter polls through all of it.
    holder = holdOpen(path.join(dir, 'pid'), { lingerMs: 1000 });
    await holder.held;
    waiter = waitForMutex(root, 'held.lock.d');
    await waiter.waiting;
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  const [held, waited] = await Promise.all([holder.closed, waiter.closed]);
  t.diagnostic(`holder ${held.out.trim().replace(/\n/g, ' | ')}; waiter ${waited.out.trim().replace(/\n/g, ' | ')}`);
  assert.equal(held.code, 0, held.err);
  assert.equal(waited.code, 0, waited.err);
  const result = /^(acquired|failed) (\S+)(?: (\d+))?$/m.exec(waited.out);
  assert.equal(result?.[1], 'acquired', `the waiter failed: ${waited.out.trim()}`);
  // Not the 6 s staleness of an empty leftover: the release itself made way.
  assert.ok(Number(result[2]) < 5000, `the waiter waited ${result[2]} ms`);
  assert.equal(absent(dir), true);
});

test('#265 short mutex: a pid file pending past the waiter\'s deadline still fails it with that EPERM', {
  skip: WIN32 ? false : 'only Windows keeps a deleted name behind its holder',
}, async (t) => {
  const root = createOwnedTempDir('holdem-mutex-pending-bound');
  const dir = path.join(root, 'held.lock.d');
  let holder;
  await withNamedLock(root, 'held.lock.d', async () => {
    holder = holdOpen(path.join(dir, 'pid'), { lingerMs: 300, pendingLingerMs: DELETE_PENDING_WAIT_MS + 6000 });
    await holder.held;
  });
  try {
    if (absent(path.join(dir, 'pid'))) {
      assert.equal(DELETE_PENDING, false, 'libuv 1.46 must keep the deleted name');
      t.skip('this file system deletes names at once');
      return;
    }
    // The name is still pending: a waiter retries it to its deadline, and then fails as it always did.
    const started = performance.now();
    await assert.rejects(withNamedLock(root, 'held.lock.d', () => {}, { timeoutMs: 1000, retryMs: 20 }), { code: 'EPERM' });
    const elapsed = performance.now() - started;
    assert.ok(elapsed >= 900 && elapsed < 3000, `the waiter gave up after ${Math.round(elapsed)} ms, against a 1000 ms deadline`);
  } finally {
    assert.equal((await holder.closed).code, 0);
    try { fs.rmdirSync(dir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
});

test('#265 short mutex: a waiter whose last round finds a lock it may not take fails LOCKED, though earlier rounds met a pending pid', {
  skip: WIN32 ? false : 'only Windows keeps a deleted name behind its holder',
}, async (t) => {
  const root = createOwnedTempDir('holdem-mutex-pending-then-held');
  const dir = path.join(root, 'held.lock.d');
  let holder;
  // The holder keeps the deleted pid past the release's bound until this test ends it.
  await withNamedLock(root, 'held.lock.d', async () => {
    holder = holdOpen(path.join(dir, 'pid'), { lingerMs: 300, pendingLingerMs: 60_000 });
    await holder.held;
  });
  try {
    if (absent(path.join(dir, 'pid'))) {
      assert.equal(DELETE_PENDING, false, 'libuv 1.46 must keep the deleted name');
      t.skip('this file system deletes names at once');
      return;
    }
    // A waiter in another process polls the pending pid; then the holder ends, which leaves the
    // empty directory no waiter may take before it is 6 s old, well past the waiter's 3 s.
    const waiter = waitForMutex(root, 'held.lock.d', { retryMs: 20, timeoutMs: 3000 });
    await waiter.waiting;
    await new Promise((resolve) => setTimeout(resolve, 300));
    holder.child.kill();
    await holder.closed;
    const waited = await waiter.closed;
    t.diagnostic(`waiter ${waited.out.trim().replace(/\n/g, ' | ')}`);
    assert.equal(waited.code, 0, waited.err);
    assert.match(waited.out, /^failed LOCKED \d+$/m);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    holder.child.kill();
    await holder.closed;
    try { fs.rmdirSync(dir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
});

// A dead owner's short lock: its one-line pid names a process that is not running.
function deadShortLock(root, name) {
  assert.equal(failureCode(() => process.kill(4194300, 0)), 'ESRCH', 'the dead owner pid must not be running');
  fs.mkdirSync(path.join(root, name));
  fs.writeFileSync(path.join(root, name, 'pid'), '4194300');
}

test('#265 short mutex: a reclaim step that fails is thrown at once, never retried as a pending read', async () => {
  const root = createOwnedTempDir('holdem-mutex-reclaim-step');
  deadShortLock(root, 'held.lock.d');
  let entered = false, linked = 0;
  // Past the judgement, with the stale pid pinned by this reclaimer's aside: a step that fails here
  // is a failed reclaim, not a name in the middle of its deletion.
  await assert.rejects(withNamedLock(root, 'held.lock.d', () => { entered = true; }, {
    timeoutMs: 3000,
    hooks: {
      afterLink: (lockDir, aside) => { linked += fs.existsSync(aside) ? 1 : 0; },
      beforeUnlinkPid: () => { throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM', syscall: 'unlink' }); },
    },
  }), { code: 'EPERM', syscall: 'unlink' });
  assert.equal(entered, false);
  // Once, after the aside was linked: a retry would have judged and linked again.
  assert.equal(linked, 1, 'the failure was retried, or came before the aside was linked');
  // Nothing was half-removed: the stale pid is where it was, and the aside is gone.
  assert.deepEqual(fs.readdirSync(path.join(root, 'held.lock.d')), ['pid']);
  // Without the failure the same stale lock is reclaimed.
  await withNamedLock(root, 'held.lock.d', () => { entered = true; });
  assert.equal(entered, true);
  assert.equal(absent(path.join(root, 'held.lock.d')), true);
});

test('#265 short mutex: a release never waits on, or removes, an entry that is not its own pid file', async () => {
  const root = createOwnedTempDir('holdem-mutex-release-foreign');
  const dir = path.join(root, 'held.lock.d');
  let holder, started;
  await withNamedLock(root, 'held.lock.d', async () => {
    fs.writeFileSync(path.join(dir, 'foreign'), 'x');
    holder = holdOpen(path.join(dir, 'pid'));
    await holder.held;
    started = performance.now();
  });
  const elapsed = performance.now() - started;
  assert.equal((await holder.closed).code, 0);
  assert.ok(elapsed < 500, `release waited ${Math.round(elapsed)} ms beside a foreign entry`);
  assert.deepEqual(fs.readdirSync(dir), ['foreign']);
});

// Ordinary contention, no holder: the waiters themselves are the readers. Every contender starts
// once all of them are ready, then runs `cycles` cycles; `maxMs` is only a watchdog on starting
// another (the last acquire may still take its timeout). An error is counted under where it was
// thrown (acquire or release — the body only spins) and its code and syscall.
const CONTENDER = `
import fs from 'node:fs';
import { withNamedLock } from ${JSON.stringify(STATE_HREF)};
import { performance } from 'node:perf_hooks';
const [root, name, cycles, maxMs, go] = process.argv.slice(1);
process.stdout.write('ready\\n');
while (!fs.existsSync(go)) await new Promise((resolve) => setTimeout(resolve, 2));
const errors = {};
let done = 0, maxWait = 0;
const end = performance.now() + Number(maxMs);
while (done < Number(cycles) && performance.now() < end) {
  const started = performance.now();
  let entered = false;
  try {
    await withNamedLock(root, name, () => {
      entered = true;
      maxWait = Math.max(maxWait, performance.now() - started);
      const until = performance.now() + 1;
      while (performance.now() < until);
    }, { retryMs: 5, timeoutMs: 20000 });
    done += 1;
  } catch (error) {
    const key = (entered ? 'release' : 'acquire') + ':' + (error.code ?? 'ERROR') + ':' + (error.syscall ?? '-');
    errors[key] = (errors[key] ?? 0) + 1;
  }
  await new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 10)));
}
process.stdout.write(JSON.stringify({ done, errors, maxWait: Math.round(maxWait) }) + '\\n');`;

const CONTENDER_CYCLES = 60;

test('#265 short mutex: contending processes do not fail on each other\'s reads of the pid file', { timeout: 150_000 }, async (t) => {
  const root = createOwnedTempDir('holdem-mutex-contention');
  const go = path.join(root, 'go');
  const runs = Array.from({ length: 4 }, () => {
    const child = registerOwnedProcess(spawn(process.execPath, ['--input-type=module', '-e', CONTENDER, root, 'busy.lock.d', String(CONTENDER_CYCLES), '60000', go],
      { stdio: ['ignore', 'pipe', 'pipe'] }), 'short mutex contender');
    let out = '', err = '';
    const closed = new Promise((resolve) => child.on('close', (code) => resolve({ code, out, err })));
    const ready = new Promise((resolve, reject) => {
      child.stdout.on('data', (chunk) => { out += chunk; if (out.includes('ready\n')) resolve(); });
      closed.then(({ code }) => reject(new Error(`contender exited ${code} before it was ready: ${err}`)));
    });
    child.stderr.on('data', (chunk) => { err += chunk; });
    return { ready, closed };
  });
  await Promise.all(runs.map((run) => run.ready));
  fs.writeFileSync(go, '');
  const results = await Promise.all(runs.map((run) => run.closed));
  const reports = results.map(({ code, out, err }) => { assert.equal(code, 0, err); return JSON.parse(out.slice(out.indexOf('ready\n') + 6)); });
  t.diagnostic(`contenders ${JSON.stringify(reports)}`);
  // The waits are a diagnostic: the lock is not fair, so no bound on them is a correctness check
  // (the empty leftover's 6 s stall — 5990–6030 ms in the Windows Node 20 RED — is pinned by the
  // deterministic tests above).
  for (const report of reports) {
    assert.deepEqual(report.errors, {}, `a contender failed: ${JSON.stringify(reports)}`);
    assert.equal(report.done, CONTENDER_CYCLES, `a contender did not finish: ${JSON.stringify(reports)}`);
  }
  assert.equal(absent(path.join(root, 'busy.lock.d')), true);
});

// #306: two readers of a lock's pid file that took a name pending deletion for a verdict. The
// pending name is a release (or a reclaim) in progress, not an owner: its owner is gone or going.
// finalize-cutoff's check for a live publish.lock.d holder read it as one (lock_held), and a study
// client failed an ensure whose own service child was reclaiming a dead owner's lock.
test('#306: hasLiveLockHolder takes a pid file pending deletion behind another reader for the release it is', async (t) => {
  const gameDir = createOwnedTempDir('holdem-306-holder-pending');
  const pidFile = path.join(gameDir, LOCK_NAME, 'pid');
  fs.mkdirSync(path.dirname(pidFile));
  // A live pid: this owner is releasing, exactly as a publisher does when it leaves.
  fs.writeFileSync(pidFile, `${process.pid}\n`);
  const holder = holdOpen(pidFile, { lingerMs: 300, pendingLingerMs: 1000 });
  await holder.held;
  fs.unlinkSync(pidFile);
  const pending = failureCode(() => fs.lstatSync(pidFile)) === 'EPERM';
  const started = performance.now();
  const held = hasLiveLockHolder(gameDir);
  const elapsed = performance.now() - started;
  const closed = await holder.closed;
  t.diagnostic(`pending=${pending} elapsed=${Math.round(elapsed)} holder ${closed.out.trim().replace(/\n/g, ' | ')}`);
  assert.equal(closed.code, 0, closed.err);
  if (!pending) assert.equal(DELETE_PENDING, false, 'libuv 1.46 must keep the deleted name');
  assert.equal(held, false, 'a pid file pending deletion was taken for a live lock holder');
  // A lock the release left behind is still a holder's while its pid answers.
  fs.writeFileSync(pidFile, `${process.pid}\n`);
  assert.equal(hasLiveLockHolder(gameDir), true);
});

test('#306: hasLiveLockHolder retries only a Windows EPERM read of the pid file, within its bound', () => {
  const gameDir = createOwnedTempDir('holdem-306-holder-decision');
  const coded = (code) => () => Object.assign(new Error(code), { code });
  let clock = 0;
  const sleep = (ms) => { clock += ms; };
  const now = () => clock;
  const reads = (...steps) => {
    const calls = { n: 0 };
    const readFile = () => {
      const step = steps[Math.min(calls.n, steps.length - 1)];
      calls.n += 1;
      if (typeof step === 'function') throw step();
      return step;
    };
    return Object.assign(readFile, { calls });
  };
  // A release that finished, and a reclaim whose next owner is alive.
  assert.equal(hasLiveLockHolder(gameDir, { platform: 'win32', readFile: reads(coded('EPERM'), coded('EPERM'), coded('ENOENT')), sleep, now }), false);
  assert.equal(hasLiveLockHolder(gameDir, { platform: 'win32', readFile: reads(coded('EPERM'), `${process.pid}\n`), sleep, now }), true);
  // Unreadable to the end of the bound: held, after waiting no longer than the bound.
  clock = 0;
  const stuck = reads(coded('EPERM'));
  assert.equal(hasLiveLockHolder(gameDir, { platform: 'win32', readFile: stuck, sleep, now }), true);
  assert.ok(clock >= DELETE_PENDING_WAIT_MS && clock < DELETE_PENDING_WAIT_MS + 100, `waited ${clock} ms`);
  assert.ok(stuck.calls.n > 1);
  // A shorter caller bound is kept; a longer one is capped.
  clock = 0;
  assert.equal(hasLiveLockHolder(gameDir, { platform: 'win32', readFile: reads(coded('EPERM')), sleep, now, waitMs: 100 }), true);
  assert.ok(clock >= 100 && clock < 200, `waited ${clock} ms`);
  clock = 0;
  assert.equal(hasLiveLockHolder(gameDir, { platform: 'win32', readFile: reads(coded('EPERM')), sleep, now, waitMs: 60_000 }), true);
  assert.ok(clock < DELETE_PENDING_WAIT_MS + 100, `waited ${clock} ms`);
  // Elsewhere an EPERM read is no pending name: held at once, read once.
  const posix = reads(coded('EPERM'));
  assert.equal(hasLiveLockHolder(gameDir, { platform: 'linux', readFile: posix, sleep, now }), true);
  assert.equal(posix.calls.n, 1);
  // Any other failure is thrown, never retried.
  const failing = reads(coded('EIO'));
  assert.throws(() => hasLiveLockHolder(gameDir, { platform: 'win32', readFile: failing, sleep, now }), { code: 'EIO' });
  assert.equal(failing.calls.n, 1);
  // A live process this user may not signal (kill(0) EPERM) is held at once: read once, no wait.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    clock = 0;
    const init = reads('1\n');
    assert.equal(hasLiveLockHolder(gameDir, { platform: 'win32', readFile: init, sleep, now }), true);
    assert.equal(init.calls.n, 1);
    assert.equal(clock, 0);
  }
  // Unchanged: no pid file and an unparsable one are no holder.
  assert.equal(hasLiveLockHolder(gameDir), false);
  assert.equal(hasLiveLockHolder(gameDir, { readFile: reads('not-a-pid\n') }), false);
});

// #384: a program that holds the pid file without sharing reads (a scanner, a backup tool) makes the read fail EBUSY on
// Windows until it lets go. That says nothing about the lock's owner: the read is tried again within the same bound,
// and a pid file still unreadable at the end is reported held.
test('#384: hasLiveLockHolder reads a Windows sharing violation again within its bound, and answers held if it lasts', (t) => {
  const gameDir = createOwnedTempDir('holdem-384-holder-busy');
  const busy = Object.assign(new Error('EBUSY'), { code: 'EBUSY', syscall: 'open' });
  let clock = 0;
  const sleep = (ms) => { clock += ms; };
  const now = () => clock;
  const reads = (...steps) => {
    const calls = { n: 0 };
    const readFile = () => {
      const step = steps[Math.min(calls.n, steps.length - 1)];
      calls.n += 1;
      if (step === busy) throw busy;
      if (step instanceof Error) throw step;
      return step;
    };
    return Object.assign(readFile, { calls });
  };
  // The dead pid below is dead here.
  assert.equal(failureCode(() => process.kill(4194300, 0)), 'ESRCH');
  // Let go of in time: the pid file is read and judged — no holder (gone, or a dead pid), or the live owner.
  const gone = reads(busy, busy, Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
  assert.equal(hasLiveLockHolder(gameDir, { platform: 'win32', readFile: gone, sleep, now }), false);
  assert.equal(gone.calls.n, 3);
  assert.equal(hasLiveLockHolder(gameDir, { platform: 'win32', readFile: reads(busy, '4194300\n'), sleep, now }), false);
  assert.equal(hasLiveLockHolder(gameDir, { platform: 'win32', readFile: reads(busy, `${process.pid}\n`), sleep, now }), true);
  // Held to the end of the bound: held, after waiting no longer than the bound.
  clock = 0;
  const stuck = reads(busy);
  assert.equal(hasLiveLockHolder(gameDir, { platform: 'win32', readFile: stuck, sleep, now }), true);
  assert.ok(clock >= DELETE_PENDING_WAIT_MS && clock < DELETE_PENDING_WAIT_MS + 100, `waited ${clock} ms`);
  assert.ok(stuck.calls.n > 1);
  // A sharing violation and a pending deletion in turn share one bound: the refusal turns into a pending deletion near
  // the end of the bound, and a reader that started a bound afresh then would wait nearly twice as long.
  clock = 0;
  const pendingDeletion = Object.assign(new Error('EPERM'), { code: 'EPERM' });
  const mixed = () => { throw clock < DELETE_PENDING_WAIT_MS - 40 ? busy : pendingDeletion; };
  assert.equal(hasLiveLockHolder(gameDir, { platform: 'win32', readFile: mixed, sleep, now }), true);
  assert.ok(clock >= DELETE_PENDING_WAIT_MS && clock < DELETE_PENDING_WAIT_MS + 100, `waited ${clock} ms`);
  // The bound to the millisecond, for each code: the reads fall every 20 ms (the wait's own interval) from 0, so one
  // falls at 2,000 ms exactly. Refused there, the answer is held, after 101 reads; the record that goes right after is
  // never read. A bound a millisecond longer, or a strict comparison, reads it once more and answers not held.
  for (const refusal of [busy, pendingDeletion]) {
    clock = 0;
    const readsAt = [];
    const edge = () => {
      readsAt.push(clock);
      if (clock <= DELETE_PENDING_WAIT_MS) throw refusal;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    assert.deepEqual([hasLiveLockHolder(gameDir, { platform: 'win32', readFile: edge, sleep, now }), readsAt.length, readsAt.at(-1)],
      [true, 101, DELETE_PENDING_WAIT_MS], refusal.code);
  }
  // Off the 20 ms grid: refused at 0 and at 1,999 ms — and at 1,999.75 ms — (the read itself takes the clock there),
  // then gone. A refusal short of the bound, by a millisecond or a fraction of one, is read again; a bound shorter by
  // that much answers held there.
  for (const refusal of [busy, pendingDeletion]) {
    for (const short of [1, 0.25]) {
      clock = 0;
      const readsAt = [];
      const offGrid = () => {
        if (readsAt.length === 1) clock = DELETE_PENDING_WAIT_MS - short;
        readsAt.push(clock);
        if (readsAt.length <= 2) throw refusal;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      };
      assert.deepEqual([hasLiveLockHolder(gameDir, { platform: 'win32', readFile: offGrid, sleep, now }), readsAt],
        [false, [0, DELETE_PENDING_WAIT_MS - short, DELETE_PENDING_WAIT_MS - short + 20]], `${refusal.code} ${short} ms short`);
    }
  }
  // Elsewhere EBUSY is no sharing violation: thrown at once, read once (as before), on every platform but Windows.
  for (const platform of ['linux', 'darwin']) {
    const posix = reads(busy);
    assert.throws(() => hasLiveLockHolder(gameDir, { platform, readFile: posix, sleep, now }), (error) => error === busy, platform);
    assert.equal(posix.calls.n, 1, platform);
  }
  // The same on the production default path: the one-argument call, `process.platform` stood in as each, the real
  // `fs.readFileSync` refusing the pid file (seen from outside): that very error, read once.
  for (const stood of ['linux', 'darwin']) {
    const pidPath = path.join(gameDir, LOCK_NAME, 'pid');
    fs.mkdirSync(path.dirname(pidPath), { recursive: true });
    fs.writeFileSync(pidPath, '4194300\n');
    const realRead = fs.readFileSync;
    let read = 0;
    const readSeen = t.mock.method(fs, 'readFileSync', function readSeen(file, ...rest) {
      if (path.resolve(String(file)) === path.resolve(pidPath)) { read += 1; throw busy; }
      return realRead.call(this, file, ...rest);
    });
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...platform, value: stood });
    let outcome;
    try { outcome = hasLiveLockHolder(gameDir); } catch (error) { outcome = error; } finally {
      Object.defineProperty(process, 'platform', platform);
      readSeen.mock.restore();
    }
    assert.deepEqual([outcome === busy, read], [true, 1], `${stood}, the default path`);
  }
  // The production default, no option passed: the platform is Windows (`process.platform`, stood in for), the reader is
  // the real `fs.readFileSync` (seen from outside), the clock and the wait are the real ones. Refused twice, then the
  // dead pid is read: read again, not thrown, and judged.
  {
    const pidPath = path.join(gameDir, LOCK_NAME, 'pid');
    fs.mkdirSync(path.dirname(pidPath), { recursive: true });
    fs.writeFileSync(pidPath, '4194300\n');
    const realRead = fs.readFileSync;
    const codes = [];
    const readSeen = t.mock.method(fs, 'readFileSync', function readSeen(file, ...rest) {
      if (path.resolve(String(file)) === path.resolve(pidPath) && codes.length < 2) { codes.push('EBUSY'); throw busy; }
      return realRead.call(this, file, ...rest);
    });
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    let held;
    try { held = hasLiveLockHolder(gameDir); } catch (error) { held = `threw ${error.code ?? error.message}`; } finally {
      Object.defineProperty(process, 'platform', platform);
      readSeen.mock.restore();
    }
    assert.deepEqual([held, codes], [false, ['EBUSY', 'EBUSY']], 'the default path');
  }
  // The same off the 20 ms grid, on the default path: the default clock (`performance.now()`) and wait (`Atomics.wait`)
  // driven from outside. Refused at the start and again just short of the bound — at 1,999 ms, at 1,999.75 ms, at the
  // largest clock reading below 2,000 ms, and, from a start at 0.75 ms, at the largest below 2,000.75 ms — (the read
  // takes the clock there), then the dead pid is read: read again, not held. `EBUSY` and `EPERM`.
  const shortOfBound = [[0, DELETE_PENDING_WAIT_MS - 1], [0, DELETE_PENDING_WAIT_MS - 0.25], [0, below(DELETE_PENDING_WAIT_MS)],
    [0.75, below(0.75 + DELETE_PENDING_WAIT_MS)]];
  for (const [refusal, origin, second] of [busy, pendingDeletion].flatMap((refusal) => shortOfBound.map((times) => [refusal, ...times]))) {
    const pidPath = path.join(gameDir, LOCK_NAME, 'pid');
    fs.mkdirSync(path.dirname(pidPath), { recursive: true });
    fs.writeFileSync(pidPath, '4194300\n');
    const realRead = fs.readFileSync;
    let mono = origin;
    const readsAt = [];
    const readSeen = t.mock.method(fs, 'readFileSync', function readSeen(file, ...rest) {
      if (path.resolve(String(file)) === path.resolve(pidPath)) {
        if (readsAt.length === 1) mono = second;
        readsAt.push(mono);
        if (readsAt.length <= 2) throw refusal;
      }
      return realRead.call(this, file, ...rest);
    });
    const clockSeen = t.mock.method(performance, 'now', () => mono);
    const waitSeen = t.mock.method(Atomics, 'wait', (array, index, value, ms) => { mono += ms; return 'timed-out'; });
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    let held;
    try { held = hasLiveLockHolder(gameDir); } catch (error) { held = `threw ${error.code ?? error.message}`; } finally {
      Object.defineProperty(process, 'platform', platform);
      waitSeen.mock.restore();
      clockSeen.mock.restore();
      readSeen.mock.restore();
    }
    assert.deepEqual([held, readsAt], [false, [origin, second, second + 20]], `the default path off the grid, ${refusal.code} from ${origin} to ${second}`);
  }
});

// #384 on Windows, for real: PowerShell holds the pid file of a lock whose owner is dead without sharing anything. The
// reader, called with no option as production calls it, meets the refusal first (its real `fs.readFileSync` is watched
// from outside: on the first EBUSY the watcher tells the holder to let go, 300 ms on); it is read again (not thrown), and
// once let go reads the dead pid (no holder). A pause
// past the bound instead answers held — the fail-closed answer — after the whole bound, never at once.
//
// #475: the holder is a process of its own, and a loaded machine may run it late: past the reader's bound the answer is held,
// correctly, but that is not this test's case. So a run says whether its premise held — the reader served its read (the
// holder had let go), or the holder let go early enough that, whatever the longest wait of the reader between two of its
// reads (the call's start and end included: a reader held up between reads is no more the product's than a late holder is),
// its last read fell after it let go — and a run whose premise did not hold is run again (three runs, then it fails with what
// each saw, never skipped, a correct answer of such a run included). A run whose premise held fails at once on any other
// answer than "read, not held": that is the product.
// What one run of it says, from the reader's answer and the holder's account. A holder that has not ended within its bound
// is late, not wrong: a right answer of such a run is not taken (the run is made again), while an answer that is wrong
// although the holder let go in time is judged at once — no lateness of the holder's end explains it (#585). And an answer
// no holder could explain, whatever it did or said: without a served read, anything but "held" after the whole bound
// (`elapsed`, on the clock the reader bounds itself by).
function judgeHeldRead({ codes, held, elapsed, letGoAfter, gap, exit }) {
  const ok = codes.at(-1) === 'read' && held === false;
  // A read that was served shows the holder had let go before the reader's last look: whatever the reader did after that is
  // its own (a wrong answer after a served read is judged at once, however long the reader waited before it).
  const letGoInTime = codes.at(-1) === 'read' || (letGoAfter !== null && letGoAfter + gap <= DELETE_PENDING_WAIT_MS);
  const neverRight = !ok && !(held === true && elapsed >= DELETE_PENDING_WAIT_MS);
  return { ok, premise: neverRight || (letGoInTime && !(ok && exit === 'late')) };
}

async function readPidFileWhileHeldWithoutSharing(t, { goAfterCall = false, lingerMs = 0, closeMs = 10_000 } = {}) {
  const gameDir = createOwnedTempDir('holdem-384-holder-shared');
  const pidFile = path.join(gameDir, LOCK_NAME, 'pid');
  fs.mkdirSync(path.dirname(pidFile));
  fs.writeFileSync(pidFile, '4194300\n');
  const holder = holdWithoutSharing(pidFile, { goFile: path.join(createOwnedTempDir('holdem-384-holder-go'), 'go'), holdMs: 300, lingerMs });
  try {
    await holder.held;
    const codes = []; // each read of the pid file: its refusal's code, or 'read'
    const readAt = []; // and when (wall clock, as the holder's own stamps)
    let goAt = null;
    // No option passed, as production calls it: the real `fs.readFileSync` is only watched from outside.
    const realRead = fs.readFileSync;
    const readSeen = t.mock.method(fs, 'readFileSync', function readSeen(file, ...rest) {
      if (path.resolve(String(file)) !== path.resolve(pidFile)) return realRead.call(this, file, ...rest);
      readAt.push(Date.now());
      try { const text = realRead.call(this, file, ...rest); codes.push('read'); return text; } catch (error) {
        codes.push(error.code);
        if (error.code === 'EBUSY' && codes.length === 1 && !goAfterCall) { goAt = Date.now(); holder.go(); }
        throw error;
      }
    });
    assert.equal(failureCode(() => process.kill(4194300, 0)), 'ESRCH', 'the dead pid is dead here');
    const startedAt = Date.now();
    const started = performance.now();
    let held;
    try { held = hasLiveLockHolder(gameDir); } catch (error) { held = `threw ${error.code ?? error.message}`; } finally { readSeen.mock.restore(); }
    const elapsed = performance.now() - started;
    const endedAt = Date.now();
    // The seam: a holder told to go only once the reader has given up — as late as a holder can be.
    if (goAfterCall) { goAt = Date.now(); holder.go(); }
    // The holder's own account (it lets go on its own, 300 ms after it saw go).
    const exit = await within(holder.closed, closeMs, 'the holder did not close').catch(() => 'late');
    const { goSeenAt, closedAt } = holder.times();
    const letGoAfter = closedAt === null ? null : closedAt - startedAt;
    const marks = [startedAt, ...readAt, endedAt];
    const gap = marks.reduce((most, at, index) => (index === 0 ? most : Math.max(most, at - marks[index - 1])), 0);
    // The one thing that does not depend on the load: the reader's first read was refused by the sharing violation.
    assert.equal(codes[0], 'EBUSY', `the first read was not refused by the sharing violation: ${codes.join(',') || 'none'}`);
    const { ok, premise } = judgeHeldRead({ codes, held, elapsed, letGoAfter, gap, exit });
    const detail = `node ${process.versions.node}: ${held} after ${Math.round(elapsed)} ms, ${codes.length} reads (${codes.at(-1)}), longest gap between reads ${gap} ms; `
      + `holder: go sent ${goAt === null ? '?' : goAt - startedAt} ms, seen ${goSeenAt === null ? '?' : goSeenAt - startedAt} ms, let go ${letGoAfter ?? '?'} ms after the read began `
      + `(the premise: a served read, or that plus the longest gap, ${DELETE_PENDING_WAIT_MS} ms at most; a right answer also needs `
      + `the holder ended within ${closeMs} ms), exit ${exit}; ${holder.output()}`;
    return { ok, premise, detail, held, codes, exit, letGoAfter };
  } finally {
    await holder.stop();
  }
}

test('#384 Windows: hasLiveLockHolder waits for a program holding the pid file without sharing, then judges the pid', async (t) => {
  if (!WIN32) { t.skip('Windows sharing modes'); return; }
  const outcome = await untilPremiseHolds(() => readPidFileWhileHeldWithoutSharing(t),
    { what: '#384 hasLiveLockHolder against a program holding the pid file' });
  t.diagnostic(`${outcome.detail}${outcome.unmet.length ? `; earlier runs whose premise did not hold: ${outcome.unmet.join(' | ')}` : ''}`);
  // The premise held (or the answer is the wanted one): the holder let go within the bound, so the pid was read and judged
  // dead. A `true` here is the reader answering held although the file was free for most of its bound.
  assert.deepEqual([outcome.codes.at(-1), outcome.held], ['read', false], outcome.detail);
  assert.equal(outcome.exit, 0, outcome.detail);
});

// #475, deterministically: a holder told to go only after the reader gave up is as late as a holder can be (a loaded machine
// does it now and then, less). The reader's answer is then held — right — and the run says its premise did not hold; the next run, with a holder
// on time, is the one the test judges.
test('#475 Windows: a holder that lets go after the reader gave up is a premise that did not hold, and the next run is judged', async (t) => {
  if (!WIN32) { t.skip('Windows sharing modes'); return; }
  const late = await readPidFileWhileHeldWithoutSharing(t, { goAfterCall: true });
  assert.equal(late.premise, false, late.detail);
  const outcome = await untilPremiseHolds((run) => readPidFileWhileHeldWithoutSharing(t, { goAfterCall: run === 1 }),
    { what: '#475 a late holder' });
  assert.ok(outcome.run >= 2 && outcome.ok && outcome.unmet.length === outcome.run - 1, outcome.detail);
});

test('#585 Windows: a holder that has not ended in time is a premise that did not hold, and the next run is judged', async (t) => {
  if (!WIN32) { t.skip('Windows sharing modes'); return; }
  // It lets go as any other and then does not end: the first run's answer is right, and is not taken.
  const outcome = await untilPremiseHolds((run) => readPidFileWhileHeldWithoutSharing(t, run === 1 ? { lingerMs: 30_000, closeMs: 1_000 } : {}),
    { what: '#585 a holder that is late to end' });
  assert.ok(outcome.run >= 2 && outcome.ok && outcome.unmet.length === outcome.run - 1, outcome.detail);
  assert.match(outcome.unmet[0], /exit late/);
});

// #585: the judgement of a run, on any platform.
test('#585 a late holder makes a right answer a premise that did not hold, and leaves a wrong one judged', () => {
  const run = (over) => judgeHeldRead({ codes: ['EBUSY', 'read'], held: false, elapsed: 400, letGoAfter: 400, gap: 20, exit: 0, ...over });
  const refused = ['EBUSY', 'EBUSY'];
  const bound = DELETE_PENDING_WAIT_MS;
  assert.deepEqual([
    run({}),
    run({ exit: 'late' }),
    run({ exit: 'late', letGoAfter: null }),
    run({ exit: 'late', held: true }),
    run({ exit: 'late', codes: refused, held: true, elapsed: bound }),
    run({ exit: 'late', codes: refused, held: true, elapsed: bound, letGoAfter: null }),
    run({ codes: refused, held: true, elapsed: bound, letGoAfter: bound }),
    run({ exit: 'late', codes: ['EBUSY'], held: false, letGoAfter: null }),
    run({ exit: 'late', codes: refused, held: 'threw EBUSY', letGoAfter: null }),
    run({ exit: 'late', codes: refused, held: true, elapsed: bound - 1, letGoAfter: null }),
  ], [
    { ok: true, premise: true },
    { ok: true, premise: false },
    { ok: true, premise: false },
    { ok: false, premise: true },
    { ok: false, premise: true },
    { ok: false, premise: false },
    { ok: false, premise: false },
    { ok: false, premise: true },
    { ok: false, premise: true },
    { ok: false, premise: true },
  ]);
});

// #475: what a run whose premise did not hold costs, on any platform.
test('#475 a run whose premise did not hold is run again, a run whose premise held is judged at once, and nothing is skipped', async () => {
  const script = (...runs) => {
    const calls = [];
    return { calls, attempt: async (run) => { calls.push(run); const next = runs[run - 1]; if (next instanceof Error) throw next; return next; } };
  };
  const late = { ok: false, premise: false, detail: 'late' };
  const good = { ok: true, premise: true, detail: 'good' };
  // The premise did not hold twice, then the run is the one that counts.
  let seen = script(late, late, good);
  let outcome = await untilPremiseHolds(seen.attempt, { what: 'x' });
  assert.deepEqual([outcome.run, outcome.ok, outcome.unmet, seen.calls], [3, true, ['run 1: late', 'run 2: late'], [1, 2, 3]]);
  // Never held: it fails, with what every run saw, after the runs it was given (three by default) — not skipped, not passed.
  seen = script(late, { ...late, detail: 'later' }, late, good);
  await assert.rejects(untilPremiseHolds(seen.attempt, { what: 'the case' }),
    /the case: the premise did not hold in 3 runs \(it is not skipped\); run 1: late; run 2: later; run 3: late$/);
  assert.deepEqual(seen.calls, [1, 2, 3]);
  // A run whose premise held with another answer than the wanted one is the product's: judged at once, never retried away.
  seen = script({ ok: false, premise: true, detail: 'held although it was free' }, good);
  outcome = await untilPremiseHolds(seen.attempt, { what: 'x' });
  assert.deepEqual([outcome.run, outcome.ok, outcome.premise, seen.calls], [1, false, true, [1]]);
  // The wanted answer of a run whose premise did not hold is not taken for it: that run is run again too.
  seen = script({ ok: true, premise: false, detail: 'right, but late' }, good);
  outcome = await untilPremiseHolds(seen.attempt, { what: 'x' });
  assert.deepEqual([outcome.run, outcome.unmet, seen.calls], [2, ['run 1: right, but late'], [1, 2]]);
  // A run that breaks is a failure of the test, not a premise that did not hold.
  seen = script(new Error('the harness broke'), good);
  await assert.rejects(untilPremiseHolds(seen.attempt, { what: 'x' }), /the harness broke/);
  assert.deepEqual(seen.calls, [1]);
  // The number of runs is the caller's.
  seen = script(late, late, late, late, good);
  await assert.rejects(untilPremiseHolds(seen.attempt, { what: 'x', tries: 4 }), /in 4 runs/);
  assert.deepEqual(seen.calls, [1, 2, 3, 4]);
});

// #384 on Windows, for real: a study client that meets the lock's pid file held without sharing reads it again within
// its bound (twice DELETE_PENDING_WAIT_MS) instead of failing the store at once. The client's own open of the pid file
// meets the refusal first: on that first EBUSY the holder is told to let go, 300 ms on.
test('#384 Windows: an inspect that meets a lock whose pid file a program holds without sharing reads it again once let go', {
  skip: WIN32 ? false : 'Windows sharing modes', timeout: STOP_BUDGET,
}, async (t) => {
  const { first, api, pidFile } = await stoppedWithDeadLock(t);
  const holder = holdWithoutSharing(pidFile, { goFile: path.join(createOwnedTempDir('holdem-384-study-go'), 'go'), holdMs: 300 });
  const realOpen = fs.openSync;
  const refusals = [];
  try {
    await holder.held;
    fs.openSync = function openWatched(file, ...rest) {
      try { return realOpen.call(this, file, ...rest); } catch (error) {
        if (sameFile(file, pidFile)) {
          refusals.push(error.code);
          if (error.code === 'EBUSY' && refusals.length === 1) holder.go();
        }
        throw error;
      }
    };
    const inspected = await api.inspectStudyService(first.storeDir).catch((error) => `failed ${error.code} ${error.message}`);
    fs.openSync = realOpen;
    t.diagnostic(`refusals ${refusals.join(',')}; holder ${holder.output()}`);
    assert.equal(refusals[0], 'EBUSY', `the client's open of the pid file was not refused by the sharing violation: ${refusals.join(',') || 'none'}`);
    assert.deepEqual(inspected, { status: 'stopped' });
    assert.equal(await holder.closed, 0, holder.output());
  } finally {
    fs.openSync = realOpen;
    await holder.stop();
  }
  // Held past the bound: neither stopped nor running — the store fails, with the refusal it kept meeting, read again
  // and again before it gave up.
  const stuck = holdWithoutSharing(pidFile, { goFile: path.join(createOwnedTempDir('holdem-384-study-go'), 'go'), gateMs: 30_000 });
  const stuckRefusals = [];
  try {
    await stuck.held;
    fs.openSync = function openWatched(file, ...rest) {
      try { return realOpen.call(this, file, ...rest); } catch (error) { if (sameFile(file, pidFile)) stuckRefusals.push(error.code); throw error; }
    };
    const inspected = await api.inspectStudyService(first.storeDir).then((value) => value, (error) => ({ failed: error.code, fsCode: error.fsCode ?? null }));
    fs.openSync = realOpen;
    t.diagnostic(`held past the bound: ${JSON.stringify(inspected)}, refusals ${stuckRefusals.length}`);
    assert.deepEqual(inspected, { failed: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EBUSY' });
    assert.ok(stuckRefusals.length >= 2 && stuckRefusals.every((code) => code === 'EBUSY'), `read again before giving up: ${stuckRefusals.join(',')}`);
  } finally {
    fs.openSync = realOpen;
    await stuck.stop();
  }
});

test('#306: hasLiveLockHolder still answers held for a pid file that stays unreadable past its bound', {
  skip: WIN32 ? false : 'only Windows keeps a deleted name behind its holder',
}, async (t) => {
  const gameDir = createOwnedTempDir('holdem-306-holder-bound');
  const pidFile = path.join(gameDir, LOCK_NAME, 'pid');
  fs.mkdirSync(path.dirname(pidFile));
  fs.writeFileSync(pidFile, `${process.pid}\n`);
  const holder = holdOpen(pidFile, { pendingLingerMs: DELETE_PENDING_WAIT_MS + 4000 });
  await holder.held;
  fs.unlinkSync(pidFile);
  if (failureCode(() => fs.lstatSync(pidFile)) !== 'EPERM') {
    await holder.closed;
    assert.equal(DELETE_PENDING, false, 'libuv 1.46 must keep the deleted name');
    t.skip('this file system deletes names at once');
    return;
  }
  const started = performance.now();
  const held = hasLiveLockHolder(gameDir);
  const elapsed = performance.now() - started;
  assert.equal((await holder.closed).code, 0);
  // Unproven to the end: the lock is never taken for released.
  assert.equal(held, true);
  assert.ok(elapsed < DELETE_PENDING_WAIT_MS + 1500, `hasLiveLockHolder waited ${Math.round(elapsed)} ms`);
});

test('#306: an ensure whose service child reclaims a dead owner\'s lock past a reader of its pid file still gets that service', { timeout: STOP_BUDGET }, async (t) => {
  const first = await launch(t);
  const api = await service();
  await api.stopStudyService(first.storeDir, { expectedInstanceId: first.handle.instanceId });
  await deadOwnedLock(path.join(first.storeDir, '.training'), 'study.lock.d');
  // The reader keeps the reclaimed pid name pending for 1.5 s (inside the child's own 2 s bound on
  // removing the lock directory); the client polls the lock through all of it.
  const holder = holdOpen(path.join(lockPath(first.storeDir), 'pid'), { pendingLingerMs: 1500 });
  await holder.held;
  // One call, made directly (r1): the launch helper would retry a failed ensure that spawned nothing.
  const children = [];
  const handle = await api.ensureStudyService(first.storeDir, {
    onChild(child) { child.ref(); children.push(registerOwnedProcess(child, 'study service')); },
  });
  t.after(() => api.stopStudyService(first.storeDir, { expectedInstanceId: handle.instanceId }).catch(() => {}));
  const closed = await holder.closed;
  t.diagnostic(`holder ${closed.out.trim().replace(/\n/g, ' | ')}`);
  assert.equal(closed.code, 0, closed.err);
  assert.equal(children.length, 1, 'one service child');
  assert.notEqual(handle.instanceId, first.handle.instanceId);
  assert.equal((await api.inspectStudyService(first.storeDir)).instanceId, handle.instanceId);
});

test('#306: an inspect that meets a lock whose pid file is pending deletion still fails closed', {
  skip: WIN32 ? false : 'only Windows keeps a deleted name behind its holder', timeout: STOP_BUDGET,
}, async (t) => {
  const first = await launch(t);
  const api = await service();
  await api.stopStudyService(first.storeDir, { expectedInstanceId: first.handle.instanceId });
  await deadOwnedLock(path.join(first.storeDir, '.training'), 'study.lock.d');
  const pidFile = path.join(lockPath(first.storeDir), 'pid');
  // Past the client's own bound on reading a pending lock again (twice DELETE_PENDING_WAIT_MS).
  const holder = holdOpen(pidFile, { pendingLingerMs: 2 * DELETE_PENDING_WAIT_MS + 3000 });
  await holder.held;
  fs.unlinkSync(pidFile);
  if (failureCode(() => fs.lstatSync(pidFile)) !== 'EPERM') {
    await holder.closed;
    assert.equal(DELETE_PENDING, false, 'libuv 1.46 must keep the deleted name');
    t.skip('this file system deletes names at once');
    return;
  }
  // Neither stopped nor running: an owner that cannot be read is never reported either way.
  await assert.rejects(api.inspectStudyService(first.storeDir), { code: 'STUDY_DESCRIPTOR_CORRUPT' });
  assert.equal((await holder.closed).code, 0);
  fs.rmdirSync(lockPath(first.storeDir));
});

test('#306 #384: only a Windows pending deletion (EPERM) or sharing violation (EBUSY) read failure of a study lock is read again', async () => {
  const { isPendingReadFailure } = await service();
  const failure = (fields) => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT'), { code: 'STUDY_DESCRIPTOR_CORRUPT', ...fields });
  assert.equal(isPendingReadFailure(failure({ fsCode: 'EPERM' }), 'win32'), true);
  assert.equal(isPendingReadFailure(failure({ fsCode: 'EPERM' }), 'linux'), false);
  assert.equal(isPendingReadFailure(failure({ fsCode: 'EPERM' }), 'darwin'), false);
  assert.equal(isPendingReadFailure(failure({ fsCode: 'EBUSY' }), 'win32'), true);
  assert.equal(isPendingReadFailure(failure({ fsCode: 'EBUSY' }), 'linux'), false);
  assert.equal(isPendingReadFailure(failure({ fsCode: 'EBUSY' }), 'darwin'), false);
  assert.equal(isPendingReadFailure(failure({ fsCode: 'EACCES' }), 'win32'), false);
  assert.equal(isPendingReadFailure(failure({}), 'win32'), false);
  assert.equal(isPendingReadFailure(Object.assign(new Error('x'), { code: 'STUDY_IDENTITY_MISMATCH', fsCode: 'EBUSY' }), 'win32'), false);
});

// #384: the study service child reads its parents' loop locks at each checkpoint. A read that throws (a sharing
// violation, a name pending deletion, any failure) observes nothing: the parent stays registered, though it does not
// count as alive this time. What a completed read returns is judged as before — the same live
// lock counts, anything else (no lock, a record without a proved owner, a dead owner, another lock) ends the
// registration.
const PARENT = { pid: 4242, startTime: 'utc-v1:Mon Dec  7 10:00:00 2026', stat: { dev: 1n, ino: 2n }, pidStat: { dev: 1n, ino: 3n } };
test('#384: a checkpoint whose read of a parent\'s loop lock throws keeps its registration without counting it alive', async () => {
  const { checkParents } = await service();
  assert.equal(typeof checkParents, 'function', 'tools/study-service.js exports checkParents');
  const refused = Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EBUSY' });
  // A completed read in the whole shape `readLock` gives: `evidence`, and `exact`, the identity of the directory it read.
  // Its identities are objects of its own (#393 (7), P5): a read never shares an object with the registration it is
  // compared with, as a real read never does.
  const own = (stat) => ({ ...stat });
  const full = (fields) => ({ ...PARENT, stat: own(PARENT.stat), pidStat: own(PARENT.pidStat), evidence: null,
    exact: own(fields.stat ?? PARENT.stat), ...fields });
  const cases = [
    // [label, read, counted alive, still registered]
    ['refused', () => { throw refused; }, false, true],
    ['refused, a name pending deletion', () => { throw Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' }); }, false, true],
    ['refused, access denied', () => { throw Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EACCES' }); }, false, true],
    // A read that throws without a file-system code (the lock directory's identity disagreeing) observes nothing too.
    ['refused without an fs code', () => { throw Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT'), { code: 'STUDY_DESCRIPTOR_CORRUPT' }); }, false, true],
    ['alive', () => full({ status: 'alive' }), true, true],
    // #388 (1): a completed read of the registration's own lock (directory, pid file, pid, start time) that cannot prove
    // its owner (`unknown`) observes nothing either: kept, not counted alive. Without its pid file, or with another
    // record, the directory no longer holds the registered lock: ended, as before.
    ['start time not proved', () => full({ status: 'unknown' }), false, true],
    ['no pid file', () => ({ status: 'unknown', stat: own(PARENT.stat), exact: own(PARENT.stat) }), false, false],
    ['start time not proved, another pid file', () => full({ pidStat: { dev: 1n, ino: 9n }, status: 'unknown' }), false, false],
    ['start time not proved, another pid', () => full({ pid: 4243, status: 'unknown' }), false, false],
    ['start time not proved, another start time', () => full({ startTime: 'utc-v1:Mon Dec  7 11:00:00 2026', status: 'unknown' }), false, false],
    // The evidence line too (#256): identities that all compare equal beside another line are another stored record.
    ['start time not proved, another evidence line', () => full({ evidence: 'linux-v1:boot=00000000-0000-4000-8000-000000000002;pidns=4026531836;timens=none;start=20', status: 'unknown' }), false, false],
    ['another evidence line', () => full({ evidence: 'linux-v1:boot=00000000-0000-4000-8000-000000000002;pidns=4026531836;timens=none;start=20', status: 'alive' }), false, false],
    ['dead', () => full({ status: 'dead' }), false, false],
    ['no lock', () => null, false, false],
    ['another pid', () => full({ pid: 4243, status: 'alive' }), false, false],
    ['another directory', () => full({ stat: { dev: 1n, ino: 8n }, status: 'alive' }), false, false],
    ['another pid file', () => full({ pidStat: { dev: 1n, ino: 9n }, status: 'alive' }), false, false],
    // The same inode numbers on another device: another directory, another pid file.
    ['another device, the directory\'s inode number the same', () => full({ stat: { dev: 2n, ino: 2n }, status: 'alive' }), false, false],
    ['another device, the pid file\'s inode number the same', () => full({ pidStat: { dev: 2n, ino: 3n }, status: 'alive' }), false, false],
    ['another start time', () => full({ startTime: 'utc-v1:Mon Dec  7 11:00:00 2026', status: 'alive' }), false, false],
  ];
  // A checkpoint without the test option says nothing on its stderr, whatever its reads met.
  const written = [];
  const realWrite = process.stderr.write;
  process.stderr.write = function captured(chunk) { written.push(String(chunk)); return true; };
  let seen;
  try {
    // Each case against a registration as a fixture holds it and as the child stores it (the whole shape `readLock`
    // gives: `evidence`, `exact` and `status: 'alive'` too; keyed `pid:startTime` as the attach handler keys it — the
    // key a completed read of the same owner names too).
    const shapes = [['fixture', PARENT, '4242:x'], ['stored', { ...PARENT, evidence: null, exact: PARENT.stat, status: 'alive' }, `${PARENT.pid}:${PARENT.startTime}`]];
    seen = cases.flatMap(([label, read]) => shapes.map(([shape, entry, key]) => {
      const parents = new Map([[key, entry]]);
      return [`${label} (${shape})`, checkParents(parents, read), parents.has(key)];
    }));
  } finally { process.stderr.write = realWrite; }
  assert.deepEqual(seen, cases.flatMap(([label, , alive, kept]) => ['fixture', 'stored'].map((shape) => [`${label} (${shape})`, alive, kept])));
  assert.deepEqual(written, [], 'a checkpoint without the test option wrote on its stderr');
  // A registration as the child stores it — the parent's lock as the attach read it, `status: 'alive'` included: a read
  // that throws does not count it alive either, and keeps it.
  for (const fsCode of ['EBUSY', 'EPERM', 'EACCES', undefined]) {
    const key = `${PARENT.pid}:${PARENT.startTime}`;
    const stored = new Map([[key, { ...PARENT, evidence: null, exact: PARENT.stat, status: 'alive' }]]);
    const thrown = Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT'), { code: 'STUDY_DESCRIPTOR_CORRUPT', ...(fsCode && { fsCode }) });
    assert.deepEqual([checkParents(stored, () => { throw thrown; }), stored.has(key)], [false, true], `a stored registration, ${fsCode ?? 'no fsCode'}`);
  }
  // Two parents: one refused, one alive — the checkpoint counts the live one and keeps both.
  const parents = new Map([['a', PARENT], ['b', { ...PARENT, pid: 4243 }]]);
  let reads = 0;
  const live = checkParents(parents, () => { reads += 1; if (reads === 1) throw refused; return { ...PARENT, pid: 4243, status: 'alive' }; });
  assert.deepEqual([live, [...parents.keys()], reads], [true, ['a', 'b'], 2]);
  // The other order: a refused read after a live one does not take the live one's count away.
  const reversed = new Map([['b', { ...PARENT, pid: 4243 }], ['a', PARENT]]);
  let later = 0;
  const stillLive = checkParents(reversed, () => { later += 1; if (later === 2) throw refused; return { ...PARENT, pid: 4243, status: 'alive' }; });
  assert.deepEqual([stillLive, [...reversed.keys()], later], [true, ['b', 'a'], 2]);
  // A completed read that ends a registration (no lock) after a live one: the live one's count stands, and only the
  // ended registration goes.
  const mixed = new Map([['a', PARENT], ['b', { ...PARENT, pid: 4243 }]]);
  const endedAfter = checkParents(mixed, (parent) => (parent.pid === PARENT.pid ? { ...PARENT, status: 'alive' } : null));
  assert.deepEqual([endedAfter, [...mixed.keys()]], [true, ['a']]);
  // Two registrations, both reads completing with the same live lock — B's (A let go and B took it): B counts alive and
  // stays; A, whose lock that is not, goes — in either order of the two, the entries as a fixture holds them and as the
  // child stores them (`status: 'alive'`, keyed by `pid:startTime` as the attach handler keys them).
  const B = { ...PARENT, pid: 4243, startTime: 'utc-v1:Mon Dec  7 11:00:00 2026', stat: { dev: 1n, ino: 12n }, pidStat: { dev: 1n, ino: 13n } };
  const shapes = [
    ['fixture', (entry) => entry, (entry) => (entry === PARENT ? 'a' : 'b')],
    ['stored', (entry) => ({ ...entry, status: 'alive' }), (entry) => `${entry.pid}:${entry.startTime}`],
  ];
  for (const [shape, entryOf, keyOf] of shapes) {
    for (const order of [[PARENT, B], [B, PARENT]]) {
      const both = new Map(order.map((entry) => [keyOf(entry), entryOf(entry)]));
      let bothReads = 0;
      const handedOver = checkParents(both, () => { bothReads += 1; return { ...B, status: 'alive' }; });
      assert.deepEqual([handedOver, [...both.keys()], bothReads], [true, [keyOf(B)], 2],
        `both reads find B's lock, ${order.map((entry) => (entry === PARENT ? 'A' : 'B')).join(' then ')} (${shape})`);
    }
  }
});

// #384: what the child says on its stderr about a registration whose reads throw: once when they start throwing, once
// when one completes again — per registration entry, so a parent attached again under the same key starts afresh. The
// sequence runs for each refusal the reads can meet (EBUSY, EPERM, EACCES, none).
test('#384: a checkpoint notes a registration once when its reads start throwing and once when one completes again', async (t) => {
  const { checkParents } = await service();
  for (const fsCode of ['EBUSY', 'EPERM', 'EACCES', undefined]) {
    await t.test(fsCode ?? 'no fsCode', () => noteSequence(checkParents, fsCode));
  }
});
function noteSequence(checkParents, fsCode) {
  const refused = Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT'), { code: 'STUDY_DESCRIPTOR_CORRUPT', ...(fsCode && { fsCode }) });
  const notes = [];
  const unread = new WeakSet();
  const note = (kind, key) => notes.push(`${kind}:${key}`);
  const parents = new Map([['k', PARENT]]);
  const step = (read) => checkParents(parents, read, { unread, note });
  step(() => { throw refused; });
  step(() => { throw refused; });
  step(() => ({ ...PARENT, status: 'alive' }));
  step(() => { throw refused; });
  parents.set('k', { ...PARENT }); // attached again: a new entry under the same key
  step(() => { throw refused; });
  assert.deepEqual(notes, ['unread:k', 'read:k', 'unread:k', 'unread:k']);
  // A completed read after refused ones is noted whatever it finds — here no lock, which ends the registration.
  const ended = [];
  const gone = new Map([['g', PARENT]]);
  const goneUnread = new WeakSet();
  checkParents(gone, () => { throw refused; }, { unread: goneUnread, note: (kind, key) => ended.push(`${kind}:${key}`) });
  const after = checkParents(gone, () => null, { unread: goneUnread, note: (kind, key) => ended.push(`${kind}:${key}`) });
  assert.deepEqual([ended, after, [...gone.keys()]], [['unread:g', 'read:g'], false, []]);
  // Two registrations whose reads throw at the same checkpoint: each is noted once, and each once when its read completes.
  const both = new Map([['a', PARENT], ['b', { ...PARENT, pid: 4243 }]]);
  const bothUnread = new WeakSet();
  const pair = [];
  const notePair = (kind, key, parent) => pair.push(`${kind}:${key}:${parent.pid}`);
  checkParents(both, () => { throw refused; }, { unread: bothUnread, note: notePair });
  checkParents(both, () => { throw refused; }, { unread: bothUnread, note: notePair });
  checkParents(both, (parent) => ({ ...parent, status: 'alive' }), { unread: bothUnread, note: notePair });
  // Each note names its own registration and that registration's parent.
  assert.deepEqual([pair, [...both.keys()]], [['unread:a:4242', 'unread:b:4243', 'read:a:4242', 'read:b:4243'], ['a', 'b']]);
  // A note that cannot be written changes nothing the checkpoint decides.
  const loud = new Map([['k', PARENT]]);
  const tried = [];
  const failing = (kind) => { tried.push(kind); throw new Error('EPIPE'); };
  const loudUnread = new WeakSet();
  assert.deepEqual([checkParents(loud, () => { throw refused; }, { unread: loudUnread, note: failing }), [...loud.keys()]], [false, ['k']]);
  assert.deepEqual([checkParents(loud, () => ({ ...PARENT, status: 'alive' }), { unread: loudUnread, note: failing }), [...loud.keys()]], [true, ['k']]);
  assert.deepEqual(tried, ['unread', 'read']);
}

// #384: the parent lines are a test option like the other test seams of the child: true or false, nothing else — at
// the launcher and in the child's own argv. False is accepted and not passed on to the child (as `closeFailure`): an
// older child, started from files a rollback put back, refuses a key it does not know.
test('#384: the parent lines test option takes only true or false, at the launcher and in the child, and false is not passed on', { timeout: STOP_BUDGET }, async (t) => {
  const api = await service();
  const storeDir = createOwnedTempDir('holdem-study-note-option');
  for (const noteParents of ['yes', 1, null]) {
    await assert.rejects(api.ensureStudyService(storeDir, { testOptions: { noteParents } }), TypeError, String(noteParents));
  }
  fs.mkdirSync(path.join(storeDir, '.training'), { recursive: true });
  for (const noteParents of ['yes', 1, null]) {
    const { code, err } = await serveChild(t, storeDir, { noteParents }).closed;
    // Refused before it starts: no lock taken, no descriptor written, no stop to report.
    const started = ['study.lock.d', 'study-service.json'].some((name) => fs.existsSync(path.join(storeDir, '.training', name)));
    assert.deepEqual([code, /^STUDY_CHILD_FAILED TypeError /m.test(err), /invalid study test options/.test(err), /^STUDY_CHILD_STOPPED /m.test(err), started],
      [1, true, true, false, false], `${noteParents}: ${err}`);
  }
  const { children } = await launch(t, { testOptions: { idleTimeoutMs: 60_000, noteParents: false } });
  const config = children[0].spawnargs.map((arg) => { try { return JSON.parse(arg); } catch { return null; } })
    .find((value) => value !== null && typeof value === 'object' && 'idleTimeoutMs' in value);
  assert.deepEqual([config?.idleTimeoutMs, Object.hasOwn(config ?? {}, 'noteParents')], [60_000, false]);
});

// #384: the real checkpoint of a study service child, with its parent's loop lock record unreadable (its mode
// cleared, so the child's open fails EACCES: a read that throws, as a sharing violation does on Windows). The child
// says on its stderr when a checkpoint could not read a registered parent (STUDY_CHILD_PARENT_UNREAD) and when that
// registration is read again (STUDY_CHILD_PARENT_READ); the test waits for the first before it lets the record be read
// again, so the refusal is known to have reached the checkpoint.
// - Read again after the refusal: the registration was kept, so the child reads it again and says so, and the parent
//   keeps the service past twice its idle timeout (the RED: on main the refusal drops the registration — nothing is
//   read again, and the service idles out).
// The lines are a test option (noteParents): a child started without it writes none of them.
// - Never read again (another child, attached afresh, without the option): the service stops for being idle, as it
//   says on its stderr, and says nothing about its parent.
// - Refused for a while, then read again, without the option: kept and silent.
test('#384: a real checkpoint keeps a parent whose loop lock record cannot be read for a while, and idles out while it stays so', {
  timeout: STOP_BUDGET, skip: process.platform === 'win32' ? 'a cleared mode does not refuse a read on Windows; sub-second checkpoints' : false,
}, async (t) => {
  const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const IDLE = 2500;
  // The client sends a child's stderr to this folder's study-children.log when it is set (tools/study-service.js
  // openChildLog), read when the child starts: each child gets a folder of its own, so every line of its log is its
  // own, raw — a line about parents is found however it is written, a pid field or none.
  const rawLines = (child) => (fs.existsSync(child.log) ? fs.readFileSync(child.log, 'utf8').split('\n') : []);
  const linesOf = (child) => rawLines(child).filter((line) => line.includes(` pid=${child.handle.pid} `));
  const start = async (noteParents) => {
    const diagnostics = createOwnedTempDir('holdem-study-parent-unreadable-log');
    const log = path.join(diagnostics, 'study-children.log');
    const storeDir = createOwnedTempDir('holdem-study-parent-unreadable');
    const parent = acquireOwnedLock(storeDir, 'loop.lock.d');
    const record = path.join(parent.dir, 'pid');
    t.after(() => { try { fs.chmodSync(record, 0o644); } catch { /* released */ } releaseOwnedLock(parent); });
    const before = process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS;
    process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS = diagnostics;
    let launched;
    try {
      launched = await launch(t, { parentIdentity: { pid: parent.pid, startTime: parent.startTime },
        testOptions: { idleTimeoutMs: IDLE, checkpointMs: 50, ...(noteParents && { noteParents }) } }, storeDir);
    } finally {
      if (before === undefined) delete process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS;
      else process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS = before;
    }
    return { storeDir, record, log, parentPid: parent.pid, ...launched };
  };
  const refusedOnce = async (child) => until(() => linesOf(child).some((line) => line.startsWith('STUDY_CHILD_PARENT_UNREAD ')), IDLE * 2);

  const brief = await start(true);
  // Premise: a cleared mode refuses this user's open (it does not refuse root).
  fs.chmodSync(brief.record, 0o000);
  const refusedHere = (() => { try { fs.closeSync(fs.openSync(brief.record, 'r')); return false; } catch (error) { return error.code === 'EACCES'; } })();
  if (!refusedHere) { fs.chmodSync(brief.record, 0o644); t.skip('a cleared mode does not refuse this user'); return; }
  await refusedOnce(brief);
  fs.chmodSync(brief.record, 0o644);
  const readAgain = await until(() => linesOf(brief).some((line) => line.startsWith('STUDY_CHILD_PARENT_READ ')), IDLE * 2)
    .then(() => true, () => false);
  await wait(IDLE * 2);
  const kept = (await brief.api.inspectStudyService(brief.storeDir)).instanceId === brief.handle.instanceId;
  // One line when the reads started throwing and one when a read completed again, with the parent and the refusal.
  const said = rawLines(brief).filter((line) => line.startsWith('STUDY_CHILD_PARENT_'));
  const exact = said.length === 2
    && new RegExp(`^STUDY_CHILD_PARENT_UNREAD pid=${brief.handle.pid} parent=${brief.parentPid} code=STUDY_DESCRIPTOR_CORRUPT fs=EACCES$`).test(said[0])
    && said[1] === `STUDY_CHILD_PARENT_READ pid=${brief.handle.pid} parent=${brief.parentPid}`;

  // Without the test option the child says nothing about its parents: only why it stopped.
  const lasting = await start(false);
  fs.chmodSync(lasting.record, 0o000);
  await until(() => linesOf(lasting).some((line) => line.startsWith('STUDY_CHILD_STOPPED ')), IDLE * 4);
  const stopped = linesOf(lasting).find((line) => line.startsWith('STUDY_CHILD_STOPPED ')).split(' ')[1];
  const quiet = !rawLines(lasting).some((line) => line.includes('STUDY_CHILD_PARENT_'));
  fs.chmodSync(lasting.record, 0o644);

  // Without the option too, a refusal for a while (twenty checkpoints and more) keeps the registration: once the record
  // reads again the service outlives twice its idle timeout — and says nothing about it. Main drops the registration
  // at the first refused read and idles out. (A window no checkpoint ran in would let a faulty child pass, never fail
  // a sound one.)
  const transient = await start(false);
  fs.chmodSync(transient.record, 0o000);
  await wait(1000);
  fs.chmodSync(transient.record, 0o644);
  await wait(IDLE * 2);
  const survived = await transient.api.inspectStudyService(transient.storeDir)
    .then((found) => found.instanceId === transient.handle.instanceId, () => false);
  const silent = !rawLines(transient).some((line) => line.includes('STUDY_CHILD_PARENT_'));
  assert.deepEqual([readAgain, kept, exact, stopped, quiet, survived, silent], [true, true, true, 'idle', true, true, true],
    `the checkpoint dropped a parent whose record could not be read once, or said so otherwise: ${JSON.stringify(said)}`);
});

// A study service child started by a test with test/helpers/refuse-record-preload.mjs: its opens of the parent's loop
// lock record refused with `code` while the flag file exists (only in its checkpoints with `scope: 'checkpoint'`). The
// preload's log holds one line per refused open, its code and the child's clock at it; one per open it lets through
// (`read`); and the child's clock when it writes its STUDY_CHILD_STOPPED line and at its exit — each with the async id
// of the callback it was written in (`cb`: one checkpoint's lines share it); and `done` when a checkpoint that wrote a
// `read` or refusal line has returned.
const REFUSE_PRELOAD = new URL('./helpers/refuse-record-preload.mjs', import.meta.url).href;
const refusalEntriesIn = (log) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [])
  .map((line) => { const [code, at, cb] = line.split(' '); return { code, at: Number(at), cb }; });
const refusalsIn = (log) => refusalEntriesIn(log).filter((entry) => !['exit', 'stopped', 'read', 'done'].includes(entry.code));
const readsIn = (log) => refusalEntriesIn(log).filter((entry) => entry.code === 'read').map((entry) => entry.at);
const stoppedIn = (log) => refusalEntriesIn(log).find((entry) => entry.code === 'stopped')?.at;
const stopEntryIn = (log) => refusalEntriesIn(log).find((entry) => entry.code === 'stopped');
// A store prepared by a launch, its first service stopped; a child serving it with the preload (`config`, its test
// options); the parent attached by the client, as in production (`attach: false`: no parent attached yet).
async function serveRefusedRecord(t, code, config, { scope = null, attach = true } = {}) {
  const { storeDir, handle, api } = await launch(t, { testOptions: { idleTimeoutMs: 60_000 } });
  await api.stopStudyService(storeDir, { expectedInstanceId: handle.instanceId });
  const parent = acquireOwnedLock(storeDir, 'loop.lock.d');
  t.after(() => { releaseOwnedLock(parent); });
  const control = createOwnedTempDir('holdem-study-refused-record');
  const flag = path.join(control, 'refuse'), log = path.join(control, 'refusals.log');
  const served = serveChild(t, storeDir, config, {
    execArgv: ['--import', REFUSE_PRELOAD],
    env: { ...process.env, HOLDEM_TEST_REFUSE_RECORD: path.join(parent.dir, 'pid'), HOLDEM_TEST_REFUSE_FLAG: flag,
      HOLDEM_TEST_REFUSE_CODE: code, HOLDEM_TEST_REFUSE_LOG: log, ...(scope && { HOLDEM_TEST_REFUSE_SCOPE: scope }) },
  });
  await until(() => readOwnedLock(path.join(storeDir, '.training'), 'study.lock.d')?.status === 'alive'
    && fs.existsSync(descriptorPath(storeDir)));
  const attached = attach ? await api.ensureStudyService(storeDir, { parentIdentity: { pid: parent.pid, startTime: parent.startTime } }) : null;
  return { storeDir, api, parent, flag, log, attached, ...served };
}

// #384, on every platform, Windows included: a real child with no option whose parent record's opens are refused
// (EBUSY, EPERM; the same preload stands in for the refusals, and logs the record's opens it lets through). Refused at
// one checkpoint and readable again from the next, the registration is kept: the same child, with no new attach, reads
// the record again at a checkpoint later than its idle timeout after the refusal, still serving. (A child that dropped
// the registration at the refusal would stop at its next checkpoint once the idle timeout had passed, and read nothing
// more.) Then refused for good — refused afresh before it stops — the parent is never counted alive while refused, so
// the service stops for being idle, at the first refused checkpoint past its idle timeout — and it writes nothing about
// its parent throughout. Checkpoints at least 25 ms apart (6 s on Windows, where each takes a PowerShell proof) and an
// idle timeout of 3 s. While the refusals are timed only the preload's log is read: the one HTTP health check (the
// service inspected, a request that counts as activity) comes between the two phases — after the read again is seen in
// the log and before the flag comes back, so the second phase's idle timeout counts from its own first refusal.
test('#384: a real child whose parent record is refused keeps it, then idles out once it stays so, and says nothing, on every platform', { timeout: 4 * STOP_BUDGET }, async (t) => {
  const IDLE = 3000;
  for (const code of ['EBUSY', 'EPERM']) {
    await t.test(code, async (t) => {
      const { storeDir, api, flag, log, attached, closed, stderr } = await serveRefusedRecord(t, code, { idleTimeoutMs: IDLE, checkpointMs: 25 });
      fs.writeFileSync(flag, '');
      await until(() => refusalsIn(log).length >= 1, 60_000);
      fs.rmSync(flag);
      const refused = refusalsIn(log)[0].at;
      // Read again, at a checkpoint past the idle timeout after the refusal, by the same child.
      await until(() => readsIn(log).some((at) => at >= refused + IDLE + 250) || /^STUDY_CHILD_STOPPED /m.test(stderr()), 60_000);
      const stillServing = !/^STUDY_CHILD_STOPPED /m.test(stderr());
      const kept = stillServing && await api.inspectStudyService(storeDir).then((found) => found.instanceId === attached.instanceId, () => false);
      const before = refusalsIn(log).length;
      fs.writeFileSync(flag, '');
      await until(() => /^STUDY_CHILD_STOPPED /m.test(stderr()), 60_000);
      const { code: exit, err } = await closed;
      // Refused afresh after the flag came back, and stopped once the idle timeout after the first of those refusals had
      // passed (the one activity counted: nothing else reaches the child meanwhile). The stop is written in the very
      // checkpoint that made the last refused read before it (the same timer callback); every refused checkpoint before
      // that one is less than the idle timeout + 40 ms from the first (the margin for the moment the first one counted
      // its activity, a moment the log does not show); and the stop comes no sooner than the idle timeout. That is the
      // precision claimed (P5): a stop held back by less than the margin is not told apart from one on time.
      const stopEntry = stopEntryIn(log);
      const stoppedAt = stopEntry?.at ?? Infinity;
      const freshEntries = refusalsIn(log).slice(before).filter((entry) => entry.at <= stoppedAt);
      const fresh = freshEntries.map((entry) => entry.at);
      const inThatCheckpoint = Number.isFinite(stoppedAt) && freshEntries.length > 0 && freshEntries.at(-1).cb === stopEntry.cb;
      const atFirstPast = fresh.length >= 2 && fresh.slice(0, -1).every((at) => at - fresh[0] < IDLE + 40) && stoppedAt - fresh[0] >= IDLE - 25;
      assert.deepEqual([stillServing, kept, before >= 1, inThatCheckpoint, atFirstPast, /^STUDY_CHILD_STOPPED (\S+)/m.exec(err)?.[1], exit, [...new Set(refusalsIn(log).map((entry) => entry.code))],
        /STUDY_CHILD_PARENT_/.test(err), await api.inspectStudyService(storeDir)], [true, true, true, true, true, 'idle', 0, [code], false, { status: 'stopped' }],
        `${err}\nfresh refusals ${fresh.map((at) => at - fresh[0])}, stopped ${stoppedAt - fresh[0]} (cb ${stopEntry?.cb}, last refusal cb ${freshEntries.at(-1)?.cb})`);
    });
  }
});

// #384: a real child with the parent lines option, two registrations at once. Parent A (this process's loop lock) is
// attached; its record is refused at the child's checkpoints only (the preload's checkpoint scope: a request's own
// read goes through). Right after a refused checkpoint A lets its lock go and another live process, B, takes it, and B
// is attached too (its attach reads the record while a request is handled). Both refused at the next checkpoints, then
// readable again: the child says each registration's reads started throwing and completed again, each line naming its
// own parent, and keeps B alone (A's completed read finds B's lock). The lines for each parent are compared in their
// order (UNREAD, then READ); the two parents' lines may interleave either way, since a checkpoint that comes before B
// holds the lock finds no lock to refuse and completes A's read then. A sharing violation (EBUSY) and a pending
// deletion (EPERM). Checkpoints 1,000 ms apart, the hand-over made just after one. Not on Windows, where a parent that
// lets its lock go meets the ACL proof's stated boundary (its pid file pending deletion); the lines are written by the
// same code there.
test('#384: a real child with the parent lines option notes each of two registrations, naming each one\'s parent', {
  timeout: 2 * STOP_BUDGET, skip: process.platform === 'win32' && 'a parent letting its lock go on Windows is the ACL proof\'s stated boundary',
}, async (t) => {
  for (const code of ['EBUSY', 'EPERM']) {
    await t.test(code, async (t) => {
      const { storeDir, api, parent, flag, log, closed, stderr, child } = await serveRefusedRecord(t, code,
        { idleTimeoutMs: 60_000, checkpointMs: 1000, noteParents: true }, { scope: 'checkpoint' });
      const pid = child.pid;
      const unread = (owner) => `STUDY_CHILD_PARENT_UNREAD pid=${pid} parent=${owner} code=STUDY_DESCRIPTOR_CORRUPT fs=${code}`;
      const read = (owner) => `STUDY_CHILD_PARENT_READ pid=${pid} parent=${owner}`;
      const lines = () => stderr().split('\n').filter((line) => line.startsWith('STUDY_CHILD_PARENT_'));
      fs.writeFileSync(flag, '');
      await until(() => lines().includes(unread(parent.pid)), 30_000);
      // Just after a refused checkpoint: A lets go, B takes the lock, B is attached.
      const counted = refusalsIn(log).length;
      await until(() => refusalsIn(log).length > counted, 30_000);
      releaseOwnedLock(parent);
      const other = await liveOwnedLock(storeDir, 'loop.lock.d');
      t.after(() => other.stop());
      const held = readOwnedLock(storeDir, 'loop.lock.d');
      await api.ensureStudyService(storeDir, { parentIdentity: { pid: held.pid, startTime: held.startTime }, existingOnly: true });
      await until(() => lines().includes(unread(other.pid)), 30_000);
      fs.rmSync(flag);
      await until(() => lines().includes(read(parent.pid)) && lines().includes(read(other.pid)), 30_000);
      child.kill('SIGTERM');
      await closed;
      const of = (owner) => lines().filter((line) => / parent=(\d+)/.exec(line)?.[1] === String(owner));
      assert.deepEqual([held.pid === other.pid, lines().length, of(parent.pid), of(other.pid)],
        [true, 4, [unread(parent.pid), read(parent.pid)], [unread(other.pid), read(other.pid)]], lines().join('\n'));
    });
  }
});

// #384: the same parent attached again after it took its lock anew — the same process (the same pid and start time,
// the same registration key), its lock directory and record new. A real child with the parent lines option; the
// parent's record refused at the child's checkpoints only. Refused (UNREAD), then right after a refused checkpoint the
// parent lets its lock go, takes it again, and is attached again: the registration is the new one, so its refused reads
// are said afresh (a second UNREAD); readable again, the read completes against the new lock (READ) and the
// registration is kept — refused once more, it is said once more (a third UNREAD). A sharing violation (EBUSY) and a
// pending deletion (EPERM). Not on Windows, for the same boundary as above.
test('#384: a real child with the parent lines option takes a parent attached again after it took its lock anew as a new registration', {
  timeout: 2 * STOP_BUDGET, skip: process.platform === 'win32' && 'a parent letting its lock go on Windows is the ACL proof\'s stated boundary',
}, async (t) => {
  for (const code of ['EBUSY', 'EPERM']) {
    await t.test(code, async (t) => {
      const { storeDir, api, parent, flag, log, closed, stderr, child } = await serveRefusedRecord(t, code,
        { idleTimeoutMs: 60_000, checkpointMs: 1000, noteParents: true }, { scope: 'checkpoint' });
      const pid = child.pid;
      const unread = `STUDY_CHILD_PARENT_UNREAD pid=${pid} parent=${parent.pid} code=STUDY_DESCRIPTOR_CORRUPT fs=${code}`;
      const read = `STUDY_CHILD_PARENT_READ pid=${pid} parent=${parent.pid}`;
      const lines = () => stderr().split('\n').filter((line) => line.startsWith('STUDY_CHILD_PARENT_'));
      fs.writeFileSync(flag, '');
      await until(() => lines().length >= 1, 30_000);
      // Just after a refused checkpoint: the parent lets its lock go and takes it again, then is attached again.
      const counted = refusalsIn(log).length;
      await until(() => refusalsIn(log).length > counted, 30_000);
      releaseOwnedLock(parent);
      const again = acquireOwnedLock(storeDir, 'loop.lock.d');
      t.after(() => { releaseOwnedLock(again); });
      await api.ensureStudyService(storeDir, { parentIdentity: { pid: again.pid, startTime: again.startTime }, existingOnly: true });
      await until(() => lines().length >= 2, 30_000);
      fs.rmSync(flag);
      await until(() => lines().length >= 3, 30_000);
      fs.writeFileSync(flag, '');
      await until(() => lines().length >= 4, 30_000);
      child.kill('SIGTERM');
      await closed;
      assert.deepEqual([again.pid === parent.pid && again.startTime === parent.startTime, lines()], [true, [unread, unread, read, unread]], stderr());
    });
  }
});

// #384 (§2.3, main's rule kept): with no test option, a parent attached again after the same process took its lock
// anew is registered against the new lock. A real child, checkpoints 1,000 ms apart, an idle timeout of 3 s; nothing is
// refused (the preload only logs the record's opens, and when a checkpoint that read it has returned). Once a
// checkpoint that read the parent's record has returned, the lock is taken anew so that it reads unlike the old one —
// its directory moved aside and a new lock taken by the same process (a new directory and pid file); its pid file
// replaced in place by a new file with the same bytes (the directory the same, as a file system that hands the same
// directory number out again would have it); or a new directory holding the old pid file, moved into it (the pid
// file's identity the same, as one handed out again would read) — and the parent is attached again: the same pid and
// start time, the same registration key. The same child then reads the new record at checkpoints past its idle timeout after that attach,
// still serving, with no request reaching it meanwhile (a request counts as activity). A child that kept the old
// registration (or refreshed only some of it) would find the new lock unlike it at its next checkpoint, drop it, and
// idle out. The attach comes before the next checkpoint (within 700 ms of the read), or the case says so: a checkpoint
// in between would end the old registration first. Not on Windows: a lock directory moved aside or a pid file
// replaced under a running child there meets its checkpoint's ACL proof of the parent's lock, the boundary stated for a
// parent that lets its lock go; the attach handler is the same code there.
test('#384: with no option, a parent attached again after it took its lock anew stays registered against its new lock', {
  timeout: 4 * STOP_BUDGET, skip: process.platform === 'win32' && 'a parent replacing its lock on Windows meets the ACL proof\'s stated boundary',
}, async (t) => {
  const IDLE = 3000;
  for (const how of ['a new directory', 'the same directory, a new pid file', 'a new directory, the same pid file']) {
    await t.test(how, async (t) => {
      const { storeDir, api, parent, log, attached, stderr, closed, child } = await serveRefusedRecord(t, 'EBUSY', { idleTimeoutMs: IDLE, checkpointMs: 1000 });
      // A checkpoint reads the record and returns: then the lock is taken anew and the parent attached again.
      const counted = readsIn(log).length;
      await until(() => readsIn(log).length > counted, 30_000);
      const lastRead = refusalEntriesIn(log).filter((entry) => entry.code === 'read').at(-1);
      await until(() => refusalEntriesIn(log).some((entry) => entry.code === 'done' && entry.cb === lastRead.cb), 30_000);
      const record = path.join(parent.dir, 'pid');
      const before = { dir: fs.statSync(parent.dir, { bigint: true }), pid: fs.statSync(record, { bigint: true }) };
      const aside = path.join(storeDir, 'loop.lock.d.aside');
      let again = null, carried = false;
      try {
        if (how === 'a new directory') {
          fs.renameSync(parent.dir, aside);
          again = acquireOwnedLock(storeDir, 'loop.lock.d');
        } else if (how === 'a new directory, the same pid file') {
          // A new directory with the old one's mode, the old pid file moved into it.
          const mode = Number(before.dir.mode & 0o777n);
          fs.renameSync(parent.dir, aside);
          fs.mkdirSync(parent.dir, { mode });
          fs.chmodSync(parent.dir, mode);
          fs.renameSync(path.join(aside, 'pid'), record);
          carried = true;
        } else {
          // The same bytes and the same mode, a new file.
          const mode = Number(before.pid.mode & 0o777n);
          fs.writeFileSync(`${record}.new`, fs.readFileSync(record), { mode });
          fs.chmodSync(`${record}.new`, mode);
          fs.renameSync(`${record}.new`, record);
        }
        const after = { dir: fs.statSync(parent.dir, { bigint: true }), pid: fs.statSync(record, { bigint: true }) };
        const owner = again ?? parent;
        await api.ensureStudyService(storeDir, { parentIdentity: { pid: owner.pid, startTime: owner.startTime }, existingOnly: true });
        const reattached = Date.now();
        await until(() => readsIn(log).some((at) => at >= reattached + IDLE + 1000) || /^STUDY_CHILD_STOPPED /m.test(stderr()), 60_000);
        const stillServing = !/^STUDY_CHILD_STOPPED /m.test(stderr());
        const kept = stillServing && await api.inspectStudyService(storeDir).then((found) => found.instanceId === attached.instanceId, () => false);
        child.kill('SIGTERM');
        await closed;
        const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
        const expected = { 'a new directory': [true, true], 'the same directory, a new pid file': [false, true], 'a new directory, the same pid file': [true, false] }[how];
        assert.deepEqual([reattached - lastRead.at < 700, owner.pid === parent.pid && owner.startTime === parent.startTime,
          !same(before.dir, after.dir), !same(before.pid, after.pid), stillServing, kept],
        [true, true, ...expected, true, true], `attached ${reattached - lastRead.at} ms after the read\n${stderr()}`);
      } finally {
        // The old lock put back, for the fixture's own release.
        if (again) releaseOwnedLock(again);
        if (carried) {
          fs.renameSync(record, path.join(aside, 'pid'));
          fs.rmdirSync(parent.dir);
        }
        if (!fs.existsSync(parent.dir) && fs.existsSync(aside)) fs.renameSync(aside, parent.dir);
      }
    });
  }
});

// #384 (§2.3): a parent attached again while its record is refused counts as activity once more, as a proved checkpoint
// does: the attach itself, and the first refused checkpoint after it. A real child with no option, checkpoints 1,000 ms
// apart, an idle timeout of 2,500 ms; the record refused at its checkpoints only (a request's own read goes through).
// Right after the first refused checkpoint (whose activity is counted, as the one after a proved checkpoint is), the
// parent is attached again (within 400 ms of it, or the case says so). The service then stops for being idle at the first
// refused checkpoint at or past its idle timeout after the first refused checkpoint after that attach — serving on at a
// refused checkpoint already past its idle timeout after the attach itself (where a child that counted the attach alone
// would have stopped). The same precision as the case above: a stop held back by less than 40 ms is not told apart.
// Not on Windows, where checkpoints are 6 s apart (each takes a PowerShell proof); the attach handler is the same code.
test('#384: with no option, a parent attached again while its record is refused counts once more at the next refused checkpoint', {
  timeout: 2 * STOP_BUDGET, skip: process.platform === 'win32' && 'checkpoints are 6 s apart on Windows',
}, async (t) => {
  const IDLE = 2500;
  for (const code of ['EBUSY', 'EPERM']) {
    await t.test(code, async (t) => {
      const { storeDir, api, parent, flag, log, closed, stderr } = await serveRefusedRecord(t, code,
        { idleTimeoutMs: IDLE, checkpointMs: 1000 }, { scope: 'checkpoint' });
      fs.writeFileSync(flag, '');
      await until(() => refusalsIn(log).length >= 1, 30_000);
      const first = refusalsIn(log)[0];
      await api.ensureStudyService(storeDir, { parentIdentity: { pid: parent.pid, startTime: parent.startTime }, existingOnly: true });
      const reattached = Date.now();
      await until(() => /^STUDY_CHILD_STOPPED /m.test(stderr()), 60_000);
      const { code: exit, err } = await closed;
      const stopEntry = stopEntryIn(log);
      const stoppedAt = stopEntry?.at ?? Infinity;
      const after = refusalsIn(log).filter((entry) => entry.at > reattached && entry.at <= stoppedAt);
      const inThatCheckpoint = Number.isFinite(stoppedAt) && after.length > 0 && after.at(-1).cb === stopEntry.cb;
      const servedOn = after.slice(0, -1).some((entry) => entry.at >= reattached + IDLE);
      const atFirstPast = after.length >= 2 && after.slice(0, -1).every((entry) => entry.at - after[0].at < IDLE + 40) && stoppedAt - after[0].at >= IDLE - 25;
      assert.deepEqual([reattached - first.at < 400, inThatCheckpoint, servedOn, atFirstPast, /^STUDY_CHILD_STOPPED (\S+)/m.exec(err)?.[1], exit],
        [true, true, true, true, 'idle', 0],
        `${err}\nattached ${reattached - first.at} ms after the first refusal; refusals after it ${after.map((entry) => entry.at - reattached)}, stopped ${stoppedAt - reattached}`);
    });
  }
});

// #384: the real checkpoint of a study service child, its own read of the parent's loop lock record refused by the file
// system — EBUSY, a Windows sharing violation, and EPERM, a pending deletion. A preload in the child
// (test/helpers/refuse-record-preload.mjs) refuses the record's opens while a flag file exists, and counts them; the
// child's code is unchanged. The parent is attached by the client as in production, once the child serves.
// - With no test option (the production configuration), refused for a while (ten checkpoints and more, well inside the
//   idle timeout), then readable again: the registration is kept, so once the record reads again the service outlives
//   twice its idle timeout, and says nothing about it. Main drops it at the first refusal and idles out. Then refused
//   for good: the parent is never counted alive while refused, so the service stops for being idle — still silent.
//   The same with the option given as false: the child takes it, and is as silent.
// - With the parent lines option, refused, then read again, then refused for good: the child says so once when the reads
//   start throwing (with the refusal's code), once when one completes again, once when they start throwing again — and,
//   the parent never counted alive while refused, the service stops for being idle. The same for a refusal that names
//   no code at all (`fs=none`).
// - With no option, the first refused checkpoint after a proven one counts as activity once (main's `hadLiveParent`):
//   the child decides to stop within one checkpoint after its idle timeout from the first refusal, both read on its own
//   clock (the preload logs when the child writes its STUDY_CHILD_STOPPED line, before its listener and files are
//   closed). (Checkpoints 1,000 ms apart and an idle timeout of 2,500: with that one refresh the child stops at the third
//   refused checkpoint after the first, about 3,000 ms on; without it at the second, about 2,000; with a second refresh
//   at the fourth, about 4,000. The window [2,500, 3,500) leaves half a checkpoint each side.)
test('#384: a real checkpoint keeps a parent whose record its reads find refused (EBUSY, EPERM) for a while, says so with the option, and idles out while it stays so', {
  timeout: 4 * STOP_BUDGET, skip: process.platform === 'win32' ? 'sub-second checkpoints; the Windows refusals are what the preload stands in for' : false,
}, async (t) => {
  const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const IDLE = 2500;
  const serveRefused = (t, code, extra) => serveRefusedRecord(t, code, { idleTimeoutMs: IDLE, checkpointMs: 50, ...extra });
  // With no option, and with the option given as false (the child takes it, starts, and writes no line).
  for (const [code, how, extra] of [['EBUSY', 'no option', {}], ['EPERM', 'no option', {}], ['EPERM', 'the option false', { noteParents: false }]]) {
    await t.test(`${code}, ${how}: refused for a while, then for good`, async (t) => {
      const { storeDir, api, flag, log, attached, closed, stderr } = await serveRefused(t, code, extra);
      fs.writeFileSync(flag, '');
      // Ten refused checkpoints, observed, well inside the idle timeout.
      await until(() => refusalsIn(log).length >= 10, IDLE - 500);
      fs.rmSync(flag);
      const refusals = refusalsIn(log);
      await wait(IDLE * 2);
      const kept = await api.inspectStudyService(storeDir).then((found) => found.instanceId === attached.instanceId, () => false);
      // Refused again, to the end.
      fs.writeFileSync(flag, '');
      await until(() => /^STUDY_CHILD_STOPPED /m.test(stderr()), IDLE * 4);
      const { code: exit, err } = await closed;
      const stopped = /^STUDY_CHILD_STOPPED (\S+)/m.exec(err)?.[1];
      assert.deepEqual([kept, refusals.length >= 10, [...new Set(refusalsIn(log).map((entry) => entry.code))], /STUDY_CHILD_PARENT_/.test(err), stopped, exit,
        await api.inspectStudyService(storeDir)], [true, true, [code], false, 'idle', 0, { status: 'stopped' }],
      `the checkpoint dropped a parent whose record was refused for a while (${refusals.length} refusals), or counted it alive while refused: ${err}`);
    });
  }
  for (const code of ['EBUSY', 'EPERM', 'none']) {
    await t.test(`${code}, the parent lines option: refused, read again, refused for good`, async (t) => {
      const { storeDir, api, parent, flag, log, closed, stderr } = await serveRefused(t, code, { noteParents: true });
      const said = () => stderr().split('\n').filter((line) => line.startsWith('STUDY_CHILD_PARENT_'));
      fs.writeFileSync(flag, '');
      await until(() => said().length >= 1, IDLE - 500);
      fs.rmSync(flag);
      await until(() => said().length >= 2, IDLE - 500);
      fs.writeFileSync(flag, '');
      await until(() => /^STUDY_CHILD_STOPPED /m.test(stderr()), IDLE * 4);
      const stopped = /^STUDY_CHILD_STOPPED (\S+)/m.exec(stderr())[1];
      const { code: exit, err } = await closed;
      const pid = /^STUDY_CHILD_STOPPED \S+ pid=(\d+)/m.exec(err)?.[1];
      const unread = `STUDY_CHILD_PARENT_UNREAD pid=${pid} parent=${parent.pid} code=STUDY_DESCRIPTOR_CORRUPT fs=${code}`;
      assert.deepEqual([said(), stopped, exit, refusalsIn(log).length > 2, await api.inspectStudyService(storeDir)],
        [[unread, `STUDY_CHILD_PARENT_READ pid=${pid} parent=${parent.pid}`, unread], 'idle', 0, true, { status: 'stopped' }], err);
    });
  }
  await t.test('EBUSY, no option: the first refused checkpoint after a proven one counts as activity once', async (t) => {
    const SLOW = 1000, IDLE_SLOW = 2500;
    const { storeDir, api, flag, log, closed, stderr } = await serveRefused(t, 'EBUSY', { idleTimeoutMs: IDLE_SLOW, checkpointMs: SLOW });
    // Two proven checkpoints after the attach, then refused for good.
    await wait(2 * SLOW + SLOW / 2);
    fs.writeFileSync(flag, '');
    await until(() => /^STUDY_CHILD_STOPPED /m.test(stderr()), IDLE_SLOW * 4);
    const { code: exit, err } = await closed;
    const first = refusalsIn(log)[0]?.at, exited = stoppedIn(log);
    const stopped = /^STUDY_CHILD_STOPPED (\S+)/m.exec(err)?.[1];
    // The child stops no sooner than the idle timeout after the first refusal and before the checkpoint after that, both
    // on its own clock: the first refused checkpoint counted once, the later ones not.
    assert.deepEqual([stopped, exit, exited - first >= IDLE_SLOW, exited - first < IDLE_SLOW + SLOW, /STUDY_CHILD_PARENT_/.test(err),
      await api.inspectStudyService(storeDir)], ['idle', 0, true, true, false, { status: 'stopped' }], `exited ${exited - first} ms after the first refusal: ${err}`);
  });
});

// #384: the client's reading of the service's answer to a parent attach. Only the explicit refusal of the parent
// (409 PARENT_IDENTITY_MISMATCH — an older service that does not know the new loop lock, #256) is a mismatch; any
// other refusal is a study failure. Nothing is sent again.
test('#384: a parent attach is a mismatch only when the service says so; another refusal is a study failure', async () => {
  const { attachAnswer } = await service();
  assert.equal(typeof attachAnswer, 'function', 'tools/study-service.js exports attachAnswer');
  const answers = [
    [{ status: 200, body: { ok: true } }, null],
    [{ status: 409, body: { ok: false, code: 'PARENT_IDENTITY_MISMATCH' } }, 'PARENT_IDENTITY_MISMATCH'],
    // The status and the code decide; the body's other fields do not.
    [{ status: 409, body: { code: 'PARENT_IDENTITY_MISMATCH' } }, 'PARENT_IDENTITY_MISMATCH'],
    [{ status: 409, body: { ok: true, code: 'PARENT_IDENTITY_MISMATCH' } }, 'PARENT_IDENTITY_MISMATCH'],
    [{ status: 500, body: { ok: false, code: 'STUDY_DESCRIPTOR_CORRUPT' } }, 'STUDY_DESCRIPTOR_CORRUPT'],
    [{ status: 500, body: { ok: false, code: 'ERROR' } }, 'STUDY_DESCRIPTOR_CORRUPT'],
    [{ status: 401, body: { ok: false, code: 'UNAUTHORIZED' } }, 'STUDY_DESCRIPTOR_CORRUPT'],
    [{ status: 200, body: { ok: false } }, 'STUDY_DESCRIPTOR_CORRUPT'],
    [{ status: 409, body: { ok: false, code: 'LOCKED' } }, 'STUDY_DESCRIPTOR_CORRUPT'],
    // Under 409 the code must be the string itself, not something that compares loosely equal to it.
    [{ status: 409, body: { ok: false, code: ['PARENT_IDENTITY_MISMATCH'] } }, 'STUDY_DESCRIPTOR_CORRUPT'],
    [{ status: 409, body: { ok: false, code: { toString: null } } }, 'STUDY_DESCRIPTOR_CORRUPT'],
    [{ status: 503, body: null }, 'STUDY_DESCRIPTOR_CORRUPT'],
    [{ status: 200, body: null }, 'STUDY_DESCRIPTOR_CORRUPT'],
    [{ status: 200, body: false }, 'STUDY_DESCRIPTOR_CORRUPT'],
    [{ status: 500, body: { ok: false, code: { toString: null } } }, 'STUDY_DESCRIPTOR_CORRUPT'],
    // The mismatch code under another status is not the explicit refusal.
    [{ status: 500, body: { ok: false, code: 'PARENT_IDENTITY_MISMATCH' } }, 'STUDY_DESCRIPTOR_CORRUPT'],
    [{ status: 400, body: { ok: false, code: 'PARENT_IDENTITY_MISMATCH' } }, 'STUDY_DESCRIPTOR_CORRUPT'],
    [{ status: 200, body: { ok: false, code: 'PARENT_IDENTITY_MISMATCH' } }, 'STUDY_DESCRIPTOR_CORRUPT'],
    // An attach is accepted only by a 200 (not another success status) whose `ok` is the boolean true.
    [{ status: 503, body: { ok: true } }, 'STUDY_DESCRIPTOR_CORRUPT'],
    [{ status: 202, body: { ok: true } }, 'STUDY_DESCRIPTOR_CORRUPT'],
    [{ status: 200, body: { ok: 'true' } }, 'STUDY_DESCRIPTOR_CORRUPT'],
    [{ status: 200, body: { ok: 1 } }, 'STUDY_DESCRIPTOR_CORRUPT'],
  ];
  assert.deepEqual(answers.map(([answer]) => attachAnswer(answer)), answers.map(([, code]) => code));
});

// #384: a request with no parsed answer keeps main's rule (#256): it is sent again only after a transport failure, and
// only while the parent's lock, read again, names the same live process — pid and start time both.
test('#384: a lost parent attach is sent again only while the parent reads as the very same live process', async () => {
  const { resendsAttach } = await service();
  assert.equal(typeof resendsAttach, 'function', 'tools/study-service.js exports resendsAttach');
  const identity = { pid: 4242, startTime: 'utc-v1:2026-12-09T00:00:00.000Z' };
  const same = { ...identity, status: 'alive' };
  const lost = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
  // The same loss in its wrapped form: a STUDY_DESCRIPTOR_CORRUPT whose message names the transport (`transportDetail`).
  const wrapped = Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT health transport TypeError  fetch failed cause=ECONNRESET'), { code: 'STUDY_DESCRIPTOR_CORRUPT' });
  const rows = [
    ...[['', lost], [' (wrapped)', wrapped]].flatMap(([form, error]) => [
      [`the same live parent${form}`, error, same, true],
      [`another start time under the same pid${form}`, error, { ...same, startTime: 'utc-v1:2026-12-09T00:00:01.000Z' }, false],
      [`another pid${form}`, error, { ...same, pid: 4243 }, false],
      [`a dead parent${form}`, error, { ...same, status: 'dead' }, false],
      [`an unknown parent${form}`, error, { ...same, status: 'unknown' }, false],
      [`no lock${form}`, error, null, false],
    ]),
    ['not a transport failure', Object.assign(new Error('refused'), { code: 'STUDY_DESCRIPTOR_CORRUPT' }), same, false],
  ];
  assert.deepEqual(rows.map(([label, error, after]) => [label, resendsAttach(error, after, identity)]),
    rows.map(([label, , , expected]) => [label, expected]));
});

// #533: what a case of the #384 test below does to the parent's lock, inside one proof of the running service: a name the
// proof listed is not there when it is asked about, and the lock is back before the proof ends.
test('#533 a lock moved away and put back inside a proof: the same names come back to a final refusal, new names are proved again', async () => {
  const { aclTransaction } = await service();
  const proofAround = (putBack) => {
    const root = createOwnedTempDir('holdem-study-put-back');
    fs.mkdirSync(path.join(root, '.training'), { mode: 0o700 });
    let parent = acquireOwnedLock(root, 'loop.lock.d');
    const movedLock = path.join(root, 'moved-loop-lock');
    let proofs = 0;
    const prove = (entries, { onUnproven }) => {
      proofs += 1;
      if (proofs > 1) return true;
      fs.renameSync(parent.dir, movedLock);
      parent = putBack(root, parent, movedLock);
      onUnproven('powershell:status=1 Could not find file');
      return false;
    };
    try {
      // The proofs made by the time the body runs: a changed listing is proved again before anything is done.
      return ['proved', aclTransaction({ root, training: path.join(root, '.training') }, () => proofs, { platform: 'win32', prove })];
    } catch (error) { return [error.code, proofs]; } finally { releaseOwnedLock(parent); }
  };
  assert.deepEqual([
    proofAround((root, held, movedLock) => { fs.renameSync(movedLock, held.dir); return held; }),
    proofAround((root, held, movedLock) => takeLockAnew(root, held, [movedLock])),
  ], [['STUDY_DESCRIPTOR_CORRUPT', 1], ['proved', 2]]);
});

// A lock held by a live process other than this one, until `stop()`: the child takes it, says so, and lets it go when
// its stdin ends.
async function liveOwnedLock(dir, name) {
  const href = new URL('../engine/state.js', import.meta.url).href;
  const child = registerOwnedProcess(spawn(process.execPath, ['--input-type=module', '-e', `
import { acquireOwnedLock, releaseOwnedLock } from ${JSON.stringify(href)};
const handle = acquireOwnedLock(process.argv[1], process.argv[2]);
process.stdout.write('held\\n');
process.stdin.resume();
process.stdin.on('end', () => { releaseOwnedLock(handle); process.exit(0); });`, dir, name], { stdio: ['pipe', 'pipe', 'pipe'] }), 'live lock owner');
  let out = '', err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const closed = new Promise((resolve) => child.on('close', resolve));
  await new Promise((resolve, reject) => {
    child.stdout.on('data', () => { if (out.includes('held\n')) resolve(); });
    closed.then((code) => reject(new Error(`the owner exited ${code} before it held the lock: ${err}`)));
  });
  return { pid: child.pid, stop: async () => { child.stdin.end(); assert.equal(await closed, 0, err); } };
}

// A parent's lock that a case moved away (`away`: where its record, or the whole lock, went), put back as a parent would
// have it again: what is left is set aside and the lock is taken anew — nothing is renamed back. A running service proves
// the names of this lock around its own reads: a name that comes back as the same one inside a proof reads as a listing that
// held still with a name it could not prove, which is final and stops the service (#533). Names that are new are a listing
// that changed, and the proof is made again.
function takeLockAnew(storeDir, held, away) {
  for (const file of [...away, held.dir]) setAside(file, path.join(storeDir, `aside-${randomUUID()}`));
  // The new lock is installed by a rename too: refused so, it is told as LOCKED over a name that is not there.
  return made(() => acquireOwnedLock(storeDir, 'loop.lock.d'), (error) => error.code === 'LOCKED' && absent(held.dir));
}

// A program that holds a name may refuse its rename for a moment (Windows): made again until it goes, within a bound.
function setAside(file, aside) {
  if (!absent(file)) made(() => fs.renameSync(file, aside), (error) => ['EPERM', 'EACCES', 'EBUSY'].includes(error.code));
}
function made(step, momentary) {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (const started = performance.now(); ;) {
    try { return step(); } catch (error) {
      if (!momentary(error) || performance.now() - started > 5_000) throw error;
      Atomics.wait(pause, 0, 0, 20);
    }
  }
}

// #384: the same reading with a real service, on every platform: the client's request to attach its parent is
// answered in its place where a case needs it (the service itself is real and running). All the outcomes are compared
// at once.
// - A parsed refusal other than the explicit mismatch ends the attach at once: one request, the parent's lock not
//   read again after the answer, the answer's status and code in the failure (the RED) — a 200 with a JSON null body
//   too (main read the parent again), a code that is no string (one whose `toString` is null: printed as `none`,
//   never converted), the mismatch code under a status other than 409, and each refusal the classification names — the
//   child's own read refused (500 STUDY_DESCRIPTOR_CORRUPT), a 401, a 409 LOCKED, a 200 with `ok: false`, a 202 with
//   `ok: true`. The explicit mismatch (409
//   PARENT_IDENTITY_MISMATCH) ends it the same way, as a mismatch.
// - The rest is main's (#256) and pinned here as controls: a request that times out (the shared budget not spent) or
//   is answered with a body that does not parse ends after one request and one read of the parent; one lost to
//   `fetch failed` is sent again after the parent is read again (between the two requests), and ends a study failure
//   naming it if the parent let its lock go meanwhile, or if another live process holds the lock in its place, or if
//   the parent's owner cannot be proved (its record gone, or on macOS its start time not provable); after a 200, the client's own check that finds the parent's
//   record gone is a mismatch, and so is one that finds another live process holding the lock in the parent's place
//   (on macOS also the same pid with another start time), the parent dead with its record in place, or (on macOS) its
//   start time not provable; a 200 with `ok: true` is the attach whatever code it carries;
//   after a 200, a PowerShell timeout in that check is followed by another read of the parent and the request sent
//   again; after a lost request (in either form), a read of the parent again that fails ends the attach with that
//   failure, nothing sent again.
// Every case reads the parent's record before its request (`atPost` > 0), so a zero after it is a real count.
test('#384: a real service\'s parent attach refused another way ends at once; the transport retries are main\'s', { timeout: STOP_BUDGET }, async (t) => {
  const { watchParentRecord } = await import('./helpers/parent-record-watch.mjs');
  const storeDir = createOwnedTempDir('holdem-study-attach-answer');
  let parent = acquireOwnedLock(storeDir, 'loop.lock.d');
  const record = path.join(parent.dir, 'pid');
  const moved = path.join(storeDir, 'moved-loop-record');
  const movedLock = path.join(storeDir, 'moved-loop-lock');
  const putBack = () => {
    if (fs.existsSync(movedLock) || fs.existsSync(moved)) parent = takeLockAnew(storeDir, parent, [movedLock, moved]);
  };
  let replacement = null;
  t.after(async () => { await replacement?.stop(); putBack(); releaseOwnedLock(parent); });
  const { api } = await launch(t, {}, storeDir);
  // `reads`: an attach that succeeds reports the opens of the record after its first request instead of the events
  // between its first two requests.
  const attach = async ({ answer = null, failAfterPost = null, detail = [], reads = false } = {}) => {
    const watch = watchParentRecord(storeDir, { answer, failAfterPost });
    try {
      return await api.ensureStudyService(storeDir, { parentIdentity: { pid: parent.pid, startTime: parent.startTime }, existingOnly: true })
        .then(() => ['attached', watch.posts, watch.atPost > 0, reads ? watch.afterPost() : watch.betweenPosts()], (error) => [error.code,
          detail.every((pattern) => pattern.test(String(error.message))), watch.posts, watch.afterPost(), watch.atPost > 0]);
    } finally {
      watch.restore();
      if (replacement) {
        await replacement.stop();
        replacement = null;
        // Setting the parent's place aside must not hide a release that left the lock.
        assert.ok(absent(parent.dir), 'the process in the parent\'s place let its lock go');
      }
      putBack();
    }
  };
  const json = (status, body) => () => Promise.resolve(new Response(body === undefined ? '' : JSON.stringify(body),
    { status, headers: { 'content-type': 'application/json' } }));
  const once = (reply) => (n) => (n === 1 ? reply : null);
  const wrappedLoss = () => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT health transport TypeError  fetch failed cause=ECONNRESET'),
    { code: 'STUDY_DESCRIPTOR_CORRUPT' });
  // The parent dead after the lost request, its record left as it was: from the request on, the client's liveness
  // lookup of the parent's pid (`process.kill(pid, 0)`) answers ESRCH, as for a process that has exited.
  // `answered`: the request answered 200 `{ ok: true }` instead of lost, so the client's own check after it decides.
  const deadAfterPost = async (loss, answered = false) => {
    const realKill = process.kill;
    let dead = false;
    process.kill = function killSeen(pid, signal, ...rest) {
      if (dead && Number(pid) === parent.pid && signal === 0) throw Object.assign(new Error(`kill ESRCH`), { code: 'ESRCH', errno: -3, syscall: 'kill' });
      return realKill.call(this, pid, signal, ...rest);
    };
    try {
      return await attach(answered ? { answer: once(() => { dead = true; return json(200, { ok: true })(); }) }
        : { answer: once(() => { dead = true; return Promise.reject(loss()); }), detail: [/fetch failed/] });
    } finally { process.kill = realKill; }
  };
  const seen = [
    await attach({ answer: once(json(500, { ok: false, code: 'ERROR' })), detail: [/ status=500 code=ERROR$/] }),
    // The child's own read refused (its parsed answer 500 STUDY_DESCRIPTOR_CORRUPT): final the same way, the answer's
    // status and code in the failure.
    await attach({ answer: once(json(500, { ok: false, code: 'STUDY_DESCRIPTOR_CORRUPT' })), detail: [/ status=500 code=STUDY_DESCRIPTOR_CORRUPT$/] }),
    await attach({ answer: once(json(500, { ok: false, code: { toString: null } })), detail: [/ status=500 code=none$/] }),
    await attach({ answer: once(json(500, { ok: false, code: 'PARENT_IDENTITY_MISMATCH' })),
      detail: [/ status=500 code=PARENT_IDENTITY_MISMATCH$/] }),
    await attach({ answer: once(json(401, { ok: false, code: 'UNAUTHORIZED' })), detail: [/ status=401 code=UNAUTHORIZED$/] }),
    // The mismatch code under a 400: not the mismatch, and its code named whole in the failure.
    await attach({ answer: once(json(400, { ok: false, code: 'PARENT_IDENTITY_MISMATCH' })), detail: [/ status=400 code=PARENT_IDENTITY_MISMATCH$/] }),
    await attach({ answer: once(json(409, { ok: false, code: 'LOCKED' })), detail: [/ status=409 code=LOCKED$/] }),
    await attach({ answer: once(json(200, { ok: false })), detail: [/ status=200 code=none$/] }),
    // The mismatch code under a 200: not the mismatch, and its code named whole in the failure.
    await attach({ answer: once(json(200, { ok: false, code: 'PARENT_IDENTITY_MISMATCH' })), detail: [/ status=200 code=PARENT_IDENTITY_MISMATCH$/] }),
    // A 200 with `ok: true` is the attach, whatever code it also carries: one request, the record read once after it.
    await attach({ answer: once(json(200, { ok: true, code: 'PARENT_IDENTITY_MISMATCH' })), reads: true }),
    await attach({ answer: once(json(202, { ok: true })), detail: [/ status=202 code=none$/] }),
    await attach({ answer: once(json(409, { ok: false, code: 'PARENT_IDENTITY_MISMATCH' })) }),
    // The same with `ok: true`, and with no `ok` at all: the mismatch all the same.
    await attach({ answer: once(json(409, { ok: true, code: 'PARENT_IDENTITY_MISMATCH' })) }),
    await attach({ answer: once(json(409, { code: 'PARENT_IDENTITY_MISMATCH' })) }),
    await attach({ answer: once(() => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))) }),
    await attach({ answer: once(json(503)) }),
    await attach({ answer: once(json(200, null)), detail: [/ status=200 code=none$/] }),
    // A body that is another JSON primitive is a parsed answer too: false, a string, a number (0, as DESIGN §6 names it),
    // true.
    await attach({ answer: once(json(200, false)), detail: [/ status=200 code=none$/] }),
    await attach({ answer: once(json(200, 'ok')), detail: [/ status=200 code=none$/] }),
    await attach({ answer: once(json(200, 0)), detail: [/ status=200 code=none$/] }),
    await attach({ answer: once(json(200, true)), detail: [/ status=200 code=none$/] }),
    // And an object whose `ok` is truthy but not true.
    await attach({ answer: once(json(200, { ok: 1 })), detail: [/ status=200 code=none$/] }),
    await attach({ answer: once(() => Promise.reject(new TypeError('fetch failed'))) }),
    // The same lost request in its wrapped form (a STUDY_DESCRIPTOR_CORRUPT whose message names the transport, as
    // `transportDetail` writes it): sent again once the same live parent is proved.
    await attach({ answer: once(() => Promise.reject(wrappedLoss())) }),
    // A released lock: its whole directory is gone (the client reads no lock at all).
    await attach({ answer: once(() => { fs.renameSync(parent.dir, movedLock); return Promise.reject(new TypeError('fetch failed')); }),
      detail: [/fetch failed/] }),
    // Another live process took the lock in the parent's place: not the parent attached, so not sent again.
    await attach({ answer: once(async () => {
      fs.renameSync(parent.dir, movedLock);
      replacement = await liveOwnedLock(storeDir, 'loop.lock.d');
      throw new TypeError('fetch failed');
    }), detail: [/fetch failed/] }),
    // The parent's record gone after the lost request, its directory left (the client reads a lock whose owner it
    // cannot prove, `unknown`): not sent again, in either form of the loss.
    await attach({ answer: once(() => { fs.renameSync(record, moved); return Promise.reject(new TypeError('fetch failed')); }), detail: [/fetch failed/] }),
    await attach({ answer: once(() => { fs.renameSync(record, moved); return Promise.reject(wrappedLoss()); }), detail: [/fetch failed/] }),
    // The parent dead after the lost request, its record in place (the client reads a dead owner): not sent again, in
    // either form of the loss.
    await deadAfterPost(() => new TypeError('fetch failed')),
    await deadAfterPost(wrappedLoss),
    // The parent dead after a 200, its record in place: the client's own check finds the owner dead, a mismatch.
    await deadAfterPost(null, true),
    // The same two, the lost request in its wrapped form: not sent again either.
    await attach({ answer: once(() => { fs.renameSync(parent.dir, movedLock); return Promise.reject(wrappedLoss()); }), detail: [/fetch failed/] }),
    await attach({ answer: once(async () => {
      fs.renameSync(parent.dir, movedLock);
      replacement = await liveOwnedLock(storeDir, 'loop.lock.d');
      throw wrappedLoss();
    }), detail: [/fetch failed/] }),
    await attach({ answer: once(() => { fs.renameSync(record, moved); return json(200, { ok: true })(); }) }),
    // After a 200, the parent's whole lock released (its directory gone too): the client's own check reads no lock, a
    // mismatch.
    await attach({ answer: once(() => { fs.renameSync(parent.dir, movedLock); return json(200, { ok: true })(); }) }),
    // After a 200, another live process holds the lock in the parent's place: the client's own check finds it, a mismatch.
    await attach({ answer: once(async () => {
      fs.renameSync(parent.dir, movedLock);
      replacement = await liveOwnedLock(storeDir, 'loop.lock.d');
      return json(200, { ok: true })();
    }) }),
    await attach({ failAfterPost: () => Object.assign(
      new Error('STUDY_DESCRIPTOR_CORRUPT before powershell:status=null error=ETIMEDOUT stderr='), { code: 'STUDY_DESCRIPTOR_CORRUPT' }) }),
    // A lost request, and the read of the parent again after it fails (its open refused, EACCES): that failure ends the
    // attach — the parent is not taken as alive, and nothing is sent again.
    await attach({ answer: once(() => Promise.reject(new TypeError('fetch failed'))),
      failAfterPost: () => Object.assign(new Error(`EACCES: permission denied, open '${record}'`), { code: 'EACCES', errno: -13, syscall: 'open', path: record }),
      detail: [/EACCES/] }),
    // The same after the lost request in its wrapped form.
    await attach({ answer: once(() => Promise.reject(wrappedLoss())),
      failAfterPost: () => Object.assign(new Error(`EACCES: permission denied, open '${record}'`), { code: 'EACCES', errno: -13, syscall: 'open', path: record }),
      detail: [/EACCES/] }),
  ];
  // The one real service ran through every case: one that stopped answers "attached" to all that follow, with no request.
  assert.equal((await api.inspectStudyService(storeDir)).status, 'running', JSON.stringify(seen));
  assert.deepEqual(seen, [
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    // 500 STUDY_DESCRIPTOR_CORRUPT: no open of the parent's record after it.
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    // 401, 400 with the mismatch code, 409 LOCKED, 200 without `ok: true` (and with the mismatch code), 202: refusals, final.
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    // 200 `{ ok: true }` with the mismatch code: attached.
    ['attached', 1, true, 1],
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    // The explicit mismatch, with `ok: false`, with `ok: true` and with no `ok`.
    ['PARENT_IDENTITY_MISMATCH', true, 1, 0, true],
    ['PARENT_IDENTITY_MISMATCH', true, 1, 0, true],
    ['PARENT_IDENTITY_MISMATCH', true, 1, 0, true],
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 1, true],
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 1, true],
    // A 200 whose body is JSON null is a parsed answer, final as any other refusal (main read the parent again).
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    // So is one whose body is `false`, a string, `0`, `true`, or `{ ok: 1 }`.
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    ['attached', 2, true, 'open'],
    ['attached', 2, true, 'open'],
    // The parent let its lock go after the lost request: no lock, nothing to open.
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    // Another live owner's lock is read once and refused.
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 1, true],
    // The record gone, its directory left: one request, the reread opening nothing.
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    // The parent dead, its record in place: one request, the record read once after it.
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 1, true],
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 1, true],
    // The parent dead after a 200: a mismatch, one request, the record read once after it.
    ['PARENT_IDENTITY_MISMATCH', true, 1, 1, true],
    // The same, after the wrapped form.
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 1, true],
    // The record is gone, so the check after the 200 finds nothing to open.
    ['PARENT_IDENTITY_MISMATCH', true, 1, 0, true],
    // The whole lock released after the 200: no lock, nothing to open, a mismatch.
    ['PARENT_IDENTITY_MISMATCH', true, 1, 0, true],
    // Another live owner after the 200: its record read once, a mismatch.
    ['PARENT_IDENTITY_MISMATCH', true, 1, 1, true],
    ['attached', 2, true, 'fail,open'],
    // The read again after a lost request fails: one request, no open of the record after it — in either form of the loss.
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
    ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true],
  ]);
  // The attach's deadline passes after a lost request, once the read of the parent again has proved the same live
  // parent (main's rule would send it again): no request is sent past the deadline — one request, the record read once
  // after it, the attach ending a study failure. The platform clock the client reads (`platformNow`) is driven: an hour
  // on from the attach loop's first reading after that read again (the frame that reads the clock is `attachParent`'s
  // own, not the read's), so the read again itself runs on the clock as it was.
  {
    const HOUR = 3_600_000;
    const watch = watchParentRecord(storeDir, { answer: once(() => Promise.reject(new TypeError('fetch failed'))) });
    const real = () => performance.now();
    let jumped = false;
    const byAttachLoop = () => {
      const frames = String(new Error().stack).split('\n');
      const at = frames.findIndex((frame) => /\bplatformNow\b/.test(frame));
      return at >= 0 && /^\s*at attachParent \(/.test(frames[at + 1] ?? '');
    };
    const now = () => {
      if (!jumped && watch.afterPost() > 0 && byAttachLoop()) jumped = true;
      return real() + (jumped ? HOUR : 0);
    };
    let expired;
    try {
      expired = await withPlatformDeadline(real() + 10 * HOUR, () => api.ensureStudyService(storeDir, { parentIdentity: { pid: parent.pid, startTime: parent.startTime }, existingOnly: true }), { now })
        .then(() => ['attached', watch.posts], (error) => [error.code, watch.posts, watch.afterPost(), watch.atPost > 0]);
    } finally { watch.restore(); putBack(); }
    assert.deepEqual([jumped, expired], [true, ['STUDY_DESCRIPTOR_CORRUPT', 1, 1, true]], 'the deadline passed after the read again');
  }
  // The same pid read again as another live process — another start time, as a reused pid reads: macOS, where a start
  // time is fixed at fork and a different one proves another process. After the lost request (or the 200) the parent's record is
  // rewritten with another start time, and `ps` (the client's start time lookup, `execFileSync`) is stood in to answer
  // that start time for the parent's pid, so the client reads a live owner with the same pid and another start time. Not
  // the parent attached, so not sent again: one request, the record opened once after it, in either form of the loss.
  if (process.platform === 'darwin') {
    const childProcess = (await import('node:child_process')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const original = fs.readFileSync(record, 'utf8');
    const [pidLine, kind] = original.split('\n');
    const other = 'Mon Jan  1 00:00:00 2024';
    const realExec = childProcess.execFileSync;
    const standIn = () => {
      fs.writeFileSync(record, `${pidLine}\n${kind}\n${other}`);
      childProcess.execFileSync = function psStoodIn(file, args, ...rest) {
        if (file === 'ps' && Array.isArray(args) && args.includes(String(parent.pid)) && args.includes('lstart=')) return `${other}\n`;
        return realExec.call(this, file, args, ...rest);
      };
      syncBuiltinESMExports();
    };
    const restore = () => {
      childProcess.execFileSync = realExec;
      syncBuiltinESMExports();
      fs.writeFileSync(record, original);
    };
    const reused = [];
    for (const lose of [() => new TypeError('fetch failed'), wrappedLoss]) {
      try {
        reused.push(await attach({ answer: once(() => { standIn(); return Promise.reject(lose()); }), detail: [/fetch failed/] }));
      } finally { restore(); }
    }
    assert.deepEqual(reused, [['STUDY_DESCRIPTOR_CORRUPT', true, 1, 1, true], ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 1, true]], 'the same pid, another start time');
    // The same reused pid found by the client's own check after a 200: another process, so a mismatch — one request,
    // the record opened once after it.
    let afterOk;
    try {
      afterOk = await attach({ answer: once(() => { standIn(); return json(200, { ok: true })(); }) });
    } finally { restore(); }
    assert.deepEqual(afterOk, ['PARENT_IDENTITY_MISMATCH', true, 1, 1, true], 'after a 200, the same pid with another start time');
    // The parent's record left as it was — the same pid and start time the attach names — and its start time not
    // provable after the lost request (`ps` stood in to fail, as a lookup that timed out): the client reads a lock whose
    // owner it cannot prove (`unknown`, with that pid and start time). Not sent again: one request, the record opened
    // once after it, in either form of the loss.
    const inconclusive = () => {
      childProcess.execFileSync = function psStoodIn(file, args, ...rest) {
        if (file === 'ps' && Array.isArray(args) && args.includes(String(parent.pid)) && args.includes('lstart=')) {
          throw Object.assign(new Error('spawnSync ps ETIMEDOUT'), { code: 'ETIMEDOUT' });
        }
        return realExec.call(this, file, args, ...rest);
      };
      syncBuiltinESMExports();
    };
    const unproved = [];
    for (const lose of [() => new TypeError('fetch failed'), wrappedLoss]) {
      try {
        unproved.push(await attach({ answer: once(() => { inconclusive(); return Promise.reject(lose()); }), detail: [/fetch failed/] }));
      } finally { restore(); }
    }
    assert.deepEqual([fs.readFileSync(record, 'utf8'), unproved], [original, [['STUDY_DESCRIPTOR_CORRUPT', true, 1, 1, true], ['STUDY_DESCRIPTOR_CORRUPT', true, 1, 1, true]]],
      'the same record, its start time not provable');
    // The same record whose start time cannot be proved, found by the client's own check after a 200: not the parent
    // proved, a mismatch — one request, the record opened once after it.
    let unprovedAfterOk;
    try {
      unprovedAfterOk = await attach({ answer: once(() => { inconclusive(); return json(200, { ok: true })(); }) });
    } finally { restore(); }
    assert.deepEqual([fs.readFileSync(record, 'utf8'), unprovedAfterOk], [original, ['PARENT_IDENTITY_MISMATCH', true, 1, 1, true]],
      'after a 200, the same record, its start time not provable');
  }
});

// #384 (§2.3, §6): the child's own read of the parent's record refused while it handles a real attach — the request
// reaching the child, not answered in its place. The preload refuses the record's opens in the child (EBUSY, EPERM)
// while the flag exists; this process's client is watched as above. The child answers 500 STUDY_DESCRIPTOR_CORRUPT on
// the wire, and the client ends with that failure at once: one attach request, the answer's status and code in its
// message, no open of the parent's record after it. With the parent already attached, and as the first attach of a
// child with no parent registered (a new game's).
test('#384: a real child whose own read of the parent record is refused at an attach answers 500 STUDY_DESCRIPTOR_CORRUPT, final', { timeout: 4 * STOP_BUDGET }, async (t) => {
  const { watchParentRecord } = await import('./helpers/parent-record-watch.mjs');
  for (const [code, first] of [['EBUSY', false], ['EPERM', false], ['EBUSY', true], ['EPERM', true]]) {
    await t.test(`${code}${first ? ', the first attach' : ''}`, async () => {
      const { storeDir, api, parent, flag, log, closed, child } = await serveRefusedRecord(t, code, { idleTimeoutMs: 60_000, checkpointMs: 1000 }, { attach: !first });
      fs.writeFileSync(flag, '');
      let answered = null;
      const realFetch = globalThis.fetch;
      // The wire answer itself, read from a copy of the response.
      globalThis.fetch = async function fetchSeen(url, init) {
        const response = await realFetch.call(this, url, init);
        if (String(url).endsWith('/internal/parent-attach')) answered = [response.status, await response.clone().json().catch(() => null)];
        return response;
      };
      const watch = watchParentRecord(storeDir, {});
      let outcome;
      try {
        outcome = await api.ensureStudyService(storeDir, { parentIdentity: { pid: parent.pid, startTime: parent.startTime }, existingOnly: true })
          .then(() => ['attached'], (error) => [error.code, / status=500 code=STUDY_DESCRIPTOR_CORRUPT$/.test(String(error.message)), watch.posts, watch.afterPost(), watch.atPost > 0]);
      } finally { watch.restore(); globalThis.fetch = realFetch; }
      const refusedInChild = refusalsIn(log).some((entry) => entry.code === code);
      fs.rmSync(flag);
      child.kill('SIGTERM');
      await closed;
      assert.deepEqual([outcome, answered, refusedInChild],
        [['STUDY_DESCRIPTOR_CORRUPT', true, 1, 0, true], [500, { ok: false, code: 'STUDY_DESCRIPTOR_CORRUPT' }], true]);
    });
  }
});

test('#384: a study lock read refused by a Windows sharing violation is read again within the bound and its value returned; elsewhere it fails at once', async () => {
  const { readSettled } = await service();
  const busy = () => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT fs=EBUSY'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EBUSY' });
  const deadline = platformNow() + platformTimeout(30_000);
  let calls = 0;
  const value = await readSettled(() => { calls += 1; if (calls < 3) throw busy(); return 'read'; }, deadline, { platform: 'win32' });
  assert.deepEqual([value, calls], ['read', 3]);
  // Refused to the end of a short call budget (a clock that moves only while a read runs, as #306's): read again up to
  // the deadline, then the last refusal itself is thrown.
  let clock = 0, last = null;
  const starts = [];
  await assert.rejects(withPlatformDeadline(10_000, () => readSettled(() => {
    starts.push(platformNow()); clock += 40; last = busy(); throw last;
  }, 300, { platform: 'win32' }), { now: () => clock }), (error) => error === last);
  assert.deepEqual(starts, [0, 40, 80, 120, 160, 200, 240, 280]);
  // Refused for longer than the bound, with the caller's budget far from spent: read again for as long as a name
  // pending deletion is (PENDING_READ_WAIT_MS from the first refusal, on a clock each read moves on 500 ms), then the
  // last refusal itself is thrown, though the handle is let go soon after.
  for (const make of [busy, () => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT fs=EPERM'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' })]) {
    let at = 0, refusal = null;
    const begun = [];
    const outcome = await withPlatformDeadline(600_000, () => readSettled(() => {
      begun.push(at);
      at += 500;
      if (begun.at(-1) >= 5000) return 'read';
      refusal = make();
      throw refusal;
    }, 600_000, { platform: 'win32' }), { now: () => at }).then((value) => value, (error) => error);
    assert.deepEqual([outcome === refusal, begun], [true, [0, 500, 1000, 1500, 2000, 2500, 3000, 3500, 4000]], refusal?.fsCode);
  }
  // The bound to the millisecond: the first read is refused at 1,000 ms, which fixes the bound at 5,000 ms. A read
  // begun at 4,999 ms — or at 4,999.75 ms, on a clock read in fractions — runs and its value stands; one that would
  // begin at 5,000 ms is never begun, and the refusal before it is thrown. `EBUSY` and `EPERM` alike.
  // With the platform passed, and with no third argument, as the client's own calls make it (`process.platform`, stood in
  // as Windows around the call).
  const standIn = Object.getOwnPropertyDescriptor(process, 'platform');
  for (const make of [busy, () => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT fs=EPERM'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' })]) {
    for (const [second, expected] of [[3999, [0, 1000, 4999]], [3999.75, [0, 1000, 4999.75]], [4000, [0, 1000]]]) {
      for (const given of [true, false]) {
        let at = 0, refusal = null;
        const begun = [];
        const takes = [1000, second];
        const read = () => {
          begun.push(at);
          if (begun.length > takes.length) return 'read';
          at += takes[begun.length - 1];
          refusal = make();
          throw refusal;
        };
        if (!given) Object.defineProperty(process, 'platform', { ...standIn, value: 'win32' });
        let outcome;
        try {
          outcome = await withPlatformDeadline(600_000, () => (given ? readSettled(read, 600_000, { platform: 'win32' }) : readSettled(read, 600_000)),
            { now: () => at }).then((value) => value, (error) => error);
        } finally { Object.defineProperty(process, 'platform', standIn); }
        const result = begun.length > takes.length ? outcome : outcome === refusal;
        assert.deepEqual([result, begun], [expected.length === 3 ? 'read' : true, expected], `${refusal?.fsCode} ${second} ${given ? 'platform passed' : 'no third argument'}`);
      }
    }
  }
  // The same off whole milliseconds: the first refusal at 1,000.75 ms fixes the bound at 5,000.75 ms. A read begun at
  // the largest clock reading below it runs and its value stands; one due at 5,000.75 ms is never begun. With the
  // platform passed and with no third argument.
  for (const make of [busy, () => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT fs=EPERM'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' })]) {
    for (const [second, runs] of [[below(5000.75), true], [5000.75, false]]) {
      for (const given of [true, false]) {
        let at = 0, refusal = null;
        const begun = [];
        const times = [1000.75, second];
        const read = () => {
          begun.push(at);
          if (begun.length > times.length) return 'read';
          at = times[begun.length - 1];
          refusal = make();
          throw refusal;
        };
        if (!given) Object.defineProperty(process, 'platform', { ...standIn, value: 'win32' });
        let outcome;
        try {
          outcome = await withPlatformDeadline(600_000, () => (given ? readSettled(read, 600_000, { platform: 'win32' }) : readSettled(read, 600_000)),
            { now: () => at }).then((value) => value, (error) => error);
        } finally { Object.defineProperty(process, 'platform', standIn); }
        assert.deepEqual([runs ? outcome : outcome === refusal, begun], [runs ? 'read' : true, runs ? [0, 1000.75, second] : [0, 1000.75]],
          `${refusal?.fsCode} ${second} ${given ? 'platform passed' : 'no third argument'}`);
      }
    }
  }
  // The bound reached during the wait after a refusal: the read that ends 1 ms before the bound is followed by a wait
  // that takes that millisecond (the clock moves at the wait, between the read and the check after it), and no read is
  // begun at the bound; the refusal before it is thrown. `EBUSY` and `EPERM` alike — with the platform passed, and with
  // no third argument (`process.platform` stood in as Windows around the call).
  const platformAround = Object.getOwnPropertyDescriptor(process, 'platform');
  const around = async (given, call) => {
    if (!given) Object.defineProperty(process, 'platform', { ...platformAround, value: 'win32' });
    try { return await call(); } finally { Object.defineProperty(process, 'platform', platformAround); }
  };
  for (const make of [busy, () => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT fs=EPERM'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' })]) {
    for (const given of [true, false]) {
      let at = 0, refusal = null;
      const begun = [];
      const outcome = await around(given, () => withPlatformDeadline(600_000, () => readSettled(() => {
        begun.push(at);
        if (begun.length > 2) return 'read';
        at += begun.length === 1 ? 1000 : 3999;
        // The wait that follows this refusal (the bound is 5,000 ms) ends at the bound.
        if (begun.length === 2) queueMicrotask(() => { at = 5000; });
        refusal = make();
        throw refusal;
      }, 600_000, ...(given ? [{ platform: 'win32' }] : [])), { now: () => at }).then((value) => value, (error) => error));
      assert.deepEqual([outcome === refusal, begun], [true, [0, 1000]], `${refusal?.fsCode} ${given ? 'platform passed' : 'no third argument'}`);
    }
  }
  // The platform budget in force around the call, shorter than the caller's deadline and the 4 s bound (60 ms; each read
  // takes 40 on a clock only reads move): read again only within it, `EBUSY` and `EPERM` alike, with the platform passed
  // and with no third argument.
  for (const make of [busy, () => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT fs=EPERM'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' })]) {
    for (const given of [true, false]) {
      let at = 0, refusal = null;
      const begun = [];
      const outcome = await around(given, () => withPlatformDeadline(60, () => readSettled(() => {
        begun.push(at);
        at += 40;
        if (begun.length > 50) return 'read';
        refusal = make();
        throw refusal;
      }, 600_000, ...(given ? [{ platform: 'win32' }] : [])), { now: () => at }).then((value) => value, (error) => error));
      assert.deepEqual([outcome === refusal, begun], [true, [0, 40]], `${refusal?.fsCode} ${given ? 'platform passed' : 'no third argument'}`);
    }
  }
  // The platform budget spent by the first refused read itself (60 ms; the read takes 100 ms): the bound cannot be set,
  // and that refusal is thrown — that very object, with its fsCode — after one read, `EBUSY` and `EPERM` alike, with the
  // platform passed and with no third argument.
  // The code each refusal carries is fixed before the call and compared with what the outcome carries after it.
  for (const [fsCode, make] of [['EBUSY', busy], ['EPERM', () => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT fs=EPERM'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' })]]) {
    for (const given of [true, false]) {
      let at = 0, refusal = null;
      const begun = [];
      const outcome = await around(given, () => withPlatformDeadline(60, () => readSettled(() => {
        begun.push(at);
        at += 100;
        if (begun.length > 1) return 'read';
        refusal = make();
        throw refusal;
      }, 600_000, ...(given ? [{ platform: 'win32' }] : [])), { now: () => at }).then((value) => value, (error) => error));
      assert.deepEqual([outcome === refusal, outcome?.code, outcome?.fsCode, begun], [true, 'STUDY_DESCRIPTOR_CORRUPT', fsCode, [0]], `${fsCode} ${given ? 'platform passed' : 'no third argument'}`);
    }
  }
  // The budget runs out during a read again (`platformTimeout` inside it throws a spent budget, which names no fsCode):
  // the refusal deferred before it is thrown, that very object, `EBUSY` and `EPERM` alike — once on a clock past the
  // bound, once a fraction of a millisecond short of it (the budget's whole milliseconds gone, #306 r1). With the
  // platform passed, and with no third argument at all, as the client's own calls make it (`process.platform`, stood
  // in as Windows around the call). The codes the refusal carries are fixed before the call and compared with the
  // outcome's after it.
  const platformOf = Object.getOwnPropertyDescriptor(process, 'platform');
  for (const [fsCode, make] of [['EBUSY', busy], ['EPERM', () => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT fs=EPERM'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' })]]) {
    for (const [start, end, bound] of [[0, 400, 200], [0.25, 100, 100.5]]) {
      for (const given of [true, false]) {
        let at = start, first = null, reads = 0;
        if (!given) Object.defineProperty(process, 'platform', { ...platformOf, value: 'win32' });
        let outcome;
        try {
          outcome = await withPlatformDeadline(10_000, () => readSettled(() => {
            reads += 1;
            if (reads === 1) { first = make(); throw first; }
            at = end;
            platformTimeout(1);
            return 'late';
          }, bound, ...(given ? [{ platform: 'win32' }] : [])), { now: () => at }).then((value) => value, (error) => error);
        } finally { Object.defineProperty(process, 'platform', platformOf); }
        assert.deepEqual([outcome === first, outcome?.code, outcome?.fsCode, reads], [true, 'STUDY_DESCRIPTOR_CORRUPT', fsCode, 2], `${fsCode} ${end} ${given ? 'given' : 'default'}`);
      }
    }
  }
  // Two refusals deferred in turn, of different codes, before the read again that spends the budget: the later refusal
  // is the one thrown, that very object with its own code (`EBUSY` then `EPERM`, and `EPERM` then `EBUSY`).
  const eperm = () => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT fs=EPERM'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' });
  for (const [makes, lastCode] of [[[busy, eperm], 'EPERM'], [[eperm, busy], 'EBUSY']]) {
    let at = 0, reads = 0;
    const refusals = [];
    const outcome = await withPlatformDeadline(10_000, () => readSettled(() => {
      reads += 1;
      if (reads <= 2) { refusals.push(makes[reads - 1]()); throw refusals.at(-1); }
      at = 500;
      platformTimeout(1);
      return 'late';
    }, 400, { platform: 'win32' }), { now: () => at }).then((value) => value, (error) => error);
    assert.deepEqual([outcome === refusals[1], outcome?.code, outcome?.fsCode, reads], [true, 'STUDY_DESCRIPTOR_CORRUPT', lastCode, 3], `then ${lastCode}`);
  }
  // Elsewhere either code fails at once, read once: with the platform passed, and with no third argument at all, as the
  // client's own calls make it (`process.platform` stood in as Linux and as Darwin around the call).
  for (const [platform, make] of [['linux', busy], ['darwin', busy],
    ['linux', () => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT fs=EPERM'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' })],
    ['darwin', () => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT fs=EPERM'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' })]]) {
    for (const given of [true, false]) {
      calls = 0;
      let thrown = null;
      if (!given) Object.defineProperty(process, 'platform', { ...platformOf, value: platform });
      let outcome;
      try {
        outcome = await readSettled(() => { calls += 1; if (calls > 1) return 'read'; thrown = make(); throw thrown; }, deadline, ...(given ? [{ platform }] : []))
          .then((value) => value, (error) => error);
      } finally { Object.defineProperty(process, 'platform', platformOf); }
      assert.deepEqual([outcome === thrown, calls], [true, 1], `${platform} ${thrown?.fsCode} ${given ? 'given' : 'default'}`);
    }
  }
});

// #319 F4: a reclaim pins the dead owner's pid file with a hard link in the lock's own directory
// (engine/state.js detachStalePidFile), so for those moments the file has two names. A client that
// polls the lock while its service child reclaims it met that as `read:*:nlink` and refused the
// store. The read is judged again instead; nothing is ever accepted with a second name.
function lockListings(t) {
  const original = fs.readdirSync.bind(fs);
  const seen = [];
  const hooks = { beforeListing: null, onListing: null };
  t.mock.method(fs, 'readdirSync', (target, ...rest) => {
    const lock = path.basename(String(target)) === 'study.lock.d';
    if (lock) { seen.push(String(target)); hooks.beforeListing?.(); }
    const names = original(target, ...rest);
    if (lock) hooks.onListing?.();
    return names;
  });
  return { seen, hooks };
}

async function stoppedWithDeadLock(t) {
  const first = await launch(t);
  const api = await service();
  await api.stopStudyService(first.storeDir, { expectedInstanceId: first.handle.instanceId });
  await deadOwnedLock(path.join(first.storeDir, '.training'), 'study.lock.d');
  return { first, api, pidFile: path.join(lockPath(first.storeDir), 'pid') };
}

test('#319 F4: an ensure whose service child has pinned a dead owner\'s pid file waits for the reclaim and gets that service', { timeout: STOP_BUDGET }, async (t) => {
  const { first, api, pidFile } = await stoppedWithDeadLock(t);
  // The child holds its reclaim until the client has met the pin: no timing on either side.
  const release = path.join(createOwnedTempDir('holdem-reclaim-hold'), 'release');
  t.after(() => fs.writeFileSync(release, ''));
  const { hooks } = lockListings(t);
  let linksWhenMet = null;
  hooks.onListing = () => {
    hooks.onListing = null;
    linksWhenMet = fs.lstatSync(pidFile).nlink;
    fs.writeFileSync(release, '');
  };
  const children = [];
  // One call, made directly: the launch helper would retry a failed ensure.
  const handle = await api.ensureStudyService(first.storeDir, {
    testOptions: { reclaimHoldFile: release },
    onChild(child) { child.ref(); children.push(registerOwnedProcess(child, 'study service')); },
  });
  t.after(() => api.stopStudyService(first.storeDir, { expectedInstanceId: handle.instanceId }).catch(() => {}));
  assert.equal(linksWhenMet, 2, 'the client met the file while the reclaim gave it a second name');
  assert.equal(children.length, 1, 'one service child');
  assert.notEqual(handle.instanceId, first.handle.instanceId);
  assert.equal((await api.inspectStudyService(first.storeDir)).instanceId, handle.instanceId);
});

test('#319 F4: a pin that outlasts the read bound is refused by the same check, and nothing is removed', { timeout: STOP_BUDGET }, async (t) => {
  const { first, api, pidFile } = await stoppedWithDeadLock(t);
  const aside = path.join(lockPath(first.storeDir), `pid.reclaim.${process.pid}.abcd1234`);
  fs.linkSync(pidFile, aside);
  t.after(() => fs.rmSync(aside, { force: true }));
  const { seen } = lockListings(t);
  const error = await api.inspectStudyService(first.storeDir).then(() => null, (failure) => failure);
  assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT', String(error?.stack ?? error));
  assert.match(error.message, /^STUDY_DESCRIPTOR_CORRUPT read:before:nlink$/);
  assert.ok(seen.length >= 2, `the read was tried again before it was refused: ${seen.length}`);
  assert.equal(fs.lstatSync(pidFile).nlink, 2, 'a reader changes nothing');
});

test('#319 F4: a pid file with a name outside its lock is refused once the reclaim\'s name has gone', { timeout: STOP_BUDGET }, async (t) => {
  const { first, api, pidFile } = await stoppedWithDeadLock(t);
  const aside = path.join(lockPath(first.storeDir), `pid.reclaim.${process.pid}.abcd1234`);
  const foreign = path.join(first.storeDir, 'pid-second-name');
  fs.linkSync(pidFile, aside);
  fs.linkSync(pidFile, foreign);
  t.after(() => { fs.rmSync(aside, { force: true }); fs.rmSync(foreign, { force: true }); });
  const { seen, hooks } = lockListings(t);
  hooks.onListing = () => { hooks.onListing = null; fs.unlinkSync(aside); };
  const error = await api.inspectStudyService(first.storeDir).then(() => null, (failure) => failure);
  assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT', String(error?.stack ?? error));
  assert.match(error.message, /^STUDY_DESCRIPTOR_CORRUPT read:before:nlink$/);
  assert.equal(seen.length, 2, 'once with the reclaim\'s name; the read again finds none and stops');
});

test('#319 F4: a second name beside the pid file that is not a reclaim\'s is refused at once', { timeout: STOP_BUDGET }, async (t) => {
  const { first, api, pidFile } = await stoppedWithDeadLock(t);
  const other = path.join(lockPath(first.storeDir), 'pid.other');
  fs.linkSync(pidFile, other);
  t.after(() => fs.rmSync(other, { force: true }));
  const { seen } = lockListings(t);
  const error = await api.inspectStudyService(first.storeDir).then(() => null, (failure) => failure);
  assert.match(String(error?.message), /^STUDY_DESCRIPTOR_CORRUPT read:before:nlink$/);
  assert.equal(seen.length, 1, 'looked once and found no reclaim');
});

// A second name that appears while the read is under way is refused at a later stage of it.
for (const stage of ['opened', 'after']) {
  test(`#319 F4: a reclaim that pins the file during the read (${stage}) is read again`, { timeout: STOP_BUDGET }, async (t) => {
    const { first, api, pidFile } = await stoppedWithDeadLock(t);
    const aside = path.join(lockPath(first.storeDir), `pid.reclaim.${process.pid}.abcd1234`);
    t.after(() => fs.rmSync(aside, { force: true }));
    const pin = () => { if (!fs.existsSync(aside)) fs.linkSync(pidFile, aside); };
    let pinOnce = pin;
    const original = { open: fs.openSync.bind(fs), read: fs.readSync.bind(fs) };
    let pidFd = null;
    t.mock.method(fs, 'openSync', (file, ...rest) => {
      const isPid = path.basename(String(file)) === 'pid' && path.basename(path.dirname(String(file))) === 'study.lock.d';
      if (isPid && stage === 'opened') { pinOnce?.(); pinOnce = null; }
      const fd = original.open(file, ...rest);
      if (isPid) pidFd = fd;
      return fd;
    });
    t.mock.method(fs, 'readSync', (fd, ...rest) => {
      const read = original.read(fd, ...rest);
      if (stage === 'after' && fd === pidFd) { pinOnce?.(); pinOnce = null; }
      return read;
    });
    const { seen, hooks } = lockListings(t);
    hooks.onListing = () => { hooks.onListing = null; fs.unlinkSync(aside); };
    assert.deepEqual(await api.inspectStudyService(first.storeDir), { status: 'stopped' });
    assert.equal(pinOnce, null, 'the file was pinned during the read');
    assert.equal(seen.length, 1, 'the refusal looked for the reclaim once');
  });
}

test('#388 (3a): a reclaim that pins the file during a read cut short by end of file is read again', { timeout: STOP_BUDGET }, async (t) => {
  // The second name is judged before the short read: the read that ends early is the reclaim's to settle, and the read
  // again finds the record whole. Judged the other way round, the short read would be final.
  const { first, api, pidFile } = await stoppedWithDeadLock(t);
  const aside = path.join(lockPath(first.storeDir), `pid.reclaim.${process.pid}.abcd1234`);
  t.after(() => fs.rmSync(aside, { force: true }));
  const original = { open: fs.openSync.bind(fs), read: fs.readSync.bind(fs) };
  let pidFd = null;
  let transfers = 0;
  let cut = true;
  t.mock.method(fs, 'openSync', (file, ...rest) => {
    const fd = original.open(file, ...rest);
    if (path.basename(String(file)) === 'pid' && path.basename(path.dirname(String(file))) === 'study.lock.d') { pidFd = fd; transfers = 0; }
    return fd;
  });
  t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
    if (!cut || fd !== pidFd) return original.read(fd, buffer, offset, length, position);
    transfers += 1;
    if (transfers === 1) {
      fs.linkSync(pidFile, aside);
      return original.read(fd, buffer, offset, length - 1, position);
    }
    cut = false;
    return 0;
  });
  const { seen, hooks } = lockListings(t);
  hooks.onListing = () => { hooks.onListing = null; fs.unlinkSync(aside); };
  assert.deepEqual(await api.inspectStudyService(first.storeDir), { status: 'stopped' });
  assert.equal(cut, false, 'the read was cut short by end of file');
  assert.equal(seen.length, 1, 'the refusal looked for the reclaim once');
});

test('#319 F4: a reclaim that ends just before the listing is not taken for a foreign name', { timeout: STOP_BUDGET }, async (t) => {
  for (const [label, finish] of [
    ['the aside dropped, the file kept', (dir, aside) => { fs.unlinkSync(aside); }],
    ['the file, the aside and the directory removed', (dir, aside) => { fs.unlinkSync(path.join(dir, 'pid')); fs.unlinkSync(aside); fs.rmdirSync(dir); }],
  ]) {
    const { first, api, pidFile } = await stoppedWithDeadLock(t);
    const dir = lockPath(first.storeDir);
    const aside = path.join(dir, `pid.reclaim.${process.pid}.abcd1234`);
    fs.linkSync(pidFile, aside);
    t.after(() => fs.rmSync(aside, { force: true }));
    const { seen, hooks } = lockListings(t);
    hooks.beforeListing = () => { hooks.beforeListing = null; finish(dir, aside); };
    assert.deepEqual(await api.inspectStudyService(first.storeDir), { status: 'stopped' }, label);
    assert.ok(seen.length >= 1, label);
    fs.readdirSync.mock.restore();
  }
});

test('#319 F4: a file that goes while the listing runs is absent, not refused', { timeout: STOP_BUDGET }, async (t) => {
  const { first, api, pidFile } = await stoppedWithDeadLock(t);
  const dir = lockPath(first.storeDir);
  const aside = path.join(dir, `pid.reclaim.${process.pid}.abcd1234`);
  fs.linkSync(pidFile, aside);
  t.after(() => fs.rmSync(aside, { force: true }));
  // The reader lists once with the aside gone; the file and directory go right after that listing.
  const { hooks } = lockListings(t);
  hooks.beforeListing = () => { hooks.beforeListing = null; fs.unlinkSync(aside); };
  hooks.onListing = () => { hooks.onListing = null; fs.unlinkSync(pidFile); fs.rmdirSync(dir); };
  assert.deepEqual(await api.inspectStudyService(first.storeDir), { status: 'stopped' });
});

test('#319 F4: a listing that fails is no evidence of a reclaim', { timeout: STOP_BUDGET }, async (t) => {
  const { first, api, pidFile } = await stoppedWithDeadLock(t);
  const aside = path.join(lockPath(first.storeDir), `pid.reclaim.${process.pid}.abcd1234`);
  fs.linkSync(pidFile, aside);
  t.after(() => fs.rmSync(aside, { force: true }));
  const { seen, hooks } = lockListings(t);
  hooks.beforeListing = () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };
  const error = await api.inspectStudyService(first.storeDir).then(() => null, (failure) => failure);
  assert.match(String(error?.message), /^STUDY_DESCRIPTOR_CORRUPT read:before:nlink$/);
  assert.equal(seen.length, 1, 'refused without a read again');
});

test('#319 F4: a descriptor with a second name is refused at once; only the lock read looks for a reclaim', { timeout: STOP_BUDGET }, async (t) => {
  const { storeDir, api } = await launch(t);
  const second = path.join(storeDir, 'descriptor-second-name');
  fs.linkSync(descriptorPath(storeDir), second);
  t.after(() => fs.rmSync(second, { force: true }));
  const { seen } = lockListings(t);
  const error = await api.inspectStudyService(storeDir).then(() => null, (failure) => failure);
  assert.match(String(error?.message), /^STUDY_DESCRIPTOR_CORRUPT read:before:nlink$/);
  assert.equal(seen.length, 0);
});

test('#319 F4: only a refusal marked as a pinned reclaim is read again on any platform', async () => {
  const { isPendingReadFailure } = await service();
  const failure = (fields) => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT read:before:nlink'), { code: 'STUDY_DESCRIPTOR_CORRUPT', ...fields });
  for (const platform of ['linux', 'darwin', 'win32']) {
    assert.equal(isPendingReadFailure(failure({ reclaimPending: true }), platform), true, platform);
    assert.equal(isPendingReadFailure(failure({}), platform), false, platform);
  }
  assert.equal(isPendingReadFailure(Object.assign(new Error('x'), { code: 'STUDY_IDENTITY_MISMATCH', reclaimPending: true }), 'linux'), false);
  const { readSettled, ensureStudyService } = await service();
  const pinned = () => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT read:before:nlink'), { code: 'STUDY_DESCRIPTOR_CORRUPT', reclaimPending: true });
  let reads = 0;
  assert.equal(await readSettled(() => { reads += 1; if (reads < 3) throw pinned(); return 'read'; }, platformNow() + 10_000, { platform: 'linux' }), 'read');
  assert.equal(reads, 3);
  // The clock moves only inside a read, so a slow runner's timers cannot change the count.
  const starts = [];
  let clock = 0;
  await assert.rejects(withPlatformDeadline(10_000, () => readSettled(() => {
    starts.push(platformNow());
    clock += 40;
    throw pinned();
  }, 120, { platform: 'linux' }), { now: () => clock }), { reclaimPending: true });
  assert.deepEqual(starts, [0, 40, 80], 'read again up to the call\'s deadline and none past it');
  for (const reclaimHoldFile of ['relative/path', 5, '']) {
    await assert.rejects(ensureStudyService(createOwnedTempDir('holdem-reclaim-hold'), { testOptions: { reclaimHoldFile } }), TypeError);
  }
});

// #347 C: a reclaimer that dies between pinning a dead owner's pid file (its hard link in the lock
// directory) and removing the file leaves the file with two names for ever. Readers refuse such a
// file, so before this change no study service could start on that store again. Now a client that
// finds only dead reclaimers' names spawns the service child, the child — and only the child —
// removes those names after validating the lock directory, and reads the lock again; a pid file
// with any other second name is still refused, and a live reclaimer's name is never touched.

// The real engine reclaim, in its own process, killed at its afterLink hook: the lock keeps the dead
// owner's pid file and a reclaim name whose reclaimer is gone. Returns the dead reclaimer's pid.
async function killedReclaim(dir, name) {
  const href = new URL('../engine/state.js', import.meta.url).href;
  const child = registerOwnedProcess(spawn(process.execPath, ['--input-type=module', '-e', `
import fs from 'node:fs';
import { acquireOwnedLock } from ${JSON.stringify(href)};
acquireOwnedLock(process.argv[1], process.argv[2], { hooks: { afterLink() {
  fs.writeSync(1, 'linked\\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
} } });`, dir, name], { stdio: ['ignore', 'pipe', 'pipe'] }), 'killed reclaimer');
  let out = '', err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const closed = new Promise((resolve) => child.on('close', resolve));
  await new Promise((resolve, reject) => {
    child.stdout.on('data', () => { if (out.includes('linked\n')) resolve(); });
    closed.then((code) => reject(new Error(`reclaimer exited ${code} before it linked: ${err}`)));
  });
  child.kill('SIGKILL');
  await closed;
  const lock = path.join(dir, name);
  const names = fs.readdirSync(lock).sort();
  assert.deepEqual(names, ['pid', names[1]], `the lock keeps the pid file and one reclaim name: ${names}`);
  assert.match(names[1], new RegExp(`^pid\\.reclaim\\.${child.pid}\\.[0-9a-f]{8}$`));
  assert.equal(fs.lstatSync(path.join(lock, 'pid')).nlink, 2);
  assert.equal(failureCode(() => process.kill(child.pid, 0)), 'ESRCH', 'the reclaimer is gone');
  return child.pid;
}

// A pid no process has: one this test started and saw exit.
async function deadPid() {
  const child = registerOwnedProcess(spawn(process.execPath, ['-e', ''], { stdio: 'ignore' }), 'dead pid');
  await new Promise((resolve) => child.on('close', resolve));
  assert.equal(failureCode(() => process.kill(child.pid, 0)), 'ESRCH');
  return child.pid;
}

// Removals this (client) process makes inside `dir`.
function removalsIn(t, dir) {
  const removals = [];
  for (const method of ['unlinkSync', 'rmdirSync', 'rmSync']) {
    const original = fs[method].bind(fs);
    t.mock.method(fs, method, (target, ...rest) => {
      if (path.resolve(String(target)).startsWith(path.resolve(dir))) removals.push(`${method} ${path.basename(String(target))}`);
      return original(target, ...rest);
    });
  }
  return removals;
}

test('#347 C: a lock whose reclaimer died after pinning the dead owner\'s pid file gets a new service; the client removes nothing', { timeout: STOP_BUDGET }, async (t) => {
  const { first, api } = await stoppedWithDeadLock(t);
  const dir = lockPath(first.storeDir);
  await killedReclaim(path.dirname(dir), 'study.lock.d');
  const removals = removalsIn(t, dir);
  const children = [];
  const handle = await api.ensureStudyService(first.storeDir, {
    onChild(child) { child.ref(); children.push(registerOwnedProcess(child, 'study service')); },
  });
  t.after(() => api.stopStudyService(first.storeDir, { expectedInstanceId: handle.instanceId }).catch(() => {}));
  assert.deepEqual(removals, [], 'the client removed nothing in the lock directory');
  assert.equal(children.length, 1, 'one service child');
  assert.deepEqual(fs.readdirSync(dir), ['pid'], 'the dead reclaimer\'s name is gone');
  assert.equal(fs.lstatSync(path.join(dir, 'pid')).nlink, 1);
  assert.notEqual(handle.instanceId, first.handle.instanceId);
  assert.equal((await api.inspectStudyService(first.storeDir)).instanceId, handle.instanceId);
});

test('#347 C: a lock left with no pid file and only a dead reclaimer\'s name gets a new service', { timeout: STOP_BUDGET }, async (t) => {
  const { first, api, pidFile } = await stoppedWithDeadLock(t);
  const dir = lockPath(first.storeDir);
  // A reclaimer removed the dead owner's pid file and died before its own name went (the engine has no
  // hook between those two steps, so the name is made here).
  fs.linkSync(pidFile, path.join(dir, `pid.reclaim.${await deadPid()}.0badc0de`));
  fs.unlinkSync(pidFile);
  const removals = removalsIn(t, dir);
  const children = [];
  const handle = await api.ensureStudyService(first.storeDir, {
    onChild(child) { child.ref(); children.push(registerOwnedProcess(child, 'study service')); },
  });
  t.after(() => api.stopStudyService(first.storeDir, { expectedInstanceId: handle.instanceId }).catch(() => {}));
  assert.deepEqual(removals, [], 'the client removed nothing in the lock directory');
  assert.equal(children.length, 1);
  assert.deepEqual(fs.readdirSync(dir), ['pid']);
  assert.equal((await api.inspectStudyService(first.storeDir)).instanceId, handle.instanceId);
});

test('#347 C: two service children started on the same pid-less remnant leave one service and one lock', { timeout: STOP_BUDGET }, async (t) => {
  const { first, api, pidFile } = await stoppedWithDeadLock(t);
  const dir = lockPath(first.storeDir);
  fs.linkSync(pidFile, path.join(dir, `pid.reclaim.${await deadPid()}.0badc0de`));
  fs.unlinkSync(pidFile);
  // Both children meet the remnant and stop right before clearing it; then both go at once.
  const gate = clearGate(t);
  const one = serveChild(t, first.storeDir, { clearHoldFile: gate.file }), two = serveChild(t, first.storeDir, { clearHoldFile: gate.file });
  await until(() => gate.reached() === 2);
  gate.release();
  await until(() => readOwnedLock(path.join(first.storeDir, '.training'), 'study.lock.d')?.status === 'alive'
    && fs.existsSync(descriptorPath(first.storeDir)));
  const running = await api.inspectStudyService(first.storeDir);
  assert.equal(running.status, 'running');
  assert.ok([one.child.pid, two.child.pid].includes(running.pid), 'one of the two serves');
  const loser = running.pid === one.child.pid ? two : one;
  const { code, err } = await loser.closed;
  assert.equal(code, 1, `the other ends without a service: ${err}`);
  assert.deepEqual(fs.readdirSync(dir), ['pid']);
  await api.stopStudyService(first.storeDir, { expectedInstanceId: running.instanceId });
});

test('#347 C: the last dead name of a pid-less remnant another process holds open is waited out', { timeout: STOP_BUDGET }, async (t) => {
  const { first, api, pidFile } = await stoppedWithDeadLock(t);
  const dir = lockPath(first.storeDir);
  const aside = path.join(dir, `pid.reclaim.${await deadPid()}.0badc0de`);
  fs.linkSync(pidFile, aside);
  fs.unlinkSync(pidFile);
  const holder = holdOpen(aside, { lingerMs: 0, pendingLingerMs: 500 });
  await holder.held;
  const handle = await api.ensureStudyService(first.storeDir, {
    onChild(child) { child.ref(); registerOwnedProcess(child, 'study service'); },
  });
  t.after(() => api.stopStudyService(first.storeDir, { expectedInstanceId: handle.instanceId }).catch(() => {}));
  const { code, out, err } = await holder.closed;
  assert.equal(code, 0, err);
  if (DELETE_PENDING) assert.match(out, /seen EPERM/, 'the name stayed behind its holder');
  assert.equal(absent(aside), true);
  assert.deepEqual(fs.readdirSync(dir), ['pid']);
  assert.equal(fs.lstatSync(path.join(dir, 'pid')).nlink, 1);
});

test('#347 C: a live reclaimer\'s name is waited for and refused as before; no service child starts', { timeout: STOP_BUDGET }, async (t) => {
  const { first, api, pidFile } = await stoppedWithDeadLock(t);
  const aside = path.join(lockPath(first.storeDir), `pid.reclaim.${process.pid}.abcd1234`);
  fs.linkSync(pidFile, aside);
  t.after(() => fs.rmSync(aside, { force: true }));
  const { seen } = lockListings(t);
  const children = [];
  const error = await api.ensureStudyService(first.storeDir, {
    onChild(child) { children.push(registerOwnedProcess(child, 'study service')); },
  }).then(() => null, (failure) => failure);
  assert.match(String(error?.message), /^STUDY_DESCRIPTOR_CORRUPT read:before:nlink$/, String(error?.stack ?? error));
  assert.ok(seen.length >= 2, `read again before refusing: ${seen.length}`);
  assert.equal(children.length, 0, 'no service child');
  assert.equal(fs.lstatSync(pidFile).nlink, 2);
  assert.equal(fs.existsSync(aside), true, 'the live reclaimer\'s name stays');
});

test('#347 C: inspect, stop and attach refuse a dead reclaimer\'s name at once and remove nothing', { timeout: STOP_BUDGET }, async (t) => {
  const { first, api } = await stoppedWithDeadLock(t);
  const dir = lockPath(first.storeDir);
  await killedReclaim(path.dirname(dir), 'study.lock.d');
  const names = fs.readdirSync(dir).sort();
  const removals = removalsIn(t, dir);
  const { seen } = lockListings(t);
  for (const [label, call] of [
    ['inspect', () => api.inspectStudyService(first.storeDir)],
    ['stop', () => api.stopStudyService(first.storeDir, { expectedInstanceId: randomUUID() })],
    ['attach', () => api.ensureStudyService(first.storeDir, { existingOnly: true, parentIdentity: { pid: process.pid, startTime: 'utc-v1:attach' } })],
  ]) {
    seen.length = 0;
    const error = await call().then(() => null, (failure) => failure);
    assert.match(String(error?.message), /^STUDY_DESCRIPTOR_CORRUPT read:before:nlink$/, `${label}: ${error?.stack ?? error}`);
    assert.equal(seen.length, 1, `${label}: no read again for a reclaimer that is gone`);
    assert.deepEqual(fs.readdirSync(dir).sort(), names, `${label} changed nothing`);
  }
  assert.deepEqual(removals, []);
});

// The service child started the way an ensure starts it (`--serve <root> <config> <store> <training>`),
// with the two identities computed the way the client computes them (tools/study-service.js
// `context`, `trainingIdentity`). Returns its exit code and stderr.
function serveChild(t, storeDir, extra = {}, { execArgv = [], env = process.env } = {}) {
  const root = fs.realpathSync(storeDir);
  const training = path.join(root, '.training');
  const identity = (file, stat) => createHash('sha256').update(JSON.stringify([file, plainIdOf(stat.dev), plainIdOf(stat.ino)])).digest('hex');
  const store = identity(root, fs.lstatSync(path.resolve(storeDir), { bigint: true }));
  const trainingId = identity(training, fs.lstatSync(training, { bigint: true }));
  const self = new URL('../tools/study-service.js', import.meta.url);
  const child = registerOwnedProcess(spawn(process.execPath, [...execArgv, fileURLToPath(self), '--serve', root,
    JSON.stringify({ idleTimeoutMs: 600_000, checkpointMs: 1000, ...extra }), store, trainingId], { stdio: ['ignore', 'ignore', 'pipe'], env }), 'study service');
  let err = '';
  child.stderr.on('data', (chunk) => { err += chunk; });
  const closed = new Promise((resolve) => child.on('close', (code) => resolve({ code, err })));
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); });
  return { child, closed, stderr: () => err };
}

// The `clearHoldFile` seam: a service child about to clear dead reclaimers' names writes
// `<gate>.<pid>.reached` and waits for `<gate>`. Released at the test's end in any case.
function clearGate(t) {
  const dir = createOwnedTempDir('holdem-clear-gate');
  const file = path.join(dir, 'release');
  t.after(() => fs.writeFileSync(file, ''));
  return {
    file,
    reached: () => fs.readdirSync(dir).filter((name) => name.endsWith('.reached')).length,
    release: () => fs.writeFileSync(file, ''),
  };
}

// A process that holds `name` under `dir` alive until the test ends.
async function liveOwner(t, dir, name) {
  const href = new URL('../engine/state.js', import.meta.url).href;
  const child = registerOwnedProcess(spawn(process.execPath, ['--input-type=module', '-e', `
import fs from 'node:fs';
import { acquireOwnedLock } from ${JSON.stringify(href)};
acquireOwnedLock(process.argv[1], process.argv[2]);
fs.writeSync(1, 'held\\n');
setInterval(() => {}, 60_000);`, dir, name], { stdio: ['ignore', 'pipe', 'pipe'] }), 'live owner');
  t.after(() => child.kill('SIGKILL'));
  let out = '', err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', () => { if (out.includes('held\n')) resolve(); });
    child.on('close', (code) => reject(new Error(`owner exited ${code} before holding: ${err}`)));
  });
  return child;
}

test('#347 C: the service child clears only dead reclaimers\' names and still refuses what it refused before', { timeout: 4 * STOP_BUDGET }, async (t) => {
  // The identities serveChild computes are right: on a store whose owner died the child serves.
  await t.test('control: the child serves a store whose owner died', async (tt) => {
    const { first, api } = await stoppedWithDeadLock(tt);
    const { closed } = serveChild(tt, first.storeDir);
    await until(() => readOwnedLock(path.join(first.storeDir, '.training'), 'study.lock.d')?.status === 'alive'
      && fs.existsSync(descriptorPath(first.storeDir)));
    const running = await api.inspectStudyService(first.storeDir);
    assert.equal(running.status, 'running');
    await api.stopStudyService(first.storeDir, { expectedInstanceId: running.instanceId });
    await closed;
  });

  await t.test('a descriptor naming another dead process is not overwritten', async (tt) => {
    const first = await launch(tt);
    const training = path.join(first.storeDir, '.training');
    const dir = lockPath(first.storeDir);
    const bytes = fs.readFileSync(descriptorPath(first.storeDir));
    first.children[0].kill('SIGKILL');
    await until(() => failureCode(() => process.kill(first.handle.pid, 0)) === 'ESRCH');
    // The lock now names another dead process; the descriptor still names the service killed above.
    await removeLeftLock(dir);
    await deadOwnedLock(training, 'study.lock.d');
    await killedReclaim(training, 'study.lock.d');
    const { code, err } = await serveChild(tt, first.storeDir).closed;
    assert.equal(code, 1, err);
    assert.match(err, /STUDY_DESCRIPTOR_CORRUPT owner-descriptor-mismatch/, err);
    assert.deepEqual(fs.readdirSync(dir), ['pid'], 'the dead reclaimer\'s name was cleared first');
    assert.deepEqual(fs.readFileSync(descriptorPath(first.storeDir)), bytes, 'the descriptor is untouched');
  });

  await t.test('a pid file with a second name outside the lock stays refused after the sweep', async (tt) => {
    const { first, pidFile } = await stoppedWithDeadLock(tt);
    const dir = lockPath(first.storeDir);
    await killedReclaim(path.dirname(dir), 'study.lock.d');
    const foreign = path.join(first.storeDir, 'pid-second-name');
    fs.linkSync(pidFile, foreign);
    tt.after(() => fs.rmSync(foreign, { force: true }));
    const { code, err } = await serveChild(tt, first.storeDir).closed;
    assert.equal(code, 1, err);
    assert.match(err, /STUDY_DESCRIPTOR_CORRUPT read:before:nlink/, err);
    assert.deepEqual(fs.readdirSync(dir), ['pid'], 'the dead reclaimer\'s name was cleared');
    assert.equal(fs.lstatSync(pidFile).nlink, 2, 'the foreign name is left, and refused');
  });

  await t.test('a live owner keeps its lock; only the dead reclaimer\'s name goes', async (tt) => {
    const { first } = await stoppedWithDeadLock(tt);
    const training = path.join(first.storeDir, '.training');
    const dir = lockPath(first.storeDir);
    fs.rmSync(dir, { recursive: true, force: true });
    await liveOwner(tt, training, 'study.lock.d');
    const gone = `pid.reclaim.${await deadPid()}.0badc0de`;
    fs.linkSync(path.join(dir, 'pid'), path.join(dir, gone));
    const before = fs.readFileSync(path.join(dir, 'pid'));
    const { code, err } = await serveChild(tt, first.storeDir).closed;
    assert.equal(code, 1, err);
    assert.match(err, /STUDY_CHILD_FAILED LOCKED/, err);
    assert.deepEqual(fs.readdirSync(dir), ['pid']);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'pid')), before, 'the live owner\'s record is untouched');
    assert.equal(readOwnedLock(training, 'study.lock.d')?.status, 'alive');
  });

  await t.test('a record the client could not judge (legacy, two lines) is refused after the sweep', async (tt) => {
    const { first, pidFile } = await stoppedWithDeadLock(tt);
    const dir = lockPath(first.storeDir);
    fs.writeFileSync(pidFile, `${await deadPid()}\nlegacy-start`);
    fs.linkSync(pidFile, path.join(dir, `pid.reclaim.${await deadPid()}.0badc0de`));
    const { code, err } = await serveChild(tt, first.storeDir).closed;
    assert.equal(code, 1, err);
    assert.match(err, /STUDY_DESCRIPTOR_CORRUPT owner unknown/, err);
    assert.deepEqual(fs.readdirSync(dir), ['pid']);
  });

  await t.test('without a dead reclaimer\'s name the child refuses what its client refuses', async (tt) => {
    for (const [label, arrange, refusal] of [
      ['a corrupt descriptor', (store) => fs.writeFileSync(descriptorPath(store), '{', { mode: 0o600 }), /STUDY_DESCRIPTOR_CORRUPT descriptor corrupt/],
      ['a lock record that cannot be judged', (store) => fs.writeFileSync(path.join(lockPath(store), 'pid'), 'not a record'), /STUDY_DESCRIPTOR_CORRUPT owner unknown/],
    ]) {
      const { first } = await stoppedWithDeadLock(tt);
      arrange(first.storeDir);
      const { code, err } = await serveChild(tt, first.storeDir).closed;
      assert.equal(code, 1, `${label}: ${err}`);
      assert.match(err, refusal, label);
    }
    // No lock record, and a valid descriptor of this store naming a live process (this test's).
    const live = await launch(tt);
    const file = descriptorPath(live.storeDir);
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    live.children[0].kill('SIGKILL');
    await until(() => failureCode(() => process.kill(live.handle.pid, 0)) === 'ESRCH');
    await removeLeftLock(lockPath(live.storeDir));
    const training = path.join(live.storeDir, '.training');
    const probe = acquireOwnedLock(training, 'identity-probe.lock.d');
    fs.writeFileSync(file, JSON.stringify({ ...value, pid: probe.pid, startTime: probe.startTime }));
    releaseOwnedLock(probe);
    const { code, err } = await serveChild(tt, live.storeDir).closed;
    assert.equal(code, 1, err);
    assert.match(err, /STUDY_DESCRIPTOR_CORRUPT descriptor owner not dead/, err);
  });

  await t.test('a descriptor of another store is refused after the sweep', async (tt) => {
    const first = await launch(tt);
    const dir = lockPath(first.storeDir);
    first.children[0].kill('SIGKILL');
    await until(() => failureCode(() => process.kill(first.handle.pid, 0)) === 'ESRCH');
    // The dead service's own record and descriptor, the descriptor rewritten in place for another store.
    const file = descriptorPath(first.storeDir);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), storeIdentity: 'f'.repeat(64) }));
    const bytes = fs.readFileSync(file);
    fs.linkSync(path.join(dir, 'pid'), path.join(dir, `pid.reclaim.${await deadPid()}.0badc0de`));
    const { code, err } = await serveChild(tt, first.storeDir).closed;
    assert.equal(code, 1, err);
    assert.match(err, /STUDY_DESCRIPTOR_CORRUPT descriptor-store-mismatch/, err);
    assert.deepEqual(fs.readdirSync(dir), ['pid']);
    assert.deepEqual(fs.readFileSync(file), bytes);
  });
});

test('#347 C: an ensure whose service child ends before it clears a dead reclaimer\'s name fails at once', { timeout: STOP_BUDGET }, async (t) => {
  const { first, api } = await stoppedWithDeadLock(t);
  const dir = lockPath(first.storeDir);
  await killedReclaim(path.dirname(dir), 'study.lock.d');
  const names = fs.readdirSync(dir).sort();
  const { COLD_START_MS } = await service();
  // The child stops right before clearing the names; it is killed there.
  const gate = clearGate(t);
  const children = [];
  const pending = api.ensureStudyService(first.storeDir, {
    testOptions: { clearHoldFile: gate.file },
    onChild(child) { children.push(registerOwnedProcess(child, 'study service')); },
  }).then(() => null, (failure) => failure);
  await until(() => gate.reached() === 1);
  const started = performance.now();
  children[0].kill('SIGKILL');
  const error = await pending;
  const elapsed = performance.now() - started;
  assert.equal(children.length, 1, 'the ensure started a child for the dead reclaimer\'s name');
  assert.match(String(error?.message), /^STUDY_DESCRIPTOR_CORRUPT read:\w+:nlink$/, String(error?.stack ?? error));
  assert.equal(error.reclaimOrphaned, true);
  assert.ok(elapsed < COLD_START_MS / 2, `failed ${Math.round(elapsed)} ms after the child died, not at the cold-start deadline`);
  assert.deepEqual(fs.readdirSync(dir).sort(), names, 'nothing was cleared');
  for (const clearHoldFile of ['relative/path', 5, '']) {
    await assert.rejects(api.ensureStudyService(createOwnedTempDir('holdem-clear-hold'), { testOptions: { clearHoldFile } }), TypeError);
  }
});

test('#347 C: a dead reclaimer\'s name another process holds open is waited out before the service starts', { timeout: STOP_BUDGET }, async (t) => {
  const { first, api } = await stoppedWithDeadLock(t);
  const dir = lockPath(first.storeDir);
  await killedReclaim(path.dirname(dir), 'study.lock.d');
  const aside = path.join(dir, fs.readdirSync(dir).find((name) => name !== 'pid'));
  // The holder closes 500 ms after it sees the name deleted yet still there (EPERM), at once otherwise.
  const holder = holdOpen(aside, { lingerMs: 0, pendingLingerMs: 500 });
  await holder.held;
  const handle = await api.ensureStudyService(first.storeDir, {
    onChild(child) { child.ref(); registerOwnedProcess(child, 'study service'); },
  });
  t.after(() => api.stopStudyService(first.storeDir, { expectedInstanceId: handle.instanceId }).catch(() => {}));
  const { code, out, err } = await holder.closed;
  assert.equal(code, 0, err);
  if (DELETE_PENDING) assert.match(out, /seen EPERM/, 'the name stayed behind its holder');
  assert.equal(absent(aside), true);
  assert.deepEqual(fs.readdirSync(dir), ['pid']);
  assert.equal(fs.lstatSync(path.join(dir, 'pid')).nlink, 1);
  assert.equal((await api.inspectStudyService(first.storeDir)).instanceId, handle.instanceId);
});

// engine/state.js, the two narrow exports #347 C adds for the study service.
function reclaimDir(names, { pid = true } = {}) {
  const dir = path.join(createOwnedTempDir('holdem-dead-reclaims'), 'held.lock.d');
  fs.mkdirSync(dir);
  const file = path.join(dir, pid ? 'pid' : 'seed');
  fs.writeFileSync(file, '1');
  for (const name of names) fs.linkSync(file, path.join(dir, name));
  if (!pid) fs.unlinkSync(file);
  return dir;
}
const dirIdentity = (dir) => { const stat = fs.lstatSync(dir, { bigint: true }); return { dev: stat.dev, ino: stat.ino }; };

test('#347 C: the engine sweep removes only dead reclaimers\' names, nothing in a replaced directory, and a directory it emptied', async (t) => {
  const engine = await import('../engine/state.js');
  const dead = await deadPid();
  const live = `pid.reclaim.${process.pid}.0000beef`, gone = `pid.reclaim.${dead}.0badc0de`;
  assert.equal(engine.isDeadReclaimAsideName(gone), true);
  assert.equal(engine.isDeadReclaimAsideName(live), false);
  for (const name of ['pid', 'pid.other', `pid.reclaim.${dead}.xyz`]) assert.equal(engine.isDeadReclaimAsideName(name), false, name);

  const mixed = reclaimDir([live, gone]);
  assert.deepEqual(engine.sweepDeadReclaimAsides(mixed, dirIdentity(mixed)), { replaced: false, removed: 1, remaining: 1, removedDir: false });
  assert.deepEqual(fs.readdirSync(mixed).sort(), ['pid', live].sort());

  // A reclaimer removed the pid file and died before its own name went: the sweep leaves nothing
  // that would be refused for ever (an empty lock directory), as the engine's own leftovers path does.
  const emptied = reclaimDir([gone], { pid: false });
  assert.deepEqual(engine.sweepDeadReclaimAsides(emptied, dirIdentity(emptied)), { replaced: false, removed: 1, remaining: 0, removedDir: true });
  assert.equal(absent(emptied), true);

  // The path names another directory than the one validated: nothing is removed anywhere.
  const validated = reclaimDir([gone]);
  const expected = dirIdentity(validated);
  fs.renameSync(validated, `${validated}.moved`);
  const other = reclaimDir([gone]);
  fs.symlinkSync(other, validated, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(engine.sweepDeadReclaimAsides(validated, expected), { replaced: true, removed: 0, remaining: 0, removedDir: false });
  assert.deepEqual(fs.readdirSync(other).sort(), [gone, 'pid'].sort());
  assert.deepEqual(fs.readdirSync(`${validated}.moved`).sort(), [gone, 'pid'].sort());
});

test('#347 C: the engine sweep stops where the directory stops being the one it was given', async () => {
  const engine = await import('../engine/state.js');
  const one = `pid.reclaim.${await deadPid()}.0badc0de`, two = `pid.reclaim.${await deadPid()}.0badc0df`;
  // The identity is asked before each listing, before each removal and before the directory removal.
  for (const [moment, stopAt, pid, removed] of [
    ['before the listing', 1, true, 0], ['between the removals', 3, true, 1],
    ['before the second listing', 4, false, 2], ['before the directory removal', 5, false, 2],
  ]) {
    const dir = reclaimDir([one, two], { pid });
    const expected = dirIdentity(dir);
    let asked = 0;
    const identity = (target) => (++asked >= stopAt ? { dev: -1n, ino: -1n } : dirIdentity(target));
    const result = engine.sweepDeadReclaimAsides(dir, expected, { ops: { identity } });
    assert.deepEqual(result, { replaced: true, removed, remaining: 0, removedDir: false }, moment);
    assert.equal(fs.existsSync(dir), true, `${moment}: the directory stays`);
    assert.equal(fs.readdirSync(dir).filter((name) => name.startsWith('pid.reclaim.')).length, 2 - removed, moment);
  }
});

test('#347 C: a lock installed while the engine sweep runs keeps its directory and pid file', async () => {
  const engine = await import('../engine/state.js');
  const gone = `pid.reclaim.${await deadPid()}.0badc0de`;
  const dir = reclaimDir([gone], { pid: false });
  const expected = dirIdentity(dir);
  let asked = 0;
  // Right after the listing, another owner's lock takes the path: the old directory moves away and a
  // new one is installed holding its pid.
  const identity = (target) => {
    if (++asked === 2) {
      fs.renameSync(dir, `${dir}.old`);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'pid'), 'new owner');
    }
    return dirIdentity(target);
  };
  assert.deepEqual(engine.sweepDeadReclaimAsides(dir, expected, { ops: { identity } }), { replaced: true, removed: 0, remaining: 0, removedDir: false });
  assert.deepEqual(fs.readdirSync(dir), ['pid']);
  assert.equal(fs.readFileSync(path.join(dir, 'pid'), 'utf8'), 'new owner');
  assert.deepEqual(fs.readdirSync(`${dir}.old`), [gone]);
});

test('#347 C: without a pid file the engine sweep lists again and removes a dead name that appeared meanwhile', async () => {
  const engine = await import('../engine/state.js');
  const first = `pid.reclaim.${await deadPid()}.0badc0de`, later = `pid.reclaim.${await deadPid()}.0badc0df`;
  const dir = reclaimDir([first], { pid: false });
  let asked = 0;
  // Another reclaimer leaves its name after the first listing and dies.
  const identity = (target) => {
    if (++asked === 2) fs.writeFileSync(path.join(dir, later), '');
    return dirIdentity(target);
  };
  assert.deepEqual(engine.sweepDeadReclaimAsides(dir, dirIdentity(dir), { ops: { identity } }), { replaced: false, removed: 2, remaining: 0, removedDir: true });
  assert.equal(absent(dir), true);
});

test('#347 C: on Windows the engine sweep waits out a removed name still pending, within the bound; elsewhere it does not wait', async () => {
  const engine = await import('../engine/state.js');
  const gone = `pid.reclaim.${await deadPid()}.0badc0de`;
  const run = (platform, pendingReads) => {
    const dir = reclaimDir([gone]);
    let clock = 0, sleeps = 0, pending = pendingReads;
    const ops = { lstat: (file) => {
      if (path.basename(file) === gone && pending > 0) { pending -= 1; throw Object.assign(new Error('pending'), { code: 'EPERM' }); }
      return fs.lstatSync(file);
    } };
    const result = engine.sweepDeadReclaimAsides(dir, dirIdentity(dir), { platform, ops, sleep: (ms) => { sleeps += 1; clock += ms; }, now: () => clock });
    return { result, sleeps, clock, dir };
  };
  const windows = run('win32', 2);
  assert.equal(windows.result.removed, 1);
  assert.equal(windows.sleeps, 2, 'waited while the name answered EPERM');
  assert.deepEqual(fs.readdirSync(windows.dir), ['pid']);
  assert.equal(run('linux', 2).sleeps, 0, 'no wait elsewhere');
  const forever = run('win32', Infinity);
  assert.ok(forever.clock >= DELETE_PENDING_WAIT_MS && forever.clock <= DELETE_PENDING_WAIT_MS + 25, `bounded: ${forever.clock}`);
});

test('#306: a batch proof that fails leaves no proved set for the next transaction of its scope', async () => {
  const { withClientAclScope, aclTransaction } = await service();
  const root = createOwnedTempDir('holdem-306-batch-proof');
  const training = path.join(root, '.training');
  fs.mkdirSync(training);
  const ctx = { root, training };
  let proofs = 0;
  let refuse = false;
  const prove = (entries, { onUnproven }) => {
    proofs += 1;
    if (!refuse) return true;
    onUnproven('error:EPERM');
    return false;
  };
  withClientAclScope(() => {
    assert.equal(aclTransaction(ctx, () => 'first', { platform: 'win32' }), 'first');
    // The listing changes, and the proof of the new one fails (a path pending deletion, say).
    fs.writeFileSync(path.join(training, 'study-service.json'), '{}');
    refuse = true;
    assert.throws(() => aclTransaction(ctx, () => 'second', { platform: 'win32' }), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' });
    refuse = false;
    const before = proofs;
    // Same listing as the failed proof saw: only a new proof may vouch for it.
    assert.equal(aclTransaction(ctx, () => 'third', { platform: 'win32' }), 'third');
    assert.ok(proofs > before, 'the transaction ran on the set proved for an older listing');
  }, { platform: 'win32', prove });
});

// #306 r1: every read-only step of a client call is read again the same way, within one bound. Here
// the descriptor name, not the lock, is pending — a stopped service's descriptor behind a reader —
// when the ensure takes its first look at the store (its context, before any lock read). The ensure
// is called directly: the launch helper would retry a failed one and hide that.
test('#306: an ensure whose first look at the store meets a descriptor name pending deletion waits it out', {
  skip: WIN32 ? false : 'only Windows keeps a deleted name behind its holder', timeout: STOP_BUDGET,
}, async (t) => {
  const first = await launch(t);
  const api = await service();
  await api.stopStudyService(first.storeDir, { expectedInstanceId: first.handle.instanceId });
  const descriptor = descriptorPath(first.storeDir);
  fs.writeFileSync(descriptor, '{}', { mode: 0o600 });
  const holder = holdOpen(descriptor, { pendingLingerMs: 1500 });
  await holder.held;
  fs.unlinkSync(descriptor);
  if (failureCode(() => fs.lstatSync(descriptor)) !== 'EPERM') {
    await holder.closed;
    assert.equal(DELETE_PENDING, false, 'libuv 1.46 must keep the deleted name');
    t.skip('this file system deletes names at once');
    return;
  }
  const handle = await api.ensureStudyService(first.storeDir, {
    onChild(child) { child.ref(); registerOwnedProcess(child, 'study service'); },
  });
  t.after(() => api.stopStudyService(first.storeDir, { expectedInstanceId: handle.instanceId }).catch(() => {}));
  const closed = await holder.closed;
  t.diagnostic(`holder ${closed.out.trim().replace(/\n/g, ' | ')}`);
  assert.equal(closed.code, 0, closed.err);
  assert.notEqual(handle.instanceId, first.handle.instanceId);
});

// #306 r1: the bound itself, on every platform through `platform`. Another failure, or one off
// Windows, is thrown at once. A pending read that clears is returned. One that never clears is thrown
// by the earliest of the call's deadline, the platform budget in force and PENDING_READ_WAIT_MS from
// its first failure; no read starts past that, and each read again runs inside it.
test('#306: a pending read is read again only within its bound, and never started past it', { timeout: 30_000 }, async () => {
  const { readSettled } = await service();
  const pending = () => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' });
  const win32 = { platform: 'win32' };
  let reads = 0;
  await assert.rejects(readSettled(() => {
    reads += 1;
    throw Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EACCES' });
  }, platformNow() + 10_000, win32), { fsCode: 'EACCES' });
  assert.equal(reads, 1);
  reads = 0;
  await assert.rejects(readSettled(() => { reads += 1; throw pending(); }, platformNow() + 10_000, { platform: 'linux' }), { fsCode: 'EPERM' });
  assert.equal(reads, 1);
  reads = 0;
  assert.equal(await readSettled(() => { reads += 1; if (reads < 3) throw pending(); return 'read'; }, platformNow() + 10_000, win32), 'read');
  assert.equal(reads, 3);

  // The call's deadline. The clock moves only while a read runs (each takes 40), so the time a read
  // records is the time readSettled last checked the bound at. A real clock also counted the
  // scheduler's gap between that check and the read's first line, and a slow runner put that line
  // past the deadline although the check had been inside it (#319).
  const starts = [];
  const budgets = [];
  let clock = 0;
  const deadline = 300;
  await assert.rejects(withPlatformDeadline(10_000, () => readSettled(() => {
    starts.push(platformNow());
    if (starts.length > 1) budgets.push(platformTimeout(15_000));
    clock += 40;
    throw pending();
  }, deadline, win32), { now: () => clock }), { fsCode: 'EPERM' });
  assert.deepEqual(starts, [0, 40, 80, 120, 160, 200, 240, 280], 'reads are started up to the deadline, and none past it');
  assert.ok(starts.every((at) => at < deadline), 'a read started past the deadline');
  assert.ok(budgets.every((ms) => ms <= 300), `a read again ran with ${Math.max(...budgets)} ms`);

  // A read again that runs out of the bound keeps the pending EPERM; any other failure is its own.
  reads = 0;
  await assert.rejects(readSettled(() => {
    reads += 1;
    if (reads === 1) throw pending();
    platformTimeout(1);
    throw Object.assign(new Error('STUDY_IDENTITY_MISMATCH'), { code: 'STUDY_IDENTITY_MISMATCH' });
  }, platformNow() + 10_000, win32), { code: 'STUDY_IDENTITY_MISMATCH' });
  let spent = 0;
  await assert.rejects(readSettled(() => {
    spent += 1;
    if (spent === 1) throw pending();
    const until = platformNow() + 400;
    while (platformNow() < until) { /* the bound runs out during this read */ }
    platformTimeout(1);
    return 'late';
  }, platformNow() + 200, win32), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' });
  // The budget's whole milliseconds run out a fraction of one before the bound (r1): the read again
  // fails as a spent budget while the clock is still short of the bound, and keeps the EPERM too.
  let at = 0.25;
  let fractional = 0;
  await assert.rejects(withPlatformDeadline(10_000, () => readSettled(() => {
    fractional += 1;
    if (fractional === 1) throw pending();
    at = 100;
    platformTimeout(1);
    return 'late';
  }, 100.5, win32), { now: () => at }), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' });
  assert.equal(fractional, 2);
  // The bound is where reads stop being started (r3): a read again started inside it that returns
  // after it is what it observed, and stands. A pending name (`EPERM`) and a sharing violation (`EBUSY`) alike — with the
  // platform passed, and with no third argument at all, as the client's own calls make it (`process.platform` stood in
  // as Windows around the call). Both where the bound is the caller's deadline (100.5 ms) and where it is the read's own
  // wait, 4,000 ms after the first refusal, short of a caller's deadline of 9,000 ms (the read returning at 4,001 ms).
  const platformHere = Object.getOwnPropertyDescriptor(process, 'platform');
  for (const refusal of [pending, () => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EBUSY' })]) {
    for (const given of [true, false]) {
      for (const [deadline, returnsAt] of [[100.5, 500], [9000, 4001]]) {
        at = 0.25;
        let late = 0;
        if (!given) Object.defineProperty(process, 'platform', { ...platformHere, value: 'win32' });
        let outcome;
        try {
          outcome = await withPlatformDeadline(10_000, () => readSettled(() => {
            late += 1;
            if (late === 1) throw refusal();
            at = returnsAt;
            return 'late';
          }, deadline, ...(given ? [win32] : [])), { now: () => at }).then((value) => value, (error) => error);
        } finally { Object.defineProperty(process, 'platform', platformHere); }
        assert.deepEqual([outcome, late], ['late', 2], `${given ? 'platform passed' : 'no third argument'}, a deadline of ${deadline} ms`);
      }
    }
  }

  // The platform budget in force.
  let started = platformNow();
  await assert.rejects(withPlatformDeadline(platformNow() + 300, () => readSettled(() => { throw pending(); }, platformNow() + 60_000, win32)),
    { fsCode: 'EPERM' });
  assert.ok(platformNow() - started < 1500, `waited ${Math.round(platformNow() - started)} ms past a 300 ms budget`);

  // PENDING_READ_WAIT_MS from the first failure.
  let first = null;
  started = platformNow();
  await assert.rejects(readSettled(() => {
    if (first === null) { first = platformNow(); while (platformNow() - first < 200) { /* a slow first read */ } }
    throw pending();
  }, platformNow() + 60_000, win32), { fsCode: 'EPERM' });
  const waited = platformNow() - first;
  assert.ok(waited >= 2 * DELETE_PENDING_WAIT_MS && waited < 2 * DELETE_PENDING_WAIT_MS + 1500, `waited ${Math.round(waited)} ms`);
});

// #306 r1: the trailing ACL proof of a client call lists its names once more. For a call that
// succeeded a pending name there is read again in the same bound; a call that failed keeps its own
// error and is proved once.
test('#306: the trailing proof of a call that succeeded is read again past a pending name', { timeout: 30_000 }, async () => {
  const { withClientAclScope, aclTransaction } = await service();
  const root = createOwnedTempDir('holdem-306-trailing-proof');
  const training = path.join(root, '.training');
  fs.mkdirSync(training);
  const ctx = { root, training };
  const scope = (body, failures) => {
    let trailing = false;
    let after = 0;
    const prove = (entries, { onUnproven }) => {
      if (!trailing) return true;
      after += 1;
      if (after > failures) return true;
      onUnproven('error:EPERM');
      return false;
    };
    const run = () => withClientAclScope(async () => {
      assert.equal(aclTransaction(ctx, () => 'body', { platform: 'win32' }), 'body');
      trailing = true;
      return body();
    }, { platform: 'win32', prove });
    return { run, proofs: () => after };
  };
  const cleared = scope(() => 'done', 2);
  assert.equal(await cleared.run(), 'done');
  assert.equal(cleared.proofs(), 3);

  // Within the platform budget the call runs in.
  const held = scope(() => 'done', Infinity);
  const started = platformNow();
  await assert.rejects(withPlatformDeadline(platformNow() + 300, held.run), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' });
  assert.ok(platformNow() - started < 1500, `waited ${Math.round(platformNow() - started)} ms past a 300 ms budget`);
  assert.ok(held.proofs() > 1);

  const failed = scope(() => { throw Object.assign(new Error('mine'), { code: 'STUDY_IDENTITY_MISMATCH' }); }, Infinity);
  await assert.rejects(failed.run(), { code: 'STUDY_IDENTITY_MISMATCH' });
  assert.equal(failed.proofs(), 1);
});

// #306 r2: the EPERM a pending name answers, for the first lstat whose call stack holds every frame
// in `within` and none in `outside` — one named read-only step of a client call, in this process
// only (the service child is untouched). It stands in, deterministically, for a release that begins
// between two reads of the same call. `onFail` sees the moment it fires.
function failOnePendingRead({ within, outside = [], onFail = () => {} }) {
  const original = fs.lstatSync;
  const has = (stack, frame) => stack.includes(`at ${frame} (`) || stack.includes(`at async ${frame} (`);
  let failed = 0;
  fs.lstatSync = function lstatSync(file, ...rest) {
    if (failed === 0) {
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 200;
      const { stack } = new Error();
      Error.stackTraceLimit = limit;
      if (within.every((frame) => has(stack, frame)) && !outside.some((frame) => has(stack, frame))) {
        failed += 1;
        onFail(String(file));
        throw Object.assign(new Error(`EPERM: operation not permitted, lstat '${file}'`), { code: 'EPERM', syscall: 'lstat', path: String(file) });
      }
    }
    return original.call(this, file, ...rest);
  };
  return { restore() { fs.lstatSync = original; }, failed: () => failed };
}
// The reads that hold `assertContext` themselves, so a step's own check is told from them.
const READ_FRAMES = ['context', 'readContextOwnership', 'readLock', 'readDescriptor', 'readPrivate', 'validateParent'];

// #306 r2: the check right before an ensure spawns its service child (after its first read
// succeeded), and the check before a cold ensure creates the store's training directory. Each is
// failed once as pending; the one ensure call still succeeds with one child. Windows only: elsewhere
// an EPERM is never a pending name. (Without that step's readSettled, the ensure fails.)
for (const step of ['pre-spawn', 'cold-create']) {
  test(`#306: an ensure whose ${step === 'pre-spawn' ? 'check right before it spawns' : 'check before it creates a cold store'} meets a pending name reads it again`, {
    skip: WIN32 ? false : 'an EPERM is a pending name only on Windows', timeout: STOP_BUDGET,
  }, async (t) => {
    const api = await service();
    let storeDir;
    if (step === 'pre-spawn') {
      const first = await launch(t);
      await api.stopStudyService(first.storeDir, { expectedInstanceId: first.handle.instanceId });
      storeDir = first.storeDir;
    } else {
      storeDir = createOwnedTempDir('holdem-306-cold-create');
    }
    const children = [];
    let childrenAtFailure = null;
    const injected = failOnePendingRead(step === 'pre-spawn'
      ? { within: ['assertContext', 'ensureOwned'], outside: READ_FRAMES, onFail: () => { childrenAtFailure = children.length; } }
      : { within: ['assertContext', 'ensureStudyServiceWithinBudget'], outside: [...READ_FRAMES, 'ensureOwned'], onFail: () => { childrenAtFailure = children.length; } });
    let handle;
    try {
      handle = await api.ensureStudyService(storeDir, {
        onChild(child) { child.ref(); children.push(registerOwnedProcess(child, 'study service')); },
      });
    } finally { injected.restore(); }
    t.after(() => api.stopStudyService(storeDir, { expectedInstanceId: handle.instanceId }).catch(() => {}));
    assert.equal(injected.failed(), 1, 'the step met the pending name');
    assert.equal(childrenAtFailure, 0, 'it did before the spawn');
    assert.equal(children.length, 1, 'one service child');
    assert.equal((await api.inspectStudyService(storeDir)).instanceId, handle.instanceId);
  });
}
