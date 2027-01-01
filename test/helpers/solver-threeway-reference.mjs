// A slow three-player solver to hold the fast one against (issue 521): no vectors, no sums that take shared cards out. It
// goes through every three hands that can be dealt, one deal at a time, down the betting and every card, and adds the
// deals of an information set (a player's hand and what everyone has seen) before anything is decided there. Its update
// rule is written from the design, not from the kernel: discounts, regrets and strategy sums (32-bit cells, as the
// kernel's), the order of the traversals, and in which of them a decision's sum gets its term.
import { scoreCards } from '../../shared/poker-eval.js';
import { NODE } from '../../training/solver/kernel-base.js';

/** Prize money of every seat by Malmuth and Harville: first by the chips, then the rest without it. */
function harville(stacks, payouts) {
  const out = stacks.map(() => 0);
  const place = (left, k, chance) => {
    if (k >= payouts.length || left.length === 0) return;
    const chips = left.reduce((sum, seat) => sum + stacks[seat], 0);
    for (const seat of left) {
      const first = (chance * stacks[seat]) / chips;
      out[seat] += first * payouts[k];
      place(left.filter((other) => other !== seat), k + 1, first);
    }
  };
  place(stacks.map((_, seat) => seat).filter((seat) => stacks[seat] > 1e-9), 0, 1);
  return out;
}
/** ... and with the seats that have none left: the places below, by the chips they began the hand with; equal ones share. */
function prizes(stacks, starts, payouts) {
  const out = harville(stacks, payouts);
  const gone = stacks.map((_, seat) => seat).filter((seat) => stacks[seat] <= 1e-9);
  const alive = stacks.length - gone.length;
  for (const seat of gone) {
    const above = gone.filter((other) => starts[other] > starts[seat] + 1e-9).length;
    const equal = gone.filter((other) => Math.abs(starts[other] - starts[seat]) <= 1e-9).length;
    let sum = 0;
    for (let k = 0; k < equal; k += 1) sum += payouts[alive + above + k] ?? 0;
    out[seat] = sum / equal;
  }
  return out;
}

/**
 * What each player takes back at an end, by what it has put in and how strong its hand is (-1: folded), layer by layer: the starting
 * pot is for everyone still in, and what was put in between one level and the next for those still in who went that far.
 */
export function takenBack(pot, commit, strength) {
  const back = [0, 0, 0];
  let reached = 0;
  for (const level of [0, ...[...new Set(commit)].filter((put) => put > 0).sort((a, b) => a - b)]) {
    const money = level === 0 ? pot : commit.reduce((sum, put) => sum + Math.max(0, Math.min(put, level) - reached), 0);
    const eligible = [0, 1, 2].filter((p) => strength[p] >= 0 && commit[p] >= level);
    if (eligible.length === 0) throw new Error(`nobody contends for ${money} of ${commit}`);
    const best = Math.max(...eligible.map((p) => strength[p]));
    const winners = eligible.filter((p) => strength[p] === best);
    for (const p of winners) back[p] += money / winners.length;
    reached = level;
  }
  return back;
}

/** The ends of a spot: utilities(commit, strength) of the three players (takenBack), strengthOf(p, i, dealt). */
function endsOf({ hands, board, pot, utility }) {
  // ---- values of the ends, from the start: everyone with a third of the pot
  const memo = new Map();
  function utilities(commit, strength) {
    const order = [...new Set(strength.filter((x) => x >= 0))].sort((a, b) => a - b);
    const key = `${commit} ${strength.map((x) => (x < 0 ? -1 : order.indexOf(x)))}`;
    if (memo.has(key)) return memo.get(key);
    const back = takenBack(pot, commit, strength);
    const chips = [0, 1, 2].map((p) => -commit[p] + back[p]);
    let out;
    if (utility === null) out = chips.map((change) => change - pot / 3);
    else {
      const ending = (changes) => { const stacks = [...utility.stacks]; utility.seats.forEach((seat, p) => { stacks[seat] += changes[p]; }); return prizes(stacks, utility.starts, utility.payouts); };
      const [after, before] = [ending(chips), ending([pot / 3, pot / 3, pot / 3])];
      const all = utility.starts.reduce((sum, x) => sum + x, 0) / utility.payouts.reduce((sum, x) => sum + x, 0);
      out = utility.seats.map((seat) => (after[seat] - before[seat]) * all);
    }
    memo.set(key, out);
    return out;
  }
  const strengths = new Map();
  function strengthOf(p, i, dealt) {
    const key = `${p} ${i} ${[...dealt].sort((a, b) => a - b)}`;
    if (!strengths.has(key)) strengths.set(key, scoreCards([hands[p].c1[i], hands[p].c2[i], ...board, ...dealt]));
    return strengths.get(key);
  }
  return { utilities, strengthOf };
}
/** How strong the hands of those still in are at an end, and -1 for the others. (Where nobody is left to beat, it does not matter.) */
const strengthsAt = (ends, alive, showdown, hand, dealt) => [0, 1, 2].map((p) => (!((alive >> p) & 1) ? -1 : showdown ? ends.strengthOf(p, hand[p], dealt) : 0));

