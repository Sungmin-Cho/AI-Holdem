// Reading a three-player solve (pure): what the average strategies say at one node.
//
// A path is an array of action indexes and dealt cards ("7h"), as for a heads-up solve (solution.js), and a node is reported
// with the same names, rounding and display rules. What differs: `alive` and `commit` are of three players, `opponents` lists the two
// others (one who has folded too: the hands that player can have held still take their cards out of the deck), and there is
// no grading.
//
// Everything is read from the solve that computes it: strategies(addresses) and valuesBelow(address, player, reaches) of
// threeway-split.js or of its worker threads. An answer is made of one state of the solve, or it is not given.
//
// Two rules keep apart what can be counted and what can be valued:
//   held       the hand is in the starting range, holds no card dealt since, and some pair of the others' hands can be dealt
//              with it. Every held hand counts: in the range, in how often each action is taken, in how often the line is
//              played. The mass of those pairs is exact where it is small (threeway-terminals.js exactMass)
//   valued     besides, that mass is not so small a share of the others' reaches that the rounding of the traversal's sums,
//              divided by it, shows (THREEWAY_VIEW). A hand below has no value here, and says so
//
// The value of an action is what the solve gives it when all three go on by their average strategies. Its zero is said by
// `evZero`:
//   'fold'    chips: folding now is exactly 0
//   'start'   a tournament spot: 0 is the start of the spot with the pot shared equally by the three, in prize-equivalent big
//             blinds; folding has a value like any other action (it moves with who wins the pot)
// No value carries an error bound: what each player could still gain is a number of the whole solve (threeway-split.js).
import { HAND_CLASSES, cardInt, cardStr } from '../../shared/poker-eval.js';
import { NODE } from './kernel-base.js';
import { handCards, handIndex } from './ranges.js';
import { SOLUTION_LIMITS } from './solution.js';
import { atLeast, createTerminals } from './threeway-terminals.js';
import { playersIn } from './threeway-tree.js';
import { hasSidePot, threewayModel } from './threeway-utility.js';
import { STREETS } from './tree.js';

export const THREEWAY_VIEW = Object.freeze({
  // The least share of the product P of the others' reaches that the pairs a hand can meet must have for the hand to be valued.
  // A hand that meets less than a ten-thousandth of the others' reaches has no value.
  //
  // A value is a sum over the ends below, divided by that mass. The sum is off by a part of P, however little the hand meets, so the
  // value is off by that part over this share. Counted from the additions like the error of a mass (threeway-terminals.js EXACT_BELOW,
  // NOTHING: u, P and the errors of the masses, for the most hands), in u x P x D. Two outcomes of a player are at most D apart:
  //   in chips, D is the pot and the three stacks. What a showdown adds to or takes from an equal part of the pot is never more than the
  //   pot; where two are left, an equal part is at most a third of D away from the start: that is the third of a mass
  //   in prize money, D is the largest stack that any seat can have when the hand is over, a seat that is out of the hand too: no seat's
  //   prize money is worth more than the largest stack has in chips, and none less than nothing
  // The parts, in that unit:
  //   chips         three left: 2/3 x 4,540 + 1/6 x 11,182 + 1/3 x 10,407 = 8,360. Two left, which is more:
  //                 1/2 x (5,866 + 11,733) and a third of a mass of 5,866; and 250 for the last products          11,006
  //   prize money   each of the nine orders is what a sum is more than it was at the reading before, and no two outcomes are more
  //                 than D apart: three readings of all pairs, of the equal ones twice and of those of which q has the stronger
  //                 twice, 3 x (4,540 + 2 x 2,100 + 2 x 4,520). (Two left: 3 x 5,866, which is less)              53,340
  // and 500 for the sums over actions and cards on the way up. All of it x 1.31 for cards to come: the chance of one is 1 / 43 and
  // 1 / 42, and 49 and 48 are gone through. That is 1.7e-12 and 7.9e-12. Over 1e-4, with the error of the mass that is
  // divided by (so small a one is summed again: 1.5e-10 of itself), a value is off by at most 1.7e-8 D and 7.9e-8 D. Either D is at most
  // 8,000 BB: a pot and three stacks of 2,000 are the largest there can be, who wins has no more than those, and a seat that is out of
  // the hand has at most 2,000. So 0.00014 BB and 0.00063 BB. Values are shown to 0.001.
  //
  // Where a pot has a side pot. In chips the two parts together are no more than the pot, and with three left there is no part that is
  // equal: no more than the above. Two left, of which one has put in less: an equal part is up to half of D away from the start, 2,933 for the
  // third: 12,482 with the last products and sums, 1.8e-8 D over 1e-4. In prize money the pairs of which the one with less has the best hand
  // are three parts more (19,449, 29,857 and 19,449: threeway-terminals.js), 122,595 with the rest: 1.8e-7 D over 1e-4, which could show.
  // Such a spot, a tournament with a side pot at some end, asks twice the share: 0.00072 BB.
  facingShare: 1e-4,
  sideFacingShare: 2e-4,
});

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
const invalid = (what) => coded('SOLVER_PATH_INVALID', what);
const round = (value, digits) => { const k = 10 ** digits; return Math.round(value * k) / k; };
const total = (vector) => { let sum = 0; for (let i = 0; i < vector.length; i += 1) sum += vector[i]; return sum; };
const KINDS = { [NODE.FOLD]: 'fold', [NODE.SHOWDOWN]: 'showdown', [NODE.EXIT]: 'chance', [NODE.DECISION]: 'decision' };

