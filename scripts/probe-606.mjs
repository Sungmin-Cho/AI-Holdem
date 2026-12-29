// Diagnostic for #606 (not for merge): what lstat says about a file the engine is replacing, and what the replay
// reader then answers. Run from the repository root, or with PROBE_REPO set.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = process.env.PROBE_REPO ?? process.cwd();
const SECONDS = Number(process.env.PROBE_SECONDS ?? 30);
const load = (file) => import(pathToFileURL(path.join(REPO, file)).href);
const { createReplayLibrary } = await load('tools/replay-library.js');
const { lstatExact } = await load('shared/exact-stat.js');
const { openContained } = await load('tools/training-store.js');
const { ensureSessionStore, prepareSession, commitSession } = await load('engine/session-catalog.js');
const { applyAction, createGame, legalFor, startHand } = await load('engine/hand.js');
const { saveState, writeHandArchive } = await load('engine/state.js');
const { mulberry32 } = await load('test/helpers/fixtures.js');

const store = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-606-'));
ensureSessionStore(store);
const prepared = prepareSession(store);
try { commitSession(store, prepared); } catch (error) {
  if (error.code !== 'IDENTITY_UNAVAILABLE') throw error;
  fs.renameSync(prepared.stagingDir, prepared.sessionDir);
}
const game = { gameId: prepared.gameId, dir: prepared.sessionDir };
const rand = mulberry32(211);
let state = createGame({ aiCount: 2, startStack: 1000, mode: 'cash-training', levelEvery: null, replayReveal: 'all' });
saveState(game.dir, state);
for (let n = 0; n < 2; n += 1) {
  state = startHand(state, { rng: rand }).state;
  while (!legalFor(state).handOver) {
    const legal = legalFor(state);
    state = applyAction(state, legal.toAct, legal.canCheck ? 'check' : 'call', undefined, { meta: {} }).state;
  }
  writeHandArchive(game.dir, state.lastHand);
  saveState(game.dir, state);
}
const files = [path.join(game.dir, 'state.json'), path.join(game.dir, 'hands', 'hand-0002.json')];

const WRITER = `
  import fs from 'node:fs';
  import { saveState, writeHandArchive } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'engine/state.js')).href)};
  const [dir, millis, pause] = process.argv.slice(1);
  const state = JSON.parse(fs.readFileSync(dir + '/state.json', 'utf8'));
  const stop = Date.now() + Number(millis);
  const tally = { saves: 0, failed: {} };
  while (Date.now() < stop) {
    try { saveState(dir, state); writeHandArchive(dir, state.lastHand); tally.saves += 1; }
    catch (error) { tally.failed[error.code] = (tally.failed[error.code] ?? 0) + 1; }
    if (Number(pause)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(pause));
  }
  process.stdout.write(JSON.stringify(tally));
`;
const bump = (into, key) => { into[key] = (into[key] ?? 0) + 1; };
const describe = (stat) => `${stat.isSymbolicLink() ? 'link' : stat.isFile() ? 'file' : stat.isDirectory() ? 'dir' : 'other'}/nlink=${stat.nlink}`;
const look = (file) => { try { return describe(lstatExact(file)); } catch (error) { return error.code; } };

async function withWriter(pause, read) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', WRITER, game.dir, String(SECONDS * 1000), String(pause)],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  let done = false;
  const exited = new Promise((resolve) => child.once('exit', () => { done = true; resolve(); }));
  while (!done) {
    for (let n = 0; n < 200 && !done; n += 1) await read();
    await new Promise((resolve) => setImmediate(resolve));
  }
  await exited;
  return out;
}

// 1b: only the absent answers. How long the name stays unreadable, and what else says at that moment.
async function absent(pause) {
  const events = [];
  let count = 0;
  let looks = 0;
  const writer = await withWriter(pause, () => {
    for (const file of files) {
      looks += 1;
      const exact = look(file);
      if (exact === 'file/nlink=1' || exact === 'file/nlink=0') continue;
      count += 1;
      const from = performance.now();
      let listed;
      try { listed = fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(path.basename(file))).map((name) => name.replace(/\.\d+\.tmp$/, '.tmp')); } catch (error) { listed = error.code; }
      let opened;
      try { fs.closeSync(fs.openSync(file, 'r')); opened = 'ok'; } catch (error) { opened = error.code; }
      let plain;
      try { plain = describe(fs.lstatSync(file)); } catch (error) { plain = error.code; }
      let again = 0;
      let next = look(file);
      while (!next.startsWith('file/') && performance.now() - from < 5000) { next = look(file); again += 1; }
      if (events.length < 20) events.push({ file: path.basename(file), first: exact, listed, opened, plain, ms: +(performance.now() - from).toFixed(2), again, then: next });
    }
  });
  return { phase: 'absent', pause, looks, count, events, writer };
}

// 2: the product's reader, remembering what its last looks said when it answers anything but a full replay.
async function product(pause) {
  const trail = [];
  const note = (text) => { trail.push(text); if (trail.length > 8) trail.shift(); };
  const lib = createReplayLibrary(store, {
    lstat: (file) => {
      try {
        const stat = lstatExact(file);
        note(`${path.basename(String(file))}:${describe(stat)}`);
        return stat;
      } catch (error) { note(`${path.basename(String(file))}:${error.code}`); throw error; }
    },
    openFile: (root, segments, limits) => {
      try {
        const bytes = openContained(root, segments, limits);
        note(`open ${segments.at(-1)}:ok`);
        return bytes;
      } catch (error) { note(`open ${segments.at(-1)}:${error.code}`); throw error; }
    },
  });
  const outcomes = {};
  const examples = {};
  const settle = async (name, work) => {
    trail.length = 0;
    let code;
    try { code = await work(); } catch (error) { code = error.code; }
    bump(outcomes, `${name} ${code}`);
    if (code === 'ok' || code === 'REPLAY_BUSY') return;
    const tail = trail.slice(-3).join(' | ');
    if (Object.keys(examples).length < 12) bump(examples, `${name} ${code}: ${tail}`);
    else if (examples[`${name} ${code}: ${tail}`]) bump(examples, `${name} ${code}: ${tail}`);
  };
  const writer = await withWriter(pause, async () => {
    await settle('readHand', async () => { await lib.readHand(game.gameId, 2); return 'ok'; });
    await settle('listHands', async () => (await lib.listHands(game.gameId)).hands.find((h) => !h.available)?.unavailableCode ?? 'ok');
    await settle('listGames', async () => (await lib.listGames()).games[0].unavailableCode ?? 'ok');
  });
  return { phase: 'product', pause, outcomes, examples, writer };
}

console.log(`PROBE606 env ${JSON.stringify({ platform: process.platform, node: process.version, uv: process.versions.uv, cpus: os.cpus().length })}`);
for (const busy of [true, false]) {
  const burners = busy
    ? os.cpus().map(() => spawn(process.execPath, ['-e', `const stop = Date.now() + ${SECONDS * 4000 + 10000}; while (Date.now() < stop);`], { stdio: 'ignore' }))
    : [];
  try {
    for (const pause of [1, 0, 1]) console.log(`PROBE606 ${JSON.stringify({ busy, ...await absent(pause) })}`);
  } finally { for (const burner of burners) burner.kill(); }
}
fs.rmSync(store, { recursive: true, force: true });
