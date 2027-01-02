import fs from 'node:fs';
import path from 'node:path';
import { lstatExact, fstatExact } from '../shared/exact-stat.js';

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function ensureDir(dirPath) {
  const st = lstatOrNull(dirPath);
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw coded('UNSAFE_PATH', `${dirPath}는 안전한 디렉터리가 아닙니다.`);
    }
    fs.chmodSync(dirPath, DIR_MODE);
    return;
  }
  fs.mkdirSync(dirPath, { recursive: true, mode: DIR_MODE });
  const created = fs.lstatSync(dirPath);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw coded('UNSAFE_PATH', `${dirPath}는 안전한 디렉터리가 아닙니다.`);
  }
  fs.chmodSync(dirPath, DIR_MODE);
}

function assertRegularFileOrAbsent(filePath) {
  const st = lstatOrNull(filePath);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw coded('UNSAFE_PATH', `${filePath}는 안전한 일반 파일이 아닙니다.`);
  }
}

function openNoFollow(filePath, flags, mode) {
  return fs.openSync(filePath, flags | NOFOLLOW, mode);
}

export function writeTextSecure(filePath, text) {
  ensureDir(path.dirname(filePath));
  assertRegularFileOrAbsent(filePath);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  let fd;
  try {
    fd = openNoFollow(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      FILE_MODE,
    );
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(tmpPath, FILE_MODE);
    fs.renameSync(tmpPath, filePath);
    fs.chmodSync(filePath, FILE_MODE);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* close best-effort */ }
    }
    try { fs.unlinkSync(tmpPath); } catch { /* leftover tmp is harmless */ }
    throw error;
  }
}

export function writeJsonSecure(filePath, obj) {
  writeTextSecure(filePath, JSON.stringify(obj));
}

// A rename (or unlink) is durable only once its directory entry is: writeTextSecure fsyncs the
// file's bytes before the rename, but the rename itself survives a power loss only after the
// directory is fsynced. Opt-in, for the places where a later irreversible step (consuming the
// evidence that could redo the write) must not outrun the write. Windows cannot open a
// directory for fsync from Node; that is reported as `{ synced: false }` rather than failing
// every caller there, and leaves the POSIX contract untouched. Any POSIX failure throws.
export function syncDirectory(dirPath, { fsImpl = fs, platform = process.platform } = {}) {
  if (platform === 'win32') return { synced: false, reason: 'win32' };
  const st = fsImpl.lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw coded('UNSAFE_PATH', `${dirPath}는 안전한 디렉터리가 아닙니다.`);
  }
  let fd;
  try {
    fd = fsImpl.openSync(dirPath, fs.constants.O_RDONLY | NOFOLLOW | (fs.constants.O_DIRECTORY ?? 0));
    fsImpl.fsyncSync(fd);
  } finally {
    if (fd !== undefined) {
      try { fsImpl.closeSync(fd); } catch { /* fsync result already known */ }
    }
  }
  return { synced: true };
}

