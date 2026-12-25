// A bot's policy as the locked strategy of its side of a lab spot (issue 487, design §3.1, §3.2, §3.8). The game engine
// replays the preset's line to the spot's root and walks the tree beside it, so that at every decision of the bot the
// policy is asked with the snapshot it would get at a real table (the caller's own snapshot and legal moves, policy v3's
// own code); only the hole cards are each hand of the spot's range and the decision id each seed's hand number. The
// rules that need no engine (seeds, mapping, mixture) are in training/solver/exploit.js.
//
// The work is split by hands: each hand's strategy depends on that hand alone, so a range of hands is walked through
// the whole tree by one worker thread, and the strategies come out the same to the bit whatever the threads, the order
// and the stops. A worker stops between units (one decision of the bot for its hands) and holds its walk until it is
// told to go on.
//
// Nothing here reads or writes a file or another process: the engine modules it imports are the rules of a hand.
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { snapshotDecision } from '../engine/decision.js';
import { applyAction, blindsForLevel, createGame, legalFor, startHand } from '../engine/hand.js';
import { positionsOf } from '../engine/positions.js';
import { cardStr } from '../shared/poker-eval.js';
import { PREFLOP_ORDERS_V3, trainingPositionV3 } from '../shared/preflop-key.js';
import { policyById } from '../training/policies/catalog.js';
import { distributionV3 } from '../training/policies/strategy-v3.js';
import { SIZES_V3 } from '../training/ranges/charts-v3.js';
import { CHIPS_PER_BB, EXPLOIT_POLICY_IDS, checkPolicyCalls, mapEntry, mixHand, policyCalls, seedPlan, sizeSummaries } from '../training/solver/exploit.js';
import { POT_TYPES } from '../training/solver/preflop.js';
import { PRESET_SEATED, PRESET_STACK_BB, STREET_LINES, postflopOrder } from '../training/solver/presets.js';
import { normalizeSpec, prepareSpot } from '../training/solver/spot.js';
import { BASE_BYTES } from '../training/solver/kernel-split.js';
import { BOARD_CARDS } from '../training/solver/tree.js';

const WORKER = 'lab-solver-policy';
/** Hands a worker takes at a time: a unit is one decision of the bot for this many hands. */
export const CHUNK_HANDS = 64;
/**
 * The heap a worker of a conversion runs in (its resourceLimits): its own copy of the spot, the engine, the policy and
 * the garbage of their calls. A worker that outgrows it ends, which fails its conversion. Chosen from the largest spots
 * within the policy call limit, measured under the shared lock (PR body of #487 PR-B2a): their live heap after a full
 * collection, and the most the heap reached without a limit.
 */
export const CONVERTER_LIMITS = Object.freeze({ maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32 });
/** What a worker of a conversion holds besides the reach of its walk: its heap at most, and the bytes of its isolate. */
export const CONVERTER_BYTES = (CONVERTER_LIMITS.maxOldGenerationSizeMb + CONVERTER_LIMITS.maxYoungGenerationSizeMb) * 1024 ** 2 + BASE_BYTES.worker;
/** The options a worker of a conversion is made with: no flags of the process, and its heap limit. */
export const converterOptions = (data) => ({ execArgv: [], resourceLimits: { ...CONVERTER_LIMITS }, workerData: data });
const REPLAY_KEYS = ['defender', 'lines', 'opener', 'potType', 'seated'];

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
const chips = (bb) => Math.round(bb * CHIPS_PER_BB);
const internal = (message) => coded('SOLVER_INTERNAL', message);

/** The replay of a preset spot's context (presets.js presetSpot): who sits, the preflop pot, who opened and defended, the lines. */
export function replayOf(context) {
  return { seated: context.seated, potType: context.potType, opener: context.opener, defender: context.defender, lines: context.lines.map(({ line }) => line) };
}

