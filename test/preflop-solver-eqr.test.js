// B7: the EQR table v1 (DESIGN §4.5), the SPR of a flop end state, and what goes into the spec's normal form and
// hash (§4.1, §4.8): table injection, the product id's hash, the caps table hash, re-normalization.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

import {
  EQR_DEFINITION_V1, PRODUCT_EQR, RELS, SPR_MID, buildEqrTable, continuousR, realization, sprBand, threeShare, twoShare,
} from '../training/preflop-solver/eqr.js';
import { checkTables, resolveSpec } from '../training/preflop-solver/spec.js';
import { buildTree } from '../training/preflop-solver/tree.js';
import { endState } from '../training/preflop-solver/endstate.js';
import { specHash } from '../training/preflop-solver/identity.js';
import { HAND_CLASS_INDEX } from '../shared/poker-eval.js';
import { createPreflopSolver } from '../training/preflop-solver/solver.js';
import { jointModel } from '../training/preflop-solver/model.js';
import { pairSource } from '../training/pushfold/pf-source.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';

const pairBytes = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
const realPair = pairSource(openAllin2(pairBytes, createHash('sha256').update(pairBytes).digest('hex')));
const base = (extra = {}) => ({ schema: 1, seats: 6, stacks: new Array(6).fill(10000), ante: 100, ...extra });
const MODEL = Object.freeze({ kind: 'tables', pair: 'p', triple: 't', classes: 169, builder: 1 });
const hashOf = ({ spec, tables }) => specHash(spec, tables, MODEL, { exact: false, rank: 16 });
const IP = RELS.indexOf(1);
const OOP = RELS.indexOf(0);

test('table v1: its hash is pinned; the first band of an in-position pair is 1 + 0.10 x 0.3/1.3', () => {
  const v1 = PRODUCT_EQR.v1();
  assert.equal(v1.hash, '1dcb7429dbbe93c971390b6950b6b6ac947e0adccc86884de125a79b02a9ce68');
  assert.equal(v1.status, 'uncalibrated');
  const aa = HAND_CLASS_INDEX.AA;
  assert.ok(Math.abs(realization(v1, 2, 1, 0, IP, aa) - (1 + 0.1 * 0.3 / 1.3)) < 1e-15);
  assert.ok(Math.abs(realization(v1, 2, 1, 0, OOP, aa) - (1 - 0.1 * 0.3 / 1.3)) < 1e-15);
  // every band's value is read at its sprMid
  for (let band = 0; band < SPR_MID.length; band += 1) {
    const g = SPR_MID[band] / (SPR_MID[band] + 1);
    const ako = HAND_CLASS_INDEX.AKo;
    assert.ok(Math.abs(realization(v1, 3, 2, band, RELS.indexOf(0.5), ako) - (1 + g * (0 - 0.05 + 0.03))) < 1e-15, `band ${band}`);
  }
  assert.ok(Math.abs(v1.minThreeShare - (1 - (1 + (17 / 18) * 0.18)) / 3) < 1e-12);
  assert.ok(v1.minThreeShare < -0.056 && v1.minThreeShare > -0.057);
});

test('the continuous rule tends to 1 as the SPR tends to 0; the band lookup never does', () => {
  for (const spr of [1e-3, 1e-6, 1e-9]) assert.ok(Math.abs(continuousR(spr, 1, 0.1, 0.08) - 1) < 2 * spr);
  const v1 = PRODUCT_EQR.v1();
  assert.ok(realization(v1, 2, 0, 0, IP, HAND_CLASS_INDEX.AA) > 1.02);
});

test('SPR bands: boundary values go to the upper band; integer comparisons', () => {
  const pot = 1000;
  const cases = [[499, 0], [500, 1], [999, 1], [1000, 2], [1999, 2], [2000, 3], [3999, 3], [4000, 4], [6999, 4], [7000, 5], [11999, 5], [12000, 6], [100000, 6], [0, 0]];
  for (const [behind, band] of cases) assert.equal(sprBand(behind, pot), band, `behind ${behind}`);
});

