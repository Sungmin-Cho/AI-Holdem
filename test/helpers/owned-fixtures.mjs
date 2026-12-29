import { after } from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { processStartTime } from '../../engine/process-identity.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { aclProofScript, privateAclAllowed, recordProofEvent, windowsPowerShellEnvironment } from '../../shared/platform-files.js';

const ownedDirs = [];
const ownedServers = [];
const ownedProcesses = [];
const receiptPath = path.join(
  os.tmpdir(),
  `ai-holdem-owned-cleanup-${process.pid}-${randomBytes(8).toString('hex')}.json`,
);

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

const processIdentity = processStartTime;

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// `emptyOnly`: a directory nobody was given. rmdir keeps whatever was written into it, and the failure is reported.
function removeOwnedDirectory(dir, { emptyOnly = false } = {}) {
  const deadline = Date.now() + (process.platform === 'win32' ? 10_000 : 0);
  let last;
  for (;;) {
    try {
      if (emptyOnly) fs.rmdirSync(dir);
      else fs.rmSync(dir, { recursive: true, force: false });
      return;
    } catch (error) {
      last = error;
      if (process.platform !== 'win32' || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(error.code)) throw error;
      if (Date.now() >= deadline) throw last;
      sleepSync(50);
    }
  }
}

function waitForExit(child, timeoutMs = process.platform === 'win32' ? 10_000 : 2_000) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function closeServer(server, timeoutMs = 2_000) {
  if (!server?.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('owned server close timed out')), timeoutMs);
    timer.unref?.();
    server.close((error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    });
    server.closeAllConnections?.();
  });
}

function directoryState(entry) {
  let stat;
  try {
    // #308: exact, as recorded — a Number-valued ino past 2^53 (Windows) can match a replacement.
    stat = fs.lstatSync(entry.dir, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'absent' };
    throw error;
  }
  if (!stat.isDirectory() || stat.dev !== entry.dev || stat.ino !== entry.ino) {
    return { state: 'replacement', stat };
  }
  return { state: 'owned', stat };
}

// #520: on Windows one private directory cost two PowerShell children (createPrivateDirectory compiles a P/Invoke to
// create it, then a second child proves it). One child now creates and proves several with the same DACL; each call
// renames one to the requested prefix, which keeps its identity, owner and DACL. The first batch holds one directory,
// so a file that needs one pays for one, and at most 15 empty directories are left by a process that dies.
export const PRIVATE_BATCH_SIZES = Object.freeze([1, 4, 16]);
const BATCH_TIMEOUT_MS = 60_000;
// Taken at import, so a test that later mocks fs or child_process does not reach the pool's own calls.
const io = { lstat: fs.lstatSync, readdir: fs.readdirSync, rename: fs.renameSync, spawn: spawnSync };
const pools = new Map(); // batch maker -> { ready: [{ dir, dev, ino }], batches }

// What createPrivateDirectory passes to CreateDirectoryW, then the product's ACL reading of every directory made.
function batchScript(dirs) {
  const paths = dirs.map((dir) => `'${dir.replaceAll("'", "''")}'`).join(',');
  return [
    "$ErrorActionPreference='Stop'",
    '$me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$acl=New-Object System.Security.AccessControl.DirectorySecurity',
    '$acl.SetOwner($me)',
    // Windows PowerShell 5.1 made a protected DACL without this line too (#520, run 52424673764); it keeps that from being assumed.
    '$acl.SetAccessRuleProtection($true,$false)',
    "$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($me,'FullControl','ContainerInherit,ObjectInherit','None','Allow')))",
    `foreach($p in @(${paths})) { if ([System.IO.Directory]::Exists($p)) { exit 2 }; [void][System.IO.Directory]::CreateDirectory($p,$acl) }`,
    aclProofScript(dirs),
  ].join('; ');
}

