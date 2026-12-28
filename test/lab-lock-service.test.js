// Locks set by hand in the lab service (#487 PR-C design 4.2–4.6): what a request with locks is checked for before the live
// solve is touched, how the strategy of a new lock is made by the basis's own solver (`fill`) past the gate, what the solve
// that takes the locks is (its identity, what its progress and content answers say), and what is refused, with the basis
// left as it was. Fake children answer as the job of tools/lab-solver-job.js does, or on purpose otherwise.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createLabService } from '../tools/lab-service.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { prepareSpot } from '../training/solver/spot.js';
import { nodeAt } from '../training/solver/solution.js';
import { LOCK_LIMITS, lockDigest } from '../training/solver/locks.js';
import { cardStr } from '../shared/poker-eval.js';
import { labGate } from '../tools/drill-cli.js';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' };
const BOT = Object.freeze({ policyId: 'calling-station-v3', side: 1 });
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const until = async (check, what) => { for (let k = 0; !check(); k += 1) { assert.ok(k < 400, what); await sleep(5); } };
const codeOf = async (promise) => { try { await promise; return null; } catch (error) { return error.code ?? String(error); } };
const reasonOf = async (promise) => { try { await promise; return null; } catch (error) { return [error.code, error.reason ?? null]; } };
const writeSession = (store) => {
  fs.mkdirSync(path.join(store, '.training'), { recursive: true });
  fs.writeFileSync(path.join(store, '.training', 'drill-session.json'), JSON.stringify({ sessionId: '11111111-1111-4111-8111-111111111111', mode: 'assessment',
    queue: [{ questionId: 'q1' }, { questionId: 'q2' }], index: 1, answers: [{ questionId: 'q1', action: 'fold' }], pending: null }));
};
const endSession = (store) => fs.rmSync(path.join(store, '.training', 'drill-session.json'), { force: true });
// A send that takes refusals inside the gate as the HTTP layer does (labSend).
const sender = () => { const told = []; const send = (payload) => { told.push(payload); }; send.refuse = (error) => { told.push({ refused: error.code, reason: error.reason ?? null }); }; send.told = told; return send; };

// Where a solve stands, as the job says it: done at revision `revision`.
const status = (more = {}) => ({ iteration: 40, revision: 40, target: 300, running: false, stopped: 'goal', exploitabilityBb: 0.1, exploitabilityShare: 0.02, measuredAt: 40,
  converged: false, elapsedMs: 5, decisions: 9, hands: [3, 4], ...more });
const STARTING = { iteration: 0, revision: 0, running: true, stopped: null };

/** A child that answers as `answer(message, worker)` says ({ ok, result } or { ok: false, code }; undefined: no answer). */
function scripted(answer) {
  const worker = new EventEmitter();
  worker.posted = [];
  worker.terminated = 0;
  worker.postMessage = (message) => {
    worker.posted.push(structuredClone(message));
    if (message.type === 'threads') return;
    setImmediate(() => {
      const reply = answer(message, worker);
      if (reply === undefined) return;
      Promise.resolve(reply).then((said) => { if (said !== undefined) worker.emit('message', { id: message.id, ...said }); });
    });
  };
  worker.terminate = async () => { worker.terminated += 1; setImmediate(() => worker.emit('exit', 1)); };
  worker.unref = () => {};
  worker.event = (message) => worker.emit('message', message);
  return worker;
}
// The strategy the fake job fills a decision with: each action's frequency for every hand (of the decision's shape).
function filled(spec, decision, frequencies) {
  const prepared = prepareSpot(spec);
  const node = nodeAt(prepared.tree, decision);
  const n = prepared.hands[node.player].c1.length;
  return frequencies.map((share) => Array(n).fill(share));
}
/**
 * The job's answers: a start with locks says how many and their digest; content says what was locked (the same, or as
 * `content` changes it); a fill makes the strategy above at the revision asked (or as `fill` says). `at` is where a solve
 * stands when it is read.
 */
function childOf({ start = (said) => said, content = (said) => said, fill = null, at = () => status(), more = () => status({ running: true }) } = {}) {
  return scripted((message, worker) => {
    if (message.type === 'start') {
      worker.spec = message.spec;
      worker.facts = message.locks ? { locked: { nodes: message.locks.length, hash: lockDigest(message.locks) } } : {};
      return { ok: true, result: { bytes: 1, ...start(worker.facts, message), status: status(STARTING) } };
    }
    if (message.type === 'more') return { ok: true, result: { status: more() } };
    if (message.type === 'stop') return { ok: true, result: { status: at() } };
    if (message.type === 'fill') {
      if (fill) return fill(message, worker);
      return { ok: true, result: { strategy: filled(worker.spec, message.path, message.frequencies), ...worker.facts, status: { ...at(), revision: message.revision } } };
    }
    const body = message.type === 'node' ? { node: { kind: 'decision', path: message.path } } : message.type === 'grade' ? { grade: { comparable: true } }
      : { question: { side: 0, hand: ['Ah', 'Kh'], path: [], history: [], node: { street: 'river' } } };
    return { ok: true, result: { ...body, ...content(worker.facts, message), status: at() } };
  });
}
function lab(t, options = {}) {
  const store = options.store ?? createOwnedTempDir('lab-lock-service');
  const workers = [];
  const make = options.make ?? (() => childOf());
  const service = createLabService({ storeDir: store, memory: () => 16 * 2 ** 30, createWorker: () => { const worker = make(workers.length); workers.push(worker); return worker; }, ...options.service });
  t.after(() => service.dispose());
  return { store, service, workers };
}
// The decisions of a spot, by their paths (a card is a step of its own).
function decisions(spec) {
  const out = [];
  (function visit(node, at) {
    if (node.type === 'decision') { out.push({ path: at, actions: node.actions.length, player: node.player }); node.children.forEach((child, a) => visit(child, [...at, a])); }
  })(prepareSpot(spec).tree.root, []);
  return out;
}
const even = (count) => Array.from({ length: count }, () => 1 / count);
// The basis: a plain solve of the river spot that has stood still at revision 40.
async function basis(t, options = {}) {
  const made = lab(t, options);
  const spot = await made.service.spot(RIVER, () => {});
  const started = await made.service.solve({ spotId: spot.spotId });
  made.workers[0].event({ event: 'done', status: status() });
  await until(() => made.service.status(started.solveId).state === 'done', 'the basis stands');
  const all = decisions(spot.spec);
  return { ...made, spot, solveId: started.solveId, all, root: all[0], facing: all.find((one) => one.actions === 3) };
}
const lockAt = (one, frequencies = even(one.actions)) => ({ path: one.path, frequencies });

