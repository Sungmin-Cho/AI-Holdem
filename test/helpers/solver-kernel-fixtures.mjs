// Fixtures and slow independent calculations for the solver kernel's tests (training/solver/kernel*.js): the lab's
// preset spots, the cfr.js reference of a kernel spot, storage flattened by kernel ordinal, and a hand-by-hand
// enumeration of best-response and average-strategy values for any utility table (no vectors, no card-sum shortcut).
import { getEventListeners } from 'node:events';
import { cardInt, scoreCards } from '../../shared/poker-eval.js';
import { parsePreflopKeyV3 } from '../../shared/preflop-key.js';
import { chartForKey } from '../../training/ranges/charts-v3.js';
import { createSolver } from '../../training/solver/cfr.js';
import { icmModel } from '../../training/solver/icm-table.js';
import { bindTree, decisionCells, terminalsOf } from '../../training/solver/kernel-tree.js';
import { presetSpot } from '../../training/solver/presets.js';
import { normalizeSpotFields } from '../../training/solver/spot.js';
import { STREETS, buildTree } from '../../training/solver/tree.js';

export const chartOf = (key) => {
  if (!parsePreflopKeyV3(key)) return null;
  const chart = chartForKey(key);
  return { raise: chart.raise, call: chart.call };
};

export const TURN = ['Ks', '9d', '4c', '7h'];
export const RIVER = [...TURN, '2s'];

/** A lab preset spot (6-max BTN against BB, single-raised pot, checked through) with the lab tree `tree`. */
export function presetSpec(street, tree) {
  return presetSpot({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street, flopLine: 'xx', turnLine: 'xx',
    board: street === 'river' ? RIVER : TURN, tree }, chartOf).spec;
}

/** A spot description in the lab's format. */
export const spec = (fields) => ({ schemaVersion: 1, tree: {}, line: null, observed: null, ...fields });

/** The JS tree buildTree builds for a kernel spot's description (the same deck, line and observed action). */
export function treeFor(kernelSpot, description) {
  const normalized = normalizeSpotFields(description, STREETS);
  return buildTree({ street: normalized.street, pot: normalized.pot, stack: normalized.stack, config: normalized.tree,
    deck: Array.from(kernelSpot.templateSet.deck), line: normalized.line, observed: normalized.observed });
}

/** A cfr.js solver of the same game (a tournament spot's valued with its own ICM model), with its tree and the tree's decisions by kernel ordinal. */
export function referenceFor(kernelSpot, description) {
  const tree = treeFor(kernelSpot, description);
  const normalized = normalizeSpotFields(description, STREETS);
  const solver = createSolver({ tree, board: kernelSpot.board, hands: kernelSpot.hands, ...(normalized.utility ? { utility: icmModel(normalized) } : {}) });
  return { tree, solver, nodes: bindTree(kernelSpot, tree) };
}

/** The bytes of Float32Array pages, one after the other. */
export function bytesOf(pages) {
  return Buffer.concat(pages.map((page) => Buffer.from(page.buffer, page.byteOffset, page.byteLength)));
}

/** cfr.js storage in the kernel's canonical order: every decision's array, by kernel ordinal. */
export function referenceBytes(nodes) {
  return { regrets: bytesOf(nodes.map((node) => node.regret)), sums: bytesOf(nodes.map((node) => node.sum)) };
}

/** Canonical pages as two Buffers. */
export function kernelBytes(pages) {
  return { regrets: bytesOf(pages.regrets), sums: bytesOf(pages.sums) };
}

/**
 * Canonical storage split by kernel ordinal: { regret[k], sum[k] } views. In the canonical order every decision
 * instance's cells follow the one before (the layout and the ordinals follow the same recursion).
 */
export function byOrdinal(kernelSpot, pages) {
  const cells = decisionCells(kernelSpot);
  const join = (list) => {
    const total = list.reduce((sum, page) => sum + page.length, 0);
    const out = new Float32Array(total);
    let at = 0;
    for (const page of list) { out.set(page, at); at += page.length; }
    return out;
  };
  const regrets = join(pages.regrets);
  const sums = join(pages.sums);
  const regret = [];
  const sum = [];
  let at = 0;
  for (let k = 0; k < cells.length; k += 1) {
    regret.push(regrets.subarray(at, at + cells[k]));
    sum.push(sums.subarray(at, at + cells[k]));
    at += cells[k];
  }
  if (at !== regrets.length) throw new Error('the pages do not hold the decisions of the spot');
  return { regret, sum };
}

/** The average strategy of one decision (cfr.js's definition), from its storage, as [a * n + i]. */
export function averageOf(regret, sum, actions, n) {
  const out = new Float64Array(actions * n);
  for (let i = 0; i < n; i += 1) {
    let total = 0;
    for (let a = 0; a < actions; a += 1) total += sum[a * n + i];
    if (total > 0) { for (let a = 0; a < actions; a += 1) out[a * n + i] = sum[a * n + i] / total; continue; }
    let positive = 0;
    for (let a = 0; a < actions; a += 1) if (regret[a * n + i] > 0) positive += regret[a * n + i];
    for (let a = 0; a < actions; a += 1) out[a * n + i] = positive > 0 ? (regret[a * n + i] > 0 ? regret[a * n + i] / positive : 0) : 1 / actions;
  }
  return out;
}