/** A copy of a replay in its closed form, or SOLVER_SPEC_INVALID. */
export function readReplay(replay) {
  const bad = () => coded('SOLVER_SPEC_INVALID', 'the replay of a spot');
  if (replay === null || typeof replay !== 'object' || Array.isArray(replay)) throw bad();
  if (Object.keys(replay).sort().join() !== REPLAY_KEYS.join()) throw bad();
  const { seated, potType, opener, defender, lines } = replay;
  if (!PRESET_SEATED.includes(seated) || !POT_TYPES.includes(potType)) throw bad();
  const order = PREFLOP_ORDERS_V3[seated];
  if (typeof opener !== 'string' || typeof defender !== 'string' || opener === defender || !order.includes(opener) || !order.includes(defender)) throw bad();
  if (!Array.isArray(lines) || !(lines.length === 1 || lines.length === 2) || !lines.every((line) => typeof line === 'string' && Object.hasOwn(STREET_LINES, line))) throw bad();
  return { seated, potType, opener, defender, lines: [...lines] };
}

/** A cash table of `seated` seats whose button puts the opener and the defender in their v3 positions. */
function tableFor({ seated, opener, defender }) {
  for (let button = 0; button < seated; button += 1) {
    const game = createGame({ aiCount: seated - 1, startStack: PRESET_STACK_BB * CHIPS_PER_BB, blinds0: [CHIPS_PER_BB / 2, CHIPS_PER_BB],
      mode: 'cash-training', levelEvery: null, startStackBb: PRESET_STACK_BB, button });
    const dealt = startHand(game, { deck: Array.from({ length: 52 }, (_, card) => cardStr(card)) }).state;
    const byPosition = new Map(Object.entries(positionsOf(dealt)).map(([pid, label]) => [trainingPositionV3(label, seated), pid]));
    if (byPosition.has(opener) && byPosition.has(defender)) {
      // The order the engine deals the hole cards in: the first round makes the keys of `holes` in that order.
      return { game, byPosition, holders: Object.keys(dealt.hand.holes) };
    }
  }
  throw internal('no button puts the preset\'s players in their positions');
}

/**
 * The engine at the root of a preset spot: a cash table of the replay's seats, 100 bb each, blinds of 0.5 and 1 bb
 * (CHIPS_PER_BB chips to the big blind), every other seat folding before the flop, the opener raising to the chart's
 * open and the defender calling (or 3-betting, and the opener calling), then the earlier streets' lines. `holes` gives
 * [out of position, in position] their cards and `upcoming` the board cards after the spot's (both optional; the others
 * are any cards left). The hand's number is `handNo`. Returns { state, pids } (pids[side]: OOP 0, IP 1), or
 * SOLVER_INTERNAL when the engine's root is not the spot's: street, board, pot, both stacks and OOP to act. The spot is
 * read in its normal form (normalizeSpec), as the solver reads it. A tournament spot is SOLVER_SPEC_INVALID: its values
 * are ICM, not the chips this cash table plays for (a spot of another depth or with an ante is not this table's root).
 */