test('a request with locks is refused for its form before the live solve is touched, and the basis is read as it was', async (t) => {
  const { service, workers, spot, solveId, root, facing, all } = await basis(t);
  const ask = (body) => reasonOf(service.solve({ spotId: spot.spotId, replace: solveId, ...body }, sender()));
  const fine = { locks: [lockAt(root)], basis: { revision: 40 } };
  const refused = (expected, body, what) => ask(body).then((got) => assert.deepEqual(got, expected, what));
  const form = ['LAB_SPEC_INVALID', 'locks'];
  await refused(['LAB_SPEC_INVALID', 'lock-bot'], { ...fine, exploit: BOT }, 'beside a bot');
  await refused(form, { locks: [] }, 'none');
  await refused(form, { locks: 'x' }, 'not a list');
  await refused(form, { locks: [{ ...lockAt(root), extra: 1 }], basis: { revision: 40 } }, 'a field of its own');
  await refused(form, { locks: [{ path: root.path }], basis: { revision: 40 } }, 'no frequencies');
  await refused(form, { locks: [{ path: [99], frequencies: null }] }, 'no such decision');
  await refused(form, { locks: [{ path: [...facing.path, 0], frequencies: null }] }, 'a fold, not a decision');
  await refused(form, { locks: [{ path: root.path, frequencies: null }, { path: [...root.path], frequencies: null }] }, 'the same decision twice');
  await refused(form, { locks: [lockAt(root, [1])], basis: { revision: 40 } }, 'another number of actions');
  await refused(form, { locks: [lockAt(facing, [0.3333, 0.3333, 0.3333])], basis: { revision: 40 } }, 'a sum short of 1');
  await refused(form, { locks: [lockAt(root, [1.5, -0.5])], basis: { revision: 40 } }, 'a frequency outside [0, 1]');
  await refused(form, { locks: [lockAt(root), lockAt(facing)], basis: { revision: 40 } }, 'two new frequencies');
  await refused(form, { locks: [lockAt(root)] }, 'frequencies without a basis');
  await refused(form, { locks: [lockAt(root)], basis: { revision: 0 } }, 'a basis of no revision');
  await refused(form, { locks: [lockAt(root)], basis: { revision: 40, more: 1 } }, 'a basis of another form');
  await refused(form, { locks: [{ path: root.path, frequencies: null }], basis: { revision: 40 } }, 'a basis with nothing new');
  await refused(form, { basis: { revision: 40 } }, 'a basis without locks');
  await refused(['LAB_TOO_LARGE', 'locks'], { locks: Array.from({ length: LOCK_LIMITS.nodes + 1 }, (_, k) => ({ path: [k], frequencies: null })) }, 'more decisions than a solve takes');
  assert.ok(all.length <= LOCK_LIMITS.nodes, 'this tree has fewer decisions than a solve takes: the count is refused before what they are');
  // Nothing was asked of the basis, nothing ended: it stands and is read as it was.
  assert.deepEqual(workers.map((worker) => worker.posted.map((message) => message.type).filter((type) => type !== 'threads')), [['start']]);
  assert.equal(workers[0].terminated, 0);
  assert.equal(service.status(solveId).state, 'done');
  const node = await service.node({ solveId, path: [], revision: 40 }, () => {});
  assert.deepEqual(node.node, { kind: 'decision', path: [] });
});

test('a flop or a tournament spot takes no locks, and a request with no locks goes on as on main', async (t) => {
  const { service, workers, spot, solveId, root } = await basis(t);
  // A flop is named: the refusal is told inside the gate.
  const send = sender();
  assert.deepEqual(await reasonOf(service.solve({ spotId: `flop-${'0'.repeat(24)}`, locks: [lockAt(root)], basis: { revision: 40 } }, send)), ['LAB_SPEC_INVALID', 'lock-spot']);
  assert.deepEqual(send.told, [{ refused: 'LAB_SPEC_INVALID', reason: 'lock-spot' }]);
  // A tournament spot of the turn or the river.
  const icm = await service.spot({ ...RIVER, depth: 10, icm: { stacks: [30, 25, 20, 10, 15, 12], payouts: 'sng-50-30-20' } }, () => {});
  assert.equal(icm.spec.utility === undefined, false, 'a tournament spot');
  assert.deepEqual(await reasonOf(service.solve({ spotId: icm.spotId, replace: solveId, locks: [lockAt(root)], basis: { revision: 40 } })), ['LAB_SPEC_INVALID', 'lock-spot']);
  assert.equal(service.status(solveId).state, 'done', 'the basis stands');
  // No locks: the same spot goes on as on main, in the same child.
  const again = await service.solve({ spotId: spot.spotId, iterations: 600 });
  assert.equal(again.solveId, solveId);
  assert.equal(Object.hasOwn(again, 'locks'), false);
  assert.deepEqual(workers.length, 1);
});

