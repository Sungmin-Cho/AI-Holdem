// Tournament spots in the lab service and its HTTP routes (#445 PR-C): solved by the lab's own solver child, answered in
// prize-equivalent big blinds (against an oracle written in the test: test/helpers/icm-oracle.mjs), never recorded in
// the trainer record, refused by reason, and gated as every other lab request.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createLabService } from '../tools/lab-service.js';
import { startDrillServer } from '../tools/drill-server.js';
import { startLabSolver } from '../tools/lab-solver-process.js';
import { labGate } from '../tools/drill-cli.js';
import { flopBytes, perIterationMs } from '../training/solver/flop-limits.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { normalizeSpec, specDigest } from '../training/solver/spot.js';
import { expectedAt, solveIcm } from './helpers/icm-oracle.mjs';
import { openRun } from './helpers/lab-flop-worker.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

// The lab keeps nothing in the event loop (its worker and timers are unref'd): the test holds it while it waits.
const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const TOKEN = 'lab-icm-token';
const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' };
const TURN = { ...RIVER, street: 'turn', turnLine: undefined, board: ['Ks', '9d', '4c', '7h'] };
const FLOP = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'flop', board: ['Ks', '9d', '4c'], tree: 'minimal' };
// Six seats in the preflop order (UTG, HJ, CO, BTN, SB, BB): the button has 10, the big blind 12.
const ICM = { stacks: [30, 25, 20, 10, 15, 12], payouts: 'sng-50-30-20' };
const RANGES = [{ AA: 1, KQs: 1, '76s': 1, 22: 1, JTs: 1 }, { QQ: 1, AQo: 1, 99: 1, '65s': 1, KJs: 1 }];
// A node's values are shown to the third decimal, a grade's share to the fourth.
const SHOWN = 5e-4 + 1e-9;
const SHARE = 5e-5 + 1e-9;

const training = (store, name) => path.join(store, '.training', name);
const record = (store) => (fs.existsSync(training(store, 'lab-trainer.json')) ? fs.readFileSync(training(store, 'lab-trainer.json'), 'utf8') : null);
const codeOf = async (promise) => { try { await promise; return null; } catch (error) { return error.code ?? String(error); } };
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const close = (actual, want, tolerance, what) => assert.ok(typeof actual === 'number' && Math.abs(actual - want) <= tolerance, `${what}: ${actual} against ${want}`);

function lab(t, options = {}) {
  const store = createOwnedTempDir('lab-icm');
  const service = createLabService({ storeDir: store, ...options });
  t.after(() => service.dispose());
  return { store, service };
}
const tagged = async (what, promise) => { try { return await promise; } catch (error) { error.message = `${what}: ${error.message}`; throw error; } };
async function solved(service, spotId, options = {}) {
  let progress = await service.solve({ spotId, ...options });
  for (let k = 0; progress.state === 'running' || progress.state === 'starting'; k += 1) {
    assert.ok(k < 4000, 'the solve finishes');
    await sleep(15);
    progress = await service.status(progress.solveId);
  }
  assert.equal(progress.state, 'done');
  return progress;
}
/** A preset spot with the test's ranges: its id, and its normal form as the lab handed it. */
async function edited(service, input) {
  const { spotId } = await service.spot(input, () => {});
  const made = await service.editSpot({ spotId, ranges: RANGES }, () => {});
  return { spotId: made.spotId, spec: normalizeSpec(made.spec), context: made.context, estimate: made.estimate };
}

