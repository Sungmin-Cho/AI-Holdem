// The preflop result cache of the lab (#498 PR-B1, DESIGN §11.7): one file per spec hash in the user's solver cache
// folder (tools/solver-cache-dir.js), outside any store. The service writes a result once it is committed and reads it
// back when the same spec is asked for again; nothing else reads or writes here.
//
//   <dir>/preflop/v1/<first two characters of the hash>/<hash>.bin
//   'PF5C', version (u32 LE), the spec hash (32 bytes), the SHA-256 of the content (32 bytes), the content's length
//   (two u32 LE, low then high), the content: the result's bytes (training/preflop-solver/result.js encodeResult).
//
// How a file is read, written, replaced and removed is tools/solver-cache-files.js'. Beyond its checks a read is a hit only when the
// content is a result that decodes, and that passes the check a solve's result passes before it is kept (checkResult: that
// spec hash, the expected model identity — of the committed tables — and seats, the expected utility: an ICM result's prizes and
// clipping figures, none on a chip result's; blocks as long as its nodes and actions say, every number finite).
import { contentFileOf, readContent, writeContent } from './solver-cache-files.js';
import { decodeResult } from '../training/preflop-solver/result.js';
import { checkResult } from '../training/preflop-solver/lab-view.js';

export const PREFLOP_CACHE = Object.freeze({ version: 1, maxFiles: 24, maxContentBytes: 128 * 1024 ** 2 });
const RESULTS = Object.freeze({ ...PREFLOP_CACHE, root: `preflop/v${PREFLOP_CACHE.version}`, magic: 'PF5C' });

/** The file of a spec hash; throws PREFLOP_CACHE_HASH for anything that is not one. */
export function cacheFileOf(hash, options) {
  const file = contentFileOf(RESULTS, hash, options);
  if (file === null) throw Object.assign(new Error('a spec hash is 64 lowercase hex characters'), { code: 'PREFLOP_CACHE_HASH' });
  return file;
}

/**
 * The decoded result of that spec hash with the SHA-256 of its bytes, { result, sha256 }, or null (a miss), whatever the file system does. `expect`: { identity, seats, utility }, the model,
 * the table and the utility (undefined: chip EV) the hash was made for: the result must be that one
 * (training/preflop-solver/lab-view.js checkResult), as a solve's result must be before it is kept.
 */
export function readCachedSolve(hash, { expect, ...options } = {}) {
  return readContent(RESULTS, hash, (content, sha256) => {
    const result = decodeResult(content);
    return checkResult(result, { hash, ...expect }) ? { result, sha256 } : null;
  }, options);
}
/** That result alone, or null. */
export const readCachedResult = (hash, options) => readCachedSolve(hash, options)?.result ?? null;

/** Writes the bytes of a committed result under its spec hash: true when the file is in place (`seen` is then told their SHA-256), whatever the file system does. */
export const writeCachedResult = (hash, content, options) => writeContent(RESULTS, hash, content, options);
