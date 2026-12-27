// The solver kernel (training/solver/kernel*.js) in one thread: bit for bit the numbers of cfr.js, its reference, on
// every turn and river preset and on spots that reach the kernel's other paths; the shared storage the lab's query
// view will use; fail-closed traversals; and the terminal utility it takes (chip EV by default, a general table).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HAND_CLASSES } from '../shared/poker-eval.js';
import { createSolver } from '../training/solver/cfr.js';
import { NODE, asCoded, listOf, plainTyped, textOf } from '../training/solver/kernel-base.js';
import { describeSpot, ownSpot, readSpot } from '../training/solver/kernel-spot.js';
import { LANES, LANE_THRESHOLDS, assertBinding, createPart, laneChoice, runoutKey, sealBinding } from '../training/solver/kernel.js';
import { KERNEL_LIMITS, bindStorage, bindTree, expandTemplates, prepareKernelSpot, terminalsOf } from '../training/solver/kernel-tree.js';
import { BASE_BYTES, createLocalSolver, createSplitSolver, estimateKernelBytes, planSplit, sameThreadTransport, sumSlot } from '../training/solver/kernel-split.js';
import { UTILITY_LIMIT, checkUtility, chipUtility, generalUtility } from '../training/solver/kernel-utility.js';
import { createWorkerSolver } from '../tools/solver-workers.js';
import { CHIP, enumerateValues, kernelBytes, presetSpec, referenceBytes, referenceFor, spec, strategyDifference, strategyFromPages,
  treeFor, utilityOfNode, utilityTable, beforeCalls, copyOf, deafen, FILL, ruin } from './helpers/solver-kernel-fixtures.mjs';

// A list of these adds up as text; as a number each is 1.
const digits70 = `${'0'.repeat(70)}1`;
const codeOf = (run) => { try { run(); } catch (error) { return error.code; } return null; };

/**
 * Runs cfr.js and the kernel side by side: lanes chosen per block (null), off (0), forced (LANES), and shared storage
 * (the kernel writing into a second cfr.js solver's arrays, that solver then queried). At every checkpoint every
 * regret and strategy-sum cell, and the exploitability, must be the same bits; the shared view's queries too.
 */
function sideBySide(t, description, checkpoints) {
  const kernelSpot = prepareKernelSpot(description);
  const reference = referenceFor(kernelSpot, description);
  const runs = [null, 0, LANES].map((lanes) => ({ lanes, local: createLocalSolver({ spot: kernelSpot, lanes }) }));
  const viewTree = treeFor(kernelSpot, description);
  const view = createSolver({ tree: viewTree, board: kernelSpot.board, hands: kernelSpot.hands });
  const binding = bindStorage(kernelSpot, viewTree);
  const shared = createLocalSolver({ spot: kernelSpot, binding });
  const last = Math.max(...checkpoints);
  for (let it = 1; it <= last; it += 1) {
    reference.solver.iterate();
    for (const run of runs) assert.equal(run.local.solver.iterate(), it);
    assert.equal(shared.solver.iterate(), it);
    if (!checkpoints.includes(it)) continue;
    const expected = referenceBytes(reference.nodes);
    const gap = reference.solver.exploitability();
    for (const run of runs) {
      const got = kernelBytes(run.local.pages());
      assert.ok(got.regrets.equals(expected.regrets), `${t} lanes ${run.lanes}: regrets after ${it}`);
      assert.ok(got.sums.equals(expected.sums), `${t} lanes ${run.lanes}: strategy sums after ${it}`);
      assert.ok(Object.is(run.local.solver.exploitability(), gap), `${t} lanes ${run.lanes}: exploitability after ${it}`);
      // The kernel's own game values (its traversal, not the view's).
      for (const p of [0, 1]) assert.ok(Object.is(run.local.solver.gameValue(p), reference.solver.gameValue(p)), `${t} lanes ${run.lanes}: game value ${p} after ${it}`);
    }
    const bound = { regrets: Buffer.concat(binding.regret.map((a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength))),
      sums: Buffer.concat(binding.sum.map((a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength))) };
    assert.ok(bound.regrets.equals(expected.regrets) && bound.sums.equals(expected.sums), `${t} shared storage after ${it}`);
    assert.ok(Object.is(shared.solver.exploitability(), gap), `${t} shared: kernel exploitability after ${it}`);
    // The view's queries read the cells the kernel wrote, with cfr.js's own code.
    assert.ok(Object.is(view.exploitability(), gap), `${t} shared: view exploitability after ${it}`);
    assert.ok(Object.is(view.gameValue(0), reference.solver.gameValue(0)), `${t} shared: game value after ${it}`);
    const viewNodes = bindTree(kernelSpot, viewTree);
    viewNodes.forEach((node, k) => {
      const mine = view.averageStrategy(node);
      const theirs = reference.solver.averageStrategy(reference.nodes[k]);
      assert.ok(Buffer.from(mine.buffer).equals(Buffer.from(theirs.buffer)), `${t} shared: average strategy ${k} after ${it}`);
    });
    for (const p of [0, 1]) {
      const at = (solver, root) => Buffer.from(solver.valuesAt(root, p, Float64Array.from(kernelSpot.hands[1 - p].weight), []).buffer);
      assert.ok(at(view, viewTree.root).equals(at(reference.solver, reference.tree.root)), `${t} shared: values at the root after ${it}`);
    }
  }
  return { kernelSpot, runs, reference };
}

for (const street of ['river', 'turn']) {
  for (const tree of ['light', 'standard', 'big']) {
    test(`the kernel is cfr.js bit for bit: ${street} ${tree} preset, 1, 10 and 30 iterations`, () => {
      const { runs } = sideBySide(`${street}-${tree}`, presetSpec(street, tree), [1, 10, 30]);
      // Forced lanes really ran: every block batched both kinds of terminal.
      const forced = runs.find((run) => run.lanes === LANES).local;
      assert.ok(forced.lanes.blocks > 0 && forced.lanes.fold === forced.lanes.blocks && forced.lanes.showdown === forced.lanes.blocks);
      assert.equal(runs.find((run) => run.lanes === 0).local.lanes.blocks, 0);
    });
  }
}

test('lanes forced on blocks whose terminals do not fill the last group', () => {
  const description = presetSpec('river', 'standard');
  const kernelSpot = prepareKernelSpot(description);
  const counts = kernelSpot.templateSet.templates.map((T) => {
    let folds = 0;
    let shows = 0;
    for (let node = 0; node < T.size; node += 1) { folds += T.kind[node] === NODE.FOLD ? 1 : 0; shows += T.kind[node] === NODE.SHOWDOWN ? 1 : 0; }
    return [folds, shows];
  });
  assert.ok(counts.some(([folds, shows]) => folds % LANES !== 0 || shows % LANES !== 0), 'a tail group exists');
  sideBySide('river-standard-tail', description, [1, 5]);
});

test('the kernel is cfr.js bit for bit where it takes its other paths', () => {
  const turn = presetSpec('turn', 'standard');
  // A called all-in: the runout templates (no decision, a card, a showdown).
  const short = { ...turn, stack: 6 };
  const shortSpot = prepareKernelSpot(short);
  assert.ok(shortSpot.templateSet.templates.some((T) => T.decisions === 0), 'an all-in runout is in the tree');
  sideBySide('turn-short', short, [1, 10]);
  // Nothing behind: the root is a deal, every block a runout.
  sideBySide('turn-stack-0', { ...presetSpec('turn', 'light'), stack: 0 }, [1, 3]);
  // A line and an observed action: the root template is the line's.
  sideBySide('turn-line', { ...presetSpec('turn', 'light'), line: [{ player: 0, kind: 'check' }], observed: { player: 1, kind: 'bet', to: 3 } }, [1, 5]);
  // Uneven ranges with ties (a straight on board) and, after some iterations, zero reach where a strategy is pure.
  const ties = spec({ street: 'river', board: ['2c', '3d', '4h', '5s', '9c'], pot: 7.3, stack: 6,
    ranges: [{ A6s: 1, 66: 0.3, KQo: 1, A2s: 0.7, 77: 1 }, { A6o: 0.5, 66: 1, 88: 1, KJs: 0.25 }], tree: { bet: [0.33, 0.75], raise: [0.6], maxRaises: 2 } });
  const { kernelSpot: tiesSpot, runs } = sideBySide('river-ties', ties, [1, 10, 30]);
  let pure = false;
  const tree = treeFor(tiesSpot, ties);
  const strategy = strategyFromPages(tiesSpot, tree, runs[0].local.pages());
  (function visit(node) {
    if (node.type !== 'decision') return;
    if (strategy(node).some((x) => x === 0)) pure = true;
    node.children.forEach(visit);
  })(tree.root);
  assert.ok(pure, 'some average strategy is exactly zero somewhere: zero reach was in play');
  // A flop spot split at the turn in one thread (the upper part, then every turn card's blocks).
  const flop = spec({ street: 'flop', board: ['Ks', '9d', '4c'], pot: 5.5, stack: 5,
    ranges: [{ AA: 1, KQs: 1, T9s: 0.5, '76s': 1 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0 } });
  sideBySide('flop-minimal-5', flop, [1, 3]);
});

test('a decision with seven actions is cfr.js bit for bit: more than any preset has', () => {
  // The answer to an observed raise: fold, call, the three raises of the tree, the one observed and the all-in.
  const seven = { ...spec({ street: 'river', board: ['Ks', '9d', '4c', '7h', '2s'], pot: 10, stack: 100, ranges: [{ KK: 1, AQs: 1, '87s': 0.5 }, { 99: 1, AJs: 1, T8s: 1 }],
    tree: { bet: [0.5], raise: [0.25, 0.5, 1], maxRaises: 1, allInMaxSpr: 10 } }),
  line: [{ player: 0, kind: 'bet', to: 5 }], observed: { player: 1, kind: 'raise', to: 21 } };
  const [{ childCount }] = prepareKernelSpot(seven).templateSet.templates;
  assert.equal(Math.max(...childCount), 7);
  sideBySide('seven actions', seven, [1, 5, 20]);
  // On the turn the upper part goes down that decision once more, for the reaches at its exits.
  const turn = { ...seven, street: 'turn', board: seven.board.slice(0, 4), stack: 40 };
  const [first] = prepareKernelSpot(turn).templateSet.templates;
  assert.deepEqual([Math.max(...first.childCount), first.exits > 0], [7, true]);
  sideBySide('seven actions, turn', turn, [1, 3]);
});

test('a range of every hand is cfr.js bit for bit: more than a thousand hands behind another', () => {
  // On a royal flush everybody ties; on the other board a set of kings has more than a thousand hands behind it.
  const all = Object.fromEntries(HAND_CLASSES.map((name) => [name, 1]));
  for (const board of [['Ts', 'Js', 'Qs', 'Ks', 'As'], ['Ks', '9d', '4c', '7h', '2s']]) {
    const description = spec({ street: 'river', board, pot: 10, stack: 30, ranges: [{ 33: 1, KK: 1 }, all], tree: { bet: [0.5], raise: [], maxRaises: 0 } });
    assert.deepEqual(prepareKernelSpot(description).hands.map(({ c1 }) => c1.length), [9, 1081]);
    sideBySide(`all hands on ${board.join('')}`, description, [1, 4]);
  }
  // All in on the turn: on every river some of the 1,128 hands hold its card, and nobody looks past them.
  const allIn = spec({ street: 'turn', board: ['Ts', 'Js', 'Qs', 'Ks'], pot: 10, stack: 0, ranges: [{ 33: 1, KK: 1 }, all], tree: { bet: [0.5], raise: [], maxRaises: 0 } });
  const { solver } = createLocalSolver({ spot: prepareKernelSpot(allIn) });
  const reference = referenceFor(prepareKernelSpot(allIn), allIn).solver;
  assert.equal(prepareKernelSpot(allIn).hands[1].c1.length, 1128);
  for (const p of [0, 1]) assert.ok(Object.is(solver.gameValue(p), reference.gameValue(p)), `all in on the turn: game value ${p}`);
  assert.ok(Object.is(solver.exploitability(), reference.exploitability()));
});

test('a value is added up from +0, as cfr.js does it: worth -0 whatever is done, a decision keeps the negative zeros it had', () => {
  const description = spec({ street: 'river', board: ['Ks', '9d', '4c', '7h', '2s'], pot: 10, stack: 60, ranges: [{ KK: 1 }, { 77: 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0 } });
  const kernelSpot = prepareKernelSpot(description);
  const tree = treeFor(kernelSpot, description);
  createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands });
  const nodes = bindTree(kernelSpot, tree);
  for (const { regret } of nodes) regret.fill(-0);
  const table = utilityTable(kernelSpot, { fold: () => -0, showdown: () => ({ win: -0, lose: -0, tie: -0 }) });
  createLocalSolver({ spot: kernelSpot, utility: generalUtility(kernelSpot, table), binding: bindStorage(kernelSpot, tree) }).solver.iterate();
  // Fold or call: -0 each, 0 + -0 + -0 = +0 for the decision, and a regret of -0 + -0 - +0 = -0.
  const answers = nodes.filter(({ children }) => children.every(({ type }) => type !== 'decision'));
  assert.deepEqual(answers.map(({ children }) => children.length), [2, 2]);
  for (const { regret } of answers) assert.ok(regret.every((cell) => Object.is(cell, -0)), `${regret}`);
});

test('blocks with more nodes than hands are solved the same in the lanes and out of them', () => {
  // What a spare lane reads and writes lies past every node's own cells, however many nodes there are for a hand.
  const sizes = [];
  // The last has more than 256 of them.
  const deep = { bet: [0.34, 0.67, 1], raise: [0.49, 0.74, 0.99], maxRaises: 3, allInThreshold: 1, allInMaxSpr: 0 };
  for (const tree of [{ bet: [0.5], raise: [], maxRaises: 0 }, { bet: [0.5], raise: [0.6], maxRaises: 1 }, { bet: [0.33, 0.75], raise: [0.6], maxRaises: 1 }, { bet: [0.33, 0.75, 1.5], raise: [0.6], maxRaises: 2 }, deep]) {
    const description = spec({ street: 'river', board: ['Ks', '9d', '4c', '7h', '2s'], pot: 10, stack: tree === deep ? 500 : 80, ranges: [{ KK: 1 }, { 77: 1 }], tree });
    const kernelSpot = prepareKernelSpot(description);
    const [{ size }] = kernelSpot.templateSet.templates;
    sizes.push(size);
    const reference = referenceFor(kernelSpot, description);
    const runs = [null, 0, LANES].map((lanes) => [lanes, createLocalSolver({ spot: kernelSpot, lanes })]);
    for (let it = 0; it < 5; it += 1) {
      reference.solver.iterate();
      const want = referenceBytes(reference.nodes);
      for (const [lanes, { solver, pages }] of runs) {
        solver.iterate();
        const got = kernelBytes(pages());
        assert.ok(got.regrets.equals(want.regrets) && got.sums.equals(want.sums), `${size} nodes, lanes ${lanes} after ${it + 1}`);
        assert.ok(Object.is(solver.exploitability(), reference.solver.exploitability()), `${size} nodes, lanes ${lanes}: exploitability`);
      }
    }
    assert.deepEqual(kernelSpot.hands.map(({ c1 }) => c1.length), [3, 3]);
  }
  assert.ok(sizes[0] > 3 && sizes.at(-1) > 512 && sizes.every((size, k) => k === 0 || size > sizes[k - 1]), `nodes ${sizes}`);
});

// River blocks after a check, by how many showdowns they have: every number from two to eight.
const SHOWDOWNS = new Map([[2, [1, 0, 50]], [3, [2, 0, 50]], [4, [3, 0, 50]], [5, [1, 2, 50]], [6, [2, 1, 30]], [7, [2, 2, 30]], [8, [3, 1, 50]]]
  .map(([count, [bets, maxRaises, stack]]) => {
    const description = spec({ street: 'river', board: ['2c', '7d', '9h', '3s', '4c'], pot: 10, stack,
      ranges: [{ KK: 1, QQ: 0.5, '87s': 1 }, { AA: 1, QQ: 1, JTs: 0.5, '65s': 1 }],
      tree: { bet: [[0.5], [0.5, 1], [0.33, 0.75, 1.5]][bets - 1], raise: maxRaises ? [0.6] : [], maxRaises } });
    const kernelSpot = prepareKernelSpot(description, { rootState: { player: 1, checked: true } });
    const [{ kind }] = kernelSpot.templateSet.templates;
    assert.equal(kind.filter((k) => k === NODE.SHOWDOWN).length, count);
    return [count, kernelSpot];
  }));

test('however many showdowns the last group is left with, a block is solved the same in the lanes and out of them', () => {
  for (const [count, kernelSpot] of SHOWDOWNS) {
    const tree = expandTemplates(kernelSpot.templateSet);
    const reference = createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands });
    const nodes = bindTree(kernelSpot, tree);
    const runs = [null, 0, LANES].map((lanes) => [lanes, createLocalSolver({ spot: kernelSpot, lanes })]);
    for (let it = 0; it < 5; it += 1) {
      reference.iterate();
      const want = referenceBytes(nodes);
      for (const [lanes, { solver, pages }] of runs) {
        solver.iterate();
        const got = kernelBytes(pages());
        assert.ok(got.regrets.equals(want.regrets) && got.sums.equals(want.sums), `${count} showdowns, lanes ${lanes} after ${it + 1}`);
        assert.ok(Object.is(solver.exploitability(), reference.exploitability()), `${count} showdowns, lanes ${lanes}: exploitability`);
      }
    }
  }
});

test('a first decision with more actions than any other is solved the same in the lanes and out of them', () => {
  // The player in position after a check, who has every bet to choose from: nobody below has as many actions.
  const description = { ...presetSpec('river', 'light'), tree: { bet: [0.33, 0.75, 1.5], raise: [], maxRaises: 0 } };
  const kernelSpot = prepareKernelSpot(description, { rootState: { player: 1, checked: true } });
  const [{ childCount }] = kernelSpot.templateSet.templates;
  assert.ok(childCount[0] > Math.max(...childCount.subarray(1)));
  const tree = expandTemplates(kernelSpot.templateSet);
  const reference = createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands });
  const nodes = bindTree(kernelSpot, tree);
  const runs = [null, 0, LANES].map((lanes) => [lanes, createLocalSolver({ spot: kernelSpot, lanes })]);
  for (let it = 0; it < 5; it += 1) {
    reference.iterate();
    for (const [lanes, { solver, pages }] of runs) {
      solver.iterate();
      const got = kernelBytes(pages());
      const want = referenceBytes(nodes);
      assert.ok(got.regrets.equals(want.regrets) && got.sums.equals(want.sums), `lanes ${lanes}`);
      assert.ok(Object.is(solver.exploitability(), reference.exploitability()), `lanes ${lanes}: exploitability`);
    }
  }
});

