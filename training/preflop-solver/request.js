// What the lab's preflop tab may ask for (#498 PR-B1, DESIGN §11.1), pure: a request in big blinds read into chips,
// and the spec and the spec hash the lab names a solve by before it reads a table (§11.4). B1 solves chip EV with every
// seat on the same stack. A request of other stacks, or of prizes that are not winner-take-all, is one B1 does not take
// yet: PREFLOP_UNSUPPORTED with its reason ('stacks' or 'payouts'), told after the request was found valid.
import { isWinnerTakeAll, normalizePayouts } from '../../shared/payouts.js';
import { PreflopError, invalid } from './errors.js';
import { specHash } from './identity.js';
import { tableModelIdentity } from './model.js';
import { BB, DEFAULT_GAIN_TARGET, resolveSpec } from './spec.js';
import { LOWRANK_TERMS, SPEC_SCHEMA } from './versions.js';

export const LAB_STACK_BB = Object.freeze({ min: 15, max: 100 });
export const LAB_ANTE_PERCENT = Object.freeze({ min: 10, max: 100 });
// The class count of the committed all-in tables (HAND_CLASSES).
export const LAB_CLASSES = 169;
const KEYS = new Set(['seats', 'stacksBb', 'anteBbPercent', 'payouts']);

const unsupported = (reason, message) => Object.assign(new PreflopError('PREFLOP_UNSUPPORTED', message), { reason });

/**
 * `{ seats, stacksBb, anteBbPercent, payouts }` → `{ seats, stacks (chips), ante (chips), stacksBb, anteBbPercent }`.
 * PREFLOP_SPEC_INVALID or PAYOUTS_INVALID when it is not a request; then PREFLOP_UNSUPPORTED ('stacks' before 'payouts').
 */
export function preflopLabRequest(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw invalid('the request is an object');
  for (const key of Object.keys(input)) if (!KEYS.has(key)) throw invalid(`unknown field ${key}`);
  const { seats, stacksBb, anteBbPercent = 0, payouts = null } = input;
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
  if (stacks.some((chips) => chips !== stacks[0])) throw unsupported('stacks', 'every seat has the same stack (other stacks come with B2)');
  if (normalized !== null && !isWinnerTakeAll(normalized)) throw unsupported('payouts', 'chip EV only (prizes other than winner-take-all come with B2)');
  return {
    seats, stacks, ante: anteBbPercent * (BB / 100), stacksBb: [...stacksBb], anteBbPercent,
  };
}

/** The model kind a solve of that many seats reads: the joint models up to three seats, the independent one above. */
export const labModelKind = (seats) => (seats === 2 ? 'joint2' : seats === 3 ? 'joint3' : 'independent');

/**
 * What the admission of a lab solve reads before any table (estimatePreflopBytes's descriptor): the model kind of that
 * many seats, the class count, the tables as their source, and the sizes of the table files it will read (`tableBytes`:
 * { pair, triple }, triple 0 for two seats). The service and the solver child make it here, so both estimate the same.
 */
export function labDescriptor(seats, tableBytes) {
  const kind = labModelKind(seats);
  return {
    kind, classes: LAB_CLASSES, source: 'tables', triple: kind !== 'joint2',
    tableBytes: { pair: tableBytes.pair, triple: kind === 'joint2' ? 0 : tableBytes.triple },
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
  });
  const identity = tableModelIdentity({ kind: labModelKind(request.seats), classes: LAB_CLASSES, pins });
  const hash = specHash(spec, tables, identity, { exact: false, rank: Math.min(LOWRANK_TERMS, LAB_CLASSES) });
  return { spec, tables, hash, identity };
}
