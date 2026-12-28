// An opponent seat's observed tendencies in the lab service (#487 PR-C design 4.7): what is read (each game once, the replay
// DTOs of its completed hands and one hand's roster, within one budget), what is refused (the host's seat, a game whose
// loop may be running — before the reading, after it and inside the gate — a reading past the budget), and what the
// response says (counts and display names only: the same bytes whatever else the games hold).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createLabService, ROSTER_READ_BYTES } from '../tools/lab-service.js';
import { labGate } from '../tools/drill-cli.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { observeTendency, tendencyView } from '../training/exploit/observed.js';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const GAME_A = '11111111-1111-4111-8111-aaaaaaaaaaaa';
const GAME_B = '22222222-2222-4222-8222-bbbbbbbbbbbb';
const READ = 10_000;
const reasonOf = async (promise) => { try { await promise; return null; } catch (error) { return [error.code, error.reason ?? null]; } };
const coded = (code) => Object.assign(new Error(code), { code });
const row = (playerId, action, street, extra = {}) => ({ playerId, action, street, ...extra });
const STACKS = { user: 1000, p1: 1000, p2: 1000 };
const PRE = [row('user', 'raise', 'preflop', { amount: 30 }), row('p1', 'call', 'preflop', { amount: 30 }), row('p2', 'fold', 'preflop')];
/** A replay as the library projects it; `told` adds what a reveal shows (cards, showdown, words). */
function replay(handNo, actions, told) {
  return { schemaVersion: 1, handNo, startStacks: { ...STACKS }, actions: actions.map((one) => ({ ...one, ...(told ? { reason: 'a model\'s words', note: 'n', reasonKind: 'model' } : {}) })),
    ...(told ? { reveal: 'all', holes: { user: ['As', 'Ad'], p1: ['Kh', 'Kc'], p2: ['Qh', 'Qc'] }, showdown: { reveals: [{ playerId: 'p1', cards: ['Kh', 'Kc'] }], mucks: [] } } : {}) };
}
const HANDS = [
  [...PRE, row('p1', 'check', 'flop'), row('user', 'raise', 'flop', { amount: 40 }), row('p1', 'call', 'flop', { amount: 40 }), row('p1', 'raise', 'turn', { amount: 60 }), row('user', 'fold', 'turn')],
  [...PRE, row('p1', 'raise', 'flop', { amount: 20 }), row('user', 'call', 'flop', { amount: 20 }), row('p1', 'check', 'turn'), row('user', 'check', 'turn')],
];
const SEATS = [{ playerId: 'user', name: '나', kind: 'human' }, { playerId: 'p1', name: 'Ari', kind: 'ai' }, { playerId: 'p2', name: 'Bo', kind: 'ai' }];
// What a reader may look at, and nothing else (an access-detecting proxy): of a game read, its hands; of a hand, its replay.
// (`then` is looked at by an await of a promise the object resolves: it is answered with nothing, as the object has none.)
const only = (object, keys, where) => new Proxy(object, {
  get(target, key) {
    if (key === 'then' && !Object.hasOwn(target, 'then')) return undefined;
    if (typeof key === 'string' && !keys.includes(key)) throw new Error(`${where}.${key} was read`);
    return Reflect.get(target, key);
  },
});
// A replay a reader may read only the seats dealt in, the actions and the hand's number of; of an action, who, what, when and
// whether it was forced (cards, the showdown, the words of a decision and who a seat is are not read: design 4.7).
const guarded = (one) => only({ ...one, actions: one.actions.map((row) => only(row, ['playerId', 'action', 'street', 'forced'], 'action')) }, ['startStacks', 'actions', 'handNo'], 'replay');
/** A replay library of `games` ({ gameId: { hands: [actions], told, unreadable } }), the reads it saw, and its budget's limit. */
function library(games, { limit = 128 * 1024 * 1024, onRead = () => {} } = {}) {
  const reads = [];
  return {
    reads,
    reportReadBytes: limit,
    async readReportGame(gameId, { budget }) {
      reads.push(['report', gameId]);
      const game = games[gameId];
      if (!game) throw coded('REPLAY_NOT_FOUND');
      if (budget.used + READ > budget.limit) throw coded('REPLAY_LIMIT_EXCEEDED');
      budget.used += READ;
      onRead(gameId);
      const hands = game.hands.map((actions, k) => only({ replay: guarded(replay(k + 1, actions, game.told)), decisions: [{ secret: 1 }], biased: false }, ['replay'], 'hand'));
      return only({ identity: 'x', meta: { seats: 3, policy: 'secret', opponent: 'secret' }, hands, unreadable: game.unreadable ?? 0, final: true }, ['hands', 'unreadable'], 'game');
    },
    // (`list`: the hands as the library lists them, available or not; `completed`: how many the game completed.)
    async listHands(gameId, { offset, limit = 100 }) {
      reads.push(['list', gameId, offset]);
      const game = games[gameId];
      if (!game) throw coded('REPLAY_NOT_FOUND');
      const list = game.list ?? game.hands.map((_, k) => ({ handNo: k + 1, available: true }));
      return { game: { completedHandCount: game.completed ?? game.hands.length }, hands: list.slice(offset, offset + limit), nextOffset: offset + limit < list.length ? offset + limit : null };
    },
    async readHand(gameId, handNo) {
      reads.push(['hand', gameId, handNo]);
      if (!games[gameId]) throw coded('REPLAY_NOT_FOUND');
      if (games[gameId].rosterTooLarge) throw coded('REPLAY_LIMIT_EXCEEDED');
      return { game: only({ seats: SEATS.map((seat) => only({ ...seat }, ['playerId', 'name'], 'seat')), persona: 'secret' }, ['seats'], 'roster'), handNo,
        replay: replay(handNo, games[gameId].hands[handNo - 1] ?? [], games[gameId].told) };
    },
  };
}
function lab(t, lib, options = {}) {
  const store = createOwnedTempDir('lab-tendency-service');
  const service = createLabService({ storeDir: store, readHand: (...args) => lib.readHand(...args), replays: async () => lib, playing: () => false, current: () => null, ...options });
  t.after(() => service.dispose());
  return { store, service };
}
const sender = () => { const told = []; const send = (payload) => { told.push(payload); }; send.refuse = (error) => { told.push({ refused: error.code, reason: error.reason ?? null }); }; send.told = told; return send; };

