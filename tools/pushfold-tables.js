// Where the lab finds the all-in tables of the push/fold solver (#413 PR-C). The two-seat table is committed
// (training/data/allin2-v1.bin); the three-seat table (19.65 MB) is not: the build tool writes it to the solver cache folder
// (tools/solver-cache-dir.js, outside any game store) and the lab only reads it there. The product reads no environment
// variable for this: tests hand a folder in.
//
//   pushFoldTablesStatus({ dir })  cheap, for the page: what is there (a size check, nothing is read or hashed)
//   verifyPushFoldTables({ dir, seats })  reads and hashes the tables a solve of that many seats needs and throws PFLAB_TABLE_MISSING or
//                                  PFLAB_TABLE_MISMATCH (naming the table): what the service asks before it lets go of a live solve
//   readPushFoldTables({ dir })    the bytes and the committed digests, for the solve job (which verifies the digests before it
//                                  trusts a byte); the three-seat table is left out when it is not there
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { HEADER_BYTES, tableSpec } from '../training/pushfold/allin-format.js';
import { PushFoldLabError } from '../training/pushfold/pf-lab-job.js';
import { solverCacheDir } from './solver-cache-dir.js';

const DATA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../training/data');
export const PAIR_FILE = 'allin2-v1.bin';
export const TRIPLE_FILE = 'allin3-v1.bin';
const expectedBytes = (table) => HEADER_BYTES + tableSpec(table).cells * tableSpec(table).recordBytes;

/** The commands that build the three-seat table (hours of work; run them in a terminal, then reload the lab). */
export const TRIPLE_BUILD_COMMANDS = Object.freeze([
  ...Array.from({ length: 8 }, (_, k) => `node tools/build-allin-tables.js --table 3 --part ${k + 1}/8`),
  'node tools/build-allin-tables.js --table 3 --merge --parts 8',
]);

function digestOf(file) {
  const text = fs.readFileSync(path.join(DATA, file), 'utf8');
  const digest = text.split(/\s+/)[0];
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error(`${file}: not a SHA-256 digest`);
  return digest;
}

function sizeOf(file, fsApi) {
  try {
    const stat = fsApi.lstatSync(file);
    return stat.isFile() ? stat.size : null;
  } catch { return null; }
}

/** `{ pair, triple, tripleFile, build }`: `triple` is 'present', 'missing' or 'wrong-size'. */
export function pushFoldTablesStatus({ dir = solverCacheDir(), fsApi = fs } = {}) {
  const triple = sizeOf(path.join(dir, TRIPLE_FILE), fsApi);
  return {
    pair: sizeOf(path.join(DATA, PAIR_FILE), fsApi) === expectedBytes(2) ? 'present' : 'missing',
    triple: triple === null ? 'missing' : triple === expectedBytes(3) ? 'present' : 'wrong-size',
    tripleFile: TRIPLE_FILE,
    build: [...TRIPLE_BUILD_COMMANDS],
  };
}

/** `{ pair: { bytes, sha256 }, triple?: { bytes, sha256 } }`: sha256 is the committed digest the bytes must have. */
export function readPushFoldTables({ dir = solverCacheDir(), fsApi = fs } = {}) {
  const out = { pair: { bytes: fsApi.readFileSync(path.join(DATA, PAIR_FILE)), sha256: digestOf('allin2-v1.sha256') } };
  const file = path.join(dir, TRIPLE_FILE);
  // A file of the wrong size is not read (it cannot be the table): the job reports the table as missing.
  if (sizeOf(file, fsApi) === expectedBytes(3)) {
    // (a file that cannot be read is no table: heads-up does not depend on it, and the page says the table is missing)
    try { out.triple = { bytes: fsApi.readFileSync(file), sha256: digestOf('allin3-v1.sha256') }; } catch { /* no triple table */ }
  }
  return out;
}

// A table already shown to have its committed digest is not read again while its file (path, size, mtime, inode) is the same: the
// solve job verifies the bytes it uses itself, this is only the check made before another solve is given up.
const verified = new Map();

/** Throws PFLAB_TABLE_MISSING (cannot be read) or PFLAB_TABLE_MISMATCH (not the committed bytes), naming the table; nothing otherwise. */
export function verifyPushFoldTables({ dir = solverCacheDir(), fsApi = fs, seats }) {
  const needed = [['pair', path.join(DATA, PAIR_FILE), 'allin2-v1.sha256', 2]];
  if (seats >= 3) needed.push(['triple', path.join(dir, TRIPLE_FILE), 'allin3-v1.sha256', 3]);
  for (const [key, file, digestFile, table] of needed) {
    let stat;
    try { stat = fsApi.statSync(file); } catch { throw new PushFoldLabError('PFLAB_TABLE_MISSING', `the ${table}-seat all-in table is not there`, key); }
    const mark = `${file}|${stat.size}|${stat.mtimeMs}|${stat.ino}`;
    const committed = digestOf(digestFile);
    if (verified.get(file) === `${mark}|${committed}`) continue;
    let bytes;
    try { bytes = fsApi.readFileSync(file); } catch { throw new PushFoldLabError('PFLAB_TABLE_MISSING', `the ${table}-seat all-in table cannot be read`, key); }
    if (bytes.length !== expectedBytes(table) || crypto.createHash('sha256').update(bytes).digest('hex') !== committed) {
      throw new PushFoldLabError('PFLAB_TABLE_MISMATCH', `the ${table}-seat all-in table is not the committed one`, key);
    }
    verified.set(file, `${mark}|${committed}`);
  }
}
