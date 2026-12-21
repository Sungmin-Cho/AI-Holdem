// The child and the slot of the lab's large-field ICM and game-simulation computations (tools/lab-icm-child.js, -serve.js,
// -compute.js, -slot.js): one computation per child, one at a time, a deadline from the slot taking the computation, the
// heap limit the service chose, a child that ends when its parent does, and a slot that opens only once the child's end
// is seen (design 15.4). Every child started here ends by itself after a while (MORTAL).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { admitHeapMb, createIcmSlot, ICM_LIMITS } from '../tools/lab-icm-slot.js';
import { CHILD_FLAG, CHILD_PROTOCOL, startLabSolver } from '../tools/lab-solver-process.js';
import { createOutbox } from '../tools/lab-icm-serve.js';
import { estimateFieldIcm, estimateFieldModels } from '../training/icm/field-icm.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const BOUND_MS = 20_000;
const MORTAL_MS = 90_000;
const tool = (name) => new URL(`../tools/${name}`, import.meta.url).href;
const folder = createOwnedTempDir('lab-icm-process');
let files = 0;
const script = (text) => { files += 1; const file = path.join(folder, `script-${files}.mjs`); fs.writeFileSync(file, text); return pathToFileURL(file); };
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const alive = (pid) => {
  assert.equal(typeof pid, 'number', 'a child that was started');
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
};
async function goneWithin(pid, ms = BOUND_MS) {
  const start = performance.now();
  while (alive(pid)) { if (performance.now() - start > ms) return null; await sleep(10); }
  return performance.now() - start;
}
const codeOf = async (promise) => { try { await promise; } catch (error) { return error; } return null; };

// A computing thread that never answers (a thread with nothing to wait for would end, and say so).
const HANG = 'setInterval(() => {}, 1000); await new Promise(() => {});';
/** A child whose computing thread is `thread` (source; it runs where the product's thread would, with its workerData). */
const childWith = (thread, { watch = null, after: more = '' } = {}) => {
  const compute = script(`import { workerData } from 'node:worker_threads'; if (workerData?.icmCompute) { ${thread} }`);
  return script(`
    setTimeout(() => process.kill(process.pid, 'SIGKILL'), ${MORTAL_MS});
    const { serveLabIcm } = await import(${JSON.stringify(tool('lab-icm-serve.js'))});
    serveLabIcm({ heap: { min: 64, max: 4096 }, compute: new URL(${JSON.stringify(compute.href)})${watch ? `, watch: new URL(${JSON.stringify(watch.href)})` : ''} });
    ${more}`);
};
/** A slot whose children are noted (`made`), with deadlines and the heap limits of the test. */
function slotWith({ file, limits = {}, ...rest } = {}) {
  const made = [];
  const slot = createIcmSlot({
    file,
    start: (options) => { const solver = startLabSolver(options); made.push(solver); return solver; },
    physical: () => 64 * 1024 ** 3,
    limits: { ...ICM_LIMITS, ...limits },
    ...rest,
  });
  return { slot, made };
}
const FIELD = { players: 100, totalChips: 10000, table: { stacks: [300, 150, 80, 120, 60, 90], hero: 0 }, prizes: [3000, 2000, 1200, 800, 500, 300, 200, 100] };
const FGS = { stacks: [1000, 1000, 1000], button: 0, depth: 1, prizes: [50, 30, 20], samples: 100, seed: 1, blinds: [{ sb: 50, bb: 100, ante: 0 }] };

