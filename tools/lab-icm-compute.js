// The thread a large-field ICM or game-simulation computation runs in, inside its child process (tools/lab-icm-child.js).
// It has the heap limit the service chose for the computation (resourceLimits), so a computation that fills its heap ends
// this thread, not the child, and the child says so. It writes no file; the one thing it reads is the committed all-in
// pair table the game simulation needs.
import fs from 'node:fs';
import { parentPort, workerData, resourceLimits } from 'node:worker_threads';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { estimateFieldIcm, estimateFieldModels } from '../training/icm/field-icm.js';
import { fgs, fgsDecision } from '../training/icm/fgs.js';

const DATA = new URL('../training/data/', import.meta.url);
const pairTable = () => openAllin2(fs.readFileSync(new URL('allin2-v1.bin', DATA)), fs.readFileSync(new URL('allin2-v1.sha256', DATA), 'utf8').split(/\s+/)[0]);

export const COMPUTATIONS = Object.freeze({
  field: (request) => estimateFieldIcm(request),
  models: (request) => estimateFieldModels(request),
  fgs: (request) => fgs({ ...request, pairTable: pairTable() }),
  fgsDecision: (request) => fgsDecision({ ...request, pairTable: pairTable() }),
});

/** What a module's error says, as the lab may pass it on: the code, and the integer counts of an unreachable history. */
function failure(error) {
  const out = { ok: false, code: typeof error?.code === 'string' ? error.code : 'COMPUTE_FAILED' };
  if (out.code === 'FGS_HISTORY_UNREACHED' && Number.isSafeInteger(error.accepted) && Number.isSafeInteger(error.attempts)) { out.accepted = error.accepted; out.attempts = error.attempts; }
  // A module's own sentence about the input, nothing of a stack or a path.
  if ((out.code === 'FIELD_ICM_INVALID' || out.code === 'FIELD_ICM_LIMIT' || out.code === 'FGS_INVALID') && typeof error.message === 'string') {
    const sentence = error.message.replace(/^[A-Z_]+: /, '');
    if (/^[\x20-\x7e]{1,200}$/.test(sentence)) out.message = sentence;
  }
  return out;
}

// Only as a thread of the child: an importing test has no such data.
if (parentPort && workerData?.icmCompute === true) {
  let answer;
  try {
    const run = COMPUTATIONS[workerData.kind];
    answer = { ok: true, result: run(workerData.request) };
  } catch (error) { answer = failure(error); }
  parentPort.postMessage({ ...answer, limits: { maxOldGenerationSizeMb: resourceLimits?.maxOldGenerationSizeMb ?? null, maxYoungGenerationSizeMb: resourceLimits?.maxYoungGenerationSizeMb ?? null } });
}
