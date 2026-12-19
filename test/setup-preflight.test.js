import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto, { createHash, randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeSetup, setupToArgs } from '../shared/game-setup.js';
import { assertNewGameRules, createGameLoop, engineInitFlags, prepareGameSession } from '../tools/game-loop.js';
import { JEV_CONFIG } from '../shared/opponent-runtime.js';
import { inspectStudyService, stopStudyService } from '../tools/study-service.js';

// Issue 428: every setting engine init reads is checked, with the setting's own name,
// before a launcher locks, stops or archives anything, and a new setup's chip total is
// counted over the seats it really has.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENGINE_CLI = path.join(ROOT, 'engine/cli.js');
const LONG = process.platform === 'win32' ? 300000 : 120000;
const resolver = async () => ({ player: null, upper: null, notices: [] });
const GUEST = [{ playerId: 'h1', participantId: 'pa', name: 'Ann' }];
// A launched game leaves its store's study service running (the app's shutdown keeps it on
// purpose): a test that owns the store stops it before the directory is removed.
async function stopStudy(dir) {
  const study = await inspectStudyService(dir);
  if (study.status === 'running') await stopStudyService(dir, { expectedInstanceId: study.instanceId });
}
const verdict = (fn) => { try { fn(); } catch (error) { return `${error.code}${error.field !== undefined ? `:${error.field}` : ''}`; } return 'ok'; };
const check = (args) => verdict(() => assertNewGameRules({ ai: 2, ...args }));
const messageOf = (args) => { try { assertNewGameRules({ ai: 2, ...args }); } catch (error) { return error.message; } return null; };

// One row per setting init reads that the check used to leave to init (the table in the
// issue's review notes): its name for the lobby, and a value of it init refuses.
// `boot` marks a row a direct bootstrap can be given.
const WITH_GUEST = '참가자가 있는 게임은 힌트와 편향 딜을 쓸 수 없습니다.';
const ITEMS = [
  { name: 'hints', args: { hints: 'maybe' }, refusal: 'USAGE:hints', message: 'hints는 on 또는 off여야 합니다.', boot: true },
  { name: 'hints with a guest', args: { hints: 'on', participants: GUEST }, refusal: 'USAGE:hints', message: WITH_GUEST },
  { name: 'dealBias', args: { dealBias: 'wild' }, refusal: 'USAGE:dealBias', message: 'dealBias는 off/light/strong이어야 합니다.', boot: true },
  { name: 'dealBias with a guest', args: { dealBias: 'light', participants: GUEST }, refusal: 'USAGE:dealBias', message: WITH_GUEST },
  { name: 'dealBias with a guest, hints off', args: { hints: 'off', dealBias: 'light', participants: GUEST }, refusal: 'USAGE:dealBias', message: WITH_GUEST },
  { name: 'a JEV file with a runtime that takes none', args: { opponentRuntime: 'policy', jevConfigFile: '/unused.json' }, refusal: 'USAGE:jevConfigFile', message: 'invalid JEV config file' },
  { name: 'cash with a level length', args: { mode: 'cash-training', levelEvery: 8 }, refusal: 'USAGE:mode', message: 'cash-training은 --level-every를 쓰지 않습니다.' },
  { name: 'cash with a level time', args: { mode: 'cash-training', levelMinutes: 5 }, refusal: 'USAGE:mode', message: 'cash-training은 --level-minutes를 쓰지 않습니다.' },
  { name: 'cash with an ante', args: { mode: 'cash-training', ante: 'bb' }, refusal: 'USAGE:mode', message: 'cash-training은 --ante와 --payouts를 쓰지 않습니다.' },
  { name: 'cash with payouts', args: { mode: 'cash-training', payouts: 'winner-take-all' }, refusal: 'USAGE:mode', message: 'cash-training은 --ante와 --payouts를 쓰지 않습니다.' },
  { name: 'tournament with a depth in big blinds', args: { mode: 'tournament', stackBb: 20 }, refusal: 'USAGE:mode', message: '--stack-bb와 --hands는 cash-training에서만 쓸 수 있습니다.' },
  { name: 'cash with a zero depth', args: { mode: 'cash-training', stackBb: 0 }, refusal: 'USAGE:stack', message: '--stack-bb는 양의 안전 정수여야 합니다.' },
  { name: 'ten seats under a payout rule', args: { ai: 8, mode: 'tournament', ante: 'bb', participants: GUEST }, refusal: 'USAGE:aiCount', message: 'PAYOUTS_INVALID: seats must be 2 to 9' },
  { name: 'showdownPolicy', args: { showdownPolicy: 'x' }, refusal: 'USAGE:showdownPolicy', message: '--showdown-policy는 open 또는 standard여야 합니다.', boot: true },
  { name: 'replayReveal', args: { replayReveal: 'x' }, refusal: 'USAGE:replayReveal', message: '--replay-reveal는 all 또는 showdown이어야 합니다.', boot: true },
  { name: 'spectatorCards', args: { spectatorCards: 'x' }, refusal: 'USAGE:spectatorCards', message: '--spectator-cards는 all 또는 public이어야 합니다.' },
  { name: 'participants file size', args: { hostName: 'h'.repeat(9000), participants: GUEST }, refusal: 'USAGE:participants', message: '--participants-file이 너무 큽니다.' },
  { name: 'opponentRuntime', args: { opponentRuntime: 'x' }, refusal: 'INVALID_OPPONENT_RUNTIME', boot: true },
  { name: 'jev config', args: { opponentRuntime: 'jev', jevConfig: { schemaVersion: 1 } }, refusal: 'JEV_CONFIG_UNSUPPORTED' },
];
// The same settings a lobby setup can carry, and the answer the app gives them.
const APP_ITEMS = [
  { name: 'hints', setup: { hints: 'maybe' }, field: 'hints' },
  { name: 'dealBias', setup: { dealBias: 'wild' }, field: 'dealBias' },
  { name: 'showdownPolicy', setup: { showdownPolicy: 'x' }, field: 'showdownPolicy' },
  { name: 'replayReveal', setup: { replayReveal: 'x' }, field: 'replayReveal' },
  { name: 'opponentRuntime', setup: { opponentRuntime: 'x' }, field: 'opponentRuntime' },
  { name: 'hints with a guest', setup: { hints: 'on' }, guests: true, field: 'hints' },
  { name: 'dealBias with a guest', setup: { dealBias: 'light' }, guests: true, field: 'dealBias' },
  { name: 'a tournament with a depth in big blinds', setup: { stackBb: 20 }, field: 'stackBb' },
  { name: 'participants file size', setup: {}, guests: true, hostName: 'h'.repeat(9000), field: 'participants' },
];

