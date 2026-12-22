// B9, B10 and B12 of #498 PR-A (DESIGN §4.10, §8) on the real, SHA-pinned all-in tables. The three-way table is not
// committed (build it with tools/build-allin-tables.js and point PF_ALLIN3_FILE at it, as for
// test/pushfold-indep-real.test.js), so CI skips this file; its run, under the heavy-run lock, is the measurement of the
// PR. The configurations and targets were fixed in the design before they were measured.
//
//   B10  every configuration of §8 in a fresh process (test/helpers/preflop-real-case.mjs), five threads and one
//        (the workers started, active 1 before the first iteration), at the gain target 0.01 (the judgment) and the
//        default 0.009 (its time, recorded). A configuration passes when the 0.01 run converges with finite gains
//        within the time and the largest RSS of §8; over 90% of a target is marked as a risk for PR-B.
//   B9   6 seats, 15 BB, ante 100: the average strategy of the 16-term solve evaluated exact and with 16 terms differs
//        by at most 0.001 BB per seat, through three-seat ends with a main pot only and with a side pot that are reached.
//   B12  6 seats, 40 BB, ante 100: the big blind's answer to the button's open with EQR v1 (position 0.10) and with
//        v1-pos015 (0.15), recorded.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { resolveSpec } from '../training/preflop-solver/spec.js';
import { buildTree } from '../training/preflop-solver/tree.js';
import { endState } from '../training/preflop-solver/endstate.js';
import { evaluateProfile } from '../training/preflop-solver/profile.js';
import {
  EQR_DEFINITION_V1, PRODUCT_EQR, buildEqrTable, realization,
} from '../training/preflop-solver/eqr.js';
import { decompose } from '../training/preflop-solver/lowrank.js';
import { HAND_CLASSES } from '../shared/poker-eval.js';
import { createPreflopWorkerSolver } from '../tools/lab-solver-preflop.js';
import { performanceCores } from '../tools/solver-resources.js';
import { TRIPLE_FILE, realIndependent } from './helpers/preflop-real.mjs';

const skip = TRIPLE_FILE ? false : 'set PF_ALLIN3_FILE to the built three-way table to run this check';
const CASE = fileURLToPath(new URL('./helpers/preflop-real-case.mjs', import.meta.url));
const C = 169;

/** §8: the time targets (five threads, one thread) and the largest RSS, by seats. */
export function targetOf(seats) {
  if (seats === 2) return { fiveSeconds: 10, oneSeconds: 10, rssGiB: 0.5 };
  if (seats === 3) return { fiveSeconds: 120, oneSeconds: 240, rssGiB: 2 };
  if (seats <= 6) return { fiveSeconds: 60, oneSeconds: 240, rssGiB: 2 };
  return { fiveSeconds: 60, oneSeconds: 240, rssGiB: 2.5 };
}

// §8: twelve configurations with the ante, two without; [seats, stack BB, ante chips]
export const CONFIGURATIONS = [
  [2, 100, 100], [3, 15, 100], [3, 100, 100], [4, 100, 100], [5, 100, 100], [6, 15, 100], [6, 100, 100],
  [7, 100, 100], [8, 100, 100], [9, 15, 100], [9, 40, 100], [9, 100, 100], [6, 100, 0], [9, 40, 0],
];

/** One configuration in a fresh process, its JSON line; the wall-clock cap is twice the target and at least 60 s. */
export function runCase(seats, stack, ante, target, active, capSeconds) {
  const run = spawnSync(process.execPath, ['--expose-gc', CASE, String(seats), String(stack), String(ante), String(target), 'perf', active], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: capSeconds * 1000, env: process.env,
  });
  if (run.status !== 0) throw new Error(`${seats} seats ${stack} BB: exit ${run.status} ${run.signal ?? ''} ${String(run.stderr).slice(-2000)}`);
  return JSON.parse(run.stdout.trim().split('\n').pop());
}

/** The judgment of a 0.01 run (§8): pass, a risk for PR-B (over 90% of a target), or a miss. */
export function judge(row, { seconds, rssGiB }) {
  const finite = Array.isArray(row.gains) && row.gains.every(Number.isFinite);
  const time = row.seconds.total / seconds;
  const rss = row.maxRssMiB / 1024 / rssGiB;
  if (!(row.converged === true && finite && time <= 1 && rss <= 1)) return { verdict: 'miss', time, rss };
  return { verdict: time > 0.9 || rss > 0.9 ? 'risk for PR-B' : 'pass', time, rss };
}

