// The place the library's batch solves in (#577): the lab's own place for a solve, taken only while nothing of the user's is in it, waits
// for it, or has left it without being seen to end (tools/library-batch.js says what is asked of it; tools/lab-service.js has the place).
//
// Every child is one of the lab's (`owned`): whatever ends a solve of the lab's ends the batch's too, and one whose end was not seen
// keeps the next from starting, whosever it was.

/** How long after the last large-field or game-simulation computation the place is still theirs: they come one after another. */
export const PLACE_LIMITS = Object.freeze({ computedMs: 60_000 });

const stuck = () => Object.assign(new Error('a solver could not be stopped'), { code: 'LAB_STUCK' });

/**
 *   owned         the Set of the lab's children, by their entries; retire(entry, reason) ends one: resolves once it is gone or was given up
 *                 on (it stays in `owned` then)
 *   held()        whether a push/fold solve, a preflop solve or an analysis has the place (a postflop solve is seen by its child: one that
 *                 failed keeps the place for as long as it has one, for the lab still knows its spot by it)
 *   slots()       the push/fold slots there are: { clear(reason) } ends every thread of one, and rejects when it cannot be told
 *   computing()   whether a large-field or game-simulation child is there
 *   admit(spot)   what a flop's solve gets of this machine: { fits, threads, bytes, limit, decisions, hands }
 *   createWorker  makes a child (tools/lab-solver-process.js startLabSolver)
 * Returns { place, expect, during, beside }:
 *   place         what the batch is given
 *   expect()      a request of the user's for the place has come: until what this returns is called, the place is not free, and a ticket
 *                 given before is worth nothing
 *   during(run)   the same while `run` runs
 *   beside(tell, run)  the same for a computation that is not in the place but wants the machine: `tell()` tells the batch to go, and
 *                 its child is seen to have ended before `run` (LAB_STUCK when it is not)
 */
export function createLibraryPlace({ owned, retire, held, slots, computing, admit, createWorker, now = () => performance.now(), limits = PLACE_LIMITS }) {
  let asking = 0; // the user's requests that are not settled
  let turn = 0; // how many there have been
  // When the last computation beside the place had ended, as far as was seen: null while one is there, or was when that was last looked at.
  let computedAt = -Infinity;
  const free = () => {
    computedAt = computing() ? null : computedAt ?? now();
    return computedAt !== null && asking === 0 && !held() && [...owned].every((entry) => entry.retired) && now() - computedAt >= limits.computedMs;
  };
  async function end(entry) {
    await retire(entry, 'library');
    if (owned.has(entry)) throw stuck();
  }
  function expect() {
    let waiting = true;
    asking += 1;
    turn += 1;
    return () => { if (waiting) asking -= 1; waiting = false; };
  }
  async function during(run) {
    const settled = expect();
    try { return await run(); } finally { settled(); }
  }
  return {
    expect,
    during,
    beside: (tell, run) => during(async () => {
      tell();
      await Promise.all([...owned].filter((entry) => entry.library).map(end));
      // (It may be answered before its child was seen to end.)
      try { return await run(); } finally { computedAt = computing() ? null : now(); }
    }),
    place: {
      free,
      admit(spot) {
        const { fits, threads: workers, bytes: needed, limit, decisions, hands } = admit(spot);
        return { fits, workers, maxBytes: limit, needed, limit, decisions, hands };
      },
      // (What is live is not touched: when something came since the batch looked, there is no ticket.)
      async settle() {
        if (!free()) return null;
        const ticket = turn;
        await Promise.all([...[...owned].map(end), ...slots().map((slot) => slot.clear('library'))]);
        return ticket;
      },
      take(ticket) {
        if (ticket !== turn || !free()) return null;
        const worker = createWorker();
        const entry = { worker, pending: new Map(), state: 'running', retired: false, gone: null, exited: false, library: true };
        owned.add(entry);
        worker.on('exit', () => { entry.exited = true; owned.delete(entry); entry.left?.(); });
        // The first to listen for its messages holds the event loop, and with it the study service: that is this one, before unref(),
        // and not the solve's own (tools/library-solve.js).
        worker.on('message', () => {});
        worker.unref?.();
        return { worker, release: () => end(entry) };
      },
    },
  };
}