test('before any iteration every average strategy is uniform, as in cfr.js: exploitability and game values bit for bit', () => {
  // No regret and no strategy sum yet: cfr.js plays each action with 1 / actions, the kernel must too.
  const flop = spec({ street: 'flop', board: ['Ks', '9d', '4c'], pot: 5.5, stack: 5,
    ranges: [{ AA: 1, KQs: 1, T9s: 0.5, '76s': 1 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0 } });
  for (const [name, description] of [['river light', presetSpec('river', 'light')], ['turn standard', presetSpec('turn', 'standard')], ['flop minimal 5', flop]]) {
    const kernelSpot = prepareKernelSpot(description);
    const reference = referenceFor(kernelSpot, description);
    const { solver } = createLocalSolver({ spot: kernelSpot });
    assert.equal(solver.iteration, 0);
    assert.ok(Object.is(solver.exploitability(), reference.solver.exploitability()), `${name}: exploitability`);
    for (const p of [0, 1]) assert.ok(Object.is(solver.gameValue(p), reference.solver.gameValue(p)), `${name}: game value ${p}`);
  }
});

// ------------------------------------------------------------ shared storage
const ONE_RIVER = spec({ street: 'river', board: ['Ks', 'Kh', '9d', '9c', '2c'], pot: 10, stack: 30, ranges: [{ KK: 1 }, { 99: 1 }],
  tree: { bet: [0.5], raise: [], maxRaises: 0 } });
const ONE_EACH = spec({ street: 'turn', board: ['Ks', 'Kh', '9d', '9c'], pot: 10, stack: 30, ranges: [{ KK: 1 }, { 99: 1 }],
  tree: { bet: [0.5], raise: [], maxRaises: 0 } });

test('shared storage binds by address: kernel ordinal k is the view node at the same (exit, card) path, not the k-th id', () => {
  const kernelSpot = prepareKernelSpot(ONE_EACH);
  assert.deepEqual([kernelSpot.hands[0].c1.length, kernelSpot.hands[1].c1.length], [1, 1]);
  const tree = treeFor(kernelSpot, ONE_EACH);
  const nodes = bindTree(kernelSpot, tree);
  // The first street's decisions come first in the kernel's order; buildTree numbers them depth first, so the ones
  // after the first deal have large ids.
  const turnIds = tree.decisions.filter((node) => node.street === 'turn').map((node) => node.id);
  assert.equal(turnIds.length, 4);
  assert.deepEqual(nodes.slice(0, 4).map((node) => node.id), turnIds);
  assert.notDeepEqual(turnIds, [0, 1, 2, 3]);
  assert.ok(nodes.some((node, k) => node.id !== k));
  assert.equal(new Set(nodes).size, tree.decisions.length);
});

test('shared storage is refused, before anything is solved, unless every array is the node own, of the right length', () => {
  const kernelSpot = prepareKernelSpot(ONE_EACH);
  const fresh = () => {
    const tree = treeFor(kernelSpot, ONE_EACH);
    createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands });
    return tree;
  };
  // A short array.
  let tree = fresh();
  tree.decisions[3].regret = new Float32Array(tree.decisions[3].regret.length - 1);
  assert.equal(codeOf(() => bindStorage(kernelSpot, tree)), 'SOLVER_INTERNAL');
  // Refused before anything is fixed: the nodes are as they were.
  for (const node of tree.decisions) assert.deepEqual([Object.getOwnPropertyDescriptor(node, 'regret').writable, Object.isExtensible(node.sum)], [true, true]);
  // The nodes as sealBinding takes them: a list with one for every decision.
  tree = fresh();
  const listed = bindTree(kernelSpot, tree);
  for (const nodes of [null, { ...listed, length: listed.length }, listed.slice(1), listed.slice(0, -1), [...listed, {}], [null, ...listed.slice(1)],
    [undefined, ...listed.slice(1)], ['text', ...listed.slice(1)], Object.assign([], listed, { 0: undefined }),
    [Object.assign(() => {}, listed[0]), ...listed.slice(1)]]) {
    assert.equal(codeOf(() => sealBinding(kernelSpot, nodes)), 'SOLVER_INTERNAL');
  }
  for (const binding of [{}, { nodes: listed, regret: [], sum: [] }]) assert.equal(codeOf(() => assertBinding(binding)), 'SOLVER_INTERNAL');
  const sealed = sealBinding(kernelSpot, listed);
  assert.doesNotThrow(() => assertBinding(sealed));
  // It is the storage of the game it was made for, and of no other: what is solved must be what the tree was bound to,
  // whichever object says so (a copy, the same game prepared again, or parts of one in the other).
  const take = (spot) => codeOf(() => createPart({ spot, utility: chipUtility(kernelSpot), role: 'upper', binding: sealed }));
  const alike = prepareKernelSpot(ONE_EACH);
  for (const spot of [kernelSpot, { ...kernelSpot }, ownSpot(kernelSpot), alike, { ...kernelSpot, layout: alike.layout }, { ...kernelSpot, templateSet: alike.templateSet }]) assert.equal(take(spot), null);
  // Another game, however close: the same tree with other hands, weights or stakes, in a spot prepared as one ...
  for (const [label, change] of Object.entries({ 'other hands': { ranges: [{ KK: 1 }, { 44: 1 }] }, 'another weight': { ranges: [{ KK: 0.5 }, { 99: 1 }] },
    'the ranges exchanged': { ranges: [{ 99: 1 }, { KK: 1 }] }, 'another pot': { pot: 11 }, 'another stack': { stack: 31 }, 'another tree': { tree: { bet: [0.6], raise: [], maxRaises: 0 } },
    'the board in another order': { board: [...ONE_EACH.board].reverse() } })) {
    assert.equal(take(prepareKernelSpot({ ...ONE_EACH, ...change })), 'SOLVER_INTERNAL', label);
  }
  // ... or in this spot, changed.
  const weighed = (p) => kernelSpot.hands.map((hands, q) => (p === q ? { ...hands, weight: hands.weight.map(() => 0.5) } : hands));
  // Player 1's one hand with another lowest or highest card, off the board and off the hand.
  const free = kernelSpot.deck.filter((card) => kernelSpot.hands.every(({ c1, c2 }) => c1[0] !== card && c2[0] !== card));
  const handOf = (change) => [kernelSpot.hands[0], { ...kernelSpot.hands[1], ...change }];
  const others = { 'another weight of player 0': { hands: weighed(0) }, 'another weight of player 1': { hands: weighed(1) },
    'the ranges exchanged': { hands: [...kernelSpot.hands].reverse() }, 'another first card': { hands: handOf({ c1: Uint8Array.of(free[0]) }) }, 'another second card': { hands: handOf({ c2: Uint8Array.of(free.at(-1)) }) },
    'the board in another order': { board: [...kernelSpot.board].reverse() }, 'two board cards exchanged': { board: [kernelSpot.board[1], kernelSpot.board[0], ...kernelSpot.board.slice(2)] }, 'another pot': { pot: kernelSpot.pot + 1 }, 'another stack': { stack: kernelSpot.stack + 1 } };
  for (const [label, change] of Object.entries(others)) assert.equal(take({ ...kernelSpot, ...change }), 'SOLVER_SPEC_INVALID', label);
  // The memory bound once holds that game's solve: bound again for another game, with the same tree and as many hands, it
  // is refused before anything is written, whichever of its nodes' lists it comes in; for its own game it is bound again.
  const pair = [[{ AA: 1 }, { QQ: 1 }], [{ AA: 1 }, { JJ: 1 }]].map((ranges) => prepareKernelSpot({ ...ONE_EACH, ranges }));
  assert.deepEqual(pair[1].layout, pair[0].layout);
  const solvedTree = () => {
    const made = treeFor(pair[0], ONE_EACH);
    createSolver({ tree: made, board: pair[0].board, hands: pair[0].hands });
    return made;
  };
  const boundTree = solvedTree();
  const first = bindStorage(pair[0], boundTree);
  assert.equal(codeOf(() => bindStorage(pair[1], boundTree)), 'SOLVER_INTERNAL');
  for (const key of ['regret', 'sum']) {
    const moved = solvedTree();
    moved.decisions.at(-1)[key] = boundTree.decisions.at(-1)[key];
    assert.equal(codeOf(() => bindStorage(pair[1], moved)), 'SOLVER_INTERNAL', `one ${key} of a bound tree`);
    assert.equal(codeOf(() => bindStorage(pair[0], moved)), null);
  }
  assert.doesNotThrow(() => assertBinding(bindStorage(pair[0], boundTree)));
  assert.doesNotThrow(() => assertBinding(first));
  // A spot that is one game the first time it is read (its layout comes last) and another one from then on: the tree is
  // compared with the game it is bound to.
  let now = 0;
  const shifting = new Proxy({}, { get: (_, key) => { const own = pair[now][key]; if (key === 'layout') now = 1; return own; } });
  const steady = solvedTree();
  bindStorage(shifting, steady);
  assert.equal(now, 1);
  assert.deepEqual([codeOf(() => bindStorage(pair[1], steady)), codeOf(() => bindStorage(pair[0], steady))], ['SOLVER_INTERNAL', null]);
  // What the spot it was bound with turns into later does not move it to another game.
  const turned = { ...pair[0] };
  const kept = sealBinding(turned, bindTree(turned, boundTree));
  Object.assign(turned, pair[1]);
  const partOn = (spot) => codeOf(() => createPart({ spot, utility: chipUtility(spot), role: 'upper', binding: kept }));
  assert.deepEqual([pair[0], turned, pair[1]].map(partOn), [null, 'SOLVER_INTERNAL', 'SOLVER_INTERNAL']);
  // A binding that was refused has claimed nothing.
  tree = solvedTree();
  const short = tree.decisions.at(-1).sum;
  tree.decisions.at(-1).sum = short.slice(1);
  assert.equal(codeOf(() => bindStorage(pair[1], tree)), 'SOLVER_INTERNAL');
  tree.decisions.at(-1).sum = short;
  assert.equal(codeOf(() => bindStorage(pair[0], tree)), null);
  // Two decisions of different lengths swap arrays.
  tree = fresh();
  const longer = tree.decisions.find((node) => node.regret.length !== tree.decisions[0].regret.length);
  assert.ok(longer, 'a decision with another length');
  [tree.decisions[0].sum, longer.sum] = [longer.sum, tree.decisions[0].sum];
  assert.equal(codeOf(() => bindStorage(kernelSpot, tree)), 'SOLVER_INTERNAL');
  // Two decisions share one array, or two views of one buffer.
  tree = fresh();
  const twin = tree.decisions.find((node, k) => k > 0 && node.regret.length === tree.decisions[0].regret.length);
  twin.regret = tree.decisions[0].regret;
  assert.equal(codeOf(() => bindStorage(kernelSpot, tree)), 'SOLVER_INTERNAL');
  tree = fresh();
  const buffer = new ArrayBuffer(tree.decisions[0].regret.byteLength * 2);
  tree.decisions[0].regret = new Float32Array(buffer, 0, tree.decisions[0].regret.length);
  tree.decisions[0].sum = new Float32Array(buffer, tree.decisions[0].regret.byteLength, tree.decisions[0].sum.length);
  assert.equal(codeOf(() => bindStorage(kernelSpot, tree)), 'SOLVER_INTERNAL');
  // A tree of another game: the nodes differ in order.
  const other = spec({ ...ONE_EACH, tree: { bet: [0.75], raise: [], maxRaises: 0 } });
  const otherTree = treeFor(prepareKernelSpot(other), other);
  createSolver({ tree: otherTree, board: kernelSpot.board, hands: kernelSpot.hands });
  assert.equal(codeOf(() => bindStorage(kernelSpot, otherTree)), 'SOLVER_INTERNAL');
  // Float64 storage is not the kernel's.
  tree = treeFor(kernelSpot, ONE_EACH);
  createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands, float64: true });
  assert.equal(codeOf(() => bindStorage(kernelSpot, tree)), 'SOLVER_INTERNAL');
  // Two views of one shared memory through two SharedArrayBuffer objects (a structured clone): distinct buffers, the
  // same bytes.
  tree = fresh();
  const memory = new SharedArrayBuffer(tree.decisions[0].regret.byteLength);
  tree.decisions[0].regret = new Float32Array(memory);
  tree.decisions[0].sum = new Float32Array(structuredClone(memory));
  assert.notEqual(tree.decisions[0].regret.buffer, tree.decisions[0].sum.buffer);
  tree.decisions[0].regret[0] = 7;
  assert.equal(tree.decisions[0].sum[0], 7, 'the two views share their bytes');
  assert.equal(codeOf(() => bindStorage(kernelSpot, tree)), 'SOLVER_INTERNAL');
  // One shared array alone is refused too: storage the kernel writes is its own memory.
  tree = fresh();
  tree.decisions[1].sum = new Float32Array(new SharedArrayBuffer(tree.decisions[1].sum.byteLength));
  assert.equal(codeOf(() => bindStorage(kernelSpot, tree)), 'SOLVER_INTERNAL');
  // An array on a resizable buffer (its length could change after the check), or an object that only claims a
  // Float32Array's prototype and owns a length of the right size.
  tree = fresh();
  const size = tree.decisions[1].sum.byteLength;
  tree.decisions[1].sum = new Float32Array(new ArrayBuffer(size, { maxByteLength: 2 * size }));
  assert.equal(codeOf(() => bindStorage(kernelSpot, tree)), 'SOLVER_INTERNAL');
  tree = fresh();
  tree.decisions[1].sum = Object.setPrototypeOf({ length: tree.decisions[1].sum.length }, Float32Array.prototype);
  assert.equal(codeOf(() => bindStorage(kernelSpot, tree)), 'SOLVER_INTERNAL');
  // The cards of a chance node (and its children with them) in another order: every count and length still matches.
  tree = fresh();
  const chance = (function find(node) {
    if (!node || typeof node !== 'object') return null;
    if (node.type === 'chance') return node;
    for (const child of node.children ?? []) { const found = find(child); if (found) return found; }
    return null;
  })(tree.root);
  assert.ok(chance && chance.cards.length > 1, 'a chance node');
  chance.cards.reverse();
  chance.children.reverse();
  assert.equal(codeOf(() => bindStorage(kernelSpot, tree)), 'SOLVER_INTERNAL');
  // An accessor that answers its own array when checked and another decision's array afterwards: each property is
  // read once, and what was checked is what is bound.
  tree = fresh();
  const own = tree.decisions[0].sum;
  const theirs = tree.decisions[0].regret;
  let reads = 0;
  Object.defineProperty(tree.decisions[0], 'sum', { get: () => { reads += 1; return reads === 1 ? own : theirs; }, enumerable: true, configurable: true });
  const once = bindStorage(kernelSpot, tree);
  assert.equal(reads, 1, 'read once');
  assert.equal(once.sum[once.nodes.indexOf(tree.decisions[0])], own);
  assert.equal(tree.decisions[0].sum, own, 'the checked array is the one fixed in place');
  // A real Float32Array of the right length that answers another one through its interface (cfr.js's queries read
  // `length`): an own property in place of a member, or another prototype.
  for (const key of ['length', 'buffer', 'fill', Symbol.iterator]) {
    tree = fresh();
    Object.defineProperty(tree.root.sum, key, { value: 0 });
    assert.equal(codeOf(() => bindStorage(kernelSpot, tree)), 'SOLVER_INTERNAL', String(key));
  }
  tree = fresh();
  Object.setPrototypeOf(tree.root.sum, class extends Float32Array {}.prototype);
  assert.equal(codeOf(() => bindStorage(kernelSpot, tree)), 'SOLVER_INTERNAL');
  // Reading a later node takes an earlier array's memory away: the arrays are judged after the last read.
  tree = fresh();
  const taken = tree.decisions[0].regret;
  const last = tree.decisions[tree.decisions.length - 1];
  const lastSum = last.sum;
  Object.defineProperty(last, 'sum', { get: () => { structuredClone(taken.buffer, { transfer: [taken.buffer] }); return lastSum; }, enumerable: true, configurable: true });
  assert.equal(codeOf(() => bindStorage(kernelSpot, tree)), 'SOLVER_INTERNAL');
  assert.equal(taken.length, 0, 'the memory was taken');
  // A property the binding cannot fix in place (an accessor that cannot be redefined) is refused.
  tree = fresh();
  const held = tree.decisions[2].regret;
  Object.defineProperty(tree.decisions[2], 'regret', { get: () => held, enumerable: true, configurable: false });
  assert.equal(codeOf(() => bindStorage(kernelSpot, tree)), 'SOLVER_INTERNAL');
});

test('bound storage cannot be replaced: every bound property is fixed in place, its cells still written through', () => {
  const kernelSpot = prepareKernelSpot(ONE_EACH);
  const tree = treeFor(kernelSpot, ONE_EACH);
  const view = createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands });
  const binding = bindStorage(kernelSpot, tree);
  // By state: every decision's regret and sum are data properties, not writable, not configurable, enumerable, and
  // hold the arrays of the binding.
  binding.nodes.forEach((node, k) => {
    for (const [key, list] of [['regret', binding.regret], ['sum', binding.sum]]) {
      const descriptor = Object.getOwnPropertyDescriptor(node, key);
      assert.equal(descriptor.writable, false, `${k} ${key} writable`);
      assert.equal(descriptor.configurable, false, `${k} ${key} configurable`);
      assert.equal(descriptor.enumerable, true, `${k} ${key} enumerable`);
      assert.equal(descriptor.value, list[k], `${k} ${key} value`);
    }
  });
  // The binding the kernel reads is fixed as well: its lists cannot be given another array either.
  for (const object of [binding, binding.nodes, binding.regret, binding.sum]) assert.ok(Object.isFrozen(object));
  assert.throws(() => { binding.regret[0] = new Float32Array(binding.regret[0].length); }, TypeError);
  assert.throws(() => { binding.sum = []; }, TypeError);
  // By attempt (this module is strict): assignment and redefinition throw, and the array stays.
  const node = tree.decisions[2];
  const before = node.sum;
  assert.throws(() => { node.sum = new Float32Array(before.length); }, TypeError);
  assert.throws(() => Object.defineProperty(node, 'regret', { value: new Float32Array(node.regret.length) }), TypeError);
  assert.equal(node.sum, before);
  // Nor can a bound array be given a member of its own, or another prototype, that would answer in its place.
  assert.throws(() => Object.defineProperty(node.sum, 'length', { value: 0 }), TypeError);
  assert.throws(() => Object.setPrototypeOf(node.regret, null), TypeError);
  // Nor while the binding is made: a node that is a proxy runs code as its first property is fixed.
  const river = prepareKernelSpot(SMALL_RIVER);
  const other = treeFor(river, SMALL_RIVER);
  createSolver({ tree: other, board: river.board, hands: river.hands });
  const nodes = bindTree(river, other);
  const { sum } = nodes[0];
  let refusedIt = false;
  nodes[0] = new Proxy(nodes[0], { defineProperty(target, key, descriptor) {
    if (key === 'regret') refusedIt = !Reflect.defineProperty(sum, 'length', { value: 0 });
    return Reflect.defineProperty(target, key, descriptor);
  } });
  sealBinding(river, nodes);
  assert.ok(refusedIt && !Object.hasOwn(sum, 'length'));
  // cfr.js still enumerates and reads the node as before, and the kernel's writes reach the view.
  assert.ok(Object.keys(node).includes('regret') && Object.keys(node).includes('sum'));
  const shared = createLocalSolver({ spot: kernelSpot, binding });
  const reference = referenceFor(kernelSpot, ONE_EACH);
  for (let it = 0; it < 3; it += 1) { shared.solver.iterate(); reference.solver.iterate(); }
  assert.ok(Object.is(view.exploitability(), reference.solver.exploitability()));
  // Binding the same tree again (already fixed) is accepted: nothing about the arrays has changed.
  assert.doesNotThrow(() => bindStorage(kernelSpot, tree));
  // The kernel takes only a binding sealBinding made: a copy of one is refused. The same game prepared again is its spot.
  const utility = chipUtility(kernelSpot);
  const copy = { nodes: [...binding.nodes], regret: [...binding.regret], sum: [...binding.sum] };
  assert.equal(codeOf(() => createPart({ spot: kernelSpot, utility, role: 'upper', binding: copy })), 'SOLVER_INTERNAL');
  for (const spot of [kernelSpot, prepareKernelSpot(ONE_EACH)]) assert.doesNotThrow(() => createPart({ spot, utility, role: 'upper', binding }));
  // Nor the spot itself once its hands, or its hands and its layout, are another spot's of the same board and betting.
  const riverOf = (ranges) => prepareKernelSpot({ ...SMALL_RIVER, ranges });
  for (const [label, ranges] of [['as many hands', [{ JJ: 1 }, { QQ: 1 }]], ['more hands', [{ AKs: 1, JJ: 1 }, { QQ: 1 }]]]) {
    const spot = riverOf([{ AA: 1 }, { QQ: 1 }]);
    const bound = treeFor(spot, { ...SMALL_RIVER, ranges: [{ AA: 1 }, { QQ: 1 }] });
    createSolver({ tree: bound, board: spot.board, hands: spot.hands });
    const held = bindStorage(spot, bound);
    const { hands, layout } = riverOf(ranges);
    spot.hands = hands;
    if (label === 'more hands') spot.layout = layout;
    assert.equal(codeOf(() => createLocalSolver({ spot, binding: held })), 'SOLVER_SPEC_INVALID', label);
    assert.equal(codeOf(() => createLocalSolver({ spot: riverOf(ranges), binding: held })), 'SOLVER_INTERNAL', `${label}, a spot of its own`);
    assert.ok(bound.decisions.every((one) => one.regret.every((x) => x === 0)), 'nothing was written');
  }
});

test('storage is one game\'s from the moment it is checked: no other game can be bound to it while it is fixed in place', () => {
  const one = { ...SMALL_RIVER, ranges: [{ AA: 1 }, { QQ: 1 }] };
  const other = prepareKernelSpot({ ...one, ranges: [{ JJ: 1 }, { QQ: 1 }] });
  for (const passed of [true, false]) {
    const spot = prepareKernelSpot(one);
    const { tree, solver, nodes } = referenceFor(spot, one);
    solver.iterate();
    const before = nodes.map((node) => node.regret.slice());
    const codes = [];
    const real = nodes[0];
    // A node that binds its tree to the other game as its first property is fixed, and passes the refusal on or not.
    nodes[0] = new Proxy(real, { defineProperty(target, key, descriptor) {
      if (codes.length === 0) {
        try { sealBinding(other, nodes); codes.push(null); } catch (error) { codes.push(error.code); if (passed) throw error; }
      }
      return Reflect.defineProperty(target, key, descriptor);
    } });
    assert.equal(codeOf(() => sealBinding(spot, nodes)), passed ? 'SOLVER_INTERNAL' : null);
    assert.deepEqual(codes, ['SOLVER_INTERNAL']);
    nodes[0] = real;
    // Refused or not, the memory is the first game's from then on.
    assert.equal(codeOf(() => bindStorage(other, tree)), 'SOLVER_INTERNAL');
    assert.equal(codeOf(() => bindStorage(spot, tree)), null);
    assert.deepEqual(nodes.map((node) => node.regret), before);
  }
});