for (const [seats, stack, ante] of CONFIGURATIONS) {
  for (const [label, active, key] of [['five threads', 'all', 'fiveSeconds'], ['one thread', '1', 'oneSeconds']]) {
    test(`B10: ${seats} seats, ${stack} BB, ante ${ante}, ${label}`, { skip }, (t) => {
      const target = targetOf(seats);
      const cap = Math.max(60, 2 * target[key]);
      const judged = runCase(seats, stack, ante, 0.01, active, cap);
      const verdict = judge(judged, { seconds: target[key], rssGiB: target.rssGiB });
      const recorded = runCase(seats, stack, ante, 0.009, active, cap);
      t.diagnostic(JSON.stringify({ judged, verdict, recorded }));
      assert.notEqual(verdict.verdict, 'miss', `${judged.seconds.total.toFixed(1)} s, ${judged.maxRssMiB.toFixed(0)} MiB, converged ${judged.converged}`);
      assert.equal(judged.active, active === 'all' ? judged.threads : 1);
    });
  }
}

/** A solve with the real independent model on every performance core, to its stop. */
async function solveReal(modelOf, spec, tables) {
  const threads = await performanceCores();
  const solver = await createPreflopWorkerSolver({
    spec, tables, model: modelOf(true), threads, roundTripMs: 600_000,
  });
  try {
    let state;
    do state = await solver.step(25); while (!state.done);
    return { result: await solver.result(), progress: solver.progress(), threads };
  } finally {
    await solver.close();
  }
}

/** Each seat's own reach of every edge under `strategy`. */
function ownReach(tree, strategy) {
  const own = new Float64Array(tree.edges * C);
  for (const node of tree.nodes) {
    for (let i = 0; i < node.actions.length; i += 1) {
      const e = node.edge0 + i;
      for (let c = 0; c < C; c += 1) own[e * C + c] = (node.prev < 0 ? 1 : own[node.prev * C + c]) * strategy[e * C + c];
    }
  }
  return own;
}

/**
 * B9's report: the 16-term errors of the two families over the cells of two dealt classes (RMS weighted by m_b m_c,
 * the worst class, the largest cell), the least 16-term three-way share and the least 16-term three-seat EQR share
 * over the flop ends of `flops` (potType, band, rels).
 */
function decompositionReport(model, flops) {
  const R16 = 16;
  const F = decompose(model, { rank: R16 });
  const names = (...cls) => cls.map((c) => HAND_CLASSES[c]);
  const sym = (a, b, c) => 0.5 * (model.S[(a * C + b) * C + c] + model.S[(a * C + c) * C + b]);
  const S16 = (a, b, c) => {
    let s = 0;
    for (let h = 0; h < R16; h += 1) s += F.lam[a * R16 + h] * F.U[(b * C + a) * R16 + h] * F.U[(c * C + a) * R16 + h];
    return s;
  };
  const Q16 = (a, b, c) => {
    let s = 0;
    for (let h = 0; h < R16; h += 1) s += F.sig[a * R16 + h] * F.P[(b * C + a) * R16 + h] * F.Qr[(c * C + a) * R16 + h];
    return s;
  };
  const errors = {};
  const least = { share: { value: Infinity, at: null }, eqrShare: { value: Infinity, at: null } };
  for (const [family, approxOf, exactOf] of [['S', S16, sym], ['Q', Q16, (a, b, c) => model.Q[(a * C + b) * C + c]]]) {
    let num = 0;
    let den = 0;
    const worst = { cell: 0, cellAt: null, classRms: 0, classAt: null };
    for (let a = 0; a < C; a += 1) {
      let numA = 0;
      let denA = 0;
      for (let b = 0; b < C; b += 1) {
        for (let c = 0; c < C; c += 1) {
          const w = model.m[b] * model.m[c];
          if (!(w > 0)) continue;
          const approx = approxOf(a, b, c);
          const d = approx - exactOf(a, b, c);
          num += w * d * d; den += w; numA += w * d * d; denA += w;
          if (Math.abs(d) > worst.cell) Object.assign(worst, { cell: Math.abs(d), cellAt: names(a, b, c) });
          if (family === 'S' && approx < least.share.value) least.share = { value: approx, at: names(a, b, c) };
        }
      }
      if (denA > 0 && Math.sqrt(numA / denA) > worst.classRms) Object.assign(worst, { classRms: Math.sqrt(numA / denA), classAt: HAND_CLASSES[a] });
    }
    errors[family] = { rms: Math.sqrt(num / den), ...worst };
  }
  const table = PRODUCT_EQR.v1();
  for (const { potType, band, rels } of flops) {
    const R = rels.map((rel) => Float64Array.from({ length: C }, (_, cls) => realization(table, 3, potType, band, rel, cls)));
    for (let a = 0; a < C; a += 1) {
      for (let b = 0; b < C; b += 1) {
        for (let c = 0; c < C; c += 1) {
          if (!(model.m[b] * model.m[c] > 0)) continue;
          const v = (2 / 3) * R[0][a] * S16(a, b, c) + 1 / 3 - (1 / 3) * R[1][b] * S16(b, a, c) - (1 / 3) * R[2][c] * S16(c, a, b);
          if (v < least.eqrShare.value) {
            least.eqrShare = {
              value: v, at: {
                potType, band, rels, classes: names(a, b, c),
              },
            };
          }
        }
      }
    }
  }
  return { errors, least };
}

