// The thresholds of the resolution rules and the tie order of the sampler, pinned one by one (#472 PR-A).
import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateFieldIcm, estimateFieldModels } from '../training/icm/field-icm.js';
import { sampleField } from '../training/icm/field-mc.js';
import { resolutionRules, FIELD_LIMITS, FieldIcmError } from '../training/icm/field-icm.js';
import { checkWork, readRequest } from '../training/icm/field-model.js';
import { createRng } from '../training/icm/prng.js';
import { riskPremium } from '../training/pushfold/icm-value.js';
import { oracleEquities } from '../training/icm/exact-oracle.js';
import { judgeRegular, buildModelTable, buildErrorTable } from '../training/icm/error-table.js';

const DRAWS = [1004282400, 2200021487, 1928073449, 741806228, 2429532727, 2033801169, 2204226377, 1532573114, 964317380, 2427073810, 1397778264, 1437896328];
const near = (a, b, tolerance, what) => assert.ok(Math.abs(a - b) <= tolerance, `${what}: ${a} vs ${b}`);
const constant = (exp, unit) => ({ exp: () => exp, unit: () => unit });

test('table seats that ring at the same instant finish in seat order, and a table seat precedes a field ring at the same instant', () => {
  const two = sampleField({
    configurations: [[3, 3]], groups: [{ count: 1, stack: 1 }], prizes: [10, 4, 1], samples: 1, seed: 1, rng: constant(1, 0.5),
  });
  assert.deepEqual(two.base.map((b) => b.mean), [10, 4]);
  const tie = sampleField({
    configurations: [[1]], groups: [{ count: 1, stack: 1 }], prizes: [10, 4], samples: 1, seed: 1, rng: constant(1, 0.5),
  });
  assert.equal(tie.base[0].mean, 10);
  assert.equal(tie.fieldMean, 4);
});

test('the field group is picked by target < weight: a target equal to a weight belongs to the next group', () => {
  const got = sampleField({
    configurations: [[1]], groups: [{ count: 1, stack: 3 }, { count: 1, stack: 1 }], prizes: [10, 4, 1], samples: 1, seed: 1, rng: constant(1, 0.75),
  });
  assert.equal(got.base[0].mean, 1); // two field rings (at 1/4 and 1/4 + 1/3) come before the table seat at 1
});

test('a busted table seat takes the place under every live seat and every field player', () => {
  const got = sampleField({
    configurations: [[3, 3], [0, 6]],
    groups: [{ count: 1, stack: 1 }],
    prizes: [10, 4, 1],
    samples: 1,
    seed: 1,
    rng: constant(1, 0.5),
    series: [{ seat: 0, plus: 0, minus: 1 }],
  });
  assert.equal(got.series[0].mean, 10 - 1);
});

test('the reported means are compensated sums: three equal samples of 4000000000000001 average to exactly that', () => {
  const got = sampleField({
    configurations: [[1000]], groups: [{ count: 1, stack: 1 }], prizes: [4000000000000003, 4000000000000001], samples: 3, seed: 1, rng: constant(1, 0.5),
  });
  assert.equal(got.base[0].mean, 4000000000000003);
  assert.equal(got.fieldMean, 4000000000000001);
});

test('thin: the thinner side counts from 30 hits on, and the rule of three adds 3 to the count', () => {
  const { isThin } = resolutionRules;
  const shifted = [100, 0];
  assert.equal(isThin([30, 970, 0], shifted, 1000, 0.1), false); // 30 hits: the boundary is seen
  assert.equal(isThin([29, 971, 0], shifted, 1000, 0.1), true); // 29 hits: 100 * 32 / 1000 = 3.2 > 0.3
  assert.equal(isThin([29, 971, 0], shifted, 1000, 1.05), true); // 3.2 > 3.15
  assert.equal(isThin([29, 971, 0], shifted, 1000, 1.0667), false); // 3.2 <= 3.2001
  assert.equal(isThin([971, 29, 0], shifted, 1000, 1.05), true); // the lower side is the thin one: the same bound
  assert.equal(isThin([500, 500, 0], shifted, 1000, 0.01), false);
  assert.equal(isThin([0, 0, 1000], [100, 10], 1000, 0.01), true); // 0.33 > 0.03: nobody finished in a paid place at all
});

test('paired crossings: the boundaries not trusted add up with the rule of three, under 3 se and under 5% of the difference', () => {
  const { pairResolved } = resolutionRules;
  const shifted = [100, 0];
  const at = (q1, q2) => Int32Array.from([0, q1, q2]);
  assert.equal(pairResolved(at(44, 0), shifted, 1000, 0.1, 1), true);
  assert.equal(pairResolved(at(29, 0), shifted, 1000, 0.1, 1000), false); // 3.2 > 0.3
  assert.equal(pairResolved(at(29, 0), shifted, 1000, 1.05, 1000), false); // 3.2 > 3.15
  assert.equal(pairResolved(at(29, 0), shifted, 1000, 1.0667, 1000), true); // 3.2 <= 3.2001 and 3.2 <= 50
  assert.equal(pairResolved(at(29, 0), shifted, 1000, 1.0667, 63), false); // 3.2 > 5% of 63 = 3.15
  assert.equal(pairResolved(at(29, 0), shifted, 1000, 1.0667, 64.1), true); // 3.2 <= 3.205
  assert.equal(pairResolved(at(29, 0), shifted, 1000, 1.0667, -64.1), true); // the size of the difference counts
});

