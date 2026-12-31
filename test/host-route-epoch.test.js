// #499 C: the app's one-shot host routes tell "the epoch could not be read just now" (503
// RELAY_UNAVAILABLE, ask again) from "another game" (409 STALE_GAME), at the start of a request and
// again after everything they wait for, as the proxied routes have done since #486. A null epoch
// never turns a refusal into an answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createOwnedTempDir, registerOwnedServer } from './helpers/owned-fixtures.mjs';
import { fakeRelay, makeLoop, makeSession, postSplit } from './helpers/relay-proxy-fixture.js';
import { startAppServer } from '../tools/app-server.js';
import { createRoomManager } from '../tools/room-manager.js';
import { createGame, startHand } from '../engine/hand.js';
import { saveState } from '../engine/state.js';
import { gameEpochOf } from '../publish-contract.js';

const TIMEOUT = { timeout: process.platform === 'win32' ? 120_000 : 30_000 };
const GAME = '00000000-0000-4000-8000-000000000499';
const OTHER_GAME = '00000000-0000-4000-8000-000000000498';
const TOKEN = 'e'.repeat(64);
const EPOCH = gameEpochOf(TOKEN);
const OTHER_EPOCH = 'f'.repeat(64);
const RETRY = { status: 503, body: { code: 'RELAY_UNAVAILABLE' } };
const STALE = { status: 409, body: { code: 'STALE_GAME' } };
const PAIR = { spotKey: '6max-100bb-btn-rfi-v3', handClass: '72o' };

