// An independent reference for the preflop solver (#498 PR-A, DESIGN §4.10 B13): explicit DCFR that walks the
// histories of the tree for every dealt class tuple, and a best response that tries every reduced pure plan of a
// seat for each of its classes. Only the tree's structure (tree.js) is shared with the product: the pot layers, the
// shares, the SPR band, the EQR rule and the update are written again here.
import { WEAK_ORDERINGS } from '../../training/pushfold/allin-format.js';
import { SCALE, icmUtility } from '../../training/pushfold/icm-value.js';

const SPR_BOUNDS = [0.5, 1, 2, 4, 7, 12];
const SPR_MIDS = [0.3, 0.75, 1.5, 3, 5.5, 9.5, 17];
const RELS = [0, 0.5, 1];
const BB = 100;

const postflop = (n) => (n === 2 ? [1, 0] : [n - 2, n - 1, ...Array.from({ length: n - 2 }, (_, i) => i)]);

/** The child (node or terminal) of every edge, found by the history the move makes. */
export function childrenOf(tree) {
  const byHistory = new Map();
  for (const node of tree.nodes) byHistory.set(node.history, { node: node.index });
  for (const t of tree.terminals) {
    if (byHistory.has(t.history)) throw new Error(`two places have history "${t.history}"`);
    byHistory.set(t.history, { terminal: t.index });
  }
  const child = new Array(tree.edges);
  for (const node of tree.nodes) {
    node.actions.forEach((action, i) => {
      const h = `${node.history}${node.history ? ' ' : ''}${node.seat}${action}`;
      const at = byHistory.get(h);
      if (at === undefined) throw new Error(`no place has history "${h}"`);
      child[node.edge0 + i] = at;
    });
  }
  const root = byHistory.get('');
  return { child, root };
}

/**
 * The pots of an end state: layers of the distinct live contributions, the ante in the first, each with the seats in
 * the pot that reached it; at a flop the layers of the same seats are one pot.
 */
export function potsOf(tree, t) {
  const L = t.live;
  const levels = [...new Set(L.filter((x) => x > 0))].sort((a, b) => a - b);
  let previous = 0;
  const layers = levels.map((level, k) => {
    const size = (level - previous) * L.filter((x) => x >= level).length + (k === 0 ? tree.ante : 0);
    previous = level;
    return { size, eligible: t.inSeats.filter((s) => L[s] >= level) };
  });
  if (layers.some((x) => x.eligible.length === 0)) throw new Error('a layer nobody in the pot reached');
  if (t.kind !== 'flop') return layers;
  const merged = [];
  for (const layer of layers) {
    const same = merged.find((x) => x.eligible.join() === layer.eligible.join());
    if (same) same.size += layer.size;
    else merged.push({ ...layer });
  }
  return merged;
}

/** The SPR band, pot type and position index of each seat in the pot of a flop end state. */
export function flopOf(tree, t) {
  const pot = t.live.reduce((a, b) => a + b, 0) + tree.ante;
  const behind = Math.min(...t.inSeats.map((s) => tree.live[s] - t.live[s]));
  const spr = behind / pot;
  const band = SPR_BOUNDS.filter((b) => spr >= b).length;
  const order = postflop(tree.seats).filter((s) => t.inSeats.includes(s));
  const k = t.inSeats.length;
  const rel = {};
  order.forEach((s, r) => { rel[s] = RELS.indexOf(r / (k - 1)); });
  return { band, potType: t.level, rel, spr };
}

/** R of a class in a synthetic EQR definition ({ position, playByClass }) at a band and position index. */
export function realizationOf(eqr, band, relIndex, cls) {
  const g = SPR_MIDS[band] / (SPR_MIDS[band] + 1);
  return 1 + g * ((RELS[relIndex] - 0.5) * 2 * eqr.position + eqr.playByClass[cls]);
}

/** Shares of the seats `eligible` from a three-seat outcome row over WEAK_ORDERINGS (seats `trio` in that order). */
export function rowShares(row, trio, eligible) {
  const out = eligible.map(() => 0);
  WEAK_ORDERINGS.forEach((ranks, o) => {
    const p = row[o];
    if (p === 0) return;
    const r = eligible.map((s) => ranks[trio.indexOf(s)]);
    const best = Math.min(...r);
    const winners = r.filter((x) => x === best).length;
    r.forEach((x, i) => { if (x === best) out[i] += p / winners; });
  });
  return out;
}

