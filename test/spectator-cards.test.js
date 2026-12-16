import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createGame, startHand } from '../engine/hand.js';
import { newDeck } from '../engine/cards.js';
import { spectatorView } from '../engine/views.js';
import { normalizeSetup, setupToArgs } from '../shared/game-setup.js';
import { engineInitFlags } from '../tools/game-loop.js';
import { createRoomManager } from '../tools/room-manager.js';
import * as seatFormat from '../server/public/seat-format.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

// Issue 430: the host chooses, when the room opens, which cards a spectating audience (an
// eliminated player, an eliminated host, a late joiner) is shown. `spectatorCards` is
// 'all' (the behaviour every earlier game has) or 'public'. A game or room without the key is
// 'all', and so is a game that chose 'all' - the key is only ever written for 'public'.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENGINE_CLI = path.join(ROOT, 'engine/cli.js');
const BASE = { aiCount: 1, participants: [{ playerId: 'h1', name: 'Guest', participantId: 'guest' }], hostName: 'Host', names: ['AI'], seatOrder: ['user', 'h1', 'p1'] };
const code = (fn) => { try { fn(); } catch (error) { return `${error.code}${error.field ? `:${error.field}` : ''}`; } return 'ok'; };

function run(args) {
  try {
    return { status: 0, stdout: execFileSync(process.execPath, [ENGINE_CLI, ...args], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (error) {
    return { status: error.status, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') };
  }
}

const DECK = newDeck();
function dealt(extra = {}) {
  const state = createGame({ ...BASE, ...extra });
  state.sessionToken = 'token';
  state.button = 2;
  return startHand(state, { deck: [...DECK] }).state;
}
const holesOf = (state) => Object.values(state.hand.holes).flat();

test('createGame writes the key only for public and refuses any other value', () => {
  const plain = createGame(BASE);
  assert.equal(Object.hasOwn(plain.config, 'spectatorCards'), false);
  assert.equal(JSON.stringify(createGame({ ...BASE, spectatorCards: 'all' }).config), JSON.stringify(plain.config), 'all is the absent key');
  const hidden = createGame({ ...BASE, spectatorCards: 'public' });
  assert.equal(hidden.config.spectatorCards, 'public');
  assert.equal(hidden.schemaVersion, plain.schemaVersion, 'the state schema does not change');
  for (const value of ['none', '', 'PUBLIC', 'All', null, 1, true, {}, []]) {
    assert.equal(code(() => createGame({ ...BASE, spectatorCards: value })), 'BAD_CONFIG:spectatorCards', JSON.stringify(value));
  }
});

test('spectatorView shows hole cards only for an absent key or exactly all', () => {
  const state = dealt();
  const absent = spectatorView(state);
  assert.deepEqual(absent.holeCardsByPlayerId, state.hand.holes);
  assert.equal(Object.hasOwn(absent, 'spectatorCards'), false, 'the all view carries no new field');
  const all = dealt({ spectatorCards: 'all' });
  assert.equal(JSON.stringify(spectatorView(all)), JSON.stringify(absent), 'an all game projects the bytes a keyless game does');
  const hidden = structuredClone(state);
  hidden.config.spectatorCards = 'public';
  const view = spectatorView(hidden);
  assert.deepEqual(view.holeCardsByPlayerId, {});
  assert.equal(Object.hasOwn(view, 'holeCardsByPlayerId'), true, 'the client still knows it is spectating');
  assert.equal(view.spectatorCards, 'public');
  assert.equal(view.viewer, null);
  assert.deepEqual(view.myCards, []);
  assert.equal(seatFormat.isSpectating(view), true);
  const text = JSON.stringify(view);
  for (const card of holesOf(state)) assert.equal(text.includes(`"${card}"`), false, card);
  // Everything else is the view an all game gives.
  const rest = (v) => JSON.stringify({ ...v, holeCardsByPlayerId: undefined, spectatorCards: undefined });
  assert.equal(rest(view), rest(absent));
});

test('a value other than all closes the projection', () => {
  for (const value of ['public', 'PUBLIC', 'none', '', 'All', null, 0, 1, true, false, {}, [], ['all']]) {
    const state = dealt();
    state.config.spectatorCards = value;
    const view = spectatorView(state);
    assert.deepEqual(view.holeCardsByPlayerId, {}, JSON.stringify(value));
    assert.equal(view.spectatorCards, 'public', JSON.stringify(value));
    for (const card of holesOf(state)) assert.equal(JSON.stringify(view).includes(`"${card}"`), false, `${JSON.stringify(value)} ${card}`);
  }
  const state = dealt();
  state.config.spectatorCards = 'all';
  assert.deepEqual(spectatorView(state).holeCardsByPlayerId, state.hand.holes, 'exactly all shows them');
});

test('a settled hand and a hand between deals carry no hole cards under public', () => {
  const state = dealt();
  state.lastHand = { handNo: 1, holes: structuredClone(state.hand.holes), board: [], folded: [], allIn: [], pots: [], blinds: [25, 50], actions: [] };
  const lastCards = Object.values(state.lastHand.holes).flat();
  state.hand = null;
  state.phase = 'idle';
  // The record belongs to this game's rules in the readers; here only the projection is read.
  state.config.spectatorCards = 'public';
  const text = JSON.stringify(spectatorView(state));
  for (const card of lastCards) assert.equal(text.includes(`"${card}"`), false, card);
  delete state.config.spectatorCards;
  assert.deepEqual(spectatorView(state).holeCardsByPlayerId, state.lastHand.holes, 'the all view still shows them (positive control)');
});

test('the lobby setup takes the key, drops all and refuses anything else', () => {
  const plain = normalizeSetup({});
  assert.equal(Object.hasOwn(plain, 'spectatorCards'), false);
  assert.deepEqual(normalizeSetup({ spectatorCards: 'all' }), plain, 'all is the absent key');
  const hidden = normalizeSetup({ spectatorCards: 'public' });
  assert.equal(hidden.spectatorCards, 'public');
  assert.deepEqual(normalizeSetup(hidden), hidden, 'idempotent');
  for (const value of ['none', '', 'PUBLIC', null, 1, true, {}]) {
    assert.equal(code(() => normalizeSetup({ spectatorCards: value })), 'INVALID_SETUP:spectatorCards', JSON.stringify(value));
  }
  assert.equal(setupToArgs(hidden, '/s').spectatorCards, 'public');
  assert.equal(Object.hasOwn(setupToArgs(plain, '/s'), 'spectatorCards'), false);
  const online = normalizeSetup({ totalSeats: 4, participants: [{ playerId: 'h1', name: 'A', participantId: 'a' }], actionTimeoutSec: 60, spectatorCards: 'public' });
  assert.equal(online.spectatorCards, 'public');
  assert.equal(normalizeSetup({ totalSeats: 4, spectatorCards: 'public' }).spectatorCards, 'public', 'a table without participants carries it too');
});

test('the game loop hands the key to engine init', () => {
  assert.deepEqual(engineInitFlags({ spectatorCards: 'public' }), ['--spectator-cards', 'public']);
  assert.deepEqual(engineInitFlags({}), []);
  assert.deepEqual(engineInitFlags({ spectatorCards: undefined }), []);
});

test('engine init writes the key for public only and refuses other values', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-430-init-'));
  try {
    const configOf = (name, extra) => {
      const dir = path.join(root, name);
      const out = run(['init', '--ai', '2', '--game-dir', dir, ...extra]);
      assert.equal(out.status, 0, out.stderr);
      return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).config;
    };
    const plain = configOf('plain', []);
    assert.equal(Object.hasOwn(plain, 'spectatorCards'), false);
    assert.deepEqual(configOf('all', ['--spectator-cards', 'all']), plain, 'all is the absent key');
    assert.equal(configOf('public', ['--spectator-cards', 'public']).spectatorCards, 'public');
    for (const value of ['none', 'PUBLIC', '']) {
      const bad = run(['init', '--ai', '2', '--game-dir', path.join(root, 'bad'), '--spectator-cards', value]);
      assert.notEqual(bad.status, 0, JSON.stringify(value));
      assert.equal(fs.existsSync(path.join(root, 'bad', 'state.json')), false);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function roomManager(extra = {}) {
  const storeDir = createOwnedTempDir('holdem-430-room');
  const room = createRoomManager({ storeDir, writeThrottleMs: 0, ...extra });
  const raw = () => JSON.parse(fs.readFileSync(path.join(storeDir, '.app', 'room.json'), 'utf8'));
  return { storeDir, room, raw };
}

test('a room stores the key only for public, shows it to the host and the participants, and cannot change it', () => {
  const plain = roomManager();
  plain.room.open({ hostName: '호스트', totalSeats: 4, actionTimeoutSec: 60 });
  assert.equal(Object.hasOwn(plain.raw(), 'spectatorCards'), false, 'a default room is stored as before');
  assert.equal(plain.raw().schemaVersion, 2);
  const all = roomManager();
  all.room.open({ hostName: '호스트', totalSeats: 4, actionTimeoutSec: 60, spectatorCards: 'all' });
  assert.deepEqual(Object.keys(all.raw()).sort(), Object.keys(plain.raw()).sort(), 'all stores no key either');
  // The default is the absent key in every response too, so a keyless room reads as it did before.
  for (const [name, view] of [['plain host', plain.room.hostView()], ['all host', all.room.hostView()]]) {
    assert.equal(Object.hasOwn(view, 'spectatorCards'), false, name);
  }
  const keyless = plain.room.join({ code: plain.room.load().joinCode, name: '민준', addr: '1' });
  assert.equal(Object.hasOwn(plain.room.participantView(keyless.participantId), 'spectatorCards'), false);

  const { room, raw } = roomManager();
  room.open({ hostName: '호스트', totalSeats: 4, actionTimeoutSec: 60, spectatorCards: 'public' });
  assert.equal(raw().spectatorCards, 'public');
  assert.equal(raw().schemaVersion, 2, 'the room schema version stays');
  assert.equal(room.hostView().spectatorCards, 'public');
  const guest = room.join({ code: room.load().joinCode, name: '민준', addr: '1' });
  assert.equal(room.participantView(guest.participantId).spectatorCards, 'public');
  // The value is the room's for as long as it is open.
  for (const change of [{ spectatorCards: 'all' }, { spectatorCards: 'public' }, { spectatorCards: 'none' }, { totalSeats: 5, spectatorCards: 'all' }]) {
    assert.equal(code(() => room.update(change)), 'INVALID_SETUP', JSON.stringify(change));
  }
  assert.equal(room.load().totalSeats, 4, 'a refused update changes nothing');
  assert.equal(raw().spectatorCards, 'public');
  room.update({ totalSeats: 5 });
  assert.equal(room.load().spectatorCards, 'public', 'an ordinary update keeps it');
  // Both lock paths hand it to the start.
  const first = room.lockForStart({ requestId: 'one' });
  assert.equal(first.spectatorCards, 'public');
  room.bind('game-1', [{ participantId: guest.participantId, playerId: 'h1' }], { spectatorCards: 'public' });
  const again = room.lockForStart({ requestId: 'two' });
  assert.equal(again.spectatorCards, 'public', 'a restart of a bound game reads the room too');
  assert.equal(Object.hasOwn(plain.room.lockForStart({ requestId: 'x' }), 'spectatorCards'), false, 'an all room hands over no key');
});

test('a room refuses a value it does not know and loads an older file as all', () => {
  for (const value of ['none', '', 'PUBLIC', null, 1, true, {}]) {
    const { room } = roomManager();
    assert.equal(code(() => room.open({ hostName: '호스트', totalSeats: 4, actionTimeoutSec: 60, spectatorCards: value })), 'INVALID_SETUP', JSON.stringify(value));
    assert.equal(room.load(), null, 'no room was made');
  }
  const { room, storeDir, raw } = roomManager();
  room.open({ hostName: '호스트', totalSeats: 4, actionTimeoutSec: 60 });
  const file = path.join(storeDir, '.app', 'room.json');
  const stored = raw();
  assert.equal(Object.hasOwn(stored, 'spectatorCards'), false);
  const reopened = createRoomManager({ storeDir, writeThrottleMs: 0 });
  assert.equal(Object.hasOwn(reopened.hostView(), 'spectatorCards'), false, 'an older room.json is all (no key)');
  fs.writeFileSync(file, JSON.stringify({ ...stored, spectatorCards: 'weird' }));
  const bad = createRoomManager({ storeDir, writeThrottleMs: 0 });
  assert.equal(code(() => bad.load()), 'ROOM_SCHEMA_INVALID', 'a room that names an unknown value fails closed');
});

// The wording runs from the page's own source: the statements are cut out of app.js / join.js and
// evaluated, so a changed line of the page changes what these read.
const pageSource = (file) => fs.readFileSync(path.join(ROOT, 'server/public', file), 'utf8');
const statement = (source, from, to) => {
  const start = source.indexOf(from), end = source.indexOf(to, start) + to.length;
  assert.ok(start >= 0 && end > start, `${from} ... ${to}`);
  return source.slice(start, end);
};

test('the banner names what the spectators are shown', () => {
  const code = statement(pageSource('app.js'), 'banner.textContent = ', "'관전 중 · 모든 카드 실시간 공개';");
  const banner = (view) => vm.runInNewContext(`let banner = {}; ${code}; banner.textContent`, { view });
  assert.equal(banner({ gameOver: true, spectatorCards: 'public' }), '게임이 종료되었습니다.');
  assert.equal(banner({ gameOver: true }), '게임이 종료되었습니다.');
  assert.equal(banner({ viewer: null, holeCardsByPlayerId: {} }), '관전 중 · 모든 카드 실시간 공개', 'the all banner is the text it was');
  assert.equal(banner({ viewer: null, holeCardsByPlayerId: {}, spectatorCards: 'public' }), '관전 중 · 공개된 카드만 표시');
  assert.equal(banner({ viewer: null, holeCardsByPlayerId: {}, spectatorCards: 'other' }), '관전 중 · 모든 카드 실시간 공개', 'the client reads only the closed value');
});

test('the join page names what the spectators are shown, as a player waits and as a spectator watches', () => {
  const code = statement(pageSource('join.js'), "const publicOnly = ", "publicOnly ? '공개된 카드만' : '모든 카드'}`;");
  const page = (state, watching) => {
    const nodes = {};
    const $ = (id) => (nodes[id] ??= {});
    vm.runInNewContext(code, { $, state, watching });
    return { role: nodes['member-role'].textContent, waiting: nodes['waiting-spectator-cards'].textContent };
  };
  assert.deepEqual(page({ room: { spectatorCount: 2 } }, true), { role: '관전 중 · 모든 카드 공개 · 관전자 2명', waiting: '관전자에게 보이는 카드: 모든 카드' });
  assert.deepEqual(page({ room: { spectatorCount: 2, spectatorCards: 'public' } }, true), { role: '관전 중 · 공개된 카드만 · 관전자 2명', waiting: '관전자에게 보이는 카드: 공개된 카드만' });
  assert.deepEqual(page({ room: { spectatorCards: 'public' } }, false), { role: '플레이어 · 관전자 0명', waiting: '관전자에게 보이는 카드: 공개된 카드만' });
});

test('a room binds and recovers only to a game that shows spectators what the room says', () => {
  const players = (guest) => [{ participantId: guest.participantId, playerId: 'h1' }];
  for (const [roomValue, gameValue, ok] of [['public', 'all', false], ['all', 'public', false], ['public', 'none', false], ['public', undefined, false], ['public', 'public', true], ['all', 'all', true], ['all', undefined, true]]) {
    const { room, raw } = roomManager();
    room.open({ hostName: '호스트', totalSeats: 4, actionTimeoutSec: 60, ...(roomValue === 'public' ? { spectatorCards: 'public' } : {}) });
    const guest = room.join({ code: room.load().joinCode, name: '민준', addr: '1' });
    room.lockForStart({ requestId: 'one' });
    assert.equal(code(() => room.bind('game-1', players(guest), { spectatorCards: gameValue })), ok ? 'ok' : 'ROOM_MISMATCH', `bind ${roomValue}/${gameValue}`);
    assert.equal(room.load().lock.boundGameId, ok ? 'game-1' : null, `bound ${roomValue}/${gameValue}`);
    // A crash between the lock and the command journal: recovery binds only a game of the same value.
    const recovered = room.recover({ current: { gameId: 'game-1' }, players: players(guest), unfinishedRow: null, gameTerminal: false, gameSpectatorCards: gameValue });
    assert.equal(recovered.status, ok ? 'locked' : 'error', `recover ${roomValue}/${gameValue}`);
    if (!ok) assert.equal(recovered.errorCode, 'ROOM_MISMATCH');
    assert.equal(raw().status, recovered.status);
  }
  // A solo room (nobody seated) has no roster to tell the games apart: only the value can.
  const { room } = roomManager();
  room.open({ hostName: '호스트', totalSeats: 4, actionTimeoutSec: 60, spectatorCards: 'public' });
  room.lockForStart({ requestId: 'solo' });
  const recovered = room.recover({ current: { gameId: 'earlier-solo-game' }, players: [], unfinishedRow: null, gameTerminal: false, gameSpectatorCards: 'all' });
  assert.equal(recovered.errorCode, 'ROOM_MISMATCH', 'a keyless solo game is never taken for the public room\'s game');
  assert.equal(recovered.lock.boundGameId ?? null, null);
});

test('the lobby form sends public only for exactly "public"', () => {
  for (const [value, sent] of [['public', 'public'], ['all', 'all'], ['PUBLIC', 'all'], ['', 'all'], [undefined, 'all'], [null, 'all'], ['none', 'all']]) {
    assert.equal(seatFormat.spectatorCardsChoice(value), sent, JSON.stringify(value));
  }
});

test('the lobby shows the room\'s value in the open room panel and for the live observers', () => {
  const source = pageSource('lobby.js');
  const panel = statement(source, '$("room-spectator-cards").textContent = ', '"모든 카드";');
  const live = statement(source, "$('live-spectator-cards').textContent = ", "'모든 카드'}`;");
  const select = statement(source, '$("spectator-cards").value = ', '"public" : "all";');
  const run = (code, room, snapshot) => { const nodes = {}; const $ = (id) => (nodes[id] ??= {}); vm.runInNewContext(code, { $, room, snapshot }); return nodes; };
  for (const [value, label] of [['public', '공개된 카드만'], [undefined, '모든 카드']]) {
    assert.equal(run(panel, { spectatorCards: value })['room-spectator-cards'].textContent, label);
    assert.equal(run(live, { spectatorCards: value })['live-spectator-cards'].textContent, `관전자에게 보이는 카드: ${label}`);
    assert.equal(run(select, null, { room: { spectatorCards: value } })['spectator-cards'].value, value === 'public' ? 'public' : 'all');
  }
  assert.equal(run(live, null)['live-spectator-cards'].textContent, '관전자에게 보이는 카드: 모든 카드', 'no room reads as the default');
});

test('the lobby never leaves an all room open when the host chose public cards (an older app service ignores the key)', async () => {
  const source = pageSource('lobby.js');
  const handler = statement(source, '$("room-open")?.addEventListener("click", async () => {', '\n});');
  const run = async ({ choice, answer }) => {
    const nodes = {};
    const $ = (id) => (nodes[id] ??= { dataset: {}, value: id === 'spectator-cards' ? choice : undefined });
    let click;
    const sent = [];
    const roomOp = async (op, extra) => { sent.push({ op, ...extra }); return op === 'open' ? answer : { status: 'closed' }; };
    const target = { addEventListener: (_, fn) => { click = fn; } };
    vm.runInNewContext(handler.replace('$("room-open")?', 'target'), { target, $: (id) => $(id), roomOp, spectatorCardsChoice: seatFormat.spectatorCardsChoice, Number });
    await click();
    return { sent, error: nodes.error?.textContent };
  };
  const honoured = await run({ choice: 'public', answer: { spectatorCards: 'public' } });
  assert.deepEqual(honoured.sent.map((row) => row.op), ['open']);
  assert.equal(honoured.sent[0].spectatorCards, 'public');
  assert.equal(honoured.error, undefined);
  const ignored = await run({ choice: 'public', answer: { status: 'open' } });
  assert.deepEqual(ignored.sent.map((row) => row.op), ['open', 'close'], 'the room that ignored the choice is closed');
  assert.match(ignored.error, /다시 시작/);
  const plain = await run({ choice: 'all', answer: { status: 'open' } });
  assert.deepEqual(plain.sent.map((row) => row.op), ['open'], 'an all room needs no confirmation');
  assert.equal(plain.sent[0].spectatorCards, 'all');
});
