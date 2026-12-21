// What the files of the solver kernel share (pure): the kinds of a template's nodes, thrown values made into errors
// with a code, and values of unknown origin read so that what was checked is what is used.
//
// What a solve promises (the numbers of cfr.js bit for bit, or a refusal with a SOLVER_ code; every worker ended and
// every request answered) it promises for what the modules of this repository hand it:
//   spot     what prepareKernelSpot (kernel-tree.js) returned, or a structured clone of it
//   signal   the platform's AbortSignal, with no property of its own
//   tree     one that createSolver (cfr.js) holds, its nodes plain objects: no proxy, no accessor
//   worker   a Worker of node:worker_threads, or one that, like it, does not touch the memory of a message it has sent
//   others   (utility tables, numbers, options) plain values
// Anything else may be refused, and much of it is, but that is not promised: a proxy whose traps run code, a signal
// with a constructor or an internal symbol of its own, a description written by hand, a worker that takes back a buffer
// it has sent.
export const NODE = Object.freeze({ DECISION: 0, FOLD: 1, SHOWDOWN: 2, EXIT: 3 });

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// ------------------------------------------------------------ thrown values
// Anything can be thrown, and converting it to text can throw as well (a symbol, an object without toString, a
// proxy): only a string is ever put into a message, so describing a failure never replaces it.
export const SOLVER_CODE = /^SOLVER_[A-Z_]+$/;

/** Text of a thrown value: a string as it is, an object's string message, otherwise a fixed text. Never throws. */
export function textOf(thrown) {
  try {
    if (typeof thrown === 'string') return thrown;
    const message = thrown?.message;
    if (typeof message === 'string') return message;
  } catch { /* a getter or a proxy trap that throws */ }
  return '(no message)';
}

/**
 * `thrown` as a new error with a SOLVER_ code and a string message: the code of an Error that has one, otherwise
 * SOLVER_TOO_LARGE for a RangeError (an allocation that failed) and SOLVER_INTERNAL for the rest. Always a new one:
 * what was thrown may be a proxy that looks like an error of ours and throws when it is read later.
 */
export function asCoded(thrown) {
  let code = 'SOLVER_INTERNAL';
  try {
    if (thrown instanceof RangeError) code = 'SOLVER_TOO_LARGE';
    // Its own data property: an accessor is not run, and what only converts to a code is none.
    const own = thrown instanceof Error ? Object.getOwnPropertyDescriptor(thrown, 'code')?.value : null;
    if (typeof own === 'string' && SOLVER_CODE.test(own)) code = own;
  } catch { /* a proxy whose traps throw */ }
  return coded(code, textOf(thrown));
}

// ------------------------------------------------------------ typed arrays
// Read through the intrinsic accessors: an object can take a typed array's prototype or own a `length` or `buffer`
// of its own, and a SharedArrayBuffer can be given ArrayBuffer's prototype; the internal slots cannot be changed.
const TYPED = Object.getPrototypeOf(Float32Array.prototype);
const TYPES = { Int8Array, Uint8Array, Int32Array, Float32Array, Float64Array };
// The public members of a typed array (accessors, methods, the iterator): an own property of one of these names
// would answer in its place to whoever reads the array through its interface (cfr.js reads `length`).
const MEMBERS = [...new Set([...Reflect.ownKeys(TYPED), ...Reflect.ownKeys(Float32Array.prototype), ...Reflect.ownKeys(Float64Array.prototype)])];
const accessor = (object, key) => Object.getOwnPropertyDescriptor(object, key)?.get ?? null;
const typedName = accessor(TYPED, Symbol.toStringTag);
const typedLength = accessor(TYPED, 'length');
const typedBuffer = accessor(TYPED, 'buffer');
const plainByteLength = accessor(ArrayBuffer.prototype, 'byteLength');
const plainResizable = accessor(ArrayBuffer.prototype, 'resizable');

/**
 * `x` if it is a typed array of type `name` (one of TYPES) on an ordinary ArrayBuffer of fixed length, with the type's
 * own prototype and no property in place of a member: { length, buffer } from its internal slots, which is then also what
 * its interface says. Otherwise null: a SharedArrayBuffer can share its bytes with
 * another buffer object (a structured clone of it), which no identity check sees, and a resizable one can change the
 * array's length after it was checked. An array whose buffer was transferred elsewhere has no cells to hold.
 */
export function plainTyped(x, name) {
  if (typedName.call(x) !== name) return null;
  if (Object.getPrototypeOf(x) !== TYPES[name].prototype) return null;
  for (const member of MEMBERS) if (Object.hasOwn(x, member)) return null;
  const buffer = typedBuffer.call(x);
  try { plainByteLength.call(buffer); } catch { return null; } // shared
  if (plainResizable.call(buffer)) return null;
  try { new Uint8Array(buffer, 0, 0); } catch { return null; } // detached (Node 20 has no accessor for it)
  return { length: typedLength.call(x), buffer };
}

/**
 * plainTyped's answer for `x` if it also has `length` cells and they are the whole of its buffer (a buffer of exactly
 * their bytes: so they start at its first); otherwise null. What a worker answers is kept as it came: a small view of a
 * large buffer would keep the large buffer, which no count of the answers sees.
 */
export function wholeTyped(x, name, length) {
  const typed = plainTyped(x, name);
  if (typed === null || typed.length !== length || plainByteLength.call(typed.buffer) !== length * TYPES[name].BYTES_PER_ELEMENT) return null;
  return typed;
}

/** The cells a typed array has now, from its internal slots: 0 once its buffer was transferred elsewhere. */
export const typedLengthOf = (x) => typedLength.call(x);

/** Whether `x` is an object. A function that carries the right fields is none. */
export const isObject = (x) => typeof x === 'object' && x !== null;

/**
 * The entries of `list` in a new array, or null unless it is an array of exactly `length`. The length and every entry
 * are read once, by index (a list with a hole keeps its length), and all of them before the caller checks any: an
 * accessor runs code, which could change an entry that was already checked.
 */
export function listOf(list, length) {
  if (!Array.isArray(list) || list.length !== length) return null;
  return Array.from({ length }, (_, k) => list[k]);
}
