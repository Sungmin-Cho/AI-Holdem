// What the lab shows of a finished preflop solve (#498 PR-B1, DESIGN §11.7–§11.8), pure: the check a result passes before
// it is kept or read back from the cache, its summary and one decision node. Values are big blinds; the EV of a seat is
// its change from the starting stack (DESIGN §4.7), or with ICM (PR-B2b, §13.2) the change of its expected prize value in
// chips (prize-equivalent big blinds): the summary's `utility` says which. Nothing here is a proof of a GTO answer: it is
// the approximate equilibrium of the simplified game the labels name.
import { HAND_CLASSES } from '../../shared/poker-eval.js';
import { PREFLOP_ORDERS_V3 } from '../../shared/preflop-key.js';
import { CLIP_CELLS_MAX } from './icm-prep.js';
import { BLOCKS } from './result.js';
import { BB } from './spec.js';

/** The gain under which a converged result says "within 0.01 BB in this model" (DESIGN §5.4-9). */
export const CLAIM_GAIN_BB = 0.01;
const STOP_REASONS = new Set(['converged', 'maxIterations']);
const finite = (values) => values.every((value) => typeof value === 'number' && Number.isFinite(value));

const CHIP = Object.freeze({ kind: 'chip' });
const CLIP_KEYS = ['cells', 'clippedMass', 'clippedShare', 'correction', 'flopMass', 'keys'];

/** Whether `value` is an object with exactly `keys` (sorted). */
const exactly = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === keys.join(',');

/** Whether an ICM utility is the one asked for: kind, prizes and outcome, no other field. */
function sameUtility(a, b) {
  if (!exactly(a, ['kind', 'outcome', 'prizes']) || a.kind !== 'icm' || a.outcome !== b.outcome || !Array.isArray(a.prizes)) return false;
  return a.prizes.length === b.prizes.length && a.prizes.every((x, i) => x === b.prizes[i]);
}

/**
 * Whether the clipping figures of an ICM result are whole (solver.js icmClipOf, icm-prep.js clipLists): whole counts, one list
 * per key of at most CLIP_CELLS_MAX cells whose cells add up to the count, a list's weight positive exactly when it has cells,
 * finite masses and correction of no sign below 0, and the share of the clipped mass (null exactly when no flop mass, and then
 * no clipped mass and no correction: both are sums over reached three-seat flop cells). (implementation review r2) The flop mass
 * is a reach probability, at most one; the clipped cells are the lists' own (the exact mode clips the same cells, from the same
 * shares), so no cell in the lists means nothing clipped (and so, by the next bound, no correction); and a clipped cell's
 * correction is below 4 per unit of its mass (split.js CLIP_BOUNDS).
 */
function clipFiguresOk(clip) {
  if (!exactly(clip, CLIP_KEYS) || !Number.isSafeInteger(clip.cells) || clip.cells < 0 || !Array.isArray(clip.keys)) return false;
  let cells = 0;
  for (const list of clip.keys) {
    if (!exactly(list, ['cells', 'key', 'weight']) || typeof list.key !== 'string' || !Number.isSafeInteger(list.cells) || list.cells < 0) return false;
    if (list.cells > CLIP_CELLS_MAX || !finite([list.weight]) || list.weight < 0 || (list.cells === 0) !== (list.weight === 0)) return false;
    cells += list.cells;
  }
  if (cells !== clip.cells || !finite([clip.flopMass, clip.clippedMass, clip.correction])) return false;
  if (clip.flopMass < 0 || clip.clippedMass < 0 || clip.correction < 0) return false;
  if (clip.flopMass > 1 + 1e-9 || clip.correction > 4 * clip.clippedMass) return false;
  if (clip.cells === 0 && clip.clippedMass !== 0) return false;
  // (no correction either then: the bound above)
  if (clip.flopMass === 0) return clip.clippedShare === null && clip.clippedMass === 0;
  return clip.clippedShare === clip.clippedMass / clip.flopMass && clip.clippedShare <= 1 + 1e-9;
}

function sameIdentity(a, b) {
  if (a === null || typeof a !== 'object' || b === null || typeof b !== 'object') return false;
  const keys = Object.keys(b);
  return Object.keys(a).length === keys.length && keys.every((key) => Object.hasOwn(a, key) && a[key] === b[key]);
}

