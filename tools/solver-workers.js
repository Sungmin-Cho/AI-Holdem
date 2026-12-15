// The coordinator of the solver kernel's worker threads (training/solver/kernel*.js is the pure kernel).
//
//   const solver = await createWorkerSolver({ kernelSpot, threads, maxBytes, utility, signal });
//   await solver.iterate();          // one DCFR iteration, committed only once both traversals are done
//   await solver.exploitability();   // chip EV: a number (cfr.js's); a general utility: { gains: [g0, g1] }
//   const pages = await solver.exportFinal(); // the storage in canonical order, after every worker has ended
//   const { confirmed } = await solver.close(); // idempotent; retries a termination that was not confirmed
//
// threads 0 solves in this thread; threads 1 (or a spot with no street to split at) runs one whole worker; threads 2+
// runs shard workers for the coordinator's upper part (kernel-split.js). The numbers do not depend on the count.
//
// Fail-closed: one operation at a time (another is refused with SOLVER_BUSY and changes nothing); every answer of a
// worker is checked before it is used; a worker that fails, dies, exits, answers wrongly or too late breaks the
// solver. Breaking rejects what is in flight, drops the uncommitted iteration and terminates every owned worker; a
// worker whose end is not seen within `terminateMs` stays owned, and close() tries again. Nothing half done leaves.
import { Worker } from 'node:worker_threads';
import { LANES, createPart, plainTyped } from '../training/solver/kernel.js';
import { canonicalPageCells, canonicalPages, createLocalSolver, createSplitSolver, estimateKernelBytes, planSplit } from '../training/solver/kernel-split.js';
import { checkUtility, chipUtility, generalUtility } from '../training/solver/kernel-utility.js';
import { PROTOCOL } from './solver-worker-thread.js';

const WORKER_URL = new URL('./solver-worker-thread.js', import.meta.url);
export const WORKER_LIMITS = Object.freeze({
  roundTripMs: 120_000,
  terminateMs: 5_000,
  // The heap of a worker: the storage and the strength tables are typed arrays outside it, so this bounds only a
  // runaway heap (it becomes that worker's failure, not the process's).
  maxOldGenerationSizeMb: 512,
});

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const KERNEL_CODE = /^SOLVER_[A-Z_]+$/;
const asCoded = (error) => (typeof error?.code === 'string' && KERNEL_CODE.test(error.code) ? error
  : coded(error instanceof RangeError ? 'SOLVER_TOO_LARGE' : 'SOLVER_INTERNAL', String(error?.message ?? error)));

/** A worker of `role` ('whole' or 'shard'): its own heap limit, none of the parent's flags. */
export function defaultCreateWorker(role) {
  return new Worker(WORKER_URL, { execArgv: [], resourceLimits: { maxOldGenerationSizeMb: WORKER_LIMITS.maxOldGenerationSizeMb }, workerData: { role } });
}

// What a worker needs of a kernel spot (structured clone copies it).
const spotForWorker = (spot) => ({ street: spot.street, pot: spot.pot, stack: spot.stack, board: spot.board, deck: spot.deck, hands: spot.hands,
  templateSet: spot.templateSet, layout: spot.layout });

const lanesOf = (part, role) => ({ role, forced: part.lanes.forced, blocks: part.lanes.blocks, fold: part.lanes.fold, showdown: part.lanes.showdown });

/**
 * SOLVER_WORKER_FAILED unless `pages` holds Float32Array pages of exactly `cells` lengths, finite, each on an ordinary
 * ArrayBuffer of its own (kernel.js plainTyped: shared memory could still be written by another thread). Every index
 * is looked at (a list with a hole keeps its length), and each page is read once: the lists returned are new ones
 * holding the pages checked.
 */