test('the seats picked are counted from their games\' public actions, and the answer says counts and display names only', async (t) => {
  const lib = library({ [GAME_A]: { hands: HANDS }, [GAME_B]: { hands: [HANDS[1]] } });
  const { service } = lab(t, lib);
  const send = sender();
  const answer = await service.tendency({ seats: [{ gameId: GAME_A, playerId: 'p1' }, { gameId: GAME_B, playerId: 'p1' }] }, send);
  assert.deepEqual(Object.keys(answer).sort(), ['games', 'hands', 'rule', 'seats', 'skipped', 'streets']);
  // The same display name in two games is two seats: both are said, in the order asked, and nothing joins them.
  assert.deepEqual(answer.seats, [{ name: 'Ari' }, { name: 'Ari' }]);
  assert.equal(answer.games, 2);
  const counts = observeTendency([...HANDS, HANDS[1]].map((actions, k) => replay(k + 1, actions)), 'p1');
  assert.deepEqual({ ...answer, seats: undefined, games: undefined }, { ...tendencyView(counts), seats: undefined, games: undefined });
  assert.deepEqual(send.told, [answer]);
  // Each game read once, and one hand of it for its roster.
  assert.deepEqual(lib.reads, [['report', GAME_A], ['hand', GAME_A, 1], ['report', GAME_B], ['hand', GAME_B, 1]]);
});

test('what a reveal shows — cards, the showdown, the words of a decision, who a seat is — changes no byte of the answer', async (t) => {
  const seats = [{ gameId: GAME_A, playerId: 'p1' }];
  const bare = await lab(t, library({ [GAME_A]: { hands: HANDS, told: false } })).service.tendency({ seats }, sender());
  const told = await lab(t, library({ [GAME_A]: { hands: HANDS, told: true } })).service.tendency({ seats }, sender());
  assert.equal(JSON.stringify(told), JSON.stringify(bare));
  assert.equal(bare.hands, 2);
});