test('memory taken away from the storage breaks the solve: nothing is computed on an array that holds nothing', () => {
  const kernelSpot = prepareKernelSpot(ONE_EACH);
  for (const key of ['regret', 'sum']) {
    const tree = treeFor(kernelSpot, ONE_EACH);
    createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands });
    const shared = createLocalSolver({ spot: kernelSpot, binding: bindStorage(kernelSpot, tree) });
    assert.equal(shared.solver.iterate(), 1);
    const { buffer } = tree.root[key];
    structuredClone(buffer, { transfer: [buffer] });
    assert.equal(codeOf(() => shared.solver.iterate()), 'SOLVER_INTERNAL', key);
    assert.equal(shared.solver.iteration, 1);
    assert.equal(codeOf(() => shared.solver.exploitability()), 'SOLVER_INTERNAL');
    assert.equal(codeOf(() => shared.solver.gameValue(0)), 'SOLVER_INTERNAL');
  }
  // The solver's own storage, given out by pages(): the same, whichever page is taken.
  for (const key of ['regrets', 'sums']) {
    for (const k of [0, 1]) {
      const local = createLocalSolver({ spot: kernelSpot });
      assert.equal(local.solver.iterate(), 1);
      const { buffer } = local.pages()[key][k];
      structuredClone(buffer, { transfer: [buffer] });
      assert.equal(codeOf(() => local.solver.iterate()), 'SOLVER_INTERNAL', `${key} ${k}`);
      assert.equal(local.solver.iteration, 1);
      assert.equal(codeOf(() => local.pages()), 'SOLVER_INTERNAL');
    }
  }
  // Taken away while an operation runs: what was computed on nothing is refused when the operation ends, the iteration
  // uncounted.
  for (const take of ['own', 'regret', 'sum']) {
    for (const operation of ['iterate', 'exploitability']) {
      const tree = treeFor(kernelSpot, ONE_EACH);
      createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands });
      const local = createLocalSolver({ spot: kernelSpot, binding: take === 'own' ? null : bindStorage(kernelSpot, tree) });
      const held = take === 'own' ? local.pages().sums[0] : tree.root[take];
      const stop = beforeCalls(...FILL, (n) => { if (n === 2) structuredClone(held.buffer, { transfer: [held.buffer] }); });
      try { assert.equal(codeOf(() => local.solver[operation]()), 'SOLVER_INTERNAL', `${take}: ${operation}`); } finally { stop(); }
      assert.deepEqual([held.length, local.solver.iteration], [0, 0], `${take}: ${operation}`);
    }
  }
});

test('a solver broken by the last check of its storage takes no result, whatever the transport', async () => {
  const kernelSpot = prepareKernelSpot(ONE_EACH);
  const utility = chipUtility(kernelSpot);
  const plan = planSplit(kernelSpot);
  for (const sync of [true, false]) {
    for (const at of [1, 2]) {
      for (const operation of ['iterate', 'exploitability']) {
        const inner = sameThreadTransport({ spot: kernelSpot, plan, utility });
        let checks = 0;
        let calls = 0;
        const solver = createSplitSolver({ spot: kernelSpot, plan, utility, upper: createPart({ spot: kernelSpot, utility, role: 'upper' }),
          transport: { sync, eval(step) { calls += 1; return inner.eval(step); } },
          // The check returns as if all were well: the solve was ended through breakWith.
          intact() { checks += 1; if (checks === at) solver.breakWith(Object.assign(new Error('ended'), { code: 'SOLVER_CLOSED' })); } });
        const label = `${sync ? 'in this thread' : 'asynchronous'}, ${operation}, the check ${at}`;
        await assert.rejects(async () => solver[operation](), { code: 'SOLVER_CLOSED', message: 'ended' }, label);
        assert.deepEqual([checks, calls, solver.iteration], [at, at === 1 ? 0 : 2, 0], label);
      }
    }
  }
});

test('the storage is checked before an operation and again before its result is taken, whatever the transport', async () => {
  const kernelSpot = prepareKernelSpot(ONE_EACH);
  const utility = chipUtility(kernelSpot);
  const plan = planSplit(kernelSpot);
  for (const sync of [true, false]) {
    for (const [at, ran] of [[1, 0], [2, 2]]) {
      const inner = sameThreadTransport({ spot: kernelSpot, plan, utility });
      let checks = 0;
      let calls = 0;
      const solver = createSplitSolver({ spot: kernelSpot, plan, utility, upper: createPart({ spot: kernelSpot, utility, role: 'upper' }),
        transport: { sync, eval(step) { calls += 1; return inner.eval(step); } },
        intact() { checks += 1; if (checks === at) throw Object.assign(new Error('gone'), { code: 'SOLVER_INTERNAL' }); } });
      await assert.rejects(async () => solver.iterate(), { code: 'SOLVER_INTERNAL', message: 'gone' });
      assert.deepEqual([checks, calls, solver.iteration], [at, ran, 0], `${sync ? 'in this thread' : 'asynchronous'}, the check ${at}`);
    }
  }
});

test('a tree that differs from the spot in one field of one node is refused, whichever field', () => {
  const description = { ...ONE_EACH, tree: { bet: [0.5], raise: [1], maxRaises: 1 } };
  const kernelSpot = prepareKernelSpot(description);
  const tree = treeFor(kernelSpot, description);
  const nodes = { decision: [], fold: [], showdown: [], chance: [] };
  (function walk(node) { nodes[node.type].push(node); for (const child of node.children ?? []) walk(child); })(tree.root);
  const changes = [
    ['fold', 'folder', (node) => 1 - node.folder],
    ['fold', 'amount', (node) => node.amount + 1],
    ['fold', 'type', () => 'showdown'],
    ['showdown', 'amount', (node) => node.amount + 1],
    ['showdown', 'type', () => 'fold'],
    ['decision', 'player', (node) => 1 - node.player],
    ['decision', 'street', (node) => (node.street === 'river' ? 'turn' : 'river')],
    ['decision', 'type', () => 'chance'],
    ['decision', 'id', (node) => node.id + 1],
    // What the solver that shares the storage reports a value from.
    ['decision', 'pot', (node) => node.pot + 1],
    ['decision', 'toCall', (node) => node.toCall + 1],
    ['decision', 'base', (node) => node.base + 1],
    ['decision', 'commit', (node) => [node.commit[0] + 1, node.commit[1]]],
    ['decision', 'commit', (node) => [node.commit[0], node.commit[1] + 1]],
    ['decision', 'commit', (node) => [...node.commit, 0]],
    ['decision', 'commit', (node) => ({ ...node.commit, length: 2 })],
    ['chance', 'street', () => 'turn'],
    ['chance', 'cards', (node) => node.cards.slice(1)],
    ['chance', 'children', (node) => node.children.slice(1)],
    ['chance', 'type', () => 'decision'],
    // One more than there are, after the ones that match, and a list that is none.
    ['chance', 'cards', (node) => [...node.cards, 0]],
    ['chance', 'children', (node) => [...node.children, node.children[0]]],
    ['chance', 'children', (node) => [null, ...node.children.slice(1)]],
    ['decision', 'actions', (node) => [...node.actions, node.actions[0]]],
    ['decision', 'actions', (node) => [undefined, ...node.actions.slice(1)]],
    ['decision', 'children', (node) => [...node.children, node.children[0]]],
    ['decision', 'children', (node) => [undefined, ...node.children.slice(1)]],
    ...[['chance', 'cards'], ['chance', 'children'], ['decision', 'actions'], ['decision', 'children']]
      .map(([type, key]) => [type, key, (node) => ({ ...node[key], length: node[key].length })]),
  ];
  assert.doesNotThrow(() => bindTree(kernelSpot, tree));
  // Every field buildTree gives a node of each kind is among them.
  for (const [type, [node]] of Object.entries(nodes)) assert.deepEqual(new Set(changes.filter(([of]) => of === type).map(([, key]) => key)), new Set(Object.keys(node)), type);
  const refused = (object, key, value, label) => {
    const before = object[key];
    assert.notDeepEqual(value, before, label);
    object[key] = value;
    assert.equal(codeOf(() => bindTree(kernelSpot, tree)), 'SOLVER_INTERNAL', label);
    object[key] = before;
  };
  for (const [type, key, change] of changes) {
    // The first and the last node of the kind: the walk compares them on both streets.
    for (const node of [nodes[type][0], nodes[type][nodes[type].length - 1]]) refused(node, key, change(node), `${type} ${key}`);
  }
  // A number as text, wherever a node holds one: what reads it would add it as text.
  for (const [node] of Object.values(nodes)) {
    for (const [key, value] of Object.entries(node)) if (typeof value === 'number') refused(node, key, String(value), `${node.type} ${key} as text`);
  }
  // Each field in a list of its own, which compares with it loosely.
  for (const [node] of Object.values(nodes)) {
    for (const [key, value] of Object.entries(node)) if (typeof value !== 'object') refused(node, key, [value], `${node.type} ${key} in a list`);
  }
  for (const none of [null, undefined, 'fold']) refused(nodes.decision[0].actions, 0, none, `an action that is ${none}`);
  refused(nodes.chance[0].cards, 0, String(nodes.chance[0].cards[0]), 'a card as text');
  for (const p of [0, 1]) refused(nodes.decision[0].commit, p, String(nodes.decision[0].commit[p]), 'a commitment as text');
  const deciding = nodes.decision[nodes.decision.length - 1];
  const bet = nodes.decision.flatMap((node) => node.actions).find((action) => action.kind === 'bet');
  refused(bet, 'to', bet.to + 1, 'an action amount');
  refused(bet, 'to', String(bet.to), 'an action amount as text');
  refused(bet, 'kind', 'raise', 'an action kind');
  refused(bet, 'kind', ['bet'], 'an action kind in a list');
  refused(deciding, 'actions', deciding.actions.slice(1), 'actions');
  refused(deciding, 'children', deciding.children.slice(1), 'children');
  // A function that carries the right fields is no node, and no tree.
  const parent = nodes.decision.find((node) => node.children[0].type === 'decision');
  const callable = (object) => Object.assign(() => {}, object);
  const child = callable(parent.children[0]);
  tree.decisions[tree.decisions.indexOf(parent.children[0])] = child;
  const { children } = parent;
  parent.children = [child, ...children.slice(1)];
  assert.equal(codeOf(() => bindTree(kernelSpot, tree)), 'SOLVER_INTERNAL', 'a callable node');
  parent.children = children;
  tree.decisions[tree.decisions.indexOf(child)] = children[0];
  assert.equal(codeOf(() => bindTree(kernelSpot, callable(tree))), 'SOLVER_INTERNAL', 'a callable tree');
  assert.doesNotThrow(() => bindTree(kernelSpot, tree));
  // A list of decisions other than the spot's: shorter, longer, or none.
  const { decisions } = tree;
  for (const [label, list] of [['in another order', [decisions[1], decisions[0], ...decisions.slice(2)]], ['one of another tree', [...decisions.slice(0, -1), { ...decisions.at(-1), id: -1 }]], ['one as text', [...decisions.slice(0, -1), String(decisions.at(-1))]],
    ['shorter', decisions.slice(1)], ['longer', [...decisions, decisions[0]]], ['an object', { length: decisions.length }], ['none', undefined]]) {
    refused(tree, 'decisions', list, `decisions: ${label}`);
  }
  assert.doesNotThrow(() => bindTree(kernelSpot, tree), 'every field was put back');
  // A spot that is none is refused as one, not compared with.
  for (const none of [null, undefined, {}, { ...kernelSpot, description: undefined }, { ...kernelSpot, pot: 20 }]) assert.equal(codeOf(() => bindTree(none, tree)), 'SOLVER_SPEC_INVALID');
  for (const none of [null, undefined, {}, { root: null }, 'tree']) assert.equal(codeOf(() => bindTree(kernelSpot, none)), 'SOLVER_INTERNAL');
});

test('two decisions of the same length may swap arrays: the binding follows the nodes, and the view answers as cfr.js', () => {
  const description = presetSpec('turn', 'light');
  const kernelSpot = prepareKernelSpot(description);
  const reference = referenceFor(kernelSpot, description);
  const viewTree = treeFor(kernelSpot, description);
  const view = createSolver({ tree: viewTree, board: kernelSpot.board, hands: kernelSpot.hands });
  const [a, b] = viewTree.decisions.filter((node) => node.regret.length === viewTree.decisions[1].regret.length && node.player === viewTree.decisions[1].player);
  [a.regret, b.regret] = [b.regret, a.regret];
  [a.sum, b.sum] = [b.sum, a.sum];
  const shared = createLocalSolver({ spot: kernelSpot, binding: bindStorage(kernelSpot, viewTree) });
  for (let it = 0; it < 4; it += 1) { reference.solver.iterate(); shared.solver.iterate(); }
  assert.ok(Object.is(view.exploitability(), reference.solver.exploitability()));
  const refNodes = reference.tree.decisions;
  viewTree.decisions.forEach((node, k) => {
    assert.ok(Buffer.from(view.averageStrategy(node).buffer).equals(Buffer.from(reference.solver.averageStrategy(refNodes[k]).buffer)), `node ${k}`);
  });
});

// ------------------------------------------------------------ fail-closed
test('a sum that starts below zero at nothing (-0) stays what cfr.js makes of it, bit for bit', () => {
  // A regret of -0 is no positive one, so its action is played with +0 and -0 + +0 is +0; taken for a share of the others
  // it would be 0 / total = -0 and leave the sum at -0. No solve leaves a -0 by itself, so the cells are written.
  const negative = (array) => array.map((x, i) => (i % 2 === 0 ? -0 : 1));
  for (const description of [ONE_RIVER, ONE_EACH, presetSpec('river', 'light')]) {
    const kernelSpot = prepareKernelSpot(description);
    const reference = referenceFor(kernelSpot, description);
    for (const node of reference.nodes) { node.regret.set(negative(node.regret)); node.sum.set(negative(node.sum)); }
    const before = referenceBytes(reference.nodes);
    reference.solver.iterate();
    const expected = referenceBytes(reference.nodes);
    for (const lanes of [null, 0, LANES]) {
      const paged = createLocalSolver({ spot: kernelSpot, lanes });
      const pages = paged.pages();
      for (const key of ['regrets', 'sums']) { let at = 0; for (const page of pages[key]) { page.set(new Float32Array(Uint8Array.from(before[key].subarray(at, at + page.byteLength)).buffer)); at += page.byteLength; } }
      const tree = treeFor(kernelSpot, description);
      createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands });
      for (const node of tree.decisions) { node.regret.set(negative(node.regret)); node.sum.set(negative(node.sum)); }
      const binding = bindStorage(kernelSpot, tree);
      paged.solver.iterate();
      createLocalSolver({ spot: kernelSpot, lanes, binding }).solver.iterate();
      for (const [label, got] of [['pages', kernelBytes(paged.pages())], ['shared', referenceBytes(binding.nodes)]]) {
        for (const key of ['regrets', 'sums']) assert.ok(got[key].equals(expected[key]), `${label}, lanes ${lanes}: ${key}`);
      }
    }
  }
  // Nor is it a share in the reach the upper part sends across the split, whichever strategy that is: the regrets are
  // asked where nothing was played (sums of 0), and the opponent's hands then reach a slot with +0 or more.
  const kernelSpot = prepareKernelSpot(SMALL_TURN);
  const utility = chipUtility(kernelSpot);
  const upper = createPart({ spot: kernelSpot, utility, role: 'upper' });
  // The first action of every decision -0, the others 1.
  const [T] = kernelSpot.templateSet.templates;
  const [L] = kernelSpot.layout.templates;
  const [regrets] = upper.pages().regrets;
  regrets.fill(1);
  for (let node = 0; node < T.size; node += 1) if (T.kind[node] === NODE.DECISION) regrets.fill(-0, L.cellOffset[node], L.cellOffset[node] + kernelSpot.layout.counts[T.player[node]]);
  const { slots } = planSplit(kernelSpot);
  for (const pl of [0, 1]) {
    for (const mode of [0, 1, 2]) {
      const reach = new Float64Array(slots * kernelSpot.hands[1 - pl].c1.length).fill(NaN);
      upper.begin(0);
      upper.topDown(pl, mode, reach);
      assert.ok(reach.some((x) => x === 0) && reach.some((x) => x > 0), `player ${pl}, mode ${mode}`);
      assert.ok(reach.every((x) => x > 0 || Object.is(x, 0)), `player ${pl}, mode ${mode}: ${reach}`);
    }
  }
});

test('a traversal that throws leaves the iteration uncounted and the solver broken; later calls are refused', () => {
  const kernelSpot = prepareKernelSpot(presetSpec('turn', 'light'));
  const utility = chipUtility(kernelSpot);
  const plan = planSplit(kernelSpot);
  const upper = createPart({ spot: kernelSpot, utility, role: 'upper' });
  const inner = sameThreadTransport({ spot: kernelSpot, plan, utility });
  let calls = 0;
  const transport = { sync: true, eval(step) { calls += 1; if (calls === 4) throw Object.assign(new Error('injected'), { code: 'SOLVER_TOO_LARGE' }); return inner.eval(step); } };
  const solver = createSplitSolver({ spot: kernelSpot, plan, upper, transport, utility });
  assert.equal(solver.iterate(), 1);
  // The second traversal of the second iteration fails.
  assert.equal(codeOf(() => solver.iterate()), 'SOLVER_TOO_LARGE');
  assert.equal(solver.iteration, 1);
  assert.equal(solver.broken.code, 'SOLVER_TOO_LARGE');
  assert.equal(codeOf(() => solver.iterate()), 'SOLVER_TOO_LARGE');
  assert.equal(codeOf(() => solver.exploitability()), 'SOLVER_TOO_LARGE');
  assert.equal(codeOf(() => solver.gameValue(0)), 'SOLVER_TOO_LARGE');
  assert.equal(calls, 4, 'nothing ran after the failure');
  // A river spot has no transport step: the upper part's own failure breaks it the same way.
  const river = prepareKernelSpot(presetSpec('river', 'light'));
  const riverUtility = chipUtility(river);
  const riverPlan = planSplit(river);
  const riverUpper = createPart({ spot: river, utility: riverUtility, role: 'upper' });
  const bottomUp = riverUpper.bottomUp.bind(riverUpper);
  riverUpper.bottomUp = (pl, mode, sums) => { if (pl === 1) throw new Error('not a kernel code'); return bottomUp(pl, mode, sums); };
  const riverSolver = createSplitSolver({ spot: river, plan: riverPlan, upper: riverUpper, transport: sameThreadTransport({ spot: river, plan: riverPlan, utility: riverUtility }), utility: riverUtility });
  assert.equal(codeOf(() => riverSolver.iterate()), 'SOLVER_INTERNAL');
  assert.equal(riverSolver.iteration, 0);
});

