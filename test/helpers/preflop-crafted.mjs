// Finished preflop results made without solving (#498 PR-C3): whole results of the tree a lab request makes, with a strategy given as a
// function, as the cache holds them. For what is read of a result (its ranges, its ends, what it says of itself), at any number of seats: a
// solve of three seats or more needs the three-seat table, which is the user's to build. Nothing here is an equilibrium.
import fs from 'node:fs';
import { createPreflopJob } from '../../tools/lab-solver-preflop-job.js';
import { createLabJob, createLabSolve } from '../../tools/lab-solver-job.js';
import { writeCachedResult } from '../../tools/preflop-cache.js';
import { labSpecOf, preflopLabRequest } from '../../training/preflop-solver/request.js';
import { buildTree } from '../../training/preflop-solver/tree.js';
import { encodeResult } from '../../training/preflop-solver/result.js';
import { EventEmitter } from 'node:events';
import { fakeWorkers } from './fake-solver-worker.mjs';
import { fakeWorkerFactory } from './preflop-workers.mjs';

const C = 169;
const pin = (name) => fs.readFileSync(new URL(`../../training/data/${name}`, import.meta.url), 'utf8').split(/\s+/)[0];
export const PINS = Object.freeze({ pair: pin('allin2-v1.sha256'), triple: pin('allin3-v1.sha256') });

/** A strategy that is the same for no two classes, actions or nodes in a row, and never 0 or 1. */
export const uneven = (node, i, c) => 1 + ((c * 7 + i * 5 + node.history.length * 3) % 11);
/** Every class does every action as often. */
export const even = () => 1;

/**
 * A result of the lab request `body` (`{ seats, stacksBb, anteBbPercent, payouts, eqr? }`), not solved: `chance(node, action, class)` are the weights of
 * a class's actions. `change(result)` last. Returns { bytes, hash }.
 */
export function craftedResult(body, { chance = uneven, converged = true, abstraction = null, gainTarget = 0.009, change = null } = {}) {
  const request = preflopLabRequest(body);
  const { spec, tables, hash, identity } = labSpecOf(request, { pins: PINS, gainTarget });
  const tree = buildTree(spec, tables);
  const strategy = new Float64Array(tree.edges * C);
  for (const node of tree.nodes) for (let c = 0; c < C; c += 1) {
    const weights = node.actions.map((_, i) => chance(node, i, c));
    const total = weights.reduce((a, b) => a + b, 0);
    weights.forEach((x, i) => { strategy[(node.edge0 + i) * C + c] = x / total; });
  }
  const cells = (x) => new Float64Array(tree.nodes.length * C).fill(x);
  const icm = request.prizes === undefined ? {} : { utility: { kind: 'icm', prizes: [...request.prizes], outcome: spec.utility.outcome },
    icmClip: { cells: 0, clippedMass: 0, clippedShare: 0, correction: 0, flopMass: 0.5, keys: [] } };
  const result = {
    schema: 1, hashes: { spec: hash, tree: tree.hash, sizes: tables.sizesHash, caps: spec.tree.caps.tableHash ?? null, eqr: tables.eqrHash, model: { ...identity }, kernel: 1, lowrank: null },
    iterations: 100, converged, gainTarget, stopReason: converged ? 'converged' : 'maxIterations', gains: Array(body.seats).fill(0.005), ev: Array(body.seats).fill(0),
    abstraction: abstraction ?? ['tree-v2', ...(body.seats > 3 ? ['independent-seats'] : []), `eqr-${tables.eqr.id}-${tables.eqr.status}`, ...(body.seats > 2 ? ['no-equilibrium-guarantee'] : [])],
    nodes: tree.nodes.map((node) => ({ seat: node.seat, history: node.history, actions: [...node.actions] })), ...icm,
    // (chips on a calibrated table, #498 PR-C2: how much of the flops was given up)
    ...(tables.eqr.effects === undefined || request.prizes !== undefined ? {} : { flopFloor: { flopMass: 0.5, flooredMass: 0, flooredShare: 0 } }),
    strategy, ownReach: cells(0.5), cfMass: cells(0.5), classValue: cells(0.25),
  };
  change?.(result);
  return { bytes: encodeResult(result), hash };
}
/** The same, written to a cache folder. */
export function writeCrafted(dir, body, options) {
  const { bytes, hash } = craftedResult(body, options);
  writeCachedResult(hash, bytes, { dir });
  return hash;
}

// A preflop job that answers its start and then says nothing more: a solve that runs for as long as the test wants.
const running = (post) => ({ handle(message) {
  if (message.type === 'preflopStart') post({ id: message.id, ok: true, result: { status: { phase: 'iterating', iteration: 0, maxIterations: 3000, elapsedMs: 1 } }, notices: 0 });
} });
/**
 * Solver children in this process that run either job, as the real child picks it: the preflop one for a `preflopStart`, else the postflop one.
 * `endless`: a preflop solve never ends on its own.
 */
export function eitherJob({ endless = false } = {}) {
  const made = [];
  const createWorker = () => {
    const worker = new EventEmitter();
    const fakes = fakeWorkers();
    let job = null;
    const post = (message, sent) => { const copy = structuredClone(message); setImmediate(() => { if (worker.terminated) return; worker.emit('message', copy); sent?.(); }); };
    Object.assign(worker, {
      posted: [], terminated: false,
      postMessage(message) {
        const copy = structuredClone(message);
        worker.posted.push(copy);
        setImmediate(() => {
          if (worker.terminated) return;
          job ??= copy.type === 'preflopStart' ? (endless ? running(post) : createPreflopJob({ post, createWorker: fakeWorkerFactory() }))
            : createLabJob({ post, makeSolve: async (spec, resources) => createLabSolve(spec, { ...resources, createWorker: fakes.createWorker }) });
          job.handle(copy);
        });
      },
      async terminate() { worker.terminated = true; setImmediate(() => worker.emit('exit', 1)); return 1; },
      unref() {},
      types: () => worker.posted.map(({ type }) => type),
    });
    made.push(worker);
    return worker;
  };
  return { createWorker, made };
}