export function replaySpot(given, replay, { handNo = 1, holes = null, upcoming = [] } = {}) {
  const spec = normalizeSpec(given);
  if (spec.utility) throw coded('SOLVER_SPEC_INVALID', 'a chip EV spot: a tournament spot is not replayed');
  const { seated, potType, opener, defender, lines } = readReplay(replay);
  if (lines.length !== BOARD_CARDS[spec.street] - 3) throw coded('SOLVER_SPEC_INVALID', 'the replay of a spot');
  const order = postflopOrder(seated);
  const openerSide = order.indexOf(opener) < order.indexOf(defender) ? 0 : 1;
  const aggressor = potType === 'srp' ? openerSide : 1 - openerSide;
  const { game, byPosition, holders } = tableFor({ seated, opener, defender });
  const pids = openerSide === 0 ? [byPosition.get(opener), byPosition.get(defender)] : [byPosition.get(defender), byPosition.get(opener)];

  // The deck: each holder's two cards in the engine's dealing order, then the board, then what comes after. The board as
  // the solver reads it (a spec may spell a card another way the solver takes, such as `ks`; the engine reads only `Ks`).
  const { board } = spec;
  const fixed = [...board, ...upcoming, ...(holes ? holes.flat() : [])];
  if (new Set(fixed).size !== fixed.length) throw internal('a card of the replay is dealt twice');
  const pool = Array.from({ length: 52 }, (_, card) => cardStr(card)).filter((card) => !fixed.includes(card));
  const held = holders.map((pid) => {
    const side = pids.indexOf(pid);
    return holes && side >= 0 ? holes[side] : [pool.shift(), pool.shift()];
  });
  const deck = [...held.map((cards) => cards[0]), ...held.map((cards) => cards[1]), ...board, ...upcoming, ...pool];
  let state = structuredClone(game);
  state.handNo = handNo - 1;
  state = startHand(state, { deck }).state;
  const act = (pid, action, amount) => { state = applyAction(state, pid, action, amount).state; };

  // Before the flop: folds to the opener, who opens; folds to the defender, who calls or 3-bets; the opener calls.
  let phase = 0;
  while (state.hand.street === 'preflop') {
    const pid = legalFor(state).toAct;
    if (phase === 0 && pid === byPosition.get(opener)) { act(pid, 'raise', chips(SIZES_V3.openBb)); phase = 1; } else if (phase === 1 && pid === byPosition.get(defender)) {
      if (potType === 'srp') act(pid, 'call'); else { act(pid, 'raise', chips(SIZES_V3.threeBetBb)); phase = 2; }
    } else if (phase === 2 && pid === byPosition.get(opener)) act(pid, 'call');
    else act(pid, 'fold');
  }
  // The earlier streets: nobody bets, or the preflop aggressor bets the line's share of the pot and is called. The
  // pot in bb is chips over CHIPS_PER_BB, the same number presets.js rounds the bet from.
  for (const name of lines) {
    const street = state.hand.street;
    const fraction = STREET_LINES[name];
    const pot = Object.values(state.hand.contribs).reduce((sum, put) => sum + put, 0) / CHIPS_PER_BB;
    const bet = chips(Math.round(fraction * pot * 10000) / 10000);
    while (state.hand.street === street) {
      const legal = legalFor(state);
      const pid = legal.toAct;
      if (fraction === null) act(pid, 'check');
      else if (pids.indexOf(pid) === aggressor && legal.canCheck) act(pid, 'raise', bet);
      else if (legal.canCheck) act(pid, 'check');
      else act(pid, 'call');
    }
  }
  const { hand } = state;
  const stacks = pids.map((pid) => state.seats.find((seat) => seat.playerId === pid).stack);
  const pot = Object.values(hand.contribs).reduce((sum, put) => sum + put, 0);
  if (hand.street !== spec.street || hand.board.join() !== board.join() || pot !== chips(spec.pot)
    || !stacks.every((stack) => stack === chips(spec.stack)) || legalFor(state).toAct !== pids[0]) {
    throw internal('the replay of the line is not the spot');
  }
  return { state, pids };
}

/** The engine's action for tree action a at a decision node: a raise is to the street's chips (`to` counts from the subgame's start). */
export function engineAction(node, a) {
  const action = node.actions[a];
  if (action.kind === 'fold' || action.kind === 'check' || action.kind === 'call') return [action.kind, undefined];
  return ['raise', chips(action.to - node.base)];
}

/** Where the strategy of each decision of `side` starts in a conversion's cells ([a * n + i]), -1 for the other player's. */
export function offsetsOf(tree, side, n) {
  const offsets = new Int32Array(tree.decisions.length).fill(-1);
  let length = 0;
  for (const node of tree.decisions) {
    if (node.player !== side) continue;
    offsets[node.id] = length;
    length += node.actions.length * n;
  }
  return { offsets, length };
}

