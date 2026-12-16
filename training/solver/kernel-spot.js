// The spot of a kernel solve: its description, templates and storage layout (pure: no I/O, no clock, no randomness).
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
//
// A spot is its description: one string, the normal form of what was asked for. The hands, the templates and the layout
// follow from it, in under a millisecond for a preset of the lab, so whoever solves a spot makes them again for itself
// (ownSpot): no array of a solve is ever in other hands, and no two parts of a spot can come from different games.
import { cardInt } from '../../shared/poker-eval.js';
import { pairMass } from './cfr.js';
import { NODE, isObject, listOf, plainTyped } from './kernel-base.js';
import { rangeHands } from './ranges.js';
import { focusOf, normalizeSpotFields } from './spot.js';
import { STREETS, TREE_LIMITS, createBlockBuilder } from './tree.js';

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
  if (value === null) return DEFAULT_ROOT;
  if (isObject(value) && !Array.isArray(value) && Object.keys(value).every((key) => key === 'player' || key === 'checked')) {
    if (value.player === 0 && value.checked === false) return DEFAULT_ROOT;
    if (value.player === 1 && value.checked === true) return { player: 1, checked: true };
  }
  throw coded('SOLVER_SPEC_INVALID', 'rootState');
}

/**
 * One street block (the JS nodes the builder made, exits as leaves) as a template of typed arrays, nodes in preorder,
 * and the exits it ends in, whose templates are not made yet: [template, exits].
 */
