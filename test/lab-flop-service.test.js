// The lab service and its HTTP routes for a flop spot (#445). While a measurement run is open, whatever is asked about a
// flop solve is GRID_LOCKED, to the byte the same for one solve as for another; otherwise it is what a turn or river
// solve says. And what the flop alone has: settings, an estimate, a queue that does not hold a request for ever, a game
// that is looked for on a timer, a failed child that is let go of.
// The solver is the child's own job in this process, on stand-in kernel workers (test/helpers/lab-flop-worker.mjs).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createLabService, LAB_LIMITS, LIMITS_VERSION } from '../tools/lab-service.js';
import { createLibraryStore } from '../tools/library-store.js';
import { createPushFoldLab, PUSHFOLD_LIMITS } from '../tools/pushfold-lab-service.js';
import { startDrillServer } from '../tools/drill-server.js';
import { labGate } from '../tools/drill-cli.js';
import { createSelfCheck } from '../tools/study-self-check.js';
import { CHILD_BYTES } from '../tools/lab-solver-job.js';
import { solverMemory } from '../tools/solver-resources.js';
import { FLOP_MAX_ACTIONS, flopBytes, perIterationMs } from '../training/solver/flop-limits.js';
import { estimateKernelBytes } from '../training/solver/kernel-split.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { flopWorkers, openRun } from './helpers/lab-flop-worker.mjs';
import { pipelined } from './helpers/pipelined.mjs';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));
const unhandled = [];
process.on('unhandledRejection', (reason) => { unhandled.push(reason); });

const TOKEN = 'lab-flop-token';
const FLOP = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'flop', board: ['Ks', '9d', '4c'], tree: 'minimal', depth: 5 };
const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' };
const KEYS = ['6max-100bb-btn-rfi-v3', '6max-100bb-bb-vs-btn-open-v3'];
// The same spot and tree with ranges that converge within 16 iterations and with ranges that do not.
const QUICK = [{ AA: 1 }, { KK: 1 }];
const SLOW = [{ AA: 1, KQs: 1, T9s: 1, '87s': 1, A5s: 1, QJs: 1 }, { QQ: 1, AKo: 1, JTs: 1, 99: 1, '98s': 1, KJo: 1 }];
const GIB = 1024 ** 3;

const training = (store, name) => path.join(store, '.training', name);
const ledger = (store) => (fs.existsSync(training(store, 'grid-exposure-log.json')) ? JSON.parse(fs.readFileSync(training(store, 'grid-exposure-log.json'), 'utf8')).rows : []);
const session = (store, value) => { fs.mkdirSync(path.join(store, '.training'), { recursive: true }); if (value === null) fs.rmSync(training(store, 'drill-session.json'), { force: true }); else fs.writeFileSync(training(store, 'drill-session.json'), JSON.stringify(value)); };
const codeOf = async (promise) => { try { await promise; return null; } catch (error) { return error.code ?? String(error); } };
const errorOrNot = async (promise) => { try { return { code: null, value: await promise }; } catch (error) { return { code: error.code ?? String(error) }; } };
const errorOf = async (promise) => { try { await promise; } catch (error) { return error; } throw new Error('nothing was refused'); };
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(found, what = 'it happens') { for (let k = 0; k < 4000; k += 1) { const got = await found(); if (got) return got; await sleep(2); } throw new Error(`not in time: ${what}`); }
const locked = (store) => fs.existsSync(training(store, 'drill.lock.d'));

// One private directory for the whole file: on Windows each `createOwnedTempDir` starts a PowerShell to set the directory's
// access list, and these tests make a hundred stores and more. Nothing in the lab or in its store reads who owns a
// directory or what it allows, so every store is a new plain directory inside this one. The fixtures remove it, and all
// of them with it, after the file's tests.
const stores = createOwnedTempDir('lab-flop');
const newStore = () => fs.mkdtempSync(path.join(stores, 'store-'));
/** A precomputed library with nothing in it (#577): with one, the service has the library's routes too. */
const emptyLibrary = () => ({ store: createLibraryStore({ dir: path.join(newStore(), 'library') }), codeSame: () => true });

/** A lab on a store of its own, its solver in this process. `said` is what it was given to send, as it was given. */
function lab(t, { workers = {}, ...options } = {}) {
  const store = options.store ?? newStore();
  const solver = flopWorkers(workers);
  const service = createLabService({ storeDir: store, createWorker: solver.createWorker, threads: () => 2, playing: () => false, maxThreads: 8, ...options });
  t.after(() => service.dispose().catch(() => {}));
  const said = [];
  const send = Object.assign((payload) => { said.push({ payload: structuredClone(payload), locked: locked(store) }); },
    { refuse: (error) => { said.push({ code: error.code, locked: locked(store), error }); } });
  const spot = async (ranges = QUICK, over = {}) => {
    const { spotId } = await service.spot({ ...FLOP, ...over }, () => {});
    return ranges ? (await service.editSpot({ spotId, ranges }, () => {})).spotId : spotId;
  };
  /** Solves to the end and gives the last status. */
  const solved = async (spotId, options = {}) => {
    const { solveId } = await service.solve({ spotId, ...options });
    return until(async () => { const status = await service.status(solveId); return status.state === 'running' || status.state === 'starting' ? null : status; }, 'the solve ends');
  };
  return { store, service, made: solver.made, said, send, spot, solved };
}
/**
 * The limits of a lab whose solve a test means to have let go of: the product's long idle time until the test says
 * otherwise. The lab reads its limits at each request, so setting `idleMs` once `solved` has returned makes the
 * requests after it the ones the short time counts from, and a slow machine's wait for the solve cannot lose it (#554).
 */
