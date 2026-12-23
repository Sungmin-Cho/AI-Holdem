// Solver spots (training/solver/spot.js, preflop.js, presets.js) and the range reweighting they use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HAND_CLASSES, cardInt } from '../shared/poker-eval.js';
import { parsePreflopKeyV3 } from '../shared/preflop-key.js';
import { chartForKey, rfiRange, vs3betChart, vsOpenChart } from '../training/ranges/charts-v3.js';
import { estimateCoachRanges, reweightRange } from '../training/ranges/coach-estimate.js';
import { estimateOpponentRanges } from '../training/ranges/estimate-v3.js';
import { SPOT_LIMITS, normalizeSpec, prepareSpot, specDigest } from '../training/solver/spot.js';
import { preflopSituation, situationKeys } from '../training/solver/preflop.js';
import { PRESET_SEATED, STREET_LINES, TREE_PRESETS, positionPairs, postflopOrder, presetKeys, presetOptions, presetSpot, treePreset } from '../training/solver/presets.js';
import { normalizeRange, rangeFromFrequencies, rangeHands, handIndex, handCards } from '../training/solver/ranges.js';

// The charts as the generator computes them. The service injects the pinned dataset's cells instead; the shapes match.
const chartOf = (key) => { if (!parsePreflopKeyV3(key)) return null; const chart = chartForKey(key); return { raise: chart.raise, call: chart.call }; };
const invalid = (run, code = 'SOLVER_SPEC_INVALID') => assert.throws(run, (error) => error.code === code);
const SPEC = { schemaVersion: 1, street: 'river', board: ['Kd', 'Qh', '8c', '5s', '2d'], pot: 8, stack: 30,
  ranges: [{ AKs: 1, JJ: 0.5 }, { AA: 0.25, KQs: 1 }], tree: {}, line: null, observed: null };

test('a spot has one normal form and its digest names it', () => {
  const normal = normalizeSpec(SPEC);
  assert.deepEqual(Object.keys(normal), ['schemaVersion', 'street', 'board', 'pot', 'stack', 'ranges', 'tree', 'line', 'observed']);
  assert.deepEqual(normal.tree, { bet: [0.33, 0.75], raise: [0.6], maxRaises: 2, allInThreshold: 0.67, allInMaxSpr: 2.5 });
  assert.match(specDigest(normal), /^[0-9a-f]{64}$/);
  // Key order, card case, defaulted fields and weights beyond four decimals do not change the spot.
  const same = normalizeSpec({ observed: null, tree: { raise: [0.6], bet: [0.75, 0.33] }, ranges: [{ JJ: 0.50001, AKs: 1, TT: 0 }, { KQs: 1, AA: 0.25 }],
    stack: 30.00001, pot: 8, board: ['KD', 'qh', '8c', '5s', '2d'], street: 'river', schemaVersion: 1 });
  assert.equal(specDigest(same), specDigest(normal));
  assert.notEqual(specDigest(normalizeSpec({ ...SPEC, pot: 8.01 })), specDigest(normal));
  assert.notEqual(specDigest(normalizeSpec({ ...SPEC, ranges: [{ AKs: 1, JJ: 0.5 }, { AA: 0.25, KQs: 0.99 }] })), specDigest(normal));
  const lined = normalizeSpec({ ...SPEC, line: [{ player: 0, kind: 'check' }], observed: { player: 1, kind: 'bet', to: 4.123456 } });
  assert.deepEqual(lined.line, [{ player: 0, kind: 'check' }]);
  assert.deepEqual(lined.observed, { player: 1, kind: 'bet', to: 4.1235 });
});