test('the lab\'s child solves a tournament river, turn and flop, and answers in prize-equivalent big blinds', async (t) => {
  const { service } = lab(t);
  const cases = [
    { input: { ...RIVER, depth: 10, icm: ICM }, iterations: 20, asked: [[[], 0, ['Ah', 'Ad']], [[], 0, ['Kh', 'Qh']], [[0], 1, ['Qh', 'Qd']], [[1], 1, ['Ac', 'Qd']], [[1], 1, ['8c', '8d']]] },
    { input: { ...TURN, depth: 10, icm: ICM }, iterations: 6, asked: [[[], 0, ['Ah', 'Ad']], [[0, 0, '2c'], 0, ['7c', '6c']], [[0, 0, '2c'], 0, ['Jd', 'Td']], [[1], 1, ['9h', '9c']], [[1], 1, ['8s', '8h']]] },
    // A flop is asked by class: every hand of it, in the range.
    { input: { ...FLOP, depth: 10, icm: ICM }, iterations: 3, threads: 2, asked: [[[], 0, 'AA'], [[0], 1, 'QQ'], [[1], 1, 'AQo'], [[1, 1, '2c'], 0, '76s']] },
  ];
  let previous = null;
  const seen = { outside: 0, inside: 0, graded: {}, rows: 0 };
  for (const { input, iterations, threads, asked } of cases) {
    const spot = await edited(service, input);
    assert.equal(spot.spec.utility.kind, 'icm');
    const done = await solved(service, spot.spotId, { iterations, ...(threads ? { threads } : {}), ...(previous ? { replace: previous } : {}) });
    previous = done.solveId;
    assert.deepEqual([done.revision, Object.keys(done.icm ?? {}).sort()], [iterations, ['gainShares', 'gains', 'potValues']]);
    // The same solve, iterated by cfr.js here: the same strategies (the kernel and cfr.js agree to the bit).
    const reference = solveIcm(spot.spec, iterations, { whole: input.street === 'flop' });
    for (const [route, side, hand] of asked) {
      if (typeof hand === 'string') {
        const { node } = await tagged(`${route} ${hand}`, service.node({ solveId: done.solveId, path: route, detail: hand, revision: done.revision }, () => {}));
        assert.ok(node.detail.length > 0, `${route} ${hand}`);
        for (const row of node.detail) {
          const want = expectedAt(reference, route, side, row.cards);
          assert.equal(want.outside, false);
          want.ev.forEach((value, a) => close(row.ev[a], value, SHOWN, `flop ${route} ${row.cards} action ${a}`));
          seen.rows += 1;
        }
        continue;
      }
      const { node } = await tagged(`${input.street} ${route} ${hand}`, service.node({ solveId: done.solveId, path: route, side, hand, revision: done.revision }, () => {}));
      assert.equal(node.hand.reached, true, `${input.street} ${route} ${hand}`);
      const want = expectedAt(reference, route, side, hand);
      assert.equal(node.hand.outside === true, want.outside);
      seen[want.outside ? 'outside' : 'inside'] += 1;
      want.ev.forEach((value, a) => close(node.hand.ev[a], value, SHOWN, `${input.street} ${route} ${hand} action ${a}`));
      const best = Math.max(...want.ev);
      for (let action = 0; action < want.ev.length; action += 1) {
        const { grade } = await tagged(`grade ${input.street} ${route} ${hand} ${action}`, service.grade({ solveId: done.solveId, path: route, side, hand, action, revision: done.revision }, () => {}));
        // Every action of these decisions has a value: each grade is a comparison.
        assert.equal(grade.comparable, true, `${input.street} ${route} ${hand} ${action}: ${grade.reason}`);
        close(grade.gapShare, (best - want.ev[action]) / want.potValue, SHARE, `${input.street} ${route} ${hand} share of ${action}`);
        const where = `${input.street} ${want.outside ? 'outside' : 'inside'}`;
        seen.graded[where] = (seen.graded[where] ?? 0) + 1;
      }
    }
  }
  // Not a comparison of nothing: hands in and outside the ranges, graded, and every hand of the flop's classes.
  assert.ok(seen.outside >= 2 && seen.inside >= 5 && seen.rows >= 12, JSON.stringify(seen));
  for (const where of ['river inside', 'river outside', 'turn inside', 'turn outside']) assert.ok(seen.graded[where] >= 2, `${where}: ${JSON.stringify(seen.graded)}`);
});

test('a tournament flop\'s time estimate is twice the rounded chip one of the JavaScript kernel, which solves it (#445 PR-D design 6); the same flop in chips has the hot loops\' (#502)', async (t) => {
  const { service } = lab(t, { threads: () => 1 });
  const icm = await service.spot({ ...FLOP, depth: 10, icm: ICM }, () => {});
  const chips = await service.spot({ ...FLOP, depth: 10 }, () => {});
  assert.equal(typeof chips.estimate.perIterationMs, 'number');
  assert.equal(chips.estimate.perIterationMs, perIterationMs(chips.estimate.cells, chips.estimate.threads));
  assert.equal(icm.estimate.perIterationMs, 2 * perIterationMs(chips.estimate.cells, chips.estimate.threads, 'chip', false));
  assert.ok(chips.estimate.perIterationMs < icm.estimate.perIterationMs / 5);
  // And asked again (the estimate route), the same.
  const again = await service.estimate({ spotId: icm.spotId }, () => {});
  assert.equal(again.estimate.perIterationMs, icm.estimate.perIterationMs);
  assert.equal(icm.estimate.cells, chips.estimate.cells);
  // Its memory is counted with its own utility (general), the chip spot's in chips: the two differ.
  for (const [made, utility] of [[icm, 'general'], [chips, 'chip']]) {
    const kernelSpot = prepareKernelSpot(normalizeSpec(made.spec), { maxBytes: Infinity });
    assert.equal(made.estimate.bytes, flopBytes(kernelSpot, made.estimate.threads), utility);
  }
  assert.notEqual(icm.estimate.bytes, chips.estimate.bytes);
});

