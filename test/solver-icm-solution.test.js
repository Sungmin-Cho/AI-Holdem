// What the lab says of a tournament spot's decisions (#445 PR-C): the values of a hand's actions and the share of a gap,
// in prize-equivalent big blinds, read by training/solver/solution.js. The expectations are computed here: the end stacks
// of every seat at each terminal from the chips the subgame moves, priced by every finishing order (Malmuth-Harville),
// the opponent on the solve's average strategy and the hand itself on its own (in its range) or its best line (outside).
// Nothing of training/solver/icm-table.js is used to compute them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cardInt } from '../shared/poker-eval.js';
import { createSolver } from '../training/solver/cfr.js';
import { icmModel } from '../training/solver/icm-table.js';
import { presetSpot } from '../training/solver/presets.js';
import { createSolution } from '../training/solver/solution.js';
import { normalizeSpec, prepareSpot } from '../training/solver/spot.js';
import { expectedAt, otherFoldsNow, solveIcm, worth } from './helpers/icm-oracle.mjs';
import { chartOf } from './helpers/solver-kernel-fixtures.mjs';
import { naiveLocate } from './helpers/solver-oracle.mjs';

const close = (actual, want, tolerance, what) => assert.ok(typeof actual === 'number' && Math.abs(actual - want) <= tolerance, `${what}: ${actual} against ${want}`);
// The display band of a share (solution.js DISPLAY_BANDS, written out): null when a share is this near an edge.
const EDGE = 1e-6;
const bandOf = (share) => (Math.abs(share - 0.01) <= EDGE || Math.abs(share - 0.05) <= EDGE ? null : share <= 0.01 ? 'close' : share <= 0.05 ? 'clear' : 'wide');
// A node's values are shown to the third decimal; a grade's share is not rounded.
const SHOWN = 5e-4 + 1e-9;

