// #413 PR-B1: the chip-EV push/fold game — spec validation, nodes, and the settlement of every end state.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PushFoldError, buildGame, contributions, settle, validateSpec,
} from '../training/pushfold/pf-game.js';

const spec = (over) => ({ players: 2, sb: 50, bb: 100, ante: 0, stacks: [1000, 1000], ...over });
const near = (actual, expected, label) => {
  assert.ok(Math.abs(actual - expected) <= 1e-9 * Math.max(1, Math.abs(expected)), `${label}: ${actual} vs ${expected}`);
};
const nearAll = (actual, expected, label) => {
  assert.equal(actual.length, expected.length, label);
  expected.forEach((value, i) => near(actual[i], value, `${label}[${i}]`));
};
const invalid = (over, what) => assert.throws(
  () => validateSpec(spec(over)),
  (error) => error instanceof PushFoldError && error.code === 'PF_SPEC_INVALID',
  what,
);

test('a three-way tie of 1000 chip stacks with a 100 chip ante pays exact thirds', () => {
  const game = buildGame({
    players: 3, sb: 50, bb: 100, ante: 100, stacks: [1000, 1000, 1000],
  });
  const nets = settle(game, 0b111, [0, 0, 0]);
  assert.equal(nets[0], 200 / 6);
  assert.equal(nets[1], 200 / 6);
  assert.equal(nets[2], -400 / 6);
});

test('spec validation: whole chips, sane blinds and caps (B2a lifted the live-stack and seat-count limits)', () => {
  assert.doesNotThrow(() => validateSpec(spec()));
  assert.doesNotThrow(() => validateSpec(spec({ ante: 0 })), 'ante 0 is a valid spec');
  assert.doesNotThrow(() => validateSpec(spec({ players: 3, stacks: [1000, 1000, 1000], ante: 100 })));
  assert.doesNotThrow(() => validateSpec(spec({ stacks: [75, 1000] })), 'a short small blind is allowed since B2a');
  assert.doesNotThrow(() => validateSpec(spec({ stacks: [1000, 100] })), 'a big blind stack equal to the blind is a forced all-in');
  assert.doesNotThrow(() => validateSpec(spec({ stacks: [1000, 200], ante: 100 })), 'the ante leaves 100 live: a forced all-in');
  invalid({ stacks: [0, 1000] }, 'a seat without chips');
  invalid({ stacks: [1000, 1000.5] }, 'fractional chips');
  invalid({ stacks: [1000] }, 'wrong stack count');
  invalid({ stacks: [1000, 1000, 1000] }, 'a third stack for two players'); // not silently ignored
  assert.equal(validateSpec(spec({ sb: 5e8, bb: 1e9, stacks: [2 ** 39, 2 ** 39] })).stacks.length, 2, 'a stack sum of exactly 2^40 is allowed');
  invalid({ sb: 5e8, bb: 1e9, stacks: [2 ** 39 + 1, 2 ** 39] }, 'one chip above the 2^40 cap');
  assert.doesNotThrow(() => validateSpec(spec({ players: 4, stacks: [1000, 1000, 1000, 1000] })), 'the game is defined up to nine seats');
  invalid({ players: 10, stacks: new Array(10).fill(1000) }, 'ten players');
  invalid({ players: 1, stacks: [1000] }, 'one player');
  invalid({ sb: 100 }, 'sb must be below bb');
  invalid({ sb: 0 }, 'sb must be positive');
  invalid({ ante: -1 }, 'negative ante');
  invalid({ sb: 5e8, bb: 1e9, stacks: [2 ** 40, 2 ** 40] }, 'the stack sum is capped at 2^40');
  invalid({ stacks: [100001, 1000] }, 'a stack above 1000 big blinds');
  invalid({ stacks: [4000, , ] }, 'a sparse stack list is a spec error, not a TypeError'); // eslint-disable-line no-sparse-arrays
  assert.equal(validateSpec(spec({ stacks: [100000, 100000] })).stacks[0], 100000, 'exactly 1000 big blinds is allowed');
  invalid({ maxIterations: 25.5 }, 'maxIterations must be an integer');
  invalid({ maxIterations: 0 }, 'maxIterations must be at least one');
  invalid({ gainTarget: 0.02 }, 'a gain target above 0.01 BB cannot certify the issue limit');
  invalid({ gainTarget: 0 }, 'a gain target must be positive');
  assert.deepEqual(
    { gainTarget: validateSpec(spec()).gainTarget, maxIterations: validateSpec(spec()).maxIterations },
    { gainTarget: 0.009, maxIterations: 3000 },
    'defaults',
  );
});

