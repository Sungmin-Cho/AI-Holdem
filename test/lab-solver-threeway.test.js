// The runner of the three-player solver (tools/lab-solver-threeway.js) over real threads, and over workers that fail in every
// way they can: nothing of a broken solve leaves, and no iteration that failed is counted (issue 521).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync, readdirSync } from 'node:fs';
import { cardInt } from '../shared/poker-eval.js';
import { NODE } from '../training/solver/kernel-base.js';
import { planSplit } from '../training/solver/kernel-split.js';
import { threewayEstimate } from '../training/solver/threeway-limits.js';
import { createLocalThreeway, estimateThreewayBytes } from '../training/solver/threeway-split.js';
import { createThreewaySolution } from '../training/solver/threeway-solution.js';
import { prepareThreewaySpot } from '../training/solver/threeway-spot.js';
import { THREEWAY_WORKER_LIMITS, createThreewayWorkers, startThreewaySolve, threewayRoundTripMs } from '../tools/lab-solver-threeway.js';
import { PROTOCOL, createThreewayWorkerHandler } from '../tools/lab-solver-threeway-thread.js';
import { WORKER_LIMITS } from '../tools/solver-workers.js';
import { decisionsOf } from './helpers/solver-threeway-fixtures.mjs';

const TURN = { schemaVersion: 1, kind: 'threeway', street: 'turn', board: ['Ks', '9d', '4c', '7h'], pot: 7.93, stacks: [6.1, 6.1, 6.1], tree: 'small', line: null, observed: null,
  ranges: [{ AA: 1, QJs: 0.3 }, { JTs: 0.2, KQs: 1 }, { 88: 1, A9s: 0.6 }] };
const RIVER = { ...TURN, street: 'river', board: [...TURN.board, '2s'] };
const ICM = { kind: 'icm', stacks: [6.1, 6.1, 6.1, 14, 3], starts: [8.6, 8.8, 8.33, 14.5, 3], payouts: [5000, 3000, 2000], seats: [0, 1, 2] };
const GIB = 1024 ** 3;
const bytes = (lists) => lists.map((list) => Buffer.from(list.buffer, list.byteOffset, list.byteLength).toString('hex'));

/** What a solve answers after `iterations`: gains, every strategy asked for, the values below a decision of each street. */
async function answersOf(solver, spot, iterations) {
  for (let it = 0; it < iterations; it += 1) assert.equal(await solver.iterate(), it + 1);
  const decisions = [...decisionsOf(spot, { cards: ['As', '2h', '2d'] }).values()];
  const out = [JSON.stringify(await solver.gains()), ...bytes(await solver.strategies(decisions.map(({ address }) => address)))];
  for (const path of [[], [0, 1], spot.street === 'river' ? [1] : [0, 0, 0, '2d', 0]]) out.push(JSON.stringify(await createThreewaySolution({ spot, solver }).node(path)));
  return out;
}

test('any number of threads, any of them at work, gives the bytes of one', async (t) => {
  for (const [spec, counts] of [[TURN, [1, 2, 5]], [{ ...TURN, utility: ICM }, [1, 3]], [RIVER, [1, 5]]]) {
    const spot = prepareThreewaySpot(spec);
    const alone = await answersOf(createLocalThreeway({ spot }).solver, spot, 3);
    for (const threads of counts) {
      for (const active of threads > 2 ? [Infinity, 1] : [Infinity]) {
        const solver = await startThreewaySolve({ spec, threads, maxBytes: 4 * GIB, active });
        t.after(() => solver.close()); // (a thread left at work would keep a failed run from ending)
        assert.equal(solver.threads, spec.street === 'river' ? 1 : threads);
        assert.equal(solver.description, spot.description);
        assert.deepEqual(await answersOf(solver, spot, 3), alone, `${spec.street} ${threads} ${active}`);
        assert.equal(solver.iteration, 3);
        assert.deepEqual(await solver.close(), { confirmed: true });
        assert.equal(solver.state, 'closed');
      }
    }
  }
});

test('where the memory is for fewer workers than were asked for, so many are started', async () => {
  const spot = prepareThreewaySpot(TURN);
  for (const count of [1, 3]) {
    const { made, createWorker } = fakes([]);
    const maxBytes = estimateThreewayBytes(spot, { threads: count }).total;
    const solver = await startThreewaySolve({ spec: TURN, threads: 5, maxBytes, createWorker });
    assert.deepEqual([made.length, solver.threads, solver.bytes], [count, count, maxBytes]);
    await solver.close();
  }
});

