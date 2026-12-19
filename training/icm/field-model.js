// What a large-field request is made of (#472 PR-A): the checked input, the limits, and the field's stack groups.
//
// The players behind the table are modelled as groups of equal stacks: one group when only the average is known
// (everybody holds it), several when a spread or a summary of the distribution is given. The table's own seats are
// exact integer stacks. Every list is read once by index, and what is checked is what is used (the rule of
// shared/icm.js). Pure; it imports the list reader and the logarithm of prng.js.
import { readList } from './input.js';
import { lnPlain } from './prng.js';

export const FIELD_LIMITS = Object.freeze({
  minPlayers: 10,
  maxPlayers: 10000,
  maxTableSeats: 9,
  maxGroups: 16,
  defaultBands: 8,
  minSamples: 1000,
  maxSamples: 2000000,
  defaultSamples: 20000,
  // Work units (one unit is a few arithmetic operations): see estimateWork. Measured under the shared lock on one core:
  // the exact kernel costs 1.1 ns per unit (7.8e8 units, the largest request of 9 seats, 10,000 players and 10,000 paid
  // places, took 0.9 s), the sampler 1.6 to 4.1 ns per unit (1.8e9 units took 2.9 to 3.3 s). The limits keep one request
  // under about three seconds exactly and eight seconds sampled.
  maxExactWork: 2.5e9,
  maxSampleWork: 2e9,
});

export class FieldIcmError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'FieldIcmError';
    this.code = code;
  }
}
// the refusals this module itself raised (a WeakSet answers for any value, a revoked proxy included): a value thrown by
// a caller's getter is never mistaken for one of ours and never inspected
const ours = new WeakSet();
const invalid = (message) => {
  const error = new FieldIcmError('FIELD_ICM_INVALID', message);
  ours.add(error);
  return error;
};

function whole(value, name, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw invalid(`${name} must be a whole number from ${min} to ${max}`);
  return value;
}

function plainObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${name} must be an object`);
  return value;
}

// The groups of a spread model. `bands` equal slices of the quantile function of the exponential distribution, each
// at its mean; weight = (1 - cv) + cv * (the slice's mean of -ln(1 - p)), whose mean over [0, 1] is 1, so the average
// stack is kept. The result is rescaled so the groups hold exactly `chips`. The antiderivative of -ln(1 - p) is
// (1 - p) ln(1 - p) + p.
function antiderivative(p) {
  return p >= 1 ? 1 : (1 - p) * lnPlain(1 - p) + p;
}

export function spreadGroups(fieldPlayers, fieldChips, cv, bands) {
  const g = Math.min(bands, fieldPlayers);
  const base = Math.floor(fieldPlayers / g);
  const extra = fieldPlayers - base * g;
  const counts = [];
  const weights = [];
  for (let k = 0; k < g; k += 1) {
    counts.push(base + (k >= g - extra ? 1 : 0));
    const a = k / g;
    const b = (k + 1) / g;
    const mean = (antiderivative(b) - antiderivative(a)) / (b - a);
    weights.push((1 - cv) + cv * mean);
  }
  let mass = 0;
  for (let k = 0; k < g; k += 1) mass += counts[k] * weights[k];
  const groups = [];
  for (let k = 0; k < g; k += 1) {
    const stack = fieldChips * weights[k] / mass;
    const last = groups[groups.length - 1];
    if (last !== undefined && last.stack === stack) last.count += counts[k];
    else groups.push({ count: counts[k], stack });
  }
  return groups;
}

/**
 * The checked, copied form of a request. A request is
 * `{ players, totalChips, table: { stacks, hero }, prizes, field?, samples?, seed? }` with
 * `field` = `{ model: 'equal' }` | `{ model: 'spread', cv, bands? }` | `{ model: 'groups', groups: [{ count, stack }] }`.
 */
export function readRequest(raw, options = {}) {
  try {
    return readRequestOnce(raw, options);
  } catch (error) {
    // a property that throws when read (a getter, a revoked proxy) is a refusal like any other
    if (ours.has(error)) throw error;
    throw invalid('the request cannot be read');
  }
}

function readRequestOnce(raw, { minPlayers = FIELD_LIMITS.minPlayers, field: fieldOverride } = {}) {
  const lists = new Map(); // a list the request reaches twice is read once
  const rows = new Map(); // so is a group row
  const list = (value, min, max, message) => readList(value, min, max, message, invalid, lists);
  const request = plainObject(raw, 'the request');
  const players = whole(request.players, 'players', minPlayers, FIELD_LIMITS.maxPlayers);
  const totalChips = whole(request.totalChips, 'totalChips', 1, Number.MAX_SAFE_INTEGER);
  const table = plainObject(request.table, 'table');
  const stacks = list(table.stacks, 1, FIELD_LIMITS.maxTableSeats, `the table has 1 to ${FIELD_LIMITS.maxTableSeats} seats`);
  let tableChips = 0;
  for (let i = 0; i < stacks.length; i += 1) {
    if (!Number.isSafeInteger(stacks[i]) || !(stacks[i] > 0)) throw invalid('table stacks must be positive whole chips');
    tableChips += stacks[i];
  }
  if (!Number.isSafeInteger(tableChips)) throw invalid('the table chips must add up to a safe integer');
  const hero = whole(table.hero, 'hero', 0, stacks.length - 1);
  const prizes = list(request.prizes, 1, players, 'prizes must list 1 to players places');
  let pool = 0;
  for (let i = 0; i < prizes.length; i += 1) {
    if (!Number.isSafeInteger(prizes[i]) || prizes[i] < 0) throw invalid('prizes must be non-negative whole units');
    if (i > 0 && prizes[i] > prizes[i - 1]) throw invalid('a lower place cannot pay more than a higher one');
    pool += prizes[i];
  }
  if (!(prizes[0] > 0)) throw invalid('first place must pay something');
  if (!Number.isSafeInteger(pool)) throw invalid('the prizes must add up to at most 2^53 - 1');
  const fieldPlayers = players - stacks.length;
  const fieldChips = totalChips - tableChips;
  if (!(fieldPlayers >= 1)) throw invalid('at least one player must sit behind the table');
  if (!(fieldChips >= fieldPlayers)) throw invalid('the field must hold at least one chip per player (totalChips minus the table chips)');
  const rawSamples = request.samples;
  const samples = rawSamples === undefined ? FIELD_LIMITS.defaultSamples : whole(rawSamples, 'samples', FIELD_LIMITS.minSamples, FIELD_LIMITS.maxSamples);
  const rawSeed = request.seed;
  const seed = rawSeed === undefined ? 1 : whole(rawSeed, 'seed', 0, 0xffffffff);

  // every property is read once: a getter that answers differently the second time cannot split a check from its use
  const rawField = fieldOverride === undefined ? request.field : fieldOverride;
  const field = rawField === undefined ? { model: 'equal' } : plainObject(rawField, 'field');
  const fieldModel = field.model;
  let groups;
  let model;
  let cv = null;
  if (fieldModel === 'equal') {
    model = 'equal';
    groups = [{ count: fieldPlayers, stack: fieldChips / fieldPlayers }];
  } else if (fieldModel === 'spread') {
    model = 'spread';
    const rawCv = field.cv;
    if (!(typeof rawCv === 'number' && rawCv >= 0 && rawCv <= 1)) throw invalid('cv must be a number from 0 to 1');
    cv = rawCv;
    const rawBands = field.bands;
    const bands = rawBands === undefined ? FIELD_LIMITS.defaultBands : whole(rawBands, 'bands', 1, FIELD_LIMITS.maxGroups);
    // cv = 0 is the equal-stack field: the same one group and the same F / M, so it takes the exact kernel
    groups = cv === 0 ? [{ count: fieldPlayers, stack: fieldChips / fieldPlayers }] : spreadGroups(fieldPlayers, fieldChips, cv, bands);
  } else if (fieldModel === 'groups') {
    model = 'groups';
    const given = list(field.groups, 1, FIELD_LIMITS.maxGroups, `groups lists 1 to ${FIELD_LIMITS.maxGroups} groups`);
    groups = [];
    let count = 0;
    let chips = 0;
    for (let i = 0; i < given.length; i += 1) {
      const rowObject = plainObject(given[i], 'a group');
      let read = rows.get(rowObject);
      if (read === undefined) {
        read = { count: rowObject.count, stack: rowObject.stack };
        rows.set(rowObject, read);
      }
      const s = read.stack;
      const c = whole(read.count, 'a group count', 1, fieldPlayers);
      if (!(typeof s === 'number' && s > 0 && Number.isFinite(s))) throw invalid('a group stack must be a positive number');
      count += c;
      chips += c * s;
      groups.push({ count: c, stack: s });
    }
    if (count !== fieldPlayers) throw invalid('the group counts must add up to the players behind the table');
    if (!(Math.abs(chips - fieldChips) <= 1e-9 * fieldChips)) throw invalid('the groups must hold the field chips (totalChips minus the table chips)');
    // one canonical field: the accepted rounding of the summary is taken out, so that the closed form, the exact kernel and
    // the sampler all describe a field that holds exactly the declared chips
    if (groups.length === 1) groups[0].stack = fieldChips / groups[0].count;
    else for (const group of groups) group.stack = group.stack * (fieldChips / chips);
  } else {
    throw invalid('field.model is equal, spread or groups');
  }
  return {
    players, totalChips, stacks, hero, prizes, pool, fieldPlayers, fieldChips, samples, seed, model, cv, groups,
  };
}

/**
 * Work units of a request, the number the limits compare against (one unit is a few arithmetic operations; the logarithm
 * of the step count is the integer bound B = 32 - clz32(E)).
 *   exact: one dynamic programme is (steps + 1) * 2^s * s, steps = min(field players, K - 1); with a hero there are
 *          c = 1 + 2 (s - 1) of them (now, and win and lose against each other seat);
 *   sampled: samples * (E (2 + 2 g) + c s (s + B + 4) + E), E = min(K, field players) field rings, g groups;
 *   closed form (winner takes all): nothing to speak of.
 * `forceMonteCarlo` is the seam of tests and of the error table: it skips the closed form and the exact kernel.
 */
export function estimateWork(request, { bubble = true, forceMonteCarlo = false } = {}) {
  const s = request.stacks.length;
  const configurations = bubble ? 1 + 2 * (s - 1) : 1;
  const k = request.prizes.length;
  let wta = true;
  for (let place = 1; place < k; place += 1) if (request.prizes[place] !== 0) { wta = false; break; }
  if (wta && !forceMonteCarlo) return { method: 'closed-form', work: 0 };
  if (request.groups.length === 1 && !forceMonteCarlo) {
    const steps = Math.min(request.fieldPlayers, k - 1);
    return { method: 'exact', work: configurations * (steps + 1) * (2 ** s) * s };
  }
  const events = Math.min(k, request.fieldPlayers);
  const bound = 32 - Math.clz32(events);
  const g = request.groups.length;
  return {
    method: 'monte-carlo',
    work: request.samples * (events * (2 + 2 * g) + configurations * s * (s + bound + 4) + events),
  };
}

export function checkWork(estimate) {
  const limit = estimate.method === 'exact' ? FIELD_LIMITS.maxExactWork : FIELD_LIMITS.maxSampleWork;
  if (!(estimate.work <= limit)) {
    throw new FieldIcmError('FIELD_ICM_LIMIT', `the request needs ${Math.round(estimate.work)} work units, the limit for ${estimate.method} is ${limit}`);
  }
}