/**
 * The net chips of every seat at end state t for the dealt classes `cls`. `model` gives the showdown numbers:
 *   pairEquity(a, b)           the first seat's share against the second, two seats in the pot
 *   tripleRow(a, b, c)         a three-seat outcome row (13), or null where the model has none
 *   flopAfterFold3(a, b)       (three-seat joint model) the pair equity used at a flop of two after a fold
 *   eqr                         null or { position, playByClass }
 */
export function netsOf(tree, t, cls, model) {
  const n = tree.seats;
  const debit = (s) => t.live[s] + (s === n - 1 ? tree.ante : 0);
  const nets = Array.from({ length: n }, (_, s) => -debit(s));
  const pots = potsOf(tree, t);
  const flop = t.kind === 'flop' ? flopOf(tree, t) : null;
  const R = (s) => (flop === null || model.eqr === null ? 1 : realizationOf(model.eqr, flop.band, flop.rel[s], cls[s]));
  for (const pot of pots) {
    const E = pot.eligible;
    let shares;
    if (E.length === 1) shares = [1];
    else if (E.length === 2 && t.inSeats.length === 2 && !(model.kind === 'joint3' && t.kind === 'allin')) {
      const e = model.kind === 'joint3' ? model.flopAfterFold3(cls[E[0]], cls[E[1]]) : model.pairEquity(cls[E[0]], cls[E[1]]);
      if (flop === null || model.eqr === null) shares = [e, 1 - e];
      else {
        const a = e * R(E[0]);
        const b = (1 - e) * R(E[1]);
        shares = e === 0 ? [0, 1] : [a / (a + b), 1 - a / (a + b)];
      }
    } else {
      // a pot among three seats in the pot (or two of the three-seat joint model's all-in after a fold): the row of
      // the three seats in seat order, with the folded seat's class
      const trio = model.kind === 'joint3' ? [0, 1, 2] : [...t.inSeats];
      const row = model.tripleRow(...trio.map((s) => cls[s]));
      shares = rowShares(row, trio, E);
      if (flop !== null && model.eqr !== null && E.length === 3) {
        const er = E.map((s, i) => shares[i] * R(s));
        const sum = er.reduce((x, y) => x + y, 0);
        shares = er.map((x) => x + (1 - sum) / 3);
      }
    }
    E.forEach((s, i) => { nets[s] += pot.size * shares[i]; });
  }
  return nets;
}

/**
 * (#498 PR-B2b, DESIGN §13.3) The ICM nets of every seat at end state t for the classes `cls`, written again here from
 * the outcome model icm-outcome-v1: the end's outcomes with their probabilities, each paying the pots to the best
 * ranked eligible seats and valued by P2's icmUtility of the start and end stacks. `model` gives, beyond netsOf's:
 *   pairRow(a, b)   [the first seat wins, ties, loses] (two seats all-in; not for the three-seat joint model)
 * A flop end's outcome is one seat taking the pot, with that seat's realized share as its probability; a three-seat
 * share below 0 is clipped and the shares renormalized.
 */