test('the four computations run in a child of their own and answer what the modules answer; the slot opens once the child is gone', async () => {
  const { slot, made } = slotWith();
  const direct = estimateFieldIcm(FIELD);
  const one = await slot.run('field', FIELD);
  assert.deepEqual(one.result, direct);
  assert.equal(one.limits.maxOldGenerationSizeMb, 256, 'the thread had the limit the service chose');
  assert.equal(one.limits.maxYoungGenerationSizeMb, 32, 'and a young generation of its own, small');
  const pid = await made[0].childPid;
  assert.notEqual(pid, process.pid);
  assert.notEqual(await goneWithin(pid), null, 'the first child is gone before the next computation');
  const models = await slot.run('models', FIELD);
  assert.deepEqual(models.result, estimateFieldModels(FIELD));
  const game = await slot.run('fgs', FGS);
  assert.equal(game.result.depth, 1);
  assert.equal(game.limits.maxOldGenerationSizeMb, 768);
  const decision = await slot.run('fgsDecision', { ...FGS, stacks: [2, 1, 2], blinds: [{ sb: 1, bb: 2, ante: 0 }], hero: 0, hand: '72o', history: '' });
  assert.equal(decision.result.heroOutside, true);
  assert.equal(made.length, 4, 'a new child for each computation');
  assert.equal(new Set(await Promise.all(made.map((solver) => solver.childPid))).size, 4);
  assert.equal(slot.busy(), false);
  await slot.dispose();
});

test('what a module refuses is a coded error with the module\'s sentence; the unreachable history carries its integer counts', async () => {
  const { slot } = slotWith();
  const invalid = await codeOf(slot.run('field', { ...FIELD, players: 3 }));
  assert.equal(invalid.code, 'LAB_ICM_INVALID');
  assert.match(invalid.detail, /players/i);
  const limit = await codeOf(slot.run('field', { ...FIELD, players: 10000, totalChips: 1e7, prizes: Array.from({ length: 10000 }, (_, k) => 10000 - k), field: { model: 'spread', cv: 1 }, samples: 2_000_000 }));
  assert.equal(limit.code, 'LAB_ICM_LIMIT');
  const range = await codeOf(slot.run('fgs', { ...FGS, stacks: [1000, 1000, 1000], blinds: [{ sb: 50, bb: 100, ante: 0 }], button: 0, depth: 1, samples: 100, seed: 1, prizes: [50, 30, 20], ...{ stacks: [1000, 200000, 1000] } }));
  assert.equal(range.code, 'LAB_FGS_OUT_OF_RANGE');
  const unreached = await codeOf(slot.run('fgsDecision', { stacks: [2400, 2400, 2400, 2400], blinds: [{ sb: 50, bb: 100, ante: 0 }], button: 0, hero: 1, hand: '72o', history: '11', depth: 1, prizes: [50, 30, 20], samples: 100, seed: 14 }));
  assert.equal(unreached.code, 'LAB_FGS_UNREACHED');
  assert.ok(Number.isSafeInteger(unreached.accepted) && Number.isSafeInteger(unreached.attempts) && unreached.accepted < unreached.attempts);
  assert.equal(unreached.detail, undefined);
  await slot.dispose();
});

test('a second computation while one is on is LAB_BUSY; the deadline (from the slot taking the computation) ends the child and says LAB_TIMEOUT', async () => {
  const { slot, made } = slotWith({ file: childWith(HANG), limits: { fieldMs: 600 } });
  const first = codeOf(slot.run('field', FIELD));
  await sleep(100);
  assert.equal((await codeOf(slot.run('field', FIELD))).code, 'LAB_BUSY');
  assert.equal((await first).code, 'LAB_TIMEOUT');
  const pid = await made[0].childPid;
  assert.notEqual(await goneWithin(pid), null, 'the child is gone');
  assert.equal(slot.busy(), false);
  await slot.dispose();
});

test('each kind has its own deadline: the game simulations the longer one, the field computations the shorter, whichever is the other\'s', async () => {
  for (const [kind, request, limits] of [['field', FIELD, { fieldMs: 400, fgsMs: 60_000 }], ['models', FIELD, { fieldMs: 400, fgsMs: 60_000 }],
    ['fgs', FGS, { fieldMs: 60_000, fgsMs: 400 }], ['fgsDecision', { ...FGS, decision: {} }, { fieldMs: 60_000, fgsMs: 400 }]]) {
    const { slot } = slotWith({ file: childWith(HANG), limits });
    const start = performance.now();
    assert.equal((await codeOf(slot.run(kind, request))).code, 'LAB_TIMEOUT', kind);
    assert.ok(performance.now() - start < 20_000, `${kind}: ended at its own deadline`);
    await slot.dispose();
  }
});

