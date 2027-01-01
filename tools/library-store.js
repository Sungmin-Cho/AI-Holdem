// The files of the precomputed library (#577): one per item, in the user's cache, outside any store. A folder of its own beside the
// other things the solver keeps (tools/solver-cache-dir.js), read back only when everything about a file holds. There is no list of
// what is here: an item is looked for at the address its own spec gives (training/solver/library/item.js itemHash).
//
//   <libraryDir()>/v1/items/<first two characters of the hash>/<hash>.bin
//   'P8L1', the hash (32 bytes), the SHA-256 of the content (32), the content's length (u32 LE), the content (item.js encodeItem)
//   <libraryDir()>/v1/imports/<the SHA-256 of its bytes>.p8lx
//   a library somebody solved elsewhere (tools/library-pack.js), as it came: never mixed with the items, and removed only whole
//
// Nothing outside the folder is read, written or removed: a name is made of a hash alone, the folders above it are used only while each is
// a folder and not a link, and what is read is a plain file. A read writes nothing: what is not whole
// is not there, and is replaced when it is written.
// Several services may share the folder. A file appears by a rename, whole; one removed while it is read is whole or not there.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PACK_LIMITS, packId } from './library-pack.js';
import { solverCacheDir } from './solver-cache-dir.js';
import { LIBRARY_LIMITS, decodeItem, encodeItem } from '../training/solver/library/item.js';

export const LIBRARY_STORE = Object.freeze({ maxBytes: 20e9 });
const MAGIC = 'P8L1';
const HEADER = 72;
const MOST = HEADER + LIBRARY_LIMITS.contentBytes;
const HASH = /^[0-9a-f]{64}$/;
// A FIFO is opened at once and a link not at all, where the system has these.
const READ = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);

/**
 * Where the library is: one place on each system, whatever the environment says. The study service runs with hardly any environment
 * and the command line with the user's: a place that depended on it would be two. An account whose home is no whole path has none: from
 * there it would be where each of them happens to run.
 */
export function libraryDir({ platform = process.platform, home = os.userInfo().homedir } = {}) {
  if (!path.isAbsolute(home)) throw new Error('the home folder of this account is not known');
  return path.join(solverCacheDir({ platform, env: {}, home }), 'library');
}

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest();
/** How large the file of a content is. */
export const fileBytes = (content) => HEADER + encodeItem(content).length;

function envelope(hash, content) {
  const head = Buffer.alloc(HEADER);
  head.write(MAGIC, 0, 'latin1');
  head.write(hash, 4, 'hex');
  sha256(content).copy(head, 36);
  head.writeUInt32LE(content.length, 68);
  return Buffer.concat([head, content]);
}
/** The content those bytes of a file hold for `hash`; throws when they are not such a file. */
function open(bytes, hash) {
  const content = bytes.subarray(HEADER);
  if (bytes.toString('latin1', 0, 4) !== MAGIC || bytes.toString('hex', 4, 36) !== hash
    || bytes.readUInt32LE(68) !== content.length || !sha256(content).equals(bytes.subarray(36, 68))) throw new Error('not an item of the library');
  return decodeItem(new Uint8Array(content.buffer, content.byteOffset, content.length), hash);
}

/** The bytes of a plain file of at most `most`, whole; throws otherwise. */
export function readPlain(file, most, fsApi = fs) {
  const plain = (stat) => stat.isFile() && stat.size <= most;
  const before = fsApi.lstatSync(file, { bigint: true });
  if (!plain(before)) throw new Error('not a plain file');
  const fd = fsApi.openSync(file, READ);
  try {
    const stat = fsApi.fstatSync(fd, { bigint: true });
    // Looked at again: where a link cannot be refused, one put there meanwhile was followed. (Not by its device: Windows may name
    // another for a path than for a descriptor.)
    const after = fsApi.lstatSync(file, { bigint: true });
    if (!plain(stat) || !plain(after) || before.ino !== stat.ino || after.ino !== stat.ino) throw new Error('not one plain file');
    const size = Number(stat.size);
    const bytes = Buffer.alloc(size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = fsApi.readSync(fd, bytes, length, bytes.length - length, length);
      if (read === 0) break;
      length += read;
    }
    if (length !== size) throw new Error('it changed while it was read');
    return bytes.subarray(0, size);
  } finally { try { fsApi.closeSync(fd); } catch { /* nothing more to do */ } }
}