/** The locks of one of a conversion's cells (0 over all seeds, 1 + b for block b) for cfr.js createSolver: Map(node => strategy), n hands. */
export function locksOf(tree, offsets, cells, n) {
  const locks = new Map();
  for (const node of tree.decisions) {
    const at = offsets[node.id];
    if (at >= 0) locks.set(node, cells.subarray(at, at + node.actions.length * n));
  }
  return locks;
}

/**
 * The bytes `workers` workers of a conversion of `side` hold at most (CONVERTER_BYTES each, and the reach of the walk of
 * CHUNK_HANDS hands: at each level of the tree, a reach for each action of the bot and seed, 8 bytes a hand).
 */
export function conversionBytes({ tree }, plan, workers) {
  let actions = 1;
  const depth = (node) => {
    if (node.type !== 'decision' && node.type !== 'chance') return 0;
    if (node.type === 'decision') actions = Math.max(actions, node.actions.length);
    return 1 + Math.max(...node.children.map(depth));
  };
  const levels = depth(tree.root);
  return workers * (CONVERTER_BYTES + levels * (actions + 1) * plan.seeds * CHUNK_HANDS * 8);
}

/**
 * The conversion of hands [from, to) of `side`: a generator that walks the whole tree with the engine beside it and
 * yields after each unit (a decision of the bot for these hands), so that its caller can stop between two. At each
 * decision of the bot it asks the policy once per hand and seed that comes there (reach above 0), maps every entry
 * onto the tree's actions (mapEntry), and writes the hands' mixed strategies into `cells` (mixHand); the hands' reach
 * below each action is what that action's probability leaves. `tally` counts the calls, and keeps each size error with
 * its node (`errors`, `at`) and the node of each raise that had nowhere to go (`unmapped`).
 */
