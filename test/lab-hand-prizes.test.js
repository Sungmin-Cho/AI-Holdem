// A played tournament hand of the lab's hand tab, solved for the prizes of its game (#545 PR-C2; tools/lab-service.js handSpot, training/solver/
// analysis-prizes.js handPrizes): what each structure is solved for and what is said of it, what a status says that did not pass
// the gate, the loss in big blinds of the whole pool, and that without `prizes: true` nothing is other than it was.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createLabService } from '../tools/lab-service.js';
import { startDrillServer } from '../tools/drill-server.js';
import { labChart, labGate } from '../tools/drill-cli.js';
import { createReplayLibrary } from '../tools/replay-library.js';
import { handInput, planDecision } from '../training/solver/analysis-plan.js';
import { specDigest } from '../training/solver/spot.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { GAME, gameOf } from './helpers/lab-analysis-game.mjs';
import { flopWorkers, openRun } from './helpers/lab-flop-worker.mjs';
import { playScriptedHands } from './helpers/solver-replay-fixture.mjs';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const TOKEN = 'lab-hand-prizes-token';
const HAND = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: ['Ks', '9d', '4c', '7h', '2s'],
  script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
    turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } };
// The same hand at blinds of 100 and 200.
const HAND4 = { ...HAND, script: { preflop: { BTN: [['raise', 500]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 360]] },
  turn: { BB: [['check'], ['call']], BTN: [['raise', 1332]] }, river: { BB: [['check']], BTN: [['check']] } } };
const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' };
// Four players are dealt in: what each structure leaves for them to play for.
const TERMS = {
  'winner-take-all': [10000],
  flat: [2500, 2500, 2500, 2500],
  linear: [4000, 2000, 2000, 2000],
  icm: [4000, 3000, 2000, 1000],
  bubble: [5000, 3000, 2000],
};
const termsOf = (shares) => ({ payouts: { presetId: 'custom', shares }, ante: null, result: null });

