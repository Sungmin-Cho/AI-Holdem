// Issue 406 (part B): who is told what about a tournament's prizes. Placements and prizes are
// public facts in the summary both audiences read; ICM equities are on host routes only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { startAppServer } from '../tools/app-server.js';
import { createRoomManager } from '../tools/room-manager.js';
import { createSessionSummaryCache } from '../tools/session-summary.js';
import { readReport } from '../tools/host-insights.js';
import { handEquities } from '../shared/tournament-equity.js';
import { payoutsOf } from '../shared/payouts.js';
import { applyAction, createGame, legalFor, startHand } from '../engine/hand.js';

const gameId = '00000000-0000-4000-8000-000000000406';
const epoch = 'ef'.repeat(32);
const FULL_DECK = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'].flatMap((rank) => ['c', 'd', 'h', 's'].map((suit) => rank + suit));
const deckWith = (front) => [...front, ...FULL_DECK.filter((card) => !front.includes(card))];

// Host, a guest (h1) and an AI (p1) with 500, 300 and 200 chips for 50/30/20. In hand 1 the
// two behind the button fold to the big blind; in hand 2 everyone is all in and the guest wins.
function playedGame() {
  const state = createGame({ aiCount: 1, participants: [{ playerId: 'h1', participantId: 'part-1', name: 'Guest' }], seatOrder: ['user', 'h1', 'p1'], startStack: 1000, levelEvery: 50,
    payouts: 'sng-50-30-20', ante: { format: 'bb', bbPercent: 100 } });
  const stacks = { user: 500, h1: 300, p1: 200 };
  for (const seat of state.seats) seat.stack = stacks[seat.playerId];
  const hands = [];
  const run = (current, choose, deck) => {
    let next = startHand(current, deck ? { deck } : {}).state;
    while (!legalFor(next).handOver) {
      const legal = legalFor(next);
      const [action, amount] = choose(legal);
      next = applyAction(next, legal.toAct, action, amount).state;
    }
    hands.push(next.lastHand);
    return next;
  };
  const first = run(state, (legal) => [legal.canCheck ? 'check' : 'fold']);
  // Cards go round from the small blind: give the guest's two turns the aces.
  const opened = startHand(first).state;
  const order = Object.keys(opened.hand.startStacks);
  const pairs = { user: ['Ks', 'Kd'], h1: ['As', 'Ah'], p1: ['7h', '2c'] };
  const deck = deckWith([...order.map((id) => pairs[id][0]), ...order.map((id) => pairs[id][1]), '3d', '8s', '9c', 'Jd', '4h']);
  const last = run(first, (legal) => (legal.canRaise ? ['raise', legal.maxRaiseTo] : [legal.canCheck ? 'check' : 'call']), deck);
  return { state: last, hands };
}
function store(state, hands) {
  const root = createOwnedTempDir('tournament-equity');
  fs.mkdirSync(path.join(root, 'hands'));
  fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify(state));
  hands.forEach((hand) => fs.writeFileSync(path.join(root, 'hands', `hand-${String(hand.handNo).padStart(4, '0')}.json`), JSON.stringify(hand)));
  return root;
}

test('A1: the summary names the payouts and every place taken, and follows the state\'s own rows', async () => {
  const { state, hands } = playedGame();
  const root = store(state, hands);
  const cache = createSessionSummaryCache();
  const summary = await cache.get({ gameId, sessionDir: root, state });
  assert.equal(summary.complete, true);
  assert.deepEqual(Object.keys(summary), ['schemaVersion', 'mode', 'handCount', 'startStack', 'complete', 'players', 'hands', 'tournament']);
  assert.deepEqual(summary.tournament, {
    payouts: { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] }, ranking: 'recorded',
    placements: [{ playerId: 'p1', place: 3, placeTo: 3, prize: 2000 }],
  });
  assert.equal(JSON.stringify(summary).includes('equity'), false);
  // A finished summary holds only for the state whose places it gives.
  assert.equal(cache.peek(gameId, state), summary);
  const other = structuredClone(state);
  other.placements[0].place = 2;
  assert.equal(cache.peek(gameId, other), null);
  // An archive that cannot be read loses the totals, not the places.
  fs.writeFileSync(path.join(root, 'hands', 'hand-0001.json'), '{');
  const partial = await cache.get({ gameId, sessionDir: root, state });
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.tournament, summary.tournament);
  // A game from before placements keeps its summary as it was.
  const old = structuredClone(state);
  delete old.placements;
  assert.deepEqual(Object.keys(await cache.get({ gameId, sessionDir: root, state: old })), ['schemaVersion', 'mode', 'handCount', 'startStack', 'complete', 'players', 'hands']);
});

