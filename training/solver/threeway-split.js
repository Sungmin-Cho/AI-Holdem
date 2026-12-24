// The order of a three-player solve (pure): how it is split, what a traversal does, and what it takes to hold.
//
// The split is the heads-up kernel's (kernel-split.js planSplit): the first street's block stays with whoever runs the order,
// and every card dealt below one of its exits is an entry, held by a worker or by this thread. One traversal for a player:
// the upper part brings the two others' reaches to its exits, the transport evaluates the entries, each exit's vectors are
// added from 0 in the order of the deck, and the upper part takes the sums up. As the sums are added in that order whoever
// computed them, the bytes do not depend on the number of threads.
//
// What a solve says of itself is the gain of each player: how much more it would have if it alone changed its strategy and
// the two others kept their average ones (best response value less value). The average strategies of three players have no
// guarantee of coming to an equilibrium, so this is measured, not assumed. It is not the one number of a heads-up solve, which is
// half the sum of two gains and bounds how far from an equilibrium that game is.
import { NODE, asCoded, isObject, listOf, plainTyped, wholeTyped } from './kernel-base.js';
import { runoutKey } from './kernel.js';
import { BASE_BYTES, planSplit, resolveAddress, sumSlot } from './kernel-split.js';
import { createThreewayPart, partScratchBytes } from './threeway-kernel.js';
import { TABLE_BYTES } from './threeway-terminals.js';
import { threewayTables } from './threeway-utility.js';

const ROUNDING = 1 + 1e-9;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
const defect = (what) => coded('SOLVER_INTERNAL', what);
const total = (vector, from = 0, to = vector.length) => { let sum = 0; for (let i = from; i < to; i += 1) sum += vector[i]; return sum; };

// ------------------------------------------------------------ what an answer may be, whoever computed it
/**
 * { gains, values } of the three players as a new object, or SOLVER_INTERNAL: three finite numbers each, a gain not negative
 * (a best response is no worse than the strategy it responds to; what rounding leaves below 0 is 0), no value and no best
 * response beyond `utility.bound`, and values that add up to 0 where the three share all there is: in chips, and in a
 * tournament of three.
 */
export function checkedGains(spot, utility, answer) {
  const gains = isObject(answer) ? listOf(answer.gains, 3) : null;
  const values = isObject(answer) ? listOf(answer.values, 3) : null;
  if (gains === null || values === null || ![...gains, ...values].every(Number.isFinite)) throw defect('gains that are not three numbers');
  const limit = utility.bound * ROUNDING;
  gains.forEach((gain, p) => {
    if (gain < -1e-9 * (1 + Math.abs(values[p]) + Math.abs(values[p] + gain))) throw defect('a best response that is worse than the strategy');
    if (Math.abs(values[p]) > limit || Math.abs(values[p] + gain) > limit) throw defect('a value is out of range');
  });
  if ((spot.utility === null || spot.utility.stacks.length === 3) && Math.abs(values[0] + values[1] + values[2]) > 1e-6 * spot.pot) throw defect('values that do not add up to 0');
  return { gains: gains.map((gain) => Math.max(0, gain)), values };
}

/** A strategy as it was answered (actions x hands, the whole of its buffer): a probability in every cell, 1 for every hand. */
export function checkedStrategy(spot, value, { player, actions }) {
  const n = spot.hands[player].c1.length;
  if (!wholeTyped(value, 'Float64Array', actions * n)) throw defect('a strategy of the wrong shape');
  for (let i = 0; i < n; i += 1) {
    let sum = 0;
    for (let a = 0; a < actions; a += 1) {
      const share = value[a * n + i];
      if (!(share >= 0 && share <= 1)) throw defect('a strategy is out of range');
      sum += share;
    }
    if (!(Math.abs(sum - 1) <= 1e-9)) throw defect('a strategy that does not add up to 1');
  }
  return value;
}

