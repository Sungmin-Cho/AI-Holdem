#!/usr/bin/env node
import { withActionGate, retryControlWrite, readActionGatePaused } from '../tools/session-control.js';
import { verifyHintPublication } from '../tools/hint-proof.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SPECTATOR_ID, viewerRole, spectatorAudience } from '../shared/viewer-access.js';
import { prepareViewerProjection, restoreViewerProjection, currentTerminalView } from './viewer-projection.js';
import {
  trimHandLog,
  canonicalHandReplayJson,
  collectPrivateLiterals,
  emptyPrivateLiteralsAllowed,
  gameEpochOf,
  HOST_ID,
  humanIdsOf,
  validateActionAck,
  legacyExplanationAnnotation,
  MAX_PUBLISH_BODY_BYTES,
  MAX_PUBLISH_ID,
  legacyTrainingPayloadSha256,
  materializeHandReplay,
  payloadSha256,
  publicProofId,
  validateCoachDecisions,
  projectForSeat,
  projectTrainingAnnotation,
  projectTrainingSummary,
  textLeaksPrivate,
  validateHandReplayTrigger,
  validatePrivateEngineState,
  validatePrivateRecord,
  validateViewsAgainstEngine,
  validateTurnDeadline,
  validateResultHold,
  validateLevelClock,
  validateEventsAgainstEngine,
  validateMessages,
  assertHostText,
  hostAnnotationLeaks,
  hostCoachLeaks,
  hostReviewText,
  sessionHasParticipants,
  participantSessionOf,
  rosterListOf,
  usableRosterOf,
  nextDecisionFromViews,
} from '../publish-contract.js';

export { projectForSeat };
import { openContained } from '../tools/training-store.js';
import { createActionReceiptStore, createRelayRootOwner, writeRelayJsonAtomic } from './action-receipts.js';
import { recordPersistFailure, recordRenameRetries } from './relay-diagnostics.js';

const MAX_BODY = MAX_PUBLISH_BODY_BYTES;
const HAND_REPLAY_KEEP = 200;
const PARTICIPANT_FRAME_KEEP = 200;
const HISTORY_BUDGET_BYTES = 1024 * 1024;
// 서버가 읽기 전용 보안 술어로만 여는 세션 파일들. 엔진은 원자적 rename으로 쓰므로
// 부분 읽기는 없고, 이 상한을 넘는 파일은 읽기 실패(=fail-closed)로 다룬다.
const SECURITY_READ_MAX_BYTES = 4 * 1024 * 1024;
const HAND_FILE_RE = /^hand-(\d{4,})\.json$/;
const HEARTBEAT_MS = 15_000;
const KEEP_ALIVE_MS = 120_000;
const HEADERS_MS = 125_000;
const DEFAULT_WAIT_MS = 25_000;
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const SHARED_REFERENCE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'shared', 'reference.js');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};


function sendJson(res, status, obj) {
  if (res.writableEnded || res.headersSent) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

function tokensEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

function emptyState() {
  return {
    revision: 0,
    view: null,
    log: [],
    coach: [],
    training: [],
    trainingAnnotations: Object.create(null),
    review: undefined,
    publishId: undefined,
    history: [],
    handReplays: Object.create(null),
    views: undefined,
    decision: null,
    turnDeadline: null,
    resultHold: null,
    levelClock: null,
    spectatorView: null,
    projectionAnchor: null,
  };
}

function annotationsToArray(map) {
  const out = [];
  for (const fields of Object.values(map ?? {})) {
    for (const row of Object.values(fields ?? {})) {
      out.push({
        evaluationId: row.evaluationId,
        payloadSha256: row.payloadSha256,
        field: row.field,
        status: row.status,
        value: row.value,
        valueSha256: row.valueSha256,
      });
    }
  }
  out.sort((a, b) => String(a.evaluationId).localeCompare(String(b.evaluationId))
    || String(a.field).localeCompare(String(b.field)));
  return out;
}

function persistedAnnotationCandidates(raw, split) {
  const candidates = [];
  if (Array.isArray(raw)) {
    for (const row of raw) candidates.push({ row, outerId: null, outerField: null });
  } else if (raw && typeof raw === 'object') {
    for (const [outerId, fields] of Object.entries(raw)) {
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
        candidates.push({ row: null, outerId, outerField: null });
        continue;
      }
      for (const [outerField, row] of Object.entries(fields)) {
        candidates.push({ row, outerId, outerField });
      }
    }
  }
  for (const [outerId, fields] of Object.entries(split ?? {})) {
    for (const [outerField, row] of Object.entries(fields ?? {})) {
      candidates.push({ row, outerId, outerField });
    }
  }
  return candidates;
}

function annotationCandidateKeys({ row, outerId, outerField }) {
  const keys = new Set();
  if (typeof outerId === 'string' && typeof outerField === 'string') {
    keys.add(`${outerId}:${outerField}`);
  }
  if (typeof row?.evaluationId === 'string' && typeof row?.field === 'string') {
    keys.add(`${row.evaluationId}:${row.field}`);
  }
  return [...keys];
}

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function replayMarker(handNo, reason) {
  return { handNo, unavailable: true, reason };
}

function isReplayMarker(entry) {
  return Boolean(entry && entry.unavailable === true);
}

function handReplayMap(value) {
  const out = Object.create(null);
  if (!value) return out;
  const entries = Array.isArray(value) ? value.map((entry) => [entry?.handNo, entry]) : Object.entries(value);
  for (const [key, entry] of entries) {
    const handNo = entry?.handNo ?? Number(key);
    if (Number.isInteger(handNo) && handNo >= 1) out[handNo] = entry;
  }
  return out;
}

function handReplayList(map) {
  return Object.values(map ?? {}).sort((a, b) => a.handNo - b.handNo);
}

function trimHandReplays(map) {
  const keys = Object.keys(map).map(Number).sort((a, b) => a - b);
  while (keys.length > HAND_REPLAY_KEEP) delete map[keys.shift()];
  return map;
}

function selectHandRecord(root, engineState, handNo) {
  if (engineState?.lastHand?.handNo === handNo) {
    return { record: engineState.lastHand, source: 'lastHand' };
  }
  const name = `hand-${String(handNo).padStart(4, '0')}.json`;
  try {
    return { record: readSecurityJson(root, ['hands', name]), source: 'archive' };
  } catch (error) {
    return { record: null, source: error?.code === 'ENOENT' ? null : 'archive' };
  }
}

function recomputeHandReplay(root, engineState, handNo, assertNoStudyCapability = () => {}) {
  if (!engineState) return replayMarker(handNo, 'REPLAY_UNAVAILABLE');
  const materialized = materializeHandReplay({
    handNo, engineState, ...selectHandRecord(root, engineState, handNo),
  });
  try {
    assertNoStudyCapability(materialized);
    return materialized;
  } catch {
    return replayMarker(handNo, 'REPLAY_UNAVAILABLE');
  }
}

function restoreHandReplays(raw, root, engineState, assertNoStudyCapability = () => {}) {
  const out = Object.create(null);
  for (const [key, entry] of Object.entries(handReplayMap(raw))) {
    const handNo = entry?.handNo ?? Number(key);
    if (!Number.isInteger(handNo) || handNo < 1) continue;
    if (isReplayMarker(entry)) {
      out[handNo] = { handNo, unavailable: true, reason: entry.reason };
      continue;
    }
    const recomputed = recomputeHandReplay(root, engineState, handNo, assertNoStudyCapability);
    if (isReplayMarker(recomputed)) {
      process.stderr.write(`ui-snapshot restore dropped hand replay ${handNo}\n`);
      continue;
    }
    out[handNo] = canonicalHandReplayJson(entry) === canonicalHandReplayJson(recomputed)
      ? entry
      : recomputed;
  }
  return trimHandReplays(out);
}

function readSecurityJson(root, segments) {
  return JSON.parse(
    openContained(root, segments, { maxBytes: SECURITY_READ_MAX_BYTES }).toString('utf8'),
  );
}

function readPlayers(root) {
  try {
    const players = readSecurityJson(root, ['players.json']);
    // #289: the same roster shapes the literal collector accepts, so a session it treats
    // as having participants is never published or restored without their card check.
    if (Array.isArray(players)) return players;
    return Array.isArray(players?.players) ? players.players : [];
  } catch {
    return [];
  }
}

// #292: the roster as participantSessionOf reads it: the list, `undefined` when the file does
// not exist, `null` when it cannot be read or has another shape.
function readRosterState(root) {
  try {
    return rosterListOf(readSecurityJson(root, ['players.json']));
  } catch (error) {
    return error?.code === 'ENOENT' ? undefined : null;
  }
}

// The engine's seats the same way, and the validated state when it could be read.
function readEngineSeatsState(root, expectedSessionToken) {
  let raw;
  try {
    raw = readSecurityJson(root, ['state.json']);
  } catch (error) {
    return { seats: error?.code === 'ENOENT' ? undefined : null, engineState: null };
  }
  try {
    const engineState = validatePrivateEngineState(raw, { expectedSessionToken });
    return { seats: engineState.seats, engineState };
  } catch {
    return { seats: null, engineState: null };
  }
}

// #292: who a publication is for (participantSessionOf). A roster that cannot be read, or that
// the engine's seats contradict, is no proof of a session without participants, so it no
// longer skips their checks. A session with participants is not published without its roster
// (the views are checked against it), nor is one nothing can place. Null means refuse.
function publishRoster(root, token) {
  const roster = readRosterState(root);
  const { seats } = readEngineSeatsState(root, token);
  const session = participantSessionOf({ roster, seats });
  const players = usableRosterOf(roster);
  if (session === 'solo') return { multi: false, players: players ?? [] };
  return session === 'multi' && players ? { multi: true, players } : null;
}

