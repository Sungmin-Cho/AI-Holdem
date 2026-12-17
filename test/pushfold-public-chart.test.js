// #413 PR-B2a: the heads-up push/fold solve against a public chart.
// Source: the HeadsUp Push/Fold Nash Equilibrium tables of HoldemResources.net (https://www.holdemresources.net/hune),
// "No Ante" set, read on 2026-12-17. Its premise is the game solved here: the small blind (0.5 BB) may only shove or
// fold, the big blind may only call or fold, no ante, one effective stack in big blinds. A cell is the largest
// effective stack at which the hand still shoves (pusher grid) or calls (caller grid), shown to 0.1 BB, "20+" above.
// Only a few boundary hands are kept here; the full comparison (212 cells, 210 within 0.1 BB) is in the PR description.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { HAND_CLASSES } from '../shared/poker-eval.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { createSolver } from '../training/pushfold/pf-solver.js';
import { pairSource } from '../training/pushfold/pf-source.js';

const sha = fs.readFileSync(new URL('../training/data/allin2-v1.sha256', import.meta.url), 'utf8').split(/\s+/)[0];
const source = pairSource(openAllin2(fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url)), sha));
const names = HAND_CLASSES.map(String);

const PUSH = { K8o: 18.0, J5s: 14.7, Q5o: 8.9, '92s': 3.7, T3o: 3.4 };
const CALL = { A4o: 18.3, J9s: 13.4, K4o: 9.1, '96s': 5.8, '63s': 3.8 };
const MARGIN = 0.25; // BB: a quarter of a big blind either side of the printed boundary

function frequencies(stackBb) {
  const chips = Math.round(stackBb * 100);
  const solver = createSolver({
    players: 2, sb: 50, bb: 100, ante: 0, stacks: [chips, chips], maxIterations: 60000, gainTarget: 0.000002,
  }, source);
  while (!solver.progress().done) solver.step(500);
  const result = solver.result();
  assert.equal(result.converged, true, `stack ${stackBb}: ${result.gains}`);
  const at = (key) => result.nodes.find((node) => node.key === key).act;
  return { push: at('0:'), call: at('1:1') };
}

for (const [side, chart] of [['push', PUSH], ['call', CALL]]) {
  test(`${side} boundaries of the public heads-up chart: the hand is in a quarter big blind below and out above`, () => {
    for (const [hand, boundary] of Object.entries(chart)) {
      const i = names.indexOf(hand);
      assert.ok(i >= 0, hand);
      assert.ok(frequencies(boundary - MARGIN)[side][i] >= 0.5, `${side} ${hand} at ${boundary - MARGIN} BB`);
      assert.ok(frequencies(boundary + MARGIN)[side][i] < 0.5, `${side} ${hand} at ${boundary + MARGIN} BB`);
    }
  });
}
