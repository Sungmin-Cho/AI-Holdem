import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { saveState, writeHandArchive } from '../engine/state.js';
import { newDeck } from '../engine/cards.js';
import { applyAction, createGame, legalFor, startHand } from '../engine/hand.js';
import { redactRecord, turnSummary, viewFor } from '../engine/views.js';
import { anteLedgerHolds, fullAnteAttainable, replayRecord, rulesOfRecord, uncalledReturnOf } from '../shared/hand-replay.js';
import { icmEquities } from '../shared/icm.js';
import { collectPrivateLiterals, materializeHandReplay, validatePrivateEngineState, validatePrivateRecord } from '../publish-contract.js';
import { validateEventsAgainstEngine, validateViewsAgainstEngine } from '../shared/multiplayer-publish.js';
import { buildReplaySteps } from '../server/public/replay-model.js';
import { createProjector } from '../server/public/replay-perspective.js';
import { prepare } from './helpers/replay-p3-fixtures.js';
import { replayDecisionSnapshot } from '../server/public/replay-facts.js';
import { buildHandResult, captureHandPrior } from '../server/public/hand-result.js';
import { decisionAid } from '../server/public/decision-aid.js';
import { chipFacts, winnablePotAfterCall } from '../shared/decision-facts.js';
import { normalizeHand } from '../export/hand-normalizer.js';
import { renderPokerStars } from '../export/pokerstars.js';
import { buildCanonical, buildText } from '../export/manifest.js';
import { createSessionSummaryCache } from '../tools/session-summary.js';
import { gameChecksOf, readReport } from '../tools/host-insights.js';
import { gameCheckLinesKo } from '../training/play-report.js';
import { validateCanonicalHand } from '../export/contracts.js';
import { replayChips, replayDecisionRows } from '../training/solver/from-replay.js';
import { formatReferenceReason, tournamentScopeReason, V2_REFERENCE_SOURCE, V3_REFERENCE_SOURCE } from '../shared/reference.js';
import { projectHint } from '../shared/hint-contract.js';
import { buildPreActionHint } from '../training/pre-action-hint.js';
import { evaluatePreflopReferenceV3 } from '../training/preflop-reference-v3.js';
import { comparePreflopChoice, evaluatePreflopReference, resolvePreflopReference } from '../training/preflop-reference.js';
import { replaySpot } from '../training/solver/from-replay.js';
import { toProcessReview } from '../training/process-review.js';
import { projectDecisionObservation } from '../shared/decision-observation.js';
import { evaluateDecision } from '../training/decision-evaluator.js';
import { loadReferenceDataset } from '../tools/preflop-dataset.js';

// Issue 406: every reader of a hand record, and every chart grader, against rules v3
// (big-blind ante) hands and multi-place payout games.
const ANTE = { format: 'bb', bbPercent: 100 };
const sum = (values) => values.reduce((a, b) => a + b, 0);

// Four seats [user, p1, p2, p3]; button index 0 moves to p1 at startHand, so p2 posts
// the small blind, p3 the big blind and the ante, and the user acts first preflop.
function start4(stacks, { ante = ANTE, deck, ...rest } = {}) {
  const game = createGame({ aiCount: 3, button: 0, ...(ante ? { ante } : {}), ...rest });
  game.seats.forEach((seat, i) => { seat.stack = stacks[i]; });
  return startHand(game, deck ? { deck } : {});
}

// Applies [playerId, action, amount] rows, each by the player whose turn it is.
function play(state, script, events = []) {
  let current = state;
  for (const [playerId, action, amount] of script) {
    assert.equal(legalFor(current).toAct, playerId, `turn of ${playerId}`);
    const next = applyAction(current, playerId, action, amount);
    events.push(...next.events);
    current = next.state;
  }
  return current;
}

// Everyone calls or checks until the hand is over.
function passive(state) {
  let current = state;
  while (!legalFor(current).handOver) {
    const legal = legalFor(current);
    current = applyAction(current, legal.toAct, legal.canCheck ? 'check' : 'call').state;
  }
  return current;
}

const walk = (stacks, options) => play(start4(stacks, options).state, [['user', 'fold'], ['p1', 'fold'], ['p2', 'fold']]).lastHand;

function verifiedReplay(record) {
  const replay = replayRecord(record, { reveal: 'all' });
  const model = buildReplaySteps(replay);
  assert.equal(model.ok, true, `${model.reason} at ${model.at}`);
  for (const playerId of Object.keys(record.startStacks)) assert.equal(model.steps.at(-1).stacks[playerId], record.endStacks[playerId]);
  const chips = sum(Object.values(record.startStacks));
  for (const step of model.steps) {
    assert.equal(sum(Object.values(step.stacks)) + (step.kind === 'result' ? 0 : step.total), chips, `step ${step.index} ${step.kind}`);
  }
  return { replay, model };
}

test('R1: a v3 record is read with its closed ante rows; extra keys, unknown versions and v2 antes are refused', () => {
  const record = walk([5000, 5000, 5000, 5000]);
  assert.deepEqual(rulesOfRecord(record), { rulesVersion: 3, antes: [{ playerId: 'p3', amount: 50, allIn: false }] });
  const replay = replayRecord(record, { reveal: 'all' });
  assert.equal(replay.rulesVersion, 3);
  assert.deepEqual(replay.antes, [{ playerId: 'p3', amount: 50, allIn: false }]);
  validatePrivateRecord(record, 'v3');
  const redacted = redactRecord(record, 'user');
  assert.equal(redacted.rulesVersion, 3);
  assert.deepEqual(redacted.antes, [{ playerId: 'p3', amount: 50, allIn: false }]);

  const withCards = structuredClone(record);
  withCards.antes[0].cards = ['As', 'Ah'];
  const future = { ...structuredClone(record), rulesVersion: 4 };
  const v2WithAntes = { ...structuredClone(record), rulesVersion: 2 };
  const twoRows = structuredClone(record);
  twoRows.antes.push({ playerId: 'user', amount: 50, allIn: false });
  for (const bad of [withCards, future, v2WithAntes, twoRows]) {
    assert.throws(() => replayRecord(bad, { reveal: 'all' }), { code: 'REPLAY_RECORD_INVALID' });
    assert.throws(() => validatePrivateRecord(bad, 'bad'), { code: 'PRIVATE_LITERAL_INVALID' });
    assert.throws(() => redactRecord(bad, 'user'));
  }
  // A v3 record with only its version removed is not read as a legacy one.
  const unversioned = structuredClone(record);
  delete unversioned.rulesVersion;
  assert.throws(() => rulesOfRecord(unversioned), { code: 'REPLAY_RECORD_INVALID' });
  assert.throws(() => replayRecord(unversioned, { reveal: 'all' }), { code: 'REPLAY_RECORD_INVALID' });
  assert.throws(() => validatePrivateRecord(unversioned, 'unversioned'), { code: 'PRIVATE_LITERAL_INVALID' });
  // A v2 record without antes and a legacy record without a version still read.
  const v2 = walk([5000, 5000, 5000, 5000], { ante: null });
  assert.deepEqual(rulesOfRecord(v2), { rulesVersion: 2 });
  const { rulesVersion, ...legacy } = v2;
  assert.equal(rulesOfRecord(legacy).rulesVersion, undefined);
});

test('R2: the replay model rebuilds walks, ante all-ins and short big blinds; a changed ante fails the check', () => {
  const cases = [
    walk([5000, 5000, 5000, 5000]),
    // BB 80: blind 50, then a 30-chip ante that puts it all in.
    passive(start4([5000, 5000, 5000, 80]).state).lastHand,
    // BB 30: the blind takes everything, no ante row.
    passive(start4([5000, 5000, 5000, 30]).state).lastHand,
    passive(start4([5000, 5000, 5000, 5000]).state).lastHand,
  ];
  assert.deepEqual(cases[1].antes, [{ playerId: 'p3', amount: 30, allIn: true }]);
  assert.deepEqual(cases[2].antes, []);
  for (const record of cases) {
    const { replay, model } = verifiedReplay(record);
    const deal = model.steps.find((step) => step.kind === 'deal');
    assert.deepEqual(deal.antes, record.antes.map(({ playerId, amount }) => ({ playerId, amount })));
    assert.equal(deal.total, sum(record.posts.map((post) => post.amount)) + sum(record.antes.map((row) => row.amount)));
    if (record.antes.length) {
      const changed = structuredClone(replay);
      changed.antes[0].amount -= 1;
      changed.antes[0].allIn = false;
      assert.equal(buildReplaySteps(changed).ok, false);
      const dropped = structuredClone(replay);
      dropped.antes = [];
      assert.equal(buildReplaySteps(dropped).ok, false);
    }
    const future = { ...structuredClone(replay), rulesVersion: 4 };
    assert.equal(buildReplaySteps(future).reason, 'rules');
    const noAntes = structuredClone(replay);
    delete noAntes.antes;
    assert.equal(buildReplaySteps(noAntes).reason, 'ante');
  }
  // A v2 replay may not carry antes.
  const v2 = replayRecord(walk([5000, 5000, 5000, 5000], { ante: null }), { reveal: 'all' });
  assert.equal(buildReplaySteps(v2).ok, true);
  assert.equal(buildReplaySteps({ ...v2, antes: [] }).reason, 'ante');
});

test('R3/R7: heads-up 25/50 with a 50 ante: the small blind needs 16.7%, in the engine snapshot and the replay facts alike', () => {
  const game = createGame({ aiCount: 1, button: 1, ante: ANTE });
  game.seats.forEach((seat, i) => { seat.stack = [5000, 100][i]; });
  const started = startHand(game).state;
  assert.equal(legalFor(started).toAct, 'user');
  assert.equal(legalFor(started).callAmount, 25);
  // The big blind is all in through its ante for exactly what the call matches: one pot,
  // one price, in the LLM summary and the host's aid alike.
  assert.match(turnSummary(started, 'user'), /필요 승률 17% \(콜 25 \/ 최종 팟 150\)/);
  const aid = decisionAid(viewFor(started, 'user'), 'user');
  assert.deepEqual(aid.items.filter((item) => ['need', 'odds'].includes(item.key)).map((item) => item.value), ['16.7%', '5:1']);
  const end = passive(started);
  const record = end.lastHand;
  assert.deepEqual(record.antes, [{ playerId: 'p1', amount: 50, allIn: true }]);
  const snap = record.decisions.find((decision) => decision.actorId === 'user');
  assert.equal(snap.anteChips, 50);
  assert.equal(snap.potBefore, 125);
  assert.equal(winnablePotAfterCall(snap), 150);
  assert.equal(chipFacts(snap).requiredEquity, 16.7);
  const { replay, model } = verifiedReplay(record);
  const index = model.steps.findIndex((step) => step.kind === 'action' && step.actor === 'user');
  const rebuilt = replayDecisionSnapshot(model, replay, 'user', index);
  assert.equal(rebuilt.anteChips, 50);
  assert.equal(rebuilt.publicSeats.find((seat) => seat.playerId === 'p1').contribution, 50);
  assert.equal(chipFacts(rebuilt).requiredEquity, 16.7);
});

test('R7: snapshots carry anteChips (even 0) in v3 hands and paidPlaces in multi-place payout games only', () => {
  const ante = start4([5000, 5000, 5000, 5000]).state;
  const utg = play(ante, [['user', 'call']]).hand.decisions[0];
  assert.equal(utg.anteChips, 50);
  assert.equal(utg.potBefore, 125);
  assert.equal(Object.hasOwn(utg, 'paidPlaces'), false);
  assert.equal(winnablePotAfterCall(utg), 175);
  const short = play(start4([5000, 5000, 5000, 30]).state, [['user', 'call']]).hand.decisions[0];
  assert.equal(short.anteChips, 0);
  const paid = play(start4([5000, 5000, 5000, 5000], { ante: null, payouts: 'sng-50-30-20' }).state, [['user', 'call']]).hand.decisions[0];
  assert.equal(paid.paidPlaces, 3);
  assert.equal(Object.hasOwn(paid, 'anteChips'), false);
  // Two paid places are the fewest that carry the marker.
  const two = play(start4([5000, 5000, 5000, 5000], { ante: null, payouts: [7000, 3000] }).state, [['user', 'call']]).hand.decisions[0];
  assert.equal(two.paidPlaces, 2);
  const plain = play(start4([5000, 5000, 5000, 5000], { ante: null }).state, [['user', 'call']]).hand.decisions[0];
  assert.equal(Object.hasOwn(plain, 'anteChips'), false);
  assert.equal(Object.hasOwn(plain, 'paidPlaces'), false);
});

test('R4: the solver lab refuses every decision of an ante hand with its own reason', () => {
  const record = passive(start4([5000, 5000, 5000, 5000]).state).lastHand;
  const rows = [...replayDecisionRows(replayRecord(record, { reveal: 'all' }), () => null)];
  assert.ok(rows.length > 0);
  for (const row of rows) assert.deepEqual([row.eligible, row.reason], [false, 'ante']);
  const plain = passive(start4([5000, 5000, 5000, 5000], { ante: null }).state).lastHand;
  const plainRows = [...replayDecisionRows(replayRecord(plain, { reveal: 'all' }), () => null)];
  assert.ok(plainRows.length > 0);
  for (const row of plainRows) assert.notEqual(row.reason, 'ante');
});

test('R5: the hand history prints the ante first and marks all-in on the payment that empties the stack', () => {
  const expectations = [
    // [big blind stack, posting lines in order]
    [100, ['p3: posts the ante 50', 'p2: posts small blind 25', 'p3: posts big blind 50 and is all-in']],
    [80, ['p3: posts the ante 30', 'p2: posts small blind 25', 'p3: posts big blind 50 and is all-in']],
    [30, ['p2: posts small blind 25', 'p3: posts big blind 30 and is all-in']],
    [5000, ['p3: posts the ante 50', 'p2: posts small blind 25', 'p3: posts big blind 50']],
  ];
  for (const [stack, lines] of expectations) {
    const record = walk([5000, 5000, 5000, stack]);
    const canonical = normalizeHand(record);
    assert.deepEqual(validateCanonicalHand(canonical), { exportStatus: 'ok' });
    const { text } = renderPokerStars({ hands: [canonical] });
    assert.deepEqual(text.split('\n').filter((line) => line.includes(' posts ')), lines, `stack ${stack}`);
    assert.ok(text.includes(`Total pot ${sum(record.pots.map((pot) => pot.amount))} |`));
  }
  const plain = renderPokerStars({ hands: [normalizeHand(walk([5000, 5000, 5000, 5000], { ante: null }))] }).text;
  assert.equal(plain.includes('ante'), false);
  for (const damage of [(r) => { r.rulesVersion = 4; }, (r) => { r.antes[0].cards = ['As', 'Ah']; }]) {
    const record = structuredClone(walk([5000, 5000, 5000, 5000]));
    damage(record);
    assert.equal(validateCanonicalHand(normalizeHand(record)).exportStatus, 'unsupported');
  }
});

test('R6: the relay accepts ante views and postings and binds state schema 3 to the tournament rules', () => {
  const opened = start4([5000, 5000, 5000, 5000]);
  const state = opened.state;
  const players = [{ playerId: 'user', kind: 'human' }];
  validateViewsAgainstEngine({ user: viewFor(state, 'user') }, { players, engineState: state });
  assert.throws(() => validateViewsAgainstEngine({ user: { ...viewFor(state, 'user'), ante: 0 } }, { players, engineState: state }), { code: 'BAD_VIEWS' });
  const events = opened.events.filter((event) => event.visibility === 'public');
  validateEventsAgainstEngine(events, state);
  for (const damage of [(row) => { row.cards = ['As', 'Ah']; }, (row) => { row.amount = 0; }, (row) => { row.amount = 49; },
    (row) => { row.playerId = 'p2'; }, (row) => { row.allIn = true; }]) {
    const changed = structuredClone(events);
    damage(changed.find((event) => event.type === 'blinds_posted').antes[0]);
    assert.throws(() => validateEventsAgainstEngine(changed, state), { code: 'BAD_EVENTS' });
  }
  // A big blind whose blind took its whole stack posts no ante row: the event's empty
  // list matches the hand's.
  const blindOnly = start4([5000, 5000, 5000, 50]);
  assert.deepEqual(blindOnly.state.hand.antes, []);
  validateEventsAgainstEngine(blindOnly.events.filter((event) => event.visibility === 'public'), blindOnly.state);
  // The rows are the hand's own: an ante hand's event carries them, a v2 hand's none.
  const dropped = structuredClone(events);
  delete dropped.find((event) => event.type === 'blinds_posted').antes;
  assert.throws(() => validateEventsAgainstEngine(dropped, state), { code: 'BAD_EVENTS' });
  const v2Opened = start4([5000, 5000, 5000, 5000], { ante: null });
  const v2Events = v2Opened.events.filter((event) => event.visibility === 'public');
  validateEventsAgainstEngine(v2Events, v2Opened.state);
  const v2Added = structuredClone(v2Events);
  v2Added.find((event) => event.type === 'blinds_posted').antes = [{ playerId: 'p3', amount: 50, allIn: false }];
  assert.throws(() => validateEventsAgainstEngine(v2Added, v2Opened.state), { code: 'BAD_EVENTS' });
  validatePrivateEngineState(state);
  // Between hands the game's ante is a whole percentage from 10 to 100.
  const idle = createGame({ aiCount: 1, ante: { format: 'bb', bbPercent: 50 } });
  validatePrivateEngineState(idle);
  for (const bbPercent of [50.5, 101, 9]) {
    const changed = structuredClone(idle);
    changed.config.ante.bbPercent = bbPercent;
    assert.throws(() => validatePrivateEngineState(changed), { code: 'PRIVATE_LITERAL_INVALID', message: /tournament rules/ }, String(bbPercent));
  }
  // The hand in play is bound to the game's ante: a row below the ante with chips left
  // reads as a plain ante row, and only the game's rules refuse it.
  for (const damage of [(hand) => { hand.antes[0].amount = 49; }, (hand) => { hand.antes = []; },
    (hand) => { hand.rulesVersion = 2; delete hand.antes; }]) {
    const changed = structuredClone(state);
    damage(changed.hand);
    assert.throws(() => validatePrivateEngineState(changed), { code: 'PRIVATE_LITERAL_INVALID' });
  }
  // The blind rows are bound to the hand's seats and level: an 80-chip big blind's 50 + 30
  // moved to 40 + 40 keeps the total but is not the level's blind, and swapped rows are
  // not the button's seats. The engine refuses both before the first action.
  const shortLive = start4([5000, 5000, 5000, 80]).state;
  validatePrivateEngineState(shortLive);
  for (const damage of [(hand) => { hand.posts[1].amount = 40; hand.antes[0] = { playerId: 'p3', amount: 40, allIn: true }; },
    (hand) => { hand.posts.reverse(); }, (hand) => { hand.posts[0].allIn = true; },
    // A hole where the small blind's row was keeps the array's length.
    (hand) => { delete hand.posts[0]; }]) {
    const changed = structuredClone(shortLive);
    damage(changed.hand);
    assert.throws(() => legalFor(changed), { code: 'STATE_INVALID' });
    assert.throws(() => validatePrivateEngineState(changed), { code: 'PRIVATE_LITERAL_INVALID' });
  }
  // The smallest share the game takes, 10%, is a game the relay takes.
  validatePrivateEngineState(start4([5000, 5000, 5000, 5000], { ante: { format: 'bb', bbPercent: 10 } }).state);
  const paid = start4([5000, 5000, 5000, 5000], { ante: null, payouts: 'sng-50-30-20' }).state;
  const plain = start4([5000, 5000, 5000, 5000], { ante: null }).state;
  assert.deepEqual([state.schemaVersion, paid.schemaVersion, plain.schemaVersion], [3, 3, 1]);
  validatePrivateEngineState(paid);
  validatePrivateEngineState(plain);
  for (const bad of [{ ...state, schemaVersion: 2 }, { ...paid, schemaVersion: 1 }, { ...plain, schemaVersion: 3 }]) {
    assert.throws(() => validatePrivateEngineState(bad), { code: 'PRIVATE_LITERAL_INVALID' });
  }
  // Schema 3 holds only what createGame stores: a normalized ante, payouts paying two
  // places or more under their own id, and neither in a cash game.
  const withConfig = (base, config) => ({ ...base, config: { ...base.config, ...config } });
  for (const config of [{ payouts: { presetId: 'winner-take-all', shares: [10000] } },
    { payouts: { presetId: 'custom', shares: [5000, 3000, 2000] } }, { payouts: { presetId: ['sng-50-30-20'], shares: [5000, 3000, 2000] } },
    { payouts: { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000], extra: 1 } }, { payouts: 'sng-50-30-20' }]) {
    assert.throws(() => validatePrivateEngineState(withConfig(paid, config)), { code: 'PRIVATE_LITERAL_INVALID' }, JSON.stringify(config));
  }
  for (const config of [{ ante: { format: 'bb', bbPercent: 5 } }, { ante: { format: 'bb' } }, { ante: { format: 'bb', bbPercent: 50, x: 1 } },
    { ante: { format: 'classic', bbPercent: 50 } }, { mode: 'cash-training' }]) {
    assert.throws(() => validatePrivateEngineState(withConfig(state, config)), { code: 'PRIVATE_LITERAL_INVALID' }, JSON.stringify(config));
  }
  validatePrivateEngineState(withConfig(paid, { payouts: { presetId: 'custom', shares: [7000, 3000] } }));
});