/**
 * A utility table for kernel-utility.js generalUtility, terminal by terminal: `fold(amount, folder, p)` and
 * `showdown(amount, p)` -> { win, lose, tie } give player p's values.
 */
export function utilityTable(kernelSpot, { fold, showdown }) {
  const lists = terminalsOf(kernelSpot);
  return {
    templates: kernelSpot.templateSet.templates.map((T, t) => lists[t].map(({ node, type, folder }) => {
      const amount = T.amount[node];
      if (type === 'fold') return { u: [fold(amount, folder, 0), fold(amount, folder, 1)] };
      const mine = [showdown(amount, 0), showdown(amount, 1)];
      return { win: [mine[0].win, mine[1].win], lose: [mine[0].lose, mine[1].lose], tie: [mine[0].tie, mine[1].tie] };
    })),
  };
}

/** The same functions as a utility of JS tree terminals, for enumerateValues. */
export const utilityOfNode = ({ fold, showdown }) => (node, p, outcome) => (outcome === 'fold' ? fold(node.amount, node.folder, p) : showdown(node.amount, p)[outcome]);

export const CHIP = {
  fold: (amount, folder, p) => (folder === p ? -amount : amount),
  showdown: (amount) => ({ win: amount, lose: -amount, tie: 0 }),
};

/**
 * Best-response and average-strategy values of each player, per hand pair, for a utility given per terminal node
 * of the JS tree (`utilityOf(node, p, outcome)`, outcome 'fold' | 'win' | 'lose' | 'tie'). `strategyOf(node)` is the
 * average strategy of a decision node as [a * n + i]. Returns { best: [b0, b1], value: [v0, v1] }, each divided by
 * the pair mass as the kernel does. At a node `locked` names, its player does not choose: the best response weighs the
 * actions by `strategyOf(node)` there too.
 */
export function enumerateValues({ tree, hands, board, strategyOf, utilityOf, locked = () => false }) {
  const n = [hands[0].c1.length, hands[1].c1.length];
  const cards = (p, i) => [hands[p].c1[i], hands[p].c2[i]];
  const scoreOf = new Map();
  const strength = (hand, dealt) => {
    const key = `${hand.join(',')}|${dealt.join(',')}`;
    if (!scoreOf.has(key)) scoreOf.set(key, scoreCards([...hand, ...board, ...dealt]));
    return scoreOf.get(key);
  };
  const outcomeOf = (node, p, mine, theirs, dealt) => {
    if (node.type === 'fold') return utilityOf(node, p, 'fold');
    const a = strength(mine, dealt);
    const b = strength(theirs, dealt);
    return utilityOf(node, p, a > b ? 'win' : a < b ? 'lose' : 'tie');
  };
  const disjoint = (list) => new Set(list).size === list.length;
  const strategies = new Map();
  const sigma = (node) => {
    if (!strategies.has(node)) strategies.set(node, strategyOf(node));
    return strategies.get(node);
  };
  // Player p holding hand i against opponent hand j: both on their average strategies.
  function pairValue(node, p, i, j, dealt) {
    if (node.type === 'fold' || node.type === 'showdown') return outcomeOf(node, p, cards(p, i), cards(1 - p, j), dealt);
    if (node.type === 'chance') {
      const held = [...cards(p, i), ...cards(1 - p, j), ...dealt];
      let total = 0;
      node.cards.forEach((card, k) => {
        if (!held.includes(card)) total += pairValue(node.children[k], p, i, j, [...dealt, card]);
      });
      return total / (52 - board.length - dealt.length - 4);
    }
    const actor = node.player;
    const hand = actor === p ? i : j;
    const s = sigma(node);
    let total = 0;
    node.children.forEach((child, a) => { total += s[a * n[actor] + hand] * pairValue(child, p, i, j, dealt); });
    return total;
  }
  // Player p's best response with hand i, the opponent's reach given per opponent hand.
  function bestValue(node, p, i, reach, dealt) {
    if (node.type === 'fold' || node.type === 'showdown') {
      let total = 0;
      for (let j = 0; j < n[1 - p]; j += 1) {
        if (reach[j] === 0 || !disjoint([...cards(p, i), ...cards(1 - p, j), ...dealt])) continue;
        total += reach[j] * outcomeOf(node, p, cards(p, i), cards(1 - p, j), dealt);
      }
      return total;
    }
    if (node.type === 'chance') {
      let total = 0;
      node.cards.forEach((card, k) => {
        if (cards(p, i).includes(card)) return;
        const next = reach.map((x, j) => (cards(1 - p, j).includes(card) ? 0 : x));
        total += bestValue(node.children[k], p, i, next, [...dealt, card]);
      });
      return total / (52 - board.length - dealt.length - 4);
    }
    if (node.player === p) {
      const values = node.children.map((child) => bestValue(child, p, i, reach, dealt));
      return locked(node) ? values.reduce((sum, v, a) => sum + sigma(node)[a * n[p] + i] * v, 0) : Math.max(...values);
    }
    const s = sigma(node);
    const m = n[1 - p];
    let total = 0;
    node.children.forEach((child, a) => { total += bestValue(child, p, i, reach.map((x, j) => x * s[a * m + j]), dealt); });
    return total;
  }
  let pairs = 0;
  for (let i = 0; i < n[0]; i += 1) {
    for (let j = 0; j < n[1]; j += 1) if (disjoint([...cards(0, i), ...cards(1, j)])) pairs += hands[0].weight[i] * hands[1].weight[j];
  }
  const best = [0, 0];
  const value = [0, 0];
  for (const p of [0, 1]) {
    const weights = Array.from(hands[1 - p].weight);
    for (let i = 0; i < n[p]; i += 1) {
      best[p] += hands[p].weight[i] * bestValue(tree.root, p, i, weights, []);
      for (let j = 0; j < n[1 - p]; j += 1) {
        if (!disjoint([...cards(p, i), ...cards(1 - p, j)])) continue;
        value[p] += hands[p].weight[i] * hands[1 - p].weight[j] * pairValue(tree.root, p, i, j, []);
      }
    }
  }
  return { best: best.map((x) => x / pairs), value: value.map((x) => x / pairs), pairs };
}