test('A2: the host report gives the host\'s equity before and after each completed hand it was dealt in', () => {
  const { state, hands } = playedGame();
  const payouts = payoutsOf(state.config);
  const report = readReport(store(state, hands));
  assert.deepEqual(report.equity, hands.map((hand) => {
    const { start, end } = handEquities(payouts, hand);
    return { handNo: hand.handNo, start: start.user, end: end.user };
  }));
  assert.equal(report.equity.length, 2);
  assert.ok(report.equity.every((row) => row.start > 0));
  // The host busts first and the others play on (an engine game ends there; a record is read
  // the same): a hand without the host has no host equity.
  const without = structuredClone(hands);
  for (const key of ['startStacks', 'endStacks']) delete without[1][key].user;
  const rest = readReport(store(state, without));
  assert.deepEqual(rest.equity.map((row) => row.handNo), [1]);
  // No placements, no equity: cash games and older tournaments keep their report.
  const old = structuredClone(state);
  delete old.placements;
  assert.equal(Object.hasOwn(readReport(store(old, hands)), 'equity'), false);
});

test('A3: equities reach host routes only; both audiences read the same summary; the participant\'s final ranks by the places taken', async (t) => {
  const { state, hands } = playedGame();
  const root = store(state, hands);
  const room = createRoomManager({ storeDir: root });
  room.open({ totalSeats: 3 });
  const guest = room.join({ code: room.load().joinCode, name: 'Guest', addr: '1' });
  room.lockForStart({ requestId: 'start-1' });
  room.bind(gameId, [{ participantId: guest.participantId, playerId: 'h1' }]);
  const watcher = room.join({ code: room.load().joinCode, name: 'Watcher', addr: '2', game: { state: 'playing', gameId } });
  const manager = { room, current: { gameId, sessionDir: root }, snapshot: () => ({ gameId, gameEpoch: epoch, state: 'ended' }) };
  const app = await startAppServer({ manager, token: 'host', storeDir: root, publicPort: 0 });
  t.after(() => app.close());
  const host = { authorization: 'Bearer host', 'x-game-epoch': epoch };
  const as = (member) => ({ authorization: `Bearer ${member.participantToken}`, 'x-game-epoch': epoch });

  const hud = await (await fetch(`${app.origin}/api/game/${gameId}/hud`, { headers: host })).json();
  assert.deepEqual(hud.tournament.seats.map((row) => row.playerId), ['user', 'h1']);
  assert.ok(hud.tournament.seats.every((row) => row.equity > 3000));
  const hostSummary = await (await fetch(`${app.origin}/api/game/${gameId}/summary`, { headers: host })).text();
  const guestSummary = await (await fetch(`${app.publicOrigin}/api/p/game/${gameId}/summary`, { headers: as(guest) })).text();
  assert.equal(guestSummary, hostSummary);
  assert.equal(JSON.parse(guestSummary).tournament.placements[0].playerId, 'p1');

  for (const member of [guest, watcher]) {
    const text = await (await fetch(`${app.publicOrigin}/api/p/state`, { headers: as(member) })).text();
    assert.equal(/equity|chipShare/.test(text), false);
    // Two are left without a place; the third place is the busted seat's.
    assert.deepEqual(JSON.parse(text).game.final.stacks.map((row) => [row.playerId, row.rank, row.rankTo]),
      [['h1', null, null], ['user', null, null], ['p1', 3, 3]]);
  }
  assert.equal(/equity|chipShare/.test(guestSummary), false);
  for (const kind of ['hud', 'report']) {
    assert.notEqual((await fetch(`${app.publicOrigin}/api/p/game/${gameId}/${kind}`, { headers: as(guest) })).status, 200);
    assert.notEqual((await fetch(`${app.publicOrigin}/api/game/${gameId}/${kind}`, { headers: as(guest) })).status, 200);
  }
});
