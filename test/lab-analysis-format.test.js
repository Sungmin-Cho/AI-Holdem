// The words of the analysis of a finished tournament on the solver lab page (#545 PR-B; server/drill-public/lab-format.js),
// against rows and sums the record module itself makes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as format from '../server/drill-public/lab-format.js';
import { ANALYSIS_LIMITS, ANALYSIS_REASONS, LEAK_AXES, NOT_SOLVED_CAUSES, RARE_DETAILS, leaksOf, notSolved, totalsOf } from '../training/solver/analysis-record.js';
import { CONVERGED_SHARE } from '../training/solver/solution.js';
import { GAIN_CLAIM_BB } from '../training/pushfold/pf-lab-job.js';
import { positionsOf } from '../engine/positions.js';
import { POSTFLOP, PUSHFOLD, plannedRow, pushedRow, solvedRow } from './helpers/lab-analysis-rows.mjs';

const { analysisCauseRows, analysisDecisionView, analysisError, analysisGameLabel, analysisLeakRows, analysisMergedView, analysisOrder, analysisOutcome, analysisReasonRows, analysisRowLabel, analysisRunLine,
  analysisSummaryView } = format;
const GAME = '12345678-3333-4333-8333-333333333333';
const summary = (rows, extra = {}) => analysisSummaryView({ totals: totalsOf(rows), ...extra });
const excluded = (reason, extra = {}) => plannedRow({ status: 'excluded', reason, ...extra });
const rarely = (detail, extra = {}) => ({ ...plannedRow(extra), status: 'excluded', reason: 'rarely-played', detail, measured: POSTFLOP });
const said = (row) => { const view = analysisDecisionView(row); return [view.title, view.situation, view.played, ...view.result, ...view.solved].join('\n'); };

test('a summary says how many of all decisions have a value and how many of those had nothing to compare, zero included', () => {
  const rows = [solvedRow({ loss: 1.5, best: 'bet' }), pushedRow({ loss: 0.25, best: 'allin' }), solvedRow({ loss: 9, outside: true }), solvedRow({ compared: 1 }), excluded('multiway'), plannedRow(), notSolved(plannedRow(), 'deadline')];
  const view = summary(rows, { unreadableHands: 2, causes: analysisCauseRows(rows) });
  assert.equal(view.head, '전체 7개 결정 가운데 지원 4개(이 기록에서 값이 나온 결정). 그 가운데 레인지 안인데 견줄 행동이 없던 결정은 1개입니다.');
  assert.equal(view.loss, '합계에 든 결정 2개의 손실: 칩 EV 손실 1.75BB · $EV 손실 1.75BB (승자 독식이라 두 값이 같습니다).');
  assert.deepEqual(view.lines, ['레인지 밖 가상 비교 1개는 합계에 넣지 않았습니다(견줄 행동이 없던 것도 여기에 셉니다).', '이 기록에 아직 결과가 없는 결정이 1개 있습니다. 이 게임을 고르고 "분석 시작"을 누르면 이어서 합니다.',
    '풀이 결과가 없는 결정이 1개 있습니다: 시한 안에 풀지 못함(다시 하면 풀릴 수 있습니다) 1개.', '읽지 못한 핸드 2개의 결정은 전체 수에 들어 있지 않습니다.']);
  // Several games: they are started one by one, and why each was not solved is said in its own.
  const merged = summary(rows, { merged: true });
  assert.match(merged.lines[1], /분석은 게임마다 따로 시작합니다\.$/);
  assert.equal(merged.lines[2], '풀이 결과가 없는 결정이 1개 있습니다.');
  // None of the kinds: the zero that matters is said all the same, and no line of what is not there.
  const plain = summary([solvedRow({ loss: 0 })]);
  assert.deepEqual(plain, { head: '전체 1개 결정 가운데 지원 1개(이 기록에서 값이 나온 결정). 그 가운데 레인지 안인데 견줄 행동이 없던 결정은 0개입니다.', loss: '합계에 든 결정 1개의 손실: 칩 EV 손실 0BB · $EV 손실 0BB (승자 독식이라 두 값이 같습니다).', lines: [] });
});

