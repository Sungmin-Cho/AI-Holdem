// Locked strategies through the solver lab's job (issue 487, tools/lab-solver-job.js): a start that carries locks is
// solved around them, or answered by one exact best response when a player is locked everywhere; what is refused, what
// the answers say of the locks (a digest of the strategies the tree really holds), and that a value leaves only with a
// content answer, never with a status. The numbers are those of a game known in closed form.
import { createHash } from 'node:crypto';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { cardInt, cardStr } from '../shared/poker-eval.js';
import { createSolver } from '../training/solver/cfr.js';
import { estimateKernelBytes } from '../training/solver/kernel-split.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { LOCK_LIMITS, lockDigest } from '../training/solver/locks.js';
import { normalizeSpec, prepareSpot } from '../training/solver/spot.js';
import { CHILD_BYTES, createLabJob, createLabSolve } from '../tools/lab-solver-job.js';
import { startLabSolver } from '../tools/lab-solver-process.js';
import { fakeWorkers } from './helpers/fake-solver-worker.mjs';
import { presetSpec, spec as spotOf } from './helpers/solver-kernel-fixtures.mjs';

// River, one all-in bet of the pot, no raise: OOP holds kings, IP aces or queens, six pairs of each and none blocks
// another. The decisions by path: [] OOP first (check, bet), [0] IP after a check (check, bet), [1] IP facing the bet
// (fold, call), [0, 1] OOP facing it (fold, call).
const POT = 10;
const ACE = cardInt('As') >> 2;
const POLARIZED = normalizeSpec(spotOf({ street: 'river', board: ['2c', '7d', '9h', '3s', '4c'], pot: POT, stack: POT,
  ranges: [{ KK: 1 }, { AA: 1, QQ: 1 }], tree: { bet: [1], raise: [], maxRaises: 0 } }));
