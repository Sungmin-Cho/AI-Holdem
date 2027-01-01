// A played hand with a big-blind ante in the lab's hand tab (#587; tools/lab-service.js hand, handFlop, handSpot, training/solver/
// from-replay.js, analysis-prizes.js handPrizes): its decisions are listed and solved where they are asked for with the ante, as the
// tournament analysis solves them; without that, and of a hand without an ante, every answer is what it was.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createLabService } from '../tools/lab-service.js';
import { startDrillServer } from '../tools/drill-server.js';
import { labChart } from '../tools/drill-cli.js';
import { decisionRow, reasonText } from '../server/drill-public/lab-format.js';
import { createReplayLibrary } from '../tools/replay-library.js';
import { handInput, planDecision } from '../training/solver/analysis-plan.js';
import { replayDecisionRows, replayDecisions, replaySpot } from '../training/solver/from-replay.js';
import { preflopSituation, situationKeys } from '../training/solver/preflop.js';
import { specDigest } from '../training/solver/spot.js';
import { PREFLOP_ORDERS_V3 } from '../shared/preflop-key.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { GAME, gameOf } from './helpers/lab-analysis-game.mjs';
import { flopWorkers, openRun } from './helpers/lab-flop-worker.mjs';
import { playScriptedHands } from './helpers/solver-replay-fixture.mjs';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const TOKEN = 'lab-hand-ante-token';
const STREETS = ['flop', 'turn', 'river'];
const HAND = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: ['Ks', '9d', '4c', '7h', '2s'],
  script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
    turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } };
const ICM = [4000, 3000, 2000, 1000];
const termsOf = (shares, percent) => ({ payouts: { presetId: 'custom', shares }, ante: percent === null ? null : { format: 'bb', bbPercent: percent }, result: null });
const TABLES = { built: true, pair: 'a'.repeat(64), triple: 'b'.repeat(64) };

