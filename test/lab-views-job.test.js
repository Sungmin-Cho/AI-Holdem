// The solver child's job (tools/lab-solver-job.js) and the lab's views of a node (#445 PR-D): what a node says besides its
// strategy (`extra`: the value of each class's mix, the hand categories; `equity`), on a flop solve whose answers come from
// the kernel's workers and on a turn or river solve's stored copy; and a flop solve's trainer question, drawn one strategy
// at a time. The answers are compared with those of cfr.js on the whole tree, and of solution.js sampleQuestion from the
// same seed (design 7.1: the same law, the same draws). The workers are stand-ins that run the real handler in this thread
// (test/helpers/fake-solver-worker.mjs).
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createLabJob, createLabSolve, FLOP_SAMPLE_MS } from '../tools/lab-solver-job.js';
import { replayOf } from '../tools/lab-solver-policy.js';
import { seedPlan } from '../training/solver/exploit.js';
import { presetSpot } from '../training/solver/presets.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { createSolution } from '../training/solver/solution.js';
import { normalizeSpec, prepareSpot } from '../training/solver/spot.js';
import { equitySteps, equityView, madeCategory } from '../training/solver/views.js';
import { TREE_PRESETS } from '../training/solver/presets.js';
import { cardStr, scoreCards, toCardInts, xorshift32 } from '../shared/poker-eval.js';
import { fakeWorkers } from './helpers/fake-solver-worker.mjs';
import { RIVER as RIVER_BOARD, chartOf, referenceFor, spec as spotOf } from './helpers/solver-kernel-fixtures.mjs';

// A flop whose only bet is all in (half the pot is more than the stack): its lines that bet and call run out the board.
const SPEC = normalizeSpec(spotOf({ street: 'flop', board: ['Ks', '9d', '4c'], pot: 5.5, stack: 2.5,
  ranges: [{ AA: 1, KQs: 0.5, T9s: 1, '87s': 0.75 }, { QQ: 1, AKo: 0.3, JTs: 1, 99: 0.5 }], tree: { bet: [0.5], raise: [], maxRaises: 0 } }));
const RIVER = normalizeSpec(spotOf({ street: 'river', board: ['Ks', '9d', '4c', '7h', '2s'], pot: 6, stack: 20,
  ranges: [{ AA: 1, KQs: 0.5, T9s: 1, '87s': 0.75, '22': 1 }, { QQ: 1, AKo: 0.3, JTs: 1, 99: 0.5, A5s: 1 }], tree: { bet: [0.5, 1], raise: [1], maxRaises: 1 } }));