test('the SPR pot holds the ante and the chips of folded seats', () => {
  const end = (seats, stacks, ante, history) => {
    const { spec, tables } = resolveSpec({ schema: 1, seats, stacks, ante });
    const tree = buildTree(spec, tables);
    const t = tree.terminals.find((x) => x.history === history);
    assert.ok(t, history);
    return endState(tree, t).flop;
  };
  const withAnte = end(2, [2000, 2000], 100, '0l 1k'); // pot 300, behind 1800: SPR 6
  assert.deepEqual([withAnte.pot, withAnte.behind, withAnte.band], [300, 1800, 4]);
  const noAnte = end(2, [2000, 2000], 0, '0l 1k'); // pot 200, behind 1900: SPR 9.5
  assert.deepEqual([noAnte.pot, noAnte.behind, noAnte.band], [200, 1900, 5]);
  const folded = end(3, [10000, 10000, 10000], 100, '0r230 1f 2c'); // layers 250 and 360 are one pot of 610
  assert.equal(folded.pot, 610);
  assert.deepEqual(folded.rels, [IP, OOP]);
});

test('two-seat shares are complementary; three-seat shares add up to one', () => {
  for (const [e, ra, rb] of [[0.3, 1.1, 0.9], [0.77, 0.95, 1.05], [0, 1.2, 0.8], [1, 0.9, 1.1]]) {
    assert.ok(Math.abs(twoShare(e, ra, rb) + twoShare(1 - e, rb, ra) - 1) < 1e-15);
  }
  const e = [0.5, 0.3, 0.2];
  const r = [1.1, 0.95, 1.02];
  const sum = e[0] * r[0] + e[1] * r[1] + e[2] * r[2];
  const shares = e.map((x, i) => threeShare(x, r[i], sum));
  assert.ok(Math.abs(shares[0] + shares[1] + shares[2] - 1) < 1e-15);
});

test('an injected table: a new id, bound by content; the same id with another coefficient is another spec', () => {
  const pos015 = buildEqrTable({ ...EQR_DEFINITION_V1, id: 'v1-pos015', position: 0.15 });
  const pos010 = buildEqrTable({ ...EQR_DEFINITION_V1, id: 'v1-pos015', position: 0.10 });
  assert.notEqual(pos015.hash, pos010.hash);
  const a = resolveSpec(base({ eqr: 'v1-pos015' }), { eqrTable: pos015 });
  const b = resolveSpec(base({ eqr: 'v1-pos015' }), { eqrTable: pos010 });
  assert.notEqual(hashOf(a), hashOf(b));
  const aa = HAND_CLASS_INDEX.AA;
  assert.notEqual(realization(a.tables.eqr, 2, 1, 6, IP, aa), realization(b.tables.eqr, 2, 1, 6, IP, aa));
  assert.throws(() => resolveSpec(base({ eqr: 'v1' }), { eqrTable: buildEqrTable({ ...EQR_DEFINITION_V1, position: 0.15 }) }), { code: 'PREFLOP_SPEC_INVALID' });
  assert.throws(() => resolveSpec(base({ eqr: { id: 'v1', hash: pos015.hash } })), { code: 'PREFLOP_SPEC_INVALID' });
  assert.throws(() => resolveSpec(base({ eqr: { id: 'v1-pos015', hash: pos015.hash } })), { code: 'PREFLOP_SPEC_INVALID' }); // no table given
  assert.throws(() => checkTables(a.spec, b.tables), { code: 'PREFLOP_SPEC_INVALID' });
  // the shares the solve reads at the same flop end move with the coefficient: in position, then out of position
  const e = 0.55;
  const shareOf = (table) => twoShare(e, realization(table, 2, 1, 4, IP, aa), realization(table, 2, 1, 4, OOP, aa));
  assert.ok(Math.abs(shareOf(a.tables.eqr) - shareOf(b.tables.eqr)) > 1e-4);
  // and so does the solve: two seats on the real pair table, the same spec but for the table's coefficient
  const solveWith = (table) => {
    const two = resolveSpec({
      schema: 1, seats: 2, stacks: [2000, 2000], ante: 0, eqr: 'v1-pos015', maxIterations: 3, gainTarget: 1e-12,
    }, { eqrTable: table });
    const solver = createPreflopSolver(two.spec, two.tables, jointModel(2, { pair: realPair }), { exact: true });
    solver.step(3);
    return solver.result();
  };
  const ra = solveWith(pos015);
  const rb = solveWith(pos010);
  assert.ok(Math.abs(ra.ev[0] - rb.ev[0]) > 1e-6, `the small blind's EV: ${ra.ev[0]} and ${rb.ev[0]}`);
});

