// The preflop solver's spec (schema 1): validation, the normal form, and the resolved tables a solve reads.
// Pure: no I/O. The normal form is what goes into the spec hash; resolving the normal form again gives it back.
//
// resolveSpec(input, { eqrTable, capsTable }) returns { spec, tables }:
//   spec    the normal form, keys in a fixed order;
//   tables  what a solve reads besides the spec (the caps values, the sizes band, the EQR table or null), each bound
//           to the spec by its content hash. The solver, the profile evaluator, the estimator and the worker take
//           both and check the binding (checkTables), because a hash alone cannot bring a table back.
import { CAPS_TABLES, capsFor, capsRowFor, capsTableHash, defaultCapsTable } from './caps.js';
import { SIZE_TABLES, sizesFor, sizesTableHash } from './sizes.js';
import { canonicalJson } from './identity.js';
import { PRODUCT_EQR, eqrTableHash } from './eqr.js';
import { ICM_OUTCOME } from './icm-ends.js';
import { PreflopError, internal, invalid } from './errors.js';

export { PreflopError, internal, invalid };

import { SPEC_SCHEMA, TREE_VERSION } from './versions.js';

export { SPEC_SCHEMA, TREE_VERSION };
export const BB = 100;
export const SB = 50;
export const MIN_STACK = 1500;
export const MAX_STACK = 10000;
export const MAX_ITERATIONS = 3000;
export const MAX_GAIN_TARGET = 0.01;
export const DEFAULT_GAIN_TARGET = 0.009;

const SPEC_KEYS = ['schema', 'seats', 'stacks', 'ante', 'utility', 'tree', 'eqr', 'maxIterations', 'gainTarget'];
const TREE_KEYS = ['sizes', 'shape', 'caps'];
const SHAPES = ['full', 'pushfold'];

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function onlyKeys(object, keys, where) {
  if (!isPlainObject(object)) throw invalid(`${where} is an object`);
  for (const key of Object.keys(object)) if (!keys.includes(key)) throw invalid(`${where} has an unknown key ${key}`);
}

function wholeIn(value, low, high, what) {
  if (!Number.isInteger(value) || value < low || value > high) throw invalid(`${what} is a whole number from ${low} to ${high}`);
  return value;
}

/** A caps table given by a test: { id, rows: [{ seats: [low, high], caps: [four values] }] }. */
function checkCapsTable(table) {
  onlyKeys(table, ['id', 'rows'], 'the caps table');
  if (typeof table.id !== 'string' || table.id === '') throw invalid('the caps table has an id');
  if (!Array.isArray(table.rows) || table.rows.length === 0) throw invalid('the caps table has rows');
  for (const row of table.rows) {
    onlyKeys(row, ['seats', 'caps'], 'a caps table row');
    if (!Array.isArray(row.seats) || row.seats.length !== 2) throw invalid('a caps table row has a seat range');
    wholeIn(row.seats[0], 2, 9, 'a caps row seat bound');
    wholeIn(row.seats[1], row.seats[0], 9, 'a caps row seat bound');
    checkCapValues(row.caps);
  }
}

function checkCapValues(values) {
  if (!Array.isArray(values) || values.length !== 4) throw invalid('caps are four values');
  values.forEach((value) => wholeIn(value, 2, 3, 'a cap'));
  for (let level = 1; level < 4; level += 1) {
    if (values[level] > values[level - 1]) throw invalid('caps do not grow with the level');
  }
}

function resolveCaps(input, seats, capsTable) {
  const injected = capsTable === undefined ? null : capsTable;
  if (injected !== null) {
    checkCapsTable(injected);
    if (Object.hasOwn(CAPS_TABLES, injected.id)) throw invalid(`an injected caps table needs an id other than ${injected.id}`);
  }
  // (a table without a row for the seats, as icm-v1 below six or above, is refused here, not thrown from capsFor)
  const byId = (id) => {
    let table = null;
    if (Object.hasOwn(CAPS_TABLES, id)) table = CAPS_TABLES[id];
    else if (injected !== null && injected.id === id) table = injected;
    else throw invalid(`caps table ${id} is not known`);
    if (!capsRowFor(table, seats)) throw invalid(`caps table ${id} has no row for ${seats} seats`);
    return table;
  };
  if (typeof input === 'string') {
    const table = byId(input);
    return { table: table.id, tableHash: capsTableHash(table), values: capsFor(table, seats) };
  }
  if (Array.isArray(input)) {
    checkCapValues(input);
    return { table: null, tableHash: null, values: input.map((cap) => Math.min(cap, seats)) };
  }
  onlyKeys(input, ['table', 'tableHash', 'values'], 'tree.caps');
  if (input.table === null) {
    if (input.tableHash !== null) throw invalid('explicit caps have no table hash');
    checkCapValues(input.values);
    const values = input.values.map((cap) => Math.min(cap, seats));
    if (values.some((cap, level) => cap !== input.values[level])) throw invalid('caps are cut to the number of seats');
    return { table: null, tableHash: null, values };
  }
  if (typeof input.table !== 'string') throw invalid('tree.caps.table is a table id or null');
  const table = byId(input.table);
  const resolved = { table: table.id, tableHash: capsTableHash(table), values: capsFor(table, seats) };
  if (input.tableHash !== resolved.tableHash) throw invalid(`caps table ${table.id} has another hash`);
  if (!Array.isArray(input.values) || input.values.some((cap, level) => cap !== resolved.values[level]) || input.values.length !== 4) {
    throw invalid(`caps table ${table.id} gives other values`);
  }
  return resolved;
}