test('the decision nodes of two and three seats', () => {
  const hu = buildGame(spec());
  assert.deepEqual(hu.nodes.map((n) => [n.key, n.seat, n.history]), [['0:', 0, ''], ['1:1', 1, '1']]);
  const three = buildGame(spec({ players: 3, stacks: [1000, 1000, 1000] }));
  assert.deepEqual(
    three.nodes.map((n) => n.key),
    ['0:', '1:0', '1:1', '2:01', '2:10', '2:11'],
    'seat 2 has no node after two folds',
  );
  assert.equal(hu.terminals.length, 3);
  assert.equal(three.terminals.length, 7, 'eight bit patterns minus the big blind "in" with nobody before');
  assert.deepEqual(hu.posted, [50, 100]);
  assert.deepEqual(three.posted, [0, 50, 100]);
});

test('the big blind ante is dead money: the call price is the live stack, not the stack', () => {
  // d1: blinds 50/100, ante 100, stacks [1000, 1500]: the BB has 1,400 live and must match the 1,000 shove.
  const game = buildGame(spec({ ante: 100, stacks: [1000, 1500] }));
  assert.deepEqual(contributions(game, 0b11), [1000, 1000]);
  nearAll(settle(game, 0b11, [1, 0]), [-1000, 1000], 'the BB wins: pot 2,100, BB put 1,000 live and 100 ante');
  nearAll(settle(game, 0b11, [0, 1]), [1100, -1100], 'the SB wins');
  nearAll(settle(game, 0b11, [0, 0]), [50, -50], 'a tie splits the ante');
  // d1: blinds 50/100, ante 100, stacks [500, 1000]: the BB owes 400 more, 600 chips in all with the ante.
  const short = buildGame(spec({ ante: 100, stacks: [500, 1000] }));
  const cont = contributions(short, 0b11);
  assert.deepEqual(cont, [500, 500]);
  assert.equal(cont[1] - short.posted[1], 400);
  nearAll(settle(short, 0b11, [0, 1]), [600, -600], 'the SB wins 600');
});

test('folded blinds and the uncalled part of a shove', () => {
  const hu = buildGame(spec({ ante: 20, stacks: [1000, 1000] }));
  nearAll(settle(hu, 0b00, [0, 0]), [-50, 50], 'SB folds: the BB wins the small blind');
  // The SB shoves 1,000, the BB folds: the SB wins the big blind and the ante.
  nearAll(settle(hu, 0b01, [0, 1]), [120, -120], 'shove, fold');
  const three = buildGame(spec({ players: 3, stacks: [1000, 1000, 1000], ante: 0 }));
  nearAll(settle(three, 0b000, [0, 0, 0]), [0, -50, 50], 'everyone folds to the big blind');
  nearAll(settle(three, 0b001, [0, 1, 2]), [150, -50, -100], 'the button shoves and both blinds fold');
});

test('three seats: layers, eligibility and the dead ante', () => {
  // sb 50, bb 100, ante 100; live stacks [1500, 800, 1100]; everyone in, SB > BB > BTN.
  const game = buildGame(spec({ players: 3, ante: 100, stacks: [1500, 800, 1200] }));
  assert.deepEqual(game.live, [1500, 800, 1100]);
  assert.deepEqual(contributions(game, 0b111), [1500, 800, 1100]);
  // Main pot 2,500 (SB), side pot 600 (BB beats the button), 400 returned to the button.
  nearAll(settle(game, 0b111, [2, 0, 1]), [-1100, 1700, -600], 'SB > BB > BTN');
  // A folded hand that ranks first takes nothing: the BB folds with a rank-0 hand.
  const folded = buildGame(spec({ players: 3, ante: 100, stacks: [1000, 1000, 1500] }));
  // BTN shoves 1,000, SB calls, BB folds (posted 100 + ante 100): the pot is 2,200.
  nearAll(settle(folded, 0b011, [1, 2, 0]), [1200, -1000, -200], 'BTN wins, the BB folded with the best hand');
  nearAll(settle(folded, 0b011, [2, 1, 0]), [-1000, 1200, -200], 'SB wins');
  nearAll(settle(folded, 0b011, [1, 1, 0]), [100, 100, -200], 'a tie between the two callers');
});

test('fractional shares are exact to rounding, at small and at large stacks', () => {
  const small = buildGame(spec({ players: 3, sb: 50, bb: 100, ante: 1, stacks: [101, 101, 102] }));
  const tie = settle(small, 0b111, [0, 0, 0]);
  nearAll(tie, [1 / 3, 1 / 3, -2 / 3], 'three-way tie');
  assert.ok(Math.abs(tie[0] + tie[1] + tie[2]) <= 1e-9 * 304, 'the sum is zero up to the pot scale');
  const large = buildGame(spec({ players: 3, sb: 50, bb: 100, ante: 1, stacks: [99999, 99999, 100000] }));
  nearAll(settle(large, 0b111, [0, 0, 0]), [1 / 3, 1 / 3, -2 / 3], 'three-way tie at 1000 big blinds');
});

