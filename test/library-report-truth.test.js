// The value a report reads of a decision, where a class of hands has none (#640): held to the value of the whole decision on a
// flop that is solved here, every action counted, the ones the item says nothing of too. In chips and with a prize structure.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createSolver } from '../training/solver/cfr.js';
import { admitFlop } from '../training/solver/flop-limits.js';
import { icmModel } from '../training/solver/icm-table.js';
import { lazyTree, prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { FLOP_SETS } from '../training/solver/library/flop-sets.js';
import { SOLVE, UNITS, flopLines, makeItem } from '../training/solver/library/item.js';
import { libraryReport, nodeValue, saidValue, valueWidths } from '../training/solver/library/report.js';
import { flopWorkers } from './helpers/lab-flop-worker.mjs';
import { presetItem } from './helpers/library-item.mjs';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

/**
 * The item of a spot after `iterations` of the lab's own solve, and the value of its first decision to the player who makes it
 * (big blinds) counted from the solve itself. A bound holds of any pair of strategies, so the solve need not be a finished one:
 * the item says it ran all there may be, which is what lets one be made of it.
 */
async function solved(input, iterations) {
  const item = presetItem(input);
  const { spot } = item.spec;
  const kernelSpot = prepareKernelSpot(spot, { maxBytes: Infinity });
  const { threads } = admitFlop(kernelSpot, { threads: 1, limit: 4 * 1024 ** 3 });
  const worker = flopWorkers().createWorker();
  const waiting = new Map();
  let ended;
  const done = new Promise((resolve) => { ended = resolve; });
  worker.on('message', (message) => { if (message.event === 'done') ended(message.status); else waiting.get(message.id)?.(message); });
  let asked = 0;
  const ask = (type, body) => new Promise((resolve) => { asked += 1; waiting.set(asked, resolve); worker.postMessage({ id: asked, type, ...body }); });
  try {
    await ask('start', { spec: spot, target: iterations, goal: 1e-9, deadlineMs: 600_000, workers: threads, active: threads, maxBytes: 4 * 1024 ** 3 });
    const status = await done;
    const answers = [];
    for (const { path } of flopLines(spot)) answers.push((await ask('node', { path, extra: true, revision: status.revision })).result);
    const content = makeItem(item.spec, { iterations: SOLVE.maxIterations, gapShare: status.exploitabilityShare }, answers);

    const { kernel } = worker.solve;
    const tree = lazyTree(kernelSpot);
    const root = tree.addressOf(tree.root);
    const { board, hands } = kernelSpot;
    const counter = createSolver({ tree: { root: { type: 'showdown', amount: 0 }, decisions: [] }, board, hands });
    const count = hands[0].c1.length;
    const facing = counter.compatibleExact(0, hands[1].weight, new Float64Array(count));
    const [mix] = await kernel.strategies([root]);
    const values = await kernel.valuesBelow(root, 0, Float64Array.from(hands[1].weight));
    // What chip EV adds back to the solver's zero-sum values (half the pot), or a tournament spot's worth of folding taken away.
    const offset = spot.utility === undefined ? spot.pot / 2 : -icmModel(spot).foldValue(0, [0, 0]);
    let sum = 0, whole = 0;
    for (let i = 0; i < count; i += 1) {
      const weight = hands[0].weight[i] * facing[i];
      if (!(weight > 0)) continue;
      let value = 0;
      for (let a = 0; a < values.length; a += 1) value += mix[a * count + i] * (values[a][i] / facing[i] + offset);
      sum += weight * value;
      whole += weight;
    }
    // The second player's, from the decision below each of the first one's actions (a prize structure: the two do not make the pot).
    const others = hands[1].c1.length;
    const ofSecond = spot.utility === undefined ? spot.pot / 2 : -icmModel(spot).foldValue(1, [0, 0]);
    const met = counter.compatibleExact(1, hands[0].weight, new Float64Array(others));
    const per = new Float64Array(others);
    for (const [a, node] of tree.root.children.entries()) {
      const address = tree.addressOf(node);
      const reach = Float64Array.from(hands[0].weight, (weight, i) => weight * mix[a * count + i]);
      const facingThere = counter.compatibleExact(1, reach, new Float64Array(others));
      const [answer] = await kernel.strategies([address]);
      const there = await kernel.valuesBelow(address, 1, reach);
      for (let j = 0; j < others; j += 1) {
        for (let b = 0; b < there.length; b += 1) per[j] += answer[b * others + j] * (there[b][j] + ofSecond * facingThere[j]);
      }
    }
    let last = 0, all = 0;
    for (let j = 0; j < others; j += 1) {
      last += hands[1].weight[j] * per[j];
      all += hands[1].weight[j] * met[j];
    }
    return { spot, content, truth: sum / whole, second: last / all };
  } finally { await worker.terminate(); }
}

const PRIZES = { stacks: Array(6).fill(10), payouts: [5000, 3000, 2000] };
const BOARD = ['As', '7d', '2c'];
for (const [name, input] of [
  ['chip EV', { board: BOARD, depth: 10 }],
  ['a prize structure', { board: BOARD, depth: 10, opener: 'UTG', icm: PRIZES }],
]) test(`a first decision whose classes have no value is read within its bound of the exact value: ${name}`, { timeout: 600_000 }, async () => {
  const { spot, content, truth, second } = await solved(input, 40);
  const [, , classes] = content.nodes[0];
  // The case there is: no class that is there has a value of its own, and two actions have values.
  assert.ok(classes.every(([, share, value]) => share === 0 || value === null), 'no class of this decision has a value');
  assert.ok(classes[0][4].filter((_, a) => classes.some((row) => row[4][a] !== null)).length >= 2, 'more than one action has one');
  const [width] = valueWidths(spot);
  const read = nodeValue(content.nodes[0], true);
  const said = saidValue({ ...read, value: read.value / UNITS.value }, width, spot.pot);
  assert.ok(said.bound > 0 && said.bound <= 0.03 * spot.pot, `a bound that is said: ${said.bound}`);
  // (The item holds its numbers in thousandths of a big blind and ten-thousandths of a frequency.)
  assert.ok(Math.abs(said.value - truth) <= said.bound + 0.001, `${said.value} is not within ${said.bound} of ${truth}`);
  // And near it: a tenth of what is allowed, on these two.
  assert.ok(Math.abs(said.value - truth) <= 0.003 * spot.pot, `${said.value} is far from ${truth}`);
  // The two players as the report says them (every flop of the set being this one).
  const report = libraryReport('fs1-25', new Map(FLOP_SETS['fs1-25'].map(([flop]) => [flop, content])));
  // (The same bound, summed over the flops: equal but for the last digit of a float.)
  assert.ok(Math.abs(report.all.ev[0].bound - said.bound) < 1e-12, `${report.all.ev[0].bound} for ${said.bound}`);
  for (const [player, exact] of [[0, truth], [1, second]]) {
    const { value, bound } = report.all.ev[player];
    assert.ok(value !== null && Math.abs(value - exact) <= bound + 0.001, `player ${player}: ${value} is not within ${bound} of ${exact}`);
    assert.ok(Math.abs(value - exact) <= 0.003 * spot.pot, `player ${player}: ${value} is far from ${exact}`);
  }
});