test('child values out of any traversal range break the split solve before the upper part sums them', () => {
  // The coordinator checks what a worker sends; the split solver checks what any transport gives it, too.
  const kernelSpot = prepareKernelSpot(presetSpec('turn', 'light'));
  const utility = chipUtility(kernelSpot);
  const plan = planSplit(kernelSpot);
  for (const value of [Number.MAX_VALUE, 1e50, Number.NaN, Number.NEGATIVE_INFINITY]) {
    const upper = createPart({ spot: kernelSpot, utility, role: 'upper' });
    const inner = sameThreadTransport({ spot: kernelSpot, plan, utility });
    let calls = 0;
    const transport = { sync: true, eval(step) { calls += 1; const outs = inner.eval(step); if (calls === 3) outs[0][outs[0].length - 1] = value; return outs; } };
    const solver = createSplitSolver({ spot: kernelSpot, plan, upper, transport, utility });
    assert.equal(solver.iterate(), 1);
    const before = Buffer.from(upper.pages().regrets[0].buffer).toString('base64');
    assert.equal(codeOf(() => solver.iterate()), 'SOLVER_INTERNAL', String(value));
    assert.equal(solver.iteration, 1);
    assert.equal(solver.broken.code, 'SOLVER_INTERNAL');
    assert.equal(codeOf(() => solver.exploitability()), 'SOLVER_INTERNAL');
    assert.equal(calls, 3, 'nothing ran after the failure');
    // The bad vector never reached the upper part's update of this traversal.
    assert.equal(Buffer.from(upper.pages().regrets[0].buffer).toString('base64'), before, `${value}: upper regrets unchanged`);
  }
  // Child vectors of the right shape and values on shared memory (they could change after the check), or an object
  // that only claims a Float64Array's prototype: refused before anything is summed.
  const claims = (outs) => outs.map((out) => Object.setPrototypeOf({ length: out.length }, Float64Array.prototype));
  const shares = (outs) => outs.map((out) => { const copy = new Float64Array(new SharedArrayBuffer(out.byteLength)); copy.set(out); return copy; });
  // A real vector whose own `length` hides its NaN from a loop over `length`.
  const hides = (outs) => { outs[0][0] = NaN; Object.defineProperty(outs[0], 'length', { value: 0 }); return outs; };
  // A list whose first vector reads as valid the first time only: read once, what is checked is what is summed.
  let reads = 0;
  const changes = (outs) => {
    const good = outs[0];
    const bad = good.slice().fill(NaN);
    Object.defineProperty(outs, 0, { get: () => { reads += 1; return reads % 2 === 1 ? good : bad; } });
    return outs;
  };
  const read = createSplitSolver({ spot: kernelSpot, plan, upper: createPart({ spot: kernelSpot, utility, role: 'upper' }), utility,
    transport: (() => { const inner = sameThreadTransport({ spot: kernelSpot, plan, utility }); return { sync: true, eval: (step) => { reads = 0; return changes(inner.eval(step)); } }; })() });
  const plain = createLocalSolver({ spot: kernelSpot });
  assert.equal(read.iterate(), 1);
  assert.equal(reads, 1, 'a vector is read once');
  plain.solver.iterate();
  assert.ok(Object.is(read.exploitability(), plain.solver.exploitability()));
  // Not a list, a list of another length, a vector of another length.
  const unlisted = (outs) => ({ 0: outs[0], length: 1 });
  const none = () => [];
  const extra = (outs) => [...outs, outs[0]];
  const short = (outs) => [outs[0].slice(1)];
  const long = (outs) => { const copy = new Float64Array(outs[0].length + 1); copy.set(outs[0]); return [copy]; };
  for (const change of [shares, claims, hides, unlisted, none, extra, short, long]) {
    const upper = createPart({ spot: kernelSpot, utility, role: 'upper' });
    const inner = sameThreadTransport({ spot: kernelSpot, plan, utility });
    const solver = createSplitSolver({ spot: kernelSpot, plan, upper, utility, transport: { sync: true, eval: (step) => change(inner.eval(step)) } });
    assert.throws(() => solver.iterate(), { code: 'SOLVER_INTERNAL', message: 'child vectors' }, change.name);
    assert.equal(solver.iteration, 0);
  }
  // The range is what a traversal can give at most, twice: that value is taken, the next one above it is not.
  assert.notEqual(kernelSpot.hands[0].c1.length, kernelSpot.hands[1].c1.length);
  for (const p of [0, 1]) {
    const top = 2 * utility.bound * kernelSpot.hands[1 - p].c1.length;
    const above = top * (1 + Number.EPSILON);
    assert.ok(above > top);
    for (const [value, code] of [[top, null], [-top, null], [above, 'SOLVER_INTERNAL'], [-above, 'SOLVER_INTERNAL']]) {
      const inner = sameThreadTransport({ spot: kernelSpot, plan, utility });
      const solver = createSplitSolver({ spot: kernelSpot, plan, upper: createPart({ spot: kernelSpot, utility, role: 'upper' }), utility,
        transport: { sync: true, eval: (step) => { const outs = inner.eval(step); if (step.pl === p) outs[0][0] = value; return outs; } } });
      assert.equal(codeOf(() => solver.gameValue(p)), code, `player ${p}: ${value}`);
    }
  }
});

test('a utility is taken as it was when it was checked: what its owner writes into it later changes no solve', () => {
  const spot = prepareKernelSpot(SMALL_RIVER);
  for (const kind of ['chip', 'general']) {
    for (const lanes of kind === 'chip' ? [0, LANES] : [null]) {
      const utility = kind === 'chip' ? chipUtility(spot) : generalUtility(spot, utilityTable(spot, CHIP));
      const reference = createLocalSolver({ spot, utility: kind === 'chip' ? chipUtility(spot) : generalUtility(spot, utilityTable(spot, CHIP)), lanes });
      const { solver, pages } = createLocalSolver({ spot, utility, lanes });
      for (const table of utility.tables) table.fill(NaN);
      for (let it = 0; it < 3; it += 1) { solver.iterate(); reference.solver.iterate(); }
      assert.ok(kernelBytes(pages()).regrets.equals(kernelBytes(reference.pages()).regrets), `${kind}, lanes ${lanes}`);
      assert.deepEqual(solver.exploitability(), reference.solver.exploitability());
    }
  }
  // The same when the table's memory is the solve's own shared storage, which the first traversal writes.
  for (const lanes of [0, LANES]) {
    const tree = treeFor(spot, SMALL_RIVER);
    createSolver({ tree, board: spot.board, hands: spot.hands });
    const own = chipUtility(spot);
    const [table] = own.tables;
    const [node] = tree.decisions;
    const buffer = new ArrayBuffer(8 * Math.ceil(Math.max(table.byteLength, 4 * node.regret.length) / 8));
    const over = new Float64Array(buffer, 0, table.length);
    over.set(table);
    node.regret = new Float32Array(buffer, 0, node.regret.length);
    const shared = createLocalSolver({ spot, utility: { ...own, tables: [over] }, binding: bindStorage(spot, tree), lanes });
    node.regret.fill(0);
    shared.solver.iterate();
    const plain = createLocalSolver({ spot, lanes });
    plain.solver.iterate();
    assert.deepEqual([...node.regret], [...plain.pages().regrets[0].subarray(0, node.regret.length)], `lanes ${lanes}`);
    assert.ok(Object.is(shared.solver.gameValue(0), plain.solver.gameValue(0)));
  }
});

test('every child vector is read before any is checked: reading one cannot change another that was already checked', () => {
  const kernelSpot = prepareKernelSpot(presetSpec('turn', 'light'));
  const utility = chipUtility(kernelSpot);
  const plan = planSplit(kernelSpot, { threads: 2 });
  assert.equal(plan.entries.length, 2);
  const upper = createPart({ spot: kernelSpot, utility, role: 'upper' });
  const transport = { sync: true, eval({ pl }) {
    const outs = plan.entries.map((list) => new Float64Array(list.length * kernelSpot.hands[pl].c1.length));
    const [first, second] = outs;
    Object.defineProperty(outs, 1, { get: () => { first[0] = NaN; return second; } });
    return outs;
  } };
  const solver = createSplitSolver({ spot: kernelSpot, plan, upper, transport, utility });
  assert.equal(codeOf(() => solver.iterate()), 'SOLVER_INTERNAL');
  assert.equal(solver.iteration, 0);
  assert.ok(upper.pages().regrets[0].every((value) => value === 0), 'nothing was summed');
  // Nor is an entry read again when it is checked: a second read would run the same code after the check of the first.
  const reads = [];
  const counted = { sync: true, eval({ pl }) {
    const outs = plan.entries.map((list) => new Float64Array(list.length * kernelSpot.hands[pl].c1.length));
    outs.forEach((out, h) => Object.defineProperty(outs, h, { get: () => { reads.push(h); return out; } }));
    return outs;
  } };
  assert.equal(createSplitSolver({ spot: kernelSpot, plan, upper: createPart({ spot: kernelSpot, utility, role: 'upper' }), transport: counted, utility }).iterate(), 1);
  assert.deepEqual(reads, [0, 1, 0, 1], 'one read of each list in each of the two traversals');
});

test('a solve refuses ranges that cannot be dealt together and a board of another street, as prepareKernelSpot does', () => {
  // A spot reaches createLocalSolver and the workers from outside, too: what prepareKernelSpot checked is checked there.
  const kernelSpot = prepareKernelSpot(ONE_EACH);
  const same = { ...kernelSpot, hands: [kernelSpot.hands[0], kernelSpot.hands[0]] };
  assert.equal(codeOf(() => createSolver({ tree: treeFor(kernelSpot, ONE_EACH), board: same.board, hands: same.hands })), 'SOLVER_RANGE_EMPTY');
  assert.equal(codeOf(() => createLocalSolver({ spot: same })), 'SOLVER_SPEC_INVALID');
  assert.equal(codeOf(() => prepareKernelSpot({ ...ONE_EACH, ranges: [{ KK: 1 }, { KK: 1 }] })), 'SOLVER_RANGE_EMPTY');
  // Weights whose sum is no number to divide by (a gap over it would read as 0, a solved spot), or that add up as text.
  for (const weightOf of [() => Infinity, () => NaN, (weight) => Array.from(weight, () => digits70)]) {
    const plan = planSplit(kernelSpot);
    const utility = chipUtility(kernelSpot);
    const upper = createPart({ spot: kernelSpot, utility, role: 'upper' });
    const spot = { ...kernelSpot, hands: kernelSpot.hands.map((hands) => ({ ...hands, weight: weightOf.length ? weightOf(hands.weight) : hands.weight.map(weightOf) })) };
    assert.equal(codeOf(() => createSplitSolver({ spot, plan, upper, transport: { sync: true }, utility })), 'SOLVER_SPEC_INVALID', String(weightOf));
    assert.equal(codeOf(() => createLocalSolver({ spot })), 'SOLVER_SPEC_INVALID', String(weightOf));
  }
  const river = prepareKernelSpot(SMALL_RIVER);
  for (const [name, spot] of [['turn', kernelSpot], ['river', river]]) {
    const free = spot.deck.find((card) => spot.hands.every(({ c1, c2 }) => !c1.includes(card) && !c2.includes(card)));
    for (const board of [spot.board.slice(0, -1), spot.board.slice(0, 2), [...spot.board, free]]) {
      assert.equal(codeOf(() => createLocalSolver({ spot: { ...spot, board } })), 'SOLVER_SPEC_INVALID', `${name}, a board of ${board.length}`);
    }
  }
  // An exit of the flop that leads to another flop (three cards would be dealt below the root), in a layout that fits it.
  const flop = prepareKernelSpot({ ...ONE_EACH, street: 'flop', board: ['Ks', '9d', '9c'], stack: 5 });
  const { templateSet: set, layout } = flop;
  const root = set.templates[set.root];
  assert.ok(root.exits > 1);
  const exitTemplate = root.exitTemplate.slice();
  exitTemplate[root.exits - 1] = set.templates.length;
  const longer = { ...flop, templateSet: { ...set, templates: [{ ...root, exitTemplate }, ...set.templates.slice(1), { ...root, id: set.templates.length }] },
    layout: { ...layout, templates: [...layout.templates, layout.templates[set.root]] } };
  for (const take of [(spot) => createLocalSolver({ spot }), (spot) => estimateKernelBytes(spot)]) assert.equal(codeOf(() => take(longer)), 'SOLVER_SPEC_INVALID', 'three cards below a flop');
});

test('a solve takes the board, the hands and the stakes of its spot once and checks them: no other way in, no change later', async () => {
  const description = { ...SMALL_RIVER, ranges: [{ AKs: 1 }, { QJs: 1 }] };
  const spot = prepareKernelSpot(description);
  const utility = chipUtility(spot);
  const plan = planSplit(spot);
  const upper = createPart({ spot, utility, role: 'upper' });
  const tree = treeFor(spot, description);
  createSolver({ tree, board: spot.board, hands: spot.hands });
  const nodes = bindTree(spot, tree);
  const entries = {
    part: (given) => createPart({ spot: given, utility, role: 'upper' }),
    split: (given) => createSplitSolver({ spot: given, plan, upper, transport: { sync: true }, utility }),
    local: (given) => createLocalSolver({ spot: given }),
    estimate: (given) => estimateKernelBytes(given),
    bind: (given) => bindTree(given, tree),
    seal: (given) => sealBinding(given, nodes),
  };
  for (const [name, take] of Object.entries(entries)) assert.doesNotThrow(() => take(spot), name);
  // Hands that are good ones, of another spot on the same board: the storage is laid out for other counts.
  const other = prepareKernelSpot({ ...description, ranges: [{ AA: 1 }, { QQ: 1 }] });
  assert.notDeepEqual(other.layout.counts, spot.layout.counts);
  const hand = (p, change) => ({ hands: spot.hands.map((own, q) => (q === p ? { ...own, ...change(own) } : own)) });
  const [first, ...rest] = spot.board;
  const left = spot.deck[0];
  const bad = [
    ['the hands of another spot', { hands: other.hands }],
    ['the layout of another spot', { layout: other.layout }],
    ['one hand too many for player 0', { hands: [other.hands[0], spot.hands[1]] }],
    ['one hand too many for player 1', { hands: [spot.hands[0], other.hands[1]] }],
    ...[0, 1].flatMap((p) => ['c1', 'c2', 'weight'].flatMap((key) => [
      [`player ${p}: ${key} one shorter`, hand(p, (own) => ({ [key]: own[key].slice(1) }))],
      [`player ${p}: ${key} one longer`, hand(p, (own) => { const copy = new own[key].constructor(own[key].length + 1); copy.set(own[key]); return { [key]: copy }; })],
      [`player ${p}: ${key} a list`, hand(p, (own) => ({ [key]: [...own[key]] }))],
      [`player ${p}: ${key} text`, hand(p, (own) => ({ [key]: Array.from(own[key], String) }))],
      [`player ${p}: ${key} on shared memory`, hand(p, (own) => { const copy = new own[key].constructor(new SharedArrayBuffer(own[key].byteLength)); copy.set(own[key]); return { [key]: copy }; })],
    ])),
    ['one player', { hands: [spot.hands[0]] }],
    ['three players', { hands: [...spot.hands, spot.hands[0]] }],
    ['hands that are no list', { hands: { ...spot.hands, length: 2 } }],
    ['no hands', { hands: [null, spot.hands[1]] }],
    ['a hole for the first hands', { hands: [, spot.hands[1]] }], // eslint-disable-line no-sparse-arrays
    ['a hole for the second hands', { hands: Object.assign(Array(2), [spot.hands[0]]) }],
    ['hands that are a function', { hands: [Object.assign(() => {}, spot.hands[0]), spot.hands[1]] }],
    ['a board card twice', { board: [rest[0], ...rest] }],
    ['a board card of the deck', { board: [left, ...rest] }],
    ['a board card missing', { board: rest }],
    ['a board card too many', { board: [...spot.board, left] }],
    ['a board card that is text', { board: [String(first), ...rest] }],
    ['a board with a hole', { board: [, ...rest] }], // eslint-disable-line no-sparse-arrays
    ['a board that is no list', { board: { ...spot.board, length: 5 } }],
    ['no board', { board: undefined }],
    // Fifty-two different cards, one of them none of the deck's.
    ...[[left, 52], [51, 52]].map(([card, other]) => [`a deck with ${other} in place of ${card}`, { templateSet: { ...spot.templateSet, deck: spot.templateSet.deck.map((own) => (own === card ? other : own)) } }]),
    ...[undefined, null, {}, { ...spot.templateSet, deck: [...spot.deck] }, { ...spot.templateSet, deck: undefined }].map((templateSet, k) => [`templates without a deck of their own ${k}`, { templateSet }]),
    ...[undefined, null, {}, { ...spot.layout, counts: { 0: 4, 1: 4, length: 2 } }, { ...spot.layout, counts: [4] }].map((layout, k) => [`a layout of no two counts ${k}`, { layout }]),
    ...['10', NaN, Infinity, -1, null, undefined, 0, 20].map((pot) => [`a pot of ${typeof pot} ${pot}`, { pot }]),
    ...['20', NaN, Infinity, -1, null, undefined, 0, 21].map((stack) => [`a stack of ${typeof stack} ${stack}`, { stack }]),
  ];
  for (const [label, change] of bad) {
    for (const [name, take] of Object.entries(entries)) assert.equal(codeOf(() => take({ ...spot, ...change })), 'SOLVER_SPEC_INVALID', `${name}: ${label}`);
    for (const threads of [0, 2]) {
      await assert.rejects(createWorkerSolver({ kernelSpot: { ...spot, ...change }, threads, createWorker: () => assert.fail('a worker was made') }), { code: 'SOLVER_SPEC_INVALID' }, `threads ${threads}: ${label}`);
    }
  }
  for (const none of [null, undefined, 5, Object.assign(() => {}, spot)]) {
    for (const [name, take] of Object.entries(entries)) assert.equal(codeOf(() => take(none)), 'SOLVER_SPEC_INVALID', `${name}: ${typeof none}`);
  }
  // The utility alone: the bound of a pot that is text is text.
  assert.equal(codeOf(() => checkUtility({ ...spot, pot: '10' }, chipUtility({ ...spot, pot: '10' }))), 'SOLVER_SPEC_INVALID');
  // Each of them is read once by whoever takes the spot (a second reading could be another one).
  const solvers = { local: entries.local, 'threads 0': (kernelSpot) => createWorkerSolver({ kernelSpot, threads: 0 }) };
  for (const [name, take] of Object.entries({ ...entries, ...solvers })) {
    const reads = { pot: 0, stack: 0, board: 0, hands: 0 };
    const counted = Object.defineProperties({ ...spot }, Object.fromEntries(Object.keys(reads).map((key) => [key, { get() { reads[key] += 1; return spot[key]; } }])));
    await take(counted);
    assert.deepEqual(reads, { pot: 1, stack: 1, board: 1, hands: 1 }, name);
  }
  // What is written into the spot once it was taken changes nothing, and the board is read by index.
  const solved = (given, after = () => {}) => {
    const local = createLocalSolver({ spot: given });
    after(given);
    for (let it = 0; it < 3; it += 1) local.solver.iterate();
    return [local.solver.exploitability(), local.solver.gameValue(0), kernelBytes(local.pages()).regrets.toString('hex')];
  };
  const turn = prepareKernelSpot(ONE_EACH);
  for (const base of [spot, turn]) {
    const want = solved(base);
    const fresh = () => copyOf(base);
    for (const [label, change] of [
      ['a board card gone', (given) => given.board.shift()],
      ['another board card', (given) => { given.board[0] = given.deck[0]; }],
      ['the hands emptied', (given) => given.hands.forEach((own) => { own.c1.fill(0); own.c2.fill(0); own.weight.fill(0); })],
      ['other hands', (given) => { given.hands.length = 0; }],
      ['their memory taken away', (given) => given.hands.forEach((own) => Object.values(own).forEach(({ buffer }) => structuredClone(buffer, { transfer: [buffer] })))],
      ['other stakes', (given) => { given.pot = NaN; given.stack = NaN; }],
      ['everything in it gone', (given) => ruin(given)],
    ]) assert.deepEqual(solved(fresh(), change), want, label);
    const own = fresh();
    own.board[Symbol.iterator] = function* four() { yield* base.board.slice(1); };
    assert.deepEqual(solved(own), want, 'a board that iterates over fewer cards');
    // A spot taken before has been in its taker's hands: it is taken like any other, and copied again.
    for (const p of [0, 1]) {
      for (const weight of [Infinity, NaN, 0]) {
        const taken = ownSpot(base);
        taken.hands[p].weight[0] = weight;
        for (const [name, take] of Object.entries({ part: entries.part, local: entries.local, estimate: entries.estimate, own: ownSpot })) {
          if (name === 'part' && base === turn) continue; // its utility is the river's
          assert.equal(codeOf(() => take(taken)), 'SOLVER_SPEC_INVALID', `${name}: a weight of ${weight} in a spot already taken`);
        }
        await assert.rejects(createWorkerSolver({ kernelSpot: taken, threads: 0 }), { code: 'SOLVER_SPEC_INVALID' });
      }
    }
    const listed = ownSpot(base);
    listed.hands[0] = { ...listed.hands[0], weight: Array.from(listed.hands[0].weight, () => digits70) };
    assert.equal(codeOf(() => createLocalSolver({ spot: listed })), 'SOLVER_SPEC_INVALID');
    assert.deepEqual(solved(ownSpot(base), (given) => { given.board[0] = base.deck[0]; given.hands[1].weight.fill(0.5); given.pot = 1; }), want, 'a taken spot, written into while it is solved');
  }
  // A range, or the deck, whose memory was taken away before: refused, with a code.
  for (const key of ['c1', 'c2', 'weight']) {
    for (const p of [0, 1]) {
      const given = { ...spot, hands: spot.hands.map(({ c1, c2, weight }) => ({ c1: c1.slice(), c2: c2.slice(), weight: weight.slice() })) };
      const { buffer } = given.hands[p][key];
      structuredClone(buffer, { transfer: [buffer] });
      for (const [name, take] of Object.entries(entries)) assert.equal(codeOf(() => take(given)), 'SOLVER_SPEC_INVALID', `${name}: ${key} of player ${p} taken away`);
    }
  }
  const deck = spot.templateSet.deck.slice();
  structuredClone(deck.buffer, { transfer: [deck.buffer] });
  for (const [name, take] of Object.entries(entries)) assert.equal(codeOf(() => take({ ...spot, templateSet: { ...spot.templateSet, deck } })), 'SOLVER_SPEC_INVALID', `${name}: the deck taken away`);
});

