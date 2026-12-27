// An opponent seat's observed tendencies (issue 487 PR-C, design §4.7): counted from the public actions of the host's
// replay of each finished hand and nothing else — no hole card, no showdown, no reason or note, no identity. Postflop, per
// street: facing a bet (fold, call, raise), checked to (check, bet), first to act (check, bet), heads-up and in all.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OBSERVED_RULE, observeTendency, tendencyView, wilson } from '../training/exploit/observed.js';

const STACKS = { user: 1000, p1: 1000, p2: 1000 };
const row = (playerId, action, street, extra = {}) => ({ playerId, action, street, ...extra });
/** A replay DTO as tools/replay-library.js projects it, with the fields that carry cards and words. */
function replay(actions, { stacks = STACKS, holes = null } = {}) {
  return {
    schemaVersion: 1, reveal: 'all', handNo: 1, button: 'user', blinds: [5, 10], board: ['2c', '7d', '9h', '3s', '4c'],
    folded: [], allIn: [], startStacks: { ...stacks }, endStacks: { ...stacks }, posts: [], uncalledReturns: {},
    holes: holes ?? { user: ['As', 'Ad'], p1: ['Kh', 'Kc'], p2: ['Qh', 'Qc'] },
    showdown: { reveals: [{ playerId: 'p1', cards: ['Kh', 'Kc'], handName: 'Pair' }], mucks: [] },
    pots: [], actions,
  };
}
const PRE = [row('user', 'raise', 'preflop', { amount: 30 }), row('p1', 'call', 'preflop', { amount: 30 }), row('p2', 'fold', 'preflop')];

test('situations: first to act, checked to, facing a bet; heads-up once the third seat folded', () => {
  const hand = replay([...PRE,
    row('p1', 'check', 'flop'), row('user', 'raise', 'flop', { amount: 40 }), row('p1', 'call', 'flop', { amount: 40 }),
    row('p1', 'raise', 'turn', { amount: 60 }), row('user', 'call', 'turn', { amount: 60 }),
    row('user', 'check', 'river'), row('p1', 'check', 'river')]);
  // (On the river p1 is checked to: the host acted first there.)
  const seen = observeTendency([hand], 'p1');
  assert.equal(seen.hands, 1);
  assert.equal(seen.skipped, 0);
  assert.deepEqual(seen.streets.flop.first.headsUp, { n: 1, actions: { check: 1, bet: 0 } });
  assert.deepEqual(seen.streets.flop.facing.headsUp, { n: 1, actions: { fold: 0, call: 1, raise: 0 } });
  assert.deepEqual(seen.streets.turn.first.all, { n: 1, actions: { check: 0, bet: 1 } });
  assert.deepEqual(seen.streets.river.checkedTo.headsUp, { n: 1, actions: { check: 1, bet: 0 } });
  assert.deepEqual(seen.streets.river.first.all, { n: 0, actions: { check: 0, bet: 0 } });
});

test('multiway counts go to "all" only; preflop and forced actions are not counted', () => {
  const hand = replay([row('user', 'call', 'preflop', { amount: 10 }), row('p1', 'call', 'preflop', { amount: 10 }), row('p2', 'check', 'preflop'),
    row('p2', 'raise', 'flop', { amount: 20 }), row('user', 'call', 'flop', { amount: 20 }), row('p1', 'fold', 'flop', { forced: true }),
    row('p2', 'check', 'turn'), row('user', 'check', 'turn'),
    row('p2', 'raise', 'river', { amount: 50 }), row('user', 'fold', 'river')]);
  const p2 = observeTendency([hand], 'p2');
  assert.deepEqual(p2.streets.flop.first, { headsUp: { n: 0, actions: { check: 0, bet: 0 } }, all: { n: 1, actions: { check: 0, bet: 1 } } });
  // p1's forced fold left two: p2's turn and river actions are heads-up.
  assert.deepEqual(p2.streets.turn.first.headsUp, { n: 1, actions: { check: 1, bet: 0 } });
  assert.deepEqual(p2.streets.river.first.headsUp, { n: 1, actions: { check: 0, bet: 1 } });
  const p1 = observeTendency([hand], 'p1');
  for (const street of ['flop', 'turn', 'river']) for (const kind of ['facing', 'checkedTo', 'first']) assert.equal(p1.streets[street][kind].all.n, 0);
});

