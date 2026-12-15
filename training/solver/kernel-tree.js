// Templates and storage layout of the solver kernel (pure: no I/O, no clock, no randomness).
//
// The betting tree below a chance node does not depend on the card dealt: it depends only on the street and on what
// each player has in (the same for both once a street closes). A template is one such street block, built once per
// (street, commitment) by the rules of tree.js (createBlockBuilder). The first street's block carries the observed
// line and the starting state, so it is a template of its own. A deal exit of a template points at a template of the
// next street; the cards it deals are those of the deck not dealt yet, in deck order, as in buildTree. After an
// all-in the exit points at a runout template: no decision, only the cards left to deal and the showdown.
//
// An instance of a template is one block of the whole tree, addressed by the (exit, card) path from the root. Every
// instance of a template has the same size, so where an instance's cells sit in the storage is arithmetic (layoutOf):
// no table of instances is built, and no tree object either.
import { cardInt } from '../../shared/poker-eval.js';
import { STREETS, TREE_LIMITS, createBlockBuilder } from './tree.js';
import { rangeHands } from './ranges.js';
import { pairMass } from './cfr.js';
import { focusOf, normalizeSpotFields } from './spot.js';
import { estimateKernelBytes } from './kernel-split.js';
import { NODE } from './kernel.js';

export { NODE };
export const KERNEL_LIMITS = Object.freeze({
  // Nodes of all templates together: a bound on the structure, whatever the hands (a flop light tree has a few
  // thousand).
  maxTemplateNodes: 1_000_000,
  // What one solve may hold at once (estimateKernelBytes) when the caller names no budget.
  maxBytes: 16 * 1024 ** 3,
});
const { DECISION, FOLD, SHOWDOWN, EXIT } = NODE;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const DEFAULT_ROOT = Object.freeze({ player: 0, checked: false });
// The first decision of the subgame: the player out of position (the default), or the player in position after a
// check (an oracle game that starts there). Nothing else is a state a street can start in.
function rootStateOf(value) {
  if (value === null || value === undefined) return DEFAULT_ROOT;
  if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => key !== 'player' && key !== 'checked')) {
    throw coded('SOLVER_SPEC_INVALID', 'rootState');
  }
  if (value.player === 0 && value.checked === false) return DEFAULT_ROOT;
  if (value.player === 1 && value.checked === true) return { player: 1, checked: true };
  throw coded('SOLVER_SPEC_INVALID', 'rootState');
}

/** One street block (the JS nodes the builder made, exits as leaves) as a template of typed arrays, nodes in preorder. */
function flatten(block, street, commit, runout) {
  const order = [];
  const parentOf = [];
  (function visit(node, parent) {
    const at = order.length;
    order.push(node);
    parentOf.push(parent);
    if (node.type === 'decision') for (const child of node.children) visit(child, at);
  })(block, -1);
  const size = order.length;
  const index = new Map(order.map((node, i) => [node, i]));
  const kind = new Uint8Array(size);
  const player = new Int8Array(size).fill(-1);
  const amount = new Float64Array(size);
  const childStart = new Int32Array(size);
  const childCount = new Int32Array(size);
  const decisionIndex = new Int32Array(size).fill(-1);
  const exitIndex = new Int32Array(size).fill(-1);
  // What each player has in at a terminal (the stacks a utility table is computed from).
  const terminalCommit = new Float64Array(2 * size);
  const kids = [];
  const meta = [];
  const exits = [];
  order.forEach((node, i) => {
    const parent = parentOf[i] < 0 ? null : order[parentOf[i]];
    if (node.type === 'decision') {
      kind[i] = DECISION;
      player[i] = node.player;
      decisionIndex[i] = meta.length;
      meta.push({ actions: node.actions.map((action) => ({ kind: action.kind, to: action.to })), pot: node.pot, toCall: node.toCall,
        commit: [node.commit[0], node.commit[1]], base: node.base });
      childStart[i] = kids.length;
      childCount[i] = node.children.length;
      for (const child of node.children) kids.push(index.get(child));
    } else if (node.type === 'fold') {
      kind[i] = FOLD;
      player[i] = node.folder;
      amount[i] = node.amount;
      terminalCommit[2 * i] = parent.commit[0];
      terminalCommit[2 * i + 1] = parent.commit[1];
    } else if (node.type === 'showdown') {
      kind[i] = SHOWDOWN;
      amount[i] = node.amount;
      const both = parent ? Math.max(parent.commit[0], parent.commit[1]) : commit;
      terminalCommit[2 * i] = both;
      terminalCommit[2 * i + 1] = both;
    } else if (node.type === 'exit') {
      kind[i] = EXIT;
      exitIndex[i] = exits.length;
      exits.push({ next: node.next, commit: node.commit, allIn: node.allIn });
    } else {
      throw coded('SOLVER_INTERNAL', 'a street block holds an unknown node');
    }
  });
  return { id: -1, street, commit, runout, size, kind, player, amount, childStart, childCount, kids: Int32Array.from(kids),
    decisionIndex, decisions: meta.length, exitIndex, exits: exits.length, exitTemplate: new Int32Array(exits.length),
    meta, terminalCommit, pendingExits: exits };
}

