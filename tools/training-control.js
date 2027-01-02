import { verifyEvaluationAssistance } from './assistance-proof.js';
import { readSessionReference } from './reference-source.js';
import { loadReferenceDataset } from './preflop-dataset.js';
import { evaluateReference } from '../training/reference-evaluator.js';
import { isCoverageReferenceSource, sameReferenceSource } from '../shared/reference.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { withNamedLock } from '../engine/state.js';
import { assertEvaluationId } from '../training/contracts.js';
import { toPublicSummary } from '../training/public-view.js';
import { createProfileStore, createMistakeBank } from './training-stores.js';
import {
  readRecordedAttempt as readAttemptFile,
  readRejectionRecords as readAuditRecords,
  readRetirementEvidence as readEvidenceFile,
  removeRetirementEvidence,
} from './rejection-audit.js';
import {
  collectPrivateLiterals,
  detailRefOf,
  emptyPrivateLiteralsAllowed,
  hostAnnotationLeaks,
  sessionHasParticipants,
  gameEpochOf,
  isAnnotationOnlyAttempt,
  isRetirableAnnotationRejection,
  legacyExplanationAnnotation,
  legacyTrainingPayloadSha256,
  projectTrainingAnnotation,
  projectTrainingSummary,
  publicProofId,
  sha256Hex,
  textLeaksPrivate,
  validatePrivateEngineState,
} from '../publish-contract.js';
import {
  appendJsonl,
  ensureDir,
  openContained,
  openContainedSettled,
  readJsonl,
  readJsonSecure,
  syncDirectory,
  writeContained,
  writeJsonSecure,
  writeTextSecure,
} from './training-store.js';
import { coachingClaimAllowed } from '../shared/reference.js';

export const TRAINING_LOCK = 'training.lock.d';
const ANNOTATION_MAX_BYTES = 64_000;
const SECURITY_READ_MAX_BYTES = 4 * 1024 * 1024;
const HAND_FILE_RE = /^hand-(\d{4,})\.json$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ALLOWED_SEAL_REASONS = new Set([
  'cutoff',
  'exact-file-missing',
  'post-cutoff',
  'explain-failed',
  // Unsupported decisions get no LLM explanation; the card shows the reason instead.
  'not-explainable',
]);


function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function trainingDir(sessionDir) {
  return path.join(sessionDir, 'training');
}

function authPath(sessionDir) {
  return path.join(trainingDir(sessionDir), '.training-authority.json');
}

function evaluationsPath(sessionDir) {
  return path.join(trainingDir(sessionDir), 'evaluations.jsonl');
}

function detailsDir(sessionDir) {
  return path.join(trainingDir(sessionDir), 'details');
}

function markerPath(sessionDir) {
  return path.join(trainingDir(sessionDir), '.migration-v2.json');
}

function digestMapPath(sessionDir) {
  return path.join(trainingDir(sessionDir), '.digest-map-v2.json');
}

export function annotationExactSegments(detailRef, field) {
  return ['annotations', `${detailRef}.${field}.json`];
}

export function cutoffMarkerPath(sessionDir) {
  return path.join(trainingDir(sessionDir), '.cutoff');
}

// Legacy compatibility signal only; the durable .cutoff file owns authority.
export function enterExplanationCutoff() {}

export function hasCutoffMarker(sessionDir) {
  try {
    return fs.lstatSync(cutoffMarkerPath(sessionDir)).isFile();
  } catch {
    return false;
  }
}