test('a new lock is made by the basis\'s solver, past the gate, and the solve that takes it says what it locked', async (t) => {
  const { service, workers, spot, solveId, facing } = await basis(t);
  const frequencies = [0.25, 0.5, 0.25];
  const sent = sender();
  const started = await service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(facing, frequencies)], basis: { revision: 40 } }, sent);
  // The basis was asked for the strategy of the decision, at the revision the request saw, then let go of.
  const fill = workers[0].posted.find((message) => message.type === 'fill');
  assert.deepEqual({ ...fill, id: 0 }, { id: 0, type: 'fill', path: facing.path, frequencies, revision: 40 });
  assert.equal(workers[0].terminated, 1);
  // The new solve was started with that strategy as its lock, and said it took it.
  const start = workers[1].posted.find((message) => message.type === 'start');
  assert.deepEqual(start.locks, [{ path: facing.path, strategy: filled(spot.spec, facing.path, frequencies) }]);
  assert.notEqual(started.solveId, solveId);
  // Its progress says the locks the service knows (their places and how many), and nothing else the child said.
  assert.deepEqual(started.locks, { paths: [facing.path], nodes: 1 });
  workers[1].event({ event: 'progress', status: status({ running: true, secret: 1, locks: { count: 1, players: [0, 1] }, exploit: { method: 'best-response', hero: 0, value: 1 } }) });
  await sleep(10);
  const told = service.status(started.solveId);
  assert.deepEqual(Object.keys(told).sort(), ['converged', 'decisions', 'elapsedMs', 'exploitabilityBb', 'exploitabilityShare', 'hands', 'iteration', 'locks', 'measuredAt',
    'revision', 'running', 'solveId', 'spotId', 'state', 'stopped', 'target'].sort());
  assert.deepEqual(told.locks, { paths: [facing.path], nodes: 1 });
  // Its content answers say what was locked, and of each lock which solve it was made from (content: through the gate).
  workers[1].event({ event: 'done', status: status({ iteration: 60, revision: 60 }) });
  await until(() => service.status(started.solveId).state === 'done', 'it stands');
  const node = await service.node({ solveId: started.solveId, path: [] }, () => {});
  assert.deepEqual(node.locked, { nodes: 1, hash: lockDigest(start.locks) });
  assert.deepEqual(node.lockBases, [{ path: facing.path, iteration: 40, gapShare: 0.02 }]);
  assert.equal(Object.hasOwn(node, 'exploit'), false, 'a partial lock has no exact best response');
  // Nothing of the fill was sent to the page: its answer is the new solve's progress only.
  assert.deepEqual(sent.told, []);
});

test('a solve with locks that failed says where it stood and nothing it measured; a plain one that failed is said as on main', async (t) => {
  const { service, workers, spot, solveId, facing } = await basis(t);
  const started = await service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(facing, [0, 1, 0])], basis: { revision: 40 } }, sender());
  // (The job measured the gap of a revision, then failed before that revision could be read: cd3.)
  workers[1].event({ event: 'failed', code: 'SOLVER_FAILED', status: status({ iteration: 1, revision: 1, measuredAt: 1, exploitabilityBb: 1.697, exploitabilityShare: 0.3, converged: true }) });
  await until(() => service.status(started.solveId).state === 'failed', 'it failed');
  const told = service.status(started.solveId);
  assert.deepEqual(Object.keys(told).sort(), ['decisions', 'elapsedMs', 'hands', 'iteration', 'locks', 'revision', 'running', 'solveId', 'spotId', 'state', 'stopped', 'target'].sort());
  // A plain solve that failed: its status as on main, what it measured included.
  const plain = await basis(t);
  plain.workers[0].event({ event: 'failed', code: 'SOLVER_FAILED', status: status({ exploitabilityBb: 1.697 }) });
  await until(() => plain.service.status(plain.solveId).state === 'failed', 'the plain one failed');
  assert.equal(plain.service.status(plain.solveId).exploitabilityBb, 1.697);
});

test('a solve with locks whose solver ends after it measured is failed, and says nothing it measured, standing or running (c3)', async (t) => {
  // The child exits (no failed event): the service marks the solve failed and lets it go. One that stood keeps the state it
  // had (`done`), so what it measured is left out by the mark alone (astra c3); one that ran is `failed` by its state too.
  const FAILED = ['decisions', 'elapsedMs', 'hands', 'iteration', 'locks', 'revision', 'running', 'solveId', 'spotId', 'state', 'stopped', 'target'];
  for (const [what, event] of [['standing', { event: 'done', status: status({ iteration: 80, revision: 80, measuredAt: 80, exploitabilityBb: 0.5, exploitabilityShare: 0.1, converged: true }) }],
    ['running', { event: 'progress', status: status({ iteration: 20, revision: 20, measuredAt: 20, exploitabilityBb: 0.5, exploitabilityShare: 0.1, running: true, stopped: null }) }]]) {
    const { service, workers, spot, solveId, facing } = await basis(t);
    const started = await service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(facing, [0, 1, 0])], basis: { revision: 40 } }, sender());
    workers[1].event(event);
    await until(() => service.status(started.solveId).measuredAt === event.status.measuredAt, `${what}: it measured`);
    assert.equal(service.status(started.solveId).exploitabilityBb, 0.5, `${what}: said while it is alive`);
    workers[1].emit('exit', 1);
    await until(() => service.status(started.solveId).state === 'failed', `${what}: it failed`);
    assert.deepEqual(Object.keys(service.status(started.solveId)).sort(), FAILED.sort(), what);
  }
});

