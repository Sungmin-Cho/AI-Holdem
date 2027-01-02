// The precomputed library in one file (#577): the same items are the same bytes, and a file is taken whole or not at all.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { labChart } from '../tools/drill-cli.js';
import { PACK_LIMITS, checkPack, checking, openPack, packId, packItems } from '../tools/library-pack.js';
import { BUNDLES, bundleItems, bundleOf } from '../training/solver/library/grid.js';
import { LIBRARY_LIMITS, encodeItem } from '../training/solver/library/item.js';
import { madeUpItem, packFile as file } from './helpers/library-item.mjs';

const ITEMS = bundleItems(bundleOf('icm-20'), labChart).slice(0, 4).map((item, k) => [item.hash, madeUpItem(item, { seed: k + 1 })]).sort(([a], [b]) => (a < b ? -1 : 1));
const GOOD = packItems(ITEMS);
const KNOWN = new Set(ITEMS.map(([hash]) => hash));
const check = (bytes, options = {}) => checkPack(bytes, { isKnown: (hash) => KNOWN.has(hash), ...options }).hashes.length;
/** What a file holds, all of it looked at. */
function unpack(bytes) { check(bytes); const { hashes, read } = openPack(bytes); return hashes.map((hash) => [hash, read(hash)]); }
const sum = (bytes) => crypto.createHash('sha256').update(bytes).digest();
const invalid = (why, item = null) => ({ code: 'LIBRARY_FILE_INVALID', why, item });
const entries = () => ITEMS.map(([hash, content]) => [hash, Buffer.from(encodeItem(content))]);

test('what is written is read back, and the same items are the same bytes in whatever order they come', () => {
  assert.equal(check(GOOD), ITEMS.length);
  assert.deepEqual(unpack(GOOD), ITEMS);
  assert.deepEqual(packItems([...ITEMS].reverse()), GOOD);
  assert.deepEqual(packItems(new Map(ITEMS)), GOOD);
  assert.deepEqual(file(entries()), GOOD, 'the form is the one that is written down');
  assert.equal(packId(GOOD), sum(GOOD).toString('hex'));
  // A view into a larger buffer is read where it is.
  const held = Buffer.concat([Buffer.alloc(7, 1), GOOD, Buffer.alloc(3, 1)]);
  assert.deepEqual(unpack(held.subarray(7, 7 + GOOD.length)), ITEMS);
});

test('each content is let go before the next is asked for', () => {
  // (Each is spoiled as soon as another is asked for: whoever still meant to read it would find nothing.)
  const one = function* () { for (const [hash, content] of ITEMS) { const given = structuredClone(content); yield [hash, given]; for (const key of Object.keys(given)) delete given[key]; } };
  assert.deepEqual(packItems(one()), GOOD);
});

test('a file is looked at in steps, one item at a time, and nothing of it is given before the last', () => {
  const steps = checking(GOOD, { isKnown: (hash) => KNOWN.has(hash) });
  for (let k = 0; k < ITEMS.length; k += 1) assert.deepEqual(steps.next(), { done: false, value: undefined });
  const { done, value } = steps.next();
  assert.deepEqual([done, value.hashes, value.read(ITEMS[1][0])], [true, ITEMS.map(([hash]) => hash).sort(), ITEMS[1][1]]);
});

test('an item is read alone: null for one the file has not got, or that is not whole', () => {
  const [first, second, third] = entries();
  const damaged = Buffer.from(second[1]);
  damaged[damaged.length - 3] ^= 1;
  const { hashes, read } = openPack(file([first, [second[0], damaged], third]));
  assert.deepEqual(hashes, ITEMS.slice(0, 3).map(([hash]) => hash));
  assert.deepEqual([read(first[0]), read(second[0]), read(third[0]), read(ITEMS[3][0]), read('constructor')], [ITEMS[0][1], null, ITEMS[2][1], null, null]);
});

test('nothing is written of no items, of what is no address, of one twice, or of a content at another one', () => {
  assert.throws(() => packItems([]), invalid('size'));
  assert.throws(() => packItems([['../x', ITEMS[0][1]]]), invalid('form'));
  assert.throws(() => packItems([ITEMS[0], ITEMS[1], ITEMS[0]]), invalid('order', 2));
  assert.throws(() => packItems([[ITEMS[1][0], ITEMS[0][1]]]), { code: 'LIBRARY_ITEM_INVALID' });
});

