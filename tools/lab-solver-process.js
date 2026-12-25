// The study service's end of the solver child (tools/lab-solver-child.js): a worker, as the lab service had when the
// solver was a thread, whose thread is a relay that owns the child and computes nothing (tools/lab-solver-relay.js).
// What the child says reaches the lab service through the worker's port, so it is told when and in the order Node tells
// a worker's messages; the worker's 'exit' comes once the child has ended and everything it said has been posted.
//
// A child that ended without being asked to died: the worker says so as main's did, with an 'error' (LAB_CHILD_ENDED,
// carrying how the child ended) before its 'exit'.
//
// What differs from a plain worker:
//   terminate()  asks the relay to end the child (through its handle, from the check phase) and resolves once the child's
//                end was seen; it does not stop the relay's thread. It asks at most END_ASKS times: past that, or once the
//                relay is lost, it asks nothing and what it returns does not settle ('exit' tells an end seen later), so
//                nothing piles up behind a child whose end is never seen
//   'exit'       is said only of a solver whose child is known to be gone (ended, or never made). A relay's thread that
//                ended otherwise (it was stopped, or it died) leaves its child running with nothing to end it but the end
//                of this process, which closes the child's pipe (a thread's end does not): that is trouble ('error',
//                LAB_RELAY_LOST), and the solver is never said to have ended, so nothing new is started beside its child
//   child        what the relay knows of the child: its pid once it was started, and how it ended (tests)
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';

export const CHILD_FLAG = '--lab-solver';
export const CHILD_PROTOCOL = '2';
// The child's end of the pipe it watches, as a file descriptor.
export const PARENT_PIPE = 3;

// How many times terminate() asks for the child's end: the first ask, and a signal sent again three times.
export const END_ASKS = 4;

const CHILD = new URL('./lab-solver-child.js', import.meta.url);
const RELAY = new URL('./lab-solver-relay.js', import.meta.url);

class LabSolver extends Worker {
  #control;
  #ended;
  #started;
  #spawning = false;
  #told = false;
  #gone;
  #over = false;
  #lost = false;
  #asks = 0;
  constructor({ file, relay, spawnModule, protocol }) {
    const { port1: control, port2 } = new MessageChannel();
    // No flags of the service's process (an inline script, a loader, an inspector) are the relay's. The protocol is the one
    // this process loaded, not the one on disk: a child of another ends at once (tools/lab-solver-child.js).
    super(relay, { execArgv: [], workerData: { labSolverRelay: relay === RELAY, file: String(file), spawnModule, protocol, control: port2 }, transferList: [port2] });
    this.child = { pid: null, exit: null };
    this.#control = control;
    this.#gone = new Promise((resolve) => { this.#ended = resolve; });
    /** The child's pid once the relay started it (null when it could not, or when the relay ended first). */
    this.childPid = new Promise((resolve) => { this.#started = resolve; });
    control.on('message', (message) => this.#note(message));
  }

  #note(message) {
    if (message?.spawning) this.#spawning = true;
    if (message && 'pid' in message) { this.#told = true; this.child.pid = message.pid; this.#started(message.pid); }
    if (message?.exit) this.child.exit = message.exit;
  }

  #drain() {
    for (let left = receiveMessageOnPort(this.#control); left; left = receiveMessageOnPort(this.#control)) this.#note(left.message);
  }

  emit(event, ...args) {
    // What the relay said before it ended (how its child ended, a death told) is read before its end is told.
    if (event === 'error') this.#drain();
    if (event !== 'exit') return super.emit(event, ...args);
    this.#drain();
    this.#control.close();
    this.#started(null);
    // Gone: the relay never asked for a child, said it has none, or saw it end. One asked for whose pid was not said yet
    // may be running.
    if (!this.#spawning || (this.#told && this.child.pid === null) || this.child.exit !== null) {
      this.#over = true;
      this.#ended();
      return super.emit(event, ...args);
    }
    this.#lost = true;
    // (Told only to whoever listens: the lab service does.)
    if (this.listenerCount('error') > 0) super.emit('error', Object.assign(new Error('the relay of the solver ended before its child'), { code: 'LAB_RELAY_LOST' }));
    return false;
  }

  /** Asks for the child's end; resolves once it was seen, however long that takes. Call again to ask again (END_ASKS). */
  terminate() {
    if (this.#over) return this.#gone;
    if (this.#lost || this.#asks >= END_ASKS) return new Promise(() => {});
    this.#asks += 1;
    try { this.#control.postMessage({ end: true }); } catch { /* the relay is gone */ }
    return this.#gone;
  }

  /** Nothing of the solver keeps this process's event loop going: the relay's thread, its port. */
  unref() {
    super.unref();
    this.#control.unref();
  }
}

/**
 * Starts a solver child behind a relay thread. Throws when no thread could be had. `file`, the module the child runs,
 * `relay`, the thread's module (a test's, which runs this relay with a spawn of its own), and `spawnModule`, the module
 * whose `spawnChild` is that spawn, handed to the thread as it is, are seams for tests. `protocol` is what the child is
 * told to speak: this process's CHILD_PROTOCOL (tests give another, which the child refuses by ending).
 */
export function startLabSolver({ file = CHILD, relay = RELAY, spawnModule = null, protocol = CHILD_PROTOCOL } = {}) {
  return new LabSolver({ file, relay, spawnModule, protocol });
}
