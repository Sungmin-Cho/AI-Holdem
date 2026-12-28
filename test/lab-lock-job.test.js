// A fill through the solver lab's job (#487 PR-C design 4.4, tools/lab-solver-job.js): frequencies set by hand at a
// decision of a solve that stands are made a strategy per hand, by strength (the node's equity, in the views' own code), with
// the reaches of the revision asked for; what is refused (another revision, a body of another form, a decision no hand
// reaches) and what the answer says of the locks the basis holds.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { cardInt } from '../shared/poker-eval.js';
import { lockDigest } from '../training/solver/locks.js';
import { normalizeSpec, prepareSpot } from '../training/solver/spot.js';
import { admitLocks, createLabJob, createLabSolve } from '../tools/lab-solver-job.js';
import { fakeWorkers } from './helpers/fake-solver-worker.mjs';
import { spec as spotOf } from './helpers/solver-kernel-fixtures.mjs';

// River, one all-in bet of the pot: OOP holds kings, IP aces or queens. [] OOP first (check, bet), [1] IP facing the bet
// (fold, call), [0] IP after a check (check, bet).
const POLARIZED = normalizeSpec(spotOf({ street: 'river', board: ['2c', '7d', '9h', '3s', '4c'], pot: 10, stack: 10,
  ranges: [{ KK: 1 }, { AA: 1, QQ: 1 }], tree: { bet: [1], raise: [], maxRaises: 0 } }));
const ACE = cardInt('As') >> 2;
const START = { goal: 0, deadlineMs: 1e9, workers: 1, active: 1, maxBytes: 4 * 1024 ** 3 };
const WAIT_MS = 60_000;

const kernels = new Set();
afterEach(async () => { for (const kernel of kernels) { kernels.delete(kernel); await kernel.close(); } });
const make = async (spec, options) => { const solve = await createLabSolve(spec, options); kernels.add(solve.kernel); return solve; };
function drive(makeSolve = make) {
  const replies = new Map();
  const events = [];
  let wakes = [];
  const job = createLabJob({ now: () => 0, makeSolve, post: (message) => {
    if (message.event) events.push(message); else replies.set(message.id, message);
    const waiting = wakes;
    wakes = [];
    for (const wake of waiting) wake();
  } });
  const until = async (seen, what) => {
    let late;
    const limit = new Promise((resolve, reject) => { late = setTimeout(() => reject(new Error(`no ${what} within ${WAIT_MS} ms`)), WAIT_MS); });
    try { for (;;) { const found = seen(); if (found) return found; await Promise.race([new Promise((resolve) => { wakes.push(resolve); }), limit]); } } finally { clearTimeout(late); }
  };
  let next = 0;
  let told = 0;
  return {
    ask(type, body = {}) { next += 1; const id = next; job.handle({ id, type, ...body }); return until(() => replies.get(id), `reply to ${type}`); },
    settled: () => until(() => { while (told < events.length) { told += 1; if (events[told - 1].event !== 'progress') return events[told - 1]; } return null; }, 'end of the run'),
  };
}
async function stood(fields = {}) {
  const lab = drive();
  const reply = await lab.ask('start', { ...START, spec: POLARIZED, target: 60, ...fields });
  assert.equal(reply.ok, true, reply.code);
  const done = await lab.settled();
  return { lab, reply, revision: done.status.revision };
}
const isAce = (card) => card >> 2 === ACE;

