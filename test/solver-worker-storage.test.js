// A solve that pauses (tools/solver-workers.js copyStorage, setActive; training/solver/kernel-tree.js layStorage): a
// copy of the storage while the workers keep theirs, the copy laid under the decisions of a JS tree, and how many
// workers compute at once. None of it changes a number.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSolver } from '../training/solver/cfr.js';
import { bindTree, layStorage, prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { createWorkerSolver } from '../tools/solver-workers.js';
import { fakeWorkers } from './helpers/fake-solver-worker.mjs';
import { kernelBytes, presetSpec, referenceBytes, referenceFor, spec, treeFor } from './helpers/solver-kernel-fixtures.mjs';

const FLOP = spec({ street: 'flop', board: ['Ks', '9d', '4c'], pot: 5.5, stack: 5,
  ranges: [{ AA: 1, KQs: 1, T9s: 0.5, '76s': 1 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0 } });
const TURN = spec({ street: 'turn', board: ['Ks', '9d', '4c', '7h'], pot: 6, stack: 9,
  ranges: [{ AA: 1, KQs: 1, T9s: 0.5 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1, '98s': 1, JTs: 1 }], tree: { bet: [0.75], raise: [], maxRaises: 0 } });
const RIVER = { ...TURN, street: 'river', board: [...TURN.board, '2s'] };
const FAST = { terminateMs: 300 };
const same = (pages, bytes) => { const got = kernelBytes(pages); return got.regrets.equals(bytes.regrets) && got.sums.equals(bytes.sums); };
const codeOf = (run) => { try { run(); return null; } catch (error) { return error.code ?? String(error); } };

test('a copy of the storage is what cfr.js holds then, and the solve goes on as if none had been taken', async (t) => {
  // Each solver's threads end with the test, whatever it found.
  const made = [];
  t.after(async () => { for (const solver of made) await solver.close().catch(() => {}); });
  for (const [name, description] of [['river', RIVER], ['turn', TURN], ['flop', FLOP]]) {
    const kernelSpot = prepareKernelSpot(description);
    for (const threads of [0, 1, 3]) {
      const label = `${name}, threads ${threads}`;
      const reference = referenceFor(kernelSpot, description);
      const solver = await createWorkerSolver({ kernelSpot, threads });
      made.push(solver);
      const copies = [];
      for (let it = 1; it <= 4; it += 1) {
        reference.solver.iterate();
        await solver.iterate();
        if (it === 3) continue;
        const pages = await solver.copyStorage();
        const bytes = referenceBytes(reference.nodes);
        assert.ok(same(pages, bytes), `${label}: the copy at ${it}`);
        copies.push([pages, bytes]);
        // Writing into a copy is nobody's business but its holder's.
        if (it === 2) { for (const list of [pages.regrets, pages.sums]) for (const page of list) page.fill(7); copies.pop(); }
      }
      assert.ok(Object.is(await solver.exploitability(), reference.solver.exploitability()), label);
      for (const [pages, bytes] of copies) assert.ok(same(pages, bytes), `${label}: a copy taken earlier stays as it was`);
      assert.ok(same(await solver.exportFinal(), referenceBytes(reference.nodes)), `${label}: the storage itself`);
      assert.equal(solver.state, 'closed');
      await assert.rejects(solver.copyStorage(), { code: 'SOLVER_CLOSED' });
    }
  }
});

test('a copy is an operation: refused while another runs, and refusing one; a malformed one breaks the solve', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  for (const threads of [1, 2]) {
    const solver = await createWorkerSolver({ kernelSpot, threads, createWorker: fakeWorkers().createWorker, ...FAST });
    const first = solver.iterate();
    await assert.rejects(solver.copyStorage(), { code: 'SOLVER_BUSY' });
    await first;
    const copy = solver.copyStorage();
    await assert.rejects(solver.iterate(), { code: 'SOLVER_BUSY' });
    await copy;
    assert.equal(await solver.iterate(), 2);
    await solver.close();
    for (const change of [(m) => { m.sums[0][0] = NaN; }, (m) => { m.regrets[0] = m.regrets[0].slice(1); }, (m) => { m.sums.pop(); }, (m) => { m.sums[0] = m.regrets[0]; }]) {
      const fakes = fakeWorkers({ tamper: ({ message }) => { if (message.type === 'pages') change(message); return message; } });
      const broken = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, ...FAST });
      await broken.iterate();
      await assert.rejects(broken.copyStorage(), { code: 'SOLVER_WORKER_FAILED' });
      assert.equal(broken.state, 'broken');
      await assert.rejects(broken.iterate(), { code: 'SOLVER_WORKER_FAILED' });
      assert.ok(fakes.created.every((worker) => worker.exited), 'its workers were ended');
    }
  }
});