test('a boundary is trusted only when count - 2 sqrt(count), a lower bound for the expected count, is 30 or more: 43 is not, 44 is (#517)', () => {
  const { pairResolved, bubbleOf } = resolutionRules;
  const shifted = [100, 0];
  const at = (q1, q2) => Int32Array.from([0, q1, q2]);
  for (const count of [30, 35, 43]) assert.equal(pairResolved(at(count, 0), shifted, 1000, 0.1, 1000), false, `count ${count}`);
  assert.equal(pairResolved(at(44, 0), shifted, 1000, 0.1, 1000), true);
  // what an untrusted boundary may carry is still sized (count + 3) / n: 100 * 38 / 1000 = 3.8 against 3 se and 5%
  assert.equal(pairResolved(at(35, 0), shifted, 1000, 1.27, 77), true);
  assert.equal(pairResolved(at(35, 0), shifted, 1000, 1.26, 77), false);
  // two paid places (one paid place would be a chip share that needs no sample): the unresolved sample publishes nothing
  const paid = [100, 50];
  const noise = { n: 500, varL: 1, varW: 1, cov: 0, resolved: pairResolved(at(35, 0), paid, 1000, 0.1, 1000) };
  assert.equal(bubbleOf(1, paid, 1, 1, noise, null).status, 'noisy');
});

test('the reported tail geometry publishes no bubble factor at the three seeds that did (#517)', () => {
  const request = {
    players: 10, totalChips: 409, table: { stacks: [200, 200], hero: 0 }, field: { model: 'groups', groups: [{ count: 7, stack: 1 }, { count: 1, stack: 2 }] }, prizes: [1000000000001, 1000000000000], samples: 1000,
  };
  for (const seed of [186, 1186, 1833]) {
    const row = estimateFieldIcm({ ...request, seed }).bubble[0];
    assert.equal(row.status, 'noisy', `seed ${seed}`);
    assert.equal(row.bf, null, `seed ${seed}`);
    assert.equal(row.riskPremium, null, `seed ${seed}`);
  }
});

test('the bubble factor needs resolved pilot findings and a defined estimating ratio; for an exact result a gap over the rounding', () => {
  const { bubbleOf } = resolutionRules;
  const shifted = [10, 5, 0];
  const noise = (extra) => ({
    n: 100, varL: 1, varW: 1, cov: 0, resolved: true, ...extra,
  });
  const status = (dLose, dWin, extra) => bubbleOf(1, shifted, dLose, dWin, noise(extra), null).status;
  assert.equal(status(1, 1), 'ok');
  // the size of the estimating half's differences does not decide publication (the pilot did): only a defined ratio
  assert.equal(status(1, 0.3), 'ok');
  assert.equal(status(0.3, 1), 'ok');
  assert.equal(status(1, 0.1), 'ok'); // nor does a difference of only one of its own standard errors
  assert.equal(status(1, 1e-9), 'ok'); // only the sign of each difference is asked of the estimating half
  assert.equal(status(1e-9, 1), 'ok');
  assert.equal(status(1, 0), 'noisy');
  assert.equal(status(0, 1), 'noisy');
  assert.equal(status(1, -1), 'noisy');
  assert.equal(status(1, 1, { varW: NaN }), 'noisy');
  assert.equal(status(1, 1, { resolved: false }), 'noisy');
  // an estimate with no observed variance is still a sample's: the row says so, and does not become an exact one (#536)
  const flatSample = bubbleOf(1, shifted, 1, 1, noise({ varL: 0, varW: 0 }), null);
  assert.deepEqual([flatSample.se, flatSample.source], [0, 'sampled']);
  const exact = (dLose, dWin) => bubbleOf(1, shifted, dLose, dWin, null, { units: 10, pool: 1e6 }).status;
  assert.equal(exact(1, 1), 'ok');
  assert.equal(exact(1, 1e-9), 'numerical-limit');
  assert.equal(exact(1e-9, 1), 'numerical-limit');
});

test('below(k) drops the words at or above the largest multiple of k, so its first draws are pinned', () => {
  const rng = createRng(7);
  const draws = Array.from({ length: 12 }, () => rng.below(3000000000));
  assert.ok(draws.every((x) => x >= 0 && x < 3000000000));
  assert.deepEqual(draws, DRAWS);
});

test('the oracle on stacks whose total is past 2^53 agrees bitwise with the same stacks scaled by a power of two', () => {
  const stacks = [9007199254740991, 9007199254740989, 7, 5];
  const scaled = stacks.map((x) => x / 1048576);
  const prizes = [9, 5, 3, 1];
  assert.deepEqual(oracleEquities(stacks, prizes), oracleEquities(scaled, prizes));
});

test('the groups must hold the field chips and their counts the players behind the table', () => {
  const base = { players: 12, totalChips: 1200, table: { stacks: [100, 100], hero: 0 }, prizes: [10, 5, 1] };
  assert.throws(() => readRequest({ ...base, field: { model: 'groups', groups: [{ count: 10, stack: 99 }] } }, { minPlayers: 2 }), FieldIcmError);
  assert.throws(() => readRequest({ ...base, field: { model: 'groups', groups: [{ count: 5, stack: 200 }] } }, { minPlayers: 2 }), FieldIcmError);
  assert.doesNotThrow(() => readRequest({ ...base, field: { model: 'groups', groups: [{ count: 10, stack: 100 }] } }, { minPlayers: 2 }));
});

