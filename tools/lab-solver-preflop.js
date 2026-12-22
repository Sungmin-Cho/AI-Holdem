// The thread runner of the preflop solver (#498 DESIGN §4.9): the coordinator of split.js's order with worker threads
// that hold the units (tools/lab-solver-preflop-thread.js). The order, the updates, the checks, the stop and the sums
// of the outside slots are split.js's and kernel.js's; this module starts the workers, carries the requests and the
// answers, and handles time limits and failures.
//
//   const solver = await startPreflopSolve({ spec, tables, descriptor, loadModel, maxBytes, threads, ... });
//   await solver.step(25);           // { iterations, done, converged }
//   solver.progress();
//   await solver.result();           // only once the solve has stopped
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
  buildResult, copyResult, decompositionOf, prepareSolve,
} from '../training/preflop-solver/solver.js';
import { LOWRANK_VERSION } from '../training/preflop-solver/versions.js';
import { factorRangeProblem, joinFactors } from '../training/preflop-solver/lowrank.js';
import {
  createCore, createHolder, planSplit, runAsync, runSync,
} from '../training/preflop-solver/split.js';
import { encodeResult } from '../training/preflop-solver/result.js';
import { usageOfEnds } from '../training/preflop-solver/labels.js';
import { estimatePreflopBytes } from '../training/preflop-solver/footprint.js';
import { PROTOCOL, ROLE } from './lab-solver-preflop-thread.js';

const WORKER_URL = new URL('./lab-solver-preflop-thread.js', import.meta.url);
export const PREFLOP_WORKER_LIMITS = Object.freeze({
  roundTripMs: 120_000,
  terminateMs: 5_000,
  // as the kernel's workers (tools/solver-workers.js): the storage and the shared tensors are typed arrays outside it
  maxOldGenerationSizeMb: 512,
});
const MAX_TIMER_MS = 2 ** 31 - 1;

const coded = (code, message) => new PreflopError(code, message);
const asCoded = (error) => (error instanceof PreflopError ? error : coded('PREFLOP_INTERNAL', String(error?.message ?? error)));
const activeOk = (count) => count === Infinity || (Number.isSafeInteger(count) && count >= 1);
const timerOk = (ms) => typeof ms === 'number' && ms > 0 && ms <= MAX_TIMER_MS;

export const preflopWorkerOptions = () => ({
  execArgv: [], resourceLimits: { maxOldGenerationSizeMb: PREFLOP_WORKER_LIMITS.maxOldGenerationSizeMb }, workerData: { role: ROLE },
});
export const defaultCreateWorker = () => new Worker(WORKER_URL, preflopWorkerOptions());