/**
 * The templates of a subgame. Takes what buildTree takes (and refuses what it refuses, with the same codes), plus
 *   rootState        the first decision: { player: 0, checked: false } (default) or { player: 1, checked: true }
 *   maxTemplateNodes SOLVER_TOO_LARGE beyond this many template nodes
 *
 * Returns { street (index of the first street), pot, stack, deck, root (template id), templates, rootBlock }.
 * `rootBlock` is the first street's block as JS nodes (exits are { type: 'exit' } leaves): the line is checked on it.
 */
export function buildTemplates({ street, pot, stack, config, deck, line = null, observed = null, rootState = null,
  maxTemplateNodes = KERNEL_LIMITS.maxTemplateNodes }) {
  if (!STREETS.includes(street)) throw coded('SOLVER_SPEC_INVALID', 'street');
  if (!(pot > 0) || !(stack >= 0) || !Number.isFinite(pot) || !Number.isFinite(stack)) throw coded('SOLVER_SPEC_INVALID', 'pot/stack');
  const start = rootStateOf(rootState);
  const steps = [...(line ?? []).map((step) => ({ ...step, choice: false })), ...(observed ? [{ ...observed, choice: true }] : [])];
  if (steps.length > TREE_LIMITS.maxLineSteps + 1) throw coded('SOLVER_LINE_INVALID', 'the observed line is too long');
  const first = STREETS.indexOf(street);

  // A street both players saw through ends at an exit. Their commitments are equal there (a call matches, a check
  // adds nothing), so one number keys the next street's template.
  const exit = (next, commit) => {
    if (commit[0] !== commit[1]) throw coded('SOLVER_INTERNAL', 'a street closed with unequal commitments');
    return { type: 'exit', next, commit: commit[0], allIn: commit[0] >= stack };
  };
  const builder = (steps0, base) => createBlockBuilder({ pot, stack, config, deck: [], steps: steps0, base, exit });

  const templates = [];
  let nodes = 0;
  const add = (block, streetIndex, commit, runout) => {
    const template = flatten(block, streetIndex, commit, runout);
    nodes += template.size;
    if (nodes > maxTemplateNodes) throw coded('SOLVER_TOO_LARGE', 'the tree has too many template nodes');
    template.id = templates.length;
    templates.push(template);
    return template;
  };

  const rootBuilder = builder(steps, 0);
  let rootBlock;
  if (stack > 0) {
    rootBlock = rootBuilder.decide(first, start.player, [0, 0], 0, 0, start.checked, [], steps);
  } else {
    if (steps.length) throw coded('SOLVER_LINE_INVALID', 'nobody can act with nothing behind');
    if (start !== DEFAULT_ROOT) throw coded('SOLVER_SPEC_INVALID', 'rootState');
    rootBlock = rootBuilder.closeStreet(first, [0, 0], [], []);
  }
  if (!rootBuilder.resolved) throw coded('SOLVER_LINE_INVALID', 'the observed line does not lead to a decision');
  add(rootBlock, first, 0, stack <= 0);

  // The next streets, breadth first: a template's exits point at templates made after it.
  const byKey = new Map();
  for (let at = 0; at < templates.length; at += 1) {
    const template = templates[at];
    template.pendingExits.forEach(({ next, commit, allIn }, e) => {
      const key = `${allIn ? 'runout' : 'street'} ${next} ${commit}`;
      let child = byKey.get(key);
      if (child === undefined) {
        // After an all-in, what closeStreet does once the next card is out: another card, or the showdown.
        const block = allIn ? builder([], commit).closeStreet(next, [commit, commit], [], [])
          : builder([], commit).decide(next, 0, [commit, commit], 0, 0, false, [], []);
        child = add(block, next, commit, allIn).id;
        byKey.set(key, child);
      }
      template.exitTemplate[e] = child;
    });
    delete template.pendingExits;
  }
  return { street: first, pot, stack, deck: Uint8Array.from(deck), root: 0, templates, rootBlock };
}

