// Byte formats of the all-in equity tables (#413): the two release files, the
// shards a build is made of, and the cell and ordering numbering both use.
// Every multi-byte integer is little-endian. No I/O.
import { createHash } from 'node:crypto';

export const CLASS_COUNT = 169;
export const PAIR_CELLS = (CLASS_COUNT * (CLASS_COUNT + 1)) / 2; // unordered pairs
export const TRIPLE_CELLS = (CLASS_COUNT * (CLASS_COUNT + 1) * (CLASS_COUNT + 2)) / 6; // unordered triples
export const ORDERINGS = 13;
export const STORED_ORDERINGS = ORDERINGS - 1; // the last count is samples minus the others
export const CANONICAL_BOARDS = 134459; // five-card boards up to a change of suit names
export const BOARDS_PER_MATCHUP = 1712304; // C(48, 5)

// What a release build is made with. A shard made with anything else is stale.
export const RELEASE = Object.freeze({
  formatVersion: 1,
  shardFormat: 1,
  enumerationVersion: 1,
  generatorVersion: 1,
  samples: 10000, // Monte Carlo deals per three-way cell
  baseSeed: 1,
  seBoundMicro: 5000, // 0.5 percentage points: the bound on the standard error of a pot share
});

export const HEADER_BYTES = 32;
const DIGEST_BYTES = 32;
const TABLES = Object.freeze({
  2: Object.freeze({ magic: 'AIQ2', recordBytes: 8, cells: PAIR_CELLS, units: CANONICAL_BOARDS, samples: BOARDS_PER_MATCHUP, baseSeed: 0, seBoundMicro: 0 }),
  3: Object.freeze({ magic: 'AIQ3', recordBytes: STORED_ORDERINGS * 2, cells: TRIPLE_CELLS, units: TRIPLE_CELLS, samples: RELEASE.samples, baseSeed: RELEASE.baseSeed, seBoundMicro: RELEASE.seBoundMicro }),
});

export function tableSpec(table) {
  const spec = TABLES[table];
  if (!spec) throw new TypeError(`unknown table ${table}`);
  return spec;
}

// The weak orderings of three hands as ranks (0 is best), in lexicographic order.
export const WEAK_ORDERINGS = Object.freeze([
  [0, 0, 0], [0, 0, 1], [0, 1, 0], [0, 1, 1], [0, 1, 2], [0, 2, 1], [1, 0, 0],
  [1, 0, 1], [1, 0, 2], [1, 1, 0], [1, 2, 0], [2, 0, 1], [2, 1, 0],
].map(Object.freeze));

// Indexed by the three pairwise comparisons (first against second, first
// against third, second against third), each 0 worse, 1 equal, 2 better.
const ORDERING_OF = (() => {
  const out = new Int8Array(27).fill(-1);
  const compare = (a, b) => (a > b ? 2 : a === b ? 1 : 0);
  WEAK_ORDERINGS.forEach((ranks, index) => {
    const [a, b, c] = ranks.map((rank) => -rank);
    out[compare(a, b) * 9 + compare(a, c) * 3 + compare(b, c)] = index;
  });
  return out;
})();

/** The ordering number for three hand scores (higher is better). */
export function orderingIndex(a, b, c) {
  return ORDERING_OF[(a > b ? 18 : a === b ? 9 : 0) + (a > c ? 6 : a === c ? 3 : 0) + (b > c ? 2 : b === c ? 1 : 0)];
}

/** Cell of the class pair i <= j. */
export function pairIndex(i, j) {
  return i * CLASS_COUNT - (i * (i - 1)) / 2 + (j - i);
}

const chooseThree = (n) => (n * (n - 1) * (n - 2)) / 6;

/** Cell of the class triple i <= j <= k. */
export function tripleIndex(i, j, k) {
  const before = chooseThree(CLASS_COUNT + 2) - chooseThree(CLASS_COUNT + 2 - i);
  const rest = CLASS_COUNT - i;
  const b = j - i;
  return before + b * rest - (b * (b - 1)) / 2 + (k - j);
}

export function tripleAt(index) {
  let i = 0;
  while (i + 1 < CLASS_COUNT && tripleIndex(i + 1, i + 1, i + 1) <= index) i += 1;
  let j = i;
  while (j + 1 < CLASS_COUNT && tripleIndex(i, j + 1, j + 1) <= index) j += 1;
  return [i, j, j + (index - tripleIndex(i, j, j))];
}