function inspectCutoffMarker(file) {
  try {
    const st = fs.lstatSync(file);
    if (st.isFile()) return { reused: true };
    throw coded('UNSAFE_PATH', `${file}는 안전한 일반 파일이 아닙니다.`);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function writeCutoffMarkerUnlocked(sessionDir, { write = writeContained } = {}) {
  ensureDir(trainingDir(sessionDir));
  const file = cutoffMarkerPath(sessionDir);
  const existing = inspectCutoffMarker(file);
  if (existing) {
    enterExplanationCutoff(sessionDir);
    return existing;
  }
  try {
    write(
      sessionDir,
      ['training', '.cutoff'],
      JSON.stringify({ at: new Date().toISOString() }),
      { mode: 'create' },
    );
    enterExplanationCutoff(sessionDir);
    return { reused: false };
  } catch (error) {
    if (error.code !== 'EXISTS') throw error;
    const reused = inspectCutoffMarker(file);
    if (reused) {
      enterExplanationCutoff(sessionDir);
      return reused;
    }
    throw coded('UNSAFE_PATH', `${file}는 안전한 일반 파일이 아닙니다.`);
  }
}

function emptyAuth({ gameEpoch, owner }) {
  return {
    schemaVersion: 2,
    gameEpoch,
    ownerSessionId: owner,
    items: {},
    publishQueue: {},
    pending: {},
    annotationQueue: {},
    solveTasks: {},
  };
}

function readMarker(sessionDir) {
  try {
    return readJsonSecure(markerPath(sessionDir));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function plainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function validateMigrationMarker(marker) {
  if (marker === undefined) return null;
  if (!plainObject(marker)
    || !['in-progress', 'session-done', 'complete'].includes(marker.status)) {
    throw coded('TRAINING_MIGRATION_CORRUPT', 'training migration marker가 올바르지 않습니다.');
  }
  return marker;
}

function validateV2Items(auth) {
  if (!plainObject(auth?.items)) {
    throw coded('TRAINING_MIGRATION_CORRUPT', 'v2 training authority items가 올바르지 않습니다.');
  }
}

function readDigestMapForMigration(sessionDir) {
  let map;
  try {
    map = readJsonSecure(digestMapPath(sessionDir));
  } catch {
    throw coded('TRAINING_MIGRATION_CORRUPT', 'digest map을 안전하게 읽을 수 없습니다.');
  }
  if (!plainObject(map) || map.schemaVersion !== 1
    || !plainObject(map.oldToNew) || !plainObject(map.byEvaluationId)) {
    throw coded('TRAINING_MIGRATION_CORRUPT', 'digest map 형식이 올바르지 않습니다.');
  }
  const digest = /^[0-9a-f]{64}$/;
  for (const [oldDigest, newDigest] of Object.entries(map.oldToNew)) {
    if (!digest.test(oldDigest) || !digest.test(newDigest)) {
      throw coded('TRAINING_MIGRATION_CORRUPT', 'digest map 값이 올바르지 않습니다.');
    }
  }
  for (const entry of Object.values(map.byEvaluationId)) {
    if (!plainObject(entry) || !digest.test(entry.old) || !digest.test(entry.new)) {
      throw coded('TRAINING_MIGRATION_CORRUPT', 'digest map evaluation 항목이 올바르지 않습니다.');
    }
  }
  return map;
}

function validateV2AuthorityAgainstMap(auth, map) {
  validateV2Items(auth);
  const ids = Object.keys(auth.items).sort();
  if (Object.keys(map.byEvaluationId).sort().join('\0') !== ids.join('\0')) {
    throw coded('TRAINING_MIGRATION_CORRUPT', 'digest map coverage가 authority items와 다릅니다.');
  }
  for (const [id, item] of Object.entries(auth.items)) {
    if (!plainObject(item) || item.evaluationId !== id || !plainObject(item.summary)
      || item.summary.evaluationId !== id || typeof item.payloadSha256 !== 'string') {
      throw coded('TRAINING_MIGRATION_CORRUPT', 'v2 training item 형식이 올바르지 않습니다.');
    }
    let projected;
    try {
      projected = projectTrainingSummary(item.summary);
    } catch {
      throw coded('TRAINING_MIGRATION_CORRUPT', 'v2 training item summary가 올바르지 않습니다.');
    }
    const mapping = map.byEvaluationId[id];
    if (projected.payloadSha256 !== item.payloadSha256
      || mapping.new !== item.payloadSha256
      || map.oldToNew[mapping.old] !== mapping.new) {
      throw coded('TRAINING_MIGRATION_CORRUPT', 'v2 item과 digest map이 일치하지 않습니다.');
    }
  }
}

function loadProcessed(storeDir) {
  try {
    const profile = readJsonSecure(path.join(storeDir, '.training', 'profile.json'));
    return profile?.processed ?? {};
  } catch {
    return {};
  }
}

function loadMistakeIds(storeDir) {
  try {
    const data = readJsonSecure(path.join(storeDir, '.training', 'mistakes.json'));
    return new Set((data.items ?? []).map((item) => item.mistakeId));
  } catch {
    return new Set();
  }
}

// #274: the canonical annotation files live in training/annotations; their NAMES are durable
// only once that directory (and its parent) is synced. Both are synced after a fresh create
// and again by every retirement before evidence that depends on those names exists.
export function syncAnnotationDirectories(sessionDir, sync = syncDirectory) {
  const root = trainingDir(sessionDir);
  const annotations = path.join(root, 'annotations');
  if (fs.existsSync(annotations)) sync(annotations);
  sync(root);
}

export function writeAnnotationExactFile(sessionDir, detailRef, field, canonical, { sync = syncDirectory } = {}) {
  const root = trainingDir(sessionDir);
  ensureDir(path.join(root, 'annotations'));
  const bytes = JSON.stringify(canonical);
  const segments = annotationExactSegments(detailRef, field);
  try {
    writeContained(root, segments, bytes, { mode: 'create' });
  } catch (error) {
    if (error.code !== 'EXISTS') throw error;
    const existing = openContained(root, segments, { maxBytes: ANNOTATION_MAX_BYTES }).toString('utf8');
    if (existing !== bytes) return { reused: true, conflict: true };
    return { reused: true, conflict: false };
  }
  // The file's bytes were fsynced by writeContained; its name is durable only with the
  // directory entry (POSIX; reported, not claimed, on Windows).
  syncAnnotationDirectories(sessionDir, sync);
  return { reused: false, conflict: false };
}

export function readAnnotationExactFile(sessionDir, detailRef, field) {
  const buf = openContained(trainingDir(sessionDir), annotationExactSegments(detailRef, field), {
    maxBytes: ANNOTATION_MAX_BYTES,
  });
  return JSON.parse(buf.toString('utf8'));
}

function readSecurityJson(sessionDir, segments) {
  return JSON.parse(openContained(sessionDir, segments, {
    maxBytes: SECURITY_READ_MAX_BYTES,
  }).toString('utf8'));
}

function readSecurityEngineState(sessionDir, auth) {
  const engineState = validatePrivateEngineState(readSecurityJson(sessionDir, ['state.json']));
  if (gameEpochOf(engineState.sessionToken) !== auth.gameEpoch) {
    throw coded('PRIVATE_LITERAL_INVALID', 'engine state와 training authority identity가 다릅니다.');
  }
  return engineState;
}

// Q1 M4와 같은 공용 수집기와 완전한 세션 입력을 사용한다. snapshot 행이 가리키는
// handNo는 같은 파일 안의 공격자 입력일 수 있으므로 특정 핸드만 고르지 않는다.
function collectRecoveryDenyLiterals(sessionDir, auth) {
  const players = readSecurityJson(sessionDir, ['players.json']);
  const engineState = readSecurityEngineState(sessionDir, auth);
  const records = [];
  if (engineState.hand) records.push({ ...engineState.hand, handNo: engineState.handNo });
  if (engineState.lastHand) records.push(engineState.lastHand);

  const names = fs.readdirSync(path.join(sessionDir, 'hands'));
  if (!names.some((entry) => HAND_FILE_RE.test(entry))) {
    throw coded('HAND_ARCHIVE_MISSING', 'annotation 복구 보안 술어에 필요한 hand archive가 없습니다.');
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
    if (archived.has(handNo)) {
      throw coded('HAND_ARCHIVE_INVALID', `${name}의 handNo가 중복됩니다.`);
    }
    const record = readSecurityJson(sessionDir, ['hands', name]);
    if (record?.handNo !== handNo) {
      throw coded('HAND_ARCHIVE_INVALID', `${name}의 handNo가 파일명과 다릅니다.`);
    }
    records.push(record);
    archived.add(handNo);
  }
  const lastHandNo = engineState.lastHand?.handNo;
  if (Number.isInteger(lastHandNo)
    && (archives.length !== lastHandNo
      || archives.some(({ handNo }, index) => handNo !== index + 1))) {
    throw coded('HAND_ARCHIVE_MISSING', '완료된 hand archive 연속성이 깨졌습니다.');
  }
  const literals = collectPrivateLiterals({ players, engineState, records });
  if (literals.length === 0 && !emptyPrivateLiteralsAllowed({ players, engineState })) {
    throw coded('DENY_LITERALS_EMPTY', 'deny literal 목록이 비어 있습니다.');
  }
  return literals;
}

// #289: in a multiplayer session a reconstructed explanation meets the live publish rule
// for other participants' hidden cards (assertHostText), hand by hand.
function recoveryHostTextLeaks(sessionDir, auth, projected) {
  const players = readSecurityJson(sessionDir, ['players.json']);
  if (!sessionHasParticipants(players)) return false;
  const engineState = readSecurityEngineState(sessionDir, auth);
  return hostAnnotationLeaks(projected, (handNo) => {
    if (engineState.hand && engineState.handNo === handNo) return { ...engineState.hand, handNo, seats: engineState.seats };
    if (engineState.lastHand?.handNo === handNo) return { ...engineState.lastHand, seats: engineState.seats };
    try {
      const name = `hand-${String(handNo).padStart(4, '0')}.json`;
      return { ...readSecurityJson(sessionDir, ['hands', name]), seats: engineState.seats };
    } catch {
      return null;
    }
  });
}

// The publisher appends one line per refusal it retired (tools/publish.js) through
// tools/rejection-audit.js; reading goes through the same bounded, single-link, non-symlink
// reader. Only a missing log is empty; any other read failure throws and nothing is settled.
function readRejectionRecords(sessionDir) {
  try {
    return readAuditRecords(sessionDir);
  } catch (error) {
    throw coded('REJECTION_EVIDENCE_UNAVAILABLE', '게시 거절 감사 로그를 안전하게 읽지 못했습니다.');
  }
}

function readRetirementEvidence(sessionDir) {
  try {
    return readEvidenceFile(sessionDir);
  } catch {
    throw coded('REJECTION_EVIDENCE_UNAVAILABLE', '비공개 폐기 증거를 안전하게 읽지 못했습니다.');
  }
}

// The digest of the attempt the publisher still holds, or null when there is none. An attempt
// that cannot be read safely is not "absent": nothing is settled while it is in doubt.
function recordedAttemptSha256(sessionDir) {
  // The bounded, preinspected, non-blocking reader of tools/rejection-audit.js: a FIFO, a link,
  // a hard link or an oversize entry at the attempt's name is refused without opening it in a
  // way that could block this process, and reads as "in doubt", never as absent.
  let read;
  try {
    read = readAttemptFile(sessionDir);
  } catch {
    throw coded('REJECTION_EVIDENCE_UNAVAILABLE', '기록된 게시 시도를 안전하게 읽지 못했습니다.');
  }
  if (read.absent) return null;
  try {
    return sha256Hex(JSON.stringify(JSON.parse(read.raw)?.body ?? null));
  } catch {
    throw coded('REJECTION_EVIDENCE_UNAVAILABLE', '기록된 게시 시도가 JSON이 아닙니다.');
  }
}

// #274 local artifact integrity: every lookup a retirement makes into the authority's maps —
// items, the annotation queue, an item's annotations — must land on an OWN, registered,
// plain record. A key such as __proto__ or constructor resolves through the prototype chain
// on a plain object; crafted evidence naming it must never read Object.prototype as an
// evaluation, restore a file for it, or write a disposition onto it. Legitimate own keys are
// unaffected (no name blacklist): membership is decided by hasOwnProperty alone.
function ownRecord(map, key) {
  if (!plainObject(map) || typeof key !== 'string' || key.length === 0) return null;
  if (!Object.prototype.hasOwnProperty.call(map, key)) return null;
  const value = map[key];
  return plainObject(value) ? value : null;
}
// A registered evaluation: an own item whose identity parses and whose payload digest is one.
function ownEvaluationItem(auth, evaluationId) {
  const item = ownRecord(auth?.items, evaluationId);
  if (!item) return null;
  try { assertEvaluationId(evaluationId); } catch { return null; }
  if (!SHA256_RE.test(item.payloadSha256 ?? '')) return null;
  return item;
}
const ownQueued = (auth, evaluationId, field) => ownRecord(ownRecord(auth?.annotationQueue, evaluationId), field);
const ownAnnotation = (item, field) => ownRecord(ownRecord(item, 'annotations'), field);

const evidenceItemsOf = (annotationAuthority) => annotationAuthority.items.map((entry) => ({
  evaluationId: entry?.evaluationId, field: entry?.field, valueSha256: entry?.valueSha256,
}));
const sameItems = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length
  && a.every((entry, i) => plainObject(entry) && entry.evaluationId === b[i].evaluationId
    && entry.field === b[i].field && entry.valueSha256 === b[i].valueSha256);

// The private evidence proves a retirement only when it is internally exact (its body hashes
// to the digest it names, every body annotation is bound by its authority and proof), belongs
// to this game, names a retirable refusal and a well-formed verified relay identity, and the
// digest-only audit line the publisher wrote after it agrees on every field. Returns the
// matching audit record; anything else throws and nothing is settled.
function verifyRetirementEvidence(sessionDir, evidence, auth) {
  const invalid = () => coded('REJECTION_EVIDENCE_INVALID', '비공개 폐기 증거가 이 게임·본문에 묶이지 않습니다.');
  if (!plainObject(evidence) || evidence.schemaVersion !== 1
    || !Number.isSafeInteger(evidence.publishId)
    || !SHA256_RE.test(evidence.bodySha256 ?? '')
    || evidence.expectedGameEpoch !== auth.gameEpoch
    || !isRetirableAnnotationRejection(evidence.httpStatus, evidence.serverCode)
    || !plainObject(evidence.body) || evidence.body.publishId !== evidence.publishId
    || sha256Hex(JSON.stringify(evidence.body)) !== evidence.bodySha256
    || !isAnnotationOnlyAttempt({ body: evidence.body, annotationAuthority: evidence.annotationAuthority })
    || evidence.annotationAuthority.expectedGameEpoch !== auth.gameEpoch
    || !Array.isArray(evidence.annotationAuthority.items)
    || evidence.annotationAuthority.items.length !== evidence.body.trainingAnnotations.length
    || evidence.annotationAuthority.items.length === 0) throw invalid();
  const binding = evidence.relayBinding;
  if (!plainObject(binding) || !Number.isSafeInteger(binding.pid) || binding.pid < 1
    || typeof binding.startTime !== 'string' || binding.startTime.length === 0 || binding.startTime.length > 128
    || !Number.isInteger(binding.port) || binding.port < 1 || binding.port > 65535) throw invalid();
  const items = evidenceItemsOf(evidence.annotationAuthority);
  const itemKeys = items.map((entry) => `${entry.evaluationId}:${entry.field}`);
  if (new Set(itemKeys).size !== items.length) throw invalid();
  // One-to-one membership: every note is a distinct identity bound to its item, and every item
  // is named by a note — the audit line may only name what the relay actually judged.
  const named = new Set();
  evidence.body.trainingAnnotations.forEach((note) => {
    const bound = plainObject(note)
      ? items.find((entry) => entry.evaluationId === note.evaluationId && entry.field === note.field)
      : null;
    if (!bound || note.valueSha256 !== bound.valueSha256 || !SHA256_RE.test(bound.valueSha256 ?? '')
      || note.annotationProof?.valueSha256 !== bound.valueSha256
      || note.annotationProof?.id !== publicProofId(`${bound.evaluationId}:${bound.field}`)) throw invalid();
    // The note's actual value must BE the digest it claims: the projection is recomputed from
    // its field, status and value against the item's payload digest, whether or not the
    // canonical file exists. A value that disagrees with an unchanged digest and proof is
    // forged evidence, never a disposition — the claimed digests alone prove nothing. The
    // item itself must be an OWN registered evaluation (never an inherited property) and the
    // field a plain name.
    if (typeof bound.field !== 'string' || !/^[a-z][A-Za-z0-9]{0,31}$/.test(bound.field)) throw invalid();
    const item = ownEvaluationItem(auth, bound.evaluationId);
    if (!item) throw invalid();
    let projected;
    try {
      projected = projectTrainingAnnotation({
        evaluationId: bound.evaluationId, payloadSha256: item.payloadSha256,
        field: bound.field, status: note.status, value: note.value,
      });
    } catch {
      throw invalid();
    }
    if (projected.valueSha256 !== bound.valueSha256) throw invalid();
    const key = `${bound.evaluationId}:${bound.field}`;
    if (named.has(key)) throw invalid();
    named.add(key);
  });
  if (itemKeys.some((key) => !named.has(key))) throw invalid();
  const record = readRejectionRecords(sessionDir).findLast((row) => (
    plainObject(row)
    && row.schemaVersion === 1
    && row.publishId === evidence.publishId
    && row.bodySha256 === evidence.bodySha256
    && row.expectedGameEpoch === evidence.expectedGameEpoch
    && row.httpStatus === evidence.httpStatus
    && row.serverCode === evidence.serverCode
    && sameItems(row.items, items)
  ));
  if (!record) throw coded('REJECTION_EVIDENCE_MISSING', '게시 거절의 영속 감사 기록이 없습니다.');
  return record;
}

// Idempotent disposition of one proven retirement. A body of one annotation retires it — out
// of the queue, kept on the item with the refusal for audit. A body of several cannot say
// which one was refused, so each stays queued but is marked (once per refused body) to be sent
// alone; the next flush then isolates the refused one. Entries already settled (published,
// retired, or no longer queued with that digest) are skipped, so a replay after an
// interruption changes nothing a first pass already did.
// #274 rollback: the refusal disposition of a proven value when its queue entry is absent. A
// permitted crash may restore the authority from before the seal that queued the annotation
// (the seal is a rename into training/ whose entry was not yet synced) while the exact
// annotation file, the evidence and the audit survive; the hand pipeline would then find the
// exact file and seal — and send — the refused value again. The item's annotation is given the
// refusal for that exact digest (status from the evidence's own note, its canonical value left
// on disk untouched); an annotation that is published, that carries another digest, or that
// already holds the refusal is left exactly as it is. True when a disposition was recorded.
function disposeAbsentQueued(auth, entry, record, notes) {
  const item = ownEvaluationItem(auth, entry.evaluationId);
  if (!item) return false;
  const rejection = {
    publishId: record.publishId, httpStatus: record.httpStatus, serverCode: record.serverCode, at: record.at,
  };
  if (!ownRecord(item, 'annotations')) item.annotations = {};
  const annotation = ownAnnotation(item, entry.field);
  if (!annotation) {
    const note = (notes ?? []).find((row) => plainObject(row)
      && row.evaluationId === entry.evaluationId && row.field === entry.field);
    item.annotations[entry.field] = {
      status: note?.status === 'unavailable' ? 'unavailable' : 'ready',
      valueSha256: entry.valueSha256,
      published: false,
      publishFailed: 'rejected',
      rejection,
    };
    return true;
  }
  if (annotation.published === true || annotation.valueSha256 !== entry.valueSha256
    || annotation.publishFailed === 'rejected') return false;
  annotation.publishFailed = 'rejected';
  annotation.rejection = rejection;
  return true;
}

function applyRetirement(auth, record, notes = []) {
  const alone = record.items.length === 1;
  const result = { retired: 0, isolated: 0, skipped: 0 };
  let changed = false;
  for (const entry of record.items) {
    const queued = ownQueued(auth, entry.evaluationId, entry.field);
    if (!queued || queued.published || queued.valueSha256 !== entry.valueSha256) {
      if (alone && !queued && disposeAbsentQueued(auth, entry, record, notes)) {
        changed = true;
        result.retired += 1;
        continue;
      }
      result.skipped += 1;
      continue;
    }
    if (!alone) {
      if (queued.solo !== true || queued.isolatedBy !== record.bodySha256) {
        queued.solo = true;
        queued.isolatedBy = record.bodySha256;
        queued.rejections = (queued.rejections ?? 0) + 1;
        changed = true;
      }
      result.isolated += 1;
      continue;
    }
    removeQueuedAnnotation(auth, entry.evaluationId, entry.field);
    const annotation = ownAnnotation(ownEvaluationItem(auth, entry.evaluationId), entry.field);
    if (annotation) {
      annotation.publishFailed = 'rejected';
      annotation.rejection = {
        publishId: record.publishId,
        httpStatus: record.httpStatus,
        serverCode: record.serverCode,
        at: record.at,
      };
    }
    changed = true;
    result.retired += 1;
  }
  return { result, changed };
}

function snapshotAnnotationRow(snapshot, evaluationId, field) {
  const byId = snapshot?.trainingAnnotations;
  if (!plainObject(byId) || !Object.hasOwn(byId, evaluationId)) return null;
  const fields = byId[evaluationId];
  if (!plainObject(fields) || !Object.hasOwn(fields, field)) return null;
  return fields[field];
}

function snapshotMachineProvesPayload(sessionDir, auth, item, snapshot, payloadSha256) {
  if (!SHA256_RE.test(payloadSha256)) return false;
  const rows = Array.isArray(snapshot?.training)
    ? snapshot.training.filter((row) => row?.evaluationId === item.evaluationId)
    : [];
  if (rows.length !== 1) return false;
  const machine = rows[0];
  if (!plainObject(machine) || machine.payloadSha256 !== payloadSha256) return false;
  const withoutExplanation = { ...machine };
  delete withoutExplanation.explanation;
  let projected;
  try {
    projected = projectTrainingSummary(withoutExplanation);
  } catch {
    return false;
  }
  if (projected.evaluationId !== item.evaluationId
    || projected.payloadSha256 !== item.payloadSha256) return false;
  if (payloadSha256 === item.payloadSha256) return true;
  if (!Object.hasOwn(machine, 'explanation')
    || legacyTrainingPayloadSha256(machine) !== payloadSha256) return false;
  try {
    const marker = validateMigrationMarker(readMarker(sessionDir));
    if (!marker || !['session-done', 'complete'].includes(marker.status)) return false;
    const map = readDigestMapForMigration(sessionDir);
    validateV2AuthorityAgainstMap(auth, map);
    const mapping = map.byEvaluationId[item.evaluationId];
    return mapping?.old === payloadSha256
      && mapping.new === item.payloadSha256
      && map.oldToNew[payloadSha256] === item.payloadSha256;
  } catch {
    return false;
  }
}

function validateRecoverySnapshotRow(sessionDir, auth, item, field, annotation, snapshot) {
  const row = snapshotAnnotationRow(snapshot, item.evaluationId, field);
  if (!plainObject(row)
    || row.evaluationId !== item.evaluationId
    || row.field !== field
    || typeof row.payloadSha256 !== 'string') return null;
  let projected;
  try {
    projected = projectTrainingAnnotation(row);
  } catch {
    return null;
  }
  if (typeof row.valueSha256 !== 'string'
    || row.valueSha256 !== projected.valueSha256
    || projected.valueSha256 !== annotation.valueSha256
    || !snapshotMachineProvesPayload(
      sessionDir,
      auth,
      item,
      snapshot,
      projected.payloadSha256,
    )) return null;
  try {
    if (field === 'explanation'
      && (textLeaksPrivate(projected.value, collectRecoveryDenyLiterals(sessionDir, auth))
        || recoveryHostTextLeaks(sessionDir, auth, projected))) {
      return null;
    }
    if (field === 'exploit' && readSecurityEngineState(sessionDir, auth).gameOver !== true) {
      return null;
    }
  } catch {
    return null;
  }
  return projected;
}

function removeQueuedAnnotation(auth, evaluationId, field) {
  const queued = ownRecord(auth.annotationQueue, evaluationId);
  if (!queued) return;
  if (Object.prototype.hasOwnProperty.call(queued, field)) delete queued[field];
  if (Object.keys(queued).length === 0) delete auth.annotationQueue[evaluationId];
}

// `except`: items the annotation flush holds back (#504). Whether their files can be restored is asked when they may go.
function reconcileAnnotationQueueUnlocked(sessionDir, auth, { except = [] } = {}) {
  if (!auth) return {
    reconstructed: 0, responseLost: 0, stale: 0, dropped: 0, notices: [],
  };
  let snapshot;
  let snapshotRead = false;
  let changed = false;
  let reconstructed = 0;
  let responseLost = 0;
  let stale = 0;
  let dropped = 0;
  const notices = [];
  for (const [evaluationId, fields] of Object.entries(auth.annotationQueue ?? {})) {
    if (except.includes(evaluationId)) continue;
    const item = auth.items?.[evaluationId];
    for (const [field, queued] of Object.entries(fields ?? {})) {
      if (queued?.published) continue;
      let exactError = null;
      try {
        readAnnotationExactFile(sessionDir, item?.detailRef, field);
        continue;
      } catch (error) {
        exactError = error;
      }
      const annotation = item?.annotations?.[field];
      let canonical = null;
      let responseWasLost = false;
      if (exactError?.code === 'ENOENT' && annotation?.status === 'unavailable') {
        const projected = projectTrainingAnnotation({
          evaluationId,
          payloadSha256: item.payloadSha256,
          field,
          status: 'unavailable',
          value: null,
        });
        if (projected.valueSha256 === annotation.valueSha256
          && projected.valueSha256 === queued?.valueSha256) {
          canonical = { field, status: 'unavailable', value: null };
        }
      } else if (exactError?.code === 'ENOENT' && annotation?.status === 'ready') {
        if (!snapshotRead) {
          snapshotRead = true;
          try {
            snapshot = readSecurityJson(sessionDir, ['ui-snapshot.json']);
          } catch {
            snapshot = null;
          }
        }
        const projected = validateRecoverySnapshotRow(
          sessionDir,
          auth,
          item,
          field,
          annotation,
          snapshot,
        );
        if (projected && projected.valueSha256 === queued?.valueSha256) {
          canonical = { field, status: projected.status, value: projected.value };
          responseWasLost = projected.payloadSha256 === item.payloadSha256;
        }
      }

      if (canonical) {
        let written;
        try {
          written = writeAnnotationExactFile(sessionDir, item.detailRef, field, canonical);
        } catch {
          written = { conflict: true };
        }
        if (!written.conflict) {
          reconstructed += 1;
          if (responseWasLost) {
            annotation.published = true;
            removeQueuedAnnotation(auth, evaluationId, field);
            responseLost += 1;
            changed = true;
          } else if (annotation.status === 'ready') {
            stale += 1;
          }
          continue;
        }
      }

      removeQueuedAnnotation(auth, evaluationId, field);
      if (annotation) annotation.publishFailed = 'exact-file-missing';
      notices.push(`annotation exact-file 복구 실패: ${evaluationId}:${field}`);
      dropped += 1;
      changed = true;
    }
  }
  if (changed) persistAuth(sessionDir, auth);
  return {
    reconstructed, responseLost, stale, dropped, notices,
  };
}

function currentPayloadFor(id, payloadSha256, items, digestMap) {
  const current = items[id]?.payloadSha256;
  if (typeof current !== 'string' || typeof payloadSha256 !== 'string') return null;
  if (payloadSha256 === current) return current;
  return digestMap?.oldToNew?.[payloadSha256] === current ? current : null;
}

function resolveV1Attempt(sessionDir, items, { gameEpoch, digestMap } = {}) {
  const attemptFile = path.join(sessionDir, '.publish-attempt.json');
  let record;
  try {
    const read = readAttemptFile(sessionDir);
    if (read.absent) {
      return {
        resolved: false, applied: false, appliedIds: [], appliedAnnotationIds: [],
      };
    }
    record = JSON.parse(read.raw);
  } catch {
    throw coded('TRAINING_MIGRATION_CORRUPT', 'publish attempt 파일을 안전하게 읽을 수 없습니다.');
  }
  const trainingAuthz = record.trainingAuthority;
  const bodyTraining = Array.isArray(record.body?.training) ? record.body.training : [];
  const isTrainingAttempt = Boolean(trainingAuthz) || bodyTraining.length > 0;
  if (!isTrainingAttempt) {
    return {
      resolved: false, applied: false, appliedIds: [], appliedAnnotationIds: [],
    };
  }
  const epochPattern = /^[0-9a-f]{64}$/;
  if (!epochPattern.test(gameEpoch)
    || !epochPattern.test(record.expectedGameEpoch)
    || !epochPattern.test(trainingAuthz?.expectedGameEpoch)
    || record.expectedGameEpoch !== gameEpoch
    || trainingAuthz?.expectedGameEpoch !== gameEpoch) {
    throw coded('TRAINING_MIGRATION_CORRUPT', 'publish attempt epoch가 authority와 일치하지 않습니다.');
  }
  const attemptId = record.body?.publishId;
  if (!Number.isSafeInteger(attemptId) || attemptId <= 0) {
    throw coded('TRAINING_MIGRATION_CORRUPT', 'publish attempt id가 올바르지 않습니다.');
  }
  const authorityEntries = Array.isArray(trainingAuthz?.items)
    ? trainingAuthz.items
    : (trainingAuthz?.evaluationId ? [trainingAuthz] : []);
  if (bodyTraining.length === 0 || authorityEntries.length === 0) {
    throw coded('TRAINING_MIGRATION_CORRUPT', 'training publish attempt 항목이 비어 있습니다.');
  }
  const collectEntries = (entries, label, { verifyBody = false } = {}) => {
    const collected = new Map();
    for (const entry of entries) {
      if (!plainObject(entry) || typeof entry.evaluationId !== 'string'
        || typeof entry.payloadSha256 !== 'string' || collected.has(entry.evaluationId)) {
        throw coded('TRAINING_MIGRATION_CORRUPT', `${label} 항목이 올바르지 않습니다.`);
      }
      const current = currentPayloadFor(entry.evaluationId, entry.payloadSha256, items, digestMap);
      if (!current) {
        throw coded('TRAINING_MIGRATION_CORRUPT', `${label} digest가 authority와 일치하지 않습니다.`);
      }
      if (verifyBody) {
        if (entry.payloadSha256 === current && Object.hasOwn(entry, 'explanation')) {
          throw coded('TRAINING_MIGRATION_CORRUPT', `${label} current body에 unsigned explanation이 있습니다.`);
        }
        let recomputed;
        try {
          recomputed = entry.payloadSha256 === current
            ? projectTrainingSummary(entry).payloadSha256
            : legacyTrainingPayloadSha256(entry);
        } catch {
          throw coded('TRAINING_MIGRATION_CORRUPT', `${label} body가 올바르지 않습니다.`);
        }
        if (recomputed !== entry.payloadSha256) {
          throw coded('TRAINING_MIGRATION_CORRUPT', `${label} body digest가 일치하지 않습니다.`);
        }
      }
      collected.set(entry.evaluationId, entry.payloadSha256);
    }
    return collected;
  };
  const authorityById = collectEntries(authorityEntries, 'training authority');
  const bodyById = collectEntries(bodyTraining, 'training publish', { verifyBody: true });
  if (authorityById.size !== bodyById.size
    || [...authorityById].some(([id, digest]) => bodyById.get(id) !== digest)) {
    throw coded('TRAINING_MIGRATION_CORRUPT', 'attempt body와 authority 항목 집합이 다릅니다.');
  }
  const payloadById = bodyById;
  let legacyAttempt = false;
  for (const [id, digest] of payloadById) {
    if (digest !== items[id].payloadSha256) legacyAttempt = true;
  }
  const evalIds = [...payloadById.keys()];
  let snapshotPublishId = 0;
  let snapshotTraining = [];
  try {
    const snap = JSON.parse(openContained(sessionDir, ['ui-snapshot.json'], {
      maxBytes: 4_000_000,
    }).toString('utf8'));
    if (snap.publishId !== undefined && !Number.isSafeInteger(snap.publishId)) {
      throw coded('TRAINING_MIGRATION_CORRUPT', 'ui snapshot publishId가 올바르지 않습니다.');
    }
    snapshotPublishId = snap.publishId ?? 0;
    snapshotTraining = Array.isArray(snap.training) ? snap.training : [];
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw coded('TRAINING_MIGRATION_CORRUPT', 'ui snapshot evidence를 안전하게 읽을 수 없습니다.');
    }
  }
  const snapshotById = new Map();
  for (const row of snapshotTraining) {
    if (!plainObject(row) || typeof row.evaluationId !== 'string'
      || snapshotById.has(row.evaluationId)) {
      throw coded('TRAINING_MIGRATION_CORRUPT', 'ui snapshot training 항목이 올바르지 않습니다.');
    }
    const current = currentPayloadFor(row.evaluationId, row.payloadSha256, items, digestMap);
    if (!current) {
      throw coded('TRAINING_MIGRATION_CORRUPT', 'ui snapshot training digest가 authority와 일치하지 않습니다.');
    }
    const recomputed = row.payloadSha256 === current
      ? projectTrainingSummary(row).payloadSha256
      : legacyTrainingPayloadSha256(row);
    if (recomputed !== row.payloadSha256) {
      throw coded('TRAINING_MIGRATION_CORRUPT', 'ui snapshot training body digest가 일치하지 않습니다.');
    }
    snapshotById.set(row.evaluationId, row);
  }
  const applied = snapshotPublishId >= attemptId && evalIds.every((id) => {
    const row = snapshotById.get(id);
    return Boolean(currentPayloadFor(id, row?.payloadSha256, items, digestMap));
  });
  const appliedIds = [];
  const appliedAnnotationIds = [];
  const legacyExplanationIds = new Set(bodyTraining
    .filter((row) => row
      && Object.hasOwn(row, 'explanation')
      && row.payloadSha256 !== items[row.evaluationId]?.payloadSha256)
    .map((row) => row.evaluationId));
  let changed = false;
  if (applied) {
    for (const id of evalIds) {
      if (!items[id]) continue;
      if (items[id].status !== 'published' || items[id].consumers?.published !== true) changed = true;
      items[id].status = 'published';
      items[id].consumers = { ...(items[id].consumers ?? {}), published: true };
      appliedIds.push(id);
      if (legacyExplanationIds.has(id) && items[id].annotations?.explanation) {
        if (items[id].annotations.explanation.published !== true) changed = true;
        items[id].annotations.explanation.published = true;
        appliedAnnotationIds.push(id);
      }
    }
  }
  return {
    resolved: true, applied, legacyAttempt, appliedIds, appliedAnnotationIds, attemptFile, changed,
  };
}

function rewriteJsonlFromItems(sessionDir, auth, { writeTextSecure: writeText = writeTextSecure } = {}) {
  const lines = Object.values(auth.items ?? {})
    .sort((left, right) => (left.handNo ?? 0) - (right.handNo ?? 0)
      || String(left.evaluationId).localeCompare(String(right.evaluationId)))
    .map((item) => JSON.stringify(item.summary));
  writeText(evaluationsPath(sessionDir), lines.length ? `${lines.join('\n')}\n` : '');
}

function migrationWriters(overrides = {}) {
  return {
    writeJsonSecure: overrides.writeJsonSecure ?? writeJsonSecure,
    writeTextSecure: overrides.writeTextSecure ?? writeTextSecure,
    unlinkSync: overrides.unlinkSync ?? ((file) => fs.unlinkSync(file)),
  };
}

function sessionDoneMarker() {
  return {
    status: 'session-done',
    at: new Date().toISOString(),
    digestMapRef: '.digest-map-v2.json',
  };
}

function removeMigrationFile(file) {
  try {
    if (fs.lstatSync(file).isFile()) fs.unlinkSync(file);
  } catch { /* rollback cleanup is best-effort; the original failure remains authoritative */ }
}

function migrationNotices(auth) {
  const overCap = Object.values(auth?.items ?? {}).filter(
    (item) => item.annotations?.explanation?.sealReason === 'LEGACY_OVER_CAP',
  ).length;
  return overCap > 0
    ? [`legacy explanation ${overCap}건 상한 초과 → unavailable`]
    : [];
}

function migrationResult(auth, { includeNotices = false } = {}) {
  return auth ? { ...auth, notices: includeNotices ? migrationNotices(auth) : [] } : null;
}

function finishResolvedAttempt(sessionDir, auth, writers, digestMap) {
  const attempt = resolveV1Attempt(sessionDir, auth.items ?? {}, {
    gameEpoch: auth.gameEpoch,
    digestMap,
  });
  if (!attempt.resolved) return false;
  let changed = attempt.changed;
  for (const id of attempt.appliedIds) {
    if (Object.prototype.hasOwnProperty.call(auth.publishQueue ?? {}, id)) {
      delete auth.publishQueue[id];
      changed = true;
    }
  }
  for (const id of attempt.appliedAnnotationIds) {
    if (auth.annotationQueue?.[id]?.explanation) {
      delete auth.annotationQueue[id].explanation;
      if (Object.keys(auth.annotationQueue[id]).length === 0) delete auth.annotationQueue[id];
      changed = true;
    }
  }
  if (changed) writers.writeJsonSecure(authPath(sessionDir), auth);
  const shouldDelete = attempt.applied || attempt.legacyAttempt;
  if (shouldDelete) writers.unlinkSync(attempt.attemptFile);
  return changed || shouldDelete;
}

function validateLegacySources(sessionDir, auth) {
  if (!plainObject(auth?.items)) {
    throw coded('TRAINING_MIGRATION_CORRUPT', 'v1 training authority items가 올바르지 않습니다.');
  }
  const rows = readJsonl(evaluationsPath(sessionDir));
  const rowById = new Map();
  for (const row of rows) {
    if (!plainObject(row) || typeof row.evaluationId !== 'string') {
      throw coded('TRAINING_MIGRATION_CORRUPT', 'legacy evaluations.jsonl 항목이 올바르지 않습니다.');
    }
    if (rowById.has(row.evaluationId)) {
      if (JSON.stringify(rowById.get(row.evaluationId)) !== JSON.stringify(row)) {
        throw coded('TRAINING_MIGRATION_CORRUPT', 'legacy evaluations.jsonl 중복 항목이 충돌합니다.');
      }
      continue;
    }
    rowById.set(row.evaluationId, row);
  }
  for (const [id, item] of Object.entries(auth.items)) {
    const row = rowById.get(id);
    if (!plainObject(item) || item.evaluationId !== id || typeof item.payloadSha256 !== 'string'
      || (row && (row.evaluationId !== id
        || row.payloadSha256 !== item.payloadSha256
        || legacyTrainingPayloadSha256(row) !== item.payloadSha256))) {
      throw coded('TRAINING_MIGRATION_CORRUPT', 'legacy authority와 JSONL digest가 일치하지 않습니다.');
    }
    const expectedRef = detailRefOf(id);
    const detailRef = item.detailRef ?? row?.detailRef ?? expectedRef;
    const detailSha256 = item.detailSha256 ?? row?.detailSha256;
    if (detailRef !== expectedRef || (row && row.detailRef !== expectedRef)
      || typeof detailSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(detailSha256)
      || (row?.detailSha256 !== undefined && row.detailSha256 !== detailSha256)) {
      throw coded('TRAINING_MIGRATION_CORRUPT', 'legacy detail identity가 올바르지 않습니다.');
    }
    let detailRaw;
    try {
      detailRaw = openContained(trainingDir(sessionDir), ['details', `${detailRef}.json`], {
        maxBytes: 1_000_000,
      }).toString('utf8');
    } catch {
      throw coded('TRAINING_MIGRATION_CORRUPT', 'legacy detail 파일을 안전하게 읽을 수 없습니다.');
    }
    let detail;
    try {
      detail = JSON.parse(detailRaw);
    } catch {
      throw coded('TRAINING_MIGRATION_CORRUPT', 'legacy detail JSON이 올바르지 않습니다.');
    }
    if (sha256Hex(detailRaw) !== detailSha256 || detail?.evaluationId !== id) {
      throw coded('TRAINING_MIGRATION_CORRUPT', 'legacy detail digest가 일치하지 않습니다.');
    }
  }
  return { rows, rowById };
}

function migrateV1ToV2Unlocked(sessionDir, auth, { storeDir, io = {} } = {}) {
  const writers = migrationWriters(io);
  const marker = validateMigrationMarker(readMarker(sessionDir));
  if (auth.schemaVersion === 2) {
    validateV2Items(auth);
    let resumedMigration = false;
    if (marker?.status === 'in-progress') {
      const digestMap = readDigestMapForMigration(sessionDir);
      validateV2AuthorityAgainstMap(auth, digestMap);
      rewriteJsonlFromItems(sessionDir, auth, writers);
      writers.writeJsonSecure(markerPath(sessionDir), sessionDoneMarker());
      finishResolvedAttempt(sessionDir, auth, writers, digestMap);
      resumedMigration = true;
    } else if (marker?.status === 'session-done' || marker?.status === 'complete') {
      if (fs.existsSync(path.join(sessionDir, '.publish-attempt.json'))) {
        const digestMap = readDigestMapForMigration(sessionDir);
        validateV2AuthorityAgainstMap(auth, digestMap);
        resumedMigration = finishResolvedAttempt(sessionDir, auth, writers, digestMap);
      }
    }
    return migrationResult(auth, { includeNotices: resumedMigration });
  }
  if (auth.schemaVersion !== 1) {
    throw coded('UNSUPPORTED_TRAINING_AUTHORITY', `schema ${auth.schemaVersion}`);
  }
  if (auth.ownerHistory !== undefined && !Array.isArray(auth.ownerHistory)) {
    throw coded('TRAINING_OWNER_HISTORY_INVALID', 'training ownerHistory가 배열이 아닙니다.');
  }

  const { rows, rowById } = validateLegacySources(sessionDir, auth);

  try {
    writers.writeJsonSecure(markerPath(sessionDir), {
      status: 'in-progress',
      at: new Date().toISOString(),
    });

    const oldToNew = {};
    const byEvaluationId = {};
    const newItems = {};
    const newQueue = {};
    const annotationQueue = {};
    const pending = auth.pending && typeof auth.pending === 'object' && !Array.isArray(auth.pending)
      ? { ...auth.pending }
      : {};
    const processed = storeDir ? loadProcessed(storeDir) : {};
    const mistakeIds = storeDir ? loadMistakeIds(storeDir) : new Set();

    for (const [id, item] of Object.entries(auth.items ?? {})) {
      const row = rowById.get(id);
      const detailRef = item.detailRef ?? row?.detailRef ?? detailRefOf(id);
      let evaluation = null;
      try {
        evaluation = readJsonSecure(path.join(detailsDir(sessionDir), `${detailRef}.json`));
      } catch {
        evaluation = row ?? null;
      }
      const explanation = row && Object.prototype.hasOwnProperty.call(row, 'explanation')
        ? row.explanation
        : null;
      let summary;
      if (evaluation?.evaluationId) {
        summary = toPublicSummary(evaluation, {
          handNo: item.handNo ?? row?.handNo,
          detailRef,
          detailSha256: item.detailSha256 ?? row?.detailSha256,
        });
      } else if (row) {
        const rest = { ...row };
        delete rest.explanation;
        delete rest.payloadSha256;
        summary = projectTrainingSummary({
          ...rest,
          recommendedTruncated: rest.recommendedTruncated === true,
        });
      } else {
        continue;
      }
      oldToNew[item.payloadSha256] = summary.payloadSha256;
      byEvaluationId[id] = { old: item.payloadSha256, new: summary.payloadSha256 };

      const annotations = {};
      const projectedLegacy = legacyExplanationAnnotation(explanation);
      const legacyAnnotation = projectedLegacy?.status === 'ready'
        && !coachingClaimAllowed(projectedLegacy.value)
        ? { status: 'unavailable', value: null, sealReason: 'LEGACY_AUTHORITY_FORBIDDEN' }
        : projectedLegacy;
      if (legacyAnnotation) {
        const projected = projectTrainingAnnotation({
          evaluationId: id,
          payloadSha256: summary.payloadSha256,
          field: 'explanation',
          status: legacyAnnotation.status,
          value: legacyAnnotation.value,
        });
        annotations.explanation = {
          status: legacyAnnotation.status,
          valueSha256: projected.valueSha256,
          published: item.status === 'published',
          ...(legacyAnnotation.sealReason ? { sealReason: legacyAnnotation.sealReason } : {}),
        };
        const written = writeAnnotationExactFile(sessionDir, summary.detailRef, 'explanation', {
          field: 'explanation',
          status: legacyAnnotation.status,
          value: legacyAnnotation.value,
        });
        if (written.conflict) {
          throw coded('ANNOTATION_CONFLICT', 'legacy explanation exact-file이 기존 값과 다릅니다.');
        }
        if (item.status !== 'published') {
          annotationQueue[id] = annotationQueue[id] ?? {};
          annotationQueue[id].explanation = {
            evaluationId: id,
            field: 'explanation',
            valueSha256: projected.valueSha256,
            payloadSha256: summary.payloadSha256,
            published: false,
          };
        }
      }

      newItems[id] = {
        status: item.status === 'published' ? 'published' : 'evaluated',
        handNo: item.handNo,
        decisionId: item.decisionId,
        evaluationId: id,
        payloadSha256: summary.payloadSha256,
        detailRef: summary.detailRef,
        detailSha256: item.detailSha256 ?? summary.detailSha256,
        summary,
        consumers: {
          published: item.status === 'published',
          profiled: Object.prototype.hasOwnProperty.call(processed, id),
          banked: mistakeIds.has(id),
        },
        annotations,
      };
    }

    const digestMap = { schemaVersion: 1, oldToNew, byEvaluationId };
    const attempt = resolveV1Attempt(sessionDir, newItems, {
      gameEpoch: auth.gameEpoch,
      digestMap,
    });
    for (const id of attempt.appliedAnnotationIds) {
      if (annotationQueue[id]?.explanation) {
        delete annotationQueue[id].explanation;
        if (Object.keys(annotationQueue[id]).length === 0) delete annotationQueue[id];
      }
    }
    for (const [id, item] of Object.entries(newItems)) {
      if (item.status === 'published') continue;
      newQueue[id] = {
        evaluationId: id,
        handNo: item.handNo,
        payloadSha256: item.payloadSha256,
      };
    }

    const v2 = {
      schemaVersion: 2,
      gameEpoch: auth.gameEpoch,
      ownerSessionId: auth.ownerSessionId,
      ...(auth.ownerHistory !== undefined ? { ownerHistory: [...auth.ownerHistory] } : {}),
      items: newItems,
      publishQueue: newQueue,
      pending,
      annotationQueue,
      solveTasks: {},
    };
    writers.writeJsonSecure(digestMapPath(sessionDir), digestMap);
    writers.writeJsonSecure(authPath(sessionDir), v2);
    rewriteJsonlFromItems(sessionDir, v2, writers);
    writers.writeJsonSecure(markerPath(sessionDir), sessionDoneMarker());
    if (attempt.resolved) writers.unlinkSync(attempt.attemptFile);
    return migrationResult(v2, { includeNotices: true });
  } catch (error) {
    let diskAuthority = null;
    try {
      diskAuthority = readJsonSecure(authPath(sessionDir));
    } catch {
      // Without readable disk truth, do not guess that a commit did or did not happen.
    }
    if (diskAuthority?.schemaVersion === 1) {
      removeMigrationFile(markerPath(sessionDir));
      removeMigrationFile(digestMapPath(sessionDir));
    }
    throw error;
  }
}

// 한 세션의 authority는 그 세션 소유다. 죽은 줄 알았던 이전 owner가 살아 돌아와
// 쓰면 두 사이드카가 같은 파일을 갈라 쓰게 된다 — 소유자가 다르면 거부한다.
function assertOwner(auth, owner) {
  const current = auth.ownerSessionId;
  if (typeof current !== 'string' || current === '') return;
  if (current === owner) return;
  throw coded(
    'TRAINING_OWNER_MISMATCH',
    `training authority는 ${current} 소유입니다(요청: ${owner ?? 'unnamed'}).`,
  );
}

function transferOwnerUnlocked(sessionDir, auth, ownerId, reason) {
  if (!auth) return { transferred: false, authority: null };
  const from = auth.ownerSessionId ?? null;
  if (from === ownerId) return { transferred: false, authority: auth };
  if (auth.ownerHistory !== undefined && !Array.isArray(auth.ownerHistory)) {
    throw coded('TRAINING_OWNER_HISTORY_INVALID', 'training ownerHistory가 배열이 아닙니다.');
  }
  auth.ownerHistory = auth.ownerHistory ?? [];
  auth.ownerSessionId = ownerId;
  const entry = {
    from,
    to: ownerId,
    reason,
    at: new Date().toISOString(),
  };
  auth.ownerHistory.push(entry);
  persistAuth(sessionDir, auth);
  return { transferred: true, entry, authority: auth };
}

function terminalSession(sessionDir) {
  try {
    const state = readJsonSecure(path.join(sessionDir, 'loop-state.json'));
    return state?.phase === 'done' || state?.phase === 'review_published';
  } catch {
    return false;
  }
}

function loadAuthorityUnlocked(sessionDir) {
  try {
    const auth = readJsonSecure(authPath(sessionDir));
    const marker = validateMigrationMarker(readMarker(sessionDir));
    if (auth.schemaVersion === 1) {
      throw coded('TRAINING_AUTHORITY_V1', 'v1 training authority는 명시적으로 마이그레이션해야 합니다.');
    }
    if (auth.schemaVersion !== 2) {
      throw coded('UNSUPPORTED_TRAINING_AUTHORITY', `schema ${auth.schemaVersion}`);
    }
    validateV2Items(auth);
    if (marker?.status === 'in-progress') {
      readDigestMapForMigration(sessionDir);
      throw coded('TRAINING_MIGRATION_INCOMPLETE', 'training authority 마이그레이션이 완료되지 않았습니다.');
    }
    auth.pending = auth.pending && typeof auth.pending === 'object' && !Array.isArray(auth.pending)
      ? auth.pending
      : {};
    auth.annotationQueue = auth.annotationQueue && typeof auth.annotationQueue === 'object'
      && !Array.isArray(auth.annotationQueue)
      ? auth.annotationQueue
      : {};
    auth.publishQueue = auth.publishQueue && typeof auth.publishQueue === 'object'
      && !Array.isArray(auth.publishQueue)
      ? auth.publishQueue
      : {};
    auth.solveTasks = auth.solveTasks && typeof auth.solveTasks === 'object'
      && !Array.isArray(auth.solveTasks)
      ? auth.solveTasks
      : {};
    return auth;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'UNSAFE_PATH') {
      if (error.code === 'UNSAFE_PATH' && fs.existsSync(authPath(sessionDir))) throw error;
    }
    if (error.code === 'ENOENT') return null;
    try {
      fs.accessSync(authPath(sessionDir));
    } catch (accessError) {
      if (accessError.code === 'ENOENT') return null;
    }
    if (['UNSUPPORTED_TRAINING_AUTHORITY', 'TRAINING_AUTHORITY_V1',
      'TRAINING_MIGRATION_INCOMPLETE', 'TRAINING_MIGRATION_CORRUPT'].includes(error.code)) throw error;
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function persistAuth(sessionDir, auth) {
  writeJsonSecure(authPath(sessionDir), auth);
}

// #274: every operation on TRAINING_LOCK — ordinary mutation, accept, mark, consumption,
// migration and retirement alike — is admitted per session inside this process, across
// training control instances, before the filesystem mutex is taken. The mutex (withNamedLock)
// is a cross-process primitive that waits synchronously (Atomics.wait): an in-process caller
// polling it while another in-process caller holds it (a consumer suspended on an await, for
// example) would stall the event loop that holder needs to run its release, and time out as
// LOCKED. Admitted callers wait asynchronously instead, in order; the mutex, its timeout, its
// ownership identity and every proof gate then run exactly as before, and cross-process
// contention still answers LOCKED. Entries are removed once their work has settled, so the map
// holds nothing for a session with no operation in flight. No locked body re-enters the lock
// for the same session (the *Unlocked helpers are the only things called under it), so the
// queue cannot wait on itself. The key is the session's real path, so an alias the store
// contract accepts (trailing slash, `.` segments, a symlink to the same directory) admits to
// the same queue as the path the mutex is taken under.
// A stated boundary (#385 (5), #388 (8)): the mutex itself is taken under the spelling the caller gave
// (path.join(sessionDir, TRAINING_LOCK)), and so is this process's record of a release left unfinished (#362). A
// second spelling of the same session in this process (a symbolic link, relative against absolute, another case or
// a Windows short 8.3 name on a file system that ignores case or keeps short names) whose first
// spelling's release was refused on Windows does not find that record, and meets its own live pid: LOCKED at the
// timeout while the pid file can be read (the last EBUSY instead, where another program holds it without read sharing
// to the deadline), until the record's own retry finishes the release; once repeated failures park that retry
// (#385 (5)), until the first spelling acquires again or the process ends. No caller does that — each process names a
// session one way (the game loop's root). Taking the mutex under the real path instead would change where some
// spellings lock: JavaScript realpath folds `link/..` before following `link`, and path.resolve('D:') adds D:'s
// current directory.
const trainingAdmission = new Map();

function admissionKeyOf(sessionDir) {
  const resolved = path.resolve(sessionDir);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function admitTrainingLock(sessionDir, work) {
  const key = admissionKeyOf(sessionDir);
  const prev = trainingAdmission.get(key) ?? Promise.resolve();
  const run = prev.then(work);
  const tail = run.then(() => {}, () => {});
  trainingAdmission.set(key, tail);
  tail.then(() => {
    if (trainingAdmission.get(key) === tail) trainingAdmission.delete(key);
  });
  return run;
}

function userDecisionsOf(record) {
  if (!record || !Array.isArray(record.decisions)) return [];
  return record.decisions.filter((snap) => snap.actorId === 'user');
}

function collectRecords({ lastHand, handsDir }) {
  const byHand = new Map();
  if (lastHand?.handNo) byHand.set(lastHand.handNo, lastHand);
  if (handsDir && fs.existsSync(handsDir)) {
    for (const name of fs.readdirSync(handsDir)) {
      const match = /^hand-(\d+)\.json$/.exec(name);
      if (!match) continue;
      try {
        const record = JSON.parse(fs.readFileSync(path.join(handsDir, name), 'utf8'));
        if (Number.isInteger(record?.handNo)) byHand.set(record.handNo, record);
      } catch {
        /* unreadable archive is ignored; lastHand may still cover it */
      }
    }
  }
  return [...byHand.values()].sort((a, b) => a.handNo - b.handNo);
}

function recordPendingUnlocked(auth, decisionId, { handNo, reason, causeCode, adapterId } = {}) {
  const existing = auth.pending[decisionId];
  const entry = {
    handNo,
    reason,
    attempts: (existing?.attempts ?? 0) + 1,
    lastTriedAt: new Date().toISOString(),
  };
  const keepAdapter = adapterId ?? existing?.adapterId;
  if (keepAdapter) entry.adapterId = keepAdapter;
  if (causeCode) entry.causeCode = causeCode;
  auth.pending[decisionId] = entry;
  return auth.pending[decisionId];
}

function profileConsumerReady(sessionDir) {
  const marker = validateMigrationMarker(readMarker(sessionDir));
  if (!marker) return true;
  return marker.status === 'complete';
}

function detailIdentityOf(evaluationId) {
  const match = /^([0-9a-f]{64}):(d-\d+-[a-z]+-\d+):([a-z0-9-]{1,64})@(\d+\.\d+\.\d+)$/.exec(evaluationId);
  if (!match) throw coded('LEARNING_DETAIL_IDENTITY_MISMATCH', 'evaluation identity is invalid');
  return { decisionId: match[2], providerId: match[3], providerVersion: match[4] };
}

export function materializeLearningEvaluation(sessionDir, item) {
  if (!item || !item.summary
    || item.summary.evaluationId !== item.evaluationId
    || item.summary.payloadSha256 !== item.payloadSha256) {
    throw coded('LEARNING_DETAIL_IDENTITY_MISMATCH', 'learning summary identity does not match authority');
  }
  let canonicalSummary;
  try {
    canonicalSummary = projectTrainingSummary(item.summary);
  } catch {
    throw coded('LEARNING_DETAIL_PROOF_MISMATCH', 'learning summary is not canonical');
  }
  if (canonicalSummary.payloadSha256 !== item.payloadSha256) {
    throw coded('LEARNING_DETAIL_PROOF_MISMATCH', 'learning summary digest does not match authority');
  }
  const proofDeclared = [
    item.detailRef, item.detailSha256, item.summary.detailRef, item.summary.detailSha256,
  ].some((value) => value !== undefined);
  if (!proofDeclared) {
    verifyEvaluationAssistance(sessionDir,canonicalSummary,item.handNo,item.evaluationId.split(':')[0]);
    return canonicalSummary;
  }
  if (item.detailRef !== detailRefOf(item.evaluationId)
    || !/^[0-9a-f]{64}$/.test(item.detailSha256 ?? '')
    || item.summary?.detailRef !== item.detailRef
    || item.summary?.detailSha256 !== item.detailSha256) {
    throw coded('LEARNING_DETAIL_PROOF_MISMATCH', 'declared learning detail proof is inconsistent');
  }
  let raw;
  try {
    raw = openContained(sessionDir, ['training', 'details', `${item.detailRef}.json`], {
      maxBytes: SECURITY_READ_MAX_BYTES,
    });
  } catch (error) {
    throw coded(
      error.code === 'ENOENT' ? 'LEARNING_DETAIL_MISSING' : 'LEARNING_DETAIL_PROOF_MISMATCH',
      'declared learning detail could not be read',
    );
  }
  if (sha256Hex(raw) !== item.detailSha256) {
    throw coded('LEARNING_DETAIL_PROOF_MISMATCH', 'learning detail digest does not match authority');
  }
  let detail;
  try {
    detail = JSON.parse(raw.toString('utf8'));
  } catch {
    throw coded('LEARNING_DETAIL_PROOF_MISMATCH', 'learning detail is not JSON');
  }
  const identity = detailIdentityOf(item.evaluationId);
  if (detail.evaluationId !== item.evaluationId
    || detail.decisionId !== item.decisionId
    || detail.decisionId !== item.summary?.decisionId
    || detail.decisionId !== identity.decisionId
    || detail.source?.id !== identity.providerId
    || detail.source?.version !== identity.providerVersion
    || item.summary?.source?.id !== identity.providerId
    || item.summary?.source?.version !== identity.providerVersion) {
    throw coded('LEARNING_DETAIL_IDENTITY_MISMATCH', 'learning detail identity does not match authority');
  }
  verifyEvaluationAssistance(sessionDir,detail,item.handNo,item.evaluationId.split(':')[0]);
  if (detail.assistance !== undefined || detail.dealSelectionContractVersion != null || isCoverageReferenceSource(detail.source)) {
    const projected = toPublicSummary(detail, {handNo:item.handNo, detailSha256:item.detailSha256, detailRef:item.detailRef});
    if (JSON.stringify(projected) !== JSON.stringify(canonicalSummary)) {
      throw coded('LEARNING_DETAIL_PROOF_MISMATCH', 'Versioned detail and summary differ');
    }
  }
  return {
    ...detail,
    payloadSha256: item.payloadSha256,
    detailSha256: item.detailSha256,
    detailRef: item.detailRef,
  };
}

function verifyReferenceEvaluation(sessionDir, evaluation, handNo, gameEpoch, source) {
  if (evaluation.source?.id !== 'local-preflop-baseline') return;
  if (!isCoverageReferenceSource(evaluation.source)) {
    // Legacy test/import artifacts without a lifecycle descriptor retain their contract.
    // A bound session cannot accept another baseline version or digest.
    try {
      const descriptor = JSON.parse(openContained(sessionDir,['reference-source.json'],{maxBytes:4096}).toString('utf8'));
      if (descriptor.source?.id !== evaluation.source.id || descriptor.source?.version !== evaluation.source.version
        || (evaluation.source.contentSha256 !== undefined && descriptor.source.contentSha256 !== evaluation.source.contentSha256)) throw coded('REFERENCE_SOURCE_CONFLICT','Bound session source differs from evaluation');
    } catch(e) { if(e.code !== 'ENOENT') throw e; }
    return;
  }
  if (!sameReferenceSource(source, evaluation.source)) throw coded('REFERENCE_SOURCE_CONFLICT', 'Evaluation source differs from session');
  let record;
  try { record = JSON.parse(openContainedSettled(sessionDir, ['hands', `hand-${String(handNo).padStart(4,'0')}.json`], { maxBytes: SECURITY_READ_MAX_BYTES }).toString('utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const state = JSON.parse(openContainedSettled(sessionDir, ['state.json'], { maxBytes: SECURITY_READ_MAX_BYTES }).toString('utf8'));
    if (state.lastHand?.handNo === handNo) record = state.lastHand;
  }
  const snapshots = (record?.decisions ?? []).filter(s => s.actorId === 'user' && s.decisionId === evaluation.decisionId);
  if (snapshots.length !== 1) throw coded('REFERENCE_CONTEXT_UNAVAILABLE', 'Canonical completed decision missing');
  const expected = evaluateReference(snapshots[0], loadReferenceDataset(source), {gameEpoch});
  for (const key of ['evaluationId','decisionId','status','street','spotKey','handClass','recommended','chosen','bestEvBb','evLossBb','grade','forced','code','reason','source','coverage']) {
    if (JSON.stringify(evaluation[key]) !== JSON.stringify(expected[key])) throw coded('REFERENCE_EVALUATION_MISMATCH', `Reference evaluation mismatch: ${key}`);
  }
}

export function createTrainingControl({ storeDir, io } = {}) {
  // In-process admission first (admitTrainingLock), then the cross-process mutex with its
  // unchanged timeout and ownership semantics.
  async function withLock(sessionDir, fn) {
    return admitTrainingLock(sessionDir, () => withNamedLock(sessionDir, TRAINING_LOCK, fn));
  }

  // #274 crash durability: the authority replacement (a rename into training/) must be on
  // disk before the private retirement evidence — the only thing that could redo it — is
  // consumed. writeJsonSecure fsyncs the file, not the directory entry; this syncs the
  // training directory, also on a replay that found the authority already updated (the
  // earlier process may have died between its rename and its sync). A sync failure fails
  // closed with the evidence kept; it never claims durability it did not get. The seam
  // (`io.syncDirectory`) exists for failure injection and ordering tests only.
  const syncAuthorityDirectory = typeof io?.syncDirectory === 'function' ? io.syncDirectory : syncDirectory;
  // Ordering seam for regressions only: called at named points of a settlement so a test can
  // schedule a concurrent change exactly between two reads. Absent in production.
  const settlementCheckpoint = typeof io?.settlementCheckpoint === 'function' ? io.settlementCheckpoint : null;
  function persistAuthDurably(sessionDir, auth, { changed }) {
    if (changed) persistAuth(sessionDir, auth);
    try {
      syncAuthorityDirectory(trainingDir(sessionDir));
    } catch (error) {
      const failure = coded('REJECTION_EVIDENCE_UNAVAILABLE', 'training authority 디렉터리를 동기화하지 못해 폐기 증거를 유지합니다.');
      if (typeof error?.code === 'string' && /^E[A-Z]{2,15}$/.test(error.code)) failure.causeCode = error.code;
      throw failure;
    }
  }

  async function withMigrationLock(sessionDir, fn) {
    return admitTrainingLock(sessionDir, () => withNamedLock(sessionDir, TRAINING_LOCK, fn, { timeoutMs: 10_000 }));
  }

  function loadAuthority(sessionDir) {
    return loadAuthorityUnlocked(sessionDir);
  }

  async function migrateAuthority(sessionDir, { recoverOwnerId } = {}) {
    if (recoverOwnerId !== undefined
      && (typeof recoverOwnerId !== 'string' || recoverOwnerId === '')) {
      throw coded('INVALID_RECOVERY_OWNER', 'resume recovery owner가 올바르지 않습니다.');
    }
    return withMigrationLock(sessionDir, () => {
      let auth;
      try {
        auth = readJsonSecure(authPath(sessionDir));
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
      const migration = migrateV1ToV2Unlocked(sessionDir, auth, { storeDir, io });
      if (recoverOwnerId === undefined || !migration) return migration;
      const notices = migration.notices ?? [];
      const recovered = transferOwnerUnlocked(
        sessionDir,
        loadAuthorityUnlocked(sessionDir),
        recoverOwnerId,
        'resume',
      );
      return recovered.authority ? { ...recovered.authority, notices } : migration;
    });
  }

  async function takeoverOwner(sessionDir, ownerId, { reason } = {}) {
    if (typeof ownerId !== 'string' || ownerId === '') {
      throw coded('NO_TRAINING_OWNER', 'training owner가 필요합니다.');
    }
    if (reason !== 'terminal-session' && reason !== 'resume') {
      throw coded('INVALID_TAKEOVER_REASON', `training owner takeover reason이 올바르지 않습니다: ${reason ?? '없음'}`);
    }
    return withLock(sessionDir, () => {
      if (reason === 'terminal-session' && !terminalSession(sessionDir)) {
        throw coded('SESSION_NOT_TERMINAL', '비terminal 세션의 training owner는 sweep이 인수할 수 없습니다.');
      }
      const auth = loadAuthorityUnlocked(sessionDir);
      return transferOwnerUnlocked(sessionDir, auth, ownerId, reason);
    });
  }

  async function acceptEvaluations(sessionDir, {
    gameEpoch, owner, handNo, evaluations,
  }) {
    return withLock(sessionDir, () => {
      let auth = loadAuthorityUnlocked(sessionDir);
      if (auth && auth.gameEpoch !== gameEpoch) {
        if (Object.keys(auth.items ?? {}).length > 0) {
          throw coded('TRAINING_EPOCH_MISMATCH', 'training authority gameEpoch가 일치하지 않습니다.');
        }
        auth.gameEpoch = gameEpoch;
      }
      if (!auth) auth = emptyAuth({ gameEpoch, owner });
      assertOwner(auth, owner);
      auth.ownerSessionId = owner;
      auth.pending = auth.pending ?? {};
      auth.annotationQueue = auth.annotationQueue ?? {};
      const source = (evaluations ?? []).some(e => isCoverageReferenceSource(e.source))
        ? readSessionReference(sessionDir) : null;
      const accepted = [];
      for (const evaluation of evaluations ?? []) {
        verifyEvaluationAssistance(sessionDir, evaluation, handNo, gameEpoch);
        verifyReferenceEvaluation(sessionDir, evaluation, handNo, gameEpoch, source);
        const evaluationId = assertEvaluationId(evaluation.evaluationId);
        const detailRef = detailRefOf(evaluationId);
        ensureDir(detailsDir(sessionDir));
        const detailPath = path.join(detailsDir(sessionDir), `${detailRef}.json`);
        const detailRaw = JSON.stringify(evaluation);
        const detailSha256 = sha256Hex(detailRaw);
        let summary;
        try {
          summary = toPublicSummary(evaluation, { handNo, detailSha256, detailRef });
        } catch (error) {
          if (error.code === 'SUMMARY_FIELD_TOO_LONG') {
            recordPendingUnlocked(auth, evaluation.decisionId, {
              handNo,
              reason: 'SUMMARY_FIELD_TOO_LONG',
            });
            persistAuth(sessionDir, auth);
          }
          throw error;
        }
        const existing = auth.items[evaluationId];
        if (existing) {
          if (existing.payloadSha256 !== summary.payloadSha256) {
            throw coded('EVALUATION_CONFLICT', '같은 evaluationId에 다른 digest가 있습니다.');
          }
          accepted.push(existing);
          continue;
        }
        writeJsonSecure(detailPath, evaluation);
        const pending = auth.pending[evaluation.decisionId];
        const attempts = pending?.attempts;
        delete auth.pending[evaluation.decisionId];
        const item = {
          status: 'evaluated',
          handNo,
          decisionId: evaluation.decisionId,
          evaluationId,
          payloadSha256: summary.payloadSha256,
          detailRef,
          detailSha256,
          summary,
          consumers: { published: false, profiled: false, banked: false },
          annotations: {},
        };
        if (attempts != null) item.attempts = attempts;
        auth.items[evaluationId] = item;
        auth.publishQueue[evaluationId] = {
          evaluationId,
          handNo,
          payloadSha256: summary.payloadSha256,
        };
        if (hasCutoffMarker(sessionDir)) {
          const projected = projectTrainingAnnotation({
            evaluationId,
            payloadSha256: item.payloadSha256,
            field: 'explanation',
            status: 'unavailable',
            value: null,
          });
          const written = writeAnnotationExactFile(sessionDir, item.detailRef, 'explanation', {
            field: 'explanation', status: 'unavailable', value: null,
          });
          if (written.conflict) {
            throw coded('ANNOTATION_CONFLICT', 'post-cutoff explanation exact-file이 기존 값과 다릅니다.');
          }
          item.annotations.explanation = {
            status: 'unavailable',
            valueSha256: projected.valueSha256,
            published: false,
            sealReason: 'post-cutoff',
          };
          auth.annotationQueue[evaluationId] = auth.annotationQueue[evaluationId] ?? {};
          auth.annotationQueue[evaluationId].explanation = {
            evaluationId,
            field: 'explanation',
            valueSha256: projected.valueSha256,
            payloadSha256: item.payloadSha256,
            published: false,
          };
        }
        persistAuth(sessionDir, auth);
        appendJsonl(evaluationsPath(sessionDir), summary);
        accepted.push(item);
      }
      persistAuth(sessionDir, auth);
      return { accepted };
    });
  }

  async function reconcile(sessionDir, {
    gameEpoch, owner, lastHand, handsDir,
  }) {
    return withLock(sessionDir, () => {
      let auth = loadAuthorityUnlocked(sessionDir);
      if (auth) assertOwner(auth, owner);
      else auth = emptyAuth({ gameEpoch, owner });
      if (auth.gameEpoch !== gameEpoch && Object.keys(auth.items).length) {
        throw coded('TRAINING_EPOCH_MISMATCH', 'training authority gameEpoch가 일치하지 않습니다.');
      }
      if (!Object.keys(auth.items).length && !Object.keys(auth.pending ?? {}).length) {
        if (auth.ownerHistory !== undefined && !Array.isArray(auth.ownerHistory)) {
          throw coded('TRAINING_OWNER_HISTORY_INVALID', 'training ownerHistory가 배열이 아닙니다.');
        }
        const ownerHistory = auth.ownerHistory;
        auth = emptyAuth({ gameEpoch, owner });
        if (ownerHistory !== undefined) auth.ownerHistory = ownerHistory;
      }
      auth.gameEpoch = gameEpoch;
      auth.ownerSessionId = owner;
      auth.pending = auth.pending ?? {};
      auth.annotationQueue = auth.annotationQueue ?? {};
      const rows = readJsonl(evaluationsPath(sessionDir));
      let repaired = 0;
      const created = 0;

      for (const row of rows) {
        if (!row?.evaluationId || auth.items[row.evaluationId]) continue;
        const detailRef = row.detailRef ?? detailRefOf(row.evaluationId);
        let evaluation = null;
        try {
          evaluation = readJsonSecure(path.join(detailsDir(sessionDir), `${detailRef}.json`));
        } catch {
          continue;
        }
        const summary = toPublicSummary(evaluation, {
          handNo: row.handNo,
          detailRef,
          detailSha256: row.detailSha256 ?? sha256Hex(JSON.stringify(evaluation)),
        });
        auth.items[row.evaluationId] = {
          status: 'evaluated',
          handNo: row.handNo,
          decisionId: row.decisionId ?? evaluation.decisionId,
          evaluationId: row.evaluationId,
          payloadSha256: summary.payloadSha256,
          detailRef,
          detailSha256: summary.detailSha256,
          summary,
          consumers: { published: false, profiled: false, banked: false },
          annotations: {},
        };
        auth.publishQueue[row.evaluationId] = {
          evaluationId: row.evaluationId,
          handNo: row.handNo,
          payloadSha256: summary.payloadSha256,
        };
        repaired += 1;
      }

      const haveRow = new Set(rows.map((row) => row.evaluationId));
      for (const item of Object.values(auth.items)) {
        if (haveRow.has(item.evaluationId) || !item.summary) continue;
        appendJsonl(evaluationsPath(sessionDir), item.summary);
        haveRow.add(item.evaluationId);
        repaired += 1;
      }

      const missing = [];
      const covered = new Set([
        ...Object.values(auth.items).map((item) => item.decisionId),
        ...Object.keys(auth.pending),
      ]);
      for (const record of collectRecords({ lastHand, handsDir })) {
        for (const snap of userDecisionsOf(record)) {
          if (covered.has(snap.decisionId)) continue;
          recordPendingUnlocked(auth, snap.decisionId, {
            handNo: record.handNo,
            reason: 'MISSING_EVALUATION',
          });
          missing.push({ handNo: record.handNo, decisionId: snap.decisionId });
          covered.add(snap.decisionId);
        }
      }

      persistAuth(sessionDir, auth);
      return {
        created, repaired, missing, pending: auth.pending, authority: auth,
      };
    });
  }

  function pendingItems(sessionDir) {
    const auth = loadAuthorityUnlocked(sessionDir);
    if (!auth) return [];
    return Object.values(auth.items).filter((item) => item.status !== 'published');
  }

  async function markPublished(sessionDir, evaluationId, payloadSha256) {
    return withLock(sessionDir, () => {
      const auth = loadAuthorityUnlocked(sessionDir);
      if (!auth) throw coded('NO_TRAINING_AUTHORITY', 'training authority가 없습니다.');
      const item = auth.items[evaluationId];
      if (!item) throw coded('NO_TRAINING_ITEM', evaluationId);
      if (item.payloadSha256 !== payloadSha256) {
        throw coded('EVALUATION_CONFLICT', '같은 evaluationId에 다른 digest가 있습니다.');
      }
      item.status = 'published';
      item.consumers = { ...(item.consumers ?? {}), published: true };
      delete auth.publishQueue[evaluationId];
      persistAuth(sessionDir, auth);
      return item;
    });
  }

  async function markConsumer(sessionDir, evaluationId, name, value) {
    return withLock(sessionDir, () => {
      const auth = loadAuthorityUnlocked(sessionDir);
      if (!auth) throw coded('NO_TRAINING_AUTHORITY', 'training authority가 없습니다.');
      const item = auth.items[evaluationId];
      if (!item) throw coded('NO_TRAINING_ITEM', evaluationId);
      if (!['published', 'profiled', 'banked'].includes(name)) {
        throw coded('USAGE', `unknown consumer ${name}`);
      }
      item.consumers = { ...(item.consumers ?? {}), [name]: Boolean(value) };
      persistAuth(sessionDir, auth);
      return item;
    });
  }

  async function recordPending(sessionDir, decisionId, { handNo, reason, causeCode, gameEpoch, owner, adapterId } = {}) {
    return withLock(sessionDir, () => {
      let auth = loadAuthorityUnlocked(sessionDir);
      if (!auth) auth = emptyAuth({ gameEpoch: gameEpoch ?? null, owner: owner ?? null });
      // Same authority, same rule. Omitting the owner is not a way past it:
      // once an authority is owned, a writer has to say who it is.
      assertOwner(auth, owner ?? null);
      const entry = recordPendingUnlocked(auth, decisionId, { handNo, reason, causeCode, adapterId });
      persistAuth(sessionDir, auth);
      return entry;
    });
  }

  // 진행 중인 solve를 권위에 남긴다. rollback guard(R10)가 `solveTasks`가 비어
  // 있는지로 quiescence를 판정하므로, 시작과 종료가 모두 락 아래에서 보여야
  // 한다. 점유는 토큰으로 소유자에게 묶인다 — 잡은 쪽만 풀 수 있다.
  async function claimSolveTask(sessionDir, decisionId, entry) {
    return withLock(sessionDir, () => {
      const auth = loadAuthorityUnlocked(sessionDir);
      if (!auth) return { claimed: false, code: 'NO_TRAINING_AUTHORITY' };
      auth.solveTasks = auth.solveTasks ?? {};
      const existing = auth.solveTasks[decisionId];
      if (existing) {
        return { claimed: false, code: 'SOLVE_ALREADY_RUNNING', task: existing };
      }
      const token = randomBytes(16).toString('hex');
      // entry를 먼저 펴야 호출자가 준 필드가 소유권 토큰이나 decisionId를
      // 덮어쓰지 못한다 — 예측 가능한 토큰이 들어오면 아무나 점유를 풀 수 있다.
      auth.solveTasks[decisionId] = { ...entry, decisionId, token };
      persistAuth(sessionDir, auth);
      return { claimed: true, token };
    });
  }

  // 크래시로 claim과 release 사이가 끊기면 점유가 영속 파일에 남아 resume의
  // 재기동과 rollback guard를 영구히 막는다. loop 락이 세션당 사이드카를 하나로
  // 강제하므로, 살아 있는 프로세스가 소유하지 않은 점유는 정의상 죽은 것이다.
  async function reapSolveTasks(sessionDir, { keepDecisionIds = [] } = {}) {
    return withLock(sessionDir, () => {
      const auth = loadAuthorityUnlocked(sessionDir);
      if (!auth) return { reaped: 0 };
      const keep = new Set(keepDecisionIds);
      const stale = Object.keys(auth.solveTasks ?? {}).filter((id) => !keep.has(id));
      for (const decisionId of stale) delete auth.solveTasks[decisionId];
      if (stale.length > 0) persistAuth(sessionDir, auth);
      return { reaped: stale.length, decisionIds: stale };
    });
  }

  async function releaseSolveTask(sessionDir, decisionId, token) {
    return withLock(sessionDir, () => {
      const auth = loadAuthorityUnlocked(sessionDir);
      if (!auth) return { released: false };
      const existing = auth.solveTasks?.[decisionId];
      if (!existing || existing.token !== token) return { released: false };
      delete auth.solveTasks[decisionId];
      persistAuth(sessionDir, auth);
      return { released: true };
    });
  }

  async function writeCutoffMarker(sessionDir) {
    return withLock(sessionDir, () => writeCutoffMarkerUnlocked(sessionDir));
  }

  async function sealAnnotation(
    sessionDir,
    evaluationId,
    field,
    valueOrUnavailable,
    { sealReason } = {},
  ) {
    return withLock(sessionDir, () => {
      const auth = loadAuthorityUnlocked(sessionDir);
      if (!auth) return { ok: false, code: 'NO_TRAINING_ITEM' };
      const item = auth.items[evaluationId];
      if (!item) return { ok: false, code: 'NO_TRAINING_ITEM' };
      let status = valueOrUnavailable === 'unavailable' ? 'unavailable' : 'ready';
      let value = status === 'unavailable' ? null : valueOrUnavailable;
      let effectiveSealReason = sealReason;
      if (field === 'explanation' && status === 'ready' && hasCutoffMarker(sessionDir)) {
        status = 'unavailable';
        value = null;
        effectiveSealReason = 'cutoff';
      }
      if (field === 'explanation' && status === 'ready' && !coachingClaimAllowed(value)) {
        return { ok: false, code: 'REFERENCE_AUTHORITY_FORBIDDEN' };
      }
      if (status === 'unavailable' && !ALLOWED_SEAL_REASONS.has(effectiveSealReason)) {
        return { ok: false, code: 'INVALID_SEAL_REASON' };
      }
      if (status === 'unavailable'
        && effectiveSealReason === 'cutoff'
        && !hasCutoffMarker(sessionDir)) {
        return { ok: false, code: 'CUTOFF_MARKER_REQUIRED' };
      }
      const existing = item.annotations?.[field];
      if (existing?.status === 'unavailable') {
        return { ok: true, discarded: true };
      }
      let projected;
      try {
        projected = projectTrainingAnnotation({
          evaluationId,
          payloadSha256: item.payloadSha256,
          field,
          status,
          value,
        });
      } catch (error) {
        return { ok: false, code: error.code ?? 'ANNOTATION_PROOF_MISMATCH' };
      }
      if (existing?.status === 'ready') {
        if (existing.valueSha256 === projected.valueSha256) return { ok: true, noop: true };
        return { ok: false, code: 'ANNOTATION_CONFLICT' };
      }
      const written = writeAnnotationExactFile(sessionDir, item.detailRef, field, {
        field,
        status,
        value: projected.value,
      });
      if (written.conflict) return { ok: true, discarded: true };
      item.annotations = item.annotations ?? {};
      item.annotations[field] = {
        status,
        valueSha256: projected.valueSha256,
        published: false,
        ...(status === 'unavailable' ? { sealReason: effectiveSealReason } : {}),
      };
      auth.annotationQueue[evaluationId] = auth.annotationQueue[evaluationId] ?? {};
      auth.annotationQueue[evaluationId][field] = {
        evaluationId,
        field,
        valueSha256: projected.valueSha256,
        payloadSha256: item.payloadSha256,
        published: false,
      };
      persistAuth(sessionDir, auth);
      return { ok: true, annotation: item.annotations[field], converted: status === 'unavailable' && valueOrUnavailable !== 'unavailable' };
    });
  }

  async function reconcileAnnotationQueue(sessionDir, { except = [] } = {}) {
    return withLock(sessionDir, () => {
      const auth = loadAuthorityUnlocked(sessionDir);
      return reconcileAnnotationQueueUnlocked(sessionDir, auth, { except });
    });
  }

  // #274: settle a retirement the publisher proved, under the training lock. The private
  // evidence it left (exact body, authority, verified relay) is applied only when the attempt
  // it retired is gone; while that attempt is still recorded the retirement is unfinished and
  // nothing changes. After the disposition is persisted and its directory entry synced, the
  // evidence is removed; an interruption between the two replays the same disposition
  // (applyRetirement is idempotent) and syncs again before removing.
  // #274: the canonical files a retired body's entries need for their isolated resends may
  // have lost their directory entries in a crash while the authority, the evidence and the
  // audit survived. Before the evidence — the only copy of those exact values — is consumed,
  // every missing file is restored from the evidence's own (already verified) note: the value
  // is re-projected against the current item and must reproduce the digest the authority
  // binds; a file that exists is never overwritten, an item whose annotation now carries
  // another digest or is published is left alone, and anything that cannot be reproduced
  // keeps the evidence on disk (explicit failure). The names are synced before consumption.
  function restoreExactFilesFromEvidence(sessionDir, auth, evidence) {
    let restored = 0;
    for (const note of evidence.body?.trainingAnnotations ?? []) {
      // Verified evidence names own registered evaluations only (verifyRetirementEvidence);
      // nothing is restored for anything else.
      const item = ownEvaluationItem(auth, note.evaluationId);
      if (!item) throw coded('REJECTION_EVIDENCE_INVALID', '폐기 증거가 등록되지 않은 평가를 가리켜 복원하지 않습니다.');
      // The canonical file, read through the contained reader (preinspected, non-blocking):
      // null only when absent; an unsafe or unreadable entry keeps the evidence, settles nothing.
      let existing = null;
      try {
        existing = readAnnotationExactFile(sessionDir, item.detailRef, note.field);
      } catch (error) {
        if (error.code !== 'ENOENT') {
          throw coded('REJECTION_EVIDENCE_UNAVAILABLE', '폐기된 annotation의 canonical 파일을 안전하게 확인하지 못했습니다.');
        }
      }
      // An entry settled further since (published, or carrying another digest now) is left
      // exactly as it is, its canonical file included: nothing newer is ever overwritten.
      const annotation = ownAnnotation(item, note.field);
      if (annotation && (annotation.published === true || annotation.valueSha256 !== note.valueSha256)) continue;
      let projected;
      try {
        projected = projectTrainingAnnotation({
          evaluationId: note.evaluationId, payloadSha256: item.payloadSha256,
          field: note.field, status: note.status, value: note.value,
        });
      } catch {
        throw coded('REJECTION_EVIDENCE_INVALID', '폐기 증거의 annotation 값을 투영하지 못해 canonical 파일을 복원하지 않습니다.');
      }
      if (projected.valueSha256 !== note.valueSha256) {
        throw coded('REJECTION_EVIDENCE_INVALID', '폐기 증거의 annotation 값이 권한의 digest와 달라 canonical 파일을 복원하지 않습니다.');
      }
      if (existing !== null) {
        // An entry still being settled whose canonical file exists: that file must BE the
        // verified value — its own field, status and value must project to the digest the
        // authority and the evidence agree on. A readable file holding another value or shape
        // means the verified recovery copy is still needed: it is refused, the evidence and the
        // queue are kept, and nothing is overwritten — the file is left for repair.
        let found = null;
        try {
          found = plainObject(existing) && existing.field === note.field
            ? projectTrainingAnnotation({
              evaluationId: note.evaluationId, payloadSha256: item.payloadSha256,
              field: existing.field, status: existing.status, value: existing.value,
            })
            : null;
        } catch {
          found = null;
        }
        if (!found || found.valueSha256 !== note.valueSha256 || found.status !== projected.status) {
          throw coded('REJECTION_EVIDENCE_INVALID', '폐기된 annotation의 canonical 파일이 검증된 값과 달라 정리하지 않습니다.');
        }
        continue;
      }
      let written;
      try {
        written = writeAnnotationExactFile(sessionDir, item.detailRef, note.field, {
          field: note.field, status: projected.status, value: projected.value,
        }, { sync: syncAuthorityDirectory });
      } catch (error) {
        // The file may already be installed when its directory sync failed: the next
        // settlement finds it and still syncs below before anything is consumed.
        throw unsyncedEvidenceFailure(error);
      }
      if (written.conflict) {
        throw coded('REJECTION_EVIDENCE_INVALID', '폐기된 annotation의 canonical 파일이 다른 값으로 존재해 복원하지 않습니다.');
      }
      if (!written.reused) restored += 1;
    }
    // Every verified settlement — a replay that found every file already installed included —
    // makes the canonical names durable (training/annotations, then training) BEFORE the
    // evidence that holds their values is consumed. A sync failure keeps the evidence.
    try {
      syncAnnotationDirectories(sessionDir, syncAuthorityDirectory);
    } catch (error) {
      throw unsyncedEvidenceFailure(error);
    }
    return restored;
  }

  function unsyncedEvidenceFailure(error) {
    if (typeof error?.code === 'string' && error.code.startsWith('REJECTION_EVIDENCE_')) return error;
    const failure = coded('REJECTION_EVIDENCE_UNAVAILABLE', 'canonical annotation 디렉터리를 동기화하지 못해 폐기 증거를 유지합니다.');
    if (typeof error?.code === 'string' && /^E[A-Z]{2,15}$/.test(error.code)) failure.causeCode = error.code;
    return failure;
  }

  function settleRetirementUnlocked(sessionDir, auth) {
    // #274 ordering: the recorded attempt's state is established BEFORE the evidence is read.
    // An ordinary retry that the relay accepts withdraws the evidence first and the attempt
    // afterwards (publisher), so evidence read before the attempt check could be obsolete by
    // the time the attempt is found absent and authorize a refusal that never stood. Reading
    // the attempt first, then the evidence, and checking the attempt again afterwards (a
    // retirement whose attempt is still recorded is unfinished) closes both directions.
    const recordedBefore = recordedAttemptSha256(sessionDir);
    settlementCheckpoint?.('attempt-checked');
    const evidence = readRetirementEvidence(sessionDir);
    if (!evidence) return null;
    if (recordedBefore === evidence?.bodySha256 || recordedAttemptSha256(sessionDir) === evidence?.bodySha256) {
      return { pending: true, publishId: evidence.publishId, bodySha256: evidence.bodySha256 };
    }
    if (!auth) throw coded('NO_TRAINING_AUTHORITY', 'training authority가 없습니다.');
    const record = verifyRetirementEvidence(sessionDir, evidence, auth);
    restoreExactFilesFromEvidence(sessionDir, auth, evidence);
    const { result, changed } = applyRetirement(auth, record, evidence.body?.trainingAnnotations);
    persistAuthDurably(sessionDir, auth, { changed });
    let removed;
    try { removed = removeRetirementEvidence(sessionDir, evidence.bodySha256); } catch { removed = false; }
    if (!removed) throw coded('REJECTION_EVIDENCE_UNAVAILABLE', '정리한 폐기 증거를 지우지 못했습니다.');
    return {
      pending: false, publishId: record.publishId, bodySha256: record.bodySha256,
      expectedGameEpoch: evidence.expectedGameEpoch,
      httpStatus: record.httpStatus, serverCode: record.serverCode, ...result,
    };
  }

  // Before any new annotation publication is built: settle a retirement an interruption left
  // behind (the attempt already removed, the queue not yet settled). Null when there is none.
  async function reconcileRetiredAnnotations(sessionDir) {
    return withLock(sessionDir, () => settleRetirementUnlocked(sessionDir, loadAuthorityUnlocked(sessionDir)));
  }

  // #274: a retirement another caller COMPLETED — attempt removed, evidence consumed, queue
  // disposed — leaves exactly two durable traces: the digest-only audit row and the queue
  // disposition. The closed identity the publisher reported for the refused attempt (its body
  // digest, publishId and game epoch — never a recheck tuple, never "the latest row") proves
  // that retirement only when BOTH agree with it, under the training lock: exactly one audit row
  // for that identity, a retirable refusal, and every item it names settled against the same
  // value digest — alone: retired on the item with that publishId; as a batch: still queued and
  // isolated by that very body, or since settled further (retired alone or published). An
  // attempt still recorded, evidence still outstanding, a missing or ambiguous row, a mismatched
  // or corrupt item, or any other state proves nothing: nothing is claimed, nothing changes.
  async function verifyCompletedRetirement(sessionDir, expected) {
    return withLock(sessionDir, () => {
      const auth = loadAuthorityUnlocked(sessionDir);
      if (!auth) return { settled: false, reason: 'NO_TRAINING_AUTHORITY' };
      if (!plainObject(expected) || !Number.isSafeInteger(expected.publishId) || expected.publishId < 1
        || !SHA256_RE.test(expected.bodySha256 ?? '') || expected.expectedGameEpoch !== auth.gameEpoch) {
        return { settled: false, reason: 'IDENTITY' };
      }
      if (recordedAttemptSha256(sessionDir) !== null) return { settled: false, reason: 'ATTEMPT_PRESENT' };
      if (readRetirementEvidence(sessionDir)) return { settled: false, reason: 'EVIDENCE_OUTSTANDING' };
      const rows = readRejectionRecords(sessionDir).filter((row) => plainObject(row) && row.schemaVersion === 1
        && row.publishId === expected.publishId && row.bodySha256 === expected.bodySha256
        && row.expectedGameEpoch === expected.expectedGameEpoch
        && isRetirableAnnotationRejection(row.httpStatus, row.serverCode)
        && Array.isArray(row.items) && row.items.length > 0);
      if (rows.length === 0) return { settled: false, reason: 'AUDIT_MISSING' };
      // Repeated rows for the same body are legitimate history (an interrupted retirement that
      // was audited and then retired again; the audit always appends) as long as every row
      // names the SAME membership — the same items with the same value digests. Rows for the
      // same identity that disagree on membership contradict each other and prove nothing.
      // Timestamps and the retirable verdict may differ between consistent rows.
      const membershipOf = (row) => row.items.map((entry) => (plainObject(entry)
        ? `${entry.evaluationId}\u0000${entry.field}\u0000${entry.valueSha256}` : '\u0000invalid')).sort().join('\n');
      const membership = membershipOf(rows[0]);
      if (rows.some((row) => membershipOf(row) !== membership)) return { settled: false, reason: 'AUDIT_AMBIGUOUS' };
      const record = rows[0];
      const alone = record.items.length === 1;
      for (const entry of record.items) {
        if (!plainObject(entry) || typeof entry.evaluationId !== 'string' || typeof entry.field !== 'string'
          || !SHA256_RE.test(entry.valueSha256 ?? '')) return { settled: false, reason: 'AUDIT_ITEM' };
        const item = ownEvaluationItem(auth, entry.evaluationId);
        if (!item) return { settled: false, reason: 'AUDIT_ITEM' };
        const queued = ownQueued(auth, entry.evaluationId, entry.field);
        const annotation = ownAnnotation(item, entry.field);
        const sameDigest = (row) => plainObject(row) && row.valueSha256 === entry.valueSha256;
        if (alone) {
          const retired = !queued && sameDigest(annotation) && annotation.publishFailed === 'rejected'
            && plainObject(annotation.rejection) && annotation.rejection.publishId === record.publishId;
          if (!retired) return { settled: false, reason: 'DISPOSITION' };
          continue;
        }
        const isolated = sameDigest(queued) && queued.solo === true && queued.isolatedBy === record.bodySha256;
        const settledLater = !queued && sameDigest(annotation)
          && (annotation.published === true || annotation.publishFailed === 'rejected');
        if (!isolated && !settledLater) return { settled: false, reason: 'DISPOSITION' };
      }
      return { settled: true, publishId: record.publishId, bodySha256: record.bodySha256, items: record.items.length };
    });
  }

  // The live path: what the publisher reported must name the evidence settled here (exact
  // body digest, publishId, game epoch, refusal). Evidence already settled by a concurrent
  // reconcile is fine only when the audit line for that exact refusal exists.
  async function retireRejectedAnnotations(sessionDir, rejection) {
    return withLock(sessionDir, () => {
      const auth = loadAuthorityUnlocked(sessionDir);
      if (!auth) throw coded('NO_TRAINING_AUTHORITY', 'training authority가 없습니다.');
      if (!plainObject(rejection)
        || !Number.isSafeInteger(rejection.publishId)
        || !SHA256_RE.test(rejection.bodySha256 ?? '')
        || rejection.expectedGameEpoch !== auth.gameEpoch
        || !isRetirableAnnotationRejection(rejection.httpStatus, rejection.serverCode)) {
        throw coded('REJECTION_EVIDENCE_INVALID', '게시 거절 증거가 이 게임·거절 종류에 묶이지 않습니다.');
      }
      const matches = (row) => row.publishId === rejection.publishId
        && row.bodySha256 === rejection.bodySha256
        && row.httpStatus === rejection.httpStatus
        && row.serverCode === rejection.serverCode;
      const evidence = readRetirementEvidence(sessionDir);
      if (evidence) {
        if (!matches(evidence)) {
          throw coded('REJECTION_EVIDENCE_INVALID', '비공개 폐기 증거가 보고된 거절과 다릅니다.');
        }
        const settled = settleRetirementUnlocked(sessionDir, auth);
        if (!settled || settled.pending) {
          throw coded('REJECTION_EVIDENCE_INVALID', '폐기한 시도가 아직 기록돼 있습니다.');
        }
        return { retired: settled.retired, isolated: settled.isolated, skipped: settled.skipped };
      }
      const record = readRejectionRecords(sessionDir).findLast((row) => (
        plainObject(row) && row.schemaVersion === 1 && row.expectedGameEpoch === auth.gameEpoch
        && matches(row) && Array.isArray(row.items) && row.items.length > 0
      ));
      if (!record) throw coded('REJECTION_EVIDENCE_MISSING', '게시 거절의 영속 증거가 없습니다.');
      return { retired: 0, isolated: 0, skipped: record.items.length };
    });
  }

  async function markAnnotationPublished(sessionDir, evaluationId, field, valueSha256) {
    return withLock(sessionDir, () => {
      const auth = loadAuthorityUnlocked(sessionDir);
      if (!auth) throw coded('NO_TRAINING_AUTHORITY', 'training authority가 없습니다.');
      const item = auth.items[evaluationId];
      if (!item) throw coded('NO_TRAINING_ITEM', evaluationId);
      const annotation = item.annotations?.[field];
      if (!annotation) throw coded('NO_TRAINING_ITEM', `${evaluationId}:${field}`);
      if (annotation.valueSha256 !== valueSha256) {
        throw coded('ANNOTATION_CONFLICT', '같은 annotation에 다른 digest가 있습니다.');
      }
      // A retired annotation (refused on evidence, out of the queue) can never have reached the
      // relay afterwards: a mark for it is a caller that lost its binding, not a publication.
      if (annotation.published !== true && annotation.publishFailed === 'rejected') {
        throw coded('ANNOTATION_RETIRED', '폐기된 annotation은 게시된 것으로 표시할 수 없습니다.');
      }
      annotation.published = true;
      const queued = auth.annotationQueue[evaluationId];
      if (queued) {
        delete queued[field];
        if (Object.keys(queued).length === 0) delete auth.annotationQueue[evaluationId];
      }
      persistAuth(sessionDir, auth);
      return item;
    });
  }

  async function consumeTrainingItems(sessionDir, { storeDir: consumeStore } = {}) {
    const activeStore = consumeStore ?? storeDir;
    if (activeStore && !profileConsumerReady(sessionDir)) {
      return {
        skipped: true, profiled: 0, banked: 0, applied: 0, failed: 0,
      };
    }
    return withLock(sessionDir, async () => {
      const auth = loadAuthorityUnlocked(sessionDir);
      if (!auth) return {
        profiled: 0, banked: 0, applied: 0, failed: 0,
      };
      let profiled = 0;
      let banked = 0;
      let applied = 0;
      let failed = 0;
      if (activeStore) {
        const store = createProfileStore(activeStore);
        const bank = createMistakeBank(activeStore);
        for (const item of Object.values(auth.items)) {
          item.consumers = item.consumers ?? { published: false, profiled: false, banked: false };
          try {
            let attempted = false;
            if (item.consumers.profiled && item.consumers.banked) continue;
            const learningEvaluation = materializeLearningEvaluation(sessionDir, item);
            if (!item.consumers.profiled) {
              attempted = true;
              const result = await store.apply(learningEvaluation);
              if (result?.applied === true || result?.applied === false) {
                item.consumers.profiled = true;
                profiled += 1;
                if (result.applied === true) applied += 1;
                if (result.reason === 'NOT_LEARNABLE') {
                  if (!item.consumers.banked) {
                    item.consumers.banked = true;
                    banked += 1;
                  }
                  item.consumers.skipReason = 'NOT_LEARNABLE';
                }
              }
            }
            if (!item.consumers.banked) {
              attempted = true;
              await bank.collect(learningEvaluation);
              item.consumers.banked = true;
              banked += 1;
            }
            if (attempted) delete item.consumers.lastError;
          } catch (error) {
            failed += 1;
            item.consumers.lastError = {
              code: error.code ?? 'ERROR',
              at: new Date().toISOString(),
            };
          } finally {
            persistAuth(sessionDir, auth);
          }
        }
      }
      return {
        profiled, banked, applied, failed,
      };
    });
  }

  return {
    acceptEvaluations,
    reconcile,
    loadAuthority,
    migrateAuthority,
    takeoverOwner,
    pendingItems,
    markPublished,
    markConsumer,
    recordPending,
    claimSolveTask,
    releaseSolveTask,
    reapSolveTasks,
    sealAnnotation,
    reconcileAnnotationQueue,
    reconcileRetiredAnnotations,
    verifyCompletedRetirement,
    retireRejectedAnnotations,
    markAnnotationPublished,
    writeCutoffMarker,
    consumeTrainingItems,
    withLock,
  };
}
