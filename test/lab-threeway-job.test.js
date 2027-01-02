// The solver child's job (tools/lab-solver-job.js) on a spot of three players (issue 521): what its status says and when it
// stops saying it, when the solve is over, that it is read from its workers on every street, and what it refuses.
// The workers here run the real handler in this thread (test/helpers/fake-threeway-worker.mjs).
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createLabJob, createLabSolve } from '../tools/lab-solver-job.js';
import { cardInt, cardStr } from '../shared/poker-eval.js';
import { CONVERGED_SHARE } from '../training/solver/solution.js';
import { createLocalThreeway, estimateThreewayBytes } from '../training/solver/threeway-split.js';
import { createThreewaySolution } from '../training/solver/threeway-solution.js';
import { normalizeThreewaySpot, prepareThreewaySpot } from '../training/solver/threeway-spot.js';
import { threewayModel } from '../training/solver/threeway-utility.js';
import { EXPLOIT_POLICY_IDS, seedPlan } from '../training/solver/exploit.js';
import { fakes } from './helpers/fake-threeway-worker.mjs';
import { presetSpec } from './helpers/solver-kernel-fixtures.mjs';
import { even } from './helpers/solver-threeway-fixtures.mjs';

const RIVER = normalizeThreewaySpot({ schemaVersion: 1, kind: 'threeway', street: 'river', board: ['Ks', '9d', '4c', '7h', '2s'], pot: 9, stacks: [6.5, 7.5, 7.5], tree: 'small', line: null, observed: null,
  ranges: [{ AA: 1, QJs: 0.3 }, { JTs: 0.2, KQs: 1 }, { 88: 1, A9s: 0.6 }] });
const TURN = normalizeThreewaySpot({ ...RIVER, street: 'turn', board: RIVER.board.slice(0, 4), stacks: [6.5, 6.5, 6.5] });
// (Three stacks, so that the pot is worth another amount to each.)
const ICM = normalizeThreewaySpot({ ...RIVER, stacks: [6.5, 7, 7.5],
  utility: { kind: 'icm', stacks: [6.5, 7, 7.5, 14, 3], starts: [9.5, 10, 10.5, 14, 3], payouts: [5000, 3000, 2000], seats: [0, 1, 2] } });
