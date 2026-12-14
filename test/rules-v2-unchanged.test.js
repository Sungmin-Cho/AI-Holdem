import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createGame } from '../engine/hand.js';
import { goldenConfigs, initialState, playGame, readRecord } from './helpers/rules-v2-golden.mjs';

// Issue 406: the golden file was built with main@dbc64e0 (see the helper). A game
// without an ante must play, project and read back byte-for-byte as it did there.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const golden = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/rules-v2-golden/golden.json'), 'utf8'));
const sha = (value) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const configById = new Map(goldenConfigs().map((config) => [config.id, config]));

function firstDifference(actual, expected) {
  const length = Math.max(actual.length, expected.length);
  for (let i = 0; i < length; i += 1) if (actual[i] !== expected[i]) return { index: i, actual: actual[i], expected: expected[i] };
  return null;
}

test('the golden covers every config the helper plays', () => {
  assert.deepEqual(golden.games.map((game) => game.id), [...configById.keys()]);
  assert.ok(golden.games.reduce((n, game) => n + game.records.length, 0) > 250);
});

for (const game of golden.games) {
  test(`an old ${game.id} game resumes, plays and reads back byte-for-byte`, async () => {
    const config = configById.get(game.id);
    const steps = [];
    const { records } = await playGame(ROOT, config, game.initial, (kind, value) => steps.push(`${kind}:${sha(value)}`));
    assert.equal(firstDifference(steps, game.steps), null);
    assert.deepEqual(records.map((record) => sha(record)), game.records);
    const readers = [];
    for (const record of records) readers.push(await readRecord(ROOT, record));
    assert.deepEqual(readers, game.readers);
  });

  test(`a new ${game.id} game without an ante deals the same hands and records`, async () => {
    const config = configById.get(game.id);
    const fresh = initialState(createGame, config);
    fresh.sessionToken = game.initial.sessionToken;
    // A new tournament adds only `placements` (issue 406 design §2.3 ②); a cash game adds
    // nothing. Winner-take-all stores no config.payouts.
    assert.equal(Object.hasOwn(fresh.config, 'payouts'), false);
    const { placements, ...freshRest } = fresh;
    if (config.game.mode === 'cash-training') assert.equal(placements, undefined);
    else assert.deepEqual(placements, []);
    assert.equal(JSON.stringify(freshRest), JSON.stringify(game.initial));
    const steps = [];
    // The only difference allowed in the engine state is the placements list itself.
    const withoutPlacements = (value) => {
      if (!value?.state || !Object.hasOwn(value.state, 'placements')) return value;
      const { placements: rows, ...state } = value.state;
      return { ...value, state };
    };
    const { records } = await playGame(ROOT, config, fresh, (kind, value) => steps.push(`${kind}:${sha(withoutPlacements(value))}`));
    // Views, legal moves, events and turn summaries match the old game's step for step.
    assert.equal(firstDifference(steps, game.steps), null);
    assert.deepEqual(records.map((record) => sha(record)), game.records);
  });
}