export function readJsonSecure(filePath) {
  assertRegularFileOrAbsent(filePath);
  const fd = openNoFollow(filePath, fs.constants.O_RDONLY);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw coded('UNSAFE_PATH', `${filePath}는 안전한 일반 파일이 아닙니다.`);
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

function lastNewlineOffset(buffer) {
  for (let i = buffer.length - 1; i >= 0; i -= 1) {
    if (buffer[i] === 0x0a) return i;
  }
  return -1;
}

export function appendJsonl(filePath, record) {
  ensureDir(path.dirname(filePath));
  assertRegularFileOrAbsent(filePath);
  const line = `${JSON.stringify(record)}\n`;
  let fd;
  try {
    try {
      fd = openNoFollow(filePath, fs.constants.O_RDWR);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      fd = openNoFollow(
        filePath,
        fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL,
        FILE_MODE,
      );
    }
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw coded('UNSAFE_PATH', `${filePath}는 안전한 일반 파일이 아닙니다.`);
    let size = st.size;
    if (size > 0) {
      // Walk back a window at a time until a newline turns up. Scanning one
      // 64KiB window and giving up truncated a longer torn line to a point that
      // was still mid-line, which left the file corrupt instead of repairing it.
      const window = 64 * 1024;
      let end = size;
      let recovered = null;
      let complete = false;
      while (end > 0) {
        const chunk = Math.min(window, end);
        const buf = Buffer.alloc(chunk);
        fs.readSync(fd, buf, 0, chunk, end - chunk);
        if (end === size && buf[buf.length - 1] === 0x0a) {
          complete = true;
          break;
        }
        const nl = lastNewlineOffset(buf);
        if (nl !== -1) {
          recovered = end - chunk + nl + 1;
          break;
        }
        end -= chunk;
      }
      if (!complete) {
        // No newline anywhere means the whole file is one torn line.
        size = recovered ?? 0;
        fs.ftruncateSync(fd, size);
      }
    }
    fs.writeSync(fd, line, size, 'utf8');
    fs.fsyncSync(fd);
    fs.fchmodSync(fd, FILE_MODE);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function readJsonl(filePath) {
  // O_NOFOLLOW instead of lstat-then-read: the check and the read are the same
  // syscall, so the path cannot become a symlink in between.
  let fd;
  let raw;
  try {
    // O_NONBLOCK so a FIFO is refused by the fstat below instead of blocking
    // forever waiting for a writer; on a regular file it changes nothing.
    fd = openNoFollow(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    if (error.code === 'ELOOP' || error.code === 'EMLINK' || error.code === 'EISDIR') {
      throw coded('UNSAFE_PATH', `${filePath}는 안전한 일반 파일이 아닙니다.`);
    }
    throw error;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw coded('UNSAFE_PATH', `${filePath}는 안전한 일반 파일이 아닙니다.`);
    raw = fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  const rows = [];
  const parts = raw.split('\n');
  const last = parts[parts.length - 1];
  const complete = last === '' ? parts.slice(0, -1) : parts.slice(0, -1);
  for (const part of complete) {
    if (part.length === 0) continue;
    rows.push(JSON.parse(part));
  }
  return rows;
}

function assertSafeSegment(segment) {
  if (typeof segment !== 'string' || segment.length === 0) {
    throw coded('BAD_SEGMENT', '경로 세그먼트가 비어 있습니다.');
  }
  if (segment === '.' || segment === '..') {
    throw coded('BAD_SEGMENT', `경로 세그먼트가 허용되지 않습니다: ${segment}`);
  }
  if (path.isAbsolute(segment)) {
    throw coded('BAD_SEGMENT', `절대 경로 세그먼트는 허용되지 않습니다: ${segment}`);
  }
  if (segment.includes('\0') || segment.includes('/') || segment.includes('\\')) {
    throw coded('BAD_SEGMENT', `경로 세그먼트에 구분자가 있습니다: ${segment}`);
  }
}

// Identities are exact (#308): a Number-valued ino past 2^53 (Windows) can match a replacement.
function inspectDirectory(dirPath) {
  const st = lstatExact(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw coded('UNSAFE_PATH', `${dirPath}는 안전한 디렉터리가 아닙니다.`);
  }
  return { path: dirPath, dev: st.dev, ino: st.ino };
}

function walkAncestors(root, dirSegments) {
  const ancestors = [inspectDirectory(root)];
  let current = root;
  for (const segment of dirSegments) {
    current = path.join(current, segment);
    ancestors.push(inspectDirectory(current));
  }
  return ancestors;
}

function reinspectAncestors(ancestors) {
  for (const ancestor of ancestors) {
    const st = lstatExact(ancestor.path);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw coded('UNSAFE_PATH', `${ancestor.path}는 안전한 디렉터리가 아닙니다.`);
    }
    if (st.dev !== ancestor.dev || st.ino !== ancestor.ino) {
      throw coded('UNSAFE_PATH', `${ancestor.path}가 열기 이후 교체되었습니다.`);
    }
  }
}

// A stat (lstat before the open, fstat after it) that a contained read may proceed on.
function assertSafeRegularStat(st, filePath, maxBytes) {
  if (st.isSymbolicLink() || !st.isFile()) throw coded('UNSAFE_PATH', `${filePath}는 안전한 일반 파일이 아닙니다.`);
  if (st.nlink !== 1) throw coded('UNSAFE_PATH', `${filePath}는 단일 링크 파일이 아닙니다.`);
  if (st.size > maxBytes) throw coded('TOO_LARGE', `${filePath}가 maxBytes를 초과합니다.`);
}

function mapOpenError(error, filePath) {
  if (error?.code === 'ELOOP' || error?.code === 'EMLINK' || error?.code === 'EISDIR') {
    return coded('UNSAFE_PATH', `${filePath}는 안전한 일반 파일이 아닙니다.`);
  }
  return error;
}

function uniqueTmpPath(dir, destName) {
  return path.join(dir, `.${destName}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
}

function unlinkTmpIfOurs(tmpPath, tmpId, ancestors) {
  try {
    reinspectAncestors(ancestors);
    const st = lstatExact(tmpPath);
    if (st.isSymbolicLink() || !st.isFile()) return;
    if (st.dev !== tmpId.dev || st.ino !== tmpId.ino) return;
    fs.unlinkSync(tmpPath);
  } catch {
    /* best-effort: never unlink through a replaced ancestor */
  }
}

/**
 * Read a file under `root` by single-component segments.
 * Inspect-open-reinspect is not complete containment (Node has no openat).
 */
export function openContained(root, segments, options = {}) {
  return readContained(root, segments, options).bytes;
}

/**
 * `openContained`, with the identity of the very file the bytes came from: `{ bytes, stat }`, `stat` being the open
 * descriptor's exact stat (bigint `dev`, `ino`, times in ns). `whileOpen`, when given, is called once the bytes are
 * read and before the descriptor is closed: while it runs, the file's identity cannot pass to another file.
 */
export function readContained(root, segments, { maxBytes, whileOpen } = {}) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw coded('BAD_SEGMENT', '경로 세그먼트가 비어 있습니다.');
  }
  for (const segment of segments) assertSafeSegment(segment);
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw coded('TOO_LARGE', 'maxBytes가 올바르지 않습니다.');
  }

  const dirSegments = segments.slice(0, -1);
  const ancestors = walkAncestors(root, dirSegments);
  const filePath = path.join(root, ...segments);

  // Preinspection BEFORE any open: only a regular, single-link, non-symlink entry within the
  // byte bound is opened at all — a FIFO, a device, a directory, a link or a hard link is
  // refused here without being opened, so nothing can block this process on it. ENOENT keeps
  // its meaning for callers (absence), unchanged.
  let before;
  try {
    before = lstatExact(filePath);
  } catch (error) {
    throw mapOpenError(error, filePath);
  }
  assertSafeRegularStat(before, filePath, maxBytes);

  let fd;
  try {
    try {
      // O_NOFOLLOW|O_NONBLOCK: an entry replaced between the preinspection and this open (the
      // race the preinspection alone cannot close) is opened without blocking — a FIFO without
      // a writer included — and refused by the fstat recheck below. On a regular file the
      // flag changes nothing. Windows has neither flag (0) nor FIFOs; the lstat/fstat type
      // checks carry the contract there.
      fd = openNoFollow(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    } catch (error) {
      throw mapOpenError(error, filePath);
    }
    const st = fstatExact(fd);
    assertSafeRegularStat(st, filePath, maxBytes);
    if (st.dev !== before.dev || st.ino !== before.ino) {
      throw coded('UNSAFE_PATH', `${filePath}가 읽는 중 교체되었습니다.`);
    }
    reinspectAncestors(ancestors);
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    const out = { bytes: buf.subarray(0, offset), stat: st };
    whileOpen?.(out);
    return out;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// A proof read taken while the game goes on (#648): the engine's own processes replace state.json and the hand records
// by rename, so one read can meet the replacement — the file looked at is not the one opened, or the one opened has
// lost its name (UNSAFE_PATH); on Windows the name can also be missing or held for a moment (ENOENT, EPERM, EACCES,
// EBUSY). Such a read is taken again from the start, every check with it: at most REPLACED_READ_TRIES reads with
// REPLACED_READ_WAIT_MS between them (8 ms of waiting; Windows may stretch a wait to a timer tick). What still fails
// on the last read is thrown as `openContained` threw it: a link or a hard link stays refused. A file that is really
// not there (its directory lists neither it nor a writer's staging file for it) is read once and costs no wait.
export const REPLACED_READ_TRIES = 5;
const REPLACED_READ_WAIT_MS = 2;
const REPLACED_READ_CODES = new Set(['UNSAFE_PATH', 'ENOENT', 'EPERM', 'EACCES', 'EBUSY']);
const replacedReadWait = new Int32Array(new SharedArrayBuffer(4));

// Whether a name that just read as missing is being written: the directory lists it again, or lists the file a writer
// renames onto it (`<name>.<pid>.tmp`, engine/state.js writeJsonAtomic).
function beingReplaced(filePath) {
  const name = path.basename(filePath);
  try {
    return fs.readdirSync(path.dirname(filePath))
      .some((entry) => entry === name || (entry.startsWith(`${name}.`) && entry.endsWith('.tmp')));
  } catch {
    return false;
  }
}

export function openContainedSettled(root, segments, options) {
  for (let tries = 1; ; tries += 1) {
    try {
      return openContained(root, segments, options);
    } catch (error) {
      if (tries >= REPLACED_READ_TRIES || !REPLACED_READ_CODES.has(error?.code)
        || (error.code === 'ENOENT' && !beingReplaced(path.join(root, ...segments)))) throw error;
      Atomics.wait(replacedReadWait, 0, 0, REPLACED_READ_WAIT_MS);
    }
  }
}

/**
 * Write `bytes` under `root` by single-component segments.
 * `create` uses link(tmp, dest) (EEXIST → EXISTS); `replace` uses rename.
 * Once the new bytes are staged and synced, the staged file is opened again by its name and read: it must be the file
 * written, with that one name and exactly the bytes written, unchanged while it was read. `beforeRename`, when given,
 * is called next (if it throws, nothing is published, the failed write is cleaned up as below and its error is
 * thrown); then,
 * right before the link or the rename, the staging name must still be that very file, unchanged since it was read
 * (the ancestors looked at again, then one look at the name: not a link, same identity, one name, same size and
 * times). If not (`STAGING_CHANGED`), nothing is published. (So what `beforeRename` checks last is followed only by
 * those lookups and the publication. A change to bytes of the staged file already read back that keeps its identity,
 * size and both times — a tool that sets the times back, or a write within one tick of a coarse clock — is not seen.)
 * A write that fails removes its staging name while the staged file is still open (so that its identity cannot have
 * passed to another file), and only if the name is still that file's in an unchanged directory. If it was not removed,
 * the file is emptied only on a new look: its directory swapped (through the descriptor, if it has one link), or its
 * name still its own with one link — never a file that has another name, nor one that someone else moved or renamed
 * over in an unchanged directory. Each removal or emptying follows right after the look it is taken on (the looks and
 * the emptying are separate calls: a change that lands once those looks have begun may be missed).
 */
export function writeContained(root, segments, bytes, { mode, beforeRename } = {}) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw coded('BAD_SEGMENT', '경로 세그먼트가 비어 있습니다.');
  }
  for (const segment of segments) assertSafeSegment(segment);
  if (mode !== 'create' && mode !== 'replace') {
    throw coded('BAD_MODE', `writeContained mode가 올바르지 않습니다: ${mode}`);
  }

  const dirSegments = segments.slice(0, -1);
  const ancestors = walkAncestors(root, dirSegments);
  const destPath = path.join(root, ...segments);
  const destDir = dirSegments.length === 0 ? root : path.join(root, ...dirSegments);
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes));
  const tmpPath = uniqueTmpPath(destDir, segments[segments.length - 1]);

  let fd;
  let tmpId;
  let published = false;
  const closeFd = () => {
    if (fd === undefined) return;
    try { fs.closeSync(fd); } catch { /* close best-effort */ }
    fd = undefined;
  };
  // A write that failed. The staged file stays open throughout (so that its identity cannot pass to another file), and
  // each step that removes or empties is taken on looks made right before it, never on a look made before an earlier
  // step:
  // - the directory unchanged and the name still the staged file's → the name is removed;
  // - not removed: the descriptor's own link count first (a name lookup may report a made-up count on some systems),
  //   then a new look at where the file is, and the emptying right after it — when the descriptor has one link and
  //   either the directory has been swapped (its name can no longer be reached, as on main) or the name is still the
  //   staged file's with one link;
  // - anything else (in an unchanged directory, a name that someone else moved, renamed over or removed; another name;
  //   a look that cannot tell) → closed untouched.
  // (The looks and the emptying are separate calls: a change that lands once the looks it is decided on have begun —
  // a second name, a move, a directory put back — and before the emptying may be missed.)
  const lookAtStaging = () => {
    try { reinspectAncestors(ancestors); } catch (error) {
      // (A directory that is not the one written in — replaced, moved away, no longer a directory — is a swap; a look
      // that fails for another reason cannot tell.)
      const swapped = error?.code === 'UNSAFE_PATH' || error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
      return swapped ? { swapped: true } : { unknown: true };
    }
    if (!tmpId) return { unknown: true };
    try {
      const st = lstatExact(tmpPath);
      if (!st.isSymbolicLink() && st.isFile() && st.dev === tmpId.dev && st.ino === tmpId.ino) return { ours: true, alone: st.nlink === 1 };
    } catch { /* not its own any more */ }
    return { other: true };
  };
  const cleanUp = () => {
    if (fd === undefined) return;
    let removed = false;
    if (lookAtStaging().ours) { try { fs.unlinkSync(tmpPath); removed = true; } catch { /* looked at again below */ } }
    if (!removed) {
      let alone = false;
      try { alone = fstatExact(fd).nlink === 1; } catch { /* left as it is */ }
      const look = alone ? lookAtStaging() : null;
      if (look && (look.swapped || (look.ours && look.alone))) {
        try { fs.ftruncateSync(fd, 0); } catch { /* best-effort neutralize */ }
        try { fs.fsyncSync(fd); } catch { /* fsync may be the injected failure */ }
      }
    }
    closeFd();
  };
  try {
    try {
      fd = openNoFollow(
        tmpPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
        FILE_MODE,
      );
    } catch (error) {
      throw mapOpenError(error, tmpPath);
    }
    const opened = fstatExact(fd);
    tmpId = { dev: opened.dev, ino: opened.ino };
    fs.writeFileSync(fd, buf);
    fs.fchmodSync(fd, FILE_MODE);
    fs.fsyncSync(fd);
    // (A directory swapped meanwhile is told as such, before the staged file is looked for through it.)
    reinspectAncestors(ancestors);
    const read = assertStaged(tmpPath, tmpId, buf);
    beforeRename?.();
    reinspectAncestors(ancestors);
    assertStagedStill(tmpPath, read);
    if (mode === 'replace') {
      fs.renameSync(tmpPath, destPath);
      published = true;
      tmpId = undefined;
    } else {
      try {
        fs.linkSync(tmpPath, destPath);
      } catch (error) {
        if (error.code === 'EEXIST') {
          throw coded('EXISTS', `${destPath}가 이미 있습니다.`);
        }
        throw error;
      }
      published = true;
      unlinkTmpIfOurs(tmpPath, tmpId, ancestors);
      tmpId = undefined;
    }
    closeFd();
  } catch (error) {
    if (published) closeFd();
    else cleanUp();
    throw error;
  }
}

const stagingChanged = (tmpPath, cause) => {
  const error = coded('STAGING_CHANGED', `${tmpPath}가 쓴 파일이 아닙니다.`);
  if (cause) error.cause = cause;
  return error;
};
// The staging name is still the file written — the same file, with that one name and exactly the bytes written, not
// changed while it was read: it is opened again (not followed if it is a link, where the platform can say so) and
// read. Anything else is `STAGING_CHANGED`. Returns the file's exact stat once read.
function assertStaged(tmpPath, tmpId, bytes) {
  let fd;
  try {
    try { fd = openNoFollow(tmpPath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0)); } catch (error) { throw stagingChanged(tmpPath, error); }
    const st = fstatExact(fd);
    if (!st.isFile() || st.dev !== tmpId.dev || st.ino !== tmpId.ino || st.nlink !== 1 || st.size !== bytes.length) throw stagingChanged(tmpPath);
    const read = Buffer.alloc(bytes.length + 1);
    let offset = 0;
    while (offset < read.length) {
      const n = fs.readSync(fd, read, offset, read.length - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    if (offset !== bytes.length || !read.subarray(0, offset).equals(bytes)) throw stagingChanged(tmpPath);
    const after = fstatExact(fd);
    if (!sameStaged(after, st)) throw stagingChanged(tmpPath);
    return after;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* close best-effort */ } }
  }
}
// The same file, unwritten: identity, one name, size and times.
function sameStaged(now, read) {
  return now.isFile() && now.dev === read.dev && now.ino === read.ino && now.nlink === 1 && now.size === read.size
    && now.mtimeNs === read.mtimeNs && now.ctimeNs === read.ctimeNs;
}
// Right before the publication: one look at the staging name (not followed): still the file read, unchanged since.
function assertStagedStill(tmpPath, read) {
  let now;
  try { now = lstatExact(tmpPath); } catch (error) { throw stagingChanged(tmpPath, error); }
  if (now.isSymbolicLink() || !sameStaged(now, read)) throw stagingChanged(tmpPath);
}
