// Fake workers for the preflop thread runner (#498 PR-A, DESIGN §4.10 B11): the real message handler of
// tools/lab-solver-preflop-thread.js in this thread, behind an object that behaves as a Worker, with places to put
// faults in.
import { EventEmitter } from 'node:events';
import { createPreflopWorkerHandler } from '../../tools/lab-solver-preflop-thread.js';

/**
 * A worker whose messages go through the real handler. `faults` (all optional):
 *   answer(message, index)   returns the message to deliver instead (or `null` to deliver none)
 *   terminate(index)         returns a promise for terminate() (default: resolves and emits 'exit')
 *   onRequest(message, index) called with every message the coordinator sends
 * `index` counts the workers made by the same factory.
 */
export function fakeWorkerFactory(faults = {}) {
  let made = 0;
  const workers = [];
  const create = () => {
    const index = made;
    made += 1;
    const worker = new EventEmitter();
    let alive = true;
    const handle = createPreflopWorkerHandler((message, transfer) => {
      const copy = structuredClone(message, { transfer });
      setImmediate(() => {
        if (!alive) return;
        const given = faults.answer ? faults.answer(copy, index) : copy;
        if (given !== null && given !== undefined) worker.emit('message', given);
      });
    });
    worker.postMessage = (message, transfer = []) => {
      const copy = structuredClone(message, { transfer });
      faults.onRequest?.(copy, index);
      setImmediate(() => { if (alive) handle(copy); });
    };
    worker.terminate = () => {
      if (faults.terminate) return faults.terminate(index, () => { alive = false; worker.emit('exit', 1); });
      alive = false;
      setImmediate(() => worker.emit('exit', 1));
      return Promise.resolve(1);
    };
    worker.kill = (event, value) => { alive = false; worker.emit(event, value); };
    workers.push(worker);
    return worker;
  };
  create.workers = workers;
  return create;
}
