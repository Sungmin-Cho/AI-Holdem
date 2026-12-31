// The factors of the preflop solver that a solve of four seats or more decomposed (training/preflop-solver/factors.js), kept in the
// user's solver cache folder (tools/solver-cache-dir.js), outside any store, for every later solve of the same tables that wants the
// same families: seconds of each solve's start (#614). The study service writes what the solver child says and gives it to the next
// child; the child reads and writes no file.
//
//   <dir>/preflop/factors/v1/<first two characters of the key>/<key>.bin
//   'PF5F', then as tools/solver-cache-files.js says; the content: the factors' numbers.
//
// The key says all the factors depend on (factorsKey). What is read back is what was written (its SHA-256); whether it is right for a
// solve is the child's to see, which looks before it uses any and decomposes them itself otherwise.
import { contentFileOf, readContent, writeContent } from './solver-cache-files.js';

// The games of the lab want three kinds at most under one version of the rules (chips with and without side pots, prize money):
// six leaves room for those of an older version, 33 MB each at most.
export const FACTORS_CACHE = Object.freeze({ version: 1, maxFiles: 6, maxContentBytes: 64 * 1024 ** 2 });
const FACTORS = Object.freeze({ ...FACTORS_CACHE, root: `preflop/factors/v${FACTORS_CACHE.version}`, magic: 'PF5F' });

export const factorsFileOf = (key, options) => contentFileOf(FACTORS, key, options);
/** The bytes kept under that key, `length` of them, or null. Never throws. */
export const readCachedFactors = (key, length, options) => readContent(FACTORS, key, (content) => (content.length === length ? content : null), options);
/** Keeps the bytes under that key: true when the file is in place. Never throws. */
export const writeCachedFactors = (key, content, options) => writeContent(FACTORS, key, content, options);