/** The first edge of each node (the tree's order: a node's edges follow those of the nodes before it). */
function edgeStarts(nodes) {
  const starts = new Array(nodes.length);
  let edges = 0;
  nodes.forEach((node, k) => { starts[k] = edges; edges += node.actions.length; });
  return { starts, edges };
}

/**
 * Whether a decoded result is whole and the one asked for: the spec hash `hash`, the model `identity` (the same fields and
 * values), `seats` seats; nodes of a seat, a history and actions; blocks as long as the tree says; every number finite.
 * The commit of a solve and a read from the cache both ask this (DESIGN §11.5, §11.7). `utility`: the spec's utility
 * (#498 PR-B2b): an ICM result carries it and its clipping figures; chip EV (none, or { kind: 'chip' }): neither.
 */
export function checkResult(result, {
  hash, identity, seats, utility = undefined,
}) {
  if (result === null || typeof result !== 'object' || result.hashes === null || typeof result.hashes !== 'object') return false;
  if (result.hashes.spec !== hash || !sameIdentity(result.hashes.model, identity)) return false;
  if (utility === undefined || utility === null || utility.kind === 'chip') {
    if (Object.hasOwn(result, 'utility') || Object.hasOwn(result, 'icmClip')) return false;
  } else if (utility.kind !== 'icm' || !sameUtility(result.utility, utility) || !clipFiguresOk(result.icmClip)) return false;
  const C = identity.classes;
  if (!Number.isSafeInteger(C) || C < 1 || !Array.isArray(result.nodes) || result.nodes.length < 1) return false;
  for (const node of result.nodes) {
    if (node === null || typeof node !== 'object' || !Number.isInteger(node.seat) || node.seat < 0 || node.seat >= seats) return false;
    if (typeof node.history !== 'string' || !Array.isArray(node.actions) || node.actions.length < 1) return false;
    if (!node.actions.every((action) => typeof action === 'string' && action.length > 0)) return false;
  }
  const { edges } = edgeStarts(result.nodes);
  const want = { strategy: edges * C, ownReach: result.nodes.length * C, cfMass: result.nodes.length * C, classValue: result.nodes.length * C };
  for (const name of BLOCKS) {
    const block = result[name];
    if (!(block instanceof Float64Array) || block.length !== want[name] || !block.every(Number.isFinite)) return false;
  }
  if (!Array.isArray(result.gains) || result.gains.length !== seats || !finite(result.gains)) return false;
  if (!Array.isArray(result.ev) || result.ev.length !== seats || !finite(result.ev)) return false;
  if (!Number.isSafeInteger(result.iterations) || result.iterations < 1 || typeof result.converged !== 'boolean') return false;
  if (!STOP_REASONS.has(result.stopReason) || !finite([result.gainTarget])) return false;
  return Array.isArray(result.abstraction) && result.abstraction.every((label) => typeof label === 'string');
}

/** The positions of `seats` seats in the solver's order (seat n-2 the small blind, n-1 the big blind; heads-up SB, BB). */
export const positionsOf = (seats) => [...PREFLOP_ORDERS_V3[seats]];

/**
 * The summary of a checked result and the request it was solved for (`request`: the lab request as read, whose stacks
 * and ante the result's header does not carry). `utility` is the result's (chip EV for a result without one: B1, B2a);
 * an ICM summary adds the clipping figures without the lists (DESIGN §13.8).
 */
export function summaryOf(result, request) {
  const gains = [...result.gains];
  const icm = result.utility?.kind === 'icm';
  const clip = icm ? result.icmClip : null;
  return {
    specHash: result.hashes.spec,
    seats: request.seats,
    stacksBb: [...request.stacksBb],
    anteBbPercent: request.anteBbPercent,
    iterations: result.iterations,
    converged: result.converged,
    stopReason: result.stopReason,
    gainTarget: result.gainTarget,
    gains,
    // (the average of the two best-response gains: a two-seat zero-sum game's exploitability; none above two seats)
    exploitability: request.seats === 2 ? (gains[0] + gains[1]) / 2 : null,
    ev: [...result.ev],
    claim: result.converged === true && gains.every((gain) => gain <= CLAIM_GAIN_BB),
    abstraction: [...result.abstraction],
    positions: positionsOf(request.seats),
    root: 0,
    utility: icm ? { kind: 'icm', prizes: [...result.utility.prizes], outcome: result.utility.outcome } : { ...CHIP },
    ...(icm ? {
      icmClip: {
        cells: clip.cells, flopMass: clip.flopMass, clippedMass: clip.clippedMass, clippedShare: clip.clippedShare, correction: clip.correction,
      },
    } : {}),
  };
}