function resolveEqr(input, eqrTable) {
  const injected = eqrTable === undefined ? null : eqrTable;
  if (injected !== null) {
    if (!isPlainObject(injected) || typeof injected.id !== 'string' || typeof injected.hash !== 'string' || !(injected.R instanceof Float64Array)) {
      throw invalid('an injected EQR table is a table built by buildEqrTable');
    }
    if (eqrTableHash(injected) !== injected.hash) throw invalid('an injected EQR table does not match its hash');
    if (injected.id === 'none' || Object.hasOwn(PRODUCT_EQR, injected.id)) {
      throw invalid(`an injected EQR table needs an id other than ${injected.id}`);
    }
  }
  if (input === 'none' || (isPlainObject(input) && input.id === 'none')) {
    if (isPlainObject(input)) {
      onlyKeys(input, ['id', 'hash'], 'eqr');
      if (input.hash !== null) throw invalid('eqr none has no hash');
    }
    return { normal: { id: 'none', hash: null }, table: null };
  }
  const id = typeof input === 'string' ? input : isPlainObject(input) ? input.id : undefined;
  if (typeof id !== 'string') throw invalid('eqr is a table id, none, or { id, hash }');
  let table;
  if (Object.hasOwn(PRODUCT_EQR, id)) table = PRODUCT_EQR[id]();
  else if (injected !== null && injected.id === id) table = injected;
  else throw invalid(`EQR table ${id} is not known`);
  if (isPlainObject(input)) {
    onlyKeys(input, ['id', 'hash'], 'eqr');
    if (input.hash !== table.hash) throw invalid(`EQR table ${id} has another hash`);
  }
  return { normal: { id: table.id, hash: table.hash }, table };
}

/**
 * The utility of a spec (#498 PR-B2b, DESIGN §13.2): chip EV `{ kind: 'chip' }`, or ICM `{ kind: 'icm', prizes, outcome }`
 * with `prizes` the normalized shares of the places paid (positive whole parts of 10000, a lower place paying no more
 * than a higher one, at most one per seat) and `outcome` the outcome model icm-outcome-v1. Which prizes are chip EV is
 * the request layer's rule (winner-take-all); here `kind` alone picks the path, so a test can force [10000] through ICM.
 */
function resolveUtility(utility, seats) {
  if (!isPlainObject(utility)) throw invalid('utility is an object');
  if (utility.kind === 'chip') {
    onlyKeys(utility, ['kind'], 'utility');
    return Object.freeze({ kind: 'chip' });
  }
  if (utility.kind !== 'icm') throw invalid('utility is chip or icm');
  onlyKeys(utility, ['kind', 'prizes', 'outcome'], 'utility');
  if (utility.outcome !== ICM_OUTCOME) throw invalid(`an ICM utility names its outcome model ${ICM_OUTCOME}`);
  const { prizes } = utility;
  if (!Array.isArray(prizes) || prizes.length < 1 || prizes.length > seats) throw invalid('utility.prizes lists one share per paid place, at most one per seat');
  let total = 0;
  for (let place = 0; place < prizes.length; place += 1) {
    const share = prizes[place];
    if (!Number.isSafeInteger(share) || share < 1) throw invalid('a prize share is a positive whole part of 10000');
    if (place > 0 && share > prizes[place - 1]) throw invalid('a lower place pays no more than a higher one');
    total += share;
  }
  if (total !== 10000) throw invalid('the prize shares add up to 10000');
  return Object.freeze({ kind: 'icm', prizes: Object.freeze([...prizes]), outcome: ICM_OUTCOME });
}

/**
 * Validate `input` (DESIGN §1, §4.1) and return the normal form with the tables a solve reads.
 * Throws PREFLOP_SPEC_INVALID on anything outside the supported range or on an unknown key.
 */