test('a spot is its description: one string for one game, from which every solve makes the rest again', () => {
  const check = { player: 0, kind: 'check' };
  const cases = [...['river', 'turn'].flatMap((street) => ['light', 'standard', 'big'].map((tree) => [presetSpec(street, tree)])),
    [ONE_EACH], [SMALL_RIVER], [SMALL_TURN], [{ ...ONE_EACH, street: 'flop', board: ['Ks', '9d', '9c'], stack: 5 }], [{ ...SMALL_RIVER, stack: 0 }],
    [{ ...SMALL_RIVER, line: [check] }], [{ ...SMALL_RIVER, line: [check], observed: { player: 1, kind: 'bet', to: 5 } }],
    [{ ...SMALL_RIVER, pot: 10.12345, stack: 100 / 3, ranges: [{ KK: 0.1, QQ: 1e-9 }, { AA: 1 / 3 }] }], [SMALL_RIVER, { rootState: { player: 1, checked: true } }], [SMALL_RIVER, { rootState: { player: 0, checked: false } }]];
  const seen = new Set();
  for (const [description, options] of cases) {
    const { focus, bytes, ...spot } = prepareKernelSpot(description, options);
    assert.equal(typeof spot.description, 'string');
    seen.add(spot.description);
    const again = readSpot(spot.description);
    assert.deepEqual(again.spot, spot);
    assert.deepEqual(ownSpot({ ...spot, focus, bytes }), spot);
    // The normal form describes itself: asked for again, the same game is the same string.
    assert.equal(describeSpot(again.normalized, JSON.parse(spot.description).rootState), spot.description);
    assert.equal(prepareKernelSpot(description, options).description, spot.description);
    // Nothing made for one solve is in another's hands.
    const parts = (value) => (typeof value !== 'object' || value === null ? [] : ArrayBuffer.isView(value) ? [value, value.buffer] : [value, ...Object.values(value).flatMap(parts)]);
    const mine = new Set(parts(spot));
    assert.ok(parts(ownSpot(spot)).every((part) => !mine.has(part)), spot.description);
  }
  // (The default root, named or not, is one game.)
  assert.equal(seen.size, cases.length - 1);
  // What is no description is refused, and so is one of a game that cannot be prepared, with the code it has there.
  const spot = prepareKernelSpot(SMALL_RIVER);
  const said = JSON.parse(spot.description);
  const entries = [(given) => ownSpot(given), (given) => createLocalSolver({ spot: given }), (given) => estimateKernelBytes(given), (given) => createPart({ spot: given, utility: chipUtility(spot), role: 'upper' })];
  for (const [description, code] of [...[undefined, null, 5, '', '{', '5', 'null', '[]', '{}', '"spot"', said, [spot.description], new String(spot.description)].map((none) => [none, 'SOLVER_SPEC_INVALID']),
    [JSON.stringify({ ...said, pot: -1 }), 'SOLVER_SPEC_INVALID'], [JSON.stringify({ ...said, street: 'preflop' }), 'SOLVER_SPEC_INVALID'], [JSON.stringify({ ...said, rootState: { player: 1, checked: false } }), 'SOLVER_SPEC_INVALID'],
    [JSON.stringify({ ...said, more: 1 }), 'SOLVER_SPEC_INVALID'],
    // The same game in other words: not its description.
    [`${spot.description} `, 'SOLVER_SPEC_INVALID'], [JSON.stringify({ ...said, pot: undefined, stack: undefined }).replace(/}$/, `,"stack":${said.stack},"pot":${said.pot}}`), 'SOLVER_SPEC_INVALID'],
    [JSON.stringify({ ...said, pot: said.pot + 1e-6 }), 'SOLVER_SPEC_INVALID'], [JSON.stringify({ ...said, rootState: null }), 'SOLVER_SPEC_INVALID'], [JSON.stringify({ ...said, ranges: [{}, { AA: 1 }] }), 'SOLVER_RANGE_EMPTY'], [JSON.stringify({ ...said, line: [{ player: 1, kind: 'check' }] }), 'SOLVER_LINE_INVALID'],
    // A line the betting allows that leads to no decision, or a line where there is none to make.
    [JSON.stringify({ ...said, line: [check, { player: 1, kind: 'check' }] }), 'SOLVER_LINE_INVALID'], [JSON.stringify({ ...said, stack: 0, line: [] }), 'SOLVER_LINE_INVALID'],
    [prepareKernelSpot({ ...SMALL_RIVER, pot: 11 }).description, 'SOLVER_SPEC_INVALID'], [prepareKernelSpot(SMALL_TURN).description, 'SOLVER_SPEC_INVALID']]) {
    for (const take of entries) assert.equal(codeOf(() => take({ ...spot, description })), code, String(description));
  }
  // Two hands of one combination each that share a card.
  const one = JSON.parse(prepareKernelSpot(ONE_EACH).description);
  assert.equal(codeOf(() => readSpot(JSON.stringify({ ...one, ranges: [one.ranges[0], one.ranges[0]] }))), 'SOLVER_RANGE_EMPTY');
});

test('a spot that says anything else than its description is refused, wherever it says it', () => {
  // Every value the spot is made of, changed in a copy and put back: the first and the last of a typed array's.
  const spot = prepareKernelSpot(SMALL_TURN);
  const given = copyOf(spot);
  const own = ownSpot(spot); // without what prepareKernelSpot adds for its caller
  let places = 0;
  const refused = (holder, key, value, label) => {
    const before = holder[key];
    holder[key] = value;
    assert.equal(codeOf(() => ownSpot(given)), 'SOLVER_SPEC_INVALID', label);
    holder[key] = before;
    places += 1;
  };
  (function walk(mine, theirs, path) {
    for (const key of Object.keys(mine)) {
      const value = theirs[key];
      const label = `${path}.${key}`;
      const others = typeof value === 'string' ? [`${value} `, new String(value)] : [String(value)]; // eslint-disable-line no-new-wrappers
      for (const none of [undefined, null, [value], ...others]) if (none !== value) refused(theirs, key, none, `${label}: ${none === null ? 'null' : typeof none}`);
      if (typeof value === 'number') refused(theirs, key, value + 1, label);
      else if (ArrayBuffer.isView(value)) {
        for (const at of new Set([0, value.length - 1])) if (at in value) refused(value, at, value[at] + 1, `${label}[${at}]`);
        const Same = value.constructor;
        const Other = Same === Float64Array ? Float32Array : Float64Array;
        const longer = new Same(value.length + 1);
        longer.set(value);
        const shared = new Same(new SharedArrayBuffer(value.byteLength));
        shared.set(value);
        const resizable = new Same(new ArrayBuffer(value.byteLength, { maxByteLength: value.byteLength + 8 }));
        resizable.set(value);
        const list = { longer, shared, resizable, 'a list': [...value], 'of another type': Other.from(value), 'with a length of its own': Object.defineProperty(value.slice(), 'length', { value: value.length }) };
        if (value.length > 0) { list.shorter = value.slice(1); list.gone = value.slice(); structuredClone(list.gone.buffer, { transfer: [list.gone.buffer] }); }
        for (const [what, array] of Object.entries(list)) refused(theirs, key, array, `${label}, ${what}`);
      } else if (typeof value === 'object' && value !== null) {
        if (Array.isArray(value)) {
          refused(theirs, key, [...value, value[0]], `${label}, longer`);
          refused(theirs, key, { ...value, length: value.length }, `${label}, no list`);
          if (value.length > 0) refused(theirs, key, value.slice(1), `${label}, shorter`);
        } else refused(theirs, key, Object.assign(() => {}, value), `${label}, a function`);
        walk(mine[key], value, label);
      }
    }
  })(own, given, '');
  assert.ok(places > 1000, `${places} places`);
  assert.deepEqual(ownSpot(given), own, 'every value was put back');
  // What else it carries is nobody's question, and what it is made of need not be of one piece.
  assert.deepEqual(ownSpot({ ...given, focus: 1, more: [] }), own);
  assert.deepEqual(ownSpot(Object.create(given)), own);
  // A value that reads as it should once and as another later is no part of what is solved.
  let reads = 0;
  const turning = Object.defineProperty({ ...given }, 'stack', { get() { reads += 1; return reads === 1 ? spot.stack : 0; } });
  assert.deepEqual([ownSpot(turning), reads], [own, 1]);
});

test('every field of a tree and of a utility table is read once: what was checked is what is taken', () => {
  // `value` with an accessor in place of everything in it, down to the numbers, counting how often each is read.
  const counted = (value, reads, path = '') => {
    for (const key of Object.keys(value)) {
      const own = value[key];
      const at = `${path}.${key}`;
      if (typeof own === 'object' && own !== null && !ArrayBuffer.isView(own) && !reads.has(own)) { reads.set(own, at); counted(own, reads, at); }
      reads.set(at, 0);
      Object.defineProperty(value, key, { get() { reads.set(at, reads.get(at) + 1); return own; }, enumerable: true, configurable: true });
    }
    return value;
  };
  const counts = (reads) => [...reads].filter(([, n]) => typeof n === 'number');
  const kernelSpot = prepareKernelSpot(SMALL_TURN);
  const tree = treeFor(kernelSpot, SMALL_TURN);
  for (const unread of ['terminals', 'chances']) delete tree[unread]; // counts of the tree's own, no part of it
  const reads = new Map();
  counted(tree, reads);
  assert.equal(bindTree(kernelSpot, tree).length, kernelSpot.layout.decisionInstances);
  assert.ok(counts(reads).length > 1000);
  assert.deepEqual(counts(reads).filter(([, n]) => n !== 1), []);
  const table = utilityTable(kernelSpot, CHIP);
  const want = generalUtility(kernelSpot, structuredClone(table));
  const read = new Map();
  assert.deepEqual(generalUtility(kernelSpot, counted(table, read)), want);
  assert.ok(counts(read).length > 50);
  assert.deepEqual(counts(read).filter(([, n]) => n !== 1), []);
});

test('listOf takes a list of exactly the length asked for, each entry read once by its index', () => {
  const list = [1, 2];
  assert.deepEqual(listOf(list, 2), [1, 2]);
  assert.notEqual(listOf(list, 2), list);
  assert.deepEqual(listOf([], 0), []);
  for (const length of [0, 1, 3, '2', undefined, NaN]) assert.equal(listOf(list, length), null, String(length));
  for (const none of [undefined, null, 'ab', { 0: 1, 1: 2, length: 2 }, Uint8Array.of(1, 2), Object.assign(() => {}, [1, 2])]) assert.equal(listOf(none, 2), null);
  // A hole is an entry: undefined, not skipped.
  assert.deepEqual(Object.keys(listOf([, 2], 2)), ['0', '1']); // eslint-disable-line no-sparse-arrays
  // A length that is only equal to a number.
  for (const length of ['2', [2], true]) assert.equal(listOf(new Proxy(list, { get: (target, key) => (key === 'length' ? length : target[key]) }), length === true ? 1 : 2), null);
  // Its own iterator is not asked.
  assert.deepEqual(listOf(Object.assign([1, 2], { [Symbol.iterator]: function* none() {} }), 2), [1, 2]); // eslint-disable-line no-empty-function
});

test('what a local solve shows of itself is a copy: writing into it changes no solve', () => {
  const run = (change) => {
    const spot = prepareKernelSpot(ONE_EACH);
    const local = createLocalSolver({ spot });
    change(local);
    assert.deepEqual([...spot.templateSet.deck], spot.deck, 'nor the spot it was made for');
    local.solver.iterate();
    return [local.solver.exploitability(), local.solver.gameValue(0), kernelBytes(local.pages()).regrets.toString('hex')];
  };
  const want = run(() => {});
  assert.deepEqual(run(({ plan }) => { plan.entryAt.fill(0); plan.cards.fill(0); plan.entries[0].length = 0; plan.slots = 0; plan.pageCells.slot.fill(0); }), want);
  assert.deepEqual(run(({ plan }) => ruin(plan)), want);
});

test('a river solve asks its transport nothing, and a best response below the strategy it answers is refused', () => {
  const river = prepareKernelSpot(presetSpec('river', 'light'));
  const plan = planSplit(river);
  const transport = { sync: true, eval: () => { throw new Error('nothing to ask'); } };
  const chips = chipUtility(river);
  const solver = createSplitSolver({ spot: river, plan, utility: chips, transport, upper: createPart({ spot: river, utility: chips, role: 'upper' }) });
  assert.equal(solver.iterate(), 1);
  assert.ok(solver.exploitability() > 0);
  assert.equal(codeOf(() => solver.gameValue(2)), 'SOLVER_SPEC_INVALID');
  for (const player of ['0', '1', false, true, '', [0], [1], -1, 0.5, NaN, null, undefined]) assert.equal(codeOf(() => solver.gameValue(player)), 'SOLVER_SPEC_INVALID', String(player));
  assert.equal(solver.broken, null, 'a player that is none does not break the solve');
  // An upper part that answers what it is told, per traversal: `best` in mode 1, `value` in mode 2.
  const { pairs } = solver;
  const told = (utility, best, value) => createSplitSolver({ spot: river, plan, utility, transport,
    upper: { begin() {}, topDown() {}, bottomUp: (pl, mode) => (mode === 1 ? best[pl] : value[pl]) * pairs } });
  const gapOf = (a, b) => told(chips, [a, b], [0, 0]).exploitability();
  assert.equal(gapOf(0.5, 1), 0.75);
  assert.ok(Object.is(gapOf(-1e-12, 0), 0), 'a rounding error below zero is zero');
  for (const [a, b] of [[-1, 0], [0, -1], [NaN, 0], [0, Infinity], [-1e-8, 0]]) assert.equal(codeOf(() => gapOf(a, b)), 'SOLVER_INTERNAL', `${a} ${b}`);
  const general = generalUtility(river, utilityTable(river, CHIP));
  const gainsOf = (best, value) => told(general, best, value).exploitability().gains;
  // Exactly at the tolerance is still a rounding error. One pair of hands, so what the upper part says is what counts.
  const one = prepareKernelSpot(ONE_RIVER);
  const onePlan = planSplit(one);
  const at = (utility, who, best, value = 0) => createSplitSolver({ spot: one, plan: onePlan, utility, transport,
    upper: { begin() {}, topDown() {}, bottomUp: (pl, mode) => (pl !== who ? 0 : mode === 1 ? best : value) } });
  assert.equal(at(chipUtility(one), 0, 0).pairs, 1);
  const edge = -2.000000004e-9;
  assert.equal(edge / 2, -1e-9 * (1 + Math.abs(edge)), 'the two sides are the same number');
  const generalEdge = -1.0000000010000002e-9;
  assert.equal(generalEdge, -1e-9 * (1 + Math.abs(generalEdge)), 'the two sides are the same number');
  const table = generalUtility(one, utilityTable(one, CHIP));
  const past = (x) => x * (1 + Number.EPSILON);
  for (const who of [0, 1]) {
    // Either player's number alone, then either term of a gain alone; the next number further out is refused.
    assert.ok(Object.is(at(chipUtility(one), who, edge).exploitability(), 0), `player ${who}`);
    assert.equal(codeOf(() => at(chipUtility(one), who, past(edge)).exploitability()), 'SOLVER_INTERNAL', `player ${who}`);
    for (const terms of [(x) => [x, 0], (x) => [0, -x]]) {
      assert.deepEqual(at(table, who, ...terms(generalEdge)).exploitability(), { gains: [0, 0] }, `player ${who}`);
      assert.equal(codeOf(() => at(table, who, ...terms(past(generalEdge))).exploitability()), 'SOLVER_INTERNAL', `player ${who}`);
    }
  }
  assert.deepEqual(gainsOf([1, 2], [0.5, 1]), [0.5, 1]);
  assert.ok(Object.is(gainsOf([1, 1 - 1e-12], [0, 1])[1], 0));
  for (const [best, value] of [[[0, 1], [1, 0]], [[1, 0], [0, 1]], [[NaN, 1], [0, 0]], [[1, Infinity], [0, 0]], [[1, 1], [0, 1 + 1e-7]]]) {
    assert.equal(codeOf(() => gainsOf(best, value)), 'SOLVER_INTERNAL', JSON.stringify([best, value]));
  }
});

test('breakWith marks the split solver broken from outside: the first error stays, every later call is refused unrun', () => {
  const kernelSpot = prepareKernelSpot(presetSpec('turn', 'light'));
  const utility = chipUtility(kernelSpot);
  const plan = planSplit(kernelSpot);
  const upper = createPart({ spot: kernelSpot, utility, role: 'upper' });
  const inner = sameThreadTransport({ spot: kernelSpot, plan, utility });
  let calls = 0;
  const transport = { sync: true, eval(step) { calls += 1; return inner.eval(step); } };
  const solver = createSplitSolver({ spot: kernelSpot, plan, upper, transport, utility });
  assert.equal(solver.iterate(), 1);
  const ran = calls;
  const lost = Object.assign(new Error('a worker exited'), { code: 'SOLVER_WORKER_FAILED' });
  solver.breakWith(lost);
  solver.breakWith(Object.assign(new Error('later'), { code: 'SOLVER_CLOSED' }));
  assert.deepEqual([solver.broken.code, solver.broken.message], ['SOLVER_WORKER_FAILED', 'a worker exited']);
  assert.equal(codeOf(() => solver.iterate()), 'SOLVER_WORKER_FAILED');
  assert.equal(codeOf(() => solver.exploitability()), 'SOLVER_WORKER_FAILED');
  assert.equal(codeOf(() => solver.gameValue(1)), 'SOLVER_WORKER_FAILED');
  assert.equal(solver.iteration, 1);
  // Nor does the storage's own memory, gone after it, take its place.
  const local = createLocalSolver({ spot: kernelSpot });
  const { regrets: [{ buffer }] } = local.pages();
  local.solver.breakWith(lost);
  structuredClone(buffer, { transfer: [buffer] });
  for (const call of [() => local.pages(), () => local.solver.iterate()]) assert.equal(codeOf(call), 'SOLVER_WORKER_FAILED');
  assert.equal(calls, ran, 'nothing ran after breakWith');
  // What is given out is a copy: changing it changes no later refusal.
  const given = [solver.broken];
  try { solver.iterate(); } catch (error) { given.push(error); }
  const failing = createSplitSolver({ spot: kernelSpot, plan, upper, transport: { sync: true, eval() { throw lost; } }, utility });
  assert.equal(failing.broken, null);
  try { failing.iterate(); } catch (error) { given.push(error); }
  assert.equal(given.length, 3);
  for (const error of given) { error.code = 'changed'; error.message = 'changed'; }
  for (const broken of [solver, failing]) {
    assert.deepEqual([broken.broken.code, broken.broken.message], ['SOLVER_WORKER_FAILED', 'a worker exited']);
    assert.equal(codeOf(() => broken.iterate()), 'SOLVER_WORKER_FAILED');
  }
});

test('threads 0: one operation at a time, a storage copy that later iterations do not touch, nothing after close', async () => {
  const kernelSpot = prepareKernelSpot(presetSpec('river', 'light'));
  const solver = await createWorkerSolver({ kernelSpot, threads: 0 });
  assert.equal(solver.role, 'local');
  // Every operation gives a promise, as with workers, though it ran in the call.
  const promised = await createWorkerSolver({ kernelSpot });
  assert.deepEqual([promised.role, promised.threads], ['local', 0], 'this thread, unless another number is asked for');
  for (const operation of ['iterate', 'exploitability', 'exportFinal', 'iterate', 'close']) {
    const result = promised[operation]();
    assert.ok(result instanceof Promise, operation);
    await result.catch(() => {});
  }
  await solver.iterate();
  const copy = solver.peekStorage();
  const before = kernelBytes(copy);
  await solver.iterate();
  await solver.iterate();
  assert.ok(kernelBytes(copy).regrets.equals(before.regrets) && kernelBytes(copy).sums.equals(before.sums), 'the copy did not change');
  assert.ok(!kernelBytes(solver.peekStorage()).regrets.equals(before.regrets), 'the solver did');
  assert.equal(solver.iteration, 3);
  const exported = await solver.exportFinal();
  assert.equal(solver.state, 'closed');
  assert.equal(exported.regrets.length, 1);
  await assert.rejects(solver.iterate(), { code: 'SOLVER_CLOSED' });
  await assert.rejects(solver.exploitability(), { code: 'SOLVER_CLOSED' });
  await assert.rejects(solver.exportFinal(), { code: 'SOLVER_CLOSED' });
  assert.equal(codeOf(() => solver.peekStorage()), 'SOLVER_CLOSED');
  assert.deepEqual(await solver.close(), { confirmed: true });
  const aborted = new AbortController();
  const other = await createWorkerSolver({ kernelSpot, threads: 0, signal: aborted.signal });
  aborted.abort();
  await assert.rejects(other.iterate(), { code: 'SOLVER_CLOSED' });
  assert.equal(other.state, 'closed');
});

