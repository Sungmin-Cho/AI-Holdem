// The value the tournament analysis gives a push/fold decision (#545 PR-A; training/solver/analysis-pushfold.js), against a
// count of its own: heads-up, every pair of hand classes is walked through the committed all-in table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { HAND_CLASSES } from '../shared/poker-eval.js';
import { WEAK_ORDERINGS } from '../training/pushfold/allin-format.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { createPushFoldJob, validatePushFoldRequest } from '../training/pushfold/pf-lab-job.js';
import { analyzeProfile, createProfileAnalyzer } from '../training/pushfold/pf-solver.js';
import { pairSource, tripleSource } from '../training/pushfold/pf-source.js';
import { createPushFoldAnalysisJob } from '../training/solver/analysis-pushfold.js';
import { readPushFoldTables } from '../tools/pushfold-tables.js';
import { randomActs, toySource } from './helpers/pushfold-fixtures.mjs';

const { pair } = readPushFoldTables();
const TABLES = { pair };
const REQUEST = { seats: 2, stacksBb: [7.26, 22.74], ante: false, payouts: null };
const solved = (make, request = REQUEST, tables = TABLES) => { const job = make(request, tables); while (job.progress().phase === 'running') job.advance({ budgetMs: 200 }); return job; };
const cls = (name) => HAND_CLASSES.indexOf(name);

test('heads-up margins are what a count over every pair of hands says, for both seats', () => {
  const job = solved(createPushFoldAnalysisJob);
  const lab = solved(createPushFoldJob);
  const act = (key) => { const out = new Float64Array(169); for (const line of lab.grid(key).rows) for (const one of line) out[cls(one.cls)] = one.p; return out; };
  const [push, call] = [act('0:'), act('1:1')];
  const source = pairSource(openAllin2(pair.bytes, pair.sha256));
  const stake = 7.26;
  const margin = (hero, seat) => {
    let weight = 0;
    let sum = 0;
    for (let other = 0; other < 169; other += 1) {
      const w = source.weight(hero, other);
      if (w === 0) continue;
      const [win, tie] = source.outcomes(hero, other);
      const equity = win + tie / 2;
      const showdown = 2 * stake * equity - stake;
      // Small blind: all in against a fold (+1) or a call; a fold loses the half blind. Big blind: only against a shove.
      if (seat === 0) { weight += w; sum += w * (call[other] * showdown + (1 - call[other]) * 1 + 0.5); }
      else { weight += w * push[other]; sum += w * push[other] * (showdown + 1); }
    }
    return sum / weight;
  };
  for (const name of ['AA', 'KTo', '98s', '72o', '22']) {
    for (const [key, seat] of [['0:', 0], ['1:1', 1]]) {
      const expected = margin(cls(name), seat);
      const answer = job.grid({ node: key, cls: cls(name), action: 1 });
      assert.equal(answer.accurate, true);
      assert.equal(answer.refused, null);
      assert.ok(Math.abs(answer.marginBb - expected) < 1e-9, `${name} at ${key}: ${answer.marginBb} is not ${expected}`);
      assert.ok(Math.abs(answer.lossBb - Math.max(0, -expected)) < 1e-9);
      const fold = job.grid({ node: key, cls: cls(name), action: 0 });
      assert.ok(Math.abs(fold.lossBb - Math.max(0, expected)) < 1e-9);
      assert.equal(answer.best, expected > 0 ? 1 : 0);
      assert.equal(fold.best, answer.best);
      assert.ok(Math.abs(answer.frequency + fold.frequency - 1) < 1e-12);
    }
  }
});

test('the wrapped solve is the lab\'s own: same result, same strategies, and it names the model it was solved in', () => {
  const job = solved(createPushFoldAnalysisJob);
  const lab = solved(createPushFoldJob);
  assert.deepEqual(job.result(), lab.result());
  const answer = job.grid({ node: '0:', cls: cls('AA'), action: 1 });
  assert.deepEqual(answer.model, { kind: 'exact-pair', maxIn: 2, tables: { pair: pair.sha256 } });
  assert.equal(answer.iterations, lab.result().iterations);
  assert.equal(answer.maxGainBb, lab.result().maxGain);
  assert.deepEqual(job.result(), lab.result(), 'and after a question');
});