test('R11: readers outside the shared replay hold the same contract; the exporter reconciles an ante hand', () => {
  // The browser replay model: the closed row, paid by the big blind.
  const replay = replayRecord(walk([5000, 5000, 5000, 5000]), { reveal: 'all' });
  assert.equal(buildReplaySteps(replay).ok, true);
  const extraKey = structuredClone(replay);
  extraKey.antes[0].cards = ['As', 'Ah'];
  assert.deepEqual([buildReplaySteps(extraKey).ok, buildReplaySteps(extraKey).reason], [false, 'ante']);
  const otherPayer = structuredClone(replay);
  otherPayer.antes[0].playerId = 'p2';
  assert.equal(buildReplaySteps(otherPayer).reason, 'ante');
  // No row only when the blind took the whole stack; both blinds posted; no ante over the
  // big blind. Each is refused as the ante, before the pots are replayed.
  for (const [label, damage] of [
    ['no row while chips were left', (r) => { r.antes = []; }],
    ['one post', (r) => { r.posts.pop(); }],
    ['more than the big blind', (r) => { r.antes[0].amount = 51; }],
    ['a full ante below the smallest share', (r) => { r.antes[0].amount = 4; }],
  ]) {
    const bad = structuredClone(replay);
    damage(bad);
    assert.equal(buildReplaySteps(bad).reason, 'ante', label);
  }
  // At 100/200 every full ante is even; 51 is only an all-in from what the blind left.
  const replay200 = replayRecord(walk([5000, 5000, 5000, 5000], { blinds0: [100, 200] }), { reveal: 'all' });
  const odd = structuredClone(replay200);
  odd.antes[0].amount = 51;
  assert.equal(buildReplaySteps(odd).reason, 'ante');
  assert.equal(buildReplaySteps(replayRecord(walk([5000, 5000, 5000, 251], { blinds0: [100, 200] }), { reveal: 'all' })).ok, true);
  // The smallest share: 10% of a 50 big blind is a full ante of 5.
  const tenth = walk([5000, 5000, 5000, 5000], { ante: { format: 'bb', bbPercent: 10 } });
  assert.deepEqual(rulesOfRecord(tenth).antes, [{ playerId: 'p3', amount: 5, allIn: false }]);
  assert.equal(buildReplaySteps(replayRecord(tenth, { reveal: 'all' })).ok, true);
  assert.deepEqual(validateCanonicalHand(normalizeHand(tenth)), { exportStatus: 'ok' });
  // Rounding half up from below: 99% of a 151 big blind is 149.49, an ante of 149, which
  // the engine charges and every reader takes.
  const rounded = walk([5000, 5000, 5000, 5000], { blinds0: [75, 151], ante: { format: 'bb', bbPercent: 99 } });
  assert.deepEqual(rounded.antes, [{ playerId: 'p3', amount: 149, allIn: false }]);
  assert.deepEqual(rulesOfRecord(rounded).antes, rounded.antes);
  assert.equal(buildReplaySteps(replayRecord(rounded, { reveal: 'all' })).ok, true);
  assert.deepEqual(validateCanonicalHand(normalizeHand(rounded)), { exportStatus: 'ok' });
  // Exactly half rounds up: 25% of a 150 big blind is 37.5, an ante of 38.
  const half = walk([5000, 5000, 5000, 5000], { blinds0: [75, 150], ante: { format: 'bb', bbPercent: 25 } });
  assert.deepEqual(half.antes, [{ playerId: 'p3', amount: 38, allIn: false }]);
  assert.deepEqual(rulesOfRecord(half).antes, half.antes);
  assert.equal(buildReplaySteps(replayRecord(half, { reveal: 'all' })).ok, true);
  assert.deepEqual(validateCanonicalHand(normalizeHand(half)), { exportStatus: 'ok' });
  // A nominal blind is a whole chip count even where the post is capped by the stack: a big
  // blind of 50 that took a 50-chip stack does not read as a blind of 50.5.
  const capped = walk([5000, 5000, 5000, 50]);
  const halfChip = structuredClone(capped);
  halfChip.blinds[1] = 50.5;
  assert.throws(() => rulesOfRecord(halfChip), { code: 'REPLAY_RECORD_INVALID' });
  const halfChipReplay = replayRecord(capped, { reveal: 'all' });
  halfChipReplay.blinds[1] = 50.5;
  assert.equal(buildReplaySteps(halfChipReplay).reason, 'ante');
  const halfChipHand = normalizeHand(capped);
  assert.deepEqual(validateCanonicalHand(structuredClone(halfChipHand)), { exportStatus: 'ok' });
  halfChipHand.blinds[1] = 50.5;
  assert.equal(validateCanonicalHand(halfChipHand).exportStatus, 'unsupported');
  // The smallest blinds an ante game takes, 1/2 with a full ante of 2, read everywhere.
  const tiny = walk([5000, 5000, 5000, 5000], { blinds0: [1, 2] });
  assert.deepEqual(rulesOfRecord(tiny).antes, [{ playerId: 'p3', amount: 2, allIn: false }]);
  assert.equal(buildReplaySteps(replayRecord(tiny, { reveal: 'all' })).ok, true);
  assert.deepEqual(validateCanonicalHand(normalizeHand(tiny)), { exportStatus: 'ok' });
  // The blind rows are the positions' seats posting the level's blinds.
  const shortReplay = replayRecord(walk([5000, 5000, 5000, 80]), { reveal: 'all' });
  for (const [label, damage] of [
    ['a big blind post below the level', (r) => { r.posts[1].amount = 40; r.antes[0].amount = 40; }],
    ['the blind rows swapped', (r) => { r.posts.reverse(); r.antes[0].playerId = r.posts[1].playerId; }],
    ['another position', (r) => { r.positions[r.posts[1].playerId] = 'UTG'; }],
    ['a small blind all-in mark', (r) => { r.posts[0].allIn = true; }],
  ]) {
    const bad = structuredClone(shortReplay);
    damage(bad);
    assert.equal(buildReplaySteps(bad).reason, 'ante', label);
  }
  assert.equal(buildReplaySteps(replayRecord(walk([5000, 5000, 5000, 50]), { reveal: 'all' })).ok, true);
  assert.equal(buildReplaySteps(replayRecord(walk([5000, 5000, 5000, 80]), { reveal: 'all' })).ok, true);

  // The solver lab: a v2 replay with an ante row is evidence it cannot read.
  const plain = passive(start4([5000, 5000, 5000, 5000], { ante: null }).state).lastHand;
  const v2Replay = replayRecord(plain, { reveal: 'all' });
  const decisionId = v2Replay.actions.find((action) => action.playerId === 'user' && action.street !== 'preflop')?.decisionId;
  assert.ok(decisionId);
  assert.notEqual(replaySpot(v2Replay, decisionId, () => null).reason, 'evidence');
  const v2Ante = { ...structuredClone(v2Replay), antes: [{ playerId: 'p3', amount: 50, allIn: false }] };
  assert.deepEqual(replaySpot(v2Ante, decisionId, () => null), { eligible: false, reason: 'evidence' });
  const unknown = { ...structuredClone(v2Replay), rulesVersion: 4 };
  assert.deepEqual(replaySpot(unknown, decisionId, () => null), { eligible: false, reason: 'evidence' });

  // The process review: the record's rules decide the ante marker its decisions carry.
  const anteHand = passive(start4([5000, 5000, 5000, 5000]).state).lastHand;
  // Every host decision of the hand gets the one status.
  const status = (record) => {
    const rows = toProcessReview(record).decisions.map((row) => row.processStatus === 'available' ? 'ok' : row.unavailableReason);
    assert.ok(rows.length > 0);
    return [...new Set(rows)];
  };
  assert.deepEqual(status(anteHand), ['ok']);
  assert.deepEqual(status(plain), ['ok']);
  const nullRows = { ...structuredClone(anteHand), antes: null };
  assert.deepEqual(status(nullRows), ['PROCESS_SNAPSHOT_INVALID']);
  const markerLost = structuredClone(anteHand);
  for (const snapshot of markerLost.decisions) delete snapshot.anteChips;
  assert.deepEqual(status(markerLost), ['PROCESS_SNAPSHOT_INVALID']);
  const markerChanged = structuredClone(anteHand);
  for (const snapshot of markerChanged.decisions) snapshot.anteChips = 49;
  assert.deepEqual(status(markerChanged), ['PROCESS_SNAPSHOT_INVALID']);
  const markerAdded = structuredClone(plain);
  for (const snapshot of markerAdded.decisions) snapshot.anteChips = 0;
  assert.deepEqual(status(markerAdded), ['PROCESS_SNAPSHOT_INVALID']);
  // A payout marker is a whole number of places from 2 to 9.
  for (const paidPlaces of [2.5, 1, 10]) {
    const marked = structuredClone(plain);
    for (const snapshot of marked.decisions) snapshot.paidPlaces = paidPlaces;
    assert.deepEqual(status(marked), ['PROCESS_SNAPSHOT_INVALID'], String(paidPlaces));
  }
  const paidTwo = structuredClone(plain);
  for (const snapshot of paidTwo.decisions) snapshot.paidPlaces = 2;
  assert.deepEqual(status(paidTwo), ['ok']);

  // The exporter: the ante row is the big blind's, and the payments fund the pots exactly.
  const record = walk([5000, 5000, 5000, 5000]);
  assert.deepEqual(validateCanonicalHand(normalizeHand(record)), { exportStatus: 'ok' });
  for (const [label, damage] of [
    ['one chip short', (r) => { r.antes[0].amount = 49; }],
    ['more than the stack', (r) => { r.antes[0].amount = 5100; }],
    ['another payer', (r) => { r.antes[0].playerId = 'p2'; }],
    ['a wrong all-in mark', (r) => { r.antes[0].allIn = true; }],
    ['a pot one chip off', (r) => { r.pots[0].amount += 1; }],
  ]) {
    const damaged = structuredClone(record);
    damage(damaged);
    assert.equal(validateCanonicalHand(normalizeHand(damaged)).exportStatus, 'unsupported', label);
  }
  // A short big blind's partial ante, all in, reconciles too.
  assert.deepEqual(validateCanonicalHand(normalizeHand(walk([5000, 5000, 5000, 80]))), { exportStatus: 'ok' });
  assert.deepEqual(validateCanonicalHand(normalizeHand(walk([5000, 5000, 5000, 251], { blinds0: [100, 200] }))), { exportStatus: 'ok' });
  // The exporter's own check, on a hand whose payments still balance: an odd full ante
  // at a big blind of 200 is a share no percentage makes.
  const canonical200 = normalizeHand(walk([5000, 5000, 5000, 5000], { blinds0: [100, 200] }));
  assert.deepEqual(validateCanonicalHand(canonical200), { exportStatus: 'ok' });
  canonical200.antes[0].amount = 51;
  canonical200.pots[0].amount -= 149;
  assert.equal(validateCanonicalHand(canonical200).exportStatus, 'unsupported');
  // The exporter's own check on balanced hands: one ante row at most, and the blind rows
  // are the button's seats posting the level's blinds.
  for (const [label, damage] of [
    ['two rows that add up', (hand) => { hand.antes = [{ playerId: 'p3', amount: 25, allIn: false }, { playerId: 'p3', amount: 25, allIn: false }]; }],
    ['a big blind post below the level', (hand) => { hand.posts[1].amount = 40; hand.antes[0].amount = 40; }],
    ['the blind rows swapped', (hand) => { hand.posts.reverse(); hand.antes[0].playerId = hand.posts[1].playerId; }],
    ['another button', (hand) => { hand.button = 'p3'; }],
    ['rows that are not a list', (hand) => { hand.antes = 'x'; }],
    ['a row with another key', (hand) => { hand.antes[0].note = 'x'; }],
    ['a row with a text amount', (hand) => { hand.antes[0].amount = '30'; }],
    ['a row that is not an object', (hand) => { hand.antes = [null]; }],
    ['a small blind all-in mark', (hand) => { hand.posts[0].allIn = true; }],
    ['a hole for the small blind row', (hand) => { delete hand.posts[0]; }],
    ['blinds written as text', (hand) => { hand.blinds = hand.blinds.map(String); }],
  ]) {
    const canonical = normalizeHand(label === 'two rows that add up' ? walk([5000, 5000, 5000, 5000]) : walk([5000, 5000, 5000, 80]));
    assert.deepEqual(validateCanonicalHand(structuredClone(canonical)), { exportStatus: 'ok' }, label);
    damage(canonical);
    assert.equal(validateCanonicalHand(canonical).exportStatus, 'unsupported', label);
  }
  // A big blind whose blind took its whole stack has no ante row, not a row of nothing.
  const emptied = normalizeHand(walk([5000, 5000, 5000, 50]));
  assert.deepEqual(emptied.antes, []);
  assert.deepEqual(validateCanonicalHand(structuredClone(emptied)), { exportStatus: 'ok' });
  emptied.antes = [{ playerId: 'p3', amount: 0, allIn: true }];
  assert.equal(validateCanonicalHand(emptied).exportStatus, 'unsupported');
  // And a big blind with chips left owes its row: dropping it, with the pot and the
  // winner's share taken down to match, still balances but is not the hand.
  const owed = normalizeHand(walk([5000, 5000, 5000, 5000]));
  assert.deepEqual(validateCanonicalHand(structuredClone(owed)), { exportStatus: 'ok' });
  owed.antes = [];
  owed.pots[0].amount -= 50;
  owed.pots[0].winners[0].share -= 50;
  assert.equal(validateCanonicalHand(owed).exportStatus, 'unsupported');
  // An ante hand names its rules version beside its ante list, and loses neither: without
  // the list its pot would print with the dead chips unaccounted for.
  const v3Hand = normalizeHand(walk([5000, 5000, 5000, 5000]));
  assert.equal(v3Hand.rulesVersion, 3);
  for (const [label, damage] of [['no ante list', (hand) => { delete hand.antes; }], ['no rules version', (hand) => { delete hand.rulesVersion; }],
    ['another rules version', (hand) => { hand.rulesVersion = 4; }], ['another rules version without antes', (hand) => { hand.rulesVersion = 4; delete hand.antes; }],
    ['an older rules version named', (hand) => { hand.rulesVersion = 1; delete hand.antes; }],
    // The exporter's own row checks, on the normalized hand itself.
    ['another payer', (hand) => { hand.antes[0].playerId = 'p2'; }], ['an all-in mark', (hand) => { hand.antes[0].allIn = true; }],
    ['a short ante with the pot as it was', (hand) => { hand.antes[0].amount = 49; }]]) {
    const damaged = structuredClone(v3Hand);
    damage(damaged);
    assert.equal(validateCanonicalHand(damaged).exportStatus, 'unsupported', label);
  }
  // An older hand has neither key.
  const v2Hand = normalizeHand(passive(start4([5000, 5000, 5000, 5000], { ante: null }).state).lastHand);
  assert.equal(Object.hasOwn(v2Hand, 'rulesVersion') || Object.hasOwn(v2Hand, 'antes'), false);
  assert.deepEqual(validateCanonicalHand(v2Hand), { exportStatus: 'ok' });
  // The text writer prints an ante hand only as the exporter's check reads it, whoever
  // built the payload: a 49-chip ante is a warning and no hand text.
  const heads = normalizeHand(play(startHand(createGame({ aiCount: 1, button: 0 , ante: ANTE })).state, [['p1', 'fold']]).lastHand);
  const good = buildText({ hands: [heads], warnings: [] }, { exportedAt: 'T' });
  assert.match(good.text, /posts the ante 50/);
  assert.deepEqual(good.warnings, []);
  const short49 = structuredClone(heads);
  short49.antes[0].amount = 49;
  const refused = buildText({ hands: [short49], warnings: [] }, { exportedAt: 'T' });
  assert.equal(refused.text.includes(`#AIH1-${heads.handNo}`), false);
  assert.deepEqual(refused.warnings.map((row) => row.exportStatus), ['unsupported']);
  // A hand of the earlier rules is printed as before, without the check.
  assert.equal(buildText({ hands: [v2Hand], warnings: [] }, { exportedAt: 'T' }).text, renderPokerStars({ hands: [v2Hand] }, { exportedAt: 'T' }).text);
  // A hole where the row was is not a row.
  const sparse = normalizeHand(walk([5000, 5000, 5000, 5000]));
  delete sparse.antes[0];
  assert.equal(sparse.antes.length, 1);
  assert.equal(validateCanonicalHand(sparse).exportStatus, 'unsupported');
});

test('R12: every shared reader binds the ante row to the big blind and what its blind left', () => {
  // p3 posts the big blind: 50 from 5000 leaves 4950, from 80 leaves 30, from 50 leaves 0.
  const full = walk([5000, 5000, 5000, 5000]);
  const short = walk([5000, 5000, 5000, 80]);
  const blindAllIn = walk([5000, 5000, 5000, 50]);
  // Heads-up at 25/50 with a 10% ante: the button (button index 0 moves to p1) posts the
  // small blind, the user the big blind and the ante of 5.
  const headsUp = play(startHand(createGame({ aiCount: 1, button: 0, ante: { format: 'bb', bbPercent: 10 } })).state, [['p1', 'fold']]).lastHand;
  assert.deepEqual(rulesOfRecord(headsUp).antes, [{ playerId: 'user', amount: 5, allIn: false }]);
  // Button index 1 moves to the user: the user posts the small blind and folds.
  const headsUpFold = play(startHand(createGame({ aiCount: 1, button: 1, ante: { format: 'bb', bbPercent: 10 } })).state, [['user', 'fold']]).lastHand;
  // At 100/200: a full ante of 200, and 51 paid all in from a stack of 251.
  const walk200 = walk([5000, 5000, 5000, 5000], { blinds0: [100, 200] });
  const short200 = walk([5000, 5000, 5000, 251], { blinds0: [100, 200] });
  assert.deepEqual(rulesOfRecord(short200).antes, [{ playerId: 'p3', amount: 51, allIn: true }]);
  assert.deepEqual(rulesOfRecord(short).antes, [{ playerId: 'p3', amount: 30, allIn: true }]);
  assert.deepEqual(rulesOfRecord(blindAllIn).antes, []);
  // A hand with a raise over the big blind's own post, a re-raise and calls on later
  // streets: raises are to an amount, so each adds what it raises over the player's bet.
  let raised = play(start4([5000, 5000, 5000, 5000]).state, [['user', 'raise', 150], ['p1', 'fold'], ['p2', 'fold'], ['p3', 'raise', 450], ['user', 'call']]);
  raised = play(raised, [['p3', 'raise', 100], ['user', 'raise', 300], ['p3', 'call']]);
  raised = passive(raised).lastHand;
  assert.deepEqual(rulesOfRecord(raised).antes, [{ playerId: 'p3', amount: 50, allIn: false }]);
  validatePrivateRecord(raised, 'raised');
  const potOf = (r) => r.pots[0];
  // Each case breaks one rule; the pots are moved with the ante where it would otherwise
  // also break the payment balance.
  const cases = [
    ['the small blind pays it', full, (r) => { r.antes[0].playerId = 'p2'; }],
    ['more than the blind left', short, (r) => { r.antes[0].amount = 31; r.antes[0].allIn = false; potOf(r).amount += 1; }],
    ['all-in when chips are left', full, (r) => { r.antes[0].allIn = true; }],
    ['not all-in when it took the rest', short, (r) => { r.antes[0].allIn = false; }],
    ['no row while chips were left', full, (r) => { r.antes = []; potOf(r).amount -= 50; }],
    ['a row after the blind took everything', blindAllIn, (r) => { r.antes = [{ playerId: 'p3', amount: 1, allIn: true }]; potOf(r).amount += 1; }],
    ['a hole for the row', full, (r) => { delete r.antes[0]; }],
    ['the big blind post gone', full, (r) => { r.posts.pop(); }],
    ['no starting stack for the big blind', full, (r) => { delete r.startStacks.p3; }],
    // The payments: the ante is the only dead money, so its amount is bound to the pots.
    ['an ante one chip short of the pots', full, (r) => { r.antes[0].amount = 49; }],
    ['an ante one chip over the pots', full, (r) => { r.antes[0].amount = 51; }],
    ['a pot one chip off', full, (r) => { potOf(r).amount += 1; }],
    ['a return one chip off', raised, (r) => { r.uncalledReturns = { ...r.uncalledReturns, p3: 1 }; }],
    ['a call one chip off', raised, (r) => { r.actions.find((row) => row.action === 'call').amount += 1; }],
    ['a raise one chip off', raised, (r) => { r.actions.find((row) => row.action === 'raise').amount += 1; }],
    ['no pots', full, (r) => { delete r.pots; }],
    ['more than the big blind, the pots moved with it', full, (r) => { r.antes[0].amount = 51; potOf(r).amount += 1; }],
    // A full ante is a share of the big blind some percentage 10..100 makes: at 50 the
    // smallest is 5, and at 200 every one is even. The pots move with it.
    ['a full ante below the smallest share', full, (r) => { r.antes[0].amount = 1; potOf(r).amount -= 49; }],
    ['an odd full ante at a big blind of 200', walk200, (r) => { r.antes[0].amount = 51; potOf(r).amount -= 149; }],
    // The blind rows are the record's blinds: the short big blind's 50 + 30 moved to 40 + 40
    // balances but is not the level's blind; swapped rows with the ante moved to the new
    // second row balance too but are not the positions' blinds.
    ['a big blind post below the level', short, (r) => { r.posts[1].amount = 40; r.antes[0].amount = 40; }],
    ['the blind rows swapped, the ante moved', headsUp, (r) => { r.posts.reverse(); r.antes[0].playerId = r.posts[1].playerId; }],
    ['a small blind all-in mark', full, (r) => { r.posts[0].allIn = true; }],
    ['no positions', full, (r) => { delete r.positions; }],
  ];
  for (const [label, base, damage] of cases) {
    const bad = structuredClone(base);
    damage(bad);
    assert.throws(() => rulesOfRecord(bad), { code: 'REPLAY_RECORD_INVALID' }, label);
    assert.throws(() => replayRecord(bad, { reveal: 'all' }), { code: 'REPLAY_RECORD_INVALID' }, label);
    assert.throws(() => validatePrivateRecord(bad, label), { code: 'PRIVATE_LITERAL_INVALID' }, label);
    assert.throws(() => redactRecord(bad, 'user'), undefined, label);
  }
  for (const good of [full, short, blindAllIn, raised, walk200, short200, headsUp]) {
    validatePrivateRecord(good, 'good');
    const redacted = JSON.parse(JSON.stringify(redactRecord(good, 'user')));
    assert.deepEqual(redacted.antes, rulesOfRecord(good).antes);
    // The redacted record (the coach's and the final review's input) keeps the position
    // labels its blind rows are bound to, so its decisions stay readable.
    assert.deepEqual(redacted.positions, good.positions);
    assert.deepEqual(rulesOfRecord(redacted).antes, rulesOfRecord(good).antes);
    for (const decision of toProcessReview(redacted).decisions) assert.equal(decision.processStatus, 'available');
  }
  // The host folding from the small blind heads-up is a decision of the redacted record.
  assert.deepEqual(toProcessReview(redactRecord(headsUpFold, 'user')).decisions.map((row) => row.processStatus), ['available']);
  // A record of the earlier rules is redacted as before, without position labels.
  const v2Hand = walk([5000, 5000, 5000, 5000], { ante: null });
  assert.equal(Object.hasOwn(redactRecord(v2Hand, 'user'), 'positions'), false);

  // The relay compares a posting's ante rows by their fields, not their key order.
  const opened = start4([5000, 5000, 5000, 5000]);
  const events = structuredClone(opened.events.filter((event) => event.visibility === 'public'));
  const posted = events.find((event) => event.type === 'blinds_posted');
  posted.antes = [{ allIn: false, amount: 50, playerId: 'p3' }];
  validateEventsAgainstEngine(events, opened.state);

  // The solver lab's chip mirror has no dead money: it replays only records of the
  // earlier rules, and none with ante rows.
  const plain = passive(start4([5000, 5000, 5000, 5000], { ante: null }).state).lastHand;
  const replay = replayRecord(plain, { reveal: 'all' });
  const prefix = { blinds: replay.blinds, startStacks: replay.startStacks, posts: replay.posts, positions: replay.positions, actions: replay.actions, board: replay.board };
  assert.ok(replayChips(prefix));
  assert.equal(replayChips({ ...prefix, rulesVersion: 3 }), null);
  assert.equal(replayChips({ ...prefix, rulesVersion: 4 }), null);
  assert.equal(replayChips({ ...prefix, antes: [{ playerId: 'p3', amount: 50, allIn: false }] }), null);
});

