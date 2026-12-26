// B6: the preflop tree (DESIGN §4.2; v1, and v2 of #498 PR-B2a: §12.3). Rules 1-9, caps, forced folds, the 40% rule, the big blind's live stack
// after the ante, the pushfold shape against P2's real game (training/pushfold/pf-game.js buildGame), and the node
// counts the measurement prototype gave before the design (an independent implementation of the same rules).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildGame } from '../training/pushfold/pf-game.js';
import { resolveSpec } from '../training/preflop-solver/spec.js';
import { buildTree } from '../training/preflop-solver/tree.js';

const specOf = (seats, stackBb, extra = {}) => resolveSpec({
  schema: 1, seats, stacks: new Array(seats).fill(stackBb * 100), ante: 100, ...extra,
});
const treeOf = (seats, stackBb, extra = {}) => {
  const { spec, tables } = specOf(seats, stackBb, extra);
  return buildTree(spec, tables);
};
const nodeAt = (tree, history) => {
  const node = tree.nodes.find((n) => n.history === history);
  assert.ok(node, `a decision node after "${history}"`);
  return node;
};

test('heads-up caps cut to two seats; the small blind opens the tree; a limp gives check, isolation and all-in', () => {
  const { spec } = specOf(2, 100);
  assert.deepEqual(spec.tree.caps.values, [2, 2, 2, 2]);
  const tree = treeOf(2, 100);
  assert.deepEqual(tree.live, [10000, 9900]);
  assert.equal(tree.ante, 100);
  assert.deepEqual(nodeAt(tree, '').actions, ['f', 'l', 'r300', 'a']);
  assert.equal(nodeAt(tree, '').seat, 0);
  assert.deepEqual(nodeAt(tree, '0l').actions, ['k', 'r400', 'a']);
  assert.equal(nodeAt(tree, '0l').seat, 1);
});

test('an all-in after a four-bet is level 4 and uses the four-bet cap', () => {
  const hu = treeOf(2, 100);
  assert.deepEqual(nodeAt(hu, '0r300').actions, ['f', 'c', 'r1200', 'a']);
  assert.deepEqual(nodeAt(hu, '0r300 1r1200').actions, ['f', 'c', 'r2760', 'a']);
  assert.deepEqual(nodeAt(hu, '0r300 1r1200 0r2760').actions, ['f', 'c', 'a']);
  assert.deepEqual(nodeAt(hu, '0r300 1r1200 0r2760 1a').actions, ['f', 'c']);
  const six = treeOf(6, 100);
  assert.deepEqual(six.caps, [3, 3, 3, 3]);
  assert.deepEqual(nodeAt(six, '0f 1f 2f 3f 4l 5r400 4r1600 5r3680 4a').actions, ['f', 'c']);
  assert.equal(nodeAt(six, '0f 1f 2f 3f 4l 5r400 4r1600 5r3680 4a').seat, 5);
});

test('a raise of at least 40% of the effective stack is dropped for the all-in', () => {
  assert.deepEqual(nodeAt(treeOf(2, 15), '0r250').actions, ['f', 'c', 'a']); // a 750 three-bet is 50% of 1500
  const nine = treeOf(9, 15);
  assert.deepEqual(nodeAt(nine, '0r200').actions, ['f', 'c', 'r500', 'a']); // in position: 200 x 2.5
  assert.deepEqual(nodeAt(nine, '0r200 1r500').actions, ['f', 'c', 'a']); // a 1100 four-bet is past 600
});

