// The solver kernel's tree side (training/solver/kernel-tree.js) and the block builder it shares with buildTree
// (training/solver/tree.js). The first tests pin buildTree's output as it was before the block builder was extracted
// (main dbc64e0): the kernel's templates must expand to exactly these trees, so the reference cannot drift with them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTree, normalizeTreeConfig } from '../training/solver/tree.js';
import { FLOP_TREE_PRESETS, TREE_PRESETS } from '../training/solver/presets.js';
import { focusOf, normalizeSpec, prepareSpot } from '../training/solver/spot.js';
import { buildTemplates, expandTemplates, layoutOf, prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { NODE } from '../training/solver/kernel-base.js';
import { scanModule } from './helpers/module-scan.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Every node in traversal order with all its fields in their order (`children` stands as its length, in its own place),
// the children below it, and the result's counts and keys. JSON writes -0 as 0: a -0 is written as its own value, so a
// change of sign at zero (a pot or an amount computed differently) changes the digest.
const signed = (key, value) => (Object.is(value, -0) ? { negativeZero: true } : value);
function treeDigest(tree) {
  const hash = createHash('sha256');
  (function visit(node) {
    const own = {};
    for (const key of Object.keys(node)) own[key] = key === 'children' ? `children:${node.children.length}` : node[key];
    hash.update(JSON.stringify(own, signed));
    hash.update('\n');
    if (node.children) {
      hash.update(`[${node.children.length}\n`);
      for (const child of node.children) visit(child);
      hash.update(']\n');
    }
  })(tree.root);
  hash.update(`decisions ${tree.decisions.length} terminals ${tree.terminals} chances ${tree.chances} keys ${Object.keys(tree).join(',')}\n`);
  return hash.digest('hex');
}

const deckOf = (board) => Array.from({ length: 52 }, (_, c) => c).filter((c) => !board.includes(c));
const FLOP = [51, 38, 25];
const TURN = [51, 38, 25, 2];
const RIVER = [51, 38, 25, 2, 17];

function fixtures() {
  const list = [];
  for (const name of ['light', 'standard', 'big']) {
    for (const stack of [100, 30, 6, 0]) {
      list.push([`river-${name}-s${stack}`, { street: 'river', pot: 10, stack, config: TREE_PRESETS[name], deck: deckOf(RIVER) }]);
      list.push([`turn-${name}-s${stack}`, { street: 'turn', pot: 10, stack, config: TREE_PRESETS[name], deck: deckOf(TURN) }]);
    }
  }
  list.push(['turn-standard-line-observed', { street: 'turn', pot: 10, stack: 100, config: TREE_PRESETS.standard, deck: deckOf(TURN),
    line: [{ player: 0, kind: 'check' }], observed: { player: 1, kind: 'bet', to: 4.2 } }]);
  list.push(['turn-light-line-check', { street: 'turn', pot: 10, stack: 30, config: TREE_PRESETS.light, deck: deckOf(TURN), line: [{ player: 0, kind: 'check' }] }]);
  // Terminal amounts are half the pot plus commitments: an odd pot shows any rounding a refactor adds.
  list.push(['turn-light-odd-pot', { street: 'turn', pot: 4.6007, stack: 30, config: TREE_PRESETS.light, deck: deckOf(TURN) }]);
  // The deck is used in the order given: a refactor that sorts it changes card order and ids.
  list.push(['turn-light-unsorted-deck', { street: 'turn', pot: 10, stack: 6, config: TREE_PRESETS.light, deck: deckOf(TURN).reverse() }]);
  list.push(['flop-light-s5', { street: 'flop', pot: 5.5, stack: 5, config: TREE_PRESETS.light, deck: deckOf(FLOP) }]);
  list.push(['flop-light-s0', { street: 'flop', pot: 5.5, stack: 0, config: TREE_PRESETS.light, deck: deckOf(FLOP) }]);
  return list;
}

// buildTree's output at main dbc64e0, before the block builder was extracted: [digest, decision count]. Made by running
// treeDigest above over dbc64e0's own buildTree (a `git archive` of that commit), so -0 is pinned as it built it.
const PINNED = {
  'river-light-s100': ['3ed859623f349905d4569243e82636e48539c62704e4389adeec51bc7cfad3e9', 6],
  'turn-light-s100': ['67234ade1dea5a28156c91fd230be187b3a5c6e10d3df0f9607edac971568e9c', 1830],
  'river-light-s30': ['d989e4ad0422704ae6a114dda708a1dd77d64ee5ea2ef82191e46cce525e8fc2', 8],
  'turn-light-s30': ['6a596aebb22ca75680692c6149037daa1db19ec85d05ef063aaccb7339e94711', 1544],
  'river-light-s6': ['5bb3dc4f67e506c651ab3e62d876391884faae8b1e5946c461242bc0ba17ace0', 4],
  'turn-light-s6': ['5ffe0294b5cf5b7d220301603543df2946a928d9aed4f1b4ca2b845db2d599c1', 196],
  'river-light-s0': ['1ebfce68e0e2ea82654ed15831fcf49a77c88f83898538ebe5c2a920d2d933fe', 0],
  'turn-light-s0': ['4f646e43c28f2613dc43a840b5fd2fc5f68dcecb6afbce822aee11c0eba5f158', 0],
  'river-standard-s100': ['bfa84e46aee4a0c9dc5ffb3db7c3275dbbbd74dcf8ee0467289332a11a652919', 18],
  'turn-standard-s100': ['eee993f71fa63ce2d7371635dfc68f1f818996cd9e81b0a5eaa2b922b2e04d46', 8178],
  'river-standard-s30': ['fae98512573314af0f4fc74a5d680fc60f05188fb88f4182918805968cab0e17', 14],
  'turn-standard-s30': ['fbcf222f553d2a6fdf15d752cabab8d9459b222cef542cf1112bae2b34ae880d', 2990],
  'river-standard-s6': ['8db4a242e85a4a043d90501b2537b078ee713eedf62a0cc9ad5b4f5e7d719c4b', 8],
  'turn-standard-s6': ['6819349612019375d2fa629aca21444d0d8cfa4e9164664c352dd710a9275531', 776],
  'river-standard-s0': ['1ebfce68e0e2ea82654ed15831fcf49a77c88f83898538ebe5c2a920d2d933fe', 0],
  'turn-standard-s0': ['4f646e43c28f2613dc43a840b5fd2fc5f68dcecb6afbce822aee11c0eba5f158', 0],
  'river-big-s100': ['fb4c610bdf52e2eb0aa048f7d25f1098fc7a1f621df84b544619bc09e04ff451', 16],
  'turn-big-s100': ['9e5a2201b15734187915ccdf8f6a30bb1e5d12aff7fd80585a50c4065b912e26', 9616],
  'river-big-s30': ['a6201ddccc102cdb941015d6b154cf6aaf63df15a4d6f621550e811411dd95d4', 16],
  'turn-big-s30': ['52be27745c6311ab8fa9dcc4af06eb0e70c723a3eb5ef5f3eb7035d3d39c2ec4', 3856],
  'river-big-s6': ['8db4a242e85a4a043d90501b2537b078ee713eedf62a0cc9ad5b4f5e7d719c4b', 8],
  'turn-big-s6': ['6819349612019375d2fa629aca21444d0d8cfa4e9164664c352dd710a9275531', 776],
  'river-big-s0': ['1ebfce68e0e2ea82654ed15831fcf49a77c88f83898538ebe5c2a920d2d933fe', 0],
  'turn-big-s0': ['4f646e43c28f2613dc43a840b5fd2fc5f68dcecb6afbce822aee11c0eba5f158', 0],
  'turn-standard-line-observed': ['fd20d5520e126f52a0fb82768827ea02cbd157ca0adc9779825c76d3cb3fb0b8', 10198],
  'turn-light-line-check': ['6a596aebb22ca75680692c6149037daa1db19ec85d05ef063aaccb7339e94711', 1544],
  'turn-light-odd-pot': ['1f636be250de64b492d9054f71ef254b2587cdb77cc7a53e2e7a7371bbfdbfe3', 1830],
  'turn-light-unsorted-deck': ['4aac9a0788a0cf649195472f5dba8b37bf5f4f761ac1ba4bbf8c87c4cbd8b635', 196],
  'flop-light-s5': ['c08ddfd821a0e487b49851eed594796dbe1efc7ac96d8af8691a90ad9eca269a', 57240],
  'flop-light-s0': ['b70767cd58786e5bc4a9d5a37aa074651256a0603f645a225f322d078f1f4a3c', 0],
};

test('the tree digest tells -0 from 0', () => {
  const tree = (amount) => ({ root: { type: 'showdown', amount }, decisions: [], terminals: 1, chances: 0 });
  assert.notEqual(treeDigest(tree(-0)), treeDigest(tree(0)));
  assert.equal(treeDigest(tree(0)), treeDigest(tree(0)));
});

test('buildTree builds exactly the trees it built before the block builder was extracted', () => {
  const list = fixtures();
  assert.deepEqual(list.map(([label]) => label).sort(), Object.keys(PINNED).sort(), 'every fixture has a pinned digest');
  for (const [label, args] of list) {
    const tree = buildTree({ ...args, config: normalizeTreeConfig({ ...args.config }) });
    assert.equal(tree.decisions.length, PINNED[label][1], `${label}: decision count`);
    assert.equal(treeDigest(tree), PINNED[label][0], `${label}: tree digest`);
  }
});

test('decisions[k] is the k-th decision object of the tree itself, in traversal order, built or expanded', () => {
  const built = fixtures().map(([label, args]) => [label, { ...args, config: normalizeTreeConfig({ ...args.config }) }]);
  for (const [label, tree] of built.flatMap(([name, args]) => [[`${name} built`, buildTree(args)], [`${name} expanded`, expandTemplates(buildTemplates(args))]])) {
    const seen = [];
    (function visit(node) {
      if (node.type === 'decision') seen.push(node);
      for (const child of node.children ?? []) visit(child);
    })(tree.root);
    assert.equal(seen.length, tree.decisions.length, `${label}: every decision is in the tree`);
    seen.forEach((node, k) => {
      assert.equal(tree.decisions[k], node, `${label}: decisions[${k}] is the node itself`);
      assert.equal(node.id, k, `${label}: ids follow traversal order`);
    });
  }
});

const MINIMAL = Object.freeze({ bet: [0.5], raise: [], maxRaises: 0 });

test('the kernel templates expand to exactly the trees buildTree builds', () => {
  for (const [label, args] of fixtures()) {
    const config = normalizeTreeConfig({ ...args.config });
    const expanded = expandTemplates(buildTemplates({ ...args, config }));
    assert.equal(expanded.decisions.length, PINNED[label][1], `${label}: decision count`);
    assert.equal(treeDigest(expanded), PINNED[label][0], `${label}: tree digest`);
  }
  // A few more shapes, against buildTree itself: the smallest flop tree, an all-in root, a turn with a closed line.
  const extra = [
    { street: 'flop', pot: 5.5, stack: 5, config: MINIMAL, deck: deckOf(FLOP) },
    { street: 'turn', pot: 10, stack: 2, config: TREE_PRESETS.standard, deck: deckOf(TURN) },
    { street: 'turn', pot: 10, stack: 30, config: TREE_PRESETS.big, deck: deckOf(TURN), line: [{ player: 0, kind: 'bet', to: 5 }] },
  ];
  for (const args of extra) {
    const config = normalizeTreeConfig({ ...args.config });
    assert.equal(treeDigest(expandTemplates(buildTemplates({ ...args, config }))), treeDigest(buildTree({ ...args, config })));
  }
});

test('buildTemplates refuses what buildTree refuses, with the same code, and takes the longest line it takes', () => {
  const config = normalizeTreeConfig({ ...MINIMAL });
  const args = { street: 'river', pot: 10, stack: 100, config, deck: deckOf(RIVER) };
  // Bets and raises of one more blind each, by turns: as many observed steps as asked.
  const raises = (count) => Array.from({ length: count }, (_, i) => ({ player: i % 2, kind: i ? 'raise' : 'bet', to: i + 1 }));
  const refused = [{ street: 'preflop' }, { street: undefined }, { pot: 0 }, { pot: -1 }, { pot: NaN }, { pot: Infinity }, { pot: '10' },
    { stack: -1 }, { stack: NaN }, { stack: Infinity }, { stack: '100' }, { line: raises(10) }, { line: raises(9), observed: raises(10)[9] },
    { stack: 0, line: [{ player: 0, kind: 'check' }] }, { stack: 0, observed: { player: 0, kind: 'bet', to: 5 } }, { line: [{ player: 1, kind: 'check' }] },
    // A step that is none (the lab's own check of a line refuses a hole before any tree is built).
    { line: Array(1) }];
  assert.equal(codeOf(() => buildTree({ ...args, line: Array(1) })), 'SOLVER_LINE_INVALID');
  for (const change of refused) {
    const code = codeOf(() => buildTree({ ...args, ...change }));
    assert.match(String(code), /^SOLVER_/, JSON.stringify(change));
    assert.equal(codeOf(() => buildTemplates({ ...args, ...change })), code, JSON.stringify(change));
  }
  for (const change of [{ line: raises(9) }, { line: raises(8), observed: raises(9)[8] }]) {
    assert.equal(treeDigest(expandTemplates(buildTemplates({ ...args, ...change }))), treeDigest(buildTree({ ...args, ...change })));
  }
});

test('the templates of one street are shared: a template stands for every block with its street and commitment', () => {
  const config = normalizeTreeConfig({ ...TREE_PRESETS.standard });
  const set = buildTemplates({ street: 'turn', pot: 10, stack: 100, config, deck: deckOf(TURN) });
  const tree = buildTree({ street: 'turn', pot: 10, stack: 100, config, deck: deckOf(TURN) });
  // Every river block of the tree is an instance of one of a handful of templates.
  assert.ok(set.templates.length < 12, `${set.templates.length} templates`);
  assert.ok(tree.chances > 12);
  assert.equal(set.templates[set.root].street, 1);
});

test('the kernel files import nothing from node: or tools/ (pure, like the rest of training/)', () => {
  const dir = path.join(ROOT, 'training/solver');
  const files = fs.readdirSync(dir).filter((name) => /^kernel.*\.js$/.test(name));
  assert.deepEqual(files.sort(), ['kernel-base.js', 'kernel-heap.js', 'kernel-hot.js', 'kernel-split.js', 'kernel-spot.js', 'kernel-tree.js', 'kernel-utility.js', 'kernel-view.js', 'kernel.js']);
  for (const name of files) {
    const scan = scanModule(fs.readFileSync(path.join(dir, name), 'utf8'));
    assert.deepEqual(scan.unresolved, [], `${name}: every load is a literal`);
    for (const entry of scan.imports) {
      assert.ok(entry.specifier.startsWith('./') || entry.specifier === '../../shared/poker-eval.js', `${name} imports ${entry.specifier}`);
    }
  }
});

const SPEC = Object.freeze({
  schemaVersion: 1, street: 'turn', board: ['Ks', '9d', '4c', '7h'], pot: 10, stack: 30,
  ranges: [{ AA: 1, KQs: 1, T9s: 0.5 }, { QQ: 1, AKs: 1, '76s': 1 }], tree: { bet: [0.5], raise: [0.6], maxRaises: 1 },
});
const codeOf = (fn) => { try { fn(); return null; } catch (error) { return error.code ?? error.message; } };

test('prepareKernelSpot takes a flop spot as the lab writes it down, and its templates are the tree buildTree makes', () => {
  const flop = { ...SPEC, street: 'flop', board: ['Ks', '9d', '4c'], stack: 5, tree: MINIMAL };
  assert.deepEqual(prepareKernelSpot(normalizeSpec(flop)).board, prepareKernelSpot(flop).board);
  const spot = prepareKernelSpot(flop);
  assert.equal(spot.street, 'flop');
  assert.equal(spot.board.length, 3);
  assert.equal(spot.deck.length, 49);
  const config = normalizeTreeConfig({ ...MINIMAL });
  assert.equal(treeDigest(expandTemplates(spot.templateSet)),
    treeDigest(buildTree({ street: 'flop', pot: 10, stack: 5, config, deck: spot.deck })));
});

test('a template says -1 where a node has nothing to say: no player, no decision, no exit, no cells', () => {
  const { DECISION, FOLD, EXIT } = NODE;
  const kinds = new Set();
  for (const change of [{}, { stack: 0 }]) {
    const { templateSet, layout } = prepareKernelSpot({ ...SPEC, ...change });
    templateSet.templates.forEach((T, t) => T.kind.forEach((kind, node) => {
      kinds.add(kind);
      const at = `template ${t}, node ${node} of kind ${kind}`;
      for (const [array, said] of [[T.player, kind === DECISION || kind === FOLD], [T.decisionIndex, kind === DECISION], [T.exitIndex, kind === EXIT], [layout.templates[t].cellOffset, kind === DECISION]]) {
        if (said) assert.ok(array[node] >= 0, at);
        else assert.equal(array[node], -1, at);
      }
    }));
  }
  assert.equal(kinds.size, Object.keys(NODE).length);
});

test('prepareKernelSpot refuses what the lab refuses, with the same code', () => {
  const cases = [
    ['duplicate board card', { board: ['Ks', 'Ks', '4c', '7h'] }],
    ['board of the wrong length', { board: ['Ks', '9d', '4c'] }],
    // A sparse array passes map, some and Set: every index is read.
    ['a hole in the board', { board: [, '9d', '4c', '7h'] }], // eslint-disable-line no-sparse-arrays
    ['a hole for the first range', { ranges: [, SPEC.ranges[1]] }], // eslint-disable-line no-sparse-arrays
    ['a hole for the second range', { ranges: [SPEC.ranges[0], , ] }], // eslint-disable-line no-sparse-arrays
    ['a line of one hole', { line: Array(1) }],
    ['a hole in the line', { line: [{ player: 0, kind: 'check' }, , ] }], // eslint-disable-line no-sparse-arrays
    ['ranges that cannot be dealt together', { ranges: [{ AA: 1 }, { AA: 1 }], board: ['As', 'Ah', '4c', '7h'] }],
    ['a range of which the board leaves no hand', { ranges: [{ KK: 1 }, { AA: 1 }], board: ['Ks', 'Kh', 'Kd', 'Kc'] }],
    ['a line that closes the street', { line: [{ player: 0, kind: 'check' }, { player: 1, kind: 'check' }] }],
    ['a line that ends with a call', { line: [{ player: 0, kind: 'bet', to: 5 }, { player: 1, kind: 'call' }] }],
    ['an explicit empty line with nothing behind', { stack: 0, line: [] }],
    ['an observed action that is not an action of the decision', { observed: { player: 0, kind: 'bet', to: 0.2 } }],
  ];
  for (const [label, change] of cases) {
    const spec = { ...SPEC, ...change };
    const lab = codeOf(() => prepareSpot(normalizeSpec(spec)));
    assert.ok(lab, `${label}: the lab refuses it`);
    assert.equal(codeOf(() => prepareKernelSpot(spec)), lab, label);
    // A hole is refused where it is read, not by what trips over it later.
    if (label.startsWith('a hole') || label.startsWith('a line of one hole')) assert.equal(codeOf(() => normalizeSpec(spec)), 'SOLVER_SPEC_INVALID', label);
  }
  // With one exception: an amount that rounds to 0. The lab finds no such action; here it has no description already.
  for (const change of [{ observed: { player: 0, kind: 'bet', to: 0.00001 } }, { line: [{ player: 0, kind: 'bet', to: 0.00001 }] }]) {
    assert.equal(codeOf(() => prepareSpot(normalizeSpec({ ...SPEC, ...change }))), 'SOLVER_LINE_INVALID');
    assert.equal(codeOf(() => prepareKernelSpot({ ...SPEC, ...change })), 'SOLVER_SPEC_INVALID');
  }
});

test('the decision a spot is about: where its line leads, or the first one when only an action is observed', () => {
  const check = { player: 0, kind: 'check' };
  const bet = { player: 0, kind: 'bet', to: 5 };
  for (const [label, line, observed, path, player] of [
    ['neither', null, null, null],
    ['an action only', null, bet, [], 0],
    ['an empty line', [], null, [], 0],
    ['a line', [check], null, [0], 1],
    ['a line and an action', [check], { player: 1, kind: 'bet', to: 5 }, [0], 1],
  ]) {
    const spec = { ...SPEC, line, observed };
    const lab = prepareSpot(normalizeSpec(spec));
    if (path === null) assert.equal(lab.focus, null, label);
    else {
      assert.deepEqual([lab.focus.path, lab.focus.player], [path, player], label);
      let node = lab.tree.root;
      for (const step of path) node = node.children[step];
      assert.equal(node.actions[lab.focus.observed]?.to ?? null, observed?.to ?? null, label);
      if (observed === null) assert.equal(lab.focus.observed, -1, label);
    }
    assert.deepEqual(prepareKernelSpot(spec).focus, lab.focus, label);
  }
  // Asked about another tree: a line or an action it does not have is refused.
  const { tree } = prepareSpot(normalizeSpec(SPEC));
  const about = (line, observed) => focusOf(tree, { line, observed, stack: SPEC.stack });
  assert.deepEqual(about(null, check), { path: [], player: 0, observed: 0 });
  for (const [label, line, observed] of [
    ['a size the tree does not have', [{ player: 0, kind: 'bet', to: 1.23 }], null],
    ['an action out of turn', [{ player: 1, kind: 'check' }], null],
    ['an observed size the tree does not have', null, { player: 0, kind: 'bet', to: 1.23 }],
    ['an observed action of the other player', [check], check],
    ['a line that closes the street', [check, { player: 1, kind: 'check' }], null],
  ]) assert.equal(codeOf(() => about(line, observed)), 'SOLVER_LINE_INVALID', label);
});

test('prepareKernelSpot lists the hands as the lab and cfr.js do, and its root is the tree buildTree builds', () => {
  const spot = prepareKernelSpot(SPEC);
  const lab = prepareSpot(normalizeSpec(SPEC));
  for (const p of [0, 1]) {
    assert.deepEqual(spot.hands[p].c1, lab.hands[p].c1);
    assert.deepEqual(spot.hands[p].c2, lab.hands[p].c2);
    assert.deepEqual(spot.hands[p].weight, lab.hands[p].weight);
  }
  assert.equal(treeDigest(expandTemplates(spot.templateSet)), treeDigest(lab.tree));
  assert.equal(spot.layout.decisionInstances, lab.tree.decisions.length);
  let cells = 0;
  for (const node of lab.tree.decisions) cells += node.actions.length * lab.hands[node.player].c1.length;
  assert.equal(spot.layout.cells, cells);
});

test('prepareKernelSpot refuses a spot over the byte limit before it allocates the storage', () => {
  const flop = { ...SPEC, street: 'flop', board: ['Ks', '9d', '4c'], stack: 90, tree: { bet: [0.5], raise: [0.6], maxRaises: 1 } };
  const before = process.memoryUsage().arrayBuffers;
  assert.equal(codeOf(() => prepareKernelSpot(flop, { maxBytes: 1024 * 1024 })), 'SOLVER_TOO_LARGE');
  assert.ok(process.memoryUsage().arrayBuffers - before < 64 * 1024 * 1024, 'no storage was allocated');
  // The template node limit stops a runaway structure on its own.
  assert.equal(codeOf(() => prepareKernelSpot(SPEC, { maxTemplateNodes: 10 })), 'SOLVER_TOO_LARGE');
  // At the limit is taken, one node more is not.
  const { templates } = prepareKernelSpot(SPEC).templateSet;
  const nodes = templates.reduce((sum, T) => sum + T.size, 0);
  assert.equal(prepareKernelSpot(SPEC, { maxTemplateNodes: nodes }).templateSet.templates.length, templates.length);
  assert.equal(codeOf(() => prepareKernelSpot(SPEC, { maxTemplateNodes: nodes - 1 })), 'SOLVER_TOO_LARGE');
  // Offsets inside a block are 32-bit: a block of more cells is refused, the largest that fits is addressed.
  const set = buildTemplates({ street: 'river', pot: 10, stack: 100, config: normalizeTreeConfig({ ...MINIMAL }), deck: deckOf(RIVER) });
  const perHand = [0, 1].map((p) => layoutOf(set, p ? [0, 1] : [1, 0]).cells);
  const most = Math.floor((2 ** 31 - 1) / perHand[0]);
  const fits = layoutOf(set, [most, 0]);
  assert.equal(fits.cells, most * perHand[0]);
  assert.ok(fits.templates[0].cellOffset.every((offset) => offset >= -1));
  assert.equal(codeOf(() => layoutOf(set, [most + 1, 0])), 'SOLVER_TOO_LARGE');
  // The most a block may hold, exactly: two actions of one player with one hand and three of the other.
  const exact = prepareKernelSpot({ ...SPEC, street: 'river', board: ['Ks', 'Kh', '9d', '9c', '2c'], pot: 10, stack: 20, ranges: [{ KK: 1 }, { 99: 1 }], tree: MINIMAL },
    { rootState: { player: 1, checked: true } }).templateSet;
  assert.equal(layoutOf(exact, [1, 715827881]).cells, 2 ** 31 - 1);
  assert.equal(codeOf(() => layoutOf(exact, [2, 715827881])), 'SOLVER_TOO_LARGE');
  // A size that is no exact number of cells (too many, or not a number at all) is refused, too.
  for (const counts of [[NaN, 1], [1, undefined], [1, 0.3]]) assert.equal(codeOf(() => layoutOf(set, counts)), 'SOLVER_TOO_LARGE', String(counts));
  // An exit that leads back to a template of its own street has nothing laid out to lead to.
  const turn = prepareKernelSpot({ ...SPEC, street: 'turn', board: ['Ks', '9d', '4c', '7h'], tree: MINIMAL }).templateSet;
  const [root, ...below] = turn.templates;
  assert.ok(root.exits > 0);
  assert.equal(codeOf(() => layoutOf({ ...turn, templates: [{ ...root, exitTemplate: root.exitTemplate.map(() => turn.root) }, ...below] }, [1, 1])), 'SOLVER_INTERNAL');
  // One to another template of its street, laid out before it or after it, to the street after the next, or to none.
  const { templateSet: flopSet } = prepareKernelSpot({ ...SPEC, street: 'flop', board: ['Ks', '9d', '4c'], stack: 12, tree: MINIMAL });
  const turns = flopSet.templates.filter((T) => T.street === 1 && T.exits > 0);
  assert.ok(turns.length > 1);
  const river = flopSet.templates.find((T) => T.street === 2);
  const leading = (from, to) => ({ ...flopSet, templates: flopSet.templates.map((T) => (T === from ? { ...T, exitTemplate: T.exitTemplate.map(() => to) } : T)) });
  for (const [from, to] of [[turns[1], turns[0].id], [turns[0], turns[1].id], [flopSet.templates[flopSet.root], river.id], [turns[0], flopSet.templates.length], [turns[0], -1]]) {
    assert.equal(codeOf(() => layoutOf(leading(from, to), [1, 1])), 'SOLVER_INTERNAL', `${from.id} to ${to}`);
  }
  assert.doesNotThrow(() => layoutOf(leading(turns[1], river.id), [1, 1]));
  // The street after by its number, not by what reads as it.
  assert.equal(codeOf(() => layoutOf({ ...flopSet, templates: flopSet.templates.map((T) => (T.street === 2 ? { ...T, street: '2' } : T)) }, [1, 1])), 'SOLVER_INTERNAL');
  // A template that goes by another's number: the exits that lead to it lead to nothing.
  for (const renamed of [river, turns[0], flopSet.templates[flopSet.root]]) {
    for (const id of [undefined, turns[1].id, 999, -1, String(renamed.id)]) {
      assert.equal(codeOf(() => layoutOf({ ...flopSet, templates: flopSet.templates.map((T) => (T === renamed ? { ...T, id } : T)) }, [1, 1])), 'SOLVER_INTERNAL', `${renamed.id} as ${id}`);
    }
  }
});

test('rootState starts the first street at another decision (an oracle game), and only when asked', () => {
  const river = { ...SPEC, street: 'river', board: ['Ks', 'Kh', 'Js', 'Jd', 'Ac'], stack: 30, tree: { bet: [0.75], raise: [], maxRaises: 0 } };
  const usual = prepareKernelSpot(river);
  const lab = prepareSpot(normalizeSpec(river));
  assert.equal(treeDigest(expandTemplates(usual.templateSet)), treeDigest(lab.tree));
  const after = expandTemplates(prepareKernelSpot(river, { rootState: { player: 1, checked: true } }).templateSet);
  // The in-position player acts after a check: a check closes the street, a bet faces a fold or a call.
  assert.equal(after.root.player, 1);
  assert.deepEqual(after.root.actions.map((action) => action.kind), ['check', 'bet']);
  const { id, children, ...rest } = lab.tree.root.children[0];
  assert.deepEqual({ ...after.root, id: 0, children: [] }, { ...rest, id: 0, children: [] });
  assert.equal(after.root.children.length, children.length);
  // The default by its name is the default, and so is none given; no other state is one a street starts in.
  assert.equal(treeDigest(expandTemplates(prepareKernelSpot(river, { rootState: undefined }).templateSet)), treeDigest(lab.tree));
  assert.equal(treeDigest(expandTemplates(prepareKernelSpot(river, { rootState: { player: 0, checked: false } }).templateSet)), treeDigest(lab.tree));
  for (const rootState of [{ player: 0, checked: true }, { player: 1, checked: false }, { player: 0 }, { player: 1 }, { checked: true }, {}, [], 5, 'x', true,
    { player: 1, checked: 1 }, { player: '1', checked: true }, { player: [1], checked: true },
    { player: '0', checked: false }, { player: false, checked: false }, { player: [0], checked: false }, { player: 0, checked: 0 }, { player: 0, checked: '' }, { player: 1, checked: true, pot: 10 }, { player: 0, checked: false, line: [] }]) {
    assert.equal(codeOf(() => prepareKernelSpot(river, { rootState })), 'SOLVER_SPEC_INVALID', JSON.stringify(rootState));
  }
  for (const [label, empty] of [['a list', []], ['a function', () => {}]]) {
    assert.equal(codeOf(() => prepareKernelSpot(river, { rootState: Object.assign(empty, { player: 1, checked: true }) })), 'SOLVER_SPEC_INVALID', label);
  }
  // With nothing behind nobody decides, so there is no other decision to start at.
  assert.equal(codeOf(() => prepareKernelSpot({ ...river, stack: 0 }, { rootState: { player: 1, checked: true } })), 'SOLVER_SPEC_INVALID');
  const shown = prepareKernelSpot({ ...river, stack: 0 }, { rootState: { player: 0, checked: false } });
  // A river with nothing behind is one showdown, for which nobody has put anything in.
  const [only] = shown.templateSet.templates;
  assert.deepEqual([only.size, only.commit, [...only.kind], [...only.terminalCommit]], [1, 0, [NODE.SHOWDOWN], [0, 0]]);
});

// The order a block's siblings stand in, which the kernel takes as it is: fold, then call or check, then the sizes from
// the smallest up, each child's subtree whole before the next child's (a template's nodes are in that preorder). A spare
// lane of the hot loops' terminals has no answer that would tell where it writes: that it lands on no node of the block
// comes from this order, not from anything the kernel does (#568).
test('siblings stand in one order in every flop preset: fold, call or check, then the sizes from the smallest up, in preorder', () => {
  let sized = 0;
  for (const [pot, stack] of [[5.5, 2.5], [5.5, 17.5], [5.5, 97.5], [17.5, 91.5]]) {
    for (const [name, tree] of Object.entries(FLOP_TREE_PRESETS)) {
      const { templates } = buildTemplates({ street: 'flop', pot, stack, config: normalizeTreeConfig(tree), deck: Array.from({ length: 49 }, (_, card) => card) });
      for (const T of templates) {
        const end = new Array(T.size); // the node after the last of each node's subtree
        for (let node = T.size - 1; node >= 0; node -= 1) {
          end[node] = T.kind[node] === NODE.DECISION ? end[T.kids[T.childStart[node] + T.childCount[node] - 1]] : node + 1;
        }
        for (let node = 0; node < T.size; node += 1) {
          if (T.kind[node] !== NODE.DECISION) continue;
          const where = `${name}, pot ${pot}, stack ${stack}, template ${T.id}, node ${node}`;
          const { actions, toCall } = T.meta[T.decisionIndex[node]];
          const passive = toCall > 0 ? ['fold', 'call'] : ['check'];
          assert.deepEqual(actions.slice(0, passive.length).map(({ kind }) => kind), passive, where);
          const sizes = actions.slice(passive.length);
          for (const [i, { kind, to }] of sizes.entries()) assert.ok(['bet', 'raise', 'allin'].includes(kind) && (i === 0 || to > sizes[i - 1].to), where);
          sized += sizes.length;
          let next = node + 1;
          for (let a = 0; a < T.childCount[node]; a += 1) {
            const kid = T.kids[T.childStart[node] + a];
            assert.equal(kid, next, where);
            next = end[kid];
            // The node in that place is the one its action leads to: a fold ends the hand, a check or a call leaves nothing to
            // call, and a size leaves the other player to answer that much.
            const { kind, to } = actions[a];
            const answering = T.kind[kid] === NODE.DECISION ? T.meta[T.decisionIndex[kid]] : null;
            if (kind === 'fold') assert.equal(T.kind[kid], NODE.FOLD, where);
            else if (kind === 'check' || kind === 'call') assert.ok(T.kind[kid] !== NODE.FOLD && !(answering?.toCall > 0), where);
            else assert.ok(answering?.toCall > 0 && answering.commit[T.player[node]] === to, where);
          }
        }
      }
    }
  }
  assert.ok(sized > 0);
});
