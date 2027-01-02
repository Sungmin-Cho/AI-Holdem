// What the analysis asks of a push/fold solve: what the action a player took loses against the other one (#545; pure, run
// in a thread of its own, tools/lab-analysis-worker.js).
//
// The solve is the lab's own job (training/pushfold/pf-lab-job.js), wrapped: the same request has the very strategies the
// lab's push/fold tab shows. A page's question (a node's grid) is replaced by the analysis' question, { node, cls, action }:
// the profile is read back through the job's grids and evaluated by the solver's public functions, and the gains of what
// was evaluated must be the job's own to the bit — a game built here any differently would show.
//
// EV(all-in) - EV(fold) of one class at one node, against the others' solved strategies:
//   4 or more seats   the two counterfactual values of the class, over the weight they carry (class share x reach)
//   2 or 3 seats      the solver gives gains only. A best response does not depend on one's own strategy, so the gains of
//                     two profiles that differ in this one cell (never in, always in) differ by just that weighted margin
import { HAND_CLASSES } from '../../shared/poker-eval.js';
import { openAllin2, openAllin3 } from '../pushfold/allin-tables.js';
import { analyzeIndependentProfile } from '../pushfold/pf-indep.js';
import { LAB_MAX_IN, createPushFoldJob, modelKindOf, validatePushFoldRequest } from '../pushfold/pf-lab-job.js';
import { buildIndependentModel } from '../pushfold/pf-model.js';
import { createProfileAnalyzer } from '../pushfold/pf-solver.js';
import { pairSource, tripleSource } from '../pushfold/pf-source.js';
import { SOLUTION_LIMITS, atLeast } from './solution.js';

// The blinds of the lab's push/fold game, in its chips (a stack of 1 BB is 100).
const SB = 50;
const BB = 100;
// A class' share of all two-card hands.
const SHARE = Float64Array.from(HAND_CLASSES, (name) => (name.length === 2 ? 6 : name.endsWith('s') ? 4 : 12) / 1326);

/**
 * How far below the least a push/fold share may come out and still count (solution.js atLeast; its count is not this one's). u = 2^-53.
 * A line is a sum of 169 classes' share x reach. A reach is, for 2 or 3 seats, one sum over another, each of at most 169^2
 * cells of the class (3.2e-12 of itself each, 6.4e-12 together), and for 4 or more seats a product of at most 8 sums of 169.
 * A fold's sum is of differences (a class's weight less what of it goes in) and is off by at most 170 u of the whole weight,
 * no more than 1.9e-11 of a sum that is 0.001 or more (1.5e-10 for all 8).
 * So a line is off by at most 2e-10 of itself, and so is the share of going in. The share of folding is 1 less that one, which
 * multiplies its error by up to 199 near the least share: 2.6e-9 for 2 and 3 seats (with 4 and more the reach is the same for
 * every class and cancels, and this is far less). 1e-8 is allowed.
 */
const ROUNDING = 1e-8;

const failed = (message) => Object.assign(new Error(message), { code: 'LAB_FAILED' });

function evaluator(game, tables, open, lent) {
  const { seats, stacks, ante, utility } = game;
  const spec = { players: seats, sb: SB, bb: BB, ante: ante ? BB : 0, stacks, utility };
  const opened = { pair: () => (open?.pair ?? openAllin2)(tables.pair.bytes, tables.pair.sha256), triple: () => (open?.triple ?? openAllin3)(tables.triple.bytes, tables.triple.sha256) };
  if (seats <= 3) {
    const source = seats === 2 ? pairSource(opened.pair()) : tripleSource(opened.triple());
    // The model of these games (every dealt tuple of classes, hundreds of megabytes for three seats) is the solve's own,
    // lent to the first answer and held until `release`; another answer makes one (#591).
    let analyze = lent;
    return Object.assign((acts) => (analyze ??= createProfileAnalyzer(spec, source))(acts), { release: () => { analyze = undefined; } });
  }
  const model = buildIndependentModel({ pairTable: opened.pair(), tripleTable: opened.triple(),
    tables: { pair: { file: 'allin2-v1.bin', sha256: tables.pair.sha256 }, triple: { file: 'allin3-v1.bin', sha256: tables.triple.sha256 } } });
  return Object.assign((acts) => analyzeIndependentProfile({ ...spec, maxIn: LAB_MAX_IN }, model, acts), { release: () => {} });
}

/** Every node's in-probability per class, read back from the job's 13x13 views. */
function profileOf(job, nodes) {
  return Object.fromEntries(nodes.map(({ key }) => {
    const act = new Float64Array(HAND_CLASSES.length);
    for (const line of job.grid(key).rows) for (const { cls, p } of line) act[HAND_CLASSES.indexOf(cls)] = p;
    return [key, act];
  }));
}

/**
 * The lab's push/fold job with the analysis' question in the place of a page's (servePushFoldLab `makeJob`).
 *   grid({ node, cls, action })   node: a decision's key; cls: an index of HAND_CLASSES; action: 1 all-in, 0 fold
 *     { accurate: false, ... }                        the solve did not reach the gain the lab claims: no value
 *     { accurate: true, refused, ... }                refused: why this decision has no value, as a grade's refusal, or null
 *       lossBb, marginBb (all-in minus fold), best, compared (1: the other action is hardly played), frequency (of the action)
 */
