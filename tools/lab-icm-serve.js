// What the child of one large-field ICM or game-simulation computation does (tools/lab-icm-child.js is its entry, started by
// tools/lab-icm-slot.js through tools/lab-solver-process.js). It writes no file, takes no lock, opens no socket and starts
// no process, and it never outlives its parent: tools/lab-solver-watch.js, as for the solver child
// (tools/lab-solver-child.js, which is not imported here: importing it would run the solver job).
//
// It ends itself in one way only, die(): while the watching thread waits in its read, neither process.exit() nor an
// uncaught error would end the process. It does not end after it answered: the parent ends it through the handle it
// started it with. (Kept apart from the entry so that a test's child can serve with a computing thread of its own.)
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { PARENT_PIPE } from './lab-solver-process.js';
import { ICM_LIMITS } from './lab-icm-slot.js';

const WATCH = new URL('./lab-solver-watch.js', import.meta.url);
const COMPUTE = new URL('./lab-icm-compute.js', import.meta.url);
export const die = () => { process.kill(process.pid, 'SIGKILL'); };
// A refusal of a write because the parent's end is closed ends the child at once; any other refusal is tried again this
// far apart, this many times (as the solver child's outbox: the parent counts a child that ended without its answer as failed).
export const SEND_LIMITS = Object.freeze({ tries: 20, everyMs: 250 });
const CLOSED = new Set(['EPIPE', 'ECONNRESET', 'ERR_IPC_CHANNEL_CLOSED']);
export const KINDS = Object.freeze(['field', 'models', 'fgs', 'fgsDecision']);
// The heap limit the service asks for: a whole number of MiB in this range (it is the service's own value, not a request's).
/** The heap (MiB) the child's thread may be given, by kind: the floor of an admitted computation up to the kind's own ceiling (the slot's table). */
export const heapRangeOf = (kind) => ({ min: ICM_LIMITS.floorMb, max: ICM_LIMITS.heapMb[kind] });
const YOUNG_MB = 32;

/** Sends messages to the parent in order, one at a time (the shape of the solver child's outbox). */
export function createOutbox({ send = (message, done) => process.send(message, done), end = die, limits = SEND_LIMITS } = {}) {
  const queue = [];
  let writing = false;
  let tries = 0;
  const next = () => {
    if (writing || queue.length === 0) return;
    writing = true;
    let called = false;
    const done = (error) => {
      if (called) return;
      called = true;
      if (!error) { writing = false; queue.shift(); if (queue.length === 0) tries = 0; next(); return; }
      tries += 1;
      if (CLOSED.has(error.code) || tries > limits.tries) { end(); return; }
      setTimeout(() => { writing = false; next(); }, limits.everyMs);
    };
    try { send(queue[0], done); } catch (error) { done(error); }
  };
  return (message) => { queue.push(message); next(); };
}

// (what the relay's structured copy gives for an object written as one; a Map, a Date or a typed array is not a request)
const plain = (value) => value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const whole = (value, range) => Number.isInteger(value) && value >= range.min && value <= range.max;

/**
 * Answers the parent's one `{ type: 'run', kind, request, limits }`: the computation runs in a thread with the heap limit
 * the service gave. Nothing is computed, or answered, before the watching thread says it is at its read. `watch` and
 * `compute` are the thread files (tests give others).
 */
export function serveLabIcm({ watch = WATCH, compute = COMPUTE, post = createOutbox(), heap = null } = {}) {
  process.on('uncaughtException', die);
  let armed = false;
  let ran = false;
  const early = [];
  const handle = (message) => {
    // One computation per child: anything else, or anything malformed, is not the service's and ends the child.
    if (ran || message?.type !== 'run' || !KINDS.includes(message.kind) || !plain(message.request) || !whole(message.limits?.maxOldGenerationSizeMb, heap ?? heapRangeOf(message.kind))) { die(); return; }
    ran = true;
    let answered = false;
    const answer = (body) => { if (!answered) { answered = true; post({ type: 'result', ...body }); } };
    let thread;
    try {
      thread = new Worker(compute, { execArgv: [], workerData: { icmCompute: true, kind: message.kind, request: message.request },
        resourceLimits: { maxOldGenerationSizeMb: message.limits.maxOldGenerationSizeMb, maxYoungGenerationSizeMb: YOUNG_MB } });
    } catch { answer({ ok: false, code: 'COMPUTE_FAILED' }); return; }
    thread.once('message', (body) => answer(body));
    // A thread that filled its heap, or died, says so; the parent counts either as a failed computation.
    thread.on('error', (error) => answer({ ok: false, code: error?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'COMPUTE_HEAP' : 'COMPUTE_FAILED' }));
    thread.on('exit', () => answer({ ok: false, code: 'COMPUTE_FAILED' }));
  };
  process.on('message', (message) => { if (armed) handle(message); else early.push(message); });
  // Until the watching thread is at its read it would not notice the end of the parent; the channel tells this thread.
  if (!process.connected) die();
  process.on('disconnect', die);
  const watching = new Worker(watch, { execArgv: [], workerData: { parentPipe: PARENT_PIPE } });
  watching.on('exit', die);
  watching.once('message', () => {
    process.off('disconnect', die);
    // Before any computing thread is made: on Linux a thread keeps the priority it was made with.
    try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* it computes at the usual one */ }
    armed = true;
    for (const message of early.splice(0)) handle(message);
  });
}