/** Values of pl at a decision's children (the whole of their buffers), within what the two reaches allow. */
export function checkedValues(spot, utility, answer, actions, pl, reaches) {
  const list = listOf(answer, actions);
  if (list === null) throw defect('values');
  const limit = utility.bound * total(reaches[0]) * total(reaches[1]) * ROUNDING;
  for (const value of list) {
    if (!wholeTyped(value, 'Float64Array', spot.hands[pl].c1.length)) throw defect('values of the wrong shape');
    for (let i = 0; i < value.length; i += 1) if (!(Math.abs(value[i]) <= limit)) throw defect('a value is out of range');
  }
  return apart(list);
}
// Each answer is that of its own decision: no two in one buffer.
function apart(list) {
  if (new Set(list.map((value) => value.buffer)).size !== list.length) throw defect('two answers in one buffer');
  return list;
}

/** A query for strategies, checked before anything runs: resolveAddress's answers, or SOLVER_SPEC_INVALID. */
export function strategyQuery(spot, plan, addresses) {
  if (!Array.isArray(addresses)) throw coded('SOLVER_SPEC_INVALID', 'addresses');
  return listOf(addresses, addresses.length).map((address) => resolveAddress(spot, plan, address));
}

/**
 * A query for the values below player `pl`'s decision, checked before anything runs. `reaches`: those of pl + 1 and pl + 2
 * there, Float64Arrays over their hands in [0, 1], 0 for a hand that holds a card dealt since the start. Copies are kept.
 */
export function valuesQuery(spot, plan, address, pl, reaches) {
  const at = resolveAddress(spot, plan, address);
  if (![0, 1, 2].includes(pl) || at.player !== pl) throw coded('SOLVER_SPEC_INVALID', 'the player does not act there');
  const given = listOf(reaches, 2);
  if (given === null) throw coded('SOLVER_SPEC_INVALID', 'reaches');
  return { at, reaches: given.map((reach, k) => {
    const { c1, c2 } = spot.hands[(pl + 1 + k) % 3];
    if (plainTyped(reach, 'Float64Array')?.length !== c1.length) throw coded('SOLVER_SPEC_INVALID', 'reach');
    const copy = Float64Array.from(reach);
    copy.forEach((value, j) => {
      if (!(value >= 0 && value <= 1)) throw coded('SOLVER_SPEC_INVALID', 'reach');
      if (value !== 0 && (at.cards.includes(c1[j]) || at.cards.includes(c2[j]))) throw coded('SOLVER_SPEC_INVALID', 'reach for a hand holding a dealt card');
    });
    return copy;
  }) };
}

// ------------------------------------------------------------ the order
// The steps are a generator, so that the same ones drive a transport in this thread and one of worker threads
// (tools/lab-solver-threeway.js). `stop()` throws once the solve is broken: a failure that lands while a request is out ends
// the traversal there, before the storage or the iteration count is touched again.
const ask = (transport, request) => transport[request.kind](request);
function runSync(steps, transport, stop) {
  let step = steps.next();
  while (!step.done) { const answer = ask(transport, step.value); stop(); step = steps.next(answer); }
  return step.value;
}
async function runAsync(steps, transport, stop) {
  let step = steps.next();
  while (!step.done) { const answer = await ask(transport, step.value); stop(); step = steps.next(answer); }
  return step.value;
}

/**
 * One operation at a time over a transport, fail-closed: `perform(steps, done)` runs a generator of requests; another one asked
 * for meanwhile is refused with SOLVER_BUSY and changes nothing; the first failure stays, is what every later call is refused
 * with, and keeps `done` from being called (an iteration that failed is not counted).
 */
export function createOperations(transport) {
  let broken = null;
  let running = false;
  const refusal = () => (broken ? coded(broken.code, broken.message) : running ? coded('SOLVER_BUSY', 'another operation is running') : null);
  const stop = () => { if (broken) throw refusal(); };
  const breakWith = (thrown) => { if (!broken) broken = asCoded(thrown); };
  const fail = (thrown) => { breakWith(thrown); throw refusal(); };
  return {
    get broken() { return broken ? refusal() : null; },
    get refusal() { return refusal(); },
    breakWith,
    perform(steps, done = (value) => value) {
      const refused = refusal();
      if (transport.sync) {
        if (refused) throw refused;
        running = true;
        try { return done(runSync(steps, transport, stop)); } catch (error) { return fail(error); } finally { running = false; }
      }
      if (refused) return Promise.reject(refused);
      running = true;
      // Asked once more just before the result is taken: nothing is taken from a solve that broke meanwhile.
      return runAsync(steps, transport, stop).then((result) => { stop(); return done(result); }).catch(fail).finally(() => { running = false; });
    },
  };
}

