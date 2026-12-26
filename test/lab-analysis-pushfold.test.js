// The value the tournament analysis gives a push/fold decision (#545 PR-A; training/solver/analysis-pushfold.js), against a
// count of its own: heads-up, every pair of hand classes is walked through the committed all-in table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HAND_CLASSES } from '../shared/poker-eval.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { createPushFoldJob } from '../training/pushfold/pf-lab-job.js';
import { pairSource } from '../training/pushfold/pf-source.js';
import { createPushFoldAnalysisJob } from '../training/solver/analysis-pushfold.js';
import { readPushFoldTables } from '../tools/pushfold-tables.js';

const { pair } = readPushFoldTables();
const TABLES = { pair };
const REQUEST = { seats: 2, stacksBb: [7.26, 22.74], ante: false, payouts: null };
const solved = (make, request = REQUEST, tables = TABLES) => { const job = make(request, tables); while (job.progress().phase === 'running') job.advance({ budgetMs: 200 }); return job; };
const cls = (name) => HAND_CLASSES.indexOf(name);

test('heads-up margins are what a count over every pair of hands says, for both seats', () => {
  const job = solved(createPushFoldAnalysisJob);
  const lab = solved(createPushFoldJob);
  const act = (key) => { const out = new Float64Array(169); for (const line of lab.grid(key).rows) for (const one of line) out[cls(one.cls)] = one.p; return out; };
  const [push, call] = [act('0:'), act('1:1')];
  const source = pairSource(openAllin2(pair.bytes, pair.sha256));
  const stake = 7.26;
  const margin = (hero, seat) => {
    let weight = 0;
    let sum = 0;
    for (let other = 0; other < 169; other += 1) {
      const w = source.weight(hero, other);
      if (w === 0) continue;
      const [win, tie] = source.outcomes(hero, other);
      const equity = win + tie / 2;
      const showdown = 2 * stake * equity - stake;
      // Small blind: all in against a fold (+1) or a call; a fold loses the half blind. Big blind: only against a shove.
      if (seat === 0) { weight += w; sum += w * (call[other] * showdown + (1 - call[other]) * 1 + 0.5); }
      else { weight += w * push[other]; sum += w * push[other] * (showdown + 1); }
    }
    return sum / weight;
  };
  for (const name of ['AA', 'KTo', '98s', '72o', '22']) {
    for (const [key, seat] of [['0:', 0], ['1:1', 1]]) {
      const expected = margin(cls(name), seat);
      const answer = job.grid({ node: key, cls: cls(name), action: 1 });
      assert.equal(answer.accurate, true);
      assert.equal(answer.refused, null);
      assert.ok(Math.abs(answer.marginBb - expected) < 1e-9, `${name} at ${key}: ${answer.marginBb} is not ${expected}`);
      assert.ok(Math.abs(answer.lossBb - Math.max(0, -expected)) < 1e-9);
      const fold = job.grid({ node: key, cls: cls(name), action: 0 });
      assert.ok(Math.abs(fold.lossBb - Math.max(0, expected)) < 1e-9);
      assert.equal(answer.best, expected > 0 ? 1 : 0);
      assert.equal(fold.best, answer.best);
      assert.ok(Math.abs(answer.frequency + fold.frequency - 1) < 1e-12);
    }
  }
});

test('the wrapped solve is the lab\'s own: same result, same strategies, and it names the model it was solved in', () => {
  const job = solved(createPushFoldAnalysisJob);
  const lab = solved(createPushFoldJob);
  assert.deepEqual(job.result(), lab.result());
  const answer = job.grid({ node: '0:', cls: cls('AA'), action: 1 });
  assert.deepEqual(answer.model, { kind: 'exact-pair', maxIn: 2, tables: { pair: pair.sha256 } });
  assert.equal(answer.iterations, lab.result().iterations);
  assert.equal(answer.maxGainBb, lab.result().maxGain);
  assert.deepEqual(job.result(), lab.result(), 'and after a question');
});

test('a solve that is not over, or did not reach what the lab claims, gives no value', () => {
  const running = createPushFoldAnalysisJob(REQUEST, TABLES);
  assert.throws(() => running.grid({ node: '0:', cls: 0, action: 1 }), { code: 'PFLAB_NOT_READY' });
  running.advance({ budgetMs: 0 });
  running.stop();
  assert.throws(() => running.grid({ node: '0:', cls: 0, action: 1 }), { code: 'PFLAB_NOT_READY' }, 'a stopped solve is not over');
  // One that ran out its iterations is over, and further from an equilibrium than the lab claims: how far is said, and no more.
  const short = createPushFoldAnalysisJob(REQUEST, TABLES, { make: (...args) => {
    const lab = createPushFoldJob(...args);
    return { ...lab, result: () => { const result = lab.result(); return result.phase === 'done' ? { ...result, claim: false, maxGain: 0.02 } : result; } };
  } });
  while (short.progress().phase === 'running') short.advance({ budgetMs: 200 });
  const { accurate, maxGainBb, iterations, model, ...rest } = short.grid({ node: '0:', cls: 0, action: 1 });
  assert.deepEqual([accurate, maxGainBb, iterations > 0, model.kind, rest], [false, 0.02, true, 'exact-pair', {}]);
  const job = solved(createPushFoldAnalysisJob);
  assert.throws(() => job.grid({ node: '9:', cls: 0, action: 1 }), { code: 'LAB_FAILED' });
  assert.throws(() => job.grid({ node: '0:', cls: 169, action: 1 }), { code: 'LAB_FAILED' });
  assert.throws(() => job.grid({ node: '0:', cls: 0, action: 2 }), { code: 'LAB_FAILED' });
});
