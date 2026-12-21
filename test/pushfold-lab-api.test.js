// #413 PR-C: the ICM calculator and the push/fold solve over HTTP (tools/drill-server.js): routes, validation, error codes, the
// capability and the presets, with a real heads-up solve in a real thread.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startDrillServer } from '../tools/drill-server.js';
import { createLabService } from '../tools/lab-service.js';
import { createPushFoldLab } from '../tools/pushfold-lab-service.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const TOKEN = 'pushfold-api-token';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const HEADS_UP = { seats: 2, stacksBb: [10, 10], ante: false, payouts: null };

async function serve(t, { tripleThere = false } = {}) {
  const storeDir = createOwnedTempDir('pushfold-api');
  // (one empty folder for both the manager and the presets: what a developer's own cache holds does not matter)
  const tablesDir = createOwnedTempDir('pushfold-api-tables');
  const pushFold = createPushFoldLab({ tablesDir, statusOf: () => ({ pair: 'present', triple: tripleThere ? 'present' : 'missing', tripleFile: 'allin3-v1.bin', build: [] }), load: () => undefined });
  const labService = createLabService({ storeDir, pushFold, pushFoldTablesDir: tablesDir });
  const handle = await startDrillServer({ storeDir, token: TOKEN, labService });
  t.after(async () => { await handle.close(); });
  const call = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${handle.port}${route}`, { method, headers: { 'x-drill-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const json = await response.json();
    return { status: response.status, ...json };
  };
  return { storeDir, call, port: handle.port };
}

test('the capability, the presets and every route of push/fold and ICM are behind the study token', async (t) => {
  const { call } = await serve(t);
  assert.equal((await call('GET', '/api/health')).capabilities.pushFoldLab, 1);
  const presets = await call('GET', '/api/lab/presets');
  assert.equal(presets.pushFold.tables.pair, 'present');
  assert.equal(presets.pushFold.tables.triple, 'missing');
  const { port } = await serve(t);
  for (const [method, route, body] of [['POST', '/api/lab/icm', { stacks: [70, 30], payouts: 'winner-take-all' }], ['POST', '/api/lab/pushfold-solve', HEADS_UP],
    ['GET', `/api/lab/pushfold-solve?id=${'a'.repeat(24)}`], ['POST', '/api/lab/pushfold-node', { id: 'a'.repeat(24), key: '0:' }], ['POST', '/api/lab/pushfold-stop', { id: 'a'.repeat(24) }]]) {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    assert.equal(response.status, 401, route);
  }
});

test('the calculator answers over HTTP and refuses what it cannot compute', async (t) => {
  const { call } = await serve(t);
  const ok = await call('POST', '/api/lab/icm', { stacks: [70, 30], payouts: [6500, 3500] });
  assert.equal(ok.status, 200);
  assert.equal(ok.icm.seats.length, 2);
  assert.equal((await call('POST', '/api/lab/icm', { stacks: [70, 30], payouts: [6500, 3500, 100] })).code, 'PAYOUTS_INVALID');
  assert.equal((await call('POST', '/api/lab/icm', { stacks: [70.5, 30], payouts: [6500, 3500] })).code, 'ICM_INVALID');
  assert.equal((await call('POST', '/api/lab/icm', { stacks: [70], payouts: 'winner-take-all' })).code, 'USAGE');
  assert.equal((await call('POST', '/api/lab/icm', { stacks: [70, 30], payouts: 'x', extra: 1 })).code, 'USAGE');
  assert.equal((await call('POST', '/api/lab/icm', { stacks: [70, 30] })).code, 'USAGE');
});

test('a heads-up solve over HTTP: start, progress, the result and a grid through the gate, a stop, and a replaced solve', async (t) => {
  const { call, storeDir } = await serve(t);
  const started = await call('POST', '/api/lab/pushfold-solve', HEADS_UP);
  assert.equal(started.status, 200);
  const id = started.pushfold.id;
  assert.match(id, /^[0-9a-f]{24}$/);
  let status;
  for (let k = 0; k < 600; k += 1) {
    status = await call('GET', `/api/lab/pushfold-solve?id=${id}`);
    if (status.pushfold.done) break;
    await sleep(50);
  }
  assert.equal(status.pushfold.done, true);
  assert.equal(status.result.claim, true);
  const grid = await call('POST', '/api/lab/pushfold-node', { id, key: status.result.nodes[0].key });
  assert.equal(grid.grid.rows.length, 13);
  assert.equal((await call('POST', '/api/lab/pushfold-node', { id, key: 'nonsense' })).code, 'PFLAB_INVALID');
  // A start that does not name the live solve does not take its place; naming it does.
  assert.equal((await call('POST', '/api/lab/pushfold-solve', HEADS_UP)).code, 'LAB_OCCUPIED');
  const next = await call('POST', '/api/lab/pushfold-solve', { ...HEADS_UP, replace: id });
  assert.equal(next.status, 200);
  assert.equal((await call('GET', `/api/lab/pushfold-solve?id=${id}`)).code, 'LAB_NOT_FOUND');
  const stopped = await call('POST', '/api/lab/pushfold-stop', { id: next.pushfold.id });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.pushfold.id, next.pushfold.id);
  // Nothing was written into the store: no chart view, no trainer record.
  assert.equal(fs.existsSync(path.join(storeDir, '.training', 'grid-exposure-log.json')), false);
  assert.equal(fs.existsSync(path.join(storeDir, '.training', 'lab-trainer.json')), false);
});

test('refusals have their codes: a shape, an unknown id, a missing table (naming it) and a request that is not one', async (t) => {
  const { call } = await serve(t);
  assert.deepEqual([(await call('POST', '/api/lab/pushfold-solve', { ...HEADS_UP, stacksBb: [10, 99] })).code, (await call('POST', '/api/lab/pushfold-solve', { ...HEADS_UP, seats: 12 })).code], ['PFLAB_INVALID', 'USAGE']);
  assert.equal((await call('POST', '/api/lab/pushfold-solve', { ...HEADS_UP, stacksBb: [10, 4] })).code, 'PFLAB_INVALID');
  const missing = await call('POST', '/api/lab/pushfold-solve', { seats: 3, stacksBb: [10, 10, 10], ante: false, payouts: null });
  assert.equal(missing.status, 409);
  assert.equal(missing.code, 'PFLAB_TABLE_MISSING');
  assert.equal(missing.table, 'triple');
  assert.equal((await call('GET', `/api/lab/pushfold-solve?id=${'a'.repeat(24)}`)).code, 'LAB_NOT_FOUND');
  assert.equal((await call('GET', '/api/lab/pushfold-solve?id=zz')).code, 'USAGE');
  assert.equal((await call('POST', '/api/lab/pushfold-stop', { id: 'a'.repeat(24) })).code, 'LAB_NOT_FOUND');
  assert.equal((await call('POST', '/api/lab/pushfold-node', { id: 'a'.repeat(24), key: '0:' })).code, 'LAB_NOT_FOUND');
});
