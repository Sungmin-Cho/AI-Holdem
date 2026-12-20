// The thread one push/fold solve of the lab runs in (#413 PR-C; tools/pushfold-lab-service.js starts and owns it). The solve is
// pure JavaScript on one thread (training/pushfold/pf-lab-job.js): this file reads the all-in tables, makes the job, iterates in
// short turns so that a stop or a question is heard between them, and says what the service shows. It writes no file, opens
// no socket and starts no process.
//
//   service -> thread   { id, type: 'start', request, tables, tablesDir }   answered { id, ok: true, result: { progress } } once the model
//                                                                   stands, or { id, ok: false, code, message, table }
//                       { id, type: 'grid', key }                    answered { id, ok: true, result: { grid } }
//                       { type: 'stop' }                             no answer: the solve says 'done' once it stopped
//   thread -> service   { event: 'progress', progress }  at most every PROGRESS_MS while it runs
//                       { event: 'done', progress, result, heapPeakMb }   once, when the solve is over (converged, at its cap, or stopped);
//                                                                   the most heap this thread had taken at any turn, in MB
//                       { event: 'failed', code }                    the solve broke; the thread stays until it is ended
import v8 from 'node:v8';
import { parentPort, workerData } from 'node:worker_threads';
import { createPushFoldJob, PushFoldLabError } from '../training/pushfold/pf-lab-job.js';
import { readPushFoldTables } from './pushfold-tables.js';

export const PROGRESS_MS = 250;
const TURN_MS = 120;

const codeOf = (error) => (typeof error?.code === 'string' ? error.code : 'LAB_FAILED');

/**
 * Serves one solve over `port` (a MessagePort, or anything with postMessage and on('message')). `readTables`, `makeJob`,
 * `now` and `turn` (resolves once a message that came meanwhile has been handled) are seams for tests.
 */
export function servePushFoldLab({ port = parentPort, readTables = readPushFoldTables, makeJob = createPushFoldJob, now = Date.now,
  turn = () => new Promise((resolve) => { setImmediate(resolve); }) } = {}) {
  let job = null;
  let starting = false;
  let stopAsked = false;
  let peak = 0;
  const heapMb = () => { const stats = v8.getHeapStatistics(); return stats.total_heap_size / 1048576; };
  const refuse = (id, error) => port.postMessage({ id, ok: false, code: codeOf(error), message: String(error?.message ?? ''), table: error instanceof PushFoldLabError ? error.table : null });

  async function run() {
    let posted = 0;
    try {
      // (a stopped solve is over too: its `done` stays false, its phase says why)
      while (job.progress().phase === 'running') {
        if (stopAsked) { job.stop(); stopAsked = false; }
        job.advance({ budgetMs: TURN_MS });
        peak = Math.max(peak, heapMb());
        if (job.progress().phase !== 'running') break;
        if (now() - posted >= PROGRESS_MS) { posted = now(); port.postMessage({ event: 'progress', progress: job.progress() }); }
        await turn();
      }
      const result = job.result();
      peak = Math.max(peak, heapMb());
      port.postMessage({ event: 'done', progress: job.progress(), result, heapPeakMb: Math.round(peak * 10) / 10 });
    } catch (error) {
      port.postMessage({ event: 'failed', code: codeOf(error) });
    }
  }

  port.on('message', (message) => {
    if (message === null || typeof message !== 'object') return;
    if (message.type === 'stop') { stopAsked = true; return; }
    if (message.type === 'start') {
      if (job || starting) { refuse(message.id, Object.assign(new Error('this thread already holds a solve'), { code: 'LAB_BUSY' })); return; }
      starting = true;
      try {
        // (the tables the service already verified come with the request; reading them here is for a thread started without)
        job = makeJob(message.request, message.tables ?? readTables({ dir: message.tablesDir }));
      } catch (error) { starting = false; refuse(message.id, error); return; }
      starting = false;
      port.postMessage({ id: message.id, ok: true, result: { progress: job.progress() } });
      void run();
      return;
    }
    if (message.type === 'grid') {
      try {
        if (!job) throw Object.assign(new Error('no solve'), { code: 'LAB_NOT_FOUND' });
        port.postMessage({ id: message.id, ok: true, result: { grid: job.grid(message.key) } });
      } catch (error) { refuse(message.id, error); }
    }
  });
}

// Started as a worker of the lab (a process that only imports this module has no such data).
if (workerData?.pushFoldLab === true && parentPort) servePushFoldLab();