test('questions of a tournament, ante or other-depth spot carry no id and are not recorded; a 100BB chip spot\'s are', async (t) => {
  let hold = null;
  const gate = async (dir, options) => { if (hold) await hold(); return labGate(dir, options); };
  const { store, service } = lab(t, { dealSeed: () => 7, gate });
  const chips = await edited(service, RIVER);
  const first = await solved(service, chips.spotId, { iterations: 20 });
  // A record with a row in it: one chip question answered.
  const seeded = await service.deal({ solveId: first.solveId, side: 1 }, () => {});
  assert.equal((await service.answer({ questionId: seeded.question.questionId, action: 0 }, () => {})).recorded, true);
  assert.equal(JSON.parse(record(store)).rows.length, 1);
  const asked = await service.deal({ solveId: first.solveId, side: 1 }, () => {});
  assert.match(asked.question.questionId, /^[0-9a-f]{24}$/);
  const history = JSON.stringify(await service.trainerHistory({ period: 'all' }, () => {}));
  const bytes = record(store);
  // An answer to the chip question, held at the gate while a tournament solve takes the chip solve's place: refused,
  // nothing written, nothing sent.
  let previous;
  hold = async () => { hold = null; previous = (await solved(service, (await service.spot({ ...RIVER, depth: 10, icm: ICM }, () => {})).spotId, { iterations: 12, replace: first.solveId })).solveId; };
  const sent = [];
  assert.equal(await codeOf(service.answer({ questionId: asked.question.questionId, action: 0 }, (payload) => sent.push(payload))), 'LAB_NOT_FOUND');
  assert.deepEqual([sent, record(store)], [[], bytes]);
  assert.equal(typeof previous, 'string', 'the tournament solve took its place while the answer waited');
  // Each alone (a tournament spot at the 100BB of a chip spot, no ante: the button has 100 and the big blind more), then together.
  const deep = { stacks: [130, 125, 120, 100, 115, 112], payouts: 'sng-50-30-20' };
  for (const input of [{ ...RIVER, icm: deep }, { ...RIVER, ante: 'bb' }, { ...RIVER, depth: 40 }, { ...RIVER, depth: 10, ante: 'bb', icm: ICM }]) {
    // As preset, and edited.
    for (const spotId of [(await service.spot(input, () => {})).spotId, (await edited(service, input)).spotId]) {
      const done = await solved(service, spotId, { iterations: 12, replace: previous });
      previous = done.solveId;
      const { question } = await service.deal({ solveId: done.solveId, side: 0 }, () => {});
      assert.equal(Object.hasOwn(question, 'questionId'), false, JSON.stringify(input));
      const { grade } = await service.grade({ solveId: done.solveId, path: question.path, side: 0, hand: question.hand, action: 0, revision: done.revision }, () => {});
      assert.equal(typeof grade.comparable, 'boolean');
    }
  }
  // The question of the chip solve, answered after its solve was replaced: refused, nothing written.
  assert.equal(await codeOf(service.answer({ questionId: asked.question.questionId, action: 0 }, () => {})), 'LAB_QUESTION_GONE');
  assert.equal(record(store), bytes);
  assert.equal(JSON.stringify(await service.trainerHistory({ period: 'all' }, () => {})), history);
  // A 100BB chip spot's question is still recorded, edited or not, in the same service.
  const again = await solved(service, chips.spotId, { iterations: 20, replace: previous });
  const fresh = await service.deal({ solveId: again.solveId, side: 1 }, () => {});
  await service.answer({ questionId: fresh.question.questionId, action: 0 }, () => {});
  assert.equal(JSON.parse(record(store)).rows.length, 2);
  assert.notEqual(JSON.stringify(await service.trainerHistory({ period: 'all' }, () => {})), history);
});