test('a hand is counted once whatever seats of its game are chosen; one the library could not read is one skipped', async (t) => {
  const lib = library({ [GAME_A]: { hands: HANDS, unreadable: 1 } });
  const { service } = lab(t, lib);
  const answer = await service.tendency({ seats: [{ gameId: GAME_A, playerId: 'p1' }, { gameId: GAME_A, playerId: 'p2' }] }, sender());
  // Two hands both seats were dealt in (p2 folded before the flop: a hand of no sample), and the one not read.
  assert.deepEqual([answer.hands, answer.skipped, answer.games], [2, 1, 1]);
  assert.deepEqual(answer.seats, [{ name: 'Ari' }, { name: 'Bo' }]);
  // The samples are p1's alone, pooled: as many as one seat's.
  const one = await lab(t, library({ [GAME_A]: { hands: HANDS } })).service.tendency({ seats: [{ gameId: GAME_A, playerId: 'p1' }] }, sender());
  assert.deepEqual(answer.streets, one.streets);
  assert.deepEqual(lib.reads, [['report', GAME_A], ['hand', GAME_A, 1]], 'the game is read once for its two seats');
});

test('the host\'s own seat, a seat the game does not have and a request of another form are refused inside the gate', async (t) => {
  const lib = library({ [GAME_A]: { hands: HANDS } });
  const { service } = lab(t, lib);
  const ask = async (seats) => { const send = sender(); const got = await reasonOf(service.tendency({ seats }, send)); return [got, send.told]; };
  const one = (playerId, gameId = GAME_A) => ({ gameId, playerId });
  assert.deepEqual(await ask([one('user')]), [['LAB_SPEC_INVALID', 'tendency-seat'], [{ refused: 'LAB_SPEC_INVALID', reason: 'tendency-seat' }]]);
  assert.deepEqual((await ask([one('p9')]))[0], ['LAB_SPEC_INVALID', 'tendency-seat']);
  for (const [what, seats] of [['none', []], ['the same twice', [one('p1'), one('p1')]], ['not a game id', [one('p1', 'game-1')]], ['a field of its own', [{ ...one('p1'), name: 'x' }]],
    ['too many', Array.from({ length: 21 }, (_, k) => one(`p${k}`))], ['not a list', 'p1']]) {
    assert.deepEqual((await ask(seats))[0], ['LAB_SPEC_INVALID', 'tendency'], what);
  }
});

test('a game whose loop may be running is refused before it is read, after it is read, and inside the gate', async (t) => {
  const seats = [{ gameId: GAME_A, playerId: 'p1' }];
  // Before: the loop lock is there and the current game is it, or cannot be told.
  for (const [what, current] of [['it is current', () => ({ gameId: GAME_A })], ['no current game', () => null], ['an unreadable selector', () => { throw coded('CURRENT_SELECTOR_INVALID'); }]]) {
    const lib = library({ [GAME_A]: { hands: HANDS } });
    const { service } = lab(t, lib, { playing: () => true, current });
    const send = sender();
    assert.deepEqual(await reasonOf(service.tendency({ seats }, send)), ['LAB_SPEC_INVALID', 'tendency-running'], what);
    assert.deepEqual(lib.reads, [], `${what}: nothing read`);
    assert.deepEqual(send.told, [{ refused: 'LAB_SPEC_INVALID', reason: 'tendency-running' }], what);
  }
  // Another game is current: this one is not running.
  {
    const lib = library({ [GAME_A]: { hands: HANDS } });
    const { service } = lab(t, lib, { playing: () => true, current: () => ({ gameId: GAME_B }) });
    assert.equal((await service.tendency({ seats }, sender())).hands, 2);
  }
  // After the reading, and in the gate: the n-th look at the store's loop lock finds it.
  for (const [what, from] of [['after the reading', 2], ['inside the gate', 3]]) {
    let looks = 0;
    const lib = library({ [GAME_A]: { hands: HANDS } });
    const { service } = lab(t, lib, { playing: () => { looks += 1; return looks >= from; }, current: () => ({ gameId: GAME_A }) });
    const send = sender();
    assert.deepEqual(await reasonOf(service.tendency({ seats }, send)), ['LAB_SPEC_INVALID', 'tendency-running'], what);
    assert.deepEqual(send.told, [{ refused: 'LAB_SPEC_INVALID', reason: 'tendency-running' }], what);
    assert.ok(looks >= from, `${what}: looked ${looks} times`);
  }
});

