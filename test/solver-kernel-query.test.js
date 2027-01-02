// The solver kernel's query operations (#445 PR-B, B1): a stopped solve's average strategies and a decision's child
// values, read from the kernel's own storage (training/solver/kernel.js, kernel-split.js, tools/solver-workers.js),
// and the lazy tree and view the flop lab will read them through (kernel-tree.js lazyTree, kernel-view.js). Each vector
// must be cfr.js's, byte for byte (-0 is not 0), whatever the thread count, the lanes, the storage or the layer the
// decision is in; a query writes nothing and a refused one leaves the solve as it was. Nothing of the lab reads these
// yet: test/lab-turn-river-golden.test.js holds the turn and river lab to main's answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HAND_CLASSES, cardStr } from '../shared/poker-eval.js';
import { LANES, createPart, laneChoice } from '../training/solver/kernel.js';
import { bindStorage, expandTemplates, layStorage, lazyTree, prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { createLocalSolver, createSplitSolver, planSplit, queryArenaVectors, queryTableBytes, resolveAddress, sameThreadTransport, valuesQuery } from '../training/solver/kernel-split.js';
import { chipUtility } from '../training/solver/kernel-utility.js';
import { VIEW_LIMITS, createKernelView } from '../training/solver/kernel-view.js';
import { SOLUTION_LIMITS, createSolution } from '../training/solver/solution.js';
import { createWorkerSolver } from '../tools/solver-workers.js';
import { PROTOCOL, createWorkerHandler } from '../tools/solver-worker-thread.js';
import { referenceFor, spec, treeFor } from './helpers/solver-kernel-fixtures.mjs';
import { createSolver } from '../training/solver/cfr.js';
import { NODE } from '../training/solver/kernel-base.js';
import { fakeWorkers } from './helpers/fake-solver-worker.mjs';

const FLOP = spec({ street: 'flop', board: ['Ks', '9d', '4c'], pot: 5.5, stack: 5,
  ranges: [{ AA: 1, KQs: 1, T9s: 0.5, '76s': 1 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0 } });
const TURN = spec({ street: 'turn', board: ['Ks', '9d', '4c', '7h'], pot: 6, stack: 9,
  ranges: [{ AA: 1, KQs: 1, T9s: 0.5 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1, '98s': 1, JTs: 1 }], tree: { bet: [0.75], raise: [0.6], maxRaises: 1 } });
// Other ranges on the same board: a wide one against a narrow one.
const TURN_WIDE = { ...TURN, ranges: [{ AA: 1, KK: 1, '99': 1, AKs: 1, KQs: 1, KJs: 1, T9s: 1, '87s': 1, A5s: 1 }, { QQ: 1, AKs: 1 }] };

const exact = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a.buffer, a.byteOffset, a.byteLength), Buffer.from(b.buffer, b.byteOffset, b.byteLength)) === 0;
const codeOf = async (fn) => { try { await fn(); return null; } catch (error) { return error.code ?? error.message; } };

/** Every decision of the full tree beside the same one in the lazy tree, with the cards dealt down to it. */
function decisionPairs(full, lazy) {
  const pairs = [];
  (function walk(node, twin, dealt) {
    if (node.type === 'decision') {
      pairs.push({ node, twin, dealt });
      node.children.forEach((child, a) => walk(child, twin.children[a], dealt));
    } else if (node.type === 'chance') {
      node.children.forEach((child, k) => walk(child, twin.children[k], [...dealt, node.cards[k]]));
    }
  })(full, lazy, []);
  return pairs;
}

/** An opponent's reach at a decision: values over [0, 1] (0 and 1 among them), 0 for hands holding a card dealt there. */
function reachFor(kernelSpot, pl, dealt, salt) {
  const { c1, c2 } = kernelSpot.hands[1 - pl];
  const opp = new Float64Array(c1.length);
  for (let j = 0; j < opp.length; j += 1) opp[j] = ((j * 37 + salt) % 11) / 10;
  for (let j = 0; j < opp.length; j += 1) if (dealt.includes(c1[j]) || dealt.includes(c2[j])) opp[j] = 0;
  return opp;
}

const layerOf = (address) => (address.slot === -1 ? 'upper' : address.exit === -1 ? 'entry' : 'below');

/**
 * Asks `solver` (a kernel: strategies, valuesBelow) for the strategy of every decision and the values of every
 * `every`-th one, and compares each with cfr.js reading the same storage (`reference`). Returns what was covered.
 */
async function compareQueries({ kernelSpot, solver, reference, lazy, every = 1, label }) {
  const pairs = decisionPairs(reference.tree.root, lazy.root);
  const strategies = await solver.strategies(pairs.map(({ twin }) => lazy.addressOf(twin)));
  assert.equal(strategies.length, pairs.length, label);
  const covered = { decisions: pairs.length, layers: new Set(), children: new Set(), values: 0, unreached: 0, zeroSumPositiveRegret: 0 };
  pairs.forEach(({ node }, k) => {
    assert.ok(exact(strategies[k], reference.solver.averageStrategy(node)), `${label}: strategy ${k}`);
    const n = reference.solver.size[node.player];
    const actions = node.actions.length;
    if (node.sum.every((cell) => cell === 0)) covered.unreached += 1;
    for (let i = 0; i < n; i += 1) {
      let sum = 0;
      let positive = false;
      for (let a = 0; a < actions; a += 1) { sum += node.sum[a * n + i]; if (node.regret[a * n + i] > 0) positive = true; }
      if (sum === 0 && positive) covered.zeroSumPositiveRegret += 1;
    }
  });
  for (let k = 0; k < pairs.length; k += every) {
    const { node, twin, dealt } = pairs[k];
    const pl = node.player;
    const address = lazy.addressOf(twin);
    covered.layers.add(layerOf(address));
    const opp = reachFor(kernelSpot, pl, dealt, k);
    const list = await solver.valuesBelow(address, pl, opp);
    assert.equal(list.length, node.children.length, label);
    node.children.forEach((child, a) => {
      covered.children.add(child.type);
      covered.values += 1;
      assert.ok(exact(list[a], reference.solver.valuesAt(child, pl, opp, dealt)), `${label}: values ${k} child ${a} (${child.type}, ${layerOf(address)})`);
    });
  }
  return covered;
}

async function solvedWithWorkers(description, options, iterations) {
  const kernelSpot = prepareKernelSpot(description);
  const solver = await createWorkerSolver({ kernelSpot, ...options });
  for (let it = 0; it < iterations; it += 1) await solver.iterate();
  const reference = referenceFor(kernelSpot, description);
  layStorage(kernelSpot, reference.nodes, await solver.copyStorage());
  return { kernelSpot, solver, reference, lazy: lazyTree(kernelSpot) };
}

test('strategies and values are cfr.js\'s bytes with 0, 1, 2 and 3 threads, lanes chosen or forced, in every layer', { timeout: 600_000 }, async () => {
  const seen = { layers: new Set(), children: new Set(), unreached: 0, zeroSumPositiveRegret: 0 };
  for (const [name, description, iterations, every] of [['turn', TURN, 3, 1], ['turn wide', TURN_WIDE, 2, 3], ['flop', FLOP, 2, 211]]) {
    for (const threads of [0, 1, 2, 3]) {
      for (const lanes of [null, LANES]) {
        if (name !== 'turn' && lanes === LANES && threads > 1) continue;
        const label = `${name} threads ${threads} lanes ${lanes}`;
        const solved = await solvedWithWorkers(description, { threads, lanes }, iterations);
        try {
          const covered = await compareQueries({ ...solved, every, label });
          for (const layer of covered.layers) seen.layers.add(layer);
          for (const type of covered.children) seen.children.add(type);
          seen.unreached += covered.unreached;
          seen.zeroSumPositiveRegret += covered.zeroSumPositiveRegret;
          // Nothing was written: the storage is what it was.
          const again = referenceFor(solved.kernelSpot, description);
          layStorage(solved.kernelSpot, again.nodes, await solved.solver.copyStorage());
          again.nodes.forEach((node, k) => {
            assert.ok(exact(node.regret, solved.reference.nodes[k].regret) && exact(node.sum, solved.reference.nodes[k].sum), `${label}: storage ${k}`);
          });
        } finally { await solved.solver.close(); }
      }
    }
  }
  // What the comparisons went through.
  assert.deepEqual([...seen.layers].sort(), ['below', 'entry', 'upper']);
  assert.deepEqual([...seen.children].sort(), ['chance', 'decision', 'fold', 'showdown']);
  assert.ok(seen.unreached > 0, 'a decision no line reached yet');
  assert.ok(seen.zeroSumPositiveRegret > 0, 'a hand with no strategy sum and a positive regret');
});

test('with shared storage (bindStorage), the queries read the arrays cfr.js reads', () => {
  // The flop's river decisions are below an exit of an entry: their arrays are found by the ordinal of each.
  for (const [description, every] of [[TURN, 1], [FLOP, 211]]) for (const lanes of [0, null, LANES]) {
    const kernelSpot = prepareKernelSpot(description);
    const tree = treeFor(kernelSpot, description);
    const solver = createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands });
    const local = createLocalSolver({ spot: kernelSpot, lanes, binding: bindStorage(kernelSpot, tree) });
    for (let it = 0; it < 3; it += 1) local.solver.iterate();
    const lazy = lazyTree(kernelSpot);
    const pairs = decisionPairs(tree.root, lazy.root).filter((pair, k) => k % every === 0);
    if (description === FLOP) for (const layer of ['upper', 'entry', 'below']) assert.ok(pairs.some(({ twin }) => layerOf(lazy.addressOf(twin)) === layer), layer);
    const strategies = local.solver.strategies(pairs.map(({ twin }) => lazy.addressOf(twin)));
    pairs.forEach(({ node, twin, dealt }, k) => {
      assert.ok(exact(strategies[k], solver.averageStrategy(node)), `lanes ${lanes}: strategy ${k}`);
      const opp = reachFor(kernelSpot, node.player, dealt, k);
      const list = local.solver.valuesBelow(lazy.addressOf(twin), node.player, opp);
      node.children.forEach((child, a) => assert.ok(exact(list[a], solver.valuesAt(child, node.player, opp, dealt)), `lanes ${lanes}: values ${k}.${a}`));
    });
  }
});

// The bytes of the typed arrays made while a computation runs, of every kind (test/solver-kernel-workers.test.js
// madeBy): a view of a buffer that exists already makes nothing.
const TYPED = ['Float64Array', 'Float32Array', 'Int32Array', 'Uint32Array', 'Int16Array', 'Uint16Array', 'Int8Array', 'Uint8Array', 'Uint8ClampedArray'];
const { ArrayBuffer: PlainBuffer, SharedArrayBuffer: SharedBuffer } = globalThis;
// (The scorer's own: it counts the ranks of each hand it is asked in a few bytes that it lets go of at once.)
const KEPT = TYPED.filter((name) => name !== 'Int8Array');
// Typed arrays made by their constructors (from and of included) and by the methods that make one of their own kind
// (slice, map, filter: they read `constructor`), and buffers made by themselves.
function counting(kinds = TYPED) {
  const own = kinds.map((name) => [name, globalThis[name]]);
  const buffers = kinds.length > 1 ? [['ArrayBuffer', PlainBuffer], ['SharedArrayBuffer', SharedBuffer]] : [];
  let bytes = 0;
  for (const [name, kind] of own) {
    const counted = new Proxy(kind, { construct(target, args) {
      const array = new target(...args);
      if (!(args[0] instanceof PlainBuffer || args[0] instanceof SharedBuffer)) bytes += array.byteLength;
      return array;
    } });
    globalThis[name] = counted;
    kind.prototype.constructor = counted;
  }
  for (const [name, kind] of buffers) {
    globalThis[name] = new Proxy(kind, { construct(target, args) { const buffer = new target(...args); bytes += buffer.byteLength; return buffer; } });
  }
  return { bytes: () => bytes, restore: () => {
    for (const [name, kind] of own) { globalThis[name] = kind; kind.prototype.constructor = kind; }
    for (const [name, kind] of buffers) globalThis[name] = kind;
  } };
}
function typedMade(run, kinds = TYPED) {
  const count = counting(kinds);
  try { run(); } finally { count.restore(); }
  return count.bytes();
}
async function typedMadeAsync(run) {
  const count = counting();
  try { await run(); } finally { count.restore(); }
  return count.bytes();
}

