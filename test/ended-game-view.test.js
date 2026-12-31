// #451: a game whose terminal view never reached ui-snapshot.json (its relay was gone when it
// ended) is opened again from the snapshot of a hand still in play. The app then gives every reader
// the terminal view the engine's own state makes, through the projection and the check a published
// view goes through, and writes nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createOwnedTempDir, registerOwnedServer } from './helpers/owned-fixtures.mjs';
import { startAppServer } from '../tools/app-server.js';
import { createRoomManager } from '../tools/room-manager.js';
import { applyAction, createGame, legalFor, startHand } from '../engine/hand.js';
import { newDeck } from '../engine/cards.js';
import { saveState } from '../engine/state.js';
import { spectatorView, viewFor } from '../engine/views.js';
import { gameEpochOf } from '../publish-contract.js';
import { createActionReceiptStore } from '../server/action-receipts.js';

const TIMEOUT = { timeout: process.platform === 'win32' ? 120_000 : 30_000 };
const GAME = '00000000-0000-4000-8000-000000000451';
const TOKEN = 'a'.repeat(64);
const EPOCH = gameEpochOf(TOKEN);
const plain = (value) => JSON.parse(JSON.stringify(value));

// The first button is fixed, so every state of one case belongs to the same game: the host has it in
// hand 1, p2 opens, and the host is the one to act on the raise.
function dealt() {
  const state = createGame({ aiCount: 2, participants: [{ playerId: 'h1', name: 'Guest', participantId: 'guest' }], hostName: 'Host',
    names: ['AI', 'BI'], seatOrder: ['user', 'h1', 'p1', 'p2'], startStack: 1000, levelEvery: 50, button: 3 });
  state.sessionToken = TOKEN;
  return state;
}
// p2 and the guest fold, so a finished hand has a bot's and a participant's cards its showdown did not turn over.
function playOut(state) {
  let next = state;
  while (!legalFor(next).handOver) {
    const { toAct, canCheck } = legalFor(next);
    next = applyAction(next, toAct, ['p2', 'h1'].includes(toAct) ? 'fold' : canCheck ? 'check' : 'call').state;
  }
  return next;
}
function raiseOnce(state) {
  const legal = legalFor(state);
  return applyAction(state, legal.toAct, 'raise', legal.minRaiseTo).state;
}
const abort = (state) => ({ ...structuredClone(state), gameOver: true, result: 'abort', phase: 'idle', hand: null });
const inHand1 = () => raiseOnce(startHand(dealt(), { deck: newDeck() }).state);
const afterHand1 = () => playOut(startHand(dealt(), { deck: newDeck() }).state);
const inHand2 = () => raiseOnce(startHand(afterHand1(), { deck: newDeck().reverse() }).state);

// [name, the state whose view was published last (null: none ever), the ended engine state]
const CASES = [
  ['before any hand', () => [null, abort(dealt())]],
  ['inside its first hand', () => { const live = inHand1(); return [live, abort(live)]; }],
  ['between hands, the last frame still in play', () => [startHand(dealt(), { deck: newDeck() }).state, abort(afterHand1())]],
  ['between hands, the last frame a finished hand on hold', () => { const live = afterHand1(); return [live, abort(live)]; }],
  ['inside its second hand', () => { const live = inHand2(); return [live, abort(live)]; }],
  ['by its last hand, not aborted', () => {
    const over = afterHand1();
    return [startHand(dealt(), { deck: newDeck() }).state, { ...structuredClone(over), gameOver: true, result: 'completed' }];
  }],
];

