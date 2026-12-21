// The largest configurations the lab's large-field computations admit that finish well inside the field deadline, run the way the
// service runs them (a child of its own, the heap limit the service chose, an answer that leaves whole). The ones that take
// tens of seconds (the largest game simulations) are measured under the shared lock and written in the design memo; they are
// not run here because a slow machine would end them at their deadline, which is an honest answer and not a test result.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createIcmSlot, ICM_LIMITS } from '../tools/lab-icm-slot.js';
import { estimateFieldModels, estimateFieldIcm } from '../training/icm/field-icm.js';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const slotOf = () => createIcmSlot({ physical: () => 64 * 1024 ** 3 });
const long = (head) => [...head, ...Array.from({ length: 10000 - head.length }, () => 1)];

test('the two-model range on the largest list sizes: 10,000 players, 10,000 prizes, nine seats', async () => {
  const slot = slotOf();
  const request = { players: 10000, totalChips: 1_000_000, table: { stacks: Array.from({ length: 9 }, () => 100), hero: 0 }, prizes: long([2]), samples: 3000, seed: 1 };
  const answer = await slot.run('models', request);
  assert.equal(answer.limits.maxOldGenerationSizeMb, ICM_LIMITS.heapMb.models, 'the heap limit the thread really had');
  assert.deepEqual(answer.result, estimateFieldModels(request), 'what the module answers in this process');
  assert.equal(answer.result.modelRange.length, 9);
  await slot.dispose();
});

test('six seats with a million and a half samples, and a long prize list that is exact (no sample notation)', async () => {
  const slot = slotOf();
  const six = { players: 10000, totalChips: 1_000_000, table: { stacks: [30000, 28000, 26000, 24000, 22000, 20000], hero: 0 }, prizes: [10, 9, 8, 7, 6, 5, 4, 3, 2, 1],
    field: { model: 'spread', cv: 1 }, samples: 1_500_000, seed: 1 };
  const answer = await slot.run('field', six);
  assert.equal(answer.result.seats.length, 6);
  assert.equal(answer.result.sampling.samples > 0, true);
  const exact = { players: 10000, totalChips: 1_000_000, table: { stacks: Array.from({ length: 9 }, () => 100), hero: 3 }, prizes: long([5, 3]) };
  const exactAnswer = await slot.run('field', exact);
  assert.deepEqual(exactAnswer.result, estimateFieldIcm(exact));
  assert.equal(exactAnswer.result.sampling.samples, null, 'no samples: the answer is exact');
  await slot.dispose();
});