const stores = createOwnedTempDir('lab-hand-prizes');
const newStore = () => fs.mkdtempSync(path.join(stores, 'store-'));
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(found, what) { for (let k = 0; k < 4000; k += 1) { const got = await found(); if (got) return got; await sleep(2); } throw new Error(`not in time: ${what}`); }
const codeOf = async (promise) => { try { await promise; return null; } catch (error) { return error.code ?? String(error); } };
const session = (store, value) => {
  const file = path.join(store, '.training', 'drill-session.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (value === null) fs.rmSync(file, { force: true }); else fs.writeFileSync(file, JSON.stringify(value));
};
/** Every name in a value, however deep. */
const namesIn = (value) => (value === null || typeof value !== 'object' ? [] : [...(Array.isArray(value) ? [] : Object.keys(value)), ...Object.values(value).flatMap(namesIn)]);
const numbersIn = (value) => (typeof value === 'number' ? [value] : value === null || typeof value !== 'object' ? [] : Object.values(value).flatMap(numbersIn));

let four = null;
/** A hand of a table of four, the host on the button to the river. */
const played = async () => (four ??= await playScriptedHands(newStore(), { aiCount: 3, hands: [HAND] }));

/** A lab whose played hand is of a tournament that pays `shares` (null: they cannot be read), or of a cash game. */
async function lab(t, { shares = TERMS.icm, mode = 'tournament', game = null, ...options } = {}) {
  const { replays } = game ?? await played();
  const solver = flopWorkers();
  const store = newStore();
  const reads = [];
  const service = createLabService({ storeDir: store, createWorker: solver.createWorker, threads: () => 2, playing: () => false, maxThreads: 8,
    readHand: async (_gameId, handNo) => ({ replay: replays[handNo - 1], game: { mode } }),
    readTerms: async (gameId) => { reads.push(gameId); if (shares === null) throw Object.assign(new Error('injected'), { code: 'REPLAY_UNAVAILABLE' }); return termsOf(shares); }, ...options });
  t.after(() => service.dispose().catch(() => {}));
  const decisionOf = (street) => replays[0].actions.find((action) => action.playerId === 'user' && action.street === street).decisionId;
  const spot = (street = 'river', extra = { prizes: true }) => service.handSpot({ gameId: 'g1', handNo: 1, decisionId: decisionOf(street), tree: street === 'flop' ? 'minimal' : 'light', ...(street === 'flop' ? { street } : {}), ...extra }, () => {});
  const solved = async (spotId, more = {}) => {
    const { solveId } = await service.solve({ spotId, iterations: 6, ...more });
    return until(async () => { const status = await service.status(solveId, () => {}); return ['running', 'starting'].includes(status.state) ? null : status; }, 'the solve ends');
  };
  return { service, store, reads, spot, solved, decisionOf, made: solver.made };
}
const without = ({ spotId: _id, ...said }) => said;

test('what a played tournament hand is solved for: the chips where they say it, the prizes where they do not, and which it is goes with the spot', async (t) => {
  for (const street of ['river', 'turn', 'flop']) {
    const chips = without(await (await lab(t)).spot(street, {}));
    assert.deepEqual([chips.eligible, chips.spec.utility, chips.context.prizes], [true, undefined, undefined], street);
    // One place is paid, or what is paid cannot be read: what the lab always said.
    for (const shares of [TERMS['winner-take-all'], null]) assert.deepEqual(JSON.stringify(without(await (await lab(t, { shares })).spot(street))), JSON.stringify(chips), `${street} ${shares}`);
    for (const [basis, contested] of [['flat', 0], ['linear', 2000]]) {
      const said = without(await (await lab(t, { shares: TERMS[basis] })).spot(street));
      assert.deepEqual(said, { ...chips, context: { ...chips.context, prizes: { basis, contested } } }, `${street} ${basis}`);
    }
    for (const [name, contested, payouts] of [['icm', 6000, [3000, 2000, 1000]], ['bubble', 10000, [5000, 3000, 2000]]]) {
      const said = without(await (await lab(t, { shares: TERMS[name] })).spot(street));
      const { utility, ...rest } = said.spec;
      assert.deepEqual([rest, said.hero, said.context], [chips.spec, chips.hero, { ...chips.context, prizes: { basis: 'icm', contested } }], `${street} ${name}`);
      assert.deepEqual([utility.kind, utility.payouts, utility.contested, utility.stacks.length], ['icm', payouts, contested === 10000 ? undefined : contested, 4], `${street} ${name}`);
      // (The stacks are those behind as the street began, in the order the seats act before the flop.)
      assert.deepEqual(utility.seats.map((seat) => utility.stacks[seat]), [said.spec.stack, said.spec.stack], `${street} ${name}`);
    }
  }
});

test('a table no solve for the prizes can be made of is solved in chips, and that is said', async (t) => {
  const first = await playScriptedHands(newStore(), { aiCount: 3, startStack: 20000, blinds0: [100, 200], hands: [HAND4] });
  const folds = Object.entries(first.positions[0]).find(([id, label]) => id !== 'user' && !['BTN', 'SB', 'BB'].includes(label))[0];
  const seats = Object.keys(first.positions[0]);
  // A seat that folded has one chip, half a hundredth of a big blind.
  const game = await playScriptedHands(newStore(), { aiCount: 3, startStack: 20000, blinds0: [100, 200], stacks: Object.fromEntries(seats.map((id) => [id, id === folds ? 1 : 20000])), hands: [HAND4] });
  for (const street of ['river', 'flop']) {
    const chips = without(await (await lab(t, { game })).spot(street, {}));
    assert.equal(chips.eligible, true, JSON.stringify(chips));
    const said = without(await (await lab(t, { game })).spot(street));
    assert.deepEqual(said, { ...chips, context: { ...chips.context, prizes: { basis: 'unsolvable', contested: 6000 } } }, street);
    // (Where the chips say it, the stacks need not make a solve.)
    assert.deepEqual(without(await (await lab(t, { game, shares: TERMS.linear })).spot(street)).context.prizes, { basis: 'linear', contested: 2000 });
  }
});
test('the table it is solved at is the one of that street: every seat dealt in with what it had left, in the order they act before the flop', async (t) => {
  const PUT = { UTG: 0, BTN: 125 + 90, SB: 25, BB: 125 + 90 }; // before the turn
  // The fifth seat has two big blinds, is all in for them in the first hand, and is out of the second.
  const LOST = { hero: 'UTG', holes: { user: ['Ah', 'Ad'], p4: ['8c', '3s'] }, board: ['Kc', '9s', '4d', '7h', '2h'], script: { preflop: { UTG: [['raise', 300]], BB: [['call']] } } };
  for (const hero of ['BTN', 'BB']) {
    for (const [dealt, before] of [[{ user: 5000, p1: 4100, p2: 6200, p3: 7300 }, []], [{ user: 5000, p1: 4100, p2: 6200, p3: 7300, p4: 100 }, [LOST]]]) {
      const game = await playScriptedHands(newStore(), { aiCount: Object.keys(dealt).length - 1, stacks: dealt, carry: true, hands: [...before, { ...HAND, hero }] });
      const replay = game.replays[before.length];
      const seat = Object.fromEntries(Object.entries(game.positions[before.length]).map(([id, label]) => [label, id]));
      const order = ['UTG', 'BTN', 'SB', 'BB'];
      assert.deepEqual(Object.keys(seat).sort(), [...order].sort(), 'four are dealt in');
      const stacks = replay.startStacks;
      const all = (of) => Object.values(of).reduce((sum, chips) => sum + chips, 0);
      assert.deepEqual([all(stacks), before.length > 0 && stacks.user], [all(dealt), before.length > 0 && 5000 + 100 + 25], 'what the seat that is out had is won');
      const it = await lab(t, { game });
      const decisionId = replay.actions.find((action) => action.playerId === 'user' && action.street === 'turn').decisionId;
      const { spec, hero: own } = await it.service.handSpot({ gameId: 'g1', handNo: before.length + 1, decisionId, tree: 'light', prizes: true }, () => {});
      assert.deepEqual(spec.utility.stacks, order.map((label) => (stacks[seat[label]] - PUT[label]) / 50), `${hero} ${before.length}`);
      // (The big blind acts first after the flop, the button last.)
      assert.deepEqual([spec.utility.seats, own.side], [[order.indexOf('BB'), order.indexOf('BTN')], hero === 'BB' ? 0 : 1]);
      assert.equal(new Set(spec.utility.stacks).size, 4);
    }
  }
});

test('a bet or a raise that leaves a chip behind is no all-in: what the hand is worth in prizes is not said of the one it would be solved as', async (t) => {
  const BEHIND = 9_750_000; // what both have on the turn, at blinds of 50,000 and 100,000
  const deep = (turn) => playScriptedHands(newStore(), { aiCount: 3, startStack: 10_000_000, blinds0: [50_000, 100_000], hands: [{ ...HAND,
    script: { preflop: { BTN: [['raise', 250_000]], BB: [['call']] }, flop: { BB: [['check']], BTN: [['check']] }, turn } }] });
  const own = (amount) => ({ BB: [['check'], ['fold']], BTN: [['raise', amount]] });
  const facing = (amount) => ({ BB: [['raise', amount]], BTN: [['fold']] });
  const raised = (amount) => ({ BB: [['raise', 1_000_000], ['fold']], BTN: [['raise', amount]] });
  for (const [what, turn] of [['bet', own], ['bet before it', facing], ['raise', raised]]) {
    for (const [left, basis] of [[1, 'rounded'], [10, 'icm'], [0, 'icm']]) {
      const game = await deep(turn(BEHIND - left));
      const chips = without(await (await lab(t, { game })).spot('turn', {}));
      assert.equal(chips.eligible, true, `${what} ${left}: ${JSON.stringify(chips)}`);
      const said = without(await (await lab(t, { game })).spot('turn'));
      assert.deepEqual(said.context.prizes, { basis, contested: 6000 }, `${what}, ${left} left`);
      // In chips, as it is without the prizes: only what is said of it is other.
      if (basis === 'rounded') assert.deepEqual(said, { ...chips, context: { ...chips.context, prizes: said.context.prizes } }, what);
    }
  }
  const game = await deep(own(BEHIND - 1));
  for (const [shares, prizes] of [[TERMS.linear, { basis: 'rounded', contested: 2000 }], [TERMS.flat, { basis: 'flat', contested: 0 }], [TERMS['winner-take-all'], undefined]]) {
    assert.deepEqual((await (await lab(t, { game, shares })).spot('turn')).context.prizes, prizes, `${shares}`);
  }
  // Nor is a loss of prize money said of the comparison.
  const it = await lab(t, { game, shares: TERMS.linear, createWorker: () => told({ status: OVER }) });
  const { solveId } = await it.solved((await it.spot('turn')).spotId);
  const { grade } = await it.service.grade({ solveId, path: [], side: 0, hand: ['As', 'Kd'], action: 0 }, () => {});
  assert.deepEqual([grade.comparable, Object.hasOwn(grade, 'prize')], [true, false]);
});

test('the prizes are read for a tournament hand that can be solved and was asked for with them, and for nothing else', async (t) => {
  for (const [options, street, extra, count] of [[{}, 'river', { prizes: true }, 1], [{}, 'flop', { prizes: true }, 1], [{}, 'river', {}, 0], [{}, 'flop', {}, 0],
    [{ mode: 'cash' }, 'river', { prizes: true }, 0], [{ mode: 'cash' }, 'flop', { prizes: true }, 0], [{}, 'preflop', { prizes: true }, 0]]) {
    const it = await lab(t, options);
    const said = await it.spot(street, extra);
    assert.deepEqual([said.eligible, it.reads.length], [street !== 'preflop', count], JSON.stringify([options, street, extra]));
    if (options.mode === 'cash') assert.deepEqual(without(said), without(await it.spot(street, {})));
  }
  // A service that has no way to read them solves in chips.
  assert.equal((await (await lab(t, { readTerms: null })).spot()).context.prizes, undefined);
  // An ante's hand is refused as it was.
  const game = await playScriptedHands(newStore(), { aiCount: 3, ante: 100, payouts: 'sng-50-30-20', hands: [HAND] });
  assert.deepEqual(await (await lab(t, { game })).spot(), { eligible: false, reason: 'ante' });
});

test('the library reads what the game was played for: the spot of a turn decision is the one the analysis solves for the prizes', async (t) => {
  const game = await playScriptedHands(newStore(), { payouts: 'sng-50-30-20', hands: [HAND] });
  const library = createReplayLibrary(game.storeDir);
  const it = await lab(t, { game, readHand: (id, no) => library.readHand(id, no), readTerms: (id) => library.readTournamentTerms(id) });
  const at = game.replays[0].actions.findIndex((action) => action.playerId === 'user' && action.street === 'turn');
  const { decisionId } = game.replays[0].actions[at];
  const said = await it.service.handSpot({ gameId: game.gameId, handNo: 1, decisionId, tree: 'standard', prizes: true }, () => {});
  assert.deepEqual(said.context.prizes, { basis: 'icm', contested: 10000 });
  const report = await library.readReportGame(game.gameId, { budget: { used: 0, limit: 64 * 1024 * 1024 } });
  const { shares } = (await library.readTournamentTerms(game.gameId)).payouts;
  const plan = planDecision(handInput(report.hands[0].replay, report.hands[0].decisions.map((row) => ({ ...row, paidPlaces: 3 }))), at,
    { chartOf: labChart, tables: { built: true, pair: 'a'.repeat(64), triple: 'b'.repeat(64) }, terms: { shares, antePercent: null } });
  assert.deepEqual([plan.status, specDigest(plan.prize.spec)], ['pending', specDigest(said.spec)]);
  assert.deepEqual([plan.path, plan.side, plan.action], [said.hero.path, said.hero.side, said.hero.action]);
});

test('the cards of another seat change nothing of what is said or solved', async (t) => {
  const seats = Object.keys((await played()).positions[0]).filter((id) => id !== 'user');
  const said = [];
  for (const cards of [[['Qh', 'Qc'], ['Jh', 'Jc'], ['Th', 'Tc']], [['8h', '8c'], ['3h', '3c'], ['Ah', 'Ac']]]) {
    const game = await playScriptedHands(newStore(), { aiCount: 3, hands: [{ ...HAND, holes: { ...HAND.holes, ...Object.fromEntries(seats.map((id, k) => [id, cards[k]])) } }] });
    said.push(['river', 'turn', 'flop'].map((street) => lab(t, { game }).then((it) => it.spot(street)).then(without)));
  }
  assert.deepEqual(await Promise.all(said[0]), await Promise.all(said[1]));
});

// ---- what a loss is of the whole pool ----------------------------------------------------------------------------
test('the loss of a graded action is said of the whole pool as well, where part of it is certain', async (t) => {
  for (const [name, contested] of [['icm', 6000], ['linear', 2000], ['bubble', null], ['flat', null], ['winner-take-all', null]]) {
    const it = await lab(t, { shares: TERMS[name] });
    const made = await it.spot();
    const { solveId, revision } = await it.solved(made.spotId);
    const { path: at, side, hand } = made.hero;
    const node = (await it.service.node({ solveId, path: at, side, hand }, () => {})).node;
    let compared = 0;
    for (let action = 0; action < node.actions.length; action += 1) {
      const answer = await it.service.grade({ solveId, path: at, side, hand, action, revision }, () => {});
      assert.equal(namesIn(answer).includes('exact'), false);
      const { grade } = answer;
      if (contested === null || !grade.comparable || grade.alternatives < 2) { assert.equal(Object.hasOwn(grade, 'prize'), false, `${name} ${action}`); continue; }
      compared += 1;
      assert.deepEqual(Object.keys(grade.prize), ['gap']);
      const whole = (grade.gap * contested) / 10000;
      assert.ok(Math.abs(grade.prize.gap - whole) <= 0.0005 * (1 + contested / 10000) + 1e-9, `${name} ${action}: ${grade.prize.gap} of ${grade.gap}`);
    }
    if (contested !== null) assert.ok(compared > 0, name);
  }
});

/** A solver that answers what it is told to: a status, and a grade with an unrounded loss. It is over at once, or (`quiet`) when `finish` is called. */
function told({ status, gap = 2.75, comparable = true, alternatives = 2, quiet = false }) {
  const worker = new EventEmitter();
  worker.posted = [];
  worker.postMessage = (message) => {
    worker.posted.push(message);
    const grade = { node: { hand: null }, action: 0, comparable, reason: null, outside: false, best: 1, bestAction: 1, alternatives, gap: Math.round(gap * 1000) / 1000, gapShare: 0.1, band: null, frequency: 0.5, exact: { gapShare: 0.1, gap } };
    const result = message.type === 'start' ? { status: { ...status, running: true, stopped: null } } : message.type === 'grade' ? { grade, status } : { status, node: {}, question: { path: [], side: 0, hand: ['As', 'Kd'], actions: [] } };
    setImmediate(() => { worker.emit('message', { id: message.id, ok: true, result }); if (message.type === 'start' && !quiet) setImmediate(worker.finish); });
  };
  worker.finish = () => worker.emit('message', { event: 'done', status });
  worker.terminate = async () => {};
  worker.unref = () => {};
  return worker;
}
const OVER = { iteration: 40, revision: 40, target: 60, running: false, stopped: 'goal', exploitabilityBb: 0.0317, exploitabilityShare: 0.00271, measuredAt: 40, converged: true, elapsedMs: 900, decisions: 12, hands: [30, 31],
  icm: { potValues: [7.123, 7.456], gains: [0.0299, 0.0335], gainShares: [0.0022, 0.0032] } };

test('a loss is rounded once, of the unrounded one, and one that is no number is no answer', async (t) => {
  // A quarter of the pool is played for. (0.0019 is said to be 0.002, a quarter of which would be 0.001: its own is nothing.)
  for (const [gap, prize] of [[2.75, 0.688], [0.0019, 0], [0.0021, 0.001], [0, 0]]) {
    const it = await lab(t, { shares: [3125, 3125, 1875, 1875], createWorker: () => told({ status: OVER, gap }) });
    const made = await it.spot();
    assert.deepEqual(made.context.prizes, { basis: 'icm', contested: 2500 });
    const { solveId } = await it.solved(made.spotId);
    const { grade } = await it.service.grade({ solveId, path: [], side: 0, hand: ['As', 'Kd'], action: 0 }, () => {});
    assert.deepEqual(grade.prize, { gap: prize }, `${gap}`);
  }
  for (const [what, options] of [['nothing to compare with', { alternatives: 1 }], ['not comparable', { comparable: false }]]) {
    const it = await lab(t, { createWorker: () => told({ status: OVER, ...options }) });
    const { solveId } = await it.solved((await it.spot()).spotId);
    assert.equal(Object.hasOwn((await it.service.grade({ solveId, path: [], side: 0, hand: ['As', 'Kd'], action: 0 }, () => {})).grade, 'prize'), false, what);
  }
  const broken = await lab(t, { createWorker: () => told({ status: OVER, gap: Number.NaN }) });
  const { solveId } = await broken.solved((await broken.spot()).spotId);
  assert.equal(await codeOf(broken.service.grade({ solveId, path: [], side: 0, hand: ['As', 'Kd'], action: 0 }, () => {})), 'LAB_FAILED');
});

test('a loss that cannot be said is refused through the gate, and puts nothing on record', async (t) => {
  const files = (store) => Object.fromEntries(fs.readdirSync(path.join(store, '.training')).filter((name) => name.startsWith('grid-')).map((name) => [name, fs.readFileSync(path.join(store, '.training', name), 'utf8')]));
  for (const street of ['turn', 'flop']) {
    for (const shares of [TERMS.icm, TERMS.linear]) {
      // The solver of an older version, which says no unrounded loss.
      const solver = flopWorkers();
      const older = () => {
        const worker = solver.createWorker();
        const emit = worker.emit.bind(worker);
        worker.emit = (type, message) => { if (message?.result?.grade?.exact) delete message.result.grade.exact.gap; return emit(type, message); };
        return worker;
      };
      let clock = Date.parse('2026-12-01T00:00:00Z');
      const it = await lab(t, { shares, createWorker: older, now: () => clock });
      const made = await it.spot(street);
      const { solveId, revision } = await it.solved(made.spotId, { iterations: 3 });
      const { path: at, side, hand } = made.hero;
      const node = (await it.service.node({ solveId, path: at, side, hand, revision }, () => {})).node;
      const graded = (action) => it.service.grade({ solveId, path: at, side, hand, action, revision }, () => {});
      // (Every view is due to be recorded again.)
      clock += 3 * 3_600_000;
      const before = files(it.store);
      assert.ok(Object.keys(before).length > 0, 'the spot is on record');
      let refused = 0;
      for (let action = 0; action < node.actions.length; action += 1) if (await codeOf(graded(action)) === 'LAB_FAILED') refused += 1;
      assert.equal(refused, node.actions.length, `${street}: every grade`);
      assert.deepEqual(files(it.store), before, `${street}: nothing is recorded of an answer nobody got`);
      session(it.store, openRun());
      assert.equal(await codeOf(graded(0)), 'GRID_LOCKED', `${street}: during a measurement run`);
      session(it.store, null);
      // (What can be said is, and goes on record.)
      await it.service.node({ solveId, path: at, side, hand, revision }, () => {});
      assert.notDeepEqual(files(it.store), before);
    }
  }
});

// ---- what a status says ------------------------------------------------------------------------------------------
// The names a chip solve's status has, unmeasured.
const UNTOLD = { stopped: null, exploitabilityBb: null, exploitabilityShare: null, measuredAt: null, converged: false };
const pick = (status, names) => Object.fromEntries(names.map((name) => [name, status[name]]));

test('a status that passes no gate says nothing that is worked out of the prizes, whatever ended the solve; an answer that does says how close it is', async (t) => {
  const said = [];
  for (const end of [{}, { stopped: 'target', iteration: 60 }, { stopped: 'deadline' }, { stopped: 'stopped', exploitabilityShare: 0.04, converged: false }]) {
    const status = { ...OVER, ...end };
    const it = await lab(t, { createWorker: () => told({ status }) });
    const made = await it.spot();
    const started = await it.service.solve({ spotId: made.spotId, iterations: 60 });
    const { solveId } = started;
    const over = await it.solved(made.spotId);
    const refused = await it.service.solve({ spotId: (await it.spot('turn')).spotId }).then(() => null, (error) => error);
    const statuses = [started, over, await it.service.stop(solveId), refused.solve];
    assert.equal(refused.code, 'LAB_OCCUPIED');
    for (const one of statuses) {
      assert.deepEqual(pick(one, Object.keys(UNTOLD)), UNTOLD);
      assert.deepEqual(Object.keys(one).sort(), ['solveId', 'spotId', 'state', ...Object.keys(OVER).filter((name) => name !== 'icm')].sort(), 'the names of a chip solve');
      for (const value of [OVER.exploitabilityBb, OVER.exploitabilityShare, 0.04, ...numbersIn(OVER.icm)]) assert.equal(numbersIn(one).includes(value), false, `${value}`);
    }
    said.push(pick(over, ['state', 'running', ...Object.keys(UNTOLD)]));
    const { path: at, side, hand } = made.hero;
    for (const answer of [await it.service.node({ solveId, path: at, side, hand }, () => {}), await it.service.grade({ solveId, path: at, side, hand, action: 0 }, () => {}), await it.service.deal({ solveId }, () => {})]) {
      const { icm: _icm, ...whole } = status;
      assert.deepEqual(answer.solve, { solveId, spotId: made.spotId, state: 'done', ...whole });
    }
  }
  for (const one of said) assert.deepEqual(one, said[0], 'how it ended cannot be told');
});

test('a solve goes on by what it is, not by what is said of it: more iterations, a stop, and another in its place', async (t) => {
  const it = await lab(t);
  const made = await it.spot();
  const first = await it.solved(made.spotId, { iterations: 4 });
  assert.deepEqual([first.state, first.iteration, first.stopped], ['done', 4, null]);
  const more = await it.solved(made.spotId, { iterations: 9 });
  assert.deepEqual([more.solveId, more.iteration], [first.solveId, 9]);
  const { solve } = await it.service.node({ solveId: more.solveId, path: [] }, () => {});
  assert.deepEqual([solve.stopped, typeof solve.exploitabilityShare, Object.hasOwn(solve, 'icm')], ['target', 'number', false]);
  // The solver child did say what the prizes are worth.
  assert.ok(it.made[0].said.some((message) => (message.status ?? message.result?.status)?.icm?.gains?.length === 2));
  const chips = await it.spot('river', {});
  assert.equal(await codeOf(it.service.solve({ spotId: chips.spotId })), 'LAB_OCCUPIED');
  const next = await it.solved(chips.spotId, { replace: more.solveId, iterations: 4 });
  assert.deepEqual([next.stopped, typeof next.exploitabilityShare], ['target', 'number'], 'a solve in chips says what it always did');
});

test('a flop solve for the prizes says how close it is, for all that is said of it passes the gate; never what the prizes are worth', async (t) => {
  const it = await lab(t);
  const made = await it.spot('flop');
  const over = await it.solved(made.spotId, { iterations: 3 });
  assert.deepEqual([over.state, over.stopped, typeof over.exploitabilityShare, Object.hasOwn(over, 'icm')], ['done', 'target', 'number', false]);
  for (const answer of [await it.service.stop(over.solveId, () => {}), (await it.service.node({ solveId: over.solveId, path: [], revision: over.revision }, () => {})).solve]) {
    assert.deepEqual([answer.stopped, answer.exploitabilityShare, Object.hasOwn(answer, 'icm')], ['target', over.exploitabilityShare, false]);
  }
});

test('an answer that waits for the gate says how the solve stands as it leaves: it may have gone on, got no further and ended otherwise', async (t) => {
  let end = { ...OVER };
  const worker = told({ status: OVER });
  const post = worker.postMessage;
  // (Told to go on, it is stopped before its next iteration is over.)
  worker.postMessage = (message) => {
    if (message.type !== 'more') { post(message); return; }
    end = { ...OVER, target: message.target, stopped: 'stopped' };
    setImmediate(() => { worker.emit('message', { id: message.id, ok: true, result: { status: { ...end, running: true, stopped: null } } }); setImmediate(() => worker.emit('message', { event: 'done', status: end })); });
  };
  let shut = null;
  const it = await lab(t, { createWorker: () => worker, gate: async (dir, options) => { if (shut) { shut.reached(); await shut.open; } return labGate(dir, options); } });
  const made = await it.spot();
  const { solveId } = await it.solved(made.spotId, { iterations: 60 });
  const { path: at, side, hand } = made.hero;
  let target = 60;
  for (const [what, read] of [['a node', () => it.service.node({ solveId, path: at, side, hand }, () => {})], ['its views', () => it.service.node({ solveId, path: at, side, hand, revision: 40, extra: true }, () => {})],
    ['a grade', () => it.service.grade({ solveId, path: at, side, hand, action: 0 }, () => {})]]) {
    let open;
    let reached;
    const there = new Promise((resolve) => { reached = resolve; });
    shut = { reached, open: new Promise((resolve) => { open = resolve; }) };
    const waiting = read();
    await there;
    shut = null;
    target += 100;
    const went = await it.solved(made.spotId, { iterations: target });
    assert.deepEqual([went.solveId, went.revision, went.target], [solveId, 40, target], what);
    open();
    const { solve } = await waiting;
    assert.deepEqual([solve.stopped, solve.target, solve.exploitabilityShare], ['stopped', target, OVER.exploitabilityShare], what);
  }
});

test('a start that asks for the place of a flop\'s solve is answered through the gate: it says how close the solve is, as everything that passes it', async (t) => {
  const it = await lab(t);
  const flop = await it.solved((await it.spot('flop')).spotId, { iterations: 3 });
  const river = await it.spot();
  const asked = { spotId: river.spotId, iterations: 6, replace: flop.solveId };
  const over = await it.solved(river.spotId, asked);
  assert.deepEqual(pick(over, Object.keys(UNTOLD)), UNTOLD, 'a look at it passes none');
  // (The first answer was lost: the same is asked once more, of the solve that is over by now.)
  const again = await it.service.solve(asked, () => {});
  assert.deepEqual([again.solveId, again.stopped, typeof again.exploitabilityShare, Object.hasOwn(again, 'icm')], [over.solveId, 'target', 'number', false]);
  session(it.store, openRun());
  assert.equal(await codeOf(it.service.solve(asked, () => {})), 'GRID_LOCKED');
});

test('a tournament spot made from the form says of its solve what it always did', async (t) => {
  const it = await lab(t);
  const { spotId } = await it.service.spot({ ...RIVER, depth: 10, icm: { stacks: [30, 25, 20, 10, 15, 12], payouts: 'sng-50-30-20' } }, () => {});
  const over = await it.solved(spotId, { iterations: 4 });
  assert.deepEqual([over.stopped, typeof over.exploitabilityShare, over.icm.gains.length], ['target', 'number', 2]);
  const node = (await it.service.node({ solveId: over.solveId, path: [] }, () => {}));
  assert.deepEqual(node.solve.icm, over.icm);
});

test('a measurement run that is open changes nothing of what a status says, before the solve was measured and after: the result is what it keeps', async (t) => {
  const held = told({ status: OVER, quiet: true });
  const it = await lab(t, { createWorker: () => held });
  const made = await it.spot();
  const turn = await it.spot('turn');
  const { path: at, side, hand } = made.hero;
  const { solveId } = await it.service.solve({ spotId: made.spotId, iterations: 60 });
  /** What each way without a gate says of the solve, and what each with one does. */
  const all = async (more) => {
    const refused = await it.service.solve({ spotId: turn.spotId }).then(() => null, (error) => error);
    assert.equal(refused.code, 'LAB_OCCUPIED');
    const said = [await it.service.status(solveId, () => {}), refused.solve, await more()];
    for (const one of said) {
      assert.deepEqual(pick(one, Object.keys(UNTOLD)), UNTOLD);
      for (const value of [OVER.exploitabilityBb, OVER.exploitabilityShare, ...numbersIn(OVER.icm)]) assert.equal(numbersIn(one).includes(value), false, `${value}`);
    }
    const gated = [];
    for (const ask of [() => it.service.node({ solveId, path: at, side, hand }, () => {}), () => it.service.grade({ solveId, path: at, side, hand, action: 0 }, () => {}), () => it.service.deal({ solveId }, () => {})]) gated.push(await codeOf(ask()));
    return gated;
  };
  const again = () => it.service.solve({ spotId: made.spotId, iterations: 60 });
  session(it.store, openRun());
  // (Measured already, as it runs: the child says so in what it tells.)
  held.emit('message', { event: 'progress', status: { ...OVER, running: true, stopped: null, icm: OVER.icm } });
  assert.deepEqual(await all(again), Array(3).fill('GRID_LOCKED'));
  held.finish();
  await until(async () => (await it.service.status(solveId, () => {})).state === 'done', 'the solve ends');
  assert.deepEqual(await all(() => it.service.stop(solveId, () => {})), Array(3).fill('GRID_LOCKED'));
  session(it.store, null);
  assert.deepEqual(await all(() => it.service.stop(solveId, () => {})), Array(3).fill(null));
});

test('the other things that can be asked of such a spot: how long it takes is said, a question of it is not kept, and its ranges are not edited', async (t) => {
  const it = await lab(t);
  const ranges = [{ AA: 1, KK: 1 }, { QQ: 1 }];
  assert.equal(typeof (await it.service.editSpot({ spotId: (await it.service.spot(RIVER, () => {})).spotId, ranges }, () => {})).spotId, 'string', 'the ranges are good ones');
  for (const street of ['river', 'flop']) {
    const chips = await it.spot(street, {});
    const made = await it.spot(street);
    const [plain, dear] = [await it.service.estimate({ spotId: chips.spotId }, () => {}), await it.service.estimate({ spotId: made.spotId }, () => {})];
    assert.deepEqual(Object.keys(dear).sort(), Object.keys(plain).sort(), street);
    await assert.rejects(it.service.editSpot({ spotId: made.spotId, ranges }, () => {}), { code: 'LAB_SPEC_INVALID', message: 'only a preset spot is edited' }, street);
  }
  for (const street of ['river', 'flop']) {
    const own = await lab(t);
    const { solveId, revision } = await own.solved((await own.spot(street)).spotId, { iterations: 3 });
    for (const extra of [{}, { apart: true }]) {
      const { question } = await own.service.deal({ solveId, revision, ...extra }, () => {});
      assert.deepEqual([Array.isArray(question.hand), Object.hasOwn(question, 'questionId')], [true, false], `${street} ${JSON.stringify(extra)}`);
    }
    for (const name of ['lab-trainer.json', 'lab-trainer-flop-icm.json']) assert.equal(fs.existsSync(path.join(own.store, '.training', name)), false, `${street} ${name}`);
  }
});

test('the analysis of a tournament and this tab say the same of a decision they solve alike: the loss in chips, and of the whole pool', async (t) => {
  const { storeDir, gameId } = await played();
  const report = await createReplayLibrary(storeDir).readReportGame(gameId, { budget: { used: 0, limit: 64 * 1024 * 1024 } });
  const river = report.hands[0].replay.actions.find((action) => action.playerId === 'user' && action.street === 'river').decisionId;
  // (Four places are paid of its river decision alone: of the others the record says that they cannot be read, and solves none.)
  const hands = report.hands.map((hand) => ({ ...hand, decisions: hand.decisions.map((row) => ({ ...row, paidPlaces: row.decisionId === river ? 4 : null })) }));
  const it = await lab(t, { readGame: async () => structuredClone(gameOf(hands, { seats: 4 })), readTerms: async () => ({ ...termsOf(TERMS.icm), result: { place: 1, placeTo: 1 } }) });
  const { run } = await it.service.analysisStart({ gameId: GAME }, () => {});
  await until(async () => (await it.service.analysisRun(run.id, () => {})).run.state !== 'running', 'the analysis ends');
  const rows = JSON.parse(fs.readFileSync(path.join(it.store, '.training', 'solver', 'analysis', 'v1', `${GAME}.json`), 'utf8')).decisions;
  const row = rows.find((one) => one.decisionId === river);
  assert.deepEqual([row.status, row.measured.stopped, row.measured.prize.stopped, rows.filter((one) => one.measured).length], ['solved', 'goal', 'goal', 1], JSON.stringify(rows));
  let replace;
  for (const [extra, measured, loss] of [[{}, row.measured, row.value.lossBb.chip], [{ prizes: true }, row.measured.prize, row.value.lossBb.prize]]) {
    const made = await it.service.handSpot({ gameId: 'g1', handNo: 1, decisionId: river, tree: 'standard', ...extra }, () => {});
    const over = await it.solved(made.spotId, { iterations: 1000, ...(replace ? { replace } : {}) });
    replace = over.solveId;
    const { grade, solve } = await it.service.grade({ solveId: over.solveId, ...pick(made.hero, ['path', 'side', 'hand', 'action']), revision: over.revision }, () => {});
    assert.deepEqual([solve.stopped, solve.iteration, solve.exploitabilityShare], [measured.stopped, measured.iterations, measured.exploitability]);
    assert.equal(extra.prizes ? grade.prize.gap : grade.gap, loss);
  }
});

// ---- over HTTP ---------------------------------------------------------------------------------------------------
test('over HTTP: the field is `true` or not there, the health says the service takes it, and during a measurement run the answer is that', async (t) => {
  const it = await lab(t);
  const served = async (options) => {
    const handle = await startDrillServer({ storeDir: it.store, token: TOKEN, labService: it.service, ...options });
    t.after(() => handle.close());
    return async (route, body) => {
      const response = await fetch(`http://127.0.0.1:${handle.port}/api/${route}`, { method: body ? 'POST' : 'GET', headers: { 'x-drill-token': TOKEN, connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: response.status, ...await response.json() };
    };
  };
  const ask = await served({ health: { capabilities: { labHandPrizes: 7 } } });
  assert.equal((await ask('health')).capabilities.labHandPrizes, 1);
  const off = await served({ labEnabled: false, health: { capabilities: { labHandPrizes: 1 } } });
  assert.equal(Object.hasOwn((await off('health')).capabilities, 'labHandPrizes'), false);
  const body = { gameId: 'g1', handNo: 1, decisionId: it.decisionOf('river'), tree: 'light' };
  assert.deepEqual((await ask('lab/hand-spot', { ...body, prizes: true })).context.prizes, { basis: 'icm', contested: 6000 });
  for (const prizes of [false, 'true', 1, null, {}]) assert.deepEqual(await ask('lab/hand-spot', { ...body, prizes }), { status: 400, ok: false, code: 'USAGE' }, JSON.stringify(prizes));
  session(it.store, openRun());
  for (const more of [{}, { decisionId: it.decisionOf('flop'), street: 'flop' }]) assert.deepEqual(await ask('lab/hand-spot', { ...body, ...more, prizes: true }), { status: 409, ok: false, code: 'GRID_LOCKED' });
  session(it.store, null);
});