function lookupHandRecord(root, engineState, handNo) {
  if (engineState?.hand && engineState.handNo === handNo) {
    return { ...engineState.hand, handNo, seats: engineState.seats };
  }
  if (engineState?.lastHand?.handNo === handNo) {
    return { ...engineState.lastHand, seats: engineState.seats };
  }
  try {
    const name = `hand-${String(handNo).padStart(4, '0')}.json`;
    const record = readSecurityJson(root, ['hands', name]);
    // #292: only that hand's complete record is judged by; a record missing its holes would
    // read as no hidden card at all.
    validatePrivateRecord(record, name);
    return record.handNo === handNo ? { ...record, seats: engineState?.seats } : null;
  } catch {
    return null;
  }
}

function parseSeat(req, url, players) {
  const raw = req.headers['x-seat'] ?? url.searchParams.get('seat') ?? HOST_ID;
  // This audience requires the private relay token; the public gateway owns it.
  if (raw === SPECTATOR_ID && req.headers['x-seat'] === SPECTATOR_ID) return raw;
  if (!players.length) {
    if (raw !== HOST_ID) {
      const error = new Error('BAD_SEAT');
      error.code = 'BAD_SEAT';
      throw error;
    }
    return HOST_ID;
  }
  const humans = new Set(humanIdsOf(players));
  if (!humans.has(raw)) {
    const error = new Error('BAD_SEAT');
    error.code = 'BAD_SEAT';
    throw error;
  }
  return raw;
}

function trimHistoryBudget(history) {
  let bytes = Buffer.byteLength(JSON.stringify(history));
  while (history.length > 1 && bytes > HISTORY_BUDGET_BYTES) {
    history.shift();
    bytes = Buffer.byteLength(JSON.stringify(history));
  }
  return history;
}

// 위조된 POST로는 바꿀 수 없는 유일한 진실. 부재·symlink·파싱 실패·타입 불일치는
// 전부 "아직 끝나지 않았다"로 읽는다(fail-closed).
function engineGameOver(root, expectedSessionToken) {
  try {
    return validatePrivateEngineState(
      readSecurityJson(root, ['state.json']),
      { expectedSessionToken },
    ).gameOver === true;
  } catch {
    return false;
  }
}

/**
 * 세션 전 핸드의 미공개 상대 카드 **합집합**과 비공개 정책 값을 매 호출마다 다시 읽는다.
 * 게시자가 주장하는 handNo·machine item으로 핸드를 고르지 않으며(같은 POST에서 위조
 * 가능하다) 캐시하지도 않는다 — `hands/`는 그대로인 채 `state.json`의 진행 중 핸드나
 * `players.json`만 바뀌는 갱신을 놓치기 때문이다. 자료를 하나라도 읽지 못하거나 수집
 * 결과가 0건이면 throw한다(호출자가 fail-closed로 거부한다). 단 AI 좌석이 없는 세션의
 * 0건은 검증된 입력의 정당한 답이므로 빈 목록을 돌려준다(#289, emptyPrivateLiteralsAllowed).
 */
function collectDenyLiterals(root, expectedSessionToken) {
  const players = readSecurityJson(root, ['players.json']);
  const engineState = readSecurityJson(root, ['state.json']);
  validatePrivateEngineState(engineState, { expectedSessionToken });
  const records = [];
  if (engineState?.hand) records.push({ ...engineState.hand, handNo: engineState.handNo });
  if (engineState?.lastHand) records.push(engineState.lastHand);

  const names = fs.readdirSync(path.join(root, 'hands'));
  if (!names.some((entry) => HAND_FILE_RE.test(entry))) {
    throw coded('HAND_ARCHIVE_MISSING', '보안 술어에 필요한 hand archive가 없습니다.');
  }
  const archives = names.flatMap((name) => {
    const match = HAND_FILE_RE.exec(name);
    if (!match) return [];
    const handNo = Number(match[1]);
    if (!Number.isSafeInteger(handNo) || handNo < 1
      || `hand-${String(handNo).padStart(4, '0')}.json` !== name) {
      throw coded('HAND_ARCHIVE_INVALID', `${name}은 canonical hand archive 이름이 아닙니다.`);
    }
    return [{ name, handNo }];
  }).sort((left, right) => left.handNo - right.handNo);
  const archived = new Set();
  for (const { name, handNo } of archives) {
    if (archived.has(handNo)) throw coded('HAND_ARCHIVE_INVALID', `${name}의 handNo가 중복됩니다.`);
    const record = readSecurityJson(root, ['hands', name]);
    if (record?.handNo !== handNo) {
      throw coded('HAND_ARCHIVE_INVALID', `${name}의 handNo가 파일명과 다릅니다.`);
    }
    records.push(record);
    archived.add(handNo);
  }
  // lastHandNo 자체가 비정상적으로 커도 그 수만큼 루프하지 않는다. 실제 파일 수와
  // 정렬된 번호를 한 번 대조해 빠진 archive를 fail-closed로 찾는다.
  const lastHandNo = engineState?.lastHand?.handNo;
  if (Number.isInteger(lastHandNo)) {
    if (archives.length !== lastHandNo
      || archives.some(({ handNo }, index) => handNo !== index + 1)) {
      throw coded('HAND_ARCHIVE_MISSING', '완료된 hand archive 연속성이 깨졌습니다.');
    }
  }

  const literals = collectPrivateLiterals({ players, engineState, records });
  if (literals.length === 0 && !emptyPrivateLiteralsAllowed({ players, engineState })) {
    throw coded('DENY_LITERALS_EMPTY', 'deny literal 목록이 비어 있습니다.');
  }
  return literals;
}

function legacyDigestAuthorized(item, projected, {
  allowUnmappedLegacy = false,
  legacyOldToNew = null,
} = {}) {
  if (!Object.hasOwn(item, 'explanation')
    || item.payloadSha256 !== legacyTrainingPayloadSha256(item)) return false;
  return allowUnmappedLegacy
    || legacyOldToNew?.[item.payloadSha256] === projected.payloadSha256;
}

function storedTrainingDigestMatches(item, projected, legacyProvenance = {}) {
  if (typeof item?.payloadSha256 !== 'string') return false;
  return item.payloadSha256 === projected.payloadSha256
    || legacyDigestAuthorized(item, projected, legacyProvenance);
}

function migrateLoadedTraining(rawTraining, { legacyProvenance = {} } = {}) {
  const byId = new Map();
  const split = Object.create(null);
  let dropped = 0;
  const rows = Array.isArray(rawTraining) ? rawTraining : [];
  const idCounts = new Map();
  for (const item of rows) {
    if (typeof item?.evaluationId !== 'string') continue;
    idCounts.set(item.evaluationId, (idCounts.get(item.evaluationId) ?? 0) + 1);
  }
  for (const item of rows) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      dropped += 1;
      continue;
    }
    if (typeof item.evaluationId === 'string' && idCounts.get(item.evaluationId) > 1) {
      dropped += 1;
      continue;
    }
    const explanation = item.explanation;
    const rest = { ...item };
    delete rest.explanation;
    let projected;
    try {
      projected = projectTrainingSummary(rest);
    } catch {
      dropped += 1;
      continue;
    }
    if (!storedTrainingDigestMatches(item, projected, legacyProvenance)) {
      dropped += 1;
      continue;
    }
    byId.set(projected.evaluationId, projected);
    if (legacyDigestAuthorized(item, projected, legacyProvenance)) {
      const legacy = legacyExplanationAnnotation(explanation);
      if (legacy) {
        const ann = projectTrainingAnnotation({
          evaluationId: projected.evaluationId,
          payloadSha256: projected.payloadSha256,
          field: 'explanation',
          status: legacy.status,
          value: legacy.value,
        });
        split[ann.evaluationId] = split[ann.evaluationId] ?? Object.create(null);
        split[ann.evaluationId].explanation = ann;
      } else if (explanation !== null && typeof explanation !== 'string') {
        dropped += 1;
      }
    }
  }
  return { training: [...byId.values()], split, dropped };
}

// 복원은 live merge와 같은 다섯 술어를 통과한 항목만 남긴다: ① 투영 성공 + 저장된
// `valueSha256`이 재계산값과 일치 ② `payloadSha256`이 존재하고 복원된 machine item과
// 일치 ③ 최종 상태에 같은 digest로 존재(set-once) ④ explanation은 deny-literal
// ⑤ exploit은 엔진 `gameOver`. 하나라도 어긋나면 드롭한다.
function restoreAnnotationRow(row, { machine, literals, gate, hostTextLeaks = () => false }) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  if (!machine) return null;
  let projected;
  try {
    projected = projectTrainingAnnotation(row);
  } catch {
    return null;
  }
  if (typeof row.valueSha256 !== 'string' || row.valueSha256 !== projected.valueSha256) return null;
  if (typeof projected.payloadSha256 !== 'string'
    || projected.payloadSha256 !== machine.payloadSha256) {
    return null;
  }
  if (projected.field === 'explanation') {
    if (!literals || textLeaksPrivate(projected.value, literals) || hostTextLeaks(projected)) return null;
  }
  if (projected.field === 'exploit' && !gate.gameOver) return null;
  return projected;
}

// #289: in a multiplayer session a restored explanation meets the live publish rule for
// other participants' hidden cards (assertHostText). Unreadable material drops them all.
// #290: so does a restored coach note. A roster that cannot be read is no proof of a
// session without participants: the engine's seats decide.
function restoredHostTextGate(gameDir, expectedSessionToken) {
  // `lookup` is null for a session without participants; `settled` is false when the
  // material could not be read, so a caller that keeps the reading reads it again.
  const open = { annotation: () => false, coach: () => false, lookup: null, settled: true };
  const closed = { annotation: () => true, coach: () => true, lookup: () => null, settled: false };
  // #292: the same reading as the live relay (participantSessionOf). Neither file existing
  // names no participant anywhere, and the live relay treats that directory as solo too.
  const roster = readRosterState(gameDir);
  const { seats, engineState } = readEngineSeatsState(gameDir, expectedSessionToken);
  const session = participantSessionOf({ roster, seats });
  if (session === 'solo') return open;
  if (session === 'unknown' || !engineState) return closed;
  // One load reads each hand's record once, however many restored rows name it.
  const records = new Map();
  const lookup = (handNo) => {
    if (!records.has(handNo)) records.set(handNo, lookupHandRecord(gameDir, engineState, handNo));
    return records.get(handNo);
  };
  return {
    annotation: (row) => hostAnnotationLeaks(row, lookup), coach: (note) => hostCoachLeaks(note, lookup), lookup, settled: true,
  };
}

