// #498 PR-B1 (DESIGN §11.1, §11.4): what the lab's preflop tab may ask for, read before anything else is looked at, and
// the spec hash the lab names a solve by before it reads a table. B1 solves chip EV with every seat on the same stack: a
// table of other stacks, or prizes that are not winner-take-all, is a request B1 does not take yet (PREFLOP_UNSUPPORTED,
// with the reason), not an invalid one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

import { labSpecOf, preflopLabRequest } from '../training/preflop-solver/request.js';
import { resolveSpec } from '../training/preflop-solver/spec.js';
import { createPreflopSolver } from '../training/preflop-solver/solver.js';
import { jointModel } from '../training/preflop-solver/model.js';
import { pairSource } from '../training/pushfold/pf-source.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';

const codeOf = (fn) => { try { fn(); return null; } catch (error) { return error.code ?? String(error); } };
const reasonOf = (fn) => { try { fn(); return null; } catch (error) { return [error.code, error.reason ?? null]; } };
const ask = (over = {}) => ({ seats: 2, stacksBb: [100, 100], anteBbPercent: 0, payouts: null, ...over });
const pin = (name) => fs.readFileSync(new URL(`../training/data/${name}`, import.meta.url), 'utf8').split(/\s+/)[0];
const PINS = { pair: pin('allin2-v1.sha256'), triple: pin('allin3-v1.sha256') };

test('a request in range is read into chips: stacks of 15 to 100 big blinds with at most two decimals, an ante of 0 or 10 to 100 percent', () => {
  assert.deepEqual(preflopLabRequest(ask()), { seats: 2, stacks: [10000, 10000], ante: 0, stacksBb: [100, 100], anteBbPercent: 0 });
  assert.deepEqual(preflopLabRequest(ask({ seats: 3, stacksBb: [15, 15, 15], anteBbPercent: 100 })),
    { seats: 3, stacks: [1500, 1500, 1500], ante: 100, stacksBb: [15, 15, 15], anteBbPercent: 100 });
  assert.deepEqual(preflopLabRequest(ask({ seats: 9, stacksBb: Array(9).fill(16.01), anteBbPercent: 10 })).stacks, Array(9).fill(1601));
  assert.equal(preflopLabRequest(ask({ stacksBb: [37.5, 37.5] })).stacks[0], 3750);
  // the edges of the range, each side
  for (const [over, code] of [
    [{ stacksBb: [14.99, 14.99] }, 'PREFLOP_SPEC_INVALID'], [{ stacksBb: [100.01, 100.01] }, 'PREFLOP_SPEC_INVALID'],
    [{ stacksBb: [20.005, 20.005] }, 'PREFLOP_SPEC_INVALID'], [{ stacksBb: [Number.NaN, Number.NaN] }, 'PREFLOP_SPEC_INVALID'],
    [{ stacksBb: [100] }, 'PREFLOP_SPEC_INVALID'], [{ seats: 1, stacksBb: [100] }, 'PREFLOP_SPEC_INVALID'], [{ seats: 10, stacksBb: Array(10).fill(100) }, 'PREFLOP_SPEC_INVALID'],
    [{ anteBbPercent: 9 }, 'PREFLOP_SPEC_INVALID'], [{ anteBbPercent: 101 }, 'PREFLOP_SPEC_INVALID'], [{ anteBbPercent: 12.5 }, 'PREFLOP_SPEC_INVALID'],
    [{ anteBbPercent: '10' }, 'PREFLOP_SPEC_INVALID'], [{ extra: 1 }, 'PREFLOP_SPEC_INVALID'],
    [{ payouts: 'no-such-preset' }, 'PAYOUTS_INVALID'], [{ payouts: [6000, 5000] }, 'PAYOUTS_INVALID'],
  ]) assert.equal(codeOf(() => preflopLabRequest(ask(over))), code, JSON.stringify(over));
  for (const over of [{ stacksBb: [15, 15] }, { stacksBb: [100, 100] }, { anteBbPercent: 10 }, { anteBbPercent: 100 }]) {
    assert.equal(codeOf(() => preflopLabRequest(ask(over))), null, JSON.stringify(over));
  }
});

