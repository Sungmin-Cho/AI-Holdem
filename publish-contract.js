export { trimHandLog } from './shared/runtime-bounds.js';
import { projectAssistance } from './shared/assistance.js';
import {dealSelectionFields} from './shared/deal-selection.js';
import { projectCoverageFor } from './shared/reference-coverage.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  NOTE_MAX_BYTES, NOTE_MAX_CHARS, normalizeFreeText,
} from './shared/free-text.js';
import { assertLastHandRules, assertLiveHandRules, assertRecordOfGame } from './engine/hand.js';
import { replayRecord, rulesOfRecord } from './shared/hand-replay.js';
import { normalizePayouts } from './shared/payouts.js';
import { coachingClaimAllowed, isCoverageReferenceSource } from './shared/reference.js';
import { HOST_ID, aiRowsOf, humanIdsOf, isHumanSeat } from './shared/seat-roles.js';

export { HOST_ID, humanIdsOf, isHumanSeat };
export {
  NARRATION_CODES,
  validateViewsAgainstEngine,
  validateTurnDeadline,
  validateResultHold,
  validateLevelClock,
  validateEventsAgainstEngine,
  validateMessages,
  hostTextFieldsOf,
  cardTokenLeaks,
  assertHostText,
  hostAnnotationLeaks,
  hostCoachLeaks,
  hostReviewText,
  REVIEW_COACH_HEADING,
  sessionHasParticipants,
  participantSessionOf,
  rosterListOf,
  usableRosterOf,
  projectForSeat,
  nextDecisionFromViews,
  EVENT_SCHEMAS,
} from './shared/multiplayer-publish.js';

export { normalizeFreeText, REASON_MAX_CHARS, NOTE_MAX_CHARS, NOTE_MAX_BYTES } from './shared/free-text.js';
export {
  replayRecord, canonicalHandReplayJson, HAND_REPLAY_SCHEMA_VERSION, SAFE_ACTION_KEYS,
} from './shared/hand-replay.js';

export const HAND_REPLAY_TRIGGER_MAX = 16;

export const MAX_PUBLISH_BODY_BYTES = 65_536;
export const MAX_PUBLISH_ID = Number.MAX_SAFE_INTEGER;
export const SUPPORTED_COACH_AUTHORITY_SCHEMAS = Object.freeze([2]);
export const COACH_DECISION_LIMITS = Object.freeze({ entries: 12, chars: 300 });
const COACH_DECISION_KEYS = Object.freeze(['decisionId', 'why', 'outcome', 'alternative']);
const COACH_CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/;

export function utf8ByteLength(value) {
  return Buffer.byteLength(typeof value === 'string' ? value : String(value), 'utf8');
}

export function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

export function canonicalPayloadJson(note) {
  const payload = {
    handNo: note.handNo,
    text: note.text,
    overfold: Boolean(note.overfold),
    unavailable: Boolean(note.unavailable),
  };
  if (Array.isArray(note.decisions) && note.decisions.length > 0) {
    payload.decisions = note.decisions.map((row) => ({
      decisionId: row.decisionId,
      why: row.why,
      outcome: row.outcome,
      alternative: row.alternative,
    }));
  }
  return JSON.stringify(payload);
}

export function coachNoteStrings(note) {
  if (!note || typeof note !== 'object' || Array.isArray(note)) return [];
  const strings = [note.text];
  for (const row of note.decisions ?? []) {
    strings.push(row.decisionId, row.why, row.outcome, row.alternative);
  }
  return strings.filter((value) => typeof value === 'string' && value);
}

export function validateCoachDecisions(decisions, handNo) {
  if (decisions === undefined) return null;
  if (!Array.isArray(decisions)) return 'not-array';
  if (decisions.length === 0) return null;
  if (decisions.length > COACH_DECISION_LIMITS.entries) return 'too-many';
  const seen = new Set();
  for (const row of decisions) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return 'not-object';
    if (Object.keys(row).some((key) => !COACH_DECISION_KEYS.includes(key))) return 'extra-key';
    for (const field of COACH_DECISION_KEYS) {
      const value = row[field];
      if (typeof value !== 'string' || value.trim() === '') return `empty-${field}`;
      if ([...value].length > COACH_DECISION_LIMITS.chars) return 'too-long';
      if (COACH_CONTROL_CHARS.test(value)) return 'control';
      if (!coachingClaimAllowed(value)) return 'reference';
    }
    if (typeof handNo === 'number' && !row.decisionId.startsWith(`d-${handNo}-`)) return 'hand-mismatch';
    if (seen.has(row.decisionId)) return 'duplicate';
    seen.add(row.decisionId);
  }
  return null;
}

// #310: the claim rule (coachingClaimAllowed) on all of a coach note it governs: the text, which
// only the loop's publish gate judges, and each decision row's strings, which the relay judges
// too (validateCoachDecisions). Form errors are not claims; those checks keep them.
export function coachNoteClaimAllowed(note) {
  if (!coachingClaimAllowed(note?.text)) return false;
  if (!Array.isArray(note?.decisions)) return true;
  return note.decisions.every((row) => !row || typeof row !== 'object' || Array.isArray(row)
    || COACH_DECISION_KEYS.every((field) => typeof row[field] !== 'string' || coachingClaimAllowed(row[field])));
}

export function payloadSha256(tuple) {
  return sha256Hex(canonicalPayloadJson(tuple));
}

export function publicProofId(queueId) {
  return sha256Hex(queueId);
}

export function proofBearingCoachNote(tuple, proof) {
  const note = { handNo: tuple.handNo, text: tuple.text };
  if (tuple.overfold) note.overfold = true;
  if (tuple.unavailable) note.unavailable = true;
  if (Array.isArray(tuple.decisions) && tuple.decisions.length > 0) {
    note.decisions = tuple.decisions.map((row) => ({
      decisionId: row.decisionId,
      why: row.why,
      outcome: row.outcome,
      alternative: row.alternative,
    }));
  }
  note.coachProof = { id: proof.id, payloadSha256: proof.payloadSha256 };
  return note;
}

export function proofBearingPublishBody(tuple, proof, publishId = MAX_PUBLISH_ID) {
  return JSON.stringify({
    publishId,
    coach: [proofBearingCoachNote(tuple, proof)],
  });
}

export function publishBodyByteLength(tuple, proof, publishId = MAX_PUBLISH_ID) {
  return utf8ByteLength(proofBearingPublishBody(tuple, proof, publishId));
}

export function gameEpochOf(sessionToken) {
  return sha256Hex(sessionToken);
}

// #274: what a publisher and the loop may say about a relay's refusal. The relay's reply is
// untrusted text; only an HTTP status and a code from this closed set survive (anything else
// is 'UNLISTED', no body at all is 'NONE'), so a diagnostic can never carry a message, URL,
// token, annotation value or card.
export const PUBLISH_REJECTION_CODES = Object.freeze([
  'ACTION_RECOVERY_REQUIRED', 'ANNOTATION_CONFLICT', 'ANNOTATION_ORPHAN',
  'ANNOTATION_PROOF_MISMATCH', 'BAD_ACTION_ACK', 'BAD_EVENTS', 'BAD_HAND_REPLAY',
  'BAD_JSON', 'BAD_LEVEL_CLOCK', 'BAD_MESSAGES', 'BAD_PUBLISH_ID', 'BAD_RESULT_HOLD', 'BAD_TURN_DEADLINE',
  'BAD_VIEWS', 'COACH_PROOF_MISMATCH', 'COACH_PROOF_REQUIRED', 'COACH_SEMANTIC_CONFLICT',
  'EXPLOIT_BEFORE_GAMEOVER', 'FORBIDDEN', 'FORBIDDEN_LITERAL', 'FORBIDDEN_LITERAL_UNAVAILABLE',
  'HINT_PROOF_MISMATCH', 'INTERNAL', 'NOT_FOUND', 'PAYLOAD_TOO_LARGE', 'PERSIST_FAILED',
  'PRIVATE_LITERAL_INVALID', 'TRAINING_PROOF_MISMATCH', 'UNAUTHORIZED', 'VIEWS_REQUIRED',
]);
const PUBLISH_REJECTION_SET = new Set(PUBLISH_REJECTION_CODES);