/** The descriptor of a built model (what estimatePreflopBytes reads). */
export function descriptorOf(model, tableBytes = {}) {
  return {
    kind: model.kind,
    classes: model.classes,
    source: model.identity.kind,
    triple: model.kind === 'independent' ? model.S !== null : model.kind === 'joint3',
    tableBytes,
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
  return createPreflopWorkerSolver({
    spec, tables, model, threads, exact, rank, estimate, ...options,
  });
}

/** Whether every big array of a threaded solve is on shared memory (the workers read them without a copy). */
function onSharedMemory({ model, factors = null, Ssym = null }) {
  const big = [];
  if (model.kind === 'joint3') big.push(model.W3, ...model.WS, model.WQ01, model.WQ02, model.WQ12);
  if (model.kind === 'independent' && model.S !== null) big.push(model.S, model.Q);
  if (factors !== null) for (const name of ['U', 'lam', 'P', 'Qr', 'sig']) if (factors[name] !== null) big.push(factors[name]);
  if (Ssym !== null) big.push(Ssym);
  return big.every((x) => x.buffer instanceof SharedArrayBuffer);
}

/** The owner classes [from, to) of each of `count` workers: consecutive ranges, sizes differing by at most one. */
export function ownerRanges(classes, count) {
  const ranges = [];
  let from = 0;
  for (let w = 0; w < count; w += 1) {
    const to = from + Math.floor(classes / count) + (w < classes % count ? 1 : 0);
    ranges.push([from, to]);
    from = to;
  }
  return ranges;
}

/**
 * A worker's factors of the owners [from, to): the decomposition asked for, finite numbers of the full lengths, each
 * array on an ordinary buffer of its own (`seen` holds the buffers of the ranges checked before): shared memory could
 * still change after the check.
 */
function checkedFactors(factors, [from, to], { model, rank: r, families }, seen) {
  const C = model.classes;
  const bad = (what) => coded('PREFLOP_WORKER_FAILED', `a worker's factors: ${what}`);
  if (factors === null || typeof factors !== 'object') throw bad('none');
  if (factors.version !== LOWRANK_VERSION || factors.r !== r || factors.classes !== C) throw bad('another decomposition');
  if (!Array.isArray(factors.owners) || factors.owners[0] !== from || factors.owners[1] !== to) throw bad('other owners');
  const wanted = {
    U: families.S, lam: families.S, P: families.Q, Qr: families.Q, sig: families.Q,
  };
  for (const [name, present] of Object.entries(wanted)) {
    const x = factors[name];
    if (!present) {
      if (x !== null) throw bad(`${name} that was not asked for`);
      continue;
    }
    const length = name === 'lam' || name === 'sig' ? C * r : C * C * r;
    if (!(x instanceof Float64Array) || x.length !== length) throw bad(`${name} is not ${length} numbers`);
    if (!(x.buffer instanceof ArrayBuffer) || seen.has(x.buffer)) throw bad(`${name} in shared or repeated memory`);
    seen.add(x.buffer);
    for (let i = 0; i < length; i += 1) if (!Number.isFinite(x[i])) throw bad(`${name} is not finite`);
  }
  // only the owners asked for, each one computed (a vector of an owner that was skipped would be 0, not a unit vector)
  const problem = factorRangeProblem(model, factors, [from, to]);
  if (problem !== null) throw bad(problem);
  return factors;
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
 *   estimate              estimatePreflopBytes's answer (startPreflopSolve passes it); recomputed when omitted
 *   maxBytes              PREFLOP_TOO_LARGE when the estimate is above it (before any worker starts)
 *   signal                an AbortSignal: aborting closes the solver (PREFLOP_CLOSED)
 *   roundTripMs           how long a worker may take to answer a request (Infinity: no timer)
 *   terminateMs           how long to wait for every worker's end when closing
 *   createWorker          () => a Worker, or what behaves as one (tests inject faults here)
 * A start that fails ends the workers it started and rejects; the error carries `confirmed` and `close()`.
 */
export async function createPreflopWorkerSolver({
  spec, tables, model, threads = 0, active = Infinity, exact = false, rank = null, estimate = null, maxBytes = Infinity, signal = null,
  roundTripMs = PREFLOP_WORKER_LIMITS.roundTripMs, terminateMs = PREFLOP_WORKER_LIMITS.terminateMs, createWorker = defaultCreateWorker,
}) {
  if (!(maxBytes > 0)) throw coded('PREFLOP_SPEC_INVALID', 'maxBytes');
  if (!activeOk(active)) throw coded('PREFLOP_SPEC_INVALID', 'active');
  if (!Number.isSafeInteger(threads) || threads < 0) throw coded('PREFLOP_SPEC_INVALID', 'threads');
  if (!(roundTripMs === Infinity || timerOk(roundTripMs)) || !timerOk(terminateMs)) throw coded('PREFLOP_SPEC_INVALID', 'timeouts');
  if (signal !== null && !(signal instanceof AbortSignal)) throw coded('PREFLOP_SPEC_INVALID', 'signal');
  // with workers, the workers compute the decomposition (each a range of owner classes) and the solve is prepared
  // with the joined factors once they are back; in this thread, prepareSolve decomposes
  let prep = null;
  let plan;
  let bytes;
  let parts = null;
  try {
    parts = decompositionOf(spec, tables, model, { exact, rank });
    if (threads === 0 || !parts.lowrank) prep = prepareSolve(spec, tables, model, { exact, rank, shared: threads > 0 });
    plan = planSplit(parts.tree, { threads });
    bytes = estimate ?? estimatePreflopBytes(spec, tables, descriptorOf(model), { threads, exact, rank });
  } catch (error) { throw asCoded(error); }
  if (!(bytes.total <= maxBytes)) throw coded('PREFLOP_TOO_LARGE', 'the solve needs more memory than the limit');
  if (signal?.aborted) throw coded('PREFLOP_CLOSED', 'cancelled before the start');
  if (threads > 0 && !onSharedMemory(prep ?? { model })) throw coded('PREFLOP_SPEC_INVALID', 'a threaded solve reads the model from shared memory (shared: true)');
  return threads === 0
    ? localSolver({ prep, estimate: bytes, signal })
    : workerSolver({
      prep,
      decomposition: prep === null ? {
        spec, tables, model, exact, rank: parts.rank, families: parts.families, tree: parts.tree,
      } : null,
      plan,
      estimate: bytes,
      signal,
      roundTripMs,
      terminateMs,
      createWorker,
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
  prep: given, decomposition, plan, estimate, signal, roundTripMs, terminateMs, createWorker, active: firstActive,
}) {
  let prep = given;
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

  const tree = prep === null ? decomposition.tree : prep.tree;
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

  // the decomposition by the workers: each its range of owners; the coordinator checks every range and joins them
  // on shared memory, then prepares the solve with them (the same bytes as one thread's decomposition)
  async function decomposeByWorkers() {
    const {
      spec, tables, model, exact, rank, families,
    } = decomposition;
    const ranges = ownerRanges(model.classes, records.length);
    // at most `active` workers decompose at once, as they compute in the iterations
    const answers = new Array(records.length);
    await inTurns(records.length, async (h) => {
      answers[h] = await request(records[h], 'decompose', 'factors', {
        model, rank, families, owners: ranges[h],
      });
    });
    if (ended()) throw refusal();
    const seen = new Set();
    const parts = answers.map(({ answer }, h) => checkedFactors(answer.factors, ranges[h], { model, rank, families }, seen));
    const factors = joinFactors(parts, { shared: true });
    return prepareSolve(spec, tables, model, {
      exact, rank, factors, shared: true,
    });
  }

  const sharedInputs = [];
  async function start() {
    const lists = plan.assignment;
    for (let h = 0; h < lists.length && !failure; h += 1) startWorker(h);
    if (prep === null) prep = await decomposeByWorkers();
    if (ended()) throw refusal();
    const { model, factors, Ssym } = prep;
    const answers = new Array(records.length);
    await inTurns(records.length, async (h) => {
      answers[h] = await request(records[h], 'init', 'ready', {
        spec: prep.spec, tables: prep.tables, model, factors, Ssym, exact: prep.exact, units: lists[h], treeHash: tree.hash,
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
