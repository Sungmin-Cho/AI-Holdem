// The pot layers of a preflop end state (pure, whole chips). The layer rule is P2's settleScaled
// (training/pushfold/pf-game.js) written for any end state: P2 rebuilds the contributions from its fold/all-in bits,
// while a preflop end state comes with its own (raises, calls, folds after a raise).
//   - every distinct positive live contribution is a layer; a layer holds its width times the seats that reached it,
//     and the first layer also holds the big blind's ante (dead money, never a live contribution);
//   - a layer's eligible seats are the seats still in the hand that reached it; a layer no seat in the hand reached
//     goes back to the seats that put it in (P2's rule; a preflop tree does not make one, the deepest seat never folds);
//   - a seat's debit is its live contribution, plus the ante for the big blind.
// potGroups merges layers with the same eligible seats into one pot (a flop end state is one pot: the layers a folded
// seat's chips made below the bet share the eligible seats of the layers above).
import { internal } from './errors.js';

/**
 * `live[s]`: the live chips seat s put in (blinds and bets, whole chips); `ante`: the ante the big blind paid;
 * `bbSeat`: the big blind's seat; `inMask`: bit s set when seat s is still in the hand.
 * Returns { layers: [{ level, width, size, eligible, contributors }] in ascending level, debits }.
 */
export function potLayers(live, ante, bbSeat, inMask) {
  const n = live.length;
  const levels = [...new Set(live)].filter((level) => level > 0).sort((a, b) => a - b);
  const layers = [];
  let previous = 0;
  levels.forEach((level, index) => {
    const contributors = [];
    for (let seat = 0; seat < n; seat += 1) if (live[seat] >= level) contributors.push(seat);
    const eligible = contributors.filter((seat) => (inMask >> seat) & 1);
    const width = level - previous;
    if (index === 0 && eligible.length === 0) throw internal(`no seat in the hand reached the first layer at ${level}`);
    layers.push(Object.freeze({
      level, width, size: width * contributors.length + (index === 0 ? ante : 0),
      eligible: Object.freeze(eligible), contributors: Object.freeze(contributors),
    }));
    previous = level;
  });
  const debits = live.map((chips, seat) => chips + (seat === bbSeat ? ante : 0));
  return Object.freeze({ layers: Object.freeze(layers), debits: Object.freeze(debits) });
}

/**
 * The pots of an end state: layers with the same eligible seats merged, in ascending level, as
 * { eligible, size } with eligible seats in seat order. A layer nobody in the hand reached stays its own pot with
 * no eligible seat (its chips go back to its contributors; a preflop tree does not make one).
 */
export function potGroups({ layers }) {
  const groups = [];
  for (const layer of layers) {
    const last = groups[groups.length - 1];
    const same = last !== undefined && last.eligible.length === layer.eligible.length && last.eligible.every((seat, i) => seat === layer.eligible[i]);
    if (same && layer.eligible.length > 0) last.size += layer.size;
    else groups.push({ eligible: layer.eligible, size: layer.size });
  }
  return Object.freeze(groups.map((group) => Object.freeze(group)));
}
