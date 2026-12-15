import { listHands, normalizeHand, assertNoSecrets } from './hand-normalizer.js';
import { renderPokerStars } from './pokerstars.js';
import { validateCanonicalHand, warningsFor } from './contracts.js';
import { recordOfGameHolds, rulesOfRecord } from '../shared/hand-replay.js';

export function mergeWarnings(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const row of list ?? []) {
      const key = `${row.handNo}:${row.exportStatus}:${row.reason ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(row);
    }
  }
  return out;
}

export function buildCanonical(gameDir, { exportedAt = '2026-09-01T00:00:00.000Z', evaluationsByHand = {} } = {}) {
  const { state, records } = listHands(gameDir);
  const warnings = [];
  const hands = [];
  // The session header is read from the game's own hands: a restored hand of other rules
  // is neither exported nor described.
  const own = [];
  for (const record of records) {
    // Issue 406: an archived hand is exported as one of this game's only if it was played
    // under the game's rules (its ante, or none).
    if (state && !recordOfGameHolds(state.config, record)) {
      warnings.push({ handNo: record.handNo, exportStatus: 'unsupported', reason: 'hand rules do not match the game' });
      continue;
    }
    // A record the allow-list refuses (an unknown rules version, or an ante hand whose own
    // rows and chips do not hold) is neither exported nor described.
    try {
      rulesOfRecord(record);
    } catch {
      warnings.push({ handNo: record.handNo, exportStatus: 'unsupported', reason: 'hand record does not hold under its rules' });
      continue;
    }
    own.push(record);
    const hand = normalizeHand(record, {
      evaluations: evaluationsByHand[record.handNo] ?? [],
    });
    const verdict = validateCanonicalHand(hand);
    if (verdict.exportStatus !== 'ok') {
      warnings.push({
        handNo: hand.handNo,
        exportStatus: verdict.exportStatus,
        reason: verdict.reason,
      });
    }
    if (verdict.exportStatus === 'unsupported') continue;
    hands.push(hand);
    const warning = warningsFor(hand);
    if (warning) warnings.push({ handNo: hand.handNo, ...warning });
  }
  const payload = {
    schemaVersion: 1,
    exportedAt,
    source: {
      application: 'AI-Holdem',
      repositorySchema: 1,
      gameEpoch: state?.gameEpoch ?? null,
      mode: state?.config?.mode ?? 'tournament',
    },
    session: {
      blinds: own[0]?.blinds ?? state?.config?.blinds0 ?? [25, 50],
      currency: 'PLAY',
      tableSize: Object.keys(own[0]?.startStacks ?? {}).length || (state?.seats?.length ?? 0),
    },
    hands,
    warnings,
  };
  assertNoSecrets(payload);
  return payload;
}

export function buildText(canonical, opts) {
  const rendered = renderPokerStars(canonical, opts);
  return {
    text: rendered.text,
    warnings: mergeWarnings(canonical.warnings, rendered.warnings),
  };
}

// Kept next to the manifest API so the real CLI and programmatic exports share one read-only loader.
export { loadReferenceEvaluations } from './hand-normalizer.js';