test('a spot that is not taken starts no worker and says why', async () => {
  const none = { createWorker: () => { throw new Error('a worker was started'); } };
  const refusal = async (options) => { try { await startThreewaySolve({ threads: 2, maxBytes: 4 * GIB, ...none, ...options }); return null; } catch (error) { return [error.code, error.reason ?? null, error.estimate ? error.estimate.ends > 0 && error.estimate.solveMs > 0 && error.estimate.bytes > 0 : null]; } };
  assert.deepEqual(await refusal({ spec: { ...TURN, street: 'flop', board: TURN.board.slice(0, 3), tree: 'large' } }), ['SOLVER_TOO_LARGE', 'threeway-tree', true]);
  assert.deepEqual(await refusal({ spec: { ...TURN, street: 'flop', board: TURN.board.slice(0, 3), stacks: [2.5, 2.5, 2.5] }, playing: true }), ['SOLVER_TOO_LARGE', 'threeway-game', true]);
  assert.deepEqual(await refusal({ spec: TURN, maxBytes: 1000 }), ['SOLVER_TOO_LARGE', 'memory', true]);
  assert.deepEqual(await refusal({ spec: { ...TURN, stacks: [6, 9, 9] } }), ['SOLVER_SPEC_INVALID', 'side-pot', null]);
  // What does start gets as far as the worker, a turn while a game is being played too.
  assert.deepEqual(await refusal({ spec: TURN, playing: true }), ['SOLVER_WORKER_FAILED', null, null]);
  const spot = prepareThreewaySpot(TURN);
  for (const options of [{ threads: 0 }, { threads: 1.5 }, { threads: 1, active: 0 }, { threads: 1, roundTripMs: 0 }, { threads: 1, roundTripMs: 2 ** 31 }, { threads: 1, terminateMs: Infinity }, { threads: 1, terminateMs: 2 ** 31 }, { threads: 1, signal: {} }]) {
    await assert.rejects(createThreewayWorkers(spot, { ...none, ...options }), { code: 'SOLVER_SPEC_INVALID' }, JSON.stringify(options));
  }
  await assert.rejects(createThreewayWorkers({ ...spot, description: null }, { ...none, threads: 1 }), { code: 'SOLVER_SPEC_INVALID' });
  // Six traversals of one worker, two iterations' work, and a minute for a slower machine.
  for (const asked of [spot, spotRiver]) assert.equal(threewayRoundTripMs(asked), Math.ceil(6 * threewayEstimate(asked, { threads: 1 }).perIterationMs + 60_000));
});

// ------------------------------------------------------------ workers that fail
/**
 * A worker in this thread around the real handler. `change(answer, type of the request, count of its kind)`: what is posted
 * instead (undefined: the answer; null: nothing), `act(worker, type, count)` runs before a request is handled and says
 * whether it is dropped, `before(type, count)` just before the answer arrives.
 */
function fakeWorker({ change = () => undefined, act = () => false, before = () => {}, stubborn = 0, log = [] } = {}) {
  const worker = new EventEmitter();
  let asked = null;
  const seen = {};
  const handle = createThreewayWorkerHandler((answer) => {
    const [type, count] = asked;
    const other = change(answer, type, count);
    if (other === null) return;
    setImmediate(() => { if (worker.gone) return; before(type, count); worker.emit('message', other === undefined ? answer : other); });
  });
  let refusals = stubborn;
  worker.postMessage = (message) => {
    log.push(message.type);
    seen[message.type] = (seen[message.type] ?? 0) + 1;
    asked = [message.type, seen[message.type]];
    if (act(worker, ...asked)) return;
    handle(message);
  };
  worker.terminate = () => {
    log.push('terminate');
    if (refusals > 0) { refusals -= 1; return new Promise(() => {}); }
    worker.gone = true;
    return Promise.resolve(0);
  };
  return worker;
}
const fakes = (faults) => { const made = []; return { made, createWorker: () => { const worker = fakeWorker(faults[made.length] ?? {}); made.push(worker); return worker; } }; };
const spotTurn = prepareThreewaySpot(TURN);
const spotRiver = prepareThreewaySpot(RIVER);
const spotLast = prepareThreewaySpot({ ...RIVER, pot: 7.5, stacks: [2.5, 2.5, 2.5], utility: { kind: 'icm', stacks: [2.5, 2.5, 2.5], starts: [5, 5, 5], payouts: [6000, 4000], seats: [0, 1, 2] } });

/** Runs `use(solver)` until the fault: the solve must refuse with `code`, stay at `iteration`, say so, and end its workers. */
async function breaks({ spot = spotTurn, threads = 2, faults, use, iteration = 0, code = 'SOLVER_WORKER_FAILED', options = {} }, what) {
  const { made, createWorker } = fakes(faults);
  const solver = await createThreewayWorkers(spot, { threads, createWorker, terminateMs: 200, roundTripMs: Infinity, ...options }); // (a fault nobody notices does not end as a late answer)
  let told = false;
  solver.broken.then(() => { told = true; });
  await assert.rejects(use(solver), { code }, what);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([solver.state, solver.iteration, told], ['broken', iteration, true], what);
  for (const later of [() => solver.iterate(), () => solver.gains(), () => solver.strategies([[...decisionsOf(spot).values()][0].address])]) await assert.rejects(later(), { code }, `${what}, later`);
  assert.throws(() => solver.setActive(1), { code });
  assert.deepEqual(await solver.close(), { confirmed: true }, what);
  assert.ok(made.every((worker) => worker.gone), what);
}
const on = (type, count, make) => ({ change: (answer, asked, n) => (asked === type && n === count ? make(answer) : undefined) });
const iterate = (times) => async (solver) => { for (let it = 0; it < times; it += 1) await solver.iterate(); };

