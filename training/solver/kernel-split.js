// The order of a split solve (pure): one code path for every thread count.
//
// A spot whose first street has a decision and a deal exit is split at the next street. The upper part (the first
// street's block) stays with the caller; below each exit (slot) lie one child block per card, the entries. A shard is
// every entry of one card; shard s (the s-th card of the deck) goes to worker s mod T. One traversal:
//   1. the upper part's top-down pass collects the opponent's reach at every slot (nothing updated);
//   2. the transport evaluates every entry (a worker per shard group, or the same thread);
//   3. each slot's child vectors are summed from 0 in the slot's card order (sumSlot), whoever computed them;
//   4. the upper part's bottom-up pass finishes the values and the updates.
// The sum in 3 is the chance node of cfr.js, card by card, so every number is the one cfr.js computes, and the order
// does not depend on how the shards were dealt out: the bytes are the same for 0, 1 or N threads.
//
// The order is a generator: the same steps drive a transport in the same thread (synchronously) or worker threads
// (asynchronously, tools/solver-workers.js). The pure code never sees a thread.
import { NODE, asCoded, isObject, listOf, plainTyped, wholeTyped } from './kernel-base.js';
import { ownSpot } from './kernel-spot.js';
import { assertBinding, createPart } from './kernel.js';
import { LANES, TABLE_BYTES_PER_HAND, heapPlan, hotChoice, hotEligible, hotOf, laneChoice, levelVectors, runoutsOf } from './kernel-heap.js';
import { pairMass } from './cfr.js';
import { checkUtility, spotUtility, utilityOfPart } from './kernel-utility.js';
import { spotIcm } from './icm-table.js';

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * How a spot is split for `threads`:
 *   { slots, cards (the deck, in order), split (whether shards go to workers), workers (0: none), entries (per holder:
 *     [{ slot, card, cardIndex, ord }]), entryAt (Int32Array: for slot s and card k at 2(s x cards + k), the holder
 *     and the index of the entry in it), pageCells: { upper, slot: [cells of one entry page per slot] } }.
 * With `split` false there is one holder of every entry (the same thread, or one whole worker); with it there is one
 * per worker.
 */
export function planSplit(spot, { threads = 0 } = {}) {
  if (!Number.isInteger(threads) || threads < 0) throw coded('SOLVER_SPEC_INVALID', 'threads');
  const set = spot.templateSet;
  const R = set.templates[set.root];
  const L = spot.layout.templates[set.root];
  const slots = R.exits;
  const cards = Array.from(set.deck);
  // Splitting pays only when there is a street to split at below a decision: an all-in root deals its runouts alone.
  const split = threads >= 2 && slots > 0 && R.decisions > 0;
  const workers = split ? Math.min(threads, cards.length) : 0;
  const holders = split ? workers : 1;
  const entries = Array.from({ length: holders }, () => []);
  const entryAt = new Int32Array(2 * slots * cards.length);
  const dsizeOf = (slot) => spot.layout.templates[R.exitTemplate[slot]].dsize;
  // Shard by shard, slot by slot inside a shard.
  for (let k = 0; k < cards.length; k += 1) {
    const holder = split ? k % workers : 0;
    for (let s = 0; s < slots; s += 1) {
      const at = 2 * (s * cards.length + k);
      entryAt[at] = holder;
      entryAt[at + 1] = entries[holder].length;
      entries[holder].push({ slot: s, card: cards[k], cardIndex: k, ord: L.exitDBase[s] + k * dsizeOf(s) });
    }
  }
  const pageCells = { upper: L.cells, slot: Array.from({ length: slots }, (_, s) => spot.layout.templates[R.exitTemplate[s]].size) };
  return { threads, slots, cards, split, workers, entries, entryAt, pageCells };
}

/**
 * Slot s's child sum: the entries of slot s, card by card in the deck's order, added from 0 into `dst` at s x n.
 * `outs[h]` holds holder h's child vectors (its entry e at e x n).
 */
export function sumSlot(plan, outs, n, s, dst) {
  const base = s * n;
  for (let i = 0; i < n; i += 1) dst[base + i] = 0;
  for (let k = 0; k < plan.cards.length; k += 1) {
    const at = 2 * (s * plan.cards.length + k);
    const src = outs[plan.entryAt[at]];
    const from = plan.entryAt[at + 1] * n;
    for (let i = 0; i < n; i += 1) dst[base + i] += src[from + i];
  }
}

/**
 * Where the decision at a query's address is held. An address is { slot, deal, exit, next, node }: slot -1 for the root
 * block (deal, exit and next are -1 then); otherwise an exit of the root block and the deck index of the card dealt
 * there (deal), and then exit -1 for that card's block, or an exit of that block and the index of the card dealt below
 * it among the cards left (next). `node` is the decision's node in its template. Returns { holder (-1: the upper part),
 * part (the address that part reads, kernel.js instanceOf), player, actions, cards (dealt since the root), address (a
 * plain copy of the fields read: what is passed on, so that a field is read once and a worker is sent the same numbers) };
 * SOLVER_SPEC_INVALID for anything that is not a decision of the spot.
 */