test('the exact and the sampled work have limits of their own', () => {
  assert.throws(() => checkWork({ method: 'exact', work: FIELD_LIMITS.maxExactWork + 1 }), FieldIcmError);
  assert.doesNotThrow(() => checkWork({ method: 'exact', work: FIELD_LIMITS.maxExactWork }));
  assert.throws(() => checkWork({ method: 'monte-carlo', work: FIELD_LIMITS.maxSampleWork + 1 }), FieldIcmError);
  assert.doesNotThrow(() => checkWork({ method: 'monte-carlo', work: FIELD_LIMITS.maxSampleWork }));
  assert.ok(FIELD_LIMITS.maxSampleWork !== FIELD_LIMITS.maxExactWork);
});

test('the judgement of the regular rows: bias t over 4, a spread ratio outside [0.85, 1.15] and a 2-sigma rate under 0.9 each fail (the last two from 100 repetitions)', () => {
  const row = (extra) => ({
    cells: [{ name: 'c', seats: [{ seat: 0, stratum: 'regular', biasT: 0, spreadRatio: 1, within2: 0.95, ...extra }] }],
  });
  assert.deepEqual(judgeRegular(row({}), { reps: 200 }), []);
  assert.equal(judgeRegular(row({ biasT: 4.5 }), { reps: 200 }).length, 1);
  assert.equal(judgeRegular(row({ biasT: -4.5 }), { reps: 20 }).length, 1);
  assert.equal(judgeRegular(row({ spreadRatio: 1.3 }), { reps: 200 }).length, 1);
  assert.equal(judgeRegular(row({ spreadRatio: 0.7 }), { reps: 200 }).length, 1);
  assert.equal(judgeRegular(row({ spreadRatio: 1.3 }), { reps: 50 }).length, 0);
  assert.equal(judgeRegular(row({ within2: 0.8 }), { reps: 200 }).length, 1);
  assert.equal(judgeRegular(row({ within2: 0.8 }), { reps: 50 }).length, 0);
});

test('the model table says out of range when a big stack behind the table moves the truth outside the two models', () => {
  const cell = {
    name: 'big stack', stacks: [60, 30, 20], fieldStacks: [400, ...new Array(12).fill(10)], hero: 0, prizes: [500, 300, 200, 120, 80, 50],
  };
  const row = buildModelTable({ cells: [cell], samples: 20000, seed: 1 }).cells[0].seats[0];
  assert.equal(row.inRange, false);
});

test('an accepted rounding of the group chips is taken out: the closed form, the exact kernel and the guaranteed floor agree to the chip', () => {
  const base = {
    players: 10, totalChips: 10000000001, table: { stacks: [1000000000, 1000000000], hero: 0 }, field: { model: 'groups', groups: [{ count: 8, stack: 1000000000 }] },
  };
  const wta = estimateFieldIcm({ ...base, prizes: [1000000000000] });
  const staircase = estimateFieldIcm({ ...base, prizes: [1000000000001, ...new Array(9).fill(1)] });
  assert.equal(wta.method, 'closed-form');
  assert.equal(staircase.method, 'exact');
  near(wta.seats[0].equity.excess, 1000000000000 * 1000000000 / 10000000001, 1e-3, 'wta');
  near(staircase.seats[0].equity.excess, wta.seats[0].equity.excess, 1e-3, 'exact vs closed form');
  assert.equal(staircase.model.groups[0].stack, 8000000001 / 8);
  const split = estimateFieldIcm({ ...base, totalChips: 10000000008, field: { model: 'groups', groups: [{ count: 4, stack: 1000000000 }, { count: 4, stack: 1000000000 }] }, prizes: [1000000000000] });
  near(split.seats[0].equity.excess + split.seats[1].equity.excess + split.fieldEquity.value, 1000000000000, 1e-3, 'the pool');
  const held = split.model.groups.reduce((sum, group) => sum + group.count * group.stack, 0);
  near(held, 10000000008 - 2000000000, 1e-6, 'the chips the groups hold');
  assert.ok(split.model.groups.every((group) => group.stack !== 1000000000));
});

test('a request whose ninth-place crossings are rare publishes no bubble factor on any seed, instead of the ones that missed them by luck (seeds 0-199)', () => {
  const request = {
    players: 10, totalChips: 481, table: { stacks: [100, 100], hero: 0 }, field: { model: 'groups', groups: [{ count: 7, stack: 35 }, { count: 1, stack: 36 }] }, prizes: [14, ...new Array(8).fill(13)], samples: 1000,
  };
  for (let seed = 0; seed < 200; seed += 1) assert.equal(estimateFieldIcm({ ...request, seed }, { forceMonteCarlo: true }).bubble[0].status, 'noisy', `seed ${seed}`);
});

