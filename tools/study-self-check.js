// How a study service goes on when a look at its own lock and descriptor is refused for a moment (#586). The decisions
// alone: what a look reads, what stops the service and what a request is told are the caller's (tools/study-service.js).
//
// Three look: the checkpoint on its timer, a request before it is answered, and the lab's proof under the drill lock. A
// refusal that is only a moment (`momentary`) leaves the service unread: from then on only the checkpoint looks, every
// SELF_CHECK_RETRY_MS, until it succeeds or is refused SELF_CHECK_WAIT_MS or more after the first refusal. Any other
// failure, whoever meets it and whenever, is given to `failed` at once, as it always was.
//
// A request that meets the refusal, or comes while the service is unread, waits. The checkpoint that succeeds began after
// all of them had come, so it is the look that each of them needed. They go on in the order they came, one on each turn of
// the event loop: one that takes the drill lock is done with it before the next goes on (its store reads and writes are
// synchronous), which would wait for that lock without giving a turn up. A request that comes once the service is read
// again looks for itself, as always, and may pass those that still wait for their turn. The lab's proof cannot wait: it is
// refused with LOCKED, which its caller already tries again after letting the drill lock go (tools/lab-service.js).
import { performance } from 'node:perf_hooks';

// As long as a client waits for the same refusal (tools/study-service.js PENDING_READ_WAIT_MS).
export const SELF_CHECK_WAIT_MS = 4000;
export const SELF_CHECK_RETRY_MS = 100;
// The next turn.
export const SELF_CHECK_PACE_MS = 1;

/**
 * A Windows name pending deletion (EPERM) or a sharing violation (EBUSY), met while reading a file: gone when the other
 * program lets the file go. `reclaimPending` is not one, whatever else the error says: another process is taking this very
 * lock over. On other systems nothing is.
 */
export function isMomentaryRefusal(error, platform = process.platform) {
  return platform === 'win32' && error?.code === 'STUDY_DESCRIPTOR_CORRUPT' && error.reclaimPending !== true
    && (error.fsCode === 'EPERM' || error.fsCode === 'EBUSY');
}

const locked = () => Object.assign(new Error('LOCKED'), { code: 'LOCKED' });

/**
 * look()                   one synchronous look, before a request or the lab is answered; throws when it fails
 * checkpoint({ waiting })  the checkpoint's, which does all that `look` does and more; `waiting`: requests are waiting
 * momentary(error)         whether a failed look may be made again
 * failed(who, error)       the service is given up ('checkpoint' or 'request'); it is `stopping()` when this returns
 * confirm()                the last thing before a request or the lab goes on; throws when the service is ending
 * delay(took)              how long until the next checkpoint, after one that took `took` ms (null: before the first)
 */
export function createSelfCheck({ look, checkpoint, momentary, failed, confirm, stopping, delay,
  now = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout }) {
  let timer = null;
  let pacer = null;
  // While the service is unread: from when on a refusal is the last one.
  let until = null;
  // The requests that wait for a look, and those that have theirs and wait for their turn.
  const line = [];
  const passed = [];

  const schedule = (ms) => { clearTimer(timer); timer = setTimer(round, ms); };

  // Whether a failed look will be made again. When not, the service is ending: it was already, or it is given up here.
  // (The clock is read only when a look has failed, so an event loop held past the wait costs a service that can be read
  // nothing; and once, so the first refusal is never the last.)
  function again(who, error) {
    if (stopping()) return false;
    if (momentary(error)) {
      const at = now();
      until ??= at + SELF_CHECK_WAIT_MS;
      if (at < until) { schedule(SELF_CHECK_RETRY_MS); return true; }
    }
    failed(who, error);
    return false;
  }

  function round() {
    const started = now();
    try { checkpoint({ waiting: line.length + passed.length > 0 }); } catch (error) { again('checkpoint', error); return; }
    if (stopping()) return;
    until = null;
    passed.push(...line.splice(0));
    if (passed.length > 0) pacer ??= setTimer(turn, SELF_CHECK_PACE_MS);
    schedule(delay(now() - started));
  }

  function turn() {
    const wake = passed.shift();
    pacer = passed.length > 0 ? setTimer(turn, SELF_CHECK_PACE_MS) : null;
    wake();
  }

  // (`confirm` runs as the request goes on, not as its look is made: a stop between the two still refuses it.)
  const wait = () => new Promise((wake) => { line.push(wake); }).then(() => { confirm(); });

  return {
    /** The first checkpoint is set. */
    start() { schedule(delay(null)); },
    /** Before a request is answered: nothing when it may go on, a promise when it has to wait. Throws, or rejects,
     *  when it may not. */
    admit() {
      if (until !== null && !stopping()) return wait();
      try { look(); } catch (error) { if (again('request', error)) return wait(); throw error; }
      confirm();
      return undefined;
    },
    /** The lab's, always synchronous: it returns, or throws (LOCKED: ask again once the drill lock was let go). */
    proveNow() {
      if (until !== null && !stopping()) throw locked();
      try { look(); } catch (error) { throw again('request', error) ? locked() : error; }
      confirm();
    },
    /** The service is stopping: no timer is left, and those who wait are told so (by `confirm`). */
    end() {
      clearTimer(timer);
      clearTimer(pacer);
      for (const wake of [...passed.splice(0), ...line.splice(0)]) wake();
    },
  };
}