test('a query that starts inside a block walks the query arena: what it makes is counted to the byte, once, at no traversal\'s depth', () => {
  // Its turns come to the same river at two depths: after a bet and a call, and after a check, a bet and a call
  // (test/solver-kernel-workers.test.js). The river blocks of a shard (lanes forced) are met at both. And a river spot,
  // whose root is the upper part's block.
  const twice = { ...FLOP, pot: 10, stack: 80, ranges: [{ KK: 1, AQs: 1 }, { 99: 1, JTs: 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0, allInMaxSpr: 3 } };
  const river = spec({ street: 'river', board: ['Ks', '9d', '4c', '7h', '2s'], pot: 6, stack: 20,
    ranges: [{ AA: 1, KQs: 1 }, { QQ: 1, '98s': 1 }], tree: { bet: [0.5, 1], raise: [0.6], maxRaises: 2 } });
  for (const [name, description, role] of [['flop shard', twice, 'shard'], ['river upper', river, 'upper']]) {
    const kernelSpot = prepareKernelSpot(description);
    const { templates, root } = kernelSpot.templateSet;
    const utility = chipUtility(kernelSpot);
    const { slots, entries: [entries] } = planSplit(kernelSpot, { threads: 0 });
    const part = createPart({ spot: kernelSpot, utility, lanes: LANES, role, entries: role === 'shard' ? entries : [] });
    const n = kernelSpot.hands.map(({ c1 }) => c1.length);
    const maxN = Math.max(...n);
    // A traversal of each player in each mode first: the levels it makes stay.
    part.begin(0);
    const inputs = [0, 1].map((pl) => ({ reach: new Float64Array(slots * n[1 - pl]), outs: new Float64Array(entries.length * n[pl]), sums: new Float64Array(slots * n[pl]) }));
    const traverse = () => {
      for (const mode of [0, 1, 2]) {
        for (const pl of [0, 1]) {
          if (role === 'shard') part.evaluate(pl, mode, inputs[pl].reach, inputs[pl].outs);
          else part.bottomUp(pl, mode, inputs[pl].sums);
        }
      }
    };
    traverse();
    assert.equal(typedMade(traverse), 0, `${name}: a second traversal makes nothing`);
    // Every decision of the blocks: in a shard, those below every exit of two entries for two cards each, so the same
    // river template is met at both of its depths.
    const addresses = [];
    if (role === 'shard') {
      for (let entry = 0; entry < 2; entry += 1) {
        const T = templates[templates[root].exitTemplate[entries[entry].slot]];
        for (let exit = 0; exit < T.exits; exit += 1) {
          const child = templates[T.exitTemplate[exit]];
          for (let next = 0; next < 2; next += 1) {
            for (let node = 0; node < child.size; node += 1) if (child.kind[node] === NODE.DECISION) addresses.push({ entry, exit, next, node });
          }
        }
      }
      // The same river template below two exits of the same turn template, at different depths.
      const T = templates[templates[root].exitTemplate[entries[0].slot]];
      assert.ok(T.exits > new Set(T.exitTemplate).size, `${name}: a river template below two exits`);
    } else {
      const T = templates[root];
      for (let node = 0; node < T.size; node += 1) if (T.kind[node] === NODE.DECISION) addresses.push({ entry: -1, exit: -1, next: -1, node });
    }
    const templateOf = (address) => (role === 'shard'
      ? templates[templates[templates[root].exitTemplate[entries[address.entry].slot]].exitTemplate[address.exit]] : templates[root]);
    const opps = [0, 1].map((pl) => new Float64Array(n[1 - pl]).fill(0.5));
    const none = new Float64Array(0);
    // The bytes of the results (made for each query and handed out) are left out of what the queries made.
    const ask = () => {
      let results = 0;
      for (const address of addresses) {
        const pl = templateOf(address).player[address.node];
        const outs = role === 'shard' ? part.valuesFrom(address, pl, opps[pl]) : part.bottomUpFrom(address, pl, opps[pl], none);
        results += outs.reduce((sum, out) => sum + out.byteLength, 0);
      }
      return results;
    };
    let results = 0;
    const first = typedMade(() => { results = ask(); });
    const choice = laneChoice(templates, LANES, false);
    const arena = queryArenaVectors(kernelSpot, choice, role === 'shard');
    assert.ok(arena > 0, `${name}: the blocks have levels below their roots`);
    assert.equal(first - results, arena * maxN * 8 + queryTableBytes(kernelSpot), `${name}: what the queries made is the arena and the part's tables`);
    let again = 0;
    const second = typedMade(() => { again = ask(); });
    assert.equal(second - again, 0, `${name}: asked again, nothing more`);
    assert.equal(typedMade(traverse), 0, `${name}: and a traversal after them makes nothing either`);
  }
});

test('a river spot is asked for values without a top-down pass: the queries make the arena and nothing more, here and in a whole worker', async () => {
  // The root is the upper part's block and there is no exit: a traversal never walks collect, so a query must not either.
  const description = spec({ street: 'river', board: ['Ks', '9d', '4c', '7h', '2s'], pot: 6, stack: 20,
    ranges: [{ AA: 1, KQs: 1 }, { QQ: 1, '98s': 1 }], tree: { bet: [0.5, 1], raise: [0.6], maxRaises: 2 } });
  const kernelSpot = prepareKernelSpot(description);
  const { templates, root } = kernelSpot.templateSet;
  assert.equal(templates[root].exits, 0);
  const arena = queryArenaVectors(kernelSpot, laneChoice(templates, LANES, false), false);
  assert.ok(arena > 0);
  const maxN = Math.max(...kernelSpot.hands.map(({ c1 }) => c1.length));
  const lazy = lazyTree(kernelSpot);
  const pairs = decisionPairs(treeFor(kernelSpot, description).root, lazy.root);
  const asks = pairs.map(({ node, twin, dealt }, k) => ({ address: lazy.addressOf(twin), pl: node.player, opp: reachFor(kernelSpot, node.player, dealt, k) }));
  const solvers = [
    ['this thread', async () => createLocalSolver({ spot: kernelSpot, lanes: LANES }).solver],
    ['a whole worker', () => createWorkerSolver({ kernelSpot, threads: 1, lanes: LANES, createWorker: fakeWorkers().createWorker, terminateMs: 300 })],
  ];
  for (const [name, make] of solvers) {
    const solver = await make();
    try {
      await solver.iterate();
      await solver.iterate();
      // What stays made is what the first round makes and the second does not: the same results and copies both times.
      const round = () => typedMadeAsync(async () => { for (const { address, pl, opp } of asks) await solver.valuesBelow(address, pl, opp); });
      const first = await round();
      const second = await round();
      // Only the upper part is asked (the spot has no entry): its arena and its tables.
      assert.equal(first - second, arena * maxN * 8 + queryTableBytes(kernelSpot), `${name}: what the queries keep is the arena and the tables`);
      assert.equal(await round(), second, `${name}: and no more`);
    } finally { await solver.close?.(); }
  }
});

test('with no lanes, a query below an exit walks at the depth a traversal meets it: it keeps nothing, here and in a whole worker', async () => {
  // No template is a block, so there is no arena: every query walks the levels a traversal made at the decision's own
  // depth (an entry's at 1; the river below a turn exit one past the exit). The river's first decision has more actions
  // than the turn's decisions just below its root (it can bet; they face a bet with no raise left), so a query walked
  // too shallow asks a level for more vectors than the traversal made there.
  const description = { ...FLOP, pot: 10, stack: 80, ranges: [{ KK: 1, AQs: 1 }, { 99: 1, JTs: 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0, allInMaxSpr: 3 } };
  const kernelSpot = prepareKernelSpot(description);
  assert.deepEqual(laneChoice(kernelSpot.templateSet.templates, 0, false).filter(Boolean), [], 'no block');
  const lazy = lazyTree(kernelSpot);
  // The root's decisions and, below each of its exits (a turn template of its own: the pot differs), one turn card's: its
  // decisions and those of one river card below each of its exits.
  const all = decisionPairs(treeFor(kernelSpot, description).root, lazy.root).map((pair) => ({ ...pair, address: lazy.addressOf(pair.twin) }));
  const card = new Map();
  for (const { address } of all) if (address.slot >= 0 && !card.has(address.slot)) card.set(address.slot, address.deal);
  assert.ok(card.size > 1, 'the root has several exits');
  const pairs = all.filter(({ address }) => address.slot === -1
    || (address.deal === card.get(address.slot) && (address.exit === -1 || address.next === 0)));
  assert.ok(pairs.some(({ address }) => address.exit >= 0), 'decisions below an exit are asked');
  const asks = pairs.map(({ node, address, dealt }, k) => ({ address, pl: node.player, opp: reachFor(kernelSpot, node.player, dealt, k) }));
  const solvers = [
    ['this thread', async () => createLocalSolver({ spot: kernelSpot, lanes: 0 }).solver],
    ['a whole worker', () => createWorkerSolver({ kernelSpot, threads: 1, lanes: 0, createWorker: fakeWorkers().createWorker, terminateMs: 300 })],
  ];
  for (const [name, make] of solvers) {
    const solver = await make();
    try {
      await solver.iterate();
      await solver.iterate();
      const round = () => typedMadeAsync(async () => { for (const { address, pl, opp } of asks) await solver.valuesBelow(address, pl, opp); });
      const first = await round();
      const second = await round();
      // Both parts are asked (the root's decisions and the entries'): each keeps its tables, and nothing else. With no
      // block there is no arena, so neither keeps the deepest-depth table (one integer a template).
      const tables = queryTableBytes(kernelSpot) - 4 * kernelSpot.templateSet.templates.length;
      assert.equal(first - second, 2 * tables, `${name}: the first round keeps the two parts' tables and nothing more`);
      assert.equal(await round(), second, `${name}: and no more`);
    } finally { await solver.close?.(); }
  }
});

const RIVER = spec({ street: 'river', board: ['Ks', '9d', '4c', '7h', '2s'], pot: 6, stack: 20,
  ranges: [{ AA: 1, KQs: 1 }, { QQ: 1, '98s': 1 }], tree: { bet: [0.5, 1], raise: [0.6], maxRaises: 2 } });
const TWICE = { ...FLOP, pot: 10, stack: 80, ranges: [{ KK: 1, AQs: 1 }, { 99: 1, JTs: 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0, allInMaxSpr: 3 } };

test('every query operation of a part, asked of it directly for each decision, keeps the counted arena and tables and nothing more, whatever the lanes', () => {
  // A river spot (an upper part with no exit: a traversal never walks collect there), a turn and a flop (an upper part
  // with exits, and a shard below them), with lanes off, chosen and forced. Each part is warmed by a traversal of each
  // player in each mode, as a solve's are; then each operation a query asks of it, for each of its decisions (every
  // seventh in the flop), twice.
  for (const [name, description, every] of [['river', RIVER, 1], ['turn', TURN, 1], ['flop', TWICE, 7]]) {
    const kernelSpot = prepareKernelSpot(description);
    const { templates } = kernelSpot.templateSet;
    const utility = chipUtility(kernelSpot);
    const plan = planSplit(kernelSpot, { threads: 0 });
    const { slots, entries: [entries] } = plan;
    const n = kernelSpot.hands.map(({ c1 }) => c1.length);
    const maxN = Math.max(...n);
    const lazy = lazyTree(kernelSpot);
    const found = decisionPairs(treeFor(kernelSpot, description).root, lazy.root).filter((pair, k) => k % every === 0)
      .map(({ twin }, k) => ({ ...resolveAddress(kernelSpot, plan, lazy.addressOf(twin)), k }));
    for (const lanes of [0, null, LANES]) {
      for (const role of slots > 0 ? ['upper', 'shard'] : ['upper']) {
        const label = `${name}, lanes ${lanes}, ${role}`;
        const part = createPart({ spot: kernelSpot, utility, lanes, role, entries: role === 'shard' ? entries : [] });
        const mine = found.filter(({ holder }) => (role === 'upper') === (holder === -1));
        assert.ok(mine.length > 0, label);
        const io = [0, 1].map((pl) => ({ reach: new Float64Array(slots * n[1 - pl]), outs: new Float64Array(entries.length * n[pl]), sums: new Float64Array(slots * n[pl]) }));
        part.begin(0);
        const traverse = () => {
          for (const mode of [0, 1, 2]) {
            for (const pl of [0, 1]) {
              if (role === 'shard') part.evaluate(pl, mode, io[pl].reach, io[pl].outs);
              else {
                if (slots > 0) part.topDown(pl, mode, io[pl].reach);
                part.bottomUp(pl, mode, io[pl].sums);
              }
            }
          }
        };
        traverse();
        assert.equal(typedMade(traverse), 0, `${label}: a second traversal makes nothing`);
        const opps = mine.map(({ player, cards, k }) => reachFor(kernelSpot, player, cards, k));
        // The bytes of the results (made for each query and handed out) are left out of what the queries made.
        const ask = () => {
          let results = 0;
          mine.forEach(({ part: address, player: pl }, x) => {
            const made = [part.averageAt(address)];
            if (role === 'shard') made.push(...part.valuesFrom(address, pl, opps[x]));
            else {
              part.topDownFrom(address, pl, opps[x], io[pl].reach);
              made.push(...part.bottomUpFrom(address, pl, opps[x], io[pl].sums));
            }
            results += made.reduce((sum, out) => sum + out.byteLength, 0);
          });
          return results;
        };
        let results = 0;
        const first = typedMade(() => { results = ask(); });
        const arena = queryArenaVectors(kernelSpot, laneChoice(templates, lanes, false), role === 'shard');
        // The depth and exit tables, and the table of deepest levels only in a part with a block (its arena's base).
        const tables = queryTableBytes(kernelSpot) - (part.lanes.blocks > 0 ? 0 : 4 * templates.length);
        assert.equal(first - results, arena * maxN * 8 + tables, `${label}: what the queries made is the arena and the tables`);
        let again = 0;
        const second = typedMade(() => { again = ask(); });
        assert.equal(second - again, 0, `${label}: asked again, nothing more`);
        assert.equal(typedMade(traverse), 0, `${label}: and a traversal after them makes nothing`);
      }
    }
  }
});

test('a query of a hand outside the ranges (#542) keeps no more than the counted arena and tables, and makes no vector twice', () => {
  // The walk of one hand reads its reaches below a block's root from the query arena and the root's from the block arena,
  // the showdown signs sit in a scratch a walk does not use, and a shard writes its entries' values into the front of a
  // traversal's child values. So a part keeps nothing an estimate does not count. (The scorer's bytes
  // are not counted, and after the first time only vectors are.)
  for (const [name, description, every] of [['river', RIVER, 1], ['turn', TURN, 1], ['flop', TWICE, 7]]) {
    const kernelSpot = prepareKernelSpot(description);
    const { templates } = kernelSpot.templateSet;
    const utility = chipUtility(kernelSpot);
    const plan = planSplit(kernelSpot, { threads: 0 });
    const { slots, entries: [entries] } = plan;
    const n = kernelSpot.hands.map(({ c1 }) => c1.length);
    const maxN = Math.max(...n);
    const lazy = lazyTree(kernelSpot);
    const found = decisionPairs(treeFor(kernelSpot, description).root, lazy.root).filter((pair, k) => k % every === 0)
      .map(({ twin, dealt }, k) => ({ ...resolveAddress(kernelSpot, plan, lazy.addressOf(twin)), dealt, k }));
    for (const lanes of [0, null, LANES]) {
      for (const role of slots > 0 ? ['upper', 'shard'] : ['upper']) {
        const label = `${name}, lanes ${lanes}, ${role}`;
        const part = createPart({ spot: kernelSpot, utility, lanes, role, entries: role === 'shard' ? entries : [] });
        const mine = found.filter(({ holder }) => (role === 'upper') === (holder === -1));
        const io = [0, 1].map((pl) => ({ reach: new Float64Array(slots * n[1 - pl]), outs: new Float64Array(entries.length * n[pl]), sums: new Float64Array(slots * n[pl]) }));
        part.begin(0);
        const traverse = () => {
          for (const mode of [0, 1, 2]) {
            for (const pl of [0, 1]) {
              if (role === 'shard') part.evaluate(pl, mode, io[pl].reach, io[pl].outs);
              else {
                if (slots > 0) part.topDown(pl, mode, io[pl].reach);
                part.bottomUp(pl, mode, io[pl].sums);
              }
            }
          }
        };
        traverse();
        const held = [0, 1].map((pl) => new Float64Array(slots));
        const hands = mine.map(({ player, cards }) => {
          const out = [...kernelSpot.board, ...cards];
          const free = [];
          for (let card = 0; card < 52 && free.length < 2; card += 1) if (!out.includes(card)) free.push(card);
          return { pl: player, mine: free };
        });
        const opps = mine.map(({ player, cards, k }) => reachFor(kernelSpot, player, cards, k));
        const wanted = Array.from({ length: slots }, (_, slot) => slot);
        const ask = () => {
          let results = 0;
          mine.forEach(({ part: address }, x) => {
            const { pl, mine: cards } = hands[x];
            const made = [];
            if (role === 'shard') made.push(part.outsideFrom(address, pl, cards, opps[x]));
            else {
              if (slots > 0) part.topDownFrom(address, pl, opps[x], io[pl].reach);
              made.push(part.outsideUpFrom(address, pl, cards, opps[x], held[pl]));
            }
            results += made.reduce((sum, out) => sum + out.byteLength, 0);
          });
          if (role === 'shard') for (const pl of [0, 1]) part.outsideEvaluate(pl, [hands[0].mine[0], hands[0].mine[1]], io[pl].reach, wanted, io[pl].outs);
          return results;
        };
        let results = 0;
        const first = typedMade(() => { results = ask(); }, KEPT);
        const arena = queryArenaVectors(kernelSpot, laneChoice(templates, lanes, false), role === 'shard');
        assert.ok(first - results <= arena * maxN * 8 + queryTableBytes(kernelSpot), `${label}: ${first - results} bytes made`);
        let again = 0;
        const second = typedMade(() => { again = ask(); }, ['Float64Array']);
        assert.equal(second - again, 0, `${label}: asked again, nothing more`);
        assert.equal(typedMade(traverse, ['Float64Array']), 0, `${label}: and a traversal after them makes nothing`);
      }
    }
  }
});

test('a reach of the wrong kind or length is refused before anything is made: by a part, a public query, a worker and the view', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const utility = chipUtility(kernelSpot);
  const plan = planSplit(kernelSpot, { threads: 0 });
  const lazy = lazyTree(kernelSpot);
  const reference = referenceFor(kernelSpot, TURN);
  for (let it = 0; it < 2; it += 1) reference.solver.iterate();
  const pairs = decisionPairs(reference.tree.root, lazy.root);
  const at = (layer) => {
    const pair = pairs.find(({ twin }) => layerOf(lazy.addressOf(twin)) === layer);
    return { ...pair, address: lazy.addressOf(pair.twin), found: resolveAddress(kernelSpot, plan, lazy.addressOf(pair.twin)) };
  };
  const upper = at('upper');
  const entry = at('entry');
  const wrong = (pl) => {
    const m = kernelSpot.hands[1 - pl].c1.length;
    return [
      ['a vector far too long', new Float64Array(1 << 18)],
      ['a vector one too long', new Float64Array(m + 1)],
      ['a list of the right length', Array.from({ length: m }, () => 0.5)],
      ['a Float32Array of the right length', new Float32Array(m)],
    ];
  };
  const refusedSync = (run) => { let code = null; const bytes = typedMade(() => { try { run(); } catch (error) { code = error.code; } }); return { code, bytes }; };
  const refused = async (run) => { let code = null; const bytes = await typedMadeAsync(async () => { code = await codeOf(run); }); return { code, bytes }; };

  // The parts, asked directly: fresh (a part's first query makes the tables it keeps, so a refused one before it must
  // make none) and once a query was answered.
  const n = kernelSpot.hands.map(({ c1 }) => c1.length);
  const out = [0, 1].map((pl) => ({ reach: new Float64Array(plan.slots * n[1 - pl]), sums: new Float64Array(plan.slots * n[pl]) }));
  for (const warm of [false, true]) {
    const parts = { upper: createPart({ spot: kernelSpot, utility, role: 'upper' }), shard: createPart({ spot: kernelSpot, utility, role: 'shard', entries: plan.entries[0] }) };
    const state = warm ? 'answered before' : 'fresh';
    {
      const pl = upper.node.player;
      const good = reachFor(kernelSpot, pl, upper.dealt, 1);
      if (warm) {
        parts.upper.topDownFrom(upper.found.part, pl, good, out[pl].reach);
        parts.upper.bottomUpFrom(upper.found.part, pl, good, out[pl].sums);
      }
      // A player that is neither, and one given as text (its opponent's hands are those of the reach): refused too.
      for (const [name, opp, q] of [...wrong(pl).map(([what, bad]) => [what, bad, pl]), ['no player', good, 2], ['a player given as text', good, String(pl)]]) {
        for (const [op, run] of [['topDownFrom', () => parts.upper.topDownFrom(upper.found.part, q, opp, out[pl].reach)],
          ['bottomUpFrom', () => parts.upper.bottomUpFrom(upper.found.part, q, opp, out[pl].sums)]]) {
          assert.deepEqual(refusedSync(run), { code: 'SOLVER_SPEC_INVALID', bytes: 0 }, `${state}, upper ${op}: ${name}`);
        }
      }
    }
    {
      const pl = entry.node.player;
      const good = reachFor(kernelSpot, pl, entry.dealt, 1);
      if (warm) parts.shard.valuesFrom(entry.found.part, pl, good);
      for (const [name, opp, q] of [...wrong(pl).map(([what, bad]) => [what, bad, pl]), ['no player', good, 2], ['a player given as text', good, String(pl)]]) {
        assert.deepEqual(refusedSync(() => parts.shard.valuesFrom(entry.found.part, q, opp)), { code: 'SOLVER_SPEC_INVALID', bytes: 0 }, `${state}, shard valuesFrom: ${name}`);
      }
    }
  }
  // A public query: refused before a worker is asked anything, and the solve answers on.
  for (const threads of [0, 1, 2]) {
    const fakes = fakeWorkers();
    const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, terminateMs: 300 });
    try {
      await solver.iterate();
      for (const { node, address } of [upper, entry]) {
        for (const [name, opp] of wrong(node.player)) {
          const posted = fakes.created.map((worker) => worker.received.length);
          assert.deepEqual(await refused(() => solver.valuesBelow(address, node.player, opp)), { code: 'SOLVER_SPEC_INVALID', bytes: 0 }, `threads ${threads}: ${name}`);
          assert.deepEqual(fakes.created.map((worker) => worker.received.length), posted, `threads ${threads}: ${name}: no worker was asked`);
        }
      }
      assert.equal(await solver.iterate(), 2, `threads ${threads}: it iterates on`);
    } finally { assert.deepEqual(await solver.close(), { confirmed: true }); }
  }
  // A worker sent such a reach (as a faulty coordinator would): refused before anything is made.
  for (const role of ['shard', 'whole']) {
    const answers = [];
    const handle = createWorkerHandler(role, (message) => answers.push(message));
    let seq = 0;
    const say = (message) => { answers.length = 0; seq += 1; handle({ protocol: PROTOCOL, seq, ...message }); return answers[0]; };
    say(role === 'shard' ? { type: 'init', spot: kernelSpot, utility, entries: plan.entries[0] } : { type: 'init', spot: kernelSpot, utility });
    if (role === 'whole') say({ type: 'iterate' });
    const address = role === 'shard' ? entry.found.part : entry.address;
    const pl = entry.node.player;
    assert.equal(say({ type: 'values', address, pl, opp: reachFor(kernelSpot, pl, entry.dealt, 1) }).type, 'values', role);
    for (const [name, opp] of wrong(pl)) {
      let answer = null;
      const bytes = typedMade(() => { answer = say({ type: 'values', address, pl, opp }); });
      assert.deepEqual([answer.type, answer.code, bytes], ['error', 'SOLVER_SPEC_INVALID', 0], `${role} worker: ${name}`);
    }
  }
  // The view: the answer ends on it, whatever the computation does with the error, and nothing is copied or fetched.
  const byKey = new Map(pairs.map(({ node, twin, dealt }) => [JSON.stringify(lazy.addressOf(twin)), { node, dealt }]));
  const kernel = fakeKernel(reference, lazy, (address) => byKey.get(JSON.stringify(address)));
  for (const { node, twin } of [upper, entry]) {
    for (const [name, opp] of wrong(node.player)) {
      const { view, answer } = createKernelView({ lazy, kernel, spot: kernelSpot });
      const asked = kernel.asked.values.length;
      const run = () => answer(() => { try { view.valuesAt(twin.children[0], node.player, opp); } catch { /* the computation goes on */ } return null; });
      assert.deepEqual(await refused(run), { code: 'SOLVER_INTERNAL', bytes: 0 }, `the view: ${name}`);
      assert.equal(kernel.asked.values.length, asked, `the view: ${name}: nothing was fetched`);
    }
  }
});