// Refusals after which the explanatory annotation is retired rather than resent. Proof
// mismatch and conflict depend on the exact body and what the relay already holds.
// FORBIDDEN_LITERAL does NOT depend on the body alone: the relay's deny set includes the
// current hand's private cards (collectPrivateLiteralsDetailed), so an explanation of a past
// hand that names a public card can be refused only while that card is someone's hole card
// in the hand being played, and could be accepted later. Retiring it anyway is a deliberate,
// conservative trade (privacy fail-safe; the text stays on the item with the refusal and the
// audit line) at the cost of possibly losing an innocent explanation. Whether such a
// collision caused the 2026-10-08 refusal is an unconfirmed hypothesis.
// Transient or ordering-dependent refusals are deliberately absent — ANNOTATION_ORPHAN (the
// machine row has not been published yet), EXPLOIT_BEFORE_GAMEOVER,
// FORBIDDEN_LITERAL_UNAVAILABLE and every 5xx stay fail-closed.
export const RETIRABLE_ANNOTATION_REJECTIONS = Object.freeze({
  ANNOTATION_PROOF_MISMATCH: 400,
  FORBIDDEN_LITERAL: 400,
  ANNOTATION_CONFLICT: 409,
});

// Strict on both fields: a present, own (not inherited) allowlisted code AND the integer
// status that code is listed with. A missing status and a missing code are never "equal":
// evidence, audit rows and reported refusals without them authorize nothing.
export function isRetirableAnnotationRejection(httpStatus, serverCode) {
  return typeof serverCode === 'string'
    && Object.prototype.hasOwnProperty.call(RETIRABLE_ANNOTATION_REJECTIONS, serverCode)
    && Number.isInteger(httpStatus)
    && RETIRABLE_ANNOTATION_REJECTIONS[serverCode] === httpStatus;
}

// The one definition of a recorded attempt that carries explanatory annotations and nothing
// else (plus the replay trigger the publisher itself attaches) — the only kind that may be
// retired. A view, coach note or machine row is never dropped by that path.
const ANNOTATION_ONLY_BODY_KEYS = new Set(['publishId', 'trainingAnnotations', 'handReplay']);
export function isAnnotationOnlyAttempt(record) {
  const body = record?.body;
  return Boolean(record?.annotationAuthority) && !record.coachAuthority && !record.trainingAuthority
    && body !== null && typeof body === 'object' && !Array.isArray(body)
    && Array.isArray(body.trainingAnnotations)
    && Object.keys(body).every((key) => ANNOTATION_ONLY_BODY_KEYS.has(key));
}

// #292: the one definition of a recorded attempt that carries a coach note and nothing else
// (plus the replay trigger the publisher itself attaches) — the only kind a withholding may
// keep as evidence and let the publisher remove. A view, an action acknowledgement, a training
// row or an annotation is never dropped by that path.
const COACH_ONLY_BODY_KEYS = new Set(['publishId', 'coach', 'handReplay']);
export function isCoachOnlyAttempt(record) {
  const body = record?.body;
  return plainObject(record?.coachAuthority) && !record.trainingAuthority && !record.annotationAuthority
    && plainObject(body) && Array.isArray(body.coach) && body.coach.length === 1
    && Object.keys(body).every((key) => COACH_ONLY_BODY_KEYS.has(key));
}

// #292: a coach note is exactly the proof-bearing form of the queue item it names: every string
// the participant-card rule judges is one its digest covers, and its proof is that item's. A
// note with anything else in it (an extra field, an extra decision field) is not that item's.
export function isBoundCoachNote(note, authority) {
  if (!plainObject(note) || !plainObject(note.coachProof) || !plainObject(authority)
    || typeof authority.queueId !== 'string' || note.handNo !== authority.handNo) return false;
  // #310: a note whose decisions are not rows the digest can read (`[null]`) is no item's.
  if (note.decisions !== undefined && (!Array.isArray(note.decisions) || !note.decisions.every(plainObject))) return false;
  const digest = payloadSha256(note);
  return digest === authority.payloadSha256 && note.coachProof.payloadSha256 === digest
    && note.coachProof.id === publicProofId(authority.queueId)
    && JSON.stringify(proofBearingCoachNote(note, note.coachProof)) === JSON.stringify(note);
}

// Re-validates both fields: a child's reply is as untrusted as the relay's.
export function sanitizeRejectionFields(status, serverCode) {
  const httpStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0;
  const known = serverCode === 'NONE' || serverCode === 'UNLISTED' || PUBLISH_REJECTION_SET.has(serverCode);
  return { httpStatus, serverCode: known ? serverCode : 'UNLISTED' };
}

export function sanitizePublishRejection(status, json) {
  const raw = json !== null && typeof json === 'object' && !Array.isArray(json) ? json.code : undefined;
  return sanitizeRejectionFields(status, typeof raw === 'string' ? raw : 'NONE');
}

function closedTuple(status, serverCode) {
  const tuple = sanitizeRejectionFields(status, serverCode);
  return tuple.httpStatus === 0 ? null : tuple;
}

// #274: whether a recorded annotation-only attempt could be settled from retirement evidence
// by the training control (verifyRetirementEvidence) — the same internal exactness it will
// demand: one authority item per note, unique, every note bound to its item by value digest
// and by the public proof (id and digest). Checked by the publisher BEFORE it sends a retiring
// resend, so a refusal never becomes evidence that cannot be reconciled. Null when eligible,
// otherwise a closed reason.
export function annotationAttemptSettlementReason({ body, annotationAuthority } = {}) {
  const notes = body?.trainingAnnotations;
  const items = annotationAuthority?.items;
  if (!Array.isArray(notes) || !Array.isArray(items) || items.length === 0 || items.length !== notes.length) {
    return 'AUTHORITY_SHAPE';
  }
  const keys = new Set();
  for (const item of items) {
    if (!plainObject(item) || typeof item.evaluationId !== 'string' || typeof item.field !== 'string'
      || !/^[0-9a-f]{64}$/.test(item.valueSha256 ?? '')) return 'AUTHORITY_ITEM';
    const key = `${item.evaluationId}:${item.field}`;
    if (keys.has(key)) return 'AUTHORITY_DUPLICATE';
    keys.add(key);
  }
  // One-to-one: every note names a distinct item and every item is named by a note, so an
  // audit line of this body can never name an item the relay did not judge ([A, A] against
  // [A, B] would otherwise isolate B for a refusal B was never part of).
  const named = new Set();
  for (const note of notes) {
    if (!plainObject(note)) return 'NOTE_SHAPE';
    const key = `${note.evaluationId}:${note.field}`;
    if (named.has(key)) return 'NOTE_DUPLICATE';
    named.add(key);
    const bound = items.find((item) => item.evaluationId === note.evaluationId && item.field === note.field);
    if (!bound || note.valueSha256 !== bound.valueSha256) return 'NOTE_UNBOUND';
    if (!plainObject(note.annotationProof)
      || note.annotationProof.valueSha256 !== bound.valueSha256
      || note.annotationProof.id !== publicProofId(`${bound.evaluationId}:${bound.field}`)) return 'PROOF';
  }
  for (const key of keys) if (!named.has(key)) return 'AUTHORITY_UNCOVERED';
  return null;
}