/** The smallest reach a loss is divided by: the smallest normal double, so never by 0 or by one that has lost digits (#626). */
export const MIN_REACH = 2 ** -1022;

/** Whether `losses` is a loss for each of `nodes` nodes, as gatherLosses gives them: doubles, finite and none below 0 (#626). */
export const nodeLossesOk = (losses, nodes) => losses instanceof Float64Array && losses.length === nodes && losses.every((loss) => loss >= 0 && loss < Infinity);

/** The probability that a hand comes to that node under the result's strategy: over its classes, own reach times the others' (#626). */
export function reachOf(result, index) {
  const C = HAND_CLASSES.length;
  let reach = 0;
  for (let at = index * C; at < (index + 1) * C; at += 1) reach += result.ownReach[at] * result.cfMass[at];
  return reach;
}

/** What a hand that comes to the node loses there by the average strategy's mix (#626), or null where no average can be had. */
function lossAt(sum, reach) {
  const loss = reach >= MIN_REACH ? sum / reach : null;
  return Number.isFinite(loss) ? loss : null;
}

const NAMED = Object.freeze({ f: '폴드', c: '콜', k: '체크', l: '림프', a: '올인' });
/** The words for an action code of the tree: f c k l a, or r<chips> (a raise to that many chips). */
export function actionLabel(code) {
  if (Object.hasOwn(NAMED, code)) return NAMED[code];
  const raise = /^r([1-9][0-9]*)$/.exec(code);
  if (raise) return `레이즈 ${Number(raise[1]) / BB}BB`;
  return code;
}

/**
 * One decision node of a checked result: who acts and after what, its actions (with the node each leads to, or null for an
 * end), and per hand class its range mass there (own reach × counterfactual mass), its strategy and its conditional EV
 * (class value / counterfactual mass, BB; null where the mass is 0). Throws a RangeError for an index outside the tree. With `endOf` (solved-ends.js
 * resultEnds, #498 PR-C3) each action says the flop end it leads to besides, `end`, or null. With `nodeLosses` (solver.js
 * gatherLosses, #626) the node says besides how likely it is come to, `reach`, and what a hand that comes there would gain were this
 * decision alone changed to the best action per class, `loss` (the unit of the values), or null where no average can be had.
 */
export function nodeOf(result, index, seats, { endOf = null, nodeLosses = null } = {}) {
  if (!Number.isInteger(index) || index < 0 || index >= result.nodes.length) throw new RangeError('no such node');
  const C = HAND_CLASSES.length;
  const node = result.nodes[index];
  const byHistory = new Map(result.nodes.map((n, k) => [n.history, k]));
  const { starts } = edgeStarts(result.nodes);
  const actions = node.actions.map((code) => {
    const next = `${node.history}${node.history ? ' ' : ''}${node.seat}${code}`;
    return { code, label: actionLabel(code), child: byHistory.has(next) ? byHistory.get(next) : null, ...(endOf === null ? {} : { end: endOf(next) }) };
  });
  const classes = {};
  HAND_CLASSES.forEach((name, c) => {
    const at = index * C + c;
    const cf = result.cfMass[at];
    classes[name] = {
      mass: result.ownReach[at] * cf,
      strategy: node.actions.map((_, i) => result.strategy[(starts[index] + i) * C + c]),
      value: cf > 0 ? result.classValue[at] / cf : null,
    };
  });
  const reach = nodeLosses === null ? null : reachOf(result, index);
  return { index, seat: node.seat, position: positionsOf(seats)[node.seat], history: node.history, actions, classes,
    ...(nodeLosses === null ? {} : { reach, loss: lossAt(nodeLosses[index], reach) }) };
}