// `count` new private directories directly under `root`, all proved private, or an error and none of them handed out.
export function createPrivateBatch(root, count, { spawn = io.spawn } = {}) {
  const dirs = Array.from({ length: count }, () => path.join(root, `ai-holdem-pool-${randomBytes(16).toString('hex')}`));
  const started = performance.now();
  let result;
  try {
    result = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', batchScript(dirs)],
      { env: windowsPowerShellEnvironment(), encoding: 'utf8', timeout: BATCH_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true });
    if (result.status !== 0 || String(result.stderr ?? '').trim()) {
      throw new Error(`status=${result.status} error=${result.error?.code ?? 'none'} stderr=${String(result.stderr ?? '').trim().slice(0, 300)}`);
    }
    const proofs = JSON.parse(String(result.stdout ?? '').replace(/^\uFEFF/, ''));
    if (!Array.isArray(proofs) || proofs.length !== count) throw new Error(`proofs ${Array.isArray(proofs) ? proofs.length : typeof proofs}/${count}`);
    const rejected = proofs.findIndex((proof) => !privateAclAllowed(proof, true));
    if (rejected !== -1) throw new Error(`acl ${JSON.stringify(proofs[rejected]).slice(0, 400)}`);
    return dirs.map((dir) => {
      const stat = io.lstat(dir, { bigint: true });
      if (!stat.isDirectory() || io.readdir(dir).length) throw new Error(`not an empty directory: ${path.basename(dir)}`);
      return { dir, dev: stat.dev, ino: stat.ino };
    });
  } catch (error) {
    // Nothing is removed here: by its name alone a directory this batch made cannot be told from one that was already
    // there or took its place. createPrivateDirectory leaves what it made too; at most one batch of empty ones stays.
    throw new Error(`PRIVATE_FIXTURE_BATCH_FAILED ${error.message}`, { cause: error });
  } finally {
    recordProofEvent({
      kind: 'fixture-batch',
      paths: count,
      ms: Math.round(performance.now() - started),
      status: result?.status ?? null,
      timedOut: result?.error?.code === 'ETIMEDOUT',
    });
  }
}

// A virus scanner or indexer can hold a directory just made; the rename is retried like the removal below.
function renameOwned(from, to) {
  const deadline = Date.now() + (process.platform === 'win32' ? 10_000 : 0);
  for (;;) {
    try {
      io.rename(from, to);
      return;
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || Date.now() >= deadline) throw error;
      sleepSync(50);
    }
  }
}

function takePooled(prefix, createBatch) {
  let pool = pools.get(createBatch);
  if (!pool) pools.set(createBatch, pool = { ready: [], batches: 0 });
  if (!pool.ready.length) {
    const size = PRIVATE_BATCH_SIZES[Math.min(pool.batches, PRIVATE_BATCH_SIZES.length - 1)];
    pool.ready.push(...createBatch(os.tmpdir(), size));
    pool.batches += 1;
  }
  const [entry] = pool.ready;
  const stat = io.lstat(entry.dir, { bigint: true });
  if (!stat.isDirectory() || stat.dev !== entry.dev || stat.ino !== entry.ino || io.readdir(entry.dir).length) {
    throw new Error('pooled owned fixture changed before it was handed out');
  }
  const dir = path.join(os.tmpdir(), `${prefix}-${randomBytes(16).toString('hex')}`);
  renameOwned(entry.dir, dir);
  pool.ready.shift();
  return { dir, dev: entry.dev, ino: entry.ino };
}

export function createOwnedTempDir(prefix = 'ai-holdem-test-', { createBatch = process.platform === 'win32' ? createPrivateBatch : null } = {}) {
  if (!/^[a-z0-9][a-z0-9-]{0,48}$/i.test(prefix)) {
    throw new TypeError('owned fixture prefix must be a short safe token');
  }
  const pooled = createBatch ? takePooled(prefix, createBatch) : null;
  const dir = pooled ? pooled.dir : fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  const real = fs.realpathSync(dir);
  const stat = fs.lstatSync(dir, { bigint: true });
  if (path.dirname(real) !== fs.realpathSync(os.tmpdir()) || !stat.isDirectory()) {
    throw new Error('owned fixture was not created directly under the temp root');
  }
  // What is registered, and later removed, under this name must be the directory the batch made and proved.
  if (pooled && (stat.dev !== pooled.dev || stat.ino !== pooled.ino)) {
    throw new Error('pooled owned fixture changed while it was handed out');
  }
  ownedDirs.push({ dir, real, dev: stat.dev, ino: stat.ino });
  return dir;
}

export function inspectOwnedTempDir(dir) {
  const entry = ownedDirs.find((row) => row.dir === dir);
  if (!entry) throw new Error('directory is not registered as an owned fixture');
  return directoryState(entry).state;
}

export function registerOwnedServer(server, label = 'server') {
  if (!server || typeof server.close !== 'function') {
    throw new TypeError('owned server must expose close()');
  }
  ownedServers.push({ server, label: String(label) });
  return server;
}

export function registerOwnedProcess(child, label = 'process') {
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0 || typeof child.kill !== 'function') {
    throw new TypeError('owned process must be a spawned child with a pid');
  }
  ownedProcesses.push({
    child,
    pid: child.pid,
    identity: processIdentity(child.pid),
    label: String(label),
  });
  return child;
}

export function ownedCleanupReceiptPath() {
  return receiptPath;
}

export function cleanupFailureLine(entry, error) {
  const kind = entry?.kind ?? '';
  const label = entry?.label ?? '';
  const pid = entry?.pid ?? '';
  const message = error?.message ?? error;
  return `OWNED_FIXTURE_CLEANUP_FAILED kind=${kind} label=${label} pid=${pid} error=${message}`;
}