test('stacks that differ, or prizes that are not winner-take-all, are not taken yet: PREFLOP_UNSUPPORTED with the reason', () => {
  assert.deepEqual(reasonOf(() => preflopLabRequest(ask({ stacksBb: [100, 99.99] }))), ['PREFLOP_UNSUPPORTED', 'stacks']);
  assert.deepEqual(reasonOf(() => preflopLabRequest(ask({ seats: 3, stacksBb: [40, 40, 40], payouts: 'sng-50-30-20' }))), ['PREFLOP_UNSUPPORTED', 'payouts']);
  assert.deepEqual(reasonOf(() => preflopLabRequest(ask({ payouts: [7000, 3000] }))), ['PREFLOP_UNSUPPORTED', 'payouts']);
  // both: the stacks are told first
  assert.deepEqual(reasonOf(() => preflopLabRequest(ask({ seats: 3, stacksBb: [40, 40, 30], payouts: 'sng-50-30-20' }))), ['PREFLOP_UNSUPPORTED', 'stacks']);
  // an invalid request is invalid before it is unsupported
  assert.equal(codeOf(() => preflopLabRequest(ask({ stacksBb: [100, 101] }))), 'PREFLOP_SPEC_INVALID');
  assert.equal(codeOf(() => preflopLabRequest(ask({ stacksBb: [100, 90], payouts: [6000, 5000] }))), 'PAYOUTS_INVALID');
  // winner-take-all is chip EV (P2's usesIcm rule): taken, and the same request as no prizes at all
  for (const payouts of ['winner-take-all', [10000], { presetId: 'winner-take-all', shares: [10000] }]) {
    assert.deepEqual(preflopLabRequest(ask({ payouts })), preflopLabRequest(ask()), JSON.stringify(payouts));
  }
});

test('the lab spec: the request with the defaults, its hash made without the tables; the gain target is the service\'s and in the hash', () => {
  const { spec, hash } = labSpecOf(preflopLabRequest(ask()), { pins: PINS });
  const plain = resolveSpec({ schema: 1, seats: 2, stacks: [10000, 10000], ante: 0 }).spec;
  assert.deepEqual(spec, plain);
  assert.equal(spec.gainTarget, 0.009);
  assert.match(hash, /^[0-9a-f]{64}$/);
  // the same request is the same hash; winner-take-all is no prizes
  assert.equal(labSpecOf(preflopLabRequest(ask({ payouts: 'winner-take-all' })), { pins: PINS }).hash, hash);
  // the target, the stacks, the ante, the seats and each pin it reads are in it
  const others = [
    labSpecOf(preflopLabRequest(ask()), { pins: PINS, gainTarget: 0.01 }),
    labSpecOf(preflopLabRequest(ask({ stacksBb: [99.99, 99.99] })), { pins: PINS }),
    labSpecOf(preflopLabRequest(ask({ anteBbPercent: 10 })), { pins: PINS }),
    labSpecOf(preflopLabRequest(ask({ seats: 3, stacksBb: [100, 100, 100] })), { pins: PINS }),
    labSpecOf(preflopLabRequest(ask()), { pins: { ...PINS, pair: 'f'.repeat(64) } }),
  ].map((one) => one.hash);
  assert.equal(new Set([hash, ...others]).size, others.length + 1);
  assert.equal(labSpecOf(preflopLabRequest(ask()), { pins: PINS, gainTarget: 0.01 }).spec.gainTarget, 0.01);
  // a two-seat solve reads the pair table only: another triple pin is the same hash; three seats read both
  assert.equal(labSpecOf(preflopLabRequest(ask()), { pins: { ...PINS, triple: 'f'.repeat(64) } }).hash, hash);
  const three = preflopLabRequest(ask({ seats: 3, stacksBb: [100, 100, 100] }));
  assert.notEqual(labSpecOf(three, { pins: { ...PINS, triple: 'f'.repeat(64) } }).hash, labSpecOf(three, { pins: PINS }).hash);
  // a target outside the solver's range is refused
  assert.equal(codeOf(() => labSpecOf(preflopLabRequest(ask()), { pins: PINS, gainTarget: 0.02 })), 'PREFLOP_SPEC_INVALID');
});

test('the hash the lab names a two-seat solve by is the one the solve of the real pair table makes', () => {
  const bytes = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), PINS.pair);
  const { spec, tables, hash } = labSpecOf(preflopLabRequest(ask({ stacksBb: [15, 15], anteBbPercent: 100 })), { pins: PINS });
  const model = jointModel(2, { pair: pairSource(openAllin2(bytes, PINS.pair)) }, { pair: PINS.pair });
  const solver = createPreflopSolver(spec, tables, model);
  assert.equal(solver.hash, hash);
});
