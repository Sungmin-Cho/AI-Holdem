// The analysis of a finished tournament over HTTP (#545 PR-A; tools/drill-server.js): the four routes on the study service's own
// listener, their forms, their codes, and the gate everything of it is said behind. The game is a real one in a real store.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { labGate } from '../tools/drill-cli.js';
import { startDrillServer } from '../tools/drill-server.js';
import { createLabService } from '../tools/lab-service.js';
import { createReplayLibrary } from '../tools/replay-library.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { playScriptedHands } from './helpers/solver-replay-fixture.mjs';

const TOKEN = 'lab-analysis-token';
const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
const NO_GAME = '5ff87004-4756-48be-8df1-860bc0d9b2be';
const RUN = 'flop-' + 'a'.repeat(24);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Heads-up, fifteen big blinds against ten: the host folds one hand, then goes all in and is called, and the tournament is over.
const HANDS = [{ hero: 'BTN/SB', holes: { user: ['As', 'Ad'], p1: ['Qh', '3h'] }, board: BOARD, script: { preflop: { 'BTN/SB': [['fold']] } } },
  { hero: 'BTN/SB', holes: { user: ['As', 'Ad'], p1: ['Qh', '3h'] }, board: BOARD, script: { preflop: { 'BTN/SB': [['raise', 1500]], BB: [['call']] } } }];
const TOURNAMENT = { aiCount: 1, startStack: 1000, blinds0: [50, 100], stacks: { user: 1500, p1: 1000 }, hands: HANDS };

