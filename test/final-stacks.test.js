// Issue 426: the final stacks of a game that was ended inside a hand. The engine's `end` leaves the
// seats' stacks as the open hand left them (blinds, antes and bets already out of them), so
// every reader of the final stacks gives the stack the open hand began with instead: the last
// finished hand's end stacks, or the starting stack when none finished (cash restores the
// starting stack every hand). These tests run the real engine and read the game as each reader does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { newDeck } from '../engine/cards.js';
import { saveState } from '../engine/state.js';
import { gameEpochOf } from '../publish-contract.js';
import { loadUiState, publicSnapshot } from '../server/server.js';
import { currentTerminalView } from '../server/viewer-projection.js';
import { SPECTATOR_ID } from '../shared/viewer-access.js';
import { spectatorView, userView, viewFor } from '../engine/views.js';
import { applyAction, createGame, legalFor, startHand } from '../engine/hand.js';
import { finalStackOf, shownStackOf } from '../shared/final-stacks.js';
import { validateViewsAgainstEngine } from '../shared/multiplayer-publish.js';
import { standingsOf } from '../shared/tournament-equity.js';
import { createSessionSummaryCache } from '../tools/session-summary.js';
import { hudFromState } from '../tools/host-insights.js';
import { rankPlayers } from '../server/public/final-summary.js';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../engine/cli.js');
const TIMEOUT = process.platform === 'win32' ? 120000 : 30000;

function run(dir, args) {
  const stdout = execFileSync(process.execPath, [CLI, ...args, '--game-dir', dir], { encoding: 'utf8', timeout: TIMEOUT });
  const json = JSON.parse(stdout.trim());
  assert.equal(json.ok, true, stdout);
  return json;
}
const readState = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
const sum = (values) => values.reduce((total, value) => total + value, 0);

// Folds (or checks) the hand through.
function finishHand(dir) {
  run(dir, ['new-hand']);
  for (let step = 0; step < 100; step += 1) {
    const legal = run(dir, ['legal']);
    if (legal.handOver) return;
    run(dir, ['apply', legal.toAct, legal.canCheck ? 'check' : 'fold']);
  }
  throw new Error('the hand did not end');
}
// Starts a hand, the first to act raises and the next two call: chips are in the pot and in front of the seats.
function openHandWithChips(dir) {
  run(dir, ['new-hand']);
  const opener = run(dir, ['legal']);
  run(dir, ['apply', opener.toAct, 'raise', opener.minRaiseTo]);
  for (let calls = 0; calls < 2; calls += 1) {
    const legal = run(dir, ['legal']);
    run(dir, ['apply', legal.toAct, legal.canCheck ? 'check' : 'call']);
  }
}
const endGame = (dir) => run(dir, ['end', '--result', 'abort']);

// A summary as the session builds it, from this game's directory.
async function summaryOf(dir, state = readState(dir)) {
  return createSessionSummaryCache().get({ gameId: 'g', sessionDir: dir, state });
}
// What every reader gives for each seat of this game.
async function readersOf(dir) {
  const state = readState(dir);
  const summary = await summaryOf(dir, state);
  const byView = (view) => Object.fromEntries(view.seats.map((seat) => [seat.playerId, seat.stack]));
  return {
    state,
    summary: Object.fromEntries(summary.players.map((row) => [row.playerId, row.finalStack])),
    summaryRows: summary,
    host: byView(userView(state)),
    spectator: byView(spectatorView(state)),
    player: byView(viewFor(state, state.seats.find((seat) => seat.playerId !== 'user').playerId)),
  };
}
function assertAgree(read, expected, label) {
  assert.deepEqual(read.summary, expected, `${label}: summary`);
  assert.deepEqual(read.host, expected, `${label}: host view`);
  assert.deepEqual(read.spectator, expected, `${label}: spectator view`);
  assert.deepEqual(read.player, expected, `${label}: a player's view`);
}