// What a directory holds, byte for byte.
function snapshot(dir) {
  const rows = {};
  for (const rel of fs.readdirSync(dir, { recursive: true }).sort()) {
    const file = path.join(dir, rel);
    rows[rel] = fs.statSync(file).isDirectory() ? 'dir' : createHash('sha1').update(fs.readFileSync(file)).digest('hex');
  }
  return rows;
}

test('P1: every setting init reads is refused by the new-game check, by its own name', () => {
  assert.equal(check({}), 'ok');
  for (const item of ITEMS) {
    assert.equal(check(item.args), item.refusal, item.name);
    // The reason is init's own: the text its parser or createGame gives.
    if (item.message) assert.equal(messageOf(item.args), item.message, item.name);
  }
  // The size limit is exact: a participants file of 8,192 bytes is read, one more is not.
  const base = Buffer.byteLength(JSON.stringify({ schemaVersion: 1, hostName: '', participants: GUEST }));
  assert.equal(check({ hostName: 'h'.repeat(8192 - base), participants: GUEST }), 'ok');
  assert.equal(check({ hostName: 'h'.repeat(8193 - base), participants: GUEST }), 'USAGE:participants');
  // The count is of bytes, not characters: one more byte in a multi-byte letter crosses it.
  assert.equal(check({ hostName: `${'h'.repeat(8189 - base)}가`, participants: GUEST }), 'ok');
  assert.equal(check({ hostName: `${'h'.repeat(8190 - base)}가`, participants: GUEST }), 'USAGE:participants');
  // The values init takes stay taken.
  for (const args of [{ hints: 'on' }, { hints: 'off' }, { dealBias: 'strong' }, { dealBias: 'off', participants: GUEST }, { showdownPolicy: 'standard' },
    { replayReveal: 'showdown' }, { spectatorCards: 'public' }, { spectatorCards: 'all' }, { opponentRuntime: 'policy' }, { opponentRuntime: 'llm' },
    { opponentRuntime: 'jev' }, { hints: 'off', participants: GUEST, hostName: 'Host' }, { hostName: 'h'.repeat(100), participants: GUEST }]) {
    assert.equal(check(args), 'ok', JSON.stringify(args));
  }
  // A value is read as the text the launcher passes to init, as it was: a one-element list
  // of a valid value still starts, a list of an invalid one is refused by its name.
  assert.equal(check({ hints: ['on'] }), 'ok');
  assert.equal(check({ showdownPolicy: ['standard'] }), 'ok');
  assert.equal(check({ showdownPolicy: ['x'] }), 'USAGE:showdownPolicy');
});

test('P2: the launcher refuses before it locks or stops anything: a forced bootstrap leaves the relay, the lock and the game as they were', { timeout: LONG }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-428-boot-'));
  // A process standing for the running relay, and the lock that names it.
  const relay = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { stdio: 'ignore' });
  t.after(() => { relay.kill('SIGTERM'); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); });
  const init = JSON.parse(execFileSync(process.execPath, [ENGINE_CLI, 'init', '--ai', '2', '--game-dir', dir], { encoding: 'utf8' }));
  fs.writeFileSync(path.join(dir, 'lock.json'), JSON.stringify({ serverPid: relay.pid, port: 8877, sessionToken: init.sessionToken, startedAt: new Date().toISOString() }));
  const before = snapshot(dir);
  const rows = ITEMS.filter((item) => item.boot);
  assert.ok(rows.length >= 5);
  for (const item of rows) {
    const engineCalls = [];
    const loop = createGameLoop({ gameDir: dir, resolver, opts: { port: 0, waitMs: 0, opponentRuntime: 'policy', pace: 'instant', resultHoldSec: 0,
      onEngineInvoke: (argv) => { engineCalls.push(argv[0]); } } });
    try {
      await assert.rejects(loop.bootstrap({ ai: 2, force: true, ...item.args, ...(item.name === 'opponentRuntime' ? {} : { opponentRuntime: 'policy' }) }),
        (error) => `${error.code}${error.field !== undefined ? `:${error.field}` : ''}` === item.refusal, item.name);
    } finally {
      await loop.requestStop().catch(() => {});
    }
    assert.deepEqual(engineCalls, [], item.name);
    assert.deepEqual(snapshot(dir), before, item.name);
    assert.doesNotThrow(() => process.kill(relay.pid, 0), `${item.name}: the relay is still running`);
  }
});