/**
 * The solve: the upper part, a transport for the entries and the order of the traversals. Every operation returns its result, or
 * a promise of it over an asynchronous transport.
 *   iterate()                        one iteration (a traversal for each player); the number of iterations done
 *   gains()                          { gains, values } of the three players on the average strategies (checkedGains)
 *   strategies(addresses)            the average strategies of decisions (kernel-split.js resolveAddress)
 *   valuesBelow(address, pl, reaches)  pl's values at each child of its decision (valuesQuery), times the pairs' weight
 *   iteration, broken, refusal, breakWith   as in the heads-up solver
 *   check()                          throws what broke the solve, if something did
 */
export function createThreewaySolver({ spot, plan, upper, transport, utility }) {
  const size = spot.hands.map((h) => h.c1.length);
  const others = [0, 1, 2].map((pl) => [size[(pl + 1) % 3], size[(pl + 2) % 3]]);
  const { slots } = plan;
  // Workers read the reaches where they are, in shared memory: a copy sent to each of them for every traversal would lie about
  // until it is collected (tens of MB a worker). They are written only while no evaluation is out.
  const reachOf = (length) => new Float64Array(transport.sync ? length : new SharedArrayBuffer(8 * length));
  const reach = others.map(([nq, nr]) => reachOf(slots * (nq + nr)));
  const sums = size.map((n) => new Float64Array(slots * n));
  const seats = [0, 1, 2].filter((p) => (spot.alive >> p) & 1);
  const operations = createOperations(transport);
  // For each player the hands that hold a card: where it is dealt they have nothing. (An empty seat's two cards are in no deck.)
  const holding = spot.hands.map(({ c1, c2 }) => {
    const lists = Array.from({ length: 54 }, () => []);
    c1.forEach((card, i) => { lists[card].push(i); lists[c2[i]].push(i); });
    return lists;
  });
  let iteration = 0;

  // What a player's reaches at an exit (from `from` on) add up to once a card is dealt, card by card.
  const leftOf = (p, vector, from, all) => holding[p].map((list) => { let gone = 0; for (const i of list) gone += vector[from + i]; return Math.max(0, all - gone); });
  // The entries' vectors of one evaluation, all of them read and then each checked: a value is at most the bound times the
  // pairs of hands the reaches of its exit allow after its card (and what rounding leaves of all the pairs), and 0 for a hand
  // that holds the card. What is checked here is what is added up. A wrong number within that is not recognised.
  function checkedEntries(outs, pl) {
    const list = listOf(outs, plan.entries.length);
    if (list === null) throw defect('child vectors');
    const n = size[pl];
    const [nq, nr] = others[pl];
    const limits = Array.from({ length: slots }, (_, s) => {
      const from = s * (nq + nr);
      const [allQ, allR] = [total(reach[pl], from, from + nq), total(reach[pl], from + nq, from + nq + nr)];
      const [leftQ, leftR] = [leftOf((pl + 1) % 3, reach[pl], from, allQ), leftOf((pl + 2) % 3, reach[pl], from + nq, allR)];
      return leftQ.map((left, card) => utility.bound * (left * leftR[card] * ROUNDING + 1e-12 * allQ * allR));
    });
    plan.entries.forEach((entries, h) => {
      if (plainTyped(list[h], 'Float64Array')?.length !== entries.length * n) throw defect('child vectors');
      entries.forEach(({ slot, card }, e) => {
        for (let x = e * n; x < (e + 1) * n; x += 1) if (!(Math.abs(list[h][x]) <= limits[slot][card])) throw defect('a child value is out of range');
        for (const i of holding[pl][card]) if (list[h][e * n + i] !== 0) throw defect('a value for a hand that holds the dealt card');
      });
    });
    return list;
  }
  function* below(pl, mode, wanted = null) {
    const outs = checkedEntries(yield { kind: 'eval', previous: iteration, pl, mode, reach: reach[pl], slots: wanted }, pl);
    for (let s = 0; s < slots; s += 1) if (wanted === null || wanted.includes(s)) sumSlot(plan, outs, size[pl], s, sums[pl]);
  }
  function* traversal(pl, mode) {
    if (slots > 0) {
      upper.topDown(pl, mode, reach[pl]);
      yield* below(pl, mode);
    }
    return upper.bottomUp(pl, mode, sums[pl]);
  }
  function* iterateSteps() {
    upper.begin(iteration);
    for (const pl of seats) yield* traversal(pl, 0);
    return iteration + 1;
  }
  function* gainSteps() {
    const gains = [0, 0, 0];
    const values = [0, 0, 0];
    for (const pl of seats) {
      const best = (yield* traversal(pl, 1)) / spot.triples;
      values[pl] = (yield* traversal(pl, 2)) / spot.triples;
      gains[pl] = best - values[pl];
    }
    return checkedGains(spot, utility, { gains, values });
  }
  function* strategySteps(found) {
    const out = new Array(found.length);
    const groups = new Map();
    found.forEach(({ holder, part }, k) => {
      if (holder === -1) { out[k] = upper.averageAt(part); return; }
      if (!groups.has(holder)) groups.set(holder, []);
      groups.get(holder).push(k);
    });
    const asked = [...groups.entries()];
    if (asked.length > 0) {
      const answers = listOf(yield { kind: 'strategies', groups: asked.map(([holder, list]) => ({ holder, addresses: list.map((k) => found[k].part) })) }, asked.length);
      if (answers === null) throw defect('strategies');
      asked.forEach(([, list], g) => {
        const answer = listOf(answers[g], list.length);
        if (answer === null) throw defect('strategies');
        list.forEach((k, x) => { out[k] = answer[x]; });
      });
    }
    return apart(out.map((value, k) => checkedStrategy(spot, value, found[k])));
  }
  function* valuesSteps({ holder, part, actions }, pl, reaches) {
    if (holder !== -1) return checkedValues(spot, utility, yield { kind: 'values', holder, address: part, pl, reaches }, actions, pl, reaches);
    const wanted = upper.topDownFrom(part, pl, reaches, reach[pl]);
    if (wanted.length > 0) yield* below(pl, 2, wanted);
    return checkedValues(spot, utility, upper.bottomUpFrom(part, pl, reaches, sums[pl]), actions, pl, reaches);
  }

  return {
    get iteration() { return iteration; },
    get broken() { return operations.broken; },
    get refusal() { return operations.refusal; },
    breakWith: operations.breakWith,
    check() { if (operations.broken) throw operations.broken; },
    iterate: () => operations.perform(iterateSteps(), (next) => { iteration = next; return iteration; }),
    gains: () => operations.perform(gainSteps()),
    strategies: (addresses) => operations.perform(strategySteps(strategyQuery(spot, plan, addresses))),
    valuesBelow(address, pl, reaches) {
      const query = valuesQuery(spot, plan, address, pl, reaches);
      return operations.perform(valuesSteps(query.at, pl, query.reaches));
    },
  };
}

