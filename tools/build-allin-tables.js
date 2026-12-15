// Builds the all-in equity tables of the push/fold solver (#413), in parts.
//
//   node tools/build-allin-tables.js --table 2|3 --part k/n     one part (kept if already right)
//   node tools/build-allin-tables.js --table 2|3 --merge --parts n [--out file]
//   node tools/build-allin-tables.js --table 2|3 --check --parts n
//   options: --dir folder (default: the solver cache), --workers w
//
// `--check` builds everything again in an empty temporary folder and compares
// the SHA-256 with training/data/allin<table>-v1.sha256.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import {
  ORDERINGS, PAIR_CELLS, checkShard, encodeShard, mergeShards, packCounts, partRange, sha256Hex, tableSpec, tripleAt,
} from '../training/pushfold/allin-format.js';
import { canonicalBoards, sampleCell, sweepBoards } from '../training/pushfold/allin-build.js';
import { solverCacheDir } from './solver-cache-dir.js';

const SELF = fileURLToPath(import.meta.url);
const DATA = path.resolve(path.dirname(SELF), '../training/data');
const CHUNKS_PER_WORKER = 16;

function usage(message) {
  const error = new Error(message);
  error.exitCode = 2;
  return error;
}

// ---- the worker side -----------------------------------------------------

function work({ table, boards, weights }) {
  parentPort.on('message', ([start, end]) => {
    if (table === 2) {
      const { wins, ties } = sweepBoards(boards, weights, start, end);
      parentPort.postMessage({ start, wins, ties }, [wins.buffer, ties.buffer]);
      return;
    }
    const counts = new Float64Array((end - start) * ORDERINGS);
    for (let cell = start; cell < end; cell += 1) counts.set(sampleCell(...tripleAt(cell)), (cell - start) * ORDERINGS);
    parentPort.postMessage({ start, counts }, [counts.buffer]);
  });
}

// ---- the parts -----------------------------------------------------------

const partFile = (dir, table, start, end) => path.join(dir, 'parts', `allin${table}-v1.part-${start}-${end}.bin`);

function writeAtomic(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, bytes);
  fs.renameSync(temporary, file);
}

// Running two-way totals. Doubles: a cell's wins pass 2^24 when one part holds every board, and a single-precision sum would round.
export function twoWayTotals() {
  return { wins: new Float64Array(PAIR_CELLS), ties: new Float64Array(PAIR_CELLS) };
}

export function addTwoWay(totals, message) {
  for (let cell = 0; cell < PAIR_CELLS; cell += 1) {
    totals.wins[cell] += message.wins[cell];
    totals.ties[cell] += message.ties[cell];
  }
}

export function twoWayPayload(totals) {
  const payload = new Uint8Array(PAIR_CELLS * 8);
  const view = new DataView(payload.buffer);
  for (let cell = 0; cell < PAIR_CELLS; cell += 1) {
    view.setUint32(cell * 8, totals.wins[cell], true);
    view.setUint32(cell * 8 + 4, totals.ties[cell], true);
  }
  return payload;
}

// The records of the units [start, end), shared out over worker threads. `startWorker` is there for tests.
export async function computePayload(table, start, end, workers, startWorker = (workerData) => new Worker(SELF, { workerData })) {
  const chunks = [];
  const size = Math.max(1, Math.ceil((end - start) / (workers * CHUNKS_PER_WORKER)));
  for (let at = start; at < end; at += size) chunks.push([at, Math.min(at + size, end)]);
  const shared = table === 2 ? canonicalBoards() : {};
  const totals = twoWayTotals();
  const counts = new Float64Array(table === 3 ? (end - start) * ORDERINGS : 0);
  let next = 0;
  let done = 0;
  let reported = Date.now();
  const threads = [];
  try {
    for (let n = 0; n < Math.min(workers, chunks.length); n += 1) threads.push(startWorker({ allin: true, table, ...shared }));
    await Promise.all(threads.map((thread) => new Promise((resolve, reject) => {
      const give = () => {
        if (next >= chunks.length) return resolve();
        thread.postMessage(chunks[next]);
        next += 1;
        return undefined;
      };
      thread.on('error', reject);
      thread.on('exit', (code) => reject(new Error(`a build worker stopped with ${code}`)));
      thread.on('message', (message) => {
        if (table === 2) {
          addTwoWay(totals, message);
        } else {
          counts.set(message.counts, (message.start - start) * ORDERINGS);
        }
        done += 1;
        if (Date.now() - reported > 30000) {
          reported = Date.now();
          process.stderr.write(`table ${table}: ${done}/${chunks.length} chunks of this part\n`);
        }
        give();
      });
      give();
    })));
  } finally {
    await Promise.all(threads.map((thread) => thread.terminate()));
  }
  return table === 3 ? packCounts(counts) : twoWayPayload(totals);
}