test('P2b: a forced bootstrap checks the runtime the loop state names when none is given, before it stops anything', { timeout: LONG }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-428-boot-state-'));
  const relay = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { stdio: 'ignore' });
  t.after(() => { relay.kill('SIGTERM'); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); });
  const init = JSON.parse(execFileSync(process.execPath, [ENGINE_CLI, 'init', '--ai', '2', '--game-dir', dir], { encoding: 'utf8' }));
  fs.writeFileSync(path.join(dir, 'lock.json'), JSON.stringify({ serverPid: relay.pid, port: 8877, sessionToken: init.sessionToken, startedAt: new Date().toISOString() }));
  fs.writeFileSync(path.join(dir, 'loop-state.json'), JSON.stringify({ opponentRuntime: 'unsupported' }));
  const before = snapshot(dir);
  const engineCalls = [];
  const loop = createGameLoop({ gameDir: dir, resolver, opts: { port: 0, waitMs: 0, pace: 'instant', resultHoldSec: 0,
    onEngineInvoke: (argv) => { engineCalls.push(argv[0]); } } });
  try {
    await assert.rejects(loop.bootstrap({ ai: 2, force: true }), { code: 'INVALID_OPPONENT_RUNTIME' });
  } finally {
    await loop.requestStop().catch(() => {});
  }
  assert.deepEqual(engineCalls, []);
  assert.deepEqual(snapshot(dir), before);
  assert.doesNotThrow(() => process.kill(relay.pid, 0), 'the relay is still running');
});

test('P3b: what the store launcher checked is what it writes: a caller that changes its objects while the launch waits changes nothing', { timeout: LONG }, async (t) => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-428-store-copy-'));
  t.after(() => fs.rmSync(store, { recursive: true, force: true }));
  const guest = { playerId: 'h1', participantId: 'pa', name: 'Ann', extra: { notes: '' } };
  const jev = { ...JEV_CONFIG };
  const host = ['Host'];
  const hints = ['off'];
  const prepared = await prepareGameSession({ storeDir: store, ai: 2, port: 0, opponentRuntime: 'jev', hostName: host, hints, participants: [guest], jevConfig: jev },
    { resolver, loopOptions: { jevPreflight: async () => {} },
      onReserve: async () => { guest.extra.notes = 'x'.repeat(9000); jev.model = 'changed'; host[0] = 'Ann'; hints[0] = 'on'; return null; } });
  try {
    const sessions = path.join(store, '.session-store', 'sessions');
    const [id] = fs.readdirSync(sessions);
    const players = JSON.parse(fs.readFileSync(path.join(sessions, id, 'players.json'), 'utf8'));
    assert.ok(JSON.stringify(players).includes('Ann'));
  } finally {
    await prepared.loop.requestStop().catch(() => {});
    await stopStudy(store).catch(() => {});
  }
});

test('P3: the store launcher refuses before it locks the store or makes a session', { timeout: LONG }, async (t) => {
  for (const item of ITEMS) {
    const store = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-428-store-'));
    t.after(() => fs.rmSync(store, { recursive: true, force: true }));
    await assert.rejects(prepareGameSession({ storeDir: store, ai: 2, port: 0, ...(item.args.opponentRuntime ? {} : { opponentRuntime: 'policy' }), ...item.args }, { resolver }),
      (error) => `${error.code}${error.field !== undefined ? `:${error.field}` : ''}` === item.refusal, item.name);
    assert.deepEqual(fs.readdirSync(store), [], item.name);
  }
});