test('R13: the LLM turn summary and both replay perspectives name the ante actually paid', () => {
  // p3's 80 chips: the 50 blind, then a 30-chip ante (all in).
  for (const [stacks, paid] of [[[5000, 5000, 5000, 5000], 50], [[5000, 5000, 5000, 80], 30]]) {
    const summary = turnSummary(start4(stacks).state, 'user');
    assert.ok(summary.includes(`블라인드 25/50 앤티 ${paid} |`), summary);
    const prepared = prepare(walk(stacks), { reveal: 'all', names: { user: '나' } });
    const deal = prepared.model.steps.find((step) => step.kind === 'deal');
    for (const perspective of ['own', 'full']) {
      const frame = createProjector({ ...prepared, perspective, viewer: 'user', name: (playerId) => playerId })
        .at(deal.index, { amount: (value) => `${value}칩`, short: (value) => `${value}` });
      assert.ok(frame.details.some((row) => row.text === `p3 BB 앤티 ${paid}칩`), `${perspective} ${JSON.stringify(frame.details)}`);
    }
  }
  assert.equal(turnSummary(start4([5000, 5000, 5000, 5000], { ante: null }).state, 'user').includes('앤티'), false);
  // While the next hand is live, the previous hand's record is read through the same
  // allow-list: a record of unknown rules gives no observation.
  const first = play(start4([5000, 5000, 5000, 5000]).state, [['user', 'fold'], ['p1', 'fold'], ['p2', 'fold']]);
  const second = startHand(first).state;
  const actor = legalFor(second).toAct;
  assert.ok(turnSummary(second, actor).includes('최근 완료 핸드 공개 관측: 핸드 1;'));
  const unknown = structuredClone(second);
  unknown.lastHand.rulesVersion = 4;
  assert.equal(turnSummary(unknown, actor).includes('최근 완료 핸드 공개 관측'), false);
});

test('R8: the result card nets a big blind walk at +25 and a short big blind from what it really paid', () => {
  // button index 1 moves to p2: p3 posts the small blind and the user the big blind.
  // 50: the blind takes the whole stack and no ante row is posted; 100: the full ante
  // takes the rest, all in.
  for (const [stack, net] of [[5000, 25], [80, 25], [50, 25], [100, 25]]) {
    const game = createGame({ aiCount: 3, button: 1, ante: ANTE });
    game.seats.forEach((seat, i) => { seat.stack = [stack, 5000, 5000, 5000][i]; });
    const opened = startHand(game);
    const log = [...opened.events];
    const prior = captureHandPrior(null, { view: viewFor(opened.state, 'user'), log, viewer: 'user' });
    assert.equal(prior.handStartStack, stack);
    const end = play(opened.state, [['p1', 'fold'], ['p2', 'fold'], ['p3', 'fold']], log);
    const result = buildHandResult({ log, view: viewFor(end, 'user'), viewer: 'user', prior });
    assert.equal(result.myNet, net);
    assert.equal(end.seats[0].stack - stack, net);
  }
  // An ante game's posting must list its ante rows: without them, or with a malformed
  // one, the card has no baseline (it would show +75 for the walk); a game without an
  // ante takes none.
  const posting = (log) => log.find((event) => event.type === 'blinds_posted');
  const opened = startHand(createGame({ aiCount: 3, button: 1, ante: ANTE }));
  const view = viewFor(opened.state, 'user');
  assert.equal(view.ante, 50);
  for (const [label, damage] of [
    ['rows missing', (log) => { delete posting(log).antes; }],
    ['a string amount', (log) => { posting(log).antes[0].amount = '50'; }],
    ['no payer', (log) => { delete posting(log).antes[0].playerId; }],
    ['a zero row', (log) => { posting(log).antes[0].amount = 0; }],
    ['a second row', (log) => { posting(log).antes.push({ ...posting(log).antes[0] }); }],
    ['no row while the blind left chips', (log) => { posting(log).antes = []; }],
    ['another payer', (log) => { posting(log).antes[0].playerId = 'p3'; }],
    ['more than the ante', (log) => { posting(log).antes[0].amount = 51; }],
    ['less than the ante, not all in', (log) => { posting(log).antes[0].amount = 49; }],
    ['an extra key', (log) => { posting(log).antes[0].note = 'x'; }],
    ['a hole for the row', (log) => { delete posting(log).antes[0]; }],
    ['rows not a list', (log) => { posting(log).antes = { amount: 50 }; }],
    ['all in while chips are left', (log) => { posting(log).antes[0].allIn = true; }],
    // The posting's blinds are the seats the button names, with the bets the view holds:
    // swapped blinds that agree with a moved ante row would net the walk at +75.
    ['the blinds swapped, the ante moved with them', (log) => {
      const event = posting(log);
      event.posts.reverse();
      event.antes[0].playerId = event.posts[1].playerId;
    }],
    ['a blind that is not its seat\'s bet', (log) => { posting(log).posts[0].amount = 30; }],
    ['the blind seats swapped, the amounts kept, the ante moved with them', (log) => {
      const event = posting(log);
      [event.posts[0].playerId, event.posts[1].playerId] = [event.posts[1].playerId, event.posts[0].playerId];
      event.antes[0].playerId = event.posts[1].playerId;
    }],
  ]) {
    const log = structuredClone(opened.events);
    damage(log);
    assert.equal(captureHandPrior(null, { view, log, viewer: 'user' }), null, label);
  }
  // A short big blind's all-in ante is bound to the chips its view holds outside the
  // bets: 29 for the 30 it paid would net the walk at +26. A blind that took the whole
  // stack posts no row.
  const shortOf = (stack) => {
    const game = createGame({ aiCount: 3, button: 1, ante: ANTE });
    game.seats.forEach((seat, i) => { seat.stack = [stack, 5000, 5000, 5000][i]; });
    return startHand(game);
  };
  const short = shortOf(80);
  const shortView = viewFor(short.state, 'user');
  for (const [label, damage] of [
    ['one chip short', (log) => { posting(log).antes[0].amount = 29; }],
    ['one chip over', (log) => { posting(log).antes[0].amount = 31; }],
    ['not all in', (log) => { posting(log).antes[0].allIn = false; }],
  ]) {
    const log = structuredClone(short.events);
    damage(log);
    assert.equal(captureHandPrior(null, { view: shortView, log, viewer: 'user' }), null, label);
  }
  // No row means the blind took the whole stack: the view's stack must be empty too, even
  // when the posting marks the blind all in and the view holds no dead chips.
  const noAnte = structuredClone(opened.events);
  posting(noAnte).antes = [];
  posting(noAnte).posts[1].allIn = true;
  const noDead = structuredClone(view);
  noDead.pots[0].amount -= 50;
  assert.equal(captureHandPrior(null, { view: noDead, log: noAnte, viewer: 'user' }), null);
  // A seat that is out posts nothing: with p3 out, the button p2 is followed by the user
  // (small blind) and p1 (big blind and ante).
  for (const viewer of ['user', 'p1']) {
    const game = createGame({ aiCount: 3, button: 1, ante: ANTE });
    Object.assign(game.seats[3], { stack: 0, out: true });
    const withOut = startHand(game);
    assert.equal(captureHandPrior(null, { view: viewFor(withOut.state, viewer), log: [...withOut.events], viewer })?.handStartStack, 5000, viewer);
  }
  // Heads-up the button posts the small blind: each seat's card starts from its own stack,
  // at a table of two and at a table of three with one seat out.
  for (const viewer of ['user', 'p1']) {
    const headsUp = startHand(createGame({ aiCount: 1, ante: ANTE }));
    assert.equal(captureHandPrior(null, { view: viewFor(headsUp.state, viewer), log: [...headsUp.events], viewer })?.handStartStack, 5000, viewer);
    const game = createGame({ aiCount: 2, ante: ANTE });
    Object.assign(game.seats[2], { stack: 0, out: true });
    const lastTwo = startHand(game);
    assert.equal(captureHandPrior(null, { view: viewFor(lastTwo.state, viewer), log: [...lastTwo.events], viewer })?.handStartStack, 5000, viewer);
    // A view that names no button cannot say who posted.
    const noButton = structuredClone(viewFor(headsUp.state, viewer));
    for (const seat of noButton.seats) seat.isButton = false;
    assert.equal(captureHandPrior(null, { view: noButton, log: [...headsUp.events], viewer }), null, viewer);
  }
  // The ante that took the rest of the stack is all in: the view's empty stack says so.
  const emptiedByAnte = shortOf(100);
  const flagLog = structuredClone(emptiedByAnte.events);
  posting(flagLog).antes[0].allIn = false;
  assert.equal(captureHandPrior(null, { view: viewFor(emptiedByAnte.state, 'user'), log: flagLog, viewer: 'user' }), null);
  const movedPot = structuredClone(shortView);
  movedPot.pots[0].amount -= 1;
  assert.equal(captureHandPrior(null, { view: movedPot, log: [...short.events], viewer: 'user' }), null);
  const emptied = shortOf(50);
  const emptiedLog = structuredClone(emptied.events);
  posting(emptiedLog).antes = [{ playerId: 'user', amount: 1, allIn: true }];
  const emptiedView = structuredClone(viewFor(emptied.state, 'user'));
  emptiedView.pots[0].amount += 1;
  assert.equal(captureHandPrior(null, { view: emptiedView, log: emptiedLog, viewer: 'user' }), null);
  // Another seat's ante is not this viewer's.
  const other = startHand(createGame({ aiCount: 3, button: 0, ante: ANTE }));
  assert.equal(captureHandPrior(null, { view: viewFor(other.state, 'user'), log: [...other.events], viewer: 'user' }).handStartStack, 5000);
  const plain = startHand(createGame({ aiCount: 3, button: 1 }));
  const plainView = viewFor(plain.state, 'user');
  assert.equal(Object.hasOwn(plainView, 'ante'), false);
  assert.equal(captureHandPrior(null, { view: plainView, log: [...plain.events], viewer: 'user' }).handStartStack, 5000);
  for (const antes of [[{ playerId: 'user', amount: 50, allIn: false }], { amount: 50 }, null, []]) {
    const plainLog = structuredClone(plain.events);
    posting(plainLog).antes = antes;
    assert.equal(captureHandPrior(null, { view: plainView, log: plainLog, viewer: 'user' }), null, JSON.stringify(antes));
  }
});

test('R10: the live decision aid and the facts give no single price when an earlier all-in leaves two pots', () => {
  // Three seats, the user on the button. The big blind is all in preflop - through its
  // ante, or (the old case) through its blind alone - and the small blind bets the flop.
  for (const [ante, bbStack] of [[ANTE, 100], [null, 50]]) {
    const game = createGame({ aiCount: 2, button: 2, ...(ante ? { ante } : {}) });
    game.seats.forEach((seat, i) => { seat.stack = [5000, 5000, bbStack][i]; });
    let state = startHand(game).state;
    state = play(state, [['user', 'call'], ['p1', 'call']]);
    assert.equal(state.hand.street, 'flop');
    state = play(state, [['p1', 'raise', 50]]);
    assert.equal(legalFor(state).toAct, 'user');
    // The LLM player's text aid: v3 names the split, v2 keeps its old single price.
    const summary = turnSummary(state, 'user');
    assert.equal(summary.includes('팟이 나뉨(필요 승률 생략)'), Boolean(ante), summary);
    assert.equal(/필요 승률 \d+%/.test(summary), !ante, summary);
    const aid = decisionAid(viewFor(state, 'user'), 'user');
    const need = aid.items.find((item) => item.key === 'need');
    assert.equal(need.value, '팟이 나뉨(팟별 판단)', JSON.stringify(ante));
    assert.equal(aid.items.some((item) => item.key === 'odds'), false);
    const snap = play(state, [['user', 'call']]).hand?.decisions?.at(-1) ?? null;
    const facts = chipFacts(snap ?? play(state, [['user', 'call']]).lastHand.decisions.at(-1));
    assert.equal(facts.multiPot, true);
    assert.equal(facts.requiredEquity, null);
  }
});

test('S1: every chart grader refuses ante and multi-place payout decisions and keeps the rest', () => {
  assert.equal(tournamentScopeReason({ anteChips: 0 }), 'ANTE_UNSUPPORTED');
  assert.equal(tournamentScopeReason({ paidPlaces: 3 }), 'PAYOUTS_UNSUPPORTED');
  assert.equal(tournamentScopeReason({ paidPlaces: 1 }), null);
  assert.equal(tournamentScopeReason({}), null);
  for (const code of ['ANTE_UNSUPPORTED', 'PAYOUTS_UNSUPPORTED']) assert.notEqual(formatReferenceReason(code, code), code);

  // v3, from a real cash decision (supported) with each marker added.
  const v3 = loadReferenceDataset(V3_REFERENCE_SOURCE);
  const cash = createGame({ aiCount: 5, mode: 'cash-training', startStackBb: 100, handLimit: 10, levelEvery: null });
  cash.button = 5;
  let opened = startHand(cash).state;
  // The user is on the button: the seats before fold to it.
  while (legalFor(opened).toAct !== 'user') opened = applyAction(opened, legalFor(opened).toAct, 'fold').state;
  const open = applyAction(opened, 'user', 'raise', 125).state.hand.decisions.at(-1);
  const graded = evaluatePreflopReferenceV3(open, v3, { gameEpoch: 'a'.repeat(64) });
  assert.equal(graded.status, 'supported');
  // An ante hand of a multi-place game is named by its ante.
  for (const [marker, code] of [[{ anteChips: 50 }, 'ANTE_UNSUPPORTED'], [{ anteChips: 0 }, 'ANTE_UNSUPPORTED'], [{ paidPlaces: 3 }, 'PAYOUTS_UNSUPPORTED'],
    [{ anteChips: 0, paidPlaces: 2 }, 'ANTE_UNSUPPORTED']]) {
    const out = evaluatePreflopReferenceV3({ ...open, ...marker }, v3, { gameEpoch: 'a'.repeat(64) });
    assert.deepEqual([out.status, out.code, out.grade, out.coverage], ['unsupported', code, null, null], code);
    const hint = buildPreActionHint({ ...open, ...marker }, v3, { gameEpoch: 'a'.repeat(64), stateVersion: 3 });
    assert.deepEqual([hint.status, hint.code], ['unsupported', code]);
  }
  assert.equal(buildPreActionHint(open, v3, { gameEpoch: 'a'.repeat(64), stateVersion: 3 }).status, 'supported');

  // v2: the resolver itself refuses (a hint calls it directly).
  const v2 = loadReferenceDataset(V2_REFERENCE_SOURCE);
  const corpus = JSON.parse(fs.readFileSync(new URL('./fixtures/reference-coverage/decisions.json', import.meta.url), 'utf8'));
  const supported = corpus.find((snapshot) => evaluatePreflopReference(snapshot, v2).status === 'supported');
  assert.ok(supported);
  // Two and nine paid places are both ends of a multi-place structure.
  for (const [marker, code] of [[{ anteChips: 50 }, 'ANTE_UNSUPPORTED'], [{ anteChips: 0 }, 'ANTE_UNSUPPORTED'], [{ paidPlaces: 3 }, 'PAYOUTS_UNSUPPORTED'],
    [{ paidPlaces: 2 }, 'PAYOUTS_UNSUPPORTED'], [{ paidPlaces: 9 }, 'PAYOUTS_UNSUPPORTED'], [{ anteChips: 0, paidPlaces: 2 }, 'ANTE_UNSUPPORTED']]) {
    const snapshot = { ...structuredClone(supported), ...marker };
    assert.equal(resolvePreflopReference(snapshot, v2).code, code);
    const out = evaluatePreflopReference(snapshot, v2);
    assert.deepEqual([out.status, out.code, out.grade], ['unsupported', code, null]);
    // S3: the v2 pre-action hint goes through the same resolver, and the hint contract
    // knows the code.
    const hint = buildPreActionHint(snapshot, v2, { gameEpoch: 'a'.repeat(64), stateVersion: 7 });
    assert.deepEqual([hint.status, hint.code], ['unsupported', code]);
    assert.deepEqual(projectHint(hint), hint);
    // A reference resolved for the decision without the marker never grades it with one.
    const reference = resolvePreflopReference(structuredClone(supported), v2);
    comparePreflopChoice(structuredClone(supported), reference);
    assert.throws(() => comparePreflopChoice(snapshot, reference), { code: 'REFERENCE_CONTEXT_MISMATCH' });
  }

  // v1: the legacy grader.
  const seats = ['user', 'p1', 'p2', 'p3', 'p4', 'p5'].map((playerId) => ({ playerId, out: false, folded: false, allIn: false, stack: 10000, bet: 0, contribution: 0 }));
  const snap = { schemaVersion: 1, decisionId: 'd-1-preflop-0', street: 'preflop', position: 'BTN', holeCards: ['Ah', 'Ad'], blinds: [50, 100],
    effectiveStack: 10000, publicSeats: seats, priorActions: [], chosenAction: { action: 'raise', amount: 250 }, forced: false };
  const strategy = { status: 'supported', actions: [{ action: 'raise', sizeBb: 2.5, frequency: 1, evBb: null }], source: { id: 'local-preflop-baseline', version: '1.0.0' } };
  assert.equal(evaluateDecision(snap, strategy, { gameEpoch: 'e' }).grade, 'preferred');
  for (const [marker, code] of [[{ anteChips: 0 }, 'ANTE_UNSUPPORTED'], [{ paidPlaces: 2 }, 'PAYOUTS_UNSUPPORTED']]) {
    const out = evaluateDecision({ ...snap, ...marker }, strategy, { gameEpoch: 'e' });
    assert.deepEqual([out.status, out.code, out.grade], ['unsupported', code, null]);
  }
});

test('R16: an ante record whose totals still balance is read only if its uncalled return and each action\'s pot are the engine\'s', () => {
  // Heads-up from 125 chips with a 50% ante: hand 3 starts at 225/25 and ends without an
  // action; its ante 25, return 25 and pot 75 are the engine's.
  let state = createGame({ aiCount: 1, button: 0, startStack: 125, ante: { format: 'bb', bbPercent: 50 } });
  state = play(startHand(state).state, [['p1', 'fold']]);
  state = play(startHand(state).state, [['user', 'raise', 100], ['p1', 'fold']]);
  state = passive(startHand(state).state);
  const third = state.lastHand;
  assert.deepEqual([third.antes[0]?.amount, Object.values(third.uncalledReturns).filter(Boolean)], [25, [25]]);
  validatePrivateRecord(third, 'third');
  assert.deepEqual(validateCanonicalHand(normalizeHand(third)), { exportStatus: 'ok' });
  // An ante and a return of 50 each still balance, but 25 chips were matched.
  const inflated = structuredClone(third);
  inflated.antes[0].amount = 50;
  for (const playerId of Object.keys(inflated.uncalledReturns)) if (inflated.uncalledReturns[playerId]) inflated.uncalledReturns[playerId] = 50;
  assert.throws(() => rulesOfRecord(inflated), { code: 'REPLAY_RECORD_INVALID' });
  assert.equal(buildReplaySteps(replayRecord(third, { reveal: 'all' })).ok, true);
  const inflatedHand = normalizeHand(third);
  inflatedHand.antes[0] = { ...inflated.antes[0] };
  for (const playerId of Object.keys(inflatedHand.uncalledReturns)) if (inflatedHand.uncalledReturns[playerId]) inflatedHand.uncalledReturns[playerId] = 50;
  assert.equal(validateCanonicalHand(inflatedHand).exportStatus, 'unsupported');
  // A four-seat walk whose ante is lowered to 49 with the pot and the winner's share: the
  // actions still name the pot of 125 before them.
  const walked = walk([5000, 5000, 5000, 5000]);
  const lowered = structuredClone(walked);
  lowered.antes[0].amount = 49;
  lowered.pots[0].amount -= 1;
  lowered.pots[0].winners[0].share -= 1;
  lowered.endStacks[lowered.pots[0].winners[0].playerId] -= 1;
  lowered.endStacks[lowered.antes[0].playerId] += 1;
  assert.equal(walked.actions[0].potTotal, 125);
  assert.throws(() => rulesOfRecord(lowered), { code: 'REPLAY_RECORD_INVALID' });

  // Controls: the engine's own returns after a raise and after a call are read by all
  // three readers, and a zero row on another seat returns nothing.
  const raised = play(startHand(createGame({ aiCount: 1, button: 0, startStack: 5000, ante: ANTE })).state, [['p1', 'raise', 100], ['user', 'fold']]).lastHand;
  const called = play(startHand(createGame({ aiCount: 1, button: 0, startStack: 5000, ante: ANTE })).state,
    [['p1', 'call'], ['user', 'raise', 150], ['p1', 'fold']]).lastHand;
  const zeroRow = structuredClone(walked);
  const quiet = Object.keys(zeroRow.startStacks).find((playerId) => !zeroRow.uncalledReturns[playerId]);
  zeroRow.uncalledReturns[quiet] = 0;
  for (const [label, record, returned] of [['raise', raised, 50], ['call', called, 100], ['zero row', zeroRow, 25]]) {
    assert.deepEqual(Object.values(record.uncalledReturns).filter(Boolean), [returned], label);
    assert.equal(rulesOfRecord(record).rulesVersion, 3, label);
    assert.deepEqual(validateCanonicalHand(normalizeHand(record)), { exportStatus: 'ok' }, label);
    assert.equal(buildReplaySteps(replayRecord(record, { reveal: 'all' })).ok, true, label);
  }
});

