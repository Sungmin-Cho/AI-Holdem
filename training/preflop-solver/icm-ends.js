// The outcomes of a preflop end state and what each pays in ICM (#498 PR-B2b, DESIGN §13.3: icm-outcome-v1), pure.
//
// An end state's outcomes, ranks by the position of the seat among its seats in the pot (0 best, equal ties):
//   fold (one seat)        one outcome: the seat takes every pot;
//   all-in of two seats    the lower seat wins, ties, loses;
//   all-in of three seats  the 13 weak orders (WEAK_ORDERINGS);
//   flop (two or three)    one outcome per seat in the pot: that seat takes the whole pot and the stacks behind stay
//                          where they are (the seats in a flop end have put in the same chips, rule 11 of the tree).
// Each outcome settles the pots as P2's settleScaled does (training/pushfold/pf-game.js): a pot goes to its eligible
// seats of the best rank, split evenly, in units of 1/SCALE chip; a seat's debit is its live contribution and, for the
// big blind, the ante. A seat's utility is P2's icmUtility of the start and end stacks (its ICM value change in chips,
// a seat that busts placed by its starting stack): zero-sum, chips like the chip EV's settlement.
import { WEAK_ORDERINGS } from '../pushfold/allin-format.js';
import { icmUtility, SCALE } from '../pushfold/icm-value.js';
import { potGroups, potLayers } from './settle.js';
import { internal } from './errors.js';

export const ICM_OUTCOME = 'icm-outcome-v1';

const TWO = Object.freeze([Object.freeze([0, 1]), Object.freeze([0, 0]), Object.freeze([1, 0])]);
const FLOP = Object.freeze([2, 3].map((k) => Object.freeze(Array.from({ length: k }, (_, w) => Object.freeze(Array.from({ length: k }, (__, i) => (i === w ? 0 : 1)))))));

/** The outcomes of an end of `kind` ('fold', 'allin', 'flop') with `k` seats in the pot, as ranks by position. */
export function outcomeRanks(kind, k) {
  if (kind === 'fold' && k === 1) return [[0]];
  if (kind === 'allin' && k === 2) return TWO.map((r) => [...r]);
  if (kind === 'allin' && k === 3) return WEAK_ORDERINGS.map((r) => [...r]);
  if (kind === 'flop' && (k === 2 || k === 3)) return FLOP[k - 2].map((r) => [...r]);
  throw internal(`no outcomes for a ${kind} end of ${k} seats`);
}

/**
 * The utility of every seat under each outcome of an end: `end` = { stacks (chips at the start), live (live chips put
 * in), ante (what the big blind paid), bbSeat, inSeats (the seats in the pot, in the order the ranks are given), kind };
 * `prizes` whole units by place. Returns { O, V: Float64Array(O * n) (V[o * n + seat]), B: Float64Array(n) (the mean
 * over the outcomes: the baseline of DESIGN §13.3) }. `memo`: utilities already found for end stacks of the same start stacks
 * and prizes (valueTable), or null; `value`: P2's icmUtility (a test counts its calls).
 */
export function endUtilities(end, prizes, memo = null, value = icmUtility) {
  const { stacks, live, ante, bbSeat, inSeats, kind } = end;
  const n = stacks.length;
  if (live.length !== n) throw internal('an end has one contribution per seat');
  let inMask = 0;
  for (const seat of inSeats) inMask |= 1 << seat;
  const settled = potLayers(live, ante, bbSeat, inMask);
  const pots = potGroups(settled);
  const outcomes = outcomeRanks(kind, inSeats.length);
  const O = outcomes.length;
  const V = new Float64Array(O * n);
  const rankOf = new Array(n);
  outcomes.forEach((ranks, o) => {
    rankOf.fill(Infinity);
    inSeats.forEach((seat, i) => { rankOf[seat] = ranks[i]; });
    const won = new Array(n).fill(0);
    for (const pot of pots) {
      if (pot.eligible.length === 0) throw internal('a pot nobody in the hand reached');
      let best = Infinity;
      for (const seat of pot.eligible) if (rankOf[seat] < best) best = rankOf[seat];
      const winners = pot.eligible.filter((seat) => rankOf[seat] === best);
      for (const seat of winners) won[seat] += pot.size * (SCALE / winners.length);
    }
    const after = stacks.map((chips, seat) => chips * SCALE + (won[seat] - SCALE * settled.debits[seat]));
    // (`memo`: the utilities already found for these end stacks, of the same start stacks and prizes — P2's own values, read again)
    const key = memo === null ? null : after.join(',');
    let u = key === null ? undefined : memo.get(key);
    if (u === undefined) {
      u = value(stacks, after, prizes);
      if (key !== null) memo.set(key, u);
    }
    for (let seat = 0; seat < n; seat += 1) V[o * n + seat] = u[seat];
  });
  const B = new Float64Array(n);
  for (let seat = 0; seat < n; seat += 1) {
    let sum = 0;
    for (let o = 0; o < O; o += 1) sum += V[o * n + seat];
    B[seat] = sum / O;
  }
  return { O, V, B };
}

/**
 * The utilities of every end state of a tree (its terminals' order). End stacks that more than one outcome reaches (of one end
 * or of several) are valued once (#498 PR-B2b, implementation review r2: a third of a nine-seat tree's outcomes repeat).
 * `value`: P2's icmUtility (a test counts its calls: one for each end stack).
 */
export function valueTable(tree, prizes, value = icmUtility) {
  const memo = new Map();
  return tree.terminals.map((t) => endUtilities({
    stacks: tree.stacks, live: t.live, ante: tree.ante, bbSeat: tree.seats - 1, inSeats: t.inSeats, kind: t.kind,
  }, prizes, memo, value));
}