test('malformed spots are refused', () => {
  for (const change of [
    { schemaVersion: 2 }, { street: 'flop' }, { street: 'preflop' }, { board: ['Kd', 'Qh', '8c', '5s'] }, { board: ['Kd', 'Kd', '8c', '5s', '2d'] },
    { board: ['Kd', 'Qh', '8c', '5s', 'Zz'] }, { pot: 0.4 }, { pot: 2001 }, { pot: '8' }, { stack: -1 }, { stack: 0.005 }, { stack: 2001 }, { stack: NaN },
    { ranges: [{ AKs: 1 }] }, { ranges: [{ AKs: 1 }, { XX: 1 }] }, { ranges: [{ AKs: 1 }, { AA: 1.5 }] }, { ranges: [{ AKs: 1 }, { AA: -0.1 }] },
    { ranges: [{ AKs: 1 }, ['AA']] }, { tree: { bet: [] } }, { line: [{ player: 2, kind: 'check' }] }, { line: [{ player: 0, kind: 'fold' }] },
    { line: [{ player: 0, kind: 'check', to: 3 }] }, { line: [{ player: 0, kind: 'bet' }] }, { line: [{ player: 0, kind: 'bet', to: 0 }] },
    { line: Array.from({ length: SPOT_LIMITS.maxLineSteps + 1 }, () => ({ player: 0, kind: 'check' })) },
    { observed: { player: 0, kind: 'check' } }, { observed: { player: 0, kind: 'bet', to: 3, extra: 1 } }, { extra: true },
  ]) invalid(() => normalizeSpec({ ...SPEC, ...change }));
  invalid(() => normalizeSpec(null));
  invalid(() => normalizeSpec([]));
});

test('a prepared spot holds the tree and the expanded ranges, within the limits', () => {
  const prepared = prepareSpot(normalizeSpec(SPEC));
  assert.equal(prepared.hands[0].c1.length, 3 + 6, 'AKs loses the suit of the board king; JJ has six combos');
  assert.equal(prepared.hands[1].c1.length, 6 + 2, 'KQs loses the king of diamonds and the queen of hearts');
  assert.ok(prepared.tree.decisions.length > 0);
  assert.ok(prepared.bytes > 0);
  invalid(() => prepareSpot(normalizeSpec({ ...SPEC, ranges: [{ KdQd: 1 }, { AA: 1 }] })));
  // A range whose every combo is on the board is empty.
  invalid(() => prepareSpot(normalizeSpec({ ...SPEC, board: ['Kd', 'Kh', 'Ks', 'Kc', '2d'], ranges: [{ KK: 1 }, { AA: 1 }] })), 'SOLVER_RANGE_EMPTY');
  invalid(() => prepareSpot(normalizeSpec({ ...SPEC, line: [{ player: 1, kind: 'check' }] })), 'SOLVER_LINE_INVALID');
  // A full-range turn spot with the largest tree is over the node limit.
  const wide = Object.fromEntries(HAND_CLASSES.map((cls) => [cls, 1]));
  invalid(() => prepareSpot(normalizeSpec({ ...SPEC, street: 'turn', board: SPEC.board.slice(0, 4), pot: 5, stack: 200, ranges: [wide, wide],
    tree: { bet: [0.33, 0.75, 1.25], raise: [0.5, 1], maxRaises: 3 } })), 'SOLVER_TOO_LARGE');
});

test('ranges: validation, expansion against the board and hand lookup', () => {
  assert.deepEqual(normalizeRange({ '72o': 0.123449, AA: 1, KK: 0 }), { AA: 1, '72o': 0.1234 });
  assert.deepEqual(Object.keys(rangeFromFrequencies(Float64Array.from({ length: 169 }, (_, i) => (i < 2 ? 1.5 : i === 2 ? 0.00004 : 0)))), [HAND_CLASSES[0], HAND_CLASSES[1]]);
  const board = ['Ad', '7h', '2c', '9s'].map(cardInt);
  const hands = rangeHands({ AA: 0.5, AKs: 1, '72o': 0.25 }, board);
  assert.equal(hands.c1.length, 3 + 3 + 7, 'three AA, three AKs and seven of the twelve 72o combos avoid the board');
  for (let i = 0; i < hands.c1.length; i += 1) {
    assert.ok(hands.c1[i] < hands.c2[i]);
    assert.ok(!board.includes(hands.c1[i]) && !board.includes(hands.c2[i]));
    assert.equal(hands.weight[i], { AA: 0.5, AKs: 1, '72o': 0.25 }[HAND_CLASSES[hands.cls[i]]]);
  }
  const at = handIndex(hands, ['Kh', 'Ah']);
  assert.ok(at >= 0);
  assert.equal(handIndex(hands, ['Ah', 'Kh']), at, 'card order does not matter');
  assert.deepEqual(handCards(hands, at), ['Ah', 'Kh'], 'higher rank first');
  for (const missing of [['Ad', 'Kd'], ['Ah', 'Ah'], ['Ah'], ['Zz', 'Ah'], 'AhKh']) assert.equal(handIndex(hands, missing), -1);
});