test('a worker\'s malformed query answer breaks the solve with SOLVER_WORKER_FAILED, and nothing is answered', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const lazy = lazyTree(kernelSpot);
  const reference = referenceFor(kernelSpot, TURN);
  const pairs = decisionPairs(reference.tree.root, lazy.root);
  // A decision a worker holds with either plan (a whole worker holds them all; with shards, those below the root's exits).
  const held = pairs.find(({ twin }) => lazy.addressOf(twin).slot >= 0);
  const addresses = pairs.map(({ twin }) => lazy.addressOf(twin));
  const pl = held.node.player;
  const opp = reachFor(kernelSpot, pl, held.dealt, 1);
  const limit = 2 * (kernelSpot.pot + 2 * kernelSpot.stack) * kernelSpot.hands[1 - pl].c1.length;
  const ask = {
    strategies: (solver) => solver.strategies(addresses),
    values: (solver) => solver.valuesBelow(lazy.addressOf(held.twin), pl, opp),
    // A shard worker's child vectors: kept as the next request's spare.
    outs: (solver) => solver.iterate(),
  };
  // The same values in a larger buffer (from `offset`): an answer is kept as it came, and would keep that buffer.
  const within = (vector, offset) => { const large = new Float64Array(offset + vector.length + (1 << 16)); large.set(vector, offset); return large.subarray(offset, offset + vector.length); };
  // [the answer it changes, what it does, taken]
  const cases = [
    ['strategies', 'one strategy short', (m) => { m.buffers.pop(); }, false],
    ['strategies', 'a strategy one value short', (m) => { m.buffers[0] = m.buffers[0].slice(1); }, false],
    ['strategies', 'a Float32Array', (m) => { m.buffers[0] = Float32Array.from(m.buffers[0]); }, false],
    ['strategies', 'no list', (m) => { m.buffers = null; }, false],
    ['strategies', 'NaN', (m) => { m.buffers[0][0] = NaN; }, false],
    ['strategies', 'past 1', (m) => { m.buffers[0][0] = 1 + Number.EPSILON; }, false],
    ['strategies', 'below 0', (m) => { m.buffers[0][0] = -Number.MIN_VALUE; }, false],
    ['strategies', '1 and 0 (the range is inclusive)', (m) => { m.buffers[0][0] = 1; m.buffers[0][1] = 0; }, true],
    ['values', 'one child short', (m) => { m.buffers.pop(); }, false],
    ['values', 'a vector one value short', (m) => { m.buffers[0] = m.buffers[0].slice(1); }, false],
    ['values', 'a Float32Array of the same length', (m) => { m.buffers[0] = Float32Array.from(m.buffers[0]); }, false],
    ['values', 'NaN', (m) => { m.buffers[0][0] = NaN; }, false],
    ['values', 'Infinity', (m) => { m.buffers[0][0] = -Infinity; }, false],
    ['values', 'past the range', (m) => { m.buffers[0][0] = limit * (1 + Number.EPSILON); }, false],
    ['values', 'at the end of the range', (m) => { m.buffers[0][0] = -limit; }, true],
    ['strategies', 'the start of a larger buffer', (m) => { m.buffers[0] = within(m.buffers[0], 0); }, false],
    ['strategies', 'a view inside a larger buffer', (m) => { m.buffers[0] = within(m.buffers[0], 3); }, false],
    ['values', 'the start of a larger buffer', (m) => { m.buffers[0] = within(m.buffers[0], 0); }, false],
    ['values', 'a view inside a larger buffer', (m) => { m.buffers[0] = within(m.buffers[0], 3); }, false],
    ['outs', 'the start of a larger buffer', (m) => { m.buffer = within(m.buffer, 0); }, false],
    ['outs', 'a view inside a larger buffer', (m) => { m.buffer = within(m.buffer, 3); }, false],
    // Two answers in one buffer, each of the right shape: the second decision's strategy is the first's.
    ['strategies', 'two strategies in one buffer', (m) => {
      const k = m.buffers.findIndex((vector, x) => x > 0 && vector.length === m.buffers[0].length);
      assert.ok(k > 0, 'two strategies of one shape');
      m.buffers[k] = m.buffers[0];
    }, false],
    ['values', 'two children in one buffer', (m) => { m.buffers[1] = m.buffers[0]; }, false],
  ];
  for (const threads of [1, 2]) {
    for (const [type, name, change, taken] of cases) {
      if (type === 'outs' && threads === 1) continue; // a whole worker answers no child vectors
      const label = `threads ${threads}, ${type}: ${name}`;
      let armed = false;
      let changed = 0;
      const fakes = fakeWorkers({ tamper: ({ message }) => {
        if (armed && message.type === type) { change(message); changed += 1; }
        return message;
      } });
      const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, terminateMs: 300 });
      try {
        await solver.iterate();
        armed = true;
        if (taken) {
          await ask[type](solver);
          assert.equal(await solver.iterate(), 2, label);
        } else {
          await assert.rejects(ask[type](solver), { code: 'SOLVER_WORKER_FAILED' }, label);
          assert.equal(solver.state, 'broken', label);
          await assert.rejects(solver.iterate(), { code: 'SOLVER_WORKER_FAILED' }, label);
          await assert.rejects(ask.strategies(solver), { code: 'SOLVER_WORKER_FAILED' }, label);
        }
        assert.ok(changed > 0, `${label}: the answer was changed`);
      } finally { assert.deepEqual(await solver.close(), { confirmed: true }, label); }
    }
  }
});