test('where no decision is in the sum no amount is said', () => {
  const none = '합계에 든 결정이 없습니다.';
  for (const [rows, head] of [[[], '전체 0개 결정 가운데 지원 0개'], [[excluded('ante')], '전체 1개 결정 가운데 지원 0개'], [[solvedRow({ loss: 4, outside: true })], '전체 1개 결정 가운데 지원 1개'],
    [[solvedRow({ compared: 1 })], '전체 1개 결정 가운데 지원 1개'], [[plannedRow()], '전체 1개 결정 가운데 지원 0개']]) {
    const view = summary(rows);
    assert.equal(view.loss, none);
    assert.ok(view.head.startsWith(head), view.head);
    assert.doesNotMatch([view.head, ...view.lines].join(' '), /BB/);
  }
  // Outside the range and with nothing to compare it to: it is the first, as the sums have it, and K does not count it.
  const both = summary([solvedRow({ outside: true, compared: 1 })]);
  assert.match(both.head, /견줄 행동이 없던 결정은 0개입니다/);
  assert.equal(both.lines.length, 1);
});

test('every reason, cause, axis and cell of the record has words of its own', () => {
  assert.deepEqual(Object.keys(format.ANALYSIS_REASON_LABELS), [...ANALYSIS_REASONS]);
  assert.deepEqual(Object.keys(format.ANALYSIS_CAUSE_LABELS), [...NOT_SOLVED_CAUSES]);
  assert.deepEqual(Object.keys(format.ANALYSIS_AXES), Object.keys(LEAK_AXES));
  for (const [axis, { names }] of Object.entries(LEAK_AXES)) assert.deepEqual(format.ANALYSIS_AXES[axis].names === null ? null : Object.keys(format.ANALYSIS_AXES[axis].names).sort(), names === null ? null : [...names].sort(), axis);
  for (const words of [format.ANALYSIS_REASON_LABELS, format.ANALYSIS_CAUSE_LABELS, ...Object.values(format.ANALYSIS_AXES).map(({ names }) => names ?? {})]) assert.equal(new Set(Object.values(words)).size, Object.values(words).length);
  const details = RARE_DETAILS.map((detail) => said(rarely(detail)));
  assert.equal(new Set(details.map((text) => text.split('\n')[4])).size, RARE_DETAILS.length);
  // The two that come out the same however often they are tried are told so, the others are not.
  assert.deepEqual(NOT_SOLVED_CAUSES.filter((cause) => format.ANALYSIS_CAUSE_LABELS[cause].includes('다시 해도 같습니다')), ['accuracy', 'too-large']);
});

test('the reasons are listed by how many there are, then in the order of the list; the causes in theirs', () => {
  const rows = [excluded('multiway'), excluded('stack-range'), excluded('stack-range'), excluded('ante'), solvedRow(), notSolved(plannedRow(), 'failed'), notSolved(plannedRow(), 'memory'), notSolved(plannedRow(), 'failed'), plannedRow()];
  assert.deepEqual(analysisReasonRows(totalsOf(rows)).map(({ reason, count }) => [reason, count]), [['stack-range', 2], ['ante', 1], ['multiway', 1]]);
  assert.deepEqual(analysisCauseRows(rows).map(({ cause, count }) => [cause, count]), [['memory', 1], ['failed', 2]]);
  assert.deepEqual([analysisReasonRows(totalsOf([])), analysisCauseRows([])], [[], []]);
});

