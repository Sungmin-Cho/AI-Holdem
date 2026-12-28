// What is on record of every analysed tournament, added up (#545 PR-B; tools/lab-service.js `analyses`, GET /api/lab/analyses),
// and the capability the page looks for. The records are the module's own, written by the store; no solve is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { startDrillServer } from '../tools/drill-server.js';
import { writeAnalysis } from '../tools/lab-analysis-store.js';
import { createLabService, LAB_LIMITS } from '../tools/lab-service.js';
import { leaksOf, totalsOf } from '../training/solver/analysis-record.js';
import { plannedRow, pushedRow, solvedRow, unsolvedRow } from './helpers/lab-analysis-rows.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const TOKEN = 'lab-analyses-token';
const idOf = (n) => `${String(n).padStart(8, '0')}-3333-4333-8333-333333333333`;
const [A, B, C, D] = ['6max-100bb-bb-vs-btn-open-v3', '6max-100bb-btn-rfi-v3', '6max-100bb-co-rfi-v3', '6max-100bb-hj-rfi-v3'];
// What the page is offered to choose from, by name (as it was before #545; `threeway` is of #521, `locks` of #487 PR-C, and `tendency`
// where played games are, as here).
const PRESET_KEYS = ['boardCards', 'custom', 'edit', 'exploit', 'fieldIcm', 'flopDepths', 'flopTrees', 'labViews', 'limits', 'limitsVersion', 'lines', 'locks', 'ok', 'pairs', 'positions', 'potTypes', 'preflop', 'pushFold', 'replay', 'seated',
  'stackBb', 'status', 'streetDepths', 'streetTrees', 'streets', 'tendency', 'threeway', 'trainerLog', 'trees'];
const training = (store, name) => path.join(store, '.training', name);
const fileOf = (store, n) => path.join(store, '.training', 'solver', 'analysis', 'v1', `${idOf(n)}.json`);
const ledgerKeys = (store) => (fs.existsSync(training(store, 'grid-exposure-log.json')) ? JSON.parse(fs.readFileSync(training(store, 'grid-exposure-log.json'), 'utf8')).rows.map((row) => row.spotKey).sort() : []);
const measuring = (store) => fs.writeFileSync(training(store, 'drill-session.json'),
  JSON.stringify({ sessionId: '11111111-1111-4111-8111-111111111111', mode: 'assessment', queue: [{}], index: 0, answers: [], pending: null }));