test('the order keeps no answer a transport gives on a larger buffer than its own: a strategy or the values of an entry', () => {
  // kernel-split.js checks what a transport gives it, whoever the transport is (tools/solver-workers.js checks its workers
  // as well, above): here a transport of this thread whose answers are moved into larger buffers.
  const kernelSpot = prepareKernelSpot(TURN);
  const utility = chipUtility(kernelSpot);
  const plan = planSplit(kernelSpot, { threads: 0 });
  const lazy = lazyTree(kernelSpot);
  const reference = referenceFor(kernelSpot, TURN);
  const pairs = decisionPairs(reference.tree.root, lazy.root);
  const held = pairs.find(({ twin }) => layerOf(lazy.addressOf(twin)) === 'entry');
  const pl = held.node.player;
  // Another decision of the same holder and shape: a strategy answer for both can put them in one buffer.
  const other = pairs.find(({ node, twin }) => twin !== held.twin && layerOf(lazy.addressOf(twin)) === 'entry' && node.player === pl && node.actions.length === held.node.actions.length);
  assert.ok(other);
  const opp = reachFor(kernelSpot, pl, held.dealt, 1);
  const within = (vector, offset) => { const large = new Float64Array(offset + vector.length + (1 << 16)); large.set(vector, offset); return large.subarray(offset, offset + vector.length); };
  for (const kind of ['strategies', 'values']) {
    for (const offset of [null, 0, 3, 'shared']) {
      const label = `${kind}, ${offset === null ? 'as made' : offset === 'shared' ? 'two in one buffer' : `moved to ${offset}`}`;
      const inner = sameThreadTransport({ spot: kernelSpot, plan, utility });
      const move = (list) => (offset === null ? list : offset === 'shared' ? [list[0], list[0], ...list.slice(2)] : [within(list[0], offset), ...list.slice(1)]);
      const transport = { ...inner,
        strategies: (request) => inner.strategies(request).map((list) => (kind === 'strategies' ? move(list) : list)),
        values: (request) => (kind === 'values' ? move(inner.values(request)) : inner.values(request)) };
      const split = createSplitSolver({ spot: kernelSpot, plan, upper: createPart({ spot: kernelSpot, utility, role: 'upper' }), transport, utility });
      split.iterate();
      const run = () => (kind === 'strategies' ? split.strategies([held, other].map(({ twin }) => lazy.addressOf(twin))) : split.valuesBelow(lazy.addressOf(held.twin), pl, opp));
      if (offset === null) { assert.ok(run().length > 0, label); continue; }
      assert.throws(run, { code: 'SOLVER_INTERNAL' }, label);
    }
  }
});

test('a list of no decision, of one, and of the same one twice is answered: a repeated decision has a vector of its own each time', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const lazy = lazyTree(kernelSpot);
  const pairs = decisionPairs(referenceFor(kernelSpot, TURN).tree.root, lazy.root);
  const addresses = ['upper', 'entry'].map((layer) => lazy.addressOf(pairs.find(({ twin }) => layerOf(lazy.addressOf(twin)) === layer).twin));
  for (const threads of [0, 1, 2, 3]) {
    const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakeWorkers().createWorker, terminateMs: 300 });
    try {
      await solver.iterate();
      assert.deepEqual(await solver.strategies([]), [], `threads ${threads}: none`);
      const alone = [];
      for (const address of addresses) {
        const got = await solver.strategies([address]);
        assert.equal(got.length, 1, `threads ${threads}: one`);
        alone.push(got[0]);
      }
      const [upper, entry] = addresses;
      const got = await solver.strategies([upper, entry, entry, upper]);
      [0, 1, 1, 0].forEach((k, at) => assert.ok(exact(got[at], alone[k]), `threads ${threads}: ${at}`));
      assert.equal(new Set(got.map((vector) => vector.buffer)).size, got.length, `threads ${threads}: each its own`);
      assert.equal(await solver.iterate(), 2, `threads ${threads}: the solve goes on`);
    } finally { await solver.close(); }
  }
});

test('a worker that ends during a query, or a close, refuses it: nothing is answered, the iteration stays, every worker is ended', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const lazy = lazyTree(kernelSpot);
  const reference = referenceFor(kernelSpot, TURN);
  const pairs = decisionPairs(reference.tree.root, lazy.root);
  const addresses = pairs.map(({ twin }) => lazy.addressOf(twin));
  const held = pairs.find(({ twin }) => lazy.addressOf(twin).slot >= 0);
  const ask = {
    strategies: (solver) => solver.strategies(addresses),
    values: (solver) => solver.valuesBelow(lazy.addressOf(held.twin), held.node.player, reachFor(kernelSpot, held.node.player, held.dealt, 1)),
    // The root's values: with shards, every shard worker evaluates the slots below it.
    'upper values': (solver) => solver.valuesBelow(lazy.addressOf(lazy.root), reference.tree.root.player, reachFor(kernelSpot, reference.tree.root.player, [], 1)),
  };
  for (const threads of [1, 2]) {
    for (const type of ['strategies', 'values', 'upper values']) {
      for (const end of ['exit', 'close']) {
        const label = `threads ${threads}, ${type}, ${end}`;
        // What a worker answers to that query, and how many workers answer it: the last to answer ends (or the solve is
        // closed) in place of its answer, once the others' answers have reached the coordinator.
        const answer = type === 'upper values' && threads === 2 ? 'outs' : type === 'upper values' ? 'values' : type;
        const last = type === 'values' ? 1 : threads;
        let armed = false;
        let formed = 0;
        let delivered = 0;
        let ending = null;
        let solver = null;
        let closing = null;
        const release = () => { if (ending && delivered === last - 1) { const run = ending; ending = null; setImmediate(run); } };
        const fakes = fakeWorkers({ tamper: ({ worker, message }) => {
          if (!armed || message.type !== answer) return message;
          formed += 1;
          if (formed !== last) return message;
          ending = () => { if (end === 'exit') worker.exit(1); else closing = solver.close(); };
          release();
          return null;
        } });
        solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, terminateMs: 300 });
        // Listening after the coordinator: an answer counted here has been handed to it.
        for (const worker of fakes.created) worker.on('message', (message) => { if (armed && message.type === answer) { delivered += 1; release(); } });
        try {
          await solver.iterate();
          armed = true;
          const code = await codeOf(() => ask[type](solver));
          assert.equal(code, end === 'exit' ? 'SOLVER_WORKER_FAILED' : 'SOLVER_CLOSED', label);
          assert.deepEqual([formed, delivered], [last, last - 1], `${label}: the others' answers had reached the coordinator`);
          assert.equal(solver.iteration, 1, `${label}: the iteration stays`);
          assert.notEqual(await codeOf(() => solver.iterate()), null, `${label}: nothing more is done`);
        } finally {
          assert.deepEqual(await (closing ?? solver.close()), { confirmed: true }, label);
          assert.ok(fakes.created.every((worker) => worker.exited), `${label}: every worker ended`);
        }
      }
    }
  }
});

test('an address is read once, and what was read is what is passed on: a field a clone leaves out is answered as the plain one', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const lazy = lazyTree(kernelSpot);
  const reference = referenceFor(kernelSpot, TURN);
  const pairs = decisionPairs(reference.tree.root, lazy.root);
  const picked = ['upper', 'entry'].map((layer) => pairs.find(({ twin }) => layerOf(lazy.addressOf(twin)) === layer));
  for (const threads of [0, 1, 2]) {
    const fakes = fakeWorkers();
    const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, terminateMs: 300 });
    try {
      await solver.iterate();
      for (const { node, twin, dealt } of picked) {
        const plain = lazy.addressOf(twin);
        const label = `threads ${threads}, ${layerOf(plain)}`;
        // Its fields read through getters, counted; `node` not enumerable (a structured clone leaves it out).
        let reads = 0;
        const odd = {};
        for (const key of ['slot', 'deal', 'exit', 'next', 'node']) {
          Object.defineProperty(odd, key, { enumerable: key !== 'node', get() { reads += 1; return plain[key]; } });
        }
        const [want] = await solver.strategies([plain]);
        const [got] = await solver.strategies([odd]);
        assert.ok(exact(got, want), `${label}: the strategy`);
        assert.equal(reads, 5, `${label}: each field read once`);
        reads = 0;
        const opp = reachFor(kernelSpot, node.player, dealt, 3);
        const wanted = await solver.valuesBelow(plain, node.player, opp);
        const values = await solver.valuesBelow(odd, node.player, opp);
        wanted.forEach((vector, a) => assert.ok(exact(values[a], vector), `${label}: values ${a}`));
        assert.equal(reads, 5, `${label}: each field read once`);
      }
      assert.equal(await solver.iterate(), 2, `threads ${threads}: it iterates on`);
    } finally { assert.deepEqual(await solver.close(), { confirmed: true }); }
  }
});

test('a part refuses an address outside it, as resolveAddress does, and a query of the other part\'s kind', () => {
  // A flop spot: an entry's template (the turn) has exits to the river below it.
  const kernelSpot = prepareKernelSpot(FLOP);
  const { templates, root } = kernelSpot.templateSet;
  const utility = chipUtility(kernelSpot);
  const { entries: [entries] } = planSplit(kernelSpot, { threads: 0 });
  const shard = createPart({ spot: kernelSpot, utility, lanes: null, role: 'shard', entries });
  const upper = createPart({ spot: kernelSpot, utility, lanes: null, role: 'upper', entries: [] });
  const k = entries.findIndex(({ slot }) => templates[templates[root].exitTemplate[slot]].exits > 0);
  assert.ok(k >= 0);
  const T = templates[templates[root].exitTemplate[entries[k].slot]];
  const cardCount = kernelSpot.layout.templates[templates[root].exitTemplate[entries[k].slot]].cardCount;
  const child = templates[T.exitTemplate[0]];
  const notDecision = (template) => Array.from(template.kind).findIndex((kind) => kind !== NODE.DECISION);
  const decision = (template) => Array.from(template.kind).indexOf(NODE.DECISION);
  // Each is good but for one thing.
  const good = { entry: k, exit: 0, next: 0, node: decision(child) };
  assert.ok(good.node >= 0 && shard.averageAt(good).length > 0, 'the good address is answered');
  const bad = [
    null, 'an address', { ...good, node: 0.5 }, { entry: k, exit: 0, next: 0 },
    { ...good, entry: -1 }, { ...good, entry: entries.length },
    { ...good, exit: -2 }, { ...good, exit: T.exits },
    { ...good, next: -1 }, { ...good, next: cardCount },
    { entry: k, exit: -1, next: 0, node: decision(T) },
    { ...good, node: -1 }, { ...good, node: child.size }, { ...good, node: notDecision(child) },
  ];
  for (const [n, address] of bad.entries()) {
    assert.throws(() => shard.averageAt(address), { code: 'SOLVER_SPEC_INVALID', message: 'address' }, `shard ${n}`);
  }
  const top = { entry: -1, exit: -1, next: -1, node: 0 };
  assert.ok(upper.averageAt(top).length > 0);
  for (const [n, address] of [{ ...top, entry: 0 }, { ...top, exit: 0 }, { ...top, next: 0 }, { ...top, node: templates[root].size },
    { ...top, node: notDecision(templates[root]) }].entries()) {
    assert.throws(() => upper.averageAt(address), { code: 'SOLVER_SPEC_INVALID', message: 'address' }, `upper ${n}`);
  }
  // The same address as the public query names it (resolveAddress): refused before any part is asked.
  const plan = planSplit(kernelSpot, { threads: 0 });
  const publicGood = { slot: entries[k].slot, deal: entries[k].cardIndex, exit: 0, next: 0, node: good.node };
  assert.equal(resolveAddress(kernelSpot, plan, publicGood).player, child.player[good.node]);
  for (const [n, address] of [{ ...publicGood, slot: plan.slots }, { ...publicGood, slot: -2 }, { ...publicGood, deal: plan.cards.length },
    { ...publicGood, exit: T.exits }, { ...publicGood, exit: -2 }, { ...publicGood, next: cardCount }, { ...publicGood, next: -1 },
    { ...publicGood, exit: -1 }, { ...publicGood, node: child.size }, { slot: -1, deal: 0, exit: -1, next: -1, node: 0 }].entries()) {
    assert.throws(() => resolveAddress(kernelSpot, plan, address), { code: 'SOLVER_SPEC_INVALID' }, `public ${n}`);
  }
  // A query of the other part's kind.
  const opp = new Float64Array(kernelSpot.hands[1].c1.length);
  const out = new Float64Array(templates[root].exits * opp.length);
  assert.throws(() => upper.valuesFrom(top, 0, opp), { code: 'SOLVER_INTERNAL' });
  assert.throws(() => shard.topDownFrom(good, 0, opp, out), { code: 'SOLVER_INTERNAL' });
  assert.throws(() => shard.bottomUpFrom(good, 0, opp, out), { code: 'SOLVER_INTERNAL' });
});