const writeMagic = (bytes, text) => { for (let n = 0; n < 4; n += 1) bytes[n] = text.charCodeAt(n); };
const readMagic = (bytes) => String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
const viewOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** An empty release file of one table: header written, records zero. */
function emptyFile(table) {
  const spec = tableSpec(table);
  const bytes = new Uint8Array(HEADER_BYTES + spec.cells * spec.recordBytes);
  const view = viewOf(bytes);
  writeMagic(bytes, spec.magic);
  view.setUint16(4, RELEASE.formatVersion, true);
  view.setUint16(6, spec.recordBytes, true);
  view.setUint32(8, spec.cells, true);
  view.setUint32(12, spec.samples, true);
  view.setUint32(16, spec.baseSeed, true);
  view.setUint32(20, spec.seBoundMicro, true);
  return bytes;
}

/** The records of a release file, after checking its length and header. */
export function recordsOf(bytes, table) {
  const spec = tableSpec(table);
  const expected = emptyFile(table).subarray(0, HEADER_BYTES);
  if (bytes.length !== HEADER_BYTES + spec.cells * spec.recordBytes) throw new Error(`table ${table}: wrong length ${bytes.length}`);
  for (let n = 0; n < HEADER_BYTES; n += 1) {
    if (bytes[n] !== expected[n]) throw new Error(`table ${table}: wrong header at byte ${n}`);
  }
  return viewOf(bytes.subarray(HEADER_BYTES));
}

/** Release bytes of the two-way table from win and tie counts in pair order. */
export function encodeAllin2(wins, ties) {
  const bytes = emptyFile(2);
  const view = viewOf(bytes);
  for (let cell = 0; cell < PAIR_CELLS; cell += 1) {
    view.setUint32(HEADER_BYTES + cell * 8, wins[cell], true);
    view.setUint32(HEADER_BYTES + cell * 8 + 4, ties[cell], true);
  }
  return bytes;
}

/** Release bytes of the three-way table from 13 counts per cell. */
export function encodeAllin3(counts, { samples }) {
  if (samples !== RELEASE.samples) throw new Error(`the file holds the release sample count ${RELEASE.samples}, not ${samples}`);
  if (counts.length !== TRIPLE_CELLS * ORDERINGS) throw new Error(`expected ${TRIPLE_CELLS * ORDERINGS} counts, got ${counts.length}`);
  for (let cell = 0; cell < TRIPLE_CELLS; cell += 1) {
    let sum = 0;
    for (let o = 0; o < ORDERINGS; o += 1) {
      const count = counts[cell * ORDERINGS + o];
      if (!Number.isInteger(count) || count < 0) throw new Error(`cell ${cell} has the count ${count}`);
      sum += count;
    }
    if (sum !== 0 && sum !== samples) throw new Error(`cell ${cell} counts ${sum} deals, not ${samples}`);
  }
  const bytes = emptyFile(3);
  bytes.set(packCounts(counts), HEADER_BYTES);
  return bytes;
}

/** The stored (u16) form of 13-per-cell counts, the last ordering left out. */
export function packCounts(counts) {
  const cells = counts.length / ORDERINGS;
  const bytes = new Uint8Array(cells * STORED_ORDERINGS * 2);
  const view = viewOf(bytes);
  for (let cell = 0; cell < cells; cell += 1) {
    for (let o = 0; o < STORED_ORDERINGS; o += 1) {
      const count = counts[cell * ORDERINGS + o];
      if (!Number.isInteger(count) || count < 0 || count > 0xffff) throw new Error(`count ${count} does not fit u16`);
      view.setUint16((cell * STORED_ORDERINGS + o) * 2, count, true);
    }
  }
  return bytes;
}

/** Half-open range of part k (from 1) of n over `total` units. */
export function partRange(total, k, n) {
  if (!Number.isInteger(n) || !Number.isInteger(k) || n < 1 || k < 1 || k > n) throw new TypeError(`no part ${k}/${n}`);
  if (n > total) throw new TypeError(`cannot split ${total} units into ${n} parts`);
  return [Math.floor((total * (k - 1)) / n), Math.floor((total * k) / n)];
}

// Bytes one shard holds: two-way parts are partial sums over all cells, three-way parts are whole cells.
function payloadBytes(table, start, end) {
  const spec = tableSpec(table);
  return table === 2 ? spec.cells * spec.recordBytes : (end - start) * spec.recordBytes;
}

/**
 * One part of a build: a header naming the release settings and the range
 * [start, end) (canonical board numbers for table 2, cell numbers for table
 * 3), the payload, and the SHA-256 of both.
 */
