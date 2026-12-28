// The value the tournament analysis gives a push/fold decision of three and of four seats (#545 PR-A), on the real three-seat table
// (local only: the table is not committed). PF_ALLIN3_FILE names it.
import crypto from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { HAND_CLASSES } from '../shared/poker-eval.js';
import { WEAK_ORDERINGS } from '../training/pushfold/allin-format.js';
import { openAllin2, openAllin3 } from '../training/pushfold/allin-tables.js';
import { analyzeIndependentProfile } from '../training/pushfold/pf-indep.js';
import { LAB_MAX_IN, createPushFoldJob, validatePushFoldRequest } from '../training/pushfold/pf-lab-job.js';
import { buildIndependentModel } from '../training/pushfold/pf-model.js';
import { createPushFoldAnalysisJob } from '../training/solver/analysis-pushfold.js';

const FILE = process.env.PF_ALLIN3_FILE;
const skip = FILE ? false : 'PF_ALLIN3_FILE is not set';
const read = (name) => fs.readFileSync(new URL(`../training/data/${name}`, import.meta.url));
const digest = (name) => fs.readFileSync(new URL(`../training/data/${name}`, import.meta.url), 'utf8').split(/\s+/)[0];
const tables = () => ({ pair: { bytes: read('allin2-v1.bin'), sha256: digest('allin2-v1.sha256') }, triple: { bytes: fs.readFileSync(FILE), sha256: digest('allin3-v1.sha256') } });
const cls = (name) => HAND_CLASSES.indexOf(name);
const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual} is not ${expected}`);
function solved(request) {
  let lab = null;
  const job = createPushFoldAnalysisJob(request, tables(), { make: (...args) => { lab = createPushFoldJob(...args); return lab; } });
  while (job.progress().phase === 'running') job.advance({ budgetMs: 1000 });
  const acts = Object.fromEntries(lab.result().nodes.map(({ key }) => { const act = new Float64Array(169); for (const row of lab.grid(key).rows) for (const one of row) act[cls(one.cls)] = one.p; return [key, act]; }));
  return { job, acts };
}

test('three seats: the big blind facing two all-ins, counted over every pair of hands behind them', { skip, timeout: 600_000 }, () => {
  const stake = 6;
  const { job, acts } = solved({ seats: 3, stacksBb: [stake, stake, stake], ante: false, payouts: null });
  const triple = openAllin3(tables().triple.bytes, digest('allin3-v1.sha256'));
  for (const name of ['AA', 'KTo', '98s', '72o']) {
    const hero = cls(name);
    let weight = 0;
    let sum = 0;
    for (let a = 0; a < 169; a += 1) {
      for (let b = 0; b < 169; b += 1) {
        const { possible, combos, prob } = triple.lookup(a, b, hero);
        const w = possible ? combos * acts['0:'][a] * acts['1:1'][b] : 0;
        if (w === 0) continue;
        // The part of the pot the third hand takes: all of it, or as many parts as there are best hands.
        const share = WEAK_ORDERINGS.reduce((part, ranks, k) => { const best = Math.min(...ranks); return part + (ranks[2] === best ? prob[k] / ranks.filter((rank) => rank === best).length : 0); }, 0);
        weight += w;
        sum += w * (3 * stake * share - stake + 1);
      }
    }
    const expected = sum / weight;
    for (const action of [0, 1]) {
      const answer = job.grid({ node: '2:11', cls: hero, action });
      near(answer.marginBb, expected, `${name}`);
      near(answer.lossBb, Math.max(0, action === 1 ? -expected : expected), `${name} ${action}`);
    }
  }
});

test('four seats: a margin is what the solver\'s own gains change by when this hand alone folds or goes in', { skip, timeout: 600_000 }, () => {
  const request = { seats: 4, stacksBb: [9, 6, 12, 7], ante: false, payouts: null };
  const { job, acts } = solved(request);
  assert.equal(job.progress().maxIterations, 100, 'as ANALYSIS_RULES has it');
  const given = tables();
  const model = buildIndependentModel({ pairTable: openAllin2(given.pair.bytes, given.pair.sha256), tripleTable: openAllin3(given.triple.bytes, given.triple.sha256),
    tables: { pair: { file: 'allin2-v1.bin', sha256: given.pair.sha256 }, triple: { file: 'allin3-v1.bin', sha256: given.triple.sha256 } } });
  const spec = { players: 4, sb: 50, bb: 100, ante: 0, stacks: request.stacksBb.map((bb) => bb * 100), utility: { kind: 'chip' }, maxIn: LAB_MAX_IN };
  for (const [node, name] of [['0:', 'K9s'], ['1:0', '54s'], ['2:10', 'QJo'], ['3:101', 'A5o']]) {
    const gains = [0, 1].map((p) => { const changed = Float64Array.from(acts[node]); changed[cls(name)] = p; return analyzeIndependentProfile(spec, model, { ...acts, [node]: changed }); });
    const share = (name.endsWith('s') ? 4 : 12) / 1326;
    const seat = Number(node[0]);
    const expected = (gains[0].gains[seat] - gains[1].gains[seat]) / (share * gains[0].reach[node][cls(name)]);
    const answer = job.grid({ node, cls: cls(name), action: 1 });
    assert.equal(answer.refused, null, node);
    assert.ok(Math.abs(answer.marginBb - expected) < 1e-6, `${name} at ${node}: ${answer.marginBb} is not ${expected}`);
  }
});

test('three seats: a lab solve whose request names nothing contested is what it was before a request could, byte for byte', { skip, timeout: 600_000 }, () => {
  for (const [request, pin] of [
    [{ seats: 3, stacksBb: [5, 6, 5.5], ante: true, payouts: null }, '1e0516ae73e5b251ced15e392fe95d6bc41026621d51fa4f8d096bcfeaf416b3'],
    [{ seats: 3, stacksBb: [8, 10, 12.5], ante: false, payouts: 'sng-50-30-20' }, '78008678ba5e31f1eaf527c7908bdffcd31b51f965620953913f96ad76637ae0'],
  ]) {
    const job = createPushFoldJob(request, tables());
    while (job.progress().phase === 'running') job.advance({ budgetMs: 1000 });
    const result = job.result();
    const said = JSON.stringify([validatePushFoldRequest(request), result, result.nodes.map(({ key }) => job.grid(key))]);
    assert.equal(crypto.createHash('sha256').update(said).digest('hex'), pin, JSON.stringify(request));
  }
});