test('HTTP: a tournament spot, its refusals by reason, and its fields at the door', async (t) => {
  const { store, service } = lab(t);
  const handle = await startDrillServer({ storeDir: store, token: TOKEN, labService: service });
  t.after(() => handle.close());
  const ask = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/${route}`, { method, headers: { 'x-drill-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: JSON.parse(await response.text()) };
  };
  const made = await ask('POST', 'spot', { ...RIVER, depth: 10, ante: 'bb', icm: ICM });
  assert.equal(made.status, 200);
  assert.deepEqual(made.body.spec.utility, { kind: 'icm', stacks: [30, 25, 20, 7.5, 14.5, 8.5], payouts: [5000, 3000, 2000], seats: [5, 3] });
  assert.deepEqual([made.body.context.depth, made.body.context.ante, made.body.context.icm.payouts.presetId], [10, 'bb', 'sng-50-30-20']);
  assert.notEqual(specDigest(normalizeSpec(made.body.spec)), specDigest(normalizeSpec((await ask('POST', 'spot', { ...RIVER, depth: 10, ante: 'bb' })).body.spec)));
  const refused = async (body) => { const { status, body: answer } = await ask('POST', 'spot', body); return [status, answer]; };
  const invalid = (reason) => [400, { ok: false, code: 'LAB_SPEC_INVALID', reason }];
  assert.deepEqual(await refused({ ...RIVER, depth: 10, icm: { ...ICM, stacks: [30, 25, 20, 11, 15, 12] } }), invalid('icm-stacks'));
  assert.deepEqual(await refused({ ...RIVER, depth: 10, icm: { ...ICM, payouts: [5000, 3000, 1000] } }), invalid('icm-payouts'));
  assert.deepEqual(await refused({ ...RIVER, depth: 10, icm: { ...ICM, payouts: 'winner-take-all' } }), invalid('icm-chip'));
  assert.deepEqual(await refused({ ...RIVER, depth: 5, flopLine: 'bet75-call', turnLine: 'bet75-call' }), invalid('depth'));
  // Five seats (HJ, CO, BTN, SB, BB), four paid the same: the button's 1997.5 behind is in the money whatever happens.
  assert.deepEqual(await refused({ ...RIVER, seated: 5, depth: 5, icm: { stacks: [0.01, 0.01, 2000, 0.51, 5], payouts: [2500, 2500, 2500, 2500] } }), invalid('icm-flat'));
  // The shapes: the big blind's ante only, the two ICM fields and no other, payouts named.
  for (const body of [{ ...RIVER, ante: 'sb' }, { ...RIVER, ante: true }, { ...RIVER, depth: 10, icm: { ...ICM, more: 1 } }, { ...RIVER, depth: 10, icm: { ...ICM, payouts: null } },
    { ...RIVER, depth: 10, icm: { stacks: ICM.stacks } }, { ...RIVER, depth: 10, icm: [ICM] }, { ...RIVER, depth: 10, icm: { ...ICM, stacks: ['30'] } }]) {
    assert.deepEqual(await refused(body), [400, { ok: false, code: 'USAGE' }], JSON.stringify(body));
  }
  // A flop named in a new field, or in the query of a method or a route no request has: a form no route has, and while a
  // measurement run is open, locked like every request that names a flop. Without one, the rest is as it was.
  const flopId = `flop-${'e'.repeat(24)}`;
  const named = [['POST', 'spot', { ...RIVER, depth: 10, icm: { ...ICM, payouts: 'flop' } }], ['POST', 'spot', { ...RIVER, depth: 10, icm: { stacks: ICM.stacks, payouts: flopId } }],
    ['PUT', `solve?x=${flopId}`], ['DELETE', `spot?street=flop`], ['POST', `nothing?x=${flopId}`], ['GET', `nothing?x=${flopId}`]];
  for (const [method, route, body] of named) assert.deepEqual(await ask(method, route, body), { status: 400, body: { ok: false, code: 'USAGE' } }, `${method} ${route}`);
  for (const [method, route] of [['PUT', 'solve?x=1'], ['POST', 'nothing'], ['GET', 'nothing']]) assert.deepEqual(await ask(method, route), { status: 404, body: { ok: false, code: 'NOT_FOUND' } }, `${method} ${route}`);
  fs.mkdirSync(path.join(store, '.training'), { recursive: true });
  fs.writeFileSync(training(store, 'drill-session.json'), JSON.stringify(openRun()));
  const files = () => fs.readdirSync(path.join(store, '.training')).sort().map((name) => [name, fs.statSync(training(store, name)).mtimeMs]);
  const before = JSON.stringify(files());
  for (const [method, route, body] of named) assert.deepEqual((await ask(method, route, body)).body, { ok: false, code: 'GRID_LOCKED' }, `${method} ${route}`);
  // A tournament spot's content is locked as every turn or river spot's is; one refused for what was asked is refused as
  // a chip spot is (before the gate: what was asked, nothing of the chart).
  assert.deepEqual(await ask('POST', 'spot', { ...RIVER, depth: 10, ante: 'bb', icm: ICM }), { status: 409, body: { ok: false, code: 'GRID_LOCKED' } });
  assert.deepEqual(await ask('POST', 'spot', { ...RIVER, depth: 10 }), { status: 409, body: { ok: false, code: 'GRID_LOCKED' } });
  assert.deepEqual(await ask('POST', 'spot', { ...FLOP, depth: 10, icm: ICM }), { status: 409, body: { ok: false, code: 'GRID_LOCKED' } });
  assert.deepEqual(await refused({ ...RIVER, depth: 10, icm: { ...ICM, payouts: 'winner-take-all' } }), invalid('icm-chip'));
  assert.deepEqual(await refused({ ...RIVER, depth: 5, flopLine: 'bet75-call', turnLine: 'bet75-call' }), invalid('depth'));
  assert.equal(JSON.stringify(files()), before, 'nothing was written');
});

// The two chart-view files as they are, byte for byte (a refresh of a recent view's time shows too).
const exposureBytes = (store) => ['grid-exposure-log.json', 'grid-exposures.json']
  .map((name) => (fs.existsSync(training(store, name)) ? fs.readFileSync(training(store, name), 'utf8') : null));
// The chart views a store has on record (the ledger's rows and the file's), less the time they were recorded at.
const exposures = (store) => ['grid-exposure-log.json', 'grid-exposures.json'].map((name) => {
  if (!fs.existsSync(training(store, name))) return [];
  const read = JSON.parse(fs.readFileSync(training(store, name), 'utf8'));
  return (Array.isArray(read) ? read : read.rows).map(({ at: _at, ...row }) => row);
});

test('a spot\'s digest is made before the gate: a spot whose digest cannot be made is refused with nothing recorded or sent', async (t) => {
  const events = [];
  let failing = false;
  const digestOf = (spec) => { events.push('digest'); if (failing) throw Object.assign(new Error('no digest'), { code: 'SOLVER_SPEC_INVALID' }); return specDigest(spec); };
  const gate = (dir, options) => { events.push('gate'); return labGate(dir, options); };
  // A clock of the test's: a chart view is recorded again only after an hour, so each refusal comes two hours later.
  let clock = Date.parse('2026-12-01T00:00:00.000Z');
  const { store, service } = lab(t, { digestOf, gate, threads: () => 1, now: () => clock });
  for (const input of [{ ...RIVER, depth: 10, icm: ICM }, { ...FLOP, depth: 10, icm: ICM }]) {
    const what = input.street;
    // Made, as preset and edited: the digest, then the gate.
    events.length = 0;
    const { spotId } = await service.spot(input, () => {});
    assert.deepEqual(events, ['digest', 'gate'], `${what} preset`);
    events.length = 0;
    await service.editSpot({ spotId, ranges: RANGES }, () => {});
    assert.deepEqual(events, ['digest', 'gate'], `${what} edited`);
    // Refused: no chart view is recorded and nothing is sent (a flop's refusal leaves through the gate with no chart).
    failing = true;
    for (const ask of [(send) => service.spot(input, send), (send) => service.editSpot({ spotId, ranges: RANGES }, send)]) {
      clock += 2 * 3_600_000;
      const before = exposureBytes(store);
      events.length = 0;
      const sent = [];
      assert.equal(await codeOf(ask((payload) => sent.push(payload))), 'LAB_SPEC_INVALID', what);
      assert.deepEqual(events, what === 'flop' ? ['digest', 'gate'] : ['digest'], what);
      assert.deepEqual(sent, [], what);
      assert.deepEqual(exposureBytes(store), before, what);
    }
    failing = false;
    // The control: at that time a spot whose digest is made records its views again.
    const rows = exposures(store)[0].length;
    await service.spot(input, () => {});
    assert.ok(exposures(store)[0].length > rows, `${what}: the views are recorded again`);
  }
});

test('HTTP: a flop tree whose raise cap is written -0 is the spot of 0; one refused for what was asked records nothing', async (t) => {
  // Raw JSON: JSON.stringify writes -0 as 0, so the bodies are written out by hand.
  const body = (maxRaises, bet = '0.5') => `{"seated":3,"potType":"srp","opener":"BTN","defender":"BB","street":"flop","board":["Ks","9d","4c"],"depth":5,`
    + `"icm":{"stacks":[5,10,12],"payouts":[6500,3500]},"tree":{"bet":[${bet}],"raise":[],"maxRaises":${maxRaises}}}`;
  assert.equal(JSON.parse(body('-0')).tree.maxRaises, -0);
  const made = [];
  for (const maxRaises of ['-0', '0']) {
    // (The same threads for both: the estimate is of them.)
    const { store, service } = lab(t, { threads: () => 1 });
    const handle = await startDrillServer({ storeDir: store, token: TOKEN, labService: service });
    t.after(() => handle.close());
    const raw = async (text) => {
      const response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/spot`, { method: 'POST', headers: { 'x-drill-token': TOKEN, 'content-type': 'application/json' }, body: text });
      return { status: response.status, body: JSON.parse(await response.text()) };
    };
    const written = () => (fs.existsSync(path.join(store, '.training')) ? fs.readdirSync(path.join(store, '.training')).sort() : []);
    const refused = await raw(body(maxRaises, '0'));
    assert.deepEqual([refused.status, refused.body.code], [400, 'LAB_SPEC_INVALID'], JSON.stringify(refused.body));
    assert.deepEqual(written(), [], 'nothing of the chart is recorded for a spot refused for what was asked');
    const spot = await raw(body(maxRaises));
    assert.equal(spot.status, 200, JSON.stringify(spot.body));
    assert.equal(spot.body.spec.tree.maxRaises, 0);
    made.push({ spec: spot.body.spec, estimate: spot.body.estimate, written: written(), views: exposures(store) });
  }
  // The same spot, and the same chart views recorded for it.
  assert.equal(specDigest(normalizeSpec(made[0].spec)), specDigest(normalizeSpec(made[1].spec)));
  assert.deepEqual(made[0].estimate, made[1].estimate);
  assert.deepEqual(made[0].written, made[1].written);
  assert.deepEqual(made[0].views, made[1].views);
  assert.ok(made[0].views[0].length > 0 && made[0].views[1].length > 0, 'the chart views are recorded once the spot is sent');
});