test('a nine-player tournament ended inside its second hand: final stacks add up to the chips dealt and follow the last finished hand', async () => {
  const dir = createOwnedTempDir('final-stacks-t9');
  run(dir, ['init', '--ai', '8', '--stack', '5000']);
  finishHand(dir);
  openHandWithChips(dir);
  endGame(dir);
  const read = await readersOf(dir);
  const { state } = read;
  assert.equal(state.result, 'abort');
  assert.equal(state.hand, null);
  // The bug this guards: the open hand's chips are in no seat.
  assert.ok(sum(state.seats.map((seat) => seat.stack)) < 9 * 5000, 'the open hand took chips out of the stored stacks');
  const expected = state.lastHand.endStacks;
  assert.equal(sum(Object.values(expected)), 9 * 5000);
  assertAgree(read, expected, 'nine-player');
  // Each seat: the starting stack plus what the finished hands won or lost.
  for (const row of read.summaryRows.players) assert.equal(row.finalStack, 5000 + row.net, row.playerId);
  assert.equal(read.summaryRows.handCount, 1);
  // The host's ICM basis is the same stacks.
  const standings = standingsOf(state);
  assert.equal(standings.basis, 'last-hand');
  assert.deepEqual(Object.fromEntries(standings.seats.map((seat) => [seat.playerId, seat.stack])), expected);
  assert.deepEqual(Object.fromEntries(hudFromState(state).tournament.seats.map((seat) => [seat.playerId, seat.stack])), expected);
});

test('a tournament ended inside its first hand has no finished hand: every seat is at the starting stack', async () => {
  const dir = createOwnedTempDir('final-stacks-first');
  run(dir, ['init', '--ai', '4', '--stack', '3000']);
  openHandWithChips(dir);
  endGame(dir);
  const read = await readersOf(dir);
  assert.equal(read.state.lastHand ?? null, null);
  assert.ok(sum(read.state.seats.map((seat) => seat.stack)) < 5 * 3000);
  const expected = Object.fromEntries(read.state.seats.map((seat) => [seat.playerId, 3000]));
  assertAgree(read, expected, 'first hand');
  assert.equal(read.summaryRows.handCount, 0);
  // No finished hand: still no equity basis (the host shows none rather than the starting stacks).
  assert.equal(standingsOf(read.state).basis, null);
});

test('a tournament hand with an ante: the ante chips are not lost either', async () => {
  const dir = createOwnedTempDir('final-stacks-ante');
  run(dir, ['init', '--ai', '5', '--stack', '4000', '--mode', 'tournament', '--ante', 'bb', '--ante-bb-percent', '50']);
  finishHand(dir);
  openHandWithChips(dir);
  endGame(dir);
  const read = await readersOf(dir);
  assert.ok(sum(read.state.seats.map((seat) => seat.stack)) < 6 * 4000);
  const expected = read.state.lastHand.endStacks;
  assert.equal(sum(Object.values(expected)), 6 * 4000);
  assertAgree(read, expected, 'ante');
});

test('a cash game ended inside a hand: every seat is at the starting stack, and the total is the starting stack times the seats', async () => {
  const dir = createOwnedTempDir('final-stacks-cash');
  run(dir, ['init', '--ai', '2', '--mode', 'cash-training', '--hands', '20']);
  finishHand(dir);
  openHandWithChips(dir);
  endGame(dir);
  const read = await readersOf(dir);
  const { startStack } = read.state.config;
  assert.ok(sum(read.state.seats.map((seat) => seat.stack)) < 3 * startStack);
  assertAgree(read, Object.fromEntries(read.state.seats.map((seat) => [seat.playerId, startStack])), 'cash');
  // The chips-won figure of a cash game is its own (sessionNet) and is not changed.
  assert.deepEqual(userView(read.state).sessionNet, read.state.sessionNet);
  assert.equal(sum(Object.values(read.state.sessionNet)), 0);
});

