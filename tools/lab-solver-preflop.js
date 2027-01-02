// The thread runner of the preflop solver (#498 DESIGN §4.9): the coordinator of split.js's order with worker threads
// that hold the units (tools/lab-solver-preflop-thread.js). The order, the updates, the checks, the stop and the sums
// of the outside slots are split.js's and kernel.js's; this module starts the workers, carries the requests and the
// answers, and handles time limits and failures.
//
//   const solver = await startPreflopSolve({ spec, tables, descriptor, loadModel, maxBytes, threads, ... });
//   await solver.step(25);           // { iterations, done, converged }
//   solver.progress();
//   await solver.result();           // only once the solve has stopped
//   await solver.nodeLosses();       // after it: what each node's decision alone loses (#626); one that fails breaks the solver
//   solver.setActive(1);             // how many workers compute at once, from the next request on
//   const { confirmed } = await solver.close();   // idempotent; ends again a worker whose end was not seen
//
// Fail-closed, as tools/solver-workers.js: one operation at a time (another is refused with PREFLOP_BUSY and changes
// nothing); a worker that fails, dies, exits, answers wrongly or too late breaks the solver: what is in flight is
// refused, the iteration is not counted, every worker is asked to end, and every later call is refused with that
// failure. A worker whose end is not seen stays owned and close() ends it again. The values of a broken or closed
// solver never leave.
import { Worker } from 'node:worker_threads';
import { BB } from '../training/preflop-solver/spec.js';
import { PreflopError } from '../training/preflop-solver/errors.js';
import {
  buildResult, copyResult, decompositionOf, gatherLosses, lossesRequest, prepareSolve,
} from '../training/preflop-solver/solver.js';
import {
  createCore, createHolder, planSplit, runAsync, runSync,
} from '../training/preflop-solver/split.js';
import { encodeResult } from '../training/preflop-solver/result.js';
import { usageOfEnds } from '../training/preflop-solver/labels.js';
import { estimatePreflopBytes } from '../training/preflop-solver/footprint.js';
import { giveBackOrderRows, releaseOrderRows } from '../training/preflop-solver/model.js';
import { PROTOCOL, ROLE } from './lab-solver-preflop-thread.js';

const WORKER_URL = new URL('./lab-solver-preflop-thread.js', import.meta.url);
export const PREFLOP_WORKER_LIMITS = Object.freeze({
  roundTripMs: 120_000,
  terminateMs: 5_000,
  // as the kernel's workers (tools/solver-workers.js): the storage and the shared tensors are typed arrays outside it
  maxOldGenerationSizeMb: 512,
  // (ICM of four seats or more, #581) the young heap of a worker. At nine seats of 100BB on five workers, its factors kept, a
  // solve took 163 MB less at its most for 0.6% more time (medians of three runs, in turn with three without a limit); with 4 MB it
  // took 314 MB less, for 2.6%.
  icmYoungGenerationSizeMb: 8,
});
const MAX_TIMER_MS = 2 ** 31 - 1;

const coded = (code, message) => new PreflopError(code, message);
const asCoded = (error) => (error instanceof PreflopError ? error : coded('PREFLOP_INTERNAL', String(error?.message ?? error)));
const activeOk = (count) => count === Infinity || (Number.isSafeInteger(count) && count >= 1);
const timerOk = (ms) => typeof ms === 'number' && ms > 0 && ms <= MAX_TIMER_MS;

/** `youngMb`: a limit on the young heap, null for V8's own. */
export const preflopWorkerOptions = ({ youngMb = null } = {}) => ({
  execArgv: [], workerData: { role: ROLE },
  resourceLimits: { maxOldGenerationSizeMb: PREFLOP_WORKER_LIMITS.maxOldGenerationSizeMb, ...(youngMb === null ? {} : { maxYoungGenerationSizeMb: youngMb }) },
});
export const defaultCreateWorker = (options) => new Worker(WORKER_URL, preflopWorkerOptions(options));