async function parkedApp(t, { hostName = 'Host', totalSeats = 3, earlier: earlierRow } = {}) {
  const { createSessionManager } = await import('../tools/session-manager.js');
  const { prepareSession, commitSession } = await import('../engine/session-catalog.js');
  const { initializePreparedSession } = await import('../tools/game-loop.js');
  const { sealPreparation } = await import('../tools/session-preparation.js');
  const { resolveSessionReference } = await import('../tools/reference-source.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-428-app-'));
  let manager = createSessionManager({ storeDir: root, resolver });
  await manager.initialize();
  manager.close();
  // The current game: committed, not yet played.
  const reservation = { gameId: randomUUID(), selectionVersion: 1 };
  const prepared = prepareSession(root, reservation);
  const initialized = await initializePreparedSession(prepared.stagingDir, { ai: 1, mode: 'cash-training', hands: 20, opponentRuntime: 'policy' });
  resolveSessionReference(prepared.stagingDir, { createNew: true });
  sealPreparation(prepared, initialized);
  commitSession(root, prepared);
  // A replacement the app accepted earlier that its own check now refuses (nine seats at
  // 1.1e15): it leaves the game parked, which is the state a replacement can be asked in.
  const guests = [{ playerId: 'h1', name: 'Ann', participantId: 'pa' }, { playerId: 'h2', name: 'Bob', participantId: 'pb' }];
  const setup = earlierRow?.setup ?? normalizeSetup({ mode: 'tournament', stack: 1100000000000000, hostName: 'Host', totalSeats: 9, actionTimeoutSec: 60, participants: guests });
  const earlier = { requestId: randomUUID(), expectedInstanceId: 'earlier', expectedAppRevision: 0,
    expectedGameId: reservation.gameId, expectedSelectionVersion: reservation.selectionVersion, kind: 'replace-current', setup };
  fs.writeFileSync(path.join(root, '.app', 'commands', `${earlier.requestId}.json`), JSON.stringify({ ...earlier, payload: JSON.stringify(earlier), setup,
    roomLocked: false, status: 'accepted', acceptedAt: new Date().toISOString(), ...(earlierRow?.jevConfig ? { jevConfig: earlierRow.jevConfig } : {}) }));
  fs.writeFileSync(path.join(prepared.sessionDir, '.app-setup.json'), JSON.stringify({ mode: 'tournament', aiCount: 5, stack: 1100000000000000 }));
  const room = { guests: [{ name: 'Ann', participantId: 'pa' }, { name: 'Bob', participantId: 'pb' }], hostName, totalSeats: 9, locked: [], unlocked: [] };
  const fake = {
    load: () => ({ status: 'open', totalSeats: room.totalSeats }),
    recover() {},
    lockForStart: ({ requestId }) => { room.locked.push(requestId); return { hostName: room.hostName, actionTimeoutSec: 60, participants: room.guests }; },
    unlock: (requestId) => room.unlocked.push(requestId),
    bind() {},
  };
  const gameBefore = snapshot(prepared.sessionDir);
  manager = createSessionManager({ storeDir: root, room: fake, resolver });
  // Every manager is closed - its relay and loop stopped - before the directory they hold is removed.
  const managers = [manager];
  const track = (made) => { managers.push(made); return made; };
  t.after(async () => {
    for (const made of managers) await made.close().catch(() => {});
    await stopStudy(root).catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });
  await manager.initialize();
  assert.equal(manager.snapshot().state, 'paused');
  room.guests = [];
  room.totalSeats = totalSeats;
  const ask = (kind, extra = {}) => {
    const snap = manager.snapshot();
    return { requestId: randomUUID(), expectedInstanceId: snap.instanceId, expectedAppRevision: snap.appRevision,
      expectedGameId: snap.gameId, expectedSelectionVersion: snap.selectionVersion, kind, ...extra };
  };
  return { manager, root, room, ask, sessionDir: prepared.sessionDir, gameBefore, gameId: reservation.gameId, fake, track };
}

test('P4b: a journaled replacement that carries its own JEV descriptor is checked with it before the current game is ended', { timeout: LONG }, async (t) => {
  const setup = normalizeSetup({ mode: 'cash-training', aiCount: 2, opponentRuntime: 'policy' });
  const { manager, sessionDir, gameBefore, gameId, fake, root, track } = await parkedApp(t, { totalSeats: 3, earlier: { setup, jevConfig: { schemaVersion: 1 } } });
  // The row is refused for its own descriptor: the game it would replace is still the current one, as it was.
  assert.equal(manager.snapshot().state, 'paused');
  assert.equal(manager.snapshot().gameId, gameId);
  assert.equal(snapshot(sessionDir)['state.json'], gameBefore['state.json']);
  // The same for a restart the earlier app accepted to abort a game it could not recover.
  const parked = manager.snapshot();
  await manager.close();
  const body = { requestId: randomUUID(), expectedInstanceId: 'earlier', expectedAppRevision: 0,
    expectedGameId: parked.gameId, expectedSelectionVersion: parked.selectionVersion, kind: 'restart' };
  const row = { ...body, payload: JSON.stringify(body), setup, jevConfig: { schemaVersion: 1 }, roomLocked: false, status: 'accepted', acceptedAt: new Date().toISOString(),
    recovery: { kind: 'abort-unrecoverable', mode: 'abort', gameId: parked.gameId, selectionVersion: parked.selectionVersion, gameEpoch: parked.gameEpoch, reason: 'BAD_PLAYER_RECOVERY' } };
  fs.writeFileSync(path.join(root, '.app', 'commands', `${body.requestId}.json`), JSON.stringify(row));
  const { createSessionManager } = await import('../tools/session-manager.js');
  const second = track(createSessionManager({ storeDir: root, room: fake, resolver }));
  await second.initialize();
  assert.equal(second.receipt(body.requestId).status, 'failed');
  assert.equal(second.snapshot().gameId, gameId);
  assert.equal(snapshot(sessionDir)['state.json'], gameBefore['state.json']);
});

