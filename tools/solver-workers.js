// The coordinator of the solver kernel's worker threads (training/solver/kernel*.js is the pure kernel).
//
//   const solver = await createWorkerSolver({ kernelSpot, threads, maxBytes, utility, signal });
//   await solver.iterate();          // one DCFR iteration, committed only once both traversals are done
//   await solver.exploitability();   // chip EV: a number (cfr.js's); a general utility: { gains: [g0, g1] }
//   const copy = await solver.copyStorage();  // a copy of the storage in canonical order; the solve can go on
//   solver.setActive(1);             // how many workers compute at once, from the next traversal on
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
import { addAbortListener } from 'node:events';
import { Worker } from 'node:worker_threads';
import { SOLVER_CODE, asCoded, isObject, listOf, plainTyped, textOf, wholeTyped } from '../training/solver/kernel-base.js';
import { ownSpot } from '../training/solver/kernel-spot.js';
import { hotEligible, hotOf } from '../training/solver/kernel-heap.js';
import { checkLocks, createPart } from '../training/solver/kernel.js';
import { canonicalPageCells, canonicalPages, createLocalSolver, createSplitSolver, estimateKernelBytes, exportNeed, kernelBudget, planSplit, strategyQuery, valuesQuery, outsideQuery } from '../training/solver/kernel-split.js';
import { spotUtility } from '../training/solver/kernel-utility.js';
import { hotCheck, hotCheckBytes } from './solver-hot-check.js';
import { PROTOCOL, ownPage } from './solver-worker-thread.js';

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

const abortedOf = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted').get;
/** Whether `signal` is aborted, by the signal's own state; null when it is no AbortSignal. */
function abortedNow(signal) {
  try { return abortedOf.call(signal); } catch { return null; }
}

/**
 * Calls `run` every time `signal` announces an abort, until the returned function is called. Being called is no more
 * than a hint: `run` asks the signal itself (abortedNow), as every operation does, since anybody can send the event.
 * So the listener stays after a false one. addAbortListener gives it what only Node can (an earlier listener that stops
 * the event does not hide it); it is handed not the signal but its two methods, as the signal was born with them and
 * without `once`, so no method the signal carries of its own is called. Node's own methods still read things of the
 * signal and can throw: one that cannot be listened to is refused, and one that cannot be left keeps a listener that
 * finds the solve ended.
 */
function onAbort(signal, run) {
  if (signal === null) return () => {};
  const { addEventListener, removeEventListener } = EventTarget.prototype;
  let listening;
  try {
    listening = addAbortListener({
      aborted: false,
      addEventListener: (type, listener, options) => addEventListener.call(signal, type, listener, { ...options, once: false }),
      removeEventListener: (type, listener) => removeEventListener.call(signal, type, listener),
    }, run);
  } catch { throw coded('SOLVER_SPEC_INVALID', 'signal'); }
  return () => { try { listening[Symbol.dispose](); } catch { /* it stays on the signal */ } };
}

/** The options of a worker of `role` ('whole' or 'shard'): its own heap limit, none of the parent's flags. */
export const workerOptions = (role) => ({ execArgv: [], resourceLimits: { maxOldGenerationSizeMb: WORKER_LIMITS.maxOldGenerationSizeMb }, workerData: { role } });

export function defaultCreateWorker(role) {
  return new Worker(WORKER_URL, workerOptions(role));
}

const lanesOf = (part, role) => ({ role, forced: part.lanes.forced, blocks: part.lanes.blocks, fold: part.lanes.fold, showdown: part.lanes.showdown });

/**
 * The storage of a solve from its holders, [{ pages, cells }]: SOLVER_WORKER_FAILED unless each one's `pages` holds
 * Float32Array pages of exactly `cells` lengths, finite, each on an ordinary ArrayBuffer of its own (kernel-base.js
 * plainTyped: shared memory could still be written by another thread). Every page of every holder is read once, all of
 * them before any is checked: the lists returned are new ones holding the pages checked.
 */
function checkPages(holders) {
  const bad = () => coded('SOLVER_WORKER_FAILED', 'the storage a worker sent is malformed');
  const taken = holders.map(({ pages, cells }) => {
    const lists = [listOf(pages.regrets, cells.length), listOf(pages.sums, cells.length)];
    if (lists.includes(null)) throw bad();
    return lists;
  });
  const buffers = new Set();
  taken.forEach((lists, h) => lists.forEach((list) => list.forEach((page, k) => {
    const typed = plainTyped(page, 'Float32Array');
    if (!typed || typed.length !== holders[h].cells[k] || buffers.has(typed.buffer)) throw bad();
    buffers.add(typed.buffer);
    for (let i = 0; i < typed.length; i += 1) if (!Number.isFinite(page[i])) throw bad();
  })));
  return taken.map(([regrets, sums]) => ({ regrets, sums }));
}

