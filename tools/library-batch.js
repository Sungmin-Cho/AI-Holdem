// The runner of a bundle of the precomputed library (#577): one item after another, each in a solver child of its own, in the lowest
// place there is. A game, a solve or a request of the user's, and a measurement run all come first: the child goes, and the item is
// solved from its beginning once they are over. What is kept is only what was solved to its end by the code the service started with.
//
// It knows nothing of the service: whether there is a place, a game or a measurement run, and what a child is, it is told.
import { solveItem, systemClock } from './library-solve.js';
import { fileBytes } from './library-store.js';

/** How often it looks around, how many failures in a row end it, and after how many solved items it tells the time by its own. */
export const BATCH_LIMITS = Object.freeze({ lookMs: 2000, failures: 3, basisAfter: 3 });

const over = (state, code) => Object.assign(new Error(code), { over: { state, code } });

/**
 * Starts on `items` (training/solver/library/grid.js bundleItems: { hash, spec, config, work }), in their order. Of what it is given:
 *   store        tools/library-store.js
 *   place        admit(spot)    { fits, workers, maxBytes, needed, limit, decisions, hands }; throws when the spot cannot be prepared
 *                free()         whether nothing of the user's is in the place, or waits for it (from the moment it is asked for)
 *                settle()       ends what has left the place, as it is called, while the place is free. Resolves with a ticket once every child of
 *                               it is known to have ended; rejects when that cannot be told
 *                take(ticket)   { worker, release() } with a child just made, or null when the place is not free, or something was asked for since
 *                               the ticket. Throws when no child could be made. release() ends the child: resolves once it is known to
 *                               have ended, rejects when that cannot be told
 *   playing()    whether a game holds the store
 *   measuring()  'open', 'clear' or 'unknown', of a measurement run
 *   codeSame()   whether the code on the disk is the service's (tools/library-code.js)
 * free, playing, measuring and codeSame throw nothing. Returns
 *   status()     { state, code, waiting, done, solved, total, skipped: [{ config, items, needed, limit }], failed, leftMs, basis, solving }
 *                `state` running | waiting (`waiting`: locked, game, place) | done | stopped (`code`: USER, CODE_CHANGED) | failed (`code`: SOLVER, STUCK,
 *                DISK, FULL); `done` counts the items that are there, `solved` those it solved itself. No flop and no value is told.
 *   wanted()     something of the user's needs the place: its child is told to go now. Whoever asked waits for the child's end.
 *   stop()       ends it for the user. Resolves as `ended` does.
 *   ended        resolves with the last status, always
 */