/** The descriptor of a built model (what estimatePreflopBytes reads); `icm` only for a model made for ICM. */
export function descriptorOf(model, tableBytes = {}) {
  return {
    kind: model.kind,
    classes: model.classes,
    source: model.identity.kind,
    triple: model.kind === 'independent' ? model.S !== null : model.kind === 'joint3',
    tableBytes,
    ...(model.pairWin !== undefined ? { icm: true } : {}),
  };
}

/**
 * The admission of a solve (DESIGN §4.9): the estimate first; when its largest phase is above `maxBytes` nothing is
 * read, built or started (PREFLOP_TOO_LARGE). Then `loadModel()` (the caller reads the tables and builds the model,
 * on shared memory when there are workers) and the solver. `descriptor` is the model's shape before it is built.
 */
export async function startPreflopSolve({
  spec, tables, descriptor, loadModel, maxBytes, threads = 0, exact = false, rank = null, ...options
}) {
  if (!(maxBytes > 0)) throw coded('PREFLOP_SPEC_INVALID', 'maxBytes');
  const estimate = estimatePreflopBytes(spec, tables, descriptor, { threads, exact, rank });
  if (!(estimate.total <= maxBytes)) throw coded('PREFLOP_TOO_LARGE', `the solve needs ${estimate.total} bytes, more than ${maxBytes}`);
  const model = await loadModel();
  const solver = await createPreflopWorkerSolver({
    spec, tables, model, threads, exact, rank, estimate, ...options,
  });
  // (ICM, #498 PR-B2b DESIGN §13.6) the model it loaded lets go of its ordering rows: the decomposition has read them,
  // and an exact solve keeps the rows it reads (or their shared copy)
  releaseOrderRows(model);
  return solver;
}

/**
 * Whether every big array of the model is on shared memory (the workers read them without a copy). The factors and the
 * symmetrized S are made on shared memory by prepareSolve; each worker reports what reached it (sharedInputs).
 */
function modelOnSharedMemory(model) {
  const big = [];
  if (model.kind === 'joint3') big.push(model.W3, ...model.WS, model.WQ01, model.WQ02, model.WQ12);
  // (ICM) the joint model's ordering and tie tensors; an independent model made for ICM has no Q
  if (model.kind === 'joint3' && model.orders) big.push(...model.orders, model.WT01, model.WT02, model.WT12);
  if (model.kind === 'independent' && model.S !== null) big.push(model.S, ...(model.Q === null ? [] : [model.Q]));
  return big.every((x) => x.buffer instanceof SharedArrayBuffer);
}

/** Every typed array of an answer is on an ordinary buffer of its own: shared memory could still change after a check. */
function ownBuffers(reply) {
  if (reply === null || typeof reply !== 'object' || !Array.isArray(reply.units)) return false;
  const seen = new Set();
  for (const unit of reply.units) {
    if (unit === null || typeof unit !== 'object') return false;
    for (const value of Object.values(unit)) {
      if (!ArrayBuffer.isView(value)) continue;
      if (!(value.buffer instanceof ArrayBuffer) || seen.has(value.buffer)) return false;
      seen.add(value.buffer);
    }
  }
  return true;
}

/**
 * A solver over worker threads (threads 0: in this thread). Options:
 *   spec, tables, model   resolved by spec.js and built by model.js (with `shared: true` when threads >= 1)
 *   threads               0 (this thread) or the number of workers (planSplit: at most one per unit)
 *   active                how many workers compute at once (all of them when omitted); see setActive
 *   exact, rank           the three-way mode (independent model)
 *   factors               { key, bytes }: factors an earlier solve decomposed, or `bytes` null to be given them (solver.js prepareSolve)
 *   estimate              estimatePreflopBytes's answer (startPreflopSolve passes it); recomputed when omitted
 *   maxBytes              PREFLOP_TOO_LARGE when the estimate is above it (before any worker starts)
 *   signal                an AbortSignal: aborting closes the solver (PREFLOP_CLOSED)
 *   roundTripMs           how long a worker may take to answer a request (Infinity: no timer)
 *   terminateMs           how long to wait for every worker's end when closing
 *   createWorker          ({ youngMb }) => a Worker, or what behaves as one (tests inject faults here)
 *   room                  what gives the memory of the WebAssembly loops (loops.js loopsRoom; tests give others)
 * A start that fails ends the workers it started and rejects; the error carries `confirmed` and `close()`.
 */
