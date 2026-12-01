// The preflop situations the solver lab covers and the ranges the v3 reference
// chart gives the two players who see the flop (pure). One function serves the
// preset spots and the spots built from played hands.
//
// The chart cells are injected: `chartOf(spotKey)` returns the reference
// dataset's cell of every hand class, { raise, call } as 169 frequencies in
// HAND_CLASSES order, or null. They are the same quantized numbers the study
// room's chart view shows, so what the lab reveals is exactly what the
// exposure ledger records.
import { PREFLOP_ORDERS_V3, parsePreflopKeyV3 } from '../../shared/preflop-key.js';
import { HAND_CLASSES } from '../../shared/poker-eval.js';

export const POT_TYPES = Object.freeze(['srp', '3bp']);
const lower = (position) => position.toLowerCase();

function rangeOf(freq, scale = null) {
  const out = {};
  for (let i = 0; i < HAND_CLASSES.length; i += 1) {
    const weight = Math.round(Math.min(1, Math.max(0, (freq[i] ?? 0) * (scale ? scale[i] ?? 0 : 1))) * 10000) / 10000;
    if (weight > 0) out[HAND_CLASSES[i]] = weight;
  }
  return Object.keys(out).length ? out : null;
}

/** The v3 chart keys of a situation: [open, reply] for a single-raised pot, plus the opener's reply to the 3-bet. */
export function situationKeys({ seated, potType, opener, defender }) {
  const order = PREFLOP_ORDERS_V3[seated];
  if (!order || !POT_TYPES.includes(potType)) return null;
  const at = order.indexOf(opener);
  const after = order.indexOf(defender);
  if (at < 0 || after <= at) return null;
  const n = `${seated}max-100bb`;
  const keys = [`${n}-${lower(opener)}-rfi-v3`, `${n}-${lower(defender)}-vs-${lower(opener)}-open-v3`];
  if (potType === '3bp') keys.push(`${n}-${lower(opener)}-vs-${lower(defender)}-3bet-v3`);
  return keys.every((key) => parsePreflopKeyV3(key)) ? keys : null;
}

/**
 * Ranges of the opener and the defender when the hand reaches the flop
 * heads-up, or null when the chart does not cover the situation.
 *   srp  the opener opened and the defender called
 *   3bp  the opener opened, the defender 3-bet and the opener called
 */
export function preflopSituation(situation, chartOf) {
  const spotKeys = situationKeys(situation);
  if (!spotKeys) return null;
  const charts = spotKeys.map((key) => chartOf(key));
  if (charts.some((chart) => !chart || !chart.raise || !chart.call)) return null;
  const [open, reply, facing] = charts;
  // The reply to a 3-bet is a share of the hands that opened.
  const opener = situation.potType === 'srp' ? rangeOf(open.raise) : rangeOf(open.raise, facing.call);
  const defender = rangeOf(situation.potType === 'srp' ? reply.call : reply.raise);
  if (!opener || !defender) return null;
  return { ranges: { opener, defender }, spotKeys };
}