test('a file that was cut off, or in which one bit is another, is refused', () => {
  for (const length of [0, 4, 11, 12, 43, 44, 80, GOOD.length - 32, GOOD.length - 1]) assert.throws(() => check(GOOD.subarray(0, length)), { code: 'LIBRARY_FILE_INVALID' }, String(length));
  assert.throws(() => check(Buffer.concat([GOOD, Buffer.alloc(1)])), { code: 'LIBRARY_FILE_INVALID' });
  for (let at = 0; at < GOOD.length; at += at < 60 || at > GOOD.length - 40 ? 1 : 997) {
    const bytes = Buffer.from(GOOD);
    bytes[at] ^= 1 << (at % 8);
    assert.throws(() => check(bytes), { code: 'LIBRARY_FILE_INVALID' }, `byte ${at}`);
  }
  // Too short for a form and a sum; long enough, and they do not fit.
  assert.throws(() => check(GOOD.subarray(0, 43)), invalid('size'));
  assert.throws(() => check(GOOD.subarray(0, 44)), invalid('sum'));
});

test('one item that is not right and the whole file is not taken, whatever its sum says: it is told which', () => {
  const [first, second, third] = entries();
  const damaged = Buffer.from(third[1]);
  damaged[damaged.length - 3] ^= 1;
  assert.throws(() => check(file([first, second, [third[0], damaged]])), invalid('content', 3));
  assert.throws(() => check(file([first, [second[0], third[1]]])), invalid('content', 2), 'an item at another address');
  assert.throws(() => check(file([first, second, second])), invalid('order', 3), 'the same twice');
  assert.throws(() => check(file([first, [first[0], second[1]]])), invalid('order', 2), 'two contents at one address');
  assert.throws(() => check(file([second, first])), invalid('order', 2));
  assert.equal(check(file([first, second, third])), 3, 'as they are, they are taken');
});

test('an item that is none of this library is refused before anything is made of its content', () => {
  const [first, second, third] = entries();
  const foreign = [second[0], Buffer.from('{"spec":{"spot":'), 16];
  assert.throws(() => check(file([first, foreign, third]), { isKnown: (hash) => hash !== second[0] }), invalid('unknown', 2));
  assert.throws(() => check(file([[first[0], Buffer.from('{}')], foreign]), { isKnown: (hash) => hash !== second[0] }), invalid('unknown', 2), 'and before any other is read');
});

test('a file may hold all there could be of this library, and no more than is said of it', () => {
  assert.deepEqual(PACK_LIMITS, { items: 10_000, bytes: 128 * 1024 * 1024 });
  assert.ok(new Set(BUNDLES.flatMap((bundle) => bundleItems(bundle, labChart).map(({ hash }) => hash))).size <= PACK_LIMITS.items);
});

test('what it says of its sizes is looked at before anything is made of it', () => {
  const [first, second] = entries();
  for (const form of [{ magic: 'P8L1' }, { magic: 'P8LY' }, { version: 0 }, { version: 2 }]) assert.throws(() => check(file([first], form)), invalid('form'), JSON.stringify(form));
  for (const count of [0, PACK_LIMITS.items + 1, 2 ** 32 - 1]) assert.throws(() => check(file([first], { count })), invalid('size'), String(count));
  assert.throws(() => check(file([])), invalid('size'), 'none, and whole otherwise');
  // As many as there may be, and one more: nothing in them, each at its own address, and the sum is right.
  const many = (count) => Array.from({ length: count }, (_, k) => [k.toString(16).padStart(64, '0'), Buffer.alloc(0)]);
  assert.throws(() => check(file(many(PACK_LIMITS.items))), invalid('unknown', 1));
  assert.throws(() => check(file(many(PACK_LIMITS.items + 1))), invalid('size'));
  assert.throws(() => check(file([first, second], { count: 1 })), invalid('size'), 'more than it says');
  for (const more of [0, 3, 4]) assert.throws(() => check(file([first], { count: 2, more: Buffer.alloc(more) })), invalid('size', 2), `one that is not there, and ${more} bytes`);
  assert.throws(() => check(file([first], { count: 2, more: Buffer.alloc(30) })), invalid('size', 2), 'fewer than it says');
  assert.throws(() => check(file([[first[0], first[1], 2 ** 32 - 1]])), invalid('size', 1));
  assert.throws(() => check(file([[first[0], first[1], first[1].length + 1]])), invalid('size', 1));
  assert.throws(() => check(file([[first[0], Buffer.alloc(LIBRARY_LIMITS.contentBytes + 1)]])), invalid('size', 1));
  assert.throws(() => check(file([[first[0], Buffer.alloc(LIBRARY_LIMITS.contentBytes)]])), invalid('content', 1));
  assert.throws(() => check(file([first, second, second]), { isKnown: () => false }), invalid('order', 3));
  // One that is too large is not even summed.
  assert.throws(() => check({ length: PACK_LIMITS.bytes + 1 }), invalid('size'));
});