// The closed tuple an error itself reports: the publisher child's envelope fields
// (PUBLISH_REJECTED / REJECTION_AUDIT_FAILED) or the details of a PENDING_ANNOTATION_BLOCKED
// refusal. Null for any other error; never a message or text. This — not the first tuple a
// recovery boundary may have attached — is what classifies the error itself.
export function ownRejectionTupleOf(error) {
  if (!error || typeof error !== 'object') return null;
  if (error.code === 'PUBLISH_REJECTED' || error.code === 'REJECTION_AUDIT_FAILED') {
    const own = error.envelope && typeof error.envelope === 'object' ? error.envelope : error;
    return closedTuple(own.httpStatus, own.serverCode);
  }
  if (error.code === 'PENDING_ANNOTATION_BLOCKED' && error.details && typeof error.details === 'object') {
    return closedTuple(error.details.httpStatus, error.details.serverCode);
  }
  return null;
}

// A tuple attached to the error itself (preserveInitialRejection) or, for a publisher child's
// failure, the closed tuple its reply carried (`envelope.rejection`): a refusal the child
// observed before failing for another reason travels to the loop and the app this way.
function attachedRejectionTupleOf(error) {
  if (!error || typeof error !== 'object') return null;
  const source = error.rejection && typeof error.rejection === 'object'
    ? error.rejection
    : (error.envelope?.rejection && typeof error.envelope.rejection === 'object' ? error.envelope.rejection : null);
  return source ? closedTuple(source.httpStatus, source.serverCode) : null;
}

const sameTuple = (a, b) => a.httpStatus === b.httpStatus && a.serverCode === b.serverCode;

// #274: the closed refusal tuple an error carries, re-validated. Precedence: a tuple attached by
// preserveInitialRejection (the FIRST relay refusal of a recovery sequence), then the error's
// own fields. Null for any other error.
export function rejectionTupleOf(error) {
  return attachedRejectionTupleOf(error) ?? ownRejectionTupleOf(error);
}

// A later, different closed tuple (the relay answered the recheck differently), kept apart from
// the first one by preserveInitialRejection. Null when there is none.
export function recheckRejectionTupleOf(error) {
  if (!error || typeof error !== 'object') return null;
  const source = error.recheckRejection && typeof error.recheckRejection === 'object'
    ? error.recheckRejection
    : (error.envelope?.recheckRejection && typeof error.envelope.recheckRejection === 'object' ? error.envelope.recheckRejection : null);
  return source ? closedTuple(source.httpStatus, source.serverCode) : null;
}

// A relay refusal (`original`) may be followed by a recovery step that fails for another
// reason — relay verification, retirement, evidence — and `failure` would otherwise replace the
// first closed status/code in every diagnostic. The first tuple travels on the replacement as
// `rejection`; a different tuple the recheck produced is kept separately as `recheckRejection`.
// Exactly two bounded fields, only sanitized status/code pairs — never messages, bodies, values.
//
// Boundaries compose from the inside out: an inner boundary (the pipeline's settlement, a
// publisher recovery) attaches before an outer one (the loop's publication) does, and the outer
// boundary caught its `original` before it invoked the inner one. So whenever `failure` already
// carries an attached tuple that differs from this caller's `original`, this caller's is the
// chronologically earlier refusal: it becomes `rejection`, and the inner boundary's first tuple
// — the earliest later answer — becomes `recheckRejection` (anything the inner boundary had
// kept after it is dropped; the record stays two tuples). An attached tuple equal to `original`
// is left exactly as it is, recheck included, so the same boundary applied twice is idempotent.
export function preserveInitialRejection(failure, original) {
  const initial = rejectionTupleOf(original);
  if (!initial || !failure || typeof failure !== 'object') return failure;
  const attached = attachedRejectionTupleOf(failure);
  if (attached) {
    if (sameTuple(attached, initial)) {
      // The same first refusal: nothing to reorder. The earliest recheck the original observed
      // is still merged when the failure carries none — once; a recheck already there stays.
      if (!recheckRejectionTupleOf(failure)) {
        const earlier = recheckRejectionTupleOf(original);
        if (earlier && !sameTuple(earlier, initial)) failure.recheckRejection = earlier;
      }
      return failure;
    }
    failure.rejection = initial;
    // The earliest later answer wins: a recheck the outer original already observed comes
    // before the inner boundary's first tuple.
    const earlier = recheckRejectionTupleOf(original);
    failure.recheckRejection = earlier && !sameTuple(earlier, initial) ? earlier : attached;
    return failure;
  }
  const own = ownRejectionTupleOf(failure);
  failure.rejection = initial;
  // The one recheck tuple is the EARLIEST later answer: a recheck the original already carried
  // (a retry that answered differently before this failure) comes before this failure's own
  // different answer, which is kept only when nothing earlier was observed.
  const earlier = recheckRejectionTupleOf(original);
  if (earlier && !sameTuple(earlier, initial)) failure.recheckRejection = earlier;
  else if (own && !sameTuple(own, initial)) failure.recheckRejection = own;
  return failure;
}

// The relay read the body and judged it (400/409/413 with a code of its own): server recovery
// or a restart cannot change that answer. Everything else — no JSON, auth, 5xx, transport —
// may still be a relay problem and keeps the recover-and-retry path.
export function isSemanticPublishRejection(httpStatus, serverCode) {
  return [400, 409, 413].includes(httpStatus) && serverCode !== 'NONE';
}

const ACTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const ACTION_REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ACTION_DIGEST_RE = /^[0-9a-f]{64}$/;
const ACTION_REASON_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

function actionContractError(code) {
  return Object.assign(new Error(code), { code });
}

// Shape validation belongs at HTTP ingress; poker legality remains engine-owned.
export function normalizeActionRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || typeof body.decisionId !== 'string' || !ACTION_ID_RE.test(body.decisionId)
    || !['fold', 'check', 'call', 'raise'].includes(body.action)) {
    throw actionContractError('BAD_ACTION');
  }
  const amount = body.amount ?? null;
  if (body.action === 'raise'
    ? !Number.isSafeInteger(amount) || amount <= 0
    : amount !== null) throw actionContractError('BAD_ACTION');
  const digest = sha256Hex(JSON.stringify({ action: body.action, amount }));
  const requestId = body.requestId === undefined
    ? `legacy-${sha256Hex(JSON.stringify({ decisionId: body.decisionId, digest }))}`
    : body.requestId;
  if (typeof requestId !== 'string' || !ACTION_REQUEST_ID_RE.test(requestId)) {
    throw actionContractError('BAD_ACTION');
  }
  const out = { decisionId: body.decisionId, requestId, action: body.action, amount, digest };
  if (body.note !== undefined) {
    if (typeof body.note !== 'string') throw actionContractError('BAD_ACTION');
    const note = normalizeFreeText(body.note, { maxChars: NOTE_MAX_CHARS, maxBytes: NOTE_MAX_BYTES });
    if (note) out.note = note;
  }
  return out;
}

