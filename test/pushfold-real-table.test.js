// #413 PR-B1/B2a: the three-seat solver on the real, SHA-pinned three-way table.
// The 19.7 MB table is not committed (build it with tools/build-allin-tables.js and point PF_ALLIN3_FILE at it),
// so CI skips this file. The acceptance run of the PR is this test's two solves, recorded in its description.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openAllin3 } from '../training/pushfold/allin-tables.js';
import { createSolver } from '../training/pushfold/pf-solver.js';
import { tripleSource } from '../training/pushfold/pf-source.js';

const FILE = process.env.PF_ALLIN3_FILE;
const pinned = fs.readFileSync(new URL('../training/data/allin3-v1.sha256', import.meta.url), 'utf8').split(/\s+/)[0];
const skip = FILE ? false : 'set PF_ALLIN3_FILE to the built three-way table to run this check';

for (const [name, spec] of [
  ['10 BB each, blinds 50/100, no ante', { players: 3, sb: 50, bb: 100, ante: 0, stacks: [1000, 1000, 1000] }],
  ['unequal stacks with a 100 chip big blind ante', { players: 3, sb: 50, bb: 100, ante: 100, stacks: [1500, 800, 1200] }],
  // PR-B2a: the ICM utility and a short, forced big blind
  ['three equal 15 BB stacks under ICM prizes 50/30/20', {
    players: 3, sb: 50, bb: 100, ante: 0, stacks: [1500, 1500, 1500], utility: { kind: 'icm', prizes: [50, 30, 20] },
  }],
  ['a 60 chip short small blind, a 100 chip ante and chip utility', { players: 3, sb: 50, bb: 100, ante: 100, stacks: [2000, 60, 1200] }],
]) {
  test(`real three-way table: ${name} reaches 0.009 BB a hand for all three seats`, { skip, timeout: 1_200_000 }, () => {
    const source = tripleSource(openAllin3(fs.readFileSync(FILE), pinned));
    const solver = createSolver({ ...spec, maxIterations: 3000 }, source);
    solver.step(3000);
    const result = solver.result();
    assert.equal(result.cardModel, 'table-triple');
    assert.equal(result.converged, true, `gains ${result.gains}`);
    assert.equal(result.gains.length, 3);
    for (const g of result.gains) assert.ok(Number.isFinite(g) && g <= 0.009, `gain ${g}`);
    assert.ok(result.tableStdErrBound <= 0.005);
  });
}
