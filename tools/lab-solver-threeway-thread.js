// A worker thread of the three-player solver (tools/lab-solver-threeway.js is the coordinator, issue 521). It is given the spot's
// description and which worker it is of how many, and makes everything else itself: the hands, the tree, the values of the
// ends, and the entries it holds (training/solver/kernel-split.js planSplit). So the coordinator and its workers cannot solve
// different games, and no large structure is copied to them; what it read and what it holds is said in its first answer.
//
// It is one of several holders of the entries below the first street, or the whole solve (a river, or one worker).
//
// Every message carries `protocol` and the coordinator's `seq`; a failure inside is answered as { type: 'error', code, message }.
// The handler is exported so that tests can run it behind a fake worker.
import { createHash } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import { asCoded, textOf } from '../training/solver/kernel-base.js';
import { planSplit } from '../training/solver/kernel-split.js';
import { createThreewayPart } from '../training/solver/threeway-kernel.js';
import { createLocalThreeway } from '../training/solver/threeway-split.js';
import { threewaySpotOf } from '../training/solver/threeway-spot.js';
import { threewayTables } from '../training/solver/threeway-utility.js';

export const PROTOCOL = 1;
export const ROLE = 'threeway-holder';
/** What a worker says of the description it read. */
export const hashOf = (description) => createHash('sha256').update(description).digest('hex');
/** Entries as a flat list: slot, card, slot, card, ... */
export const flatEntries = (entries) => entries.flatMap(({ slot, card }) => [slot, card]);

const buffersOf = (list) => list.map((vector) => vector.buffer);

/** The message handler of one worker; `post(message, transfer)` answers the coordinator. `init` once, then requests, then `close`. */
export function createThreewayWorkerHandler(post) {
  let part = null; // a holder's
  let entries = [];
  let local = null; // or the whole solve
  let done = false;

  const init = ({ description, threads, index }) => {
    const spot = threewaySpotOf(description);
    const plan = planSplit(spot, { threads });
    entries = plan.split ? plan.entries[index] : plan.entries.flat();
    let bytes;
    if (plan.split) {
      part = createThreewayPart({ spot, utility: threewayTables(spot), role: 'shard', entries });
      bytes = part.storageBytes;
    } else {
      local = createLocalThreeway({ spot });
      bytes = local.bytes.storage;
    }
    return { type: 'ready', body: { hash: hashOf(description), entries: flatEntries(entries), bytes } };
  };
  const strategies = (list) => ({ type: 'strategies', body: { strategies: list }, transfer: buffersOf(list) });
  const values = (list) => ({ type: 'values', body: { values: list }, transfer: buffersOf(list) });
  const holder = {
    __proto__: null,
    eval({ previous, pl, mode, reach, slots, spare }) {
      const length = entries.length * part.size[pl];
      const outs = spare ?? new Float64Array(length);
      part.begin(previous);
      part.evaluate(pl, mode, reach, outs, slots ?? null);
      return { type: 'outs', body: { outs }, transfer: [outs.buffer] };
    },
    strategy: ({ addresses }) => strategies(addresses.map((address) => part.averageAt(address))),
    values: ({ address, pl, reaches }) => values(part.valuesFrom(address, pl, reaches)),
  };
  const whole = {
    __proto__: null,
    iterate: () => ({ type: 'iterated', body: { iteration: local.solver.iterate() } }),
    gains: () => ({ type: 'gains', body: local.solver.gains() }),
    strategy: ({ addresses }) => strategies(local.solver.strategies(addresses)),
    values: ({ address, pl, reaches }) => values(local.solver.valuesBelow(address, pl, reaches)),
  };

  return function handle(message) {
    let seq;
    try {
      seq = message?.seq;
      if (message === null || typeof message !== 'object' || message.protocol !== PROTOCOL) throw new Error('protocol');
      const { type } = message;
      if (type === 'close') { part = null; local = null; done = true; return; }
      const ready = part !== null || local !== null;
      if (done || (type === 'init') === ready) throw new Error(`${textOf(type)} out of turn`);
      const run = type === 'init' ? init : typeof type === 'string' ? (part === null ? whole : holder)[type] : undefined;
      if (!run) throw new Error('unknown message');
      const answer = run(message);
      post({ protocol: PROTOCOL, seq, type: answer.type, ...answer.body }, answer.transfer ?? []);
    } catch (error) {
      const { code, message: text } = asCoded(error);
      post({ protocol: PROTOCOL, seq, type: 'error', code, message: text }, []);
    }
  };
}

if (workerData?.role === ROLE) {
  const handle = createThreewayWorkerHandler((message, transfer) => parentPort.postMessage(message, transfer));
  parentPort.on('message', handle);
}