test('frequencies set at a decision are filled by strength: the strongest hands take the most aggressive action, then call, then fold', async () => {
  const { lab, revision } = await stood();
  const { c1 } = prepareSpot(POLARIZED).hands[1];
  // IP facing the bet, half of its reach calling: the aces call and the queens fold (each half of IP's reach there).
  const filled = await lab.ask('fill', { path: [1], frequencies: [0.5, 0.5], revision });
  assert.equal(filled.ok, true, filled.code);
  const [fold, call] = filled.result.strategy;
  assert.deepEqual([fold.length, call.length], [c1.length, c1.length]);
  assert.ok(Array.from(c1).every((card, i) => (isAce(card) ? call[i] === 1 : fold[i] === 1)));
  assert.equal(filled.result.status.revision, revision);
  assert.equal(Object.hasOwn(filled.result, 'locked'), false, 'a basis without locks says none');
  // All of it on one action: every hand takes it.
  const all = (await lab.ask('fill', { path: [1], frequencies: [0, 1], revision })).result.strategy;
  assert.ok(all[1].every((x) => x === 1) && all[0].every((x) => x === 0));
  // A quarter: three of the six pairs of aces call (strength, then the hand's order), the rest of the reach folds.
  const quarter = (await lab.ask('fill', { path: [1], frequencies: [0.75, 0.25], revision })).result.strategy;
  assert.ok(Math.abs(quarter[1].reduce((a, b) => a + b, 0) - 3) < 1e-12);
  assert.ok(Array.from(c1).every((card, i) => isAce(card) || quarter[1][i] === 0), 'no queen calls');
});

test('a fill is refused for another revision, a body of another form, and at a decision no hand reaches', async () => {
  const { lab, revision } = await stood();
  const code = async (body) => { const said = await lab.ask('fill', body); return [said.ok, said.code ?? null, said.reason ?? null]; };
  assert.deepEqual((await code({ path: [1], frequencies: [0.5, 0.5], revision: revision + 1 })).slice(0, 2), [false, 'LAB_STALE']);
  // The body is read before anything is computed (the job's own code); what only the tree can say, by the solution.
  for (const [what, body, refused] of [['a field of its own', { path: [1], frequencies: [0.5, 0.5], revision, more: 1 }, 'LAB_SPEC_INVALID'],
    ['no revision', { path: [1], frequencies: [0.5, 0.5] }, 'LAB_SPEC_INVALID'], ['a revision of none', { path: [1], frequencies: [0.5, 0.5], revision: 0 }, 'LAB_SPEC_INVALID'],
    ['a sum short of 1', { path: [1], frequencies: [0.5, 0.4], revision }, 'LAB_SPEC_INVALID'], ['a frequency below 0', { path: [1], frequencies: [1.5, -0.5], revision }, 'LAB_SPEC_INVALID'],
    ['a frequency past 1', { path: [1], frequencies: [1.25, -0.25], revision }, 'LAB_SPEC_INVALID'],
    ['another number of actions', { path: [1], frequencies: [1], revision }, 'SOLVER_SPEC_INVALID'], ['not a decision', { path: [1, 1], frequencies: [0.5, 0.5], revision }, 'SOLVER_PATH_INVALID']]) {
    assert.deepEqual(await code(body), [false, refused, null], what);
  }
  // A solve whose kings never bet (locked to check): nothing reaches IP facing a bet.
  const { c1 } = prepareSpot(POLARIZED).hands[0];
  const checks = [{ path: [], strategy: [Array.from(c1, () => 1), Array.from(c1, () => 0)] }];
  const locked = await stood({ locks: checks });
  assert.deepEqual(await (async () => { const said = await locked.lab.ask('fill', { path: [1], frequencies: [0.5, 0.5], revision: locked.revision }); return [said.ok, said.code, said.reason]; })(),
    [false, 'LAB_SPEC_INVALID', 'lock-unreached']);
  // A fill of a solve with locks says which locks it holds, as its content answers do.
  const there = await locked.lab.ask('fill', { path: [0], frequencies: [0.5, 0.5], revision: locked.revision });
  assert.deepEqual(there.result.locked, { nodes: 1, hash: lockDigest(checks) });
});