test('three-bet sizes add one bet per caller and follow the postflop order', () => {
  const nine = treeOf(9, 100);
  assert.deepEqual(nodeAt(nine, '0r230').actions, ['f', 'c', 'r690', 'a']); // seat 1 is in position on seat 0
  assert.deepEqual(nodeAt(nine, '0r230 1c').actions, ['f', 'c', 'r920', 'a']); // 230 x 3.0 + one caller
  assert.deepEqual(nodeAt(nine, '0f 1f 2f 3f 4f 5f 6f').actions, ['f', 'l', 'r300', 'a']); // the small blind's open
  assert.deepEqual(nodeAt(nine, '0f 1f 2f 3f 4f 5f 6f 7r300').actions, ['f', 'c', 'r900', 'a']); // the BB is in position on the SB: x3.0
  assert.deepEqual(nodeAt(treeOf(2, 100), '0r300').actions, ['f', 'c', 'r1200', 'a']); // heads-up the BB is out of position: x4.0
});

test('the cap: a seat that would make the pot pass the level cap may only fold or shove', () => {
  const nine = treeOf(9, 100); // caps v1 for nine seats: 3/3/2/2
  assert.deepEqual(nine.caps, [3, 3, 2, 2]);
  assert.deepEqual(nodeAt(nine, '0r230 1r690').actions, ['f', 'c', 'r1587', 'a']); // one locked seat: a call makes two
  assert.deepEqual(nodeAt(nine, '0r230 1r690 2c').actions, ['f', 'a']); // two locked: a call would make three
});

test('forced folds: before any decision (to V0) and after an earlier decision (to that edge)', () => {
  const six = treeOf(6, 15, { tree: { caps: [3, 3, 2, 2] } });
  const before = six.forced.filter((f) => f.history === '0f 1f 2a 3c 4c');
  assert.equal(before.length, 1);
  assert.equal(before[0].seat, 5);
  assert.equal(before[0].edge, -1);
  assert.equal(before[0].pay, 200); // the big blind and its ante
  const end = six.terminals.find((t) => t.history === '0f 1f 2a 3c 4c');
  assert.ok(end);
  assert.equal(end.kind, 'allin');
  assert.deepEqual(end.inSeats, [2, 3, 4]);
  assert.deepEqual(end.live, [0, 0, 1500, 1500, 1500, 100]);

  const nine = treeOf(9, 100);
  const history = '0r230 1c 2c 3f 4f 5f 6f 7a 8c';
  const after = nine.forced.filter((f) => f.history === history);
  assert.deepEqual(after.map((f) => f.seat), [0, 1, 2]);
  const open = nodeAt(nine, '');
  assert.equal(after[0].edge, open.edge0 + open.actions.indexOf('r230'));
  assert.equal(after[0].pay, 230);
  assert.ok(after[1].edge >= 0 && after[2].edge >= 0);
});

test('the big blind posts its blind, then its ante from what is left; the ante is not a live chip', () => {
  const withAnte = treeOf(3, 15);
  assert.deepEqual(withAnte.live, [1500, 1500, 1400]);
  assert.deepEqual(withAnte.posted, [0, 50, 100]);
  const noAnte = treeOf(3, 15, { ante: 0 });
  assert.deepEqual(noAnte.live, [1500, 1500, 1500]);
  assert.equal(noAnte.ante, 0);
  const walk = withAnte.terminals.find((t) => t.history === '0f 1f');
  assert.equal(walk.kind, 'fold');
  assert.deepEqual(walk.live, [0, 50, 100]);
});

// --- pushfold shape against P2's real game ---

const bitsOfHistory = (history) => {
  let bits = 0;
  let decided = 0;
  for (const token of history === '' ? [] : history.split(' ')) {
    const seat = Number(token[0]);
    decided |= 1 << seat;
    if (token[1] === 'a' || token[1] === 'c') bits |= 1 << seat;
  }
  return { bits, decided };
};

