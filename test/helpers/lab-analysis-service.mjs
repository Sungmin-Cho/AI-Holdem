// What the tests of the analysis in the lab service share (#545): solvers and push/fold threads that are told what to say, and a
// lab over a store of its own with a game to analyse. Hands are the engine's; the gate and the store are the real ones.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createLabService } from '../../tools/lab-service.js';
import { GAME, SRP, gameOf, scripted } from './lab-analysis-game.mjs';
import { createOwnedTempDir } from './owned-fixtures.mjs';

export const FILE = `.training/solver/analysis/v1/${GAME}.json`;
export const training = (store, name) => path.join(store, '.training', name);
export const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
export const recorded = (store) => readJson(path.join(store, FILE));
export const states = (rows) => rows.map((row) => `${row.id} ${row.status}${row.reason ? ` ${row.reason}` : ''}${row.cause ? ` ${row.cause}` : ''}`);
export const codeOf = async (promise) => { try { await promise; return null; } catch (error) { return error.code ?? String(error); } };
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const until = async (test, what) => { for (let k = 0; !test(); k += 1) { assert.ok(k < 3000, what); await sleep(10); } };
// A measurement run that is open, and none.
export const measuring = (store) => { fs.mkdirSync(path.join(store, '.training'), { recursive: true });
  fs.writeFileSync(training(store, 'drill-session.json'), JSON.stringify({ sessionId: '11111111-1111-4111-8111-111111111111', mode: 'assessment', queue: [{}], index: 0, answers: [], pending: null })); };
export const measured = (store) => fs.rmSync(training(store, 'drill-session.json'));

export const DONE = Object.freeze({ iteration: 120, revision: 3, running: false, stopped: 'goal', exploitabilityShare: 0.0025 });
/** A solver that is told what to say: it is over at once, or when `finish` is called (`hold`). */
export function stub({ hold = false, dies = false, quiet = null, status = DONE, event = 'done', terminates = true, gap = 0.25, first = {} } = {}) {
  const worker = new EventEmitter();
  worker.posted = [];
  worker.terminated = 0;
  const tell = (message) => worker.emit('message', message);
  worker.finish = () => tell({ event, status });
  // (`quiet`: what it is asked and does not answer until it is told to, `answer`.)
  worker.postMessage = (message) => { worker.posted.push(message); if (message.type === quiet) worker.answer = () => answered(message); else answered(message); };
  const answered = (message) => {
    if (message.type === 'start') queueMicrotask(() => { tell({ id: message.id, ok: true, result: { status: { iteration: 0, revision: 0, running: true, ...first } } }); if (!hold) setImmediate(worker.finish); });
    if (message.type === 'grade' && dies) queueMicrotask(() => tell({ event: 'failed', status }));
    if (message.type === 'grade') queueMicrotask(() => tell({ id: message.id, ok: true, result: { status, grade: { comparable: true, gap, exact: { gapShare: gap / 10, gap }, action: message.action, bestAction: 1, alternatives: 3, frequency: 0.25, best: 2, outside: false,
      node: { actions: [{ kind: 'check', to: null }, { kind: 'bet', to: 3 }, { kind: 'bet', to: 9 }], hand: { ev: [2 - gap, 2, 2 - gap], range: 'SECRET' } } } } }));
  };
  worker.terminate = () => { worker.terminated += 1; return terminates ? Promise.resolve() : Promise.reject(new Error('it stays')); };
  worker.unref = () => {};
  return worker;
}

/** A push/fold thread that is told what to do: it is over at once unless it `hangs`, and answers unless it is `mute`. */
export function thread({ starts = true, breaks = false, dies = false, hangs = false, mute = false, terminates = true } = {}) {
  const worker = new EventEmitter();
  worker.terminated = 0;
  worker.asked = [];
  worker.postMessage = ({ id, type }) => queueMicrotask(() => {
    worker.asked.push(type);
    if (type === 'start') {
      worker.emit('message', starts ? { id, ok: true, result: { progress: { phase: 'running' } } } : { id, ok: false, code: 'LAB_FAILED', message: 'no' });
      if (starts && !hangs) setImmediate(() => worker.emit('message', breaks ? { event: 'failed' } : { event: 'done', progress: { phase: 'done' }, result: {} }));
    }
    if (type === 'grid' && dies) worker.emit('message', { event: 'failed' });
    if (type === 'grid' && !mute) worker.emit('message', { id, ok: true, result: { grid: { accurate: true, refused: null, lossBb: 0.5, marginBb: 0.5, best: 1, compared: 2, frequency: 0.1, maxGainBb: 0.005, iterations: 50,
      model: { kind: 'exact', maxIn: 2, tables: { pair: 'a'.repeat(64) } } } } });
  });
  worker.stays = !terminates;
  worker.terminate = () => { worker.terminated += 1; return worker.stays ? Promise.reject(new Error('it stays')) : Promise.resolve(); };
  worker.unref = () => {};
  return worker;
}

let srp = null;
// What a game without prizes for more than the winner was played for, and one with them (its hands are the engine's own of it).
export const TERMS = Object.freeze({ payouts: { presetId: 'winner-take-all', shares: [10000] }, ante: null, result: { place: 1, placeTo: 1 } });
export const SNG = Object.freeze({ payouts: { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] }, ante: null, result: { place: 2, placeTo: 3 } });
export const paidFor = (hands, places = 3) => hands.map((hand) => ({ ...hand, decisions: hand.decisions.map((decision) => ({ ...decision, paidPlaces: places })) }));
/** A lab with a game to analyse. `solvers`: how each solver made is to behave, in turn (the last one again and again). */
export async function lab(t, { hands = null, meta = {}, terms = TERMS, solvers = [{}], store = createOwnedTempDir('lab-analysis-service'), ...options } = {}) {
  srp ??= (await scripted([SRP]))[0];
  const game = gameOf(hands ?? [srp], meta);
  const workers = [];
  const service = createLabService({ storeDir: store, readGame: async () => structuredClone(game), readTerms: async () => structuredClone(terms), threads: () => 2, memory: () => 2 ** 40,
    createWorker: () => { const worker = stub(solvers[Math.min(workers.length, solvers.length - 1)]); workers.push(worker); return worker; }, ...options });
  t.after(() => service.dispose());
  const start = async (extra = {}) => (await service.analysisStart({ gameId: GAME, ...extra }, () => {})).run;
  // (A run that is not over in time says how far it was: slow and stuck do not look alike.)
  const over = async (run, within = 60_000) => { let last = run; const until = Date.now() + within; while (last.state === 'running') { assert.ok(Date.now() < until, `the run ends within ${within} ms: ${JSON.stringify(last)}`); await sleep(10); ({ run: last } = await service.analysisRun(run.id, () => {})); } return last; };
  return { store, service, workers, game, start, over };
}