test('a worker that fails, dies, leaves or answers wrongly breaks the solve', async () => {
  const later = (type, count, run) => ({ act: (worker, asked, n) => { if (asked !== type || n !== count) return false; setImmediate(() => run(worker)); return true; } });
  // The fifth evaluation is in the second iteration.
  const cases = {
    'an error of the thread': later('eval', 5, (worker) => worker.emit('error', new Error('out of memory'))),
    'the thread left': later('eval', 5, (worker) => { worker.gone = true; worker.emit('exit', 1); }),
    'a message that cannot be read': later('eval', 5, (worker) => worker.emit('messageerror', new Error('x'))),
    'a failure inside': on('eval', 5, ({ seq }) => ({ protocol: PROTOCOL, seq, type: 'error', code: 'WHAT', message: 'no' })),
    'closed, though nobody closed it': on('eval', 5, ({ seq }) => ({ protocol: PROTOCOL, seq, type: 'error', code: 'SOLVER_CLOSED', message: 'closed' })),
    'another protocol': on('eval', 5, (answer) => ({ ...answer, protocol: PROTOCOL + 1 })),
    'the answer to another request': on('eval', 5, (answer) => ({ ...answer, seq: answer.seq - 1 })),
    'another kind of answer': on('eval', 5, (answer) => ({ ...answer, type: 'gains' })),
    'no object': on('eval', 5, () => 'done'),
    'a short vector': on('eval', 5, (answer) => ({ ...answer, outs: answer.outs.slice(1) })),
    'a part of a buffer': on('eval', 5, (answer) => ({ ...answer, outs: new Float64Array(new ArrayBuffer(answer.outs.byteLength + 8), 8) })),
    '32 bits': on('eval', 5, (answer) => ({ ...answer, outs: Float32Array.from(answer.outs) })),
    'shared memory': on('eval', 5, (answer) => ({ ...answer, outs: new Float64Array(new SharedArrayBuffer(answer.outs.byteLength)) })),
  };
  for (const [name, fault] of Object.entries(cases)) await breaks({ faults: [{}, fault], use: iterate(3), iteration: 1 }, name);
  // What is out of range is the order's to see.
  for (const value of [NaN, Infinity, 1e9]) {
    await breaks({ faults: [on('eval', 5, (answer) => { const outs = answer.outs.slice(); outs[3] = value; return { ...answer, outs }; })], use: iterate(3), iteration: 1, code: 'SOLVER_INTERNAL' }, `${value}`);
  }
  // The fifth is of the second player's hands: one that holds the card of an entry has nothing there.
  const { c1, c2 } = spotTurn.hands[1];
  for (const cards of [c1, c2]) {
    const [entry, hand] = planSplit(spotTurn, { threads: 2 }).entries[0].flatMap(({ card }, e) => (cards.includes(card) ? [[e, cards.indexOf(card)]] : []))[0];
    await breaks({ faults: [on('eval', 5, (answer) => { const outs = answer.outs.slice(); outs[entry * c1.length + hand] = 1e-9; return { ...answer, outs }; })], use: iterate(3), iteration: 1, code: 'SOLVER_INTERNAL' }, 'a hand and the card it holds');
  }
  // One of the others has the two aces that are left, or nothing: after the ace of spades nobody can be dealt in. (The first
  // evaluation, when everyone still takes every line.)
  for (const others of [[{ AA: 1 }, { JJ: 0.5 }], [{ JJ: 0.5 }, { AA: 1 }]]) {
    const gone = prepareThreewaySpot({ ...TURN, board: ['Ac', 'Ad', '9h', '3s'], ranges: [{ KK: 1 }, ...others] });
    const at = planSplit(gone, { threads: 2 }).entries[0].findIndex(({ card }) => card === cardInt('As')) * gone.hands[0].c1.length;
    assert.ok(at >= 0);
    for (const value of [1e-6, -5]) {
      const lie = on('eval', 1, (answer) => { const outs = answer.outs.slice(); assert.equal(outs[at], 0); outs[at] = value; return { ...answer, outs }; });
      await breaks({ spot: gone, faults: [lie], use: iterate(1), code: 'SOLVER_INTERNAL' }, `${value} where nobody can be dealt in`);
    }
  }
  // Who has folded wins and loses nothing more: at such an exit any number is wrong, however small. (Asked before anything was
  // iterated, two evaluations for each player: everyone takes every line, and a hundred-thousandth is within what the others' hands
  // would allow. After the first player's own iteration some of these exits are not reached any more.)
  const tree = spotTurn.templateSet.templates[spotTurn.templateSet.root];
  for (const player of [0, 1, 2]) {
    const hands = spotTurn.hands[player];
    const { entries: [mine] } = planSplit(spotTurn, { threads: 2 });
    const folded = [...tree.kind.keys()].filter((node) => tree.kind[node] === NODE.EXIT && ((tree.aliveAt[node] >> player) & 1) === 0).map((node) => tree.exitIndex[node]);
    assert.ok(folded.length > 0);
    for (const exit of folded) {
      const entry = mine.findIndex(({ slot }) => slot === exit);
      const hand = [...hands.c1.keys()].find((i) => hands.c1[i] !== mine[entry].card && hands.c2[i] !== mine[entry].card);
      const lie = on('eval', 2 * player + 1, (answer) => { const outs = answer.outs.slice(); const at = entry * hands.c1.length + hand; assert.equal(outs[at], 0); outs[at] = 1e-5; return { ...answer, outs }; });
      await breaks({ faults: [lie], use: (solver) => solver.gains(), code: 'SOLVER_INTERNAL' }, `player ${player} has folded at exit ${exit}`);
    }
  }
  await breaks({ faults: [on('eval', 5, ({ seq }) => ({ protocol: PROTOCOL, seq, type: 'error', code: 'SOLVER_TOO_LARGE', message: 'no memory' }))], use: iterate(3), iteration: 1, code: 'SOLVER_TOO_LARGE' }, 'its own code');
});