test('a well-resolved request publishes its bubble factor and risk premium on every seed, and their 95% intervals cover the exact values 90%+ of the time', () => {
  const request = {
    players: 12, totalChips: 1200, table: { stacks: [300, 200], hero: 0 }, field: { model: 'groups', groups: [{ count: 10, stack: 70 }] }, prizes: [400, 250, 150, 100, 60, 40], samples: 20000,
  };
  const all = [300, 200, ...new Array(10).fill(70)];
  const hero = (stacks) => oracleEquities(stacks, request.prizes)[0];
  const now = hero(all);
  const exactBf = (now - hero([100, 400, ...all.slice(2)])) / (hero([500, 1e-9, ...all.slice(2)]) - now); // the villain's stack is 200: the wager is 200
  const exactRp = riskPremium(exactBf);
  let covered = 0;
  let coveredRp = 0;
  for (let seed = 0; seed < 100; seed += 1) {
    const row = estimateFieldIcm({ ...request, seed }, { forceMonteCarlo: true }).bubble[0];
    assert.equal(row.status, 'ok', `seed ${seed}`);
    if (Math.abs(row.bf - exactBf) <= 1.96 * row.se) covered += 1;
    if (Math.abs(row.riskPremium - exactRp) <= 1.96 * row.riskPremiumSe) coveredRp += 1;
  }
  assert.ok(covered >= 90 && coveredRp >= 90, `bf ${covered}, rp ${coveredRp}`);
});

test('the other selective-publication requests of the reviews stay unpublished on every seed: the decision is taken on a pilot, not on the samples that estimate', () => {
  const groups = (a, b) => ({ model: 'groups', groups: [{ count: 7, stack: a }, { count: 1, stack: b }] });
  const cases = [
    { totalChips: 481, field: groups(35, 36), prizes: [1014, ...new Array(8).fill(1013)], samples: 2500 },
    { totalChips: 377, field: groups(22, 23), prizes: [18, ...new Array(8).fill(17)], samples: 4000 },
    { totalChips: 585, field: groups(48, 49), prizes: new Array(9).fill(1), samples: 1000 },
  ];
  for (const rest of cases) {
    for (let seed = 0; seed < 60; seed += 1) {
      const got = estimateFieldIcm({ players: 10, table: { stacks: [100, 100], hero: 0 }, ...rest, seed }, { forceMonteCarlo: true });
      assert.equal(got.bubble[0].status, 'noisy', `${rest.totalChips} seed ${seed}`);
    }
  }
});

test('with enough samples the same rare-crossing request is published, unbiased and covered (the pilot half decides, the other half estimates)', () => {
  const request = {
    players: 10, totalChips: 481, table: { stacks: [100, 100], hero: 0 }, field: { model: 'groups', groups: [{ count: 7, stack: 35 }, { count: 1, stack: 36 }] }, prizes: [14, ...new Array(8).fill(13)], samples: 20000,
  };
  const all = [100, 100, ...new Array(7).fill(35), 36];
  const hero = (stacks) => oracleEquities(stacks, request.prizes)[0];
  const now = hero(all);
  const exactBf = (now - hero([1e-9, 200, ...all.slice(2)])) / (hero([200, 1e-9, ...all.slice(2)]) - now);
  let published = 0;
  let covered = 0;
  let total = 0;
  for (let seed = 0; seed < 60; seed += 1) {
    const row = estimateFieldIcm({ ...request, seed }, { forceMonteCarlo: true }).bubble[0];
    if (row.status !== 'ok') continue;
    published += 1;
    total += row.bf;
    if (Math.abs(row.bf - exactBf) <= 1.96 * row.se) covered += 1;
  }
  assert.ok(published >= 55, `published ${published}`);
  assert.ok(Math.abs(total / published - exactBf) < 0.03 * exactBf, `mean ${total / published} vs ${exactBf}`);
  assert.ok(covered / published >= 0.9, `covered ${covered}/${published}`);
});

test('publication is decided on the pilot: the same pilot publishes the same way whatever the estimating half holds', () => {
  const groups = [{ count: 7, stack: 1 }, { count: 1, stack: 2 }];
  const at = (samples, seed) => estimateFieldIcm({
    players: 10, totalChips: 409, table: { stacks: [200, 200], hero: 0 }, field: { model: 'groups', groups }, prizes: [1, 1], samples, seed,
  }).bubble[0];
  // 1354 and 1355 samples have the same 677-sample pilot (the streams are the same); the estimating half has one sample more
  // since #517 (a pilot count of 44 or more is needed) a 677-sample pilot of this request rarely publishes: these seeds compare noisy with noisy
  for (const seed of [15467, 32515, 1, 2, 3, 4, 5, 6]) assert.equal(at(1354, seed).status, at(1355, seed).status, `seed ${seed}`);
  // 2000 and 2001 samples share a 1000-sample pilot. The seeds are taken by rule, not picked: from 1 upward, the first
  // three that publish at 2001 samples and the first three that do not.
  const taken = { ok: [], noisy: [] };
  for (let seed = 1; seed <= 2000 && (taken.ok.length < 3 || taken.noisy.length < 3); seed += 1) {
    const { status } = at(2001, seed);
    if (taken[status].length < 3) taken[status].push(seed);
  }
  assert.equal(taken.ok.length, 3, 'published cases to compare');
  assert.equal(taken.noisy.length, 3, 'unpublished cases to compare');
  for (const seed of [...taken.ok, ...taken.noisy]) assert.equal(at(2000, seed).status, at(2001, seed).status, `seed ${seed}`);
  // moved here from at(1355, 15467), whose pilot counts too few winning crossings for the #517 rule
  assert.equal(at(2001, 35275).status, 'ok'); // a pilot that found its crossings publishes; a thin estimating half only widens the interval
  assert.ok(at(2001, 35275).se > 10);
});