test('an analysis asked for while a solve with locks holds the place hears of it as it stands when told; one that failed meanwhile holds no place (c1)', async (t) => {
  // The hold of the gate the analysis waits at (counted from when it is asked for) waits until the test lets it go, as when
  // another process holds the drill lock: the first is its turn's own, the second any that comes after it. (Where the
  // occupant was looked at before the hold that says it, the solve was told as it stood before it failed, with what it
  // measured: c1.)
  for (const waitAt of [1, 2]) {
    let armed = false;
    let holds = 0;
    let letGo = () => {};
    let heldUp;
    const waiting = new Promise((resolve) => { heldUp = resolve; });
    const gate = async (dir, hooks) => {
      if (armed && (holds += 1) === waitAt) await new Promise((resolve) => { letGo = resolve; heldUp(); });
      return labGate(dir, hooks);
    };
    const { service, workers, spot, solveId, facing } = await basis(t, { service: { gate } });
    const started = await service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(facing, [0, 1, 0])], basis: { revision: 40 } }, sender());
    // It runs, and has measured the gap of a revision.
    workers[1].event({ event: 'progress', status: status({ iteration: 20, revision: 20, measuredAt: 20, exploitabilityBb: 0.5, exploitabilityShare: 0.1, running: true, stopped: null }) });
    await until(() => service.status(started.solveId).measuredAt === 20, 'it measured');
    armed = true;
    const told = [];
    const send = (payload) => { told.push({ said: payload }); };
    send.refuse = (error) => { told.push({ refused: error.code, solve: error.solve, now: service.status(started.solveId) }); };
    // As the HTTP route does: what the service threw without saying it is said through the gate.
    const asked = service.analysisStart({ gameId: '11111111-1111-4111-8111-aaaaaaaaaaaa' }, send).catch((error) => service.refuse(error, send).catch(() => {}));
    // Held at the gate: the solve fails meanwhile (before the revision it measured could be read again: cd3).
    const failed = await Promise.race([asked.then(() => false), waiting.then(() => true)]);
    if (failed) {
      workers[1].event({ event: 'failed', code: 'SOLVER_FAILED', status: status({ iteration: 21, revision: 21, measuredAt: 21, exploitabilityBb: 0.4, exploitabilityShare: 0.08, running: false }) });
      await until(() => service.status(started.solveId).state === 'failed', 'it failed');
      letGo();
    }
    await asked;
    assert.equal(told.length, 1, `waiting at hold ${waitAt}`);
    if (waitAt === 1) {
      // Its own turn held up while the solve failed: a solve that failed holds no place, and is told to no one as holding it.
      // The analysis goes on as with the place free: to the game, which this store does not have.
      assert.equal(failed, true);
      assert.equal(told[0].refused, 'NOT_FOUND');
      continue;
    }
    // Refused in its own turn's hold, as the solve stood then: no hold comes after it that the solve could fail behind.
    assert.equal(failed, false);
    assert.equal(told[0].refused, 'LAB_OCCUPIED');
    assert.deepEqual(told[0].solve, told[0].now, `the solve as it stood when the refusal left (waiting at hold ${waitAt})`);
    assert.notEqual(told[0].solve.state, 'failed');
  }
});

test('a basis that ends while the gate that would let it go waits is no basis: no solve of its fill is started (c2)', async (t) => {
  // After a fill that succeeded, the hold of the gate in which the basis is let go of waits until the test lets it go, as when
  // another process holds the drill lock; the basis's child ends meanwhile. (Asked there only whether the lab is open, the
  // fill of a basis that is gone would be started: c2.)
  let armed = false;
  let letGo = () => {};
  let heldUp;
  const waiting = new Promise((resolve) => { heldUp = resolve; });
  const gate = async (dir, hooks) => {
    if (armed) { armed = false; await new Promise((resolve) => { letGo = resolve; heldUp(); }); }
    return labGate(dir, hooks);
  };
  const { service, workers, spot, solveId, root } = await basis(t, { service: { gate },
    make: (k) => (k > 0 ? childOf() : childOf({ fill: (message, worker) => { armed = true; return { ok: true, result: { strategy: filled(worker.spec, message.path, message.frequencies), status: status() } }; } })) });
  const send = sender();
  const asked = service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(root)], basis: { revision: 40 } }, send);
  await waiting;
  workers[0].emit('exit', 1);
  letGo();
  assert.deepEqual(await reasonOf(asked), ['LAB_STALE', 'lock-basis']);
  assert.deepEqual(send.told, [{ refused: 'LAB_STALE', reason: 'lock-basis' }]);
  assert.equal(workers.length, 1, 'no solve was started');
});