const ownLimits = (more = {}) => ({ ...LAB_LIMITS, ...more });
/** The same behind the study server; `ask` gives the status and the body's text. */
async function served(t, options) {
  const it = lab(t, options);
  const handle = await startDrillServer({ storeDir: it.store, token: TOKEN, labService: it.service, labLibrary: options?.library ?? null });
  t.after(() => handle.close());
  const ask = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/${route}`, { method, headers: { 'x-drill-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, type: response.headers.get('content-type'), text: await response.text() };
  };
  const json = async (...args) => { const { status, text } = await ask(...args); return { status, ...JSON.parse(text) }; };
  return { ...it, ask, json, port: handle.port, close: () => handle.close() };
}

// Requests that name a flop and are not as they should be: refused before the lab looks at anything.
const misspoken = ({ spotId, solveId }) => [
  ['GET', `solve?id=${solveId}0`], ['GET', `solve?id=${solveId}&id=${solveId}`], ['GET', `pushfold-solve?id=${solveId}`],
  ['POST', 'estimate', { spotId, threads: 0 }], ['POST', 'estimate', { spotId, more: 1 }], ['POST', 'solve', { spotId, iterations: 0 }], ['POST', 'solve', { spotId, memoryShare: '0.5' }],
  ['POST', 'solve', { spotId: 'a'.repeat(24), replace: `${solveId}0` }], ['POST', 'node', { solveId, path: [], revision: 0 }], ['POST', 'node', { solveId, path: [], hand: ['Ah', 'Ad'] }],
  ['POST', 'node', { solveId }], ['POST', 'deal', { solveId, side: 2 }], ['POST', 'grade', { solveId, path: [] }], ['POST', 'stop', { solveId, now: true }],
  ['POST', 'spot-ranges', { spotId, side: 0 }], ['POST', 'spot-edit', { spotId, ranges: [{ AA: 1 }] }], ['POST', 'spot-edit', { spotId, ranges: [{ AA: 2 }, { KK: 1 }] }],
  ['POST', 'spot', { ...FLOP, depth: 0 }], ['POST', 'spot', { street: 'flop' }], ['POST', 'pushfold-stop', { id: solveId }], ['POST', 'pushfold-node', { id: solveId, key: 'x' }],
  // Named in the query of a POST, by the street of a GET, by a key, deep inside, twice.
  ['POST', `node?solveId=${solveId}`, { path: [] }], ['POST', `solve?spotId=${spotId}`, {}], ['POST', 'solve?street=flop', {}], ['GET', 'solve?street=flop'], ['GET', `hand?game=${solveId}`],
  ['POST', 'solve', { [solveId]: 1 }], ['POST', 'node', { solveId: 'a'.repeat(24), path: [[solveId]] }], ['POST', 'spot-edit', { spotId: 'a'.repeat(24), ranges: [{ AA: 1 }, { AA: { x: spotId } }] }],
  ['GET', `solve?id=${'a'.repeat(24)}&id=${solveId}`],
  // Named beside what a request is about, where no route has a use for it: in a hand's names, or by a name of its own.
  ['POST', 'hand-spot', { gameId: 'g', handNo: 1, decisionId: solveId }], ['POST', 'hand-spot', { gameId: solveId, handNo: 1, decisionId: 'd1' }],
  ['POST', `hand-spot?x=${solveId}`, { gameId: 'g', handNo: 1, decisionId: 'd1' }], ['GET', `hand?game=g&hand=1&x=${solveId}`],
  ['GET', `presets?x=${solveId}`], ['GET', `gate?x=${solveId}`], ['GET', `gate?${solveId}=1`], ['POST', `trainer-history?x=${solveId}`, { period: 'all' }],
  ['GET', `solve?id=${'a'.repeat(24)}&x=${solveId}`], ['POST', `stop?x=${solveId}`, { solveId: 'a'.repeat(24) }], ['POST', `solve?x=${solveId}`, { spotId: 'a'.repeat(24) }],
  ['POST', `icm?x=${solveId}`, { stacks: [10, 10], payouts: [100, 0] }], ['POST', `pushfold-stop?x=${solveId}`, { id: 'a'.repeat(24) }],
];
// Bodies that can be read and are not an object, and name a flop (or the query does).
const shapeless = ({ spotId, solveId }) => [['POST', 'estimate', [{ spotId }]], ['POST', 'stop', solveId], ['POST', 'node', [[solveId]]], ['POST', `estimate?spotId=${spotId}`, [1]], ['POST', `stop?solveId=${solveId}`, 7]];
/** Requests for another solve in the place of the flop's, which they name: the live one, and one that is not there. `river` is a river spot. */
const mixed = ({ solveId, river }) => [
  ['POST', 'solve', { spotId: river, replace: solveId, iterations: 1 }], ['POST', 'solve', { spotId: river, replace: `flop-${'e'.repeat(24)}`, iterations: 1 }],
  ['POST', 'pushfold-solve', { seats: 2, stacksBb: [10, 10], ante: false, payouts: null, replace: solveId }], ['POST', 'pushfold-solve', { seats: 2, stacksBb: [10, 10], ante: false, payouts: null, replace: `flop-${'e'.repeat(24)}` }],
];

// ---------------------------------------------------------------- the measurement run (the design's §6.1)
test('during a measurement run every flop response is the same bytes for a solve that converged and one that did not', async (t) => {
  const answered = [];
  // Asked for 30 iterations: the one has converged at the first measurement (the 20th) and stops there, the other has not by the last.
  const [early, late] = [[{ AA: 1 }, { AA: 1 }], [{ KQs: 1, A5s: 1, QJs: 1 }, { QQ: 1, JTs: 1 }]];
  for (const [label, ranges, options] of [['converged', early, {}], ['not converged', late, {}], ['still running', late, { running: true }]]) {
    const { store, ask, service, made, spot, solved } = await served(t);
    const river = (await service.spot(RIVER, () => {})).spotId;
    const spotId = await spot(ranges, { depth: 10 });
    let status;
    if (options.running) {
      status = await service.solve({ spotId, iterations: 1000 });
      await until(async () => (await service.status(status.solveId)).state === 'running');
    } else status = await solved(spotId, { iterations: 30 });
    if (label === 'converged') assert.deepEqual([status.state, status.converged, status.stopped, status.iteration, status.target], ['done', true, 'goal', 20, 30], label);
    if (label === 'not converged') assert.deepEqual([status.state, status.converged, status.stopped, status.iteration, status.target], ['done', false, 'target', 30, 30], label);
    const { solveId } = status;
    const revision = status.revision ?? 7;
    const posted = made[0].posted.length;
    const rows = ledger(store).length;
    session(store, openRun());
    const node = (more) => ['POST', 'node', { solveId, path: [], ...more }];
    const asked = [
      ['GET', `solve?id=${solveId}`], ['POST', 'solve', { spotId, iterations: 1000 }], ['POST', 'solve', { spotId, iterations: 1 }], ['POST', 'solve', { spotId, threads: 1 }],
      ['POST', 'solve', { spotId, threads: 1, replace: `flop-${'e'.repeat(24)}` }],
      // Going on by the solve's id, that one or one that is not live, and said wrongly.
      ['POST', 'solve', { spotId, solveId, iterations: 1000 }], ['POST', 'solve', { spotId, solveId, iterations: 1 }], ['POST', 'solve', { spotId, solveId: `flop-${'e'.repeat(24)}`, iterations: 1000 }],
      ['POST', 'solve', { spotId, solveId, threads: 1 }], ['POST', 'solve', { spotId, solveId, replace: solveId }], ['POST', 'solve', { spotId: river, solveId, iterations: 5 }],
      node({ revision }), node({ revision: revision + 1 }), node({}), node({ path: [9] }), node({ detail: 'AA' }), node({ side: 0, hand: ['Ah', 'Ad'] }),
      ['POST', 'deal', { solveId }], ['POST', 'deal', { solveId, side: 1, revision }],
      ['POST', 'grade', { solveId, path: [], side: 0, hand: ['Ah', 'Ad'], action: 0, revision }], ['POST', 'answer', { questionId: 'a'.repeat(24), action: 0 }],
      ['POST', 'estimate', { spotId }], ['POST', 'estimate', { spotId, threads: 1, memoryShare: 0.5 }], ['POST', 'spot-ranges', { spotId }], ['POST', 'spot-edit', { spotId, ranges }],
      ['POST', 'spot', FLOP],
      // Said wrongly: that is refused in the gate too, so it is no other answer.
      ...misspoken({ spotId, solveId }), ...shapeless({ spotId, solveId }),
      // Another solve that this one keeps from starting: of a flop solve, only which it is.
      ['POST', 'solve', { spotId: river }], ['POST', 'pushfold-solve', { seats: 2, stacksBb: [10, 10], ante: false, payouts: null }],
      // Those that name it beside what they are about: they are told no more, and change nothing.
      ...mixed({ solveId, river }), ['POST', 'answer', { questionId: 'a'.repeat(24), action: 99 }],
      ['POST', 'stop', { solveId }], ['GET', `solve?id=${solveId}`], node({ revision }),
    ];
    const others = [asked.findIndex(([, , body]) => body?.spotId === river && !body.solveId), asked.findIndex(([, route]) => route === 'pushfold-solve')];
    const answers = [];
    for (const [method, route, body] of asked) {
      const { status: code, type, text } = await ask(method, route, body);
      answers.push([`${method} ${route.split('?')[0]}`, code, type, text.replaceAll(solveId, 'SOLVE').replaceAll(spotId, 'SPOT')]);
    }
    for (const [route, code, , text] of answers.filter((_, k) => !others.includes(k))) assert.deepEqual([code, text], [409, '{"ok":false,"code":"GRID_LOCKED"}'], `${label}: ${route}`);
    for (const k of others) assert.deepEqual(answers[k].slice(1, 2).concat(answers[k][3]), [409, '{"ok":false,"code":"LAB_OCCUPIED","solve":{"solveId":"SOLVE","spotId":"SPOT","street":"flop"}}'], `${label}: ${answers[k][0]}`);
    assert.equal(ledger(store).length, rows, 'nothing is recorded as shown');
    // What reached the solver: the stop, and nothing else, not even a read whose answer would not leave.
    assert.deepEqual([...new Set(made[0].types().slice(posted))], ['stop'], label);
    assert.equal(made.length, 1, 'no other solver was started');
    assert.equal(made[0].terminated, false, 'and this one was not let go of');
    answered.push(JSON.stringify(answers));
  }
  assert.equal(answered[1], answered[0]);
  assert.equal(answered[2], answered[0]);
});

test('a flop is known by its id: a thousand flop spots later its solve is behind the gate as before', async (t) => {
  let quick = false;
  // (Made without the store: a thousand views on record are not what this is about.)
  const { store, ask, service, spot, solved } = await served(t, { gate: (dir, hooks) => (quick ? Promise.resolve(hooks.deliver()) : labGate(dir, hooks)) });
  const spotId = await spot(SLOW);
  const { solveId, revision } = await solved(spotId, { iterations: 5 });
  quick = true;
  for (let k = 0; k < 1001; k += 1) await service.editSpot({ spotId: spotId, ranges: QUICK }, () => {});
  quick = false;
  session(store, openRun());
  for (const [method, route, body] of [['GET', `solve?id=${solveId}`], ['POST', 'solve', { spotId, iterations: 1000 }], ['POST', 'node', { solveId, path: [], revision }], ['POST', 'deal', { solveId }],
    ['POST', 'estimate', { spotId }], ['POST', 'spot-ranges', { spotId }], ['POST', 'stop', { solveId }]]) {
    const { status, text } = await ask(method, route, body);
    assert.deepEqual([status, text], [409, '{"ok":false,"code":"GRID_LOCKED"}'], route);
  }
  session(store, null);
  assert.equal((await service.status(solveId)).iteration, 5, 'it was not told to go on');
  // A river's ids are what they were, and are not taken for a flop's.
  assert.match(spotId, /^flop-[0-9a-f]{24}$/);
  assert.match(solveId, /^flop-[0-9a-f]{24}$/);
  assert.match((await service.spot(RIVER, () => {})).spotId, /^[0-9a-f]{24}$/);
});

test('a request that names a flop and is not as it should be is refused in the gate: a run that is open is all it hears of', async (t) => {
  const { store, ask, service, spot, solved } = await served(t);
  const spotId = await spot();
  const { solveId } = await solved(spotId, { iterations: 5 });
  const { spotId: river } = await service.spot(RIVER, () => {});
  const said = async (requests) => { const out = []; for (const asked of requests({ spotId, solveId })) out.push([asked[1], ...await ask(...asked).then(({ status, text }) => [status, text])]); return out; };
  for (const [requests, code] of [[misspoken, 'USAGE'], [shapeless, 'BAD_JSON']]) {
    session(store, null);
    for (const [route, status, text] of await said(requests)) assert.deepEqual([status, text], [400, `{"ok":false,"code":"${code}"}`], route);
    session(store, openRun());
    for (const [route, status, text] of await said(requests)) assert.deepEqual([status, text], [409, '{"ok":false,"code":"GRID_LOCKED"}'], route);
  }
  // One that names a river spot says what it always said.
  assert.deepEqual(await ask('POST', 'solve', { spotId: river, iterations: 0 }).then(({ status, text }) => [status, text]), [400, '{"ok":false,"code":"USAGE"}']);
});

test('a flop named where a request has no use for one: nothing of what the request asks is done', async (t) => {
  const { ask, service, made } = await served(t);
  const { spotId: river } = await service.spot(RIVER, () => {});
  const { solveId } = await service.solve({ spotId: river, iterations: 1000 });
  const x = `x=flop-${'e'.repeat(24)}`;
  const before = made[0].posted.length;
  for (const [method, route, body] of [['POST', `stop?${x}`, { solveId }], ['GET', `solve?id=${solveId}&${x}`], ['POST', `solve?${x}`, { spotId: river, threads: 1 }], ['POST', `pushfold-solve?${x}`, { seats: 2, stacksBb: [10, 10], ante: false, payouts: null, replace: solveId }]]) {
    assert.deepEqual(await ask(method, route, body).then(({ status, text }) => [status, text]), [400, '{"ok":false,"code":"USAGE"}'], route);
  }
  assert.deepEqual([made.length, made[0].posted.length, made[0].terminated, service.status(solveId).state], [1, before, false, 'running']);
  // Without it, each is what it always was.
  assert.equal((await ask('POST', 'stop', { solveId })).status, 200);
});

test('wherever a request names a flop, by whatever method, to whatever route: a run that is open is all it hears of', async (t) => {
  // (The gate as it is while a run is open, without the store: that a request comes to it is what is looked at here.)
  let closed = false;
  const { service, spot, solved, port } = await served(t, { library: emptyLibrary(), gate: (dir, hooks) => (closed ? Promise.reject(Object.assign(new Error('a run is open'), { code: 'GRID_LOCKED' })) : labGate(dir, hooks)) });
  const { spotId: river } = await service.spot(RIVER, () => {});
  const { solveId } = await solved(await spot(), { iterations: 5 });
  closed = true;
  // The routes and the fields are read off the server's own table: one that is added is asked too.
  const source = fs.readFileSync(new URL('../tools/drill-server.js', import.meta.url), 'utf8');
  const table = /^const LAB_FIELDS = \{\n([\s\S]*?)^\};$/m.exec(source)[1];
  const routes = [...table.matchAll(/^ {2}'?([a-z-]+)'?: \[/gm)].map((match) => match[1]);
  const fields = [...new Set([...table.matchAll(/\b([a-zA-Z]+)(?=: |, \.\.\.|[,} ]+revision)/g)].map((match) => match[1])), 'threads', 'memoryShare', 'revision', 'side', 'x', ''];
  assert.ok(routes.length >= 16 && ['solve', 'answer', 'pushfold-stop'].every((route) => routes.includes(route)), routes.join());
  assert.ok(['spotId', 'solveId', 'replace', 'street', 'gameId', 'questionId', 'path'].every((field) => fields.includes(field)), fields.join());
  const asked = [];
  for (const method of ['GET', 'POST', 'PUT', 'DELETE']) for (const route of [...new Set([...routes, 'presets', 'gate', 'hand', 'pushfold-solve', 'library', 'library-report', 'library-flop', 'nothing'])]) {
    for (const query of [`id=${solveId}`, `x=${solveId}`, solveId, 'street=flop', 'x=flop', 'flop', `game=${solveId}&hand=1`]) asked.push([method, `${route}?${query}`, method === 'POST' ? {} : undefined]);
  }
  for (const route of routes) {
    for (const field of fields) for (const value of [solveId, [[{ a: solveId }]], { [solveId]: 1 }]) asked.push(['POST', route, { [field]: value }], ['POST', route, { spotId: river, solveId: 'a'.repeat(24), [field]: value }]);
    asked.push(['POST', route, { [solveId]: 1 }], ['POST', route, { street: 'flop' }], ['POST', route, solveId], ['POST', route, [solveId]]);
    // The street of a flop, wherever it stands and whatever it is called.
    for (const deep of [{ payload: { street: 'flop' } }, [{ street: 'flop' }], { spotId: river, extra: { street: 'flop' } }, { spotId: river, street: ['flop'] }, { x: 'flop' }, { flop: 1 }, [[{ a: ['flop'] }]], 'flop']) asked.push(['POST', route, deep]);
  }
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const heard = new Map();
  for (const [method, route, body] of asked) {
    const text = body === undefined ? '' : JSON.stringify(body);
    const answer = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, agent, path: `/api/lab/${route}`, headers: { 'x-drill-token': TOKEN, 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } }, (res) => {
        let out = '';
        res.on('data', (chunk) => { out += chunk; });
        res.on('end', () => resolve(`${res.statusCode} ${out}`));
      });
      req.on('error', reject);
      req.end(text);
    });
    if (!heard.has(answer)) heard.set(answer, `${method} ${route} ${text}`);
  }
  assert.deepEqual([...heard.keys()], ['409 {"ok":false,"code":"GRID_LOCKED"}'], [...heard].join('\n'));
  assert.ok(asked.length > 2000, String(asked.length));
});

test('whatever the server takes for a flop, it has told for one: a street is taken as it is spelled, and an id as it was given', async (t) => {
  const { service, ask, spot, solved } = await served(t);
  let told = 0;
  const { enter } = service;
  service.enter = (send) => { told += 1; return enter(send); };
  const flop = await spot();
  const { solveId } = await solved(flop, { iterations: 2 });
  // Other ways to write a word that a server might take for the same: in capitals, with blanks, in letters that look alike or
  // fold into it, within a list, escaped.
  const written = (word) => [word, word.toUpperCase(), word[0].toUpperCase() + word.slice(1), ` ${word}`, `${word} `, `${word}\n`, `\t${word}`, `${word}\u0000`, `\ufeff${word}`, `${word}\u200b`, `${word}s`,
    word.replace('flop', 'ｆｌｏｐ'), word.replace('fl', '\ufb02'), word.replace('o', '\u043e'), word.replace('flop', 'fl\u006fp'), word.replace('flop', 'fl%6Fp'), word.slice(0, -1), [word], [[word]], { street: word }, { toString: word }];
  const forms = {
    'the street of a spot': (value) => ['POST', 'spot', { ...FLOP, street: value }],
    'the spot of an estimate': (value) => ['POST', 'estimate', { spotId: value }],
    'the spot to be solved': (value) => ['POST', 'solve', { spotId: value, iterations: 1 }],
    'the solve looked at': (value) => ['GET', `solve?id=${encodeURIComponent(typeof value === 'string' ? value : JSON.stringify(value))}`],
    'the solve looked into': (value) => ['POST', 'node', { solveId: value, path: [] }],
  };
  const taken = [];
  for (const [form, request] of Object.entries(forms)) {
    const word = form.startsWith('the street') ? 'flop' : form.startsWith('the spot') ? flop : solveId;
    for (const value of written(word)) {
      told = 0;
      const { status, text } = await ask(...request(value));
      if (status !== 200) continue;
      assert.ok(told > 0, `${form}: ${JSON.stringify(value)} is taken for a flop and was not told for one: ${text.slice(0, 80)}`);
      taken.push([form, value === word]);
    }
  }
  // Nothing but the very word is taken (twice each: one of the spellings above is the word itself, escaped).
  assert.deepEqual(taken, Object.keys(forms).flatMap((form) => [[form, true], [form, true]]));
  // The route refuses some of these by their form, before the lab reads the street. The lab itself takes no other either.
  const made = [];
  for (const street of written('flop')) await service.spot({ ...FLOP, street }, () => {}).then(() => { made.push(street); }, (error) => { assert.equal(error.code, 'LAB_SPEC_INVALID', JSON.stringify(street)); });
  assert.deepEqual(made, ['flop', 'flop']);
});

/** A push/fold lab whose thread is not one: it takes what it is sent (`threads` keeps it) and says that it runs. `reads` says how often its tables were read. */
function stillPushFold() {
  const threads = [];
  let reads = 0;
  const pushFold = createPushFoldLab({ limits: { ...PUSHFOLD_LIMITS, idleMs: PF_IDLE_MS }, statusOf: () => ({ pair: 'present', triple: 'missing', tripleFile: '', build: [] }), load: () => { reads += 1; return undefined; }, makeThread: () => {
    const thread = Object.assign(new EventEmitter(), { posted: [], ended: 0, unref() {},
      postMessage(message) { thread.posted.push(message.type); if (message.type === 'start') setImmediate(() => thread.emit('message', { id: message.id, ok: true, result: { progress: { state: 'running', iteration: 1 } } })); },
      async terminate() { thread.ended += 1; setImmediate(() => thread.emit('exit', 1)); return 1; } });
    threads.push(thread);
    return thread;
  } });
  return { pushFold, threads, reads: () => reads };
}
const PUSH_FOLD = { seats: 2, stacksBb: [10, 10], ante: false, payouts: null };
const FAKE = `flop-${'e'.repeat(24)}`;
const LOCKED = [409, '{"ok":false,"code":"GRID_LOCKED"}'];
// Everything a request can have the lab do, and nothing else is called doing (the design's §1.4): a word to a solver (the
// number of threads aside), a solver made or ended, the push/fold tables read and its thread, the idle limit put off, a
// view or an answer put on record.
const IDLE_MS = 987_654; // (told from every other timer by its length)
const PF_IDLE_MS = 876_543; // (the push/fold solve's, likewise)
/**
 * A served lab in one of the states below, its gate in the test's hands: `gate.closed` says that a run is open, `gate.hold()`
 * keeps the next to ask waiting there, `gate.closeAfter` opens a run right after that many have passed. `did()` is all it has done.
 */
async function begun(t, state) {
  const gate = { closed: false, passed: 0, closeAfter: null, held: null,
    hold() { let go; const held = { reached: false, wait: new Promise((resolve) => { go = resolve; }) }; gate.held = held; return { go, reached: () => held.reached }; } };
  const { pushFold, threads, reads } = stillPushFold();
  let idles = 0;
  let pfIdles = 0;
  const { setTimeout: real } = globalThis;
  globalThis.setTimeout = (run, ms, ...rest) => { if (ms === IDLE_MS) idles += 1; if (ms === PF_IDLE_MS) pfIdles += 1; return real(run, ms, ...rest); };
  t.after(() => { globalThis.setTimeout = real; });
  // (A solve that runs is held between two iterations while the requests are looked at: it works in this process.)
  let still = false;
  const pause = () => new Promise((resolve) => { if (!still) setImmediate(resolve); });
  const it = await served(t, { workers: { pause }, pushFold, limits: { ...LAB_LIMITS, idleMs: IDLE_MS, terminateMs: 15 }, gate: async (dir, hooks) => {
    if (gate.held) { const { held } = gate; gate.held = null; held.reached = true; await held.wait; }
    if (gate.closed) throw Object.assign(new Error('a run is open'), { code: 'GRID_LOCKED' });
    const out = await labGate(dir, hooks);
    gate.passed += 1;
    if (gate.passed === gate.closeAfter) { gate.closed = true; gate.before = it.did(); }
    return out;
  } });
  const make = async (body) => (await it.service.spot(body, () => {})).spotId;
  Object.assign(it, { gate, flop: await it.spot(), other: await it.spot(QUICK, { depth: 10 }), river: await make(RIVER), river2: await make({ ...RIVER, board: ['Ks', '9d', '4c', '7h', '3s'] }) });
  it.did = () => ({ solvers: it.made.map((solver) => [solver.types().filter((type) => type !== 'threads').join(), solver.terminateCalls ?? 0]), threads: threads.map(({ posted, ended }) => [posted.join(), ended]), tables: reads(), idles, pfIdles, views: ledger(it.store).length });
  it.live = await STATES[state](it);
  still = true;
  // (One whose end is not confirmed is let go of when the test is over.)
  it.over = () => { still = false; for (const solver of it.made) solver.unconfirmed = false; };
  return it;
}
const ended = async (it, solveId) => { await until(async () => !['running', 'starting'].includes((await it.service.status(solveId)).state), 'the solve ends'); return solveId; };
const riverOf = async (it, iterations) => (await it.service.solve({ spotId: it.river, iterations })).solveId;
const flopOf = async (it, iterations) => (await it.service.solve({ spotId: it.flop, iterations })).solveId;
const running = async (it, solveId) => { await until(async () => (await it.service.status(solveId)).state === 'running', 'it runs'); return solveId; };
// A solve whose solver is lost, and is not confirmed gone when it is ended.
const lost = async (it, solveId) => { const solver = it.made.at(-1); await running(it, solveId); solver.unconfirmed = true; solver.lose(); await until(async () => (await it.service.status(solveId)).state === 'failed', 'it failed'); await sleep(30); return solveId; };
const stuck = async (it) => { assert.equal(await codeOf(it.service.solve({ spotId: it.river, iterations: 2 })), 'LAB_STUCK'); await sleep(5); };
const STATES = {
  'no solve': async () => null,
  'a river solve that stands': async (it) => ended(it, await riverOf(it, 2)),
  'a river solve that runs': (it) => riverOf(it, 1000),
  'a river solve that failed': async (it) => { const solveId = await riverOf(it, 1000); it.made.at(-1).lose(); return ended(it, solveId); },
  'a flop solve that stands': async (it) => ended(it, await flopOf(it, 2)),
  'a flop solve that runs': async (it) => running(it, await flopOf(it, 1000)),
  'a flop solve that failed': async (it) => { const solveId = await ended(it, await flopOf(it, 2)); it.made.at(-1).lose(); await until(async () => (await it.service.status(solveId)).state === 'failed'); return solveId; },
  'a flop solve that failed, its solver not known to be gone': async (it) => lost(it, await flopOf(it, 1000)),
  'a river solve that failed, its solver not known to be gone': async (it) => lost(it, await riverOf(it, 1000)),
  'nothing, a flop\'s solver not known to be gone': async (it) => { await lost(it, await flopOf(it, 1000)); await stuck(it); return null; },
  'nothing, a river\'s solver not known to be gone': async (it) => { await lost(it, await riverOf(it, 1000)); await stuck(it); return null; },
  'a push/fold solve that runs': async (it) => (await it.service.pushfoldSolve(PUSH_FOLD)).pushfold.id,
};
const ticks = async (n = 4) => { for (let k = 0; k < n; k += 1) await new Promise((resolve) => { setImmediate(resolve); }); };

test('while a run is open a request that names a flop does nothing, whatever solve there is; only a stop does', async (t) => {
  // (The gate as it is while a run is open, without the store. Its answer is one thing; what the lab went on to do for the
  // request is the other.)
  const requests = (it) => {
    const live = it.live ?? FAKE;
    const asked = [];
    for (const spotId of [it.flop, it.other, it.river, it.river2, FAKE]) for (const replace of [undefined, live, FAKE]) for (const iterations of [undefined, 1, 5, 1000]) for (const threads of [undefined, 1]) asked.push(['solve', { spotId, replace, iterations, threads }]);
    for (const replace of [live, FAKE]) asked.push(['pushfold-solve', { ...PUSH_FOLD, replace }]);
    for (const spotId of [it.flop, FAKE]) asked.push(['estimate', { spotId }], ['spot-ranges', { spotId }], ['spot-edit', { spotId, ranges: QUICK }], ['spot', FLOP]);
    for (const solveId of [live, FAKE]) asked.push(['deal', { solveId }], ['node', { solveId, path: [] }], ['node', { solveId, path: [], revision: 2 }], ['grade', { solveId, path: [], side: 0, hand: ['As', 'Ad'], action: 0, revision: 2 }]);
    return asked.filter(([, body]) => body.street === 'flop' || Object.values(body).some((value) => typeof value === 'string' && value.startsWith('flop-')));
  };
  // Those that wait for their turn (the others are refused, or answered, as they come in).
  const queues = (it) => ([route, { spotId, threads, iterations }]) => route === 'pushfold-solve' || (route === 'solve' && spotId !== FAKE && (threads === undefined || [it.flop, it.other].includes(spotId)) && [undefined, 1000].includes(iterations));
  let looked = 0;
  let waited = 0;
  for (const state of Object.keys(STATES)) {
    const it = await begun(t, state);
    const nothing = (before, answer, what) => {
      assert.deepEqual([answer.status, answer.text], LOCKED, what);
      assert.deepEqual(it.did(), before, `${what}: nothing is done`);
    };
    // The run is open as it comes in.
    it.gate.closed = true;
    for (const [route, body] of requests(it)) {
      const before = it.did();
      const answer = await it.ask('POST', route, body);
      await ticks();
      nothing(before, answer, `${state}: ${route} ${JSON.stringify(body)}`);
      looked += 1;
    }
    // (What is looked at does move: the stop, which is done, and once the gate opens the same kind of request.)
    if (state === 'a flop solve that runs') {
      const before = it.did();
      assert.equal((await it.ask('POST', 'stop', { solveId: it.live })).text, '{"ok":false,"code":"GRID_LOCKED"}');
      assert.notDeepEqual(it.did(), before, 'a stop is done');
    }
    // It opens while the request, which came in before, waits for its turn: behind a solve of another flop, which waits at the gate.
    for (const [route, body] of requests(it).filter(queues(it))) {
      it.gate.closed = false;
      const held = it.gate.hold();
      const first = codeOf(it.service.solve({ spotId: it.other, iterations: 3 }));
      await until(held.reached, 'the one before it waits at the gate');
      const from = it.gate.passed;
      const asked = it.ask('POST', route, body);
      await until(() => it.gate.passed > from, 'it has come in');
      await ticks();
      const before = it.did();
      it.gate.closed = true;
      held.go();
      const answer = await asked;
      assert.equal(await first, 'GRID_LOCKED');
      await ticks();
      nothing(before, answer, `${state}, as it waits: ${route} ${JSON.stringify(body)}`);
      waited += 1;
    }
    it.gate.closed = false;
    if (state === 'a river solve that stands') {
      const before = it.did();
      assert.equal((await it.ask('POST', 'solve', { spotId: it.river, replace: FAKE, iterations: 1000 })).status, 200);
      assert.notDeepEqual(it.did(), before, 'from an open gate it goes on');
    }
    it.over();
  }
  assert.ok(looked > 1000 && waited > 200, `${looked}, ${waited}`);
});

test('what a request that names a flop has done is done in a gate or right after one: a run that opens after any of them finds no more than that one thing done', async (t) => {
  // By the gate after which the run opens, counted from the entrance on: what is done from then on. And all that is done when none does.
  const did = (before, after) => {
    const out = [];
    after.solvers.forEach(([said, ends], k) => {
      const [saidBefore, endsBefore] = before.solvers[k] ?? [null, 0];
      if (saidBefore === null) out.push('make');
      if (said !== (saidBefore ?? '')) out.push(...said.split(',').slice(saidBefore ? saidBefore.split(',').length : 0));
      if (ends > endsBefore) out.push('end');
    });
    after.threads.forEach(([, ends], k) => { if (!before.threads[k]) out.push('thread'); else if (ends > before.threads[k][1]) out.push('end thread'); });
    if (after.tables > before.tables) out.push('tables');
    // (Each time a limit is put off, the solve's or the push/fold solve's.)
    for (let k = before.idles; k < after.idles; k += 1) out.push('idle');
    for (let k = before.pfIdles; k < after.pfIdles; k += 1) out.push('pf-idle');
    if (after.views > before.views) out.push('view');
    return out.join(' ');
  };
  const table = {
    // Gates: the entrance; its turn; the solve told to go on; what is said of it.
    'a flop that goes on': [(it) => ['solve', { spotId: it.flop, iterations: 1000 }], 'a flop solve that stands', ['', 'idle', 'more', ''], 'more idle'],
    'a flop that has done enough': [(it) => ['solve', { spotId: it.flop, iterations: 1 }], 'a flop solve that stands', ['', 'idle', ''], 'idle'],
    // The entrance; its turn; the old solve let go of; the new one admitted (it is made in the gate, not after it).
    'a flop for a flop': [(it) => ['solve', { spotId: it.other, iterations: 2, replace: it.live }], 'a flop solve that stands', ['', '', 'end', ''], 'end make start idle'],
    'the same flop with other settings': [(it) => ['solve', { spotId: it.flop, iterations: 2, threads: 1, replace: it.live }], 'a flop solve that stands', ['', '', 'end', ''], 'end make start idle'],
    'a flop where nothing is': [(it) => ['solve', { spotId: it.flop, iterations: 2 }], 'no solve', ['', '', ''], 'make start idle'],
    // The entrance; its turn; the old solve let go of; the new one made; what is said of it.
    'a river for a flop': [(it) => ['solve', { spotId: it.river, iterations: 2, replace: it.live }], 'a flop solve that stands', ['', '', 'end', 'make start idle', ''], 'end make start idle'],
    'a river that goes on, named for a flop': [(it) => ['solve', { spotId: it.river, iterations: 1000, replace: FAKE }], 'a river solve that stands', ['', 'more idle', ''], 'more idle'],
    // (Its limit is put off as its thread answers that it started, and again as what it is is said, in the gate.)
    'push/fold for a flop': [(it) => ['pushfold-solve', { ...PUSH_FOLD, replace: it.live }], 'a flop solve that stands', ['', 'tables', 'end', 'thread pf-idle', ''], 'end thread tables pf-idle pf-idle'],
    // What is over as it comes in.
    'a node': [(it) => ['node', { solveId: it.live, path: [] }], 'a flop solve that stands', ['node idle', ''], 'node idle'],
    // (A flop question is asked for at the revision on screen — #445 PR-D: one asked without it is not let through.)
    'a question': [(it) => ['deal', { solveId: it.live, revision: it.revision }], 'a flop solve that stands', ['deal idle', ''], 'deal idle'],
    'an estimate': [(it) => ['estimate', { spotId: it.flop }], 'no solve', ['', ''], ''],
    'a spot': [() => ['spot', FLOP], 'no solve', ['', ''], ''],
  };
  for (const [name, [request, state, wanted, whole]] of Object.entries(table)) {
    const seen = [];
    for (let k = 1; k <= 8; k += 1) {
      const it = await begun(t, state);
      if (it.live !== null) it.revision = (await it.service.status(it.live)).revision;
      const start = it.did();
      Object.assign(it.gate, { passed: 0, closeAfter: k });
      const answer = await it.ask('POST', ...request(it));
      await ticks(8);
      const { before } = it.gate;
      it.over();
      if (before === undefined) {
        assert.equal(answer.status, 200, `${name}: ${answer.text}`);
        assert.equal(did(start, it.did()), whole, name);
        break;
      }
      if (k < wanted.length) assert.deepEqual([answer.status, answer.text], LOCKED, `${name}: the run opens after gate ${k}`);
      seen.push(did(before, it.did()));
    }
    assert.deepEqual(seen, wanted, name);
  }
});

test('a request that names no flop is told of a solver that is not known to be gone, a flop\'s as a river\'s: the same bytes, the same thing done', async (t) => {
  // LAB_STUCK is said without asking whether a run is open, as in main: it is the code and nothing else, whatever was solved.
  const requests = { 'a river': (it) => ['solve', { spotId: it.river, iterations: 1000 }], 'another river': (it) => ['solve', { spotId: it.river2, iterations: 2 }],
    'push/fold': () => ['pushfold-solve', PUSH_FOLD], 'a river for a solve there is not': (it) => ['solve', { spotId: it.river2, iterations: 2, replace: 'a'.repeat(24) }] };
  const heard = {};
  for (const [kind, name] of [['flop', 'a flop'], ['river', 'a river']]) for (const state of [`${name} solve that failed, its solver not known to be gone`, `nothing, ${name}'s solver not known to be gone`]) for (const run of [true, false]) {
    const it = await begun(t, state);
    for (const [what, request] of Object.entries(requests)) {
      it.gate.closed = run;
      const before = it.did();
      const { status, text } = await it.ask('POST', ...request(it));
      const now = it.did();
      await sleep(20);
      const done = { solvers: now.solvers.length - before.solvers.length, ends: now.solvers.at(-1)[1] - before.solvers.at(-1)[1], said: now.solvers.at(-1)[0] !== before.solvers.at(-1)[0], threads: now.threads.length, tables: now.tables - before.tables, idles: now.idles - before.idles, pfIdles: now.pfIdles - before.pfIdles, views: now.views - before.views };
      ((heard[kind] ??= {})[`${state.startsWith('nothing')}, ${run}, ${what}`]) = [status, text, done];
    }
    it.over();
  }
  assert.deepEqual(heard.flop, heard.river);
  for (const [what, [status, text, done]] of Object.entries(heard.flop)) {
    assert.deepEqual([status, text], [503, '{"ok":false,"code":"LAB_STUCK"}'], what);
    assert.deepEqual(done, { solvers: 0, ends: 1, said: false, threads: 0, tables: what.endsWith('push/fold') ? 1 : 0, idles: 0, pfIdles: 0, views: 0 }, what);
  }
});