test('chips are conserved and every layer has someone to win it', () => {
  const stackSets = [[160, 160], [150, 900], [1000, 1000], [3000, 700], [800, 5200]];
  for (const stacks of stackSets) {
    for (const ante of [0, 5, 40]) {
      const game = buildGame(spec({ ante, stacks }));
      for (const t of game.terminals) {
        for (const ranks of [[0, 1], [1, 0], [0, 0]]) {
          const nets = settle(game, t.bits, ranks);
          near(nets.reduce((a, b) => a + b, 0), 0, `HU ${stacks} ante ${ante} bits ${t.bits}`);
        }
      }
    }
  }
  const stackTriples = [[160, 160, 160], [150, 900, 400], [3000, 700, 1200], [700, 3000, 1200], [1200, 700, 3000]];
  const orders = [[0, 0, 0], [0, 0, 1], [0, 1, 2], [2, 1, 0], [1, 0, 2], [1, 0, 0], [0, 2, 1]];
  for (const stacks of stackTriples) {
    for (const ante of [0, 5, 40]) {
      const game = buildGame(spec({ players: 3, ante, stacks }));
      for (const t of game.terminals) {
        const cont = contributions(game, t.bits);
        t.ins.forEach((seat) => assert.ok(cont[seat] > game.posted[seat], `the caller ${seat} puts in more than the blind`));
        for (const ranks of orders) {
          const nets = settle(game, t.bits, ranks);
          near(nets.reduce((a, b) => a + b, 0), 0, `3p ${stacks} ante ${ante} bits ${t.bits}`);
          // A seat that folded loses exactly what it put in, whatever the ranks say.
          [0, 1, 2].filter((s) => !t.ins.includes(s)).forEach((s) => {
            if (t.ins.length > 0) near(nets[s], -(cont[s] + (s === 2 ? ante : 0)), `folded seat ${s}`);
          });
        }
      }
    }
  }
});

test('nodes and end states are labelled by who is in, and a game that breaks the invariant is not settled silently', () => {
  const three = buildGame(spec({ players: 3, stacks: [1000, 1000, 1000] }));
  for (const node of three.nodes) {
    for (let j = 0; j < node.seat; j += 1) assert.equal(Number(node.history[j]), (node.prefix >> j) & 1, `${node.key} bit ${j}`);
    assert.equal(node.history.length, node.seat);
  }
  assert.deepEqual(three.nodes.map((n) => n.prefix), [0, 0, 1, 2, 1, 3], 'keys 0:, 1:0, 1:1, 2:01, 2:10, 2:11');
  assert.deepEqual(buildGame(spec()).terminals.map((t) => t.bits), [0, 1, 3]);
  assert.deepEqual(three.terminals.map((t) => t.bits), [0, 1, 2, 3, 5, 6, 7]);
  assert.throws(() => validateSpec(null), (e) => e instanceof PushFoldError && e.code === 'PF_SPEC_INVALID');
  assert.throws(() => validateSpec(undefined), (e) => e instanceof PushFoldError && e.code === 'PF_SPEC_INVALID');
  // A showdown cannot be settled without ranks.
  assert.throws(() => settle(buildGame(spec()), 0b11), TypeError);
  // A big blind that could not be matched would leave a pot layer nobody can win: refused, not settled.
  const broken = { ...buildGame(spec()), live: [40, 1000] };
  assert.throws(() => settle(broken, 0b01, [0, 0]), (e) => e instanceof PushFoldError && e.code === 'PF_INTERNAL');
});

test('a showdown needs one rank per seat', () => {
  const game = buildGame(spec());
  assert.throws(() => settle(game, 0b11, [0]), TypeError);
  assert.throws(() => settle(game, 0b11, [0, 1, 2]), TypeError);
  assert.deepEqual(Array.from(settle(game, 0b11, [0, 1])), [1000, -1000]);
  // A hole or a non-number is not a rank: it must not decide who wins (a hole used to pay -1000 to both seats).
  const sparse = new Array(2);
  sparse[0] = 0;
  assert.throws(() => settle(game, 0b11, sparse), TypeError, 'a rank missing at one seat');
  assert.throws(() => settle(game, 0b11, ['0', '1']), TypeError, 'text ranks');
  assert.throws(() => settle(game, 0b11, [0, Number.NaN]), TypeError, 'a NaN rank');
  assert.deepEqual(Array.from(settle(game, 0b11, new Uint8Array([1, 0]))), [-1000, 1000], 'a typed array is fine');
});
