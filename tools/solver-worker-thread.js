// A worker thread of the solver kernel (tools/solver-workers.js is the coordinator). Two roles:
//   whole  the whole split solver of training/solver/kernel-split.js in this thread (one worker, threads: 1, or a
//          spot with no street to split at): iterate, exploitability, copy and export, one message pair per operation
//   shard  the entries the coordinator gives it (one child block per (slot, card)): evaluated on request, for the
//          coordinator's upper part; copy and export
// Every message carries `protocol` and the coordinator's `seq`; a failure inside is answered as { type: 'error',
// code } (kernel-base.js asCoded: a RangeError, a failed allocation, as SOLVER_TOO_LARGE; an error without a kernel code,
// as those thrown here, as SOLVER_INTERNAL). The handler is exported so that tests can run it in the main thread
// behind a fake worker.
import { parentPort, workerData } from 'node:worker_threads';
import { asCoded, isObject, listOf, plainTyped } from '../training/solver/kernel-base.js';
import { createPart } from '../training/solver/kernel.js';
import { ownSpot } from '../training/solver/kernel-spot.js';
import { createLocalSolver } from '../training/solver/kernel-split.js';
import { checkUtility } from '../training/solver/kernel-utility.js';

/**
 * 2: an init may carry `locks`. A worker of version 1 would leave them out and solve another game.
 * (`hot` in an init and `engine` in its answer came later and changed no number: a worker that leaves `hot` out solves the
 * same, and the coordinator that sent it sees that no engine was said.)
 */
export const PROTOCOL = 2;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** The slots of an evaluation: all of them (null), or distinct exits of the root block. */
function slotsOf(slots, count) {
  if (slots === null) return null;
  if (!Array.isArray(slots)) throw coded('SOLVER_SPEC_INVALID', 'slots');
  const list = listOf(slots, slots.length);
  if (!list.every((s) => Number.isInteger(s) && s >= 0 && s < count) || new Set(list).size !== list.length) throw coded('SOLVER_SPEC_INVALID', 'slots');
  return list;
}

/** A page of the storage on a buffer of its own: itself, or a copy of one in a heap (kernel-heap.js). */
export const ownPage = (page) => (page.byteLength === page.buffer.byteLength ? page : page.slice());

// What a worker that was asked for `hot` says of its shard: how it runs. Nothing when it was not asked.
const engineOf = (part, hot) => (hot === undefined ? {} : { engine: part.engine });
const lanesOf = (part) => ({ forced: part.lanes.forced, blocks: part.lanes.blocks, fold: part.lanes.fold, showdown: part.lanes.showdown });

/**
 * The message handler of one worker of `role`. `post(message, transfer)` answers the coordinator. Returns
 * `handle(message)`: `init` once, then the requests of the role, then nothing after an export or `close`.
 */