test('a hand whose actions do not fit their situation is skipped whole; a seat not dealt in is not counted', () => {
  const odd = replay([...PRE, row('p1', 'check', 'flop'), row('user', 'raise', 'flop', { amount: 40 }), row('p1', 'check', 'flop')]);
  const noStreet = replay([...PRE, { playerId: 'p1', action: 'check' }]);
  const fine = replay([...PRE, row('p1', 'check', 'flop'), row('user', 'check', 'flop')]);
  const seen = observeTendency([odd, noStreet, fine], 'p1');
  assert.equal(seen.hands, 1);
  assert.equal(seen.skipped, 2);
  assert.equal(seen.streets.flop.first.all.n, 1);
  const absent = observeTendency([replay([row('user', 'raise', 'flop', { amount: 10 })], { stacks: { user: 1000, p2: 1000 } })], 'p1');
  assert.equal(absent.hands, 0);
  assert.equal(absent.skipped, 0);
});

test('a row of a seat not dealt in, or of one that folded, does not fit: the hand is skipped; so is a replay of another shape', () => {
  // p9 was not dealt in; p2 folded before the flop and then acts on it.
  const stranger = replay([...PRE, row('p9', 'check', 'flop'), row('p1', 'check', 'flop')]);
  const ghost = replay([...PRE, row('p2', 'check', 'flop'), row('p1', 'check', 'flop')]);
  const seen = observeTendency([stranger, ghost], 'p1');
  assert.deepEqual([seen.hands, seen.skipped, seen.streets.flop.first.all.n, seen.streets.flop.checkedTo.all.n], [0, 2, 0, 0]);
  // No seats dealt in, or no rows, as a list: not read as a hand of none.
  for (const shape of [{ ...replay([]), startStacks: null }, { ...replay([]), actions: null }]) {
    assert.deepEqual([observeTendency([shape], 'p1').hands, observeTendency([shape], 'p1').skipped], [0, 1]);
  }
});

test('a fold where a check was there to make, by any seat, is no situation: the hand is skipped; a forced fold only takes the seat out', () => {
  const three = [row('user', 'call', 'preflop', { amount: 10 }), row('p1', 'call', 'preflop', { amount: 10 }), row('p2', 'check', 'preflop')];
  // p1 folds with no bet to face, then p2 checks: p2's check is neither first nor after checks only.
  const odd = replay([...three, row('p1', 'fold', 'flop'), row('p2', 'check', 'flop'), row('user', 'check', 'flop')]);
  assert.deepEqual([observeTendency([odd], 'p2').skipped, observeTendency([odd], 'p2').hands], [1, 0]);
  assert.equal(observeTendency([odd], 'user').skipped, 1, 'whoever is observed');
  // The same fold, forced (time ran out): p1 is gone, and p2 acts first, heads-up.
  const forced = replay([...three, row('p1', 'fold', 'flop', { forced: true }), row('p2', 'check', 'flop'), row('user', 'check', 'flop')]);
  const p2 = observeTendency([forced], 'p2');
  assert.deepEqual([p2.skipped, p2.hands], [0, 1]);
  assert.deepEqual(p2.streets.flop.first.headsUp, { n: 1, actions: { check: 1, bet: 0 } });
  // A forced check is a check: the next seat is checked to.
  const checked = replay([...PRE, row('p1', 'check', 'flop', { forced: true }), row('user', 'check', 'flop')]);
  assert.deepEqual(observeTendency([checked], 'user').streets.flop.checkedTo.headsUp, { n: 1, actions: { check: 1, bet: 0 } });
  assert.equal(observeTendency([checked], 'p1').streets.flop.first.all.n, 0, 'a forced action is no sample');
});

test('reads nothing but the seats dealt in and the public action rows (an access-detecting proxy)', () => {
  const allowedTop = new Set(['startStacks', 'actions']);
  const allowedRow = new Set(['playerId', 'action', 'street', 'forced']);
  const watched = (object, allowed, where) => new Proxy(object, {
    get(target, key) {
      if (typeof key === 'string' && !allowed.has(key)) throw new Error(`${where}.${key} was read`);
      return Reflect.get(target, key);
    },
    has(target, key) { if (typeof key === 'string' && !allowed.has(key)) throw new Error(`${where}.${key} was asked`); return Reflect.has(target, key); },
    ownKeys() { throw new Error(`${where}'s keys were listed`); },
  });
  const hand = replay([...PRE, row('p1', 'check', 'flop', { reason: 'a model\'s words', note: 'n', reasonKind: 'model' }), row('user', 'raise', 'flop', { amount: 40 }), row('p1', 'fold', 'flop')]);
  const proxied = watched({ ...hand, actions: hand.actions.map((one, i) => watched(one, allowedRow, `actions[${i}]`)) }, allowedTop, 'replay');
  const seen = observeTendency([proxied], 'p1');
  assert.deepEqual(seen.streets.flop.facing.headsUp.actions, { fold: 1, call: 0, raise: 0 });
});