test('every property of a request is read once: a getter that answers differently later cannot split a check from its use', () => {
  let reads = 0;
  const flipping = {
    players: 10, totalChips: 1000, table: { stacks: [100, 100], hero: 0 }, prizes: [100, 50], samples: 1000, seed: 1,
    field: { model: 'spread', get cv() { reads += 1; return reads <= 3 ? 0.5 : NaN; } },
  };
  const result = estimateFieldIcm(flipping);
  const total = result.seats.reduce((sum, seat) => sum + seat.equity.value, 0) + result.fieldEquity.value;
  near(total, 150, 1e-9, 'conserved');
  assert.equal(result.model.cv, 0.5);
  assert.ok(reads <= 1);
  let fieldReads = 0;
  const stacks = [100, 100];
  Object.defineProperty(stacks, 0, { get() { fieldReads += 1; return fieldReads === 1 ? 100 : 200; } });
  const models = estimateFieldModels({ players: 10, totalChips: 1000, table: { stacks, hero: 0 }, prizes: [100], samples: 1000 });
  assert.equal(models.modelRange[0].gap, 0); // winner takes all: no model gap
  assert.equal(models.equal.seats[0].stack, 100);
  assert.equal(models.spread.seats[0].stack, 100);
  let prizeReads = 0;
  const prizes = [100];
  Object.defineProperty(prizes, 0, { get() { prizeReads += 1; return prizeReads <= 2 ? 100 : 200; } });
  assert.deepEqual(oracleEquities([100, 100], prizes), [50, 50]);
});

test('a field of nobody is refused, even with the small-field seam open', () => {
  assert.throws(() => estimateFieldIcm({ players: 2, totalChips: 3, table: { stacks: [1, 1, 1], hero: 0 }, prizes: [2, 1] }, { minPlayers: 2 }), { code: 'FIELD_ICM_INVALID' });
});

test('an intermediate cv weights the spread bands by (1 - cv) + cv * band mean, pinned on its equity and its groups', () => {
  const result = estimateFieldIcm({
    players: 10, totalChips: 1000, table: { stacks: [100, 100], hero: 0 }, field: { model: 'spread', cv: 0.5 }, prizes: [100, 50], samples: 10000, seed: 1,
  });
  near(result.seats[0].equity.value, 15.23, 1e-9, 'hero equity');
  assert.equal(result.model.groups.length, 8);
  near(result.model.groups[0].stack, 53.264012581417084, 1e-9, 'first group stack');
});

test('the model gap carries the standard error of the sampled spread run', () => {
  const models = estimateFieldModels({ players: 10, totalChips: 1100, table: { stacks: [100, 100], hero: 0 }, prizes: [50, 30, 20], samples: 1001, seed: 3 });
  near(models.modelRange[0].gapSe, 0.5328976976004199, 1e-12, 'gapSe');
  assert.equal(models.modelRange[0].gapSe, models.spread.seats[0].equity.se); // the equal run is exact
});

test('a pilot difference tells only over three of its own standard errors', () => {
  const { pilotTells } = resolutionRules;
  assert.equal(pilotTells({ mean: 3.01, variance: 100 }, 100), true); // se = 1
  assert.equal(pilotTells({ mean: 3, variance: 100 }, 100), false);
  assert.equal(pilotTells({ mean: 0.5, variance: 100 }, 100), false);
  assert.equal(pilotTells({ mean: -9, variance: 100 }, 100), false);
});

test('both models of a comparison keep the table as given, and a table that fills the whole field is refused', () => {
  const models = estimateFieldModels({ players: 10, totalChips: 1200, table: { stacks: [100, 300], hero: 0 }, prizes: [50, 30, 20], samples: 1001, seed: 3 });
  assert.deepEqual(models.equal.seats.map((seat) => seat.stack), [100, 300]);
  assert.deepEqual(models.spread.seats.map((seat) => seat.stack), [100, 300]);
  assert.throws(() => estimateFieldIcm({ players: 3, totalChips: 9, table: { stacks: [3, 3, 3], hero: 0 }, prizes: [2, 1] }, { minPlayers: 3 }), { code: 'FIELD_ICM_INVALID' });
});

test('the oracle reads each stack once', () => {
  let reads = 0;
  const stacks = [100, 100];
  Object.defineProperty(stacks, 0, { get() { reads += 1; return reads <= 2 ? 100 : 300; } });
  assert.deepEqual(oracleEquities(stacks, [100]), [50, 50]);
});

