// The preflop tree v2 (DESIGN §4.2, §12.3): decision nodes, end states, forced folds, units and their outside slots.
// Pure: no I/O. Chips are whole numbers (1 BB = 100). Seats 0..n-1 in preflop order: n-2 is the small blind, n-1 the
// big blind (heads-up: 0 is the small blind and the button, 1 the big blind).
//
// Levels: 0 blinds, 1 open (or isolation over a limp), 2 three-bet, 3 four-bet; an all-in raises the level by one, so
// an all-in over a four-bet is level 4 and uses the four-bet's cap (capAt).
//
// Shape 'full' follows rules 1-9 of the design. Shape 'pushfold' is P2's game (training/pushfold/pf-game.js `play`):
// fold or all-in in turn, then fold or call; the first all-in puts in its whole live stack and a later seat puts in
// min(its live stack, the bar), the bar being min(max(the first all-in, BB), the largest live stack left among the
// others). The same commitment rule closes every all-in of the full shape.
//
// v2 (#498 PR-B2a) adds two rules for a stack per seat, where a short stack can put all its chips in by calling a bet
// larger than its stack (min(the bar, the bet)) with betting still open. Rule 10: a seat with all its chips in is never
// asked again; it is in without a decision and stays counted against the caps through a later raise. Rule 11: an end
// where a seat in the pot has all its chips in is an all-in end (a showdown in pots by layers, no EQR), whatever the
// others keep behind. Trees of equal stacks reach neither rule (test/preflop-solver-stacks.test.js): they are v1's.
//
// A unit is the subtree after the second seat enters voluntarily (anything but a fold or a check). Its outside slots
// are the places outside it that its computation writes to (DESIGN §4.2): the two entrants' previous edges, the root
// vector of a seat whose first decision is inside it, and the root scalar V0 of a seat that never decides and is
// forced to fold or wins without a decision there. Under an ICM spec (#498 PR-B2b, DESIGN §13.4.1) an end state also
// writes the value of every seat that folded before it to that seat's last edge (its fold, or its last decision before a
// forced fold) or to its root scalar V0: a unit's outside slots then also hold the root-part edges of the seats that
// folded before the unit. The slots are not hashed: on the same caps the tree hash is the same for chip EV and ICM, and
// `icm` tells them apart in the tree object (`utility`). The caps are hashed, and six seats in prize money take other caps
// (icm-v1, caps.js) than chip EV, so their trees and hashes differ.
import { BB, SB, TREE_VERSION, checkTables } from './spec.js';
import { capAt } from './caps.js';
import { canonicalJson, sha256Hex } from './identity.js';
import { internal } from './errors.js';

const CHIP_UTILITY = Object.freeze({ kind: 'chip' });

/** Seats in the postflop order (first to act first): small blind, big blind, then seat 0, 1, ...; heads-up BB first. */
export function postflopOrder(n) {
  return n === 2 ? [1, 0] : [n - 2, n - 1, ...Array.from({ length: n - 2 }, (_, i) => i)];
}

export const SLOT_EDGE = 1; // the previous edge of an entrant (a class vector and a scalar)
export const SLOT_ROOT_VECTOR = 2; // the root value of a seat whose first decision is inside the unit
export const SLOT_ROOT_SCALAR = 3; // V0 of a seat that never decides

const tenths = (x) => Math.round(x * 10);