test('a worker that dies between two operations breaks the solve: what was measured before is all there is', async () => {
  for (const [what, die, says] of [['left', (worker) => { worker.gone = true; worker.emit('exit', 0); }, /./], ['threw', (worker) => worker.emit('error', new Error('x')), /./],
    ['spoke unasked', (worker) => worker.emit('message', { protocol: PROTOCOL, seq: 1, type: 'outs' }), /an answer nobody asked for/]]) {
    const { made, createWorker } = fakes([]);
    const solver = await createThreewayWorkers(spotTurn, { threads: 2, createWorker });
    await solver.iterate();
    const measured = await solver.gains();
    assert.ok(measured.gains.every((gain) => gain >= 0));
    die(made[1]);
    await solver.broken;
    assert.deepEqual([solver.state, solver.iteration], ['broken', 1], what);
    await assert.rejects(solver.gains(), { code: 'SOLVER_WORKER_FAILED', message: says }, what);
    await assert.rejects(createThreewaySolution({ spot: spotTurn, solver }).node([]), { code: 'SOLVER_WORKER_FAILED' }, what);
    assert.deepEqual(await solver.close(), { confirmed: true }, what);
    assert.ok(made.every((worker) => worker.gone), what);
  }
});

test('a worker says what it cannot do, and does nothing after it was closed', () => {
  const answers = [];
  const handle = createThreewayWorkerHandler((answer) => { answers.push(answer); });
  const ask = (message) => { const before = answers.length; handle(message); return answers.slice(before).map(({ protocol, seq, type, code }) => [protocol, seq, type, code]); };
  const say = (seq, type, body = {}) => ask({ protocol: PROTOCOL, seq, type, ...body });
  const refused = (seq, code = 'SOLVER_INTERNAL') => [[PROTOCOL, seq, 'error', code]];
  const init = { description: spotTurn.description, threads: 2, index: 0 };
  assert.deepEqual(say(1, 'iterate'), refused(1), 'before anything');
  assert.deepEqual(say(2, 'init', { ...init, description: '{}' }), refused(2, 'SOLVER_SPEC_INVALID'));
  assert.deepEqual(say(3, 'init', init), [[PROTOCOL, 3, 'ready', undefined]]);
  assert.deepEqual(say(4, 'init', init), refused(4), 'twice');
  for (const type of ['iterate', 'constructor', 7]) assert.deepEqual(say(5, type), refused(5), `a holder is asked for ${type}`);
  assert.deepEqual(ask({ protocol: PROTOCOL + 1, seq: 6, type: 'strategy', addresses: [] }), refused(6));
  assert.deepEqual(say(7, 'strategy', { addresses: [] }), [[PROTOCOL, 7, 'strategies', undefined]]);
  assert.deepEqual(say(8, 'close'), []);
  assert.deepEqual(say(9, 'strategy', { addresses: [] }), refused(9));
});

test('one worker that has it all is checked as well', async () => {
  const changed = (change) => (answer) => ({ ...answer, ...change(answer) });
  const cases = {
    'an iteration that was not asked for': [on('iterate', 2, changed(({ iteration }) => ({ iteration: iteration + 1 }))), iterate(2), 'SOLVER_WORKER_FAILED'],
    'two gains': [on('gains', 1, changed(({ gains }) => ({ gains: gains.slice(1) })))],
    'a gain below nothing': [on('gains', 1, changed(({ gains }) => ({ gains: [gains[0], -0.01, gains[2]] })))],
    'a gain that is no number': [on('gains', 1, changed(({ gains }) => ({ gains: [gains[0], NaN, gains[2]] })))],
    'chips from nowhere': [on('gains', 1, changed(({ values }) => ({ values: [values[0] + 0.001, values[1], values[2]] })))],
    'more than there is': [on('gains', 1, changed(({ gains }) => ({ gains: [1e6, gains[1], gains[2]] })))],
    // The pot and three stacks are 26.23: the values add up, and the best responses are in range.
    'less than there is': [on('gains', 1, changed(() => ({ values: [-30, 15, 15], gains: [10, 0, 0] })))],
    // Three are left in the tournament: they share all the prizes, whoever wins.
    'prizes from nowhere': [on('gains', 1, changed(({ values }) => ({ values: [values[0], values[1] + 0.001, values[2]] }))), undefined, 'SOLVER_INTERNAL', spotLast],
  };
  for (const [name, [fault, use, code = 'SOLVER_INTERNAL', spot = spotRiver]] of Object.entries(cases)) {
    await breaks({ spot, threads: 4, faults: [fault], use: use ?? (async (solver) => { await solver.iterate(); await solver.gains(); }), iteration: 1, code }, name);
  }
});