test('lengths and entries of every caller list are read once, in the oracle and in both table builders', () => {
  const shrinking = (values) => { let reads = 0; return new Proxy(values, { get(target, key) { if (key === 'length') { reads += 1; return reads === 1 ? values.length : 0; } return Reflect.get(target, key); } }); };
  assert.deepEqual(oracleEquities([100, 100], shrinking([100])), [50, 50]);
  assert.throws(() => oracleEquities(shrinking(Array(32).fill(1)), [1, 1]), { code: 'FIELD_ICM_INVALID' });
  const flipping = () => { let reads = 0; const stacks = [100, 100]; Object.defineProperty(stacks, 0, { get() { reads += 1; return reads === 1 ? 100 : 300; } }); return stacks; };
  const cell = () => ({ name: 'x', players: 10, totalChips: 1000, stacks: flipping(), hero: 0, prizes: [100], fieldStacks: Array(8).fill(100) });
  const model = buildModelTable({ cells: [cell()], samples: 1000, seed: 1 }).cells[0].seats[0];
  assert.equal(model.stack, 100);
  assert.equal(model.truth, 10);
  assert.equal(model.inRange, true);
  const table = buildErrorTable({ cells: [cell()], reps: 1, samples: 1000, seed: 1 }).cells[0];
  assert.equal(table.seats[0].exact, 10);
  near(table.seats[0].meanEstimate, 10, 2, "mean estimate"); // sampled around the value of the stack the exact value used (a read of 300 would give 30)
  let throwing = 0;
  const bad = new Proxy([100], { get(target, key) { if (key === 'length') { throwing += 1; throw new Error('boom'); } return Reflect.get(target, key); } });
  assert.throws(() => oracleEquities([100, 100], bad), { code: 'FIELD_ICM_INVALID' });
  assert.equal(throwing, 1);
});

test('model comparison reads supported properties whatever their enumerability, and only the field model is overridden', () => {
  const request = { players: 10, totalChips: 1000, table: { stacks: [100, 100], hero: 0 }, prizes: [100, 50], samples: 1000 };
  Object.defineProperty(request, 'seed', { get() { return 11; }, enumerable: false });
  const seeded = estimateFieldModels(request);
  const plain = estimateFieldModels({ ...request, seed: 11 });
  assert.deepEqual(seeded, plain);
  assert.equal(seeded.spread.sampling.seed, 11);
  assert.throws(() => estimateFieldModels(Object.assign([], { players: 10, totalChips: 100, table: { stacks: [10, 10], hero: 0 }, prizes: [10, 5] })), { code: 'FIELD_ICM_INVALID' });
});

test('a sampled field with a positive floor pays the whole field its guaranteed prizes: seats + field = pool', () => {
  const result = estimateFieldIcm({
    players: 10, totalChips: 1000, table: { stacks: [100, 100], hero: 0 }, field: { model: 'spread', cv: 1 }, prizes: Array(10).fill(5), samples: 1000, seed: 1,
  });
  assert.equal(result.method, 'monte-carlo');
  near(result.fieldEquity.value, 40, 1e-9, 'field equity');
  near(result.seats.reduce((sum, seat) => sum + seat.equity.value, 0) + result.fieldEquity.value, 50, 1e-9, 'pool');
});

test('a spread of vanishing cv merges its equal bands into one group of the whole field', () => {
  const result = estimateFieldIcm({
    players: 18, totalChips: 1800, table: { stacks: [100, 100], hero: 0 }, field: { model: 'spread', cv: Number.MIN_VALUE }, prizes: [100, 50],
  });
  assert.deepEqual(result.model.groups.map((group) => group.count), [16]);
  near(result.seats[0].equity.value, 8.333333333333332, 1e-12, 'hero equity');
});

test('a list that is not a plain list of whole length is refused by the oracle and by both table builders, never coerced', () => {
  const withLength = (values, length) => new Proxy(values, { get(target, key, receiver) { return key === 'length' ? length : Reflect.get(target, key, receiver); } });
  const cell = (stacks) => ({ name: 'x', players: 10, totalChips: 1000, stacks, hero: 0, prizes: [100], fieldStacks: Array(8).fill(100) });
  const throwingIndex = new Proxy([100, 100], { get(target, key, receiver) { if (key === '0') throw new Error('boom'); return Reflect.get(target, key, receiver); } });
  for (const stacks of [withLength([100, 100], 2.5), withLength([100, 100], 1.5), throwingIndex, withLength([100, 100], -1)]) {
    assert.throws(() => oracleEquities(stacks, [100]), { code: 'FIELD_ICM_INVALID' });
    assert.throws(() => buildErrorTable({ cells: [cell(stacks)], reps: 1, samples: 1000, seed: 1 }), { code: 'FIELD_ICM_INVALID' });
    assert.throws(() => buildModelTable({ cells: [cell(stacks)], samples: 1000, seed: 1 }), { code: 'FIELD_ICM_INVALID' });
  }
  const first = cell([100, 100]);
  let reads = 0;
  const shrinking = new Proxy([first, { ...first, name: 'second', stacks: [300, 100] }], {
    get(target, key, receiver) { if (key === 'length') { reads += 1; return reads === 1 ? 2 : 0; } return Reflect.get(target, key, receiver); },
  });
  const table = buildErrorTable({ cells: shrinking, reps: 1, samples: 1000, seed: 1 });
  assert.deepEqual(table.cells.map((c) => c.name), ['x', 'second']);
  assert.equal(reads, 1);
});

test('the model table sums a fractional field apart from a huge table stack, so both models see the chips there really are', () => {
  const row = buildModelTable({
    cells: [{ name: 'uniform', stacks: [2 ** 52, 1], fieldStacks: Array(8).fill(1.5), hero: 1, prizes: [1, 1] }], samples: 1000, seed: 1,
  }).cells[0].seats[1];
  near(row.truth, 1 / 13, 1e-12, 'truth');
  near(row.equal, row.truth, 1e-12, 'equal');
  assert.equal(row.inRange, true);
});

