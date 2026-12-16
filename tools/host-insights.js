// Host-only learning aids for the app server (learning calibration D13). Each
// reads committed session files and projects a closed set of public fields:
// - hud: the engine's cumulative public-observation counts, the same numbers
//   the AI players receive, so the host plays with no less information, and a
//   tournament's placements, prizes and ICM equities (issue 406);
// - report: deterministic process checks over the host's completed hands, and the
//   host's ICM equity before and after each in a tournament with placements;
// - reveal: each AI's configured style, only once the final review is out.
// Participant and spectator routes never call these.
import { aggressionFactor, preflopRates } from '../engine/views.js';
import { HOST_ID, isHumanSeat, seatLabel } from '../shared/seat-roles.js';
import { recordOfGameHolds, replayRecord, rulesOfRecord } from '../shared/hand-replay.js';
import { handEquities, placementsOf, standingsOf } from '../shared/tournament-equity.js';
import { gameCheckLinesKo, mergeGameSummaries, summarizeGame } from '../training/play-report.js';
import { toProcessReview } from '../training/process-review.js';
import { decisionFacts, detectorLinesKo, processDetectors } from './review-facts.js';
import { openContained } from './training-store.js';

const STATE_MAX = 2 * 1024 * 1024;
const HAND_MAX = 2 * 1024 * 1024;
const MAX_HANDS = 1000;
// The table keeps the replays of its newest 200 hands (HAND_REPLAY_KEEP, server/server.js).
const REPLAYED_HANDS = 200;
export const REVEAL_PHASES = Object.freeze(new Set(['review_published', 'done']));

const finite = (value) => (Number.isFinite(value) ? value : 0);
const nameOf = (seat) => (isHumanSeat(seat) ? seatLabel(seat) : seat.name ?? seat.playerId);

export function hudFromState(state) {
  const seats = Array.isArray(state?.seats) ? state.seats : [];
  const tournament = standingsOf(state);
  return {
    schemaVersion: 1,
    handNo: Number.isSafeInteger(state?.handNo) ? state.handNo : 0,
    players: seats.map((seat) => {
      const raw = state.stats?.[seat.playerId] ?? {};
      const rates = preflopRates(raw);
      return {
        playerId: seat.playerId,
        name: nameOf(seat),
        sample: Number.isSafeInteger(raw.hands) ? raw.hands : 0,
        vpip: finite(rates.vpip),
        pfr: finite(rates.pfr),
        af: finite(aggressionFactor(raw)),
      };
    }),
    ...(tournament ? { tournament } : {}),
  };
}

// One game's play-report checks (short-stack entries, open limps, closed-decision
// price comparisons), kept per completed hand: a finished hand never changes, so a
// new hand costs one hand's work however long the game is. The reducer sees only
// the host's own view of each hand (the replay projection and the host's snapshots).
const handChecks = { key: null, byHand: new Map() };

export function gameChecksOf(records, { seats = [], reveal = 'showdown', key = '' } = {}) {
  if (handChecks.key !== key) { handChecks.key = key; handChecks.byHand = new Map(); }
  const humanIds = seats.filter((seat) => isHumanSeat(seat)).map((seat) => seat.playerId);
  if (!humanIds.includes('user')) humanIds.push('user');
  const summaries = [];
  for (const record of records) {
    const handNo = record?.handNo;
    if (!Number.isSafeInteger(handNo)) continue;
    // A hand's checks hold for the record they were made from: a restored record (another
    // ante, another hand) under the same game is checked again.
    let signature;
    try { signature = JSON.stringify(record); } catch { continue; }
    let summary = handChecks.byHand.get(handNo);
    if (summary?.signature !== signature) {
      try {
        summary = { signature, checks: summarizeGame({}, [{ replay: replayRecord(record, { reveal, humanIds }), decisions: toProcessReview(record).decisions }],
          { dataset: null, factsOf: decisionFacts, checksOnly: true }) };
      } catch {
        continue;
      }
      handChecks.byHand.set(handNo, summary);
    }
    summaries.push(summary.checks);
  }
  return mergeGameSummaries(summaries);
}

export function reportFromRecords(records, context) {
  const found = processDetectors(records);
  let extra = [];
  if (context) {
    try { extra = gameCheckLinesKo(gameChecksOf(records, context)); } catch { extra = []; }
  }
  return {
    schemaVersion: 1,
    hands: records.length,
    decisions: found.decisions,
    checks: [...detectorLinesKo(found), ...extra],
    biggestLosses: found.biggestLosses.map(({ handNo, lost }) => ({ handNo, lost })),
  };
}