export function resolveSpec(input, { eqrTable, capsTable } = {}) {
  onlyKeys(input, SPEC_KEYS, 'the spec');
  if (input.schema !== SPEC_SCHEMA) throw invalid(`the spec schema is ${SPEC_SCHEMA}`);
  const seats = wholeIn(input.seats, 2, 9, 'seats');
  if (!Array.isArray(input.stacks) || input.stacks.length !== seats) throw invalid('stacks has one entry per seat');
  input.stacks.forEach((chips) => wholeIn(chips, MIN_STACK, MAX_STACK, 'a stack in chips'));
  const ante = input.ante === undefined ? 0 : input.ante;
  if (ante !== 0) wholeIn(ante, 10, 100, 'the ante in chips');
  const utility = resolveUtility(input.utility === undefined ? { kind: 'chip' } : input.utility, seats);
  const treeInput = input.tree === undefined ? {} : input.tree;
  onlyKeys(treeInput, TREE_KEYS, 'tree');
  const sizes = treeInput.sizes === undefined ? 'v1' : treeInput.sizes;
  if (sizes !== 'v1') throw invalid('tree.sizes is v1');
  const shape = treeInput.shape === undefined ? 'full' : treeInput.shape;
  if (!SHAPES.includes(shape)) throw invalid('tree.shape is full or pushfold');
  // (a spec that names no caps table takes the one of its utility: icm-v1 for six seats in prize money, v1 for anything else)
  const caps = resolveCaps(treeInput.caps === undefined ? defaultCapsTable(utility.kind, seats) : treeInput.caps, seats, capsTable);
  const eqrInput = input.eqr === undefined ? (shape === 'pushfold' ? 'none' : 'v1') : input.eqr;
  const eqr = resolveEqr(eqrInput, eqrTable);
  if (shape === 'pushfold') {
    if (caps.table !== null) throw invalid('the pushfold shape takes four equal explicit caps, not a caps table');
    if (caps.values.some((cap) => cap !== caps.values[0])) throw invalid('the pushfold shape takes four equal caps');
    if (eqr.normal.id !== 'none') throw invalid('the pushfold shape has no flop, so its EQR is none');
  }
  const maxIterations = wholeIn(input.maxIterations === undefined ? MAX_ITERATIONS : input.maxIterations, 1, MAX_ITERATIONS, 'maxIterations');
  const gainTarget = input.gainTarget === undefined ? DEFAULT_GAIN_TARGET : input.gainTarget;
  if (typeof gainTarget !== 'number' || !(gainTarget > 0 && gainTarget <= MAX_GAIN_TARGET)) {
    throw invalid(`gainTarget is above 0 and at most ${MAX_GAIN_TARGET}`);
  }
  const spec = Object.freeze({
    schema: SPEC_SCHEMA,
    seats,
    stacks: Object.freeze([...input.stacks]),
    ante,
    utility,
    tree: Object.freeze({ sizes: 'v1', shape, caps: Object.freeze({ ...caps, values: Object.freeze(caps.values) }) }),
    eqr: Object.freeze(eqr.normal),
    maxIterations,
    gainTarget,
  });
  const sizesTable = SIZE_TABLES.v1;
  const tables = Object.freeze({
    caps: spec.tree.caps.values,
    sizes: sizesFor(sizesTable, Math.max(...spec.stacks)),
    allInShare: sizesTable.allInShare,
    sizesHash: sizesTableHash(sizesTable),
    eqr: eqr.table,
    eqrHash: eqr.table === null ? null : eqr.table.hash,
  });
  return { spec, tables };
}

/** Check that `tables` is the resolution of `spec` (same caps, same EQR content hash); throws PREFLOP_SPEC_INVALID. */
export function checkTables(spec, tables) {
  if (!isPlainObject(tables)) throw invalid('the resolved tables are missing');
  if (canonicalJson(tables.caps) !== canonicalJson(spec.tree.caps.values)) throw invalid('the resolved caps do not match the spec');
  if (tables.sizesHash !== sizesTableHash(SIZE_TABLES.v1)) throw invalid('the resolved sizes table does not match the spec');
  // the tree reads the band and the all-in share, not the table: they must be the ones this spec's stacks select
  if (canonicalJson(tables.sizes) !== canonicalJson(sizesFor(SIZE_TABLES.v1, Math.max(...spec.stacks)))
    || tables.allInShare !== SIZE_TABLES.v1.allInShare) throw invalid('the resolved sizes band does not match the spec');
  if (spec.eqr.id === 'none') {
    if (tables.eqr !== null) throw invalid('the spec has no EQR table');
  } else if (tables.eqr === null || tables.eqr.id !== spec.eqr.id || tables.eqr.hash !== spec.eqr.hash || tables.eqrHash !== spec.eqr.hash) {
    throw invalid('the resolved EQR table does not match the spec');
  }
}
