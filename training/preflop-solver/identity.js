// Canonical JSON and SHA-256 for the preflop solver's versioned data and its spec hash (pure: no I/O).
import { createHash } from 'node:crypto';
import {
  ENCODING_VERSION, KERNEL_VERSION, LOWRANK_ICM_VERSION, LOWRANK_VERSION, RESULT_SCHEMA, TREE_VERSION,
} from './versions.js';

/** JSON with object keys sorted at every depth; arrays keep their order. Only plain data (no undefined, no NaN). */
export function canonicalJson(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonical JSON takes finite numbers only');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  throw new TypeError(`canonical JSON cannot hold a ${typeof value}`);
}

// the values a streamed part converts at a time (the only buffer it makes: HASH_CHUNK_BYTES)
const CHUNK = 8192;
export const HASH_CHUNK_BYTES = CHUNK * 8;
const STREAMED = Symbol('float64 values, hashed as little-endian bytes in chunks');

/**
 * A part of sha256Hex: the little-endian Float64 bytes of `values` (the bytes float64Le gives), converted a chunk at a
 * time, so a large array is hashed without a second copy of it.
 */
export const float64LeStream = (values) => ({ [STREAMED]: values });

/** SHA-256 of the given parts (strings as UTF-8, typed arrays as their bytes, float64LeStream parts), in hex. */
export function sha256Hex(...parts) {
  const hash = createHash('sha256');
  let chunk = null;
  for (const part of parts) {
    if (typeof part === 'string') hash.update(part, 'utf8');
    else if (ArrayBuffer.isView(part)) hash.update(new Uint8Array(part.buffer, part.byteOffset, part.byteLength));
    else if (part !== null && typeof part === 'object' && STREAMED in part) {
      const values = part[STREAMED];
      chunk ??= new DataView(new ArrayBuffer(HASH_CHUNK_BYTES));
      for (let from = 0; from < values.length; from += CHUNK) {
        const to = Math.min(values.length, from + CHUNK);
        for (let i = from; i < to; i += 1) chunk.setFloat64((i - from) * 8, values[i], true);
        hash.update(new Uint8Array(chunk.buffer, 0, (to - from) * 8));
      }
    } else throw new TypeError('sha256Hex takes strings, typed arrays and float64LeStream parts');
  }
  return hash.digest('hex');
}

/** Little-endian Float64 bytes of `values` (the byte order of every hashed number block, whatever the machine). */
export function float64Le(values) {
  const out = new Uint8Array(values.length * 8);
  const view = new DataView(out.buffer);
  for (let i = 0; i < values.length; i += 1) view.setFloat64(i * 8, values[i], true);
  return out;
}

const lowrankOption = (spec, rank) => (spec.utility.kind === 'icm'
  ? { version: LOWRANK_VERSION, rank, icm: LOWRANK_ICM_VERSION }
  : { version: LOWRANK_VERSION, rank });

/**
 * The spec hash (DESIGN §4.8): the result schema and encoding, the normal spec, the tree version and sizes table,
 * the model identity, and the solve options (exact mode, kernel version, decomposition version and terms). The
 * thread count is not in it: the bytes of a result do not depend on it. An ICM spec's decomposition names the version
 * of its families as well (LOWRANK_ICM_VERSION, #498 PR-B2b); a chip spec's options are those of before.
 */
export function specHash(spec, tables, modelIdentity, { exact, rank }) {
  return sha256Hex(canonicalJson({
    result: RESULT_SCHEMA,
    encoding: ENCODING_VERSION,
    spec,
    tree: TREE_VERSION,
    sizes: tables.sizesHash,
    model: modelIdentity,
    options: { exact: exact === true, kernel: KERNEL_VERSION, lowrank: exact === true ? null : lowrankOption(spec, rank) },
  }));
}