export async function createPreflopWorkerSolver({
  spec, tables, model, threads = 0, active = Infinity, exact = false, rank = null, factors = null, estimate = null, maxBytes = Infinity, signal = null,
  roundTripMs = PREFLOP_WORKER_LIMITS.roundTripMs, terminateMs = PREFLOP_WORKER_LIMITS.terminateMs, createWorker = defaultCreateWorker, room,
}) {
  if (!(maxBytes > 0)) throw coded('PREFLOP_SPEC_INVALID', 'maxBytes');
  if (!activeOk(active)) throw coded('PREFLOP_SPEC_INVALID', 'active');
  if (!Number.isSafeInteger(threads) || threads < 0) throw coded('PREFLOP_SPEC_INVALID', 'threads');
  if (!(roundTripMs === Infinity || timerOk(roundTripMs)) || !timerOk(terminateMs)) throw coded('PREFLOP_SPEC_INVALID', 'timeouts');
  if (signal !== null && !(signal instanceof AbortSignal)) throw coded('PREFLOP_SPEC_INVALID', 'signal');
  // the inputs are checked and the memory admitted before anything is prepared; then this thread prepares the solve
  // (the decomposition included, once, whatever the number of workers: DESIGN §4.9) and the workers read it in place.
  // The split plan is made from the prepared tree, after the decomposition (whose phase holds no plan).
  let prep;
  let bytes;
  try {
    decompositionOf(spec, tables, model, { exact, rank });
    bytes = estimate ?? estimatePreflopBytes(spec, tables, descriptorOf(model), { threads, exact, rank });
  } catch (error) { throw asCoded(error); }
  if (!(bytes.total <= maxBytes)) throw coded('PREFLOP_TOO_LARGE', 'the solve needs more memory than the limit');
  if (signal?.aborted) throw coded('PREFLOP_CLOSED', 'cancelled before the start');
  if (threads > 0 && !modelOnSharedMemory(model)) throw coded('PREFLOP_SPEC_INVALID', 'a threaded solve reads the model from shared memory (shared: true)');
  let plan;
  try {
    prep = prepareSolve(spec, tables, model, { exact, rank, shared: threads > 0, factors, threads, room });
    plan = planSplit(prep.tree, { threads });
  } catch (error) { throw asCoded(error); }
  // (ICM, #581) what was prepared has read the ordering rows, unless the kernels read them (the exact mode): their memory goes back
  // before a worker starts and takes its own. An exact solve, of tests and oracles, keeps its model and its workers as they were.
  if (!exact && prep.orderRows === null) giveBackOrderRows(model);
  const youngMb = !exact && model.kind === 'independent' && model.pairWin !== undefined ? PREFLOP_WORKER_LIMITS.icmYoungGenerationSizeMb : null;
  return threads === 0
    ? localSolver({ prep, estimate: bytes, signal })
    : workerSolver({
      prep,
      plan,
      estimate: bytes,
      signal,
      roundTripMs,
      terminateMs,
      createWorker: () => createWorker({ youngMb }),
      active,
    });
}

function notice() {
  let tell;
  const told = new Promise((resolve) => { tell = resolve; });
  return { told, tell };
}

/** The usages of the units, as the parts that compute them find them (their end states). */
const unitUsages = (prep) => prep.tree.units.map((unit) => usageOfEnds(unit.terminals.map((ti) => {
  const t = prep.tree.terminals[ti];
  return { kind: t.kind, k: t.inSeats.length };
}), prep.model.kind));

