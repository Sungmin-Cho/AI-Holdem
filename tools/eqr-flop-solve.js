// One flop solve of the EQR calibration (#498 PR-C2, DESIGN §14.3.3, §14.3.4-1): a spot of two ranges solved with the lab's heads-up solver, and what every
// hand of both players takes of the pot. What its numbers come from is named in `solveSources`, and the digest of those files is part of a solve's name
// (`flopTask`): a solve made by other code is another solve, and is never read for this one.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HANDS, canonicalFlop, facingOf, handIndex, handShares } from '../training/preflop-solver/eqr-hands.js';
import { canonicalJson, sha256Hex } from '../training/preflop-solver/identity.js';
import { FLOP_HOT, flopBytes } from '../training/solver/flop-limits.js';
import { FLOP_TREE_PRESETS } from '../training/solver/presets.js';
import { createSolver } from '../training/solver/cfr.js';
import { lazyTree, prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { HAND_CLASSES } from '../shared/poker-eval.js';
import { createWorkerSolver } from './solver-workers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** When a flop solve is looked at, and how near to an equilibrium (a share of the pot) it may stop. */
export const FLOP_STOP = Object.freeze({ checks: Object.freeze([60, 80, 100]), gap: 0.01 });
/** What a task of a flop solve says: raised when its fields mean something else. */
export const MEASURE_VERSION = 1;
/** No solve is started that takes more than this. */
const MOST_BYTES = 12 * 1024 ** 3;

/** The files a flop solve's numbers come from. */
export const solveSources = () => ['shared/poker-eval.js', 'tools/eqr-flop-solve.js', 'tools/solver-hot-check.js', 'tools/solver-worker-thread.js', 'tools/solver-workers.js', 'training/preflop-solver/eqr-hands.js',
  ...fs.readdirSync(path.join(ROOT, 'training/solver')).filter((name) => name.endsWith('.js')).map((name) => `training/solver/${name}`)].sort();
/** The digest of files of the repository, by their names and their text. */
export const digestOf = (files) => sha256Hex(canonicalJson(files.map((name) => [name, sha256Hex(fs.readFileSync(path.join(ROOT, name), 'utf8'))])));
let digest = null;
/** The digest of the files a flop solve's numbers come from. */
export function solveCode() {
  digest ??= digestOf(solveSources());
  return digest;
}

/** What a flop solve is a solve of (`{ pot, behind }` in chips of a hundredth of a big blind, both ranges' class weights, the first to act first), and the name of its file: every number and every line of code it comes from. */
export function flopTask({ pot, behind, ranges }, flop, tree) {
  const task = { version: MEASURE_VERSION, code: solveCode(), pot, behind, ranges, flop, tree: FLOP_TREE_PRESETS[tree], stop: FLOP_STOP };
  return { task, key: sha256Hex(canonicalJson(task)).slice(0, 32) };
}

/**
 * Solves a task: { iterations, gap, engine, bytes, players: [{ facing, share }, { facing, share }] }, by hand index, the first to act first. `startSolver`
 * (tests): another solver than the workers'. A solver whose workers were not all seen to end leaves no result: the next solve would share the
 * machine with it.
 */
export async function solveFlop({ task, threads }, { startSolver = createWorkerSolver } = {}) {
  const pot = task.pot / 100;
  const board = [task.flop.slice(0, 2), task.flop.slice(2, 4), task.flop.slice(4, 6)];
  const ranges = task.ranges.map((range) => Object.fromEntries(HAND_CLASSES.map((name, c) => [name, range[c]])));
  const tree = { bet: [...task.tree.bet], raise: [...task.tree.raise], maxRaises: task.tree.maxRaises };
  const kernelSpot = prepareKernelSpot({ schemaVersion: 1, street: 'flop', board, pot, stack: task.behind / 100, ranges, tree, line: null, observed: null }, { maxBytes: Infinity });
  const bytes = flopBytes(kernelSpot, threads);
  if (bytes > MOST_BYTES) throw new Error(`a solve of ${(bytes / 1024 ** 3).toFixed(1)} GiB is not started`);
  const { hands } = kernelSpot;
  const own = hands.map(({ weight }) => Float64Array.from(weight));
  const counter = createSolver({ tree: { root: { type: 'showdown', amount: 0 }, decisions: [] }, board: kernelSpot.board, hands });
  const facing = [0, 1].map((p) => counter.compatibleExact(p, own[1 - p], new Float64Array(own[p].length)));
  const lazy = lazyTree(kernelSpot);
  const { root } = lazy;
  const solver = await startSolver({ kernelSpot, threads, hot: FLOP_HOT, roundTripMs: 600_000 });
  let made = null;
  let confirmed = false;
  try {
    let gap = Infinity;
    for (const check of task.stop.checks) {
      while (solver.iteration < check) await solver.iterate();
      gap = (await solver.exploitability()) / pot;
      if (gap <= task.stop.gap) break;
    }
    // The first player's values at the root: its own strategy over what each of its actions is worth. The second player's: over the first one's
    // actions, its own strategy there over what its actions are worth against the hands that take that way.
    const value = own.map((weights) => new Float64Array(weights.length));
    const [first] = await solver.strategies([lazy.addressOf(root)]);
    const below = await solver.valuesBelow(lazy.addressOf(root), 0, own[1]);
    const n = own.map((weights) => weights.length);
    for (let a = 0; a < root.children.length; a += 1) {
      const child = root.children[a];
      if (child.type !== 'decision' || child.player !== 1) throw new Error('the second player answers every action of the first');
      for (let i = 0; i < n[0]; i += 1) value[0][i] += first[a * n[0] + i] * below[a][i];
      const [second] = await solver.strategies([lazy.addressOf(child)]);
      const list = await solver.valuesBelow(lazy.addressOf(child), 1, own[0].map((w, i) => w * first[a * n[0] + i]));
      for (let b = 0; b < child.children.length; b += 1) for (let i = 0; i < n[1]; i += 1) value[1][i] += second[b * n[1] + i] * list[b][i];
    }
    const cards = canonicalFlop(board);
    const players = [0, 1].map((p) => {
      const share = handShares(value[p], facing[p], pot);
      const counted = facingOf(cards, task.ranges[1 - p]);
      const all = { facing: new Float64Array(HANDS), share: new Float64Array(HANDS).fill(NaN) };
      for (let i = 0; i < n[p]; i += 1) {
        const h = handIndex(hands[p].c1[i], hands[p].c2[i]);
        // (counted twice, by the solver and by the sums over every flop: they are the same weights)
        if (Math.abs(counted[h] - facing[p][i]) > 1e-9 * Math.max(1, counted[h])) throw new Error('the solver and the sums do not weigh a hand alike');
        all.facing[h] = facing[p][i];
        all.share[h] = share[i];
      }
      return all;
    });
    // (the two take the pot between them, over the hands that can be dealt together)
    let taken = 0;
    let deals = 0;
    for (const p of [0, 1]) for (let i = 0; i < n[p]; i += 1) if (facing[p][i] > 0) { taken += own[p][i] * facing[p][i] * (0.5 + value[p][i] / (pot * facing[p][i])); if (p === 0) deals += own[0][i] * facing[0][i]; }
    if (!(Math.abs(taken / deals - 1) < 1e-6)) throw new Error(`the players take ${taken / deals} of the pot`);
    made = { iterations: solver.iteration, gap, engine: solver.engine, bytes, players };
  } finally { ({ confirmed } = await solver.close()); }
  if (!confirmed) throw new Error('a worker of the flop solve was not seen to end: nothing more is started');
  return made;
}
