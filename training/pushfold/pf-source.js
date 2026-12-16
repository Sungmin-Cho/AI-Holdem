// Showdown sources of #413 PR-B1: the all-in tables seen as "who may hold what, and who wins".
//
// A source answers for hand classes (HAND_CLASSES indices), seats in the order asked:
//   weight(c0, c1, ..)   ordered card-disjoint deals of those classes, 0 when they cannot be dealt
//   outcomes(c0, c1, ..) probabilities over `rankVectors` (rank per seat, 0 best) of how the showdown ends;
//                        never read for a weight of 0
import { HAND_CLASSES } from '../../shared/poker-eval.js';
import { WEAK_ORDERINGS } from './allin-format.js';

const PAIR_RANKS = Object.freeze([[0, 1], [0, 0], [1, 0]].map(Object.freeze));
const CLASSES = HAND_CLASSES.length;

// The cache key packs the classes into one number, so an out-of-range class would alias a valid cell: refuse it first.
const checkClass = (c) => {
  if (!Number.isInteger(c) || c < 0 || c >= CLASSES) throw new RangeError(`class ${c} is not a hand class (0..${CLASSES - 1})`);
};

/** Two seats from the exact table: outcomes are [first wins, tie, second wins]. */
export function pairSource(table) {
  let key = -1;
  let cell = null;
  const read = (a, b) => {
    checkClass(a); checkClass(b);
    if (key !== a * CLASSES + b) { cell = table.lookup(a, b); key = a * CLASSES + b; }
    return cell;
  };
  return {
    players: 2,
    classes: CLASSES,
    rankVectors: PAIR_RANKS,
    cardModel: 'exact-pair',
    stdErrBound: 0,
    weight: (a, b) => read(a, b).combos,
    outcomes(a, b) {
      const { combos, total, win, tie, lose } = read(a, b);
      if (combos === 0) throw new RangeError(`classes ${a} and ${b} cannot be dealt together`);
      return [win / total, tie / total, lose / total];
    },
  };
}

/** Three seats from the sampled table: outcomes follow WEAK_ORDERINGS with the seats as asked. */
export function tripleSource(table) {
  let key = -1;
  let cell = null;
  const read = (a, b, c) => {
    checkClass(a); checkClass(b); checkClass(c);
    if (key !== (a * CLASSES + b) * CLASSES + c) { cell = table.lookup(a, b, c); key = (a * CLASSES + b) * CLASSES + c; }
    return cell;
  };
  return {
    players: 3,
    classes: CLASSES,
    rankVectors: WEAK_ORDERINGS,
    cardModel: 'table-triple',
    // No share of the pot has a standard error above 0.5 / sqrt(samples).
    stdErrBound: 0.5 / Math.sqrt(table.samples),
    weight: (a, b, c) => read(a, b, c).combos,
    outcomes(a, b, c) {
      const { possible, prob } = read(a, b, c);
      if (!possible) throw new RangeError(`classes ${a}, ${b} and ${c} cannot be dealt together`);
      return prob.slice();
    },
  };
}