test('P4: the app refuses a replacement before accepting it, and the current game stays as it was', { timeout: LONG }, async (t) => {
  const { manager, root, room, ask, sessionDir } = await parkedApp(t);
  const before = snapshot(root);
  const commands = fs.readdirSync(path.join(root, '.app', 'commands'));
  const revision = manager.snapshot().appRevision;
  for (const item of APP_ITEMS) {
    room.guests = item.guests ? [{ name: 'Ann', participantId: 'pa' }] : [];
    room.hostName = item.hostName ?? 'Host';
    room.totalSeats = item.guests ? 4 : 3;
    const body = ask('replace-current', { setup: { mode: 'tournament', ...item.setup } });
    assert.throws(() => manager.command(body), { code: 'INVALID_SETUP', field: item.field }, item.name);
    // Nothing is left locked for the refused request: a room it locked is unlocked.
    assert.ok(room.locked.every((id) => room.unlocked.includes(id)), item.name);
    assert.ok(!room.locked.includes(body.requestId) || room.unlocked.includes(body.requestId), item.name);
    assert.deepEqual(fs.readdirSync(path.join(root, '.app', 'commands')), commands, item.name);
    assert.equal(manager.snapshot().appRevision, revision, item.name);
    assert.equal(manager.snapshot().state, 'paused', item.name);
  }
  // A restart reads the game's saved setup, and is refused the same way.
  assert.deepEqual(snapshot(root), before);
  assert.ok(fs.existsSync(path.join(sessionDir, 'state.json')));
});

test('P5: a new setup counts its chips over its own seats: three seats take 2e15, nine seats refuse 1.1e15', () => {
  const three = normalizeSetup({ mode: 'tournament', totalSeats: 3, stack: 2e15 });
  assert.equal(three.aiCount, 2);
  assert.equal(verdict(() => assertNewGameRules(setupToArgs(three, '/store'))), 'ok');
  // The same game written with its AI count was always taken.
  assertNewGameRules(setupToArgs(normalizeSetup({ mode: 'tournament', aiCount: 2, stack: 2e15 }), '/store'));
  // The setup reader takes nine seats at 1.1e15 (it counts what it read before: six); the
  // new-game check counts the nine.
  const nine = normalizeSetup({ mode: 'tournament', totalSeats: 9, stack: 1.1e15 });
  assert.equal(nine.aiCount, 8);
  assert.equal(verdict(() => assertNewGameRules({ ai: nine.aiCount, mode: 'tournament', stack: nine.stack })), 'USAGE:stack');
  // Read back as an already resolved setup, the same nine seats are refused by the reader too.
  assert.equal(verdict(() => setupToArgs(nine, '/store')), 'INVALID_SETUP:stack');
  // With guests: three seats, host and two guests.
  const guests = [{ playerId: 'h1', participantId: 'pa', name: 'Ann' }, { playerId: 'h2', participantId: 'pb', name: 'Bob' }];
  const room = { mode: 'tournament', totalSeats: 3, participants: guests, hostName: 'Host', actionTimeoutSec: 60 };
  assert.equal(verdict(() => assertNewGameRules(setupToArgs(normalizeSetup({ ...room, stack: 2e15 }), '/store'))), 'ok');
  assert.equal(verdict(() => assertNewGameRules(setupToArgs(normalizeSetup({ ...room, totalSeats: 9, stack: 1.1e15 }), '/store'))), 'USAGE:stack');
  // A cash game: depth in big blinds over its seats.
  const cash = normalizeSetup({ mode: 'cash-training', totalSeats: 3, stackBb: 50000000000000, blinds: '25/50' });
  assert.equal(verdict(() => assertNewGameRules(setupToArgs(cash, '/store'))), 'ok');
});

test('P6: a saved setup reads as it did: nothing a version read is refused now', () => {
  // The old rule: the stack over the AI count the setup said (five when it did not) and the host.
  const legacySafe = (input) => {
    const ai = input.aiCount ?? 5;
    const stack = input.stack ?? (input.stackBb ?? 100) * Number(String(input.blinds ?? '25/50').split('/')[1]);
    return Number.isSafeInteger(stack * (ai + 1));
  };
  const stacks = [undefined, 5000, 1e15, 1.1e15, 1.5e15, 2e15, 4e15, 9e15];
  const rosters = [{}, { totalSeats: 2 }, { totalSeats: 3 }, { totalSeats: 6 }, { totalSeats: 9 }, { aiCount: 1 }, { aiCount: 5 }, { aiCount: 8 }];
  const guests = [{ playerId: 'h1', participantId: 'pa', name: 'Ann' }, { playerId: 'h2', participantId: 'pb', name: 'Bob' }];
  let taken = 0;
  let newlyTaken = 0;
  for (const mode of ['tournament', 'cash-training']) {
    for (const stack of stacks) {
      for (const roster of rosters) {
        for (const withGuests of [false, true]) {
          if (withGuests && roster.aiCount !== undefined) continue;
          if (withGuests && roster.totalSeats === undefined) continue;
          const input = { mode, ...roster, ...(stack === undefined ? {} : mode === 'cash-training' ? { stackBb: stack / 50 } : { stack }),
            ...(withGuests ? { participants: guests, hostName: 'Host', actionTimeoutSec: 60 } : {}) };
          if (withGuests && roster.totalSeats < 3) continue;
          let read;
          try { read = normalizeSetup(input); } catch (error) { read = error; }
          const old = legacySafe(input);
          if (old) {
            assert.ok(!(read instanceof Error), `${JSON.stringify(input)} read before: ${read.message}`);
            taken += 1;
          } else if (!(read instanceof Error)) {
            newlyTaken += 1;
          }
        }
      }
    }
  }
  // Unsafe over the seats it has, it is still refused as it was (three seats at 4e15).
  assert.throws(() => normalizeSetup({ mode: 'tournament', aiCount: 2, stack: 4e15 }), { code: 'INVALID_SETUP', field: 'stack' });
  assert.throws(() => normalizeSetup({ mode: 'tournament', totalSeats: 3, stack: 4e15 }), { code: 'INVALID_SETUP', field: 'stack' });
  assert.ok(taken > 20);
  // The six-seat guess no longer turns a smaller table away.
  assert.ok(newlyTaken > 0);
  // And the setups the earlier tests of this issue save keep reading as they did.
  for (const saved of [{ mode: 'tournament', aiCount: 5, stack: 1100000000000000 },
    { mode: 'tournament', totalSeats: 9, participants: guests, hostName: 'Host', stack: 1100000000000000, pace: 'normal', actionTimeoutSec: 60 }]) {
    assert.doesNotThrow(() => normalizeSetup(saved), JSON.stringify(saved));
  }
});