export function validateHandReplayTrigger(body) {
  if (!plainObject(body) || !Array.isArray(body.handNos)) {
    throw actionContractError('BAD_HAND_REPLAY');
  }
  const seen = new Set();
  const handNos = [];
  for (const value of body.handNos) {
    if (!Number.isInteger(value) || value < 1) throw actionContractError('BAD_HAND_REPLAY');
    if (seen.has(value)) continue;
    seen.add(value);
    handNos.push(value);
  }
  if (handNos.length > HAND_REPLAY_TRIGGER_MAX) throw actionContractError('BAD_HAND_REPLAY');
  return handNos;
}

function replayMarker(handNo, reason) {
  return { handNo, unavailable: true, reason };
}

export function materializeHandReplay({ handNo, engineState, record, source }) {
  if (engineState == null) return replayMarker(handNo, 'REPLAY_UNAVAILABLE');
  if (record == null) {
    return replayMarker(handNo, source === 'archive' ? 'REPLAY_UNAVAILABLE' : 'REPLAY_NOT_COMPLETED');
  }
  if (source === 'archive') {
    try {
      if (record.handNo !== handNo) return replayMarker(handNo, 'REPLAY_UNAVAILABLE');
      validatePrivateRecord(record, `hand-${handNo}`);
    } catch {
      return replayMarker(handNo, 'REPLAY_UNAVAILABLE');
    }
  }
  try {
    // A hand read from the archive is this game's only if it was played under its rules.
    assertRecordOfGame(engineState.config, record);
    return replayRecord(record, {
      reveal: engineState.config?.replayReveal ?? 'showdown',
      humanIds: Array.isArray(engineState.seats) ? humanIdsOf(engineState.seats) : undefined,
    });
  } catch {
    return replayMarker(handNo, 'REPLAY_UNAVAILABLE');
  }
}

export function sameActionIdentity(left, right) {
  return Boolean(left && right && ['gameEpoch', 'decisionId', 'requestId', 'digest']
    .every((key) => left[key] === right[key]));
}

// Both the transport and server use this pure validator. Only the server can bind
// an acknowledgement to its durable receipt, and only on an authoritative view.
export function validateActionAck(ack, { receipt, gameEpoch, view, viewOnly = false } = {}) {
  if (!ack || typeof ack !== 'object' || Array.isArray(ack)
    || Object.keys(ack).some((key) => !['gameEpoch', 'decisionId', 'requestId', 'digest', 'phase', 'reason'].includes(key))
    || typeof ack.gameEpoch !== 'string' || !ACTION_DIGEST_RE.test(ack.gameEpoch)
    || typeof ack.decisionId !== 'string' || !ACTION_ID_RE.test(ack.decisionId)
    || typeof ack.requestId !== 'string' || !ACTION_REQUEST_ID_RE.test(ack.requestId)
    || typeof ack.digest !== 'string' || !ACTION_DIGEST_RE.test(ack.digest)
    || !['consumed', 'rejected'].includes(ack.phase)
    || typeof ack.reason !== 'string' || !ACTION_REASON_RE.test(ack.reason)
    || viewOnly || view === undefined || view === null || typeof view !== 'object' || Array.isArray(view)
    || (gameEpoch !== undefined && ack.gameEpoch !== gameEpoch)
    || (receipt !== undefined && !sameActionIdentity(ack, receipt))
    || (ack.phase === 'rejected' && view.legal?.decisionId !== ack.decisionId)
    || (ack.phase === 'consumed' && view.legal?.decisionId === ack.decisionId)) {
    throw actionContractError('BAD_ACTION_ACK');
  }
  if (receipt && ['consumed', 'rejected'].includes(receipt.phase)
    && (receipt.phase !== ack.phase || receipt.reason !== ack.reason)) {
    throw actionContractError('BAD_ACTION_ACK');
  }
  return { ...ack };
}

export const SUPPORTED_TRAINING_AUTHORITY_SCHEMAS = Object.freeze([1, 2]);
export const TRAINING_CHUNK_SLACK_BYTES = 4096;
export const EXPLANATION_MAX_CHARS = 600;
export const TRAINING_SUMMARY_LIMITS = Object.freeze({
  reason: 256,
  key: 64,
  version: 32,
  explanation: EXPLANATION_MAX_CHARS,
});

export const CHOSEN_ACTION_VOCABULARY = Object.freeze(['fold', 'check', 'call', 'raise']);
export const RECOMMENDED_ACTION_VOCABULARY = Object.freeze(['fold', 'check', 'call', 'raise', 'bet']);

// D9 결정 identity. `training/contracts.js`가 이것을 import해 생산자·서버가 같은
// 문법을 쓴다 — 서버는 training 모듈을 부를 수 없으므로 정본이 여기에 있어야 한다.
export const EVALUATION_ID_MAX = 256;
export const EVALUATION_ID_RE = /^([0-9a-f]{64}):(d-\d+-[a-z]+-\d+):([a-z0-9-]{1,64})@(\d+\.\d+\.\d+)$/;

const HEX64_RE = /^[0-9a-f]{64}$/;
const EXPLOIT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SUMMARY_CODE_RE = /^[A-Z_]{1,64}$/;

// exploit adjustment의 어휘는 닫힌 3×3이고 생산자는 우리 evaluator다. 미지 키·미지
// 값은 드롭이 아니라 오류로 다룬다(드롭하면 게시자가 선언한 digest와 어긋난다).
export const EXPLOIT_ADJUSTMENT_KEYS = Object.freeze(['bluff', 'thinValue', 'defense']);
export const EXPLOIT_ADJUSTMENT_LEVELS = Object.freeze(['increase', 'decrease', 'hold']);

// 코치·서버가 공유하는 비공개 필드 목록과 경로 계열. 한 규칙은 한 곳에 산다.
export const PRIVATE_PLAYER_FIELDS = Object.freeze([
  'archetype', 'personality', 'bluffFreq', 'threeBetFreq', 'tiltProne',
  'policyId', 'policyVersion', 'sampledProbability', 'reasonCode', 'policySeed', 'configDigest',
]);
export const FORBIDDEN_PATH_RE = /(?:\/(?:Users|home|tmp|var|private|etc|opt|root)\b|[A-Za-z]:\\)/;
export const FORBIDDEN_PATH_LITERALS = Object.freeze(['.session-store']);

const CARD_RE = /^[2-9TJQKA][cdhs]$/;

function plainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function privateScalar(value, label) {
  if (!['string', 'number', 'boolean'].includes(typeof value) || String(value).length === 0) {
    throw coded('PRIVATE_LITERAL_INVALID', `${label} is not a non-empty scalar`);
  }
  return String(value);
}

function privateCards(value, label) {
  if (!Array.isArray(value)
    || value.length !== 2
    || !value.every((card) => typeof card === 'string' && CARD_RE.test(card))) {
    throw coded('PRIVATE_LITERAL_INVALID', `${label} is not a two-card array`);
  }
  return value;
}

