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
import { createLocalSolver, planSplit, queryArenaVectors, resolveAddress, sameThreadTransport } from '../training/solver/kernel-split.js';
import { chipUtility } from '../training/solver/kernel-utility.js';
import { VIEW_LIMITS, createKernelView } from '../training/solver/kernel-view.js';
import { createSolution } from '../training/solver/solution.js';
import { createWorkerSolver } from '../tools/solver-workers.js';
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
  for (const lanes of [null, LANES]) {
    const kernelSpot = prepareKernelSpot(TURN);
    const tree = treeFor(kernelSpot, TURN);
    const solver = createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands });
    const local = createLocalSolver({ spot: kernelSpot, lanes, binding: bindStorage(kernelSpot, tree) });
    for (let it = 0; it < 3; it += 1) local.solver.iterate();
    const lazy = lazyTree(kernelSpot);
    const pairs = decisionPairs(tree.root, lazy.root);
    const strategies = local.solver.strategies(pairs.map(({ twin }) => lazy.addressOf(twin)));
    pairs.forEach(({ node, twin, dealt }, k) => {
      assert.ok(exact(strategies[k], solver.averageStrategy(node)), `lanes ${lanes}: strategy ${k}`);
      const opp = reachFor(kernelSpot, node.player, dealt, k);
      const list = local.solver.valuesBelow(lazy.addressOf(twin), node.player, opp);
      node.children.forEach((child, a) => assert.ok(exact(list[a], solver.valuesAt(child, node.player, opp, dealt)), `lanes ${lanes}: values ${k}.${a}`));
    });
  }
});