test('a flop solve is not filled: its answers come from its workers, and no lock is made of one', async () => {
  const flop = normalizeSpec(spotOf({ street: 'flop', board: ['Ks', '9d', '4c'], pot: 5.5, stack: 2.5,
    ranges: [{ AA: 1, KQs: 0.5, T9s: 1 }, { QQ: 1, JTs: 1, 99: 0.5 }], tree: { bet: [0.5], raise: [], maxRaises: 0 } }));
  const fakes = fakeWorkers();
  const lab = drive(async (given, options) => make(given, { ...options, createWorker: fakes.createWorker }));
  const started = await lab.ask('start', { ...START, workers: 2, active: 2, spec: flop, target: 4 });
  assert.equal(started.ok, true, started.code);
  const done = await lab.settled();
  assert.equal(done.event, 'done');
  const said = await lab.ask('fill', { path: [], frequencies: [0.5, 0.5], revision: done.status.revision });
  assert.deepEqual([said.ok, said.code, said.reason ?? null], [false, 'LAB_SPEC_INVALID', null]);
});

// Every hand of a player on one action: a lock that leaves no choice there.
const always = (count, action, actions = 2) => Array.from({ length: actions }, (_, a) => Array.from({ length: count }, () => (a === action ? 1 : 0)));
async function standing(spec, locks) {
  const lab = drive();
  const reply = await lab.ask('start', { ...START, spec, target: 40, locks });
  assert.equal(reply.ok, true, reply.code);
  const done = await lab.settled();
  return { lab, revision: done.status.revision };
}
const support = (row) => row.flatMap((x, i) => (x > 0 ? [i] : []));

test('the strength is the equity against the opponent reach at the node: of a bet made only with a hand both calls beat, the tie goes by the range', async () => {
  // River 2c 7d 9h 3s 4c. OOP bets QJs and checks 88 (locked); IP holds AKs (hands 0-3) and 22 (4-6, a set). Facing the bet
  // both beat every hand that bets: equity 1 each, so the order is the range's and the strongest of the fill is an AKs.
  // (Against OOP's whole range, 88 included, the set would be stronger: the reach of the node is what the fill reads.)
  const spec = normalizeSpec(spotOf({ street: 'river', board: ['2c', '7d', '9h', '3s', '4c'], pot: 10, stack: 10,
    ranges: [{ QJs: 1, 88: 1 }, { AKs: 1, 22: 1 }], tree: { bet: [1], raise: [], maxRaises: 0 } }));
  const { hands } = prepareSpot(spec);
  const oop = hands[0].c1.length;
  const qj = Array.from({ length: oop }, (_, i) => i < 4);
  const { lab, revision } = await standing(spec, [{ path: [], strategy: [qj.map((x) => (x ? 0 : 1)), qj.map((x) => (x ? 1 : 0))] }]);
  const filled = await lab.ask('fill', { path: [1], frequencies: [0.99, 0.01], revision });
  assert.equal(filled.ok, true, filled.code);
  assert.deepEqual(support(filled.result.strategy[1]), [0], 'the first AKs alone calls');
});

test('the strength is the equity against the opponent reach at the node, IP\'s as OOP\'s: facing a bet only sets of nines make, the tie goes by the range (c3)', async () => {
  // River 2c 7d 9h 3s 4c. OOP holds AKs (hands 0-3) and 22 (4-6, a set) and checks (locked); IP bets its nines (a set) and
  // checks its queens (locked). Facing that bet both lose to every hand that bets: equity 0 each, so the order is the range's
  // and the call of the fill goes to an AKs. (Against IP's whole range, the queens included, the set of twos would be the
  // stronger: astra, round c3. The test above is the same with OOP as the opponent.)
  const spec = normalizeSpec(spotOf({ street: 'river', board: ['2c', '7d', '9h', '3s', '4c'], pot: 10, stack: 10,
    ranges: [{ AKs: 1, 22: 1 }, { QQ: 1, 99: 1 }], tree: { bet: [1], raise: [], maxRaises: 0 } }));
  const { hands } = prepareSpot(spec);
  const [oop, ip] = [hands[0].c1.length, hands[1].c1.length];
  const nine = cardInt('9s') >> 2;
  const nines = Array.from({ length: ip }, (_, j) => hands[1].c1[j] >> 2 === nine);
  assert.deepEqual([oop, nines.filter(Boolean).length, ip], [7, 3, 9]);
  const { lab, revision } = await standing(spec, [{ path: [], strategy: always(oop, 0) }, { path: [0], strategy: [nines.map((x) => (x ? 0 : 1)), nines.map((x) => (x ? 1 : 0))] }]);
  const filled = await lab.ask('fill', { path: [0, 1], frequencies: [0.99, 0.01], revision });
  assert.equal(filled.ok, true, filled.code);
  assert.deepEqual(support(filled.result.strategy[1]), [0], 'the first AKs alone calls');
});