export function resolveAddress(spot, plan, address) {
  const bad = () => coded('SOLVER_SPEC_INVALID', 'address');
  if (!isObject(address)) throw bad();
  const { slot, deal, exit, next, node } = address;
  if (![slot, deal, exit, next, node].every(Number.isInteger)) throw bad();
  const { templates, root } = spot.templateSet;
  let t = root;
  let holder = -1;
  let entry = -1;
  const cards = [];
  if (slot === -1) {
    if (deal !== -1 || exit !== -1 || next !== -1) throw bad();
  } else {
    if (slot < 0 || slot >= plan.slots || deal < 0 || deal >= plan.cards.length) throw bad();
    const at = 2 * (slot * plan.cards.length + deal);
    holder = plan.entryAt[at];
    entry = plan.entryAt[at + 1];
    t = templates[root].exitTemplate[slot];
    cards.push(plan.cards[deal]);
    if (exit === -1) {
      if (next !== -1) throw bad();
    } else {
      if (exit < 0 || exit >= templates[t].exits || next < 0 || next >= spot.layout.templates[t].cardCount) throw bad();
      t = templates[t].exitTemplate[exit];
      // The kernel's deal loop: the deck in order, the cards dealt before left out.
      cards.push(plan.cards.filter((card) => card !== cards[0])[next]);
    }
  }
  const T = templates[t];
  if (node < 0 || node >= T.size || T.kind[node] !== NODE.DECISION) throw bad();
  return { holder, part: { entry, exit, next, node }, player: T.player[node], actions: T.childCount[node], cards,
    address: { slot, deal, exit, next, node } };
}

/**
 * A strategy query's addresses, checked before anything runs (a refusal leaves a solver as it was): a list of
 * resolveAddress's answers, or SOLVER_SPEC_INVALID.
 */
export function strategyQuery(spot, plan, addresses) {
  if (!Array.isArray(addresses)) throw coded('SOLVER_SPEC_INVALID', 'addresses');
  return listOf(addresses, addresses.length).map((address) => resolveAddress(spot, plan, address));
}

/**
 * A values query, checked before anything runs: the decision at `address` is player `pl`'s, and `opp` is the
 * opponent's reach there (a Float64Array of its hands, each in [0, 1], 0 for a hand holding a card dealt since the
 * root). Returns { at (resolveAddress), opp (a copy: what is checked is what runs, whatever the caller does with `opp`) }.
 */
export function valuesQuery(spot, plan, address, pl, opp) {
  const at = resolveAddress(spot, plan, address);
  if ((pl !== 0 && pl !== 1) || at.player !== pl) throw coded('SOLVER_SPEC_INVALID', 'the player does not act there');
  if (plainTyped(opp, 'Float64Array')?.length !== spot.hands[1 - pl].c1.length) throw coded('SOLVER_SPEC_INVALID', 'reach');
  const copy = Float64Array.from(opp);
  for (let j = 0; j < copy.length; j += 1) if (!(copy[j] >= 0 && copy[j] <= 1)) throw coded('SOLVER_SPEC_INVALID', 'reach');
  // As cfr.js valuesAt takes it: no reach for a hand holding a card dealt since the root (the kernel's showdowns count on
  // it, and cfr.js's do not).
  const { c1, c2 } = spot.hands[1 - pl];
  for (let j = 0; j < copy.length; j += 1) {
    if (copy[j] !== 0 && (at.cards.includes(c1[j]) || at.cards.includes(c2[j]))) throw coded('SOLVER_SPEC_INVALID', 'reach for a hand holding a dealt card');
  }
  return { at, opp: copy };
}

/**
 * A query of a hand that is not of the ranges (#542), checked as a values query is: `mine` its two cards (ints), neither
 * of the board nor dealt since the root. The opponent's reach is a copy with 0 for every hand that holds one of them.
 * Returns { at, mine, opp }.
 */
export function outsideQuery(spot, plan, address, pl, mine, opp) {
  const query = valuesQuery(spot, plan, address, pl, opp);
  const cards = Array.isArray(mine) && mine.length === 2 ? listOf(mine, 2) : null;
  const held = (card) => spot.board.includes(card) || query.at.cards.includes(card);
  if (!cards || !cards.every((card) => Number.isInteger(card) && card >= 0 && card < 52) || cards[0] === cards[1] || cards.some(held)) {
    throw coded('SOLVER_SPEC_INVALID', 'hand');
  }
  const { c1, c2 } = spot.hands[1 - pl];
  for (let j = 0; j < query.opp.length; j += 1) if (cards.includes(c1[j]) || cards.includes(c2[j])) query.opp[j] = 0;
  return { at: query.at, mine: cards, opp: query.opp };
}