const model = threewayModel({ pot: ICM.pot, stacks: even(6.5), utility: ICM.utility });
const WORTH = [0, 1, 2].map((p) => model.potValue(p));
const FOUND = ['gains', 'gainShares', 'maxGainShare', 'measuredAt', 'converged'];
const turns = async (count = 40) => { for (let k = 0; k < count; k += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const kernels = new Set();
afterEach(async () => { for (const kernel of kernels) { kernels.delete(kernel); await kernel.close(); } });

/**
 * A job in this thread. `gains(iteration)`: what the workers are said to have measured, in place of what they did. `held`:
 * the job waits at each pause until released. `faults`: of the workers, in the order they are made in.
 */
function drive({ faults = [], gains = null, held = false, now = () => 0 } = {}) {
  const said = [];
  const waiting = [];
  const pauses = [];
  const workers = fakes(faults);
  const lab = { said, workers: workers.made, options: null, kernel: null, pauses };
  const job = createLabJob({ now,
    pause: () => new Promise((resolve) => { if (held) pauses.push(resolve); else setImmediate(resolve); }),
    makeSolve: async (spec, options) => {
      lab.options = options;
      const made = await createLabSolve(spec, { ...options, createWorker: workers.createWorker });
      if (gains) made.kernel.gains = async () => ({ gains: gains(made.kernel.iteration), values: [0, 0, 0] });
      kernels.add(made.kernel);
      lab.kernel = made.kernel;
      return made;
    },
    post: (message) => { said.push(structuredClone(message)); for (const wake of waiting.splice(0)) wake(); } });
  const until = async (found) => { for (;;) { const at = said.find(found); if (at) return at; await new Promise((resolve) => { waiting.push(resolve); }); } };
  let next = 0;
  return Object.assign(lab, {
    tell: (message) => job.handle(message),
    ask(type, body = {}) { const id = (next += 1); job.handle({ id, type, ...body }); return until((message) => message.id === id); },
    async ends(from = said.length) { return until((message) => said.indexOf(message) >= from && (message.event === 'done' || message.event === 'failed')); },
    // Waits for the job's next pause. (One that never comes to it fails here.)
    async paused() { for (let k = 0; pauses.length === 0; k += 1) { assert.ok(k < 2000, 'the job does not come to a pause'); await turns(1); } },
    // Lets it go on from there, `then` having run while it stands.
    async release(then = () => {}) { await this.paused(); then(); pauses.shift()(); },
  });
}
const START = { target: 20, goal: 0, deadlineMs: 1e9, workers: 1, active: 1, maxBytes: 2 ** 32 };
// A start that is to be taken.
async function begin(lab, spec, start = {}) {
  const started = await lab.ask('start', { ...START, spec, ...start });
  assert.equal(started.ok, true, started.code);
  return started;
}
async function solved(spec, start = {}, options = {}) {
  const lab = drive(options);
  const ended = lab.ends(0);
  const started = await begin(lab, spec, start);
  const done = await ended;
  return { lab, started: started.result, done };
}
const refusal = ({ ok, code, reason = null }) => [ok, code, reason];

test('the status says what each of the three could gain, over what the pot is worth to that player, and the most of it', async () => {
  const gains = [0.01, 0.036, 0.0225];
  const chips = await solved(RIVER, { target: 60 }, { gains: () => gains });
  assert.equal(chips.done.event, 'done');
  assert.deepEqual(chips.done.status, { players: 3, iteration: 60, revision: 60, target: 60, running: false, stopped: 'target',
    gains, gainShares: gains.map((gain) => gain / 9), maxGainShare: 0.036 / 9, measuredAt: 60, converged: true,
    approximate: { sidePot: true }, elapsedMs: 0, decisions: prepareThreewaySpot(RIVER).layout.decisionInstances, hands: prepareThreewaySpot(RIVER).hands.map((h) => h.c1.length) });
  // Before the first measurement nothing is known of them, whether they are small enough neither.
  const { gains: g, gainShares, maxGainShare, measuredAt, converged, iteration, running } = chips.started.status;
  assert.deepEqual([g, gainShares, maxGainShare, measuredAt, converged, iteration, running], [null, null, null, null, null, 0, true]);
  assert.deepEqual(Object.keys(chips.started.status), Object.keys(chips.done.status));
  // In prize money a pot is worth another amount to each: its share is of that, and it is said.
  assert.ok(new Set(WORTH).size === 3 && WORTH.every((value) => value > 0 && value < 9), String(WORTH));
  const icm = (await solved(ICM, {}, { gains: () => gains })).done.status;
  assert.deepEqual(icm.gainShares, gains.map((gain, p) => gain / WORTH[p]));
  assert.equal(icm.maxGainShare, Math.max(...icm.gainShares));
  assert.deepEqual([icm.icm, icm.approximate], [{ potValues: WORTH }, { sidePot: true }]);
  // (Of three stacks alike nothing is left out.)
  assert.deepEqual((await solved(TURN, { target: 1 })).done.status.approximate, { sidePot: false });
  assert.equal(Object.hasOwn(chips.done.status, 'icm'), false);
  // The one number of a heads-up solve is another thing: it is nowhere here.
  assert.doesNotMatch(JSON.stringify([chips.lab.said, icm]), /exploitab/i);
});

test('the largest of the three shares decides whether the solve is over and whether it has converged', async () => {
  const at = (...shares) => () => shares.map((share) => share * 9);
  const of = async (spec, gains, goal) => { const { status } = (await solved(spec, { target: 60, goal }, { gains })).done; return [status.stopped, status.iteration, status.converged]; };
  // At the goal it is over, a bit above it is not, whichever of the three it is; the mean would say otherwise.
  const up = (value) => { const bits = new Float64Array([value]); new BigUint64Array(bits.buffer)[0] += 1n; return bits[0]; };
  for (const p of [0, 1, 2]) {
    const one = (gain) => () => [0, 1, 2].map((x) => (x === p ? gain : 0));
    const goal = 0.027 / 9;
    assert.deepEqual(await of(RIVER, one(0.027), goal), ['goal', 20, true], `player ${p}`);
    assert.deepEqual(await of(RIVER, one(up(0.027)), goal), ['target', 60, true], `player ${p}, a bit more`);
    const edge = CONVERGED_SHARE * 9;
    assert.equal(edge / 9, CONVERGED_SHARE);
    assert.deepEqual(await of(RIVER, one(edge), 0), ['target', 60, true], `player ${p}, converged`);
    assert.deepEqual(await of(RIVER, one(edge * 1.0000001), 0), ['target', 60, false], `player ${p}, not converged`);
  }
  // In prize money: over what the pot is worth to that player.
  const worth = (share, p) => () => [0, 1, 2].map((x) => (x === p ? share * WORTH[p] : 0));
  for (const p of [0, 1, 2]) {
    assert.deepEqual(await of(ICM, worth(0.0029, p), 0.003), ['goal', 20, true], `prize money, player ${p}`);
    assert.deepEqual(await of(ICM, worth(0.0051, p), 0.003), ['target', 60, false], `prize money, player ${p}, too much`);
  }
  assert.deepEqual(await of(RIVER, at(0.002, 0.0031, 0.002), 0.003), ['target', 60, true]);
  // The last iteration asked for is measured whichever it is: a solve may be over with its first (which is the least that is said of
  // the time of a spot that is refused, training/solver/threeway-limits.js).
  const first = (await solved(RIVER, { target: 1, goal: 0.003 }, { gains: at(0.002, 0.0029, 0.002) })).done.status;
  assert.deepEqual([first.stopped, first.iteration, first.converged], ['goal', 1, true]);
});

test('it is said of the strategies that are read alone whether they have converged', async () => {
  // Measured at every twentieth iteration and where it stops; in between the last gains are said, and when they were measured.
  let clock = 0;
  const measured = [];
  const lab = drive({ gains: (iteration) => { measured.push(iteration); return [0.009, 0, 0]; }, held: true, now: () => clock });
  const ended = lab.ends(0);
  await begin(lab, RIVER, { target: 30 });
  for (let k = 0; k < 25; k += 1) await lab.release(() => { clock += 1000; });
  await turns();
  const late = lab.said.filter(({ event }) => event === 'progress').at(-1).status;
  assert.deepEqual([late.iteration, late.measuredAt, late.maxGainShare, late.converged, late.elapsedMs], [25, 20, 0.001, null, 25_000]);
  const early = lab.said.find(({ event, status }) => event === 'progress' && status.iteration === 19).status;
  assert.deepEqual([early.measuredAt, early.maxGainShare, early.converged], [null, null, null]);
  for (let k = 25; k < 30; k += 1) await lab.release();
  const { status } = await ended;
  assert.deepEqual([status.iteration, status.measuredAt, status.converged, measured], [30, 30, true, [20, 30]]);
  // Told to go on, it is measured again where it stops.
  const again = lab.ends();
  const { result } = await lab.ask('more', { target: 31, deadlineMs: 1e9 });
  assert.deepEqual([result.status.running, result.status.converged, result.status.measuredAt], [true, true, 30]);
  await lab.release();
  assert.deepEqual([(await again).status.measuredAt, measured], [31, [20, 30, 31]]);
});

test('on a turn and on a river, for prize money too, it answers what the solve in one thread answers, from its workers, and again after it went on', async () => {
  for (const [spec, workers, target] of [[RIVER, 1, 30], [TURN, 2, 3], [ICM, 1, 3]]) {
    const spot = prepareThreewaySpot(spec);
    const local = createLocalThreeway({ spot }).solver;
    const { lab, done } = await solved(spec, { workers, active: workers, target });
    assert.equal(lab.workers.length, workers);
    for (const iterations of [target, target + 2]) {
      while (local.iteration < iterations) local.iterate();
      if (iterations > target) {
        const ended = lab.ends();
        await lab.ask('more', { target: iterations, deadlineMs: 1e9 });
        assert.equal((await ended).event, 'done');
      }
      const { status } = (await lab.ask('status')).result;
      const { gains } = local.gains();
      assert.deepEqual([status.iteration, status.gains, status.hands], [iterations, gains, spot.hands.map((h) => h.c1.length)]);
      const expected = createThreewaySolution({ spot, solver: { ...local, get iteration() { return local.iteration; }, strategies: async (list) => local.strategies(list), valuesBelow: async (...query) => local.valuesBelow(...query) } });
      const paths = [[], [0], [1], [0, 0], [0, 1]];
      const hand = (p) => { const { c1, c2 } = spot.hands[p]; return [cardStr(c1[0]), cardStr(c2[0])]; };
      for (const path of paths) {
        const plain = await lab.ask('node', { path, revision: iterations });
        assert.equal(plain.ok, true, plain.code);
        assert.deepEqual(plain.result.node, await expected.node(path), `${spec.street} ${path}`);
        assert.deepEqual(plain.result.status, status);
        const { player } = plain.result.node;
        const asked = { side: player, hand: hand(player), detail: plain.result.node.classes[0]?.cls ?? null };
        assert.deepEqual((await lab.ask('node', { path, revision: iterations, ...asked })).result.node, await expected.node(path, asked), `${spec.street} ${path}, one hand`);
      }
    }
    assert.equal((await lab.ask('node', { path: [], revision: target })).code, 'LAB_STALE');
    // A hand of no range is said to be outside, the third player's too; one of another player is no question.
    const last = await lab.ask('node', { path: [0, 0], side: 2, hand: ['3c', '3d'], revision: target + 2 });
    assert.deepEqual(last.result.node.hand, { cards: ['3c', '3d'], outside: true, reached: false });
    assert.equal((await lab.ask('node', { path: [0, 0], side: 1, hand: ['3c', '3d'], revision: target + 2 })).code, 'SOLVER_PATH_INVALID');
    assert.equal(done.status.players, 3);
  }
  assert.ok(cardInt('3c') >= 0);
});

test('it starts on the workers it was admitted with, or not at all', async () => {
  const spot = prepareThreewaySpot(TURN);
  const bytes = (threads) => estimateThreewayBytes(spot, { threads }).total;
  const start = async (options, faults = []) => { const lab = drive({ faults }); const reply = await lab.ask('start', { ...START, spec: TURN, target: 1, ...options }); return { lab, reply }; };
  const { lab, reply } = await start({ workers: 2, active: 2, maxBytes: bytes(2) });
  assert.deepEqual([reply.ok, reply.result.bytes, lab.workers.length], [true, bytes(2), 2]);
  // A byte less is fewer workers, or none: the service does not ask for that.
  for (const options of [{ workers: 2, maxBytes: bytes(2) - 1 }, { workers: 1, maxBytes: bytes(1) - 1 }]) {
    const { lab: none, reply: refused } = await start(options);
    assert.deepEqual([refused.code, none.workers.length], ['SOLVER_INTERNAL', 0], JSON.stringify(options));
  }
  // Nor for a tree that is too large, whatever the memory: a flop from 20 big blinds.
  const deep = normalizeThreewaySpot({ ...TURN, street: 'flop', board: TURN.board.slice(0, 3), pot: 8, stacks: [17.5, 17.5, 17.5] });
  const { lab: none, reply: refused } = await start({ spec: deep, workers: 1, maxBytes: 2 ** 40 });
  assert.deepEqual([refused.code, none.workers.length], ['SOLVER_INTERNAL', 0]);
  // More workers than a river has use for are not what it was admitted with.
  assert.equal((await start({ spec: RIVER, workers: 2 })).reply.code, 'SOLVER_INTERNAL');
  // A thread that cannot make an array as it starts: past the admission the solve failed, it is not too large.
  const tight = { change: (answer, type) => (type === 'init' ? { ...answer, type: 'error', code: 'SOLVER_TOO_LARGE', message: 'no memory' } : undefined) };
  assert.equal((await start({ workers: 2 }, [{}, tight])).reply.code, 'SOLVER_INTERNAL');
  // Only as many compute at once as the start says: the two workers of a held first iteration are not both asked.
  const asked = [];
  const slow = (k) => ({ act: (worker, type) => { asked.push([k, type]); return type === 'eval'; } });
  await start({ workers: 2, active: 1 }, [slow(0), slow(1)]);
  await turns();
  assert.deepEqual(asked.filter(([, type]) => type === 'eval'), [[0, 'eval']]);
});

test('no request to a worker has a time of its own: how long an answer may take, the service says', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lab = drive({ faults: [{ act: (worker, type) => type === 'iterate' }] });
  const ended = lab.ends(0);
  await begin(lab, RIVER);
  await turns();
  t.mock.timers.tick(2 ** 31 - 1);
  await turns();
  assert.equal(lab.said.length, 1, 'the answer to the start alone');
  lab.workers[0].emit('exit', 1);
  assert.equal((await ended).event, 'failed');
});

test('a notice of the threads is heard at once and counts from the next traversal on; one that comes to a lost solve changes nothing', async () => {
  // How many workers compute at once, seen at the workers as each is asked: before the notice, and after it.
  const together = { before: [], after: [] };
  let at = 0;
  let told = false;
  const seen = (k) => ({
    act: (worker, type) => { if (type === 'eval') { at += 1; together[told ? 'after' : 'before'].push(at); } return false; },
    // It comes in the middle of the second traversal, which ends with the two it began with.
    before: (type, count) => { if (type !== 'eval') return; at -= 1; if (k === 0 && count === 2) { told = true; lab.tell({ type: 'threads', active: 1 }); } },
  });
  const lab = drive({ faults: [seen(0), seen(1)] });
  const ended = lab.ends(0);
  await begin(lab, TURN, { target: 2, workers: 2, active: 2 });
  assert.equal((await ended).event, 'done');
  assert.deepEqual(lab.said.filter(({ event }) => event === 'heard'), [{ event: 'heard', notices: 1 }]);
  assert.deepEqual(together.before, [1, 2, 1, 2]);
  assert.ok(together.after.length >= 8 && together.after.every((count) => count === 1), String(together.after));
  const lost = drive({ faults: [{ act: (worker, type, count) => { if (type === 'eval' && count === 1) { worker.emit('exit', 1); lost.tell({ type: 'threads', active: 1 }); return true; } return false; } }] });
  const failed = lost.ends(0);
  await begin(lost, TURN, { workers: 2, active: 2 });
  assert.equal((await failed).event, 'failed');
});

test('what is of two players alone is refused, with the reason, before a worker is made or asked', async () => {
  const body = { ...START, spec: RIVER };
  const lab = drive();
  const locks = [{ path: [], strategy: [[1], [0]] }];
  // (A bot that is taken with a spot of two: there it is the memory that is refused.)
  const exploit = (street) => { const { seeds, blocks } = seedPlan(street); return { policyId: EXPLOIT_POLICY_IDS[0], side: 0, seeds, blocks, replay: { seated: 6, potType: 'srp', opener: 'CO', defender: 'BB', lines: ['xx', 'xx'].slice(0, street === 'turn' ? 1 : 2) } }; };
  assert.equal((await lab.ask('start', { ...body, spec: presetSpec('river', 'light'), exploit: exploit('river'), maxBytes: 1 })).code, 'SOLVER_TOO_LARGE');
  assert.deepEqual(refusal(await lab.ask('start', { ...body, locks })), [false, 'LAB_SPEC_INVALID', 'threeway-locks']);
  assert.deepEqual(refusal(await lab.ask('start', { ...body, spec: ICM, locks })), [false, 'LAB_SPEC_INVALID', 'threeway-locks']);
  // (Against a bot: refused as it is of any spot that is not two players' in chips. The service says `exploit-spot` before that.)
  for (const spec of [RIVER, TURN]) assert.deepEqual(refusal(await lab.ask('start', { ...body, spec, exploit: exploit(spec.street) })), [false, 'LAB_SPEC_INVALID', null], spec.street);
  await assert.rejects(createLabSolve(RIVER, { locks, createWorker: () => assert.fail('a worker was made') }), { code: 'LAB_SPEC_INVALID', reason: 'threeway-locks' });
  assert.equal(lab.workers.length, 0);
  // The next start is taken; once it stands, no question is dealt or graded and no other view is made.
  const ended = lab.ends(0);
  await begin(lab, RIVER);
  await ended;
  const asked = lab.said.length;
  const grade = { path: [], side: 0, hand: ['As', 'Ah'], action: 0, revision: 20 };
  assert.deepEqual(refusal(await lab.ask('deal', { side: 0, revision: 20 })), [false, 'LAB_SPEC_INVALID', 'threeway-trainer']);
  assert.deepEqual(refusal(await lab.ask('grade', grade)), [false, 'LAB_SPEC_INVALID', 'threeway-trainer']);
  for (const more of [{ extra: true }, { equity: true }]) assert.deepEqual(refusal(await lab.ask('node', { path: [], revision: 20, ...more })), [false, 'LAB_SPEC_INVALID', 'threeway-views']);
  assert.deepEqual(refusal(await lab.ask('fill', { path: [], frequencies: [1, 0], revision: 20 })), [false, 'LAB_SPEC_INVALID', null]);
  assert.ok(lab.said.slice(asked).every((message) => !message.ok && !Object.hasOwn(message, 'result')));
  assert.equal((await lab.ask('node', { path: [], revision: 20 })).ok, true);
});

test('a solve that failed says nothing of what it found, whenever it failed: no gains, not whether it converged, no node', async () => {
  const bare = (status) => { assert.deepEqual([FOUND.filter((key) => Object.hasOwn(status, key)), status.players, status.stopped, status.running], [[], 3, 'failed', false]); };
  // While it stands, measured and read from: its worker goes.
  const { lab } = await solved(RIVER, {}, {});
  assert.equal((await lab.ask('node', { path: [], revision: 20 })).ok, true);
  assert.notEqual((await lab.ask('status')).result.status.gains, null);
  const gone = lab.ends();
  lab.workers[0].emit('exit', 1);
  bare((await gone).status);
  bare((await lab.ask('status')).result.status);
  assert.equal((await lab.ask('node', { path: [], revision: 20 })).code, 'LAB_FAILED');
  assert.equal((await lab.ask('more', { target: 40, deadlineMs: 1e9 })).code, 'LAB_FAILED');
  // While it runs, after a measurement: at an iteration, and at a measurement.
  for (const [type, count] of [['iterate', 21], ['gains', 2]]) {
    const { lab: other, done } = await solved(RIVER, { target: 60 }, { faults: [{ act: (worker, asked, nth) => { if (asked !== type || nth !== count) return false; worker.emit('exit', 1); return true; } }] });
    assert.equal(done.event, 'failed', type);
    bare(done.status);
    bare((await other.ask('status')).result.status);
  }
  // A measurement that throws with every worker there.
  const thrown = await solved(RIVER, { target: 60 }, { gains: (iteration) => { if (iteration === 40) throw new Error('injected'); return [1, 1, 1]; } });
  assert.equal(thrown.done.event, 'failed');
  bare(thrown.done.status);
  // At a pause between two iterations: it has not ended yet, and says nothing already. A notice that comes then is heard.
  const held = drive({ held: true });
  const over = held.ends(0);
  await begin(held, RIVER, { target: 40 });
  for (let k = 0; k < 20; k += 1) await held.release();
  await held.paused();
  assert.equal((await held.ask('status')).result.status.measuredAt, 20);
  held.workers[0].emit('exit', 1);
  await turns(2);
  const { status: between } = (await held.ask('status')).result;
  assert.deepEqual([FOUND.filter((key) => Object.hasOwn(between, key)), between.players, between.running, between.stopped], [[], 3, true, null]);
  assert.equal((await held.ask('node', { path: [], revision: 20 })).ok, false);
  held.tell({ type: 'threads', active: 1 });
  assert.deepEqual(held.said.at(-1), { event: 'heard', notices: 1 });
  await held.release();
  bare((await over).status);
  // While a node is read: neither it nor those behind it, nor what was read before.
  const during = await solved(TURN, { workers: 2, active: 2, target: 2 }, { faults: [{}, {}] });
  assert.equal((await during.lab.ask('node', { path: [0], revision: 2 })).ok, true);
  const seen = during.lab.said.length;
  const asked = [during.lab.ask('node', { path: [], revision: 2 }), during.lab.ask('node', { path: [0], revision: 2 }), during.lab.ask('status')];
  during.lab.workers[1].emit('exit', 1);
  assert.deepEqual((await Promise.all(asked)).map(({ ok, code }) => [ok, code]).slice(0, 2), [[false, 'LAB_FAILED'], [false, 'LAB_FAILED']]);
  bare((await asked[2]).result.status);
  assert.ok(during.lab.said.slice(seen).every((message) => !message.result?.node && FOUND.every((key) => !Object.hasOwn(message.result?.status ?? message.status ?? {}, key))));
  // An answer that is found to be wrong breaks the solve too.
  const wrong = await solved(RIVER, {}, { faults: [{ change: (answer, type) => (type === 'values' ? { ...answer, values: answer.values.map((list) => list.map(() => NaN)) } : undefined) }] });
  assert.equal((await wrong.lab.ask('node', { path: [], revision: 20 })).code, 'LAB_FAILED');
  await turns();
  bare((await wrong.lab.ask('status')).result.status);
});

test('a turn in prize money that its deadline stops ends with what each player could still gain, as not solved far enough', async () => {
  // Some boards take longer than is said of them (THREEWAY_ICM_FACTOR): this is what becomes of such a solve.
  let clock = 0;
  const lab = drive({ held: true, now: () => clock });
  const ended = lab.ends(0);
  await begin(lab, normalizeThreewaySpot({ ...ICM, street: 'turn', board: ICM.board.slice(0, 4) }), { target: 60, deadlineMs: 1000 });
  await lab.release();
  await lab.paused(); // (the first iteration is done in time: it is at the next that the clock says it is over)
  clock = 1001;
  await lab.release();
  const { event, status } = await ended;
  assert.deepEqual([event, status.stopped, status.running, status.converged, status.measuredAt], ['done', 'deadline', false, false, status.iteration]);
  assert.ok(status.iteration > 0 && status.iteration < 60, String(status.iteration));
  assert.deepEqual(status.gains, (await lab.kernel.gains()).gains, 'they are those of the strategies it stopped at');
  assert.ok(status.gains.length === 3 && status.gains.every((gain) => Number.isFinite(gain) && gain >= 0), String(status.gains));
  assert.equal(status.maxGainShare, Math.max(...status.gainShares));
  assert.ok(status.maxGainShare > 0.005, String(status.maxGainShare));
  assert.equal((await lab.ask('node', { path: [], revision: status.revision })).ok, true, 'and the strategies can be read');
});

test('a stop, a deadline and a request to go on that comes after a stop', async () => {
  let clock = 0;
  const lab = drive({ held: true, now: () => clock });
  const ended = lab.ends(0);
  await begin(lab, RIVER, { target: 60, deadlineMs: 1000 });
  await lab.release();
  await turns();
  assert.equal((await lab.ask('stop')).result.status.iteration, 1);
  await lab.release();
  const stopped = (await ended).status;
  // It is measured where it stopped: what is read then is what is said of it.
  assert.deepEqual([stopped.stopped, stopped.iteration, stopped.measuredAt, stopped.gains.length], ['stopped', 1, 1, 3]);
  assert.equal((await lab.ask('node', { path: [], revision: 1 })).ok, true);
  const late = lab.ends();
  await lab.ask('more', { target: 60, deadlineMs: 1000 });
  void lab.ask('stop');
  await lab.ask('more', { target: 60, deadlineMs: 1000 });
  await lab.release();
  await turns();
  clock = 5000;
  await lab.release();
  const { status } = await late;
  assert.deepEqual([status.stopped, status.iteration, status.measuredAt], ['deadline', 3, 3]);
  // A solve stopped before its first iteration has nothing to say and nothing to read.
  const none = drive({ held: true });
  const at = none.ends(0);
  await begin(none, RIVER);
  await none.ask('stop');
  await none.release();
  const { status: before } = await at;
  assert.deepEqual([before.iteration, before.gains, before.converged, before.measuredAt], [0, null, null, null]);
  assert.equal((await none.ask('node', { path: [] })).code, 'LAB_NOT_READY');
});
