// The lab's ICM calculator (#413 PR-C): what each seat's stack is worth in prizes, and what risking it against
// another seat costs. Pure: it computes with shared/icm.js, shared/payouts.js and training/pushfold/icm-value.js,
// reads nothing and keeps nothing. The shares are the Malmuth-Harville model's (a stack's share of the chips still in
// play decides who finishes next), not a prediction of how the players would finish.
import { PAYOUT_SCALE, normalizePayouts } from '../../shared/payouts.js';
import { SCALE, bubbleFactor, handValues, riskPremium } from './icm-value.js';

function invalid(message) {
  const error = new Error(`ICM_INVALID: ${message}`);
  error.code = 'ICM_INVALID';
  return error;
}

// The list is read once, by index; each element must be a positive whole number the arithmetic can add exactly.
function stacksOf(list) {
  if (!Array.isArray(list)) throw invalid('stacks must be a list');
  let length;
  try { length = list.length; } catch { throw invalid('stacks cannot be read'); }
  if (!(Number.isSafeInteger(length) && length >= 2 && length <= 9)) throw invalid('two to nine stacks');
  const copy = [];
  let total = 0;
  for (let i = 0; i < length; i += 1) {
    let value;
    try { value = list[i]; } catch { throw invalid('stacks cannot be read'); }
    if (!(Number.isSafeInteger(value) && value >= 1)) throw invalid('every stack is a whole number of chips, at least 1');
    total += value;
    copy.push(value);
  }
  // the end stacks are scaled by the solver's chip fraction below: keep the product exact
  if (!Number.isSafeInteger(total * SCALE)) throw invalid('the chips in play are too many');
  return copy;
}

/**
 * icmCalculator({ stacks, payouts }) with two to nine whole stacks and a payout preset id, a share list (parts of
 * 10000, first place first) or a stored record. Answers
 *   payouts   { presetId, shares } as normalized
 *   seats[i]  { stack, chipShare, prizeShare }  (prizeShare: the seat's expected share of the prize pool)
 *   bubble    bubble[i][j] for i != j (null on the diagonal): { status, bf, interval, riskPremium, breakEvenEquity } of seat i
 *             risking the smaller of the two stacks against seat j (see icm-value.js bubbleFactor); a status other than
 *             'ok' ('flat', 'numerical-limit') carries no number
 * The answer is a fresh plain object.
 */
export function icmCalculator(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw invalid('the input is an object with stacks and payouts');
  for (const key of Object.keys(input)) if (key !== 'stacks' && key !== 'payouts') throw invalid(`unknown field ${key}`);
  const stacks = stacksOf(input.stacks);
  if (input.payouts === undefined) throw invalid('payouts are needed');
  const payouts = normalizePayouts(input.payouts, { seats: stacks.length });
  const chips = stacks.reduce((a, b) => a + b, 0);
  const values = handValues(stacks, stacks.map((s) => s * SCALE), payouts.shares);
  const seats = stacks.map((stack, i) => ({ stack, chipShare: stack / chips, prizeShare: values[i] / PAYOUT_SCALE }));
  const bubble = stacks.map((_, i) => stacks.map((__, j) => {
    if (i === j) return null;
    const { status, bf, interval } = bubbleFactor(stacks, payouts.shares, i, j);
    return {
      status,
      bf,
      interval: interval === null ? null : [...interval],
      riskPremium: riskPremium(bf),
      breakEvenEquity: bf === null ? null : bf / (bf + 1),
    };
  }));
  return { payouts: { presetId: payouts.presetId, shares: [...payouts.shares] }, seats, bubble };
}