test('the cells of an axis are rows with both losses, and the largest decision where the record names it', () => {
  const rows = [solvedRow({ at: 1, loss: 0.004, best: 'bet' }), solvedRow({ at: 2, loss: 0.3, best: 'bet', street: 'river' }), pushedRow({ at: 3, loss: 0.5, best: 'allin', position: null })];
  const leaks = leaksOf(rows);
  assert.deepEqual(analysisLeakRows(leaks, 'street', rows), [
    { name: '프리플랍', decisions: 1, loss: '칩 EV 손실 0.5BB · $EV 손실 0.5BB', largest: { id: '1:3', text: '0.5BB' } },
    { name: '턴', decisions: 1, loss: '칩 EV 손실 0.004BB · $EV 손실 0.004BB', largest: { id: '1:1', text: '0.004BB' } },
    { name: '리버', decisions: 1, loss: '칩 EV 손실 0.3BB · $EV 손실 0.3BB', largest: { id: '1:2', text: '0.3BB' } }]);
  assert.deepEqual(analysisLeakRows(leaks, 'position', rows).map(({ name }) => name).sort(), ['BTN', '자리 없음']);
  assert.deepEqual(analysisLeakRows(leaks, 'hand', rows).map(({ name, decisions }) => [name, decisions]), [['두 장 모두 T 이상', 3]]);
  const merged = { street: [{ name: 'turn', decisions: 2, lossBb: { chip: 0.3, prize: 0.3 } }] };
  assert.deepEqual(analysisLeakRows(merged, 'street'), [{ name: '턴', decisions: 2, loss: '칩 EV 손실 0.3BB · $EV 손실 0.3BB', largest: null }]);
  assert.deepEqual(analysisLeakRows(merged, 'hand'), []);
  // One decision's loss that was rounded to nothing is said as its own row says it; a sum is what the sums are.
  const small = [solvedRow({ at: 1, loss: 0, chosen: 'check', best: 'bet' }), solvedRow({ at: 2, loss: 0, street: 'river' })];
  assert.deepEqual(analysisLeakRows(leaksOf(small), 'street', small).map(({ loss, largest }) => [loss, largest.text]), [['칩 EV 손실 0BB · $EV 손실 0BB', '0.001BB 미만'], ['칩 EV 손실 0BB · $EV 손실 0BB', '0BB']]);
});

test('the decisions in the sum come first, the largest loss first and equal ones as they were played', () => {
  const rows = [solvedRow({ hand: 3, at: 1, loss: 0.2 }), solvedRow({ hand: 1, at: 9, loss: 5, outside: true }), solvedRow({ hand: 2, at: 4, loss: 0.2 }), solvedRow({ hand: 2, at: 2, loss: 0.2 }), solvedRow({ hand: 9, at: 1, loss: 0.7 }), solvedRow({ hand: 1, at: 2, compared: 1 }),
    excluded('ante', { hand: 5, at: 1 }), plannedRow({ hand: 4, at: 7 }), notSolved(plannedRow({ hand: 4, at: 3 }), 'failed')];
  const { valued, valueless } = analysisOrder(rows);
  assert.deepEqual(valued.map(({ id }) => id), ['9:1', '2:2', '2:4', '3:1', '1:2', '1:9']);
  assert.deepEqual(valueless.map(({ id }) => id), ['4:3', '4:7', '5:1']);
});