test('a loss of contested money is the same whatever units the prizes are written in', () => {
  const played = (rest) => solved(createPushFoldAnalysisJob, { ...REQUEST, payouts: rest, contested: rest[0] + rest[1] });
  const [one, twice, thrice] = [played([1500, 500]), played([3000, 1000]), played([4500, 1500])];
  let lost = 0;
  for (const [node, name] of [['0:', 'AA'], ['0:', '72o'], ['0:', 'J5o'], ['1:1', 'KTo'], ['1:1', '72o'], ['1:1', 'Q8o']]) for (const action of [0, 1]) {
    const said = [one, twice, thrice].map((job) => job.grid({ node, cls: cls(name), action }));
    for (const other of said.slice(1)) {
      assert.ok(Math.abs(other.lossBb - said[0].lossBb) < 1e-6, `${node} ${name} ${action}: ${other.lossBb} is not ${said[0].lossBb}`);
      assert.deepEqual([other.best, other.compared, other.accurate, other.refused], [said[0].best, said[0].compared, said[0].accurate, said[0].refused]);
    }
    if (said[0].lossBb > 0.05) lost += 1;
  }
  assert.ok(lost >= 3, `${lost} of them lost something`);
});

test('a solve that is not over, or did not reach what the lab claims, gives no value', () => {
  const running = createPushFoldAnalysisJob(REQUEST, TABLES);
  assert.throws(() => running.grid({ node: '0:', cls: 0, action: 1 }), { code: 'PFLAB_NOT_READY' });
  running.advance({ budgetMs: 0 });
  running.stop();
  assert.throws(() => running.grid({ node: '0:', cls: 0, action: 1 }), { code: 'PFLAB_NOT_READY' }, 'a stopped solve is not over');
  // One that ran out its iterations is over, and further from an equilibrium than the lab claims: how far is said, and no more.
  const short = createPushFoldAnalysisJob(REQUEST, TABLES, { make: (...args) => {
    const lab = createPushFoldJob(...args);
    return { ...lab, result: () => { const result = lab.result(); return result.phase === 'done' ? { ...result, claim: false, maxGain: 0.02 } : result; } };
  } });
  while (short.progress().phase === 'running') short.advance({ budgetMs: 200 });
  const { accurate, maxGainBb, iterations, model, ...rest } = short.grid({ node: '0:', cls: 0, action: 1 });
  assert.deepEqual([accurate, maxGainBb, iterations > 0, model.kind, rest], [false, 0.02, true, 'exact-pair', {}]);
  // Nor is there a value where the profile that is looked at is not worth, to the last bit, what the solve says it is.
  const other = solved((request, tables) => createPushFoldAnalysisJob(request, tables, { make: (...args) => {
    const lab = createPushFoldJob(...args);
    return { ...lab, result: () => { const result = lab.result(); return result.phase === 'done' ? { ...result, gains: [result.gains[0], result.gains[1] + 1e-12] } : result; } };
  } }));
  assert.throws(() => other.grid({ node: '0:', cls: 0, action: 1 }), { code: 'LAB_FAILED' });
  const job = solved(createPushFoldAnalysisJob);
  assert.throws(() => job.grid({ node: '9:', cls: 0, action: 1 }), { code: 'LAB_FAILED' });
  assert.throws(() => job.grid({ node: '0:', cls: 169, action: 1 }), { code: 'LAB_FAILED' });
  assert.throws(() => job.grid({ node: '0:', cls: 0, action: 2 }), { code: 'LAB_FAILED' });
});

