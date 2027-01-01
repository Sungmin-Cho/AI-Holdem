// One part of a three-player solve: its storage and its traversals (pure).
//
// Discounted CFR over vectors of hands, as the heads-up kernel does it (kernel.js: the same discounts, regrets and sums in 32
// bits, arithmetic in 64), with two opponents instead of one. A traversal is for one player `pl` and carries the reach of the
// other two, q = pl + 1 and r = pl + 2 (mod 3); what comes back is, per hand of pl, a value times the weight of the pairs of
// hands the others can hold (threeway-terminals.js). Nothing here promises an equilibrium: with three players the average
// strategies need not approach one, which is why a solve reports what each player could still gain (threeway-split.js).
//
// The upper part holds the first street's block, a shard the blocks below its exits for some of the cards (its entries), as
// in the heads-up kernel: threeway-split.js puts them together.
//
// Modes: 0 learns (pl's regrets, and the strategy sums due in this traversal), 1 is pl's best response to the others' average
// strategies, 2 the value of pl's own average strategy against them. Modes 1 and 2 write nothing.
//
// Strategy sums. A decision's sum gets one term per iteration, in the traversal of the next player still in after the one who
// acts there: that player's traversal passes the decision in any case, while one who has folded may not (in chips nothing
// below a fold of pl is walked: what it has is settled).
import { NODE } from './kernel-base.js';
import { discountsAfter } from './kernel.js';
import { createTerminals, terminalBytes } from './threeway-terminals.js';
import { playersIn } from './threeway-tree.js';
import { SIDE_VALUES } from './threeway-utility.js';

const { DECISION, FOLD, SHOWDOWN, EXIT } = NODE;
const NEGATIVE_DISCOUNT = 0.5;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Whether nothing below a node with `alive` in it matters to `pl`: in chips, once pl has folded. */
const settled = (general, alive, pl) => !general && ((alive >> pl) & 1) === 0;

/**
 * The scratch vectors a part makes: { levels (as deep as its traversals go), actions (the most at one decision) }. `role`
 * 'upper': the first street's block; 'shard': the blocks below it.
 */
export function scratchShape(spot, role) {
  const { templates, root } = spot.templateSet;
  const deepest = new Array(templates.length).fill(-1);
  let actions = 1;
  const depthOf = (t, through) => {
    if (through && deepest[t] >= 0) return deepest[t];
    const T = templates[t];
    let most = 0;
    const visit = (node, depth) => {
      most = Math.max(most, depth);
      if (T.kind[node] === EXIT && through) most = Math.max(most, depth + 1 + depthOf(T.exitTemplate[T.exitIndex[node]], true));
      if (T.kind[node] !== DECISION) return;
      actions = Math.max(actions, T.childCount[node]);
      for (let a = 0; a < T.childCount[node]; a += 1) visit(T.kids[T.childStart[node] + a], depth + 1);
    };
    visit(0, 0);
    if (through) deepest[t] = most;
    return most;
  };
  // A traversal starts at level 1: level 0 holds what it starts from.
  let levels = 1;
  for (const t of role === 'upper' ? [root] : templates[root].exitTemplate) levels = Math.max(levels, 2 + depthOf(t, role !== 'upper'));
  return { levels, actions };
}

/** Bytes of every array a part makes besides its storage and its strength tables. */
export function partScratchBytes(spot, role, general, sided = false) {
  const size = spot.hands.map((h) => h.c1.length);
  const maxN = Math.max(...size);
  const { levels, actions } = scratchShape(spot, role);
  const held = 2 * 4 * (size[0] + size[1] + size[2]); // withCard: each hand under its two cards
  return terminalBytes(maxN, general, sided) + 8 * (levels * (4 + 2 * actions) * maxN + maxN + 8) + 2 * 8 * (size[0] + size[1] + size[2]) + held;
}

/**
 * A part. `utility` is what threewayTables gives of the spot, `entries` the shard's [{ slot, card }] in the order of
 * planSplit (kernel-split.js).
 */