test('R17: an ante hand\'s chips are reconciled seat by seat, live and recorded', () => {
  const headsUp = (extra = {}) => createGame({ aiCount: 1, button: 0, startStack: 125, ante: { format: 'bb', bbPercent: 50 }, ...extra });
  // Live: a configured ante and row that agree with each other, but not with the chips
  // the big blind actually lost, are refused.
  const live = startHand(headsUp()).state;
  legalFor(live);
  validatePrivateEngineState(live);
  for (const [label, damage] of [
    ['an ante raised with its percentage', (state) => { state.config.ante.bbPercent = 52; state.hand.antes[0].amount = 26; }],
    ['a chip moved between stacks', (state) => { state.seats[0].stack += 1; state.seats[1].stack -= 1; }],
    // A chip short as well as a chip over: a 48% ante of 24 with the stack left as it was.
    ['an ante lowered with its percentage', (state) => { state.config.ante.bbPercent = 48; state.hand.antes[0].amount = 24; }],
  ]) {
    const damaged = structuredClone(live);
    damage(damaged);
    assert.throws(() => legalFor(damaged), { code: 'STATE_INVALID' }, label);
    assert.throws(() => validatePrivateEngineState(damaged), label);
  }
  // A seat dealt in with no chips: a one-chip small blind turned into a zero-chip one, its
  // post, bet and contribution with it, still listed all in. Every other check holds.
  const three = createGame({ aiCount: 2, button: 0, ante: ANTE });
  three.seats.find((seat) => seat.playerId === 'p2').stack = 1;
  const shortBlind = startHand(three).state;
  legalFor(shortBlind);
  assert.deepEqual(shortBlind.hand.posts[0], { playerId: 'p2', amount: 1, allIn: true });
  const zeroBlind = structuredClone(shortBlind);
  zeroBlind.hand.startStacks.p2 = 0;
  zeroBlind.hand.posts[0].amount = 0;
  zeroBlind.hand.bets.p2 = 0;
  zeroBlind.hand.contribs.p2 = 0;
  assert.throws(() => legalFor(zeroBlind), { code: 'STATE_INVALID', message: /starting stacks are not the chips/ });
  assert.throws(() => validatePrivateEngineState(zeroBlind));
  // The button (no blind) brought a chip count: half a chip or past 2^53, with its stack
  // moved to match, is not one.
  for (const startStack of [5000.5, 2 ** 53]) {
    const changed = structuredClone(shortBlind);
    assert.equal(changed.button, changed.seats.findIndex((seat) => seat.playerId === 'p1'));
    changed.hand.startStacks.p1 = startStack;
    changed.seats.find((seat) => seat.playerId === 'p1').stack = startStack;
    assert.throws(() => legalFor(changed), { code: 'STATE_INVALID', message: /starting stacks are not the chips/ }, String(startStack));
    assert.throws(() => validatePrivateEngineState(changed), String(startStack));
  }
  // A new tournament ranks its busts by the stacks its seats started the hand with: a dealt
  // seat left out of them is refused in a v3 hand and in a v2 one (no ante) alike, and a
  // v3 hand needs positive ones even in a state that keeps no placements.
  for (const ante of [ANTE, null]) {
    const opened = start4([100, 100, 100, 100], { ante }).state;
    legalFor(opened);
    assert.ok(Array.isArray(opened.placements));
    const missing = structuredClone(opened);
    delete missing.hand.startStacks.user;
    assert.throws(() => legalFor(missing), { code: 'STATE_INVALID', message: /starting stacks are not the chips/ }, JSON.stringify(ante));
    const extra = structuredClone(opened);
    extra.hand.startStacks.ghost = 100;
    assert.throws(() => legalFor(extra), { code: 'STATE_INVALID', message: /starting stacks are not the chips/ }, JSON.stringify(ante));
  }
  const unplaced = structuredClone(zeroBlind);
  delete unplaced.placements;
  assert.throws(() => legalFor(unplaced), { code: 'STATE_INVALID', message: /starting stacks are not the chips/ });
  // A hand in play of a game without an ante is version 2: 1 and 4 are not read as it.
  const plainLive = startHand(createGame({ aiCount: 1, button: 0 })).state;
  legalFor(plainLive);
  for (const rulesVersion of [1, 4]) {
    const changed = structuredClone(plainLive);
    changed.hand.rulesVersion = rulesVersion;
    assert.throws(() => legalFor(changed), { code: 'STATE_INVALID', message: /rules do not match/ }, String(rulesVersion));
  }

  // Recorded: the big blind (125 chips, ante 25) calls all-in for 50 more and wins 225.
  const order = ['As', '7d', 'Ah', '2c'];
  const deck = [...order, ...newDeck().filter((card) => !order.includes(card))];
  const won = play(startHand(headsUp(), { deck }).state, [['p1', 'raise', 100], ['user', 'call']]).lastHand;
  assert.deepEqual([won.allIn, won.pots[0].winners, won.endStacks], [['user'], [{ playerId: 'user', share: 225 }], { user: 225, p1: 25 }]);
  const readers = (record) => [
    () => rulesOfRecord(record),
    () => validatePrivateRecord(record, 'won'),
  ];
  for (const read of readers(won)) read();
  assert.equal(anteLedgerHolds(won, won.antes), true);
  assert.deepEqual(validateCanonicalHand(normalizeHand(won)), { exportStatus: 'ok' });
  const damages = [
    // An ante of 26 with both recorded pots and the pot raised by one: every total still
    // balances, but the big blind paid 126 from 125.
    ['an overdrawn big blind', (hand) => {
      hand.antes[0].amount = 26;
      for (const action of hand.actions) if (action.potTotal !== undefined) action.potTotal += 1;
      hand.pots[0].amount = 226;
      hand.pots[0].winners[0].share = 226;
    }],
    ['an overdrawn big blind left off the all-in list', (hand) => {
      hand.antes[0].amount = 26;
      for (const action of hand.actions) if (action.potTotal !== undefined) action.potTotal += 1;
      hand.pots[0].amount = 226;
      hand.pots[0].winners[0].share = 226;
      hand.allIn = [];
    }],
    ['an all-in seat left off the list', (hand) => { hand.allIn = []; }],
    ['a seat with chips listed all-in', (hand) => { hand.allIn = ['user', 'p1']; }],
    ['a seat listed twice', (hand) => { hand.allIn = ['user', 'user']; }],
    ['an unknown seat listed', (hand) => { hand.allIn = ['user', 'ghost']; }],
    ['a pot shared out past its amount', (hand) => { hand.pots[0].winners[0].share = 226; hand.endStacks.user = 226; }],
    ['a pot won by an unknown seat', (hand) => { hand.pots[0].winners[0].playerId = 'ghost'; hand.endStacks.user = 0; }],
    ['a pot shared in half chips', (hand) => { hand.pots[0].winners = [{ playerId: 'user', share: 112.5 }, { playerId: 'user', share: 112.5 }]; }],
    // Each winner once, with a positive share: a reader taking the first row would net 1.
    ['a pot shared twice to one seat', (hand) => { hand.pots[0].winners = [{ playerId: 'user', share: 1 }, { playerId: 'user', share: 224 }]; }],
    ['a winner with no share', (hand) => { hand.pots[0].winners.push({ playerId: 'p1', share: 0 }); }],
    // The stacks recorded before an action are what each seat has left.
    ['a pre-action stack a chip off', (hand) => { hand.actions.at(-1).stacks.user += 1; }],
    ['pre-action stacks that are not a record', (hand) => { hand.actions.at(-1).stacks = null; }],
    ['a pre-action stack written as text', (hand) => { hand.actions.at(-1).stacks.user = String(hand.actions.at(-1).stacks.user); }],
    // Only the first action's pot raised: every later count still holds.
    ['an overstated first action pot', (hand) => { hand.actions[0].potTotal += 1; }],
    ['no all-in list', (hand) => { delete hand.allIn; }],
    ['no action list', (hand) => { delete hand.actions; }],
    ['a hole in the actions', (hand) => { hand.actions[0] = null; }],
    // Balanced but for one payment: a call by a seat that was not dealt in (its chips in
    // no seat's stack, the pot and stacks as if it were never made), and a raise to less
    // than the seat had already bet (a payment of -5).
    ['a call by an unknown seat', (hand) => {
      hand.actions.find((action) => action.action === 'call').playerId = 'ghost';
      hand.allIn = [];
      hand.uncalledReturns = { p1: 50 };
      hand.pots[0].amount = 125;
      hand.pots[0].winners[0].share = 125;
      hand.endStacks = { user: 175, p1: 75 };
    }],
    ['a raise below the seat\'s own bet', (hand) => {
      const raise = hand.actions.find((action) => action.action === 'raise');
      raise.amount = 20;
      const call = hand.actions.find((action) => action.action === 'call');
      if (call.potTotal !== undefined) call.potTotal = 95;
      hand.uncalledReturns = { user: 80 };
      hand.pots[0].amount = 65;
      hand.pots[0].winners[0].share = 65;
      hand.endStacks = { user: 145, p1: 105 };
    }],
    // The same raise, balanced as if it were never made.
    ['a raise below the seat\'s own bet, left out of the totals', (hand) => {
      const raise = hand.actions.find((action) => action.action === 'raise');
      raise.amount = 20;
      const call = hand.actions.find((action) => action.action === 'call');
      if (call.potTotal !== undefined) call.potTotal = 100;
      hand.uncalledReturns = { user: 75 };
      hand.pots[0].amount = 75;
      hand.pots[0].winners[0].share = 75;
      hand.endStacks = { user: 150, p1: 100 };
    }],
    ['a pot without its winners', (hand) => { delete hand.pots[0].winners; }],
    ['a chip moved between end stacks', (hand) => { hand.endStacks.user -= 1; hand.endStacks.p1 += 1; }],
    ['one seat a chip short at the end', (hand) => { hand.endStacks.user -= 1; }],
    ['a raise to a text that reads as a number', (hand) => { hand.actions.find((action) => action.action === 'raise').amount = '0x64'; }],
    ['no folded list', (hand) => { delete hand.folded; }],
    ['a pot open to another seat', (hand) => { hand.pots[0].eligible = ['user']; }],
  ];
  for (const [label, damage] of damages) {
    const record = structuredClone(won);
    damage(record);
    for (const read of readers(record)) assert.throws(read, label);
    assert.throws(() => rulesOfRecord(record), { code: 'REPLAY_RECORD_INVALID' }, label);
    assert.equal(anteLedgerHolds(record, record.antes), false, label);
    // The exporter's canonical hand is built by normalizeHand, which has no holes in its
    // action list (a hole there is refused by main's validator as it always was) and no
    // stacks before each action.
    if (label === 'a hole in the actions' || /pre-action stack/.test(label)) continue;
    // normalizeHand shares the record's pots and stacks: damage a copy's.
    const hand = normalizeHand(structuredClone(won));
    damage(hand);
    assert.equal(validateCanonicalHand(hand).exportStatus, 'unsupported', label);
    const text = buildText({ hands: [hand], warnings: [] }, { exportedAt: 'T' });
    assert.equal(text.text.includes(`#AIH1-${won.handNo}`), false, label);
  }

  // The pots are the engine's layers, the ante in the first: a side pot in a four-seat
  // hand where the short stack (100) is all-in and p2 wins both pots.
  const sideDeck = (() => {
    const holes = { p2: ['As', 'Ah'], user: ['7d', '2c'], p1: ['8d', '3c'], p3: ['9d', '4c'] };
    const learn = start4([100, 5000, 5000, 5000], { deck: newDeck() }).state.hand.holes;
    const base = newDeck();
    const order = base.slice(0, 8).map((card) => {
      const [playerId, cards] = Object.entries(learn).find(([, dealt]) => dealt.includes(card));
      return holes[playerId][cards.indexOf(card)];
    });
    const dry = ['Ks', 'Qd', 'Jc', '6h', '5s', 'Kh', 'Qc', 'Jd', '6s', '5d'];
    return [...order, ...dry, ...base.filter((card) => !order.includes(card) && !dry.includes(card))];
  })();
  let side = play(start4([100, 5000, 5000, 5000], { deck: sideDeck }).state, [['user', 'raise', 100], ['p1', 'fold'], ['p2', 'call'], ['p3', 'call']]);
  side = play(side, [['p2', 'raise', 150], ['p3', 'call']]);
  const sidePots = passive(side).lastHand;
  assert.deepEqual(sidePots.pots.map((pot) => [pot.amount, [...pot.eligible].sort(), pot.winners]), [
    [350, ['p2', 'p3', 'user'], [{ playerId: 'p2', share: 350 }]], [300, ['p2', 'p3'], [{ playerId: 'p2', share: 300 }]]]);
  assert.equal(anteLedgerHolds(sidePots, sidePots.antes), true);
  assert.deepEqual(validateCanonicalHand(normalizeHand(sidePots)), { exportStatus: 'ok' });
  for (const [label, damage] of [
    // The ante moved from the main pot to the side pot: every total and stack still holds.
    ['the ante in the side pot', (hand) => {
      hand.pots[0].amount -= 50; hand.pots[0].winners[0].share -= 50;
      hand.pots[1].amount += 50; hand.pots[1].winners[0].share += 50;
    }],
    // The side pot dropped with the chips its winner took from it.
    ['a pot left out', (hand) => { hand.pots.pop(); hand.endStacks.p2 -= 300; }],
    // A seat out of the side pot paid from it, with the stacks moved to match.
    ['a pot paid to a seat it was not open to', (hand) => {
      hand.pots[1].winners[0].playerId = 'user';
      hand.endStacks.user += 300; hand.endStacks.p2 -= 300;
    }],
    ['a pot open to a seat that folded', (hand) => { hand.pots[1].eligible = ['p1', 'p3']; }],
    ['a pot open to one seat more', (hand) => { hand.pots[1].eligible = ['p2', 'p3', 'user']; }],
    ['a pot without its seats', (hand) => { delete hand.pots[1].eligible; }],
    // A pot is named by its index: swapped indices would pay the main pot as a side pot.
    ['swapped pot indices', (hand) => { hand.pots[0].potIndex = 1; hand.pots[1].potIndex = 0; }],
    ['a pot index written as text', (hand) => { hand.pots[0].potIndex = '0'; }],
    // The fold list is the folds in the actions.
    ['a fold in the actions left off the list', (hand) => { hand.actions.filter((action) => action.action === 'check').at(-1).action = 'fold'; }],
    ['a seat folded twice in the list', (hand) => { hand.folded = ['p1', 'p1']; }],
    ['a fold list naming another seat', (hand) => { hand.folded = ['ghost']; }],
    // A seat that never folded listed as folded, with the pots closed to it to match.
    ['a fold list naming a seat that did not fold', (hand) => {
      hand.folded.push('p3');
      hand.pots[0].eligible = hand.pots[0].eligible.filter((playerId) => playerId !== 'p3');
      hand.pots[1].eligible = ['p2'];
    }],
  ]) {
    const record = structuredClone(sidePots);
    damage(record);
    assert.equal(anteLedgerHolds(record, record.antes), false, label);
    assert.throws(() => rulesOfRecord(record), { code: 'REPLAY_RECORD_INVALID' }, label);
    const hand = normalizeHand(structuredClone(sidePots));
    damage(hand);
    assert.equal(validateCanonicalHand(hand).exportStatus, 'unsupported', label);
  }
  // The browser replay names a pot by its index too.
  const projected = replayRecord(sidePots, { reveal: 'all' });
  assert.equal(buildReplaySteps(projected).ok, true);
  const swapped = structuredClone(projected);
  swapped.pots[0].potIndex = 1;
  swapped.pots[1].potIndex = 0;
  const swappedSteps = buildReplaySteps(swapped);
  assert.deepEqual([swappedSteps.ok, swappedSteps.reason], [false, 'pots']);
  const textIndex = structuredClone(projected);
  textIndex.pots[0].potIndex = '0';
  const textSteps = buildReplaySteps(textIndex);
  assert.deepEqual([textSteps.ok, textSteps.reason], [false, 'pots']);
  // The exporter reads one record of the starting stacks, not two that disagree.
  for (const [label, damage] of [
    ['a seat stack that is not the starting stack', (hand) => { hand.seats.find((seat) => seat.playerId === 'p3').stack -= 25; }],
    ['a seat stack above the starting stack', (hand) => { hand.seats.find((seat) => seat.playerId === 'p3').stack += 25; }],
    // A seat row replaced by a copy of another: the counts and each stack still match.
    ['a seat listed twice', (hand) => {
      const p3 = hand.seats.find((seat) => seat.playerId === 'p3');
      hand.seats[hand.seats.findIndex((seat) => seat.playerId === 'p2')] = { ...p3 };
      hand.startStacks.p2 = 5000;
    }],
    ['a seat row appended twice', (hand) => { hand.seats.push({ ...hand.seats.find((seat) => seat.playerId === 'p3') }); }],
    // The seat dealt in under the gun (no blind, not the button) renamed, with no stack.
    ['a seat row for another seat without a stack', (hand) => { hand.seats[hand.seats.findIndex((seat) => seat.playerId === 'user')] = { playerId: 'ghost' }; }],
    ['a seat row that is not a record', (hand) => { hand.seats[hand.seats.findIndex((seat) => seat.playerId === 'user')] = null; }],
    // A seat that sat out the hand untouched would balance every chip.
    ['a starting stack for a seat not listed', (hand) => { hand.startStacks.ghost = 5; hand.endStacks.ghost = 5; }],
    ['no starting stacks', (hand) => { hand.startStacks = {}; }],
    ['starting stacks that are not a record', (hand) => { hand.startStacks = null; }],
  ]) {
    const hand = normalizeHand(structuredClone(sidePots));
    damage(hand);
    assert.equal(validateCanonicalHand(hand).exportStatus, 'unsupported', label);
  }

  // A seat named by a list reads as its string in the stacks: with equal stacks, the
  // under-the-gun seat renamed ['p3'] matches every count and stack.
  const equalWalk = normalizeHand(structuredClone(walk([5000, 5000, 5000, 5000])));
  assert.deepEqual(validateCanonicalHand(equalWalk), { exportStatus: 'ok' });
  equalWalk.seats.find((seat) => seat.playerId === 'user').playerId = ['p3'];
  assert.equal(validateCanonicalHand(equalWalk).exportStatus, 'unsupported');
  // A seat still in has chips in the pot: an under-the-gun fold taken out of both the
  // actions and the fold list leaves it live with nothing in.
  const silent = walk([5000, 5000, 5000, 5000]);
  assert.equal(anteLedgerHolds(silent, silent.antes), true);
  silent.actions.shift();
  silent.folded = silent.folded.filter((playerId) => playerId !== 'user');
  assert.equal(anteLedgerHolds(silent, silent.antes), false);
  assert.throws(() => rulesOfRecord(silent), { code: 'REPLAY_RECORD_INVALID' });
  // A walk with a 49 ante: every total, pot and stack is rebuilt from it, but the big
  // blind's stack recorded before the fold is still what a 50 ante left.
  const fullAnte = play(startHand(createGame({ aiCount: 1, button: 0, ante: ANTE })).state, [['p1', 'fold']]).lastHand;
  assert.equal(anteLedgerHolds(fullAnte, fullAnte.antes), true);
  const lowered = structuredClone(fullAnte);
  lowered.antes[0].amount = 49;
  lowered.actions[0].potTotal = 124;
  lowered.pots[0].amount = 99;
  lowered.pots[0].winners[0].share = 99;
  assert.equal(anteLedgerHolds(lowered, lowered.antes), false);
  assert.throws(() => rulesOfRecord(lowered), { code: 'REPLAY_RECORD_INVALID' });
  delete lowered.actions[0].stacks;
  assert.equal(anteLedgerHolds(lowered, lowered.antes), true, 'the stacks are the only witness');

  // The return and each action's pot are bound both ways, not only against inflation.
  let state = headsUp();
  state = play(startHand(state).state, [['p1', 'fold']]);
  state = play(startHand(state).state, [['user', 'raise', 100], ['p1', 'fold']]);
  state = passive(startHand(state).state);
  const third = state.lastHand;
  const walked = play(startHand(createGame({ aiCount: 1, button: 0, ante: { format: 'bb', bbPercent: 50 } })).state, [['p1', 'fold']]).lastHand;
  assert.equal(walked.actions[0].potTotal, 100);
  // Every seat's starting stack is a chip count, the folded ones' too.
  const fractional = walk([5000, 5000, 5000, 5000]);
  const folder = fractional.actions[0].playerId;
  fractional.startStacks[folder] = 4999.5;
  fractional.endStacks[folder] = 4999.5;
  assert.throws(() => rulesOfRecord(fractional), { code: 'REPLAY_RECORD_INVALID' });
  for (const [label, base, damage] of [
    ['an understated return', third, (hand) => {
      hand.antes[0].amount = 24;
      for (const playerId of Object.keys(hand.uncalledReturns)) if (hand.uncalledReturns[playerId]) hand.uncalledReturns[playerId] = 24;
    }],
    ['an omitted return paid into the pot', third, (hand) => {
      const [playerId, amount] = Object.entries(hand.uncalledReturns).find(([, chips]) => chips);
      delete hand.uncalledReturns[playerId];
      hand.pots[0].amount += amount;
      hand.pots[0].winners[0].share += amount;
    }],
    ['an understated action pot', walked, (hand) => { if (hand.actions) hand.actions[0].potTotal = 99; }],
    // A chip of the walk's return kept in the pot the big blind wins: the pots and every
    // stack still hold.
    ['an understated return kept in the pot', walked, (hand) => {
      hand.uncalledReturns.user = 24;
      hand.pots[0].amount += 1;
      hand.pots[0].winners[0].share += 1;
    }],
    // The big blind both gets the walk's return and wins its pot: moving the return into
    // the pot leaves every stack as it was.
    ['a walk\'s return paid into the pot', walked, (hand) => {
      delete hand.uncalledReturns.user;
      hand.pots[0].amount += 25;
      hand.pots[0].winners[0].share += 25;
    }],
  ]) {
    const record = structuredClone(base);
    damage(record);
    assert.throws(() => rulesOfRecord(record), { code: 'REPLAY_RECORD_INVALID' }, label);
    if (label !== 'an understated action pot') {
      const hand = normalizeHand(structuredClone(base));
      damage(hand);
      assert.equal(validateCanonicalHand(hand).exportStatus, 'unsupported', label);
    }
  }

  // A seat's bet carries over within a street: a limp, a raise behind it and a re-raise
  // are each paid from what the seat already had in.
  const reraised = play(startHand(createGame({ aiCount: 1, button: 0, ante: { format: 'bb', bbPercent: 50 } })).state,
    [['p1', 'call'], ['user', 'raise', 150], ['p1', 'raise', 400], ['user', 'fold']]).lastHand;
  assert.deepEqual(reraised.uncalledReturns, { p1: 250 });
  assert.equal(rulesOfRecord(reraised).rulesVersion, 3);
  assert.deepEqual(validateCanonicalHand(normalizeHand(reraised)), { exportStatus: 'ok' });
  // The totals are whole chip counts: two seats of 2^53 - 1 cannot add up to a pot.
  const max = Number.MAX_SAFE_INTEGER;
  const huge = (stack) => ({
    startStacks: { a: stack, b: stack }, tableSeats: ['a', 'b'], button: 'a', blinds: [stack, stack],
    posts: [{ playerId: 'a', amount: stack }, { playerId: 'b', amount: stack }], actions: [],
    allIn: ['a', 'b'], folded: [], uncalledReturns: {}, endStacks: { a: stack, b: stack },
    pots: [{ potIndex: 0, amount: 2 * stack, eligible: ['a', 'b'], winners: [{ playerId: 'a', share: stack }, { playerId: 'b', share: stack }] }],
  });
  assert.equal(anteLedgerHolds(huge(100), []), true);
  assert.equal(anteLedgerHolds(huge(max), []), false);
  // The bet each street opens at is the big blind: a hand without one, or with a 0 or
  // fractional one, is not read.
  for (const blinds of [undefined, [100, 0], [100, 99.5]]) assert.equal(anteLedgerHolds({ ...huge(100), blinds }, []), false, String(blinds));
  // A seat dealt in has chips: with a 0-chip small blind and the big blind's live chips
  // returned, no pot is left for the ante, which would vanish.
  assert.equal(anteLedgerHolds({
    startStacks: { user: 200, p1: 0 }, tableSeats: ['user', 'p1'], button: 'p1',
    posts: [{ playerId: 'p1', amount: 0 }, { playerId: 'user', amount: 50 }], actions: [],
    allIn: ['p1'], folded: [], uncalledReturns: { user: 50 }, pots: [], endStacks: { user: 150, p1: 0 },
  }, [{ playerId: 'user', amount: 50 }]), false);

  // The text writer checks a hand with either rules-v3 key, not only one with both.
  for (const key of ['antes', 'rulesVersion']) {
    const hand = normalizeHand(structuredClone(walked));
    delete hand[key];
    const text = buildText({ hands: [hand], warnings: [] }, { exportedAt: 'T' });
    assert.equal(text.text.includes(`#AIH1-${walked.handNo}`), false, key);
    assert.deepEqual(text.warnings.map((row) => row.exportStatus), ['unsupported'], key);
  }
});