test('the same counts with every seat\'s cards, the showdown and the words removed', () => {
  const actions = [...PRE, row('p1', 'check', 'flop', { reason: 'r', note: 'n' }), row('user', 'raise', 'flop', { amount: 40 }), row('p1', 'call', 'flop'),
    row('p1', 'check', 'turn'), row('user', 'check', 'turn'), row('p1', 'raise', 'river', { amount: 100 }), row('user', 'call', 'river')];
  const full = replay(actions);
  const bare = replay(actions.map(({ reason, note, ...rest }) => rest), { holes: {} });
  delete bare.showdown;
  delete bare.holes;
  const a = JSON.stringify(tendencyView(observeTendency([full, full], 'p1')));
  const b = JSON.stringify(tendencyView(observeTendency([bare, bare], 'p1')));
  assert.equal(a, b);
});

test('Wilson 95% intervals, and nothing for no sample', () => {
  const { low, high } = wilson(5, 20);
  // (z = 1.96: p = 0.25, centre (0.25 + 0.09604) / 1.19208, half 1.96 sqrt(0.009375 + 0.0024010) / 1.19208.)
  assert.ok(Math.abs(low - 0.111860) < 1e-6 && Math.abs(high - 0.468705) < 1e-6, `${low} ${high}`);
  assert.deepEqual(wilson(0, 0), null);
  const all = wilson(20, 20);
  assert.ok(Math.abs(all.high - 1) < 1e-12 && Math.abs(all.low - 0.838870) < 1e-6, `${all.low} ${all.high}`);
  assert.equal(OBSERVED_RULE.minSample, 20);
  // Within [0, 1] where the formula's rounding would step out of it (k = 0 and k = n).
  for (let n = 1; n <= 200; n += 1) {
    assert.ok(wilson(0, n).low >= 0 && Object.is(wilson(0, n).low, Math.abs(wilson(0, n).low)), `0 of ${n}`);
    assert.ok(wilson(n, n).high <= 1, `${n} of ${n}`);
  }
});

test('the view: per action k, share and interval, rounded; the rule it used', () => {
  const hands = Array.from({ length: 4 }, () => replay([...PRE, row('p1', 'check', 'flop'), row('user', 'raise', 'flop', { amount: 40 }), row('p1', 'fold', 'flop')]));
  hands.push(replay([...PRE, row('p1', 'check', 'flop'), row('user', 'raise', 'flop', { amount: 40 }), row('p1', 'call', 'flop')]));
  const view = tendencyView(observeTendency(hands, 'p1'));
  assert.deepEqual(Object.keys(view).sort(), ['hands', 'rule', 'skipped', 'streets']);
  assert.deepEqual(view.rule, { minSample: 20, z: 1.96, interval: 'wilson' });
  const facing = view.streets.flop.facing.headsUp;
  assert.equal(facing.n, 5);
  assert.deepEqual(Object.keys(facing.actions), ['fold', 'call', 'raise']);
  assert.deepEqual(facing.actions.fold, { k: 4, share: 0.8, low: Math.round(wilson(4, 5).low * 1e6) / 1e6, high: Math.round(wilson(4, 5).high * 1e6) / 1e6 });
  assert.deepEqual(view.streets.turn.facing.all, { n: 0, actions: { fold: { k: 0, share: null, low: null, high: null }, call: { k: 0, share: null, low: null, high: null }, raise: { k: 0, share: null, low: null, high: null } } });
});

test('a hand is counted once whatever seats of its game are chosen, in hands or in skipped; their samples are pooled', () => {
  const both = [replay([...PRE, row('p1', 'check', 'flop'), row('user', 'raise', 'flop', { amount: 10 }), row('p1', 'call', 'flop', { amount: 10 })])];
  const pooled = observeTendency(both, ['p1', 'user']);
  assert.deepEqual([pooled.hands, pooled.skipped], [1, 0]);
  assert.equal(pooled.streets.flop.first.all.n, 1, 'p1 first');
  assert.equal(pooled.streets.flop.checkedTo.all.n, 1, 'the host checked to');
  assert.equal(pooled.streets.flop.facing.all.n, 1, 'p1 facing the bet');
  // The same seat twice is one seat.
  assert.deepEqual(observeTendency(both, ['p1', 'p1']).streets, observeTendency(both, 'p1').streets);
  // A hand whose rows do not fit is skipped once; a hand none of the chosen seats was dealt in is in neither.
  const odd = replay([...PRE, row('p1', 'call', 'flop')]);
  assert.deepEqual([observeTendency([odd], ['p1', 'user']).skipped, observeTendency([odd], ['p1', 'user']).hands], [1, 0]);
  assert.deepEqual([observeTendency(both, ['p9', 'p8']).hands, observeTendency(both, ['p9', 'p8']).skipped], [0, 0]);
});
