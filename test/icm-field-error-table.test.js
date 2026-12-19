// #472 PR-A: the error table is deterministic and judges what it should (regular cells), with small cells for CI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildErrorTable, buildModelTable, judgeRegular } from '../training/icm/error-table.js';

const CELLS = [
  { name: 'N=30 K=5', players: 30, totalChips: 3000, stacks: [160, 90, 70, 120], hero: 0, prizes: [500, 300, 200, 120, 80] },
  { name: 'rare first prize', players: 10, totalChips: 1000009, stacks: [1, 1], hero: 0, prizes: [100000, 1, 1, 1, 1, 1, 1, 1] },
];

test('the table is the same bytes twice, classifies strata from the exact moments and keeps unresolved runs in the counts', () => {
  const a = buildErrorTable({ cells: CELLS, reps: 12, samples: 2000, seed: 5 });
  const b = buildErrorTable({ cells: CELLS, reps: 12, samples: 2000, seed: 5 });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.ok(a.cells[0].seats.every((row) => row.stratum === 'regular'));
  assert.ok(a.cells[1].seats.every((row) => row.stratum === 'sparse'), 'a rare prize is never called regular');
  assert.ok(a.cells[1].seats.every((row) => row.thin === 12), 'every repetition of the rare cell is flagged thin');
  assert.ok(a.cells[1].bubble.every((row) => row.noisy === 12 && row.ok === 0 && row.reps === 12));
  assert.ok(a.cells[0].seats.every((row) => row.reps === 12));
});

test('a regular cell passes the judgement with the fixed seeds, and a wrong estimator is caught (a biased copy of a row fails it)', () => {
  const table = buildErrorTable({ cells: [CELLS[0]], reps: 30, samples: 5000, seed: 7 });
  assert.deepEqual(judgeRegular(table, { reps: 30 }), []);
  const biased = JSON.parse(JSON.stringify(table));
  biased.cells[0].seats[0].biasT = 7;
  assert.equal(judgeRegular(biased, { reps: 30 }).length, 1);
});

test('a numerically unresolved positive variance is sparse, never constant; only flat payouts are constant', () => {
  const huge = { name: 'tiny chance to miss first', players: 10, totalChips: 10000000009, stacks: [10000000000], hero: 0, prizes: [1000000000000, 1] };
  const table = buildErrorTable({ cells: [huge], reps: 4, samples: 1000, seed: 3 });
  assert.equal(table.cells[0].seats[0].stratum, 'sparse');
  const flat = { name: 'flat', players: 10, totalChips: 1000, stacks: [100, 100], hero: 0, prizes: new Array(10).fill(5) };
  assert.ok(buildErrorTable({ cells: [flat], reps: 4, samples: 1000, seed: 3 }).cells[0].seats.every((r) => r.stratum === 'constant'));
});

test('the model table puts the truth of the oracle beside the two field models and does not claim it is inside', () => {
  const table = buildModelTable({
    cells: [{ name: 'small', stacks: [300, 150, 80], fieldStacks: [600, 60, 60, 60, 60, 50, 50, 40], hero: 0, prizes: [500, 300, 200, 100] }], samples: 3000, seed: 2,
  });
  const rows = table.cells[0].seats;
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => Number.isFinite(r.truth) && Number.isFinite(r.equal) && Number.isFinite(r.spread) && r.gapSe >= 0 && typeof r.inRange === 'boolean'));
  assert.equal(JSON.stringify(table), JSON.stringify(buildModelTable({
    cells: [{ name: 'small', stacks: [300, 150, 80], fieldStacks: [600, 60, 60, 60, 60, 50, 50, 40], hero: 0, prizes: [500, 300, 200, 100] }], samples: 3000, seed: 2,
  })));
});

test('a bubble factor without a resolved exact reference never becomes a coverage or a bias made of a missing number', () => {
  const unresolved = { name: 'satellite-like', players: 2000, totalChips: 200000, stacks: new Array(9).fill(100), hero: 0, prizes: new Array(1000).fill(1) };
  const table = buildErrorTable({ cells: [unresolved], reps: 2, samples: 1000, seed: 1 });
  for (const row of table.cells[0].bubble) {
    assert.equal(row.reference, 'unavailable');
    assert.equal(row.exact, null);
    assert.ok(row.coverage95 === null && row.zBias === null && row.riskPremiumCoverage95 === null);
    assert.equal(row.reps, 2);
  }
  const resolved = buildErrorTable({ cells: [CELLS[0]], reps: 4, samples: 2000, seed: 3 });
  assert.ok(resolved.cells[0].bubble.every((row) => row.reference === 'resolved' && row.exact > 0 && row.riskPremiumCoverage95 !== undefined));
  assert.ok(resolved.cells[0].seats.every((row) => row.meanSe > 0 && row.sdOfEstimates >= 0));
});

test('the model table is measured on the excess: a floor on every place changes neither the gap nor the in-range answer', () => {
  const cell = { name: 'x', stacks: [1, 1], fieldStacks: new Array(8).fill(1), hero: 0, prizes: [2, 1, ...new Array(8).fill(0)] };
  const plain = buildModelTable({ cells: [cell], samples: 20000, seed: 1 });
  const lifted = buildModelTable({ cells: [{ ...cell, prizes: cell.prizes.map((p) => p + 800000000000000) }], samples: 20000, seed: 1 });
  plain.cells[0].seats.forEach((row, i) => {
    assert.equal(lifted.cells[0].seats[i].gap, row.gap);
    assert.equal(lifted.cells[0].seats[i].inRange, row.inRange);
  });
});

test('the model range of a winner-take-all request with a huge prize is in range: the three routes round differently, the slack scales with the number', () => {
  const cell = { name: 'wta', stacks: [4], fieldStacks: new Array(9).fill(1), hero: 0, prizes: [100000000] };
  const row = buildModelTable({ cells: [cell], samples: 1000, seed: 1 }).cells[0].seats[0];
  assert.equal(row.gap, 0);
  assert.equal(row.inRange, true);
});

test('the error table prints what the sampler reports beside the exact values, and a small field is cross-checked with the subset oracle', () => {
  const cell = { name: 'small', players: 12, totalChips: 1200, stacks: [300, 200], hero: 0, prizes: [400, 250, 150, 100, 60, 40] };
  const table = buildErrorTable({ cells: [cell], reps: 5, samples: 4000, seed: 2 });
  assert.ok(table.cells[0].oracleCheck.maxRelativeDifference < 1e-9);
  const row = table.cells[0].bubble[0];
  assert.equal(row.reference, 'resolved');
  assert.ok(row.ok === 5 && row.bfMean > 1 && row.bfMeanSe > 0 && row.riskPremiumMean > 0 && row.riskPremiumMeanSe > 0 && row.exactRiskPremium > 0);
  const big = buildErrorTable({ cells: [{ ...cell, players: 100, totalChips: 10000, stacks: [300, 200] }], reps: 2, samples: 1000, seed: 2 });
  assert.equal(big.cells[0].oracleCheck, null);
});