/**
 * The tree the templates stand for, as buildTree builds it: the same nodes in the same order, with the same keys,
 * ids, amounts and cards. For tests and for a caller that wants the tree of a small spot.
 */
export function expandTemplates(set) {
  const decisions = [];
  let terminals = 0;
  let chances = 0;
  const { templates, deck } = set;
  function expand(t, node, dealt) {
    const T = templates[t];
    const kind = T.kind[node];
    if (kind === FOLD) { terminals += 1; return { type: 'fold', folder: T.player[node], amount: T.amount[node] }; }
    if (kind === SHOWDOWN) { terminals += 1; return { type: 'showdown', amount: T.amount[node] }; }
    if (kind === EXIT) {
      chances += 1;
      const out = { type: 'chance', street: STREETS[T.street + 1], cards: [], children: [] };
      const child = T.exitTemplate[T.exitIndex[node]];
      for (const card of deck) {
        if (dealt.includes(card)) continue;
        out.cards.push(card);
        out.children.push(expand(child, 0, [...dealt, card]));
      }
      return out;
    }
    const meta = T.meta[T.decisionIndex[node]];
    const out = { type: 'decision', id: decisions.length, player: T.player[node], street: STREETS[T.street],
      actions: meta.actions.map((action) => ({ kind: action.kind, to: action.to })), children: [], pot: meta.pot,
      toCall: meta.toCall, commit: [meta.commit[0], meta.commit[1]], base: meta.base };
    decisions.push(out);
    for (let a = 0; a < T.childCount[node]; a += 1) out.children.push(expand(t, T.kids[T.childStart[node] + a], dealt));
    return out;
  }
  const root = expand(set.root, 0, []);
  return { root, decisions, terminals, chances };
}

/**
 * Where everything sits in the storage, for hand counts `counts` = [n0, n1].
 *
 * Per template: `cellOffset[node]` of each decision node (actions x the acting player's hands, in preorder), `cells`,
 * the cards each exit deals (`cardCount`), and the size of one instance with everything below it:
 * size(T) = cells(T) + sum over exits e of cardCount x size(child of e), and the same count of decision instances
 * (`dsize`). The k-th card's child of exit e starts at offset + exitBase[e] + k x size(child); its decisions are
 * numbered from ordinal + exitDBase[e] + k x dsize(child). The storage of the whole tree is that order: the root
 * instance's cells, then each exit's children card by card, depth first (the canonical order).
 */
export function layoutOf(set, counts) {
  const { templates } = set;
  const out = new Array(templates.length);
  const order = templates.map((template) => template.id).sort((a, b) => templates[b].street - templates[a].street || a - b);
  for (const id of order) {
    const T = templates[id];
    const cellOffset = new Int32Array(T.size).fill(-1);
    let cells = 0;
    for (let node = 0; node < T.size; node += 1) {
      if (T.kind[node] !== DECISION) continue;
      cellOffset[node] = cells;
      cells += T.childCount[node] * counts[T.player[node]];
    }
    const cardCount = set.deck.length - (T.street - set.street);
    const exitBase = new Float64Array(T.exits);
    const exitDBase = new Float64Array(T.exits);
    let size = cells;
    let dsize = T.decisions;
    for (let e = 0; e < T.exits; e += 1) {
      const child = out[T.exitTemplate[e]];
      if (!child) throw coded('SOLVER_INTERNAL', 'an exit leads to a template of the same street');
      exitBase[e] = size;
      exitDBase[e] = dsize;
      size += cardCount * child.size;
      dsize += cardCount * child.dsize;
    }
    if (!Number.isSafeInteger(size)) throw coded('SOLVER_TOO_LARGE', 'the storage is too large to address');
    out[id] = { cells, cellOffset, cardCount, size, dsize, exitBase, exitDBase };
  }
  const root = out[set.root];
  return { counts: [counts[0], counts[1]], templates: out, cells: root.size, decisionInstances: root.dsize };
}

