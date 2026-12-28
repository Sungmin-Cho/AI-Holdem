// What the lab's preflop tab may ask for (#498 PR-B1, DESIGN §11.1; PR-B2a, §12.1; PR-B2b, §13.1), pure: a request in
// big blinds read into chips, and the spec and the spec hash the lab names a solve by before it reads a table (§11.4).
// A stack per seat. Prizes below first place are ICM (icm-outcome-v1); winner-take-all is chip EV, the same request as no
// prizes at all. Prizes that pay every seat the same are one not taken: ICM values them all at 0. That is
// PREFLOP_UNSUPPORTED with its reason 'icm-flat', told after the request was found valid (the reasons 'stacks' of B1
// and 'payouts' of B1 and B2a are no longer told).
import { isWinnerTakeAll, normalizePayouts } from '../../shared/payouts.js';
import { ICM_OUTCOME } from './icm-ends.js';
import { PRODUCT_EQR } from './eqr.js';
import { PreflopError, invalid } from './errors.js';
import { specHash } from './identity.js';
import { tableModelIdentity } from './model.js';
import { BB, DEFAULT_GAIN_TARGET, resolveSpec } from './spec.js';
import { LOWRANK_TERMS, SPEC_SCHEMA } from './versions.js';

export const LAB_STACK_BB = Object.freeze({ min: 15, max: 100 });
export const LAB_ANTE_PERCENT = Object.freeze({ min: 10, max: 100 });
// The class count of the committed all-in tables (HAND_CLASSES).
export const LAB_CLASSES = 169;
const KEYS = new Set(['seats', 'stacksBb', 'anteBbPercent', 'payouts', 'eqr']);
// The EQR tables a request may name (#498 PR-C2, DESIGN §14.3.8). A request that names none is v1's, as it was before there was a choice: a
// page that cannot tell a result of v2 never gets one.
export const LAB_EQR = Object.freeze(['v1', 'v2']);

const unsupported = (reason, message) => Object.assign(new PreflopError('PREFLOP_UNSUPPORTED', message), { reason });

/**
 * `{ seats, stacksBb, anteBbPercent, payouts }` → `{ seats, stacks (chips), ante (chips), stacksBb (from the chips),
 * anteBbPercent }`, `prizes` (the normalized shares) for an ICM request only, and `eqr` for one that names another table than v1: any
 * other request is what it was before.
 * PREFLOP_SPEC_INVALID or PAYOUTS_INVALID when it is not a request; then PREFLOP_UNSUPPORTED ('icm-flat').
 */
export function preflopLabRequest(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw invalid('the request is an object');
  for (const key of Object.keys(input)) if (!KEYS.has(key)) throw invalid(`unknown field ${key}`);
  const { seats, stacksBb, anteBbPercent = 0, payouts = null, eqr = 'v1' } = input;
  if (!LAB_EQR.includes(eqr)) throw invalid(`eqr is one of ${LAB_EQR.join(', ')}`);
  if (!Number.isInteger(seats) || seats < 2 || seats > 9) throw invalid('seats is a whole number from 2 to 9');
  if (!Array.isArray(stacksBb) || stacksBb.length !== seats) throw invalid('one stack per seat');
  const stacks = stacksBb.map((stack) => {
    if (typeof stack !== 'number' || !Number.isFinite(stack) || stack < LAB_STACK_BB.min || stack > LAB_STACK_BB.max) {
      throw invalid(`every stack is from ${LAB_STACK_BB.min} to ${LAB_STACK_BB.max} big blinds`);
    }
    const chips = Math.round(stack * BB);
    if (Math.abs(chips - stack * BB) > 1e-6) throw invalid('a stack has at most two decimals');
    return chips;
  });
  if (!(anteBbPercent === 0 || (Number.isInteger(anteBbPercent) && anteBbPercent >= LAB_ANTE_PERCENT.min && anteBbPercent <= LAB_ANTE_PERCENT.max))) {
    throw invalid(`the ante is 0 or a whole percent of the big blind from ${LAB_ANTE_PERCENT.min} to ${LAB_ANTE_PERCENT.max}`);
  }
  // (normalizePayouts throws PAYOUTS_INVALID itself)
  const normalized = payouts === null ? null : normalizePayouts(payouts, { seats });
  const icm = normalized !== null && !isWinnerTakeAll(normalized);
  if (icm && normalized.shares.length === seats && normalized.shares.every((share) => share === normalized.shares[0])) {
    throw unsupported('icm-flat', 'every seat is paid the same: ICM values every seat at 0');
  }
  return {
    // the stacks in big blinds from the chips (#498 PR-B2a): 15.1 + 0.2 and 15.3 are the same stack, and say so
    seats, stacks, ante: anteBbPercent * (BB / 100), stacksBb: stacks.map((chips) => chips / BB), anteBbPercent,
    ...(icm ? { prizes: [...normalized.shares] } : {}),
    ...(eqr === 'v1' ? {} : { eqr }),
  };
}

