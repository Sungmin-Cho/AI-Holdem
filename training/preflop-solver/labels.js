// The simplification labels of a result (DESIGN §4.7), pure. They are made from what was solved: the model, the mode,
// the tables, and the kinds of end states the parts computed; never from the spec alone.
import { TREE_VERSION } from './versions.js';
import { ICM_OUTCOME } from './icm-ends.js';

/**
 * The kinds of end states in `ends` ([{ kind: 'allin' | 'flop' | 'fold', k: seats in the pot }]) for a model `mode`:
 *   three           an end with three seats in the pot (reads S or Q)
 *   triple          an end that reads a share from the three-seat table: `three`, or (three-seat joint model) an all-in
 *                   of two seats after a fold (W·Q)
 *   flop, flop3     a flop end; one with three seats in the pot
 *   flopAfterFold3  (three-seat joint model) a flop end of two seats after a fold
 */
export function usageOfEnds(ends, mode) {
  const usage = {
    three: false, triple: false, flop: false, flop3: false, flopAfterFold3: false,
  };
  for (const { kind, k } of ends) {
    if (k === 3) usage.three = true;
    if (k === 3 || (mode === 'joint3' && k === 2 && kind === 'allin')) usage.triple = true;
    if (kind === 'flop') {
      usage.flop = true;
      if (k === 3) usage.flop3 = true;
      if (mode === 'joint3' && k === 2) usage.flopAfterFold3 = true;
    }
  }
  return usage;
}

/** The union of several usages. */
export function joinUsage(list) {
  const out = {
    three: false, triple: false, flop: false, flop3: false, flopAfterFold3: false,
  };
  for (const u of list) for (const key of Object.keys(out)) if (u[key]) out[key] = true;
  return out;
}

/**
 * The labels, in the order of the table in DESIGN §4.7. `descriptor`: { seats, shape, caps (values), mode, sampledTriple,
 * exact, rank, eqr: { id, status } | null, utility?: 'icm' }. An ICM result names its outcome model first (#498 PR-B2b,
 * DESIGN §13.8: the screen puts the direction of its flop-end bias beside it); the other labels keep the chip conditions.
 */
export function abstractionOf(descriptor, usage) {
  const {
    seats, shape, caps, mode, sampledTriple, exact, rank, eqr, utility,
  } = descriptor;
  const labels = [];
  if (utility === 'icm') labels.push(ICM_OUTCOME);
  if (shape === 'full') labels.push(`tree-v${TREE_VERSION}`);
  if (caps.some((cap) => cap < seats)) labels.push(`caps-${caps.join('')}`);
  if (mode === 'independent') labels.push('independent-seats');
  if (sampledTriple && usage.triple) labels.push('triple-table-sampled');
  if (mode === 'independent' && !exact && usage.three) labels.push(`three-way-rank-${rank}`);
  if (mode === 'joint3' && usage.flopAfterFold3) labels.push('three-seat-flop-pair-equity');
  if (eqr !== null && usage.flop) labels.push(`eqr-${eqr.id}-${eqr.status}`);
  if (eqr !== null && usage.flop3) labels.push('eqr-three-additive');
  if (seats >= 3) labels.push('no-equilibrium-guarantee');
  return labels;
}
