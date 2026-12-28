// The words and numbers of locks set by hand and of observed tendencies on the lab page (#487 PR-C design 4.7–4.8):
// what a locked decision says of itself (by where the lock came from), the inputs a lock starts from and is sent with, and
// how an observed tendency fills them, or why it does not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { botNodeLine, labError, LAB_LOCK_FULL_KO, LAB_LOCK_HONESTY_KO, LAB_LOCK_NODES, lockFrequencies, lockPercents, manualNodeLine, manualSummaryLines, situationOf, tendencyFill, tendencyRows,
  TENDENCY_MIN } from '../server/drill-public/lab-format.js';
import { LOCK_LIMITS } from '../training/solver/locks.js';

test('a decision locked by hand says so, with the reach its frequencies were of, and nothing of a bot', () => {
  const node = { locked: true, sizes: { mapped: 3, unmapped: 0, p50: 0.1, p90: 0.2, max: 0.3 } };
  const manual = manualNodeLine(node, 120);
  assert.equal(manual, '직접 정한 고정입니다: 강도 순으로 채워 블러프가 없습니다. 빈도는 반복 120회 풀이의 도달 기준입니다.');
  assert.doesNotMatch(manual, /봇|옮긴|오차/);
  assert.match(manualNodeLine(node, null), /고정할 때 풀이의 도달 기준/);
  assert.equal(manualNodeLine({ locked: false }, 120), '');
  // The bot's line is the bot's.
  assert.match(botNodeLine(node), /^봇의 결정입니다/);
  assert.match(LAB_LOCK_HONESTY_KO, /블러프가 없고/);
  assert.match(LAB_LOCK_HONESTY_KO, /상대가 바뀌면 손해일 수 있습니다/);
});

test('an exact best response to locks says its value and that it exploits; anything else says nothing', () => {
  const lines = manualSummaryLines({ method: 'best-response', hero: 1, value: 1.234 }, ['BTN', 'BB']);
  assert.deepEqual(lines, ['한쪽의 결정을 모두 고정해 다른 쪽(BB)의 정확한 최적 대응을 풀었습니다.', '최적 대응 값: 쌍당 1.23BB', '최적 대응은 착취 전략이라 상대가 바뀌면 손해일 수 있습니다.']);
  // Without the positions: which side, by who acts first.
  assert.match(manualSummaryLines({ method: 'best-response', hero: 1, value: 1 })[0], /다른 쪽\(나중에 행동하는 쪽\)/);
  assert.match(manualSummaryLines({ method: 'best-response', hero: 0, value: 1 })[0], /다른 쪽\(먼저 행동하는 쪽\)/);
  assert.deepEqual(manualSummaryLines({ value: 1, gain: 1 }), []);
  assert.deepEqual(manualSummaryLines(null), []);
});

test('a lock starts at the node\'s overall frequencies, one decimal, summing to exactly 100.0 (largest remainder)', () => {
  assert.deepEqual(lockPercents([1 / 3, 1 / 3, 1 / 3]), [33.4, 33.3, 33.3]);
  assert.deepEqual(lockPercents([0.1234, 0.8766]), [12.3, 87.7]);
  assert.deepEqual(lockPercents([0.0004, 0.0004, 0.9992]), [0.1, 0, 99.9]);
  for (let k = 0; k < 200; k += 1) {
    const raw = Array.from({ length: 2 + (k % 5) }, (_, a) => ((k * 7919 + a * 104729) % 1000) / 1000);
    const percents = lockPercents(raw);
    if (percents === null) continue;
    assert.equal(Math.round(percents.reduce((sum, x) => sum + x, 0) * 10), 1000, `${raw}`);
    assert.ok(percents.every((x) => Math.round(x * 10) === x * 10));
  }
  assert.equal(lockPercents(null), null);
  assert.equal(lockPercents([0, 0]), null);
  assert.equal(lockPercents([0.5, -0.1]), null, 'a share below 0');
  assert.equal(lockPercents([NaN, 1]), null, 'a share of no number');
});

test('a lock is sent with the percentages divided by their sum, which must be 100 within 0.05', () => {
  const sent = lockFrequencies(['33.3', '33.3', '33.4']);
  assert.ok(Math.abs(sent.frequencies.reduce((sum, x) => sum + x, 0) - 1) <= 1e-12);
  assert.ok(lockFrequencies(['50.04', '50']).frequencies);
  assert.match(lockFrequencies(['50.06', '50']).error, /합이 100%/);
  const short = lockFrequencies(['33.33', '33.33', '33.33']).frequencies;
  assert.ok(short, '99.99 is within the slack');
  assert.ok(Math.abs(short.reduce((sum, x) => sum + x, 0) - 1) <= 1e-12, 'and is sent divided by its sum');
  assert.match(lockFrequencies(['33.3', '33.3', '33.3']).error, /합이 100%/);
  assert.match(lockFrequencies(['', '100']).error, /0에서 100/);
  assert.match(lockFrequencies(['-1', '101']).error, /0에서 100/);
  assert.deepEqual(lockFrequencies([100, 0]).frequencies, [1, 0]);
});

const cell = (n, shares) => ({ n, actions: Object.fromEntries(Object.entries(shares).map(([kind, share]) => [kind, { k: Math.round(share * n), share, low: 0, high: 1 }])) });
const tendency = (street, situation, headsUp, all) => ({ streets: { [street]: { [situation]: { headsUp, all } } } });