function checkPages(pages, cells, buffers = new Set()) {
  const bad = () => coded('SOLVER_WORKER_FAILED', 'the storage a worker sent is malformed');
  if (!pages || typeof pages !== 'object') throw bad();
  const lists = [pages.regrets, pages.sums];
  if (!lists.every((list) => Array.isArray(list) && list.length === cells.length)) throw bad();
  const [regrets, sums] = lists.map((list) => {
    const out = new Array(cells.length);
    for (let k = 0; k < cells.length; k += 1) {
      const page = list[k];
      const typed = plainTyped(page, 'Float32Array');
      if (!typed || typed.length !== cells[k] || buffers.has(typed.buffer)) throw bad();
      buffers.add(typed.buffer);
      for (let i = 0; i < typed.length; i += 1) if (!Number.isFinite(page[i])) throw bad();
      out[k] = page;
    }
    return out;
  });
  return { regrets, sums };
}

// The longest delay a Node timer keeps: a longer one (or Infinity) fires after 1 ms, with a warning.
const MAX_TIMER_MS = 2 ** 31 - 1;
const timerOk = (ms) => typeof ms === 'number' && ms > 0 && ms <= MAX_TIMER_MS;

/**
 * A solver for a kernel spot (training/solver/kernel-tree.js prepareKernelSpot). Options:
 *   threads       0 (this thread), 1 (one whole worker) or more (shard workers, at most one per card)
 *   maxBytes      SOLVER_TOO_LARGE, before any worker starts, when estimateKernelBytes says more
 *   utility       a general utility table (kernel-utility.js generalUtility); chip EV when omitted
 *   signal        an AbortSignal: aborting closes the solver (SOLVER_CLOSED)
 *   roundTripMs   how long a worker may take to answer one request
 *   terminateMs   how long to wait for every worker's end when closing
 *   createWorker  (role) => a Worker (tests inject faults here)
 *   lanes         0 or 8 forces the kernel's terminal lanes in every part (tests); null chooses per block
 * A start that fails ends the workers it started and rejects; the error carries `close()` to retry an end that was
 * not confirmed.
 */
export async function createWorkerSolver({ kernelSpot: spot, threads = 0, maxBytes = Infinity, utility = null, signal = null,
  roundTripMs = WORKER_LIMITS.roundTripMs, terminateMs = WORKER_LIMITS.terminateMs, createWorker = defaultCreateWorker, lanes = null } = {}) {
  if (!Number.isInteger(threads) || threads < 0) throw coded('SOLVER_SPEC_INVALID', 'threads');
  if (lanes !== null && lanes !== 0 && lanes !== LANES) throw coded('SOLVER_SPEC_INVALID', 'lanes');
  if (!(maxBytes > 0)) throw coded('SOLVER_SPEC_INVALID', 'maxBytes');
  if (!timerOk(roundTripMs) || !timerOk(terminateMs)) throw coded('SOLVER_SPEC_INVALID', 'timeouts');
  const internal = checkUtility(spot, utility === null ? chipUtility(spot) : generalUtility(spot, utility));
  const plan = planSplit(spot, { threads });
  const estimate = estimateKernelBytes(spot, { threads, lanes, general: internal.general });
  if (!(estimate.total <= maxBytes)) throw coded('SOLVER_TOO_LARGE', 'the solve needs more memory than the limit');
  if (signal?.aborted) throw coded('SOLVER_CLOSED', 'cancelled before the start');
  if (threads === 0) return localSolver({ spot, internal, lanes, estimate, signal });
  return workerSolver({ spot, plan, internal, lanes, estimate, signal, roundTripMs, terminateMs, createWorker });
}

