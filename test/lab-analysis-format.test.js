// The words of the analysis of a finished tournament on the solver lab page (#545 PR-B; server/drill-public/lab-format.js),
// against rows and sums the record module itself makes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as format from '../server/drill-public/lab-format.js';
import { ANALYSIS_LIMITS, ANALYSIS_REASONS, LEAK_AXES, NOT_SOLVED_CAUSES, RARE_DETAILS, leaksOf, totalsOf } from '../training/solver/analysis-record.js';
import { CONVERGED_SHARE } from '../training/solver/solution.js';
import { GAIN_CLAIM_BB } from '../training/pushfold/pf-lab-job.js';
import { positionsOf } from '../engine/positions.js';
import { SNG_50_30_20 } from './helpers/lab-analysis-page.mjs';
import { FLAT, ICM, LINEAR, PAID, POSTFLOP, PUSHFOLD, WTA, notSolved, plannedRow, pushedRow, solvedRow, unsolvedRow } from './helpers/lab-analysis-rows.mjs';

const { analysisCauseRows, analysisDecisionView, analysisError, analysisGameLabel, analysisLeakRows, analysisMergedView, analysisOrder, analysisOutcome, analysisReasonRows, analysisRowLabel, analysisRunLine,
  analysisSummaryView } = format;
const GAME = '12345678-3333-4333-8333-333333333333';
const summary = (rows, extra = {}) => analysisSummaryView({ totals: totalsOf(rows), ...extra });
const excluded = (reason, extra = {}) => plannedRow({ status: 'excluded', reason, ...extra });
const rarely = (detail, extra = {}) => ({ ...plannedRow(extra), status: 'excluded', reason: 'rarely-played', detail, side: 'chip', measured: POSTFLOP });
const said = (row) => { const view = analysisDecisionView(row); return [view.title, view.situation, view.played, ...view.result, ...view.solved].join('\n'); };

test('a summary says how many of all decisions have a value and how many of those had nothing to compare, zero included', () => {
  const rows = [solvedRow({ loss: 1.5, best: 'bet' }), pushedRow({ loss: 0.25, best: 'allin' }), solvedRow({ loss: 9, outside: true }), solvedRow({ compared: 1 }), excluded('multiway'), plannedRow(), notSolved(plannedRow(), 'deadline')];
  const view = summary(rows, { unreadableHands: 2, causes: analysisCauseRows(rows) });
  assert.equal(view.head, '전체 7개 결정 가운데 지원 4개(이 기록에서 값이 나온 결정). 그 가운데 레인지 안인데 견줄 행동이 없던 결정은 1개입니다.');
  assert.equal(view.loss, '합계에 든 결정 2개의 손실: 칩 EV 손실 1.75BB · $EV 손실 1.75BB · 전체 상금의 1.75% (승자 독식이라 두 값이 같습니다).');
  assert.deepEqual(view.lines, ['레인지 밖 가상 비교 1개는 합계에 넣지 않았습니다(견줄 행동이 없던 것도 여기에 셉니다).', '이 기록에 아직 결과가 없는 결정이 1개 있습니다. 이 게임을 고르고 "분석 시작"을 누르면 이어서 합니다.',
    '풀이 결과가 없는 결정이 1개 있습니다: 시한 안에 풀지 못함(다시 하면 풀릴 수 있습니다) 1개.', '읽지 못한 핸드 2개의 결정은 전체 수에 들어 있지 않습니다.']);
  // Several games: they are started one by one, and why each was not solved is said in its own.
  const merged = summary(rows, { merged: true });
  assert.equal(merged.lines[0], '전체 상금의 비율은 토너먼트마다 그 상금 전체를 100%로 본 손실의 합입니다.');
  assert.match(merged.lines[2], /분석은 게임마다 따로 시작합니다\.$/);
  assert.equal(merged.lines[3], '풀이 결과가 없는 결정이 1개 있습니다.');
  // None of the kinds: the zero that matters is said all the same, and no line of what is not there.
  const plain = summary([solvedRow({ loss: 0 })]);
  assert.deepEqual(plain, { head: '전체 1개 결정 가운데 지원 1개(이 기록에서 값이 나온 결정). 그 가운데 레인지 안인데 견줄 행동이 없던 결정은 0개입니다.', loss: '합계에 든 결정 1개의 손실: 칩 EV 손실 0BB · $EV 손실 0BB · 전체 상금의 0% (승자 독식이라 두 값이 같습니다).', lines: [] });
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
  const axes = format.analysisAxes(LEAK_AXES);
  assert.deepEqual(axes.map(({ name }) => name), Object.keys(LEAK_AXES));
  assert.equal(new Set(axes.map(({ label }) => label)).size, axes.length);
  for (const { name, names } of axes) assert.deepEqual(names === null ? null : Object.keys(names).sort(), LEAK_AXES[name].names === null ? null : [...LEAK_AXES[name].names].sort(), name);
  // The sums are divided by the axes they have. (A page that was loaded before the prizes takes the six there were from the list itself.)
  assert.deepEqual(format.analysisAxes({ hand: [], street: [] }).map(({ name }) => name), ['street', 'hand']);
  assert.deepEqual(Object.keys(format.ANALYSIS_AXES), Object.keys(LEAK_AXES).filter((name) => name !== 'pressure'));
  for (const words of [format.ANALYSIS_REASON_LABELS, format.ANALYSIS_CAUSE_LABELS, ...axes.map(({ names }) => names ?? {})]) assert.equal(new Set(Object.values(words)).size, Object.values(words).length);
  const details = RARE_DETAILS.map((detail) => said(rarely(detail)));
  assert.equal(new Set(details.map((text) => text.split('\n')[4])).size, RARE_DETAILS.length);
  // The two that come out the same however often they are tried are told so, the others are not.
  assert.deepEqual(NOT_SOLVED_CAUSES.filter((cause) => format.ANALYSIS_CAUSE_LABELS[cause].includes('다시 해도 같습니다')), ['accuracy', 'too-large']);
});

