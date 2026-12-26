// The solver lab over HTTP (tools/drill-server.js): routes, validation, error codes, the capability and the assets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { startDrillServer } from '../tools/drill-server.js';
import { createLabService, LAB_LIMITS } from '../tools/lab-service.js';
import { presetSpot } from '../training/solver/presets.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { playScriptedHands } from './helpers/solver-replay-fixture.mjs';

const TOKEN = 'lab-api-token';
const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A body too large, told by its length alone: the service refuses it by that header, before reading a byte, and closes
// the connection. (Sending the bytes would race that close — on Windows the client can see the reset before the
// answer — and so would a kept-alive socket reused after it: each request has a connection of its own.)
function oversized(port, route) {
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port, method: 'POST', path: route, agent: false,
      headers: { 'content-type': 'application/json', 'x-drill-token': TOKEN, 'content-length': String(70 * 1024) } }, (incoming) => {
      const chunks = [];
      incoming.once('error', reject);
      incoming.on('data', (chunk) => chunks.push(chunk));
      incoming.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not JSON */ }
        resolve({ status: incoming.statusCode, ...(json ?? {}) });
      });
    });
    request.on('error', reject);
    request.end();
  });
}

async function serve(t, options = {}) {
  const storeDir = options.storeDir ?? createOwnedTempDir('lab-api');
  const handle = await startDrillServer({ storeDir, token: TOKEN, ...options });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await handle.close(); } };
  t.after(close);
  const call = async (method, route, body, headers = { 'x-drill-token': TOKEN }) => {
    const response = await fetch(`http://127.0.0.1:${handle.port}${route}`, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* an asset */ }
    return { status: response.status, type: response.headers.get('content-type'), ...(json ?? { text }) };
  };
  const solved = async (spotId, extra = {}) => {
    let progress = (await call('POST', '/api/lab/solve', { spotId, ...extra })).solve;
    for (let k = 0; progress.state === 'running'; k += 1) { assert.ok(k < 2000); await sleep(15); progress = (await call('GET', `/api/lab/solve?id=${progress.solveId}`)).solve; }
    return progress;
  };
  return { storeDir, call, solved, close, port: handle.port };
}

test('the lab is offered with its capability, its page and that page\'s whole import closure', async (t) => {
  const { call } = await serve(t);
  const health = await call('GET', '/api/health');
  assert.equal(health.capabilities.solverLab, 1);
  for (const [url, type] of [['/lab.html', 'text/html'], ['/lab.js', 'text/javascript'], ['/lab-format.js', 'text/javascript'], ['/lab.css', 'text/css'],
    ['/replay-library-state.js', 'text/javascript'], ['/spot-chart.js', 'text/javascript'], ['/public/card-render.js', 'text/javascript']]) {
    const asset = await call('GET', url, null, {});
    assert.equal(asset.status, 200, url);
    assert.ok(asset.type.startsWith(type), url);
  }
  // Without the replay assets the lab's closure is still complete.
  const bare = await serve(t, { replayEnabled: false });
  assert.equal((await bare.call('GET', '/replay-library-state.js', null, {})).status, 200);
  assert.equal((await bare.call('GET', '/replay.html', null, {})).status, 404);
  assert.equal((await bare.call('GET', '/api/health')).capabilities.replayLibrary, undefined);
  assert.equal((await bare.call('GET', '/api/lab/presets')).replay, false);
  assert.equal((await bare.call('GET', `/api/lab/hand?game=5ff87004-4756-48be-8df1-860bc0d9b2be&hand=1`)).code, 'NOT_FOUND');
});

test('a listener without the lab has no capability, no routes and no assets', async (t) => {
  // A capability handed in from outside does not turn the lab on.
  const { call } = await serve(t, { labEnabled: false, health: { capabilities: { solverLab: 1, extra: 7 } } });
  assert.equal((await call('GET', '/api/health')).capabilities.extra, 7);
  assert.equal((await call('GET', '/api/health')).capabilities.solverLab, undefined);
  assert.deepEqual([(await call('GET', '/api/lab/presets')).status, (await call('POST', '/api/lab/spot', RIVER)).status], [404, 404]);
  for (const url of ['/lab.html', '/lab.js', '/lab-format.js', '/lab.css']) assert.equal((await call('GET', url, null, {})).status, 404, url);
  assert.equal((await call('GET', '/drill.html', null, {})).status, 200);
});

test('every lab route is behind the study token and the same-origin check', async (t) => {
  const { call, port } = await serve(t);
  for (const [method, route, body] of [['GET', '/api/lab/presets'], ['GET', '/api/lab/gate'], ['POST', '/api/lab/spot', RIVER], ['POST', '/api/lab/node', { solveId: 'a'.repeat(24), path: [] }]]) {
    assert.equal((await call(method, route, body, {})).status, 401, route);
    assert.equal((await call(method, route, body, { 'x-drill-token': 'wrong' })).status, 401, route);
    assert.equal((await call(method, route, body, { 'x-drill-token': TOKEN, origin: 'http://evil.invalid' })).status, 403, route);
    assert.notEqual((await call(method, route, body, { 'x-drill-token': TOKEN, origin: `http://127.0.0.1:${port}` })).status, 403, route);
  }
});