test('B9: the 16-term average strategy evaluated exact and with 16 terms differs by at most 0.001 BB; S and Q ends are reached', { skip }, async (t) => {
  const modelOf = realIndependent();
  const { spec, tables } = resolveSpec({ schema: 1, seats: 6, stacks: new Array(6).fill(1500), ante: 100, gainTarget: 0.01 });
  const solved = await solveReal(modelOf, spec, tables);
  const model = modelOf(false);
  const exact = evaluateProfile(spec, tables, model, solved.result.strategy, { exact: true });
  const terms = evaluateProfile(spec, tables, model, solved.result.strategy, { exact: false, rank: 16 });
  const gap = Math.max(...exact.ev.map((v, s) => Math.abs(v - terms.ev[s])));
  // the probability of reaching three-seat ends with a main pot only (S) and with a side pot (Q)
  const tree = buildTree(spec, tables);
  const own = ownReach(tree, solved.result.strategy);
  const massOf = (e) => {
    if (e < 0) return 1;
    let m = 0;
    for (let c = 0; c < C; c += 1) m += model.m[c] * own[e * C + c];
    return m;
  };
  const reach = { main: 0, side: 0 };
  const flops = new Map();
  for (const terminal of tree.terminals) {
    if (terminal.inSeats.length !== 3) continue;
    let q = 1;
    for (let s = 0; s < 6; s += 1) q *= massOf(terminal.lasts[s]);
    const end = endState(tree, terminal);
    reach[end.pots.some((pot) => pot.eligible.length === 2) ? 'side' : 'main'] += q;
    if (end.flop !== null) flops.set(JSON.stringify([end.flop.potType, end.flop.band, [...end.flop.rels]]), { potType: end.flop.potType, band: end.flop.band, rels: [...end.flop.rels] });
  }
  t.diagnostic(JSON.stringify({
    iterations: solved.progress.iterations, converged: solved.progress.converged, gains: solved.progress.gains, evExact: exact.ev, ev16: terms.ev, gap, reach,
    ...decompositionReport(model, [...flops.values()]),
  }));
  assert.ok(gap <= 0.001, `the EVs differ by ${gap} BB`);
  assert.ok(reach.main > 0 && reach.side > 0, JSON.stringify(reach));
});

test('B12: the big blind\'s answer to the button\'s open with the position coefficient 0.10 and 0.15 (recorded)', { skip }, async (t) => {
  const modelOf = realIndependent();
  const pos015 = buildEqrTable({ ...EQR_DEFINITION_V1, id: 'v1-pos015', position: 0.15 });
  const rows = [];
  for (const [name, eqr, opts] of [['v1 (0.10)', 'v1', {}], ['v1-pos015 (0.15)', 'v1-pos015', { eqrTable: pos015 }]]) {
    const { spec, tables } = resolveSpec({ schema: 1, seats: 6, stacks: new Array(6).fill(4000), ante: 100, gainTarget: 0.01, eqr }, opts);
    const solved = await solveReal(modelOf, spec, tables);
    const tree = buildTree(spec, tables);
    // the button (seat 3) opens after three folds, the small blind folds; the big blind (seat 5) answers
    const answers = tree.nodes.filter((node) => node.seat === 5 && /^0f 1f 2f 3r\d+ 4f$/.test(node.history)).map((node) => {
      let total = 0;
      for (let c = 0; c < C; c += 1) total += solved.result.cfMass[node.index * C + c];
      const freq = {};
      node.actions.forEach((action, i) => {
        let f = 0;
        for (let c = 0; c < C; c += 1) f += solved.result.cfMass[node.index * C + c] * solved.result.strategy[(node.edge0 + i) * C + c];
        freq[action] = f / total;
      });
      return { history: node.history, freq };
    });
    assert.ok(answers.length > 0);
    rows.push({
      table: name, iterations: solved.progress.iterations, converged: solved.progress.converged, gains: solved.progress.gains, answers,
    });
  }
  t.diagnostic(JSON.stringify(rows));
});
