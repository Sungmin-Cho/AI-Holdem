// The record of the EQR table that was measured and not adopted (#498 PR-C2, tools/eqr-v2/result.json): what it says of the passes follows from what it says
// of their situations, and by its own limits it is no candidate, nor was it when it was looked at again (#611). The tool that made it is not in the code any
// more: commit 5327a66f has it, with the plan and the form whose hashes the record keeps.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PRODUCT_EQR } from '../training/preflop-solver/eqr.js';

const record = JSON.parse(fs.readFileSync(new URL('../tools/eqr-v2/result.json', import.meta.url), 'utf8'));
const PASSES = ['p2', 'p3', 'p4'];
const mean = (list) => list.reduce((sum, x) => sum + x, 0) / list.length;

/** Whether a table is within the record's limits: its part of v1's error, and its mean bias in ten-thousandths. */
const within = ({ ratio, bias }) => ratio <= record.limits.ratio && bias <= record.limits.bias;

test('the record is of a table that was not adopted and is no product table, over 39 situations of four or eight flops', () => {
  assert.deepEqual([record.adopted, Object.keys(PRODUCT_EQR), Object.hasOwn(PRODUCT_EQR, record.table)], [false, ['v1'], false]);
  const { situations } = record;
  assert.deepEqual([situations.length, new Set(situations.map(({ name }) => name)).size, situations.filter(({ flops }) => flops === 4).length, situations.filter(({ flops }) => flops === 8).length], [39, 39, 29, 10]);
});

test('the errors and the biases of a pass are those of its situations, for v1 and for the pass\'s own table', () => {
  PASSES.forEach((pass, k) => {
    const said = record.passes[pass];
    for (const which of ['v1', 'table']) {
      const rows = record.situations.map((one) => one[which][k]);
      assert.ok(Math.abs(Math.sqrt(mean(rows.map(([error]) => error * error))) - said.error[which]) <= 1, `${pass} ${which}: the error`);
      assert.ok(Math.abs(mean(rows.map(([, bias]) => Math.abs(bias))) - said.bias[which]) <= 1, `${pass} ${which}: the bias`);
    }
    assert.ok(Math.abs(said.error.table / said.error.v1 - said.ratio) < 1e-3, pass);
  });
});

test('table v1 pays the caller of a raise too much, the measured tables do not; and in games solved apart from that the big blind calls most hands on v1, not on the fourth table', () => {
  const raised = record.situations.filter(({ cell }) => !cell.startsWith('limped'));
  const caller = (which, k) => raised.map((one) => one.caller[which][k]);
  // (the caller's own; where the caller acts first it is the bias that is told of the situation)
  for (const one of raised) for (const which of ['v1', 'table']) if (!one.group.endsWith('OOP')) assert.deepEqual(one.caller[which], one[which].map(([, bias]) => bias), one.name);
  assert.ok(record.situations.every((one) => Object.hasOwn(one, 'caller') === !one.cell.startsWith('limped')));
  PASSES.forEach((pass, k) => {
    assert.deepEqual([raised.length, caller('v1', k).filter((x) => x > 0).length], [33, 32], pass);
    assert.ok(mean(caller('v1', k)) > 450 && Math.abs(mean(caller('table', k))) < 50, pass);
  });
  const { v1, p4, stacksBb } = record.blinds;
  stacksBb.forEach((bb, i) => {
    for (const { call, raise, fold } of [v1, p4]) assert.ok(Math.abs(call[i] + raise[i] + fold[i] - 100) < 0.21, `${bb}`);
    assert.ok(v1.call[i] > 80 && p4.call[i] < 50, `${bb}`);
  });
});

test('two of the three conditions held for the last table, and the ranges did not stand still', () => {
  const { ratio, bias } = record.passes.p4;
  assert.equal(within({ ratio, bias: bias.table }), true);
  const steps = [...PASSES, 'check'];
  for (let k = 1; k < steps.length; k += 1) {
    const { most, over, mean: average } = record.moved[`${steps[k - 1]}-${steps[k]}`];
    const by = record.situations.flatMap(({ widths }) => widths.map((row) => Math.abs(row[k] - row[k - 1]) / 100));
    assert.ok(Math.abs(Math.max(...by) - most) <= 0.02 && Math.abs(mean(by) - average) <= 0.02, `${steps[k]}: ${Math.max(...by)}, ${mean(by)}`);
    assert.equal(by.filter((points) => points > record.limits.moved).length, over, steps[k]);
  }
  assert.ok(record.moved['p4-check'].most > record.limits.moved);
});

test('looked at again, the ranges did not move little with the table, and a table was not within both limits on the ranges it leads to', () => {
  const { quarters, next } = record.again;
  assert.deepEqual([quarters.most.length, quarters.over.length], [4, 4]);
  quarters.most.forEach((most, k) => assert.equal(most > record.limits.moved, quarters.over[k] > 0, `step ${k + 1}`));
  assert.ok(Math.max(...quarters.most) > record.limits.moved);
  for (const [from, to] of [['p2', 'p3'], ['p3', 'p4']]) {
    const { error, bias, ratio } = next[`${from}-${to}`];
    assert.deepEqual([error.v1, bias.v1], [record.passes[to].error.v1, record.passes[to].bias.v1], `${to}: v1 on the same data`);
    assert.ok(Math.abs(error.table / error.v1 - ratio) < 1e-3, `${from}-${to}`);
    assert.ok(error.table > record.passes[to].error.table, 'worse than the table fitted to that data');
  }
  assert.deepEqual(['p2-p3', 'p3-p4'].map((step) => within({ ratio: next[step].ratio, bias: next[step].bias.table })), [true, false]);
});
