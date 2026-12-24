// The preflop result cache of the lab (#498 PR-B1, DESIGN §11.7): one file per spec hash in the user's solver cache
// folder (tools/solver-cache-dir.js), outside any store. The service writes a result once it is committed and reads it
// back when the same spec is asked for again; nothing else reads or writes here. Several study services (one per store)
// may share the folder: a file is written under a temporary name and renamed, so a half-written one is never seen, and
// a file one of them removes is a miss to the other.
//
//   <dir>/preflop/v1/<first two characters of the hash>/<hash>.bin
//   'PF5C', version (u32 LE), the spec hash (32 bytes), the SHA-256 of the content (32 bytes), the content's length
//   (two u32 LE, low then high), the content: the result's bytes (training/preflop-solver/result.js encodeResult).
//
// A read is a hit only when every check holds: a regular file of at most the largest size a result can have, this
// magic and version, the hash of its address, the content's length and SHA-256, a result that decodes, and that passes
// the check a solve's result passes before it is kept (checkResult: that spec hash, the expected model identity — of the
// committed tables — and seats, blocks as long as its nodes and actions say, every number finite).
// A file of this format and version that fails one is removed (a failed removal is ignored) and is a miss. A file of
// another magic or version, one too large, one that changed while it was read (the read goes by the size its open
// descriptor gives, and one byte past it, never further), and a read that fails are misses that remove nothing. A write
// does not replace a file of another magic or version or one it cannot read, and the pruning of the oldest neither counts
// nor removes one; a file too large that begins as one of this format and version is treated as one by both (replaced,
// or pruned in turn).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { solverCacheDir } from './solver-cache-dir.js';
import { decodeResult } from '../training/preflop-solver/result.js';
import { checkResult } from '../training/preflop-solver/lab-view.js';

export const PREFLOP_CACHE = Object.freeze({ version: 1, maxFiles: 24, maxContentBytes: 128 * 1024 ** 2 });
const MAGIC = 'PF5C';
const HEADER = 80;
const HASH = /^[0-9a-f]{64}$/;

const hashError = () => Object.assign(new Error('a spec hash is 64 lowercase hex characters'), { code: 'PREFLOP_CACHE_HASH' });
const rootOf = (dir) => path.join(dir, 'preflop', `v${PREFLOP_CACHE.version}`);

/** The file of a spec hash; throws PREFLOP_CACHE_HASH for anything that is not one. */
export function cacheFileOf(hash, { dir = solverCacheDir() } = {}) {
  if (typeof hash !== 'string' || !HASH.test(hash)) throw hashError();
  return path.join(rootOf(dir), hash.slice(0, 2), `${hash}.bin`);
}

function envelope(hash, content) {
  const out = Buffer.alloc(HEADER + content.length);
  out.write(MAGIC, 0, 'latin1');
  out.writeUInt32LE(PREFLOP_CACHE.version, 4);
  Buffer.from(hash, 'hex').copy(out, 8);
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
 * file was read (its device and inode, as the descriptor says).
 */
function readBounded(file, most, fsApi, seen = {}) {
  const fd = fsApi.openSync(file, 'r');
  try {
    const stat = fsApi.fstatSync(fd);
    seen.dev = stat.dev;
    seen.ino = stat.ino;
    if (!stat.isFile() || stat.size > most) return null;
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = fsApi.readSync(fd, bytes, length, bytes.length - length, length);
      if (read === 0) break;
      length += read;
    }
    return length === stat.size ? bytes.subarray(0, length) : null;
  } finally { try { fsApi.closeSync(fd); } catch { /* nothing more to do */ } }
}

/**
 * The decoded result of that spec hash, or null (a miss). Never throws. `expect`: { identity, seats }, the model and the
 * table the hash was made for: the result must be that one (training/preflop-solver/lab-view.js checkResult), as a solve's
 * result must be before it is kept.
 */
