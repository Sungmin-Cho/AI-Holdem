// What a hand pays each seat in the solver's unit (chips): the chip settlement, or the ICM chip-equivalent
// utility of the end stacks (#413 PR-B2a). Winner-take-all prizes are the chip game by definition.
import { SCALE, settle, settleScaled } from './pf-game.js';
import { icmUtility, winnerTakeAll } from './icm-value.js';

/** True when `utility` needs the ICM path (prizes below first place). */
export const usesIcm = (utility) => utility !== undefined && utility.kind === 'icm' && !winnerTakeAll(utility.prizes);

/** Net utility of every seat at end state `bits` with showdown ranks `ranks`. `utility` must be a validated spec utility. */
export function payoffOf(game, utility, bits, ranks) {
  if (!usesIcm(utility)) return settle(game, bits, ranks);
  const nets = settleScaled(game, bits, ranks);
  const end = game.stacks.map((stack, seat) => stack * SCALE + nets[seat]);
  return Float64Array.from(icmUtility(game.stacks, end, utility.prizes));
}
