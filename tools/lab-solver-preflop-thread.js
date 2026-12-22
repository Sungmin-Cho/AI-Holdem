// A worker thread of the preflop solver (tools/lab-solver-preflop.js is the coordinator, #498 DESIGN §4.9). Before it
// holds units it may compute the decomposition of a range of owner classes (lowrank.js; the coordinator joins the
// ranges). It holds the units the coordinator gives it: it builds the same tree from the spec (and checks its hash),
// reads the model's three-seat tensors, the factors and the symmetrized S from shared memory without copying them,
// and answers each request of split.js's order for its units (training/preflop-solver/split.js createHolder).
//
// Every message carries `protocol` and the coordinator's `seq`; a failure inside is answered as { type: 'error',
// code, message } (a PreflopError keeps its code; anything else is PREFLOP_INTERNAL, a failed allocation
// PREFLOP_TOO_LARGE). The handler is exported so that tests can run it behind a fake worker.
import { parentPort, workerData } from 'node:worker_threads';
import { BB } from '../training/preflop-solver/spec.js';
import { buildTree } from '../training/preflop-solver/tree.js';
import { prepareShared } from '../training/preflop-solver/kernel.js';
import { createHolder } from '../training/preflop-solver/split.js';
import { decompose } from '../training/preflop-solver/lowrank.js';

export const PROTOCOL = 1;
export const ROLE = 'preflop-holder';

function codeOf(error) {
  if (typeof error?.code === 'string' && /^PREFLOP_[A-Z_]+$/.test(error.code)) return error.code;
  if (error instanceof RangeError && /allocat|Array buffer/i.test(String(error.message))) return 'PREFLOP_TOO_LARGE';
  return 'PREFLOP_INTERNAL';
}

function textOf(value) {
  try { return String(value?.message ?? value); } catch { return 'an error that cannot be shown'; }
}

/** The typed arrays of an answer (they leave with the message: transfer, not a copy). */
function buffersOf(reply) {
  const out = [];
  for (const unit of reply.units) {
    for (const value of Object.values(unit)) if (ArrayBuffer.isView(value)) out.push(value.buffer);
  }
  return out;
}

/**
 * The message handler of one worker. `post(message, transfer)` answers the coordinator. `decompose` (at most before
 * `init`), `init` once, then requests, then nothing after `close`.
 */
export function createPreflopWorkerHandler(post) {
  let holder = null;
  let shared = null;
  let done = false;
  const reply = (seq, type, body = {}, transfer = []) => post({
    protocol: PROTOCOL, seq, type, ...body,
  }, transfer);

  const handlers = {
    __proto__: null,
    init({
      spec, tables, model, factors, Ssym, exact, units, treeHash,
    }) {
      const tree = buildTree(spec, tables);
      if (tree.hash !== treeHash) throw new Error('the tree built here has another hash');
      shared = prepareShared({
        tree, tables, model, exact: exact === true, factors: factors ?? null, Ssym: Ssym ?? null,
      });
      holder = createHolder(shared, units, { bb: BB });
      // whether every big array arrived on shared memory: read in place, not copied into this worker
      const big = [model.W3, ...(model.WS ?? []), model.WQ01, model.WQ02, model.WQ12, model.S, model.Q, Ssym,
        ...(factors === null || factors === undefined ? [] : [factors.U, factors.lam, factors.P, factors.Qr, factors.sig])]
        .filter((x) => x !== null && x !== undefined);
      return {
        type: 'ready',
        body: {
          units: [...holder.units],
          bytes: [...holder.parts.values()].reduce((s, p) => s + p.bytes(), 0) + shared.bytes(),
          sharedInputs: big.every((x) => x.buffer instanceof SharedArrayBuffer),
        },
      };
    },
    // the factors of the owner classes [from, to) (zeros elsewhere), on this worker's own buffers: they leave with the
    // answer, and the coordinator checks and copies them into the shared factors
    decompose({
      model, rank, families, owners,
    }) {
      const factors = decompose(model, { rank, families, owners });
      const buffers = ['U', 'lam', 'P', 'Qr', 'sig'].filter((name) => factors[name] !== null).map((name) => factors[name].buffer);
      return { type: 'factors', body: { factors }, transfer: buffers };
    },
    request({ request }) {
      const answer = holder.handle(request);
      return { type: 'answer', body: { reply: answer }, transfer: buffersOf(answer) };
    },
    // the typed-array bytes this worker holds now (tests compare them with the estimate)
    bytes: () => ({ type: 'bytes', body: { bytes: [...holder.parts.values()].reduce((s, p) => s + p.bytes(), 0) + shared.bytes() } }),
  };

  return function handle(message) {
    let seq;
    try {
      seq = message?.seq;
      if (message === null || typeof message !== 'object' || message.protocol !== PROTOCOL) throw new Error('protocol');
      const { type } = message;
      if (typeof type !== 'string') throw new Error('a message of no type');
      if (type === 'close') {
        holder = null;
        shared = null;
        done = true;
        return;
      }
      const early = type === 'init' || type === 'decompose';
      if (early ? holder !== null || done : holder === null) throw new Error(`${type} out of turn`);
      const handler = handlers[type];
      if (!handler) throw new Error('unknown message');
      const answer = handler(message);
      reply(seq, answer.type, answer.body, answer.transfer ?? []);
    } catch (error) {
      reply(seq, 'error', { code: codeOf(error), message: textOf(error) });
    }
  };
}

if (workerData?.role === ROLE) {
  const handle = createPreflopWorkerHandler((message, transfer) => parentPort.postMessage(message, transfer));
  parentPort.on('message', handle);
}
