// #413 PR-A: the table build command and where the three-way table is kept.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { addTwoWay, checkAgainstPinned, checkBuild, computePayload, main, twoWayPayload, twoWayTotals } from '../tools/build-allin-tables.js';
import { solverCacheDir } from '../tools/solver-cache-dir.js';
import { canonicalBoards, sampleCell, sweepBoards } from '../training/pushfold/allin-build.js';
import {
  CANONICAL_BOARDS, PAIR_CELLS, TRIPLE_CELLS, decodeShard, encodeAllin2, encodeAllin3, encodeShard, packCounts, partRange, sha256Hex, tripleAt,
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
  // 134 boards: the counts of a cell pass 65,535 (so a narrower field would show) and the threads get several chunks.
  const parts = 1000;
  const [from, to] = partRange(CANONICAL_BOARDS, 1, parts);
  assert.equal(to - from, 134);
  const { boards, weights } = canonicalBoards();
  const expected = sweepBoards(boards, weights, from, to);
  assert.ok(expected.wins.some((n) => n > 65535) && expected.ties.some((n) => n > 65535));
  const bytes = [1, 2].map((workers) => {
    const dir = createOwnedTempDir('pushfold-build');
    const result = run('--table', '2', '--part', `1/${parts}`, '--dir', dir, '--workers', String(workers));
    assert.equal(result.status, 0, result.stderr);
    return fs.readFileSync(path.join(dir, 'parts', `allin2-v1.part-${from}-${to}.bin`));
  });
  assert.ok(bytes[0].equals(bytes[1]));
  const part = decodeShard(bytes[0]);
  const view = new DataView(part.payload.buffer, part.payload.byteOffset, part.payload.byteLength);
  for (let cell = 0; cell < PAIR_CELLS; cell += 1) {
    assert.equal(view.getUint32(cell * 8, true), expected.wins[cell], `wins ${cell}`);
    assert.equal(view.getUint32(cell * 8 + 4, true), expected.ties[cell], `ties ${cell}`);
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
  for (let k = 1; k <= 2; k += 1) {
    const first = partRange(TRIPLE_CELLS, k, 2)[0] * 13;
    counts[first] = k;
    counts[first + 12] = 10000 - k;
  }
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

test('a three-way part is the same bytes whatever the number of threads, and every cell is its own sample', () => {
  // 41 cells: one thread cuts them into chunks of three, four threads into chunks of one.
  const parts = 20000;
  const [start, end] = partRange(TRIPLE_CELLS, 10000, parts);
  assert.ok(end - start >= 17);
  const built = [1, 4].map((workers) => {
    const dir = createOwnedTempDir('pushfold-build');
    const result = run('--table', '3', '--part', `10000/${parts}`, '--dir', dir, '--workers', String(workers));
    assert.equal(result.status, 0, result.stderr);
    return fs.readFileSync(path.join(dir, 'parts', `allin3-v1.part-${start}-${end}.bin`));
  });
  assert.ok(built[0].equals(built[1]));
  const payload = decodeShard(built[0]).payload;
  let dealable = 0;
  for (let cell = start; cell < end; cell += 1) {
    const counts = sampleCell(...tripleAt(cell));
    if (counts.some((n) => n > 0)) dealable += 1;
    assert.ok(Buffer.from(payload.subarray((cell - start) * 24, (cell - start + 1) * 24)).equals(Buffer.from(packCounts(counts))), `cell ${cell}`);
  }
  assert.ok(dealable >= 17);
});

// A stand-in for the real build: every part is a valid shard of zeros, so the check has something to compare.
function zeroBuild({ skip = [] } = {}) {
  return async ({ table, k, parts, dir }) => {
    await new Promise((resolve) => setImmediate(resolve)); // a real build finishes later, not at once
    if (skip.includes(k)) return;
    const [start, end] = partRange(table === 2 ? CANONICAL_BOARDS : TRIPLE_CELLS, k, parts);
    const payload = new Uint8Array(table === 2 ? PAIR_CELLS * 8 : (end - start) * 24);
    fs.mkdirSync(path.join(dir, 'parts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'parts', `allin${table}-v1.part-${start}-${end}.bin`), encodeShard({ table, start, end, payload }));
  };
}
function pinnedFolder({ pin, bytes = encodeAllin2(new Float64Array(PAIR_CELLS), new Float64Array(PAIR_CELLS)) } = {}) {
  const dir = createOwnedTempDir('pushfold-pins');
  fs.writeFileSync(path.join(dir, 'allin2-v1.bin'), bytes);
  fs.writeFileSync(path.join(dir, 'allin2-v1.sha256'), `${pin ?? sha256Hex(encodeAllin2(new Float64Array(PAIR_CELLS), new Float64Array(PAIR_CELLS)))}  allin2-v1.bin\n`);
  return dir;
}

test('the check builds again from nothing and compares with the pin and the committed file', async () => {
  const good = pinnedFolder();
  const sha = await checkBuild({ table: 2, parts: 3, dataDir: good, build: zeroBuild() });
  assert.equal(sha, sha256Hex(fs.readFileSync(path.join(good, 'allin2-v1.bin'))));
  // Another pin: the build is not the pinned table.
  await assert.rejects(checkBuild({ table: 2, parts: 3, dataDir: pinnedFolder({ pin: 'a'.repeat(64) }), build: zeroBuild() }), /pinned/);
  // The pin is right but the committed file is not what it pins.
  const altered = Buffer.from(encodeAllin2(new Float64Array(PAIR_CELLS), new Float64Array(PAIR_CELLS)));
  altered[40] = 1;
  await assert.rejects(checkBuild({ table: 2, parts: 3, dataDir: pinnedFolder({ bytes: altered }), build: zeroBuild() }), /committed/);
  const noFile = pinnedFolder();
  fs.rmSync(path.join(noFile, 'allin2-v1.bin'));
  await assert.rejects(checkBuild({ table: 2, parts: 3, dataDir: noFile, build: zeroBuild() }), /ENOENT/);
  // A part the build did not make cannot be merged.
  await assert.rejects(checkBuild({ table: 2, parts: 3, dataDir: good, build: zeroBuild({ skip: [2] }) }), /missing part/);
  // The default split of a check is not the split of a release build.
  const seen = [];
  await checkBuild({ table: 2, dataDir: good, build: async (args) => { seen.push(args.parts); return zeroBuild()(args); } });
  assert.deepEqual([...new Set(seen)], [3]);
});

test('two-way totals stay exact where single precision would round', () => {
  // 107,886,780 is a committed AA/K6o win count; the nearest single-precision number is 107,886,784.
  const totals = twoWayTotals();
  const part = (wins, ties) => ({ wins: new Float64Array(PAIR_CELLS).fill(wins), ties: new Float64Array(PAIR_CELLS).fill(ties) });
  addTwoWay(totals, part(107886779, 16777215));
  addTwoWay(totals, part(1, 2));
  const view = new DataView(twoWayPayload(totals).buffer);
  assert.equal(view.getUint32(0, true), 107886780);
  assert.equal(view.getUint32(4, true), 16777217);
  assert.equal(view.getUint32((PAIR_CELLS - 1) * 8, true), 107886780);
  assert.equal(view.getUint32((PAIR_CELLS - 1) * 8 + 4, true), 16777217);
});

test('a two-way build adds the results of its workers exactly, past single precision', async () => {
  // Fake workers answer each chunk with the next number of wins and ties; 107,886,780 is a committed win count.
  const answers = [[107886779, 16777215], [1, 2]];
  const made = [];
  const startWorker = () => {
    const thread = new EventEmitter();
    thread.postMessage = () => {
      const [wins, ties] = answers.shift();
      setImmediate(() => thread.emit('message', { wins: new Float64Array(PAIR_CELLS).fill(wins), ties: new Float64Array(PAIR_CELLS).fill(ties) }));
    };
    thread.terminate = async () => {};
    made.push(thread);
    return thread;
  };
  const payload = await computePayload(2, 0, 2, 1, startWorker);
  assert.equal(made.length, 1);
  assert.equal(answers.length, 0);
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  assert.equal(view.getUint32(0, true), 107886780);
  assert.equal(view.getUint32(4, true), 16777217);
  assert.equal(view.getUint32((PAIR_CELLS - 1) * 8, true), 107886780);
});

test('the check command passes its arguments to the check and prints its result', async () => {
  const printed = [];
  const calls = [];
  const check = async (args) => { calls.push(args); return 'f'.repeat(64); };
  await main(['--table', '3', '--check'], { check, write: (text) => printed.push(text) });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].table, 3);
  assert.equal(calls[0].parts, undefined); // the check chooses its own split
  assert.ok(Number.isInteger(calls[0].workers) && calls[0].workers > 0);
  await main(['--table', '2', '--check', '--parts', '7', '--workers', '2'], { check, write: () => {} });
  assert.deepEqual(calls[1], { table: 2, parts: 7, workers: 2 });
  calls.length = 1;
  assert.deepEqual(JSON.parse(printed.join('')), { table: 3, check: true, sha256: 'f'.repeat(64) });
  await assert.rejects(main(['--table', '3', '--check', '--parts', '0'], { check, write: () => {} }), /positive/);
  assert.equal(calls.length, 1);
});

test('the real check is what the command runs, and it refuses a split into more parts than units', async () => {
  await assert.rejects(main(['--table', '2', '--check', '--parts', '900000'], { write: () => {} }), /cannot split/);
});

test('the default check builds with the real part builder', async (t) => {
  // One part per cell, so the first part is the single impossible cell AA/AA/AA; stop at its first write.
  const written = [];
  t.mock.method(fs, 'renameSync', (from, to) => { written.push(to); throw new Error('stopped at the first shard'); });
  await assert.rejects(checkBuild({ table: 3, parts: TRIPLE_CELLS, workers: 1 }), /stopped at the first shard/);
  assert.equal(written.length, 1);
  assert.equal(path.basename(written[0]), 'allin3-v1.part-0-1.bin');
});

test('the real check runs through the command and reports the pinned digest', async (t) => {
  t.mock.method(Worker.prototype, 'postMessage', () => { throw new Error('the check started real work'); });
  const dir = createOwnedTempDir('pushfold-pins');
  const zero = encodeAllin3(new Float64Array(TRIPLE_CELLS * 13), { samples: 10000 });
  fs.writeFileSync(path.join(dir, 'allin3-v1.sha256'), `${sha256Hex(zero)}  allin3-v1.bin\n`);
  const printed = [];
  await main(['--table', '3', '--check', '--workers', '1'], { checkOptions: { dataDir: dir, build: zeroBuild() }, write: (text) => printed.push(text) });
  assert.deepEqual(JSON.parse(printed.join('')), { table: 3, check: true, sha256: sha256Hex(zero) });
});

test('a check that is not given a pin folder compares with the pins in training/data', async () => {
  for (const table of [2, 3]) {
    const pinned = fs.readFileSync(new URL(`../training/data/allin${table}-v1.sha256`, import.meta.url), 'utf8').split(/\s+/)[0];
    await assert.rejects(checkBuild({ table, build: zeroBuild() }), (error) => error.message.includes(`not the pinned ${pinned}`));
  }
});

test('the three-way check uses five parts and compares with the pin only', async () => {
  const dir = createOwnedTempDir('pushfold-pins');
  const zero = encodeAllin3(new Float64Array(TRIPLE_CELLS * 13), { samples: 10000 });
  fs.writeFileSync(path.join(dir, 'allin3-v1.sha256'), `${sha256Hex(zero)}  allin3-v1.bin\n`);
  const seen = [];
  const build = async (args) => { seen.push(args.parts); return zeroBuild()(args); };
  assert.equal(await checkBuild({ table: 3, dataDir: dir, build }), sha256Hex(zero));
  assert.deepEqual([...new Set(seen)], [5]);
  assert.equal(seen.length, 5);
  assert.equal(checkAgainstPinned(3, zero, dir), sha256Hex(zero)); // no committed three-way file to compare
});

test('the check gives its builder a positive number of threads by default', async () => {
  const seen = [];
  await checkBuild({ table: 2, parts: 3, dataDir: pinnedFolder(), build: async (args) => { seen.push(args.workers); return zeroBuild()(args); } });
  assert.ok(seen.every((workers) => Number.isInteger(workers) && workers > 0));
});
