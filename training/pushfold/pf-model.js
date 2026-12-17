// The "independent seats" model of #413 PR-B2c: what the push/fold solver needs to solve 4 to 9 seats exactly.
//
// Every seat's hand class is drawn on its own with the weight (combos / 1326) of the class: card removal between
// seats is ignored. A showdown of two or three seats reads its outcome from the existing all-in tables (card removal
// is inside the table's own cell), seats in the order of their numbers. The model is a plain object of numbers:
//   classes          number of hand classes (1..255)
//   weight           Float64Array(classes), the marginal of every seat; adds up to 1
//   pair             Float64Array(classes^2 * 3): per ordered class pair the probabilities [first wins, tie, second wins]
//   triple           null, or { probs: Float32Array(classes^3 * 13), scale: Float64Array(classes^3) }: per ordered class
//                    triple the weight of each of the 13 weak orderings (WEAK_ORDERINGS), each the entry over the row's
//                    largest entry rounded to Float32, and 1 / (their sum, added in Float64): a row is a probability
//                    row only after that normalisation
//   maxIn            the most seats a showdown may have: 2 (pair only) or 3
//   stdErrBound      the table's standard error bound of any share of a pot (0 for exact tables)
// A class tuple that cannot be dealt (an all-zero row, or `possible: false` in a table) is a chop: every seat ties.
import { HAND_CLASSES, combosOfClass } from '../../shared/poker-eval.js';
import { PushFoldError } from './pf-game.js';

const refuse = (message) => new PushFoldError('PF_SPEC_INVALID', message);
const ORDERINGS = 13;
const OWNED = Symbol('owned triple buffer'); // only the builder of this module holds it
const MAX_CLASSES = 255;

// Every row is divided by its largest entry before it is summed or rounded, so a huge or a tiny scale of the input can
// neither overflow a sum nor round a whole row to zero: only the shape of a row counts. An all-zero row is a chop.
function maxOf(raw, from, count, what) {
  let top = 0;
  for (let i = from; i < from + count; i += 1) { // by index: a hole is not a number
    const x = raw[i];
    if (!(typeof x === 'number' && x >= 0 && Number.isFinite(x))) throw refuse(`${what} has the entry ${x}`);
    if (x > top) top = x;
  }
  return top;
}

function marginalOf(raw, classes) {
  if (!(Array.isArray(raw) || ArrayBuffer.isView(raw)) || raw.length !== classes) throw refuse(`the weights are ${classes} numbers`);
  const top = maxOf(raw, 0, classes, 'the weights');
  if (!(top > 0)) throw refuse('the weights add up to nothing');
  const w = new Float64Array(classes);
  let total = 0;
  for (let c = 0; c < classes; c += 1) { w[c] = raw[c] / top; total += w[c]; }
  for (let c = 0; c < classes; c += 1) w[c] /= total;
  // a class that is dealt (weight above 0) and whose share is lost to rounding would be a class that is silently not dealt
  for (let c = 0; c < classes; c += 1) {
    if (raw[c] > 0 && !(w[c] > 0)) throw refuse(`the weight of class ${c} (${raw[c]}) is below what the largest weight (${top}) can be told apart from: it would be dealt with a probability that is not a number`);
  }
  // `given` is the input as it was, a copy: an opening range is conditioned on the classes it holds, and such a
  // subset may be tiny next to the whole, so its ratios are read from the numbers that were given, not from `w`.
  return { w, given: Float64Array.from(raw) };
}