// A three-handed river: the button opened, the big blind called and both checked twice; the small blind has 20 of the
// 40 chips, the two players 10 each (7.5 behind). Ranges edited to one pair each.
const RIVER = normalizeSpec({ ...presetSpot({ seated: 3, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx',
  board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light', depth: 10, icm: { stacks: [10, 20, 10], payouts: 'sng-50-30-20' } }, chartOf).spec,
ranges: [{ QQ: 1 }, { JJ: 1 }] });

test('an all-in called with a hand outside the range: the prize value of winning against folding', () => {
  assert.deepEqual([RIVER.pot, RIVER.stack, RIVER.utility.stacks, RIVER.utility.seats], [5.5, 7.5, [7.5, 19.5, 7.5], [2, 0]]);
  const solved = solveIcm(RIVER, 1);
  // The big blind (player 0) goes all in at its first decision; the button holds aces, which beat every queen pair.
  const path = [2];
  const at = naiveLocate(solved, path, cardInt);
  assert.deepEqual([at.node.player, at.node.commit, at.node.actions.map((action) => action.kind)], [1, [7.5, 0], ['fold', 'call']]);
  const view = solved.solution.node(path, { side: 1, hand: ['As', 'Ah'] });
  assert.equal(view.hand.outside, true);
  // Calling: the button 5.5 + 15 = 20.5, the small blind 19.5, the big blind out third. Folding: 7.5, 19.5 and 13.
  const called = worth(RIVER, [20.5, 19.5, 0], 1);
  const folded = worth(RIVER, [7.5, 19.5, 13], 1);
  // By hand: called, the button wins the heads-up for first with 20.5 of 40 chips (5000 or 3000); folded, it is first
  // with 7.5 of 40, second after the small blind's or the big blind's win, third otherwise.
  const second = (19.5 / 40) * (7.5 / 20.5) + (13 / 40) * (7.5 / 27);
  const byHand = 40 * ((3000 + 2000 * 20.5 / 40) - (5000 * 7.5 / 40 + 3000 * second + 2000 * (1 - 7.5 / 40 - second))) / 10000;
  close(called - folded, byHand, 1e-9, 'by hand');
  close(view.hand.ev[0], 0, 1e-12, 'fold');
  close(view.hand.ev[1], called - folded, SHOWN, 'call');
  // A chip evaluator says 13 (the pot won), its offset only 11.329: neither is this.
  assert.ok(Math.abs(view.hand.ev[1] - 4.7755) < 1e-3);
  // The gap of a fold, of what the pot is worth here to the button: the big blind folding would leave the same stacks
  // as the call, so the share is one (a chip share would be 4.78 / 13).
  const graded = solved.solution.grade(path, { side: 1, hand: ['As', 'Ah'], action: 0, converged: true });
  assert.equal(graded.comparable, true);
  close(graded.exact.gapShare, (called - folded) / (otherFoldsNow(RIVER, 1, [7.5, 0]) - folded), 1e-12, 'gap share');
  close(graded.exact.gapShare, 1, 1e-12, 'one pot');
});

// A turn of six seats with a big-blind ante: the cutoff opened, the big blind called, the flop went bet a third and call.
const TURN = normalizeSpec({ ...presetSpot({ seated: 6, potType: 'srp', opener: 'CO', defender: 'BB', street: 'turn', flopLine: 'bet33-call',
  board: ['Kd', 'Qh', '8c', '5s'], tree: 'light', depth: 20, ante: 'bb', icm: { stacks: [30, 12, 20, 25, 9, 20], payouts: [5000, 3000, 2000] } }, chartOf).spec,
ranges: [{ AKs: 1, AKo: 0.5, '98s': 1, A5s: 0.75, JJ: 0.5 }, { AKo: 1, KQs: 1, JTs: 1, '76s': 0.5, QQ: 0.25 }] });

test('a turn of a tournament spot: every action of hands in and outside the range, through the river and later decisions', () => {
  const solved = solveIcm(TURN, 6);
  // (path, side, hands): the turn's first decision and the answer to a check and to a bet, a river after two checks, and
  // two decisions of a player who has put chips in on this street already (a raise faced after betting, and a river
  // after a bet and a call): the answer's offset is what folding there keeps, less than the street began with.
  const QUERIES = [
    [[], 0, [['Ah', 'Kh'], ['As', 'Kc'], ['9s', '8s'], ['Qc', 'Qd'], ['7c', '6c']]],
    [[0], 1, [['Js', 'Ts'], ['As', 'Kc'], ['9c', '9d'], ['Ac', 'Kh']]],
    [[1], 1, [['Ks', 'Qs'], ['7h', '6h'], ['Ac', 'Ks'], ['3c', '2c']]],
    [[0, 0, '2c'], 0, [['Ad', 'Ks'], ['As', 'Kc'], ['Jc', 'Jd'], ['Tc', 'Td']]],
    [[1, 2], 0, [['Ah', 'Kh'], ['9s', '8s'], ['Qc', 'Qd'], ['5c', '5d']]],
    [[1, 1, '2c'], 0, [['Ah', 'Kh'], ['Ad', 'Ks'], ['Qc', 'Qd'], ['5c', '5d']]],
  ];
  const committed = new Set();
  const banded = new Set();
  let outside = 0;
  let inside = 0;
  for (const [path, side, hands] of QUERIES) {
    for (const hand of hands) {
      const view = solved.solution.node(path, { side, hand });
      assert.equal(view.hand.reached, true, `${path} ${hand}`);
      if (view.commit[side] > 0) committed.add(String(path));
      const want = expectedAt(solved, path, side, hand);
      assert.equal(view.hand.outside === true, want.outside);
      if (want.outside) outside += 1; else inside += 1;
      want.ev.forEach((value, a) => close(view.hand.ev[a], value, SHOWN, `${path} ${hand} action ${a}`));
      // Every action's gap, unrounded, of the pot's worth to this player here.
      const best = Math.max(...want.ev);
      // (every action has a value here, so every grade is comparable). The band is of the share of what the pot is worth
      // to the player (a hand outside the range has none; nor has a solve not converged).
      want.ev.forEach((value, action) => {
        const graded = solved.solution.grade(path, { side, hand, action, converged: true });
        assert.equal(graded.comparable, true, `${path} ${hand} action ${action}`);
        const share = (best - value) / want.potValue;
        close(graded.exact.gapShare, share, 1e-6, `${path} ${hand} gap of ${action}`);
        // The gap and the best value in prize-equivalent big blinds, as shown (to the third decimal), and the best action.
        close(graded.gap, best - value, SHOWN, `${path} ${hand} gap in BB of ${action}`);
        close(graded.best, best, SHOWN, `${path} ${hand} best value`);
        if (want.ev.filter((other) => Math.abs(other - best) <= 1e-9).length === 1) assert.equal(graded.bestAction, want.ev.indexOf(best), `${path} ${hand} best action`);
        const band = want.outside ? null : bandOf(share);
        if (want.outside || band !== null) {
          assert.equal(graded.band, band, `${path} ${hand} band of ${action}`);
          if (band !== null) banded.add(band);
        }
        assert.equal(solved.solution.grade(path, { side, hand, action, converged: false }).band, null);
      });
    }
  }
  assert.deepEqual([outside, inside], [9, 16], 'both kinds of hand were asked about');
  assert.deepEqual([...committed], ['1,2', '1,1,2c'], 'decisions after chips went in on this street');
  assert.deepEqual([...banded].sort(), ['clear', 'close', 'wide'], 'every band was asked about');
  // Where the band is of what the pot is worth, not of the pot: folding 7h6h to a bet on the turn (action 0; the call is
  // its best action) is 'wide' at about 5.8% of the pot's worth to it, and would be 'clear' at 4.5% of the pot itself.
  const at = solved.solution.grade([1], { side: 1, hand: ['7h', '6h'], action: 0, converged: true });
  assert.equal(at.band, 'wide');
  const node = solved.solution.node([1], { side: 1, hand: ['7h', '6h'] });
  assert.ok(at.exact.gapShare * expectedAt(solved, [1], 1, ['7h', '6h']).potValue / node.pot <= 0.05, 'in chips the band would be clear');
});

test('the same spot in chips is answered as before, and a spot is answered with its own model only', () => {
  const { utility: _dropped, ...chips } = TURN;
  const spec = normalizeSpec(chips);
  const { tree, board, hands } = prepareSpot(spec);
  const solver = createSolver({ tree, board, hands });
  solver.iterate();
  assert.throws(() => createSolution({ spec, tree, solver, hands, utility: icmModel(TURN) }), { code: 'SOLVER_INTERNAL' });
  const icm = prepareSpot(TURN);
  const general = createSolver({ tree: icm.tree, board: icm.board, hands: icm.hands, utility: icmModel(TURN) });
  assert.throws(() => createSolution({ spec: TURN, tree: icm.tree, solver: general, hands: icm.hands }), { code: 'SOLVER_INTERNAL' });
  // In chips, a fold's gap is still a share of the pot at the node.
  const solution = createSolution({ spec, tree, solver, hands });
  const graded = solution.grade([1], { side: 1, hand: ['Ks', 'Qs'], action: 0, converged: true });
  close(graded.exact.gapShare * graded.node.pot, graded.gap, SHOWN, 'chip share');
  assert.ok(graded.gap > 0.01, 'a fold of king-queen to a bet gives something up');
});