async function serve(t, options = {}) {
  const storeDir = createOwnedTempDir('lab-analysis-api');
  const { gameId } = await playScriptedHands(storeDir, options.game ?? TOURNAMENT);
  const handle = await startDrillServer({ storeDir, token: TOKEN, ...(typeof options.server === 'function' ? options.server(storeDir) : options.server) });
  t.after(() => handle.close());
  const call = async (method, route, body, headers = { 'x-drill-token': TOKEN }) => {
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/${route}`, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, ...await response.json() };
  };
  const over = async (run) => { let last = run; for (let k = 0; last.state === 'running'; k += 1) { assert.ok(k < 3000, 'the run ends'); await sleep(10); last = (await call('GET', `analysis-run?id=${run.id}`)).run; } return last; };
  return { storeDir, gameId, call, over, port: handle.port };
}
const measuring = (store) => fs.writeFileSync(path.join(store, '.training', 'drill-session.json'),
  JSON.stringify({ sessionId: '11111111-1111-4111-8111-111111111111', mode: 'assessment', queue: [{}], index: 0, answers: [], pending: null }));

test('a finished tournament of the store is analysed over HTTP: started, followed, read, told as it ended', async (t) => {
  const { gameId, call, over, storeDir } = await serve(t);
  assert.deepEqual(await call('GET', `analysis?game=${gameId}`), { status: 200, ok: true, analysis: null, summary: null, terms: null, rules: '2', run: null });
  const started = await call('POST', 'analysis-start', { gameId });
  assert.equal(started.status, 200);
  assert.deepEqual(Object.keys(started.run), ['id', 'gameId', 'state', 'code', 'done', 'total', 'current']);
  const done = await over(started.run);
  assert.deepEqual([done.state, done.done, done.total], ['done', 2, 2]);
  const read = await call('GET', `analysis?game=${gameId}`);
  assert.deepEqual(read.analysis.decisions.map((row) => [row.id, row.status, row.value?.chosen.kind, row.value?.best.kind]), [['1:0', 'solved', 'fold', 'allin'], ['2:0', 'solved', 'allin', 'allin']]);
  assert.ok(read.analysis.decisions[0].value.lossBb.chip > 1, 'aces folded');
  assert.deepEqual(read.analysis.decisions[0].measured.stacks.played, [1500, 1000]);
  assert.equal(read.summary.totals.lossBb.chip, read.analysis.decisions[0].value.lossBb.chip);
  assert.deepEqual(read.analysis.game, { seats: 2, hands: 2, unreadableHands: 0 });
  assert.equal(JSON.stringify(read).includes('Qh'), false, 'the cards of the other seat, shown as they were, are not in it');
  assert.equal(fs.readFileSync(path.join(storeDir, '.training', 'solver', 'analysis', 'v1', `${gameId}.json`), 'utf8').includes('Qh'), false);
  assert.deepEqual((await call('POST', 'analysis-stop', { solveId: done.id })).run, done);
});

test('a start whose lock could not be let go once it was answered is a start: the page has its run, and it goes on', async (t) => {
  let left = 0;
  const gate = async (...args) => { const answer = await labGate(...args); if (left > 0) { left -= 1; if (left === 0) throw Object.assign(new Error('the lock stays'), { code: 'EIO' }); } return answer; };
  const { gameId, call, over } = await serve(t, { server: (storeDir) => {
    const library = createReplayLibrary(storeDir);
    return { labService: createLabService({ storeDir, gate, readGame: (game, { signal }) => library.readReportGame(game, { budget: { used: 0, limit: library.reportReadBytes }, signal }), readTerms: (game) => library.readTournamentTerms(game) }) };
  } });
  // The route looks at the gate as the request comes; the run is made in the start's own third hold.
  left = 4;
  const started = await call('POST', 'analysis-start', { gameId });
  assert.deepEqual([started.status, started.run?.state, left], [200, 'running', 0]);
  assert.deepEqual([(await over(started.run)).state, (await call('GET', `analysis?game=${gameId}`)).summary.totals.counted], ['done', 2]);
});

test('the four routes are behind the token and the same-origin check, and take these forms and no others', async (t) => {
  const { gameId, call } = await serve(t);
  const ROUTES = [['GET', `analysis?game=${gameId}`], ['GET', `analysis-run?id=${RUN}`], ['POST', 'analysis-start', { gameId }], ['POST', 'analysis-stop', { solveId: RUN }]];
  for (const [method, route, body] of ROUTES) {
    assert.equal((await call(method, route, body, {})).status, 401, route);
    assert.equal((await call(method, route, body, { 'x-drill-token': TOKEN, origin: 'http://evil.invalid' })).status, 403, route);
  }
  for (const [method, route, body] of [['GET', 'analysis'], ['GET', `analysis?game=${gameId}&game=${gameId}`], ['GET', `analysis?game=${RUN}`], ['GET', 'analysis-run'], ['GET', 'analysis-run?id=run'],
    ['POST', 'analysis-start', {}], ['POST', 'analysis-start', { gameId, seed: 1 }], ['POST', 'analysis-start', { gameId, replace: 'x' }], ['POST', `analysis-start?spotId=${RUN}`, { gameId }],
    ['POST', 'analysis-start', { gameId: RUN }], ['POST', 'analysis-stop', { id: RUN }], ['POST', 'analysis-stop', { solveId: 7 }]]) {
    assert.deepEqual([await call(method, route, body)].map(({ status, code }) => [status, code]), [[400, 'USAGE']], `${method} ${route} ${JSON.stringify(body)}`);
  }
  for (const [method, route, body, status, code] of [['GET', `analysis-run?id=${RUN}`, undefined, 404, 'LAB_NOT_FOUND'], ['POST', 'analysis-stop', { solveId: RUN }, 404, 'LAB_NOT_FOUND'],
    ['GET', 'analysis?game=..%2F..%2Fstate', undefined, 404, 'NOT_FOUND'], ['POST', 'analysis-start', { gameId: NO_GAME }, 404, 'REPLAY_NOT_FOUND'], ['POST', 'analysis-start', { gameId: 'abc' }, 404, 'NOT_FOUND'], ['GET', 'analysis?game=abc', undefined, 404, 'NOT_FOUND'], ['POST', 'analysis', { gameId }, 404, 'NOT_FOUND'], ['GET', 'analysis-start', undefined, 404, 'NOT_FOUND']]) {
    assert.deepEqual([await call(method, route, body)].map((answer) => [answer.status, answer.code]), [[status, code]], `${method} ${route}`);
  }
});

test('while a measurement run is open every one of them says so, whatever it asks', async (t) => {
  const { gameId, call, over, storeDir } = await serve(t);
  const done = await over((await call('POST', 'analysis-start', { gameId })).run);
  const file = path.join(storeDir, '.training', 'solver', 'analysis', 'v1', `${gameId}.json`);
  const kept = fs.readFileSync(file);
  measuring(storeDir);
  for (const [method, route, body] of [['GET', `analysis?game=${gameId}`], ['GET', `analysis?game=${NO_GAME}`], ['GET', 'analysis'], ['GET', `analysis-run?id=${done.id}`], ['GET', `analysis-run?id=${RUN}`],
    ['POST', 'analysis-start', { gameId }], ['POST', 'analysis-start', { gameId: NO_GAME }], ['POST', 'analysis-start', {}], ['POST', 'analysis-stop', { solveId: done.id }], ['POST', 'analysis-stop', { solveId: RUN }]]) {
    assert.deepEqual(await call(method, route, body), { status: 409, ok: false, code: 'GRID_LOCKED' }, `${method} ${route} ${JSON.stringify(body)}`);
  }
  assert.ok(fs.readFileSync(file).equals(kept));
  assert.equal(fs.existsSync(path.join(storeDir, '.training', 'grid-exposure-log.json')), false);
});

test('a stop that comes while a measurement run is open is told so and is done all the same', async (t) => {
  // A solver that never says anything: the run goes on until it is ended.
  const threads = [];
  const silent = () => { const thread = Object.assign(new EventEmitter(), { terminated: 0, postMessage() {}, unref() {}, terminate() { thread.terminated += 1; return Promise.resolve(); } }); threads.push(thread); return thread; };
  const { gameId, call, storeDir } = await serve(t, { server: (store) => {
    const library = createReplayLibrary(store);
    return { labService: createLabService({ storeDir: store, makeAnalysisThread: silent, readGame: (game, { signal }) => library.readReportGame(game, { budget: { used: 0, limit: library.reportReadBytes }, signal }), readTerms: (game) => library.readTournamentTerms(game) }) };
  } });
  const { run } = await call('POST', 'analysis-start', { gameId });
  for (let k = 0; threads.length === 0; k += 1) { assert.ok(k < 3000, 'the solve begins'); await sleep(10); }
  measuring(storeDir);
  assert.deepEqual(await call('POST', 'analysis-stop', { solveId: run.id }), { status: 409, ok: false, code: 'GRID_LOCKED' });
  fs.rmSync(path.join(storeDir, '.training', 'drill-session.json'));
  const { run: after } = await call('GET', `analysis-run?id=${run.id}`);
  assert.deepEqual([after.state, after.code, threads.length], ['stopped', 'USER', 1]);
  assert.ok(threads[0].terminated > 0, 'and its solver is ended');
});

test('a game that is not a finished tournament is refused, and without the replay library there is none', async (t) => {
  const cash = await serve(t, { game: { hands: [{ hero: 'BTN', board: BOARD }] } });
  assert.deepEqual([await cash.call('POST', 'analysis-start', { gameId: cash.gameId })].map(({ status, code }) => [status, code]), [[409, 'LAB_ANALYSIS_UNSUPPORTED']]);
  const running = await serve(t, { game: { ...TOURNAMENT, hands: HANDS.slice(0, 1) } });
  assert.equal((await running.call('POST', 'analysis-start', { gameId: running.gameId })).code, 'LAB_ANALYSIS_UNSUPPORTED');
  const bare = await serve(t, { server: { replayEnabled: false } });
  assert.deepEqual([await bare.call('POST', 'analysis-start', { gameId: bare.gameId })].map(({ status, code }) => [status, code]), [[404, 'NOT_FOUND']]);
});