test('the strength at a river decision of a turn solve is the equity on the board with the river dealt', async () => {
  // Turn Ks 9d 4c 2h: OOP holds AA and 65s, IP KJs and K9s; both check the turn (locked). Over the rivers to come the aces are
  // the stronger (they beat KJs but for a king or a jack, where 65s wins with a three only); on the river 3d 65s makes a
  // straight that beats both, and the aces lose to K9s. Betting a sliver there, it is one 65s that bets, not an ace.
  const spec = normalizeSpec(spotOf({ street: 'turn', board: ['Ks', '9d', '4c', '2h'], pot: 10, stack: 10,
    ranges: [{ AA: 1, '65s': 1 }, { KJs: 1, K9s: 1 }], tree: { bet: [1], raise: [], maxRaises: 0 } }));
  const { hands } = prepareSpot(spec);
  const [oop, ip] = [hands[0].c1.length, hands[1].c1.length];
  const ranks = (i) => [hands[0].c1[i] >> 2, hands[0].c2[i] >> 2].sort((a, b) => a - b).join();
  const sixFive = [cardInt('5s') >> 2, cardInt('6s') >> 2].join();
  const { lab, revision } = await standing(spec, [{ path: [], strategy: always(oop, 0) }, { path: [0], strategy: always(ip, 0) }]);
  const filled = await lab.ask('fill', { path: [0, 0, '3d'], frequencies: [0.99, 0.01], revision });
  assert.equal(filled.ok, true, filled.code);
  const bets = support(filled.result.strategy[1]);
  assert.equal(bets.length, 1, 'one hand bets');
  assert.equal(ranks(bets[0]), sixFive, 'the hand that bets is a 65s');
});

test('admitLocks says a solve with locks fits exactly where its start does: the child\'s own share and the locks\' counted', async () => {
  const { hands } = prepareSpot(POLARIZED);
  const [oop, ip] = [hands[0].c1.length, hands[1].c1.length];
  // OOP locked at both its decisions: one exact best response of IP. IP locked after a check: a solve around the lock.
  for (const [label, locks] of [['a best response', [{ path: [], strategy: always(oop, 0) }, { path: [0, 1], strategy: always(oop, 1) }]],
    ['a solve around a lock', [{ path: [0], strategy: always(ip, 1) }]]]) {
    const { fits, bytes } = admitLocks(POLARIZED, locks, { limit: Infinity });
    assert.equal(fits, true, label);
    for (const [maxBytes, taken] of [[bytes, true], [bytes - 1, false]]) {
      assert.equal(admitLocks(POLARIZED, locks, { limit: maxBytes }).fits, taken, `${label}: admitted at ${maxBytes}`);
      const lab = drive();
      const reply = await lab.ask('start', { ...START, maxBytes, spec: POLARIZED, target: 2, locks });
      assert.equal(reply.ok, taken, `${label}: started at ${maxBytes} (${reply.code})`);
      if (taken) await lab.settled();
    }
  }
  // Ranges that block each other almost everywhere are refused as a start refuses them, before any size is counted.
  const blocked = normalizeSpec({ ...POLARIZED, ranges: [{ AA: 1, KK: 0.0001 }, { AA: 1 }], board: ['2c', '7d', 'Ah', 'Ad', '4c'] });
  const count = prepareSpot(blocked).hands[0].c1.length;
  assert.throws(() => admitLocks(blocked, [{ path: [], strategy: always(count, 0) }], { limit: Infinity }), { code: 'LAB_SPEC_INVALID', message: /block each other/ });
});

