// A worker of the solver kernel (tools/solver-worker-thread.js) that also writes the most bytes of arrays its thread has
// held into `workerData.peak` (a Float64Array on a SharedArrayBuffer, one slot): what a test of the memory a solve really
// allocates adds up over the threads (process.memoryUsage().arrayBuffers is of one thread's arrays).
import { workerData } from 'node:worker_threads';

const peak = new Float64Array(workerData.peak);
const sample = () => { const bytes = process.memoryUsage().arrayBuffers; if (bytes > peak[0]) peak[0] = bytes; };
sample();
setInterval(sample, 1).unref();
// Every message is sampled before it is handled, and so is what it made by the time the next one comes.
const { parentPort } = await import('node:worker_threads');
parentPort.on('message', sample);
await import('../../tools/solver-worker-thread.js');
