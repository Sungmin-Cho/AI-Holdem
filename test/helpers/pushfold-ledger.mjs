// Independent oracles for the push/fold game of #413 PR-B2a: a chip-ledger enumeration of the legal decision paths
// (written as a recursion over action lists, not over seat bit masks), a plain side-pot builder, and an exact
// rational (BigInt) Malmuth-Harville ICM. None of it shares code with training/pushfold.
export const SCALE = 2520;

// ---------- exact rationals ----------
const gcd = (a, b) => {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y) { [x, y] = [y, x % y]; }
  return x;
};
export const frac = (n, d = 1n) => {
  let nn = BigInt(n);
  let dd = BigInt(d);
  if (dd < 0n) { nn = -nn; dd = -dd; }
  const g = gcd(nn, dd) || 1n;
  return { n: nn / g, d: dd / g };
};
export const add = (a, b) => frac(a.n * b.d + b.n * a.d, a.d * b.d);
export const sub = (a, b) => frac(a.n * b.d - b.n * a.d, a.d * b.d);
export const mul = (a, b) => frac(a.n * b.n, a.d * b.d);
export const div = (a, b) => frac(a.n * b.d, a.d * b.n);
export const toNum = (a) => Number((a.n * 10n ** 40n) / a.d) / 1e40;
export const cmp = (a, b) => { const x = a.n * b.d; const y = b.n * a.d; return x < y ? -1 : x > y ? 1 : 0; };

/** Malmuth-Harville equities of `stacks` (BigInt, all positive) for `prizes` (fractions; missing places pay 0). */
export function mhEquities(stacks, prizes) {
  const m = stacks.length;
  const equity = Array.from({ length: m }, () => frac(0n));
  const total0 = stacks.reduce((a, b) => a + b, 0n);
  const recurse = (remaining, total, place, prob) => {
    for (const index of remaining) {
      const p = mul(prob, frac(stacks[index], total));
      equity[index] = add(equity[index], mul(p, prizes[place] ?? frac(0n)));
      const rest = remaining.filter((x) => x !== index);
      if (rest.length > 0) recurse(rest, total - stacks[index], place + 1, p);
    }
  };
  recurse([...Array(m).keys()], total0, 0, frac(1n));
  return equity;
}

/**
 * Exact prize value of every seat after a hand. `start` are chips before the hand, `endScaled` the stacks after it in
 * 2520ths of a chip (integers). A seat with chips left takes the best places by ICM; seats that went out in this hand
 * take the places below, the larger start stack higher, equal start stacks sharing the places they cover.
 */
export function exactHandValues(start, endScaled, prizes) {
  const pr = prizes.map((p) => frac(BigInt(p)));
  const alive = start.filter((s) => s > 0).length;
  const survivors = [];
  const busted = [];
  start.forEach((s, i) => {
    if (s > 0 && endScaled[i] > 0) survivors.push(i);
    else if (s > 0) busted.push(i);
  });
  const out = start.map(() => frac(0n));
  const eq = mhEquities(survivors.map((i) => BigInt(endScaled[i])), pr.slice(0, survivors.length));
  survivors.forEach((seat, k) => { out[seat] = eq[k]; });
  const order = [...busted].sort((a, b) => start[a] - start[b]);
  let worst = alive;
  for (let i = 0; i < order.length;) {
    let j = i + 1;
    while (j < order.length && start[order[j]] === start[order[i]]) j += 1;
    const size = j - i;
    let sum = frac(0n);
    for (let place = worst - size + 1; place <= worst; place += 1) sum = add(sum, pr[place - 1] ?? frac(0n));
    for (let k = i; k < j; k += 1) out[order[k]] = div(sum, frac(BigInt(size)));
    worst -= size;
    i = j;
  }
  return out;
}

/** Chip-equivalent utility of one end state: (value after - value before) x (chips / prize pool). Exact, then a double. */
export function exactUtility(start, endScaled, prizes) {
  const after = exactHandValues(start, endScaled, prizes);
  const before = exactHandValues(start, start.map((s) => s * SCALE), prizes);
  const chips = BigInt(start.reduce((a, b) => a + b, 0));
  const pool = BigInt(prizes.reduce((a, b) => a + b, 0));
  return after.map((v, i) => toNum(mul(sub(v, before[i]), frac(chips, pool))));
}

