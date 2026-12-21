// The slot the lab's large-field ICM and game-simulation computations run in: one at a time, each in a child process of its
// own (tools/lab-icm-child.js, started through tools/lab-solver-process.js, whose relay, parent-pipe watch and
// handle-only ending it shares). It is not the solve slot of the lab: it never replaces, blocks or is replaced by a
// solve, reads none of its state and writes none (design 15.4).
//
// A slot is busy from the moment it takes a computation (the deadline runs from then, the child's start included) until the
// child's end is confirmed, within `terminateMs`. A child whose end could not be confirmed keeps the slot closed
// (LAB_STUCK) and is asked again at the next computation and at dispose(); a late 'exit' opens the slot. The answer a
// computation produced is delivered whether or not the end was confirmed.
import os from 'node:os';
import { startLabSolver } from './lab-solver-process.js';

export const ICM_LIMITS = Object.freeze({
  // Deadlines from the slot taking the computation: the field estimators and the game simulation.
  fieldMs: 30_000,
  fgsMs: 90_000,
  terminateMs: 5000,
  goneMs: 500,
  // The heap a computation's thread may have, by kind; below `floorMb` the machine's share does not allow it (LAB_TOO_LARGE).
  heapMb: Object.freeze({ field: 256, models: 256, fgs: 768, fgsDecision: 768 }),
  floorMb: 256,
  // What a child's process takes beyond the thread's old generation (the measured share, design 15.3), and the relay's thread.
  allowanceMb: Object.freeze({ field: 100, models: 100, fgs: 200, fgsDecision: 200 }),
  relayMb: 32,
});
const MIB = 1024 * 1024;
const CHILD = new URL('./lab-icm-child.js', import.meta.url);

const coded = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const CODES = new Map([
  ['FIELD_ICM_INVALID', 'LAB_ICM_INVALID'], ['FGS_INVALID', 'LAB_ICM_INVALID'], ['FIELD_ICM_LIMIT', 'LAB_ICM_LIMIT'],
  ['FGS_OUT_OF_RANGE', 'LAB_FGS_OUT_OF_RANGE'], ['FGS_HISTORY_UNREACHED', 'LAB_FGS_UNREACHED'],
]);

/**
 * The heap (MiB) a computation of `kind` may have on this machine, or LAB_TOO_LARGE. The machine's memory is the physical
 * memory or the container's limit, the smaller; half of it, less what the lab's solves may take (`reserved`, bytes), is the
 * headroom the child's whole process (heap + the share outside it + the relay) has to fit.
 */
export function admitHeapMb(kind, { physical, constrained = 0, reserved = 0, limits = ICM_LIMITS }) {
  const effective = constrained > 0 ? Math.min(physical, constrained) : physical;
  const headroomMb = Math.floor((Math.floor(effective / 2) - reserved) / MIB);
  const heap = Math.min(limits.heapMb[kind], headroomMb - limits.allowanceMb[kind] - limits.relayMb);
  if (!(heap >= limits.floorMb)) throw coded('LAB_TOO_LARGE', 'this machine does not have the memory left for this computation');
  return Math.floor(heap);
}

/** The error a computation's answer is, as the lab says it. */
function answerError(got) {
  const code = CODES.get(got.code) ?? 'LAB_FAILED';
  if (code === 'LAB_ICM_INVALID' || code === 'LAB_ICM_LIMIT') return coded(code, 'the computation refused the input', typeof got.message === 'string' ? { detail: got.message } : {});
  if (code === 'LAB_FGS_UNREACHED') {
    if (Number.isSafeInteger(got.accepted) && Number.isSafeInteger(got.attempts) && got.accepted >= 0 && got.accepted <= got.attempts) return coded(code, 'the history is not reached', { accepted: got.accepted, attempts: got.attempts });
    return coded('LAB_FAILED', 'the computation failed');
  }
  return coded(code, 'the computation failed');
}

/**
 * `file` is the child's module (tests give others), `start` the owner of a child (tools/lab-solver-process.js startLabSolver),
 * `physical`/`constrained` the machine's memory and the container's limit (bytes), `reserved()` what the lab's solves may take (bytes).
 */
