// Locked decisions in the solver kernel (issue 487): a solve with locks is cfr.js's with the same locks, byte for byte,
// whatever the thread count and the lanes, wherever the locked decision is (the first street, a later street, inside a
// block walked in lanes) and whoever acts there. A place the locks do not reach plays its own strategy there and gives
// other bytes. Also here: what the locks add to the memory estimate, the queries of a stopped solve, and the worker's
// protocol version.
import { afterEach, test } from 'node:test';
import { Worker } from 'node:worker_threads';
import assert from 'node:assert/strict';
import { createSolver } from '../training/solver/cfr.js';
import { LANES } from '../training/solver/kernel.js';
import { chipUtility } from '../training/solver/kernel-utility.js';
import { createLocalSolver, estimateKernelBytes, planSplit } from '../training/solver/kernel-split.js';
import { bindTree, layLocks, layStorage, lazyTree, prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { packLocks } from '../training/solver/locks.js';
import { createWorkerSolver } from '../tools/solver-workers.js';
import { PROTOCOL, createWorkerHandler } from '../tools/solver-worker-thread.js';
import { fakeWorkers } from './helpers/fake-solver-worker.mjs';
import { mulberry32 } from './helpers/fixtures.js';
import { byOrdinal, kernelBytes, presetSpec, referenceBytes, spec, treeFor } from './helpers/solver-kernel-fixtures.mjs';

const LANE_CHOICES = [null, 0, LANES];
const TURN = spec({ street: 'turn', board: ['Ks', '9d', '4c', '7h'], pot: 10, stack: 30,
  ranges: [{ AA: 1, KQs: 1, T9s: 0.5 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1 }], tree: { bet: [0.33, 0.75], raise: [0.6], maxRaises: 1 } });
const FLOP = spec({ street: 'flop', board: ['Ks', '9d', '4c'], pot: 5.5, stack: 5,
  ranges: [{ AA: 1, KQs: 1, T9s: 0.5, '76s': 1 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0 } });

// Every solver a test starts, closed after it: the workers of one that failed on the way would keep the file running.
const running = new Set();
afterEach(async () => { for (const solver of running) { running.delete(solver); await solver.close(); } });
const start = async (options) => { const solver = await createWorkerSolver(options); running.add(solver); return solver; };

const same = (a, b) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
const bits = (value) => { const bytes = Buffer.alloc(8); bytes.writeDoubleBE(value); return bytes.toString('hex'); };
const zeros = (array) => array.every((x) => Object.is(x, 0));

/** The decisions of a tree with what is above each: { node, street, dealt, above: the decisions from the root down to it }. */
function placed(tree) {
  const out = [];
  (function visit(node, street, dealt, above) {
    if (node.type === 'decision') {
      out.push({ node, street, dealt, above });
      for (const child of node.children) visit(child, street, dealt, [...above, node]);
    } else if (node.type === 'chance') {
      node.children.forEach((child, k) => visit(child, street + 1, [...dealt, node.cards[k]], above));
    }
  })(tree.root, 0, [], []);
  return out;
}

/** One strategy [a * n + i]: a row per hand, one in four of them pure (so that some reaches are exactly 0). */
function randomStrategy(random, actions, n) {
  const out = new Float64Array(actions * n);
  for (let i = 0; i < n; i += 1) {
    if (random() < 0.25) { out[Math.floor(random() * actions) * n + i] = 1; continue; }
    const weights = Array.from({ length: actions }, () => 0.05 + random());
    const total = weights.reduce((sum, w) => sum + w, 0);
    for (let a = 0; a < actions; a += 1) out[a * n + i] = weights[a] / total;
  }
  return out;
}

/**
 * A spot with some of its decisions locked, the root always: the others of the first street with probability `first`,
 * those of the streets below it with `later`. Gives the kernel's locks (`packed`), and cfr.js with the same ones
 * (`reference()`, a new solve of its own tree each time).
 */
function lockedGame(description, { first, later, seed }) {
  const kernelSpot = prepareKernelSpot(description);
  const { hands } = kernelSpot;
  const strategies = new Map();
  const random = mulberry32(seed);
  const tree = treeFor(kernelSpot, description);
  const nodes = bindTree(kernelSpot, tree);
  const streetOf = new Map(placed(tree).map(({ node, street }) => [node, street]));
  nodes.forEach((node, k) => {
    if (node !== tree.root && random() >= (streetOf.get(node) === 0 ? first : later)) return;
    strategies.set(k, randomStrategy(random, node.actions.length, hands[node.player].c1.length));
  });
  const entriesOf = (list) => new Map([...strategies].map(([k, strategy]) => [list[k], strategy]));
  const packed = packLocks(nodes, entriesOf(nodes));
  return {
    description, kernelSpot, tree, nodes, strategies, packed,
    reference() {
      const own = treeFor(kernelSpot, description);
      const list = bindTree(kernelSpot, own);
      return { tree: own, nodes: list, solver: createSolver({ tree: own, board: kernelSpot.board, hands, locks: entriesOf(list) }) };
    },
    /** cfr.js reading storage of the kernel's (null: none yet), with the locks beside it: what the lab's child answers from. */
    view(pages) {
      const own = treeFor(kernelSpot, description);
      const list = bindTree(kernelSpot, own);
      const solver = createSolver({ tree: { ...own, decisions: [] }, board: kernelSpot.board, hands });
      layLocks(kernelSpot, list, packed);
      if (pages) layStorage(kernelSpot, list, pages); else for (const node of list) node.sum = new Float32Array(0);
      return { tree: own, nodes: list, solver };
    },
  };
}

const GAMES = {
  turn: { game: lockedGame(TURN, { first: 0.5, later: 0.2, seed: 490 }), iterations: 20, threads: [0, 1, 2, 4], lanes: LANE_CHOICES },
  river: { game: lockedGame(presetSpec('river', 'standard'), { first: 0.4, later: 0, seed: 490 }), iterations: 20, threads: [0, 1, 2], lanes: LANE_CHOICES },
  flop: { game: lockedGame(FLOP, { first: 0.5, later: 0.2, seed: 488 }), iterations: 2, threads: [0, 1, 3], lanes: [null, LANES] },
};

test('the premises: the locked decisions are in every place a traversal treats in its own way', () => {
  const { game } = GAMES.turn;
  const list = placed(game.tree);
  const ordinal = new Map(game.nodes.map((node, k) => [node, k]));
  const locked = list.filter(({ node }) => game.strategies.has(ordinal.get(node)));
  assert.ok(locked.length > 100 && locked.length < list.length / 2, `${locked.length} of ${list.length} decisions are locked`);
  // On the first street of every spot, and in the river spot's one block: both players have a decision that is locked and
  // one that learns.
  for (const [name, { game: other }] of Object.entries(GAMES)) {
    const states = new Set(placed(other.tree).filter(({ street }) => street === 0)
      .map(({ node }) => `player ${node.player} ${other.strategies.has(other.nodes.indexOf(node)) ? 'locked' : 'learns'}`));
    assert.deepEqual([...states].sort(), ['player 0 learns', 'player 0 locked', 'player 1 learns', 'player 1 locked'], name);
  }
  const seen = new Set();
  for (const { node, street, above } of locked) {
    seen.add(`player ${node.player}, street ${street}`).add(`${Math.min(node.actions.length, 4)} actions, street ${street}`);
    for (const up of above) {
      if (!game.strategies.has(ordinal.get(up))) continue;
      // The parent's own strategy has to outlive the traversal of its children, one of which is locked too.
      if (up.children.includes(node)) seen.add('a locked child of a locked decision');
      if (up.player === node.player) seen.add('two locked decisions of one player on one path');
    }
  }
  for (const wanted of ['player 0, street 0', 'player 1, street 0', 'player 0, street 1', 'player 1, street 1', '2 actions, street 0', '3 actions, street 0', '2 actions, street 1', '3 actions, street 1', '4 actions, street 0',
    '4 actions, street 1', 'a locked child of a locked decision', 'two locked decisions of one player on one path']) assert.ok(seen.has(wanted), wanted);
  // One decision of the river's betting after two cards, with different strategies: a lock belongs to a decision, not to
  // the place in the betting that the cards share.
  let differ = 0;
  (function visit(node) {
    if (node.type === 'decision') { node.children.forEach(visit); return; }
    if (node.type !== 'chance') return;
    const found = node.children.map((child) => game.strategies.get(ordinal.get(child))).filter(Boolean);
    differ += Number(found.length > 1 && !same(found[0], found[1]));
  })(game.tree.root);
  assert.ok(differ > 0, 'the same place after two cards, locked differently');
});

for (const [name, { game, iterations, threads, lanes }] of Object.entries(GAMES)) {
  test(`with locks the kernel is cfr.js bit for bit, whatever the threads and the lanes: ${name}`, { timeout: 600_000 }, async () => {
    const reference = game.reference();
    for (let it = 0; it < iterations; it += 1) reference.solver.iterate();
    const wanted = referenceBytes(reference.nodes);
    const gap = bits(reference.solver.exploitability());
    const values = [0, 1].map((p) => bits(reference.solver.gameValue(p)));
    assert.ok(reference.nodes.some((node, k) => !game.strategies.has(k) && !zeros(node.sum)), 'the other decisions learned');
    const check = (label, pages, seenGap) => {
      const seen = kernelBytes(pages);
      assert.ok(seen.regrets.equals(wanted.regrets) && seen.sums.equals(wanted.sums), `${label}: storage`);
      assert.equal(seenGap, gap, `${label}: the gap of what may still be chosen`);
      const { regret, sum } = byOrdinal(game.kernelSpot, pages);
      for (const k of game.strategies.keys()) assert.ok(zeros(regret[k]) && zeros(sum[k]), `${label}: nothing is stored at locked decision ${k}`);
    };
    for (const lane of lanes) {
      const local = createLocalSolver({ spot: game.kernelSpot, lanes: lane, locks: game.packed });
      for (let it = 0; it < iterations; it += 1) local.solver.iterate();
      check(`local, lanes ${lane}`, local.pages(), bits(local.solver.exploitability()));
      assert.deepEqual([0, 1].map((p) => bits(local.solver.gameValue(p))), values, `local, lanes ${lane}: game values`);
      for (const count of threads) {
        const label = `threads ${count}, lanes ${lane}`;
        const solver = await start({ kernelSpot: game.kernelSpot, threads: count, lanes: lane, locks: game.packed });
        for (let it = 0; it < iterations; it += 1) await solver.iterate();
        const seenGap = bits(await solver.exploitability());
        const pages = await solver.copyStorage();
        assert.deepEqual(await solver.close(), { confirmed: true });
        check(label, pages, seenGap);
      }
    }
  });
}

test('the lab view of a copied storage reads the locked strategies, and the same values', async () => {
  const { game, iterations } = GAMES.turn;
  const bare = game.view(null);
  for (const [k, strategy] of game.strategies) assert.ok(same(bare.solver.averageStrategy(bare.nodes[k]), strategy), `locked decision ${k}, before any storage is there`);
  const reference = game.reference();
  for (let it = 0; it < iterations; it += 1) reference.solver.iterate();
  const solver = await start({ kernelSpot: game.kernelSpot, threads: 2, locks: game.packed });
  for (let it = 0; it < iterations; it += 1) await solver.iterate();
  const view = game.view(await solver.copyStorage());
  assert.deepEqual(await solver.close(), { confirmed: true });
  view.nodes.forEach((node, k) => {
    const strategy = view.solver.averageStrategy(node);
    assert.ok(same(strategy, reference.solver.averageStrategy(reference.nodes[k])), `decision ${k}`);
    if (game.strategies.has(k)) assert.ok(same(strategy, game.strategies.get(k)), `locked decision ${k} is what was given`);
  });
  for (const p of [0, 1]) assert.equal(bits(view.solver.gameValue(p)), bits(reference.solver.gameValue(p)));
});

test('a stopped solve answers for its locks: their strategies as given, and the values above them', { timeout: 600_000 }, async () => {
  const { game } = GAMES.turn;
  const reference = game.reference();
  for (let it = 0; it < 3; it += 1) reference.solver.iterate();
  const lazy = lazyTree(game.kernelSpot);
  const pairs = [];
  (function walk(node, twin, dealt) {
    if (node.type === 'decision') {
      pairs.push({ node, twin, dealt });
      node.children.forEach((child, a) => walk(child, twin.children[a], dealt));
    } else if (node.type === 'chance') node.children.forEach((child, k) => walk(child, twin.children[k], [...dealt, node.cards[k]]));
  })(reference.tree.root, lazy.root, []);
  const ordinal = new Map(reference.nodes.map((node, k) => [node, k]));
  const holds = new Map();
  /** Which players have a locked decision strictly below `node`, before the next card or after it. */
  const below = (node) => {
    if (!node.children) return new Set();
    if (!holds.has(node)) {
      const found = new Set();
      for (const child of node.children) {
        if (child.type === 'decision' && game.strategies.has(ordinal.get(child))) found.add(child.player);
        for (const player of below(child)) found.add(player);
      }
      holds.set(node, found);
    }
    return holds.get(node);
  };
  const reachOf = (pl, dealt, salt) => {
    const { c1, c2 } = game.kernelSpot.hands[1 - pl];
    return Float64Array.from(c1, (card, j) => (dealt.includes(card) || dealt.includes(c2[j]) ? 0 : ((j * 37 + salt) % 11) / 10));
  };
  const asked = new Set();
  for (const threads of [0, 1, 2, 4]) {
    for (const lanes of LANE_CHOICES) {
      const label = `threads ${threads}, lanes ${lanes}`;
      const solver = await start({ kernelSpot: game.kernelSpot, threads, lanes, locks: game.packed });
      for (let it = 0; it < 3; it += 1) await solver.iterate();
      const before = await solver.copyStorage();
      const strategies = await solver.strategies(pairs.map(({ twin }) => lazy.addressOf(twin)));
      pairs.forEach(({ node }, k) => assert.ok(same(strategies[k], reference.solver.averageStrategy(node)), `${label}: strategy ${k}`));
      // At a decision above a lock (asked at the lock itself, the values start below it and would not show it).
      let count = 0;
      for (let k = 0; k < pairs.length; k += 1) {
        const { node, twin, dealt } = pairs[k];
        const players = below(node);
        if (players.size === 0 || (dealt.length > 0 && k % 17 !== 0)) continue;
        count += 1;
        for (const player of players) asked.add(`${dealt.length > 0 ? 'after the card' : 'before the card'}, a lock of ${player === node.player ? 'the same player' : 'the opponent'}`);
        const opp = reachOf(node.player, dealt, k);
        const values = await solver.valuesBelow(lazy.addressOf(twin), node.player, opp);
        node.children.forEach((child, a) => assert.ok(same(values[a], reference.solver.valuesAt(child, node.player, opp, dealt)), `${label}: values of ${k}, action ${a}`));
      }
      assert.ok(count > 20, `${count} decisions asked`);
      // What is answered is the caller's: writing into it changes no lock, and the same decision can be asked twice.
      const at = pairs.findIndex(({ node }) => game.strategies.has(ordinal.get(node)));
      const address = lazy.addressOf(pairs[at].twin);
      const [first, second] = await solver.strategies([address, address]);
      assert.notEqual(first.buffer, second.buffer);
      first.fill(0.5);
      const [again] = await solver.strategies([address]);
      for (const strategy of [second, again]) assert.ok(same(strategy, game.strategies.get(ordinal.get(pairs[at].node))), `${label}: the lock is what was given`);
      const after = kernelBytes(await solver.copyStorage());
      const kept = kernelBytes(before);
      assert.ok(after.regrets.equals(kept.regrets) && after.sums.equals(kept.sums), `${label}: a query writes nothing`);
      assert.deepEqual(await solver.close(), { confirmed: true });
    }
  }
  for (const place of ['before the card', 'after the card']) for (const who of ['the same player', 'the opponent']) assert.ok(asked.has(`${place}, a lock of ${who}`), `${place}, ${who}`);
});

test('the estimate counts the locks once, to the byte, and a solve is taken at exactly that many bytes', async () => {
  const { kernelSpot, packed, strategies, nodes } = GAMES.turn.game;
  const cells = [...strategies.values()].reduce((sum, strategy) => sum + strategy.length, 0);
  assert.deepEqual([packed.index.constructor, packed.index.length, packed.cells.constructor, packed.cells.length], [Int32Array, nodes.length, Float64Array, cells]);
  for (const array of [packed.index, packed.cells]) assert.ok(array.buffer instanceof SharedArrayBuffer && array.byteLength === array.buffer.byteLength);
  const lockBytes = packed.index.byteLength + packed.cells.byteLength;
  for (const threads of [0, 1, 2, 4]) {
    for (const lanes of LANE_CHOICES) {
      const plain = estimateKernelBytes(kernelSpot, { threads, lanes });
      assert.equal('locks' in plain, false, 'a solve without locks is told what it was told before');
      assert.deepEqual(estimateKernelBytes(kernelSpot, { threads, lanes, locks: packed }), { ...plain, total: plain.total + lockBytes, locks: lockBytes }, `threads ${threads}, lanes ${lanes}`);
    }
    const { total } = estimateKernelBytes(kernelSpot, { threads, locks: packed });
    const fakes = fakeWorkers();
    const options = { kernelSpot, threads, locks: packed, createWorker: fakes.createWorker, terminateMs: 300 };
    await assert.rejects(createWorkerSolver({ ...options, maxBytes: total - 1 }), { code: 'SOLVER_TOO_LARGE' });
    assert.equal(fakes.created.length, 0, 'refused before any worker starts');
    const solver = await start({ ...options, maxBytes: total });
    assert.equal(solver.bytes, total);
    // Every worker reads the one copy that was counted.
    for (const { received } of fakes.created) assert.deepEqual([received[0].locks.index.buffer, received[0].locks.cells.buffer].map((buffer) => buffer.constructor), [SharedArrayBuffer, SharedArrayBuffer]);
    assert.deepEqual(await solver.close(), { confirmed: true });
  }
});

test('locks that are not of the spot, or are no strategy, start nothing', async () => {
  const { description, kernelSpot, nodes, packed, strategies } = GAMES.turn.game;
  const [first] = strategies.keys();
  const shared = (Type, list) => { const out = new Type(new SharedArrayBuffer(list.length * Type.BYTES_PER_ELEMENT)); out.set(list); return out; };
  const changed = (edit) => { const index = shared(Int32Array, packed.index); const cells = shared(Float64Array, packed.cells); return edit(index, cells) ?? { index, cells }; };
  const at = packed.index[first];
  const wrong = {
    'a list of another length': changed((index, cells) => ({ index: shared(Int32Array, index.subarray(1)), cells })),
    'a list with one decision more, not locked': changed((index, cells) => ({ index: shared(Int32Array, [...index, -1]), cells })),
    'a list in which none is locked': { index: shared(Int32Array, packed.index.map(() => -1)), cells: shared(Float64Array, []) },
    'the last lock without its end': changed((index, cells) => ({ index, cells: shared(Float64Array, cells.subarray(0, -1)) })),
    // Of a buffer of its own that every worker reads, and the whole of it: what was counted is what is held.
    'an index that is not shared': changed((index, cells) => ({ index: Int32Array.from(index), cells })),
    'cells that are not shared': changed((index, cells) => ({ index, cells: Float64Array.from(cells) })),
    'an index in a larger buffer': changed((index, cells) => ({ index: shared(Int32Array, [...index, 0]).subarray(0, -1), cells })),
    'cells in a larger buffer': changed((index, cells) => ({ index, cells: shared(Float64Array, [...cells, 0]).subarray(0, -1) })),
    'an index of another kind': changed((index, cells) => ({ index: shared(Float64Array, index), cells })),
    'cells of another kind': changed((index, cells) => ({ index, cells: shared(Float32Array, cells) })),
    'no locks at all': {},
    'a lock that starts past the cells': changed((index, cells) => { index[first] = cells.length; }),
    'a lock that starts before them': changed((index) => { index[first] = -2; }),
    'two locks on the same cells': changed((index) => { index[[...strategies.keys()][1]] = at; }),
    'cells of no lock': changed((index, cells) => ({ index, cells: shared(Float64Array, [...cells, 0]) })),
    'a row of another sum': changed((index, cells) => { cells[at] = cells[at] > 0.5 ? cells[at] - 1e-9 : cells[at] + 1e-9; }),
    'a number that is none': changed((index, cells) => { cells[at] = NaN; }),
    'a negative one': changed((index, cells) => { cells[at] = -0.25; }),
  };
  for (const [what, locks] of Object.entries(wrong)) {
    assert.throws(() => createLocalSolver({ spot: kernelSpot, locks }), { code: 'SOLVER_SPEC_INVALID' }, what);
    for (const threads of [0, 1, 2]) {
      const fakes = fakeWorkers();
      await assert.rejects(createWorkerSolver({ kernelSpot, threads, locks, createWorker: fakes.createWorker }), { code: 'SOLVER_SPEC_INVALID' }, `${what}, threads ${threads}`);
      assert.equal(fakes.created.length, 0, what);
    }
  }
  // Of another tree: a decision that is not on this one's list, and a list that is not the spot's.
  const elsewhere = bindTree(kernelSpot, treeFor(kernelSpot, description));
  assert.throws(() => packLocks(nodes, new Map([[nodes[first], strategies.get(first)], [elsewhere[first], strategies.get(first)]])), { code: 'SOLVER_SPEC_INVALID' });
  assert.throws(() => layLocks(kernelSpot, elsewhere.slice(1), packed), { code: 'SOLVER_INTERNAL' });
  assert.ok(elsewhere.every((node) => !('lock' in node)), 'nothing was laid');
  // Laid again on one tree, the locks of the last solve are the only ones there.
  layLocks(kernelSpot, elsewhere, packed);
  assert.equal(elsewhere.filter((node) => node.lock).length, strategies.size);
  // Each a view of the shared cells, not a copy: what was counted once is all there is.
  assert.ok(elsewhere.every((node, k) => !node.lock || (node.lock.buffer === packed.cells.buffer && node.lock.byteOffset === 8 * packed.index[k])));
  layLocks(kernelSpot, elsewhere, packLocks(elsewhere, new Map([[elsewhere[first], strategies.get(first)]])));
  assert.deepEqual(elsewhere.flatMap((node, k) => (node.lock ? [k] : [])), [first]);
  assert.ok(same(elsewhere[first].lock, strategies.get(first)));
  // Ranges that block each other almost everywhere (locks.js LOCK_LIMITS): refused with locks, solved without them.
  const crowded = spec({ street: 'river', board: ['As', 'Ah', 'Ad', 'Ks', 'Kh'], pot: 5.5, stack: 97.5,
    ranges: [{ AKs: 1, AQs: 0.0001 }, { AKs: 1, AJs: 1, KK: 0.0001 }], tree: { bet: [0.33, 0.75], raise: [0.6], maxRaises: 2 } });
  const { kernelSpot: blocked, packed: locks } = lockedGame(crowded, { first: 0.4, later: 0, seed: 1 });
  assert.throws(() => createLocalSolver({ spot: blocked, locks }), { code: 'SOLVER_SPEC_INVALID', message: /block each other/ });
  await assert.rejects(createWorkerSolver({ kernelSpot: blocked, threads: 1, locks, createWorker: fakeWorkers().createWorker }), { code: 'SOLVER_SPEC_INVALID', message: /block each other/ });
  createLocalSolver({ spot: blocked }).solver.iterate();
});

test('a worker of the version before locks is told nothing it would leave out', () => {
  const { kernelSpot, packed } = GAMES.turn.game;
  const utility = chipUtility(kernelSpot);
  const { entries } = planSplit(kernelSpot, { threads: 2 });
  for (const [role, body] of [['shard', { entries: entries[0] }], ['whole', {}]]) {
    const say = (fields) => {
      const answers = [];
      createWorkerHandler(role, (message) => answers.push(message))({ protocol: PROTOCOL, seq: 1, type: 'init', spot: kernelSpot, utility, ...body, ...fields });
      return answers[0];
    };
    // An init without locks is a solve without them; one with them, sent under the version before, is refused.
    assert.equal(say({}).type, 'ready');
    assert.equal(say({ locks: packed }).type, 'ready');
    for (const fields of [{}, { locks: packed }]) assert.deepEqual([say({ ...fields, protocol: PROTOCOL - 1 }).type, say({ ...fields, protocol: PROTOCOL - 1 }).code], ['error', 'SOLVER_INTERNAL']);
    assert.equal(say({ locks: { ...packed, index: packed.index.subarray(1) } }).code, 'SOLVER_SPEC_INVALID', 'a worker checks what it is given');
  }
  assert.equal(PROTOCOL, 2);
});

test('the check of the locks holds nothing per decision: a worker of a small heap checks a spot of millions', async () => {
  // 3,216,680 decision instances, the root locked. A table of them (an object each) would take some 80 MB; the check
  // reads them as it walks, in a heap of 32 MB.
  const url = (path) => new URL(path, import.meta.url).href;
  const code = `
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      const { prepareKernelSpot } = await import(workerData.tree);
      const { checkLocks } = await import(workerData.kernel);
      const { spec } = await import(workerData.fixtures);
      const spot = prepareKernelSpot(spec({ street: 'flop', board: ['As', 'Kh', 'Qd'], pot: 10, stack: 60, ranges: [{ AKs: 1 }, { QJs: 1 }],
        tree: { bet: [0.25, 0.5, 1], raise: [0.5], maxRaises: 2 } }), { maxBytes: Infinity });
      const index = new Int32Array(new SharedArrayBuffer(4 * spot.layout.decisionInstances)).fill(-1);
      index[0] = 0;
      const cells = new Float64Array(new SharedArrayBuffer(8 * 4 * spot.layout.counts[0])).fill(0.25);
      checkLocks(spot, { index, cells });
      parentPort.postMessage({ instances: spot.layout.decisionInstances });
    })().catch((error) => parentPort.postMessage({ error: String(error) }));`;
  const worker = new Worker(code, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 32 },
    workerData: { tree: url('../training/solver/kernel-tree.js'), kernel: url('../training/solver/kernel.js'), fixtures: url('./helpers/solver-kernel-fixtures.mjs') } });
  const ended = await new Promise((resolve) => {
    const said = [];
    worker.on('message', (message) => said.push(message));
    worker.on('error', (error) => said.push({ error: error.code ?? String(error) }));
    worker.on('exit', (exitCode) => resolve({ said, exitCode }));
  });
  assert.deepEqual(ended, { said: [{ instances: 3_216_680 }], exitCode: 0 });
});