test('stacks whose subsets overflow in a different order than the total are refused by the oracle', () => {
  const x = Number.MAX_VALUE - 2 * 2 ** 971;
  const y = 0.625 * 2 ** 971;
  assert.throws(() => oracleEquities([y, y, y, x], [1]), { code: 'FIELD_ICM_INVALID' });
});

test('the comparison follows the hero seat and a one-band spread is the exact equal field', () => {
  const models = estimateFieldModels({ players: 10, totalChips: 1200, table: { stacks: [100, 300], hero: 1 }, prizes: [50, 30, 20], samples: 10000, seed: 3 });
  assert.equal(models.equal.hero, 1);
  assert.equal(models.spread.hero, 1);
  assert.deepEqual(models.spread.bubble.map((b) => b.villain), [0]);
  const direct = estimateFieldIcm({ players: 10, totalChips: 1200, table: { stacks: [100, 300], hero: 1 }, prizes: [50, 30, 20], samples: 10000, seed: 3, field: { model: 'spread', cv: 1 } });
  assert.deepEqual(models.spread, direct);
  const one = estimateFieldIcm({ players: 10, totalChips: 1000, table: { stacks: [100, 100], hero: 0 }, field: { model: 'spread', cv: 1, bands: 1 }, prizes: [100, 50], samples: 1000, seed: 1 });
  assert.equal(one.method, 'exact');
  near(one.seats[0].equity.value, 15, 1e-9, 'one band is the equal field');
});

test('the model table sums the field with its low bits carried, and a list of cells must be a list', () => {
  const halves = Array(8).fill(0.5);
  const row = buildModelTable({
    cells: [{ name: 'big', stacks: [3, 3], fieldStacks: [2 ** 52, ...halves], hero: 0, prizes: [100, 50] }], samples: 1000, seed: 1,
  }).cells[0].seats[0];
  const direct = estimateFieldModels({
    players: 11, totalChips: 2 ** 52 + 10, table: { stacks: [3, 3], hero: 0 }, prizes: [100, 50], samples: 1000, seed: 1,
  }, { minPlayers: 2 });
  assert.equal(row.equal, direct.equal.seats[0].equity.excess);
  for (const cells of ['x', {}, null, []]) {
    assert.throws(() => buildModelTable({ cells, samples: 1000, seed: 1 }), { code: 'FIELD_ICM_INVALID' });
    assert.throws(() => buildErrorTable({ cells, reps: 1, samples: 1000, seed: 1 }), { code: 'FIELD_ICM_INVALID' });
  }
});

test('the model table checks the chips on their exact sums: a subtotal that only rounds to a whole number is refused', () => {
  const build = (stacks, fieldStacks) => buildModelTable({ cells: [{ name: 'x', stacks, fieldStacks, hero: 0, prizes: [100, 50] }], samples: 1000, seed: 1 });
  const refused = (stacks, fieldStacks, why) => assert.throws(() => build(stacks, fieldStacks), { code: 'FIELD_ICM_INVALID', message: /whole safe number of chips/ }, why);
  // as doubles each of these sums is the whole number 2^52: the fraction is below the last bit
  for (const fraction of [[0.25], [0.5], [0.25, 0.25], [2 ** -1074]]) refused([3, 3], [2 ** 52, ...fraction], `field 2^52 + ${fraction}`);
  // fractions that add up to a whole chip are a whole number of chips, and each chip counts
  assert.equal(build([3, 3], [2 ** 52, 0.25, 0.75]).cells[0].players, 5);
  // a whole total does not make either side whole: the table and the field must each add up to whole chips
  refused([2.5, 3], [10, 0.5], 'both sides carry half a chip');
  // the total, and each subtotal, has to be a safe whole number
  refused([3, 3], [Number.MAX_SAFE_INTEGER - 4], 'the total is 2^53 + 1');
  refused([2], [2 ** 53], 'the field is 2^53');
  assert.equal(build([3, 3], [Number.MAX_SAFE_INTEGER - 6]).cells[0].players, 3);
});

test('unreadable or malformed inputs are refused with a code: revoked proxies, throwing getters, bigint prizes, a missing field, a fractional field total, a bad repetition count', () => {
  const revoked = () => { const { proxy, revoke } = Proxy.revocable([100, 100], {}); revoke(); return proxy; };
  assert.throws(() => oracleEquities(revoked(), [100]), { code: 'FIELD_ICM_INVALID' });
  assert.throws(() => estimateFieldIcm({ players: 10, totalChips: 1000, table: { stacks: revoked(), hero: 0 }, prizes: [100] }), { code: 'FIELD_ICM_INVALID' });
  const throwing = { players: 10, totalChips: 1000, table: { get stacks() { throw new Error('boom'); }, hero: 0 }, prizes: [100] };
  assert.throws(() => estimateFieldIcm(throwing), { code: 'FIELD_ICM_INVALID' });
  assert.throws(() => estimateFieldModels(throwing), { code: 'FIELD_ICM_INVALID' });
  assert.throws(() => buildErrorTable({ cells: revoked(), reps: 1, samples: 1000, seed: 1 }), { code: 'FIELD_ICM_INVALID' });
  const cell = { name: 'x', players: 10, totalChips: 1000, stacks: [100, 100], hero: 0, prizes: [100], fieldStacks: Array(8).fill(100) };
  assert.throws(() => buildModelTable({ cells: [{ ...cell, prizes: [1n] }], samples: 1000, seed: 1 }), { code: 'FIELD_ICM_INVALID' });
  assert.throws(() => buildModelTable({ cells: [{ ...cell, fieldStacks: undefined }], samples: 1000, seed: 1 }), { code: 'FIELD_ICM_INVALID' });
  assert.throws(() => buildModelTable({ cells: [{ ...cell, stacks: [100, '100'] }], samples: 1000, seed: 1 }), { code: 'FIELD_ICM_INVALID' });
  for (const fieldStacks of [Array(8).fill(1.4375), Array(8).fill(1.0625)]) {
    assert.throws(() => buildModelTable({ cells: [{ ...cell, stacks: [2 ** 52, 1], fieldStacks, hero: 1, prizes: [1, 1] }], samples: 1000, seed: 1 }), { code: 'FIELD_ICM_INVALID' });
  }
  for (const reps of [0, 1.5, -1, NaN, '2']) assert.throws(() => buildErrorTable({ cells: [cell], reps, samples: 1000, seed: 1 }), { code: 'FIELD_ICM_INVALID' });
  let reads = 0;
  const options = { get minPlayers() { reads += 1; return reads === 1 ? 10 : 2; } };
  assert.throws(() => estimateFieldIcm({ players: 3, totalChips: 3, table: { stacks: [1, 1], hero: 0 }, prizes: [1] }, options), { code: 'FIELD_ICM_INVALID' });
  assert.equal(reads, 1);
});