test('the whole flow over HTTP: presets, a spot, a solve, a node, a question and its grade', async (t) => {
  const { call, solved, storeDir } = await serve(t);
  const presets = await call('GET', '/api/lab/presets');
  assert.equal(presets.ok, true);
  assert.deepEqual(presets.seated, [3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(Object.keys(presets.limits).sort(), ['bands', 'convergedShare', 'deadlineMs', 'defaultIterations', 'flopShape', 'goalShare', 'maxIterations', 'maxPotBb', 'memory', 'queueMs', 'reachShare', 'streets', 'supportShare', 'threads']);
  assert.deepEqual(await call('GET', '/api/lab/gate'), { status: 200, type: 'application/json; charset=utf-8', ok: true, locked: false });
  const spot = await call('POST', '/api/lab/spot', RIVER);
  assert.equal(spot.status, 200);
  assert.match(spot.spotId, /^[0-9a-f]{24}$/);
  assert.ok(fs.existsSync(path.join(storeDir, '.training', 'grid-exposure-log.json')));
  const done = await solved(spot.spotId);
  assert.equal(done.state, 'done');
  const node = await call('POST', '/api/lab/node', { solveId: done.solveId, path: [], revision: done.revision, detail: 'AKo' });
  assert.equal(node.status, 200);
  assert.equal(node.node.kind, 'decision');
  assert.ok(node.node.detail.length > 0);
  assert.equal(node.solve.solveId, done.solveId);
  const deal = await call('POST', '/api/lab/deal', { solveId: done.solveId, side: 0 });
  assert.equal(deal.question.side, 0);
  const grade = await call('POST', '/api/lab/grade', { solveId: done.solveId, path: deal.question.path, side: 0, hand: deal.question.hand, action: 0, revision: deal.solve.revision });
  assert.equal(grade.status, 200);
  assert.equal(grade.grade.action, 0);
  assert.equal(typeof grade.grade.comparable, 'boolean');
  assert.equal((await call('POST', '/api/lab/stop', { solveId: done.solveId })).solve.state, 'done');
});

test('error codes keep their HTTP statuses, and another tab\'s solve is named in the refusal', async (t) => {
  const { call, solved, storeDir } = await serve(t);
  const first = await call('POST', '/api/lab/spot', RIVER);
  const second = await call('POST', '/api/lab/spot', { ...RIVER, board: ['Qs', '8d', '3c', '7h', '2s'] });
  const a = await solved(first.spotId);
  const occupied = await call('POST', '/api/lab/solve', { spotId: second.spotId });
  assert.deepEqual([occupied.status, occupied.code, occupied.solve.solveId], [409, 'LAB_OCCUPIED', a.solveId]);
  // Why a bot is refused is said with the refusal (#487), before anything is done with the live solve.
  const unknownBot = await call('POST', '/api/lab/solve', { spotId: first.spotId, exploit: { policyId: 'tag-v2', side: 0 } });
  assert.deepEqual([unknownBot.status, unknownBot.code, unknownBot.reason], [400, 'LAB_SPEC_INVALID', 'exploit']);
  const ante = await call('POST', '/api/lab/spot', { ...RIVER, ante: 'bb' });
  const anteBot = await call('POST', '/api/lab/solve', { spotId: ante.spotId, exploit: { policyId: 'tag-v3', side: 0 } });
  assert.deepEqual([anteBot.status, anteBot.code, anteBot.reason], [400, 'LAB_SPEC_INVALID', 'exploit-spot']);
  const { turnLine: _turnLine, ...turnOf } = RIVER;
  const large = await call('POST', '/api/lab/spot', { ...turnOf, opener: 'CO', defender: 'BTN', street: 'turn', board: RIVER.board.slice(0, 4), tree: 'standard' });
  const largeBot = await call('POST', '/api/lab/solve', { spotId: large.spotId, exploit: { policyId: 'tag-v3', side: 0 } });
  assert.deepEqual([largeBot.status, largeBot.code, largeBot.reason], [413, 'LAB_TOO_LARGE', 'policy-calls']);
  const pairs = [
    [await call('POST', '/api/lab/node', { solveId: a.solveId, path: [15] }), 400, 'LAB_SPEC_INVALID'],
    [await call('POST', '/api/lab/node', { solveId: a.solveId, path: [], revision: a.revision + 5 }), 409, 'LAB_STALE'],
    [await call('POST', '/api/lab/node', { solveId: 'b'.repeat(24), path: [] }), 404, 'LAB_NOT_FOUND'],
    [await call('POST', '/api/lab/solve', { spotId: 'b'.repeat(24) }), 404, 'LAB_NOT_FOUND'],
    [await call('GET', `/api/lab/solve?id=${'b'.repeat(24)}`), 404, 'LAB_NOT_FOUND'],
    [await call('POST', '/api/lab/spot', { ...RIVER, seated: 2, opener: 'SB', defender: 'BB' }), 400, 'LAB_SPEC_INVALID'],
    [await call('GET', '/api/lab/nothing'), 404, 'NOT_FOUND'],
    [await call('POST', '/api/lab/nothing', {}), 404, 'NOT_FOUND'],
    // A solve against a bot is asked for on the solve route (#487), by a persona the lab knows; there is no route of its own.
    [await call('POST', '/api/lab/exploit', { spotId: first.spotId, policyId: 'tag-v3', side: 0 }), 404, 'NOT_FOUND'],
    [await call('POST', '/api/lab/solve', { spotId: first.spotId, exploit: { policyId: 'tag-v2', side: 0 } }), 400, 'LAB_SPEC_INVALID'],
    [await call('GET', '/api/lab/solve'), 400, 'USAGE'],
    [await call('GET', '/api/lab/solve?id=x'), 400, 'USAGE'],
    [await call('GET', '/api/lab/hand?game=x&hand=0'), 400, 'USAGE'],
  ];
  for (const [answer, status, code] of pairs) {
    assert.equal(answer.status, status, JSON.stringify(answer));
    if (code) assert.equal(answer.code, code);
    assert.equal(answer.ok, false);
  }
  // Bodies are closed: unknown keys, wrong types and oversized paths are refused before any work.
  for (const [route, body] of [['spot', { ...RIVER, extra: 1 }], ['spot', { ...RIVER, seated: '6' }], ['spot', { ...RIVER, board: ['Ks', '9d', '4c'] }], ['spot', { potType: 'srp' }],
    ['solve', { spotId: first.spotId, iterations: 0 }], ['solve', { spotId: first.spotId, iterations: 1001 }], ['solve', { spotId: 'short' }],
    ['node', { solveId: a.solveId }], ['node', { solveId: a.solveId, path: Array(25).fill(0) }], ['node', { solveId: a.solveId, path: [-1] }], ['node', { solveId: a.solveId, path: ['Zz'] }],
    ['node', { solveId: a.solveId, path: [], hand: ['Ah'] }], ['node', { solveId: a.solveId, path: [], side: 2 }], ['node', { solveId: a.solveId, path: [], revision: 0 }],
    ['node', { solveId: a.solveId, path: [], hand: ['Ah', 'Kh'] }], ['node', { solveId: a.solveId, path: [], side: 0 }], ['node', { solveId: a.solveId, path: [], detail: 'ZZ' }], ['node', { solveId: a.solveId, path: [], detail: 'aks' }],
    ['grade', { solveId: a.solveId, path: [], side: 0, hand: ['Ah', 'Kh'] }], ['deal', { solveId: a.solveId, side: 'x' }], ['stop', {}],
    // An answer without the revision of its question is not graded against whatever the solve has become.
    ['grade', { solveId: a.solveId, path: [], side: 0, hand: ['Ah', 'Kh'], action: 0 }],
    ['hand-spot', { gameId: 'g', handNo: 0, decisionId: 'd' }],
    // The form of a bot to solve against: a name and a side, nothing else; it is the solve's, not the spot's.
    ['solve', { spotId: first.spotId, exploit: { policyId: 'tag-v3', side: 2 } }], ['solve', { spotId: first.spotId, exploit: { policyId: 'tag-v3' } }],
    ['solve', { spotId: first.spotId, exploit: { policyId: 'tag-v3', side: 0, seeds: 32 } }], ['solve', { spotId: first.spotId, exploit: 'tag-v3' }],
    ['solve', { spotId: first.spotId, exploit: { policyId: 7, side: 0 } }], ['solve', { spotId: first.spotId, exploit: null }],
    ['spot', { ...RIVER, exploit: { policyId: 'tag-v3', side: 0 } }]]) {
    const answer = await call('POST', `/api/lab/${route}`, body);
    assert.deepEqual([answer.status, answer.code], [400, 'USAGE'], `${route} ${JSON.stringify(body)}`);
  }
  // A measurement run: content is refused with 409, progress is not.
  fs.writeFileSync(path.join(storeDir, '.training', 'drill-session.json'), JSON.stringify({ sessionId: '11111111-1111-4111-8111-111111111111', mode: 'assessment', queue: [{}], index: 0, pending: null }));
  const locked = await call('POST', '/api/lab/node', { solveId: a.solveId, path: [] });
  assert.deepEqual([locked.status, locked.code, locked.node], [409, 'GRID_LOCKED', undefined]);
  assert.deepEqual([(await call('POST', '/api/lab/spot', RIVER)).status, (await call('GET', '/api/lab/gate')).locked], [409, true]);
  assert.equal((await call('GET', `/api/lab/solve?id=${a.solveId}`)).solve.state, 'done');
  fs.writeFileSync(path.join(storeDir, '.training', 'drill-session.json'), '{broken');
  const busy = await call('POST', '/api/lab/node', { solveId: a.solveId, path: [] });
  assert.deepEqual([busy.status, busy.code], [409, 'STUDY_BUSY']);
});

test('#445: a new solve while a solver\'s end cannot be confirmed is a 503 LAB_STUCK over HTTP, until that end is seen', async (t) => {
  const storeDir = createOwnedTempDir('lab-api');
  const { EventEmitter } = await import('node:events');
  // Solvers that answer; the first one's end is not seen until the test says so.
  let gone = () => {};
  let made = 0;
  const createWorker = () => {
    made += 1;
    const stuck = made === 1;
    const worker = new EventEmitter();
    worker.postMessage = (message) => {
      if (message.type !== 'start') return;
      setImmediate(() => { worker.emit('message', { id: message.id, ok: true, result: { status: { iteration: 0, revision: 0, running: true } } }); worker.emit('message', { event: 'done', status: { iteration: 3, revision: 3, running: false } }); });
    };
    worker.terminate = () => (stuck ? new Promise((resolve) => { gone = () => { resolve(); worker.emit('exit', 0); }; }) : Promise.resolve().then(() => { worker.emit('exit', 0); }));
    worker.unref = () => {};
    return worker;
  };
  const labService = createLabService({ storeDir, createWorker, limits: { ...LAB_LIMITS, terminateMs: 50 } });
  const { call } = await serve(t, { storeDir, labService });
  const first = await call('POST', '/api/lab/spot', RIVER);
  const second = await call('POST', '/api/lab/spot', { ...RIVER, board: ['Qs', '8d', '3c', '7h', '2s'] });
  const a = (await call('POST', '/api/lab/solve', { spotId: first.spotId })).solve;
  const stuck = await call('POST', '/api/lab/solve', { spotId: second.spotId, replace: a.solveId });
  assert.deepEqual([stuck.status, stuck.ok, stuck.code], [503, false, 'LAB_STUCK']);
  assert.deepEqual([(await call('POST', '/api/lab/solve', { spotId: second.spotId })).status, (await call('POST', '/api/lab/solve', { spotId: second.spotId })).code], [503, 'LAB_STUCK']);
  gone();
  await sleep(10);
  assert.equal((await call('POST', '/api/lab/solve', { spotId: second.spotId })).status, 200, 'its end seen, a new solve is taken');
});

test('#359: a deal whose draw finds no decision is a 409 LAB_NO_QUESTION over HTTP, records nothing, and leaves the solve readable', async (t) => {
  // A spot with no chips behind: the river is checked down to the showdown with nobody to decide, so the real worker's
  // draw runs out of tries. The presets never make one; the lab service's preset seam does.
  const storeDir = createOwnedTempDir('lab-api');
  // The service's clock is the test's: past both record intervals, any release would write both files again.
  const clock = { ms: Date.now() };
  const labService = createLabService({ storeDir, now: () => clock.ms,
    preset: (input, chartOf) => { const made = presetSpot(input, chartOf); return { ...made, spec: { ...made.spec, stack: 0 } }; } });
  const { call, solved } = await serve(t, { storeDir, labService });
  const spot = await call('POST', '/api/lab/spot', RIVER);
  assert.equal(spot.status, 200);
  const done = await solved(spot.spotId);
  assert.deepEqual([done.state, done.decisions], ['done', 0]);
  const files = ['grid-exposure-log.json', 'grid-exposures.json'].map((name) => path.join(storeDir, '.training', name));
  const read = () => files.map((file) => fs.readFileSync(file));
  clock.ms += LAB_LIMITS.ledgerEveryMs + LAB_LIMITS.recentEveryMs + 1000;
  const recorded = read();
  for (const side of [0, 1]) {
    const deal = await call('POST', '/api/lab/deal', { solveId: done.solveId, side });
    assert.deepEqual([deal.status, deal.ok, deal.code, deal.question], [409, false, 'LAB_NO_QUESTION', undefined], `side ${side}`);
  }
  assert.deepEqual(read(), recorded, 'a refused deal released nothing, so it recorded nothing');
  // The control: a release at the same moment does write both.
  const node = await call('POST', '/api/lab/node', { solveId: done.solveId, path: [], revision: done.revision });
  assert.deepEqual([node.status, node.node.kind], [200, 'showdown']);
  const after = read();
  assert.notDeepEqual(after[0], recorded[0], 'the node read recorded a ledger row');
  assert.notDeepEqual(after[1], recorded[1], 'the node read refreshed the recent views');
});

test('played hands over HTTP: the list, a refusal as an ordinary answer, and a spot', async (t) => {
  const storeDir = createOwnedTempDir('lab-api');
  const game = await playScriptedHands(storeDir, { hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: ['Ks', '9d', '4c', '7h', '2s'],
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
      turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } }] });
  const { call, solved } = await serve(t, { storeDir });
  const listed = await call('GET', `/api/lab/hand?game=${game.gameId}&hand=1`);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.decisions.map((row) => row.eligible), [false, true, true]);
  assert.equal(listed.bigBlind, 50);
  const refused = await call('POST', '/api/lab/hand-spot', { gameId: game.gameId, handNo: 1, decisionId: listed.decisions[0].decisionId });
  assert.deepEqual([refused.status, refused.ok, refused.eligible, refused.reason], [200, true, false, 'street']);
  const spot = await call('POST', '/api/lab/hand-spot', { gameId: game.gameId, handNo: 1, decisionId: listed.decisions[2].decisionId, tree: 'light' });
  assert.deepEqual([spot.status, spot.eligible, spot.hero.side, spot.hero.action], [200, true, 1, 0]);
  const done = await solved(spot.spotId);
  const grade = await call('POST', '/api/lab/grade', { solveId: done.solveId, path: spot.hero.path, side: spot.hero.side, hand: spot.hero.hand, action: spot.hero.action, revision: done.revision });
  assert.equal(grade.grade.comparable, true);
  assert.deepEqual([(await call('GET', `/api/lab/hand?game=${game.gameId}&hand=9`)).status, (await call('GET', '/api/lab/hand?game=nope&hand=1')).status], [404, 400]);
  assert.equal((await call('POST', '/api/lab/hand-spot', { gameId: game.gameId, handNo: 9, decisionId: 'd-9-turn-1' })).status, 404);
});