const SEEDS = [5, 61, 100003, 1800054, 7, 12345, 99991, 424242];
const turns = async (count = 40) => { for (let k = 0; k < count; k += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const kernels = new Set();
afterEach(async () => { for (const kernel of kernels) { kernels.delete(kernel); await kernel.close(); } });

/**
 * A job in this thread, as in test/lab-flop-job.test.js. `now` its clock, `yieldTurn` what it waits on between the slices of
 * an equity, `wrap` what is done to the solve it made.
 */
function drive({ fakes = fakeWorkers(), solveOptions = {}, wrap = (made) => made, now = () => 0, yieldTurn } = {}) {
  const said = [];
  const waiting = [];
  let solve = null;
  const job = createLabJob({ now, ...(yieldTurn ? { yieldTurn } : {}),
    makeSolve: async (given, options) => {
      solve = wrap(await createLabSolve(given, { ...options, createWorker: fakes.createWorker, ...solveOptions }));
      if (solve.kernel) kernels.add(solve.kernel);
      return solve;
    },
    post: (message) => { said.push(structuredClone(message)); for (const wake of waiting.splice(0)) wake(); } });
  let next = 0;
  const until = async (found) => { for (;;) { const at = said.find(found); if (at) return at; await new Promise((resolve) => { waiting.push(resolve); }); } };
  return {
    said, fakes,
    get solve() { return solve; },
    ask(type, body = {}) { const id = (next += 1); job.handle({ id, type, ...body }); return until((message) => message.id === id); },
    ends: (from = said.length) => until((message) => said.indexOf(message) >= from && (message.event === 'done' || message.event === 'failed')),
  };
}
async function solvedTo(spec, target, options = {}) {
  const { workers = 2, ...rest } = options;
  const lab = drive(rest);
  const ended = lab.ends(0);
  const started = await lab.ask('start', { spec, target, goal: 0, deadlineMs: 1e9, workers, active: workers });
  assert.equal(started.ok, true, started.code);
  assert.equal((await ended).event, 'done');
  return lab;
}

/** cfr.js on the whole tree, iterated as often: what an answer must say, and the question sampleQuestion draws. */
function reference(spec, iterations) {
  const kernelSpot = prepareKernelSpot(spec);
  const { tree, solver } = referenceFor(kernelSpot, spec);
  for (let k = 0; k < iterations; k += 1) solver.iterate();
  const hands = kernelSpot.hands;
  const solution = createSolution({ spec, tree, solver, hands });
  /** What a node says with `extra` and `equity`, as the job says it (the equity from the reach cfr.js holds at the node). */
  const views = (path, { side = null, hand = null, detail = null, extra = false, equity = false } = {}) => {
    const made = solution.nodeMore(path, { side, hand, detail, extra, equity });
    let worth = null;
    if (equity && made.equity !== null) {
      const { listed, own, ...input } = made.equity;
      const steps = equitySteps({ hands, ...input, asked: [...listed, ...(own >= 0 ? [own] : [])] });
      let step = steps.next();
      while (!step.done) step = steps.next();
      const shown = equityView(step.value, { indexes: new Set([...listed, ...(own >= 0 ? [own] : [])]) });
      worth = { classes: shown.classes, ...(detail === null ? {} : { detail: listed.map((i) => shown.combos.get(i)) }),
        ...(hand === null ? {} : { hand: own >= 0 ? shown.combos.get(own) : null }) };
    }
    return { node: made.node, ...(extra ? { extra: made.extra } : {}), ...(equity ? { equity: worth } : {}) };
  };
  const question = (seed, side = null) => {
    const next = xorshift32(seed);
    return solution.sampleQuestion({ side, uniform: () => next() / 0x100000000 });
  };
  // How many tries a draw takes (each starts at the root, which is a decision), and how many strategies it reads.
  const walk = (seed, side = null) => {
    const next = xorshift32(seed);
    const steps = solution.questionSteps({ side, uniform: () => next() / 0x100000000 });
    let tries = 0;
    let reads = 0;
    for (let step = steps.next(); !step.done; step = steps.next(solver.averageStrategy(step.value))) { reads += 1; if (step.value === tree.root) tries += 1; }
    return { tries, reads };
  };
  return { tree, hands, solution, views, question, walk };
}
// Paths of the flop and below one turn and one river card.
function pathsOf(tree) {
  const out = [];
  (function walk(node, path, deals) {
    if (node.type === 'decision') { out.push(path); node.children.forEach((child, action) => walk(child, [...path, action], deals)); } else if (node.type === 'chance' && deals < 2) {
      walk(node.children[deals === 0 ? 3 : node.cards.length - 2], [...path, cardStr(node.cards[deals === 0 ? 3 : node.cards.length - 2])], deals + 1);
    }
  })(tree.root, [], 0);
  return out;
}
const without = ({ status: _status, locked: _locked, ...rest }) => rest;
/** A clock that stands still, and moves a slice of an equity (views.js EQUITY_LIMITS.sliceMs) at its next `steps` readings. */
function steppingClock() {
  let time = 0;
  const clock = () => { if (clock.steps > 0) { clock.steps -= 1; time += 20; } return time; };
  clock.steps = 0;
  return clock;
}

test('a flop solve\'s node with its views says what cfr.js on the whole tree says, on any number of workers: the node itself unchanged', async () => {
  const at = reference(SPEC, 6);
  const paths = pathsOf(at.tree);
  assert.ok(paths.length >= 8 && paths.some((path) => path.length >= 4), JSON.stringify(paths));
  for (const workers of [1, 3]) {
    const lab = await solvedTo(SPEC, 6, { workers });
    for (const path of paths) {
      // A hand of the acting player's range (of each range, one).
      const side = at.solution.locate(path).node.player;
      const hand = side === 0 ? ['Ah', 'Ad'] : ['Qh', 'Qd'];
      for (const options of [{ extra: true }, { equity: true }, { extra: true, equity: true, detail: side === 0 ? 'AA' : 'QQ' }, { extra: true, equity: true, side, hand }]) {
        const answer = await lab.ask('node', { path, revision: 6, ...options });
        assert.equal(answer.ok, true, `${JSON.stringify(path)} ${JSON.stringify(options)}: ${answer.code}`);
        const want = at.views(path, options);
        assert.equal(JSON.stringify(without(answer.result)), JSON.stringify(want), `${workers} workers, ${JSON.stringify(path)} ${JSON.stringify(options)}`);
        // The node is the node `node` says without them.
        const plain = await lab.ask('node', { path, revision: 6, ...(options.detail ? { detail: options.detail } : {}), ...(options.hand ? { side: options.side, hand: options.hand } : {}) });
        assert.equal(JSON.stringify(plain.result.node), JSON.stringify(answer.result.node));
      }
    }
    // Something was valued: classes with an equity, a mix with a value.
    const root = await lab.ask('node', { path: [], revision: 6, extra: true, equity: true });
    assert.ok(root.result.equity.classes.some((row) => row.value > 0 && row.value < 1));
    assert.ok(root.result.extra.classes.some((row) => typeof row.value === 'number'));
    assert.ok(root.result.extra.categories.made.length > 0);
  }
});

test('a river solve\'s node with its views says what its solution says; a hand outside a flop range is valued for a service that takes it', async () => {
  const at = reference(RIVER, 30);
  const lab = await solvedTo(RIVER, 30);
  for (const path of [[], [0], [1], [0, 1], [1, 2]]) {
    // A hand of the acting player's range, and one outside it (valued as it always was, by its hypothetical).
    const side = at.solution.locate(path).node.player;
    for (const options of [{ extra: true, equity: true }, { extra: true, detail: side === 0 ? '22' : 'A5s' }, { equity: true, side, hand: side === 0 ? ['Ah', 'Ad'] : ['Qh', 'Qd'] },
      { extra: true, equity: true, side, hand: side === 0 ? ['3h', '3d'] : ['2h', '2d'] }]) {
      const answer = await lab.ask('node', { path, revision: 30, ...options });
      assert.equal(answer.ok, true, `${JSON.stringify(path)}: ${answer.code}`);
      assert.equal(JSON.stringify(without(answer.result)), JSON.stringify(at.views(path, options)), JSON.stringify([path, options]));
    }
  }
  // A hand outside the range: the views say nothing of it (no mix, no category: design 4, r1 of the implementation review), and
  // the node's hypothetical values are what they are without the views.
  const player = at.solution.locate([]).node.player;
  const stranger = player === 0 ? ['3h', '3d'] : ['2h', '2d'];
  const viewed = await lab.ask('node', { path: [], revision: 30, extra: true, side: player, hand: stranger });
  const plain = await lab.ask('node', { path: [], revision: 30, side: player, hand: stranger });
  assert.equal(plain.result.node.hand.outside, true);
  assert.deepEqual(viewed.result.extra.hand, { value: null, made: null, draws: [] });
  assert.equal(JSON.stringify(viewed.result.node), JSON.stringify(plain.result.node));
  // (A river's hand outside its range is valued as before: the views say it has no mix, and the node says what it always said.)
  const flop = await solvedTo(SPEC, 3);
  // A flop's hand outside its range too (#542), for a service that says it takes the value: the workers value it, and the
  // views say it has no mix.
  const request = { path: [], revision: 3, extra: true, side: 0, hand: ['2h', '2d'] };
  const outside = await flop.ask('node', { ...request, outsideValues: true });
  assert.deepEqual([outside.ok, outside.result.node.hand.outside, outside.result.extra.hand], [true, true, { value: null, made: null, draws: [] }]);
  assert.equal(outside.result.node.hand.ev.length, outside.result.node.actions.length);
  // A service started before that sends no such word: refused as it was, by a node and by a grade.
  for (const [type, body] of [['node', request], ['grade', { path: [], revision: 3, side: 0, hand: ['2h', '2d'], action: 0 }]]) {
    const old = await flop.ask(type, body);
    assert.deepEqual([old.ok, old.code, old.reason], [false, 'LAB_SPEC_INVALID', 'flop-hand'], type);
  }
});

test('a line too rare for the strategy display still has its reaches: its hands\' equities and categories are theirs, none only where no opponent hand is met (r2 of #445 PR-D)', async () => {
  // AA against QQ on a dry river, 20 iterations: some lines are played less than the display's 0.1% (`reached` false). Every
  // AA beats every QQ here, so an AA hand's equity is exactly 1 and a QQ hand's exactly 0 wherever the other side reaches.
  const board = ['Ks', '9d', '4c', '7h', '2s'];
  const spec = normalizeSpec(spotOf({ street: 'river', board, pot: 5.5, stack: 97.5, ranges: [{ AA: 1 }, { QQ: 1 }], tree: TREE_PRESETS.light }));
  const at = reference(spec, 20);
  const lab = await solvedTo(spec, 20);
  const rare = pathsOf(at.tree).filter((path) => at.solution.node(path).reached === false);
  assert.ok(rare.length >= 2, JSON.stringify(rare));
  for (const path of rare) {
    const { node, reach } = at.solution.locate(path);
    const side = node.player;
    // (The line is played: both sides reach it, if rarely.)
    assert.ok(reach[0].some((x) => x > 0) && reach[1].some((x) => x > 0), JSON.stringify(path));
    const hand = side === 0 ? ['Ah', 'Ad'] : ['Qh', 'Qd'];
    const answer = await lab.ask('node', { path, revision: 20, extra: true, equity: true, side, hand, detail: side === 0 ? 'AA' : 'QQ' });
    assert.equal(answer.ok, true, answer.code);
    const { result } = answer;
    assert.equal(result.node.reached, false);
    const won = side === 0 ? 1 : 0;
    assert.equal(result.equity.hand, won, JSON.stringify(path));
    assert.deepEqual(result.equity.classes, [{ cls: side === 0 ? 'AA' : 'QQ', value: won }]);
    assert.ok(result.equity.detail.length === 6 && result.equity.detail.every((value) => value === won), JSON.stringify(result.equity.detail));
    assert.equal(result.extra.hand.made, madeCategory(toCardInts(hand), toCardInts(board)));
    assert.ok(result.extra.categories.made.length > 0);
    // What a class's mix is worth needs values, which a line this rare does not have.
    assert.deepEqual([result.extra.classes, result.extra.hand.value], [[], null]);
  }
});

test('a hand asked about that its own strategy never brings to the node still has its equity and its category; its class counts only the hands that come (r3 of #445 PR-D)', async () => {
  // AA against KK on a four-heart river, 2 iterations: at [check, bet] the AA hands with the ace of hearts (the nut flush) have
  // no reach of their own (their strategy bet), and the others do. A hand's equity is the opponent reach it meets.
  const board = ['Kh', '9h', '4h', '7h', '2s'];
  const spec = normalizeSpec(spotOf({ street: 'river', board, pot: 5.5, stack: 2.5, ranges: [{ AA: 1 }, { KK: 1 }], tree: TREE_PRESETS.light }));
  const at = reference(spec, 2);
  const lab = await solvedTo(spec, 2);
  const path = [0, 1];
  const { reach } = at.solution.locate(path);
  const hands = spec.hands ?? prepareKernelSpot(spec).hands;
  const index = (cards) => { const [a, b] = toCardInts(cards); for (let i = 0; i < hands[0].c1.length; i += 1) if ((hands[0].c1[i] === a && hands[0].c2[i] === b) || (hands[0].c1[i] === b && hands[0].c2[i] === a)) return i; return -1; };
  const own = index(['Ah', 'As']);
  assert.ok(own >= 0 && reach[0][own] === 0 && reach[0].some((x) => x > 0), 'the hand asked about has no reach of its own here; others do');
  // The oracle: the showdown against every opponent hand with reach that the hand does not block.
  const ints = toCardInts(board);
  const oracle = (i) => {
    const mine = [hands[0].c1[i], hands[0].c2[i]];
    let won = 0;
    let met = 0;
    for (let j = 0; j < hands[1].c1.length; j += 1) {
      const theirs = [hands[1].c1[j], hands[1].c2[j]];
      if (!(reach[1][j] > 0) || theirs.some((card) => mine.includes(card))) continue;
      const s = scoreCards([...mine, ...ints]);
      const t = scoreCards([...theirs, ...ints]);
      met += reach[1][j];
      won += reach[1][j] * (s > t ? 1 : s === t ? 0.5 : 0);
    }
    return met > 0 ? won / met : null;
  };
  assert.equal(oracle(own), 1);
  const plain = await lab.ask('node', { path, revision: 2, side: 0, hand: ['Ah', 'As'], detail: 'AA' });
  const answer = await lab.ask('node', { path, revision: 2, extra: true, equity: true, side: 0, hand: ['Ah', 'As'], detail: 'AA' });
  assert.equal(answer.ok, true, answer.code);
  const { result } = answer;
  // The node itself is what it is without the views, byte for byte.
  assert.equal(JSON.stringify(result.node), JSON.stringify(plain.result.node));
  assert.equal(JSON.stringify(plain.result.node), JSON.stringify(at.solution.node(path, { side: 0, hand: ['Ah', 'As'], detail: 'AA' })));
  assert.equal(result.node.hand.reach, 0);
  assert.equal(result.equity.hand, 1);
  assert.equal(result.extra.hand.made, 'flush');
  assert.equal(typeof result.extra.hand.value, 'number', 'its strategy is worth what it is');
  // The class's combos one by one: each against the oracle, with or without reach of its own.
  const listed = result.node.detail.map((combo) => index(combo.cards));
  assert.deepEqual(result.equity.detail, listed.map((i) => (oracle(i) === null ? null : Math.round(oracle(i) * 1e6) / 1e6)));
  assert.ok(listed.some((i) => reach[0][i] === 0) && listed.some((i) => reach[0][i] > 0));
  // The class is the hands that come here: those without the ace of hearts, which lose to every set of kings.
  assert.deepEqual(result.equity.classes, [{ cls: 'AA', value: 0 }]);
  // What is counted of the range is the same whether a hand is asked about or not.
  const bare = (await lab.ask('node', { path, revision: 2, extra: true, equity: true })).result;
  assert.deepEqual([bare.equity.classes, bare.extra.categories, bare.extra.classes], [result.equity.classes, result.extra.categories, result.extra.classes]);
  // The hand asked about alone, without its class open (r4): valued all the same.
  const alone = (await lab.ask('node', { path, revision: 2, extra: true, equity: true, side: 0, hand: ['Ah', 'As'] })).result;
  assert.deepEqual([alone.equity.hand, alone.extra.hand.made, alone.equity.detail], [1, 'flush', undefined]);
  assert.deepEqual([alone.equity.classes, alone.extra.categories], [result.equity.classes, result.extra.categories]);
});

test('the views neither read nor fill the nodes kept: a node kept is computed again with them, and one computed with them is not kept', async () => {
  for (const [spec, iterations] of [[RIVER, 20], [SPEC, 4]]) {
    const calls = { node: 0, nodeMore: 0 };
    const lab = await solvedTo(spec, iterations, { wrap: (made) => {
      const { node, nodeMore } = made.solution;
      made.solution.node = (...args) => { calls.node += 1; return node(...args); };
      made.solution.nodeMore = (...args) => { calls.nodeMore += 1; return nodeMore(...args); };
      return made;
    } });
    const plain = await lab.ask('node', { path: [0], revision: iterations });
    assert.deepEqual(calls, { node: 1, nodeMore: 0 });
    await lab.ask('node', { path: [0], revision: iterations });
    assert.deepEqual(calls, { node: 1, nodeMore: 0 }, 'kept');
    // A warm node: the views compute it again (the answer is not the one kept with nothing besides).
    const more = await lab.ask('node', { path: [0], revision: iterations, extra: true, equity: true });
    assert.deepEqual(calls, { node: 1, nodeMore: 1 });
    assert.equal(JSON.stringify(more.result.node), JSON.stringify(plain.result.node));
    assert.ok(more.result.extra && more.result.equity);
    await lab.ask('node', { path: [0], revision: iterations, extra: true });
    assert.deepEqual(calls, { node: 1, nodeMore: 2 }, 'never kept');
    // A cold node: asked with the views first, then without, it is made then (nothing was kept of it).
    await lab.ask('node', { path: [1], revision: iterations, extra: true });
    assert.deepEqual(calls, { node: 1, nodeMore: 3 });
    const after = await lab.ask('node', { path: [1], revision: iterations });
    assert.deepEqual(calls, { node: 2, nodeMore: 3 });
    assert.equal(Object.hasOwn(after.result, 'extra') || Object.hasOwn(after.result, 'equity'), false);
  }
});

test('an equity read while a worker is lost tells nothing of it: the answer is LAB_FAILED; a request that came meanwhile waits for it', async () => {
  let lose = null;
  const now = steppingClock();
  const lab = await solvedTo(SPEC, 3, { now, yieldTurn: async () => { if (lose) { const it = lose; lose = null; it(); await turns(5); } await new Promise((resolve) => { setImmediate(resolve); }); } });
  // Without a loss, the same read answers.
  const whole = await lab.ask('node', { path: [], revision: 3, equity: true });
  assert.equal(whole.ok, true, whole.code);
  lose = () => { lab.fakes.created[0].exit(1); };
  now.steps = 2;
  const before = lab.said.length;
  const asked = lab.ask('node', { path: [0], revision: 3, equity: true, extra: true });
  const status = lab.ask('status');
  const answer = await asked;
  assert.deepEqual([answer.ok, answer.code], [false, 'LAB_FAILED']);
  assert.equal(JSON.stringify(lab.said.slice(before)).includes('"classes"'), false, 'nothing of a value was said');
  const after = await status;
  assert.ok(lab.said.indexOf(after) > lab.said.indexOf(answer), 'the status waited for the read');
  assert.equal(after.result.status.stopped, 'failed');
});

test('a stop and a request to go on that come while an equity is read wait for it, in the order they came, and the read is of the revision it asked for', async () => {
  const held = [];
  let hold = false;
  const now = steppingClock();
  const lab = await solvedTo(RIVER, 10, { now, yieldTurn: () => (hold ? new Promise((resolve) => { held.push(resolve); }) : new Promise((resolve) => { setImmediate(resolve); })) });
  const want = reference(RIVER, 10).views([], { equity: true, extra: true });
  hold = true;
  now.steps = 2;
  const read = lab.ask('node', { path: [], revision: 10, equity: true, extra: true });
  await turns(5);
  const more = lab.ask('more', { target: 14, deadlineMs: 1e9 });
  const stop = lab.ask('stop');
  await turns(5);
  assert.equal(held.length, 1, 'the read is held between two slices');
  assert.equal(lab.said.filter((message) => message.id >= 2).length, 0, 'nothing answered while the read is held');
  hold = false;
  while (held.length) { held.shift()(); await turns(2); }
  const [answer, going, stopped] = await Promise.all([read, more, stop]);
  assert.equal(JSON.stringify(without(answer.result)), JSON.stringify(want));
  assert.equal(answer.result.status.revision, 10);
  assert.ok(lab.said.indexOf(answer) < lab.said.indexOf(going) && lab.said.indexOf(going) < lab.said.indexOf(stopped));
  assert.equal(going.ok, true);
});

test('a flop solve draws the question sampleQuestion draws from the same seed and strategies, a strategy at a time, on any number of workers', async () => {
  const at = reference(SPEC, 8);
  // Draws that took more than one try (a try is kept with the decisions it met over the deepest), and ones that took one.
  const tries = SEEDS.flatMap((seed) => [null, 0, 1].map((side) => at.walk(seed, side).tries));
  assert.ok(tries.some((count) => count >= 3) && tries.some((count) => count === 1), JSON.stringify(tries));
  for (const workers of [1, 5]) {
    const fetched = [];
    const lab = await solvedTo(SPEC, 8, { workers, wrap: (made) => {
      const { strategies } = made.kernel;
      made.kernel.strategies = async (addresses) => { fetched.push(addresses.length); return strategies.call(made.kernel, addresses); };
      return made;
    } });
    for (const seed of SEEDS) {
      for (const side of [null, 0, 1]) {
        fetched.length = 0;
        const answer = await lab.ask('deal', { side, seed, revision: 8 });
        const want = at.question(seed, side);
        if (want === null) { assert.equal(answer.code, 'LAB_NO_QUESTION'); continue; }
        assert.equal(answer.ok, true, `${seed} ${side}: ${answer.code}`);
        assert.equal(JSON.stringify(answer.result.question), JSON.stringify(want), `${workers} workers, seed ${seed}, side ${side}`);
        // One strategy at a time, and only the ones the draw asked for.
        assert.ok(fetched.length > 0 && fetched.every((count) => count === 1), JSON.stringify(fetched));
        assert.equal(fetched.length, at.walk(seed, side).reads);
      }
    }
  }
});

test('a flop question takes at most its time: past it no strategy more is fetched and none came up', async () => {
  let clock = 0;
  let fetched = 0;
  const lab = await solvedTo(SPEC, 4, { now: () => clock, wrap: (made) => {
    const { strategies } = made.kernel;
    made.kernel.strategies = async (addresses) => { fetched += 1; clock += FLOP_SAMPLE_MS / 2 + 1; return strategies.call(made.kernel, addresses); };
    return made;
  } });
  const answer = await lab.ask('deal', { seed: 5, revision: 4 });
  assert.deepEqual([answer.ok, answer.code], [false, 'LAB_NO_QUESTION']);
  assert.equal(fetched, 2, 'the second fetch went past the time; none more was asked for');
  assert.equal(FLOP_SAMPLE_MS, 2000);
});

test('a flop question whose last strategy came back past its time is not given either: the clock is read once the draw is done (r2 of #445 PR-D)', async () => {
  // A draw that reads two strategies and is done: each read moves the clock just over half the time, so the second ends past it.
  const at = reference(SPEC, 4);
  const found = [1, 2, 3, 5, 7, 11, 13, 17, 19, 23].flatMap((seed) => [0, 1].map((side) => ({ seed, side, ...at.walk(seed, side) }))).find((draw) => draw.reads === 2);
  assert.ok(found, 'a draw of two reads');
  for (const [step, given] of [[FLOP_SAMPLE_MS / 2 + 1, false], [FLOP_SAMPLE_MS / 2 - 1, true]]) {
    let clock = 0;
    let fetched = 0;
    const lab = await solvedTo(SPEC, 4, { now: () => clock, wrap: (made) => {
      const { strategies } = made.kernel;
      made.kernel.strategies = async (addresses) => { fetched += 1; clock += step; return strategies.call(made.kernel, addresses); };
      return made;
    } });
    const answer = await lab.ask('deal', { seed: found.seed, side: found.side, revision: 4 });
    assert.equal(fetched, 2);
    if (given) assert.deepEqual(answer.result.question, at.question(found.seed, found.side));
    else assert.deepEqual([answer.ok, answer.code], [false, 'LAB_NO_QUESTION']);
  }
});

test('a worker lost while a question is drawn: no question, LAB_FAILED, and the solve has failed', async () => {
  let fetched = 0;
  let lab = null;
  lab = await solvedTo(SPEC, 4, { wrap: (made) => {
    const { strategies } = made.kernel;
    // The worker is lost as the second strategy is fetched: the draw goes no further.
    made.kernel.strategies = async (addresses) => {
      fetched += 1;
      if (fetched === 2) { lab.fakes.created[0].exit(1); await turns(5); }
      return strategies.call(made.kernel, addresses);
    };
    return made;
  } });
  assert.ok(reference(SPEC, 4).walk(61).reads >= 3, 'the draw reads more than two strategies');
  const answer = await lab.ask('deal', { seed: 61, revision: 4 });
  assert.deepEqual([answer.ok, answer.code], [false, 'LAB_FAILED']);
  assert.equal(Object.hasOwn(answer, 'result'), false);
  assert.equal((await lab.ask('status')).result.status.stopped, 'failed');
});

test('the tree a question walks is let go of past its limit as a node\'s is, and the questions are the same', async () => {
  const at = reference(SPEC, 5);
  const lab = await solvedTo(SPEC, 5, { solveOptions: { lazyNodes: 60 } });
  let afresh = 0;
  for (const seed of SEEDS) {
    const before = lab.solve.nodes;
    const answer = await lab.ask('deal', { seed, revision: 5 });
    if (at.question(seed) === null) continue;
    assert.equal(JSON.stringify(answer.result.question), JSON.stringify(at.question(seed)), `seed ${seed}`);
    if (before > 60 && lab.solve.nodes < before) afresh += 1;
  }
  assert.ok(afresh >= 1, 'a tree was let go of');
});

test('a bot\'s decision read with the views is the node read without them: it says how the bot\'s raises were moved onto the tree\'s sizes (merge of #487 PR-B2a)', async () => {
  // A river spot of the preset table, its ranges narrowed to keep the policy's calls few (as test/lab-solver-exploit.test.js).
  const made = presetSpot({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: RIVER_BOARD, tree: 'light' }, chartOf);
  const spec = normalizeSpec({ ...made.spec, ranges: [{ AA: 1, KK: 1, QQ: 1, AKs: 1 }, { KQs: 1, QJs: 1, '99': 1, A9s: 1 }] });
  const lab = drive();
  const ended = lab.ends(0);
  const started = await lab.ask('start', { spec, target: 20, goal: 0, deadlineMs: 1e9, workers: 1, active: 1, maxBytes: 4 * 1024 ** 3,
    exploit: { policyId: 'tag-v3', side: 0, ...seedPlan('river'), replay: replayOf(made.context) } });
  assert.equal(started.ok, true, started.code);
  assert.equal((await ended).event, 'done');
  const decisions = [];
  (function walk(node, path) {
    if (node.type !== 'decision') return;
    decisions.push({ path, player: node.player });
    node.children.forEach((child, action) => walk(child, [...path, action]));
  })(prepareSpot(spec).tree.root, []);
  let bots = 0;
  for (const { path, player } of decisions) {
    const plain = await lab.ask('node', { path });
    const viewed = await lab.ask('node', { path, extra: true, equity: true });
    assert.equal(viewed.ok, true, `${JSON.stringify(path)}: ${viewed.code}`);
    assert.equal(JSON.stringify(viewed.result.node), JSON.stringify(plain.result.node), JSON.stringify(path));
    assert.deepEqual(viewed.result.locked, plain.result.locked);
    // (What the best answer to the bot is worth, as a plain read says it: r7 of #445 PR-D.)
    assert.ok(plain.result.exploit, JSON.stringify(path));
    assert.deepEqual(viewed.result.exploit, plain.result.exploit, JSON.stringify(path));
    assert.equal('sizes' in viewed.result.node, player === 0, JSON.stringify(path));
    if (player === 0) bots += 1;
  }
  assert.ok(bots > 0);
});

test('a bot\'s solve held before its best responses are made: a read with the views is refused LAB_NOT_READY, as one without them is (r7 of #445 PR-D)', async () => {
  const made = presetSpot({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: RIVER_BOARD, tree: 'light' }, chartOf);
  const spec = normalizeSpec({ ...made.spec, ranges: [{ AA: 1, KK: 1, QQ: 1, AKs: 1 }, { KQs: 1, QJs: 1, '99': 1, A9s: 1 }] });
  const lab = drive();
  // Held by the deadline after every step: the conversion, then the equilibrium, then the best responses.
  let ended = lab.ends(0);
  const started = await lab.ask('start', { spec, target: 20, goal: 0, deadlineMs: 0, workers: 1, active: 1, maxBytes: 4 * 1024 ** 3,
    exploit: { policyId: 'tag-v3', side: 0, ...seedPlan('river'), replay: replayOf(made.context) } });
  assert.equal(started.ok, true, started.code);
  let held = 0;
  for (let k = 0; k < 500; k += 1) {
    const done = await ended;
    assert.equal(done.event, 'done');
    if (done.status.exploit.phase === 'done') break;
    if (done.status.iteration >= 1) {
      held += 1;
      const plain = await lab.ask('node', { path: [] });
      const viewed = await lab.ask('node', { path: [], extra: true, equity: true });
      assert.deepEqual([plain.ok, plain.code, viewed.ok, viewed.code], [false, 'LAB_NOT_READY', false, 'LAB_NOT_READY'], done.status.exploit.phase);
    }
    ended = lab.ends(lab.said.length);
    assert.equal((await lab.ask('more', { target: 20, deadlineMs: 0 })).ok, true);
  }
  assert.ok(held > 0, 'held at least once with an iteration made and no best responses');
});
