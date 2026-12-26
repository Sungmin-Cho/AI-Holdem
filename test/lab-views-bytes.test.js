// What the lab says without the views is what main says, to the byte (#445 PR-D design 2, 8.3, 12): the HTTP answers of a
// turn or river solve of every turn and river preset tree (node, detail, hand, deal, grade, a first answer, the same again,
// another), the trainer record and the chart views it writes, the list of a played hand's decisions (of mixed streets, and
// while a measurement run is open), a played turn decision's spot made the way it always was, and the trainer's trends.
// Each answer without the new fields is asked for once before and once after the same request with them (both orders),
// and each is compared with what main answered to the same program.
//
// The expected digests (test/fixtures/lab-views-bytes.json) were made by this file on main's code, not on the code under
// test: from a `git archive` of main with this file copied in (and its fixture folder, and test/helpers), run
//   LAB_VIEWS_BYTES_RECORD=1 node --test test/lab-views-bytes.test.js
// which writes the fixture there. On main a request with `extra` or `equity` is refused (USAGE) and changes nothing. Ids
// are fixed (crypto's random bytes and UUIDs are a counter while this file runs), and so are the clocks, the deal seed and
// the thread count: nothing here depends on the machine or the moment. (LAB_VIEWS_BYTES_DUMP=<file> appends each answer as it
// was said, a line each, to tell two runs apart where their digests differ.)
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { createLabService } from '../tools/lab-service.js';
import { startDrillServer } from '../tools/drill-server.js';
import { labGate } from '../tools/drill-cli.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { flopWorkers, openRun } from './helpers/lab-flop-worker.mjs';
import { playScriptedHands } from './helpers/solver-replay-fixture.mjs';
import { HOST_ID } from '../training/solver/from-replay.js';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const FIXTURE = new URL('./fixtures/lab-views-bytes.json', import.meta.url);
const RECORD = process.env.LAB_VIEWS_BYTES_RECORD === '1';
const TOKEN = 'lab-views-bytes-token';
const AT = '2026-12-20T03:00:00.000Z';
const NOW = Date.parse(AT);

// The ids the lab draws (tools/lab-service.js: its spots, solves and questions) and the UUIDs the store draws (a game's id),
// each from a counter of its own: the same on every run, whatever else draws random bytes meanwhile (the drill lock does,
// once each time the gate is passed, and the views pass it more often than main's refusals of them do).
const real = { randomBytes: crypto.randomBytes, randomUUID: crypto.randomUUID };
function fixRandom() {
  let ids = 0;
  let uuids = 0;
  const counted = (label, count, size) => crypto.createHash('sha256').update(`${label} ${count}`).digest().subarray(0, size);
  crypto.randomBytes = (size, callback) => {
    // (Drawn by the lab itself: the frame that called this one is in tools/lab-service.js. The lock, called from deeper
    // down the same stack, draws its own.)
    const caller = (new Error().stack ?? '').split('\n')[2] ?? '';
    if (!/[\\/]tools[\\/]lab-service\.js:/.test(caller) || size > 32) return real.randomBytes(size, callback);
    ids += 1;
    const bytes = Buffer.from(counted('id', ids, size));
    if (callback) { callback(null, bytes); return undefined; }
    return bytes;
  };
  crypto.randomUUID = () => {
    uuids += 1;
    const hex = counted('uuid', uuids, 16).toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  };
  syncBuiltinESMExports();
}
after(() => { Object.assign(crypto, real); syncBuiltinESMExports(); });

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const recorded = RECORD ? { steps: {} } : JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
after(() => { if (RECORD) fs.writeFileSync(FIXTURE, `${JSON.stringify(recorded, null, 2)}\n`); });
/** One answer of the program: on main it is written down, here it is compared with what main said. */
function step(name, text) {
  if (process.env.LAB_VIEWS_BYTES_DUMP) fs.appendFileSync(process.env.LAB_VIEWS_BYTES_DUMP, `${name}\t${text}\n`);
  if (RECORD) { assert.equal(Object.hasOwn(recorded.steps, name), false, `${name} twice`); recorded.steps[name] = { sha256: sha(text), bytes: Buffer.byteLength(text) }; return; }
  const want = recorded.steps[name];
  assert.ok(want, `${name} is in the fixture`);
  assert.deepEqual({ sha256: sha(text), bytes: Buffer.byteLength(text) }, want, `${name}: ${text.slice(0, 400)}`);
}

