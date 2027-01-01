// The precomputed library in one file (#577), to take to another computer: what an export writes and an import reads.
//
//   'P8LX', the version (u32 LE), how many items (u32 LE), then of each: its hash (32 bytes), the content's length (u32 LE), the
//   content (training/solver/library/item.js encodeItem); last the SHA-256 of all bytes before it.
//
// No name and no path is in it. The items go by their hashes, each larger than the one before: the same items make the same bytes, and
// none can be in it twice. A file is taken whole or not at all: everything about it is looked at before any of it is used, and its sizes
// before memory is taken for what they say. The SHA-256 tells a damaged file, not an honest one: numbers somebody made up look like others
// until they are solved again.
import crypto from 'node:crypto';
import { LIBRARY_LIMITS, decodeItem, encodeItem } from '../training/solver/library/item.js';

/** The most a file may hold: twice the whole library, were every one of its 1,621 items as large as the largest (40 KB). */
export const PACK_LIMITS = Object.freeze({ items: 10_000, bytes: 128 * 1024 ** 2 });
const MAGIC = 'P8LX';
const VERSION = 1;
const HEAD = 12;
const ENTRY = 36;
const TAIL = 32;
const HASH = /^[0-9a-f]{64}$/;

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest();
/** `item`: which one it is about, counted from 1; null for the file itself. `why`: size, form, sum, order, unknown, or content. */
const refused = (why, item = null) => Object.assign(new Error(`not a library file: ${why}`), { code: 'LIBRARY_FILE_INVALID', why, item });

/**
 * The bytes of a file that holds `items`, an iterable of [hash, content] (each is looked at and let go before the next is asked for), in the
 * one order there is. Throws what decodeItem throws of a content that is not its hash's, and what a reader of the file would (LIBRARY_FILE_INVALID).
 */
export function packItems(items) {
  const parts = [];
  for (const [hash, content] of items) {
    if (!HASH.test(hash)) throw refused('form');
    const bytes = encodeItem(content);
    decodeItem(bytes, hash);
    const entry = Buffer.alloc(ENTRY);
    entry.write(hash, 0, 'hex');
    entry.writeUInt32LE(bytes.length, 32);
    parts.push({ hash, entry, bytes });
  }
  parts.sort((a, b) => (a.hash < b.hash ? -1 : 1));
  const head = Buffer.alloc(HEAD);
  head.write(MAGIC, 0, 'latin1');
  head.writeUInt32LE(VERSION, 4);
  head.writeUInt32LE(parts.length, 8);
  const body = Buffer.concat([head, ...parts.flatMap(({ entry, bytes }) => [entry, bytes])]);
  const file = Buffer.concat([body, sha256(body)]);
  // None at all, one twice, or more than a file may hold: as it would be read.
  entriesOf(file);
  return file;
}

/** Where each item of a file is: [{ hash, from, to }]. Looks at every size and at the sum, and makes nothing of the contents. LIBRARY_FILE_INVALID. */
function entriesOf(bytes) {
  if (bytes.length > PACK_LIMITS.bytes || bytes.length < HEAD + TAIL) throw refused('size');
  if (bytes.toString('latin1', 0, 4) !== MAGIC || bytes.readUInt32LE(4) !== VERSION) throw refused('form');
  const count = bytes.readUInt32LE(8);
  const end = bytes.length - TAIL;
  // (So many at the most are listed. A smaller number that is not the file's own is met below, at the first item that is not there.)
  if (count === 0 || count > PACK_LIMITS.items) throw refused('size');
  if (!sha256(bytes.subarray(0, end)).equals(bytes.subarray(end))) throw refused('sum');
  const out = [];
  let at = HEAD;
  for (let item = 1; item <= count; item += 1) {
    if (at + ENTRY > end) throw refused('size', item);
    const hash = bytes.toString('hex', at, at + 32);
    const from = at + ENTRY;
    const length = bytes.readUInt32LE(at + 32);
    if (length > LIBRARY_LIMITS.contentBytes || from + length > end) throw refused('size', item);
    if (item > 1 && hash <= out[item - 2].hash) throw refused('order', item);
    at = from + length;
    out.push({ hash, from, to: at });
  }
  if (at !== end) throw refused('size');
  return out;
}

/**
 * What a file holds: { hashes, read(hash) }. Its form, sizes, order and sum are looked at now (LIBRARY_FILE_INVALID); a content only when it
 * is read, which gives null for one the file has not got or that is not whole.
 */
export function openPack(bytes) {
  const places = new Map(entriesOf(bytes).map(({ hash, from, to }) => [hash, { from, to }]));
  return {
    hashes: [...places.keys()],
    read(hash) {
      const place = places.get(hash);
      if (place === undefined) return null;
      try { return decodeItem(new Uint8Array(bytes.buffer, bytes.byteOffset + place.from, place.to - place.from), hash); } catch { return null; }
    },
  };
}
/**
 * Looks at all of a file before anything of it is taken, one item between two steps: returns what openPack gives, or throws LIBRARY_FILE_INVALID,
 * which says of which item. Each has to be one this library could have (`isKnown(hash)`), which is asked before anything is made of its
 * content, so that no tree is built but those of the library's own spots; and each has to be whole.
 */
export function* checking(bytes, { isKnown }) {
  const pack = openPack(bytes);
  const unknown = pack.hashes.findIndex((hash) => !isKnown(hash));
  if (unknown >= 0) throw refused('unknown', unknown + 1);
  for (const [k, hash] of pack.hashes.entries()) { if (pack.read(hash) === null) throw refused('content', k + 1); yield; }
  return pack;
}
/** What a generator returns, all its steps taken at once. */
export function atOnce(steps) { for (;;) { const { done, value } = steps.next(); if (done) return value; } }
/** The same at once. */
export const checkPack = (bytes, options) => atOnce(checking(bytes, options));
/** The name of a file by its bytes: two files of one name are the same file. */
export const packId = (bytes) => sha256(bytes).toString('hex');