// threads: 0. Every operation runs to its end in the call (the kernel is synchronous), so a second one cannot start
// inside it; a failure inside leaves the solver broken.
function localSolver({ spot, internal, lanes, estimate, signal }) {
  let local;
  try { local = createLocalSolver({ spot, utility: internal, lanes }); } catch (error) { throw asCoded(error); }
  let state = 'ready';
  let failure = null;
  const refusal = () => coded(failure.code, failure.message);
  const onAbort = () => { if (!failure) { failure = coded('SOLVER_CLOSED', 'cancelled'); state = 'closed'; } };
  signal?.addEventListener('abort', onAbort, { once: true });
  const operate = (run) => {
    if (failure) return Promise.reject(refusal());
    if (state !== 'ready') return Promise.reject(coded('SOLVER_BUSY', 'another operation is running'));
    state = 'busy';
    try {
      const result = run();
      if (state === 'busy') state = 'ready';
      return Promise.resolve(result);
    } catch (error) {
      failure = asCoded(error);
      state = 'broken';
      return Promise.reject(refusal());
    }
  };
  const copy = (pages) => ({ regrets: pages.regrets.map((page) => page.slice()), sums: pages.sums.map((page) => page.slice()) });
  return {
    get state() { return state; },
    get iteration() { return local.solver.iteration; },
    bytes: estimate.total,
    threads: 0,
    role: 'local',
    diagnostics: { lanes: [lanesOf(local.upper, 'upper'), lanesOf(local.shard, 'shard')] },
    iterate: () => operate(() => local.solver.iterate()),
    exploitability: () => operate(() => local.solver.exploitability()),
    /** A copy of the storage in canonical order (tests compare checkpoints): later iterations do not change it. */
    peekStorage() {
      if (failure) throw refusal();
      if (state !== 'ready') throw coded('SOLVER_BUSY', 'another operation is running');
      return copy(local.pages());
    },
    exportFinal() {
      return operate(() => {
        const pages = local.pages();
        failure = coded('SOLVER_CLOSED', 'the storage was exported');
        state = 'closed';
        signal?.removeEventListener('abort', onAbort);
        return pages;
      });
    },
    close() {
      if (!failure) { failure = coded('SOLVER_CLOSED', 'closed'); state = 'closed'; }
      signal?.removeEventListener('abort', onAbort);
      return Promise.resolve({ confirmed: true });
    },
  };
}