export function readCachedResult(hash, { expect, dir = solverCacheDir(), fsApi = fs } = {}) {
  let file;
  try { file = cacheFileOf(hash, { dir }); } catch { return null; }
  let bytes;
  const seen = {};
  try {
    const stat = fsApi.lstatSync(file);
    if (!stat.isFile() || stat.size > HEADER + PREFLOP_CACHE.maxContentBytes) return null;
    bytes = readBounded(file, HEADER + PREFLOP_CACHE.maxContentBytes, fsApi, seen);
  } catch { return null; }
  if (bytes === null) return null;
  if (bytes.length < 8 || bytes.toString('latin1', 0, 4) !== MAGIC || bytes.readUInt32LE(4) !== PREFLOP_CACHE.version) return null;
  // Only the file that was read and failed is removed. Another study service may have put its result at the address meanwhile: the
  // address is looked at again just before, and a file that is not the one read stays. (What is left between that look and the
  // removal is, at worst, a result removed that is solved again: the cache may be cleared at any time.)
  const drop = () => {
    try {
      const now = fsApi.lstatSync(file);
      if (now.dev === seen.dev && now.ino === seen.ino) fsApi.unlinkSync(file);
    } catch { /* another service, or nothing to remove */ }
    return null;
  };
  if (bytes.length < HEADER || bytes.toString('hex', 8, 40) !== hash) return drop();
  const length = bytes.readUInt32LE(72) + bytes.readUInt32LE(76) * 2 ** 32;
  if (length !== bytes.length - HEADER) return drop();
  const content = bytes.subarray(HEADER);
  if (!crypto.createHash('sha256').update(content).digest().equals(bytes.subarray(40, 72))) return drop();
  let result;
  try { result = decodeResult(new Uint8Array(content.buffer, content.byteOffset, content.byteLength)); } catch { return drop(); }
  return checkResult(result, { hash, ...expect }) ? result : drop();
}

/** Whether the file there is one of this format and version (its first 8 bytes), or there is none. */
function oursOrNone(file, fsApi) {
  let fd;
  try { fd = fsApi.openSync(file, 'r'); } catch (error) { return error?.code === 'ENOENT' ? null : false; }
  try {
    const head = Buffer.alloc(8);
    return fsApi.readSync(fd, head, 0, 8, 0) === 8 && head.toString('latin1', 0, 4) === MAGIC && head.readUInt32LE(4) === PREFLOP_CACHE.version;
  } catch { return false; } finally { try { fsApi.closeSync(fd); } catch { /* nothing more to do */ } }
}

/** Every result file of this format and version in the cache with its time, oldest first. */
function resultFiles(root, fsApi) {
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
      // (not a file of another format or version, nor one that could not be read)
      if (oursOrNone(file, fsApi) === true) out.push({ file, at });
    }
  }
  return out.sort((a, b) => a.at - b.at || (a.file < b.file ? -1 : 1));
}

/**
 * Writes the bytes of a committed result under its spec hash: true when the file is in place. A failure throws nothing
 * and leaves no temporary file. A file of another format or version at the address (or one that cannot be read) stays,
 * and nothing is written. Past PREFLOP_CACHE.maxFiles results of this format and version, the ones written longest ago
 * are removed; files of other formats or versions, and temporary files, are neither counted nor removed.
 */
export function writeCachedResult(hash, content, { dir = solverCacheDir(), fsApi = fs } = {}) {
  let file;
  try { file = cacheFileOf(hash, { dir }); } catch { return false; }
  if (!(content instanceof Uint8Array) || content.length > PREFLOP_CACHE.maxContentBytes) return false;
  // A file of another format or version, or one that cannot be read, at the address is not replaced.
  if (oursOrNone(file, fsApi) === false) return false;
  const temporary = path.join(path.dirname(file), `${hash}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  let made = false;
  try {
    fsApi.mkdirSync(path.dirname(file), { recursive: true });
    const bytes = envelope(hash, content);
    const fd = fsApi.openSync(temporary, 'wx');
    made = true;
    try {
      for (let at = 0; at < bytes.length;) at += fsApi.writeSync(fd, bytes, at, bytes.length - at);
    } finally { fsApi.closeSync(fd); }
    fsApi.renameSync(temporary, file);
    made = false;
  } catch {
    if (made) { try { fsApi.unlinkSync(temporary); } catch { /* nothing more to do */ } }
    return false;
  }
  const files = resultFiles(rootOf(dir), fsApi);
  for (const { file: old } of files.slice(0, Math.max(0, files.length - PREFLOP_CACHE.maxFiles))) {
    try { fsApi.unlinkSync(old); } catch { /* another service removed it */ }
  }
  return true;
}