test('a worker refuses a values message whose reach the public query refuses: a shard as a whole worker does', () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const utility = chipUtility(kernelSpot);
  const { templates, root } = kernelSpot.templateSet;
  const { entries } = planSplit(kernelSpot, { threads: 2 });
  // An entry's root decision, below a river card a hand of the opponent's holds.
  const holders = (pl, card) => { const { c1, c2 } = kernelSpot.hands[1 - pl]; return Array.from(c1.keys()).filter((j) => c1[j] === card || c2[j] === card); };
  const templateOf = ({ slot }) => templates[templates[root].exitTemplate[slot]];
  const playerOf = (entry) => templateOf(entry).player[0];
  const k = entries[0].findIndex((entry) => templateOf(entry).kind[0] === NODE.DECISION && holders(playerOf(entry), entry.card).length > 0);
  assert.ok(k >= 0);
  const entry = entries[0][k];
  const pl = playerOf(entry);
  const holding = holders(pl, entry.card)[0];
  const good = reachFor(kernelSpot, pl, [entry.card], 1);
  const addresses = { shard: { entry: k, exit: -1, next: -1, node: 0 }, whole: { slot: entry.slot, deal: entry.cardIndex, exit: -1, next: -1, node: 0 } };
  const init = { shard: { type: 'init', spot: kernelSpot, utility, entries: entries[0] }, whole: { type: 'init', spot: kernelSpot, utility } };
  const bad = [
    ['the dealt card', good.map((value, j) => (j === holding ? 0.5 : value))],
    ['NaN', good.map((value, j) => (j === 0 ? Number.NaN : value))],
    ['past 1', good.map((value, j) => (j === 0 ? 1.5 : value))],
    ['below 0', good.map((value, j) => (j === 0 ? -0.1 : value))],
    ['a value short', good.slice(1)],
    ['a list', Array.from(good)],
  ];
  for (const role of ['shard', 'whole']) {
    const answers = [];
    const handle = createWorkerHandler(role, (message) => answers.push(message));
    let seq = 0;
    const say = (message) => { answers.length = 0; seq += 1; handle({ protocol: PROTOCOL, seq, ...message }); return answers[0]; };
    assert.equal(say(init[role]).type, 'ready');
    if (role === 'whole') assert.equal(say({ type: 'iterate' }).type, 'done');
    for (const [name, opp] of bad) {
      const answer = say({ type: 'values', address: addresses[role], pl, opp });
      assert.deepEqual([answer.type, answer.code], ['error', 'SOLVER_SPEC_INVALID'], `${role}: ${name}`);
    }
    assert.equal(say({ type: 'values', address: addresses[role], pl, opp: good }).type, 'values', `${role}: a good reach is answered`);
  }
});

test('a shard worker refuses slots that are not distinct exits, and addresses that are no list, by name, and answers on', () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const utility = chipUtility(kernelSpot);
  const plan = planSplit(kernelSpot, { threads: 2 });
  const entries = plan.entries[0];
  const answers = [];
  const handle = createWorkerHandler('shard', (message) => answers.push(message));
  let seq = 0;
  const say = (message) => { answers.length = 0; seq += 1; handle({ protocol: PROTOCOL, seq, ...message }); return answers[0]; };
  assert.equal(say({ type: 'init', spot: kernelSpot, utility, entries }).type, 'ready');
  const reach = new Float64Array(plan.slots * kernelSpot.hands[1].c1.length).fill(0.5);
  const evaluate = (slots) => say({ type: 'eval', previous: 0, pl: 0, mode: 2, reach, slots });
  const whole = Float64Array.from(evaluate(null).buffer);
  for (const [name, slots] of [['a number', 0], ['text', '0'], ['a typed array', new Int32Array(1)], ['past the last', [plan.slots]], ['below the first', [-1]], ['a fraction', [0.5]],
    ['a slot as text', ['0']], ['one twice', [0, 0]], ['a list with a hole', new Array(1)]]) {
    const answer = evaluate(slots);
    assert.deepEqual([answer.type, answer.code, answer.message], ['error', 'SOLVER_SPEC_INVALID', 'slots'], name);
  }
  for (const [name, addresses] of [['nothing', undefined], ['one address, no list', { entry: 0, exit: -1, next: -1, node: 0 }], ['text', '0']]) {
    const answer = say({ type: 'strategy', addresses });
    assert.deepEqual([answer.type, answer.code, answer.message], ['error', 'SOLVER_SPEC_INVALID', 'addresses'], name);
  }
  assert.ok(exact(evaluate(null).buffer, whole), 'it evaluates as before');
  assert.equal(say({ type: 'strategy', addresses: [] }).type, 'strategies');
});

test('a reach for a hand holding a card dealt since the root is refused, whichever of its cards and whichever card dealt: by the public query, before a worker is asked, and by the part', async () => {
  // The flop: a decision below an exit of an entry has two cards dealt since the root (the turn's and the river's).
  const kernelSpot = prepareKernelSpot(FLOP);
  const utility = chipUtility(kernelSpot);
  const plan = planSplit(kernelSpot, { threads: 0 });
  const lazy = lazyTree(kernelSpot);
  const pairs = decisionPairs(treeFor(kernelSpot, FLOP).root, lazy.root);
  // For each card dealt (first, second) and each card of a hand (first, second): a decision and an opponent's hand that
  // holds that dealt card there, and no other.
  const cases = [];
  for (const pair of pairs) {
    const { c1, c2 } = kernelSpot.hands[1 - pair.node.player];
    pair.dealt.forEach((card, d) => {
      for (const [side, list] of [['first', c1], ['second', c2]]) {
        if (cases.some((one) => one.d === d && one.side === side)) continue;
        const j = Array.from(list.keys()).find((x) => list[x] === card && pair.dealt.every((other) => other === card || (c1[x] !== other && c2[x] !== other)));
        if (j !== undefined) cases.push({ ...pair, d, side, j });
      }
    });
  }
  assert.deepEqual(cases.map(({ d, side }) => `${d} ${side}`).sort(), ['0 first', '0 second', '1 first', '1 second']);
  const oppOf = ({ node, dealt, j }) => { const opp = reachFor(kernelSpot, node.player, dealt, 1); opp[j] = 0.5; return opp; };
  for (const threads of [1, 2]) {
    const fakes = fakeWorkers();
    const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, terminateMs: 300 });
    try {
      await solver.iterate();
      for (const one of cases) {
        const label = `threads ${threads}: dealt card ${one.d}, the hand's ${one.side} card`;
        const posted = fakes.created.map((worker) => worker.received.length);
        assert.equal(await codeOf(() => solver.valuesBelow(lazy.addressOf(one.twin), one.node.player, oppOf(one))), 'SOLVER_SPEC_INVALID', label);
        assert.deepEqual(fakes.created.map((worker) => worker.received.length), posted, `${label}: no worker was asked`);
      }
      assert.equal(await solver.iterate(), 2, `threads ${threads}: it iterates on`);
    } finally { assert.deepEqual(await solver.close(), { confirmed: true }); }
  }
  const shard = createPart({ spot: kernelSpot, utility, role: 'shard', entries: plan.entries[0] });
  for (const one of cases) {
    const { part } = resolveAddress(kernelSpot, plan, lazy.addressOf(one.twin));
    assert.throws(() => shard.valuesFrom(part, one.node.player, oppOf(one)), { code: 'SOLVER_SPEC_INVALID' }, `the part: dealt card ${one.d}, the hand's ${one.side} card`);
    shard.valuesFrom(part, one.node.player, reachFor(kernelSpot, one.node.player, one.dealt, 1));
  }
  // The upper part's decisions have no card dealt since the root: its own reach checks, directly.
  const upper = createPart({ spot: kernelSpot, utility, role: 'upper' });
  const top = pairs.find(({ twin }) => layerOf(lazy.addressOf(twin)) === 'upper');
  const { part: address } = resolveAddress(kernelSpot, plan, lazy.addressOf(top.twin));
  const pl = top.node.player;
  const good = reachFor(kernelSpot, pl, [], 1);
  const n = kernelSpot.hands.map(({ c1 }) => c1.length);
  const out = new Float64Array(plan.slots * n[1 - pl]);
  const sums = new Float64Array(plan.slots * n[pl]);
  for (const [name, opp, player] of [['NaN', good.map((r, j) => (j === 0 ? Number.NaN : r)), pl], ['past 1', good.map((r, j) => (j === 0 ? 1.5 : r)), pl],
    ['below 0', good.map((r, j) => (j === 0 ? -0.1 : r)), pl], ['the other player', good, 1 - pl]]) {
    assert.throws(() => upper.topDownFrom(address, player, opp, out), { code: 'SOLVER_SPEC_INVALID' }, `topDownFrom: ${name}`);
    assert.throws(() => upper.bottomUpFrom(address, player, opp, sums), { code: 'SOLVER_SPEC_INVALID' }, `bottomUpFrom: ${name}`);
  }
  assert.ok(upper.topDownFrom(address, pl, good, out).length > 0);
});

test('a query\'s strategies ask at most the active number of shard workers at a time, and answer the same whatever it is', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const lazy = lazyTree(kernelSpot);
  const reference = referenceFor(kernelSpot, TURN);
  const addresses = decisionPairs(reference.tree.root, lazy.root).map(({ twin }) => lazy.addressOf(twin));
  let busy = 0;
  let most = 0;
  const holders = new Set();
  const fakes = fakeWorkers({ tamper: ({ message }) => { if (message.type === 'strategies') busy -= 1; return message; } });
  const createWorker = (role) => {
    const worker = fakes.createWorker(role);
    const post = worker.postMessage.bind(worker);
    worker.postMessage = (message, transfer) => {
      if (message.type === 'strategy') { busy += 1; most = Math.max(most, busy); holders.add(worker.index); }
      post(message, transfer);
    };
    return worker;
  };
  const solver = await createWorkerSolver({ kernelSpot, threads: 5, active: 2, createWorker, terminateMs: 300 });
  try {
    await solver.iterate();
    const ask = async () => { most = 0; holders.clear(); const got = await solver.strategies(addresses); return { got, most, holders: holders.size }; };
    const first = await ask();
    assert.ok(first.holders > 2, 'more holders than may be asked at once');
    assert.equal(first.most, 2);
    solver.setActive(1);
    const one = await ask();
    assert.equal(one.most, 1);
    solver.setActive(100);
    const all = await ask();
    assert.equal(all.most, all.holders, 'all there are');
    for (const other of [one, all]) other.got.forEach((strategy, k) => assert.ok(exact(strategy, first.got[k])));
  } finally { assert.deepEqual(await solver.close(), { confirmed: true }); }
});

test('the values of a decision of the upper part evaluate only the slots below it: the shard workers are told which', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const { templates, root } = kernelSpot.templateSet;
  const T = templates[root];
  const lazy = lazyTree(kernelSpot);
  const reference = referenceFor(kernelSpot, TURN);
  // The root template's exits below a node of it, in order.
  const below = (start) => {
    const out = [];
    (function visit(node) {
      if (T.kind[node] === NODE.EXIT) { out.push(T.exitIndex[node]); return; }
      if (T.kind[node] !== NODE.DECISION) return;
      for (let a = 0; a < T.childCount[node]; a += 1) visit(T.kids[T.childStart[node] + a]);
    })(start);
    return out.sort((x, y) => x - y);
  };
  const upper = decisionPairs(reference.tree.root, lazy.root).filter(({ twin }) => lazy.addressOf(twin).slot === -1);
  const some = upper.find(({ twin }) => { const n = below(lazy.addressOf(twin).node).length; return n > 0 && n < T.exits; });
  assert.ok(some, 'a decision of the upper part with some of the exits below it');
  const fakes = fakeWorkers();
  const solver = await createWorkerSolver({ kernelSpot, threads: 2, createWorker: fakes.createWorker, terminateMs: 300 });
  try {
    await solver.iterate();
    for (const pair of [upper[0], some]) {
      const address = lazy.addressOf(pair.twin);
      const want = below(address.node);
      const from = fakes.created.map((worker) => worker.received.length);
      const opp = reachFor(kernelSpot, pair.node.player, [], 2);
      await solver.valuesBelow(address, pair.node.player, opp);
      const evals = fakes.created.flatMap((worker, w) => worker.received.slice(from[w]).filter((message) => message.type === 'eval'));
      assert.ok(evals.length > 0);
      for (const message of evals) assert.deepEqual(message.slots, want, `node ${address.node}: the slots below it`);
    }
  } finally { assert.deepEqual(await solver.close(), { confirmed: true }); }
});

test('queries between iterations change nothing: at each iteration the count, the gap and the storage are those of a solve never asked', async () => {
  for (const [name, description, every] of [['turn', TURN, 17], ['flop', FLOP, 211]]) {
    const kernelSpot = prepareKernelSpot(description);
    const lazy = lazyTree(kernelSpot);
    const pairs = decisionPairs(treeFor(kernelSpot, description).root, lazy.root);
    for (const threads of [0, 1, 2]) {
      for (const lanes of [0, null, LANES]) {
        const label = `${name}, threads ${threads}, lanes ${lanes}`;
        const asked = await createWorkerSolver({ kernelSpot, threads, lanes, createWorker: fakeWorkers().createWorker, terminateMs: 300 });
        const plain = await createWorkerSolver({ kernelSpot, threads, lanes, createWorker: fakeWorkers().createWorker, terminateMs: 300 });
        try {
          const layers = new Set();
          for (let it = 0; it < 3; it += 1) {
            await asked.iterate();
            await plain.iterate();
            // Strategies and values of some decisions, in every layer.
            const some = pairs.filter((pair, k) => k % every === it);
            await asked.strategies(some.map(({ twin }) => lazy.addressOf(twin)));
            for (const { node, twin, dealt } of some) {
              layers.add(layerOf(lazy.addressOf(twin)));
              await asked.valuesBelow(lazy.addressOf(twin), node.player, reachFor(kernelSpot, node.player, dealt, it));
            }
            assert.deepEqual([asked.iteration, plain.iteration], [it + 1, it + 1], `${label}: the count after ${it + 1}`);
            assert.equal(await asked.exploitability(), await plain.exploitability(), `${label}: the gap after ${it + 1}`);
            const [one, two] = [await asked.copyStorage(), await plain.copyStorage()];
            for (const key of ['regrets', 'sums']) one[key].forEach((page, k) => assert.ok(exact(page, two[key][k]), `${label}: ${key} page ${k} after ${it + 1}`));
          }
          assert.deepEqual([...layers].sort(), name === 'flop' ? ['below', 'entry', 'upper'] : ['entry', 'upper'], `${label}: the layers asked`);
        } finally { await asked.close(); await plain.close(); }
      }
    }
  }
});