/** The tree of a resolved spec. Throws PREFLOP_SPEC_INVALID when `tables` is not the resolution of `spec`. */
export function buildTree(spec, tables) {
  checkTables(spec, tables);
  const n = spec.seats;
  const { stacks } = spec;
  const pushfold = spec.tree.shape === 'pushfold';
  const caps = tables.caps;
  const sizes = tables.sizes;
  const share10 = tenths(tables.allInShare);
  const posted = new Array(n).fill(0);
  posted[n - 2] = Math.min(SB, stacks[n - 2]);
  posted[n - 1] = Math.min(BB, stacks[n - 1]);
  const antePaid = Math.min(spec.ante, stacks[n - 1] - posted[n - 1]);
  const live = stacks.map((chips, seat) => (seat === n - 1 ? chips - antePaid : chips));
  const order = postflopOrder(n);
  const posIndex = new Array(n);
  order.forEach((seat, i) => { posIndex[seat] = i; });
  const debitOf = (seat, chips) => chips + (seat === n - 1 ? antePaid : 0);

  const nodes = [];
  const terminals = [];
  const forced = [];
  const units = [];
  let edges = 0;

  const biggestOther = (st, seat) => {
    let big = 0;
    for (let j = 0; j < n; j += 1) if (j !== seat && !st.folded[j] && live[j] > big) big = live[j];
    return big;
  };
  const inMaskOf = (st) => {
    let mask = 0;
    for (let s = 0; s < n; s += 1) if (!st.folded[s]) mask |= 1 << s;
    return mask;
  };
  const clone = (st) => ({
    ...st, folded: [...st.folded], cont: [...st.cont], locked: [...st.locked], last: [...st.last], who: [...st.who],
  });

  function terminal(st) {
    const inSeats = [];
    for (let s = 0; s < n; s += 1) if (!st.folded[s]) inSeats.push(s);
    // rule 11: a seat in the pot with all its chips in makes it an all-in end
    const kind = inSeats.length === 1 ? 'fold' : st.allin || inSeats.some((s) => st.cont[s] === live[s]) ? 'allin' : 'flop';
    terminals.push({
      index: terminals.length,
      history: st.hist,
      kind,
      inSeats: Object.freeze(inSeats),
      inMask: inMaskOf(st),
      live: Object.freeze([...st.cont]),
      level: st.level,
      lasts: Int32Array.from(st.last),
      unit: st.unit,
    });
  }

  function raiseTo(st, seat) {
    if (st.level === 0) return st.limped ? sizes.iso : (seat === n - 2 ? sizes.sbOpen : sizes.open);
    const multiple = st.level === 1 ? (posIndex[seat] > posIndex[st.agg] ? sizes.threeBetIp : sizes.threeBetOop) : sizes.fourBet;
    return Math.floor((st.bet * tenths(multiple) + 10 * st.callers * st.bet + 5) / 10); // whole chips, half up
  }

  function walk(st, toAct) {
    let alive = 0;
    for (let s = 0; s < n; s += 1) if (!st.folded[s]) alive += 1;
    if (alive === 1 || toAct.length === 0) {
      terminal(st);
      return;
    }
    const seat = toAct[0];
    const rest = toAct.slice(1);
    const bar = Math.min(live[seat], biggestOther(st, seat));
    let matched = 0; // seats surely in besides `seat`: matched the bet by an action, or all-in
    for (let j = 0; j < n; j += 1) if (j !== seat && !st.folded[j] && st.locked[j]) matched += 1;
    const canCall = matched + 1 <= capAt(caps, st.level);
    const callTo = Math.min(bar, st.bet);
    const acts = [];
    if (st.cont[seat] === live[seat]) { // rule 10: all its chips are in; in without a decision
      const next = clone(st);
      next.locked[seat] = true;
      walk(next, rest);
      return;
    }
    if (st.allin) {
      if (callTo <= st.cont[seat]) { // nothing left to match: in without a decision
        const next = clone(st);
        next.locked[seat] = true;
        walk(next, rest);
        return;
      }
      acts.push('f');
      if (canCall) acts.push('c');
    } else {
      if (st.level === 0) {
        if (seat === n - 1) acts.push('k'); // the big blind after a small blind limp
        else {
          acts.push('f');
          if (seat === n - 2 && !pushfold) acts.push('l');
        }
      } else {
        acts.push('f');
        if (canCall && !pushfold) acts.push('c');
      }
      if (canCall && st.level < 3 && !pushfold) {
        const to = raiseTo(st, seat);
        if (to * 10 < share10 * bar && to > st.bet) acts.push(`r${to}`);
      }
      if (bar > st.bet) acts.push('a');
    }
    if (acts.length === 1) { // one way only: not a decision
      if (acts[0] !== 'f') throw internal(`seat ${seat} has a single action ${acts[0]} after "${st.hist}"`);
      forced.push({
        seat, history: st.hist, edge: st.last[seat], pay: debitOf(seat, st.cont[seat]), unit: st.unit, lasts: Int32Array.from(st.last),
      });
      step(st, seat, 'f', rest, callTo, false);
      return;
    }
    const node = {
      index: nodes.length,
      seat,
      history: st.hist,
      actions: Object.freeze(acts),
      level: st.level,
      prev: st.last[seat],
      edge0: edges,
      unit: st.unit,
      lasts: Int32Array.from(st.last),
      inMask: inMaskOf(st),
      foldPay: debitOf(seat, st.cont[seat]),
    };
    nodes.push(node);
    edges += acts.length;
    acts.forEach((action, i) => {
      const next = clone(st);
      next.last[seat] = node.edge0 + i;
      step(next, seat, action, rest, callTo, true);
    });
  }

  function step(st0, seat, action, rest, callTo, decided) {
    const st = decided ? st0 : clone(st0);
    if (decided) st.hist = `${st0.hist}${st0.hist ? ' ' : ''}${seat}${action}`;
    if (action !== 'f' && action !== 'k' && !st.who[seat]) {
      st.who[seat] = true;
      st.entered += 1;
      if (st.entered === 2) {
        st.unit = units.length;
        units.push({
          index: units.length, key: st.hist, entrants: [st.first, seat], entryLasts: Int32Array.from(st.last), nodes: [], terminals: [], forced: [],
        });
      } else st.first = seat;
    }
    if (action === 'f') {
      st.folded[seat] = true;
      st.locked[seat] = false;
      walk(st, rest);
      return;
    }
    if (action === 'k') {
      st.locked[seat] = true;
      walk(st, rest);
      return;
    }
    if (action === 'l') {
      st.cont[seat] = st.bet;
      st.locked[seat] = true;
      st.limped = true;
      walk(st, rest);
      return;
    }
    if (action === 'c') {
      st.cont[seat] = callTo;
      st.locked[seat] = true;
      st.callers += 1;
      walk(st, rest);
      return;
    }
    const to = action === 'a' ? live[seat] : Number(action.slice(1));
    st.bet = to;
    st.cont[seat] = to;
    st.callers = 0;
    st.agg = seat;
    st.level += 1;
    if (action === 'a') st.allin = true;
    // a raise opens the betting again, except for a seat with all its chips in: it stays in, and counted (rule 10)
    for (let j = 0; j < n; j += 1) st.locked[j] = !st.folded[j] && st.cont[j] === live[j];
    st.locked[seat] = true;
    const next = [];
    for (let k = 1; k < n; k += 1) {
      const j = (seat + k) % n;
      if (!st.folded[j]) next.push(j);
    }
    walk(st, next);
  }

  walk({
    folded: new Array(n).fill(false),
    cont: [...posted],
    locked: new Array(n).fill(false),
    last: new Array(n).fill(-1),
    who: new Array(n).fill(false),
    bet: BB,
    level: 0,
    callers: 0,
    agg: -1,
    limped: false,
    allin: false,
    entered: 0,
    first: -1,
    unit: -1,
    hist: '',
  }, Array.from({ length: n }, (_, i) => i));

  const edgeNode = new Int32Array(edges);
  const edgeUnit = new Int32Array(edges);
  for (const node of nodes) {
    for (let i = 0; i < node.actions.length; i += 1) {
      edgeNode[node.edge0 + i] = node.index;
      edgeUnit[node.edge0 + i] = node.unit;
    }
    if (node.unit >= 0) units[node.unit].nodes.push(node.index);
  }
  for (const t of terminals) if (t.unit >= 0) units[t.unit].terminals.push(t.index);
  forced.forEach((f, i) => { if (f.unit >= 0) units[f.unit].forced.push(i); });
  const icm = spec.utility?.kind === 'icm';
  for (const unit of units) unit.outside = outsideSlots(unit, { nodes, terminals, forced, edgeUnit, icm });

  const hash = sha256Hex(canonicalJson({
    version: TREE_VERSION,
    shape: spec.tree.shape,
    stacks: [...stacks],
    ante: spec.ante,
    antePaid,
    sizesHash: tables.sizesHash,
    caps: [...caps],
    nodes: nodes.map((node) => [node.seat, node.actions, node.prev]),
    terminals: terminals.map((t) => [t.kind, t.live, t.inMask]),
    forced: forced.map((f) => [f.seat, f.edge, f.pay]),
  }));

  return Object.freeze({
    version: TREE_VERSION,
    seats: n,
    shape: spec.tree.shape,
    // (not hashed) the utility its end states are valued in: chip EV, or the spec's ICM utility
    utility: icm ? spec.utility : CHIP_UTILITY,
    stacks: Object.freeze([...stacks]),
    posted: Object.freeze(posted),
    live: Object.freeze(live),
    ante: antePaid,
    caps: Object.freeze([...caps]),
    order: Object.freeze(order),
    posIndex: Object.freeze(posIndex),
    nodes: Object.freeze(nodes.map((node) => Object.freeze(node))),
    terminals: Object.freeze(terminals.map((t) => Object.freeze(t))),
    forced: Object.freeze(forced.map((f) => Object.freeze(f))),
    units: Object.freeze(units.map((unit) => Object.freeze({
      ...unit, entrants: Object.freeze(unit.entrants), nodes: Object.freeze(unit.nodes), terminals: Object.freeze(unit.terminals), forced: Object.freeze(unit.forced),
    }))),
    edges,
    edgeNode,
    edgeUnit,
    hash,
  });
}