function pairOf(raw, classes) {
  const cells = classes * classes;
  if (!(Array.isArray(raw) || ArrayBuffer.isView(raw)) || raw.length !== cells * 3) throw refuse(`the pair table needs ${cells * 3} numbers`);
  const out = new Float64Array(cells * 3);
  for (let cell = 0; cell < cells; cell += 1) {
    const top = maxOf(raw, cell * 3, 3, `the pair cell ${cell}`);
    if (top === 0) { out[cell * 3 + 1] = 1; continue; } // cannot be dealt: a chop
    let total = 0;
    for (let o = 0; o < 3; o += 1) { out[cell * 3 + o] = raw[cell * 3 + o] / top; total += out[cell * 3 + o]; }
    for (let o = 0; o < 3; o += 1) out[cell * 3 + o] /= total;
  }
  return out;
}

// `owned`: `raw` is a Float32Array that nobody else holds (the builder's own), read and rescaled in place.
function tripleOf(raw, classes, owned = false) {
  const cells = classes ** 3;
  if (!(Array.isArray(raw) || ArrayBuffer.isView(raw)) || raw.length !== cells * ORDERINGS) throw refuse(`the triple table needs ${cells * ORDERINGS} numbers`);
  const probs = owned ? raw : new Float32Array(cells * ORDERINGS);
  const scale = new Float64Array(cells);
  for (let cell = 0; cell < cells; cell += 1) {
    const from = cell * ORDERINGS;
    const top = maxOf(raw, from, ORDERINGS, `the triple cell ${cell}`);
    if (top === 0) { probs[from] = 1; scale[cell] = 1; continue; } // cannot be dealt: everybody ties
    let total = 0;
    for (let o = 0; o < ORDERINGS; o += 1) {
      const stored = Math.fround(raw[from + o] / top); // the weight: the row's shape in [0, 1], rounded to Float32
      probs[from + o] = stored;
      total += stored;
    }
    scale[cell] = 1 / total; // the largest entry is 1, so the total is at least 1
  }
  return { probs, scale };
}

// The numbers behind a model live here, out of the caller's reach: a model object only says what it is. What leaves
// this module is always a copy, so nobody can change a model that a solver is using, and a solver owns what it reads.
const INTERNALS = new WeakMap();

/**
 * A copy of the numbers of a model made by this module:
 * `{ weight, given, pair, triple: { probs, scale } | null }` (`weight` the normalised marginal, `given` the weights as
 * they were given). `withTriple: false` leaves the (large) three-seat matrix out.
 */
export function modelSnapshot(model, withTriple = true) {
  const inside = INTERNALS.get(model);
  if (inside === undefined) throw refuse('a model from independentModel or buildIndependentModel is required');
  return {
    weight: inside.weight.slice(),
    given: inside.given.slice(),
    pair: inside.pair.slice(),
    triple: inside.triple === null || !withTriple ? null : { probs: inside.triple.probs.slice(), scale: inside.triple.scale.slice() },
  };
}

/**
 * A model from numbers (see the top of the file). The weights and every table row are normalised here, so what the
 * solver contracts is a probability distribution up to the rounding of Float64 division, and every number it
 * reads was checked to be a finite non-negative number. The returned model is frozen and holds no buffer a caller can
 * reach: `inspect()` hands out copies.
 */
// Which files the numbers come from, when the caller says: `{ pair: { file, sha256 }, triple?: { file, sha256 } }`. A result
// repeats the entries of the tables its game reads, so that it shows which tables it is exact in (another table, another result).
function identityOf(tables, hasTriple) {
  if (tables === null || tables === undefined) return null;
  if (typeof tables !== 'object' || Array.isArray(tables)) throw refuse('tables is an object with the pair (and the triple) table');
  for (const key of Object.keys(tables)) if (key !== 'pair' && key !== 'triple') throw refuse(`tables has the unknown key ${key}`);
  const one = (entry, what) => {
    if (entry === null || typeof entry !== 'object' || typeof entry.file !== 'string' || entry.file.length < 1 || entry.file.length > 120
      || typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) throw refuse(`${what} needs a file name and a hex SHA-256`);
    return Object.freeze({ file: entry.file, sha256: entry.sha256 });
  };
  if (tables.pair === undefined) throw refuse('tables needs the pair table');
  const out = { pair: one(tables.pair, 'the pair table') };
  if (tables.triple !== undefined) {
    if (!hasTriple) throw refuse('tables names a triple table the model does not have');
    out.triple = one(tables.triple, 'the triple table');
  } else if (hasTriple) throw refuse('the model has a triple table that tables does not name');
  return Object.freeze(out);
}