// ------------------------------------------------------------ utility
const SMALL_RIVER = spec({ street: 'river', board: ['2c', '7d', '9h', '3s', '4c'], pot: 10, stack: 20,
  ranges: [{ KK: 1, QQ: 0.5, '87s': 1 }, { AA: 1, QQ: 1, JTs: 0.5, '65s': 1 }], tree: { bet: [0.5, 1], raise: [0.6], maxRaises: 1 } });
const SMALL_TURN = spec({ street: 'turn', board: ['Ks', 'Kh', '9d', '4c'], pot: 6, stack: 9,
  ranges: [{ AA: 1, QJs: 1 }, { KQs: 1, 44: 1 }], tree: { bet: [0.75], raise: [], maxRaises: 0 } });

// Each player's share of 100 chips after the hand.
const SHARE = {
  fold: (amount, folder, p) => (50 + CHIP.fold(amount, folder, p)) / 100,
  showdown: (amount) => ({ win: (50 + amount) / 100, lose: (50 - amount) / 100, tie: 0.5 }),
};

function solveWith(description, table, iterations) {
  const kernelSpot = prepareKernelSpot(description);
  const utility = table ? generalUtility(kernelSpot, table(kernelSpot)) : chipUtility(kernelSpot);
  const local = createLocalSolver({ spot: kernelSpot, utility });
  for (let it = 0; it < iterations; it += 1) local.solver.iterate();
  return { kernelSpot, local };
}

test('chip EV given as a general table: the same storage bits as cfr.js, and per-player gains as an enumeration says', () => {
  for (const description of [SMALL_RIVER, SMALL_TURN]) {
    const kernelSpot = prepareKernelSpot(description);
    const reference = referenceFor(kernelSpot, description);
    const { local } = solveWith(description, (spot) => utilityTable(spot, CHIP), 0);
    for (let it = 1; it <= 12; it += 1) { reference.solver.iterate(); local.solver.iterate(); }
    const expected = referenceBytes(reference.nodes);
    const got = kernelBytes(local.pages());
    assert.ok(got.regrets.equals(expected.regrets) && got.sums.equals(expected.sums), 'storage');
    const { gains } = local.solver.exploitability();
    const tree = treeFor(kernelSpot, description);
    const values = enumerateValues({ tree, hands: kernelSpot.hands, board: kernelSpot.board, strategyOf: strategyFromPages(kernelSpot, tree, local.pages()),
      utilityOf: utilityOfNode(CHIP) });
    for (const p of [0, 1]) {
      const want = values.best[p] - values.value[p];
      assert.ok(gains[p] > 0 && Math.abs(gains[p] - want) <= 1e-9 * (1 + Math.abs(values.best[p])), `gain ${p}: ${gains[p]} vs ${want}`);
      assert.ok(Math.abs(local.solver.gameValue(p) - values.value[p]) <= 1e-9 * (1 + Math.abs(values.value[p])), `value ${p}`);
    }
    // The mean of the two gains is cfr.js's gap up to the order of the additions.
    assert.ok(Math.abs((gains[0] + gains[1]) / 2 - reference.solver.exploitability()) < 1e-9);
  }
});

test('a general utility with ties: gains and values as an enumeration says, every gain not negative', () => {
  // Not zero-sum: the winner gets the pot, a tie gives both a share of 0.4 of it, a fold costs only half of what
  // the folder put in.
  const odd = {
    fold: (amount, folder, p) => (folder === p ? -amount / 2 : amount),
    showdown: (amount) => ({ win: amount, lose: -amount, tie: 0.4 * amount }),
  };
  const ties = spec({ street: 'river', board: ['2c', '3d', '4h', '5s', '9c'], pot: 7, stack: 6,
    ranges: [{ A6s: 1, 66: 0.3, KQo: 1, 77: 1 }, { A6o: 0.5, 66: 1, 88: 1, KJs: 0.25 }], tree: { bet: [0.75], raise: [0.6], maxRaises: 1 } });
  // Each player's own values differ: a mix-up of the two players at a fold or a showdown changes the numbers.
  const skewed = {
    fold: (amount, folder, p) => (folder === p ? -amount / 2 - p : amount + 2 * p),
    showdown: (amount, p) => ({ win: amount + 3 * p, lose: -amount + p, tie: 0.4 * amount - p }),
  };
  // The first hand of both players is the same two cards: a hand's own copy is left out of its ties from index 0 on.
  const twins = { ...ties, ranges: [{ KK: 1, 77: 1, 66: 0.3 }, { KK: 1, 88: 1, 66: 0.5 }] };
  const first = prepareKernelSpot(twins).hands.map(({ c1, c2 }) => [c1[0], c2[0]]);
  assert.deepEqual(first[0], first[1]);
  for (const [description, utility] of [[ties, odd], [SMALL_TURN, odd], [ties, skewed], [SMALL_TURN, skewed], [twins, odd], [twins, skewed]]) {
    const { kernelSpot, local } = solveWith(description, (spot) => utilityTable(spot, utility), 9);
    const { gains } = local.solver.exploitability();
    const tree = treeFor(kernelSpot, description);
    const values = enumerateValues({ tree, hands: kernelSpot.hands, board: kernelSpot.board, strategyOf: strategyFromPages(kernelSpot, tree, local.pages()),
      utilityOf: utilityOfNode(utility) });
    for (const p of [0, 1]) {
      assert.ok(gains[p] >= 0);
      assert.ok(Math.abs(gains[p] - (values.best[p] - values.value[p])) <= 1e-9 * (1 + Math.abs(values.best[p])), `gain ${p}`);
      assert.ok(Math.abs(local.solver.gameValue(p) - values.value[p]) <= 1e-9 * (1 + Math.abs(values.value[p])), `value ${p}`);
    }
    assert.ok(Math.abs(local.solver.gameValue(0) + local.solver.gameValue(1)) > 1e-3, 'the game is not zero-sum');
  }
});

test('a zero utility has gains of exactly zero; a constant one, zero up to rounding', () => {
  const { local } = solveWith(SMALL_RIVER, (spot) => utilityTable(spot, { fold: () => 0, showdown: () => ({ win: 0, lose: 0, tie: 0 }) }), 5);
  assert.deepEqual(local.solver.exploitability(), { gains: [0, 0] });
  const { local: constant } = solveWith(SMALL_TURN, (spot) => utilityTable(spot, { fold: () => 1, showdown: () => ({ win: 1, lose: 1, tie: 1 }) }), 5);
  const { gains } = constant.solver.exploitability();
  assert.ok(gains.every((gain) => gain >= 0 && gain < 1e-12), JSON.stringify(gains));
});

test('a winner-take-all share of the chips (an affine map of chip EV) plays the chip EV strategy', () => {
  // Each player's share of 100 chips after the hand: (50 + chip result) / 100. The offset adds the same amount to
  // every action's value and the scale does not change regret matching, so the strategies differ only by rounding:
  // within the G1 tolerance (reach-weighted strategy difference at most 1%). A game with more than one equilibrium
  // is not a test of that (an exact zero regret rounds differently and the averages settle on another
  // equilibrium); these two settle on one.
  const mixed = spec({ street: 'turn', board: ['Ks', '9d', '4c', '7h'], pot: 10, stack: 20,
    ranges: [{ AA: 1, KQs: 1, T9s: 0.5, '76s': 1, 99: 1 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1, JTs: 1 }], tree: { bet: [0.5, 1], raise: [0.6], maxRaises: 1 } });
  for (const description of [SMALL_RIVER, mixed]) {
    const chip = solveWith(description, null, 40);
    const shares = solveWith(description, (spot) => utilityTable(spot, SHARE), 40);
    const tree = treeFor(chip.kernelSpot, description);
    const difference = strategyDifference(tree, chip.kernelSpot.hands, strategyFromPages(chip.kernelSpot, tree, chip.local.pages()),
      strategyFromPages(shares.kernelSpot, tree, shares.local.pages()));
    assert.ok(difference <= 0.01, `reach-weighted strategy difference ${difference}`);
  }
});

test('under the share utility every gain is a hundredth of the chip EV gain of the same strategies', () => {
  // Any strategies, an equilibrium or not: best response and value both move by the same offset and scale.
  for (const description of [SMALL_TURN, SMALL_RIVER]) {
    const { kernelSpot, local } = solveWith(description, (spot) => utilityTable(spot, SHARE), 7);
    const { gains } = local.solver.exploitability();
    const tree = treeFor(kernelSpot, description);
    const chip = enumerateValues({ tree, hands: kernelSpot.hands, board: kernelSpot.board, strategyOf: strategyFromPages(kernelSpot, tree, local.pages()),
      utilityOf: utilityOfNode(CHIP) });
    for (const p of [0, 1]) {
      const want = (chip.best[p] - chip.value[p]) / 100;
      assert.ok(want > 0 && Math.abs(gains[p] - want) <= 1e-9, `gain ${p}: ${gains[p]} vs ${want}`);
    }
  }
});

test('a spot is prepared at its own estimate and refused one byte below it', () => {
  const { bytes } = prepareKernelSpot(SMALL_TURN);
  assert.ok(bytes > 0);
  assert.equal(prepareKernelSpot(SMALL_TURN, { maxBytes: bytes }).bytes, bytes);
  assert.equal(prepareKernelSpot(SMALL_TURN, { maxBytes: bytes + 1 }).bytes, bytes);
  assert.equal(codeOf(() => prepareKernelSpot(SMALL_TURN, { maxBytes: bytes - 1 })), 'SOLVER_TOO_LARGE');
});

test('a general table is checked: its shape, finite values, at most UTILITY_LIMIT', () => {
  const kernelSpot = prepareKernelSpot(SMALL_RIVER);
  const good = utilityTable(kernelSpot, CHIP);
  assert.doesNotThrow(() => generalUtility(kernelSpot, good));
  const edit = (change) => { const copy = structuredClone(good); change(copy.templates[0]); return copy; };
  const bad = [
    null,
    { templates: [] },
    edit((rows) => rows.pop()),
    edit((rows) => rows.push({ u: [0, 0] })),
    edit((rows) => { rows[rows.findIndex((row) => row.u)] = { win: [0, 0], lose: [0, 0], tie: [0, 0] }; }),
    edit((rows) => { rows[rows.findIndex((row) => row.u)].u = [NaN, 0]; }),
    edit((rows) => { rows[rows.findIndex((row) => row.u)].u = [0, Infinity]; }),
    edit((rows) => { rows[rows.findIndex((row) => row.u)].u = [UTILITY_LIMIT * 1.0001, 0]; }),
    edit((rows) => { rows[rows.findIndex((row) => row.win)].tie = [0]; }),
    edit((rows) => { rows[rows.findIndex((row) => row.win)].extra = 1; }),
    edit((rows) => { rows[rows.findIndex((row) => row.u)].extra = 1; }),
    edit((rows) => { rows[0] = null; }),
    edit((rows) => { rows[0] = undefined; }),
    edit((rows) => { rows[0] = 'u'; }),
    // Not a table, or lists that only look like one.
    undefined, 5, {}, { templates: null },
    { templates: { ...good.templates, length: good.templates.length } },
    { templates: [{ ...good.templates[0], length: good.templates[0].length }] },
    { templates: [...good.templates, good.templates[0]] },
    edit((rows) => { rows[rows.findIndex((row) => row.win)].lose = ['1', 0]; }),
    // Two values that are no pair: an object with a length, a list of three.
    edit((rows) => { rows[rows.findIndex((row) => row.u)].u = { 0: 0, 1: 0, length: 2 }; }),
    edit((rows) => { rows[rows.findIndex((row) => row.win)].tie = [0, 0, 0]; }),
    // A pair with a hole keeps its length: each of its two values is checked, not only the ones it holds.
    edit((rows) => { rows[rows.findIndex((row) => row.u)].u = [, 0]; }),
    edit((rows) => { rows[rows.findIndex((row) => row.win)].win = [0, ,]; }),
    edit((rows) => { const row = rows[rows.findIndex((r) => r.win)]; delete row.tie[0]; }),
  ];
  for (const table of bad) assert.equal(codeOf(() => generalUtility(kernelSpot, table)), 'SOLVER_SPEC_INVALID');
  // A pair that reads as valid once and as NaN afterwards: what is checked is what is compiled.
  const changing = edit((rows) => {
    const row = rows[rows.findIndex((r) => r.u)];
    const pair = row.u;
    let reads = 0;
    Object.defineProperty(row, 'u', { get: () => { reads += 1; return reads === 1 ? pair : [NaN, NaN]; }, enumerable: true });
  });
  const compiled = generalUtility(kernelSpot, changing);
  assert.ok(compiled.tables.every((table) => table.every((value) => Number.isFinite(value))));
  // The kernel's own check of a compiled utility (what a worker receives): tables on shared memory are refused, and
  // what it returns is a new utility of the values it read.
  const onShared = { ...compiled, tables: compiled.tables.map((table) => { const copy = new Float64Array(new SharedArrayBuffer(table.byteLength)); copy.set(table); return copy; }) };
  assert.equal(codeOf(() => checkUtility(kernelSpot, onShared)), 'SOLVER_SPEC_INVALID');
  const checked = checkUtility(kernelSpot, compiled);
  assert.notEqual(checked, compiled);
  assert.deepEqual(checked, compiled);
  // The bound is the kind's own: one that a utility brings along would widen every range check after it.
  const huge = { ...compiled, bound: 1e40, tables: compiled.tables.map((table) => table.map((value) => (value === 0 ? 0 : 1e40))) };
  for (const bad of [huge, { ...compiled, bound: 1e40 }, { ...compiled, bound: UTILITY_LIMIT / 2 }, { ...compiled, general: false }]) {
    assert.equal(codeOf(() => checkUtility(kernelSpot, bad)), 'SOLVER_SPEC_INVALID', `${bad.general} ${bad.bound}`);
  }
  const chips = chipUtility(kernelSpot);
  assert.deepEqual(checkUtility(kernelSpot, chips), chips);
  // Its six values at every node, the sign of a zero included (they are compared so): a table made outside this module.
  for (const spot of [kernelSpot, prepareKernelSpot(SMALL_TURN)]) {
    const tables = spot.templateSet.templates.map((T) => Float64Array.from(Array.from({ length: T.size }, (_, node) => {
      const a = T.amount[node];
      if (T.kind[node] !== NODE.FOLD) return [a, -a, 0, a, -a, 0];
      return T.player[node] === 0 ? [-a, 0, 0, a, 0, 0] : [a, 0, 0, -a, 0, 0];
    }).flat()));
    assert.deepEqual(checkUtility(spot, { general: false, bound: spot.pot + 2 * spot.stack, tables }).tables, tables);
    assert.deepEqual(chipUtility(spot).tables, tables);
  }
  // Not a utility, a kind that is no boolean, and tables that are not one per template of six values a node.
  const callable = (object) => Object.assign(() => {}, object);
  for (const none of [null, undefined, 5, 'chips', {}, callable(chips), callable(compiled)]) assert.equal(codeOf(() => checkUtility(kernelSpot, none)), 'SOLVER_SPEC_INVALID');
  for (const table of [callable(good), edit((rows) => { rows[0] = callable(rows[0]); })]) assert.equal(codeOf(() => generalUtility(kernelSpot, table)), 'SOLVER_SPEC_INVALID', 'a function');
  const [table] = compiled.tables;
  for (const change of [{ general: 1 }, { tables: { 0: table, length: 1 } }, { tables: [] }, { tables: [table, table] }, { tables: [null] },
    { tables: [table.slice(1)] }, { tables: [new Float64Array(table.length + 6)] }, { tables: [Float32Array.from(table)] }]) {
    assert.equal(codeOf(() => checkUtility(kernelSpot, { ...compiled, ...change })), 'SOLVER_SPEC_INVALID', Object.keys(change)[0]);
  }
  assert.equal(codeOf(() => checkUtility(kernelSpot, { ...chips, general: 0 })), 'SOLVER_SPEC_INVALID');
  for (const bad of [{ ...chips, bound: UTILITY_LIMIT }, { ...chips, bound: chips.bound * 2 }, { ...chips, general: true },
    { ...chips, tables: chips.tables.map((table) => table.map((value) => value * 8)) }]) {
    assert.equal(codeOf(() => checkUtility(kernelSpot, bad)), 'SOLVER_SPEC_INVALID', `chip ${bad.general} ${bad.bound}`);
  }
  // Chip EV is no choice: its tables are the spot's own. The lanes rely on what a win, a loss and a tie are there, so
  // any other values within the bound would give another answer with lanes than without.
  const showdown = kernelSpot.templateSet.templates[0].kind.indexOf(NODE.SHOWDOWN);
  assert.ok(chips.tables[0][6 * showdown + 1] < 0);
  const lossless = { ...chips, tables: chips.tables.map((values) => { const copy = values.slice(); copy[6 * showdown + 1] = 0; return copy; }) };
  assert.equal(codeOf(() => checkUtility(kernelSpot, lossless)), 'SOLVER_SPEC_INVALID');
  // The local solver checks what it is given like the workers do, and a bound that bounds nothing is none.
  const high = { ...chips, tables: chips.tables.map((values) => { const copy = values.slice(); copy[kernelSpot.templateSet.templates[0].kind.indexOf(NODE.FOLD) * 6] = 1e40; return copy; }) };
  for (const utility of [lossless, high, huge]) assert.equal(codeOf(() => createLocalSolver({ spot: kernelSpot, utility })), 'SOLVER_SPEC_INVALID');
  for (const stack of [Infinity, NaN, -kernelSpot.pot]) {
    const spot = { ...kernelSpot, stack };
    assert.equal(codeOf(() => checkUtility(spot, chipUtility(spot))), 'SOLVER_SPEC_INVALID', `a stack of ${stack}`);
  }
  // A bound that is the spot's only once it is converted (a pot given as text makes one), and a zero of the other sign.
  const worded = { ...kernelSpot, pot: String(kernelSpot.pot) };
  const { bound } = chipUtility(worded);
  assert.equal(typeof bound, 'string');
  for (const given of [bound, Number(bound)]) assert.equal(codeOf(() => checkUtility(worded, { ...chipUtility(worded), bound: given })), 'SOLVER_SPEC_INVALID', typeof given);
  const unsigned = { ...chips, tables: chips.tables.map((values) => values.map((value) => value + 0)) };
  assert.ok(chips.tables[0].some((value, i) => Object.is(value, -0) && Object.is(unsigned.tables[0][i], 0)));
  assert.equal(codeOf(() => checkUtility(kernelSpot, unsigned)), 'SOLVER_SPEC_INVALID', 'a zero of the other sign');
  // Nor is a bound of 0, though every amount of such a spot is within it.
  const { templateSet } = kernelSpot;
  const nothing = { ...kernelSpot, pot: 0, stack: 0, templateSet: { ...templateSet, templates: templateSet.templates.map((T) => ({ ...T, amount: T.amount.map(() => 0) })) } };
  assert.ok(chipUtility(nothing).tables.every((values) => values.every((value) => value === 0)));
  assert.equal(codeOf(() => checkUtility(nothing, chipUtility(nothing))), 'SOLVER_SPEC_INVALID', 'nothing to play for');
  // A general utility with the bound of its kind and one value past it.
  for (const value of [UTILITY_LIMIT * 2, -UTILITY_LIMIT * 2, Infinity, NaN]) {
    const past = { ...compiled, tables: compiled.tables.map((values) => { const copy = values.slice(); copy[copy.length - 1] = value; return copy; }) };
    assert.equal(codeOf(() => checkUtility(kernelSpot, past)), 'SOLVER_SPEC_INVALID', `one value of ${value}`);
  }
  // Every table is read before any is checked: reading one cannot change another that was already checked.
  const turn = prepareKernelSpot(SMALL_TURN);
  const own = chipUtility(turn);
  assert.ok(own.tables.length > 1);
  const last = own.tables.length - 1;
  const tables = own.tables.map((values) => values.slice());
  const lastTable = tables[last];
  Object.defineProperty(tables, last, { get: () => { tables[0][0] = NaN; return lastTable; } });
  assert.equal(codeOf(() => checkUtility(turn, { ...own, tables })), 'SOLVER_SPEC_INVALID');
  // Nor is one read again when it is checked.
  const tableReads = [];
  const counted = own.tables.slice();
  own.tables.forEach((values, t) => Object.defineProperty(counted, t, { get: () => { tableReads.push(t); return values; } }));
  assert.deepEqual(checkUtility(turn, { ...own, tables: counted }), own);
  assert.deepEqual(tableReads, own.tables.map((_, t) => t));
  // At the limit is accepted, by both checks.
  const atLimit = generalUtility(kernelSpot, edit((rows) => { rows[rows.findIndex((row) => row.u)].u = [UTILITY_LIMIT, -UTILITY_LIMIT]; }));
  assert.deepEqual(checkUtility(kernelSpot, atLimit), atLimit);
});

