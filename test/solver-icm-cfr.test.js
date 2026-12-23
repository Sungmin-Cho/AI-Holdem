// cfr.js with a general utility (#445 PR-C): an ICM spot's turn and river answers come from cfr.js reading the kernel's
// storage, so cfr.js must compute with the ICM values exactly as the kernel does. Side by side, every regret and
// strategy-sum cell, the per-player gains, the game values and the values at a decision must be the same bits; the
// gains and values must be what an enumeration of every hand pair says; and the chip-EV path must not move.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSolver } from '../training/solver/cfr.js';
import { createLocalSolver } from '../training/solver/kernel-split.js';
import { bindStorage, bindTree, prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { generalUtility } from '../training/solver/kernel-utility.js';
import { icmModel } from '../training/solver/icm-table.js';
import { CHIP, enumerateValues, kernelBytes, referenceBytes, spec, strategyFromPages, treeFor, utilityOfNode, utilityTable }
  from './helpers/solver-kernel-fixtures.mjs';

const codeOf = (run) => { try { run(); } catch (error) { return error.code; } return null; };
const bitsOf = (a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength);

/** The model's values as the fixtures' per-player functions. */
function asFunctions(model) {
  return {
    fold: (amount, folder, p) => model.terminal('fold', folder, amount).u[p],
    showdown: (amount, p) => {
      const { win, lose, tie } = model.terminal('showdown', null, amount);
      return { win: win[p], lose: lose[p], tie: tie[p] };
    },
  };
}

// Three seats, two paid; the effective stack is the spot's. Seat 2 folded.
const icmOf = (description, stacks, payouts = [6500, 3500], seats = [0, 1]) => icmModel({ pot: description.pot, utility: { stacks, payouts, seats } });

const RIVER = spec({ street: 'river', board: ['2c', '7d', '9h', '3s', '4c'], pot: 10, stack: 20,
  ranges: [{ KK: 1, QQ: 0.5, '87s': 1, A5s: 1 }, { AA: 1, QQ: 1, JTs: 0.5, '65s': 1, '99': 1 }], tree: { bet: [0.5, 1], raise: [0.6], maxRaises: 1 } });
const RIVER_TIES = spec({ street: 'river', board: ['2c', '3d', '4h', '5s', '9c'], pot: 7.3, stack: 6,
  ranges: [{ A6s: 1, 66: 0.3, KQo: 1, A2s: 0.7, 77: 1 }, { A6o: 0.5, 66: 1, 88: 1, KJs: 0.25 }], tree: { bet: [0.33, 0.75], raise: [0.6], maxRaises: 2 } });
const TURN = spec({ street: 'turn', board: ['Ks', 'Kh', '9d', '4c'], pot: 6, stack: 9,
  ranges: [{ AA: 1, QJs: 1, '98s': 1 }, { KQs: 1, 44: 1, JTs: 1 }], tree: { bet: [0.75], raise: [0.6], maxRaises: 1 } });
const FLOP = spec({ street: 'flop', board: ['Ks', '9d', '4c'], pot: 5.5, stack: 5,
  ranges: [{ AA: 1, KQs: 1, T9s: 0.5, '76s': 1 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0 } });

const CASES = [
  // A bubble with the short stack in the hand (player 0 busts when it loses all in).
  ['river bubble', RIVER, [20, 31.5, 26]],
  // Player 1 covered by player 0, a structure that pays every place.
  ['river ties, three paid', RIVER_TIES, [9.25, 6, 14], [5000, 3000, 2000]],
  ['turn bubble', TURN, [9, 12, 40]],
  // Six seats, three paid: the players are seats 4 and 1.
  ['turn, six seats', TURN, [22, 9, 15, 30, 9.5, 18], [5000, 3000, 2000], [4, 1]],
  ['flop bubble', FLOP, [5, 7.5, 9]],
];

for (const [label, description, stacks, payouts, seats] of CASES) {
  test(`cfr.js with the ICM utility is the kernel bit for bit: ${label}`, () => {
    const model = icmOf(description, stacks, payouts, seats);
    const kernelSpot = prepareKernelSpot(description);
    const table = utilityTable(kernelSpot, asFunctions(model));
    const tree = treeFor(kernelSpot, description);
    const reference = createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands, utility: model });
    const nodes = bindTree(kernelSpot, tree);
    const local = createLocalSolver({ spot: kernelSpot, utility: generalUtility(kernelSpot, table) });
    // The kernel writing into a second tree's arrays, that tree read by cfr.js (the lab's turn and river view).
    const viewTree = treeFor(kernelSpot, description);
    const view = createSolver({ tree: viewTree, board: kernelSpot.board, hands: kernelSpot.hands, utility: model });
    const binding = bindStorage(kernelSpot, viewTree);
    const shared = createLocalSolver({ spot: kernelSpot, utility: generalUtility(kernelSpot, table), binding });
    for (let it = 1; it <= 12; it += 1) {
      reference.iterate();
      local.solver.iterate();
      shared.solver.iterate();
      if (it !== 1 && it !== 12) continue;
      const expected = referenceBytes(nodes);
      const got = kernelBytes(local.pages());
      assert.ok(got.regrets.equals(expected.regrets), `${label}: regrets after ${it}`);
      assert.ok(got.sums.equals(expected.sums), `${label}: strategy sums after ${it}`);
      const gains = reference.exploitability().gains;
      const kernelGains = local.solver.exploitability().gains;
      for (const p of [0, 1]) {
        assert.ok(Object.is(kernelGains[p], gains[p]), `${label}: gain ${p} after ${it}: ${kernelGains[p]} against ${gains[p]}`);
        assert.ok(Object.is(local.solver.gameValue(p), reference.gameValue(p)), `${label}: game value ${p} after ${it}`);
      }
      // The view answers from the kernel's cells as the reference does from its own.
      assert.deepEqual(view.exploitability().gains.map(String), gains.map(String), `${label}: view gains after ${it}`);
      const viewNodes = bindTree(kernelSpot, viewTree);
      viewNodes.forEach((node, k) => {
        assert.ok(bitsOf(view.averageStrategy(node)).equals(bitsOf(reference.averageStrategy(nodes[k]))), `${label}: average strategy ${k} after ${it}`);
      });
      for (const p of [0, 1]) {
        const opp = Float64Array.from(kernelSpot.hands[1 - p].weight);
        assert.ok(bitsOf(view.valuesAt(viewTree.root, p, opp, [])).equals(bitsOf(reference.valuesAt(tree.root, p, opp, []))), `${label}: values at the root after ${it}`);
      }
    }
  });
}