test('a decision says both losses by name, what was compared and how the game was solved', () => {
  const text = said({ ...solvedRow({ hand: 7, at: 3, loss: 1.234, chosen: 'bet', best: 'check', board: ['2s', '3s', '4s', '5s'], action: 'raise', toBb: 4.5 }), measured: { ...POSTFLOP, exploitability: 0.00297 } });
  for (const part of ['핸드 7 · 턴', 'BTN · 6인 · 팟 9.1BB · 콜 금액 0BB · 결정 때의 유효 스택 20BB · 싱글 레이즈 팟', '내 행동: 벳 4.5BB', '고른 행동 벳 → 값이 가장 높은 행동 체크.', '칩 EV 손실 1.23BB · $EV 손실 1.23BB.',
    '균형에서 고른 행동의 빈도 25.0% · 모형의 행동 3개 가운데 견준 것 2개.', '트리 표준 · 벳 33/75%, 레이즈 2회 · 착취 가능성 0.297%(그 거리를 시작할 때의 팟 대비) · 반복 120번. 푼 게임 전체의 수이고 이 결정의 오차가 아닙니다.']) assert.ok(text.includes(part), `${part}\n${text}`);
  assert.doesNotMatch(text, /레인지 밖|정확도 기준/);
  // The best action itself.
  const best = said(solvedRow({ loss: 0 }));
  assert.ok(best.includes('이 풀이에서 값이 가장 높은 행동을 골랐습니다: 체크.'), best);
  assert.ok(best.includes('칩 EV 손실 0BB · $EV 손실 0BB.'), best);
  // Outside the range: both losses all the same, and that they are not in the sum.
  const outside = said(solvedRow({ loss: 2, best: 'bet', outside: true }));
  assert.match(outside, /칩 EV 손실 2BB · \$EV 손실 2BB\./);
  assert.match(outside, /레인지 밖 가상 비교 — .*합계에 넣지 않습니다\./);
  // No frequency is a dash, never nothing played.
  const unknown = solvedRow({ loss: 2, best: 'bet', outside: true });
  assert.match(said({ ...unknown, value: { ...unknown.value, frequency: null } }), /빈도 — ·/);
});

test('a loss that rounds to nothing is not said to be nothing where another action is better', () => {
  for (const [loss, words] of [[0.0004, '0.001BB 미만'], [0, '0.001BB 미만'], [0.004, '0.004BB'], [0.01, '0.01BB']]) {
    const row = solvedRow({ loss, chosen: 'check', best: 'bet' });
    assert.match(said(row), new RegExp(`칩 EV 손실 ${words.replace('.', '\\.')} · \\$EV 손실 ${words.replace('.', '\\.')}\\.`), String(loss));
    assert.equal(analysisOutcome(row), `칩 EV 손실 ${words} · $EV 손실 ${words}`);
  }
  // Two sizes of the same action are two actions.
  const sized = solvedRow({ loss: 0 });
  assert.match(said({ ...sized, value: { ...sized.value, chosen: { kind: 'bet', to: 3 }, best: { kind: 'bet', to: 6.825 } } }), /고른 행동 벳 3BB → 값이 가장 높은 행동 벳 6\.83BB\.\n칩 EV 손실 0\.001BB 미만/);
});

test('an amount of a decision that two decimals would round to nothing is said', () => {
  const chip = said(solvedRow({ street: 'river', action: 'call', chosen: 'call', best: 'fold', loss: 1, toCallBb: 1 / 400, depthBb: 1 / 400, potBb: 200.4975 }));
  for (const part of ['콜 금액 0.003BB', '결정 때의 유효 스택 0.003BB', '팟 200.5BB', '내 행동: 콜 0.003BB', '고른 행동 콜 0.003BB → ']) assert.ok(chip.includes(part), `${part}\n${chip}`);
  assert.equal(format.analysisRowLabel(solvedRow({ hand: 2, street: 'river', action: 'call', toCallBb: 0.0004 })), '핸드 2 · 리버 · 콜 0.001BB 미만');
  assert.equal(format.analysisRowLabel(solvedRow({ hand: 2, street: 'river', action: 'raise', toBb: 0.0025 })), '핸드 2 · 리버 · 벳 0.003BB');
  assert.match(said(solvedRow({ toCallBb: 0 })), /콜 금액 0BB/);
});

