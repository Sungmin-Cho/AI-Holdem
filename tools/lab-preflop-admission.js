// What a preflop solve of the lab is let have (#614): the most threads it fits on in the memory it may take, reckoned on a thread of
// its own, so that the study service answers whatever else it is asked meanwhile, and its timers run (a nine-seat solve in prize money
// takes more than a second to reckon). The service asks (tools/lab-service.js `preflopAdmit`) and this file answers from what it is
// given alone: the resolved spec and tables, the model's shape and identity, how many times its estimate a solve is let have (`share`), the threads
// there are and the memory limit. It reads no file and no clock.
//
// One thread for each question. It says its answer and ends by itself; the service is answered once it is gone, so that nothing of it
// is left beside the solve it admitted. This module is both ends: the thread's when it is started with the mark below.
//
// The thread runs the files on the disk now, the service those that were there as it started. Where they are of another version (this
// file gone, or its answer another) the service reckons by itself, holding its own thread, as every service before #614 did.
import { parentPort, Worker, workerData } from 'node:worker_threads';
import { factorsKey } from '../training/preflop-solver/factors.js';
import { preflopEstimator } from '../training/preflop-solver/footprint.js';

// (deadlineMs) many times what the slowest took; (heapMb) the largest tree finishes in 192 MB, not in 128.
export const ADMISSION_LIMITS = Object.freeze({ deadlineMs: 60_000, terminateMs: 5_000, heapMb: 512, youngMb: 32 });
const ROLE = 'preflop-admission';

const failed = (message) => Object.assign(new Error(message), { code: 'LAB_FAILED' });
// A thread that ran out of memory: at its heap's limit, or an array it could not have.
const exhausted = (error) => error?.code === 'ERR_WORKER_OUT_OF_MEMORY' || error?.name === 'RangeError';

/**
 * What the solve is let have (`share` times its estimate), on the most threads it fits on: from `most`, one at a time down
 * to one. `{ threads, allowance, factors }`, or `{ needed }`, what it needs on one thread, when that is above `limit`. `factors`: the
 * key of the factors it decomposes (training/preflop-solver/factors.js), null when it decomposes none; it is told here since only the
 * game's tree says which, and it is made here.
 */
export function admitPreflop({ spec, tables, descriptor, identity, share, most, limit }) {
  // (one estimator for every count: an ICM solve's end-state values are made once — #498 PR-B2b implementation review r2)
  const estimate = preflopEstimator(spec, tables, descriptor);
  let needed = null;
  for (let threads = most; threads >= 1; threads -= 1) {
    const allowance = Math.ceil(share * estimate({ threads }).total);
    if (allowance <= limit) {
      const want = estimate.factors;
      return { threads, allowance, factors: want === null ? null : factorsKey(want, identity) };
    }
    needed = allowance;
  }
  return { needed };
}

const makeAdmissionThread = (question) => new Worker(new URL(import.meta.url), {
  execArgv: [], workerData: { role: ROLE, question }, resourceLimits: { maxOldGenerationSizeMb: ADMISSION_LIMITS.heapMb, maxYoungGenerationSizeMb: ADMISSION_LIMITS.youngMb },
});

// Whether `said` answers a question of so many threads and so much memory.
function answers(said, { most, limit }) {
  const keys = said !== null && typeof said === 'object' ? Object.keys(said).sort().join() : '';
  if (keys === 'needed') return Number.isSafeInteger(said.needed) && said.needed > limit;
  return keys === 'allowance,factors,threads' && Number.isSafeInteger(said.threads) && said.threads >= 1 && said.threads <= most
    && Number.isSafeInteger(said.allowance) && said.allowance > 0 && said.allowance <= limit
    && (said.factors === null || (typeof said.factors === 'string' && /^[0-9a-f]{64}$/.test(said.factors)));
}

/**
 * Asks a thread of its own. `answer` is what admitPreflop says, once the thread is gone; LAB_FAILED when it ran out of memory, took
 * too long or was ended. One that ended otherwise without an answer that is one is answered here (`reckon`). `end()` ends it: done
 * once it is gone, LAB_FAILED when that was not seen in time (`answer` is refused then too, and the end may be asked for again).
 * `gone`: whether its end was seen.
 */
export function startAdmission(question, { makeThread = makeAdmissionThread, reckon = admitPreflop, deadlineMs = ADMISSION_LIMITS.deadlineMs, terminateMs = ADMISSION_LIMITS.terminateMs } = {}) {
  let thread = null;
  let gone = false;
  let said = null;
  let trouble = null;
  let leave;
  let settle;
  const left = new Promise((resolve) => { leave = resolve; });
  const answer = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  answer.catch(() => {}); // (whoever asked may be gone: the service is closing)
  async function end() {
    if (gone) return;
    trouble ??= failed('the reckoning was ended');
    let timer = null;
    const waited = new Promise((resolve, reject) => { timer = setTimeout(() => reject(failed('the reckoning\'s thread could not be stopped')), terminateMs); });
    try { Promise.resolve(thread.terminate()).catch(() => {}); } catch { /* its end is waited for all the same */ }
    try { await Promise.race([left, waited]); } catch (error) {
      settle.reject(trouble); // (whoever asked waits no longer for a thread that does not end)
      thread.unref?.(); // (a termination holds the event loop until the thread is gone, and with it the study service)
      throw error;
    } finally { clearTimeout(timer); }
  }
  const deadline = setTimeout(() => {
    trouble ??= failed('the reckoning took too long');
    end().catch(() => {});
  }, deadlineMs);
  deadline.unref?.();
  const fell = (error) => { if (exhausted(error)) trouble ??= failed('the reckoning ran out of memory'); };
  const over = () => {
    if (gone) return;
    gone = true;
    clearTimeout(deadline);
    leave();
    if (trouble) { settle.reject(trouble); return; }
    if (answers(said, question)) { settle.resolve(said); return; }
    try { settle.resolve(reckon(question)); } catch (error) { settle.reject(failed(`the reckoning failed (${error?.message ?? 'no reason'})`)); }
  };
  try {
    thread = makeThread(question);
    thread.on('message', (message) => { said = message; });
    thread.on('error', fell);
    thread.on('exit', over);
    // Last: a listener added after unref() would hold the event loop again, and with it the study service.
    thread.unref?.();
  } catch (error) { fell(error); over(); /* no thread to be had */ }
  return { answer, end, get gone() { return gone; } };
}

if (workerData?.role === ROLE && parentPort) parentPort.postMessage(admitPreflop(workerData.question));