export function validatePrivateRecord(record, label, { allowedPlayerIds = null, live = false } = {}) {
  if (!plainObject(record) || !Number.isInteger(record.handNo) || record.handNo < 1
    || !plainObject(record.holes) || Object.keys(record.holes).length === 0
    || !plainObject(record.startStacks)) {
    throw coded('PRIVATE_LITERAL_INVALID', `${label} is not a complete hand record`);
  }
  const holeIds = Object.keys(record.holes).sort();
  const stackIds = Object.keys(record.startStacks).sort();
  if (holeIds.length !== stackIds.length
    || holeIds.some((playerId, index) => playerId !== stackIds[index])) {
    throw coded('PRIVATE_LITERAL_INVALID', `${label} participants do not bind holes to startStacks`);
  }
  if ((Object.hasOwn(record.startStacks, HOST_ID) && !holeIds.includes(HOST_ID))
    || (allowedPlayerIds && holeIds.some((playerId) => !allowedPlayerIds.has(playerId)))) {
    throw coded('PRIVATE_LITERAL_INVALID', `${label} participants do not bind engine seats`);
  }
  const physicalCards = new Set();
  for (const [playerId, cards] of Object.entries(record.holes)) {
    if (typeof playerId !== 'string' || playerId.length === 0) {
      throw coded('PRIVATE_LITERAL_INVALID', `${label}.holes has an invalid player id`);
    }
    privateCards(cards, `${label}.holes.${playerId}`);
    for (const card of cards) {
      if (physicalCards.has(card)) {
        throw coded('PRIVATE_LITERAL_INVALID', `${label} contains duplicate physical cards`);
      }
      physicalCards.add(card);
    }
    if (typeof record.startStacks[playerId] !== 'number'
      || !Number.isFinite(record.startStacks[playerId])) {
      throw coded('PRIVATE_LITERAL_INVALID', `${label}.startStacks.${playerId} is invalid`);
    }
  }
  if (!Array.isArray(record.board) || record.board.length > 5) {
    throw coded('PRIVATE_LITERAL_INVALID', `${label}.board is invalid`);
  }
  // Rules version allow-list and closed ante rows (issue 406): an unknown version or an
  // ante row with any extra key never reaches a replay.
  try {
    rulesOfRecord(record, { live });
  } catch {
    throw coded('PRIVATE_LITERAL_INVALID', `${label} has an unknown rules version or an invalid ante row`);
  }
  const cardZones = [['board', record.board]];
  if (Object.hasOwn(record, 'deck')) cardZones.push(['deck', record.deck]);
  for (const [zone, cards] of cardZones) {
    if (!Array.isArray(cards)
      || !cards.every((card) => typeof card === 'string' && CARD_RE.test(card))) {
      throw coded('PRIVATE_LITERAL_INVALID', `${label}.${zone} is invalid`);
    }
    for (const card of cards) {
      if (physicalCards.has(card)) {
        throw coded('PRIVATE_LITERAL_INVALID', `${label} repeats a physical card across zones`);
      }
      physicalCards.add(card);
    }
  }
  const reveals = record.showdown == null
    ? []
    : record.showdown?.reveals;
  if (!Array.isArray(reveals)) {
    throw coded('PRIVATE_LITERAL_INVALID', `${label}.showdown.reveals is not an array`);
  }
  const revealedPlayers = new Set();
  for (const [index, reveal] of reveals.entries()) {
    if (!plainObject(reveal) || typeof reveal.playerId !== 'string' || reveal.playerId.length === 0) {
      throw coded('PRIVATE_LITERAL_INVALID', `${label}.showdown.reveals.${index} is invalid`);
    }
    privateCards(reveal.cards, `${label}.showdown.reveals.${index}.cards`);
    if (revealedPlayers.has(reveal.playerId)
      || !Object.hasOwn(record.holes, reveal.playerId)
      || reveal.cards.some((card, cardIndex) => card !== record.holes[reveal.playerId][cardIndex])) {
      throw coded('PRIVATE_LITERAL_INVALID', `${label} reveal is not bound to the player's holes`);
    }
    revealedPlayers.add(reveal.playerId);
  }
  return record;
}

// Issue 406: what createGame stores — an ante exactly { format: 'bb', bbPercent 10..100 },
// payouts only as a normalized structure paying two places or more, both tournament only.
function storedTournamentRulesValid(config, seats) {
  const hasAnte = Object.hasOwn(config, 'ante');
  const hasPayouts = Object.hasOwn(config, 'payouts');
  if (!hasAnte && !hasPayouts) return true;
  if (config.mode === 'cash-training') return false;
  if (hasAnte) {
    const ante = config.ante;
    if (!plainObject(ante) || Object.keys(ante).length !== 2 || ante.format !== 'bb'
      || !Number.isInteger(ante.bbPercent) || ante.bbPercent < 10 || ante.bbPercent > 100) return false;
  }
  if (hasPayouts) {
    let normalized;
    try {
      normalized = normalizePayouts(config.payouts, { seats });
    } catch {
      return false;
    }
    if (normalized.shares.length < 2 || normalized.presetId !== config.payouts.presetId) return false;
  }
  return true;
}

// Input: plain JSON values (defined at rulesOfRecord, shared/hand-replay.js).
export function validatePrivateEngineState(engineState, { expectedSessionToken = null } = {}) {
  if (!plainObject(engineState)
    || ![1, 2, 3].includes(engineState.schemaVersion)
    || !Number.isInteger(engineState.stateVersion) || engineState.stateVersion < 0
    || !plainObject(engineState.config)
    || typeof engineState.sessionToken !== 'string' || engineState.sessionToken.length === 0
    || !Number.isInteger(engineState.handNo) || engineState.handNo < 0
    || !['idle', 'in_hand'].includes(engineState.phase)
    || !Array.isArray(engineState.seats) || engineState.seats.length < 2
    || typeof engineState.gameOver !== 'boolean'
    || !Object.hasOwn(engineState, 'hand')
    || !Object.hasOwn(engineState, 'lastHand')) {
    throw coded('PRIVATE_LITERAL_INVALID', 'engine state security schema is incomplete');
  }
  // Schema 3 is exactly a game with an ante or a multi-place payout (issue 406): an
  // older relay refuses it closed.
  if ((engineState.schemaVersion === 3)
    !== (Object.hasOwn(engineState.config, 'ante') || Object.hasOwn(engineState.config, 'payouts'))) {
    throw coded('PRIVATE_LITERAL_INVALID', 'engine state schema does not match its tournament rules');
  }
  if (!storedTournamentRulesValid(engineState.config, engineState.seats.length)) {
    throw coded('PRIVATE_LITERAL_INVALID', 'engine state tournament rules are not a stored ante or multi-place payout');
  }
  const seatIds = new Set();
  for (const seat of engineState.seats) {
    if (!plainObject(seat) || typeof seat.playerId !== 'string' || seat.playerId.length === 0
      || seatIds.has(seat.playerId)) {
      throw coded('PRIVATE_LITERAL_INVALID', 'engine state contains an invalid seat');
    }
    seatIds.add(seat.playerId);
  }
  if (expectedSessionToken !== null && engineState.sessionToken !== expectedSessionToken) {
    throw coded('PRIVATE_LITERAL_INVALID', 'engine state session token does not match the server');
  }
  if ((engineState.phase === 'in_hand') !== (engineState.hand !== null)) {
    throw coded('PRIVATE_LITERAL_INVALID', 'engine phase does not bind hand presence');
  }
  if (engineState.hand !== null) {
    // The hand in play has no pots yet; its ante rows are bound to the game's ante by
    // the engine's own check (issue 406).
    validatePrivateRecord(
      { ...engineState.hand, handNo: engineState.handNo },
      'state.hand',
      { allowedPlayerIds: seatIds, live: true },
    );
    try {
      assertLiveHandRules(engineState);
    } catch {
      throw coded('PRIVATE_LITERAL_INVALID', 'state.hand does not hold the game\'s ante rules');
    }
  }
  if (engineState.lastHand !== null) {
    validatePrivateRecord(engineState.lastHand, 'state.lastHand', { allowedPlayerIds: seatIds });
    try {
      assertLastHandRules(engineState);
    } catch {
      throw coded('PRIVATE_LITERAL_INVALID', 'state.lastHand does not hold the game\'s ante rules');
    }
  }
  const lastHandNo = engineState.lastHand?.handNo ?? null;
  // `end --result abort`는 진행 중이던 핸드를 완료로 기록하지 않고 버린다(engine/cli.js의
  // cmdEnd: hand=null·gameOver=true·result='abort', handNo는 그대로). 그래서 버려진 핸드
  // 번호가 handNo에 남고 lastHand는 그 이전 핸드다 — 위조가 아니라 중단의 정상 형태이므로
  // 이 한 가지 모양만 예외로 둔다. 그렇지 않으면 §6 롤백의 미해소 게시 해소 단계에서
  // exploit은 409, explanation은 500이 되어 큐를 영원히 비우지 못한다.
  const abandonedHand = engineState.hand === null && engineState.result === 'abort';
  if ((engineState.hand !== null
    && lastHandNo !== null
    && lastHandNo !== engineState.handNo - 1)
    || (engineState.hand === null
      && lastHandNo !== null
      && lastHandNo !== engineState.handNo
      && !(abandonedHand && lastHandNo === engineState.handNo - 1))
    || (engineState.hand === null && lastHandNo === null && engineState.handNo !== 0
      && !(abandonedHand && engineState.handNo === 1))) {
    throw coded('PRIVATE_LITERAL_INVALID', 'engine hand numbers are inconsistent');
  }
  if (engineState.gameOver
    && (engineState.phase !== 'idle'
      || engineState.hand !== null
      || !['win', 'lose', 'completed', 'abort'].includes(engineState.result)
      || (engineState.result !== 'abort' && engineState.lastHand === null))) {
    throw coded('PRIVATE_LITERAL_INVALID', 'gameOver is not backed by terminal engine state');
  }
  return engineState;
}

