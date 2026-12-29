// One item of the precomputed library asked of a solver child (#577), in the lab's own messages (tools/lab-solver-job.js, protocol 2).
//
// A child is asked for one solve only, of the very spot its item's address was made from: so nothing it says can be of another. What is
// looked at is whether the solve had ended, whether every answer is of that end, and whether each is of the decision that was asked
// about. Its numbers are not judged: they are this repository's own solver's.
import { icmModel } from '../training/solver/icm-table.js';
import { SOLVE, flopLines, makeItem } from '../training/solver/library/item.js';

// The lab's own times for a flop (tools/lab-service.js): a solve ends itself at its deadline, but looks at the clock between iterations only.
export const SOLVE_LIMITS = Object.freeze({ deadlineMs: 30 * 60_000, graceMs: 5 * 60_000, replyMs: 10 * 60_000 });
/** after(ms, run) returns what takes it back. Nothing here keeps the process going. */
export const systemClock = Object.freeze({
  now: () => performance.now(),
  after(ms, run) { const timer = setTimeout(run, ms); timer.unref?.(); return () => clearTimeout(timer); },
});

// What an answer's status has to share with the end of the solve.
const END = ['stopped', 'running', 'target', 'iteration', 'revision', 'measuredAt', 'exploitabilityShare'];

/** Whether a solve that says `status` ended as an item's has to: near enough at a measurement, or at the last iteration there may be. */
function isEnd(status, { spot, admitted }) {
  const { stopped, running, target, iteration, revision, measuredAt, exploitabilityShare: share, decisions, hands, icm } = status;
  if (running !== false || target !== SOLVE.maxIterations || revision !== iteration || measuredAt !== iteration) return false;
  if (stopped === 'goal' ? !(share <= SOLVE.goal) : stopped !== 'target' || iteration !== SOLVE.maxIterations) return false;
  if (decisions !== admitted.decisions || String(hands) !== String(admitted.hands)) return false;
  // What tells a solve for prizes from one for chips on the same tree.
  if (spot.utility === undefined) return icm === undefined;
  const model = icmModel(spot);
  return String(icm?.potValues) === String([0, 1].map((p) => model.potValue(p, [0, 0])));
}

/**
 * Asks `worker` (tools/lab-solver-process.js startLabSolver, just made) for the item `spec` (item.js itemSpec). The start is sent before this
 * returns. `admitted` is { workers, maxBytes, decisions, hands }, as the lab admitted the spot. Resolves, always, with one of
 *   { content }       the item (item.js makeItem)
 *   { failed: code }  the solve was refused, failed, ended short of its goal, said something that is not of it, or said nothing for too long
 *   { ended: true }   `signal` was aborted: whoever did ends the child. Nothing more is waited for, least of all a word of the child's.
 * The child is left as it is.
 */
export function solveItem(worker, { spec, admitted, signal, clock = systemClock, limits = SOLVE_LIMITS }) {
  const { spot } = spec;
  return new Promise((resolve) => {
    let asked = 0;
    let over = false;
    let done = null; // the child's word that the solve ended, whenever it came
    let waiting = null; // { is(message), take(message), cancel() }
    const finish = (result) => {
      over = true;
      waiting?.cancel();
      waiting = null;
      worker.off('message', hear);
      worker.off('exit', lost);
      signal.removeEventListener('abort', end);
      resolve(result);
    };
    const fail = (code) => finish({ failed: code });
    const end = () => finish({ ended: true });
    const lost = () => fail('LIBRARY_CHILD_LOST');
    const hear = (message) => {
      if (message?.event === 'done') done = message;
      if (message?.event === 'failed') fail(message.code);
      else if (waiting?.is(message)) { const { take, cancel } = waiting; cancel(); waiting = null; take(message); }
    };
    // (Once this is over nothing is asked and nothing waited for: it may end between a message and what is made of it.)
    const wait = (is, ms) => new Promise((take) => { if (!over) waiting = { is, take, cancel: clock.after(ms, () => fail('LIBRARY_CHILD_SILENT')) }; });
    const ask = (type, body) => {
      asked += 1;
      const id = asked;
      const answer = wait((message) => message?.id === id, limits.replyMs);
      if (!over) worker.postMessage({ id, type, ...body });
      return answer.then((message) => { if (!message.ok) throw Object.assign(new Error('refused'), { code: message.code }); return message.result; });
    };
    async function run() {
      await ask('start', { spec: spot, target: SOLVE.maxIterations, goal: SOLVE.goal, deadlineMs: limits.deadlineMs, workers: admitted.workers, active: admitted.workers, maxBytes: admitted.maxBytes });
      const { status } = done ?? await wait((message) => message?.event === 'done', limits.deadlineMs + limits.graceMs);
      if (!isEnd(status, { spot, admitted })) return fail('LIBRARY_NOT_ENDED');
      const answers = [];
      for (const { path } of flopLines(spot)) {
        const answer = await ask('node', { path, extra: true, revision: status.revision });
        if (!END.every((field) => answer?.status?.[field] === status[field])) return fail('LIBRARY_ANSWER_INVALID');
        answers.push(answer);
      }
      return finish({ content: makeItem(spec, { iterations: status.iteration, gapShare: status.exploitabilityShare }, answers) });
    }
    worker.on('message', hear);
    worker.on('exit', lost);
    // (It stays: a trouble told once this is over would otherwise have no listener, and end the process.)
    worker.on('error', lost);
    signal.addEventListener('abort', end);
    run().catch((error) => fail(error?.code ?? 'LIBRARY_SOLVE_FAILED'));
  });
}
