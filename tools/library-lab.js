// What the solver lab does with the precomputed library (#577): which items there are, the one batch, and what is made of the items.
//
// Everything here is only computed: what is said of it, and that no measurement run is open as it is, is the lab's (tools/lab-service.js).
// Refusals carry the lab's own codes.
import fs from 'node:fs';
import path from 'node:path';
import { startLibraryBatch } from './library-batch.js';
import { createCodeWatch } from './library-code.js';
import { atOnce, checking as checkingPack, openPack } from './library-pack.js';
import { createLibraryStore, libraryDir } from './library-store.js';
import { flopOf } from '../training/solver/library/flops.js';
import { FLOP_SETS } from '../training/solver/library/flop-sets.js';
import { BUNDLES, CONFIGS, bundleItems, bundleOf, bundleReference, configOf, configSpot } from '../training/solver/library/grid.js';
import { UNITS, flopLines, itemHash, itemSpec } from '../training/solver/library/item.js';
import { libraryReport, nodeValue, saidValue, valueWidths, wholeSet } from '../training/solver/library/report.js';
import { HAND_CLASSES } from '../shared/poker-eval.js';

/** How long a batch that waits for a game to end counts as something the service is needed for, from when it last solved. */
export const LIBRARY_LAB_LIMITS = Object.freeze({ gameMs: 4 * 3600_000 });
const GIB = 1024 ** 3;
const SIZES = Object.entries(FLOP_SETS).map(([id, set]) => [id, set.length]);
const LARGEST = FLOP_SETS[SIZES[SIZES.length - 1][0]].map(([flop]) => flop);
const coded = (code, message, more = {}) => Object.assign(new Error(message), { code }, more);
const gib = (bytes) => Math.round(bytes / GIB * 10) / 10;

const over = (value, unit) => (value === null ? null : value / unit);
/** A decision of an item as the lab says one: { ...line, reach, overall, classes: [{ cls, share, value, freq, ev }], worth }, in shares and big blinds. */
function decisionOf(line, node, widths, pot) {
  const [reach, overall, classes] = node;
  const found = nodeValue(node, line.toCall === 0);
  const worth = found && saidValue({ ...found, value: found.value === null ? null : found.value / UNITS.value }, widths[line.player], pot);
  return { ...line, reach: reach / UNITS.share, overall: overall === null ? null : overall.map((x) => x / UNITS.freq), worth,
    classes: classes.map(([cls, share, value, freq, ev]) => ({ cls: HAND_CLASSES[cls], share: share / UNITS.share, value: over(value, UNITS.value), freq: freq.map((x) => x / UNITS.freq), ev: ev.map((x) => over(x, UNITS.value)) })) };
}

/** Whether a folder is the other or in it, by what they are and not by how they are spelled. One that is not there yet is where the
 *  folders above it are. */
export function isWithin(one, other) {
  const chain = (folder) => {
    let at = path.resolve(folder);
    let there = true;
    for (;;) {
      // (Above the uppermost there is nothing more to look for: a drive or a share that is not connected is not there itself. Where it
      // is, the system says: Node's own way of looking takes the `..` of a link for the folder the link is in, not the one it came to.)
      try { at = fs.realpathSync.native(at); break; } catch (error) { if (error?.code !== 'ENOENT' || path.dirname(at) === at) throw error; there = false; at = path.dirname(at); }
    }
    const ids = [];
    for (let up = at; ; up = path.dirname(up)) {
      const { dev, ino } = fs.statSync(up, { bigint: true });
      ids.push(`${dev}:${ino}`);
      if (path.dirname(up) === up) return { ids, itself: there ? ids[0] : null };
    }
  };
  return chain(one).ids.includes(chain(other).itself);
}
/**
 * The library a service of `storeDir` has, { store, codeSame() }, or null: none when one of the two folders is in the other, or when that
 * cannot be told (what the library removes to make room would be the store's, and what a store writes would be in the library). Without
 * `dir` it is where this account keeps it, and none when the system does not say where that is.
 */
export function serviceLibrary({ storeDir, dir: given = null }) {
  try {
    const dir = given ?? libraryDir();
    return isWithin(storeDir, dir) || isWithin(dir, storeDir) ? null : { store: createLibraryStore({ dir }), codeSame: createCodeWatch().same };
  } catch { return null; }
}

/**
 *   store                tools/library-store.js
 *   place, playing, measuring, codeSame   as the batch is given them (tools/library-batch.js)
 *   chartOf              the reference table the ranges come from (tools/drill-cli.js labChart)
 *   yieldTurn()          lets the service answer others: files are read one at a time
 */
