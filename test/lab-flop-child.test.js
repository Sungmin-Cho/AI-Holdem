// A flop solve of the lab (#445) in its real solver child, over the flop's smallest tree: the answers are those of the
// child's job run in this process (which test/lab-flop-job.test.js holds to cfr.js's), and the child ends when its
// service does, gently or not, though a question is still being worked out.
//
// Every process started here ends by itself after a while whatever the product does (MORTAL_MS), and none is ever ended
// by its number.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createLabService } from '../tools/lab-service.js';
import { startDrillServer } from '../tools/drill-server.js';
import { startLabSolver } from '../tools/lab-solver-process.js';
import { childSpawnOptions } from '../shared/child-spawn-options.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { flopWorkers } from './helpers/lab-flop-worker.mjs';

// The lab and the child keep nothing in the event loop: the tests hold it while they wait.
const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const BOUND_MS = 20_000; // a child's end, on a slow CI machine
const MORTAL_MS = 120_000;
const TOKEN = 't'.repeat(32);
const FLOP = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'flop', board: ['Ks', '9d', '4c'], tree: 'minimal', depth: 5 };
const folder = createOwnedTempDir('lab-flop-child');
let files = 0;
const script = (text) => { files += 1; const file = path.join(folder, `script-${files}.mjs`); fs.writeFileSync(file, text); return pathToFileURL(file); };
const tool = (name) => new URL(`../tools/${name}`, import.meta.url).href;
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
const SOLVE_MS = 60_000; // a few iterations of the smallest tree, on a slow CI machine
/** The solve once it is done; not one that failed, nor one that takes for ever. `look` reads its status anew. */
async function doneWithin(status, look) {
  for (const start = performance.now(); status.state === 'starting' || status.state === 'running'; status = await look(status.solveId)) {
    assert.ok(performance.now() - start < SOLVE_MS, `still ${status.state} at iteration ${status.iteration ?? 0}`);
    await sleep(20);
  }
  assert.equal(status.state, 'done', JSON.stringify(status));
  return status;
}
const solvedOn = async (service, spotId, options) => doneWithin(await service.solve({ spotId, ...options }), (id) => service.status(id));
/**
 * The product's child, with an end of its own, whose solver threads never get the questions asked of them: a question is
 * then still being worked out for as long as the child lives. (One below the first card dealt: they hold that part of the
 * solve.) `asked` is a file that is there once one was.
 */
const unanswering = (asked) => script(`
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), ${MORTAL_MS});
  const fs = await import('node:fs');
  const { Worker } = await import('node:worker_threads');
  const { postMessage } = Worker.prototype;
  Worker.prototype.postMessage = function post(message, ...rest) {
    if (message.type === 'strategy' || message.type === 'values') { fs.writeFileSync(${JSON.stringify(asked)}, 'asked'); return undefined; }
    return postMessage.call(this, message, ...rest);
  };
  process.argv.length = 2;
  const { serveLabSolver } = await import(${JSON.stringify(tool('lab-solver-child.js'))});
  serveLabSolver();
`);

test('a flop solved in the real child and walked from the flop to the river: every answer is the one its job gives in this process', async (t) => {
  const here = flopWorkers();
  const real = createLabService({ storeDir: createOwnedTempDir('lab-flop-child'), threads: () => 2, playing: () => false });
  const twin = createLabService({ storeDir: createOwnedTempDir('lab-flop-child'), threads: () => 2, playing: () => false, createWorker: here.createWorker });
  t.after(async () => { await real.dispose(); await twin.dispose(); });
  const answers = [];
  for (const service of [real, twin]) {
    // The chart's own ranges, as the page asks for them.
    const { spotId } = await service.spot(FLOP, () => {});
    const { solveId, revision, iteration, exploitabilityShare, hands, decisions } = await solvedOn(service, spotId, { iterations: 4 });
    const seen = [{ iteration, exploitabilityShare, hands, decisions }];
    const at = async (nodePath, detail = null) => {
      const { node } = await service.node({ solveId, path: nodePath, revision, detail }, () => {});
      seen.push(node);
      return node;
    };
    // Down by the first action each time, over a card of the turn and one of the river; and by the bets.
    const root = await at([], 'KQs');
    assert.deepEqual([root.kind, root.street, root.detail.length > 0], ['decision', 'flop', true]);
    const checked = await at([0]);
    assert.equal(checked.kind, 'decision');
    const turn = await at([0, 0]);
    assert.equal(turn.kind, 'chance');
    assert.deepEqual([(await at([0, 0, '7h'], 'AA')).street, (await at([0, 0, '7h', 0, 0])).kind, (await at([0, 0, '7h', 0, 0, '2s'], '99')).street], ['turn', 'chance', 'river']);
    const bet = root.actions.findIndex((action) => action.kind === 'bet' || action.kind === 'allin');
    assert.equal(bet > 0, true, JSON.stringify(root.actions));
    await at([bet]);
    // Going on, and then the same question again.
    const more = await solvedOn(service, spotId, { iterations: 6 });
    assert.deepEqual([more.solveId, more.iteration], [solveId, 6]);
    const { node } = await service.node({ solveId, path: [0, 0, '7h'], revision: more.revision }, () => {});
    seen.push(node);
    answers.push(seen);
  }
  assert.equal(answers[0].length, 9);
  assert.equal(JSON.stringify(answers[0]), JSON.stringify(answers[1]));
});

