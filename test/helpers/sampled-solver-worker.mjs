// A worker of the solver kernel (tools/solver-worker-thread.js) that also writes the most bytes of arrays its thread has
// held into `workerData.peak` (a Float64Array on a SharedArrayBuffer, one slot): what a test of the memory a solve really
// allocates adds up over the threads (process.memoryUsage().arrayBuffers is of one thread's arrays). Its role is
// `workerData.sampled`, not `role`: the kernel's module would then set up a listener of its own as it is imported.
import { parentPort, workerData } from 'node:worker_threads';
import { createWorkerHandler } from '../../tools/solver-worker-thread.js';

// Only as such a worker (a run of the whole test directory loads this file as well, in its main thread).
if (workerData?.peak && workerData.sampled) {
  const peak = new Float64Array(workerData.peak);
  const sample = () => { const bytes = process.memoryUsage().arrayBuffers; if (bytes > peak[0]) peak[0] = bytes; };
  sample();
  setInterval(sample, 1).unref();
  const handle = createWorkerHandler(workerData.sampled, (message, transfer) => parentPort.postMessage(message, transfer));
  // One listener, there before any message can come: each message is sampled before it is handled, and so is what it
  // made by the time the next one comes.
  parentPort.on('message', (message) => { sample(); handle(message); });
}