/** The bytes of the Float64Arrays made while `run` runs (test/solver-kernel-workers.test.js madeBy, for one kind). */
function float64Made(run) {
  const own = globalThis.Float64Array;
  let bytes = 0;
  globalThis.Float64Array = new Proxy(own, { construct(target, args) {
    const array = new target(...args);
    if (!(args[0] instanceof ArrayBuffer)) bytes += array.byteLength;
    return array;
  } });
  try { run(); } finally { globalThis.Float64Array = own; }
  return bytes;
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
    assert.equal(float64Made(traverse), 0, `${name}: a second traversal makes nothing`);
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
    const first = float64Made(() => { results = ask(); });
    const choice = laneChoice(templates, LANES, false);
    const arena = queryArenaVectors(kernelSpot, choice, role === 'shard');
    assert.ok(arena > 0, `${name}: the blocks have levels below their roots`);
    assert.equal(first - results, arena * maxN * 8, `${name}: the levels the queries made are the arena`);
    let again = 0;
    const second = float64Made(() => { again = ask(); });
    assert.equal(second - again, 0, `${name}: asked again, nothing more`);
    assert.equal(float64Made(traverse), 0, `${name}: and a traversal after them makes nothing either`);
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
      const round = async () => {
        const own = globalThis.Float64Array;
        let bytes = 0;
        globalThis.Float64Array = new Proxy(own, { construct(target, args) {
          const array = new target(...args);
          if (!(args[0] instanceof ArrayBuffer)) bytes += array.byteLength;
          return array;
        } });
        try { for (const { address, pl, opp } of asks) await solver.valuesBelow(address, pl, opp); } finally { globalThis.Float64Array = own; }
        return bytes;
      };
      const first = await round();
      const second = await round();
      assert.equal(first - second, arena * maxN * 8, `${name}: what the queries keep is the arena`);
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
      const round = async () => {
        const own = globalThis.Float64Array;
        let bytes = 0;
        globalThis.Float64Array = new Proxy(own, { construct(target, args) {
          const array = new target(...args);
          if (!(args[0] instanceof ArrayBuffer)) bytes += array.byteLength;
          return array;
        } });
        try { for (const { address, pl, opp } of asks) await solver.valuesBelow(address, pl, opp); } finally { globalThis.Float64Array = own; }
        return bytes;
      };
      const first = await round();
      assert.equal(first, await round(), `${name}: the first round keeps nothing the second does not make again`);
    } finally { await solver.close?.(); }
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
  };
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
    ['values', 'NaN', (m) => { m.buffers[0][0] = NaN; }, false],
    ['values', 'Infinity', (m) => { m.buffers[0][0] = -Infinity; }, false],
    ['values', 'past the range', (m) => { m.buffers[0][0] = limit * (1 + Number.EPSILON); }, false],
    ['values', 'at the end of the range', (m) => { m.buffers[0][0] = -limit; }, true],
  ];
  for (const threads of [1, 2]) {
    for (const [type, name, change, taken] of cases) {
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

test('queries between iterations change nothing: the storage and the gaps are those of a solve never asked', async () => {
  for (const threads of [0, 2]) {
    const kernelSpot = prepareKernelSpot(TURN);
    const asked = await createWorkerSolver({ kernelSpot, threads });
    const plain = await createWorkerSolver({ kernelSpot, threads });
    try {
      const lazy = lazyTree(kernelSpot);
      const reference = referenceFor(kernelSpot, TURN);
      const pairs = decisionPairs(reference.tree.root, lazy.root);
      const gaps = [[], []];
      for (let it = 0; it < 4; it += 1) {
        await asked.iterate();
        await plain.iterate();
        // Strategies of every decision, values of some, in every layer.
        await asked.strategies(pairs.map(({ twin }) => lazy.addressOf(twin)));
        for (let k = it; k < pairs.length; k += 17) {
          const { node, twin, dealt } = pairs[k];
          await asked.valuesBelow(lazy.addressOf(twin), node.player, reachFor(kernelSpot, node.player, dealt, k));
        }
        gaps[0].push(await asked.exploitability());
        gaps[1].push(await plain.exploitability());
      }
      assert.deepEqual(gaps[0], gaps[1], `threads ${threads}: the gaps`);
      const [one, two] = [await asked.copyStorage(), await plain.copyStorage()];
      for (const key of ['regrets', 'sums']) {
        one[key].forEach((page, k) => assert.ok(exact(page, two[key][k]), `threads ${threads}: ${key} page ${k}`));
      }
    } finally { await asked.close(); await plain.close(); }
  }
});

test('a refused query (address, player, reach) leaves the solve as it was: it iterates and answers on', async () => {
  for (const threads of [0, 2]) {
    const kernelSpot = prepareKernelSpot(TURN);
    const solver = await createWorkerSolver({ kernelSpot, threads });
    const control = await createWorkerSolver({ kernelSpot, threads });
    try {
      await solver.iterate();
      await control.iterate();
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
      for (const [k, refuse] of refusals.entries()) assert.equal(await codeOf(refuse), 'SOLVER_SPEC_INVALID', `threads ${threads}: refusal ${k}`);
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

test('an evaluation of some slots fills theirs and zeroes the rest of a vector that held another evaluation', () => {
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
    const make = () => {
      const lazy = lazyTree(kernelSpot);
      const { view, answer } = createKernelView({ lazy, kernel, spot: kernelSpot });
      return { lazy, view, answer, solution: createSolution({ spec: FLOP, tree: { root: lazy.root }, solver: view, hands: kernelSpot.hands, structure: lazy.structure }) };
    };
    let read = make();
    let seed = 7;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const classes = (p) => [...new Set(Array.from(kernelSpot.hands[p].cls))].map((k) => HAND_CLASSES[k]);
    for (let trial = 0; trial < 120; trial += 1) {
      if (trial === 60) read = make();
      const path = [];
      let node = reference.tree.root;
      let twin = read.lazy.root;
      for (let d = Math.floor(random() * 8); d > 0 && node.children; d -= 1) {
        const k = Math.floor(random() * node.children.length);
        path.push(node.type === 'chance' ? cardStr(node.cards[k]) : k);
        node = node.children[k];
        twin = twin.children[k];
      }
      const detail = node.type === 'decision' && random() < 0.5 ? classes(node.player)[Math.floor(random() * classes(node.player).length)] : null;
      const textOf = async (run) => { try { return JSON.stringify(await run()); } catch (error) { return `error ${error.code}`; } };
      const want = await textOf(() => whole.node(path, { detail }));
      const got = await textOf(() => read.answer(() => read.solution.node(path, { detail })));
      assert.equal(got, want, `${JSON.stringify(path)} ${detail}`);
      // The raw vectors the view gave solution.js: cfr.js's.
      if (node.type === 'decision') {
        const strategy = await read.answer(() => read.view.averageStrategy(twin));
        assert.ok(exact(strategy, reference.solver.averageStrategy(node)), 'a strategy');
        const parent = read.lazy.parentOf(twin);
        if (parent?.node.type === 'decision') {
          const above = reference.tree.root;
          const owner = path.slice(0, -1).reduce((at, step) => at.children[typeof step === 'number' ? step : at.cards.map(cardStr).indexOf(step)], above);
          const opp = new Float64Array(reference.solver.size[1 - owner.player]).fill(0.25);
          const dealt = [];
          path.slice(0, -1).reduce((at, step) => { if (at.type === 'chance') dealt.push(at.cards[at.cards.map(cardStr).indexOf(step)]); return at.children[typeof step === 'number' ? step : at.cards.map(cardStr).indexOf(step)]; }, above);
          const { c1, c2 } = kernelSpot.hands[1 - owner.player];
          for (let j = 0; j < opp.length; j += 1) if (dealt.includes(c1[j]) || dealt.includes(c2[j])) opp[j] = 0;
          const values = await read.answer(() => read.view.valuesAt(twin, owner.player, opp));
          assert.ok(exact(values, reference.solver.valuesAt(node, owner.player, opp, dealt)), 'a value vector');
        }
      }
    }
  } finally { await kernel.close(); }
});

// A kernel that answers from a cfr.js solver, counting what it was asked.
function fakeKernel(reference, lazy, byAddress) {
  const asked = { strategies: [], values: [] };
  return {
    asked,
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
  const got = await answer(() => { passes += 1; reads = []; return solution.node(path, { detail: 'QQ' }); });
  assert.deepEqual(got, whole.node(path, { detail: 'QQ' }));
  assert.equal(passes, 3, 'strategies, then values, then the answer');
  assert.equal(checks, passes - 1, 'checked between passes');
  assert.ok(kernel.asked.values.length > 0);
  // Every reach the kernel was asked values with is one the last pass read with (none came from placeholders).
  for (const opp of kernel.asked.values) assert.ok(reads.some((entry) => exact(entry.opp, opp)), 'a reach of the last pass');
  // Fetched for one answer only: the next asks again.
  const before = kernel.asked.strategies.length;
  passes = 0;
  await answer(() => { passes += 1; reads = []; return solution.node(path, { detail: 'QQ' }); });
  assert.equal(passes, 3);
  assert.ok(kernel.asked.strategies.length > before);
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
