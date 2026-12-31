// One item of the precomputed library (#577, pure): a flop spot solved to the end, as the numbers its flop decisions show.
//
//   identity  itemSpec: the spot, where its ranges come from and how it is solved. Its SHA-256 (itemHash) is the item's address.
//             How many threads solved it, on which engine and when is in neither the identity nor the content: the numbers do not
//             depend on it.
//   content   { spec, end: { iterations, gapShare }, nodes: [[reach, overall, classes], ...] }, whole numbers only (UNITS),
//             the nodes in the order flopLines lists them. What the spot and its tree already say (paths, actions, pots) is not
//             written again.
//
// A content is looked at every time it is read (decodeItem). That finds one that was cut short, damaged, is of another spot or of a
// solve that had not ended. It does not find numbers someone made up: only solving again does. But whatever its numbers are, a content
// that is taken is of the size and shape its spot says, with every number in its range, so nothing read from it can go on
// for ever, divide by what is not there, or reach past the item.
import { canonicalJson, hashCanonical } from '../../../shared/decision-observation.js';
import { HAND_CLASSES, HAND_CLASS_INDEX } from '../../../shared/poker-eval.js';
import { buildTemplates } from '../kernel-spot.js';
import { SOLUTION_LIMITS } from '../solution.js';
import { normalizeSpec } from '../spot.js';

export const ITEM_SCHEMA = 1;
/**
 * How an item is solved: to a gap of `goal` of the pot, measured every `every` iterations, and at most `maxIterations`. `rules`
 * goes up by one whenever the same spot comes to other numbers than before (a change to the solver kernel's arithmetic, or to
 * what an answer says of a node); items of older rules are then not found, and are solved again.
 */
export const SOLVE = Object.freeze({ rules: 1, goal: 0.003, every: 20, maxIterations: 1000 });
/** What one of each number is: a frequency 1e-4, a share (of the deals, of a range) and the gap 1e-6, a value 1e-3 big blinds. */
export const UNITS = Object.freeze({ freq: 1e4, share: 1e6, value: 1e3 });
export const LIBRARY_LIMITS = Object.freeze({
  contentBytes: 1024 ** 2,
  value: 1e9,
  // Below this share of the deals the lab shows neither the mix nor the classes of a node (solution.js reachShare).
  shown: SOLUTION_LIMITS.reachShare * UNITS.share,
  templateNodes: 20_000,
});
const GOAL = Math.round(SOLVE.goal * UNITS.share);

const coded = (code, message) => Object.assign(new Error(message), { code });
const invalid = (what) => coded('LIBRARY_ITEM_INVALID', what);
const wrong = (what) => coded('LIBRARY_ANSWER_INVALID', what);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const keysAre = (value, keys) => isObject(value) && Object.keys(value).sort().join() === [...keys].sort().join();
const within = (value, most) => Number.isInteger(value) && value >= 0 && value <= most;

function sourceOf(source) {
  const text = (value) => typeof value === 'string' && value.length > 0 && value.length <= 200;
  if (!keysAre(source, ['kind', 'id', 'version', 'contentSha256', 'spotKeys']) || source.kind !== 'chart' || !text(source.id) || !text(source.version)
    || typeof source.contentSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(source.contentSha256)
    || !Array.isArray(source.spotKeys) || source.spotKeys.length < 1 || source.spotKeys.length > 3 || !source.spotKeys.every(text)) {
    throw coded('LIBRARY_SPEC_INVALID', 'where the ranges come from');
  }
  return { kind: 'chart', id: source.id, version: source.version, contentSha256: source.contentSha256, spotKeys: [...source.spotKeys] };
}

/**
 * The identity of an item: a flop spot of two players (`spec`, as presets.js makes one) in its normal form, the chart its ranges
 * come from, and SOLVE. Throws SOLVER_SPEC_INVALID or LIBRARY_SPEC_INVALID.
 */
export function itemSpec({ spec, source }) {
  const spot = normalizeSpec(spec);
  if (spot.street !== 'flop') throw coded('LIBRARY_SPEC_INVALID', 'an item is a flop');
  return { kind: 'flop', schema: ITEM_SCHEMA, spot, source: sourceOf(source), solve: { ...SOLVE } };
}
export const itemHash = (spec) => hashCanonical(spec);