// #292: what a host is shown of a review (hostReviewText): in a session with participants, or
// one that cannot be placed, an old coach summary is withheld whole; the stored text is kept as
// published. A session without participants is shown its review as it is. The reading is made
// when a review is first shown and kept; one that could not be read is read again next time.
function hostReviewView(gameDir, expectedSessionToken) {
  const shown = new Map();
  let gate = null;
  return (review) => {
    if (typeof review !== 'string') return review;
    if (shown.has(review)) return shown.get(review);
    if (!gate?.settled) gate = restoredHostTextGate(gameDir, expectedSessionToken);
    const text = gate.lookup === null ? review : hostReviewText(review);
    if (gate.settled) shown.set(review, text);
    return text;
  };
}

function restoreHistory(rawHistory, context) {
  const restored = [];
  let dropped = 0;
  for (const entry of Array.isArray(rawHistory) ? rawHistory : []) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      dropped += 1;
      continue;
    }
    const source = entry.payload;
    const payload = source && typeof source === 'object' && !Array.isArray(source)
      ? { ...source }
      : {};
    if ('training' in payload) {
      const itemsById = new Map();
      const historyTraining = Array.isArray(payload.training) ? payload.training : [];
      const historyIdCounts = new Map();
      for (const item of historyTraining) {
        if (typeof item?.evaluationId !== 'string') continue;
        historyIdCounts.set(item.evaluationId, (historyIdCounts.get(item.evaluationId) ?? 0) + 1);
      }
      for (const item of historyTraining) {
        if (typeof item?.evaluationId === 'string' && historyIdCounts.get(item.evaluationId) > 1) {
          dropped += 1;
          continue;
        }
        let projected;
        try {
          projected = projectTrainingSummary(item);
        } catch {
          dropped += 1;
          continue;
        }
        const machine = context.machineById.get(projected.evaluationId);
        if (!storedTrainingDigestMatches(item, projected, context.legacyProvenance)
          || !machine
          || machine.payloadSha256 !== projected.payloadSha256) {
          dropped += 1;
          continue;
        }
        itemsById.set(projected.evaluationId, projected);
      }
      const items = [...itemsById.values()];
      if (items.length) payload.training = items;
      else delete payload.training;
    }
    if ('trainingAnnotations' in payload) {
      const rowsByKey = new Map();
      const historyAnnotations = Array.isArray(payload.trainingAnnotations)
        ? payload.trainingAnnotations
        : [];
      const historyAnnotationCounts = new Map();
      for (const row of historyAnnotations) {
        if (typeof row?.evaluationId !== 'string' || typeof row?.field !== 'string') continue;
        const key = `${row.evaluationId}:${row.field}`;
        historyAnnotationCounts.set(key, (historyAnnotationCounts.get(key) ?? 0) + 1);
      }
      for (const row of historyAnnotations) {
        const rawKey = typeof row?.evaluationId === 'string' && typeof row?.field === 'string'
          ? `${row.evaluationId}:${row.field}`
          : null;
        if (rawKey && historyAnnotationCounts.get(rawKey) > 1) {
          dropped += 1;
          continue;
        }
        const machine = context.machineById.get(row?.evaluationId);
        const projected = restoreAnnotationRow(row, { ...context, machine });
        const settled = projected
          ? context.annotations[projected.evaluationId]?.[projected.field]
          : null;
        if (!projected || !settled || settled.valueSha256 !== projected.valueSha256) {
          dropped += 1;
          continue;
        }
        const key = `${projected.evaluationId}:${projected.field}`;
        rowsByKey.set(key, projected);
      }
      const rows = [...rowsByKey.values()];
      if (rows.length) payload.trainingAnnotations = rows;
      else delete payload.trainingAnnotations;
    }
    // #290: no reader proves anything from a history's coach notes (the coach reads only the
    // snapshot's own), so one the host must not see leaves the history for good, unlike the
    // snapshot's own notes, which are kept as published and only withheld.
    if (Array.isArray(payload.coach)) {
      const notes = payload.coach.filter((note) => !context.coachLeaks(note));
      dropped += payload.coach.length - notes.length;
      if (notes.length) payload.coach = notes;
      else delete payload.coach;
    }
    if ('handReplays' in payload) {
      const rows = handReplayList(restoreHandReplays(
        payload.handReplays, context.root, context.engineState, context.assertNoStudyCapability,
      ));
      if (rows.length) payload.handReplays = rows;
      else delete payload.handReplays;
    }
    delete payload.views;
    // The terminal frame of a game ended inside a hand before issue 426 holds the same short stacks.
    if (payload.view) payload.view = currentTerminalView(context.engineState, payload.view);
    restored.push({ revision: Number(entry.revision) || 0, at: entry.at, payload });
  }
  return { history: restored, dropped };
}

function legacyTrainingProvenance(gameDir) {
  try {
    const authority = readSecurityJson(gameDir, ['training', '.training-authority.json']);
    if (authority?.schemaVersion === 1) return { allowUnmappedLegacy: true, legacyOldToNew: null };
    if (authority?.schemaVersion !== 2) return {};
    const marker = readSecurityJson(gameDir, ['training', '.migration-v2.json']);
    if (!['session-done', 'complete'].includes(marker?.status)) return {};
    const map = readSecurityJson(gameDir, ['training', '.digest-map-v2.json']);
    if (map?.schemaVersion !== 1 || !map.oldToNew || typeof map.oldToNew !== 'object'
      || Array.isArray(map.oldToNew) || !map.byEvaluationId
      || typeof map.byEvaluationId !== 'object' || Array.isArray(map.byEvaluationId)
      || !authority.items || typeof authority.items !== 'object' || Array.isArray(authority.items)) return {};
    const digest = /^[0-9a-f]{64}$/;
    if (Object.entries(map.oldToNew).some(([oldValue, newValue]) => (
      !digest.test(oldValue) || typeof newValue !== 'string' || !digest.test(newValue)
    ))) return {};
    const itemIds = Object.keys(authority.items).sort();
    if (Object.keys(map.byEvaluationId).sort().join('\0') !== itemIds.join('\0')) return {};
    for (const id of itemIds) {
      const item = authority.items[id];
      const mapping = map.byEvaluationId[id];
      if (!item || item.evaluationId !== id || !digest.test(item.payloadSha256)
        || !mapping || !digest.test(mapping.old) || mapping.new !== item.payloadSha256
        || map.oldToNew[mapping.old] !== mapping.new) return {};
    }
    return { allowUnmappedLegacy: false, legacyOldToNew: map.oldToNew };
  } catch {
    return {};
  }
}

export function loadUiState(gameDir, expectedSessionToken, assertRaw = () => {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(gameDir, 'ui-snapshot.json'), 'utf8'));
    assertRaw(raw);
    const legacyProvenance = legacyTrainingProvenance(gameDir);
    const migrated = migrateLoadedTraining(raw.training, { legacyProvenance });
    const machineById = new Map(migrated.training.map((row) => [row.evaluationId, row]));

    // 보안 자료는 이 로드에서 한 번 읽는다. 읽지 못하면 explanation은 전부 드롭한다.
    let literals = null;
    try {
      literals = collectDenyLiterals(gameDir, expectedSessionToken);
    } catch {
      literals = null;
    }
    const gate = { gameOver: engineGameOver(gameDir, expectedSessionToken) };
    const hostTextGate = restoredHostTextGate(gameDir, expectedSessionToken);
    const hostTextLeaks = hostTextGate.annotation;

    const restoredAnnotations = Object.create(null);
    let droppedAnnotations = migrated.dropped;
    const annotationCandidates = persistedAnnotationCandidates(
      raw.trainingAnnotations,
      migrated.split,
    );
    const annotationCounts = new Map();
    const keysByCandidate = annotationCandidates.map(annotationCandidateKeys);
    for (const keys of keysByCandidate) {
      for (const key of keys) {
        annotationCounts.set(key, (annotationCounts.get(key) ?? 0) + 1);
      }
    }
    for (const [index, { row, outerId, outerField }] of annotationCandidates.entries()) {
      if (keysByCandidate[index].some((key) => annotationCounts.get(key) > 1)) {
        droppedAnnotations += 1;
        continue;
      }
      const machine = machineById.get(row?.evaluationId);
      const projected = restoreAnnotationRow(row, { machine, literals, gate, hostTextLeaks });
      if (!projected
        || (outerId !== null && outerId !== projected.evaluationId)
        || (outerField !== null && outerField !== projected.field)) {
        droppedAnnotations += 1;
        continue;
      }
      const previous = restoredAnnotations[projected.evaluationId]?.[projected.field];
      if (previous) {
        droppedAnnotations += 1;
        continue;
      }
      restoredAnnotations[projected.evaluationId] = restoredAnnotations[projected.evaluationId]
        ?? Object.create(null);
      restoredAnnotations[projected.evaluationId][projected.field] = projected;
    }
    let engineState = null;
    try {
      engineState = validatePrivateEngineState(
        readSecurityJson(gameDir, ['state.json']),
        { expectedSessionToken },
      );
    } catch {
      engineState = null;
    }
    const replay = restoreHistory(raw.history, {
      machineById, literals, gate, hostTextLeaks, coachLeaks: hostTextGate.coach, annotations: restoredAnnotations, legacyProvenance,
      root: gameDir, engineState, assertNoStudyCapability: assertRaw,
    });
    // #290: the snapshot's own coach notes stay as published, because the coach's reconcile,
    // overfold and migration read them back from this file and a note dropped here could
    // never be proven. One the host must not see is withheld from what the host is sent.
    const coach = Array.isArray(raw.coach) ? mergeCoach([], raw.coach) : [];
    const hiddenCoach = new Set(coach.filter((note) => hostTextGate.coach(note)));
    if (droppedAnnotations || replay.dropped || hiddenCoach.size) {
      process.stderr.write(`ui-snapshot restore dropped ${droppedAnnotations} annotation(s) and ${replay.dropped} history row(s), withheld ${hiddenCoach.size} coach note(s)\n`);
    }
    // A game ended inside a hand before issue 426 holds a host view with the stacks that hand left.
    const hostView = currentTerminalView(engineState, raw.view);
    let views = hostView ? { [HOST_ID]: hostView } : undefined;
    let decision = raw.decision ?? null;
    if (!decision && raw.view?.legal) {
      decision = { decisionId: raw.view.legal.decisionId, toAct: raw.view.legal.toAct ?? HOST_ID };
    }
    return {
      revision: Number(raw.revision) || 0,
      view: hostView ?? null,
      hint: raw.hint ?? null,
      log: Array.isArray(raw.log) ? raw.log : [],
      coach,
      hiddenCoach,
      training: migrated.training,
      trainingAnnotations: restoredAnnotations,
      review: raw.review,
      hostReview: hostReviewView(gameDir, expectedSessionToken),
      publishId: raw.publishId,
      history: replay.history,
      lastActionAck: raw.lastActionAck,
      handReplays: restoreHandReplays(raw.handReplays, gameDir, engineState, assertRaw),
      views,
      decision,
      turnDeadline: raw.turnDeadline ?? null,
      resultHold: validateResultHold(raw.resultHold, raw.view) ?? null,
      levelClock: validateLevelClock(raw.levelClock) ?? null,
      ...restoreViewerProjection(engineState, raw),
    };
  } catch (error) {
    if (error.code === 'ENOENT') return { ...emptyState(), hostReview: hostReviewView(gameDir, expectedSessionToken) };
    throw error;
  }
}

