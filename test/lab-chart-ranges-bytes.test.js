// What the lab says of spots whose ranges come from the chart, and of everything else a request without a preflop solve's ranges can ask, is what
// it said before there was such a solve to ask for (#498 PR-C3, DESIGN §14.4.7 S1): preset spots of every table size, kind of pot and street (a
// flop spot whose largest weight is not 1 in the chart among them), of other depths, with an ante and in prize money, their editor and an edit, their
// refusals (a body without one of the fields that are always required), a played hand's two lists and its spots (a two-seat table's refusal, an ante
// hand's), a node of a finished preflop solve, and the presets asked for with nothing or with another value.
//
// The expected digests (test/fixtures/lab-chart-ranges-bytes.json) were made by this file on the code before that change, not on the code under
// test: from a copy of that commit with this file, test/helpers and the fixture folder copied in, run
//   LAB_CHART_BYTES_RECORD=1 node --test test/lab-chart-ranges-bytes.test.js
// which writes the fixture there. Ids are left out (each is named by its place), and the clock, the deal seed, the machine's memory and its threads
// are fixed. (LAB_CHART_BYTES_DUMP=<file> appends each answer as it was said, to tell two runs apart where their digests differ.)
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createLabService } from '../tools/lab-service.js';
import { startDrillServer } from '../tools/drill-server.js';
import { labGate } from '../tools/drill-cli.js';
import { positionPairs, presetOptions } from '../training/solver/presets.js';
import { HOST_ID } from '../training/solver/from-replay.js';
import { LAB_EQR } from '../training/preflop-solver/request.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { flopWorkers } from './helpers/lab-flop-worker.mjs';
import { writeCrafted } from './helpers/preflop-crafted.mjs';
import { playScriptedHands } from './helpers/solver-replay-fixture.mjs';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const FIXTURE = new URL('./fixtures/lab-chart-ranges-bytes.json', import.meta.url);
const RECORD = process.env.LAB_CHART_BYTES_RECORD === '1';
const TOKEN = 'lab-chart-bytes-token';
const AT = '2026-12-28T03:00:00.000Z';
const GIB = 1024 ** 3;
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const recorded = RECORD ? { steps: {} } : JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
after(() => { if (RECORD) fs.writeFileSync(FIXTURE, `${JSON.stringify(recorded, null, 2)}\n`); });
/** One answer: before the change it is written down, here it is compared with what was said then. */
function step(name, { status, text }) {
  const said = `${status} ${text.replace(/"((?:flop-|preflop-)?)[0-9a-f]{24}"/g, '"$1id"').replace(/"gameId":"[0-9a-f-]{36}"/g, '"gameId":"game"')}`;
  if (process.env.LAB_CHART_BYTES_DUMP) fs.appendFileSync(process.env.LAB_CHART_BYTES_DUMP, `${name}\t${said}\n`);
  const got = { sha256: sha(said), bytes: Buffer.byteLength(said) };
  if (RECORD) { assert.equal(Object.hasOwn(recorded.steps, name), false, `${name} twice`); recorded.steps[name] = got; return; }
  assert.ok(recorded.steps[name], `${name} is in the fixture`);
  assert.deepEqual(got, recorded.steps[name], `${name}: ${said.slice(0, 400)}`);
}