/** A transport that evaluates every entry in this thread: one shard part holding them all. */
export function sameThreadTransport({ spot, plan, utility, lanes = null, binding = null, locks = null, hot = false }) {
  if (plan.split) throw coded('SOLVER_INTERNAL', 'a split plan needs workers');
  const shard = createPart({ spot, utility, lanes, role: 'shard', entries: plan.entries[0], binding, locks, hot });
  const count = plan.entries[0].length;
  const outs = [new Float64Array(count * shard.size[0]), new Float64Array(count * shard.size[1])];
  return {
    sync: true,
    shard,
    eval({ previous, pl, mode, reach, slots = null }) {
      shard.begin(previous);
      shard.evaluate(pl, mode, reach, outs[pl], slots);
      return [outs[pl]];
    },
    strategies: ({ groups }) => groups.map(({ addresses }) => addresses.map((address) => shard.averageAt(address))),
    values: ({ address, pl, opp }) => shard.valuesFrom(address, pl, opp),
    outsideAt: ({ address, pl, mine, opp }) => shard.outsideFrom(address, pl, mine, opp),
    outside: ({ pl, mine, reach, slots }) => [shard.outsideEvaluate(pl, mine, reach, slots, outs[pl])],
  };
}

// A request of the order to its transport: an evaluation of the entries, or a query's strategies or values.
const ASKED = { strategies: 'strategies', values: 'values', outside: 'outside', outsideAt: 'outsideAt' };
const ask = (transport, request) => transport[ASKED[request.kind] ?? 'eval'](request);

// `stop()` throws once the solver is broken: checked after every answer (and, asynchronously, after every wait), a
// failure that lands while a traversal is out (a close over the last answer) ends it there, before the upper part or
// the iteration count is touched again.
function runSync(steps, transport, stop) {
  let step = steps.next();
  while (!step.done) {
    const answer = ask(transport, step.value);
    stop();
    step = steps.next(answer);
  }
  return step.value;
}

async function runAsync(steps, transport, stop) {
  let step = steps.next();
  while (!step.done) {
    const answer = await ask(transport, step.value);
    stop();
    step = steps.next(answer);
  }
  return step.value;
}

/**
 * The solve: the upper part, a transport for the entries, and the order of the traversals. `iterate()` and
 * `exploitability()` return their result (a synchronous transport) or a promise of it (an asynchronous one).
 *   iterate()         one DCFR iteration (both players); the iteration count rises only once both traversals are done
 *   exploitability()  chip EV: cfr.js's number; a general utility: { gains: [g0, g1] } (best response minus value)
 * One operation at a time: another one asked for meanwhile is refused with SOLVER_BUSY and changes nothing (two
 * traversals at once would write each other's reach and sums). A traversal that fails leaves the solver broken: the
 * iteration is not counted and every later call is refused with the failure's code (fail-closed: half an iteration
 * is never read as a whole one). `intact`, if given, is called before every operation and again before its result is
 * taken, and breaks it by throwing (storage whose memory was taken away, between operations or during one) or through
 * breakWith (a solve cancelled meanwhile). Whether the solver is broken is asked last: from there to the result being
 * taken nothing else runs. `plan`, `upper` and `transport` are its caller's own, who hands none of them out.
 */
