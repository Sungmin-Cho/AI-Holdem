// Issue 406 (part B): who is told what about a tournament's prizes. Placements and prizes are
// public facts in the summary both audiences read; ICM equities are on host routes only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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
// With `hostOut` the all-in comes first and the AI stays out of it: the host is out, and the
// other two play the next hand.
function playedGame(stacks = { user: 500, h1: 300, p1: 200 }, { hostOut = false } = {}) {
  const state = createGame({ aiCount: 1, participants: [{ playerId: 'h1', participantId: 'part-1', name: 'Guest' }], seatOrder: ['user', 'h1', 'p1'], startStack: 1000, levelEvery: 50,
    payouts: 'sng-50-30-20', ante: { format: 'bb', bbPercent: 100 } });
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
  const folds = (legal) => [legal.canCheck ? 'check' : 'fold'];
  const shoves = (legal) => (legal.canRaise ? ['raise', legal.maxRaiseTo] : [legal.canCheck ? 'check' : 'call']);
  const first = hostOut ? state : run(state, folds);
  // Cards go round from the small blind: give the guest's two turns the aces.
  const opened = startHand(first).state;
  const order = Object.keys(opened.hand.startStacks);
  const pairs = { user: ['Ks', 'Kd'], h1: ['As', 'Ah'], p1: ['7h', '2c'] };
  const deck = deckWith([...order.map((id) => pairs[id][0]), ...order.map((id) => pairs[id][1]), '3d', '8s', '9c', 'Jd', '4h']);
  if (hostOut) return { state: run(run(first, (legal) => (legal.toAct === 'p1' ? folds(legal) : shoves(legal)), deck), folds), hands };
  return { state: run(first, shoves, deck), hands };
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
    return { handNo: hand.handNo, start: start.user, end: end.user, startStacks: hand.startStacks, endStacks: hand.endStacks };
  }));
  assert.equal(report.equity.length, 2);
  assert.ok(report.equity.every((row) => row.start > 0));
  // The host is out in the first hand and the guest plays on: a hand without the host has no
  // host equity.
  const out = playedGame({ user: 200, h1: 500, p1: 300 }, { hostOut: true });
  assert.deepEqual([out.state.seats.find((seat) => seat.playerId === 'user').out, out.hands.length, out.state.gameOver], [true, 2, false]);
  const rest = readReport(store(out.state, out.hands));
  assert.deepEqual([rest.hands, rest.equity], [2, [{ handNo: 1, start: handEquities(payouts, out.hands[0]).start.user, end: 2000, startStacks: out.hands[0].startStacks, endStacks: out.hands[0].endStacks }]]);
  // No placements, no equity: cash games and older tournaments keep their report.
  const old = structuredClone(state);
  delete old.placements;
  assert.equal(Object.hasOwn(readReport(store(old, hands)), 'equity'), false);
});

test('A4: a hand\'s equity is read from the record its replay is made from, for every hand whose replay is kept', () => {
  const { state, hands } = playedGame();
  const payouts = payoutsOf(state.config);
  const rowOf = (hand) => { const { start, end } = handEquities(payouts, hand); return { handNo: hand.handNo, start: start.user, end: end.user, startStacks: hand.startStacks, endStacks: hand.endStacks }; };
  // The state's last hand is the one the table replays; another file under its name is not read.
  const restored = structuredClone(hands[0]);
  restored.handNo = 2;
  assert.notDeepEqual(rowOf(restored), rowOf(hands[1]));
  assert.deepEqual(readReport(store(state, [hands[0], restored])).equity, hands.map(rowOf));
  // Without its file it is read from the state. A file that holds another hand's record is
  // neither hand's.
  assert.deepEqual(readReport(store(state, [hands[0]])).equity, hands.map(rowOf));
  const root = store(state, hands);
  fs.writeFileSync(path.join(root, 'hands', 'hand-0001.json'), JSON.stringify({ ...hands[0], handNo: 3 }));
  assert.deepEqual(readReport(root).equity, [rowOf(hands[1])]);
  // A record without a dealt seat's stack after the hand has no equity.
  const torn = structuredClone(hands[0]);
  delete torn.endStacks.user;
  assert.deepEqual(readReport(store(state, [torn, hands[1]])).equity, [rowOf(hands[1])]);
  // Nor has a record under other rules than the game's (here without its ante).
  const { antes, rulesVersion, ...foreign } = hands[0];
  assert.deepEqual([antes.length, rulesVersion], [1, 3]);
  assert.deepEqual(readReport(store(state, [foreign, hands[1]])).equity, [rowOf(hands[1])]);
  // The table keeps the newest 200 replays, however many hands were played.
  assert.match(fs.readFileSync(new URL('../server/server.js', import.meta.url), 'utf8'), /^const HAND_REPLAY_KEEP = 200;$/m);
  const numbered = (handNo, hand = hands[0]) => ({ ...hand, handNo });
  const long = { ...state, handNo: 1200, lastHand: numbered(1200, hands[1]) };
  assert.deepEqual(readReport(store(long, [1, 1000, 1001, 1199].map((handNo) => numbered(handNo)))).equity.map((row) => row.handNo), [1001, 1199, 1200]);
});