test('an answer to a question is a strategy or values, or the solve is broken', async () => {
  // Two decisions of one player with as many actions: strategies of the same length.
  const at = (spot) => {
    const all = [...decisionsOf(spot, { cards: ['2d'] }).values()].filter(({ address }) => spot !== spotTurn || address.slot !== -1);
    return [all[0], all.slice(1).find(({ player, actions }) => player === all[0].player && actions.length === all[0].actions.length)];
  };
  const others = (spot, player) => [1, 2].map((step) => spot.hands[(player + step) % 3]).map(({ c1, c2, weight }) => weight.map((w, i) => (spot === spotTurn && (c1[i] === 1 || c2[i] === 1) ? 0 : w)));
  const list = (key) => (make) => (answer) => ({ ...answer, [key]: make(answer[key]) });
  const [strategies, values] = [list('strategies'), list('values')];
  for (const spot of [spotTurn, spotRiver]) {
    const [first, second] = at(spot);
    const ask = async (solver) => { await solver.iterate(); return solver.strategies([first.address, second.address]); };
    const value = async (solver) => { await solver.iterate(); return solver.valuesBelow(first.address, first.player, others(spot, first.player)); };
    const everyone = (fault) => [fault, fault];
    for (const [name, make] of Object.entries({
      'one too few': (all) => all.slice(1), 'shorter': ([a, ...rest]) => [a.slice(1), ...rest], 'longer': ([a, ...rest]) => [Float64Array.of(...a, 0), ...rest], 'over 1': ([a, ...rest]) => [a.map(() => 2), ...rest],
      'below 0': ([a, ...rest]) => [a.map((x, i) => (i === 0 ? -0.1 : x)), ...rest], 'not adding up': ([a, ...rest]) => [a.map((x) => x * 0.9), ...rest],
      'twice the same': ([a]) => [a, a], 'no list': () => null,
    })) await breaks({ spot, faults: everyone(on('strategy', 1, strategies(make))), use: ask, iteration: 1,
      // One worker that has it all is asked for the list itself: one that is no such list is a fault of the worker.
      code: spot === spotRiver && ['one too few', 'twice the same', 'no list'].includes(name) ? 'SOLVER_WORKER_FAILED' : 'SOLVER_INTERNAL' }, `strategies: ${name}`);
    for (const [name, make] of Object.entries({
      'one too few': (all) => all.slice(1), 'shorter': ([a, ...rest]) => [a.slice(1), ...rest], 'longer': ([a, ...rest]) => [Float64Array.of(...a, 0), ...rest], 'far too large': ([a, ...rest]) => [a.map(() => 1e9), ...rest], 'no number': ([a, ...rest]) => [a.map(() => NaN), ...rest],
      'twice the same': ([a, , ...rest]) => [a, a, ...rest], 'no list': () => undefined,
    })) await breaks({ spot, faults: everyone(on('values', 1, values(make))), use: value, iteration: 1, code: 'SOLVER_INTERNAL' }, `values: ${name}`);
    // A question that is none is refused and leaves the solve as it was.
    const { createWorker } = fakes([]);
    const solver = await createThreewayWorkers(spot, { threads: 2, createWorker });
    await assert.rejects(solver.strategies([{ slot: 0 }]), { code: 'SOLVER_SPEC_INVALID' });
    await assert.rejects(solver.strategies(null), { code: 'SOLVER_SPEC_INVALID' });
    await assert.rejects(solver.valuesBelow(first.address, (first.player + 1) % 3, others(spot, (first.player + 1) % 3)), { code: 'SOLVER_SPEC_INVALID' });
    await assert.rejects(solver.valuesBelow(first.address, first.player, others(spot, first.player).map((reach) => reach.map(() => 1.5))), { code: 'SOLVER_SPEC_INVALID' });
    assert.equal(solver.state, 'ready');
    // One operation at a time.
    const running = solver.iterate();
    await assert.rejects(solver.gains(), { code: 'SOLVER_BUSY' });
    assert.equal(await running, 1);
    await solver.close();
  }
});

test('hands of hardly any weight are answered like any other', async (t) => {
  // The least weight a range can give, and lines far less played than that: their values are below any tolerance on the numbers,
  // and a correct answer is not taken for a wrong one.
  const spec = { ...TURN, ranges: [{ AA: 1, 22: 1e-4 }, { JTs: 1e-4, KQs: 1 }, { 88: 1e-4, A9s: 1 }] };
  const spot = prepareThreewaySpot(spec);
  assert.ok(spot.hands.every((h) => h.weight.includes(1e-4)));
  const solver = await startThreewaySolve({ spec, threads: 2, maxBytes: 4 * GIB });
  t.after(() => solver.close());
  const alone = createLocalThreeway({ spot }).solver;
  for (let it = 0; it < 3; it += 1) { await solver.iterate(); alone.iterate(); }
  assert.deepEqual(await solver.gains(), alone.gains());
  // Below the first decision (the workers get the reaches with an evaluation) and below one on the river (with the question).
  const decisions = [...decisionsOf(spot, { cards: ['As'] }).values()];
  for (const { address, player } of [decisions[0], decisions.find((one) => one.address.slot !== -1)]) {
    const dealt = address.slot === -1 ? -1 : cardInt('As');
    const reaches = [1, 2].map((k) => spot.hands[(player + k) % 3]).map((h) => h.weight.map((w, i) => (h.c1[i] === dealt || h.c2[i] === dealt ? 0 : w * 1e-9)));
    const [got, expected] = [await solver.valuesBelow(address, player, reaches), alone.valuesBelow(address, player, reaches)];
    assert.deepEqual(bytes(got), bytes(expected));
    const largest = Math.max(...got.flatMap((values) => [...values].map(Math.abs)));
    assert.ok(largest > 0 && largest < 1e-12, `${largest}`);
  }
  await solver.close();
});

test('nothing is read from a solve that broke or was closed after its last answer', async () => {
  for (const read of ['node', 'numbers']) for (const [what, end, code] of [['the thread left', (_, worker) => worker.emit('exit', 1), 'SOLVER_WORKER_FAILED'], ['closed', (solver) => void solver.close(), 'SOLVER_CLOSED']]) {
    const worker = fakeWorker();
    const solver = await createThreewayWorkers(spotRiver, { threads: 1, createWorker: () => worker });
    await solver.iterate();
    solver.check();
    // It answered; before the view is put together the solve ends.
    const reader = Object.create(solver, { valuesBelow: { value: async (...query) => { const values = await solver.valuesBelow(...query); end(solver, worker); return values; } } });
    await assert.rejects(createThreewaySolution({ spot: spotRiver, solver: reader })[read]([]), { code }, `${read}: ${what}`);
    assert.throws(() => solver.check(), { code }, what);
    await solver.close();
  }
  // A reader that finds an answer to be wrong breaks the solve.
  const { made, createWorker } = fakes([]);
  const solver = await createThreewayWorkers(spotTurn, { threads: 2, createWorker });
  solver.breakWith(Object.assign(new Error('no such value'), { code: 'SOLVER_INTERNAL' }));
  assert.equal(solver.state, 'broken');
  await assert.rejects(solver.iterate(), { code: 'SOLVER_INTERNAL', message: 'no such value' });
  await solver.close();
  assert.ok(made.every((worker) => worker.gone));
});