test('a part refuses a spot whose hands are malformed, a role that is none, a utility of other templates and lanes it has none for', () => {
  const kernelSpot = prepareKernelSpot(SMALL_RIVER);
  const utility = chipUtility(kernelSpot);
  const refused = (change, code) => assert.equal(codeOf(() => createPart({ spot: kernelSpot, utility, role: 'upper', ...change })), code, JSON.stringify(Object.keys(change)));
  assert.doesNotThrow(() => createPart({ spot: kernelSpot, utility, role: 'upper' }));
  // A shard nothing was given to holds nothing.
  assert.equal(createPart({ spot: kernelSpot, utility, role: 'shard' }).storageBytes, 0);
  refused({ role: 'whole' }, 'SOLVER_INTERNAL');
  refused({ role: undefined }, 'SOLVER_INTERNAL');
  refused({ utility: { ...utility, tables: [] } }, 'SOLVER_INTERNAL');
  refused({ utility: { ...utility, tables: [...utility.tables, utility.tables[0]] } }, 'SOLVER_INTERNAL');
  for (const lanes of [8, '4', [LANES], true, '0', false, '', [0]]) refused({ lanes }, 'SOLVER_SPEC_INVALID');
  assert.equal(codeOf(() => laneChoice(kernelSpot.templateSet.templates, undefined, false)), 'SOLVER_SPEC_INVALID');
  for (const role of [['upper'], ['shard'], new String('upper')]) refused({ role }, 'SOLVER_INTERNAL');
  refused({ utility: generalUtility(kernelSpot, utilityTable(kernelSpot, CHIP)), lanes: LANES }, 'SOLVER_SPEC_INVALID');
  // The hands of either player: none, or one that is no hand of this board.
  const none = { c1: new Uint8Array(0), c2: new Uint8Array(0), weight: new Float64Array(0) };
  for (const p of [0, 1]) {
    const withHands = (hands) => ({ ...kernelSpot, hands: kernelSpot.hands.map((own, q) => (q === p ? hands : own)) });
    refused({ spot: withHands(none) }, 'SOLVER_SPEC_INVALID');
    const { c1, c2, weight } = kernelSpot.hands[p];
    assert.ok(c1.length > 1);
    const change = (edit) => { const copy = { c1: c1.slice(), c2: c2.slice(), weight: weight.slice() }; edit(copy); return { spot: withHands(copy) }; };
    const free = kernelSpot.deck.filter((card) => ![...c1, ...c2].includes(card));
    const low = Math.min(...kernelSpot.board);
    const high = Math.max(...kernelSpot.board);
    assert.ok(free[0] < high && low < free[free.length - 1]);
    for (const [label, edit] of [
      ['the cards the other way round', (h) => { [h.c1[0], h.c2[0]] = [h.c2[0], h.c1[0]]; }],
      ['one card twice', (h) => { h.c2[0] = h.c1[0]; }],
      ['a card past the deck', (h) => { h.c2[0] = 52; }],
      ['the first card on the board', (h) => { h.c1[0] = low; h.c2[0] = free[free.length - 1]; }],
      ['the second card on the board', (h) => { h.c1[0] = free[0]; h.c2[0] = high; }],
      ['a hand listed twice', (h) => { h.c1[1] = h.c1[0]; h.c2[1] = h.c2[0]; }],
      ['no weight', (h) => { h.weight[0] = 0; }],
      ['a negative weight', (h) => { h.weight[0] = -0.5; }],
      ['a weight that is no number', (h) => { h.weight[0] = NaN; }],
      ['a weight over 1', (h) => { h.weight[0] = 1.5; }],
    ]) assert.equal(codeOf(() => createPart({ ...change(edit), utility, role: 'upper' })), 'SOLVER_SPEC_INVALID', `player ${p}: ${label}`);
  }
});

test('the key of a runout names its cards as a set, one key for each', () => {
  const keys = new Map();
  for (let a = 0; a < 52; a += 1) {
    keys.set(runoutKey([a]), [a]);
    for (let b = 0; b < a; b += 1) {
      assert.equal(runoutKey([a, b]), runoutKey([b, a]));
      keys.set(runoutKey([a, b]), [a, b]);
    }
  }
  keys.set(runoutKey([]), []);
  assert.equal(keys.size, 1 + 52 + (52 * 51) / 2);
  for (const key of keys.keys()) assert.ok(Number.isInteger(key) && key >= 0 && key < 53 + 52 * 52, String(key));
});

test('a hand that never reached a decision answers with its regrets there, as in cfr.js', () => {
  // A solve seldom leaves a strategy sum at zero, so the cells are written: some sums zero, some regrets negative.
  const description = presetSpec('turn', 'light');
  const kernelSpot = prepareKernelSpot(description);
  const tree = treeFor(kernelSpot, description);
  const view = createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands });
  const binding = bindStorage(kernelSpot, tree);
  const { solver } = createLocalSolver({ spot: kernelSpot, binding });
  let seed = 7;
  const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let k = 0; k < binding.regret.length; k += 1) {
    const cells = binding.regret[k].length;
    for (let i = 0; i < cells; i += 1) { binding.regret[k][i] = next() - 0.6; binding.sum[k][i] = next() < 0.8 ? 0 : next(); }
  }
  const gap = view.exploitability();
  const values = [0, 1].map((p) => view.gameValue(p));
  assert.ok(Object.is(solver.exploitability(), gap));
  for (const p of [0, 1]) assert.ok(Object.is(solver.gameValue(p), values[p]), `game value ${p}`);
  // The same cells in pages, where the cells of the next decision follow: each decision reads its own only.
  for (const lanes of [null, 0]) {
    const paged = createLocalSolver({ spot: kernelSpot, lanes });
    const pages = paged.pages();
    for (const [arrays, lists] of [[binding.regret, pages.regrets], [binding.sum, pages.sums]]) {
      let page = 0;
      let at = 0;
      for (const array of arrays) {
        if (at === lists[page].length) { page += 1; at = 0; }
        lists[page].set(array, at);
        at += array.length;
      }
      assert.deepEqual([page, at], [lists.length - 1, lists.at(-1).length], 'every cell is written');
    }
    assert.ok(Object.is(paged.solver.exploitability(), gap), `pages, lanes ${lanes}`);
    for (const p of [0, 1]) assert.ok(Object.is(paged.solver.gameValue(p), values[p]), `pages, lanes ${lanes}: game value ${p}`);
  }
});

test('every terminal carries what each player has in, as the betting to it says', () => {
  // A river of 10 with stacks of 20 and one bet size (half the pot, 5), no raise: each player may check, bet 5 or go
  // all in (20); a bet is called or folded.
  const description = spec({ street: 'river', board: ['2c', '7d', '9h', '3s', '4c'], pot: 10, stack: 20, ranges: [{ KK: 1 }, { AA: 1 }],
    tree: { bet: [0.5], raise: [], maxRaises: 0 } });
  const [terminals] = terminalsOf(prepareKernelSpot(description));
  const seen = terminals.map(({ type, folder, commit }) => `${type} ${folder} ${commit.join('/')}`).sort();
  assert.deepEqual(seen, [
    'fold 0 0/20', // IP all in, OOP folds
    'fold 0 0/5', // check, IP bets 5, OOP folds
    'fold 1 20/0', // OOP all in, IP folds
    'fold 1 5/0', // OOP bets 5, IP folds
    'showdown null 0/0', // check, check
    'showdown null 20/20', // an all in called, by either player
    'showdown null 20/20',
    'showdown null 5/5', // a bet of 5 called, by either player
    'showdown null 5/5',
  ]);
});

test('a called raise carries what both players have in, not what the last one called', () => {
  // A river of 10 with stacks of 100: a bet of 5, a raise to 25, a call.
  const description = spec({ street: 'river', board: ['2c', '7d', '9h', '3s', '4c'], pot: 10, stack: 100, ranges: [{ KK: 1 }, { AA: 1 }],
    tree: { bet: [0.5], raise: [1], maxRaises: 1 } });
  const [terminals] = terminalsOf(prepareKernelSpot(description));
  const seen = [...new Set(terminals.map(({ type, commit }) => `${type} ${commit.join('/')}`))].sort();
  assert.deepEqual(seen.filter((text) => text.startsWith('showdown')), ['showdown 0/0', 'showdown 25/25', 'showdown 5/5']);
  assert.ok(seen.includes('fold 25/5') && seen.includes('fold 5/25'), seen.join(', '));
});

test('a runout carries the all-in both players called, on the street it runs out to', () => {
  // A turn of 10 with stacks of 6: a bet of 5 or all in (6). A called all in runs the river out with 6 in each.
  const description = spec({ street: 'turn', board: ['2c', '7d', '9h', '3s'], pot: 10, stack: 6, ranges: [{ KK: 1 }, { AA: 1 }],
    tree: { bet: [0.5], raise: [], maxRaises: 0 } });
  const kernelSpot = prepareKernelSpot(description);
  const lists = terminalsOf(kernelSpot);
  const runouts = kernelSpot.templateSet.templates.map((T, t) => [T, t]).filter(([T]) => T.decisions === 0);
  assert.equal(runouts.length, 1);
  const [runout, at] = runouts[0];
  assert.deepEqual(lists[at].map(({ type, commit }) => `${type} ${commit.join('/')} ${runout.amount[lists[at][0].node]}`), ['showdown 6/6 11']);
});

test('automatic lanes: showdowns are batched in a block with three or more of them, folds never', () => {
  assert.deepEqual([LANES, LANE_THRESHOLDS], [4, { showdown: 3 }]);
  // Templates as laneChoice reads them: a river block (no exit) of one decision and the given terminals.
  const block = (folds, showdowns) => {
    const kind = new Uint8Array(1 + folds + showdowns);
    kind.fill(NODE.FOLD, 1, 1 + folds);
    kind.fill(NODE.SHOWDOWN, 1 + folds);
    return { exits: 0, decisions: 1, size: kind.length, kind };
  };
  const templates = [block(0, 3), block(0, 2), block(400, 0), block(400, 2), block(3, 6)];
  assert.deepEqual(laneChoice(templates, null, false), [{ fold: false, showdown: true }, null, null, null, { fold: false, showdown: true }]);
  assert.deepEqual(laneChoice(templates, LANES, false), templates.map(() => ({ fold: true, showdown: true })));
  assert.deepEqual(laneChoice(templates, 0, false), templates.map(() => null));
  // The river light preset's block has five showdowns (and four folds): chosen automatically, showdowns only.
  const local = createLocalSolver({ spot: prepareKernelSpot(presetSpec('river', 'light')) });
  assert.deepEqual(local.lanes, { forced: null, blocks: 1, fold: 0, showdown: 1 });
});