function v2ProofRequired(gameDir) {
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(gameDir, '.coach-authority.json'), 'utf8'));
    return auth.schemaVersion === 2;
  } catch {
    return false;
  }
}

function hasCoachProof(note) {
  const proof = note?.coachProof;
  return Boolean(
    proof
    && typeof proof.id === 'string'
    && typeof proof.payloadSha256 === 'string'
    && /^[0-9a-f]{64}$/.test(proof.id)
    && /^[0-9a-f]{64}$/.test(proof.payloadSha256),
  );
}

function validateIncomingCoach(existing, incoming, gameDir) {
  const required = v2ProofRequired(gameDir);
  for (const note of incoming) {
    if (required && !hasCoachProof(note)) return 'COACH_PROOF_REQUIRED';
    if (!hasCoachProof(note)) continue;
    if (!Number.isInteger(note.handNo) || typeof note.text !== 'string' || !note.text.trim()) {
      return 'COACH_PROOF_MISMATCH';
    }
    if (note.overfold !== undefined && note.overfold !== true) return 'COACH_PROOF_MISMATCH';
    if (note.unavailable !== undefined && note.unavailable !== true) return 'COACH_PROOF_MISMATCH';
    const allowed = new Set(['handNo', 'text', 'overfold', 'unavailable', 'decisions', 'coachProof']);
    if (Object.keys(note).some((field) => !allowed.has(field))) return 'COACH_PROOF_MISMATCH';
    if (note.decisions !== undefined && validateCoachDecisions(note.decisions, note.handNo) != null) {
      return 'COACH_PROOF_MISMATCH';
    }
    const digest = payloadSha256(note);
    if (digest !== note.coachProof.payloadSha256) return 'COACH_PROOF_MISMATCH';
    const prev = existing.find((entry) => entry.handNo === note.handNo);
    if (prev) {
      const incomingOverfold = note.overfold === true;
      const sticky = Boolean(prev.overfold) || incomingOverfold;
      if (sticky !== incomingOverfold) return 'COACH_SEMANTIC_CONFLICT';
    }
  }
  return null;
}

// Coaching runs in the background, so notes arrive out of order and sometimes twice.
// Keyed by handNo and sorted, the array reads the same however they arrive — including
// when an older snapshot written before this rule is loaded back.
function mergeTraining(existing, incoming) {
  const merged = [...existing];
  const projectedIncoming = [];
  for (const item of incoming) {
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || typeof item.evaluationId !== 'string'
      || typeof item.payloadSha256 !== 'string') {
      return { error: 'TRAINING_PROOF_REQUIRED' };
    }
    let projected;
    try {
      projected = projectTrainingSummary(item);
    } catch (error) {
      return { error: error.code === 'SUMMARY_FIELD_TOO_LONG' ? 'TRAINING_PROOF_MISMATCH' : (error.code ?? 'TRAINING_PROOF_MISMATCH') };
    }
    if (item.payloadSha256 !== projected.payloadSha256) {
      return { error: 'TRAINING_PROOF_MISMATCH' };
    }
    projectedIncoming.push(projected);
    const at = merged.findIndex((row) => row.evaluationId === projected.evaluationId);
    if (at === -1) {
      merged.push(projected);
      continue;
    }
    if (merged[at].payloadSha256 !== projected.payloadSha256) {
      return { error: 'TRAINING_PROOF_MISMATCH' };
    }
  }
  merged.sort((a, b) => (a.handNo ?? 0) - (b.handNo ?? 0)
    || String(a.evaluationId).localeCompare(String(b.evaluationId)));
  return { merged, projectedIncoming };
}

function mergeTrainingAnnotations(existing, incoming, trainingItems, gameDir, expectedSessionToken) {
  const next = Object.create(null);
  for (const [key, fields] of Object.entries(existing ?? {})) {
    next[key] = Object.assign(Object.create(null), fields);
  }
  // deny 목록은 요청마다 한 번 읽는다(요청 간 캐시 없음).
  let literals;
  const projectedIncoming = [];
  for (const raw of incoming) {
    const proof = raw?.annotationProof;
    if (!proof
      || typeof proof.id !== 'string'
      || typeof proof.valueSha256 !== 'string'
      || !/^[0-9a-f]{64}$/.test(proof.id)
      || !/^[0-9a-f]{64}$/.test(proof.valueSha256)) {
      return { error: 'ANNOTATION_PROOF_MISMATCH', status: 400 };
    }
    let projected;
    try {
      projected = projectTrainingAnnotation(raw);
    } catch (error) {
      return { error: error.code ?? 'ANNOTATION_PROOF_MISMATCH', status: 400 };
    }
    if (projected.valueSha256 !== proof.valueSha256
      || (typeof raw.valueSha256 === 'string' && raw.valueSha256 !== projected.valueSha256)
      || proof.id !== publicProofId(`${projected.evaluationId}:${projected.field}`)) {
      return { error: 'ANNOTATION_PROOF_MISMATCH', status: 400 };
    }
    const machine = trainingItems.find((row) => row.evaluationId === projected.evaluationId);
    if (!machine) return { error: 'ANNOTATION_ORPHAN', status: 409 };
    if (machine.payloadSha256 !== projected.payloadSha256) {
      return { error: 'ANNOTATION_PROOF_MISMATCH', status: 400 };
    }
    if (projected.field === 'explanation') {
      if (literals === undefined) {
        try {
          literals = collectDenyLiterals(gameDir, expectedSessionToken);
        } catch {
          literals = null;
        }
      }
      if (literals === null) {
        return { error: 'FORBIDDEN_LITERAL_UNAVAILABLE', status: 500 };
      }
      if (textLeaksPrivate(projected.value, literals)) {
        return { error: 'FORBIDDEN_LITERAL', status: 400 };
      }
    }
    // 게시자의 view(요청 본문이든 저장된 것이든)는 이 게이트의 입력이 아니다.
    if (projected.field === 'exploit' && !engineGameOver(gameDir, expectedSessionToken)) {
      return { error: 'EXPLOIT_BEFORE_GAMEOVER', status: 409 };
    }
    const prev = next[projected.evaluationId]?.[projected.field];
    if (prev) {
      if (prev.valueSha256 === projected.valueSha256) {
        projectedIncoming.push(projected);
        continue;
      }
      return { error: 'ANNOTATION_CONFLICT', status: 409 };
    }
    next[projected.evaluationId] = next[projected.evaluationId] ?? Object.create(null);
    next[projected.evaluationId][projected.field] = projected;
    projectedIncoming.push(projected);
  }
  return { merged: next, projectedIncoming };
}

function mergeCoach(existing, incoming) {
  const merged = [...existing];
  for (const note of incoming) {
    const at = merged.findIndex((entry) => entry.handNo === note.handNo);
    if (hasCoachProof(note)) {
      if (at === -1) merged.push(note);
      else merged[at] = note;
      continue;
    }
    if (at === -1) { merged.push(note); continue; }
    // The once-per-game overfold comment is recorded here; a later edit of the same
    // note must not erase the fact that it was spent.
    const overfold = merged[at].overfold || note.overfold;
    merged[at] = overfold ? { ...note, overfold: true } : note;
  }
  return merged.sort((a, b) => (a.handNo ?? 0) - (b.handNo ?? 0));
}

export function publicSnapshot(state, hint = null, seat = HOST_ID) {
  if (spectatorAudience(state.view, seat)) {
    return {revision:state.revision, view:state.spectatorView ?? null,
      viewerRole:state.spectatorView?.viewerRole ?? 'unavailable',
      ...(!state.spectatorView ? {code:'VIEW_NOT_READY'} : {}),
      log:state.log, turnDeadline:state.turnDeadline ?? null, resultHold:state.resultHold ?? null,
      ...(state.levelClock ? {levelClock:state.levelClock} : {})};
  }
  if (seat && seat !== HOST_ID) {
    return {
      revision: state.revision,
      view: state.views?.[seat] ?? null,
      log: state.log,
      turnDeadline: state.turnDeadline ?? null,
    resultHold: state.resultHold ?? null,
      ...(state.levelClock ? { levelClock: state.levelClock } : {}),
      viewerRole: viewerRole(state.view, seat),
    };
  }
  return hostSnapshot(state, hint);
}