export function createWorkerHandler(role, post) {
  if (!['whole', 'shard'].includes(role)) throw asCoded(new Error('worker role'));
  // What the worker solves with: a shard part, or the whole local solve. null before `init` and once it is given up.
  let held = null;
  let done = false;
  const reply = (seq, type, body = {}, transfer = []) => post({ protocol: PROTOCOL, seq, type, ...body }, transfer);

  const exported = (pages) => {
    // The storage leaves with the message (transfer, not a copy): nothing of it stays here. The memory of a heap cannot be
    // transferred, so what is in one leaves as a copy.
    const [regrets, sums] = [pages.regrets, pages.sums].map((list) => list.map(ownPage));
    held = null;
    done = true;
    return { type: 'pages', body: { regrets, sums }, transfer: [...regrets, ...sums].map((array) => array.buffer) };
  };
  // A copy leaves and the storage stays.
  const copied = (pages) => {
    const [regrets, sums] = [pages.regrets, pages.sums].map((list) => list.map((page) => page.slice()));
    return { type: 'pages', body: { regrets, sums }, transfer: [...regrets, ...sums].map((array) => array.buffer) };
  };
  const shard = {
    __proto__: null,
    init({ spot: given, utility, lanes, entries, locks = null, hot }) {
      const spot = ownSpot(given);
      const part = createPart({ spot, utility: checkUtility(spot, utility), lanes, role: 'shard', entries, locks, hot });
      held = { part, count: entries.length, slots: spot.templateSet.templates[spot.templateSet.root].exits };
      return { type: 'ready', body: { bytes: part.storageBytes, cells: part.storageBytes / 8, lanes: [lanesOf(part)], ...engineOf(part, hot) } };
    },
    eval({ previous, pl, mode, reach, spare, slots = null }) {
      const { part, count } = held;
      const length = count * part.size[pl];
      // The vector the coordinator has finished with comes back and is written again (no allocation per traversal).
      const outs = plainTyped(spare, 'Float64Array')?.length === length ? spare : new Float64Array(length);
      part.begin(previous);
      part.evaluate(pl, mode, reach, outs, slotsOf(slots, held.slots));
      return { type: 'outs', body: { buffer: outs }, transfer: [outs.buffer] };
    },
    // Queries of a stopped solve: nothing is written.
    strategy: ({ addresses }) => vectors('strategies', listed(addresses).map((address) => held.part.averageAt(address))),
    values: ({ address, pl, opp }) => vectors('values', held.part.valuesFrom(address, pl, opp)),
    // The same of a hand that is not of the ranges (#542): one number an entry, or one a child. The entries' go back at the
    // front of the traversals' vector (`spare`, as `eval` takes it).
    outside({ pl, mine, reach, slots, spare }) {
      const { part, count } = held;
      const length = count * part.size[pl];
      const out = plainTyped(spare, 'Float64Array')?.length === length ? spare : new Float64Array(length);
      part.outsideEvaluate(pl, mine, reach, slotsOf(slots, held.slots), out);
      return vectors('outside', [out]);
    },
    outsideAt: ({ address, pl, mine, opp }) => vectors('outside', [held.part.outsideFrom(address, pl, mine, opp)]),
    copy: () => copied(held.part.pages()),
    export: () => exported(held.part.pages()),
  };
  const whole = {
    __proto__: null,
    init({ spot: given, utility, lanes, locks = null, hot }) {
      const spot = ownSpot(given);
      held = createLocalSolver({ spot, utility: checkUtility(spot, utility), lanes, locks, hot });
      const { upper, shard: below } = held.parts;
      const bytes = upper.storageBytes + below.storageBytes;
      return { type: 'ready', body: { bytes, cells: bytes / 8, lanes: [lanesOf(upper), lanesOf(below)], ...engineOf(below, hot) } };
    },
    iterate: () => ({ type: 'done', body: { iteration: held.solver.iterate() } }),
    strategy: ({ addresses }) => vectors('strategies', held.solver.strategies(addresses)),
    values: ({ address, pl, opp }) => vectors('values', held.solver.valuesBelow(address, pl, opp)),
    outsideAt: ({ address, pl, mine, opp }) => vectors('outside', [held.solver.outsideBelow(address, pl, mine, opp)]),
    exploitability() {
      const value = held.solver.exploitability();
      return { type: 'value', body: typeof value === 'number' ? { gap: value } : { gains: value.gains } };
    },
    copy: () => copied(held.pages()),
    export: () => exported(held.pages()),
  };
  // A query's answer: new vectors that leave with the message.
  const vectors = (type, list) => ({ type, body: { buffers: list }, transfer: list.map((array) => array.buffer) });
  const listed = (list) => {
    if (!Array.isArray(list)) throw coded('SOLVER_SPEC_INVALID', 'addresses');
    return listOf(list, list.length);
  };
  const handlers = role === 'shard' ? shard : whole;

  return function handle(message) {
    let seq;
    try {
      seq = message?.seq;
      if (!isObject(message) || message.protocol !== PROTOCOL) throw new Error('protocol');
      const { type } = message;
      // By a string only: anything else is turned into one when it is compared or looked up (['init'] would set it up
      // again).
      if (typeof type !== 'string') throw new Error('a message of no type');
      if (type === 'close') { held = null; done = true; return; }
      if (type === 'init' ? held !== null || done : held === null) throw new Error(`${type} out of turn`);
      const handler = handlers[type];
      if (!handler) throw new Error('unknown message');
      const answer = handler(message);
      reply(seq, answer.type, answer.body, answer.transfer ?? []);
    } catch (error) {
      // Whatever was thrown: an allocation that failed is SOLVER_TOO_LARGE, and a value that cannot be converted to
      // text is still answered.
      const failure = asCoded(error);
      reply(seq, 'error', { code: failure.code, message: failure.message });
    }
  };
}

// Started as a worker of ours (another thread that only imports this module has no such role, the main thread no
// workerData).
if (['whole', 'shard'].includes(workerData?.role)) {
  const handle = createWorkerHandler(workerData.role, (message, transfer) => parentPort.postMessage(message, transfer));
  parentPort.on('message', handle);
}