/**
 * The answers about one solve. `solver` is createThreewaySolver's or a worker solve of the same spot.
 *   node(path, { side, hand, detail })   the node as the screen shows it, rounded. side, hand: a two-card hand of the player who
 *                                        acts, with its own mix and values; detail: a hand class of that player, combo by combo
 *   numbers(path)                        a decision's numbers before rounding (what the tests hold against counting)
 */
export function createThreewaySolution({ spot, solver }) {
  const { hands, board, pot, utility } = spot;
  const { templates, root, deck } = spot.templateSet;
  const size = hands.map((h) => h.c1.length);
  const terminals = createTerminals({ hands, board });
  const { bound } = threewayModel(spot);
  const least = utility !== null && hasSidePot(spot) ? THREEWAY_VIEW.sideFacingShare : THREEWAY_VIEW.facingShare;
  // What cannot be came from the solve: it is broken by it, like by any answer that is found to be wrong.
  const wrong = (what) => { solver.breakWith(coded('SOLVER_INTERNAL', what)); solver.check(); };
  const holds = (p, i, cards) => cards.includes(hands[p].c1[i]) || cards.includes(hands[p].c2[i]);

  // Whether somebody else still decides after an action that leads to `node`: whoever acts next is another player, and on a later
  // street that has decisions everyone still in has one.
  function othersDecide(t, node) {
    const T = templates[t];
    if (T.kind[node] === NODE.EXIT) return templates[T.exitTemplate[T.exitIndex[node]]].decisions > 0;
    return T.kind[node] === NODE.DECISION;
  }

  /** Follows a path through the tree alone: where it leads, the cards dealt on it and the decisions it passed. */
  function follow(path) {
    if (!Array.isArray(path) || path.length > SOLUTION_LIMITS.maxPath) throw invalid('path');
    let at = { t: root, node: 0, slot: -1, deal: -1, exit: -1, next: -1 };
    const dealt = [];
    const passed = [];
    for (let k = 0; k < path.length; k += 1) {
      const step = path[k];
      const T = templates[at.t];
      if (T.kind[at.node] === NODE.DECISION) {
        if (!Number.isInteger(step) || step < 0 || step >= T.childCount[at.node]) throw invalid('action index');
        passed.push({ address: addressOf(at), player: T.player[at.node], action: step });
        at = { ...at, node: T.kids[T.childStart[at.node] + step] };
      } else if (T.kind[at.node] === NODE.EXIT) {
        const cards = Array.from(deck).filter((card) => !dealt.includes(card));
        const index = typeof step === 'string' ? cards.indexOf(cardInt(step)) : -1;
        if (index < 0) throw invalid('dealt card');
        const e = T.exitIndex[at.node];
        at = { t: T.exitTemplate[e], node: 0, ...(at.slot === -1 ? { slot: e, deal: index, exit: -1, next: -1 } : { slot: at.slot, deal: at.deal, exit: e, next: index }) };
        dealt.push(cards[index]);
      } else throw invalid('the path continues past the end of the hand');
    }
    return { ...at, kind: KINDS[templates[at.t].kind[at.node]], dealt, passed };
  }
  const addressOf = ({ slot, deal, exit, next, node }) => ({ slot, deal, exit, next, node });

  /** The numbers of a decision: everything per hand is a vector over the hands of the player who acts. */
  async function decisionNumbers(at) {
    const T = templates[at.t];
    const meta = T.meta[T.decisionIndex[at.node]];
    const p = T.player[at.node];
    const [q, r] = [(p + 1) % 3, (p + 2) % 3];
    const n = size[p];
    const actions = meta.actions.length;
    const { iteration } = solver;
    const same = () => { if (solver.iteration !== iteration) throw coded('SOLVER_INTERNAL', 'the solve iterated during an answer'); };
    const strategies = await solver.strategies([...at.passed.map(({ address }) => address), addressOf(at)]);
    same();
    // What each player's own play brings here, and the ranges this board leaves.
    const start = hands.map((h, x) => h.weight.map((w, i) => (holds(x, i, at.dealt) ? 0 : w)));
    const reach = start.map((vector) => Float64Array.from(vector));
    at.passed.forEach(({ player, action }, k) => { for (let i = 0; i < size[player]; i += 1) reach[player][i] *= strategies[k][action * size[player] + i]; });
    const average = strategies[at.passed.length];

    const meeting = (x, of) => { const out = new Float64Array(size[x]); terminals.exactMass(x, of[(x + 1) % 3], of[(x + 2) % 3], out); return out; };
    const joint = (x, of) => { const mass = meeting(x, of); return mass.map((m, i) => m * of[x][i]); };
    const facing = meeting(p, reach);
    // (A hand that holds a dealt card has a start of 0; it can meet others all the same.)
    const held = Array.from(facing, (m, i) => m > 0 && hands[p].weight[i] > 0 && !holds(p, i, at.dealt));
    const opposing = total(reach[q]) * total(reach[r]);
    const valued = held.map((yes, i) => yes && atLeast(facing[i], least * opposing));
    const weight = facing.map((m, i) => m * reach[p][i]);
    const sum = total(weight);
    const allowed = total(joint(p, start));
    const lineShare = allowed > 0 ? sum / allowed : 0;
    const reached = atLeast(lineShare, SOLUTION_LIMITS.reachShare);
    const overall = new Float64Array(actions);
    if (sum > 0) for (let a = 0; a < actions; a += 1) { let part = 0; for (let i = 0; i < n; i += 1) part += weight[i] * average[a * n + i]; overall[a] = part / sum; }

    // In chips a fold is worth exactly 0. An action that the range hardly takes leads to decisions of the others that the solve
    // hardly trained: it has a value when nobody else decides below it, or when it is taken often enough.
    const settled = meta.actions.map(({ kind }) => utility === null && kind === 'fold');
    const supported = meta.actions.map((_, a) => reached && (settled[a] || atLeast(overall[a], SOLUTION_LIMITS.supportShare)
      || !othersDecide(at.t, T.kids[T.childStart[at.node] + a])));
    const ev = meta.actions.map(() => null);
    if (supported.some((yes, a) => yes && !settled[a]) && valued.includes(true)) {
      const below = await solver.valuesBelow(addressOf(at), p, [reach[q], reach[r]]);
      same();
      // Chips are counted from an equal share of the pot, with what the player has put in taken off: both are added back.
      const offset = utility === null ? pot / playersIn(spot.alive) + meta.commit[p] : 0;
      const worth = (a, i) => {
        const value = below[a][i] / facing[i];
        // The answer was checked against all pairs of hands; for a hand that meets few of them this says more.
        if (!(Math.abs(value) <= bound * (1 + 1e-6))) wrong('a hand is worth more than all the money');
        return value + offset;
      };
      supported.forEach((yes, a) => { if (yes) ev[a] = Float64Array.from({ length: n }, (_, i) => (!valued[i] ? NaN : settled[a] ? 0 : worth(a, i))); });
    } else supported.forEach((yes, a) => { if (yes) ev[a] = Float64Array.from({ length: n }, (_, i) => (valued[i] ? 0 : NaN)); });

    // The two others' hands as they are dealt with what reaches this node: the same deals, seen from each seat.
    const others = [0, 1, 2].filter((x) => x !== p).map((x) => ({ player: x, folded: ((T.aliveAt[at.node] >> x) & 1) === 0, joint: reached ? joint(x, reach) : new Float64Array(size[x]) }));
    // (Nothing but rounding takes the share above 1: every strategy was checked to be of probabilities.)
    return { player: p, meta, actions, average, reach, facing, held, valued, weight, total: sum, allowed, lineShare: Math.min(1, lineShare), reached, overall, supported, ev, others };
  }

  function handRow(numbers, i) {
    const { player, meta, average, reach, reached, valued, ev } = numbers;
    const cards = handCards(hands[player], i);
    if (!reached || !valued[i]) return { cards, reached: false };
    return { cards, reached: true, reach: round(reach[player][i], 4), freq: meta.actions.map((_, a) => round(average[a * size[player] + i], 4)),
      ev: ev.map((values) => (values === null ? null : round(values[i], 3))) };
  }
  const byClass = (rows) => [...rows.entries()].sort((a, b) => a[0] - b[0]);

  function decisionView(numbers, { side = null, hand = null, detail = null }) {
    const { player: p, meta, actions, average, reach, valued, weight, total: sum, reached, overall, supported, ev, others } = numbers;
    const n = size[p];
    const view = {
      player: p, alive: null, pot: meta.pot, toCall: meta.toCall, commit: [...meta.commit], base: meta.base,
      actions: meta.actions.map(({ kind, to }, a) => ({ kind, to, supported: supported[a] })),
      reached, lineShare: round(numbers.lineShare, 6), overall: reached ? Array.from(overall, (x) => round(x, 4)) : null,
      evZero: utility === null ? 'fold' : 'start', classes: [], opponents: [],
    };
    if (reached) {
      const rows = new Map();
      for (let i = 0; i < n; i += 1) {
        if (!(weight[i] > 0)) continue;
        const cls = hands[p].cls[i];
        if (!rows.has(cls)) rows.set(cls, { combos: 0, weight: 0, valued: 0, freq: new Float64Array(actions), ev: new Float64Array(actions) });
        const row = rows.get(cls);
        row.combos += reach[p][i];
        row.weight += weight[i];
        for (let a = 0; a < actions; a += 1) row.freq[a] += weight[i] * average[a * n + i];
        // A class is valued over its hands that have a value: a missing one is never counted as 0.
        if (!valued[i]) continue;
        row.valued += weight[i];
        for (let a = 0; a < actions; a += 1) if (supported[a]) row.ev[a] += weight[i] * ev[a][i];
      }
      view.classes = byClass(rows).map(([cls, row]) => ({ cls: HAND_CLASSES[cls], combos: round(row.combos, 3), share: round(row.weight / sum, 6),
        freq: Array.from(row.freq, (x) => round(x / row.weight, 4)), ev: Array.from(row.ev, (x, a) => (supported[a] && row.valued > 0 ? round(x / row.valued, 3) : null)) }));
    }
    view.opponents = others.map(({ player, folded, joint }) => {
      const rows = new Map();
      joint.forEach((mass, j) => { if (mass > 0) rows.set(hands[player].cls[j], (rows.get(hands[player].cls[j]) ?? 0) + mass); });
      const all = total(joint);
      return { player, folded, classes: byClass(rows).map(([cls, mass]) => ({ cls: HAND_CLASSES[cls], share: round(mass / all, 6) })) };
    });
    if (hand !== null) {
      if (side !== p) throw invalid('the hand does not act at this node');
      const index = handIndex(hands[p], hand);
      if (index < 0 && (!Array.isArray(hand) || hand.length !== 2 || !hand.every((card) => cardInt(card) >= 0) || cardInt(hand[0]) === cardInt(hand[1]))) throw invalid('hand');
      view.hand = index < 0 ? { cards: [...hand], outside: true, reached: false } : handRow(numbers, index);
    }
    if (detail !== null) {
      const cls = HAND_CLASSES.indexOf(detail);
      if (cls < 0) throw invalid('detail class');
      view.detail = [];
      for (let i = 0; i < n; i += 1) if (hands[p].cls[i] === cls) view.detail.push(handRow(numbers, i));
    }
    return view;
  }

  return {
    async numbers(path) {
      const at = follow(path);
      if (at.kind !== 'decision') throw invalid('not a decision');
      const numbers = await decisionNumbers(at);
      solver.check(); // (as below)
      return numbers;
    },
    async node(path, options = {}) {
      const at = follow(path);
      const T = templates[at.t];
      const shown = { board: [...board, ...at.dealt].map((card) => cardStr(card)), kind: at.kind };
      if (at.kind === 'chance') return { ...shown, street: STREETS[T.street + 1], cards: Array.from(deck).filter((card) => !at.dealt.includes(card)).map((card) => cardStr(card)) };
      if (at.kind !== 'decision') return shown;
      const view = decisionView(await decisionNumbers(at), options);
      // The solve may have broken, or been closed, since it gave its last answer: nothing is shown of it then.
      solver.check();
      return { ...shown, street: STREETS[T.street], ...view, alive: [0, 1, 2].map((x) => ((T.aliveAt[at.node] >> x) & 1) === 1) };
    },
  };
}
