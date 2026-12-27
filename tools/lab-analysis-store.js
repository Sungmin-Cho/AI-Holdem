// Where the analysis of a finished tournament is kept (#545): `<store>/.training/solver/analysis/v1/<gameId>.json`, one document
// per game, made and checked by training/solver/analysis-record.js. Only the lab service reads and writes it, and it writes
// inside the drill lock. No score, goal, spaced review, learning-effect evaluation or play report reads it: it can be
// deleted at any time, and an older build does not know it.
import path from 'node:path';
import { documentState, documentText } from '../training/solver/analysis-record.js';
import { ensureDir, openContained, writeContained } from './training-store.js';

export const ANALYSIS_SEGMENTS = Object.freeze(['solver', 'analysis', 'v1']);
const READ_BYTES = 8 * 1024 * 1024;
const GAME_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const segmentsOf = (gameId) => {
  if (typeof gameId !== 'string' || !GAME_ID.test(gameId)) throw Object.assign(new Error('not a game id'), { code: 'NOT_FOUND' });
  return [...ANALYSIS_SEGMENTS, `${gameId}.json`];
};

/**
 * What is on record of a game: { state, doc }. `absent`; `ok`, or `outdated` (of other rules), with `doc`; `newer` (a later
 * format); `corrupt` (read whole, and not such a document); `unavailable` (it could not be read: nothing is known of it).
 */
export function readAnalysis(trainingRoot, gameId) {
  let bytes;
  try { bytes = openContained(trainingRoot, segmentsOf(gameId), { maxBytes: READ_BYTES }); } catch (error) {
    if (error?.code === 'NOT_FOUND') throw error;
    return { state: error?.code === 'ENOENT' ? 'absent' : 'unavailable', doc: null };
  }
  let doc;
  try { doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return { state: 'corrupt', doc: null }; }
  const state = documentState(doc, gameId);
  return { state, doc: state === 'ok' || state === 'outdated' ? doc : null };
}

/** Puts a game's document in the place of the one that is there. Called with the drill lock held. */
export function writeAnalysis(trainingRoot, document) {
  const segments = segmentsOf(document.gameId);
  const text = documentText(document);
  for (let depth = 0; depth < segments.length; depth += 1) ensureDir(path.join(trainingRoot, ...segments.slice(0, depth)));
  writeContained(trainingRoot, segments, text, { mode: 'replace' });
}
