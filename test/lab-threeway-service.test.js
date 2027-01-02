// The lab service and its HTTP routes for a spot of three players (issue 521): what is made and refused, that everything said
// of one is said inside the gate as a flop's is, on every street, that no number of a solve that failed leaves, what a game
// changes, and what is not made of three players at all.
// The solver is the child's own job in this process, on stand-in workers (test/helpers/lab-flop-worker.mjs); the last test runs the child.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createLabService, LAB_LIMITS } from '../tools/lab-service.js';
import { startDrillServer } from '../tools/drill-server.js';
import { labChart, labGate } from '../tools/drill-cli.js';
import { EXPLOIT_POLICY_IDS } from '../training/solver/exploit.js';
import { HAND_CLASSES } from '../shared/poker-eval.js';
import * as limits from '../training/solver/threeway-limits.js';
import { admitThreeway, THREEWAY_DEADLINES, threewayEstimate, threewayMostEnds, threewayPlan } from '../training/solver/threeway-limits.js';
import { threewayPresetKeys, threewayPresetOptions, threewayPresetSpot } from '../training/solver/threeway-presets.js';
import { threewayModel } from '../training/solver/threeway-utility.js';
import { CONVERGED_SHARE } from '../training/solver/solution.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { flopWorkers, openRun } from './helpers/lab-flop-worker.mjs';
import { GAME, SRP, gameOf, scripted } from './helpers/lab-analysis-game.mjs';
import { TERMS } from './helpers/lab-analysis-service.mjs';
import { threewayRounds } from './helpers/solver-threeway-fixtures.mjs';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const TOKEN = 'lab-threeway-token';
const GIB = 1024 ** 3;
const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
const RIVER = { players: 3, seated: 6, opener: 'CO', caller: 'BTN', street: 'river', flopLine: 'xx', turnLine: 'xx', board: BOARD, tree: 'small', depth: 20 };
const TURN = { players: 3, seated: 6, opener: 'CO', caller: 'BTN', street: 'turn', flopLine: 'xx', board: BOARD.slice(0, 4), tree: 'small', depth: 5 };
const FLOP = { players: 3, seated: 6, opener: 'CO', caller: 'BTN', street: 'flop', board: BOARD.slice(0, 3), tree: 'small', depth: 5 };
const HEADSUP = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: BOARD, tree: 'light' };
// (The big blind has the least behind, by the ante: a side pot, which is played for.)
const ICM = { ...RIVER, ante: 'bb', icm: { stacks: [30, 25, 20, 22, 8, 20], payouts: [5000, 3000, 2000] } };
// A side pot of one big blind whose tree is larger than any that is solved: it is left out.
const CAPPED = { ...FLOP, tree: 'medium', depth: 10, ante: 'bb' };
// The prizes are all but equal: the pot is worth less than a thousandth of a big blind to each.
const FLAT = { ...RIVER, seated: 3, opener: 'BTN', caller: 'SB', icm: { stacks: [20, 20, 20], payouts: [3334, 3333, 3333] } };
// A few hands for each of the three (the big blind acts first, then the cutoff and the button).
const FEW = [{ AA: 1, QJs: 0.3 }, { JTs: 0.2, KQs: 1 }, { 88: 1, A9s: 0.6 }];
const FOUND = ['gains', 'gainShares', 'maxGainShare', 'measuredAt', 'converged'];
const ID = /^threeway-[0-9a-f]{24}$/;
// A practice that is under way: no run that hides a chart, and another session than none, so that a view goes on record again.
const PRACTICE = { sessionId: '22222222-2222-4222-8222-222222222222', mode: 'free', queue: [{}, {}], index: 0, answers: [], pending: null };

const training = (store, name) => path.join(store, '.training', name);
const ledger = (store) => (fs.existsSync(training(store, 'grid-exposure-log.json')) ? JSON.parse(fs.readFileSync(training(store, 'grid-exposure-log.json'), 'utf8')).rows : []);
const session = (store, value) => { fs.mkdirSync(path.join(store, '.training'), { recursive: true }); if (value === null) fs.rmSync(training(store, 'drill-session.json'), { force: true }); else fs.writeFileSync(training(store, 'drill-session.json'), JSON.stringify(value)); };
const locked = (store) => fs.existsSync(training(store, 'drill.lock.d'));
const refusal = async (promise) => { try { await promise; } catch ({ code, reason = null }) { return [code, reason]; } return null; };
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(found, what = 'it happens') { for (let k = 0; k < 4000; k += 1) { const got = await found(); if (got) return got; await sleep(2); } throw new Error(`not in time: ${what}`); }
// (One private directory for the file: test/lab-flop-service.test.js says why.)
const stores = createOwnedTempDir('lab-threeway');
const LOCKED = [409, '{"ok":false,"code":"GRID_LOCKED"}'];

/**
 * A lab on a store of its own behind the study server. `gains(iteration)`: what the solver is said to have measured;
 * `heard(message)`: what the service hears for what its solver said.
 */