test('the capability is the page: a listener that does not serve the lab\'s files does not offer the lab', async (t) => {
  // An asset table without the lab's files, as an older build's would be.
  const assets = new Map([['/', ['server/drill-public/drill.html', 'text/html; charset=utf-8']], ['/drill.html', ['server/drill-public/drill.html', 'text/html; charset=utf-8']]]);
  const { call } = await serve(t, { staticAssets: assets });
  assert.equal((await call('GET', '/api/health')).capabilities.solverLab, undefined);
  assert.equal((await call('GET', '/api/lab/presets')).status, 404);
  assert.equal((await call('GET', '/lab.html', null, {})).status, 404);
});

test('the capability follows the whole page: a missing shared file withholds it, and the lab\'s own files are not served without it', async (t) => {
  const { createDrillHandler } = await import('../tools/drill-server.js');
  // What a full listener serves, read from one.
  const full = await serve(t);
  const closure = ['/lab.html', '/lab.js', '/lab-format.js', '/lab.css', '/replay-library-state.js', '/spot-chart.js', '/public/card-render.js', '/design-tokens.css', '/ui-base.css', '/theme-boot.js'];
  for (const url of closure) assert.equal((await full.call('GET', url, null, {})).status, 200, url);
  const files = { '/lab.html': 'server/drill-public/lab.html', '/lab.js': 'server/drill-public/lab.js', '/lab-format.js': 'server/drill-public/lab-format.js', '/lab.css': 'server/drill-public/lab.css',
    '/replay-library-state.js': 'server/drill-public/replay-library-state.js', '/spot-chart.js': 'server/drill-public/spot-chart.js', '/public/card-render.js': 'server/public/card-render.js',
    '/design-tokens.css': 'server/public/design-tokens.css', '/ui-base.css': 'server/public/ui-base.css', '/theme-boot.js': 'server/public/theme-boot.js' };
  const mapOf = (urls) => new Map(urls.map((url) => [url, [files[url], url.endsWith('.html') ? 'text/html; charset=utf-8' : url.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8']]));
  // Every file of the lab's own, but not the chart module its formatter imports: the page could not load.
  const partial = await serve(t, { staticAssets: mapOf(closure.filter((url) => url !== '/spot-chart.js')) });
  assert.equal((await partial.call('GET', '/api/health')).capabilities.solverLab, undefined);
  assert.equal((await partial.call('GET', '/api/lab/presets')).status, 404);
  assert.equal((await partial.call('GET', '/lab.html', null, {})).status, 404, 'a page that cannot work is not served');
  assert.equal((await partial.call('GET', '/replay-library-state.js', null, {})).status, 200, 'a shared file stays');
  // The whole closure in the map, the lab switched off: no capability, no routes, none of the lab's own files.
  const off = await serve(t, { staticAssets: mapOf(closure), labEnabled: false });
  assert.equal((await off.call('GET', '/api/health')).capabilities.solverLab, undefined);
  for (const url of ['/lab.html', '/lab.js', '/lab-format.js', '/lab.css']) assert.equal((await off.call('GET', url, null, {})).status, 404, url);
  assert.equal((await off.call('GET', '/spot-chart.js', null, {})).status, 200);
  // Every path in the map, one of them pointing at a file that is not there: the page could not load either.
  const missing = mapOf(closure);
  missing.set('/spot-chart.js', ['server/drill-public/no-such-file.js', 'text/javascript; charset=utf-8']);
  const broken = await serve(t, { staticAssets: missing });
  assert.equal((await broken.call('GET', '/api/health')).capabilities.solverLab, undefined);
  assert.equal((await broken.call('GET', '/lab.html', null, {})).status, 404);
  // A required path that names a directory is not a file the page can load.
  const folder = mapOf(closure);
  folder.set('/spot-chart.js', ['server/drill-public', 'text/javascript; charset=utf-8']);
  assert.equal((await (await serve(t, { staticAssets: folder })).call('GET', '/api/health')).capabilities.solverLab, undefined);
  const on = await serve(t, { staticAssets: mapOf(closure) });
  assert.equal((await on.call('GET', '/api/health')).capabilities.solverLab, 1);
  assert.equal((await on.call('GET', '/lab.html', null, {})).status, 200);
  assert.equal(typeof createDrillHandler, 'function');
});

test('a hand class that is not one of the 169 is refused at the door, wherever the path ends', async (t) => {
  const { call, solved } = await serve(t);
  const spot = await call('POST', '/api/lab/spot', RIVER);
  const done = await solved(spot.spotId);
  const root = await call('POST', '/api/lab/node', { solveId: done.solveId, path: [], revision: done.revision });
  const check = root.node.actions.findIndex((action) => action.kind === 'check');
  // After check-check the river is over: a terminal node.
  const terminal = await call('POST', '/api/lab/node', { solveId: done.solveId, path: [check, check], revision: done.revision });
  assert.notEqual(terminal.node.kind, 'decision');
  for (const detail of ['AAo', 'KAs', 'AK', '72', 'AKss', 'aks', '']) {
    for (const path of [[], [check, check]]) assert.deepEqual([(await call('POST', '/api/lab/node', { solveId: done.solveId, path, detail })).status, detail], [400, detail]);
  }
  for (const detail of ['AA', 'AKs', '72o']) assert.equal((await call('POST', '/api/lab/node', { solveId: done.solveId, path: [], detail })).status, 200, detail);
});

test('a handler that was closed does not start a lab for a request that arrives late', async () => {
  const { createDrillHandler } = await import('../tools/drill-server.js');
  let created = 0;
  const handler = createDrillHandler({ storeDir: createOwnedTempDir('lab-api'), token: TOKEN });
  await handler.dispose();
  const res = { headersSent: false, destroyed: false, writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); created += 1; } };
  await handler({ method: 'GET', url: '/api/lab/presets', headers: { 'x-drill-token': TOKEN }, socket: { localPort: 1 } }, res);
  assert.deepEqual([res.status, res.body.code, created], [404, 'NOT_FOUND', 1]);
});

test('closing the server ends a running solve: nothing keeps the process alive and nothing answers afterwards', async (t) => {
  const { call, close, port } = await serve(t);
  const spot = await call('POST', '/api/lab/spot', { ...RIVER, street: 'turn', turnLine: undefined, board: ['Ks', '9d', '4c', '7h'], tree: 'standard' });
  const started = await call('POST', '/api/lab/solve', { spotId: spot.spotId, iterations: 1000 });
  assert.equal(started.solve.state, 'running');
  await close();
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/health`, { headers: { 'x-drill-token': TOKEN } }));
});

test('#364: the range editor\'s two routes over HTTP: offered together, closed bodies, the statuses of their refusals', async (t) => {
  const { call, port, storeDir } = await serve(t);
  assert.equal((await call('GET', '/api/lab/presets')).edit, true, 'presets offers both routes at once');
  const base = await call('POST', '/api/lab/spot', RIVER);
  for (const [route, body] of [['/api/lab/spot-ranges', { spotId: base.spotId }], ['/api/lab/spot-edit', { spotId: base.spotId, ranges: [{ AA: 1 }, { KK: 1 }] }]]) {
    assert.equal((await call('POST', route, body, {})).status, 401, route);
    assert.equal((await call('POST', route, body, { 'x-drill-token': TOKEN, origin: 'http://evil.invalid' })).status, 403, route);
    assert.notEqual((await call('POST', route, body, { 'x-drill-token': TOKEN, origin: `http://127.0.0.1:${port}` })).status, 403, route);
  }
  const read = await call('POST', '/api/lab/spot-ranges', { spotId: base.spotId });
  assert.deepEqual([read.status, read.spotId, read.ranges, read.defaults], [200, base.spotId, base.spec.ranges, base.spec.ranges]);
  const full = Object.fromEntries(Object.keys(base.spec.ranges[0]).map((cls) => [cls, 1]));
  // Weights are kept to four decimals: 0.00005 is still in the range, 0.00004 is not.
  const made = await call('POST', '/api/lab/spot-edit', { spotId: base.spotId, ranges: [{ ...full, AA: 0.00005, KK: 0.00004 }, base.spec.ranges[1]] });
  assert.equal(made.status, 200);
  assert.equal(made.spec.ranges[0].AA, 0.0001);
  assert.equal(Object.hasOwn(made.spec.ranges[0], 'KK'), false);
  assert.deepEqual(made.context.edited, [true, false]);
  assert.deepEqual(made.defaults, base.spec.ranges);
  const solve = await call('POST', '/api/lab/solve', { spotId: made.spotId, iterations: 5 });
  assert.equal(solve.solve.spotId, made.spotId);

  const turn = await call('POST', '/api/lab/spot', { ...RIVER, street: 'turn', turnLine: undefined, board: ['Ks', '9d', '4c', '7h'], tree: 'standard' });
  const every = Object.fromEntries((await import('../shared/poker-eval.js')).HAND_CLASSES.map((cls) => [cls, 1]));
  for (const [body, status, code] of [
    [{ spotId: base.spotId, ranges: [{ KK: 0.00004 }, { QQ: 1 }] }, 400, 'LAB_RANGE_EMPTY'],
    [{ spotId: base.spotId, ranges: [{ KK: 1 }, { KK: 1 }] }, 400, 'LAB_RANGE_EMPTY'],
    [{ spotId: turn.spotId, ranges: [every, every] }, 413, 'LAB_TOO_LARGE'],
    [{ spotId: 'b'.repeat(24), ranges: [{ AA: 1 }, { KK: 1 }] }, 404, 'LAB_NOT_FOUND'],
  ]) {
    const answer = await call('POST', '/api/lab/spot-edit', body);
    assert.deepEqual([answer.status, answer.code, answer.ok], [status, code, false], JSON.stringify(body).slice(0, 80));
  }
  assert.deepEqual([(await call('POST', '/api/lab/spot-ranges', { spotId: 'b'.repeat(24) })).status, (await call('POST', '/api/lab/spot-ranges', { spotId: 'b'.repeat(24) })).code], [404, 'LAB_NOT_FOUND']);
  // Closed bodies: refused before any work.
  for (const [route, body] of [
    ['spot-edit', { spotId: base.spotId }], ['spot-edit', { ranges: [{}, {}] }], ['spot-edit', { spotId: base.spotId, ranges: [{}, {}], extra: 1 }],
    ['spot-edit', { spotId: base.spotId, ranges: [{ AA: 1 }] }], ['spot-edit', { spotId: base.spotId, ranges: [{}, {}, {}] }], ['spot-edit', { spotId: base.spotId, ranges: [null, {}] }],
    ['spot-edit', { spotId: base.spotId, ranges: [[], {}] }], ['spot-edit', { spotId: base.spotId, ranges: [{ AA: { w: 1 } }, {}] }], ['spot-edit', { spotId: base.spotId, ranges: [{ aks: 1 }, {}] }],
    ['spot-edit', { spotId: base.spotId, ranges: [{ ZZ: 1 }, {}] }], ['spot-edit', { spotId: base.spotId, ranges: [{ AA: -0.1 }, {}] }], ['spot-edit', { spotId: base.spotId, ranges: [{ AA: 1.1 }, {}] }],
    ['spot-edit', { spotId: base.spotId, ranges: [{ AA: '1' }, {}] }], ['spot-edit', { spotId: base.spotId, ranges: [JSON.parse('{"__proto__":1}'), {}] }], ['spot-edit', { spotId: 'short', ranges: [{}, {}] }],
    ['spot-edit', { spotId: base.spotId, ranges: { 0: {}, 1: {} } }],
    ['spot-ranges', {}], ['spot-ranges', { spotId: base.spotId, side: 0 }], ['spot-ranges', { spotId: 'x' }]]) {
    const answer = await call('POST', `/api/lab/${route}`, body);
    assert.deepEqual([answer.status, answer.code], [400, 'USAGE'], `${route} ${JSON.stringify(body)}`);
  }
  for (const route of ['/api/lab/spot-edit', '/api/lab/spot-ranges']) {
    const huge = await oversized(port, route);
    assert.deepEqual([huge.status, huge.code], [413, 'PAYLOAD_TOO_LARGE'], route);
  }
  // (The service still answers afterwards.)
  assert.equal((await call('POST', '/api/lab/spot-ranges', { spotId: base.spotId })).status, 200);
  // A measurement run: neither route sends anything.
  fs.writeFileSync(path.join(storeDir, '.training', 'drill-session.json'), JSON.stringify({ sessionId: '11111111-1111-4111-8111-111111111111', mode: 'assessment', queue: [{}], index: 0, pending: null }));
  for (const [route, body] of [['spot-ranges', { spotId: base.spotId }], ['spot-edit', { spotId: base.spotId, ranges: [{ AA: 1 }, { KK: 1 }] }]]) {
    const answer = await call('POST', `/api/lab/${route}`, body);
    assert.deepEqual([answer.status, answer.code, answer.ranges, answer.spec], [409, 'GRID_LOCKED', undefined, undefined], route);
  }
});

test('#363: the trainer\'s answer and its record\'s trends over HTTP: closed bodies, the statuses of the refusals, a measurement run of every kind', async (t) => {
  const { call, port, storeDir, solved } = await serve(t);
  const file = path.join(storeDir, '.training', 'lab-trainer.json');
  const rows = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).rows.length : 0);
  const ledger = () => JSON.parse(fs.readFileSync(path.join(storeDir, '.training', 'grid-exposure-log.json'), 'utf8')).rows.length;
  assert.equal((await call('GET', '/api/lab/presets')).trainerLog, true);
  const spot = await call('POST', '/api/lab/spot', RIVER);
  const done = await solved(spot.spotId);
  const deal = await call('POST', '/api/lab/deal', { solveId: done.solveId, side: 1 });
  assert.match(deal.question.questionId, /^[0-9a-f]{24}$/);
  for (const [route, body] of [['/api/lab/answer', { questionId: deal.question.questionId, action: 0 }], ['/api/lab/trainer-history', { period: '7d' }]]) {
    assert.equal((await call('POST', route, body, {})).status, 401, route);
    assert.equal((await call('POST', route, body, { 'x-drill-token': TOKEN, origin: 'http://evil.invalid' })).status, 403, route);
  }
  assert.equal(rows(), 0, 'the refused requests wrote nothing');
  // The old route grades as before and writes no row.
  const old = await call('POST', '/api/lab/grade', { solveId: done.solveId, path: deal.question.path, side: 1, hand: deal.question.hand, action: 0, revision: deal.solve.revision });
  assert.deepEqual([old.status, Object.hasOwn(old.grade, 'exact'), rows()], [200, false, 0]);
  const answer = await call('POST', '/api/lab/answer', { questionId: deal.question.questionId, action: 0 }, { 'x-drill-token': TOKEN, origin: `http://127.0.0.1:${port}` });
  assert.deepEqual([answer.status, answer.recorded, Object.hasOwn(answer.grade, 'exact'), rows()], [200, true, false, 1]);
  assert.deepEqual(answer.grade, old.grade);
  const again = await call('POST', '/api/lab/answer', { questionId: deal.question.questionId, action: 0 });
  assert.deepEqual(again, answer);
  for (const [body, code] of [[{ questionId: deal.question.questionId, action: 1 }, 'LAB_ANSWERED'], [{ questionId: 'c'.repeat(24), action: 0 }, 'LAB_QUESTION_GONE']]) {
    const refused = await call('POST', '/api/lab/answer', body);
    assert.deepEqual([refused.status, refused.code, refused.ok, refused.grade], [409, code, false, undefined]);
  }
  assert.equal(rows(), 1);
  // Closed bodies: what the question was is the lab's, so naming it is refused; the periods are the module's three.
  const id = deal.question.questionId;
  for (const [route, body] of [
    ['answer', { questionId: id }], ['answer', { action: 0 }], ['answer', { questionId: id, action: 16 }], ['answer', { questionId: id, action: -1 }], ['answer', { questionId: id, action: '0' }],
    ['answer', { questionId: 'short', action: 0 }], ['answer', { questionId: id, action: 0, path: deal.question.path }], ['answer', { questionId: id, action: 0, hand: deal.question.hand }],
    ['answer', { questionId: id, action: 0, solveId: done.solveId }], ['answer', { questionId: id, action: 0, side: 1 }], ['answer', { questionId: id, action: 0, revision: deal.solve.revision }],
    ['trainer-history', {}], ['trainer-history', { period: '90d' }], ['trainer-history', { period: 7 }], ['trainer-history', { period: '7d', extra: 1 }]]) {
    const refused = await call('POST', `/api/lab/${route}`, body);
    assert.deepEqual([refused.status, refused.code], [400, 'USAGE'], `${route} ${JSON.stringify(body)}`);
  }
  assert.equal((await call('GET', '/api/lab/trainer-history?period=7d')).status, 404, 'the trends are asked for with a body');
  // The trends: what is kept, and no chart view recorded for reading them.
  const views = ledger();
  for (const period of ['7d', '30d', 'all']) {
    const history = await call('POST', '/api/lab/trainer-history', { period });
    assert.deepEqual([history.status, history.available, history.period, history.totals.answers, history.retention.kept, history.byKind.length, history.byTree.length], [200, true, period, 1, 1, 8, 3]);
  }
  assert.equal(ledger(), views);
  // A measurement run of every kind: no answer leaves and no row is written; the trends are withheld too.
  const fresh = await call('POST', '/api/lab/deal', { solveId: done.solveId });
  for (const mode of ['assessment', 'retest', 'transfer']) {
    fs.writeFileSync(path.join(storeDir, '.training', 'drill-session.json'), JSON.stringify({ sessionId: '11111111-1111-4111-8111-111111111111', mode, queue: [{}], index: 0, pending: null }));
    const locked = await call('POST', '/api/lab/answer', { questionId: fresh.question.questionId, action: 0 });
    assert.deepEqual([locked.status, locked.code, locked.grade], [409, 'GRID_LOCKED', undefined], mode);
    const history = await call('POST', '/api/lab/trainer-history', { period: 'all' });
    assert.deepEqual([history.status, history.code, history.totals], [409, 'GRID_LOCKED', undefined], mode);
  }
  assert.equal(rows(), 1);
  fs.rmSync(path.join(storeDir, '.training', 'drill-session.json'));
  assert.equal((await call('POST', '/api/lab/answer', { questionId: fresh.question.questionId, action: 0 })).recorded, true, 'the question was still open');
  assert.equal(rows(), 2);
});