/**
 * The library in `dir`:
 *   read(hash)            the content (item.js), or null when there is none that is whole. Throws nothing.
 *   stamp(hash)           what tells the file at the address from any other, and from itself once it was written to; null when there is none.
 *                         Reads no content, and throws nothing.
 *   used()                how many files are named as items and as imported ones here, and the bytes of all: { items, imports, bytes }. They are not
 *                         opened. Throws nothing.
 *   write(hash, content)  whether a whole item stood at the address when this was done. One that is there already stays. Throws nothing.
 *   makeRoom({ keep, hash, incoming, maxBytes })  removes the items written longest ago, but none in the Set `keep`, until `incoming` bytes
 *                         more are within `maxBytes`; false when they cannot be. What stands at `hash` is about to be replaced: it is
 *                         neither counted nor removed. Imported files count too, and go like items do.
 *   imports()             the imported files there are, [{ id, size, at, stamp }] (`at`: when it came, ms since the epoch; `stamp`: as of an item),
 *                         the latest first. Throws nothing.
 *   readImport(id)        the bytes of one, or null when there is none that is as it came. Throws nothing.
 *   keepImport(bytes)     the id under which those bytes stand now, or null when they could not be put there. Throws nothing. What they are
 *                         is the caller's to look at first (library-pack.js checkPack).
 */
