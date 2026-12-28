// The lab's solver as the service sees it (tools/lab-solver-process.js startLabSolver), in this process: the child's own
// job (tools/lab-solver-job.js) on stand-in kernel workers (fake-solver-worker.mjs; for a spot of three players
// fake-threeway-worker.mjs, with `faults` in the order they are made in). As the child does (tools/lab-solver-child.js), it picks its
// job by the first message: a preflop start is the preflop job's (preflop-workers.mjs). No process and no thread is made.
//   posted      everything the service sent, in order (its own copies)
//   said        everything the service was told, in order
//   fakes       the kernel workers of the solve it made (threes: of a solve of three players)
//   hold()      what the job says from now on waits; the function it returns lets it out
//   lose()      the solve loses a kernel worker
//   unconfirmed terminate() never answers and nothing exits
import { EventEmitter } from 'node:events';
import { createLabJob, createLabSolve } from '../../tools/lab-solver-job.js';
import { createPreflopJob } from '../../tools/lab-solver-preflop-job.js';
import { fakeWorkers } from './fake-solver-worker.mjs';
import { fakes as threewayWorkers } from './fake-threeway-worker.mjs';
import { fakeWorkerFactory } from './preflop-workers.mjs';

export function flopWorkers({ now = Date.now, refusePost = () => false, wrap = (made) => made, pause = undefined, faults = [] } = {}) {
  const made = [];
  const createWorker = () => {
    const worker = new EventEmitter();
    const fakes = fakeWorkers();
    const threes = threewayWorkers(faults);
    const queue = [];
    let gate = Promise.resolve();
    let draining = false;
    // A message a turn, as the adapter of the real child tells them: what one settles runs before the next is heard.
    const drain = async () => {
      if (draining) return;
      draining = true;
      while (queue.length) {
        await gate;
        await new Promise((resolve) => { setImmediate(resolve); });
        const [message, sent] = queue.shift();
        if (!worker.terminated) { worker.said.push(message); worker.emit('message', message); sent?.(); }
      }
      draining = false;
    };
    const post = (message, sent) => { queue.push([structuredClone(message), sent]); void drain(); };
    let job = null;
    const choose = ({ type }) => (type === 'preflopStart' ? createPreflopJob({ post, createWorker: fakeWorkerFactory() }) : createLabJob({ now, ...(pause ? { pause } : {}),
      makeSolve: async (spec, resources) => { const solve = wrap(await createLabSolve(spec, { ...resources, createWorker: (spec?.kind === 'threeway' ? threes : fakes).createWorker })); worker.solve = solve; return solve; },
      post }));
    Object.assign(worker, {
      posted: [], said: [], fakes, threes, terminated: false, unconfirmed: false, solve: null,
      postMessage(message) {
        if (refusePost(message)) throw new Error('injected: not posted');
        const copy = structuredClone(message);
        worker.posted.push(copy);
        setImmediate(() => { if (!worker.terminated) { job ??= choose(copy); job.handle(copy); } });
      },
      async terminate() {
        worker.terminateCalls = (worker.terminateCalls ?? 0) + 1;
        if (worker.unconfirmed) return new Promise(() => {});
        if (worker.slowEnd) await worker.slowEnd;
        worker.terminated = true;
        await worker.solve?.kernel?.close();
        return undefined;
      },
      unref() {},
      hold() { let open; gate = new Promise((resolve) => { open = resolve; }); return () => { open(); gate = Promise.resolve(); }; },
      lose() { fakes.created[0].exit(1); },
      types: () => worker.posted.map(({ type }) => type),
    });
    made.push(worker);
    return worker;
  };
  return { createWorker, made };
}

const RUN_ID = '11111111-1111-4111-8111-111111111111';
/** The drill session of a measurement run that is open, as the store holds it. */
export const openRun = (mode = 'assessment') => ({ sessionId: RUN_ID, mode, queue: [{ questionId: 'q1' }, { questionId: 'q2' }], index: 1, pending: null, answers: [{ questionId: 'q1', action: 'fold' }] });