test('ended between hands: the stored stacks are already the final stacks, in a tournament and in cash', async () => {
  for (const [label, init] of [['tournament', ['--ai', '3', '--stack', '2000']], ['cash', ['--ai', '2', '--mode', 'cash-training', '--hands', '20']]]) {
    const dir = createOwnedTempDir(`final-stacks-between-${label}`);
    run(dir, ['init', ...init]);
    finishHand(dir);
    endGame(dir);
    const read = await readersOf(dir);
    assertAgree(read, Object.fromEntries(read.state.seats.map((seat) => [seat.playerId, seat.stack])), label);
  }
});

test('a cash game ended with `end` after its last hand settled keeps the settled stacks: no hand was open', async () => {
  const dir = createOwnedTempDir('final-stacks-cash-limit');
  run(dir, ['init', '--ai', '2', '--mode', 'cash-training', '--hands', '1']);
  finishHand(dir);
  const settled = readState(dir);
  assert.equal(settled.result, 'completed');
  assert.ok(settled.seats.some((seat) => seat.stack !== settled.config.startStack), 'the last hand is not restored');
  endGame(dir);
  const read = await readersOf(dir);
  assert.equal(read.state.result, 'abort');
  assertAgree(read, Object.fromEntries(read.state.seats.map((seat) => [seat.playerId, seat.stack])), 'cash after its last hand');
  assert.equal(sum(Object.values(read.summary)), 3 * read.state.config.startStack);
});

