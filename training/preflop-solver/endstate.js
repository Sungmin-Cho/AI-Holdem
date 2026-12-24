// What an end state of the tree pays (DESIGN §4.4, §4.5): its pots with their eligible seats, every seat's debit,
// and for a flop end state the SPR band, the pot type and each seat's position among the seats in the pot.
import { potGroups, potLayers } from './settle.js';
import { RELS, sprBand } from './eqr.js';
import { internal } from './errors.js';

/**
 * `tree` from buildTree, `t` one of its terminals. Returns { pots: [{ eligible, size }], debits, flop } where flop is
 * null for a fold or all-in end state, else { pot, behind, band, potType, rels } (rels[i]: the RELS index of the i-th
 * seat of t.inSeats, by the postflop order among the seats in the pot).
 */
export function endState(tree, t) {
  const settled = potLayers(t.live, tree.ante, tree.seats - 1, t.inMask);
  const pots = potGroups(settled);
  if (pots.some((pot) => pot.eligible.length === 0)) throw internal(`end state "${t.history}" has a pot nobody in the hand reached`);
  let flop = null;
  if (t.kind === 'flop') {
    if (pots.length !== 1 || pots[0].eligible.length !== t.inSeats.length) throw internal(`flop end state "${t.history}" is not one pot`);
    const pot = pots[0].size;
    let behind = Infinity;
    for (const seat of t.inSeats) behind = Math.min(behind, tree.live[seat] - t.live[seat]);
    const k = t.inSeats.length;
    if (k > 3) throw internal(`flop end state "${t.history}" has ${k} seats`);
    const ranks = t.inSeats.map((seat) => tree.posIndex[seat]);
    const sorted = [...ranks].sort((a, b) => a - b);
    const rels = ranks.map((rank) => RELS.indexOf(sorted.indexOf(rank) / (k - 1)));
    if (t.level > 3) throw internal(`flop end state "${t.history}" at level ${t.level}`);
    flop = Object.freeze({
      pot, behind, band: sprBand(behind, pot), potType: t.level, rels: Object.freeze(rels),
    });
  }
  return Object.freeze({ pots, debits: settled.debits, flop });
}