test('which situation a decision is: facing a bet, the first of its street, or checked to', () => {
  assert.equal(situationOf({ toCall: 5 }, [0]), 'facing');
  assert.equal(situationOf({ toCall: 0 }, []), 'first');
  assert.equal(situationOf({ toCall: 0 }, [0, 0, 'Ah']), 'first');
  assert.equal(situationOf({ toCall: 0 }, [0]), 'checkedTo');
});

test('a fill uses the heads-up count when it has the sample, else all of them, else nothing, and spreads bets over the sizes', () => {
  const facing = { street: 'river', toCall: 10, actions: [{ kind: 'fold' }, { kind: 'call' }, { kind: 'raise', to: 40 }, { kind: 'allin', to: 100 }] };
  const shares = { fold: 0.3, call: 0.5, raise: 0.2 };
  const headsUp = tendencyFill(tendency('river', 'facing', cell(TENDENCY_MIN, shares), cell(40, { fold: 1, call: 0, raise: 0 })), facing, [1]);
  assert.deepEqual([headsUp.scope, headsUp.percents], ['headsUp', [30, 50, 10, 10]]);
  const all = tendencyFill(tendency('river', 'facing', cell(TENDENCY_MIN - 1, shares), cell(TENDENCY_MIN, shares)), facing, [1]);
  assert.deepEqual([all.scope, all.percents], ['all', [30, 50, 10, 10]]);
  const few = tendencyFill(tendency('river', 'facing', cell(19, shares), cell(19, shares)), facing, [1]);
  assert.match(few.error, /20번보다 적어\(헤즈업 19번, 전체 19번\)/);
  assert.match(tendencyFill({ streets: {} }, facing, [1]).error, /관측이 없습니다/);
  // A share with no action to go to: a raise facing an all-in, a check facing a bet.
  const allIn = { street: 'river', toCall: 90, actions: [{ kind: 'fold' }, { kind: 'call' }] };
  assert.match(tendencyFill(tendency('river', 'facing', cell(30, shares), cell(30, shares)), allIn, [1]).error, /레이즈가 갈 행동이 이 노드에 없어/);
  const noCall = { street: 'river', toCall: 90, actions: [{ kind: 'fold' }, { kind: 'allin', to: 100 }] };
  assert.match(tendencyFill(tendency('river', 'facing', cell(30, shares), cell(30, shares)), noCall, [1]).error, /콜이 갈 행동이 이 노드에 없어/);
  // First to act: checks and bets, the bet's share over the bet sizes.
  const first = { street: 'turn', toCall: 0, actions: [{ kind: 'check' }, { kind: 'bet', to: 5 }, { kind: 'bet', to: 10 }] };
  assert.deepEqual(tendencyFill(tendency('turn', 'first', cell(25, { check: 0.6, bet: 0.4 }), cell(25, { check: 0.6, bet: 0.4 })), first, []).percents, [60, 20, 20]);
});

test('observed rows say the sample, the scope and the interval, and mark a sample under the rule', () => {
  const rows = tendencyRows(tendency('flop', 'facing', cell(5, { fold: 0.2, call: 0.8, raise: 0 }), cell(25, { fold: 0.4, call: 0.4, raise: 0.2 })));
  assert.deepEqual(rows.map((row) => [row.street, row.situation, row.scope, row.n, row.low]), [['플랍', '베팅을 마주함', '헤즈업', 5, true], ['플랍', '베팅을 마주함', '멀티웨이 포함', 25, false]]);
  assert.match(rows[1].actions, /폴드 40%\(0%–100%\)/);
  // A cell of no sample: a dash for each action, no share and no interval.
  const none = { n: 0, actions: { check: { k: 0, share: null, low: null, high: null }, bet: { k: 0, share: null, low: null, high: null } } };
  assert.equal(tendencyRows(tendency('turn', 'first', none, none))[0].actions, '체크 — · 벳 —');
});

test('the page\'s limit of locks is the lab\'s, and says itself (c3)', () => {
  // (The page cannot import the solver: the number is its own, kept to the lab's here. A solve that holds as many offers no
  // other lock, which the route would refuse for its form: astra c3.)
  assert.equal(LAB_LOCK_NODES, LOCK_LIMITS.nodes);
  assert.equal(LAB_LOCK_FULL_KO, '고정은 노드 64개까지입니다. 이 노드를 고정하려면 다른 고정을 먼저 풀어 주세요.');
});

test('every reason a lock or a tendency is refused for has its own words', () => {
  for (const [code, reason, words] of [['LAB_SPEC_INVALID', 'lock-bot', /봇 공략 풀이/], ['LAB_SPEC_INVALID', 'lock-spot', /턴·리버/], ['LAB_SPEC_INVALID', 'locks', /합이 100%/],
    ['LAB_SPEC_INVALID', 'lock-blocking', /막혀/], ['LAB_SPEC_INVALID', 'lock-unreached', /오는 패가 없어/], ['LAB_STALE', 'lock-basis', /그사이 바뀌었습니다/],
    ['LAB_TOO_LARGE', 'locks', /64개/], ['LAB_SPEC_INVALID', 'tendency', /좌석이나 게임/], ['LAB_SPEC_INVALID', 'tendency-seat', /상대 좌석만/],
    ['LAB_SPEC_INVALID', 'tendency-running', /진행 중/], ['LAB_TOO_LARGE', 'tendency-size', /너무 커서/]]) {
    assert.match(labError(code, { code, reason }), words, `${code} ${reason}`);
  }
});
