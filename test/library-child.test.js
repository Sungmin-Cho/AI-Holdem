// Library items (#577) solved in the real solver child: the same bytes whatever the number of threads and whichever engine its hot
// loops run on, the same bytes as when these lines were written, and nothing kept of a child that was ended or ran out of time.
//
// THE PINS: of the code that solved an item its address holds `solve.rules` alone (training/solver/library/item.js). A change of the
// kernel, of the reader or of the content's form that changes one of these bytes has to raise SOLVE.rules, or the libraries people have would hold both.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { startLibraryBatch } from '../tools/library-batch.js';
import { SOLVE_LIMITS, solveItem } from '../tools/library-solve.js';
import { createLibraryStore } from '../tools/library-store.js';
import { startLabSolver } from '../tools/lab-solver-process.js';
import { admitFlop } from '../training/solver/flop-limits.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { SOLVE, encodeItem } from '../training/solver/library/item.js';
import { presetItem } from './helpers/library-item.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const GiB = 1024 ** 3;
const CHIPS = presetItem();
const THREE_BET = presetItem({ potType: '3bp', tree: 'light', depth: 20 });
const PRIZES = presetItem({ icm: { stacks: Array(6).fill(5), payouts: [5000, 3000, 2000] } });
const PINS = new Map([
  [CHIPS, '704e73dbe9f19b716788a39e9f48d8b8b6ae48372c5d70e1b9d1bdc7d20565c6'],
  [THREE_BET, '1927befdf0fcb2ecb34833ecfd58a1890ca09615719d0c25dd7373bcd9159b03'],
  [PRIZES, 'f87686a9e856401108f97cfbd178c86b7edc99c22038bc5dcf686cbad51f866b'],
]);

/** As the lab admits it on `threads`. `engine: 'js'`: with just the memory the JavaScript kernel takes, which is less. */
function admit(spot, { threads = 1, engine = 'wasm' } = {}) {
  const kernelSpot = prepareKernelSpot(spot, { maxBytes: Infinity });
  const maxBytes = engine === 'js' ? admitFlop(kernelSpot, { threads, limit: 4 * GiB, hot: false }).bytes : 4 * GiB;
  const { fits, threads: workers, bytes, limit } = admitFlop(kernelSpot, { threads, limit: maxBytes });
  assert.deepEqual([fits, workers], [true, threads]);
  return { fits, workers, maxBytes, needed: bytes, limit, decisions: kernelSpot.layout.decisionInstances, hands: kernelSpot.hands.map((hand) => hand.c1.length) };
}
async function solved(item, options) {
  const worker = startLabSolver();
  try {
    let engine = null;
    worker.on('message', ({ event, status }) => { if (event === 'done') engine = status.engine ?? null; });
    const result = await solveItem(worker, { spec: item.spec, admitted: admit(item.spec.spot, options), signal: new AbortController().signal, ...(options?.limits ? { limits: options.limits } : {}) });
    return { ...result, engine };
  } finally { await worker.terminate(); }
}
const sha = (content) => createHash('sha256').update(encodeItem(content)).digest('hex');

test('an item is the same bytes on one thread and on two, in WebAssembly and in JavaScript, and those it always was', async () => {
  assert.equal(SOLVE.rules, 1, 'other rules are other addresses, and other pins');
  for (const [item, options, engine] of [
    [CHIPS, { threads: 1 }, 'wasm'], [CHIPS, { threads: 2 }, 'wasm'],
    [THREE_BET, { threads: 2 }, 'wasm'], [THREE_BET, { threads: 1, engine: 'js' }, 'js'],
    [PRIZES, { threads: 2 }, null],
  ]) {
    const { content, failed, engine: ran } = await solved(item, options);
    assert.equal(failed, undefined);
    assert.equal(ran, engine, 'what it ran on');
    assert.equal(sha(content), PINS.get(item), JSON.stringify(options));
  }
});

test('a solve that ran out of time in the child is no item', async () => {
  const { failed, content } = await solved(THREE_BET, { limits: { ...SOLVE_LIMITS, deadlineMs: 0 } });
  assert.deepEqual([failed, content], ['LIBRARY_NOT_ENDED', undefined]);
});

test('a batch gives its child up as it solves, sees it end, and keeps nothing of it; the next child solves the item from its beginning', async () => {
  const store = createLibraryStore({ dir: path.join(createOwnedTempDir('library-child'), 'library') });
  const item = { ...THREE_BET, config: 'small', flop: 'KsKd4c', set: 'fs1-25', work: 1 };
  const children = [];
  let batch = null;
  const place = {
    admit: (spot) => admit(spot, { threads: 2 }), free: () => true, settle: async () => 1,
    take() {
      assert.ok(children.every(({ child }) => child.exit !== null), 'the one before has ended');
      const worker = startLabSolver();
      children.push(worker);
      if (children.length === 1) worker.on('message', ({ event, status }) => { if (event === 'progress' && status.iteration > 0) batch.wanted(); });
      return { worker, release: async () => { await worker.terminate(); assert.equal(store.read(item.hash), null); } };
    },
  };
  batch = startLibraryBatch({ items: [item], store, place, playing: () => false, measuring: () => 'clear', codeSame: () => true, limits: { lookMs: 20, failures: 3, basisAfter: 3 } });
  const { state, done, failed } = await batch.ended;
  assert.deepEqual({ state, done, failed }, { state: 'done', done: 1, failed: 0 });
  assert.equal(children.length, 2);
  assert.ok(children.every(({ child }) => child.exit !== null));
  assert.equal(sha(store.read(item.hash)), PINS.get(THREE_BET));
});
