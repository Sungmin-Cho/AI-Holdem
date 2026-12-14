// A worker thread of the solver kernel (tools/solver-workers.js is the coordinator). Two roles:
//   whole  the whole split solver of training/solver/kernel-split.js in this thread (one worker, threads: 1, or a
//          spot with no street to split at): iterate, exploitability and export, one message pair per operation
//   shard  the entries the coordinator gives it (one child block per (slot, card)): evaluated on request, for the
//          coordinator's upper part
// Every message carries `protocol` and the coordinator's `seq`; a failure inside is answered as { type: 'error',
// code } (a RangeError, a failed allocation, as SOLVER_TOO_LARGE). The handler is exported so that tests can run it
// in the main thread behind a fake worker.
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createPart } from '../training/solver/kernel.js';
import { createLocalSolver } from '../training/solver/kernel-split.js';
import { checkUtility } from '../training/solver/kernel-utility.js';

export const PROTOCOL = 1;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const codeOf = (error) => (typeof error?.code === 'string' && /^SOLVER_[A-Z_]+$/.test(error.code) ? error.code
  : error instanceof RangeError ? 'SOLVER_TOO_LARGE' : 'SOLVER_INTERNAL');

const lanesOf = (part) => ({ forced: part.lanes.forced, blocks: part.lanes.blocks, fold: part.lanes.fold, showdown: part.lanes.showdown });

/**
 * The message handler of one worker of `role`. `post(message, transfer)` answers the coordinator. Returns
 * `handle(message)`; after `close` (or an export) the handler holds no storage.
 */
export function createWorkerHandler(role, post) {
  if (role !== 'whole' && role !== 'shard') throw coded('SOLVER_INTERNAL', 'worker role');
  let part = null;
  let local = null;
  let spot = null;
  let count = 0;
  let done = false;
  const reply = (seq, type, body = {}, transfer = []) => post({ protocol: PROTOCOL, seq, type, ...body }, transfer);

  const handlers = {
    init(message) {
      if (part || local || done) throw coded('SOLVER_INTERNAL', 'the worker is already set up');
      spot = message.spot;
      const utility = checkUtility(spot, message.utility);
      const lanes = message.lanes ?? null;
      if (role === 'shard') {
        part = createPart({ spot, utility, lanes, role: 'shard', entries: message.entries });
        count = message.entries.length;
        return { type: 'ready', body: { bytes: part.storageBytes, cells: part.storageBytes / 8, lanes: [lanesOf(part)] } };
      }
      local = createLocalSolver({ spot, utility, lanes });
      const bytes = local.upper.storageBytes + local.shard.storageBytes;
      return { type: 'ready', body: { bytes, cells: bytes / 8, lanes: [lanesOf(local.upper), lanesOf(local.shard)] } };
    },
    eval(message) {
      if (role !== 'shard' || !part) throw coded('SOLVER_INTERNAL', 'eval');
      const { previous, pl, mode, reach, spare } = message;
      const length = count * part.size[pl];
      const outs = spare instanceof Float64Array && spare.length === length ? spare : new Float64Array(length);
      if (mode === 0) part.begin(previous);
      part.evaluate(pl, mode, reach, outs);
      return { type: 'outs', body: { buffer: outs }, transfer: [outs.buffer] };
    },
    iterate() {
      if (role !== 'whole' || !local) throw coded('SOLVER_INTERNAL', 'iterate');
      return { type: 'done', body: { iteration: local.solver.iterate() } };
    },
    exploitability() {
      if (role !== 'whole' || !local) throw coded('SOLVER_INTERNAL', 'exploitability');
      const value = local.solver.exploitability();
      return { type: 'value', body: typeof value === 'number' ? { gap: value } : { gains: value.gains } };
    },
    export() {
      const pages = role === 'shard' ? part?.pages() : local?.pages();
      if (!pages) throw coded('SOLVER_INTERNAL', 'export');
      // The storage leaves with the message (transfer, not a copy): nothing of it stays here.
      part = null;
      local = null;
      done = true;
      return { type: 'pages', body: { regrets: pages.regrets, sums: pages.sums },
        transfer: [...pages.regrets, ...pages.sums].map((array) => array.buffer) };
    },
  };

  return function handle(message) {
    const seq = message?.seq;
    try {
      if (!message || typeof message !== 'object' || message.protocol !== PROTOCOL) throw coded('SOLVER_INTERNAL', 'protocol');
      if (message.type === 'close') { part = null; local = null; spot = null; done = true; return; }
      if (done && message.type !== 'close') throw coded('SOLVER_INTERNAL', 'the worker is closed');
      const handler = Object.hasOwn(handlers, message.type) ? handlers[message.type] : null;
      if (!handler) throw coded('SOLVER_INTERNAL', 'unknown message');
      const answer = handler(message);
      reply(seq, answer.type, answer.body, answer.transfer ?? []);
    } catch (error) {
      reply(seq, 'error', { code: codeOf(error), message: String(error?.message ?? error) });
    }
  };
}

if (!isMainThread && parentPort && workerData && (workerData.role === 'whole' || workerData.role === 'shard')) {
  const handle = createWorkerHandler(workerData.role, (message, transfer) => parentPort.postMessage(message, transfer));
  parentPort.on('message', handle);
}