const stores = createOwnedTempDir('lab-hand-ante');
const newStore = () => fs.mkdtempSync(path.join(stores, 'store-'));
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(found, what) { for (let k = 0; k < 4000; k += 1) { const got = await found(); if (got) return got; await sleep(2); } throw new Error(`not in time: ${what}`); }
const without = ({ spotId: _id, ...said }) => said;
const session = (store, value) => {
  const file = path.join(store, '.training', 'drill-session.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (value === null) fs.rmSync(file, { force: true }); else fs.writeFileSync(file, JSON.stringify(value));
};

const games = new Map();
/** The scripted hand at a table of four, with an ante of `percent` of the big blind (null: none; 'cash': a cash game). */
function played(percent) {
  if (!games.has(percent)) games.set(percent, playScriptedHands(newStore(), { aiCount: 3, ...(percent === 'cash' ? {} : { ante: percent, stacks: { user: 5000 } }), hands: [HAND] }));
  return games.get(percent);
}

/** A lab that is asked for one played hand of `game`, which pays `shares`. */
async function lab(t, game, { shares = ICM, percent = 100, mode = 'tournament', ...options } = {}) {
  const solver = flopWorkers();
  const store = newStore();
  const service = createLabService({ storeDir: store, createWorker: solver.createWorker, threads: () => 2, playing: () => false, maxThreads: 8,
    readHand: async (_gameId, handNo) => ({ replay: game.replays[handNo - 1], game: { mode } }), readTerms: async () => termsOf(shares, percent), ...options });
  t.after(() => service.dispose().catch(() => {}));
  const own = (street, handNo = 1) => game.replays[handNo - 1].actions.find((action) => action.playerId === 'user' && action.street === street)?.decisionId;
  const spot = (street, extra = {}) => service.handSpot({ gameId: 'g1', handNo: 1, decisionId: own(street), tree: street === 'flop' ? 'light' : 'standard', ...(street === 'flop' ? { street } : {}), ...extra }, () => {});
  const lists = async (extra = {}, handNo = 1) => ({ rest: await service.hand({ gameId: 'g1', handNo, ...extra }), flop: await service.handFlop({ gameId: 'g1', handNo, ...extra }, () => {}) });
  const solved = async (spotId, more = {}) => {
    const { solveId } = await service.solve({ spotId, iterations: 6, ...more });
    return until(async () => { const status = await service.status(solveId, () => {}); return ['running', 'starting'].includes(status.state) ? null : status; }, 'the solve ends');
  };
  return { service, store, own, spot, lists, solved };
}
/** The one hand of `game` as the analysis of a tournament reads it. */
async function analysed(game, paidPlaces) {
  const report = await createReplayLibrary(game.storeDir).readReportGame(game.gameId, { budget: { used: 0, limit: 64 * 1024 * 1024 } });
  return handInput(report.hands[0].replay, report.hands[0].decisions.map((row) => ({ ...row, paidPlaces })));
}
/** Each postflop decision once: the flop's of the flop list, the others of the other (which has the flop's as well, for `street`). */
const rowsOf = ({ rest, flop }) => [...flop.decisions, ...rest.decisions.filter((row) => row.street !== 'flop')];

test('the decisions of an ante hand are listed as those that can be solved, and their spots hold the ante in the pot', async (t) => {
  // By hand, in chips at blinds of 25 and 50. Before the flop the button's 125 is called and the small blind's 25 is dead: 275 and the
  // ante. The flop adds twice 90, the turn twice 333. The big blind has its 125 and the ante less than its 5000.
  for (const [percent, ante] of [[100, 50], [40, 20], [10, 5]]) {
    const game = await played(percent);
    assert.deepEqual(game.replays[0].antes.map((row) => [row.amount, row.allIn]), [[ante, false]], `${percent}%`);
    const it = await lab(t, game, { percent });
    const rows = rowsOf(await it.lists({ ante: true }));
    assert.deepEqual(rows.map((row) => [row.street, row.eligible, row.reason, Object.hasOwn(row, 'depthBb')]), [['flop', true, null, false], ['turn', true, null, false], ['river', true, null, false]], `${percent}%`);
    const behind = 5000 - 125 - ante;
    for (const [street, pot, stack] of [['flop', 275 + ante, behind], ['turn', 275 + 180 + ante, behind - 90], ['river', 275 + 180 + 666 + ante, behind - 90 - 333]]) {
      const made = await it.spot(street, { ante: true });
      assert.equal(made.eligible, true, `${percent}% ${street}: ${made.reason}`);
      assert.deepEqual([made.spec.pot, made.spec.stack], [pot / 50, stack / 50], `${percent}% ${street}`);
      assert.ok(made.context.ranges.projection.includes('ante'), 'it is said that the chart knows no ante');
    }
  }
});

test('a big blind that cannot pay its whole ante is all in: the hand is read, and what keeps it from being solved is not the ante', async (t) => {
  const script = { preflop: { UTG: [['raise', 125]], BTN: [['call']] }, flop: { UTG: [['check']], BTN: [['check']] } };
  const stacks = Object.fromEntries(Object.entries((await played(100)).positions[0]).map(([id]) => [id, 5000]));
  const seated = await playScriptedHands(newStore(), { aiCount: 3, ante: 100, stacks, hands: [{ ...HAND, script }] });
  const big = Object.entries(seated.positions[0]).find(([, label]) => label === 'BB')[0];
  const game = await playScriptedHands(newStore(), { aiCount: 3, ante: 100, stacks: { ...stacks, [big]: 80 }, hands: [{ ...HAND, script }] });
  assert.deepEqual(game.replays[0].antes.map((row) => [row.amount, row.allIn]), [[30, true]]);
  const it = await lab(t, game);
  const rows = rowsOf(await it.lists({ ante: true }));
  assert.ok(rows.length >= 1);
  assert.deepEqual([...new Set(rows.map((row) => row.reason))], ['multiway']);
  assert.deepEqual([...new Set(rowsOf(await it.lists()).map((row) => row.reason))], ['ante']);
});

test('an ante hand with chips that the model cannot tell apart is refused as one without an ante is, and the page does not call its record broken alone', async (t) => {
  // Blinds of 100 and 200, 20,000 each: before the flop 500 and the ante of 200, on the flop 19,299 of the big blind's 19,300.
  const game = await playScriptedHands(newStore(), { aiCount: 2, startStack: 20_000, blinds0: [100, 200], ante: 100, hands: [{ ...HAND,
    script: { preflop: { BTN: [['raise', 500]], BB: [['call']] }, flop: { BB: [['raise', 19_299]], BTN: [['call']] } } }] });
  const it = await lab(t, game);
  assert.deepEqual(rowsOf(await it.lists({ ante: true })).map((row) => [row.street, row.reason]), [['flop', null], ['turn', 'evidence'], ['river', 'evidence']]);
  // Blinds of 20,000 and 40,000, 1,000,000 each: a bet of 859,999 and one chip more, all in, which the model has as one size. (Ten
  // chips more it can tell.)
  for (const [bet, reason] of [[859_999, 'evidence'], [859_990, null]]) {
    const raised = await playScriptedHands(newStore(), { aiCount: 2, startStack: 1_000_000, blinds0: [20_000, 40_000], ante: 100, hands: [{ ...HAND, hero: 'BB',
      script: { preflop: { BTN: [['raise', 100_000]], BB: [['call']] }, flop: { BB: [['check'], ['raise', 860_000]], BTN: [['raise', bet], ['call']] } } }] });
    const list = await (await lab(t, raised)).lists({ ante: true });
    assert.deepEqual(list.flop.decisions.map((row) => row.reason), [null, reason], `${bet}`);
  }
  assert.match(reasonText('evidence'), /^기록이 불완전하거나 서로 맞지 않거나, 팟·남은 스택·베팅 금액을 모델이 그대로 담지 못하는/);
});

test('without being asked for with it an ante hand is refused as it was, listed or solved', async (t) => {
  for (const percent of [100, 40]) {
    const it = await lab(t, await played(percent), { percent });
    for (const row of rowsOf(await it.lists())) assert.deepEqual([row.eligible, row.reason, Object.keys(row)], [false, 'ante', ['decisionId', 'street', 'action', 'amount', 'eligible', 'reason']]);
    for (const street of STREETS) for (const extra of [{}, { prizes: true }]) assert.deepEqual(await it.spot(street, extra), { eligible: false, reason: 'ante' }, street);
  }
});

test('a hand without an ante, of a tournament or a cash game, is answered to the byte as it is without the field', async (t) => {
  for (const [what, options] of [[null, {}], ['cash', { mode: 'cash' }]]) {
    const it = await lab(t, await played(what), { percent: null, ...options });
    assert.equal(JSON.stringify(await it.lists({ ante: true })), JSON.stringify(await it.lists()), `${what}`);
    for (const street of STREETS) for (const extra of [{}, { prizes: true }]) {
      const said = without(await it.spot(street, extra));
      assert.equal(said.eligible, true);
      assert.equal(said.context.ranges.projection.includes('ante'), false);
      assert.equal(JSON.stringify(without(await it.spot(street, { ...extra, ante: true }))), JSON.stringify(said), `${what} ${street}`);
    }
  }
});

test('the depth that alone keeps an ante hand from being solved is said with it, and of no other hand', async (t) => {
  const at = async (stack, { ante = 100, preflop = HAND.script.preflop, ...options } = {}) => {
    const game = await playScriptedHands(newStore(), { aiCount: 3, startStack: stack, ante, ...options, hands: [{ ...HAND, script: { preflop } }] });
    const it = await lab(t, game);
    return rowsOf(await it.lists({ ante: true })).map((row) => [row.reason, row.depthBb ?? null, Object.hasOwn(row, 'depthBb')]);
  };
  const three = (row) => [row, row, row];
  assert.deepEqual(await at(1000), three(['no-preflop-range', 20, true]));
  assert.deepEqual(await at(1249), three(['no-preflop-range', 24.98, true]));
  assert.deepEqual(await at(12551), three(['no-preflop-range', 251.02, true]));
  assert.deepEqual([...await at(1250), ...await at(12500)], [...three([null, null, false]), ...three([null, null, false])], 'the ends of what the chart covers are in it');
  assert.deepEqual(await at(1000, { ante: null, payouts: 'sng-50-30-20' }), three(['no-preflop-range', null, false]), 'a hand without an ante says what it did');
  // One chip less than 25 big blinds is less than 25: the depth is said as it is, and not rounded to one that is covered.
  const [least] = (await at(999_999, { blinds0: [20_000, 40_000], preflop: { BTN: [['raise', 100_000]], BB: [['call']] } }));
  assert.deepEqual(least, ['no-preflop-range', 999_999 / 40_000, true]);
  assert.match(decisionRow({ decisionId: 'd', street: 'turn', action: 'check', amount: 0, eligible: false, reason: least[0], depthBb: least[1] }, 40_000).reason, / 24\.99998BB인데/);
  // It is that of the shorter of the two, whoever of them that is.
  const big = Object.entries((await played(100)).positions[0]).find(([, label]) => label === 'BB')[0];
  for (const stacks of [{ user: 900 }, { [big]: 900 }]) assert.deepEqual(await at(5000, { stacks }), three(['no-preflop-range', 18, true]), JSON.stringify(stacks));
  // A line or a size the chart does not have, and two seats, have no range at any depth: it is not for the depth.
  for (const preflop of [{ BTN: [['call']], BB: [['check']] }, { BTN: [['raise', 400]], BB: [['call']] }, { BTN: [['raise', 125], ['call']], BB: [['raise', 850]] }]) {
    for (const stack of [1000, 5000]) assert.deepEqual(await at(stack, { preflop }), three(['no-preflop-range', null, false]), `${stack} ${JSON.stringify(preflop)}`);
  }
  const pair = await playScriptedHands(newStore(), { aiCount: 1, startStack: 1000, ante: 100, hands: [{ hero: 'BTN/SB', holes: HAND.holes, board: HAND.board, script: { preflop: { 'BTN/SB': [['raise', 125]], BB: [['call']] } } }] });
  const rows = rowsOf(await (await lab(t, pair)).lists({ ante: true }));
  assert.deepEqual([rows.length, ...new Set(rows.map((row) => `${row.reason} ${Object.hasOwn(row, 'depthBb')}`))], [3, 'no-preflop-range false']);
});

test('an ante hand played for several places is solved for the prizes, and its spot is the one the analysis solves', async (t) => {
  for (const [percent, shares] of [[100, ICM], [40, ICM], [100, [5000, 3000, 2000]], [100, [4000, 2000, 2000, 2000]]]) {
    const game = await played(percent);
    const it = await lab(t, game, { percent, shares });
    const hand = await analysed(game, shares.length);
    for (const street of STREETS) {
      const what = `${percent}% ${shares} ${street}`;
      const at = hand.actions.findIndex((action) => action.playerId === 'user' && action.street === street);
      const plan = planDecision(hand, at, { chartOf: labChart, tables: TABLES, terms: { shares, antePercent: percent } });
      assert.equal(plan.status, 'pending', `${what}: ${plan.reason}`);
      const chips = await it.spot(street, { ante: true, tree: plan.tree });
      const prized = await it.spot(street, { ante: true, prizes: true, tree: plan.tree });
      const icm = shares[1] !== shares[2];
      assert.deepEqual([specDigest(chips.spec), chips.context.prizes], [specDigest(plan.spec), undefined], what);
      assert.deepEqual([plan.prizes.basis, specDigest(prized.spec)], [icm ? 'icm' : 'linear', specDigest(icm ? plan.prize.spec : plan.spec)], what);
      assert.deepEqual(prized.context.prizes, { basis: plan.prizes.basis, contested: plan.prizes.contested }, what);
      assert.deepEqual([prized.hero.path, prized.hero.side, prized.hero.action, prized.hero.hand], [plan.path, plan.side, plan.action, plan.hole], what);
      // The stacks behind are what each had as the street began, the big blind's less its ante.
      if (icm) assert.deepEqual(prized.spec.utility.seats.map((seat) => prized.spec.utility.stacks[seat]), [prized.spec.stack, prized.spec.stack + game.replays[0].antes[0].amount / 50], what);
    }
  }
});

test('the analysis of a tournament and this tab say the same of an ante hand they solve alike: the loss in chips, and of the prizes', async (t) => {
  const { storeDir, gameId } = await played(100);
  const report = await createReplayLibrary(storeDir).readReportGame(gameId, { budget: { used: 0, limit: 64 * 1024 * 1024 } });
  const river = report.hands[0].replay.actions.find((action) => action.playerId === 'user' && action.street === 'river').decisionId;
  // (Four places are paid of its river decision alone: of the others the record says that they cannot be read, and solves none.)
  const hands = report.hands.map((hand) => ({ ...hand, decisions: hand.decisions.map((row) => ({ ...row, paidPlaces: row.decisionId === river ? 4 : null })) }));
  const it = await lab(t, await played(100), { readGame: async () => structuredClone(gameOf(hands, { seats: 4 })), readTerms: async () => ({ ...termsOf(ICM, 100), result: { place: 1, placeTo: 1 } }) });
  const { run } = await it.service.analysisStart({ gameId: GAME }, () => {});
  await until(async () => (await it.service.analysisRun(run.id, () => {})).run.state !== 'running', 'the analysis ends');
  const rows = JSON.parse(fs.readFileSync(path.join(it.store, '.training', 'solver', 'analysis', 'v1', `${GAME}.json`), 'utf8')).decisions;
  const row = rows.find((one) => one.decisionId === river);
  assert.deepEqual([row.status, row.shown.projected, row.measured.stopped, row.measured.prize.stopped], ['solved', ['ante'], 'goal', 'goal'], JSON.stringify(row));
  let replace;
  for (const [extra, measured, loss] of [[{}, row.measured, row.value.lossBb.chip], [{ prizes: true }, row.measured.prize, row.value.lossBb.prize]]) {
    const made = await it.spot('river', { ante: true, ...extra });
    const over = await it.solved(made.spotId, { iterations: 1000, ...(replace ? { replace } : {}) });
    replace = over.solveId;
    const { path: line, side, hand, action } = made.hero;
    const { grade, solve } = await it.service.grade({ solveId: over.solveId, path: line, side, hand, action, revision: over.revision }, () => {});
    assert.deepEqual([solve.stopped, solve.iteration, solve.exploitabilityShare], [measured.stopped, measured.iterations, measured.exploitability]);
    assert.equal(extra.prizes ? grade.prize.gap : grade.gap, loss);
  }
  // A solve of a played hand is no answer of the trainer's: neither of its records is there.
  assert.deepEqual(fs.readdirSync(path.join(it.store, '.training')).filter((name) => name.startsWith('lab-trainer')), []);
});

test('the cards of another seat change nothing of what is listed, said or solved of an ante hand', async (t) => {
  const seats = Object.keys((await played(100)).positions[0]).filter((id) => id !== 'user');
  const said = [];
  for (const cards of [[['Qh', 'Qc'], ['Jh', 'Jc'], ['Th', 'Tc']], [['8h', '8c'], ['3h', '3c'], ['Ah', 'Ac']]]) {
    const game = await playScriptedHands(newStore(), { aiCount: 3, ante: 100, stacks: { user: 5000 }, hands: [{ ...HAND, holes: { ...HAND.holes, ...Object.fromEntries(seats.map((id, k) => [id, cards[k]])) } }] });
    const it = await lab(t, game);
    const spots = [];
    for (const street of STREETS) spots.push(without(await it.spot(street, { ante: true, prizes: true })));
    said.push({ lists: await it.lists({ ante: true }), spots });
  }
  assert.ok(said[0].spots.every((one) => one.eligible));
  assert.deepEqual(said[0], said[1]);
});

test('a hand outside the depths of the chart is refused without a look at the chart, with an ante or without', async () => {
  // (A chart that cannot be read is no reason to refuse it otherwise, nor to stop an analysis at it.)
  let reads = 0;
  const broken = () => { reads += 1; throw Object.assign(new Error('read'), { code: 'EIO' }); };
  for (const ante of [null, 100]) {
    const game = await playScriptedHands(newStore(), { aiCount: 3, startStack: 1000, ante, payouts: 'sng-50-30-20', hands: [{ ...HAND, script: { preflop: HAND.script.preflop } }] });
    const { replays: [replay] } = game;
    const hand = await analysed(game, 3);
    const rows = [...replayDecisionRows(replay, broken, { ante: true, streets: STREETS })];
    assert.deepEqual(rows.map((row) => [row.street, row.reason, row.depthBb]), STREETS.map((street) => [street, 'no-preflop-range', ante === null ? undefined : 20]));
    for (const row of rows) {
      assert.equal(replaySpot(replay, row.decisionId, broken, { ante: true, streets: STREETS }).reason, 'no-preflop-range');
      const at = hand.actions.findIndex((action) => action.playerId === 'user' && action.street === row.street);
      assert.equal(planDecision(hand, at, { chartOf: broken, tables: TABLES, terms: { shares: [5000, 3000, 2000], antePercent: ante } }).reason, 'no-preflop-range', `${ante} ${row.street}`);
    }
  }
  assert.equal(reads, 0);
  // What lets the depth be looked at first: every line that is taken for a charted one has its ranges in the chart.
  let situations = 0;
  for (const [seated, order] of Object.entries(PREFLOP_ORDERS_V3).filter(([count]) => Number(count) > 2)) {
    for (const potType of ['srp', '3bp']) for (const opener of order) for (const defender of order) {
      const situation = { seated: Number(seated), potType, opener, defender };
      if (!situationKeys(situation)) continue;
      situations += 1;
      assert.ok(preflopSituation(situation, labChart), JSON.stringify(situation));
    }
  }
  assert.ok(situations > 200, `${situations}`);
});

test('whoever reads the rows without asking for ante hands has them as they were, and asking changes no row of a hand without one', async () => {
  const [ante, plain] = [(await played(100)).replays[0], (await played(null)).replays[0]];
  assert.ok(replayDecisions(ante, labChart).every((row) => row.eligible === false && row.reason === 'ante'));
  assert.deepEqual(replayDecisions(ante, labChart, { ante: true }).map((row) => [row.street, row.reason]), [['flop', 'street'], ['turn', null], ['river', null]]);
  assert.equal(JSON.stringify(replayDecisions(plain, labChart, { ante: true })), JSON.stringify(replayDecisions(plain, labChart)));
});

test('over HTTP: the field is `true`, the query `1`, or neither is there; the health says the service takes them; and a measurement run is told of as ever', async (t) => {
  const it = await lab(t, await played(100));
  const served = async (options) => {
    const handle = await startDrillServer({ storeDir: it.store, token: TOKEN, labService: it.service, ...options });
    t.after(() => handle.close());
    return async (route, body) => {
      const response = await fetch(`http://127.0.0.1:${handle.port}/api/${route}`, { method: body ? 'POST' : 'GET', headers: { 'x-drill-token': TOKEN, connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: response.status, ...await response.json() };
    };
  };
  const ask = await served({ health: { capabilities: { labHandAnte: 7 } } });
  assert.equal((await ask('health')).capabilities.labHandAnte, 1);
  const off = await served({ labEnabled: false, health: { capabilities: { labHandAnte: 1 } } });
  assert.equal(Object.hasOwn((await off('health')).capabilities, 'labHandAnte'), false);
  const usage = { status: 400, ok: false, code: 'USAGE' };
  for (const [list, street] of [['lab/hand?game=g1&hand=1', 'turn'], ['lab/hand?game=g1&hand=1&street=flop', 'flop']]) {
    const find = (said) => said.decisions.find((row) => row.street === street);
    assert.deepEqual([find(await ask(list)).reason, find(await ask(`${list}&ante=1`)).eligible], ['ante', true], list);
    for (const more of ['&ante', '&ante=', '&ante=0', '&ante=true', '&ante=01', '&ante=1&ante=1']) assert.deepEqual(await ask(`${list}${more}`), usage, more);
  }
  const body = { gameId: 'g1', handNo: 1, decisionId: it.own('river'), tree: 'light' };
  assert.equal((await ask('lab/hand-spot', { ...body, ante: true })).eligible, true);
  assert.deepEqual(await ask('lab/hand-spot', body), { status: 200, ok: true, eligible: false, reason: 'ante' });
  for (const ante of [false, 'true', 1, null, {}]) assert.deepEqual(await ask('lab/hand-spot', { ...body, ante }), usage, JSON.stringify(ante));
  session(it.store, openRun());
  const locked = { status: 409, ok: false, code: 'GRID_LOCKED' };
  assert.deepEqual(await ask('lab/hand?game=g1&hand=1&street=flop&ante=1'), locked);
  for (const more of [{}, { decisionId: it.own('flop'), street: 'flop' }]) assert.deepEqual(await ask('lab/hand-spot', { ...body, ...more, ante: true, prizes: true }), locked);
  session(it.store, null);
});