function writeSnapshot(dir, live, change = (raw) => raw) {
  const view = viewFor(live, 'user');
  // Only a finished hand's frame may carry a hold.
  const resultHold = view.handInProgress ? null
    : { handNo: view.handNo, startAt: '2026-12-01T00:00:00.000Z', until: '2026-12-01T00:00:04.000Z', runoutStepMs: 0, runoutStreets: 0 };
  fs.writeFileSync(path.join(dir, 'ui-snapshot.json'), JSON.stringify(change({
    revision: 7, publishId: 3, view, views: { user: view }, log: [{ seq: 1, text: 'blinds' }], coach: [], history: [],
    decision: { decisionId: 'd-1-preflop-1', toAct: 'user' }, hint: { decisionId: 'd-1-preflop-1' },
    turnDeadline: { decisionId: 'd-1-preflop-1', at: '2026-12-01T00:00:00.000Z' }, resultHold,
    levelClock: { levelMs: 120_000, remainingMs: 5_000, at: '2026-12-01T00:00:00.000Z', running: true, nextBlinds: [50, 100] },
    projectionAnchor: { gameEpoch: EPOCH, stateVersion: live.stateVersion, handNo: live.handNo, publishId: 3, revision: 7 },
  })));
}
function bytesOf(dir) {
  return Object.fromEntries(fs.readdirSync(dir).filter((name) => fs.statSync(path.join(dir, name)).isFile()).sort()
    .map((name) => [name, fs.readFileSync(path.join(dir, name), 'base64')]));
}
async function boot(t, live, engine, { state = engine.result === 'completed' ? 'completed' : 'ended', change, loop = { sessionToken: TOKEN } } = {}) {
  const gameEpoch = gameEpochOf(engine.sessionToken);
  const root = createOwnedTempDir('ended-game-view');
  const dir = path.join(root, 'session');
  fs.mkdirSync(dir);
  saveState(dir, structuredClone(engine)); // it numbers the state it is given
  if (live) writeSnapshot(dir, live, change);
  if (loop === 'fifo') assert.equal(spawnSync('mkfifo', [path.join(dir, 'loop-state.json')]).status, 0);
  else if (loop) fs.writeFileSync(path.join(dir, 'loop-state.json'), JSON.stringify(loop));
  // An action the relay took and never settled: a relay started on this folder would settle it.
  createActionReceiptStore(dir, EPOCH).accept({ decisionId: 'd-1-preflop-1', requestId: 'r-451', action: 'call' }, 'd-1-preflop-1');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'ui-action-receipt.json'), 'utf8')).phase, 'accepted');
  fs.writeFileSync(path.join(dir, 'events.jsonl'), '{"seq":1}\n');
  const room = createRoomManager({ storeDir: root });
  room.open({ totalSeats: 4 });
  const join = (name, addr) => room.join({ code: room.load().joinCode, name, addr });
  const guest = join('Guest', '1'), leaver = join('Leaver', '2');
  room.lockForStart({ requestId: 'start-451' });
  room.bind(GAME, [{ participantId: guest.participantId, playerId: 'h1' }]);
  const watcher = room.join({ code: room.load().joinCode, name: 'Watcher', addr: '3', game: { state: 'playing', gameId: GAME } });
  const manager = { room, session: null, current: { gameId: GAME, sessionDir: dir, selectionVersion: 1 },
    snapshot: () => ({ gameId: GAME, gameEpoch, state }) };
  const app = await startAppServer({ manager, token: 'host', storeDir: root, publicPort: 0 });
  registerOwnedServer(app.server, 'ended-game-view');
  t.after(() => app.close());
  const get = async (url, token) => {
    const response = await fetch(url, { headers: { authorization: `Bearer ${token}`, 'x-game-epoch': gameEpoch, connection: 'close' } });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) };
  };
  return { dir, room, guest, leaver, watcher,
    host: () => get(`${app.origin}/api/game/${GAME}/snapshot`, 'host'),
    as: (person) => get(`${app.publicOrigin}/api/p/game/${GAME}/snapshot`, person.participantToken) };
}
// A card as a word of its own: the key "toAct" is not the ace of clubs.
const shows = (text, card) => new RegExp(`(?<![A-Za-z0-9])${card}(?![A-Za-z0-9])`).test(text);
// Every hole card the seat must not be shown: the last finished hand's and the abandoned hand's.
function hiddenFrom(seat, live, engine) {
  const last = engine.lastHand;
  const known = new Set([...(last?.board ?? []), ...(last?.showdown?.reveals ?? []).flatMap((row) => row.cards), ...(last?.holes?.[seat] ?? [])]);
  const holes = [live?.hand?.holes, last?.holes].filter(Boolean)
    .flatMap((byPlayer) => Object.values(byPlayer).flat());
  return holes.filter((card) => !known.has(card));
}

for (const [name, build] of CASES) {
  test(`#451 a game ended ${name} shows its terminal view to every reader, and only that reader's cards`, TIMEOUT, async (t) => {
    const [live, engine] = build();
    const h = await boot(t, live, engine);
    const before = bytesOf(h.dir);
    const readers = [['user', await h.host()], ['h1', await h.as(h.guest)], [null, await h.as(h.watcher)]];
    for (const [seat, answer] of readers) {
      const label = seat ?? 'spectator';
      assert.equal(answer.status, 200, label);
      assert.equal(answer.body.code, undefined, label);
      assert.deepEqual(answer.body.view, plain(seat ? viewFor(engine, seat) : spectatorView(engine)), `${label}: the view a publication makes`);
      assert.deepEqual([answer.body.view.gameOver, answer.body.view.handInProgress, answer.body.view.viewer], [true, false, seat], label);
      assert.deepEqual([answer.body.turnDeadline, answer.body.resultHold, 'levelClock' in answer.body, answer.body.hint ?? null], [null, null, false, null], label);
      assert.equal('views' in answer.body || 'decision' in answer.body, false, `${label}: no other seat's view travels`);
      for (const card of hiddenFrom(seat, live, engine)) assert.equal(shows(answer.text, card), false, `${label} is not sent ${card}`);
      assert.deepEqual(answer.body.log, live ? [{ seq: 1, text: 'blinds' }] : [], `${label}: the log is as it was saved`);
    }
    if (live) {
      const { h1, user } = (live.hand ?? live.lastHand).holes;
      assert.ok(h1.every((card) => hiddenFrom('user', live, engine).includes(card)), 'the case has the participant\'s cards to hide');
      assert.ok(user.every((card) => shows(JSON.stringify(viewFor(live, 'user')), card)), 'and the search finds a card that is shown');
    }
    assert.deepEqual(bytesOf(h.dir), before, 'no file of the ended game changes');
  });
}