test('why a decision has no value is no more than what is so of every hand that is told it', () => {
  const words = format.ANALYSIS_REASON_LABELS;
  // The game that is solved has a small blind of half the big one: where it is not, nobody need have acted.
  assert.match(words['line-not-in-tree'], /블라인드/);
  // A chart is of a line at a depth and a table of so many; a pot has a bound as a stack has.
  assert.match(words['no-preflop-range'], /깊이.*2인/);
  // What is rarely played is the line, the hand there or the action.
  assert.match(words['rarely-played'], /라인·패·행동/);
  assert.match(words['stack-range'], /팟/);
  // A push/fold decision has no board.
  for (const detail of ['line-not-reached', 'hand-not-possible', 'action-not-supported']) {
    const own = said({ ...rarely(detail), street: 'preflop', kind: 'pushfold', measured: PUSHFOLD });
    assert.doesNotMatch(own, /보드|깔린|견줄 수 없습니다\.\n견줄|undefined/, detail);
    assert.match(own, /모델/);
  }
  assert.match(said(rarely('line-not-reached')), /이 보드에서 0\.1% 미만/);
});

test('a decision with nothing to compare has no loss and no best action', () => {
  for (const outside of [false, true]) {
    const row = solvedRow({ compared: 1, outside });
    const text = said(row);
    assert.match(text, /견줄 행동 없음/);
    assert.doesNotMatch(text, /손실 [0-9]|가장 높은|→/);
    assert.equal(/레인지 밖/.test(text), outside);
    assert.equal(analysisOutcome(row), outside ? '견줄 행동 없음 · 레인지 밖' : '견줄 행동 없음');
  }
});

test('a decision without a value says why, and that this is no word on what it lost', () => {
  const noLoss = /값이 없다는 것이 손실이 없다는 뜻은 아닙니다/;
  for (const row of [excluded('multiway'), rarely('line-not-reached'), notSolved(plannedRow(), 'memory')]) { assert.match(said(row), noLoss); assert.match(said(row), /값 없음 — /); assert.doesNotMatch(said(row), /손실 [0-9]/); }
  // One that only waits has neither a reason nor a cause.
  const waiting = said(plannedRow());
  assert.match(waiting, /이 기록에 아직 결과가 없습니다\./);
  assert.doesNotMatch(waiting, /값 없음|undefined|null/);
  // An action that names no street, no size and nothing of the hand.
  const bare = said({ ...excluded('unreadable'), street: null, shown: { position: null, seats: 0, potBb: null, toCallBb: null, depthBb: null, hole: null, board: [], action: 'raise', toBb: null, potType: null, projected: [] } });
  assert.match(bare, /거리 모름/);
  assert.doesNotMatch(bare, /undefined|null|NaN|—BB/);
  assert.deepEqual(analysisDecisionView(excluded('unreadable', { hole: null })).hole, []);
});

