// The factors of the committed all-in tables (#614): the bytes this code decomposes them into are the pinned ones, the only ones
// the study service keeps or gives to a solve. The three-seat table does not come with the repository (point PF_ALLIN3_FILE at it,
// as for test/preflop-solver-real.test.js), so CI skips this; test/preflop-solver-factors.test.js holds there that every
// game of the lab has a pin. About half a minute on one thread.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { decomposed, encodeFactors, FACTORS_PINS, factorsKey, factorsWanted } from '../training/preflop-solver/factors.js';
import { orderRowsOf } from '../training/preflop-solver/model.js';
import { realIndependent, TRIPLE_FILE } from './helpers/preflop-real.mjs';

test('the factors of the committed tables are the pinned bytes, in chips with and without side pots and in prize money', { skip: TRIPLE_FILE ? false : 'PF_ALLIN3_FILE is not set' }, () => {
  const found = {};
  for (const [icm, families] of [[false, { S: true, Q: false }], [false, { S: true, Q: true }], [true, { S: true, orders: true }]]) {
    const model = realIndependent(undefined, { icm })(false);
    const want = factorsWanted({ kind: model.kind, icm, families, rank: 16, classes: model.classes });
    found[factorsKey(want, model.identity)] = createHash('sha256').update(encodeFactors(decomposed(want, model, orderRowsOf(model)), want)).digest('hex');
  }
  assert.deepEqual(found, { ...FACTORS_PINS }, 'pin these in training/preflop-solver/factors.js (after raising the version of what changed, if the rules did)');
});