/**
 * The decisions of a flop, first to last, each before those below it, in the order of its actions: { path, player, pot, toCall,
 * commit, base, actions: [{ kind, to }], from: the decision above it (or -1), by: which of its actions led here }. Read from the
 * pot, the stack and the tree alone, by the code the solver kernel makes its own tree with. The spot is an item's (itemSpec): a tree
 * that does not name all of its settings is another tree.
 */
export function flopLines({ pot, stack, tree }) {
  // (The cards of the deck do not matter to the flop's own decisions: only how many are dealt from it later.)
  const deck = Array.from({ length: 49 }, (_, card) => card);
  const { rootBlock } = buildTemplates({ street: 'flop', pot, stack, config: tree, deck, maxTemplateNodes: LIBRARY_LIMITS.templateNodes });
  const out = [];
  const walk = (node, path, from, by) => {
    if (node.type !== 'decision') return;
    const at = out.length;
    out.push({ path, player: node.player, pot: node.pot, toCall: node.toCall, commit: [...node.commit], base: node.base,
      actions: node.actions.map(({ kind, to }) => ({ kind, to })), from, by });
    node.children.forEach((child, action) => walk(child, [...path, action], at, action));
  };
  walk(rootBlock, [], -1, -1);
  return out;
}

// ---- making one ---------------------------------------------------------------------------------------------------

/**
 * The smallest number of millionths that is not less than `share`: at most GOAL exactly when `share` is at most the goal.
 * LIBRARY_ANSWER_INVALID for what is no gap.
 */
export function gapUnits(share) {
  if (typeof share !== 'number' || !(share >= 0 && share <= UNITS.share)) throw wrong('its gap');
  let units = Math.ceil(share * UNITS.share);
  while (units / UNITS.share < share) units += 1;
  while (units > 0 && (units - 1) / UNITS.share >= share) units -= 1;
  return units;
}
// (+ 0: a canonical JSON has no -0.)
const inUnits = (value, unit) => Math.round(value * unit) + 0;
const same = (a, b) => canonicalJson(a) === canonicalJson(b);

function nodeOf(answer, line, board) {
  const { node, extra } = isObject(answer) ? answer : {};
  if (!isObject(node) || node.kind !== 'decision' || node.street !== 'flop' || !same(node.board, board)) throw wrong('a flop decision on the board of the spot');
  if (node.player !== line.player || node.pot !== line.pot || node.toCall !== line.toCall || node.base !== line.base || !same(node.commit, line.commit)
    || !Array.isArray(node.actions) || !same(node.actions.map(({ kind, to }) => ({ kind, to })), line.actions)) throw wrong('the decision that was asked about');
  const reach = inUnits(node.lineShare, UNITS.share);
  if (node.overall === null) {
    if (node.reached !== false || node.classes.length !== 0) throw wrong('a decision that is not shown');
    return [reach, null, []];
  }
  const { classes } = isObject(extra) ? extra : {};
  if (!Array.isArray(node.classes) || !Array.isArray(classes) || classes.length !== node.classes.length) throw wrong('a value for every class');
  return [reach, node.overall.map((x) => inUnits(x, UNITS.freq)), node.classes.map((row, i) => {
    if (classes[i].cls !== row.cls) throw wrong('a value for every class');
    const value = (x) => (x === null ? null : inUnits(x, UNITS.value));
    return [HAND_CLASS_INDEX[row.cls], inUnits(row.share, UNITS.share), value(classes[i].value), row.freq.map((x) => inUnits(x, UNITS.freq)), row.ev.map(value)];
  })];
}

/**
 * The content of an item from its solve: `end` is { iterations, gapShare } as the solve said them, `answers` what it said of every
 * decision of flopLines in that order, each { node, extra } (tools/lab-solver-job.js `node`, asked with `extra`). Every answer is
 * held to the decision it is of, and the whole to what decodeItem asks of a content. LIBRARY_ANSWER_INVALID otherwise.
 */
export function makeItem(spec, end, answers) {
  const lines = flopLines(spec.spot);
  let content;
  try {
    content = { spec, end: { iterations: end.iterations, gapShare: gapUnits(end.gapShare) }, nodes: answers.map((answer, i) => nodeOf(answer, lines[i], spec.spot.board)) };
    checkEnd(content.end);
    checkNodes(content.nodes, lines);
  } catch (error) { throw error?.code === 'LIBRARY_ANSWER_INVALID' ? error : wrong(error?.message ?? 'an answer'); }
  return content;
}

// ---- reading one --------------------------------------------------------------------------------------------------

