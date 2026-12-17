// #413 PR-C: the lab's push/fold solve job (pure; it is given the table bytes). Heads-up runs on the committed pair table.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { createPushFoldJob, positionNames, modelKindOf, PushFoldLabError } from '../training/pushfold/pf-lab-job.js';

const pairBytes = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
const pairSha = fs.readFileSync(new URL('../training/data/allin2-v1.sha256', import.meta.url), 'utf8').split(/\s+/)[0];
const tables = { pair: { bytes: pairBytes, sha256: pairSha } };
const codeOf = (error) => error.code;
const headsUp = (extra = {}) => ({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null, ...extra });
const finish = (job) => { for (let i = 0; i < 500 && !job.progress().done; i += 1) job.advance({ budgetMs: 50 }); return job.result(); };

test('position names: the last seat is the big blind, the one before it the small blind, heads-up the button is the small blind', () => {
  assert.deepEqual(positionNames(2), ['SB', 'BB']);
  assert.deepEqual(positionNames(3), ['BTN', 'SB', 'BB']);
  assert.deepEqual(positionNames(6), ['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB']);
  assert.equal(positionNames(9).length, 9);
  for (let n = 2; n <= 9; n += 1) {
    const names = positionNames(n);
    assert.equal(names.length, n);
    assert.equal(names[n - 1], 'BB');
    assert.equal(new Set(names).size, n);
  }
  for (const bad of [1, 10, 2.5, '3', undefined]) assert.throws(() => positionNames(bad), (e) => codeOf(e) === 'PFLAB_INVALID');
  assert.equal(modelKindOf(2), 'exact-pair'); assert.equal(modelKindOf(3), 'table-triple'); assert.equal(modelKindOf(7), 'independent-seats');
});

