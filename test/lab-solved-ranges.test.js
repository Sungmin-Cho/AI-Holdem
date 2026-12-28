// Postflop spots whose ranges come from a finished preflop solve, through the lab's routes (#498 PR-C3, DESIGN §14.4; S3, S5, S7, S8, S10): a preset
// spot made from an end of a solve, a decision of a hand played at a two-seat table, the list of those, what is said when there is no such solve,
// and what none of it writes. The preflop results are made, not solved (test/helpers/preflop-crafted.mjs), but for the one that is solved here from
// the answer a played hand got.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createLabService } from '../tools/lab-service.js';
import { startDrillServer } from '../tools/drill-server.js';
import { HOST_ID } from '../training/solver/from-replay.js';
import { normalizeSpec, specDigest } from '../training/solver/spot.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { openRun } from './helpers/lab-flop-worker.mjs';
import { eitherJob, even, writeCrafted } from './helpers/preflop-crafted.mjs';
import { playScriptedHands } from './helpers/solver-replay-fixture.mjs';
import { HAND_CLASSES } from '../shared/poker-eval.js';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const TOKEN = 'lab-solved-token';
const BOARD = { flop: ['Ks', '9d', '4c'], turn: ['Ks', '9d', '4c', '7h'], river: ['Ks', '9d', '4c', '7h', '2s'] };
const THREE = { seats: 3, stacksBb: [40, 40, 40], anteBbPercent: 100, payouts: null };
const END = '0r210 1f 2c'; // the button opens, the big blind calls: 21 for 2.1 big blinds
const HU = { seats: 2, stacksBb: [40, 40], anteBbPercent: 100, payouts: null };
const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: BOARD.river, tree: 'light' };
const stores = createOwnedTempDir('lab-solved');
const newDir = (name) => fs.mkdtempSync(path.join(stores, `${name}-`));
const training = (store, name) => path.join(store, '.training', name);
const session = (store, value) => { fs.mkdirSync(path.join(store, '.training'), { recursive: true }); if (value === null) fs.rmSync(training(store, 'drill-session.json'), { force: true }); else fs.writeFileSync(training(store, 'drill-session.json'), JSON.stringify(value)); };
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(found, what) { for (let k = 0; k < 8000; k += 1) { const got = await found(); if (got) return got; await sleep(3); } throw new Error(`not in time: ${what}`); }
const LOCKED = { status: 409, ok: false, code: 'GRID_LOCKED' };
const invalid = (reason) => ({ status: 400, ok: false, code: 'LAB_SPEC_INVALID', reason });

