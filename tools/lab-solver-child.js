// The solver child: the process one solve of the lab runs in (tools/lab-solver-process.js starts it and owns it). It
// writes no file, takes no lock, opens no socket and starts no process.
//
// It never outlives its parent (tools/lab-solver-watch.js), and it ends itself in one way only, die(): while the
// watching thread waits in its read, neither process.exit() nor an uncaught error would end the process.
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { createLabJob } from './lab-solver-job.js';
import { CHILD_FLAG, CHILD_PROTOCOL, PARENT_PIPE } from './lab-solver-process.js';

const WATCH = new URL('./lab-solver-watch.js', import.meta.url);
const die = () => { process.kill(process.pid, 'SIGKILL'); };
// A write refused while the parent's end of the channel is still there (an allocation refused before a byte was written,
// as libuv can on Windows) is tried again, this far apart. Refusals are counted from the last time nothing was waiting to
// leave, not per message: past this many the child ends, and the parent counts the solve as failed because it ended
// without its last word. So a message waits at most tries × everyMs (5 s) behind refusals, however many are queued
// before it, and an answer the parent waits for comes well within its 30 s or not at all. A refusal because that end is
// closed ends the child at once.
export const SEND_LIMITS = Object.freeze({ tries: 20, everyMs: 250 });
const CLOSED = new Set(['EPIPE', 'ECONNRESET', 'ERR_IPC_CHANNEL_CLOSED']);

/**
 * Sends messages to the parent in order, one at a time: the next leaves once the last was written. `send` is
 * process.send (tests give others). `post(message, sent)`: `sent`, when given, is called once that message was written
 * (the preflop job measures what the child holds after its result left, #498 PR-B1).
 */
export function createOutbox({ send = (message, done) => process.send(message, done), end = die, limits = SEND_LIMITS } = {}) {
  const queue = [];
  const after = new Map();
  let writing = false;
  let tries = 0;
  const next = () => {
    if (writing || queue.length === 0) return;
    writing = true;
    let called = false;
    const done = (error) => {
      if (called) return;
      called = true;
      if (!error) {
        writing = false;
        const written = queue.shift();
        if (queue.length === 0) tries = 0;
        const sent = after.get(written);
        if (sent) { after.delete(written); sent(); }
        next();
        return;
      }
      tries += 1;
      // Ended: `writing` stays set, so nothing leaves after this, a message said later included.
      if (CLOSED.has(error.code) || tries > limits.tries) { end(); return; }
      // Nothing leaves meanwhile, a message said later included.
      setTimeout(() => { writing = false; next(); }, limits.everyMs);
    };
    try { send(queue[0], done); } catch (error) { done(error); }
  };
  return (message, sent) => {
    if (typeof sent === 'function' && message !== null && typeof message === 'object') after.set(message, sent);
    queue.push(message);
    next();
  };
}

/**
 * Answers the parent's messages with one job: the first message names it (#498 PR-B1, DESIGN §11.6). A `preflopStart`
 * makes the preflop job (tools/lab-solver-preflop-job.js, loaded then: a postflop child never loads it); anything else
 * the postflop one (tools/lab-solver-job.js), as before. Nothing is solved, or answered, before the watching thread says
 * it is at its read, nor while the job is being chosen: what comes earlier waits. `watch` is that thread's file (tests
 * give others).
 */
export function serveLabSolver({ watch = WATCH, post = createOutbox() } = {}) {
  // A rejection nobody handled comes here too, and an error of the watching thread.
  process.on('uncaughtException', die);
  let job = null;
  let ready = false;
  let choosing = false;
  const early = [];
  const flush = () => { for (const [message, at] of early.splice(0)) job.handle(message, at); };
  function choose() {
    if (!ready || job || choosing || early.length === 0) return;
    if (early[0][0]?.type !== 'preflopStart') {
      job = createLabJob({ post });
      flush();
      return;
    }
    choosing = true;
    import('./lab-solver-preflop-job.js').then(({ createPreflopJob }) => { job = createPreflopJob({ post }); flush(); }, die);
  }
  // A message that waits is kept with when it came, on this process's monotonic clock: a preflop solve's deadline counts from the
  // moment its start was received, not from when the job was ready for it (DESIGN §11.5). The start is the message the job is
  // chosen by, so it always waits; the postflop job takes no such time.
  process.on('message', (message) => {
    if (job) job.handle(message);
    else { early.push([message, performance.now()]); choose(); }
  });
  // A solve that failed has let go of what it was made of (tools/lab-solver-job.js), and the process stays, answering what
  // was asked before the parent heard of it, until the parent ends it: as the worker thread did, it does not go by itself.
  // Until the watching thread is at its read it would not notice the end of the parent. This thread has nothing else to
  // do until then, and the channel tells it. From then on the pipe alone counts.
  if (!process.connected) die();
  process.on('disconnect', die);
  const watching = new Worker(watch, { execArgv: [], workerData: { parentPipe: PARENT_PIPE } });
  watching.on('exit', die);
  watching.once('message', () => {
    process.off('disconnect', die);
    // Before any solver thread is made: on Linux a thread keeps the priority it was made with.
    try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* it solves at the usual one */ }
    ready = true;
    choose();
  });
}

// Started by the lab (a process that only imports this module has no such argument). A service that has been running
// since before an update starts the files on disk: one of another protocol ends at once, and the solve is refused.
if (process.argv[2] === CHILD_FLAG) {
  if (process.argv[3] !== CHILD_PROTOCOL) die();
  else serveLabSolver();
}