export function* convertHands({ prepared, root, side, plan, config, offsets, cells, from, to }, tally) {
  const { tree } = prepared;
  const { c1, c2 } = prepared.hands[side];
  const n = c1.length;
  const m = to - from;
  const K = plan.seeds;
  const holes = Array.from({ length: m }, (_, j) => [cardStr(c2[from + j]), cardStr(c1[from + j])]);
  // A subtree none of these hands reaches: each decision of the bot there takes its first action (worth nothing).
  const first = (node) => {
    if (node.type === 'chance') { for (const child of node.children) first(child); return; }
    if (node.type !== 'decision') return;
    if (node.player === side) {
      const at = offsets[node.id];
      for (const block of cells) for (let a = 0; a < node.actions.length; a += 1) block.fill(a === 0 ? 1 : 0, at + a * n + from, at + a * n + to);
    }
    for (const child of node.children) first(child);
  };
  function* walk(node, st, reach) {
    if (node.type === 'fold' || node.type === 'showdown') return;
    if (!reach.some((r) => r > 0)) { first(node); return; }
    if (node.type === 'chance' && !st.hand) {
      // An all-in called before the river: the engine ran the board out and ended the hand; the tree deals on to a
      // showdown with no decision left.
      if (hasDecision(node)) throw internal('the engine ended a hand the tree goes on with');
      return;
    }
    if (node.type === 'chance') {
      for (let c = 0; c < node.children.length; c += 1) {
        const card = node.cards[c];
        const below = Float64Array.from(reach);
        for (let j = 0; j < m; j += 1) if (c1[from + j] === card || c2[from + j] === card) for (let k = 0; k < K; k += 1) below[k * m + j] = 0;
        // The engine dealt the next card when the street closed: it is the tree's card here.
        const next = structuredClone(st);
        next.hand.board[next.hand.board.length - 1] = cardStr(card);
        yield* walk(node.children[c], next, below);
      }
      return;
    }
    const legal = legalFor(st);
    const pid = legal.toAct;
    if (pid !== root.pids[node.player]) throw internal('the engine and the tree do not agree on who acts');
    const A = node.actions.length;
    let below = null;
    if (node.player === side) {
      const snapshot = snapshotDecision(st, pid, null, { blinds: blindsForLevel(st.level, st.config.blinds0), legal });
      const facts = { currentBet: snapshot.currentBet, potBefore: snapshot.potBefore, callAmount: legal.callAmount, maxRaiseTo: legal.maxRaiseTo };
      below = Array.from({ length: A }, () => new Float64Array(K * m));
      const r = new Float64Array(K);
      const freq = new Float64Array(K * A);
      for (let j = 0; j < m; j += 1) {
        freq.fill(0);
        for (let k = 0; k < K; k += 1) {
          r[k] = reach[k * m + j];
          if (!(r[k] > 0)) continue;
          const decisionId = snapshot.decisionId.replace(/^d-\d+-/, `d-${k + 1}-`);
          tally.calls += 1;
          for (const entry of distributionV3({ ...snapshot, holeCards: holes[j], decisionId }, legal, config)) {
            const mapped = mapEntry(node, entry, facts);
            freq[k * A + mapped.a] += entry.frequency;
            if (entry.action !== 'raise') continue;
            if (mapped.unmapped) tally.unmapped.push(node.id);
            else { tally.errors.push(mapped.error); tally.at.push(node.id); }
          }
          let sum = 0;
          for (let a = 0; a < A; a += 1) sum += freq[k * A + a];
          for (let a = 0; a < A; a += 1) below[a][k * m + j] = r[k] * (freq[k * A + a] / sum);
        }
        mixHand(r, freq, A, plan, cells, offsets[node.id], n, from + j);
      }
      yield;
    }
    for (let a = 0; a < A; a += 1) {
      const [action, amount] = engineAction(node, a);
      if (node.actions[a].kind === 'allin' && amount !== legal.maxRaiseTo) throw internal('the tree\'s all-in is not the engine\'s');
      yield* walk(node.children[a], applyAction(st, pid, action, amount).state, below ? below[a] : reach);
    }
  }
  yield* walk(tree.root, root.state, new Float64Array(K * m).fill(1));
}

function hasDecision(node) {
  return node.type === 'decision' || (node.type === 'chance' && node.children.some(hasDecision));
}

/**
 * What a worker of a conversion (and the conversion's own checks) needs: the spot in its normal form (the tree the solver
 * builds from it: a spec as presetSpot gives it has no all-in settings of its tree), the policy, the engine at the root.
 */
function setUp({ spec: given, replay, policyId, side }) {
  if (!EXPLOIT_POLICY_IDS.includes(policyId)) throw coded('SOLVER_SPEC_INVALID', 'a policy of the catalog\'s v3 personas');
  const config = policyById(policyId);
  if (side !== 0 && side !== 1) throw coded('SOLVER_SPEC_INVALID', 'the side of the bot');
  const spec = normalizeSpec(given);
  const plan = seedPlan(spec.street);
  const prepared = prepareSpot(spec);
  return { spec, plan, prepared, config, root: replaySpot(spec, replay) };
}

/**
 * The conversion of a bot's policy into the locked strategies of its side (design §3.1): one strategy over all seeds
 * and one per block, in `cells` (SharedArrayBuffer, [offsets[node.id] + a * n + i]). `workers` threads take ranges of
 * CHUNK_HANDS hands in order, a unit at a time, and no more than `active` of them at once. SOLVER_TOO_LARGE before
 * anything starts when the policy would be asked more than POLICY_CALL_LIMIT times, SOLVER_INTERNAL when the engine's
 * replay is not the spot.
 *
 *   run({ units })  goes on until every hand is converted ({ finished: true }), or until stop() (or `units` units per
 *                   worker) holds every worker between two units ({ finished: false }); a later run goes on from there
 *   stop()          holds the workers after the unit each is in
 *   setActive(n)    how many workers convert at once, from the next unit on (a worker that holds a range of hands goes on
 *                   with it when its turn comes)
 *   limits()        the resource limits of each worker's thread (converterOptions, unless `createWorker` made them)
 *   result()        once finished, and not failed: { plan, offsets, length, cells, calls, sizes } (sizes: sizeSummaries)
 *   close()         ends the workers (a run in progress fails, a later run is refused); resolves when every one of them
 *                   has exited. A worker that ends before close() fails the conversion.
 */