/** The lab behind the study server, on a store and a preflop cache of its own. `finished(body, options)`: a made result as a solve of this lab's that is done. */
async function served(t, { endless = false, ...options } = {}) {
  const store = newDir('store');
  const cache = newDir('cache');
  const kids = eitherJob({ endless });
  const service = createLabService({ storeDir: store, createWorker: kids.createWorker, threads: () => 2, playing: () => false, maxThreads: 8, preflopCacheDir: cache, ...options });
  t.after(() => service.dispose().catch(() => {}));
  const handle = await startDrillServer({ storeDir: store, token: TOKEN, labService: service });
  t.after(() => handle.close());
  const json = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/${route}`, { method, headers: { 'x-drill-token': TOKEN, connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, ...JSON.parse(await response.text()) };
  };
  const finished = async (body, how) => { writeCrafted(cache, body, how); const { preflop } = await json('POST', 'preflop-solve', body); assert.equal(preflop.state, 'done'); return preflop.solveId; };
  const over = (route, id) => until(async () => { const got = await json('GET', `${route}?id=${id}`); const { state } = got.preflop ?? got.solve; return ['starting', 'running', 'finishing'].includes(state) ? null : got; }, `${id} is over`);
  return { store, cache, service, made: kids.made, json, finished, over };
}
const spotOf = (id, more = {}) => ({ preflop: { id, history: END }, street: 'turn', board: BOARD.turn, flopLine: 'xx', tree: 'light', ...more });

// ---------------------------------------------------------------- a preset spot from an end of a solve
test('S2, S3: an end of a finished solve becomes a flop, a turn or a river spot, with the solve\'s ranges, its pot and what it says of where they come from; it solves', async (t) => {
  const it = await served(t);
  const id = await it.finished(THREE);
  const root = await it.json('POST', 'preflop-node', { id, node: 0, ends: true });
  assert.deepEqual(root.node.actions.map(({ code, end }) => [code, end]), [['f', null], ['r210', null], ['a', null]]);
  assert.ok(root.node.actions.every(({ child }) => child !== null));
  const plain = await it.json('POST', 'preflop-node', { id, node: 0 });
  assert.ok(plain.node.actions.every((action) => !Object.hasOwn(action, 'end')));
  // the way to the end, by the nodes; the last call of it is the end
  let node = root.node;
  for (const step of ['r210', 'f']) node = (await it.json('POST', 'preflop-node', { id, node: node.actions.find(({ code }) => code === step).child, ends: true })).node;
  assert.deepEqual(node.actions.find(({ code }) => code === 'c').end, { seats: 2, pot: 5.7, behind: 36.9 });
  assert.equal(node.actions.find(({ code }) => code === 'f').end, null);

  const flop = await it.json('POST', 'spot', spotOf(id, { street: 'flop', board: BOARD.flop, flopLine: undefined, tree: 'minimal' }));
  assert.equal(flop.status, 200, JSON.stringify(flop));
  assert.match(flop.spotId, /^flop-/);
  assert.deepEqual([flop.spec.pot, flop.spec.stack, flop.context.origin, flop.context.positions, flop.context.depth, flop.context.potType, flop.context.seated], [5.7, 36.9, 'solved', ['BB', 'BTN'], 40, 'srp', 3]);
  // one third for each of the three actions, of every class (the weights are 1 to 11 here: nothing is brought up to 1)
  assert.ok(flop.spec.ranges.every((range) => Object.keys(range).length === 169 && Math.max(...Object.values(range)) < 1), 'the reach is the weight');
  assert.ok(flop.estimate.cells > 0 && flop.estimate.maxActions > 0);
  const { ranges } = flop.context;
  assert.deepEqual(Object.keys(ranges), ['source', 'specHash', 'seats', 'stacksBb', 'anteBbPercent', 'history', 'eqr', 'abstraction', 'projection']);
  assert.deepEqual([ranges.source, ranges.history, ranges.stacksBb, ranges.anteBbPercent, ranges.eqr.id, ranges.projection], ['preflop-solver', END, [40, 40, 40], 100, 'v1', []]);
  // the spot is the one written by hand
  const byHand = { schemaVersion: 1, street: 'flop', board: BOARD.flop, pot: 5.7, stack: 36.9, ranges: flop.spec.ranges, tree: flop.spec.tree, line: null, observed: null };
  assert.equal(specDigest(normalizeSpec(flop.spec)), specDigest(normalizeSpec(byHand)));

  const turn = await it.json('POST', 'spot', spotOf(id, { flopLine: 'bet33-call' }));
  assert.equal(turn.status, 200, JSON.stringify(turn));
  assert.match(turn.spotId, /^[0-9a-f]{24}$/);
  assert.ok(turn.spec.pot > 9 && turn.spec.pot < 9.6);
  assert.deepEqual(turn.context.lines, [{ street: 'flop', line: 'bet33-call', bet: 1.881 }]);
  const river = await it.json('POST', 'spot', spotOf(id, { street: 'river', board: BOARD.river, turnLine: 'xx' }));
  assert.equal(river.status, 200);
  const dealt = await it.json('POST', 'spot', spotOf(id, { board: undefined }));
  assert.equal(dealt.spec.board.length, 4, 'a board is dealt where none is given');
  // it is solved as any spot is
  const started = await it.json('POST', 'solve', { spotId: river.spotId, iterations: 5 });
  assert.equal(started.status, 200, JSON.stringify(started));
  const { solve } = await it.over('solve', started.solve.solveId);
  assert.equal(solve.state, 'done');
  assert.equal((await it.json('POST', 'node', { solveId: solve.solveId, path: [] })).status, 200);
});

test('S10: what is no source of a spot is refused with its reason: a solve in prize money, one that stopped at its limit, an end of three seats, no end, a limped pot with a bet, no hand left', async (t) => {
  const it = await served(t);
  const id = await it.finished(THREE);
  const ask = (more, solveId = id) => it.json('POST', 'spot', spotOf(solveId, more));
  const at = (history) => ({ preflop: { id, history } });
  const icm = await it.finished({ ...THREE, payouts: [5000, 3000, 2000] });
  const stopped = await it.finished({ ...THREE, stacksBb: [41, 40, 40] }, { converged: false });
  for (const street of [{}, { street: 'flop', board: BOARD.flop, flopLine: undefined, tree: 'minimal' }]) {
    assert.deepEqual(await ask(street, icm), invalid('preflop-icm'));
    assert.deepEqual(await ask(street, stopped), invalid('preflop-unconverged'));
    for (const history of ['0r210 1c 2c', '0r210 1f', '0f 1f', '0a 1f 2c', '0r999 1f 2c', '9z']) assert.deepEqual(await ask({ ...street, ...at(history) }), invalid('preflop-end'), history);
  }
  assert.deepEqual(await ask({ ...at('0f 1l 2k'), flopLine: 'bet33-call' }), invalid('preflop-line'));
  assert.equal((await ask(at('0f 1l 2k'))).status, 200);
  // the big blind never calls: it brings nothing to the flop
  const never = await it.finished({ ...THREE, stacksBb: [42, 40, 40] }, { chance: (node, i) => (node.history === '0r210 1f' && node.actions[i] === 'c' ? 0 : 1) });
  assert.deepEqual(await ask({}, never), { status: 400, ok: false, code: 'LAB_RANGE_EMPTY' });
  // the button is there with aces alone: a last card that takes the last of them leaves nothing to solve, and no spot
  const aces = await it.finished({ ...THREE, stacksBb: [43, 40, 40] }, { chance: (node, i, c) => (node.history === '' && node.actions[i] === 'r210' && HAND_CLASSES[c] !== 'AA' ? 0 : 1) });
  assert.equal((await ask({ board: ['As', 'Ah', '2c', 'Kd'] }, aces)).status, 200);
  for (const more of [{ board: ['As', 'Ah', '2c', 'Ad'] }, { street: 'river', board: ['As', 'Ah', '2c', 'Kd', 'Ad'], turnLine: 'xx' }]) assert.deepEqual(await ask(more, aces), { status: 400, ok: false, code: 'LAB_RANGE_EMPTY' }, more.board.join());
  // the forms: what is the solve's is not to be said besides, and what a turn needs is needed
  for (const more of [{ seated: 3 }, { potType: 'srp' }, { opener: 'BTN' }, { defender: 'BB' }, { depth: 40 }, { ante: 'bb' }, { icm: { stacks: [1, 1, 1], payouts: [5000, 3000, 2000] } }, { flopLine: undefined }, { street: undefined }, { board: BOARD.flop },
    { preflop: { id } }, { preflop: { id, history: END, more: 1 } }, { preflop: { id: id.slice(8), history: END } }, { preflop: { id, history: '' } }, { preflop: { id, history: '0r210  1f' } }, { preflop: null }]) assert.deepEqual(await ask(more), { status: 400, ok: false, code: 'USAGE' }, JSON.stringify(more));
  assert.deepEqual(await it.json('POST', 'preflop-node', { id, node: 0, ends: false }), { status: 400, ok: false, code: 'USAGE' });
});

test('S10: a spot is made of a record that is done, first of what it is, then of its bytes: one that runs, was stopped or failed gives nothing, though another solve of the same game finished since', async (t) => {
  const it = await served(t, { endless: true });
  const { json } = it;
  const start = async (body) => (await json('POST', 'preflop-solve', body)).preflop;
  const small = { ...HU, stacksBb: [15, 15], anteBbPercent: 0 };
  const running = await start(small);
  const flop = { street: 'flop', board: BOARD.flop, flopLine: undefined, tree: 'minimal' };
  const from = (id, more) => json('POST', 'spot', spotOf(id, { preflop: { id, history: '0r250 1c' }, ...more }));
  assert.deepEqual(await from(running.solveId), { status: 409, ok: false, code: 'LAB_NOT_READY' });
  await json('POST', 'preflop-stop', { id: running.solveId });
  const lost = await start({ ...small, stacksBb: [15, 16] });
  it.made.at(-1).terminated = true;
  it.made.at(-1).emit('exit', 1);
  // the same games, finished by another solve
  for (const body of [small, { ...small, stacksBb: [15, 16] }]) await it.finished(body);
  for (const street of [{}, flop]) {
    assert.deepEqual(await from(running.solveId, street), { status: 404, ok: false, code: 'LAB_NOT_FOUND' }, 'stopped');
    assert.deepEqual(await from(lost.solveId, street), { status: 500, ok: false, code: 'LAB_FAILED' }, 'failed');
    assert.deepEqual(await from(`preflop-${'0'.repeat(24)}`, street), { status: 404, ok: false, code: 'LAB_NOT_FOUND' }, 'unknown');
  }
  // the bytes gone from memory (two are held) and from the disk: a chip solve is gone, one in prize money is what it is
  const chip = await it.finished(THREE);
  const icm = await it.finished({ ...THREE, payouts: [5000, 3000, 2000] });
  for (const stack of [31, 32]) { const id = await it.finished({ ...THREE, stacksBb: [stack, 40, 40] }); assert.equal((await json('POST', 'preflop-node', { id, node: 0 })).status, 200); }
  assert.equal((await json('POST', 'spot', spotOf(chip))).status, 200, 'read back from the disk');
  for (const stack of [31, 32]) await it.finished({ ...THREE, stacksBb: [stack, 40, 40] });
  fs.rmSync(it.cache, { recursive: true, force: true });
  assert.deepEqual(await json('POST', 'spot', spotOf(chip)), { status: 404, ok: false, code: 'LAB_NOT_FOUND', reason: 'gone' });
  assert.deepEqual(await json('POST', 'spot', spotOf(icm)), invalid('preflop-icm'));
});

test('S10: a result that is not of the tree its request makes is a fault: nothing of it is said, neither a node\'s ends nor a spot', async (t) => {
  const it = await served(t);
  const id = await it.finished(THREE, { change: (result) => { result.nodes[1] = { ...result.nodes[1], history: '0r220' }; } });
  assert.deepEqual(await it.json('POST', 'spot', spotOf(id)), { status: 500, ok: false, code: 'LAB_FAILED' });
  assert.deepEqual(await it.json('POST', 'preflop-node', { id, node: 0, ends: true }), { status: 500, ok: false, code: 'LAB_FAILED' });
  assert.equal((await it.json('POST', 'preflop-node', { id, node: 0 })).status, 200);
});

// ---------------------------------------------------------------- a hand of a two-seat table
const HANDS = { hero: 'BTN/SB', holes: { user: ['As', 'Kd'] }, board: BOARD.river, script: { preflop: { 'BTN/SB': [['raise', 150]], BB: [['call']] },
  flop: { BB: [['check'], ['call']], 'BTN/SB': [['raise', 90]] }, turn: { BB: [['check']], 'BTN/SB': [['check']] }, river: { BB: [['check']], 'BTN/SB': [['check']] } } };
const duel = (more = {}) => playScriptedHands(newDir('game'), { aiCount: 1, startStack: 2000, ante: 100, hands: [HANDS], ...more });
const readerOf = (game, more = {}) => async (_gameId, handNo) => { more.before?.(); return { replay: game.replays[handNo - 1], game: { mode: 'tournament' } }; };
const decision = (game, street) => game.replays[0].actions.find((action) => action.playerId === HOST_ID && action.street === street).decisionId;
const askFor = (game, street, more = {}) => ({ gameId: game.gameId, handNo: 1, decisionId: decision(game, street), tree: street === 'flop' ? 'minimal' : 'light', ranges: 'preflop', ...(street === 'flop' ? { street } : {}), ...more });

test('S7: a hand of a two-seat table with an ante: its decisions are listed as ones that may be asked for, one without a solve says which game to solve, and once that is solved it is a spot', async (t) => {
  const game = await duel();
  const it = await served(t, { readHand: readerOf(game) });
  const { json } = it;
  const list = await json('GET', `hand?game=${game.gameId}&hand=1&ranges=preflop`);
  assert.equal(list.status, 200, JSON.stringify(list));
  assert.deepEqual([list.tournament, list.bigBlind, Object.hasOwn(list, 'table')], [true, 50, false]);
  assert.deepEqual(list.decisions.map(({ street, eligible, reason }) => [street, eligible, reason]), [['flop', true, null], ['turn', true, null], ['river', true, null]]);
  // the lists there were refuse the same hand as ever
  assert.ok((await json('GET', `hand?game=${game.gameId}&hand=1`)).decisions.every(({ reason }) => reason === 'ante' || reason === 'street'));
  const wanted = { seats: 2, stacksBb: [40, 40], anteBbPercent: 100, payouts: null };
  for (const street of ['flop', 'turn', 'river']) for (const eqr of ['v1', 'v2']) {
    assert.deepEqual(await json('POST', 'hand-spot', askFor(game, street, { eqr })), { status: 200, ok: true, eligible: false, reason: 'preflop-unsolved', preflop: { ...wanted, eqr } }, `${street} ${eqr}`);
  }
  assert.equal(it.made.length, 0, 'the lab starts no solve on its own');
  const unsolved = await json('POST', 'hand-spot', askFor(game, 'turn'));
  assert.deepEqual(unsolved.preflop, { ...wanted, eqr: 'v1' }, 'no table named: v1\'s');
  // the body as it was given
  const started = await json('POST', 'preflop-solve', unsolved.preflop);
  assert.equal(started.status, 200, JSON.stringify(started));
  assert.equal((await it.over('preflop-solve', started.preflop.solveId)).summary.converged, true);
  for (const street of ['flop', 'turn', 'river']) {
    const got = await json('POST', 'hand-spot', askFor(game, street));
    assert.equal(got.eligible, true, `${street} ${JSON.stringify(got)}`);
    assert.match(got.spotId, street === 'flop' ? /^flop-/ : /^[0-9a-f]{24}$/);
    assert.equal(Object.hasOwn(got, 'estimate'), street === 'flop');
    assert.deepEqual([got.context.origin, got.context.gameId, got.context.seated, got.context.positions], ['replay', game.gameId, 2, ['BB', 'SB']]);
    const { ranges } = got.context;
    assert.deepEqual([ranges.source, ranges.history, ranges.eqr.id, ranges.projection, ranges.depthBb], ['preflop-solver', '0r300 1c', 'v1', [], 40]);
    assert.deepEqual([ranges.played.blind, ranges.played.pot, ranges.played.behind], [50, { chips: 350, solved: 7 }, { chips: 1800, solved: 36 }]);
  }
  // of the other table there is still none
  assert.equal((await json('POST', 'hand-spot', askFor(game, 'turn', { eqr: 'v2' }))).reason, 'preflop-unsolved');
  // the turn decision is solved as any turn decision
  const turn = await json('POST', 'hand-spot', askFor(game, 'turn'));
  const solving = await json('POST', 'solve', { spotId: turn.spotId, iterations: 3 });
  assert.equal(solving.status, 200, JSON.stringify(solving));
  assert.equal((await it.over('solve', solving.solve.solveId)).solve.state, 'done');
});

test('S7: the game a hand asks for is its own: its ante and each seat\'s stack, not one that is near it', async (t) => {
  // the same stacks without an ante: a solve with one is another game's
  const game = await duel({ ante: undefined });
  const it = await served(t, { readHand: readerOf(game) });
  const plain = { ...HU, anteBbPercent: 0 };
  writeCrafted(it.cache, HU, { chance: even });
  const none = await it.json('POST', 'hand-spot', askFor(game, 'turn'));
  assert.deepEqual([none.reason, none.preflop.stacksBb, none.preflop.anteBbPercent], ['preflop-unsolved', [40, 40], 0]);
  writeCrafted(it.cache, plain, { chance: even });
  const found = await it.json('POST', 'hand-spot', askFor(game, 'turn'));
  assert.deepEqual([found.eligible, found.context.ranges.anteBbPercent, found.context.ranges.played.pot.solved, found.context.ranges.played.behind.solved], [true, 0, 6, 37]);
  // the second hand: what the first one moved, by seat
  const two = await playScriptedHands(newDir('game'), { aiCount: 1, startStack: 2000, ante: 100, hands: [HANDS, { ...HANDS, hero: 'BB', holes: { user: ['As', 'Kd'] } }] });
  const second = two.replays[1];
  const { decisionId } = second.actions.find((action) => action.playerId === HOST_ID && action.street === 'turn');
  const ask = { gameId: two.gameId, handNo: 2, decisionId, tree: 'light', ranges: 'preflop' };
  const after = await served(t, { readHand: readerOf(two) });
  const { preflop } = await after.json('POST', 'hand-spot', ask);
  const seated = ['BTN/SB', 'BB'].map((position) => second.startStacks[Object.keys(second.positions).find((id) => second.positions[id] === position)] / 50);
  assert.notEqual(seated[0], seated[1]);
  assert.deepEqual([preflop.stacksBb, preflop.anteBbPercent], [seated, 100]);
  writeCrafted(after.cache, { ...HU, stacksBb: [...seated].reverse() }, { chance: even });
  assert.equal((await after.json('POST', 'hand-spot', ask)).reason, 'preflop-unsolved', 'the seats the other way round are another game');
  writeCrafted(after.cache, { ...HU, stacksBb: seated }, { chance: even });
  assert.equal((await after.json('POST', 'hand-spot', ask)).eligible, true);
});

test('S7: a tournament hand with a solve\'s ranges is solved in chips, whatever it was played for: that is not even read; a hand with the chart\'s, asked for so, is solved for its prizes', async (t) => {
  const two = await duel();
  // (four dealt in: the button opens, the big blind calls)
  const four = await playScriptedHands(newDir('game'), { aiCount: 3, hands: [{ ...HANDS, hero: 'BTN', script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
    turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } }] });
  const games = { two, four };
  const pays = { two: [6000, 4000], four: [4000, 3000, 2000, 1000] };
  const reads = [];
  const it = await served(t, { readHand: async (id, handNo) => ({ replay: games[id].replays[handNo - 1], game: { mode: 'tournament' } }),
    readTerms: async (id) => { reads.push(id); return { payouts: { presetId: 'custom', shares: pays[id] }, ante: null, result: null }; } });
  writeCrafted(it.cache, HU, { chance: even });
  for (const street of ['flop', 'turn', 'river']) {
    const got = await it.json('POST', 'hand-spot', askFor(two, street, { gameId: 'two' }));
    assert.deepEqual([got.eligible, got.context.ranges.source, Object.hasOwn(got.context, 'prizes'), got.spec.utility?.kind ?? 'chip', reads.length], [true, 'preflop-solver', false, 'chip', 0], street);
  }
  for (const street of ['flop', 'river']) {
    const got = await it.json('POST', 'hand-spot', { gameId: 'four', handNo: 1, decisionId: decision(four, street), tree: street === 'flop' ? 'minimal' : 'light', prizes: true, ...(street === 'flop' ? { street } : {}) });
    assert.deepEqual([got.eligible, got.context.prizes?.basis, reads.splice(0)], [true, 'icm', ['four']], `${street} ${JSON.stringify(got).slice(0, 300)}`);
  }
});

test('S7: a solve of the same game in prize money or of the other table is not that game\'s; one that stopped at its limit is no source; one back from the disk is; the shape\'s limit is its own refusal', async (t) => {
  const game = await duel();
  const it = await served(t, { readHand: readerOf(game) });
  const { json, cache } = it;
  writeCrafted(cache, { ...HU, payouts: [6000, 4000] });
  writeCrafted(cache, { ...HU, eqr: 'v2' }, { converged: false });
  assert.equal((await json('POST', 'hand-spot', askFor(game, 'turn'))).reason, 'preflop-unsolved');
  assert.deepEqual(await json('POST', 'hand-spot', askFor(game, 'turn', { eqr: 'v2' })), { status: 200, ok: true, eligible: false, reason: 'preflop-unconverged' });
  writeCrafted(cache, HU, { chance: even });
  assert.equal((await json('POST', 'hand-spot', askFor(game, 'turn'))).eligible, true);
  // (pushed out of what is held by two others, it is read again; and with the disk's copy gone too there is none)
  for (const stack of [20, 21]) await it.finished({ ...HU, stacksBb: [stack, 20] });
  assert.equal((await json('POST', 'hand-spot', askFor(game, 'turn'))).eligible, true);
  for (const stack of [20, 21]) await it.finished({ ...HU, stacksBb: [stack, 20] });
  fs.rmSync(cache, { recursive: true, force: true });
  assert.equal((await json('POST', 'hand-spot', askFor(game, 'turn'))).reason, 'preflop-unsolved');
  // a tree of the flop too large for it: refused as a flop's is, the preflop solve found
  const deep = await duel({ startStack: 5000 });
  const other = await served(t, { readHand: readerOf(deep) });
  writeCrafted(other.cache, { ...HU, stacksBb: [100, 100] }, { chance: even });
  const large = await other.json('POST', 'hand-spot', askFor(deep, 'flop', { tree: 'standard' }));
  assert.deepEqual([large.status, large.code, large.reason, large.depth], [413, 'LAB_TOO_LARGE', 'shape', 100]);
  for (const [body, code] of [[askFor(deep, 'turn', { tree: 'huge' }), 'LAB_SPEC_INVALID'], [askFor(deep, 'turn', { tree: 'minimal' }), 'LAB_SPEC_INVALID'], [askFor(deep, 'turn', { eqr: 'v9' }), 'LAB_SPEC_INVALID'], [{ ...askFor(deep, 'turn'), ranges: 'chart' }, 'USAGE'],
    [{ ...askFor(deep, 'turn'), ranges: undefined, eqr: 'v1' }, 'USAGE']]) assert.equal((await other.json('POST', 'hand-spot', body)).code, code, JSON.stringify(body));
  // the big blind never calls in the solve: it has no range to be there with
  writeCrafted(other.cache, { ...HU, stacksBb: [100, 100], eqr: 'v2' }, { chance: (node, i) => (node.history === '0r300' && node.actions[i] === 'c' ? 0 : 1) });
  for (const street of ['flop', 'turn']) assert.deepEqual(await other.json('POST', 'hand-spot', askFor(deep, street, { eqr: 'v2' })), { status: 400, ok: false, code: 'LAB_RANGE_EMPTY' });
});

test('S5: a table of more seats has no such list; a hand of two dealt in at a larger table has one; other seats\' cards and what came later change nothing', async (t) => {
  const six = await playScriptedHands(newDir('game'), { startStack: 2000, hands: [{ ...HANDS, hero: 'BTN', script: { ...HANDS.script, preflop: { BTN: [['raise', 125]], BB: [['call']] } } }] });
  const more = await served(t, { readHand: readerOf(six) });
  assert.deepEqual(await more.json('GET', `hand?game=${six.gameId}&hand=1&ranges=preflop`), { status: 200, ok: true, gameId: six.gameId, handNo: 1, bigBlind: 50, decisions: [], tournament: true, table: 'more' });
  assert.deepEqual(await more.json('POST', 'hand-spot', { gameId: six.gameId, handNo: 1, decisionId: six.replays[0].actions.find((action) => action.playerId === HOST_ID && action.street === 'turn').decisionId, ranges: 'preflop' }), { status: 200, ok: true, eligible: false, reason: 'no-solved-range' });
  const said = [];
  const villain = (game) => Object.keys(game.positions[0]).find((pid) => pid !== HOST_ID);
  const first = await duel();
  for (const hand of [HANDS, { ...HANDS, holes: { user: ['As', 'Kd'], [villain(first)]: ['2h', '2d'] }, board: ['Ks', '9d', '4c', '7h', 'Ah'], script: { ...HANDS.script, river: { BB: [['raise', 200]], 'BTN/SB': [['fold']] } } }]) {
    const game = await duel({ hands: [hand] });
    const it = await served(t, { readHand: readerOf(game) });
    writeCrafted(it.cache, HU);
    const list = await it.json('GET', `hand?game=${game.gameId}&hand=1&ranges=preflop`);
    const got = await it.json('POST', 'hand-spot', askFor(game, 'turn'));
    assert.equal(got.eligible, true, JSON.stringify(got));
    const { gameId: _game, ...context } = got.context;
    said.push({ rows: list.decisions.filter(({ street }) => street !== 'river'), spec: got.spec, context, hero: got.hero });
  }
  assert.deepEqual(said[1], said[0]);
});

// ---------------------------------------------------------------- the gate
test('S10: while a measurement run is open every request for a solve\'s ranges is GRID_LOCKED, the replay not read, whatever its street; one that opens meanwhile keeps every answer in', async (t) => {
  const game = await duel();
  let reads = 0;
  let opening = null;
  const it = await served(t, { readHand: async (gameId, handNo) => { reads += 1; opening?.(); if (handNo === 9) throw Object.assign(new Error('busy'), { code: 'REPLAY_BUSY' }); return readerOf(game)(gameId, handNo); } });
  const { store, json } = it;
  const id = await it.finished(THREE);
  const stopped = await it.finished({ ...THREE, stacksBb: [41, 40, 40] }, { converged: false });
  const spots = [spotOf(id), spotOf(stopped), spotOf(id, { street: 'flop', board: BOARD.flop, flopLine: undefined, tree: 'minimal' }), spotOf(id, { seated: 3 }), spotOf(`preflop-${'0'.repeat(24)}`)];
  const hands = [askFor(game, 'turn'), askFor(game, 'flop'), askFor(game, 'turn', { handNo: 9 }), askFor(game, 'turn', { tree: 'huge' })];
  // (with a solve's ranges a hand is solved in chips, and its ante is of the game that was solved: neither what it was played for nor the ante is asked for besides)
  const prized = ['turn', 'flop'].flatMap((street) => [askFor(game, street, { prizes: true }), askFor(game, street, { ante: true })]);
  // a spot of three players names no preflop solve, nor the other way round
  const both = [spotOf(id, { players: 3 }), { players: 3, seated: 6, opener: 'BTN', caller: 'SB', street: 'turn', tree: 'small', depth: 100, flopLine: 'xx', preflop: { id, history: '0r210 1f 2c' } }];
  const lists = [`hand?game=${game.gameId}&hand=1&ranges=preflop`, `hand?game=${game.gameId}&hand=9&ranges=preflop`, `hand?game=${game.gameId}&hand=x&ranges=preflop`, `hand?game=${game.gameId}&hand=1&ranges=preflop&street=flop`, `hand?game=${game.gameId}&hand=1&ranges=preflop&ante=1`];
  session(store, openRun());
  for (const body of [...spots, ...both]) assert.deepEqual(await json('POST', 'spot', body), LOCKED, JSON.stringify(body));
  for (const body of [...hands, ...prized]) assert.deepEqual(await json('POST', 'hand-spot', body), LOCKED, JSON.stringify(body));
  for (const route of lists) assert.deepEqual(await json('GET', route), LOCKED, route);
  assert.deepEqual(await json('POST', 'preflop-node', { id, node: 0, ends: true }), LOCKED);
  assert.equal(reads, 0);
  session(store, null);
  for (const route of lists.slice(3)) assert.deepEqual(await json('GET', route), { status: 400, ok: false, code: 'USAGE' }, route);
  for (const body of both) assert.deepEqual(await json('POST', 'spot', body), { status: 400, ok: false, code: 'USAGE' }, JSON.stringify(body));
  for (const body of prized) assert.deepEqual(await json('POST', 'hand-spot', body), { status: 400, ok: false, code: 'USAGE' }, JSON.stringify(body));
  assert.equal((await json('GET', lists[1])).code, 'REPLAY_BUSY');
  // a run that opens while the replay is read: the list, a spot, "no solve" with the game it names, and a replay that is busy are all kept in
  opening = () => { session(store, openRun()); };
  for (const body of hands.slice(0, 3)) { session(store, null); assert.deepEqual(await json('POST', 'hand-spot', body), LOCKED, JSON.stringify(body)); }
  writeCrafted(it.cache, HU);
  for (const body of hands.slice(0, 2)) { session(store, null); assert.deepEqual(await json('POST', 'hand-spot', body), LOCKED, JSON.stringify(body)); }
  for (const route of lists.slice(0, 2)) { session(store, null); assert.deepEqual(await json('GET', route), LOCKED, route); }
  // the service itself, the route aside
  const sent = [];
  const send = Object.assign((payload) => { sent.push(payload); }, { refuse: (error) => { sent.push(error.code); } });
  for (const asked of [() => it.service.handSpot(askFor(game, 'turn'), send), () => it.service.handSolved({ gameId: game.gameId, handNo: 1 }, send)]) {
    session(store, null);
    await assert.rejects(asked(), { code: 'GRID_LOCKED' });
  }
  // (a spot of a solve reads no replay: the run is open by the time it is said)
  session(store, openRun());
  for (const body of [spotOf(id), spotOf(id, { street: 'flop', board: BOARD.flop, flopLine: undefined, tree: 'minimal' })]) await assert.rejects(it.service.spot(body, send), { code: 'GRID_LOCKED' }, body.street);
  assert.deepEqual(sent.filter((one) => one !== 'GRID_LOCKED'), []);
  opening = null;
  session(store, null);
});

// ---------------------------------------------------------------- what is written, and what is not
test('S8: a spot of a solve, and an edit of it, write nothing: no chart view, no trainer row; its questions carry no id; no bot is asked against it. The chart\'s spots still do', async (t) => {
  const it = await served(t, { dealSeed: () => 7 });
  const { json, store } = it;
  // (100 big blinds and no ante: what the trainer record is of, but for where its ranges come from)
  const deep = { seats: 3, stacksBb: [100, 100, 100], anteBbPercent: 0, payouts: null };
  const id = await it.finished(deep);
  const files = () => Object.fromEntries((fs.existsSync(path.join(store, '.training')) ? fs.readdirSync(path.join(store, '.training')) : []).filter((name) => name.endsWith('.json')).sort().map((name) => [name, fs.readFileSync(training(store, name), 'utf8')]));
  const river = { street: 'river', board: BOARD.river, flopLine: 'xx', turnLine: 'xx', tree: 'light', preflop: { id, history: '0r230 1f 2c' } };
  const made = await json('POST', 'spot', river);
  assert.equal(made.status, 200, JSON.stringify(made));
  assert.equal(made.context.depth, 100);
  const editor = await json('POST', 'spot-ranges', { spotId: made.spotId });
  assert.equal(editor.status, 200, 'the editor opens on it');
  const edited = await json('POST', 'spot-edit', { spotId: made.spotId, ranges: [made.spec.ranges[0], { AA: 1, KQs: 1, T9s: 1 }] });
  assert.deepEqual([edited.status, edited.context.origin, edited.context.edited, edited.context.ranges], [200, 'solved', [false, true], made.context.ranges]);
  let previous = null;
  const flop = await json('POST', 'spot', { street: 'flop', board: BOARD.flop, tree: 'minimal', preflop: { id: await it.finished({ ...deep, stacksBb: [15, 15, 15] }), history: '0r200 1f 2c' } });
  assert.equal(flop.status, 200, JSON.stringify(flop));
  const smallFlop = await json('POST', 'spot-edit', { spotId: flop.spotId, ranges: [{ AA: 1, KQs: 1, T9s: 1 }, { QQ: 1, AKo: 1, JTs: 1 }] });
  for (const { spotId } of [made, edited, smallFlop]) {
    const started = await json('POST', 'solve', { spotId, iterations: 3, ...(previous ? { replace: previous } : {}) });
    assert.equal(started.status, 200, JSON.stringify(started));
    previous = started.solve.solveId;
    const { solve } = await it.over('solve', previous);
    assert.equal(solve.state, 'done');
    const { revision } = solve;
    for (const apart of [{}, { apart: true }]) {
      const { status, question } = await json('POST', 'deal', { solveId: previous, revision, ...apart });
      assert.equal(status, 200);
      assert.equal(Object.hasOwn(question, 'questionId'), false);
      const graded = await json('POST', 'grade', { solveId: previous, path: question.path, side: question.side, hand: question.hand, action: 0, revision });
      assert.equal(graded.status, 200, JSON.stringify(graded));
    }
  }
  assert.deepEqual(files(), {}, 'nothing is written');
  assert.deepEqual(await json('POST', 'solve', { spotId: made.spotId, iterations: 3, replace: previous, exploit: { policyId: (await json('GET', 'presets')).exploit.policies[0], side: 0 } }), invalid('exploit-spot'));
  // locks set by hand are taken: the ranges are only where they come from
  const again = await json('POST', 'solve', { spotId: made.spotId, iterations: 3, replace: previous });
  const { solve } = await it.over('solve', again.solve.solveId);
  const root = await json('POST', 'node', { solveId: solve.solveId, path: [] });
  const locked = await json('POST', 'solve', { spotId: made.spotId, iterations: 3, replace: solve.solveId, locks: [{ path: [], frequencies: root.node.actions.map((_, k) => (k === 0 ? 1 : 0)) }], basis: { revision: solve.revision } });
  assert.equal(locked.status, 200, JSON.stringify(locked));
  assert.deepEqual(files(), {});
  // the same steps on a spot of the chart write what they always wrote
  await it.over('solve', locked.solve.solveId);
  const chart = await json('POST', 'spot', RIVER);
  const third = await json('POST', 'solve', { spotId: chart.spotId, iterations: 3, replace: locked.solve.solveId });
  const last = (await it.over('solve', third.solve.solveId)).solve;
  const { question } = await json('POST', 'deal', { solveId: last.solveId, revision: last.revision });
  assert.equal((await json('POST', 'answer', { questionId: question.questionId, action: 0 })).recorded, true);
  assert.ok(Object.keys(files()).includes('lab-trainer.json') && Object.keys(files()).length > 1, Object.keys(files()).join());
});

test('the page asks whether a spot\'s ranges may come from a preflop solve, and only then is it said', async (t) => {
  const { json } = await served(t);
  assert.equal(Object.hasOwn(await json('GET', 'presets'), 'solvedRanges'), false);
  assert.equal((await json('GET', 'presets?solvedRanges=1')).solvedRanges, 1);
});