function flatten(block, street, commit) {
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
    const parent = order[parentOf[i]]; // none for the block itself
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
    } else {
      kind[i] = EXIT;
      exitIndex[i] = exits.length;
      exits.push(node);
    }
  });
  return [{ id: -1, street, commit, size, kind, player, amount, childStart, childCount, kids: Int32Array.from(kids),
    decisionIndex, decisions: meta.length, exitIndex, exits: exits.length, exitTemplate: new Int32Array(exits.length),
    meta, terminalCommit }, exits];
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
  const exit = (next, commit) => ({ type: 'exit', next, commit: commit[0], allIn: commit[0] >= stack });
  const builder = (steps0, base) => createBlockBuilder({ pot, stack, config, deck: [], steps: steps0, base, exit });

  const templates = [];
  const exitsOf = [];
  let nodes = 0;
  const add = (block, streetIndex, commit) => {
    const [template, exits] = flatten(block, streetIndex, commit);
    nodes += template.size;
    if (nodes > maxTemplateNodes) throw coded('SOLVER_TOO_LARGE', 'the tree has too many template nodes');
    template.id = templates.length;
    templates.push(template);
    exitsOf.push(exits);
    return template.id;
  };

  const rootBuilder = builder(steps, 0);
  let rootBlock;
  if (stack > 0) {
    rootBlock = rootBuilder.decide(first, start.player, [0, 0], 0, 0, start.checked, [], steps);
  } else {
    // Nobody acts: a line leads nowhere (unresolved below).
    if (start !== DEFAULT_ROOT) throw coded('SOLVER_SPEC_INVALID', 'rootState');
    rootBlock = rootBuilder.closeStreet(first, [0, 0], [], []);
  }
  if (!rootBuilder.resolved) throw coded('SOLVER_LINE_INVALID', 'the observed line does not lead to a decision');
  add(rootBlock, first, 0);

  // The next streets, breadth first: a template's exits point at templates made after it.
  const byKey = new Map();
  for (let at = 0; at < templates.length; at += 1) {
    exitsOf[at].forEach(({ next, commit, allIn }, e) => {
      const key = `${allIn ? 'runout' : 'street'} ${next} ${commit}`;
      let child = byKey.get(key);
      if (child === undefined) {
        // After an all-in, what closeStreet does once the next card is out: another card, or the showdown.
        const block = allIn ? builder([], commit).closeStreet(next, [commit, commit], [], [])
          : builder([], commit).decide(next, 0, [commit, commit], 0, 0, false, [], []);
        child = add(block, next, commit);
        byKey.set(key, child);
      }
      templates[at].exitTemplate[e] = child;
    });
  }
  return { street: first, pot, stack, deck: Uint8Array.from(deck), root: 0, templates, rootBlock };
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
  if (templates.some((template, t) => template.id !== t)) throw coded('SOLVER_INTERNAL', 'a template is not at its own number');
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
    // cellOffset holds 32-bit integers: a block past them would be addressed at the wrong cells.
    if (cells > 0x7fffffff) throw coded('SOLVER_TOO_LARGE', 'a street block is too large to address');
    const cardCount = set.deck.length - (T.street - set.street);
    const exitBase = new Float64Array(T.exits);
    const exitDBase = new Float64Array(T.exits);
    let size = cells;
    let dsize = T.decisions;
    for (let e = 0; e < T.exits; e += 1) {
      const below = T.exitTemplate[e];
      const child = out[below]; // of the next street: laid out before this one
      if (!child || templates[below].street !== T.street + 1) throw coded('SOLVER_INTERNAL', 'an exit does not lead to the next street');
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

// ------------------------------------------------------------ the description
/** The description of a normalized spot (spot.js normalizeSpotFields) that starts at `rootState`: one string for one spot. */
export const describeSpot = (normalized, rootState) => JSON.stringify({ ...normalized, rootState: rootStateOf(rootState) });

/**
 * What a description says: { normalized, focus, spot }, everything made here. `spot` is { description, street, pot,
 * stack, board (ints), deck, hands, templateSet, layout }, `focus` the decision its line is about (spot.js focusOf).
 * Refuses what normalizeSpotFields, the ranges' hands, buildTemplates and focusOf refuse, with the same codes, and any
 * string but the one describeSpot gives for that spot: each spot has one description, so spots are compared by it (the
 * same cards in another board order are another spot). The limits of normalizeSpotFields bound the templates of any
 * description; `maxTemplateNodes` is for a caller who wants fewer.
 */
export function readSpot(description, maxTemplateNodes = Infinity) {
  let fields = null;
  try { fields = JSON.parse(description); } catch { /* not a description */ } // (what only converts to one is refused below)
  if (!isObject(fields)) throw coded('SOLVER_SPEC_INVALID', 'a spot without its description');
  const { rootState, ...rest } = fields;
  const normalized = normalizeSpotFields(rest, STREETS);
  if (describeSpot(normalized, rootState) !== description) throw coded('SOLVER_SPEC_INVALID', 'a description that is not in its normal form');
  const { street, pot, stack } = normalized;
  const board = normalized.board.map((card) => cardInt(card));
  const hands = normalized.ranges.map((range) => rangeHands(range, board));
  if (!(pairMass(hands) > 0)) throw coded('SOLVER_RANGE_EMPTY', 'the two ranges cannot be dealt together on this board');
  const deck = [];
  for (let card = 0; card < 52; card += 1) if (!board.includes(card)) deck.push(card);
  const { rootBlock, ...templateSet } = buildTemplates({ street, pot, stack, config: normalized.tree, deck, line: normalized.line,
    observed: normalized.observed, rootState, maxTemplateNodes });
  const focus = focusOf({ root: rootBlock }, normalized);
  const layout = layoutOf(templateSet, [hands[0].c1.length, hands[1].c1.length]);
  return { normalized, focus, spot: { description, street, pot, stack, board, deck, hands, templateSet, layout } };
}

/**
 * Whether `given` says what `own` does: `own` is plain data of ours (numbers, strings, lists, typed arrays, objects of
 * these), and everything in it must be in `given`, in its place. What `given` has besides is not looked at.
 */
function sameData(own, given) {
  if (!isObject(own)) return own === given;
  if (Array.isArray(own)) {
    const list = listOf(given, own.length);
    return list !== null && own.every((value, k) => sameData(value, list[k]));
  }
  if (ArrayBuffer.isView(own)) return plainTyped(given, own.constructor.name)?.length === own.length && own.every((value, k) => value === given[k]);
  return isObject(given) && Object.keys(own).every((key) => sameData(own[key], given[key]));
}

/**
 * The spot a solve computes on, made from the description of `given` alone, with no array of `given` in it: nothing
 * done to `given` later changes the solve. A spot that does not say what its description does (other stakes, another
 * range, a layout of another spot, an array whose memory was taken away) is refused with SOLVER_SPEC_INVALID, never
 * solved as one of the two games it names.
 */
export function ownSpot(given) {
  const { spot } = readSpot(isObject(given) ? given.description : null);
  if (!sameData(spot, given)) throw coded('SOLVER_SPEC_INVALID', 'the spot is not the one its description names');
  return spot;
}