// The flop solves of the two tests below: the one reaches its goal at the 20th iteration of 30, the other does not by the 30th.
const PAIR = { converged: [{ AA: 1 }, { AA: 1 }], 'not converged': [{ KQs: 1, A5s: 1, QJs: 1 }, { QQ: 1, JTs: 1 }] };
const OCCUPIED = [409, '{"ok":false,"code":"LAB_OCCUPIED","solve":{"solveId":"SOLVE","spotId":"SPOT","street":"flop"}}'];

test('a start that names no flop is told of a live flop solve as it comes: it waits behind nothing asked of the flop, the same bytes and the same work whether that solve converged or not', async (t) => {
  // A node of the flop solve is held, and the same solve is asked for again with the same target: the one that stopped at its
  // goal has more to do and waits behind the node, in the queue's first place; the other has done enough. A run opens, and four
  // starts that name no flop come in (the fourth a push/fold one, or a river one).
  const heard = {};
  for (const [label, ranges] of Object.entries(PAIR)) for (const last of ['a river', 'push/fold']) {
    const { pushFold, threads, reads } = stillPushFold();
    const { store, ask, service, made, spot, solved } = await served(t, { pushFold });
    const river = (await service.spot(RIVER, () => {})).spotId;
    const spotId = await spot(ranges, { depth: 10 });
    const { solveId, iteration } = await solved(spotId, { iterations: 30 });
    assert.equal(iteration, label === 'converged' ? 20 : 30, label);
    const open = made[0].hold();
    const node = ask('POST', 'node', { solveId, path: [] });
    const again = ask('POST', 'solve', { spotId, iterations: 30 });
    await until(() => made[0].posted.some(({ type }) => type === 'node'), 'the node is asked for');
    if (label === 'converged') await until(() => made[0].posted.some(({ type }) => type === 'more'), 'it is told to go on');
    else assert.equal((await again).status, 200, 'it has done enough');
    session(store, openRun());
    const [posted, tables, views] = [made[0].posted.length, reads(), ledger(store).length];
    const starts = [0, 1, 2, 3].map((k) => (k === 3 && last === 'push/fold' ? ask('POST', 'pushfold-solve', PUSH_FOLD) : ask('POST', 'solve', { spotId: river, iterations: 2 })));
    const answers = await Promise.race([Promise.all(starts), sleep(1000).then(() => 'still waiting')]);
    heard[`${label}, ${last}`] = [answers === 'still waiting' ? answers : answers.map(({ status, text }) => [status, text.replaceAll(solveId, 'SOLVE').replaceAll(spotId, 'SPOT')]),
      { posted: made[0].types().slice(posted), solvers: made.length, threads: threads.length, tables: reads() - tables, views: ledger(store).length - views }];
    session(store, null);
    open();
    await Promise.all([node, again, ...starts]);
  }
  for (const last of ['a river', 'push/fold']) {
    assert.deepEqual(heard[`converged, ${last}`], heard[`not converged, ${last}`], last);
    assert.deepEqual(heard[`converged, ${last}`], [[OCCUPIED, OCCUPIED, OCCUPIED, OCCUPIED], { posted: [], solvers: 1, threads: 0, tables: 0, views: 0 }], last);
  }
});

test('a start that names no flop is told of a live flop solve as it comes whatever else holds: one that starts, a queue full of requests about it, a replace that names another solve', async (t) => {
  const heard = {};
  for (const kind of ['starting', 'a full queue', 'a replace of another']) {
    let stand;
    const standing = new Promise((resolve) => { stand = resolve; });
    const { pushFold, threads, reads } = stillPushFold();
    const it = await served(t, { pushFold, ...(kind === 'starting' ? { workers: { wrap: async (solve) => { await standing; return solve; } } } : {}) });
    const river = (await it.service.spot(RIVER, () => {})).spotId;
    const spotId = await it.spot(SLOW);
    let solveId;
    const waiting = [];
    let open = () => {};
    if (kind === 'starting') {
      waiting.push(it.service.solve({ spotId, iterations: 3 }, it.send));
      await until(() => it.said.length === 1, 'it is accepted');
      ({ solveId } = it.said[0].payload.solve);
    } else {
      ({ solveId } = await it.solved(spotId, { iterations: 3 }));
      // What the flop's child says is held: a request to go on holds the turn, and with a full queue more wait behind it.
      open = it.made[0].hold();
      for (const iterations of kind === 'a full queue' ? [4, 5, 6, 7, 8] : [4]) waiting.push(codeOf(it.service.solve({ spotId, iterations })));
      await ticks(8);
    }
    const [tables, solvers] = [reads(), it.made.length];
    const body = { spotId: river, iterations: 2, ...(kind === 'a replace of another' ? { replace: 'a'.repeat(24) } : {}) };
    const answers = await Promise.race([Promise.all([it.ask('POST', 'solve', body), it.ask('POST', 'pushfold-solve', PUSH_FOLD)]), sleep(1000).then(() => 'still waiting')]);
    heard[kind] = [answers === 'still waiting' ? answers : answers.map(({ status, text }) => [status, text.replaceAll(solveId, 'SOLVE').replaceAll(spotId, 'SPOT')]),
      { tables: reads() - tables, threads: threads.length, solvers: it.made.length - solvers }];
    stand();
    open();
    await Promise.allSettled(waiting);
  }
  for (const kind of Object.keys(heard)) assert.deepEqual(heard[kind], [[OCCUPIED, OCCUPIED], { tables: 0, threads: 0, solvers: 0 }], kind);
});

test('a start that names no flop and finds the queue full while no flop solve is live is told LAB_BUSY, whatever waits there', async (t) => {
  // The one case in which a request that names no flop hears of flop requests (an exception by name): they have no solve
  // yet, so there is nothing about one to hear. The first of four requests that wait holds the turn: a flop start at its gate,
  // or a river start whose solver is making itself ready.
  const heard = {};
  for (const kind of ['flop starts', 'river starts', 'river starts named for a flop']) {
    let release;
    const holding = new Promise((resolve) => { release = resolve; });
    let gated = false;
    const { pushFold, threads, reads } = stillPushFold();
    const it = await served(t, { pushFold, workers: { wrap: async (made) => { await holding; return made; } },
      gate: async (dir, hooks) => { if (gated) await holding; return labGate(dir, hooks); } });
    const river = (await it.service.spot(RIVER, () => {})).spotId;
    const flop = await it.spot();
    gated = kind !== 'river starts';
    const waiting = [0, 1, 2, 3].map(() => codeOf(kind === 'flop starts' ? it.service.solve({ spotId: flop, iterations: 2 }, it.send)
      : it.service.solve({ spotId: river, iterations: 2, ...(kind === 'river starts' ? {} : { replace: FAKE }) }, it.send)));
    await ticks();
    const [tables, solvers] = [reads(), it.made.length];
    heard[kind] = [await it.ask('POST', 'solve', { spotId: river, iterations: 2 }), await it.ask('POST', 'pushfold-solve', PUSH_FOLD)].map(({ status, text }) => [status, text]);
    heard[kind].push({ tables: reads() - tables, threads: threads.length, solvers: it.made.length - solvers });
    gated = false;
    release();
    await Promise.all(waiting);
  }
  assert.deepEqual(heard['river starts'], [[429, '{"ok":false,"code":"LAB_BUSY"}'], [429, '{"ok":false,"code":"LAB_BUSY"}'], { tables: 0, threads: 0, solvers: 0 }]);
  assert.deepEqual(heard['flop starts'], heard['river starts']);
  assert.deepEqual(heard['river starts named for a flop'], heard['river starts']);
});

test('a lab that is not offered answers every lab request NOT_FOUND, a flop named or not, while a run is open too: the gate is not asked', async (t) => {
  // An exception by name: what such a server says is decided before a spot or a solve is looked at (it has neither).
  const store = newStore();
  let asked = 0;
  const { pushFold } = stillPushFold();
  const service = createLabService({ storeDir: store, createWorker: flopWorkers().createWorker, threads: () => 2, playing: () => false, pushFold, gate: (dir, hooks) => { asked += 1; return labGate(dir, hooks); } });
  t.after(() => service.dispose().catch(() => {}));
  const handle = await startDrillServer({ storeDir: store, token: TOKEN, labService: service, labEnabled: false });
  t.after(() => handle.close());
  const ask = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/${route}`, { method, headers: { 'x-drill-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return [response.status, await response.text()];
  };
  const flop = `flop-${'a'.repeat(24)}`;
  const other = 'a'.repeat(24);
  for (const run of [true, false]) {
    session(store, run ? openRun() : null);
    for (const id of [flop, other]) {
      for (const request of [['GET', `solve?id=${id}`], ['GET', 'presets'], ['GET', `gate?x=${id}`], ['POST', 'solve', { spotId: id }], ['POST', 'stop', { solveId: id }],
        ['POST', 'node', { solveId: id, path: [] }], ['POST', 'estimate', { spotId: id }], ['POST', 'spot', { ...FLOP, street: id === flop ? 'flop' : 'river' }], ['POST', 'nowhere', { x: id }]]) {
        assert.deepEqual(await ask(...request), [404, '{"ok":false,"code":"NOT_FOUND"}'], `${run}: ${request[0]} ${request[1]}`);
      }
    }
  }
  assert.equal(asked, 0);
});

test('a request for another solve that waited for its turn while a run opened does nothing either', async (t) => {
  // What it names beside the river spot is a flop: it is asked at the gate as it comes in, and again when its turn has come.
  let closed = false;
  const { service, made, spot, solved } = lab(t, { gate: (dir, hooks) => (closed ? Promise.reject(Object.assign(new Error('a run is open'), { code: 'GRID_LOCKED' })) : labGate(dir, hooks)) });
  const { spotId: river } = await service.spot(RIVER, () => {});
  const { solveId } = await solved(river, { iterations: 2 });
  // The one before it: a flop that is told LAB_OCCUPIED, in a gate that takes its time.
  const spotId = await spot();
  const first = codeOf(service.solve({ spotId, iterations: 2 }));
  const second = codeOf(service.solve({ spotId: river, iterations: 1000, replace: `flop-${'e'.repeat(24)}` }));
  closed = true;
  assert.deepEqual(await Promise.all([first, second]), ['GRID_LOCKED', 'GRID_LOCKED']);
  assert.deepEqual(made.map((solver) => solver.types().filter((type) => type !== 'threads')), [['start']]);
  assert.equal(service.status(solveId).state, 'done');
});

test('a flop read that names a hand waits for the one before it: one a run opened over is never sent to the solver', async (t) => {
  // A hand outside the ranges is valued by a walk of the tree below the node (#542), so a node read that names a hand, and a
  // grade, are long reads: one is out at a time, and one that waited asks the gate again before it is sent.
  let closed = false;
  const { service, made, spot, solved } = lab(t, { gate: (dir, hooks) => (closed ? Promise.reject(Object.assign(new Error('a run is open'), { code: 'GRID_LOCKED' })) : labGate(dir, hooks)) });
  const { solveId, revision } = await solved(await spot(), { iterations: 2 });
  const sent = () => made[0].types().filter((type) => type === 'node' || type === 'grade');
  const request = { solveId, path: [], side: 0, hand: ['Qh', 'Qd'] };
  const open = made[0].hold();
  const answers = [
    codeOf(service.node(request, () => {})),
    codeOf(service.node(request, () => {})),
    codeOf(service.grade({ ...request, action: 0, revision }, () => {})),
  ];
  // (Each has taken its place as the call returns; only the first is sent.)
  await until(() => sent().length === 1, 'one is out');
  await ticks(8);
  assert.deepEqual(sent(), ['node']);
  closed = true;
  open();
  assert.deepEqual(await Promise.all(answers), ['GRID_LOCKED', 'GRID_LOCKED', 'GRID_LOCKED']);
  assert.deepEqual(sent(), ['node'], 'the ones that waited were never sent');
});

test('while the lab closes, a request that names a flop hears only that the state is not known, whichever it is', async (t) => {
  const it = await served(t, { library: emptyLibrary() });
  const { solveId, spotId } = await it.solved(await it.spot(), { iterations: 5 });
  session(it.store, openRun());
  const source = fs.readFileSync(new URL('../tools/drill-server.js', import.meta.url), 'utf8');
  const routes = [.../^const LAB_FIELDS = \{\n([\s\S]*?)^\};$/m.exec(source)[1].matchAll(/^ {2}'?([a-z-]+)'?: \[/gm)].map((match) => match[1]);
  // An answer names a question only: that it is one to a flop, the lab says.
  const asked = [['answer', { questionId: 'q'.repeat(24), action: 0 }]];
  for (const route of routes) for (const field of ['spotId', 'solveId', 'replace', 'street', 'x']) asked.push([route, { [field]: field === 'street' ? 'flop' : solveId }]);
  // A request to go on by the solve's id.
  asked.push(['solve', { spotId, solveId, iterations: 50 }]);
  assert.ok(asked.length > 80, String(asked.length));
  // Each has come in and is known; the rest of its body comes while the solver is being ended, which takes its time.
  const agent = new http.Agent({ maxSockets: Infinity });
  t.after(() => agent.destroy());
  let arrived = 0;
  const begin = ([route, body]) => {
    const text = JSON.stringify(body);
    let finish;
    const answer = new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: it.port, method: 'POST', agent, path: `/api/lab/${route}`, headers: { 'x-drill-token': TOKEN, 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), expect: '100-continue' } }, (res) => {
        let out = '';
        res.on('data', (chunk) => { out += chunk; });
        res.on('end', () => resolve(`${res.statusCode} ${out}`));
      });
      req.on('error', reject);
      req.on('continue', () => { arrived += 1; });
      req.flushHeaders();
      finish = () => req.end(text);
    });
    return { answer, finish };
  };
  // So many connections at a time: of those that a server has not taken yet macOS keeps 128, and may end one that is more.
  const heard = [];
  for (const one of asked) {
    heard.push(begin(one));
    if (heard.length % 64 === 0 || heard.length === asked.length) await until(() => arrived === heard.length, 'every request is there');
  }
  let ended;
  it.made[0].slowEnd = new Promise((resolve) => { ended = resolve; });
  const closing = it.service.dispose.call(it.service);
  const closed = it.close();
  for (const { finish } of heard) finish();
  const answers = await Promise.all(heard.map(({ answer }) => answer));
  ended();
  await Promise.all([closing, closed]);
  const others = answers.map((answer, k) => [answer, asked[k][0], JSON.stringify(asked[k][1])]).filter(([answer]) => answer !== '409 {"ok":false,"code":"STUDY_BUSY"}');
  assert.deepEqual(others, []);
});

test('a measurement run writes its answers while a flop solve is looked at without a pause: every one, and the lock is never found held by a look', async (t) => {
  // The run is a real one, answered over HTTP as the drill page does; the looks come one after another, where the page makes
  // one in five seconds. A look asks for the lock once, and holds it for one step of this process: nothing else of the
  // process, an answer of the run neither, can come to a lock that a look has. (Another process waits for it, up to 3 s.)
  let asks = 0;
  const { store, ask, port, spot, solved, service } = await served(t, { gate: (dir, hooks) => { asks += 1; return labGate(dir, hooks); } });
  const drill = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/${route}`, { method, headers: { 'x-drill-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, ...await response.json() };
  };
  const { solveId } = await solved(await spot(), { iterations: 5 });
  assert.equal((await drill('POST', 'start', { mode: 'assessment', idempotencyKey: 'beside-a-flop' })).status, 200);
  asks = 0;
  const look = () => ask('GET', `solve?id=${solveId}`).then(({ status, text }) => `${status} ${text}`);
  assert.deepEqual([await look(), asks], ['409 {"ok":false,"code":"GRID_LOCKED"}', 1], 'one look, one time the lock');
  // Only looks: at every turn of the event loop the lock is free.
  let over = false;
  let turns = 0;
  const watching = (async () => { while (!over) { assert.equal(locked(store), false); turns += 1; await new Promise((resolve) => { setImmediate(resolve); }); } })();
  for (let k = 0; k < 20; k += 1) await look();
  over = true;
  await watching;
  assert.ok(turns > 20, String(turns));
  // And beside the answers of the run.
  over = false;
  const heard = new Set();
  const looking = Promise.all([0, 1].map(async () => { while (!over) heard.add(await look()); }));
  const answers = [];
  for (let k = 0; k < 8; k += 1) {
    const now = await drill('GET', 'current');
    assert.deepEqual([now.status, now.index, now.done], [200, k, false]);
    answers.push((await drill('POST', 'answer', { action: 'fold', sessionId: now.sessionId, questionId: now.question.questionId, attemptNo: now.attemptNo })).status);
  }
  over = true;
  await looking;
  assert.deepEqual(answers, Array(8).fill(200));
  assert.deepEqual([...heard], ['409 {"ok":false,"code":"GRID_LOCKED"}'], 'and a look that found the lock taken waited its turn');
  assert.equal((await drill('GET', 'current')).index, 8);
  assert.equal((await service.stop(solveId).catch((error) => error)).code, 'GRID_LOCKED');
});

test('a look that is told of a run that is open does not keep the solve either: one nobody could see for that long is let go of', async (t) => {
  let closed = false;
  const limits = ownLimits();
  const { service, spot, solved, ask, made } = await served(t, { limits, gate: (dir, hooks) => (closed ? Promise.reject(Object.assign(new Error('a run is open'), { code: 'GRID_LOCKED' })) : labGate(dir, hooks)) });
  const { solveId } = await solved(await spot(), { iterations: 2 });
  limits.idleMs = 300;
  // The short time is in force from here: a look sets the timer anew.
  await service.status(solveId);
  const looks = async (ms) => { for (const from = performance.now(); performance.now() - from < ms;) { await ask('GET', `solve?id=${solveId}`); await sleep(20); } };
  // Looks that are answered keep it, for longer than it would last without them.
  await looks(900);
  assert.equal(made[0].terminated, false);
  closed = true;
  await looks(900);
  assert.equal(made[0].terminated, true);
  closed = false;
  assert.equal(await codeOf(service.status(solveId)), 'LAB_NOT_FOUND');
});

test('what a request does not say once it is read does not name a flop, and changes nothing of the answer: no flop can be told from another by it', async (t) => {
  const { store, service, spot, solved, port } = await served(t);
  const { spotId: river } = await service.spot(RIVER, () => {});
  const flops = [await spot(QUICK), await spot(SLOW), `flop-${'e'.repeat(24)}`];
  const { solveId } = await solved(flops[0], { iterations: 5 });
  flops.push(solveId);
  // (Sent as it is written here: a value said twice, a body where none is read.)
  const raw = (method, route, text) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: `/api/lab/${route}`, agent: false, headers: { 'x-drill-token': TOKEN, 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } }, (res) => {
      let said = '';
      res.on('data', (chunk) => { said += chunk; });
      res.on('end', () => resolve([res.statusCode, said]));
    });
    req.on('error', reject);
    req.end(text);
  });
  const forms = {
    'overwritten by the same name': ['POST', 'solve', (id) => `{"spotId":"${id}","spotId":"${river}","iterations":0}`, `{"spotId":"${river}","iterations":0}`],
    'overwritten in an answer about a solve': ['POST', 'stop', (id) => `{"solveId":"${id}","solveId":"${'a'.repeat(24)}"}`, `{"solveId":"${'a'.repeat(24)}"}`],
    'a body no route reads': ['GET', `solve?id=${'a'.repeat(24)}`, (id) => `{"solveId":"${id}"}`, '{}'],
    'a route there is not': ['POST', 'hand', (id) => `{"solveId":"${id}"}`, '{}'],
  };
  for (const run of [false, true]) {
    session(store, run ? openRun() : null);
    for (const [form, [method, route, text, plain]] of Object.entries(forms)) {
      const without = await raw(method, route, plain);
      assert.doesNotMatch(without[1], /GRID_LOCKED/, form);
      for (const id of flops) assert.deepEqual(await raw(method, route, text(id)), without, `${form}, ${run ? 'a run is open' : 'no run'}`);
    }
    // The other way round the flop is what is read: the request is about it.
    for (const id of flops) for (const [route, text, plain] of [['solve', `{"spotId":"${river}","spotId":"${id}","iterations":0}`, `{"spotId":"${id}","iterations":0}`], ['stop', `{"solveId":"${'a'.repeat(24)}","solveId":"${id}"}`, `{"solveId":"${id}"}`]]) {
      const said = await raw('POST', route, text);
      assert.deepEqual(said, await raw('POST', route, plain), `${route}, the flop last`);
      if (run) assert.deepEqual(said, [409, '{"ok":false,"code":"GRID_LOCKED"}'], `${route}, the flop last`); else assert.doesNotMatch(said[1], /GRID_LOCKED/);
    }
  }
});