test('a worker that says nothing is waited for as long as was said, when nobody says how long', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const worker = fakeWorker({ act: (_, type) => type === 'iterate' });
  const solver = await createThreewayWorkers(spotRiver, { threads: 1, createWorker: () => worker });
  const silent = assert.rejects(solver.iterate(), { code: 'SOLVER_WORKER_FAILED' });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(threewayRoundTripMs(spotRiver) - 1);
  assert.equal(solver.state, 'busy');
  t.mock.timers.tick(1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([solver.state, solver.iteration], ['broken', 0]); // (before the wait for the refusal: without one it has no end)
  await silent;
  assert.deepEqual(await solver.close(), { confirmed: true });
  assert.ok(worker.gone);
});

test('an answer that comes too late breaks the solve, whether or not a timer saw it', async () => {
  await breaks({ faults: [{ act: (_, type, count) => type === 'eval' && count === 2 }], use: iterate(1), options: { roundTripMs: 80 } }, 'no answer');
  // The answer is there, but the event loop was held past the deadline: the message is read before the timer runs.
  const hold = { before: (type, count) => { if (type === 'eval' && count === 2) { const until = performance.now() + 120; while (performance.now() < until); } } };
  await breaks({ faults: [hold], threads: 2, use: iterate(1), options: { roundTripMs: 60 } }, 'a late answer');
});

test('a start that fails ends the workers it made', async () => {
  const wrong = {
    'another spot': on('init', 1, (answer) => ({ ...answer, hash: answer.hash.replace(/./, (c) => (c === '0' ? '1' : '0')) })),
    'other entries': on('init', 1, (answer) => ({ ...answer, entries: [...answer.entries].reverse() })),
    'fewer entries': on('init', 1, (answer) => ({ ...answer, entries: answer.entries.slice(2) })),
    'other storage': on('init', 1, (answer) => ({ ...answer, bytes: answer.bytes + 8 })),
    'a failure': on('init', 1, ({ seq }) => ({ protocol: PROTOCOL, seq, type: 'error', code: 'SOLVER_WORKER_FAILED', message: 'no' })),
  };
  for (const [name, fault] of Object.entries(wrong)) {
    const { made, createWorker } = fakes([{}, fault]);
    const error = await createThreewayWorkers(spotTurn, { threads: 2, createWorker }).then(() => null, (reason) => reason);
    assert.deepEqual([error?.code, error?.confirmed], ['SOLVER_WORKER_FAILED', true], name);
    assert.ok(made.length === 2 && made.every((worker) => worker.gone), name);
  }
  // The second worker cannot be made; the first does not end when asked, and is asked again.
  let count = 0;
  const first = fakeWorker({ stubborn: 1 });
  const error = await createThreewayWorkers(spotTurn, { threads: 3, terminateMs: 50, createWorker: () => { count += 1; if (count === 2) throw new Error('no thread'); return first; } }).then(() => null, (reason) => reason);
  assert.deepEqual([error.code, error.confirmed, count], ['SOLVER_WORKER_FAILED', false, 2]);
  assert.deepEqual(await error.close(), { confirmed: true });
  assert.ok(first.gone);
});

test('an end that comes right behind an answer to the start is not passed over', async () => {
  // Of two workers that are asked one after the other, behind the answer of the first (the second is still to be asked: an
  // answer to that would never come) or of the last (nothing is to be waited for any more).
  const ends = { SOLVER_CLOSED: (_, controller) => controller.abort(), SOLVER_WORKER_FAILED: (worker) => worker.emit('error', new Error('out of memory')) };
  for (const which of [0, 1]) for (const [code, end] of Object.entries(ends)) {
    const controller = new AbortController();
    const fault = { act: (worker, type) => { if (type === 'init') worker.on('message', () => end(worker, controller)); return false; } };
    const { made, createWorker } = fakes(which === 0 ? [fault] : [{}, fault]);
    await assert.rejects(createThreewayWorkers(spotTurn, { threads: 2, active: 1, signal: controller.signal, roundTripMs: Infinity, createWorker }), { code, confirmed: true }, `${which} ${code}`);
    assert.ok(made.length === 2 && made.every((worker) => worker.gone), `${which} ${code}`);
  }
});

test('closing refuses what is on its way and is asked again for a worker that was not seen to end', async () => {
  const { made, createWorker } = fakes([{ stubborn: 1 }, {}]);
  const solver = await createThreewayWorkers(spotTurn, { threads: 2, createWorker, terminateMs: 50 });
  let broke = false;
  solver.broken.then(() => { broke = true; });
  await solver.iterate();
  const running = solver.iterate();
  const refused = assert.rejects(running, { code: 'SOLVER_CLOSED' });
  assert.deepEqual(await solver.close(), { confirmed: false });
  await refused;
  assert.deepEqual([solver.state, solver.iteration], ['closed', 1]);
  assert.deepEqual(await solver.close(), { confirmed: true });
  assert.ok(made.every((worker) => worker.gone));
  await assert.rejects(solver.gains(), { code: 'SOLVER_CLOSED' });
  assert.equal(broke, false, 'it was closed, it did not break');
  // A close just before the last answer is read, or between that and its being taken: not counted either.
  for (const listen of ['prependListener', 'on']) {
    const worker = fakeWorker();
    const again = await createThreewayWorkers(spotRiver, { threads: 1, createWorker: () => worker });
    worker[listen]('message', ({ type }) => { if (type === 'iterated') void again.close(); });
    await assert.rejects(again.iterate(), { code: 'SOLVER_CLOSED' }, listen);
    assert.equal(again.iteration, 0, listen);
  }
});

