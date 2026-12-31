// The hands of a flop and what each takes of the pot on a solved one (#498 PR-C2, DESIGN §14.3.4-1). Pure. What a flop solve of the calibration
// gives is made of these and of the lab's postflop solver alone: this file's bytes are part of a solve's name (tools/eqr-flop-solve.js), so what the
// estimates need besides stays in eqr-measure.js.
import { HAND_CLASS_INDEX, cardInt, classOfCards } from '../../shared/poker-eval.js';
import { invalid } from './errors.js';

export const HANDS = 1326;
export const HAND_A = new Uint8Array(HANDS);
export const HAND_B = new Uint8Array(HANDS);
export const HAND_CLASS = new Uint8Array(HANDS);
const HAND_AT = new Int16Array(52 * 52).fill(-1);
{
  let h = 0;
  for (let a = 0; a < 52; a += 1) {
    for (let b = a + 1; b < 52; b += 1) {
      HAND_A[h] = a;
      HAND_B[h] = b;
      HAND_CLASS[h] = HAND_CLASS_INDEX[classOfCards([a, b])];
      HAND_AT[a * 52 + b] = h;
      HAND_AT[b * 52 + a] = h;
      h += 1;
    }
  }
}
/** The index of a two-card hand (0 to 1325), whichever card comes first. */
export const handIndex = (a, b) => HAND_AT[a * 52 + b];
export const handClass = (h) => HAND_CLASS[h];

const SUITS = [];
for (let a = 0; a < 4; a += 1) for (let b = 0; b < 4; b += 1) for (let c = 0; c < 4; c += 1) for (let d = 0; d < 4; d += 1) if (new Set([a, b, c, d]).size === 4) SUITS.push([a, b, c, d]);

/** The flop that stands for a flop up to a change of suits: its three cards (ascending) with the least numbers. */
export function canonicalFlop(cards) {
  const ints = cards.map((card) => (typeof card === 'number' ? card : cardInt(card)));
  if (ints.length !== 3 || ints.some((card) => !(card >= 0 && card < 52)) || new Set(ints).size !== 3) throw invalid('a flop is three cards');
  let best = null;
  let least = Infinity;
  for (const suit of SUITS) {
    const as = ints.map((card) => (card >> 2) * 4 + suit[card & 3]).sort((x, y) => x - y);
    const key = (as[0] * 52 + as[1]) * 52 + as[2];
    if (key < least) { least = key; best = as; }
  }
  return best;
}

/** Of each hand on a flop, the weight of the opposing range (class weights) that can be dealt beside it; 0 for a hand the flop holds a card of. */
export function facingOf(cards, range) {
  const live = new Uint8Array(HANDS);
  const by = new Float64Array(52);
  let total = 0;
  for (let h = 0; h < HANDS; h += 1) {
    const a = HAND_A[h];
    const b = HAND_B[h];
    if (a === cards[0] || a === cards[1] || a === cards[2] || b === cards[0] || b === cards[1] || b === cards[2]) continue;
    live[h] = 1;
    const w = range[HAND_CLASS[h]];
    total += w;
    by[a] += w;
    by[b] += w;
  }
  const out = new Float64Array(HANDS);
  for (let h = 0; h < HANDS; h += 1) if (live[h] === 1) out[h] = total - by[HAND_A[h]] - by[HAND_B[h]] + range[HAND_CLASS[h]];
  return out;
}

/**
 * The share of the pot of each hand of one player on a solved flop. `value` is the solver's (tools/solver-workers.js
 * valuesBelow: the chips won, weighted by the opposing hands that can be dealt beside the hand, around half the pot) and
 * `facing` that weight (cfr.js compatibleExact): a hand takes value + pot/2 x facing of the pot x facing it plays for. NaN where it meets nothing.
 */
export function handShares(value, facing, pot) {
  if (!(pot > 0)) throw invalid('a pot is more than nothing');
  return Float64Array.from(value, (v, i) => (facing[i] > 0 ? 0.5 + v / (pot * facing[i]) : NaN));
}