export function startLibraryBatch({ items, store, place, playing, measuring, codeSame, solve = solveItem, clock = systemClock, limits = BATCH_LIMITS }) {
  const keep = new Set(items.map(({ hash }) => hash));
  const skipped = new Map(); // by configuration
  const spent = { items: 0, ms: 0, work: 0 };
  let state = 'running';
  let code = null;
  let waiting = null;
  let done = 0;
  let failed = 0;
  let inRow = 0;
  let stopping = false;
  let giveWay = null; // tells the child of the item being solved to go
  let wake = () => {}; // ends a rest

  const obstacle = () => (measuring() !== 'clear' ? 'locked' : playing() ? 'game' : place.free() ? null : 'place');
  const goOn = () => { if (stopping) throw over('stopped', 'USER'); };
  async function rest(why) {
    state = 'waiting';
    waiting = why;
    await new Promise((resolve) => {
      const cancel = clock.after(limits.lookMs, resolve);
      wake = () => { cancel(); resolve(); };
    });
    goOn();
  }
  function fail() {
    if (!codeSame()) throw over('stopped', 'CODE_CHANGED');
    failed += 1;
    inRow += 1;
    if (inRow >= limits.failures) throw over('failed', 'SOLVER');
  }

  /** Solves `item` with a child just made, and looks around while it does: what solveItem says, { ended: true } when it gave way. */
  async function attempt(item, admitted, worker) {
    const controller = new AbortController();
    let unknown = 0;
    let cancel = () => {};
    giveWay = () => controller.abort();
    const look = () => {
      const said = measuring();
      unknown = said === 'unknown' ? unknown + 1 : 0;
      // (The drill's files cannot be read for a moment now and then; twice in a row is taken for a run that is open.)
      if (said === 'open' || unknown > 1 || playing()) giveWay(); else cancel = clock.after(limits.lookMs, look);
    };
    const solving = (async () => solve(worker, { spec: item.spec, admitted, signal: controller.signal, clock }))();
    // Once more after the start is sent: a run or a game that began before this is seen here, and one that begins later at the next look.
    if (measuring() !== 'clear' || playing()) giveWay(); else cancel = clock.after(limits.lookMs, look);
    try { return await solving; } catch { return { failed: 'LIBRARY_SOLVE_FAILED' }; } finally {
      cancel();
      giveWay = null;
    }
  }

  /** One item, until it is there, was passed over, or failed. */
  async function bring(item) {
    for (;;) {
      const why = obstacle();
      if (why !== null) { await rest(why); continue; }
      state = 'running';
      waiting = null;
      if (store.read(item.hash) !== null) { done += 1; return; }
      let admitted;
      try { admitted = place.admit(item.spec.spot); } catch { fail(); return; }
      if (!admitted.fits) {
        const { items: count = 0, needed = 0 } = skipped.get(item.config) ?? {};
        skipped.set(item.config, { config: item.config, items: count + 1, needed: Math.max(needed, admitted.needed), limit: admitted.limit });
        return;
      }
      // (Nothing was waited for since the place was looked at: what is ended now is what had left it, and nothing of a request that came since.)
      let ticket;
      try { ticket = await place.settle(); } catch { throw over('failed', 'STUCK'); }
      // From here to the start nothing is waited for: no request can come between.
      goOn();
      // (A child is made of the code on the disk, whatever the service runs. It takes some milliseconds to read, so it comes before the look.)
      if (!codeSame()) throw over('stopped', 'CODE_CHANGED');
      if (obstacle() !== null) continue;
      let held;
      try { held = place.take(ticket); } catch { fail(); return; }
      if (held === null) { await rest('place'); continue; }
      const begun = clock.now();
      const result = await attempt(item, admitted, held.worker);
      try { await held.release(); } catch { throw over('failed', 'STUCK'); }
      // (Something of the user's may have waited for that child, too: it begins before the folder is looked through.)
      await new Promise((resolve) => { setImmediate(resolve); });
      goOn();
      if (result.ended) continue; // what it gave way to is waited for there
      if (result.failed) { fail(); return; }
      if (!codeSame()) throw over('stopped', 'CODE_CHANGED');
      if (!store.makeRoom({ keep, hash: item.hash, incoming: fileBytes(result.content) })) throw over('failed', 'FULL');
      if (!store.write(item.hash, result.content)) throw over('failed', 'DISK');
      done += 1;
      inRow = 0;
      spent.items += 1;
      spent.ms += clock.now() - begun;
      spent.work += item.work;
      return;
    }
  }
  async function run() {
    // (It is begun inside the lab's gate, which waits for nothing: what is in the way is told at once, and the folder is looked
    // through once the gate has been left.)
    waiting = obstacle();
    if (waiting !== null) state = 'waiting';
    await new Promise((resolve) => { setImmediate(resolve); });
    goOn();
    if (!store.makeRoom({ keep, incoming: 0 })) throw over('failed', 'FULL');
    for (const item of items) {
      await bring(item);
      // (Hundreds may be there already: the service answers between them.)
      await new Promise((resolve) => { setImmediate(resolve); });
      goOn();
    }
  }

  function status() {
    // (They go in their order, and each that was gone through is one of these.)
    const past = done + failed + [...skipped.values()].reduce((sum, { items: count }) => sum + count, 0);
    const work = items.slice(past).reduce((sum, item) => sum + item.work, 0);
    const measured = spent.items >= limits.basisAfter;
    return { state, code, waiting, done, solved: spent.items, total: items.length, skipped: [...skipped.values()], failed,
      leftMs: Math.round(measured ? work * spent.ms / spent.work : work * 1000), basis: measured ? 'measured' : 'reference', solving: giveWay !== null };
  }
  const ended = run().then(() => ({ state: 'done', code: null }), (error) => error.over ?? { state: 'failed', code: 'SOLVER' }).then((last) => {
    ({ state, code } = last);
    waiting = null;
    return status();
  });
  return {
    status, ended,
    wanted() { giveWay?.(); },
    stop() { stopping = true; giveWay?.(); wake(); return ended; },
  };
}
