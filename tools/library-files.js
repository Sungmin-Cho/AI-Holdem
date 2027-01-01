// Taking the precomputed library to another computer (#577): what the command line's `export` and `import` do. An export hands content out, so
// it passes the gate of a store as the lab's answers do: with a measurement run open it leaves no file, and what it hands out goes on
// record as views of the charts its ranges come from, before a byte of it is on the disk. An import brings nothing out: it is looked at whole and kept, or refused.
import fs from 'node:fs';
import path from 'node:path';
import { labChart, labGate } from './drill-cli.js';
import { isWithin, serviceLibrary } from './library-lab.js';
import { PACK_LIMITS, checkPack, packId, packItems } from './library-pack.js';
import { readPlain } from './library-store.js';
import { canonicalJson } from '../shared/decision-observation.js';
import { BUNDLES, bundleItems, bundleOf } from '../training/solver/library/grid.js';

const coded = (code, message) => Object.assign(new Error(message), { code });
const everything = { has: () => true };
const isFolder = (at) => { try { return fs.statSync(at).isDirectory(); } catch { return false; } };
/** The folder a path leads to as the system takes it (the `..` after a link is over where the link leads), or null. */
const folderAt = (at) => { try { const real = fs.realpathSync.native(at); return isFolder(real) ? real : null; } catch { return null; } };
/** What a library's file may be called, on every system: a name of its own (not a folder's, nor after a colon, which on Windows is a stream of another file). */
const FILE_NAME = /(?:^|[\\/])[^\\/:]+\.p8lx$/i;
const occupied = () => coded('LIBRARY_FILE_EXISTS', 'there is a file of that name');
// (No such folder, no right to it, no space on it: to who asked for the file it is one thing.)
const unwritten = () => coded('LIBRARY_FILE_NOT_WRITTEN', 'the file cannot be put there');
/** Makes a file that was not there, or none: one that is there stays, and one that was cut short goes. */
function putNew(file, bytes) {
  let fd;
  try { fd = fs.openSync(file, 'wx'); } catch (error) { throw error?.code === 'EEXIST' ? occupied() : unwritten(); }
  try { try { fs.writeFileSync(fd, bytes); } finally { fs.closeSync(fd); } } catch { try { fs.unlinkSync(file); } catch { /* gone */ } throw unwritten(); }
}

/** Every address this library could have an item at, with where its ranges come from: Map hash -> source. */
function addresses(bundles = BUNDLES) {
  return new Map(bundles.flatMap((bundle) => bundleItems(bundle, labChart).map(({ hash, spec }) => [hash, spec.source])));
}

/**
 * Whether what is in the library `store` is whole: { items, whole, imports: [{ id, items, whole, same, other }] }. `items` are the files named as items, `whole`
 * those that one of this version's addresses reads; of an imported file every item is looked at, and those this machine solved too are told as
 * the same to the last number or not (a solve comes to the same numbers everywhere). Nothing is changed.
 */
export function verifyLibrary({ store }) {
  const known = addresses();
  let whole = 0;
  for (const hash of known.keys()) if (store.read(hash) !== null) whole += 1;
  const imports = [];
  for (const { id } of store.imports()) {
    const bytes = store.readImport(id);
    try {
      const pack = checkPack(bytes, { isKnown: (hash) => known.has(hash) });
      let same = 0;
      let other = 0;
      for (const hash of pack.hashes) {
        const own = store.read(hash);
        if (own === null) continue;
        if (canonicalJson(own) === canonicalJson(pack.read(hash))) same += 1; else other += 1;
      }
      imports.push({ id, whole: true, items: pack.hashes.length, same, other });
    } catch { imports.push({ id, whole: false, items: 0, same: 0, other: 0 }); }
  }
  return { items: store.used().items, whole, imports };
}
/** Looks at a file as an import would, and keeps nothing: how many items it holds. Throws as importLibrary does of the file. */
export function checkFile({ file }) {
  const known = addresses();
  return checkPack(readFile(file), { isKnown: (hash) => known.has(hash) }).hashes.length;
}
function readFile(file) {
  try { return readPlain(file, PACK_LIMITS.bytes); } catch { throw coded('LIBRARY_FILE_UNREADABLE', 'the file cannot be read'); }
}