test('of the games asked for, one that may run is found wherever it stands among them, before the reading and in the gate (c1)', async (t) => {
  const seats = [{ gameId: GAME_A, playerId: 'p1' }, { gameId: GAME_B, playerId: 'p1' }];
  const games = () => library({ [GAME_A]: { hands: HANDS }, [GAME_B]: { hands: [HANDS[1]] } });
  // B, asked for second, is the current game while the loop lock is there: refused before anything is read.
  {
    const lib = games();
    const { service } = lab(t, lib, { playing: () => true, current: () => ({ gameId: GAME_B }) });
    const send = sender();
    assert.deepEqual(await reasonOf(service.tendency({ seats }, send)), ['LAB_SPEC_INVALID', 'tendency-running']);
    assert.deepEqual([lib.reads, send.told], [[], [{ refused: 'LAB_SPEC_INVALID', reason: 'tendency-running' }]]);
  }
  // Another game is current until the answer is at the gate, and B is then: refused there, nothing counted said.
  {
    const lib = games();
    let now = { gameId: '33333333-3333-4333-8333-cccccccccccc' };
    const gate = (dir, hooks) => { now = { gameId: GAME_B }; return labGate(dir, hooks); };
    const { service } = lab(t, lib, { playing: () => true, current: () => now, gate });
    const send = sender();
    assert.deepEqual(await reasonOf(service.tendency({ seats }, send)), ['LAB_SPEC_INVALID', 'tendency-running']);
    assert.deepEqual(send.told, [{ refused: 'LAB_SPEC_INVALID', reason: 'tendency-running' }]);
    assert.equal(lib.reads.filter((read) => read[0] === 'report').length, 2, 'both were read');
  }
});

test('all a request reads stays within one budget: each game\'s roster is held from it before anything is read', async (t) => {
  const seats = [{ gameId: GAME_A, playerId: 'p1' }, { gameId: GAME_B, playerId: 'p1' }];
  const games = { [GAME_A]: { hands: HANDS }, [GAME_B]: { hands: HANDS } };
  // Two rosters and two readings: a byte short is refused with nothing read; exactly enough reads both.
  {
    const lib = library(games, { limit: 2 * ROSTER_READ_BYTES + 2 * READ - 1 });
    const send = sender();
    assert.deepEqual(await reasonOf(lab(t, lib).service.tendency({ seats }, send)), ['LAB_TOO_LARGE', 'tendency-size']);
    assert.deepEqual(lib.reads, [['report', GAME_A], ['hand', GAME_A, 1], ['report', GAME_B]]);
    assert.deepEqual(send.told, [{ refused: 'LAB_TOO_LARGE', reason: 'tendency-size' }]);
  }
  {
    const lib = library(games, { limit: 2 * ROSTER_READ_BYTES + 2 * READ });
    assert.equal((await lab(t, lib).service.tendency({ seats }, sender())).games, 2);
  }
  // Rosters alone past the budget: refused before any read.
  {
    const lib = library(games, { limit: 2 * ROSTER_READ_BYTES - 1 });
    assert.deepEqual(await reasonOf(lab(t, lib).service.tendency({ seats }, sender())), ['LAB_TOO_LARGE', 'tendency-size']);
    assert.deepEqual(lib.reads, []);
  }
  assert.equal(ROSTER_READ_BYTES, 2 * 1024 * 1024 + 256 * 1024, 'the replay library\'s state and hand bounds');
});