test('what is hardly ever played has no value, as in a grade of the lab, on both sides of each threshold', () => {
  const spec = { players: 2, sb: 50, bb: 100, ante: 0, stacks: [726, 2274], utility: { kind: 'chip' } };
  const source = pairSource(openAllin2(pair.bytes, pair.sha256));
  // A solve whose answer is that every hand of a seat goes in as often as the next.
  const playing = (push, call) => solved((request, tables) => createPushFoldAnalysisJob(request, tables, { make: (...args) => {
    const lab = createPushFoldJob(...args);
    const often = { '0:': push, '1:1': call };
    const { gains } = analyzeProfile(spec, source, { '0:': new Float64Array(169).fill(push), '1:1': new Float64Array(169).fill(call) });
    return { ...lab, result: () => { const result = lab.result(); return result.phase === 'done' ? { ...result, gains, claim: true } : result; },
      grid: (key) => ({ rows: lab.grid(key).rows.map((line) => line.map((one) => ({ ...one, p: often[key] }))) }) };
  } }));
  const said = (job, node, action) => { const { refused, compared } = job.grid({ node, cls: cls('KTo'), action }); return refused ?? compared; };
  // An all-in the big blind still answers needs half a per cent of the range; below it there is nothing to compare a fold with.
  for (const [push, allIn, fold] of [[0.0049, 'action-not-supported', 1], [0.0051, 2, 2]]) {
    const job = playing(push, 0.5);
    assert.deepEqual([said(job, '0:', 1), said(job, '0:', 0)], [allIn, fold], `${push}`);
  }
  // Nobody decides after a fold or a call: how rare it is does not matter.
  const rare = playing(0.9999, 0.0001);
  assert.deepEqual([said(rare, '0:', 0), said(rare, '1:1', 1), said(rare, '1:1', 0)], [2, 2, 2]);
  // The line to the big blind's decision needs a tenth of a per cent.
  for (const [push, call] of [[0.0009, 'line-not-reached'], [0.0011, 2]]) assert.equal(said(playing(push, 0.5), '1:1', 1), call, `${push}`);
});

// The model of a two- or three-seat game (every dealt tuple of classes) is most of what a solve and an evaluation cost and
// hold, and one answer asks for three evaluations (#591). The solve lends its own. Counted at the table: a model asks it once
// for every tuple it deals.
function counted() {
  const calls = { asked: 0, opened: 0 };
  const watch = (table) => ({ ...table, lookup: (...classes) => { calls.asked += 1; return table.lookup(...classes); } });
  const open = {
    pair: (bytes, sha256) => { calls.opened += 1; return watch(openAllin2(bytes, sha256)); },
    // Three seats: a table of the first three classes only, so that a solve of it is quick; every tuple is still asked for.
    triple: () => watch({ samples: 10_000, lookup: (...classes) => (classes.some((one) => one > 2) ? { possible: false, combos: 0, prob: new Array(13).fill(0) }
      : { possible: true, combos: 1, prob: WEAK_ORDERINGS.map((ranks) => (ranks.every((rank, seat) => rank === dense(classes)[seat]) ? 1 : 0)) }) }),
  };
  return { calls, open };
}
const dense = (classes) => classes.map((mine) => new Set(classes.filter((other) => other < mine)).size);

for (const [seats, tuples, request, tables] of [
  [2, 169 ** 2, REQUEST, TABLES],
  [3, 169 ** 3, { seats: 3, stacksBb: [8, 12.5, 20], ante: true, payouts: [5000, 3000, 2000] }, { pair, triple: { bytes: new Uint8Array(1), sha256: 'stub' } }],
]) {
  test(`an answer about a decision of ${seats} seats is worked out in the solve's own model, and lets go of it`, () => {
    const { calls, open } = counted();
    const asked = structuredClone(request);
    const job = createPushFoldAnalysisJob(asked, tables, { open });
    while (job.progress().phase === 'running') job.advance({ budgetMs: 200 });
    const node = job.result().nodes[0].key;
    calls.asked = 0;
    // The model any answer makes is of the game that was solved, whatever has become of the caller's request meanwhile.
    asked.stacksBb[0] += 3;
    const first = job.grid({ node, cls: 1, action: 1 });
    assert.deepEqual([first.accurate, first.refused], [true, null], 'a decision that is compared, so both changed profiles are evaluated');
    assert.equal(calls.asked, 0, 'no model beside the solve\'s own, for the evaluation of the profile or of the changed ones');
    // Nothing of it is kept for the next question: a decision is asked once, in a thread of its own.
    const again = job.grid({ node, cls: 1, action: 1 });
    assert.equal(calls.asked, tuples, 'one model for all of it');
    assert.deepEqual(again, first);
    job.grid({ node, cls: 1, action: 1 });
    assert.equal(calls.asked, 2 * tuples, 'and that one went with its answer too');
  });
}