test('no more workers compute at once than asked, from the next traversal on, and the numbers stay', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const reference = referenceFor(kernelSpot, TURN);
  let busy = 0;
  let most = 0;
  const mostOf = {};
  const fakes = fakeWorkers({ tamper: ({ message }) => { if (message.type === 'outs') busy -= 1; return message; } });
  const createWorker = (role) => {
    const worker = fakes.createWorker(role);
    const post = worker.postMessage.bind(worker);
    worker.postMessage = (message, transfer) => { if (message.type === 'eval') { busy += 1; most = Math.max(most, busy); mostOf[message.pl] = Math.max(mostOf[message.pl] ?? 0, busy); } post(message, transfer); };
    return worker;
  };
  const solver = await createWorkerSolver({ kernelSpot, threads: 5, active: 2, createWorker, ...FAST });
  const step = async () => { most = 0; reference.solver.iterate(); await solver.iterate(); return most; };
  assert.equal(await step(), 2, 'as it was started');
  solver.setActive(1);
  assert.equal(await step(), 1);
  most = 0;
  const gap = await solver.exploitability();
  assert.ok(Object.is(gap, reference.solver.exploitability()));
  assert.equal(most, 1, 'a measurement too');
  solver.setActive(100);
  assert.equal(await step(), 5, 'all there are');
  // In the middle of an iteration: the traversal under way keeps its own, the next one has the new number.
  for (const [from, to] of [[5, 1], [2, 5], [3, 1]]) {
    solver.setActive(from);
    for (const key of Object.keys(mostOf)) delete mostOf[key];
    const running = solver.iterate();
    solver.setActive(to);
    await running;
    reference.solver.iterate();
    assert.deepEqual(mostOf, { 0: from, 1: to }, `${from} to ${to}, by the player whose traversal it was`);
  }
  assert.equal(await step(), 1);
  for (const count of [0, -1, 1.5, NaN, '2', null]) assert.equal(codeOf(() => solver.setActive(count)), 'SOLVER_SPEC_INVALID', String(count));
  assert.equal(await step(), 1, 'a refused number changes nothing');
  assert.ok(same(await solver.exportFinal(), referenceBytes(reference.nodes)));
  for (const active of [0, 2.5, '1']) await assert.rejects(createWorkerSolver({ kernelSpot, threads: 2, active, createWorker: () => { throw new Error('none is to start'); } }), { code: 'SOLVER_SPEC_INVALID' });
});

test('a worker that fails while others wait their turn breaks the solve: nobody else is asked', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const asked = [];
  const fakes = fakeWorkers({ tamper: ({ worker, message }) => { if (message.type === 'outs') { asked.push(worker.index); if (worker.index === 1) return { ...message, type: 'nonsense' }; } return message; } });
  const solver = await createWorkerSolver({ kernelSpot, threads: 4, active: 1, createWorker: fakes.createWorker, ...FAST });
  await assert.rejects(solver.iterate(), { code: 'SOLVER_WORKER_FAILED' });
  assert.deepEqual(asked, [0, 1]);
  assert.equal(solver.iteration, 0);
  assert.deepEqual(await solver.close(), { confirmed: true });
});