// Why a shard that was to be hot is not, in the order one of several is told. The first four a worker finds as it makes
// its part (kernel-heap.js openHeaps); the others are the coordinator's.
const WORKER_REASONS = Object.freeze(['no-webassembly', 'not-compiled', 'no-memory', 'shape']);
const REASONS = Object.freeze([...WORKER_REASONS, 'not-admitted', 'check-failed', 'pin-stale']);
/**
 * What the shards' engines are together: { name: 'wasm' | 'js' | 'mixed', reason }. `note` is what the check at the start
 * noted. A shard with no entries runs nothing and says null (kernel.js createPart): it is passed over, and when no shard
 * says anything neither does the solver.
 */
export function engineOf(engines, note = null) {
  const said = engines.filter((engine) => engine !== null);
  if (said.length === 0) return null;
  const names = new Set(said.map(({ name }) => name));
  const reasons = [...said.map(({ reason }) => reason), note].filter((reason) => reason !== null);
  return Object.freeze({ name: names.size === 1 ? [...names][0] : 'mixed', reason: REASONS.find((reason) => reasons.includes(reason)) ?? null });
}
/** The engine a worker says its shard runs on, read once: SOLVER_WORKER_FAILED for anything a worker cannot say. */
function saidEngine(engine) {
  const { name, reason } = isObject(engine) ? engine : {};
  if (!(name === 'wasm' && reason === null) && !(name === 'js' && WORKER_REASONS.includes(reason))) throw coded('SOLVER_WORKER_FAILED', 'a worker does not say how it runs');
  return { name, reason };
}

// The longest delay a Node timer keeps: a longer one (or Infinity) fires after 1 ms, with a warning.
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Whether `count` workers may compute at once: a whole number, 1 or more (more than there are means all of them). */
const activeOk = (count) => count === Infinity || (Number.isSafeInteger(count) && count >= 1);
const timerOk = (ms) => typeof ms === 'number' && ms > 0 && ms <= MAX_TIMER_MS;

/**
 * A solver for a kernel spot (training/solver/kernel-tree.js prepareKernelSpot). Options:
 *   threads       0 (this thread), 1 (one whole worker) or more (shard workers, at most one per card)
 *   active        how many of the shard workers compute at once (all of them when omitted); see setActive
 *   maxBytes      SOLVER_TOO_LARGE, before any worker starts, when estimateKernelBytes says more; and of a solve in heaps
 *                 when its export, which copies them, would hold more (exportNeed: refused before it begins)
 *                 The limit is on what those estimates count. At the start that is not what queries will keep: who asks
 *                 queries admits it too, as the lab does (training/solver/flop-limits.js flopQueryBytes); the export's
 *                 need counts it. The lists of the split are in none
 *   utility       a general utility table (kernel-utility.js generalUtility); omitted, the spot's own: chip EV, or a
 *                 tournament spot's ICM table (spotUtility, which refuses one given for such a spot)
 *   signal        an AbortSignal: aborting closes the solver (SOLVER_CLOSED)
 *   roundTripMs   how long a worker may take to answer one request; Infinity sets no timer (the caller then decides
 *                 when a request took too long, and closes the solver)
 *   terminateMs   how long to wait for every worker's end when closing
 *   createWorker  (role) => a Worker, or what behaves as one: it does not touch the memory of a message it has sent
 *                 (tests inject faults here)
 *   lanes         0 or LANES (kernel.js) forces the kernel's terminal lanes in every part (tests); null chooses per block
 *   locks         the decisions whose player does not choose (training/solver/locks.js packLocks), checked before any
 *                 worker starts; every part of the solve reads the one shared copy
 *   hot           { limit } (kernel-heap.js hotOf) to run the shards' hot loops in WebAssembly, for a solve that is
 *                 eligible (hotEligible: a flop in chips); false, and any other solve: the JavaScript kernel. The numbers
 *                 are the same. `engine` of the solver then says how it runs: { name: 'wasm' | 'js' | 'mixed', reason };
 *                 null when it was not asked or not eligible. Asked with a `maxBytes` that only the JavaScript kernel
 *                 fits in, or that the check of the machine, not made yet, does not fit in, that is what solves it
 *                 ('not-admitted')
 * A start that fails ends the workers it started and rejects; the error carries `close()` to retry an end that was
 * not confirmed. What these may be for the solve to be what it says: training/solver/kernel-base.js.
 */