test('cfr.js with the ICM utility: gains and game values as an enumeration of every hand pair says; not zero-sum', () => {
  for (const [description, stacks] of [[RIVER, [20, 31.5, 26]], [RIVER_TIES, [9.25, 6, 14]]]) {
    const model = icmOf(description, stacks);
    const kernelSpot = prepareKernelSpot(description);
    const tree = treeFor(kernelSpot, description);
    const solver = createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands, utility: model });
    for (let it = 0; it < 9; it += 1) solver.iterate();
    const local = createLocalSolver({ spot: kernelSpot, utility: generalUtility(kernelSpot, utilityTable(kernelSpot, asFunctions(model))) });
    for (let it = 0; it < 9; it += 1) local.solver.iterate();
    const values = enumerateValues({ tree, hands: kernelSpot.hands, board: kernelSpot.board,
      strategyOf: strategyFromPages(kernelSpot, tree, local.pages()), utilityOf: utilityOfNode(asFunctions(model)) });
    const { gains } = solver.exploitability();
    for (const p of [0, 1]) {
      const want = values.best[p] - values.value[p];
      assert.ok(gains[p] > 0 && Math.abs(gains[p] - want) <= 1e-9 * (1 + Math.abs(values.best[p])), `gain ${p}: ${gains[p]} against ${want}`);
      assert.ok(Math.abs(solver.gameValue(p) - values.value[p]) <= 1e-9 * (1 + Math.abs(values.value[p])), `value ${p}`);
    }
    assert.ok(Math.abs(solver.gameValue(0) + solver.gameValue(1)) > 1e-4, 'the game is not zero-sum');
  }
});

test('cfr.js with winner-take-all as a general utility values a strategy as chip EV does: gains that average to its gap', () => {
  // Iterations are not compared: a regret that is exactly 0 in chips can be a rounding residue either side of 0 in
  // prize-equivalent chips, and regret matching is not continuous there. The values of the same strategies are.
  for (const description of [RIVER, TURN]) {
    const kernelSpot = prepareKernelSpot(description);
    const tree = treeFor(kernelSpot, description);
    const chip = createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands });
    for (let it = 0; it < 10; it += 1) chip.iterate();
    const stored = tree.decisions.map((node) => [node.regret.slice(), node.sum.slice()]);
    const gap = chip.exploitability();
    const values = [0, 1].map((p) => chip.gameValue(p));
    const root = [0, 1].map((p) => chip.valuesAt(tree.root, p, Float64Array.from(kernelSpot.hands[1 - p].weight), []));
    const general = createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands,
      utility: icmOf(description, [description.stack, description.stack + 3, 50], [10000]) });
    tree.decisions.forEach((node, k) => { node.regret.set(stored[k][0]); node.sum.set(stored[k][1]); });
    const { gains } = general.exploitability();
    assert.ok(gap > 0 && Math.abs((gains[0] + gains[1]) / 2 - gap) <= 1e-9 * (1 + gap), `${(gains[0] + gains[1]) / 2} against ${gap}`);
    for (const p of [0, 1]) {
      assert.ok(Math.abs(general.gameValue(p) - values[p]) <= 1e-9, `game value ${p}`);
      const mine = general.valuesAt(tree.root, p, Float64Array.from(kernelSpot.hands[1 - p].weight), []);
      mine.forEach((value, i) => assert.ok(Math.abs(value - root[p][i]) <= 1e-9 * (1 + Math.abs(root[p][i])), `root value ${p}.${i}`));
    }
  }
});