test('a solve whose place another tab took with the same decisions locked is not gone on with by its own id; a fill from a solve with locks is checked as its content is (c2)', async (t) => {
  let reading = status();
  // (The third solver says, of a fill, locks other than those it was started with.)
  const { service, workers, spot, solveId, root, facing } = await basis(t, { make: (k) => childOf({ at: () => reading,
    ...(k === 2 ? { fill: (message, worker) => ({ ok: true, result: { strategy: filled(worker.spec, message.path, message.frequencies), locked: { nodes: 1, hash: 'f'.repeat(64) }, status: { ...reading, revision: message.revision } } }) } : {}) }) });
  // Tab A locks the first decision; tab B, from A's solve (whose solver says A's locks with the fill), locks it again otherwise.
  const a = await service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(root, [1, 0])], basis: { revision: 40 } }, sender());
  reading = status({ iteration: 80, revision: 80 });
  workers[1].event({ event: 'done', status: reading });
  await until(() => service.status(a.solveId).state === 'done', 'A stands');
  const b = await service.solve({ spotId: spot.spotId, replace: a.solveId, locks: [lockAt(root, [0.3, 0.7])], basis: { revision: 80 } }, sender());
  assert.notEqual(b.solveId, a.solveId);
  assert.deepEqual(workers[2].posted.find((message) => message.type === 'start').locks, [{ path: root.path, strategy: filled(spot.spec, root.path, [0.3, 0.7]) }]);
  workers[2].event({ event: 'done', status: reading });
  await until(() => service.status(b.solveId).state === 'done', 'B stands');
  // Tab A asks for more of its solve, its lock kept: B holds the same decision, and is not A. Refused, B as it was.
  assert.deepEqual(await reasonOf(service.solve({ spotId: spot.spotId, replace: a.solveId, locks: [{ path: root.path, frequencies: null }], iterations: 900 }, sender())),
    ['LAB_STALE', 'lock-basis']);
  assert.deepEqual([workers[2].posted.filter((message) => message.type === 'more').length, service.status(b.solveId).target, workers.length], [0, reading.target, 3]);
  // A fill from B whose answer says locks B was not started with: B is let go of, as on a content answer that does; it is then
  // no basis, and no solve is started of the fill.
  assert.deepEqual(await reasonOf(service.solve({ spotId: spot.spotId, replace: b.solveId, locks: [{ path: root.path, frequencies: null }, lockAt(facing)], basis: { revision: 80 } }, sender())),
    ['LAB_STALE', 'lock-basis']);
  await until(() => workers[2].terminated === 1, 'B is let go of');
  assert.equal(workers.length, 3);
});

test('the locks a solve holds are its identity: kept as they are it goes on, changed it is another solve, and each lock keeps its own basis', async (t) => {
  // The second solve stands at revision 80 with another gap.
  let reading = status();
  const { service, workers, spot, solveId, root, facing, all } = await basis(t, { make: () => childOf({ at: () => reading }) });
  const first = await service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(facing, [0.2, 0.3, 0.5])], basis: { revision: 40 } }, sender());
  reading = status({ iteration: 80, revision: 80, exploitabilityShare: 0.01 });
  workers[1].event({ event: 'done', status: reading });
  await until(() => service.status(first.solveId).state === 'done', 'it stands');
  const kept = [{ path: facing.path, frequencies: null }];
  // The same locks, by the solve's id: the same solve goes on.
  const more = await service.solve({ spotId: spot.spotId, replace: first.solveId, locks: kept, iterations: 500 }, sender());
  assert.equal(more.solveId, first.solveId);
  assert.ok(workers[1].posted.some((message) => message.type === 'more'));
  workers[1].event({ event: 'done', status: reading });
  await until(() => service.status(first.solveId).state === 'done', 'it stands again');
  // Without its id, the same locks are not this solve's: refused, nothing changed.
  assert.deepEqual(await reasonOf(service.solve({ spotId: spot.spotId, locks: kept }, sender())), ['LAB_STALE', 'lock-basis']);
  // Without locks, the spot's solve with locks is not gone on with: it holds the place.
  assert.equal(await codeOf(service.solve({ spotId: spot.spotId })), 'LAB_OCCUPIED');
  // A decision the basis has no lock at cannot be kept.
  assert.deepEqual(await reasonOf(service.solve({ spotId: spot.spotId, replace: first.solveId, locks: [{ path: root.path, frequencies: null }] }, sender())), ['LAB_STALE', 'lock-basis']);
  assert.equal(workers.length, 2);
  // A second lock beside the first: a new solve, which keeps the first lock's strategy and basis, and has the second's own.
  const second = await service.solve({ spotId: spot.spotId, replace: first.solveId, locks: [...kept, lockAt(root, [0.4, 0.6])], basis: { revision: 80 } }, sender());
  assert.notEqual(second.solveId, first.solveId);
  const firstStart = workers[1].posted.find((message) => message.type === 'start');
  const secondStart = workers[2].posted.find((message) => message.type === 'start');
  assert.deepEqual(secondStart.locks[0], firstStart.locks[0], 'the kept lock is the same strategy');
  assert.deepEqual(secondStart.locks[1], { path: root.path, strategy: filled(spot.spec, root.path, [0.4, 0.6]) });
  workers[2].event({ event: 'done', status: reading });
  await until(() => service.status(second.solveId).state === 'done', 'it stands');
  const node = await service.node({ solveId: second.solveId, path: [] }, () => {});
  assert.deepEqual(node.lockBases, [{ path: facing.path, iteration: 40, gapShare: 0.02 }, { path: root.path, iteration: 80, gapShare: 0.01 }]);
  // The same locks in another order are the same solve: it goes on.
  const reordered = await service.solve({ spotId: spot.spotId, replace: second.solveId, locks: [{ path: root.path, frequencies: null }, ...kept], iterations: 500 }, sender());
  assert.equal(reordered.solveId, second.solveId);
  assert.equal(workers.length, 3);
  workers[2].event({ event: 'done', status: reading });
  await until(() => service.status(second.solveId).state === 'done', 'it stands again');
  // As many locks as it holds, all kept, one of them a decision it has no lock at: not this solve, and nothing goes on (c1).
  const third = all.find((one) => one.path.length > 0 && JSON.stringify(one.path) !== JSON.stringify(facing.path));
  const goneOn = workers[2].posted.filter((message) => message.type === 'more').length;
  assert.deepEqual(await reasonOf(service.solve({ spotId: spot.spotId, replace: second.solveId, locks: [...kept, { path: third.path, frequencies: null }], iterations: 900 }, sender())),
    ['LAB_STALE', 'lock-basis']);
  assert.deepEqual([workers[2].posted.filter((message) => message.type === 'more').length, workers.length], [goneOn, 3]);
  // Letting go of one: the other is kept as it was, and so is the basis it was made from (c1); of all: a solve without locks.
  const one = await service.solve({ spotId: spot.spotId, replace: second.solveId, locks: [{ path: root.path, frequencies: null }] }, sender());
  assert.deepEqual(workers[3].posted.find((message) => message.type === 'start').locks, [secondStart.locks[1]]);
  workers[3].event({ event: 'done', status: reading });
  await until(() => service.status(one.solveId).state === 'done', 'it stands');
  assert.deepEqual((await service.node({ solveId: one.solveId, path: [] }, () => {})).lockBases, [{ path: root.path, iteration: 80, gapShare: 0.01 }]);
  const none = await service.solve({ spotId: spot.spotId, replace: one.solveId }, sender());
  assert.equal(Object.hasOwn(workers[4].posted.find((message) => message.type === 'start'), 'locks'), false);
  assert.equal(Object.hasOwn(none, 'locks'), false);
});

