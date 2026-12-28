// What the replay library says a tournament was played for (#545 PR-C; tools/replay-library.js readTournamentTerms): the prizes,
// the ante as it was set and the host's own place, and nothing else of the state file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createReplayLibrary } from '../tools/replay-library.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { playScriptedHands } from './helpers/solver-replay-fixture.mjs';

const WALK = { hero: 'BTN', script: {} };
const SNG = { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] };
/** A saved game of the engine's; `terms(change)` reads what it says once `change` was made to its state file. */
async function saved(options = {}) {
  const { storeDir, gameId } = await playScriptedHands(createOwnedTempDir('replay-terms'), { hands: [WALK], ...options });
  const file = path.join(storeDir, '.session-store', 'sessions', gameId, 'state.json');
  const original = fs.readFileSync(file, 'utf8');
  const terms = async (change = () => {}) => {
    const state = JSON.parse(original);
    change(state);
    fs.writeFileSync(file, JSON.stringify(state));
    return createReplayLibrary(storeDir).readTournamentTerms(gameId);
  };
  return { storeDir, gameId, file, terms };
}
const over = (state, placements) => { state.gameOver = true; state.result = 'lose'; state.placements = placements; };
const at = (playerId, place, placeTo = place) => ({ playerId, place, placeTo, handNo: 1, startStack: 100 });
const refused = { code: 'REPLAY_UNAVAILABLE' };

test('a tournament\'s prizes and ante are what the engine was set to', async () => {
  const winner = await (await saved({ stacks: {} })).terms();
  assert.deepEqual(winner, { payouts: { presetId: 'winner-take-all', shares: [10000] }, ante: null, result: null });
  assert.deepEqual(await (await saved({ payouts: 'sng-50-30-20', ante: 100 })).terms(), { payouts: SNG, ante: { bbPercent: 100 }, result: null });
  // At blinds of 25 and 50 an ante of 99% is paid as one of 100%: only the setting tells them apart.
  const paid = async (percent) => { const game = await saved({ ante: percent }); const { replay } = await createReplayLibrary(game.storeDir).readHand(game.gameId, 1); return [replay.antes[0].amount, (await game.terms()).ante]; };
  assert.deepEqual([await paid(99), await paid(100)], [[50, { bbPercent: 99 }], [50, { bbPercent: 100 }]]);
  const custom = await (await saved({ payouts: [6000, 2000, 2000] })).terms();
  assert.deepEqual(custom.payouts, { presetId: 'custom', shares: [6000, 2000, 2000] });
  // A cash game is played for no prizes.
  assert.equal(await (await saved()).terms(), null);
});

test('the host\'s place is told of a game that is over, and no other seat\'s changes it', async () => {
  const { terms } = await saved({ payouts: 'sng-50-30-20' });
  const placed = (placements, more = () => {}) => terms((state) => { over(state, placements); more(state); });
  assert.deepEqual((await placed([at('p1', 6), at('user', 3)])).result, { place: 3, placeTo: 3 });
  assert.deepEqual((await placed([at('user', 2, 3), at('p2', 2, 3)])).result, { place: 2, placeTo: 3 });
  // Whatever is written of the others, and of anything else in the file.
  const one = await placed([at('user', 2)]);
  assert.deepEqual(await placed([at('p1', 1), at('user', 2), at('p3', 5, 6)], (state) => { state.winnerId = 'p1'; state.bustedPlayerIds = ['user']; state.config.sessionToken = 'SECRET'; state.seats[1].stack = 7; }), one);
  assert.deepEqual(Object.keys(one), ['payouts', 'ante', 'result']);
  assert.deepEqual(Object.keys(one.payouts), ['presetId', 'shares']);
  assert.deepEqual(Object.keys(one.result), ['place', 'placeTo']);
  // Not on record: a game that goes on, one from before placements were kept, one without the host's row or with two, one that is no place.
  for (const placements of [undefined, null, {}, [], [at('p1', 6)], [at('user', 3), at('user', 4)], [at('user', 0)], [at('user', 3, 2)], [at('user', 6, 7)], [at('user', '3')], [at('user', 1.5)], [null]]) {
    assert.equal((await placed(placements)).result, null, JSON.stringify(placements));
  }
  assert.equal((await terms((state) => { state.placements = [at('user', 3)]; })).result, null, 'it goes on');
  assert.equal((await terms((state) => { over(state, [at('user', 3)]); state.result = 'abort'; })).result, null, 'it was broken off');
});

test('a structure or an ante that no game is set to makes the game one that cannot be read', async () => {
  const { terms, gameId, storeDir, file } = await saved({ payouts: 'sng-50-30-20' });
  for (const payouts of [null, 'sng-50-30-20', [5000, 5000], { presetId: 'sng-50-30-20', shares: [5000, 5000] }, { presetId: 'winner-take-all', shares: [10000] }, { presetId: 'custom', shares: [10000] },
    { presetId: 'custom', shares: [5000, 3000, 1999] }, { presetId: 'custom', shares: [2000, 8000] }, { ...SNG, more: 1 }, { presetId: 'mtt-ft-9', shares: [3000] }]) {
    await assert.rejects(terms((state) => { state.config.payouts = payouts; }), refused, JSON.stringify(payouts));
  }
  for (const ante of [null, true, 'bb', {}, { format: 'bb' }, { format: 'bb', bbPercent: 9 }, { format: 'bb', bbPercent: 101 }, { format: 'bb', bbPercent: 50.5 }, { format: 'table', bbPercent: 100 }]) {
    await assert.rejects(terms((state) => { state.config.ante = ante; }), refused, JSON.stringify(ante));
  }
  assert.equal((await terms((state) => { state.config.ante = 'off'; })).ante, null);
  // The file is judged as for every other reading of a game.
  await assert.rejects(terms((state) => { delete state.schemaVersion; }), refused);
  await assert.rejects(terms((state) => { state.schemaVersion = 9; }), { code: 'REPLAY_UNSUPPORTED' });
  fs.writeFileSync(file, '{');
  await assert.rejects(createReplayLibrary(storeDir).readTournamentTerms(gameId), refused);
  fs.rmSync(file);
  await assert.rejects(createReplayLibrary(storeDir).readTournamentTerms(gameId), refused);
  await assert.rejects(createReplayLibrary(storeDir).readTournamentTerms(gameId.replace(/^.{8}/, '00000000')), { code: 'REPLAY_NOT_FOUND' });
  for (const id of ['..', '', null, `${gameId}/x`]) await assert.rejects(createReplayLibrary(storeDir).readTournamentTerms(id), (error) => typeof error.code === 'string' && error.code !== 'REPLAY_UNAVAILABLE', String(id));
});
