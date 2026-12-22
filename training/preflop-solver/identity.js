// Canonical JSON and SHA-256 for the preflop solver's versioned data and its spec hash (pure: no I/O).
import { createHash } from 'node:crypto';
import {
  ENCODING_VERSION, KERNEL_VERSION, LOWRANK_VERSION, RESULT_SCHEMA, TREE_VERSION,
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

/** SHA-256 of the given parts (strings as UTF-8, typed arrays as their bytes), in hex. */
export function sha256Hex(...parts) {
  const hash = createHash('sha256');
  for (const part of parts) {
    if (typeof part === 'string') hash.update(part, 'utf8');
    else if (ArrayBuffer.isView(part)) hash.update(new Uint8Array(part.buffer, part.byteOffset, part.byteLength));
    else throw new TypeError('sha256Hex takes strings and typed arrays');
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

/**
 * The spec hash (DESIGN §4.8): the result schema and encoding, the normal spec, the tree version and sizes table,
 * the model identity, and the solve options (exact mode, kernel version, decomposition version and terms). The
 * thread count is not in it: the bytes of a result do not depend on it.
 */
export function specHash(spec, tables, modelIdentity, { exact, rank }) {
  return sha256Hex(canonicalJson({
    result: RESULT_SCHEMA,
    encoding: ENCODING_VERSION,
    spec,
    tree: TREE_VERSION,
    sizes: tables.sizesHash,
    model: modelIdentity,
    options: { exact: exact === true, kernel: KERNEL_VERSION, lowrank: exact === true ? null : { version: LOWRANK_VERSION, rank } },
  }));
}
