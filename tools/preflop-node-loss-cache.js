// What each decision of a preflop result loses by itself (#626; training/preflop-solver/solver.js gatherLosses), kept in the user's
// solver cache folder (tools/solver-cache-dir.js), outside any store, beside the result it was made with: the result's own bytes do
// not hold it. The study service writes it once it has written the result, and reads it when it reads that result back.
//
//   <dir>/preflop/node-loss/v1/<first two characters of the spec hash>/<spec hash>.bin
//   'PF5L', then as tools/solver-cache-files.js says; the content: the SHA-256 of that result's bytes (32 bytes), then a double
//   (little endian) for each of its nodes, in its order.
//
// The numbers are of the result whose bytes they name and of no other: one read for other bytes, or with other numbers than a loss
// for each node, is none. A result without this file is whole.
import { contentFileOf, readContent, writeContent } from './solver-cache-files.js';
import { nodeLossesOk } from '../training/preflop-solver/lab-view.js';

// As many as there are results (tools/preflop-cache.js). The largest trees have some fifteen thousand nodes: 4 MiB is 32 times that.
export const NODE_LOSS_CACHE = Object.freeze({ version: 1, maxFiles: 24, maxContentBytes: 4 * 1024 ** 2 });
const NODE_LOSSES = Object.freeze({ ...NODE_LOSS_CACHE, root: `preflop/node-loss/v${NODE_LOSS_CACHE.version}`, magic: 'PF5L' });
const SHA_BYTES = 32;
const isSha = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

export const nodeLossFileOf = (hash, options) => contentFileOf(NODE_LOSSES, hash, options);

/** Keeps the losses of the result of that spec hash whose bytes have that SHA-256: true when the file is in place. Never throws. */
export function writeCachedNodeLosses(hash, losses, { resultSha256, ...options } = {}) {
  try {
    if (!isSha(resultSha256) || !nodeLossesOk(losses, losses?.length)) return false;
    const content = Buffer.alloc(SHA_BYTES + losses.length * 8);
    content.write(resultSha256, 0, 'hex');
    losses.forEach((loss, k) => content.writeDoubleLE(loss, SHA_BYTES + k * 8));
    return writeContent(NODE_LOSSES, hash, content, options);
  } catch { return false; /* (whatever it was: the result they go with is in place) */ }
}

/** The losses kept for the result of that spec hash whose bytes have that SHA-256, of `nodes` nodes, or null. Never throws. */
export function readCachedNodeLosses(hash, { resultSha256, nodes, ...options } = {}) {
  try {
    return readContent(NODE_LOSSES, hash, (bytes) => {
      const content = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (content.length !== SHA_BYTES + nodes * 8 || content.toString('hex', 0, SHA_BYTES) !== resultSha256) return null;
      const losses = Float64Array.from({ length: nodes }, (_, k) => content.readDoubleLE(SHA_BYTES + k * 8));
      return nodeLossesOk(losses, nodes) ? losses : null;
    }, options);
  } catch { return null; }
}