export function createSplitSolver({ spot, plan, upper, transport, utility, intact = null }) {
  const own = ownSpot(spot);
  utilityOfPart(own, utility);
  const { hands } = own;
  const size = [hands[0].c1.length, hands[1].c1.length];
  const { slots } = plan;
  const reach = [new Float64Array(slots * size[1]), new Float64Array(slots * size[0])];
  const sums = [new Float64Array(slots * size[0]), new Float64Array(slots * size[1])];
  const pairs = pairMass(hands);
  // A child vector is a sum over the opponent's hands of reach (at most 1 each) times a utility (at most `bound`).
  const limit = [2 * utility.bound * size[1], 2 * utility.bound * size[0]];
  const counts = plan.entries.map((list) => list.length);
  let iteration = 0;
  let broken = null;
  let running = false;

  // The child vectors of one traversal, in a new list: all of them read, then each checked over the length it has
  // (plainTyped: an ordinary buffer, no member of its own). What is checked here is what is summed.
  function checkOuts(outs, pl) {
    const checked = listOf(outs, counts.length);
    if (checked === null) throw coded('SOLVER_INTERNAL', 'child vectors');
    const n = size[pl];
    for (let h = 0; h < counts.length; h += 1) {
      const out = checked[h];
      const typed = plainTyped(out, 'Float64Array');
      if (typed?.length !== counts[h] * n) throw coded('SOLVER_INTERNAL', 'child vectors');
      for (let i = 0; i < typed.length; i += 1) if (!(Math.abs(out[i]) <= limit[pl])) throw coded('SOLVER_INTERNAL', 'a child value is out of range');
    }
    return checked;
  }

  function* traversal(pl, mode, previous) {
    if (slots > 0) {
      upper.topDown(pl, mode, reach[pl]);
      const outs = checkOuts(yield { previous, pl, mode, reach: reach[pl] }, pl);
      for (let s = 0; s < slots; s += 1) sumSlot(plan, outs, size[pl], s, sums[pl]);
    }
    return upper.bottomUp(pl, mode, sums[pl]);
  }

  function* iterateSteps() {
    const previous = iteration;
    upper.begin(previous);
    yield* traversal(0, 0, previous);
    yield* traversal(1, 0, previous);
    return previous + 1;
  }

  function* exploitabilitySteps() {
    if (!utility.general) {
      const first = (yield* traversal(0, 1, iteration)) / pairs;
      const second = (yield* traversal(1, 1, iteration)) / pairs;
      const gap = (first + second) / 2;
      // A best response cannot do worse than the strategy it responds to (cfr.js exploitability).
      if (!Number.isFinite(gap) || gap < -1e-9 * (1 + Math.abs(first) + Math.abs(second))) throw coded('SOLVER_INTERNAL', 'exploitability is not a non-negative number');
      return Math.max(0, gap);
    }
    const gains = [];
    for (let pl = 0; pl < 2; pl += 1) {
      const best = (yield* traversal(pl, 1, iteration)) / pairs;
      const value = (yield* traversal(pl, 2, iteration)) / pairs;
      const gain = best - value;
      if (!Number.isFinite(gain) || gain < -1e-9 * (1 + Math.abs(best) + Math.abs(value))) throw coded('SOLVER_INTERNAL', 'a best-response gain is not a non-negative number');
      gains.push(Math.max(0, gain));
    }
    return { gains };
  }

  // ---- queries: of a stopped solve, nothing written
  // A strategy as a holder answered it: actions x n probabilities, the whole of its buffer (an answer is kept as it came).
  // Each answer is that of its own decision or child: no two in one buffer.
  const apart = (list, what) => {
    if (new Set(list.map((value) => value.buffer)).size !== list.length) throw coded('SOLVER_INTERNAL', `${what} share a buffer`);
    return list;
  };
  function checkStrategy(value, { player, actions }) {
    const typed = wholeTyped(value, 'Float64Array', actions * size[player]);
    if (!typed) throw coded('SOLVER_INTERNAL', 'a strategy of the wrong shape');
    for (let i = 0; i < typed.length; i += 1) if (!(value[i] >= 0 && value[i] <= 1)) throw coded('SOLVER_INTERNAL', 'a strategy is out of range');
    return value;
  }
  function* strategySteps(found) {
    const out = new Array(found.length);
    const groups = [];
    const byHolder = new Map();
    found.forEach(({ holder, part, player, actions }, k) => {
      if (holder === -1) { out[k] = upper.averageAt(part); return; }
      let group = byHolder.get(holder);
      if (!group) { byHolder.set(holder, group = { holder, addresses: [], lengths: [], at: [] }); groups.push(group); }
      group.addresses.push(part);
      group.lengths.push(actions * size[player]);
      group.at.push(k);
    });
    if (groups.length > 0) {
      // `lengths` for a transport that checks what its workers answer (tools/solver-workers.js); not sent to them.
      const answers = listOf(yield { kind: 'strategies', groups: groups.map(({ holder, addresses, lengths }) => ({ holder, addresses, lengths })) }, groups.length);
      if (answers === null) throw coded('SOLVER_INTERNAL', 'strategies');
      groups.forEach((group, g) => {
        const list = listOf(answers[g], group.at.length);
        if (list === null) throw coded('SOLVER_INTERNAL', 'strategies');
        group.at.forEach((k, x) => { out[k] = checkStrategy(list[x], found[k]); });
      });
    }
    return apart(out, 'strategies');
  }
  // Player `pl`'s values at each child of its decision: the upper part's from the exits below it (only those slots
  // are evaluated), an entry's by its holder. A traversal of the order (slot sums from 0 in card order), so the numbers
  // are cfr.js's whatever the thread count.
  function* valuesSteps({ holder, part, actions }, pl, opp) {
    if (holder === -1) {
      // No slot below the decision (a river spot has none at all): nothing is brought down (kernel.js topDownFrom).
      const below = upper.topDownFrom(part, pl, opp, reach[pl]);
      if (below.length > 0) {
        const outs = checkOuts(yield { previous: iteration, pl, mode: 2, reach: reach[pl], slots: below }, pl);
        for (const s of below) sumSlot(plan, outs, size[pl], s, sums[pl]);
      }
      return upper.bottomUpFrom(part, pl, opp, sums[pl]);
    }
    const answer = listOf(yield { kind: 'values', holder, address: part, pl, opp, actions }, actions);
    if (answer === null) throw coded('SOLVER_INTERNAL', 'values');
    return apart(answer.map((value) => {
      const typed = wholeTyped(value, 'Float64Array', size[pl]);
      if (!typed) throw coded('SOLVER_INTERNAL', 'values of the wrong shape');
      for (let i = 0; i < typed.length; i += 1) if (!(Math.abs(value[i]) <= limit[pl])) throw coded('SOLVER_INTERNAL', 'a value is out of range');
      return value;
    }), 'values');
  }
  // The value of a hand that is not of the ranges at each child of player `pl`'s decision: as valuesSteps reads the
  // range's, but one number an entry. A slot's is the sum over its cards in the deck's order, over the cards left for the
  // dealer once both players hold two (cfr.js's chance node, as solution.js outsideNumbers reads it).
  function* outsideSteps({ holder, part, actions }, pl, mine, opp) {
    // `used`: the numbers at the front that are the answer (an entry's vector is a traversal's, of `length`).
    const answered = (value, length, used = length) => {
      const typed = wholeTyped(value, 'Float64Array', length);
      if (!typed) throw coded('SOLVER_INTERNAL', 'values of the wrong shape');
      for (let i = 0; i < used; i += 1) if (!(Math.abs(value[i]) <= limit[pl])) throw coded('SOLVER_INTERNAL', 'a value is out of range');
      return value;
    };
    if (holder !== -1) return answered(yield { kind: 'outsideAt', holder, address: part, pl, mine, opp, actions }, actions);
    const below = upper.topDownFrom(part, pl, opp, reach[pl]);
    // The slots' values go into a traversal's slot sums, which the next one adds again.
    const exits = sums[pl];
    if (below.length > 0) {
      const lists = listOf(yield { kind: 'outside', pl, mine, reach: reach[pl], slots: below }, counts.length);
      if (lists === null) throw coded('SOLVER_INTERNAL', 'values');
      const checked = lists.map((value, h) => answered(value, counts[h] * size[pl], counts[h]));
      const cards = 52 - own.board.length - 4;
      for (const s of below) {
        let total = 0;
        for (let k = 0; k < plan.cards.length; k += 1) {
          const at = 2 * (s * plan.cards.length + k);
          total += checked[plan.entryAt[at]][plan.entryAt[at + 1]];
        }
        exits[s] = total / cards;
      }
    }
    return upper.outsideUpFrom(part, pl, mine, opp, exits);
  }

  // The first failure stays (breakWith may have come first). Whatever was thrown becomes a coded error without
  // converting it to text (asCoded), so a failure is always recorded; an allocation that fails inside a traversal
  // (a RangeError) is SOLVER_TOO_LARGE, as everywhere in the kernel.
  // What is given out is a new error each time: the one kept is never in a caller's hands.
  const fail = (thrown) => {
    if (!broken) broken = asCoded(thrown);
    throw refuse();
  };
  const stop = () => { if (broken) throw refuse(); };
  const refuse = () => (broken ? coded(broken.code, broken.message) : running ? coded('SOLVER_BUSY', 'another operation is running') : null);
  function run(steps, done) {
    const refused = refuse();
    if (transport.sync) {
      if (refused) throw refused;
      running = true;
      try {
        let result;
        // Checked once more just before the result is taken, as below.
        try { intact?.(); stop(); result = runSync(steps, transport, stop); intact?.(); stop(); } catch (error) { fail(error); }
        return done(result);
      } finally { running = false; }
    }
    // An asynchronous solve answers with a promise, a refusal too.
    if (refused) return Promise.reject(refused);
    running = true;
    const solve = async () => { intact?.(); stop(); return runAsync(steps, transport, stop); };
    // Checked once more just before the result is taken: nothing is committed by a broken solver.
    return solve().then((result) => { intact?.(); stop(); return done(result); }).catch(fail).finally(() => { running = false; });
  }

  return {
    // The spot it solves (its description, which says the game: a tournament spot's names its ICM utility).
    description: own.description,
    get iteration() { return iteration; },
    get broken() { return broken ? refuse() : null; },
    /** What another operation would be refused with now (the failure, or SOLVER_BUSY), or null. */
    get refusal() { return refuse(); },
    pairs,
    iterate() { return run(iterateSteps(), (next) => { iteration = next; return iteration; }); },
    exploitability() { return run(exploitabilitySteps(), (value) => value); },
    /** Player `pl`'s value with both players on their average strategies (cfr.js gameValue; per pair). */
    gameValue(pl) {
      if (pl !== 0 && pl !== 1) throw coded('SOLVER_SPEC_INVALID', 'player');
      return run((function* value() { return (yield* traversal(pl, 2, iteration)) / pairs; })(), (value) => value);
    },
    /**
     * The average strategies of the decisions at `addresses` (resolveAddress), each as cfr.js averageStrategy gives it.
     * Nothing is written. Refused, as the others are, while another operation runs or once the solver is broken.
     */
    strategies(addresses) {
      return run(strategySteps(strategyQuery(own, plan, addresses)), (value) => value);
    },
    /**
     * Player `pl`'s values at each child of its decision at `address`, from the opponent's reach `opp` there (a
     * Float64Array of the opponent's hands, each in [0, 1]): what cfr.js valuesAt gives for each child. Nothing is written.
     */
    valuesBelow(address, pl, opp) {
      const query = valuesQuery(own, plan, address, pl, opp);
      return run(valuesSteps(query.at, pl, query.opp), (value) => value);
    },
    /**
     * The value of the hand `mine` (two cards the ranges need not hold) at each child of player `pl`'s decision at
     * `address`, from the opponent's reach `opp` there, the opponent on its average strategy and the hand at its best at
     * every later decision (solution.js outsideNumbers). Nothing is written.
     */
    outsideBelow(address, pl, mine, opp) {
      const query = outsideQuery(own, plan, address, pl, mine, opp);
      return run(outsideSteps(query.at, pl, query.mine, query.opp), (value) => value);
    },
    /** Marks the solver broken from outside (a coordinator that lost a worker). */
    breakWith(error) { if (!broken) broken = asCoded(error); },
  };
}