export function createLibraryLab({ store, place, playing, measuring, codeSame, chartOf, start = startLibraryBatch,
  yieldTurn = () => new Promise((resolve) => { setImmediate(resolve); }), now = () => performance.now(), limits = LIBRARY_LAB_LIMITS }) {
  let batch = null; // { bundle, run }: the last one, over or not
  let neededAt = 0; // when it was last seen to solve or to have solved something, or was started
  let solved = 0; // how many it had solved then
  let closed = false;
  let checking = null;
  const known = new Map(); // hash -> { stamp, whole }: what a file was found to be, while it is that file
  const packs = new Map(); // the id of an imported file -> { stamp, hashes }: the items it holds, null when nothing is taken of it
  const sound = new Map(); // the id of an imported file -> whether an import takes it. (The id is the sum of its bytes: it is so of every file of that name.)
  const made = new Map();
  const once = (key, make) => { if (!made.has(key)) made.set(key, make()); return made.get(key); };
  const itemsOf = (bundle) => once(`bundle ${bundle.id}`, () => bundleItems(bundle, chartOf));
  /** The addresses of a configuration's items, by flop. */
  const addresses = (config) => once(`config ${config.id}`, () => new Map(LARGEST.map((flop) => {
    const { spec, source } = configSpot(config, flop, chartOf);
    return [flop, itemHash(itemSpec({ spec, source }))];
  })));

  const formOf = ({ seated, potType, opener, defender, tree, depth, icm }) => ({ seated, potType, opener, defender, street: 'flop', tree, depth, ...(icm === null ? {} : { icm }) });
  /** What a configuration is, to whom reads of it: who acts first, who raised last before the flop, and what is in the pot. */
  const about = (config) => once(`about ${config.id}`, () => {
    const { spec, context } = configSpot(config, LARGEST[0], chartOf);
    return { id: config.id, name: config.name, depth: config.depth, tree: config.tree, icm: config.icm !== null, positions: context.positions, aggressor: context.aggressor, pot: spec.pot, stack: spec.stack };
  });

  /** The content of an item, or null; what its file was found to be is kept. */
  function read(hash) {
    // (Looked at before it is read: of one that is replaced meanwhile nothing is known then, and it is read again.)
    const stamp = store.stamp(hash);
    const content = store.read(hash);
    known.set(hash, { stamp, whole: content !== null });
    return content;
  }
  // Whether an item is there: null while its file has not been read as it is now.
  function isThere(hash) {
    const stamp = store.stamp(hash);
    if (stamp === null) return false;
    const found = known.get(hash);
    return found?.stamp === stamp ? found.whole : null;
  }
  const isKnown = (hash) => once('all', () => new Set(BUNDLES.flatMap((bundle) => itemsOf(bundle).map((item) => item.hash)))).has(hash);
  /** An imported file, opened (library-pack.js openPack) in steps, or null: when it is not there as it came, or is none an import takes. */
  function* openImport(id) {
    const bytes = store.readImport(id);
    if (bytes === null || sound.get(id) === false) return null;
    if (sound.get(id)) return openPack(bytes);
    let pack = null;
    try { pack = yield* checkingPack(bytes, { isKnown }); } catch { /* nothing is taken of it */ }
    sound.set(id, pack !== null);
    return pack;
  }
  /** Reads what has not been read, one file after another. */
  function check(hashes, imports) {
    checking ??= (async () => {
      for (const hash of hashes) {
        if (closed) return;
        read(hash);
        await yieldTurn();
      }
      for (const one of imports) {
        const steps = openImport(one.id);
        for (let done = false; !done;) {
          if (closed) return;
          const step = steps.next();
          ({ done } = step);
          if (done) packs.set(one.id, { stamp: one.stamp, hashes: step.value?.hashes ?? null });
          await yieldTurn();
        }
      }
    })().finally(() => { checking = null; });
  }
  /** What reads an item of what is to be reported on: of what this machine solved, or of the imported file `from`. Never of both. */
  function readerOf(from) {
    if (from === null) return read;
    const pack = atOnce(openImport(from));
    if (pack === null) throw coded('LIBRARY_IMPORT_MISSING', 'the imported file is not there');
    return pack.read;
  }

  const live = () => (batch !== null && ['running', 'waiting'].includes(batch.run.status().state) ? batch : null);
  function runOf() {
    if (batch === null) return null;
    const { state, code, waiting, done, total, skipped, failed, leftMs, basis } = batch.run.status();
    return { bundle: batch.bundle.id, state, code, waiting, done, total, failed, leftMs, basis,
      skipped: skipped.map(({ config, items, needed, limit }) => ({ config, items, needGiB: gib(needed), limitGiB: gib(limit) })) };
  }
  const configFor = (id) => configOf(id) ?? (() => { throw coded('LAB_SPEC_INVALID', 'no such configuration'); })();
  /** What three cards ('Kd9s4s') are called as a flop, or null when they are none. */
  function flopFor(board) {
    try { return flopOf(/^(..)(..)(..)$/.exec(board).slice(1)).id; } catch { return null; }
  }

  return {
    /** Counts every address once, with a turn for others in between: together that takes a service half a second. */
    async prepare() {
      for (const config of CONFIGS) { addresses(config); await yieldTurn(); }
      for (const bundle of BUNDLES) { itemsOf(bundle); await yieldTurn(); }
    },
    /** What there is: no value, and no flop. */
    overview() {
      const sets = (config, count) => Object.fromEntries(SIZES.map(([, size]) => [size, count(LARGEST.slice(0, size).map((flop) => addresses(config).get(flop)))]));
      const said = new Map();
      const has = (hash) => { if (!said.has(hash)) said.set(hash, isThere(hash)); return said.get(hash); };
      const count = (hashes) => hashes.filter((hash) => has(hash) === true).length;
      const out = {
        bundles: BUNDLES.map((bundle) => ({ id: bundle.id, name: bundle.name, after: bundle.after, hours: bundleReference(bundle).hours,
          total: itemsOf(bundle).length, have: count(itemsOf(bundle).map(({ hash }) => hash)) })),
        // (`form`: what the lab's own preset spot of it is asked for with, but for the board.)
        configs: CONFIGS.map((config) => ({ id: config.id, name: config.name, depth: config.depth, form: formOf(config),
          have: sets(config, count) })),
        // The files that came from elsewhere, each by itself: when it came, and what it has of each configuration it has something of.
        imports: [],
        run: runOf(),
      };
      const unread = [...said].filter(([, there]) => there === null).map(([hash]) => hash);
      const unopened = [];
      for (const one of store.imports()) {
        const found = packs.get(one.id);
        if (found?.stamp !== one.stamp) { unopened.push(one); continue; }
        if (found.hashes === null) continue;
        const holds = new Set(found.hashes);
        const have = CONFIGS.map((config) => [config.id, sets(config, (hashes) => hashes.filter((hash) => holds.has(hash)).length)]).filter(([, counts]) => Object.values(counts).some((n) => n > 0));
        out.imports.push({ id: one.id, at: one.at, items: holds.size, have: Object.fromEntries(have) });
      }
      const checks = unread.length + unopened.length > 0;
      if (checks) check(unread, unopened);
      return { ...out, checking: checks };
    },

    /** Whether a bundle may be started now: throws what keeps it from that, or says the run it is already. */
    ready(id) {
      const bundle = bundleOf(id);
      if (bundle === null) throw coded('LAB_SPEC_INVALID', 'no such bundle');
      const one = live();
      if (one !== null && one.bundle !== bundle) throw coded('LIBRARY_BUSY', 'another bundle is being solved');
      if (one === null && !codeSame()) throw coded('LIBRARY_CODE_CHANGED', 'the code on the disk is not the code of this service');
      return one === null ? null : runOf();
    },
    /** Starts one (`ready` first, in the same step). */
    begin(id) {
      const bundle = bundleOf(id);
      batch = { bundle, run: start({ items: itemsOf(bundle), store, place, playing, measuring, codeSame }) };
      neededAt = now();
      solved = 0;
      return runOf();
    },
    run: runOf,
    /** Ends the batch: its child is told to go now. Resolves once it has ended. */
    async stop() { await batch?.run.stop(); },
    /** Something of the user's needs the place, and ends every child there is next. */
    wanted() { batch?.run.wanted(); },
    /** Whether the service is needed for it, asked again and again: while it solves, and for some hours of a game it waits for. */
    needed() {
      if (live() === null) return false;
      const { solving, waiting, solved: count } = batch.run.status();
      // (A small item may be begun and done between two times this is asked. One that was there already is no work.)
      if (solving || count !== solved) neededAt = now();
      solved = count;
      return solving || (waiting === 'game' && now() - neededAt < limits.gameMs);
    },

    /**
     * The report of a configuration over the largest set that is whole, or over `most` flops at the most: { config, source, from, report }. `from`:
     * the imported file it is made of alone, or null for what this machine solved.
     */
    async report(id, { most = Infinity, from = null } = {}) {
      const config = configFor(id);
      if (wholeSet(() => true, most).set === null) throw coded('LAB_SPEC_INVALID', 'no set is of so few flops');
      const readFrom = readerOf(from);
      const contents = new Map();
      for (const [flop, hash] of addresses(config)) {
        const content = readFrom(hash);
        if (content !== null) contents.set(flop, content);
        await yieldTurn();
        if (closed) throw coded('LAB_NOT_FOUND', 'the lab is closed');
      }
      const { set, missing } = wholeSet((flop) => contents.has(flop), most);
      if (set === null) throw coded('LIBRARY_SET_MISSING', 'not all flops of the smallest set are solved', { reason: 'flops', missing });
      return { config: about(config), source: contents.values().next().value.spec.source, from, report: libraryReport(set, contents) };
    },

    /** One solved flop of a configuration: its decisions with what they are asked, and how it ended. */
    flop(id, board, { from = null } = {}) {
      const config = configFor(id);
      const hash = addresses(config).get(flopFor(board));
      const content = hash === undefined ? null : readerOf(from)(hash);
      if (content === null) throw coded('LIBRARY_ITEM_MISSING', 'the flop is not solved');
      const { spec, end, nodes } = content;
      return { config: about(config), source: spec.source, from, board: spec.spot.board, end: { iterations: end.iterations, gapShare: end.gapShare / UNITS.share },
        nodes: flopLines(spec.spot).map((line, at) => decisionOf(line, nodes[at], valueWidths(spec.spot), spec.spot.pot)) };
    },

    /** No file is read and no item written from now on. The children are the lab's to end. */
    close() { closed = true; void batch?.run.stop(); },
  };
}