function comparePushfold({ stacks, ante, caps }) {
  const seats = stacks.length;
  const p2 = buildGame({ players: seats, sb: 50, bb: 100, ante, stacks, ...(caps < seats ? { maxIn: caps } : {}) });
  // the tree reads only fields of a resolved spec; unequal stacks (PR-B) are built from a hand-made spec here
  const { spec, tables } = resolveSpec({
    schema: 1, seats, stacks: new Array(seats).fill(Math.max(...stacks)), ante, tree: { shape: 'pushfold', caps: [caps, caps, caps, caps] }, eqr: 'none',
  });
  const tree = buildTree({ ...spec, stacks: Object.freeze([...stacks]) }, tables);
  assert.equal(tree.terminals.length, p2.terminals.length, `end states for ${JSON.stringify(stacks)} cap ${caps}`);
  const byBits = new Map(tree.terminals.map((t) => [bitsOfHistory(t.history).bits, t]));
  assert.equal(byBits.size, tree.terminals.length);
  for (const end of p2.terminals) {
    const mine = byBits.get(end.bits);
    assert.ok(mine, `P2 end state bits ${end.bits}`);
    assert.deepEqual([...mine.live], [...end.cont], `contributions at bits ${end.bits}`);
    assert.equal(mine.inMask, end.inMask, `seats in the pot at bits ${end.bits}`);
    assert.equal(bitsOfHistory(mine.history).decided, end.decided, `decisions at bits ${end.bits}`);
  }
  assert.equal(tree.nodes.length, p2.nodes.length);
}

test('pushfold shape: every end state, contribution and decision equals P2 buildGame', () => {
  comparePushfold({ stacks: [1500, 1500], ante: 100, caps: 2 });
  comparePushfold({ stacks: [2000, 2000, 2000], ante: 0, caps: 3 });
  comparePushfold({ stacks: [1500, 1500, 1500], ante: 100, caps: 2 });
  comparePushfold({ stacks: [1500, 1500, 1500, 1500], ante: 100, caps: 3 });
  comparePushfold({ stacks: [2500, 2500, 2500, 2500, 2500, 2500], ante: 50, caps: 2 });
  comparePushfold({ stacks: [1500, 2500, 2500], ante: 0, caps: 3 }); // per-seat stacks: the shove sets the bar
  comparePushfold({ stacks: [1500, 10000, 10000], ante: 0, caps: 3 });
});

test('pushfold shape: a call after a short shove puts in the shove, not the caller\'s stack', () => {
  const { spec, tables } = resolveSpec({ schema: 1, seats: 3, stacks: [2500, 2500, 2500], ante: 0, tree: { shape: 'pushfold', caps: [3, 3, 3, 3] }, eqr: 'none' });
  const tree = buildTree({ ...spec, stacks: Object.freeze([1500, 2500, 2500]) }, tables);
  const all = tree.terminals.find((t) => t.history === '0a 1c 2c');
  assert.deepEqual([...all.live], [1500, 1500, 1500]);
});

// --- sizes against the measurement prototype (decision nodes / end states / three-way showdowns / edges / forced) ---

const MEASURED = [
  [2, 15, 'v1', '8/14/0', 21, 0],
  [2, 100, 'v1', '16/30/0', 45, 0],
  [3, 15, 'v1', '22/32/4', 53, 0],
  [3, 100, 'v1', '98/148/22', 245, 0],
  [6, 15, 'v1', '887/990/443', 1876, 209],
  [6, 100, 'v1', '6403/7604/2874', 14006, 1012],
  [9, 15, 'v1', '2556/2807/168', 5362, 3010],
  [9, 100, 'v1', '14500/16670/168', 31169, 13023],
  [4, 100, 'v1', '514/687/175', 1200, 22],
  [7, 40, 'v1', '2470/2900/70', 5369, 1812],
];

test('tree sizes equal the measurement prototype for 2 to 9 seats', () => {
  for (const [seats, bb, caps, counts, edges, forced] of MEASURED) {
    const tree = treeOf(seats, bb, { tree: { caps } });
    const three = tree.terminals.filter((t) => t.kind !== 'fold' && t.inSeats.length === 3).length;
    assert.equal(`${tree.nodes.length}/${tree.terminals.length}/${three}`, counts, `${seats} seats ${bb}BB`);
    assert.equal(tree.edges, edges, `${seats} seats ${bb}BB edges`);
    assert.equal(tree.forced.length, forced, `${seats} seats ${bb}BB forced folds`);
  }
});