test('#451 a participant without the seat any more is sent nothing of the ended game', TIMEOUT, async (t) => {
  const live = inHand2(), engine = abort(live);
  const h = await boot(t, live, engine);
  const own = await h.as(h.guest);
  assert.equal(own.status, 200);
  const unseated = await h.as(h.leaver);
  assert.deepEqual([unseated.status, unseated.text], [409, '{"code":"NOT_SEATED"}']);
  h.room.release(GAME);
  h.room.remove(h.guest.participantId);
  const removed = await h.as(h.guest);
  assert.deepEqual([removed.status, removed.text], [401, '{"code":"UNAUTHORIZED"}']);
});

test('#451 an engine state that is not proven to be this game\'s shows nobody a card of it', TIMEOUT, async (t) => {
  const live = inHand1(), saved = plain(viewFor(live, 'user'));
  // Another game's ended state restored into this one's folder; the seats have the same ids, not the same people.
  const other = { ...abort(playOut(startHand(dealt(), { deck: newDeck().reverse() }).state)), sessionToken: 'another-game' };
  const cards = Object.values(other.lastHand.holes).flat();
  assert.ok(viewFor(other, 'h1').gameOver && cards.some((card) => shows(JSON.stringify(viewFor(other, 'h1')), card)), 'its view would show cards');
  for (const [label, last, engine, options] of [['another game\'s', live, other, {}], ['no record of the loop', live, abort(live), { loop: null }],
    // One nobody writes to must not hold the app's only thread.
    ...(process.platform === 'win32' ? [] : [['a FIFO for that record', null, abort(live), { loop: 'fifo' }]])]) {
    const h = await boot(t, last, engine, options);
    const answers = [await h.host(), await h.as(h.guest), await h.as(h.watcher)];
    assert.deepEqual(answers.map(({ status, body }) => [status, body.view]), [[200, last && saved], [200, null], [200, null]], label);
    if (engine === other) for (const card of cards) for (const { text } of answers) assert.equal(shows(text, card), false, `${label}: ${card}`);
  }
});

test('#451 the loop\'s record is looked at once, and the saved view is given when it is replaced meanwhile', TIMEOUT, async (t) => {
  const live = inHand1();
  const h = await boot(t, live, abort(live));
  const file = path.join(h.dir, 'loop-state.json'), open = fs.openSync;
  let opens = 0;
  const mock = t.mock.method(fs, 'openSync', (target, ...rest) => {
    const fd = open.call(fs, target, ...rest);
    if (target === file && (opens += 1) === 1) { // moved aside first: Windows cannot rename over an open file
      fs.renameSync(file, `${file}.aside`);
      fs.copyFileSync(`${file}.aside`, file);
    }
    return fd;
  });
  try { assert.deepEqual((await h.host()).body.view, plain(viewFor(live, 'user'))); } finally { mock.mock.restore(); }
  assert.equal(opens, 1);
  assert.equal((await h.host()).body.view.gameOver, true, 'the next request makes the terminal view');
});

test('#451 what is not that case is given as it was saved', TIMEOUT, async (t) => {
  const live = inHand1(), saved = plain(viewFor(live, 'user'));
  const unmatched = [
    ['the engine says the game goes on', live, {}],
    ['the engine state is not one a relay would load', { ...abort(live), handNo: -1 }, {}],
    // The check a published view passes: a pot winner carries a player and a share, nothing else.
    ['the view would not pass the publication check', (() => {
      const engine = abort(inHand2());
      engine.lastHand.pots[0].winners[0].cards = ['Ah', 'Kd'];
      return engine;
    })(), {}],
    ['the saved view is already terminal', abort(live), { change: (raw) => ({ ...raw, view: { ...raw.view, gameOver: true, level: 9 } }) }],
  ];
  for (const [label, engine, options] of unmatched) {
    const h = await boot(t, live, engine, options);
    const answer = await h.host();
    assert.equal(answer.status, 200, label);
    assert.deepEqual(answer.body.view, options.change ? { ...saved, gameOver: true, level: 9 } : saved, label);
    assert.ok(answer.body.turnDeadline, label);
  }
});