export function createIcmSlot({ file = CHILD, start = startLabSolver, limits = ICM_LIMITS, physical = () => os.totalmem(),
  constrained = () => (typeof process.constrainedMemory === 'function' ? process.constrainedMemory() : 0), reserved = () => 0 } = {}) {
  let busy = false;
  let closed = false;
  let unconfirmed = null;
  let current = null;
  let idle = Promise.resolve();

  // Asks for the child's end through its owner and waits for it, at most `terminateMs`: true when it was seen.
  async function end(entry) {
    if (entry.exited) return true;
    let timer = null;
    const bound = new Promise((resolve) => { timer = setTimeout(() => resolve(false), limits.terminateMs); timer.unref?.(); });
    const asked = Promise.resolve().then(() => entry.worker.terminate()).then(() => true, () => false);
    const left = new Promise((resolve) => { entry.onExit = () => resolve(true); if (entry.exited) resolve(true); });
    const seen = await Promise.race([asked, left, bound]);
    clearTimeout(timer);
    return seen || entry.exited;
  }

  async function run(kind, request, { gone = () => false } = {}) {
    if (closed) throw coded('LAB_NOT_FOUND', 'the lab is closed');
    if (unconfirmed) {
      // The end of the last child was not seen: asked again through the same handle. Whoever comes back first from the wait opens the
      // slot (only for the child it waited for) and takes it in the same step; the others find it taken (LAB_BUSY) or still stuck.
      const stuck = unconfirmed;
      const seen = await end(stuck);
      if (closed) throw coded('LAB_NOT_FOUND', 'the lab is closed');
      if (seen && unconfirmed === stuck) { unconfirmed = null; busy = false; }
      if (unconfirmed) throw coded('LAB_STUCK', 'the last computation could not be stopped');
    }
    if (busy) throw coded('LAB_BUSY', 'another computation is running');
    const heapMb = admitHeapMb(kind, { physical: physical(), constrained: constrained(), reserved: reserved(), limits });
    busy = true;
    let release;
    idle = new Promise((resolve) => { release = resolve; });
    const entry = { worker: null, exited: false, onExit: null };
    let settle;
    const outcome = new Promise((resolve) => { settle = resolve; });
    current = { abort: () => settle({ aborted: true }) };
    const ms = kind === 'fgs' || kind === 'fgsDecision' ? limits.fgsMs : limits.fieldMs;
    // The deadline is also read when the answer is taken: a service whose loop was busy across it handles the answer before the overdue timer.
    const deadline = performance.now() + ms;
    const timer = setTimeout(() => settle({ timeout: true }), ms);
    timer.unref?.();
    const poll = setInterval(() => { try { if (gone()) settle({ gone: true }); } catch { settle({ gone: true }); } }, limits.goneMs);
    poll.unref?.();
    let got;
    try {
      try {
        entry.worker = start({ file });
      } catch { settle({ failed: true }); }
      if (entry.worker) {
        const { worker } = entry;
        worker.on('message', (message) => { if (message?.type === 'result') settle(performance.now() >= deadline ? { timeout: true } : { answer: message }); });
        // (an error of the child's end is the exit's news: the computation failed)
        worker.on('error', () => settle({ failed: true }));
        worker.on('exit', () => {
          entry.exited = true;
          entry.onExit?.();
          settle({ failed: true });
          if (unconfirmed === entry) { unconfirmed = null; busy = false; }
        });
        worker.unref?.();
        try { worker.postMessage({ type: 'run', kind, request, limits: { maxOldGenerationSizeMb: heapMb } }); } catch { settle({ failed: true }); }
      }
      got = await outcome;
    } finally {
      clearTimeout(timer);
      clearInterval(poll);
      current = null;
    }
    // The child is ended whatever happened; the slot opens only once its end is seen.
    const confirmed = entry.worker ? await end(entry) : true;
    if (confirmed) busy = false; else unconfirmed = entry;
    release();
    if (got.answer) {
      if (got.answer.ok === true) return { result: got.answer.result, limits: got.answer.limits ?? null };
      throw answerError(got.answer);
    }
    if (got.gone) return null;
    if (got.timeout) throw coded('LAB_TIMEOUT', 'the computation did not finish in time');
    if (got.aborted) throw coded('LAB_NOT_FOUND', 'the lab is closed');
    throw coded('LAB_FAILED', 'the computation failed');
  }

  return {
    run,
    /** Whether a computation is on, or a child's end is unconfirmed. */
    busy: () => busy,
    unconfirmed: () => unconfirmed !== null,
    /** Refuses new computations, ends the one on, and says (LAB_FAILED) when a child's end could not be confirmed. Never holds the process. */
    async dispose() {
      closed = true;
      current?.abort();
      await idle;
      if (unconfirmed && !(await end(unconfirmed))) throw coded('LAB_FAILED', 'a computation could not be stopped');
      unconfirmed = null;
    },
  };
}
