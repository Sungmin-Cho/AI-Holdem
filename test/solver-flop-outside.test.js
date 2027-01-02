// A flop hand outside the range (#542): the kernel's workers value it where the turn and river lab walk the whole tree
// (solution.js outsideNumbers). Here the same storage is read both ways, so a node's and a grade's answers must be the
// same bytes: by cfr.js and the walk of the tree, and by the kernel view that asks the workers (kernel.js, kernel-split.js
// outsideBelow), whatever the thread count and whether the hot loops run in WebAssembly, in chips and in prize money.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardStr } from '../shared/poker-eval.js';
import { FLOP_HOT } from '../training/solver/flop-limits.js';
import { HOT_LIMIT, heapPlan } from '../training/solver/kernel-heap.js';
import { planSplit } from '../training/solver/kernel-split.js';
import { chipUtility } from '../training/solver/kernel-utility.js';
import { createPart } from '../training/solver/kernel.js';
import { layStorage, lazyTree, prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { VIEW_LIMITS, createKernelView } from '../training/solver/kernel-view.js';
import { handIndex } from '../training/solver/ranges.js';
import { createSolution } from '../training/solver/solution.js';
import { createWorkerSolver } from '../tools/solver-workers.js';
import { referenceFor, spec } from './helpers/solver-kernel-fixtures.mjs';
import { fakeWorkers } from './helpers/fake-solver-worker.mjs';

const FLOP = spec({ street: 'flop', board: ['Ks', '9d', '4c'], pot: 5.5, stack: 5,
  ranges: [{ AA: 1, KQs: 1, T9s: 0.5, '76s': 1 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0 } });
// A raise in the tree, so the hand's own choices below a decision are more than call or fold.
const RAISED = { ...FLOP, pot: 10, stack: 20, tree: { bet: [0.5, 1], raise: [0.6], maxRaises: 1 } };
// Enough storage to be put in several WebAssembly heaps by a small limit.
const SPLIT = { ...FLOP, stack: 8, ranges: [{ KQs: 1, '76s': 1 }, { QQ: 1, '76s': 0.5 }], tree: { bet: [0.33, 0.66, 1], raise: [], maxRaises: 0 } };
const prized = (description, stack) => ({ ...description,
  utility: { kind: 'icm', stacks: [stack, 25, 40, 30], seats: [0, 1], payouts: [5000, 3000, 2000] } });

// Hands the ranges above do not hold (a pair below the board, suited and offsuit, one that shares a rank with the board).
const OUTSIDE = ['2c2d', 'Jh9h', '7c2d', '8h3s', 'Kd8c', 'Ac5c'].map((hand) => hand.match(/../g));

/** A heap limit (whole WebAssembly pages) that puts these entries of the spot in several heaps. */
function smallLimit(kernelSpot, entries) {
  return Math.ceil(heapPlan(kernelSpot, entries, HOT_LIMIT).heaps[0].bytes / 2.5 / 65536) * 65536;
}

async function opened(description, { threads, hot = false, iterations = 3, createWorker = undefined }) {
  const kernelSpot = prepareKernelSpot(description);
  const kernel = await createWorkerSolver({ kernelSpot, threads, ...(hot ? { hot: hot === true ? FLOP_HOT : hot } : {}), ...(createWorker ? { createWorker } : {}) });
  for (let it = 0; it < iterations; it += 1) await kernel.iterate();
  const reference = referenceFor(kernelSpot, description);
  layStorage(kernelSpot, reference.nodes, await kernel.copyStorage());
  const utility = reference.solver.utility ?? null;
  const whole = createSolution({ spec: description, tree: reference.tree, solver: reference.solver, hands: kernelSpot.hands, utility });
  const lazy = lazyTree(kernelSpot);
  const { view, answer } = createKernelView({ lazy, kernel, spot: kernelSpot, utility });
  const solution = createSolution({ spec: description, tree: { root: lazy.root }, solver: view, hands: kernelSpot.hands, structure: lazy.structure, utility });
  return { kernelSpot, kernel, reference, whole, lazy, view, answer, solution };
}

/** Every `every`-th decision of the tree as { path, node, dealt, layer }: the path a lab request names it with. */
function decisions({ reference, lazy }, every) {
  const found = [];
  let n = 0;
  (function walk(node, twin, path, dealt) {
    if (node.type === 'decision') {
      const address = lazy.addressOf(twin);
      const layer = address.slot === -1 ? 'upper' : address.exit === -1 ? 'entry' : 'below';
      if (n++ % every === 0 || found.every((one) => one.layer !== layer)) found.push({ path, node, twin, dealt, layer });
      node.children.forEach((child, a) => walk(child, twin.children[a], [...path, a], dealt));
    } else if (node.type === 'chance') {
      node.children.forEach((child, k) => walk(child, twin.children[k], [...path, cardStr(node.cards[k])], [...dealt, node.cards[k]]));
    }
  })(reference.tree.root, lazy.root, [], []);
  return found;
}

/** The answer with its numbers as summed: they carry three digits, which would hide a sum taken in another order. */
async function unrounded(run) {
  const own = Math.round;
  Math.round = (value) => value;
  try { return await run(); } finally { Math.round = own; }
}

async function compareOutside(made, { every, label }) {
  const { kernelSpot, whole, solution, answer } = made;
  const seen = new Set();
  const valued = new Set();
  let compared = 0;
  let carried = 0;
  for (const { path, node, dealt, layer } of decisions(made, every)) {
    const side = node.player;
    const board = [...kernelSpot.board, ...dealt].map(cardStr);
    const hand = OUTSIDE.find((cards, k) => (compared + k) % 2 === 0 && handIndex(kernelSpot.hands[side], cards) < 0 && !cards.some((card) => board.includes(card)));
    if (!hand) continue;
    const a = whole.node(path, { side, hand });
    const b = await answer(() => solution.node(path, { side, hand }));
    assert.equal(JSON.stringify(b), JSON.stringify(a), `${label}: node ${path} ${hand}`);
    const action = compared % node.actions.length;
    const graded = whole.grade(path, { side, hand, action, converged: false });
    const mine = await answer(() => solution.grade(path, { side, hand, action, converged: false }));
    assert.equal(JSON.stringify(mine), JSON.stringify(graded), `${label}: grade ${path} ${hand}`);
    assert.equal(graded.outside, true, `${label}: ${path} ${hand} is outside`);
    const summed = await unrounded(() => whole.node(path, { side, hand }));
    assert.equal(JSON.stringify(await unrounded(() => answer(() => solution.node(path, { side, hand })))), JSON.stringify(summed), `${label}: sums ${path} ${hand}`);
    compared += 1;
    seen.add(layer);
    if (a.hand.reached && a.hand.ev.some((value) => value !== null && value !== 0)) { carried += 1; valued.add(layer); }
  }
  assert.deepEqual([...seen].sort(), ['below', 'entry', 'upper'], `${label}: every layer`);
  // A decision the solve's lines never reach answers without values, and the deep ones are often such: the comparison
  // is not an empty one when every layer has values, and not a handful of answers carries them.
  assert.deepEqual([...valued].sort(), ['below', 'entry', 'upper'], `${label}: every layer has an answer with values`);
  assert.ok(carried >= 30, `${label}: ${carried} of ${compared} answers carried values`);
}

/** Each run: the workers' threads, and whether their hot loops run in WebAssembly. */
async function compareRuns(cases) {
  for (const [name, description, every, runs] of cases) {
    for (const [threads, hot] of runs) {
      const made = await opened(description, { threads, hot });
      try {
        assert.equal(made.kernel.engine?.name ?? 'js', hot ? 'wasm' : 'js', `${name}: the engine asked for`);
        await compareOutside(made, { every, label: `${name} threads ${threads} hot ${hot}` });
      } finally { await made.kernel.close(); }
    }
  }
}

test('a hand outside the ranges is worth on the kernel what the walk of the tree says, byte for byte: the smallest flop, in chips and prizes', { timeout: 600_000 }, async () => {
  await compareRuns([
    ['flop', FLOP, 97, [[0, false], [2, false], [2, true]]],
    ['prizes', prized(FLOP, 5), 211, [[2, false]]],
  ]);
});

test('and byte for byte at every thread count and with raises in the tree', { timeout: 600_000 }, async () => {
  await compareRuns([
    ['flop', FLOP, 97, [[1, false], [3, false], [1, true]]],
    ['raised', RAISED, 211, [[2, false], [2, true]]],
    ['prizes', prized(FLOP, 5), 211, [[0, false]]],
    ['prizes raised', prized(RAISED, 20), 401, [[2, false]]],
  ]);
});

test('and byte for byte when a shard is in several WebAssembly heaps', { timeout: 600_000 }, async () => {
  const kernelSpot = prepareKernelSpot(SPLIT);
  for (const threads of [0, 2]) {
    const shards = planSplit(kernelSpot, { threads }).entries;
    const limit = Math.max(...shards.map((entries) => smallLimit(kernelSpot, entries)));
    for (const entries of shards) assert.ok(heapPlan(kernelSpot, entries, limit).heaps.length >= 2, `${threads} threads: several heaps`);
    const made = await opened(SPLIT, { threads, hot: { limit } });
    try {
      assert.equal(made.kernel.engine?.name, 'wasm');
      const before = await made.kernel.copyStorage();
      await compareOutside(made, { every: 211, label: `heaps threads ${threads}` });
      assert.deepEqual(await made.kernel.copyStorage(), before, 'the queries wrote nothing');
    } finally { await made.kernel.close(); }
  }
});

test('a part on a heap makes a view for each row of its levels and of its value arena, and no array of them for these queries', () => {
  const kernelSpot = prepareKernelSpot(SPLIT);
  const { entries: [entries] } = planSplit(kernelSpot, { threads: 0 });
  const limit = smallLimit(kernelSpot, entries);
  const { shape, heaps } = heapPlan(kernelSpot, entries, limit);
  // One besides the rows: the amounts of the frame the loops read. A walk of one hand takes rows that are there already
  // (what a solve keeps is counted to the byte, and a view of a row is an object nobody counts).
  const rows = shape.levels.reduce((sum, count) => sum + count, 0) + shape.largest + 1;
  assert.ok(shape.largest > 1, 'an array of the rows of a block would show');
  const own = globalThis.Float64Array;
  let views = 0;
  globalThis.Float64Array = new Proxy(own, { construct(target, args) { if (args[0] instanceof ArrayBuffer) views += 1; return new target(...args); } });
  let part;
  try { part = createPart({ spot: kernelSpot, utility: chipUtility(kernelSpot), role: 'shard', entries, hot: { limit } }); } finally { globalThis.Float64Array = own; }
  assert.equal(part.engine?.name, 'wasm');
  assert.equal(part.heaps.length, heaps.length);
  assert.ok(views > 0 && views <= heaps.length * rows, `${views} views in ${heaps.length} heaps of ${rows} rows`);
});

test('a query of a hand outside the ranges is answered by a solver that has not iterated, and it iterates after', async () => {
  const made = await opened(FLOP, { threads: 0, iterations: 0 });
  try {
    const { kernel, lazy, kernelSpot } = made;
    // After a check on the flop: every turn below holds a decision of the opponent's beside a deal of the river.
    const node = lazy.root.children[0];
    const opp = new Float64Array(kernelSpot.hands[1 - node.player].c1.length).fill(1);
    const values = await kernel.outsideBelow(lazy.addressOf(node), node.player, [0, 13], opp);
    assert.equal(values.length, node.children.length);
    assert.ok([...values].every(Number.isFinite), `${[...values]}`);
    await kernel.iterate();
    assert.equal(kernel.iteration, 1);
  } finally { await made.kernel.close(); }
});

test('a hand the opponent cannot meet has no values, by either path, and no worker is asked', async () => {
  // Every AA left by the board holds the Ah or the Ad.
  const blocked = { ...FLOP, board: ['As', '9d', '4c'], ranges: [{ KQs: 1, '76s': 1 }, { AA: 1 }] };
  const made = await opened(blocked, { threads: 1 });
  try {
    const asked = [];
    const own = made.kernel.outsideBelow;
    made.kernel.outsideBelow = (...args) => { asked.push(args); return own.apply(made.kernel, args); };
    const request = { side: 0, hand: ['Ah', 'Ad'] };
    const walked = made.whole.node([], request);
    assert.deepEqual(walked.hand, { cards: ['Ah', 'Ad'], outside: true, reached: false });
    assert.equal(JSON.stringify(await made.answer(() => made.solution.node([], request))), JSON.stringify(walked));
    assert.equal(asked.length, 0);
  } finally { await made.kernel.close(); }
});

test('an answer asks the workers about one decision and one hand: a second decision, another hand or a wrong reach fails it', async () => {
  const made = await opened(FLOP, { threads: 1 });
  try {
    assert.equal(VIEW_LIMITS.outsideDecisions, 1);
    const { kernel, lazy, view, answer, kernelSpot } = made;
    const root = lazy.root;
    const next = root.children.find((child) => child.type === 'decision');
    const p = root.player;
    const m = kernelSpot.hands[1 - p].c1.length;
    const opp = new Float64Array(m).fill(1);
    const cards = [0, 13];
    const asked = [];
    const own = kernel.outsideBelow;
    kernel.outsideBelow = (...args) => { asked.push(args); return own.apply(kernel, args); };
    const code = (run) => assert.rejects(answer(run), { code: 'SOLVER_INTERNAL' });
    await code(() => { view.outsideValues(root, p, cards, opp); view.outsideValues(next, next.player, cards, new Float64Array(kernelSpot.hands[1 - next.player].c1.length)); });
    await code(() => { view.outsideValues(root, p, cards, opp); view.outsideValues(root, p, [1, 14], opp); });
    await code(() => { view.outsideValues(root, p, cards, opp); view.outsideValues(root, p, cards, new Float64Array(m)); });
    await code(() => view.outsideValues(root, p, cards, new Float64Array(m + 1)));
    await code(() => view.outsideValues(root, 1 - p, cards, opp));
    assert.equal(asked.length, 0, 'nothing was fetched for an answer that fails');
    assert.throws(() => view.outsideValues(root, p, cards, opp), { code: 'SOLVER_INTERNAL' }, 'outside an answer');
    // The same decision twice in one answer is one query, and its answer is what the second pass reads.
    const list = await answer(() => { view.outsideValues(root, p, cards, opp); return view.outsideValues(root, p, cards, opp); });
    assert.equal(list.length, root.actions.length);
    assert.equal(asked.length, 1);
    assert.ok(list.some((value) => value !== 0));
  } finally { await made.kernel.close(); }
});

test('a query of a hand outside the ranges that is not one is refused before a worker is asked, and the solve goes on', async () => {
  for (const threads of [1, 2]) {
    const fakes = fakeWorkers();
    const made = await opened(FLOP, { threads, createWorker: fakes.createWorker });
    try {
      const { kernel, lazy, kernelSpot } = made;
      const root = lazy.addressOf(lazy.root);
      const p = lazy.root.player;
      const m = kernelSpot.hands[1 - p].c1.length;
      const opp = new Float64Array(m).fill(1);
      // Below a deal: a decision on the turn, whose card is one the hand may not hold.
      const deal = (function find(node, dealt) {
        if (node.type === 'decision' && dealt.length > 0) return { node, dealt };
        const next = node.type === 'chance' ? node.children[0] : node.type === 'decision' ? node.children.find((child) => child.type !== 'fold' && child.type !== 'showdown') : null;
        return next ? find(next, node.type === 'chance' ? [...dealt, node.cards[0]] : dealt) : null;
      })(lazy.root, []);
      assert.ok(deal, 'a decision after a deal');
      const q = deal.node.player;
      const other = new Float64Array(kernelSpot.hands[1 - q].c1.length);
      const posted = fakes.created.map((worker) => worker.received.length);
      for (const [name, address, pl, mine, reach] of [
        ['a card of the board', root, p, [kernelSpot.board[0], 0], opp],
        ['the same card twice', root, p, [5, 5], opp],
        ['one card', root, p, [5], opp],
        ['a card that is none', root, p, [52, 5], opp],
        ['not a number', root, p, ['2c', '2d'], opp],
        ['no list', root, p, null, opp],
        ['the dealt card', lazy.addressOf(deal.node), q, [deal.dealt[0], 0 === deal.dealt[0] ? 1 : 0], other],
        ['a player who does not act', root, 1 - p, [0, 13], new Float64Array(kernelSpot.hands[p].c1.length)],
        ['a reach of another length', root, p, [0, 13], new Float64Array(m + 1)],
      ]) {
        await assert.rejects(kernel.outsideBelow(address, pl, mine, reach), { code: 'SOLVER_SPEC_INVALID' }, `threads ${threads}: ${name}`);
      }
      assert.deepEqual(fakes.created.map((worker) => worker.received.length), posted, `threads ${threads}: no worker was asked`);
      assert.equal(await kernel.iterate(), 4);
      assert.equal((await kernel.outsideBelow(root, p, [0, 13], opp)).length, lazy.root.actions.length);
      // The opponent's hands that hold one of the two cards count for nothing, whatever reach was passed for them.
      const { c1, c2 } = kernelSpot.hands[1 - p];
      const held = [c1[0], c2[0]];
      const without = Float64Array.from(opp, (value, j) => (held.includes(c1[j]) || held.includes(c2[j]) ? 0 : value));
      assert.deepEqual(await kernel.outsideBelow(root, p, held, opp), await kernel.outsideBelow(root, p, held, without));
    } finally { await made.kernel.close(); }
  }
});

test('a worker\'s malformed answer about a hand outside the ranges breaks the solve with SOLVER_WORKER_FAILED', async () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const lazy = lazyTree(kernelSpot);
  const p = lazy.root.player;
  const opp = new Float64Array(kernelSpot.hands[1 - p].c1.length).fill(1);
  const limit = 2 * (kernelSpot.pot + 2 * kernelSpot.stack) * opp.length;
  const cases = [
    ['a value short', (m) => { m.buffers[0] = m.buffers[0].slice(1); }],
    ['a Float32Array', (m) => { m.buffers[0] = Float32Array.from(m.buffers[0]); }],
    ['two vectors', (m) => { m.buffers.push(m.buffers[0].slice()); }],
    ['no list', (m) => { m.buffers = null; }],
    ['NaN', (m) => { m.buffers[0][0] = NaN; }],
    ['past the range', (m) => { m.buffers[0][0] = limit * (1 + Number.EPSILON); }],
    ['inside a larger buffer', (m) => { const large = new Float64Array(m.buffers[0].length + (1 << 16)); large.set(m.buffers[0], 3); m.buffers[0] = large.subarray(3, 3 + m.buffers[0].length); }],
  ];
  for (const threads of [1, 2]) {
    for (const [name, change] of cases) {
      const label = `threads ${threads}: ${name}`;
      let changed = 0;
      const fakes = fakeWorkers({ tamper: ({ message }) => { if (message.type === 'outside') { change(message); changed += 1; } return message; } });
      const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, terminateMs: 300 });
      try {
        await solver.iterate();
        await assert.rejects(solver.outsideBelow(lazy.addressOf(lazy.root), p, [0, 13], opp), { code: 'SOLVER_WORKER_FAILED' }, label);
        assert.equal(solver.state, 'broken', label);
        assert.ok(changed > 0, `${label}: the answer was changed`);
      } finally { assert.deepEqual(await solver.close(), { confirmed: true }, label); }
    }
  }
});