/** The average strategy of every decision of a JS tree from kernel pages: (node) => [a * n + i]. */
export function strategyFromPages(kernelSpot, tree, pages) {
  const nodes = bindTree(kernelSpot, tree);
  const storage = byOrdinal(kernelSpot, pages);
  const ordinal = new Map(nodes.map((node, k) => [node, k]));
  return (node) => {
    const k = ordinal.get(node);
    return averageOf(storage.regret[k], storage.sum[k], node.actions.length, kernelSpot.hands[node.player].c1.length);
  };
}

/**
 * Reach-weighted strategy difference (the G1 tolerance, issue 412): at every (decision, hand of the actor) the total
 * variation between two average strategies, weighted by the hand's own reach under the first one.
 */
export function strategyDifference(tree, hands, first, second) {
  let weighted = 0;
  let mass = 0;
  (function visit(node, reach, dealt) {
    if (node.type === 'fold' || node.type === 'showdown') return;
    if (node.type === 'chance') {
      node.cards.forEach((card, k) => {
        const next = reach.map((list, p) => list.map((x, i) => (hands[p].c1[i] === card || hands[p].c2[i] === card ? 0 : x)));
        visit(node.children[k], next, [...dealt, card]);
      });
      return;
    }
    const p = node.player;
    const n = hands[p].c1.length;
    const a = first(node);
    const b = second(node);
    for (let i = 0; i < n; i += 1) {
      let tv = 0;
      for (let x = 0; x < node.actions.length; x += 1) tv += Math.abs(a[x * n + i] - b[x * n + i]);
      weighted += reach[p][i] * tv / 2;
      mass += reach[p][i];
    }
    node.children.forEach((child, x) => {
      const next = reach.map((list, q) => (q === p ? list.map((r, i) => r * a[x * n + i]) : list));
      visit(child, next, dealt);
    });
  })(tree.root, [Array.from(hands[0].weight), Array.from(hands[1].weight)], []);
  return mass > 0 ? weighted / mass : 0;
}

/**
 * Calls `hook(n)` before the n-th call of `object[key]` from now on, until the returned function is called. A solve reads
 * nothing of its caller's while it runs, so a test that has to act (or to fail something) in the middle of an operation
 * does it in a built-in the kernel calls there: FILL in every traversal of any part, Math.abs where the split order
 * checks child vectors (in the coordinator's thread only).
 */
export function beforeCalls(object, key, hook) {
  const own = object[key];
  let calls = 0;
  object[key] = function called(...args) {
    calls += 1;
    hook(calls);
    return own.apply(this, args);
  };
  return () => { object[key] = own; };
}
export const FILL = [Object.getPrototypeOf(Float64Array.prototype), 'fill'];

/** A spot (or any plain data) with every list and typed array of it copied: nothing in it is the original's. */
export const copyOf = (value) => structuredClone(value);

/** Empties everything `value` is made of: typed arrays zeroed and their memory taken away, lists cleared, fields gone. */
export function ruin(value) {
  if (ArrayBuffer.isView(value)) {
    if (value.length === 0) return; // gone already
    value.fill(0);
    structuredClone(value.buffer, { transfer: [value.buffer] });
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  for (const key of Object.keys(value)) ruin(value[key]);
  if (Array.isArray(value)) value.length = 0;
  else for (const key of Object.keys(value)) delete value[key];
}

/** Takes every abort listener off a signal, so that nobody is told of an abort any more; returns how many there were. */
export function deafen(signal) {
  const listeners = getEventListeners(signal, 'abort');
  for (const listener of listeners) signal.removeEventListener('abort', listener);
  if (getEventListeners(signal, 'abort').length) throw new Error('a listener stayed');
  return listeners.length;
}

export { cardInt };
