// What the lab shows of a finished preflop solve (#498 PR-B1, DESIGN §11.7–§11.8), pure: the check a result passes before
// it is kept or read back from the cache, its summary and one decision node. Values are big blinds; the EV of a seat is
// its change from the starting stack (DESIGN §4.7). Nothing here is a proof of a GTO answer: it is the approximate
// equilibrium of the simplified game the labels name.
import { HAND_CLASSES } from '../../shared/poker-eval.js';
import { PREFLOP_ORDERS_V3 } from '../../shared/preflop-key.js';
import { BLOCKS } from './result.js';
import { BB } from './spec.js';

/** The gain under which a converged result says "within 0.01 BB in this model" (DESIGN §5.4-9). */
export const CLAIM_GAIN_BB = 0.01;
const STOP_REASONS = new Set(['converged', 'maxIterations']);
const finite = (values) => values.every((value) => typeof value === 'number' && Number.isFinite(value));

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
 * The commit of a solve and a read from the cache both ask this (DESIGN §11.5, §11.7).
 */
export function checkResult(result, { hash, identity, seats }) {
  if (result === null || typeof result !== 'object' || result.hashes === null || typeof result.hashes !== 'object') return false;
  if (result.hashes.spec !== hash || !sameIdentity(result.hashes.model, identity)) return false;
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
 * and ante the result's header does not carry).
 */
export function summaryOf(result, request) {
  const gains = [...result.gains];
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
  };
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
 * (class value / counterfactual mass, BB; null where the mass is 0). Throws a RangeError for an index outside the tree.
 */
export function nodeOf(result, index, seats) {
  if (!Number.isInteger(index) || index < 0 || index >= result.nodes.length) throw new RangeError('no such node');
  const C = HAND_CLASSES.length;
  const node = result.nodes[index];
  const byHistory = new Map(result.nodes.map((n, k) => [n.history, k]));
  const { starts } = edgeStarts(result.nodes);
  const actions = node.actions.map((code) => {
    const next = `${node.history}${node.history ? ' ' : ''}${node.seat}${code}`;
    return { code, label: actionLabel(code), child: byHistory.has(next) ? byHistory.get(next) : null };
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
  return { index, seat: node.seat, position: positionsOf(seats)[node.seat], history: node.history, actions, classes };
}
