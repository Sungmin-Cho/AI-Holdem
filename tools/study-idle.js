// When a study service that nobody asks anything of ends by itself: the rule alone (#613). What a checkpoint sees, and what ending
// means, are the caller's (tools/study-service.js).
//
// It ends once nothing has gone on for `idleMs`: no request came, no game that keeps it was live, and its lab had no solve or
// analysis under way. A tournament's analysis so goes on when its page is closed. Work alone keeps it for no longer than `workMs`
// after the last request or live game, whatever is stuck and whatever the lab says is under way: then the `idleMs` run all the same.
//
// (The end of a game is seen at a look, and the look after it still counts it: the time runs from there.)
//
// Time is added up from look to look, each stretch as the wall clock gives it and never less than nothing: a clock set back puts
// neither end off, and the time a machine slept counts as time in which nobody asked.
import { UNWATCHED_WORK_MS } from './lab-service.js';

/**
 * idleMs  how long nothing must have gone on
 * workMs  how long after the last request or live game work under way still counts: the lab's own bound, but in a test
 */
export function createIdleRule({ idleMs, workMs = UNWATCHED_WORK_MS, now = Date.now }) {
  let quiet = 0;     // since anything went on
  let unasked = 0;   // since a request or a live game: work under way does not start it again
  let last = now();
  return {
    /** A request came, or a game that keeps the service. */
    asked() { quiet = 0; unasked = 0; last = now(); },
    /** One look: whether the service has been idle for long enough to end. `parent`: a game keeps it; `working`: work is under way. */
    due({ parent, working }) {
      const at = now();
      const passed = Math.max(0, at - last);
      last = at;
      if (parent) { quiet = 0; unasked = 0; return false; }
      quiet += passed;
      unasked += passed;
      if (working && unasked < workMs) quiet = 0;
      return quiet >= idleMs;
    },
  };
}