/**
 * Keeps the file at `file` as an imported library of `store` (library-store.js): { id, items }. Nothing is removed to make room for it.
 * Throws LIBRARY_FILE_UNREADABLE (no plain file, or a larger one than there may be), LIBRARY_FILE_INVALID (library-pack.js), LIBRARY_FULL
 * or LIBRARY_NOT_WRITTEN.
 */
export function importLibrary({ file, store }) {
  const bytes = readFile(file);
  const known = addresses();
  const items = checkPack(bytes, { isKnown: (hash) => known.has(hash) }).hashes.length;
  if (store.readImport(packId(bytes)) === null && !store.makeRoom({ keep: everything, incoming: bytes.length })) throw coded('LIBRARY_FULL', 'no room for it');
  const id = store.keepImport(bytes);
  if (id === null) throw coded('LIBRARY_NOT_WRITTEN', 'it could not be written');
  return { id, items };
}

/**
 * Writes what the library in `dir` has of a bundle ('all': of every one) to `file`, which must not be there yet: { items, bytes }. `storeDir` is the
 * store whose gate it passes: GRID_LOCKED, STUDY_BUSY or LOCKED when that keeps it from being written, and then neither a file nor a view
 * is left. (Views that were recorded for a file that could not be written stay: more are on record than were seen, never fewer. A
 * command that is ended while it writes leaves a part of the file, which is no library.) LIBRARY_NO_BUNDLE, LIBRARY_NO_STORE,
 * LIBRARY_FILE_NAME, LIBRARY_FILE_EXISTS, LIBRARY_FILE_IN_STORE, LIBRARY_EMPTY and LIBRARY_FILE_NOT_WRITTEN are its own.
 */
export async function exportLibrary({ storeDir: named, bundle, file, dir, lockRetries = 20, retryMs = 150, gate = labGate }) {
  const bundles = bundle === 'all' ? BUNDLES : [bundleOf(bundle)].filter(Boolean);
  if (bundles.length === 0) throw coded('LIBRARY_NO_BUNDLE', 'no such bundle');
  // (A folder no store of this program's is in is not made one: the gate would write its lock into it.)
  const storeDir = path.isAbsolute(named) ? folderAt(named) : null;
  if (storeDir === null || !isFolder(path.join(storeDir, '.training'))) throw coded('LIBRARY_NO_STORE', 'no such store');
  const library = serviceLibrary({ storeDir, dir });
  if (library === null) throw coded('LIBRARY_NO_STORE', 'the store and the library are in one another');
  if (!FILE_NAME.test(file)) throw coded('LIBRARY_FILE_NAME', 'that is not what such a file is called');
  const folder = folderAt(path.dirname(file));
  if (folder === null) throw unwritten();
  if (isWithin(folder, storeDir) || isWithin(folder, dir)) throw coded('LIBRARY_FILE_IN_STORE', 'that is in the store, or in the library');
  const target = path.join(folder, path.basename(file));
  const isThere = () => fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined;
  if (isThere()) throw occupied();
  const spotKeys = new Set();
  let items = 0;
  function* whole() {
    for (const [hash, source] of addresses(bundles)) {
      const content = library.store.read(hash);
      if (content === null) continue;
      items += 1;
      for (const key of source.spotKeys) spotKeys.add(key);
      yield [hash, content];
    }
    if (items === 0) throw coded('LIBRARY_EMPTY', 'nothing of it is solved');
  }
  const bytes = packItems(whole());
  for (let attempt = 0; ; attempt += 1) {
    try {
      await gate(storeDir, {
        check() { if (isThere()) throw occupied(); },
        plan: () => ({ ledger: [...spotKeys], file: [] }),
        deliver() { putNew(target, bytes); },
      });
      return { items, bytes: bytes.length };
    } catch (error) {
      if (error?.code !== 'LOCKED' || attempt >= lockRetries) throw error;
      await new Promise((resolve) => { setTimeout(resolve, retryMs); });
    }
  }
}
