// #413 PR-C: where the lab finds the all-in tables. The product reads no environment variable: a folder is handed in.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { HEADER_BYTES, tableSpec } from '../training/pushfold/allin-format.js';
import { PAIR_FILE, TRIPLE_BUILD_COMMANDS, TRIPLE_FILE, pushFoldTablesStatus, readPushFoldTables, loadVerifiedPushFoldTables } from '../tools/pushfold-tables.js';

const TRIPLE_BYTES = HEADER_BYTES + tableSpec(3).cells * tableSpec(3).recordBytes;
const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pf-tables-'));

test('the two-seat table is always there; the three-seat table is missing, of the wrong size, or present by its size', () => {
  const dir = folder();
  try {
    assert.deepEqual(pushFoldTablesStatus({ dir }), { pair: 'present', triple: 'missing', tripleFile: TRIPLE_FILE, build: [...TRIPLE_BUILD_COMMANDS] });
    fs.writeFileSync(path.join(dir, TRIPLE_FILE), Buffer.alloc(1000));
    assert.equal(pushFoldTablesStatus({ dir }).triple, 'wrong-size');
    fs.writeFileSync(path.join(dir, TRIPLE_FILE), Buffer.alloc(TRIPLE_BYTES));
    assert.equal(pushFoldTablesStatus({ dir }).triple, 'present');
    fs.rmSync(path.join(dir, TRIPLE_FILE)); fs.mkdirSync(path.join(dir, TRIPLE_FILE));
    assert.equal(pushFoldTablesStatus({ dir }).triple, 'missing', 'a folder with that name is not the table');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the status names the commands that build the table and no path of this machine', () => {
  const status = pushFoldTablesStatus({ dir: folder() });
  assert.equal(status.build.length, 9);
  assert.match(status.build[0], /^node tools\/build-allin-tables\.js --table 3 --part 1\/8$/);
  assert.match(status.build[8], /--merge --parts 8$/);
  assert.equal(JSON.stringify(status).includes(os.tmpdir()), false);
  status.build[0] = 'x';
  assert.notEqual(pushFoldTablesStatus({ dir: folder() }).build[0], 'x');
});

test('reading gives the committed two-seat bytes with the committed digest, and the three-seat bytes only when the file has its size', () => {
  const dir = folder();
  try {
    const none = readPushFoldTables({ dir });
    assert.equal(none.triple, undefined);
    const committed = fs.readFileSync(new URL(`../training/data/${PAIR_FILE}`, import.meta.url));
    assert.equal(createHash('sha256').update(none.pair.bytes).digest('hex'), none.pair.sha256);
    assert.deepEqual(Buffer.from(none.pair.bytes), committed);
    fs.writeFileSync(path.join(dir, TRIPLE_FILE), Buffer.alloc(77));
    assert.equal(readPushFoldTables({ dir }).triple, undefined, 'a file of the wrong size is not read');
    fs.writeFileSync(path.join(dir, TRIPLE_FILE), Buffer.alloc(TRIPLE_BYTES));
    const both = readPushFoldTables({ dir });
    assert.equal(both.triple.bytes.length, TRIPLE_BYTES);
    assert.equal(both.triple.sha256, fs.readFileSync(new URL('../training/data/allin3-v1.sha256', import.meta.url), 'utf8').split(/\s+/)[0]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a three-seat table that has its size but cannot be read does not take the two-seat table with it', () => {
  const fsApi = {
    ...fs,
    lstatSync: (file) => (String(file).endsWith(TRIPLE_FILE) ? { isFile: () => true, size: TRIPLE_BYTES } : fs.lstatSync(file)),
    readFileSync: (file, ...rest) => { if (String(file).endsWith(TRIPLE_FILE)) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return fs.readFileSync(file, ...rest); },
  };
  const tables = readPushFoldTables({ dir: '/nowhere', fsApi });
  assert.equal(tables.triple, undefined);
  assert.ok(tables.pair.bytes.length > 0);
  assert.equal(tables.pair.sha256.length, 64);
});

test('the tables a solve needs are verified by their committed digests, naming the table that is wrong', () => {
  const dir = folder();
  try {
    const refusal = (seats) => { try { loadVerifiedPushFoldTables({ dir, seats }); return null; } catch (error) { return [error.code, error.table]; } };
    assert.equal(refusal(2), null, 'heads-up needs the committed pair table only');
    assert.deepEqual(refusal(3), ['PFLAB_TABLE_MISSING', 'triple']);
    // a file of the right size that is not the committed table
    fs.writeFileSync(path.join(dir, TRIPLE_FILE), Buffer.alloc(TRIPLE_BYTES));
    assert.deepEqual(refusal(3), ['PFLAB_TABLE_MISMATCH', 'triple']);
    assert.deepEqual(refusal(9), ['PFLAB_TABLE_MISMATCH', 'triple']);
    assert.equal(refusal(2), null);
    // a file of the wrong size
    fs.writeFileSync(path.join(dir, TRIPLE_FILE), Buffer.alloc(10));
    assert.deepEqual(refusal(4), ['PFLAB_TABLE_MISMATCH', 'triple']);
    // an unreadable one (a folder in its place)
    fs.rmSync(path.join(dir, TRIPLE_FILE));
    fs.mkdirSync(path.join(dir, TRIPLE_FILE));
    assert.equal(refusal(3)?.[0] === 'PFLAB_TABLE_MISSING' || refusal(3)?.[0] === 'PFLAB_TABLE_MISMATCH', true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