test('R18: an ante hand\'s split pots, out seats and markers are read as the engine writes them', () => {
  // Heads-up 100 each, 25/50 with a 25 ante: the small blind completes, the board is a
  // royal flush and the 125 pot is split, the odd chip to the seat after the button.
  const headsUp = () => createGame({ aiCount: 1, button: 0, startStack: 100, ante: { format: 'bb', bbPercent: 50 } });
  const base = newDeck();
  const learned = passive(startHand(headsUp(), { deck: base }).state).lastHand.board;
  const royal = ['As', 'Ks', 'Qs', 'Js', 'Ts'];
  const deck = [...base];
  royal.forEach((card, i) => {
    const from = deck.indexOf(card);
    const to = base.indexOf(learned[i]);
    [deck[from], deck[to]] = [deck[to], deck[from]];
  });
  const split = passive(startHand(headsUp(), { deck }).state).lastHand;
  assert.deepEqual(split.board, royal);
  const button = split.button;
  const other = Object.keys(split.startStacks).find((playerId) => playerId !== button);
  assert.equal(split.pots.length, 1);
  assert.equal(split.pots[0].amount, 125);
  assert.deepEqual(Object.fromEntries(split.pots[0].winners.map((row) => [row.playerId, row.share])), { [button]: 62, [other]: 63 });
  assert.equal(anteLedgerHolds(split, split.antes), true);
  assert.deepEqual(validateCanonicalHand(normalizeHand(structuredClone(split))), { exportStatus: 'ok' });
  const projected = replayRecord(split, { reveal: 'all' });
  assert.equal(buildReplaySteps(projected).ok, true);
  const reshare = (hand, shares) => {
    for (const row of hand.pots[0].winners) {
      hand.endStacks[row.playerId] += shares[row.playerId] - row.share;
      row.share = shares[row.playerId];
    }
  };
  for (const [label, damage] of [
    // Two winners, one pot: the floor to each, the odd chip to the seat after the button.
    ['an uneven split', (hand) => reshare(hand, { [button]: 100, [other]: 25 })],
    ['the odd chip to the button', (hand) => reshare(hand, { [button]: 63, [other]: 62 })],
    ['a split in half chips', (hand) => reshare(hand, { [button]: 62.5, [other]: 62.5 })],
    ['a pot with no winner', (hand) => { for (const row of hand.pots[0].winners) hand.endStacks[row.playerId] -= row.share; hand.pots[0].winners = []; }],
  ]) {
    const record = structuredClone(split);
    damage(record);
    assert.equal(anteLedgerHolds(record, record.antes), false, label);
    assert.throws(() => rulesOfRecord(record), { code: 'REPLAY_RECORD_INVALID' }, label);
    const hand = normalizeHand(structuredClone(split));
    damage(hand);
    assert.equal(validateCanonicalHand(hand).exportStatus, 'unsupported', label);
    // The replay projection is read with the same rule (its positions give the order).
    const view = structuredClone(projected);
    damage(view);
    assert.equal(anteLedgerHolds(view, view.antes), false, label);
  }
  // The odd chip follows the table, not the list order: the same split listed the other way.
  const listedBack = structuredClone(split);
  listedBack.pots[0].winners.reverse();
  assert.equal(anteLedgerHolds(listedBack, listedBack.antes), true);
  // The order is read from the positions the engine labels (a record, a projection) or from
  // the table and button (the canonical hand); a hand that names neither is not read.
  for (const [label, damage] of [
    ['no positions and no table', (hand) => { delete hand.positions; delete hand.tableSeats; }],
    ['positions that are not a record', (hand) => { hand.positions = null; }],
    ['a position label that is not the engine\'s', (hand) => { hand.positions[button] = 'SB'; }],
  ]) {
    const record = structuredClone(split);
    damage(record);
    assert.equal(anteLedgerHolds(record, record.antes), false, label);
  }
  for (const [label, damage] of [
    ['a button not at the table', (hand) => { hand.button = 'ghost'; }],
    ['a dealt seat not at the table', (hand) => { hand.tableSeats = hand.tableSeats.filter((playerId) => playerId !== other); }],
  ]) {
    const hand = normalizeHand(structuredClone(split));
    assert.equal(anteLedgerHolds(hand, hand.antes), true, label);
    damage(hand);
    assert.equal(anteLedgerHolds(hand, hand.antes), false, label);
  }
  // The exporter reads its blind seats from the table too: a canonical hand without one is
  // not exported (and nothing throws).
  const tableless = normalizeHand(structuredClone(split));
  delete tableless.tableSeats;
  assert.equal(validateCanonicalHand(tableless).exportStatus, 'unsupported');
  // Three seats: the button folds and the blinds split a 125 pot - the odd chip to the
  // small blind, the first seat after the button.
  const threeDeck = (() => {
    const game = () => createGame({ aiCount: 2, button: 0, startStack: 1000, ante: { format: 'bb', bbPercent: 50 } });
    const learnedDeck = newDeck();
    const opened = startHand(game(), { deck: learnedDeck }).state;
    const folded = applyAction(opened, legalFor(opened).toAct, 'fold').state;
    const seen = passive(folded).lastHand.board;
    const out = [...learnedDeck];
    royal.forEach((card, i) => {
      const from = out.indexOf(card);
      const to = learnedDeck.indexOf(seen[i]);
      [out[from], out[to]] = [out[to], out[from]];
    });
    const dealt = startHand(game(), { deck: out }).state;
    return passive(applyAction(dealt, legalFor(dealt).toAct, 'fold').state).lastHand;
  })();
  assert.deepEqual(threeDeck.board, royal);
  const [sbSeat, bbSeat] = threeDeck.posts.map((post) => post.playerId);
  assert.deepEqual(Object.fromEntries(threeDeck.pots[0].winners.map((row) => [row.playerId, row.share])), { [sbSeat]: 63, [bbSeat]: 62 });
  assert.equal(anteLedgerHolds(threeDeck, threeDeck.antes), true);
  const threeView = replayRecord(threeDeck, { reveal: 'all' });
  assert.equal(anteLedgerHolds(threeView, threeView.antes), true);
  const threeHand = normalizeHand(structuredClone(threeDeck));
  assert.deepEqual(validateCanonicalHand(threeHand), { exportStatus: 'ok' });
  for (const hand of [structuredClone(threeDeck), structuredClone(threeView), threeHand]) {
    reshare(hand, { [sbSeat]: 62, [bbSeat]: 63 });
    assert.equal(anteLedgerHolds(hand, hand.antes), false);
  }
  // Five and six seats name the last seat CO: their records and projections still read.
  for (const aiCount of [4, 5]) {
    const record = passive(startHand(createGame({ aiCount, ante: ANTE })).state).lastHand;
    assert.equal(Object.values(record.positions).includes('CO'), true);
    assert.equal(anteLedgerHolds(record, record.antes), true, String(aiCount));
    const view = replayRecord(record, { reveal: 'all' });
    assert.equal(anteLedgerHolds(view, view.antes), true, String(aiCount));
  }

  // A seat out of the tournament (bust before this hand) ends with nothing: a heads-up walk
  // with p2 out, and 50 chips written to p2's end stack.
  const three = createGame({ aiCount: 2, button: 0, ante: ANTE });
  const out = three.seats.find((seat) => seat.playerId === 'p2');
  out.stack = 0;
  out.out = true;
  let walkState = startHand(three).state;
  walkState = applyAction(walkState, legalFor(walkState).toAct, 'fold').state;
  const walked = walkState.lastHand;
  assert.equal(walked.endStacks.p2, 0);
  assert.equal(Object.hasOwn(walked.startStacks, 'p2'), false);
  assert.equal(anteLedgerHolds(walked, walked.antes), true);
  const minted = structuredClone(walked);
  minted.endStacks.p2 = 50;
  assert.equal(anteLedgerHolds(minted, minted.antes), false);
  assert.throws(() => rulesOfRecord(minted), { code: 'REPLAY_RECORD_INVALID' });
  const mintedHand = normalizeHand(structuredClone(walked));
  mintedHand.endStacks.p2 = 50;
  assert.equal(validateCanonicalHand(mintedHand).exportStatus, 'unsupported');
  const walkView = replayRecord(walked, { reveal: 'all' });
  assert.equal(buildReplaySteps(walkView).ok, true);
  const mintedView = structuredClone(walkView);
  mintedView.endStacks.p2 = 50;
  assert.deepEqual([buildReplaySteps(mintedView).ok, buildReplaySteps(mintedView).reason], [false, 'end-stacks']);

  // The browser reader on its own: a heads-up projection whose small blind brought no chips
  // (post 0, the big blind's live 50 returned, a tie sharing the 50 ante) is not a hand.
  const short = createGame({ aiCount: 1, button: 0, ante: ANTE });
  short.seats.forEach((seat) => { seat.stack = 100; });
  const shortOpen = startHand(short, { deck }).state;
  const small = shortOpen.hand.posts[0].playerId;
  short.seats.find((seat) => seat.playerId === small).stack = 1;
  const oneChip = passive(startHand(short, { deck }).state).lastHand;
  const oneView = replayRecord(oneChip, { reveal: 'all' });
  assert.equal(buildReplaySteps(oneView).ok, true);
  const big = oneChip.posts[1].playerId;
  const zeroView = structuredClone(oneView);
  zeroView.startStacks[small] = 0;
  zeroView.posts[0].amount = 0;
  zeroView.uncalledReturns = { [big]: 50 };
  zeroView.pots = [{ potIndex: 0, amount: 50, eligible: [small, big].filter((id) => oneView.pots[0].eligible.includes(id)),
    winners: oneView.pots[0].winners.map((row) => ({ playerId: row.playerId, share: 50 / oneView.pots[0].winners.length })) }];
  zeroView.endStacks = { [small]: 0, [big]: 50 };
  for (const row of zeroView.pots[0].winners) zeroView.endStacks[row.playerId] += row.share;
  assert.deepEqual([buildReplaySteps(zeroView).ok, buildReplaySteps(zeroView).reason], [false, 'start-stacks']);

  // The last finished hand a state shows is one of this game's: a 100% ante walk shown in
  // a 50% ante game, a v2 hand in an ante game and an ante hand in a game without one.
  const fiftyGame = () => createGame({ aiCount: 1, button: 0, ante: { format: 'bb', bbPercent: 50 } });
  const fifty = applyAction(startHand(fiftyGame()).state, 'p1', 'fold').state;
  validatePrivateEngineState(fifty);
  viewFor(fifty, 'user');
  const full = applyAction(startHand(createGame({ aiCount: 1, button: 0, ante: ANTE })).state, 'p1', 'fold').state;
  const plain = applyAction(startHand(createGame({ aiCount: 1, button: 0 })).state, 'p1', 'fold').state;
  for (const [label, state] of [
    ['a full ante walk in a half ante game', { ...structuredClone(fifty), lastHand: structuredClone(full.lastHand) }],
    ['a v2 hand in an ante game', { ...structuredClone(fifty), lastHand: structuredClone(plain.lastHand) }],
    ['an ante hand in a game without one', { ...structuredClone(plain), lastHand: structuredClone(fifty.lastHand) }],
  ]) {
    assert.throws(() => viewFor(state, 'user'), { code: 'STATE_INVALID' }, label);
    assert.throws(() => validatePrivateEngineState(state), { code: 'PRIVATE_LITERAL_INVALID' }, label);
  }
  // A game whose ante share is not one the rules allow shows no last hand (not a crash).
  const oddShare = structuredClone(fifty);
  oddShare.config.ante.bbPercent = 50.5;
  assert.throws(() => viewFor(oddShare, 'user'), { code: 'STATE_INVALID' });
  // A short big blind's all-in ante is what its blind left, as the game's share caps it.
  const shortBig = createGame({ aiCount: 1, button: 0, ante: { format: 'bb', bbPercent: 50 } });
  shortBig.seats.find((seat) => seat.playerId === 'user').stack = 60;
  const shortWalk = applyAction(startHand(shortBig).state, 'p1', 'fold').state;
  assert.deepEqual(shortWalk.lastHand.antes, [{ playerId: 'user', amount: 10, allIn: true }]);
  validatePrivateEngineState(shortWalk);
  viewFor(shortWalk, 'user');

  // A raise is to an amount counted from what the seat already has in on that street (bets
  // start again each street): on the flop the big blind bets, the small blind raises and
  // the big blind re-raises, then the small blind folds.
  const flopWar = play(startHand(createGame({ aiCount: 1, button: 0, ante: { format: 'bb', bbPercent: 50 } })).state,
    [['p1', 'call'], ['user', 'check'], ['user', 'raise', 100], ['p1', 'raise', 300], ['user', 'raise', 900], ['p1', 'fold']]).lastHand;
  assert.deepEqual(flopWar.actions.filter((action) => action.street === 'flop').map((action) => [action.action, action.amount ?? null]),
    [['raise', 100], ['raise', 300], ['raise', 900], ['fold', 0]]);
  assert.equal(anteLedgerHolds(flopWar, flopWar.antes), true);
  assert.equal(rulesOfRecord(flopWar).rulesVersion, 3);
  // No payment is of nothing: a call of 0 chips, its pot and stacks as they were.
  const zeroCall = structuredClone(flopWar);
  const at = zeroCall.actions.findIndex((action) => action.street === 'flop');
  zeroCall.actions.splice(at, 0, { ...structuredClone(zeroCall.actions[at]), action: 'call', amount: 0 });
  assert.equal(anteLedgerHolds(zeroCall, zeroCall.antes), false);
  // A full ante is the share of the big blind for some percentage, 10..100, rounded half up.
  assert.equal(fullAnteAttainable(50, 5), true);
  assert.equal(fullAnteAttainable(50, 50), true);
  assert.equal(fullAnteAttainable(50, 4), false);
  assert.equal(fullAnteAttainable(50, 51), false);
  assert.equal(fullAnteAttainable(1, 1), true);
  assert.equal(fullAnteAttainable(0, 1), false);
  // A hand in play is read as v3 only with a whole starting stack behind its big blind.
  const inPlay = startHand(createGame({ aiCount: 1, button: 0, ante: ANTE })).state.hand;
  assert.equal(rulesOfRecord(inPlay, { live: true }).rulesVersion, 3);
  const textStack = structuredClone(inPlay);
  textStack.startStacks[inPlay.posts[1].playerId] = String(inPlay.startStacks[inPlay.posts[1].playerId]);
  assert.throws(() => rulesOfRecord(textStack, { live: true }), { code: 'REPLAY_RECORD_INVALID' });

  // The hint observation reads the two markers with their shapes.
  const decision = passive(start4([5000, 5000, 5000, 5000]).state).lastHand.decisions[0];
  projectDecisionObservation(decision);
  projectDecisionObservation({ ...decision, anteChips: 0, paidPlaces: 2 });
  for (const marker of [{ anteChips: 0.5 }, { anteChips: -1 }, { paidPlaces: 2.5 }, { paidPlaces: 1 }, { paidPlaces: 10 }]) {
    assert.throws(() => projectDecisionObservation({ ...decision, ...marker }), { code: 'HINT_SNAPSHOT_INVALID' }, JSON.stringify(marker));
  }
});

test('R19: an ante hand\'s seats, odd chips and winners are read one way by every reader, and an archived hand is the game\'s', () => {
  // A heads-up royal board after the button folds three-handed: the blinds split 125, the
  // small blind (first after the button) takes the odd chip.
  const royal = ['As', 'Ks', 'Qs', 'Js', 'Ts'];
  const game = () => createGame({ aiCount: 2, button: 0, startStack: 1000, ante: { format: 'bb', bbPercent: 50 } });
  const learnedDeck = newDeck();
  const opened = startHand(game(), { deck: learnedDeck }).state;
  const seen = passive(applyAction(opened, legalFor(opened).toAct, 'fold').state).lastHand.board;
  const deck = [...learnedDeck];
  royal.forEach((card, i) => {
    const from = deck.indexOf(card);
    const to = learnedDeck.indexOf(seen[i]);
    [deck[from], deck[to]] = [deck[to], deck[from]];
  });
  const dealt = startHand(game(), { deck }).state;
  const split = passive(applyAction(dealt, legalFor(dealt).toAct, 'fold').state).lastHand;
  const [sbSeat, bbSeat] = split.posts.map((post) => post.playerId);
  const buttonSeat = split.button;
  const reshare = (hand, shares) => {
    for (const row of hand.pots[0].winners) {
      hand.endStacks[row.playerId] += shares[row.playerId] - row.share;
      row.share = shares[row.playerId];
    }
  };
  const reversed = { [sbSeat]: 62, [bbSeat]: 63 };

  // The browser replay needs every dealt seat's engine position, the button's first: with
  // the folded button's label gone it no longer skips the odd chips.
  const view = replayRecord(split, { reveal: 'all' });
  assert.equal(buildReplaySteps(view).ok, true);
  for (const [label, damage] of [
    ['the button\'s position removed', (hand) => { delete hand.positions[buttonSeat]; }],
    ['the button moved to another seat', (hand) => { hand.button = sbSeat; }],
    ['two seats with one label', (hand) => { hand.positions[buttonSeat] = 'SB'; }],
  ]) {
    const unordered = structuredClone(view);
    damage(unordered);
    assert.deepEqual([buildReplaySteps(unordered).ok, buildReplaySteps(unordered).reason], [false, 'seat-order'], label);
    assert.equal(anteLedgerHolds(unordered, unordered.antes), false, label);
    reshare(unordered, reversed);
    assert.equal(buildReplaySteps(unordered).ok, false, label);
    assert.equal(anteLedgerHolds(unordered, unordered.antes), false, label);
  }

  // Four seats: a seat past the blinds without its label is no engine position map either.
  const fourView = replayRecord(passive(startHand(createGame({ aiCount: 3, button: 0, ante: ANTE })).state).lastHand, { reveal: 'all' });
  assert.equal(buildReplaySteps(fourView).ok, true);
  const unlabelled = structuredClone(fourView);
  delete unlabelled.positions[Object.keys(unlabelled.positions).find((playerId) => unlabelled.positions[playerId] === 'UTG')];
  assert.deepEqual([buildReplaySteps(unlabelled).ok, buildReplaySteps(unlabelled).reason], [false, 'seat-order']);

  // A record and the canonical hand read the order from the table and the button; a record's
  // positions are bound to that order, and positions added to a canonical hand do too.
  for (const [label, damage] of [
    ['the blind labels swapped with their shares', (hand) => {
      hand.positions = { ...hand.positions, [sbSeat]: 'BB', [bbSeat]: 'SB' };
      reshare(hand, reversed);
    }],
    ['a table seat listed twice', (hand) => { hand.tableSeats = [...hand.tableSeats, hand.tableSeats[0]]; }],
  ]) {
    const record = structuredClone(split);
    damage(record);
    assert.equal(anteLedgerHolds(record, record.antes), false, label);
  }
  const canonical = normalizeHand(structuredClone(split));
  assert.equal(Object.hasOwn(canonical, 'positions'), false);
  const labelled = structuredClone(canonical);
  labelled.positions = structuredClone(split.positions);
  assert.equal(anteLedgerHolds(labelled, labelled.antes), true);
  const misled = structuredClone(canonical);
  misled.positions = { ...split.positions, [buttonSeat]: 'SB', [sbSeat]: 'BTN' };
  // The odd chip to the seat the added labels put after the false button.
  const misledOrder = { [sbSeat]: 62, [bbSeat]: 63 };
  reshare(misled, misledOrder);
  assert.equal(anteLedgerHolds(misled, misled.antes), false);
  assert.equal(validateCanonicalHand(misled).exportStatus, 'unsupported');
  // A canonical table naming a seat twice is no table: the big blind listed again before the
  // small blind would put it first after the button.
  const twice = structuredClone(canonical);
  twice.tableSeats = [buttonSeat, bbSeat, sbSeat, bbSeat];
  reshare(twice, reversed);
  assert.equal(anteLedgerHolds(twice, twice.antes), false);

  // A winner list with a hole is no winner list: refused, never a crash, and the text export
  // still prints the other hands.
  const walked = applyAction(startHand(createGame({ aiCount: 1, button: 0, ante: ANTE })).state, 'p1', 'fold').state.lastHand;
  const holed = structuredClone(walked);
  delete holed.pots[0].winners[0];
  assert.equal(holed.pots[0].winners.length, 1);
  assert.equal(anteLedgerHolds(holed, holed.antes), false);
  assert.throws(() => rulesOfRecord(holed), { code: 'REPLAY_RECORD_INVALID' });
  const holedHand = normalizeHand(structuredClone(walked));
  delete holedHand.pots[0].winners[0];
  assert.equal(validateCanonicalHand(holedHand).exportStatus, 'unsupported');
  const goodHand = normalizeHand(structuredClone(split));
  assert.equal(renderPokerStars({ hands: [goodHand, holedHand] }).text, renderPokerStars({ hands: [goodHand] }).text);
  assert.equal(buildText({ hands: [goodHand, holedHand], warnings: [] }).warnings.length, 1);

  // An archived hand replays only as one of this game's: a 100% ante hand restored into a
  // 50% ante game, or a hand of the other rules, is unavailable.
  const fiftyState = applyAction(startHand(createGame({ aiCount: 1, button: 0, ante: { format: 'bb', bbPercent: 50 } })).state, 'p1', 'fold').state;
  const fullRecord = applyAction(startHand(createGame({ aiCount: 1, button: 0, ante: ANTE })).state, 'p1', 'fold').state.lastHand;
  const plainRecord = applyAction(startHand(createGame({ aiCount: 1, button: 0 })).state, 'p1', 'fold').state.lastHand;
  assert.equal(materializeHandReplay({ handNo: 1, engineState: fiftyState, record: structuredClone(fiftyState.lastHand), source: 'archive' }).unavailable, undefined);
  for (const record of [fullRecord, plainRecord]) {
    assert.deepEqual(materializeHandReplay({ handNo: 1, engineState: fiftyState, record: structuredClone(record), source: 'archive' }),
      { handNo: 1, unavailable: true, reason: 'REPLAY_UNAVAILABLE' });
  }

  // A hand in play of an ante game deals in exactly the seats still in the tournament, and a
  // seat out of it holds no chips: one given 50 chips, or a dealt seat marked out, is refused.
  const three = createGame({ aiCount: 2, button: 0, ante: ANTE });
  const outSeat = three.seats.find((seat) => seat.playerId === 'p2');
  outSeat.stack = 0;
  outSeat.out = true;
  const headsUp = startHand(three).state;
  legalFor(headsUp);
  const minted = structuredClone(headsUp);
  minted.seats.find((seat) => seat.playerId === 'p2').stack = 50;
  assert.throws(() => legalFor(minted), { code: 'STATE_INVALID', message: /seats still in the tournament/ });
  const benched = structuredClone(headsUp);
  benched.seats.find((seat) => seat.playerId === 'user').out = true;
  assert.throws(() => legalFor(benched), { code: 'STATE_INVALID', message: /seats still in the tournament/ });
  const back = structuredClone(headsUp);
  back.seats.find((seat) => seat.playerId === 'p2').out = false;
  assert.throws(() => legalFor(back), { code: 'STATE_INVALID', message: /seats still in the tournament/ });
  // The same count of seats still in, but not the seats dealt in: a dealt seat marked out
  // with no chips, alone and with the out seat brought back in its place.
  const allInOut = structuredClone(headsUp);
  const allInSeat = allInOut.seats.find((seat) => seat.playerId === 'user');
  allInOut.hand.contribs.user += allInSeat.stack;
  allInOut.hand.bets.user += allInSeat.stack;
  allInSeat.stack = 0;
  allInSeat.out = true;
  assert.throws(() => legalFor(allInOut), { code: 'STATE_INVALID', message: /seats still in the tournament/ });
  const swapped = structuredClone(allInOut);
  swapped.seats.find((seat) => seat.playerId === 'p2').out = false;
  assert.throws(() => legalFor(swapped), { code: 'STATE_INVALID', message: /seats still in the tournament/ });

  // A game whose ante share is outside 10..100 shows no last hand, even when the big blind's
  // one chip left makes its all-in ante the same for every share.
  const oneLeft = createGame({ aiCount: 1, button: 0, ante: { format: 'bb', bbPercent: 50 } });
  oneLeft.seats.find((seat) => seat.playerId === 'user').stack = 51;
  const oneWalk = applyAction(startHand(oneLeft).state, 'p1', 'fold').state;
  assert.deepEqual(oneWalk.lastHand.antes, [{ playerId: 'user', amount: 1, allIn: true }]);
  viewFor(oneWalk, 'user');
  for (const bbPercent of [9, 101]) {
    const outside = structuredClone(oneWalk);
    outside.config.ante.bbPercent = bbPercent;
    assert.throws(() => viewFor(outside, 'user'), { code: 'STATE_INVALID' }, String(bbPercent));
  }
});