export function slowThreeway(spot) {
  const { templates, root, deck } = spot.templateSet;
  const { hands, board } = spot;
  const ends = endsOf(spot);
  const counts = hands.map((h) => h.c1.length);
  const cards = hands.map((h) => Array.from(h.c1, (_, i) => [h.c1[i], h.c2[i]]));
  const deals = [];
  let weight = 0;
  for (let i = 0; i < counts[0]; i += 1) for (let j = 0; j < counts[1]; j += 1) for (let k = 0; k < counts[2]; k += 1) {
    const held = [...cards[0][i], ...cards[1][j], ...cards[2][k]];
    if (new Set(held).size !== 6) continue;
    const w = hands[0].weight[i] * hands[1].weight[j] * hands[2].weight[k];
    deals.push({ hand: [i, j, k], held, w });
    weight += w;
  }

  // ---- storage: one entry per decision and line, its cells action by action
  const cells = new Map();
  function cellsAt(key, p, actions) {
    if (!cells.has(key)) cells.set(key, { player: p, actions, regrets: new Float32Array(actions * counts[p]), sums: new Float32Array(actions * counts[p]) });
    return cells.get(key);
  }
  function chosen(entry, i, average) {
    const n = counts[entry.player];
    const read = (from) => Array.from({ length: entry.actions }, (_, a) => Math.max(0, from[a * n + i]));
    for (const list of average ? [read(entry.sums), read(entry.regrets)] : [read(entry.regrets)]) {
      const all = list.reduce((sum, x) => sum + x, 0);
      if (all > 0) return list.map((x) => x / all);
    }
    return Array(entry.actions).fill(1 / entry.actions);
  }

  let iteration = 0;
  let positive = 0;
  let fade = 0;
  let farthestChance = 0;
  /**
   * What each deal is worth to pl below a node: the others' reach x the chance of the cards x what pl gets, one number a deal.
   * `others[d]` is that product so far (with the weights of the others' hands), `own[p][i]` how likely p's own play and range
   * bring hand i here.
   */
  function walk(t, node, key, dealt, live, others, own, pl, mode) {
    const T = templates[t];
    const alive = T.aliveAt[node];
    const kind = T.kind[node];
    if (kind === NODE.FOLD || kind === NODE.SHOWDOWN) {
      const commit = [0, 1, 2].map((p) => T.commitAt[3 * node + p]);
      return live.map((deal, d) => {
        return others[d] * ends.utilities(commit, strengthsAt(ends, alive, kind === NODE.SHOWDOWN, deal.hand, dealt))[pl];
      });
    }
    const out = new Array(live.length).fill(0);
    if (kind === NODE.EXIT) {
      const chance = live.map(() => 0);
      for (const card of deck) {
        if (dealt.includes(card)) continue;
        const at = live.map((_, d) => d).filter((d) => !live[d].held.includes(card));
        if (at.length === 0) continue;
        const share = 1 / (52 - board.length - dealt.length - 6);
        at.forEach((d) => { chance[d] += share; });
        const holds = (p, i) => cards[p][i].includes(card);
        const below = walk(T.exitTemplate[T.exitIndex[node]], 0, `${key} ${card}`, [...dealt, card], at.map((d) => live[d]), at.map((d) => others[d] * share),
          own.map((list, p) => list.map((x, i) => (holds(p, i) ? 0 : x))), pl, mode);
        at.forEach((d, x) => { out[d] += below[x]; });
      }
      for (const total of chance) farthestChance = Math.max(farthestChance, Math.abs(total - 1));
      return out;
    }
    const p = T.player[node];
    const actions = T.childCount[node];
    const n = counts[p];
    const entry = cellsAt(key, p, actions);
    const strategy = Array.from({ length: n }, (_, i) => chosen(entry, i, mode !== 'learn'));
    if (mode === 'learn' && p !== pl) {
      // The term of this iteration goes in when the next player still in has its traversal.
      const next = [1, 2].map((step) => (p + step) % 3).find((seat) => (alive >> seat) & 1);
      if (next === pl) for (let i = 0; i < n; i += 1) for (let a = 0; a < actions; a += 1) entry.sums[a * n + i] = entry.sums[a * n + i] * fade + own[p][i] * strategy[i][a];
    }
    const below = Array.from({ length: actions }, (_, a) => walk(t, T.kids[T.childStart[node] + a], `${key} ${a}`, dealt, live,
      p === pl ? others : others.map((x, d) => x * strategy[live[d].hand[p]][a]),
      own.map((list, seat) => (seat === p ? list.map((x, i) => x * strategy[i][a]) : list)), pl, mode));
    if (p !== pl) { live.forEach((_, d) => { for (let a = 0; a < actions; a += 1) out[d] += below[a][d]; }); return out; }
    // pl does not see the others' hands: the deals of one hand are added first.
    const worth = Array.from({ length: n }, () => new Array(actions).fill(0));
    live.forEach((deal, d) => { for (let a = 0; a < actions; a += 1) worth[deal.hand[p]][a] += below[a][d]; });
    const plan = mode === 'best' ? worth.map((row) => { const best = row.indexOf(Math.max(...row)); return row.map((_, a) => (a === best ? 1 : 0)); }) : strategy;
    live.forEach((deal, d) => { for (let a = 0; a < actions; a += 1) out[d] += plan[deal.hand[p]][a] * below[a][d]; });
    if (mode === 'learn') {
      worth.forEach((row, i) => {
        const value = row.reduce((sum, x, a) => sum + x * strategy[i][a], 0);
        row.forEach((x, a) => { const old = entry.regrets[a * n + i]; entry.regrets[a * n + i] = old * (old > 0 ? positive : 0.5) + x - value; });
      });
    }
    return out;
  }
  const from = (pl, mode) => {
    const others = deals.map(({ hand, w }) => w / hands[pl].weight[hand[pl]]);
    const values = walk(root, 0, '', [], deals, others, hands.map((h) => [...h.weight]), pl, mode);
    return values.reduce((sum, x, d) => sum + x * hands[pl].weight[deals[d].hand[pl]], 0) / weight;
  };
  return {
    weight, cells,
    /** Whether fn(the six cards of a deal) holds for some deal. */
    some: (fn) => deals.some(({ held }) => fn(held)),
    /** How far the chances of the next card were from adding up to 1, over every deal and card so far. */
    get farthestChance() { return farthestChance; },
    iterate() {
      const w = iteration ** 1.5;
      positive = w / (w + 1);
      fade = (iteration / (iteration + 1)) ** 2;
      for (const pl of [0, 1, 2]) from(pl, 'learn');
      iteration += 1;
    },
    gains() {
      const values = [0, 1, 2].map((pl) => from(pl, 'value'));
      return { values, gains: [0, 1, 2].map((pl) => from(pl, 'best') - values[pl]) };
    },
  };
}