export function createConversion({ spec, replay, policyId, side, workers = 1, active = workers, chunk = CHUNK_HANDS, createWorker = null }) {
  const { spec: normal, plan, prepared } = setUp({ spec, replay, policyId, side });
  const n = prepared.hands[side].c1.length;
  checkPolicyCalls(policyCalls(prepared, side, plan.seeds));
  const { offsets, length } = offsetsOf(prepared.tree, side, n);
  const shared = new Int32Array(new SharedArrayBuffer(4 * offsets.length));
  shared.set(offsets);
  const cells = Array.from({ length: plan.blocks + 1 }, () => new Float64Array(new SharedArrayBuffer(8 * length)));
  const halt = new Int32Array(new SharedArrayBuffer(4));
  const tasks = Array.from({ length: Math.ceil(n / chunk) }, (_, t) => ({ from: t * chunk, to: Math.min(n, (t + 1) * chunk) }));
  const queue = tasks.map((_, t) => t);
  const done = new Map();
  const data = { kind: WORKER, spec: normal, replay, policyId, side, offsets: shared, cells, halt, tasks };
  const make = createWorker ?? ((workerData) => new Worker(new URL(import.meta.url), converterOptions(workerData)));
  const pool = [];
  let failed = null;
  let closed = false;
  let current = null; // { resolve, reject } of the run in progress

  // How many convert at once: each is given one unit at a time, so another takes its turn between two.
  const within = (count) => Math.max(1, Math.min(workers, count));
  let at = within(active);
  const settle = () => {
    if (!current || pool.some((worker) => worker.busy)) return;
    const finished = done.size === tasks.length;
    const { resolve } = current;
    current = null;
    resolve({ finished });
  };
  const fail = (error) => {
    if (failed) return;
    failed = error;
    if (current) { const { reject } = current; current = null; reject(failed); }
    // Between two runs nothing waits for it: the workers left are ended here, and the next run is refused. (In a run, the
    // caller that is told closes them.)
    else for (const worker of pool) void worker.thread.terminate();
  };
  const give = (worker) => {
    if (worker.busy || !(worker.budget > 0) || Atomics.load(halt, 0) || pool.filter((other) => other.busy).length >= at) return;
    if (worker.task !== null) { worker.busy = true; worker.post({ type: 'go', units: 1 }); return; }
    if (!queue.length) return;
    worker.task = queue.shift();
    worker.busy = true;
    worker.post({ type: 'task', task: worker.task, units: 1 });
  };
  // The workers that hold a range of hands first, in order, then those that take the next one.
  const fill = () => {
    if (!current) return;
    for (const worker of pool) if (worker.task !== null) give(worker);
    for (const worker of pool) give(worker);
  };
  try {
    for (let w = 0; w < Math.max(1, workers); w += 1) {
      const thread = make(data);
      const worker = { thread, task: null, busy: false, budget: 0, post: (message) => thread.postMessage(message) };
      worker.exited = new Promise((resolve) => {
        thread.once('exit', () => {
          // A worker that ends before close() (a crash, in the middle of a unit or between two) fails the conversion: the
          // range it holds is not done.
          worker.busy = false;
          if (!closed) fail(internal('a worker of the conversion ended before close()'));
          resolve();
        });
      });
      thread.on('message', (message) => {
        // After a failure or close() nothing a worker says counts (its errors neither), and no worker is given more.
        if (failed || closed) { worker.busy = false; return; }
        if (message.type === 'failed') { worker.busy = false; fail(coded(message.code ?? 'SOLVER_INTERNAL', message.message)); return; }
        worker.budget -= message.used;
        if (message.type === 'done') {
          done.set(message.task, { calls: message.calls, errors: message.errors, at: message.at, unmapped: message.unmapped });
          worker.task = null;
        }
        worker.busy = false;
        fill();
        settle();
      });
      thread.on('error', (error) => { worker.busy = false; if (!closed) fail(error); });
      pool.push(worker);
    }
  } catch (error) {
    // A worker that could not be made: the ones already made are ended, since no conversion is returned to close them.
    for (const worker of pool) worker.thread.terminate();
    throw error;
  }

  return {
    plan, offsets, length, cells,
    run({ units = Infinity } = {}) {
      if (failed) return Promise.reject(failed);
      if (closed) return Promise.reject(internal('the conversion is closed'));
      if (current) return Promise.reject(internal('a conversion runs once at a time'));
      if (done.size === tasks.length) return Promise.resolve({ finished: true });
      Atomics.store(halt, 0, 0);
      return new Promise((resolve, reject) => {
        current = { resolve, reject };
        for (const worker of pool) worker.budget = units;
        fill();
        settle();
      });
    },
    stop() { Atomics.store(halt, 0, 1); },
    setActive(count) { at = within(count); fill(); },
    /** The limits each worker runs with, as its thread says (worker.resourceLimits; empty once it has ended). */
    limits() { return pool.map((worker) => worker.thread.resourceLimits); },
    result() {
      if (failed) throw failed;
      if (done.size !== tasks.length) throw internal('the conversion has not finished');
      const parts = tasks.map((_, t) => done.get(t));
      const all = (field) => parts.flatMap((part) => [...part[field]]);
      return { plan, offsets, length, cells, calls: parts.reduce((sum, part) => sum + part.calls, 0), sizes: sizeSummaries(all('errors'), all('at'), all('unmapped')) };
    },
    async close() {
      closed = true;
      // A run in progress fails at once: what its workers hold is not done (a part already on its way is not counted).
      if (current) fail(internal('the conversion was closed during a run'));
      await Promise.all(pool.map((worker) => worker.thread.terminate()));
      await Promise.all(pool.map((worker) => worker.exited));
    },
  };
}