const TURN = normalizeSpec(spotOf({ street: 'turn', board: ['Ks', '9d', '4c', '7h'], pot: 10, stack: 30,
  ranges: [{ AA: 1, KQs: 1, T9s: 0.5 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0 } }));

/** The node a path leads to: action indexes and dealt cards. */
function nodeOf({ tree }, path) {
  let node = tree.root;
  for (const step of path) node = node.children[typeof step === 'string' ? node.cards.indexOf(cardInt(step)) : step];
  return node;
}
/** A lock as the service sends it: one row per action. `share(action, hand, isAces)` is the probability. */
function lock(spec, path, share) {
  const prepared = prepareSpot(spec);
  const node = nodeOf(prepared, path);
  const { c1 } = prepared.hands[node.player];
  return { path, strategy: node.actions.map((_, a) => Array.from(c1, (card, i) => share(a, i, card >> 2 === ACE))) };
}
/** Two actions: the second one with this probability. */
const second = (of) => (a, i, ace) => { const q = typeof of === 'function' ? of(ace, i) : of; return a === 1 ? q : 1 - q; };
const even = (spec, path) => { const { actions } = nodeOf(prepareSpot(spec), path); return lock(spec, path, () => 1 / actions.length); };
/** IP bets aces and a share `bluff` of queens, and calls with aces: every decision of IP. */
const bettor = (bluff) => [lock(POLARIZED, [0], second((ace) => (ace ? 1 : bluff))), lock(POLARIZED, [1], second((ace) => Number(ace)))];
// Kings facing the bet with b = 3/4: folding is worth -b P/2, calling -(1 - b) B/2 = -1.25 a pair.
const BLUFF = 0.75;
const VALUE = -(1 - BLUFF) * POT / 2;

const kernels = new Set();
afterEach(async () => { for (const kernel of kernels) { kernels.delete(kernel); await kernel.close(); } });
const make = async (spec, options) => { const solve = await createLabSolve(spec, options); kernels.add(solve.kernel); return solve; };
// How long a reply or an event may take: a solve that never ends is a failure here, not a test that never ends.
const WAIT_MS = 60_000;
/** A job in this thread. ask() resolves with the reply, settled() with the next event that ends a run. */
function drive(options = {}) {
  const replies = new Map();
  const events = [];
  const all = [];
  let wakes = [];
  const job = createLabJob({ now: () => 0, makeSolve: make, ...options, post: (message) => {
    all.push(structuredClone(message));
    if (message.event) events.push(message); else replies.set(message.id, message);
    const waiting = wakes;
    wakes = [];
    for (const wake of waiting) wake();
  } });
  const until = async (seen, what) => {
    let late;
    const limit = new Promise((resolve, reject) => { late = setTimeout(() => reject(new Error(`no ${what} within ${WAIT_MS} ms`)), WAIT_MS); });
    try {
      for (;;) { const found = seen(); if (found) return found; await Promise.race([new Promise((resolve) => { wakes.push(resolve); }), limit]); }
    } finally { clearTimeout(late); }
  };
  let next = 0;
  let told = 0;
  return {
    events, all,
    ask(type, body = {}) { next += 1; const id = next; job.handle({ id, type, ...body }); return until(() => replies.get(id), `reply to ${type}`); },
    tell(type, body) { job.handle({ type, ...body }); },
    settled: () => until(() => { while (told < events.length) { told += 1; if (events[told - 1].event !== 'progress') return events[told - 1]; } return null; }, 'end of the run'),
  };
}
const START = { goal: 0, deadlineMs: 1e9, workers: 1, active: 1, maxBytes: 4 * 1024 ** 3 };
const idle = async () => { for (let k = 0; k < 10; k += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const near = (seen, wanted, label) => assert.ok(typeof seen === 'number' && Math.abs(seen - wanted) < 6e-4, `${label}: ${seen}, not ${wanted}`);
const numbersIn = (value) => (typeof value === 'number' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(numbersIn) : []);

async function solved(spec, fields, options) {
  const lab = drive(options);
  const reply = await lab.ask('start', { ...START, spec, target: 300, ...fields });
  assert.equal(reply.ok, true, reply.code);
  return { lab, reply, done: await lab.settled() };
}

test('a player locked everywhere is answered by one exact best response: one iteration, nothing left to gain', async () => {
  const locks = bettor(BLUFF);
  const { lab, reply, done } = await solved(POLARIZED, { locks });
  assert.deepEqual(reply.result.locked, { nodes: 2, hash: lockDigest(locks) }, 'the start says which locks the tree holds');
  assert.equal(reply.result.status.target, 1, 'whatever was asked for');
  assert.deepEqual([done.event, done.status.stopped, done.status.iteration, done.status.revision, done.status.running, done.status.converged], ['done', 'target', 1, 1, false, true]);
  assert.ok(Math.abs(done.status.exploitabilityBb) < 1e-9);
  const root = (await lab.ask('node', { path: [] })).result;
  assert.deepEqual([root.exploit.method, root.exploit.hero], ['best-response', 0]);
  near(root.exploit.value, VALUE, 'the value of the best response, a pair');
  // Kings check, then call. Of a decision of the hero every action has its value, taken or not: a bet folds out queens
  // and is called by aces, half of each, which is worth nothing over the hand.
  assert.deepEqual(root.node.classes.map(({ cls, freq, ev }) => ({ cls, freq, ev })), [{ cls: 'KK', freq: [1, 0], ev: [VALUE + POT / 2, 0] }]);
  assert.ok(root.node.actions.every(({ supported }) => supported));
  assert.equal('locked' in root.node, false, 'the hero is not locked');
  const facing = (await lab.ask('node', { path: [0, 1] })).result.node;
  assert.deepEqual(facing.classes.map(({ freq }) => freq), [[0, 1]]);
  // The locked player's node says so, with the strategy that was given.
  const bot = (await lab.ask('node', { path: [0] })).result.node;
  assert.equal(bot.locked, true);
  assert.deepEqual(Object.fromEntries(bot.classes.map(({ cls, freq }) => [cls, freq])), { AA: [0, 1], QQ: [1 - BLUFF, BLUFF] });
});

test('the value and the locks\' digest are in every content answer; a status never carries the value', async () => {
  const locks = bettor(BLUFF);
  const { lab, reply } = await solved(POLARIZED, { locks });
  const kings = ['Kh', 'Kd'];
  const answers = {
    deal: await lab.ask('deal', { seed: 5 }),
    grade: await lab.ask('grade', { path: [0, 1], side: 0, hand: kings, action: 0 }),
    node: await lab.ask('node', { path: [] }),
  };
  for (const [type, { ok, code, result }] of Object.entries(answers)) {
    assert.equal(ok, true, `${type}: ${code}`);
    near(result.exploit.value, VALUE, type);
    assert.deepEqual(result.locked, { nodes: 2, hash: lockDigest(locks) }, type);
  }
  assert.equal(answers.grade.result.grade.comparable, true);
  // The answers that are not content: the start says which locks, not what they are worth.
  const told = { start: reply, status: await lab.ask('status'), stop: await lab.ask('stop'), more: await lab.ask('more', { target: 900, deadlineMs: 1e9 }) };
  assert.deepEqual(Object.keys(told.start.result).sort(), ['bytes', 'locked', 'status']);
  for (const [type, { result }] of Object.entries(told)) {
    for (const number of numbersIn(result)) assert.ok(Math.abs(number - VALUE) > 1e-2 && Math.abs(number - (VALUE + POT / 2)) > 1e-2, `${type} says ${number}`);
  }
  const statuses = lab.all.map((message) => message.status ?? message.result?.status).filter(Boolean);
  assert.ok(statuses.length >= 8);
  for (const status of statuses) {
    assert.deepEqual(status.exploit, { method: 'best-response', hero: 0 });
    assert.equal('locked' in status, false);
    for (const number of numbersIn(status)) assert.ok(Math.abs(number - VALUE) > 1e-2 && Math.abs(number - (VALUE + POT / 2)) > 1e-2, `a status says ${number}`);
  }
});

test('a finished best response takes what comes before and after its end as any solve does, and never iterates', async () => {
  // The measurement is held, so that the requests come between the answer to the start and the end.
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  let iterated = 0;
  const makeSolve = async (spec, options) => {
    const solve = await make(spec, options);
    const { kernel } = solve;
    const measured = { get iteration() { return kernel.iteration; }, setActive: (n) => kernel.setActive(n), close: () => kernel.close(),
      async exploitability() { await gate; return kernel.exploitability(); }, async iterate() { iterated += 1; throw new Error('a best response iterated'); } };
    return { ...solve, kernel: measured };
  };
  const lab = drive({ makeSolve });
  assert.equal((await lab.ask('start', { ...START, spec: POLARIZED, target: 300, locks: bettor(BLUFF) })).ok, true);
  await idle();
  assert.deepEqual([lab.events.length, iterated], [0, 0], 'it is measuring, and has run nothing');
  const more = await lab.ask('more', { target: 900, deadlineMs: 1e9 });
  assert.deepEqual([more.result.status.running, more.result.status.target], [true, 1], 'there is nothing more to run');
  assert.equal((await lab.ask('node', { path: [] })).code, 'LAB_NOT_READY');
  assert.equal((await lab.ask('stop')).ok, true);
  lab.tell('threads', { active: 1 });
  open();
  assert.equal((await lab.settled()).event, 'done');
  // Afterwards.
  const again = await lab.ask('more', { target: 900, deadlineMs: 1e9 });
  assert.deepEqual([again.ok, again.result.status.running, again.result.status.target], [true, false, 1]);
  lab.tell('threads', { active: 1 });
  assert.equal((await lab.ask('stop')).ok, true);
  await idle();
  assert.equal((await lab.ask('node', { path: [], revision: 0 })).code, 'LAB_STALE');
  near((await lab.ask('node', { path: [], revision: 1 })).result.exploit.value, VALUE, 'it still answers');
  assert.deepEqual(lab.events.filter(({ event }) => event !== 'progress').map(({ event }) => event), ['done'], 'told once');
  assert.equal(iterated, 0);
});

test('with some decisions locked the rest is solved around them', async () => {
  // Queens that always bluff: kings call every time, where the game without the lock has them call half the time.
  const locks = [lock(POLARIZED, [0], second(1))];
  const { lab, reply, done } = await solved(POLARIZED, { locks, target: 400 });
  assert.deepEqual(reply.result.locked, { nodes: 1, hash: lockDigest(locks) });
  assert.deepEqual(done.status.locks, { count: 1, players: [0, 1] });
  assert.equal('exploit' in done.status, false);
  assert.ok(done.status.iteration === 400 && done.status.converged, String(done.status.exploitabilityShare));
  const facing = (await lab.ask('node', { path: [0, 1] })).result;
  assert.ok(facing.node.classes[0].freq[1] > 0.98, `kings call ${facing.node.classes[0].freq[1]}`);
  assert.deepEqual([facing.locked, 'exploit' in facing], [{ nodes: 1, hash: lockDigest(locks) }, false]);
  const locked = (await lab.ask('node', { path: [0] })).result.node;
  assert.deepEqual([locked.locked, ...locked.classes.map(({ freq }) => freq)], [true, [0, 1], [0, 1]]);
  // A strategy that was set is not graded.
  assert.equal((await lab.ask('grade', { path: [0], side: 1, hand: ['Qh', 'Qd'], action: 0 })).code, 'LAB_SPEC_INVALID');
  // It goes on as any solve does, with the same locks.
  assert.equal((await lab.ask('more', { target: 410, deadlineMs: 1e9 })).result.status.running, true);
  assert.equal((await lab.settled()).status.iteration, 410);
  assert.deepEqual((await lab.ask('node', { path: [] })).result.locked, facing.locked);
});

test('the trainer asks only for decisions that are not locked', async () => {
  // Which decisions 40 deals ask about, and how many deals found none. The seeds are spread over 32 bits, as the
  // service's are: the first draw of a small seed is near 0, and would always pick the first side.
  const asked = async (lab, body) => {
    const seen = new Set();
    let none = 0;
    for (let k = 1; k <= 40; k += 1) {
      const { ok, code, result } = await lab.ask('deal', { seed: Math.imul(k, 0x9e3779b9) >>> 0, ...body });
      if (ok) seen.add(JSON.stringify(result.question.path)); else { assert.equal(code, 'LAB_NO_QUESTION'); none += 1; }
    }
    return { seen: [...seen].sort(), none };
  };
  const exact = (await solved(POLARIZED, { locks: bettor(BLUFF) })).lab;
  assert.deepEqual(await asked(exact, {}), { seen: ['[0,1]', '[]'], none: 0 }, 'the hero only, and every time');
  assert.deepEqual(await asked(exact, { side: 1 }), { seen: [], none: 40 });
  const [checked, called] = bettor(BLUFF);
  const partial = (await solved(POLARIZED, { locks: [checked] })).lab;
  const { seen } = await asked(partial, {});
  assert.ok(seen.includes('[]') && !seen.includes('[0]'), String(seen));
  // One player locked everywhere and the other at one decision: what is left is asked for every time.
  const one = (await solved(POLARIZED, { locks: [checked, called, lock(POLARIZED, [0, 1], second(0.5))] })).lab;
  assert.deepEqual(await asked(one, {}), { seen: ['[]'], none: 0 });
});

test('a locked hand that its own strategy never brings to a node is not said to play there', async () => {
  // Half of the kings always bet, so they are never the ones that face a bet after a check: what their row says there
  // was never meant.
  const never = (i) => i % 2 === 0;
  const locks = [lock(POLARIZED, [], second((ace, i) => Number(never(i)))), lock(POLARIZED, [0, 1], second(0.25))];
  const { lab } = await solved(POLARIZED, { locks });
  const { node, exploit } = (await lab.ask('node', { path: [0, 1], detail: 'KK' })).result;
  assert.equal(exploit.hero, 1);
  const count = locks[0].strategy[0].length;
  assert.deepEqual(node.detail.map(({ reached, freq }) => (reached ? freq : null)), Array.from({ length: count }, (_, i) => (never(i) ? null : [0.75, 0.25])));
  // A hand its strategy brings there however seldom plays there: one in 100,000 is a reach of 0 to four places.
  const seldom = [lock(POLARIZED, [], second((ace, i) => (never(i) ? 1 - 1e-5 : 0))), locks[1]];
  const rare = (await (await solved(POLARIZED, { locks: seldom })).lab.ask('node', { path: [0, 1], detail: 'KK' })).result.node;
  assert.deepEqual(rare.detail.map(({ reached, reach, freq }) => [reached, reach, freq]), Array.from({ length: count }, (_, i) => [true, never(i) ? 0 : 1, [0.75, 0.25]]));
  // And of the player in position, whose hand is counted by its own reach, not by the other's: queens bet behind a
  // check but the first of them, QhQs, which checks behind, and call the check-shove that kings answer with; every lead
  // is folded to. IP decides at [0] after a check (check, bet, all-in), [0, 1, 2] facing the shove (fold, call), [1]
  // and [2] facing a lead.
  const QUEENS = normalizeSpec(spotOf({ street: 'river', board: ['2c', '7d', '9h', '3s', '4c'], pot: 10, stack: 15,
    ranges: [{ KK: 1 }, { QQ: 1 }], tree: { bet: [0.5], raise: [0.5], maxRaises: 1 } }));
  const only = (action) => (a) => Number(a === action);
  const queens = [lock(QUEENS, [0], (a, i) => Number(a === (i === 0 ? 0 : 1))), lock(QUEENS, [0, 1, 2], only(1)), lock(QUEENS, [1], only(0)), lock(QUEENS, [2], only(0))];
  const shoved = (await (await solved(QUEENS, { locks: queens })).lab.ask('node', { path: [0, 1, 2], detail: 'QQ' })).result;
  assert.equal(shoved.exploit.hero, 0);
  assert.deepEqual(shoved.node.detail.map(({ cards, reached, freq }) => [cards.join(''), reached ? freq : null]),
    [['QhQs', null], ...['QdQs', 'QcQs', 'QdQh', 'QcQh', 'QcQd'].map((cards) => [cards, [0, 1]])]);
  // An action the locked player never takes has no value there: what follows it was never answered.
  const checks = (await solved(POLARIZED, { locks: [lock(POLARIZED, [0], second(0)), lock(POLARIZED, [1], second((ace) => Number(ace)))] })).lab;
  const bot = (await checks.ask('node', { path: [0] })).result.node;
  assert.deepEqual([bot.actions.map(({ supported }) => supported), bot.classes.every(({ ev }) => ev[0] !== null && ev[1] === null)], [[true, false], true]);
});

test('locks that say anything else than one strategy per decision are refused, and the next start is taken', async () => {
  const good = lock(POLARIZED, [0], second(0.5));
  const altered = (edit) => { const copy = structuredClone(good); edit(copy); return [copy]; };
  const sparse = structuredClone(good);
  delete sparse.strategy[0][3];
  const cases = {
    'no lock': [],
    'null': null,
    'an object': {},
    'nothing under the name': undefined,
    'text': 'x',
    'a path to the end of the hand': altered((l) => { l.path = [0, 0]; }),
    'a path that is none': altered((l) => { l.path = [7]; }),
    'a path past the end': altered((l) => { l.path = [0, 0, 0]; }),
    'no path': altered((l) => { l.path = null; }),
    'a row that sums to less': altered((l) => { l.strategy[0][0] -= 1e-9; }),
    'a row that sums to more': altered((l) => { l.strategy[0][0] += 1e-9; }),
    'a row short by more than a rounding': altered((l) => { l.strategy[0][0] -= 5e-11; }),
    'a number above 1 in a row the rounding of a sum lets through': altered((l) => { l.strategy[0][0] = 1 + 5e-13; l.strategy[1][0] = 0; }),
    'a negative number': altered((l) => { l.strategy[0][0] = -0.5; l.strategy[1][0] = 1.5; }),
    'a number below 0 in a row the rounding of a sum lets through': altered((l) => { l.strategy[0][0] = -5e-13; l.strategy[1][0] = 1; }),
    'a number that is none': altered((l) => { l.strategy[0][0] = NaN; }),
    'a missing number': altered((l) => { l.strategy[0][0] = null; }),
    'a hole': [sparse],
    'text for a number': altered((l) => { l.strategy[0][0] = '0.5'; }),
    'one action too few': altered((l) => { l.strategy.pop(); }),
    'one action too many': altered((l) => { l.strategy.push(l.strategy[0].map(() => 0)); }),
    'no strategy': altered((l) => { l.strategy = null; }),
    'one hand too many': altered((l) => { for (const row of l.strategy) row.push(0.5); }),
    'a row that is none': altered((l) => { l.strategy[1] = null; }),
    'another field': altered((l) => { l.note = 'x'; }),
    'the same decision twice': [good, structuredClone(good)],
  };
  const lab = drive();
  const refused = async (label, fields, code = 'LAB_SPEC_INVALID') => {
    const reply = await lab.ask('start', { ...START, spec: POLARIZED, target: 2, ...fields });
    assert.deepEqual([reply.ok, reply.code, reply.result], [false, code, undefined], label);
  };
  for (const [label, locks] of Object.entries(cases)) await refused(label, { locks });
  // The turn spot: a card in two spellings is one decision, and a deal is none.
  assert.equal(nodeOf(prepareSpot(TURN), [0, 0]).type, 'chance');
  const river = even(TURN, [0, 0, 'Ah']);
  await refused('the same card in another spelling', { spec: TURN, locks: [river, { ...river, path: [0, 0, 'aH'] }] });
  await refused('a deal', { spec: TURN, locks: [{ path: [0, 0], strategy: [[1]] }] });
  // A start with locks is a closed list of fields; one with none is read as it always was.
  await refused('a field of its own', { locks: [good], lock: [] });
  await refused('two kinds of locks', { locks: [good], exploit: { config: 'lag', position: 1 } });
  // Ranges that block each other almost everywhere: the sums of a traversal would lose what is left.
  const blocked = normalizeSpec({ ...POLARIZED, ranges: [{ AA: 1, KK: 0.0001 }, { AA: 1 }], board: ['2c', '7d', 'Ah', 'Ad', '4c'] });
  await refused('ranges that block each other', { spec: blocked, locks: [even(blocked, [])] });
  const taken = await lab.ask('start', { ...START, spec: POLARIZED, target: 2, locks: [good] });
  assert.equal(taken.ok, true, taken.code);
  assert.equal((await lab.settled()).status.iteration, 2);
});

test('no more locks than a message may carry', async () => {
  const paths = (spec) => {
    const out = [];
    (function visit(node, path) {
      if (node.type === 'decision') { out.push(path); node.children.forEach((child, a) => visit(child, [...path, a])); }
      else if (node.type === 'chance') node.children.forEach((child, k) => visit(child, [...path, cardStr(node.cards[k])]));
    })(prepareSpot(spec).tree.root, []);
    return out;
  };
  const all = paths(TURN).map((path) => even(TURN, path));
  assert.ok(all.length > LOCK_LIMITS.nodes);
  const lab = drive();
  const start = (spec, locks) => lab.ask('start', { ...START, spec, target: 1, locks });
  assert.equal((await start(TURN, all.slice(0, LOCK_LIMITS.nodes + 1))).code, 'LAB_SPEC_INVALID', 'one decision too many');
  // Few decisions of wide ranges: their numbers are counted, not the decisions only.
  const wide = normalizeSpec(presetSpec('turn', 'standard'));
  const many = [];
  let cells = 0;
  for (const path of paths(wide)) {
    if (cells > LOCK_LIMITS.cells) break;
    const next = even(wide, path);
    cells += next.strategy.length * next.strategy[0].length;
    many.push(next);
  }
  assert.ok(cells > LOCK_LIMITS.cells && many.length <= LOCK_LIMITS.nodes, `${cells} numbers in ${many.length} locks`);
  assert.equal((await start(wide, many)).code, 'LAB_SPEC_INVALID', 'too many numbers');
  assert.equal((await start(TURN, all.slice(0, LOCK_LIMITS.nodes))).ok, true, 'as many as there may be');
  await lab.settled();
  // The limits are the design's, not only whatever the module says.
  assert.deepEqual({ ...LOCK_LIMITS }, { nodes: 64, cells: 65_536, blocking: 100, pairs: 1e-9, rowSum: 1e-12 });
  // Exactly as many numbers as there may be: 29 decisions of the light turn, of 2, 3 and 4 actions, add up to them.
  const light = normalizeSpec(presetSpec('turn', 'light'));
  const prepared = prepareSpot(light);
  const wanted = new Map([[1216, 1], [1824, 1], [2168, 12], [2432, 15]]);
  const edge = [];
  for (const path of paths(light)) {
    const { actions, player } = nodeOf(prepared, path);
    const size = actions.length * prepared.hands[player].c1.length;
    if (wanted.get(size) > 0) { wanted.set(size, wanted.get(size) - 1); edge.push(even(light, path)); }
  }
  assert.equal(edge.reduce((sum, { strategy }) => sum + strategy.length * strategy[0].length, 0), LOCK_LIMITS.cells);
  const other = drive();
  assert.equal((await other.ask('start', { ...START, spec: light, target: 1, locks: edge })).ok, true, 'as many numbers as there may be');
  await other.settled();
});

test('the memory the locks take is admitted to the byte, with a best response and without', async () => {
  const kernelSpot = prepareKernelSpot(POLARIZED);
  const lockBytes = (locks, spec = POLARIZED) => 4 * prepareSpot(spec).tree.decisions.length + 8 * locks.reduce((sum, { strategy }) => sum + strategy.length * strategy[0].length, 0);
  const exact = bettor(BLUFF);
  const partial = [exact[0]];
  const { total, storage } = estimateKernelBytes(kernelSpot, { threads: 1 });
  const need = { exact: [exact, storage + lockBytes(exact) + CHILD_BYTES], partial: [partial, total + storage + lockBytes(partial) + CHILD_BYTES] };
  for (const [what, [locks, bytes]] of Object.entries(need)) {
    const fakes = fakeWorkers();
    // How many decisions each solver of cfr.js was told of: of none for the answers' view, which makes no storage.
    const made = [];
    const makeSolver = (args) => { made.push(args.tree.decisions.length); return createSolver(args); };
    const lab = drive({ makeSolve: (spec, options) => make(spec, { ...options, createWorker: fakes.createWorker, makeSolver }) });
    const start = (maxBytes) => lab.ask('start', { ...START, spec: POLARIZED, target: 1, locks, maxBytes });
    assert.equal((await start(bytes - 1)).code, 'SOLVER_TOO_LARGE', what);
    assert.equal(fakes.created.length, 0, `${what}: no worker was started`);
    assert.deepEqual(made.filter((count) => count > 0), [], `${what}: no storage was made`);
    assert.equal((await start(bytes)).ok, true, what);
    await lab.settled();
    assert.equal(fakes.created.length, what === 'exact' ? 0 : 1, `${what}: a best response needs no worker`);
    assert.equal(made.filter((count) => count > 0).length, what === 'exact' ? 1 : 0, `${what}: the storage of a best response, made once admitted`);
  }
  // Where the locks are what is too much for the workers that were asked for, there is one fewer. The river spot has
  // no street to split at, so this is the turn's, with OOP's first decision locked.
  const turnSpot = prepareKernelSpot(TURN);
  const first = [even(TURN, [])];
  const [one, two] = [1, 2].map((threads) => estimateKernelBytes(turnSpot, { threads }));
  assert.ok(one.total < two.total, 'two workers take more than one');
  const enough = two.total + two.storage + lockBytes(first, TURN) + CHILD_BYTES;
  for (const [maxBytes, workers] of [[enough, 2], [enough - 1, 1]]) {
    const fakes = fakeWorkers();
    const lab = drive({ makeSolve: (spec, options) => make(spec, { ...options, createWorker: fakes.createWorker }) });
    assert.equal((await lab.ask('start', { ...START, spec: TURN, target: 1, locks: first, workers: 2, active: 2, maxBytes })).ok, true);
    await lab.settled();
    assert.equal(fakes.created.length, workers, `${maxBytes} bytes`);
  }
});

test('the solution itself does not grade a locked decision, with a best response and without', async () => {
  for (const locks of [bettor(BLUFF), [bettor(BLUFF)[0]]]) {
    const { solution } = await make(POLARIZED, { locks });
    assert.throws(() => solution.grade([0], { side: 1, hand: ['Qh', 'Qd'], action: 0 }), { code: 'SOLVER_PATH_INVALID' }, `${locks.length} locks`);
  }
});

test('the value of a best response is exact to the accuracy the design states, in every content answer', async () => {
  // b = 0.77 is no binary fraction, and the value -(1 - b) P / 2 = -1.15 is none either.
  const bluff = 0.77;
  const { lab } = await solved(POLARIZED, { locks: bettor(bluff) });
  const wanted = -(1 - bluff) * POT / 2;
  const replies = { node: await lab.ask('node', { path: [] }), grade: await lab.ask('grade', { path: [0, 1], side: 0, hand: ['Kh', 'Kd'], action: 0 }),
    deal: await lab.ask('deal', { seed: 5 }) };
  for (const [type, { ok, code, result }] of Object.entries(replies)) {
    assert.equal(ok, true, `${type}: ${code}`);
    assert.ok(Math.abs(result.exploit.value - wanted) <= 5e-11 * (POT / 2 + POT), `${type}: ${result.exploit.value}, not ${wanted}`);
  }
});

test('the digest is SHA-256 of the paths and rows as JSON, in the order of the list', () => {
  const locks = [{ path: [0, 'Ah'], strategy: [[0.25, 1], [0.75, 0]] }, { path: [], strategy: [[1, 1]] }];
  assert.equal(lockDigest(locks), createHash('sha256').update('[[[0,"Ah"],[[0.25,1],[0.75,0]]],[[],[[1,1]]]]').digest('hex'));
});

test('what the start says of the locks is read from the solve, not from the message', async () => {
  // A child that did not do what it was asked (here: it locked another strategy, or none) says so by its digest.
  const locks = bettor(BLUFF);
  const other = bettor(0.5);
  assert.notEqual(lockDigest(other), lockDigest(locks));
  assert.notEqual(lockDigest([...locks].reverse()), lockDigest(locks), 'in the order they were sent');
  const swapped = (await solved(POLARIZED, { locks }, { makeSolve: (spec, options) => make(spec, { ...options, locks: other }) })).reply;
  assert.deepEqual(swapped.result.locked, { nodes: 2, hash: lockDigest(other) });
  const dropped = (await solved(POLARIZED, { locks, target: 2 }, { makeSolve: (spec, { locks: ignored, ...options }) => make(spec, options) })).reply;
  assert.equal('locked' in dropped.result, false);
});

test('a solve that failed gives none of its locked answers any more, cached or not', async () => {
  let broken = false;
  const lab = drive({ makeSolve: async (spec, options) => {
    const solve = await make(spec, options);
    const { kernel } = solve;
    return { ...solve, kernel: { get iteration() { return kernel.iteration; }, setActive: (n) => kernel.setActive(n), close: () => kernel.close(), copyStorage: () => kernel.copyStorage(),
      exploitability: () => kernel.exploitability(), iterate: () => (broken ? Promise.reject(new Error('injected')) : kernel.iterate()) } };
  } });
  await lab.ask('start', { ...START, spec: POLARIZED, target: 5, locks: [bettor(1)[0]] });
  assert.equal((await lab.settled()).event, 'done');
  const requests = [['node', { path: [0] }], ['grade', { path: [0, 1], side: 0, hand: ['Kh', 'Kd'], action: 1 }], ['deal', { seed: 3 }]];
  for (const [type, body] of requests) assert.equal((await lab.ask(type, body)).result?.locked?.nodes, 1, type);
  broken = true;
  assert.equal((await lab.ask('more', { target: 9, deadlineMs: 1e9 })).ok, true);
  assert.equal((await lab.settled()).event, 'failed');
  for (const [type, body] of requests) assert.equal((await lab.ask(type, { ...body, revision: 5 })).code, 'LAB_FAILED', type);
});

test('a locked solve stopped at once says which locks it holds, and answers when it went on', async () => {
  const locks = [bettor(1)[0]];
  const lab = drive();
  const reply = await lab.ask('start', { ...START, spec: POLARIZED, target: 100_000, locks });
  assert.equal((await lab.ask('stop')).ok, true);
  const done = await lab.settled();
  assert.equal(done.status.stopped, 'stopped');
  assert.deepEqual([reply.result.locked, done.status.locks], [{ nodes: 1, hash: lockDigest(locks) }, { count: 1, players: [0, 1] }]);
  if (done.status.iteration === 0) assert.equal((await lab.ask('node', { path: [0] })).code, 'LAB_NOT_READY');
  await lab.ask('more', { target: done.status.iteration + 3, deadlineMs: 1e9 });
  await lab.settled();
  const { locked, node } = (await lab.ask('node', { path: [0] })).result;
  assert.deepEqual([locked, node.locked], [reply.result.locked, true]);
});

test('without locks nothing new is said', async () => {
  const { lab, reply, done } = await solved(POLARIZED, { target: 20 });
  assert.deepEqual(Object.keys(reply.result), ['bytes', 'status']);
  const fields = ['iteration', 'revision', 'target', 'running', 'stopped', 'exploitabilityBb', 'exploitabilityShare', 'measuredAt', 'converged', 'elapsedMs', 'decisions', 'hands'];
  for (const status of [reply.result.status, done.status]) assert.deepEqual(Object.keys(status), fields);
  const node = (await lab.ask('node', { path: [0] })).result;
  assert.deepEqual(Object.keys(node), ['node', 'status']);
  assert.equal('locked' in node.node, false);
  assert.deepEqual(Object.keys((await lab.ask('grade', { path: [0], side: 1, hand: ['Qh', 'Qd'], action: 0 })).result), ['grade', 'status']);
  assert.deepEqual(Object.keys((await lab.ask('deal', { seed: 1 })).result), ['question', 'status']);
});

test('through a real solver child the digest of the locks is the one the sender computes', { timeout: 60_000 }, async (t) => {
  // Numbers a text would shorten: they cross the relay and the child's channel, and are hashed again from the tree.
  const locks = [lock(POLARIZED, [0], (a, i) => { const q = 1 / (3 + i); return a === 1 ? q : 1 - q; }), lock(POLARIZED, [1], second((ace) => Number(ace)))];
  const solver = startLabSolver();
  // Nothing of the solver keeps this process going (it is unreferenced on purpose): the test does, until it is over.
  const holdLoop = setInterval(() => {}, 1000);
  t.after(async () => { await solver.terminate(); clearInterval(holdLoop); });
  const heard = [];
  let wake = () => {};
  solver.on('message', (message) => { heard.push(message); wake(); });
  const until = async (seen) => { while (!heard.some(seen)) await new Promise((resolve) => { wake = resolve; }); return heard.find(seen); };
  solver.postMessage({ ...START, id: 1, type: 'start', spec: POLARIZED, target: 50, locks });
  const started = await until(({ id }) => id === 1);
  assert.equal(started.ok, true, started.code);
  assert.deepEqual(started.result.locked, { nodes: 2, hash: lockDigest(locks) });
  assert.equal((await until(({ event }) => event === 'done')).status.iteration, 1);
  solver.postMessage({ id: 2, type: 'node', path: [0] });
  assert.deepEqual((await until(({ id }) => id === 2)).result.locked, started.result.locked);
});