test('tables whose size band or all-in share are not the ones this spec selects are refused, with the same spec hash', () => {
  const deep = resolveSpec(base());
  const shallow = resolveSpec(base({ stacks: new Array(6).fill(1500) }));
  assert.notDeepEqual(deep.tables.sizes, shallow.tables.sizes);
  checkTables(deep.spec, deep.tables);
  const cases = [
    ['the band of other stacks', { ...deep.tables, sizes: shallow.tables.sizes }],
    ['an open size changed', { ...deep.tables, sizes: { ...deep.tables.sizes, open: 300 } }],
    ['another all-in share', { ...deep.tables, allInShare: 0.9 }],
  ];
  for (const [name, tables] of cases) {
    assert.throws(() => checkTables(deep.spec, tables), { code: 'PREFLOP_SPEC_INVALID' }, name);
    assert.throws(() => buildTree(deep.spec, tables), { code: 'PREFLOP_SPEC_INVALID' }, `${name}: the tree is not built from them`);
  }
});

test('the caps table hash is in the spec even when the values it gives are the same', () => {
  const unusedRow = { id: 'caps-test', rows: [{ seats: [2, 6], caps: [3, 3, 3, 3] }, { seats: [7, 9], caps: [3, 3, 3, 2] }] };
  const unusedRow2 = { id: 'caps-test', rows: [{ seats: [2, 6], caps: [3, 3, 3, 3] }, { seats: [7, 9], caps: [3, 2, 2, 2] }] };
  const a = resolveSpec(base({ tree: { caps: 'caps-test' } }), { capsTable: unusedRow });
  const b = resolveSpec(base({ tree: { caps: 'caps-test' } }), { capsTable: unusedRow2 });
  assert.deepEqual(a.tables.caps, b.tables.caps);
  assert.notEqual(hashOf(a), hashOf(b));
  assert.throws(() => resolveSpec(base({ tree: { caps: 'v1' } }), { capsTable: { ...unusedRow, id: 'v1' } }), { code: 'PREFLOP_SPEC_INVALID' });
});

test('the normal form: resolving it again gives it back; keys in another order give the same hash', () => {
  const first = resolveSpec(base({ eqr: 'v1', tree: { caps: 'v1', shape: 'full', sizes: 'v1' } }));
  const again = resolveSpec(JSON.parse(JSON.stringify(first.spec)));
  assert.deepEqual(again.spec, first.spec);
  assert.equal(hashOf(again), hashOf(first));
  const reordered = resolveSpec({ gainTarget: 0.009, ante: 100, stacks: new Array(6).fill(10000), seats: 6, schema: 1, maxIterations: 3000 });
  assert.equal(hashOf(reordered), hashOf(first));
  const injected = buildEqrTable({ ...EQR_DEFINITION_V1, id: 'v1-pos015', position: 0.15 });
  const withTable = resolveSpec(base({ eqr: 'v1-pos015' }), { eqrTable: injected });
  assert.deepEqual(resolveSpec(JSON.parse(JSON.stringify(withTable.spec)), { eqrTable: injected }).spec, withTable.spec);
  const explicit = resolveSpec(base({ tree: { caps: [3, 3, 2, 2] } }));
  assert.deepEqual(resolveSpec(JSON.parse(JSON.stringify(explicit.spec))).spec, explicit.spec);
});

test('the spec refuses what is outside the supported range', () => {
  const bad = [
    { ...base(), extra: 1 },
    base({ seats: 10, stacks: new Array(10).fill(10000) }),
    base({ stacks: [10000, 10000, 10000, 10000, 10000, 1400] }), // (B2a: a stack per seat, each 15-100 BB)
    base({ stacks: [10000, 10000, 10000, 10000, 10000, 10001] }),
    base({ stacks: new Array(6).fill(1400) }),
    base({ ante: 5 }),
    base({ utility: { kind: 'icm', prizes: [1] } }),
    base({ tree: { shape: 'pushfold' } }), // the caps table with pushfold
    base({ tree: { shape: 'pushfold', caps: [3, 3, 2, 2] } }),
    base({ tree: { shape: 'pushfold', caps: [3, 3, 3, 3] }, eqr: 'v1' }),
    base({ tree: { caps: [3, 2, 3, 2] } }),
    base({ maxIterations: 3001 }),
    base({ gainTarget: 0.011 }),
    base({ eqr: 'v2' }),
  ];
  for (const input of bad) assert.throws(() => resolveSpec(input), { code: 'PREFLOP_SPEC_INVALID' }, JSON.stringify(input));
  // (#498 PR-B2a, DESIGN §12.2) stacks that differ seat by seat are in range: taken, under their own hash
  const perSeat = resolveSpec(base({ stacks: [10000, 10000, 10000, 10000, 10000, 9000] }));
  assert.deepEqual(perSeat.spec.stacks, [10000, 10000, 10000, 10000, 10000, 9000]);
  assert.notEqual(hashOf(perSeat), hashOf(resolveSpec(base())));
});