/**
 * Everything the kernel needs to solve a spot, from a spot description (the lab's format, any postflop street).
 * Checks it with the lab's own checks (spot.js normalizeSpotFields and focusOf), so a spot the lab refuses is refused
 * here with the same code; the lab itself still solves only the turn and the river. Builds no tree: the templates and
 * the layout are computed, the memory a solve needs is estimated (estimateKernelBytes, no worker), and a spot over
 * `maxBytes` is refused with SOLVER_TOO_LARGE before anything large is allocated.
 *
 * Returns { street, pot, stack, board (ints), deck, hands, templateSet, layout, focus, bytes }. The hands are the lab's
 * (rangeHands): the same hands in the same order as cfr.js solves them.
 */
export function prepareKernelSpot(spec, { maxBytes = KERNEL_LIMITS.maxBytes, maxTemplateNodes = KERNEL_LIMITS.maxTemplateNodes, rootState = null } = {}) {
  const normalized = normalizeSpotFields(spec, STREETS);
  const board = normalized.board.map((card) => cardInt(card));
  const hands = normalized.ranges.map((range) => rangeHands(range, board));
  if (!hands[0].c1.length || !hands[1].c1.length || !(pairMass(hands) > 0)) throw coded('SOLVER_RANGE_EMPTY', 'the two ranges cannot be dealt together on this board');
  const deck = [];
  for (let card = 0; card < 52; card += 1) if (!board.includes(card)) deck.push(card);
  const { rootBlock, ...templateSet } = buildTemplates({ street: normalized.street, pot: normalized.pot, stack: normalized.stack,
    config: normalized.tree, deck, line: normalized.line, observed: normalized.observed, rootState, maxTemplateNodes });
  const layout = layoutOf(templateSet, [hands[0].c1.length, hands[1].c1.length]);
  const spot = { street: normalized.street, pot: normalized.pot, stack: normalized.stack, board, deck, hands, templateSet, layout,
    focus: null, bytes: 0 };
  spot.bytes = estimateKernelBytes(spot, { threads: 0 }).total;
  if (!(spot.bytes <= maxBytes)) throw coded('SOLVER_TOO_LARGE', 'the spot needs more memory than the limit');
  spot.focus = focusOf({ root: rootBlock }, normalized);
  return spot;
}

/**
 * The decision nodes of `tree` (a JS tree of the same spot, as buildTree builds it) by kernel ordinal: nodes[k] is
 * the node the k-th decision instance stands for. The two are walked together by address (every (exit, card) step),
 * so a node is never matched by its place in a traversal (the kernel numbers a block's decisions before the blocks
 * below it; buildTree numbers them depth first). Every node is compared on the way: its kind, player, street,
 * actions and amounts, a chance node's cards. Any difference is SOLVER_INTERNAL.
 */
export function bindTree(spot, tree) {
  const { templateSet: set, layout } = spot;
  const { templates, deck } = set;
  if (!tree || !Array.isArray(tree.decisions) || tree.decisions.length !== layout.decisionInstances) {
    throw coded('SOLVER_INTERNAL', 'the tree does not have the decisions of the spot');
  }
  const nodes = new Array(layout.decisionInstances).fill(null);
  const fail = () => { throw coded('SOLVER_INTERNAL', 'the tree does not match the spot'); };
  function walk(t, node, js, ord, dealt) {
    const T = templates[t];
    const L = layout.templates[t];
    const kind = T.kind[node];
    if (!js || typeof js !== 'object') fail();
    if (kind === FOLD) {
      if (js.type !== 'fold' || js.folder !== T.player[node] || js.amount !== T.amount[node]) fail();
      return;
    }
    if (kind === SHOWDOWN) {
      if (js.type !== 'showdown' || js.amount !== T.amount[node]) fail();
      return;
    }
    if (kind === EXIT) {
      const e = T.exitIndex[node];
      const child = T.exitTemplate[e];
      const C = layout.templates[child];
      if (js.type !== 'chance' || js.street !== STREETS[T.street + 1] || !Array.isArray(js.cards) || !Array.isArray(js.children)
        || js.cards.length !== L.cardCount || js.children.length !== L.cardCount) fail();
      let k = 0;
      for (const card of deck) {
        if (dealt.includes(card)) continue;
        if (js.cards[k] !== card) fail();
        walk(child, 0, js.children[k], ord + L.exitDBase[e] + k * C.dsize, [...dealt, card]);
        k += 1;
      }
      return;
    }
    const meta = T.meta[T.decisionIndex[node]];
    const count = T.childCount[node];
    if (js.type !== 'decision' || js.player !== T.player[node] || js.street !== STREETS[T.street] || !Array.isArray(js.actions)
      || !Array.isArray(js.children) || js.actions.length !== count || js.children.length !== count) fail();
    for (let a = 0; a < count; a += 1) {
      if (js.actions[a]?.kind !== meta.actions[a].kind || js.actions[a]?.to !== meta.actions[a].to) fail();
    }
    const k = ord + T.decisionIndex[node];
    if (nodes[k] !== null) fail();
    nodes[k] = js;
    for (let a = 0; a < count; a += 1) walk(t, T.kids[T.childStart[node] + a], js.children[a], ord, dealt);
  }
  walk(set.root, 0, tree.root, 0, []);
  if (nodes.some((node) => node === null)) fail();
  return nodes;
}