test('an answer that comes after the solve broke asks no worker to end again', async () => {
  // The first worker answers after the deadline, when closing has given up on it; it ends when it is asked for the third time.
  let late = null;
  const log = [];
  const { made, createWorker } = fakes([{ stubborn: 2, log, change: (answer, type) => { if (type !== 'eval') return undefined; late = answer; return null; } }, {}]);
  const solver = await createThreewayWorkers(spotTurn, { threads: 2, createWorker, roundTripMs: 200, terminateMs: 40 });
  await assert.rejects(solver.iterate(), { code: 'SOLVER_WORKER_FAILED' });
  const asked = () => log.filter((type) => type === 'terminate').length;
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual([asked(), made[0].gone, made[1].gone], [1, undefined, true]);
  made[0].emit('message', late);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(asked(), 1);
  assert.deepEqual([solver.state, solver.iteration], ['broken', 0]);
  assert.deepEqual([await solver.close(), asked()], [{ confirmed: false }, 2]);
  assert.deepEqual([await solver.close(), asked()], [{ confirmed: true }, 3]);
});

test('an abort closes the solve at any time', async () => {
  const gone = AbortSignal.abort();
  await assert.rejects(createThreewayWorkers(spotTurn, { threads: 2, signal: gone, createWorker: () => { throw new Error('a worker was started'); } }), { code: 'SOLVER_CLOSED' });
  // While a worker is being made, the first or a later one: it is ended with the rest before the end is confirmed.
  for (const before of [0, 1]) {
    const starting = new AbortController();
    const { made, createWorker } = fakes([]);
    await assert.rejects(createThreewayWorkers(spotTurn, { threads: 3, signal: starting.signal, createWorker: () => { if (made.length === before) starting.abort(); return createWorker(); } }), { code: 'SOLVER_CLOSED', confirmed: true });
    assert.ok(made.length === before + 1 && made.every((worker) => worker.gone), `${before}`);
  }
  const running = new AbortController();
  const solver = await createThreewayWorkers(spotTurn, { threads: 2, signal: running.signal, createWorker: fakes([]).createWorker });
  const iteration = solver.iterate();
  running.abort();
  await assert.rejects(iteration, { code: 'SOLVER_CLOSED' });
  assert.deepEqual([solver.state, solver.iteration], ['closed', 0]);
});

/** Workers of which it is known how many are at work on a traversal: `most` at once since it was last set; `asked` for each request sent, `answered` just before each answer arrives. `others`: the most at once that started (init) and that answered a question (strategy). */
function counted() {
  const seen = { now: 0, most: 0, asked: () => {}, answered: () => {}, others: { init: 0, strategy: 0 } };
  const now = { init: 0, strategy: 0 };
  const one = { act: (_, type) => { if (type === 'eval') { seen.now += 1; seen.most = Math.max(seen.most, seen.now); seen.asked(); } else if (type in now) { now[type] += 1; seen.others[type] = Math.max(seen.others[type], now[type]); } return false; },
    before: (type) => { if (type === 'eval') { seen.now -= 1; seen.answered(); } else if (type in now) now[type] -= 1; } };
  return { seen, createWorker: fakes([one, one, one, one]).createWorker };
}

test('while a game is being played one worker computes, until setActive says otherwise', async () => {
  for (const [options, expected] of [[{}, 3], [{ active: 2 }, 2], [{ playing: true }, 1], [{ playing: true, active: 2 }, 1]]) {
    const { seen, createWorker } = counted();
    const solver = await startThreewaySolve({ spec: TURN, threads: 3, maxBytes: 4 * GIB, createWorker, ...options });
    await solver.iterate();
    const everywhere = [...decisionsOf(spotTurn).values()].map(({ address }) => address);
    await solver.strategies(everywhere);
    assert.deepEqual([solver.threads, seen.most, seen.others], [3, expected, { init: expected, strategy: expected }], JSON.stringify(options));
    solver.setActive(Infinity);
    await solver.iterate();
    await solver.strategies(everywhere);
    assert.deepEqual([seen.most, seen.others.strategy], [3, 3]);
    await solver.close();
  }
});