const stores = createOwnedTempDir('lab-views-bytes');
let storeNo = 0;
const newStore = () => { storeNo += 1; const dir = path.join(stores, `store-${storeNo}`); fs.mkdirSync(dir); return dir; };

async function served(t, { readHand = null } = {}) {
  const store = newStore();
  const solver = flopWorkers({ now: () => 0 });
  const service = createLabService({ storeDir: store, createWorker: solver.createWorker, threads: () => 1, maxThreads: 1, playing: () => false, readHand,
    now: () => NOW, dealSeed: () => 1800054, gate: (dir, options) => labGate(dir, { ...options, clock: () => AT }) });
  t.after(() => service.dispose().catch(() => {}));
  const handle = await startDrillServer({ storeDir: store, token: TOKEN, labService: service });
  t.after(() => handle.close());
  const ask = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/${route}`, { method,
      headers: { 'x-drill-token': TOKEN, connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, text: await response.text() };
  };
  const file = (name) => { const at = path.join(store, '.training', name); return fs.existsSync(at) ? fs.readFileSync(at, 'utf8') : null; };
  return { store, service, ask, file };
}
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const runOpen = (store) => { fs.mkdirSync(path.join(store, '.training'), { recursive: true }); fs.writeFileSync(path.join(store, '.training', 'drill-session.json'), JSON.stringify(openRun())); };

const SPOTS = [
  ['turn', { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'xx', board: ['Ks', '9d', '4c', '7h'] }],
  ['river', { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'] }],
];
const TREES = ['light', 'standard', 'big'];

test('turn and river answers without the views are main\'s, before and after the same request with them, and so are the records they write', async (t) => {
  fixRandom();
  const { ask, file } = await served(t);
  let previous = null;
  for (const [street, spot] of SPOTS) {
    for (const tree of TREES) {
      const name = `${street} ${tree}`;
      const made = await ask('POST', 'spot', { ...spot, tree });
      step(`${name} spot`, made.text);
      const { spotId } = JSON.parse(made.text);
      const started = await ask('POST', 'solve', { spotId, iterations: 3, ...(previous ? { replace: previous } : {}) });
      step(`${name} solve`, started.text);
      const { solveId } = JSON.parse(started.text).solve;
      previous = solveId;
      let status;
      for (;;) {
        const said = JSON.parse((await ask('GET', `solve?id=${solveId}`)).text);
        status = said.solve ?? said;
        if (status.state !== 'running' && status.state !== 'starting') break;
        await sleep(5);
      }
      assert.equal(status.state, 'done', name);
      const { revision } = status;
      // Asked without the views, with them, and without them again: the answers without them are main's, each time.
      const views = async (label, body) => {
        step(`${name} ${label} before`, (await ask('POST', 'node', body)).text);
        const more = await ask('POST', 'node', { ...body, revision, extra: true, equity: true });
        if (!RECORD) {
          assert.equal(more.status, 200, `${name} ${label}: ${more.text.slice(0, 200)}`);
          const said = JSON.parse(more.text);
          assert.ok(said.extra && said.equity !== undefined, `${name} ${label} has the views`);
        }
        step(`${name} ${label} after`, (await ask('POST', 'node', body)).text);
        // And the other order: with them first, on a node not asked for yet (which nothing was kept of).
      };
      await views('root', { solveId, path: [] });
      const root = JSON.parse((await ask('POST', 'node', { solveId, path: [] })).text).node;
      const cls = root.classes[0].cls;
      await views('detail', { solveId, path: [], detail: cls, revision });
      const detail = JSON.parse((await ask('POST', 'node', { solveId, path: [], detail: cls })).text).node.detail;
      await views('hand', { solveId, path: [], side: root.player, hand: detail[0].cards, revision });
      // A node asked for first with the views, then without.
      for (const route of [[0], [1], [0, 0]]) {
        await ask('POST', 'node', { solveId, path: route, revision, extra: true });
        step(`${name} ${JSON.stringify(route)} after the views`, (await ask('POST', 'node', { solveId, path: route })).text);
        step(`${name} ${JSON.stringify(route)} again`, (await ask('POST', 'node', { solveId, path: route, revision })).text);
      }
      // A question, its grade, an answer, the same answer again, another; then the views, and the same again.
      const dealt = await ask('POST', 'deal', { solveId, revision });
      step(`${name} deal`, dealt.text);
      const { question } = JSON.parse(dealt.text);
      step(`${name} grade`, (await ask('POST', 'grade', { solveId, path: question.path, side: question.side, hand: question.hand, action: 0, revision })).text);
      step(`${name} answer`, (await ask('POST', 'answer', { questionId: question.questionId, action: 0 })).text);
      await ask('POST', 'node', { solveId, path: question.path, side: question.side, hand: question.hand, revision, extra: true, equity: true });
      step(`${name} answer again`, (await ask('POST', 'answer', { questionId: question.questionId, action: 0 })).text);
      step(`${name} answer another`, (await ask('POST', 'answer', { questionId: question.questionId, action: 1 })).text);
      step(`${name} trainer record`, file('lab-trainer.json') ?? 'none');
      step(`${name} chart views`, file('grid-exposure-log.json') ?? 'none');
    }
  }
  step('trends', (await ask('POST', 'trainer-history', { period: 'all' })).text);
  step('trends 7d', (await ask('POST', 'trainer-history', { period: '7d' })).text);
  // Nothing is kept apart: no answer here is to a flop's question or a tournament's.
  assert.equal(file('lab-trainer-flop-icm.json'), null);
});

// Tournament spots (#445 PR-C, made from the API): their answers without the views, the question of a page that does not ask
// for its id (`apart`) included, are main's; nothing is recorded. (The question with an id is asked for last, once every
// answer was compared: issuing its id draws an id main never drew.)
const TOURNAMENT = [
  ['icm turn', { ...SPOTS[0][1], tree: 'light', depth: 10, icm: { stacks: [30, 25, 20, 10, 15, 12], payouts: 'sng-50-30-20' } }],
  ['icm river', { ...SPOTS[1][1], tree: 'light', icm: { stacks: [130, 125, 120, 100, 115, 112], payouts: 'sng-50-30-20' } }],
];
test('a tournament turn or river spot\'s answers without the views are main\'s: its question, asked without `apart`, has no id; nothing is recorded', async (t) => {
  fixRandom();
  const { ask, file } = await served(t);
  let previous = null;
  const kept = [];
  for (const [name, spot] of TOURNAMENT) {
    const made = await ask('POST', 'spot', spot);
    step(`${name} spot`, made.text);
    const { spotId } = JSON.parse(made.text);
    const started = await ask('POST', 'solve', { spotId, iterations: 3, ...(previous ? { replace: previous } : {}) });
    step(`${name} solve`, started.text);
    const { solveId } = JSON.parse(started.text).solve;
    previous = solveId;
    let status;
    for (;;) {
      const said = JSON.parse((await ask('GET', `solve?id=${solveId}`)).text);
      status = said.solve ?? said;
      if (status.state !== 'running' && status.state !== 'starting') break;
      await sleep(5);
    }
    assert.equal(status.state, 'done', name);
    const { revision } = status;
    step(`${name} root before`, (await ask('POST', 'node', { solveId, path: [] })).text);
    const more = await ask('POST', 'node', { solveId, path: [], revision, extra: true, equity: true });
    if (!RECORD) assert.equal(more.status, 200, `${name}: ${more.text.slice(0, 200)}`);
    step(`${name} root after`, (await ask('POST', 'node', { solveId, path: [] })).text);
    const dealt = await ask('POST', 'deal', { solveId, side: 0 });
    step(`${name} deal`, dealt.text);
    const { question } = JSON.parse(dealt.text);
    step(`${name} grade`, (await ask('POST', 'grade', { solveId, path: question.path, side: 0, hand: question.hand, action: 0, revision })).text);
    step(`${name} deal with a revision`, (await ask('POST', 'deal', { solveId, side: 1, revision })).text);
    kept.push({ name, solveId, revision });
  }
  step('icm trainer record', file('lab-trainer.json') ?? 'none');
  step('icm trends', (await ask('POST', 'trainer-history', { period: 'all' })).text);
  if (RECORD) return;
  // The page of the lab's views asks for the id: the last solve's question has one, and its answer is kept apart.
  const { solveId, revision } = kept.at(-1);
  const asked = JSON.parse((await ask('POST', 'deal', { solveId, revision, apart: true })).text).question;
  assert.equal(typeof asked.questionId, 'string');
  assert.equal(JSON.parse((await ask('POST', 'answer', { questionId: asked.questionId, action: 0 })).text).recorded, true);
  assert.equal(file('lab-trainer.json'), null);
  assert.equal(JSON.parse(file('lab-trainer-flop-icm.json')).rows.length, 1);
});

test('a played hand\'s list of decisions and a played turn decision\'s spot, asked without `street`, are main\'s; so while a measurement run is open', async (t) => {
  fixRandom();
  const scratch = newStore();
  const game = await playScriptedHands(scratch, { hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: ['Ks', '9d', '4c', '7h', '2s'],
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
      turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } }] });
  // Hand 2 is hand 1 with its turn decision named as no turn decision is: by a flop's name, then by another hand's river's
  // (design dc5 and dd4: the id does not choose the way; the row is not the decision it names).
  const replay = game.replays[0];
  // (The host's own turn decision: the big blind acts first on the turn, and a row of another seat is no host decision at all.)
  const turnAt = replay.actions.findIndex((action) => action.street === 'turn' && action.playerId === HOST_ID && typeof action.decisionId === 'string');
  assert.ok(turnAt >= 0 && replay.actions[turnAt].playerId === HOST_ID, 'the host\'s turn decision is the one renamed');
  const renamed = (id) => { const copy = structuredClone(replay); copy.actions[turnAt].decisionId = id; return copy; };
  const hands = [replay, renamed('d-1-flop-6'), renamed('d-88-river-77')];
  const readHand = async (_gameId, handNo) => ({ replay: hands[handNo - 1] });
  const { store, ask } = await served(t, { readHand });
  const list = await ask('GET', `hand?game=${game.gameId}&hand=1`);
  step('hand list', list.text);
  const { decisions } = JSON.parse(list.text);
  const flop = decisions.find((row) => row.street === 'flop');
  const turn = decisions.find((row) => row.street === 'turn');
  step('hand-spot flop', (await ask('POST', 'hand-spot', { gameId: game.gameId, handNo: 1, decisionId: flop.decisionId })).text);
  step('hand-spot turn wrong tree', (await ask('POST', 'hand-spot', { gameId: game.gameId, handNo: 1, decisionId: turn.decisionId, tree: 'huge' })).text);
  step('hand-spot turn', (await ask('POST', 'hand-spot', { gameId: game.gameId, handNo: 1, decisionId: turn.decisionId, tree: 'light' })).text);
  // A turn row whose id says flop, and one whose id is of another hand's river: what they always were.
  step('hand list named flop', (await ask('GET', `hand?game=${game.gameId}&hand=2`)).text);
  step('hand-spot named flop', (await ask('POST', 'hand-spot', { gameId: game.gameId, handNo: 2, decisionId: 'd-1-flop-6' })).text);
  step('hand-spot named river', (await ask('POST', 'hand-spot', { gameId: game.gameId, handNo: 3, decisionId: 'd-88-river-77' })).text);
  runOpen(store);
  step('hand list in a run', (await ask('GET', `hand?game=${game.gameId}&hand=1`)).text);
  step('hand-spot flop in a run', (await ask('POST', 'hand-spot', { gameId: game.gameId, handNo: 1, decisionId: flop.decisionId })).text);
  step('hand-spot turn wrong tree in a run', (await ask('POST', 'hand-spot', { gameId: game.gameId, handNo: 1, decisionId: turn.decisionId, tree: 'huge' })).text);
  step('hand-spot named flop in a run', (await ask('POST', 'hand-spot', { gameId: game.gameId, handNo: 2, decisionId: 'd-1-flop-6' })).text);
  step('hand-spot named river in a run', (await ask('POST', 'hand-spot', { gameId: game.gameId, handNo: 3, decisionId: 'd-88-river-77' })).text);
});
