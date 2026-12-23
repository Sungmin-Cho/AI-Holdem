// The ICM utility of a tournament spot (pure): what a terminal of a heads-up subgame is worth to each of its two players
// when the chips are worth their share of the prizes (shared/icm.js through training/pushfold/icm-value.js), the other
// seats' stacks and the payout structure being those of the spot's `utility`.
//
// A terminal's end stacks follow from its amount alone (training/solver/tree.js: a fold's amount is half the starting pot
// plus what the folder put in, a showdown's half the pot plus what each put in, the same for both). With S the stacks
// behind at the start of the street, P the starting pot and c = amount - P/2:
//   a fold by f       f has S_f - c, the other S_o + P + c (what it put in beyond c comes back to it)
//   a showdown        the winner S + P + c, the loser S - c, a tie S + P/2 each
// A value is the change of the player's prize equity against the state where the two players split the starting pot, in
// big blinds of prize-equivalent chips (equity change x all the chips in play / the prize pool): the base chip EV centres
// its values on, so that winner-take-all gives exactly the chips each terminal moves.
//
// Chips are counted in units of 1/20000 of a big blind: every amount of a spot is to the fourth decimal and so is the pot,
// whose half is then a whole number of units too. (End stacks go to icm-value.js in 2520ths of a unit, its SCALE.)
import { handValues, SCALE } from '../pushfold/icm-value.js';
import { NODE } from './kernel-base.js';

/** Chip units per big blind. */
export const ICM_UNIT = 20000;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// A number of big blinds as whole units: a value that is not one (to rounding) is a defect of whoever made it.
function units(bb) {
  const scaled = bb * ICM_UNIT;
  const whole = Math.round(scaled);
  if (!Number.isSafeInteger(whole) || !(Math.abs(scaled - whole) <= 1e-3)) throw coded('SOLVER_INTERNAL', 'an amount that is not a whole chip unit');
  return whole;
}

/**
 * The game an ICM model values, as one string: the pot and the utility of a normalized spot (spot.js). Two models of one
 * key value every terminal alike; a model is checked against the spot it answers by this (solution.js, kernel-view.js).
 */
export const icmKey = ({ pot, utility }) => JSON.stringify([pot, utility.stacks, utility.payouts, utility.seats]);

/**
 * The ICM values of a spot's terminals and decisions. `spot` is { pot, utility: { stacks, payouts, seats } } of a
 * normalized spot (training/solver/spot.js says what they may be). Returns:
 *   terminal(type, folder, amount)  a fold ('fold', the folder, its amount): { u: [u0, u1] }; a showdown ('showdown',
 *                                   null, its amount): { win, lose, tie }, each [for player 0, for player 1] (win[p] is
 *                                   what p has when p wins)
 *   foldValue(p, commit)            what p has if p folds now, having put in commit[p] since the start of the subgame
 *   potValue(p, commit)             what the pot is worth to p now: p's value when the other folds now, less foldValue
 *   key                             the game it values (icmKey)
 */
export function icmModel({ pot, utility }) {
  // Copies: the model values the game it was made of, whatever later becomes of the arrays it was given.
  const [stacks, payouts, seats] = [[...utility.stacks], [...utility.payouts], [...utility.seats]];
  const key = icmKey({ pot, utility: { stacks, payouts, seats } });
  const S = stacks.map(units);
  const P = units(pot);
  if (P % 2 !== 0) throw coded('SOLVER_INTERNAL', 'a pot that is not a whole number of units in halves');
  const half = P / 2;
  const [s0, s1] = seats;
  const reach = Math.min(S[s0], S[s1]);
  const base = S.map((stack, seat) => (seat === s0 || seat === s1 ? stack + half : stack));
  const chips = base.reduce((a, b) => a + b, 0);
  const pool = payouts.reduce((a, b) => a + b, 0);
  const scaled = (list) => list.map((stack) => stack * SCALE);
  const now = handValues(base, scaled(base), payouts);
  // The two players' values of end stacks (in units), in big blinds.
  const valuesOf = (end) => {
    const then = handValues(base, scaled(end), payouts);
    return [s0, s1].map((seat) => ((then[seat] - now[seat]) * chips) / pool / ICM_UNIT);
  };
  const memo = new Map();
  const put = (c) => {
    if (!(Number.isSafeInteger(c) && c >= 0 && c <= reach)) throw coded('SOLVER_INTERNAL', 'an amount beyond what the players have');
    return c;
  };
  const foldUnits = (folder, c) => {
    const key = `f${folder}:${c}`;
    let out = memo.get(key);
    if (!out) {
      const end = [...S];
      const mine = folder === 0 ? s0 : s1;
      const other = folder === 0 ? s1 : s0;
      end[mine] = S[mine] - c;
      end[other] = S[other] + P + c;
      out = { u: valuesOf(end) };
      memo.set(key, out);
    }
    return out;
  };
  const showdownUnits = (c) => {
    const key = `s:${c}`;
    let out = memo.get(key);
    if (!out) {
      const won = (winner) => {
        const end = [...S];
        const w = winner === 0 ? s0 : s1;
        const l = winner === 0 ? s1 : s0;
        end[w] = S[w] + P + c;
        end[l] = S[l] - c;
        return valuesOf(end);
      };
      const first = won(0);
      const second = won(1);
      out = { win: [first[0], second[1]], lose: [second[0], first[1]], tie: valuesOf(base) };
      memo.set(key, out);
    }
    return out;
  };
  const copy = (value) => ('u' in value ? { u: [...value.u] } : { win: [...value.win], lose: [...value.lose], tie: [...value.tie] });
  return Object.freeze({
    key,
    terminal(type, folder, amount) {
      const c = put(units(amount) - half);
      if (type === 'fold' && (folder === 0 || folder === 1)) return copy(foldUnits(folder, c));
      if (type === 'showdown' && folder === null) return copy(showdownUnits(c));
      throw coded('SOLVER_INTERNAL', 'a terminal is a fold by a player or a showdown');
    },
    foldValue(p, commit) {
      return foldUnits(p, put(units(commit[p]))).u[p];
    },
    potValue(p, commit) {
      return foldUnits(1 - p, put(units(commit[1 - p]))).u[p] - foldUnits(p, put(units(commit[p]))).u[p];
    },
  });
}

/** The ICM utility a kernel spot's description has (spot.js normalizeSpotFields), or null: a chip-EV spot. */
export function spotIcm(kernelSpot) {
  const { utility } = JSON.parse(kernelSpot.description);
  return utility?.kind === 'icm' ? utility : null;
}

/**
 * The utility table of a kernel spot whose description has an ICM utility, as kernel-utility.js generalUtility takes it:
 * per template, its terminals in preorder (the order of kernel-tree.js terminalsOf), each worth what icmModel says of
 * its kind, folder and amount. SOLVER_SPEC_INVALID for a spot without one.
 */
export function icmTable(kernelSpot) {
  const utility = spotIcm(kernelSpot);
  if (utility === null) throw coded('SOLVER_SPEC_INVALID', 'a spot without an ICM utility');
  const model = icmModel({ pot: kernelSpot.pot, utility });
  return {
    templates: kernelSpot.templateSet.templates.map((T) => {
      const rows = [];
      for (let node = 0; node < T.size; node += 1) {
        if (T.kind[node] === NODE.FOLD) rows.push(model.terminal('fold', T.player[node], T.amount[node]));
        else if (T.kind[node] === NODE.SHOWDOWN) rows.push(model.terminal('showdown', null, T.amount[node]));
      }
      return rows;
    }),
  };
}