/** A transport that evaluates every entry in this thread. */
function sameThreadTransport({ spot, plan, utility }) {
  const shard = createThreewayPart({ spot, utility, role: 'shard', entries: plan.entries[0] });
  const outs = shard.size.map((n) => new Float64Array(plan.entries[0].length * n));
  return {
    sync: true,
    shard,
    eval({ previous, pl, mode, reach, slots }) {
      shard.begin(previous);
      shard.evaluate(pl, mode, reach, outs[pl], slots);
      return [outs[pl]];
    },
    strategies: ({ groups }) => groups.map(({ addresses }) => addresses.map((address) => shard.averageAt(address))),
    values: ({ address, pl, reaches }) => shard.valuesFrom(address, pl, reaches),
  };
}

/**
 * A solve in this thread: { solver, pages(), bytes }. `pages()` are the arrays of the storage themselves, { regrets, sums } with
 * the first street's block first and then exit by exit, card by card; a test writes strategies into them. `general` values a
 * chip spot by a table, as a tournament spot is (threeway-utility.js).
 */
export function createLocalThreeway({ spot, general }) {
  const utility = threewayTables(spot, { general });
  const plan = planSplit(spot, { threads: 0 });
  const upper = createThreewayPart({ spot, utility, role: 'upper' });
  const transport = sameThreadTransport({ spot, plan, utility });
  const { shard } = transport;
  const inOrder = (kind) => {
    const out = [upper.pages()[kind][0]];
    for (let x = 0; x < plan.slots * plan.cards.length; x += 1) out.push(shard.pages()[kind][plan.entryAt[2 * x + 1]]);
    return out;
  };
  return {
    solver: createThreewaySolver({ spot, plan, upper, transport, utility }),
    pages: () => ({ regrets: inOrder('regrets'), sums: inOrder('sums') }),
    /** Bytes the two parts made so far (the strength tables are made as the runouts are reached). */
    get bytes() {
      return { storage: upper.storageBytes + shard.storageBytes, tables: upper.tableBytes + shard.tableBytes, scratch: upper.scratchBytes + shard.scratchBytes };
    },
  };
}

