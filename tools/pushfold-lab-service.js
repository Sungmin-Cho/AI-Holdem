// The push/fold solves of the lab, as the lab service holds them (#413 PR-C): one slot, one solve in a worker thread of this
// process (tools/pushfold-lab-worker.js), owned from the moment it is spawned until it is known to be gone. The lab service
// (tools/lab-service.js) adds what is the lab's: the one-solve-at-a-time rule across kinds, the drill lock and gate content
// leaves through, and the HTTP routes. Nothing here writes a file or shows a chart.
//
// Memory: the solve is pure JavaScript on one thread, so its heap has a bound that follows from what a request may ask
// (training/pushfold/pf-lab-job.js labHeapBoundMb: the memo in docs/design shows the table). The thread's heap limit is set from
// that bound, never from the machine's memory: a thread that fills its heap can end the whole process on some systems, and
// here that process is the study service. A request above the bound is refused before anything starts (PFLAB_TOO_LARGE).
import { Worker } from 'node:worker_threads';
import { randomBytes } from 'node:crypto';
import { labHeapBoundMb, validatePushFoldRequest, PushFoldLabError } from '../training/pushfold/pf-lab-job.js';
import { pushFoldTablesStatus, loadVerifiedPushFoldTables } from './pushfold-tables.js';

export const PUSHFOLD_LIMITS = Object.freeze({
  // The model of 4 or more seats reads the three-seat table and builds the independent-seats model before it answers.
  startMs: 30_000,
  // A running solve says something at least this often (its thread posts progress about four times a second).
  silentMs: 120_000,
  // How long a termination may take to answer before the thread counts as not confirmed gone.
  terminateMs: 5000,
  idleMs: 15 * 60_000,
  // Questions (node grids) waiting on the thread at once.
  pending: 4,
  gridMs: 30_000,
  // The thread's heap limit is this many times the bound of its request (and never above `capMb`).
  headroom: 2,
  capMb: 2048,
  youngMb: 32,
});

