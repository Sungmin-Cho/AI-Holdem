// Locks set by hand and observed tendencies over HTTP (#487 PR-C), with the real solver child: a node of a finished solve is
// locked at the frequencies asked, the spot is solved again with it, and what is said of the solve and its nodes; what the
// routes refuse and with which reason; an opponent seat's counts from a played game.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startDrillServer } from '../tools/drill-server.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { playScriptedHands } from './helpers/solver-replay-fixture.mjs';
import { prepareSpot } from '../training/solver/spot.js';
import { cardStr } from '../shared/poker-eval.js';

const TOKEN = 'lab-lock-api-token';
const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' };
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function serve(t, options = {}) {
  const storeDir = options.storeDir ?? createOwnedTempDir('lab-lock-api');
  const handle = await startDrillServer({ storeDir, token: TOKEN, ...options });
  t.after(() => handle.close());
  const call = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${handle.port}${route}`, { method, headers: { 'x-drill-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, ...(await response.json()) };
  };
  const settled = async (progress) => {
    let at = progress;
    for (let k = 0; at.state === 'running'; k += 1) { assert.ok(k < 4000, 'the solve stands'); await sleep(15); at = (await call('GET', `/api/lab/solve?id=${at.solveId}`)).solve; }
    return at;
  };
  return { storeDir, call, settled };
}

test('a node of a finished solve is locked at the frequencies asked; the solve that takes it says so, and goes on as itself', async (t) => {
  const { call, settled } = await serve(t);
  const spot = await call('POST', '/api/lab/spot', RIVER);
  const basis = await settled((await call('POST', '/api/lab/solve', { spotId: spot.spotId, iterations: 60 })).solve);
  const root = await call('POST', '/api/lab/node', { solveId: basis.solveId, path: [], revision: basis.revision });
  const count = root.node.actions.length;
  const frequencies = Array.from({ length: count }, (_, a) => (a === 0 ? 1 : 0));
  const locked = await call('POST', '/api/lab/solve', { spotId: spot.spotId, replace: basis.solveId, locks: [{ path: [], frequencies }], basis: { revision: basis.revision }, iterations: 60 });
  assert.equal(locked.status, 200, JSON.stringify(locked));
  assert.notEqual(locked.solve.solveId, basis.solveId);
  assert.deepEqual(locked.solve.locks, { paths: [[]], nodes: 1 });
  const done = await settled(locked.solve);
  const node = await call('POST', '/api/lab/node', { solveId: done.solveId, path: [], revision: done.revision });
  assert.equal(node.node.locked, true);
  // Strength order with all of it on the first action: every hand takes it.
  assert.ok(node.node.overall[0] > 0.999, `${node.node.overall}`);
  assert.equal(node.locked.nodes, 1);
  assert.match(node.locked.hash, /^[0-9a-f]{64}$/);
  assert.deepEqual(node.lockBases, [{ path: [], iteration: basis.iteration, gapShare: basis.exploitabilityShare }]);
  // A locked decision is not graded.
  const graded = await call('POST', '/api/lab/grade', { solveId: done.solveId, path: [], side: 0, hand: ['As', 'Ad'], action: 0, revision: done.revision });
  assert.equal(graded.code, 'LAB_SPEC_INVALID');
  // Nothing bets now: a lock on the decision facing the bet has no hand to fill, and the route says why.
  const facing = await call('POST', '/api/lab/node', { solveId: done.solveId, path: [1], revision: done.revision });
  const even = facing.node.actions.map(() => 1 / facing.node.actions.length);
  const unreached = await call('POST', '/api/lab/solve', { spotId: spot.spotId, replace: done.solveId, locks: [{ path: [], frequencies: null }, { path: [1], frequencies: even }], basis: { revision: done.revision } });
  assert.deepEqual([unreached.status, unreached.code, unreached.reason], [400, 'LAB_SPEC_INVALID', 'lock-unreached']);
  // More of the same solve: by its id with its locks kept.
  const more = await call('POST', '/api/lab/solve', { spotId: spot.spotId, replace: done.solveId, locks: [{ path: [], frequencies: null }], iterations: 120 });
  assert.equal(more.solve.solveId, done.solveId);
  const again = await settled(more.solve);
  assert.ok(again.iteration > done.iteration);
  // Without its locks the spot's solve is not gone on with; without its id the locks are not its.
  assert.equal((await call('POST', '/api/lab/solve', { spotId: spot.spotId })).code, 'LAB_OCCUPIED');
  const stale = await call('POST', '/api/lab/solve', { spotId: spot.spotId, locks: [{ path: [], frequencies: null }] });
  assert.deepEqual([stale.status, stale.code, stale.reason], [409, 'LAB_STALE', 'lock-basis']);
  // Let go of it: a solve without locks takes its place.
  const plain = await call('POST', '/api/lab/solve', { spotId: spot.spotId, replace: done.solveId, iterations: 30 });
  assert.equal(Object.hasOwn(plain.solve, 'locks'), false);
  await settled(plain.solve);
});

test('what the routes refuse of locks, with their reasons', async (t) => {
  const { call, settled } = await serve(t);
  const spot = await call('POST', '/api/lab/spot', RIVER);
  const basis = await settled((await call('POST', '/api/lab/solve', { spotId: spot.spotId, iterations: 30 })).solve);
  const ask = (body) => call('POST', '/api/lab/solve', { spotId: spot.spotId, replace: basis.solveId, ...body });
  const said = async (body) => { const got = await ask(body); return [got.status, got.code, got.reason ?? null]; };
  // The route's own form: a list of at most 64 decisions, each a path and frequencies or null.
  assert.deepEqual(await said({ locks: Array.from({ length: 65 }, () => ({ path: [], frequencies: null })) }), [400, 'USAGE', null]);
  assert.deepEqual(await said({ locks: [{ path: [], frequencies: [2] }], basis: { revision: 1 } }), [400, 'USAGE', null]);
  assert.deepEqual(await said({ locks: [{ path: [] }] }), [400, 'USAGE', null]);
  assert.deepEqual(await said({ locks: [{ path: [], frequencies: Array(17).fill(1 / 17) }], basis: { revision: basis.revision } }), [400, 'USAGE', null]);
  assert.deepEqual(await said({ locks: [{ path: [], frequencies: [0.5, 0.5] }], basis: { revision: basis.revision, more: 1 } }), [400, 'USAGE', null]);
  // The lab's.
  assert.deepEqual(await said({ locks: [{ path: [], frequencies: null }, { path: [], frequencies: null }] }), [400, 'LAB_SPEC_INVALID', 'locks']);
  assert.deepEqual(await said({ locks: [{ path: [], frequencies: [0.5, 0.5] }], basis: { revision: basis.revision }, exploit: { policyId: 'tag-v3', side: 1 } }), [400, 'LAB_SPEC_INVALID', 'lock-bot']);
  assert.deepEqual(await said({ locks: [{ path: [], frequencies: null }] }), [409, 'LAB_STALE', 'lock-basis']);
  assert.deepEqual(await said({ locks: [{ path: [], frequencies: [0.5, 0.5] }], basis: { revision: basis.revision + 1 } }), [409, 'LAB_STALE', 'lock-basis']);
  // Nothing was changed: the basis is read as it was.
  assert.equal((await call('POST', '/api/lab/node', { solveId: basis.solveId, path: [], revision: basis.revision })).status, 200);
});

test('an opponent seat\'s observed tendencies from a played game: its seats by name, its counts, and the host\'s seat refused', async (t) => {
  const storeDir = createOwnedTempDir('lab-lock-api-tendency');
  const game = await playScriptedHands(storeDir, { hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: ['Ks', '9d', '4c', '7h', '2s'],
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
      turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } }] });
  const { call } = await serve(t, { storeDir });
  const presets = await call('GET', '/api/lab/presets');
  assert.deepEqual([presets.tendency, presets.locks], [true, 1]);
  const seats = await call('GET', `/api/lab/tendency-seats?game=${game.gameId}`);
  assert.equal(seats.status, 200, JSON.stringify(seats));
  assert.equal(seats.seats.some((seat) => seat.playerId === 'user'), false);
  assert.deepEqual([seats.hands, seats.running], [1, false]);
  const counted = await call('POST', '/api/lab/tendency', { seats: seats.seats.map((seat) => ({ gameId: game.gameId, playerId: seat.playerId })) });
  assert.equal(counted.status, 200, JSON.stringify(counted));
  // (`status` is this file's: the HTTP status, beside the body's own keys.)
  assert.deepEqual(Object.keys(counted).filter((key) => key !== 'status').sort(), ['games', 'hands', 'ok', 'rule', 'seats', 'skipped', 'streets']);
  assert.deepEqual(counted.seats, seats.seats.map((seat) => ({ name: seat.name })));
  // (The game's one hand is counted once, whatever seats of it are picked.)
  assert.deepEqual([counted.games, counted.hands + counted.skipped], [1, 1]);
  // The big blind (the seat that checked and called on the flop) was counted on the flop when it was first to act.
  assert.ok(counted.streets.flop.first.all.n >= 1);
  const host = await call('POST', '/api/lab/tendency', { seats: [{ gameId: game.gameId, playerId: 'user' }] });
  assert.deepEqual([host.status, host.code, host.reason], [400, 'LAB_SPEC_INVALID', 'tendency-seat']);
  const odd = await call('POST', '/api/lab/tendency', { seats: [{ gameId: game.gameId, playerId: 'p1', name: 'x' }] });
  assert.deepEqual([odd.status, odd.code], [400, 'USAGE']);
  const many = await call('POST', '/api/lab/tendency', { seats: Array.from({ length: 21 }, (_, k) => ({ gameId: game.gameId, playerId: `p${k}` })) });
  assert.deepEqual([many.status, many.code], [400, 'USAGE']);
  const nope = await call('GET', '/api/lab/tendency-seats?game=nope');
  assert.deepEqual([nope.status, nope.code, nope.reason], [400, 'LAB_SPEC_INVALID', 'tendency']);
});

test('more cells than a solve takes are refused over HTTP with their reason', async (t) => {
  const { call } = await serve(t);
  const turn = await call('POST', '/api/lab/spot', { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'xx', board: ['Ks', '9d', '4c', '7h'], tree: 'light' });
  const { tree } = prepareSpot(turn.spec);
  const paths = [];
  (function visit(node, at) {
    if (paths.length >= 64) return;
    if (node.type === 'decision') { paths.push(at); node.children.forEach((child, a) => visit(child, [...at, a])); }
    else if (node.type === 'chance') node.children.forEach((child, k) => visit(child, [...at, cardStr(node.cards[k])]));
  })(tree.root, []);
  const refused = await call('POST', '/api/lab/solve', { spotId: turn.spotId, locks: paths.map((path) => ({ path, frequencies: null })) });
  assert.deepEqual([refused.code, refused.reason], ['LAB_TOO_LARGE', 'locks']);
});