// Loop identity/recovery probes use the stable host contract, independently of
// the host's current viewing role. Never routed by the public app proxy.
function hostSnapshot(state, hint = null) {
  const snap = {
    revision: state.revision,
    view: state.view,
    hint,
    log: state.log,
    coach: state.hiddenCoach?.size ? state.coach.filter((note) => !state.hiddenCoach.has(note)) : state.coach,
    training: state.training ?? [],
    trainingAnnotations: annotationsToArray(state.trainingAnnotations),
    turnDeadline: state.turnDeadline ?? null,
    resultHold: state.resultHold ?? null,
    ...(state.levelClock ? { levelClock: state.levelClock } : {}),
    viewerRole: viewerRole(state.view, HOST_ID),
  };
  // #292: the stored review stays as published; the host is shown it through the current rule.
  if (state.review !== undefined) snap.review = state.hostReview ? state.hostReview(state.review) : state.review;
  snap.handReplays = handReplayList(state.handReplays);
  return snap;
}

function validatedStudyUrl(value) {
  if (value === undefined) return undefined;
  const match = typeof value === 'string'
    && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/#token=([0-9a-f]{64})$/.exec(value);
  if (!match || match[0] !== value || Number(match[1]) > 65535) {
    throw coded('STUDY_URL_INVALID', 'Invalid study service URL');
  }
  return value;
}

function persistUiStateAtomic(owner, state) {
  const file = {
    hint: state.hint ?? null,
    revision: state.revision,
    view: state.view,
    log: state.log,
    coach: state.coach,
    training: state.training ?? [],
    trainingAnnotations: state.trainingAnnotations ?? {},
    publishId: state.publishId,
    history: (state.history ?? []).map((entry) => {
      const payload = { ...(entry.payload ?? {}) };
      delete payload.views;
      return { ...entry, payload };
    }),
    lastActionAck: state.lastActionAck,
    handReplays: state.handReplays ?? {},
    decision: state.decision ?? null,
    turnDeadline: state.turnDeadline ?? null,
    resultHold: state.resultHold ?? null,
    ...(state.levelClock ? { levelClock: state.levelClock } : {}),
    projectionAnchor: state.projectionAnchor ?? null,
  };
  if (state.review !== undefined) file.review = state.review;
  writeRelayJsonAtomic(owner, 'ui-snapshot.json', file);
}