test('a refused query (address, player, reach) leaves the solve as it was: it iterates and answers on', async () => {
  for (const threads of [0, 1, 2]) {
    const kernelSpot = prepareKernelSpot(TURN);
    const solver = await createWorkerSolver({ kernelSpot, threads });
    const control = await createWorkerSolver({ kernelSpot, threads });
    try {
      const lazy = lazyTree(kernelSpot);
      const reference = referenceFor(kernelSpot, TURN);
      const pairs = decisionPairs(reference.tree.root, lazy.root);
      // Below the root, where a hand of the opponent's holds the card dealt.
      const holds = ({ node, dealt }) => { const { c1, c2 } = kernelSpot.hands[1 - node.player]; return Array.from(c1.keys()).some((j) => dealt.includes(c1[j]) || dealt.includes(c2[j])); };
      const deep = pairs.find((pair) => lazy.addressOf(pair.twin).slot >= 0 && holds(pair));
      const root = pairs[0];
      const good = lazy.addressOf(deep.twin);
      const pl = deep.node.player;
      const n = kernelSpot.hands[1 - pl].c1.length;
      const reach = reachFor(kernelSpot, pl, deep.dealt, 1);
      const plan = planSplit(kernelSpot, { threads });
      const refusals = [
        () => solver.strategies('not a list'),
        () => solver.strategies([null]),
        () => solver.strategies([{ ...good, node: 0.5 }]),
        () => solver.strategies([{ ...good, slot: plan.slots }]),
        () => solver.strategies([{ ...good, deal: plan.cards.length }]),
        () => solver.strategies([{ ...good, next: 0 }]),
        () => solver.strategies([{ ...good, exit: 0, next: 99 }]),
        () => solver.strategies([{ slot: -1, deal: 0, exit: -1, next: -1, node: 0 }]),
        () => solver.strategies([{ ...good, node: 1e6 }]),
        // A node that is no decision: an exit of the root's template.
        () => {
          const { templates, root: first } = kernelSpot.templateSet;
          const exit = Array.from(templates[first].kind).indexOf(NODE.EXIT);
          assert.ok(exit > 0);
          return solver.strategies([{ slot: -1, deal: -1, exit: -1, next: -1, node: exit }]);
        },
        () => solver.strategies([{ slot: -1, deal: -1, exit: -1, next: -1, node: -1 }]),
        () => solver.valuesBelow(good, 1 - pl, reachFor(kernelSpot, 1 - pl, deep.dealt, 1)),
        () => solver.valuesBelow(good, pl, new Float64Array(n + 1)),
        () => solver.valuesBelow(good, pl, Array.from(reach)),
        () => solver.valuesBelow(good, pl, reach.map((value, j) => (j === 0 ? 1.5 : value))),
        () => solver.valuesBelow(good, pl, reach.map((value, j) => (j === 0 ? Number.NaN : value))),
        () => solver.valuesBelow(good, pl, reach.map((value, j) => (j === 0 ? -0.1 : value))),
        // Reach for a hand holding a card dealt since the root (cfr.js would count it; the kernel's showdowns do not).
        () => {
          const { c1, c2 } = kernelSpot.hands[1 - pl];
          const holding = Array.from(c1.keys()).find((j) => deep.dealt.includes(c1[j]) || deep.dealt.includes(c2[j]));
          assert.equal(reach[holding], 0);
          return solver.valuesBelow(good, pl, reach.map((value, j) => (j === holding ? 0.5 : value)));
        },
      ];
      // Before the first iteration and after it.
      for (const when of ['before', 'after']) {
        for (const [k, refuse] of refusals.entries()) assert.equal(await codeOf(refuse), 'SOLVER_SPEC_INVALID', `threads ${threads}, ${when}: refusal ${k}`);
        if (when === 'before') { await solver.iterate(); await control.iterate(); }
      }
      // It goes on as a solve that was never asked.
      await solver.iterate();
      await control.iterate();
      assert.equal(await solver.exploitability(), await control.exploitability());
      const at = lazy.addressOf(root.twin);
      const opp = reachFor(kernelSpot, root.node.player, [], 3);
      const [one, two] = [await solver.valuesBelow(at, root.node.player, opp), await control.valuesBelow(at, root.node.player, opp)];
      one.forEach((value, a) => assert.ok(exact(value, two[a])));
    } finally { await solver.close(); await control.close(); }
  }
});

test('an evaluation of some slots fills theirs and zeroes the rest of a vector that held another evaluation, in this thread and in a shard worker', () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const plan = planSplit(kernelSpot, { threads: 0 });
  const utility = chipUtility(kernelSpot);
  const transport = sameThreadTransport({ spot: kernelSpot, plan, utility });
  const pl = 0;
  const n = kernelSpot.hands[pl].c1.length;
  const reach = new Float64Array(plan.slots * kernelSpot.hands[1].c1.length).fill(0.5);
  const whole = Float64Array.from(transport.eval({ previous: 0, pl, mode: 2, reach })[0]);
  assert.ok(whole.some((value) => value !== 0));
  const entries = plan.entries[0];
  for (const slots of [[0], [plan.slots - 1, 1], [2, 0]]) {
    const out = transport.eval({ previous: 0, pl, mode: 2, reach, slots })[0];
    entries.forEach(({ slot }, e) => {
      const segment = out.subarray(e * n, (e + 1) * n);
      const want = slots.includes(slot) ? whole.subarray(e * n, (e + 1) * n) : new Float64Array(n);
      assert.ok(exact(segment, want), `slots ${slots}: entry ${e} (slot ${slot})`);
    });
  }
  // And what was walked: an update (mode 0) writes the regrets of the entries it walks, so a part that walked them all and
  // zeroed the others' values afterwards would show here.
  const all = sameThreadTransport({ spot: kernelSpot, plan, utility });
  all.eval({ previous: 0, pl, mode: 0, reach });
  const full = all.shard.pages().regrets;
  const written = new Set(entries.filter((entry, e) => full[e].some((cell) => cell !== 0)).map(({ slot }) => slot));
  assert.ok(written.size >= 3, `${written.size} slots whose entries an update writes`);
  const [a, b, c] = [...written];
  for (const slots of [[a], [c, b]]) {
    const fresh = sameThreadTransport({ spot: kernelSpot, plan, utility });
    fresh.eval({ previous: 0, pl, mode: 0, reach, slots });
    const { regrets } = fresh.shard.pages();
    entries.forEach(({ slot }, e) => {
      const want = slots.includes(slot) ? full[e] : new Float32Array(full[e].length);
      assert.ok(exact(regrets[e], want), `slots ${slots}: the regrets of entry ${e} (slot ${slot})`);
    });
  }
  // The same through a shard worker's handler (what a shard worker runs): the vectors it answers, and what an update
  // it was told the slots of walked (its pages, copied).
  for (const slots of [[a], [c, b]]) {
    const answers = [];
    const handle = createWorkerHandler('shard', (message) => answers.push(message));
    let seq = 0;
    const say = (message) => { answers.length = 0; seq += 1; handle({ protocol: PROTOCOL, seq, ...message }); return answers[0]; };
    assert.equal(say({ type: 'init', spot: kernelSpot, utility, entries }).type, 'ready');
    const out = say({ type: 'eval', previous: 0, pl, mode: 2, reach, slots });
    assert.equal(out.type, 'outs');
    entries.forEach(({ slot }, e) => {
      const want = slots.includes(slot) ? whole.subarray(e * n, (e + 1) * n) : new Float64Array(n);
      assert.ok(exact(out.buffer.subarray(e * n, (e + 1) * n), want), `a shard worker, slots ${slots}: entry ${e} (slot ${slot})`);
    });
    assert.equal(say({ type: 'eval', previous: 0, pl, mode: 0, reach, slots }).type, 'outs');
    const pages = say({ type: 'copy' });
    assert.equal(pages.type, 'pages');
    entries.forEach(({ slot }, e) => {
      const want = slots.includes(slot) ? full[e] : new Float32Array(full[e].length);
      assert.ok(exact(pages.regrets[e], want), `a shard worker, slots ${slots}: the regrets of entry ${e} (slot ${slot})`);
    });
  }
});

test('a tree whose first street ends in more than 32 ways is queried as cfr.js reads it', async () => {
  const description = spec({ street: 'turn', board: ['Ks', '9d', '4c', '7h'], pot: 5.5, stack: 60, ranges: [{ AA: 1, '76s': 1 }, { QQ: 1, '55': 1 }],
    tree: { bet: [0.33, 0.75, 1.25], raise: [0.6, 1.2], maxRaises: 3 } });
  const kernelSpot = prepareKernelSpot(description);
  const plan = planSplit(kernelSpot, { threads: 2 });
  assert.ok(plan.slots > 32, `${plan.slots} slots`);
  const solved = await solvedWithWorkers(description, { threads: 2 }, 1);
  try {
    const covered = await compareQueries({ ...solved, every: 7, label: 'many slots' });
    assert.ok(covered.layers.has('upper') && covered.layers.has('entry'));
  } finally { await solved.solver.close(); }
});

test('the lazy tree makes a node only when it is reached: its structure and addresses make none', () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const lazy = lazyTree(kernelSpot);
  assert.equal(lazy.nodes, 1, 'the root alone');
  for (const p of [0, 1]) { lazy.structure.opponentDecides(lazy.root, p); lazy.structure.deepest(p); }
  lazy.addressOf(lazy.root);
  assert.equal(lazy.parentOf(lazy.root), null);
  assert.equal(lazy.nodes, 1, 'the structure and the address read no node');
  const children = lazy.root.children;
  assert.equal(lazy.nodes, 1 + children.length, 'the root\'s children, once reached');
  assert.equal(lazy.root.children, children);
  for (const child of children) { lazy.structure.opponentDecides(child, 0); lazy.parentOf(child); }
  assert.equal(lazy.nodes, 1 + children.length, 'and nothing below them');
  // A line down to the river makes the nodes on it and their siblings, no more.
  let node = lazy.root;
  let expected = 1;
  while (node.children) { expected += node.children.length; node = node.children[node.children.length - 1]; }
  assert.equal(lazy.nodes, expected);
  assert.ok(expected < 200, 'a line, not the tree');
});

test('an answer over a lazy tree makes the nodes of its path and the children of each, no more: what solution.js would walk the tree for, the structure tells', () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const lazy = lazyTree(kernelSpot);
  const base = createSolver({ tree: { root: { type: 'showdown', amount: 0 }, decisions: [] }, board: kernelSpot.board, hands: kernelSpot.hands });
  // The players check or make the first bet, as often, and fold to a bet almost always. A line of checks and one bet is then
  // often played, and a call on it too seldom for its value to be told on its own: solution.js asks whether the opponent
  // still decides below it, a card deal and the streets after.
  const solver = {
    size: base.size,
    compatibleExact: base.compatibleExact,
    averageStrategy(node) {
      const n = base.size[node.player];
      const mix = node.toCall > 0 ? [1 - 1e-6, 1e-6] : [0.5, 0.5];
      return Float64Array.from({ length: node.actions.length * n }, (_, k) => mix[Math.floor(k / n)] ?? 0);
    },
    valuesAt: (child, p) => new Float64Array(base.size[p]),
  };
  const asked = [];
  const structure = { ...lazy.structure, opponentDecides: (node, p) => { asked.push(node); return lazy.structure.opponentDecides(node, p); } };
  const solution = createSolution({ spec: FLOP, tree: { root: lazy.root }, solver, hands: kernelSpot.hands, structure });
  assert.equal(lazy.nodes, 1, 'the root alone, once the solution is made');
  const read = new Set();
  const card = cardStr(kernelSpot.templateSet.deck[0]);
  for (const path of [[], [1], [0], [0, 1], [1, 1, card], [1, 1, card, 0]]) {
    solution.node(path, { detail: null });
    const made = lazy.nodes;
    let node = lazy.root;
    read.add(node);
    for (const step of path) { node = node.children[node.type === 'chance' ? node.cards.findIndex((c) => cardStr(c) === step) : step]; read.add(node); }
    assert.equal(node.type, 'decision');
    if (path.length > 0 && path.length < 3 && node.toCall > 0) assert.ok(asked.includes(node.children[1]) && node.children[1].type === 'chance', `${JSON.stringify(path)}: a call that goes on to the turn was asked about`);
    assert.equal(made, [...read].reduce((sum, { children }) => sum + children.length, 1), `${JSON.stringify(path)}: the path's nodes and their children`);
  }
});

