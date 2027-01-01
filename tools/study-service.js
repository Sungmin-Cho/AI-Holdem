#!/usr/bin/env node
import { isPrivatePath, arePrivatePaths, createPrivateDirectory, withPlatformDeadline, platformNow, platformTimeout, extendPlatformDeadline, setProofPhase } from '../shared/platform-files.js';
import { childSpawnOptions } from '../shared/child-spawn-options.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireOwnedLock, releaseOwnedLock, ownedIdentityStatus, ownedProcessStartTime, parseOwnedLockIdentity, isReclaimAsideName, isDeadReclaimAsideName, sweepDeadReclaimAsides, DELETE_PENDING_WAIT_MS } from '../engine/state.js';
import { startDrillServer } from './drill-server.js';
import { serviceLibrary } from './library-lab.js';
import { restartGuard } from './drill-cli.js';
import { studyCodeVersion, studyVersionState, STUDY_CODE_VERSION } from './study-code-version.js';
import { lstatExact, fstatExact, plainIdOf } from '../shared/exact-stat.js';
import { boundedNetworkCall } from './bounded-network-call.js';
import { shellQuote } from './shell-quote.js';
import { createSelfCheck, isMomentaryRefusal } from './study-self-check.js';
import { createIdleRule } from './study-idle.js';
import { UNWATCHED_WORK_MS } from './lab-service.js';