export function createLibraryStore({ dir, fsApi = fs } = {}) {
  const version = path.join(dir, 'v1');
  const items = path.join(version, 'items');
  const levels = [dir, version, items];
  const imported = path.join(version, 'imports');
  const importLevels = [dir, version, imported];
  const importOf = (id) => path.join(imported, `${id}.p8lx`);
  const folderOf = (hash) => path.join(items, hash.slice(0, 2));
  const fileOf = (hash) => path.join(folderOf(hash), `${hash}.bin`);
  const isHash = (hash) => HASH.test(hash);
  const isFolder = (folder) => { try { return fsApi.lstatSync(folder).isDirectory(); } catch { return false; } };

  const readItem = (file, hash) => open(readPlain(file, MOST, fsApi), hash);
  function readPack(file, id) {
    const bytes = readPlain(file, PACK_LIMITS.bytes, fsApi);
    if (packId(bytes) !== id) throw new Error('not the file that came');
    return bytes;
  }

  function read(hash) {
    try { return isHash(hash) && [...levels, folderOf(hash)].every(isFolder) ? readItem(fileOf(hash), hash) : null; } catch { return null; }
  }
  function readImport(id) {
    try { return isHash(id) && importLevels.every(isFolder) ? readPack(importOf(id), id) : null; } catch { return null; }
  }

  function stamp(hash) {
    try {
      if (!isHash(hash) || ![...levels, folderOf(hash)].every(isFolder)) return null;
      const stat = fsApi.lstatSync(fileOf(hash), { bigint: true });
      return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join();
    } catch { return null; }
  }

  /**
   * Puts the bytes in place, at `file` in the last of `folders`, once `look(file)` reads them back without throwing; false when the file was
   * taken away before it could be.
   */
  function put(folders, file, bytes, look) {
    fsApi.mkdirSync(path.dirname(dir), { recursive: true });
    for (const folder of folders) {
      try { fsApi.mkdirSync(folder); } catch (error) { if (error?.code !== 'EEXIST') throw error; }
      if (!isFolder(folder)) throw new Error('not a folder');
    }
    const temporary = path.join(path.dirname(file), `.${path.parse(file).name}.${crypto.randomBytes(8).toString('hex')}.tmp`);
    const fd = fsApi.openSync(temporary, 'wx');
    try {
      try { for (let at = 0; at < bytes.length;) at += fsApi.writeSync(fd, bytes, at, bytes.length - at); } finally { fsApi.closeSync(fd); }
      // As a reader would find it, before it takes the place of anything.
      look(temporary);
      fsApi.renameSync(temporary, file);
      return true;
    } catch (error) {
      try { fsApi.unlinkSync(temporary); } catch (left) { if (left?.code === 'ENOENT') return false; }
      throw error;
    }
  }

  function write(hash, content) {
    if (read(hash) !== null) return true;
    try {
      if (!isHash(hash)) return false;
      const bytes = envelope(hash, encodeItem(content));
      const written = () => put([...levels, folderOf(hash)], fileOf(hash), bytes, (file) => readItem(file, hash));
      // (Whoever empties the folder may take the file away before it is in place: written once more then.)
      if (written() || written()) return true;
    } catch { /* as below */ }
    // Refused, as when another service has the file open on Windows: well, if what is there is whole.
    return read(hash) !== null;
  }

  function keepImport(bytes) {
    const id = packId(bytes);
    if (readImport(id) !== null) return id;
    try {
      if (put(importLevels, importOf(id), bytes, (file) => readPack(file, id))) return id;
    } catch { /* as with an item */ }
    return readImport(id) === null ? null : id;
  }
  /** The files named as imported ones: { hash, file, size, at, stamp }, `hash` being the id. */
  function packs() {
    if (!importLevels.every(isFolder)) return [];
    return fsApi.readdirSync(imported).flatMap((name) => {
      const id = name.slice(0, -5);
      if (!isHash(id) || path.join(imported, name) !== importOf(id)) return [];
      try { const stat = fsApi.lstatSync(importOf(id)); return stat.isFile() ? [{ hash: id, file: importOf(id), size: stat.size, at: stat.mtimeMs, stamp: [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join() }] : []; } catch { return []; /* gone meanwhile */ }
    });
  }
  function imports() {
    try { return packs().map(({ hash: id, size, at, stamp: seen }) => ({ id, size, at, stamp: seen })).sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1)); } catch { return []; }
  }

  /** The files named as items: { hash, file, size, at }. They are not opened: whatever is so named here is the library's. */
  function files() {
    const out = [];
    if (!levels.every(isFolder)) return out;
    for (const folder of fsApi.readdirSync(items)) {
      if (!/^[0-9a-f]{2}$/.test(folder) || !isFolder(path.join(items, folder))) continue;
      for (const name of fsApi.readdirSync(path.join(items, folder))) {
        const hash = name.slice(0, -4);
        if (!isHash(hash) || path.join(items, folder, name) !== fileOf(hash)) continue;
        try { const stat = fsApi.lstatSync(fileOf(hash)); if (stat.isFile()) out.push({ hash, file: fileOf(hash), size: stat.size, at: stat.mtimeMs }); } catch { /* gone meanwhile */ }
      }
    }
    return out;
  }

  function used() {
    try { const [found, came] = [files(), packs()]; return { items: found.length, imports: came.length, bytes: [...found, ...came].reduce((sum, { size }) => sum + size, 0) }; } catch { return { items: 0, imports: 0, bytes: 0 }; }
  }

  function makeRoom({ keep, hash, incoming, maxBytes = LIBRARY_STORE.maxBytes }) {
    try {
      const found = [...files(), ...packs()].filter((item) => item.hash !== hash);
      let bytes = incoming + found.reduce((sum, { size }) => sum + size, 0);
      for (const { file, size, at, hash: old } of found.sort((a, b) => a.at - b.at)) {
        if (bytes <= maxBytes) break;
        if (keep.has(old)) continue;
        // (One that was put there since they were listed is not the old one.)
        try { if (fsApi.lstatSync(file).mtimeMs !== at) continue; fsApi.unlinkSync(file); } catch (error) { if (error?.code !== 'ENOENT') continue; }
        bytes -= size;
      }
      return bytes <= maxBytes;
    } catch { return false; }
  }
  return { read, stamp, used, write, makeRoom, imports, readImport, keepImport };
}