// ---------- the legal decision paths, as chip-ledger enumeration ----------
export function ledgerSetup(spec) {
  const {
    players: n, sb, bb, ante = 0, stacks,
  } = spec;
  const posted = new Array(n).fill(0);
  posted[n - 2] = Math.min(sb, stacks[n - 2]);
  posted[n - 1] = Math.min(bb, stacks[n - 1]);
  const antePaid = Math.min(ante, stacks[n - 1] - posted[n - 1]);
  const live = stacks.map((s, i) => (i === n - 1 ? s - antePaid : s));
  return {
    n, bb, posted, antePaid, live, stacks,
  };
}

/**
 * Every leaf of the betting, as `{ actions: [{seat, act}], folded, bets, inSeats, decisions }`. `act` is 'fold' or
 * 'in'. A seat with nothing left to pay (it already covers what any opponent can match) takes no action and stays in.
 */
export function ledgerLeaves(spec) {
  const g = ledgerSetup(spec);
  const { n } = g;
  const leaves = [];
  const walk = (seat, folded, shover, actions, committed) => {
    if (seat === n) {
      const bets = g.posted.map((p, s) => {
        if (folded.includes(s)) return p;
        if (s === shover) return g.live[s];
        return Math.max(p, committed[s]);
      });
      leaves.push({
        actions, folded, shover, bets, inSeats: [...Array(n).keys()].filter((s) => !folded.includes(s)),
      });
      return;
    }
    const opponents = [...Array(n).keys()].filter((s) => s !== seat && !folded.includes(s));
    const biggest = Math.max(0, ...opponents.map((s) => g.live[s]));
    const bar = shover === null ? biggest : Math.min(Math.max(g.live[shover], g.bb), biggest);
    const commit = Math.min(g.live[seat], bar);
    const next = { ...committed, [seat]: commit };
    if (commit <= g.posted[seat]) { // nothing to pay: stays in without acting
      walk(seat + 1, folded, shover, actions, next);
      return;
    }
    walk(seat + 1, [...folded, seat], shover, [...actions, { seat, act: 'fold' }], next);
    walk(seat + 1, folded, shover === null ? seat : shover, [...actions, { seat, act: 'in' }], next);
  };
  walk(0, [], null, [], {});
  return { leaves, setup: g };
}

/** Net chips x 2520 of every seat at a leaf, `ranks[seat]` lower = better, folded seats never win. */
export function ledgerNetsScaled(setup, leaf, ranks) {
  const { n } = setup;
  const levels = [...new Set(leaf.bets)].filter((b) => b > 0).sort((a, b) => a - b);
  const won = new Array(n).fill(0);
  let previous = 0;
  levels.forEach((level, k) => {
    const width = level - previous;
    const contributors = leaf.bets.map((b, s) => (b >= level ? s : -1)).filter((s) => s >= 0);
    const pot = width * contributors.length + (k === 0 ? setup.antePaid : 0);
    const eligible = contributors.filter((s) => leaf.inSeats.includes(s));
    previous = level;
    if (eligible.length === 0) { contributors.forEach((s) => { won[s] += width * SCALE; }); return; }
    const best = Math.min(...eligible.map((s) => ranks[s]));
    const winners = eligible.filter((s) => ranks[s] === best);
    winners.forEach((s) => { won[s] += (pot * SCALE) / winners.length; });
  });
  return won.map((w, s) => w - SCALE * (leaf.bets[s] + (s === n - 1 ? setup.antePaid : 0)));
}

/** The `bits` mask the game module uses for a leaf: one bit per seat that chose `in` at a decision. */
export const leafBits = (leaf) => leaf.actions.reduce((bits, a) => (a.act === 'in' ? bits | (1 << a.seat) : bits), 0);

/** Node key of the decision at `seat` on the way to a leaf: `${seat}:${earlier seats' decision bits}`. */
export function leafNodeKey(leaf, seat) {
  let history = '';
  for (let j = 0; j < seat; j += 1) history += leaf.actions.some((a) => a.seat === j && a.act === 'in') ? '1' : '0';
  return `${seat}:${history}`;
}