test('a basis that is not as the request saw it is refused, and nothing changes', async (t) => {
  let reading = status();
  const { service, workers, spot, solveId, root } = await basis(t, { make: () => childOf({ at: () => reading }) });
  const ask = (body) => reasonOf(service.solve({ spotId: spot.spotId, ...body }, sender()));
  const stale = ['LAB_STALE', 'lock-basis'];
  assert.deepEqual(await ask({ replace: solveId, locks: [lockAt(root)], basis: { revision: 39 } }), stale, 'another revision');
  assert.deepEqual(await ask({ replace: 'x'.repeat(24), locks: [lockAt(root)], basis: { revision: 40 } }), stale, 'another solve named');
  assert.deepEqual(await ask({ locks: [lockAt(root)], basis: { revision: 40 } }), stale, 'none named');
  // One of another spot.
  const other = await service.spot({ ...RIVER, board: ['Qs', '8d', '3c', '7h', '2s'] }, () => {});
  assert.deepEqual(await reasonOf(service.solve({ spotId: other.spotId, replace: solveId, locks: [{ path: [], frequencies: [0.5, 0.5] }], basis: { revision: 40 } }, sender())), stale, 'another spot');
  // One that runs.
  await service.solve({ spotId: spot.spotId, iterations: 900 });
  assert.equal(service.status(solveId).state, 'running');
  assert.deepEqual(await ask({ replace: solveId, locks: [lockAt(root)], basis: { revision: 40 } }), stale, 'a running basis');
  assert.equal(workers[0].posted.filter((message) => message.type === 'fill').length, 0);
  assert.equal(workers[0].terminated, 0);
  assert.equal(workers.length, 1);
  reading = status();
});

test('a measurement run that opens before, during or after the fill keeps the basis as it was, and is told so', async (t) => {
  // Before: nothing is asked of the basis.
  {
    const { store, service, workers, spot, solveId, root } = await basis(t);
    writeSession(store);
    const send = sender();
    assert.equal(await codeOf(service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(root)], basis: { revision: 40 } }, send)), 'GRID_LOCKED');
    assert.equal(workers[0].posted.filter((message) => message.type === 'fill').length, 0);
    assert.deepEqual([workers[0].terminated, workers.length], [0, 1]);
  }
  // During (the fill's answer held until the run is open), and after it (a successful fill): the decision to let the basis go
  // is made inside the gate. A successful fill that the memory would then refuse is not told either (cd3): GRID_LOCKED, not
  // LAB_TOO_LARGE, which would say that the fill was made.
  for (const held of ['fill', 'admission']) {
    let release;
    let room = 16 * 2 ** 30;
    const answered = new Promise((resolve) => { release = resolve; });
    const { store, service, workers, spot, solveId, root } = await basis(t, { service: { memory: () => room },
      make: (k) => (k > 0 ? childOf() : childOf({ fill: (message, worker) => answered.then(() => ({ ok: true, result: { strategy: filled(worker.spec, message.path, message.frequencies), status: status() } })) })),
    });
    const send = sender();
    const asked = service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(root)], basis: { revision: 40 } }, send);
    await until(() => workers[0].posted.some((message) => message.type === 'fill'), 'the fill is asked');
    writeSession(store);
    if (held === 'admission') room = 1;
    release();
    assert.equal(await codeOf(asked), 'GRID_LOCKED', held);
    assert.deepEqual([workers[0].terminated, workers.length], [0, 1], `${held}: nothing ended or started`);
    // (The gate's verdict is thrown to the route, which writes it: nothing else is said, a refusal of the fill's included.)
    assert.deepEqual(send.told, [], held);
    endSession(store);
    const node = await service.node({ solveId, path: [], revision: 40 }, () => {});
    assert.deepEqual(node.node, { kind: 'decision', path: [] }, `${held}: the basis is read as it was`);
  }
});

test('letting go of one lock of two while a measurement run is open keeps the solve as it was, and is told so', async (t) => {
  const { store, service, workers, spot, solveId, root, facing } = await basis(t);
  const first = await service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(facing, [0.2, 0.3, 0.5])], basis: { revision: 40 } }, sender());
  workers[1].event({ event: 'done', status: status() });
  await until(() => service.status(first.solveId).state === 'done', 'it stands');
  const both = await service.solve({ spotId: spot.spotId, replace: first.solveId, locks: [{ path: facing.path, frequencies: null }, lockAt(root, [0.4, 0.6])], basis: { revision: 40 } }, sender());
  workers[2].event({ event: 'done', status: status() });
  await until(() => service.status(both.solveId).state === 'done', 'both stand');
  writeSession(store);
  const send = sender();
  assert.equal(await codeOf(service.solve({ spotId: spot.spotId, replace: both.solveId, locks: [{ path: root.path, frequencies: null }] }, send)), 'GRID_LOCKED');
  assert.deepEqual(send.told, [], 'the gate\'s verdict alone, thrown to the route');
  assert.deepEqual([workers[2].terminated, workers.length], [0, 3]);
  endSession(store);
  assert.equal(service.status(both.solveId).state, 'done');
});

