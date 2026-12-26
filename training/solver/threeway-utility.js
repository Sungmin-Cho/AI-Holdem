// What the ends of a three-handed subgame are worth to its players (pure): chips, or the prize money the chips are worth
// (ICM) in a tournament of three to nine seats.
//
// An end is decided by the set W of the players who take the pot: the strongest of those still in, or the one left after the
// folds. The three stacks are equal for the betting (no side pots), so how the losers rank among themselves changes nothing.
// With P the starting pot and c what each has put in since, W share P + c0 + c1 + c2.
//
// A value is counted from the state in which the players who are in at the start share the starting pot equally, in big blinds:
//   chips   -P/3 - c_p, and (P + C)/|W| for a player in W: the three values of an end add up to 0
//   ICM     the change of p's prize money, times all the chips in play over the prize pool: the unit of icm-table.js, in which
//           winner-take-all is worth the chips. (The values of an end do not add up to 0 over the three: seats out of the hand
//           gain and lose prize money too.)
// Prize money is that of training/pushfold/icm-value.js: the seats with chips by Malmuth-Harville, and the seats a hand busts
// by the stacks they began the hand with, larger first. Those stacks are not the ones behind now plus a share of the pot, hence
// `starts` in the spot.
import { SCALE, handValues } from '../pushfold/icm-value.js';
import { ICM_UNIT } from './icm-table.js';
import { NODE } from './kernel-base.js';
import { playersIn } from './threeway-tree.js';

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Big blinds as whole units: a value that is not one (to rounding) is a defect of whoever made it.
function units(bb) {
  const scaled = bb * ICM_UNIT;
  const whole = Math.round(scaled);
  if (!Number.isSafeInteger(whole) || !(Math.abs(scaled - whole) <= 1e-3)) throw coded('SOLVER_INTERNAL', 'an amount that is not a whole chip unit');
  return whole;
}

/**
 * The values of a spot's ends, without its templates. `utility` is that of a normalized three-player spot (threeway-spot.js)
 * or null (chips), `stack` what each player can put in and `alive` who is in at the start.
 *   value(p, commit, W)  what p has once the players of W (bits) shared the pot, each having put in commit[...]
 *   potValue(p)          what the starting pot is worth to p: its value with the pot less its value with the others having it
 *   bound                no value is larger than this
 */
export function threewayModel({ pot, stack, utility = null, alive = 7 }) {
  const model = (value, bound) => Object.freeze({
    value, bound,
    potValue: (p) => value(p, [0, 0, 0], 1 << p) - value(p, [0, 0, 0], alive & ~(1 << p)),
  });
  if (utility === null) {
    const base = pot / playersIn(alive);
    // (The empty seat of an oracle game has nothing.)
    return model((p, commit, W) => (!((alive >> p) & 1) ? 0
      : -base - commit[p] + ((W >> p) & 1 ? (pot + commit[0] + commit[1] + commit[2]) / playersIn(W) : 0)), pot + 3 * stack);
  }
  const S = utility.stacks.map(units);
  const starts = utility.starts.map(units);
  const payouts = [...utility.payouts];
  const seats = [...utility.seats];
  const P = units(pot);
  const chips = starts.reduce((a, b) => a + b, 0);
  const pool = payouts.reduce((a, b) => a + b, 0);
  // Prize money with these commitments, W sharing the pot, for the three players. (SCALE, 2520, is a multiple of 2 and 3.)
  const worth = (commit, W) => {
    const end = S.map((stack) => stack * SCALE);
    const all = P + commit[0] + commit[1] + commit[2];
    seats.forEach((seat, p) => { end[seat] += -commit[p] * SCALE + ((W >> p) & 1 ? (all * SCALE) / playersIn(W) : 0); });
    const out = handValues(starts, end, payouts);
    return seats.map((seat) => out[seat]);
  };
  const now = worth([0, 0, 0], alive);
  const memo = new Map();
  return model((p, commit, W) => {
    const put = commit.map(units);
    const key = `${put.join(' ')} ${W}`;
    if (!memo.has(key)) memo.set(key, worth(put, W).map((value, k) => ((value - now[k]) * chips) / pool / ICM_UNIT));
    return memo.get(key)[p];
  }, chips / ICM_UNIT);
}

/**
 * The values of a spot's ends for the kernel: { general, bound, tables }. In chips the kernel knows them (tables null). Under
 * any other utility there is one table per template: value of player p when W shares the pot at `node` = [24 x node + 3 x W + p].
 * `general` asks for the tables of a chip spot too, which must solve to the same numbers.
 */
export function threewayTables(spot, { general: asked = false } = {}) {
  const general = asked || spot.utility !== null;
  const model = threewayModel(spot);
  if (!general) return { general, bound: model.bound, tables: null };
  const tables = spot.templateSet.templates.map((T) => {
    const table = new Float64Array(24 * T.size);
    for (let node = 0; node < T.size; node += 1) {
      if (T.kind[node] !== NODE.FOLD && T.kind[node] !== NODE.SHOWDOWN) continue;
      const alive = T.aliveAt[node];
      const commit = Array.from(T.commitAt.subarray(3 * node, 3 * node + 3));
      for (let W = 1; W < 8; W += 1) {
        if ((W & ~alive) !== 0 || (T.kind[node] === NODE.FOLD && W !== alive)) continue;
        for (let p = 0; p < 3; p += 1) {
          const value = model.value(p, commit, W);
          if (!(Math.abs(value) <= model.bound * (1 + 1e-9))) throw coded('SOLVER_INTERNAL', 'an end is worth more than all the chips');
          table[24 * node + 3 * W + p] = value;
        }
      }
    }
    return table;
  });
  return { general, bound: model.bound, tables };
}