test('P7: the engine CLI answers every refusal it did, with the same code, text and exit status', { timeout: LONG }, () => {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-428-cli-'));
  try {
    fs.writeFileSync(path.join(T, 'big.json'), JSON.stringify({ schemaVersion: 1, hostName: 'h'.repeat(9000), participants: GUEST }));
    fs.writeFileSync(path.join(T, 'ok.json'), JSON.stringify({ schemaVersion: 1, hostName: 'Host', participants: GUEST }));
    fs.writeFileSync(path.join(T, 'bad.json'), 'not json');
    const GOLDEN = [
  [["--ai", "x"], 2, "USAGE", "--ai는 정수여야 합니다."],
  [["--ai", "99999999999999999999999"], 2, "USAGE", "--ai는 0에서 8 사이여야 합니다."],
  [["--ai", "9"], 2, "USAGE", "--ai는 0에서 8 사이여야 합니다."],
  [["--ai", "-1"], 2, "USAGE", "--ai는 0에서 8 사이여야 합니다."],
  [["--ai", "0"], 2, "USAGE", "--ai 0은 --participants-file이 필요합니다."],
  [[], 2, "USAGE", "--ai가 필요합니다."],
  [["--ai", "2", "--hints", "maybe"], 1, "BAD_CONFIG", "게임 설정이 올바르지 않습니다."],
  [["--ai", "2", "--deal-bias", "wild"], 1, "BAD_CONFIG", "게임 설정이 올바르지 않습니다."],
  [["--ai", "2", "--showdown-policy", "x"], 2, "USAGE", "--showdown-policy는 open 또는 standard여야 합니다."],
  [["--ai", "2", "--replay-reveal", "x"], 2, "USAGE", "--replay-reveal는 all 또는 showdown이어야 합니다."],
  [["--ai", "2", "--spectator-cards", "x"], 2, "USAGE", "--spectator-cards는 all 또는 public이어야 합니다."],
  [["--ai", "2", "--opponent-runtime", "x"], 2, "USAGE", "--opponent-runtime는 llm, policy 또는 jev입니다."],
  [["--ai", "2", "--jev-config-file", "rel", "--opponent-runtime", "jev"], 2, "USAGE", "invalid JEV config file"],
  [["--ai", "2", "--jev-config-file", "/nope", "--opponent-runtime", "policy"], 2, "USAGE", "invalid JEV config file"],
  [["--ai", "1", "--participants-file", "$T/big.json"], 2, "USAGE", "--participants-file이 너무 큽니다."],
  [["--ai", "1", "--participants-file", "$T/bad.json"], 2, "USAGE", "--participants-file이 JSON이 아닙니다."],
  [["--ai", "1", "--participants-file", "/nope/x"], 2, "USAGE", "--participants-file을 읽을 수 없습니다."],
  [["--ai", "1", "--participants-file", "$T/ok.json", "--hints", "on"], 1, "BAD_CONFIG", "게임 설정이 올바르지 않습니다."],
  [["--ai", "1", "--participants-file", "$T/ok.json", "--deal-bias", "light"], 1, "BAD_CONFIG", "게임 설정이 올바르지 않습니다."],
  [["--ai", "8", "--participants-file", "$T/ok.json"], 1, "BAD_CONFIG", "게임 설정이 올바르지 않습니다."],
  [["--ai", "0"], 2, "USAGE", "--ai 0은 --participants-file이 필요합니다."],
  [["--ai", "2", "--stack", "5000x"], 2, "USAGE", "--stack는 안전 정수여야 합니다."],
  [["--ai", "2", "--payouts", "bogus"], 2, "USAGE", "PAYOUTS_INVALID: unknown preset bogus"],
  [["--ai", "2", "--mode", "cash-training", "--hands", "0"], 2, "USAGE", "--hands는 양의 안전 정수여야 합니다."],
  [["--ai", "2", "--hints", "on"], 0, null, null],
  [["--ai", "2", "--deal-bias", "strong", "--showdown-policy", "open", "--replay-reveal", "all", "--spectator-cards", "public"], 0, null, null],
  [["--ai", "2", "--opponent-runtime", "x", "--showdown-policy", "x"], 2, "USAGE", "--opponent-runtime는 llm, policy 또는 jev입니다."],
  [["--ai", "2", "--showdown-policy", "x", "--replay-reveal", "x"], 2, "USAGE", "--showdown-policy는 open 또는 standard여야 합니다."],
    ];
    for (const [args, status, code, message] of GOLDEN) {
      const dir = path.join(T, 'g');
      fs.rmSync(dir, { recursive: true, force: true });
      let out;
      try {
        out = { status: 0, stdout: execFileSync(process.execPath, [ENGINE_CLI, 'init', '--game-dir', dir, ...args.map((a) => a.replace('$T', T))], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
      } catch (error) {
        out = { status: error.status, stdout: String(error.stdout ?? '') };
      }
      const envelope = JSON.parse(out.stdout.trim().split('\n').at(-1));
      assert.deepEqual([out.status, envelope.code ?? null, envelope.message ?? null], [status, code, message], args.join(' '));
    }
  } finally {
    fs.rmSync(T, { recursive: true, force: true });
  }
});

// The launcher's way of handing a game to init, so that init's own answer to a setting is the
// one the check is compared with.
function initArgsOf(args, T) {
  const argv = ['init', '--ai', String(args.ai), '--game-dir', path.join(T, 'game')];
  try { argv.push(...engineInitFlags(args)); } catch { argv.push('--opponent-runtime', String(args.opponentRuntime)); }
  if (Array.isArray(args.participants) && args.participants.length >= 1) {
    const file = path.join(T, 'participants.json');
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, hostName: args.hostName ?? '호스트', participants: args.participants }));
    argv.push('--participants-file', file);
  }
  return argv;
}
const initAnswer = (argv) => new Promise((resolve) => {
  execFile(process.execPath, [ENGINE_CLI, ...argv], { encoding: 'utf8', timeout: 30000 }, (error) => resolve(error ? 'refused' : 'ok'));
});