test('a game with a seat out: it is at 0, and the others add up to all the chips', async () => {
  // Three players, the short stack shoves and loses in hand 1; hand 2 is open when the game ends.
  const deck = (front) => { const all = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'].flatMap((r) => ['c', 'd', 'h', 's'].map((s) => r + s)); return [...front, ...all.filter((card) => !front.includes(card))]; };
  let state = createGame({ aiCount: 2, startStack: 1000, levelEvery: 50 });
  state.button = 0;
  state.seats[2].stack = 100;
  // Cards go round p2, user, p1 (button user): the short stack p2 holds 7h 2c, user As Ah, p1 Ks Kh.
  state = startHand(state, { deck: deck(['7h', 'As', 'Ks', '2c', 'Ah', 'Kh', '3d', '8s', '9c', 'Jd', '4h']) }).state;
  for (let step = 0; step < 40 && !legalFor(state).handOver; step += 1) {
    const legal = legalFor(state);
    state = applyAction(state, legal.toAct, ...(legal.canRaise && legal.toAct === 'p2' ? ['raise', legal.maxRaiseTo] : [legal.canCheck ? 'check' : 'call'])).state;
  }
  assert.ok(state.seats.some((seat) => seat.out === true), 'a seat was knocked out');
  const dir = createOwnedTempDir('final-stacks-out');
  const { saveState } = await import('../engine/state.js');
  state = startHand(state).state;
  const opener = legalFor(state);
  state = applyAction(state, opener.toAct, 'raise', opener.minRaiseTo).state;
  saveState(dir, state);
  endGame(dir);
  const ended = readState(dir);
  const read = await readersOf(dir);
  const out = ended.seats.filter((seat) => seat.out === true).map((seat) => seat.playerId);
  assert.ok(out.length > 0);
  const expected = ended.lastHand.endStacks;
  for (const playerId of out) assert.equal(expected[playerId], 0);
  assert.equal(sum(Object.values(expected)), 2100);
  assertAgree(read, expected, 'out seat');
});

// An aborted game whose seats show a smaller stack than the last finished hand left: the place
// of a player still in play is ranked by this stack.
test('players still in play are ranked by the final stack, not by what the open hand left in their seats', async () => {
  const dir = createOwnedTempDir('final-stacks-rank');
  fs.mkdirSync(path.join(dir, 'hands'));
  const lastHand = {
    handNo: 1, startStacks: { user: 1000, p1: 1000, p2: 1000 }, endStacks: { user: 1900, p1: 1100, p2: 0 },
    pots: [{ amount: 300, winners: [{ playerId: 'user', share: 300 }] }],
  };
  const state = {
    handNo: 2, gameOver: true, result: 'abort', hand: null, lastHand, config: { mode: 'tournament', startStack: 1000 },
    placements: [{ playerId: 'p2', place: 3, placeTo: 3 }],
    seats: [{ playerId: 'user', name: '나', kind: 'human', stack: 400, out: false }, { playerId: 'p1', name: 'A', kind: 'ai', stack: 1100, out: false },
      { playerId: 'p2', name: 'B', kind: 'ai', stack: 0, out: true }],
  };
  const summary = await summaryOf(dir, state);
  const ranked = rankPlayers({ summary, tournament: summary.tournament });
  assert.deepEqual(ranked.map((row) => [row.playerId, row.finalStack, row.rank]), [['user', 1900, null], ['p1', 1100, null], ['p2', 0, 3]]);
});

test('final stacks that cannot be read are not guessed: the summary says null, the views stay valid', async () => {
  const dir = createOwnedTempDir('final-stacks-corrupt');
  run(dir, ['init', '--ai', '2', '--stack', '1000']);
  finishHand(dir);
  openHandWithChips(dir);
  endGame(dir);
  const state = readState(dir);
  const broken = structuredClone(state);
  delete broken.lastHand.endStacks.p1;
  broken.lastHand.endStacks.p2 = 'many';
  const summary = await summaryOf(dir, broken);
  assert.deepEqual(summary.players.map((row) => [row.playerId, row.finalStack === null]), [['user', false], ['p1', true], ['p2', true]]);
  for (const view of [userView(broken), spectatorView(broken)]) assert.ok(view.seats.every((seat) => Number.isSafeInteger(seat.stack)));
  // A later hand whose predecessor's record is gone is not guessed from the starting stack.
  const withoutLast = structuredClone(state);
  delete withoutLast.lastHand;
  assert.ok(withoutLast.handNo > 1);
  assert.ok((await summaryOf(dir, withoutLast)).players.every((row) => row.finalStack === null));
  assert.ok(userView(withoutLast).seats.every((seat) => Number.isSafeInteger(seat.stack)));
  assert.ok(spectatorView(withoutLast).seats.every((seat) => Number.isSafeInteger(seat.stack)));
  const withoutStart = structuredClone(state);
  delete withoutStart.lastHand;
  delete withoutStart.config.startStack;
  assert.ok((await summaryOf(dir, withoutStart)).players.every((row) => row.finalStack === null));
  assert.ok(userView(withoutStart).seats.every((seat) => Number.isSafeInteger(seat.stack)));
});

test('a game that is not ended inside a hand reads exactly its stored stacks', async () => {
  const dir = createOwnedTempDir('final-stacks-unchanged');
  run(dir, ['init', '--ai', '3', '--stack', '2000']);
  finishHand(dir);
  run(dir, ['new-hand']);
  const midHand = readState(dir);
  assert.ok(midHand.hand);
  for (const view of [userView(midHand), spectatorView(midHand), viewFor(midHand, 'p1')]) {
    assert.deepEqual(view.seats.map((seat) => seat.stack), midHand.seats.map((seat) => seat.stack));
  }
  // A game that finished by itself, whatever its result, and an aborted one that somehow still holds a hand.
  for (const result of ['completed', 'win', 'lose']) {
    const done = { ...structuredClone(midHand), hand: null, gameOver: true, result };
    assert.deepEqual(userView(done).seats.map((seat) => seat.stack), done.seats.map((seat) => seat.stack), result);
  }
  const holding = { ...structuredClone(midHand), gameOver: true, result: 'abort' };
  assert.deepEqual(userView(holding).seats.map((seat) => seat.stack), holding.seats.map((seat) => seat.stack));
});

test('the views of a game ended inside a hand still bind the engine state when they are published', async () => {
  const dir = createOwnedTempDir('final-stacks-publish');
  run(dir, ['init', '--ai', '2', '--stack', '1000']);
  finishHand(dir);
  openHandWithChips(dir);
  endGame(dir);
  const state = readState(dir);
  const players = [{ playerId: 'user', name: '나', kind: 'human' }];
  const view = userView(state);
  assert.doesNotThrow(() => validateViewsAgainstEngine({ user: view }, { players, engineState: state, view }));
});

test('the summary cache keeps a summary while the final stacks are the same and drops it when they change', async () => {
  const dir = createOwnedTempDir('final-stacks-cache');
  run(dir, ['init', '--ai', '2', '--stack', '1000']);
  finishHand(dir);
  openHandWithChips(dir);
  endGame(dir);
  const cache = createSessionSummaryCache();
  const state = readState(dir);
  const first = await cache.get({ gameId: 'g', sessionDir: dir, state });
  assert.equal(cache.peek('g', structuredClone(state)), first);
  // The open hand's chips in the stored seats are not part of what the summary read.
  const moved = structuredClone(state);
  moved.seats[0].stack += 7;
  assert.equal(cache.peek('g', moved), first);
  // The last finished hand's end stacks are.
  const changed = structuredClone(state);
  changed.lastHand.endStacks.user += 1;
  changed.lastHand.endStacks.p1 -= 1;
  assert.equal(cache.peek('g', changed), null);
  const rebuilt = await cache.get({ gameId: 'g', sessionDir: dir, state: changed });
  assert.notEqual(rebuilt, first);
  assert.equal(rebuilt.players.find((row) => row.playerId === 'user').finalStack, state.lastHand.endStacks.user + 1);
});

test('the rule for one seat: out is 0, and a record that is not a chip count is null, whatever the seat stores', () => {
  const seat = { playerId: 'a', stack: 55, out: false };
  const ended = (config, lastHand, handNo = lastHand ? 2 : 1) => ({ result: 'abort', hand: null, handNo, config, ...(lastHand ? { lastHand: { handNo: 1, ...lastHand } } : {}) });
  const tournament = (startStack, lastHand) => ended({ mode: 'tournament', startStack }, lastHand);
  // A seat that is out is at 0 even where the record or the seat says otherwise.
  assert.equal(finalStackOf(tournament(1000), { ...seat, out: true }), 0);
  assert.equal(finalStackOf(tournament(1000, { endStacks: { a: 300 } }), { ...seat, out: true }), 0);
  assert.equal(finalStackOf(ended({ mode: 'cash-training', startStack: 1000 }), { ...seat, out: true }), 0);
  // What is read is a whole, non-negative chip count; anything else is not guessed.
  for (const bad of ['1000', -1, 1.5, Number.NaN, null, undefined, 2 ** 53]) {
    assert.equal(finalStackOf(tournament(bad), seat), null, `tournament startStack ${String(bad)}`);
    assert.equal(finalStackOf(ended({ mode: 'cash-training', startStack: bad }), seat), null, `cash startStack ${String(bad)}`);
    assert.equal(finalStackOf(tournament(1000, { endStacks: { a: bad } }), seat), null, `endStacks ${String(bad)}`);
  }
  assert.equal(finalStackOf(tournament(1000, { endStacks: { a: 0 } }), seat), 0);
  assert.equal(finalStackOf(tournament(0), seat), 0);
  // No finished hand is the first hand's; a later hand without its predecessor's record is not guessed.
  assert.equal(finalStackOf(ended({ mode: 'tournament', startStack: 1000 }, undefined, 2), seat), null);
  assert.equal(finalStackOf(ended({ mode: 'tournament', startStack: 1000 }, undefined, undefined), seat), 1000);
  // Nothing open: ended between hands, or after the last hand settled, the stored stack stands.
  const between = { ...ended({ mode: 'cash-training', startStack: 1000 }, { endStacks: { a: 1025 } }), handNo: 1 };
  assert.equal(finalStackOf(between, seat), 55);
  assert.equal(finalStackOf({ ...between, hand: { street: 'flop' } }, seat), 55);
  assert.equal(finalStackOf({ ...between, result: 'completed' }, seat), 55);
});

// A snapshot written before this fix holds the host's view with the stacks the open hand left. A
// game opened again from it (after the app restarted) gives the same stacks as the summary does,
// and its spectators are not turned away because the old view no longer matches the engine.
const RESTORE_TOKEN = 'final-stacks-restore-token';
// A game ended inside an open hand: `finished` hands settled before it, in the given mode.
function abortedInsideHand({ mode, finished }) {
  let state = createGame(mode === 'cash-training' ? { aiCount: 2, mode, handLimit: 20, levelEvery: null } : { aiCount: 2, startStack: 1000, levelEvery: 50 });
  state.sessionToken = RESTORE_TOKEN;
  state = startHand(state, { deck: newDeck() }).state;
  for (let hand = 0; hand < finished; hand += 1) {
    while (!legalFor(state).handOver) state = applyAction(state, legalFor(state).toAct, legalFor(state).canCheck ? 'check' : 'fold').state;
    state = startHand(state).state;
  }
  const opener = legalFor(state);
  state = applyAction(state, opener.toAct, 'raise', opener.minRaiseTo).state;
  return { ...structuredClone(state), gameOver: true, result: 'abort', phase: 'idle', hand: null };
}
const stacksByView = (view) => Object.fromEntries(view.seats.map((seat) => [seat.playerId, seat.stack]));
// The snapshot as the old code wrote it: the host's view of this game with the stored stacks.
function writeLegacySnapshot(dir, aborted, change = (view) => view) {
  const legacy = structuredClone(userView(aborted));
  for (const seat of legacy.seats) seat.stack = aborted.seats.find((row) => row.playerId === seat.playerId).stack;
  // The terminal publication is also the last frame of the history the host's event stream replays.
  fs.writeFileSync(path.join(dir, 'ui-snapshot.json'), JSON.stringify({
    revision: 1, publishId: 1, view: change(legacy), log: [], coach: [],
    history: [{ revision: 1, at: '2026-12-01T00:00:00.000Z', payload: { view: change(structuredClone(legacy)) } }],
    projectionAnchor: { gameEpoch: gameEpochOf(RESTORE_TOKEN), stateVersion: aborted.stateVersion, handNo: aborted.handNo, publishId: 1, revision: 1 },
  }));
}

test('a game ended inside a hand before this fix, opened again from its saved snapshot, shows the final stacks', async () => {
  for (const [mode, finished] of [['tournament', 0], ['tournament', 1], ['cash-training', 0], ['cash-training', 1]]) {
    const label = `${mode} after ${finished} finished hand(s)`;
    const aborted = abortedInsideHand({ mode, finished });
    const dir = createOwnedTempDir('final-stacks-restore');
    saveState(dir, aborted);
    const chipsDealt = aborted.seats.length * aborted.config.startStack;
    const expected = Object.fromEntries(aborted.seats.map((seat) => [seat.playerId,
      mode === 'cash-training' || !finished ? aborted.config.startStack : aborted.lastHand.endStacks[seat.playerId]]));
    assert.ok(sum(aborted.seats.map((seat) => seat.stack)) < chipsDealt, `${label}: the open hand took chips out of the seats`);
    writeLegacySnapshot(dir, aborted);
    const bytesBefore = fs.readFileSync(path.join(dir, 'ui-snapshot.json'));
    const restored = loadUiState(dir, RESTORE_TOKEN);
    // (a) the host's view, the spectator's view and the summary agree, add up to the chips dealt, and the spectators are served.
    assert.deepEqual(stacksByView(restored.view), expected, `${label}: host view`);
    assert.deepEqual(stacksByView(restored.history[0].payload.view), expected, `${label}: the history frame the event stream replays`);
    const spectator = publicSnapshot(restored, null, SPECTATOR_ID);
    assert.notEqual(spectator.code, 'VIEW_NOT_READY', label);
    assert.deepEqual(stacksByView(spectator.view), expected, `${label}: spectator view`);
    const summary = await summaryOf(dir, aborted);
    assert.deepEqual(Object.fromEntries(summary.players.map((row) => [row.playerId, row.finalStack])), expected, `${label}: summary`);
    assert.equal(sum(Object.values(expected)), chipsDealt, label);
    // (b) the saved bytes are the same after the read.
    assert.ok(bytesBefore.equals(fs.readFileSync(path.join(dir, 'ui-snapshot.json'))), `${label}: ui-snapshot.json`);
    // (c) one field besides the stacks that differs: the view is served as it was saved and no projection is made, as before.
    writeLegacySnapshot(dir, aborted, (view) => ({ ...view, handNo: view.handNo + 5 }));
    const other = loadUiState(dir, RESTORE_TOKEN);
    assert.deepEqual(stacksByView(other.view), Object.fromEntries(aborted.seats.map((seat) => [seat.playerId, seat.stack])), `${label}: other view as saved`);
    assert.deepEqual(stacksByView(other.history[0].payload.view), stacksByView(other.view), `${label}: other history frame as saved`);
    assert.equal(publicSnapshot(other, null, SPECTATOR_ID).code, 'VIEW_NOT_READY', label);
  }
});

test('a game that was not ended inside a hand keeps the view it saved, and a state that cannot be compared opens as before', async () => {
  for (const [mode, finished] of [['tournament', 0], ['tournament', 1], ['cash-training', 1]]) {
    const aborted = abortedInsideHand({ mode, finished });
    // Between hands (hand settled, nothing open) and a game still being played: the view is returned as it is.
    const between = { ...structuredClone(aborted), handNo: aborted.lastHand?.handNo ?? 0 };
    const playing = { ...structuredClone(aborted), result: null, gameOver: false, phase: 'play', hand: { street: 'preflop' } };
    for (const state of [between, playing]) {
      // The `playing` state has no real hand to build a view from: both read the view saved between hands.
      const view = structuredClone(userView(between));
      assert.equal(currentTerminalView(state, view), view, `${mode}/${finished}: ${state.result}`);
    }
    // Ended between hands, a saved view that differs only in a stack is as saved too: nothing is repaired there.
    const stale = structuredClone(userView(between));
    stale.seats[0].stack += 50;
    assert.equal(currentTerminalView(between, stale), stale, `${mode}/${finished}: stale stack between hands`);
    // A game that did not end by abort is not compared or rebuilt at all: the very view that was saved comes back.
    const completed = { ...structuredClone(aborted), result: 'completed', gameOver: true };
    const savedView = structuredClone(userView(completed));
    assert.equal(currentTerminalView(completed, savedView), savedView, `${mode}/${finished}: completed`);
    // A state whose own view cannot be built: the saved view is given back, not an error.
    const broken = { ...structuredClone(aborted) };
    Object.defineProperty(broken, 'config', { get() { throw new Error('unreadable'); } });
    const saved = structuredClone(userView(aborted));
    assert.equal(currentTerminalView(broken, saved), saved);
  }
  // A game that was never dealt a hand and was ended: nothing was open, the stored stacks stand.
  const never = { ...createGame({ aiCount: 2, startStack: 1000, levelEvery: 50 }), gameOver: true, result: 'abort', hand: null };
  assert.ok(never.seats.every((seat) => finalStackOf(never, seat) === seat.stack));
  const view = structuredClone(userView(never));
  assert.equal(currentTerminalView(never, view).seats.every((seat, i) => seat.stack === never.seats[i].stack), true);
});

test('hand numbers that are not counts, or a record that is not the hand before, never decide a final stack', async () => {
  const dir = createOwnedTempDir('final-stacks-counters');
  saveState(dir, abortedInsideHand({ mode: 'tournament', finished: 1 }));
  const state = readState(dir);
  const stored = Object.fromEntries(state.seats.map((seat) => [seat.playerId, seat.stack]));
  // A counter that is an object (its conversion to a number throws) cannot say a hand was open: stored, no throw.
  for (const [label, change] of [
    ['lastHand.handNo is an object', (copy) => { copy.lastHand.handNo = { toString: null }; }],
    ['lastHand.handNo is null', (copy) => { copy.lastHand.handNo = null; }],
    ['lastHand.handNo is missing', (copy) => { delete copy.lastHand.handNo; }],
    ['handNo is an object', (copy) => { copy.handNo = { toString: null }; }],
    ['handNo is missing', (copy) => { delete copy.handNo; }],
    ['handNo is a fraction', (copy) => { copy.handNo = 1.5; }],
  ]) {
    const copy = structuredClone(state);
    change(copy);
    assert.ok(copy.seats.every((seat) => finalStackOf(copy, seat) === seat.stack), label);
    const summary = await summaryOf(dir, copy);
    assert.deepEqual(Object.fromEntries(summary.players.map((row) => [row.playerId, row.finalStack])), stored, label);
    assert.ok(userView(copy).seats.every((seat) => Number.isSafeInteger(seat.stack)), label);
  }
  // A seat whose id cannot be a key, a record that cannot be read at all: unreadable, never an error.
  const badSeat = structuredClone(state);
  badSeat.seats[1].playerId = { toString: null };
  assert.equal(finalStackOf(badSeat, badSeat.seats[1]), null);
  const getter = structuredClone(state);
  Object.defineProperty(getter.lastHand, 'endStacks', { get() { throw new Error('unreadable'); } });
  assert.equal(finalStackOf(getter, getter.seats[0]), null);
  assert.equal(shownStackOf(getter, getter.seats[0]), getter.seats[0].stack);
  const throwing = { result: 'abort', hand: null, get handNo() { throw new Error('unreadable'); } };
  assert.equal(finalStackOf(throwing, { playerId: 'a', stack: 5 }), 5);
  // The summary is still built: the unreadable seat is null, the others keep the stacks the hand began with.
  assert.deepEqual((await summaryOf(dir, badSeat)).players.map((row) => row.finalStack),
    [state.lastHand.endStacks.user, null, state.lastHand.endStacks.p2]);
  // A settled cash game and a tournament ended between hands whose last record lost only its number
  // are what they were: the record is there, so zero does not stand in for it.
  for (const mode of ['cash-training', 'tournament']) {
    const settled = abortedInsideHand({ mode, finished: 1 });
    const done = { ...structuredClone(settled), handNo: settled.lastHand.handNo, lastHand: { ...settled.lastHand, handNo: null } };
    done.seats[0].stack += 25; // settled stacks that are not the starting ones (a cash game's last hand at its limit)
    done.seats[1].stack -= 25;
    assert.ok(done.seats.every((seat) => finalStackOf(done, seat) === seat.stack), mode);
  }
  // Hand 3 was open and the record that is left is hand 1's: those are not the stacks hand 3 began with.
  const gap = structuredClone(state);
  gap.handNo = state.lastHand.handNo + 2;
  assert.ok(gap.seats.every((seat) => finalStackOf(gap, seat) === null));
  assert.ok(userView(gap).seats.every((seat) => Number.isSafeInteger(seat.stack)));
});

test('the HUD of a game ended between hands reads its last hand as it did, an unreadable record gives no basis', () => {
  let state = createGame({ aiCount: 2, startStack: 1000, levelEvery: 50 });
  state = startHand(state).state;
  while (!legalFor(state).handOver) state = applyAction(state, legalFor(state).toAct, legalFor(state).canCheck ? 'check' : 'fold').state;
  const between = { ...structuredClone(state), gameOver: true, result: 'abort', phase: 'idle', hand: null };
  assert.equal(between.handNo, between.lastHand.handNo);
  assert.equal(standingsOf(between).basis, 'last-hand');
  // Ended between hands nothing is repaired from the stored stacks: a record without a seat gives no basis.
  delete between.lastHand.endStacks.user;
  assert.equal(standingsOf(between).basis, null);
  assert.deepEqual(standingsOf(between).seats, []);
});
