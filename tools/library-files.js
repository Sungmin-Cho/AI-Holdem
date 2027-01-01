// Taking the precomputed library to another computer (#577): what the command line's `export` and `import` do. An export hands content out, so
// it passes the gate of a store as the lab's answers do: with a measurement run open it leaves no file, and what it hands out goes on
// record as views of the charts its ranges come from. An import brings nothing out: it is looked at whole and kept, or refused.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { labChart, labGate } from './drill-cli.js';
import { serviceLibrary } from './library-lab.js';
import { PACK_LIMITS, checkPack, openPack, packItems } from './library-pack.js';
import { readPlain } from './library-store.js';
import { canonicalJson } from '../shared/decision-observation.js';
import { BUNDLES, bundleItems, bundleOf } from '../training/solver/library/grid.js';

const coded = (code, message) => Object.assign(new Error(message), { code });
const all = (value) => ({ has: () => value });
const isFolder = (at) => { try { return fs.statSync(at).isDirectory(); } catch { return false; } };
// (No such folder, no right to it, no space on it: to who asked for the file it is one thing.)
const put = (step) => { try { return step(); } catch { throw coded('LIBRARY_FILE_NOT_WRITTEN', 'the file cannot be put there'); } };
const exists = (at) => put(() => fs.lstatSync(at, { throwIfNoEntry: false })) !== undefined;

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
      const items = checkPack(bytes, { isKnown: (hash) => known.has(hash) });
      const pack = openPack(bytes);
      let same = 0;
      let other = 0;
      for (const hash of pack.hashes) {
        const own = store.read(hash);
        if (own === null) continue;
        if (canonicalJson(own) === canonicalJson(pack.read(hash))) same += 1; else other += 1;
      }
      imports.push({ id, whole: true, items, same, other });
    } catch { imports.push({ id, whole: false, items: 0, same: 0, other: 0 }); }
  }
  return { items: store.used().items, whole, imports };
}
/** Looks at a file as an import would, and keeps nothing: how many items it holds. Throws as importLibrary does of the file. */
export function checkFile({ file }) {
  const known = addresses();
  return checkPack(readFile(file), { isKnown: (hash) => known.has(hash) });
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
  const items = checkPack(bytes, { isKnown: (hash) => known.has(hash) });
  if (!store.makeRoom({ keep: all(true), incoming: bytes.length })) throw coded('LIBRARY_FULL', 'no room for it');
  const id = store.keepImport(bytes);
  if (id === null) throw coded('LIBRARY_NOT_WRITTEN', 'it could not be written');
  return { id, items };
}

/**
 * Writes what the library in `dir` has of a bundle ('all': of every one) to `file`, which must not be there yet: { items, bytes }. `storeDir` is the
 * store whose gate it passes: GRID_LOCKED, STUDY_BUSY or LOCKED when that keeps it from being written, and then neither a file nor a view
 * is left. (Views that were recorded for a file that could not take its name stay: more are on record than were seen, never fewer.)
 * LIBRARY_NO_BUNDLE, LIBRARY_NO_STORE, LIBRARY_FILE_EXISTS, LIBRARY_EMPTY and LIBRARY_FILE_NOT_WRITTEN are its own.
 */
export async function exportLibrary({ storeDir, bundle, file, dir, lockRetries = 20, retryMs = 150, gate = labGate }) {
  const bundles = bundle === 'all' ? BUNDLES : [bundleOf(bundle)].filter(Boolean);
  if (bundles.length === 0) throw coded('LIBRARY_NO_BUNDLE', 'no such bundle');
  // (A folder no store of this program's is in is not made one: the gate would write its lock into it.)
  if (!path.isAbsolute(storeDir) || !isFolder(path.join(storeDir, '.training'))) throw coded('LIBRARY_NO_STORE', 'no such store');
  const library = serviceLibrary({ storeDir, dir });
  if (library === null) throw coded('LIBRARY_NO_STORE', 'the store and the library are in one another');
  if (exists(file)) throw coded('LIBRARY_FILE_EXISTS', 'there is a file of that name');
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
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  try {
    put(() => fs.writeFileSync(temporary, bytes, { flag: 'wx' }));
    for (let attempt = 0; ; attempt += 1) {
      try {
        await gate(storeDir, {
          check() { if (exists(file)) throw coded('LIBRARY_FILE_EXISTS', 'there is a file of that name'); },
          plan: () => ({ ledger: [...spotKeys], file: [] }),
          deliver() { put(() => fs.renameSync(temporary, file)); },
        });
        return { items, bytes: bytes.length };
      } catch (error) {
        if (error?.code !== 'LOCKED' || attempt >= lockRetries) throw error;
        await new Promise((resolve) => { setTimeout(resolve, retryMs); });
      }
    }
  } finally { try { fs.unlinkSync(temporary); } catch { /* it has its name, or was never there */ } }
}