test('cfr.js without a utility is chip EV as before: a general solver computes nothing differently where none is given', () => {
  // The chip path's numbers: the same as the kernel's, bit for bit (test/solver-kernel.test.js holds this at length).
  const kernelSpot = prepareKernelSpot(RIVER);
  const tree = treeFor(kernelSpot, RIVER);
  const solver = createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands });
  const local = createLocalSolver({ spot: kernelSpot });
  for (let it = 0; it < 8; it += 1) { solver.iterate(); local.solver.iterate(); }
  const got = kernelBytes(local.pages());
  const expected = referenceBytes(bindTree(kernelSpot, tree));
  assert.ok(got.regrets.equals(expected.regrets) && got.sums.equals(expected.sums));
  assert.equal(typeof solver.exploitability(), 'number');
  assert.ok(Object.is(solver.exploitability(), local.solver.exploitability()));
  // A best response is of chip EV only: with every decision of the opponent locked, chip EV gives one and ICM refuses.
  const lockedTree = treeFor(kernelSpot, RIVER);
  const locksOf = (t) => new Map(t.decisions.filter((node) => node.player === 1).map((node) => {
    const n = kernelSpot.hands[1].c1.length;
    return [node, new Float64Array(node.actions.length * n).fill(1 / node.actions.length)];
  }));
  const chipLocked = createSolver({ tree: lockedTree, board: kernelSpot.board, hands: kernelSpot.hands, locks: locksOf(lockedTree) });
  assert.equal(typeof chipLocked.bestResponse(0), 'number');
  const icmTree = treeFor(kernelSpot, RIVER);
  const icm = createSolver({ tree: icmTree, board: kernelSpot.board, hands: kernelSpot.hands, utility: icmOf(RIVER, [20, 31.5, 26]), locks: locksOf(icmTree) });
  assert.equal(codeOf(() => icm.bestResponse(0)), 'SOLVER_SPEC_INVALID');
  // The general showdown reads the CHIP functions to the same bits as the chip path (the order of the sums is the kernel's).
  const generalTree = treeFor(kernelSpot, RIVER);
  const chipAsGeneral = createSolver({ tree: generalTree, board: kernelSpot.board, hands: kernelSpot.hands,
    utility: { terminal: (type, folder, amount) => (type === 'fold' ? { u: [CHIP.fold(amount, folder, 0), CHIP.fold(amount, folder, 1)] }
      : { win: [amount, amount], lose: [-amount, -amount], tie: [0, 0] }) } });
  const kernelChipTable = createLocalSolver({ spot: kernelSpot, utility: generalUtility(kernelSpot, utilityTable(kernelSpot, CHIP)) });
  for (let it = 0; it < 8; it += 1) { chipAsGeneral.iterate(); kernelChipTable.solver.iterate(); }
  const fromTable = kernelBytes(kernelChipTable.pages());
  const generalBytes = referenceBytes(bindTree(kernelSpot, generalTree));
  assert.ok(fromTable.regrets.equals(generalBytes.regrets) && fromTable.sums.equals(generalBytes.sums));
});

test('cfr.js with a general utility whose ties are worth something is the kernel bit for bit: the third sweep', () => {
  // ICM ties are the half-pot state itself (0); a share of the chips after the hand is not, and takes the other branch.
  const SHARE = {
    fold: (amount, folder, p) => (50 + CHIP.fold(amount, folder, p)) / 100,
    showdown: (amount) => ({ win: (50 + amount) / 100, lose: (50 - amount) / 100, tie: 0.5 }),
  };
  const asTerminal = {
    terminal: (type, folder, amount) => (type === 'fold' ? { u: [SHARE.fold(amount, folder, 0), SHARE.fold(amount, folder, 1)] }
      : { win: [SHARE.showdown(amount).win, SHARE.showdown(amount).win], lose: [SHARE.showdown(amount).lose, SHARE.showdown(amount).lose], tie: [0.5, 0.5] }),
  };
  for (const description of [RIVER_TIES, TURN]) {
    const kernelSpot = prepareKernelSpot(description);
    const tree = treeFor(kernelSpot, description);
    const reference = createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands, utility: asTerminal });
    const local = createLocalSolver({ spot: kernelSpot, utility: generalUtility(kernelSpot, utilityTable(kernelSpot, SHARE)) });
    for (let it = 0; it < 10; it += 1) { reference.iterate(); local.solver.iterate(); }
    const got = kernelBytes(local.pages());
    const expected = referenceBytes(bindTree(kernelSpot, tree));
    assert.ok(got.regrets.equals(expected.regrets) && got.sums.equals(expected.sums), 'storage');
    const gains = reference.exploitability().gains;
    local.solver.exploitability().gains.forEach((gain, p) => assert.ok(Object.is(gain, gains[p]), `gain ${p}`));
  }
});
