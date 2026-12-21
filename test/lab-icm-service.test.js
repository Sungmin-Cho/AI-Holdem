// The large-field ICM and game-simulation routes of the lab (#472 PR-C): the service methods (tools/lab-service.js) and the
// HTTP routes (tools/drill-server.js) on a real store, with a slot that is a double (what the child computes is
// test/lab-icm-process.test.js's) and with the real slot in one case. What leaves goes through the gate; a measurement run
// that may be open locks it; a refusal that is derived from the request alone leaves the same way; the solve slot is not
// the computation's.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createLabService, icmReservedBytes } from '../tools/lab-service.js';
import { fgsRequest, fieldRequest } from '../tools/lab-icm-input.js';
import { startDrillServer } from '../tools/drill-server.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { estimateFieldIcm } from '../training/icm/field-icm.js';
import { createIcmSlot, ICM_LIMITS } from '../tools/lab-icm-slot.js';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const TOKEN = 'lab-icm-service-token';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const codeOf = async (promise) => { try { await promise; return null; } catch (error) { return error.code ?? String(error); } };
const FIELD = { players: 100, totalChips: 10000, table: { stacks: [300, 150, 80, 120, 60, 90], hero: 0 }, prizes: [3000, 2000, 1200, 800, 500, 300, 200, 100] };
const FGS = { stacks: [1000, 1000, 1000], prizes: [50, 30, 20], blinds: [{ sb: 50, bb: 100, ante: 0 }], button: 0, depth: 1, samples: 100, seed: 1 };
const writeSession = (store, session) => { fs.mkdirSync(path.join(store, '.training'), { recursive: true }); fs.writeFileSync(path.join(store, '.training', 'drill-session.json'), JSON.stringify(session)); };
const OPEN_RUN = { sessionId: '11111111-1111-4111-8111-111111111111', mode: 'assessment', queue: [{ questionId: 'q1' }, { questionId: 'q2' }], index: 1, pending: null, answers: [{ questionId: 'q1', action: 'fold' }] };

/** A slot that answers what it is told, as the real one's contract says (run, busy, unconfirmed, dispose). */
function doubleSlot(behaviour) {
  const calls = [];
  let disposed = 0;
  return { calls, disposed: () => disposed, busy: () => false, unconfirmed: () => false,
    async run(kind, request, options) { calls.push({ kind, request, options }); return behaviour(kind, request, options); },
    async dispose() { disposed += 1; } };
}
function lab(t, slot, options = {}) {
  const store = options.store ?? createOwnedTempDir('lab-icm-service');
  const service = createLabService({ storeDir: store, icmSlot: slot, ...options });
  t.after(() => service.dispose());
  return { store, service };
}
const sink = () => { const sent = []; const refused = []; const send = (payload) => sent.push(payload); send.refuse = (status, payload) => refused.push({ status, payload }); return { sent, refused, send }; };

test('a field computation is handed to the slot as a plain request, and its answer leaves through the gate once', async (t) => {
  const slot = doubleSlot((kind) => ({ result: { echo: kind }, limits: null }));
  const { service } = lab(t, slot);
  const out = sink();
  const payload = await service.fieldIcm({ ...FIELD, field: { model: 'spread', cv: 0.5 } }, out.send);
  assert.deepEqual(slot.calls.map((call) => call.kind), ['field']);
  assert.deepEqual(out.sent, [payload]);
  assert.equal(payload.fieldIcm.kind, 'field');
  // The request the slot gets is a copy made field by field, never the body itself.
  const body = { ...FIELD };
  await service.fieldIcm(body, sink().send);
  assert.notEqual(slot.calls[1].request, body);
  assert.notEqual(slot.calls[1].request.table, body.table);
  // Two models when no field model is named.
  assert.equal(slot.calls[1].kind, 'models');
  await service.fgs(FGS, sink().send);
  assert.equal(slot.calls[2].kind, 'fgs');
  await service.fgs({ ...FGS, decision: { hero: 1, hand: 'AKs', history: '' } }, sink().send);
  assert.equal(slot.calls[3].kind, 'fgsDecision');
  assert.equal(slot.calls[3].request.hand, 'AKs');
});