const stores = createOwnedTempDir('lab-chart-bytes');
const newStore = () => fs.mkdtempSync(path.join(stores, 'store-'));
async function served(t, options = {}) {
  const store = newStore();
  const cache = newStore();
  const solver = flopWorkers({ now: () => 0 });
  const service = createLabService({ storeDir: store, createWorker: solver.createWorker, threads: () => 2, maxThreads: 4, playing: () => false, memory: () => 4 * GIB, totalMemory: () => 16 * GIB,
    now: () => Date.parse(AT), dealSeed: () => 498, gate: (dir, hooks) => labGate(dir, { ...hooks, clock: () => AT }), preflopCacheDir: cache, pushFoldTablesDir: newStore(), ...options });
  t.after(() => service.dispose().catch(() => {}));
  const handle = await startDrillServer({ storeDir: store, token: TOKEN, labService: service });
  t.after(() => handle.close());
  const ask = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/${route}`, { method,
      headers: { 'x-drill-token': TOKEN, connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, text: await response.text() };
  };
  return { ask, cache };
}

const BOARD = { flop: ['Ks', '8h', '3d'], turn: ['Ks', '8h', '3d', '7c'], river: ['Ks', '8h', '3d', '7c', '7d'] };
const LINES = ['xx', 'bet33-call', 'bet75-call'];
const SPOT = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', board: BOARD.turn, flopLine: 'xx', tree: 'light' };

test('S1: preset spots of the chart, of every table size, kind of pot and street, their editor, an edit and their refusals are what they were', async (t) => {
  const { ask } = await served(t);
  let k = 0;
  for (const seated of [3, 4, 5, 6, 7, 8, 9]) for (const potType of ['srp', '3bp']) for (const street of ['flop', 'turn', 'river']) {
    const pairs = positionPairs(seated);
    const { opener, defender } = pairs[(k * 5) % pairs.length];
    const flop = street === 'flop';
    const body = { seated, potType, opener, defender, street, board: BOARD[street], ...(flop ? {} : { flopLine: LINES[k % 3] }), ...(street === 'river' ? { turnLine: LINES[(k + 1) % 3] } : {}), tree: flop ? 'minimal' : ['light', 'standard'][k % 2] };
    step(`preset ${seated} ${potType} ${street}`, await ask('POST', 'spot', body));
    if (k % 4 === 0) step(`preset ${seated} ${potType} ${street} 20BB${flop ? '' : ' ante'}`, await ask('POST', 'spot', { ...body, depth: 20, ...(flop ? {} : { ante: 'bb' }) }));
    if (k % 7 === 0) step(`preset ${seated} ${potType} ${street} prizes`, await ask('POST', 'spot', { ...body, depth: 60, icm: { stacks: presetOptions().positions[seated].map((position, i) => (position === opener || position === defender ? 60 : 45 + i)), payouts: 'sng-50-30-20' } }));
    k += 1;
  }
  for (const [name, body] of Object.entries({ turn: SPOT, flop: { ...SPOT, street: 'flop', board: BOARD.flop, flopLine: undefined, tree: 'minimal', depth: 10 } })) {
    const made = await ask('POST', 'spot', body);
    step(`editor ${name} spot`, made);
    const { spotId, spec } = JSON.parse(made.text);
    step(`editor ${name} ranges`, await ask('POST', 'spot-ranges', { spotId }));
    step(`editor ${name} edit`, await ask('POST', 'spot-edit', { spotId, ranges: [spec.ranges[0], { AA: 1, KQs: 0.5 }] }));
    step(`editor ${name} estimate`, await ask('POST', 'estimate', { spotId }));
  }
  for (const field of ['seated', 'potType', 'opener', 'defender', 'street', 'flopLine']) { const { [field]: _gone, ...rest } = SPOT; step(`without ${field}`, await ask('POST', 'spot', rest)); }
  for (const [name, more] of Object.entries({ 'two seats': { seated: 2 }, 'an unknown tree': { tree: 'oak' }, 'a depth there is none of': { depth: 33 }, 'an unknown field': { history: '0r230' }, 'a board of three cards': { board: BOARD.flop }, 'a card twice': { board: ['Ks', 'Ks', '3d', '7c'] },
    'no stack behind the line': { depth: 5, flopLine: 'bet75-call' }, 'a pair the chart has not': { opener: 'BB', defender: 'BTN' } })) step(`refused: ${name}`, await ask('POST', 'spot', { ...SPOT, ...more }));
});

test('S1: a played hand\'s lists and its spots without a solve\'s ranges are what they were: a six-seat table\'s, a two-seat table\'s, and an ante hand\'s, refused and taken', async (t) => {
  const script = { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] }, turn: { BB: [['check']], BTN: [['check']] }, river: { BB: [['check']], BTN: [['raise', 200]] } };
  const two = { preflop: { 'BTN/SB': [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], 'BTN/SB': [['raise', 90]] }, turn: { BB: [['check']], 'BTN/SB': [['check']] }, river: { BB: [['check']], 'BTN/SB': [['check']] } };
  const board = ['Ks', '9d', '4c', '7h', '2s'];
  const holes = { user: ['As', 'Kd'] };
  const games = {
    six: await playScriptedHands(newStore(), { startStack: 2000, hands: [{ hero: 'BTN', holes, board, script }] }),
    two: await playScriptedHands(newStore(), { aiCount: 1, startStack: 2000, hands: [{ hero: 'BTN/SB', holes, board, script: two }] }),
    ante: await playScriptedHands(newStore(), { aiCount: 1, startStack: 2000, ante: 100, hands: [{ hero: 'BTN/SB', holes, board, script: two }] }),
    'ante at six seats': await playScriptedHands(newStore(), { startStack: 2000, ante: 100, hands: [{ hero: 'BTN', holes, board, script }] }),
    'ante, too shallow': await playScriptedHands(newStore(), { startStack: 1000, ante: 100, hands: [{ hero: 'BTN', holes, board, script }] }),
  };
  const { ask } = await served(t, { readHand: async (gameId, handNo) => ({ replay: Object.values(games).find((game) => game.gameId === gameId).replays[handNo - 1], game: { mode: 'cash-training' } }) });
  for (const [name, { gameId, replays }] of Object.entries(games)) {
    step(`${name}: the list`, await ask('GET', `hand?game=${gameId}&hand=1`));
    step(`${name}: the flop's list`, await ask('GET', `hand?game=${gameId}&hand=1&street=flop`));
    for (const { street, decisionId } of replays[0].actions.filter((action) => action.playerId === HOST_ID && action.street !== 'preflop')) {
      const body = { gameId, handNo: 1, decisionId, tree: street === 'flop' ? 'minimal' : 'light', ...(street === 'flop' ? { street } : {}) };
      step(`${name}: ${street} ${decisionId}`, await ask('POST', 'hand-spot', body));
      if (name.startsWith('ante')) step(`${name}, asked for: ${street} ${decisionId}`, await ask('POST', 'hand-spot', { ...body, ante: true }));
    }
    if (name.startsWith('ante')) for (const query of ['&ante=1', '&street=flop&ante=1']) step(`${name}: the list${query}`, await ask('GET', `hand?game=${gameId}&hand=1${query}`));
  }
});

test('S1: a node of a finished preflop solve and the presets, asked for as before, are what they were', async (t) => {
  const { ask, cache } = await served(t);
  const body = { seats: 3, stacksBb: [40, 30, 25], anteBbPercent: 100, payouts: null };
  writeCrafted(cache, body);
  const { preflop: { solveId } } = JSON.parse((await ask('POST', 'preflop-solve', body)).text);
  step('the solve', await ask('GET', `preflop-solve?id=${solveId}`));
  for (const node of [0, 1, 2]) step(`node ${node}`, await ask('POST', 'preflop-node', { id: solveId, node }));
  for (const query of ['', '?solvedRanges=0', '?solvedRanges=', '?other=1']) {
    // (The preflop tables a request may name are said since #498 PR-C2: they are taken out by name, and the rest is what it was.)
    const { status, text } = await ask('GET', `presets${query}`);
    const tables = `,"eqr":${JSON.stringify(LAB_EQR)}`;
    assert.equal(text.split(tables).length, 2, 'the tables are said once');
    step(`presets${query}`, { status, text: text.replace(tables, '') });
  }
});