async function workerSolver({ spot, plan, internal, lanes, estimate, signal, roundTripMs, terminateMs, createWorker }) {
  const shards = plan.split;
  const size = [spot.hands[0].c1.length, spot.hands[1].c1.length];
  const records = [];
  const owned = new Set();
  let state = 'starting';
  let failure = null;
  let closing = false;
  let terminating = null;
  let seq = 0;
  let split = null;
  let iteration = 0;
  const lanesSeen = [];
  const refusal = () => coded(failure.code, failure.message);

  // ------------------------------------------------------------ failure and the end of the workers
  function askToEnd(record) {
    try { record.worker.postMessage({ protocol: PROTOCOL, seq: 0, type: 'close' }); } catch { /* it may be gone already */ }
    try {
      Promise.resolve(record.worker.terminate()).then(() => record.ended(), () => { /* not confirmed */ });
    } catch { /* not confirmed */ }
  }

  // Asks every owned worker to end and waits for their ends, at most terminateMs. A worker that becomes owned while
  // this runs (its constructor returned during a cancellation) is asked in the same run.
  function endAll() {
    closing = true;
    if (terminating) return terminating;
    const run = (async () => {
      let timer = null;
      const bound = new Promise((resolve) => { timer = setTimeout(resolve, terminateMs); });
      const asked = new Set();
      for (;;) {
        const fresh = [...owned].filter((record) => !asked.has(record));
        if (fresh.length === 0) break;
        for (const record of fresh) {
          asked.add(record);
          if (!record.exited) askToEnd(record);
        }
        // Past the bound this returns at once: what is still running stays owned.
        await Promise.race([Promise.all(fresh.map((record) => record.end)), bound]);
      }
      clearTimeout(timer);
      for (const record of [...owned]) if (record.exited) owned.delete(record);
      return { confirmed: owned.size === 0 };
    })();
    terminating = run;
    run.then(() => { if (terminating === run) terminating = null; });
    return run;
  }

  function fail(error) {
    if (!failure) {
      failure = error;
      state = error.code === 'SOLVER_CLOSED' ? 'closed' : 'broken';
      split?.breakWith(error);
      signal?.removeEventListener('abort', onAbort);
      for (const record of records) {
        const pending = record.pending;
        if (!pending) continue;
        record.pending = null;
        clearTimeout(pending.timer);
        pending.reject(error);
      }
    }
    return endAll();
  }
  const onAbort = () => { void fail(coded('SOLVER_CLOSED', 'cancelled')); };
  signal?.addEventListener('abort', onAbort, { once: true });

  // ------------------------------------------------------------ messages
  // Every field is read once and only its type is trusted before it is used: a field of another type (an object
  // whose conversion to text throws, say) is a protocol error like any other, never an exception out of here.
  function onMessage(record, message) {
    if (failure) return; // an answer that arrives after a failure is ignored
    const wrong = (what) => void fail(coded('SOLVER_WORKER_FAILED', `protocol error: ${what}`));
    try {
      const pending = record.pending;
      if (!pending) return wrong('an answer nobody asked for');
      if (!message || typeof message !== 'object' || message.protocol !== PROTOCOL || message.seq !== pending.seq) return wrong('not the answer to the request');
      const type = message.type;
      if (type === 'error') {
        const code = message.code;
        const text = message.message;
        return void fail(coded(typeof code === 'string' && KERNEL_CODE.test(code) ? code : 'SOLVER_WORKER_FAILED',
          `a worker failed: ${typeof text === 'string' ? text : '(no message)'}`));
      }
      if (type !== pending.expect) return wrong(`${typeof type === 'string' ? type : 'an answer of no type'} for ${pending.type}`);
      record.pending = null;
      clearTimeout(pending.timer);
      pending.resolve(message);
    } catch {
      wrong('a malformed answer');
    }
  }

  function request(record, type, expect, body = {}, transfer = []) {
    return new Promise((resolve, reject) => {
      if (failure) { reject(refusal()); return; }
      if (record.pending) { reject(coded('SOLVER_INTERNAL', 'a worker already has a request')); return; }
      seq += 1;
      const timer = setTimeout(() => { void fail(coded('SOLVER_WORKER_FAILED', `a worker did not answer ${type} in time`)); }, roundTripMs);
      record.pending = { seq, type, expect, resolve, reject, timer };
      try {
        record.worker.postMessage({ protocol: PROTOCOL, seq, type, ...body }, transfer);
      } catch (error) {
        void fail(coded('SOLVER_WORKER_FAILED', `could not send ${type}: ${error?.message ?? error}`));
      }
    });
  }

  function startWorker(role, index) {
    let worker;
    try { worker = createWorker(role); } catch (error) { throw coded('SOLVER_WORKER_FAILED', `could not start a worker: ${error?.message ?? error}`); }
    const record = { role, index, worker, pending: null, exited: false };
    record.end = new Promise((resolve) => { record.ended = () => { record.exited = true; resolve(); }; });
    owned.add(record);
    records.push(record);
    try {
      worker.on('message', (message) => onMessage(record, message));
      worker.on('error', (error) => { void fail(coded('SOLVER_WORKER_FAILED', `a worker died: ${error?.message ?? error}`)); });
      worker.on('messageerror', () => { void fail(coded('SOLVER_WORKER_FAILED', 'a message could not be read')); });
      // A latch: an ended worker does not announce it again (Node 26 emits no second exit after terminate()).
      worker.on('exit', (code) => {
        record.ended();
        if (!closing) void fail(coded('SOLVER_WORKER_FAILED', `a worker exited (${code})`));
      });
    } catch (error) {
      throw coded('SOLVER_WORKER_FAILED', `could not watch a worker: ${error?.message ?? error}`);
    }
    return record;
  }

  // ------------------------------------------------------------ start
  let upper = null;
  const expected = estimate.workers.map((share) => share.storage);
  async function start() {
    if (shards) {
      try { upper = createPart({ spot, utility: internal, lanes, role: 'upper' }); } catch (error) { throw asCoded(error); }
      lanesSeen.push(lanesOf(upper, 'upper'));
    }
    const roles = shards ? plan.entries.map(() => 'shard') : ['whole'];
    // A cancellation (even one inside a worker's constructor) stops the start: no further worker is made.
    for (let index = 0; index < roles.length && !failure; index += 1) startWorker(roles[index], index);
    const shared = spotForWorker(spot);
    const answers = await Promise.all(records.map((record, h) => request(record, 'init', 'ready',
      shards ? { spot: shared, utility: internal, entries: plan.entries[h], lanes } : { spot: shared, utility: internal, lanes })));
    answers.forEach((answer, h) => {
      if (answer.bytes !== expected[h] || answer.cells !== expected[h] / 8) throw coded('SOLVER_INTERNAL', 'a worker holds other storage than the estimate');
      const reported = Array.isArray(answer.lanes) ? answer.lanes : [];
      const names = shards ? ['shard'] : ['upper', 'shard'];
      // By index: a report with a hole keeps its length.
      if (reported.length !== names.length) throw coded('SOLVER_WORKER_FAILED', 'a worker did not take the lanes it was given');
      for (let k = 0; k < names.length; k += 1) {
        const entry = reported[k];
        if (!entry || entry.forced !== lanes) throw coded('SOLVER_WORKER_FAILED', 'a worker did not take the lanes it was given');
        lanesSeen.push({ role: names[k], worker: h, forced: entry.forced, blocks: entry.blocks, fold: entry.fold, showdown: entry.showdown });
      }
    });
    if (shards) {
      const spares = records.map(() => [null, null]);
      const limit = [2 * internal.bound * size[1], 2 * internal.bound * size[0]];
      const transport = {
        sync: false,
        async eval({ previous, pl, mode, reach }) {
          const outs = await Promise.all(records.map((record, h) => {
            const spare = spares[h][pl];
            spares[h][pl] = null;
            const body = spare ? { previous, pl, mode, reach, spare } : { previous, pl, mode, reach };
            return request(record, 'eval', 'outs', body, spare ? [spare.buffer] : []).then((answer) => {
              const buffer = answer.buffer;
              const typed = plainTyped(buffer, 'Float64Array');
              if (!typed || typed.length !== plan.entries[h].length * size[pl]) {
                throw coded('SOLVER_WORKER_FAILED', 'child vectors of the wrong shape');
              }
              // Before anything is summed or updated: a finite value can still be out of any traversal's range.
              for (let i = 0; i < buffer.length; i += 1) if (!(Math.abs(buffer[i]) <= limit[pl])) throw coded('SOLVER_WORKER_FAILED', 'a child value is out of range');
              return buffer;
            });
          }));
          outs.forEach((buffer, h) => { spares[h][pl] = buffer; });
          return outs;
        },
      };
      split = createSplitSolver({ spot, plan, upper, transport, utility: internal });
    }
  }

  try {
    await start();
    if (failure) throw refusal();
  } catch (error) {
    const reason = failure ?? asCoded(error);
    const { confirmed } = await fail(reason);
    const rejected = coded(reason.code, reason.message);
    rejected.confirmed = confirmed;
    rejected.close = () => endAll();
    throw rejected;
  }
  state = 'ready';

  // ------------------------------------------------------------ operations
  // `run` does the work (it may wait); `commit` takes its result in the same step as the last failure check, with
  // nothing awaited between them, so a close that lands while the result is on its way meets nothing published: the
  // caller is refused and the iteration count stays.
  async function operate(run, commit) {
    if (failure) throw refusal();
    if (state !== 'ready') throw coded('SOLVER_BUSY', 'another operation is running');
    state = 'busy';
    let value;
    try {
      const answer = await run();
      if (failure) throw refusal();
      value = commit(answer);
    } catch (error) {
      if (!failure) void fail(asCoded(error));
      throw refusal();
    }
    state = 'ready';
    return value;
  }

  // A worker's exploitability answer: the gap (chip EV) or two gains, each value read once.
  function valueOf(answer) {
    const gap = answer.gap;
    const gains = answer.gains;
    const ok = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
    if (!internal.general) {
      if (!ok(gap) || gains !== undefined) throw coded('SOLVER_WORKER_FAILED', 'not an exploitability');
      return gap;
    }
    // Both by index: a list with a hole keeps its length.
    if (gap !== undefined || !Array.isArray(gains) || gains.length !== 2) throw coded('SOLVER_WORKER_FAILED', 'not two gains');
    const first = gains[0];
    const second = gains[1];
    if (!ok(first) || !ok(second)) throw coded('SOLVER_WORKER_FAILED', 'not two gains');
    return { gains: [first, second] };
  }

  const whole = shards ? null : records[0];
  return {
    get state() { return state; },
    // The coordinator's own count, published only by a completed operation (a split solver counts too, but a close
    // can land after its count and before the operation completes).
    get iteration() { return iteration; },
    bytes: estimate.total,
    threads: records.length,
    role: shards ? 'shard' : 'whole',
    diagnostics: { lanes: lanesSeen },
    iterate() {
      return operate(() => (shards ? split.iterate() : request(whole, 'iterate', 'done')), (answer) => {
        const next = shards ? answer : answer.iteration;
        if (next !== iteration + 1) throw coded(shards ? 'SOLVER_INTERNAL' : 'SOLVER_WORKER_FAILED', 'another iteration was counted');
        iteration = next;
        return iteration;
      });
    },
    exploitability() {
      return operate(() => (shards ? split.exploitability() : request(whole, 'exploitability', 'value')),
        (answer) => (shards ? answer : valueOf(answer)));
    },
    /**
     * The storage, in canonical order, once every worker has ended. A close() or an abort before that, or an end
     * that is not confirmed, drops it: the call is refused (SOLVER_CLOSED, SOLVER_TERMINATION_UNCONFIRMED).
     */
    async exportFinal() {
      if (failure) throw refusal();
      if (state !== 'ready') throw coded('SOLVER_BUSY', 'another operation is running');
      state = 'exporting';
      let pages;
      try {
        if (shards) {
          const buffers = new Set();
          const own = checkPages(upper.pages(), [plan.pageCells.upper], buffers);
          const held = await Promise.all(records.map((record) => request(record, 'export', 'pages')));
          if (failure) throw refusal();
          const holderPages = held.map((answer, h) => checkPages(answer, plan.entries[h].map((entry) => plan.pageCells.slot[entry.slot]), buffers));
          pages = canonicalPages(plan, own, holderPages);
        } else {
          const answer = await request(whole, 'export', 'pages');
          if (failure) throw refusal();
          pages = checkPages(answer, canonicalPageCells(plan));
        }
      } catch (error) {
        if (!failure) void fail(asCoded(error));
        throw refusal();
      }
      const { confirmed } = await endAll();
      if (failure) { pages = null; throw refusal(); }
      if (!confirmed) {
        pages = null;
        failure = coded('SOLVER_TERMINATION_UNCONFIRMED', 'a worker was not seen to end');
        state = 'broken';
        signal?.removeEventListener('abort', onAbort);
        throw refusal();
      }
      failure = coded('SOLVER_CLOSED', 'the storage was exported');
      state = 'closed';
      signal?.removeEventListener('abort', onAbort);
      return pages;
    },
    /** Ends every worker; { confirmed } says whether all were seen to end. Call again to retry. */
    close() {
      return fail(failure ?? coded('SOLVER_CLOSED', 'closed'));
    },
  };
}
