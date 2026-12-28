// What the lab's postflop spots take from a finished preflop solve (#498 PR-C3, DESIGN §14.4), pure: where the hand is at the flop
// ends of its tree, the two ranges it is brought there with, and what a spot says of where they come from. A result does not carry
// its tree: it is made again from the request, and a result of another tree is a fault (nothing of it is shown).
import { buildTree } from './tree.js';
import { endState } from './endstate.js';
import { flopEndsOf, lastRaiser, rangeOfReach, reachReader } from './flop-ends.js';
import { positionsOf } from './lab-view.js';
import { BB } from './spec.js';
import { internal } from './errors.js';

/** The kinds of pots by how often they were raised before the flop, as the lab names them. */
export const POT_NAMES = Object.freeze(['limped', 'srp', '3bp', '4bp']);

const sameNode = (a, b) => a.history === b.history && a.seat === b.seat && a.actions.length === b.actions.length && a.actions.every((code, k) => code === b.actions[k]);

/**
 * The tree of a checked result and what is at its ends: { tree, endOf(history), twoAt(history), reachOf(history) }. `endOf` is a flop end as the
 * lab tells it, `{ seats, pot, behind }` (how many are in the pot; big blinds), or null; `twoAt` one of two seats (flopEndsOf) or undefined; `reachOf`
 * every seat's class reach by its own actions. `spec` and `tables` are the request's own (labSpecOf).
 */
export function resultEnds({ spec, tables }, result) {
  const tree = buildTree(spec, tables);
  if (tree.nodes.length !== result.nodes.length || !tree.nodes.every((node, k) => sameNode(node, result.nodes[k]))) throw internal('a result that is not of the tree its request makes');
  const flops = new Map(tree.terminals.filter(({ kind }) => kind === 'flop').map((t) => [t.history, t]));
  const two = new Map(flopEndsOf(tree).map((end) => [end.history, end]));
  return Object.freeze({
    tree,
    endOf(history) {
      const t = flops.get(history);
      if (t === undefined) return null;
      const { pot, behind } = endState(tree, t).flop;
      return { seats: t.inSeats.length, pot: pot / BB, behind: behind / BB };
    },
    twoAt: (history) => two.get(history),
    reachOf: reachReader(result, tree.seats),
  });
}

/**
 * What a spot says of the solve its ranges come from: the spec's hash, the game (every seat's stack and the ante), the way to the flop
 * (its actions in the tree's own sizes; the page has the words), the EQR table and every simplification of the solve. `projection`: what of a played hand was
 * taken as something else (none of a preset). `held`: { request (the lab request as read), result, tables (the spec's) }.
 */
export function solvedOrigin({ request, result, tables }, history) {
  return {
    specHash: result.hashes.spec, seats: request.seats, stacksBb: [...request.stacksBb], anteBbPercent: request.anteBbPercent, history,
    eqr: { id: tables.eqr.id, status: tables.eqr.status }, abstraction: [...result.abstraction], projection: [],
  };
}

/**
 * The end of a solve as the source of a preset spot (solver/presets.js solvedPresetSpot), or { reason }: `preflop-unconverged`, a result that stopped at
 * its iteration limit; `preflop-end`, a history that is not one of the tree's flop ends with two seats. `held`: as solvedOrigin's, with `ends`
 * (resultEnds). Chip EV only: whoever asks has looked at the utility before.
 */
export function solvedPresetSource(held, history) {
  const { request, result, ends } = held;
  if (result.converged !== true) return { reason: 'preflop-unconverged' };
  const end = ends.twoAt(history);
  if (end === undefined) return { reason: 'preflop-end' };
  const positions = positionsOf(request.seats);
  const reach = ends.reachOf(history);
  const raiser = lastRaiser(history);
  const behind = end.behind / BB;
  return {
    ranges: end.seats.map((seat) => rangeOfReach(reach[seat])), pot: end.pot / BB, behind: [behind, behind],
    aggressor: raiser === null ? null : end.seats.indexOf(raiser), positions: end.seats.map((seat) => positions[seat]), seated: request.seats,
    potType: POT_NAMES[end.potType], depth: Math.min(...end.seats.map((seat) => request.stacksBb[seat])), origin: solvedOrigin(held, history),
  };
}
