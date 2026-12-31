// Stand-ins for the thread a preflop start's admission is reckoned on (tools/lab-preflop-admission.js), in this thread: the product's
// own wiring and reckoning, so that a test waits for no thread, or decides when one is done.
import { EventEmitter } from 'node:events';
import { admitPreflop, startAdmission } from '../../tools/lab-preflop-admission.js';

function standIn(question, begin) {
  const thread = Object.assign(new EventEmitter(), { question, asked: 0, over: false, unref() {},
    leave(said) { if (thread.over) return; thread.over = true; if (said !== undefined) thread.emit('message', structuredClone(said)); thread.emit('exit', 0); },
    /** It says what the product's thread would, and ends. */
    finish() { thread.leave(admitPreflop(question)); },
    /** It ends without a word. */
    die() { thread.leave(undefined); },
    async terminate() { thread.asked += 1; setImmediate(() => thread.die()); return 1; } });
  begin(thread);
  return thread;
}

/** One that answers at once. */
export const admissionHere = (question) => startAdmission(question, { makeThread: () => standIn(structuredClone(question), (thread) => { setImmediate(() => thread.finish()); }) });

/** Admissions held until the test lets each go: `held` (in the order they were asked), each `finish()`, `die()`, `asked` (to end). */
export function heldAdmissions() {
  const held = [];
  return { held, makeAdmission: (question) => startAdmission(question, { makeThread: () => standIn(structuredClone(question), (thread) => { held.push(thread); }) }) };
}
