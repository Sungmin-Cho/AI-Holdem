// The runner of the three-player solver (issue 521): admits a spot, starts its worker threads (lab-solver-threeway-thread.js) and
// drives the order of training/solver/threeway-split.js over them.
//
//   const solver = await startThreewaySolve({ spec, threads, maxBytes, playing, signal });
//   await solver.iterate();          // the number of iterations done
//   await solver.gains();            // { gains, values }: how much more each player could still have, and what each has
//   await solver.strategies(list); await solver.valuesBelow(address, player, reaches);   // threeway-solution.js reads with these
//   solver.setActive(1);             // how many workers compute at once, from the next request on (a game is being played)
//   solver.check();                  // throws what broke or closed the solve
//   const { confirmed } = await solver.close();   // may be called again: a worker whose end was not seen is ended again
//
// A spot that is not taken is refused before anything starts: SOLVER_TOO_LARGE with `reason` and `estimate` (training/solver/
// threeway-limits.js admitThreeway). There is no way around it but createThreewayWorkers, which is for measuring the numbers
// the admission itself uses.
//
// Fail-closed, as tools/solver-workers.js: one operation at a time (another is refused with SOLVER_BUSY and changes nothing);
// every answer is checked before it is used; a worker that fails, dies, exits, answers wrongly or too late breaks the solve:
// what is in flight is refused, the iteration is not counted, every worker is ended, and every later call is refused with
// that failure. Only close() and the signal close a solve (SOLVER_CLOSED); a worker that says so has failed.
import { Worker } from 'node:worker_threads';
import { SOLVER_CODE, asCoded, isObject, listOf, textOf, wholeTyped } from '../training/solver/kernel-base.js';
import { planSplit } from '../training/solver/kernel-split.js';
import { createThreewayPart } from '../training/solver/threeway-kernel.js';
import { admitThreeway, threewayEstimate } from '../training/solver/threeway-limits.js';
import { checkedGains, checkedStrategy, checkedValues, createThreewaySolver, strategyQuery, valuesQuery } from '../training/solver/threeway-split.js';
import { prepareThreewaySpot } from '../training/solver/threeway-spot.js';
import { threewayTables } from '../training/solver/threeway-utility.js';
import { PROTOCOL, ROLE, flatEntries, hashOf } from './lab-solver-threeway-thread.js';

const WORKER_URL = new URL('./lab-solver-threeway-thread.js', import.meta.url);
export const THREEWAY_WORKER_LIMITS = Object.freeze({
  terminateMs: 5_000,
  // As the heads-up solver's workers: the storage and the strength tables are typed arrays outside it.
  maxOldGenerationSizeMb: 512,
});
const MAX_TIMER_MS = 2 ** 31 - 1;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
const failed = (message) => coded('SOLVER_WORKER_FAILED', message);
const activeOk = (count) => count === Infinity || (Number.isSafeInteger(count) && count >= 1);
const timerOk = (ms) => typeof ms === 'number' && ms > 0 && ms <= MAX_TIMER_MS;

export const threewayWorkerOptions = () => ({ execArgv: [], resourceLimits: { maxOldGenerationSizeMb: THREEWAY_WORKER_LIMITS.maxOldGenerationSizeMb }, workerData: { role: ROLE } });
const defaultCreateWorker = () => new Worker(WORKER_URL, threewayWorkerOptions());

/**
 * How long a request may take: the gains of a solve on one worker are the longest, six traversals where an iteration is three,
 * and this machine may be slower than the one the estimate is of.
 */
export const threewayRoundTripMs = (spot) => Math.min(MAX_TIMER_MS, Math.ceil(threewayEstimate(spot, { threads: 1 }).perIterationMs * 6 + 60_000));

/**
 * Admits a spot and starts its solve on at most `threads` workers within `maxBytes`. `playing`: a game is being played, so one
 * worker computes at a time until setActive says otherwise.
 * `active`, `signal`, `roundTripMs`, `terminateMs` and `createWorker` are createThreewayWorkers'.
 */
export async function startThreewaySolve({ spec, threads, maxBytes, playing = false, active, ...options }) {
  const spot = prepareThreewaySpot(spec);
  const admission = admitThreeway(spot, { threads, limit: maxBytes, playing });
  if (!admission.fits) {
    const error = coded('SOLVER_TOO_LARGE', `the solve is not started: ${admission.reason}`);
    error.reason = admission.reason;
    error.estimate = admission;
    throw error;
  }
  return createThreewayWorkers(spot, { ...options, active: playing ? 1 : active, threads: admission.threads, bytes: admission.bytes });
}