/**
 * 파싱된 JSON만 받는 순수 수집기(fs 없음). 코치(`coachForbiddenLiterals`)와 서버
 * (`collectDenyLiterals`)가 같은 규칙을 쓰기 위한 정본이다.
 * `records`는 핸드 레코드의 배열이며, 각 레코드에서 showdown으로 공개된 카드는 뺀다.
 */
export function participantHiddenCards(record, humanIds) {
  const revealed = new Set((record?.showdown?.reveals ?? []).map((row) => row.playerId));
  const cards = [];
  for (const id of humanIds ?? []) {
    if (id === HOST_ID) continue;
    if (revealed.has(id)) continue;
    const holes = record?.holes?.[id];
    if (Array.isArray(holes)) cards.push(...holes);
  }
  return cards;
}

export function collectPrivateLiteralsDetailed({ players, engineState, records } = {}, { alwaysDenyHumanSeats = false } = {}) {
  const cards = new Set();
  const others = new Set();
  const list = Array.isArray(players) ? players : players?.players;
  if (!Array.isArray(list) || !Array.isArray(records)) {
    throw coded('PRIVATE_LITERAL_INVALID', 'private literal inputs are incomplete');
  }
  validatePrivateEngineState(engineState);
  const playerIds = new Set();
  for (const player of list) {
    if (!plainObject(player) || typeof player.playerId !== 'string' || player.playerId.length === 0) {
      throw coded('PRIVATE_LITERAL_INVALID', 'players contains an invalid row');
    }
    if (playerIds.has(player.playerId)) {
      throw coded('PRIVATE_LITERAL_INVALID', 'players contains a duplicate player id');
    }
    playerIds.add(player.playerId);
    if (player.playerId === HOST_ID) continue;
    for (const field of PRIVATE_PLAYER_FIELDS) {
      const value = player?.[field];
      if (value !== undefined && value !== null) others.add(privateScalar(value, `player.${field}`));
    }
    if (player.policy !== undefined && player.policy !== null) {
      if (!plainObject(player.policy)) {
        throw coded('PRIVATE_LITERAL_INVALID', 'player.policy is not an object');
      }
      others.add(JSON.stringify(player.policy));
      for (const [field, value] of Object.entries(player.policy)) {
        others.add(privateScalar(value, `player.policy.${field}`));
      }
    }
  }
  const seatIds = engineState.seats.map((seat) => seat.playerId);
  if (playerIds.size !== seatIds.length || seatIds.some((playerId) => !playerIds.has(playerId))) {
    throw coded('PRIVATE_LITERAL_INVALID', 'players do not bind every engine seat');
  }
  if (engineState.policySeed !== undefined && engineState.policySeed !== null) {
    others.add(privateScalar(engineState.policySeed, 'state.policySeed'));
  }
  const replayAll = engineState.config?.replayReveal === 'all';
  const holes = engineState.hand?.holes;
  if (holes) {
    for (const [playerId, holeCards] of Object.entries(holes)) {
      if (playerId === HOST_ID) continue;
      for (const card of holeCards) cards.add(String(card));
    }
  }
  const allowedPlayerIds = new Set(engineState.seats.map((seat) => seat.playerId));
  const seatById = new Map(engineState.seats.map((seat) => [seat.playerId, seat]));
  // Callers list the hand in play with the archive; that record, exactly the engine's hand
  // the check above validated (its blind and ante rows included), is read as the hand in
  // play, which has no pots yet (issue 406).
  const liveRecord = engineState.hand ? { ...engineState.hand, handNo: engineState.handNo } : null;
  for (const [recordIndex, candidate] of records.entries()) {
    const live = liveRecord !== null && isDeepStrictEqual(candidate, liveRecord);
    const record = validatePrivateRecord(candidate, `records.${recordIndex}`, { allowedPlayerIds, live });
    if (replayAll && !alwaysDenyHumanSeats) continue;
    const revealedPlayers = new Set((record.showdown?.reveals ?? []).map((reveal) => reveal.playerId));
    for (const [playerId, holeCards] of Object.entries(record.holes)) {
      if (playerId === HOST_ID || revealedPlayers.has(playerId)) continue;
      if (alwaysDenyHumanSeats && replayAll
        && !isHumanSeat(seatById.get(playerId) ?? { playerId })) continue;
      for (const card of holeCards) cards.add(String(card));
    }
  }
  return { cards, others };
}

export function collectPrivateLiterals(args) {
  const { cards, others } = collectPrivateLiteralsDetailed(args);
  return [...new Set([...cards, ...others])];
}

/**
 * #289: 수집기가 검증을 통과한 입력에서 빈 목록을 돌려줬을 때, 그것이 정당한 답인지 판정한다.
 * AI 좌석이 하나도 없으면(players 목록과 engine seats 둘 다) 비공개 persona/policy literal이
 * 없고, replay-all 세션의 핸드 사이에는 deny 범위에 숨은 카드도 없다. AI 좌석이 있는데
 * 목록이 비면 수집이 깨진 것이므로 호출자는 계속 fail-closed로 거부한다.
 */
