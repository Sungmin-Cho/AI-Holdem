// The record of the EQR table that was measured and not adopted (#498 PR-C2, tools/eqr-v2/result.json): what it says of the passes follows from what it says
// of their situations, it is of the plan and the form kept beside it, and by the tool's own limits it is no candidate.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { loadPlan, situationName } from '../tools/calibrate-eqr.js';
import { mayBeValidated } from '../training/preflop-solver/eqr-verdict.js';
import { PRODUCT_EQR } from '../training/preflop-solver/eqr.js';

const read = (name) => fs.readFileSync(new URL(`../tools/eqr-v2/${name}`, import.meta.url), 'utf8');
const record = JSON.parse(read('result.json'));
const PASSES = ['p2', 'p3', 'p4'];
const mean = (list) => list.reduce((sum, x) => sum + x, 0) / list.length;

test('the record is of the plan and the form that are kept, of every situation of the calibration, and its table is no product table', () => {
  assert.deepEqual([record.adopted, record.plan, record.form], [false, loadPlan().sha, createHash('sha256').update(read('form.json')).digest('hex')]);
  assert.deepEqual(record.situations.map(({ name, cell, group }) => [name, cell, group]), loadPlan().calibration.map((one) => [situationName(one), one.cell, one.group]));
  assert.equal(Object.hasOwn(PRODUCT_EQR, record.table), false);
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

test('two of the three conditions held for the last table, and the ranges did not stand still', () => {
  const { ratio, bias } = record.passes.p4;
  assert.deepEqual([mayBeValidated({ ratio, bias: bias.table / 1e4 }), mayBeValidated({ ratio: record.limits.ratio + 1e-9, bias: 0 }), mayBeValidated({ ratio: 0, bias: record.limits.bias / 1e4 + 1e-9 })], [true, false, false]);
  const steps = [...PASSES, 'check'];
  for (let k = 1; k < steps.length; k += 1) {
    const { most, over, mean: average } = record.moved[`${steps[k - 1]}-${steps[k]}`];
    const by = record.situations.flatMap(({ widths }) => widths.map((row) => Math.abs(row[k] - row[k - 1]) / 100));
    assert.ok(Math.abs(Math.max(...by) - most) <= 0.02 && Math.abs(mean(by) - average) <= 0.02, `${steps[k]}: ${Math.max(...by)}, ${mean(by)}`);
    assert.equal(by.filter((points) => points > record.limits.moved).length, over, steps[k]);
  }
  assert.ok(record.moved['p4-check'].most > record.limits.moved);
});