/**
 * The outside slots of a unit, in (kind, destination) order, after checking that every write of the unit lands
 * inside it or in one of them (PREFLOP_INTERNAL otherwise). `icm`: its end states also write the seats that folded
 * before them, to an edge of the root part (never another unit's) or to a root scalar.
 */
function outsideSlots(unit, { nodes, terminals, forced, edgeUnit, icm = false }) {
  const edgeSlots = new Set();
  const rootVectors = new Set();
  const rootScalars = new Set();
  const entrantEdges = new Set(unit.entrants.map((seat) => unit.entryLasts[seat]));
  for (const edge of entrantEdges) if (edge < 0 || edgeUnit[edge] === unit.index) throw internal(`unit "${unit.key}": an entrant's edge is not outside it`);
  const write = (edge, seat, scalarKind) => {
    if (edge >= 0) {
      if (edgeUnit[edge] === unit.index) return;
      if (!entrantEdges.has(edge)) throw internal(`unit "${unit.key}" writes to edge ${edge}, outside it and not an entrant's`);
      edgeSlots.add(edge);
    } else if (scalarKind) rootScalars.add(seat);
    else rootVectors.add(seat);
  };
  for (const index of unit.nodes) {
    const node = nodes[index];
    write(node.prev, node.seat, false);
  }
  const writeFolded = (edge, seat) => {
    if (edge >= 0 && edgeUnit[edge] !== unit.index && edgeUnit[edge] !== -1) throw internal(`unit "${unit.key}" writes a folded seat's value to edge ${edge} of another unit`);
    if (edge >= 0 && edgeUnit[edge] !== unit.index) edgeSlots.add(edge);
    else if (edge < 0) rootScalars.add(seat);
  };
  for (const index of unit.terminals) {
    const t = terminals[index];
    for (const seat of t.inSeats) write(t.lasts[seat], seat, true);
    if (icm) for (let seat = 0; seat < t.lasts.length; seat += 1) if ((t.inMask & (1 << seat)) === 0) writeFolded(t.lasts[seat], seat);
  }
  for (const index of unit.forced) {
    const f = forced[index];
    write(f.edge, f.seat, true);
  }
  const slots = [];
  [...edgeSlots].sort((a, b) => a - b).forEach((dest) => slots.push(Object.freeze({ kind: SLOT_EDGE, dest })));
  [...rootVectors].sort((a, b) => a - b).forEach((dest) => slots.push(Object.freeze({ kind: SLOT_ROOT_VECTOR, dest })));
  [...rootScalars].sort((a, b) => a - b).forEach((dest) => slots.push(Object.freeze({ kind: SLOT_ROOT_SCALAR, dest })));
  return Object.freeze(slots);
}
