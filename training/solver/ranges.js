// Ranges of the solver (pure). A range is { handClass: weight } with weights in
// (0, 1]; every combo of a class carries the class weight. The solver works on
// combos, so a range is expanded against the board.
import { HAND_CLASSES, HAND_CLASS_INDEX, cardInt, cardStr, combosOfClass } from '../../shared/poker-eval.js';

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** A validated copy in class order; weights are rounded to four decimals and zeros dropped. */
export function normalizeRange(range) {
  if (range === null || typeof range !== 'object' || Array.isArray(range)) throw coded('SOLVER_SPEC_INVALID', 'range');
  const out = {};
  const keys = Object.keys(range);
  if (keys.length > HAND_CLASSES.length) throw coded('SOLVER_SPEC_INVALID', 'range');
  for (const cls of keys) {
    if (!Object.hasOwn(HAND_CLASS_INDEX, cls)) throw coded('SOLVER_SPEC_INVALID', `range class ${cls}`);
    const weight = range[cls];
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 1) throw coded('SOLVER_SPEC_INVALID', `range weight ${cls}`);
  }
  for (const cls of HAND_CLASSES) {
    if (!Object.hasOwn(range, cls)) continue;
    const weight = Math.round(range[cls] * 10000) / 10000;
    if (weight > 0) out[cls] = weight;
  }
  return out;
}

/** A 169-long frequency array (charts-v3 order) as a range object. */
export function rangeFromFrequencies(freq) {
  const out = {};
  for (let i = 0; i < HAND_CLASSES.length; i += 1) {
    const weight = Math.round(Math.min(1, Math.max(0, freq[i] ?? 0)) * 10000) / 10000;
    if (weight > 0) out[HAND_CLASSES[i]] = weight;
  }
  return out;
}

/**
 * The combos of a range that do not touch the board:
 * { c1, c2 (card ints, c1 < c2), weight, cls (index into HAND_CLASSES) }.
 */
export function rangeHands(range, board) {
  const c1 = [];
  const c2 = [];
  const weight = [];
  const cls = [];
  for (let k = 0; k < HAND_CLASSES.length; k += 1) {
    const w = range[HAND_CLASSES[k]];
    if (!(w > 0)) continue;
    for (const [a, b] of combosOfClass(HAND_CLASSES[k])) {
      if (board.includes(a) || board.includes(b)) continue;
      c1.push(Math.min(a, b));
      c2.push(Math.max(a, b));
      weight.push(w);
      cls.push(k);
    }
  }
  return { c1: Uint8Array.from(c1), c2: Uint8Array.from(c2), weight: Float64Array.from(weight), cls: Uint8Array.from(cls) };
}

/** Index of a two-card hand (engine strings, any order) in expanded hands, or -1. */
export function handIndex(hands, cards) {
  if (!Array.isArray(cards) || cards.length !== 2) return -1;
  const a = cardInt(cards[0]);
  const b = cardInt(cards[1]);
  if (a < 0 || b < 0 || a === b) return -1;
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  for (let i = 0; i < hands.c1.length; i += 1) if (hands.c1[i] === lo && hands.c2[i] === hi) return i;
  return -1;
}

/** The two cards of hand `i`, higher rank first (ties by suit order). */
export function handCards(hands, i) {
  return [cardStr(hands.c2[i]), cardStr(hands.c1[i])];
}