test('another solve in a flop\'s place, asked for by the flop\'s name: said in the gate, from the solve as it is by then', async (t) => {
  let holds = null;
  const { service, spot, solved, said, send } = lab(t, { gate: async (dir, hooks) => { await holds?.(); return labGate(dir, hooks); } });
  const { spotId: river } = await service.spot(RIVER, () => {});
  const { spotId: other } = await service.spot({ ...RIVER, board: ['Ks', '9d', '4c', '7h', '3s'] }, () => {});
  const spotId = await spot();
  const pushFold = { seats: 2, stacksBb: [10, 10], ante: false, payouts: null };
  let there;
  for (const kind of ['river', 'push/fold']) for (const what of ['stays', 'is replaced']) {
    holds = null;
    const { solveId } = await solved(spotId, { iterations: 2, ...(there ? { replace: there } : {}) });
    said.length = 0;
    // The gate is asked as its turn comes, as the flop's place is taken, before the new solve is made, and as that is told of.
    const last = 4;
    let calls = 0;
    let letGo;
    const held = new Promise((resolve) => { letGo = resolve; });
    holds = async () => { calls += 1; if (calls === last) await held; };
    const asked = errorOrNot(kind === 'river' ? service.solve({ spotId: river, iterations: 1000, replace: solveId }, send) : service.pushfoldSolve({ ...pushFold, replace: solveId }, send));
    await until(() => calls === last);
    // (What there is now: another request names no flop, and is told so at once.)
    const now = await errorOf(service.solve({ spotId: other, iterations: 2 }));
    assert.equal(now.code, 'LAB_OCCUPIED');
    there = now.solve.solveId;
    if (what === 'is replaced') ({ solveId: there } = await service.solve({ spotId: other, iterations: 2, replace: there }));
    assert.equal(said.length, 0);
    // (The river solve goes on while its answer waits: what is said then is how far it is by then.)
    let far = null;
    if (kind === 'river' && what === 'stays') {
      far = await until(async () => { const { solve } = await errorOf(service.solve({ spotId: other, iterations: 2 })); return solve.iteration > (now.solve.iteration ?? 0) + 2 ? solve.iteration : null; });
    }
    letGo();
    const { code, value } = await asked;
    const name = `${kind}, ${what}`;
    if (what === 'stays') {
      assert.deepEqual([code, said.length, said[0].locked], [null, 1, true], name);
      assert.deepEqual(said[0].payload, kind === 'river' ? { solve: value } : value, name);
      assert.equal(kind === 'river' ? value.solveId : value.pushfold.id, there, name);
      if (far !== null) assert.ok(said[0].payload.solve.iteration >= far, `${said[0].payload.solve.iteration} < ${far}`);
    } else assert.deepEqual([code, said.map((one) => [one.code, one.locked, one.payload])], ['LAB_NOT_FOUND', [['LAB_NOT_FOUND', true, undefined]]], name);
  }
});

test('a gate that was open when it was asked and then failed: what was to be done is not done, and that is said in the gate', async (t) => {
  for (const run of [true, false]) {
    let fails = false;
    let calls = 0;
    const { store, service, made, spot, solved, said, send } = lab(t, { gate: async (dir, hooks) => {
      calls += 1;
      const out = await labGate(dir, hooks);
      if (!fails || calls !== 1) return out;
      if (run) session(store, openRun());
      throw Object.assign(new Error('injected'), { code: 'EPERM' });
    } });
    const { spotId: river } = await service.spot(RIVER, () => {});
    const spotId = await spot();
    const other = await spot(SLOW);
    const { solveId } = await solved(spotId, { iterations: 5 });
    const posted = made[0].posted.length;
    fails = true;
    for (const [what, ask] of [['another flop', () => service.solve({ spotId: other, replace: solveId }, send)], ['other settings', () => service.solve({ spotId, threads: 1, replace: solveId }, send)], ['more', () => service.solve({ spotId, iterations: 9 }, send)],
      ['a river', () => service.solve({ spotId: river, replace: solveId }, send)], ['push/fold', () => service.pushfoldSolve({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null, replace: solveId }, send)]]) {
      session(store, null);
      calls = 0;
      said.length = 0;
      const code = run ? 'GRID_LOCKED' : 'LAB_RECORD_FAILED';
      assert.equal(await codeOf(ask()), code, what);
      // (What the gate itself says is written by the route: it holds no lock then.)
      assert.deepEqual([calls, said.map((one) => [one.code, one.locked])], [2, run ? [] : [[code, true]]], what);
      assert.deepEqual([made.length, made[0].terminated, made[0].posted.length], [1, false, posted], what);
    }
  }
});

test('a gate that fails at its own work is no answer: what went wrong is said in the gate, or that the state is not known', async (t) => {
  const broken = (code) => Object.assign(new Error('injected'), { code });
  // Where it fails: before a run could be looked for (its lock's directory cannot be made), as a view is recorded, as the lock is let go of.
  let fault = null;
  let calls = 0;
  const { store, service, ask, said, send, spot, solved } = await served(t, { gate: async (dir, hooks) => {
    calls += 1;
    if (fault === 'lock' || (fault === 'lock once' && calls === 1)) throw broken('EIO');
    if (fault === 'record') return labGate(dir, { ...hooks, plan: hooks.plan && ((...args) => { const wanted = hooks.plan(...args); if (wanted.ledger.length || wanted.file.length) throw broken('ENOSPC'); return wanted; }) });
    if (fault === 'record, then a run' && calls === 1) { session(store, openRun()); throw broken('ENOSPC'); }
    const out = await labGate(dir, hooks);
    if (fault === 'release') throw broken('EPERM');
    return out;
  } });
  const spotId = await spot();
  const { solveId, revision } = await solved(spotId, { iterations: 5 });
  const text = async (...asked) => { calls = 0; const { status, text: body } = await ask(...asked); return [status, body]; };
  const requests = [['GET', `solve?id=${solveId}`], ['POST', 'node', { solveId, path: [], revision }], ['POST', 'node', { solveId, path: [9], revision }], ['POST', 'node', { solveId, path: 1 }], ['POST', 'stop', { solveId }],
    ['POST', 'estimate', { spotId }], ['POST', 'solve', { spotId, iterations: 9 }], ['POST', 'solve', { spotId, threads: 1 }], ['POST', 'solve', { spotId, threads: 1, replace: solveId }], ['POST', 'spot', FLOP], ['POST', 'spot-ranges', { spotId }],
    ['POST', 'spot-edit', { spotId, ranges: QUICK }], ...mixed({ solveId, river: 'a'.repeat(24) })];
  // Whether a run is open cannot be known, and is not guessed: one is, and then none is.
  for (const run of [openRun(), null]) {
    session(store, run);
    fault = 'lock';
    for (const asked of requests) assert.deepEqual(await text(...asked), [409, '{"ok":false,"code":"STUDY_BUSY"}'], `${asked[0]} ${asked[1]}`);
    fault = 'lock once';
    for (const asked of requests) assert.deepEqual(await text(...asked), run ? [409, '{"ok":false,"code":"GRID_LOCKED"}'] : [503, '{"ok":false,"code":"LAB_RECORD_FAILED"}'], `once, ${asked[0]} ${asked[1]}`);
  }
  assert.equal((await service.status(solveId)).iteration, 5, 'it was not told to go on');
  // A view that could not be recorded: said in a hold of its own; a run that opens before that is all there is to hear.
  fault = 'record';
  assert.deepEqual(await text('POST', 'spot', { ...FLOP, opener: 'CO' }), [503, '{"ok":false,"code":"LAB_RECORD_FAILED"}']);
  said.length = 0;
  assert.equal(await codeOf(service.spot({ ...FLOP, opener: 'CO' }, send)), 'LAB_RECORD_FAILED');
  assert.deepEqual(said.map(({ code, locked: held }) => [code, held]), [['LAB_RECORD_FAILED', true]]);
  fault = 'record, then a run';
  assert.deepEqual(await text('POST', 'spot', { ...FLOP, opener: 'CO' }), [409, '{"ok":false,"code":"GRID_LOCKED"}']);
  session(store, null);
  // What was written before the lock could not be let go of is the answer: nothing is written after it.
  fault = 'release';
  said.length = 0;
  calls = 0;
  await codeOf(service.status(solveId, send));
  await codeOf(service.node({ solveId, path: [9], revision }, send));
  assert.deepEqual([calls, said.length], [2, 2]);
  // Closed, the lab has no gate.
  fault = null;
  await service.dispose();
  assert.deepEqual(await text('GET', `solve?id=${solveId}`), [409, '{"ok":false,"code":"STUDY_BUSY"}']);
});

test('what is decided before a spot or a solve is looked at stays what it is, and is the same for a flop as for a river', async (t) => {
  // By name: LOCKED (the drill lock is not to be had, or the service cannot read its own files for a moment), STUDY_BUSY (the drill's state cannot be read), a refused
  // authorization, and a body that cannot be read.
  let held = false;
  const { store, port, service, spot, solved } = await served(t, { gate: (dir, hooks) => (held ? Promise.reject(Object.assign(new Error('held'), { code: 'LOCKED' })) : labGate(dir, hooks)),
    limits: { ...LAB_LIMITS, lockRetries: 2, lockRetryMs: 1 } });
  const flop = await solved(await spot(), { iterations: 5 });
  const { spotId: river } = await service.spot(RIVER, () => {});
  const said = async (route, body, { token = TOKEN, origin = null, raw = null } = {}) => {
    const post = route.startsWith('solve?') ? { method: 'GET' } : { method: 'POST', body: raw ?? JSON.stringify(body) };
    const response = await fetch(`http://127.0.0.1:${port}/api/lab/${route}`, { ...post, headers: { 'x-drill-token': token, 'content-type': 'application/json', connection: 'close', ...(origin ? { origin } : {}) } });
    return [response.status, await response.text()];
  };
  const asked = [['node', { solveId: flop.solveId, path: [] }], ['stop', { solveId: flop.solveId }], [`solve?id=${flop.solveId}`], ['solve', { spotId: flop.spotId, iterations: 5 }], ['estimate', { spotId: flop.spotId }], ['estimate', { spotId: flop.spotId, threads: 0 }]];
  const ranges = ['spot-ranges', { spotId: river }];
  for (const [what, before, options, want] of [
    ['the lock', () => { held = true; }, {}, [409, '{"ok":false,"code":"LOCKED"}']],
    ['the state', () => { held = false; fs.writeFileSync(training(store, 'drill-session.json'), '{'); }, {}, [409, '{"ok":false,"code":"STUDY_BUSY"}']],
    ['the token', () => { session(store, openRun()); }, { token: 'another' }, [401, '{"ok":false,"code":"UNAUTHORIZED"}']],
    ['the origin', () => {}, { origin: 'http://example.test' }, [403, '{"ok":false,"code":"FORBIDDEN"}']],
  ]) {
    before();
    const one = await said(...ranges, options);
    assert.deepEqual(one, want, `${what}: a river`);
    for (const [route, body] of asked) assert.deepEqual(await said(route, body, options), one, `${what}: ${route}`);
  }
  // (A run is open.) The body cannot be read, whichever spot it would have named.
  for (const id of [flop.spotId, river]) assert.deepEqual(await said('spot-ranges', null, { raw: `{"spotId":"${id}"` }), [400, '{"ok":false,"code":"BAD_JSON"}']);
  // Or it is larger than any: that is told by its length alone, before a byte of it is read, and the connection is closed.
  // (So it is not sent: on Windows the reset of that close can come before the answer. A connection of its own.)
  const oversized = await new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/lab/spot-ranges', agent: false,
      headers: { 'x-drill-token': TOKEN, 'content-type': 'application/json', 'content-length': String(70_000) } }, (incoming) => {
      let text = '';
      incoming.once('error', reject);
      incoming.on('data', (chunk) => { text += chunk; });
      incoming.on('end', () => resolve([incoming.statusCode, text]));
    });
    request.on('error', reject);
    request.end();
  });
  assert.deepEqual(oversized, [413, '{"ok":false,"code":"PAYLOAD_TOO_LARGE"}']);
});

test('during a measurement run stop stops the flop solve', async (t) => {
  const { store, ask, json, made, spot } = await served(t);
  const spotId = await spot(SLOW);
  const { solve: { solveId } } = await json('POST', 'solve', { spotId, iterations: 1000 });
  await until(async () => ((await json('GET', `solve?id=${solveId}`)).solve.iteration ?? 0) > 0);
  session(store, openRun());
  assert.deepEqual(await ask('POST', 'stop', { solveId }).then(({ status, text }) => [status, text]), [409, '{"ok":false,"code":"GRID_LOCKED"}']);
  await until(() => made[0].types().includes('stop'), 'the stop reaches the solve while the run is open');
  session(store, null);
  // The solve ends at the end of the iterations under way, however long they take.
  const stopped = await until(async () => { const { solve } = await json('GET', `solve?id=${solveId}`); return solve.running ? null : solve; }, 'the solve stops');
  assert.deepEqual([stopped.state, stopped.stopped, stopped.running], ['done', 'stopped', false]);
  assert.ok(stopped.iteration > 0 && stopped.iteration < 1000);
  await sleep(40);
  assert.equal((await json('GET', `solve?id=${solveId}`)).solve.iteration, stopped.iteration, 'it does not go on');
  assert.deepEqual(made[0].types().filter((type) => type === 'stop').length, 1);
});

test('what a stop is told during a measurement run says nothing of the solve: the same bytes whatever became of it', async (t) => {
  const heard = new Map();
  const told = async (what, it, solveId) => { session(it.store, openRun()); const { status, type, text } = await it.ask('POST', 'stop', { solveId }); session(it.store, null); heard.set(what, `${status} ${type} ${text}`); };
  for (const [what, ranges, iterations] of [['it converged', [{ AA: 1 }, { AA: 1 }], 30], ['it did not', SLOW, 30], ['it did two iterations', SLOW, 2]]) {
    const it = await served(t);
    const { solveId } = await it.solved(await it.spot(ranges), { iterations });
    await told(what, it, solveId);
    await told(`${what}: again`, it, solveId);
    it.made[0].lose();
    await until(async () => (await it.service.status(solveId)).state === 'failed');
    await told(`${what}, and failed`, it, solveId);
    const { solveId: next } = await it.solved(await it.spot(SLOW), { iterations: 2 });
    await told(`${what}, and was replaced`, it, solveId);
    assert.notEqual(next, solveId);
  }
  const it = await served(t);
  await told('there is none', it, `flop-${'e'.repeat(24)}`);
  const { solve: { solveId } } = await it.json('POST', 'solve', { spotId: await it.spot(SLOW), iterations: 1000 });
  await told('it is starting or runs', it, solveId);
  await until(async () => (await it.json('GET', `solve?id=${solveId}`)).solve.state === 'done', 'it was stopped');
  assert.deepEqual([...new Set(heard.values())], ['409 application/json; charset=utf-8 {"ok":false,"code":"GRID_LOCKED"}'], [...heard].join('\n'));
  assert.equal(heard.size, 14);
});

test('a stop asked for while an earlier one is on its way and the solve was told to go on in between stops what goes on', async (t) => {
  // The solver holds its last iteration: a stop, a request to go on and another stop wait for it in that order.
  let letGo;
  let holdAt = null;
  const wrap = (made) => {
    const { kernel } = made;
    const iterate = kernel.iterate.bind(kernel);
    kernel.iterate = async (...args) => { const out = await iterate(...args); if (kernel.iteration === holdAt) await new Promise((resolve) => { letGo = resolve; }); return out; };
    return made;
  };
  const { store, service, made, spot } = lab(t, { workers: { wrap } });
  const spotId = await spot(SLOW);
  holdAt = 3;
  const { solveId } = await service.solve({ spotId, iterations: 3 });
  await until(() => letGo);
  const first = codeOf(service.stop(solveId));
  await until(() => made[0].types().includes('stop'));
  const more = codeOf(service.solve({ spotId, iterations: 1000 }));
  await until(() => made[0].types().includes('more'));
  session(store, openRun());
  const second = [codeOf(service.stop(solveId)), codeOf(service.stop(solveId))];
  await sleep(10);
  assert.deepEqual(made[0].types().filter((type) => type !== 'threads'), ['start', 'stop', 'more', 'stop'], 'one on either side');
  holdAt = null;
  letGo();
  assert.deepEqual(await Promise.all([first, more, ...second]), ['GRID_LOCKED', 'GRID_LOCKED', 'GRID_LOCKED', 'GRID_LOCKED']);
  await sleep(40);
  session(store, null);
  const stood = await service.status(solveId);
  assert.deepEqual([stood.state, stood.stopped], ['done', 'stopped']);
  assert.ok(stood.iteration < 100, `${stood.iteration}`);
});

test('a request to go on that waits for the lock while a later one stops the solve does not set it going again', async (t) => {
  const { store, service, made, spot, solved } = lab(t, { limits: { ...LAB_LIMITS, lockRetryMs: 5, lockRetries: 2000 } });
  const spotId = await spot(SLOW);
  const { solveId } = await solved(spotId, { iterations: 3 });
  const { withDrillLock } = await import('../tools/drill-cli.js');
  const held = async (run) => {
    let letGo;
    const holding = withDrillLock(store, () => new Promise((resolve) => { letGo = resolve; }));
    await until(() => letGo);
    const out = await run();
    letGo();
    await holding;
    return out;
  };
  const [more, stop] = await held(async () => { const both = [service.solve({ spotId, iterations: 1000 }), service.stop(solveId)]; await until(() => made[0].types().includes('stop')); return both; });
  assert.deepEqual([(await more).state, (await stop).state], ['done', 'done']);
  assert.deepEqual(made[0].types().filter((type) => type === 'more'), []);
  // The other way round it goes on: the stop came first.
  const [earlier, later] = await held(async () => { const both = [service.stop(solveId), service.solve({ spotId, iterations: 4 })]; await sleep(20); return both; });
  await Promise.all([earlier, later]);
  await until(async () => (await service.status(solveId)).iteration === 4);
});

test('whether a solve goes on is decided by the order in which it was asked to go on and to stop, however long either waits to come in', async (t) => {
  const { store, ask, json, service, made, spot, solved } = await served(t, { limits: { ...LAB_LIMITS, lockRetryMs: 5, lockRetries: 2000 } });
  let came = 0;
  const { enter } = service;
  service.enter = (send) => { came += 1; return enter(send); };
  const spotId = await spot(SLOW);
  const { solveId } = await solved(spotId, { iterations: 3 });
  const { withDrillLock } = await import('../tools/drill-cli.js');
  const more = (iterations) => ask('POST', 'solve', { spotId, iterations });
  const stop = () => ask('POST', 'stop', { solveId });
  const stops = () => made[0].types().filter((type) => type === 'stop').length;
  /** Asks for both while the drill lock is held elsewhere, the second once the first has come in; `meanwhile` a run opens and closes. */
  const held = async (requests, meanwhile = false) => {
    let letGo;
    const holding = withDrillLock(store, () => new Promise((resolve) => { letGo = resolve; }));
    await until(() => letGo);
    const answers = [];
    for (const [request, arrived] of requests) { const [from, stopped] = [came, stops()]; answers.push(request()); await until(() => (arrived === 'stop' ? stops() > stopped : came > from), 'it has come in'); }
    if (meanwhile) { session(store, openRun()); await sleep(20); session(store, null); }
    letGo();
    await holding;
    return Promise.all(answers);
  };
  for (const meanwhile of [false, true]) {
    const answers = await held([[() => more(1000), 'more'], [stop, 'stop']], meanwhile);
    assert.deepEqual(answers.map(({ status, text }) => [status, JSON.parse(text).solve?.state]), [[200, 'done'], [200, 'done']]);
    await sleep(20);
    assert.deepEqual(made[0].types().filter((type) => type === 'more'), [], 'the stop came later: it does not go on');
    assert.equal((await json('GET', `solve?id=${solveId}`)).solve.iteration, 3);
  }
  // The other way round it goes on.
  await held([[stop, 'stop'], [() => more(4), 'more']]);
  await until(async () => (await json('GET', `solve?id=${solveId}`)).solve.iteration === 4);
});

/** Lab requests (`[method, route, body]`) whose bodies end in the same turn of the event loop. Their answers, in order. */
const inOneTurn = (port, requests) => pipelined(port, requests.map(([method, route, body]) => ({ method, path: `/api/lab/${route}`, headers: { 'x-drill-token': TOKEN }, body })));