export function revealFromPlayers(players) {
  return {
    schemaVersion: 1,
    players: (Array.isArray(players) ? players : [])
      .filter((player) => player && !isHumanSeat(player))
      .map((player) => ({
        playerId: player.playerId,
        name: player.name ?? player.playerId,
        archetype: typeof player.archetype === 'string' ? player.archetype : null,
      })),
  };
}

const readJson = (sessionDir, segments, maxBytes) => JSON.parse(openContained(sessionDir, segments, { maxBytes }).toString('utf8'));

export function readHud(sessionDir) {
  return hudFromState(readJson(sessionDir, ['state.json'], STATE_MAX));
}

// The host's prize equity over each hand it was dealt in whose replay the table keeps (issue
// 406): public stacks and the payout structure alone, from the record the replay is made from
// (`recordOf`). Each row names its stacks, so that a reader can tell it is the replay it shows. A
// hand whose stacks cannot be read has none.
function hostEquities(state, completed, recordOf) {
  const tournament = placementsOf(state);
  if (!tournament) return {};
  const equity = [];
  // Past the safe integers a hand number does not count on: no such game was played.
  if (!Number.isSafeInteger(completed)) return { equity };
  for (let handNo = Math.max(1, completed - REPLAYED_HANDS + 1); handNo <= completed; handNo += 1) {
    const record = recordOf(handNo);
    if (record?.handNo !== handNo) continue;
    try {
      const { start, end } = handEquities(tournament.payouts, record);
      if (Object.hasOwn(start, HOST_ID)) equity.push({ handNo, start: start[HOST_ID], end: end[HOST_ID], startStacks: record.startStacks, endStacks: record.endStacks });
    } catch { /* no equity for this hand */ }
  }
  return { equity };
}

// Completed hands only: the archive files, plus the last hand while its archive
// is still pending. A missing or unreadable hand is skipped and counted.
export function readReport(sessionDir) {
  const state = readJson(sessionDir, ['state.json'], STATE_MAX);
  const completed = state.lastHand?.handNo ?? Math.max(0, (state.handNo ?? 0) - 1);
  const records = [];
  let unreadable = 0;
  // Issue 406: a hand is counted as one of this game's only through the record allow-list
  // and under the game's rules (its ante, or none); any other is unreadable.
  const ownHand = (record) => {
    try {
      rulesOfRecord(record);
    } catch {
      return false;
    }
    return recordOfGameHolds(state.config, record);
  };
  const archived = new Map();
  const archiveOf = (handNo) => {
    if (!archived.has(handNo)) {
      let record;
      try { record = readJson(sessionDir, ['hands', `hand-${String(handNo).padStart(4, '0')}.json`], HAND_MAX); } catch { /* undefined: no file to read */ }
      archived.set(handNo, record);
    }
    return archived.get(handNo);
  };
  const lastHandOf = (handNo) => (state.lastHand?.handNo === handNo ? state.lastHand : null);
  for (let handNo = 1; handNo <= Math.min(completed, MAX_HANDS); handNo += 1) {
    // Only a file that cannot be read gives way to the state's last hand, not one that says null.
    const filed = archiveOf(handNo);
    const record = filed === undefined ? lastHandOf(handNo) : filed;
    if (record && ownHand(record)) records.push(record);
    else unreadable += 1;
  }
  return { ...reportFromRecords(records, {
    seats: Array.isArray(state?.seats) ? state.seats : [],
    reveal: state?.config?.replayReveal === 'all' ? 'all' : 'showdown',
    key: `${sessionDir}\u0000${typeof state?.sessionToken === 'string' ? state.sessionToken : ''}`,
  }), ...hostEquities(state, completed, (handNo) => {
    const record = lastHandOf(handNo) ?? archiveOf(handNo);
    return record && ownHand(record) ? record : null;
  }), unreadable };
}

export function readReveal(sessionDir, phase) {
  if (!REVEAL_PHASES.has(phase)) {
    const error = new Error('the final review is not published yet');
    error.code = 'REVEAL_NOT_READY';
    throw error;
  }
  return revealFromPlayers(readJson(sessionDir, ['players.json'], STATE_MAX));
}