export function emptyPrivateLiteralsAllowed({ players, engineState } = {}) {
  // Only the canonical array roster (engine/game-archive.js writes no other shape).
  const list = players;
  const seats = engineState?.seats;
  const config = engineState?.config;
  // The roster must agree with the game config too: rows relabelled human while the
  // config still counts an AI are not a session without AI.
  return Array.isArray(list) && list.length > 0 && aiRowsOf(list).length === 0
    && Array.isArray(seats) && seats.length > 0 && aiRowsOf(seats).length === 0
    && config?.aiCount === 0 && config.humanCount === seats.length;
}

/**
 * 수집된 literal 하나라도 들어 있거나 절대 경로·저장소 표지가 보이면 참.
 * `literals`가 비어 있어도 경로 계열은 검사한다 — 다만 호출자는 빈 목록 자체를
 * fail-closed 조건으로 다뤄야 한다(수집에 실패한 것과 구별되지 않기 때문). 예외는
 * `emptyPrivateLiteralsAllowed`가 참인 AI 0명 세션뿐이다(#289).
 */
export function textLeaksPrivate(text, literals) {
  if (typeof text !== 'string' || !text) return false;
  if (FORBIDDEN_PATH_RE.test(text)) return true;
  if (FORBIDDEN_PATH_LITERALS.some((literal) => text.includes(literal))) return true;
  return (Array.isArray(literals) ? literals : []).some(
    (literal) => typeof literal === 'string' && literal.length > 0 && text.includes(literal),
  );
}

const TRAINING_SUMMARY_KEYS = Object.freeze([
  'evaluationId',
  'handNo',
  'decisionId',
  'status',
  'street',
  'spotKey',
  'handClass',
  'chosen',
  'recommended',
  'evLossBb',
  'grade',
  'forced',
  'source',
  'recommendedTruncated',
  'detailRef',
  'detailSha256',
  'code',
  'reason',
  'coverage',
  'assistance',
  'dealSelection','dealSelectionContractVersion',
]);
const LEGACY_TRAINING_SUMMARY_KEYS = Object.freeze([
  'evaluationId', 'handNo', 'decisionId', 'status', 'street', 'spotKey', 'handClass',
  'chosen', 'recommended', 'evLossBb', 'grade', 'forced', 'source', 'explanation',
  'detailRef', 'detailSha256', 'code', 'reason',
]);

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function assertCappedString(value, max, label) {
  if (value == null) return;
  if (typeof value !== 'string') {
    throw coded('TRAINING_PROOF_MISMATCH', `${label} must be a string`);
  }
  if (value.length > max) {
    throw coded('SUMMARY_FIELD_TOO_LONG', `${label} exceeds ${max} characters`);
  }
}

export function compactAction(action, allowedActions = RECOMMENDED_ACTION_VOCABULARY) {
  if (action == null) return null;
  if (typeof action !== 'object' || Array.isArray(action)) {
    throw coded('TRAINING_PROOF_MISMATCH', 'action must be an object');
  }
  const name = action.action;
  if (name != null) {
    if (typeof name !== 'string' || !allowedActions.includes(name)) {
      throw coded('TRAINING_PROOF_MISMATCH', 'action leaf type invalid');
    }
  }
  const out = { action: name ?? null };
  if (action.sizeBb != null) {
    if (!Number.isFinite(action.sizeBb)) {
      throw coded('TRAINING_PROOF_MISMATCH', 'sizeBb must be a finite number');
    }
    out.sizeBb = action.sizeBb;
  }
  if (action.frequency != null) {
    if (!Number.isFinite(action.frequency) || action.frequency < 0 || action.frequency > 1) {
      throw coded('TRAINING_PROOF_MISMATCH', 'frequency must be a number in 0..1');
    }
    out.frequency = action.frequency;
  }
  if (action.evBb != null) {
    if (!Number.isFinite(action.evBb)) {
      throw coded('TRAINING_PROOF_MISMATCH', 'evBb must be a finite number');
    }
    out.evBb = action.evBb;
  } else {
    out.evBb = null;
  }
  return out;
}

function compactSource(source) {
  if (source == null) return null;
  if (typeof source !== 'object' || Array.isArray(source)) {
    throw coded('TRAINING_PROOF_MISMATCH', 'source must be an object');
  }
  if (source.id != null && typeof source.id !== 'string') {
    throw coded('TRAINING_PROOF_MISMATCH', 'source.id leaf type invalid');
  }
  if (source.version != null && typeof source.version !== 'string') {
    throw coded('TRAINING_PROOF_MISMATCH', 'source.version leaf type invalid');
  }
  assertCappedString(source.id, TRAINING_SUMMARY_LIMITS.key, 'source.id');
  assertCappedString(source.version, TRAINING_SUMMARY_LIMITS.version, 'source.version');
  const out = {};
  if (source.id !== undefined) out.id = source.id;
  if (source.version !== undefined) out.version = source.version;
  return out;
}

export function detailRefOf(evaluationId) {
  return sha256Hex(String(evaluationId));
}

export function canonicalTrainingJson(summary) {
  const out = {};
  for (const key of TRAINING_SUMMARY_KEYS) {
    if (summary?.[key] !== undefined) out[key] = summary[key];
  }
  return JSON.stringify(out);
}

export function trainingPayloadSha256(summary) {
  return sha256Hex(canonicalTrainingJson(summary));
}

export function legacyTrainingPayloadSha256(summary) {
  const out = {};
  for (const key of LEGACY_TRAINING_SUMMARY_KEYS) {
    if (summary?.[key] !== undefined) out[key] = summary[key];
  }
  return sha256Hex(JSON.stringify(out));
}

