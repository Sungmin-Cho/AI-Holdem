import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cacheSelfOnWin32, identityTimeoutMs, processStartTime, win32ProcessStartTime, validWin32StartTime } from './process-identity.js';

export { processStartTime } from './process-identity.js';

const MUTEX_RETRY_MS = 100;
const MUTEX_TIMEOUT_MS = 3000;
const MUTEX_STALE_MS = MUTEX_TIMEOUT_MS * 2;
const sleepLock = new Int32Array(new SharedArrayBuffer(4));

// withMutation is sync, so the 100ms mutex retry uses Atomics.wait rather than timers.
function sleepSync(ms) {
  Atomics.wait(sleepLock, 0, 0, ms);
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Windows refuses a rename while any reader holds the destination open, and a
// relay reading state.json holds it for a moment on every request. That is a
// collision to wait out, not a verdict: retry the same rename a bounded number
// of times, and if it still fails, fail. POSIX almost never hits this; the
// retries still fail closed and never copy-overwrite.
const RENAME_RETRY_MS = 25;
const RENAME_RETRIES = 20;
export function commitTmp(tmpPath, filePath) {
  // Rename is the commit boundary on every platform. Sharing violations are
  // failures, never permission to expose a partially copied destination.
  for (let attempt = 0; ; attempt += 1) {
    try { fs.renameSync(tmpPath, filePath); return; } catch (error) {
      if (attempt >= RENAME_RETRIES || !['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) throw error;
      sleepSync(RENAME_RETRY_MS);
    }
  }
}

export function writeJsonAtomic(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(obj), 'utf8');
    commitTmp(tmpPath, filePath);
  } catch (error) {
    try { fs.unlinkSync(tmpPath); } catch { /* leftover tmp is harmless */ }
    throw error;
  }
}

export function loadState(gameDir) {
  return readJson(path.join(gameDir, 'state.json'));
}

export function saveState(gameDir, state) {
  state.stateVersion += 1;
  writeJsonAtomic(path.join(gameDir, 'state.json'), state);
}

function handFile(gameDir, handNo) {
  return path.join(gameDir, 'hands', `hand-${String(handNo).padStart(4, '0')}.json`);
}

export function readHand(gameDir, n) {
  return readJson(handFile(gameDir, n));
}

export function writeHandArchive(gameDir, record) {
  writeJsonAtomic(handFile(gameDir, record.handNo), record);
}

function mutexPath(gameDir) {
  return path.join(gameDir, '.mutex');
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

// pid 파일을 fd로 읽어 내용과 inode를 함께 얻는다. 이후 unlink는 이 inode가
// 그대로일 때만 하므로, 경로가 다른 락의 pid 파일로 바뀐 경우를 걸러낼 수 있다.
// 단명 락은 PID 1줄, legacy owned는 2줄, canonical owned는 정확히 3줄이다.
function readPidFile(dir) {
  let fd;
  try {
    fd = fs.openSync(path.join(dir, 'pid'), 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    const lines = fs.readFileSync(fd, 'utf8').split('\n');
    const base = { dev: st.dev, ino: st.ino };
    if (lines.length === 1) {
      const parsed = Number(lines[0].trim());
      return { ...base, pid: Number.isInteger(parsed) && parsed > 0 ? parsed : null, startTime: null };
    }
    // Three lines deliberately fail closed in pre-versioned owned-lock readers, and four
    // (the #256 Linux evidence line) in pre-#256 readers.
    const owned = parseOwnedLockIdentity(lines.join('\n'));
    if (owned) return { ...base, evidence: null, ...owned };
    if (lines.length === 2 && lines[0].trim() !== '' && lines[1].trim() !== ''
      && !/^(?:utc|win32)-/.test(lines[1].trim())) {
      const parsed = Number(lines[0].trim());
      return { ...base, pid: Number.isInteger(parsed) && parsed > 0 ? parsed : null, startTime: lines[1].trim() };
    }
    // 인식하지 못한 버전·형식·추가 줄은 malformed —
    // pid-less 취급(mtime staleness 경로)으로 fail-closed, 절대 owned·alive로 해석하지 않는다.
    return { ...base, pid: null, startTime: null };
  } finally {
    fs.closeSync(fd);
  }
}

function inodeKey(p) {
  try {
    const st = fs.statSync(p, { bigint: true });
    return { dev: st.dev, ino: st.ino };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function sameInode(a, b) {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
}

function mutexIdentity(dir) {
  try {
    const st = fs.statSync(dir, { bigint: true });
    const pidFile = readPidFile(dir);
    const st2 = fs.statSync(dir, { bigint: true });
    // A replacement between the two stats invalidates the pid we just read.
    if (st2.ino !== st.ino || st2.dev !== st.dev) return null;
    return {
      dev: st.dev,
      ino: st.ino,
      mtimeMs: Number(st.mtimeMs),
      pid: pidFile ? pidFile.pid : null,
      pidFile,
    };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// pid+startTime identity의 3상태 판정. read-time에 ps가 실패하면(현재 startTime을
// 알 수 없음) 생존도 사망도 증명되지 않은 'unknown'이다 — 이 경우를 죽음과
// 같이 취급하면(예: null !== recordedStartTime) 살아 있는 소유자가 회수되는
// fail-open이 생긴다. isIdentityStale·readOwnedLock 양쪽 모두 'unknown'을
// 'dead'가 아닌 별도 상태로 다뤄야 한다.
//
// #256: a record carrying the Linux evidence line (`evidence`) is judged by
// `lifetimeIdentityStatus` from one lifetime reading. A record without it (written before
// #256, or by a Linux writer that could not read the evidence) is dead on a mismatch only
// where the start time cannot move: Windows, and a macOS reader.
export function ownedIdentityStatus(pid, recordedStartTime, startTimeOf = ownedProcessStartTime, evidence = null) {
  if (evidence !== null && evidence !== undefined) {
    const recorded = recordedLinuxParts(recordedStartTime, evidence);
    if (!recorded) return 'unknown';
    // kill(0) resolves the pid in the reader's own pid namespace: ESRCH proves the owner gone
    // only when that is the namespace the owner recorded.
    if (!isProcessAlive(pid)) return readerPidNamespace(startTimeOf) === recorded.pidns ? 'dead' : 'unknown';
    return lifetimeIdentityStatus(recordedStartTime, evidence, resolveLifetimeReading(pid, startTimeOf), { self: pid === process.pid });
  }
  // Parsed two-line legacy records retain the accepted positively-dead PID
  // reclamation boundary; live legacy can never authorize identity or signals.
  if (!isProcessAlive(pid)) return 'dead';
  // Unqualified legacy stamps cannot prove identity across caller timezones.
  if (!validOwnedIdentity(recordedStartTime)) return 'unknown';
  const current = resolveOwnedStartTime(pid, startTimeOf);
  const kind = recordedStartTime.split(':', 1)[0];
  if (!validOwnedIdentity(current) || current.split(':', 1)[0] !== kind) return 'unknown';
  if (current === recordedStartTime) return 'alive';
  // A different reading is another process only where the start time was fixed when the
  // process was created: the Windows creation FILETIME, or the start time macOS stores at
  // fork. A Linux lstart follows the wall clock, so there a mismatch proves nothing (#256).
  return kind === 'win32-v1' || (kind === 'utc-v1' && process.platform === 'darwin') ? 'dead' : 'unknown';
}

function isIdentityStale(id) {
  if (id.pid !== null) {
    // owned 락(2줄 기록)은 startTime이 남아 있다: pid 생존만으로는 재사용된
    // pid를 원래 소유자로 오판할 수 있으므로 pid+startTime 일치까지 재검증한다.
    // 기존 1줄 기록(startTime 없음)의 판정은 이전과 동일하게 pid 생존만 본다.
    // A pid is judged as this process sees it: processes that share a store must share a pid namespace.
    const startTime = id.pidFile ? id.pidFile.startTime : null;
    if (startTime !== null) return ownedIdentityStatus(id.pid, startTime, undefined, id.pidFile.evidence ?? null) === 'dead';
    return !isProcessAlive(id.pid);
  }
  return Date.now() - id.mtimeMs >= MUTEX_STALE_MS;
}

/**
 * May the directory now judged as `current` be destroyed on the strength of the
 * earlier judgement `expected`? Only if it is literally the same directory (inode),
 * still registers the same owner, and is still stale. Anything else — a different
 * inode, a pid that appeared meanwhile, a pid-less directory younger than the
 * staleness threshold (i.e. a lock inside its own mkdir→pid-write window) — belongs
 * to somebody else and must not be touched.
 */
export function isReclaimable(expected, current) {
  if (!expected || !current) return false;
  if (!sameInode(expected, current)) return false;
  if (expected.pid !== current.pid) return false;
  return isIdentityStale(current);
}

function throwLocked() {
  const locked = new Error('LOCKED');
  locked.code = 'LOCKED';
  throw locked;
}

// (legacy) fd로 inode를 대조한 뒤 경로로 unlink한다. 검증과 unlink 사이에 경로가 산 락의
// pid 파일로 재바인딩될 수 있으므로(#148) 하드링크를 만들 수 없는 파일시스템의 폴백과
// 소유자 자신의 해제(자기 디렉터리는 자기 pid로 비어 있지 않아 재바인딩되지 않는다)에만 쓴다.
// #385 (2a), a stated boundary: this fallback (no hard links — FAT, exFAT, or an errno in LINK_UNSUPPORTED — or EINVAL
// on the link's third attempt, which APFS gives while a directory is being replaced) confirms the file by fd, closes it
// and then unlinks by path. A reclaimer preempted in between — for as long as the scheduler likes — can wake after
// another reclaimer finished and a new owner N installed: it removes N's pid file, and its own first rmdir (no identity
// check) removes N's emptied directory, so it enters while N is inside — two holders at once, no number or pid reuse
// needed. Node has no removal by handle (unlinkat on an fd, a FILE_DISPOSITION delete), so the window cannot be closed;
// refusing to reclaim here would leave a dead owner's lock on such a file system LOCKED for good. A narrower check
// before the first rmdir (the path's directory identity still the confirmed one) was weighed and not made: it stops
// only this reclaimer's own entry — an installer stopped just before its rename, which overwrites N's emptied directory
// on POSIX, still enters with N — and on a lifetime lock it leaves N's empty directory, which reads `unknown` and stays
// LOCKED until someone removes it by hand.
function unlinkStalePidFileLegacy(dir, expectedPidFile, hooks) {
  if (!expectedPidFile) return true;
  const pidPath = path.join(dir, 'pid');
  let fd;
  try {
    fd = fs.openSync(pidPath, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (st.dev !== expectedPidFile.dev || st.ino !== expectedPidFile.ino) return false;
  } finally {
    fs.closeSync(fd);
  }
  hooks?.beforeUnlinkPid?.(dir);
  try {
    fs.unlinkSync(pidPath);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  return true;
}

// 회수자가 stale pid 파일에 붙이는 하드링크 aside. 고유 이름이라 우리만 만들고 우리만 지운다.
const RECLAIM_ASIDE = /^pid\.reclaim\.(\d+)\.[0-9a-f]{8}$/;
// A reader that finds a lock's pid file with two names asks this: is the other one a reclaim's?
export const isReclaimAsideName = (name) => RECLAIM_ASIDE.test(name);
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK']);

function asideNameFor() {
  return `pid.reclaim.${process.pid}.${randomBytes(4).toString('hex')}`;
}

function listReclaimAsides(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const out = [];
  for (const name of names) {
    const match = RECLAIM_ASIDE.exec(name);
    if (match) out.push({ name, reclaimerPid: Number(match[1]) });
  }
  return out;
}

// 회수자가 죽어 남긴 aside만 지운다(고유 이름 — 경로 재바인딩 불가). 살아 있는 회수자의
// aside는 진행 중인 회수의 흔적이므로 건드리지 않는다. `stillHere`가 false를 돌려주면 그 자리에서
// 멈춘다(#347 C: 경계를 검증한 디렉터리가 더 이상 그 경로에 없다).
// A stated boundary (#388 A, (4)): a name is judged by the reclaimer pid it carries. A sweep paused between that
// judgement and its unlink can remove a new reclaimer's pin should the pid come back with the same 4-byte suffix; and a
// dead reclaimer's name whose pid is reused before a waiter sweeps it reads alive (LOCKED while that process lives).
// Naming the process more exactly would change the name older builds recognise (RECLAIM_ASIDE), leaving them a lock
// directory they never empty.
function sweepOrphanAsides(dir, asides = listReclaimAsides(dir), stillHere = () => true) {
  let removed = 0;
  let remaining = 0;
  const names = [];
  for (const aside of asides) {
    if (isProcessAlive(aside.reclaimerPid)) { remaining += 1; continue; }
    if (!stillHere()) return { removed, remaining, names, stopped: true };
    try {
      fs.unlinkSync(path.join(dir, aside.name));
      removed += 1;
      names.push(aside.name);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return { removed, remaining, names, stopped: false };
}

// 비재귀 rmdir. 비어 있지 않은 디렉터리(pid를 기록한 산 락 포함)는 절대 쓸리지 않는다.
// ENOTEMPTY가 고아 aside 때문이면 한 번 치우고 다시 시도한다. 제거 자체는 removeDeletedLockDir가
// 한다(#265 A): Windows에서 다른 프로세스가 쥔 채 지워진 이름은 그 핸들이 닫힐 때까지 남는다.
function rmdirReclaimed(dir, expected) {
  if (removeDeletedLockDir(dir, expected)) return true; // ENOENT: another reclaimer finished the job
  if (sweepOrphanAsides(dir).removed === 0) return false;
  return removeDeletedLockDir(dir, expected);
}

// pid 파일 없이 aside만 남은 디렉터리는 보유 중이 아니다: 보유자는 항상 dir/pid를 가지며
// 새 락은 aside를 가질 수 없다(link의 원본이 dir/pid이므로). 고아 aside를 치우고 비면
// 즉시 rmdir한다. 해당 없음(aside 없음)이면 null. 대기자의 목록 읽기는 판정이다(#265,
// readLockForWaiter): 지워지는 중인 디렉터리면 false로 다음 라운드에 다시 본다. 정리는 그 목록으로만
// 한다 — 다시 읽지 않는다. 그 뒤에 생긴 aside(산 회수자)는 비재귀 rmdir이 ENOTEMPTY로 지킨다.
function reclaimAsideLeftovers(dir, expected, onPending, hooks) {
  const asides = readLockForWaiter(() => { hooks?.judgeRead?.('asides', dir); return listReclaimAsides(dir); }, onPending, null);
  if (asides === null) return false;
  if (asides.length === 0) return null;
  if (sweepOrphanAsides(dir, asides).remaining > 0) return false;
  return rmdirReclaimed(dir, expected);
}

// #265 A: before libuv 1.49 (Node 20) a Windows delete is delete-on-close. While another process
// holds a name that was deleted — a client reading a lock, a PowerShell ACL proof — the name stays:
// opening or stat-ing it answers EPERM, and its directory answers ENOTEMPTY to rmdir until that
// handle closes. A directory removed while another process holds it stays behind it the same way.
// Giving up then leaves a lock directory that every later reader takes for an owner it cannot
// identify, forever; returning while its removal is pending hands the next owner a lock it cannot
// read or install. Those holders are short — a whole proof child took 0.2 s at the median and
// 1.3 s at most in 3,216 CI runs of one, a read takes milliseconds — so whoever removes a lock
// directory waits for them, bounded. It waits while every name left is a lock name (pid, reclaim
// asides) that cannot be read (EPERM, which a delete-pending name answers; so does a name an ACL
// refuses, and that costs only the bounded wait) or is gone. A readable name — a live owner's pid,
// a live reclaimer's aside — anything else in the directory, a replaced directory, or any other
// platform ends the wait. The wait never removes a name: rmdir is not recursive, and a live lock
// is installed already holding its pid, so no directory a live owner holds can be removed.
// ENOTEMPTY that outlasts the wait leaves the directory, as before; EPERM/EBUSY from rmdir itself
// is thrown, as before. Exported for the decision tests only.
const DELETE_PENDING_RETRY_MS = 20;
export const DELETE_PENDING_WAIT_MS = 2000;
const lockDirOps = {
  rmdir: (dir) => fs.rmdirSync(dir),
  readdir: (dir) => fs.readdirSync(dir),
  lstat: (file) => fs.lstatSync(file),
  identity: (dir) => inodeKey(dir),
};
const lockName = (name) => name === 'pid' || RECLAIM_ASIDE.test(name);
export function removeDeletedLockDir(dir, expected, {
  waitMs = DELETE_PENDING_WAIT_MS, platform = process.platform,
  ops = lockDirOps, sleep = sleepSync, now = () => performance.now(),
} = {}) {
  const deadline = now() + Math.max(0, Math.min(DELETE_PENDING_WAIT_MS, waitMs ?? DELETE_PENDING_WAIT_MS));
  const windows = platform === 'win32';
  const codeOf = (fn) => { try { fn(); return null; } catch (error) { return error.code ?? 'UNKNOWN'; } };
  const stillExpected = () => { try { return sameInode(expected, ops.identity(dir)); } catch { return false; } };
  const onlyDeletedNames = () => {
    if (!stillExpected()) return false;
    let names;
    try { names = ops.readdir(dir); } catch { return false; }
    // An empty listing: the holder closed them after the rmdir failed.
    return names.every((name) => lockName(name) && ['EPERM', 'ENOENT'].includes(codeOf(() => ops.lstat(path.join(dir, name)))));
  };
  for (;;) {
    let failure = null;
    try { ops.rmdir(dir); } catch (error) { failure = error; }
    if (!failure) {
      // Removed. On Windows the removal itself can still be pending behind a holder of the
      // directory; the name is gone, or answers anything but EPERM, once it is not.
      while (windows && codeOf(() => ops.lstat(dir)) === 'EPERM' && now() < deadline) sleep(DELETE_PENDING_RETRY_MS);
      return true;
    }
    if (failure.code === 'ENOENT') return true;
    const notEmpty = failure.code === 'ENOTEMPTY' || failure.code === 'EEXIST';
    if (notEmpty && (!windows || now() >= deadline || !onlyDeletedNames())) return false;
    if (!notEmpty && (!windows || !['EPERM', 'EBUSY'].includes(failure.code) || now() >= deadline || !stillExpected())) throw failure;
    sleep(DELETE_PENDING_RETRY_MS);
    // The retry removes by path: only while the path still names the directory judged above.
    // Gone meanwhile (another reclaimer finished) is what the retried rmdir would have answered.
    let current;
    try { current = ops.identity(dir); } catch { current = undefined; }
    if (current === null) return true;
    if (!sameInode(expected, current)) {
      if (notEmpty) return false;
      throw failure;
    }
  }
}

// #347 C: a reclaimer that died between linking a dead owner's pid file and removing it leaves the
// file with two names. The study service's readers refuse such a file (#319 F4) before they reach the
// owned-lock primitives that would clear it, so its service child clears it first — through these two.
// A name is dead only when its reclaimer is proven gone; anything else (alive, or unprovable) stays.
export function isDeadReclaimAsideName(name) {
  const match = RECLAIM_ASIDE.exec(String(name));
  if (!match) return false;
  try { return !isProcessAlive(Number(match[1])); } catch { return false; }
}

const lstatIdentity = (dir) => {
  try {
    const stat = fs.lstatSync(dir, { bigint: true });
    return stat.isDirectory() ? { dev: stat.dev, ino: stat.ino } : { dev: -1n, ino: -1n };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

// Removes the dead reclaimers' names in `dir`, which the caller validated as `expected` (its dev and
// ino, read without following a link). The path is checked to still name that directory before each
// listing, before every removal and before the directory removal; once it does not, nothing more is
// removed (`replaced`). On Windows a removed name another process holds stays delete-pending (#265 A)
// and answers EPERM; whoever removes waits for it, bounded, as removeDeletedLockDir does. Without a pid
// file — a reclaimer removed it and died before its own name went, before or during this sweep — the
// directory is listed once more, its dead names removed, and the emptied directory removed too,
// non-recursively and only while it is still `expected`, as reclaimAsideLeftovers does: an empty lock
// directory is never a live lock (a lock is installed holding its pid) and would be refused for ever.
// A name that appears after the second listing keeps the directory; the next caller takes it up.
export function sweepDeadReclaimAsides(dir, expected, {
  waitMs = DELETE_PENDING_WAIT_MS, platform = process.platform,
  ops = {}, sleep = sleepSync, now = () => performance.now(),
} = {}) {
  const lstat = ops.lstat ?? ((file) => fs.lstatSync(file));
  const identity = ops.identity ?? lstatIdentity;
  const stillHere = () => sameInode(identity(dir), expected);
  const codeOf = (fn) => { try { fn(); return null; } catch (error) { return error.code ?? 'UNKNOWN'; } };
  const result = { replaced: false, removed: 0, remaining: 0, removedDir: false };
  const pass = () => {
    if (!stillHere()) return false;
    const swept = sweepOrphanAsides(dir, listReclaimAsides(dir), stillHere);
    result.removed += swept.removed;
    result.remaining = swept.remaining;
    if (platform === 'win32' && swept.names.length > 0) {
      const deadline = now() + Math.max(0, Math.min(DELETE_PENDING_WAIT_MS, waitMs ?? DELETE_PENDING_WAIT_MS));
      const pending = () => swept.names.some((name) => codeOf(() => lstat(path.join(dir, name))) === 'EPERM');
      while (pending() && now() < deadline) sleep(DELETE_PENDING_RETRY_MS);
    }
    return !swept.stopped;
  };
  if (!pass()) return { ...result, replaced: true };
  if (codeOf(() => lstat(path.join(dir, 'pid'))) !== 'ENOENT') return result;
  if (!pass()) return { ...result, replaced: true };
  if (result.remaining > 0) return result;
  if (!stillHere()) return { ...result, replaced: true };
  result.removedDir = removeDeletedLockDir(dir, expected, { waitMs, platform, sleep, now });
  return result;
}

/**
 * stale로 판정한 pid 파일을 떼어 낸다 — 경로에 대한 파괴 연산은 그 경로가 산 락으로
 * 재바인딩될 수 없음이 증명될 때만 한다.
 * (1) link(dir/pid, aside): 이름을 하나 더할 뿐 아무것도 옮기거나 교체하지 않는다.
 * (2) 디렉터리 inode가 판정 당시와 같은지 본다. 다르면 경로가 새 락으로 재바인딩된 것이다 —
 *     aside(고유 이름)만 지우고 물러난다. ext4는 unlink 직후 pid 파일 inode를 재사용할 수
 *     있어, 파일 inode만 보면 교체본을 원본으로 오인한다.
 * (3) aside를 열어 파일 inode와 pid/startTime 내용이 판정 당시와 같은지 본다. 불일치면
 *     산 락의 pid에 이름을 붙인 것이다 — aside만 지우고 물러난다.
 * (4) 일치하면 aside가 그 디렉터리를 비어 있지 않게 고정하므로 rmdir도 mkdir도 불가능하고,
 *     dir/pid는 판정한 그 파일이거나 이미 부재다. 그때만 dir/pid를 지우고 aside를 지운다.
 * rename은 쓰지 않는다: rename은 이동·교체 원시라 잘못 잡으면 산 락이 경로에서 사라진다.
 */
// What detachStalePidFile returns, for the short mutex only, when the pinned record's pid was alive at the re-check and
// the pin is gone: the pid file is left in place, and the reclaim goes on to one non-recursive rmdir, no sweep.
const LIVE_PID_KEPT = Symbol('live pid kept');

// #385 (2b): `recheck` (the short mutex's reclaim only) is asked, once the pinned file and its record have matched the
// dead owner judged, whether the pid of a valid one-line record is alive after all. A preempted reclaimer can wake
// after another one finished and a new owner N — handed the same pid, on a file system that handed both numbers out
// again — installed: everything then matches, and only N's being alive tells it apart. A live pid's file is never
// unlinked: the reclaim releases its pin and tries one non-recursive rmdir (`removeDeletedLockDir`, main's first step,
// never `rmdirReclaimed`'s sweep), which a live owner's pid file makes fail (LOCKED this round) and which removes the
// directory of an owner that let go meanwhile. An empty or malformed record keeps the age verdict already made (the 6 s
// rule); the lifetime lock (whose record carries a start time) and the fallback without a link are not re-checked.
// Costs, accepted: an unrelated process handed that pid between the judgement and this look keeps the lock LOCKED for
// as long as it lives (as one handed it before the judgement already did); a pin whose unlink fails and fails again at
// the best-effort cleanup (as a throw's pin is cleaned up) is left, never thrown — on Windows one another program holds
// without delete sharing, anywhere one refused twice. It is then a reclaim name left like any other, and waiters treat
// it as they treat those (#347): what they do with it once the owner has let go — back off, remove it, fail on a
// refused removal — is main's, unchanged here. A pin refused once backs the reclaim off even when the retry removes it;
// an owner that let go in between leaves its directory to waiters: to the 6 s rule once empty, to the reclaim-name
// rules while another reclaimer's pin is there. The pid file left in place can be pinned by another reclaimer
// meanwhile; an owner that let go while the pin was in place beside a dead reclaimer's pin leaves a directory this
// reclaim does not sweep: LOCKED this round (main enters in the same round). That dead pin is removed by main's #347
// path, by the first waiter that later reads the directory and judges its reclaimer dead, at no fixed time (a deferred
// read, or no budget left, puts it off to a later acquirer); that reclaimer's pid reused before then keeps the lock
// LOCKED for as long as the new process lives (#347). On Windows the owner's pid file pending deletion is waited for
// (#265 A) where main's unlink of it would fail EPERM at once.
//
// Returns false when the reclaim backs off this round; true when it is to go on to `rmdirReclaimed` (its rmdir, and its
// sweep of dead reclaimers' names): the pid file judged stale was unlinked, or there was none — for either caller; and,
// for the short mutex only (the lifetime lock passes no re-check), LIVE_PID_KEPT when the pinned record's pid is alive
// and the pin's unlink succeeded (or the pin was gone already), the pid file left in place: the reclaim then tries one
// non-recursive rmdir, no sweep (on Windows before Node 22 the pin's name can stay pending deletion while another
// program holds it, a lock name `removeDeletedLockDir` waits for, bounded).
function detachStalePidFile(dir, expected, hooks, recheck) {
  const expectedPidFile = expected?.pidFile;
  if (!expectedPidFile) return true; // pid-less stale dir: nothing to unlink
  const pidPath = path.join(dir, 'pid');
  const link = hooks?.link ?? fs.linkSync;
  let aside;
  for (let attempt = 0; ; attempt += 1) {
    aside = path.join(dir, asideNameFor());
    try {
      link(pidPath, aside);
      break;
    } catch (error) {
      if (error.code === 'ENOENT') return false; // another reclaimer got here first
      if (error.code === 'EEXIST' && attempt === 0) continue;
      if (error.code === 'EINVAL') {
        // APFS answers EINVAL (not ENOENT) when the directory itself is being removed or
        // replaced under the link. Transient: the source is gone or no longer ours to judge.
        const now = readPidFile(dir);
        if (!now || now.dev !== expectedPidFile.dev || now.ino !== expectedPidFile.ino) return false;
        if (attempt < 2) continue;
        return unlinkStalePidFileLegacy(dir, expectedPidFile, hooks);
      }
      if (LINK_UNSUPPORTED.has(error.code)) return unlinkStalePidFileLegacy(dir, expectedPidFile, hooks);
      throw error;
    }
  }
  let pinned = true;
  const dropAside = () => {
    pinned = false;
    try { fs.unlinkSync(aside); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  };
  try {
    hooks?.afterLink?.(dir, aside);
    let matches = false;
    let fd;
    if (!sameInode(inodeKey(dir), expected)) {
      dropAside();
      return false; // path now names a different directory — do not rmdir a live peer lock
    }
    try {
      fd = fs.openSync(aside, 'r');
    } catch (error) {
      if (error.code === 'ENOENT') { pinned = false; return false; }
      throw error;
    }
    try {
      const st = fs.fstatSync(fd, { bigint: true });
      matches = st.dev === expectedPidFile.dev && st.ino === expectedPidFile.ino;
    } finally {
      fs.closeSync(fd);
    }
    if (matches) {
      let now;
      try { now = readPidFile(dir); } catch (error) {
        // #265 A: on Windows a pid file deleted — by its owner or another reclaimer — while a reader
        // holds it answers EPERM until that reader closes it. It is not the file judged here.
        if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
        now = null;
      }
      if (!now || now.pid !== expectedPidFile.pid || now.startTime !== expectedPidFile.startTime
        || (now.evidence ?? null) !== (expectedPidFile.evidence ?? null)) {
        matches = false;
      } else if (recheck && now.pid !== null && now.startTime === null && recheck(now.pid)) {
        // The pid is alive: a live owner's lock. Its pid file is not unlinked; the pin goes, and the reclaim tries one
        // non-recursive rmdir (LIVE_PID_KEPT), which decides: the live owner's pid file, while there, keeps it from
        // removing anything (LOCKED this round), and an owner that let go meanwhile — whose own rmdir met this pin —
        // leaves a directory it removes, as main's first rmdir does. A pin whose unlink fails is tried once more by the
        // best-effort cleanup below, as a throw's pin is; one that still cannot be unlinked is left (an accepted cost).
        // Either way the reclaim backs off without trying anything else.
        try { dropAside(); } catch { pinned = true; return false; }
        return LIVE_PID_KEPT;
      }
    }
    if (!matches) {
      dropAside();
      // 그 사이 소유자가 해제하며 우리 aside 때문에 rmdir에 실패했다면 여기서 치운다.
      // 그 pid가 아직 delete pending이면 그것까지 기다린다(#265 A).
      removeDeletedLockDir(dir, expected);
      return false;
    }
    hooks?.beforeUnlinkPid?.(dir);
    try { fs.unlinkSync(pidPath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    dropAside();
    return true;
  } finally {
    if (pinned) {
      try { fs.unlinkSync(aside); } catch { /* best-effort unpin on throw */ }
    }
  }
}

// #265: on Windows a lock name deleted while another process reads it stays pending until that
// read ends — before libuv 1.49 for as long as the reader holds it, after it for the instant before
// the remover closes its own handle — and stat-ing or opening it answers EPERM. #368: a program that
// holds the pid file open without sharing reads (an antivirus scanner, a backup or indexing tool)
// makes opening it answer EBUSY (a sharing violation) until it lets go. For a waiter either is a lock
// it cannot look at just now, not a verdict: `onPending` takes the error, `read` answers `unjudged`,
// and the lock is judged again on the next round. The waiter passes `onPending` on Windows only.
// Only the judging reads (the directory's stat, the pid file, the first aside listing); a failed
// reclaim step is thrown as it always was.
const WAITER_UNJUDGED = new Set(['EPERM', 'EBUSY']);
function readLockForWaiter(read, onPending, unjudged) {
  try {
    return read();
  } catch (error) {
    if (!onPending || !WAITER_UNJUDGED.has(error.code)) throw error;
    onPending(error);
    return unjudged;
  }
}

function reclaimMutex(dir, hooks, onPending) {
  const decided = readLockForWaiter(() => { hooks?.judgeRead?.('decided', dir); return mutexIdentity(dir); }, onPending, null);
  if (!decided) return false;
  if (!decided.pidFile) {
    const leftovers = reclaimAsideLeftovers(dir, decided, onPending, hooks);
    if (leftovers !== null) return leftovers;
  }
  if (!isIdentityStale(decided)) return false;
  const confirmed = readLockForWaiter(() => { hooks?.judgeRead?.('confirmed', dir); return mutexIdentity(dir); }, onPending, null);
  if (!isReclaimable(decided, confirmed)) return false;
  hooks?.afterJudge?.(dir);
  // hooks.alive: a test seam standing in for the pid's liveness at the re-check.
  const detached = detachStalePidFile(dir, confirmed, hooks, (pid) => (hooks?.alive ?? isProcessAlive)(pid));
  if (!detached) return false;
  hooks?.beforeRmdir?.(dir);
  // #385 (2b): a live pid's file was left in place and the pin is gone. Nothing holds the directory for this reclaim
  // any more, so it removes by path only what main's reclaim does first — one non-recursive rmdir — and never sweeps
  // reclaim names (`rmdirReclaimed`): a sweep by path could act on a directory that has taken this one's place.
  if (detached === LIVE_PID_KEPT) return removeDeletedLockDir(dir, confirmed);
  return rmdirReclaimed(dir, confirmed);
}

// Lifetime-owned locks require a complete pid+startTime identity. They never use
// the generic pid-less/legacy mtime fallback: an unknown owned record may belong
// to a live process whose metadata is partial or temporarily unreadable.
function ownedIdentityIsDead(id, startTimeOf = processStartTime) {
  const pidFile = id?.pidFile;
  return Boolean(
    pidFile
    && pidFile.pid !== null
    && pidFile.startTime !== null
    && ownedIdentityStatus(pidFile.pid, pidFile.startTime, startTimeOf, pidFile.evidence ?? null) === 'dead'
  );
}

function sameOwnedIdentity(expected, current) {
  if (!expected || !current || !sameInode(expected, current)) return false;
  const a = expected.pidFile;
  const b = current.pidFile;
  return Boolean(
    a
    && b
    && a.dev === b.dev
    && a.ino === b.ino
    && a.pid === b.pid
    && a.startTime === b.startTime
    && (a.evidence ?? null) === (b.evidence ?? null)
  );
}

function reclaimOwnedMutex(dir, startTimeOf = processStartTime, hooks) {
  const decided = mutexIdentity(dir);
  if (decided && !decided.pidFile) {
    const leftovers = reclaimAsideLeftovers(dir, decided);
    if (leftovers !== null) return leftovers;
  }
  if (!ownedIdentityIsDead(decided, startTimeOf)) return false;
  const confirmed = mutexIdentity(dir);
  if (!sameOwnedIdentity(decided, confirmed) || !ownedIdentityIsDead(confirmed, startTimeOf)) return false;
  hooks?.afterJudge?.(dir);
  if (!detachStalePidFile(dir, confirmed, hooks)) return false;
  hooks?.beforeRmdir?.(dir);
  return rmdirReclaimed(dir, confirmed);
}

/**
 * 획득 = 비어 있지 않은 디렉터리를 원자적으로 설치한다. 고유 이름의 임시 디렉터리
 * `<dir>.<pid>.<hex8>.tmp`에 pid를 먼저 기록하고 `rename(tmp, dir)`로 옮긴다:
 * dir가 없으면 성공, 비어 있지 않으면(보유 중·stale) ENOTEMPTY/EEXIST, 비어 있으면 교체된다.
 * 산 락은 태어날 때부터 비어 있지 않으므로 "비어 있는 dir"는 언제나 죽은 락의 잔해이고,
 * 그것을 교체하는 rename은 파괴가 아니다. `mine`은 고유 경로의 stat이라 경로 조회
 * 경쟁이 없다(rename은 inode를 보존한다). mkdir→pid 기록 사이의 "빈 새 락" 창이 없으므로
 * 늦은 회수자의 rmdir이 새 락을 쓸어 갈 수 없다(ENOTEMPTY).
 */
// #385 (4), a stated boundary: a lock's name must not be another lock's name followed by this suffix
// (`x` and `x.<pid>.<hex8>.tmp`): the sweep of `x` would take the other for a dead process's temporary directory and
// remove it. Every shipped lock name is a fixed literal ending in `.lock.d` or `.mutex`, so none is.
const LOCK_TMP_SUFFIX = /^\.(\d+)\.[0-9a-f]{8}\.tmp$/;

function tmpDirFor(dir) {
  return `${dir}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
}

function removeTmpDir(tmp) {
  try { fs.unlinkSync(path.join(tmp, 'pid')); } catch { /* may not exist */ }
  try { fs.rmdirSync(tmp); } catch { /* may not exist */ }
}

// 죽은 프로세스가 rename 전에 남긴 임시 디렉터리만 치운다(고유 이름 — 경로 재바인딩 불가).
function sweepDeadTmpDirs(dir) {
  const parent = path.dirname(dir);
  const base = path.basename(dir);
  let names;
  try {
    names = fs.readdirSync(parent);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(base)) continue;
    const match = LOCK_TMP_SUFFIX.exec(name.slice(base.length));
    if (!match || isProcessAlive(Number(match[1]))) continue;
    removeTmpDir(path.join(parent, name));
  }
}

// `identity` is the short mutex's test seam (hooks.identity, as `ownLock` reads it, real identities when it is absent or
// null); the lifetime lock passes none.
function prepareTmpDir(dir, content, state, identity) {
  const look = identity ?? inodeKey;
  if (state.tmp) return;
  const tmp = tmpDirFor(dir);
  fs.mkdirSync(tmp);
  try {
    fs.writeFileSync(path.join(tmp, 'pid'), content, { mode: 0o600 });
    // The directory and, inside it, the pid file this process wrote (#362: a release that has to be finished
    // later removes only that very file). Renaming the directory keeps both.
    state.mine = { ...look(tmp), pid: look(path.join(tmp, 'pid')) };
    state.tmp = tmp;
  } catch (error) {
    removeTmpDir(tmp);
    throw error;
  }
}

const OCCUPIED = new Set(['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES', 'EBUSY']);

// null = dir is occupied (held, stale, or a transient rename refusal); the caller judges and retries.
// #385 (3), a stated boundary: a build from before #157 (installs by mkdir, then writes the pid by path) sharing a store
// with this one — a rollback started anew is enough, no long-lived old process needed. After this waiter saw the path
// free, the old acquirer's mkdir can come first; this rename then replaces that still-empty directory (POSIX renames
// over an empty directory; Windows refuses) and both enter. The old build's reclaimers (fd check then unlink by path,
// or recursive removal before #148) are a hazard of their own. Neither can be fixed from here: the old code is what it
// is, Node has no rename that refuses to replace (RENAME_NOREPLACE), and going back to mkdir would bring back the
// window #148 closed. Switch builds across #157 only with every lock user of the store stopped.
function installMutex(dir, content, hooks, state, identity) {
  prepareTmpDir(dir, content, state, identity);
  hooks?.beforeInstall?.(dir, state.tmp);
  try {
    fs.renameSync(state.tmp, dir);
  } catch (error) {
    if (OCCUPIED.has(error.code)) return null;
    if (error.code === 'ENOENT') { // our tmp vanished (a foreign sweep) — rebuild on the next round
      removeTmpDir(state.tmp);
      state.tmp = null;
      return null;
    }
    throw error;
  }
  const mine = state.mine;
  state.tmp = null;
  state.mine = null;
  return mine;
}

const monotonicNow = () => performance.now();

// The deadline (wall clock) and the cap (monotonic, #385 (6)) of a wait of `timeoutMs`, both taken before anything else.
function waitBounds(timeoutMs, hooks) {
  return { deadline: Date.now() + timeoutMs, cap: (hooks?.monotonic ?? monotonicNow)() + timeoutMs };
}

function acquireMutex(dir, ctx) {
  sweepDeadTmpDirs(dir);
  const state = { tmp: null, mine: null };
  const windows = (ctx.hooks?.platform ?? process.platform) === 'win32';
  try {
    for (;;) {
      // A lock this process released but could not dismantle (#362) is still its own while both its directory and
      // the pid file this process wrote in it are still there: it is taken back as it is. Anything else is forgotten
      // and judged below like any lock — our directory without its pid file too (an empty directory, never taken
      // back); one that cannot be looked at just now is looked at again next round.
      const left = unfinished.get(dir);
      if (left) {
        let found = 'unknown';
        try { found = ownLock(dir, left.mine, left.hooks); } catch { /* looked at again next round */ }
        if (found === 'mine') { unfinished.delete(dir); installedNow.set(dir, left.mine); return left.mine; }
        if (found !== 'unknown') unfinished.delete(dir);
      }
      // On Windows a judging read that meets a name pending deletion or a sharing violation (see
      // readLockForWaiter) leaves the lock unjudged this round: it is judged again next round, and the
      // round that ends past the deadline decides — the error it met, LOCKED, or the lock.
      let pending = null;
      const onPending = windows ? (error) => { pending = error; } : null;
      // rename은 dir가 없을 때, 또는 방금 회수해 비웠을 때만 시도한다. 존재하는 dir는 먼저
      // 판정한다 — 젊은 빈 디렉터리(legacy mkdir→pid 창)는 회수 대상이 아니므로 덮지 않는다.
      const present = readLockForWaiter(() => { ctx.hooks?.judgeRead?.('present', dir); return inodeKey(dir); }, onPending, true);
      let mine = present ? null : installMutex(dir, String(process.pid), ctx.hooks, state, ctx.hooks?.identity);
      if (mine) return installed(dir, mine);
      if (!pending && reclaimMutex(dir, ctx.hooks, onPending)) {
        mine = installMutex(dir, String(process.pid), ctx.hooks, state, ctx.hooks?.identity);
        if (mine) return installed(dir, mine);
      }
      // #385 (6): the deadline is on the wall clock, which can be set back while this synchronous wait goes on; the cap,
      // taken with it on a monotonic clock (hooks.monotonic: a test seam), ends the wait once timeoutMs has really
      // passed. A clock set forward still ends it early, as it always did. The first round past either decides.
      if (Date.now() >= ctx.deadline || (ctx.hooks?.monotonic ?? monotonicNow)() >= ctx.cap) {
        if (pending) {
          // #384: the caller is told which error is a judging read deferred and then thrown — this very object.
          try { ctx.onUnjudged?.(pending); } catch { /* a notice only: the error thrown stays this one */ }
          throw pending;
        }
        throwLocked();
      }
      // hooks.sleep: a test seam standing in for the wait between rounds.
      (ctx.hooks?.sleep ?? sleepSync)(ctx.retryMs);
    }
  } finally {
    if (state.tmp) removeTmpDir(state.tmp);
  }
}

// #362: a release that cannot remove its own pid file. Node opens files sharing delete, but another
// program on Windows (an antivirus scanner, a backup or indexing tool) can hold the file open without
// sharing delete, and the unlink fails (EBUSY, or EPERM) until that program lets go. The lock would
// then name this live process: no other process may take it, nor (it used to be) this one, for the rest
// of the process's life. Now the release waits for the holder, bounded as removeDeletedLockDir waits;
// past that it is left for this process to finish later, and the critical section's outcome stands (it
// is not replaced by the release's error). The lock is still this process's own meanwhile — its pid is
// alive, so no cooperating reclaimer may touch it — and only this process finishes it:
// - its next acquire of the lock takes it back as it is (no wait, nothing removed);
// - a timer tries the removal again meanwhile, so another process can have the lock once the holder lets go.
// A left lock is this process's own only while the path still names the very directory and pid file this
// process installed (both identities) and the file still names this process (a file system can hand a
// freed inode number out again at once), looked at right before each attempt; a lock found replaced is
// forgotten and left alone. Once our pid file is removed, its directory is removed in the same breath if it
// can be, and otherwise left to go stale like any empty lock directory (an empty directory is never ours
// to remove later: by then its identity is all that is left to tell it apart from a new one).
// Every removal is by path, as the ordinary release's always was: that is safe against cooperating
// processes, which do not touch a lock naming a live process (but for narrow races, examples of which
// releaseMutex names where its pid file is found gone); a lock replaced by hand between a look and the removal
// that follows it is beyond what a removal by path can tell apart.
//
// #578: a release that fails otherwise — any error elsewhere than on Windows, there any but a sharing refusal or a look
// that fails after one — is still thrown at once, as that very error, over the critical section's outcome: callers tell
// such a failure apart. But the lock is left for this process to finish all the same, by the same take-back and the same
// timer; before, one failed removal (EIO, say) left it naming this process until it exited. That includes a look that
// failed, when nothing says yet whose lock is there: the record only has it looked at again, and whatever is done then
// follows the full look above. The section is over by then (its release is what threw), so a take-back overlaps nothing.
// Every failed turn of such a lock counts, a sharing refusal too: the timer stops trying it after UNFINISHED_ODD_TURNS,
// at most 42.75 s of scheduled waits in all (less when other locks are left meanwhile: each can bring the next turn
// forward; a busy or suspended process stretches them). A directory without our pid file is nothing to finish: a look
// that finds it so ends the record, a directory that could not be removed after the file gets none, and it goes stale, as
// above.
const RELEASE_HELD = new Set(['EPERM', 'EBUSY', 'EACCES']);
const UNFINISHED_RETRY_MS = 250;
const UNFINISHED_RETRY_MAX_MS = 5000;
// Turns of the timer an attempt may fail with anything but a sharing refusal — with anything at all, for a lock whose
// release threw (#578) — before the timer stops trying that lock (it stays for this process's next acquire to take back).
const UNFINISHED_ODD_TURNS = 12;
const unfinished = new Map(); // lock dir -> { mine, hooks, threw: its release threw, odd: failed turns that count, parked }
let finishTimer = null;
let finishAt = 0;
let finishDelay = UNFINISHED_RETRY_MS;

// What the lock path names now, against what this process installed: 'mine' (the directory and our pid file,
// the file still naming this process), 'pidGone' (our directory, its pid file removed), 'other' (anything else
// there), 'gone'. Throws when it cannot be looked at. The ordinary release (`read` false) looks at the
// identities only, as it always did: it follows the critical section at once, and a read could fail where the
// removal would not.
function ownLock(dir, mine, hooks, read = true) {
  const identity = hooks?.identity ?? inodeKey;
  const here = identity(dir);
  if (!here) return 'gone';
  if (!sameInode(mine, here)) return 'other';
  const file = path.join(dir, 'pid');
  const pid = identity(file);
  if (!pid) return 'pidGone';
  if (!sameInode(mine.pid, pid)) return 'other';
  if (!read) return 'mine';
  let text;
  try { text = (hooks?.readPid ?? ((name) => fs.readFileSync(name, 'utf8')))(file); }
  catch (error) { if (error.code === 'ENOENT') return 'pidGone'; throw error; }
  return text === String(process.pid) ? 'mine' : 'other';
}

// One attempt at our own pid file: 'removed', 'pidGone' or 'other'/'gone' (nothing of ours to remove). Throws
// when the file cannot be removed (or looked at) just now; an error of the look is marked `inconclusive` (the
// lock may still be ours, nothing was tried on it). A file that is gone by the time it is removed was not removed
// by us ('pidGone'): what is left at the path then is nothing this attempt may take apart.
function unlinkOwnPid(dir, mine, hooks, read) {
  let found;
  try { found = ownLock(dir, mine, hooks, read); }
  catch (error) { throw Object.assign(new Error(`lock ${dir} could not be looked at (${error.code ?? error.message})`), { code: error.code, inconclusive: true, cause: error }); }
  if (found !== 'mine') return found;
  try { (hooks?.unlinkPid ?? fs.unlinkSync)(path.join(dir, 'pid')); }
  catch (error) { if (error.code === 'ENOENT') return 'pidGone'; throw error; }
  return 'removed';
}

// A lock this process has just installed: a left entry of the same directory under another spelling of its
// path (its inode number handed out again) is no longer anything of ours to finish. Records are keyed by the path
// as the process spelled it: another spelling of the same lock — relative and absolute, a case-insensitive file
// system, a link, an 8.3 name — is not taken back (#369), it is judged like any lock and finished by the timer.
// A record the timer has parked (#385 (5), a stated boundary) ends with a take-back under its own key, with an acquire
// under its own key that finds it no longer ours, with an install that meets it here by an identity that collides,
// or with the process; meanwhile an acquire of the same lock under another spelling judges it as any other acquire
// judges a lock whose pid is alive — this process's own: it never enters (fail-closed) and ends as that acquire ends.
// A caller mixes spellings in one process: training-control keys its admission queue by the session's real path but
// takes the mutex under the spelling it was given.
// The identity comparison is kept as it is, on the directory alone: where identities can collide (ReFS reports -1
// for an id it cannot map, FAT, two volumes that share a serial), it can end the record of an unrelated left lock,
// which then stays this process's own until it exits — a lock nobody can take, never one two can.
// #385 (1): the lock this process has installed at each path (its key, as spelled) and not yet released — the very
// `mine` object of that install, made afresh each time, so number reuse cannot confuse two installs. Set after the
// record cleanup by every install (on a free path, after a reclaim) and by a take-back (which does not run that cleanup:
// on a file system whose identities collide it would end the record of an unrelated left lock).
const installedNow = new Map();
function installed(dir, mine) {
  for (const [other, left] of [...unfinished]) if (other === dir || sameInode(left.mine, mine)) unfinished.delete(other);
  installedNow.set(dir, mine);
  return mine;
}

// One timer for every lock left for later. A lock newly left brings the next turn forward to its own first try, never
// back: a turn that is already due (or due sooner) stays, so a lock that keeps being left again cannot hold off the
// finishing of another one.
function scheduleFinish(first) {
  if (first) finishDelay = UNFINISHED_RETRY_MS;
  const at = performance.now() + finishDelay;
  if (finishTimer) {
    if (finishAt <= at) return;
    clearTimeout(finishTimer);
  }
  finishAt = at;
  finishTimer = setTimeout(finishUnfinished, finishDelay);
  finishTimer.unref?.();
}

function finishUnfinished() {
  finishTimer = null;
  for (const [dir, left] of [...unfinished]) {
    if (left.parked) continue;
    // Nothing thrown from a timer: a sharing refusal is tried again on the next turn, anything else — and a lock whose
    // release threw, whatever it meets (#578) — a bounded number of turns.
    let done;
    try { done = unlinkOwnPid(dir, left.mine, left.hooks, true); }
    catch (error) {
      if (left.threw || !RELEASE_HELD.has(error.code)) {
        left.odd = (left.odd ?? 0) + 1;
        if (left.odd >= (left.hooks?.oddTurns ?? UNFINISHED_ODD_TURNS)) left.parked = true;
      }
      continue;
    }
    unfinished.delete(dir);
    if (done !== 'removed') continue;
    try { removeDeletedLockDir(dir, left.mine, { waitMs: 0, platform: left.hooks?.platform ?? process.platform }); } catch { /* left to go stale */ }
  }
  if (![...unfinished.values()].some((left) => !left.parked)) return;
  finishDelay = Math.min(finishDelay * 2, UNFINISHED_RETRY_MAX_MS);
  scheduleFinish(false);
}

function releaseMutex(dir, mine, hooks) {
  // #385 (1): a release of a lock that is no longer this process's current one at its path does nothing. This process
  // installs at a path only once it saw the path free or its own reclaim emptied it, and after that install succeeded
  // the path names the new lock: nothing there is the old one's to take apart, though the file system may have handed
  // its directory and pid file numbers out again (ext4 does), and the record of the new lock, if it was left for later,
  // is not the old one's to drop or overwrite. Not covered: another spelling of the same path (keys are spellings), and
  // another process's lock handed both numbers again.
  if (installedNow.get(dir) !== mine) return;
  try { releaseOwnInstall(dir, mine, hooks); } finally { if (installedNow.get(dir) === mine) installedNow.delete(dir); }
}

function releaseOwnInstall(dir, mine, hooks) {
  const windows = (hooks?.platform ?? process.platform) === 'win32';
  // Our pid is alive, so a cooperating reclaimer does not delete our lock (but for the narrow races named below,
  // where the pid file is found gone): while the path still names the
  // directory and pid file rename installed, the lock is ours to dismantle — pid file first, then the (now
  // empty) directory. Never recursive, never rename. One wait bounds both.
  const deadline = performance.now() + DELETE_PENDING_WAIT_MS;
  // The first attempt follows the critical section at once and looks at the identities only, as it always did.
  // Once it has failed, the path is no longer known to be untouched: every further attempt also reads the pid file,
  // as the timer does.
  let read = false;
  for (;;) {
    let done;
    try { done = unlinkOwnPid(dir, mine, hooks, read); }
    catch (error) {
      // After a sharing refusal the critical section's outcome is no longer this release's to change: a look that
      // fails just now (too many open files, say) leaves the lock to the timer, which looks again.
      const later = read && error.inconclusive;
      if (!later && (!windows || !RELEASE_HELD.has(error.code))) {
        // #578: thrown as it always was, and left for this process to finish.
        unfinished.set(dir, { mine, hooks, threw: true });
        scheduleFinish(true);
        throw error.inconclusive ? error.cause : error;
      }
      if (later || performance.now() >= deadline) {
        unfinished.set(dir, { mine, hooks });
        scheduleFinish(true);
        return;
      }
      sleepSync(DELETE_PENDING_RETRY_MS);
      read = true;
      continue;
    }
    // #369: our pid file already gone leaves the directory, as the timer always did. That is what this release saw at
    // the path, not who removed the file: usually something outside the protocol, but also a narrow race of
    // cooperating processes — for example a #148 reclaim that falls back to unlinking by path (link unsupported, or
    // EINVAL on its third attempt), one whose pinned file was handed the old pid and inode numbers again, an older
    // version's reclaimer or acquirer, a lock whose name looks like another lock's temporary directory. Empty, the
    // directory is told apart from another acquirer's empty directory by its identity alone — an older version's
    // acquirer inside its mkdir→pid window, say, which a removal by path could take from under it. It goes stale
    // like any empty lock directory, 6 s after its last change, and the critical section's outcome stands.
    if (done !== 'removed') return;
    break;
  }
  // Our own pid file is removed: the directory goes with it, by path (never recursive, so a lock installed meanwhile,
  // which rename brings in already holding its pid, is never removed). Not guarded: the instant between our unlink
  // and the rmdir, in which another acquirer could take over the empty directory (main's boundary since #265).
  // Every waiter reads our pid file each round, so on Windows one often still has it open
  // here (#265): the directory then waits for that read instead of staying behind, empty,
  // as a lock no waiter may take for 6 s. ENOTEMPTY from anything else — foreign content in
  // our lock dir — leaves it to go stale rather than recursively deleting what we did not write,
  // and so does a Windows directory still held past the wait (#362: the outcome stands).
  if (!windows) { removeDeletedLockDir(dir, mine, { waitMs: DELETE_PENDING_WAIT_MS }); return; }
  try { removeDeletedLockDir(dir, mine, { waitMs: Math.max(0, deadline - performance.now()), platform: 'win32' }); }
  catch (error) { if (!RELEASE_HELD.has(error.code)) throw error; }
}

// #369: a relative gameDir is resolved by the system at each call, against the working directory of that moment, as
// every other file access is. The process — any of its threads — must not change its working directory from the
// acquire until the release is done, a release left for later (#362) included; no production code that takes such a
// lock calls process.chdir; the study recovery command, its own process and lock-free, does (#402). A move in the
// middle of a release can make it remove what the new path names. After a move made
// before the release, the timer or a take-back looks, what they do under the old record reaches only the object the
// new path names. Where that path can be looked at, another lock, or none, is left alone (identities, which this
// module takes to be unique) and the record forgotten (where a component of it is now a file and the lookup answers
// ENOTDIR, the release throws that instead and the timer keeps the record until it parks it; Windows may answer
// ENOENT, which reads as none); the lock in the old directory stays this
// process's until it exits, then is a dead owner's to reclaim. A take-back that forgets the record goes on as an ordinary acquire of the new path. withMutation saves the
// state file under the new directory. Anchoring the paths once was weighed and not done: it changes how every
// relative caller's path is looked up (a working directory whose name is not valid UTF-8, a search permission taken
// from an ancestor, a working directory that cannot be read, a drive-relative Windows path), for a move no caller makes.
// #385 (7) keeps it so, a stated boundary; test/working-directory-premise.test.js is a lexical tripwire for it (a product
// source line that calls chdir by that name).
export function withMutation(gameDir, fn, options) {
  const retryMs = options?.retryMs ?? MUTEX_RETRY_MS;
  const timeoutMs = options?.timeoutMs ?? MUTEX_TIMEOUT_MS;
  const dir = mutexPath(gameDir);
  const mine = acquireMutex(dir, { ...waitBounds(timeoutMs, options?.hooks), retryMs, hooks: options?.hooks, onUnjudged: options?.onUnjudged });
  try {
    const result = fn(loadState(gameDir));
    saveState(gameDir, result.state);
    return result;
  } finally {
    releaseMutex(dir, mine, options?.hooks);
  }
}

export function runExclusive(gameDir, fn, options) {
  const retryMs = options?.retryMs ?? MUTEX_RETRY_MS;
  const timeoutMs = options?.timeoutMs ?? MUTEX_TIMEOUT_MS;
  fs.mkdirSync(gameDir, { recursive: true });
  const dir = mutexPath(gameDir);
  const mine = acquireMutex(dir, { ...waitBounds(timeoutMs, options?.hooks), retryMs, hooks: options?.hooks, onUnjudged: options?.onUnjudged });
  try {
    return fn();
  } finally {
    releaseMutex(dir, mine, options?.hooks);
  }
}

/**
 * The same identity-checked lock, under a caller-chosen name and around an async
 * body — for critical sections outside state mutation (publishing to the relay).
 * Sharing the primitive is the point: a second, hand-rolled lock would repeat the
 * TOCTOU and ownership mistakes this one was written to avoid.
 *
 * A lock whose owner is judged dead, or a directory left holding only dead
 * reclaimers' asides, is reclaimed in the round that judges it. A lock directory
 * without a usable pid is reclaimed once it is stale, MUTEX_STALE_MS after its last
 * change: a waiter meant to outlast one just made needs `timeoutMs` above that
 * threshold (one made earlier, only the time it has left).
 */
export async function withNamedLock(gameDir, name, fn, options) {
  const retryMs = options?.retryMs ?? MUTEX_RETRY_MS;
  const timeoutMs = options?.timeoutMs ?? MUTEX_TIMEOUT_MS;
  const dir = path.join(gameDir, name);
  const mine = acquireMutex(dir, { ...waitBounds(timeoutMs, options?.hooks), retryMs, hooks: options?.hooks, onUnjudged: options?.onUnjudged });
  try {
    return await fn();
  } finally {
    releaseMutex(dir, mine, options?.hooks);
  }
}

// 로컬 ps 호출 — 서버·네트워크와 무관하므로 sync 허용. pid는 재사용되지만
// (pid, 기동시각) 쌍은 사실상 유일하므로 owned 락의 identity로 쓴다.
const OWNED_TIMESTAMP = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( [1-9]|[12]\d|3[01]) ([0-2]\d):([0-5]\d):([0-5]\d) (\d{4})$/;
function validOwnedTimestamp(value) {
  const match = typeof value === 'string' && OWNED_TIMESTAMP.exec(value);
  if (!match) return false;
  const [, weekday, month, day, hour, minute, second, year] = match;
  const monthIndex = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'].indexOf(month);
  if (+year < 1970 || +hour > 23 || +day < 1) return false;
  const date = new Date(Date.UTC(+year, monthIndex, +day, +hour, +minute, +second));
  return date.getUTCFullYear() === +year && date.getUTCMonth() === monthIndex
    && date.getUTCDate() === +day && ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][date.getUTCDay()] === weekday;
}

function resolveOwnedStartTime(pid, probe) {
  if (probe === processStartTime || probe === ownedProcessStartTime) return ownedProcessStartTime(pid);
  const value = probe(pid);
  if (value == null || validOwnedIdentity(value)) return value;
  // Preserve the public raw-probe injection seam, but qualify it only after a
  // real matching platform read. Arbitrary/unavailable probe values fail closed.
  return value === processStartTime(pid) ? ownedProcessStartTime(pid) : null;
}

export function validOwnedIdentity(value) {
  if (typeof value !== 'string') return false;
  if (value.startsWith('utc-v1:')) return validOwnedTimestamp(value.slice(7));
  // The owned wire is exactly the Windows round-trip 'o' format. Shorter
  // fractions can denote the same instant but must never become a different PID
  // identity through string comparison; keep raw adapter flexibility separate.
  if (value.startsWith('win32-v1:')) return /\.\d{7}Z$/.test(value) && validWin32StartTime(value.slice(9));
  return false;
}

/** Parse only the exact canonical lifetime wire after a caller's bounded safe read.
 * Legacy and unknown formats return null; they cannot authorize a current owner.
 * #256: a `utc-v1` record may carry a fourth line, the Linux evidence; it is returned as
 * `evidence` only when present, so a three-line result keeps its exact shape. */
export function parseOwnedLockIdentity(text) {
  if (typeof text !== 'string') return null;
  const lines = text.split('\n');
  if ((lines.length !== 3 && lines.length !== 4) || !/^[1-9]\d*$/.test(lines[0])
    || !validOwnedIdentity(`${lines[1]}:${lines[2]}`)) return null;
  const pid = Number(lines[0]);
  if (!Number.isSafeInteger(pid)) return null;
  const startTime = `${lines[1]}:${lines[2]}`;
  if (lines.length === 3) return { pid, startTime };
  return recordedLinuxParts(startTime, lines[3]) ? { pid, startTime, evidence: lines[3] } : null;
}

// #255 S1 (moved here from tools/coach-evidence.js for #256, which re-exports it): pure
// parsers for the Linux identity evidence. Each returns null for anything it does not
// recognise exactly; the reader turns any null into "no extra evidence".
// /proc/<pid>/stat: comm (field 2) may contain spaces and parentheses, so fields are counted
// from the LAST ')' — the next token is field 3 and field 22 (starttime) is 19 tokens later.
export function parseProcStatStartTicks(text) {
  if (typeof text !== 'string') return null;
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const fields = text.slice(close + 1).trim().split(' ');
  const ticks = fields[19];
  return typeof ticks === 'string' && /^(?:0|[1-9]\d{0,19})$/.test(ticks) ? ticks : null;
}

// `readlink /proc/self/ns/<kind>` is `<kind>:[<inode>]`.
export function parseNsLink(text, kind) {
  const match = typeof text === 'string' ? /^([a-z_]+):\[(\d{1,20})\]$/.exec(text) : null;
  return match && match[1] === kind ? match[2] : null;
}

// /proc/self/status `NSpid:` lists this task's pid in every pid namespace from the one that
// mounted this procfs inward (proc(5)). Exactly one value, equal to our own pid, means this
// procfs resolves pids in our own namespace — the one `kill()` uses. Anything else (an
// ancestor's procfs, a kernel without NSpid) is null.
export function parseNsPid(statusText, selfPid) {
  const match = typeof statusText === 'string' ? /^NSpid:\t?(.*)$/m.exec(statusText) : null;
  if (!match) return null;
  const values = match[1].trim().split(/\s+/);
  return values.length === 1 && values[0] === String(selfPid) ? values[0] : null;
}

const BOOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function parseBootId(text) {
  const value = typeof text === 'string' ? text.trim() : '';
  return BOOT_ID.test(value) ? value : null;
}

// The Linux reading: the `utc-v1` lstart kept verbatim, then the scope the tick was read in
// (boot, the reader's own pid and time namespaces) and the start tick (/proc/<pid>/stat
// field 22). Coach handles store it whole (#255); lifetime locks store the lstart as their
// `utc-v1` identity and the rest as the evidence line (#256).
const LINUX_READING = /^linux-v1:([^;]+);boot=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12});pidns=(\d{1,20});timens=(\d{1,20}|none);start=(0|[1-9]\d{0,19})$/;
export function parseLinuxReading(value) {
  const match = typeof value === 'string' ? LINUX_READING.exec(value) : null;
  if (!match || !validOwnedIdentity(`utc-v1:${match[1]}`)) return null;
  return { lstart: match[1], boot: match[2], pidns: match[3], timens: match[4], start: match[5] };
}

// #255 S1 reader. Never null where `ownedProcessStartTime` is not: on Linux the extra
// evidence is best effort, and any missing piece returns the plain owned `utc-v1` value. A
// null at spawn would leave a coach child unbindable and a lock unacquirable
// (IDENTITY_UNAVAILABLE), so only the `ps` failure that already meant that may produce it.
// Order: tick, owned `ps`, tick again — a pid that changed between the two tick reads (or
// whose ticks cannot be read) gets no tick — then the reader's own scope. `bracketScope`
// (#256, lifetime locks) also reads the scope first and needs both scope reads to agree, so
// the ticks were read through one procfs that resolves this process's own pid namespace.
// #256: this process's own tick is read from /proc/self/stat. Field 22 depends only on the
// task and the reading task's time namespace, while a numeric /proc/<pid> path depends on
// which pid namespace the mounted procfs resolves.
export function createLinuxProcessStartTime({
  platform = process.platform, fsImpl = fs, ownedStartTimeOf = ownedProcessStartTime, selfPid = process.pid,
  bracketScope = false,
} = {}) {
  const readText = (file) => {
    try { return fsImpl.readFileSync(file, 'utf8'); } catch { return null; }
  };
  const absent = (read) => {
    try { read(); return false; } catch (error) { return error?.code === 'ENOENT'; }
  };
  const startTicks = (pid) => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    return parseProcStatStartTicks(readText(pid === selfPid ? '/proc/self/stat' : `/proc/${pid}/stat`));
  };
  const scope = () => {
    if (parseNsPid(readText('/proc/self/status'), selfPid) === null) return null;
    let pidns = null;
    try { pidns = parseNsLink(fsImpl.readlinkSync('/proc/self/ns/pid'), 'pid'); } catch { return null; }
    let timens = null;
    try {
      timens = parseNsLink(fsImpl.readlinkSync('/proc/self/ns/time'), 'time');
    } catch (error) {
      // `none` only when this kernel has no time namespaces at all (#256): every time
      // namespace file is missing. One link hidden while the others exist is no evidence.
      timens = error?.code === 'ENOENT'
        && absent(() => fsImpl.readlinkSync('/proc/self/ns/time_for_children'))
        && absent(() => fsImpl.readFileSync('/proc/self/timens_offsets', 'utf8'))
        ? 'none' : null;
    }
    const boot = parseBootId(readText('/proc/sys/kernel/random/boot_id'));
    return pidns && timens && boot ? { boot, pidns, timens } : null;
  };
  const sameScope = (a, b) => Boolean(a && b && a.boot === b.boot && a.pidns === b.pidns && a.timens === b.timens);
  return (pid) => {
    if (platform !== 'linux') return ownedStartTimeOf(pid);
    const before = bracketScope ? scope() : null;
    if (bracketScope && !before) return ownedStartTimeOf(pid) ?? null;
    const t1 = startTicks(pid);
    const value = ownedStartTimeOf(pid);
    if (typeof value !== 'string' || !value.startsWith('utc-v1:')) return value ?? null;
    const t2 = startTicks(pid);
    const where = t1 !== null && t1 === t2 ? scope() : null;
    if (!where || (bracketScope && !sameScope(before, where))) return value;
    return `linux-v1:${value.slice('utc-v1:'.length)};boot=${where.boot};pidns=${where.pidns};timens=${where.timens};start=${t1}`;
  };
}

// #256: the lifetime-lock reader. On Linux it is the #255 reading with the scope read before
// and after the ticks; elsewhere it is `ownedProcessStartTime` itself.
export const lifetimeProcessStartTime = createLinuxProcessStartTime({ bracketScope: true });

// #256 wire: the fourth line of a Linux lifetime-lock pid file is the Linux reading without
// its lstart (which is the third line). It is valid only under a `utc-v1` identity.
const LIFETIME_EVIDENCE = /^linux-v1:boot=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12};pidns=\d{1,20};timens=(?:\d{1,20}|none);start=(?:0|[1-9]\d{0,19})$/;
function lifetimeEvidenceOf(parts) {
  return `linux-v1:boot=${parts.boot};pidns=${parts.pidns};timens=${parts.timens};start=${parts.start}`;
}
function recordedLinuxParts(startTime, evidence) {
  if (typeof startTime !== 'string' || !startTime.startsWith('utc-v1:')) return null;
  if (typeof evidence !== 'string' || !LIFETIME_EVIDENCE.test(evidence)) return null;
  return parseLinuxReading(`linux-v1:${startTime.slice('utc-v1:'.length)};${evidence.slice('linux-v1:'.length)}`);
}

/**
 * #256: judge a lifetime record carrying the Linux evidence against ONE current reading (the
 * caller has already seen the pid answer kill(0)). Only a different start tick read in the
 * same pid and time namespaces is death: while the recorded owner lives, its pid namespace
 * and its time namespace stay allocated (so equal inode numbers name them), the pid names it
 * in that namespace, and field 22 is its fixed start_boottime shifted by that namespace's
 * fixed offset — the recorded tick exactly. boot_id is deliberately not a premise of death
 * (after a reboot the owner is dead anyway; requiring it would stop reclaiming reused pids),
 * only of the tick-based `alive` — except for the reader's own pid (`self`): only the reader
 * can be the owner there, and it cannot read another boot than the one it recorded. A pid
 * read in another pid namespace names another process: unknown. Everything else falls back
 * to the lstart rule without its mismatch = dead: equal text is `alive` (the pre-#256
 * evidence level), anything else unknown — a Linux lstart follows the wall clock.
 */
export function lifetimeIdentityStatus(recordedStartTime, evidence, current, { self = false } = {}) {
  const recorded = recordedLinuxParts(recordedStartTime, evidence);
  if (!recorded) return 'unknown';
  const reading = parseLinuxReading(current);
  if (reading && reading.pidns === recorded.pidns && reading.timens === recorded.timens) {
    if (reading.start !== recorded.start) return 'dead';
    if (reading.boot === recorded.boot) return 'alive';
    if (self) return 'dead';
  } else if (reading && reading.pidns !== recorded.pidns) {
    return 'unknown';
  }
  const owned = reading ? `utc-v1:${reading.lstart}` : current;
  return owned === recordedStartTime ? 'alive' : 'unknown';
}

// #256: the pid namespace kill() resolves pids in — this process's own, which it can never
// leave (a process's active pid namespace is fixed for life). The default readers read the
// `/proc/self/ns/pid` link once (no `ps`: the reclaim path judges up to three times) and keep
// only a readable answer; an injected reader answers with its own reading of this process.
let selfPidNamespace = null;
function readerPidNamespace(probe) {
  if (probe !== processStartTime && probe !== ownedProcessStartTime && probe !== lifetimeProcessStartTime) {
    return parseLinuxReading(resolveLifetimeReading(process.pid, probe))?.pidns ?? null;
  }
  if (process.platform !== 'linux') return null;
  if (selfPidNamespace === null) {
    try { selfPidNamespace = parseNsLink(fs.readlinkSync('/proc/self/ns/pid'), 'pid'); } catch { /* unknown this time */ }
  }
  return selfPidNamespace;
}

// The lifetime counterpart of `resolveOwnedStartTime`: the default readers read the lifetime
// reading, an injected probe may answer with an owned or a Linux reading, and a raw probe is
// qualified only after a real matching platform read.
function resolveLifetimeReading(pid, probe) {
  if (probe === processStartTime || probe === ownedProcessStartTime || probe === lifetimeProcessStartTime) {
    return lifetimeProcessStartTime(pid);
  }
  const value = probe(pid);
  if (value == null || validOwnedIdentity(value) || parseLinuxReading(value)) return value;
  return value === processStartTime(pid) ? lifetimeProcessStartTime(pid) : null;
}

/** Versioned identity for lifetime locks only; legacy processStartTime is unchanged. */
let ownedStartTime = null;
export function ownedProcessStartTime(pid) {
  ownedStartTime ??= cacheSelfOnWin32(readOwnedProcessStartTime);
  return ownedStartTime(pid);
}
// #257: the relay server's identity in the owned form, read with the legacy reader's `ps`
// timeout: moving the server off the legacy reader must not turn a slow read into a new null.
// Lock and coach readings keep their shorter bound — their callers run inside deadlines.
let serverStartTime = null;
export function serverProcessStartTime(pid) {
  serverStartTime ??= cacheSelfOnWin32((id) => readOwnedProcessStartTime(id, identityTimeoutMs));
  return serverStartTime(pid);
}
function readOwnedProcessStartTime(pid, timeoutMs = () => 3000) {
  if (process.platform === 'win32') {
    const stamp = win32ProcessStartTime(pid);
    return stamp === null ? null : `win32-v1:${stamp}`;
  }
  if (!['darwin', 'linux'].includes(process.platform)) return null;
  try {
    // The bound is computed inside the try: an exhausted caller deadline is an unreadable
    // start time (null), as for the legacy reader, not an exception.
    const value = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8', timeout: timeoutMs(), env: { ...process.env, TZ: 'UTC', LANG: 'C', LC_ALL: 'C' },
    }).trim();
    return validOwnedTimestamp(value) ? `utc-v1:${value}` : null;
  } catch { return null; }
}

/**
 * Owned 락(수명 보유 — `game/loop.lock.d/` 등)의 현재 기록을 읽는다. 락 경로가
 * 없을 때만 null이다. 기록이 partial/legacy/malformed/unreadable이면 존재는 하지만
 * identity를 증명할 수 없으므로 `{ alive:false, status:'unknown' }`을 돌려준다.
 * canonical 3줄 기록만 alive를 증명한다. 살아 있는 2줄 legacy는 unknown으로 보호한다.
 * 기존 호출자를 위해 pid/startTime/alive 필드는 그대로 유지하며, `alive`는
 * `ownedIdentityStatus`가 'alive'로 **긍정 증명**했을 때만 true다.
 */
export function readOwnedLock(gameDir, name, { processStartTime: startTimeOf = processStartTime } = {}) {
  const dir = path.join(gameDir, name);
  let pidFile;
  try {
    pidFile = readPidFile(dir);
  } catch {
    return { pid: null, startTime: null, alive: false, status: 'unknown' };
  }
  if (!pidFile) {
    if (!inodeKey(dir)) return null;
    return { pid: null, startTime: null, alive: false, status: 'unknown' };
  }
  if (pidFile.pid === null || pidFile.startTime === null) {
    return {
      pid: pidFile.pid,
      startTime: pidFile.startTime,
      alive: false,
      status: 'unknown',
    };
  }
  const status = ownedIdentityStatus(pidFile.pid, pidFile.startTime, startTimeOf, pidFile.evidence ?? null);
  return {
    pid: pidFile.pid,
    startTime: pidFile.startTime,
    alive: status === 'alive',
    status,
  };
}

function installOwnedLock(dir, identity, hooks, state) {
  const { startTime, evidence } = identity;
  const separator = startTime.indexOf(':');
  const content = `${process.pid}\n${startTime.slice(0, separator)}\n${startTime.slice(separator + 1)}`
    + (evidence ? `\n${evidence}` : '');
  const mine = installMutex(dir, content, hooks, state);
  return mine ? { dir, pid: process.pid, startTime, dev: mine.dev, ino: mine.ino } : null;
}

/**
 * 기존 mkdir+pid 원시를 수명 보유(lifetime-owned) 락으로 확장한다: 기록은
 * pid 파일 한 개에 `pid\nutc-v1\nUTC timestamp` 3줄뿐(Linux에서 증거를 읽었으면 #256
 * 증거 줄을 더한 4줄; 비재귀 rmdir 계약을 지키기 위해
 * 그 외 파일은 절대 만들지 않는다), staleness는 mtime이 아니라 `readOwnedLock`의
 * `alive` 판정 하나로만 결정된다 — 살아 있는 소유자는 시간이 얼마나 지나도
 * 회수되지 않는다. 죽은 것으로 판정되면 기존 reclaim 경로(inode 검증
 * unlink+rmdir)를 그대로 재사용해 회수하고 한 번만 재시도한다.
 *
 * 자기 자신의 startTime을 mkdir보다 먼저 확인한다: ps 실패로 null이면 identity를
 * 세울 수 없으므로 디렉터리·pid 파일을 아예 만들지 않고 실패한다. `LOCKED`와
 * 혼동되지 않도록 별도 코드(`IDENTITY_UNAVAILABLE`)로 던진다 — 상대측 회수 로직이
 * "내가 owner인데 락을 못 세웠다"를 "누가 락을 쥐고 있다"와 구별할 수 있어야 한다.
 */
export function acquireOwnedLock(gameDir, name, { processStartTime: startTimeOf = processStartTime, hooks } = {}) {
  const dir = path.join(gameDir, name);
  // #256: a Linux reading is split into the `utc-v1` identity every caller compares as text
  // and the evidence line only `ownedIdentityStatus` reads. An owned reading is written as
  // the three-line record it always was.
  const reading = resolveLifetimeReading(process.pid, startTimeOf);
  const linux = parseLinuxReading(reading);
  const identity = linux
    ? { startTime: `utc-v1:${linux.lstart}`, evidence: lifetimeEvidenceOf(linux) }
    : { startTime: reading, evidence: null };
  if (!validOwnedIdentity(identity.startTime)) {
    const error = new Error('IDENTITY_UNAVAILABLE');
    error.code = 'IDENTITY_UNAVAILABLE';
    throw error;
  }
  sweepDeadTmpDirs(dir);
  const state = { tmp: null, mine: null };
  try {
    // fail-closed 정책: 이미 존재하는 dir는 rename으로 덮지 않고 먼저 판정한다(빈 dir·unknown 기록은 LOCKED).
    if (!inodeKey(dir)) {
      const handle = installOwnedLock(dir, identity, hooks, state);
      if (handle) return handle;
    }
    // pid 파일 없이 회수 aside만 남은 디렉터리는 죽은 회수자의 잔해다(보유 중이 아니다).
    const seen = mutexIdentity(dir);
    if (seen && !seen.pidFile && reclaimAsideLeftovers(dir, seen) === true) {
      const handle = installOwnedLock(dir, identity, hooks, state);
      if (handle) return handle;
    }
    const owner = readOwnedLock(gameDir, name, { processStartTime: startTimeOf });
    if (!owner || owner.status !== 'dead') throwLocked();
    if (!reclaimOwnedMutex(dir, startTimeOf, hooks)) throwLocked();
    const handle = installOwnedLock(dir, identity, hooks, state);
    if (!handle) throwLocked();
    return handle;
  } finally {
    if (state.tmp) removeTmpDir(state.tmp);
  }
}

// #192 I5: exactly the identity checks `releaseOwnedLock` itself performs (same inode, pid
// file pid and startTime match), exposed as a pure boolean so a caller can re-validate that
// a long-held `handle` is still this process's own lock before trusting it for something
// consequential (e.g. game-loop.js's `requestStop` writing a coach-runtime-closure receipt)
// — without releasing anything.
export function verifyOwnedLock(handle) {
  if (!handle) return false;
  const current = mutexIdentity(handle.dir);
  const pidFile = current?.pidFile;
  return Boolean(
    sameInode(handle, current)
    && pidFile
    && pidFile.pid === handle.pid
    && pidFile.startTime === handle.startTime,
  );
}

export function releaseOwnedLock(handle, { waitMs } = {}) {
  const current = mutexIdentity(handle.dir);
  const pidFile = current?.pidFile;
  if (
    !sameInode(handle, current)
    || !pidFile
    || pidFile.pid !== handle.pid
    || pidFile.startTime !== handle.startTime
  ) return;
  if (!unlinkStalePidFileLegacy(handle.dir, pidFile)) return;
  removeDeletedLockDir(handle.dir, handle, { waitMs });
}