test('a tournament solve whose child is lost says nothing of what it had: no value, question or grade, nothing recorded', async (t) => {
  const made = [];
  const { store, service } = lab(t, { dealSeed: () => 7, createWorker: () => { const worker = startLabSolver(); made.push(worker); return worker; } });
  let previous = null;
  for (const [input, iterations] of [[{ ...TURN, depth: 10, icm: ICM }, 6], [{ ...FLOP, depth: 10, icm: ICM }, 2]]) {
    const spot = await edited(service, input);
    const done = await solved(service, spot.spotId, { iterations, ...(previous ? { replace: previous } : {}) });
    previous = done.solveId;
    // It answers, then its child ends.
    await service.node({ solveId: done.solveId, path: [], revision: done.revision }, () => {});
    const bytes = record(store);
    await made.at(-1).terminate();
    for (let k = 0; (await service.status(done.solveId)).state !== 'failed'; k += 1) { assert.ok(k < 400, 'the loss is seen'); await sleep(15); }
    const sent = [];
    const asked = [() => service.node({ solveId: done.solveId, path: [], revision: done.revision }, (payload) => sent.push(payload)),
      () => service.node({ solveId: done.solveId, path: [], detail: 'AA', revision: done.revision }, (payload) => sent.push(payload)),
      () => service.deal({ solveId: done.solveId, side: 0 }, (payload) => sent.push(payload)),
      () => service.grade({ solveId: done.solveId, path: [], side: 0, hand: ['Ah', 'Ad'], action: 0, revision: done.revision }, (payload) => sent.push(payload))];
    // (A flop's trainer and grade, and a turn's class detail, are refused as for any failed solve: nothing is read.)
    for (const ask of asked) assert.equal(await codeOf(ask()), 'LAB_FAILED', input.street);
    assert.equal(sent.some((payload) => payload?.node || payload?.question || payload?.grade), false, input.street);
    assert.equal(record(store), bytes);
  }
});