test('the lanes chosen are the lanes used: terminals swept in groups where they are batched, one by one where not', () => {
  // Showdowns swept one by one when lanes are chosen per block: what is left for a last group of fewer than three.
  const alone = new Map([[2, 2], [3, 0], [4, 0], [5, 1], [6, 2], [7, 0], [8, 0]]);
  for (const [count, kernelSpot] of SHOWDOWNS) for (const [lanes, fold, single] of [[0, false, count], [null, false, alone.get(count)], [LANES, true, 0]]) {
    const [T] = kernelSpot.templateSet.templates;
    const chips = chipUtility(kernelSpot);
    // What a traversal does in turn: a utility value it reads, by index; a card sum it starts (a fill), as null.
    const reads = [];
    const watched = (array, note) => new Proxy(array, { get(target, key) {
      if (typeof key === 'string' && /^[0-9]+$/.test(key)) reads.push(note(Number(key)));
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const part = createPart({ spot: kernelSpot, utility: { ...chips, tables: [watched(chips.tables[0], (index) => index)] }, lanes, role: 'upper' });
    reads.length = 0;
    part.begin(0);
    const stop = beforeCalls(...FILL, () => reads.push(null));
    try { part.bottomUp(0, 0, null); } finally { stop(); }
    // A fold alone starts a card sum before it reads its value; a group reads its values together.
    let run = [];
    let most = 0;
    for (const index of reads) {
      const node = index === null ? -1 : Math.floor(index / 6);
      if (T.kind[node] !== NODE.FOLD) { run = []; continue; }
      if (!run.includes(node)) run.push(node);
      most = Math.max(most, run.length);
    }
    if (T.kind.filter((k) => k === NODE.FOLD).length > 1) assert.equal(most > 1, fold, `lanes ${lanes}: ${most} folds together`);
    // A showdown alone reads what a loss and a tie are worth; a group needs what a win is worth only.
    const losses = reads.filter((index) => index !== null && T.kind[Math.floor(index / 6)] === NODE.SHOWDOWN && index % 3 !== 0);
    assert.equal(new Set(losses.map((index) => Math.floor(index / 6))).size, single, `${count} showdowns, lanes ${lanes}: swept one by one`);
  }
});

test('a part takes the traversals of its role only, in a mode there is', () => {
  const kernelSpot = prepareKernelSpot(presetSpec('turn', 'light'));
  const utility = chipUtility(kernelSpot);
  const upper = createPart({ spot: kernelSpot, utility, role: 'upper' });
  const shard = createPart({ spot: kernelSpot, utility, role: 'shard', entries: planSplit(kernelSpot).entries[0].slice(0, 1) });
  const slots = planSplit(kernelSpot).slots;
  const reach = new Float64Array(slots * kernelSpot.hands[1].c1.length);
  const sums = new Float64Array(slots * kernelSpot.hands[0].c1.length);
  const calls = { topDown: (part, mode) => part.topDown(0, mode, reach), bottomUp: (part, mode) => part.bottomUp(0, mode, sums), evaluate: (part, mode) => part.evaluate(0, mode, reach, sums) };
  for (const part of [upper, shard]) part.begin(0);
  for (const [name, call] of Object.entries(calls)) {
    const [own, other] = name === 'evaluate' ? [shard, upper] : [upper, shard];
    for (const mode of [0, 1, 2]) {
      assert.equal(codeOf(() => call(own, mode)), null, `${name} ${mode}`);
      assert.equal(codeOf(() => call(other, mode)), 'SOLVER_INTERNAL', `${name} on the other part`);
    }
    for (const mode of [3, -1, '0', '1', '2', '', false, true, [0], [1], [2], null, undefined]) assert.equal(codeOf(() => call(own, mode)), 'SOLVER_INTERNAL', `${name} mode ${mode}`);
  }
});

test('a slot sum and a part write their own cells only: a longer array keeps what lies after them', () => {
  const kernelSpot = prepareKernelSpot(ONE_EACH);
  const plan = planSplit(kernelSpot);
  const [entries] = plan.entries;
  for (let s = 0; s < plan.slots; s += 1) {
    const sums = new Float64Array((plan.slots + 1) * 2).fill(123);
    sumSlot(plan, [new Float64Array(entries.length * 2).fill(1)], 2, s, sums);
    assert.deepEqual([...sums], [...sums.keys()].map((i) => (i >> 1 === s ? plan.cards.length : 123)), `slot ${s}`);
  }
  const utility = chipUtility(kernelSpot);
  const upper = createPart({ spot: kernelSpot, utility, role: 'upper' });
  const shard = createPart({ spot: kernelSpot, utility, role: 'shard', entries });
  for (const pl of [0, 1]) {
    for (const part of [upper, shard]) part.begin(0);
    const reach = new Float64Array(plan.slots + 1).fill(123);
    upper.topDown(pl, 0, reach);
    assert.ok(reach.subarray(0, -1).every((value) => value >= 0 && value <= 1) && reach.at(-1) === 123);
    const outs = new Float64Array(entries.length + 1).fill(123);
    shard.evaluate(pl, 0, reach, outs);
    assert.ok(outs.subarray(0, -1).every((value) => Math.abs(value) <= utility.bound) && outs.at(-1) === 123);
  }
});

test('a split solve broken while a traversal waits on its transport does not count the iteration', async () => {
  const kernelSpot = prepareKernelSpot(presetSpec('turn', 'light'));
  const utility = chipUtility(kernelSpot);
  const plan = planSplit(kernelSpot);
  const upper = createPart({ spot: kernelSpot, utility, role: 'upper' });
  const inner = sameThreadTransport({ spot: kernelSpot, plan, utility });
  const closed = Object.assign(new Error('closed'), { code: 'SOLVER_CLOSED' });
  // The answer to the first (second) traversal has arrived and been taken; a close lands before the traversal
  // resumes. After the first, the second traversal must not even ask its transport.
  for (const at of [1, 2]) {
    let calls = 0;
    let solver = null;
    const transport = {
      sync: false,
      eval(step) {
        calls += 1;
        const outs = inner.eval(step);
        return Promise.resolve(outs).then((value) => { if (calls === at) solver.breakWith(closed); return value; });
      },
    };
    solver = createSplitSolver({ spot: kernelSpot, plan, upper: at === 1 ? upper : createPart({ spot: kernelSpot, utility, role: 'upper' }), transport, utility });
    await assert.rejects(solver.iterate(), (error) => error.code === 'SOLVER_CLOSED');
    assert.equal(solver.iteration, 0);
    assert.deepEqual([solver.broken.code, solver.broken.message], ['SOLVER_CLOSED', 'closed'], 'the first failure stays');
    await assert.rejects(solver.exploitability(), (error) => error.code === 'SOLVER_CLOSED');
    assert.equal(calls, at, `broken at ${at}: nothing ran after the failure`);
  }
  // A synchronous transport broken after its first answer: the same.
  let syncCalls = 0;
  let syncSolver = null;
  const syncInner = sameThreadTransport({ spot: kernelSpot, plan, utility });
  syncSolver = createSplitSolver({ spot: kernelSpot, plan, upper: createPart({ spot: kernelSpot, utility, role: 'upper' }), utility,
    transport: { sync: true, eval: (step) => { syncCalls += 1; const outs = syncInner.eval(step); syncSolver.breakWith(closed); return outs; } } });
  assert.equal(codeOf(() => syncSolver.iterate()), 'SOLVER_CLOSED');
  assert.equal(syncSolver.iteration, 0);
  assert.equal(syncCalls, 1);
  // Broken after the last wait, before the result is taken (here inside the upper part's last update): not counted.
  const lastUpper = createPart({ spot: kernelSpot, utility, role: 'upper' });
  const bottomUp = lastUpper.bottomUp.bind(lastUpper);
  let late = null;
  lastUpper.bottomUp = (pl, mode, sums) => { const value = bottomUp(pl, mode, sums); if (pl === 1) late.breakWith(closed); return value; };
  const lateInner = sameThreadTransport({ spot: kernelSpot, plan, utility });
  late = createSplitSolver({ spot: kernelSpot, plan, upper: lastUpper, utility,
    transport: { sync: false, eval: (step) => Promise.resolve(lateInner.eval(step)) } });
  await assert.rejects(late.iterate(), (error) => error.code === 'SOLVER_CLOSED');
  assert.equal(late.iteration, 0);
  // The same with a synchronous transport.
  const syncUpper = createPart({ spot: kernelSpot, utility, role: 'upper' });
  const syncBottomUp = syncUpper.bottomUp.bind(syncUpper);
  let syncLate = null;
  syncUpper.bottomUp = (pl, mode, sums) => { const value = syncBottomUp(pl, mode, sums); if (pl === 1) syncLate.breakWith(closed); return value; };
  syncLate = createSplitSolver({ spot: kernelSpot, plan, upper: syncUpper, utility, transport: sameThreadTransport({ spot: kernelSpot, plan, utility }) });
  assert.equal(codeOf(() => syncLate.iterate()), 'SOLVER_CLOSED');
  assert.equal(syncLate.iteration, 0);
  // Broken from outside, then the wait itself fails with another error: the first failure is the one kept.
  const other = Object.assign(new Error('the worker answered late'), { code: 'SOLVER_WORKER_FAILED' });
  let first = null;
  const otherInner = sameThreadTransport({ spot: kernelSpot, plan, utility });
  first = createSplitSolver({ spot: kernelSpot, plan, upper: createPart({ spot: kernelSpot, utility, role: 'upper' }), utility,
    transport: { sync: false, eval: (step) => { otherInner.eval(step); first.breakWith(closed); return Promise.reject(other); } } });
  await assert.rejects(first.iterate(), (error) => error.code === 'SOLVER_CLOSED');
  assert.deepEqual([first.broken.code, first.broken.message], ['SOLVER_CLOSED', 'closed']);
});

// How many times one iteration of a new solver calls FILL.
const fillsOf = (solverOf) => {
  const solver = solverOf();
  let calls = 0;
  const stop = beforeCalls(...FILL, (n) => { calls = n; });
  try { solver.iterate(); } finally { stop(); }
  return calls;
};

// Values a traversal (or a worker) can throw that are no errors with a message: converting the last five to text
// throws.
const ODD_THROWN = () => [undefined, null, 7, 'text', Object.create(null), { message: 7 }, { message: { toString: null, valueOf: null } }, Symbol('odd'),
  { get message() { throw new Error('a getter'); } }, new Proxy({}, { get() { throw new Error('a trap'); }, getPrototypeOf() { throw new Error('a trap'); } }),
  new Proxy(Object.assign(new Error('boom'), { code: 'SOLVER_INTERNAL' }), { get() { throw new Error('a trap'); } })];

test('a local solve that failed keeps its storage closed: pages() is refused with the failure, an allocation as too large', () => {
  const description = presetSpec('river', 'light');
  const kernelSpot = prepareKernelSpot(description);
  const perIteration = fillsOf(() => createLocalSolver({ spot: kernelSpot }).solver);
  assert.ok(perIteration >= 4);
  const cases = [[new Error('injected'), 'SOLVER_INTERNAL'], [new RangeError('Array buffer allocation failed'), 'SOLVER_TOO_LARGE'],
    ...ODD_THROWN().map((thrown) => [thrown, 'SOLVER_INTERNAL'])];
  for (const [thrown, code] of cases) {
    const tree = treeFor(kernelSpot, description);
    createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands });
    const binding = bindStorage(kernelSpot, tree);
    for (const shared of [null, binding]) {
      const local = createLocalSolver({ spot: kernelSpot, binding: shared });
      // At the iteration's last call: the first traversal has updated the storage then, the second has not.
      const stop = beforeCalls(...FILL, (n) => { if (n === perIteration) throw thrown; });
      try { assert.equal(codeOf(() => local.solver.iterate()), code); } finally { stop(); }
      assert.equal(local.solver.iteration, 0);
      // The failure is recorded whatever was thrown, as an error with a code and a string for a message.
      assert.equal(local.solver.broken.code, code);
      assert.equal(typeof local.solver.broken.message, 'string');
      // Nothing can run or be read afterwards, though what failed would work again.
      assert.equal(codeOf(() => local.solver.iterate()), code);
      assert.equal(codeOf(() => local.solver.gameValue(0)), code);
      assert.equal(codeOf(() => local.pages()), code);
      // The parts are not given out, only what they chose and hold: nothing else reads the storage.
      assert.deepEqual(Object.keys(local.parts.upper).sort(), ['engine', 'heaps', 'lanes', 'storageBytes']);
      assert.deepEqual(Object.keys(local.parts.shard).sort(), ['engine', 'heaps', 'lanes', 'storageBytes']);
      assert.ok(!Object.values(local).some((value) => typeof value?.bottomUp === 'function' || typeof value?.evaluate === 'function'));
    }
    assert.ok(binding.regret.some((array) => array.some((value) => value !== 0)), 'the failed iteration had updated the storage');
  }
});

test('threads 0: what is asked for while an operation runs is refused, and an abort inside one leaves it uncounted', async () => {
  const kernelSpot = prepareKernelSpot(presetSpec('river', 'light'));
  const perIteration = fillsOf(() => createLocalSolver({ spot: kernelSpot }).solver);
  // An operation in the middle of which `hook` runs: at the last call of an iteration (its first traversal has updated
  // its half of the storage by then), or at the first of another operation.
  const during = async (solver, operation, hook) => {
    const stop = beforeCalls(...FILL, (n) => { if (n === (operation === 'iterate' ? perIteration : 1)) hook(solver); });
    try { return await solver[operation](); } finally { stop(); }
  };
  const plain = await createWorkerSolver({ kernelSpot, threads: 0 });
  await plain.iterate();
  const asked = [];
  const solver = await createWorkerSolver({ kernelSpot, threads: 0 });
  assert.equal(await during(solver, 'iterate', (busy) => {
    assert.equal(busy.state, 'busy');
    assert.equal(codeOf(() => busy.peekStorage()), 'SOLVER_BUSY');
    for (const operation of ['iterate', 'exploitability', 'exportFinal']) asked.push(assert.rejects(busy[operation](), { code: 'SOLVER_BUSY' }, operation));
  }), 1);
  assert.equal(asked.length, 3);
  await Promise.all(asked);
  assert.equal(solver.state, 'ready');
  assert.ok(kernelBytes(solver.peekStorage()).regrets.equals(kernelBytes(plain.peekStorage()).regrets), 'what was refused changed nothing');
  assert.ok(Object.is(await solver.exploitability(), await plain.exploitability()));
  // An abort or a close() there: the operation is refused, its iteration not counted, the storage closed.
  // Also an abort the solve is not told of: its listener was taken off the signal.
  for (const way of ['abort', 'untold', 'close']) {
    for (const operation of ['iterate', 'exploitability']) {
      const controller = new AbortController();
      const ended = await createWorkerSolver({ kernelSpot, threads: 0, signal: controller.signal });
      if (way === 'untold') assert.equal(deafen(controller.signal), 1);
      await assert.rejects(during(ended, operation, (busy) => { if (way === 'close') void busy.close(); else controller.abort(); }), { code: 'SOLVER_CLOSED' }, `${way}: ${operation}`);
      assert.deepEqual([ended.iteration, ended.state], [0, 'closed']);
      assert.equal(codeOf(() => ended.peekStorage()), 'SOLVER_CLOSED');
    }
  }
  // The local solve below it gives no page while it runs, and none whose memory was taken away.
  const local = createLocalSolver({ spot: kernelSpot });
  const codes = new Set();
  const stop = beforeCalls(...FILL, () => codes.add(codeOf(() => local.pages())));
  try { assert.equal(local.solver.iterate(), 1); } finally { stop(); }
  assert.deepEqual([...codes], ['SOLVER_BUSY']);
  const { buffer } = local.pages().sums[0];
  structuredClone(buffer, { transfer: [buffer] });
  assert.equal(codeOf(() => local.pages()), 'SOLVER_INTERNAL');
  // Nor one when the solve is ended by the check made for it.
  let ending = false;
  const ended = createLocalSolver({ spot: kernelSpot, check() { if (ending) ended.solver.breakWith(Object.assign(new Error('ended'), { code: 'SOLVER_CLOSED' })); } });
  assert.equal(codeOf(() => ended.pages()), null);
  ending = true;
  assert.equal(codeOf(() => ended.pages()), 'SOLVER_CLOSED');
});

test('an allocation that fails while a solve is made is refused as too large, before any worker is made', async () => {
  const kernelSpot = prepareKernelSpot(ONE_EACH);
  const { Float32Array: own } = globalThis;
  for (const [threads, parts] of [[0, 1], [0, 2], [2, 1]]) {
    // The storage is the only Float32Array a solve makes: the first one, or the second part's.
    let made = 0;
    globalThis.Float32Array = new Proxy(own, { construct(target, args) { made += 1; if (made >= parts) throw new RangeError('Array buffer allocation failed'); return new target(...args); } });
    let start;
    try { start = createWorkerSolver({ kernelSpot, threads, createWorker: () => assert.fail('a worker was made') }); } finally { globalThis.Float32Array = own; }
    await assert.rejects(start, { code: 'SOLVER_TOO_LARGE', message: 'Array buffer allocation failed' }, `threads ${threads}`);
    assert.equal(made, parts);
  }
  // Nor one that fails as the storage is put together to be given out: the solve ends with it.
  const solver = await createWorkerSolver({ kernelSpot, threads: 0 });
  await solver.iterate();
  const stop = beforeCalls(Array.prototype, 'push', () => { throw new RangeError('Array buffer allocation failed'); });
  let given;
  try { given = solver.exportFinal(); } finally { stop(); }
  await assert.rejects(given, { code: 'SOLVER_TOO_LARGE', message: 'Array buffer allocation failed' });
  assert.equal(solver.state, 'broken');
  for (const operation of ['iterate', 'exploitability', 'exportFinal']) await assert.rejects(solver[operation](), { code: 'SOLVER_TOO_LARGE' }, operation);
  // Nor is what comes before the storage told otherwise: the spot made again, its utility, the estimate.
  const { Float64Array: wide } = globalThis;
  for (const threads of [0, 1, 2]) {
    globalThis.Float64Array = new Proxy(wide, { construct() { throw new RangeError('Array buffer allocation failed'); } });
    let start;
    try { start = createWorkerSolver({ kernelSpot, threads, createWorker: () => assert.fail('a worker was made') }); } finally { globalThis.Float64Array = wide; }
    await assert.rejects(start, { code: 'SOLVER_TOO_LARGE', message: 'Array buffer allocation failed' }, `threads ${threads}, before the storage`);
  }
});

test('the constants a solve and its estimate go by cannot be written to, nor what a solve says of its parts', () => {
  assert.deepEqual([KERNEL_LIMITS, UTILITY_LIMIT], [{ maxTemplateNodes: 1_000_000, maxBytes: 16 * 1024 ** 3 }, 1e6]);
  // What a prepared spot says it needs is what one solve in this thread does.
  const spot = prepareKernelSpot(ONE_EACH);
  assert.equal(spot.bytes, estimateKernelBytes(spot, { threads: 0 }).total);
  assert.notEqual(spot.bytes, estimateKernelBytes(spot, { threads: 1 }).total);
  const { parts } = createLocalSolver({ spot: prepareKernelSpot(ONE_EACH) });
  for (const [name, object] of Object.entries({ NODE, LANE_THRESHOLDS, KERNEL_LIMITS, BASE_BYTES, parts, upper: parts.upper, shard: parts.shard, lanes: parts.upper.lanes })) {
    assert.ok(Object.isFrozen(object), name);
  }
});

test('whatever is thrown is described without converting it: a code of the kernel stays, the rest is internal', () => {
  const odd = ODD_THROWN();
  assert.deepEqual(odd.map(textOf), odd.map((thrown) => (thrown === 'text' ? 'text' : '(no message)')));
  for (const thrown of odd) {
    const error = asCoded(thrown);
    assert.ok(error instanceof Error && error.code === 'SOLVER_INTERNAL' && typeof error.message === 'string');
  }
  const own = Object.assign(new Error('mine'), { code: 'SOLVER_WORKER_FAILED' });
  // Always a new error: one that was thrown can run code when it is read, however it looked when it was checked.
  assert.notEqual(asCoded(own), own);
  assert.deepEqual([asCoded(own).code, asCoded(own).message], ['SOLVER_WORKER_FAILED', 'mine']);
  assert.equal(asCoded(new RangeError('too long')).code, 'SOLVER_TOO_LARGE');
  // An allocation error that carries another package's code, and an object that only claims a kernel code.
  assert.equal(asCoded(Object.assign(new RangeError('x'), { code: 'ERR_OUT_OF_RANGE' })).code, 'SOLVER_TOO_LARGE');
  assert.equal(asCoded({ code: 'SOLVER_CLOSED', message: 'x' }).code, 'SOLVER_INTERNAL');
  // A code that is no string, though it converts to one of the kernel's, and one behind an accessor.
  for (const code of [['SOLVER_CLOSED'], { toString: () => 'SOLVER_CLOSED' }]) {
    assert.equal(asCoded(Object.assign(new Error('x'), { code })).code, 'SOLVER_INTERNAL');
  }
  assert.equal(asCoded(Object.defineProperty(new Error('x'), 'code', { get: () => 'SOLVER_CLOSED' })).code, 'SOLVER_INTERNAL');
  // One of the kernel's codes on an allocation error is what the kernel said it was.
  assert.equal(asCoded(Object.assign(new RangeError('x'), { code: 'SOLVER_CLOSED' })).code, 'SOLVER_CLOSED');
  // A kernel code with a message that is not a string keeps the code.
  const unreadable = Object.assign(new Error('x'), { code: 'SOLVER_TOO_LARGE', message: Symbol('x') });
  assert.deepEqual([asCoded(unreadable).code, asCoded(unreadable).message], ['SOLVER_TOO_LARGE', '(no message)']);
  // One without a message of its own (new Error() has none) keeps it too.
  const silent = Object.assign(new Error(), { code: 'SOLVER_TOO_LARGE' });
  assert.deepEqual([asCoded(silent).code, asCoded(silent).message], ['SOLVER_TOO_LARGE', '']);
  // breakWith takes whatever it is given the same way.
  const { solver } = createLocalSolver({ spot: prepareKernelSpot(presetSpec('river', 'light')) });
  solver.breakWith(Symbol('odd'));
  assert.equal(codeOf(() => solver.iterate()), 'SOLVER_INTERNAL');
});

test('plainTyped reads an ordinary typed array through its interface and its slots alike, or not at all', () => {
  assert.deepEqual(plainTyped(new Float64Array(3), 'Float64Array')?.length, 3);
  assert.equal(plainTyped(new Float32Array(3), 'Float64Array'), null);
  assert.equal(plainTyped(new (class extends Float64Array {})(3), 'Float64Array'), null);
  assert.equal(plainTyped(null, 'Float64Array'), null);
  // A property that is no member of the interface changes nothing about it.
  assert.equal(plainTyped(Object.assign(new Float64Array(3), { note: 1 }), 'Float64Array').length, 3);
  // An array whose memory went elsewhere, one of no cells too: it is no empty array.
  for (const length of [3, 0]) {
    const gone = new Float64Array(length);
    structuredClone(gone.buffer, { transfer: [gone.buffer] });
    assert.equal(plainTyped(gone, 'Float64Array'), null);
  }
  assert.equal(plainTyped(new Float64Array(0), 'Float64Array').length, 0);
  // A buffer whose length can still change, or that other threads can hold.
  for (const buffer of [new ArrayBuffer(24, { maxByteLength: 48 }), new ArrayBuffer(24, { maxByteLength: 24 }), new SharedArrayBuffer(24)]) {
    for (const array of [new Float64Array(buffer), new Float64Array(buffer, 0, 3)]) assert.equal(plainTyped(array, 'Float64Array'), null);
  }
});

test('the split solver runs one operation at a time: another asked for meanwhile is refused and changes nothing', async () => {
  const kernelSpot = prepareKernelSpot(ONE_EACH);
  const utility = chipUtility(kernelSpot);
  const plan = planSplit(kernelSpot);
  const reference = referenceFor(kernelSpot, ONE_EACH);
  const inner = sameThreadTransport({ spot: kernelSpot, plan, utility });
  const solver = createSplitSolver({ spot: kernelSpot, plan, utility, upper: createPart({ spot: kernelSpot, utility, role: 'upper' }),
    transport: { sync: false, eval: async (step) => inner.eval(step).map((out) => out.slice()) } });
  for (let it = 1; it <= 3; it += 1) {
    const first = solver.iterate();
    // All asked for at once, while the first waits on its transport.
    const others = [solver.iterate(), solver.exploitability(), solver.gameValue(0)];
    assert.equal(solver.broken, null, 'a solver at work is not a broken one');
    await Promise.all(others.map((other) => assert.rejects(other, { code: 'SOLVER_BUSY' })));
    assert.equal(await first, it);
    reference.solver.iterate();
    assert.equal(solver.iteration, it);
    assert.ok(Object.is(await solver.exploitability(), reference.solver.exploitability()), `exploitability after ${it}`);
    assert.ok(Object.is(await solver.gameValue(1), reference.solver.gameValue(1)), `game value after ${it}`);
  }
  assert.equal(solver.broken, null, 'a refusal does not break the solve');
  // A synchronous one entered again from its own transport; free again once the operation ended.
  const again = sameThreadTransport({ spot: kernelSpot, plan, utility });
  const codes = [];
  let synchronous = null;
  synchronous = createSplitSolver({ spot: kernelSpot, plan, utility, upper: createPart({ spot: kernelSpot, utility, role: 'upper' }),
    transport: { sync: true, eval: (step) => { codes.push(codeOf(() => synchronous.iterate())); return again.eval(step); } } });
  assert.equal(synchronous.iterate(), 1);
  assert.equal(synchronous.iterate(), 2);
  assert.ok(codes.length >= 4 && codes.every((code) => code === 'SOLVER_BUSY'));
  // Free again after a failure too: the refusal is then the failure, not a solver busy for ever.
  const failingTransport = { sync: false, eval: () => Promise.reject(new Error('injected')) };
  const failed = createSplitSolver({ spot: kernelSpot, plan, utility, upper: createPart({ spot: kernelSpot, utility, role: 'upper' }), transport: failingTransport });
  await assert.rejects(failed.iterate(), { code: 'SOLVER_INTERNAL' });
  await assert.rejects(failed.iterate(), { code: 'SOLVER_INTERNAL' });
});

test('a split has at most one holder per card, and none where the first street decides nothing', () => {
  const turn = prepareKernelSpot(ONE_EACH);
  const cards = turn.deck.length;
  assert.equal(cards, 48);
  for (const [threads, workers] of [[2, 2], [cards - 1, cards - 1], [cards, cards], [cards + 1, cards], [1000, cards]]) {
    const plan = planSplit(turn, { threads });
    assert.deepEqual([plan.split, plan.workers, plan.entries.length], [true, workers, workers], `threads ${threads}`);
    assert.ok(plan.entries.every((list) => list.length > 0), 'every worker has a card');
    // Card k is worker k mod W's, in the deck's order, and entryAt finds it there.
    plan.entries.forEach((list, holder) => list.forEach((entry, e) => {
      assert.equal(entry.cardIndex % workers, holder);
      assert.equal(plan.cards[entry.cardIndex], entry.card);
      assert.deepEqual([...plan.entryAt.subarray(2 * (entry.slot * cards + entry.cardIndex)).subarray(0, 2)], [holder, e]);
    }));
    assert.ok(plan.entries.every((list) => list.every((entry, e) => e === 0 || list[e - 1].cardIndex <= entry.cardIndex)));
  }
  for (const threads of [0, 1]) assert.deepEqual([planSplit(turn, { threads }).split, planSplit(turn, { threads }).workers], [false, 0]);
  // Both players all in before the turn card's betting: runouts to deal, nothing to decide.
  const allIn = prepareKernelSpot({ ...ONE_EACH, stack: 0 });
  for (const threads of [-1, 1.5, NaN, '2', null]) assert.equal(codeOf(() => planSplit(turn, { threads })), 'SOLVER_SPEC_INVALID', `threads ${threads}`);
  assert.equal(codeOf(() => sameThreadTransport({ spot: turn, plan: planSplit(turn, { threads: 2 }), utility: chipUtility(turn) })), 'SOLVER_INTERNAL', 'a split plan needs workers');
  // The fewest decisions and ways on a deciding street has (a tree has a bet size): two of each, after a check.
  const behind = prepareKernelSpot(ONE_EACH, { rootState: { player: 1, checked: true } });
  const [{ decisions, exits }] = behind.templateSet.templates;
  assert.deepEqual([decisions, exits], [2, 2]);
  assert.deepEqual([planSplit(behind, { threads: 2 }).split, planSplit(behind, { threads: 2 }).workers], [true, 2]);
  assert.deepEqual([planSplit(behind).threads, planSplit(behind).split, createLocalSolver({ spot: behind }).plan.threads], [0, false, 0]);
  const plan = planSplit(allIn, { threads: 4 });
  assert.ok(plan.slots > 0);
  assert.deepEqual([plan.split, plan.workers, plan.entries.length], [false, 0, 1]);
  // A river has no card to come.
  assert.equal(planSplit(prepareKernelSpot(presetSpec('river', 'light')), { threads: 4 }).split, false);
});

test('shared storage with the lanes off or forced is cfr.js bit for bit', () => {
  for (const description of [ONE_EACH, presetSpec('river', 'light')]) {
    const kernelSpot = prepareKernelSpot(description);
    const reference = referenceFor(kernelSpot, description);
    for (let it = 0; it < 4; it += 1) reference.solver.iterate();
    const expected = referenceBytes(reference.nodes);
    for (const lanes of [0, LANES]) {
      const tree = treeFor(kernelSpot, description);
      createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands });
      const binding = bindStorage(kernelSpot, tree);
      const shared = createLocalSolver({ spot: kernelSpot, binding, lanes });
      for (let it = 0; it < 4; it += 1) shared.solver.iterate();
      // It allocates no storage of its own, and says so.
      assert.deepEqual([shared.parts.upper.storageBytes, shared.parts.shard.storageBytes], [0, 0]);
      const bytes = (arrays) => Buffer.concat(arrays.map((a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength)));
      assert.ok(bytes(binding.regret).equals(expected.regrets) && bytes(binding.sum).equals(expected.sums), `lanes ${lanes}`);
    }
  }
});