// ------------------------------------------------------------ memory
/** What the process a solve runs in takes besides it (a solver child: its heap, the messages of the service; as for a flop). */
export const CHILD_BYTES = 256 * 1024 ** 2;

function templateBytes(spot) {
  let bytes = 0;
  // Typed arrays: 3 bytes, five Int32 and three doubles a node, two Int32 an action and an exit; about 200 bytes of objects a decision.
  for (const T of spot.templateSet.templates) bytes += T.size * (3 + 20 + 24) + 4 * T.kids.length + 4 * T.exits + 200 * T.decisions;
  for (const L of spot.layout.templates) bytes += 4 * L.cellOffset.length + 16 * L.exitBase.length;
  return bytes;
}

/** How many runouts show down below `entries` (each has a strength table). */
function runoutsBelow(spot, entries) {
  const { templates, root, deck } = spot.templateSet;
  const keys = new Set();
  for (const { slot, card } of entries) {
    if (templates[templates[root].exitTemplate[slot]].exits === 0) keys.add(runoutKey([card]));
    else for (const other of deck) if (other !== card) keys.add(runoutKey([card, other]));
  }
  return keys.size;
}

/**
 * Bytes of the whole process that solves `spot` on `threads` worker threads: { total, storage, coordinator, workers }. The
 * storage, the strength tables and the working arrays are what the parts make, to the byte; templates and messages are counted
 * roughly, the fixed size of a process and a worker as the heads-up solver counts them. Reading a node adds the strategies of the
 * decisions on its path and the values below it.
 */
export function estimateThreewayBytes(spot, { threads }) {
  const plan = planSplit(spot, { threads });
  const size = spot.hands.map((h) => h.c1.length);
  const hands = size[0] + size[1] + size[2];
  const general = spot.utility !== null;
  const { templates, root } = spot.templateSet;
  const table = TABLE_BYTES * hands;
  const values = general ? 8 * 24 * templates.reduce((sum, T) => sum + T.size, 0) : 0;
  const fixed = templateBytes(spot) + values;
  const ownShowdown = templates[root].kind.includes(NODE.SHOWDOWN) ? table : 0;
  const upper = partScratchBytes(spot, 'upper', general) + ownShowdown + 8 * plan.pageCells.upper
    // Reaches at the exits and their sums, for each player; a query's reaches and answers.
    + 8 * plan.slots * 3 * hands + 8 * 32 * Math.max(...size);
  const parts = plan.entries.map((entries) => partScratchBytes(spot, 'shard', general) + table * runoutsBelow(spot, entries)
    + entries.reduce((sum, { slot }) => sum + 8 * plan.pageCells.slot[slot], 0)
    // Its answers, a vector per player that goes back and forth.
    + 8 * entries.length * hands);
  const below = parts.reduce((sum, bytes) => sum + bytes, 0);
  const storage = 8 * spot.layout.cells;
  if (threads === 0) return { total: CHILD_BYTES + BASE_BYTES.process + fixed + upper + below, storage, coordinator: upper + fixed, workers: 0 };
  // A solve that is not split runs whole in one worker.
  const workers = plan.split ? parts.length * (BASE_BYTES.worker + fixed) + below : BASE_BYTES.worker + fixed + upper + below;
  const coordinator = BASE_BYTES.process + CHILD_BYTES + fixed + (plan.split ? upper : 0);
  return { total: coordinator + workers, storage, coordinator, workers };
}