export function createPushFoldAnalysisJob(request, tables, { make = createPushFoldJob, ...options } = {}) {
  // One copy of the request, read once: the solve and every evaluation of it are of the same game, whatever becomes of the
  // caller's object.
  const asked = structuredClone(request);
  const game = validatePushFoldRequest(asked);
  let job = make(asked, tables, { ...options, lendModel: true });
  let ended = null; // { result, acts, lent } of a solve that is over
  let over = null;

  // As soon as a solve is over, what an evaluation needs of it is read and its solver goes. 2 or 3 seats lend the model it
  // was made with, so that no second one is made beside it; 4 or more lend none and make theirs with the solver gone.
  function settle() {
    if (ended !== null) return ended;
    const progress = job.progress();
    if (progress.phase === 'running') return null;
    const result = job.result();
    const valued = result.phase === 'done' && result.claim;
    ended = { result, acts: valued ? profileOf(job, result.nodes) : null, lent: valued ? job.analyzer?.() : undefined };
    job = frozen(progress, result);
    return ended;
  }

  function finish() {
    if (over !== null) return over;
    const { result, acts, lent } = settle() ?? {};
    if (result?.phase !== 'done') throw Object.assign(new Error('the solve is not over'), { code: 'PFLAB_NOT_READY' });
    if (!result.claim) return over = { result };
    const evaluate = evaluator(game, tables, options.open, lent);
    const base = evaluate(acts);
    if (base.gains.length !== result.gains.length || !base.gains.every((gain, seat) => Object.is(gain, result.gains[seat]))) {
      throw failed('the evaluated game is not the one that was solved');
    }
    return over = { result, acts, evaluate, base };
  }

  // The one place a model is let go of: whatever became of the question, neither the lent one nor the one its evaluations
  // shared is held while the thread does something else.
  function answer(question) {
    try { return answerOf(question); } finally {
      if (ended !== null) ended.lent = undefined;
      over?.evaluate?.release();
    }
  }

  function answerOf({ node: key, cls, action }) {
    const { result, acts, evaluate, base } = finish();
    const maxGainBb = result.maxGain;
    const solved = { maxGainBb, iterations: result.iterations,
      model: { kind: modelKindOf(result.request.seats), maxIn: result.model.maxIn, tables: Object.fromEntries(Object.entries(result.model.tables).map(([name, { sha256 }]) => [name, sha256])) } };
    if (!result.claim) return { accurate: false, ...solved };
    const node = result.nodes.find((one) => one.key === key);
    if (!node || !Number.isInteger(cls) || !(cls >= 0 && cls < HAND_CLASSES.length) || (action !== 0 && action !== 1)) throw failed('no such decision');
    const act = acts[key];
    const reach = base.reach[key];
    // The lab's own thresholds (training/solver/solution.js decisionNumbers): how often the line is played, whether this
    // hand can meet it, and how much of the range takes each action — which matters only when somebody decides after it.
    let line = 0;
    let taken = 0;
    for (let c = 0; c < SHARE.length; c += 1) { line += SHARE[c] * reach[c]; taken += SHARE[c] * reach[c] * act[c]; }
    const history = key.slice(key.indexOf(':') + 1);
    const decidesAfter = (bit) => result.nodes.some((one) => one.seat > node.seat && one.key.slice(one.key.indexOf(':') + 1).startsWith(`${history}${bit}`));
    const share = [1 - taken / line, taken / line];
    const supported = share.map((part, bit) => atLeast(part, SOLUTION_LIMITS.supportShare, ROUNDING) || !decidesAfter(bit));
    const said = { accurate: true, ...solved };
    const none = (refused) => ({ ...said, refused, lossBb: null, marginBb: null, best: null, compared: 0, frequency: null });
    if (!atLeast(line, SOLUTION_LIMITS.reachShare, ROUNDING)) return none('line-not-reached');
    if (!(reach[cls] > SOLUTION_LIMITS.facingShare)) return none('hand-not-possible');
    if (!supported[action]) return none('action-not-supported');
    const weight = SHARE[cls] * reach[cls];
    let margin;
    if (base.values) margin = (base.values[key][cls * 2 + 1] - base.values[key][cls * 2]) / (weight * BB);
    else {
      const gain = (p) => { const changed = Float64Array.from(act); changed[cls] = p; return evaluate({ ...acts, [key]: changed }).gains[node.seat]; };
      margin = (gain(0) - gain(1)) / weight;
    }
    const compared = supported[1 - action] ? 2 : 1;
    const best = compared === 2 && (action === 1 ? margin < 0 : margin > 0) ? 1 - action : action;
    return { ...said, refused: null, lossBb: best === action ? 0 : Math.abs(margin), marginBb: margin, best, compared, frequency: action === 1 ? act[cls] : 1 - act[cls] };
  }

  function advance(turn) {
    const progress = job.advance(turn);
    settle();
    return progress;
  }

  function stop() {
    const progress = job.stop();
    settle();
    return progress;
  }

  return { advance, progress: () => job.progress(), stop, result: () => job.result(), grid: answer };
}

// A job that is over, without its solver.
function frozen(progress, result) {
  const said = () => ({ ...progress });
  return { advance: said, progress: said, stop: said, result: () => structuredClone(result) };
}