export function projectTrainingSummary(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw coded('TRAINING_PROOF_MISMATCH', 'training summary must be an object');
  }
  // identity는 문법으로만 확인된다. 문자열이기만 하면 `__proto__` 같은 값이
  // 맵 키로 흘러들고, detail 증명을 다른 결정에 결박할 여지가 생긴다.
  if (typeof item.evaluationId !== 'string'
    || item.evaluationId.length > EVALUATION_ID_MAX
    || !EVALUATION_ID_RE.test(item.evaluationId)) {
    throw coded('TRAINING_PROOF_MISMATCH', 'evaluationId is not a contract identity');
  }
  if (item.handNo != null && !Number.isInteger(item.handNo)) {
    throw coded('TRAINING_PROOF_MISMATCH', 'handNo must be an integer');
  }
  if (item.decisionId != null && typeof item.decisionId !== 'string') {
    throw coded('TRAINING_PROOF_MISMATCH', 'decisionId must be a string');
  }
  if (item.status != null && typeof item.status !== 'string') {
    throw coded('TRAINING_PROOF_MISMATCH', 'status must be a string');
  }
  if (item.street != null && typeof item.street !== 'string') {
    throw coded('TRAINING_PROOF_MISMATCH', 'street must be a string');
  }
  if (item.evLossBb != null && !Number.isFinite(item.evLossBb)) {
    throw coded('TRAINING_PROOF_MISMATCH', 'evLossBb must be a finite number');
  }
  if (item.grade != null && typeof item.grade !== 'string') {
    throw coded('TRAINING_PROOF_MISMATCH', 'grade must be a string');
  }
  if (item.forced != null && typeof item.forced !== 'boolean') {
    throw coded('TRAINING_PROOF_MISMATCH', 'forced must be a boolean');
  }
  assertCappedString(item.reason, TRAINING_SUMMARY_LIMITS.reason, 'reason');
  assertCappedString(item.spotKey, TRAINING_SUMMARY_LIMITS.key, 'spotKey');
  assertCappedString(item.handClass, TRAINING_SUMMARY_LIMITS.key, 'handClass');
  assertCappedString(item.code, TRAINING_SUMMARY_LIMITS.key, 'code');
  const recommended = Array.isArray(item.recommended)
    ? item.recommended.map((action) => compactAction(action, RECOMMENDED_ACTION_VOCABULARY))
    : [];
  const out = {
    evaluationId: item.evaluationId,
    handNo: item.handNo,
    decisionId: item.decisionId,
    status: item.status,
    street: item.street,
    spotKey: item.spotKey ?? null,
    handClass: item.handClass ?? null,
    chosen: compactAction(item.chosen, CHOSEN_ACTION_VOCABULARY),
    recommended,
    evLossBb: item.evLossBb ?? null,
    grade: item.grade ?? null,
    forced: item.forced === true,
    source: compactSource(item.source),
  };
  // D9 ③: detailRef는 이 evaluation에서 파생된 값이어야 한다. 문법만 보면 유효한
  // 토큰 보유자가 A의 summary에 B의 detail 증명을 실을 수 있다.
  if (item.detailRef !== undefined) {
    if (typeof item.detailRef !== 'string'
      || !HEX64_RE.test(item.detailRef)
      || item.detailRef !== detailRefOf(item.evaluationId)) {
      throw coded('TRAINING_PROOF_MISMATCH', 'detailRef is not derived from this evaluationId');
    }
    out.detailRef = item.detailRef;
  }
  if (Object.hasOwn(item, 'detailSha256')) {
    if (typeof item.detailSha256 !== 'string' || !HEX64_RE.test(item.detailSha256)) {
      throw coded('TRAINING_PROOF_MISMATCH', 'detailSha256 must be a sha256 digest');
    }
    out.detailSha256 = item.detailSha256;
  }
  if (item.code) out.code = item.code;
  if (item.reason) out.reason = item.reason;
  out.recommendedTruncated = item.recommendedTruncated === true;
  if (Object.hasOwn(item, 'assistance')) out.assistance = projectAssistance(item.assistance);
  Object.assign(out,dealSelectionFields(item));
  if (Object.hasOwn(item, 'coverage')) out.coverage = projectCoverageFor(item.source, item.coverage);
  if (isCoverageReferenceSource(item.source)
    && !Object.hasOwn(item, 'coverage')) throw coded('TRAINING_PROOF_MISMATCH', 'v2 coverage missing');
  out.payloadSha256 = trainingPayloadSha256(out);
  return out;
}

function projectExploitAdjustment(adjustment) {
  if (typeof adjustment !== 'object' || adjustment === null || Array.isArray(adjustment)) {
    throw coded('ANNOTATION_PROOF_MISMATCH', 'exploit adjustment must be an object');
  }
  const keys = Object.keys(adjustment);
  if (keys.length !== EXPLOIT_ADJUSTMENT_KEYS.length
    || EXPLOIT_ADJUSTMENT_KEYS.some((key) => !Object.hasOwn(adjustment, key))) {
    throw coded('ANNOTATION_PROOF_MISMATCH', 'exploit adjustment must contain the complete vocabulary');
  }
  const next = Object.create(null);
  for (const key of EXPLOIT_ADJUSTMENT_KEYS) {
    const level = adjustment[key];
    if (typeof level !== 'string' || !EXPLOIT_ADJUSTMENT_LEVELS.includes(level)) {
      throw coded('ANNOTATION_PROOF_MISMATCH', `exploit adjustment level is not in the vocabulary: ${key}`);
    }
    next[key] = level;
  }
  return next;
}

function projectExploitValue(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw coded('ANNOTATION_PROOF_MISMATCH', 'exploit value must be an object');
  }
  if (!Array.isArray(value.opponents) || value.opponents.length === 0) {
    throw coded('ANNOTATION_PROOF_MISMATCH', 'exploit opponents must be a non-empty array');
  }
  const opponents = value.opponents.map((row) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw coded('ANNOTATION_PROOF_MISMATCH', 'exploit opponent must be an object');
      }
      if (typeof row.opponentId !== 'string' || !EXPLOIT_ID_RE.test(row.opponentId)) {
        throw coded('ANNOTATION_PROOF_MISMATCH', 'exploit opponentId is not an identifier');
      }
      if (typeof row.policyId !== 'string' || !EXPLOIT_ID_RE.test(row.policyId)) {
        throw coded('ANNOTATION_PROOF_MISMATCH', 'exploit policyId is not an identifier');
      }
      if (!plainObject(row.comparison)
        || typeof row.comparison.summaryCode !== 'string'
        || !SUMMARY_CODE_RE.test(row.comparison.summaryCode)) {
        throw coded('ANNOTATION_PROOF_MISMATCH', 'exploit comparison.summaryCode is not a code');
      }
      const out = {
        opponentId: row.opponentId,
        policyId: row.policyId,
        adjustment: projectExploitAdjustment(row.adjustment),
        comparison: { summaryCode: row.comparison.summaryCode },
      };
      return out;
    });
  const named = opponents.some((row) => row.opponentId === value.primary);
  if (typeof value.primary !== 'string' || !named) {
    throw coded('ANNOTATION_PROOF_MISMATCH', 'exploit primary must name one of the opponents');
  }
  return { opponents, primary: value.primary };
}

export function annotationCanonicalJson({ field, status, value }) {
  return JSON.stringify({ field, status, value });
}

export function annotationValueSha256(tuple) {
  return sha256Hex(annotationCanonicalJson(tuple));
}

export function legacyExplanationAnnotation(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  if (text.length <= EXPLANATION_MAX_CHARS) return { status: 'ready', value: text };
  return { status: 'unavailable', value: null, sealReason: 'LEGACY_OVER_CAP' };
}

export function projectTrainingAnnotation({ evaluationId, payloadSha256, field, value, status }) {
  if (field !== 'explanation' && field !== 'exploit') {
    throw coded('ANNOTATION_PROOF_MISMATCH', 'annotation field is invalid');
  }
  if (status !== 'ready' && status !== 'unavailable') {
    throw coded('ANNOTATION_PROOF_MISMATCH', 'annotation status is invalid');
  }
  let projectedValue = null;
  if (status === 'unavailable') {
    projectedValue = null;
  } else if (field === 'explanation') {
    if (typeof value !== 'string') {
      throw coded('ANNOTATION_PROOF_MISMATCH', 'explanation must be a string');
    }
    if (value.length > EXPLANATION_MAX_CHARS) {
      throw coded('ANNOTATION_PROOF_MISMATCH', 'explanation exceeds 600 characters');
    }
    projectedValue = value;
  } else {
    projectedValue = projectExploitValue(value);
  }
  return {
    evaluationId,
    payloadSha256,
    field,
    status,
    value: projectedValue,
    valueSha256: annotationValueSha256({ field, status, value: projectedValue }),
  };
}

export function trainingBodyByteLength({ publishId = MAX_PUBLISH_ID, training, trainingAuthority }) {
  return utf8ByteLength(JSON.stringify({ publishId, training, trainingAuthority }));
}

export function annotationBodyByteLength({
  publishId = MAX_PUBLISH_ID, trainingAnnotations, annotationAuthority,
}) {
  return utf8ByteLength(JSON.stringify({ publishId, trainingAnnotations, annotationAuthority }));
}