// Plain data all through: no function and no instance of a class, by which a model could travel with what is said.
function plain(value, where) {
  if (value === null || ['number', 'string', 'boolean', 'undefined'].includes(typeof value)) return;
  assert.ok(Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype, `${where} is not plain data`);
  for (const [key, inside] of Object.entries(value)) plain(inside, `${where}.${key}`);
}

test('the model of a solve is lent only to who asks for it, and nothing a solve says carries it', () => {
  const page = solved(createPushFoldJob);
  assert.equal('analyzer' in page, false);
  const lending = solved((request, tables) => createPushFoldJob(request, tables, { lendModel: true }));
  const { gains } = lending.analyzer()(randomActs({ players: 2, sb: 50, bb: 100, ante: 0, stacks: [726, 2274], utility: { kind: 'chip' } }, 169, 1));
  assert.equal(gains.length, 2);
  plain(page.result(), 'result');
  plain(page.grid('0:'), 'grid');
  plain(lending.result(), 'result of a solve that lends');
  const analysis = solved(createPushFoldAnalysisJob);
  plain(analysis.grid({ node: '0:', cls: 0, action: 1 }), 'answer');
  plain(analysis.result(), 'result after an answer');
});

// What a solve still holds shows in what the next question asks: of the table, which a new model reads once for every tuple,
// and of the lab's job. Nothing here waits for a collection, which can leave what nothing holds for many rounds.
test('what a solve holds goes with the answer, however the answer ends', () => {
  const question = { node: '0:', cls: 0, action: 1 };
  const tuples = 169 ** 2;
  const watched = (change = () => ({})) => {
    const { calls, open } = counted();
    const lab = { asked: 0 };
    const job = createPushFoldAnalysisJob(REQUEST, TABLES, { open, make: (...args) => {
      const made = createPushFoldJob(...args);
      return Object.fromEntries(Object.entries({ ...made, ...change(made) })
        .map(([name, ask]) => [name, typeof ask !== 'function' ? ask : (...given) => { lab.asked += 1; return ask(...given); }]));
    } });
    return { job, calls, lab };
  };
  const over = (one) => { while (one.job.progress().phase === 'running') one.job.advance({ budgetMs: 200 }); return one; };
  // What one question asks of the table and of the lab's job.
  const asks = ({ job, calls, lab }, ask = () => job.grid(question)) => { calls.asked = 0; lab.asked = 0; ask(); return [calls.asked, lab.asked]; };
  const said = over(watched());
  assert.deepEqual(asks(said), [0, 0], 'the solve\'s own model, and nothing more of the lab\'s job');
  assert.deepEqual(asks(said), [tuples, 0], 'an answer');
  const refused = over(watched());
  assert.throws(() => refused.job.grid({ ...question, node: '9:' }), { code: 'LAB_FAILED' });
  assert.deepEqual(asks(refused), [tuples, 0], 'a question that is refused');
  const unread = over(watched());
  assert.throws(() => unread.job.grid(null), TypeError);
  assert.equal(unread.calls.opened, 1, 'no evaluation is made for a question that cannot be read');
  assert.deepEqual(asks(unread), [tuples, 0], 'a question that cannot be read');
  const differing = over(watched((lab) => ({ result: () => { const result = lab.result(); return result.phase === 'done' ? { ...result, gains: [result.gains[0], result.gains[1] + 1e-12] } : result; } })));
  const unlike = () => assert.throws(() => differing.job.grid(question), { code: 'LAB_FAILED' });
  unlike();
  assert.deepEqual(asks(differing, unlike), [tuples, 0], 'a game that is not the one that was solved');
  const short = over(watched((lab) => ({ result: () => { const result = lab.result(); return result.phase === 'done' ? { ...result, claim: false } : result; } })));
  assert.deepEqual(asks(short, () => assert.equal(short.job.grid(question).accurate, false)), [0, 0], 'a solve that did not reach what the lab claims, as soon as it is over');
  assert.deepEqual([short.job.grid(question).accurate, short.job.result().claim], [false, false]);
  const running = watched();
  running.job.advance({ budgetMs: 0 });
  assert.throws(() => running.job.grid(question), { code: 'PFLAB_NOT_READY' });
  assert.throws(() => running.job.grid(null), TypeError);
  over(running);
  assert.deepEqual(asks(running, () => assert.equal(running.job.grid(question).accurate, true)), [0, 0], 'asked while it runs, it keeps its solve');
  const halted = watched();
  halted.job.advance({ budgetMs: 0 });
  assert.equal(halted.job.stop().phase, 'stopped');
  assert.deepEqual(asks(halted, () => {
    assert.throws(() => halted.job.grid(question), { code: 'PFLAB_NOT_READY' });
    halted.job.advance({ budgetMs: 200 });
    assert.deepEqual([halted.job.progress().phase, halted.job.stop().phase, halted.job.result().phase], ['stopped', 'stopped', 'stopped']);
  }), [0, 0], 'a solve that was stopped, before anything is asked of it');
  // What it says of itself is the caller's own: writing into it changes nothing.
  for (const said of [halted.job.progress(), halted.job.stop(), halted.job.advance({ budgetMs: 0 })]) said.phase = 'running';
  assert.equal(halted.job.progress().phase, 'stopped');
});

