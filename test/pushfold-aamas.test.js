// #413 PR-B1: the heads-up chip-EV solution against the public source (Miltersen & Sørensen, AAMAS 2007):
// a single hand, small blind 300, big blind 600, 8,000 chips in all, no ante, jam or fold.
// The paper solves the tournament; these are the facts of that solution that a one-hand chip-EV game must also show
// (the 43s/J2o reversal and a small blind that mixes a single hand), plus the indifference of every mixed class.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { createSolver } from '../training/pushfold/pf-solver.js';
import { pairSource } from '../training/pushfold/pf-source.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { HAND_CLASSES } from '../shared/poker-eval.js';

const bytes = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
const table = openAllin2(bytes, createHash('sha256').update(bytes).digest('hex'));
const source = pairSource(table);
const SB = 300; const BB = 600;
const at = (name) => HAND_CLASSES.indexOf(name);

function solveAt(E, over = {}) {
  const solver = createSolver({
    players: 2, sb: SB, bb: BB, ante: 0, stacks: [E, 8000 - E], maxIterations: 20000, gainTarget: 1e-6, ...over,
  }, source);
  solver.step(100000);
  const result = solver.result();
  return { result, push: result.nodes.find((n) => n.key === '0:').act, call: result.nodes.find((n) => n.key === '1:1').act };
}

// The small blind's expected net (in BB) of shoving each class minus folding it, from the big blind's returned
// call frequencies and the table only — nothing of the solver's own values.
function pushMinusFold(E, call) {
  const effective = Math.min(E, 8000 - E);
  const diff = new Array(169).fill(0);
  for (let i = 0; i < 169; i += 1) {
    let weight = 0; let value = 0;
    for (let j = 0; j < 169; j += 1) {
      const cell = table.lookup(i, j);
      if (cell.combos === 0) continue;
      const equity = (cell.win + cell.tie / 2) / cell.total;
      weight += cell.combos;
      value += cell.combos * ((1 - call[j]) * BB + call[j] * (2 * equity - 1) * effective);
    }
    diff[i] = (value / weight - -SB) / BB;
  }
  return diff;
}

test('theorem 1: at 4,000 each, 86o is mixed — shoving and folding are both in its support', () => {
  const { result, push, call } = solveAt(4000);
  assert.equal(result.converged, true);
  assert.ok(Math.max(...result.gains) <= 1e-6, `gains ${result.gains}`);
  const p = push[at('86o')];
  assert.ok(p >= 0.02 && p <= 0.98, `86o shoves ${p}`);
  assert.ok(Math.abs(pushMinusFold(4000, call)[at('86o')]) <= 0.02, 'shoving and folding 86o are within 0.02 BB');
});

test('figure 7: 43s folds and J2o shoves at 1,800, the reverse at 3,600', () => {
  const low = solveAt(1800);
  assert.ok(low.push[at('43s')] <= 0.05, `43s at 1800: ${low.push[at('43s')]}`);
  assert.ok(low.push[at('J2o')] >= 0.95, `J2o at 1800: ${low.push[at('J2o')]}`);
  const high = solveAt(3600);
  assert.ok(high.push[at('43s')] >= 0.95, `43s at 3600: ${high.push[at('43s')]}`);
  assert.ok(high.push[at('J2o')] <= 0.05, `J2o at 3600: ${high.push[at('J2o')]}`);
});

test('figure 5: at every stack the small blind mixes at most two classes, and each is nearly indifferent', () => {
  for (const E of [800, 1200, 1800, 2400, 3000, 3600, 4000]) {
    const { result, push, call } = solveAt(E);
    assert.equal(result.converged, true, `E=${E}`);
    const diff = pushMinusFold(E, call);
    const mixed = [];
    push.forEach((p, i) => { if (p >= 0.02 && p <= 0.98) mixed.push(i); });
    assert.ok(mixed.length <= 2, `E=${E} mixes ${mixed.map((i) => `${HAND_CLASSES[i]}:${push[i].toFixed(2)}`)}`);
    for (const i of mixed) assert.ok(Math.abs(diff[i]) <= 0.02, `E=${E} ${HAND_CLASSES[i]} differs by ${diff[i]} BB`);
    // Away from the mixed classes the solver's choice is the better action.
    push.forEach((p, i) => {
      if (mixed.includes(i)) return;
      assert.ok(p > 0.98 ? diff[i] >= -0.02 : diff[i] <= 0.02, `E=${E} ${HAND_CLASSES[i]} shoves ${p} but shove−fold is ${diff[i]} BB`);
    });
  }
});

test('with the default stop rule the profile is still within 0.009 BB a hand for both seats', () => {
  const solver = createSolver({ players: 2, sb: SB, bb: BB, ante: 0, stacks: [4000, 4000] }, source);
  solver.step(100000);
  const result = solver.result();
  assert.equal(result.converged, true);
  assert.ok(result.gains.every((g) => g <= 0.009), `${result.gains}`);
  assert.equal(result.iterations % 25, 0);
});