test('a stop and a request to go on whose bodies end in the same turn are taken in the order they came in', async (t) => {
  for (const order of [['stop', 'more'], ['more', 'stop']]) {
    const { store, service, made, spot, solved } = lab(t);
    // Both wait where the server proves the store is its own, and go on together: their bodies are read in the same turn.
    let release = null;
    let came = 0;
    const handle = await startDrillServer({ storeDir: store, token: TOKEN, labService: service, beforeRequest: () => { if (!release) return undefined; came += 1; return release.wait; } });
    t.after(() => handle.close());
    const spotId = await spot(SLOW);
    const { solveId } = await solved(spotId, { iterations: 3 });
    const requests = { stop: ['POST', 'stop', { solveId }], more: ['POST', 'solve', { spotId, iterations: 4 }] };
    let go;
    release = { wait: new Promise((resolve) => { go = resolve; }) };
    const answers = inOneTurn(handle.port, order.map((name) => requests[name]));
    await until(() => came === 2, 'both have come in');
    release = null;
    go();
    assert.deepEqual((await answers).map(({ status }) => status), [200, 200], order.join());
    await sleep(20);
    await until(async () => (await service.status(solveId)).state === 'done', 'it stands');
    // A stop that came first is over by the time the request to go on comes: it goes on. One that came later keeps it where it is.
    assert.deepEqual([(await service.status(solveId)).iteration, made[0].types().includes('more')], order[0] === 'stop' ? [4, true] : [3, false], order.join());
  }
});

test('#586: of a stop and a request to go on that waited while the service could not read its files, the later one wins', async (t) => {
  for (const order of [['stop', 'more'], ['more', 'stop']]) {
    const { store, service, spot, solved } = lab(t);
    let refusals = 0;
    let looks = 0;
    let over = false;
    const look = () => { looks += 1; if (refusals > 0) { refusals -= 1; throw new Error('refused'); } };
    const check = createSelfCheck({ look, checkpoint: look, momentary: () => true, failed: (who, error) => { over = true; throw error; }, confirm: () => {}, stopping: () => over, delay: () => 60_000 });
    t.after(() => check.end());
    const handle = await startDrillServer({ storeDir: store, token: TOKEN, labService: service, beforeRequest: () => check.admit() });
    t.after(() => handle.close());
    const spotId = await spot(SLOW);
    const { solveId } = await solved(spotId, { iterations: 3 });
    // (Far more than it can do before the stop behind it is heard, when it comes first.)
    const requests = { stop: ['POST', 'stop', { solveId }], more: ['POST', 'solve', { spotId, iterations: order[0] === 'stop' ? 4 : 1000 }] };
    refusals = 1;
    looks = 0;
    const statuses = (await inOneTurn(handle.port, order.map((name) => requests[name]))).map(({ status }) => status);
    // The one refused look, and the checkpoint's for both.
    assert.deepEqual([statuses, looks], [[200, 200], 2], order.join());
    await sleep(20);
    await until(async () => (await service.status(solveId)).state === 'done', 'it stands');
    const { iteration } = await service.status(solveId);
    if (order[0] === 'stop') assert.equal(iteration, 4, order.join());
    else assert.ok(iteration < 1000, `${order.join()}: it went on to ${iteration}`);
  }
});

test('a stop and a request to go on that come in while the solve is still starting are taken in the order they came in', async (t) => {
  for (const order of [['stop', 'more'], ['more', 'stop']]) {
    // The solve's child does not stand yet: both are heard while it starts, and what they do waits for it.
    let stand;
    const standing = new Promise((resolve) => { stand = resolve; });
    const { store, service, made, spot, said, send } = lab(t, { workers: { wrap: async (solve) => { await standing; return solve; } } });
    let release = null;
    let came = 0;
    const handle = await startDrillServer({ storeDir: store, token: TOKEN, labService: service, beforeRequest: () => { if (!release) return undefined; came += 1; return release.wait; } });
    t.after(() => handle.close());
    const spotId = await spot(SLOW);
    const started = service.solve({ spotId, iterations: 3 }, send);
    await until(() => said.length === 1, 'it is accepted');
    const { solveId, state } = said[0].payload.solve;
    assert.equal(state, 'starting');
    const requests = { stop: ['POST', 'stop', { solveId }], more: ['POST', 'solve', { spotId, iterations: 4 }] };
    let go;
    release = { wait: new Promise((resolve) => { go = resolve; }) };
    const answers = inOneTurn(handle.port, order.map((name) => requests[name]));
    await until(() => came === 2, 'both have come in');
    release = null;
    go();
    await ticks(8);
    stand();
    await started;
    const statuses = (await answers).map(({ status }) => status);
    await until(async () => (await service.status(solveId)).state === 'done', 'it stands');
    const { iteration, stopped } = await service.status(solveId);
    // A stop that came first is over once the request to go on comes: it goes on to its target. One that came later stops it.
    if (order[0] === 'stop') assert.deepEqual([statuses, iteration, stopped, made[0].types()], [[200, 200], 4, 'target', ['start', 'stop', 'more']], order.join());
    else assert.deepEqual([statuses, stopped, made[0].types(), iteration < 4], [[200, 200], 'stopped', ['start', 'stop'], true], order.join());
  }
});

test('a request that gave up waiting for its turn leaves the queue once: its place is not counted free twice', async (t) => {
  const { service, made, spot, solved } = lab(t, { limits: { ...LAB_LIMITS, queueMs: 60, queued: 2 } });
  const spotId = await spot(SLOW);
  const { solveId } = await solved(spotId, { iterations: 3 });
  // The first holds the turn while the child's answer is held; the second waits, gives up, and is passed over when its turn comes.
  let open = made[0].hold();
  const first = codeOf(service.solve({ spotId, iterations: 5 }));
  assert.equal(await codeOf(service.solve({ spotId, iterations: 7 })), 'LAB_BUSY');
  open();
  assert.equal(await first, null);
  await until(async () => (await service.status(solveId)).state === 'done', 'it stands');
  // Two places again, no more: the third is refused as it comes.
  open = made[0].hold();
  const again = [codeOf(service.solve({ spotId, iterations: 9 })), codeOf(service.solve({ spotId, iterations: 11 }))];
  await ticks();
  assert.equal(await Promise.race([codeOf(service.solve({ spotId, iterations: 13 })), ticks().then(() => 'it waits')]), 'LAB_BUSY');
  open();
  await Promise.all(again);
});

test('the first status after a measurement run closes is the full status', async (t) => {
  const { store, json, service, spot, solved } = await served(t);
  const river = await solved((await service.spot(RIVER, () => {})).spotId, { iterations: 2 });
  const spotId = await spot();
  const before = await solved(spotId, { iterations: 30, replace: river.solveId });
  for (const mode of ['assessment', 'retest', 'transfer']) {
    session(store, openRun(mode));
    assert.equal((await json('GET', `solve?id=${before.solveId}`)).code, 'GRID_LOCKED');
    session(store, null);
    const { status, ok, solve } = await json('GET', `solve?id=${before.solveId}`);
    assert.deepEqual([status, ok, solve], [200, true, before], mode);
  }
  assert.deepEqual(Object.keys(before).filter((key) => key !== 'engine'), Object.keys(river), 'the same as a river solve says, and how its loops run (#502)');
  assert.equal(before.engine, 'wasm');
  assert.deepEqual([before.revision, before.hands], [before.iteration, [6, 3]]);
});

// ---------------------------------------------------------------- decided where it is written
test('what a status or a question is told is decided under the lock: the solve failed, or was let go of, while it waited', async (t) => {
  for (const [what, expected] of [['fails', { status: 'failed', node: 'LAB_FAILED', stop: 'LAB_FAILED' }], ['is let go of', { status: 'LAB_NOT_FOUND', node: 'LAB_NOT_FOUND', stop: 'LAB_NOT_FOUND' }]]) {
    // (Nobody asks about it for that long: it is let go of. Nothing else takes a flop solve away while the lock is held.)
    const limits = ownLimits({ lockRetryMs: 5, lockRetries: 2000 });
    const { store, service, made, spot, solved } = lab(t, { limits });
    const spotId = await spot();
    const { solveId, revision } = await solved(spotId, { iterations: 5 });
    // Another process of ours holds the drill lock: everything waits.
    let let_go;
    const { withDrillLock } = await import('../tools/drill-cli.js');
    const holding = withDrillLock(store, () => new Promise((resolve) => { let_go = resolve; }));
    await until(() => let_go);
    if (what !== 'fails') limits.idleMs = 150;
    const status = service.status(solveId).then((solve) => solve.state, (error) => error.code);
    const node = codeOf(service.node({ solveId, path: [], revision }, () => {}));
    const stop = codeOf(service.stop(solveId));
    await until(() => made[0].types().includes('node') && made[0].types().includes('stop'));
    await sleep(20);
    if (what === 'fails') made[0].lose();
    await until(() => made[0].terminated);
    let_go();
    await holding;
    assert.deepEqual({ status: await status, node: await node, stop: await stop }, expected, what);
  }
});

test('a client that hung up while its request waited for the lock is written nothing', async (t) => {
  const { store, service, spot, solved } = lab(t, { limits: { ...LAB_LIMITS, lockRetryMs: 5, lockRetries: 2000 } });
  const spotId = await spot();
  const { solveId, revision } = await solved(spotId, { iterations: 5 });
  const { withDrillLock } = await import('../tools/drill-cli.js');
  for (const asked of [(send) => service.status(solveId, send), (send) => service.stop(solveId, send), (send) => service.node({ solveId, path: [], revision }, send),
    (send) => service.node({ solveId, path: [], revision: revision + 1 }, send), (send) => service.solve({ spotId, iterations: 9 }, send), (send) => service.estimate({ spotId }, send), (send) => service.deal({ solveId }, send)]) {
    const written = [];
    let gone = false;
    const send = Object.assign((payload) => written.push(payload), { refuse: (error) => written.push(error), gone: () => gone });
    let let_go;
    const holding = withDrillLock(store, () => new Promise((resolve) => { let_go = resolve; }));
    await until(() => let_go);
    const told = codeOf(asked(send));
    await sleep(15);
    gone = true;
    let_go();
    await holding;
    assert.equal(await told, 'CLIENT_GONE');
    assert.deepEqual(written, []);
  }
  assert.equal((await service.status(solveId)).iteration, 5, 'the request to go on was not taken either');
});

test('every answer and every refusal about a flop solve is written while the drill lock is held', async (t) => {
  const { service, said, send, spot, solved } = lab(t);
  const spotId = await spot();
  const { solveId, revision } = await solved(spotId, { iterations: 5 });
  await service.status(solveId, send);
  await service.node({ solveId, path: [], revision }, send);
  await service.estimate({ spotId }, send);
  // A question and a grade, the flop's since #445 PR-D, and the answer to the question.
  const { question } = await service.deal({ solveId, revision }, send);
  await service.grade({ solveId, path: [], side: 0, hand: ['Ah', 'Ad'], action: 0, revision }, send);
  await service.answer({ questionId: question.questionId, action: 0 }, send);
  // A hand outside the ranges is answered too (#542), like any other.
  await service.node({ solveId, path: [], side: 0, hand: ['Qh', 'Qd'], revision }, send);
  await service.grade({ solveId, path: [], side: 0, hand: ['Qh', 'Qd'], action: 0, revision }, send);
  await service.stop(solveId, send);
  await service.solve({ spotId, iterations: 6 }, send);
  assert.deepEqual(said.splice(0).map((one) => [one.code, one.locked]), Array.from({ length: 10 }, () => [undefined, true]));
  await until(async () => (await service.status(solveId)).state === 'done');
  const refusals = [
    [() => service.node({ solveId, path: [], revision: 99 }, send), 'LAB_STALE'], [() => service.node({ solveId, path: [9] }, send), 'LAB_SPEC_INVALID'],
    [() => service.grade({ solveId, path: [], side: 0, hand: ['Ah', 'Ad'], action: 0, revision: 99 }, send), 'LAB_STALE'],
    [() => service.answer({ questionId: 'a'.repeat(24), action: 0 }, send), 'LAB_QUESTION_GONE'],
    [() => service.answer({ questionId: `flop-${'a'.repeat(24)}`, action: 0 }, send), 'LAB_QUESTION_GONE'],
    [() => service.solve({ spotId, threads: 1 }, send), 'LAB_OCCUPIED'], [() => service.solve({ spotId, threads: 99 }, send), 'LAB_SPEC_INVALID'],
    // A flop is not solved against a bot (#487).
    [() => service.solve({ spotId, exploit: { policyId: 'tag-v3', side: 0 } }, send), 'LAB_SPEC_INVALID', 'exploit-spot'],
    [() => service.estimate({ spotId, memoryShare: 0.7 }, send), 'LAB_SPEC_INVALID'], [() => service.spot({ ...FLOP, depth: 7 }, send), 'LAB_SPEC_INVALID'],
    [() => service.spot({ ...FLOP, tree: 'standard', depth: 100 }, send), 'LAB_TOO_LARGE', 'shape'],
    [() => service.editSpot({ spotId, ranges: [{ KK: 1 }, { KK: 0 }] }, send), 'LAB_RANGE_EMPTY'],
  ];
  for (const [ask, code, reason] of refusals) {
    const error = await errorOf(ask());
    assert.deepEqual([error.code, error.reason], [code, reason], code);
    assert.deepEqual(said.splice(0).map((one) => [one.code, one.error.reason, one.locked]), [[code, reason, true]]);
  }
});

test('a run that opens between a flop answer and its way out stops it, what was computed and what was refused alike', async (t) => {
  let arm = false;
  // The run opens as the gate is asked, after everything before it was worked out.
  const { store, service, said, send, spot, solved, made } = lab(t, { gate: (dir, hooks) => { if (arm) session(store_(), openRun()); return labGate(dir, hooks); } });
  function store_() { return store; }
  const spotId = await spot();
  const { solveId, revision } = await solved(spotId, { iterations: 5 });
  for (const ask of [() => service.status(solveId, send), () => service.node({ solveId, path: [], revision }, send), () => service.node({ solveId, path: [], revision: 99 }, send),
    () => service.estimate({ spotId }, send), () => service.stop(solveId, send), () => service.solve({ spotId, iterations: 9 }, send), () => service.spot(FLOP, send), () => service.spot({ ...FLOP, tree: 'standard', depth: 100 }, send)]) {
    session(store, null);
    const rows = ledger(store).length;
    arm = true;
    const error = await errorOf(ask());
    arm = false;
    assert.deepEqual([error.code, error.reason, said.length, ledger(store).length], ['GRID_LOCKED', undefined, 0, rows]);
  }
  session(store, null);
  assert.equal((await service.status(solveId)).iteration, 5, 'the request to go on was not taken');
  assert.equal(made[0].types().includes('more'), false);
});

// ---------------------------------------------------------------- starting
test('a flop solve is accepted under the lock, before its child stands ready; a run that is open starts none and says nothing of whether it fits', async (t) => {
  const { store, service, said, send, spot, made } = lab(t);
  const spotId = await spot();
  const memory = { value: Infinity };
  const small = lab(t, { store: newStore(), memory: () => memory.value });
  const answer = service.solve({ spotId, iterations: 30 }, send);
  await until(() => said.length === 1);
  const { payload, locked: held } = said[0];
  assert.deepEqual([payload, held], [{ solve: { solveId: payload.solve.solveId, spotId, street: 'flop', state: 'starting', target: 30 } }, true]);
  // In that state, until the child says it stands.
  const { solveId } = payload.solve;
  assert.deepEqual(await answer, payload.solve);
  await until(async () => (await service.status(solveId)).state === 'done');
  const start = made[0].posted[0];
  assert.deepEqual(Object.keys(start).sort(), ['active', 'deadlineMs', 'goal', 'id', 'maxBytes', 'spec', 'target', 'type', 'workers']);
  assert.deepEqual([start.type, start.workers, start.active, start.target, start.goal, start.deadlineMs], ['start', 2, 2, 30, LAB_LIMITS.goalShare, LAB_LIMITS.flop.deadlineMs]);

  // One that does not fit, and one that does, with a run open: the same refusal.
  const id = await small.spot();
  for (const value of [Infinity, 1]) {
    memory.value = value;
    session(small.store, openRun());
    const refused = await errorOf(small.service.solve({ spotId: id }, small.send));
    assert.deepEqual([refused.code, refused.needed, refused.limit, small.said.length, small.made.length], ['GRID_LOCKED', undefined, undefined, 0, 0]);
    session(small.store, null);
  }
  const refused = await errorOf(small.service.solve({ spotId: id }, small.send));
  assert.deepEqual([refused.code, refused.reason, refused.limit, small.made.length, small.said[0].locked], ['LAB_TOO_LARGE', 'memory', 1, 0, true]);
  assert.ok(refused.needed > 1);
  assert.equal(ledger(store).length, ledger(small.store).length, 'a solve records no view of its own');
});

