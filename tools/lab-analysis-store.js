// Where the analysis of a finished tournament is kept (#545): `<store>/.training/solver/analysis/v1/<gameId>.json`, one document
// per game, made and checked by training/solver/analysis-record.js. Only the lab service reads and writes it, and it writes
// inside the drill lock. No score, goal, spaced review, learning-effect evaluation or play report reads it: it can be
// deleted at any time, and an older build does not know it.
import fs from 'node:fs';
import path from 'node:path';
import { documentState, documentText } from '../training/solver/analysis-record.js';
import { ensureDir, openContained, writeContained } from './training-store.js';

export const ANALYSIS_SEGMENTS = Object.freeze(['solver', 'analysis', 'v1']);
const READ_BYTES = 8 * 1024 * 1024;
// What is read when every record is: this many files, and this many bytes of them together.
export const ANALYSES_LIMITS = Object.freeze({ files: 200, bytes: 64 * 1024 * 1024 });
const GAME_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const segmentsOf = (gameId) => {
  if (typeof gameId !== 'string' || !GAME_ID.test(gameId)) throw Object.assign(new Error('not a game id'), { code: 'NOT_FOUND' });
  return [...ANALYSIS_SEGMENTS, `${gameId}.json`];
};

// One look at a game's record: its state and document (below), how many bytes were read, and whether it was refused for its size.
function look(trainingRoot, gameId, maxBytes) {
  let bytes;
  try { bytes = openContained(trainingRoot, segmentsOf(gameId), { maxBytes }); } catch (error) {
    if (error?.code === 'NOT_FOUND') throw error;
    return { state: error?.code === 'ENOENT' ? 'absent' : 'unavailable', doc: null, size: 0, over: error?.code === 'TOO_LARGE' };
  }
  const read = { size: bytes.length, over: false };
  let doc;
  try { doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return { state: 'corrupt', doc: null, ...read }; }
  const state = documentState(doc, gameId);
  return { state, doc: state === 'ok' || state === 'outdated' ? doc : null, ...read };
}

/**
 * What is on record of a game: { state, doc }. `absent`; `ok`, or `outdated` (of other rules), with `doc`; `newer` (a later
 * format); `corrupt` (read whole, and not such a document); `unavailable` (it could not be read: nothing is known of it).
 */
export function readAnalysis(trainingRoot, gameId) {
  const { state, doc } = look(trainingRoot, gameId, READ_BYTES);
  return { state, doc };
}

/**
 * The records of every game, in the order of their names: `{ read: [{ gameId, state, doc }], unread }`, with `doc` where the
 * state is `ok` alone. It stops at the first one that the bytes left do not hold, or after so many files: that one and the rest
 * are `unread`. `pause` is waited for after each file; what it throws ends the reading. A folder that is there and cannot be
 * listed is UNAVAILABLE, not an empty one.
 */
export async function readAnalyses(trainingRoot, { files, bytes } = ANALYSES_LIMITS, pause = async () => {}) {
  const folder = path.join(trainingRoot, ...ANALYSIS_SEGMENTS);
  let names;
  try { names = fs.readdirSync(folder); } catch (error) {
    if (error?.code === 'ENOENT') return { read: [], unread: 0 };
    throw Object.assign(new Error('the records cannot be listed', { cause: error }), { code: 'UNAVAILABLE' });
  }
  const ids = names.filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -'.json'.length)).filter((name) => GAME_ID.test(name)).sort();
  // (Whether a file is over the bound of any file, and not only over what is left. One that is gone meanwhile stops nothing.)
  const overAny = (gameId) => { try { return fs.lstatSync(path.join(folder, `${gameId}.json`)).size > READ_BYTES; } catch { return true; } };
  const read = [];
  let left = bytes;
  let at = 0;
  for (; at < ids.length && at < files; at += 1) {
    const gameId = ids[at];
    const { state, doc, size, over } = look(trainingRoot, gameId, Math.min(READ_BYTES, left));
    if (over && left < READ_BYTES && !overAny(gameId)) break;
    left -= size;
    if (state !== 'absent') read.push({ gameId, state, doc: state === 'ok' ? doc : null });
    await pause();
  }
  return { read, unread: ids.length - at };
}

/** Puts a game's document in the place of the one that is there. Called with the drill lock held. */
export function writeAnalysis(trainingRoot, document) {
  const segments = segmentsOf(document.gameId);
  const text = documentText(document);
  for (let depth = 0; depth < segments.length; depth += 1) ensureDir(path.join(trainingRoot, ...segments.slice(0, depth)));
  writeContained(trainingRoot, segments, text, { mode: 'replace' });
}