test('P8: the check and engine init answer alike over a grid of settings', { timeout: LONG }, async () => {
  let seed = 428;
  const next = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const pick = (list) => list[Math.floor(next() * list.length)];
  const DIMS = {
    ai: [0, 1, 2, 7, 8],
    guests: [0, 0, 1, 3],
    mode: [undefined, 'cash-training', 'tournament'],
    stack: [undefined, 5000, 1.1e15, 2e15],
    hints: [undefined, undefined, 'on', 'off', 'maybe'],
    dealBias: [undefined, undefined, 'off', 'light', 'wild'],
    showdownPolicy: [undefined, undefined, 'open', 'standard', 'x'],
    replayReveal: [undefined, undefined, 'all', 'showdown', 'x'],
    spectatorCards: [undefined, undefined, 'all', 'public', 'x'],
    opponentRuntime: [undefined, undefined, 'policy', 'llm', 'jev', 'x'],
    ante: [undefined, undefined, 'bb', 'off'],
    payouts: [undefined, undefined, undefined, 'winner-take-all', 'sng-50-30-20', 'bogus'],
    hostName: ['Host', 'Host', 'h'.repeat(9000)],
  };
  const make = (dims) => {
    const guests = Array.from({ length: dims.guests }, (_, i) => ({ playerId: `h${i + 1}`, participantId: `p${i}`, name: `Guest${i}` }));
    const args = { ai: dims.ai };
    for (const key of ['mode', 'stack', 'hints', 'dealBias', 'showdownPolicy', 'replayReveal', 'spectatorCards', 'opponentRuntime', 'ante', 'payouts']) {
      if (dims[key] !== undefined) args[key] = dims[key];
    }
    if (dims.mode === 'cash-training' && args.stack !== undefined) { args.stackBb = Math.max(1, Math.floor(args.stack / 50)); delete args.stack; }
    if (guests.length) { args.participants = guests; args.hostName = dims.hostName; }
    return args;
  };
  const baseline = { ai: 2, guests: 0, mode: undefined, stack: undefined, hints: undefined, dealBias: undefined, showdownPolicy: undefined, replayReveal: undefined,
    spectatorCards: undefined, opponentRuntime: undefined, ante: undefined, payouts: undefined, hostName: 'Host' };
  const rows = [make(baseline)];
  for (const [key, values] of Object.entries(DIMS)) for (const value of values) rows.push(make({ ...baseline, [key]: value, ...(key === 'ai' && value === 0 ? { guests: 1 } : {}) }));
  // The size limit, exactly: init reads 8,192 bytes of participants file and not one more.
  for (const over of [0, 1]) {
    const args = make({ ...baseline, guests: 1 });
    const bare = Buffer.byteLength(JSON.stringify({ schemaVersion: 1, hostName: '', participants: args.participants }));
    rows.push({ ...args, hostName: 'h'.repeat(8192 + over - bare) });
  }
  // No host name given: the launcher writes the default one, and a guest may not take it.
  rows.push({ ai: 2, participants: [{ playerId: 'h1', participantId: 'p0', name: '호스트' }] });
  rows.push({ ai: 2, participants: [{ playerId: 'h1', participantId: 'p0', name: 'Guest0' }] });
  for (let i = 0; i < 150; i += 1) rows.push(make(Object.fromEntries(Object.entries(DIMS).map(([key, values]) => [key, pick(values)]))));
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-428-grid-'));
  try {
    const tally = { ok: 0, refused: 0 };
    const lanes = 4;
    let cursor = 0;
    const lane = async (index) => {
      const dir = path.join(T, `lane${index}`);
      fs.mkdirSync(dir);
      while (cursor < rows.length) {
        const args = rows[cursor];
        cursor += 1;
        fs.rmSync(path.join(dir, 'game'), { recursive: true, force: true });
        const mine = verdict(() => assertNewGameRules(args)) === 'ok' ? 'ok' : 'refused';
        const theirs = await initAnswer(initArgsOf(args, dir));
        assert.equal(mine, theirs, JSON.stringify({ ...args, hostName: args.hostName?.length > 50 ? 'long' : args.hostName }));
        tally[theirs] += 1;
      }
    };
    await Promise.all(Array.from({ length: lanes }, (_, i) => lane(i)));
    // Both answers occur, so a check that said one thing always would not pass.
    assert.ok(tally.ok >= 20 && tally.refused >= 20, JSON.stringify(tally));
  } finally {
    fs.rmSync(T, { recursive: true, force: true });
  }
});