// Only on the path that answers, where one collection is enough: after a thrown answer the engine can keep the table for
// some ten collections that nothing asks for.
test('an answered decision leaves nothing that holds the solve\'s model', async () => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc');
  // A model keeps the table it reads: the one the solve opened is held as long as the solve's model is, by whatever.
  let opened = null;
  const open = { pair: (bytes, sha256) => { const table = openAllin2(bytes, sha256); opened ??= new WeakRef(table); return table; } };
  const job = solved((request, tables) => createPushFoldAnalysisJob(request, tables, { open }));
  const held = async () => {
    for (let round = 0; round < 20; round += 1) {
      // What deref() gave stays to the end of its job.
      await new Promise((resolve) => { setImmediate(resolve); });
      gc();
      if (opened.deref() === undefined) return false;
    }
    return true;
  };
  assert.equal(await held(), true, 'a solve that has not been asked holds it');
  assert.equal(job.grid({ node: '0:', cls: 0, action: 1 }).accurate, true);
  assert.equal(await held(), false);
});

test('a request is read once: the solve and every answer are of the same game', () => {
  let reads = 0;
  const shifting = { seats: 2, ante: false, payouts: null, get stacksBb() { reads += 1; return reads === 1 ? [...REQUEST.stacksBb] : [10.26, 22.74]; } };
  const question = { node: '0:', cls: 0, action: 1 };
  const job = solved(createPushFoldAnalysisJob, shifting);
  const steady = solved(createPushFoldAnalysisJob).grid(question);
  assert.deepEqual([job.grid(question), job.grid(question)], [steady, steady]);
});

test('a request is taken, and refused, as the lab takes and refuses it', () => {
  const question = { node: '0:', cls: 0, action: 1 };
  const inherited = solved(createPushFoldAnalysisJob, Object.create(REQUEST));
  assert.deepEqual(inherited.grid(question), solved(createPushFoldAnalysisJob).grid(question));
  assert.throws(() => createPushFoldAnalysisJob({ ...REQUEST, extra: () => 0 }, TABLES), { code: 'PFLAB_INVALID' });
});

