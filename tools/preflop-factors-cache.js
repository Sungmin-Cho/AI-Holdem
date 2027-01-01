// The factors of the preflop solver that a solve of four seats or more decomposed (training/preflop-solver/factors.js), kept in the
// user's solver cache folder (tools/solver-cache-dir.js), outside any store, for every later solve of the same tables that wants the
// same families: seconds of each solve's start (#614). The study service writes what the solver child says and gives it to the next
// child; the child reads and writes no file.
//
//   <dir>/preflop/factors/v1/<first two characters of the key>/<key>.bin
//   'PF5F', then as tools/solver-cache-files.js says; the content: the factors' numbers.
//
// The key says all the factors depend on (factorsKey), and so there is one content that is right for it: `sha256`, which the caller
// knows beforehand (FACTORS_PINS). Nothing else is written or read back, whoever said it or put it there.
import crypto from 'node:crypto';
import { contentFileOf, readContent, writeContent } from './solver-cache-files.js';

// The games of the lab want three kinds at most under one version of the rules (chips with and without side pots, prize money):
// six leaves room for those of an older version, 33 MB each at most.
export const FACTORS_CACHE = Object.freeze({ version: 1, maxFiles: 6, maxContentBytes: 64 * 1024 ** 2 });
const FACTORS = Object.freeze({ ...FACTORS_CACHE, root: `preflop/factors/v${FACTORS_CACHE.version}`, magic: 'PF5F' });

export const factorsFileOf = (key, options) => contentFileOf(FACTORS, key, options);
/** The bytes kept under that key, those of that SHA-256, or null. Never throws. */
export const readCachedFactors = (key, sha256, options) => readContent(FACTORS, key, (content, found) => (found === sha256 ? content : null), options);
/** Keeps the bytes under that key when they are those of that SHA-256: true when the file is in place. Never throws. */
export function writeCachedFactors(key, content, sha256, options) {
  if (!(content instanceof Uint8Array) || crypto.createHash('sha256').update(content).digest('hex') !== sha256) return false;
  return writeContent(FACTORS, key, content, options);
}