/**
 * The storage of a solve in the canonical order: the upper page, then slot by slot, card by card, each entry's page.
 * `upperPages` and `holderPages[h]` are { regrets, sums } as the parts hold them.
 */
export function canonicalPages(plan, upperPages, holderPages) {
  const regrets = [upperPages.regrets[0]];
  const sums = [upperPages.sums[0]];
  for (let s = 0; s < plan.slots; s += 1) {
    for (let k = 0; k < plan.cards.length; k += 1) {
      const at = 2 * (s * plan.cards.length + k);
      const pages = holderPages[plan.entryAt[at]];
      regrets.push(pages.regrets[plan.entryAt[at + 1]]);
      sums.push(pages.sums[plan.entryAt[at + 1]]);
    }
  }
  return { regrets, sums };
}

/** The page lengths of the canonical order, for checking what a worker sends. */
export function canonicalPageCells(plan) {
  const out = [plan.pageCells.upper];
  for (let s = 0; s < plan.slots; s += 1) for (let k = 0; k < plan.cards.length; k += 1) out.push(plan.pageCells.slot[s]);
  return out;
}

/**
 * A solve in this thread (threads: 0): the upper part, a shard of every entry, the split order. `binding` (shared
 * storage, kernel-tree.js bindStorage) makes both parts write into another solver's arrays instead of pages. `check`, if
 * given, is called wherever the storage is checked (before an operation, before its result is taken, before the pages
 * are given out) and may end the solve through solver.breakWith. `locks` (kernel.js checkLocks) are the decisions whose
 * player does not choose. `hot` (kernel.js createPart) asks for the shard's loops in WebAssembly; the upper part, a few
 * dozen decisions, is always on ordinary arrays.
 */