test('a fill the basis refuses is said inside the gate with its reason; one of another shape or revision fails the basis', async (t) => {
  {
    const { service, workers, spot, solveId, root } = await basis(t, { make: () => childOf({ fill: () => ({ ok: false, code: 'LAB_SPEC_INVALID', reason: 'lock-unreached' }) }) });
    const send = sender();
    assert.deepEqual(await reasonOf(service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(root)], basis: { revision: 40 } }, send)), ['LAB_SPEC_INVALID', 'lock-unreached']);
    assert.deepEqual(send.told, [{ refused: 'LAB_SPEC_INVALID', reason: 'lock-unreached' }]);
    assert.deepEqual([workers[0].terminated, workers.length], [0, 1]);
  }
  // An older child, which does not know the request: refused with no reason, and the basis is read as it was.
  {
    const { service, workers, spot, solveId, root } = await basis(t, { make: () => childOf({ fill: () => ({ ok: false, code: 'LAB_SPEC_INVALID' }) }) });
    assert.deepEqual(await reasonOf(service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(root)], basis: { revision: 40 } }, sender())), ['LAB_SPEC_INVALID', null]);
    assert.deepEqual([workers[0].terminated, workers.length], [0, 1]);
    assert.deepEqual((await service.node({ solveId, path: [], revision: 40 }, () => {})).node, { kind: 'decision', path: [] });
  }
  for (const [what, fill] of [
    ['another shape', (message, worker) => ({ ok: true, result: { strategy: filled(worker.spec, message.path, message.frequencies).slice(1), status: status() } })],
    ['rows of another length', (message, worker) => ({ ok: true, result: { strategy: filled(worker.spec, message.path, message.frequencies).map((row) => row.slice(1)), status: status() } })],
    ['rows of no numbers', (message, worker) => ({ ok: true, result: { strategy: filled(worker.spec, message.path, message.frequencies).map((row) => row.map(String)), status: status() } })],
    ['rows that are no lists', (message, worker) => ({ ok: true, result: { strategy: filled(worker.spec, message.path, message.frequencies).map((row) => ({ ...row, length: row.length })), status: status() } })],
    ['another revision', (message, worker) => ({ ok: true, result: { strategy: filled(worker.spec, message.path, message.frequencies), status: status({ revision: 41 }) } })],
    ['no strategy', () => ({ ok: true, result: { status: status() } })]]) {
    const { service, workers, spot, solveId, root } = await basis(t, { make: () => childOf({ fill }) });
    assert.equal(await codeOf(service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(root)], basis: { revision: 40 } }, sender())), 'LAB_FAILED', what);
    await until(() => workers[0].terminated >= 1, `${what}: the basis is let go of`);
    assert.equal(workers.length, 1, what);
  }
});

test('locks that would not fit in memory are refused with what they need, and the basis stands', async (t) => {
  let room = 16 * 2 ** 30;
  const { service, workers, spot, solveId, root } = await basis(t, { service: { memory: () => room } });
  room = 4096;
  let refused = null;
  try { await service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(root)], basis: { revision: 40 } }, sender()); } catch (error) { refused = error; }
  assert.deepEqual([refused?.code, refused?.reason, refused?.limit], ['LAB_TOO_LARGE', 'memory', 4096]);
  assert.ok(refused.needed > 4096);
  assert.deepEqual([workers[0].terminated, workers.length], [0, 1]);
});

test('a solve with locks that fits is started with the limit it was let in with, though the machine says less since (c3)', async (t) => {
  // Once `fallTo` is set, the limit read next is the last one at that size: the machine says one byte less from then on. The
  // locks are let in at the first read; a start that read the limit again would send less (sol, round c3; the bot's is in
  // test/lab-exploit-service.test.js).
  const FULL = 16 * 2 ** 30;
  let limit = FULL;
  let fallTo = null;
  const reads = [];
  const memory = (...asked) => {
    const read = limit;
    reads.push(asked.length);
    if (fallTo !== null) { limit = fallTo; fallTo = null; }
    return read;
  };
  const { service, workers, spot, solveId, root } = await basis(t, { service: { memory } });
  reads.length = 0;
  fallTo = FULL - 1;
  const started = await service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(root)], basis: { revision: 40 } }, sender());
  assert.equal(service.status(started.solveId).state, 'running');
  assert.equal(limit, FULL - 1, 'the machine said less after the first read');
  assert.equal(workers[1].posted.find((message) => message.type === 'start').maxBytes, FULL);
  assert.deepEqual(reads, [0], 'the limit is read once, by the admission');
});