test('the study server closed while a flop question is worked out: it closes, the question is given up and the child is gone', async (t) => {
  const asked = path.join(folder, 'asked-close');
  const solvers = [];
  const storeDir = createOwnedTempDir('lab-flop-child');
  const labService = createLabService({ storeDir, threads: () => 2, playing: () => false,
    createWorker: () => { solvers.push(startLabSolver({ file: unanswering(asked) })); return solvers.at(-1); } });
  const handle = await startDrillServer({ storeDir, token: TOKEN, labService });
  let closed = false;
  t.after(async () => { if (!closed) await handle.close(); });
  const call = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/${route}`, { method, headers: { 'x-drill-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, ...await response.json() };
  };
  const { spotId } = await call('POST', 'spot', FLOP);
  const solve = await doneWithin((await call('POST', 'solve', { spotId, iterations: 2 })).solve, async (id) => (await call('GET', `solve?id=${id}`)).solve);
  const question = call('POST', 'node', { solveId: solve.solveId, path: [0, 0, '7h'], revision: solve.revision }).then(({ status, code }) => ({ status, code }), () => ({ cut: true }));
  const pid = await solvers[0].childPid;
  for (const start = performance.now(); !fs.existsSync(asked); await sleep(5)) assert.ok(performance.now() - start < BOUND_MS, 'the question reached the child');
  assert.equal(alive(pid), true);
  const start = performance.now();
  await handle.close();
  closed = true;
  t.diagnostic(`closed in ${Math.round(performance.now() - start)} ms`);
  assert.ok(performance.now() - start < BOUND_MS);
  assert.notEqual(await goneWithin(pid), null, 'the child is gone');
  const answer = await question;
  // (Whether a run is open is not known any more: nothing else is said of a flop, unless the connection went first.)
  if (!answer.cut) assert.deepEqual(answer, { status: 409, code: 'STUDY_BUSY' });
});

test('a service killed while a flop question is worked out leaves no child behind', async (t) => {
  const asked = path.join(folder, 'asked-kill');
  const parent = spawn(process.execPath, [fileURLToPath(script(`
    import { createLabService } from ${JSON.stringify(tool('lab-service.js'))};
    import { startLabSolver } from ${JSON.stringify(tool('lab-solver-process.js'))};
    setTimeout(() => process.exit(3), ${MORTAL_MS});
    let solver = null;
    const service = createLabService({ storeDir: ${JSON.stringify(createOwnedTempDir('lab-flop-child'))}, threads: () => 2, playing: () => false,
      createWorker: () => (solver = startLabSolver({ file: new URL(${JSON.stringify(unanswering(asked).href)}) })) });
    const { spotId } = await service.spot(${JSON.stringify(FLOP)}, () => {});
    let status = await service.solve({ spotId, iterations: 2 });
    while (status.state === 'starting' || status.state === 'running') { await new Promise((resolve) => setTimeout(resolve, 20)); status = await service.status(status.solveId); }
    if (status.state !== 'done') process.exit(4);
    service.node({ solveId: status.solveId, path: [0, 0, '7h'] }, () => {}).catch(() => {});
    process.send({ pid: await solver.childPid });
  `))], childSpawnOptions({ stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
  t.after(() => { parent.kill('SIGKILL'); });
  const ended = once(parent, 'exit');
  const [{ pid }] = await Promise.race([once(parent, 'message'), ended.then(([code, signal]) => { throw new Error(`the parent fixture ended before it reported (${code} ${signal})`); })]);
  for (const start = performance.now(); !fs.existsSync(asked); await sleep(5)) assert.ok(performance.now() - start < BOUND_MS, 'the question reached the child');
  assert.equal(alive(pid), true);
  parent.kill('SIGKILL');
  await ended;
  const took = await goneWithin(pid);
  assert.notEqual(took, null, 'the child is gone');
  t.diagnostic(`gone ${Math.round(took)} ms after its parent`);
});