export async function createWorkerSolver({ kernelSpot, threads = 0, active = Infinity, maxBytes = Infinity, utility = null, signal = null,
  roundTripMs = WORKER_LIMITS.roundTripMs, terminateMs = WORKER_LIMITS.terminateMs, createWorker = defaultCreateWorker, lanes = null, locks: given = null, hot: asked = false } = {}) {
  if (!(maxBytes > 0)) throw coded('SOLVER_SPEC_INVALID', 'maxBytes');
  if (!activeOk(active)) throw coded('SOLVER_SPEC_INVALID', 'active');
  if (!(roundTripMs === Infinity || timerOk(roundTripMs)) || !timerOk(terminateMs)) throw coded('SOLVER_SPEC_INVALID', 'timeouts');
  if (signal !== null && abortedNow(signal) === null) throw coded('SOLVER_SPEC_INVALID', 'signal');
  let spot;
  let internal;
  let plan;
  let estimate;
  let locks;
  let hot;
  let bytes;
  let engine = null;
  try {
    hot = hotOf(asked);
    spot = ownSpot(kernelSpot);
    internal = spotUtility(spot, utility);
    plan = planSplit(spot, { threads });
    locks = given === null ? null : checkLocks(spot, given);
    const options = { threads, lanes, general: internal.general, locks };
    if (hot && !hotEligible({ spot, general: internal.general, lanes, locks })) hot = false;
    if (hot) {
      const budget = kernelBudget(spot, { ...options, hot });
      // The check of the machine is within the limit too (a solve of the lab says no limit here: tools/lab-solver-job.js).
      // It is held against the check's own largest alone, not with what this call holds by then (the utility's and the
      // entries' tables and the spot's copy, tens of KB on a small spot): that is within the precision of a process's own
      // share (BASE_BYTES, 64 MiB), and it can only tell under a limit of about 113 MB (#568).
      if (budget.total <= maxBytes && (maxBytes === Infinity || hotCheckBytes() <= maxBytes)) { estimate = budget.hot; bytes = budget.total; } else {
        hot = false;
        engine = engineOf([{ name: 'js', reason: 'not-admitted' }]);
        estimate = budget.plain;
      }
    } else estimate = estimateKernelBytes(spot, options);
    bytes ??= estimate.total;
  } catch (error) { throw asCoded(error); }
  if (!(bytes <= maxBytes)) throw coded('SOLVER_TOO_LARGE', 'the solve needs more memory than the limit');
  if (abortedNow(signal)) throw coded('SOLVER_CLOSED', 'cancelled before the start');
  let note = null;
  if (hot) {
    // Once for all the workers, before any memory of the solve is taken.
    const check = hotCheck();
    if (check.passed) note = check.reason; else { hot = false; engine = engineOf([{ name: 'js', reason: check.reason }]); }
  }
  const made = { spot, internal, lanes, locks, estimate, bytes, maxBytes, hot, engine, note, signal };
  if (threads === 0) return localSolver(made);
  return workerSolver({ ...made, plan, roundTripMs, terminateMs, createWorker, active });
}

// A promise, and what resolves it.
function notice() {
  let tell;
  const told = new Promise((resolve) => { tell = resolve; });
  return { told, tell };
}

const copyOf = (pages) => ({ regrets: pages.regrets.map((page) => page.slice()), sums: pages.sums.map((page) => page.slice()) });

// The copies an export makes of what is in heaps do not fit: nothing was asked for yet, and the solve can go on.
const tooLargeToExport = () => coded('SOLVER_TOO_LARGE', 'a copy of the storage needs more memory than the limit');