export function icmNetsOf(tree, t, cls, model, prizes) {
  const n = tree.seats;
  const pots = potsOf(tree, t);
  const debit = (s) => t.live[s] + (s === n - 1 ? tree.ante : 0);
  const k = t.inSeats.length;
  const outcomes = [];
  if (k === 1) outcomes.push({ p: 1, ranks: [0] });
  else if (t.kind === 'allin' && k === 2) {
    let row;
    if (model.kind === 'joint3') {
      // the three-seat row with the folded seat's class: the two seats' win, tie, loss
      const full = model.tripleRow(cls[0], cls[1], cls[2]);
      const [lo, hi] = t.inSeats;
      row = [0, 0, 0];
      WEAK_ORDERINGS.forEach((ranks, o) => {
        const x = ranks[lo];
        const y = ranks[hi];
        row[x < y ? 0 : x === y ? 1 : 2] += full[o];
      });
    } else row = model.pairRow(cls[t.inSeats[0]], cls[t.inSeats[1]]);
    outcomes.push({ p: row[0], ranks: [0, 1] }, { p: row[1], ranks: [0, 0] }, { p: row[2], ranks: [1, 0] });
  } else if (t.kind === 'allin') {
    const trio = [...t.inSeats];
    const row = model.tripleRow(...trio.map((s) => cls[s]));
    WEAK_ORDERINGS.forEach((ranks, o) => outcomes.push({ p: row[o], ranks: [...ranks] }));
  } else {
    // a flop end: the shares of netsOf's single pot, clipped at 0 for three seats
    const nets = netsOf(tree, t, cls, model);
    const pot = pots.reduce((x, y) => x + y.size, 0);
    let shares = t.inSeats.map((s) => (nets[s] + debit(s)) / pot);
    if (k === 3) {
      const flop = flopOf(tree, t);
      const R = (s) => (model.eqr === null ? 1 : realizationOf(model.eqr, flop.band, flop.rel[s], cls[s]));
      const trio = [...t.inSeats];
      const raw = rowShares(model.tripleRow(...trio.map((s) => cls[s])), trio, trio);
      const er = raw.map((x, i) => x * R(trio[i]));
      const sum = er.reduce((x, y) => x + y, 0);
      shares = model.eqr === null ? raw : er.map((x) => x + (1 - sum) / 3);
      if (shares.some((x) => x < 0)) {
        const kept = shares.map((x) => Math.max(0, x));
        const total = kept.reduce((x, y) => x + y, 0);
        shares = kept.map((x) => x / total);
      }
    }
    shares.forEach((p, i) => outcomes.push({ p, ranks: t.inSeats.map((_, j) => (j === i ? 0 : 1)) }));
  }
  const nets = new Array(n).fill(0);
  for (const { p, ranks } of outcomes) {
    if (p === 0) continue;
    const rankOf = new Array(n).fill(Infinity);
    t.inSeats.forEach((s, i) => { rankOf[s] = ranks[i]; });
    const won = new Array(n).fill(0);
    for (const pot of pots) {
      const best = Math.min(...pot.eligible.map((s) => rankOf[s]));
      const winners = pot.eligible.filter((s) => rankOf[s] === best);
      for (const s of winners) won[s] += pot.size * (SCALE / winners.length);
    }
    const after = tree.stacks.map((chips, s) => chips * SCALE + won[s] - SCALE * debit(s));
    const u = icmUtility(tree.stacks, after, prizes);
    for (let s = 0; s < n; s += 1) nets[s] += p * u[s];
  }
  return nets;
}

/**
 * The reference solve. `tuples`: [{ cls: [class per seat], w }] with weights adding up to 1. Returns an object with
 * iterate(t), average(), and the evaluation of a strategy (edges x C): ev, gains (by plan enumeration), per-node
 * ownReach, cfMass and classValue.
 */