test('P9: the check writes no file, starts no process, draws no seat or button, and spends no random number a game would use', () => {
  const originals = {};
  const calls = [];
  for (const name of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'openSync', 'renameSync', 'unlinkSync', 'rmSync', 'copyFileSync', 'symlinkSync', 'linkSync', 'chmodSync', 'utimesSync']) {
    originals[name] = fs[name];
    fs[name] = (...args) => { calls.push(`fs.${name}`); return originals[name](...args); };
  }
  const realRandom = Math.random;
  Math.random = () => { calls.push('Math.random'); return realRandom(); };
  // The engine takes its seat shuffle, button and session token from node:crypto by name.
  const draws = { randomInt: 0, randomBytes: [] };
  const realInt = crypto.randomInt;
  const realBytes = crypto.randomBytes;
  crypto.randomInt = (...args) => { draws.randomInt += 1; return realInt(...args); };
  crypto.randomBytes = (...args) => { draws.randomBytes.push(args[0]); return realBytes(...args); };
  syncBuiltinESMExports();
  try {
    for (const args of [{ ai: 2 }, { ai: 1, participants: GUEST, hostName: 'Host' }, { ai: 8, mode: 'cash-training', hints: 'on', showdownPolicy: 'open', replayReveal: 'all', dealBias: 'light', spectatorCards: 'public', opponentRuntime: 'policy' },
      { ai: 2, hints: 'maybe' }, { ai: 2, participants: GUEST, hints: 'on' }]) {
      verdict(() => assertNewGameRules(args));
    }
  } finally {
    Object.assign(fs, originals);
    Math.random = realRandom;
    crypto.randomInt = realInt;
    crypto.randomBytes = realBytes;
    syncBuiltinESMExports();
  }
  assert.deepEqual(calls, []);
  // No seat order or button is drawn; the one session token of each trial game is the only
  // draw (the OS source, with no seed to move and nothing a game later reads).
  assert.equal(draws.randomInt, 0);
  assert.ok(draws.randomBytes.every((size) => size === 16), JSON.stringify(draws.randomBytes));
});

// A real launch through the app: on Windows with Node 20 the test file's process did not exit
// after it (the launched game's children outlived the test), so it runs where that holds.
test('P10: the app starts what it checked: the setup it accepts is the one over the seats the room gives the game',
  { timeout: LONG, skip: process.platform === 'win32' && process.version.startsWith('v20.') ? 'Windows Node 20: a launched game outlives the test process' : false }, async (t) => {
  const { manager, root, ask } = await parkedApp(t, { totalSeats: 3 });
  // Three seats at 2e15 chips is 6e15, safe; the six-seat guess of the setup reader said no.
  const body = ask('replace-current', { setup: { mode: 'tournament', totalSeats: 3, stack: 2e15, opponentRuntime: 'policy' } });
  const receipt = manager.command(body);
  assert.equal(receipt.status, 'accepted');
  const row = JSON.parse(fs.readFileSync(path.join(root, '.app', 'commands', `${body.requestId}.json`), 'utf8'));
  // The row's setup is what the launcher is given, and what was checked.
  assert.deepEqual([row.setup.aiCount, row.setup.totalSeats, row.setup.stack], [2, 3, 2e15]);
  assert.equal(setupToArgs(row.setup, root).ai, 2);
  // The replacement starts: three seats, 2e15 each (the game the setup was checked for).
  const settle = async (id) => {
    const deadline = Date.now() + (process.platform === 'win32' ? 240000 : 30000);
    while (Date.now() < deadline) {
      const now = manager.receipt(id);
      if (now.status !== 'accepted') return now;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('receipt timeout');
  };
  assert.equal((await settle(body.requestId)).status, 'succeeded');
  const started = manager.snapshot();
  const state = JSON.parse(fs.readFileSync(path.join(root, '.session-store', 'sessions', started.gameId, 'state.json'), 'utf8'));
  assert.equal(state.seats.length, 3);
  assert.deepEqual([...new Set(state.seats.map((seat) => seat.stack))], [2e15]);
  // Leave nothing running: pause the game, then end it.
  const pause = ask('pause');
  manager.command(pause);
  assert.equal((await settle(pause.requestId)).status, 'succeeded');
  const deadline = Date.now() + (process.platform === 'win32' ? 240000 : 30000);
  while (manager.snapshot().state !== 'paused' && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(manager.snapshot().state, 'paused');
  const end = ask('end');
  manager.command(end);
  assert.equal((await settle(end.requestId)).status, 'succeeded');
  await manager.close();
});