test('a sampled share is its value over the pool even with a positive floor, and the model table passes the gap error through', () => {
  const result = estimateFieldIcm({
    players: 10, totalChips: 1000, table: { stacks: [100, 100], hero: 0 }, field: { model: 'spread', cv: 1 }, prizes: Array(10).fill(5), samples: 1000, seed: 1,
  });
  assert.equal(result.seats[0].share, result.seats[0].equity.value / result.pool);
  assert.ok(result.seats[0].share > 0.09);
  const table = buildModelTable({
    cells: [{ name: 'g', stacks: [100, 100], fieldStacks: Array(8).fill(112.5), hero: 0, prizes: [50, 30, 20] }], samples: 1001, seed: 3,
  }).cells[0].seats[0];
  near(table.gapSe, 0.5328976976004199, 1e-12, 'gapSe');
  near(table.gap, 1.023551417382759, 1e-12, 'gap');
});

test('the boundary never inspects what a caller getter throws: a revoked proxy, a foreign refusal, a primitive all become the one coded refusal', () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  const base = { players: 10, totalChips: 1000, table: { stacks: [100, 100], hero: 0 } };
  for (const thrown of [proxy, new FieldIcmError('FIELD_ICM_LIMIT', 'foreign'), 7, undefined, null]) {
    const request = { ...base, get prizes() { throw thrown; } };
    assert.throws(() => estimateFieldIcm(request), (error) => error instanceof FieldIcmError && error.code === 'FIELD_ICM_INVALID');
    assert.throws(() => estimateFieldModels(request), (error) => error instanceof FieldIcmError && error.code === 'FIELD_ICM_INVALID');
  }
});

test('a list reached through two properties is read once, a group row listed twice too', () => {
  const base = { players: 10, totalChips: 1000, table: { stacks: [100, 100], hero: 0 } };
  let reads = 0;
  const shared = [100, 50];
  Object.defineProperty(shared, '0', { get() { reads += 1; return reads === 1 ? 100 : 1000; } });
  const once = estimateFieldIcm({ players: 10, totalChips: 950, table: { stacks: shared, hero: 0 }, prizes: shared, samples: 1000 });
  assert.equal(reads, 1);
  assert.equal(once.pool, 150);
  let rowReads = 0;
  const row = { get count() { rowReads += 1; return rowReads === 1 ? 4 : 1; }, stack: 1 };
  const rowed = estimateFieldIcm({ players: 10, totalChips: 108, table: { stacks: [50, 50], hero: 0 }, field: { model: 'groups', groups: [row, row] }, prizes: [20, 10] });
  assert.equal(rowReads, 1);
  assert.deepEqual(rowed.model.groups.map((g) => g.count), [4, 4]);
});

test('the defaults are pinned: 20,000 samples, sixteen bands are sixteen, and the table builder checks its seed', () => {
  const base = { players: 10, totalChips: 1000, table: { stacks: [100, 100], hero: 0 } };
  const fieldSpread = { model: 'spread', cv: 1 };
  const plain = estimateFieldIcm({ ...base, prizes: [100, 50], field: fieldSpread, seed: 1 });
  const explicit = estimateFieldIcm({ ...base, prizes: [100, 50], field: fieldSpread, seed: 1, samples: 20000 });
  assert.deepEqual(plain, explicit);
  assert.equal(plain.sampling.samples, 20000);
  // sixteen bands are sixteen bands
  const sixteen = estimateFieldIcm({ players: 18, totalChips: 1800, table: { stacks: [100, 100], hero: 0 }, field: { model: 'spread', cv: 1, bands: 16 }, prizes: [50, 30, 20], samples: 1000, seed: 3 });
  assert.equal(sixteen.model.groups.length, 16);
  assert.throws(() => buildErrorTable({ cells: [{ name: 'x', players: 10, totalChips: 1000, stacks: [100, 100], hero: 0, prizes: [100, 50] }], reps: 1, seed: 1n }), { code: 'FIELD_ICM_INVALID' });
});