const SELF = fileURLToPath(import.meta.url);
const LOCK = 'study.lock.d';
// #418: a child that cannot make the lock's temporary directory because the training directory refuses a new
// subdirectory (a deny entry on Windows) ends with this status, so the client that started it can tell the cause from a
// damaged descriptor. 73 is "can't create" in sysexits; any other failed start keeps status 1.
const LOCK_PERMISSION_EXIT = 73;
const lockPermissionDenied = (error) => (error?.code === 'EPERM' || error?.code === 'EACCES') && error?.syscall === 'mkdir';
const DESCRIPTOR = 'study-service.json';
const MAX_DESCRIPTOR = 4096;
// Every Windows privacy or identity proof is a PowerShell child, and a single
// client call makes several of them. A POSIX-sized budget cannot bound that
// work: a cold ensure on a CI runner spent over 13s before its budget expired
// mid-proof. This is a ceiling on waiting, never a delay that is spent.
const WAIT_MS = process.platform === 'win32' ? 60_000 : 15_000;
// The budget a client spends before it gives up on an unrepaired owner. Tests
// assert repair and refusal against this, not against a POSIX literal.
export const CLIENT_WAIT_MS = WAIT_MS;
// Only positively absent/dead ownership may enter the cold-start allowance.
// Spawning a service and waiting for it to listen is not the same shape of work
// as a warm call, so this is deliberately its own number rather than WAIT_MS.
// Tying the POSIX value to WAIT_MS made the extension below a no-op there: the
// "extend before context() so the first cold ACL proof gets COLD_START_MS"
// comment described Windows-only behaviour.
export const COLD_START_MS = process.platform === 'win32' ? 120_000 : 60_000;
// A request is not answered until the service has re-proved its own boundaries,
// and on Windows each of those proofs is a PowerShell child. Serving
// /internal/parent-attach costs an ownership check, a descriptor read and a
// parent lock read — six or so proofs at about a second each — which overran the
// previous 8s ceiling on a CI runner. This is a ceiling on waiting, not a spend.
// POSIX proofs are plain syscalls, but a slow or loaded machine can still take
// longer than half a second to answer one local request, and a ceiling that a
// healthy-but-slow service cannot meet is a ceiling that never accepts it.
export const HTTP_WAIT_MS = process.platform === 'win32' ? 30_000 : 3_000;
// #265 A: the deadline a stopping service gives the retries of its two cleanup steps, shared by
// both. A normal cleanup is eight ACL children, about 1.6 s; a file another process holds clears
// when that process closes it, well under a second for every holder seen. The client waits
// WAIT_MS for the whole stop. POSIX never meets the condition, so one attempt there.
const STOP_CLEANUP_MS = process.platform === 'win32' ? 10_000 : 0;
// #446: how long a guarded (restart) stop waits for the lab's disposal once the listener is closed. A disposal that outlasts it
// is left behind: the descriptor and the lock are cleaned and the process ends, so the replacement is not kept waiting on a solver
// child that is not confirmed gone (tools/lab-solver-watch.js ends it with its parent). Inside the client's stop budget.
const GUARDED_DISPOSE_MS = process.platform === 'win32' ? 20_000 : 5_000;
// What an acknowledged guarded stop is given to finish: its disposal bound, the cleanup after it, and the polls around them.
const GUARDED_COMPLETE_MS = GUARDED_DISPOSE_MS + (process.platform === 'win32' ? 25_000 : 10_000);
const STOP_CLEANUP_RETRY_MS = 50;
const HEX = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const inFlight = new Map();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Stats here are exact (#308): dev and ino are bigint, as a Number-valued ino past 2^53 (Windows) can
// match a replacement. The two identities a store hands on — in its descriptor and to its child —
// keep the Number values they were always computed from (`plainIdOf`, as a plain stat gives them).
const sameInode = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
const plainId = plainIdOf;
const trainingIdentity = (ctx) => createHash('sha256').update(JSON.stringify([
  ctx.training, plainId(ctx.trainingStat?.dev), plainId(ctx.trainingStat?.ino),
])).digest('hex');
function fail(code = 'STUDY_DESCRIPTOR_CORRUPT', detail, fsCode, fields) {
  // The code is the contract; the detail only ever reaches logs and stderr.
  // formatStudyError renders from the code alone, so no path reaches a viewer.
  const error = new Error(detail ? `${code} ${detail}` : code); error.code = code;
  if (fsCode) error.fsCode = fsCode;
  if (fields) Object.assign(error, fields);
  throw error;
}
// A file call that answered anything but ENOENT fails the same way, and keeps its errno. A
// Windows file deleted while another process holds it answers EPERM until that holder closes it
// (#265 A); only a caller that can tell this from a refusal can wait it out.
function failFs(cause) {
  const fsCode = typeof cause?.code === 'string' ? cause.code : undefined;
  fail('STUDY_DESCRIPTOR_CORRUPT', fsCode ? `fs=${fsCode}` : undefined, fsCode);
}
// #265 A: before libuv 1.49 (Node 20) a Windows unlink is delete-on-close, so the name of a file
// another process holds open stays behind it: EPERM (EBUSY for a sharing violation) until that
// handle closes. Only these, and only there, are worth another attempt of a cleanup step.
export function transientCleanupError(error, platform = process.platform) {
  return platform === 'win32' && ['EPERM', 'EBUSY'].includes(error?.fsCode ?? error?.code);
}
const writeStderr = (line) => { try { process.stderr.write(line); } catch { /* closed stdio */ } };
// #265 A: a stop's cleanup step runs again, whole and with every check it makes, while it fails
// only on a file another process holds. The first attempt keeps the bounds it always had; every
// retry runs inside `deadline`, so its proofs and stat calls fail once that is spent instead of
// starting another child. Any other failure, or the deadline, ends the step — reported on stderr
// (discarded in production, kept by CI and piped callers) and never thrown, as before. `now` is
// a test clock; without one the retries keep the clock already in force (platformNow reads it,
// so it must never be handed back to withPlatformDeadline as the clock itself).
export async function runCleanupStep(step, fn, { deadline, platform = process.platform, now,
  wait = sleep, report = writeStderr } = {}) {
  const clock = now ?? platformNow;
  for (let tries = 1; ; tries += 1) {
    let failure;
    setProofPhase('stop');
    try {
      if (tries === 1) fn(); else withPlatformDeadline(deadline, fn, now ? { now } : undefined);
      return true;
    } catch (error) { failure = error; } finally { setProofPhase(null); }
    if (!transientCleanupError(failure, platform) || clock() >= deadline) {
      report(`STUDY_CHILD_CLEANUP_FAILED step=${step} code=${failure?.code ?? failure?.name ?? 'unknown'} fs=${failure?.fsCode ?? 'none'} tries=${tries} pid=${process.pid}\n`);
      return false;
    }
    await wait(Math.max(1, Math.min(STOP_CLEANUP_RETRY_MS, deadline - clock())));
  }
}
// A win32 checkpoint is two PowerShell children. They once took about a second each, and
// the 2x rule then started checkpoints about 6 s apart (2 s of work, 4 s of wait); cheaper
// proofs (#249) would shrink that to under 2 s and triple the children every live service
// — idle ones included, until they expire — keeps spawning, which starved other children
// on CI. After a completed checkpoint, keep starts at least 6 s apart on win32 so the
// saving lowers that load instead. The first checkpoint still waits only `minMs`. This is the pace of checkpoints that
// succeed: one refused for a moment is made again sooner (#586, tools/study-self-check.js).
const WIN32_CHECKPOINT_PERIOD_MS = 6000;
export function nextCheckpointDelay(minMs, lastDurationMs, platform = process.platform) {
  if (platform !== 'win32' || !(lastDurationMs > 0)) return minMs;
  return Math.max(minMs, 2 * lastDurationMs, WIN32_CHECKPOINT_PERIOD_MS - lastDurationMs);
}
export function memoizedStartTimeOf(memo, startTimeOf) {
  return (pid) => {
    if (!memo.has(pid)) memo.set(pid, startTimeOf(pid));
    return memo.get(pid);
  };
}
function statOrNull(file) {
  platformTimeout(WAIT_MS);
  try { return lstatExact(file); } catch (error) { if (error.code === 'ENOENT') return null; failFs(error); }
}
// Windows ACL proof is a PowerShell child. A client call (ensure/inspect/stop)
// opens one AsyncLocalStorage scope: one before proof, nested and sequential
// transactions reuse it across awaits, one after proof when the call finishes.
// Concurrent clients do not share the memo. Invalidate (re-prove before) on
// write, lock/descriptor replacement, or a changed present-path listing.
// Standalone transactions (service checkpoints) keep their own before/after
// pair. A path not in the proved set is never treated as private — privatePath
// falls through to a live proof rather than succeeding unproven.
const clientAcl = new AsyncLocalStorage();
let aclScope = null;
let identityMemo = null;
let inTransaction = false;
function activeScope() {
  return clientAcl.getStore()?.files ?? aclScope;
}
function privatePath(file, privateMode) {
  return privatePathRefusal(file, privateMode) === null;
}
// #319 F4: why a live proof refused a path, as a closed token for an error's detail. The reason a
// proof reports names the path (and an ACL's SIDs), so only its kind, and a child's status and
// errno, are kept.
const PROOF_KINDS = new Set(['mode', 'stat', 'shape', 'powershell', 'proofs', 'acl', 'error']);
const CODE_TOKEN = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;
export function proofRefusalToken(reason) {
  const text = String(reason ?? '');
  const kind = /^([a-z]+):/.exec(text)?.[1];
  if (!PROOF_KINDS.has(kind)) return 'proof-unknown';
  if (kind === 'powershell') {
    const status = /^powershell:status=(-?\d{1,10}|null) /.exec(text)?.[1] ?? 'unknown';
    const errno = /^powershell:status=\S+ error=(\S+)/.exec(text)?.[1];
    return `proof-powershell-${status}-${CODE_TOKEN.test(errno ?? '') ? errno : 'unknown'}`;
  }
  if (kind === 'error' || kind === 'stat') {
    const code = kind === 'error' ? text.slice('error:'.length) : text.split(' ').at(-1);
    return `proof-${kind}-${CODE_TOKEN.test(code) ? code : 'unknown'}`;
  }
  return `proof-${kind}`;
}
// #586: the errno of a proof that could not even look at the file (its token's `error` kind), and of no other: the rest are
// verdicts about the file, or a proof that could not be run.
export function proofErrno(refusal) {
  return /^proof-error-(E[A-Z0-9]+)$/.exec(refusal ?? '')?.[1];
}
function privatePathRefusal(file, privateMode) {
  if (activeScope()?.has(file)) return null;
  let reason = null;
  if (isPrivatePath(file, { privateMode, onUnproven: (text) => { reason = text; } })) return null;
  return proofRefusalToken(reason);
}
function aclCandidates(ctx) {
  return [
    { file: ctx.root, privateMode: false }, { file: ctx.training, privateMode: true },
    { file: path.join(ctx.training, DESCRIPTOR), privateMode: true },
    { file: path.join(ctx.training, LOCK), privateMode: false },
    { file: path.join(ctx.training, LOCK, 'pid'), privateMode: false },
    { file: path.join(ctx.root, 'loop.lock.d'), privateMode: false },
    { file: path.join(ctx.root, 'loop.lock.d', 'pid'), privateMode: false },
  ];
}
function present(file) {
  const stat = statOrNull(file);
  return stat && !stat.isSymbolicLink();
}
function presentListing(candidates) {
  return candidates.map(({ file }) => {
    try {
      const stat = fs.lstatSync(file, { bigint: true });
      if (stat.isSymbolicLink()) return '';
      return `${file}:${stat.dev}:${stat.ino}`;
    } catch (error) {
      if (error.code === 'ENOENT') return '';
      failFs(error);
    }
  }).join('\u0000');
}
export function markAclDirty() {
  const batch = clientAcl.getStore();
  if (batch) batch.dirty = true;
}
function rememberProved(file) {
  activeScope()?.add(file);
}
// A path can be removed between the moment it is listed and the moment the proof
// reads it, and on Windows that proof is a PowerShell child, so the window is
// about a second wide. A service shutting down does exactly this, twice in a
// row: it unlinks its descriptor, then releases its lock, each behind its own
// second of proofs — so one retry can lose the lock while re-proving the
// descriptor's absence. A path that is gone is absent, not unproven. Re-prove for
// as long as the listing keeps changing under the proof; only a listing that held
// still across a proof makes an unproven path final. The bound is the number of
// candidates plus a small retry allowance. Replacements can keep changing the
// identity at one pathname, so exhausting this fixed cap always fails closed.
function proveEntries(candidates, phase, prove = arePrivatePaths) {
  // A symlink is never a private path, and every read of one is refused on
  // its own. Listing it here would veto the whole transaction instead — an
  // owner could not release its own lock beside a symlinked descriptor.
  let entries = candidates.filter(({ file }) => present(file));
  let reasons = [];
  let transportTries = 0;
  for (let attempt = 0; attempt <= candidates.length + 3; attempt += 1) {
    reasons = [];
    // Release/reacquire can restore the same paths while a Windows ACL child
    // still observes the retired lock. Re-prove the replacement identity.
    const before = presentListing(candidates);
    entries = candidates.filter(({ file }) => present(file));
    const proved = prove(entries, { onUnproven: (reason) => { if (reasons.length < 4) reasons.push(reason); } });
    const after = presentListing(candidates);
    if (proved && after === before) return entries;
    const relisted = candidates.filter(({ file }) => present(file));
    const listingChanged = after !== before;
    const transport = reasons.some((reason) => /powershell:.*error=ETIMEDOUT/.test(reason));
    if (listingChanged) entries = relisted;
    else if (transport && transportTries < 3) transportTries += 1;
    else break;
  }
  // A path the proof could not even stat names its errno (`error:EPERM`); keep it (#265 A).
  const fsCode = reasons.map((reason) => /^error:(E[A-Z]+)$/.exec(reason)?.[1]).find(Boolean);
  fail('STUDY_DESCRIPTOR_CORRUPT', `${phase} ${reasons.join(' | ')}`, fsCode);
}
function settleTransaction(fn) {
  const result = fn();
  if (result && typeof result.then === 'function') fail('STUDY_DESCRIPTOR_CORRUPT', 'async transaction');
  return result;
}
function runWithMemo(memo, fn) {
  const previous = identityMemo;
  identityMemo = memo;
  try { return fn(); }
  finally { identityMemo = previous; }
}
function enterTransaction(fn) {
  const previous = inTransaction;
  inTransaction = true;
  try { return fn(); }
  finally { inTransaction = previous; }
}
function needsRefresh(batch, ctx) {
  if (!batch.files || batch.dirty) return true;
  return presentListing(aclCandidates(ctx)) !== batch.listing;
}
function openBatchProof(batch, ctx, proveFn) {
  const candidates = aclCandidates(ctx);
  // A proof that fails leaves no proved set behind (#306). A caller that reads again in the same
  // scope — a pending lock read, the stop poll — would otherwise meet the listing recorded below
  // with the set proved for the one before it, and take a path it never proved for private.
  batch.files = null;
  batch.candidates = candidates;
  batch.listing = presentListing(candidates);
  batch.identityMemo = new Map();
  batch.files = new Set(proveEntries(candidates, 'before', proveFn).map(({ file }) => file));
  batch.dirty = false;
  batch.opened = true;
}
export function withClientAclScope(fn, { platform = process.platform, prove } = {}) {
  if (platform !== 'win32') return fn();
  if (clientAcl.getStore()) return fn();
  const batch = {
    files: null, dirty: false, opened: false, prove,
    candidates: null, listing: null, identityMemo: null,
  };
  const proveAfter = () => proveEntries(batch.candidates, 'after', prove ?? arePrivatePaths);
  const finish = () => {
    if (!batch.opened || !batch.candidates) return;
    try { proveAfter(); }
    finally { batch.files = null; batch.opened = false; }
  };
  // #306: the trailing proof of a call that succeeded lists its lock and descriptor names once more,
  // and meets a release in progress like any other read. It is read again within the same bound; a
  // call that already failed keeps its own error and proves once.
  const finishSettled = async () => {
    if (!batch.opened || !batch.candidates) return;
    try { await readSettled(proveAfter, Infinity, { platform }); }
    finally { batch.files = null; batch.opened = false; }
  };
  return clientAcl.run(batch, () => {
    let result;
    try { result = fn(); }
    catch (error) {
      try { finish(); } catch { /* keep the caller's error code */ }
      throw error;
    }
    if (result && typeof result.then === 'function') {
      return Promise.resolve(result).then(
        async (value) => { await finishSettled(); return value; },
        (error) => { try { finish(); } catch { /* keep the caller's error code */ } throw error; },
      );
    }
    finish();
    return result;
  });
}
export function aclTransaction(ctx, fn, { platform = process.platform, prove } = {}) {
  if (platform !== 'win32') return settleTransaction(fn);
  if (inTransaction) return settleTransaction(fn);
  const batch = clientAcl.getStore();
  const proveFn = prove ?? batch?.prove ?? arePrivatePaths;
  if (batch) {
    if (!batch.files || needsRefresh(batch, ctx)) openBatchProof(batch, ctx, proveFn);
    else batch.identityMemo = new Map();
    return runWithMemo(batch.identityMemo, () => enterTransaction(() => settleTransaction(fn)));
  }
  if (aclScope) return settleTransaction(fn);
  const candidates = aclCandidates(ctx);
  identityMemo = new Map();
  try {
    aclScope = new Set(proveEntries(candidates, 'before', proveFn).map(({ file }) => file));
    let result;
    try { result = enterTransaction(() => settleTransaction(fn)); }
    catch (error) {
      aclScope = null;
      // #265 A: the body's failure is what happened — a file another process holds, say. An
      // after-proof that fails as well must not replace it with one that names nothing.
      try { proveEntries(candidates, 'after', proveFn); } catch { /* keep the body's error */ }
      throw error;
    }
    aclScope = null;
    proveEntries(candidates, 'after', proveFn);
    return result;
  } finally { identityMemo = null; }
}
function ownUid(stat) { return typeof process.getuid !== 'function' || stat.uid === process.getuid(); }
function directory(file, { privateMode = false } = {}) {
  const stat = statOrNull(file);
  if (!stat?.isDirectory() || stat.isSymbolicLink() || !ownUid(stat)
    || (process.platform === 'win32' ? !privatePath(file, privateMode) : ((stat.mode & 0o022) !== 0 || (privateMode && (stat.mode & 0o777) !== 0o700)))) fail();
  return stat;
}
function assertContext(ctx) {
  if (process.platform === 'win32' && !inTransaction) return aclTransaction(ctx, () => assertContext(ctx));
  if (!sameInode(directory(ctx.root), ctx.rootStat) || fs.realpathSync(ctx.root) !== ctx.root) fail();
  if (ctx.trainingStat && !sameInode(directory(ctx.training, { privateMode: true }), ctx.trainingStat)) fail();
}
function context(storeDir, { create = false } = {}) {
  if (typeof storeDir !== 'string' || !storeDir || storeDir.includes('\0')) fail();
  const requested = path.resolve(storeDir);
  if (process.platform === 'win32' && !inTransaction) {
    return aclTransaction({ root: requested, training: path.join(requested, '.training') }, () => context(storeDir, { create }));
  }
  const original = directory(requested); // Reject a symlink store itself before canonicalizing ancestors.
  const root = fs.realpathSync(requested);
  if (!sameInode(directory(root), original)) fail();
  const training = path.join(root, '.training');
  const ctx = { root, rootStat: original, training, trainingStat: null };
  assertContext(ctx);
  let stat = statOrNull(training);
  if (!stat && create) {
    assertContext(ctx);
    try {
      createPrivateDirectory(training);
      rememberProved(training);
    } catch (error) { if (error.code !== 'EEXIST') fail(); }
    markAclDirty();
    stat = statOrNull(training);
  }
  if (stat) ctx.trainingStat = directory(training, { privateMode: true });
  ctx.storeIdentity = createHash('sha256').update(JSON.stringify([root, plainId(original.dev), plainId(original.ino)])).digest('hex');
  assertContext(ctx);
  return ctx;
}
// The checks run in this order and stop at the first refusal (a live ACL proof costs a child); the
// refusal is a closed token that names the check, never the file (#319 F4).
function unsafeFile(stat, privateMode, file) {
  if (!stat?.isFile()) return 'type';
  if (stat.isSymbolicLink()) return 'symlink';
  if (!ownUid(stat)) return 'uid';
  if (stat.nlink !== 1) return 'nlink';
  if (process.platform === 'win32') return privatePathRefusal(file, privateMode);
  return (privateMode ? (stat.mode & 0o777) === 0o600 : (stat.mode & 0o022) === 0) ? null : 'mode';
}
function readPrivate(ctx, file, maxBytes, { privateMode = true, allowOversized = false, reclaimState, readOn = false } = {}) {
  if (process.platform === 'win32' && !inTransaction) return aclTransaction(ctx, () => readPrivate(ctx, file, maxBytes, { privateMode, allowOversized, reclaimState, readOn }));
  assertContext(ctx);
  const before = statOrNull(file);
  if (!before) return null;
  const missing = () => vanishedPath(file, before);
  const refusalOf = (stat) => unsafeFile(stat, privateMode, file) ?? (!allowOversized && stat.size > maxBytes ? 'size' : null);
  const refuse = (stage, refusal) => {
    if (missing()) return null;
    let fields;
    if (refusal === 'nlink' && reclaimState) {
      const reclaim = reclaimState();
      if (reclaim === 'pending') fields = { reclaimPending: true };
      // #347 C: every reclaim name beside the file is a dead reclaimer's — waiting will not end it.
      else if (reclaim === 'orphaned') fields = { reclaimOrphaned: true };
      else {
        // The listing can land just after the reclaim ended: the file is gone, or has one name again.
        // One stat answers both, so nothing can change between the two questions.
        const now = statOrNull(file);
        if (vanishedStat(now, before)) return null;
        if (now.nlink === 1) fields = { reclaimPending: true };
      }
    }
    fail('STUDY_DESCRIPTOR_CORRUPT', `read:${stage}:${refusal}`, undefined, fields);
  };
  const early = refusalOf(before);
  if (early) return refuse('before', early);
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK);
    const opened = fstatExact(fd);
    const openedRefusal = sameInode(before, opened) ? refusalOf(opened) : 'replaced';
    if (openedRefusal) return refuse('opened', openedRefusal);
    assertContext(ctx);
    if (allowOversized && opened.size > maxBytes) return { text: null, stat: opened };
    const bytes = Buffer.alloc(opened.size);
    // #388 (3a): a transfer can come back short (a FUSE file opened direct-I/O may return fewer bytes than its size).
    // A lock record (`readOn`) is read on to the size it was opened at: a four-line record (#256) cut inside its last
    // number — the start tick read with digits missing — would read `dead` for `alive`. End of file before that size
    // (the file system answered less than it said it held) refuses the read (`read:after:short`), as any other read
    // that cannot see the whole record: a prefix may parse as another owner's record. A lock
    // record is always a new file in a newly made directory (renamed into place by this build; written after its
    // mkdir by a build from before #157), so no two generations share its inode and reading on cannot join them —
    // given what engine/state.js (#385 (3)) already requires: builds are switched across #157 only with every lock
    // user of the store stopped. A build from before #157 sharing the store writes its record by path, and can write it
    // into a directory this build renamed over its own empty one; transfers either side of that write can join two
    // owners' records (`dead` for a live owner) — outside this guarantee, as the two owners it follows from are. Each
    // further transfer first checks the caller's budget: a spent one ends the read as a thrown read (#306). With no
    // budget (the service child) the transfers are bounded by the record's size alone, as the engine's own reads are.
    // The check admits a transfer, it does not bound one: a transfer begun with a millisecond left can outlast the
    // budget on a file system that stalls in it — as the first transfer always could.
    // A stated boundary: the descriptor keeps its single transfer — it is rewritten in place (`publish`), and two
    // transfers either side of a rewrite could join two generations into one valid record. A short one is parsed as it
    // is, as it always was: whole JSON (the rewrite's shorter generation) is used, a prefix is corrupt — what its
    // caller does with that is unchanged (#388 (3a′)). Also stated: a build from before #157 writes its three-line
    // record in place, and a strict prefix of it does not parse (`unknown`); an end marker would only mark records
    // written by builds that know it, and older readers would take a marked record for an unknown format — not done
    // (#388 (3b)).
    let length = 0;
    for (;;) {
      const more = fs.readSync(fd, bytes, length, bytes.length - length, length);
      length += more;
      if (!readOn || more === 0 || length >= bytes.length) break;
      platformTimeout(1);
    }
    const after = fstatExact(fd);
    const afterRefusal = !sameInode(opened, statOrNull(file)) ? 'replaced'
      : !allowOversized && after.size > maxBytes ? 'size' : unsafeFile(after, privateMode, file);
    if (afterRefusal) return refuse('after', afterRefusal);
    if (readOn && length < bytes.length) return refuse('after', 'short');
    assertContext(ctx);
    // #537: past the limit at this second look, so what was read is not used — the answer for a file too big when
    // it was opened, which its writer replaces.
    if (allowOversized && after.size > maxBytes) return { text: null, stat: opened };
    return { text: bytes.subarray(0, length).toString('utf8'), stat: opened };
  } catch (error) {
    if (error.code === 'STUDY_DESCRIPTOR_CORRUPT') {
      if (missing()) return null;
      throw error;
    }
    if (missing()) return null;
    failFs(error);
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
// Windows inode numbers run past 2^53, where a Number-valued stat rounds them.
// Converting that rounded value with BigInt() cannot recover what it lost, so an
// identity recorded exactly at creation never matches one re-read as a Number.
// Read the identity the same exact way it was recorded.
function exactInode(file) {
  platformTimeout(WAIT_MS);
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    return { dev: stat.dev, ino: stat.ino };
  } catch (error) { if (error.code === 'ENOENT') return null; failFs(error); }
}
function pidRunning(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}
// #256: `evidence` is the Linux evidence line of a lock record. Descriptors carry none;
// `descriptorIdentityStatus` lends them the one of the lock record they name.
function identityStatus(pid, startTime, evidence = null) {
  platformTimeout(WAIT_MS);
  const startTimeOf = identityMemo ? memoizedStartTimeOf(identityMemo, ownedProcessStartTime) : undefined;
  const status = ownedIdentityStatus(pid, startTime, startTimeOf, evidence);
  platformTimeout(WAIT_MS);
  return status;
}
function vanishedStat(after, before, { directory: asDir = false } = {}) {
  if (!after || after.isSymbolicLink()) return true;
  if (asDir ? !after.isDirectory() : !after.isFile()) return true;
  return Boolean(before && !sameInode(before, after));
}
function vanishedPath(file, before, options) {
  return vanishedStat(statOrNull(file), before, options);
}
// #319 F4: a reclaim hard-links a dead owner's pid file inside the lock directory before it removes
// the file (engine/state.js detachStalePidFile), so for that moment the file has two names and the
// link count refuses it. Only the names are read here: a reclaim name makes the refusal a read to
// judge again (`readSettled`), never a file to accept. A listing that fails is not evidence.
// #347 C: when every reclaim name belongs to a reclaimer proven gone, the reclaim died after it pinned
// the file and nothing will end it but the service child clearing those names: 'orphaned', which is
// not read again. A live reclaimer, or one not proven gone, is 'pending' as before.
function reclaimAsideState(lockDir) {
  let names;
  try { names = fs.readdirSync(lockDir).filter(isReclaimAsideName); }
  catch { return null; }
  if (names.length === 0) return null;
  return names.every(isDeadReclaimAsideName) ? 'orphaned' : 'pending';
}
function readLock(ctx, parent = false) {
  if (process.platform === 'win32' && !inTransaction) return aclTransaction(ctx, () => readLock(ctx, parent));
  assertContext(ctx);
  if (!parent && !ctx.trainingStat) return null;
  const file = path.join(parent ? ctx.root : ctx.training, parent ? 'loop.lock.d' : LOCK);
  const stat = statOrNull(file);
  if (!stat) return null;
  let checked;
  try { checked = directory(file); }
  catch (error) {
    // A lock being released is absent, not unproven. Windows delete-pending
    // directories can fail the live ACL read after the listing already dropped
    // them from the proved set.
    if (error?.code === 'STUDY_DESCRIPTOR_CORRUPT' && vanishedPath(file, stat, { directory: true })) return null;
    throw error;
  }
  const exact = exactInode(file);
  const pidFile = readPrivate(ctx, path.join(file, 'pid'), 256, { privateMode: false, reclaimState: () => reclaimAsideState(file), readOn: true });
  let after;
  try { after = directory(file); }
  catch (error) {
    if (error?.code === 'STUDY_DESCRIPTOR_CORRUPT' && vanishedPath(file, stat, { directory: true })) return null;
    throw error;
  }
  // #437: the lock directory was replaced between the two reads — a reclaim or a start in progress (a dead owner's
  // lock swapped for the one the child just made). Neither read is used. `lockReplaced` lets the ensure that has
  // started a child read again (ensureOwned); every other caller fails here as it always did.
  if (!sameInode(checked, after)) fail('STUDY_DESCRIPTOR_CORRUPT', 'lock:replaced', undefined, { lockReplaced: true });
  if (!pidFile) {
    // #347 C: no pid file, and the only names left are reclaims whose reclaimers are gone — a reclaim
    // that removed the dead owner's file and died before its own name went. Not an owner to wait for:
    // the service child clears it, as it does a dead reclaimer's second name on a pid file.
    if (!parent && reclaimAsideState(file) === 'orphaned') fail('STUDY_DESCRIPTOR_CORRUPT', 'lock:orphaned', undefined, { reclaimOrphaned: true });
    return { status: 'unknown', stat: checked, exact };
  }
  const parsed = parseOwnedLockIdentity(pidFile.text);
  if (!parsed) return { status: 'unknown', stat: checked, exact };
  const { pid, startTime, evidence = null } = parsed;
  return { pid, startTime, evidence, stat: checked, exact, pidStat: pidFile.stat, status: identityStatus(pid, startTime, evidence) };
}
// #256: a descriptor copies its owner's pid and startTime but not the lock record's evidence
// line. Judge it with the evidence of the lock record it names, when that record was observed;
// otherwise it is judged as a record without evidence.
function lockEvidenceFor(value, lock) {
  return lock && lock.pid === value.pid && lock.startTime === value.startTime ? lock.evidence ?? null : null;
}
function descriptorIdentityStatus(value, lock) {
  return identityStatus(value.pid, value.startTime, lockEvidenceFor(value, lock));
}
function descriptorFields(value) {
  const keys = ['schemaVersion','pid','startTime','instanceId','storeIdentity','port','drillToken','controlToken'];
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
    && value.schemaVersion === 1 && Number.isSafeInteger(value.pid) && value.pid > 0
    && typeof value.startTime === 'string' && value.startTime.length > 0 && value.startTime.length <= 128
    && UUID.test(value.instanceId) && HEX.test(value.storeIdentity)
    && Number.isSafeInteger(value.port) && value.port > 0 && value.port <= 65535
    && HEX.test(value.drillToken) && HEX.test(value.controlToken) && value.drillToken !== value.controlToken;
}
function readDescriptor(ctx) {
  if (!ctx.trainingStat) return { state: 'missing' };
  const file = readPrivate(ctx, path.join(ctx.training, DESCRIPTOR), MAX_DESCRIPTOR, { allowOversized: true });
  if (!file) return { state: 'missing' };
  if (file.text === null) return { state: 'corrupt', stat: file.stat };
  let value;
  try { value = JSON.parse(file.text); } catch { return { state: 'corrupt', stat: file.stat }; }
  if (!descriptorFields(value)) return { state: 'corrupt', stat: file.stat };
  return { state: 'valid', value, stat: file.stat };
}
function descriptorMatches(value, ctx, owner) {
  return owner?.status === 'alive' && value.storeIdentity === ctx.storeIdentity
    && value.pid === owner.pid && value.startTime === owner.startTime;
}
function sameLock(a, b) {
  return sameInode(a?.stat, b?.stat) && sameInode(a?.pidStat, b?.pidStat)
    && a.pid === b.pid && a.startTime === b.startTime;
}
// #446: the code version a verified service said in its health answer, beside the descriptor value it was read with (the
// descriptor itself stays the eight keys it was). `null` for a service that says none: an older build, "unknown".
const serviceVersions = new WeakMap();
function publicHandle(value) {
  return { pid: value.pid, startTime: value.startTime, instanceId: value.instanceId,
    storeIdentity: value.storeIdentity, port: value.port,
    studyUrl: `http://127.0.0.1:${value.port}/#token=${value.drillToken}`,
    serviceCodeVersion: serviceVersions.get(value) ?? null };
}
export function isStudyTransportFailure(error) {
  const message = String(error?.message ?? '');
  if (error?.name === 'TypeError' && message.includes('fetch failed')) return true;
  if (error?.code !== 'STUDY_DESCRIPTOR_CORRUPT') return false;
  return message.includes('transport') || /powershell:.*error=ETIMEDOUT/.test(message);
}
export function shouldRetryLiveWait(error, { afterOwner, owner, descriptorState, sameOwner }) {
  if (afterOwner?.status !== 'alive' || sameOwner !== true) return false;
  if (descriptorState !== 'valid') return error?.code === 'STUDY_DESCRIPTOR_CORRUPT';
  return isStudyTransportFailure(error);
}
// A network budget is a whole number of milliseconds. Both the request-local deadline
// and the caller's shared monotonic budget must still permit one.
export function studyHttpTimeout(deadline, maximum = HTTP_WAIT_MS) {
  const localRemaining = deadline === undefined ? maximum : Math.floor(deadline - platformNow());
  const timeout = Math.min(localRemaining, platformTimeout(maximum));
  if (!Number.isSafeInteger(timeout) || timeout <= 0) fail();
  return timeout;
}
// #343: the request and every read of its answer end at the one budget, whatever fetch does
// (tools/bounded-network-call.js). Some clients are one-shot processes — `npm run study:stop`,
// the latency observer's cleanup once its loop has ended — and a fetch that never settled used
// to empty their event loop: exit 13, no message. A long-lived caller (the app, a game loop)
// reached the expiry before and meets it at the same budget now. Expiry rejects as
// AbortSignal.timeout did (TimeoutError), so verified() and the live-wait retry classify it as
// they always have.
async function httpJson(value, route, { control = false, body, badToken = false, deadline } = {}) {
  const call = boundedNetworkCall(studyHttpTimeout(deadline));
  try {
    const response = await call.settle(fetch(`http://127.0.0.1:${value.port}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { [control ? 'x-study-control' : 'x-drill-token']:
        badToken ? 'invalid-study-health-probe' : (control ? value.controlToken : value.drillToken) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: call.signal, redirect: 'error',
    }));
    // Health/control responses are small; never trust an arbitrary listener's stream.
    const reader = response.body.getReader(); let size = 0; const chunks = [];
    try {
      while (true) {
        const { done, value: bytes } = await call.settle(reader.read()); if (done) break;
        size += bytes.length;
        // Refused whatever the cancel does: it is cleanup, ended by the budget at the latest.
        if (size > MAX_DESCRIPTOR) { await call.settle(reader.cancel()).catch(() => {}); fail(); }
        chunks.push(bytes);
      }
    } finally {
      // A read still pending at the budget is rejected by the release, never left holding the lock
      // (Node 20 and 26 measured).
      reader.releaseLock();
    }
    return { status: response.status, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } finally {
    call.release();
  }
}
async function verified(ctx, descriptor, owner, deadline) {
  if (descriptor.state !== 'valid' || !descriptorMatches(descriptor.value, ctx, owner)) fail();
  const value = descriptor.value;
  let denied, health;
  try {
    denied = await httpJson(value, '/api/health', { badToken: true, deadline });
    health = await httpJson(value, '/api/health', { deadline });
  } catch (error) {
    // A transport failure and a wrong answer are different losses; name which.
    fail('STUDY_DESCRIPTOR_CORRUPT', transportDetail(error));
  }
  if (denied.status !== 401 || health.status !== 200 || health.body?.ok !== true
    || health.body?.protocolVersion !== 1 || health.body?.capabilities?.study !== true
    || !['pid','startTime','instanceId','storeIdentity','port'].every((key) => health.body?.[key] === value[key])) {
    fail('STUDY_DESCRIPTOR_CORRUPT', `health answer denied=${denied.status} status=${health.status} ok=${health.body?.ok}`
      + ` identity=${['pid','startTime','instanceId','storeIdentity','port'].filter((key) => health.body?.[key] !== value[key]).join(',') || 'match'}`);
  }
  const { after, lock } = await readSettled(() => aclTransaction(ctx, () => ({ after: readDescriptor(ctx), lock: readLockInWait(ctx) })), deadline);
  if (after.state !== 'valid' || JSON.stringify(after.value) !== JSON.stringify(value)) fail();
  // #437: the same lock whose start time cannot be looked up just now proves nothing about this answer either way. The
  // answer is not taken and nothing is judged from it: the wait's next turn reads the lock afresh (a dead, other or
  // absent lock fails there) and verifies afresh once it reads alive. After the descriptor's own check, which it never masks.
  if (unprovenSameOwner(owner, lock)) return { [UNPROVEN]: `unknown pid=${lock.pid} recorded=${lock.startTime}` };
  if (!sameLock(owner, lock) || !descriptorMatches(value, ctx, lock)) fail();
  const said = health.body?.studyCodeVersion;
  serviceVersions.set(value, typeof said === 'string' && STUDY_CODE_VERSION.test(said) ? said : null);
  return value;
}
// #437 test seam: the lock reads of `waitForLiveService`'s loop go through `read(ctx, readLock)`, so a test can make
// the same lock read `alive`, then `unknown`, then `alive` again. Production never sets it.
const UNPROVEN = Symbol('owner unproven');
let waitLockReader = null;
export function injectWaitLockReader(read) {
  const previous = waitLockReader;
  waitLockReader = read;
  return () => { waitLockReader = previous; };
}
const readLockInWait = (ctx) => (waitLockReader ? waitLockReader(ctx, readLock) : readLock(ctx));
// #418 test seam: the lock reads of `ensureOwned`'s loop (the ensure that started a child) go through `read(ctx, readLock)`, so a
// test can make the read after a child's refusal return a lock that is not yet proven or was replaced. Production never sets it.
let spawnedLockReader = null;
// `absent(ctx, lockPathAbsent)` does the same for the fresh path check that the refusal verdict makes.
let spawnedLockAbsent = null;
export function injectSpawnedLockReader(read, absent = null) {
  const previous = spawnedLockReader;
  const previousAbsent = spawnedLockAbsent;
  spawnedLockReader = read;
  spawnedLockAbsent = absent;
  return () => { spawnedLockReader = previous; spawnedLockAbsent = previousAbsent; };
}
const readLockInSpawned = (ctx) => (spawnedLockReader ? spawnedLockReader(ctx, readLock) : readLock(ctx));
const lockPathAbsent = (ctx) => statOrNull(path.join(ctx.training, LOCK)) === null;
const lockAbsentInSpawned = (ctx) => (spawnedLockAbsent ? spawnedLockAbsent(ctx, lockPathAbsent) : lockPathAbsent(ctx));
// #437: the lock `owner` was proved alive on, read again whose start time cannot be looked up just now
// (`unknown`, which Windows gives for a moment): the same lock, the same pid and the same recorded start time,
// only the status unproven. That is a read to make again, never a verdict: nothing is adopted, signalled,
// reclaimed or started on it. A different lock, pid or recorded start time, a dead owner and an absent lock
// are not this, and end the wait at once as before.
const unprovenSameOwner = (owner, current) => current?.status === 'unknown' && sameLock(owner, current);
async function waitForLiveService(ctx, owner, deadline, { expectedInstanceId, staleDescriptor, staleEvidence = null } = {}) {
  if (owner?.status !== 'alive') fail();
  let unproven = null;
  // Only the already observed live owner may repair this descriptor. None of
  // these reads grants permission to start a process or reclaim its metadata.
  while (platformNow() < deadline) {
    const { currentOwner, descriptor, awaitingFirstCheckpoint, unprovenDetail } = await readSettled(() => aclTransaction(ctx, () => {
      const currentOwner = readLockInWait(ctx);
      const observed = currentOwner
        ? `${currentOwner.status} pid=${currentOwner.pid} recorded=${currentOwner.startTime}`
        : 'absent';
      if (unprovenSameOwner(owner, currentOwner)) return { unprovenDetail: observed };
      if (currentOwner?.status !== 'alive' || !sameLock(owner, currentOwner)) {
        fail('STUDY_DESCRIPTOR_CORRUPT', `owner ${observed}, expected alive pid=${owner.pid} recorded=${owner.startTime}`);
      }
      const descriptor = readDescriptor(ctx);
      const awaitingFirstCheckpoint = staleDescriptor && descriptor.state === 'valid'
        && JSON.stringify(descriptor.value) === JSON.stringify(staleDescriptor)
        && identityStatus(staleDescriptor.pid, staleDescriptor.startTime, staleEvidence) === 'dead';
      return { currentOwner, descriptor, awaitingFirstCheckpoint };
    }), deadline);
    if (unprovenDetail !== undefined) {
      unproven = unprovenDetail;
      await sleep(Math.max(1, Math.min(50, deadline - platformNow())));
      continue;
    }
    if (descriptor.state === 'valid' && !awaitingFirstCheckpoint) {
      if (expectedInstanceId !== undefined && descriptor.value.instanceId !== expectedInstanceId) {
        fail('STUDY_IDENTITY_MISMATCH');
      }
      if (!descriptorMatches(descriptor.value, ctx, currentOwner)) fail();
      try {
        const answer = await verified(ctx, descriptor, currentOwner, deadline);
        if (!answer[UNPROVEN]) return answer;
        unproven = answer[UNPROVEN];
      } catch (error) {
        // A checkpoint can overlap verification. Retry missing/corrupt JSON, and
        // also a transport reset while the same owner is still alive — a blocked
        // spawnSync on win32 can reset the socket without unlinking the descriptor.
        // A wrong health *answer* with a valid descriptor stays closed.
        const { afterOwner, descriptorState } = await readSettled(
          () => ({ afterOwner: readLockInWait(ctx), descriptorState: readDescriptor(ctx).state }), deadline);
        // #437: the same lock whose start time cannot be looked up just now is read again by the next turn, and
        // nothing is adopted meanwhile. It does not reopen what stays closed: the failure is judged for the owner
        // already proved alive (a wrong health answer with a valid descriptor is thrown, a lost request is sent again).
        const unprovenOwner = unprovenSameOwner(owner, afterOwner);
        if (unprovenOwner) unproven = `unknown pid=${afterOwner.pid} recorded=${afterOwner.startTime}`;
        const retry = shouldRetryLiveWait(error, {
          afterOwner: unprovenOwner ? owner : afterOwner, owner, descriptorState, sameOwner: unprovenOwner || sameLock(owner, afterOwner),
        });
        if (!retry) throw error;
      }
    }
    await sleep(Math.max(1, Math.min(50, deadline - platformNow())));
  }
  // The deadline ends the wait with the code it always had; the detail names the last unproven read.
  fail('STUDY_DESCRIPTOR_CORRUPT', unproven === null ? undefined : `owner ${unproven}, expected alive pid=${owner.pid} recorded=${owner.startTime}`);
}
// A parent's registration is granted on proof: its lock read alive, with its pid and start time. A stated boundary
// (#388 (1)): a read that completes without that proof — `unknown` (a start time that cannot be looked up just now, the
// directory without its pid file for a moment) or `null` (the path found gone or replaced) — refuses the attach, 409
// PARENT_IDENTITY_MISMATCH, final for the client (#384), so the step that registers fails: a game boot that met it
// before its session was committed is set up again, a committed one is resumed; a publish recovery in a running game
// (the game loop's server recovery attaches again even when it keeps its relay) fails before it publishes. The
// checkpoint keeps a registration whose own lock it read
// whole with the owner not proved (`checkParents`; a record that does not parse, or a directory without its pid file,
// ends it there as before); the request cannot: telling a passing failure from a real mismatch would need a second
// refusal code, which older clients read as a mismatch anyway.
function validateParent(ctx, identity) {
  if (!identity || Object.keys(identity).some((key) => !['pid','startTime'].includes(key))
    || !Number.isSafeInteger(identity.pid) || identity.pid < 1 || typeof identity.startTime !== 'string') fail('PARENT_IDENTITY_MISMATCH');
  const actual = readLock(ctx, true);
  if (actual?.status !== 'alive' || actual.pid !== identity.pid || actual.startTime !== identity.startTime) fail('PARENT_IDENTITY_MISMATCH');
  return actual;
}
// #384: the service's parsed answer to a parent attach — null for an attach (200, `ok: true`), the code to fail with
// otherwise. Only the service's explicit refusal of the parent (409 PARENT_IDENTITY_MISMATCH) is a mismatch: where the
// game loop can read and parse its loop lock's evidence line (#256), it reads that as a service from before that lock
// and says to stop it; otherwise it reports the mismatch as it is. Any other parsed answer — the
// child's own read refused (500 STUDY_DESCRIPTOR_CORRUPT), 500 ERROR, 401, 409 LOCKED, a body that is JSON null or a
// primitive — is a study failure. Never throws, whatever the body.
const isObject = (value) => value !== null && typeof value === 'object';
export function attachAnswer(response) {
  const body = response?.body;
  if (response?.status === 200 && isObject(body) && body.ok === true) return null;
  if (response?.status === 409 && isObject(body) && body.code === 'PARENT_IDENTITY_MISMATCH') return 'PARENT_IDENTITY_MISMATCH';
  return 'STUDY_DESCRIPTOR_CORRUPT';
}
function attachAnswerDetail(response) {
  const code = isObject(response?.body) && typeof response.body.code === 'string' ? response.body.code : 'none';
  return `parent attach answered status=${String(response?.status)} code=${code}`;
}
async function attachParent(ctx, value, identity, deadline) {
  await readSettled(() => validateParent(ctx, identity), deadline);
  while (platformNow() < deadline) {
    // A parsed refusal is final (#384): classified outside the try, it is neither sent again nor followed by another
    // read of the parent. A request that got no parsed answer, and the check of the parent after a 200, go through
    // main's catch (`attachFailedOnce`), whose rule decides whether the request is sent again. #388 (7), a stated
    // boundary: a parsed refusal that would pass if sent again (409 PARENT_IDENTITY_MISMATCH from a start time the
    // child could not look up just then, 500 STUDY_DESCRIPTOR_CORRUPT from a refused read of the parent, 500 ERROR from
    // a passing file system error while the child handled it) carries the same body as one that lasts (a real
    // mismatch, a child stopping on its own lock, a lasting error), which a resend would wait on to the deadline. The
    // step that met it fails: a boot is set up again if its session was not yet committed, resumed if it was; a publish
    // recovery in a running game fails before it publishes.
    let response = null;
    try {
      response = await httpJson(value, '/internal/parent-attach', { control: true, body: identity, deadline });
    } catch (error) {
      await attachFailedOnce(ctx, identity, deadline, error);
    }
    if (response) {
      const refused = attachAnswer(response);
      if (refused === 'PARENT_IDENTITY_MISMATCH') fail(refused);
      if (refused) fail(refused, attachAnswerDetail(response));
      try {
        await readSettled(() => validateParent(ctx, identity), deadline);
        return;
      } catch (error) {
        await attachFailedOnce(ctx, identity, deadline, error);
      }
    }
    await sleep(Math.max(1, Math.min(50, deadline - platformNow())));
  }
  fail();
}
// main's rule (#256), unchanged: a request with no parsed answer is sent again only after a transport failure, and only
// while the parent's lock, read again (`after`), names the same live process — the same pid and the same start time.
export function resendsAttach(error, after, identity) {
  return isStudyTransportFailure(error) && after?.status === 'alive'
    && after.pid === identity.pid && after.startTime === identity.startTime;
}
// main's catch (#256): a mismatch is thrown as it is; any other failure reads the parent again and returns (to send
// the request again) only when `resendsAttach` says so.
async function attachFailedOnce(ctx, identity, deadline, error) {
  if (error?.code === 'PARENT_IDENTITY_MISMATCH') throw error;
  const after = await readSettled(() => readLock(ctx, true), deadline);
  if (!resendsAttach(error, after, identity)) fail('STUDY_DESCRIPTOR_CORRUPT', transportDetail(error));
}
function optionsForChild(options) {
  if (options.port !== undefined && options.port !== 0) throw new TypeError('study port must be 0');
  const testOptions = options.testOptions ?? {};
  if (!testOptions || typeof testOptions !== 'object' || Array.isArray(testOptions)
    || Object.keys(testOptions).some((key) => !['idleTimeoutMs','checkpointMs','publishDelayMs','reclaimHoldFile','clearHoldFile','closeFailure','noteParents','lockDirectoryError','codeVersion','restartHoldFile','releaseHoldFile','disposeHoldFile','lockFault','unwatchedWorkMs','settleReads','libraryDir'].includes(key))) throw new TypeError('invalid study test options');
  const idleTimeoutMs = testOptions.idleTimeoutMs ?? 10 * 60 * 1000;
  const checkpointMs = testOptions.checkpointMs ?? 1000;
  // #256 test seam: hold the first descriptor publish, so a client provably meets the new
  // owner's lock while the previous owner's descriptor is still on disk.
  const publishDelayMs = testOptions.publishDelayMs ?? 0;
  // #319 F4 test seam: the service child's reclaim of a dead owner's lock waits, with its hard link
  // pinning the pid file, until this file exists, so a client provably meets a file with two names.
  // #347 C test seam (`clearHoldFile`): a service child about to clear dead reclaimers' names first
  // writes `<file>.<pid>.reached` and waits until the file exists, so a test can stop it there.
  const { reclaimHoldFile, clearHoldFile } = testOptions;
  // #359 test seam (`closeFailure`): the listener's close rejects once the listener is closed, as it does when the
  // solver lab has not seen its solver child end, so a test can see the stop clean up after it all the same. The child
  // itself ends with this process (tools/lab-solver-watch.js; test/lab-solver-process.test.js).
  const closeFailure = testOptions.closeFailure ?? false;
  if (closeFailure !== false && closeFailure !== true) throw new TypeError('invalid study lifetime');
  // #384 test seam (`noteParents`): the child says on its stderr when a registered parent's lock reads start throwing
  // and when one completes again (STUDY_CHILD_PARENT_UNREAD / _READ), so a test can see the child's refused read. A
  // production child writes neither; carried to the child only when true, as `closeFailure` is (an older child refuses
  // a key it does not know).
  const { noteParents, lockDirectoryError } = testOptions;
  // #446 test seams: `codeVersion` is the version this service says instead of the one it computes (a service that is
  // "from another build"); the three files hold, until they exist, the guarded restart's stop at three places - before the
  // listener is closed (`restartHoldFile`), after it is closed and before the drill lock is let go (`releaseHoldFile`), and
  // before the lab is disposed (`disposeHoldFile`). Carried to the child only when set.
  const { codeVersion, restartHoldFile, releaseHoldFile, disposeHoldFile, lockFault } = testOptions;
  // `lockFault`: the first release of the drill lock the restart guard takes fails with EIO (a refusal's, or a commit's).
  if (lockFault !== undefined && lockFault !== true) throw new TypeError('invalid study test options');
  // `false`: a service that says no version at all, as one of an older build does.
  if (codeVersion !== undefined && codeVersion !== false && !(typeof codeVersion === 'string' && STUDY_CODE_VERSION.test(codeVersion))) throw new TypeError('invalid study test options');
  for (const file of [restartHoldFile, releaseHoldFile, disposeHoldFile]) {
    if (file !== undefined && (typeof file !== 'string' || !path.isAbsolute(file))) throw new TypeError('invalid study test options');
  }
  // #418 test seam (`lockDirectoryError`): the child's mkdir of the lock's temporary directory fails with this errno code,
  // as a training directory that refuses a new subdirectory makes it fail. The same failure on a platform whose private-path
  // check would refuse such a directory first (POSIX needs mode 0700); ENOSPC is a failure that is not a refused permission.
  // Carried to the child only when set.
  if (lockDirectoryError !== undefined && !['EPERM', 'EACCES', 'ENOSPC'].includes(lockDirectoryError)) throw new TypeError('invalid study test options');
  // #586 test seam (`settleReads`): a refusal of the child's own files (EPERM, EBUSY) is judged as Windows judges it, on a
  // system where it is no moment, so what a service does then can be tested there too. Nothing else changes. Carried to the
  // child only when set.
  const { settleReads } = testOptions;
  if (settleReads !== undefined && settleReads !== true) throw new TypeError('invalid study test options');
  // #613 test seam (`unwatchedWorkMs`): how long work under way keeps a service nobody asks anything of, in place of the product's
  // bound. Carried to the child only when set.
  const { unwatchedWorkMs } = testOptions;
  if (unwatchedWorkMs !== undefined && (!Number.isSafeInteger(unwatchedWorkMs) || unwatchedWorkMs < 1 || unwatchedWorkMs > UNWATCHED_WORK_MS)) throw new TypeError('invalid study test options');
  if (noteParents !== undefined && noteParents !== false && noteParents !== true) throw new TypeError('invalid study test options');
  // #577 test seam (`libraryDir`): the folder of the precomputed library, instead of the user's. Carried to the child only when set.
  const { libraryDir } = testOptions;
  if (libraryDir !== undefined && (typeof libraryDir !== 'string' || !path.isAbsolute(libraryDir))) throw new TypeError('invalid study test options');
  if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 100 || idleTimeoutMs > 600000
    || !Number.isSafeInteger(checkpointMs) || checkpointMs < 25 || checkpointMs > 1000
    || !Number.isSafeInteger(publishDelayMs) || publishDelayMs < 0 || publishDelayMs > 5000
    || (reclaimHoldFile !== undefined && (typeof reclaimHoldFile !== 'string' || !path.isAbsolute(reclaimHoldFile)))
    || (clearHoldFile !== undefined && (typeof clearHoldFile !== 'string' || !path.isAbsolute(clearHoldFile)))) throw new TypeError('invalid study lifetime');
  return { idleTimeoutMs, checkpointMs, ...(publishDelayMs && { publishDelayMs }), ...(reclaimHoldFile && { reclaimHoldFile }), ...(clearHoldFile && { clearHoldFile }),
    ...(closeFailure && { closeFailure }), ...(noteParents && { noteParents }), ...(lockDirectoryError && { lockDirectoryError }),
    ...(codeVersion !== undefined && { codeVersion }), ...(restartHoldFile && { restartHoldFile }), ...(releaseHoldFile && { releaseHoldFile }), ...(disposeHoldFile && { disposeHoldFile }), ...(lockFault && { lockFault }), ...(settleReads && { settleReads }), ...(unwatchedWorkMs && { unwatchedWorkMs }), ...(libraryDir && { libraryDir }) };
}

// #306: on Windows a name deleted while another process reads it stays pending — before libuv 1.49
// for as long as that reader holds it, after it for the instant before the remover closes its own
// handle — and every read of it answers EPERM: a lock or descriptor read, and the ACL listing and
// proof of the same path. That is a release or reclaim in progress, not a verdict. Every read-only
// step of a client call (ensure, attach, inspect, stop) goes through `readSettled`: a read failing
// only that way is read again, never anything that writes, spawns or signals. The first failure
// fixes a bound — PENDING_READ_WAIT_MS from then (the remover's own wait for that reader is
// DELETE_PENDING_WAIT_MS), never past the call's deadline or the platform budget in force — that no
// read starts after, and that each read again runs inside (its ACL proof included). A read still
// failing then is thrown as it always was: the last pending EPERM, also when the budget ran out
// during the read again (`budgetSpent` — the bound is a fraction of a millisecond away when the
// budget's whole milliseconds are gone). Any other failure of a read again is thrown at once.
// Nothing is decided from a failed read, so no pending name is taken for alive, dead or absent. The
// bound is a wait policy, not a promise that a release ends inside it.
// #319 F4: a lock's pid file refused for a second name while a reclaim's aside sits beside it is the
// same kind of moment, on every platform: read again under the same bound, then refused as before.
// #384: a Windows sharing violation (EBUSY: another program, an antivirus or backup tool, holds the file open without
// read sharing) is read again the same way: it says only that someone has the file open, nothing of the lock.
// #384, a stated boundary: while a #148 reclaim pins the pid file (two names), the read is refused for its link count
// and the reclaim's names are looked for in the directory listing. A listing that fails (EBUSY included) is not read
// again from here: its errno is dropped and, if a fresh stat still sees that multi-link file, the read fails at once
// with the stage that saw it (`read:<stage>:nlink`, no fsCode). Carrying the listing's errno as an fsCode would also
// make a stop's cleanup step (transientCleanupError) retry for its whole budget a step it tries once.
const PENDING_READ_WAIT_MS = 2 * DELETE_PENDING_WAIT_MS;
export function isPendingReadFailure(error, platform = process.platform) {
  if (error?.code !== 'STUDY_DESCRIPTOR_CORRUPT') return false;
  return error.reclaimPending === true || (platform === 'win32' && (error.fsCode === 'EPERM' || error.fsCode === 'EBUSY'));
}
export async function readSettled(read, deadline, { platform = process.platform } = {}) {
  let bound = null;
  let pending = null;
  for (;;) {
    let failure;
    try { return bound === null ? read() : withPlatformDeadline(bound, read); }
    catch (error) { failure = error; }
    if (!isPendingReadFailure(failure, platform)) throw pending && failure?.budgetSpent === true ? pending : failure;
    pending = failure;
    if (bound === null) {
      try { bound = Math.min(deadline, platformNow() + platformTimeout(PENDING_READ_WAIT_MS)); }
      catch { throw pending; }
    }
    if (platformNow() >= bound) throw pending;
    await sleep(Math.max(1, Math.min(25, bound - platformNow())));
    if (platformNow() >= bound) throw pending;
  }
}

async function ensureOwned(ctx, options, deadline, coldDeadline) {
  const config = optionsForChild(options);
  let owner, descriptor;
  try {
    ({ owner, descriptor } = await readSettled(() => ({ owner: readLock(ctx), descriptor: readDescriptor(ctx) }), deadline));
  } catch (error) {
    // #347 C: the lock's pid file has a second name and every such name is a reclaim whose reclaimer
    // is gone. Nothing can be read through it and waiting will not end it; only the service child
    // removes those names (a client never writes). Start one as for an absent owner, with the
    // descriptor checked as for one; the child checks the record against it once it can read it.
    if (error?.reclaimOrphaned !== true) throw error;
    owner = null;
    descriptor = await readSettled(() => readDescriptor(ctx), deadline);
  }
  const staleEvidence = descriptor.state === 'valid' ? lockEvidenceFor(descriptor.value, owner) : null;
  let spawnedChild = false, spawnedChildExited = false, spawnedChildStatus = null;
  const staleDescriptor = descriptor.state === 'valid' && descriptor.value.storeIdentity === ctx.storeIdentity
    && identityStatus(descriptor.value.pid, descriptor.value.startTime, staleEvidence) === 'dead' ? descriptor.value : undefined;
  if (owner?.status === 'alive') {
    extendPlatformDeadline(deadline);
    return waitForLiveService(ctx, owner, deadline);
  }
  if (!owner || owner.status === 'dead') {
    if (descriptor.state === 'corrupt') fail();
    if (descriptor.state === 'valid') {
      if (descriptor.value.storeIdentity !== ctx.storeIdentity
        || descriptorIdentityStatus(descriptor.value, owner) !== 'dead') fail();
      // A stated boundary (#388 (2)): a dead owner whose recorded identity (pid, start time) is not the dead
      // descriptor's (the lock a reclaiming child left, beside the descriptor of the owner it reclaimed from) is refused
      // here, and an `unknown` owner is polled to the deadline: the pair stays until it is removed by hand. Recovering
      // on its own would let a child overwrite a descriptor it does not own — a change to the lifetime lock's start
      // condition, not made here. The records are what is compared: two dead processes whose recorded pid and start
      // time match exactly are taken for one owner, and the start goes on — on POSIX (`utc-v1`) a start time is kept
      // to the second, so two such processes started in the same second match.
      if (owner && (owner.pid !== descriptor.value.pid || owner.startTime !== descriptor.value.startTime)) fail();
    }
    // A read like the first: on Windows it lists the lock and descriptor names again (#306 r1).
    await readSettled(() => assertContext(ctx), deadline);
    // Only the detached service child acquires/reclaims its lifetime lock. Clients
    // never remove a lock or send process signals, including failed startup paths.
    deadline = coldDeadline ?? platformNow() + COLD_START_MS;
    extendPlatformDeadline(deadline);
    const childLog = openChildLog();
    const child = spawn(process.execPath, [SELF, '--serve', ctx.root, JSON.stringify(config),
      ctx.storeIdentity, trainingIdentity(ctx)], childSpawnOptions({
      cwd: path.dirname(SELF), detached: true,
      stdio: childLog === undefined ? 'ignore' : ['ignore', 'ignore', childLog],
      // Existing owned locks use ps lstart in the caller's locale/timezone.
      // Preserve that identity format without inheriting game/provider secrets.
      env: childEnvironment(),
    }));
    if (childLog !== undefined) fs.closeSync(childLog);
    let spawnError = null;
    child.on('error', (error) => { spawnError = error; });
    child.once('exit', (status) => { spawnedChildExited = true; spawnedChildStatus = status; });
    spawnedChild = true;
    child.unref();
    options.onChild?.(child);
    await sleep(25);
    if (spawnError) fail();
  }
  while (platformNow() < deadline) {
    // The child this ensure started may be reclaiming a dead owner's lock right now (#306), or
    // clearing a dead reclaimer's name (#347 C) — until it has ended, that refusal is not final.
    // #418: whether the child's refusal was known before this read began, and whether the read itself was plain.
    const refusedBefore = spawnedChildExited && spawnedChildStatus === LOCK_PERMISSION_EXIT;
    let plainRead = true;
    try { owner = await readSettled(() => { assertContext(ctx); return readLockInSpawned(ctx); }, deadline); }
    catch (error) {
      // #437: the lock replaced between the two reads of one read is the child's reclaim or install in progress
      // (it has not ended while the deadline lasts, whatever the child does next): read again, use neither read.
      if (error?.lockReplaced === true && spawnedChild) { owner = null; plainRead = false; }
      else if (error?.reclaimOrphaned === true && spawnedChild && !spawnedChildExited) owner = null; // the child has not ended: no refusal is known yet
      else throw error;
    }
    if (owner?.status === 'alive') {
      deadline = Math.min(deadline, platformNow() + platformTimeout(WAIT_MS));
      extendPlatformDeadline(deadline);
      return waitForLiveService(ctx, owner, deadline, { staleDescriptor, staleEvidence });
    }
    // #418: the child this ensure started ended because the training directory refuses a new subdirectory, and a plain read
    // made after it ended found no lock at all: nothing will start, whatever the descriptor says. Said with its own code, at
    // once. A lock that is replaced, not yet proven or alive is another client's service coming up: read again as before.
    // `readLock` also answers `null` for a lock that vanished while it was read, which can be the lock another client's
    // service has just installed in its place (`vanishedPath`): the verdict asks the path itself once more, and that
    // question settles like every other read (a failure that is only transient on Windows is asked again, not a verdict).
    if (refusedBefore && plainRead && owner === null && await readSettled(() => lockAbsentInSpawned(ctx), deadline)) fail('STUDY_LOCK_PERMISSION_DENIED', 'the training directory refuses a new subdirectory (permission denied); give the permission back and open again — the recovery tool does not help');
    await sleep(Math.max(1, Math.min(50, deadline - platformNow())));
  }
  fail();
}

// #256 D6: attach `parentIdentity` to a study service that is already running, and only
// then. Nothing is started or created, and `inFlight` is neither joined nor set: the caller
// only needs to know, before it commits anything, whether a running service (perhaps one
// started by an older build) refuses this parent. Returns null when no owner holds the lock or
// it is dead — a later ensure starts or replaces one. An owner that is neither proven alive
// nor dead is waited on as long as a normal ensure would wait on it, and failing that fails
// here, before the commit, instead of after it.
async function attachExistingWithinBudget(storeDir, options) {
  const deadline = platformNow() + platformTimeout(WAIT_MS);
  let { ctx, owner } = await readSettled(() => readContextOwnership(storeDir), deadline);
  if (!ctx.trainingStat) return null;
  while (owner && owner.status !== 'alive' && owner.status !== 'dead') {
    if (platformNow() >= deadline) fail('STUDY_DESCRIPTOR_CORRUPT', `owner ${owner.status} pid=${owner.pid ?? 'none'}`);
    await sleep(Math.max(1, Math.min(50, deadline - platformNow())));
    owner = await readSettled(() => aclTransaction(ctx, () => { assertContext(ctx); return readLock(ctx); }), deadline);
  }
  if (owner?.status !== 'alive') return null;
  await readSettled(() => validateParent(ctx, options.parentIdentity), deadline);
  const value = await waitForLiveService(ctx, owner, deadline);
  await attachParent(ctx, value, options.parentIdentity, deadline);
  return publicHandle(value);
}

async function ensureStudyServiceWithinBudget(storeDir, options = {}) {
  if (options.existingOnly === true) return attachExistingWithinBudget(storeDir, options);
  // Every WAIT_MS deadline is capped by the budget in force, so a caller's
  // monotonic budget is consumed, never extended past by a fresh window.
  let deadline = platformNow() + platformTimeout(WAIT_MS);
  let coldDeadline;
  optionsForChild(options);
  // A 5s caller deadline is too small for the first ACL proof of a cold store.
  // Extend before context() so that proof uses COLD_START_MS, not the leftover.
  if (typeof storeDir === 'string' && storeDir && !storeDir.includes('\0')
    && !statOrNull(path.join(path.resolve(storeDir), '.training'))) {
    coldDeadline = platformNow() + COLD_START_MS;
    extendPlatformDeadline(coldDeadline);
  }
  let ctx = await readSettled(() => context(storeDir), deadline);
  if (!ctx.trainingStat) {
    // Safe root identity plus positively absent training metadata authorizes
    // cold directory creation. This does not authorize a raced-in live owner.
    if (coldDeadline === undefined) {
      coldDeadline = platformNow() + COLD_START_MS;
      extendPlatformDeadline(coldDeadline);
    }
    // A read like the first, before the store's training directory is created (#306 r2).
    await readSettled(() => assertContext(ctx), coldDeadline);
    const created = context(storeDir, { create: true });
    if (created.root !== ctx.root || !sameInode(created.rootStat, ctx.rootStat)) fail();
    ctx = created;
    deadline = Math.min(coldDeadline, platformNow() + platformTimeout(WAIT_MS));
    extendPlatformDeadline(deadline);
  }
  if (options.parentIdentity !== undefined) await readSettled(() => validateParent(ctx, options.parentIdentity), deadline);
  let pending = inFlight.get(ctx.storeIdentity);
  if (pending && options.replacing !== undefined) {
    // #446: the restart that just saw its service stop starts the replacement. An ensure that is already under way was
    // verifying that retired instance (another tab's open, `open` on the command line): it ends with an error, or with the
    // instance that is gone, and a replacement that joined it would end with it. Let it settle and start the next one.
    const settled = pending;
    while (inFlight.get(ctx.storeIdentity) === settled && platformNow() < deadline) await sleep(5);
    pending = inFlight.get(ctx.storeIdentity);
  }
  if (!pending) {
    pending = ensureOwned(ctx, options, deadline, coldDeadline);
    inFlight.set(ctx.storeIdentity, pending);
    pending.finally(() => { if (inFlight.get(ctx.storeIdentity) === pending) inFlight.delete(ctx.storeIdentity); }).catch(() => {});
  }
  let timer;
  const value = await Promise.race([pending, new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT'), { code: 'STUDY_DESCRIPTOR_CORRUPT' })), platformTimeout(COLD_START_MS));
  })]).finally(() => clearTimeout(timer));
  deadline = platformNow() + platformTimeout(WAIT_MS);
  // Revalidate the caller's own context after awaiting another concurrent ensure.
  const { current, owner } = await readSettled(() => aclTransaction(ctx, () => ({ current: readDescriptor(ctx), owner: readLock(ctx) })), deadline);
  const restored = current.state === 'valid' ? current.value
    : await waitForLiveService(ctx, owner, deadline, { expectedInstanceId: value.instanceId });
  if (JSON.stringify(restored) !== JSON.stringify(value) || !descriptorMatches(value, ctx, owner)) fail();
  if (options.parentIdentity !== undefined) await attachParent(ctx, value, options.parentIdentity, deadline);
  return publicHandle(value);
}
// Context creation and initial ownership reads stay one transaction. The
// client scope around ensure/inspect/stop is what survives the later awaits.
function readContextOwnership(storeDir) {
  if (typeof storeDir !== 'string' || !storeDir || storeDir.includes('\0')) fail();
  const root = path.resolve(storeDir);
  const initial = aclTransaction({ root, training: path.join(root, '.training') }, () => {
    const ctx = context(storeDir);
    // Alias/8.3 spellings do not match the canonical proof keys. Keep the
    // original second transaction for those paths, rather than doing every
    // canonical read as an individual proof fallback inside the alias scope.
    if (ctx.root !== root) return { ctx };
    return { ctx, descriptor: readDescriptor(ctx), owner: readLock(ctx) };
  });
  if (initial.ctx.root === root) return initial;
  const ctx = initial.ctx;
  return aclTransaction(ctx, () => ({ ctx, descriptor: readDescriptor(ctx), owner: readLock(ctx) }));
}
async function inspectStudyServiceWithinBudget(storeDir) {
  const deadline = platformNow() + platformTimeout(WAIT_MS);
  const { ctx, descriptor, owner } = await readSettled(() => readContextOwnership(storeDir), deadline);
  // A service runs only while its lock proves it alive. No descriptor and no owner, or one proved
  // dead (a service that died before releasing its lock, #265 A), is a stopped service; the next
  // ensure reclaims that lock. An owner that cannot be identified still fails closed.
  if ((!owner || owner.status === 'dead') && descriptor.state === 'missing') return { status: 'stopped' };
  if (owner?.status === 'dead' && descriptor.state === 'valid'
    && owner.pid === descriptor.value.pid && owner.startTime === descriptor.value.startTime
    && descriptor.value.storeIdentity === ctx.storeIdentity) return { status: 'stopped' };
  const value = await waitForLiveService(ctx, owner, deadline);
  return { status: 'running', ...publicHandle(value) };
}
async function stopStudyServiceWithinBudget(storeDir, { expectedInstanceId, guard } = {}) {
  let deadline = platformNow() + platformTimeout(WAIT_MS);
  if (!UUID.test(expectedInstanceId)) fail('STUDY_IDENTITY_MISMATCH');
  if (guard !== undefined && guard !== 'unless-open-run' && guard !== 'confirmed') throw new TypeError('invalid study stop guard');
  const { ctx, descriptor, owner } = await readSettled(() => readContextOwnership(storeDir), deadline);
  if ((!owner || owner.status === 'dead') && descriptor.state === 'missing') return { stopped: true, alreadyStopped: true };
  if (descriptor.state === 'valid' && descriptor.value.instanceId === expectedInstanceId
    && descriptor.value.storeIdentity === ctx.storeIdentity && owner?.status === 'dead'
    && owner.pid === descriptor.value.pid && owner.startTime === descriptor.value.startTime) {
    return { stopped: true, alreadyStopped: true };
  }
  const value = await waitForLiveService(ctx, owner, deadline, { expectedInstanceId });
  let response;
  try { response = await httpJson(value, '/internal/shutdown', { control: true, body: { expectedInstanceId, ...(guard === undefined ? {} : { guard }) }, deadline }); }
  catch { fail(); }
  // #446: what a guarded stop's refusal says reaches the caller with its own code: an open run (known, or not ruled out), a
  // service that is not the one asked about, a refusal whose drill lock could not be let go. Nothing is stopped by any of them.
  if (guard !== undefined) {
    const code = response.body?.code;
    if (response.status === 409 && code === 'OPEN_RUN') fail('OPEN_RUN', undefined, undefined, { measuredRunOpen: response.body.measuredRunOpen === true ? true : null });
    if (response.status === 409 && code === 'STUDY_IDENTITY_MISMATCH') fail('STUDY_IDENTITY_MISMATCH');
    if (response.status === 500 && code === 'STUDY_RESTART_RELEASE_FAILED') fail('STUDY_RESTART_RELEASE_FAILED');
  }
  if (response.status !== 200 || response.body.ok !== true) fail();
  // #446: a guarded stop that was acknowledged has committed: the service closes its listener, lets its disposal run for at
  // most GUARDED_DISPOSE_MS, then cleans its descriptor and lock. Waiting for that is its own budget, not what a slow
  // verification left of the first one: a client that gave up at the end of the first would leave the app without a
  // replacement for a service that is going away.
  if (guard !== undefined) { deadline = Math.max(deadline, platformNow() + GUARDED_COMPLETE_MS); extendPlatformDeadline(deadline); }
  // #211: while the service pid still runs, the stop cannot have completed and no
  // replacement can exist, so a kill(0) probe is enough to keep waiting. The full ACL and
  // identity check (a PowerShell spawn each on Windows) runs once the pid is gone, at least
  // once a second so a reused pid can never stall the wait, and on every poll of the last
  // second so a finished stop is never reported as a timeout.
  let lastFullCheck = -Infinity;
  while (platformNow() < deadline) {
    if (pidRunning(value.pid) && platformNow() - lastFullCheck < 1000 && deadline - platformNow() > 1000) {
      await sleep(Math.max(1, Math.min(25, deadline - platformNow())));
      continue;
    }
    let observed;
    try {
      observed = aclTransaction(ctx, () => {
        assertContext(ctx);
        return { current: readDescriptor(ctx), lock: readLock(ctx) };
      });
    } catch (error) {
      // The service deletes its descriptor and lock while it stops. On Windows a file deleted
      // while any handle (ours included) is open stays "delete pending": reading it fails as a
      // corrupt file (EPERM), not a missing one. That clears on the next poll, so it is not a
      // verdict; a file that stays unreadable still fails at the deadline below.
      if (error?.code !== 'STUDY_DESCRIPTOR_CORRUPT') throw error;
      lastFullCheck = platformNow();
      await sleep(Math.max(1, Math.min(25, deadline - platformNow())));
      continue;
    }
    const { current, lock } = observed;
    // Judge the service's pid with the evidence of the lock record observed when the stop began
    // (#256). A service that died before it could release its lock leaves that lock dead, not
    // gone (#265 A); it is stopped all the same, and the next ensure reclaims the lock.
    if (current.state === 'missing' && (!lock || lock.status === 'dead') && descriptorIdentityStatus(value, owner) === 'dead') {
      return { stopped: true, alreadyStopped: false };
    }
    // A replacement belongs to the next caller; it is never ours to stop.
    if (current.state === 'valid' && current.value.instanceId !== expectedInstanceId) fail('STUDY_IDENTITY_MISMATCH');
    lastFullCheck = platformNow();
    await sleep(Math.max(1, Math.min(25, deadline - platformNow())));
  }
  fail();
}

const CHILD_ENV_KEYS = ['PATH','SystemRoot','WINDIR','TEMP','TMP','LANG','LC_ALL','LC_TIME','TZ'];
export function childEnvironment(env = process.env) {
  const keys = env.AI_HOLDEM_PLATFORM_DIAGNOSTICS !== undefined
    ? [...CHILD_ENV_KEYS, 'AI_HOLDEM_PLATFORM_DIAGNOSTICS']
    : CHILD_ENV_KEYS;
  return Object.fromEntries(keys.filter((key) => env[key] !== undefined).map((key) => [key, env[key]]));
}
function openChildLog() {
  const dir = process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS;
  if (!dir) return undefined;
  try { return fs.openSync(path.join(dir, 'study-children.log'), 'a'); }
  catch { return undefined; }
}
export function transportDetail(error) {
  const cause = error?.cause?.code ?? error?.cause?.name ?? 'none';
  return `health transport ${error?.name ?? ''} ${error?.code ?? ''} ${String(error?.message ?? '').slice(0, 120)} cause=${cause}`;
}
function withClientPhase(label, fn) {
  setProofPhase(label);
  const done = () => setProofPhase(null);
  try {
    const result = fn();
    if (result && typeof result.then === 'function') return Promise.resolve(result).finally(done);
    done();
    return result;
  } catch (error) {
    done();
    throw error;
  }
}
function withClientDeadline(fn) {
  return withPlatformDeadline(platformNow() + platformTimeout(WAIT_MS), () => withClientAclScope(fn));
}

export function ensureStudyService(storeDir, options = {}) {
  // platformTimeout caps the client's own budget by whatever a caller's budget
  // has left, so an outer monotonic deadline is honoured rather than replaced.
  // POSIX hid this: its WAIT_MS happened to equal the budget the contract test
  // hands in, and the 60s Windows budget overran that test by 55s.
  return withClientPhase('ensure', () => withClientDeadline(() => ensureStudyServiceWithinBudget(storeDir, options)));
}
export function inspectStudyService(storeDir) {
  return withClientPhase('inspect', () => withClientDeadline(() => inspectStudyServiceWithinBudget(storeDir)));
}
export function stopStudyService(storeDir, options = {}) {
  return withClientPhase('stop', () => withClientDeadline(() => stopStudyServiceWithinBudget(storeDir, options)));
}

// The checkpoint, the check before every authorized, same-origin API or internal request (a static page such as lab.html is
// served without it; an unauthorized request is answered 401 before it) and the lab's proof read the service's own lifetime
// lock here. The check before a request is the synchronous proof that the service still holds its lock (#256, #347 rely on
// it, right before a lab request in particular), and nothing is answered without it. A read refused for a moment (a Windows
// sharing violation or a name pending deletion) says nothing about the lock: it is made again for about four seconds, while
// requests wait and the lab is told LOCKED (#586, tools/study-self-check.js). Anything else, and a refusal that lasts,
// stops the service (STUDY_CHILD_STOPPED checkpoint/request …): the request in progress fails and what lived only in memory
// (a solve under way, edited ranges) is lost; while the holder keeps the file, an ensure right after can fail too.
// Stated boundaries: the reads at the service's start, its first publish and an attach's reads of the parent are made once.
function assertOwnLock(ctx, own) {
  const current = readLock(ctx);
  if (current?.status !== 'alive' || current.pid !== own.pid || current.startTime !== own.startTime
    || current.exact?.dev !== own.dev || current.exact?.ino !== own.ino) {
    // Four different losses reach this guard and the caller cannot tell them
    // apart. Name the one that happened; the status word carries the rest,
    // since 'unknown' is a probe that could not run and 'dead' is one that ran
    // and disagreed.
    fail('STUDY_DESCRIPTOR_CORRUPT', current
      ? `own lock status=${current.status} pid=${current.pid}/${own.pid}`
        + ` start=${current.startTime}/${own.startTime}`
        + ` dev=${current.exact?.dev}/${own.dev} ino=${current.exact?.ino}/${own.ino}`
      : 'own lock absent');
  }
  return current;
}
function publish(ctx, own, value) {
  if (process.platform === 'win32' && !inTransaction) return aclTransaction(ctx, () => publish(ctx, own, value));
  assertOwnLock(ctx, own);
  const file = path.join(ctx.training, DESCRIPTOR);
  const before = readPrivate(ctx, file, MAX_DESCRIPTOR, { allowOversized: true });
  // (A new file's ACL is proved here, live. A proof that could not look at the file keeps its errno, #586.)
  const assertSafe = (stat) => { const refusal = unsafeFile(stat, true, file); if (refusal) failFs({ code: proofErrno(refusal) }); };
  let fd;
  try {
    assertOwnLock(ctx, own);
    fd = fs.openSync(file, fs.constants.O_WRONLY | NOFOLLOW | NONBLOCK
      | (before ? 0 : fs.constants.O_CREAT | fs.constants.O_EXCL), 0o600);
    const opened = fstatExact(fd);
    assertSafe(opened);
    if (before && !sameInode(before.stat, opened)) fail();
    assertContext(ctx);
    if (!sameInode(opened, statOrNull(file))) fail();
    const bytes = Buffer.from(JSON.stringify(value));
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, bytes); fs.fsyncSync(fd);
    assertContext(ctx);
    if (!sameInode(opened, statOrNull(file))) fail();
    assertSafe(fs.fstatSync(fd));
    rememberProved(file);
    markAclDirty();
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
// #347 C: the service child's half of clearing a dead reclaimer's names. The lock directory's boundary
// (owner, mode, Windows ACL) is validated before anything is removed and checked again after; the
// engine re-checks that the path still names that directory before every removal.
function clearDeadReclaims(ctx) {
  if (process.platform === 'win32' && !inTransaction) return aclTransaction(ctx, () => clearDeadReclaims(ctx));
  assertContext(ctx);
  const dir = path.join(ctx.training, LOCK);
  const checked = directory(dir);
  const swept = sweepDeadReclaimAsides(dir, checked);
  markAclDirty();
  if (swept.replaced) fail('STUDY_DESCRIPTOR_CORRUPT', 'reclaim:replaced');
  if (!swept.removedDir && !sameInode(directory(dir), checked)) fail();
}
// #347 C: what an ensure checks before it starts this child (ensureOwned), checked here again with
// the lock as this child reads it — the client could not read it through a dead reclaimer's name.
// Only a state the client itself refuses is refused, so a child its client vetted is not affected.
function assertAcquirable(ctx, lock, descriptor) {
  if (lock && lock.status !== 'alive' && lock.status !== 'dead') fail('STUDY_DESCRIPTOR_CORRUPT', `owner ${lock.status}`);
  if (descriptor.state === 'corrupt') fail('STUDY_DESCRIPTOR_CORRUPT', 'descriptor corrupt');
  if (descriptor.state !== 'valid') return;
  if (descriptor.value.storeIdentity !== ctx.storeIdentity) fail('STUDY_DESCRIPTOR_CORRUPT', 'descriptor-store-mismatch');
  if (lock) {
    if (descriptor.value.pid !== lock.pid || descriptor.value.startTime !== lock.startTime) fail('STUDY_DESCRIPTOR_CORRUPT', 'owner-descriptor-mismatch');
  } else if (descriptorIdentityStatus(descriptor.value, null) !== 'dead') fail('STUDY_DESCRIPTOR_CORRUPT', 'descriptor owner not dead');
}
// The reclaimHoldFile seam: bounded, so a test that died leaves no child waiting for ever.
// #446 test seam: wait, without stopping the event loop, until `file` exists (nothing when there is none to wait for).
async function holdUntilFileAsync(file) {
  if (!file) return;
  while (!fs.existsSync(file)) await sleep(20);
}
function holdUntilFile(file) {
  const end = Date.now() + 60_000;
  while (!fs.existsSync(file) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
}
// #384: one checkpoint's look at the registered parents — true when one of them is proved alive. A read that throws (a
// sharing violation, a name pending deletion, any failure) observes nothing: the registration stays, though it does
// not count as alive this time. #388 (1): so does a completed read of the registration's own lock — the same directory,
// pid file, pid, start time and evidence line (`sameRecord`) — that cannot prove its owner (`unknown`: a start time that cannot be looked up, or moved
// with the clock) — handled as a read that threw, notes included. What any other completed read returns is judged as
// before: the same live lock counts; no lock, a dead owner, another lock, or an unproven read of anything but that lock
// ends the registration — a directory without its pid file (a release or reclaim between its unlink and rmdir) or with
// another record no longer holds the registered lock, and a lock installed there later is not counted under it however
// its identities compare. A kept registration never counts alive, so the idle rule is unchanged; one whose lock stays
// unproven (a dead parent's record without evidence whose pid was given out again) stays registered, uncounted and read
// again at every checkpoint (each registration reads its own), until a read ends it or the service stops. A later read
// that compares alive counts it, as the live branch counts any read that compares alive: a false comparison (a dead
// parent's pid given out again whose start time comes to read the same, the evidence not readable here) costs service
// lifetime while it lasts — the same reading counted on main had it come first — and never an ownership, which the
// engine judges on its own. `unread` (a WeakSet of registration entries) and
// `note(kind, key, parent, error)` say once when an entry's reads start throwing or stay unproven ('unread') and once
// when one completes again ('read'); a note that throws changes nothing decided here.
// Stated boundaries, unchanged: a directory check that failed and then found the path gone or replaced (`null`) ends
// the registration. (Two directory checks that both completed and disagree throw: the registration stays.) And the ACL
// transaction around the checkpoint proves the parent's loop.lock.d and pid as candidates too: a parent that lets its
// lock go while its pid file is left pending deletion (a remover without POSIX delete — Node 20, or a file system that
// refuses it) makes that proof answer EPERM. The service lives through it for as long as it does through a refusal of its
// own files (#586), and stops when it lasts — fixing that means splitting the service's own-lock proof from its watch of
// parents (a lifetime lock change).
// The registered lock's stored record: the same directory, pid file, pid and start time, and the same evidence line
// (#256; none on a three-line record). A record is never rewritten, so a read of that record gives the same line; a
// record with another line beside identities that all compare equal (inode numbers and a pid given out again, a start
// time to the same second; or the same process writing its record again once its evidence could be read) is another
// stored record, and the registration ends. A record equal in every stored field is not told apart from it — the same
// process holding the same names again, inode numbers given out again, is counted under the registration keyed to that
// process, as a live read always was; what a read of such a record proves is the identity verdict's (see
// `checkParents`).
const sameRecord = (a, b) => sameLock(a, b) && (a?.evidence ?? null) === (b?.evidence ?? null);
export function checkParents(parents, read, { unread = null, note = null } = {}) {
  const tell = (...args) => { try { note?.(...args); } catch { /* a note only */ } };
  let liveParent = false;
  for (const [key, parent] of parents) {
    let current;
    try { current = read(parent); } catch (error) {
      if (unread && !unread.has(parent)) { unread.add(parent); tell('unread', key, parent, error); }
      continue;
    }
    if (current?.status === 'unknown' && sameRecord(parent, current)) {
      if (unread && !unread.has(parent)) { unread.add(parent); tell('unread', key, parent, { code: 'unknown' }); }
      continue;
    }
    if (unread?.has(parent)) { unread.delete(parent); tell('read', key, parent); }
    if (current?.status === 'alive' && sameRecord(parent, current)) liveParent = true;
    else parents.delete(key);
  }
  return liveParent;
}

// #384, a stated boundary: the reads a new child makes as it starts — the descriptor and lock before taking the lock,
// the start proof, the read again after clearing dead reclaimers' names, and its own lock in the first publish — are
// not read again on a Windows sharing violation (a scanner or indexer that opens a new file at once). The start then
// fails (STUDY_CHILD_FAILED, or STUDY_CHILD_STOPPED startup and then STUDY_CHILD_FAILED after the lock is taken). The
// client's ensure polls on as main's does: toward its cold start deadline while its reads keep returning an absent or
// dead owner; into waitForLiveService once it observes the child alive; and a poll that fails follows that failure's
// own error and retry rules. Reading them again needs every read-only start step retried,
// a decision on which reads inside the publish may start over before its first change, and the synchronous ownership
// check right before each write kept — more than #384's judgement. A child that took a dead owner's lock and then
// cannot read its own lock in the first publish nor at its stop's cleanup leaves its lock beside the dead owner's
// descriptor (as a child ended without cleanup always did); the next ensure may refuse that pair.
async function runService(storeDir, config, expectedStore, expectedTraining) {
  setProofPhase('runService');
  let ctx;
  try {
    ctx = context(storeDir);
    if (!ctx.trainingStat || ctx.storeIdentity !== expectedStore || trainingIdentity(ctx) !== expectedTraining) fail();
    // Validate private boundaries before owned-lock primitives.
    const descriptor = readDescriptor(ctx);
    let lock;
    try { lock = readLock(ctx); }
    catch (error) {
      // #347 C: only this child clears a dead reclaimer's name, in the directory just validated, and
      // reads the lock again — a pid file that still has a second name is refused as before.
      if (error?.reclaimOrphaned !== true) throw error;
      if (config.clearHoldFile) { fs.writeFileSync(`${config.clearHoldFile}.${process.pid}.reached`, ''); holdUntilFile(config.clearHoldFile); }
      clearDeadReclaims(ctx);
      lock = readLock(ctx);
    }
    assertAcquirable(ctx, lock, descriptor);
  } finally { setProofPhase(null); }
  // runService is child-only; do not change the caller umask or existing modes.
  process.umask(0o077);
  let own;
  const realMkdir = fs.mkdirSync;
  if (config.lockDirectoryError) {
    fs.mkdirSync = (target, ...rest) => {
      if (path.basename(String(target)).startsWith(LOCK)) throw Object.assign(new Error(`${config.lockDirectoryError}: permission denied, mkdir`), { code: config.lockDirectoryError, syscall: 'mkdir' });
      return realMkdir.call(fs, target, ...rest);
    };
  }
  try {
    own = acquireOwnedLock(ctx.training, LOCK, config.reclaimHoldFile ? {
      hooks: { afterLink() { holdUntilFile(config.reclaimHoldFile); } },
    } : undefined);
  } catch (error) {
    // #418: the cause is named; every other failure to take the lock is raised as it was.
    if (lockPermissionDenied(error)) fail('STUDY_LOCK_PERMISSION_DENIED', `fs=${error.code}`, error.code);
    throw error;
  } finally { fs.mkdirSync = realMkdir; }
  let server, value, stopping = false, instanceId;
  // #446: set at the moment a restart can no longer be refused (the guarded shutdown's commit, or a confirmed one); never cleared.
  let restartCommitted = false;
  // The version of the code this process loaded, computed once now and said in the health answer from here on.
  const codeVersion = config.codeVersion === false ? null : (config.codeVersion ?? studyCodeVersion());
  // The precomputed library (#577), with what the code of this process looked like as it was noted, now.
  const labLibrary = serviceLibrary({ storeDir: ctx.root, dir: config.libraryDir });
  const parents = new Map();
  // #384: the lines the test option `noteParents` asks for; none without it.
  const parentNotes = config.noteParents ? {
    unread: new WeakSet(),
    note: (kind, key, parent, error) => writeStderr(kind === 'unread'
      ? `STUDY_CHILD_PARENT_UNREAD pid=${process.pid} parent=${parent.pid} code=${typeof error?.code === 'string' ? error.code : 'none'} fs=${typeof error?.fsCode === 'string' ? error.fsCode : 'none'}\n`
      : `STUDY_CHILD_PARENT_READ pid=${process.pid} parent=${parent.pid}\n`),
  } : {};
  const idle = createIdleRule({ idleMs: config.idleTimeoutMs, workMs: config.unwatchedWorkMs });
  let hadLiveParent = false;
  // A service that ends on its own is invisible to its client, which can only
  // report that the lock stopped being alive. Say why, on the same stderr the
  // startup failure uses: discarded in production, read by a piped caller.
  const stop = async (reason = 'requested', { guarded = false, onListenerClosed } = {}) => {
    if (stopping) return; stopping = true; check.end();
    // A guarded restart closes the listener first and the lab's disposal can outlast it: nothing the process holds open then
    // keeps it up, and it must not end before its descriptor and lock are cleaned.
    const keepAlive = guarded ? setInterval(() => {}, 1000) : null;
    // Set where the `finally` below can read it (a `let` inside the `try` is not in scope there).
    let disposalLeft = false;
    try {
    try { process.stderr.write(`STUDY_CHILD_STOPPED ${reason} pid=${own.pid} instance=${instanceId ?? 'none'}\n`); } catch { /* closed stdio */ }
    if (guarded) {
      // The listener, then (and only then) the drill lock the guarded shutdown took: a start in another process meets a
      // service that no longer answers. A listener whose close is not confirmed leaves the lock held - the process ends, and
      // a lock whose owner is gone is taken over by the next user.
      try {
        await holdUntilFileAsync(config.restartHoldFile);
        await server.closeListener();
        await holdUntilFileAsync(config.releaseHoldFile);
        onListenerClosed?.();
      } catch (error) {
        try { process.stderr.write(`STUDY_CHILD_CLOSE ${error?.code ?? error?.name ?? 'unknown'} pid=${own.pid} listener\n`); } catch { /* closed stdio */ }
      }
    }
    // The listener is closed either way; a solver child of the lab that could not be confirmed gone does not outlive
    // this process (tools/lab-solver-watch.js) and does not hold it. Say so and go on: the descriptor and the lock must
    // not be left behind for that.
    try {
      if (guarded && server) {
        const disposal = Promise.resolve(server.close());
        disposal.catch(() => {});
        let bound;
        let outlasted;
        try { outlasted = await Promise.race([disposal.then(() => false), new Promise((resolve) => { bound = setTimeout(() => resolve(true), GUARDED_DISPOSE_MS); })]); }
        finally { clearTimeout(bound); }
        if (outlasted) { disposalLeft = true; try { process.stderr.write(`STUDY_CHILD_CLOSE disposal-outlasted pid=${own.pid}\n`); } catch { /* closed stdio */ } }
        else await disposal;
      } else await server?.close();
    } catch (error) {
      try { process.stderr.write(`STUDY_CHILD_CLOSE ${error?.code ?? error?.name ?? 'unknown'} pid=${own.pid}\n`); } catch { /* closed stdio */ }
    }
    const cleanupDeadline = platformNow() + STOP_CLEANUP_MS;
    // Unsafe/foreign descriptor stays untouched; HTTP still closes.
    await runCleanupStep('descriptor', () => {
      assertOwnLock(ctx, own);
      const descriptor = readDescriptor(ctx);
      if (value && descriptor.state === 'valid' && JSON.stringify(descriptor.value) === JSON.stringify(value)) {
        assertOwnLock(ctx, own);
        const file = path.join(ctx.training, DESCRIPTOR);
        if (!sameInode(statOrNull(file), descriptor.stat)) fail();
        fs.unlinkSync(file);
        markAclDirty();
      }
    }, { deadline: cleanupDeadline });
    // Never traverse a replaced owner boundary.
    await runCleanupStep('release', () => {
      assertOwnLock(ctx, own);
      // The wait for a held pid file comes out of the same deadline.
      releaseOwnedLock(own, { waitMs: cleanupDeadline - platformNow() });
      markAclDirty();
    }, { deadline: cleanupDeadline });
    // A release can still give up on a holder that outlived its bound; say so, it is otherwise silent.
    try {
      if (sameInode(exactInode(path.join(ctx.training, LOCK)), own)) process.stderr.write('STUDY_CHILD_CLEANUP_LEFT lock\n');
    } catch { /* unreadable now: nothing more to report */ }
    } finally {
      if (keepAlive) clearInterval(keepAlive);
      // The metadata is cleaned: what still holds the loop is the disposal that outlasted its bound, so the process ends here.
      if (disposalLeft) process.exit(0);
    }
  };
  // Whether a refusal of the service's own files is one that ends when another program lets them go (#586).
  const momentsOf = config.settleReads ? 'win32' : process.platform;
  // Its look at its own lock and descriptor, at a checkpoint, before a request and as the lab's proof (tools/study-self-check.js).
  // Each look is one synchronous proof phase.
  const check = createSelfCheck({
    look() {
      setProofPhase('beforeRequest');
      try { aclTransaction(ctx, () => { assertOwnLock(ctx, own); readDescriptor(ctx); }); }
      finally { setProofPhase(null); }
    },
    checkpoint({ waiting }) {
      let due = false;
      setProofPhase('checkpoint');
      try {
        aclTransaction(ctx, () => {
          assertOwnLock(ctx, own);
          const descriptor = readDescriptor(ctx);
          if (descriptor.state !== 'valid' || JSON.stringify(descriptor.value) !== JSON.stringify(value)) {
            // The open and the write of the descriptor throw the system's own error: here alone it is told like a read's.
            try { publish(ctx, own, value); }
            catch (error) { if (momentsOf === 'win32' && ['EPERM', 'EBUSY'].includes(error?.code)) failFs(error); throw error; }
          }
          const liveParent = checkParents(parents, () => readLock(ctx, true), parentNotes);
          // (A bundle of the library that is being solved is a use of the service, though nobody asks it anything. It takes hours: the bound
          // on work nobody watches would cut it short. What it waits for a game is bounded by the library itself.)
          if (server.libraryNeeded()) idle.asked();
          due = idle.due({ parent: liveParent || hadLiveParent, working: server.working() });
          hadLiveParent = liveParent;
        });
      } finally { setProofPhase(null); }
      // (Requests that waited for this very checkpoint are answered first: the next one may find the service idle.)
      if (!waiting && due) void stop('idle');
    },
    momentary: (error) => isMomentaryRefusal(error, momentsOf),
    failed(who, error) { void stop(`${who} ${error?.code ?? error?.name ?? 'unknown'} ${String(error?.stack ?? '').split('\n').slice(0, 3).join(' / ')}`); },
    confirm() {
      // A committed restart says so (also while its stop is under way); any other stop is the refusal it always was.
      if (restartCommitted) throw Object.assign(new Error('STUDY_RESTARTING'), { code: 'STUDY_RESTARTING' });
      if (stopping) fail();
    },
    stopping: () => stopping,
    delay: (took) => nextCheckpointDelay(config.checkpointMs, took ?? 0),
  });
  try {
    const drillToken = randomBytes(32).toString('hex'), controlToken = randomBytes(32).toString('hex');
    instanceId = randomUUID();
    const health = { pid: own.pid, startTime: own.startTime, instanceId, storeIdentity: ctx.storeIdentity };
    server = await startDrillServer({ storeDir: ctx.root, token: drillToken, health, codeVersion: codeVersion ?? undefined, labLibrary,
      startGuard() { if (restartCommitted) throw Object.assign(new Error('STUDY_RESTARTING'), { code: 'STUDY_RESTARTING' }); },
      beforeRequest: () => check.admit(),
      proof: () => { check.proveNow(); },
      onActivity() { idle.asked(); },
      parentRegistry: { controlToken,
        // A stated boundary (#388 (1)): an attach whose body arrives after a stop began (past `beforeRequest`, while
        // the stop waits on the lab's cleanup) is still registered and answered 200; the service stops moments later.
        // When that attach is the one whose URL the game's relay keeps (its ensure after the commit), the table keeps
        // linking to the stopped service; the lobby's study button (POST /api/study, a fresh ensure) starts a new one.
        // An attach before the commit only registers: its handle is discarded, and the relay's own ensure decides the
        // URL. Refusing it here would fail that game's boot instead.
        attach(identity) {
          const parent = validateParent(ctx, identity);
          parents.set(`${parent.pid}:${parent.startTime}`, parent); idle.asked(); hadLiveParent = true;
        },
        async shutdown({ expectedInstanceId, guard }) {
          if (expectedInstanceId !== instanceId) fail('STUDY_IDENTITY_MISMATCH');
          if (guard === undefined) return () => { void stop('shutdown requested'); };
          // #446: a restart the user asked for. `confirmed` is the user's go-ahead with a measured run open, so nothing is
          // judged: the commit and the stop are the same as for the other.
          if (guard === 'confirmed') { restartCommitted = true; return () => { void stop('restart confirmed', { guarded: true }); }; }
          // `unless-open-run`: judged, committed and (until the listener is closed) held under the drill lock - see
          // `restartGuard`. A refusal changes nothing about this service.
          let decide;
          const decided = new Promise((resolve) => { decide = resolve; });
          let listenerClosed;
          const closed = new Promise((resolve) => { listenerClosed = resolve; });
          let faulted = false;
          const lockHooks = config.lockFault ? { unlinkPid(file) {
            if (!faulted) { faulted = true; throw Object.assign(new Error('EIO: injected'), { code: 'EIO', syscall: 'unlink' }); }
            fs.unlinkSync(file);
          } } : undefined;
          void restartGuard(ctx.root, { lockHooks, commit() { restartCommitted = true; decide({}); return closed; } })
            .then(() => decide({}), (error) => decide({ error }));
          const { error } = await decided;
          if (error) {
            if (error.code === 'STUDY_RESTART_RELEASE_FAILED') throw error;
            // A run that is open, a state that cannot be proven and a lock that cannot be had are one answer to the user:
            // do not restart without asking; `true` only for the run that is known to be open.
            throw Object.assign(new Error('OPEN_RUN'), { code: 'OPEN_RUN', measuredRunOpen: error.code === 'GRID_LOCKED' ? true : null });
          }
          return () => { void stop('restart requested', { guarded: true, onListenerClosed: listenerClosed }); };
        },
      },
    });
    if (config.disposeHoldFile) {
      const close = server.close;
      server.close = async () => { await holdUntilFileAsync(config.disposeHoldFile); return close(); };
    }
    if (config.closeFailure) {
      const close = server.close;
      server.close = async () => { await close(); throw Object.assign(new Error('the closeFailure test seam'), { code: 'LAB_FAILED' }); };
    }
    health.port = server.port;
    value = { schemaVersion: 1, ...health, drillToken, controlToken };
    if (config.publishDelayMs) { await sleep(config.publishDelayMs); if (stopping) return; }
    publish(ctx, own, value);
    check.start();
    process.once('SIGTERM', () => { void stop('SIGTERM'); });
    process.once('SIGINT', () => { void stop('SIGINT'); });
  } catch (error) { await stop(`startup ${error?.code ?? error?.name ?? 'unknown'}`); throw error; }
}
// `open <store>` and `stop <store>` are what the documents tell a person to run (#417): the store is one argument of this
// process, so no shell sits between the user's quoting and it. `npm run study` hands its arguments to `sh -c` unquoted,
// which reads a glob character in a store path (`store[12]`) as a pattern and opens or stops another store.
// Same calls and same one-shot exit as the package scripts; a failure prints the error's code and detail on stderr.
// #446: one line for a person who opens a study service whose code is not the code on disk now - on stderr, so what a script
// reads from stdout (the URL) and the exit status are what they were. Nothing for a service that is current or says no version.
export function studyRestartNotice(handle, store, root) {
  if (studyVersionState(handle?.serviceCodeVersion, root) !== 'stale') return null;
  return `study-service restart-needed: the running study service loaded code that differs from the code on disk now; `
    + `stop it with: node tools/study-service.js stop ${shellQuote(store)} and open it again`;
}
async function runStudyCommand(verb, store) {
  if (verb === 'open') {
    const handle = await ensureStudyService(store);
    fs.writeSync(1, `${handle.studyUrl}\n`);
    const notice = studyRestartNotice(handle, store);
    // Advisory only: a stderr that cannot be written never changes the exit status or the URL printed above.
    if (notice) { try { fs.writeSync(2, `${notice}\n`); } catch { /* closed stderr */ } }
  } else {
    const handle = await inspectStudyService(store);
    if (handle.status === 'running') await stopStudyService(store, { expectedInstanceId: handle.instanceId });
    fs.writeSync(1, '학습 서비스를 정지했습니다.\n');
  }
}
const direct = process.argv[1] && path.resolve(process.argv[1]) === SELF;
if (direct && (process.argv[2] === 'open' || process.argv[2] === 'stop')) {
  let status = 0;
  try {
    if (process.argv.length !== 4 || !path.isAbsolute(process.argv[3])) throw new Error(`usage: node tools/study-service.js ${process.argv[2]} '/absolute/store'`);
    await runStudyCommand(process.argv[2], process.argv[3]);
  } catch (error) {
    status = 1;
    try { fs.writeSync(2, `${error?.message ?? error}\n`); } catch { /* A closed stderr never changes the exit status. */ }
  }
  process.exit(status);
} else if (direct) {
  try {
    if (process.argv[2] !== '--serve' || process.argv.length !== 7) fail();
    const config = JSON.parse(process.argv[4]);
    optionsForChild({ testOptions: config });
    await runService(process.argv[3], config, process.argv[5], process.argv[6]);
  } catch (error) {
    // Production stdio is 'ignore', so this write lands on the null device and
    // costs nothing. A caller that pipes this child is otherwise unable to tell
    // a failed cold start from a slow one: it only ever sees its own timeout.
    try { process.stderr.write(`STUDY_CHILD_FAILED ${error?.code ?? error?.name ?? 'unknown'} pid=${process.pid} instance=none\n${error?.stack ?? ''}\n`); }
    catch { /* A closed or full stdio never changes the exit status. */ }
    process.exitCode = error?.code === 'STUDY_LOCK_PERMISSION_DENIED' ? LOCK_PERMISSION_EXIT : 1;
  }
}