// A solve ends at a measurement: at the first that is close enough, or at the last there may be.
function checkEnd(end) {
  if (!keysAre(end, ['iterations', 'gapShare'])) throw invalid('its end');
  const { iterations, gapShare } = end;
  if (!within(iterations, SOLVE.maxIterations) || iterations < SOLVE.every || iterations % SOLVE.every !== 0) throw invalid('its iterations');
  if (!within(gapShare, UNITS.share * UNITS.share)) throw invalid('its gap'); // (the most gapUnits says)
  if (gapShare > GOAL && iterations !== SOLVE.maxIterations) throw invalid('a solve that had not ended');
}

const units = (list, length, ok) => Array.isArray(list) && list.length === length && list.every(ok);
const isValue = (x) => x === null || (Number.isInteger(x) && Math.abs(x) <= LIBRARY_LIMITS.value);

function checkNodes(nodes, lines) {
  if (!Array.isArray(nodes) || nodes.length !== lines.length) throw invalid('its decisions');
  const below = lines.map(() => ({ sum: 0, count: 0 }));
  nodes.forEach((node, at) => {
    if (!Array.isArray(node) || node.length !== 3) throw invalid('a decision');
    const [reach, overall, classes] = node;
    const { actions, from, by } = lines[at];
    if (!within(reach, UNITS.share)) throw invalid('how often a decision comes up');
    if (from < 0) { if (reach !== UNITS.share) throw invalid('the first decision always comes up'); } else {
      // As often as the decision above it, times how often the action between them is taken: each was rounded by itself.
      const [parent, mix] = nodes[from];
      const all = below[from];
      all.sum += reach;
      all.count += 1;
      if (reach > parent || all.sum > parent + all.count) throw invalid('a decision that comes up more often than the one above it');
      if (mix !== null && Math.abs(reach - parent * mix[by] / UNITS.freq) > parent / (2 * UNITS.freq) + 1) throw invalid('how often a decision comes up');
    }
    // (A share that rounds to the limit itself may have been on either side of it.)
    if (overall === null ? reach > LIBRARY_LIMITS.shown : reach < LIBRARY_LIMITS.shown) throw invalid('a decision shown, or not, as often as it comes up');
    if (!Array.isArray(classes) || (overall === null) !== (classes.length === 0)) throw invalid('the classes of a decision');
    if (overall === null) return;
    const isFreq = (x) => within(x, UNITS.freq);
    if (!units(overall, actions.length, isFreq)) throw invalid('the mix of a decision');
    let last = -1;
    for (const row of classes) {
      if (!Array.isArray(row) || row.length !== 5) throw invalid('a class');
      const [cls, share, value, freq, ev] = row;
      if (!within(cls, HAND_CLASSES.length - 1) || cls <= last) throw invalid('which class it is');
      last = cls;
      if (!within(share, UNITS.share) || !isValue(value) || !units(freq, actions.length, isFreq) || !units(ev, actions.length, isValue)) throw invalid('the numbers of a class');
    }
  });
}

/** The bytes of a content: its canonical JSON. */
export const encodeItem = (content) => new TextEncoder().encode(canonicalJson(content));

/**
 * The content those bytes are, of the item at the address `hash`; LIBRARY_ITEM_INVALID when anything is not as it must be. The
 * address is looked at before anything is made of what the spot says: whoever asks counted it from a spot of their own, so a content
 * that says another tree is refused before that tree is built.
 */
export function decodeItem(bytes, hash) {
  try {
    if (!(bytes instanceof Uint8Array) || bytes.length > LIBRARY_LIMITS.contentBytes) throw invalid('its size');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const content = JSON.parse(text);
    if (canonicalJson(content) !== text || !keysAre(content, ['spec', 'end', 'nodes'])) throw invalid('its form');
    if (itemHash(content.spec) !== hash) throw invalid('another address');
    const { spec } = content;
    if (!keysAre(spec, ['kind', 'schema', 'spot', 'source', 'solve']) || !same(itemSpec({ spec: spec.spot, source: spec.source }), spec)) throw invalid('its spot');
    checkEnd(content.end);
    checkNodes(content.nodes, flopLines(spec.spot));
    return content;
  } catch (error) {
    // (Whatever it was: a text that is no JSON, one nested so deep that reading it overflows, a spot that is none.)
    throw error?.code === 'LIBRARY_ITEM_INVALID' ? error : invalid('what it says');
  }
}