/** A worker thread of a conversion: takes a range of hands, converts it a unit at a time, and holds its walk when told to stop. */
function serve({ spec, replay, policyId, side, offsets, cells, halt, tasks }) {
  const { plan, prepared, config, root } = setUp({ spec, replay, policyId, side });
  let walk = null;
  let tally = null;
  let task = null;
  const step = (units) => {
    let used = 0;
    while (used < units) {
      if (Atomics.load(halt, 0)) break;
      const { done } = walk.next();
      if (done) {
        const errors = Float64Array.from(tally.errors);
        const at = Int32Array.from(tally.at);
        const unmapped = Int32Array.from(tally.unmapped);
        parentPort.postMessage({ type: 'done', task, used, calls: tally.calls, errors, at, unmapped }, [errors.buffer, at.buffer, unmapped.buffer]);
        walk = null;
        return;
      }
      used += 1;
    }
    parentPort.postMessage({ type: 'paused', task, used });
  };
  parentPort.on('message', (message) => {
    try {
      if (message.type === 'task') {
        task = message.task;
        tally = { calls: 0, errors: [], at: [], unmapped: [] };
        walk = convertHands({ prepared, root, side, plan, config, offsets, cells, ...tasks[task] }, tally);
      }
      step(message.units);
    } catch (error) {
      parentPort.postMessage({ type: 'failed', code: error?.code ?? 'SOLVER_INTERNAL', message: error?.message ?? String(error) });
    }
  });
}

if (!isMainThread && workerData?.kind === WORKER) serve(workerData);