test('while a measurement run is open nothing is said of played games, and nothing is written', async (t) => {
  const lib = library({ [GAME_A]: { hands: HANDS } });
  const { store, service } = lab(t, lib);
  fs.mkdirSync(path.join(store, '.training'), { recursive: true });
  fs.writeFileSync(path.join(store, '.training', 'drill-session.json'), JSON.stringify({ sessionId: '11111111-1111-4111-8111-111111111111', mode: 'assessment',
    queue: [{ questionId: 'q1' }, { questionId: 'q2' }], index: 1, answers: [{ questionId: 'q1', action: 'fold' }], pending: null }));
  const before = fs.readdirSync(path.join(store, '.training')).sort();
  for (const asked of [(send) => service.tendency({ seats: [{ gameId: GAME_A, playerId: 'p1' }] }, send), (send) => service.tendencySeats({ gameId: GAME_A }, send)]) {
    const send = sender();
    assert.deepEqual(await reasonOf(asked(send)), ['GRID_LOCKED', null]);
    assert.deepEqual(send.told.filter((one) => !one.refused), [], 'no content');
  }
  assert.deepEqual(fs.readdirSync(path.join(store, '.training')).sort(), before);
});

test('a game\'s seats to pick are its replay\'s names, the host\'s left out, with how many hands are done and whether it may run', async (t) => {
  const lib = library({ [GAME_A]: { hands: HANDS } });
  let running = false;
  const { service } = lab(t, lib, { playing: () => running, current: () => ({ gameId: GAME_A }) });
  const send = sender();
  const seats = await service.tendencySeats({ gameId: GAME_A }, send);
  assert.deepEqual(seats, { gameId: GAME_A, seats: [{ playerId: 'p1', name: 'Ari' }, { playerId: 'p2', name: 'Bo' }], hands: 2, running: false });
  assert.deepEqual(send.told, [seats]);
  running = true;
  assert.equal((await service.tendencySeats({ gameId: GAME_A }, sender())).running, true);
  assert.deepEqual(await reasonOf(service.tendencySeats({ gameId: 'nope' }, sender())), ['LAB_SPEC_INVALID', 'tendency']);
  // A service without played games offers none of this.
  const none = createLabService({ storeDir: createOwnedTempDir('lab-tendency-none') });
  t.after(() => none.dispose());
  assert.equal(Object.hasOwn(none.presets(), 'tendency'), false);
  assert.equal((await reasonOf(none.tendency({ seats: [{ gameId: GAME_A, playerId: 'p1' }] }, sender())))[0], 'NOT_FOUND');
});

test('a game that runs between two looks at the others is found: each game is looked for just before it is read and just after (c2)', async (t) => {
  const seats = [{ gameId: GAME_A, playerId: 'p1' }, { gameId: GAME_B, playerId: 'p1' }];
  const OTHER = '33333333-3333-4333-8333-cccccccccccc';
  // B runs (is the current game while the loop lock is there) from one step of the reading to another, and before and after
  // it not: from A's roster until B is asked for (seen just before B is read), and from B asked for until its roster (seen
  // just after). (Looked for only before the reading, after it and in the gate, B was counted as it ran: c2.)
  for (const [what, from, to, read] of [['just before it is read', ['hand', GAME_A], ['report', GAME_B], [GAME_A]], ['just after it is read', ['report', GAME_B], ['hand', GAME_B], [GAME_A, GAME_B]]]) {
    const lib = library({ [GAME_A]: { hands: HANDS }, [GAME_B]: { hands: [HANDS[1]] } });
    let running = false;
    const step = (kind, gameId) => {
      if (kind === from[0] && gameId === from[1]) running = true;
      if (kind === to[0] && gameId === to[1]) running = false;
    };
    const watched = { ...lib,
      async readReportGame(gameId, options) { step('report', gameId); return lib.readReportGame(gameId, options); },
      async readHand(gameId, handNo) { step('hand', gameId); return lib.readHand(gameId, handNo); } };
    const { service } = lab(t, watched, { playing: () => true, current: () => ({ gameId: running ? GAME_B : OTHER }) });
    const send = sender();
    assert.deepEqual(await reasonOf(service.tendency({ seats }, send)), ['LAB_SPEC_INVALID', 'tendency-running'], what);
    assert.deepEqual(send.told, [{ refused: 'LAB_SPEC_INVALID', reason: 'tendency-running' }], what);
    assert.deepEqual(lib.reads.filter((one) => one[0] === 'report').map((one) => one[1]), read, `${what}: the games read`);
  }
});