test('a preflop situation names its chart keys and takes its ranges from the chart cells', () => {
  assert.deepEqual(situationKeys({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB' }), ['6max-100bb-btn-rfi-v3', '6max-100bb-bb-vs-btn-open-v3']);
  assert.deepEqual(situationKeys({ seated: 6, potType: '3bp', opener: 'CO', defender: 'BTN' }),
    ['6max-100bb-co-rfi-v3', '6max-100bb-btn-vs-co-open-v3', '6max-100bb-co-vs-btn-3bet-v3']);
  for (const bad of [{ seated: 6, potType: 'srp', opener: 'BB', defender: 'BTN' }, { seated: 6, potType: 'srp', opener: 'BTN', defender: 'CO' },
    { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BTN' }, { seated: 6, potType: '4bp', opener: 'BTN', defender: 'BB' },
    { seated: 10, potType: 'srp', opener: 'BTN', defender: 'BB' }, { seated: 6, potType: 'srp', opener: 'LJ', defender: 'BB' }]) {
    assert.equal(situationKeys(bad), null, JSON.stringify(bad));
    assert.equal(preflopSituation(bad, chartOf), null);
  }
  const srp = preflopSituation({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB' }, chartOf);
  assert.deepEqual(srp.ranges.opener, rangeFromFrequencies(rfiRange(6, 'BTN')));
  assert.deepEqual(srp.ranges.defender, rangeFromFrequencies(vsOpenChart(6, 'BB', 'BTN').call));
  const three = preflopSituation({ seated: 6, potType: '3bp', opener: 'CO', defender: 'BTN' }, chartOf);
  assert.deepEqual(three.ranges.defender, rangeFromFrequencies(vsOpenChart(6, 'BTN', 'CO').raise));
  // The reply to the 3-bet is a share of the hands that opened: the product, hand by hand.
  const open = rfiRange(6, 'CO');
  const reply = vs3betChart(6, 'CO', 'BTN').call;
  assert.deepEqual(three.ranges.opener, rangeFromFrequencies(Float64Array.from(open, (share, i) => share * reply[i])));
  assert.ok(Object.keys(three.ranges.opener).length < Object.keys(rangeFromFrequencies(open)).length, 'some opens fold or 4-bet');
  assert.equal(three.spotKeys.length, 3);
  // A chart that is missing or empty gives no situation; the chart is asked for exactly the keys it names.
  const asked = [];
  assert.equal(preflopSituation({ seated: 6, potType: '3bp', opener: 'CO', defender: 'BTN' }, (key) => { asked.push(key); return key.includes('3bet') ? null : chartOf(key); }), null);
  assert.deepEqual(asked, three.spotKeys);
  const empty = { raise: new Float64Array(169), call: new Float64Array(169) };
  assert.equal(preflopSituation({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB' }, () => empty), null);
});

test('preset choices: tables of three to nine, every earlier-position opener against a later seat', () => {
  const options = presetOptions();
  assert.deepEqual(options.seated, [3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(PRESET_SEATED, options.seated);
  assert.equal(options.pairs[6].length, 15);
  assert.equal(options.pairs[9].length, 36);
  assert.ok(options.pairs[6].some((pair) => pair.opener === 'SB' && pair.defender === 'BB'));
  assert.ok(options.pairs[6].every((pair) => pair.opener !== 'BB'));
  assert.deepEqual(positionPairs(2), [], 'heads-up tables are not offered');
  assert.deepEqual(options.potTypes, ['srp', '3bp']);
  assert.deepEqual(options.streets, ['flop', 'turn', 'river']);
  assert.deepEqual(options.lines, Object.keys(STREET_LINES));
  assert.deepEqual(Object.keys(options.trees), Object.keys(TREE_PRESETS));
  assert.deepEqual(treePreset('light'), { bet: [0.5], raise: [0.6], maxRaises: 1 });
  invalid(() => treePreset('huge'));
  assert.deepEqual(postflopOrder(6), ['SB', 'BB', 'UTG', 'HJ', 'CO', 'BTN']);
  assert.deepEqual(postflopOrder(2), ['BB', 'SB']);
  assert.equal(postflopOrder(11), null);
});

const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
const preset = (over = {}) => presetSpot({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'xx', board: BOARD.slice(0, 4), tree: 'standard', ...over }, chartOf);

test('preset pots, stacks and positions', () => {
  const srp = preset();
  assert.equal(srp.spec.pot, 5.5, 'two opens of 2.5 and the dead small blind');
  assert.equal(srp.spec.stack, 97.5);
  assert.deepEqual(srp.context.positions, ['BB', 'BTN'], 'the big blind is out of position');
  assert.equal(srp.context.aggressor, 1);
  assert.deepEqual(srp.spotKeys, ['6max-100bb-btn-rfi-v3', '6max-100bb-bb-vs-btn-open-v3']);
  assert.deepEqual(presetKeys({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB' }), srp.spotKeys);
  assert.deepEqual(srp.spec.tree, treePreset('standard'));
  assert.equal(srp.spec.line, null);
  assert.equal(srp.spec.observed, null);
  assert.deepEqual(srp.context.ranges, { source: 'local-preflop-baseline@3.0.0', method: 'coach-public-action-heuristic', calibrated: false, projected: false, projection: [], heroOutside: false });
  normalizeSpec(srp.spec);

  const blinds = preset({ opener: 'SB', defender: 'BB' });
  assert.equal(blinds.spec.pot, 5, 'no dead money in a blind battle');
  assert.deepEqual(blinds.context.positions, ['SB', 'BB']);
  assert.equal(blinds.context.aggressor, 0);

  const cold = preset({ opener: 'CO', defender: 'BTN' });
  assert.equal(cold.spec.pot, 6.5, 'both blinds are dead');
  assert.deepEqual(cold.context.positions, ['CO', 'BTN']);

  const three = preset({ potType: '3bp', opener: 'CO', defender: 'BTN' });
  assert.equal(three.spec.pot, 18.5, 'two 3-bets of 8.5 and both blinds');
  assert.equal(three.spec.stack, 91.5);
  assert.equal(three.context.aggressor, 1, 'the 3-bettor has the lead');
  assert.equal(three.spotKeys.length, 3);
  const squeezed = preset({ potType: '3bp', opener: 'BTN', defender: 'BB' });
  assert.deepEqual(squeezed.context.positions, ['BB', 'BTN']);
  assert.equal(squeezed.context.aggressor, 0);
});

test('preset lines move the pot and the stack, and narrow both ranges on the boards they were played on', () => {
  const checked = preset({ street: 'river', turnLine: 'xx', board: BOARD });
  assert.equal(checked.spec.pot, 5.5);
  assert.deepEqual(checked.context.lines, [{ street: 'flop', line: 'xx', bet: null }, { street: 'turn', line: 'xx', bet: null }]);
  const barrelled = preset({ street: 'river', flopLine: 'bet33-call', turnLine: 'bet75-call', board: BOARD });
  // Flop: 33% of 5.5 = 1.815 each; turn: 75% of 9.13 = 6.8475 each.
  assert.deepEqual(barrelled.context.lines, [{ street: 'flop', line: 'bet33-call', bet: 1.815 }, { street: 'turn', line: 'bet75-call', bet: 6.8475 }]);
  assert.equal(barrelled.spec.pot, 22.825);
  assert.equal(barrelled.spec.stack, 88.8375);
  // The same reweighting, called directly with the exact bet shares.
  const base = preflopSituation({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB' }, chartOf).ranges;
  const flop = BOARD.slice(0, 3).map(cardInt);
  const turn = BOARD.slice(0, 4).map(cardInt);
  const ip = reweightRange(base.opener, [{ action: 'raise', board: flop, share: 0.33, callAmount: 0 }, { action: 'raise', board: turn, share: 0.75, callAmount: 0 }]);
  const oop = reweightRange(base.defender, [{ action: 'check', board: flop }, { action: 'call', board: flop, potTotal: 5.5 + 0.33 * 5.5, callAmount: 0.33 * 5.5, amount: 0.33 * 5.5 },
    { action: 'check', board: turn }, { action: 'call', board: turn, potTotal: 9.13 + 0.75 * 9.13, callAmount: 0.75 * 9.13, amount: 0.75 * 9.13 }]);
  assert.deepEqual(barrelled.spec.ranges, [oop, ip]);
  assert.notDeepEqual(barrelled.spec.ranges, checked.spec.ranges);
  // Betting twice keeps strong kings relatively more than checking twice does.
  const share = (range, cls) => range[cls] / Object.values(range).reduce((a, b) => a + b, 0);
  assert.ok(share(barrelled.spec.ranges[1], 'AKs') > share(checked.spec.ranges[1], 'AKs'));
  // An out-of-position aggressor bets first: the caller has no check before the call.
  const lead = presetSpot({ seated: 6, potType: 'srp', opener: 'SB', defender: 'BB', street: 'turn', flopLine: 'bet75-call', board: BOARD.slice(0, 4), tree: 'light' }, chartOf);
  const blind = preflopSituation({ seated: 6, potType: 'srp', opener: 'SB', defender: 'BB' }, chartOf).ranges;
  assert.deepEqual(lead.spec.ranges[1], reweightRange(blind.defender, [{ action: 'call', board: flop, potTotal: 5 + 3.75, callAmount: 3.75, amount: 3.75 }]));
  assert.deepEqual(lead.spec.ranges[0], reweightRange(blind.opener, [{ action: 'raise', board: flop, share: 0.75, callAmount: 0 }]));
  // A 75% bet is read as a large bet whatever the pot: the share is the preset's own number, not a division.
  // In this 3-bet pot the turn pot is 30.71 and 0.75 * 30.71 / 30.71 comes out below 0.75.
  assert.ok((30.71 * 0.75) / 30.71 < 0.75);
  const threeBet = presetSpot({ seated: 4, potType: '3bp', opener: 'CO', defender: 'BTN', street: 'river', flopLine: 'bet33-call', turnLine: 'bet75-call', board: BOARD, tree: 'light' }, chartOf);
  const charts = preflopSituation({ seated: 4, potType: '3bp', opener: 'CO', defender: 'BTN' }, chartOf).ranges;
  assert.equal(threeBet.context.lines[1].bet, 23.0325);
  const large = reweightRange(charts.defender, [{ action: 'raise', board: flop, share: 0.33, callAmount: 0 }, { action: 'raise', board: turn, potTotal: 100, callAmount: 0, amount: 75 }]);
  assert.deepEqual(threeBet.spec.ranges[1], large, 'the same as a bet of exactly three quarters of the pot');
  const small = reweightRange(charts.defender, [{ action: 'raise', board: flop, share: 0.33, callAmount: 0 }, { action: 'raise', board: turn, potTotal: 100, callAmount: 0, amount: 74 }]);
  assert.notDeepEqual(threeBet.spec.ranges[1], small);
});

test('malformed presets are refused', () => {
  for (const over of [{ seated: 2, opener: 'SB', defender: 'BB' }, { seated: 12 }, { potType: 'limp' }, { opener: 'BB', defender: 'BTN' }, { street: 'flop' },
    { flopLine: 'bet200-call' }, { street: 'river', board: BOARD }, { street: 'river', turnLine: 'nope', board: BOARD }, { board: BOARD }, { board: ['Ks', '9d', '4c', '4c'] },
    { board: 'Ks9d4c7h' }, { tree: 'giant' }]) invalid(() => preset(over));
  invalid(() => presetSpot(null, chartOf));
  invalid(() => presetKeys({ seated: 2, potType: 'srp', opener: 'SB', defender: 'BB' }));
  invalid(() => presetSpot({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'xx', board: BOARD.slice(0, 4) }, () => null));
});

test('reweightRange uses the coach\'s likelihoods: the same inputs give the coach\'s own estimate', () => {
  // Heads-up, the host opened and p1 called; p1 then checked the flop and bet the turn. The coach conditions p1 with
  // the host's cards as dead cards, so the direct call gets the same dead cards and the same starting range.
  const FLOP = ['Kc', '7s', '2d'];
  const TURN = [...FLOP, '9h'];
  const seat = (playerId, position) => ({ playerId, position, stack: 9000, bet: 0, contribution: 500, folded: false, allIn: false, out: false });
  const prior = [
    { playerId: 'user', action: 'raise', street: 'preflop', amount: 250, potTotal: 150, callAmount: 50, minRaiseTo: 200, maxRaiseTo: 10000, board: [], currentBet: 100 },
    { playerId: 'p1', action: 'call', street: 'preflop', amount: 150, potTotal: 400, callAmount: 150, minRaiseTo: 400, maxRaiseTo: 10000, board: [], currentBet: 250 },
    { playerId: 'p1', action: 'check', street: 'flop', amount: 0, potTotal: 500, callAmount: 0, minRaiseTo: 100, maxRaiseTo: 9000, board: FLOP, currentBet: 0 },
    { playerId: 'user', action: 'check', street: 'flop', amount: 0, potTotal: 500, callAmount: 0, minRaiseTo: 100, maxRaiseTo: 9000, board: FLOP, currentBet: 0 },
    { playerId: 'p1', action: 'raise', street: 'turn', amount: 400, potTotal: 500, callAmount: 0, minRaiseTo: 100, maxRaiseTo: 9000, board: TURN, currentBet: 0 },
  ];
  const snapshot = { decisionId: 'd-1-turn-9', actorId: 'user', handNo: 1, street: 'turn', position: 'BTN/SB', holeCards: ['Qh', 'Jd'], board: TURN, blinds: [50, 100],
    potBefore: 900, currentBet: 400, actorBet: 0, toCall: 400, minRaiseTo: 800, maxRaiseTo: 9000,
    publicSeats: [seat('user', 'BTN/SB'), seat('p1', 'BB')], priorActions: prior };
  const coach = estimateCoachRanges(snapshot).players.p1;
  assert.equal(coach.status, 'conditioned');
  const direct = reweightRange(estimateOpponentRanges(snapshot).p1, [
    { action: 'check', board: FLOP.map(cardInt) },
    { action: 'raise', board: TURN.map(cardInt), potTotal: 500, callAmount: 0, amount: 400 },
  ], { dead: ['Qh', 'Jd'].map(cardInt) });
  assert.deepEqual(direct, coach.range);
  // Without the host's cards as dead cards the range is the observer-neutral one the lab uses, and it differs.
  const neutral = reweightRange(estimateOpponentRanges(snapshot).p1, [
    { action: 'check', board: FLOP.map(cardInt) },
    { action: 'raise', board: TURN.map(cardInt), potTotal: 500, callAmount: 0, amount: 400 },
  ]);
  assert.notDeepEqual(neutral, coach.range);
  assert.equal(Math.max(...Object.values(neutral)), 1);
});

test('reweightRange refuses what it cannot read instead of guessing', () => {
  const range = { AKs: 1, QQ: 0.5, '76s': 0.25 };
  const flop = ['Kc', '7s', '2d'].map(cardInt);
  assert.deepEqual(reweightRange(range, []), { AKs: 1, QQ: 0.5, '76s': 0.25 });
  assert.deepEqual(reweightRange({ AKs: 0.5, QQ: 0.25 }, []), { AKs: 1, QQ: 0.5 }, 'weights are relative: the largest is 1');
  const bet = { action: 'raise', board: flop, potTotal: 500, callAmount: 0, amount: 300 };
  assert.ok(reweightRange(range, [bet]));
  assert.deepEqual(reweightRange(range, [{ action: 'raise', board: flop, share: 0.6, callAmount: 0 }]), reweightRange(range, [bet]), 'a share is the amount over the pot');
  for (const bad of [{ action: 'raise', board: flop, share: 0, callAmount: 0 }, { action: 'raise', board: flop, share: 0.5 }, { action: 'raise', board: flop, share: '0.5', callAmount: 0 },
    { ...bet, action: 'fold' }, { ...bet, action: 'bet' }, { ...bet, board: flop.slice(0, 2) }, { ...bet, board: [flop[0], flop[0], flop[1]] },
    { ...bet, board: ['Kc', '7s', '2d'] }, { ...bet, potTotal: undefined }, { ...bet, callAmount: undefined }, { ...bet, amount: 0 }, { ...bet, amount: NaN },
    { action: 'call', board: flop, potTotal: 800, callAmount: 0 }, { action: 'call', board: flop, callAmount: 300 }, null, 'check']) {
    assert.equal(reweightRange(range, [bad]), null, JSON.stringify(bad));
  }
  assert.equal(reweightRange(range, [{ action: 'check', board: flop }], { dead: [flop[0]] }), null, 'a dead card on the board');
  assert.equal(reweightRange({}, [bet]), null);
  assert.equal(reweightRange({ ZZ: 1 }, [bet]), null);
  assert.equal(reweightRange(null, [bet]), null);
  assert.equal(reweightRange(range, 'x'), null);
  // All four kings are on the board or dead: no combo of the range is left.
  assert.equal(reweightRange({ K7s: 1 }, [{ action: 'check', board: ['Ks', 'Kh', '7s', '2c'].map(cardInt) }], { dead: ['Kd', 'Kc'].map(cardInt) }), null);
});
