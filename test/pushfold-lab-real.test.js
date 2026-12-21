// #413 PR-C: the lab's solve job on the real three-seat table (local only: the table is not committed). PF_ALLIN3_FILE names it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createPushFoldJob } from '../training/pushfold/pf-lab-job.js';

const FILE = process.env.PF_ALLIN3_FILE;
const skip = FILE ? false : 'PF_ALLIN3_FILE is not set';
const read = (name) => fs.readFileSync(new URL(`../training/data/${name}`, import.meta.url));
const digest = (name) => fs.readFileSync(new URL(`../training/data/${name}`, import.meta.url), 'utf8').split(/\s+/)[0];
const tables = () => ({
  pair: { bytes: read('allin2-v1.bin'), sha256: digest('allin2-v1.sha256') },
  triple: { bytes: fs.readFileSync(FILE), sha256: digest('allin3-v1.sha256') },
});
const finish = (job) => { while (!job.progress().done) job.advance({ budgetMs: 1000 }); return job.result(); };

test('three seats at 12 BB with 50/30/20 prizes: converged, named as the sampled table, and the claim holds', { skip, timeout: 300_000 }, () => {
  const result = finish(createPushFoldJob({ seats: 3, stacksBb: [12, 12, 12], ante: false, payouts: 'sng-50-30-20' }, tables()));
  assert.equal(result.modelKind, 'table-triple');
  assert.equal(result.model.name, 'sampled-table');
  assert.deepEqual(Object.keys(result.model.tables), ['triple']);
  assert.equal(result.converged, true);
  assert.equal(result.claim, true);
  assert.ok(result.tableStdErrBound > 0);
  assert.deepEqual(result.positions, ['BTN', 'SB', 'BB']);
});

test('four seats at 15 BB: the independent-seats model with the pot cap, naming both tables', { skip, timeout: 300_000 }, () => {
  const result = finish(createPushFoldJob({ seats: 4, stacksBb: [15, 15, 15, 15], ante: false, payouts: null }, tables()));
  assert.equal(result.modelKind, 'independent-seats');
  assert.equal(result.model.name, 'independent-seats');
  assert.equal(result.model.maxIn, 3);
  assert.deepEqual(Object.keys(result.model.tables).sort(), ['pair', 'triple']);
  assert.equal(result.converged, true);
  assert.ok(result.maxGain <= 0.01);
  assert.equal(result.claim, true);
});

test('six seats with an ante and unequal stacks: converged within the lab\'s iteration cap', { skip, timeout: 600_000 }, () => {
  const result = finish(createPushFoldJob({ seats: 6, stacksBb: [8, 12, 20, 15, 10, 25], ante: true, payouts: null }, tables()));
  assert.equal(result.converged, true);
  assert.ok(result.iterations <= result.maxIterations);
  assert.ok(result.maxGain <= 0.01);
  const names = result.nodes.map((n) => `${n.position}:${n.kind}`);
  assert.ok(names.includes('UTG:push') && names.includes('BB:call'));
});

test('a table that is not the committed one is refused before anything is solved', { skip }, () => {
  const bad = tables();
  const flipped = Buffer.from(bad.triple.bytes); flipped[1000] ^= 1; bad.triple.bytes = flipped;
  assert.throws(() => createPushFoldJob({ seats: 3, stacksBb: [10, 10, 10], ante: false, payouts: null }, bad), (e) => e.code === 'PFLAB_TABLE_MISMATCH');
});