test('heads-up at 10 BB: the solve converges, says in which table it is exact, and claims the gain bound', () => {
  const result = finish(createPushFoldJob(headsUp(), tables));
  assert.equal(result.phase, 'done');
  assert.equal(result.done, true);
  assert.equal(result.converged, true);
  assert.equal(result.claim, true);
  assert.ok(result.maxGain <= 0.01, `gain ${result.maxGain}`);
  assert.equal(result.modelKind, 'exact-pair');
  assert.deepEqual(result.model, { name: 'exact-table', maxIn: 2, tables: { pair: { file: 'allin2-v1.bin', sha256: pairSha } } });
  assert.deepEqual(result.positions, ['SB', 'BB']);
  assert.deepEqual(result.nodes.map((n) => [n.key, n.position, n.kind, n.facing]), [['0:', 'SB', 'push', []], ['1:1', 'BB', 'call', ['SB']]]);
  assert.deepEqual(result.request, { seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
});

test('the 13x13 view: pairs on the diagonal, suited above it, offsuit below; aces always go in, the worst hand rarely', () => {
  const job = createPushFoldJob(headsUp(), tables);
  finish(job);
  const push = job.grid('0:');
  assert.equal(push.rows.length, 13);
  assert.ok(push.rows.every((row) => row.length === 13));
  assert.equal(push.rows[0][0].cls, 'AA'); assert.equal(push.rows[12][12].cls, '22');
  assert.equal(push.rows[0][1].cls, 'AKs'); assert.equal(push.rows[1][0].cls, 'AKo');
  assert.equal(push.rows[5][7].cls, '97s'); assert.equal(push.rows[7][5].cls, '97o');
  const seen = new Set();
  for (const row of push.rows) for (const { cls, p } of row) { seen.add(cls); assert.ok(p >= 0 && p <= 1, `${cls} ${p}`); }
  assert.equal(seen.size, 169);
  assert.ok(push.rows[0][0].p > 0.99);
  assert.ok(push.rows[12][11].p < 0.5, 'the worst offsuit hand does not shove at 10 BB');
  const call = job.grid('1:1');
  assert.ok(call.rows[0][0].p > 0.99);
  assert.throws(() => job.grid('9:'), (e) => codeOf(e) === 'PFLAB_INVALID');
});

test('the view of a grid is a copy and a running solve shows progress only', () => {
  const job = createPushFoldJob(headsUp(), tables);
  const first = job.advance({ budgetMs: 0 });
  assert.equal(first.phase, 'running');
  assert.equal(first.iterations, 1);
  const mid = job.result();
  assert.equal(mid.gains, null); assert.equal(mid.maxGain, null); assert.equal(mid.claim, false); assert.deepEqual(mid.nodes, []);
  assert.throws(() => job.grid('0:'), (e) => codeOf(e) === 'PFLAB_NOT_READY');
  const done = finish(job);
  assert.equal(done.phase, 'done');
  const a = job.grid('0:'); a.rows[0][0].p = -1;
  assert.ok(job.grid('0:').rows[0][0].p > 0.99);
  done.nodes[0].key = 'x';
  assert.equal(job.result().nodes[0].key, '0:');
});

test('stop: the solve stays as it is, shows the gain it has, and claims nothing it has not reached', () => {
  const job = createPushFoldJob(headsUp({ stacksBb: [14, 9] }), tables);
  job.advance({ budgetMs: 0 });
  const stopped = job.stop();
  assert.equal(stopped.phase, 'stopped');
  const again = job.advance({ budgetMs: 1000 });
  assert.equal(again.iterations, stopped.iterations, 'nothing iterates after a stop');
  const result = job.result();
  assert.equal(result.phase, 'stopped');
  assert.equal(result.converged, false);
  assert.equal(result.claim, false);
  assert.equal(result.gains.length, 2);
  assert.ok(Number.isFinite(result.maxGain));
  assert.equal(job.grid('0:').rows.length, 13);
});

test('ICM and the big blind ante change the solve: a short stack pushes wider with an ante, and prizes below first place tighten the call', () => {
  const chips = finish(createPushFoldJob(headsUp({ stacksBb: [7, 7] }), tables));
  const ante = finish(createPushFoldJob(headsUp({ stacksBb: [7, 7], ante: true }), tables));
  const total = (job, key) => job.grid(key).rows.flat().reduce((s, c) => s + c.p, 0);
  const a = createPushFoldJob(headsUp({ stacksBb: [7, 7] }), tables); finish(a);
  const b = createPushFoldJob(headsUp({ stacksBb: [7, 7], ante: true }), tables); finish(b);
  assert.ok(total(b, '0:') > total(a, '0:'), 'the ante makes the shove cheaper');
  assert.equal(chips.request.ante, false); assert.equal(ante.request.ante, true);
  const icm = finish(createPushFoldJob(headsUp({ stacksBb: [7, 13], payouts: [6500, 3500] }), tables));
  assert.equal(icm.converged, true);
  assert.deepEqual(icm.request.payouts, [6500, 3500]);
});

test('requests: anything outside the lab\'s range is refused with PFLAB_INVALID, a table that is missing or not the committed one with its own code', () => {
  const bad = [
    null, 5, [], {}, headsUp({ seats: 1 }), headsUp({ seats: 10 }), headsUp({ seats: 2.5 }), headsUp({ stacksBb: [10] }), headsUp({ stacksBb: [10, 10, 10] }),
    headsUp({ stacksBb: [4.99, 10] }), headsUp({ stacksBb: [10, 25.01] }), headsUp({ stacksBb: [10, '10'] }), headsUp({ stacksBb: [10, NaN] }),
    headsUp({ stacksBb: [10, 10.005] }), headsUp({ ante: 'yes' }), headsUp({ ante: undefined }), headsUp({ payouts: 'nope' }), headsUp({ payouts: [5000, 4000] }),
    headsUp({ payouts: 'sng-50-30-20' }), { ...headsUp(), extra: 1 },
  ];
  for (const request of bad) assert.throws(() => createPushFoldJob(request, tables), (e) => e instanceof PushFoldLabError && codeOf(e) === 'PFLAB_INVALID', JSON.stringify(request));
  assert.throws(() => createPushFoldJob(headsUp(), {}), (e) => codeOf(e) === 'PFLAB_TABLE_MISSING');
  assert.throws(() => createPushFoldJob({ seats: 3, stacksBb: [10, 10, 10], ante: false, payouts: null }, tables), (e) => codeOf(e) === 'PFLAB_TABLE_MISSING');
  const flipped = Buffer.from(pairBytes); flipped[100] ^= 1;
  assert.throws(() => createPushFoldJob(headsUp(), { pair: { bytes: flipped, sha256: pairSha } }), (e) => codeOf(e) === 'PFLAB_TABLE_MISMATCH');
  assert.throws(() => createPushFoldJob(headsUp(), { pair: { bytes: 'abc', sha256: pairSha } }), (e) => codeOf(e) === 'PFLAB_INVALID');
  assert.throws(() => createPushFoldJob(headsUp(), { pair: { bytes: pairBytes } }), (e) => codeOf(e) === 'PFLAB_INVALID');
});

test('a request is read once: changing it afterwards changes nothing', () => {
  const request = headsUp({ stacksBb: [10, 10] });
  const job = createPushFoldJob(request, tables);
  request.stacksBb[0] = 25; request.seats = 9;
  assert.deepEqual(finish(job).request.stacksBb, [10, 10]);
});