// threads: 0. An operation runs to its end in the call: the kernel is synchronous and reads nothing of its caller's on
// the way. Whatever still gets in between and asks for another one is refused with SOLVER_BUSY, and once it has ended the
// solve the operation is refused and its iteration not counted. A failure leaves the solver broken.
function localSolver({ spot, internal, lanes, locks, estimate, bytes, maxBytes, hot, engine, note, signal }) {
  let local;
  let state = 'ready';
  let failure = null;
  const { told: broken, tell } = notice();
  const refusal = () => coded(failure.code, failure.message);
  let forget = () => {};
  // The first reason stays.
  const end = (reason) => {
    if (failure) return;
    failure = reason;
    state = reason.code === 'SOLVER_CLOSED' ? 'closed' : 'broken';
    local.solver.breakWith(reason);
    // Heaps are let go of with the solve: what leaves of them is a copy, and nothing is read of an ended solve but how far
    // it came. (Without heaps what leaves is the storage itself, and the handle keeps what it always did.)
    if (inHeaps) local = { solver: { iteration: local.solver.iteration } };
    if (state === 'broken') tell();
    forget();
  };
  // The signal's own state decides whether the solve was cancelled. The solver below asks (its `check`) before an
  // operation and again as the last thing before its result is taken: an earlier listener of the signal can ask for
  // something before this one has run.
  const cancelled = () => { if (abortedNow(signal)) end(coded('SOLVER_CLOSED', 'cancelled')); };
  try { local = createLocalSolver({ spot, utility: internal, lanes, check: cancelled, locks, hot }); } catch (error) { throw asCoded(error); }
  const { plan, parts } = local;
  const inHeaps = parts.shard.engine?.name === 'wasm';
  if (hot) engine = engineOf([parts.shard.engine], note);
  forget = onAbort(signal, cancelled);
  const refused = () => (failure ? refusal() : state === 'ready' ? null : coded('SOLVER_BUSY', 'another operation is running'));
  const operate = (run) => {
    const reason = refused();
    if (reason) return Promise.reject(reason);
    state = 'busy';
    try {
      const result = run();
      if (!failure) state = 'ready'; // an export has closed it
      return Promise.resolve(result);
    } catch (error) {
      end(asCoded(error));
      return Promise.reject(refusal());
    }
  };
  return {
    // The spot it solves (its description says the game: a tournament spot's names its ICM utility).
    description: spot.description,
    get state() { return state; },
    get iteration() { return local.solver.iteration; },
    bytes,
    engine,
    threads: 0,
    broken,
    role: 'local',
    diagnostics: { lanes: [lanesOf(parts.upper, 'upper'), lanesOf(parts.shard, 'shard')] },
    iterate: () => operate(() => local.solver.iterate()),
    exploitability: () => operate(() => local.solver.exploitability()),
    // Queries (kernel-split.js): checked before the operation, so a refusal leaves the solve as it was. What was read of
    // the addresses and the reach then is what the solver is given: nothing the caller holds is read twice.
    strategies(addresses) {
      let found;
      try { found = strategyQuery(spot, plan, addresses); } catch (error) { return Promise.reject(asCoded(error)); }
      return operate(() => local.solver.strategies(found.map(({ address }) => address)));
    },
    valuesBelow(address, pl, opp) {
      let query;
      try { query = valuesQuery(spot, plan, address, pl, opp); } catch (error) { return Promise.reject(asCoded(error)); }
      return operate(() => local.solver.valuesBelow(query.at.address, pl, query.opp));
    },
    outsideBelow(address, pl, mine, opp) {
      let query;
      try { query = outsideQuery(spot, plan, address, pl, mine, opp); } catch (error) { return Promise.reject(asCoded(error)); }
      return operate(() => local.solver.outsideBelow(query.at.address, pl, query.mine, query.opp));
    },
    /**
     * A copy of the storage in canonical order (tests compare checkpoints): later iterations do not change it. Refused
     * by pages() as an operation would be: end() breaks the solve below with the same failure.
     */
    peekStorage() { if (failure) throw refusal(); return copyOf(local.pages()); },
    copyStorage: () => operate(() => copyOf(local.pages())),
    /** Nothing to choose here: this thread is the only one. */
    setActive(count) { if (!activeOk(count)) throw coded('SOLVER_SPEC_INVALID', 'active'); },
    exportFinal() {
      const reason = refused();
      if (reason) return Promise.reject(reason);
      if (inHeaps && !(exportNeed(estimate, bytes, () => true) <= maxBytes)) return Promise.reject(tooLargeToExport());
      return operate(() => {
        const pages = local.pages();
        const own = { regrets: pages.regrets.map(ownPage), sums: pages.sums.map(ownPage) };
        end(coded('SOLVER_CLOSED', 'the storage was exported'));
        return own;
      });
    },
    close() {
      end(coded('SOLVER_CLOSED', 'closed'));
      return Promise.resolve({ confirmed: true });
    },
  };
}

