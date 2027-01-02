// The preflop solver's factors as bytes (#614): what they depend on is their key, a solve given them is the solve that decomposes
// them, byte for byte, and bytes that are not this model's as this code decomposes it are not used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { decodeFactors, decomposed, encodeFactors, FACTORS_PINS, factorsBytes, factorsKey, factorsWanted } from '../training/preflop-solver/factors.js';
import { createPreflopSolver, prepareSolve } from '../training/preflop-solver/solver.js';
import { encodeResult } from '../training/preflop-solver/result.js';
import { independentModel, orderRowsOf, tableModelIdentity } from '../training/preflop-solver/model.js';
import { preflopEstimator } from '../training/preflop-solver/footprint.js';
import { labDescriptor, labSpecOf, preflopLabRequest } from '../training/preflop-solver/request.js';
import { LOWRANK_ICM_VERSION, LOWRANK_VERSION, MODEL_VERSION } from '../training/preflop-solver/versions.js';
import { independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import { createPreflopWorkerSolver, descriptorOf } from '../tools/lab-solver-preflop.js';
import { independentInput } from './helpers/preflop-sources.mjs';
import { icmSpec, syntheticEqr } from './helpers/preflop-icm.mjs';

const C = 20;
const snapshot = modelSnapshot(p2IndependentModel(independentInput(C, 7)));
const chips = (shared = false) => independentModel(snapshot, null, { shared });
const icm = (shared = false) => independentModel(snapshot, null, { shared, icm: true });
const STACKS = [10000, 10000, 10000, 1500];
const CHIPS = icmSpec({ stacks: STACKS, maxIterations: 12 });
const ICM = icmSpec({ stacks: STACKS, prizes: [5000, 3000, 2000], eqr: syntheticEqr(C, 4, { clip: true }), maxIterations: 12 });
const CASES = [['chips', CHIPS, chips], ['prize money', ICM, icm]];
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const PINS = { pair: 'a'.repeat(64), triple: 'b'.repeat(64) };
const IDENTITY = tableModelIdentity({ kind: 'independent', classes: 169, pins: PINS });

/** What the spec's solve wants of the model, its key and its bytes. */
function factorsOf({ spec, tables }, model) {
  const prep = prepareSolve(spec, tables, model);
  const { lowrank, families, rank } = prep;
  assert.equal(lowrank, true);
  const want = factorsWanted({ kind: model.kind, icm: spec.utility?.kind === 'icm', families, rank, classes: model.classes });
  return { want, key: factorsKey(want, model.identity), bytes: encodeFactors(prep.factors, want), factors: prep.factors };
}
const solved = ({ spec, tables }, model, factors) => {
  const solver = createPreflopSolver(spec, tables, model, { factors });
  while (!solver.step(4).done);
  return { bytes: encodeResult(solver.result()), made: solver.factors() };
};

test('RAISE THE VERSION when this fails: the factors\' bytes of a synthetic model, in chips and in prize money, are pinned', () => {
  // Factors are kept in the user's cache and given to later solves under a key of these versions. Other bytes under the same
  // versions would mix an old rule's factors into a new rule's solve.
  const said = 'the factors of this model are other bytes than before: raise LOWRANK_VERSION (LOWRANK_ICM_VERSION for the ordering families, MODEL_VERSION for how the model is built) in training/preflop-solver/versions.js, then pin the new bytes here with the new version';
  const pinned = { chips: ['5d3a584bdb5c27fe54412519843f28a99a3ab02817563eaa2559817032ab79a6', '1/1'], 'prize money': ['8348b25af1131fd69afca2daf61a40be695fe83fc911c505408be61d6c68a5fa', '1/1/1'] };
  for (const [name, game, model] of CASES) {
    const { bytes } = factorsOf(game, model());
    assert.deepEqual([sha(bytes), name === 'chips' ? `${MODEL_VERSION}/${LOWRANK_VERSION}` : `${MODEL_VERSION}/${LOWRANK_VERSION}/${LOWRANK_ICM_VERSION}`], pinned[name], `${name}: ${said}`);
  }
});

test('the bytes give back the factors as they were decomposed, on shared memory when asked', () => {
  for (const [name, game, model] of CASES) {
    const made = model();
    const { want, bytes, factors } = factorsOf(game, made);
    assert.deepEqual([want.icm, want.S, want.Q, want.orders, want.rank, want.classes], [name !== 'chips', true, name === 'chips', name !== 'chips', 16, C], name);
    assert.equal(bytes.length, factorsBytes(want));
    assert.deepEqual(decodeFactors(bytes, want, made, orderRowsOf(made)), factors, name);
    const shared = decodeFactors(bytes, want, made, orderRowsOf(made), { shared: true });
    assert.deepEqual(shared, factors, name);
    for (const x of [shared.U, shared.lam, ...(want.Q ? [shared.P, shared.Qr, shared.sig] : []), ...(want.orders ? [...shared.icm.mats, ...shared.icm.vals] : [])]) assert.ok(x.buffer instanceof SharedArrayBuffer);
  }
  // each family alone, as a tree that reaches only its ends wants it
  for (const [model, families, isIcm] of [[chips(), { S: true, Q: false }, false], [chips(), { S: false, Q: true }, false], [icm(), { S: true, orders: false }, true], [icm(), { S: false, orders: true }, true]]) {
    const want = factorsWanted({ kind: 'independent', icm: isIcm, families, rank: 16, classes: C });
    const factors = decomposed(want, model, orderRowsOf(model));
    assert.deepEqual(decodeFactors(encodeFactors(factors, want), want, model, orderRowsOf(model)), factors, JSON.stringify(families));
  }
});

test('the key: another for each thing the factors depend on; the same whatever the stacks, the ante, the prizes and the seats', () => {
  const want = factorsWanted({ kind: 'independent', icm: false, families: { S: true, Q: true }, rank: 16, classes: 169 });
  const other = (change) => factorsKey({ ...want, ...change }, IDENTITY);
  const keys = [factorsKey(want, IDENTITY), other({ icm: true }), other({ S: false }), other({ Q: false }), other({ orders: true }), other({ rank: 15 }), other({ classes: 168 }),
    ...[{ pair: 'c'.repeat(64) }, { triple: 'c'.repeat(64) }, { builder: MODEL_VERSION + 1 }, { classes: 168 }, { kind: 'content' }].map((change) => factorsKey(want, { ...IDENTITY, ...change }))];
  assert.equal(new Set(keys).size, keys.length);
  for (const key of keys) assert.match(key, /^[0-9a-f]{64}$/);
  // the lab's own games, as the estimate of a start names them
  const named = (body) => {
    const { spec, tables, identity } = labSpecOf(preflopLabRequest(body), { pins: PINS, gainTarget: 0.009 });
    const { factors } = preflopEstimator(spec, tables, labDescriptor(body.seats, { pair: 1000, triple: 2000 }, { icm: body.payouts !== null }));
    return factors === null ? null : factorsKey(factors, identity);
  };
  const game = (seats, stack, anteBbPercent, payouts) => named({ seats, stacksBb: Array(seats).fill(stack), anteBbPercent, payouts });
  assert.deepEqual([game(2, 15, 0, null), game(3, 15, 0, null), game(3, 15, 0, [5000, 3000, 2000])], [null, null, null], 'a joint model decomposes nothing');
  // (chips: equal stacks without an ante leave no side pot, and so want the three-way share alone)
  const evenKeys = [game(4, 15, 0, null), game(6, 40, 0, null), game(9, 100, 0, null)];
  const chipKeys = [game(4, 15, 100, null), game(6, 40, 10, null), game(9, 100, 100, null), named({ seats: 4, stacksBb: [40, 25, 40, 40], anteBbPercent: 0, payouts: null })];
  const icmKeys = [game(4, 15, 0, [5000, 3000, 2000]), game(6, 40, 100, [5000, 3000, 2000]), game(6, 40, 100, [4000, 3000, 2000, 1000])];
  assert.deepEqual([evenKeys, chipKeys, icmKeys, [...evenKeys, ...chipKeys, ...icmKeys]].map((keys) => new Set(keys).size), [1, 1, 1, 3]);
});

test('every game of the lab that decomposes anything has the pinned bytes of its key, and no pin is left over', () => {
  // (the tables' own pins, and the versions of the rules as they are: a version raised without new pins shows here)
  const pin = (name) => fs.readFileSync(new URL(`../training/data/${name}`, import.meta.url), 'utf8').split(/\s+/)[0];
  const committed = tableModelIdentity({ kind: 'independent', classes: 169, pins: { pair: pin('allin2-v1.sha256'), triple: pin('allin3-v1.sha256') } });
  const wanted = new Set();
  for (const seats of [4, 6, 9]) for (const stack of [15, 40]) for (const uneven of [false, true]) for (const anteBbPercent of [0, 100]) for (const payouts of [null, [5000, 3000, 2000]]) {
    const { spec, tables } = labSpecOf(preflopLabRequest({ seats, stacksBb: Array.from({ length: seats }, (_, i) => stack + (uneven ? i : 0)), anteBbPercent, payouts }), { pins: PINS, gainTarget: 0.009 });
    wanted.add(factorsKey(preflopEstimator(spec, tables, labDescriptor(seats, { pair: 1000, triple: 2000 }, { icm: payouts !== null })).factors, committed));
  }
  assert.deepEqual([...wanted].sort(), Object.keys(FACTORS_PINS).sort(), 'find the new pins with test/preflop-solver-factors-real.test.js (PF_ALLIN3_FILE) and put them in training/preflop-solver/factors.js');
  for (const sha256 of Object.values(FACTORS_PINS)) assert.match(sha256, /^[0-9a-f]{64}$/);
});

test('what the estimate of a start names is what its solve decomposes', () => {
  for (const [name, game, model] of CASES) {
    const made = model();
    const { want } = factorsOf(game, made);
    assert.deepEqual(preflopEstimator(game.spec, game.tables, descriptorOf(made)).factors, want, name);
  }
});

test('a solve given its factors is the solve that decomposes them, byte for byte, and says none; one asked for them says them', () => {
  for (const [name, game, model] of CASES) {
    const { key, bytes } = factorsOf(game, model());
    const plain = solved(game, model());
    assert.equal(plain.made, null, `${name}: nobody asked`);
    const asked = solved(game, model(), { key, bytes: null });
    assert.deepEqual([asked.made?.key, Buffer.compare(asked.made.bytes, bytes)], [key, 0], name);
    const given = solved(game, model(), { key, bytes });
    assert.equal(given.made, null, `${name}: they were given`);
    assert.deepEqual([Buffer.compare(asked.bytes, plain.bytes), Buffer.compare(given.bytes, plain.bytes)], [0, 0], name);
  }
});

/** Other factors that pass for these: the last owner class' first value is another, and that is not the class that is looked at. */
function passingFor({ want, bytes }) {
  const other = Uint8Array.from(bytes);
  new Float64Array(other.buffer)[C * C * want.rank + (C - 1) * want.rank] *= 1.5;
  return other;
}

test('the factors that were given are the ones that are read: others that pass for them give another result', () => {
  for (const [name, game, model] of CASES) {
    const own = factorsOf(game, model());
    assert.notEqual(Buffer.compare(solved(game, model(), { key: own.key, bytes: passingFor(own) }).bytes, solved(game, model()).bytes), 0, name);
  }
});

test('bytes that are not this model\'s factors are not used: the solve decomposes them itself, and says them', () => {
  for (const [name, game, model] of CASES) {
    const { want, key, bytes } = factorsOf(game, model());
    const expected = solved(game, model()).bytes;
    const changed = (change) => { const out = Uint8Array.from(bytes); change(new Float64Array(out.buffer)); return out; };
    const owner = model().m.findIndex((mass) => mass > 0);
    const wrong = {
      short: bytes.subarray(8), long: Uint8Array.from([...bytes, ...new Uint8Array(8)]), 'no bytes': 'factors',
      'not a number': changed((x) => { x[x.length - 1] = Number.NaN; }), 'not finite': changed((x) => { x[C * want.rank + 3] = Infinity; }),
      // another rule's: every class of it is other, so the class that is decomposed again is too
      'a matrix of another rule': changed((x) => { x[(3 * C + owner) * want.rank] += 1e-12; }),
      'the values of another rule': changed((x) => { x[x.length - C * want.rank + owner * want.rank] += 1e-12; }),
    };
    for (const [what, given] of Object.entries(wrong)) {
      const { bytes: got, made } = solved(game, model(), { key, bytes: given });
      assert.deepEqual([Buffer.compare(got, expected), made?.key, Buffer.compare(made?.bytes ?? new Uint8Array(0), bytes)], [0, key, 0], `${name}: ${what}`);
    }
    // under another key they are another model's or another rule's: not used (these would show in the result), and nothing is said
    // to whoever asked for those
    const { bytes: got, made } = solved(game, model(), { key: 'f'.repeat(64), bytes: passingFor({ want, bytes }) });
    assert.deepEqual([Buffer.compare(got, expected), made], [0, null], name);
  }
});

test('the bytes a solve is given fit in what is reckoned for it: beside the model, they and the factors made of them stay under its largest phase', () => {
  // The smallest games, on one thread, leave the least room (their largest phase is the nearest to the decomposition's). The copy the
  // look at one owner class makes comes on top for a moment: it is within what a solve is let have of its estimate (1.7 times).
  for (const seats of [4, 5]) for (const payouts of [null, [5000, 3000, 2000]]) {
    const { spec, tables } = labSpecOf(preflopLabRequest({ seats, stacksBb: Array(seats).fill(15), anteBbPercent: 100, payouts }), { pins: PINS, gainTarget: 0.009 });
    const estimate = preflopEstimator(spec, tables, labDescriptor(seats, { pair: 228_600, triple: 19_651_352 }, { icm: payouts !== null }));
    const { total, resident, phases } = estimate({ threads: 1 });
    const bytes = factorsBytes(estimate.factors);
    const what = `${seats} seats, ${payouts === null ? 'chips' : 'prize money'}`;
    if (payouts === null) {
      assert.ok(phases.decompose + resident + bytes <= total, what);
      assert.ok(phases.decompose + resident + 2 * bytes <= 1.1 * total, what);
    } else {
      // (#581) in prize money what the start brought is counted by itself: the factors as they came and their array, the tables' files too
      // and the readers' copy of those
      assert.ok(resident >= 2 * bytes + 3 * (228_600 + 19_651_352), what);
      assert.ok(phases.decompose + resident <= total, what);
    }
  }
});

test('worker threads read the factors that were given in place, and give the same bytes', async () => {
  for (const [name, game, model] of CASES) {
    const { key, bytes } = factorsOf(game, model());
    const expected = solved(game, model()).bytes;
    for (const factors of [{ key, bytes }, { key, bytes: null }]) {
      const solver = await createPreflopWorkerSolver({ ...game, model: model(true), threads: 2, factors });
      try {
        await solver.step(game.spec.maxIterations);
        assert.equal(Buffer.compare(encodeResult(await solver.result()), expected), 0, name);
        assert.deepEqual(solver.sharedInputs(), new Array(solver.threads).fill(true));
        assert.equal(Buffer.compare(solver.factors()?.bytes ?? new Uint8Array(0), factors.bytes === null ? bytes : new Uint8Array(0)), 0);
      } finally { await solver.close(); }
    }
  }
});