test('R20: elimination is read one way, an eliminated seat is never the button, positions are public labels only, and every archive reader holds a hand to its game', () => {
  // A seat is out by the engine's own reading (a truthy flag): a dealt big blind whose flag
  // reads 1 is out, and an out seat's chips are exactly 0 (not -1, not missing).
  const headsUp = startHand(createGame({ aiCount: 1, button: 0, ante: { format: 'bb', bbPercent: 50 } })).state;
  legalFor(headsUp);
  validatePrivateEngineState(headsUp);
  for (const flag of [1, 'yes']) {
    const flagged = structuredClone(headsUp);
    flagged.seats.find((seat) => seat.playerId === 'user').out = flag;
    assert.throws(() => legalFor(flagged), { code: 'STATE_INVALID', message: /seats still in the tournament/ }, String(flag));
    assert.throws(() => validatePrivateEngineState(flagged), { code: 'PRIVATE_LITERAL_INVALID', message: /state\.hand does not hold the game's ante rules/ }, String(flag));
  }
  const three = createGame({ aiCount: 2, button: 1, ante: ANTE });
  const gone = three.seats.find((seat) => seat.playerId === 'p2');
  gone.stack = 0;
  gone.out = true;
  const short = startHand(three).state;
  legalFor(short);
  for (const stack of [-1, null, undefined, 0.5]) {
    const owed = structuredClone(short);
    owed.seats.find((seat) => seat.playerId === 'p2').stack = stack;
    assert.throws(() => legalFor(owed), { code: 'STATE_INVALID', message: /seats still in the tournament/ }, String(stack));
  }
  const flaggedOut = structuredClone(short);
  Object.assign(flaggedOut.seats.find((seat) => seat.playerId === 'p2'), { out: 1, stack: 50 });
  assert.throws(() => legalFor(flaggedOut), { code: 'STATE_INVALID', message: /seats still in the tournament/ });

  // The button the engine records is a seat dealt in: here the user, after the out seat p2.
  // The same hand naming p2 (the seat before it at the table) is refused by every reader.
  const finished = applyAction(short, legalFor(short).toAct, 'fold').state.lastHand;
  assert.equal(finished.button, 'user');
  verifiedReplay(finished);
  assert.equal(validateCanonicalHand(normalizeHand(structuredClone(finished))).exportStatus, 'ok');
  const misplaced = structuredClone(finished);
  misplaced.button = 'p2';
  assert.equal(anteLedgerHolds(misplaced, misplaced.antes), false);
  assert.throws(() => rulesOfRecord(misplaced), { code: 'REPLAY_RECORD_INVALID' });
  assert.equal(validateCanonicalHand(normalizeHand(structuredClone(misplaced))).exportStatus, 'unsupported');
  const projected = replayRecord(finished, { reveal: 'all' });
  projected.button = 'p2';
  assert.equal(buildReplaySteps(projected).reason, 'seat-order');

  // The positions of an ante hand name exactly its seats dealt in: an extra key (here the
  // folded guest's cards in a showdown-only game) or a missing seat is refused, so no copy
  // of them (the redacted record, the replay) carries anything but the labels.
  const guestGame = createGame({
    aiCount: 1, button: 0, ante: ANTE, replayReveal: 'showdown',
    participants: [{ playerId: 'h1', participantId: 'pt-1', name: 'Guest' }], hostName: 'Host', seatOrder: ['user', 'h1', 'p1'],
  });
  const guestWalk = passive(startHand(guestGame).state);
  const folded = play(startHand(guestWalk).state, [[legalFor(startHand(guestWalk).state).toAct, 'fold']]);
  const walked = passive(folded);
  const record = walked.lastHand;
  assert.deepEqual(Object.keys(record.positions).sort(), Object.keys(record.startStacks).sort());
  assert.deepEqual(Object.keys(redactRecord(record).positions).sort(), Object.keys(record.startStacks).sort());
  validatePrivateEngineState(walked);
  const guestCards = record.holes[record.folded[0]];
  const carried = structuredClone(walked);
  carried.lastHand.positions.cards = guestCards;
  assert.throws(() => rulesOfRecord(carried.lastHand), { code: 'REPLAY_RECORD_INVALID', message: /positions are not the seats dealt in/ });
  // As is a label moved to a key that is no seat dealt in, the count unchanged.
  const renamed = structuredClone(walked);
  renamed.lastHand.positions = Object.fromEntries(Object.entries(record.positions)
    .map(([playerId, label]) => [playerId === record.folded[0] ? `${playerId}-x` : playerId, label]));
  assert.throws(() => rulesOfRecord(renamed.lastHand), { code: 'REPLAY_RECORD_INVALID', message: /positions are not the seats dealt in/ });
  assert.throws(() => redactRecord(carried.lastHand), { code: 'REPLAY_RECORD_INVALID' });
  assert.throws(() => validatePrivateEngineState(carried), { code: 'PRIVATE_LITERAL_INVALID' });
  assert.deepEqual(materializeHandReplay({ handNo: carried.lastHand.handNo, engineState: carried, record: structuredClone(carried.lastHand), source: 'archive' }),
    { handNo: carried.lastHand.handNo, unavailable: true, reason: 'REPLAY_UNAVAILABLE' });
  const missing = structuredClone(record);
  delete missing.positions[record.posts[0].playerId];
  assert.throws(() => rulesOfRecord(missing), { code: 'REPLAY_RECORD_INVALID' });

  // A hole in a canonical hand's seat list is an unsupported hand, not an exception, and
  // the other hands are still exported.
  const goodHand = normalizeHand(structuredClone(finished));
  const sparse = normalizeHand(structuredClone(finished));
  delete sparse.seats[0];
  assert.equal(validateCanonicalHand(sparse).exportStatus, 'unsupported');
  assert.equal(buildText({ hands: [goodHand, sparse], warnings: [] }).warnings.length, 1);
  assert.equal(renderPokerStars({ hands: [goodHand, sparse] }).text, renderPokerStars({ hands: [goodHand] }).text);

  // The engine CLI and the exporter read an archived hand as this game's only under its
  // rules: a 100% ante hand or a hand without an ante restored into a 50% ante game.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-r20-'));
  try {
    let fifty = createGame({ aiCount: 1, button: 0, ante: { format: 'bb', bbPercent: 50 } });
    for (let n = 0; n < 2; n += 1) {
      fifty = applyAction(startHand(fifty).state, legalFor(startHand(fifty).state).toAct, 'fold').state;
      writeHandArchive(dir, fifty.lastHand);
    }
    saveState(dir, fifty);
    const cli = (args) => {
      try {
        const stdout = execFileSync(process.execPath, [fileURLToPath(new URL('../engine/cli.js', import.meta.url)), ...args, '--game-dir', dir], {
          encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'],
        });
        return { status: 0, json: JSON.parse(stdout) };
      } catch (error) {
        return { status: error.status, json: JSON.parse(String(error.stdout || error.stderr)) };
      }
    };
    assert.equal(cli(['hand', '1']).json.ok, true);
    assert.equal(buildCanonical(dir).hands.length, 2);
    const ownFirst = fs.readFileSync(path.join(dir, 'hands', 'hand-0001.json'), 'utf8');
    const full = applyAction(startHand(createGame({ aiCount: 1, button: 0, ante: ANTE })).state, 'p1', 'fold').state.lastHand;
    const plain = applyAction(startHand(createGame({ aiCount: 1, button: 0 })).state, 'p1', 'fold').state.lastHand;
    for (const stranger of [full, plain]) {
      writeHandArchive(dir, stranger);
      for (const args of [['hand', '1'], ['hand', '1', '--replay'], ['hand', '1', '--redacted']]) {
        const read = cli(args);
        assert.notEqual(read.status, 0, args.join(' '));
        assert.equal(read.json.ok, false);
        assert.equal(read.json.code, 'STATE_INVALID');
      }
      assert.equal(cli(['hand', '2']).json.ok, true);
      const exported = buildCanonical(dir);
      assert.deepEqual(exported.hands.map((hand) => hand.handNo), [2]);
      assert.deepEqual(exported.warnings.filter((row) => row.handNo === 1), [{ handNo: 1, exportStatus: 'unsupported', reason: 'hand rules do not match the game' }]);
    }
    fs.writeFileSync(path.join(dir, 'hands', 'hand-0001.json'), ownFirst);
    assert.equal(cli(['hand', '1']).json.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R21: the raw hand command, the relay\'s views, the turn summary and the export header read only the game\'s own hands', () => {
  // The relay binds a view's nominal ante to the game: the configured share of the big
  // blind shown in an ante game (even beside a big blind too short to pay it), none in any
  // other game.
  const players = [{ playerId: 'user', kind: 'human' }];
  const half = { format: 'bb', bbPercent: 50 };
  const live = start4([5000, 5000, 5000, 5000], { ante: half }).state;
  const shown = viewFor(live, 'user');
  assert.equal(shown.ante, 25);
  validateViewsAgainstEngine({ user: shown }, { players, engineState: live });
  for (const damage of [(view) => { view.ante = 51; }, (view) => { view.ante = 50; }, (view) => { delete view.ante; }]) {
    const changed = structuredClone(shown);
    damage(changed);
    assert.throws(() => validateViewsAgainstEngine({ user: changed }, { players, engineState: live }), { code: 'BAD_VIEWS', message: /ante does not bind engine/ });
  }
  const shortBig = start4([5000, 5000, 5000, 80]).state;
  assert.equal(viewFor(shortBig, 'user').ante, 50);
  validateViewsAgainstEngine({ user: viewFor(shortBig, 'user') }, { players, engineState: shortBig });
  const plain = start4([5000, 5000, 5000, 5000], { ante: null }).state;
  validateViewsAgainstEngine({ user: viewFor(plain, 'user') }, { players, engineState: plain });
  assert.throws(() => validateViewsAgainstEngine({ user: { ...viewFor(plain, 'user'), ante: 25 } }, { players, engineState: plain }),
    { code: 'BAD_VIEWS', message: /ante does not bind engine/ });

  // While hand 2 of a 50% ante game is live, a 100% ante hand 1 of the same table in its
  // place gives the turn summary no observation of it.
  const stacks = [5000, 5000, 5000, 5000];
  const first = play(start4(stacks, { ante: half }).state, [['user', 'fold'], ['p1', 'fold'], ['p2', 'fold']]);
  const second = startHand(first).state;
  const actor = legalFor(second).toAct;
  assert.ok(turnSummary(second, actor).includes('최근 완료 핸드 공개 관측: 핸드 1;'));
  const raised = play(start4(stacks).state, [['user', 'raise', 100], ['p1', 'fold'], ['p2', 'fold'], ['p3', 'fold']]).lastHand;
  const restored = structuredClone(second);
  restored.lastHand = structuredClone(raised);
  legalFor(restored);
  assert.equal(turnSummary(restored, actor).includes('최근 완료 핸드 공개 관측'), false);
  // The record allow-list is read too: a pot and its winner's share one chip over (the
  // game's ante row intact), or a record of unknown rules in a game without an ante.
  const overpaid = structuredClone(second);
  overpaid.lastHand.pots[0].amount += 1;
  overpaid.lastHand.pots[0].winners[0].share += 1;
  assert.equal(turnSummary(overpaid, actor).includes('최근 완료 핸드 공개 관측'), false);
  const plainSecond = startHand(play(start4(stacks, { ante: null }).state, [['user', 'fold'], ['p1', 'fold'], ['p2', 'fold']])).state;
  const plainActor = legalFor(plainSecond).toAct;
  assert.ok(turnSummary(plainSecond, plainActor).includes('최근 완료 핸드 공개 관측: 핸드 1;'));
  const plainUnknown = structuredClone(plainSecond);
  plainUnknown.lastHand.rulesVersion = 4;
  assert.equal(turnSummary(plainUnknown, plainActor).includes('최근 완료 핸드 공개 관측'), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-r21-'));
  const cli = (gameDir, args) => {
    try {
      const stdout = execFileSync(process.execPath, [fileURLToPath(new URL('../engine/cli.js', import.meta.url)), ...args, '--game-dir', gameDir], {
        encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, json: JSON.parse(stdout) };
    } catch (error) {
      return { status: error.status, json: JSON.parse(String(error.stdout || error.stderr)) };
    }
  };
  const handFile = (gameDir, n) => path.join(gameDir, 'hands', `hand-${String(n).padStart(4, '0')}.json`);
  const edit = (gameDir, n, change) => {
    const record = JSON.parse(fs.readFileSync(handFile(gameDir, n), 'utf8'));
    change(record);
    fs.writeFileSync(handFile(gameDir, n), JSON.stringify(record));
  };
  const twoHands = (gameDir, config, count = 2) => {
    let state = createGame(config);
    for (let n = 0; n < count; n += 1) {
      const opened = startHand(state).state;
      state = passive(applyAction(opened, legalFor(opened).toAct, 'fold').state);
      writeHandArchive(gameDir, state.lastHand);
    }
    saveState(gameDir, state);
    return fs.readFileSync(handFile(gameDir, 1), 'utf8');
  };
  try {
    // The raw hand command reads a record through the same allow-list as its other forms:
    // a v2 record carrying an ante row, a record of unknown rules, or an ante hand whose pot
    // does not reconcile is refused, the record itself is printed.
    const plainDir = path.join(dir, 'plain');
    const plainOwn = twoHands(plainDir, { aiCount: 1, button: 0 });
    assert.equal(cli(plainDir, ['hand', '1']).json.ok, true);
    for (const damage of [
      (record) => { record.antes = [{ playerId: record.posts[1].playerId, amount: 50, allIn: false }]; },
      (record) => { record.rulesVersion = 4; },
    ]) {
      edit(plainDir, 1, damage);
      const read = cli(plainDir, ['hand', '1']);
      assert.notEqual(read.status, 0);
      assert.equal(read.json.ok, false);
      fs.writeFileSync(handFile(plainDir, 1), plainOwn);
    }
    const anteDir = path.join(dir, 'ante');
    twoHands(anteDir, { aiCount: 1, button: 0, ante: half });
    assert.equal(cli(anteDir, ['hand', '1']).json.ok, true);
    edit(anteDir, 1, (record) => { record.pots[0].amount += 1; });
    assert.equal(cli(anteDir, ['hand', '1']).json.ok, false);

    // The export header describes the game's own hands: a two-seat 10/20 hand restored over
    // hand 1 of a three-seat 25/50 game is neither exported nor read for the header.
    const threeDir = path.join(dir, 'three');
    twoHands(threeDir, { aiCount: 2, button: 0, ante: half });
    const before = buildCanonical(threeDir).session;
    assert.deepEqual([before.blinds, before.tableSize], [[25, 50], 3]);
    const small = applyAction(startHand(createGame({ aiCount: 1, button: 0, blinds0: [10, 20], ante: ANTE })).state, 'p1', 'fold').state.lastHand;
    writeHandArchive(threeDir, small);
    const after = buildCanonical(threeDir);
    assert.deepEqual(after.hands.map((hand) => hand.handNo), [2]);
    assert.deepEqual([after.session.blinds, after.session.tableSize], [[25, 50], 3]);
    // Nor is a hand of the game's ante whose own chips do not reconcile: with a foreign
    // hand 1 and a heads-up 10/20 hand 2 one chip off, the header is hand 3's, a level up
    // with three of the four seats dealt in (the fourth is out), not the game's first
    // blinds and seats.
    const sourceDir = path.join(dir, 'source');
    let sourceState = createGame({ aiCount: 3, button: 0, ante: half, levelEvery: 1 });
    Object.assign(sourceState.seats[3], { stack: 0, out: true });
    for (let n = 0; n < 3; n += 1) {
      const opened = startHand(sourceState).state;
      sourceState = passive(applyAction(opened, legalFor(opened).toAct, 'fold').state);
      writeHandArchive(sourceDir, sourceState.lastHand);
    }
    saveState(sourceDir, sourceState);
    const third = sourceState.lastHand;
    assert.equal(third.handNo, 3);
    assert.notDeepEqual(third.blinds, [25, 50]);
    assert.equal(Object.keys(third.startStacks).length, 3);
    writeHandArchive(sourceDir, small);
    const offByOne = applyAction(startHand(createGame({ aiCount: 1, button: 0, blinds0: [10, 20], ante: half })).state, 'p1', 'fold').state.lastHand;
    offByOne.handNo = 2;
    offByOne.pots[0].amount += 1;
    writeHandArchive(sourceDir, offByOne);
    const sourced = buildCanonical(sourceDir);
    assert.deepEqual(sourced.hands.map((hand) => hand.handNo), [3]);
    assert.deepEqual([sourced.session.blinds, sourced.session.tableSize], [third.blinds, 3]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R22: the session summary and the host report count only the game\'s own hands; blind rows name seats by strings; a large ante is exact in every reader', async () => {
  // A heads-up 25/50 game with a 50% ante: the button raises to 100 and the big blind folds
  // (pot 125, the big blind loses 75). The same hand of a 100% ante game, or one of unknown
  // rules, restored in its place is not summed or counted.
  const half = { format: 'bb', bbPercent: 50 };
  const raiseFold = (config) => {
    const opened = startHand(createGame({ aiCount: 1, button: 0, ...config })).state;
    const raised = applyAction(opened, legalFor(opened).toAct, 'raise', 100).state;
    return applyAction(raised, legalFor(raised).toAct, 'fold').state;
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-r22-'));
  try {
    const own = raiseFold({ ante: half });
    assert.equal(sum(own.lastHand.pots.map((pot) => pot.amount)), 125);
    writeHandArchive(dir, own.lastHand);
    saveState(dir, own);
    const summarize = () => createSessionSummaryCache().get({ gameId: 'g', sessionDir: dir, state: JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) });
    const genuine = await summarize();
    assert.equal(genuine.complete, true);
    assert.equal(genuine.hands[0].potTotal, 125);
    assert.equal(readReport(dir).unreadable, 0);
    const handFile = path.join(dir, 'hands', 'hand-0001.json');
    const full = raiseFold({ ante: ANTE }).lastHand;
    const unknown = { ...structuredClone(own.lastHand), rulesVersion: 4 };
    for (const stranger of [full, unknown]) {
      fs.writeFileSync(handFile, JSON.stringify(stranger));
      assert.equal((await summarize()).complete, false);
      assert.equal(readReport(dir).unreadable, 1);
    }
    // The latest hand's fallback (its archive missing) is held to the same rules.
    fs.rmSync(handFile);
    assert.equal((await summarize()).complete, true);
    assert.equal(readReport(dir).unreadable, 0);
    const swapped = structuredClone(own);
    swapped.lastHand = full;
    saveState(dir, swapped);
    assert.equal((await summarize()).complete, false);
    assert.equal(readReport(dir).unreadable, 1);
    // The record allow-list is read too: the game's own hand with its pot and its winner's
    // share one chip over.
    saveState(dir, own);
    const overpaid = structuredClone(own.lastHand);
    overpaid.pots[0].amount += 1;
    overpaid.pots[0].winners[0].share += 1;
    fs.writeFileSync(handFile, JSON.stringify(overpaid));
    assert.equal((await summarize()).complete, false);
    assert.equal(readReport(dir).unreadable, 1);
    // A cached projection holds only for the rules it was checked under: one cache warmed
    // on a 100% ante game whose state is then restored to the 50% game's reads the archive
    // again and finds it foreign.
    const fullGame = raiseFold({ ante: ANTE });
    fs.writeFileSync(handFile, JSON.stringify(fullGame.lastHand));
    saveState(dir, fullGame);
    const cache = createSessionSummaryCache();
    const warm = () => cache.get({ gameId: 'g', sessionDir: dir, state: JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) });
    assert.equal((await warm()).complete, true);
    saveState(dir, own);
    assert.equal((await warm()).complete, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // A game without an ante counts no hand of unknown rules.
  const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-r22-plain-'));
  try {
    const plainGame = raiseFold({});
    writeHandArchive(plainDir, plainGame.lastHand);
    saveState(plainDir, plainGame);
    const plainSummary = () => createSessionSummaryCache().get({ gameId: 'p', sessionDir: plainDir, state: JSON.parse(fs.readFileSync(path.join(plainDir, 'state.json'), 'utf8')) });
    assert.equal((await plainSummary()).complete, true);
    assert.equal(readReport(plainDir).unreadable, 0);
    writeHandArchive(plainDir, { ...plainGame.lastHand, rulesVersion: 4 });
    assert.equal((await plainSummary()).complete, false);
    assert.equal(readReport(plainDir).unreadable, 1);
  } finally {
    fs.rmSync(plainDir, { recursive: true, force: true });
  }

  // An action naming its seat by anything but a string is refused: the host's all-in call
  // named ["user"] would charge the user's stack and is read by no reader.
  const shove = startHand(createGame({ aiCount: 1, button: 0, startStack: 5000, ante: half })).state;
  const shoved = applyAction(shove, 'p1', 'raise', legalFor(shove).maxRaiseTo).state;
  const allIn = passive(applyAction(shoved, 'user', 'call').state);
  rulesOfRecord(allIn.lastHand);
  const callAt = allIn.lastHand.actions.findIndex((action) => action.playerId === 'user' && action.action === 'call');
  const boxedCall = structuredClone(allIn);
  boxedCall.lastHand.actions[callAt].playerId = ['user'];
  assert.throws(() => rulesOfRecord(boxedCall.lastHand), { code: 'REPLAY_RECORD_INVALID' });
  assert.throws(() => validatePrivateEngineState(boxedCall), { code: 'PRIVATE_LITERAL_INVALID' });
  assert.equal(materializeHandReplay({ handNo: 1, engineState: allIn, record: boxedCall.lastHand, source: 'archive' }).unavailable, true);
  const boxedHand = normalizeHand(structuredClone(allIn.lastHand));
  boxedHand.actions.find((action) => action.playerId === 'user' && action.action === 'call').playerId = ['user'];
  assert.equal(validateCanonicalHand(boxedHand).exportStatus, 'unsupported');

  // A blind row naming its seat by anything but a string is refused, the big blind's (with
  // the whole stack posted, no ante row) and the small blind's alike.
  const exhausted = createGame({ aiCount: 1, button: 0, startStack: 1000, ante: half });
  exhausted.seats.find((seat) => seat.playerId === 'user').stack = 50;
  const exhaustedWalk = applyAction(startHand(exhausted).state, 'p1', 'fold').state;
  assert.deepEqual(exhaustedWalk.lastHand.antes, []);
  rulesOfRecord(exhaustedWalk.lastHand);
  validatePrivateEngineState(exhaustedWalk);
  const normalWalk = applyAction(startHand(createGame({ aiCount: 1, button: 0, ante: half })).state, 'p1', 'fold').state;
  for (const [walked, index] of [[exhaustedWalk, 1], [normalWalk, 0], [normalWalk, 1]]) {
    const boxed = structuredClone(walked);
    boxed.lastHand.posts[index].playerId = [boxed.lastHand.posts[index].playerId];
    assert.throws(() => rulesOfRecord(boxed.lastHand), { code: 'REPLAY_RECORD_INVALID' }, String(index));
    assert.throws(() => validatePrivateEngineState(boxed), { code: 'PRIVATE_LITERAL_INVALID' }, String(index));
    assert.equal(materializeHandReplay({ handNo: 1, engineState: walked, record: boxed.lastHand, source: 'archive' }).unavailable, true);
  }

  // A 90% ante at a big blind of 300000000000005: the product passes 2^53, and the ante is
  // 270000000000005 exactly in play, in the record, the shared and browser replay, the
  // exporter and the game-rule check.
  const huge = { format: 'bb', bbPercent: 90 };
  const big = createGame({ aiCount: 1, button: 0, startStack: 1_000_000_000_000_000, blinds0: [150_000_000_000_002, 300_000_000_000_005], ante: huge });
  const bigOpened = startHand(big).state;
  assert.deepEqual(bigOpened.hand.antes, [{ playerId: 'user', amount: 270_000_000_000_005, allIn: false }]);
  legalFor(bigOpened);
  const bigWalk = applyAction(bigOpened, 'p1', 'fold').state;
  const bigRecord = bigWalk.lastHand;
  assert.deepEqual(rulesOfRecord(bigRecord).antes, [{ playerId: 'user', amount: 270_000_000_000_005, allIn: false }]);
  validatePrivateEngineState(bigWalk);
  verifiedReplay(bigRecord);
  assert.equal(validateCanonicalHand(normalizeHand(structuredClone(bigRecord))).exportStatus, 'ok');
  assert.equal(fullAnteAttainable(300_000_000_000_005, 270_000_000_000_005), true);
  assert.equal(materializeHandReplay({ handNo: 1, engineState: bigWalk, record: structuredClone(bigRecord), source: 'archive' }).unavailable, undefined);

  // The smallest ante is one chip: 10% of a big blind of 4 rounds to none and is posted as 1,
  // in play and in the record every reader checks.
  const tiny = startHand(createGame({ aiCount: 1, button: 0, blinds0: [2, 4], ante: { format: 'bb', bbPercent: 10 } })).state;
  assert.deepEqual(tiny.hand.antes, [{ playerId: 'user', amount: 1, allIn: false }]);
  const tinyRecord = applyAction(tiny, 'p1', 'fold').state.lastHand;
  assert.equal(rulesOfRecord(tinyRecord).antes[0].amount, 1);
});

test('R14: a level whose nominal blinds pass 2^53 does not stop the game: the relay, the view, the shared reader and the exporter read it', () => {
  // Heads-up at 5000/2^52 with a level a hand: the second hand's big blind is 2^53, more
  // than any stack, so both blinds are whole stacks and no ante is left. A royal flush on
  // the board splits every pot, so both hands are the same 5000 against 5000. (The study
  // library and the browser replay read nominal blinds past 2^53 as main does for every
  // rules version; that is a follow-up, not this check.)
  const order = ['2c', '3d', '4h', '5c', 'As', 'Ks', 'Qs', 'Js', 'Ts'];
  const deck = () => [...order, ...newDeck().filter((card) => !order.includes(card))];
  let state = createGame({ aiCount: 1, button: 0, blinds0: [5000, 2 ** 52], levelEvery: 1, ante: { format: 'bb', bbPercent: 50 } });
  state.seats.forEach((seat) => { seat.stack = 5000; });
  state = passive(startHand(state, { deck: deck() }).state);
  state = passive(startHand(state, { deck: deck() }).state);
  const record = state.lastHand;
  assert.deepEqual(record.blinds, [10000, 2 ** 53]);
  assert.deepEqual(record.antes, []);
  assert.deepEqual(rulesOfRecord(record), { rulesVersion: 3, antes: [] });
  validatePrivateRecord(record, 'big');
  validatePrivateEngineState(state);
  assert.equal(viewFor(state, 'user').handNo, 2);
  verifiedReplay(record);
  assert.deepEqual(validateCanonicalHand(normalizeHand(record)), { exportStatus: 'ok' });
});

test('R15: the deny-literal collector reads the ante hand in play beside the archive, as the relay and recovery list them', () => {
  // Hand 1 done, hand 2 in play: the server's and the annotation recovery's collectors list
  // the hand in play first, then the archive.
  let state = play(start4([5000, 5000, 5000, 5000]).state, [['user', 'fold'], ['p1', 'fold'], ['p2', 'fold']]);
  // Between hands nothing is in play: a potless copy of the last hand is not one.
  const between = state;
  const players0 = between.seats.map((seat, seatIndex) => ({ playerId: seat.playerId, seat: seatIndex, name: seat.name, kind: seat.kind }));
  const potless0 = structuredClone(between.lastHand);
  delete potless0.pots;
  assert.equal(potless0.handNo, between.handNo);
  assert.throws(() => collectPrivateLiterals({ players: players0, engineState: between, records: [potless0] }), { code: 'PRIVATE_LITERAL_INVALID' });
  state = startHand(state).state;
  assert.equal(state.hand.rulesVersion, 3);
  const players = state.seats.map((seat, seatIndex) => ({ playerId: seat.playerId, seat: seatIndex, name: seat.name, kind: seat.kind }));
  const live = { ...state.hand, handNo: state.handNo };
  const literals = new Set(collectPrivateLiterals({ players, engineState: state, records: [live, state.lastHand] }));
  // Every hidden card of the hand in play but the host's is on the list (a host card may
  // be there as another seat's card of the archived hand).
  const archivedOthers = new Set(Object.entries(state.lastHand.holes).filter(([playerId]) => playerId !== 'user').flatMap(([, cards]) => cards));
  for (const [playerId, cards] of Object.entries(state.hand.holes)) {
    for (const card of cards) assert.equal(literals.has(card), playerId !== 'user' || archivedOthers.has(card), `${playerId} ${card}`);
  }
  // Only the engine's own hand in play is read as one: a copy whose ante was changed is
  // read as a completed record, which it is not.
  const changed = structuredClone(live);
  assert.equal(changed.antes[0].amount, 50);
  changed.antes[0].amount = 49;
  assert.throws(() => collectPrivateLiterals({ players, engineState: state, records: [changed, state.lastHand] }), { code: 'PRIVATE_LITERAL_INVALID' });
  // A completed record under the live hand's number is still read as a completed one.
  const forged = { ...structuredClone(state.lastHand), handNo: state.handNo };
  forged.pots[0].amount += 1;
  assert.throws(() => collectPrivateLiterals({ players, engineState: state, records: [forged] }), { code: 'PRIVATE_LITERAL_INVALID' });
  // And an archived hand without its pots is not taken for the hand in play.
  const potless = structuredClone(state.lastHand);
  delete potless.pots;
  assert.throws(() => collectPrivateLiterals({ players, engineState: state, records: [potless] }), { code: 'PRIVATE_LITERAL_INVALID' });
});

// Issue 406 (round i20): what a reader keeps between reads is bound to what it was read
// from, and every seat a record names is a dealt seat named by a string.
test('R23: a summary in flight and the play report\'s cached checks hold only for what they were read from; every all-in and action seat is a dealt seat; a refused hand never stops an export', async () => {
  const half = { format: 'bb', bbPercent: 50 };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-r23-'));
  try {
    // A summary in flight answers only a request read under the same rules: 26 hands of a
    // 100% ante game (the build yields before hand 26) and the same game's state restored
    // to a 50% ante, whose rules no archived hand holds.
    const summaryDir = path.join(dir, 'summary');
    let full = createGame({ aiCount: 1, button: 0, startStack: 100_000, ante: ANTE });
    for (let n = 0; n < 26; n += 1) {
      const opened = startHand(full).state;
      full = applyAction(opened, legalFor(opened).toAct, 'fold').state;
      writeHandArchive(summaryDir, full.lastHand);
    }
    saveState(summaryDir, full);
    const restored = structuredClone(full);
    restored.config.ante = half;
    const overlapping = () => {
      const gates = [];
      const cache = createSessionSummaryCache({ yieldTurn: () => new Promise((resolve) => gates.push(resolve)) });
      const read = (state) => cache.get({ gameId: 'g', sessionDir: summaryDir, state });
      const first = read(full);
      const second = read(restored);
      assert.notEqual(second, first);
      assert.equal(read(restored), second);
      return { cache, read, first, second, gates };
    };
    // The older build ends first: the newer one stays the build in flight.
    const olderFirst = overlapping();
    olderFirst.gates[0]();
    assert.equal((await olderFirst.first).complete, true);
    assert.equal(olderFirst.read(restored), olderFirst.second);
    olderFirst.gates[1]();
    assert.equal((await olderFirst.second).complete, false);
    assert.equal(olderFirst.cache.peek('g').complete, false);
    // The newer build ends first: the older one's summary is not the one kept.
    const newerFirst = overlapping();
    newerFirst.gates[1]();
    assert.equal((await newerFirst.second).complete, false);
    newerFirst.gates[0]();
    assert.equal((await newerFirst.first).complete, true);
    assert.equal(newerFirst.cache.peek('g').complete, false);
    // A finished summary is given, with the state it is read against, only under the rules
    // it was built under (the participant's final standings read it so).
    assert.equal(newerFirst.cache.peek('g', restored).complete, false);
    assert.equal(newerFirst.cache.peek('g', full), null);
    // The request order reversed: the 50% build first, then a request under 100%.
    const reversedGates = [];
    const reversed = createSessionSummaryCache({ yieldTurn: () => new Promise((resolve) => reversedGates.push(resolve)) });
    const under50 = reversed.get({ gameId: 'g', sessionDir: summaryDir, state: restored });
    const under100 = reversed.get({ gameId: 'g', sessionDir: summaryDir, state: full });
    assert.notEqual(under100, under50);
    reversedGates.forEach((release) => release());
    await Promise.resolve();
    reversedGates.forEach((release) => release());
    assert.equal((await under50).complete, false);
    assert.equal((await under100).complete, true);
    assert.equal(reversed.peek('g', full).complete, true);
    assert.equal(reversed.peek('g', restored), null);

    // The play report's checks of a hand hold for that record: the same game's hand 1
    // restored from an open limp (a check line) to a fold (none) is checked again.
    const reportDir = path.join(dir, 'report');
    const opened = startHand(createGame({ aiCount: 2, button: 2, startStack: 5000 })).state;
    const limped = play(opened, [['user', 'call'], ['p1', 'raise', 200], ['p2', 'fold'], ['user', 'fold']]);
    const folded = passive(applyAction(opened, 'user', 'fold').state);
    writeHandArchive(reportDir, limped.lastHand);
    saveState(reportDir, limped);
    assert.equal(readReport(reportDir).checks.length, 1);
    writeHandArchive(reportDir, folded.lastHand);
    saveState(reportDir, folded);
    assert.deepEqual(readReport(reportDir).checks, []);
    const key = 'r23-checks';
    assert.equal(gameCheckLinesKo(gameChecksOf([limped.lastHand], { seats: limped.seats, key })).length, 1);
    assert.deepEqual(gameChecksOf([folded.lastHand], { seats: folded.seats, key }), gameChecksOf([folded.lastHand], { seats: folded.seats, key: 'r23-fresh' }));
    // Nor is the record's length its identity: the same line of play at 500 chips and a 50%
    // ante (a short-stack entry) and at 600 chips and a 60% ante (an open limp) are records
    // of one length.
    const sameLine = (startStack, bbPercent) => play(startHand(createGame({ aiCount: 2, button: 2, startStack, ante: { format: 'bb', bbPercent } })).state,
      [['user', 'call'], ['p1', 'raise', 200], ['p2', 'fold'], ['user', 'fold']]);
    const shortLine = sameLine(500, 50);
    const limpLine = sameLine(600, 60);
    assert.equal(JSON.stringify(shortLine.lastHand).length, JSON.stringify(limpLine.lastHand).length);
    assert.deepEqual(gameChecksOf([shortLine.lastHand], { seats: shortLine.seats, key: 'r23-length' }).checks.shortNonAllIn, [1]);
    const limpChecks = gameChecksOf([limpLine.lastHand], { seats: limpLine.seats, key: 'r23-length' });
    assert.deepEqual(limpChecks, gameChecksOf([limpLine.lastHand], { seats: limpLine.seats, key: 'r23-length-fresh' }));
    assert.deepEqual([limpChecks.checks.shortNonAllIn, limpChecks.checks.openLimp], [[], [1]]);

    // A heads-up 50% ante hand checked down has no seat all in: one named ["user"] would
    // read as the user's stack and is read by no reader.
    const checked = passive(startHand(createGame({ aiCount: 1, button: 0, startStack: 5000, ante: half })).state);
    assert.deepEqual(checked.lastHand.allIn, []);
    rulesOfRecord(checked.lastHand);
    const boxed = structuredClone(checked);
    boxed.lastHand.allIn = [['user']];
    assert.throws(() => rulesOfRecord(boxed.lastHand), { code: 'REPLAY_RECORD_INVALID' });
    assert.throws(() => validatePrivateEngineState(boxed), { code: 'PRIVATE_LITERAL_INVALID' });
    assert.equal(materializeHandReplay({ handNo: 1, engineState: checked, record: boxed.lastHand, source: 'archive' }).unavailable, true);
    const boxedHand = normalizeHand(structuredClone(checked.lastHand));
    boxedHand.allIn = [['user']];
    assert.equal(validateCanonicalHand(boxedHand).exportStatus, 'unsupported');
    // Nor is a check by a seat not dealt in (it pays nothing, so only the seat is wrong).
    const ghost = structuredClone(checked.lastHand);
    ghost.actions.push({ ...ghost.actions.at(-1), playerId: 'ghost' });
    assert.throws(() => rulesOfRecord(ghost), { code: 'REPLAY_RECORD_INVALID' });

    // An ante hand the allow-list refuses is warned and left out, and the export goes on:
    // hand 1 with its fold replaced by null, hand 2 intact.
    const exportDir = path.join(dir, 'export');
    let game = createGame({ aiCount: 1, button: 0, ante: half });
    for (let n = 0; n < 2; n += 1) {
      const start = startHand(game).state;
      game = applyAction(start, legalFor(start).toAct, 'fold').state;
      writeHandArchive(exportDir, game.lastHand);
    }
    saveState(exportDir, game);
    const nulled = JSON.parse(fs.readFileSync(path.join(exportDir, 'hands', 'hand-0001.json'), 'utf8'));
    nulled.actions[0] = null;
    writeHandArchive(exportDir, nulled);
    const exported = buildCanonical(exportDir);
    assert.deepEqual(exported.hands.map((hand) => hand.handNo), [2]);
    assert.deepEqual(exported.warnings.filter((warning) => warning.handNo === 1).map((warning) => warning.exportStatus), ['unsupported']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Issue 406 (round i21): a seat with no turn has no action, a payout record is read once,
// and a canonical row that is not an action never stops a text export.
test('R24: no seat acts once all in or folded; a payout record is read once; a malformed canonical hand is warned and the export goes on', async () => {
  // Two 80-chip stacks at 25/50 with a 100% ante: the big blind posts 50 and the 30 it has
  // left as its ante, all in. The small blind's fold given to the big blind (folds, pot,
  // winner and stacks made to agree) is a record no engine writes.
  const opened = startHand(createGame({ aiCount: 1, button: 0, startStack: 80, ante: ANTE })).state;
  assert.deepEqual(opened.hand.antes, [{ playerId: 'user', amount: 30, allIn: true }]);
  const walked = applyAction(opened, 'p1', 'fold').state;
  rulesOfRecord(walked.lastHand);
  const forged = structuredClone(walked);
  Object.assign(forged.lastHand, {
    folded: ['user'],
    pots: [{ ...forged.lastHand.pots[0], amount: 80, eligible: ['p1'], winners: [{ playerId: 'p1', share: 80 }] }],
    endStacks: { user: 25, p1: 135 },
  });
  forged.lastHand.actions[0].playerId = 'user';
  assert.throws(() => rulesOfRecord(forged.lastHand), { code: 'REPLAY_RECORD_INVALID' });
  assert.throws(() => validatePrivateEngineState(forged), { code: 'PRIVATE_LITERAL_INVALID' });
  assert.equal(materializeHandReplay({ handNo: 1, engineState: walked, record: forged.lastHand, source: 'archive' }).unavailable, true);
  assert.equal(validateCanonicalHand(normalizeHand(structuredClone(forged.lastHand))).exportStatus, 'unsupported');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-r24-'));
  try {
    writeHandArchive(dir, forged.lastHand);
    saveState(dir, walked);
    assert.equal((await createSessionSummaryCache().get({ gameId: 'g', sessionDir: dir, state: walked })).complete, false);
    writeHandArchive(dir, walked.lastHand);
    assert.equal((await createSessionSummaryCache().get({ gameId: 'g', sessionDir: dir, state: walked })).complete, true);

    // A seat that folded does not act again: a check by the folded seat on the river.
    const threeOpen = startHand(createGame({ aiCount: 2, button: 0, startStack: 5000, ante: { format: 'bb', bbPercent: 50 } })).state;
    const checkedDown = passive(applyAction(threeOpen, legalFor(threeOpen).toAct, 'fold').state);
    rulesOfRecord(checkedDown.lastHand);
    const after = structuredClone(checkedDown.lastHand);
    after.actions.push({ ...after.actions.at(-1), playerId: after.folded[0] });
    assert.throws(() => rulesOfRecord(after), { code: 'REPLAY_RECORD_INVALID' });

    // A payout record is read once: a share list that reads empty a second time, or a share
    // that reads differently the second time, is stored as it was checked.
    const once = [6000, 4000].values();
    assert.deepEqual(createGame({ aiCount: 2, payouts: { presetId: 'custom', get shares() { return [...once]; } } }).config.payouts,
      { presetId: 'custom', shares: [6000, 4000] });
    let reads = 0;
    const shifting = [6000, 4000];
    Object.defineProperty(shifting, 0, { get: () => (reads++ === 0 ? 6000 : 4000), enumerable: true });
    assert.deepEqual(createGame({ aiCount: 2, payouts: shifting }).config.payouts, { presetId: 'custom', shares: [6000, 4000] });

    // A canonical hand whose first action is null is warned and left out of the text export;
    // the next hand is printed.
    const exportDir = path.join(dir, 'export');
    let game = createGame({ aiCount: 1, button: 0, ante: { format: 'bb', bbPercent: 50 } });
    for (let n = 0; n < 2; n += 1) {
      const start = startHand(game).state;
      game = applyAction(start, legalFor(start).toAct, 'fold').state;
      writeHandArchive(exportDir, game.lastHand);
    }
    saveState(exportDir, game);
    const canonical = buildCanonical(exportDir);
    assert.deepEqual(canonical.hands.map((hand) => hand.handNo), [1, 2]);
    canonical.hands[0].actions[0] = null;
    const text = buildText(canonical, { gameId: 'r24' });
    assert.equal((text.text.match(/PokerStars Hand #/g) ?? []).length, 1);
    assert.match(text.text, /PokerStars Hand #AIHr24-2:/);
    assert.deepEqual(text.warnings.filter((warning) => warning.handNo === 1).map((warning) => warning.exportStatus), ['unsupported']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A record's chips made to agree after its actions were edited, by the ledger's own
// arithmetic: the pot and stacks before each action, the return, the pots (paid to `winner`
// where it is eligible), the folds, the all-ins and the end stacks. What is left is a record
// whose only fault is the betting rule the edit broke.
function settleChips(record, winner) {
  const start = record.startStacks;
  const seats = Object.keys(start);
  const spent = Object.fromEntries(seats.map((id) => [id, 0]));
  const contrib = { ...spent };
  let paid = 0;
  const pay = (id, amount, live) => { spent[id] += amount; if (live) contrib[id] += amount; paid += amount; };
  let bets = {};
  for (const post of record.posts) { pay(post.playerId, post.amount, true); bets[post.playerId] = post.amount; }
  for (const row of record.antes ?? []) pay(row.playerId, row.amount, false);
  let street = 'preflop';
  for (const action of record.actions) {
    if (action.street !== street) { street = action.street; bets = {}; }
    if (Object.hasOwn(action, 'potTotal')) action.potTotal = paid;
    if (Object.hasOwn(action, 'stacks')) action.stacks = Object.fromEntries(seats.map((id) => [id, start[id] - spent[id]]));
    const before = bets[action.playerId] ?? 0;
    if (action.action === 'call') { pay(action.playerId, action.amount, true); bets[action.playerId] = before + action.amount; }
    if (action.action === 'raise') { pay(action.playerId, action.amount - before, true); bets[action.playerId] = action.amount; }
  }
  const folded = [...new Set(record.actions.filter((action) => action.action === 'fold').map((action) => action.playerId))];
  const returns = uncalledReturnOf(contrib);
  const left = Object.fromEntries(seats.map((id) => [id, contrib[id] - (returns[id] ?? 0)]));
  const pots = [];
  let previous = 0;
  for (const level of [...new Set(Object.values(left).filter((value) => value > 0))].sort((a, b) => a - b)) {
    let amount = 0;
    const eligible = [];
    for (const id of seats) {
      amount += Math.max(0, Math.min(left[id], level) - previous);
      if (left[id] >= level && !folded.includes(id)) eligible.push(id);
    }
    const last = pots.at(-1);
    if (last && last.eligible.every((id) => eligible.includes(id))) last.amount += amount;
    else pots.push({ amount, eligible });
    previous = level;
  }
  pots[0].amount += (record.antes ?? []).reduce((total, row) => total + row.amount, 0);
  const won = Object.fromEntries(seats.map((id) => [id, 0]));
  record.pots = pots.map((pot, potIndex) => {
    const to = pot.eligible.includes(winner) ? winner : pot.eligible[0];
    won[to] += pot.amount;
    return { potIndex, amount: pot.amount, eligible: pot.eligible, winners: [{ playerId: to, share: pot.amount }] };
  });
  record.folded = folded;
  record.allIn = seats.filter((id) => spent[id] === start[id]);
  record.uncalledReturns = returns;
  record.endStacks = Object.fromEntries(seats.map((id) => [id, start[id] - spent[id] + (returns[id] ?? 0) + won[id]]));
  return record;
}

// Issue 406 (round i22): the ledger charges each verb what the engine charges for it.
test('R25: each payment of an ante hand is what the engine charges for its verb, and no street closes with chips owing', async () => {
  const refusedEverywhere = (state, record, label) => {
    assert.throws(() => rulesOfRecord(record), { code: 'REPLAY_RECORD_INVALID' }, label);
    assert.throws(() => validatePrivateEngineState({ ...state, lastHand: record }), { code: 'PRIVATE_LITERAL_INVALID' }, label);
    assert.equal(materializeHandReplay({ handNo: record.handNo, engineState: state, record, source: 'archive' }).unavailable, true, label);
    assert.equal(validateCanonicalHand(normalizeHand(structuredClone(record))).exportStatus, 'unsupported', label);
  };
  // 70-chip stacks at 25/50 with a 100% ante: the big blind posts 50 and its last 20 as the
  // ante, all in. The small blind owes 25 and calls them; a call of 5 is not one.
  const short = play(startHand(createGame({ aiCount: 1, button: 0, startStack: 70, ante: ANTE })).state, [['p1', 'call']]);
  assert.deepEqual(short.lastHand.actions.map((action) => [action.playerId, action.action, action.amount]), [['p1', 'call', 25]]);
  rulesOfRecord(short.lastHand);
  const underpaid = settleChips(structuredClone(short.lastHand), 'user');
  underpaid.actions[0].amount = 5;
  settleChips(underpaid, 'user');
  refusedEverywhere(short, underpaid, 'a call of less than is owed');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-r25-'));
  try {
    writeHandArchive(dir, underpaid);
    saveState(dir, short);
    assert.equal((await createSessionSummaryCache().get({ gameId: 'g', sessionDir: dir, state: short })).complete, false);
    writeHandArchive(dir, short.lastHand);
    const genuine = await createSessionSummaryCache().get({ gameId: 'g', sessionDir: dir, state: short });
    assert.equal(genuine.complete, true);
    // The big blind's ante is dead money it alone paid: the hand nets its end stacks.
    const nets = Object.fromEntries(['user', 'p1'].map((id) => [id, short.lastHand.endStacks[id] - short.lastHand.startStacks[id]]));
    assert.deepEqual(genuine.hands[0].net, nets);
    assert.equal(nets.user + nets.p1, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Deep stacks at 50%: each forged record keeps its chips in agreement and breaks one rule.
  const deep = (script) => play(startHand(createGame({ aiCount: 1, button: 0, startStack: 1000, ante: { format: 'bb', bbPercent: 50 } })).state, script);
  // A check by a seat that owes: limp, raise to 150, a check, then the fold.
  const limpRaise = deep([['p1', 'call'], ['user', 'raise', 150], ['p1', 'fold']]);
  rulesOfRecord(limpRaise.lastHand);
  const owes = structuredClone(limpRaise.lastHand);
  owes.actions.splice(2, 0, { ...owes.actions[2], action: 'check' });
  refusedEverywhere(limpRaise, settleChips(owes, 'user'), 'a check that owes');
  // A raise short of a full one that is not the whole stack: 150, then 200 (a full raise is
  // to 250), then the fold.
  const reraised = deep([['p1', 'raise', 150], ['user', 'raise', 250], ['p1', 'fold']]);
  rulesOfRecord(reraised.lastHand);
  const shortRaise = structuredClone(reraised.lastHand);
  shortRaise.actions[1].amount = 200;
  refusedEverywhere(reraised, settleChips(shortRaise, 'user'), 'a raise short of a full raise');
  // ...while a short all-in raise is one: a 220-chip big blind (50, then its 25 ante) puts
  // in its last 145, to 195, short of the full raise to 250.
  const unequal = createGame({ aiCount: 1, button: 0, startStack: 1000, ante: { format: 'bb', bbPercent: 50 } });
  unequal.seats.find((seat) => seat.playerId === 'user').stack = 220;
  const shortShove = play(startHand(unequal).state, [['p1', 'raise', 150], ['user', 'raise', 195], ['p1', 'call']]);
  assert.deepEqual(shortShove.lastHand.allIn, ['user']);
  rulesOfRecord(shortShove.lastHand);
  assert.equal(validateCanonicalHand(normalizeHand(structuredClone(shortShove.lastHand))).exportStatus, 'ok');
  // A street skipped: the flop's checks dropped, the turn's next.
  const checkedDown = deep([['p1', 'call'], ['user', 'check'], ['user', 'check'], ['p1', 'check'], ['user', 'check'], ['p1', 'check'], ['user', 'check'], ['p1', 'check']]);
  rulesOfRecord(checkedDown.lastHand);
  const skipped = structuredClone(checkedDown.lastHand);
  skipped.actions = skipped.actions.filter((action) => action.street !== 'flop');
  refusedEverywhere(checkedDown, settleChips(skipped, 'user'), 'a street skipped');
  // Chips left owing when the hand ends: a raise to 150 the big blind never answers.
  const opened = deep([['p1', 'raise', 150], ['user', 'fold']]);
  const unanswered = structuredClone(opened.lastHand);
  unanswered.actions = unanswered.actions.slice(0, 1);
  refusedEverywhere(opened, settleChips(unanswered, 'p1'), 'chips owing at the end');
});

// Issue 406 (round i22): what is checked is what is used, for payouts, ICM and canonical rows.
test('R26: payout lists and ICM inputs are read once by index, and a canonical ante row that is not a number is warned', () => {
  // A stored record's share that reads 6000 once and 4000 after is stored as checked.
  let reads = 0;
  const shifting = [6000, 4000];
  Object.defineProperty(shifting, 0, { get: () => (reads++ === 0 ? 6000 : 4000), enumerable: true });
  assert.deepEqual(createGame({ aiCount: 2, payouts: { presetId: 'custom', shares: shifting } }).config.payouts, { presetId: 'custom', shares: [6000, 4000] });
  // A list is its elements, not what its iterator gives: [4000, 6000] pays a lower place more,
  // whatever order its iterator yields.
  const ascending = [4000, 6000];
  ascending[Symbol.iterator] = function* reversed() { yield 6000; yield 4000; };
  assert.throws(() => createGame({ aiCount: 2, payouts: ascending }), /PAYOUTS_INVALID|상금/);
  assert.throws(() => createGame({ aiCount: 2, payouts: { presetId: 'custom', shares: ascending } }), /PAYOUTS_INVALID|상금/);

  // ICM computes with the values it checked: equal stacks have equal equity, and a prize that
  // reads -1 after its check is never used.
  let prizeReads = 30;
  const prizes = [100, 30];
  Object.defineProperty(prizes, 1, { get: () => prizeReads++, enumerable: true });
  assert.deepEqual(icmEquities([50, 50], prizes), [65, 65]);
  let flips = 0;
  const sign = [1];
  Object.defineProperty(sign, 0, { get: () => (flips++ < 1 ? 1 : -1), enumerable: true });
  assert.deepEqual(icmEquities([1, 1], sign), [0.5, 0.5]);
  let stackReads = 0;
  const stacks = [50, 50];
  Object.defineProperty(stacks, 0, { get: () => (stackReads++ === 0 ? 50 : 5000), enumerable: true });
  assert.deepEqual(icmEquities(stacks, [100, 30]), [65, 65]);

  // A canonical ante row whose amount is not a number is warned and left out; the next hand
  // is printed.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-r26-'));
  try {
    let game = createGame({ aiCount: 1, button: 0, ante: { format: 'bb', bbPercent: 50 } });
    for (let n = 0; n < 2; n += 1) {
      const start = startHand(game).state;
      game = applyAction(start, legalFor(start).toAct, 'fold').state;
      writeHandArchive(dir, game.lastHand);
    }
    saveState(dir, game);
    for (const amount of [{ toString: null }, '25', 12.5]) {
      const canonical = buildCanonical(dir);
      assert.equal(canonical.hands[0].antes.length, 1);
      canonical.hands[0].antes[0].amount = amount;
      const text = buildText(canonical, { gameId: 'r26' });
      assert.equal((text.text.match(/PokerStars Hand #/g) ?? []).length, 1, JSON.stringify(amount));
      assert.match(text.text, /PokerStars Hand #AIHr26-2:/);
      assert.deepEqual(text.warnings.filter((warning) => warning.handNo === 1).map((warning) => warning.exportStatus), ['unsupported']);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Issue 406 (round i23): a build in flight answers only while what it read is still there; the
// ledger's own guards each refuse their case; the exporter prints what it checked.
test('R27: a shared summary build answers only while every hand it read is unchanged, and each ledger and export guard refuses its own case', async () => {
  const ante50 = { format: 'bb', bbPercent: 50 };
  // 26 hands at 50%, each folded to the big blind; the build reads 25, then yields.
  const folds = (dir, count, archiveLast = true) => {
    let game = createGame({ aiCount: 1, button: 0, startStack: 100000, ante: ante50 });
    for (let n = 1; n <= count; n += 1) {
      const start = startHand(game).state;
      game = applyAction(start, legalFor(start).toAct, 'fold').state;
      if (n < count || archiveLast) writeHandArchive(dir, game.lastHand);
    }
    saveState(dir, game);
    return game;
  };
  const paused = () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let yields = 0;
    const cache = createSessionSummaryCache({ yieldTurn: () => (yields++ === 0 ? gate : Promise.resolve()) });
    return { cache, release: () => release(), yields: () => yields };
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-r27-'));
  const lastDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-r27-last-'));
  try {
    folds(dir, 26);
    const { cache, release, yields } = paused();
    const first = cache.get({ gameId: 'g', sessionDir: dir });
    assert.equal(yields(), 1);
    // Hand 1 restored from a 100% game while the build waits: neither request is answered with
    // what the build read before.
    const hundred = startHand(createGame({ aiCount: 1, button: 0, startStack: 100000, ante: { format: 'bb', bbPercent: 100 } })).state;
    const swap = path.join(dir, 'hands', 'hand-0001.json.swap');
    fs.writeFileSync(swap, JSON.stringify(applyAction(hundred, legalFor(hundred).toAct, 'fold').state.lastHand));
    fs.renameSync(swap, path.join(dir, 'hands', 'hand-0001.json'));
    const second = cache.get({ gameId: 'g', sessionDir: dir });
    release();
    const [owner, joiner] = await Promise.all([first, second]);
    assert.deepEqual([owner.complete, joiner.complete], [false, false]);
    assert.equal((await createSessionSummaryCache().get({ gameId: 'g', sessionDir: dir })).complete, false);

    // The same with the last hand read from the state (its archive not written): the state's
    // last hand replaced while the build waits is read again for the request that reads it.
    const game = folds(lastDir, 26, false);
    const last = paused();
    const before = last.cache.get({ gameId: 'g2', sessionDir: lastDir });
    assert.equal(last.yields(), 1);
    const stateFile = path.join(lastDir, 'state.json');
    const replaced = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    replaced.lastHand.antes[0].amount += 1;
    fs.writeFileSync(stateFile, JSON.stringify(replaced));
    const after = last.cache.get({ gameId: 'g2', sessionDir: lastDir });
    // Requests that read the same state wait on one answer; another state waits on its own.
    assert.equal(last.cache.get({ gameId: 'g2', sessionDir: lastDir }), after);
    assert.notEqual(after, before);
    last.release();
    const [own, read] = await Promise.all([before, after]);
    assert.deepEqual([own.complete, read.complete], [true, false]);
    // A peek with the state the build read holds; with the replaced last hand it does not.
    assert.equal(last.cache.peek('g2', game), null);
    const rebuilt = await last.cache.get({ gameId: 'g2', sessionDir: lastDir, state: game });
    assert.equal(rebuilt.complete, true);
    assert.equal(last.cache.peek('g2', game), rebuilt);
    assert.equal(last.cache.peek('g2', replaced), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(lastDir, { recursive: true, force: true });
  }

  // Each ledger guard refuses its own case, the chips otherwise in agreement.
  const deep = (script) => play(startHand(createGame({ aiCount: 1, button: 0, startStack: 1000, ante: ante50 })).state, script);
  const reraised = deep([['p1', 'raise', 150], ['user', 'raise', 250], ['p1', 'fold']]).lastHand;
  // A verb that is none of the four, carrying a raise's amount.
  const unknownVerb = structuredClone(reraised);
  unknownVerb.actions[1].action = 'bet';
  assert.equal(anteLedgerHolds(unknownVerb, unknownVerb.antes), false);
  // A check by the one seat left after every other has folded.
  const opened = deep([['p1', 'raise', 150], ['user', 'fold']]);
  const lone = structuredClone(opened.lastHand);
  lone.actions.push({ ...lone.actions[0], action: 'check', amount: 0 });
  assert.equal(anteLedgerHolds(settleChips(lone, 'p1'), lone.antes), false);
  // A fold moved to the flop while a raise is still owed preflop.
  const moved = structuredClone(opened.lastHand);
  moved.actions[1].street = 'flop';
  assert.equal(anteLedgerHolds(settleChips(moved, 'p1'), moved.antes), false);
  assert.equal(anteLedgerHolds(settleChips(structuredClone(opened.lastHand), 'p1'), opened.lastHand.antes), true);
  // A short big blind all in on its post: the one seat left able to pay matches only that post.
  const capped = createGame({ aiCount: 1, button: 1, ante: ante50 });
  capped.seats.forEach((seat, i) => { seat.stack = [5000, 30][i]; });
  const cappedHand = passive(startHand(capped).state).lastHand;
  assert.deepEqual(cappedHand.actions.map((a) => [a.playerId, a.action, a.amount]), [['user', 'call', 5]]);
  assert.equal(anteLedgerHolds(cappedHand, cappedHand.antes), true);
  // An all-in call written as a raise to the bet it only matches.
  const allInCall = passive(deep([['p1', 'raise', 975], ['user', 'call']])).lastHand;
  assert.deepEqual(allInCall.actions.map((a) => [a.playerId, a.action, a.amount]), [['p1', 'raise', 975], ['user', 'call', 925]]);
  assert.equal(anteLedgerHolds(allInCall, allInCall.antes), true);
  const asRaise = structuredClone(allInCall);
  Object.assign(asRaise.actions[1], { action: 'raise', amount: 975 });
  assert.equal(anteLedgerHolds(asRaise, asRaise.antes), false);

  // A canonical ante row whose amount throws when read is unsupported.
  const walk = deep([['p1', 'fold']]).lastHand;
  const throwing = normalizeHand(structuredClone(walk));
  Object.defineProperty(throwing.antes[0], 'amount', { get() { throw new Error('unreadable amount'); }, enumerable: true });
  assert.deepEqual(validateCanonicalHand(throwing), { exportStatus: 'unsupported', reason: 'ante hand is not readable' });
  assert.deepEqual(validateCanonicalHand({ ...normalizeHand(structuredClone(walk)), antes: { 0: walk.antes[0] } }),
    { exportStatus: 'unsupported', reason: 'ante rows are not a list' });
  // A row read one way for the check and another after: the exporter prints what it checked.
  const shifting = normalizeHand(structuredClone(walk));
  const row = shifting.antes[0];
  let reads = 0;
  Object.defineProperty(shifting.antes, 0, { get: () => (reads++ < 4 ? row : { ...row, amount: 99 }), enumerable: true });
  const text = buildText({ hands: [shifting], warnings: [] }, { gameId: 'r27' });
  assert.match(text.text, new RegExp(`${row.playerId}: posts the ante ${row.amount}`));
  assert.doesNotMatch(text.text, /posts the ante 99/);
  // A hand that cannot be copied is not printed; the next one is.
  const uncopyable = { ...normalizeHand(structuredClone(walk)), note: () => 'not data' };
  const rest = buildText({ hands: [uncopyable, normalizeHand(structuredClone(walk))], warnings: [] }, { gameId: 'r27' });
  assert.equal((rest.text.match(/PokerStars Hand #/g) ?? []).length, 1);
  assert.deepEqual(rest.warnings, [{ handNo: null, exportStatus: 'unsupported', reason: 'hand is not readable' }]);
});

// Issue 406 (round i24): a build answers one state, its retry included; an answer holds when it
// is given, or says it is not complete.
test('R28: each summary request is answered for its own state, however many wait, and never from archives that changed under its build', async () => {
  const ante50 = { format: 'bb', bbPercent: 50 };
  const hand = (script) => play(startHand(createGame({ aiCount: 1, button: 0, startStack: 1000, ante: ante50 })).state, script);
  const net = (summary) => summary.players.find((player) => player.playerId === 'user').net;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-r28-'));
  const manyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-r28-many-'));
  try {
    // Three states of one game and no archive: the last hand is read from each state.
    const walked = hand([['p1', 'fold']]);
    const lost = hand([['p1', 'raise', 150], ['user', 'fold']]);
    const other = structuredClone(walked);
    other.lastHand.actions[0].policyId = 'another record';
    const changed = structuredClone(other);
    changed.lastHand.antes[0].amount += 1;
    const expected = (state) => createSessionSummaryCache().get({ gameId: 'g', sessionDir: dir, state });
    for (const third of [other, changed]) {
      const cache = createSessionSummaryCache();
      const answers = await Promise.all([walked, lost, third].map((state) => cache.get({ gameId: 'g', sessionDir: dir, state })));
      assert.deepEqual(answers, await Promise.all([walked, lost, third].map(expected)));
      assert.deepEqual(answers.map(net), [25, -75, third === other ? 25 : null]);
    }

    // The latest request's answer is the one kept, when it waits on an earlier build too.
    const again = createSessionSummaryCache();
    const asked = [walked, lost, walked].map((state) => again.get({ gameId: 'g', sessionDir: dir, state }));
    assert.equal(asked[2], asked[0]);
    const [kept] = await Promise.all(asked);
    assert.equal(again.peek('g', walked), kept);

    // A finished summary is not given for a state of more hands, or of fewer.
    const fresh = createGame({ aiCount: 1, button: 0, startStack: 1000, ante: ante50 });
    const counts = createSessionSummaryCache();
    const none = await counts.get({ gameId: 'g', sessionDir: dir, state: fresh });
    assert.deepEqual([none.handCount, counts.peek('g', fresh)], [0, none]);
    assert.equal(counts.peek('g', walked), null);
    assert.equal((await counts.get({ gameId: 'g', sessionDir: dir, state: walked })).handCount, 1);
    assert.equal(counts.peek('g', fresh), null);

    // A build whose hands were checked takes no more requests, and its answer is kept in the same
    // step. A request made at any turn after the first reads what is there when it asks, and
    // the latest one's answer is the one kept.
    const ownArchive = path.join(dir, 'hands', 'hand-0001.json');
    const richer = structuredClone(walked.lastHand);
    richer.antes[0].amount += 1;
    for (let wait = 0; wait <= 12; wait += 1) {
      writeHandArchive(dir, walked.lastHand);
      const late = createSessionSummaryCache();
      const early = late.get({ gameId: 'g', sessionDir: dir, state: walked });
      for (let n = 0; n < wait; n += 1) await null;
      writeHandArchive(dir, richer);
      const asking = await late.get({ gameId: 'g', sessionDir: dir, state: walked });
      assert.deepEqual([asking.complete, late.peek('g', walked)], [false, asking], `replaced after ${wait} turns`);
      await early;
      fs.rmSync(ownArchive);
      const mixed = createSessionSummaryCache();
      const both = [walked, lost].map((state) => mixed.get({ gameId: 'g', sessionDir: dir, state }));
      for (let n = 0; n < wait; n += 1) await null;
      const latest = await mixed.get({ gameId: 'g', sessionDir: dir, state: walked });
      assert.deepEqual([net(latest), (await Promise.all(both)).map(net)], [25, [25, -75]]);
      assert.equal(mixed.peek('g', walked), latest, `asked again after ${wait} turns`);
    }

    // A summary takes its seats, mode and starting stack from the state too. With the archive
    // written and unchanged, a state of another roster is read as a first request would read it.
    writeHandArchive(dir, walked.lastHand);
    const roster = createSessionSummaryCache();
    const first = await roster.get({ gameId: 'g', sessionDir: dir, state: walked });
    assert.deepEqual([first.complete, roster.peek('g', walked)], [true, first]);
    for (const [label, complete, restore] of [
      ['another seat', false, (state) => { state.seats[0].playerId = 'p2'; }],
      ['one seat more', true, (state) => { state.seats.push({ ...state.seats[1], playerId: 'p2', name: 'P2', out: true, stack: 0 }); }],
      ['another name', true, (state) => { state.seats[1].name = 'Other'; }],
      ['another stack', true, (state) => { state.seats[1].stack += 1; }],
      ['a seat out', true, (state) => { state.seats[1].out = true; }],
      ['another seat kind', true, (state) => { state.seats[1].kind = 'human'; }],
      ['another starting stack', true, (state) => { state.config.startStack += 1; }],
    ]) {
      const restored = structuredClone(walked);
      restore(restored);
      assert.equal(roster.peek('g', restored), null, label);
      const warm = await roster.get({ gameId: 'g', sessionDir: dir, state: restored });
      assert.deepEqual([warm, warm.complete], [await expected(restored), complete], label);
      assert.equal(roster.peek('g', restored), warm, label);
      assert.equal(roster.peek('g', walked), null, label);
    }

    // 26 hands (a build yields once, before hand 26). Hand 1 replaced under the first build is
    // read again; replaced under the second too, the answer does not claim to be complete.
    let game = createGame({ aiCount: 1, button: 0, startStack: 100000, ante: ante50 });
    for (let n = 0; n < 26; n += 1) {
      const opened = startHand(game).state;
      game = applyAction(opened, legalFor(opened).toAct, 'fold').state;
      writeHandArchive(manyDir, game.lastHand);
    }
    const archive = path.join(manyDir, 'hands', 'hand-0001.json');
    const genuine = fs.readFileSync(archive);
    const replace = () => {
      fs.writeFileSync(`${archive}.swap`, genuine);
      fs.renameSync(`${archive}.swap`, archive);
    };
    let whole;
    for (const [replacements, builds, complete] of [[0, 1, true], [1, 2, true], [2, 2, false]]) {
      let turns = 0;
      const cache = createSessionSummaryCache({ yieldTurn: async () => { if (turns++ < replacements) replace(); } });
      const summary = await cache.get({ gameId: 'many', sessionDir: manyDir, state: game });
      assert.deepEqual([turns, summary.complete, summary.players.every((player) => (player.net === null) !== complete)], [builds, complete, true], String(replacements));
      // An answer that does not claim to be complete still gives each seat, but for its net.
      whole ??= summary;
      assert.deepEqual(summary, complete ? whole : { ...whole, complete: false, players: whole.players.map((player) => ({ ...player, net: null })) });
      assert.equal(cache.peek('many', game), complete ? summary : null);
    }

    // A game left while its build waits builds again for its own request alone: the summary
    // of the game now current stays.
    let resume;
    const paused = new Promise((resolve) => { resume = resolve; });
    const games = createSessionSummaryCache({ yieldTurn: () => paused });
    const left = games.get({ gameId: 'many', sessionDir: manyDir, state: game });
    replace();
    games.clear();
    const now = await games.get({ gameId: 'g', sessionDir: dir, state: walked });
    resume();
    assert.equal((await left).complete, true);
    assert.equal(games.peek('g', walked), now);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(manyDir, { recursive: true, force: true });
  }
});

// Issue 406 (round i24): records, settings and canonical hands are plain JSON values. Where an
// object built by another module is handed over as it is, it is still read once, as given.
test('R29: an ante row list is read by index, an ante share once, and a canonical hand that its copy would change is not printed', () => {
  const record = play(startHand(createGame({ aiCount: 1, button: 0, startStack: 1000, ante: { format: 'bb', bbPercent: 50 } })).state, [['p1', 'fold']]).lastHand;
  const [row] = record.antes;
  const iterated = structuredClone(record);
  iterated.antes[Symbol.iterator] = function* iterate() { yield { ...row, amount: 10 }; yield { ...row, amount: 15 }; };
  assert.deepEqual(rulesOfRecord(iterated).antes, [row]);

  const share = (values) => ({ format: 'bb', get bbPercent() { return values.length > 1 ? values.shift() : values[0]; } });
  assert.throws(() => createGame({ aiCount: 1, ante: share([null, 100]) }), { code: 'BAD_CONFIG', field: 'anteBbPercent' });
  assert.deepEqual(createGame({ aiCount: 1, ante: share([10, 100]) }).config.ante, { format: 'bb', bbPercent: 10 });

  const hidden = (fields) => {
    const hand = normalizeHand(structuredClone(record));
    for (const [key, value] of Object.entries(fields)) Object.defineProperty(hand, key, { value, enumerable: false });
    return hand;
  };
  const printed = (hand) => buildText({ hands: [hand], warnings: [] }, { gameId: 'r29' });
  const refused = [{ handNo: null, exportStatus: 'unsupported', reason: 'hand is not readable' }];
  for (const fields of [{ rulesVersion: 3, antes: [row] }, { rulesVersion: 4 }]) {
    const { text, warnings } = printed(hidden(fields));
    assert.deepEqual([text.includes('PokerStars Hand #'), warnings], [false, refused], JSON.stringify(fields));
  }
  assert.deepEqual(printed(hidden({})).warnings, []);
});