test('an answer that is not integer counts for an unreached history is a failed computation, not a number made up', async () => {
  for (const counts of [{ accepted: 1.5, attempts: 3 }, { accepted: 5, attempts: 3 }, { accepted: -1, attempts: 3 }, { accepted: '1', attempts: 3 }, {}]) {
    const reply = `(await import('node:worker_threads')).parentPort.postMessage({ ok: false, code: 'FGS_HISTORY_UNREACHED', ...${JSON.stringify(counts)} }); setInterval(() => {}, 1000);`;
    const { slot } = slotWith({ file: childWith(reply) });
    assert.equal((await codeOf(slot.run('fgsDecision', FGS))).code, 'LAB_FAILED', JSON.stringify(counts));
    await slot.dispose();
  }
  const good = `(await import('node:worker_threads')).parentPort.postMessage({ ok: false, code: 'FGS_HISTORY_UNREACHED', accepted: 2, attempts: 3 }); setInterval(() => {}, 1000);`;
  const { slot } = slotWith({ file: childWith(good) });
  const error = await codeOf(slot.run('fgsDecision', FGS));
  assert.deepEqual([error.code, error.accepted, error.attempts], ['LAB_FGS_UNREACHED', 2, 3]);
  await slot.dispose();
});

test('a thread that fills its heap is a computation that failed (the thread says so, or V8 ends the child); the next computation has a new child', async () => {
  const { slot, made } = slotWith({
    file: childWith('const hoard = []; for (;;) hoard.push([hoard.length]);'),
    limits: { heapMb: { field: 64, models: 64, fgs: 64, fgsDecision: 64 }, floorMb: 64, allowanceMb: { field: 0, models: 0, fgs: 0, fgsDecision: 0 }, relayMb: 0, fieldMs: BOUND_MS },
  });
  const failed = await codeOf(slot.run('field', FIELD));
  assert.equal(failed.code, 'LAB_FAILED');
  assert.notEqual(await goneWithin(await made[0].childPid), null);
  const next = await codeOf(slot.run('field', FIELD));
  assert.equal(next.code, 'LAB_FAILED', 'the same child file fails the same way');
  assert.equal(made.length, 2, 'a fresh child each time');
  await slot.dispose();
});

test('the child ends itself when its parent is gone, however the parent went', async () => {
  const parent = script(`
    import { createIcmSlot } from ${JSON.stringify(tool('lab-icm-slot.js'))};
    import { startLabSolver } from ${JSON.stringify(tool('lab-solver-process.js'))};
    setTimeout(() => process.exit(2), ${MORTAL_MS});
    const slot = createIcmSlot({ file: new URL(${JSON.stringify(childWith(HANG).href)}), physical: () => 64 * 1024 ** 3,
      start: (options) => { const solver = startLabSolver(options); solver.childPid.then((pid) => console.log('PID ' + pid)); return solver; } });
    slot.run('field', {}).catch(() => {});`);
  const holder = spawn(process.execPath, [fileURLToPath(parent)], { stdio: ['ignore', 'pipe', 'inherit'] });
  // (a parent fixture that fails before it reports is a failure that says so, not a test that waits for a line that never comes)
  const pid = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the parent fixture did not report its child')), BOUND_MS);
    holder.stdout.on('data', (chunk) => { const found = /PID (\d+)/.exec(String(chunk)); if (found) { clearTimeout(timer); resolve(Number(found[1])); } });
    holder.once('close', (code, signal) => { clearTimeout(timer); reject(new Error(`the parent fixture ended before it reported (${code} ${signal})`)); });
  });
  assert.ok(alive(pid));
  holder.kill('SIGKILL');
  assert.notEqual(await goneWithin(pid), null, 'the child went with its parent');
});