test('a solve that was not accurate enough says so first, with its bound, and what was measured apart', () => {
  const share = (exploitability) => said(notSolved(plannedRow(), 'accuracy', { ...POSTFLOP, exploitability, stopped: 'target' }));
  assert.match(share(0.0062), /정확도 기준에 이르지 못해 값을 내지 않았습니다\. 기준은 착취 가능성 0\.5% 이하입니다\.\n.*착취 가능성 0\.620%/);
  // Over the bound and rounded to it, and under it.
  assert.match(share(0.005004), /착취 가능성 0\.500% 초과\(/);
  assert.match(share(null), /착취 가능성 —\(/);
  const under = said({ ...solvedRow(), measured: { ...POSTFLOP, exploitability: 0.004996 } });
  assert.match(under, /착취 가능성 0\.500%\(/);
  assert.equal(CONVERGED_SHARE, 0.005);
  const gain = (maxGainBb) => said(notSolved(plannedRow({ street: 'preflop', kind: 'pushfold' }), 'accuracy', { ...PUSHFOLD, maxGainBb }));
  // A push/fold solve can miss its bound with a small gain: it did not converge. It is not said to be over anything.
  assert.match(gain(0.0095), /기준은 풀이가 수렴하고 이득이 0\.01BB 이하인 것입니다\.\n.*최대 0\.0095BB · /);
  assert.doesNotMatch(gain(0.0095), /초과|넘/);
  assert.match(gain(0.010001), /최대 0\.0100BB 초과 · /);
  assert.match(gain(0.0213), /최대 0\.0213BB · /);
  assert.equal(GAIN_CLAIM_BB, 0.01);
});

test('a push/fold decision shows the chips that were played beside the stacks that were solved', () => {
  const measured = { ...PUSHFOLD, model: { ...PUSHFOLD.model, kind: 'independent-seats', maxIn: 3 }, stacks: { played: [2002, 2003, 4000, 10000], bb: 400, solved: [501, 501, 1000, 2500], rounded: true, tied: true } };
  const row = { ...pushedRow({ loss: 0.5, chosen: 'call', best: 'fold', action: 'call', toCallBb: 4.0075 }), measured };
  const text = said(row);
  assert.ok(text.includes('스택(빅 블라인드 400칩): UTG 2,002칩 → 푼 스택 5.01BB · BTN 2,003칩 → 푼 스택 5.01BB · SB 4,000칩 → 푼 스택 10.00BB · BB 10,000칩 → 푼 스택 25.00BB'), text);
  assert.match(text, /0\.01BB로 반올림했습니다/);
  assert.match(text, /서로 다른 두 스택이 같아졌습니다/);
  assert.match(text, /좌석 독립 근사 \+ 팟 최대 3인/);
  // What was done there can be a call, for less than the stack.
  assert.match(text, /내 행동: 콜 4\.01BB\n고른 행동 콜 4\.01BB → 값이 가장 높은 행동 폴드\./);
  const exact = said(pushedRow({ loss: 0.5, best: 'allin' }));
  assert.doesNotMatch(exact, /반올림/);
  assert.match(exact, /BTN\/SB 1,000칩 → 푼 스택 10\.00BB · BB 2,000칩 → 푼 스택 20\.00BB/);
  assert.match(exact, /고른 행동 폴드 → 값이 가장 높은 행동 올인\./);
  assert.match(exact, /푼 게임: 정확한 2인 표 · /);
  // Of the three-seat table the record holds no error bound, and none is made up.
  const triple = said({ ...pushedRow(), measured: { ...PUSHFOLD, model: { ...PUSHFOLD.model, kind: 'table-triple', maxIn: 3 } } });
  assert.match(triple, /푼 게임: 표본으로 만든 3인 올인 표 · /);
  assert.doesNotMatch(triple, /표준오차/);
  // One that was not solved, or whose record holds no value: the stacks go with the measure.
  assert.match(said(notSolved(plannedRow({ street: 'preflop', kind: 'pushfold' }), 'accuracy', measured)), /푼 스택 5\.01BB/);
  assert.doesNotMatch(said(notSolved(plannedRow({ street: 'preflop', kind: 'pushfold' }), 'deadline')), /푼 스택|푼 게임/);
});

test('the seats of a push/fold solve are called as the engine calls them, in the order they act', () => {
  for (let n = 2; n <= 9; n += 1) {
    const labels = positionsOf({ button: 0, seats: Array.from({ length: n }, (_, k) => ({ playerId: `p${k}` })) });
    // Heads-up the button acts first; else the seat after the blinds.
    const order = n === 2 ? ['p0', 'p1'] : Array.from({ length: n }, (_, k) => `p${(k + 3) % n}`);
    const stacks = { played: order.map(() => 1000), bb: 100, solved: order.map(() => 1000), rounded: false, tied: false };
    const line = analysisDecisionView({ ...pushedRow(), measured: { ...PUSHFOLD, stacks } }).solved.find((text) => text.startsWith('스택'));
    assert.deepEqual(line.slice(line.indexOf(': ') + 2).split(' · ').map((part) => part.split(' 1,000칩')[0]), order.map((pid) => labels[pid]), String(n));
  }
});

test('an action reads as it was played: a bet after a check, a raise over one, and before the flop always a raise', () => {
  const label = (fields) => analysisRowLabel(excluded('ante', { hand: 2, ...fields }));
  assert.equal(label({ street: 'flop', action: 'raise', toCallBb: 0, toBb: 3.333 }), '핸드 2 · 플랍 · 벳 3.33BB');
  assert.equal(label({ street: 'river', action: 'raise', toCallBb: 2, toBb: 8 }), '핸드 2 · 리버 · 레이즈 8BB까지');
  assert.equal(label({ street: 'preflop', action: 'raise', toCallBb: 0, toBb: 4 }), '핸드 2 · 프리플랍 · 레이즈 4BB까지');
  assert.deepEqual(['fold', 'check'].map((action) => label({ action })), ['핸드 2 · 턴 · 폴드', '핸드 2 · 턴 · 체크']);
  assert.equal(label({ action: 'call', toCallBb: 1.5 }), '핸드 2 · 턴 · 콜 1.5BB');
});

test('only a postflop decision with a value leads to the played hand of the lab', () => {
  assert.deepEqual([solvedRow(), solvedRow({ outside: true }), solvedRow({ compared: 1 }), pushedRow(), excluded('ante'), rarely('line-not-reached'), plannedRow()].map((row) => analysisDecisionView(row).inHand), [true, true, true, false, false, false, false]);
});

test('a run says how far it is, and how it ended for every way a run ends', () => {
  const run = { id: 'flop-1', gameId: GAME, state: 'running', code: null, done: 3, total: 10, current: { id: '4:9', street: 'flop', kind: 'postflop' } };
  assert.equal(analysisRunLine(run), '분석 중 · 결정 3/10개 · 지금 플랍 결정을 풀고 있습니다');
  assert.match(analysisRunLine({ ...run, current: { id: '4:0', street: 'preflop', kind: 'pushfold' } }), / · 지금 프리플랍 결정을 풀고 있습니다$/);
  assert.equal(analysisRunLine({ ...run, done: 10, current: null }), '분석 중 · 결정 10/10개', 'a run is over when it is said to be');
  assert.match(analysisRunLine({ ...run, state: 'done' }), /^분석이 끝났습니다\. 결정 3\/10개까지 기록했습니다\. "결과 보기"를 누르세요\.$/);
  const ends = ['USER', 'REPLACED', 'CLOSED', 'GRID_LOCKED', 'STUDY_BUSY', 'LAB_STUCK', 'LAB_ANALYSIS_UNWRITTEN', 'LAB_FAILED'].map((code) => analysisRunLine({ ...run, state: code.startsWith('LAB_') ? 'failed' : 'stopped', code }));
  assert.equal(new Set(ends).size, ends.length);
  for (const line of ends) assert.doesNotMatch(line, /undefined|끝났습니다/);
  assert.equal(analysisRunLine(null), '');
});

test('the refusals of an analysis have words of their own, the lab\'s others keep theirs', () => {
  const codes = ['LAB_ANALYSIS_UNSUPPORTED', 'LAB_ANALYSIS_TOO_LARGE', 'LAB_ANALYSIS_NEWER', 'LAB_ANALYSIS_CORRUPT', 'LAB_ANALYSIS_UNAVAILABLE', 'LAB_OCCUPIED', 'LAB_NOT_FOUND', 'REPLAY_LIMIT_EXCEEDED', 'REPLAY_UNSUPPORTED'];
  assert.equal(new Set(codes.map(analysisError)).size, codes.length);
  for (const code of codes) assert.doesNotMatch(analysisError(code), /스팟|요청을 처리하지 못했습니다/, code);
  for (const code of ['GRID_LOCKED', 'STUDY_BUSY', 'LOCKED', 'LAB_BUSY', 'CONNECTION', 'LAB_RECORD_FAILED']) assert.equal(analysisError(code), format.labError(code), code);
  assert.ok(analysisError('LAB_ANALYSIS_TOO_LARGE').includes(ANALYSIS_LIMITS.rows.toLocaleString('en-US')));
});

test('a game reads by its day, and by its name where there is none; the merged view says what its sum leaves out', () => {
  const savedAt = new Date(2026, 11, 5, 12).toISOString();
  assert.equal(analysisGameLabel({ gameId: GAME, savedAt, seatCount: 6, completedHandCount: 48 }), '2026-12-05 · 6인 · 48핸드');
  assert.equal(analysisGameLabel({ gameId: GAME, savedAt: null, seatCount: null, completedHandCount: null }), '게임 12345678');
  const games = [['ok', savedAt], ['ok', null], ['outdated', null], ['newer', null], ['corrupt', null], ['corrupt', null], ['unavailable', null]].map(([state, at]) => ({ gameId: GAME, state, savedAt: at }));
  const view = analysisMergedView({ games, unread: 3 });
  assert.equal(view.head, '합친 토너먼트 2개. 분석을 저장하지 않은 토너먼트는 들어 있지 않습니다.');
  assert.deepEqual(view.left, ['다른 규칙으로 푼 기록 1개는 합계에 들어 있지 않습니다.', '더 새 버전의 기록 1개는 합계에 들어 있지 않습니다.', '손상된 기록 2개는 합계에 들어 있지 않습니다.', '읽지 못한 기록 1개는 합계에 들어 있지 않습니다.', '한도 때문에 열지 않은 기록 3개는 합계에 들어 있지 않습니다.']);
  assert.deepEqual(view.games.map(({ text }) => text), ['2026-12-05', '게임 12345678', '게임 12345678 · 다른 규칙으로 푼 기록', '게임 12345678 · 더 새 버전의 기록', '게임 12345678 · 손상된 기록', '게임 12345678 · 손상된 기록', '게임 12345678 · 읽지 못한 기록']);
  assert.deepEqual(analysisMergedView({ games: [], unread: 0 }), { head: '합친 토너먼트 0개. 분석을 저장하지 않은 토너먼트는 들어 있지 않습니다.', left: [], games: [] });
});

test('what is said beside every value: estimated ranges, a simplified and approximate game, another tree, and what it does not enter', () => {
  const all = format.ANALYSIS_BOUNDS_KO.join('\n');
  // Of the streets with later decisions only: a push/fold seat decides once, so nothing of its own comes after it.
  assert.equal(format.ANALYSIS_BOUNDS_KO.filter((text) => text.includes('거의 하지 않는 행동의 손실은 크기가 불확실합니다')).length, 1);
  assert.ok(format.ANALYSIS_BOUNDS_KO.find((text) => text.includes('거의 하지 않는 행동')).startsWith('플랍·턴·리버: '));
  for (const part of [/추정한 것/, /정해 둔 벳 크기/, /올인하거나 폴드하고, 그 뒤는 앞의 올인에 콜하거나 폴드/, /셋까지만/, /근사 균형/, /0\.7BB까지 달랐습니다/, /상대의 실제 패는 .*쓰지 않습니다/, /점수·목표·복습·학습 효과 평가·플레이 리포트/]) assert.match(all, part);
  assert.match(format.ANALYSIS_HONESTY_KO, /GTO 정답·실제 수익·실력을 증명하지 않으며/);
  // The push/fold game estimates no range: neither the source nor the honesty line says so of it.
  assert.doesNotMatch(format.ANALYSIS_SOURCE_KO, /추정/);
  assert.match(format.ANALYSIS_HONESTY_KO, /플랍·턴·리버는 추정 레인지/);
});

test('the link of the play record names a tournament, and nothing that is no game id', () => {
  const entry = (query) => format.readLabEntry({ href: `http://127.0.0.1:1/lab.html${query}#token=t` });
  assert.equal(entry(`?analysis=${GAME}`).analysis, GAME);
  assert.deepEqual([entry(`?analysis=${GAME}`).game, entry(`?analysis=${GAME}`).hand], [null, null]);
  for (const query of ['', '?analysis=', '?analysis=x', `?analysis=${GAME.replace('4333', '1333')}`, `?analysis=${GAME}x`, `?game=${GAME}&hand=1`]) assert.equal(entry(query).analysis, null, query);
});