test('one model says of every profile what a model of its own would, in any order and after a refused one', () => {
  for (const players of [2, 3]) for (const utility of [{ kind: 'chip' }, { kind: 'icm', prizes: [5000, 3000, 2000].slice(0, players) }]) {
    const spec = { players, sb: 50, bb: 100, ante: 100, stacks: [800, 1500, 2300].slice(0, players), utility };
    const source = toySource(players, 4, { noise: 0.1 });
    const [first, second] = [1, 2].map((seed) => randomActs(spec, 4, seed));
    const alone = [first, second].map((acts) => analyzeProfile(spec, source, acts));
    assert.notDeepEqual(alone[0], alone[1]);
    const analyze = createProfileAnalyzer(spec, source);
    const one = analyze(first);
    assert.deepEqual(one, alone[0]);
    assert.deepEqual(analyze(second), alone[1]);
    // A profile refused half-way through its nodes: what it had said so far is not in the next answer.
    const broken = { ...second, [Object.keys(second).at(-1)]: new Float64Array(4).fill(2) };
    assert.throws(() => analyze(broken), { code: 'PF_SPEC_INVALID' });
    assert.deepEqual(analyze(second), alone[1]);
    assert.deepEqual(analyze(first), alone[0]);
    assert.deepEqual(one, alone[0], 'an answer is the caller\'s own: a later one does not write into it');
  }
});

// A job that is over, with strategies written by hand: one probability for every class at each decision. Its gains are those
// the analysis' own evaluation comes to, as a job's must be.
function written(source, probabilities) {
  const acts = Object.fromEntries(Object.entries(probabilities).map(([key, p]) => [key, new Float64Array(169).fill(p)]));
  return (request) => {
    const game = validatePushFoldRequest(request);
    const { seats, stacks, ante, utility } = game;
    const said = analyzeProfile({ players: seats, sb: 50, bb: 100, ante: ante ? 100 : 0, stacks, utility }, source, acts);
    const result = { phase: 'done', claim: true, request, gains: said.gains, maxGain: Math.max(...said.gains), iterations: 1, model: { maxIn: seats, tables: {} },
      nodes: Object.keys(acts).map((key) => ({ key, seat: Number(key[0]) })) };
    return { game, progress: () => ({ phase: 'done' }), advance: () => {}, stop: () => {}, result: () => structuredClone(result),
      grid: (key) => ({ rows: [HAND_CLASSES.map((name, c) => ({ cls: name, p: acts[key][c] }))] }) };
  };
}
// (Every deal but three of one class possible, and the outcome a fixed ordering: its numbers mean nothing, it runs three seats without the 19 MB table.)
const syntheticTriple = () => ({
  samples: 1_000_000,
  lookup(a, b, c) {
    const prob = new Array(13).fill(0);
    prob[(a + 2 * b + 3 * c) % 13] = 1;
    const possible = !(a === b && b === c);
    return { possible, combos: possible ? 1 : 0, samples: 1_000_000, prob };
  },
});

test('a line that is played exactly once in a thousand times is shown, and one a millionth of itself below it is not', () => {
  const source = pairSource(openAllin2(pair.bytes, pair.sha256));
  // The big blind's decision comes up as often as the small blind goes in: summed in doubles that is just under 0.001.
  for (const [push, refused] of [[0.001, null], [0.001 * (1 - 1e-6), 'line-not-reached']]) {
    const job = createPushFoldAnalysisJob(REQUEST, TABLES, { make: written(source, { '0:': push, '1:1': 0.5 }) });
    assert.equal(job.grid({ node: '1:1', cls: cls('AA'), action: 1 }).refused, refused, `${push}`);
  }
});

test('a fold that is made exactly once in two hundred times has a value, and one a millionth of itself rarer has none', () => {
  const triple = { bytes: new Uint8Array(4), sha256: 'f'.repeat(64) };
  const source = tripleSource(syntheticTriple());
  const others = { '1:0': 0.5, '1:1': 0.5, '2:01': 0.5, '2:10': 0.5, '2:11': 0.5 };
  // Folding is what is left of going in (1 - taken / line): at a push of 0.995 that comes out just under 0.005.
  for (const [push, refused] of [[0.995, null], [1 - 0.005 * (1 - 1e-6), 'action-not-supported']]) {
    const job = createPushFoldAnalysisJob({ seats: 3, stacksBb: [10, 10, 10], ante: false, payouts: null }, { ...TABLES, triple },
      { open: { triple: syntheticTriple }, make: written(source, { '0:': push, ...others }) });
    assert.equal(job.grid({ node: '0:', cls: cls('AA'), action: 0 }).refused, refused, `${push}`);
  }
});