// tree-v2 hashes (the nodes, the end states with their live stacks and the forced folds): a change of any rule that
// changes the tree changes one of these. (#498 PR-B2a raised the version: the trees are v1's, whose hashes under version
// 1 test/preflop-solver-stacks.test.js keeps.)
const TREE_HASHES = [
  [2, 15, '12525c3d101921dc445fb4092102605737af94b8dfbea385ef78c079c93cc463'],
  [2, 100, '34ccac31a1f59e9f7b4d48f1f4d6e2c2433ff006030024d5ab756d21cc0ff342'],
  [6, 15, 'd2ab61d1128da0c3da48c261a91bc9a8f5a1e4200d4d75f63ac5ea30bee8ce0e'],
  [6, 100, '58a506acb8e323f7979cee3ee3034f4dd3a4721205cdade4825d50fceb29f01e'],
  [9, 15, '2e861aa859633061144cdb8c0e0be5bef9203e879b2316fbff86d77a389e802d'],
  [9, 100, '666ed78caaf6d32ab1d7e7572b5016eb1c7c6d2d5ddd161a8c7957d60e2265fc'],
];

test('tree hashes are pinned for 2, 6 and 9 seats at 15 and 100 BB', () => {
  for (const [seats, bb, hash] of TREE_HASHES) assert.equal(treeOf(seats, bb).hash, hash, `${seats} seats ${bb}BB`);
});

test('an all-in end with the same starting stacks: the big blind\'s ante makes the callers\' live stacks equal its own', () => {
  const tree = treeOf(3, 15);
  const end = tree.terminals.find((t) => t.history === '0r200 1c 2a 0c 1c');
  assert.ok(end, 'the end state exists');
  assert.equal(end.kind, 'allin');
  assert.deepEqual(end.inSeats, [0, 1, 2]);
  assert.deepEqual(end.live, [1400, 1400, 1400]);
  // the button and the small blind keep 100 chips each that nobody bets: the showdown comes at once
  assert.deepEqual(tree.stacks.map((stack, i) => stack - end.live[i] - (i === 2 ? tree.ante : 0)), [100, 100, 0]);
});

test('the tree hash covers the end states and changes with the ante, the caps and the stacks', () => {
  const base = treeOf(6, 15).hash;
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(treeOf(6, 15).hash, base);
  assert.notEqual(treeOf(6, 15, { ante: 50 }).hash, base);
  assert.notEqual(treeOf(6, 15, { tree: { caps: [3, 3, 2, 2] } }).hash, base);
  assert.notEqual(treeOf(6, 16).hash, base);
});

test('units: the key is the history at the second voluntary entry; every node and end state after it is in that unit', () => {
  const tree = treeOf(6, 15);
  assert.ok(tree.units.length > 0 && tree.nodes.some((node) => node.unit >= 0));
  assert.ok(tree.terminals.some((t) => t.unit >= 0) && tree.terminals.some((t) => t.unit < 0));
  for (const unit of tree.units) {
    assert.equal(unit.entrants.length, 2);
    for (const node of tree.nodes) {
      const inside = node.history === unit.key || node.history.startsWith(`${unit.key} `);
      assert.equal(node.unit === unit.index, inside, `node "${node.history}" and unit "${unit.key}"`);
    }
  }
  for (const node of tree.nodes) if (node.unit < 0) assert.ok(bitsOfEntries(node.history) <= 1, `root node "${node.history}"`);
});

function bitsOfEntries(history) {
  const entered = new Set();
  for (const token of history === '' ? [] : history.split(' ')) if (token[1] !== 'f' && token[1] !== 'k') entered.add(token[0]);
  return entered.size;
}
