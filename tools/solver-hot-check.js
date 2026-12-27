// Whether this machine's WebAssembly gives the numbers of the JavaScript kernel, asked once before the first solve whose
// hot loops run in it (training/solver/kernel-hot.js): a small flop spot is solved for three iterations and its storage
// and exploitability are compared with what the JavaScript kernel gives, which is written here (CHECK.pin; the tests
// solve it with that kernel on every platform they run on). A processor or a version of Node whose code for the SIMD
// instructions were wrong would otherwise give wrong answers without a sign.
//
// Three iterations: the discount of a positive regret is 0 and 1/2 before the first two and 0.739 before the third, and a
// negative one's is always 1/2, so only then does taking one for the other show. The spot has decisions of two, three and
// four actions, terminals in two, four and eight lanes, an odd and an even number of hands, hands with and without a twin,
// and ties. Decisions of more actions are the tests' to check.
import { createHash } from 'node:crypto';
import { HOT_LIMIT } from '../training/solver/kernel-heap.js';
import { BASE_BYTES, createLocalSolver, kernelBudget } from '../training/solver/kernel-split.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';

/** The spot, written out (no chart is read), how it is solved, and what the JavaScript kernel says: a hash of the storage and the two exploitabilities. */
export const CHECK = Object.freeze({
  spec: Object.freeze({ schemaVersion: 1, street: 'flop', board: ['Ks', '9d', '4c'], pot: 5.5, stack: 8,
    ranges: [{ KQs: 1, '76s': 1 }, { QQ: 1, '76s': 0.5 }], tree: { bet: [0.33, 0.66, 1], raise: [], maxRaises: 0 }, line: null, observed: null }),
  iterations: 3,
  measuredAfter: Object.freeze([1, 3]),
  pin: '0b4497868bd71332c29da2a571ad1544fdadd5726a95b192f58fb11c43bb4576 4.148691318994973 2.972665017451621',
});

/** What a solve of the spot says, as one string: the SHA-256 of its storage in the canonical order, and the exploitabilities. */
export function checkAnswer(local) {
  const gaps = [];
  for (let k = 1; k <= CHECK.iterations; k += 1) {
    local.solver.iterate();
    if (CHECK.measuredAfter.includes(k)) gaps.push(local.solver.exploitability());
  }
  const { regrets, sums } = local.pages();
  const hash = createHash('sha256');
  for (const page of [...regrets, ...sums]) hash.update(new Uint8Array(page.buffer, page.byteOffset, page.byteLength));
  return [hash.digest('hex'), ...gaps].join(' ');
}

let known = null;
/** Forgets what was found, so that the next call checks again (tests). */
export function forgetHotCheck() { known = null; }

/**
 * What the check itself holds at most while hotCheck runs, counted as a solve on no worker is (kernelBudget): the solve in a
 * heap and, when its answer is not the written one, the JavaScript kernel's beside it. 0 once it is known: nothing is run.
 */
export function hotCheckBytes() {
  if (known) return 0;
  const { total, plain } = kernelBudget(prepareKernelSpot(CHECK.spec), { threads: 0, hot: { limit: HOT_LIMIT } });
  return total + plain.total - BASE_BYTES.process;
}

// What the check finds: { answer, stale } (`stale`: not `pin`, and yet the JavaScript kernel's here), or { missing }. All
// that it solves with is held by this call alone: nothing of it once it has returned.
function found(pin) {
  const spot = prepareKernelSpot(CHECK.spec);
  const local = createLocalSolver({ spot, hot: { limit: HOT_LIMIT } });
  // Never the ordinary arrays against themselves: a shard that is not in a heap is not what is asked about.
  if (local.parts.shard.engine?.name !== 'wasm') return { missing: local.parts.shard.engine?.reason ?? 'not-compiled' };
  const answer = checkAnswer(local);
  return { answer, stale: answer !== pin && answer === checkAnswer(createLocalSolver({ spot })) };
}

/**
 * { passed, reason }. Passed: the answer is the written one, or (`reason` 'pin-stale') it is not and yet the one the
 * JavaScript kernel gives here and now: the discounts are computed by JavaScript, and an engine that rounds them another
 * way is no fault of the loops. Not passed: 'check-failed', or why there was nothing to check (kernel-heap.js openHeaps),
 * which is asked again the next time. The heap is the check's own, whatever limit the solve has, and is let go of before
 * the solve takes its memory: collected here where a process can ask for it, as the lab's solver child can. (`pin` is
 * another answer to compare with: the tests.)
 */
export function hotCheck(pin = CHECK.pin) {
  if (known) return known;
  let result = {};
  try { result = found(pin); } catch { /* it did not get to an answer: not passed */ }
  globalThis.gc?.();
  const { answer = null, stale = false, missing = null } = result;
  if (missing) return { passed: false, reason: missing };
  known = Object.freeze(stale ? { passed: true, reason: 'pin-stale' } : answer === pin ? { passed: true, reason: null } : { passed: false, reason: 'check-failed' });
  return known;
}