function coded(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

const WORKER = new URL('./pushfold-lab-worker.js', import.meta.url);

/** A worker thread for one solve, with a heap limit of `heapMb` MB (and `youngMb` for the young generation). */
export function startPushFoldWorker({ file = WORKER, heapMb, youngMb = PUSHFOLD_LIMITS.youngMb } = {}) {
  // No flags of the service's process (an inline script, a loader, an inspector) are the thread's.
  return new Worker(file, { execArgv: [], workerData: { pushFoldLab: true }, resourceLimits: { maxOldGenerationSizeMb: heapMb, maxYoungGenerationSizeMb: youngMb } });
}

/**
 * `makeThread({ heapMb })` makes the worker (tests give a fake); `tablesDir` is where the three-seat table is looked for (the
 * product: the solver cache folder, tools/solver-cache-dir.js); `statusOf` says what tables there are; `load` reads and verifies the ones a request needs (before any live solve is given up) and returns their bytes.
 */
export function createPushFoldLab({ makeThread = startPushFoldWorker, tablesDir = undefined, statusOf = pushFoldTablesStatus, load = loadVerifiedPushFoldTables, limits = PUSHFOLD_LIMITS } = {}) {
  const owned = new Set();
  let slot = null;
  let idle = null;
  let closed = false;
  const id = () => randomBytes(12).toString('hex');

  function retire(entry, reason) {
    if (!entry) return Promise.resolve();
    if (!entry.retired) {
      entry.retired = true;
      clearTimeout(entry.watchdog);
      if (entry.state !== 'done') entry.state = 'failed';
      for (const waiter of entry.pending.values()) { clearTimeout(waiter.timer); waiter.reject(coded(reason === 'replaced' ? 'LAB_NOT_FOUND' : 'LAB_FAILED', reason)); }
      entry.pending.clear();
    }
    if (!entry.gone) {
      let timer = null;
      const exit = new Promise((resolve) => { entry.left = resolve; if (entry.exited) resolve(); });
      const bound = new Promise((resolve) => { timer = setTimeout(resolve, limits.terminateMs); timer.unref?.(); });
      const asked = Promise.resolve().then(() => entry.worker.terminate()).then(() => { entry.exited = true; }, () => { /* not confirmed */ });
      const going = Promise.race([asked, exit, bound]).then(() => {
        clearTimeout(timer);
        if (entry.exited) owned.delete(entry); else if (entry.gone === going) entry.gone = null;
      });
      entry.gone = going;
    }
    return entry.gone;
  }

  // The table bytes go to the thread by transfer (no copy); a view on a shared pool is copied first.
  function transferOf(tables) {
    const list = [];
    for (const table of Object.values(tables)) {
      if (table.bytes.byteOffset !== 0 || table.bytes.byteLength !== table.bytes.buffer.byteLength) table.bytes = Buffer.from(table.bytes);
      list.push(table.bytes.buffer);
    }
    return list;
  }

  function ask(entry, type, body = {}, ms = limits.gridMs, transfer = []) {
    if (entry.retired) return Promise.reject(coded('LAB_NOT_FOUND', 'the solve is gone'));
    if (entry.pending.size >= limits.pending) return Promise.reject(coded('LAB_BUSY', 'too many questions are waiting for this solve'));
    const requestId = entry.next += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { entry.failed = 'LAB_FAILED'; void retire(entry, 'the solver stopped answering'); }, ms);
      timer.unref?.();
      entry.pending.set(requestId, { resolve, reject, timer });
      try { entry.worker.postMessage({ id: requestId, type, ...body }, transfer); } catch {
        clearTimeout(timer);
        entry.pending.delete(requestId);
        reject(coded('LAB_FAILED', 'the solver could not be reached'));
      }
    });
  }

  // A running solve must keep reporting: one that goes quiet is stopped from here.
  function watch(entry) {
    clearTimeout(entry.watchdog);
    entry.watchdog = setTimeout(() => {
      if (entry.retired || entry.state !== 'running') return;
      entry.failed = 'LAB_FAILED';
      void retire(entry, 'the solver stopped reporting');
    }, limits.silentMs);
    entry.watchdog.unref?.();
  }

  function attach(entry) {
    entry.worker.on('message', (message) => {
      if (entry.retired || !message || typeof message !== 'object') return;
      if (message.event === 'progress') { entry.progress = message.progress; watch(entry); return; }
      if (message.event === 'done') { entry.progress = message.progress; entry.result = message.result; entry.heapPeakMb = message.heapPeakMb ?? null; entry.state = 'done'; clearTimeout(entry.watchdog); return; }
      if (message.event === 'failed') { entry.state = 'failed'; entry.failed = 'LAB_FAILED'; clearTimeout(entry.watchdog); return; }
      const waiter = entry.pending.get(message.id);
      if (!waiter) return;
      entry.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.ok) waiter.resolve(message.result);
      else waiter.reject(coded(typeof message.code === 'string' ? message.code : 'LAB_FAILED', String(message.message ?? ''), { table: message.table ?? null }));
    });
    const lost = () => { if (!entry.retired) { entry.failed = 'LAB_FAILED'; void retire(entry, 'the solver stopped'); } };
    entry.worker.on('error', lost);
    entry.worker.on('exit', () => { entry.exited = true; owned.delete(entry); entry.left?.(); lost(); });
    // Last: a listener added after unref() would hold the event loop again, and with it the study service.
    entry.worker.unref?.();
  }

  function touch() {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => { const last = slot; if (last) void retire(last, 'idle'); }, limits.idleMs);
    idle.unref?.();
  }

  const progressOf = (entry) => ({ id: entry.id, ...entry.progress });

  return {
    /** The live solve (not retired, not failed), or null. */
    live() { return slot && !slot.retired && !slot.failed ? slot : null; },

    /** Every thread this lab still owns is asked to go; throws LAB_STUCK when one cannot be confirmed gone. */
    async clear(reason) {
      await Promise.all([...owned].map((entry) => retire(entry, reason)));
      if (owned.size) throw coded('LAB_STUCK', 'a solver could not be stopped');
    },

    retire,

    /**
     * `check` is what a request must pass before anything is replaced or spawned. `start` starts a solve: the request is checked first: its shape and ranges (PFLAB_INVALID), the memory its
     * solve may take (PFLAB_TOO_LARGE) and the tables it needs (PFLAB_TABLE_MISSING). Nothing here replaces another solve:
     * the caller has cleared the slot (`clear`) first. Resolves with the progress of the solve that stands ready.
     */
    check(request) {
      if (closed) throw coded('LAB_NOT_FOUND', 'the lab is closed');
      const checked = validatePushFoldRequest(request);
      const heapBound = labHeapBoundMb(checked);
      if (heapBound * limits.headroom > limits.capMb) throw new PushFoldLabError('PFLAB_TOO_LARGE', 'the solve needs more memory than a push/fold solve may take');
      if (checked.seats >= 3) {
        const status = statusOf({ ...(tablesDir === undefined ? {} : { dir: tablesDir }) });
        if (status.triple !== 'present') throw new PushFoldLabError('PFLAB_TABLE_MISSING', 'the three-seat all-in table is not there', 'triple');
      }
      // What the solve will read is the committed table, and it is these very bytes: a refused start must not cost the live solve.
      const tables = load({ ...(tablesDir === undefined ? {} : { dir: tablesDir }), seats: checked.seats });
      return { heapBound, heapMb: Math.ceil(heapBound * limits.headroom), tables };
    },

    async start(request, prepared = this.check(request)) {
      const { heapBound, heapMb, tables } = prepared;
      if (owned.size > 0) throw coded('LAB_STUCK', 'a solver has not been confirmed gone');
      const entry = { id: id(), worker: makeThread({ heapMb }), pending: new Map(), next: 0, state: 'running', progress: null, result: null, failed: null,
        retired: false, gone: null, exited: false, heapMb, heapBound, heapPeakMb: null };
      owned.add(entry);
      attach(entry);
      try {
        const answered = await ask(entry, 'start', { request, tables: tables ?? null, tablesDir }, limits.startMs, tables ? transferOf(tables) : []);
        entry.progress = answered.progress;
      } catch (error) {
        await retire(entry, 'failed to start');
        throw error;
      }
      if (closed || entry.retired) { await retire(entry, 'closed'); throw coded(closed ? 'LAB_NOT_FOUND' : 'LAB_FAILED', 'the solve did not start'); }
      slot = entry;
      watch(entry);
      touch();
      return progressOf(entry);
    },

    /** The live solve of this id (LAB_NOT_FOUND when it is not the one, the failure's code when it broke). */
    entryOf(solveId) {
      if (!slot || slot.id !== solveId || (slot.retired && !slot.failed)) throw coded('LAB_NOT_FOUND', 'unknown solve');
      if (slot.failed) throw coded(slot.failed, 'the solve failed');
      touch();
      return slot;
    },

    progress: progressOf,

    /** Stops the solve after the iteration in hand; the answer is its progress now (the thread says 'done' once it stopped). */
    stop(solveId) {
      const entry = this.entryOf(solveId);
      if (entry.state === 'running') {
        try { entry.worker.postMessage({ type: 'stop' }); } catch { throw coded('LAB_FAILED', 'the solver could not be reached'); }
      }
      return progressOf(entry);
    },

    /** A node's grid of a finished solve. */
    async grid(entry, key) {
      if (entry.state !== 'done') throw coded('PFLAB_NOT_READY', 'the solve is still running');
      return (await ask(entry, 'grid', { key })).grid;
    },

    async dispose() {
      closed = true;
      if (idle) clearTimeout(idle);
      await Promise.all([...owned].map((entry) => retire(entry, 'closed')));
      if (owned.size) throw coded('LAB_FAILED', 'a solver could not be stopped');
    },
  };
}