export function createLocalSolver({ spot: given, utility = null, lanes = null, binding = null, check = null, locks = null, hot = false }) {
  const spot = ownSpot(given);
  const internal = checkUtility(spot, utility ?? spotUtility(spot));
  const plan = planSplit(spot, { threads: 0 });
  const upper = createPart({ spot, utility: internal, lanes, role: 'upper', binding, locks });
  const transport = sameThreadTransport({ spot, plan, utility: internal, lanes, binding, locks, hot });
  // The storage is out of these hands: shared, or given out by pages(). A buffer transferred elsewhere leaves its
  // array empty, which would be solved on as nothing.
  const own = () => canonicalPages(plan, upper.pages(), [transport.shard.pages()]);
  const cells = canonicalPageCells(plan);
  const held = binding ? null : own();
  const intact = () => {
    check?.();
    if (binding) { assertBinding(binding); return; }
    for (const pages of [held.regrets, held.sums]) {
      pages.forEach((page, k) => { if (plainTyped(page, 'Float32Array')?.length !== cells[k]) throw coded('SOLVER_INTERNAL', 'storage whose memory was taken away'); });
    }
  };
  const solver = createSplitSolver({ spot, plan, upper, transport, utility: internal, intact });
  // What a part chose and holds, for diagnostics; the parts themselves stay here, since their traversals and pages
  // would show the storage of a solve that failed.
  const describe = (part) => Object.freeze({ storageBytes: part.storageBytes, engine: part.engine, heaps: part.heaps,
    lanes: Object.freeze({ forced: part.lanes.forced, blocks: part.lanes.blocks, fold: part.lanes.fold, showdown: part.lanes.showdown }) });
  const parts = Object.freeze({ upper: describe(upper), shard: describe(transport.shard) });
  return {
    solver,
    /** The plan of the solve (planSplit), another copy of it: the solve finds its storage by its own. */
    plan: planSplit(spot, { threads: 0 }),
    parts,
    /**
     * Canonical pages (the arrays themselves), or null with shared storage. Refused while an operation runs and, with
     * the failure's code, once the solver is broken (either may have updated part of the storage), and when memory was
     * taken away from it.
     */
    pages() {
      const refused = () => { const { refusal } = solver; if (refusal) throw refusal; };
      refused();
      intact();
      refused();
      return binding ? null : own();
    },
    // Of the solve: no block is in both parts.
    lanes: Object.freeze({ forced: lanes, blocks: parts.upper.lanes.blocks + parts.shard.lanes.blocks, fold: parts.upper.lanes.fold + parts.shard.lanes.fold,
      showdown: parts.upper.lanes.showdown + parts.shard.lanes.showdown }),
  };
}

// ------------------------------------------------------------ memory
// Fixed bytes of a process and of each worker thread (code, heap, the V8 isolate), measured (PR body, issue 412).
export const BASE_BYTES = Object.freeze({ process: 64 * 1024 ** 2, worker: 24 * 1024 ** 2 });

function templateBytes(spot) {
  let bytes = 0;
  for (const T of spot.templateSet.templates) {
    // kind, player (1 byte), amount, terminal commits (8 and 16), five Int32 per node, kids, exits; ~96 bytes of object
    // per decision's actions.
    bytes += T.size * (1 + 1 + 8 + 16 + 4 * 5) + 4 * T.kids.length + 4 * T.exits + 6 * 8 * T.size + 96 * T.decisions;
  }
  for (const L of spot.layout.templates) bytes += 4 * L.cellOffset.length + 16 * L.exitBase.length;
  return bytes;
}

/**
 * The vectors of a part's query arena (kernel.js childValues): a query that starts inside a block walks the rest of it on
 * levels of its own, one for each depth under the block's root, shared by every block of the part and kept once made.
 * Counted as levelVectors counts (a decision two vectors an action) from the root's children down, the largest of each
 * depth over the blocks the part walks (the upper part the root's, if it is one; a shard the others).
 */