export function createThreewayPart({ spot, utility, role, entries = [] }) {
  if (role !== 'upper' && role !== 'shard') throw coded('SOLVER_INTERNAL', 'part role');
  const { hands, board, held } = spot;
  const { templates, root: rootTemplate } = spot.templateSet;
  const deck = Array.from(spot.templateSet.deck);
  const Ls = spot.layout.templates;
  const { general, sided, chips, tables: U, sides } = utility;
  const external = role === 'upper';
  const size = hands.map((h) => h.c1.length);
  const maxN = Math.max(...size);
  const base = spot.pot / playersIn(spot.alive);
  const exitTemplates = templates[rootTemplate].exitTemplate;
  const terminals = createTerminals({ hands, board, general, sided });

  // withCard[p][card]: the hands of player p that hold the card.
  const withCard = hands.map(({ c1, c2 }) => {
    const lists = Array.from({ length: 54 }, () => []);
    for (let i = 0; i < c1.length; i += 1) { lists[c1[i]].push(i); lists[c2[i]].push(i); }
    return lists.map((list) => Int32Array.from(list));
  });
  const without = (p, card, vector) => { const list = withCard[p][card]; for (let k = 0; k < list.length; k += 1) vector[list[k]] = 0; };

  // ------------------------------------------------------------ storage: a page per entry (the upper part's one is its block)
  const pageCells = external ? [Ls[rootTemplate].cells] : entries.map(({ slot }) => Ls[exitTemplates[slot]].size);
  const regretPages = pageCells.map((cells) => new Float32Array(cells));
  const sumPages = pageCells.map((cells) => new Float32Array(cells));
  const storageBytes = pageCells.reduce((total, cells) => total + 8 * cells, 0);

  // ------------------------------------------------------------ scratch, by the depth of the traversal
  const shape = scratchShape(spot, role);
  const vectors = Array.from({ length: shape.levels }, () => Array.from({ length: 4 }, () => new Float64Array(maxN)));
  const sigmas = Array.from({ length: shape.levels }, () => new Float64Array(2 * shape.actions * maxN));
  // The pair mass of the reaches a level brought down, made when an end first asks for it.
  const masses = vectors.map((level) => ({ ready: false, vector: level[3] }));
  const share = new Float64Array(maxN);
  const worth = new Float64Array(8);
  const rootReach = hands.map((h) => Float64Array.from(h.weight));
  const rootOut = size.map((n) => new Float64Array(n));
  const scratchBytes = terminalBytes(maxN, general, sided) + [...vectors.flat(), ...sigmas, share, worth, ...rootReach, ...rootOut, ...withCard.flat()]
    .reduce((total, { byteLength }) => total + byteLength, 0);

  let positiveDiscount = 0;
  let sumDiscount = 0;
  const dealt = [];
  // The upper part's exits: where their reach goes (topDown), and what comes back from below them (bottomUp).
  let reachOut = null;
  let slotSums = null;

  // The strategy of a decision into `sigma`, action by action: the one being learnt (mode 0: regret matching) or the average
  // (modes 1 and 2: the sums; regret matching where nothing was added, as in cfr.js averageStrategy).
  function strategy(R, S, at, actions, n, mode, sigma) {
    for (let i = 0; i < n; i += 1) {
      if (mode !== 0) {
        let total = 0;
        for (let x = at + i, a = 0; a < actions; a += 1, x += n) total += S[x];
        if (total > 0) { for (let a = 0; a < actions; a += 1) sigma[a * n + i] = S[at + a * n + i] / total; continue; }
      }
      let positive = 0;
      for (let x = at + i, a = 0; a < actions; a += 1, x += n) if (R[x] > 0) positive += R[x];
      if (positive > 0) for (let a = 0; a < actions; a += 1) { const regret = R[at + a * n + i]; sigma[a * n + i] = regret > 0 ? regret / positive : 0; }
      else for (let a = 0; a < actions; a += 1) sigma[a * n + i] = 1 / actions;
    }
    return sigma;
  }

  function massOf(mass, pl, rq, rr) {
    if (!mass.ready) { terminals.pairMass(pl, rq, rr, mass.vector); mass.ready = true; }
    return mass.vector;
  }

  // Who has put in less than the two others at an end with a side pot.
  const shortOf = (T, node) => { const at = 3 * node; const c = T.commitAt; return c[at] < c[at + 1] ? 0 : c[at + 1] < c[at] ? 1 : 2; };

  // The value to pl of an end, or of a node below which nothing matters to it.
  function endValue(t, node, pl, rq, rr, out, mass) {
    const T = templates[t];
    const n = size[pl];
    const alive = T.aliveAt[node];
    // A showdown that pl is in ends with every hand added: it leaves the mass of these reaches where nothing has made it yet.
    const ready = mass.ready || T.kind[node] !== SHOWDOWN || !((alive >> pl) & 1);
    const v = ready ? massOf(mass, pl, rq, rr) : mass.vector;
    mass.ready = true;
    if (general) {
      const side = sides[t] === null ? -1 : sides[t].at[node];
      if (side >= 0) {
        const short = shortOf(T, node);
        terminals.sideOutcomes(pl, short, sides[t].values.subarray(side + pl * SIDE_VALUES, side + (pl + 1) * SIDE_VALUES), rq, rr, v, terminals.tableFor(dealt), out, ready);
        return;
      }
      const table = U[t];
      for (let W = 1; W < 8; W += 1) worth[W] = table[24 * node + 3 * W + pl];
      terminals.outcomes(pl, alive, worth, rq, rr, v, T.kind[node] === SHOWDOWN ? terminals.tableFor(dealt) : null, out, ready);
      return;
    }
    if (settled(general, alive, pl)) { const lose = -base - T.commitAt[3 * node + pl]; for (let i = 0; i < n; i += 1) out[i] = lose * v[i]; return; }
    const at = 5 * node;
    const [even, main, side] = [chips[t][at + pl], chips[t][at + 3], chips[t][at + 4]];
    if (T.kind[node] === FOLD) { for (let i = 0; i < n; i += 1) out[i] = even * v[i]; return; }
    const table = terminals.tableFor(dealt);
    if (alive === 7) {
      // Everyone has put in the same for each pot it contends for, so that an equal part of them is what each began with: 0.
      terminals.share3(pl, rq, rr, table, v, ready, share);
      for (let i = 0; i < n; i += 1) out[i] = main * share[i];
      if (side === 0) return;
      const short = shortOf(T, node);
      if (short === pl) return;
      terminals.share2(pl, 3 - pl - short, rq, rr, table, v, true, share);
      for (let i = 0; i < n; i += 1) out[i] += side * share[i];
      return;
    }
    terminals.share2(pl, (alive >> ((pl + 1) % 3)) & 1 ? (pl + 1) % 3 : (pl + 2) % 3, rq, rr, table, v, ready, share);
    for (let i = 0; i < n; i += 1) out[i] = even * v[i] + main * share[i];
  }

  // The chance of each card when `dealt.length` are out: every card is as likely, for hands that do not hold it.
  const chance = () => 1 / (52 - board.length - dealt.length - held);

  /**
   * pl's values below a node into `out`. `off`: where the instance's cells start in the pages R and S; `mass`: the pair mass
   * of (rq, rr), shared by the nodes that see the same reaches.
   */
  function walk(t, node, R, S, off, pl, rq, rr, out, depth, mode, mass) {
    const T = templates[t];
    const n = size[pl];
    const alive = T.aliveAt[node];
    const kind = T.kind[node];
    if (settled(general, alive, pl) || kind === FOLD || kind === SHOWDOWN) { endValue(t, node, pl, rq, rr, out, mass); return; }
    const [child, reach, reachR] = vectors[depth];
    const own = masses[depth];
    if (kind === EXIT) {
      const scale = chance();
      if (external) {
        const from = T.exitIndex[node] * n;
        for (let i = 0; i < n; i += 1) out[i] = slotSums[from + i] * scale;
        return;
      }
      const q = (pl + 1) % 3;
      const r = (pl + 2) % 3;
      const e = T.exitIndex[node];
      const below = T.exitTemplate[e];
      let at = off + Ls[t].exitBase[e];
      out.fill(0, 0, n);
      for (const card of deck) {
        if (dealt.includes(card)) continue;
        for (let i = 0; i < size[q]; i += 1) reach[i] = rq[i];
        for (let i = 0; i < size[r]; i += 1) reachR[i] = rr[i];
        without(q, card, reach);
        without(r, card, reachR);
        own.ready = false;
        dealt.push(card);
        walk(below, 0, R, S, at, pl, reach, reachR, child, depth + 1, mode, own);
        dealt.pop();
        without(pl, card, child);
        for (let i = 0; i < n; i += 1) out[i] += child[i];
        at += Ls[below].size;
      }
      for (let i = 0; i < n; i += 1) out[i] *= scale;
      return;
    }
    const p = T.player[node];
    const actions = T.childCount[node];
    const first = T.childStart[node];
    const at = off + Ls[t].cellOffset[node];
    if (p === pl) {
      const values = sigmas[depth];
      for (let a = 0; a < actions; a += 1) {
        walk(t, T.kids[first + a], R, S, off, pl, rq, rr, child, depth + 1, mode, mass);
        for (let i = 0, x = a * n; i < n; i += 1, x += 1) values[x] = child[i];
      }
      if (mode === 1) {
        for (let i = 0; i < n; i += 1) {
          let best = values[i];
          for (let a = 1, x = n + i; a < actions; a += 1, x += n) if (values[x] > best) best = values[x];
          out[i] = best;
        }
        return;
      }
      const sigma = strategy(R, S, at, actions, n, mode, values.subarray(actions * n));
      for (let i = 0; i < n; i += 1) {
        let value = 0;
        for (let a = 0, x = i; a < actions; a += 1, x += n) value += sigma[x] * values[x];
        out[i] = value;
      }
      if (mode !== 0) return;
      for (let a = 0, x = 0; a < actions; a += 1) {
        for (let i = 0; i < n; i += 1, x += 1) {
          const regret = R[at + x];
          R[at + x] = regret * (regret > 0 ? positiveDiscount : NEGATIVE_DISCOUNT) + values[x] - out[i];
        }
      }
      return;
    }
    const m = size[p];
    const theirs = p === (pl + 1) % 3 ? rq : rr;
    const sigma = strategy(R, S, at, actions, m, mode, sigmas[depth]);
    if (mode === 0) {
      const next = (alive >> ((p + 1) % 3)) & 1 ? (p + 1) % 3 : (p + 2) % 3;
      if (next === pl) {
        for (let a = 0, x = 0; a < actions; a += 1) for (let i = 0; i < m; i += 1, x += 1) S[at + x] = S[at + x] * sumDiscount + theirs[i] * sigma[x];
      }
    }
    out.fill(0, 0, n);
    for (let a = 0; a < actions; a += 1) {
      for (let i = 0, x = a * m; i < m; i += 1, x += 1) reach[i] = theirs[i] * sigma[x];
      own.ready = false;
      walk(t, T.kids[first + a], R, S, off, pl, theirs === rq ? reach : rq, theirs === rq ? rr : reach, child, depth + 1, mode, own);
      for (let i = 0; i < n; i += 1) out[i] += child[i];
    }
  }

  // The upper part's pass down: the reaches of q and r at every exit below `node` into `reachOut` (slot e: q's hands at
  // e x (nq + nr), then r's). Nothing is written to the storage.
  function collect(node, pl, rq, rr, depth, mode) {
    const T = templates[rootTemplate];
    if (settled(general, T.aliveAt[node], pl)) return;
    const [nq, nr] = [size[(pl + 1) % 3], size[(pl + 2) % 3]];
    if (T.kind[node] === EXIT) {
      const from = T.exitIndex[node] * (nq + nr);
      for (let i = 0; i < nq; i += 1) reachOut[from + i] = rq[i];
      for (let i = 0; i < nr; i += 1) reachOut[from + nq + i] = rr[i];
      return;
    }
    if (T.kind[node] !== DECISION) return;
    const p = T.player[node];
    const actions = T.childCount[node];
    const first = T.childStart[node];
    if (p === pl) { for (let a = 0; a < actions; a += 1) collect(T.kids[first + a], pl, rq, rr, depth + 1, mode); return; }
    const m = size[p];
    const theirs = p === (pl + 1) % 3 ? rq : rr;
    const sigma = strategy(regretPages[0], sumPages[0], Ls[rootTemplate].cellOffset[node], actions, m, mode, sigmas[depth]);
    const reach = vectors[depth][1];
    for (let a = 0; a < actions; a += 1) {
      for (let i = 0, x = a * m; i < m; i += 1, x += 1) reach[i] = theirs[i] * sigma[x];
      collect(T.kids[first + a], pl, theirs === rq ? reach : rq, theirs === rq ? rr : reach, depth + 1, mode);
    }
  }

  /** The exits of the first street's block below `node` that a traversal for pl goes through, in order. */
  function slotsBelow(node, pl) {
    const T = templates[rootTemplate];
    const out = [];
    (function visit(x) {
      if (settled(general, T.aliveAt[x], pl)) return;
      if (T.kind[x] === EXIT) out.push(T.exitIndex[x]);
      if (T.kind[x] === DECISION) for (let a = 0; a < T.childCount[x]; a += 1) visit(T.kids[T.childStart[x] + a]);
    })(node);
    return out.sort((a, b) => a - b);
  }

  // Where the decision of a part's address (kernel-split.js resolveAddress: { entry, exit, next, node }, checked there) is.
  function instanceOf({ entry, exit, next, node }) {
    if (external) return { t: rootTemplate, node, R: regretPages[0], S: sumPages[0], off: 0, cards: [] };
    const { slot, card } = entries[entry];
    const t = exitTemplates[slot];
    const at = { t, node, R: regretPages[entry], S: sumPages[entry], off: 0, cards: [card] };
    if (exit === -1) return at;
    const below = templates[t].exitTemplate[exit];
    return { ...at, t: below, off: Ls[t].exitBase[exit] + next * Ls[below].size, cards: [card, deck.filter((other) => other !== card)[next]] };
  }
  // pl's values at each child of its decision, everyone on the average strategies.
  function childValues({ t, node, R, S, off, cards }, pl, [rq, rr]) {
    const T = templates[t];
    const mass = masses[0];
    mass.ready = false;
    dealt.push(...cards);
    const outs = [];
    for (let a = 0; a < T.childCount[node]; a += 1) {
      const out = new Float64Array(size[pl]);
      walk(t, T.kids[T.childStart[node] + a], R, S, off, pl, rq, rr, out, 1, 2, mass);
      outs.push(out);
    }
    dealt.length = 0;
    return outs;
  }

  return {
    size, storageBytes, scratchBytes,
    get tableBytes() { return terminals.tableBytes; },
    pages: () => ({ regrets: regretPages, sums: sumPages }),
    /** The discounts of the iteration after `previous`. */
    begin(previous) {
      const { positive, sum } = discountsAfter(previous);
      positiveDiscount = positive;
      sumDiscount = sum;
    },
    /** Upper part: the others' reach at every exit into `out` (see collect); of an exit that does not matter to pl, 0. */
    topDown(pl, mode, out) {
      reachOut = out;
      out.fill(0);
      collect(0, pl, rootReach[(pl + 1) % 3], rootReach[(pl + 2) % 3], 0, mode);
      reachOut = null;
    },
    /** Upper part: the traversal, with the sums of what is below each exit (slot e at e x n); pl's value times all deals. */
    bottomUp(pl, mode, sums) {
      slotSums = sums;
      masses[0].ready = false;
      walk(rootTemplate, 0, regretPages[0], sumPages[0], 0, pl, rootReach[(pl + 1) % 3], rootReach[(pl + 2) % 3], rootOut[pl], 1, mode, masses[0]);
      slotSums = null;
      let total = 0;
      for (let i = 0; i < size[pl]; i += 1) total += rootOut[pl][i] * rootReach[pl][i];
      return total;
    },
    /** Shard: pl's values below each entry into `outs` (entry e at e x n), from the reaches at its exit; `slots`: only those. */
    evaluate(pl, mode, reaches, outs, slots = null) {
      const n = size[pl];
      const q = (pl + 1) % 3;
      const r = (pl + 2) % 3;
      const [nq, nr] = [size[q], size[r]];
      const [child, reach, reachR] = vectors[0];
      entries.forEach(({ slot, card }, e) => {
        const t = exitTemplates[slot];
        if (settled(general, templates[t].alive, pl) || (slots !== null && !slots.includes(slot))) { outs.fill(0, e * n, (e + 1) * n); return; }
        const from = slot * (nq + nr);
        for (let i = 0; i < nq; i += 1) reach[i] = reaches[from + i];
        for (let i = 0; i < nr; i += 1) reachR[i] = reaches[from + nq + i];
        without(q, card, reach);
        without(r, card, reachR);
        masses[0].ready = false;
        dealt.push(card);
        walk(t, 0, regretPages[e], sumPages[e], 0, pl, reach, reachR, child, 1, mode, masses[0]);
        dealt.pop();
        without(pl, card, child);
        for (let i = 0; i < n; i += 1) outs[e * n + i] = child[i];
      });
    },
    /** The average strategy of a decision, on memory of its own. */
    averageAt(address) {
      const { t, node, R, S, off } = instanceOf(address);
      const T = templates[t];
      const n = size[T.player[node]];
      const actions = T.childCount[node];
      return strategy(R, S, off + Ls[t].cellOffset[node], actions, n, 2, new Float64Array(actions * n));
    },
    /** Shard: pl's values at each child of its decision, from the others' reaches there. */
    valuesFrom: (address, pl, reaches) => childValues(instanceOf(address), pl, reaches),
    /** Upper part, the same in two passes: the reaches at the exits below the decision into `out`, and those exits... */
    topDownFrom(address, pl, [rq, rr], out) {
      const slots = slotsBelow(address.node, pl);
      reachOut = out;
      out.fill(0);
      if (slots.length > 0) collect(address.node, pl, rq, rr, 0, 2);
      reachOut = null;
      return slots;
    },
    /** ... and the values, with the sums of what is below them. */
    bottomUpFrom(address, pl, reaches, sums) {
      slotSums = sums;
      const outs = childValues(instanceOf(address), pl, reaches);
      slotSums = null;
      return outs;
    },
  };
}