/** Cells of each decision instance (actions x the acting player's hands), by kernel ordinal. */
export function decisionCells(spot) {
  const { templateSet: set, layout } = spot;
  const out = new Int32Array(layout.decisionInstances);
  (function walk(t, ord) {
    const T = set.templates[t];
    const L = layout.templates[t];
    for (let node = 0; node < T.size; node += 1) {
      if (T.kind[node] === DECISION) out[ord + T.decisionIndex[node]] = T.childCount[node] * layout.counts[T.player[node]];
    }
    for (let e = 0; e < T.exits; e += 1) {
      const child = T.exitTemplate[e];
      for (let k = 0; k < L.cardCount; k += 1) walk(child, ord + L.exitDBase[e] + k * layout.templates[child].dsize);
    }
  })(set.root, 0);
  return out;
}

/**
 * Shared storage (see kernel.js): the regret and strategy-sum arrays the kernel writes into, by kernel ordinal, taken
 * from the decision nodes of `tree` (a cfr.js solver's tree: createSolver gives every decision node its own
 * `regret` and `sum`). Refused with SOLVER_INTERNAL, before anything is solved, unless the tree matches the spot
 * (bindTree) and every array is a Float32Array of exactly the node's cells, on an ArrayBuffer of its own: two
 * decisions on one buffer would pass every length check and still write into each other, and a SharedArrayBuffer
 * can share its bytes with another buffer object (a structured clone of it), which no identity check sees.
 *
 * Once every array has passed, each node's `regret` and `sum` are fixed in place (data properties, not writable, not
 * configurable): an array put there later would be read by the tree's queries and never written by the kernel, so
 * assigning or redefining either one throws instead (this module and cfr.js are strict). Their cells are written as
 * before, and cfr.js assigns them only in createSolver, which has run by then. A property that cannot be fixed (an
 * accessor that cannot be redefined) refuses the binding; the nodes fixed before it stay fixed.
 */
export function bindStorage(spot, tree) {
  const nodes = bindTree(spot, tree);
  const cells = decisionCells(spot);
  const buffers = new Set();
  const regret = new Array(nodes.length);
  const sum = new Array(nodes.length);
  nodes.forEach((node, k) => {
    for (const array of [node.regret, node.sum]) {
      if (!(array instanceof Float32Array) || array.length !== cells[k] || !(array.buffer instanceof ArrayBuffer)
        || buffers.has(array.buffer)) {
        throw coded('SOLVER_INTERNAL', 'the storage of the tree does not match the spot');
      }
      buffers.add(array.buffer);
    }
    regret[k] = node.regret;
    sum[k] = node.sum;
  });
  nodes.forEach((node, k) => {
    try {
      Object.defineProperty(node, 'regret', { value: regret[k], writable: false, configurable: false, enumerable: true });
      Object.defineProperty(node, 'sum', { value: sum[k], writable: false, configurable: false, enumerable: true });
    } catch (error) {
      throw coded('SOLVER_INTERNAL', `the storage of the tree cannot be fixed in place: ${error?.message ?? error}`);
    }
  });
  return { nodes, regret, sum };
}

/**
 * The terminals of every template, for a utility table (kernel-utility.js): per template, in preorder, the node,
 * whether it is a fold or a showdown, who folded, and what each player has in.
 */
export function terminalsOf(spot) {
  return spot.templateSet.templates.map((T) => {
    const out = [];
    for (let node = 0; node < T.size; node += 1) {
      if (T.kind[node] !== FOLD && T.kind[node] !== SHOWDOWN) continue;
      out.push({ node, type: T.kind[node] === FOLD ? 'fold' : 'showdown', folder: T.kind[node] === FOLD ? T.player[node] : null,
        commit: [T.terminalCommit[2 * node], T.terminalCommit[2 * node + 1]] });
    }
    return out;
  });
}