export function independentModel({
  classes, weight, pair, triple = null, stdErrBound = 0, tables = null,
}, owned = false) {
  if (!Number.isInteger(classes) || classes < 1 || classes > MAX_CLASSES) throw refuse(`classes is a whole number from 1 to ${MAX_CLASSES}`);
  if (!(typeof stdErrBound === 'number' && stdErrBound >= 0 && Number.isFinite(stdErrBound))) throw refuse('stdErrBound is a number of at least 0');
  const marginal = marginalOf(weight, classes);
  const identity = identityOf(tables, triple !== null && triple !== undefined);
  const inside = {
    weight: marginal.w,
    given: marginal.given,
    pair: pairOf(pair, classes),
    triple: triple === null || triple === undefined ? null : tripleOf(triple, classes, owned === OWNED),
  };
  const model = Object.freeze({
    classes,
    maxIn: inside.triple === null ? 2 : 3,
    stdErrBound,
    tables: identity,
    /** Copies of the numbers the model holds: `{ weight, given, pair, triple: { probs, scale } | null }`. */
    inspect: () => modelSnapshot(model),
  });
  INTERNALS.set(model, Object.freeze(inside));
  return model;
}

/**
 * The model of the 169 hand classes from the all-in tables: `pairTable` is what `openAllin2` returned, `tripleTable`
 * (optional) what `openAllin3` returned. Building the 3-seat matrix reads 4.8 million cells of the table.
 */
export function buildIndependentModel({ pairTable, tripleTable = null, tables = null }) {
  const classes = HAND_CLASSES.length;
  if (pairTable === null || typeof pairTable !== 'object' || typeof pairTable.lookup !== 'function') throw refuse('a pair table is required');
  const weight = HAND_CLASSES.map((name) => combosOfClass(name).length);
  const pair = new Float64Array(classes * classes * 3);
  for (let a = 0; a < classes; a += 1) {
    for (let b = 0; b < classes; b += 1) {
      const cell = pairTable.lookup(a, b);
      const at = (a * classes + b) * 3;
      if (cell.combos === 0) { pair[at + 1] = 1; continue; }
      pair[at] = cell.win / cell.total;
      pair[at + 1] = cell.tie / cell.total;
      pair[at + 2] = cell.lose / cell.total;
    }
  }
  let triple = null;
  let stdErrBound = 0;
  if (tripleTable !== null) {
    if (typeof tripleTable !== 'object' || typeof tripleTable.lookup !== 'function') throw refuse('the triple table needs a lookup');
    triple = new Float32Array(classes ** 3 * ORDERINGS);
    for (let a = 0; a < classes; a += 1) {
      for (let b = 0; b < classes; b += 1) {
        for (let c = 0; c < classes; c += 1) {
          const cell = tripleTable.lookup(a, b, c);
          const at = ((a * classes + b) * classes + c) * ORDERINGS;
          if (!cell.possible) continue; // an all-zero row is a chop
          let top = 0;
          for (let o = 0; o < ORDERINGS; o += 1) if (cell.prob[o] > top) top = cell.prob[o];
          if (!(top > 0)) continue;
          // the row's shape is taken from the numbers the reader gave, before the first rounding to Float32
          for (let o = 0; o < ORDERINGS; o += 1) triple[at + o] = cell.prob[o] / top;
        }
      }
    }
    stdErrBound = 0.5 / Math.sqrt(tripleTable.samples);
  }
  return independentModel({
    classes, weight, pair, triple, stdErrBound, tables,
  }, OWNED);
}