function writeSse(res, revision, payload) {
  res.write(`id: ${revision}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function parseArgs(argv) {
  const out = { gameDir: 'game', port: 8877, token: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--game-dir' && next != null) { out.gameDir = next; i += 1; }
    else if (arg === '--port' && next != null) { out.port = Number(next); i += 1; }
    else if (arg === '--token' && next != null) { out.token = next; i += 1; }
    else if (arg === '--control-protocol' && next === '1') { out.controlProtocolVersion = 1; i += 1; }
    else if (arg === '--study-url' && next != null) { out.studyUrl = next; i += 1; }
  }
  return out;
}

function readRawBody(req, res) {
  return new Promise((resolve) => {
    const len = Number(req.headers['content-length']);
    if (Number.isFinite(len) && len > MAX_BODY) {
      sendJson(res, 413, { ok: false, code: 'PAYLOAD_TOO_LARGE' });
      req.resume();
      req.destroy();
      resolve(null);
      return;
    }
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        sendJson(res, 413, { ok: false, code: 'PAYLOAD_TOO_LARGE' });
        req.destroy();
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      finish(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', () => finish(null));
  });
}

async function readJsonBody(req, res) {
  const raw = await readRawBody(req, res);
  if (raw == null) return null;
  if (raw === '') return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendJson(res, 400, { ok: false, code: 'BAD_JSON' });
      return null;
    }
    return parsed;
  } catch {
    sendJson(res, 400, { ok: false, code: 'BAD_JSON' });
    return null;
  }
}

function readTrainingDetail(root, ref, expectedSha) {
  const buf = openContained(root, ['training', 'details', `${ref}.json`], { maxBytes: 1_000_000 });
  const digest = createHash('sha256').update(buf).digest('hex');
  if (digest !== expectedSha) throw new Error('digest');
  return JSON.parse(buf.toString('utf8'));
}

function serveStatic(pathname, res) {
  if (['/shared/reference.js','/shared/reference-coverage.js','/shared/preflop-key.js','/shared/assistance.js','/shared/deal-selection.js','/shared/poker-eval.js','/shared/decision-facts.js','/shared/reference-coverage-v3.js'].includes(pathname)) {
    fs.readFile(path.join(path.dirname(SHARED_REFERENCE_FILE), pathname.split('/').at(-1)), (error, data) => {
      if (error) return sendJson(res, 404, { ok: false, code: 'NOT_FOUND' });
      res.writeHead(200, { 'Content-Type': MIME['.js'] });
      res.end(data);
    });
    return;
  }
  if (pathname.startsWith('/shared/')) {
    sendJson(res, 404, { ok: false, code: 'NOT_FOUND' });
    return;
  }
  const rel = pathname === '/' ? '/index.html' : pathname;
  const abs = path.normalize(path.join(PUBLIC_DIR, rel));
  const root = path.normalize(`${PUBLIC_DIR}${path.sep}`);
  if (abs !== path.normalize(PUBLIC_DIR) && !abs.startsWith(root)) {
    sendJson(res, 403, { ok: false, code: 'FORBIDDEN' });
    return;
  }
  fs.stat(abs, (statErr, st) => {
    if (statErr || !st.isFile()) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND' });
      return;
    }
    fs.readFile(abs, (readErr, data) => {
      if (readErr) {
        sendJson(res, 404, { ok: false, code: 'NOT_FOUND' });
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(abs)] || 'application/octet-stream' });
      res.end(data);
    });
  });
}

// `actionControlRetryMs` is how long an action keeps retrying CONTROL_BUSY; a slow first
// attempt is still followed by the minimum retries (#251). `onActionControlBusy` observes
// each busy attempt. `actionControlRetryClock` ({ now, sleep }) times those retries instead of
// the wall clock, so a test can make an attempt slow without a slow runner (#320). Only tests
// set any of them.
export function startServer({ gameDir, port = 8877, token, studyUrl, controlProtocolVersion, receiptCheckpoint, publishCheckpoint = () => {}, actionControlRetryMs = 250, onActionControlBusy, actionControlRetryClock = {}, hintInitClock = {} }) {
  if (!gameDir) throw new Error('gameDir required');
  if (typeof token !== 'string' || token.length === 0) throw new Error('token required');
  if (actionControlRetryClock === null || typeof actionControlRetryClock !== 'object'
    || ['now', 'sleep'].some((key) => actionControlRetryClock[key] !== undefined && typeof actionControlRetryClock[key] !== 'function')) {
    throw new Error('actionControlRetryClock takes optional now and sleep functions');
  }
  // #347 C test seam: the monotonic clock that spaces the hint initialization's retries.
  if (hintInitClock === null || typeof hintInitClock !== 'object'
    || (hintInitClock.now !== undefined && typeof hintInitClock.now !== 'function')) {
    throw new Error('hintInitClock takes an optional now function');
  }
  const trustedStudyUrl = validatedStudyUrl(studyUrl);
  const studyCapability = trustedStudyUrl?.split('#token=')[1];
  const assertNoStudyCapability = (value) => {
    if (studyCapability && JSON.stringify(value).includes(studyCapability)) {
      throw coded('FORBIDDEN_LITERAL', 'Study capability is not public game content');
    }
  };
  const root = path.resolve(gameDir);
  fs.mkdirSync(root, { recursive: true });

  const owner = createRelayRootOwner(root);
  // #347: a write that had to wait out a Windows rename collision is noted in the relay's diagnostics record.
  recordRenameRetries(owner);
  const state = loadUiState(root, token, assertNoStudyCapability);
  assertNoStudyCapability(state);
  owner.assert();
  const sseClients = new Set();
  const waiters = new Set();
  const participantFrames = [];
  const gameEpoch = gameEpochOf(token);
  const receiptStore = createActionReceiptStore(root, gameEpoch, { checkpoint: receiptCheckpoint, owner });
  receiptStore.reconcile({ legal: state.decision }, state.lastActionAck, state.publishId);
  let recoveryRequired = false;
  const hintContext = {};
  const hintInitialized = verifyHintPublication({sessionDir:root,token,context:hintContext,initialize:true,now:hintInitClock.now});
  // #347 C: a hint proved before another proof turned hints off is not let out after it. Checked in the
  // last synchronous stretch before a hint enters an answer or a frame.
  const liveHint = hint => (hintContext.ready === true ? hint : null);
  const currentHint = async () => {
    await hintInitialized;
    const revision=state.revision;
    const proof=await verifyHintPublication({sessionDir:root,token,context:hintContext,hint:state.hint,view:state.view});
    if (revision!==state.revision || hintContext.ready!==true) return null;
    try {
      const receipt=receiptStore.read();
      if (receipt?.decisionId===proof.hint?.decisionId && ['accepted','delivered','consumed'].includes(receipt.phase)) return null;
    } catch { return null; }
    return proof.hint;
  };
  const clearHintClients = decisionId => {
    const payload=JSON.stringify({gameEpoch,decisionId});
    for (const client of sseClients) {
      if (client.seat && client.seat !== HOST_ID) continue;
      try { client.res.write(`event: hint-clear\ndata: ${payload}\n\n`); } catch { /* reconnect revalidates */ }
    }
  };


  const checkToken = (provided, res) => {
    if (tokensEqual(provided, token)) return true;
    sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED' });
    return false;
  };

  const currentDecisionId = () => state.decision?.decisionId ?? null;

  const deliverSlot = () => {
    for (const waiter of waiters) {
      const taken = receiptStore.deliver(currentDecisionId(), waiter.expectDecisionId);
      if (!taken) continue;
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.finish(taken);
      return;
    }
  };

  const checkRecovery = (res) => {
    if (!recoveryRequired) return true;
    sendJson(res, 503, { ok: false, code: 'ACTION_RECOVERY_REQUIRED' });
    return false;
  };

  const sendCommitted = async (client) => {
    const seat = client.seat ?? HOST_ID;
    if (recoveryRequired) return;
    if (spectatorAudience(state.view, seat)) {
      if (client.spectatorRevision !== state.revision) {
        writeSse(client.res, state.revision, {snapshot:publicSnapshot(state, null, seat)});
        client.spectatorRevision = state.revision;
        client.lastRevision = state.revision;
      }
      return;
    }
    if (seat !== HOST_ID) {
      if (client.resetSnapshot) {
        writeSse(client.res, state.revision, {snapshot:publicSnapshot(state, null, seat)});
        client.lastRevision = state.revision;
        client.resetSnapshot = false;
        return;
      }
      for (const frame of participantFrames) {
        if (frame.revision <= client.lastRevision) continue;
        writeSse(client.res, frame.revision, frame.bySeat[seat] ?? {});
        client.lastRevision = frame.revision;
      }
      return;
    }
    const revision=state.revision; const history=state.history; const hint=liveHint(await currentHint());
    for (const entry of history) {
      if (entry.revision <= client.lastRevision) continue;
      const payload = entry.payload?.review !== undefined && state.hostReview
        ? { ...entry.payload, review: state.hostReview(entry.payload.review) }
        : entry.payload;
      writeSse(client.res, entry.revision, {...payload,hint:entry.revision===revision&&state.revision===revision?hint:null});
      client.lastRevision = entry.revision;
    }
  };
  const fanoutCommitted = () => {
    for (const client of sseClients) {
      void sendCommitted(client).catch(() => {});
    }
  };

  let hintPublishTail=Promise.resolve();
  const handlePublish = (body,res) => {
    const next=hintPublishTail.then(()=>handlePublishUnlocked(body,res));
    hintPublishTail=next.catch(()=>{}); return next;
  };
  const handlePublishUnlocked = async (body, res) => {
    let hintDisposition=null;
    if (body.view?.hint !== undefined || (body.view === undefined && body.hint !== undefined)) {
      sendJson(res,400,{ok:false,code:'HINT_PROOF_MISMATCH'});return;
    }
    if (body.hint != null) {
      await hintInitialized;
      // #347 C: the façade alone decides whether hints stay off for this relay's life; a publication
      // whose proof failed for a passing reason drops only its own hint. A publication may retry a
      // failed initialization (bounded in tools/hint-proof.js).
      const proof=await verifyHintPublication({sessionDir:root,token,context:hintContext,hint:body.hint,view:body.view,retry:true});
      hintDisposition=proof.disposition;
      if (hintDisposition==='mismatch') {
        state.hint=null;clearHintClients(currentDecisionId());
        sendJson(res,400,{ok:false,code:'HINT_PROOF_MISMATCH'});return;
      }
      if (proof.hint!=null && hintContext.ready!==true) hintDisposition='unverifiable';
      body={...body,hint:liveHint(proof.hint)};
    }

    try { assertNoStudyCapability(body); }
    catch { sendJson(res, 400, { ok: false, code: 'FORBIDDEN_LITERAL' }); return; }
    if (recoveryRequired) {
      try {
        owner.assert();
        const restored = loadUiState(root, token, assertNoStudyCapability);
        owner.assert();
        const durable = (restored.publishId ?? 0) >= (state.publishId ?? 0) ? restored : state;
        assertNoStudyCapability(durable);
        receiptStore.reconcile({ legal: durable.decision }, durable.lastActionAck, durable.publishId);
        Object.assign(state, durable);
        // A durable commit may have failed before its in-memory guest frame was
        // installed. Reset surviving guests from the reconciled seat projection
        // before a duplicate publication can return alreadyApplied.
        for (const client of sseClients) if (client.seat !== HOST_ID) client.resetSnapshot = true;
        recoveryRequired = false;
        fanoutCommitted();
      } catch { checkRecovery(res); return; }
    }
    if (!Number.isInteger(body.publishId) || body.publishId < 1 || body.publishId > MAX_PUBLISH_ID) {
      sendJson(res, 400, { ok: false, code: 'BAD_PUBLISH_ID' });
      return;
    }
    if (body.handReplay !== undefined) {
      try { validateHandReplayTrigger(body.handReplay); }
      catch { sendJson(res, 400, { ok: false, code: 'BAD_HAND_REPLAY' }); return; }
    }
    // publishIds only ever move forward, so anything at or below the last one is a
    // resend of something already applied — not just the immediately previous id.
    // Answering it as already-done is what makes a publisher's retry safe.
    const alreadyApplied = Number.isInteger(state.publishId)
      ? body.publishId <= state.publishId
      : false;
    let boundAck;
    let boundAckPublishId;
    try {
      if (body.actionAck !== undefined) {
        // A duplicate publish ID alone is not evidence that this acknowledgement
        // was committed: the exact terminal tuple must have a durable UI anchor.
        if (alreadyApplied && (!state.lastActionAck || state.lastActionAck.publishId > body.publishId)) {
          throw new Error('Uncommitted action acknowledgement');
        }
        const receipt = alreadyApplied ? state.lastActionAck : receiptStore.read();
        boundAck = validateActionAck(body.actionAck, {
          receipt, gameEpoch,
          view: body.view === undefined ? undefined : { legal: nextDecisionFromViews(body.views ?? { [HOST_ID]: body.view }) },
          viewOnly: body.viewOnly === true,
        });
        boundAckPublishId = receipt?.publishId ?? body.publishId;
        if (!alreadyApplied) receiptStore.preflightAcknowledge(boundAck, boundAckPublishId);
      }
    } catch {
      sendJson(res, 400, { ok: false, code: 'BAD_ACTION_ACK' });
      return;
    }
    if (alreadyApplied) {
      let replayReport = null;
      if (body.handReplay !== undefined) {
        const handNos = validateHandReplayTrigger(body.handReplay);
        replayReport = { stored: [], markers: [], conflicts: [] };
        for (const handNo of handNos) {
          const existing = state.handReplays?.[handNo];
          if (isReplayMarker(existing)) {
            replayReport.markers.push({ handNo, reason: existing.reason });
          } else if (existing) {
            replayReport.stored.push(handNo);
          } else {
            replayReport.markers.push({ handNo, reason: 'REPLAY_UNAVAILABLE' });
          }
        }
      }
      sendJson(res, 200, {
        ok: true,
        revision: state.revision,
        applied: false,
        ...(hintDisposition ? {hintDisposition} : {}),
        ...(replayReport ? { handReplay: replayReport } : {}),
      });
      return;
    }

    // Build the whole next state to the side, persist it, and only then commit.
    // Mutating first would leave memory ahead of disk after a write failure, and the
    // publisher's same-id retry would then hit the duplicate fast-path above — reported
    // as published, present nowhere.
    let nextDecision = body.view === undefined
      ? state.decision
      : nextDecisionFromViews(body.views ?? { [HOST_ID]: body.view });
    try {
      if (body.resultHold !== undefined) validateResultHold(body.resultHold, body.view);
      if (body.levelClock !== undefined) {
        if (body.view === undefined) throw Object.assign(new Error('level clock without a view'), { code: 'BAD_LEVEL_CLOCK' });
        validateLevelClock(body.levelClock);
      }
      const session = publishRoster(root, token);
      if (!session) {
        sendJson(res, 500, { ok: false, code: 'PRIVATE_LITERAL_INVALID' });
        return;
      }
      const { players, multi } = session;
      if (multi) {
        if (body.view !== undefined && body.views === undefined) {
          sendJson(res, 400, { ok: false, code: 'VIEWS_REQUIRED' });
          return;
        }
        let engineState;
        try {
          engineState = validatePrivateEngineState(
            readSecurityJson(root, ['state.json']),
            { expectedSessionToken: token },
          );
        } catch {
          sendJson(res, 500, { ok: false, code: 'PRIVATE_LITERAL_INVALID' });
          return;
        }
        if (body.view !== undefined) {
          const views = body.views ?? { [HOST_ID]: body.view };
          validateViewsAgainstEngine(views, { players, engineState, view: body.view });
          nextDecision = nextDecisionFromViews(views);
          if (body.turnDeadline !== undefined) validateTurnDeadline(body.turnDeadline, nextDecision);
        }
        if (body.events) validateEventsAgainstEngine(body.events, engineState);
        validateMessages(body.messages, { multi: true });
        assertHostText(body, (handNo) => lookupHandRecord(root, engineState, handNo));
      } else if (body.turnDeadline !== undefined) {
        validateTurnDeadline(body.turnDeadline, nextDecision);
      }
    } catch (error) {
      const code = error.code ?? 'BAD_VIEWS';
      const status = code === 'FORBIDDEN_LITERAL_UNAVAILABLE' || code === 'PRIVATE_LITERAL_INVALID' ? 500 : 400;
      sendJson(res, status, { ok: false, code });
      return;
    }

    const next = {
      revision: state.revision + 1,
      hint: body.view !== undefined ? body.hint ?? null : state.hint ?? null,
      publishId: body.publishId,
      view: state.view,
      views: body.view !== undefined ? (body.views ?? { [HOST_ID]: body.view }) : state.views,
      decision: nextDecision,
      turnDeadline: body.view !== undefined
        ? (body.turnDeadline ?? (nextDecision?.decisionId === state.decision?.decisionId ? state.turnDeadline : null))
        : state.turnDeadline,
      resultHold: body.view !== undefined
        ? (body.resultHold ?? (state.resultHold?.handNo === body.view.handNo && body.view.handInProgress === false ? state.resultHold : null))
        : state.resultHold,
      levelClock: body.view !== undefined ? (body.levelClock ?? null) : (state.levelClock ?? null),
      log: state.log,
      coach: state.coach,
      training: state.training ?? [],
      trainingAnnotations: state.trainingAnnotations ?? {},
      review: state.review,
      history: state.history,
      lastActionAck: boundAck ? { ...boundAck, publishId: boundAckPublishId } : state.lastActionAck,
      handReplays: { ...(state.handReplays ?? {}) },
      spectatorView: state.spectatorView ?? null,
      projectionAnchor: state.projectionAnchor ?? null,
    };

    const payload = {};
    if (body.view !== undefined) {
      next.view = body.view;
      payload.view = body.view;
      // Publication may contain only coaching/logs: retain the last committed
      // view anchor in that case rather than reading a newer private hand.
      let projection = null;
      try {
        const engine = validatePrivateEngineState(readSecurityJson(root, ['state.json']), {expectedSessionToken:token});
        projection = prepareViewerProjection(engine, body.view, {publishId:body.publishId,revision:next.revision});
      } catch { /* no full-card access without an exact validated engine view */ }
      next.spectatorView = projection?.spectatorView ?? null;
      next.projectionAnchor = projection?.projectionAnchor ?? null;
    }
    if (next.turnDeadline !== undefined && next.turnDeadline !== null) payload.turnDeadline = next.turnDeadline;
    if (next.resultHold !== undefined && next.resultHold !== null) payload.resultHold = next.resultHold;
    // A view either carries the clock or clears one that was shown; games without a
    // timed level never see the key.
    if (body.view !== undefined && (next.levelClock !== null || (state.levelClock ?? null) !== null)) payload.levelClock = next.levelClock;
    if (Array.isArray(body.events) && body.events.length) {
      next.log = [...next.log, ...body.events];
      payload.events = body.events;
    }
    if (Array.isArray(body.messages) && body.messages.length) {
      next.log = [...next.log, ...body.messages];
      payload.messages = body.messages;
    }
    if (payload.events?.length || payload.messages?.length) next.log = trimHandLog(next.log);
    if (Array.isArray(body.coach) && body.coach.length) {
      const coachError = validateIncomingCoach(next.coach, body.coach, root);
      if (coachError) {
        sendJson(res, 400, { ok: false, code: coachError });
        return;
      }
      next.coach = mergeCoach(next.coach, body.coach);
      payload.coach = body.coach;
    }
    if (body.review !== undefined) {
      next.review = body.review;
      payload.review = body.review;
    }
    if (Array.isArray(body.training) && body.training.length) {
      const merged = mergeTraining(next.training, body.training);
      if (merged.error) {
        sendJson(res, 400, { ok: false, code: merged.error });
        return;
      }
      next.training = merged.merged;
      payload.training = merged.projectedIncoming;
    }
    if (Array.isArray(body.trainingAnnotations) && body.trainingAnnotations.length) {
      const merged = mergeTrainingAnnotations(
        next.trainingAnnotations,
        body.trainingAnnotations,
        next.training,
        root,
        token,
      );
      if (merged.error) {
        sendJson(res, merged.status ?? 400, { ok: false, code: merged.error });
        return;
      }
      next.trainingAnnotations = merged.merged;
      payload.trainingAnnotations = merged.projectedIncoming;
    }

    let replayReport = null;
    if (body.handReplay !== undefined) {
      const handNos = validateHandReplayTrigger(body.handReplay);
      replayReport = { stored: [], markers: [], conflicts: [] };
      const delta = [];
      let engineState = null;
      let stateOk = true;
      if (handNos.length) {
        try {
          engineState = validatePrivateEngineState(
            readSecurityJson(root, ['state.json']),
            { expectedSessionToken: token },
          );
        } catch {
          stateOk = false;
        }
      }
      for (const handNo of handNos) {
        const materialized = stateOk
          ? recomputeHandReplay(root, engineState, handNo, assertNoStudyCapability)
          : replayMarker(handNo, 'REPLAY_UNAVAILABLE');
        const existing = next.handReplays[handNo];
        if (!existing) {
          next.handReplays[handNo] = materialized;
          delta.push(materialized);
          if (isReplayMarker(materialized)) replayReport.markers.push({ handNo, reason: materialized.reason });
          else replayReport.stored.push(handNo);
          continue;
        }
        if (isReplayMarker(existing) && !isReplayMarker(materialized)) {
          next.handReplays[handNo] = materialized;
          delta.push(materialized);
          replayReport.stored.push(handNo);
          continue;
        }
        if (isReplayMarker(existing) && isReplayMarker(materialized)) {
          replayReport.markers.push({ handNo, reason: materialized.reason });
          continue;
        }
        if (!isReplayMarker(existing) && !isReplayMarker(materialized)) {
          if (canonicalHandReplayJson(existing) !== canonicalHandReplayJson(materialized)) {
            replayReport.conflicts.push(handNo);
          } else {
            replayReport.stored.push(handNo);
          }
        }
      }
      trimHandReplays(next.handReplays);
      replayReport.stored = replayReport.stored.filter((n) => next.handReplays[n] && !isReplayMarker(next.handReplays[n]));
      replayReport.markers = replayReport.markers.filter((entry) => next.handReplays[entry.handNo]);
      const kept = delta.filter((entry) => next.handReplays[entry.handNo]);
      if (kept.length) payload.handReplays = kept;
    }

    // Stamped for turn-latency measurement; kept off the payload so clients see no change.
    next.history = trimHistoryBudget([...next.history, { revision: next.revision, at: new Date().toISOString(), payload }]);
    const humans = humanIdsOf(readPlayers(root));
    const bySeat = {};
    for (const id of humans) {
      if (id === HOST_ID) continue;
      bySeat[id] = projectForSeat({ ...payload, views: next.views }, id);
    }

    // #347: the stage a failure below happened in, for the relay's persist diagnostics.
    let stage = 'receipt-check';
    try {
      // This is the single commit owner: UI anchor -> terminal receipt -> memory.
      if (!boundAck && body.view !== undefined
        && receiptStore.shouldClearHistoricalAck({ legal: nextDecision }, state.lastActionAck, state.publishId)) {
        // Exact ledger validation precedes removal. A current receipt's own anchor
        // is retained; obsolete correction history leaves with its old decision.
        next.lastActionAck = undefined;
      }
      stage = 'ui-commit';
      publishCheckpoint('before-ui-commit');
      persistUiStateAtomic(owner, next);
      stage = 'receipt-acknowledge';
      publishCheckpoint('after-ui-commit');
      if (boundAck) receiptStore.acknowledgeDurable(boundAck, boundAckPublishId);
      stage = 'receipt-reconcile';
      receiptStore.reconcile({ legal: next.decision }, next.lastActionAck, next.publishId);
      publishCheckpoint('after-receipt-commit');
    } catch (error) {
      recoveryRequired = true;
      // Best effort and closed fields only (relay-diagnostics.js); the answer stays exactly this.
      recordPersistFailure(owner, stage, error);
      sendJson(res, 500, { ok: false, code: 'PERSIST_FAILED' });
      return;
    }

    Object.assign(state, next);
    participantFrames.push({ revision: next.revision, bySeat });
    if (participantFrames.length > PARTICIPANT_FRAME_KEEP) participantFrames.shift();
    fanoutCommitted();
    sendJson(res, 200, {
      ok: true,
      revision: state.revision,
      applied: true,
      ...(hintDisposition ? {hintDisposition} : {}),
      ...(replayReport ? { handReplay: replayReport } : {}),
    });
  };

  const handleAction = async (body, res, seat = HOST_ID) => {
    const current = currentDecisionId();
    if (!checkRecovery(res)) return;
    if (spectatorAudience(state.view, seat)) {
      sendJson(res, 403, {ok:false,code:'SPECTATOR_READ_ONLY'}); return;
    }
    if (seat !== HOST_ID && Object.hasOwn(body, 'note')) {
      sendJson(res, 400, { ok: false, code: 'BAD_ACTION' });
      return;
    }
    if (state.decision?.toAct && state.decision.toAct !== seat) {
      sendJson(res, 409, { ok: false, code: 'NOT_YOUR_TURN' });
      return;
    }
    try {
      // CONTROL_BUSY retries yield to the event loop, so a publication can move the
      // turn to another seat between attempts. Re-check the seat inside each locked
      // attempt, bound to the same synchronous section as accept/cancel.
      const seatStillToAct = () => !(state.decision?.toAct && state.decision.toAct !== seat);
      if (controlProtocolVersion === 1) await retryControlWrite(() => withActionGate(root, gameEpoch, () => receiptStore.accept(body, currentDecisionId()), {
        decisionId: body.decisionId,
        precheck: () => {
          if (!seatStillToAct()) throw Object.assign(new Error('NOT_YOUR_TURN'), { code: 'NOT_YOUR_TURN' });
        },
        // #235: a pause refusal records a durable per-request cancellation under the
        // same control lock, so the client may release the request and choose again.
        onClosed: (control) => receiptStore.cancel(body, currentDecisionId(), control.controlRevision),
      }), {timeoutMs:actionControlRetryMs, onBusy:onActionControlBusy, now:actionControlRetryClock.now, sleep:actionControlRetryClock.sleep});
      else receiptStore.accept(body, current);
      clearHintClients(current);
      deliverSlot();
    } catch (error) {
      const status = error.code === 'GAME_PAUSED' || error.code === 'DECISION_CLOSED' || error.code === 'NOT_YOUR_TURN' ? 409
        : ['CONTROL_BUSY','CONTROL_UNAVAILABLE'].includes(error.code) ? 503 : error.code === 'BAD_ACTION' ? 400
        : ['STALE_DECISION', 'ACTION_ALREADY_RECEIVED', 'ACTION_REJECTED', 'ACTION_RECEIPT_CAPACITY', 'ACTION_CANCELLED'].includes(error.code) ? 409 : 500;
      sendJson(res, status, { ok: false, code: error.code ?? 'PERSIST_FAILED',
        ...(error.code === 'GAME_PAUSED' && error.cancelled ? { cancelled: error.cancelled } : {}) });
      return;
    }
    sendJson(res, 200, { ok: true });
  };

  const attachSse = (req, res, url, seat = HOST_ID) => {
    const afterRaw = Number(url.searchParams.get('after'));
    const after = Number.isFinite(afterRaw) ? afterRaw : 0;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write('retry: 3000\n\n');
    res.socket?.setNoDelay(true);

    const client = {
      res,
      seat,
      lastRevision: Math.min(Math.max(after, 0), state.revision),
      heartbeat: setInterval(() => {
        try { res.write(':heartbeat\n\n'); } catch { /* gone */ }
      }, HEARTBEAT_MS),
    };
    sseClients.add(client);
    void sendCommitted(client).catch(()=>{});

    const cleanup = () => {
      clearInterval(client.heartbeat);
      sseClients.delete(client);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  };

  const attachWait = (req, res, url) => {
    const expectDecisionId = url.searchParams.get('expectDecisionId') ?? '';
    let timeoutMs = Number(url.searchParams.get('timeoutMs'));
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) timeoutMs = DEFAULT_WAIT_MS;

    const finish = (payload) => {
      sendJson(res, 200, payload);
    };

    const taken = receiptStore.deliver(currentDecisionId(), expectDecisionId);
    if (taken) {
      finish(taken);
      return;
    }

    const waiter = { expectDecisionId, finish, timer: null };
    waiter.timer = setTimeout(() => {
      waiters.delete(waiter);
      finish({ timeout: true });
    }, timeoutMs);
    waiters.add(waiter);
    res.on('close', () => {
      if (waiters.has(waiter)) {
        waiters.delete(waiter);
        clearTimeout(waiter.timer);
      }
    });
  };

  const handle = async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/api/health') {
      const supplied = req.headers['x-session-token'] ?? url.searchParams.get('token');
      // Keep the legacy liveness probe. Capability discovery requires credentials.
      if (supplied !== null && supplied !== undefined) {
        if (!checkToken(supplied, res)) return;
        await hintInitialized;
        sendJson(res, 200, { ok: true, protocolVersion: 2, controlProtocolVersion, capabilities: { actionReceipts: true, ...(controlProtocolVersion === 1 ? { actionCancellations: 1 } : {}), studyLink: true, preActionHints: 1, preActionHintsReady: hintContext.ready === true } });
      } else sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/action-status') {
      if (!checkToken(req.headers['x-session-token'] ?? url.searchParams.get('token'), res)) return;
      if (!checkRecovery(res)) return;
      let seat;
      try { seat = parseSeat(req, url, readPlayers(root)); }
      catch { sendJson(res, 400, { ok: false, code: 'BAD_SEAT' }); return; }
      if (spectatorAudience(state.view, seat)) {
        sendJson(res, 403, {ok:false,code:'SPECTATOR_READ_ONLY'}); return;
      }
      if (state.decision?.toAct && state.decision.toAct !== seat) {
        sendJson(res, 200, { ok: true, decisionId: null, requestId: null, phase: 'unreceived' });
        return;
      }
      try {
        sendJson(res, 200, { ...receiptStore.status(currentDecisionId()),
          ...(controlProtocolVersion === 1 ? { paused: readActionGatePaused(root, gameEpoch) } : {}) });
      } catch { sendJson(res, 503, { ok: false, code: 'ACTION_RECEIPT_CORRUPT' }); }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      if (!checkToken(url.searchParams.get('token'), res)) return;
      if (!checkRecovery(res)) return;
      let seat;
      try { seat = parseSeat(req, url, readPlayers(root)); }
      catch { sendJson(res, 400, { ok: false, code: 'BAD_SEAT' }); return; }
      attachSse(req, res, url, seat);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/snapshot') {
      if (!checkToken(url.searchParams.get('token'), res)) return;
      let seat;
      try { seat = parseSeat(req, url, readPlayers(root)); }
      catch { sendJson(res, 400, { ok: false, code: 'BAD_SEAT' }); return; }
      const loopProbe = req.headers['x-loop-probe'] === '1';
      // Preserve the last committed player snapshot (and the loop's identity
      // probe) while recovering; observers must wait for proven projection.
      if (!loopProbe && spectatorAudience(state.view, seat) && !checkRecovery(res)) return;
      const snap = loopProbe ? hostSnapshot(state) : publicSnapshot(state, seat === HOST_ID ? liveHint(await currentHint()) : null, seat);
      sendJson(res, snap.code === 'VIEW_NOT_READY' ? 503 : 200, { ...snap, ...(trustedStudyUrl && seat === HOST_ID && (loopProbe || !spectatorAudience(state.view, seat)) ? { studyUrl: trustedStudyUrl } : {}) });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/training-detail') {
      if (!checkToken(url.searchParams.get('token'), res)) return;
      try {
        const seat = parseSeat(req, url, readPlayers(root));
        if (seat !== HOST_ID) {
          sendJson(res, 404, { ok: false, code: 'NOT_FOUND' });
          return;
        }
      } catch { sendJson(res, 400, { ok: false, code: 'BAD_SEAT' }); return; }
      const ref = url.searchParams.get('ref') ?? '';
      if (!/^[0-9a-f]{64}$/.test(ref)) {
        sendJson(res, 400, { ok: false, code: 'BAD_DETAIL_REF' });
        return;
      }
      const item = (state.training ?? []).find((row) => row.detailRef === ref);
      if (!item?.detailSha256) {
        sendJson(res, 404, { ok: false, code: 'NOT_FOUND' });
        return;
      }
      try {
        const detail = readTrainingDetail(root, ref, item.detailSha256);
        sendJson(res, 200, { ok: true, detail });
      } catch {
        sendJson(res, 404, { ok: false, code: 'NOT_FOUND' });
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/wait-action') {
      if (!checkToken(url.searchParams.get('token'), res)) return;
      if (!checkRecovery(res)) return;
      attachWait(req, res, url);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/publish') {
      const supplied = req.headers['x-session-token'] ?? url.searchParams.get('token');
      if (supplied !== null && supplied !== undefined && !checkToken(supplied, res)) return;
      // The explicit legacy body-token path must read bounded JSON to authenticate.
      const body = await readJsonBody(req, res);
      if (body == null) return;
      if (!checkToken(supplied ?? body.token, res)) return;
      await handlePublish(body, res);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/action') {
      const supplied = req.headers['x-session-token'] ?? url.searchParams.get('token');
      if (supplied !== null && supplied !== undefined && !checkToken(supplied, res)) return;
      // The explicit legacy body-token path must read bounded JSON to authenticate.
      const body = await readJsonBody(req, res);
      if (body == null) return;
      if (!checkToken(supplied ?? body.token, res)) return;
      let seat;
      try { seat = parseSeat(req, url, readPlayers(root)); }
      catch { sendJson(res, 400, { ok: false, code: 'BAD_SEAT' }); return; }
      await handleAction(body, res, seat);
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/api/')) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND' });
      return;
    }

    if (req.method === 'GET') {
      serveStatic(pathname, res);
      return;
    }

    sendJson(res, 404, { ok: false, code: 'NOT_FOUND' });
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, code: 'INTERNAL' });
      else res.destroy();
    });
  });

  // Node's default requestTimeout (300s) would kill SSE and long-poll.
  server.timeout = 0;
  server.requestTimeout = 0;
  server.keepAliveTimeout = KEEP_ALIVE_MS;
  server.headersTimeout = HEADERS_MS;

  const close = () => new Promise((resolve, reject) => {
    for (const client of sseClients) {
      clearInterval(client.heartbeat);
      try { client.res.end(); } catch { /* already closed */ }
    }
    sseClients.clear();
    for (const waiter of waiters) clearTimeout(waiter.timer);
    waiters.clear();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close((err) => (err ? reject(err) : resolve()));
  });

  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', onError);
      const actualPort = server.address().port;
      try {
        writeRelayJsonAtomic(owner, 'lock.json', {
          serverPid: process.pid,
          ...(controlProtocolVersion === 1 ? {controlProtocolVersion} : {}),
          port: actualPort,
          sessionToken: token,
          startedAt: new Date().toISOString(),
        });
      } catch (error) {
        // #552: the server is already listening. A throw out of this callback would leave the start promise unsettled and the
        // port bound, so the server is closed first (waited for) and the start is rejected with the write's own error. A close
        // that fails too does not replace it: that error rides along as `closeError`.
        close().then(() => {}, (closeError) => {
          try { Object.defineProperty(error, 'closeError', { value: closeError, configurable: true, writable: true }); } catch { /* a frozen error keeps its own fields */ }
        }).then(() => reject(error));
        return;
      }
      resolve({ server, port: actualPort, close });
    });
  });
}

const isDirectRun = process.argv[1] != null
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.token) {
    console.error('usage: node server/server.js --game-dir game --port 8877 --token <t>');
    process.exit(2);
  }
  // In a function, not awaited at the top level: ending a worker thread while V8 starts a module that has a top-level await, or runs the body of
  // one that imports it, can take the whole process down (nodejs/node#67550), and the tests end a relay's worker there (#508).
  const main = async () => {
    const { port } = await startServer(opts);
    process.stdout.write(`listening 127.0.0.1:${port}\n`);
  };
  // The error of a start that fails is thrown again outside the promise: by default Node then reports it and ends the process with code 1, as it
  // did when the start was awaited there. Left a rejection, it would follow --unhandled-rejections, which a relay inherits in NODE_OPTIONS, and
  // could end with 0. The code is set first for a listener loaded the same way: where that takes the error and does no more, 1 is what is left.
  main().catch((error) => {
    process.exitCode = 1;
    queueMicrotask(() => { throw error; });
  });
}