async function buildPart({ table, k, parts, dir, workers }) {
  const [start, end] = partRange(tableSpec(table).units, k, parts);
  const file = partFile(dir, table, start, end);
  const report = { table, part: `${k}/${parts}`, start, end };
  if (fs.existsSync(file)) {
    try {
      checkShard(fs.readFileSync(file), { table, start, end });
      return { ...report, built: false };
    } catch (error) {
      process.stderr.write(`rebuilding ${path.basename(file)}: ${error.message}\n`);
    }
  }
  const began = Date.now();
  const payload = await computePayload(table, start, end, workers);
  writeAtomic(file, encodeShard({ table, start, end, payload }));
  return { ...report, built: true, seconds: (Date.now() - began) / 1000 };
}

function mergedBytes({ table, parts, dir }) {
  const shards = [];
  for (let k = 1; k <= parts; k += 1) {
    const [start, end] = partRange(tableSpec(table).units, k, parts);
    const file = partFile(dir, table, start, end);
    if (!fs.existsSync(file)) throw new Error(`merge: missing part ${path.basename(file)}`);
    shards.push(fs.readFileSync(file));
  }
  return mergeShards(shards, { table, parts });
}

/** Throws unless `bytes` is the pinned table (and, for two ways, the committed file). Returns its SHA-256. */
export function checkAgainstPinned(table, bytes, dataDir = DATA) {
  const sha256 = sha256Hex(bytes);
  const pinned = fs.readFileSync(path.join(dataDir, `allin${table}-v1.sha256`), 'utf8').split(/\s+/)[0];
  if (sha256 !== pinned) throw new Error(`table ${table}: this build has SHA-256 ${sha256}, not the pinned ${pinned}`);
  if (table === 2 && !fs.readFileSync(path.join(dataDir, 'allin2-v1.bin')).equals(bytes)) throw new Error('table 2: the committed file differs from the build');
  return sha256;
}

const CHECK_PARTS = Object.freeze({ 2: 3, 3: 5 }); // not the split a release is made with, so a check is a second witness

/** Builds the table from nothing in a temporary folder and compares it with what is pinned. */
export async function checkBuild({ table, parts = CHECK_PARTS[table], workers = os.availableParallelism(), dataDir = DATA, build = buildPart }) {
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'allin-check-'));
  try {
    for (let k = 1; k <= parts; k += 1) await build({ table, k, parts, dir: fresh, workers });
    return checkAgainstPinned(table, mergedBytes({ table, parts, dir: fresh }), dataDir);
  } finally {
    fs.rmSync(fresh, { recursive: true, force: true });
  }
}

// ---- the command ---------------------------------------------------------

function parseArgs(argv) {
  const options = { workers: os.availableParallelism() };
  const whole = (text, name) => {
    const value = Number(text);
    if (!Number.isInteger(value) || value < 1) throw usage(`${name} needs a positive whole number`);
    return value;
  };
  for (let n = 0; n < argv.length; n += 1) {
    const flag = argv[n];
    if (flag === '--merge') options.merge = true;
    else if (flag === '--check') options.check = true;
    else {
      const value = argv[n += 1];
      if (value === undefined) throw usage(`${flag} needs a value`);
      if (flag === '--table') options.table = whole(value, flag);
      else if (flag === '--parts') options.parts = whole(value, flag);
      else if (flag === '--workers') options.workers = whole(value, flag);
      else if (flag === '--dir') options.dir = path.resolve(value);
      else if (flag === '--out') options.out = path.resolve(value);
      else if (flag === '--part') {
        const match = /^(\d+)\/(\d+)$/.exec(value);
        if (!match) throw usage('--part is k/n');
        options.k = whole(match[1], flag);
        options.parts = whole(match[2], flag);
        if (options.k > options.parts) throw usage('--part k/n needs k <= n');
      } else throw usage(`unknown argument ${flag}`);
    }
  }
  if (options.table !== 2 && options.table !== 3) throw usage('--table is 2 or 3');
  if ([options.k !== undefined, options.merge === true, options.check === true].filter(Boolean).length !== 1) {
    throw usage('give one of --part k/n, --merge or --check');
  }
  if (!options.parts && !options.check) throw usage('--merge needs --parts n');
  return options;
}

// `check`, `checkOptions` and `write` are there for tests: the real check rebuilds a whole table.
export async function main(argv, { check = checkBuild, checkOptions = {}, write = (text) => process.stdout.write(text) } = {}) {
  const options = parseArgs(argv);
  const { table, parts, workers } = options;
  const print = (report) => write(`${JSON.stringify(report)}\n`);
  const dir = options.dir ?? solverCacheDir();
  if (options.k !== undefined) {
    print(await buildPart({ table, k: options.k, parts, dir, workers }));
    return;
  }
  if (options.merge) {
    const bytes = mergedBytes({ table, parts, dir });
    const out = options.out ?? path.join(dir, `allin${table}-v1.bin`);
    writeAtomic(out, bytes);
    print({ table, parts, bytes: bytes.length, sha256: sha256Hex(bytes), out });
    return;
  }
  print({ table, check: true, sha256: await check({ table, parts, workers, ...checkOptions }) });
}

if (!isMainThread) {
  if (workerData?.allin) work(workerData);
} else if (process.argv[1] && fs.realpathSync(process.argv[1]) === SELF) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = error.exitCode ?? 1;
  });
}