test('the lazy tree is expandTemplates\' tree node for node, and its structure is the tree\'s', () => {
  for (const description of [FLOP, TURN]) {
    const kernelSpot = prepareKernelSpot(description);
    const full = expandTemplates(kernelSpot.templateSet).root;
    const lazy = lazyTree(kernelSpot);
    const fields = (node) => { const { id, children, ...rest } = node; return { ...rest, children: children?.length ?? null }; };
    const parents = [];
    (function walk(one, two, parent, index) {
      assert.deepEqual(Object.keys(two), Object.keys(one).filter((key) => key !== 'id'));
      assert.deepEqual(fields(two), fields(one));
      assert.deepEqual(lazy.parentOf(two), parent ? { node: parent, index } : null);
      if (two.type === 'decision') {
        const address = lazy.addressOf(two);
        assert.equal(resolveAddress(kernelSpot, planSplit(kernelSpot, { threads: 0 }), address).player, two.player);
      } else assert.throws(() => lazy.addressOf(two), { code: 'SOLVER_INTERNAL' });
      // The children are made once: the same list, the same nodes.
      if (one.children) {
        assert.equal(two.children, two.children);
        // Once read, the list stays where it was found, as fixed as the full tree's: the same keys, in order.
        const held = Object.getOwnPropertyDescriptor(two, 'children');
        assert.equal(held.value, two.children);
        assert.deepEqual([held.writable, held.enumerable, held.configurable], [false, true, false]);
        assert.deepEqual(Object.keys(two), Object.keys(one).filter((key) => key !== 'id'));
        parents.push(two);
        one.children.forEach((child, k) => walk(child, two.children[k], two, k));
      }
    })(full, lazy.root, null, -1);
    // What solution.js would walk the tree for: whether the opponent still decides, the most decisions a player meets.
    const decides = (node, p) => (node.type === 'decision' && node.player !== p) || (node.children ?? []).some((child) => decides(child, p));
    const deepest = (node, p) => (node.children ? (node.type === 'decision' && node.player === p ? 1 : 0) + Math.max(0, ...node.children.map((child) => deepest(child, p))) : 0);
    for (const node of [lazy.root, ...parents.slice(0, 400)]) for (const p of [0, 1]) assert.equal(lazy.structure.opponentDecides(node, p), decides(node, p));
    for (const p of [0, 1]) assert.equal(lazy.structure.deepest(p), Math.max(1, deepest(full, p)));
  }
});

test('the lab\'s answers read through the lazy tree and the view are those of the whole tree and cfr.js, and again once remade', { timeout: 300_000 }, async () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const kernel = await createWorkerSolver({ kernelSpot, threads: 2 });
  try {
    for (let it = 0; it < 4; it += 1) await kernel.iterate();
    const reference = referenceFor(kernelSpot, FLOP);
    layStorage(kernelSpot, reference.nodes, await kernel.copyStorage());
    const whole = createSolution({ spec: FLOP, tree: reference.tree, solver: reference.solver, hands: kernelSpot.hands });
    // What the kernel handed the view, with a copy of each as it came: the view gives solution.js these vectors
    // themselves, so solution.js must change none of them, and an answer must hold none of them.
    const handed = [];
    const recording = {
      get iteration() { return kernel.iteration; },
      async strategies(addresses) { const got = await kernel.strategies(addresses); for (const v of got) handed.push([v, Float64Array.from(v)]); return got; },
      async valuesBelow(address, pl, opp) { const got = await kernel.valuesBelow(address, pl, opp); for (const v of got) handed.push([v, Float64Array.from(v)]); return got; },
    };
    const untouched = (what) => { for (const [vector, copy] of handed.splice(0)) assert.ok(exact(vector, copy), `${what}: solution.js changed a vector it was given`); };
    const typedIn = (x) => ArrayBuffer.isView(x) || (x !== null && typeof x === 'object' && Object.values(x).some(typedIn));
    const holdsNone = (value) => { assert.ok(!typedIn(value), 'an answer holds none of the view\'s vectors'); return value; };
    const make = () => {
      const lazy = lazyTree(kernelSpot);
      const { view, answer } = createKernelView({ lazy, kernel: recording, spot: kernelSpot });
      return { lazy, view, answer, solution: createSolution({ spec: FLOP, tree: { root: lazy.root }, solver: view, hands: kernelSpot.hands, structure: lazy.structure }) };
    };
    let read = make();
    let seed = 7;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const classes = (p) => [...new Set(Array.from(kernelSpot.hands[p].cls))].map((k) => HAND_CLASSES[k]);
    const kinds = new Set();
    let comparable = 0;
    for (let trial = 0; trial < 120; trial += 1) {
      if (trial === 60) read = make();
      const path = [];
      const dealt = [];
      let node = reference.tree.root;
      let twin = read.lazy.root;
      for (let d = Math.floor(random() * 8); d > 0 && node.children; d -= 1) {
        const k = Math.floor(random() * node.children.length);
        path.push(node.type === 'chance' ? cardStr(node.cards[k]) : k);
        if (node.type === 'chance') dealt.push(node.cards[k]);
        node = node.children[k];
        twin = twin.children[k];
      }
      const detail = node.type === 'decision' && random() < 0.5 ? classes(node.player)[Math.floor(random() * classes(node.player).length)] : null;
      const textOf = async (run) => { try { return JSON.stringify(await run()); } catch (error) { return `error ${error.code}`; } };
      const want = await textOf(() => whole.node(path, { detail }));
      const got = await textOf(() => read.answer(() => read.solution.node(path, { detail })).then(holdsNone));
      assert.equal(got, want, `${JSON.stringify(path)} ${detail}`);
      untouched(`${JSON.stringify(path)} ${detail}`);
      // The raw vectors the view gave solution.js: cfr.js's.
      if (node.type === 'decision') {
        const strategy = await read.answer(() => read.view.averageStrategy(twin));
        assert.ok(exact(strategy, reference.solver.averageStrategy(node)), 'a strategy');
        // The values below it, child by child, whatever the child (a fold, a showdown, a card, a decision).
        const opp = reachFor(kernelSpot, node.player, dealt, trial);
        const values = await read.answer(() => twin.children.map((child) => read.view.valuesAt(child, node.player, opp)));
        node.children.forEach((child, a) => {
          kinds.add(child.type);
          assert.ok(exact(values[a], reference.solver.valuesAt(child, node.player, opp, dealt)), `${JSON.stringify(path)}: the values of child ${a} (${child.type})`);
        });
        // A grade of a hand of the acting player, the unrounded share (exact.gapShare) included.
        const { c1, c2 } = kernelSpot.hands[node.player];
        const j = Math.floor(random() * c1.length);
        const options = { side: node.player, hand: [cardStr(c1[j]), cardStr(c2[j])], action: Math.floor(random() * node.actions.length), converged: random() < 0.5 };
        const graded = async (run) => { try { return await run(); } catch (error) { return { error: error.code }; } };
        const want = await graded(() => whole.grade(path, options));
        assert.deepEqual(await graded(() => read.answer(() => read.solution.grade(path, options)).then(holdsNone)), want, `${JSON.stringify(path)}: a grade`);
        untouched(`${JSON.stringify(path)}: a grade`);
        if (want.comparable) comparable += 1;
      }
    }
    // A walk this short seldom reaches the river: decisions with a showdown below them, sampled from the whole tree.
    const showdowns = decisionPairs(reference.tree.root, read.lazy.root).filter(({ node }) => node.children.some((child) => child.type === 'showdown'));
    assert.ok(showdowns.length > 6);
    for (let k = 0; k < showdowns.length; k += Math.floor(showdowns.length / 6)) {
      const { node, twin, dealt } = showdowns[k];
      const opp = reachFor(kernelSpot, node.player, dealt, k);
      const values = await read.answer(() => twin.children.map((child) => read.view.valuesAt(child, node.player, opp)));
      node.children.forEach((child, a) => {
        kinds.add(child.type);
        assert.ok(exact(values[a], reference.solver.valuesAt(child, node.player, opp, dealt)), `showdown decision ${k}: the values of child ${a} (${child.type})`);
      });
    }
    untouched('the raw reads');
    assert.deepEqual([...kinds].sort(), ['chance', 'decision', 'fold', 'showdown'], 'every kind of child');
    assert.ok(comparable >= 10, `${comparable} grades compared`);
  } finally { await kernel.close(); }
});

// A kernel that answers from a cfr.js solver, counting what it was asked; its iteration is the solver's.
function fakeKernel(reference, lazy, byAddress) {
  const asked = { strategies: [], values: [] };
  return {
    asked,
    iteration: 0,
    async strategies(addresses) { asked.strategies.push(addresses.length); return addresses.map((address) => reference.solver.averageStrategy(byAddress(address).node)); },
    async valuesBelow(address, pl, opp) {
      asked.values.push(Float64Array.from(opp));
      const { node, dealt } = byAddress(address);
      return node.children.map((child) => reference.solver.valuesAt(child, pl, opp, dealt));
    },
  };
}

test('the view: values asked in a pass that missed a strategy are dropped, an answer is never made of placeholders, and nothing outlives an answer', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const reference = referenceFor(kernelSpot, TURN);
  // Iterated, so a strategy is not the placeholder (uniform) the first pass reads in its place.
  for (let it = 0; it < 3; it += 1) reference.solver.iterate();
  const lazy = lazyTree(kernelSpot);
  const pairs = decisionPairs(reference.tree.root, lazy.root);
  const byKey = new Map(pairs.map(({ node, twin, dealt }) => [JSON.stringify(lazy.addressOf(twin)), { node, dealt }]));
  const kernel = fakeKernel(reference, lazy, (address) => byKey.get(JSON.stringify(address)));
  let checks = 0;
  const { view, answer } = createKernelView({ lazy, kernel, spot: kernelSpot, check: () => { checks += 1; } });
  // What solution.js reads of the view, pass by pass: the reaches of the last pass are those the answer is made of.
  let reads = [];
  const watched = { size: view.size, compatibleExact: view.compatibleExact, averageStrategy: (node) => view.averageStrategy(node),
    valuesAt: (child, p, opp) => { reads.push({ parent: lazy.parentOf(child).node, opp: Float64Array.from(opp) }); return view.valuesAt(child, p, opp); } };
  const solution = createSolution({ spec: TURN, tree: { root: lazy.root }, solver: watched, hands: kernelSpot.hands, structure: lazy.structure });
  const whole = createSolution({ spec: TURN, tree: reference.tree, solver: reference.solver, hands: kernelSpot.hands });
  // A decision two down: its reach comes from the strategies above it, which the first pass does not have.
  const path = [0, 1];
  let passes = 0;
  const firstReads = [];
  const got = await answer(() => { passes += 1; reads = []; const made = solution.node(path, { detail: 'QQ' }); if (passes === 1) firstReads.push(...reads); return made; });
  assert.deepEqual(got, whole.node(path, { detail: 'QQ' }));
  assert.equal(passes, 3, 'strategies, then values, then the answer');
  assert.equal(checks, passes - 1, 'checked between passes');
  assert.ok(kernel.asked.values.length > 0);
  // The first pass asked values with a reach made of placeholders, which is not the true one, and it was dropped:
  // every reach the kernel was asked values with is one the last pass read with.
  assert.ok(firstReads.length > 0 && firstReads.every((entry) => !reads.some((last) => exact(last.opp, entry.opp))), 'the first pass\'s reaches are not the answer\'s');
  for (const opp of kernel.asked.values) assert.ok(reads.some((entry) => exact(entry.opp, opp)), 'a reach of the last pass');
  // Fetched for one answer only: the next asks again, and after further iterations reads the new strategies.
  for (let it = 0; it < 2; it += 1) reference.solver.iterate();
  kernel.iteration += 2;
  const before = kernel.asked.strategies.length;
  passes = 0;
  const again = await answer(() => { passes += 1; reads = []; return solution.node(path, { detail: 'QQ' }); });
  assert.equal(passes, 3);
  assert.ok(kernel.asked.strategies.length > before);
  assert.deepEqual(again, whole.node(path, { detail: 'QQ' }));
  assert.notDeepEqual(again, got, 'the answer after more iterations is another');
  // What the computation throws goes out as it came, once nothing it read was a placeholder: a path that is none.
  passes = 0;
  assert.equal(await codeOf(() => answer(() => { passes += 1; return solution.node([0, 99], {}); })), 'SOLVER_PATH_INVALID');
  assert.equal(passes, 2, 'a strategy, then the refusal');
  const own = new Error('mine');
  await assert.rejects(answer(() => { view.averageStrategy(lazy.root); throw own; }), (error) => error === own);
  // A check that throws stops the answer there.
  const stopping = createKernelView({ lazy, kernel, spot: kernelSpot, check: () => { throw Object.assign(new Error('gone'), { code: 'LAB_FAILED' }); } });
  const stopped = createSolution({ spec: TURN, tree: { root: lazy.root }, solver: stopping.view, hands: kernelSpot.hands, structure: lazy.structure });
  assert.equal(await codeOf(() => stopping.answer(() => stopped.node(path, {}))), 'LAB_FAILED');
  // A computation that misses something new every pass does not settle, and what it made of placeholders is not given.
  const endless = createKernelView({ lazy, kernel, spot: kernelSpot });
  let tries = 0;
  assert.equal(await codeOf(() => endless.answer(() => { tries += 1; return endless.view.averageStrategy(pairs[tries].twin); })), 'SOLVER_INTERNAL');
  assert.equal(tries, VIEW_LIMITS.passes);
  // Read outside an answer: refused.
  assert.throws(() => view.averageStrategy(lazy.root), { code: 'SOLVER_INTERNAL' });
});

