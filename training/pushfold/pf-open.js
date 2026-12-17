// The opening range of a re-shove (#413 PR-B2b): the top share of the 1,326 hands by equity against a random hand,
// read from a 2-seat pair table, as one fraction per class. The solver takes the fractions as an option, uses them as
// given and reports them in its result, so what was solved is always what the result says; there is nothing to prove
// about where they came from.
//
// The opener's first action (to open) is not solved: it is the condition of the game. A fraction thins the opener's
// class, and every gain is a gain per opened hand.
import { HAND_CLASSES, combosOfClass } from '../../shared/poker-eval.js';
import { PushFoldError } from './pf-game.js';

const refuse = (message) => new PushFoldError('PF_SPEC_INVALID', message);
const CLASSES = HAND_CLASSES.length;
const COMBOS = HAND_CLASSES.map((name) => combosOfClass(name).length);
const ALL_COMBOS = COMBOS.reduce((a, b) => a + b, 0); // 1326

/** A share below this many combos asks for no hand the arithmetic can tell apart from none: it is refused. */
export const MIN_OPEN_COMBOS = 1e-9;

/**
 * What each class uses of its combos when the opener plays the top `openPct` percent of all hands: classes in the
 * order of their equity against a random hand (best first, equal equity by class number), the class at the edge
 * partly. Equity is compared exactly: for class c, N / D with N = sum over opponent classes of 2 x wins + ties and
 * D = the sum of their totals, both whole numbers (twice the equity is N / D).
 *
 * The share is honoured to within `MIN_OPEN_COMBOS` combos: what is left after the last class (a share that is a
 * class edge up to the rounding of `1326 x openPct / 100`) is dropped, a larger remainder is a partial class.
 */
export function openFractions(pairTable, openPct) {
  if (!(typeof openPct === 'number' && openPct > 0 && openPct <= 100)) throw refuse('openPct is a number above 0 and at most 100');
  const wins = new Array(CLASSES).fill(0n);
  const totals = new Array(CLASSES).fill(0n);
  for (let a = 0; a < CLASSES; a += 1) {
    for (let b = 0; b < CLASSES; b += 1) {
      const cell = pairTable.lookup(a, b);
      wins[a] += 2n * BigInt(cell.win) + BigInt(cell.tie);
      totals[a] += BigInt(cell.total);
    }
  }
  const order = [...Array(CLASSES).keys()].sort((c, d) => {
    const left = wins[c] * totals[d];
    const right = wins[d] * totals[c];
    if (left !== right) return left > right ? -1 : 1;
    return c - d;
  });
  const fractions = new Float64Array(CLASSES);
  const asked = (ALL_COMBOS * openPct) / 100;
  if (!(asked > MIN_OPEN_COMBOS)) throw refuse(`openPct ${openPct} asks for fewer than ${MIN_OPEN_COMBOS} combos`);
  let taken = 0; // a whole number of combos, so each class reads its own remainder from one subtraction
  for (const c of order) {
    const remaining = asked - taken;
    if (!(remaining > MIN_OPEN_COMBOS)) break;
    fractions[c] = COMBOS[c] - remaining <= MIN_OPEN_COMBOS ? 1 : remaining / COMBOS[c];
    taken += COMBOS[c];
  }
  return fractions;
}