/** A store with a record for each list of rows: the n-th (from one) is game n's. */
function storeWith(games) {
  const store = createOwnedTempDir('lab-analyses');
  fs.mkdirSync(training(store, ''), { recursive: true });
  games.forEach((decisions, k) => writeAnalysis(training(store, ''), { gameId: idOf(k + 1), game: { seats: 6, hands: 20, unreadableHands: k }, decisions,
    meta: { createdAt: '2026-12-27T00:00:00.000Z', updatedAt: '2026-12-27T00:00:00.000Z', savedAt: `2026-12-0${k + 1}T00:00:00.000Z`, solveMs: 1 } }));
  return store;
}
async function serve(t, store, options = {}) {
  const handle = await startDrillServer({ storeDir: store, token: TOKEN, ...options });
  t.after(() => handle.close());
  return async (route, headers = { 'x-drill-token': TOKEN }, method = 'GET') => {
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/${route}`, { method, headers });
    return { status: response.status, ...await response.json() };
  };
}

test('the records of several games are one sum, whatever their decisions are called, and the largest of one game is not named', async (t) => {
  // The same places in both games: a decision's id tells it apart within its game only.
  const games = [
    [solvedRow({ at: 1, loss: 0.1, spotKeys: [A] }), solvedRow({ at: 2, loss: 4, outside: true, spotKeys: [C] }), plannedRow({ at: 3 }), unsolvedRow('deadline', { at: 4 })],
    [solvedRow({ at: 1, loss: 0.2, spotKeys: [A, B] }), pushedRow({ at: 2, loss: 0.7, chosen: 'fold', best: 'allin' }), solvedRow({ at: 3, loss: 0, compared: 1, spotKeys: [D] }), plannedRow({ at: 4, status: 'excluded', reason: 'multiway' })],
  ];
  const store = storeWith(games);
  const call = await serve(t, store);
  const { status, ok, ...answer } = await call('lab/analyses');
  assert.deepEqual([status, ok], [200, true]);
  assert.deepEqual(Object.keys(answer), ['games', 'summary', 'unread', 'rules']);
  assert.equal(answer.rules, '2');
  assert.deepEqual(answer.games, [{ gameId: idOf(1), state: 'ok', savedAt: '2026-12-01T00:00:00.000Z' }, { gameId: idOf(2), state: 'ok', savedAt: '2026-12-02T00:00:00.000Z' }]);
  assert.deepEqual(Object.keys(answer.summary), ['totals', 'leaks', 'unreadableHands']);
  assert.deepEqual([answer.summary.unreadableHands, answer.unread], [1, 0]);
  const { totals, leaks } = answer.summary;
  assert.deepEqual(totals, totalsOf(games.flat()));
  assert.deepEqual([totals.decisions, totals.counted, totals.hypothetical, totals.uncompared, totals.notSolved, totals.pending, totals.excluded.multiway, totals.lossBb.chip], [8, 3, 1, 1, 1, 1, 1, 1]);
  const each = games.map(totalsOf);
  assert.equal(totals.decisions, each[0].decisions + each[1].decisions);
  assert.deepEqual(leaks.street, [{ name: 'preflop', decisions: 1, lossBb: { chip: 0.7, prize: 0.7 } }, { name: 'turn', decisions: 2, lossBb: { chip: 0.3, prize: 0.3 } }]);
  const without = Object.fromEntries(Object.entries(leaksOf(games.flat())).map(([axis, cells]) => [axis, cells.map(({ name, decisions, lossBb }) => ({ name, decisions, lossBb }))]));
  assert.deepEqual(leaks, without);
  assert.equal(JSON.stringify(answer).includes('v3'), false, 'nor is a chart named');
});

test('a chart goes on record for a decision that is in the sum, and for no other', async (t) => {
  const store = storeWith([[solvedRow({ at: 1, loss: 0.1, spotKeys: [A, B] }), solvedRow({ at: 2, loss: 4, outside: true, spotKeys: [C] }), solvedRow({ at: 3, compared: 1, spotKeys: [D] }), plannedRow({ at: 4, status: 'excluded', reason: 'multiway' })],
    [solvedRow({ at: 1, loss: 0.3, spotKeys: [A] })]]);
  const call = await serve(t, store);
  assert.equal((await call('lab/analyses')).status, 200);
  assert.deepEqual(ledgerKeys(store), [A, B].sort(), 'each once, however many decisions it is behind');
  // Records whose values are none of a postflop decision's, or not in the sum, show no chart.
  for (const rows of [[pushedRow({ loss: 0.7 })], [solvedRow({ loss: 4, outside: true, spotKeys: [C] })], [solvedRow({ compared: 1, spotKeys: [D] })], [plannedRow()]]) {
    const other = storeWith([rows]);
    const read = await (await serve(t, other))('lab/analyses');
    assert.equal(read.summary.totals.decisions, 1);
    assert.deepEqual(ledgerKeys(other), []);
  }
});

test('reading what is on record, of one game or of all, writes the two records of charts that were seen and no other file of the store', async (t) => {
  const store = storeWith([[solvedRow({ at: 1, loss: 0.1, spotKeys: [A] })], [pushedRow({ loss: 0.7 })]]);
  const files = () => Object.fromEntries(fs.readdirSync(store, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath ?? entry.path, entry.name)).map((file) => [path.relative(store, file).split(path.sep).join('/'), createHash('sha256').update(fs.readFileSync(file)).digest('hex')]));
  const call = await serve(t, store);
  const changed = async (route) => { const before = files(); assert.equal((await call(route)).status, 200, route); const after = files(); return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((name) => before[name] !== after[name]).sort(); };
  const seen = ['.training/grid-exposure-log.json', '.training/grid-exposures.json'];
  for (const route of ['health', 'lab/presets', `lab/analysis?game=${idOf(2)}`]) assert.deepEqual(await changed(route), [], route);
  assert.deepEqual(await changed('lab/analyses'), seen);
  for (const route of ['lab/analyses', `lab/analysis?game=${idOf(1)}`]) assert.deepEqual(await changed(route), [], `${route}: that chart was seen already`);
  const other = storeWith([[solvedRow({ at: 1, loss: 0.1, spotKeys: [A] })]]);
  const read = await serve(t, other);
  assert.equal((await read(`lab/analysis?game=${idOf(1)}`)).status, 200);
  assert.deepEqual(fs.readdirSync(training(other, '')).filter((name) => !name.startsWith('solver')).sort(), seen.map((name) => name.split('/')[1]));
});

test('a record that cannot be added is told as what it is, and one that is left over is counted', async (t) => {
  const row = () => [solvedRow({ at: 1, loss: 0.1, spotKeys: [A] })];
  const store = storeWith([row(), row(), row(), row(), row()]);
  fs.writeFileSync(fileOf(store, 1), '{');
  fs.writeFileSync(fileOf(store, 2), JSON.stringify({ ...JSON.parse(fs.readFileSync(fileOf(store, 2))), rules: '0' }));
  fs.writeFileSync(fileOf(store, 3), '{"schemaVersion":3}');
  fs.truncateSync(fileOf(store, 4), 8 * 1024 * 1024 + 1);
  const call = await serve(t, store);
  const read = await call('lab/analyses');
  assert.deepEqual(read.games.map(({ state, savedAt }) => [state, savedAt]), [['corrupt', null], ['outdated', null], ['newer', null], ['unavailable', null], ['ok', '2026-12-05T00:00:00.000Z']]);
  assert.deepEqual([read.summary.totals.decisions, read.summary.unreadableHands, read.unread], [1, 4, 0]);
  fs.writeFileSync(fileOf(store, 5), '[]');
  const none = await call('lab/analyses');
  assert.deepEqual([none.games.map(({ state }) => state), none.summary, none.unread], [['corrupt', 'outdated', 'newer', 'unavailable', 'corrupt'], null, 0]);
  const empty = createOwnedTempDir('lab-analyses');
  assert.deepEqual(await (await serve(t, empty))('lab/analyses'), { status: 200, ok: true, games: [], summary: null, unread: 0, rules: '2' });
  // The bounds are the service's; what they leave is said beside a sum that does not have it.
  const three = storeWith([row(), row(), row()]);
  const bounded = await serve(t, three, { labService: createLabService({ storeDir: three, limits: { ...LAB_LIMITS, analyses: { files: 2, bytes: 1e6 } } }) });
  const cut = await bounded('lab/analyses');
  assert.deepEqual([cut.games.length, cut.summary.totals.decisions, cut.unread], [2, 2, 1]);
});

test('the route has one form, is behind the token, and says nothing while a measurement run is open, one that opens as it reads included', async (t) => {
  const store = storeWith([[solvedRow({ loss: 0.1, spotKeys: [A] })], [solvedRow({ loss: 0.2, spotKeys: [B] })]]);
  const call = await serve(t, store);
  assert.equal((await call('lab/analyses', {})).status, 401);
  assert.equal((await call('lab/analyses', { 'x-drill-token': TOKEN, origin: 'http://evil.invalid' })).status, 403);
  for (const query of ['?game=x', `?game=${idOf(1)}`, '?id=flop-1', '?all']) assert.deepEqual([await call(`lab/analyses${query}`)].map(({ status, code }) => [status, code]), [[400, 'USAGE']], query);
  assert.deepEqual([await call('lab/analyses', undefined, 'POST')].map(({ status, code }) => [status, code]), [[404, 'NOT_FOUND']]);
  measuring(store);
  for (const route of ['lab/analyses', 'lab/analyses?game=x']) assert.deepEqual(await call(route), { status: 409, ok: false, code: 'GRID_LOCKED' }, route);
  assert.deepEqual(ledgerKeys(store), []);
  // The first look at the gate is passed; the run opens between two files.
  fs.rmSync(training(store, 'drill-session.json'));
  let files = 0;
  const service = createLabService({ storeDir: store, yieldTurn: async () => { files += 1; if (files === 1) measuring(store); } });
  const late = await serve(t, store, { labService: service });
  assert.deepEqual(await late('lab/analyses'), { status: 409, ok: false, code: 'GRID_LOCKED' });
  assert.deepEqual([files, ledgerKeys(store)], [2, []]);
});

test('the health says labAnalysis where the lab and the replay library are, and nowhere else', async (t) => {
  const store = createOwnedTempDir('lab-analyses');
  const health = async (options) => (await (await serve(t, store, options))('health')).capabilities;
  assert.equal((await health({ health: { capabilities: { labAnalysis: 7 } } })).labAnalysis, 2);
  for (const options of [{ labEnabled: false }, { replayEnabled: false }, { labEnabled: false, replayEnabled: false }]) {
    assert.equal(Object.hasOwn(await health({ ...options, health: { capabilities: { labAnalysis: 1 } } }), 'labAnalysis'), false, JSON.stringify(options));
  }
  // The lab's own choices are what they were: a page that knows them is told nothing new (#545 7.1).
  const presets = await (await serve(t, store))('lab/presets');
  assert.deepEqual(Object.keys(presets).sort(), PRESET_KEYS);
});