async function workerSolver({ spot, plan, internal, lanes, locks, estimate, bytes, maxBytes, hot, engine, note, signal, roundTripMs, terminateMs, createWorker, active }) {
  const shards = plan.split;
  const size = [spot.hands[0].c1.length, spot.hands[1].c1.length];
  const records = [];
  const owned = new Set();
  let state = 'starting';
  let failure = null;
  const { told: broken, tell } = notice();
  let closing = false;
  let terminating = null;
  let forget = () => {};
  let seq = 0;
  let split = null;
  let iteration = 0;
  const lanesSeen = [];
  let engines = []; // of each worker's shard, when they were asked to be hot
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
    run.then(() => { terminating = null; });
    return run;
  }

  // The requests still out are refused and the workers asked to end first; the signal is left last, since that runs code
  // that is not ours.
  function fail(error) {
    if (!failure) {
      failure = error;
      state = error.code === 'SOLVER_CLOSED' ? 'closed' : 'broken';
      split?.breakWith(error);
      for (const { pending } of records) {
        if (!pending) continue;
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      if (state === 'broken') tell();
    }
    const ending = endAll();
    forget();
    return ending;
  }
  // As in localSolver: asked when an operation starts, and again just before its result is taken. Once the solve has
  // failed nothing is done again here (fail() would end its workers once more).
  const ended = () => { if (!failure && abortedNow(signal)) void fail(coded('SOLVER_CLOSED', 'cancelled')); return failure !== null; };
  forget = onAbort(signal, ended);

  // ------------------------------------------------------------ messages
  // Every field is read once and only its type is trusted before it is used: a field of another type (an object
  // whose conversion to text throws, say) is a protocol error like any other, never an exception out of here.
  function onMessage(record, message) {
    if (failure) return; // an answer that arrives after a failure is ignored
    const wrong = (what) => void fail(coded('SOLVER_WORKER_FAILED', `protocol error: ${what}`));
    try {
      const pending = record.pending;
      if (!pending) return wrong('an answer nobody asked for');
      if (!isObject(message) || message.protocol !== PROTOCOL || message.seq !== pending.seq) return wrong('not the answer to the request');
      const type = message.type;
      if (type === 'error') {
        const code = message.code;
        const text = message.message;
        return void fail(coded(typeof code === 'string' && SOLVER_CODE.test(code) ? code : 'SOLVER_WORKER_FAILED',
          `a worker failed: ${textOf(text)}`));
      }
      if (type !== pending.expect) return wrong(`${type} for ${pending.type}`);
      record.pending = null;
      clearTimeout(pending.timer);
      // Inside an object of ours: a promise resolved with something that has a `then` would wait for it.
      pending.resolve({ answer: message });
    } catch {
      wrong('a malformed answer');
    }
  }

  /** Sends `type`; a promise of { answer }, the worker's message of type `expect`. What is read from it is handed on inside an object too. */
  function request(record, type, expect, body = {}, transfer = []) {
    return new Promise((resolve, reject) => {
      if (failure) { reject(refusal()); return; }
      seq += 1;
      const timer = roundTripMs === Infinity ? null
        : setTimeout(() => { void fail(coded('SOLVER_WORKER_FAILED', `a worker did not answer ${type} in time`)); }, roundTripMs);
      record.pending = { seq, type, expect, resolve, reject, timer };
      try {
        record.worker.postMessage({ protocol: PROTOCOL, seq, type, ...body }, transfer);
      } catch (error) {
        void fail(coded('SOLVER_WORKER_FAILED', `could not send ${type}: ${textOf(error)}`));
      }
    });
  }

  function startWorker(role, index) {
    let worker;
    try { worker = createWorker(role); } catch (error) { throw coded('SOLVER_WORKER_FAILED', `could not start a worker: ${textOf(error)}`); }
    const record = { role, index, worker, pending: null, exited: false };
    record.end = new Promise((resolve) => { record.ended = () => { record.exited = true; resolve(); }; });
    owned.add(record);
    records.push(record);
    try {
      worker.on('message', (message) => onMessage(record, message));
      // Whatever the worker threw: a value that cannot be converted to text must not stop the failure here.
      worker.on('error', (error) => { void fail(coded('SOLVER_WORKER_FAILED', `a worker died: ${textOf(error)}`)); });
      worker.on('messageerror', () => { void fail(coded('SOLVER_WORKER_FAILED', 'a message could not be read')); });
      // A latch: an ended worker does not announce it again (Node 26 emits no second exit after terminate()).
      worker.on('exit', (code) => {
        record.ended();
        if (!closing) void fail(coded('SOLVER_WORKER_FAILED', `a worker exited (${code})`));
      });
    } catch (error) {
      throw coded('SOLVER_WORKER_FAILED', `could not watch a worker: ${textOf(error)}`);
    }
    return record;
  }

  // ------------------------------------------------------------ start
  let upper = null;
  const expected = estimate.workers.map((share) => share.storage);
  async function start() {
    if (shards) {
      upper = createPart({ spot, utility: internal, lanes, role: 'upper', locks });
      lanesSeen.push(lanesOf(upper, 'upper'));
    }
    const roles = shards ? plan.entries.map(() => 'shard') : ['whole'];
    // A cancellation (even one inside a worker's constructor) stops the start: no further worker is made.
    for (let index = 0; index < roles.length && !failure; index += 1) startWorker(roles[index], index);
    const extra = { ...(locks === null ? {} : { locks }), ...(hot ? { hot } : {}) };
    const answers = await Promise.all(records.map((record, h) => request(record, 'init', 'ready',
      shards ? { spot, utility: internal, entries: plan.entries[h], lanes, ...extra } : { spot, utility: internal, lanes, ...extra })));
    if (hot) {
      engines = answers.map(({ answer }) => saidEngine(answer.engine));
      engine = engineOf(engines, note);
    }
    answers.forEach(({ answer }, h) => {
      if (answer.bytes !== expected[h] || answer.cells !== expected[h] / 8) throw coded('SOLVER_INTERNAL', 'a worker holds other storage than the estimate');
      const names = shards ? ['shard'] : ['upper', 'shard'];
      const reported = listOf(answer.lanes, names.length);
      if (!reported?.every((entry) => entry?.forced === lanes)) throw coded('SOLVER_WORKER_FAILED', 'a worker did not take the lanes it was given');
      reported.forEach(({ blocks, fold, showdown }, k) => lanesSeen.push({ role: names[k], worker: h, forced: lanes, blocks, fold, showdown }));
    });
    if (shards) {
      // `count` tasks, at most `active` running at a time (as the number stands when each lane takes its next), in order.
      const inTurns = async (count, run) => {
        let next = 0;
        const lane = async () => { while (next < count) { const k = next; next += 1; await run(k); } };
        await Promise.all(Array.from({ length: Math.min(active, count) }, lane));
      };
      const spares = records.map(() => [null, null]);
      const limit = [2 * internal.bound * size[1], 2 * internal.bound * size[0]];
      const transport = {
        sync: false,
        async eval({ previous, pl, mode, reach, slots = null }) {
          // At most `active` workers have a request at a time, as the number stands now: the rest wait for theirs, in
          // order. What comes back is summed in the order of the plan, whenever it came.
          const outs = new Array(records.length);
          const evaluate = (record, h) => {
            const spare = spares[h][pl];
            const body = { previous, pl, mode, reach, ...(spare ? { spare } : {}), ...(slots === null ? {} : { slots }) };
            return request(record, 'eval', 'outs', body, spare ? [spare.buffer] : []).then(({ answer }) => {
              const buffer = answer.buffer;
              // The whole of its buffer: it is kept (as the next request's spare).
              const typed = wholeTyped(buffer, 'Float64Array', plan.entries[h].length * size[pl]);
              if (!typed) throw coded('SOLVER_WORKER_FAILED', 'child vectors of the wrong shape');
              // Before anything is summed or updated: a finite value can still be out of any traversal's range.
              for (let i = 0; i < typed.length; i += 1) if (!(Math.abs(buffer[i]) <= limit[pl])) throw coded('SOLVER_WORKER_FAILED', 'a child value is out of range');
              spares[h][pl] = buffer;
              outs[h] = buffer;
            });
          };
          await inTurns(records.length, (h) => evaluate(records[h], h));
          return outs;
        },
        // A query's strategies, holder by holder, and an entry's values: checked here as a worker's answer, as `outs` is
        // above (and again by the order, kernel-split.js, as anything a transport gives it).
        // At most `active` holders are asked at a time, as `eval` asks them.
        async strategies({ groups }) {
          const answers = new Array(groups.length);
          await inTurns(groups.length, (k) => request(records[groups[k].holder], 'strategy', 'strategies', { addresses: groups[k].addresses })
            .then(({ answer }) => { answers[k] = checkedStrategies(answer.buffers, groups[k].lengths); }));
          return answers;
        },
        values: ({ holder, address, pl, opp, actions }) => request(records[holder], 'values', 'values', { address, pl, opp })
          .then(({ answer }) => checkedValues(answer.buffers, actions, pl)),
        outsideAt: ({ holder, address, pl, mine, opp, actions }) => request(records[holder], 'outsideAt', 'outside', { address, pl, mine, opp })
          .then(({ answer }) => checkedOutside(answer.buffers, actions, pl)),
        async outside({ pl, mine, reach, slots }) {
          const lists = new Array(records.length);
          // The traversals' vector of child values comes and goes with the query as with `eval`: its front is the answer.
          await inTurns(records.length, (h) => {
            const spare = spares[h][pl];
            const count = plan.entries[h].length;
            return request(records[h], 'outside', 'outside', { pl, mine, reach, slots, ...(spare ? { spare } : {}) }, spare ? [spare.buffer] : [])
              .then(({ answer }) => { lists[h] = checkedOutside(answer.buffers, count * size[pl], pl, count); spares[h][pl] = lists[h]; });
          });
          return lists;
        },
      };
      split = createSplitSolver({ spot, plan, upper, transport, utility: internal });
    }
  }

  try {
    await start();
    if (ended()) throw refusal();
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
  // `run` does the work (it may wait) and reads what a worker answered; `commit` takes its result, numbers by then, in
  // the same step as the last failure check, with nothing awaited and nothing read between them, so a close that lands
  // while the result is on its way meets nothing published: the caller is refused and the iteration count stays.
  async function operate(run, commit) {
    if (ended()) throw refusal();
    if (state !== 'ready') throw coded('SOLVER_BUSY', 'another operation is running');
    state = 'busy';
    let value;
    try {
      const answer = await run();
      if (ended()) throw refusal();
      value = commit(answer);
    } catch (error) {
      void fail(asCoded(error));
      throw refusal();
    }
    state = 'ready';
    return value;
  }

  // A worker's query answers (a whole worker's or a holder's), checked as kernel-split.js checks what a transport gives
  // it: their shape and range, each the whole of its buffer (they are kept as they came), no two in one buffer (each is
  // the answer for its own decision or child). `lengths` are the strategies' (actions x hands of the player), in order.
  const apart = (list, what) => {
    if (new Set(list.map((value) => value.buffer)).size !== list.length) throw coded('SOLVER_WORKER_FAILED', `${what} share a buffer`);
    return list;
  };
  function checkedStrategies(buffers, lengths) {
    const list = listOf(buffers, lengths.length);
    if (list === null) throw coded('SOLVER_WORKER_FAILED', 'strategies');
    return apart(list.map((value, k) => {
      const typed = wholeTyped(value, 'Float64Array', lengths[k]);
      if (!typed) throw coded('SOLVER_WORKER_FAILED', 'a strategy of the wrong shape');
      for (let i = 0; i < typed.length; i += 1) if (!(value[i] >= 0 && value[i] <= 1)) throw coded('SOLVER_WORKER_FAILED', 'a strategy is out of range');
      return value;
    }), 'strategies');
  }
  function checkedValues(buffers, actions, pl) {
    const list = listOf(buffers, actions);
    if (list === null) throw coded('SOLVER_WORKER_FAILED', 'values');
    const limit = 2 * internal.bound * size[1 - pl];
    return apart(list.map((value) => {
      const typed = wholeTyped(value, 'Float64Array', size[pl]);
      if (!typed) throw coded('SOLVER_WORKER_FAILED', 'values of the wrong shape');
      for (let i = 0; i < typed.length; i += 1) if (!(Math.abs(value[i]) <= limit)) throw coded('SOLVER_WORKER_FAILED', 'a value is out of range');
      return value;
    }), 'values');
  }

  // A worker's answer of a hand that is not of the ranges: one vector of `length` values, each in the range a value has.
  // `used`: the numbers at the front that are the answer.
  function checkedOutside(buffers, length, pl, used = length) {
    const list = listOf(buffers, 1);
    const typed = list === null ? null : wholeTyped(list[0], 'Float64Array', length);
    const limit = 2 * internal.bound * size[1 - pl];
    if (!typed) throw coded('SOLVER_WORKER_FAILED', 'values of the wrong shape');
    for (let i = 0; i < used; i += 1) if (!(Math.abs(list[0][i]) <= limit)) throw coded('SOLVER_WORKER_FAILED', 'a value is out of range');
    return list[0];
  }

  // A worker's exploitability answer: the gap (chip EV) or two gains, each value read once.
  function valueOf({ answer }) {
    const gap = answer.gap;
    const gains = answer.gains;
    const ok = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
    if (!internal.general) {
      if (!ok(gap) || gains !== undefined) throw coded('SOLVER_WORKER_FAILED', 'not an exploitability');
      return gap;
    }
    const both = listOf(gains, 2);
    if (gap !== undefined || !both?.every(ok)) throw coded('SOLVER_WORKER_FAILED', 'not two gains');
    return { gains: both };
  }

  const [whole] = records;
  // The storage in canonical order, as the workers answer `type`: 'copy' (they keep theirs) or 'export' (they give it
  // up). Checked before it is used; `mine` is the coordinator's own part of it.
  async function gather(type, mine) {
    if (!shards) return checkPages([{ pages: (await request(whole, type, 'pages')).answer, cells: canonicalPageCells(plan) }])[0];
    const held = await Promise.all(records.map((record) => request(record, type, 'pages')));
    const [own, ...holderPages] = checkPages([{ pages: mine(upper.pages()), cells: [plan.pageCells.upper] },
      ...held.map(({ answer }, h) => ({ pages: answer, cells: plan.entries[h].map((entry) => plan.pageCells.slot[entry.slot]) }))]);
    return canonicalPages(plan, own, holderPages);
  }
  return {
    description: spot.description,
    get state() { return state; },
    // The coordinator's own count, published only by a completed operation (a split solver counts too, but a close
    // can land after its count and before the operation completes).
    get iteration() { return iteration; },
    bytes,
    engine,
    threads: records.length,
    /** Resolves when the solver breaks, between two operations too (a worker that dies while nothing is asked of it). */
    broken,
    role: shards ? 'shard' : 'whole',
    diagnostics: { lanes: lanesSeen },
    iterate() {
      return operate(async () => ({ next: shards ? await split.iterate() : (await request(whole, 'iterate', 'done')).answer.iteration }), ({ next }) => {
        if (next !== iteration + 1) throw coded('SOLVER_WORKER_FAILED', 'another iteration was counted');
        iteration = next;
        return iteration;
      });
    },
    exploitability() {
      return operate(() => (shards ? split.exploitability() : request(whole, 'exploitability', 'value').then(valueOf)), (value) => value);
    },
    /**
     * The average strategies of the decisions at `addresses` (kernel-split.js resolveAddress), as cfr.js gives them.
     * Checked before anything is asked of a worker: a refusal leaves the solve as it was. Nothing is written. What was
     * read of the addresses then (plain copies) is what is passed on or sent: a worker gets the numbers that were checked.
     */
    strategies(addresses) {
      let found;
      try { found = strategyQuery(spot, plan, addresses); } catch (error) { return Promise.reject(asCoded(error)); }
      const read = found.map(({ address }) => address);
      return operate(() => (shards ? split.strategies(read)
        : request(whole, 'strategy', 'strategies', { addresses: read }).then(({ answer }) => checkedStrategies(answer.buffers, found.map(({ actions, player }) => actions * size[player])))), (value) => value);
    },
    /** Player `pl`'s values at each child of its decision at `address`, from the opponent's reach `opp` (as cfr.js valuesAt). */
    valuesBelow(address, pl, opp) {
      let query;
      try { query = valuesQuery(spot, plan, address, pl, opp); } catch (error) { return Promise.reject(asCoded(error)); }
      const read = query.at.address;
      return operate(() => (shards ? split.valuesBelow(read, pl, query.opp)
        : request(whole, 'values', 'values', { address: read, pl, opp: query.opp }).then(({ answer }) => checkedValues(answer.buffers, query.at.actions, pl))), (value) => value);
    },
    /** kernel-split.js outsideBelow: a hand that is not of the ranges, checked before anything is asked of a worker. */
    outsideBelow(address, pl, mine, opp) {
      let query;
      try { query = outsideQuery(spot, plan, address, pl, mine, opp); } catch (error) { return Promise.reject(asCoded(error)); }
      const read = query.at.address;
      return operate(() => (shards ? split.outsideBelow(read, pl, query.mine, query.opp)
        : request(whole, 'outsideAt', 'outside', { address: read, pl, mine: query.mine, opp: query.opp }).then(({ answer }) => checkedOutside(answer.buffers, query.at.actions, pl))), (value) => value);
    },
    /**
     * A copy of the storage in canonical order. The workers keep theirs and the solve can go on. The copy is the caller's:
     * `maxBytes` does not count it, whatever the solve runs on (the lab adds it to what a turn or river solve needs).
     */
    copyStorage() {
      return operate(() => gather('copy', copyOf), (pages) => pages);
    },
    /**
     * How many shard workers compute at once, from the next traversal on (one whole worker is always the only one). The
     * storage stays where it is and the numbers do not depend on it.
     */
    setActive(count) {
      if (!activeOk(count)) throw coded('SOLVER_SPEC_INVALID', 'active');
      active = count;
    },
    /**
     * The storage, in canonical order, once every worker has ended. A close() or an abort before that, or an end
     * that is not confirmed, drops it: the call is refused (SOLVER_CLOSED, SOLVER_TERMINATION_UNCONFIRMED).
     */
    async exportFinal() {
      if (ended()) throw refusal();
      if (state !== 'ready') throw coded('SOLVER_BUSY', 'another operation is running');
      if (engines.some(({ name }) => name === 'wasm') && !(exportNeed(estimate, bytes, (h) => engines[h].name === 'wasm') <= maxBytes)) throw tooLargeToExport();
      state = 'exporting';
      let pages;
      try {
        pages = await gather('export', (own) => own);
      } catch (error) {
        void fail(asCoded(error));
        throw refusal();
      }
      const { confirmed } = await endAll();
      if (ended()) throw refusal();
      if (!confirmed) {
        failure = coded('SOLVER_TERMINATION_UNCONFIRMED', 'a worker was not seen to end');
        state = 'broken';
        tell();
        forget();
        throw refusal();
      }
      failure = coded('SOLVER_CLOSED', 'the storage was exported');
      state = 'closed';
      forget();
      return pages;
    },
    /** Ends every worker; { confirmed } says whether all were seen to end. Call again to retry. */
    close() {
      return fail(failure ?? coded('SOLVER_CLOSED', 'closed'));
    },
  };
}