test('the presets are main\'s with `locks: 1`, and `tendency: true` only where played games are; nothing else is added', async (t) => {
  // The keys of main's presets (before #487 PR-C), in their order, and `threeway`, which #521 PR-B adds on purpose.
  const MAIN = ['seated', 'pairs', 'potTypes', 'streets', 'lines', 'trees', 'stackBb', 'streetTrees', 'flopTrees', 'flopDepths', 'streetDepths', 'positions', 'custom',
    'boardCards', 'edit', 'trainerLog', 'labViews', 'limits', 'limitsVersion', 'replay', 'pushFold', 'fieldIcm', 'exploit', 'threeway', 'preflop'];
  const withGames = lab(t, library({})).service.presets();
  const without = createLabService({ storeDir: createOwnedTempDir('lab-tendency-presets') });
  t.after(() => without.dispose());
  const bare = without.presets();
  const at = MAIN.indexOf('replay') + 1;
  assert.deepEqual(Object.keys(withGames), [...MAIN.slice(0, at), 'locks', 'tendency', ...MAIN.slice(at)]);
  assert.deepEqual(Object.keys(bare), [...MAIN.slice(0, at), 'locks', ...MAIN.slice(at)]);
  assert.deepEqual([withGames.locks, withGames.tendency, bare.locks], [1, true, 1]);
  // Apart from them, the two say the same as each other where main's did (the replay flag is the service's).
  const { locks: _a, tendency: _b, replay: _c, ...restWith } = withGames;
  const { locks: _d, replay: _e, ...restBare } = bare;
  assert.equal(JSON.stringify(restWith), JSON.stringify(restBare));
});

test('the presets say `tendency: true` only where both the replay library and a reader of hands are given (c2)', async (t) => {
  const lib = library({});
  for (const [what, options] of [['a reader of hands only', { readHand: (...args) => lib.readHand(...args) }], ['the library only', { replays: async () => lib }]]) {
    const service = createLabService({ storeDir: createOwnedTempDir('lab-tendency-presets'), ...options });
    t.after(() => service.dispose());
    const presets = service.presets();
    assert.deepEqual([Object.hasOwn(presets, 'tendency'), presets.locks], [false, 1], what);
  }
});

test('the host\'s seat and a request of another form are refused before anything is read', async (t) => {
  const lib = library({ [GAME_A]: { hands: HANDS } });
  const { service } = lab(t, lib);
  const one = (playerId, gameId = GAME_A) => ({ gameId, playerId });
  assert.deepEqual(await reasonOf(service.tendency({ seats: [one('p1'), one('user')] }, sender())), ['LAB_SPEC_INVALID', 'tendency-seat']);
  for (const [what, seats] of [['not a game id', [one('p1', 'game-1')]], ['a game id of capitals', [one('p1', GAME_A.toUpperCase())]],
    ['an empty seat id', [one('')]], ['a seat id too long', [one('p'.repeat(65))]]]) {
    assert.deepEqual(await reasonOf(service.tendency({ seats }, sender())), ['LAB_SPEC_INVALID', 'tendency'], what);
  }
  assert.deepEqual(await reasonOf(service.tendencySeats({ gameId: GAME_A.toUpperCase() }, sender())), ['LAB_SPEC_INVALID', 'tendency']);
  assert.deepEqual(lib.reads, []);
  // (A seat id of 64 characters is one of the form: it is looked for, and the game does not have it.)
  assert.deepEqual(await reasonOf(service.tendency({ seats: [one('p'.repeat(64))] }, sender())), ['LAB_SPEC_INVALID', 'tendency-seat']);
});