test('an input the service cannot read is LAB_ICM_INVALID before any slot is asked', async (t) => {
  const slot = doubleSlot(() => ({ result: {}, limits: null }));
  const { service } = lab(t, slot);
  for (const bad of [{ ...FIELD, players: 1.5 }, { ...FIELD, table: { stacks: 'x', hero: 0 } }, { ...FIELD, models: 'range', field: { model: 'spread' } }, { ...FIELD, table: null }]) {
    assert.equal(await codeOf(service.fieldIcm(bad, sink().send)), 'LAB_ICM_INVALID', JSON.stringify(bad).slice(0, 80));
  }
  assert.equal(await codeOf(service.fgs({ ...FGS, blinds: 'x' }, sink().send)), 'LAB_ICM_INVALID');
  assert.equal(slot.calls.length, 0);
});

test('nothing leaves while a measurement run may be open, for a result and for a refusal alike', async (t) => {
  const slot = doubleSlot((kind) => {
    if (kind === 'fgsDecision') throw Object.assign(new Error('x'), { code: 'LAB_FGS_UNREACHED', accepted: 3, attempts: 400 });
    return { result: { ok: 1 }, limits: null };
  });
  const { store, service } = lab(t, slot);
  writeSession(store, OPEN_RUN);
  const out = sink();
  assert.equal(await codeOf(service.fieldIcm(FIELD, out.send)), 'GRID_LOCKED');
  assert.equal(await codeOf(service.fgs(FGS, out.send)), 'GRID_LOCKED');
  assert.equal(await codeOf(service.fgs({ ...FGS, decision: { hero: 1, hand: '72o', history: '11' } }, out.send)), 'GRID_LOCKED');
  assert.deepEqual([out.sent.length, out.refused.length], [0, 0]);
});

test('a history that was not reached, and a stack outside the model, are refusals of 422 that carry their integer counts, gated the same', async (t) => {
  const slot = doubleSlot((kind, request) => {
    if (request.hand === 'bad') throw Object.assign(new Error('x'), { code: 'LAB_FGS_OUT_OF_RANGE' });
    throw Object.assign(new Error('x'), { code: 'LAB_FGS_UNREACHED', accepted: 28, attempts: 20000 });
  });
  const { service } = lab(t, slot);
  const out = sink();
  const decision = { hero: 1, hand: '72o', history: '11' };
  const a = await service.fgs({ ...FGS, decision }, out.send);
  assert.deepEqual(a, { refused: 'LAB_FGS_UNREACHED' });
  assert.deepEqual(out.refused[0], { status: 422, payload: { code: 'LAB_FGS_UNREACHED', detail: { accepted: 28, attempts: 20000 } } });
  await service.fgs({ ...FGS, decision: { ...decision, hand: 'bad' } }, out.send);
  assert.deepEqual(out.refused[1], { status: 422, payload: { code: 'LAB_FGS_OUT_OF_RANGE' } });
  assert.equal(out.sent.length, 0);
  // Without a way to refuse (a caller that gave only `send`) the code is thrown, through the gate and without the counts.
  const thrown = await service.fgs({ ...FGS, decision }, () => {}).catch((error) => error);
  assert.equal(thrown.code, 'LAB_FGS_UNREACHED');
  assert.deepEqual([thrown.accepted, thrown.attempts, /\d{2}/.test(thrown.message)], [undefined, undefined, false]);
});

test('review i1: a refusal that carries counts goes through the gate even for a caller that cannot take a refusal', async (t) => {
  const slot = doubleSlot(() => { throw Object.assign(new Error('x'), { code: 'LAB_FGS_UNREACHED', accepted: 28, attempts: 20000 }); });
  const { store, service } = lab(t, slot);
  writeSession(store, OPEN_RUN);
  const decision = { hero: 1, hand: '72o', history: '11' };
  const thrown = await service.fgs({ ...FGS, decision }, () => {}).catch((error) => error);
  assert.equal(thrown.code, 'GRID_LOCKED');
  assert.equal(thrown.accepted, undefined);
});

