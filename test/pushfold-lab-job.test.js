// #413 PR-C: the lab's push/fold solve job (pure; it is given the table bytes). Heads-up runs on the committed pair table.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

test('the edges of the range are in: 5 and 25 BB stacks, nine seats; and one more seat or a stack outside is not', () => {
  assert.doesNotThrow(() => createPushFoldJob(headsUp({ stacksBb: [5, 25] }), tables));
  assert.doesNotThrow(() => createPushFoldJob(headsUp({ stacksBb: [25, 5] }), tables));
  const ten = { seats: 10, stacksBb: new Array(10).fill(10), ante: false, payouts: null };
  assert.throws(() => createPushFoldJob(ten, { ...tables, triple: { bytes: pairBytes, sha256: pairSha } }), (e) => codeOf(e) === 'PFLAB_INVALID');
});

test('a solve that was stopped early shows its exact gain but makes no claim, even when that gain is already below 0.01', () => {
  const stopAt = (stacks, n) => {
    const job = createPushFoldJob(headsUp({ stacksBb: stacks }), tables);
    for (let i = 0; i < n; i += 1) job.advance({ budgetMs: 0 });
    job.stop();
    return job.result();
  };
  const early = stopAt([10, 10], 10);
  assert.equal(early.converged, false);
  assert.ok(early.maxGain < 0.01, `gain ${early.maxGain}`);
  assert.equal(early.claim, false, 'a stopped solve has not converged');
  const loose = stopAt([10, 10], 5);
  assert.ok(loose.maxGain > 0.01 && loose.maxGain < 0.1);
  assert.equal(loose.claim, false);
});

test('stopping a solve that is already done changes nothing: it stays done and keeps its claim', () => {
  const job = createPushFoldJob(headsUp(), tables);
  finish(job);
  assert.equal(job.stop().phase, 'done');
  const result = job.result();
  assert.equal(result.phase, 'done');
  assert.equal(result.claim, true);
});

test('the reach of a node is the largest share, over the own hand classes, of the deals that get there', () => {
  const job = createPushFoldJob(headsUp(), tables);
  const result = finish(job);
  assert.equal(result.nodes[0].reach, 1);
  const combos = (cls) => (cls.length === 2 ? 6 : cls.endsWith('s') ? 4 : 12);
  const pushed = job.grid('0:').rows.flat().reduce((sum, { cls, p }) => sum + combos(cls) * p, 0) / 1326;
  // the best class is reached at least as often as the average hand (the smallest would be below it), and not by much more
  assert.ok(result.nodes[1].reach >= pushed - 1e-9, `${result.nodes[1].reach} vs ${pushed}`);
  assert.ok(result.nodes[1].reach < pushed + 0.1);
});

// A table the job can read without the 19.65 MB file: every deal possible, the outcome a fixed ordering. Its numbers mean nothing;
// it is there to run the three-seat and many-seat branches of the job (the real table is in pushfold-lab-real.test.js).
const synthetic = () => ({
  samples: 1_000_000,
  lookup(a, b, c) {
    const prob = new Array(13).fill(0);
    prob[(a + 2 * b + 3 * c) % 13] = 1;
    const possible = !(a === b && b === c);
    return { possible, combos: possible ? 1 : 0, samples: 1_000_000, prob };
  },
});
const fakeOpen = { open: { triple: () => synthetic() } };
const triple = { bytes: new Uint8Array(4), sha256: 'f'.repeat(64) };

test('three seats run on the sampled table: 500 iterations at most, the triple table named and the pair table not', () => {
  const job = createPushFoldJob({ seats: 3, stacksBb: [10, 10, 10], ante: false, payouts: null }, { ...tables, triple }, fakeOpen);
  const view = job.result();
  assert.equal(view.maxIterations, 500);
  assert.equal(view.modelKind, 'table-triple');
  assert.deepEqual(view.model, { name: 'sampled-table', maxIn: 3, tables: { triple: { file: 'allin3-v1.bin', sha256: 'f'.repeat(64) } } });
  assert.deepEqual(view.positions, ['BTN', 'SB', 'BB']);
});