// `world.epoch` is what the app reads as the current game's epoch; `world.reads` replaces the next
// reads one by one (the last stays), so a change lands exactly between two checks of one request.
async function boot(t, { state = 'ended', session = null, summaryCache } = {}) {
  const store = createOwnedTempDir('host-route-epoch');
  const sessionDir = session?.sessionDir ?? path.join(store, 'session');
  if (!session) {
    const game = createGame({ aiCount: 2, startStack: 1000, levelEvery: 50 });
    game.sessionToken = TOKEN;
    const ended = { ...structuredClone(startHand(game).state), gameOver: true, result: 'abort', phase: 'idle', hand: null };
    fs.mkdirSync(sessionDir, { recursive: true });
    saveState(sessionDir, ended);
  }
  const epoch = session?.gameEpoch ?? EPOCH;
  const world = { epoch, reads: null, count: 0, state };
  const calls = { skip: [], interrupt: [] };
  const manager = {
    room: createRoomManager({ storeDir: store }),
    current: { gameId: GAME, sessionDir, selectionVersion: 1 },
    snapshot: () => {
      world.count += 1;
      const gameEpoch = world.reads?.length ? (world.reads.length > 1 ? world.reads.shift() : world.reads[0]) : world.epoch;
      return { gameId: manager.current.gameId, gameEpoch, state: world.state };
    },
    session: session ? { loop: Object.assign(session.loop, {
      skipHandResult: (handNo) => { calls.skip.push(handNo); return { skipped: true }; },
      interruptDecision: async (request) => { calls.interrupt.push(request); return { interrupted: true }; },
    }) } : null,
  };
  const app = await startAppServer({ manager, token: 'host', storeDir: store, publicPort: 0, ...(summaryCache ? { summaryCache } : {}) });
  registerOwnedServer(app.server, 'host-route-epoch');
  t.after(() => app.close());
  const headers = (over = {}) => ({ authorization: 'Bearer host', 'content-type': 'application/json', 'x-game-epoch': epoch, connection: 'close', ...over });
  const call = async (route, { gameId = GAME, over, body } = {}) => {
    const url = route.app ? `${app.origin}/api/app/${route.name}` : `${app.origin}/api/game/${gameId}/${route.name}`;
    const payload = body ?? route.body?.({ gameId, epoch: over?.['x-game-epoch'] ?? epoch });
    const response = await fetch(url, { method: payload ? 'POST' : 'GET', headers: headers(over), ...(payload ? { body: JSON.stringify(payload) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  // The same request with its body in two parts: `change` runs once the first check is made, before the rest.
  const late = async (route, change) => {
    const before = world.count, body = JSON.stringify(route.body());
    const answer = await postSplit(`${app.origin}/api/game/${GAME}/${route.name}`, headers(), body.slice(0, 5), body.slice(5), async () => {
      for (let turn = 0; world.count === before; turn += 1) {
        assert.ok(turn < 2_000, 'the request reached its first check');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      change();
    });
    return { status: answer.status, body: JSON.parse(answer.text) };
  };
  return { app, world, calls, manager, call, late, headers, epoch, sessionDir };
}
async function bootLive(t, { training = [], state = 'finalizing' } = {}) {
  const relay = await fakeRelay({ snapshotExtra: { training } });
  t.after(() => relay.close());
  const session = makeSession(createOwnedTempDir('host-route-epoch-live'), relay.port);
  session.rewriteState({ gameOver: true });
  session.loop = makeLoop(session);
  return Object.assign(await boot(t, { state, session }), { relay });
}

const READS = [{ name: 'summary' }, { name: 'hud' }, { name: 'report' }, { name: 'reveal' }];
const QUIZ = { name: 'quiz', body: () => ({ items: [PAIR] }) };
const QUIZ_ANSWER = { name: 'quiz-answer', body: () => ({ ...PAIR, action: 'fold' }) };
const SKIP = { name: 'skip-result', body: () => ({ handNo: 1 }) };
const INTERRUPT = { name: 'interrupt-decision', app: true,
  body: ({ gameId, epoch }) => ({ expectedGameId: gameId, gameEpoch: epoch, decisionId: 'd-1-preflop-0', generation: 1 }) };

function writeRevealFiles(sessionDir) {
  fs.writeFileSync(path.join(sessionDir, 'loop-state.json'), JSON.stringify({ phase: 'done' }));
  fs.writeFileSync(path.join(sessionDir, 'players.json'), JSON.stringify([{ playerId: 'p1', kind: 'ai', name: 'AI' }]));
}

test('#499 every one-shot host route answers an unread epoch 503 and another game or a malformed epoch 409', TIMEOUT, async (t) => {
  const over = await boot(t);
  const live = await bootLive(t);
  for (const [h, routes] of [[over, [...READS, QUIZ, QUIZ_ANSWER]], [live, [SKIP, INTERRUPT]]]) {
    for (const route of routes) {
      h.world.epoch = null;
      assert.deepEqual(await h.call(route), RETRY, `${route.name}: unread`);
      assert.deepEqual(await h.call(route, { gameId: OTHER_GAME }), STALE, `${route.name}: another game, unread`);
      for (const value of ['old', h.epoch.slice(1), `${h.epoch}0`, `A${h.epoch.slice(1)}`]) {
        assert.deepEqual(await h.call(route, { over: { 'x-game-epoch': value } }), STALE, `${route.name}: malformed ${value.length}`);
      }
      h.world.epoch = OTHER_EPOCH;
      assert.deepEqual(await h.call(route), STALE, `${route.name}: another epoch`);
      h.world.epoch = h.epoch;
      for (const [value, want] of [[null, RETRY], [OTHER_EPOCH, STALE]]) {
        h.world.reads = [value, h.epoch];
        assert.deepEqual(await h.call(route), want, `${route.name}: the first check refuses by itself`);
        h.world.reads = null;
      }
    }
  }
  assert.deepEqual(live.calls, { skip: [], interrupt: [] });
  assert.deepEqual(live.relay.seen.requests, []);
  // Without its loop the same game has no wait to skip and no decision to cancel.
  live.manager.session = null;
  for (const route of [SKIP, INTERRUPT]) assert.deepEqual(await live.call(route), STALE, `${route.name}: no session`);
});

test('#499 the checks after the work answer the same way, and say nothing of the result', TIMEOUT, async (t) => {
  const h = await boot(t, { summaryCache: { get: async () => ({ ok: true, complete: true }), peek: () => null, clear() {} } });
  writeRevealFiles(h.sessionDir);
  for (const route of [...READS, QUIZ]) {
    h.world.count = 0;
    const served = await h.call(route);
    // How many times the route reads the epoch when nothing changes; the change comes at the last one.
    const last = h.world.count;
    assert.equal(served.status, 200, `${route.name} ${JSON.stringify(served.body)}`);
    assert.ok(last >= 2, `${route.name} looks again`);
    for (const [value, want] of [[null, RETRY], [OTHER_EPOCH, STALE]]) {
      h.world.reads = [...Array(last - 1).fill(h.epoch), value];
      assert.deepEqual(await h.call(route), want, `${route.name}: ${value === null ? 'unread' : 'another epoch'} at the end`);
      h.world.reads = null;
    }
    // Each of these reads decides by itself: one that fails is not made good by the next. (The quiz has a
    // read for the app's state alone; its checks are taken one at a time below.)
    if (route !== QUIZ) for (let at = 0; at < last; at += 1) for (const [value, want] of [[null, RETRY], [OTHER_EPOCH, STALE]]) {
      h.world.reads = [...Array(at).fill(h.epoch), value, h.epoch];
      assert.deepEqual(await h.call(route), want, `${route.name}: ${value === null ? 'unread' : 'another epoch'} at read ${at + 1} only`);
      h.world.reads = null;
    }
  }
});

test('#499 an epoch that changes or cannot be read while the summary is built is refused without it', TIMEOUT, async (t) => {
  for (const [value, want] of [[null, RETRY], [OTHER_EPOCH, STALE]]) {
    let h = null;
    h = await boot(t, { summaryCache: { get: async () => { if (h) h.world.epoch = value; return { ok: true, complete: true }; }, peek: () => null, clear() {} } });
    assert.deepEqual(await h.call({ name: 'summary' }), want);
  }
  // The same game and epoch, but no longer over: another start was accepted meanwhile.
  let h = null;
  h = await boot(t, { summaryCache: { get: async () => { if (h) h.world.state = 'starting'; return { ok: true, complete: true }; }, peek: () => null, clear() {} } });
  assert.deepEqual(await h.call({ name: 'summary' }), STALE);
});

test('#499 an epoch that changes or cannot be read while the hud, report or reveal is built is refused without it', TIMEOUT, async (t) => {
  for (const route of READS.filter(({ name }) => name !== 'summary')) for (const [value, want] of [[null, RETRY], [OTHER_EPOCH, STALE]]) {
    const h = await boot(t); // its own game: nothing of the body is kept from the request before
    writeRevealFiles(h.sessionDir);
    // The change comes with the first of the game's files that is opened after the first check.
    let built = false;
    const before = h.world.count;
    const inGame = (file) => String(file).includes(`${path.sep}session${path.sep}`);
    const mocks = ['openSync', 'readFileSync'].map((name) => {
      const real = fs[name];
      return t.mock.method(fs, name, (...args) => {
        if (!built && h.world.count > before && inGame(args[0])) { built = true; h.world.epoch = value; }
        return real.apply(fs, args);
      });
    });
    try {
      assert.deepEqual(await h.call(route), want, route.name);
      assert.equal(built, true, `${route.name}: the body was read before the check that refused`);
    } finally { for (const mock of mocks) mock.mock.restore(); }
  }
});

test('#499 a quiz body that arrives while the epoch is unread is told to ask again', TIMEOUT, async (t) => {
  const h = await boot(t);
  for (const route of [QUIZ, QUIZ_ANSWER]) for (const [value, want] of [[null, RETRY], [OTHER_EPOCH, STALE]]) {
    // Only the first read once the body is in: a check made before the body would miss it.
    assert.deepEqual(await h.late(route, () => { h.world.reads = [value, h.epoch]; }), want, route.name);
    h.world.reads = null;
  }
});

test('#499 the relay read behind the quiz keeps the reason of its refusal', TIMEOUT, async (t) => {
  const h = await bootLive(t);
  h.world.count = 0;
  assert.equal((await h.call(QUIZ)).status, 200);
  const total = h.world.count;
  // From the third read on the epoch is unread for good, so each check inside the relay read meets
  // it, and so does the one that names the failure afterwards.
  for (let at = 2; at < total; at += 1) {
    h.world.reads = [...Array(at).fill(h.epoch), null];
    assert.deepEqual(await h.call(QUIZ), RETRY, `unread from read ${at + 1}`);
    h.world.reads = [...Array(at).fill(h.epoch), OTHER_EPOCH];
    assert.deepEqual(await h.call(QUIZ), STALE, `another epoch from read ${at + 1}`);
    h.world.reads = null;
  }
  // The epoch is unread at one check only: that check refuses by itself, and one before the relay is
  // asked leaves it unasked.
  const { requests } = h.relay.seen;
  let asked = 0;
  requests.push = (...rows) => { asked = h.world.count; return Array.prototype.push.apply(requests, rows); };
  h.world.count = 0;
  assert.equal((await h.call(QUIZ)).status, 200);
  delete requests.push;
  assert.ok(asked > 2 && asked < total, 'checks on both sides of the relay read');
  for (let at = 0; at < total; at += 1) for (const [value, want] of [[null, RETRY], [OTHER_EPOCH, STALE]]) {
    const before = requests.length;
    h.world.reads = [...Array(at).fill(h.epoch), value, h.epoch];
    assert.deepEqual(await h.call(QUIZ), want, `${value === null ? 'unread' : 'another epoch'} at read ${at + 1} only`);
    assert.equal(requests.length - before, at < asked ? 0 : 1, `read ${at + 1}: asked of the relay`);
    h.world.reads = null;
  }
  // Another selection of the same game comes before an unread epoch.
  h.manager.current = { gameId: GAME, sessionDir: h.sessionDir, selectionVersion: 1 };
  const capture = h.manager.session.loop.captureRelayAccess;
  h.manager.session.loop.captureRelayAccess = () => {
    const capability = capture();
    h.manager.current = { ...h.manager.current, selectionVersion: 2 };
    h.world.epoch = null;
    return capability;
  };
  assert.deepEqual(await h.call(QUIZ), STALE);
  // And before a failure of the relay itself, which may have stopped with that game.
  h.world.epoch = h.epoch;
  h.manager.session.loop.captureRelayAccess = () => ({ use: async () => {
    h.manager.current = { ...h.manager.current, selectionVersion: 3 };
    throw new Error('the relay is gone');
  } });
  assert.deepEqual(await h.call(QUIZ), STALE);
});

test('#499 skip-result looks at the game again once its body is in, and never skips another game\'s wait', TIMEOUT, async (t) => {
  const h = await bootLive(t, { state: 'playing' });
  const nextCalls = [];
  const nextLoop = { skipHandResult: (handNo) => { nextCalls.push(handNo); return { skipped: true }; } };
  const late = (change) => h.late(SKIP, change);
  const current = h.manager.current, session = h.manager.session;
  const restore = () => { h.manager.current = current; h.manager.session = session; h.world.epoch = h.epoch; };
  assert.deepEqual(await late(() => {
    h.manager.current = { ...current, gameId: OTHER_GAME }; h.manager.session = { loop: nextLoop }; h.world.epoch = OTHER_EPOCH;
  }), STALE, 'another game');
  restore();
  assert.deepEqual(await late(() => { h.world.epoch = null; }), RETRY, 'an unread epoch');
  restore();
  assert.deepEqual(await late(() => { h.manager.session = null; }), STALE, 'no session');
  restore();
  assert.deepEqual([h.calls.skip, nextCalls], [[], []], 'nothing was skipped');
  assert.deepEqual(await late(() => {}), { status: 200, body: { skipped: true } });
  assert.deepEqual([h.calls.skip, nextCalls], [[1], []]);
});

test('#499 a read of the state that selects another ended game never pairs that game with the files of the one before', TIMEOUT, async (t) => {
  const h = await boot(t);
  const first = h.manager.current;
  const nextDir = path.join(path.dirname(h.sessionDir), 'next');
  const next = createGame({ aiCount: 2, startStack: 1000, levelEvery: 50 });
  next.sessionToken = 'd'.repeat(64);
  fs.mkdirSync(nextDir);
  saveState(nextDir, { ...structuredClone(startHand(next).state), gameOver: true, result: 'abort', phase: 'idle', hand: null });
  const nextEpoch = gameEpochOf(next.sessionToken);
  const real = h.manager.snapshot;
  for (const route of [{ name: 'snapshot' }, QUIZ, QUIZ_ANSWER]) for (const [gameId, epoch] of [[OTHER_GAME, nextEpoch], [GAME, h.epoch], [GAME, nextEpoch]]) {
    h.manager.current = first;
    // As the session manager does when it finds an external loop gone.
    h.manager.snapshot = () => { h.manager.current = { gameId: OTHER_GAME, sessionDir: nextDir, selectionVersion: 2 }; h.world.epoch = nextEpoch; return real(); };
    assert.deepEqual(await h.call(route, { gameId, over: { 'x-game-epoch': epoch } }), STALE, `${route.name} ${gameId === GAME ? 'the game before' : 'the game after'}`);
    h.world.epoch = h.epoch;
  }
});