test('a game the library does not have, or whose roster hand is past its bounds, is refused with the lab\'s own reasons', async (t) => {
  const { service } = lab(t, library({ [GAME_A]: { hands: HANDS } }));
  const send = sender();
  assert.deepEqual(await reasonOf(service.tendency({ seats: [{ gameId: GAME_B, playerId: 'p1' }] }, send)), ['LAB_SPEC_INVALID', 'tendency']);
  assert.deepEqual(send.told, [{ refused: 'LAB_SPEC_INVALID', reason: 'tendency' }]);
  assert.deepEqual(await reasonOf(service.tendencySeats({ gameId: GAME_B }, sender())), ['LAB_SPEC_INVALID', 'tendency']);
  const big = lab(t, library({ [GAME_A]: { hands: HANDS, rosterTooLarge: true } })).service;
  assert.deepEqual(await reasonOf(big.tendencySeats({ gameId: GAME_A }, sender())), ['LAB_TOO_LARGE', 'tendency-size']);
  assert.deepEqual(await reasonOf(big.tendency({ seats: [{ gameId: GAME_A, playerId: 'p1' }] }, sender())), ['LAB_TOO_LARGE', 'tendency-size']);
});

test('a game\'s roster is of its first hand that can be read, looked for page by page; with none, no seats and no hand read', async (t) => {
  // 150 hands listed, the first 120 not available: the roster is hand 121's, on the second page; 149 completed.
  const list = Array.from({ length: 150 }, (_, k) => ({ handNo: k + 1, available: k >= 120 }));
  const lib = library({ [GAME_A]: { hands: HANDS, list, completed: 149 } });
  const seats = await lab(t, lib).service.tendencySeats({ gameId: GAME_A }, sender());
  assert.deepEqual([seats.seats, seats.hands], [[{ playerId: 'p1', name: 'Ari' }, { playerId: 'p2', name: 'Bo' }], 149]);
  assert.deepEqual(lib.reads, [['list', GAME_A, 0], ['list', GAME_A, 100], ['hand', GAME_A, 121]]);
  const none = library({ [GAME_A]: { hands: HANDS, list: [{ handNo: 1, available: false }], completed: 1 } });
  const empty = await lab(t, none).service.tendencySeats({ gameId: GAME_A }, sender());
  assert.deepEqual([empty.seats, empty.hands], [[], 1]);
  assert.deepEqual(none.reads, [['list', GAME_A, 0]]);
});

test('whether a game may run is said as its seats leave, not as they were read', async (t) => {
  let looks = 0;
  const { service } = lab(t, library({ [GAME_A]: { hands: HANDS } }), { playing: () => { looks += 1; return looks >= 2; }, current: () => ({ gameId: GAME_A }) });
  const seats = await service.tendencySeats({ gameId: GAME_A }, sender());
  assert.deepEqual([seats.running, looks], [true, 2]);
});

test('one reading of played games at a time; once it has ended the next begins', async (t) => {
  let hold;
  const held = new Promise((resolve) => { hold = resolve; });
  let reading = false;
  const lib = library({ [GAME_A]: { hands: HANDS } });
  const slow = { ...lib, async readReportGame(...args) { reading = true; await held; return lib.readReportGame(...args); } };
  const { service } = lab(t, slow);
  const seats = [{ gameId: GAME_A, playerId: 'p1' }];
  const first = service.tendency({ seats }, sender());
  for (let k = 0; !reading; k += 1) { assert.ok(k < 400, 'the first reading began'); await new Promise((resolve) => { setTimeout(resolve, 5); }); }
  const second = reasonOf(service.tendency({ seats }, sender()));
  assert.deepEqual(await Promise.race([second, new Promise((resolve) => { setTimeout(() => resolve('waiting'), 200); })]), ['LAB_BUSY', null]);
  hold();
  assert.equal((await first).hands, 2);
  assert.equal((await service.tendency({ seats }, sender())).hands, 2, 'the next reading');
});