test('a solver that does not say it took the locks, or says another count or digest, is let go of; so is a content answer that does', async (t) => {
  for (const [what, start] of [['nothing', () => ({})], ['another count', (said) => ({ locked: { ...said.locked, nodes: 2 } })], ['another digest', (said) => ({ locked: { ...said.locked, hash: 'b'.repeat(64) } })]]) {
    const { service, workers, spot, solveId, root } = await basis(t, { make: (k) => (k > 0 ? childOf({ start }) : childOf()) });
    assert.equal(await codeOf(service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(root)], basis: { revision: 40 } }, sender())), 'LAB_FAILED', what);
    await until(() => workers[1].terminated >= 1, `${what}: let go of`);
  }
  for (const type of ['node', 'views', 'grade', 'deal']) {
    for (const [what, content] of [['another digest', (said) => ({ locked: { ...said.locked, hash: 'b'.repeat(64) } })], ['another count', (said) => ({ locked: { ...said.locked, nodes: 3 } })], ['nothing', () => ({})]]) {
      let lying = false;
      const { service, workers, spot, solveId, root } = await basis(t, { make: (k) => (k > 0 ? childOf({ content: (said) => (lying ? content(said) : said) }) : childOf()) });
      const made = await service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(root)], basis: { revision: 40 } }, sender());
      workers[1].event({ event: 'done', status: status() });
      await until(() => service.status(made.solveId).state === 'done', 'it stands');
      lying = true;
      const told = [];
      const id = made.solveId;
      const asked = type === 'node' ? service.node({ solveId: id, path: [] }, (payload) => told.push(payload))
        : type === 'views' ? service.node({ solveId: id, path: [], revision: 40, extra: true, equity: true }, (payload) => told.push(payload))
          : type === 'grade' ? service.grade({ solveId: id, path: [], side: 0, hand: ['Ah', 'Kh'], action: 0, revision: 40 }, (payload) => told.push(payload))
            : service.deal({ solveId: id }, (payload) => told.push(payload));
      assert.equal(await codeOf(asked), 'LAB_FAILED', `${type}: ${what}`);
      assert.deepEqual(told, [], `${type}: ${what}`);
      await until(() => workers[1].terminated >= 1, `${type}: ${what}: let go of`);
    }
  }
});

test('a solve with locks asks no question of the record, and a plain one still does', async (t) => {
  const { service, workers, spot, solveId, root } = await basis(t);
  const plain = await service.deal({ solveId }, () => {});
  assert.equal(typeof plain.question.questionId, 'string', 'a plain preset river spot\'s question is one of the record');
  const made = await service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(root)], basis: { revision: 40 } }, sender());
  workers[1].event({ event: 'done', status: status() });
  await until(() => service.status(made.solveId).state === 'done', 'it stands');
  const dealt = await service.deal({ solveId: made.solveId }, () => {});
  assert.equal(Object.hasOwn(dealt.question, 'questionId'), false);
  const apart = await service.deal({ solveId: made.solveId, apart: true }, () => {});
  assert.equal(Object.hasOwn(apart.question, 'questionId'), false);
  // The question of the solve it replaced is no longer answerable.
  assert.equal(await codeOf(service.answer({ questionId: plain.question.questionId, action: 0 }, () => {})), 'LAB_QUESTION_GONE');
});

test('an exact best response to locks set by hand says its value with its content, and asked to go on with nothing left it stays done', async (t) => {
  const exact = { method: 'best-response', hero: 1, value: 2.5 };
  const { service, workers, spot, solveId, root } = await basis(t, { make: (k) => (k > 0
    ? childOf({ content: (said) => ({ ...said, exploit: exact }), more: () => status({ running: false }) }) : childOf()) });
  const made = await service.solve({ spotId: spot.spotId, replace: solveId, locks: [lockAt(root)], basis: { revision: 40 } }, sender());
  workers[1].event({ event: 'done', status: status() });
  await until(() => service.status(made.solveId).state === 'done', 'it stands');
  const node = await service.node({ solveId: made.solveId, path: [] }, () => {});
  assert.deepEqual(node.exploit, exact);
  // Going on: the child says it does not run (a best response has nothing left to do). The solve stays done, nothing waits.
  const more = await service.solve({ spotId: spot.spotId, replace: made.solveId, locks: [{ path: root.path, frequencies: null }], iterations: 500 }, sender());
  assert.equal(more.solveId, made.solveId);
  assert.ok(workers[1].posted.some((message) => message.type === 'more'));
  assert.equal(service.status(made.solveId).state, 'done');
  assert.deepEqual((await service.node({ solveId: made.solveId, path: [] }, () => {})).exploit, exact, 'and is read as it was');
});

test('more cells than a solve takes, or ranges that block each other, are refused before any basis is read', async (t) => {
  const { service, workers } = lab(t);
  // A turn spot: any 64 of its decisions hold more cells than LOCK_LIMITS.cells (a decision has two actions or more, and each
  // player more than 512 hands).
  const turn = await service.spot({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'xx', board: ['Ks', '9d', '4c', '7h'], tree: 'light' }, () => {});
  const prepared = prepareSpot(turn.spec);
  const paths = [];
  (function visit(node, at) {
    if (paths.length >= LOCK_LIMITS.nodes) return;
    if (node.type === 'decision') { paths.push({ path: at, cells: node.actions.length * prepared.hands[node.player].c1.length }); node.children.forEach((child, a) => visit(child, [...at, a])); }
    else if (node.type === 'chance') node.children.forEach((child, k) => visit(child, [...at, cardStr(node.cards[k])]));
  })(prepared.tree.root, []);
  assert.equal(paths.length, LOCK_LIMITS.nodes);
  assert.ok(paths.reduce((sum, one) => sum + one.cells, 0) > LOCK_LIMITS.cells, 'the cells are past the limit');
  assert.deepEqual(await reasonOf(service.solve({ spotId: turn.spotId, locks: paths.map(({ path }) => ({ path, frequencies: null })) }, sender())), ['LAB_TOO_LARGE', 'locks']);
  // An edited river spot whose ranges block each other almost everywhere (the child's own limit, asked before any solve goes).
  const river = await service.spot({ ...RIVER, board: ['Ah', 'Ad', '4c', '7h', '2s'] }, () => {});
  const blocked = await service.editSpot({ spotId: river.spotId, ranges: [{ AA: 1, KK: 0.0001 }, { AA: 1 }] }, () => {});
  assert.deepEqual(await reasonOf(service.solve({ spotId: blocked.spotId, locks: [{ path: [], frequencies: null }] }, sender())), ['LAB_SPEC_INVALID', 'lock-blocking']);
  assert.equal(workers.length, 0, 'no solve was started');
});