test('review i2: a policy refusal (out of range) is held back by the gate like the others, with or without a way to refuse', async (t) => {
  for (const code of ['LAB_FGS_OUT_OF_RANGE', 'LAB_FGS_UNREACHED']) {
    const slot = doubleSlot(() => { throw Object.assign(new Error('x'), { code, accepted: 1, attempts: 20000 }); });
    const { store, service } = lab(t, slot);
    writeSession(store, OPEN_RUN);
    const out = sink();
    const decision = { hero: 1, hand: '72o', history: '11' };
    assert.equal(await codeOf(service.fgs({ ...FGS, decision }, out.send)), 'GRID_LOCKED', code);
    assert.equal(await codeOf(service.fgs({ ...FGS, decision }, () => {})), 'GRID_LOCKED', code);
    assert.deepEqual([out.sent.length, out.refused.length], [0, 0], code);
  }
});

test('review i4: the service passes the client\'s hang-up test on to the slot', async (t) => {
  const slot = doubleSlot(() => ({ result: {}, limits: null }));
  const { service } = lab(t, slot);
  let hung = false;
  const out = sink();
  out.send.gone = () => hung;
  await service.fieldIcm(FIELD, out.send);
  const given = slot.calls[0].options.gone;
  assert.equal(typeof given, 'function');
  assert.equal(given(), false);
  hung = true;
  assert.equal(given(), true, 'the same test, not a copy of its first answer');
});

test('review i5: the deadlines of production are 30 seconds for the field computations and 90 for the game, as the page is told', async (t) => {
  assert.deepEqual([ICM_LIMITS.fieldMs, ICM_LIMITS.fgsMs], [30_000, 90_000]);
  const service = createLabService({ storeDir: createOwnedTempDir('lab-icm-service-limits'), icmSlot: doubleSlot(() => ({ result: {}, limits: null })) });
  t.after(() => service.dispose());
  assert.deepEqual(service.presets().fieldIcm, { fieldMs: 30_000, fgsMs: 90_000 });
});

test('review i2: the lab closes the large-field slot in the step it starts closing, before the solves are retired', async (t) => {
  const slot = doubleSlot(() => ({ result: {}, limits: null }));
  const service = createLabService({ storeDir: createOwnedTempDir('lab-icm-service-end'), icmSlot: slot });
  const closing = service.dispose();
  assert.equal(slot.disposed(), 1, 'asked in the same step');
  await closing;
});

test('review i1: the lab\'s end asks the large-field slot to end even when the push/fold thread could not be confirmed gone', async (t) => {
  const slot = doubleSlot(() => ({ result: {}, limits: null }));
  const pushFold = { live: () => null, clear: async () => {}, dispose: async () => { throw Object.assign(new Error('x'), { code: 'LAB_FAILED' }); } };
  const service = createLabService({ storeDir: createOwnedTempDir('lab-icm-service-end'), icmSlot: slot, pushFold });
  assert.equal(await codeOf(service.dispose()), 'LAB_FAILED');
  assert.equal(slot.disposed(), 1);
  // and the other way round: the push/fold thread is asked to end when the slot cannot be
  let asked = 0;
  const stuckSlot = { ...doubleSlot(() => ({})), async dispose() { throw Object.assign(new Error('x'), { code: 'LAB_FAILED' }); } };
  const pushFold2 = { live: () => null, clear: async () => {}, dispose: async () => { asked += 1; } };
  const second = createLabService({ storeDir: createOwnedTempDir('lab-icm-service-end'), icmSlot: stuckSlot, pushFold: pushFold2 });
  assert.equal(await codeOf(second.dispose()), 'LAB_FAILED');
  assert.equal(asked, 1);
});

