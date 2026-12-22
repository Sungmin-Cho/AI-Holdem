// Kernel spots from the outside (pure: no I/O, no clock, no randomness): preparing one from a description in the lab's
// format, the tree its templates stand for, and pairing it with a tree buildTree built, whose storage the kernel then
// shares. What a spot is made of is in kernel-spot.js.
import { NODE, isObject, listOf } from './kernel-base.js';
import { estimateKernelBytes } from './kernel-split.js';
import { KERNEL_LIMITS, buildTemplates, describeSpot, layoutOf, ownSpot, readSpot } from './kernel-spot.js';
import { checkLocks, decisionCells, sealBinding } from './kernel.js';
import { normalizeSpotFields } from './spot.js';
import { STREETS } from './tree.js';

export { KERNEL_LIMITS, NODE, buildTemplates, decisionCells, layoutOf };
const { FOLD, SHOWDOWN, EXIT } = NODE;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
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
 * The tree the templates stand for, made as it is read: a node is made the first time it is reached, with the keys and
 * values expandTemplates gives it (no `id`: buildTree's depth-first numbers need the whole tree), and its children the
 * first time they are read (the same array from then on). Nothing is solved with it: a query reads the kernel's storage by
 * a decision's address. Returns:
 *   root               the root node
 *   addressOf(node)    a decision's address for kernel-split.js resolveAddress: { slot, deal, exit, next, node }
 *   parentOf(node)     { node, index }: the node it is a child of and its place there, or null for the root
 *   structure          what solution.js would otherwise walk the whole tree for, by template (the betting does not
 *                      depend on the cards dealt): opponentDecides(node, p) and deepest(p)
 *   nodes              how many nodes have been made
 * A spot whose third street deals again (none of the lab's) is SOLVER_INTERNAL where that deal is reached.
 */
export function lazyTree(given) {
  const spot = ownSpot(given);
  const { templates, deck: cardsOfDeck, root: rootTemplate } = spot.templateSet;
  const deck = Array.from(cardsOfDeck);
  const where = new WeakMap();
  const parents = new WeakMap();
  let made = 0;
  const lazyChildren = (out, build) => {
    Object.defineProperty(out, 'children', { enumerable: true, configurable: true, get() {
      const list = build();
      Object.defineProperty(out, 'children', { value: list, enumerable: true, writable: false, configurable: false });
      return list;
    } });
  };
  function make(t, x, at, parent, index) {
    const T = templates[t];
    const kind = T.kind[x];
    let out;
    if (kind === FOLD) out = { type: 'fold', folder: T.player[x], amount: T.amount[x] };
    else if (kind === SHOWDOWN) out = { type: 'showdown', amount: T.amount[x] };
    else if (kind === EXIT) {
      const e = T.exitIndex[x];
      const child = T.exitTemplate[e];
      out = { type: 'chance', street: STREETS[T.street + 1], cards: deck.filter((card) => !at.dealt.includes(card)), children: null };
      lazyChildren(out, () => out.cards.map((card, k) => {
        let below;
        if (at.slot === -1) below = { slot: e, deal: deck.indexOf(card), exit: -1, next: -1 };
        else if (at.exit === -1) below = { slot: at.slot, deal: at.deal, exit: e, next: k };
        else throw coded('SOLVER_INTERNAL', 'a deal below the third street');
        return make(child, 0, { ...below, dealt: [...at.dealt, card] }, out, k);
      }));
    } else {
      const meta = T.meta[T.decisionIndex[x]];
      out = { type: 'decision', player: T.player[x], street: STREETS[T.street], actions: meta.actions.map((action) => ({ kind: action.kind, to: action.to })),
        children: null, pot: meta.pot, toCall: meta.toCall, commit: [meta.commit[0], meta.commit[1]], base: meta.base };
      lazyChildren(out, () => Array.from({ length: T.childCount[x] }, (_, a) => make(t, T.kids[T.childStart[x] + a], at, out, a)));
    }
    made += 1;
    where.set(out, { t, x, at });
    if (parent) parents.set(out, { node: parent, index });
    return out;
  }
  // Per template and node, for each player p: whether p's opponent still decides from there on (the node included), and
  // the most decisions p meets down any line. A template's exits lead to the next street's, which are done first.
  const decides = new Array(templates.length);
  const deepest = new Array(templates.length);
  const order = [...templates.keys()].sort((a, b) => templates[b].street - templates[a].street);
  for (const t of order) {
    const T = templates[t];
    const d = new Uint8Array(2 * T.size);
    const m = new Int32Array(2 * T.size);
    // A node comes after its parent in a template: from the last one back, every child is done before its parent.
    for (let x = T.size - 1; x >= 0; x -= 1) {
      for (let p = 0; p < 2; p += 1) {
        if (T.kind[x] === EXIT) {
          const child = T.exitTemplate[T.exitIndex[x]];
          d[2 * x + p] = decides[child][p];
          m[2 * x + p] = deepest[child][p];
        } else if (T.kind[x] === NODE.DECISION) {
          let any = T.player[x] !== p ? 1 : 0;
          let most = 0;
          for (let a = 0; a < T.childCount[x]; a += 1) {
            const kid = T.kids[T.childStart[x] + a];
            any |= d[2 * kid + p];
            most = Math.max(most, m[2 * kid + p]);
          }
          d[2 * x + p] = any;
          m[2 * x + p] = (T.player[x] === p ? 1 : 0) + most;
        }
      }
    }
    decides[t] = d;
    deepest[t] = m;
  }
  const root = make(rootTemplate, 0, { slot: -1, deal: -1, exit: -1, next: -1, dealt: [] }, null, -1);
  return {
    root,
    addressOf(node) {
      const found = where.get(node);
      if (!found || templates[found.t].kind[found.x] !== NODE.DECISION) throw coded('SOLVER_INTERNAL', 'not a decision of this tree');
      const { slot, deal, exit, next } = found.at;
      return { slot, deal, exit, next, node: found.x };
    },
    parentOf: (node) => parents.get(node) ?? null,
    structure: Object.freeze({
      opponentDecides(node, p) {
        const found = where.get(node);
        if (!found) throw coded('SOLVER_INTERNAL', 'not a node of this tree');
        return decides[found.t][2 * found.x + p] === 1;
      },
      deepest: (p) => Math.max(1, deepest[rootTemplate][p]),
    }),
    get nodes() { return made; },
  };
}

/**
 * Everything the kernel needs to solve a spot, from a spot description (the lab's format, any postflop street).
 * Checks it with the lab's own checks (spot.js normalizeSpotFields and focusOf), so a spot the lab refuses is refused
 * here with the same code (except an action whose amount rounds to 0: SOLVER_SPEC_INVALID here, SOLVER_LINE_INVALID in
 * the lab); the lab itself still solves only the turn and the river. Builds no tree: the templates and
 * the layout are computed, the memory a solve needs is estimated (estimateKernelBytes, no worker), and a spot over
 * `maxBytes` is refused with SOLVER_TOO_LARGE before anything large is allocated. `maxTemplateNodes` and `rootState`
 * are buildTemplates'.
 *
 * Returns { description, street, pot, stack, board (ints), deck, hands, templateSet, layout, focus, bytes }. The hands
 * are the lab's (rangeHands): the same hands in the same order as cfr.js solves them. `description` (kernel-spot.js) is
 * the spot in one string: every solve makes the rest from it again, and refuses a spot that says anything else.
 */
export function prepareKernelSpot(spec, { maxBytes = KERNEL_LIMITS.maxBytes, maxTemplateNodes = KERNEL_LIMITS.maxTemplateNodes, rootState = null } = {}) {
  const { focus, spot } = readSpot(describeSpot(normalizeSpotFields(spec, STREETS), rootState), maxTemplateNodes);
  const bytes = estimateKernelBytes(spot, { threads: 0 }).total;
  if (!(bytes <= maxBytes)) throw coded('SOLVER_TOO_LARGE', 'the spot needs more memory than the limit');
  return { ...spot, focus, bytes };
}

/**
 * The decision nodes of `tree` (a JS tree of the same spot, as buildTree builds it) by kernel ordinal: nodes[k] is
 * the node the k-th decision instance stands for. The two are walked together by address (every (exit, card) step),
 * so a node is never matched by its place in a traversal (the kernel numbers a block's decisions before the blocks
 * below it; buildTree numbers them depth first). Every field buildTree gives a node is read once and compared on the
 * way (the solver that shares the storage answers from them: what is in the pot and who has put in what is part of
 * every value it reports), and the tree's own list of decisions must be the ones met, in that order. Any difference is
 * SOLVER_INTERNAL. Whose hands the tree is solved with is not in it: that the two are solved as one game is up to
 * whoever pairs them.
 */
export function bindTree(given, tree) {
  const { templateSet: set, layout } = ownSpot(given);
  const { templates, deck } = set;
  const fail = () => { throw coded('SOLVER_INTERNAL', 'the tree does not match the spot'); };
  if (!isObject(tree)) fail();
  const decisions = listOf(tree.decisions, layout.decisionInstances) ?? fail();
  const nodes = new Array(layout.decisionInstances);
  let met = 0;
  function walk(t, node, js, ord, dealt) {
    const T = templates[t];
    const L = layout.templates[t];
    const kind = T.kind[node];
    if (!isObject(js)) fail();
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
      if (js.type !== 'chance' || js.street !== STREETS[T.street + 1]) fail();
      const cards = listOf(js.cards, L.cardCount) ?? fail();
      const children = listOf(js.children, L.cardCount) ?? fail();
      let k = 0;
      for (const card of deck) {
        if (dealt.includes(card)) continue;
        if (cards[k] !== card) fail();
        walk(child, 0, children[k], ord + L.exitDBase[e] + k * C.dsize, [...dealt, card]);
        k += 1;
      }
      return;
    }
    const meta = T.meta[T.decisionIndex[node]];
    const count = T.childCount[node];
    if (js.type !== 'decision' || js.player !== T.player[node] || js.street !== STREETS[T.street]) fail();
    const actions = listOf(js.actions, count) ?? fail();
    const children = listOf(js.children, count) ?? fail();
    for (let a = 0; a < count; a += 1) {
      const { kind: does, to } = actions[a] ?? {};
      if (does !== meta.actions[a].kind || to !== meta.actions[a].to) fail();
    }
    const commit = listOf(js.commit, 2) ?? fail();
    if (js.pot !== meta.pot || js.toCall !== meta.toCall || js.base !== meta.base || commit[0] !== meta.commit[0] || commit[1] !== meta.commit[1]) fail();
    if (decisions[met] !== js || js.id !== met) fail();
    met += 1;
    nodes[ord + T.decisionIndex[node]] = js;
    for (let a = 0; a < count; a += 1) walk(t, T.kids[T.childStart[node] + a], children[a], ord, dealt);
  }
  walk(set.root, 0, tree.root, 0, []);
  return nodes;
}

/**
 * Shared storage (see kernel.js sealBinding): the regret and strategy-sum arrays the kernel writes into, by kernel
 * ordinal, taken from the decision nodes of `tree` (a cfr.js solver's tree: createSolver gives every decision node its
 * own `regret` and `sum`, and assigns them only there, which has run by then). Refused with SOLVER_INTERNAL, before
 * anything is solved, unless the tree matches the spot (bindTree) and every array is a Float32Array of exactly the
 * node's cells on an ordinary ArrayBuffer of its own. Once bound, the nodes' arrays and the binding are fixed.
 */
export function bindStorage(given, tree) {
  const spot = ownSpot(given); // once: the spot the tree is compared with is the spot the storage is bound to
  return sealBinding(spot, bindTree(spot, tree));
}

/**
 * Puts a solve's storage (canonical pages, as tools/solver-workers.js copies or exports them) under the decisions of a
 * JS tree: `nodes` are its decisions by kernel ordinal (bindTree), and each gets its `regret` and `sum` as views of
 * the pages. The canonical order is the order of the ordinals (kernel-spot.js layoutOf counts cells and decisions in
 * one recursion) and a decision is in one page. Pages that do not come out even are SOLVER_INTERNAL, and then no
 * decision has been given anything.
 */
export function layStorage(given, nodes, pages) {
  const cells = decisionCells(ownSpot(given));
  const bad = () => coded('SOLVER_INTERNAL', 'the storage is not that of the spot');
  if (nodes.length !== cells.length) throw bad();
  const cut = (list) => {
    const out = new Array(cells.length);
    let page = 0;
    let at = 0;
    for (let k = 0; k < cells.length; k += 1) {
      while (page < list.length && at === list[page].length) { page += 1; at = 0; }
      if (page === list.length || at + cells[k] > list[page].length) throw bad();
      out[k] = list[page].subarray(at, at + cells[k]);
      at += cells[k];
    }
    while (page < list.length && at === list[page].length) { page += 1; at = 0; }
    if (page !== list.length) throw bad();
    return out;
  };
  const regret = cut(pages.regrets);
  const sum = cut(pages.sums);
  nodes.forEach((node, k) => { node.regret = regret[k]; node.sum = sum[k]; });
}

/**
 * Puts the locks of a kernel solve (locks.js packLocks) under the decisions of a JS tree, `nodes` as for layStorage: each
 * locked decision gets its strategy as its `lock`, a view of the shared memory, and cfr.js's query methods read it there;
 * every other decision has none (as cfr.js createSolver does, a lock an earlier solve of the tree laid goes).
 */
export function layLocks(given, nodes, locks) {
  const spot = ownSpot(given);
  const { index, cells } = checkLocks(spot, locks);
  const lengths = decisionCells(spot);
  if (nodes.length !== lengths.length) throw coded('SOLVER_INTERNAL', 'the locks are not those of the tree');
  nodes.forEach((node, k) => { node.lock = index[k] >= 0 ? cells.subarray(index[k], index[k] + lengths[k]) : null; });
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