test('a flop start that would not fit ends nothing: the solve in the place it asks for, a flop\'s or a river\'s, stays as it was', async (t) => {
  for (const kind of ['flop', 'river']) await t.test(kind, async () => {
    // A machine on which a flop solve fits in 60% of its memory and in nothing less; a river solve fits as ever.
    const { service, made, spot } = lab(t, { memory: (...asked) => (asked.length === 0 || asked[1] === 0.6 ? 64 * GIB : 1) });
    const first = kind === 'flop' ? await service.solve({ spotId: await spot(), memoryShare: 0.6, iterations: 3 })
      : await service.solve({ spotId: (await service.spot(RIVER, () => {})).spotId, iterations: 3 });
    const stood = await until(async () => { const status = await service.status(first.solveId); return status.state === 'done' ? status : null; }, 'it stands');
    const solvers = made.length;
    const refused = await errorOf(service.solve({ spotId: await spot(QUICK, { depth: 10 }), replace: first.solveId }));
    assert.deepEqual([refused.code, refused.reason], ['LAB_TOO_LARGE', 'memory']);
    assert.deepEqual(await errorOrNot((async () => service.status(first.solveId))()), { code: null, value: stood }, 'the solve in its place is as it was');
    assert.deepEqual([made.length, made.filter((solver) => solver.terminateCalls).length], [solvers, 0], 'nothing was made or ended');
  });
  // The same spot with a share of memory that does not fit is another solve, refused as one: the solve of that spot stays.
  await t.test('the same flop spot, another share of memory', async () => {
    const { service, made, spot } = lab(t, { memory: (...asked) => (asked.length === 0 || asked[1] === 0.6 ? 64 * GIB : 1) });
    const spotId = await spot();
    const first = await service.solve({ spotId, memoryShare: 0.6, iterations: 3 });
    const stood = await until(async () => { const status = await service.status(first.solveId); return status.state === 'done' ? status : null; }, 'it stands');
    for (const replace of [undefined, first.solveId]) {
      const refused = await errorOf(service.solve({ spotId, memoryShare: 0.4, iterations: 5, replace }));
      assert.deepEqual([refused.code, refused.reason], ['LAB_TOO_LARGE', 'memory'], String(replace));
    }
    assert.deepEqual(await errorOrNot((async () => service.status(first.solveId))()), { code: null, value: stood }, 'the solve of that spot is as it was');
    assert.deepEqual([made.length, made.filter((solver) => solver.terminateCalls).length], [1, 0], 'nothing was made or ended');
    // (The same place asked for by a start that fits: that one takes it.)
    const taken = await service.solve({ spotId: await spot(QUICK, { depth: 10 }), memoryShare: 0.6, iterations: 3, replace: first.solveId });
    assert.notEqual(taken.solveId, first.solveId);
    assert.deepEqual([made.length, made[0].terminateCalls], [2, 1], 'the one in its place was ended for it');
  });
  // A push/fold solve in the place it names stays too: its thread goes on.
  await t.test('a push/fold solve', async () => {
    const threads = [];
    const pushFold = createPushFoldLab({ statusOf: () => ({ pair: 'present', triple: 'missing', tripleFile: '', build: [] }), load: () => undefined, makeThread: () => {
      const thread = Object.assign(new EventEmitter(), { unref() {}, terminated: false,
        postMessage: ({ id }) => { setImmediate(() => thread.emit('message', { id, ok: true, result: { progress: { phase: 'running', iterations: 0, maxIterations: 500, converged: false, done: false } } })); },
        async terminate() { thread.terminated = true; setImmediate(() => thread.emit('exit', 1)); return 1; } });
      threads.push(thread);
      return thread;
    } });
    const { service, made, spot, send, said } = lab(t, { pushFold, memory: (...asked) => (asked.length === 0 || asked[1] === 0.6 ? 64 * GIB : 1) });
    const { pushfold } = await service.pushfoldSolve({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
    const spotId = await spot();
    const refused = await errorOf(service.solve({ spotId, replace: pushfold.id }, send));
    assert.deepEqual([refused.code, refused.reason], ['LAB_TOO_LARGE', 'memory']);
    assert.deepEqual([threads.map((thread) => thread.terminated), made.length], [[false], 0], 'nothing was made or ended');
    await service.pushfoldStatus(pushfold.id, send);
    assert.equal(said.at(-1).payload.pushfold.id, pushfold.id, 'the push/fold solve is as it was');
    // (The same place asked for by a start that fits: that one takes it.)
    await service.solve({ spotId, memoryShare: 0.6, iterations: 3, replace: pushfold.id }, send);
    assert.deepEqual([threads.map((thread) => thread.terminated), made.length], [[true], 1], 'the push/fold solve was ended for it');
  });
});

test('what solving a spot takes is said only of a spot that is there as it is said: one let go of while the gate was asked is not found', async (t) => {
  let held = null;
  const { service } = lab(t, { limits: { ...LAB_LIMITS, spots: 2 }, gate: async (dir, hooks) => {
    if (held) { const it = held; held = null; it.reached(); await it.wait; }
    return labGate(dir, hooks);
  } });
  const { spotId } = await service.spot(FLOP, () => {});
  let go;
  let reached;
  const there = new Promise((resolve) => { reached = resolve; });
  held = { reached, wait: new Promise((resolve) => { go = resolve; }) };
  const asked = errorOrNot(service.estimate({ spotId }, () => {}));
  await there;
  // Two spots made meanwhile: the first is the oldest of more than the lab keeps.
  for (const depth of [10, 20]) await service.spot({ ...FLOP, depth }, () => {});
  assert.equal(await codeOf(service.spotRanges({ spotId }, () => {})), 'LAB_NOT_FOUND');
  go();
  assert.deepEqual(await asked, { code: 'LAB_NOT_FOUND' });
  // The same with a solve of another spot live: that spot is the solve's, not the one asked about.
  const { spotId: live } = await service.spot({ ...FLOP, depth: 40 }, () => {});
  const solve = await service.solve({ spotId: live, iterations: 3 });
  await until(async () => (await service.status(solve.solveId)).state === 'done', 'it stands');
  const { spotId: other } = await service.spot({ ...FLOP, depth: 60 }, () => {});
  const there2 = new Promise((resolve) => { reached = resolve; });
  held = { reached, wait: new Promise((resolve) => { go = resolve; }) };
  const asked2 = errorOrNot(service.estimate({ spotId: other }, () => {}));
  await there2;
  for (const depth of [10, 20]) await service.spot({ ...FLOP, depth }, () => {});
  go();
  assert.deepEqual(await asked2, { code: 'LAB_NOT_FOUND' });
  assert.equal((await service.estimate({ spotId: live }, () => {})).estimate.street, 'flop', 'the live solve\'s own spot is still there for it');
});

test('what solving a spot takes is said of the live solve\'s spot however many spots were made since, before the gate is asked or while it is', async (t) => {
  for (const when of ['before', 'while the gate is asked']) await t.test(when, async () => {
    let held = null;
    const { service } = lab(t, { limits: { ...LAB_LIMITS, spots: 2 }, gate: async (dir, hooks) => {
      if (held) { const it = held; held = null; it.reached(); await it.wait; }
      return labGate(dir, hooks);
    } });
    const { spotId } = await service.spot(FLOP, () => {});
    const solve = await service.solve({ spotId, iterations: 3 });
    await until(async () => (await service.status(solve.solveId)).state === 'done', 'it stands');
    const evict = async () => { for (const depth of [10, 20]) await service.spot({ ...FLOP, depth }, () => {}); };
    let asked;
    if (when === 'before') {
      await evict();
      asked = errorOrNot(service.estimate({ spotId }, () => {}));
    } else {
      let go;
      let reached;
      const there = new Promise((resolve) => { reached = resolve; });
      held = { reached, wait: new Promise((resolve) => { go = resolve; }) };
      asked = errorOrNot(service.estimate({ spotId }, () => {}));
      await there;
      await evict();
      go();
    }
    const { code, value } = await asked;
    assert.equal(code, null, 'the spot of the solve is there');
    assert.equal(typeof value.estimate.fits, 'boolean');
  });
});

test('a run that opens while the old solve is being let go of: the new one is not started, and the old one is gone', async (t) => {
  const { store, service, made, spot, solved } = lab(t);
  const first = await solved(await spot(), { iterations: 5 });
  const other = await spot(SLOW);
  let end;
  made[0].slowEnd = new Promise((resolve) => { end = resolve; });
  const asked = codeOf(service.solve({ spotId: other, replace: first.solveId }));
  await until(() => made[0].terminateCalls);
  session(store, openRun());
  end();
  assert.equal(await asked, 'GRID_LOCKED');
  assert.equal(made.length, 1);
  session(store, null);
  assert.equal(await codeOf(service.status(first.solveId)), 'LAB_NOT_FOUND');
});

test('what goes wrong as a flop solve is accepted leaves nothing behind: no child nobody owns, no rejection nobody heard', async (t) => {
  // The start cannot be posted: refused under the lock, and that solver ended.
  let refuse = true;
  const broken = lab(t, { workers: { refusePost: (message) => refuse && message.type === 'start' } });
  const spotId = await broken.spot();
  const refused = await errorOf(broken.service.solve({ spotId }, broken.send));
  assert.deepEqual([refused.code, broken.said.map(({ code, locked: held }) => [code, held])], ['LAB_FAILED', [['LAB_FAILED', true]]]);
  assert.equal(broken.made[0].terminated, true);
  refuse = false;
  assert.equal((await broken.solved(spotId, { iterations: 3 })).state, 'done', 'the next one starts');

  // The solver cannot be made.
  const none = lab(t, { createWorker: () => { throw new TypeError('injected'); } });
  assert.equal((await errorOf(none.service.solve({ spotId: await none.spot() }, none.send))).message, 'injected');

  // The answer cannot be written, or the lock cannot be let go of: the solve was started, and is the lab's.
  for (const how of ['write', 'release']) {
    let fail = false;
    // (The hold in which the solver is made: the one before it, as the turn of the request came, was let go of.)
    const it = lab(t, { gate: async (dir, hooks) => { const out = await labGate(dir, hooks); if (fail && how === 'release' && it.made.length > 0) throw new Error('injected'); return out; } });
    const id = await it.spot();
    fail = true;
    let solveId;
    const send = ({ solve }) => { solveId = solve.solveId; if (how === 'write') throw new Error('injected'); };
    assert.equal(await codeOf(it.service.solve({ spotId: id, iterations: 1000 }, send)), 'LAB_RECORD_FAILED', how);
    fail = false;
    assert.equal((await it.service.status(solveId)).state, 'running', how);
    assert.equal(it.made[0].terminated, false);
    await it.service.dispose();
    assert.equal(it.made[0].terminated, true, `${how}: closing ends it`);
  }
  await sleep(5);
  assert.deepEqual(unhandled, []);
});

test('a flop solve whose child refuses to start, or ends, is a failed one: its status says so, and the next may start', async (t) => {
  for (const how of ['refused', 'gone']) {
    const { service, made, spot, said, send } = lab(t, { workers: { wrap: (solve) => { if (how === 'refused' && made.length === 1) throw Object.assign(new Error('injected'), { code: 'SOLVER_INTERNAL' }); return solve; } } });
    const spotId = await spot();
    const asked = service.solve({ spotId, iterations: 1000 }, send);
    await until(() => said.length);
    if (how === 'gone') made[0].emit('exit', 1);
    const { solveId } = await asked;
    assert.equal((await service.status(solveId)).state, 'failed', how);
    assert.equal(await codeOf(service.node({ solveId, path: [] }, () => {})), 'LAB_FAILED');
    assert.equal(made[0].terminated, true);
    const next = await service.solve({ spotId, iterations: 3 });
    assert.notEqual(next.solveId, solveId);
  }
});

test('while a flop solve starts: it is not ready, a stop waits for it, and a game that begins is told once it stands', async (t) => {
  let playing = false;
  const { service, made, spot, said, send } = lab(t, { playing: () => playing });
  const spotId = await spot(SLOW);
  // (Held in the step in which the start is told of: the child's answer to it cannot come before.)
  let open;
  const asked = service.solve({ spotId, iterations: 1000 }, Object.assign((payload) => { open = made[0].hold(); send(payload); }, { refuse: send.refuse }));
  await until(() => said.length);
  const { solveId } = said[0].payload.solve;
  assert.equal((await service.status(solveId)).state, 'starting');
  assert.equal(await codeOf(service.node({ solveId, path: [] }, () => {})), 'LAB_NOT_READY');
  const stopped = service.stop(solveId);
  playing = true;
  await sleep(10);
  assert.deepEqual(made[0].types(), ['start']);
  open();
  await asked;
  assert.equal((await stopped).solveId, solveId);
  await until(async () => (await service.status(solveId)).state === 'done');
  assert.deepEqual(made[0].posted.slice(1).map(({ type, active }) => [type, active]), [['threads', 1], ['stop', undefined]]);
});

// ---------------------------------------------------------------- settings, limits, the estimate
test('the flop\'s limits are its own: what the presets say, and what a solve is given', async (t) => {
  const { service } = lab(t, { threads: () => 5, maxThreads: 12, totalMemory: () => 48 * GIB, memory: (total, share = null) => (share === null ? 16 * GIB : total * share) });
  const presets = service.presets();
  assert.equal(LIMITS_VERSION, 2);
  assert.equal(presets.limitsVersion, 2);
  assert.deepEqual(presets.streets, ['flop', 'turn', 'river']);
  assert.deepEqual(presets.limits.streets, {
    flop: { deadlineMs: 1_800_000, defaultIterations: 300, maxIterations: 1000, replyMs: LAB_LIMITS.flop.replyMs },
    turn: { deadlineMs: 120_000, defaultIterations: 120, maxIterations: 1000, replyMs: 30_000 },
    river: { deadlineMs: 120_000, defaultIterations: 300, maxIterations: 1000, replyMs: 30_000 },
  });
  assert.deepEqual(presets.limits.memory, { bytes: 16 * GIB, total: 48 * GIB, defaultShare: 0.4, maxShare: 0.6 });
  assert.deepEqual(presets.limits.threads, { default: 5, max: 12 });
  assert.deepEqual(presets.limits.flopShape, { maxActions: FLOP_MAX_ACTIONS, deepFrom: 60 });
  assert.equal(presets.limits.queueMs, LAB_LIMITS.queueMs);
  assert.ok(LAB_LIMITS.queueMs >= Math.max(LAB_LIMITS.replyMs, LAB_LIMITS.flop.replyMs));
});

test('a solve is asked for no more threads than there are, however many a request may name, and only the flop takes settings', async (t) => {
  let resolve;
  const { service, made, spot } = lab(t, { threads: () => new Promise((settle) => { resolve = settle; }), maxThreads: 6 });
  const offered = service.presets().limits.threads;
  assert.equal(offered.max, 6);
  const spotId = await spot();
  // Fewer performance cores than the formula's count come in later: what was offered before is still taken.
  resolve(1);
  await sleep(1);
  const { estimate } = await service.estimate({ spotId, threads: offered.max }, () => {});
  assert.equal(estimate.threads, 1);
  const first = await service.solve({ spotId, threads: 6, iterations: 5 });
  assert.equal(made[0].posted[0].workers, 1);
  await until(async () => (await service.status(first.solveId)).state === 'done');
  // The same settings go on with it. Others are another solve, and so is the lab's own way (none named).
  for (const [k, settings] of [{ threads: 6 }, { threads: 6, memoryShare: null }].entries()) {
    assert.equal((await service.solve({ spotId, iterations: 6 + k, ...settings })).solveId, first.solveId);
    await until(async () => (await service.status(first.solveId)).state === 'done');
  }
  for (const settings of [{ threads: 5 }, { memoryShare: 0.5 }, { threads: 6, memoryShare: 0.4 }, {}, { threads: null, memoryShare: null }]) {
    const refused = await errorOf(service.solve({ spotId, iterations: 20, ...settings }));
    assert.deepEqual([refused.code, refused.solve], ['LAB_OCCUPIED', { solveId: first.solveId, spotId, street: 'flop' }]);
  }
  const other = await service.solve({ spotId, iterations: 5, threads: 5, replace: first.solveId });
  assert.notEqual(other.solveId, first.solveId);
  for (const settings of [{ threads: 0 }, { threads: 7 }, { threads: 1.5 }, { memoryShare: 0.39 }, { memoryShare: 0.61 }, { memoryShare: 0.555 }]) {
    for (const ask of [() => service.solve({ spotId, ...settings }), () => service.estimate({ spotId, ...settings }, () => {})]) {
      const refused = await errorOf(ask());
      assert.deepEqual([refused.code, refused.reason], ['LAB_SPEC_INVALID', undefined], JSON.stringify(settings));
    }
  }
  const river = (await service.spot(RIVER, () => {})).spotId;
  for (const settings of [{ threads: 1 }, { memoryShare: 0.5 }]) for (const ask of [() => service.solve({ spotId: river, ...settings }), () => service.estimate({ spotId: river, ...settings }, () => {})]) {
    const refused = await errorOf(ask());
    assert.deepEqual([refused.code, refused.reason], ['LAB_SPEC_INVALID', 'flop-option']);
  }
});

test('threads that are not named are the lab\'s own: at most the ones it says a request may name', async (t) => {
  // (The cores that are looked up are more than there were when the lab was made.)
  const { service, made, spot } = lab(t, { threads: () => 8, maxThreads: 2 });
  assert.deepEqual(service.presets().limits.threads, { default: 2, max: 2 });
  const spotId = await spot();
  for (const settings of [{}, { threads: 2 }, { memoryShare: 0.5 }]) assert.equal((await service.estimate({ spotId, ...settings }, () => {})).estimate.threads, 2, JSON.stringify(settings));
  await service.solve({ spotId, iterations: 2 });
  assert.equal(made[0].posted[0].workers, 2);
});

test('a flop solve told to go on runs from then on, for whoever asks: how it stood is not said while the solver has yet to answer', async (t) => {
  const { service, made, spot, solved } = lab(t);
  const spotId = await spot(SLOW);
  const stood = await solved(spotId, { iterations: 20 });
  assert.deepEqual([stood.state, typeof stood.exploitabilityShare], ['done', 'number']);
  const letOut = made[0].hold();
  const more = errorOrNot(service.solve({ spotId, iterations: 1000 }));
  await until(() => made[0].types().includes('more'));
  assert.deepEqual(await service.status(stood.solveId), { solveId: stood.solveId, spotId, state: 'starting' }, 'as of one that starts');
  letOut();
  // From then on it has the whole of its time again, on top of what it had taken when it stood; so once more after a stop.
  const { deadlineMs } = LAB_LIMITS.flop;
  const { value: again } = await more;
  assert.deepEqual([again?.state, again?.limitMs], ['running', stood.elapsedMs + deadlineMs]);
  assert.ok(stood.elapsedMs > 0);
  await service.stop(stood.solveId);
  const stopped = await until(async () => { const status = await service.status(stood.solveId); return status.state === 'done' ? status : null; });
  assert.deepEqual([stopped.limitMs, (await service.solve({ spotId, iterations: 1000 })).limitMs], [undefined, stopped.elapsedMs + deadlineMs]);
  await service.stop(stood.solveId);
  // One the solver never took leaves the solve as it stood.
  await until(async () => (await service.status(stood.solveId)).state === 'done');
  const { service: other, spot: otherSpot, solved: otherSolved } = lab(t, { workers: { refusePost: (message) => message.type === 'more' } });
  const there = await otherSolved(await otherSpot(SLOW), { iterations: 20 });
  assert.notEqual(await codeOf(other.solve({ spotId: there.spotId, iterations: 1000 })), null);
  assert.deepEqual(await other.status(there.solveId), there);
});

test('the memory a flop solve may take is the share asked for; it runs on the threads that fit, and says what it needs when none does', async (t) => {
  let total = 48 * GIB;
  const { service, made, spot } = lab(t, { threads: () => 3, totalMemory: () => total, memory: undefined });
  const spotId = await spot(SLOW);
  const { spec } = await service.spotRanges({ spotId }, () => {}).then(async ({ ranges }) => ({ spec: { ...(await service.spot(FLOP, () => {})).spec, ranges } }));
  const kernelSpot = prepareKernelSpot(spec);
  const ask = async (settings) => (await service.estimate({ spotId, ...settings }, () => {})).estimate;
  const whole = await ask({});
  assert.deepEqual(whole, { street: 'flop', actions: 19_216, maxActions: FLOP_MAX_ACTIONS, cells: kernelSpot.layout.cells, bytes: flopBytes(kernelSpot, 3), limit: 16 * GIB, threads: 3, fits: true, perIterationMs: perIterationMs(kernelSpot.layout.cells, 3) });
  assert.equal((await ask({ memoryShare: 0.6 })).limit, Math.floor(48 * GIB * 0.6));
  // A machine on which 60% is what two threads take, to the byte, and 40% is not even what one takes.
  total = Math.ceil(flopBytes(kernelSpot, 2) / 0.6);
  const two = await ask({ memoryShare: 0.6 });
  assert.deepEqual([two.fits, two.threads, two.bytes], [true, 2, flopBytes(kernelSpot, 2)]);
  const none = await ask({});
  // (What it needs is what the JavaScript kernel takes on one thread: the least a solve starts with, #502.)
  assert.deepEqual([none.fits, none.threads, none.bytes, none.limit], [false, 1, flopBytes(kernelSpot, 1, false), Math.floor(total * 0.4)]);
  const refused = await errorOf(service.solve({ spotId }));
  assert.deepEqual([refused.code, refused.reason, refused.needed, refused.limit, made.length], ['LAB_TOO_LARGE', 'memory', none.bytes, none.limit, 0]);
  await service.solve({ spotId, memoryShare: 0.6, iterations: 3 });
  assert.deepEqual([made[0].posted[0].workers, made[0].posted[0].maxBytes], [2, two.limit], 'the child is told what it was admitted with');

  // A limit that takes the JavaScript kernel and no heap: what is said of an iteration is that kernel's number (#568).
  total = Math.ceil(flopBytes(kernelSpot, 1, false) / 0.6);
  const plain = await ask({ memoryShare: 0.6 });
  assert.ok(flopBytes(kernelSpot, 1) > plain.limit, 'no heap fits');
  assert.deepEqual([plain.fits, plain.threads, plain.bytes, plain.perIterationMs], [true, 1, flopBytes(kernelSpot, 1, false), perIterationMs(kernelSpot.layout.cells, 1, 'chip', false)]);
  assert.ok(plain.perIterationMs > perIterationMs(kernelSpot.layout.cells, 1));

  // A turn or river spot: what its solve is admitted by now, and no time. Its limit is the lab's own, as before (40% of
  // this machine's memory, at most 16 GiB), not one computed from the total a flop's share is taken of.
  total = 48 * GIB;
  const river = await service.spot(RIVER, () => {});
  const { estimate } = await service.estimate({ spotId: river.spotId }, () => {});
  const { total: bytes, storage } = estimateKernelBytes(prepareKernelSpot(river.spec), { threads: 3 });
  assert.deepEqual([estimate.street, estimate.actions, estimate.maxActions, estimate.bytes, estimate.limit, estimate.threads, estimate.fits, estimate.perIterationMs], ['river', null, null, bytes + storage + CHILD_BYTES, solverMemory(), 3, true, null]);
});

test('a flop spot comes with its estimate, an edited one too, and its shape is what an edit cannot change', async (t) => {
  const { store, service } = lab(t);
  const spot = await service.spot({ ...FLOP, tree: { bet: [0.5, 1], raise: [0.6], maxRaises: 1 }, depth: 10 }, () => {});
  assert.deepEqual(ledger(store).map((row) => row.spotKey), KEYS);
  assert.equal(spot.context.tree, 'custom');
  assert.equal(spot.context.depth, 10);
  assert.deepEqual(spot.estimate, (await service.estimate({ spotId: spot.spotId }, () => {})).estimate);
  const edited = await service.editSpot({ spotId: spot.spotId, ranges: SLOW }, () => {});
  assert.deepEqual([edited.context.edited, edited.context.depth, edited.estimate.actions], [[true, true], 10, spot.estimate.actions]);
  assert.ok(edited.estimate.cells < spot.estimate.cells);
  assert.equal(Object.hasOwn(await service.spot(RIVER, () => {}), 'estimate'), false, 'a river spot says what it said');
});

// ---------------------------------------------------------------- living
test('a flop solve goes on, stops, and runs out of its own time', async (t) => {
  let time = 1_000_000;
  const { service, made, spot, solved } = lab(t, { workers: { now: () => time } });
  const spotId = await spot(SLOW);
  const done = await solved(spotId, { iterations: 4 });
  assert.deepEqual([done.stopped, done.iteration, done.target], ['target', 4, 4]);
  const root = await service.node({ solveId: done.solveId, path: [], revision: 4 }, () => {});
  assert.deepEqual([root.node.kind, root.node.player, root.solve.revision], ['decision', 0, 4]);
  const more = await service.solve({ spotId, iterations: 1000 });
  assert.equal(more.solveId, done.solveId);
  assert.deepEqual(made[0].posted.at(-1).deadlineMs, 1_800_000);
  assert.equal(await codeOf(service.node({ solveId: done.solveId, path: [], revision: 4 }, () => {})), 'LAB_NOT_READY');
  time += 1_800_001;
  const late = await until(async () => { const status = await service.status(done.solveId); return status.state === 'done' ? status : null; });
  assert.equal(late.stopped, 'deadline');
  assert.equal(await codeOf(service.node({ solveId: done.solveId, path: [], revision: 4 }, () => {})), 'LAB_STALE');
  // (never more iterations than the limit, whatever is asked)
  await service.solve({ spotId, iterations: 5000 });
  assert.equal(made[0].posted.at(-1).target, 1000);
  await service.stop(done.solveId);
});

test('a flop solve\'s question is recorded apart, never in the record compared over time; a question of the solve before it is gone', async (t) => {
  const { store, service, solved, spot } = lab(t);
  const river = await solved((await service.spot(RIVER, () => {})).spotId, { iterations: 5 });
  const { question } = await service.deal({ solveId: river.solveId }, () => {});
  const { solveId, revision } = await solved(await spot(), { iterations: 5, replace: river.solveId });
  assert.equal(await codeOf(service.answer({ questionId: question.questionId, action: 0 }, () => {})), 'LAB_QUESTION_GONE');
  const flop = await service.deal({ solveId, revision }, () => {});
  assert.match(flop.question.questionId, /^flop-[0-9a-f]{24}$/);
  assert.equal((await service.answer({ questionId: flop.question.questionId, action: 0 }, () => {})).recorded, true);
  assert.equal(fs.existsSync(training(store, 'lab-trainer.json')), false);
  assert.equal(JSON.parse(fs.readFileSync(training(store, 'lab-trainer-flop-icm.json'), 'utf8')).rows.length, 1);
});

test('the trends of what is kept apart count the rows as the service writes them: the flop\'s, a custom tree\'s and a tournament spot\'s, each with its own', async (t) => {
  let later = 0; // (days since the answers were given)
  const { store, service, solved, spot } = lab(t, { now: () => Date.now() + later * 86_400_000 });
  let replace = null;
  const answered = async (spotId, more = {}) => {
    const { solveId, revision } = await solved(spotId, { iterations: 5, ...(replace ? { replace } : {}) });
    replace = solveId;
    const { question } = await service.deal({ solveId, revision, ...more }, () => {});
    assert.equal((await service.answer({ questionId: question.questionId, action: 0 }, () => {})).recorded, true);
  };
  // The preset ranges: an edited one's answers are left out of the trends.
  await answered(await spot(null));
  await answered(await spot(null, { tree: { bet: [0.33], raise: [], maxRaises: 0 } }));
  await answered((await service.spot({ ...RIVER, depth: 10, icm: { stacks: [30, 25, 20, 10, 15, 12], payouts: 'sng-50-30-20' } }, () => {})).spotId, { apart: true });
  const history = await service.trainerHistory({ period: 'all' }, () => {});
  assert.equal(history.totals.answers, 0, 'the record compared over time has none of them');
  const { answers, flop, tournament, retention } = history.flopIcm;
  assert.deepEqual([answers, retention.skippedRows], [3, 0]);
  for (const [part, count] of [[flop, 2], [tournament, 1]]) {
    const { totals } = part;
    assert.deepEqual([totals.answers, totals.excluded.otherVersion, totals.excluded.edited, part.retention.skippedRows], [count, 0, 0, 0]);
    assert.equal(totals.comparable + totals.excluded.incomparable + totals.excluded.unconverged, count);
  }
  assert.deepEqual(flop.byTree.filter((cell) => cell.answers > 0).map((cell) => cell.tree), ['minimal', 'custom']);
  assert.deepEqual(tournament.byKind.filter((cell) => cell.answers > 0).map((cell) => cell.street), ['river']);
  // The period asked is theirs too: ten days on, none of them is of the last week and all of the last thirty days.
  later = 10;
  for (const [period, counts] of [['7d', [0, 0]], ['30d', [2, 1]]]) {
    const { flopIcm } = await service.trainerHistory({ period }, () => {});
    assert.deepEqual([flopIcm.answers, flopIcm.flop.totals.answers, flopIcm.tournament.totals.answers], [3, ...counts], period);
  }
  later = 0;
  // A file that cannot be read is said to be one, and the first record's trends are as they were.
  fs.writeFileSync(training(store, 'lab-trainer-flop-icm.json'), '{');
  const broken = await service.trainerHistory({ period: 'all' }, () => {});
  assert.deepEqual([broken.flopIcm, broken.available, broken.totals.answers], [{ unavailable: 'corrupt' }, true, 0]);
});

test('a flop solve that failed is let go of as soon as what was asked of it is answered; it is still said to have failed', async (t) => {
  const { service, made, spot, solved } = lab(t);
  const spotId = await spot();
  const { solveId, revision } = await solved(spotId, { iterations: 5 });
  const asked = [service.node({ solveId, path: [0], revision }, () => {}), service.node({ solveId, path: [1], revision }, () => {})].map(codeOf);
  await until(() => made[0].types().filter((type) => type === 'node').length === 2);
  made[0].lose();
  assert.deepEqual(await Promise.all(asked), ['LAB_FAILED', 'LAB_FAILED']);
  await until(() => made[0].terminated);
  const status = await service.status(solveId);
  assert.deepEqual([status.state, status.stopped], ['failed', 'failed']);
  assert.equal(await codeOf(service.node({ solveId, path: [], revision }, () => {})), 'LAB_FAILED');
  // Nothing has to name it to take its place.
  assert.equal((await solved(spotId, { iterations: 3 })).state, 'done');
  assert.equal(made.length, 2);
});

test('while a flop solve lives a game is looked for on a timer, running or not: one word at a time, none after it is gone', async (t) => {
  let playing = false;
  let looks = 0;
  const { service, made, spot, solved } = lab(t, { playing: () => { looks += 1; return playing; }, limits: { ...LAB_LIMITS, gameEveryMs: 5 } });
  const spotId = await spot(SLOW);
  const { solveId, revision } = await solved(spotId, { iterations: 3 });
  const told = () => made[0].posted.filter(({ type }) => type === 'threads').map(({ active }) => active);
  const heard = () => made[0].said.filter(({ event }) => event === 'heard').length;
  playing = true;
  await until(() => told().length === 1, 'told while it stands');
  await until(() => heard() === 1, 'and it says it heard');
  // A child that does not say it heard (what it says waits) is told nothing more, whatever changes.
  const open = made[0].hold();
  playing = false;
  await until(() => told().length === 2, 'the game is over');
  playing = true;
  await sleep(40);
  assert.deepEqual(told(), [1, 2], 'the last word is not heard yet');
  open();
  await until(() => told().length === 3, 'told once it heard the last word');
  assert.deepEqual(told(), [1, 2, 1]);
  // (Every word heard: the timer of a solve that is gone would have more to say.)
  await until(() => heard() === 3, 'it heard that too');
  assert.equal(made[0].solve.kernel.threads, 2, 'its storage stays where it is');
  // A question goes with the word it needs, whenever the timer comes round.
  const quiet = lab(t, { playing: () => playing, limits: { ...LAB_LIMITS, gameEveryMs: 1e6 } });
  playing = false;
  const still = await quiet.solved(await quiet.spot(), { iterations: 3 });
  playing = true;
  await quiet.service.node({ solveId: still.solveId, path: [], revision: 3 }, () => {});
  assert.deepEqual(quiet.made[0].posted.slice(1).map(({ type, active }) => [type, active]), [['threads', 1], ['node', undefined]]);
  // Gone: nobody looks. (Every word it was told heard first: a timer left with an unheard word would say nothing either.)
  await until(() => heard() === told().length, 'every word it was told is heard');
  const river = (await service.spot(RIVER, () => {})).spotId;
  const { solveId: next } = await service.solve({ spotId: river, iterations: 1, replace: solveId });
  await until(() => service.status(next).state === 'done', 'the river solve stands');
  const from = looks;
  await sleep(40);
  assert.equal(looks, from, 'a river solve that stands is not watched on a timer');
  assert.equal(await codeOf(service.node({ solveId, path: [], revision }, () => {})), 'LAB_NOT_FOUND');
});

test('a flop solve is stopped even while its places for questions are taken, by one request however many ask', async (t) => {
  const { service, made, spot, solved } = lab(t);
  const spotId = await spot(SLOW);
  const { solveId } = await solved(spotId, { iterations: 3 });
  await service.solve({ spotId, iterations: 1000 });
  const open = made[0].hold();
  const nodes = Array.from({ length: LAB_LIMITS.pending }, (_, k) => codeOf(service.node({ solveId, path: [], detail: 'AA', revision: 3 + k }, () => {})));
  await until(() => made[0].types().filter((type) => type === 'node').length === LAB_LIMITS.pending);
  assert.equal(await codeOf(service.node({ solveId, path: [] }, () => {})), 'LAB_BUSY');
  const stops = [service.stop(solveId), service.stop(solveId), service.stop(solveId)];
  await sleep(10);
  assert.equal(made[0].types().filter((type) => type === 'stop').length, 1);
  open();
  for (const stop of stops) assert.equal((await stop).solveId, solveId);
  await until(async () => (await service.status(solveId)).state === 'done');
  assert.equal((await service.status(solveId)).stopped, 'stopped');
  assert.deepEqual([...new Set(await Promise.all(nodes))], ['LAB_NOT_READY']);
  // Another time, another request.
  await service.stop(solveId);
  assert.equal(made[0].types().filter((type) => type === 'stop').length, 2);
});

test('a flop question may wait as long as the flop allows, a river one no longer than before', async (t) => {
  const waits = [];
  for (const [input, expected] of [[FLOP, 60], [RIVER, 20]]) {
    const { service, made, solved } = lab(t, { limits: { ...LAB_LIMITS, replyMs: 20, flop: { ...LAB_LIMITS.flop, replyMs: 60 } }, workers: {} });
    const { spotId } = await service.spot(input, () => {});
    const edited = await service.editSpot({ spotId, ranges: QUICK }, () => {});
    const { solveId, revision } = await solved(edited.spotId, { iterations: 2 });
    made[0].hold();
    const from = performance.now();
    assert.equal(await codeOf(service.node({ solveId, path: [], revision }, () => {})), 'LAB_FAILED');
    waits.push(performance.now() - from);
    // (a timer of Node's may fire a millisecond early)
    assert.ok(waits.at(-1) >= expected - 2, `${input.street}: ${waits.at(-1)}`);
  }
  assert.ok(waits[1] < waits[0]);
});

test('a read of a hand outside the ranges that is not answered in time fails like any read, and a new solve answers it', async (t) => {
  // The walk of a hand outside the ranges (#542) has no deadline of its own: past the flop's reply limit the solve is let
  // go of, as for any read, and nothing that waits is left behind.
  const { service, made, spot, solved } = lab(t, { limits: { ...LAB_LIMITS, flop: { ...LAB_LIMITS.flop, replyMs: 500 } } });
  const spotId = await spot();
  const { solveId, revision } = await solved(spotId, { iterations: 2 });
  const request = { path: [], side: 0, hand: ['Qh', 'Qd'] };
  made[0].hold();
  const answers = [codeOf(service.node({ solveId, ...request }, () => {})), codeOf(service.grade({ solveId, ...request, action: 0, revision }, () => {}))];
  assert.deepEqual(await Promise.all(answers), ['LAB_FAILED', 'LAB_FAILED']);
  const again = await solved(spotId, { iterations: 2 });
  assert.equal(made.length, 2);
  let said = null;
  await service.node({ solveId: again.solveId, ...request }, (payload) => { said = payload; });
  assert.deepEqual([said.node.hand.outside, said.node.hand.reached, said.node.hand.ev.length], [true, true, said.node.actions.length]);
});

test('a request to solve that has waited its time is told so at once, whatever holds the queue, and changes nothing', async (t) => {
  const { service, made, spot, solved } = lab(t, { limits: { ...LAB_LIMITS, queueMs: 60, queued: 4 } });
  const spotId = await spot(SLOW);
  const other = await spot();
  const { solveId } = await solved(spotId, { iterations: 3 });
  const open = made[0].hold();
  // Two that wait long for the child, one after the other.
  const first = codeOf(service.solve({ spotId, iterations: 5 }));
  const second = codeOf(service.solve({ spotId, iterations: 7 }));
  const from = performance.now();
  const third = [codeOf(service.solve({ spotId: other, replace: solveId })), codeOf(service.pushfoldSolve({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null, replace: solveId }))];
  assert.equal(await codeOf(service.solve({ spotId: other })), 'LAB_BUSY', 'no place in the queue');
  assert.deepEqual(await Promise.all(third), ['LAB_BUSY', 'LAB_BUSY']);
  assert.equal(await second, 'LAB_BUSY');
  assert.ok(performance.now() - from >= 58);
  assert.equal(made[0].terminated, false);
  // The places of those that gave up are free again.
  const later = codeOf(service.solve({ spotId, iterations: 9 }));
  open();
  assert.deepEqual([await first, await later], [null, null]);
  await until(async () => (await service.status(solveId)).state === 'done');
  assert.equal((await service.status(solveId)).iteration, 9);
  assert.deepEqual(made[0].posted.filter(({ type }) => type === 'more').map(({ target }) => target), [5, 9], 'the one that gave up was passed over');
  assert.equal(made.length, 1);
});

test('a flop solve nobody asks about is let go of, and asking about it keeps it', async (t) => {
  const limits = ownLimits();
  const { service, made, spot, solved } = lab(t, { limits });
  const { solveId } = await solved(await spot(), { iterations: 3 });
  limits.idleMs = 80;
  await service.status(solveId);
  for (let k = 0; k < 6; k += 1) { await sleep(30); assert.equal((await service.status(solveId)).state, 'done'); }
  assert.equal(made[0].terminated, false);
  await until(() => made[0].terminated);
  assert.equal(await codeOf(service.status(solveId)), 'LAB_NOT_FOUND');
});

test('closing the lab ends a flop solve that is starting, running or answering', async (t) => {
  for (const when of ['starting', 'running', 'answering']) {
    const { service, made, spot, solved, said, send } = lab(t);
    const spotId = await spot(SLOW);
    let asked;
    if (when === 'starting') { asked = codeOf(service.solve({ spotId }, Object.assign((payload) => { made[0].hold(); send(payload); }, { refuse: send.refuse }))); await until(() => said.length); }
    if (when === 'running') { await service.solve({ spotId, iterations: 1000 }); asked = Promise.resolve(null); }
    if (when === 'answering') { const { solveId } = await solved(spotId, { iterations: 2 }); made[0].hold(); asked = codeOf(service.node({ solveId, path: [] }, () => {})); await until(() => made[0].types().includes('node')); }
    await service.dispose();
    assert.equal(made[0].terminated, true, when);
    await asked;
  }
  assert.deepEqual(unhandled, []);
});

test('a lab that is closed while a solve is on its way to its solver makes none: not one step before, not one after', async (t) => {
  const pushFold = { seats: 2, stacksBb: [10, 10], ante: false, payouts: null };
  for (const kind of ['river', 'flop', 'push/fold']) {
    const seen = new Set();
    for (let turns = 0; turns < 40; turns += 1) {
      const threads = [];
      const { service, made, spot } = lab(t, { pushFold: createPushFoldLab({ statusOf: () => ({ pair: 'present', triple: 'missing', tripleFile: '', build: [] }), load: () => undefined, makeThread: () => {
        const thread = Object.assign(new EventEmitter(), { unref() {}, postMessage() {}, async terminate() { setImmediate(() => thread.emit('exit', 1)); return 1; } });
        threads.push(thread);
        return thread;
      } }) });
      const spotId = kind === 'river' ? (await service.spot(RIVER, () => {})).spotId : await spot();
      const count = () => made.length + threads.length;
      const asked = codeOf(kind === 'push/fold' ? service.pushfoldSolve(pushFold) : service.solve({ spotId, iterations: 1000 }));
      for (let k = 0; k < turns; k += 1) await null;
      const before = count();
      await service.dispose();
      assert.equal(count(), before, `${kind}, closed ${turns} steps on`);
      await asked;
      seen.add(before);
    }
    assert.deepEqual([...seen], [0, 1], `${kind}: closed before and after its solver was made`);
  }
});

test('a river solve that failed is told of until another takes its place: a flop refused during a measurement run does not', async (t) => {
  const { store, service, made, spot } = lab(t);
  const flop = await spot();
  const { spotId: river } = await service.spot(RIVER, () => {});
  const { solveId } = await service.solve({ spotId: river, iterations: 1000 });
  made[0].lose();
  await until(() => service.status(solveId).state === 'failed');
  session(store, openRun());
  assert.equal(await codeOf(service.solve({ spotId: flop })), 'GRID_LOCKED');
  assert.equal(service.status(solveId).state, 'failed');
  session(store, null);
  assert.equal((await service.solve({ spotId: flop, iterations: 5 })).state, 'starting');
  assert.throws(() => service.status(solveId), { code: 'LAB_NOT_FOUND' });
});

test('a solve taken back to the lab\'s own memory is admitted afresh: it does not go on in what a larger share gave it', async (t) => {
  const kernelBytes = {};
  const { service, made } = lab(t, { threads: () => 4, memory: (total, share = null) => (share === null ? kernelBytes.own : kernelBytes.large) });
  const { spotId, spec } = await service.spot(FLOP, () => {});
  const kernelSpot = prepareKernelSpot(spec);
  Object.assign(kernelBytes, { own: flopBytes(kernelSpot, 2), large: flopBytes(kernelSpot, 4) });
  const first = await service.solve({ spotId, iterations: 5, memoryShare: 0.6 });
  assert.equal((await service.estimate({ spotId }, () => {})).estimate.threads, 2);
  const second = await service.solve({ spotId, iterations: 5, replace: first.solveId });
  assert.notEqual(second.solveId, first.solveId);
  assert.deepEqual(made.map((worker) => worker.posted.find(({ type }) => type === 'start')).map(({ workers, maxBytes }) => [workers, maxBytes]), [[4, kernelBytes.large], [2, kernelBytes.own]]);
});

test('what keeps a flop from starting is looked at under the lock: a solve that is gone by then keeps nothing from starting', async (t) => {
  let held = null;
  const { service, made, said, send, spot } = lab(t, { gate: async (dir, hooks) => { await held; return labGate(dir, hooks); } });
  const [spotId, other] = [await spot(), await spot(SLOW)];
  const { solveId } = await service.solve({ spotId, iterations: 1000 });
  await until(async () => (await service.status(solveId)).state === 'running');
  let open;
  held = new Promise((resolve) => { open = resolve; });
  const asked = service.solve({ spotId: other, iterations: 5 }, send);
  await sleep(10);
  made[0].lose();
  await until(() => made[0].terminated, 'the lost solve is let go of');
  open();
  const started = await asked;
  assert.deepEqual([said.length, said[0].payload.solve], [1, started]);
  assert.deepEqual([started.spotId, started.state], [other, 'starting']);
  assert.notEqual(started.solveId, solveId);
});

test('during a measurement run no solve is let go of for a flop: not for another spot, nor for other settings', async (t) => {
  const { store, service, made, said, send, spot, solved } = lab(t);
  const spotId = await spot();
  const other = await spot(SLOW);
  const { solveId, iteration } = await solved(spotId, { iterations: 5 });
  session(store, openRun());
  for (const request of [{ spotId: other, replace: solveId }, { spotId, threads: 1, replace: solveId }, { spotId: other }]) assert.equal(await codeOf(service.solve(request, send)), 'GRID_LOCKED');
  assert.deepEqual([made.length, made[0].terminated, said], [1, false, []]);
  session(store, null);
  assert.equal((await service.status(solveId)).iteration, iteration);
});

test('a request to put another solve in a flop\'s place is told what is in the way as it is by then', async (t) => {
  for (const kind of ['river', 'push/fold']) for (const gone of [false, true]) {
    const { store, service, made, spot, solved, said, send } = lab(t, { limits: { ...LAB_LIMITS, lockRetryMs: 5, lockRetries: 2000 } });
    const { spotId: river } = await service.spot(RIVER, () => {});
    const { solveId } = await solved(await spot(), { iterations: 2 });
    const { withDrillLock } = await import('../tools/drill-cli.js');
    let letGo;
    const holding = withDrillLock(store, () => new Promise((resolve) => { letGo = resolve; }));
    await until(() => letGo);
    const replace = `flop-${'e'.repeat(24)}`;
    const asked = codeOf(kind === 'river' ? service.solve({ spotId: river, iterations: 2, replace }, send) : service.pushfoldSolve({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null, replace }, send));
    await sleep(20);
    assert.equal(said.length, 0);
    // (`gone`: what was in the way has failed by the time the lock is free. Its place is free then.)
    if (gone) { made[0].lose(); await until(() => made[0].terminated); }
    letGo();
    await holding;
    assert.equal(await asked, gone ? null : 'LAB_OCCUPIED');
    assert.deepEqual(said.map(({ code, locked: held, error, payload }) => [code, held, error ? error.solve : Object.keys(payload)]),
      gone ? [[undefined, true, [kind === 'river' ? 'solve' : 'pushfold']]] : [['LAB_OCCUPIED', true, { solveId, spotId: said[0].error.solve.spotId, street: 'flop' }]]);
  }
});

test('a flop solve goes on by its id and its new target alone, on the threads and the memory it was started with', async (t) => {
  // A machine on which a flop solve fits in 60% of its memory and in nothing less: the lab's own share would not. (Two spots
  // in the spot table: the solve's own is let go of from it while the solve stands.)
  const { service, made, spot, said, send } = lab(t, { memory: (...asked) => (asked.length === 0 || asked[1] === 0.6 ? 64 * GIB : 1), limits: { ...LAB_LIMITS, spots: 2 } });
  const spotId = await spot(SLOW);
  // (One thread, where the lab would take two of its own.)
  const started = await service.solve({ spotId, threads: 1, memoryShare: 0.6, iterations: 4 });
  const done = await until(async () => { const status = await service.status(started.solveId); return status.state === 'done' ? status : null; }, 'it stands');
  for (let k = 0; k < 2; k += 1) await service.spot({ ...FLOP, depth: 10 }, () => {});
  const more = await service.solve({ spotId, solveId: done.solveId, iterations: 8 }, send);
  assert.deepEqual([more.solveId, made.length, made[0].posted.at(-1).type, made[0].posted.at(-1).target], [done.solveId, 1, 'more', 8], 'that solve went on');
  assert.equal(made[0].posted[0].workers, 1, 'started on one thread, and gone on with as it was');
  assert.deepEqual(said.at(-1).locked, true, 'said in the gate');
  await until(async () => (await service.status(done.solveId)).state === 'done', 'it stands');
  await service.stop(done.solveId);
});

test('a flop solve asked to go on by its id that is not live is not found: nothing is ended, made or started, whatever is in its place', async (t) => {
  const PF = () => {
    const threads = [];
    const pushFold = createPushFoldLab({ statusOf: () => ({ pair: 'present', triple: 'missing', tripleFile: '', build: [] }), load: () => undefined, makeThread: () => {
      const thread = Object.assign(new EventEmitter(), { unref() {}, terminated: false,
        postMessage: ({ id }) => { setImmediate(() => thread.emit('message', { id, ok: true, result: { progress: { phase: 'running', iterations: 0, maxIterations: 500, converged: false, done: false } } })); },
        async terminate() { thread.terminated = true; setImmediate(() => thread.emit('exit', 1)); return 1; } });
      threads.push(thread);
      return thread;
    } });
    return { pushFold, threads };
  };
  const cases = {
    'no such solve': async () => ({}),
    'one that failed': async (it, first) => { it.made[0].lose(); await until(async () => (await it.service.status(first.solveId)).state === 'failed', 'it failed'); return {}; },
    // (Nobody looked at it for as long as the lab waits.)
    'one let go of, nothing in its place': async () => { await sleep(400); return {}; },
    'another flop solve in its place': async (it, first) => {
      const other = await it.service.solve({ spotId: await it.spot(QUICK, { depth: 10 }), replace: first.solveId, iterations: 3 }, it.send);
      await until(async () => (await it.service.status(other.solveId)).state === 'done', 'the other stands');
      return { stays: other.solveId };
    },
    'a river solve in its place': async (it, first) => {
      const other = await it.service.solve({ spotId: (await it.service.spot(RIVER, () => {})).spotId, replace: first.solveId, iterations: 3 }, it.send);
      await until(async () => (await it.service.status(other.solveId)).state === 'done', 'the river stands');
      return { stays: other.solveId };
    },
    'a push/fold solve in its place': async (it, first) => {
      await it.service.pushfoldSolve({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null, replace: first.solveId }, it.send);
      return { pushFold: true };
    },
    'that solve, named with another spot': async (it, first) => ({ spotId: await it.spot(QUICK, { depth: 10 }), stays: first.solveId }),
  };
  for (const [what, then] of Object.entries(cases)) await t.test(what, async () => {
    const { pushFold, threads } = PF();
    const limits = ownLimits();
    const it = lab(t, { pushFold, limits });
    const spotId = await it.spot();
    const first = await it.solved(spotId, { iterations: 3 });
    // Armed by the status: nobody asks about it after this, and it is let go of.
    if (what.startsWith('one let go of')) { limits.idleMs = 200; await it.service.status(first.solveId); }
    const how = await then(it, first);
    const solveId = what === 'no such solve' ? `flop-${'e'.repeat(24)}` : first.solveId;
    const made = it.made.length;
    const ended = () => it.made.map((solver) => solver.terminateCalls ?? 0);
    const endedBefore = ended();
    const before = how.stays ? await it.service.status(how.stays) : null;
    const refused = await errorOf(it.service.solve({ spotId: how.spotId ?? spotId, solveId, iterations: 8 }, it.send));
    assert.equal(refused.code, 'LAB_NOT_FOUND', what);
    assert.deepEqual(it.said.at(-1) && [it.said.at(-1).code, it.said.at(-1).locked], ['LAB_NOT_FOUND', true], `${what}: said in the gate`);
    await sleep(20);
    assert.deepEqual([it.made.length, ended()], [made, endedBefore], `${what}: nothing made or ended`);
    if (how.stays) assert.deepEqual(await it.service.status(how.stays), before, `${what}: what is in its place is as it was`);
    if (how.pushFold) assert.deepEqual(threads.map((thread) => thread.terminated), [false], `${what}: the push/fold solve goes on`);
  });
});

test('a request to go on with a flop solve that waited behind another solve of its spot is not found at its turn, and the other is not told to go on', async (t) => {
  const { store, service, made, said, spot, solved } = lab(t, { memory: (...asked) => (asked.length === 0 || asked[1] === 0.6 ? 64 * GIB : 1) });
  const spotId = await spot(SLOW);
  const first = await solved(spotId, { memoryShare: 0.6, iterations: 3 });
  const sendOf = () => Object.assign((payload) => { said.push({ payload: structuredClone(payload), locked: locked(store) }); }, { refuse: (error) => { said.push({ code: error.code, locked: locked(store), error }); } });
  // Another solve of the same spot, on another number of threads, in its place; the request to go on comes after it.
  const replacing = service.solve({ spotId, threads: 1, memoryShare: 0.6, replace: first.solveId, iterations: 3 }, sendOf());
  const going = errorOrNot(service.solve({ spotId, solveId: first.solveId, iterations: 8 }, sendOf()));
  const other = await replacing;
  assert.notEqual(other.solveId, first.solveId);
  assert.equal((await going).code, 'LAB_NOT_FOUND');
  assert.deepEqual([said.at(-1).code, said.at(-1).locked], ['LAB_NOT_FOUND', true], 'said in the gate');
  await until(async () => (await service.status(other.solveId)).state === 'done', 'the other stands');
  assert.deepEqual([made.length, made[1].types().filter((type) => type === 'more')], [2, []], 'nothing else made, and the other not told to go on');
});

test('a request to go on by a solve\'s id is a flop\'s, with nothing but its new target: anything else is a request there is not', async (t) => {
  const it = await served(t);
  const { solveId, spotId } = await it.solved(await it.spot(), { iterations: 3 });
  const { spotId: river } = await it.service.spot(RIVER, () => {});
  const usage = [400, '{"ok":false,"code":"USAGE"}'];
  for (const body of [{ spotId: river, solveId, iterations: 5 }, { spotId, solveId, threads: 1 }, { spotId, solveId, memoryShare: 0.6 }, { spotId, solveId, replace: solveId },
    { spotId, solveId: 'a'.repeat(24), iterations: 5 }, { spotId: river, solveId: 'a'.repeat(24), iterations: 5 },
    // (An id of a flop's shape that is not one: a digit short, a digit over.)
    { spotId, solveId: solveId.slice(0, -1), iterations: 5 }, { spotId, solveId: `${solveId}0`, iterations: 5 }]) {
    const { status, text } = await it.ask('POST', 'solve', body);
    assert.deepEqual([status, text], usage, JSON.stringify(body));
  }
  assert.equal(it.made.length, 1, 'nothing was started');
  assert.equal((await it.service.status(solveId)).state, 'done', 'the solve stands as it was');
  // Said as it should be, it is that solve that goes on.
  const { status, text } = await it.ask('POST', 'solve', { spotId, solveId, iterations: 6 });
  assert.deepEqual([status, JSON.parse(text).solve.solveId, it.made.length], [200, solveId, 1]);
  // A river's request is what it was on main: its own spot, an id of no flop's, the answer that solve's.
  const { solveId: riverSolve } = await it.service.solve({ spotId: river, replace: solveId, iterations: 3 }, it.send);
  assert.equal(riverSolve.startsWith('flop-'), false);
});

test('a depth is a whole number from 1 to 1000 to the route, and the spot says whether it is one', async (t) => {
  const it = await served(t);
  for (const depth of [0, 1001, 1.5]) assert.deepEqual(await it.ask('POST', 'spot', { ...FLOP, depth }).then(({ status, text }) => [status, text]), [400, '{"ok":false,"code":"USAGE"}'], String(depth));
  for (const depth of [1, 1000]) assert.equal(JSON.parse((await it.ask('POST', 'spot', { ...FLOP, depth })).text).code, 'LAB_SPEC_INVALID', String(depth));
  assert.equal(it.made.length, 0);
});

test('a push/fold solve that is open keeps a flop from starting, and is let go of only when named; in a measurement run that is not said', async (t) => {
  // A push/fold lab whose thread takes its solve and says no more.
  const threads = [];
  const pushFold = createPushFoldLab({ statusOf: () => ({ pair: 'present', triple: 'missing', tripleFile: '', build: [] }), load: () => undefined, makeThread: () => {
    const thread = Object.assign(new EventEmitter(), { unref() {}, terminated: false,
      postMessage: ({ id }) => { setImmediate(() => thread.emit('message', { id, ok: true, result: { progress: { phase: 'running', iterations: 0, maxIterations: 500, converged: false, done: false } } })); },
      async terminate() { thread.terminated = true; setImmediate(() => thread.emit('exit', 1)); return 1; } });
    threads.push(thread);
    return thread;
  } });
  const { store, service, made, said, send, spot } = lab(t, { pushFold });
  const spotId = await spot();
  const { pushfold } = await service.pushfoldSolve({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
  const occupied = await errorOf(service.solve({ spotId }, send));
  assert.deepEqual([occupied.code, occupied.solve, said.splice(0).map((one) => [one.code, one.locked])], ['LAB_OCCUPIED', { solveId: pushfold.id }, [['LAB_OCCUPIED', true]]]);
  // With a run open what is in the way is not said, and it stays, named or not.
  session(store, openRun());
  for (const replace of [undefined, pushfold.id]) {
    const refused = await errorOf(service.solve({ spotId, replace }, send));
    assert.deepEqual([refused.code, refused.solve, said.length, made.length, threads[0].terminated], ['GRID_LOCKED', undefined, 0, 0, false]);
  }
  session(store, null);
  assert.equal((await service.solve({ spotId, replace: pushfold.id, iterations: 5 }, send)).state, 'starting');
  assert.deepEqual([threads.map((thread) => thread.terminated), made.length], [[true], 1]);
  // And the other way round: a push/fold solve is told which flop solve is in its way, and no more of it.
  const flop = said[0].payload.solve;
  await until(async () => (await service.status(flop.solveId)).state === 'done');
  const held = await errorOf(service.pushfoldSolve({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null }));
  assert.deepEqual([held.code, held.solve], ['LAB_OCCUPIED', { solveId: flop.solveId, spotId, street: 'flop' }]);
});

// ---------------------------------------------------------------- over HTTP
test('the flop over HTTP: a spot, its estimate, a solve, a node, and refusals that say why in the names they may use', async (t) => {
  const { store, json, ask } = await served(t);
  const made = await json('POST', 'spot', { ...FLOP, board: undefined });
  assert.deepEqual([made.status, made.spec.street, made.spec.board.length, made.estimate.fits], [200, 'flop', 3, true]);
  const spot = await json('POST', 'spot', { ...FLOP, tree: { bet: [0.5], raise: [], maxRaises: 0 } });
  const { spotId } = await json('POST', 'spot-edit', { spotId: spot.spotId, ranges: QUICK });
  const { estimate } = await json('POST', 'estimate', { spotId, threads: 1, memoryShare: 0.5 });
  assert.deepEqual([estimate.threads, estimate.actions], [1, 19_216]);
  const accepted = await json('POST', 'solve', { spotId, iterations: 20, threads: 1 });
  assert.deepEqual(accepted, { status: 200, ok: true, solve: { solveId: accepted.solve.solveId, spotId, street: 'flop', state: 'starting', target: 20 } });
  const { solveId } = accepted.solve;
  const done = await until(async () => { const { solve } = await json('GET', `solve?id=${solveId}`); return solve.state === 'done' ? solve : null; });
  const node = await json('POST', 'node', { solveId, path: [], revision: done.revision, detail: 'AA' });
  assert.deepEqual([node.status, node.node.kind, node.node.detail.length, node.solve.revision], [200, 'decision', 6, done.revision]);
  const refused = async (route, body) => { const { status, text } = await ask('POST', route, body); return [status, JSON.parse(text)]; };
  // A hand of the ranges is answered (#445 PR-D design 8.4), and one outside them is (#542): its values are a hypothetical.
  const own = await json('POST', 'node', { solveId, path: [], side: 0, hand: ['Ah', 'Ad'] });
  assert.deepEqual([own.status, [...own.node.hand.cards].sort()], [200, ['Ad', 'Ah']]);
  const stranger = await json('POST', 'node', { solveId, path: [], side: 0, hand: ['Qh', 'Qd'] });
  assert.deepEqual([stranger.status, stranger.node.hand.outside, stranger.node.hand.ev.length], [200, true, stranger.node.actions.length]);
  // A flop question is asked for at the revision seen (#445 PR-D); a grade always was.
  assert.deepEqual(await refused('deal', { solveId }), [400, { ok: false, code: 'USAGE' }]);
  const graded = await json('POST', 'grade', { solveId, path: [], side: 0, hand: ['Ah', 'Ad'], action: 0, revision: done.revision });
  assert.deepEqual([graded.status, graded.solve.revision, typeof graded.grade.gap], [200, done.revision, 'number']);
  const hypothetical = await json('POST', 'grade', { solveId, path: [], side: 0, hand: ['Qh', 'Qd'], action: 0, revision: done.revision });
  assert.deepEqual([hypothetical.status, hypothetical.grade.outside, typeof hypothetical.grade.gap, hypothetical.grade.band], [200, true, 'number', null]);
  const dealt = await json('POST', 'deal', { solveId, revision: done.revision });
  assert.match(dealt.question.questionId, /^flop-[0-9a-f]{24}$/);
  assert.deepEqual(await refused('spot', { ...FLOP, tree: 'standard', depth: 60 }), [413, { ok: false, code: 'LAB_TOO_LARGE', reason: 'shape', actions: 5_389_756, maxActions: FLOP_MAX_ACTIONS, depth: 60 }]);
  // (A depth is every street's since #445 PR-C: one the river does not offer is refused, as the flop's.)
  assert.deepEqual(await refused('spot', { ...RIVER, depth: 30 }), [400, { ok: false, code: 'LAB_SPEC_INVALID' }]);
  assert.deepEqual(await refused('spot', { ...RIVER, tree: { bet: [0.5], raise: [], maxRaises: 0 } }), [400, { ok: false, code: 'LAB_SPEC_INVALID', reason: 'flop-option' }]);
  const river = await json('POST', 'spot', RIVER);
  assert.deepEqual(await refused('solve', { spotId: river.spotId, threads: 1 }), [400, { ok: false, code: 'LAB_SPEC_INVALID', reason: 'flop-option' }]);
  assert.deepEqual(await refused('solve', { spotId: river.spotId }), [409, { ok: false, code: 'LAB_OCCUPIED', solve: { solveId, spotId, street: 'flop' } }]);
  // Their shape is checked at the door, as before: three cards are a flop's, and only the flop has no earlier line.
  for (const body of [{ ...RIVER, board: ['Ks', '9d', '4c'] }, { ...RIVER, flopLine: undefined }, { ...FLOP, board: ['Ks', '9d'] }, { ...FLOP, depth: '5' }, { ...FLOP, tree: { bet: [0.5] } }, { ...FLOP, tree: { bet: [0.5], raise: [], maxRaises: 0, more: 1 } },
    { ...FLOP, tree: { bet: ['0.5'], raise: [], maxRaises: 0 } }, { ...FLOP, threads: 1 }]) assert.deepEqual(await refused('spot', body), [400, { ok: false, code: 'USAGE' }], JSON.stringify(body));
  for (const body of [{ spotId, threads: '1' }, { spotId, memoryShare: '0.5' }, { spotId, memoryShare: 2 }, { spotId, threads: 0 }]) for (const route of ['solve', 'estimate']) assert.deepEqual(await refused(route, body), [400, { ok: false, code: 'USAGE' }]);
  assert.equal(fs.existsSync(training(store, 'lab-trainer.json')), false);
});

test('a refusal says no more than the names it may use, whatever a thrown error carries', async (t) => {
  const store = newStore();
  let error;
  const labService = { solve: async () => { throw error; }, dispose: async () => {} };
  const handle = await startDrillServer({ storeDir: store, token: TOKEN, labService });
  t.after(() => handle.close());
  const told = async (fields) => {
    error = Object.assign(new Error('no'), fields);
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/solve`, { method: 'POST', headers: { 'x-drill-token': TOKEN, 'content-type': 'application/json' }, body: JSON.stringify({ spotId: 'a'.repeat(24) }) });
    return response.json();
  };
  const all = { actions: 1, maxActions: 2, depth: 3, needed: 4, limit: 5, cells: 6, hands: [7, 8], message: 'x' };
  assert.deepEqual(await told({ code: 'LAB_TOO_LARGE', reason: 'shape', ...all }), { ok: false, code: 'LAB_TOO_LARGE', reason: 'shape', actions: 1, maxActions: 2, depth: 3 });
  assert.deepEqual(await told({ code: 'LAB_TOO_LARGE', reason: 'shape', ...all, actions: null }), { ok: false, code: 'LAB_TOO_LARGE', reason: 'shape', actions: null, maxActions: 2, depth: 3 });
  assert.deepEqual(await told({ code: 'LAB_TOO_LARGE', reason: 'memory', ...all }), { ok: false, code: 'LAB_TOO_LARGE', reason: 'memory', needed: 4, limit: 5 });
  assert.deepEqual(await told({ code: 'LAB_TOO_LARGE', ...all }), { ok: false, code: 'LAB_TOO_LARGE' }, 'a turn or river refusal, as before');
  for (const reason of ['constructor', 'range', 5, null]) assert.deepEqual(await told({ code: 'LAB_SPEC_INVALID', reason, ...all }), { ok: false, code: 'LAB_SPEC_INVALID' });
  assert.deepEqual(await told({ code: 'LAB_SPEC_INVALID', reason: 'flop-hand', ...all }), { ok: false, code: 'LAB_SPEC_INVALID', reason: 'flop-hand' });
  assert.deepEqual(await told({ code: 'LAB_STALE', reason: 'shape', ...all }), { ok: false, code: 'LAB_STALE' });
});

// ---------------------------------------------------------------- what a mutation run found unwatched
test('a lab in which no flop solve has lived answers a trainer answer as a turn or a river lab does, a run open or not', async (t) => {
  const { store, service, send, said } = lab(t);
  for (const run of [null, openRun()]) {
    session(store, run);
    assert.equal(await codeOf(service.answer({ questionId: 'a'.repeat(24), action: 0 }, send)), 'LAB_NOT_FOUND', run ? 'a run open' : 'none');
  }
  assert.deepEqual(said, []);
});

test('an ownership proof that fails for good is what a flop request hears, every time it fails', async (t) => {
  let broken = false;
  const lost = () => Object.assign(new Error('the store is not ours'), { code: 'STUDY_NOT_OURS' });
  const { service, send, spot, solved } = lab(t, { proof: () => { if (broken) throw lost(); } });
  const spotId = await spot();
  const { solveId } = await solved(spotId, { iterations: 3 });
  broken = true;
  for (const ask of [() => service.status(solveId, send), () => service.estimate({ spotId }, send)]) assert.equal(await codeOf(ask()), 'STUDY_NOT_OURS');
});

test('a refusal about a flop leaves the study server while the drill lock is held, as its answers do', async (t) => {
  const it = await served(t);
  const writes = [];
  const writeHead = http.ServerResponse.prototype.writeHead;
  http.ServerResponse.prototype.writeHead = function (...args) {
    if (this.req?.url?.startsWith('/api/lab/')) writes.push([this.req.url.split('?')[0], args[0], locked(it.store)]);
    return writeHead.apply(this, args);
  };
  try {
    const spotId = (await it.json('POST', 'spot', FLOP)).spotId;
    assert.equal((await it.json('GET', `solve?id=flop-${'1'.repeat(24)}`)).code, 'LAB_NOT_FOUND');
    assert.equal((await it.json('POST', 'estimate', { spotId, threads: 99 })).code, 'LAB_SPEC_INVALID');
    assert.equal((await it.json('POST', 'estimate', { spotId })).ok, true);
  } finally { http.ServerResponse.prototype.writeHead = writeHead; }
  assert.deepEqual(writes.slice(1), [['/api/lab/solve', 404, true], ['/api/lab/estimate', 400, true], ['/api/lab/estimate', 200, true]]);
});