// threads 0: the order with every unit here, each operation to its end in the call.
function localSolver({ prep, estimate, signal }) {
  const plan = planSplit(prep.tree, { threads: 0 });
  const holder = createHolder(prep.shared, plan.assignment[0], { bb: BB });
  const core = createCore(prep.shared, plan, { maxIterations: prep.spec.maxIterations, gainTarget: prep.spec.gainTarget, bb: BB });
  const transport = { send: (request) => holder.handle(request) };
  let state = 'ready';
  let failure = null;
  let finished = null;
  const { told: broken, tell } = notice();
  const end = (reason) => {
    if (failure) return;
    failure = reason;
    state = reason.code === 'PREFLOP_CLOSED' ? 'closed' : 'broken';
    if (state === 'broken') tell();
  };
  const onAbort = () => end(coded('PREFLOP_CLOSED', 'cancelled'));
  signal?.addEventListener('abort', onAbort, { once: true });
  const refusal = () => coded(failure.code, failure.message);
  const operate = (run) => {
    if (signal?.aborted) onAbort();
    if (failure) return Promise.reject(refusal());
    if (state !== 'ready') return Promise.reject(coded('PREFLOP_BUSY', 'another operation is running'));
    state = 'busy';
    try {
      const value = run();
      state = 'ready';
      return Promise.resolve(value);
    } catch (error) {
      end(asCoded(error));
      return Promise.reject(refusal());
    }
  };
  return {
    get state() { return state; },
    threads: 0,
    active: 1,
    bytes: estimate.total,
    estimate,
    broken,
    hash: prep.hash,
    /** The factors this solve decomposed, for whoever gave their key (solver.js prepareSolve), or null. */
    factors: prep.madeFactors,
    loops: () => [prep.shared.loops !== null],
    step(k) {
      if (!Number.isSafeInteger(k) || k < 1) return Promise.reject(coded('PREFLOP_SPEC_INVALID', 'step needs a whole number of iterations of at least 1'));
      return operate(() => {
        for (let left = k; left > 0 && !core.state.done; left -= 1) runSync(core.iteration(), transport);
        return { iterations: core.state.t, done: core.state.done, converged: core.state.converged };
      });
    },
    progress() {
      if (failure) throw refusal();
      return {
        iterations: core.state.t, maxIterations: prep.spec.maxIterations, gains: core.state.gains === null ? null : [...core.state.gains], converged: core.state.converged, done: core.state.done,
      };
    },
    result() {
      if (signal?.aborted) onAbort();
      if (failure) return Promise.reject(refusal());
      if (state !== 'ready') return Promise.reject(coded('PREFLOP_BUSY', 'another operation is running'));
      if (!core.state.done) return Promise.reject(coded('PREFLOP_NOT_DONE', 'the solve has not stopped'));
      return operate(() => {
        finished ??= buildResult(prep, core, [core.root.usage, ...unitUsages(prep)]);
        return copyResult(finished);
      });
    },
    async nodeLosses() {
      if (failure) throw refusal();
      const ask = lossesRequest(core);
      return operate(() => gatherLosses(prep.tree, core, transport.send(ask).units));
    },
    /** The typed-array bytes this thread holds (the root part, every unit, the shared arrays, the class weights, the plan). */
    coordinatorBytes: () => core.root.bytes() + [...holder.parts.values()].reduce((s, p) => s + p.bytes(), 0) + prep.shared.bytes()
      + core.weights.byteLength + plan.holderOf.byteLength,
    setActive(count) {
      if (!activeOk(count)) throw coded('PREFLOP_SPEC_INVALID', 'active');
      if (failure) throw refusal();
    },
    close() {
      end(coded('PREFLOP_CLOSED', 'closed'));
      signal?.removeEventListener('abort', onAbort);
      return Promise.resolve({ confirmed: true });
    },
  };
}