// In a child with a deadline: what it guards against is a loop that never ends.
test('A5: a completed-hand count past the safe integers is answered, without equities', () => {
  const { state, hands } = playedGame();
  const root = store({ ...state, lastHand: { ...state.lastHand, handNo: 2 ** 53 } }, hands);
  const script = `import { readReport } from ${JSON.stringify(new URL('../tools/host-insights.js', import.meta.url).href)};
    const { hands, equity } = readReport(${JSON.stringify(root)});
    console.log(JSON.stringify({ hands, equity }));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL' });
  assert.equal(child.signal, null, 'answered within its time');
  assert.deepEqual(JSON.parse(child.stdout), { hands: 2, equity: [] });
});

test('A6: the process report falls back to the state\'s last hand only for a file that cannot be read, as before', () => {
  const { state, hands } = playedGame();
  const old = structuredClone(state);
  delete old.placements;
  for (const game of [old, state]) {
    const counts = (text) => {
      const root = store(game, hands);
      const file = path.join(root, 'hands', 'hand-0002.json');
      if (text === null) fs.unlinkSync(file); else fs.writeFileSync(file, text);
      const report = readReport(root);
      return [report.hands, report.unreadable];
    };
    assert.deepEqual([counts(null), counts('{'), counts('null'), counts('{}')], [[2, 0], [2, 0], [1, 1], [1, 1]]);
  }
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
    assert.deepEqual(JSON.parse(text).game.final.stacks.map((row) => [row.playerId, row.rank, row.rankTo, row.prize]),
      [['h1', null, null, null], ['user', null, null, null], ['p1', 3, 3, 2000]]);
  }
  assert.equal(/equity|chipShare/.test(guestSummary), false);
  // Places shared by two who went out together, and places that do not add up: ranked by the
  // chips as on the host's screen. A game that records no places is sent as before.
  const finalRows = async (change) => {
    const next = structuredClone(state);
    change(next);
    fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify(next));
    const body = await (await fetch(`${app.publicOrigin}/api/p/state`, { headers: as(guest) })).json();
    return body.game.final.stacks.map(({ playerId, rank, rankTo, prize }) => [playerId, rank, rankTo, prize]);
  };
  const tie = (next) => {
    for (const seat of next.seats) Object.assign(seat, seat.playerId === 'h1' ? { stack: 1000 } : { stack: 0, out: true });
    next.placements = [['h1', 1, 1], ['user', 2, 3], ['p1', 2, 3]].map(([playerId, place, placeTo]) => ({ ...next.placements[0], playerId, place, placeTo }));
  };
  assert.deepEqual(await finalRows(tie), [['h1', 1, 1, 5000], ['p1', 2, 3, 2500], ['user', 2, 3, 2500]]);
  const [first, second] = [...state.seats].sort((a, b) => b.stack - a.stack).map((seat) => seat.playerId);
  fs.writeFileSync(path.join(root, 'hands', 'hand-0001.json'), '{');
  assert.deepEqual(await finalRows((next) => { next.placements = []; }), [[first, 1, undefined, undefined], [second, 2, undefined, undefined], ['p1', 3, undefined, undefined]]);
  assert.deepEqual(await finalRows((next) => { delete next.placements; }), state.seats.map((seat) => [seat.playerId, undefined, undefined, undefined]));
  fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify(state));
  for (const kind of ['hud', 'report']) {
    assert.notEqual((await fetch(`${app.publicOrigin}/api/p/game/${gameId}/${kind}`, { headers: as(guest) })).status, 200);
    assert.notEqual((await fetch(`${app.publicOrigin}/api/game/${gameId}/${kind}`, { headers: as(guest) })).status, 200);
  }
});