test('the reasons are listed by how many there are, then in the order of the list; the causes in theirs', () => {
  const rows = [excluded('ante'), excluded('stack-range'), excluded('stack-range'), excluded('multiway'), solvedRow(), notSolved(plannedRow(), 'failed'), notSolved(plannedRow(), 'memory'), notSolved(plannedRow(), 'failed'), plannedRow()];
  assert.deepEqual(analysisReasonRows(totalsOf(rows)).map(({ reason, count }) => [reason, count]), [['stack-range', 2], ['multiway', 1], ['ante', 1]]);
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
  // The lab has a solver for a deeper table before the flop, which the analysis does not ask: that is the reason, not that there is none.
  assert.match(words['stack-range'], /프리플랍에서 5~25BB 밖인 좌석이 있음\(더 깊은 판의 프리플랍 풀이는 아직 분석에 잇지 않음\)/);
  assert.equal(format.analysisOutcome(excluded('stack-range', { street: 'preflop' })), '프리플랍은 모든 좌석이 5~25BB일 때만 분석함(더 깊은 판의 풀이는 아직 분석에 잇지 않음)');
  for (const street of ['flop', 'turn', 'river']) assert.equal(format.analysisOutcome(excluded('stack-range', { street })), '스택이나 팟이 플랍부터 푸는 범위 밖', street);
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
  assert.match(text, /서로 다른 두 스택이 같아졌습니다\./);
  // The two that are one may be what is left to play for: the big blind's once its ante is in.
  const ante = said({ ...row, shown: { ...row.shown, anteBb: 1 }, measured: { ...measured, stacks: { played: [4002, 5200, 4403], bb: 400, solved: [1001, 1300, 1101], rounded: true, tied: true } } });
  assert.match(ante, /서로 다른 두 스택이 같아졌습니다\(BB는 앤티를 낸 뒤의 스택으로도 견줍니다\)\./);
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

test('a game reads by when it was last saved, to the minute, and by its name where there is none; the merged view says what its sum leaves out', () => {
  const savedAt = new Date(2026, 11, 5, 9, 7).toISOString();
  assert.equal(analysisGameLabel({ gameId: GAME, savedAt, seatCount: 6, completedHandCount: 48 }), '2026-12-05 09:07 · 6인 · 48핸드');
  assert.equal(analysisGameLabel({ gameId: GAME, savedAt: null, seatCount: null, completedHandCount: null }), '게임 12345678');
  const games = [['ok', savedAt], ['ok', null], ['outdated', null], ['newer', null], ['corrupt', null], ['corrupt', null], ['unavailable', null]].map(([state, at]) => ({ gameId: GAME, state, savedAt: at }));
  const view = analysisMergedView({ games, unread: 3 });
  assert.equal(view.head, '합친 토너먼트 2개. 분석을 저장하지 않은 토너먼트는 들어 있지 않습니다.');
  assert.deepEqual(view.left, ['다른 규칙으로 푼 기록 1개는 합계에 들어 있지 않습니다.', '더 새 버전의 기록 1개는 합계에 들어 있지 않습니다.', '손상된 기록 2개는 합계에 들어 있지 않습니다.', '읽지 못한 기록 1개는 합계에 들어 있지 않습니다.', '한도 때문에 열지 않은 기록 3개는 합계에 들어 있지 않습니다.']);
  assert.deepEqual(view.games.map(({ text }) => text), ['2026-12-05 09:07', '게임 12345678', '게임 12345678 · 다른 규칙으로 푼 기록', '게임 12345678 · 더 새 버전의 기록', '게임 12345678 · 손상된 기록', '게임 12345678 · 손상된 기록', '게임 12345678 · 읽지 못한 기록']);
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

// ---- the prizes (#545 PR-C) ------------------------------------------------------------------------------------------------
// `old`, of a service of before them: what it says of its rows is what it always said.

test('a sum says what it is of the whole prize pool, in the units it was put on record in', () => {
  const of = (...pools) => summary(pools.map((pool) => solvedRow({ prizes: ICM, loss: 0.4, prize: 0, pool, best: 'bet' }))).loss;
  const none = '(결정마다 반올림한 값의 합입니다. 0으로 반올림된 손실이 있었습니다)';
  for (const [pools, words] of [[[0], '$EV 손실 0BB · 전체 상금의 0%.'], [[1], `$EV 손실 0BB${none} · 전체 상금의 0.01% 미만.`], [[999_999], `$EV 손실 0BB${none} · 전체 상금의 0.01% 미만.`],
    [[1_000_000], `$EV 손실 0BB${none} · 전체 상금의 0.01%.`], [[400_000, 599_999], `$EV 손실 0BB${none} · 전체 상금의 0.01% 미만.`], [[600_000, 400_000], `$EV 손실 0BB${none} · 전체 상금의 0.01%.`]]) assert.ok(of(...pools).endsWith(words), `${pools}: ${of(...pools)}`);
  // Losses at two blinds: the big blinds are added as they are, and so are the parts of the pool.
  const two = summary([solvedRow({ prizes: ICM, loss: 1, prize: 0.6, pool: 60_000_000, best: 'bet' }), solvedRow({ prizes: ICM, loss: 1, prize: 0.6, pool: 240_000_000, best: 'bet' })]).loss;
  assert.equal(two, '합계에 든 결정 2개의 손실: 칩 EV 손실 2BB · $EV 손실 1.2BB · 전체 상금의 3.00%.');
  // That the two are the same number is said where every counted decision was played for the first place alone.
  for (const [rows, same] of [[[solvedRow({ loss: 1, best: 'bet' })], true], [[solvedRow({ loss: 1, best: 'bet' }), solvedRow({ prizes: LINEAR, loss: 1, prize: 0.2, best: 'bet' })], false], [[solvedRow({ prizes: LINEAR, loss: 1, prize: 0.2, best: 'bet' })], false],
    [[solvedRow({ prizes: FLAT, loss: 1, prize: 0, best: 'bet' })], false], [[solvedRow({ loss: 1, best: 'bet' }), solvedRow({ prizes: ICM, loss: 9, prize: 9, best: 'bet', outside: true })], true]]) assert.equal(/승자 독식이라 두 값이 같습니다/.test(summary(rows).loss), same);
  // Nothing on record of a hand of equal prizes was lost: no word of a rounding.
  assert.ok(summary([solvedRow({ prizes: FLAT, loss: 1, prize: 0, best: 'bet' })]).loss.endsWith('$EV 손실 0BB · 전체 상금의 0%.'));
});

test('what a tournament was played for and where the host finished is one line, and is said to explain nothing', () => {
  const line = (shares, result) => summary([solvedRow()], { terms: { shares, result } }).lines[0];
  const end = ' 손실의 합이 실제 결과를 설명하지는 않습니다.';
  assert.equal(line(SNG_50_30_20, { place: 3, placeTo: 3, share: 0.2 }), `상금: 1위부터 50% · 30% · 20%. 실제 결과: 3위, 전체 상금의 20%.${end}`);
  assert.equal(line(SNG_50_30_20, { place: 2, placeTo: 3, share: 0.25 }), `상금: 1위부터 50% · 30% · 20%. 실제 결과: 2~3위 공동, 전체 상금의 25%.${end}`);
  assert.equal(line([10000], { place: 4, placeTo: 4, share: 0 }), `상금: 승자 독식. 실제 결과: 4위, 전체 상금의 0%.${end}`);
  // Four that began alike, three of them out in one hand: a third of the last place that is paid is no nothing.
  assert.equal(line([9999, 1], { place: 2, placeTo: 4, share: 1 / 30000 }), `상금: 1위부터 99.99% · 0.01%. 실제 결과: 2~4위 공동, 전체 상금의 0.01% 미만.${end}`);
  assert.equal(line([5555, 4445], null), `상금: 1위부터 55.55% · 44.45%. 실제 결과: 기록에 없습니다.${end}`);
  assert.deepEqual(summary([solvedRow()], { terms: null }).lines, []);
});

test('a decision that was solved twice says of each solve what was best, what was lost, how often it is taken and how well it was solved', () => {
  const row = solvedRow({ prizes: PAID, loss: 1.2, prize: 0.31, chosen: 'call', best: 'raise', action: 'call', toCallBb: 2, second: { best: 'fold' }, anteBb: 1 });
  const { result, solved, situation } = analysisDecisionView(row);
  assert.match(situation, / · BB 앤티 1BB · /);
  assert.deepEqual(result, ['칩 EV: 고른 행동 콜 2BB → 값이 가장 높은 행동 레이즈. 손실 1.2BB. 균형에서 고른 행동의 빈도 25.0% · 모형의 행동 3개 가운데 견준 것 2개.',
    '$EV: 고른 행동 콜 2BB → 값이 가장 높은 행동 폴드. 손실 0.31BB. 균형에서 고른 행동의 빈도 40.0% · 모형의 행동 3개 가운데 견준 것 2개.', '칩으로는 레이즈, $EV로는 폴드 쪽이 높습니다.']);
  assert.deepEqual(solved, ['칩 EV 풀이 — 푼 게임: 트리 표준 · 벳 33/75%, 레이즈 2회 · 착취 가능성 0.290%(그 거리를 시작할 때의 팟 대비) · 반복 120번. 푼 게임 전체의 수이고 이 결정의 오차가 아닙니다.',
    '$EV 풀이 — 같은 트리 · 착취 가능성 0.210%(두 사람의 이득을 저마다 거리 시작 팟의 자기 상금 가치로 나눈 것의 평균) · 반복 180번. 푼 게임 전체의 수이고 이 결정의 오차가 아닙니다.']);
  assert.equal(analysisOutcome(row), '칩 EV 손실 1.2BB · $EV 손실 0.31BB');
  // The same action is the best of both: nothing is said of two.
  const same = analysisDecisionView(solvedRow({ prizes: PAID, loss: 0, prize: 0 })).result;
  assert.equal(same.length, 2);
  for (const line of same) assert.match(line, /이 풀이에서 값이 가장 높은 행동을 골랐습니다: 체크\. 손실 0BB\./);
  // Before the flop: one model and one set of stacks, two gains.
  const push = analysisDecisionView(pushedRow({ prizes: PAID, loss: 0.5, prize: 0, pool: 1745, best: 'allin', second: { best: 'allin' } }));
  assert.match(push.result[1], /^\$EV: 고른 행동 폴드 → 값이 가장 높은 행동 올인\. 손실 0\.001BB 미만\./);
  assert.match(push.solved[0], /^칩 EV 풀이 — 푼 게임: 정확한 2인 표 · .*최대 0\.0040BB · 반복 25번/);
  assert.match(push.solved[1], /^\$EV 풀이 — 같은 모델 · 이득은 최대 0\.0060BB\(다투는 상금을 100%로 본 BB\) · 반복 40번/);
  assert.match(push.solved[2], /^스택\(/);
});

test('where one of the two solves has nothing to compare the action with, that solve says no best and no loss, and the decision is said to be out of the sum', () => {
  const none = '견줄 다른 행동이 없습니다.';
  for (const [compared, second, which, at] of [[2, 1, '($EV 풀이)', 1], [1, 2, '(칩 EV 풀이)', 0], [1, 1, '', null]]) {
    const row = solvedRow({ prizes: PAID, loss: 0, prize: 0, compared, second: { compared: second, best: 'bet' } });
    const { result } = analysisDecisionView(row);
    const lines = result.slice(0, 2);
    assert.deepEqual(lines.map((line) => line.includes(none)), at === null ? [true, true] : [at === 0, at === 1]);
    for (const line of lines.filter((text) => text.includes(none))) assert.doesNotMatch(line, /가장 높은|손실/);
    assert.doesNotMatch(result.join('\n'), /쪽이 높습니다/);
    assert.match(result.at(-1), /합계에 넣지 않습니다/);
    assert.equal(analysisOutcome(row), `견줄 행동 없음${which}`);
    // In the list it is where the sums have it: not among the counted.
    assert.deepEqual(analysisOrder([row, solvedRow({ hand: 9, at: 9 })]).valued.map(({ id }) => id), ['9:9', row.id]);
    assert.equal(analysisOutcome({ ...row, value: { ...row.value, outside: true } }), `견줄 행동 없음${which} · 레인지 밖`);
  }
});

test('where prize money follows the chips, or is the same for every place, the decision says which', () => {
  const linear = analysisDecisionView(solvedRow({ prizes: LINEAR, loss: 2, prize: 0.4, best: 'bet' })).result;
  assert.deepEqual(linear.slice(0, 3), ['고른 행동 체크 → 값이 가장 높은 행동 벳.', '칩 EV 손실 2BB · $EV 손실 0.4BB.', '이 자리에서 $EV의 변화는 칩에 비례합니다(다투는 상금은 전체의 20%).']);
  const flat = solvedRow({ prizes: FLAT, loss: 2, prize: 0, best: 'bet' });
  assert.deepEqual(analysisDecisionView(flat).result.slice(0, 3), ['고른 행동 체크 → 값이 가장 높은 행동 벳.', '칩 EV 손실 2BB.', '남은 상금이 모두 같아 $EV 손실이 없습니다.']);
  assert.equal(analysisOutcome(flat), '칩 EV 손실 2BB · $EV 손실 없음(남은 상금이 모두 같음)');
  // A loss of prizes that was rounded to nothing is there, and one of nothing is not.
  const small = (pool) => analysisOutcome(solvedRow({ prizes: LINEAR, loss: 0.001, prize: 0, pool, best: 'bet' }));
  assert.deepEqual([small(2), small(0)], ['칩 EV 손실 0.001BB · $EV 손실 0.001BB 미만', '칩 EV 손실 0.001BB · $EV 손실 0BB']);
  // Winner-take-all none of it is said.
  assert.doesNotMatch(said(solvedRow({ loss: 2, best: 'bet' })), /비례|남은 상금|\$EV 풀이/);
});

test('a decision that lacks one of its two solves says which, and what became of the other', () => {
  const lines = (cause, side, extra = {}) => analysisDecisionView(unsolvedRow(cause, { side, prizes: PAID, ...extra }));
  const reached = '칩 EV 풀이: 착취 가능성 0.290%로 끝났습니다.';
  for (const [cause, words] of [['deadline', '시한 안에 끝나지 않아 값을 내지 않았습니다.'], ['memory', '메모리가 모자라 풀지 못했습니다.'], ['failed', '풀이가 실패했습니다.'], ['accuracy', '정확도 기준에 이르지 못해 값을 내지 않았습니다. 기준은 착취 가능성 0.5% 이하입니다.'],
    ['line-not-reached', '모델에서는 이 라인이 거의 나오지 않아(이 보드에서 0.1% 미만) 견줄 전략이 없습니다.']]) {
    const second = lines(cause, 'prize');
    assert.deepEqual(second.result.slice(1, 3), [reached, `$EV 풀이: ${words}`], cause);
    const first = lines(cause, 'chip');
    assert.deepEqual(first.result.slice(1, 3), [`칩 EV 풀이: ${words}`, '$EV 풀이는 하지 않았습니다.'], cause);
    for (const { result } of [first, second]) assert.match(result.at(-1), /값이 없다는 것이 손실이 없다는 뜻은 아닙니다/);
    assert.equal(first.solved.some((line) => line.startsWith('$EV 풀이')), false, cause);
    assert.equal(second.solved.some((line) => line.startsWith('$EV 풀이 — ')), cause === 'accuracy' || cause === 'line-not-reached', cause);
  }
  // Which of the two missed the bound is said once, with the bound.
  assert.match(lines('accuracy', 'chip', { street: 'preflop', kind: 'pushfold' }).result[1], /^칩 EV 풀이: 정확도 기준에 이르지 못해 .*이득이 0\.01BB 이하/);
  for (const side of ['chip', 'prize']) assert.equal(said(unsolvedRow('accuracy', { side, prizes: PAID })).match(/정확도 기준에 이르지 못해/g).length, 1);
  const push = lines('hand-not-possible', 'prize', { street: 'preflop', kind: 'pushfold' });
  assert.deepEqual(push.result.slice(1, 3), ['칩 EV 풀이: 이득 최대 0.0040BB로 끝났습니다.', '$EV 풀이: 모델에서는 이 패를 들고 이 자리에 오는 일이 사실상 없습니다.']);
  // A decision with one solve is told as it always was.
  for (const prizes of [WTA, LINEAR, FLAT]) assert.doesNotMatch(said(unsolvedRow('deadline', { side: 'chip', prizes })), /EV 풀이/);
});

test('the list and the largest of a cell go by the loss of prize money, and then of chips', () => {
  const rows = [solvedRow({ hand: 1, at: 1, prizes: PAID, loss: 5, prize: 0.1, best: 'bet' }), solvedRow({ hand: 2, at: 1, prizes: PAID, loss: 0.2, prize: 0.4, best: 'bet' }), solvedRow({ hand: 3, at: 1, prizes: PAID, loss: 1, prize: 0.1, best: 'bet' }), solvedRow({ hand: 4, at: 1, prizes: PAID, loss: 5, prize: 0.1, best: 'bet' })];
  assert.deepEqual(analysisOrder(rows).valued.map(({ hand }) => hand), [2, 1, 4, 3]);
  assert.deepEqual(analysisLeakRows(leaksOf(rows), 'street', rows).map(({ loss, largest }) => [loss, largest]), [['칩 EV 손실 11.2BB · $EV 손실 0.7BB', { id: '2:1', text: '0.4BB' }]]);
  const none = [solvedRow({ at: 1, prizes: PAID, loss: 5, prize: 0, pool: 0, best: 'bet' })];
  assert.deepEqual(analysisLeakRows(leaksOf(none), 'shift', none).map(({ name, largest }) => [name, largest.text]), [['기록된 $EV 손실 없음(0.001BB 미만 포함)', '0BB']]);
  const pressed = [solvedRow({ prizes: ICM, seats: 4, paid: 3 }), solvedRow({ prizes: ICM, seats: 5, paid: 3 }), solvedRow({ prizes: PAID, seats: 3, paid: 3 }), solvedRow()];
  assert.deepEqual(analysisLeakRows(leaksOf(pressed), 'pressure', pressed).map(({ name }) => name), ['버블 전', '버블', '상금권', '승자 독식']);
});

test('the limits said of a view are those of what it shows', () => {
  const { ANALYSIS_ANTE_RANGES_KO: ante, ANALYSIS_BOUNDS_KO: always, ANALYSIS_UNIT_KO: unit } = format;
  const more = (rows, one = true) => { const all = format.analysisBounds({ totals: totalsOf(rows), ...(one ? { decisions: rows } : {}) }); assert.deepEqual(all.slice(0, always.length), [...always]); return all.slice(always.length); };
  const icm = (n) => `$EV 풀이를 따로 한 결정 ${n}개는 ICM으로 상금을 환산했습니다. 칩 비율로 순위 확률을 정하는 가정이고, 다음 핸드의 블라인드와 실력 차이는 넣지 않습니다.`;
  const projected = ['ante'];
  for (const one of [true, false]) {
    assert.deepEqual(more([solvedRow(), pushedRow(), excluded('ante'), plannedRow({ prizes: ICM, projected })], one), []);
    assert.deepEqual(more([solvedRow({ prizes: LINEAR }), solvedRow({ prizes: FLAT })], one), [unit], 'neither was solved for prizes');
    assert.deepEqual(more([solvedRow({ prizes: ICM }), pushedRow({ prizes: PAID }), solvedRow()], one), [unit, icm(2)]);
    assert.deepEqual(more([solvedRow({ projected }), pushedRow()], one), [ante]);
    // (The push/fold game has the ante in it: no range of a chart is used.)
    assert.deepEqual(more([pushedRow({ projected: ['rounded'] })], one), []);
  }
  // Without a value, how well it was solved is on screen: so is what that was solved with. The sums of several games hold none of it.
  const missed = [unsolvedRow('accuracy', { side: 'chip', prizes: ICM, projected }), unsolvedRow('accuracy', { side: 'prize' }), unsolvedRow('deadline', { side: 'prize' })];
  assert.deepEqual(more(missed), [icm(1), ante], 'the solve for prizes that ended is one; one that was never made or was cut short is none');
  assert.deepEqual(more(missed, false), []);
  assert.match(said(missed[0]), /레인지는 앤티 없는 기준표의 것입니다/);
  assert.doesNotMatch(said(unsolvedRow('deadline', { projected })), /기준표/);
});

test('the reasons of the ante and of the prizes say no more than is so now, and of a service of before them what was so of it', () => {
  // (Which of the two said it is told by what is said: a row and the sums of before the prizes do not have their fields.)
  const before = ({ prizes: _prizes, side: _side, ...row }) => row;
  const words = (reason, old = false) => analysisOutcome(old ? before(excluded(reason)) : excluded(reason));
  assert.match(words('ante'), /100%로 정하지 않은 게임의 푸시\/폴드/);
  assert.match(words('payouts'), /\$EV 풀이를 만들 수 없음/);
  assert.deepEqual([words('ante', true), words('payouts', true)], ['앤티가 있는 핸드', '여러 순위에 상금이 있는 토너먼트']);
  const rows = [excluded('ante'), excluded('payouts'), excluded('multiway')];
  assert.deepEqual(analysisReasonRows(totalsOf(rows)).map(({ reason, label }) => [reason, label]).sort(), ['ante', 'multiway', 'payouts'].map((name) => [name, format.ANALYSIS_REASON_LABELS[name]]));
  const { by: _by, lossPool: _pool, anteRanges: _ante, ...sums } = totalsOf(rows);
  assert.deepEqual(analysisReasonRows(sums).map(({ reason, label }) => [reason, label]).sort(), [['ante', '앤티가 있는 핸드'], ['multiway', '플랍을 세 명 이상이 봄'], ['payouts', '여러 순위에 상금이 있는 토너먼트']]);
  assert.match(analysisDecisionView(before(excluded('ante'))).result[0], /^값 없음 — 앤티가 있는 핸드\.$/);
  for (const reason of ANALYSIS_REASONS.filter((name) => name !== 'ante' && name !== 'payouts')) assert.equal(words(reason, true), words(reason), reason);
});

test('a loss under a hundredth is said in the thousandths it is on record in: half a hundredth is not a whole one (#596)', () => {
  for (const [loss, text] of [[0.005, '0.005BB'], [0.009, '0.009BB'], [0.001, '0.001BB'], [0, '0BB'], [0.01, '0.01BB'], [0.014, '0.01BB'], [1.25, '1.25BB']]) {
    const row = solvedRow({ hand: 1, at: 1, loss, best: 'bet' });
    const { loss: summed } = analysisSummaryView({ totals: totalsOf([row]) });
    assert.ok(summed.includes(`칩 EV 손실 ${text} · $EV 손실 ${text}`), summed);
    const [cell] = analysisLeakRows(leaksOf([row]), 'street', [row]);
    assert.equal(cell.loss, `칩 EV 손실 ${text} · $EV 손실 ${text}`);
    if (loss > 0) assert.ok(analysisDecisionView(row).result.some((line) => line.includes(`${text}`)), analysisDecisionView(row).result.join('\n'));
  }
  // (One that is less than the thousandths of the record is still said to be that.)
  assert.equal(analysisOutcome(solvedRow({ loss: 0.0004, chosen: 'check', best: 'bet' })), '칩 EV 손실 0.001BB 미만 · $EV 손실 0.001BB 미만');
});