export function queryArenaVectors(spot, choice, shard) {
  const { root, templates } = spot.templateSet;
  const vectors = []; // of each depth under a block's root
  templates.forEach((T, t) => {
    if (!choice[t] || (t === root) === shard) return;
    const below = new Uint16Array(T.size); // a node comes after its parent
    for (let node = 0; node < T.size; node += 1) {
      if (T.kind[node] !== NODE.DECISION) continue;
      if (below[node] > 0) vectors[below[node]] = Math.max(vectors[below[node]] ?? 0, 2 * T.childCount[node]);
      for (let a = 0; a < T.childCount[node]; a += 1) below[T.kids[T.childStart[node] + a]] = below[node] + 1;
    }
  });
  return vectors.reduce((sum, count) => sum + count, 0);
}

/**
 * The tables a part makes the first time it answers a query (kernel.js depths and queryBase), in bytes: for every
 * template of the spot, each node's depth under the template's root and the node of each exit (kept), and the deepest a
 * traversal goes below each template (made once, in a part with a lane block, which has an arena). 4-byte integers. The
 * same for every part that answers queries (a whole worker has two).
 */
export function queryTableBytes(spot) {
  const { templates } = spot.templateSet;
  return 4 * templates.reduce((sum, T) => sum + T.size + T.exits + 1, 0);
}

// What a part keeps from its first query on: its arena, and its tables. The heaps of a shard share them.
const keptBytes = (spot, choice, shard) => queryArenaVectors(spot, choice, shard) * 8 * Math.max(...spot.layout.counts) + queryTableBytes(spot);
/** Those of an estimate that have a shard: its workers, or with none the coordinator. */
const shardHolders = ({ coordinator, workers }) => (workers.length > 0 ? workers : [coordinator]);

/**
 * What one solve holds at once, from preparation to the end of its last operation (the export of its storage included,
 * unless `hot`), for `threads` (0: this thread, 1: one
 * whole worker, 2+: shard workers). The storage, the strength tables and the scratch memory are exact (the bytes the
 * parts allocate); messages and templates are estimates; the fixed base of a process and of a worker is measured.
 * Returns { total, storage, coordinator: {...}, workers: [{...}] }, each holder with its share; with `locks` also what
 * they take, `locks`, counted once in `total` and in nobody's share (one copy on shared memory, whoever reads it).
 *
 * With `hot` (kernel-heap.js hotOf), of a solve whose shards can be hot, the shards are counted as the heaps they would
 * be: `scratch` is then what the heaps have besides storage and tables, with what the part keeps outside them. Such a
 * share has `hot`: { heaps (the bytes of each), storage (what is in them), kept (what queries leave in the shard) }; one
 * whose entries do not fit a heap has none and is counted as ever. The memory of a heap cannot be handed to another
 * thread, so an export copies it: `exportBytes` says what the solve then holds at most (exportNeed), and is not in
 * `total`, because a flop solve of the lab exports nothing. Whoever admits one that will be exported has to ask for it.
 *
 * Not counted: the JavaScript objects of a part, which each heap of a shard has for itself. On a small spot they are about
 * 80 KB for each heap after the first (0.66 MB more with 9 heaps than with one, 3.8 MB with 49); on a large spot they were
 * not measured. Whether to count them is left for later.
 */