test('the view: an answer is of one iteration, keeps the values of one decision for one reach and a path\'s strategies, and asks the kernel for nothing more', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const reference = referenceFor(kernelSpot, TURN);
  for (let it = 0; it < 3; it += 1) reference.solver.iterate();
  const lazy = lazyTree(kernelSpot);
  const pairs = decisionPairs(reference.tree.root, lazy.root);
  const byKey = new Map(pairs.map(({ node, twin, dealt }) => [JSON.stringify(lazy.addressOf(twin)), { node, dealt }]));
  const kernel = fakeKernel(reference, lazy, (address) => byKey.get(JSON.stringify(address)));
  const asked = () => kernel.asked.strategies.length + kernel.asked.values.length;
  const fresh = () => createKernelView({ lazy, kernel, spot: kernelSpot });

  // The solve iterates between two passes: the answer fails before the next pass is computed.
  {
    const { view, answer } = fresh();
    let passes = 0;
    const code = await codeOf(() => answer(() => { passes += 1; if (passes === 1) kernel.iteration += 1; return view.averageStrategy(pairs[0].twin); }));
    assert.equal(code, 'SOLVER_INTERNAL');
    assert.equal(passes, 1);
    // Unchanged, the same read settles in two passes.
    passes = 0;
    assert.ok(exact(await answer(() => { passes += 1; return view.averageStrategy(pairs[0].twin); }), reference.solver.averageStrategy(pairs[0].node)));
    assert.equal(passes, 2);
  }

  // A decision's values asked again with another reach: SOLVER_INTERNAL, in a later pass (here -0 for +0, which is
  // another reach to the byte) and within one pass (before any value is fetched).
  const { node, twin, dealt } = pairs.find((pair) => pair.node.children.length > 1 && pair.dealt.length === 0);
  const opp = reachFor(kernelSpot, node.player, dealt, 3);
  const zero = opp.findIndex((r) => Object.is(r, 0));
  assert.ok(zero >= 0);
  const signed = Float64Array.from(opp);
  signed[zero] = -0;
  {
    const { view, answer } = fresh();
    let passes = 0;
    const code = await codeOf(() => answer(() => { passes += 1; return view.valuesAt(twin.children[0], node.player, passes === 1 ? opp : signed); }));
    assert.equal(code, 'SOLVER_INTERNAL');
    assert.equal(passes, 2, 'fetched once, then refused');
    // The same reach (copied) is the values fetched.
    passes = 0;
    const got = await answer(() => { passes += 1; return view.valuesAt(twin.children[1], node.player, Float64Array.from(opp)); });
    assert.ok(exact(got, reference.solver.valuesAt(node.children[1], node.player, opp, dealt)));
  }
  {
    const { view, answer } = fresh();
    const before = asked();
    const code = await codeOf(() => answer(() => { view.valuesAt(twin.children[0], node.player, opp); return view.valuesAt(twin.children[1], node.player, signed); }));
    assert.equal(code, 'SOLVER_INTERNAL');
    assert.equal(asked(), before, 'nothing was fetched');
  }

  // The values of a second decision in one answer: SOLVER_INTERNAL, before anything is fetched.
  const second = pairs.find((pair) => pair.node !== node && pair.node.player === node.player && pair.dealt.length === 0);
  {
    const { view, answer } = fresh();
    const before = asked();
    const code = await codeOf(() => answer(() => {
      view.valuesAt(twin.children[0], node.player, opp);
      return view.valuesAt(second.twin.children[0], node.player, reachFor(kernelSpot, node.player, [], 5));
    }));
    assert.equal(code, 'SOLVER_INTERNAL');
    assert.equal(asked(), before, 'nothing was fetched');
  }

  // A path's strategies and the node's own are kept; one more fails the answer even when the computation catches the
  // error, and nothing of that pass is fetched.
  assert.equal(VIEW_LIMITS.strategies, SOLUTION_LIMITS.maxPath + 1, 'the longest path solution.js follows, and the node at its end');
  assert.ok(pairs.length > VIEW_LIMITS.strategies);
  {
    const { view, answer } = fresh();
    const most = pairs.slice(0, VIEW_LIMITS.strategies);
    const got = await answer(() => most.map(({ twin: decision }) => view.averageStrategy(decision)));
    got.forEach((strategy, k) => assert.ok(exact(strategy, reference.solver.averageStrategy(most[k].node))));
  }
  {
    const { view, answer } = fresh();
    const before = asked();
    let passes = 0;
    const code = await codeOf(() => answer(() => {
      passes += 1;
      for (const { twin: decision } of pairs.slice(0, VIEW_LIMITS.strategies + 1)) { try { view.averageStrategy(decision); } catch { /* the computation goes on */ } }
      return null;
    }));
    assert.equal(code, 'SOLVER_INTERNAL');
    assert.equal(passes, 1);
    assert.equal(asked(), before, 'nothing was fetched');
  }

  // What an earlier pass fetched counts toward what a later one may ask: a path's strategies but one, then two more.
  {
    const { view, answer } = fresh();
    const before = kernel.asked.strategies.length;
    let passes = 0;
    const first = pairs.slice(0, VIEW_LIMITS.strategies - 1);
    const more = pairs.slice(VIEW_LIMITS.strategies - 1, VIEW_LIMITS.strategies + 1);
    const code = await codeOf(() => answer(() => {
      passes += 1;
      for (const { twin: decision } of passes === 1 ? first : [...first, ...more]) view.averageStrategy(decision);
      return null;
    }));
    assert.equal(code, 'SOLVER_INTERNAL');
    assert.equal(passes, 2);
    assert.deepEqual(kernel.asked.strategies.slice(before), [first.length], 'the first pass\'s only');
  }
  // And the values of one decision, then of another in the next pass.
  {
    const { view, answer } = fresh();
    const before = kernel.asked.values.length;
    let passes = 0;
    const code = await codeOf(() => answer(() => {
      passes += 1;
      return passes === 1 ? view.valuesAt(twin.children[0], node.player, opp) : view.valuesAt(second.twin.children[0], node.player, reachFor(kernelSpot, node.player, [], 5));
    }));
    assert.equal(code, 'SOLVER_INTERNAL');
    assert.equal(passes, 2);
    assert.equal(kernel.asked.values.length - before, 1, 'the first decision\'s only');
  }
});

test('the view hands out what the answer holds: a decision read again makes nothing, however often it is read', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const lazy = lazyTree(kernelSpot);
  const { root } = lazy;
  assert.equal(root.type, 'decision');
  const p = root.player;
  const n = kernelSpot.hands.map(({ c1 }) => c1.length);
  const actions = root.actions.length;
  const children = root.children;
  // The kernel's answers and the reach are made before anything is counted: what is counted is the view's own.
  const strategy = new Float64Array(actions * n[p]).fill(1 / actions);
  const values = children.map(() => new Float64Array(n[p]).fill(1));
  const kernel = { iteration: 0, asked: 0, async strategies(addresses) { this.asked += 1; return addresses.map(() => strategy); }, async valuesBelow() { this.asked += 1; return values; } };
  const opp = new Float64Array(n[1 - p]).fill(0.5);
  const { view, answer } = createKernelView({ lazy, kernel, spot: kernelSpot });
  const read = async (times) => {
    let got;
    const bytes = await typedMadeAsync(async () => {
      got = await answer(() => {
        let mix;
        let below;
        for (let k = 0; k < times; k += 1) mix = view.averageStrategy(root);
        for (let k = 0; k < times; k += 1) below = children.map((child) => view.valuesAt(child, p, opp));
        return { mix, below };
      });
    });
    return { bytes, got };
  };
  // Pass 1 misses the strategy (a placeholder, once) and asks values (a copy of the reach; zeros, once an answer);
  // pass 2 misses the values (a copy of the reach); pass 3 has them all.
  const made = 8 * (actions * n[p] + 2 * n[1 - p] + n[p]);
  for (const times of [1, 2, 200]) {
    const { bytes, got } = await read(times);
    assert.equal(bytes, made, `${times} reads of each: what the view made`);
    assert.equal(got.mix, strategy, 'the strategy the kernel gave, itself');
    got.below.forEach((vector, a) => assert.equal(vector, values[a], 'the values the kernel gave, themselves'));
  }
  assert.equal(kernel.asked, 6, 'each answer asked once for each');
  // Values asked again with another reach end the answer; however often, it makes what the first ask made, and no more:
  // asked before the values were fetched (the pass ends on it), and after (a pass that holds them for `opp`).
  const other = new Float64Array(n[1 - p]).fill(0.25);
  const refusedAfter = async (times, held) => {
    let code;
    const bytes = await typedMadeAsync(async () => {
      code = await codeOf(() => answer(() => {
        const asked = children.map((child) => view.valuesAt(child, p, opp));
        if (!held || asked[0] === values[0]) for (let k = 0; k < times; k += 1) children.forEach((child) => view.valuesAt(child, p, other));
        return null;
      }));
    });
    return { code, bytes };
  };
  for (const held of [false, true]) {
    const once = await refusedAfter(1, held);
    assert.equal(once.code, 'SOLVER_INTERNAL');
    assert.deepEqual(await refusedAfter(200, held), once, `${held ? 'after' : 'before'} the values were fetched: the same refusal, the same bytes`);
  }
  // A decision object that is not the tree's (here with many actions) ends the answer before a placeholder is made for it,
  // whatever the computation does with the error; the kernel is asked nothing.
  const stranger = { type: 'decision', player: p, actions: Array.from({ length: 1 << 16 }, () => root.actions[0]) };
  const asked = kernel.asked;
  for (const swallow of [false, true]) {
    let code;
    const bytes = await typedMadeAsync(async () => {
      code = await codeOf(() => answer(() => { try { return view.averageStrategy(stranger); } catch (error) { if (!swallow) throw error; return null; } }));
    });
    assert.deepEqual({ code, bytes }, { code: 'SOLVER_INTERNAL', bytes: 0 }, `a decision not of the tree${swallow ? ', the error swallowed' : ''}`);
  }
  assert.equal(kernel.asked, asked);
});

test('a values query copies its reach where it is checked, and nowhere else: this thread, a whole worker, shard workers and the view', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const lazy = lazyTree(kernelSpot);
  const reference = referenceFor(kernelSpot, TURN);
  const pairs = decisionPairs(reference.tree.root, lazy.root);
  const asks = ['upper', 'entry'].map((layer) => {
    const { node, twin, dealt } = pairs.find((pair) => layerOf(lazy.addressOf(pair.twin)) === layer);
    return { layer, twin, address: lazy.addressOf(twin), pl: node.player, opp: reachFor(kernelSpot, node.player, dealt, 3) };
  });
  // Copies of the reach: what Float64Array.from is given with its bytes (a structured clone, a worker's message, is no
  // copy this counts: it is the receiving thread's, below).
  const copies = async (opp, run) => {
    const own = Object.getOwnPropertyDescriptor(Float64Array, 'from');
    let count = 0;
    const from = Float64Array.from;
    Object.defineProperty(Float64Array, 'from', { configurable: true, writable: true, value: function counted(source, ...rest) {
      if (ArrayBuffer.isView(source) && source.length === opp.length && exact(source, opp)) count += 1;
      return from.call(this, source, ...rest);
    } });
    try { await run(); } finally { if (own) Object.defineProperty(Float64Array, 'from', own); else delete Float64Array.from; }
    return count;
  };
  // Each check copies what it checks, so what it checked is what runs whatever its caller does next: the public query's,
  // and the order's (in this thread at 0 threads and with shards; in its own thread for a whole worker, which runs in
  // this thread in the test, so it is counted here). A shard's part checks the message it was sent, in place.
  for (const [threads, expected] of [[0, 2], [1, 2], [2, 2]]) {
    const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakeWorkers().createWorker, terminateMs: 300 });
    try {
      await solver.iterate();
      for (const { layer, address, pl, opp } of asks) {
        let got;
        assert.equal(await copies(opp, async () => { got = await solver.valuesBelow(address, pl, opp); }), expected, `threads ${threads}, ${layer}`);
        assert.ok(got.length > 0);
      }
      // Through the view: its own copy, kept for the answer, and the query's.
      if (threads === 2) {
        const { view, answer } = createKernelView({ lazy, kernel: solver, spot: kernelSpot });
        for (const { layer, twin, pl, opp } of asks) {
          assert.equal(await copies(opp, () => answer(() => twin.children.map((child) => view.valuesAt(child, pl, opp)))), 3, `the view, ${layer}`);
        }
      }
    } finally { await solver.close(); }
  }
  // A reach that is a view inside a larger buffer: a worker is sent the reach alone, not the buffer it lies in (a
  // structured clone of a view takes the whole of its buffer).
  for (const threads of [1, 2]) {
    const fakes = fakeWorkers();
    const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, terminateMs: 300 });
    try {
      await solver.iterate();
      const { address, pl, opp } = asks[1];
      const large = new Float64Array(3 + opp.length + (1 << 12));
      large.set(opp, 3);
      const want = await solver.valuesBelow(address, pl, opp);
      const got = await solver.valuesBelow(address, pl, large.subarray(3, 3 + opp.length));
      got.forEach((vector, a) => assert.ok(exact(vector, want[a]), `threads ${threads}: child ${a}`));
      const sent = fakes.created.flatMap(({ received }) => received.filter(({ type }) => type === 'values'));
      assert.deepEqual(sent.map((message) => message.opp.buffer.byteLength), [opp.byteLength, opp.byteLength], `threads ${threads}: what a worker was sent`);
    } finally { await solver.close(); }
  }
  // What is checked is what runs: a reach changed once the query was asked, while it waits on the shards' evaluation (the
  // values are finished after it, from the reach), is answered as it was when asked — the caller's own vector, and the
  // copy a check gave (valuesQuery returns it).
  const utility = chipUtility(kernelSpot);
  const plan = planSplit(kernelSpot, { threads: 0 });
  const { address, pl, opp } = asks[0];
  const plain = createSplitSolver({ spot: kernelSpot, plan, upper: createPart({ spot: kernelSpot, utility, role: 'upper' }), transport: sameThreadTransport({ spot: kernelSpot, plan, utility }), utility });
  plain.iterate();
  const want = plain.valuesBelow(address, pl, opp);
  for (const kind of ['the caller\'s', 'a checked copy']) {
    const inner = sameThreadTransport({ spot: kernelSpot, plan, utility });
    let hold = Promise.resolve();
    let evaluations = 0;
    const transport = { ...inner, sync: false, async eval(order) { evaluations += 1; await hold; return inner.eval(order); } };
    const split = createSplitSolver({ spot: kernelSpot, plan, upper: createPart({ spot: kernelSpot, utility, role: 'upper' }), transport, utility });
    await split.iterate();
    let resume;
    hold = new Promise((resolve) => { resume = resolve; });
    evaluations = 0;
    const reach = kind === 'a checked copy' ? valuesQuery(kernelSpot, plan, address, pl, opp).opp : Float64Array.from(opp);
    const query = split.valuesBelow(address, pl, reach);
    for (let k = 0; k < 20 && evaluations === 0; k += 1) await null;
    assert.equal(evaluations, 1, `${kind}: the evaluation is waiting`);
    reach.fill(1);
    resume();
    const got = await query;
    got.forEach((vector, a) => assert.ok(exact(vector, want[a]), `${kind}: child ${a}`));
  }
});