async function served(t, { workers = {}, gains = null, heard = (message) => message, ...options } = {}) {
  const store = fs.mkdtempSync(path.join(stores, 'store-'));
  const wrap = (made) => { if (gains) made.kernel.gains = async () => ({ gains: gains(made.kernel.iteration), values: [0, 0, 0] }); return made; };
  const solver = flopWorkers({ wrap, ...workers });
  const createWorker = () => {
    const worker = solver.createWorker();
    const { emit } = worker;
    worker.emit = (name, ...said) => emit.call(worker, name, ...(name === 'message' ? said.map(heard) : said));
    return worker;
  };
  const service = createLabService({ storeDir: store, createWorker, threads: () => 2, playing: () => false, maxThreads: 8, memory: () => 4 * GIB, ...options });
  const handle = await startDrillServer({ storeDir: store, token: TOKEN, labService: service });
  t.after(async () => { await handle.close(); await service.dispose().catch(() => {}); });
  const ask = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/${route}`, { method, headers: { 'x-drill-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return [response.status, await response.text()];
  };
  const json = async (...args) => { const [status, text] = await ask(...args); return { status, ...JSON.parse(text) }; };
  /** A preset spot with a few hands for each of the three. */
  const few = async (input = RIVER, ranges = FEW) => {
    const { spotId } = await json('POST', 'spot', input);
    const edited = await json('POST', 'spot-edit', { spotId, ranges });
    assert.equal(edited.ok, true, JSON.stringify(edited));
    return edited.spotId;
  };
  const over = async (solveId) => until(async () => { const { solve } = await json('GET', `solve?id=${solveId}`); return ['starting', 'running'].includes(solve.state) ? null : solve; }, 'the solve ends');
  const solved = async (spotId, more = {}) => { const { solve, ...rest } = await json('POST', 'solve', { spotId, iterations: 20, ...more }); assert.ok(solve, JSON.stringify(rest)); return over(solve.solveId); };
  return { store, service, made: solver.made, ask, json, few, over, solved };
}
// (The lab's charts are the pinned dataset's cells, not the values they were rounded from.)
const presetOf = (input) => threewayPresetSpot(input, labChart);
const prepared = (input) => threewayPlan(presetOf(input).spec).spot;
// The spot `few` makes, and what its pot is worth to each of the three.
const fewOf = (input) => threewayPlan({ ...presetOf(input).spec, ranges: FEW }).spot;
const worthOf = (input) => { const model = threewayModel(fewOf(input)); return [0, 1, 2].map((p) => model.potValue(p)); };

// ---------------------------------------------------------------- the spot
test('a preset spot of three: its id says that it is one on every street, its three charts are on record, and it comes with what a solve of it takes', async (t) => {
  for (const [input, version, sidePot] of [[RIVER, 1, undefined], [TURN, 1, undefined], [FLOP, 1, undefined], [ICM, 2, 'exact'], [CAPPED, 1, undefined]]) {
    const { store, json } = await served(t);
    const made = await json('POST', 'spot', input);
    assert.equal(made.status, 200, JSON.stringify(made));
    assert.match(made.spotId, ID);
    const expected = presetOf(input);
    assert.deepEqual(made.spec, threewayPlan(expected.spec).spec);
    assert.deepEqual([made.spec.schemaVersion, made.spec.sidePot], [version, sidePot]);
    assert.deepEqual(made.context, JSON.parse(JSON.stringify(expected.context)));
    const { fits, reason, threads, limit, limitMs, mostHands, decisions, ends, hands, cells, bytes, perIterationMs, solveMs, solveBound } = admitThreeway(prepared(input), { threads: 2, limit: 4 * GIB });
    assert.deepEqual(made.estimate, { players: 3, street: input.street, fits, reason, threads, limit, limitMs, mostHands, decisions, ends, hands, cells, bytes, perIterationMs, solveMs, solveBound });
    assert.deepEqual([fits, reason, solveBound, limitMs], [true, null, 'about', THREEWAY_DEADLINES[input.street]]);
    assert.deepEqual(ledger(store).map(({ spotKey }) => spotKey).sort(), [...threewayPresetKeys(input)].sort());
  }
});

test('what cannot be a spot of three, or is one the lab does not solve, is refused with the reason and what it would take', async (t) => {
  const { store, json, ask } = await served(t);
  const refused = async (change, base = RIVER) => { const [status, text] = await ask('POST', 'spot', { ...base, ...change }); return [status, JSON.parse(text)]; };
  const invalid = (reason) => [400, { ok: false, code: 'LAB_SPEC_INVALID', ...(reason ? { reason } : {}) }];
  for (const [change, reason] of [[{ opener: 'BTN', caller: 'CO' }, 'threeway-line'], [{ caller: 'BB' }, 'threeway-line'], [{ flopLine: 'bet33-fold' }, 'threeway-line'], [{ potType: '3bp' }, 'threeway-line'],
    [{ seated: 2, opener: 'SB', caller: 'BB' }, 'threeway-line'], [{ depth: 5, turnLine: 'bet75-call' }, 'depth'], [{ depth: 30 }, null], [{ tree: 'light' }, null], [{ street: 'flop' }, null],
    [{ icm: { stacks: [30, 25, 20], payouts: [5000, 3000, 2000] } }, 'icm-stacks'], [{ icm: { ...ICM.icm, payouts: [10000] } }, 'icm-chip']]) {
    assert.deepEqual(await refused(change), invalid(reason), JSON.stringify(change));
  }
  // A tree larger than any that is solved: no spot is made of it, whatever its ranges. Its ends are said and the most a tree of
  // that name may have, and nothing that comes from the ranges, for no view of those goes on record.
  // (Where there is a side pot and neither tree is solved, both numbers are of trees with one, and it says so: an ante, or two who have more than one
  // big blind above the least.)
  const [even, apart] = [20, 22].map((more) => ({ stacks: [30, 25, 20, more, 8, 30], payouts: [5000, 3000, 2000] }));
  const most = (street, tree, sidePots) => threewayMostEnds({ street, tree, sidePots });
  for (const [change, base, mostEnds, more = {}] of [[{ depth: 20 }, FLOP, most('flop', 'small')], [{ tree: 'large' }, FLOP, 0], [{ tree: 'large', depth: 100 }, TURN, most('turn', 'large')],
    [{ depth: 20, icm: even }, FLOP, most('flop', 'small')], [{ depth: 20, icm: apart }, FLOP, most('flop', 'small', true), { sidePots: 1 }],
    [{ depth: 40, ante: 'bb' }, FLOP, most('flop', 'small', true), { sidePots: 1 }], [{ tree: 'large', ante: 'bb' }, FLOP, 0, { sidePots: 1 }], [{ tree: 'large', depth: 100, ante: 'bb' }, TURN, most('turn', 'large', true), { sidePots: 1 }]]) {
    const { reason, ends } = admitThreeway(prepared({ ...base, ...change }), { threads: 2, limit: 4 * GIB });
    assert.equal(reason, 'threeway-tree');
    assert.deepEqual(await refused(change, base), [413, { ok: false, code: 'LAB_TOO_LARGE', reason, ends, mostEnds, ...more }], JSON.stringify(change));
  }
  assert.deepEqual(ledger(store), [], 'nothing was shown');
  // Without a board it is given one, of as many cards as its street has.
  const { board, ...boardless } = TURN;
  const given = await json('POST', 'spot', boardless);
  assert.deepEqual([given.status, given.spec.board.length, new Set(given.spec.board).size], [200, board.length, 4]);
});

test('a refusal says that its tree has a side pot by a 1 and no other way, nothing else a thrown error carries, and without a side pot what it always said', async (t) => {
  const { service, ask } = await served(t);
  // (Word for word as before there were side pots to play for.)
  assert.deepEqual(await ask('POST', 'spot', { ...FLOP, depth: 20 }), [413, '{"ok":false,"code":"LAB_TOO_LARGE","reason":"threeway-tree","ends":943455,"mostEnds":547143}']);
  assert.deepEqual(await ask('POST', 'spot', { ...FLOP, tree: 'large' }), [413, '{"ok":false,"code":"LAB_TOO_LARGE","reason":"threeway-tree","ends":73062,"mostEnds":0}']);
  const [status, text] = await ask('POST', 'spot', { ...FLOP, tree: 'large', ante: 'bb' });
  assert.equal(status, 413);
  assert.match(text, /^\{"ok":false,"code":"LAB_TOO_LARGE","reason":"threeway-tree","ends":\d+,"mostEnds":0,"sidePots":1\}$/);
  // Of an error with more on it the names of the list go out, as numbers, and no others.
  const thrown = (fields) => { service.spot = async () => { throw Object.assign(new Error('no'), { code: 'LAB_TOO_LARGE', ...fields }); }; return ask('POST', 'spot', RIVER); };
  const carried = { ends: 5, mostEnds: 4, hands: 9, stacks: [1, 2, 3], ranges: 'AA', sidePot: 'exact' };
  assert.deepEqual(await thrown({ reason: 'threeway-tree', ...carried, sidePots: 1 }), [413, '{"ok":false,"code":"LAB_TOO_LARGE","reason":"threeway-tree","ends":5,"mostEnds":4,"sidePots":1}']);
  for (const sidePots of [true, 'yes', [1], { hands: 1 }, undefined]) assert.deepEqual(await thrown({ reason: 'threeway-tree', ...carried, sidePots }), [413, '{"ok":false,"code":"LAB_TOO_LARGE","reason":"threeway-tree","ends":5,"mostEnds":4}'], JSON.stringify(sidePots));
  for (const reason of ['memory', 'shape', 'threeway-game']) assert.doesNotMatch((await thrown({ reason, sidePots: 1 }))[1], /sidePots/, reason);
});

test('the number of players is said by a spot to make, and a request that says one is told of three from the first word: a run that is open is all it hears of', async (t) => {
  const { store, ask, json } = await served(t);
  const form = [400, '{"ok":false,"code":"USAGE"}'];
  // Of the two routes that make a spot; what else has players (a large field) is no spot of three.
  const field = { players: 100, totalChips: 1000, table: { stacks: [10, 10] }, prizes: [1] };
  const free = await ask('POST', 'field-icm', field);
  for (const players of [2, 4, '3', null, [3], { three: 3 }]) assert.deepEqual(await ask('POST', 'spot', { ...RIVER, players }), form, JSON.stringify(players));
  assert.deepEqual(await ask('POST', 'spot-edit', { players: 3, spotId: 'a'.repeat(24), ranges: FEW }), form);
  // Three have a caller and no defender, two the other way round; and three say their tree, by its name, and their depth.
  for (const body of [{ ...RIVER, defender: 'BB' }, { ...RIVER, caller: undefined }, { ...HEADSUP, caller: 'BB' }, { ...RIVER, flopLine: undefined }, { ...RIVER, board: BOARD.slice(0, 3) },
    { ...RIVER, tree: undefined }, { ...RIVER, depth: undefined }, { ...RIVER, seated: undefined }, { ...RIVER, opener: undefined }, { ...RIVER, street: undefined }, { ...RIVER, tree: { bet: [0.5], raise: [], maxRaises: 0 } }]) assert.deepEqual(await ask('POST', 'spot', body), form, JSON.stringify(body));
  session(store, openRun());
  for (const players of [2, 3, 4, '3', null, [3]]) {
    assert.deepEqual(await ask('POST', 'spot', { ...RIVER, players }), LOCKED, JSON.stringify(players));
    assert.deepEqual(await ask('POST', 'spot', { players }), LOCKED, `${JSON.stringify(players)}, nothing else`);
    assert.deepEqual(await ask('POST', 'spot-edit', { players }), LOCKED, `${JSON.stringify(players)}, an edit`);
  }
  assert.deepEqual(await ask('POST', 'field-icm', { ...field, players: 'x' }), form, 'a field\'s players are no spot\'s');
  session(store, null);
  assert.deepEqual(await ask('POST', 'field-icm', field), free);
  assert.equal((await json('POST', 'spot', RIVER)).status, 200);
});

test('a spot of two is made as it was: the same keys, the same form of id, nothing of three', async (t) => {
  const { json } = await served(t);
  const made = await json('POST', 'spot', HEADSUP);
  assert.deepEqual(Object.keys(made), ['status', 'ok', 'spotId', 'spec', 'context']);
  assert.match(made.spotId, /^[0-9a-f]{24}$/);
  assert.equal(Object.hasOwn(made.context, 'players') || Object.hasOwn(made.spec, 'kind'), false);
  const presets = await json('GET', 'presets');
  assert.deepEqual(presets.threeway, { ...JSON.parse(JSON.stringify(threewayPresetOptions())), deadlineMs: { ...THREEWAY_DEADLINES }, takes: JSON.parse(JSON.stringify({ takes: limits.THREEWAY_TAKES })).takes });
  assert.deepEqual(presets.threeway.takes.flop, { small: { all: [5, 10], some: [20] }, medium: { all: [5, 10], some: [20] }, large: { all: [], some: [] } });
  assert.equal(presets.labViews, 1);
});

test('the three ranges are edited together: the spot says whose were, and the big blind\'s is no longer said to be taken for another', async (t) => {
  const { json, ask, service } = await served(t);
  const base = await json('POST', 'spot', RIVER);
  const own = await json('POST', 'spot-ranges', { spotId: base.spotId });
  assert.deepEqual([own.ranges, own.defaults], [base.spec.ranges, base.spec.ranges]);
  assert.equal(own.ranges.length, 3);
  const edit = (ranges, spotId = base.spotId) => json('POST', 'spot-edit', { spotId, ranges });
  const [bb, co, btn] = base.spec.ranges;
  const button = await edit([bb, co, FEW[2]]);
  assert.deepEqual([button.context.edited, button.context.ranges.overcall, button.defaults], [[false, false, true], 'approximated', base.spec.ranges]);
  assert.match(button.spotId, ID);
  assert.equal(button.estimate.hands < base.estimate.hands, true);
  const blind = await edit([FEW[0], co, btn], button.spotId);
  assert.deepEqual([blind.context.edited, Object.hasOwn(blind.context.ranges, 'overcall')], [[true, false, false], false]);
  // Back to the preset's: nothing is edited, and it says of the big blind what it said.
  assert.deepEqual((await edit(base.spec.ranges, blind.spotId)).context, { ...base.context, edited: [false, false, false] });
  // As many ranges as there are players, no fewer and no more, for either kind; the service says so by itself, too.
  const two = await json('POST', 'spot', HEADSUP);
  const refused = async (spotId, ranges) => { const [status, text] = await ask('POST', 'spot-edit', { spotId, ranges }); return [status, JSON.parse(text).code]; };
  for (const [spotId, ranges] of [[base.spotId, [bb, co]], [two.spotId, FEW], [base.spotId, [...FEW, { AA: 1 }]], [two.spotId, [bb]]]) {
    assert.deepEqual(await refused(spotId, ranges), [400, 'USAGE']);
    assert.deepEqual(await refusal(service.editSpot({ spotId, ranges }, () => {})), ['LAB_SPEC_INVALID', null]);
  }
  assert.deepEqual(await refused(base.spotId, [{ AA: 1 }, { AA: 1 }, { AA: 1 }]), [400, 'LAB_RANGE_EMPTY']);
  // More hands than were solved in time with such a tree (every hand that is left on a turn, for each of the three): the spot
  // stands (its ranges can be made narrower), its solve is refused.
  const all = Object.fromEntries(HAND_CLASSES.map((cls) => [cls, 1]));
  const wide = await json('POST', 'spot', { ...TURN, tree: 'medium', depth: 40 });
  const { estimate, spotId } = await edit([0, 1, 2].map(() => all), wide.spotId);
  assert.deepEqual([estimate.fits, estimate.reason, estimate.hands, estimate.hands > estimate.mostHands], [false, 'threeway-time', 3 * (48 * 47) / 2, true]);
  const { hands, mostHands, solveMs, limitMs, solveBound } = estimate;
  assert.deepEqual(await json('POST', 'solve', { spotId }), { status: 413, ok: false, code: 'LAB_TOO_LARGE', reason: 'threeway-time', hands, mostHands, solveMs, limitMs, solveBound });
  assert.equal(solveBound, 'at-least');
  // As many hands as were solved, in more time than there is on one thread: about how long is said, and that it is about that.
  const deep = await json('POST', 'spot', { ...TURN, tree: 'medium', depth: 100 });
  const slow = (await json('POST', 'estimate', { spotId: deep.spotId, threads: 1 })).estimate;
  assert.deepEqual([slow.fits, slow.reason, slow.solveBound, slow.hands <= slow.mostHands, slow.solveMs > slow.limitMs], [false, 'threeway-time', 'about', true, true]);
  assert.deepEqual(await json('POST', 'solve', { spotId: deep.spotId, threads: 1 }), { status: 413, ok: false, code: 'LAB_TOO_LARGE', reason: 'threeway-time',
    hands: slow.hands, mostHands: slow.mostHands, solveMs: slow.solveMs, limitMs: slow.limitMs, solveBound: 'about' });
});

test('an edit asks again whether the side pot is played for: fewer hands can make it so, the ranges of before take it back, and the spot says which it is', async (t) => {
  const { json } = await served(t);
  const all = Object.fromEntries(HAND_CLASSES.map((cls) => [cls, 1]));
  // A turn whose tree with the side pot is solved for fewer hands than the one without it: the button has one big blind less than the two others.
  const input = { ...TURN, opener: 'BTN', caller: 'SB', tree: 'large', depth: 40, flopLine: 'bet75-call', icm: { stacks: [30, 25, 20, 40, 41, 41], payouts: [5000, 3000, 2000] } };
  const { spec } = presetOf(input);
  assert.deepEqual([threewayPlan(spec).spec.sidePot, threewayPlan({ ...spec, ranges: [all, all, all] }).spec.sidePot], ['exact', undefined], 'there is such a turn');
  const base = await json('POST', 'spot', input);
  const edit = async (spotId, ranges) => { const made = await json('POST', 'spot-edit', { spotId, ranges }); assert.equal(made.ok, true, JSON.stringify(made)); return made; };
  const kind = ({ spec }) => [spec.schemaVersion, spec.sidePot];
  const wide = await edit(base.spotId, [all, all, all]);
  const back = await edit(wide.spotId, base.spec.ranges);
  assert.deepEqual([kind(base), kind(wide), kind(back)], [[2, 'exact'], [1, undefined], [2, 'exact']]);
  assert.deepEqual(back.spec, base.spec);
  for (const made of [base, wide]) assert.equal(made.estimate.ends, threewayPlan(made.spec).spot.layout.ends);
  assert.ok(base.estimate.hands <= base.estimate.mostHands && wide.estimate.hands <= wide.estimate.mostHands, 'each is of a size that is solved for its hands');
  assert.ok(wide.estimate.ends < base.estimate.ends);
});

// ---------------------------------------------------------------- the solve
test('a solve of three from start to end: what the solver is told, what is said of it, and a node', async (t) => {
  for (const [input, threads] of [[RIVER, 1], [TURN, 2], [ICM, 1]]) {
    const { store, json, made, few, over } = await served(t);
    const spotId = await few(input);
    const rows = ledger(store).length;
    const { solve: begun } = await json('POST', 'solve', { spotId, iterations: 20 });
    assert.deepEqual(begun, { solveId: begun.solveId, spotId, players: 3, street: input.street, state: 'starting', target: 20 });
    assert.match(begun.solveId, ID);
    const start = made[0].posted[0];
    const estimate = (await json('POST', 'estimate', { spotId })).estimate;
    assert.deepEqual([start.type, start.workers, start.active, start.deadlineMs, start.goal, start.spec.kind], ['start', threads, threads, THREEWAY_DEADLINES[input.street], LAB_LIMITS.goalShare, 'threeway']);
    assert.deepEqual([estimate.threads, start.maxBytes >= estimate.bytes], [threads, true]);
    const done = await over(begun.solveId);
    assert.deepEqual([done.state, done.players, done.iteration, done.revision, done.measuredAt, done.gains.length, done.maxGainShare], ['done', 3, 20, 20, 20, 3, Math.max(...done.gainShares)]);
    // A share is of what the pot is worth to that player: in chips the pot, in prize money three different values.
    const worth = worthOf(input);
    assert.deepEqual([done.gainShares, done.converged], [done.gains.map((gain, p) => gain / worth[p]), done.maxGainShare <= CONVERGED_SHARE]);
    assert.deepEqual(done.icm, input === ICM ? { potValues: worth } : undefined);
    assert.deepEqual([new Set(worth).size, worth[0] === presetOf(input).spec.pot], input === ICM ? [3, false] : [1, true]);
    const { hands, layout } = fewOf(input);
    assert.deepEqual([done.hands, done.decisions, done.approximate], [hands.map((h) => h.c1.length), layout.decisionInstances, { sidePot: false }]);
    assert.equal(start.spec.sidePot, input === ICM ? 'exact' : undefined);
    assert.doesNotMatch(JSON.stringify(done), /exploitab/i);
    // The same session has these charts on record already; another one has not, and a node shows all three.
    const read = () => json('POST', 'node', { solveId: begun.solveId, path: [], revision: 20 });
    const node = await read();
    assert.deepEqual([node.status, node.node.player, node.solve.revision, ledger(store).length], [200, 0, 20, rows]);
    session(store, PRACTICE);
    assert.deepEqual((await read()).node, node.node);
    assert.deepEqual(ledger(store).slice(rows).map(({ spotKey }) => spotKey).sort(), [...threewayPresetKeys(input)].sort());
    assert.deepEqual(fs.readdirSync(path.join(store, '.training')).filter((name) => name.startsWith('lab-trainer')), []);
    // More iterations of the same solve: by its spot, and by its id.
    const more = await json('POST', 'solve', { spotId, iterations: 21 });
    assert.equal(more.solve.solveId, begun.solveId);
    assert.equal((await over(begun.solveId)).iteration, 21);
    await json('POST', 'solve', { spotId, solveId: begun.solveId, iterations: 22 });
    assert.equal((await over(begun.solveId)).iteration, 22);
    assert.equal(made.length, 1);
    // An answer is of a revision that was seen: without one, or of one that is over, there is none.
    assert.deepEqual(await json('POST', 'node', { solveId: begun.solveId, path: [] }), { status: 400, ok: false, code: 'USAGE' });
    assert.equal((await json('POST', 'node', { solveId: begun.solveId, path: [], revision: 20 })).code, 'LAB_STALE');
  }
});

test('during a measurement run everything said of three is the same bytes, on a turn and on a river, for a solve that converged and one that did not', async (t) => {
  for (const input of [RIVER, TURN]) {
    const answered = [];
    for (const [label, gains, iterations] of [['converged', () => [0, 0, 0], 40], ['not converged', () => [1, 1, 1], 40], ['still running', () => [1, 1, 1], 1000]]) {
      const { store, ask, json, few, over, made } = await served(t, { gains });
      const other = (await json('POST', 'spot', HEADSUP)).spotId;
      const spotId = await few(input);
      const { solve: { solveId } } = await json('POST', 'solve', { spotId, iterations });
      if (iterations === 40) assert.deepEqual([(await over(solveId)).converged, (await over(solveId)).iteration], label === 'converged' ? [true, 20] : [false, 40]);
      else await until(async () => (await json('GET', `solve?id=${solveId}`)).solve.state === 'running');
      const [posted, rows] = [made[0].posted.length, ledger(store).length];
      session(store, openRun());
      const node = (more) => ['POST', 'node', { solveId, path: [], ...more }];
      const absent = `threeway-${'e'.repeat(24)}`;
      const asked = [
        ['GET', `solve?id=${solveId}`], ['GET', `solve?id=${absent}`], ['GET', `solve?id=${solveId}0`], ['GET', `gate?x=${solveId}`], ['GET', `presets?x=${solveId}`],
        ['POST', 'solve', { spotId, iterations: 1000 }], ['POST', 'solve', { spotId, iterations: 1 }], ['POST', 'solve', { spotId, solveId, iterations: 1000 }], ['POST', 'solve', { spotId: absent }], ['POST', 'solve', { spotId, threads: 0 }],
        node({ revision: 20 }), node({ revision: 21 }), node({}), node({ path: [9], revision: 20 }), node({ revision: 20, extra: true }), node({ revision: 20, equity: true }), node({ revision: 20, side: 2, hand: ['8h', '8c'] }),
        ['POST', 'deal', { solveId, revision: 20 }], ['POST', 'deal', { solveId }], ['POST', 'grade', { solveId, path: [], side: 0, hand: ['Ah', 'Ad'], action: 0, revision: 20 }], ['POST', 'answer', { questionId: absent, action: 0 }],
        ['POST', 'estimate', { spotId }], ['POST', 'spot-ranges', { spotId }], ['POST', 'spot-edit', { spotId, ranges: FEW }], ['POST', 'spot-edit', { spotId, ranges: [{ AA: 2 }] }], ['POST', 'spot', input], ['POST', 'spot', { ...input, depth: 0 }],
        ['POST', 'solve', { spotId: other, replace: solveId, iterations: 1 }], ['POST', 'pushfold-solve', { seats: 2, stacksBb: [10, 10], ante: false, payouts: null, replace: solveId }],
        ['POST', 'preflop-solve', { seats: 2, stacksBb: [20, 20], anteBbPercent: 0, payouts: null, replace: solveId }], ['POST', 'preflop-solve', { seats: 3, stacksBb: [20, 20, 20], anteBbPercent: 0, payouts: [5000, 3000, 2000], replace: solveId }],
        ['POST', 'hand-spot', { gameId: solveId, handNo: 1, decisionId: 'd1' }], ['POST', 'stop', { solveId }], ['POST', 'stop', { solveId: absent }], ['GET', `solve?id=${solveId}`],
      ];
      // Another solve that this one keeps from starting hears which it is, and of what street: nothing it found.
      const kept = [['POST', 'solve', { spotId: other }], ['POST', 'pushfold-solve', { seats: 2, stacksBb: [10, 10], ante: false, payouts: null }]];
      const said = [];
      for (const [method, route, body] of asked) { const answer = await ask(method, route, body); assert.deepEqual(answer, LOCKED, `${label}: ${route} ${JSON.stringify(body)}`); said.push(answer); }
      for (const [method, route, body] of kept) {
        const [status, text] = await ask(method, route, body);
        assert.deepEqual([status, JSON.parse(text)], [409, { ok: false, code: 'LAB_OCCUPIED', solve: { solveId, spotId, street: input.street } }], `${label}: ${route}`);
        said.push([status, text.replaceAll(solveId, 'SOLVE').replaceAll(spotId, 'SPOT')]);
      }
      assert.equal(ledger(store).length, rows, 'nothing is recorded as shown');
      assert.deepEqual([...new Set(made[0].types().slice(posted))], ['stop'], label);
      assert.deepEqual([made.length, made[0].terminated], [1, false], label);
      answered.push(JSON.stringify(said));
    }
    assert.equal(answered[1], answered[0]);
    assert.equal(answered[2], answered[0]);
  }
});

test('a preflop solve takes the place of a solve of three only when it names it, and is told of it only which it is', async (t) => {
  const { json, few, solved, made } = await served(t, { preflopCacheDir: fs.mkdtempSync(path.join(stores, 'cache-')) });
  const spotId = await few();
  const { solveId } = await solved(spotId);
  const start = { seats: 2, stacksBb: [20, 20], anteBbPercent: 0, payouts: null };
  for (const named of [{}, { replace: `threeway-${'e'.repeat(24)}` }]) {
    assert.deepEqual(await json('POST', 'preflop-solve', { ...start, ...named }), { status: 409, ok: false, code: 'LAB_OCCUPIED', solve: { solveId, spotId, street: 'river' } }, JSON.stringify(named));
  }
  assert.deepEqual([made.length, made[0].terminated], [1, false]);
  const { status, preflop } = await json('POST', 'preflop-solve', { ...start, replace: solveId });
  assert.equal(status, 200);
  assert.match(preflop.solveId, /^preflop-[0-9a-f]{24}$/);
  assert.deepEqual([made.length, made[0].terminated, made[1].types()], [2, true, ['preflopStart']]);
  assert.deepEqual(await json('GET', `solve?id=${solveId}`), { status: 404, ok: false, code: 'LAB_NOT_FOUND' });
  // It is solved there: its child takes the start as the preflop solve it is.
  const state = async () => (await json('GET', `preflop-solve?id=${preflop.solveId}`)).preflop.state;
  assert.equal(await until(async () => { const now = await state(); return ['done', 'failed'].includes(now) ? now : null; }, 'the preflop solve is over'), 'done');
});

test('every word about three is written while the drill lock is held, a refusal too', async (t) => {
  const { store, service, few, solved } = await served(t);
  const said = [];
  const send = () => Object.assign((payload) => { said.push([Object.keys(payload), locked(store)]); }, { refuse: (error) => { said.push([error.code, locked(store)]); } });
  const spotId = await few();
  const { solveId, revision } = await solved(spotId);
  const requests = [() => service.spot(RIVER, send()), () => service.spot({ ...RIVER, caller: 'BB' }, send()), () => service.editSpot({ spotId, ranges: FEW }, send()), () => service.editSpot({ spotId, ranges: FEW.slice(1) }, send()),
    () => service.spotRanges({ spotId }, send()), () => service.estimate({ spotId }, send()), () => service.status(solveId, send()), () => service.solve({ spotId, iterations: 1 }, send()),
    () => service.node({ solveId, path: [], revision }, send()), () => service.node({ solveId, path: [9], revision }, send()), () => service.deal({ solveId, revision }, send()), () => service.stop(solveId, send())];
  for (const [k, request] of requests.entries()) {
    const before = said.length;
    await request().catch(() => {});
    assert.deepEqual([said.length - before, said.at(-1)?.[1]], [1, true], `request ${k}: ${request}`);
  }
});

test('a solve of three that failed, was let go of or was replaced says nothing of what it found, whatever was heard of it last', async (t) => {
  let lost = false;
  const dies = { act: (worker) => { if (lost) worker.emit('exit', 1); return lost; } };
  const { json, few, solved, made, service } = await served(t, { workers: { faults: [dies] } });
  const bare = (solve) => assert.deepEqual([solve.state, FOUND.filter((key) => Object.hasOwn(solve, key))], ['failed', []], JSON.stringify(solve));
  const spotId = await few();
  const done = await solved(spotId);
  assert.equal(done.gains.length, 3);
  // (What a caller in this process does with what it was told is not told to the next.)
  (await service.status(done.solveId, () => {})).gains.fill(99);
  assert.deepEqual((await json('GET', `solve?id=${done.solveId}`)).solve.gains, done.gains);
  // The child is gone without another word: the last it said was that the solve is done, and what it found.
  made[0].emit('exit', 1);
  bare((await json('GET', `solve?id=${done.solveId}`)).solve);
  assert.equal((await json('POST', 'node', { solveId: done.solveId, path: [], revision: 20 })).code, 'LAB_FAILED');
  // A worker is lost as a node is read, after another was: the solve failed, and says no more than that.
  const next = await solved(spotId, { iterations: 21 });
  assert.deepEqual([next.state, next.gains.length, made.length], ['done', 3, 2]);
  assert.equal((await json('POST', 'node', { solveId: next.solveId, path: [], revision: next.revision })).status, 200);
  lost = true;
  assert.equal((await json('POST', 'node', { solveId: next.solveId, path: [0], revision: next.revision })).code, 'LAB_FAILED');
  const { solve: over } = await json('GET', `solve?id=${next.solveId}`);
  bare(over);
  assert.deepEqual([over.stopped, over.iteration], ['failed', next.revision], 'as its solver said it');
});

test('a node that waited for the gate leaves only while its solve stands where it was read: not after it went on, nor when another took its place at the same revision', async (t) => {
  let held = null;
  const gate = async (dir, hooks) => { if (held) await held.wait; return labGate(dir, hooks); };
  for (const change of ['goes on', 'is replaced']) {
    const { service, few, solved, made } = await served(t, { gate });
    const [spotId, other] = [await few(), await few(RIVER, [FEW[0], FEW[1], { 88: 1 }])];
    const { solveId } = await solved(spotId);
    const sent = [];
    const send = Object.assign((payload) => { sent.push(payload); }, { refuse: (error) => { sent.push(error.code); } });
    let open;
    held = { wait: new Promise((resolve) => { open = resolve; }) };
    const waiting = refusal(service.node({ solveId, path: [], revision: 20 }, send));
    await until(() => made[0].said.some((message) => message.result?.node));
    const release = held;
    held = null;
    if (change === 'goes on') await solved(spotId, { iterations: 25 });
    else assert.equal((await solved(other, { replace: solveId })).revision, 20);
    release.wait.then(() => {});
    open();
    const [code] = await waiting;
    assert.equal(code, change === 'goes on' ? 'LAB_STALE' : 'LAB_NOT_FOUND');
    assert.deepEqual(sent, [code]);
  }
});

// ---------------------------------------------------------------- a game, the time, the machine
test('while a game is played no flop of three starts or goes on, by its spot or by its id; one that runs goes on in one thread, and later streets start', async (t) => {
  let game = false;
  const { json, few, over, made } = await served(t, { playing: () => game, limits: { ...LAB_LIMITS, gameEveryMs: 5 } });
  const flop = await few(FLOP);
  const river = await few();
  const refused = { status: 413, ok: false, code: 'LAB_TOO_LARGE', reason: 'threeway-game' };
  game = true;
  assert.deepEqual(await json('POST', 'solve', { spotId: flop }), refused);
  assert.deepEqual((await json('POST', 'estimate', { spotId: flop })).estimate.reason, 'threeway-game');
  assert.equal(made.length, 0);
  // A river starts, in one thread; a flop that would take its place ends nothing.
  const { solve } = await json('POST', 'solve', { spotId: river, iterations: 1 });
  assert.equal((await over(solve.solveId)).state, 'done');
  assert.equal(made[0].posted[0].active, 1);
  assert.equal((await json('POST', 'solve', { spotId: river, solveId: solve.solveId, iterations: 2 })).status, 200, 'and it goes on');
  assert.equal((await over(solve.solveId)).iteration, 2);
  assert.deepEqual(await json('POST', 'solve', { spotId: flop, replace: solve.solveId }), refused);
  assert.equal(made[0].terminated, false);
  game = false;
  const { solve: { solveId } } = await json('POST', 'solve', { spotId: flop, iterations: 1000, replace: solve.solveId });
  await until(async () => (await json('GET', `solve?id=${solveId}`)).solve.state === 'running');
  assert.equal(made[1].posted[0].active, 2);
  game = true;
  await until(() => made[1].posted.some(({ type, active }) => type === 'threads' && active === 1), 'the game is told of');
  const { iteration } = (await json('GET', `solve?id=${solveId}`)).solve;
  await until(async () => (await json('GET', `solve?id=${solveId}`)).solve.iteration > iteration, 'it goes on');
  await json('POST', 'stop', { solveId });
  const stopped = await over(solveId);
  const posted = made[1].types().filter((type) => type === 'more').length;
  for (const more of [{}, { solveId }]) assert.deepEqual(await json('POST', 'solve', { spotId: flop, iterations: 1000, ...more }), refused, JSON.stringify(more));
  assert.equal(made[1].types().filter((type) => type === 'more').length, posted);
  assert.deepEqual((await json('GET', `solve?id=${solveId}`)).solve.iteration, stopped.iteration, 'it stands as it was');
  assert.equal((await json('POST', 'node', { solveId, path: [], revision: stopped.revision })).status, 200, 'and is read');
  game = false;
  assert.equal((await json('POST', 'solve', { spotId: flop, solveId, iterations: stopped.iteration + 1 })).status, 200);
});

test('whether a flop of three may start is asked again as it starts: a game that began since it was first asked keeps it from starting', async (t) => {
  let looks = null;
  const { json, few, made } = await served(t, { playing: () => { if (looks === null) return false; looks += 1; return looks > 1; } });
  const spotId = await few(FLOP);
  looks = 0;
  assert.deepEqual(await json('POST', 'solve', { spotId }), { status: 413, ok: false, code: 'LAB_TOO_LARGE', reason: 'threeway-game' });
  assert.deepEqual([looks, made.length], [2, 0]);
});

test('a solve of three that would not fit in memory ends nothing and starts nothing', async (t) => {
  let bytes = 4 * GIB;
  const { json, few, solved, made } = await served(t, { memory: () => bytes });
  const [spotId, turn] = [await few(), await few(TURN)];
  const { solveId } = await solved(spotId);
  bytes = 1024;
  const { estimate } = await json('POST', 'estimate', { spotId: turn });
  assert.deepEqual([estimate.fits, estimate.reason, estimate.threads, estimate.limit], [false, 'memory', 1, 1024]);
  assert.deepEqual(await json('POST', 'solve', { spotId: turn, replace: solveId }), { status: 413, ok: false, code: 'LAB_TOO_LARGE', reason: 'memory', needed: estimate.bytes, limit: 1024 });
  assert.deepEqual([made.length, made[0].terminated, (await json('GET', `solve?id=${solveId}`)).solve.state], [1, false, 'done']);
});

// ---------------------------------------------------------------- what is not made of three
test('no question is dealt, graded or recorded of three, no other view is made, and the solver is not asked', async (t) => {
  const { store, json, few, solved, made } = await served(t);
  const solvedSpot = await few();
  const { solveId, revision } = await solved(solvedSpot);
  const posted = made[0].posted.length;
  const refused = (reason) => ({ status: 400, ok: false, code: 'LAB_SPEC_INVALID', reason });
  assert.deepEqual(await json('POST', 'deal', { solveId, revision }), refused('threeway-trainer'));
  assert.deepEqual(await json('POST', 'deal', { solveId, revision, apart: true }), refused('threeway-trainer'));
  assert.deepEqual(await json('POST', 'deal', { solveId }), refused('threeway-trainer'), 'whatever else is missing');
  assert.deepEqual(await json('POST', 'grade', { solveId, path: [], side: 0, hand: ['Ah', 'Ad'], action: 0, revision }), refused('threeway-trainer'));
  assert.deepEqual(await json('POST', 'node', { solveId, path: [], revision, extra: true }), refused('threeway-views'));
  assert.deepEqual(await json('POST', 'node', { solveId, path: [], revision, equity: true }), refused('threeway-views'));
  assert.equal((await json('POST', 'answer', { questionId: solveId, action: 0 })).code, 'LAB_QUESTION_GONE');
  // Of a solve that is not there, that is what is said.
  const absent = `threeway-${'e'.repeat(24)}`;
  assert.deepEqual([(await json('POST', 'deal', { solveId: absent, revision })).code, (await json('POST', 'node', { solveId: absent, path: [], revision, extra: true })).code], ['LAB_NOT_FOUND', 'LAB_NOT_FOUND']);
  assert.equal(made[0].posted.length, posted);
  assert.deepEqual(fs.readdirSync(path.join(store, '.training')).filter((name) => name.startsWith('lab-trainer')), []);
  // Nor is it solved against a bot, a turn or river that two players could be asked of.
  const spotId = await few(TURN);
  assert.deepEqual(await json('POST', 'solve', { spotId, replace: solveId, exploit: { policyId: EXPLOIT_POLICY_IDS[0], side: 0 } }), refused('exploit-spot'));
  // Nor with decisions locked by hand (#487 PR-C), in whatever part that is asked for, of the spot that is solved or of another.
  const lock = { path: [], frequencies: [1, 0] };
  for (const body of [{ locks: [lock], basis: { revision } }, { locks: [{ ...lock, frequencies: null }] }, { basis: { revision } }]) {
    assert.deepEqual(await json('POST', 'solve', { spotId, replace: solveId, ...body }), refused('lock-spot'), JSON.stringify(body));
    assert.deepEqual(await json('POST', 'solve', { spotId: solvedSpot, replace: solveId, ...body }), refused('lock-spot'), JSON.stringify(body));
  }
  // And a spot of two takes no lock from a solve of three.
  const { spotId: two } = await json('POST', 'spot', { seated: 6, potType: 'srp', opener: 'CO', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Qs', '8d', '3c', '7h', '2s'], tree: 'light' });
  const { status, code, reason } = await json('POST', 'solve', { spotId: two, replace: solveId, locks: [lock], basis: { revision } });
  assert.deepEqual([status, code, reason], [409, 'LAB_STALE', 'lock-basis']);
  assert.deepEqual([made.length, made[0].terminated, made[0].posted.length], [1, false, posted]);
  // The third player is asked about as the two others are; of two players there is no third.
  const asked = [];
  for (const [side, hand] of [['Ah', 'Ad'], ['Kh', 'Qh'], ['8h', '8c']].entries()) {
    const { status, node } = await json('POST', 'node', { solveId, path: Array(side).fill(0), side, hand, revision });
    asked.push([status, node?.player, node?.hand?.cards?.length]);
  }
  assert.deepEqual(asked, [[200, 0, 2], [200, 1, 2], [200, 2, 2]]);
  // A class of the player who acts is told hand by hand when it is asked for, and not otherwise.
  const classed = await json('POST', 'node', { solveId, path: [], detail: 'AA', revision });
  assert.deepEqual([classed.status, classed.node.detail.length, classed.node.detail.every(({ cards }) => cards.every((card) => card[0] === 'A'))], [200, 6, true]);
  assert.equal(Object.hasOwn((await json('POST', 'node', { solveId, path: [], revision })).node, 'detail'), false);
  assert.deepEqual(await json('POST', 'node', { solveId: 'a'.repeat(24), path: [], side: 2, hand: ['8h', '8c'], revision }), { status: 400, ok: false, code: 'USAGE' });
});

test('nothing of three players reads a game that was played', async (t) => {
  const read = [];
  const { json, few, solved } = await served(t, { readHand: async (...args) => { read.push(args); throw Object.assign(new Error('no'), { code: 'NOT_FOUND' }); } });
  const spotId = await few();
  const { solveId, revision } = await solved(spotId);
  for (const [route, body] of [['node', { solveId, path: [], revision }], ['spot-ranges', { spotId }], ['estimate', { spotId }], ['deal', { solveId, revision }], ['stop', { solveId }]]) await json('POST', route, body);
  assert.deepEqual(read, []);
  // A played hand is not asked for as one of three: it takes no such field.
  assert.deepEqual(await json('POST', 'hand-spot', { gameId: 'g', handNo: 1, decisionId: 'd', players: 3 }), { status: 400, ok: false, code: 'USAGE' });
  assert.deepEqual(read, []);
});

// ---------------------------------------------------------------- how long, and on what
test('an answer may take six iterations on one thread and a minute more, and so may a solve past its deadline', async (t) => {
  const waits = [];
  const { setTimeout: real } = globalThis;
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => { waits.push(ms); return real(run, ms, ...rest); });
  for (const input of [FLOP, TURN, ICM]) {
    const { few, solved, json } = await served(t);
    const spotId = await few(input);
    const { perIterationMs } = threewayEstimate(fewOf(input), { threads: 1 });
    const patience = Math.ceil(perIterationMs * 6 + 60_000);
    assert.ok(patience > 60_000);
    const count = (ms) => waits.filter((wait) => wait === ms).length;
    waits.length = 0;
    const { solveId, revision } = await solved(spotId);
    // The start; and it is watched from when it runs.
    assert.deepEqual([count(patience), count(THREEWAY_DEADLINES[input.street] + patience)], [1, 1], input.street);
    assert.equal((await json('POST', 'node', { solveId, path: [], revision })).status, 200);
    assert.equal(count(patience), 2);
    await solved(spotId, { iterations: 21 });
    assert.deepEqual([count(patience), count(THREEWAY_DEADLINES[input.street] + patience)], [3, 2], input.street);
  }
  // The next request to solve waits for a start to be answered: the largest that is taken, in prize money, is within its time.
  const longest = Math.max(...threewayRounds());
  assert.ok(longest > 400_000 && longest < LAB_LIMITS.queueMs, String(longest));
});

test('nodes of three are read one at a time, and one whose turn comes after a run was opened is not read', async (t) => {
  let passed = 0;
  const { store, json, few, solved, made } = await served(t, { gate: async (...args) => { const said = await labGate(...args); passed += 1; return said; } });
  const { solveId, revision } = await solved(await few());
  const nodes = () => made[0].types().filter((type) => type === 'node').length;
  const letGo = made[0].hold();
  const first = json('POST', 'node', { solveId, path: [], revision });
  await until(() => nodes() === 1);
  // (The word that a heads-up flop read carries for a hand outside the ranges, #542, is not one of three's.)
  assert.equal('outsideValues' in made[0].posted.find((message) => message.type === 'node'), false);
  // (The gate it passes as it comes in is all that is before the line: it stands in it from there on.)
  const before = passed;
  const second = json('POST', 'node', { solveId, path: [0], revision });
  await until(() => passed === before + 1, 'the second came in');
  await sleep(20);
  assert.equal(nodes(), 1, 'the second waits for the first');
  session(store, openRun());
  letGo();
  assert.deepEqual([(await first).code, (await second).code], ['GRID_LOCKED', 'GRID_LOCKED']);
  assert.equal(nodes(), 1);
  session(store, null);
  assert.equal((await json('POST', 'node', { solveId, path: [0], revision })).status, 200);
});

test('a node is told only of the revision it was asked at, by a solver that does not look at it too', async (t) => {
  const { json, few, solved, made } = await served(t);
  const { solveId, revision } = await solved(await few());
  const earlier = async () => (await json('POST', 'node', { solveId, path: [], revision: revision - 1 })).code;
  assert.equal(await earlier(), 'LAB_STALE');
  assert.equal(made[0].said.at(-1).ok, false, 'the solver refused it');
  const { postMessage } = made[0];
  made[0].postMessage = (message) => postMessage({ ...message, revision: null });
  assert.equal(await earlier(), 'LAB_STALE');
  assert.equal(made[0].said.at(-1).result.status.revision, revision, 'the solver answered, as it stands');
  assert.equal((await json('POST', 'node', { solveId, path: [], revision })).status, 200);
});

test('a solver that does not say it solves three players is let go of', async (t) => {
  let old = true;
  const heard = (message) => { if (!old || !message.ok || !message.result?.status) return message; const { players: _none, ...status } = message.result.status; return { ...message, result: { ...message.result, status } }; };
  const { json, few, over, solved, made } = await served(t, { heard });
  const spotId = await few();
  const { solve } = await json('POST', 'solve', { spotId, iterations: 20 });
  const failed = await over(solve.solveId);
  assert.deepEqual([failed.state, failed.players, FOUND.some((key) => Object.hasOwn(failed, key))], ['failed', 3, false]);
  await until(() => made[0].terminated);
  old = false;
  assert.equal((await solved(spotId)).state, 'done');
});

test('what a solver of three says of its solve is looked at as it is heard: one that says what none could say is let go of, and nothing it found is told', async (t) => {
  let change = null;
  const { json, few, over, solved, made } = await served(t, { heard: (message) => (change ? change(message) : message) });
  const [river, icm, capped] = [await few(), await few(ICM), await few(CAPPED)];
  // (A field said to be `undefined` is not there. A time that no solve took marks a word that is wrong: it is not to be kept.)
  const WRONG = 987_654;
  const changed = (status, edit) => Object.fromEntries(Object.entries({ ...status, elapsedMs: WRONG, ...edit(status) }).filter(([, value]) => value !== undefined));
  const said = (event, edit) => (message) => (message.event === event ? { ...message, status: changed(message.status, edit) } : message);
  const none = (value) => Object.fromEntries(FOUND.map((key) => [key, value]));
  // Each could gain the whole pot, measured of earlier strategies.
  const pot = presetOf(RIVER).spec.pot;
  const measured = (measuredAt) => ({ gains: [pot, pot, pot], gainShares: [1, 1, 1], maxGainShare: 1, measuredAt, converged: null });
  const answer = (edit) => (message) => (message.ok && message.result?.status?.iteration === 0 ? edit(message) : message);
  const cases = {
    'the largest share is another': said('done', () => ({ maxGainShare: 0, converged: true })),
    'it converged and did not, or the other way round': said('done', ({ converged }) => ({ converged: !converged })),
    'a gain of another share': said('done', ({ gains }) => ({ gains: [gains[0] + 0.8, gains[1], gains[2]] })),
    'the shares of other gains': said('done', () => ({ gains: [1, 1, 1], gainShares: [0, 0, 0], maxGainShare: 0, converged: true })),
    'what was measured of earlier strategies is said of these': said('done', ({ iteration }) => ({ measuredAt: iteration - 1 })),
    'it stands, and was measured of earlier strategies alone': said('done', ({ iteration }) => ({ measuredAt: iteration - 1, converged: null })),
    'it stands, and was not measured': said('done', () => none(null)),
    'measured of later ones': said('done', ({ iteration }) => ({ measuredAt: iteration + 1, converged: null })),
    'measured before it began': said('done', () => ({ measuredAt: -1, converged: null })),
    'as it runs, measured of later ones': said('progress', ({ iteration }) => measured(iteration + 1)),
    'as it runs, measured before it began': said('progress', () => measured(-1)),
    'as it runs, measured before its first iteration': said('progress', () => measured(0)),
    'as it runs, measured at what is no number': said('progress', () => measured('1')),
    'measured and not when': said('done', () => ({ measuredAt: null })),
    'two gains': said('done', ({ gains }) => ({ gains: gains.slice(1) })),
    'four gains, and their shares': said('done', ({ gains, gainShares }) => ({ gains: [...gains, 0], gainShares: [...gainShares, NaN], maxGainShare: NaN, converged: false })),
    'two gains, and their shares': said('done', () => ({ gains: [pot, pot], gainShares: [1, 1], maxGainShare: 1, converged: false })),
    ...Object.fromEntries([0, 1, 2].map((p) => [`a gain that is no number, of player ${p}`, said('done', () => ({ gains: [0, 0, 0].with(p, null), gainShares: [0, 0, 0], maxGainShare: 0, converged: true }))])),
    'no gains, and when they were measured': said('done', () => ({ gains: null })),
    // (A list with a place left empty, as the channel between the two processes keeps one.)
    ...Object.fromEntries([0, 1, 2].map((p) => [`a gain that is not there, of player ${p}`, said('done', () => { const [gains, gainShares] = [[0, 0, 0], [0, 0, 0]]; delete gains[p]; delete gainShares[p]; return { gains, gainShares, maxGainShare: NaN, converged: false }; })])),
    'gains without their shares': said('done', () => ({ gainShares: null })),
    'the shares of two, the largest among them': said('done', ({ gainShares }) => ({ gainShares: [...gainShares].sort((a, b) => b - a).slice(0, 2) })),
    'nothing of what it found': said('done', () => none(undefined)),
    'two players': said('done', () => ({ players: 2 })),
    'another revision than its iteration': said('done', ({ revision }) => ({ revision: revision - 1 })),
    'done, and it runs': said('done', () => ({ running: true })),
    'it stands and was said to go on': said('progress', () => ({ running: false })),
    // (That it is further on is a word it could say: what it ends with is the wrong one.)
    'it goes back': (message) => (message.event === 'progress' ? { ...message, status: { ...message.status, iteration: 30, revision: 30 } } : said('done', () => ({}))(message)),
    'it stopped for no known reason': said('done', () => ({ stopped: 'bored' })),
    'done, and nothing stopped it': said('done', () => ({ stopped: null })),
    'it runs, and something stopped it': said('progress', () => ({ stopped: 'goal' })),
    'done, and it failed': said('done', () => ({ stopped: 'failed', ...none(undefined) })),
    'failed, and what it found': (message) => (message.event === 'done' ? { ...message, event: 'failed', code: 'SOLVER_INTERNAL', status: { ...message.status, elapsedMs: WRONG, stopped: 'failed' } } : message),
    'no target': said('done', () => ({ target: null })),
    'the decisions of another game': said('done', ({ decisions }) => ({ decisions: decisions + 1 })),
    'the hands of two': said('done', ({ hands }) => ({ hands: hands.slice(1) })),
    'the hands of another game': said('done', ({ hands }) => ({ hands: hands.map((count) => count + 1) })),
    'no time': said('done', () => ({ elapsedMs: 'long' })),
    'nothing of what its game leaves out': said('done', () => ({ approximate: undefined })),
    'a side pot that its game has not': said('done', () => ({ approximate: { sidePot: true } })),
    'done without a word of it': (message) => (message.event === 'done' ? { ...message, status: undefined } : message),
    'an event there is none of': (message) => (message.event === 'done' ? { ...message, event: 'over', status: { ...message.status, elapsedMs: WRONG } } : message),
    // The start is answered before anything else is said, of a solve that has yet to begin.
    'done before it began': answer((message) => ({ event: 'done', status: { ...message.result.status, running: false, stopped: 'stopped' }, notices: 0 })),
    'begun by failing': answer((message) => ({ event: 'failed', code: 'SOLVER_INTERNAL', status: { ...changed(message.result.status, () => none(undefined)), running: false, stopped: 'failed' }, notices: 0 })),
    'begun further on': answer((message) => ({ ...message, result: { ...message.result, status: { ...message.result.status, iteration: 5, revision: 5 } } })),
    'begun, and measured': answer((message) => ({ ...message, result: { ...message.result, status: { ...message.result.status, gains: [0, 0, 0], gainShares: [0, 0, 0], maxGainShare: 0, measuredAt: 0, converged: true } } })),
    'begun as a solve of two': answer((message) => ({ ...message, result: { ...message.result, status: { ...message.result.status, players: 2, exploitabilityBb: 1.6, exploitabilityShare: 0.2 } } })),
    'begun, and not said to run': answer((message) => ({ ...message, result: { ...message.result, status: changed(message.result.status, () => ({ running: undefined })) } })),
    'begun without a word': answer((message) => ({ ...message, result: {} })),
  };
  const failed = async (label, spotId, count, iterations = 20) => {
    const { solve } = await json('POST', 'solve', { spotId, iterations });
    const { solveId, state, ...rest } = await over(solve.solveId);
    assert.deepEqual([state, rest.players, FOUND.filter((key) => Object.hasOwn(rest, key))], ['failed', 3, []], label);
    assert.ok(![WRONG, 'long'].includes(rest.elapsedMs), `${label}: what was wrong is not kept`);
    if (label === 'it goes back') assert.equal(rest.iteration, 30, 'what it said before that was heard');
    assert.doesNotMatch(JSON.stringify(rest), /exploitab/i, label);
    if (label.startsWith('begun') || label.startsWith('done before')) assert.deepEqual(rest, { spotId, players: 3 }, label);
    assert.equal((await json('POST', 'node', { solveId, path: [], revision: iterations })).code, 'LAB_FAILED', label);
    await until(() => made[count].terminated, label);
  };
  for (const [k, [label, edit]] of Object.entries(cases).entries()) { change = edit; await failed(label, river, k); }
  const ofPrizes = {
    'what the pot is worth to two': ({ icm: { potValues } }) => ({ icm: { potValues: potValues.slice(1) } }),
    'what the pot is worth to another': ({ icm: { potValues } }) => ({ icm: { potValues: [potValues[1], potValues[0], potValues[2]] } }),
    'no word of what the pot is worth': () => ({ icm: undefined }),
    'shares of the pot in chips': ({ gains }) => { const gainShares = gains.map((gain) => gain / presetOf(ICM).spec.pot); return { gainShares, maxGainShare: Math.max(...gainShares), converged: Math.max(...gainShares) <= CONVERGED_SHARE }; },
    'a side pot left out that is played for': () => ({ approximate: { sidePot: true } }),
  };
  for (const [label, edit] of Object.entries(ofPrizes)) { change = said('done', edit); await failed(label, icm, made.length); }
  change = said('done', () => ({ approximate: { sidePot: false } }));
  await failed('no word of the side pot it leaves out', capped, made.length, 1);
  // A gain that is a number, and too large for its share to be one: as text it would be said to be null, of a solve that converged.
  const flat = await few(FLAT);
  for (const p of [0, 1, 2]) {
    change = said('done', ({ icm: { potValues } }) => {
      assert.ok(potValues.every((worth) => worth > 0 && worth < 0.001), String(potValues));
      const gains = [0, 0, 0].with(p, -Number.MAX_VALUE);
      return { gains, gainShares: gains.map((gain, k) => gain / potValues[k]), maxGainShare: 0, converged: true };
    });
    await failed(`a gain whose share is no number, of player ${p}`, flat, made.length);
  }
  // What it says besides, as it ends or as it answers, is not told, and takes nothing away from the rest.
  const besides = (status) => ({ ...status, exploitabilityBb: 1, secret: 'x', ...(status.icm ? {} : { icm: { potValues: [1, 2, 3] } }) });
  change = (message) => (message.status ? { ...message, status: besides(message.status) } : message.result?.status ? { ...message, result: { ...message.result, status: besides(message.result.status) } } : message);
  const keys = ['solveId', 'spotId', 'state', 'players', 'iteration', 'revision', 'target', 'running', 'stopped', ...FOUND, 'approximate', 'elapsedMs', 'decisions', 'hands'];
  for (const [spotId, more, iterations] of [[river, [], 20], [icm, ['icm'], 20], [capped, [], 1]]) {
    const done = await solved(spotId, { iterations });
    for (const told of [done, (await json('POST', 'stop', { solveId: done.solveId })).solve]) {
      assert.deepEqual([told.state, Object.keys(told).sort(), told.approximate], ['done', [...keys, ...more].sort(), { sidePot: spotId === capped }]);
    }
    // (It is lost, so that the next one finds the place free.)
    made.at(-1).emit('exit', 1);
  }
});

test('a node is told, and its charts go on record, only when the solver answers with one, of the strategies its solve stands at', async (t) => {
  let change = null;
  let last = null;
  const heard = (message) => { if (!message.ok || !message.result?.node) return message; const told = change ? change(message, last) : message; last = message; return told; };
  const { store, json, few, solved, made } = await served(t, { heard });
  const spotId = await few();
  const status = (edit) => ({ result, ...message }) => ({ ...message, result: { ...result, status: edit(result.status) } });
  const cases = {
    'a node that is null': ({ result, ...message }) => ({ ...message, result: { ...result, node: null } }),
    'no node, for its solver broke': ({ id }) => ({ id, ok: false, code: 'SOLVER_INTERNAL' }),
    'no node': ({ result, ...message }) => ({ ...message, result: { status: result.status } }),
    'not a node': ({ result, ...message }) => ({ ...message, result: { ...result, node: 'check' } }),
    'no word of the solve': status(() => undefined),
    'of a solve that went on by itself': status((now) => ({ ...now, iteration: now.iteration + 1, revision: now.revision + 1 })),
    'of a solve that runs': status((now) => ({ ...now, running: true, stopped: null })),
    'of a solve that failed': status(({ gains: _g, gainShares: _s, maxGainShare: _m, measuredAt: _a, converged: _c, ...now }) => ({ ...now, stopped: 'failed' })),
    'of a solve that failed, with what it found': status((now) => ({ ...now, stopped: 'failed' })),
    'of a solve that stopped for another reason': status((now) => ({ ...now, stopped: 'deadline' })),
    'of a solve with other gains': status((now) => ({ ...now, gains: [0, 0, 0], gainShares: [0, 0, 0], maxGainShare: 0, converged: true })),
    // What it answered at the revision before, once more.
    'the node of an earlier revision': (message, earlier) => ({ ...message, result: earlier.result }),
  };
  for (const [k, [label, edit]] of Object.entries(cases).entries()) {
    session(store, null);
    const first = await solved(spotId);
    assert.equal((await json('POST', 'node', { solveId: first.solveId, path: [], revision: 20 })).status, 200, label);
    const { solveId, revision } = await solved(spotId, { iterations: 21 });
    assert.deepEqual([solveId, revision, made.length], [first.solveId, 21, k + 1]);
    session(store, PRACTICE);
    const rows = ledger(store).length;
    change = edit;
    assert.equal((await json('POST', 'node', { solveId, path: [], revision })).code, 'LAB_FAILED', label);
    change = null;
    assert.equal(ledger(store).length, rows, `${label}: nothing was shown`);
    const { solve } = await json('GET', `solve?id=${solveId}`);
    assert.deepEqual([solve.state, solve.iteration, FOUND.filter((key) => Object.hasOwn(solve, key))], ['failed', 21, []], label);
    await until(() => made[k].terminated, label);
  }
});

test('a solve of three comes to stand, fails and sets out again by its events, or as it is told to go on: another answer that says so is one that none gives, and a node that waits for the gate stays', async (t) => {
  let held = null;
  let change = null;
  const gate = async (dir, hooks) => { if (held) await held; return labGate(dir, hooks); };
  const heard = (message) => (change && message.id !== undefined ? change(message) : message);
  const status = (edit) => ({ result, ...message }) => ({ ...message, result: { ...result, status: edit(result.status) } });
  const { store, service, json, few, solved, made } = await served(t, { gate, heard });
  const spotId = await few();
  const cases = {
    'it failed': status(({ gains: _g, gainShares: _s, maxGainShare: _m, measuredAt: _a, converged: _c, ...now }) => ({ ...now, stopped: 'failed' })),
    'it stopped for another reason': status((now) => ({ ...now, stopped: 'deadline' })),
    'it could gain nothing': status((now) => ({ ...now, gains: [0, 0, 0], gainShares: [0, 0, 0], maxGainShare: 0, converged: true })),
    'it runs': status((now) => ({ ...now, running: true, stopped: null })),
  };
  for (const [label, edit] of Object.entries(cases)) {
    session(store, null);
    const { solveId, revision, stopped } = await solved(spotId);
    session(store, PRACTICE);
    const rows = ledger(store).length;
    const worker = made.at(-1);
    const answered = (type) => until(() => { const asked = worker.posted.find((message) => message.type === type); return asked && worker.said.some(({ id, ok }) => id === asked.id && ok); }, `${label}: ${type}`);
    let open;
    held = new Promise((resolve) => { open = resolve; });
    const sent = [];
    const send = Object.assign((payload) => { sent.push(payload); }, { refuse: ({ code }) => { sent.push(code); } });
    const node = refusal(service.node({ solveId, path: [], revision }, send));
    await answered('node');
    change = edit;
    const stop = json('POST', 'stop', { solveId });
    await answered('stop');
    open();
    held = null;
    assert.deepEqual([await node, sent], [['LAB_FAILED', null], ['LAB_FAILED']], label);
    assert.equal((await stop).code, 'LAB_FAILED', label);
    change = null;
    assert.equal(ledger(store).length, rows, `${label}: nothing was shown`);
    const { solve } = await json('GET', `solve?id=${solveId}`);
    assert.deepEqual([solve.state, solve.stopped, FOUND.filter((key) => Object.hasOwn(solve, key))], ['failed', stopped, []], label);
    await until(() => worker.terminated, label);
  }
  // Nor is an event told of one that stands, unless it failed.
  const events = {
    'done again, and it could gain nothing': (now) => ['done', { ...now, gains: [0, 0, 0], gainShares: [0, 0, 0], maxGainShare: 0, converged: true }],
    'it goes on by itself': (now) => ['progress', { ...now, running: true, stopped: null }],
  };
  for (const [label, said] of Object.entries(events)) {
    const { solveId, revision } = await solved(spotId);
    const worker = made.at(-1);
    const [event, now] = said(worker.said.findLast((message) => message.event === 'done').status);
    worker.emit('message', { event, status: now, notices: 0 });
    const { solve } = await json('GET', `solve?id=${solveId}`);
    assert.deepEqual([solve.state, solve.running, FOUND.filter((key) => Object.hasOwn(solve, key))], ['failed', false, []], label);
    assert.equal((await json('POST', 'node', { solveId, path: [], revision })).code, 'LAB_FAILED', label);
    await until(() => worker.terminated, label);
  }
});

test('one that runs is not said to stand by an answer, and no node of it is one', async (t) => {
  let change = null;
  const pause = new Promise(() => {});
  const { json, few, made } = await served(t, { workers: { pause: () => pause }, heard: (message) => (change && message.id !== undefined ? change(message) : message) });
  const spotId = await few();
  let running;
  const cases = {
    stop: [{}, ({ result, ...message }) => ({ ...message, result: { status: { ...result.status, running: false, stopped: 'stopped' } } })],
    node: [{ path: [], revision: 1 }, ({ id }) => ({ id, ok: true, result: { node: {}, status: running }, notices: 0 })],
  };
  for (const [k, [route, [body, edit]]] of Object.entries(cases).entries()) {
    const { solve: { solveId } } = await json('POST', 'solve', { spotId, iterations: 20 });
    await until(async () => (await json('GET', `solve?id=${solveId}`)).solve.state === 'running', route);
    running = made[k].said.findLast(({ ok }) => ok).result.status;
    assert.deepEqual([running.running, running.iteration], [true, 0]);
    change = edit;
    assert.equal((await json('POST', route, { solveId, ...body })).code, 'LAB_FAILED', route);
    change = null;
    await until(() => made[k].terminated, route);
  }
});

test('a refusal that is told as a failure is heard as the failure of the solve, before its solver says so: nothing it found is told from then on', async (t) => {
  let open;
  let gate;
  const { json, few, solved, made } = await served(t, { workers: { pause: () => gate } });
  const spotId = await few();
  const { solveId } = await solved(spotId, { iterations: 1 });
  gate = new Promise((resolve) => { open = resolve; });
  await json('POST', 'solve', { spotId, iterations: 21 });
  const node = async () => (await json('POST', 'node', { solveId, path: [], revision: 1 })).code;
  const told = async () => { const { solve } = await json('GET', `solve?id=${solveId}`); return [solve.state, solve.iteration, FOUND.filter((key) => Object.hasOwn(solve, key))]; };
  // It runs, and a node is not to be had: what it found before is told all the same.
  assert.deepEqual([await node(), await told()], ['LAB_NOT_READY', ['running', 1, FOUND]]);
  // Between two iterations a worker is lost: its solver says so once it comes to the next, and until then to whoever asks.
  made[0].threes.made[0].emit('exit', 1);
  assert.deepEqual([await node(), made[0].said.some(({ event }) => event === 'failed')], ['LAB_FAILED', false]);
  assert.deepEqual(await told(), ['failed', 1, []]);
  open();
  await until(() => made[0].terminated);
});

test('a refusal says nothing of the solve when it is one of those that do not; whatever else it says, the solve has failed', async (t) => {
  let refusal = null;
  const { json, few, solved, made } = await served(t, { heard: (message) => (refusal && message.id !== undefined ? { id: message.id, ok: false, ...refusal, notices: message.notices } : message) });
  const spotId = await few();
  const refused = async ({ solveId, revision }, code) => {
    refusal = code;
    const { code: told } = await json('POST', 'node', { solveId, path: [], revision });
    refusal = null;
    return [told, (await json('GET', `solve?id=${solveId}`)).solve];
  };
  const done = await solved(spotId);
  const nothing = { SOLVER_SPEC_INVALID: 'LAB_SPEC_INVALID', SOLVER_LINE_INVALID: 'LAB_SPEC_INVALID', SOLVER_PATH_INVALID: 'LAB_SPEC_INVALID', SOLVER_RANGE_EMPTY: 'LAB_RANGE_EMPTY', SOLVER_TOO_LARGE: 'LAB_TOO_LARGE',
    LAB_SPEC_INVALID: 'LAB_SPEC_INVALID', LAB_NOT_FOUND: 'LAB_NOT_FOUND', LAB_NOT_READY: 'LAB_NOT_READY', LAB_STALE: 'LAB_STALE', LAB_BUSY: 'LAB_BUSY' };
  for (const [code, told] of Object.entries(nothing)) assert.deepEqual(await refused(done, { code }), [told, done], code);
  assert.deepEqual([made.length, made[0].terminated], [1, false]);
  // (A code is text: a list of one that is known is none, nor is the name of something every object has.)
  const failures = [{ code: 'LAB_FAILED' }, { code: 'SOLVER_INTERNAL' }, { code: 'SOLVER_WORKER_FAILED' }, { code: 'LAB_ELSE' }, { code: 'constructor' }, { code: ['SOLVER_PATH_INVALID'] }, { code: ['LAB_STALE'] }, { code: null }, {}];
  const heard = [];
  for (const code of failures) {
    const [told, solve] = await refused(await solved(spotId), code);
    heard.push([code, told, solve.state, FOUND.filter((key) => Object.hasOwn(solve, key))]);
  }
  assert.deepEqual(heard, failures.map((code) => [code, 'LAB_FAILED', 'failed', []]));
  assert.equal(made.length, failures.length);
  await until(() => made.every(({ terminated }) => terminated), 'each solver is let go of');
});

test('a stop that waits for the last iteration is answered once the solve has come to stand, and takes nothing from it', async (t) => {
  let stop = null;
  const { json, service, few, solved, over, made } = await served(t, { workers: { faults: [{ before: () => { const ask = stop; stop = null; ask?.(); } }] } });
  const spotId = await few();
  const { solveId } = await solved(spotId, { iterations: 1 });
  let stopped;
  stop = () => { stopped = service.stop(solveId, () => {}); };
  await json('POST', 'solve', { spotId, iterations: 2 });
  const done = await over(solveId);
  assert.deepEqual([done.state, done.iteration, done.measuredAt, done.gains.length], ['done', 2, 2, 3]);
  await stopped;
  const { posted, said } = made[0];
  const answer = said.findIndex(({ id }) => id === posted.find(({ type }) => type === 'stop').id);
  assert.deepEqual([said.findLastIndex(({ event }) => event === 'done') < answer, said[answer].result.status.stopped], [true, done.stopped]);
  assert.deepEqual((await json('GET', `solve?id=${solveId}`)).solve, done);
  // Nor does an answer to nothing that was asked.
  for (const none of [{ ok: true, result: {} }, { ok: false, code: 'LAB_FAILED' }]) made[0].emit('message', { id: 999, ...none });
  assert.deepEqual((await json('GET', `solve?id=${solveId}`)).solve, done);
});

test('a solve of three that ran out of time stands at what it came to, measured and read, and goes on', async (t) => {
  let made = [];
  // The time is over once the first iteration is done.
  const now = () => (made[0]?.solve?.kernel.iteration > 0 ? THREEWAY_DEADLINES.river : 0);
  const lab = await served(t, { workers: { now } });
  made = lab.made;
  const spotId = await lab.few();
  const late = await lab.solved(spotId);
  assert.deepEqual([late.state, late.stopped, late.iteration, late.measuredAt, late.gains.length, late.elapsedMs], ['done', 'deadline', 1, 1, 3, THREEWAY_DEADLINES.river]);
  assert.equal((await lab.json('POST', 'node', { solveId: late.solveId, path: [], revision: 1 })).status, 200);
  const done = await lab.solved(spotId);
  assert.deepEqual([done.solveId, done.state, done.stopped, done.iteration], [late.solveId, 'done', 'goal', 20]);
});

test('what a solver says as it has heard of a game is how many notices it has heard: nothing of its solve is taken from that', async (t) => {
  let game = false;
  const told = [];
  const wrong = { iteration: 21, revision: 21, maxGainShare: 0, converged: true };
  const heard = (message) => { if (message.event !== 'heard') return message; told.push(message.notices); return { ...message, status: { ...wrong } }; };
  const { json, few, solved, made } = await served(t, { heard, gains: () => [1, 1, 1], playing: () => game, limits: { ...LAB_LIMITS, gameEveryMs: 5 } });
  const done = await solved(await few(TURN));
  assert.deepEqual([done.revision, done.converged], [20, false]);
  // Each notice goes out once the one before was heard.
  for (const [k, active] of [1, 2, 1].entries()) {
    game = active === 1;
    await until(() => told.length === k + 1, `notice ${k + 1}`);
    assert.deepEqual((await json('GET', `solve?id=${done.solveId}`)).solve, done);
  }
  assert.deepEqual(told, [1, 2, 3]);
  assert.deepEqual(made[0].posted.filter(({ type }) => type === 'threads').map(({ active }) => active), [1, 2, 1]);
  assert.equal((await json('POST', 'node', { solveId: done.solveId, path: [], revision: 20 })).status, 200);
});

test('the largest share converges at the edge and not above it, as its solver says; in prize money it is of what the pot is worth to that player', async (t) => {
  let found = null;
  const { few, solved, made } = await served(t, { gains: () => found });
  for (const input of [RIVER, ICM]) {
    const [spotId, worth] = [await few(input), worthOf(input)];
    // The last player's: the two others gain nothing. (In chips it is the edge to the bit.)
    const edge = CONVERGED_SHARE * worth[2];
    if (input === RIVER) assert.equal(edge / worth[2], CONVERGED_SHARE);
    for (const [gain, converged] of [[input === RIVER ? edge : edge * 0.9999999, true], [edge * 1.0000001, false]]) {
      found = [0, 0, gain];
      const done = await solved(spotId);
      assert.deepEqual([done.state, done.stopped, done.maxGainShare, done.converged], ['done', 'target', gain / worth[2], converged]);
      // (It is lost, so that the next one finds the place free.)
      made.at(-1).emit('exit', 1);
    }
  }
});

test('a solve of three that was stopped before its first iteration stands unmeasured, and goes on', async (t) => {
  let open;
  let gate = new Promise((resolve) => { open = resolve; });
  const { json, few, over } = await served(t, { workers: { pause: () => gate } });
  const spotId = await few();
  const { solve: { solveId } } = await json('POST', 'solve', { spotId, iterations: 20 });
  await until(async () => (await json('GET', `solve?id=${solveId}`)).solve.state === 'running');
  await json('POST', 'stop', { solveId });
  open();
  gate = undefined;
  const { state, iteration, stopped, ...rest } = await over(solveId);
  assert.deepEqual([state, iteration, stopped, FOUND.map((key) => rest[key])], ['done', 0, 'stopped', FOUND.map(() => null)]);
  assert.equal((await json('POST', 'node', { solveId, path: [], revision: 1 })).code, 'LAB_NOT_READY');
  await json('POST', 'solve', { spotId, iterations: 20 });
  const done = await over(solveId);
  assert.deepEqual([done.state, done.iteration, done.measuredAt], ['done', 20, 20]);
});

test('a solve of three that runs and is to have more keeps the time it has, and is waited for no longer; one that stood has all of it again', async (t) => {
  const waits = [];
  const { setTimeout: real } = globalThis;
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => { waits.push(ms); return real(run, ms, ...rest); });
  const { json, few, over, made } = await served(t, { gains: () => [1, 1, 1], workers: { pause: () => new Promise((resolve) => { real(resolve, 2); }) } });
  const spotId = await few();
  const { perIterationMs } = threewayEstimate(fewOf(RIVER), { threads: 1 });
  const watch = THREEWAY_DEADLINES.river + Math.ceil(perIterationMs * 6 + 60_000);
  const watched = () => waits.filter((ms) => ms === watch).length;
  const { solve: { solveId } } = await json('POST', 'solve', { spotId, iterations: 900 });
  await until(async () => (await json('GET', `solve?id=${solveId}`)).solve.iteration > 0);
  assert.equal(watched(), 1);
  const { solve } = await json('POST', 'solve', { spotId, iterations: 1000 });
  assert.deepEqual([solve.state, solve.target, solve.limitMs, watched()], ['running', 1000, THREEWAY_DEADLINES.river, 1]);
  await json('POST', 'stop', { solveId });
  const { iteration, elapsedMs } = await over(solveId);
  assert.ok(iteration < 900, 'it was still running');
  const again = (await json('POST', 'solve', { spotId, iterations: 1000 })).solve;
  assert.deepEqual([again.state, again.limitMs, watched(), made.length], ['running', elapsedMs + THREEWAY_DEADLINES.river, 2, 1]);
  await json('POST', 'stop', { solveId });
  await over(solveId);
});

test('threads and memory are asked for on a turn too, and a solve with others is another solve', async (t) => {
  const shares = [];
  const { json, few, over, made } = await served(t, { memory: (total, share) => { shares.push(share); return 4 * GIB; } });
  const spotId = await few(TURN);
  assert.equal((await json('POST', 'estimate', { spotId, threads: 1 })).estimate.threads, 1);
  const { solve } = await json('POST', 'solve', { spotId, iterations: 20, threads: 1, memoryShare: 0.5 });
  await over(solve.solveId);
  assert.deepEqual([made[0].posted[0].workers, shares.at(-1)], [1, 0.5]);
  assert.deepEqual(await json('POST', 'solve', { spotId, iterations: 21 }), { status: 409, ok: false, code: 'LAB_OCCUPIED', solve: { solveId: solve.solveId, spotId, street: 'turn' } });
  assert.equal((await json('POST', 'solve', { spotId, solveId: solve.solveId, iterations: 21 })).status, 200);
  assert.equal((await over(solve.solveId)).iteration, 21);
  assert.equal(made.length, 1);
  // How many iterations it is to have: three hundred unless it is said, a thousand at the most.
  const targets = [];
  for (const more of [{}, { iterations: 1000 }]) {
    const next = (await json('POST', 'solve', { spotId, threads: 1 + targets.length, replace: made.length === 1 ? solve.solveId : targets.at(-1).solveId, ...more })).solve;
    targets.push(next);
    await json('POST', 'stop', { solveId: next.solveId });
    await over(next.solveId);
  }
  assert.deepEqual(targets.map(({ target }) => target), [300, 1000]);
});

test('how many iterations a solve of three has are the limits of three, not those of a flop', async (t) => {
  const threeway = { defaultIterations: 3, maxIterations: 5 };
  const { json, few, over, made } = await served(t, { limits: { ...LAB_LIMITS, threeway }, gains: () => [1, 1, 1] });
  const spotId = await few();
  const { solve } = await json('POST', 'solve', { spotId });
  assert.deepEqual([solve.target, (await over(solve.solveId)).iteration], [3, 3]);
  assert.equal((await json('POST', 'solve', { spotId, iterations: 1000 })).status, 200);
  assert.deepEqual([(await over(solve.solveId)).iteration, made.length], [5, 1]);
});

test('a solve of three told to go on is one that starts, for whoever asks, while the solver has yet to answer: it is of three, and how it stood is not said', async (t) => {
  const { json, few, solved, over, made } = await served(t, { gains: () => [1, 1, 1] });
  const spotId = await few();
  const { solveId, gains } = await solved(spotId);
  assert.deepEqual(gains, [1, 1, 1]);
  const letOut = made[0].hold();
  const more = json('POST', 'solve', { spotId, iterations: 40 });
  await until(() => made[0].types().includes('more'), 'it is told to go on');
  assert.deepEqual((await json('GET', `solve?id=${solveId}`)).solve, { solveId, spotId, players: 3, state: 'starting' });
  letOut();
  assert.equal((await more).status, 200);
  assert.equal((await over(solveId)).iteration, 40);
});

test('a solve of two takes the place of one of three that it names, and the other way round', async (t) => {
  const { json, few, solved, made, service } = await served(t);
  const three = await few();
  const two = (await json('POST', 'spot', HEADSUP)).spotId;
  const first = await solved(three);
  assert.equal(service.answersFlop(), true);
  const second = await solved(two, { replace: first.solveId });
  assert.match(second.solveId, /^[0-9a-f]{24}$/);
  assert.deepEqual([Object.hasOwn(second, 'players'), Object.hasOwn(second, 'exploitabilityShare'), service.answersFlop(), made[0].terminated], [false, true, false, true]);
  assert.equal((await json('GET', `solve?id=${first.solveId}`)).code, 'LAB_NOT_FOUND');
  // (Its solve is told as one of two always was, to whoever asks for its place.)
  const taken = await json('POST', 'solve', { spotId: three });
  assert.deepEqual([taken.code, taken.solve.solveId, taken.solve.state], ['LAB_OCCUPIED', second.solveId, 'done']);
  const third = await solved(three, { replace: second.solveId });
  assert.deepEqual([third.players, third.state, made.length, made[1].terminated], [3, 'done', 3, true]);
});

test('a solve of three and the analysis of a tournament have the one place between them: each takes it from the other it names, once that one is gone', async (t) => {
  const game = gameOf(await scripted([SRP]));
  const { json, few, solved, over, made } = await served(t, { readGame: async () => structuredClone(game), readTerms: async () => structuredClone(TERMS), limits: { ...LAB_LIMITS, terminateMs: 50 } });
  const spotId = await few();
  const three = await solved(spotId);
  assert.deepEqual(await json('POST', 'analysis-start', { gameId: GAME }), { status: 409, ok: false, code: 'LAB_OCCUPIED', solve: { solveId: three.solveId, spotId, street: 'river' } });
  const { run } = await json('POST', 'analysis-start', { gameId: GAME, replace: three.solveId });
  assert.deepEqual([run.state, made[0].terminated, (await json('GET', `solve?id=${three.solveId}`)).code], ['running', true, 'LAB_NOT_FOUND']);
  await until(() => made.length === 2, 'its first solve begins');
  assert.deepEqual(await json('POST', 'solve', { spotId }), { status: 409, ok: false, code: 'LAB_OCCUPIED', solve: { solveId: run.id, kind: 'analysis' } });
  // Its solver is asked to go and is not seen to: the run is over, and no solver of three is made beside it.
  made[1].unconfirmed = true;
  assert.equal((await json('POST', 'solve', { spotId, replace: run.id })).code, 'LAB_STUCK');
  const over2 = (await json('GET', `analysis-run?id=${run.id}`)).run;
  assert.deepEqual([over2.state, over2.code, made.length], ['stopped', 'REPLACED', 2]);
  made[1].unconfirmed = false;
  const { solve } = await json('POST', 'solve', { spotId, iterations: 20 });
  assert.deepEqual([(await over(solve.solveId)).state, made.length, made[1].terminated], ['done', 3, true]);
});

test('a lab that is closed says so, whatever was asked of a solve of three and whatever run is open', async (t) => {
  const { store, service, few, solved } = await served(t);
  const { solveId, revision } = await solved(await few());
  await service.dispose();
  session(store, openRun());
  const node = { solveId, path: [], revision };
  const asks = { node, extra: { ...node, extra: true }, equity: { ...node, equity: true }, grade: { ...node, side: 0, hand: ['Ah', 'Ad'], action: 0 }, deal: { solveId, revision } };
  // (Some say it as they are called, some later.)
  for (const [label, asked] of Object.entries(asks)) assert.deepEqual(await refusal((async () => service[label === 'grade' || label === 'deal' ? label : 'node'](asked, () => {}))()), ['LAB_NOT_FOUND', null], label);
});

test('solved in the real child, with its own threads, for prize money too: the answers are those of its job in this process', async (t) => {
  for (const [input, paths] of [[TURN, [[], [1], [0, 1, 1], [0, 0, 0, '2h'], [0, 0, 0, '2h', 1]]], [ICM, [[], [1]]]]) {
    const answers = [];
    for (const child of [true, false]) {
      const service = createLabService({ storeDir: fs.mkdtempSync(path.join(stores, 'store-')), threads: () => 2, playing: () => false, memory: () => 4 * GIB, ...(child ? {} : { createWorker: flopWorkers().createWorker }) });
      t.after(() => service.dispose());
      const send = () => {};
      const { spotId } = await service.editSpot({ spotId: (await service.spot(input, send)).spotId, ranges: FEW }, send);
      const { solveId } = await service.solve({ spotId, iterations: 4 }, send);
      let status = null;
      for (const start = performance.now(); status === null || ['starting', 'running'].includes(status.state); status = await service.status(solveId, send)) {
        assert.ok(performance.now() - start < 60_000, 'it takes for ever');
        await sleep(10);
      }
      assert.deepEqual([status.state, status.iteration, status.gains.length], ['done', 4, 3], JSON.stringify(status));
      const { elapsedMs: _time, solveId: _solve, spotId: _spot, ...found } = status;
      const nodes = [];
      for (const nodePath of paths) nodes.push((await service.node({ solveId, path: nodePath, revision: 4 }, send)).node);
      answers.push({ found, nodes });
      await service.dispose();
    }
    assert.deepEqual(answers[0], answers[1]);
    assert.deepEqual(new Set(answers[0].nodes.map(({ street }) => street)), new Set(input === TURN ? ['turn', 'river'] : ['river']));
  }
});