export function encodeShard({
  table, start, end, payload,
  shardFormat = RELEASE.shardFormat,
  enumerationVersion = RELEASE.enumerationVersion,
  generatorVersion = RELEASE.generatorVersion,
  samples = tableSpec(table).samples,
  baseSeed = tableSpec(table).baseSeed,
}) {
  const bytes = new Uint8Array(HEADER_BYTES + payload.length + DIGEST_BYTES);
  const view = viewOf(bytes);
  writeMagic(bytes, 'AIQS');
  view.setUint16(4, shardFormat, true);
  view.setUint16(6, table, true);
  view.setUint32(8, enumerationVersion, true);
  view.setUint32(12, generatorVersion, true);
  view.setUint32(16, samples, true);
  view.setUint32(20, baseSeed, true);
  view.setUint32(24, start, true);
  view.setUint32(28, end, true);
  bytes.set(payload, HEADER_BYTES);
  bytes.set(createHash('sha256').update(bytes.subarray(0, HEADER_BYTES + payload.length)).digest(), HEADER_BYTES + payload.length);
  return bytes;
}

/** Reads a shard, refusing a damaged one. */
export function decodeShard(bytes) {
  if (bytes.length < HEADER_BYTES + DIGEST_BYTES || readMagic(bytes) !== 'AIQS') throw new Error('shard: short or not a shard');
  const body = bytes.subarray(0, bytes.length - DIGEST_BYTES);
  const digest = createHash('sha256').update(body).digest();
  if (digest.some((byte, n) => byte !== bytes[body.length + n])) throw new Error('shard: checksum mismatch');
  const view = viewOf(bytes);
  const shardFormat = view.getUint16(4, true);
  if (shardFormat !== RELEASE.shardFormat) throw new Error(`shard: unknown shard format ${shardFormat}`);
  return {
    shardFormat,
    table: view.getUint16(6, true),
    enumerationVersion: view.getUint32(8, true),
    generatorVersion: view.getUint32(12, true),
    samples: view.getUint32(16, true),
    baseSeed: view.getUint32(20, true),
    start: view.getUint32(24, true),
    end: view.getUint32(28, true),
    payload: body.subarray(HEADER_BYTES),
  };
}

/** A decoded shard of the requested release range, or an error saying why it is not. */
export function checkShard(bytes, { table, start, end }) {
  const shard = decodeShard(bytes);
  const spec = tableSpec(table);
  const want = {
    table,
    enumerationVersion: RELEASE.enumerationVersion,
    generatorVersion: RELEASE.generatorVersion,
    samples: spec.samples,
    baseSeed: spec.baseSeed,
  };
  for (const [name, value] of Object.entries(want)) {
    if (shard[name] !== value) throw new Error(`shard: ${name} ${shard[name]} is not the release settings value ${value}`);
  }
  if (shard.start !== start || shard.end !== end) throw new Error(`shard: range ${shard.start}-${shard.end} does not cover ${start}-${end}`);
  if (shard.payload.length !== payloadBytes(table, start, end)) throw new Error(`shard: payload length ${shard.payload.length}`);
  return shard;
}

/**
 * The release file from the `parts` shards of one split, in any order. Every
 * range must be present exactly once, with the release settings.
 */
export function mergeShards(shards, { table, parts }) {
  const spec = tableSpec(table);
  if (!Number.isInteger(parts) || parts < 1) throw new TypeError(`merge: ${parts} parts is not a split`);
  if (shards.length !== parts) throw new Error(`merge: ${shards.length} shards do not cover ${parts} parts`);
  const byStart = new Map(shards.map((bytes) => [decodeShard(bytes).start, bytes]));
  const ordered = [];
  for (let k = 1; k <= parts; k += 1) {
    const [start, end] = partRange(spec.units, k, parts);
    const bytes = byStart.get(start);
    if (!bytes) throw new Error(`merge: the shards do not cover ${start}-${end}`);
    ordered.push(checkShard(bytes, { table, start, end }));
  }
  const file = emptyFile(table);
  if (table === 3) {
    for (const shard of ordered) file.set(shard.payload, HEADER_BYTES + shard.start * spec.recordBytes);
    return file;
  }
  const totals = new Float64Array(PAIR_CELLS * 2);
  for (const shard of ordered) {
    const view = viewOf(shard.payload);
    for (let n = 0; n < totals.length; n += 1) totals[n] += view.getUint32(n * 4, true);
  }
  const view = viewOf(file);
  for (let n = 0; n < totals.length; n += 1) view.setUint32(HEADER_BYTES + n * 4, totals[n], true);
  return file;
}