export function estimateKernelBytes(given, { threads = 0, lanes = null, general = null, locks = null, hot: asked = false } = {}) {
  const spot = ownSpot(given);
  // Unless told, the utility the spot's description says (kernel-utility.js spotUtility): every caller then estimates
  // the solve that will run.
  if (general === null) general = spotIcm(spot) !== null;
  const plan = planSplit(spot, { threads });
  const n = spot.layout.counts;
  const maxN = Math.max(n[0], n[1]);
  const perTable = (n[0] + n[1]) * TABLE_BYTES_PER_HAND;
  const templates = templateBytes(spot);
  const { templates: T, root } = spot.templateSet;
  const choice = laneChoice(T, lanes, general);
  const hot = hotOf(asked);
  const heaped = hot && hotEligible({ spot, general, lanes, locks }) ? hotChoice(T) : null;
  let maxActions = 1;
  for (const template of T) for (let node = 0; node < template.size; node += 1) if (template.childCount[node] > maxActions) maxActions = template.childCount[node];
  // What a part makes to work with. From the start (createPart's scratchBytes): the arenas, lanes and node lists for the
  // largest block it walks in three passes, the upper part the root's, a shard one of the others; a strategy, three sweep
  // vectors and the card sums; the reach and the values at the root; each hand's twin, the hands by card and the lanes'
  // places. Then the vectors of its levels.
  const largestOf = (chosen, shard) => {
    let largest = 0;
    T.forEach((template, t) => { if (chosen[t] && (t !== root) === shard) largest = Math.max(largest, template.size); });
    return largest;
  };
  // What every part makes on ordinary arrays, on a heap or not.
  const common = (largest) => 4 * 4 * largest + 8 * ((maxActions + 3) * maxN + 52) + (2 * 8 + 3 * 4) * (n[0] + n[1]) + 16 * LANES;
  const scratchOf = (shard) => {
    const largest = largestOf(choice, shard);
    return (largest > 0 ? 8 * (2 * (largest + 1) * maxN + 2 * LANES * maxN + LANES * 52) : 0) + common(largest)
      + levelVectors(spot, choice, shard) * 8 * maxN;
  };
  const scratch = { upper: scratchOf(false), shard: scratchOf(true) };
  const entryBytes = (list) => list.reduce((total, { slot }) => total + plan.pageCells.slot[slot] * 8, 0);
  // A holder: of the upper part, of a shard (the entries of `list`), or of both. Each part makes the templates and the
  // layout for itself, next to the holder's own and the ones it was given.
  const holder = (list, upper, shard) => {
    const parts = upper + shard;
    const storage = entryBytes(list) + (upper ? plan.pageCells.upper * 8 : 0);
    const planned = shard && heaped ? heapPlan(spot, list, hot.limit) : null;
    const heaps = planned ? planned.heaps : [];
    // (Of a flop spot, and only of one are there heaps, the upper part reaches no runout.)
    const tables = (planned ? heaps.reduce((sum, { runouts }) => sum + runouts, 0) : runoutsOf(spot, list)) * perTable;
    const below = planned ? heaps.reduce((sum, heap) => sum + heap.bytes - heap.storage - heap.runouts * perTable + common(largestOf(heaped, true)), 0) : scratch.shard;
    // The child vectors of its entries (both players) and the slot reach it reads.
    const messages = list.length * 8 * (n[0] + n[1]) + plan.slots * 8 * maxN;
    return { storage, tables, scratch: (upper ? scratch.upper : 0) + (shard ? below : 0), messages, templates: templates * (parts + 2),
      ...(planned ? { hot: { heaps: heaps.map(({ bytes }) => bytes), storage: entryBytes(list), kept: keptBytes(spot, heaped, true) } } : {}) };
  };
  const total = (share) => share.storage + share.tables + share.scratch + share.messages + share.templates + share.base;
  let coordinator;
  const workers = [];
  // The split order's own buffers: slot reach and sums for both players.
  const order = plan.slots * 8 * 2 * (n[0] + n[1]);
  if (threads === 0) {
    coordinator = { ...holder(plan.entries[0], true, true), base: BASE_BYTES.process };
    coordinator.messages += order;
  } else if (!plan.split) {
    coordinator = { storage: 0, tables: 0, scratch: 0, messages: 0, templates: templates * 2, base: BASE_BYTES.process };
    const share = { ...holder(plan.entries[0], true, true), base: BASE_BYTES.worker };
    share.messages += order;
    workers.push(share);
  } else {
    const upper = holder([], true, false);
    // Every worker's child vectors arrive at the coordinator; a transfer holds them twice for a moment.
    const arriving = plan.entries.reduce((sum, list) => sum + list.length * 8 * maxN * 2, 0);
    coordinator = { ...upper, messages: upper.messages + order + arriving, base: BASE_BYTES.process };
    for (const list of plan.entries) workers.push({ ...holder(list, false, true), base: BASE_BYTES.worker });
  }
  coordinator.total = total(coordinator);
  for (const share of workers) share.total = total(share);
  const lockBytes = locks === null ? 0 : locks.index.byteLength + locks.cells.byteLength;
  const estimate = { total: coordinator.total + workers.reduce((sum, share) => sum + share.total, 0) + lockBytes, storage: spot.layout.cells * 8, coordinator, workers,
    ...(locks === null ? {} : { locks: lockBytes }) };
  if (heaped) {
    // What the parts keep of queries: the upper part's, and each shard's, in heaps or not.
    estimate.kept = keptBytes(spot, choice, false) + shardHolders(estimate).reduce((sum, { hot }) => sum + (hot ? hot.kept : keptBytes(spot, choice, true)), 0);
    estimate.exportBytes = exportNeed(estimate, estimate.total, () => true);
  }
  return estimate;
}

/**
 * What a solve of `estimate` (one with `hot`) that holds `total` bytes holds at most while its storage is exported: a copy
 * of what is in heaps, all of them at once, and what queries left behind. `wasm(h)`: whether the shard of holder h (a
 * worker, or this thread) is in heaps after all.
 */
export function exportNeed(estimate, total, wasm) {
  return total + estimate.kept + shardHolders(estimate).reduce((sum, { hot }, h) => sum + (hot && wasm(h) ? hot.storage : 0), 0);
}

/**
 * What a solve that is to be hot is admitted with: { total, hot, plain }. `hot` and `plain` are the estimates with heaps
 * and without (`hot` null when it cannot be hot), `total` the larger of the two for each holder: a shard that turns out to
 * have no heap (its machine has no WebAssembly, or no memory for one) is within it. What the machine has is not asked, so a
 * service and the process that solves for it say the same.
 */
export function kernelBudget(given, { hot, ...options }) {
  const plain = estimateKernelBytes(given, options);
  const heaped = estimateKernelBytes(given, { ...options, hot });
  if (heaped.exportBytes === undefined) return { total: plain.total, hot: null, plain };
  const larger = (a, b) => Math.max(a.total, b.total);
  return { total: larger(plain.coordinator, heaped.coordinator) + plain.workers.reduce((sum, share, h) => sum + larger(share, heaped.workers[h]), 0), hot: heaped, plain };
}