after(async () => {
  const evidence = [];
  const failures = [];
  for (const entry of ownedServers.reverse()) {
    try {
      await closeServer(entry.server);
      if (entry.server.listening) throw new Error(`owned server remained open: ${entry.label}`);
      evidence.push({ kind: 'server', label: entry.label, closed: true });
    } catch (error) {
      failures.push(error);
      evidence.push({ kind: 'server', label: entry.label, closed: false, error: error.message });
      console.log(cleanupFailureLine({ kind: 'server', label: entry.label }, error));
    }
  }
  for (const entry of ownedProcesses.reverse()) {
    try {
      const childRunning = entry.child.exitCode === null && entry.child.signalCode === null;
      if (childRunning) {
        const currentIdentity = processIdentity(entry.pid);
        if (entry.identity !== null && currentIdentity !== null && currentIdentity !== entry.identity) {
          throw new Error(`owned process identity changed: ${entry.label}`);
        }
        entry.child.kill('SIGTERM');
        if (!await waitForExit(entry.child)) {
          entry.child.kill('SIGKILL');
          await waitForExit(entry.child);
        }
      }
      if (entry.child.exitCode === null && entry.child.signalCode === null) {
        throw new Error(`owned process remained alive: ${entry.label}`);
      }
      if (processAlive(entry.pid)) {
        const currentIdentity = processIdentity(entry.pid);
        const sameProcess = entry.identity !== null && currentIdentity !== null && currentIdentity === entry.identity;
        const nodeSawExit = entry.child.exitCode !== null || entry.child.signalCode !== null;
        if (sameProcess || !nodeSawExit) {
          throw new Error(`owned process death cannot be proven: ${entry.label}`);
        }
      }
      evidence.push({ kind: 'process', label: entry.label, pid: entry.pid, dead: true });
    } catch (error) {
      failures.push(error);
      evidence.push({ kind: 'process', label: entry.label, pid: entry.pid, dead: false, error: error.message });
      console.log(cleanupFailureLine({ kind: 'process', label: entry.label, pid: entry.pid }, error));
    }
  }
  // What was made and never handed out goes with the rest, under the same identity check.
  for (const pool of pools.values()) {
    for (const entry of pool.ready.splice(0)) ownedDirs.push({ dir: entry.dir, real: entry.dir, dev: entry.dev, ino: entry.ino, unused: true });
  }
  for (const entry of ownedDirs.reverse()) {
    try {
      const current = directoryState(entry);
      if (current.state === 'replacement') {
        throw new Error('owned fixture inode changed before cleanup');
      }
      if (current.state === 'owned') {
        removeOwnedDirectory(entry.dir, { emptyOnly: entry.unused });
      }
      if (fs.existsSync(entry.dir)) throw new Error('owned fixture directory remained after cleanup');
      evidence.push({
        kind: 'directory',
        identitySha256: sha256(`${entry.real}:${entry.dev}:${entry.ino}`),
        removed: true,
        alreadyAbsent: current.state === 'absent',
      });
    } catch (error) {
      evidence.push({
        kind: 'directory',
        identitySha256: sha256(`${entry.real}:${entry.dev}:${entry.ino}`),
        removed: false,
        error: error.message,
      });
      console.log(cleanupFailureLine({ kind: 'directory', label: entry.real }, error));
      // Win32 delete-pending can outlive the rmdir retry; the tests already
      // passed. Do not fail the file over a leftover runner temp dir.
      // An unused pool directory never held anything, so ENOTEMPTY there is somebody's file, not a leftover.
      if (process.platform === 'win32' && ['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(error.code)
        && !(entry.unused && error.code === 'ENOTEMPTY')) continue;
      failures.push(error);
    }
  }
  const body = {
    schemaVersion: 1,
    marker: 'OWNED_FIXTURE_CLEANUP',
    pid: process.pid,
    evidence,
  };
  body.receiptSha256 = sha256(JSON.stringify(body));
  fs.writeFileSync(receiptPath, `${JSON.stringify(body)}\n`, { mode: 0o600, flag: 'wx' });
  console.log(`OWNED_FIXTURE_CLEANUP receipt=${receiptPath} sha256=${body.receiptSha256}`);
  // Cleanup is done and the receipt is written; the file should end within
  // milliseconds. On one Windows run it stayed alive for 46 minutes instead,
  // silently, until the per-file cap killed it: some handle the fixtures do not
  // own kept the loop turning. This timer is unref'd, so it never holds the loop
  // itself; it fires only if something else still does, and then names it.
  const watchdog = setTimeout(() => {
    const held = process.getActiveResourcesInfo?.() ?? ['(getActiveResourcesInfo unavailable)'];
    fs.writeSync(2, `OWNED_FIXTURE_LOOP_HELD pid=${process.pid} resources=${JSON.stringify(held)}\n`);
    process.exit(70);
  }, 60_000);
  watchdog.unref();
  if (failures.length > 0) throw new AggregateError(failures, 'owned fixture cleanup failed');
});
