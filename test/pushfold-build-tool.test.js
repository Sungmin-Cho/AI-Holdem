// #413 PR-A: the table build command and where the three-way table is kept.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkAgainstPinned } from '../tools/build-allin-tables.js';
import { solverCacheDir } from '../tools/solver-cache-dir.js';
import { canonicalBoards, sweepBoards } from '../training/pushfold/allin-build.js';
import {
  CANONICAL_BOARDS, PAIR_CELLS, TRIPLE_CELLS, decodeShard, encodeAllin3, encodeShard, partRange,
} from '../training/pushfold/allin-format.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const TOOL = fileURLToPath(new URL('../tools/build-allin-tables.js', import.meta.url));
function run(...args) {
  const result = spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', timeout: 120000, windowsHide: true });
  return { status: result.status, stderr: result.stderr, lines: result.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line)) };
}

test('the cache folder follows the platform', () => {
  const home = path.resolve('/home/someone');
  const at = (platform, env = {}) => solverCacheDir({ platform, env, home });
  assert.equal(at('darwin'), path.join(home, 'Library', 'Caches', 'ai-holdem', 'solver'));
  assert.equal(at('darwin', { XDG_CACHE_HOME: path.resolve('/x') }), path.join(home, 'Library', 'Caches', 'ai-holdem', 'solver'));
  assert.equal(at('linux'), path.join(home, '.cache', 'ai-holdem', 'solver'));
  assert.equal(at('linux', { XDG_CACHE_HOME: path.resolve('/x') }), path.join(path.resolve('/x'), 'ai-holdem', 'solver'));
  assert.equal(at('linux', { XDG_CACHE_HOME: 'relative' }), path.join(home, '.cache', 'ai-holdem', 'solver'));
  assert.equal(at('win32', { LOCALAPPDATA: path.resolve('/l') }), path.join(path.resolve('/l'), 'ai-holdem', 'solver'));
  assert.equal(at('win32'), path.join(home, 'AppData', 'Local', 'ai-holdem', 'solver'));
});

test('a part is written under its range, kept on resume, and rebuilt when it does not match', () => {
  const dir = createOwnedTempDir('pushfold-build');
  const many = 200000; // about four cells a part
  const middle = many / 2; // cells that can be dealt: the first ones are three times aces
  const [start, end] = partRange(TRIPLE_CELLS, middle, many);
  const file = path.join(dir, 'parts', `allin3-v1.part-${start}-${end}.bin`);
  const first = run('--table', '3', '--part', `${middle}/${many}`, '--dir', dir, '--workers', '2');
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.lines.at(-1).built, true);
  const written = fs.readFileSync(file);
  assert.deepEqual([decodeShard(written).start, decodeShard(written).end], [start, end]);
  assert.ok(decodeShard(written).payload.some((byte) => byte !== 0));

  const again = run('--table', '3', '--part', `${middle}/${many}`, '--dir', dir);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.lines.at(-1).built, false);

  const broken = Buffer.from(written);
  broken[40] ^= 1;
  fs.writeFileSync(file, broken);
  const repaired = run('--table', '3', '--part', `${middle}/${many}`, '--dir', dir, '--workers', '1');
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.equal(repaired.lines.at(-1).built, true);
  assert.deepEqual(fs.readFileSync(file), written); // one worker or two: the same bytes

  // A different split asks for a different range: the old part does not stand in for it.
  const [s2, e2] = partRange(TRIPLE_CELLS, middle * 2, many * 2);
  assert.notDeepEqual([s2, e2], [start, end]);
  const other = run('--table', '3', '--part', `${middle * 2}/${many * 2}`, '--dir', dir);
  assert.equal(other.lines.at(-1).built, true);
  assert.ok(fs.existsSync(path.join(dir, 'parts', `allin3-v1.part-${s2}-${e2}.bin`)));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'parts')).filter((name) => !/^allin3-v1\.part-\d+-\d+\.bin$/.test(name)), []);
});

test('a two-way part is the sum of the sweeps of its boards, however the threads share them', () => {
  const dir = createOwnedTempDir('pushfold-build');
  const parts = 67229; // two boards in the first part
  const [from, to] = partRange(CANONICAL_BOARDS, 1, parts);
  assert.equal(to - from, 2);
  const result = run('--table', '2', '--part', `1/${parts}`, '--dir', dir, '--workers', '2');
  assert.equal(result.status, 0, result.stderr);
  const part = decodeShard(fs.readFileSync(path.join(dir, 'parts', `allin2-v1.part-${from}-${to}.bin`)));
  const view = new DataView(part.payload.buffer, part.payload.byteOffset, part.payload.byteLength);
  const { boards, weights } = canonicalBoards();
  const expected = sweepBoards(boards, weights, from, to);
  for (let cell = 0; cell < PAIR_CELLS; cell += 1) {
    assert.equal(view.getUint32(cell * 8, true), expected.wins[cell]);
    assert.equal(view.getUint32(cell * 8 + 4, true), expected.ties[cell]);
  }
});

test('merging a complete split writes the release file', () => {
  const dir = createOwnedTempDir('pushfold-build');
  fs.mkdirSync(path.join(dir, 'parts'));
  for (let k = 1; k <= 2; k += 1) {
    const [start, end] = partRange(TRIPLE_CELLS, k, 2);
    const payload = new Uint8Array((end - start) * 24);
    payload[0] = k;
    fs.writeFileSync(path.join(dir, 'parts', `allin3-v1.part-${start}-${end}.bin`), encodeShard({ table: 3, start, end, payload }));
  }
  const counts = new Float64Array(TRIPLE_CELLS * 13);
  for (let k = 1; k <= 2; k += 1) counts[partRange(TRIPLE_CELLS, k, 2)[0] * 13] = k;
  const expected = Buffer.from(encodeAllin3(counts, { samples: 10000 }));
  const merged = run('--table', '3', '--merge', '--parts', '2', '--dir', dir);
  assert.equal(merged.status, 0, merged.stderr);
  assert.ok(fs.readFileSync(path.join(dir, 'allin3-v1.bin')).equals(expected));
  const out = path.join(dir, 'elsewhere', 'three.bin');
  assert.equal(run('--table', '3', '--merge', '--parts', '2', '--dir', dir, '--out', out).status, 0);
  assert.ok(fs.readFileSync(out).equals(expected));
});

test('a build that is not the pinned table fails the check', () => {
  const committed = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
  assert.match(checkAgainstPinned(2, committed), /^[0-9a-f]{64}$/);
  const changed = Buffer.from(committed);
  changed[40] ^= 1;
  assert.throws(() => checkAgainstPinned(2, changed), /pinned/);
  assert.throws(() => checkAgainstPinned(3, committed), /pinned/);
});

test('merging an incomplete split and unknown arguments fail', () => {
  const dir = createOwnedTempDir('pushfold-build');
  const missing = run('--table', '3', '--merge', '--parts', '4', '--dir', dir);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /missing part/);
  for (const args of [['--table', '4', '--part', '1/1'], ['--table', '3'], ['--table', '3', '--part', '2/1'], ['--table', '3', '--part', '1/1', '--fast']]) {
    const bad = run(...args, '--dir', dir);
    assert.equal(bad.status, 2, args.join(' '));
  }
  assert.equal(fs.existsSync(path.join(dir, 'allin3-v1.bin')), false);
});
