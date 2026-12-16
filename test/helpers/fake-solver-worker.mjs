// Fake worker threads for tools/solver-workers.js: the real worker handler (tools/solver-worker-thread.js) in this
// thread, behind an object that behaves as a Worker does where the coordinator looks (messages are structured
// clones, transferred buffers leave the sender, `exit` fires once, terminate() resolves when the worker has ended),
// with seams to break it.
//   tamper({ worker, message, seq })  each answer on its way out: return it (changed or not), or null to drop it
//   terminate(worker)                  replaces terminate(): return a promise (one that never settles: an end that
//                                      is never confirmed)
//   throwAt                            the index of the createWorker call that throws
import { EventEmitter } from 'node:events';
import { createWorkerHandler } from '../../tools/solver-worker-thread.js';

const later = (run) => { setImmediate(run); };

export class FakeWorker extends EventEmitter {
  constructor(role, index, { tamper = null, terminate = null } = {}) {
    super();
    this.role = role;
    this.index = index;
    this.exited = false;
    this.terminateCalls = 0;
    this.received = [];
    // What each request looked like when it arrived (a buffer in it may be handed back, and so emptied, later).
    this.log = [];
    this.sent = [];
    // Each request's and each answer's type and the buffers it transferred (a transferred buffer is left detached:
    // byteLength 0), and each answer as the handler gave it (its own arrays, before the clone).
    this.handed = [];
    this.transfers = [];
    this.answers = [];
    this.tamper = tamper;
    this.terminateOverride = terminate;
    this.handler = createWorkerHandler(role, (message, transfer) => this.answer(message, transfer));
  }

  postMessage(message, transfer = []) {
    if (this.exited) throw new Error('the worker has ended');
    this.handed.push({ type: message.type, transfer });
    const copy = structuredClone(message, { transfer });
    this.received.push(copy);
    this.log.push({ type: copy.type, pl: copy.pl, spare: copy.spare ? copy.spare.length : null });
    later(() => { if (!this.exited) this.handler(copy); });
  }

  answer(message, transfer) {
    this.transfers.push({ type: message.type, transfer });
    this.answers.push(message);
    const copy = structuredClone(message, { transfer });
    const out = this.tamper ? this.tamper({ worker: this, message: copy }) : copy;
    if (out === null || out === undefined) return;
    this.sent.push(out);
    later(() => { if (!this.exited) this.emit('message', out); });
  }

  /** The worker ends by itself (as after process.exit or an uncaught error in it). */
  exit(code = 0) {
    if (this.exited) return;
    this.exited = true;
    this.emit('exit', code);
  }

  terminate() {
    this.terminateCalls += 1;
    if (this.terminateOverride) return this.terminateOverride(this);
    // An ended worker does not announce its end again (Node 26).
    if (this.exited) return Promise.resolve(undefined);
    this.exited = true;
    return new Promise((resolve) => { later(() => { this.emit('exit', 1); resolve(1); }); });
  }
}

/** A createWorker for createWorkerSolver, and the workers it made. */
export function fakeWorkers(options = {}) {
  const created = [];
  let calls = 0;
  const createWorker = (role) => {
    const index = calls;
    calls += 1;
    if (options.throwAt === index) throw new Error('injected: the worker could not start');
    const worker = new FakeWorker(role, index, options);
    created.push(worker);
    return worker;
  };
  return { createWorker, created };
}
