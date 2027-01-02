// The files of the user's solver cache folder (tools/solver-cache-dir.js) that hold one checked content each under a 64-character
// key: the preflop results (tools/preflop-cache.js), what the decisions of each lose (tools/preflop-node-loss-cache.js) and the preflop
// solver's factors (tools/preflop-factors-cache.js). A `kind` says which: { root, magic, version, maxFiles, maxContentBytes }, `root` the path of its folder from the cache folder.
//
//   <dir>/<root>/<first two characters of the key>/<key>.bin
//   magic (4 characters), version (u32 LE), the key (32 bytes), the SHA-256 of the content (32 bytes), the content's length
//   (two u32 LE, low then high), the content.
//
// Several study services (one per store) may share the folder: a file is written under a temporary name and renamed, so a
// half-written one is never seen, and a file one of them removes is a miss to the other. Anything in it may be deleted at any time.
//
// A read is a hit only when every check holds: a regular file of at most the largest size its kind can have, this magic and
// version, the key of its address, the content's length and SHA-256, and what its reader asks of the content. A file of this kind
// and version that fails one is removed (a failed removal is ignored) and is a miss. A file of another magic or version, one too
// large, one that changed while it was read (the read goes by the size its open descriptor gives, and one byte past it, never
// further), and a read that fails are misses that remove nothing. A write does not replace a file of another magic or version or one
// it cannot read, and the pruning of the oldest neither counts nor removes one; a file too large that begins as one of this kind and
// version is treated as one by both (replaced, or pruned in turn).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { solverCacheDir } from './solver-cache-dir.js';

const HEADER = 80;
const KEY = /^[0-9a-f]{64}$/;

// Opening never waits: a FIFO put at the address meanwhile is opened at once (and is not a regular file), where a plain open
// would wait for a writer. (O_NONBLOCK is 0 where there is none, as on Windows; on a regular file it changes nothing.)
const READ_NOW = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);

export const isCacheKey = (key) => typeof key === 'string' && KEY.test(key);
const rootOf = (kind, dir) => path.join(dir, kind.root);

/** The file of a key, or null for anything that is not one. (A folder that is no path throws, as `path.join` does.) */
export function contentFileOf(kind, key, { dir = solverCacheDir() } = {}) {
  return isCacheKey(key) ? path.join(rootOf(kind, dir), key.slice(0, 2), `${key}.bin`) : null;
}

function envelope(kind, key, content) {
  const out = Buffer.alloc(HEADER + content.length);
  out.write(kind.magic, 0, 'latin1');
  out.writeUInt32LE(kind.version, 4);
  Buffer.from(key, 'hex').copy(out, 8);
  crypto.createHash('sha256').update(content).digest().copy(out, 40);
  out.writeUInt32LE(content.length % 2 ** 32, 72);
  out.writeUInt32LE(Math.floor(content.length / 2 ** 32), 76);
  Buffer.from(content.buffer, content.byteOffset, content.byteLength).copy(out, HEADER);
  return out;
}

/**
 * The bytes of the file, read by what its open descriptor says and no further: a regular file of at most `most` bytes, read to
 * the size the descriptor gave and one byte past it. A file replaced or grown after it was looked at is so read at most one byte
 * past that size, and is null (a miss), as one that shrank meanwhile is. Throws what the file system throws. `seen` is told which
 * file was read: its device and exact inode, as the descriptor says (bigint: as numbers, inodes past 2 ** 53 — Windows file
 * ids — may be alike for different files).
 */
function readBounded(file, most, fsApi, seen = {}) {
  const fd = fsApi.openSync(file, READ_NOW);
  try {
    const stat = fsApi.fstatSync(fd, { bigint: true });
    seen.dev = stat.dev;
    seen.ino = stat.ino;
    const size = Number(stat.size);
    if (!stat.isFile() || size > most) return null;
    const bytes = Buffer.alloc(size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = fsApi.readSync(fd, bytes, length, bytes.length - length, length);
      if (read === 0) break;
      length += read;
    }
    return length === size ? bytes.subarray(0, length) : null;
  } finally { try { fsApi.closeSync(fd); } catch { /* nothing more to do */ } }
}

/**
 * Removes the file at `file` only while it is the one `seen` was told of (its device and exact inode, by an open descriptor's
 * record, as when it was looked at). Another study service may have put its file at the address meanwhile: that one stays.
 * (What is left is, at worst, a content removed that is made again — the cache may be cleared at any time: one put there
 * between this look and the removal, and one put there once the file looked at was removed, which may be given its freed
 * inode, as Linux's file systems do.) Throws nothing.
 */
function removeIfSame(file, seen, fsApi) {
  try {
    const fd = fsApi.openSync(file, READ_NOW);
    let now;
    try { now = fsApi.fstatSync(fd, { bigint: true }); } finally { try { fsApi.closeSync(fd); } catch { /* nothing more to do */ } }
    if (now.dev === seen.dev && now.ino === seen.ino) fsApi.unlinkSync(file);
  } catch { /* another service, or nothing to remove */ }
}

const fileOrNone = (kind, key, dir) => { try { return contentFileOf(kind, key, { dir }); } catch { return null; } };

/**
 * What `take(content, sha256)` makes of the content of that key and its SHA-256 (hex), or null (a miss). Never throws. `take` gives
 * null, or throws, for a content that is not what the key stands for: the file is then removed, as one that fails a check of its own is.
 */