/**
 * The utility of a lab request's prizes (#498 PR-B2b): the ICM spec utility of normalized shares, or undefined (chip EV)
 * for none. The service names it in the start message and the solver child resolves the spec from it, so both hash the
 * same spec.
 */
export const labUtilityOf = (prizes) => (prizes === undefined || prizes === null ? undefined : { kind: 'icm', prizes: [...prizes], outcome: ICM_OUTCOME });
/**
 * What a result of a request is held to besides its hash and its model (lab-view.js checkResult): its seats, its utility, and whether it tells how much of
 * the flops was given up (#498 PR-C2: chips on an additive table; in prize money nobody gives up).
 */
export const labExpects = ({ seats, prizes, eqr = 'v1' }) => ({ seats, utility: labUtilityOf(prizes), floor: prizes === undefined && PRODUCT_EQR[eqr]().effects !== undefined });

/** The model kind a solve of that many seats reads: the joint models up to three seats, the independent one above. */
export const labModelKind = (seats) => (seats === 2 ? 'joint2' : seats === 3 ? 'joint3' : 'independent');

/**
 * What the admission of a lab solve reads before any table (estimatePreflopBytes's descriptor): the model kind of that
 * many seats, the class count, the tables as their source, and the sizes of the table files it will read (`tableBytes`:
 * { pair, triple }, triple 0 for two seats). The service and the solver child make it here, so both estimate the same.
 * `icm`: the model is made for ICM (a request with prizes); a chip request's descriptor is what it was.
 */
export function labDescriptor(seats, tableBytes, { icm = false } = {}) {
  const kind = labModelKind(seats);
  return {
    kind, classes: LAB_CLASSES, source: 'tables', triple: kind !== 'joint2',
    tableBytes: { pair: tableBytes.pair, triple: kind === 'joint2' ? 0 : tableBytes.triple },
    ...(icm ? { icm: true } : {}),
  };
}

/**
 * The spec of a lab request (the defaults of §8 for all the user does not choose; `gainTarget` is the service's), and
 * its hash with the identity of the table model it reads (`pins`: the committed SHA-256 of the pair and triple tables),
 * made without the tables. The decomposition rank is the solver's default for 169 classes.
 */
export function labSpecOf(request, { pins, gainTarget = DEFAULT_GAIN_TARGET }) {
  const { spec, tables } = resolveSpec({
    schema: SPEC_SCHEMA, seats: request.seats, stacks: request.stacks, ante: request.ante, gainTarget,
    ...(request.prizes === undefined ? {} : { utility: labUtilityOf(request.prizes) }),
    ...(request.eqr === undefined ? {} : { eqr: request.eqr }),
  });
  const identity = tableModelIdentity({ kind: labModelKind(request.seats), classes: LAB_CLASSES, pins });
  const hash = specHash(spec, tables, identity, { exact: false, rank: Math.min(LOWRANK_TERMS, LAB_CLASSES) });
  return { spec, tables, hash, identity };
}