// The example of the design (v8, 4.4): river 2c 7d 9h 3s 4c, OOP AA and QQ, IP KK and AKs. An AA meets 8 of IP's combos (it holds
// the ace of two of the AKs), a QQ all 10.
const V8 = normalizeSpec(spotOf({ street: 'river', board: ['2c', '7d', '9h', '3s', '4c'], pot: 10, stack: 10,
  ranges: [{ AA: 1, QQ: 1 }, { KK: 1, AKs: 1 }], tree: { bet: [1], raise: [], maxRaises: 0 } }));

test('a hand of a fill is weighed by its reach times the opponent reach it meets: the design\'s 50% is 54 of 108, not the six aces (c1)', async () => {
  const { hands } = prepareSpot(V8);
  const oop = hands[0].c1.length;
  const met = Array.from({ length: oop }, (_, i) => {
    const mine = [hands[0].c1[i], hands[0].c2[i]];
    let sum = 0;
    for (let j = 0; j < hands[1].c1.length; j += 1) if (!mine.includes(hands[1].c1[j]) && !mine.includes(hands[1].c2[j])) sum += hands[1].weight[j];
    return sum;
  });
  assert.deepEqual([...new Set(met)].sort((a, b) => a - b), [8, 10]);
  const lab = drive();
  const reply = await lab.ask('start', { ...START, spec: V8, target: 40 });
  assert.equal(reply.ok, true, reply.code);
  const done = await lab.settled();
  const filled = await lab.ask('fill', { path: [], frequencies: [0.5, 0.5], revision: done.status.revision });
  assert.equal(filled.ok, true, filled.code);
  const bet = filled.result.strategy[1];
  const share = bet.reduce((sum, x, i) => sum + x * met[i], 0) / met.reduce((sum, w) => sum + w, 0);
  assert.ok(Math.abs(share - 0.5) < 1e-12, `the bet takes ${share} of the weight`);
  assert.ok(Array.from({ length: oop }, (_, i) => i).every((i) => hands[0].c1[i] >> 2 !== ACE || bet[i] === 1), 'every ace bets');
  assert.ok(bet.some((x, i) => hands[0].c1[i] >> 2 !== ACE && x > 0), 'and some of the queens');
});

test('a hand that does not reach the decision is valued too: aces that all bet before are the strongest where the queens face a bet (c1)', async () => {
  // OOP bets its aces and checks its queens (locked); IP bets after the check (locked). Facing that bet only the queens are
  // there, but the aces are valued as well (a solve that goes on from the lock may bring them): the strongest, they call.
  const { hands } = prepareSpot(V8);
  const [oop, ip] = [hands[0].c1.length, hands[1].c1.length];
  const aces = Array.from({ length: oop }, (_, i) => hands[0].c1[i] >> 2 === ACE);
  const { lab, revision } = await standing(V8, [{ path: [], strategy: [aces.map((x) => (x ? 0 : 1)), aces.map((x) => (x ? 1 : 0))] }, { path: [0], strategy: always(ip, 1) }]);
  const filled = await lab.ask('fill', { path: [0, 1], frequencies: [0.5, 0.5], revision });
  assert.equal(filled.ok, true, filled.code);
  const [fold, call] = filled.result.strategy;
  assert.ok(aces.every((ace, i) => !ace || (fold[i] === 0 && call[i] === 1)), `the aces call: ${call}`);
});
