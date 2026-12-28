// Worker threads of the three-player solver that run in this thread (tools/lab-solver-threeway-thread.js, the real handler),
// with faults to inject: for the tests of its runner and of the solver child's job.
import { EventEmitter } from 'node:events';
import { createThreewayWorkerHandler } from '../../tools/lab-solver-threeway-thread.js';

/**
 * A worker in this thread around the real handler. `change(answer, type of the request, count of its kind)`: what is posted
 * instead (undefined: the answer; null: nothing), `act(worker, type, count)` runs before a request is handled and says
 * whether it is dropped, `before(type, count)` just before the answer arrives.
 */
export function fakeWorker({ change = () => undefined, act = () => false, before = () => {}, stubborn = 0, log = [] } = {}) {
  const worker = new EventEmitter();
  let asked = null;
  const seen = {};
  const handle = createThreewayWorkerHandler((answer) => {
    const [type, count] = asked;
    const other = change(answer, type, count);
    if (other === null) return;
    setImmediate(() => { if (worker.gone) return; before(type, count); worker.emit('message', other === undefined ? answer : other); });
  });
  let refusals = stubborn;
  worker.postMessage = (message) => {
    log.push(message.type);
    seen[message.type] = (seen[message.type] ?? 0) + 1;
    asked = [message.type, seen[message.type]];
    if (act(worker, ...asked)) return;
    handle(message);
  };
  worker.terminate = () => {
    log.push('terminate');
    if (refusals > 0) { refusals -= 1; return new Promise(() => {}); }
    worker.gone = true;
    return Promise.resolve(0);
  };
  return worker;
}
/** Workers with these faults, by the order they are made in: { made, createWorker }. */
export const fakes = (faults = []) => { const made = []; return { made, createWorker: () => { const worker = fakeWorker(faults[made.length] ?? {}); made.push(worker); return worker; } }; };
