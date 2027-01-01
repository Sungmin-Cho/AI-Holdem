// The two loops of an ICM solve in WebAssembly (#583, training/preflop-solver/loops.js): the bits of the JavaScript ones for every
// size of support, a solve of the same bytes with them, without them and with some of its threads on each, and JavaScript wherever
// the module cannot be had or is not right.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { axpyRows, crossInto, LOOPS_TERMS, loopsBytes, loopsRoom, openLoops, roomBytes } from '../training/preflop-solver/loops.js';
import { createPreflopSolver, prepareSolve } from '../training/preflop-solver/solver.js';
import { encodeFactors, factorsBytes, factorsKey, factorsWanted } from '../training/preflop-solver/factors.js';
import { BASE_BYTES, estimatePreflopBytes } from '../training/preflop-solver/footprint.js';
import { encodeResult } from '../training/preflop-solver/result.js';
import { independentModel } from '../training/preflop-solver/model.js';
import { independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import { createPreflopWorkerSolver, defaultCreateWorker, descriptorOf } from '../tools/lab-solver-preflop.js';
import { prng } from './helpers/pushfold-fixtures.mjs';
import { independentInput } from './helpers/preflop-sources.mjs';
import { fakeWorkerFactory } from './helpers/preflop-workers.mjs';
import { icmSpec, syntheticEqr } from './helpers/preflop-icm.mjs';

const r = LOOPS_TERMS;
const MODULE = '9b9e9fcb5855ae999efeb588b6bd7c6d6542594ae08845617a23d2b8505dd3a8';
const bitsOf = (x) => new BigUint64Array(Float64Array.from(x).buffer);
// (the long arrays are compared here and the bytes of results by their hash: a deepEqual that fails on them takes minutes to word it)
function sameBits(a, b, message) {
  const [these, those] = [bitsOf(a), bitsOf(b)];
  assert.equal(these.length, those.length, message);
  const at = these.findIndex((bits, k) => bits !== those[k]);
  assert.equal(at, -1, `${message}: number ${at} of ${these.length} is ${a[at]}, not ${b[at]}`);
}
const shaOf = (bytes) => createHash('sha256').update(bytes).digest('hex');

// numbers of both signs and many sizes, among them 0, -0 and ones too small for a full mantissa
const numbers = (rand, length) => Float64Array.from({ length }, () => {
  const kind = rand();
  if (kind < 0.04) return 0;
  if (kind < 0.08) return -0;
  if (kind < 0.12) return (rand() - 0.5) * 2 ** -1040;
  return (rand() - 0.5) * 2 ** Math.floor(40 * rand() - 20);
});
// `count` of the C classes, in their order
function supportOf(rand, C, count) {
  const left = Array.from({ length: C }, (_, c) => c);
  const out = [];
  while (out.length < count) out.push(...left.splice(Math.floor(rand() * left.length), 1));
  return Int32Array.from(out.sort((a, b) => a - b));
}
/** A room with `count` matrices of numbers in it, and `areas` working areas. */
function roomOf(rand, C, { count = 2, areas = 2 } = {}) {
  const room = loopsRoom({ bytes: 8 * count * C * C * r, areas, classes: C });
  const take = room.take();
  const matrices = Array.from({ length: count }, () => { const M = take(C * C * r); M.set(numbers(rand, M.length)); return M; });
  return { room, matrices };
}

test('the loops give the bits of the JavaScript ones for a support of every size, 0 to all 169 classes', () => {
  const rand = prng(583);
  const C = 169;
  const CR = C * r;
  const { room, matrices } = roomOf(rand, C);
  const loops = openLoops(room.area(1), { classes: C, matrices });
  assert.notEqual(loops, null, 'every platform the tests run on has WebAssembly SIMD');
  const mu = Float64Array.from({ length: C }, (_, c) => (c % 23 === 5 || c === 168 ? 0 : rand())); // (some classes of no weight, the odd last one among them)
  const whole = Float64Array.from({ length: C }, () => rand());
  for (let size = 0; size <= C; size += 1) {
    const M = matrices[size % 2];
    const s = supportOf(rand, C, size);
    const x = numbers(rand, 2 * C);
    const [here, there] = [new Float64Array(CR), numbers(rand, CR)]; // (a projection replaces what was there)
    axpyRows(here, 0, CR, M, 0, x, C, s, size, 1);
    loops.project(there, M, x, C, s, size);
    sameBits(there, here, `the projection of ${size} classes`);
    const Z = numbers(rand, CR);
    for (const weight of [mu, whole]) {
      const before = numbers(rand, C + 9); // (the sums are added to what the destination holds, and nothing beside it is written)
      const [into, onto] = [Float64Array.from(before), Float64Array.from(before)];
      crossInto(into, 4, weight, M, Z, s, size, C, r);
      loops.crossInto(onto, 4, weight, M, Z, s, size);
      sameBits(onto, into, `the cross terms of ${size} classes`);
    }
  }
});

test('the room: arrays of zeros one after another, from the start and of zeros again at the next take; an area for each thread, apart', () => {
  // (an area of 20 classes is a whole number of 16 bytes as it is; one of 169 is not, and is filled up to one)
  for (const [C, each] of [[20, 5552], [169, 46688]]) {
    const bytes = 8 * (C * C * r + C * r);
    const room = loopsRoom({ bytes, areas: 3, classes: C });
    const first = room.take();
    const [M, v] = [first(C * C * r), first(C * r)];
    assert.ok(M.buffer instanceof SharedArrayBuffer && M.buffer === v.buffer, 'one shared memory');
    assert.deepEqual([M.byteOffset, v.byteOffset], [0, M.byteLength]);
    assert.ok([...M, ...v].every((x) => Object.is(x, 0)));
    assert.throws(() => first(1), /larger than their room/);
    const areas = [0, 1, 2].map((k) => room.area(k));
    new Float64Array(M.buffer, areas[0].at, 4).fill(7);
    new Float64Array(M.buffer, 0, bytes / 8).fill(3);
    const again = room.take()(bytes / 8);
    assert.equal(again.byteOffset, 0);
    assert.ok(again.every((x) => Object.is(x, 0)), 'what the first take left is gone, to the last number');
    assert.deepEqual([...new Float64Array(M.buffer, areas[0].at, 4)], [7, 7, 7, 7], 'an area is no part of it');
    const size = areas[1].at - areas[0].at;
    assert.ok(areas[0].at === bytes && areas[2].at - areas[1].at === size && size % 8 === 0);
    assert.ok(size >= 8 * (2 * C * r + 4 + 2 * C) + 4 * C, 'what a thread writes fits in its area');
    assert.equal(size, each);
    assert.ok(areas[2].at + size <= M.buffer.byteLength);
    assert.equal(M.buffer.byteLength, roomBytes(bytes, 3, C));
    assert.throws(() => room.area(3), /more than the room/);
  }
});

test('a thread whose loops are wrong anywhere they are looked at, or cannot be made, has none; one that is right everywhere does', () => {
  const C = 169;
  const { room, matrices } = roomOf(prng(7), C, { count: 9, areas: 1 });
  const right = () => openLoops(room.area(0), { classes: C, matrices });
  // what the real loops give, changed in the last bit of one number when `wrong` says so
  const faulty = (name, wrong, bit = 1n) => () => {
    const loops = right();
    const flip = (y, at) => { const bits = new BigUint64Array(y.buffer, y.byteOffset + 8 * at, 1); bits[0] ^= bit; };
    return { ...loops, [name]: (...args) => { loops[name](...args); const M = args[name === 'project' ? 1 : 3]; if (wrong(args.at(-1), M)) flip(args[0], C - 1); } };
  };
  const opened = (make) => openLoops(room.area(0), { classes: C, matrices, make });
  assert.notEqual(right(), null);
  assert.equal(opened(faulty('project', (ns) => ns === 0, 1n << 63n)), null, 'a zero of the other sign');
  for (const name of ['project', 'crossInto']) {
    assert.notEqual(opened(faulty(name, () => false)), null, 'the wrapper alone changes nothing');
    for (const size of [0, 1, 2, 3, 4, 5, 7, 8, 64]) assert.equal(opened(faulty(name, (ns) => ns === size)), null, `${name} wrong at ${size} classes`);
    assert.equal(opened(faulty(name, (ns) => ns === C)), null, `${name} wrong at all of them`);
    matrices.forEach((M, k) => assert.equal(opened(faulty(name, (_, read) => read === M)), null, `${name} wrong on matrix ${k}`));
  }
  assert.equal(opened(() => { throw new WebAssembly.CompileError('no SIMD here'); }), null);
});

// ------------------------------------------------------------ solves
const C20 = 20;
const snapshot = modelSnapshot(p2IndependentModel(independentInput(C20, 7)));
const model = (shared = false) => independentModel(snapshot, null, { shared, icm: true });
// four seats, one short: main pots and side pots of three, three-seat flop ends that clip; the same without a side pot; and
// every end with three seats an all-in one, where the solve has no factors of the three-seat share (factors.U is null)
const GAMES = Object.entries({
  'a short stack': icmSpec({ stacks: [10000, 10000, 10000, 1500], prizes: [5000, 3000, 2000], eqr: syntheticEqr(C20, 4, { clip: true }), maxIterations: 27 }),
  'equal stacks, no ante': icmSpec({ stacks: [1500, 1500, 1500, 1500], ante: 0, prizes: [5000, 3000, 2000], eqr: syntheticEqr(C20, 4), maxIterations: 27 }),
  'all-in or fold': icmSpec({ stacks: [1500, 1500, 1500, 1500], prizes: [5000, 3000, 2000], shape: 'pushfold', maxIterations: 27 }),
});
const inJavaScript = { room: () => null };
function solved({ spec, tables }, options = {}) {
  const solver = createPreflopSolver(spec, tables, model(), options);
  while (!solver.step(9).done);
  return { sha: shaOf(encodeResult(solver.result())), loops: solver.loops() };
}
async function solvedOn(threads, { spec, tables }, options = {}) {
  const solver = await createPreflopWorkerSolver({ spec, tables, model: model(true), threads, ...options });
  try {
    await solver.step(spec.maxIterations);
    return { sha: shaOf(encodeResult(await solver.result())), loops: solver.loops() };
  } finally { await solver.close(); }
}
/** `run` with `globalThis.WebAssembly` as `other` makes it. */
function withWebAssembly(other, run) {
  const real = globalThis.WebAssembly;
  globalThis.WebAssembly = other(real);
  try { return run(); } finally { globalThis.WebAssembly = real; }
}

test('a solve in prize money runs the loops, and its bytes are those of the JavaScript ones, best-response passes included', () => {
  for (const [name, game] of GAMES) {
    const here = solved(game, inJavaScript);
    const there = solved(game);
    assert.deepEqual([here.loops, there.loops], [[false], [true]], name);
    assert.equal(there.sha, here.sha, name);
  }
  const [, { spec, tables }] = GAMES.at(-1);
  assert.equal(prepareSolve(spec, tables, model()).factors.U === null, true, 'the last game is the one without them');
});

/** `run` with every function of an instance going through `around(name, call, args)`. */
const around = (see) => (real) => new Proxy(real, { get: (target, key) => (key !== 'Instance' ? target[key] : class {
  constructor(...args) {
    const { exports } = new target.Instance(...args);
    this.exports = Object.fromEntries(Object.entries(exports).map(([name, call]) => [name, (...given) => see(name, call, given)]));
  }
}) });

test('an iteration and a best-response pass go through the module, both loops of them', () => {
  const [, { spec, tables }] = GAMES[0];
  const calls = {};
  const solver = withWebAssembly(around((name, call, args) => { calls[name] = (calls[name] ?? 0) + 1; call(...args); }), () => createPreflopSolver(spec, tables, model()));
  const during = (run) => { for (const name of Object.keys(calls)) calls[name] = 0; run(); return { ...calls }; };
  let plain = null;
  for (let t = 1; t < 25; t += 1) plain = during(() => solver.step(1));
  const measured = during(() => solver.step(1)); // the 25th iteration is measured: one more pass over every end
  for (const name of ['axpy4', 'cross4']) assert.ok(plain[name] > 0 && measured[name] > 1.5 * plain[name], `${name}: ${plain[name]} calls in the 24th iteration, ${measured[name]} in the 25th with its best response`);
});

test('a machine that is wrong on any one of the factor matrices of a solve does not run the module in it', () => {
  const [, { spec, tables }] = GAMES[0];
  const { factors } = prepareSolve(spec, tables, model());
  const matrices = [factors.U, ...factors.icm.mats];
  assert.equal(matrices.length, 9);
  for (const M of matrices) {
    // (the last argument of each function is the address of a row it reads; the first, where it writes)
    const wrong = around((name, call, args) => { call(...args); if (args.at(-1) >= M.byteOffset && args.at(-1) < M.byteOffset + M.byteLength) spoiled(args[0]); });
    let memory;
    const spoiled = (at) => { new BigUint64Array(memory.buffer, at, 1)[0] ^= 1n; };
    const room = (wanted) => { const had = loopsRoom(wanted); memory = had.area(0).memory; return had; };
    assert.deepEqual(withWebAssembly(wrong, () => createPreflopSolver(spec, tables, model(), { room }).loops()), [false], `the matrix at ${M.byteOffset}`);
  }
});

test('on worker threads too, each in its own area; and with threads that have none, or cannot use theirs, beside ones that do', async () => {
  const [, game] = GAMES[0];
  const expected = solved(game, inJavaScript).sha;
  const real = await solvedOn(2, game);
  assert.deepEqual(real.loops, [true, true, true]);
  assert.equal(real.sha, expected);
  const areas = [];
  let had = null;
  const onRequest = (m) => {
    if (m.type !== 'init') return;
    areas.push(m.loops.at);
    if (areas.length === 2) m.loops = null;
    if (areas.length === 3) m.loops = { ...m.loops, at: m.loops.memory.buffer.byteLength }; // (no room for it there: it reads the factors in that memory in JavaScript)
  };
  const mixed = await solvedOn(3, game, { room: (wanted) => { had = loopsRoom(wanted); return had; }, createWorker: fakeWorkerFactory({ onRequest }) });
  assert.deepEqual(mixed.loops, [true, true, false, false]);
  assert.equal(mixed.sha, expected);
  assert.deepEqual(areas, [1, 2, 3].map((k) => had.area(k).at), 'the first area is the coordinator\'s');
  const local = await solvedOn(0, game);
  assert.deepEqual([local.loops, local.sha], [[true], expected], 'no workers');
  for (const threads of [0, 2]) {
    const none = await solvedOn(threads, game, inJavaScript);
    assert.deepEqual([none.loops, none.sha], [new Array(threads + 1).fill(false), expected], `${threads} workers, no memory`);
  }
});

test('a solve on worker threads that is closed, or loses a worker, while the loops run gives no value, and its workers end', async (t) => {
  const [, { spec, tables }] = GAMES[0];
  const open = async (options) => {
    const solver = await createPreflopWorkerSolver({ spec, tables, model: model(true), threads: 2, ...options });
    t.after(() => solver.close()); // (a worker left by an assertion that failed would keep this process from ending)
    return solver;
  };
  const closed = await open();
  assert.deepEqual(closed.loops(), [true, true, true]);
  const step = closed.step(spec.maxIterations);
  const stopped = assert.rejects(step, { code: 'PREFLOP_CLOSED' });
  assert.deepEqual(await closed.close(), { confirmed: true });
  await stopped;
  await assert.rejects(closed.result(), { code: 'PREFLOP_CLOSED' });
  const workers = [];
  const broken = await open({ createWorker: () => { workers.push(defaultCreateWorker()); return workers.at(-1); } });
  const lost = assert.rejects(broken.step(spec.maxIterations), { code: 'PREFLOP_WORKER_FAILED' });
  await workers[1].terminate();
  await lost;
  await assert.rejects(broken.result(), { code: 'PREFLOP_WORKER_FAILED' });
  assert.deepEqual(await broken.close(), { confirmed: true });
});

test('without WebAssembly, without the memory, or with a module that cannot be compiled or opened, a solve runs in JavaScript: the same bytes', () => {
  const [, game] = GAMES[0];
  const expected = solved(game, inJavaScript).sha;
  const without = (name) => (real) => new Proxy(real, { get: (target, key) => (key === name ? class { constructor() { throw new RangeError(`no ${name}`); } } : target[key]) });
  for (const [name, other] of [['no WebAssembly', () => undefined], ...['Memory', 'Module', 'Instance'].map((part) => [`no ${part}`, without(part)])]) {
    const { sha, loops } = withWebAssembly(other, () => solved(game));
    assert.deepEqual(loops, [false], name);
    assert.equal(sha, expected, name);
  }
  // (a module that is not there is found out after the memory was had: the factors stay where they are and are read there)
  const prep = withWebAssembly(without('Module'), () => prepareSolve(game.spec, game.tables, model()));
  assert.equal(prep.shared.loops, null);
  assert.equal(prep.factors.icm.mats[0].buffer, prep.loopsArea(0).memory.buffer);
});

test('only what the module is made for runs in it: not chips, not fewer terms than 16', () => {
  const room = () => assert.fail('it asks for the memory');
  const [, { spec, tables }] = GAMES[0];
  assert.deepEqual(createPreflopSolver(spec, tables, model(), { rank: 15, room }).loops(), [false]);
  assert.deepEqual(createPreflopSolver(spec, tables, model(), { exact: true, room }).loops(), [false]);
  const chips = icmSpec({ stacks: [10000, 10000, 10000, 1500], maxIterations: 2 });
  assert.deepEqual(createPreflopSolver(chips.spec, chips.tables, independentModel(snapshot, null, {}), { room }).loops(), [false]);
});

test('kept factors are read into the same room; ones that are refused leave nothing of theirs in what is decomposed there instead', () => {
  // (the last class is never dealt: a decomposition writes nothing of it, so a number left there by the refused factors would stay)
  const dealt = modelSnapshot(p2IndependentModel(independentInput(C20, 7, { marginal: Array.from({ length: C20 }, (_, c) => (c === C20 - 1 ? 0 : 1 + (c % 3))) })));
  const model = () => independentModel(dealt, null, { icm: true });
  const [, { spec, tables }] = GAMES[0];
  const made = prepareSolve(spec, tables, model());
  const want = factorsWanted({ kind: 'independent', icm: true, families: made.families, rank: r, classes: C20 });
  const key = factorsKey(want, model().identity);
  const bytes = encodeFactors(made.factors, want);
  // every array of the factors is in the memory of the loops, one after another, and they fill what the estimate counts for them
  const fillTheRoom = (prep, name) => {
    const { U, lam, icm } = prep.factors;
    const arrays = [U, lam, ...icm.mats, ...icm.vals].sort((a, b) => a.byteOffset - b.byteOffset);
    const { buffer } = prep.loopsArea(0).memory;
    let at = 0;
    for (const x of arrays) { assert.ok(x.buffer === buffer && x.byteOffset === at, `${name}: an array at ${x.byteOffset}, not at ${at}`); at += x.byteLength; }
    assert.equal(at, factorsBytes(want), name);
  };
  fillTheRoom(made, 'decomposed');
  const given = prepareSolve(spec, tables, model(), { factors: { key, bytes } });
  assert.equal(given.madeFactors() === null, true, 'they were taken');
  assert.ok(given.shared.loops !== null);
  fillTheRoom(given, 'kept');
  assert.equal(shaOf(encodeFactors(given.factors, want)), shaOf(bytes));
  const other = Uint8Array.from(bytes);
  new Float64Array(other.buffer).fill(0.25);
  const again = prepareSolve(spec, tables, model(), { factors: { key, bytes: other } });
  const anew = again.madeFactors();
  assert.deepEqual([anew.key, shaOf(anew.bytes)], [key, shaOf(bytes)]);
  fillTheRoom(again, 'decomposed after a refusal');
});

test('the estimate counts the memory as it is: the factors, an area for this thread and each worker, whole pages', () => {
  const [, { spec, tables }] = GAMES[0];
  for (const threads of [0, 1, 5]) {
    const prep = prepareSolve(spec, tables, model(threads > 0), { shared: threads > 0, threads });
    const { arrays, shared, phases } = estimatePreflopBytes(spec, tables, descriptorOf(model(threads > 0)), { threads });
    assert.equal(arrays.factors + arrays.loops, prep.loopsArea(threads).memory.buffer.byteLength, `${threads} threads`);
    assert.throws(() => prep.loopsArea(threads + 1), /more than the room/);
    assert.equal(shared, arrays.model + arrays.factors + arrays.loops + arrays.Ssym + arrays.eqr + arrays.clip + arrays.orderRows);
    assert.equal(phases.decompose, BASE_BYTES.process + arrays.model + arrays.eqr + arrays.treeObjects + arrays.factors + arrays.loops + arrays.Ssym + arrays.decomposing + arrays.clip + arrays.orderRows);
  }
  for (const rank of [15, 20]) assert.equal(estimatePreflopBytes(spec, tables, descriptorOf(model()), { rank }).arrays.loops, 0, `${rank} terms`);
  assert.equal(estimatePreflopBytes(spec, tables, descriptorOf(model()), { exact: true }).arrays.loops, 0);
});

test('the module is the bytes that were looked at, every time: four functions over a shared memory it is given', () => {
  // (a thread looks at what its module gives, in the memory the factors are in: that finds a machine that runs it wrongly, not a
  // module that writes elsewhere. Another module than this one is to be read, and its loops tested, before it is pinned.)
  assert.deepEqual([shaOf(loopsBytes()), shaOf(loopsBytes())], [MODULE, MODULE]);
  const module = new WebAssembly.Module(loopsBytes());
  assert.deepEqual(WebAssembly.Module.imports(module).map(({ module: from, name, kind }) => [from, name, kind]), [['m', 'memory', 'memory']]);
  assert.deepEqual(WebAssembly.Module.exports(module).map(({ name }) => name), ['axpy4', 'axpy1', 'cross4', 'cross1']);
});