export function createReference(tree, C, tuples, model) {
  const n = tree.seats;
  const { child, root } = childrenOf(tree);
  // `model.prizes` (an ICM reference): the ICM nets of icmNetsOf; `model.nets(t, cls)`: nets from elsewhere (P2's payoffOf)
  const netsAt = (t, x) => {
    if (model.nets !== undefined) return model.nets(t, x.cls);
    return model.prizes === undefined ? netsOf(tree, t, x.cls, model) : icmNetsOf(tree, t, x.cls, model, model.prizes);
  };
  const nets = tree.terminals.map((t) => new Map(tuples.map((x, i) => [i, netsAt(t, x)])));
  const E = tree.edges;
  const sigma = new Float64Array(E * C);
  const R = new Float64Array(E * C);
  const S = new Float64Array(E * C);
  for (const node of tree.nodes) for (let i = 0; i < node.actions.length; i += 1) for (let c = 0; c < C; c += 1) sigma[(node.edge0 + i) * C + c] = 1 / node.actions.length;

  /**
   * Walk under strategy `st` for tuple index ti: returns each seat's expected net from here; adds into cf[edge*C+c]
   * the counterfactual value of each action (the others' reach times the deal weight) and into own reach records.
   */
  function walk(at, st, ti, reach, cf) {
    if (at.terminal !== undefined) return nets[at.terminal].get(ti);
    const node = tree.nodes[at.node];
    const s = node.seat;
    const c = tuples[ti].cls[s];
    let others = tuples[ti].w;
    for (let j = 0; j < n; j += 1) if (j !== s) others *= reach[j];
    const u = new Array(n).fill(0);
    for (let i = 0; i < node.actions.length; i += 1) {
      const e = node.edge0 + i;
      const p = st[e * C + c];
      const next = [...reach];
      next[s] *= p;
      const ua = walk(child[e], st, ti, next, cf);
      if (cf !== null) cf[e * C + c] += others * ua[s];
      for (let j = 0; j < n; j += 1) u[j] += p * ua[j];
    }
    return u;
  }

  function actionValues(st) {
    const cf = new Float64Array(E * C);
    tuples.forEach((_, ti) => walk(root, st, ti, new Array(n).fill(1), cf));
    return cf;
  }

  /** The own reach of every node and class under `st`: the product of the seat's earlier own actions. */
  function ownReachOf(st) {
    const out = new Float64Array(tree.nodes.length * C);
    for (const node of tree.nodes) {
      for (let c = 0; c < C; c += 1) {
        let r = 1;
        let e = node.prev;
        while (e >= 0) {
          r *= st[e * C + c];
          e = tree.nodes[tree.edgeNode[e]].prev;
        }
        out[node.index * C + c] = r;
      }
    }
    return out;
  }

  function iterate(t) {
    const cf = actionValues(sigma);
    const own = ownReachOf(sigma);
    const wp = (t * Math.sqrt(t)) / (t * Math.sqrt(t) + 1);
    const decay = ((t - 1) * (t - 1)) / (t * t);
    for (const node of tree.nodes) {
      const A = node.actions.length;
      for (let c = 0; c < C; c += 1) {
        let v = 0;
        for (let i = 0; i < A; i += 1) v += sigma[(node.edge0 + i) * C + c] * cf[(node.edge0 + i) * C + c];
        let pos = 0;
        for (let i = 0; i < A; i += 1) {
          const x = (node.edge0 + i) * C + c;
          R[x] = R[x] * (R[x] > 0 ? wp : 0.5) + (cf[x] - v);
          S[x] = S[x] * decay + own[node.index * C + c] * sigma[x];
          if (R[x] > 0) pos += R[x];
        }
        for (let i = 0; i < A; i += 1) {
          const x = (node.edge0 + i) * C + c;
          sigma[x] = pos > 0 ? (R[x] > 0 ? R[x] / pos : 0) : 1 / A;
        }
      }
    }
  }

  function average() {
    const out = new Float64Array(E * C);
    for (const node of tree.nodes) {
      for (let c = 0; c < C; c += 1) {
        let total = 0;
        for (let i = 0; i < node.actions.length; i += 1) total += S[(node.edge0 + i) * C + c];
        for (let i = 0; i < node.actions.length; i += 1) {
          out[(node.edge0 + i) * C + c] = total > 0 ? S[(node.edge0 + i) * C + c] / total : 1 / node.actions.length;
        }
      }
    }
    return out;
  }

  /** Each seat's EV in BB under `st`. */
  function evOf(st) {
    const ev = new Array(n).fill(0);
    tuples.forEach((x, ti) => {
      const u = walk(root, st, ti, new Array(n).fill(1), null);
      for (let s = 0; s < n; s += 1) ev[s] += x.w * u[s];
    });
    return ev.map((v) => v / BB);
  }

  /** Every reduced pure plan of `seat`: maps edge -> 1 for the chosen action of each node the plan reaches. */
  function plansOf(seat) {
    const firsts = tree.nodes.filter((node) => node.seat === seat && node.prev < 0).map((node) => node.index);
    const below = (e) => tree.nodes.filter((node) => node.seat === seat && node.prev === e).map((node) => node.index);
    const expand = (pending, chosen) => {
      if (pending.length === 0) return [chosen];
      const [k, ...rest] = pending;
      const node = tree.nodes[k];
      const out = [];
      for (let i = 0; i < node.actions.length; i += 1) {
        const e = node.edge0 + i;
        out.push(...expand([...below(e), ...rest], [...chosen, e]));
      }
      return out;
    };
    return expand(firsts, []);
  }

  /** Each seat's gain in BB: for each class the best plan's value against `st`, minus its EV. */
  function gainsOf(st) {
    const ev = evOf(st);
    return Array.from({ length: n }, (_, seat) => {
      const plans = plansOf(seat);
      let best = 0;
      for (let c = 0; c < C; c += 1) {
        let top = -Infinity;
        for (const plan of plans) {
          const pure = Float64Array.from(st);
          for (const node of tree.nodes) {
            if (node.seat !== seat) continue;
            for (let i = 0; i < node.actions.length; i += 1) pure[(node.edge0 + i) * C + c] = 0;
          }
          for (const e of plan) pure[e * C + c] = 1;
          let value = 0;
          tuples.forEach((x, ti) => {
            if (x.cls[seat] !== c) return;
            value += x.w * walk(root, pure, ti, new Array(n).fill(1), null)[seat];
          });
          if (value > top) top = value;
        }
        best += top;
      }
      return best / BB - ev[seat];
    });
  }

  /**
   * The same gains by backward induction over each seat's own decisions (for trees whose plans are too many to list):
   * from the seat's deepest decisions up, each node and class takes its best action given the choices already made
   * below it; the gain is the EV of that pure strategy minus the EV of `st`.
   */
  function gainsBySequence(st) {
    const ev = evOf(st);
    const depthOf = (node) => {
      let d = 0;
      let e = node.prev;
      while (e >= 0) { d += 1; e = tree.nodes[tree.edgeNode[e]].prev; }
      return d;
    };
    return Array.from({ length: n }, (_, seat) => {
      const mine = tree.nodes.filter((node) => node.seat === seat);
      const pure = Float64Array.from(st);
      const top = Math.max(-1, ...mine.map(depthOf));
      for (let d = top; d >= 0; d -= 1) {
        const cf = actionValues(pure);
        for (const node of mine.filter((x) => depthOf(x) === d)) {
          for (let c = 0; c < C; c += 1) {
            let best = 0;
            for (let i = 1; i < node.actions.length; i += 1) if (cf[(node.edge0 + i) * C + c] > cf[(node.edge0 + best) * C + c]) best = i;
            for (let i = 0; i < node.actions.length; i += 1) pure[(node.edge0 + i) * C + c] = i === best ? 1 : 0;
          }
        }
      }
      return evOf(pure)[seat] - ev[seat];
    });
  }

  /** Per node and class: own reach, the others' reach times the deal weight, and the counterfactual value (BB). */
  function nodeOutputs(st) {
    const cf = actionValues(st);
    const ownReach = ownReachOf(st);
    const cfMass = new Float64Array(tree.nodes.length * C);
    const classValue = new Float64Array(tree.nodes.length * C);
    const mass = (at, ti, reach) => {
      if (at.terminal !== undefined) return;
      const node = tree.nodes[at.node];
      const s = node.seat;
      let others = tuples[ti].w;
      for (let j = 0; j < n; j += 1) if (j !== s) others *= reach[j];
      cfMass[node.index * C + tuples[ti].cls[s]] += others;
      for (let i = 0; i < node.actions.length; i += 1) {
        const next = [...reach];
        next[s] *= st[(node.edge0 + i) * C + tuples[ti].cls[s]];
        mass(child[node.edge0 + i], ti, next);
      }
    };
    tuples.forEach((_, ti) => mass(root, ti, new Array(n).fill(1)));
    for (const node of tree.nodes) {
      for (let c = 0; c < C; c += 1) {
        let v = 0;
        for (let i = 0; i < node.actions.length; i += 1) v += st[(node.edge0 + i) * C + c] * cf[(node.edge0 + i) * C + c];
        classValue[node.index * C + c] = v / BB;
      }
    }
    return { ownReach, cfMass, classValue };
  }

  return {
    iterate, average, evOf, gainsOf, gainsBySequence, nodeOutputs, plansOf, sigma, actionValues,
  };
}
