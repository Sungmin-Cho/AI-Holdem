// The prizes a tournament hand is played for, and what a loss is of them (#545 PR-C; pure).
//
// Once every player left is paid, part of the prize pool is certain: whoever is out next takes the lowest place left. What the
// hand is played for is the rest, and only that is solved. Taking the same share from every seat's equity changes no strategy
// and no order of two actions, so the solve is of `rest` as it is, with nothing rounded to make it add up to 10000, and its
// values are in the money that is contested. `prizeLoss` is the one place that makes a loss of the whole pool of them.
// (The analysis of a whole tournament and the lab's hand tab ask the same functions here.)
import { PAYOUT_SCALE, remainingPrizes } from '../../shared/payouts.js';
import { HOST_ID, replayChips, replayPrefix } from './from-replay.js';
import { SOLVED_STREETS, normalizeSpotFields } from './spot.js';

/** What game the prizes that are left make; of several that hold, the first. */
//   winner-take-all  one place is paid: prize equity is a share of the chips
//   flat             every place left pays the same: nothing is lost whatever is done
//   linear           only the first place left is worth more: a change of prize equity is a change of chips, at `contested`
//   icm              anything else: it needs a solve of its own
export const PRIZE_BASES = Object.freeze(['winner-take-all', 'flat', 'linear', 'icm']);

/**
 * What the `alive` players dealt into a hand play for: `rest`, the prizes left above what each of them has already, and
 * `contested`, what they add up to (both in parts of the whole pool, PAYOUT_SCALE). `shares` is a structure's list
 * (shared/payouts.js: positive, none more than the place above, PAYOUT_SCALE together).
 */
export function prizesOf(shares, alive) {
  if (!Array.isArray(shares) || shares.length < 1 || !Number.isInteger(alive) || alive < 2 || alive > 9) throw new TypeError('prizes of two to nine players');
  const left = remainingPrizes({ shares }, alive);
  const low = left[alive - 1];
  const rest = left.map((share) => share - low).filter((share) => share > 0);
  const contested = rest.reduce((sum, share) => sum + share, 0);
  const basis = shares.length === 1 ? 'winner-take-all' : rest.length === 0 ? 'flat' : rest.length === 1 ? 'linear' : 'icm';
  return { basis, contested, rest };
}

/**
 * A loss of prize money in big blinds of the whole pool, unrounded: `exactGap` is the unrounded loss in the solve that says
 * what the prizes lose (the chips' own, or the ICM solve's, which is in the contested money). A loss that is no number is an
 * error: it is never read as nothing lost.
 */
export function prizeLoss(exactGap, { contested }) {
  if (typeof exactGap !== 'number' || !Number.isFinite(exactGap)) throw Object.assign(new Error('a loss that is no number'), { code: 'LAB_FAILED' });
  return contested === PAYOUT_SCALE ? exactGap : (exactGap * contested) / PAYOUT_SCALE;
}

/**
 * The seats of a hand in the order they act before the flop, from the engine's labels: of the seats that have a stack, as
 * replayChips does (it has checked that they are one table): one that is out of the tournament may still have a label.
 */
export function preflopOrder({ positions, startStacks }) {
  const pids = Object.keys(startStacks);
  const n = pids.length;
  const rank = (label) => {
    if (n === 2) return label === 'BB' ? 1 : 0;
    const last = { CO: n - 4, BTN: n - 3, SB: n - 2, BB: n - 1 }[label];
    if (last !== undefined) return last;
    return label === 'UTG' ? 0 : Number(label.slice('UTG+'.length));
  };
  return pids.sort((a, b) => rank(positions[a]) - rank(positions[b]));
}

const round4 = (value) => Math.round(value * 10000) / 10000;
/**
 * The whole table at the start of a decision's street, in the numbers its spot is made of: every seat's chips behind, which
 * seats are the spot's two players (player 0's, then player 1's) and `chipsBb`, all the chips there are (the pot's too).
 * `prefix` is replayPrefix's and `before` replayChips'; the street is one that two players saw.
 */
export function tableAt(prefix, before, heroSide) {
  const start = before[prefix.actions.findIndex((action) => action.street === prefix.street)];
  const order = preflopOrder(prefix);
  const bb = prefix.blinds[1];
  const stacks = order.map((pid) => round4(start.stack[pid] / bb));
  const hero = order.indexOf(HOST_ID);
  const villain = order.findIndex((pid) => pid !== HOST_ID && !start.folded.has(pid));
  return { stacks, seats: heroSide === 0 ? [hero, villain] : [villain, hero], chipsBb: round4(stacks.reduce((sum, stack) => sum + stack, round4(start.pot / bb))) };
}

/**
 * Whether a step of a replayed hand ({ kind, to } of from-replay.js) is another one in the solve. What a bet or a raise is was
 * read from the chips, how large it is from the rounded ones: one that left a chip behind and is the whole stack once rounded
 * would be solved as the all-in it was not. `stack` is the spot's.
 */
export const roundedAllIn = (step, stack) => (step.kind === 'bet' || step.kind === 'raise') && step.to >= stack;

// The prizes as both solver inputs take them: a game for the whole pool has no field that says so.
const payoutsOf = ({ contested, rest }) => ({ payouts: [...rest], ...(contested === PAYOUT_SCALE ? {} : { contested }) });

/**
 * The very spot that is solved in chips, with the prizes for its utility. `table` is every seat's stack at the start of the
 * street and which two of them are in the hand. Null when these stacks and prizes make no spot (spot.js says what one may be).
 */
export function prizeSpec(spec, table, prizes) {
  const utility = { kind: 'icm', stacks: [...table.stacks], seats: [...table.seats], ...payoutsOf(prizes) };
  try { return normalizeSpotFields({ ...spec, utility }, SOLVED_STREETS); } catch (error) {
    if (error?.code === 'SOLVER_SPEC_INVALID') return null;
    throw error;
  }
}
/**
 * What the lab's hand tab solves for a decision of a tournament hand (from-replay.js replaySpot's `made`), given what the game
 * pays (`shares`): { spec, prizes }. `prizes` is said with the spot, { basis, contested }: `linear` and `flat` are solved in
 * chips, `icm` for the prizes (`spec.utility`), and `unsolvable` is an `icm` whose table makes no such spot, solved in chips. So
 * is `rounded`, a hand with a bet or a raise that would be solved as the all-in it was not: no loss of prize money is said of
 * it (the analysis gives such a decision no value). It is null, and the spec the one it was, where one place is paid.
 * `ante`: `made` was asked for with it, and so is the hand read here.
 */
export function handPrizes(replay, decisionId, made, shares, { ante = false } = {}) {
  const prefix = replayPrefix(replay, decisionId, { ante });
  const prizes = prizesOf(shares, Object.keys(prefix.startStacks).length);
  const { basis, contested } = prizes;
  if (basis === 'winner-take-all') return { spec: made.spec, prizes: null };
  if (basis !== 'flat' && [...made.hero.line, made.hero.chosen].some((step) => roundedAllIn(step, made.spec.stack))) return { spec: made.spec, prizes: { basis: 'rounded', contested } };
  if (basis !== 'icm') return { spec: made.spec, prizes: { basis, contested } };
  const before = replayChips(prefix, { ante });
  const spec = before && prizeSpec(made.spec, tableAt(prefix, before, made.hero.side), prizes);
  return spec ? { spec, prizes: { basis, contested } } : { spec: made.spec, prizes: { basis: 'unsolvable', contested } };
}
/** The very push/fold request that is solved in chips, with the prizes. */
export const prizeRequest = (request, prizes) => ({ ...request, ...payoutsOf(prizes) });