test('review i5: a child whose end was never confirmed does not keep the process that ran it alive, and goes with it', async () => {
  const parent = script(`
    import { createIcmSlot, ICM_LIMITS } from ${JSON.stringify(tool('lab-icm-slot.js'))};
    import { startLabSolver } from ${JSON.stringify(tool('lab-solver-process.js'))};
    setTimeout(() => process.exit(2), ${MORTAL_MS}).unref();
    const slot = createIcmSlot({ file: new URL(${JSON.stringify(childWith(HANG).href)}), physical: () => 64 * 1024 ** 3, limits: { ...ICM_LIMITS, fieldMs: 300, terminateMs: 100 },
      start: (options) => { const solver = startLabSolver(options); solver.on('error', () => {}); solver.terminate = () => new Promise(() => {}); solver.childPid.then((pid) => console.log('PID ' + pid)); return solver; } });
    // (the slot's timers do not hold a process: this fixture does, until the computation is over; after that nothing of its own should)
    const hold = setInterval(() => {}, 1000);
    slot.run('field', {}).then(() => console.log('RAN'), (error) => console.log('RUN ' + error.code)).finally(() => clearInterval(hold));`);
  const holder = spawn(process.execPath, [fileURLToPath(parent)], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  holder.stdout.on('data', (chunk) => { out += String(chunk); });
  const exit = await Promise.race([new Promise((resolve) => { holder.once('exit', (code, signal) => resolve({ code, signal })); }), sleep(15_000).then(() => null)]);
  if (exit === null) holder.kill('SIGKILL');
  assert.notEqual(exit, null, `the process ended by itself (it said: ${out.trim()})`);
  assert.deepEqual(exit, { code: 0, signal: null }, 'by itself: not killed after it had spoken');
  assert.match(out, /RUN LAB_TIMEOUT/);
  const pid = Number(/PID (\d+)/.exec(out)?.[1]);
  assert.ok(pid > 0);
  assert.notEqual(await goneWithin(pid), null, 'the child went with its parent');
});

test('the client hanging up ends the child and answers nothing', async () => {
  let hung = false;
  const { slot, made } = slotWith({ file: childWith(HANG), limits: { goneMs: 20 } });
  const running = slot.run('field', FIELD, { gone: () => hung });
  await sleep(100);
  hung = true;
  assert.equal(await running, null);
  assert.notEqual(await goneWithin(await made[0].childPid), null);
  assert.equal(slot.busy(), false);
  await slot.dispose();
});

test('a child that cannot be started is a computation that failed and the next one runs', async () => {
  let calls = 0;
  const slot = createIcmSlot({ physical: () => 64 * 1024 ** 3, start: (options) => { calls += 1; if (calls === 1) throw new Error('no thread'); return startLabSolver(options); } });
  assert.equal((await codeOf(slot.run('field', FIELD))).code, 'LAB_FAILED');
  assert.equal(slot.busy(), false);
  assert.deepEqual((await slot.run('field', FIELD)).result, estimateFieldIcm(FIELD));
  await slot.dispose();
});

/** An owner of a child that can be made not to end: what the slot sees of one whose end is never confirmed. */
function stuckOwner() {
  const worker = Object.assign(new EventEmitter(), {
    asked: 0,
    postMessage() {},
    terminate() { worker.asked += 1; return new Promise(() => {}); },
    unref() {},
  });
  return worker;
}

test('a child whose end is not seen keeps the slot closed (LAB_STUCK), the answer it gave is delivered, and a late exit opens it', async () => {
  const worker = stuckOwner();
  const slot = createIcmSlot({ physical: () => 64 * 1024 ** 3, limits: { ...ICM_LIMITS, terminateMs: 50 }, start: () => worker });
  const running = slot.run('field', FIELD);
  await sleep(20);
  worker.emit('message', { type: 'result', ok: true, result: { fake: true }, limits: { maxOldGenerationSizeMb: 256 } });
  assert.deepEqual((await running).result, { fake: true }, 'the answer is not lost');
  assert.equal(slot.unconfirmed(), true);
  const before = worker.asked;
  assert.equal((await codeOf(slot.run('field', FIELD))).code, 'LAB_STUCK');
  assert.ok(worker.asked > before, 'asked again through the same owner');
  worker.emit('exit', 0);
  assert.equal(slot.unconfirmed(), false);
  assert.equal(slot.busy(), false);
});

/** An owner whose first end is never seen (the slot gives up on it after its bound) and whose later ends settle after `ms`; `exit` is only heard when the test emits it. */
function slowOwner(ms) {
  let asked = 0;
  return Object.assign(new EventEmitter(), { postMessage() {}, terminate: () => { asked += 1; return asked === 1 ? new Promise(() => {}) : new Promise((resolve) => { setTimeout(resolve, ms); }); }, unref() {} });
}
const delivered = (worker) => worker.emit('message', { type: 'result', ok: true, result: { fake: true }, limits: { maxOldGenerationSizeMb: 256 } });

test('review i1: two computations asked while the slot is stuck start one child between them, never two', async () => {
  const owners = [slowOwner(40), Object.assign(new EventEmitter(), { postMessage() {}, terminate: async () => {}, unref() {} })];
  let starts = 0;
  const slot = createIcmSlot({ physical: () => 64 * 1024 ** 3, limits: { ...ICM_LIMITS, terminateMs: 60, fieldMs: 300 }, start: () => owners[starts++] });
  const first = slot.run('field', FIELD);
  await sleep(10);
  delivered(owners[0]);
  await first;
  assert.equal(slot.unconfirmed(), true);
  const [a, b] = await Promise.all([codeOf(slot.run('field', FIELD)), codeOf(slot.run('field', FIELD))]);
  assert.equal(starts, 2, 'one child more, not two');
  assert.deepEqual([a.code, b.code].sort(), ['LAB_BUSY', 'LAB_TIMEOUT']);
  assert.equal(slot.busy(), false, 'the one that took the slot gave it back');
});

test('review i1: a lab closed while a computation waits for the stuck child starts no child after it', async () => {
  const owner = slowOwner(60);
  let starts = 0;
  const slot = createIcmSlot({ physical: () => 64 * 1024 ** 3, limits: { ...ICM_LIMITS, terminateMs: 60, fieldMs: 300 }, start: () => { starts += 1; return owner; } });
  const first = slot.run('field', FIELD);
  await sleep(10);
  delivered(owner);
  await first;
  const waiting = codeOf(slot.run('field', FIELD));
  await sleep(5);
  const closing = codeOf(slot.dispose());
  assert.equal((await waiting).code, 'LAB_NOT_FOUND');
  await closing;
  assert.equal(starts, 1);
});

test('review i1: an answer that is handled after the deadline (the service was busy across it) is a timeout, not an answer', async () => {
  const worker = slowOwner(5);
  const slot = createIcmSlot({ physical: () => 64 * 1024 ** 3, limits: { ...ICM_LIMITS, fieldMs: 40, terminateMs: 60 }, start: () => worker });
  const running = codeOf(slot.run('field', FIELD));
  setTimeout(() => { const until = performance.now() + 120; while (performance.now() < until) { /* the service's loop is busy across the deadline */ } delivered(worker); }, 10);
  assert.equal((await running).code, 'LAB_TIMEOUT');
});

test('dispose is bounded and says LAB_FAILED for a child it could not confirm gone; it holds nothing up', async () => {
  const worker = stuckOwner();
  const slot = createIcmSlot({ physical: () => 64 * 1024 ** 3, limits: { ...ICM_LIMITS, terminateMs: 50 }, start: () => worker });
  const running = codeOf(slot.run('field', FIELD));
  await sleep(20);
  const started = performance.now();
  assert.equal((await codeOf(slot.dispose())).code, 'LAB_FAILED');
  assert.ok(performance.now() - started < 2000);
  assert.equal((await running).code, 'LAB_NOT_FOUND');
  assert.equal((await codeOf(slot.run('field', FIELD))).code, 'LAB_NOT_FOUND');
});

test('review i3: every kind has its own smallest admitted machine (the floor of the heap, what the process takes beside it, the relay)', () => {
  const MIB = 1024 ** 2;
  // derived by hand from the measured allowances: 256 + 100 + 32 for the field kinds, 256 + 200 + 32 for the game kinds
  for (const [kind, need] of [['field', 388], ['models', 388], ['fgs', 488], ['fgsDecision', 488]]) {
    assert.equal(admitHeapMb(kind, { physical: 2 * need * MIB }), 256, `${kind} at ${need} MiB of headroom`);
    assert.equal((() => { try { admitHeapMb(kind, { physical: 2 * (need - 1) * MIB }); return null; } catch (error) { return error.code; } })(), 'LAB_TOO_LARGE', `${kind} at ${need - 1} MiB`);
  }
});

test('admission: the heap a computation may have follows the machine\'s memory, the container\'s limit and what the lab\'s solves may take', () => {
  const GIB = 1024 ** 3;
  const MIB = 1024 ** 2;
  const field = (extra) => admitHeapMb('field', { limits: ICM_LIMITS, ...extra });
  const fgs = (extra) => admitHeapMb('fgs', { limits: ICM_LIMITS, ...extra });
  // a big machine: the full limits
  assert.equal(field({ physical: 64 * GIB, reserved: 16 * GIB }), 256);
  assert.equal(fgs({ physical: 64 * GIB, reserved: 16 * GIB }), 768);
  // 4 GiB: 2048 - 1638.4 = 409 MiB of headroom: the field fits (256 + 100 + 32 <= 409), the game simulation (>= 256 + 200 + 32) does not
  assert.equal(field({ physical: 4 * GIB, reserved: Math.floor(4 * GIB * 0.4) }), 256);
  assert.throws(() => fgs({ physical: 4 * GIB, reserved: Math.floor(4 * GIB * 0.4) }), { code: 'LAB_TOO_LARGE' });
  // below 3 GiB nothing fits
  assert.throws(() => field({ physical: 2 * GIB, reserved: Math.floor(2 * GIB * 0.4) }), { code: 'LAB_TOO_LARGE' });
  // a big host in a small container: the container's limit counts, what the solves may take (16 GiB) still counts
  assert.throws(() => field({ physical: 64 * GIB, constrained: 4 * GIB, reserved: 16 * GIB }), { code: 'LAB_TOO_LARGE' });
  assert.equal(field({ physical: 64 * GIB, constrained: 0, reserved: 0 }), 256);
  // a headroom between the floor and the limit lowers the heap, in whole MiB
  const heap = fgs({ physical: 8 * GIB, reserved: 3 * GIB + 100 * MIB });
  assert.ok(Number.isInteger(heap) && heap >= 256 && heap < 768, String(heap));
  // the exact boundary: the headroom must hold the heap, the share outside it (100 MiB for a field) and the relay's thread (32)
  const edge = (headroomMb) => field({ physical: 2 * (headroomMb * MIB), reserved: 0 });
  assert.equal(edge(256 + 100 + 32), 256);
  assert.throws(() => edge(256 + 100 + 31), { code: 'LAB_TOO_LARGE' });
  assert.equal(fgs({ physical: 2 * ((256 + 200 + 32) * MIB), reserved: 0 }), 256);
  assert.throws(() => fgs({ physical: 2 * ((256 + 200 + 31) * MIB), reserved: 0 }), { code: 'LAB_TOO_LARGE' });
});

test('the outbox of the child ends it at once for a closed channel and after the tries for any other refusal', async () => {
  const ended = [];
  const closed = createOutbox({ send: (message, done) => done(Object.assign(new Error('closed'), { code: 'EPIPE' })), end: () => ended.push('closed'), limits: { tries: 3, everyMs: 1 } });
  closed({ type: 'result' });
  assert.deepEqual(ended, ['closed']);
  let sends = 0;
  const refused = createOutbox({ send: (message, done) => { sends += 1; done(Object.assign(new Error('again'), { code: 'EAGAIN' })); }, end: () => ended.push('refused'), limits: { tries: 3, everyMs: 1 } });
  refused({ type: 'result' });
  await sleep(100);
  assert.deepEqual([sends, ended], [4, ['closed', 'refused']]);
});

// ---- the child's own protocol --------------------------------------------------------------------------------------------
const RUN = (over = {}) => ({ type: 'run', kind: 'field', request: FIELD, limits: { maxOldGenerationSizeMb: 256 }, ...over });
async function childEnds(file, messages, ms = 6000) {
  const solver = startLabSolver({ file });
  solver.on('error', () => {});
  const pid = await solver.childPid;
  for (const message of messages) solver.postMessage(message);
  const gone = await goneWithin(pid, ms);
  if (gone === null) await solver.terminate();
  return gone !== null;
}

test('the child answers one computation and ends on anything else: a second run, an unknown kind, a heap limit outside the range', async () => {
  assert.equal(await childEnds(childWith(HANG), [RUN()], 1500), false, 'one valid run: the child waits for its thread');
  assert.equal(await childEnds(childWith(HANG), [RUN(), RUN()]), true, 'a second run');
  assert.equal(await childEnds(childWith(HANG), [RUN({ kind: 'nonsense' })]), true, 'an unknown kind');
  assert.equal(await childEnds(childWith(HANG), [RUN({ type: 'walk' })]), true, 'an unknown message');
  assert.equal(await childEnds(childWith(HANG), [RUN({ limits: { maxOldGenerationSizeMb: 63 } })]), true, 'a heap below the range');
  assert.equal(await childEnds(childWith(HANG), [RUN({ limits: { maxOldGenerationSizeMb: 4097 } })]), true, 'a heap above the range');
  assert.equal(await childEnds(childWith(HANG), [RUN({ limits: { maxOldGenerationSizeMb: 256.5 } })]), true, 'a heap that is not whole');
  assert.equal(await childEnds(childWith(HANG), [RUN({ limits: {} })]), true, 'no heap limit');
});

test('review i1: a run without a request of the plain kind ends the child before any thread is made', async () => {
  for (const request of [undefined, null, [], 'text', 7, new Map(), new Date(0), new Uint8Array(4)]) {
    assert.equal(await childEnds(childWith(HANG), [RUN({ request })]), true, String(Object.prototype.toString.call(request)));
  }
});

test('review i4: the production child takes a heap only within the range of its kind', async () => {
  const CHILD_ENTRY = new URL('../tools/lab-icm-child.js', import.meta.url);
  const small = { players: 100 };
  for (const [kind, heap, what] of [['field', 4096, 'a field heap of 4096'], ['field', 257, 'a field heap above its 256'], ['models', 512, 'a models heap above 256'], ['fgs', 769, 'a game heap above its 768'], ['fgsDecision', 4096, 'a decision heap of 4096'],
    ['field', 255, 'a heap below the floor'], ['fgs', 64, 'a heap of 64']]) {
    assert.equal(await childEnds(CHILD_ENTRY, [RUN({ kind, request: small, limits: { maxOldGenerationSizeMb: heap } })]), true, what);
  }
});

test('review i4: a client that hung up is noticed within the production polling interval, not at the computation\'s deadline', async () => {
  let hung = false;
  const { slot } = slotWith({ file: childWith(HANG), limits: { goneMs: ICM_LIMITS.goneMs } });
  const running = slot.run('field', FIELD, { gone: () => hung });
  await sleep(100);
  hung = true;
  const started = performance.now();
  assert.equal(await Promise.race([running, sleep(5000).then(() => 'late')]), null);
  assert.ok(performance.now() - started < 3000, `the production interval ${ICM_LIMITS.goneMs} ms`);
  await slot.dispose();
});

test('review i4: the container\'s limit and what the lab\'s solves reserve are read by the slot: a computation that does not fit starts no child', async () => {
  const GIB = 1024 ** 3;
  let starts = 0;
  const make = (extra) => createIcmSlot({ start: () => { starts += 1; return slowOwner(5); }, ...extra });
  // a 64 GiB host in a container of 4 GiB, with a CFR solve that may take 16 GiB
  assert.equal((await codeOf(make({ physical: () => 64 * GIB, constrained: () => 4 * GIB, reserved: () => 16 * GIB }).run('field', FIELD))).code, 'LAB_TOO_LARGE');
  // the container's limit alone: 900 MiB leaves 450, less than the 488 of a game simulation (and more than the 388 of a field computation)
  assert.equal((await codeOf(make({ physical: () => 64 * GIB, constrained: () => 900 * 1024 ** 2 }).run('fgs', FGS))).code, 'LAB_TOO_LARGE');
  assert.equal((await codeOf(make({ physical: () => 8 * GIB, reserved: () => 3.9 * GIB }).run('field', FIELD))).code, 'LAB_TOO_LARGE');
  assert.equal(starts, 0);
});

test('review i2: the heap a reduced machine admits is the heap the thread really has', async () => {
  // 1 GiB of memory: half of it, less the 100 + 32 MiB the process takes beside the heap, is what a field computation's heap may be (not 256)
  const MIB = 1024 ** 2;
  const physical = (256 + 100 + 32 + 40) * 2 * MIB;
  const { slot } = slotWith({ physical: () => physical });
  const small = await slot.run('field', FIELD);
  assert.equal(small.limits.maxOldGenerationSizeMb, 256 + 40 > ICM_LIMITS.heapMb.field ? ICM_LIMITS.heapMb.field : 256 + 40);
  // the admitted heap of the game: 768 nominally, less where the machine gives less
  const tight = (256 + 200 + 32) * 2 * MIB + 2 * 100 * MIB;
  const { slot: second } = slotWith({ physical: () => tight });
  const game = await second.run('fgs', FGS);
  assert.equal(game.limits.maxOldGenerationSizeMb, admitHeapMb('fgs', { physical: tight }), 'the limit the thread had is the admitted one');
  assert.ok(game.limits.maxOldGenerationSizeMb < 768, 'and it is below the nominal one');
  await slot.dispose();
  await second.dispose();
});

test('nothing is computed before the watching thread is at its read: a request that came early waits for it', async () => {
  // A watching thread that says it is armed only after a while; the computing thread says when it began.
  const watch = script(`import { parentPort } from 'node:worker_threads'; setTimeout(() => parentPort.postMessage({ type: 'armed', at: Date.now() }), 700); setInterval(() => {}, 1000);`);
  const note = script(`(await import('node:worker_threads')).parentPort.postMessage({ ok: true, result: { began: Date.now() }, limits: {} }); setInterval(() => {}, 1000);`);
  const file = childWith(`await import(${JSON.stringify(note.href)});`, { watch });
  const startedAt = Date.now();
  const solver = startLabSolver({ file });
  const answered = new Promise((resolve) => { solver.on('message', (message) => { if (message?.type === 'result') resolve({ ...message, at: Date.now() }); }); });
  await solver.childPid;
  solver.postMessage(RUN());
  const got = await answered;
  assert.ok(got.at - startedAt >= 600, `the answer came after the arming (${got.at - startedAt} ms)`);
  assert.ok(got.result.began - startedAt >= 600, `the thread began after the arming (${got.result.began - startedAt} ms)`);
  await solver.terminate();
});

test('a child ends when its watching thread ends, and when its main thread fails with an error nobody catches', async () => {
  const gone = script('setTimeout(() => process.exit(0), 100); setInterval(() => {}, 1000);');
  assert.equal(await childEnds(childWith(HANG, { watch: gone }), []), true, 'the watching thread ended');
  assert.equal(await childEnds(childWith(HANG, { after: "setTimeout(() => { throw new Error('x'); }, 300);" }), []), true, 'an uncaught error');
});


test('a child started without the channel of its parent, or with a protocol it does not know, ends at once and computes nothing', async () => {
  const entry = fileURLToPath(new URL('../tools/lab-icm-child.js', import.meta.url));
  // (how a process that ended itself is seen to have ended: Windows has no signals, it is an exit code)
  const endedItself = (exit) => (process.platform === 'win32' ? exit?.code === 1 : exit?.signal === 'SIGKILL');
  const ends = async (args, stdio) => {
    const child = spawn(process.execPath, [entry, ...args], { stdio });
    const exited = new Promise((resolve) => { child.once('exit', (code, signal) => resolve({ code, signal })); });
    const first = await Promise.race([exited, sleep(5000).then(() => null)]);
    if (first === null) child.kill('SIGKILL');
    return first;
  };
  assert.equal(endedItself(await ends([CHILD_FLAG, CHILD_PROTOCOL], ['ignore', 'ignore', 'ignore'])), true, 'no channel');
  assert.equal(endedItself(await ends([CHILD_FLAG, 'some-other-protocol'], ['ignore', 'ignore', 'ignore', 'pipe', 'ipc'])), true, 'an unknown protocol');
  assert.deepEqual(await ends([], ['ignore', 'ignore', 'ignore', 'pipe', 'ipc']), { code: 0, signal: null }, 'without the flag it is only a module: it does nothing');
});