test('what the slot says of itself (busy, stuck, timeout, too large, failed) is passed on; a client that hung up gets nothing', async (t) => {
  for (const code of ['LAB_BUSY', 'LAB_STUCK', 'LAB_TIMEOUT', 'LAB_TOO_LARGE', 'LAB_FAILED', 'LAB_ICM_LIMIT']) {
    const { service } = lab(t, doubleSlot(() => { throw Object.assign(new Error(code), { code }); }));
    assert.equal(await codeOf(service.fieldIcm(FIELD, sink().send)), code);
  }
  const { service } = lab(t, doubleSlot(() => null));
  const out = sink();
  assert.equal(await codeOf(service.fieldIcm(FIELD, out.send)), 'CLIENT_GONE');
  assert.equal(out.sent.length, 0);
});

test('the lab\'s end ends the slot; a closed lab refuses', async (t) => {
  const slot = doubleSlot(() => ({ result: {}, limits: null }));
  const store = createOwnedTempDir('lab-icm-service');
  const service = createLabService({ storeDir: store, icmSlot: slot });
  await service.dispose();
  assert.equal(slot.disposed(), 1);
  assert.equal(await codeOf(service.fieldIcm(FIELD, sink().send)), 'LAB_NOT_FOUND');
});

const post = async (handle, route, body) => {
  const response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/${route}`, { method: 'POST', headers: { 'x-drill-token': TOKEN, 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify(body) });
  return [response.status, await response.json()];
};

// A body past the cap is refused from its declared length, before it is read: the request declares the size and sends none,
// as the drill server's own 413 test does (a client that writes the whole body races the server closing the socket, and fails on Windows).
const declaredPost = (handle, route, length) => new Promise((resolve, reject) => {
  const request = http.request({ hostname: '127.0.0.1', port: handle.port, method: 'POST', path: `/api/lab/${route}`, headers: { 'x-drill-token': TOKEN, 'content-type': 'application/json', 'content-length': String(length), connection: 'close' } }, (incoming) => {
    const chunks = [];
    incoming.on('data', (chunk) => chunks.push(chunk));
    incoming.on('end', () => resolve([incoming.statusCode, JSON.parse(Buffer.concat(chunks).toString('utf8'))]));
  });
  request.on('error', reject);
  request.end();
});

test('over HTTP: the routes answer with the real child, refuse shapes, and map the codes', async (t) => {
  const store = createOwnedTempDir('lab-icm-service-http');
  const service = createLabService({ storeDir: store });
  const handle = await startDrillServer({ storeDir: store, token: TOKEN, labService: service });
  t.after(async () => { await handle.close(); await service.dispose(); });
  const [status, body] = await post(handle, 'field-icm', FIELD);
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  // With no field model named, the two models are asked: both answers and the range between them.
  assert.equal(body.fieldIcm.kind, 'models');
  assert.equal(body.fieldIcm.equal.seats.length, FIELD.table.stacks.length);
  assert.equal(body.fieldIcm.modelRange.length, FIELD.table.stacks.length);
  // One model named: the plain estimator's answer, value for value.
  const [oneStatus, one] = await post(handle, 'field-icm', { ...FIELD, field: { model: 'equal' } });
  assert.equal(oneStatus, 200, JSON.stringify(one));
  assert.deepEqual(one.fieldIcm.seats, estimateFieldIcm({ ...FIELD, field: { model: 'equal' } }).seats);
  // A shape that is wrong is USAGE; a meaning that is wrong is LAB_ICM_INVALID with the module's sentence.
  assert.equal((await post(handle, 'field-icm', { ...FIELD, extra: 1 }))[1].code, 'USAGE');
  assert.equal((await post(handle, 'field-icm', { players: 1 }))[1].code, 'USAGE');
  const [invalidStatus, invalid] = await post(handle, 'field-icm', { ...FIELD, players: 3 });
  assert.deepEqual([invalidStatus, invalid.code, typeof invalid.detail], [400, 'LAB_ICM_INVALID', 'string']);
  // A history that is not reached: 422 with the integer counts.
  const [unreachedStatus, unreached] = await post(handle, 'fgs', { stacks: [2400, 2400, 2400, 2400], prizes: [50, 30, 20], blinds: [{ sb: 50, bb: 100, ante: 0 }], button: 0, depth: 1, samples: 100, seed: 14,
    decision: { hero: 1, hand: '72o', history: '11' } });
  assert.equal(unreachedStatus, 422);
  assert.equal(unreached.code, 'LAB_FGS_UNREACHED');
  assert.ok(Number.isSafeInteger(unreached.detail.accepted) && Number.isSafeInteger(unreached.detail.attempts));
  // A measurement run that may be open: nothing of either.
  writeSession(store, OPEN_RUN);
  assert.equal((await post(handle, 'field-icm', FIELD))[1].code, 'GRID_LOCKED');
  assert.equal((await post(handle, 'fgs', FGS))[1].code, 'GRID_LOCKED');
});

// ---- the solve slot is not the computation's --------------------------------------------------------------------------
const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' };
const TURN = { ...RIVER, street: 'turn', turnLine: undefined, board: ['Ks', '9d', '4c', '7h'], tree: 'standard' };
const training = (store) => { const dir = path.join(store, '.training'); return fs.existsSync(dir) ? fs.readdirSync(dir).sort().map((name) => [name, fs.statSync(path.join(dir, name)).size]) : []; };
const finished = async (service, id) => {
  let progress = service.status(id);
  for (let k = 0; progress.state === 'running'; k += 1) { assert.ok(k < 4000, 'the solve finishes'); await sleep(15); progress = service.status(id); }
  return progress;
};

test('a large-field computation while a solve runs: the solve is not asked, kept, replaced or ended, and nothing was written', async (t) => {
  const store = createOwnedTempDir('lab-icm-with-solve');
  const service = createLabService({ storeDir: store });
  t.after(() => service.dispose());
  const spot = await service.spot(RIVER, () => {});
  const first = await service.solve({ spotId: spot.spotId, iterations: 60 });
  const done = await finished(service, first.solveId);
  const filesBefore = training(store);
  // A second solve is running (the solve slot is taken) while a computation is asked and answered.
  const turn = await service.spot(TURN, () => {});
  const running = await service.solve({ spotId: turn.spotId, iterations: 100000, replace: first.solveId });
  assert.equal(running.state, 'running');
  const sent = [];
  const send = (payload) => sent.push(payload);
  send.refuse = () => assert.fail('no refusal');
  await service.fieldIcm(FIELD, send);
  await service.fgs(FGS, send);
  assert.equal(sent.length, 2, 'both answered');
  assert.equal(sent[0].fieldIcm.kind, 'models');
  assert.equal(sent[1].fgs.kind, 'fgs');
  assert.equal(service.status(running.solveId).state, 'running', 'the solve was not ended or waited for');
  assert.equal(await codeOf(service.solve({ spotId: spot.spotId })), 'LAB_OCCUPIED', 'the solve slot is still the solve\'s');
  await service.stop(running.solveId);
  await finished(service, running.solveId);
  // Nothing of the lab's records or files was written by the computations.
  assert.deepEqual(training(store).map(([name]) => name), filesBefore.map(([name]) => name));
});

test('what the slot says (timeout, failure, stuck, busy) while a solve runs leaves the solve and the next computation alone', async (t) => {
  for (const code of ['LAB_TIMEOUT', 'LAB_FAILED', 'LAB_STUCK', 'LAB_BUSY']) {
    let n = 0;
    const slot = doubleSlot(async () => { n += 1; if (n === 1) { const error = new Error(code); error.code = code; throw error; } return { result: { kind: 'fake' }, limits: {} }; });
    const { service } = lab(t, slot);
    const spot = await service.spot(RIVER, () => {});
    const running = await service.solve({ spotId: spot.spotId, iterations: 100000 });
    const sink1 = sink();
    assert.equal(await codeOf(service.fieldIcm(FIELD, sink1.send)), code);
    assert.equal(sink1.sent.length, 0);
    assert.equal(service.status(running.solveId).state, 'running', `${code}: the solve runs on`);
    const sink2 = sink();
    await service.fieldIcm(FIELD, sink2.send);
    assert.equal(sink2.sent.length, 1, `${code}: the next computation is answered`);
    await service.stop(running.solveId);
    await finished(service, running.solveId);
  }
});

test('the default slot is built from the service\'s own memory view, and a slot given to the service is the one that ends with it', async (t) => {
  const slot = createIcmSlot({ physical: () => 64 * 1024 ** 3 });
  const service = createLabService({ storeDir: createOwnedTempDir('lab-icm-own-slot'), icmSlot: slot });
  const sent = [];
  const send = (payload) => sent.push(payload);
  send.refuse = () => assert.fail('no refusal');
  await service.fieldIcm(FIELD, send);
  assert.equal(sent.length, 1);
  await service.dispose();
  assert.equal(slot.busy(), false);
  assert.equal(await codeOf(service.fieldIcm(FIELD, send)), 'LAB_NOT_FOUND');
});

test('the answer and the refusal that carries counts are handed over while the drill lock is held, and the store is unchanged after', async (t) => {
  const store = createOwnedTempDir('lab-icm-lock-held');
  const slot = doubleSlot(async (kind) => {
    if (kind === 'fgsDecision') { const error = new Error('x'); error.code = 'LAB_FGS_UNREACHED'; error.accepted = 3; error.attempts = 9; throw error; }
    return { result: { marker: 1 }, limits: {} };
  });
  const { service } = lab(t, slot, { store });
  const held = () => fs.existsSync(path.join(store, '.training', 'drill.lock.d'));
  const seen = [];
  const send = (payload) => seen.push(['send', held(), payload.fieldIcm.marker]);
  send.refuse = (status, payload) => seen.push(['refuse', held(), status, payload.code]);
  await service.fieldIcm(FIELD, send);
  await service.fgs({ ...FGS, decision: { hero: 1, hand: 'AKs', history: '1' } }, send);
  assert.deepEqual(seen, [['send', true, 1], ['refuse', true, 422, 'LAB_FGS_UNREACHED']]);
  assert.equal(held(), false, 'and let go after');
});

test('the memory the large-field slot leaves to the lab\'s other solves is the larger of a CFR solve and the push/fold worker, and the push/fold tables', async (t) => {
  const MIB = 1024 ** 2;
  const worker = icmReservedBytes(0);
  // The push/fold thread's whole share, derived by hand: a heap bound of 128 MiB with the headroom 2 its solve may be given (256), the young
  // generation 32, the typed arrays outside the heap 768; and the two all-in tables (about 18.85 MiB) it reads whole.
  assert.ok(worker / MIB > 1074 && worker / MIB < 1076, `1056 MiB of thread and about 18.85 MiB of tables, not ${worker / MIB}`);
  assert.ok(icmReservedBytes(10 * 1024 ** 3) > 10 * 1024 ** 3, 'the tables come on top');
  assert.equal(icmReservedBytes(1), icmReservedBytes(0), 'the worker\'s share is what counts when a CFR solve is smaller');
  // Through the service: a field computation needs 256 + 100 + 32 MiB of headroom beside what the other solves may take.
  const sentOf = async (physicalMb, cfr) => {
    const service = createLabService({ storeDir: createOwnedTempDir('lab-icm-reserved'), memory: () => cfr, icmMachine: { physical: () => physicalMb * MIB, constrained: () => 0 } });
    t.after(() => service.dispose());
    const sent = [];
    const send = (payload) => sent.push(payload);
    send.refuse = () => assert.fail('no refusal');
    try { await service.fieldIcm(FIELD, send); return sent.length; } catch (error) { return error.code; }
  };
  const need = Math.ceil(icmReservedBytes(0) / MIB) + 388;
  assert.equal(await sentOf(2 * need, 0), 1, 'just enough headroom');
  assert.equal(await sentOf(2 * (need - 2), 0), 'LAB_TOO_LARGE', 'a little less');
  // a CFR budget above the push/fold worker is what counts then
  assert.equal(await sentOf(2 * need, 4 * 1024 ** 3), 'LAB_TOO_LARGE');
});

test('the request is read field by field into a new plain object, with the sizes the routes admit and no more', () => {
  const kind = (fn, body) => { try { fn(body); return null; } catch (error) { return error.code; } };
  const read = fieldRequest({ ...FIELD, samples: 500, seed: 7, field: { model: 'groups', groups: [{ count: 10, stack: 20 }] }, models: 'one' });
  assert.deepEqual(read, { kind: 'field', request: { ...FIELD, samples: 500, seed: 7, field: { model: 'groups', groups: [{ count: 10, stack: 20 }] } } });
  assert.notEqual(read.request.table, FIELD.table, 'a new object');
  assert.equal(fieldRequest(FIELD).kind, 'models');
  assert.equal(fieldRequest({ ...FIELD, field: { model: 'equal' } }).kind, 'field');
  assert.equal(kind(fieldRequest, { ...FIELD, field: { model: 'equal' }, models: 'range' }), 'LAB_ICM_INVALID');
  assert.equal(kind(fieldRequest, { ...FIELD, models: 'both' }), 'LAB_ICM_INVALID');
  // sizes: nine stacks and 10,000 prizes pass, one more does not
  const nine = Array.from({ length: 9 }, (_, i) => 100 + i);
  assert.equal(kind(fieldRequest, { ...FIELD, table: { stacks: nine, hero: 0 } }), null);
  assert.equal(kind(fieldRequest, { ...FIELD, table: { stacks: [...nine, 1], hero: 0 } }), 'LAB_ICM_INVALID');
  assert.equal(kind(fieldRequest, { ...FIELD, prizes: Array.from({ length: 10000 }, () => 1) }), null);
  assert.equal(kind(fieldRequest, { ...FIELD, prizes: Array.from({ length: 10001 }, () => 1) }), 'LAB_ICM_INVALID');
  assert.equal(kind(fieldRequest, { ...FIELD, totalChips: Infinity }), 'LAB_ICM_INVALID');
  assert.equal(kind(fieldRequest, { ...FIELD, totalChips: '10' }), 'LAB_ICM_INVALID');
  assert.equal(kind(fieldRequest, { ...FIELD, players: 1.5 }), 'LAB_ICM_INVALID');
  assert.equal(kind(fieldRequest, { ...FIELD, field: { model: 'x'.repeat(17) } }), 'LAB_ICM_INVALID');
  const game = fgsRequest({ ...FGS, maxSolves: 50, decision: { hero: 1, hand: 'AKs', history: '1' } });
  assert.deepEqual(game, { kind: 'fgsDecision', request: { stacks: FGS.stacks, prizes: FGS.prizes, blinds: FGS.blinds, button: 0, depth: 1, samples: 100, seed: 1, maxSolves: 50, hero: 1, hand: 'AKs', history: '1' } });
  assert.equal(fgsRequest(FGS).kind, 'fgs');
  assert.equal(kind(fgsRequest, { ...FGS, blinds: Array.from({ length: 64 }, () => ({ sb: 1, bb: 2, ante: 0 })) }), null);
  assert.equal(kind(fgsRequest, { ...FGS, blinds: Array.from({ length: 65 }, () => ({ sb: 1, bb: 2, ante: 0 })) }), 'LAB_ICM_INVALID');
  assert.equal(kind(fgsRequest, { ...FGS, stacks: [1000, NaN, 1000] }), 'LAB_ICM_INVALID');
  assert.equal(kind(fgsRequest, { ...FGS, decision: { hero: 1, hand: 'x'.repeat(9), history: '' } }), 'LAB_ICM_INVALID');
  assert.equal(kind(fgsRequest, { ...FGS, decision: { hero: 1, hand: 'AKs', history: '1'.repeat(17) } }), 'LAB_ICM_INVALID');
});

test('over HTTP the body of a longest prize list passes, a body past the cap is refused before the slot, and every code of the lab has its status', async (t) => {
  const store = createOwnedTempDir('lab-icm-service-body');
  const slot = doubleSlot(async (kind, request) => ({ result: { prizes: request.prizes.length }, limits: null }));
  const service = createLabService({ storeDir: store, icmSlot: slot });
  const handle = await startDrillServer({ storeDir: store, token: TOKEN, labService: service });
  t.after(async () => { await handle.close(); await service.dispose(); });
  const [status, body] = await post(handle, 'field-icm', { ...FIELD, prizes: Array.from({ length: 10000 }, () => 1) });
  assert.deepEqual([status, body.fieldIcm?.prizes], [200, 10000]);
  // a large guaranteed prize is a valid request (what the numbers may be is the estimators' to say), a prize that is not a number is not
  const F = 2 ** 45;
  const [large] = await post(handle, 'field-icm', { players: 10, totalChips: 1000008, table: { stacks: [500000, 500000], hero: 0 }, prizes: [F + 1, F + 1, F, F, F, F, F, F, F, F] });
  assert.equal(large, 200);
  assert.equal((await post(handle, 'field-icm', { ...FIELD, prizes: [3000, -1] }))[1].code, 'USAGE');
  assert.equal((await post(handle, 'fgs', { ...FGS, prizes: [60, 'x'] }))[1].code, 'USAGE');
  // the game's stacks are a list of finite numbers (the unit of a large payout list is not a chip count), one seat for depth 0, any size the estimator allows
  assert.equal((await post(handle, 'fgs', { ...FGS, stacks: [2e9, 2e9], prizes: [100], blinds: [{ sb: 1e8, bb: 2e8, ante: 0 }] }))[0], 200);
  assert.equal((await post(handle, 'fgs', { ...FGS, stacks: [15], prizes: [100], depth: 0 }))[0], 200);
  assert.equal((await post(handle, 'fgs', { ...FGS, stacks: [] }))[1].code, 'USAGE');
  assert.equal((await post(handle, 'fgs', { ...FGS, stacks: Array.from({ length: 10 }, () => 1000) }))[1].code, 'USAGE');
  const calls = slot.calls.length;
  const [big, refused] = await declaredPost(handle, 'field-icm', 200 * 1024);
  assert.deepEqual([big, refused.code], [413, 'PAYLOAD_TOO_LARGE']);
  assert.equal(slot.calls.length, calls, 'the slot was not asked');
  // sizes and kinds the shape check refuses before anything is read (USAGE), a meaning it leaves to the service
  const usage = async (change) => (await post(handle, 'field-icm', { ...FIELD, ...change }))[1].code;
  assert.equal(await usage({ prizes: Array.from({ length: 10001 }, () => 1) }), 'USAGE');
  assert.equal(await usage({ models: 'both' }), 'USAGE');
  assert.equal((await post(handle, 'fgs', { ...FGS, blinds: Array.from({ length: 65 }, () => ({ sb: 1, bb: 2, ante: 0 })) }))[1].code, 'USAGE');
  // the sentence of a refusal reaches the page only as printable text of a size the page can show
  for (const [detail, shown] of [['players must be at least 10', true], ['two\nlines', false], ['x'.repeat(201), false], ['', false], ['caf\u00e9', false]]) {
    const failing = doubleSlot(async () => { const error = new Error('x'); error.code = 'LAB_ICM_INVALID'; error.detail = detail; throw error; });
    const one = createLabService({ storeDir: createOwnedTempDir('lab-icm-service-detail'), icmSlot: failing });
    const server = await startDrillServer({ storeDir: store, token: TOKEN, labService: one });
    const [got, answer] = await post(server, 'field-icm', FIELD);
    assert.deepEqual([got, answer.detail !== undefined], [400, shown], JSON.stringify(detail));
    await server.close();
    await one.dispose();
  }
  // each code the slot can give has its own status and is not turned into a server fault
  for (const [code, expected] of [['LAB_TIMEOUT', 504], ['LAB_BUSY', 429], ['LAB_TOO_LARGE', 413], ['LAB_FAILED', 500], ['LAB_STUCK', 503], ['LAB_ICM_LIMIT', 413]]) {
    const failing = doubleSlot(async () => { const error = new Error(code); error.code = code; throw error; });
    const one = createLabService({ storeDir: createOwnedTempDir('lab-icm-service-codes'), icmSlot: failing });
    const server = await startDrillServer({ storeDir: store, token: TOKEN, labService: one });
    const [got, answer] = await post(server, 'field-icm', FIELD);
    assert.deepEqual([got, answer.code], [expected, code]);
    await server.close();
    await one.dispose();
  }
});