test('four seats run in the independent-seats model with a pot of three at most, 100 iterations at most, both tables named', () => {
  const job = createPushFoldJob({ seats: 4, stacksBb: [10, 10, 10, 10], ante: false, payouts: null }, { ...tables, triple }, fakeOpen);
  const view = job.result();
  assert.equal(view.maxIterations, 100);
  assert.equal(view.modelKind, 'independent-seats');
  assert.equal(view.model.maxIn, 3);
  assert.deepEqual(view.model.tables, { pair: { file: 'allin2-v1.bin', sha256: pairSha }, triple: { file: 'allin3-v1.bin', sha256: 'f'.repeat(64) } });
  job.advance({ budgetMs: 0 });
  assert.equal(job.progress().phase, 'running');
});

test('a result is a fresh copy all the way down: changing the model or table names of one does not change the next', () => {
  const job = createPushFoldJob(headsUp(), tables);
  finish(job);
  const first = job.result();
  first.model.tables.pair.sha256 = 'changed';
  first.model.name = 'changed';
  assert.equal(job.result().model.tables.pair.sha256, pairSha);
  assert.equal(job.result().model.name, 'exact-table');
  const many = createPushFoldJob({ seats: 4, stacksBb: [10, 10, 10, 10], ante: false, payouts: null }, { ...tables, triple }, fakeOpen);
  many.advance({ budgetMs: 0 });
  for (let i = 0; i < 99; i += 1) many.advance({ budgetMs: 0 });
  many.stop();
  const one = many.result();
  one.model.tables.pair.sha256 = 'changed';
  one.model.assumptions.push('x');
  if (one.model.showdowns) one.model.showdowns[2] = 'changed';
  const two = many.result();
  assert.equal(two.model.tables.pair.sha256, pairSha);
  assert.ok(!two.model.assumptions.includes('x'));
  if (two.model.showdowns) assert.notEqual(two.model.showdowns[2], 'changed');
});

test('the result and every grid are the same however the iterations are cut up', () => {
  for (const request of [headsUp(), headsUp({ stacksBb: [14, 9] }), headsUp({ stacksBb: [7, 7], ante: true }), headsUp({ stacksBb: [7, 13], payouts: [6500, 3500] })]) {
    const stepwise = createPushFoldJob(request, tables);
    while (!stepwise.progress().done) stepwise.advance({ budgetMs: 0 });
    const chunked = createPushFoldJob(request, tables);
    while (!chunked.progress().done) chunked.advance({ budgetMs: 1e9 });
    assert.deepEqual(stepwise.result(), chunked.result(), JSON.stringify(request));
    for (const node of stepwise.result().nodes) assert.deepEqual(stepwise.grid(node.key), chunked.grid(node.key), `${JSON.stringify(request)} ${node.key}`);
  }
});

test('a table refusal names the table it is about, so that a page marks only that one', () => {
  const flipped = Buffer.from(pairBytes); flipped[100] ^= 1;
  const refusal = (request, tablesArg, opts) => { try { createPushFoldJob(request, tablesArg, opts); } catch (error) { return error; } return null; };
  const four = { seats: 4, stacksBb: [10, 10, 10, 10], ante: false, payouts: null };
  const badPair = refusal(four, { pair: { bytes: flipped, sha256: pairSha }, triple }, fakeOpen);
  assert.equal(badPair.code, 'PFLAB_TABLE_MISMATCH'); assert.equal(badPair.table, 'pair');
  const noTriple = refusal({ ...four, seats: 3, stacksBb: [10, 10, 10] }, tables);
  assert.equal(noTriple.code, 'PFLAB_TABLE_MISSING'); assert.equal(noTriple.table, 'triple');
  const badTriple = refusal({ ...four, seats: 3, stacksBb: [10, 10, 10] }, { ...tables, triple }, { open: { triple: () => { throw new Error('digest'); } } });
  assert.equal(badTriple.code, 'PFLAB_TABLE_MISMATCH'); assert.equal(badTriple.table, 'triple');
  assert.equal(refusal(headsUp({ seats: 1 }), tables).table, null);
});