/**
 * A solve of a spot (threeway-spot.js threewaySpotOf) on worker threads, whatever it takes. Options:
 *   threads       1 (one worker has it all; so has a river's) or more, at most one per card
 *   bytes         what it was admitted with, to be said
 *   active        how many workers compute at once (all of them when omitted); see setActive
 *   signal        an AbortSignal: aborting closes the solve (SOLVER_CLOSED)
 *   roundTripMs   how long a worker may take to answer a request; Infinity sets no timer
 *   terminateMs   how long to wait for every worker's end when closing
 *   createWorker  () => a Worker, or what behaves as one (tests inject faults here)
 * A start that fails ends the workers it started and rejects; the error carries `confirmed` and `close()`.
 */
export async function createThreewayWorkers(spot, { threads, bytes = null, active: firstActive = Infinity, signal = null, roundTripMs = null,
  terminateMs = THREEWAY_WORKER_LIMITS.terminateMs, createWorker = defaultCreateWorker } = {}) {
  if (typeof spot?.description !== 'string') throw coded('SOLVER_SPEC_INVALID', 'a spot without its description');
  if (!Number.isSafeInteger(threads) || threads < 1) throw coded('SOLVER_SPEC_INVALID', 'threads');
  if (!activeOk(firstActive)) throw coded('SOLVER_SPEC_INVALID', 'active');
  if (!(roundTripMs === null || roundTripMs === Infinity || timerOk(roundTripMs)) || !timerOk(terminateMs)) throw coded('SOLVER_SPEC_INVALID', 'timeouts');
  if (signal !== null && !(signal instanceof AbortSignal)) throw coded('SOLVER_SPEC_INVALID', 'signal');
  if (signal?.aborted) throw coded('SOLVER_CLOSED', 'cancelled before the start');
  const plan = planSplit(spot, { threads });
  const utility = threewayTables(spot);
  const patience = roundTripMs ?? threewayRoundTripMs(spot);
  const records = [];
  const owned = new Set();
  let active = firstActive;
  let state = 'starting';
  let failure = null;
  let closing = false;
  let terminating = null;
  let seq = 0;
  let split = null;
  let iteration = 0;
  let tell;
  const broken = new Promise((resolve) => { tell = resolve; });
  const refusal = () => coded(failure.code, failure.message);

  // ------------------------------------------------------------ failure and the end of the workers
  function askToEnd(record) {
    try { record.worker.postMessage({ protocol: PROTOCOL, seq: 0, type: 'close' }); } catch { /* it may be gone already */ }
    try { Promise.resolve(record.worker.terminate()).then(() => record.ended(), () => { /* not confirmed */ }); } catch { /* not confirmed */ }
  }
  // Asks every owned worker to end and waits for their ends, at most terminateMs. One that becomes owned meanwhile is asked in
  // the same run; one that is not seen to end stays owned, and the next call asks it again.
  function endAll() {
    closing = true;
    if (terminating) return terminating;
    const run = (async () => {
      await null; // a worker that is being made while this is called is owned by then
      let timer = null;
      const bound = new Promise((resolve) => { timer = setTimeout(resolve, terminateMs); });
      const asked = new Set();
      for (;;) {
        const fresh = [...owned].filter((record) => !asked.has(record));
        if (fresh.length === 0) break;
        for (const record of fresh) { asked.add(record); if (!record.exited) askToEnd(record); }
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
  const onAbort = () => { void fail(coded('SOLVER_CLOSED', 'cancelled')); };
  // The first reason stays.
  function fail(error) {
    if (!failure) {
      failure = error;
      state = error.code === 'SOLVER_CLOSED' ? 'closed' : 'broken';
      split?.breakWith(error);
      for (const { pending } of records) if (pending) { clearTimeout(pending.timer); pending.reject(refusal()); }
      if (state === 'broken') tell();
    }
    const ending = endAll();
    signal?.removeEventListener('abort', onAbort);
    return ending;
  }
  // The signal's own state decides: another listener may ask for something before ours has run.
  const ended = () => { if (!failure && signal?.aborted) onAbort(); return failure !== null; };
  signal?.addEventListener('abort', onAbort, { once: true });

  // ------------------------------------------------------------ messages
  function onMessage(record, message) {
    if (failure) return; // an answer that arrives after a failure is ignored
    const wrong = (what) => void fail(failed(`protocol error: ${what}`));
    try {
      const { pending } = record;
      if (!pending) return wrong('an answer nobody asked for');
      if (!isObject(message) || message.protocol !== PROTOCOL || message.seq !== pending.seq) return wrong('not the answer to the request');
      const { type } = message;
      if (type === 'error') {
        const { code } = message;
        // That a solve is closed is said here, by nobody else.
        const own = typeof code === 'string' && SOLVER_CODE.test(code) && code !== 'SOLVER_CLOSED';
        return void fail(coded(own ? code : 'SOLVER_WORKER_FAILED', `a worker failed: ${textOf(message.message)}`));
      }
      // A timer runs only once the event loop is free: an answer after the deadline is late whether or not its timer has run.
      if (performance.now() > pending.deadline) return void fail(failed(`a worker did not answer ${pending.type} in time`));
      if (type !== pending.expect) return wrong(`${textOf(type)} for ${pending.type}`);
      record.pending = null;
      clearTimeout(pending.timer);
      pending.resolve({ answer: message });
    } catch {
      wrong('a malformed answer');
    }
  }
  /** Sends `type`; a promise of { answer }, the worker's message of type `expect`. */
  function request(record, type, expect, body = {}, transfer = []) {
    return new Promise((resolve, reject) => {
      if (failure) { reject(refusal()); return; }
      seq += 1;
      const timer = patience === Infinity ? null : setTimeout(() => { void fail(failed(`a worker did not answer ${type} in time`)); }, patience);
      record.pending = { seq, type, expect, resolve, reject, timer, deadline: performance.now() + patience };
      try { record.worker.postMessage({ protocol: PROTOCOL, seq, type, ...body }, transfer); } catch (error) { void fail(failed(`could not send ${type}: ${textOf(error)}`)); }
    });
  }
  function startWorker(index) {
    let worker;
    try { worker = createWorker(); } catch (error) { throw failed(`could not start a worker: ${textOf(error)}`); }
    const record = { index, worker, pending: null, exited: false };
    record.end = new Promise((resolve) => { record.ended = () => { record.exited = true; resolve(); }; });
    owned.add(record);
    records.push(record);
    try {
      worker.on('message', (message) => onMessage(record, message));
      worker.on('error', (error) => { void fail(failed(`a worker died: ${textOf(error)}`)); });
      worker.on('messageerror', () => { void fail(failed('a message could not be read')); });
      worker.on('exit', (code) => { record.ended(); if (!closing) void fail(failed(`a worker exited (${code})`)); });
    } catch (error) { throw failed(`could not watch a worker: ${textOf(error)}`); }
  }
  // `count` tasks in order, at most `active` at a time: as the number stands when the next one starts, if it was lowered; one
  // that was raised counts from the next request on.
  async function inTurns(count, run) {
    let next = 0;
    let running = 0;
    let most = active;
    const room = () => { most = Math.min(most, active); return running < most; };
    const lane = async () => { while (next < count && room()) { const k = next; next += 1; running += 1; await run(k); running -= 1; } };
    await Promise.all(Array.from({ length: count }, lane));
  }

  // ------------------------------------------------------------ the holders as the transport of the order
  // What a worker answers is checked here as an answer (whole buffers of the right length: one is kept, as the next request's),
  // and by the order as numbers (threeway-split.js).
  const size = spot.hands.map((h) => h.c1.length);
  const spares = plan.entries.map(() => [null, null, null]);
  const transport = {
    sync: false,
    async eval({ previous, pl, mode, reach, slots }) {
      const outs = new Array(records.length);
      await inTurns(records.length, async (h) => {
        const spare = spares[h][pl];
        spares[h][pl] = null;
        const { answer } = await request(records[h], 'eval', 'outs', { previous, pl, mode, reach, slots, ...(spare ? { spare } : {}) }, spare ? [spare.buffer] : []);
        const vector = answer.outs;
        if (!wholeTyped(vector, 'Float64Array', plan.entries[h].length * size[pl])) throw failed('child vectors of the wrong shape');
        outs[h] = vector;
        spares[h][pl] = vector;
      });
      return outs;
    },
    async strategies({ groups }) {
      const answers = new Array(groups.length);
      await inTurns(groups.length, async (k) => { answers[k] = (await request(records[groups[k].holder], 'strategy', 'strategies', { addresses: groups[k].addresses })).answer.strategies; });
      return answers;
    },
    values: async ({ holder, address, pl, reaches }) => (await request(records[holder], 'values', 'values', { address, pl, reaches })).answer.values,
  };

  // ------------------------------------------------------------ or one worker that has it all
  function wholeSolver() {
    const [record] = records;
    const answerOf = async (type, expect, body) => (await request(record, type, expect, body)).answer;
    return {
      breakWith() {},
      iterate: async () => (await answerOf('iterate', 'iterated')).iteration,
      async gains() { const answer = await answerOf('gains', 'gains'); return checkedGains(spot, utility, { gains: answer.gains, values: answer.values }); },
      async strategies(found) {
        const answers = listOf((await answerOf('strategy', 'strategies', { addresses: found.map(({ address }) => address) })).strategies, found.length);
        if (answers === null) throw failed('strategies');
        answers.forEach((value, k) => checkedStrategy(spot, value, found[k]));
        if (new Set(answers.map(({ buffer }) => buffer)).size !== answers.length) throw failed('two answers in one buffer');
        return answers;
      },
      async valuesBelow(at, pl, reaches) {
        return checkedValues(spot, utility, (await answerOf('values', 'values', { address: at.address, pl, reaches })).values, at.actions, pl, reaches);
      },
    };
  }

  try {
    for (let index = 0; index < plan.entries.length && !failure; index += 1) startWorker(index);
    if (ended()) throw refusal();
    const answers = new Array(records.length);
    await inTurns(records.length, async (h) => { answers[h] = (await request(records[h], 'init', 'ready', { description: spot.description, threads, index: h })).answer; });
    const hash = hashOf(spot.description);
    answers.forEach((answer, h) => {
      const expected = flatEntries(plan.entries[h]);
      const held = listOf(answer.entries, expected.length);
      const storage = 8 * ((plan.split ? 0 : plan.pageCells.upper) + plan.entries[h].reduce((sum, { slot }) => sum + plan.pageCells.slot[slot], 0));
      if (answer.hash !== hash) throw failed('a worker read another spot');
      if (held === null || held.some((value, k) => value !== expected[k])) throw failed('a worker holds other entries than its own');
      if (answer.bytes !== storage) throw failed('a worker holds other storage than the spot has');
    });
    split = plan.split ? createThreewaySolver({ spot, plan, upper: createThreewayPart({ spot, utility, role: 'upper' }), transport, utility }) : wholeSolver();
    if (ended()) throw refusal();
  } catch (error) {
    const reason = failure ?? asCoded(error);
    const { confirmed } = await fail(reason);
    const rejected = refusal();
    rejected.confirmed = confirmed;
    rejected.close = () => endAll();
    throw rejected;
  }
  state = 'ready';

  // ------------------------------------------------------------ operations
  // `run` does the work; `take` has its result in the same step as the last look at the failure, so that a close which lands
  // while an answer is on its way meets nothing published: the caller is refused and the iteration is not counted.
  async function operate(run, take = (value) => value) {
    if (ended()) throw refusal();
    if (state !== 'ready') throw coded('SOLVER_BUSY', 'another operation is running');
    state = 'busy';
    try {
      const answer = await run();
      if (ended()) throw refusal();
      const value = take(answer);
      state = 'ready';
      return value;
    } catch (error) {
      void fail(asCoded(error));
      throw refusal();
    }
  }
  return {
    description: spot.description,
    threads: records.length,
    bytes,
    /** Settles when the solve breaks (not when it is closed). */
    broken,
    get state() { return state; },
    get iteration() { return iteration; },
    iterate: () => operate(() => split.iterate(), (done) => {
      if (done !== iteration + 1) throw failed('another iteration than was asked for');
      iteration = done;
      return iteration;
    }),
    gains: () => operate(() => split.gains()),
    // A question is checked before the operation: refusing it leaves the solve as it was.
    async strategies(addresses) {
      const found = strategyQuery(spot, plan, addresses);
      return operate(() => split.strategies(plan.split ? found.map(({ address }) => address) : found));
    },
    async valuesBelow(address, pl, reaches) {
      const query = valuesQuery(spot, plan, address, pl, reaches);
      return operate(() => split.valuesBelow(plan.split ? query.at.address : query.at, pl, query.reaches));
    },
    /** How many workers compute at once, from the next request on; more than there are means all. The bytes do not depend on it. */
    setActive(count) {
      if (!activeOk(count)) throw coded('SOLVER_SPEC_INVALID', 'active');
      if (ended()) throw refusal();
      active = count;
    },
    /** Throws what broke or closed the solve: for a reader, once it has put its answer together. */
    check() { if (ended()) throw refusal(); },
    /** Breaks the solve: for a reader that found an answer to be wrong. The first reason stays. */
    breakWith(error) { void fail(asCoded(error)); },
    close: () => fail(failure ?? coded('SOLVER_CLOSED', 'closed')),
  };
}