test('whoever waits for the solver to break is told so however it broke, and not when it was closed', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const told = async (broken) => { let seen = false; broken.then(() => { seen = true; }); await new Promise((resolve) => { setTimeout(resolve, 20); }); return seen; };
  for (const threads of [1, 2]) {
    const closed = await createWorkerSolver({ kernelSpot, threads, createWorker: fakeWorkers().createWorker, ...FAST });
    await closed.close();
    assert.equal(await told(closed.broken), false);
    const fakes = fakeWorkers();
    const idle = await createWorkerSolver({ kernelSpot, threads, createWorker: fakes.createWorker, ...FAST });
    fakes.created[0].exit(1);
    assert.equal(await told(idle.broken), true);
    const stuck = await createWorkerSolver({ kernelSpot, threads, createWorker: fakeWorkers({ terminate: () => new Promise(() => {}) }).createWorker, ...FAST });
    await assert.rejects(stuck.exportFinal(), { code: 'SOLVER_TERMINATION_UNCONFIRMED' });
    assert.equal(await told(stuck.broken), true);
  }
});

test('storage laid under the decisions of a JS tree is what a cfr.js solver over that tree reads', async () => {
  for (const [name, description] of [['river', RIVER], ['turn', TURN], ['flop', FLOP], ['turn light', presetSpec('turn', 'light')]]) {
    const kernelSpot = prepareKernelSpot(description);
    const reference = referenceFor(kernelSpot, description);
    const solver = await createWorkerSolver({ kernelSpot, threads: 0 });
    for (let it = 0; it < 3; it += 1) { reference.solver.iterate(); await solver.iterate(); }
    const pages = await solver.exportFinal();
    // A runout after an all-in has no decisions: its page has no cells, and several of them stand in a row.
    if (name === 'turn') assert.ok(pages.regrets.some((page, k) => k && !page.length && !pages.regrets[k - 1].length && pages.regrets.slice(k).some((later) => later.length)));
    const tree = treeFor(kernelSpot, description);
    const view = createSolver({ tree: { ...tree, decisions: [] }, board: kernelSpot.board, hands: kernelSpot.hands });
    const nodes = bindTree(kernelSpot, tree);
    layStorage(kernelSpot, nodes, pages);
    const laid = referenceBytes(nodes);
    const expected = referenceBytes(reference.nodes);
    assert.ok(laid.regrets.equals(expected.regrets) && laid.sums.equals(expected.sums), name);
    tree.decisions.forEach((node, k) => assert.deepEqual(view.averageStrategy(node), reference.solver.averageStrategy(reference.tree.decisions[k])));
    const buffers = new Set([...pages.regrets, ...pages.sums].map((page) => page.buffer));
    assert.ok(nodes.every((node) => buffers.has(node.regret.buffer) && buffers.has(node.sum.buffer)), 'the pages themselves, not another copy');
  }
});

test('pages that are not those of the spot are refused, and no decision has any of them', async () => {
  const kernelSpot = prepareKernelSpot(TURN);
  const solver = await createWorkerSolver({ kernelSpot, threads: 0 });
  await solver.iterate();
  const pages = await solver.exportFinal();
  // Two neighbours of different sizes, both with cells: exchanged, the decisions no longer end where the pages do.
  const at = pages.regrets.findIndex((page, k) => page.length && pages.regrets[k + 1]?.length && page.length !== pages.regrets[k + 1].length);
  assert.ok(at >= 0);
  const exchanged = [...pages.regrets];
  [exchanged[at], exchanged[at + 1]] = [exchanged[at + 1], exchanged[at]];
  const held = pages.regrets.findLastIndex((page) => page.length);
  const other = { ...pages, regrets: pages.regrets.map((page, k) => (k === held ? page.subarray(1) : page)) };
  const cases = {
    'a page too few': { regrets: pages.regrets.slice(1), sums: pages.sums },
    'a page too many': { regrets: pages.regrets, sums: [...pages.sums, new Float32Array(4)] },
    'a short page': other,
    'two pages exchanged': { regrets: exchanged, sums: pages.sums },
  };
  for (const [label, given] of Object.entries(cases)) {
    const nodes = bindTree(kernelSpot, treeFor(kernelSpot, TURN));
    assert.equal(codeOf(() => layStorage(kernelSpot, nodes, given)), 'SOLVER_INTERNAL', label);
    assert.ok(nodes.every((node) => node.regret === undefined && node.sum === undefined), label);
  }
});