async function workerSolver({
  prep, plan, estimate, signal, roundTripMs, terminateMs, createWorker, active: firstActive,
}) {
  let active = firstActive;
  const records = [];
  const owned = new Set();
  let state = 'starting';
  let failure = null;
  const { told: broken, tell } = notice();
  let closing = false;
  let terminating = null;
  let seq = 0;
  let finished = null;
  let committed = {
    iterations: 0, done: false, converged: false, gains: null,
  };
  const refusal = () => coded(failure.code, failure.message);
  const onAbort = () => { void fail(coded('PREFLOP_CLOSED', 'cancelled')); };
  const forget = () => signal?.removeEventListener('abort', onAbort);
  signal?.addEventListener('abort', onAbort, { once: true });

  function askToEnd(record) {
    try { record.worker.postMessage({ protocol: PROTOCOL, seq: 0, type: 'close' }); } catch { /* it may be gone */ }
    try {
      Promise.resolve(record.worker.terminate()).then(() => record.ended(), () => { /* not confirmed */ });
    } catch { /* not confirmed */ }
  }

  // Asks every owned worker to end and waits for their ends, at most terminateMs; one that is not seen to end stays owned.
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

  function fail(error) {
    if (!failure) {
      failure = error;
      state = error.code === 'PREFLOP_CLOSED' ? 'closed' : 'broken';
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
  const ended = () => {
    if (!failure && signal?.aborted) void fail(coded('PREFLOP_CLOSED', 'cancelled'));
    return failure !== null;
  };

  function onMessage(record, message) {
    if (failure) return;
    const wrong = (what) => void fail(coded('PREFLOP_WORKER_FAILED', `protocol error: ${what}`));
    try {
      const { pending } = record;
      if (!pending) return wrong('an answer nobody asked for');
      if (message === null || typeof message !== 'object' || message.protocol !== PROTOCOL || message.seq !== pending.seq) return wrong('not the answer to the request');
      const { type } = message;
      if (type === 'error') {
        const { code } = message;
        return void fail(coded(typeof code === 'string' && /^PREFLOP_[A-Z_]+$/.test(code) ? code : 'PREFLOP_WORKER_FAILED', `a worker failed: ${String(message.message)}`));
      }
      // a timer can only run once the event loop is free: an answer that arrives after the deadline but before its
      // timer has run is late all the same
      if (performance.now() > pending.deadline) return void fail(coded('PREFLOP_WORKER_FAILED', `a worker did not answer ${pending.type} in time`));
      if (type !== pending.expect) return wrong(`${type} for ${pending.type}`);
      record.pending = null;
      clearTimeout(pending.timer);
      pending.resolve({ answer: message });
    } catch {
      wrong('a malformed answer');
    }
  }

  function request(record, type, expect, body = {}, transfer = []) {
    return new Promise((resolve, reject) => {
      if (failure) { reject(refusal()); return; }
      seq += 1;
      const timer = roundTripMs === Infinity ? null
        : setTimeout(() => { void fail(coded('PREFLOP_WORKER_FAILED', `a worker did not answer ${type} in time`)); }, roundTripMs);
      record.pending = {
        seq, type, expect, resolve, reject, timer, deadline: performance.now() + roundTripMs,
      };
      try {
        record.worker.postMessage({
          protocol: PROTOCOL, seq, type, ...body,
        }, transfer);
      } catch (error) {
        void fail(coded('PREFLOP_WORKER_FAILED', `could not send ${type}: ${String(error?.message ?? error)}`));
      }
    });
  }

  function startWorker(index) {
    let worker;
    try { worker = createWorker(); } catch (error) { throw coded('PREFLOP_WORKER_FAILED', `could not start a worker: ${String(error?.message ?? error)}`); }
    const record = {
      index, worker, pending: null, exited: false,
    };
    record.end = new Promise((resolve) => { record.ended = () => { record.exited = true; resolve(); }; });
    owned.add(record);
    records.push(record);
    try {
      worker.on('message', (message) => onMessage(record, message));
      worker.on('error', (error) => { void fail(coded('PREFLOP_WORKER_FAILED', `a worker died: ${String(error?.message ?? error)}`)); });
      worker.on('messageerror', () => { void fail(coded('PREFLOP_WORKER_FAILED', 'a message could not be read')); });
      worker.on('exit', (code) => {
        record.ended();
        if (!closing) void fail(coded('PREFLOP_WORKER_FAILED', `a worker exited (${code})`));
      });
    } catch (error) {
      throw coded('PREFLOP_WORKER_FAILED', `could not watch a worker: ${String(error?.message ?? error)}`);
    }
    return record;
  }

  const { tree } = prep;
  let core = null; // made once the start has prepared the solve
  const holderOf = plan.holderOf;

  // `count` tasks, at most `active` at a time (as the number stands when each lane takes its next), in order
  async function inTurns(count, run) {
    let next = 0;
    const lane = async () => {
      while (next < count) {
        const k = next;
        next += 1;
        await run(k);
      }
    };
    await Promise.all(Array.from({ length: Math.min(active, count) }, lane));
  }

  const transport = {
    async send(ask) {
      const answers = new Array(records.length);
      await inTurns(records.length, async (h) => {
        const units = ask.units.filter((x) => holderOf[x.unit] === h);
        const transfer = units.map((x) => x.inputs.buffer);
        const { answer } = await request(records[h], 'request', 'answer', {
          request: {
            seq: ask.seq, kind: ask.kind, iteration: ask.iteration, units,
          },
        }, transfer);
        const { reply } = answer;
        if (!ownBuffers(reply)) throw coded('PREFLOP_WORKER_FAILED', 'an answer in shared or repeated memory');
        if (reply.seq !== ask.seq || reply.kind !== ask.kind || reply.iteration !== ask.iteration) throw coded('PREFLOP_WORKER_FAILED', 'an answer to another request');
        // only units this worker holds: the core's check (every unit once) cannot tell two workers' units apart
        if (reply.units.some((x) => holderOf[x?.unit] !== h)) throw coded('PREFLOP_WORKER_FAILED', 'an answer for a unit this worker does not hold');
        answers[h] = reply.units;
      });
      return {
        seq: ask.seq, kind: ask.kind, iteration: ask.iteration, units: answers.flat(),
      };
    },
  };

  const sharedInputs = [];
  const loops = [prep.shared.loops !== null];
  async function start() {
    const lists = plan.assignment;
    for (let h = 0; h < lists.length && !failure; h += 1) startWorker(h);
    if (ended()) throw refusal();
    const { model, factors, Ssym } = prep;
    // (ICM) the clipping lists and the exact mode's ordering rows, on shared memory as the factors (solver.js prepareSolve); and
    // each worker's area of the memory of the loops (loops.js)
    const icmOf = (h) => (prep.spec.utility?.kind === 'icm' ? { clip: prep.clip, orderRows: prep.orderRows, loops: prep.loopsArea(h + 1) } : {});
    const answers = new Array(records.length);
    await inTurns(records.length, async (h) => {
      answers[h] = await request(records[h], 'init', 'ready', {
        spec: prep.spec, tables: prep.tables, model, factors, Ssym, exact: prep.exact, units: lists[h], treeHash: tree.hash, ...icmOf(h),
      });
    });
    answers.forEach(({ answer }, h) => {
      const units = answer.units;
      if (!Array.isArray(units) || units.length !== lists[h].length || units.some((u, i) => u !== lists[h][i])) {
        throw coded('PREFLOP_WORKER_FAILED', 'a worker holds other units than it was given');
      }
      if (!(Number.isSafeInteger(answer.bytes) && answer.bytes >= 0 && answer.bytes <= estimate.holders[h + 1])) {
        throw coded('PREFLOP_INTERNAL', 'a worker holds more than the estimate');
      }
      if (answer.sharedInputs !== true) throw coded('PREFLOP_INTERNAL', 'a worker copied the model instead of reading it in place');
      sharedInputs.push(answer.sharedInputs);
      loops.push(answer.loops === true);
    });
  }

  try {
    await start();
    if (ended()) throw refusal();
    core = createCore(prep.shared, plan, { maxIterations: prep.spec.maxIterations, gainTarget: prep.spec.gainTarget, bb: BB });
  } catch (error) {
    const reason = failure ?? asCoded(error);
    const { confirmed } = await fail(reason);
    const rejected = coded(reason.code, reason.message);
    rejected.confirmed = confirmed;
    rejected.close = () => endAll();
    throw rejected;
  }
  state = 'ready';

  // `run` does the work (it may wait); `commit` publishes its result in the same step as the last failure check, with
  // nothing awaited between them: a close that lands while an answer is on its way meets nothing published.
  async function operate(run, commit) {
    if (ended()) throw refusal();
    if (state !== 'ready') throw coded('PREFLOP_BUSY', 'another operation is running');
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

  const stop = () => { if (ended()) throw refusal(); };
  return {
    get state() { return state; },
    threads: records.length,
    get active() { return Math.min(active, records.length); },
    bytes: estimate.total,
    estimate,
    broken,
    hash: prep.hash,
    factors: prep.madeFactors,
    /** Whether this thread and then each worker run the loops of loops.js in WebAssembly. */
    loops: () => [...loops],
    /** What each worker reported at its start: whether it reads the model, factors and S in place (shared memory). */
    sharedInputs: () => [...sharedInputs],
    step(k) {
      if (!Number.isSafeInteger(k) || k < 1) return Promise.reject(coded('PREFLOP_SPEC_INVALID', 'step needs a whole number of iterations of at least 1'));
      return operate(async () => {
        for (let left = k; left > 0 && !core.state.done; left -= 1) await runAsync(core.iteration(), transport, stop);
      }, () => {
        committed = {
          iterations: core.state.t, done: core.state.done, converged: core.state.converged, gains: core.state.gains === null ? null : [...core.state.gains],
        };
        return { iterations: committed.iterations, done: committed.done, converged: committed.converged };
      });
    },
    progress() {
      if (ended()) throw refusal();
      return {
        iterations: committed.iterations, maxIterations: prep.spec.maxIterations, gains: committed.gains === null ? null : [...committed.gains], converged: committed.converged, done: committed.done,
      };
    },
    async result() {
      if (ended()) throw refusal();
      if (state !== 'ready') throw coded('PREFLOP_BUSY', 'another operation is running');
      if (!committed.done) throw coded('PREFLOP_NOT_DONE', 'the solve has not stopped');
      finished ??= buildResult(prep, core, [core.root.usage, ...unitUsages(prep)]);
      return copyResult(finished);
    },
    async nodeLosses() {
      if (ended()) throw refusal();
      if (state !== 'ready') throw coded('PREFLOP_BUSY', 'another operation is running');
      const ask = lossesRequest(core);
      return operate(async () => (await transport.send(ask)).units, (units) => gatherLosses(tree, core, units));
    },
    /** The typed-array bytes each worker holds now (tests compare them with the estimate). */
    workerBytes() {
      return operate(() => Promise.all(records.map((record) => request(record, 'bytes', 'bytes'))), (answers) => answers.map(({ answer }) => answer.bytes));
    },
    /** The coordinator's own typed-array bytes (the root part, its shared arrays, the class weights and the plan). */
    coordinatorBytes: () => core.root.bytes() + prep.shared.bytes() + core.weights.byteLength + plan.holderOf.byteLength,
    setActive(count) {
      if (!activeOk(count)) throw coded('PREFLOP_SPEC_INVALID', 'active');
      if (ended()) throw refusal();
      active = count;
    },
    close() {
      return fail(failure ?? coded('PREFLOP_CLOSED', 'closed'));
    },
  };
}

/** The result's bytes (encodeResult), for callers that keep or send them. */
export const preflopResultBytes = (result) => encodeResult(result);