/**
 * One deal played out from a node by given strategies: played(t, node, where, dealt, hand) = what each player has in the end,
 * on average over the cards to come. `strategyAt(address)` is a decision's strategy, actions x hands.
 */
export function playOut(spot, strategyAt) {
  const { templates, deck } = spot.templateSet;
  const ends = endsOf(spot);
  const size = spot.hands.map((h) => h.c1.length);
  return function played(t, node, where, dealt, hand) {
    const T = templates[t];
    const kind = T.kind[node];
    if (kind === NODE.FOLD || kind === NODE.SHOWDOWN) {
      const commit = [0, 1, 2].map((p) => T.commitAt[3 * node + p]);
      return ends.utilities(commit, strengthsAt(ends, T.aliveAt[node], kind === NODE.SHOWDOWN, hand, dealt));
    }
    const out = [0, 0, 0];
    const add = (values, share) => values.forEach((value, p) => { out[p] += share * value; });
    if (kind === NODE.EXIT) {
      const held = hand.flatMap((i, p) => [spot.hands[p].c1[i], spot.hands[p].c2[i]]);
      const left = Array.from(deck).filter((card) => !dealt.includes(card));
      const e = T.exitIndex[node];
      left.forEach((card, k) => {
        if (held.includes(card)) return;
        const below = where.slot === -1 ? { slot: e, deal: k, exit: -1, next: -1 } : { ...where, exit: e, next: k };
        add(played(T.exitTemplate[e], 0, below, [...dealt, card], hand), 1 / (left.length - 6));
      });
      return out;
    }
    const p = T.player[node];
    const strategy = strategyAt({ ...where, node });
    for (let a = 0; a < T.childCount[node]; a += 1) {
      const share = strategy[a * size[p] + hand[p]];
      if (share > 0) add(played(t, T.kids[T.childStart[node] + a], where, dealt, hand), share);
    }
    return out;
  };
}