export function readContent(kind, key, take, { dir = solverCacheDir(), fsApi = fs } = {}) {
  const file = fileOrNone(kind, key, dir);
  if (file === null) return null;
  let bytes;
  const seen = {};
  try {
    const stat = fsApi.lstatSync(file);
    if (!stat.isFile() || stat.size > HEADER + kind.maxContentBytes) return null;
    bytes = readBounded(file, HEADER + kind.maxContentBytes, fsApi, seen);
  } catch { return null; }
  if (bytes === null) return null;
  if (bytes.length < 8 || bytes.toString('latin1', 0, 4) !== kind.magic || bytes.readUInt32LE(4) !== kind.version) return null;
  // Only the file that was read and failed is removed: the address is looked at again just before, by the record of an open
  // descriptor as the read was (a path's record may give another device, as on Windows).
  const drop = () => { removeIfSame(file, seen, fsApi); return null; };
  if (bytes.length < HEADER || bytes.toString('hex', 8, 40) !== key) return drop();
  const length = bytes.readUInt32LE(72) + bytes.readUInt32LE(76) * 2 ** 32;
  if (length !== bytes.length - HEADER) return drop();
  const content = bytes.subarray(HEADER);
  if (!crypto.createHash('sha256').update(content).digest().equals(bytes.subarray(40, 72))) return drop();
  let taken;
  try { taken = take(new Uint8Array(content.buffer, content.byteOffset, content.byteLength), bytes.toString('hex', 40, 72)); } catch { return drop(); }
  return taken ?? drop();
}

/**
 * Whether the file there is one of this kind and version (its first 8 bytes), or there is none. `seen` is told which file
 * was looked at (as readBounded tells it).
 */
function oursOrNone(kind, file, fsApi, seen = {}) {
  let fd;
  try { fd = fsApi.openSync(file, READ_NOW); } catch (error) { return error?.code === 'ENOENT' ? null : false; }
  try {
    const stat = fsApi.fstatSync(fd, { bigint: true });
    seen.dev = stat.dev;
    seen.ino = stat.ino;
    const head = Buffer.alloc(8);
    return fsApi.readSync(fd, head, 0, 8, 0) === 8 && head.toString('latin1', 0, 4) === kind.magic && head.readUInt32LE(4) === kind.version;
  } catch { return false; } finally { try { fsApi.closeSync(fd); } catch { /* nothing more to do */ } }
}

/** Every file of this kind and version in its folder with its time and which file it was, oldest first. */
function contentFiles(kind, root, fsApi) {
  const out = [];
  let folders = [];
  try { folders = fsApi.readdirSync(root); } catch { return out; }
  for (const folder of folders) {
    if (!/^[0-9a-f]{2}$/.test(folder)) continue;
    let names = [];
    try { names = fsApi.readdirSync(path.join(root, folder)); } catch { continue; }
    for (const name of names) {
      if (!/^[0-9a-f]{64}\.bin$/.test(name)) continue;
      const file = path.join(root, folder, name);
      let at;
      try { const stat = fsApi.lstatSync(file); if (!stat.isFile()) continue; at = stat.mtimeMs; } catch { continue; /* gone meanwhile */ }
      // (not a file of another kind or version, nor one that could not be read)
      const seen = {};
      if (oursOrNone(kind, file, fsApi, seen) === true) out.push({ file, at, seen });
    }
  }
  return out.sort((a, b) => a.at - b.at || (a.file < b.file ? -1 : 1));
}

/**
 * Writes a content under its key: true when the file is in place. A failure throws nothing and leaves no temporary file. A file of
 * another kind or version at the address (or one that cannot be read) stays, and nothing is written. Past the kind's `maxFiles`
 * files of this kind and version, the ones written longest ago are removed; files of other kinds or versions, and temporary files,
 * are neither counted nor removed. `seen` is told the content's SHA-256 (hex) once the file is in place.
 */
export function writeContent(kind, key, content, { dir = solverCacheDir(), fsApi = fs, seen: told = {} } = {}) {
  const file = fileOrNone(kind, key, dir);
  if (file === null) return false;
  if (!(content instanceof Uint8Array) || content.length > kind.maxContentBytes) return false;
  // A file of another kind or version, or one that cannot be read, at the address is not replaced.
  if (oursOrNone(kind, file, fsApi) === false) return false;
  const temporary = path.join(path.dirname(file), `${key}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  let made = false;
  try {
    fsApi.mkdirSync(path.dirname(file), { recursive: true });
    const bytes = envelope(kind, key, content);
    const fd = fsApi.openSync(temporary, 'wx');
    made = true;
    try {
      for (let at = 0; at < bytes.length;) at += fsApi.writeSync(fd, bytes, at, bytes.length - at);
    } finally { fsApi.closeSync(fd); }
    fsApi.renameSync(temporary, file);
    made = false;
    told.sha256 = bytes.toString('hex', 40, 72);
  } catch {
    if (made) { try { fsApi.unlinkSync(temporary); } catch { /* nothing more to do */ } }
    return false;
  }
  const files = contentFiles(kind, rootOf(kind, dir), fsApi);
  // (Only the file that was looked at: another service may have put a newer content at its address meanwhile.)
  for (const { file: old, seen } of files.slice(0, Math.max(0, files.length - kind.maxFiles))) removeIfSame(old, seen, fsApi);
  return true;
}