test('setActive says how many compute at once from the next traversal on: one on its way ends with the number it began with, and no byte changes', async () => {
  const { seen, createWorker } = counted();
  const solver = await createThreewayWorkers(spotTurn, { threads: 4, createWorker });
  const alone = createLocalThreeway({ spot: spotTurn }).solver;
  for (const [count, expected] of [[Infinity, 4], [1, 1], [2, 2], [9, 4]]) {
    solver.setActive(count);
    seen.most = 0;
    await solver.iterate();
    alone.iterate();
    assert.equal(seen.most, expected, `active ${count}`);
  }
  // An iteration is three traversals of four requests. The number is set right after the request, or right before the answer, of
  // the count given: the traversal on its way keeps the one it began with, the next has the new one.
  const set = (...counts) => () => { for (const count of counts) solver.setActive(count); };
  for (const [what, from, { asked = {}, answered = {} }, expected] of [
    ['2, then 1 while the second request is sent', 2, { asked: { 2: set(1) } }, [1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1]],
    ['1, then 4 while the first is sent', 1, { asked: { 1: set(4) } }, [1, 1, 1, 1, 1, 2, 3, 4, 1, 2, 3, 4]],
    ['3, then 1 and 3 before any answer', 3, { asked: { 3: set(1, 3) } }, [1, 2, 3, 3, 1, 2, 3, 3, 1, 2, 3, 3]],
    ['3, then 1 and 2 before any answer', 3, { asked: { 3: set(1, 2) } }, [1, 2, 3, 3, 1, 2, 2, 2, 1, 2, 2, 2]],
    ['2, then 4 and 1 before any answer', 2, { asked: { 2: set(4, 1) } }, [1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1]],
    ['3, then 1 at the first answer and 3 at the second', 3, { answered: { 1: set(1), 2: set(3) } }, [1, 2, 3, 3, 1, 2, 3, 3, 1, 2, 3, 3]],
    ['3, then 1 at the first answer of the second traversal', 3, { answered: { 5: set(1) } }, [1, 2, 3, 3, 1, 2, 3, 3, 1, 1, 1, 1]],
  ]) {
    solver.setActive(from);
    const atWork = [];
    let answers = 0;
    seen.asked = () => { atWork.push(seen.now); asked[atWork.length]?.(); };
    seen.answered = () => { answers += 1; answered[answers]?.(); };
    await solver.iterate();
    alone.iterate();
    assert.deepEqual(atWork, expected, what);
  }
  seen.asked = () => {};
  seen.answered = () => {};
  assert.deepEqual(await solver.gains(), alone.gains());
  for (const wrong of [0, -1, 1.5, NaN, '2']) assert.throws(() => solver.setActive(wrong), { code: 'SOLVER_SPEC_INVALID' });
  await solver.close();
});

test('nothing large is made anew for a traversal: the reaches are read in shared memory, and a worker gets its vector back', async () => {
  const asked = [];
  const { createWorker } = fakes([]);
  const watched = () => { const worker = createWorker(); const send = worker.postMessage; worker.postMessage = (message, transfer) => { if (message.type === 'eval') asked.push({ pl: message.pl, buffer: message.reach.buffer, length: message.spare?.length ?? null, sent: transfer }); return send(message, transfer); }; return worker; };
  const solver = await createThreewayWorkers(spotTurn, { threads: 2, createWorker: watched });
  await solver.iterate();
  assert.equal(asked.length, 6); // three traversals, two workers
  assert.ok(asked.every(({ length }) => length === null));
  await solver.iterate();
  await solver.gains();
  const plan = planSplit(spotTurn, { threads: 2 });
  asked.forEach(({ pl, buffer, length, sent }, k) => {
    assert.ok(buffer instanceof SharedArrayBuffer && buffer === asked[2 * pl].buffer, `${k}`);
    if (k >= 6) assert.deepEqual([length, sent.length], [plan.entries[k % 2].length * spotTurn.hands[pl].c1.length, 1], `${k}`);
  });
  await solver.close();
});

test('a wait may be as long as a timer can be; a longer one would be over at once', async () => {
  const longest = 2 ** 31 - 1;
  const { made, createWorker } = fakes([]);
  const solver = await createThreewayWorkers(spotRiver, { threads: 1, createWorker, roundTripMs: longest, terminateMs: longest });
  assert.equal(await solver.iterate(), 1);
  assert.deepEqual(await solver.close(), { confirmed: true });
  assert.ok(made.length === 1 && made[0].gone);
  // The rest is as with the heads-up solver's workers.
  const { terminateMs, maxOldGenerationSizeMb } = WORKER_LIMITS;
  assert.deepEqual(THREEWAY_WORKER_LIMITS, { terminateMs, maxOldGenerationSizeMb });
});

// ------------------------------------------------------------ what the product may use
test('the modules say what they are, and the ways around the admission are used by no module of the product', () => {
  const root = new URL('../', import.meta.url);
  const read = (file) => readFileSync(new URL(file, root), 'utf8');
  const modules = readdirSync(new URL('training/solver/', root)).filter((name) => name.startsWith('threeway-')).map((name) => `training/solver/${name}`);
  assert.deepEqual(modules.map((file) => file.slice('training/solver/threeway-'.length, -'.js'.length)).sort(), ['kernel', 'limits', 'solution', 'split', 'spot', 'terminals', 'tree', 'utility']);
  const runners = ['tools/lab-solver-threeway.js', 'tools/lab-solver-threeway-thread.js'];
  // A gain is a player's own; the one number of a heads-up solve is another thing.
  for (const file of [...modules, ...runners]) assert.doesNotMatch(read(file), /exploitab/i, file);
  const homes = { createThreewayWorkers: 'tools/lab-solver-threeway.js', makeThreeway: 'training/solver/threeway-spot.js', 'general: true': null };
  const files = [];
  const visit = (dir) => { for (const entry of readdirSync(new URL(dir, root), { withFileTypes: true })) { if (entry.isDirectory()) visit(`${dir}${entry.name}/`); else if (entry.name.endsWith('.js')) files.push(`${dir}${entry.name}`); } };
  ['training/', 'tools/', 'server/', 'engine/', 'shared/'].forEach(visit);
  assert.ok(files.includes('tools/lab-service.js'));
  for (const [name, home] of Object.entries(homes)) {
    const users = files.filter((file) => file !== home && (name.startsWith('general') ? file.includes('threeway') : true) && read(file).includes(name));
    assert.deepEqual(users, [], name);
  }
});
