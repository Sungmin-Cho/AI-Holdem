#!/usr/bin/env node
import { JEV_CONFIG, validateJevConfig, validateOpponentRuntime, resolveOpponentRuntime, jevRollForwardOf } from '../shared/opponent-runtime.js';
import { validJevPending, sameJevIdentity } from '../shared/jev-pending.js';
import { boundJevDiagnostics } from './jev-diagnostics.js';
import { createJevRuntime, preflightJev } from './jev-runtime.js';
import { buildJevCandidates, projectJevState, jevError, selectJevAction, jevGuardContext } from './jev-player.js';
import { deriveUnit } from '../training/policies/rng.js';
import {appendBoundedMetric} from '../shared/runtime-bounds.js';
import { classifyDecision, validatedDecision, legalFromMessage, projectRejectionForSink, validateDiagnostics, validateRawDiagnostics, retryWillCorrect, correctionMessage, CORRECTABLE_DETAILS } from './player-decision.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { childSpawnOptions } from '../shared/child-spawn-options.js';
import { resolveSessionReference } from './reference-source.js';
import { openContained, writeContained } from './training-store.js';
import { ABANDON_REASONS, abortModeFor, neverDealt, reviewWaivable, validateAbortingCheckpoint, validRecoveryOperation } from './recovery-exit.js';
import { createHintControl, checkHintResume } from './hint-control.js';
import fs from 'node:fs';
import {sealPreparation, readPreparation} from './session-preparation.js';
import { cliModeDefaults } from '../shared/game-setup.js';
import { snapshotShares } from '../shared/payouts.js';
import { recordOfGameHolds, rulesOfRecord } from '../shared/hand-replay.js';
import { paceFor, resultHoldMsFor, RESULT_HOLD_MAX_SEC } from '../shared/pace.js';
import {checkDealBiasResume} from '../shared/deal-selection.js';
import { playerBudget, playerFailureCategory } from '../shared/player-budget.js';
import { createSessionControl, retryControlWrite } from './session-control.js';
import { HOST_ID, aiRowsOf, isHumanSeat, validateParticipantList } from '../shared/seat-roles.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { types as utilTypes } from 'node:util';
import {
  acquireOwnedLock,
  processStartTime,
  ownedProcessStartTime,
  parseOwnedLockIdentity,
  serverProcessStartTime,
  readOwnedLock,
  releaseOwnedLock,
  validOwnedIdentity,
  verifyOwnedLock,
  writeJsonAtomic,
} from '../engine/state.js';
import { terminateWin32ProcessStartedAt, win32OwnedFileTime } from '../engine/process-identity.js';
import { createListenerOwnedBy } from './listener-ownership.js';
import { createRelayAccess } from './relay-access.js';
import { createRelayRootOwner, writeRelayJsonAtomic } from '../server/action-receipts.js';
import {
  buildPlayerPrompt,
  createProductionResolver,
  extractJsonLine,
  isArgvSafeSessionId,
  RUNTIME_TABLE,
  WARMUP_TIMEOUT_MS,
} from './player-runtime.js';
import {
  assertHostText,
  cardTokenLeaks,
  coachNoteStrings,
  collectPrivateLiteralsDetailed,
  gameEpochOf,
  isAnnotationOnlyAttempt,
  isRetirableAnnotationRejection,
  isSemanticPublishRejection,
  ownRejectionTupleOf,
  preserveInitialRejection,
  recheckRejectionTupleOf,
  rejectionTupleOf,
  sanitizeRejectionFields,
  coachNoteClaimAllowed,
  isBoundCoachNote,
  isCoachOnlyAttempt,
  participantSessionOf,
  payloadSha256,
  projectTrainingSummary,
  REVIEW_COACH_HEADING,
  validatePrivateRecord,
  validatePrivateEngineState,
  rosterListOf,
  sessionHasParticipants,
  validateActionAck,
  validateCoachDecisions,
} from '../publish-contract.js';
import { normalizeFreeText, REASON_MAX_BYTES, REASON_MAX_CHARS } from '../shared/free-text.js';
import { canStartReplacement } from './coach-control.js';
import {
  SIDECAR_NOFOLLOW, DEFAULT_LSOF, RELEASE_REASONS, readSidecarFileWithoutNoFollow,
  consultCoachCloseEvidence, scanCoachRuntimeProcesses, parseLsofCwdRecords, legacyCoachRuntimeCandidates,
  createCoachEvidenceReader, parsePersistedCoachHandle, validSidecarIdentity, sidecarTupleMismatch, rowIdentities,
  notSpawnedHolds, legacyEligible, observeRecordedIdentity, processAlive, coachProcessStartTime,
  recordedTerminatorTimeoutMs, processLeadsSession, signalSessionGroup,
} from './coach-evidence.js';
// Re-exported for existing importers (tests and tools) of these names.
export {
  readSidecarFileWithoutNoFollow, consultCoachCloseEvidence, scanCoachRuntimeProcesses,
  parseLsofCwdRecords, legacyCoachRuntimeCandidates,
};
export const LOOP_RELEASE_REASONS = RELEASE_REASONS;
import { createTrainingControl, enterExplanationCutoff } from './training-control.js';
import { decide as decidePolicy, readDerivedPolicyConfigs, stampPlayerPolicies } from './policy-player.js';
import {
  assertSelfOpponentsConsistent,
  assignSelfOpponents,
  buildSelfOpponentSection,
  buildSelfOpponentsRaw,
  requireStoreTendency,
  selfOpponentNotices,
  writeSelfOpponentsMarker,
} from './self-opponents.js';
import { sanitizePlayersForReview } from '../training/policies/catalog.js';
import { modelsFromPlayers } from '../training/exploit/policy-model.js';
import { buildProcessInput } from '../training/process-review.js';
import { coachingClaimAllowed, sanitizeCoachingText } from '../shared/reference.js';
import { coachNotesDigest, decisionFactsLines, detectorLinesKo, processDetectors, vpipBand } from './review-facts.js';
import { applyProspectiveNoteContract, buildProspectiveCoachPrompt, selectCoachTarget, targetIntentNote } from './coach-prompt.js';
import { playReportReader } from './play-report-store.js';
import { focusLinesKo, gameCheckLinesKo } from '../training/play-report.js';
import { gameChecksOf } from './host-insights.js';
import { preserveReviewFailure, sanitizeReviewDiagnostic } from './review-diagnostics.js';
import { killGroup as killSolverGroup, readPersistedSolver } from './solver-runtime.js';
import {
  defaultEvaluate,
  defaultSolve,
  explanationCall,
  flushAnnotationPublish as flushAnnotationEnvelope,
  flushMachinePublish,
  isTrainingEnabled,
  reconcileSession,
  retireRejectedAnnotationAttempt,
  retryUnresolvedTrainingAttempt as retryTrainingAttempt,
  runHandPipeline,
  runSolveTask,
  sealExploitAnnotations,
  toRunnerHandle,
  trainingAggregate,
  EXPLAIN_HELD,
  EXPLAIN_NONE,
} from './training-pipeline.js';
import { readRecordedAttempt } from './rejection-audit.js';
import {
  completeSessionStoreMigration,
  installPracticeFocus,
  readInstalledPracticeFocus,
  sweepStore,
  writePracticeFocus,
} from './profile-cli.js';
import { createProfileStore } from './training-stores.js';
import { ensureStudyService } from './study-service.js';
import { assertNotSessionCatalogTarget, relayMayBeAlive } from '../engine/game-archive.js';
import { blindsForLevel } from '../engine/hand.js';
import { dryRunNewGame, participantsDocumentOf, resolveNewGame } from '../engine/init-options.js';
import {
  commitSession,
  ensureSessionStore,
  prepareSession,
  resolveCurrentSession,
} from '../engine/session-catalog.js';
import { projectNotices } from './notice-projection.js';
import { shellQuote } from './shell-quote.js';
import { SERVER_IDENTITY_CHANGE_TOKENS, absorbedDiagnostic, failureDiagnostic, projectDiagnosticCode } from './diagnostic-codes.js';
import { readRegularFile, recordDiagnosticEvent } from '../shared/platform-files.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENGINE_CLI = path.join(ROOT, 'engine/cli.js');
const PUBLISH_CLI = path.join(ROOT, 'tools/publish.js');
const COACH_CLI = path.join(ROOT, 'tools/coach-control.js');
const SERVER_CLI = path.join(ROOT, 'server/server.js');
const LOOP_LOCK = 'loop.lock.d';
const COACH_GENERATION_MS = 120_000;
// A first attempt plus one replacement, with room for the coach CLI steps.
const COACH_BACKLOG_WAIT_MS = 2 * COACH_GENERATION_MS + 10_000;
// D10: bounded wait for the last hand's coach before the result-wait cutoff.
const LAST_HAND_COACH_WAIT_MS = 45_000;
const REVIEW_GENERATION_MS = 300_000;
const REVIEW_HEADING_PATTERNS = Object.freeze([
  /^#{1,6}[ \t]+내 성향 통계(?:[ \t]|$)/m,
  /^#{1,6}[ \t]+결정적 핸드(?:[ \t]|$)/m,
  /^#{1,6}[ \t]+각 AI의 실제 아키타입 공개[ \t]*\+[ \t]*읽기 평가(?:[ \t]|$)/m,
  /^#{1,6}[ \t]+다음 게임에서 연습할 것(?:[ \t]|$)/m,
]);
const FINAL_PHASES = new Set(['finalizing', 'review_generated', 'review_published']);
// §5 종료 시퀀스: finalDeadlineMono = now + 20s, resultWaitCutoffMono = finalDeadline - 10s.
// Win32 ACL proofs spent ~72s in a 20-hand session under that POSIX ceiling.
export function platformBudgetScale(platform = process.platform) {
  return platform === 'win32' ? 10 : 1;
}

export function defaultReclaimBudgets(platform = process.platform) {
  const scale = platformBudgetScale(platform);
  return {
    finalizeBudgetMs: 20_000 * scale,
    orphanTerminateGraceMs: 5_000 * scale,
    orphanTerminateKillWaitMs: 2_000 * scale,
    resumeReclaimResidualMs: 5_000 * scale,
  };
}
const FINALIZE_CUTOFF_LEAD_MS = 10_000;
// A finalization halt is a retryable operator condition: the next --resume re-enters the
// same checkpoint. repair_failed/NO_PLAYER_RUNTIME keep their own play-time boundaries.
const RESUMABLE_FINAL_HALTS = new Set([
  'COACH_RECONCILE_PENDING',
  'FINALIZATION_ABORTED',
  'REVIEW_FAILED',
  'REVIEW_GATE_CLOSED',
]);
const PLAY_CLOCK_CHECKPOINT_MS = 10_000;
const DEFAULT_WAIT_NETWORK_MARGIN_MS = 11_000;
// 127.0.0.1 왕복 한 번의 상한. health는 실패해도 startup 루프가 다시 돌지만
// `assertAuthenticatedServer`의 두 프로브는 재시도가 없어서, 느린 기기에서 스냅샷
// 한 번이 이 값을 넘기면 정상 서버인데도 부트스트랩이 통째로 실패한다. 이 머신에서는
// 왕복이 1ms대지만(2026-09-11 실측) 그건 상한을 좁게 둘 근거가 아니다 — 기다림의
// 천장이지 소비하는 지연이 아니다.
const LOCAL_HTTP_PROBE_MS = 5_000;

// #382: each local relay call — the request and, after the headers, the read of its body — ends at its
// deadline, or at its cancel, even when the response does not answer the abort. PR 377 (#374) saw a body
// read that an abort did not end wait about 300 s (undici's body timeout); the cause is not known.
// Each site keeps the reason it ended with before: a bare `controller.abort()` is an AbortError, an
// `AbortSignal.timeout` a TimeoutError.
const relayCallAborted = () => new DOMException('This operation was aborted', 'AbortError');
const relayCallTimedOut = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');

// The deadline (or the cancel) aborts the request with its reason, and the call ends when the fallback
// queued right after that abort runs: a stage (the request, or the body read) that settles before then
// keeps its own outcome, as it did when the signal went straight to fetch; a later answer is dropped and
// the call ends with that same reason. `release` ends the call: it clears the timer and the listener, and
// aborts a request whose body was never read rather than leave it to the deadline.
function boundedRelayCall(budgetMs, { reason, cancel = null }) {
  const request = new AbortController();
  let endCall;
  const ended = new Promise((_, reject) => { endCall = reject; });
  ended.catch(() => {});
  let fallback = null;
  const end = (why) => {
    if (request.signal.aborted) return;
    request.abort(why);
    fallback = setImmediate(function endRelayCall() { endCall(why); });
  };
  const cancelRelayCall = () => { if (cancel.aborted) end(cancel.reason); };
  if (cancel) {
    cancel.addEventListener('abort', cancelRelayCall);
    if (cancel.aborted) cancelRelayCall();
  }
  // Armed last: nothing after it can throw and leave it running.
  const timer = setTimeout(function expireRelayCall() { end(reason()); }, budgetMs);
  return {
    signal: request.signal,
    settle: (stage) => Promise.race([stage, ended]),
    release() {
      clearTimeout(timer);
      clearImmediate(fallback);
      cancel?.removeEventListener('abort', cancelRelayCall);
      if (!request.signal.aborted) request.abort(relayCallAborted());
    },
  };
}
const FATAL_RUNTIME_CODES = new Set([
  'CHILD_CLOSE_UNCONFIRMED',
  'CHILD_SIGNAL_FAILED',
  'CHILD_STOP_UNCONFIRMED',
  'CLOSE_UNSETTLED',
  'IDENTITY_UNAVAILABLE',
  'IDENTITY_UNVERIFIABLE',
  'IDENTITY_MISMATCH',
  'RUNTIME_CLOSED',
  'RUNTIME_DISPOSING',
  'SIGNAL_FAILED',
]);
const RESTORED_SESSION_REJECTION_CODES = new Set([
  'CLI_FAILED',
  'INVALID_SESSION',
  'INVALID_SESSION_ID',
  'NO_SESSION',
  'SESSION_EXPIRED',
  'SESSION_NOT_FOUND',
]);

// 로그용 모델 id: 어댑터가 argv에 실은(claude는 서빙이 확인된) id. models가 없는 스텁은 폴백 고정값.
function adapterModel(adapter, tier = 'player') {
  return adapter?.models?.[tier] ?? RUNTIME_TABLE[adapter?.kind]?.[tier] ?? null;
}

function adapterModelLog(adapter, tier) {
  if (!adapter) return null;
  const models = adapter.models ?? {};
  return {
    runtime: adapter.kind, model: adapterModel(adapter, tier), source: models.source?.[tier] ?? null,
    replaced: models.replaced?.[tier] ?? null, catalog: models.catalog ?? null,
  };
}

function isFatalRuntimeFailure(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  return FATAL_RUNTIME_CODES.has(code)
    || code.includes('IDENTITY_')
    || code.includes('SIGNAL_')
    || code.endsWith('_CLOSE_UNCONFIRMED')
    || code.endsWith('_STOP_UNCONFIRMED');
}

function isFatalRepairFailure(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  return code === 'CLOSE_UNSETTLED'
    || code.includes('IDENTITY_')
    || code.includes('SIGNAL_')
    || code.endsWith('_CLOSE_UNCONFIRMED')
    || code.endsWith('_STOP_UNCONFIRMED');
}

// #325: a decision call that the provider failed for capacity. Only the adapter timing (#312) says so —
// the CLI started a turn on this session and reported `turn.failed` with a message of the closed
// `capacity` class — so the session works and nothing was applied to the engine for this call.
function isCapacityRejection(error) {
  const timing = error?.timing;
  return error?.code === 'CLI_FAILED' && timing?.turnEnd === 'failed' && timing?.turnError === 'capacity';
}

function codedError(code, message, extra = {}) {
  const error = new Error(message ?? code);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

// #319 F5: one of the closed sites in SERVER_IDENTITY_SITES. A check that could not read the start
// time of `pid` also records whether that pid still answered a signal-0 probe right after.
function serverIdentityUnavailable(site, message, pid = null) {
  const extra = { site, ...(pid === null ? {} : { pidAfter: processAlive(pid) ? 'alive' : 'gone' }) };
  recordDiagnosticEvent('server-identity-unavailable', extra);
  return codedError('SERVER_IDENTITY_UNAVAILABLE', message, extra);
}

// #395: the kind of a start time ('none' for no value, 'invalid' for one that is not an owned identity).
function startKindOf(value) {
  if (value === undefined || value === null) return 'none';
  return validOwnedIdentity(value) ? value.slice(0, value.indexOf(':')) : 'invalid';
}

// #395: the closed tokens of what one SERVER_IDENTITY_CHANGED check compared (see SERVER_IDENTITY_CHANGED_SITES),
// built only from the values that check itself used: `changed`, the first comparison that failed; `start`,
// the start time it compared against (`recorded`) and the one it read (`observed`: no such key when it read
// none, null when its reader returned null); `goneBy`, why the relay had been found gone. Never a pid, a start
// time or a token.
export function serverIdentityChangeFields({ changed, start, goneBy } = {}) {
  const fields = {};
  if (SERVER_IDENTITY_CHANGE_TOKENS.changed.includes(changed)) fields.changed = changed;
  if (SERVER_IDENTITY_CHANGE_TOKENS.goneBy.includes(goneBy)) fields.goneBy = goneBy;
  if (!start) return fields;
  const { recorded, observed } = start;
  fields.recordedStart = startKindOf(recorded);
  if (!Object.hasOwn(start, 'observed')) fields.observedStart = 'not-read';
  else if (observed === null) fields.observedStart = 'unreadable';
  else if (!validOwnedIdentity(observed)) fields.observedStart = 'invalid';
  else if (startKindOf(observed) !== fields.recordedStart) fields.observedStart = 'other-kind';
  else fields.observedStart = observed === recorded ? 'same' : 'other';
  if (fields.observedStart === 'other' && fields.recordedStart === 'win32-v1') {
    // FILETIME ticks (100 ns): 1 ms is 10^4 of them, 1 s 10^7. Exact wire only, or no gap.
    const a = win32OwnedFileTime(recorded);
    const b = win32OwnedFileTime(observed);
    if (a !== null && b !== null) {
      const gap = a > b ? a - b : b - a;
      fields.startGap = gap < 10_000n ? 'under-1ms' : gap < 10_000_000n ? 'under-1s' : 'at-least-1s';
    }
  }
  return fields;
}

// #395: the first of a lock's pid, port and session token (`token`, by default the expected lock's) that differs
// from `expected`, in the order the checks compare them — 'absent' for no lock — or null.
export function serverLockChangeOf(expected, current, token = expected.sessionToken) {
  if (!current) return 'absent';
  if (current.serverPid !== expected.serverPid) return 'pid';
  if (current.port !== expected.port) return 'port';
  if (current.sessionToken !== token) return 'token';
  return null;
}

// #395: every SERVER_IDENTITY_CHANGED names its check (a closed site) and what that check compared. Where the
// start time it read was unreadable, it also says whether `pid` still answered a signal-0 probe just after —
// at best: a probe that throws leaves that field out. The same checked fields go on the error and into the
// diagnostic event; a projection that fails leaves the site alone, and the error is thrown either way.
function serverIdentityChanged(site, message, compared = {}, pid = null) {
  let fields = { site };
  try {
    fields = { ...serverIdentityChangeFields(compared), site };
    if (fields.observedStart === 'unreadable' && pid !== null) {
      try { fields.pidAfter = processAlive(pid) ? 'alive' : 'gone'; } catch { /* best effort */ }
    }
  } catch { fields = { site }; }
  const diagnostic = failureDiagnostic({ ...fields, code: 'SERVER_IDENTITY_CHANGED' }) ?? {};
  recordDiagnosticEvent('server-identity-changed', diagnostic);
  return codedError('SERVER_IDENTITY_CHANGED', message, diagnostic);
}

// #395: a re-check that could not read the start time of a relay already proved gone is absorbed (see `recheckGoneRelay`);
// the transition is one closed event — the site, why the relay was gone, that the start time was unreadable and whether the
// pid still answered just after (at best) — and never a pid, a start time or a token. It cannot change the verdict.
function recordServerIdentityAbsorbed(site, goneBy, pid) {
  const fields = { site, goneBy };
  try { fields.pidAfter = processAlive(pid) ? 'alive' : 'gone'; } catch { /* best effort */ }
  try {
    const diagnostic = absorbedDiagnostic(fields);
    // `pid: undefined` leaves the recorder's own pid out of the row (it spreads these fields last and JSON drops undefined):
    // the row holds the four closed tokens and the time, and no number that names a process.
    if (diagnostic) recordDiagnosticEvent('server-identity-absorbed', { ...diagnostic, pid: undefined });
  } catch { /* a diagnostic never changes a verdict */ }
}

// #274: what the publisher said about a relay refusal, re-validated (a child's stdout is not
// trusted) down to an HTTP status and a code from the closed set. Null for any other error.
// A recovery failure that followed a refusal (relay verification, retirement, evidence) carries
// the FIRST refusal's tuple (preserveInitialRejection), so it is reported here under the later
// failure's own code; a different answer the recheck produced is `recheckRejectionOf`.
function rejectionOf(error) {
  if (!error || typeof error !== 'object') return null;
  const attached = rejectionTupleOf(error);
  if (attached) return attached;
  // The publisher's closed fields are reported even when they are not a usable tuple (0/NONE),
  // exactly as before this boundary preserved earlier refusals.
  if (error.code === 'PUBLISH_REJECTED' || error.code === 'REJECTION_AUDIT_FAILED') {
    return sanitizeRejectionFields(error.envelope?.httpStatus, error.envelope?.serverCode);
  }
  if (error.code === 'PENDING_ANNOTATION_BLOCKED') {
    return sanitizeRejectionFields(error.details?.httpStatus, error.details?.serverCode);
  }
  return null;
}
const recheckRejectionOf = (error) => recheckRejectionTupleOf(error);
// The tuple an error itself reports (publisher envelope or blocked details), ignoring any
// first tuple a recovery boundary attached: what classifies this error — semantic or not,
// retirable or not — is its own answer, never an earlier one.
function ownRejectionOf(error) {
  if (!error || typeof error !== 'object') return null;
  const own = ownRejectionTupleOf(error);
  if (own) return own;
  if (error.code === 'PUBLISH_REJECTED' || error.code === 'REJECTION_AUDIT_FAILED') {
    return sanitizeRejectionFields(error.envelope?.httpStatus, error.envelope?.serverCode);
  }
  if (error.code === 'PENDING_ANNOTATION_BLOCKED') {
    return sanitizeRejectionFields(error.details?.httpStatus, error.details?.serverCode);
  }
  return null;
}
// The closed refusal fields of an error for a log line or metric: the first refusal and, when
// a recheck answered differently, that later tuple beside it.
function rejectionFieldsOf(error, { prefix = '' } = {}) {
  const first = rejectionOf(error);
  const recheck = recheckRejectionOf(error);
  const key = (name) => (prefix ? `${prefix}${name.charAt(0).toUpperCase()}${name.slice(1)}` : name);
  return {
    ...(first ? { [key('rejection')]: first } : {}),
    ...(recheck ? { [key('recheckRejection')]: recheck } : {}),
  };
}

// #192 D5 (design memo §4 D5, G11): top-level error `code` values the three coach/publish/
// engine CLI children can legitimately print on their own stdout — every `fail(...)`/
// `bail(...)` (CoachError/ToolError) call and every literal top-level `code:` field in
// tools/coach-control.js and tools/publish.js, plus engine/cli.js's FAIL_MESSAGES keys, its
// own `fail(...)` call sites, and its uncaught-error fallback ('ERROR'). Deliberately
// excludes the lowercase `reasons[].code` tags nested inside coach-control's
// ROLLBACK_REFUSED response body — those are a separate, non-top-level vocabulary. A
// BAD_CHILD_OUTPUT diagnostic never reports a `code` outside this set; anything else
// (including a well-formed but unrecognized string) becomes 'UNLISTED' so a crafted or
// buggy child can never smuggle private text through this field.
const KNOWN_CHILD_ERROR_CODES = new Set([
  // tools/coach-control.js
  'STALE_GAME_EPOCH', 'STALE_GENERATION', 'INVALID_COACH_OUTPUT', 'USAGE', 'NO_RETIRED',
  'STALE_OWNER', 'COMPLETED_MISMATCH', 'BAD_FORBIDDEN_FILE', 'SPAWN_PROTOCOL_REQUIRED',
  'NO_LOCK', 'UNSUPPORTED_COACH_AUTHORITY', 'UNSAFE_PATH', 'MISSING_PATH', 'SYMLINK_PATH',
  'NOT_FILE', 'MULTI_LINK_PATH', 'GENERATION_REQUIRED', 'NO_AUTHORITY', 'NO_ENVELOPE',
  'ADAPTER_DISABLED', 'ATTEMPT_TIMEOUT', 'FINALIZATION_ABORTED', 'HAND_ALREADY_PUBLISHED',
  'HAND_DEFERRED', 'HAND_SNAPSHOT_OCCUPIED', 'NO_RESULT', 'PUBLISH_FAILED',
  'QUEUE_ALREADY_SEALED', 'ROLLBACK_REFUSED', 'SUPERSEDED', 'INTERNAL',
  // #292 withhold-queued refusals.
  'WITHHOLD_TARGET_CHANGED', 'WITHHOLD_NOT_ALLOWED', 'WITHHOLD_SNAPSHOT_UNREADABLE',
  // #214 writer refusals of a release declaration.
  'RELEASE_TARGET_ALIVE', 'RELEASE_EVIDENCE_REFUTED', 'RELEASE_EVIDENCE_UNVERIFIABLE', 'ROW_CHANGED', 'ALREADY_RELEASED',
  // tools/publish.js
  'BAD_ENVELOPE', 'BAD_AUTHORITY', 'BAD_TRAINING_AUTHORITY', 'STALE_TRAINING_AUTHORITY',
  'UNSUPPORTED_TRAINING_AUTHORITY', 'STALE_ANNOTATION_AUTHORITY', 'PUBLISH_REJECTED',
  'DEADLINE_EXPIRED', 'NO_ATTEMPT', 'ATTEMPT_PENDING', 'BAD_ATTEMPT',
  'PLAYTIME_PUBLISH_STOPPED', 'PUBLISH_ID_OVERFLOW', 'BAD_HAND_REPLAY', 'BAD_ACTION_ACK',
  'PAYLOAD_TOO_LARGE', 'PUBLISH_ID_REUSED', 'LOCK_TIMEOUT',
  // #274 retirement refusals: binding, exact-attempt and audit gates of --retire-rejected.
  'RETIRE_BINDING_REQUIRED', 'RELAY_BINDING_UNVERIFIED', 'RELAY_BINDING_CHANGED',
  'ATTEMPT_CHANGED', 'ATTEMPT_NOT_RETIRABLE', 'ATTEMPT_SYNC_FAILED', 'REJECTION_AUDIT_FAILED',
  'REJECTION_EVIDENCE_PENDING', 'REJECTION_EVIDENCE_UNAVAILABLE',
  // #192 I6: assertCoachQueue and staleAttemptReason's own bail(stale, …) both surface
  // these — staleAttemptReason additionally returns BAD_ATTEMPT_VERSION/STALE_GAME_ATTEMPT,
  // and readJson(ui-snapshot.json, 'BAD_SNAPSHOT', …) surfaces BAD_SNAPSHOT.
  'STALE_COACH_AUTHORITY', 'BAD_ATTEMPT_VERSION', 'STALE_GAME_ATTEMPT', 'BAD_SNAPSHOT',
  // engine/cli.js
  'ILLEGAL_ACTION', 'GAME_OVER', 'LOCKED', 'VERSION_MISMATCH', 'NO_GAME', 'ACTIVE_GAME',
  'ARCHIVE_FAILED', 'SERVER_ALIVE', 'HAND_NOT_FOUND', 'SNAPSHOT_INVALID', 'BAD_CONFIG',
  'LOOP_ALIVE', 'OPERATION_CONFLICT', 'ERROR',
  // #192 I6: throwCoded('HINT_SNAPSHOT_INVALID') in cmdDecisionPeek's hint-snapshot read
  // reaches the catch-all dispatcher and is surfaced as a top-level `code`.
  'HINT_SNAPSHOT_INVALID',
]);

// #265 C: what a failed child said about itself, re-validated here (child output is not
// trusted): the coach-control subcommand this loop ran and the closed-set cause/syscall of an
// INTERNAL failure. Never raw text.
const CHILD_FAILURE_CAUSES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOENT', 'ENOTDIR', 'ENOTEMPTY', 'EEXIST',
  'ENOSPC', 'EIO', 'EMFILE', 'ENFILE', 'EXDEV', 'EINVAL', 'LOCKED', 'JSON_PARSE', 'OTHER']);
const CHILD_FAILURE_SYSCALLS = new Set(['open', 'read', 'write', 'rename', 'unlink', 'rmdir', 'mkdir', 'stat',
  'lstat', 'fstat', 'fsync', 'close', 'copyfile']);
export function childFailureDiagnostic(error) {
  const out = {};
  if (typeof error?.childCommand === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(error.childCommand)) out.childCommand = error.childCommand;
  if (CHILD_FAILURE_CAUSES.has(error?.envelope?.cause)) out.childCause = error.envelope.cause;
  if (CHILD_FAILURE_SYSCALLS.has(error?.envelope?.syscall)) out.childSyscall = error.envelope.syscall;
  return out;
}

function classifyChildOutputCode(rawCode) {
  return typeof rawCode === 'string' && KNOWN_CHILD_ERROR_CODES.has(rawCode) ? rawCode : 'UNLISTED';
}

// Pure by design so it can be unit-tested without spawning any child process: given the raw
// bytes a child printed (and how it exited), build the redacted diagnostic `details` object
// for a BAD_CHILD_OUTPUT error. `code` is included only when stdout parsed as JSON at all
// (regardless of shape) — a non-string, an object, an over-long string, or any string
// outside `KNOWN_CHILD_ERROR_CODES` all collapse to 'UNLISTED'. Raw stdout/stderr text is
// never included, only their byte lengths.
export function buildBadChildOutputDetails({ script, exitCode, signal, stdout, stderr }) {
  const stdoutText = String(stdout ?? '');
  const stderrText = String(stderr ?? '');
  let parsed;
  let parsedOk = true;
  try { parsed = JSON.parse(stdoutText.trim()); } catch { parsedOk = false; }
  const rawCode = parsedOk && parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed.code
    : undefined;
  return {
    script: path.basename(script),
    exitCode,
    signal,
    stdoutBytes: Buffer.byteLength(stdoutText, 'utf8'),
    stderrBytes: Buffer.byteLength(stderrText, 'utf8'),
    ...(parsedOk ? { code: classifyChildOutputCode(rawCode) } : {}),
  };
}


// #215: what the halt observed about <root>/lock.json, kept apart from what the recovery
// commands require (only a lock.json carrying this game's sessionToken). `authenticated`
// means this loop instance itself verified the binding of exactly this lock (pid, port,
// token) and the pid still has the verified start time — a fact at `observedAt`, not later.
// #257: the options for a recorded (handle) termination. Without a finalization deadline the
// terminator's own default timeout applies ({}); with one, it starts only with at least a
// whole second left and never gets more than what is left (#255 `recordedTerminatorTimeoutMs`),
// and null means "do not start it".
export function recordedTerminatorOptions(deadlineNs, monotonicNs) {
  if (deadlineNs === null || deadlineNs === undefined) return {};
  const timeoutMs = recordedTerminatorTimeoutMs(deadlineNs - monotonicNs());
  return timeoutMs === null ? null : { timeoutMs };
}

export function deriveServerLockObservation({ readLock, expectedToken, bindingVerified, processAlive, startTimeOf, now = () => new Date() }) {
  const observedAt = now().toISOString();
  let lock;
  try { lock = readLock(); } catch { return { state: 'invalid', observedAt }; }
  if (!lock) return { state: 'absent', observedAt };
  if (typeof expectedToken !== 'string' || lock.sessionToken !== expectedToken) return { state: 'foreign', observedAt };
  const verified = Boolean(bindingVerified)
    && lock.serverPid === bindingVerified.pid
    && lock.port === bindingVerified.port
    && lock.sessionToken === bindingVerified.sessionToken
    && processAlive(lock.serverPid)
    && startTimeOf(lock.serverPid) === bindingVerified.startTime;
  return { state: verified ? 'authenticated' : 'unverified', serverPid: lock.serverPid, observedAt };
}

// Whether an authenticated relay found at adoption can keep serving this loop. A relay
// lacking a capability this loop relies on is replaced through the normal
// `server-capability-replaced` path instead of being reused.
export function relayHealthCompatible(health, { responseOk, managed, study, snapshotStudyUrl, hints }) {
  return responseOk === true && health?.ok === true && health.protocolVersion === 2
    && health.capabilities?.actionReceipts === true
    // #235: a managed relay from before the pause cancellation ledger would keep
    // refusing paused actions without proof; replace it like any stale relay.
    && (!managed || health.capabilities?.actionCancellations === 1)
    && (!study || (health.capabilities?.studyLink === true && snapshotStudyUrl === study.studyUrl))
    && (hints !== 'on' || health.capabilities?.preActionHints === 1);
}

export function persistedRecoveryClass(reason) {
  // #214: the cleanup writer observing the recorded coach alive is as live as the loop
  // observing it — no recovery command, only "wait for pid N". #255: so is IDENTITY_AMBIGUOUS
  // (the writer refuses to release it exactly like a live coach).
  return ['LEGACY_RUNTIME_PROCESS_PRESENT', 'STILL_ALIVE', 'DEADLINE_EXCEEDED', 'RELEASE_TARGET_ALIVE', 'IDENTITY_AMBIGUOUS'].includes(reason)
    ? 'live' : 'unverified';
}

// #192 D5/O5: distinguishes, for an operator halted on unresolved coach rows, whether any
// row still carries a spawn-intent sidecar (a spawn may genuinely have happened — verify no
// leftover coach CLI child) from a genuinely evidence-free legacy row, from a row whose path
// could not be attributed to the current root at all (archived/moved game, legacy
// `--game-dir`), from a synthetic authority-level failure that never classified any coach
// row's evidence in the first place (STALE_GAME_EPOCH, COACH_EPOCH_UNVERIFIABLE,
// NO_COACH_OWNER, RESUME_RECLAIM_DEADLINE_EXCEEDED, ADAPTER_DISABLE_CHILD_FAILED,
// AUTHORITY_MISSING — none of these ever carry an `evidence` field). Each needs a different
// manual check before resuming, and the wrong one wastes an operator's time chasing a
// nonexistent legacy row. Returns null when no category applies, leaving the base message
// unchanged.
export function unresolvedEvidenceGuidance(unresolved) {
  const live = unresolved.filter((row) => persistedRecoveryClass(row?.reason) === 'live');
  if (live.length > 0) {
    const pids = [...new Set(live.flatMap((row) => [
      ...(row.evidence?.identity?.pid != null ? [row.evidence.identity.pid] : []),
      ...(row.evidence?.legacyScanPids ?? []),
    ]))];
    // #255: an ambiguous pid has the recorded start second but may be another process; the
    // loop never signals it, so a person decides what it is.
    const ambiguous = live.some((row) => row?.reason === 'IDENTITY_AMBIGUOUS')
      ? ' IDENTITY_AMBIGUOUS: 그 pid는 기록된 코치와 시작 시각(초)이 같지만 같은 프로세스임을 증명하지 못해 자동으로 신호하지 않습니다. 이 게임의 코치 CLI면 직접 종료하고, 아니면 그 프로세스가 끝나기를 기다리세요.'
      : '';
    return `코치 프로세스${pids.length ? `(pid: ${pids.join(', ')})` : ''}의 종료를 확인한 뒤 resume하세요. 쓰기 권한이 있는 행(cleanupAuthorized)은 다음 resume이 자동으로 released 처리하고, 권한 없는 행은 종료 확인 뒤 --row-owner … --operator-confirmed 1로 닫습니다.${ambiguous}`;
  }
  const withEvidence = unresolved.filter((row) => row?.evidence);
  if (withEvidence.some((row) => row.evidence.sidecar === 'intent')) {
    return 'spawn이 실제로 시작됐을 수 있습니다. 이 게임의 coach CLI 자식이 남아있지 않은지 직접 확인한 뒤 halt.recovery.commands를 검토하고 --operator-confirmed 1을 붙여 실행하세요.';
  }
  // A row whose path could not be attributed to the current root is checked first: even a
  // row that also happens to have no handle/spawnEvidence/sidecar is not "legacy with no
  // evidence" here — it is "this root cannot even verify the row's own path", a different
  // and more fundamental problem than an old pre-stamp row.
  if (withEvidence.length > 0 && withEvidence.every((row) => row.evidence.attributable === false)) {
    return '게임 디렉터리가 이동했거나 경로를 확인할 수 없는 행입니다. halt.recovery.commands 실행 전에 게임 디렉터리 위치를 먼저 확인하세요.';
  }
  if (withEvidence.length > 0 && withEvidence.every((row) => row.reason === 'LEGACY_SCAN_UNAVAILABLE')) {
    return 'legacy 행의 coach 런타임 프로세스 여부를 확인할 수 없습니다. halt.recovery.commands를 검토하고 직접 확인한 뒤 --operator-confirmed 1을 붙여 실행하세요.';
  }
  // Genuinely evidence-free legacy: no handle was ever recorded, no new-protocol stamp, and
  // the sidecar has never been seen at all (not merely unreadable/invalid/moved).
  if (withEvidence.length > 0 && withEvidence.every((row) => (
    row.evidence.hasHandle === false
    && row.evidence.spawnEvidence === false
    && row.evidence.sidecar === 'absent'
  ))) {
    return '증거가 없는 legacy 행입니다. 수동으로 이 게임의 coach CLI 자식 부재를 확인한 뒤 halt.recovery.commands를 검토하세요.';
  }
  // No `evidence` field at all means every unresolved row here is a synthetic
  // authority/epoch/owner/deadline/adapter-disable failure, not a coach-row evidence
  // classification — neither wording applies, and claiming "legacy" would mislead.
  return null;
}

function readJsonOptional(filePath, label) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw codedError(`BAD_${label}`, `${label}을 읽을 수 없습니다.`, { cause: error });
  }
}

function readStrictServerLock(gameDir) {
  const lockPath = path.join(gameDir, 'lock.json');
  let fd;
  try {
    fd = fs.openSync(lockPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw codedError('BAD_SERVER_LOCK', '이전 session server lock을 안전하게 열 수 없습니다.', { cause: error });
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw codedError('BAD_SERVER_LOCK', '이전 session server lock inode가 올바르지 않습니다.');
    const lock = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (
      !lock || typeof lock !== 'object' || Array.isArray(lock)
      || !Number.isInteger(lock.serverPid) || lock.serverPid <= 0
      || !Number.isInteger(lock.port) || lock.port <= 0
      || typeof lock.sessionToken !== 'string' || lock.sessionToken === ''
    ) throw codedError('BAD_SERVER_LOCK', '이전 session server lock schema가 올바르지 않습니다.');
    return lock;
  } catch (error) {
    if (error.code === 'BAD_SERVER_LOCK') throw error;
    throw codedError('BAD_SERVER_LOCK', '이전 session server lock을 읽을 수 없습니다.', { cause: error });
  } finally {
    fs.closeSync(fd);
  }
}

function integerValue(value, flag, minimum = 1) {
  const label = minimum === 0 ? '0 이상의 정수' : '양의 정수';
  if (!/^\d+$/.test(String(value))) throw codedError('USAGE', `${flag}는 ${label}여야 합니다.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) throw codedError('USAGE', `${flag}는 ${label}여야 합니다.`);
  return parsed;
}

export const REVIEW_REPLAY_BUDGET_BYTES = 200_000;

export function trimReviewReplays(records, budget = REVIEW_REPLAY_BUDGET_BYTES) {
  const clone = structuredClone(records ?? []);
  const sizeOf = (rows) => Buffer.byteLength(JSON.stringify(rows));
  if (sizeOf(clone) <= budget) return { records: clone, stage: null };
  for (const row of clone) {
    for (const action of row.actions ?? []) delete action.reason;
  }
  if (sizeOf(clone) <= budget) return { records: clone, stage: 'reason' };
  for (const row of clone) delete row.actions;
  return { records: clone, stage: 'actions' };
}

// The text of an init option as init reads it (engine/init-options.js): an integer, a blind
// pair or a payout list loses its leading zeros. A padded number init would read the same
// could otherwise make an argument too long to start init with, found only after a forced
// start has stopped the running game. Any other text is left as it is, for init to refuse.
export function initArgText(value) {
  const text = String(value);
  return /^-?\d+$|^\d+\/\d+$|^\d+(,\d+)*$/.test(text) ? text.replace(/\d+/g, (digits) => digits.replace(/^0+(?=\d)/, '')) : text;
}

// A list or object given for a text option reads as the text it prints as (the text init is
// told). It is fixed to that text once, so the value checked is the value passed on.
const initText = (value) => (value !== null && typeof value === 'object' ? String(value) : value);

export function engineInitFlags(args = {}) {
  const extra = [];
  if (args.stack !== undefined) extra.push('--stack', initArgText(args.stack));
  if (args.levelEvery !== undefined) extra.push('--level-every', initArgText(args.levelEvery));
  if (args.levelMinutes !== undefined) extra.push('--level-minutes', initArgText(args.levelMinutes));
  if (args.blinds !== undefined) extra.push('--blinds', initArgText(args.blinds));
  if (args.mode !== undefined) extra.push('--mode', String(args.mode));
  if (args.stackBb !== undefined) extra.push('--stack-bb', initArgText(args.stackBb));
  if (args.hands !== undefined) extra.push('--hands', initArgText(args.hands));
  if (args.opponentRuntime !== undefined) extra.push('--opponent-runtime', validateOpponentRuntime(args.opponentRuntime));
  if (args.jevConfigFile) extra.push('--jev-config-file', args.jevConfigFile);
  if (args.showdownPolicy !== undefined) extra.push('--showdown-policy', String(args.showdownPolicy));
  if (args.hints !== undefined) extra.push('--hints',String(args.hints));
  if (args.dealBias !== undefined) extra.push('--deal-bias',String(args.dealBias));
  if (args.replayReveal !== undefined) extra.push('--replay-reveal', String(args.replayReveal));
  // Issue 430: the room's choice of what spectators are shown (only 'public' reaches here).
  if (args.spectatorCards !== undefined) extra.push('--spectator-cards', String(args.spectatorCards));
  // Issue 406. 'off' (or nothing) leaves the engine default: no ante, winner-take-all.
  if (args.ante === 'bb') extra.push('--ante', 'bb');
  if (args.anteBbPercent !== undefined) extra.push('--ante-bb-percent', initArgText(args.anteBbPercent));
  if (args.payouts !== undefined) extra.push('--payouts', initArgText(Array.isArray(args.payouts) ? args.payouts.join(',') : args.payouts));
  return extra;
}

export const applyModeDefaults = cliModeDefaults;

// Issues 406, 428: checks a new game's options - every setting engine init reads, over
// every seat among them - before anything is locked, stopped or archived. The values are
// serialized as the launcher writes them for `engine/cli.js init` and read with init's own
// reading (engine/init-options.js `resolveNewGame`, the function the CLI calls), then the
// game init would build is tried in memory (`dryRunNewGame`), so what passes here is what
// init accepts and a refusal names the same setting.
const INIT_FLAG_FIELDS = {
  '--ai': 'aiCount', '--mode': 'mode', '--stack': 'stack', '--stack-bb': 'stack', '--hands': 'hands', '--blinds': 'blinds',
  '--level-every': 'levelEvery', '--level-minutes': 'levelMinutes', '--ante': 'ante', '--ante-bb-percent': 'anteBbPercent', '--payouts': 'payouts',
  '--hints': 'hints', '--deal-bias': 'dealBias', '--showdown-policy': 'showdownPolicy', '--replay-reveal': 'replayReveal',
  '--spectator-cards': 'spectatorCards', '--opponent-runtime': 'opponentRuntime', '--participants-file': 'participants',
};
// Issue 406: a launcher copies a payout list by index before anything reads it (never through
// its iterator, which could give other shares than its elements), as the setup does; a list
// that cannot be read so is refused as the check below refuses it. Any other value is given back.
function copyPayoutList(payouts) {
  try { return snapshotShares(payouts); } catch {
    throw Object.assign(codedError('USAGE', '상금 구조는 프리셋 id 또는 정수 몫 목록입니다.'), { field: 'payouts' });
  }
}

// Input: plain JSON values (defined at rulesOfRecord, shared/hand-replay.js).
export function assertNewGameRules({
  mode, ai, stack, stackBb, blinds, hands, levelEvery, levelMinutes, ante, anteBbPercent, payouts, participants, hostName,
  opponentRuntime, showdownPolicy, replayReveal, hints, dealBias, spectatorCards, jevConfig, jevConfigFile,
} = {}) {
  // `field` names the setup key, for the app's INVALID_SETUP answer.
  const refuse = (field, message) => { throw Object.assign(codedError('USAGE', message), { field }); };
  // The roster counts seats for the payouts below: it is the one engine init takes. The
  // participants file the launcher writes for it is made and read as init reads it (size
  // and roster included) - in memory, as nothing is written here.
  const roster = Array.isArray(participants) && participants.length >= 1 ? participants : undefined;
  let participantsText;
  if (roster) {
    try {
      participantsText = JSON.stringify(participantsDocumentOf({ hostName, participants: roster }));
    } catch {
      refuse('participants', '참가자 목록이 올바르지 않습니다.');
    }
  }
  // The launcher writes `--ante bb` for 'bb' and nothing for 'off': any other value would
  // silently start a game without the ante asked for.
  if (ante !== undefined && ante !== 'off' && ante !== 'bb') refuse('ante', '--ante는 off 또는 bb입니다.');
  // The serialization below turns each value into text. Only a value whose text means the
  // same thing is read through it: a single value is a string or a number (a list or an
  // object would be flattened into another value), and a payout list holds whole shares
  // (a nested list or a list naming a preset would read as another structure).
  for (const [field, value] of Object.entries({ mode, ai, stack, stackBb, blinds, hands, levelEvery, levelMinutes, anteBbPercent })) {
    if (value !== undefined && typeof value !== 'string' && typeof value !== 'number') refuse(field === 'ai' ? 'aiCount' : field, `${field} 값의 형식이 올바르지 않습니다.`);
  }
  // A JEV config file is read by init only for the JEV runtime (the launcher writes its own
  // for that runtime and replaces this one).
  if (jevConfigFile && opponentRuntime !== 'jev') refuse('jevConfigFile', 'invalid JEV config file');
  if (payouts !== undefined && typeof payouts !== 'string'
    && !(Array.isArray(payouts) && payouts.length > 0 && payouts.every((share) => Number.isSafeInteger(share)))) {
    refuse('payouts', '상금 구조는 프리셋 id 또는 정수 몫 목록입니다.');
  }
  const argv = ['--ai', String(ai), ...engineInitFlags({
    stack, levelEvery, levelMinutes, blinds, mode, stackBb, hands, ante, anteBbPercent, payouts,
    opponentRuntime, showdownPolicy, hints, dealBias, replayReveal, spectatorCards,
  })];
  const flags = {};
  for (let i = 0; i < argv.length; i += 2) {
    // engine/cli.js reads a value that starts with `--` as a missing value.
    if (argv[i + 1].startsWith('--')) refuse(INIT_FLAG_FIELDS[argv[i]] ?? 'stack', `옵션 ${argv[i]}의 값이 필요합니다.`);
    flags[argv[i].slice(2)] = argv[i + 1];
  }
  if (roster) flags['participants-file'] = 'participants.json';
  try {
    const resolved = resolveNewGame(flags, {
      readParticipantsFile: () => ({ text: participantsText, bytes: Buffer.byteLength(participantsText) }),
      // The launcher writes a JEV config only for the JEV runtime, and the one it validates below.
      readJevConfig: () => undefined,
    });
    // The table size createGame takes, whatever the payout structure: init would refuse a
    // larger table only after the launcher has locked and staged.
    if (1 + (roster?.length ?? 0) + resolved.aiCount > 9) refuse('aiCount', '총 좌석은 2에서 9 사이여야 합니다.');
    // The descriptor the launcher writes for the JEV runtime (initializePreparedSession).
    if (resolved.opponentRuntime === 'jev') validateJevConfig(jevConfig ?? JEV_CONFIG);
    // The game init would build, tried in memory: whatever else it refuses is refused here.
    dryRunNewGame(resolved);
  } catch (error) {
    if (error.code === 'BAD_CONFIG') refuse(error.field ?? 'setup', error.message);
    if (error.code !== 'USAGE' || error.field !== undefined) throw error;
    // The default payout rule reads the table size too: a table of more than nine seats is
    // refused in its words (init's own text) when no payout structure was asked for - the
    // setting at fault is then the seat count. A structure that was named is refused as named.
    const seatCount = 1 + (roster?.length ?? 0) + Number(flags.ai);
    if (error.flag === '--payouts' && flags.payouts === undefined && seatCount > 9) refuse('aiCount', error.message);
    refuse(INIT_FLAG_FIELDS[error.flag] ?? 'stack', error.message);
  }
}

// New games use reference v3: 2–9 seats, deep stacks compared exactly at
// 80–150BB (projected at 25–250BB), and push/fold at 15.5BB or less.
export function gtoEvalNotice(config = {}) {
  if (config.mode !== 'cash-training') return null;
  const seats = Number(config.aiCount) + (config.humanCount ?? 1);
  const stackBb = config.startStackBb;
  const badSeats = !Number.isFinite(seats) || seats < 2 || seats > 9;
  const exact = Number.isFinite(stackBb) && ((stackBb >= 80 && stackBb <= 150) || (stackBb >= 2.6 && stackBb <= 15.5));
  if (!badSeats && exact) return null;
  const parts = [];
  if (badSeats) parts.push(Number.isFinite(seats) ? `${seats}인` : '좌석 수 확인 불가');
  if (!exact) parts.push(Number.isFinite(stackBb) ? `시작 스택 ${Number(stackBb.toFixed(2))}BB` : '시작 스택 확인 불가');
  const availability = !badSeats && Number.isFinite(stackBb) && stackBb >= 25 && stackBb <= 250
    ? '투영 참고이며 점수에서 제외됩니다' : '지원 범위 밖이므로 기준표 비교를 제공하지 않습니다';
  return `휴리스틱 프리플롭 기준표는 2~9인 80~150BB 깊이의 오픈·오픈 대응·3벳 대응과 15BB 이하 푸시/폴드를 직접 비교합니다. 현재 ${parts.join(', ')}는 ${availability}.`;
}

export function parseGameLoopArgs(argv) {
  const parsed = {
    gameDir: path.resolve('game'),
    ai: undefined,
    stack: undefined,
    levelEvery: undefined,
    blinds: undefined,
    force: false,
    resume: false,
    mirrorSelf: false,
    exploitSelf: false,
    playerRuntime: undefined,
    practiceFocusFile: undefined,
    mode: undefined,
    stackBb: undefined,
    hands: undefined,
    opponentRuntime: undefined,
    solverAdapterId: undefined,
  };
  const bools = new Map([
    ['--force', 'force'],
    ['--resume', 'resume'],
    ['--fresh-session', 'freshSession'],
    ['--mirror-self', 'mirrorSelf'],
    ['--exploit-self', 'exploitSelf'],
  ]);
  const values = new Map([
    ['--game-dir', 'gameDir'],
    ['--store-dir', 'storeDir'],
    ['--ai', 'ai'],
    ['--stack', 'stack'],
    ['--level-every', 'levelEvery'],
    ['--level-minutes', 'levelMinutes'],
    ['--blinds', 'blinds'],
    ['--player-runtime', 'playerRuntime'],
    ['--practice-focus-file', 'practiceFocusFile'],
    ['--mode', 'mode'],
    ['--pace', 'pace'],
    ['--result-hold-sec', 'resultHoldSec'],
    ['--stack-bb', 'stackBb'],
    ['--hands', 'hands'],
    ['--opponent-runtime', 'opponentRuntime'],
    ['--solver', 'solverAdapterId'],
    ['--port', 'port'],
    ['--showdown-policy', 'showdownPolicy'],
    ['--replay-reveal', 'replayReveal'],
    ['--hints','hints'],
    ['--deal-bias','dealBias'],
    ['--ante', 'ante'],
    ['--ante-bb-percent', 'anteBbPercent'],
    ['--payouts', 'payouts'],
    ['--player-soft-ms', 'playerSoftMs'],
    ['--player-hard-ms', 'playerHardMs'],
    ['--retry-decision', 'retryDecisionId'],
    ['--abort-unrecoverable', 'abortUnrecoverableId'],
  ]);
  let sawGameDir = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const boolName = bools.get(arg);
    if (boolName) {
      parsed[boolName] = true;
      continue;
    }
    const valueName = values.get(arg);
    if (!valueName) throw codedError('USAGE', `알 수 없는 옵션: ${arg}`);
    const value = argv[index + 1];
    if (value == null || value.startsWith('--')) throw codedError('USAGE', `${arg}의 값이 필요합니다.`);
    index += 1;
    if (valueName === 'gameDir') sawGameDir = true;
    if (valueName === 'ai' || valueName === 'stack' || valueName === 'levelEvery' || valueName === 'levelMinutes'
      || valueName === 'stackBb' || valueName === 'hands' || valueName === 'port'
      || valueName === 'playerSoftMs' || valueName === 'playerHardMs' || valueName === 'resultHoldSec'
      || valueName === 'anteBbPercent') {
      parsed[valueName] = integerValue(value, arg, valueName === 'port' || valueName === 'resultHoldSec' ? 0 : 1);
    } else if (valueName === 'gameDir' || valueName === 'storeDir' || valueName === 'practiceFocusFile') {
      parsed[valueName] = path.resolve(value);
    } else if (valueName === 'payouts') {
      // A preset id, or the share list in parts of 10000 (`5000,3000,2000`).
      parsed.payouts = /^\d+(,\d+)*$/.test(value) ? value.split(',').map((share) => integerValue(share, arg)) : value;
    } else {
      parsed[valueName] = value;
    }
  }
  if (parsed.storeDir !== undefined && sawGameDir) {
    throw codedError('USAGE', '--store-dir와 --game-dir는 함께 사용할 수 없습니다.');
  }
  if (parsed.port !== undefined && (parsed.port < 0 || parsed.port > 65535)) {
    throw codedError('USAGE', '--port는 0..65535 정수여야 합니다.');
  }
  if (parsed.opponentRuntime != null && !['llm', 'policy', 'jev'].includes(parsed.opponentRuntime)) {
    throw codedError('USAGE', '--opponent-runtime는 llm, policy 또는 jev입니다.');
  }
  try { paceFor(parsed); } catch { throw codedError('USAGE', '--pace는 instant, fast, normal 또는 slow입니다.'); }
  if (parsed.levelMinutes !== undefined && parsed.levelMinutes > 60) {
    throw codedError('USAGE', '--level-minutes는 1..60 정수입니다.');
  }
  if (parsed.levelEvery !== undefined && parsed.levelMinutes !== undefined) {
    throw codedError('USAGE', '--level-every와 --level-minutes는 함께 쓸 수 없습니다.');
  }
  if (parsed.resultHoldSec !== undefined && parsed.resultHoldSec > RESULT_HOLD_MAX_SEC) {
    throw codedError('USAGE', `--result-hold-sec는 0..${RESULT_HOLD_MAX_SEC} 정수입니다.`);
  }
  if (parsed.solverAdapterId != null && !/^[a-z0-9-]{1,64}$/.test(parsed.solverAdapterId)) {
    throw codedError('USAGE', '--solver는 [a-z0-9-] 64자 이내 adapterId입니다.');
  }
  if (parsed.showdownPolicy != null && parsed.showdownPolicy !== 'open' && parsed.showdownPolicy !== 'standard') {
    throw codedError('USAGE', '--showdown-policy는 open 또는 standard입니다.');
  }
  if (parsed.replayReveal != null && parsed.replayReveal !== 'all' && parsed.replayReveal !== 'showdown') {
    throw codedError('USAGE', '--replay-reveal는 all 또는 showdown입니다.');
  }
  if (parsed.hints !== undefined && !['on','off'].includes(parsed.hints)) throw codedError('USAGE','--hints는 on 또는 off입니다.');
  // Issue 406: tournament rules of a new game. Resume keeps the stored config, and the
  // engine (engine/cli.js init) checks the values against the mode and the seat count.
  // The command line names an ante only as `--ante bb` (no ante is no flag); 'off' is a
  // lobby setup value, and on the command line it would read as a cash game's option.
  if (parsed.ante !== undefined && parsed.ante !== 'bb') throw codedError('USAGE', '--ante는 bb입니다.');
  if (parsed.anteBbPercent !== undefined && parsed.ante !== 'bb') throw codedError('USAGE', '--ante-bb-percent는 --ante bb와 함께 씁니다.');
  if (parsed.anteBbPercent !== undefined && parsed.anteBbPercent > 100) throw codedError('USAGE', '--ante-bb-percent는 10..100 정수입니다.');
  if (parsed.resume && (parsed.ante !== undefined || parsed.anteBbPercent !== undefined || parsed.payouts !== undefined)) {
    throw codedError('USAGE', '--ante·--ante-bb-percent·--payouts는 새 게임에서만 씁니다(재개는 저장된 설정을 씁니다).');
  }
  if (parsed.mode === 'cash-training' && (parsed.ante !== undefined || parsed.payouts !== undefined)) {
    throw codedError('USAGE', 'cash-training은 --ante와 --payouts를 쓰지 않습니다.');
  }
  if (parsed.dealBias !== undefined && !['off','light','strong'].includes(parsed.dealBias)) throw codedError('USAGE','--deal-bias는 off/light/strong입니다.');
  if (parsed.storeDir === undefined && parsed.hints === 'on') throw codedError('USAGE','--hints on은 --store-dir가 필요합니다.');
  if (parsed.retryDecisionId !== undefined && !parsed.resume) throw codedError('USAGE', '--retry-decision은 --resume과 함께 사용하세요.');
  if (parsed.freshSession && !parsed.retryDecisionId) throw codedError('USAGE', '--fresh-session은 --retry-decision과 함께 사용하세요.');
  if (parsed.abortUnrecoverableId !== undefined && (!parsed.resume || parsed.retryDecisionId !== undefined || !validRecoveryOperation(parsed.abortUnrecoverableId))) {
    throw codedError('USAGE','--abort-unrecoverable은 안전한 operationId와 --resume이 필요하며 --retry-decision과 함께 쓸 수 없습니다.');
  }
  const budgetOverrides = { ...(parsed.playerSoftMs !== undefined ? { softMs: parsed.playerSoftMs } : {}),
    ...(parsed.playerHardMs !== undefined ? { hardMs: parsed.playerHardMs } : {}) };
  if (parsed.resume && Object.keys(budgetOverrides).length && !parsed.retryDecisionId) {
    throw codedError('USAGE', '저장된 예산 변경은 --retry-decision과 함께 사용하세요.');
  }
  if (parsed.resume) {
    if (Object.values(budgetOverrides).some(value => !Number.isSafeInteger(value) || value < 1 || value > 3_600_000)) {
      throw codedError('BAD_PLAYER_BUDGET', '예산 범위가 유효하지 않습니다.');
    }
  } else playerBudget(budgetOverrides);
  return parsed;
}

export function validateSelfOpponentArgs(args) {
  if (!args?.mirrorSelf && !args?.exploitSelf) return args;
  if (args.resume) {
    throw codedError('USAGE', '--mirror-self/--exploit-self는 새 게임에서만 사용할 수 있습니다.');
  }
  if (args.opponentRuntime !== 'policy') {
    throw codedError(
      'USAGE',
      '--mirror-self/--exploit-self는 policy 상대 런타임이 필요합니다 — tournament·legacy 설정에서는 --opponent-runtime policy를 명시하세요.',
    );
  }
  if (args.storeDir === undefined) {
    throw codedError('USAGE', '--mirror-self/--exploit-self는 --store-dir가 필요합니다.');
  }
  const needed = (args.mirrorSelf ? 1 : 0) + (args.exploitSelf ? 1 : 0);
  if (!Number.isInteger(args.ai) || args.ai < needed) {
    throw codedError('USAGE', '--ai는 요청한 자기 상대 좌석 수 이상이어야 합니다.');
  }
  return args;
}

export function exitCodeFor(error) {
  if (!error) return 0;
  if (
    error.code === 'USAGE'
    || error.code === 'repair_failed'
    || error.code === 'REPAIR_FAILED'
    || error.code === 'TENDENCY_INSUFFICIENT'
    || error.code === 'TENDENCY_SOURCE_UNREADABLE'
  ) return 2;
  if (error.code === 'REVIEW_FAILED') return 3;
  if (error.code === 'NO_PLAYER_RUNTIME') return 4;
  return 5;
}

/** Waits until `pending()` is empty, re-reading it after every round: work that
 * finishes during the wait can register follow-ups (an evaluation starting its
 * solve), and the pause barrier must not declare `paused` while any of them can
 * still write. Stops early once `stopped()` is true. */
export async function settleUntilIdle(pending, stopped = () => false) {
  for (;;) {
    const current = pending();
    if (current.length === 0 || stopped()) return;
    await Promise.allSettled(current);
  }
}

export const JEV_ROLL_FORWARD_NOTICE = 'JEV 결정 규칙을 v3로 roll-forward했습니다. 기존 기록은 보존됩니다.';
const UPPER_UNAVAILABLE_NOTICE = '상위 모델 런타임이 없습니다 — LLM 코치·리뷰 피드백을 제공할 수 없습니다.';
const jevVersions = ({questionVersion, candidateVersion, projectionVersion, selectionVersion}) =>
  ({questionVersion, candidateVersion, projectionVersion, ...(selectionVersion ? {selectionVersion} : {})});

function isoNow(now) {
  const value = now();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  return String(value);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// #392: waits for `exit` or `ms`, whichever comes first, and clears the timer either way, so a child that has
// exited holds no timer for the rest of the wait.
function exitWithin(exit, ms) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
  return Promise.race([exit, timeout]).finally(() => clearTimeout(timer));
}

function sha256Text(value) {
  return createHash('sha256').update(value).digest('hex');
}

function writeTextAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${randomBytes(12).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporary, value, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, filePath);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* absent or preserved original failure */ }
    throw error;
  }
}


export { validatedDecision, legalFromMessage };

const USER_ACTIONS = new Set(['fold', 'check', 'call', 'raise']);

export function validatedUserAction(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !USER_ACTIONS.has(raw.action)) return null;
  let action;
  if (raw.action === 'raise') {
    if (!Number.isSafeInteger(raw.amount) || raw.amount < 1) return null;
    action = { action: 'raise', amount: raw.amount };
  } else if (raw.amount !== undefined) {
    // 숫자라도 raise 외 action의 amount는 engine argv에 싣을 의미가 없다.
    // 예상 못 한 필드를 버리지 말고 요청 전체를 거부해 경계를 명확히 한다.
    return null;
  } else {
    action = { action: raw.action };
  }
  if (typeof raw.note === 'string') action.note = raw.note;
  return action;
}

// #478: machine rows first. The relay judges an annotation against the machine row it annotates and
// refuses one whose row it does not hold (409 ANNOTATION_ORPHAN). That refusal is deliberately not
// retirable — the row may still arrive — so the attempt it leaves recorded stays, and while it stands
// every other publisher meets it (ATTEMPT_PENDING, --retry, the same 409): the coach drain and the
// review included, and the row itself can no longer be published behind it. These are the items whose
// queued annotation could travel ahead of their own row: the row is still owed here. "Owed" is the
// machine flush's own definition (training-pipeline unpublishedEnvelope): not yet published, still
// queued for that flush, with the summary it sends — so a row that flush can never send holds nothing
// back. Owed here is not yet missing there: whether the relay holds the row is asked of the relay's own
// saved state (annotationHoldCheck).
export function annotationRowsOwed(auth) {
  if (!auth || typeof auth !== 'object') return [];
  const owed = [];
  for (const [evaluationId, fields] of Object.entries(auth.annotationQueue ?? {})) {
    const item = auth.items?.[evaluationId];
    if (!item || item.status === 'published' || !item.summary || !auth.publishQueue?.[evaluationId]) continue;
    if (Object.values(fields ?? {}).some((queued) => !queued?.published)) owed.push(evaluationId);
  }
  return owed;
}

// The machine rows the relay's own saved state lists: the relay writes ui-snapshot.json before it answers a
// publish (a failed write is no success), and judges an annotation's row against the list it keeps from it.
// Nothing saved yet lists none. A file that cannot be read throws.
export function relaySavedTraining(snapshotPath) {
  const snapshot = readJsonOptional(snapshotPath, 'UI_SNAPSHOT');
  return Array.isArray(snapshot?.training) ? snapshot.training : [];
}

// Does the saved list prove that the relay keeps this item's machine row, so that the item's annotation finds
// it instead of meeting ANNOTATION_ORPHAN? A row listed in the file is not enough: a relay that reloads keeps
// only the rows that pass its reload rule (server migrateLoadedTraining), and does not rewrite the file until
// its next commit — a row of an older digest rule without provenance, a duplicate and an invalid row can be
// listed and still be absent from the relay. So the proof is that rule, and the study's own proof that a
// saved row is the machine row (training-control snapshotMachineProvesPayload, its current-digest branch):
// exactly one saved row has the id; its stored digest is the digest the authority holds for the item (the
// one the annotation will carry); and the relay's projection of it gives that digest again.
// Anything less is no proof, and the annotation waits for the machine side to publish the row (again: the relay
// answers a row it holds as it did the first time).
export function relaySavedRowProves(saved, item) {
  const rows = saved.filter((row) => row?.evaluationId === item.evaluationId);
  if (rows.length !== 1 || rows[0].payloadSha256 !== item.payloadSha256) return false;
  try {
    return projectTrainingSummary(rows[0]).payloadSha256 === item.payloadSha256;
  } catch {
    return false;
  }
}

// The items with an annotation still to send, whatever became of their rows.
function annotationsToSend(auth) {
  return Object.entries(auth?.annotationQueue ?? {})
    .filter(([evaluationId, fields]) => auth.items?.[evaluationId]
      && Object.values(fields ?? {}).some((queued) => !queued?.published))
    .map(([evaluationId]) => evaluationId);
}

// What the annotation flush asks on every pass, with the authority it is about to build its envelope from (#478, #504):
// null to send everything, or why something stays behind, how many items (`rows`) and which (`items`; null is all of them).
//
// A row that is owed here and that the relay's saved state does not prove (relaySavedRowProves) is stuck: its annotation
// waits for the machine side. The row a publisher left behind when it died after the relay answered, or the one this process
// published and could not mark, is owed too, but its saved row proves that the relay has it.
// - While a row is stuck, the others go only on the same proof. A listed row is not enough: one the relay dropped when it
//   reloaded stays listed until its next commit, and the refusal it earns would block the stuck row's own publish as well.
// - Nothing goes past a stuck row while an attempt is recorded, or when the caller still has a machine flush to run
//   (`rowsFirst`): the annotation publisher would resend that attempt, and only the machine flush marks its rows.
// - With no row stuck, what waits is an item whose row the relay does not list at all: published here, lost there (the relay
//   restarted from a state that was removed). Nothing sends such a row again, so the annotation stays queued.
// What cannot be read cannot be judged, and nothing goes. The publisher reads the same saved state, and the recovery from one
// it cannot read starts a relay without rows.
export function annotationHoldCheck({ loadRelayRows, attemptRecorded = () => false }) {
  return ({ auth, unreadable = false }, { rowsFirst = false } = {}) => {
    if (unreadable) return { reason: 'AUTHORITY_UNREADABLE', rows: 0, items: null };
    const waiting = annotationsToSend(auth);
    if (waiting.length === 0) return null;
    let saved;
    try {
      saved = loadRelayRows();
    } catch {
      return { reason: 'RELAY_STATE_UNREADABLE', rows: 0, items: null };
    }
    const proven = (evaluationId) => relaySavedRowProves(saved, auth.items[evaluationId]);
    if (annotationRowsOwed(auth).every(proven)) {
      const absent = waiting.filter((evaluationId) => !saved.some((row) => row?.evaluationId === evaluationId));
      return absent.length > 0 ? { reason: 'RELAY_ROW_ABSENT', rows: absent.length, items: absent } : null;
    }
    if (rowsFirst || attemptRecorded()) return { reason: 'MACHINE_ROW_UNPUBLISHED', rows: waiting.length, items: null };
    const held = waiting.filter((evaluationId) => !proven(evaluationId));
    return { reason: 'MACHINE_ROW_UNPUBLISHED', rows: held.length, items: held };
  };
}

// The check as the loop wires it: the relay's state is the whole training list of the file the relay saves in the game
// directory before it answers a publish (the coach's snapshot file, `coachSnapshotPath`), and a recorded attempt is the
// publisher's own file there.
export function annotationHoldFor({ root }) {
  return annotationHoldCheck({
    loadRelayRows: () => relaySavedTraining(path.join(root, 'ui-snapshot.json')),
    attemptRecorded: () => fs.existsSync(path.join(root, '.publish-attempt.json')),
  });
}

const HOLD_REASONS = new Set(['MACHINE_ROW_UNPUBLISHED', 'RELAY_ROW_ABSENT', 'AUTHORITY_UNREADABLE', 'RELAY_STATE_UNREADABLE']);

// What a flush's answer says it held back: the hold itself, or the last judgment of a flush that then failed. A flush that
// judged nothing (skipped, or failed before its first pass) says nothing about it: `before` stands.
function heldIn(outcome, before = null) {
  if (HOLD_REASONS.has(outcome?.error)) return { reason: outcome.error, rows: outcome.rows };
  return outcome && !Object.hasOwn(outcome, 'held') ? before : outcome?.held ?? null;
}

// The last annotation flush of a game (the finalize drain, the review waiver's settle). An annotation
// whose row the relay does not hold is held back, and nothing sends it later — a finished game is not
// resumed into publishing — so the machine side gets one more ordinary flush here (`settle`: the call
// finalize step 5.4 made) and the flush is asked again. That flush resends a machine attempt a failed
// publish left recorded (ATTEMPT_PENDING, --retry), marks its rows, and sends a row that never went. It
// comes before any annotation is sent past the row (`rowsFirst`), so it has the time that is left; the
// second look then sends what it can (#504). What it latches
// is the machine publisher's halt alone (the annotation flush still runs), and what the relay took
// before it failed releases the hold at the second look. Out of time (`stopped`: the finalization's
// deadline, or a stop request), the first look is the last one, and a second look starts no further
// publisher. One that ends once the time is gone was stopped before it judged anything, between two
// envelopes, in the middle of one, or after the last one went: what is still queued (`waiting`) tells which.
// Nothing left is nothing to say; otherwise the last reason given stands, for what is left, and a publish that
// failed is still the answer, with that same count. When the queue cannot be read (null), the count is the one the
// second look ended on, or the first look's when it ended on none: that one is of everything that was queued, so it
// can be more than what is left. What is left stays queued, and the game says so.
export function annotationFlushAtFinalization({ flush, settle, stopped = () => false, waiting = () => null, notice }) {
  return async () => {
    let outcome = await flush({ rowsFirst: true });
    let held = heldIn(outcome);
    if (outcome?.error === 'MACHINE_ROW_UNPUBLISHED' && !stopped()) {
      try {
        await settle();
      } catch { /* the next look judges what the settlement did */ }
      if (!stopped()) {
        const second = await flush({ shouldStop: stopped });
        if (!stopped()) {
          outcome = second;
          held = heldIn(second, held);
        } else {
          const left = waiting();
          const last = heldIn(second, held) ?? held;
          held = left === 0 ? null : { reason: last.reason, rows: left ?? (last.rows || held.rows) };
          const failed = second !== null && !HOLD_REASONS.has(second.error);
          outcome = failed ? { ...second, held } : held && { error: held.reason, rows: held.rows };
        }
      }
    }
    if (held) notice(`training annotation publish held: ${held.reason}${held.rows > 0 ? ` (${held.rows})` : ''}`);
    return outcome;
  };
}

// The training work that closes a finalization, in the one order it runs in (the finalize drain and the review waiver both
// run this list): the machine rows, then the annotations that follow their rows, then the consumers. The consumers come
// last on purpose. They have no stop test of their own — a pass takes the training lock and rewrites the authority once
// per item — so run in front of the flushes they would spend the time those flushes need, while a pass run after them
// only ever spends what is left. (Everything per-hand consumption already took makes that last pass a rewrite.)
export function trainingFinalSteps({ flushTrainingPublish, flushAnnotationPublishFinal, consumeTrainingFinal }) {
  return [
    ['training', flushTrainingPublish],
    ['annotations', flushAnnotationPublishFinal],
    ['training-consume', consumeTrainingFinal],
  ];
}

export function createGameLoop({ gameDir, lockDir = gameDir, initialLockHandle = null, resolver = createProductionResolver({ preferred: null }), opts = {} }) {
  if (!gameDir) throw codedError('USAGE', 'gameDir가 필요합니다.');
  if (typeof resolver !== 'function') throw codedError('USAGE', 'resolver가 필요합니다.');
  let requestedOpponentRuntime = opts.opponentRuntime === undefined ? 'llm' : validateOpponentRuntime(opts.opponentRuntime);

  const root = path.resolve(gameDir);
  const lockRoot = path.resolve(lockDir);
  const now = opts.now ?? (() => new Date());
  const pace = paceFor(opts);
  const resultHoldMs = resultHoldMsFor(opts);
  const paceNow = () => new Date(now()).getTime();
  const requestedPort = opts.port ?? 8877;
  const pollMs = opts.pollMs ?? 20;
  // 아래 셋은 전부 "정상인데 느린" 기기에 대한 인내심이지 지연 예산이 아니다. 이
  // 머신 실측은 server health 0.14–0.21s, lsof 0.03s로 여유가 24–33배였고 load
  // average 32에서도 그대로였지만(2026-09-11), 느린 기기의 node 부팅·프로세스
  // 테이블 조회는 그 배수를 쉽게 먹는다. 만료는 기동 실패로 직결되므로 넉넉히 둔다.
  const serverStartMs = opts.serverStartMs ?? 20_000;
  // #546: a publisher takes 35s at most when its steps all run to their own bounds (the publish lock 20s, the POST 10s, the
  // coach settlement 5s). A retirement checks the relay twice around its POST (listener probe 5s and a start-time read of up
  // to 10s, on Windows 15s, each): 60s, on Windows 70s. A publish that also waits 60s for the user's action (standalone only)
  // adds up to 70s to its 30 to 35 and gets 71, so a wait for the lock can use up what the user was given. The bounds are not
  // raised for that: a publisher ended here leaves the recorded attempt until what became of it is on disk (the publish itself, or
  // the evidence of its retirement), and the next start goes on from whichever is there.
  const childTimeoutMs = opts.childTimeoutMs ?? 60_000;
  const osVerifyMs = opts.osVerifyMs ?? 5_000;
  const localHttpProbeMs = opts.localHttpProbeMs ?? LOCAL_HTTP_PROBE_MS;
  const waitMs = opts.waitMs ?? 60_000;
  const waitNetworkMarginMs = opts.waitNetworkMarginMs ?? DEFAULT_WAIT_NETWORK_MARGIN_MS;
  const monotonicNow = opts.monotonicNow ?? (() => performance.now());
  // publish.js compares --deadline-monotonic-ns against its own process.hrtime.bigint(),
  // which is the system monotonic clock: the two processes share the origin.
  const monotonicNs = opts.monotonicNs ?? (() => process.hrtime.bigint());
  const budgetPlatform = opts.budgetPlatform ?? process.platform;
  const budgetDefaults = defaultReclaimBudgets(budgetPlatform);
  const finalizeBudgetMs = opts.finalizeBudgetMs ?? budgetDefaults.finalizeBudgetMs;
  const lastHandCoachWaitMs = opts.lastHandCoachWaitMs ?? LAST_HAND_COACH_WAIT_MS;
  const finalizeCutoffLeadMs = Math.min(
    opts.finalizeCutoffLeadMs ?? FINALIZE_CUTOFF_LEAD_MS,
    finalizeBudgetMs,
  );
  const orphanTerminateGraceMs = opts.orphanTerminateGraceMs ?? budgetDefaults.orphanTerminateGraceMs;
  const orphanTerminateKillWaitMs = opts.orphanTerminateKillWaitMs ?? budgetDefaults.orphanTerminateKillWaitMs;
  const resumeReclaimResidualMs = opts.resumeReclaimResidualMs ?? budgetDefaults.resumeReclaimResidualMs;
  const minRepairFloorMs = opts.minRepairFloorMs ?? 2_000;
  // #325: how long a decision waits before its one retry after a provider capacity rejection. A wait,
  // not a budget: it is cut short by an interrupt, stop or pause and never runs past the decision's
  // hard deadline.
  const capacityRetryDelayMs = opts.capacityRetryDelayMs ?? 3_000;
  // The wait itself, on the real monotonic clock (not the `monotonicNow` seam, which tests freeze):
  // slices of at most 100 ms that end early once `skip()` is true. Tests replace it to order the wait
  // against an interrupt or a stop.
  const capacityRetryWait = opts.capacityRetryWait ?? (async ({ delayMs, skip }) => {
    const until = performance.now() + delayMs;
    while (!skip() && performance.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, Math.max(0, until - performance.now()))));
    }
  });
  const lsofPath = opts.lsofPath ?? DEFAULT_LSOF;
  const startTimeOf = opts.processStartTime ?? processStartTime;
  const ownedStartTimeOf = opts.ownedProcessStartTime ?? ownedProcessStartTime;
  // #257 D1: the relay server's identity is read in the owned form (UTC, fixed locale), so a
  // DST fold or a TZ change never makes two readings of one process differ or two processes
  // agree, and the value written to lock.json means the same to another process. An injected
  // `processStartTime` (test seam) stays the server reader.
  const serverStartTimeOf = opts.processStartTime ?? opts.ownedProcessStartTime ?? serverProcessStartTime;
  // #255: coach handles only (`linux-v1` on Linux); lifetime locks keep `ownedStartTimeOf`.
  const coachStartTimeOf = opts.coachProcessStartTime ?? coachProcessStartTime;
  const listenerOwnedByFn = opts.listenerOwnedBy ?? createListenerOwnedBy({
    lsofPath,
    timeoutMs: osVerifyMs,
    onChild: (event, child) => {
      if (event === 'open') activeChildren.add(child);
      else activeChildren.delete(child);
    },
  });
  const signalProcess = opts.signalProcess ?? ((pid, signal) => process.kill(pid, signal));
  // #255 S2: on Windows a persisted coach recorded as `win32-v1` is checked and terminated
  // through one process handle, so its pid cannot be reused between the creation-time check
  // and TerminateProcess. An injected `signalProcess` (test seam) keeps the pid path;
  // `recordedTerminator` is its own seam ((pid, startTime, {timeoutMs}) → 'terminated' |
  // 'replaced' | 'absent' | 'failed'). null means every record takes the pid path.
  const recordedTerminator = opts.recordedTerminator !== undefined
    ? opts.recordedTerminator
    : (!opts.signalProcess && process.platform === 'win32' ? terminateWin32ProcessStartedAt : null);
  // #257: the same one-handle termination for the relay server and a forced loop owner, as its
  // own seam — the coach seam above stays the coaches' (its test doubles answer for coach
  // pids). The same default: Windows without an injected `signalProcess`.
  const processTerminator = opts.processTerminator !== undefined
    ? opts.processTerminator
    : (!opts.signalProcess && process.platform === 'win32' ? terminateWin32ProcessStartedAt : null);
  // #311: on POSIX a recorded coach that leads its own session is signalled through its process
  // group. The adapter starts every CLI child that way (#297, setsid), and that child can be a
  // launcher whose native child does the work. A session leader never leaves its session or its
  // group, only a process already in its session can join the group, and POSIX (XBD 4.14) reuses
  // neither its pid nor its group's id while it lives — so while the recorded identity is seen
  // alive around the leader read, in the same synchronous run as the signal (#255 S3), the group
  // is the leader's own and its descendants'. Anything else — a record from before #297, a pid of
  // 1 or less, a leader read that fails — keeps the pid signal. Two seams:
  // `recordedSessionLeader(pid, { timeoutMs })` → true | false | null (null: no leader read, the pid
  // path as before #311; an injected `signalProcess` keeps it null, like the two seams above) and
  // `recordedGroupSignal(pid, signal)`, the group signal itself.
  const recordedSessionLeader = opts.recordedSessionLeader !== undefined
    ? opts.recordedSessionLeader
    : (!opts.signalProcess && process.platform !== 'win32' ? processLeadsSession : null);
  const recordedGroupSignal = opts.recordedGroupSignal ?? signalSessionGroup;
  // #192 O1/L1: test seam for judgment g's process scanner. Defaults to the real POSIX
  // lsof-based scan, reusing this instance's own `lsofPath`/`osVerifyMs` conventions.
  const scanCoachRuntimeProcessesFn = opts.scanCoachRuntimeProcesses
    ?? (() => scanCoachRuntimeProcesses({ lsofPath, timeoutMs: osVerifyMs }));
  // #192 sJ5: test seam so a platform that does have `O_NOFOLLOW` can still exercise the
  // no-flag fallback path deterministically, instead of depending on which OS the test suite
  // happens to run on.
  const sidecarNoFollowFlag = 'sidecarNoFollowFlag' in opts ? opts.sidecarNoFollowFlag : SIDECAR_NOFOLLOW;
  // #192 E2: test seam for the per-attempt spawn sidecar writes. Always synchronous, like
  // writeJsonAtomic itself — the spawn sequence relies on no `await` landing between steps.
  const writeSpawnEvidence = opts.writeSpawnEvidence ?? writeJsonAtomic;
  // #192 O4-rest 4: test seam for the sidecar classifier's "is the game root itself still
  // there" check (`absentOrInvalid` below) — genuinely reproducing an unmounted/relocated
  // root's `stat` failure (as opposed to the sidecar file's own missing-ness) needs real
  // filesystem/mount manipulation a test cannot do portably.
  const statGameRoot = opts.statGameRoot ?? fs.statSync;
  const { coachSpawnEvidencePath, readCoachSpawnSidecar, coachEvidenceAttributable } = createCoachEvidenceReader({
    root, statGameRoot: (dir) => statGameRoot(dir), sidecarNoFollowFlag,
  });
  // #192 O4-rest 6: test seam for the coach CLI child path (§5 "새 loop·구 CLI") — defaults
  // to the real tools/coach-control.js. A test can point this at a shim script that strips
  // E3's protocol flags (`--spawn-evidence`/`--accept-evidence`) before delegating to the
  // real CLI, reproducing "this loop is new but the coach CLI on disk predates E3" without
  // needing a second checked-out worktree.
  const coachCliPath = opts.coachCliPath ?? COACH_CLI;
  const forceStopMs = opts.forceStopMs ?? 5_000;
  // #319 F3·F5: on Windows an exiting process still answers kill(pid, 0) for a moment after its
  // start time can no longer be read. PR #322's receipt caught a resume meeting the previous relay so
  // (`reuse-start-time`, pidAfter `gone`). An unreadable start time of a recorded relay is read again
  // for this long — patience, not a latency budget: a pid that stops answering is gone, a start time
  // that reads again is the relay's, and one still unknown at the end stays unavailable.
  const serverExitTransitionMs = opts.serverExitTransitionMs ?? 5_000;
  const forceKillMs = opts.forceKillMs ?? 200;
  const trainingOn = isTrainingEnabled(opts);
  const storeDir = opts.storeDir ?? null;
  const selfOpponentRequest = opts.selfOpponents ?? null;
  // The store launcher owns the store loop lock. Legacy API callers may use a
  // separate profile store while keeping their game-dir ownership unchanged.
  const ownsStore = storeDir !== null && path.resolve(storeDir) === lockRoot;
  // 플래그는 새 solve pending 생성만 게이트한다. 이미 pending에 적힌 adapterId는
  // 플래그 없이도 resume에서 재개된다.
  const solverAdapterId = typeof opts.solverAdapterId === 'string' && opts.solverAdapterId
    ? opts.solverAdapterId
    : null;
  const loopStatePath = path.join(root, 'loop-state.json');
  const engineStatePath = path.join(root, 'state.json');
  const playersPath = path.join(root, 'players.json');
  const sessionsPath = path.join(root, '.player-sessions.json');
  const reviewPath = path.join(root, 'review.md');
  const reviewEnvelopePath = path.join(root, '.review.json');
  const publishAttemptPath = path.join(root, '.publish-attempt.json');
  const lockPath = path.join(root, 'lock.json');
  const canaries = new Set();
  const activeChildren = new Set();
  const adapters = new Set();
  const adapterDisposals = new Map();
  const failedAdapterDisposals = new Set();
  const coachTasks = new Set();
  const coachAttempts = new Map();
  const trainingTasks = new Set();
  const trainingAttempts = new Map();
  const trainingInFlightHands = new Set();
  const trainingHooks = opts.training && typeof opts.training === 'object' ? opts.training : {};
  let trainingProducerOpen = false;
  const archiveCheckedHands = new Set();
  const restoredPlayerSessions = new Set();
  // #192 S4 E1: owners this exact loop instance minted with randomUUID() and durably
  // wrote to loop-state — bootstrap and resume are the only two writers. Never populated
  // from anything read off disk (a stale/foreign ownerSessionId never counts), so a lock
  // this instance never acquired, or a resume that fails before reaching the owner write,
  // leaves this empty.
  const issuedOwners = new Set();

  let lockHandle = initialLockHandle;
  // #192 L2: sticky across a retried `requestStop()` — the first attempt to detect a lost
  // lock nulls `lockHandle` via its own (unconditional, unchanged) `releaseLock()` call
  // before rejecting, so a caller that retries `requestStop()` after that rejection (e.g.
  // session-manager's `observeRun` cleanup catch) would otherwise look exactly like an
  // instance that never held the lock at all (item 2, design memo §11) and be let through.
  // This flag remembers "this instance already lost its lock" independent of `lockHandle`.
  let lockLostPermanently = false;
  let serverChild = null;
  let serverPid = null;
  let serverIdentity = null;
  // #215: {pid, startTime, port, sessionToken} of the lock whose binding this instance verified.
  let serverBindingVerified = null;
  let serverAdopted = false;
  let serverStartupIdentityMissing = false;
  let logFd = null;
  let playerAdapter = null;
  let upperAdapter = null;
  let coachAdapterDisabled = false;
  let playerSessions = null;
  let ownedPlayerAttempt = null;
  let resumeEntryPending = false;
  let doneResumeNoTrainingWrite = false;
  let stopRequested = false;
  // #270: the app proxy's request-scoped capture of the verified relay (tools/relay-access.js).
  // It reads `serverBindingVerified` by reference and hands the token only to the proxy's
  // `send` callback.
  const relayAccess = createRelayAccess({
    lockPath,
    statePath: engineStatePath,
    managed: opts.controlProtocolVersion === 1,
    binding: () => serverBindingVerified,
    isStopping: () => stopRequested,
    startTimeOf: serverStartTimeOf,
    listenerOwnedBy: (pid, port, call) => listenerOwnedByFn(pid, port, { timeoutMs: Math.min(call.timeoutMs, osVerifyMs) }),
    probeMs: opts.relayVerifyMs ?? Math.min(osVerifyMs, 3_000),
    maxConcurrent: opts.relayMaxConcurrent,
  });
  let lifecycleStarted = false;
  let preserveLoopState = false;
  const managed = opts.controlProtocolVersion === 1;
  let control = null;
  let recoveringControl = false;
  let pauseRequested = !!opts.startPaused;
  // R1: closed from the moment a pause is requested (before the control write)
  // until play resumes or finalization takes over. While closed no new training
  // pipeline, solve, evaluator or explainer starts; each hand that wanted one is
  // remembered here and registered again when the gate reopens.
  // A paused recovery (startPaused) starts closed too: reconcile on resume must
  // queue, not run, the work it finds while control already says pausing.
  let trainingAdmissionClosed = !!opts.startPaused;
  const admissionDeferredHands = new Set();
  // Hands whose pipeline was still running when their re-registration came due.
  const relaunchAfter = new Set();
  // The running pipeline task per hand, so "after the last hand" can join one
  // that is already going instead of treating it as absent.
  const trainingTaskByHand = new Map();
  // Hand of each running solve (by decisionId), recorded when the gate closes.
  const solveHandOf = new Map();
  // While a finished game's last hand is being explained, other hands may
  // still evaluate or solve but must not take the explain lock ahead of it.
  let finalizationPriorityHand = null;
  // The hand whose priority already ran its course in this process (so a
  // later finalize() reconcile does not set it again).
  let finalizationPriorityDone = null;
  // #300: a stop admits nothing either. requestStop terminates the evaluator and
  // explainer children it finds once, then waits for every pipeline; a pipeline
  // still between items, or queued at the explain lock, must not start a child
  // after that sweep (the solve path's shouldStop already checks stopRequested).
  const trainingMayRun = (handNo) => !stopRequested && !resultWaitPassed()
    && (!trainingAdmissionClosed || handNo === finalizationPriorityHand);
  const trainingMayExplain = (handNo) => trainingMayRun(handNo)
    && (finalizationPriorityHand === null || handNo === finalizationPriorityHand);
  let waitController = null;
  let resultHoldState = null;
  let resultHoldController = null;
  let policyPaceController = null;
  let lastPlayPublishAt = null;
  const paceSleep = async (ms, kind) => {
    if (ms <= 0 || stopRequested || pauseRequested) return;
    const controller = new AbortController();
    if (kind === 'result') resultHoldController = controller;
    else policyPaceController = controller;
    try {
      if (opts.paceSleep) await opts.paceSleep(ms, { signal: controller.signal, kind });
      else await new Promise(resolve => {
        const finish = () => { clearTimeout(timer); controller.signal.removeEventListener('abort', finish); resolve(); };
        const timer = setTimeout(finish, ms);
        controller.signal.addEventListener('abort', finish, { once: true });
        if (controller.signal.aborted) finish();
      });
    } finally {
      if (resultHoldController === controller) resultHoldController = null;
      if (policyPaceController === controller) policyPaceController = null;
    }
  };
  const skipHandResult = handNo => {
    if (!resultHoldState || resultHoldState.handNo !== handNo || stopRequested
      || (readJsonOptional(playersPath, 'PLAYERS') ?? []).filter(isHumanSeat).length !== 1) return { skipped: false };
    resultHoldState.skipped = true;
    resultHoldController?.abort();
    return { skipped: true };
  };

  let parkWake = null;
  let pauseCompletion = null;
  let resolvePause = null;
  let terminalOperation = null;
  const auxiliaryTasks = new Set();
  const trackAuxiliary = (promise) => {
    auxiliaryTasks.add(promise);
    promise.finally(() => auxiliaryTasks.delete(promise)).catch(() => {});
    return promise;
  };
  let stopPromise = null;
  let stopAttemptSequence = 0;
  let pendingFinalStatePatch = null;
  let atomicTransition = null;
  let resolverPromise = null;
  // Host lobby progress only (boot screen, coach chip); kept in memory, never
  // written to loop-state.
  let bootState = null;
  let bootProbe = null;
  let upperResolved = false;
  const markBootStage = (stage) => {
    const at = new Date().toISOString();
    bootState = { stage, startedAt: bootState?.startedAt ?? at, stageAt: at };
  };
  let studyPromise = null;
  let finalizationCutoff = false;
  let publishDeadlineNs = null;
  let finalizeResultWaitCutoffNs = null;
  let finalizationDeadlineNs = null;
  let finalizationDeadlineStartedAt = null;
  let finalizationPriorTerminationConfirmed = true;

  // §9.2 (2): during the finalizing result-wait window a failed attempt may only be
  // replaced while at least 5s of that window remain. Outside finalization the play-time
  // replacement contract is unchanged.
  const coachReplacementAllowed = () => (
    finalizeResultWaitCutoffNs === null
    || canStartReplacement(monotonicNs(), finalizeResultWaitCutoffNs)
  );

  const assertBeforeResultWaitCutoff = () => {
    if (
      finalizeResultWaitCutoffNs !== null
      && remainingMsUntil(finalizeResultWaitCutoffNs) <= 0
    ) throw finalizationResultWaitCutoffError();
  };

  // Coach work stops taking new authority/publication steps once shutdown or the
  // game-over cutoff owns the sequence. After the cutoff, `finalize-cutoff` seals every
  // still-missing hand in one transaction and the residual drain publishes it.
  const coachWorkSuspended = () => stopRequested || finalizationCutoff || pauseRequested;

  // During finalization every accepted note remains in the owner-neutral Q until the
  // cutoff transaction has stopped play-time publishers. The residual drain is the only
  // publication path and carries the same final deadline.
  const coachPublicationDeferred = () => (
    coachWorkSuspended() || finalizationDeadlineNs !== null
  );

  const remainingMsUntil = (deadlineNs) => {
    const left = deadlineNs - monotonicNs();
    return left <= 0n ? 0 : Math.ceil(Number(left) / 1e6);
  };

  const finalizationDeadlineError = () => codedError(
    'FINALIZATION_DEADLINE_EXCEEDED',
    'finalization 공통 deadline이 만료됐습니다.',
  );

  const finalizationResultWaitCutoffError = () => codedError(
    'FINALIZATION_RESULT_WAIT_CUTOFF',
    'finalization result-wait cutoff가 만료됐습니다.',
  );

  const ensureFinalizationDeadline = () => {
    if (finalizationDeadlineNs === null) {
      finalizationDeadlineNs = monotonicNs() + BigInt(finalizeBudgetMs) * 1_000_000n;
      finalizationDeadlineStartedAt = isoNow(now);
    }
    return finalizationDeadlineNs;
  };

  // #213: observation-only test seam, called once each time a result-wait cutoff is
  // installed, so a test can place a monotonic clock jump relative to it. The return value
  // is ignored, and neither a throw nor a rejected promise from it reaches finalization.
  const notifyFinalizationDeadline = (deadlineNs, resultWaitCutoffNs) => {
    if (typeof opts.onFinalizationDeadline !== 'function') return;
    try {
      const observed = opts.onFinalizationDeadline({ deadlineNs, resultWaitCutoffNs });
      if (observed && typeof observed.then === 'function') observed.then(null, () => {});
    } catch {
      // Observation only.
    }
  };

  const ensureFinalizationResultWaitCutoff = () => {
    const deadlineNs = ensureFinalizationDeadline();
    if (finalizeResultWaitCutoffNs === null) {
      finalizeResultWaitCutoffNs = deadlineNs - BigInt(finalizeCutoffLeadMs) * 1_000_000n;
      notifyFinalizationDeadline(deadlineNs, finalizeResultWaitCutoffNs);
    }
    return { deadlineNs, resultWaitCutoffNs: finalizeResultWaitCutoffNs };
  };
  // Past the result-wait cutoff time nothing new should start: the finalization
  // sweep may already have listed the children it will end. Every training
  // admission path checks it — the cutoff flag itself is set only later.
  const resultWaitPassed = () => finalizeResultWaitCutoffNs !== null && monotonicNs() >= finalizeResultWaitCutoffNs;

  const assertFinalizationDeadline = () => {
    if (finalizationDeadlineNs !== null && remainingMsUntil(finalizationDeadlineNs) <= 0) {
      throw finalizationDeadlineError();
    }
  };

  const assertAndBoundFinalizationMs = (ms) => {
    if (finalizationDeadlineNs === null) return ms;
    const remaining = remainingMsUntil(finalizationDeadlineNs);
    if (remaining <= 0) throw finalizationDeadlineError();
    return Math.min(ms, remaining);
  };

  const settleOrTimeout = async (promise, ms) => {
    let timer = null;
    try {
      return await Promise.race([
        promise.then(() => true, () => true),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  const settleValueBeforeDeadline = async (promise, deadlineNs) => {
    // Observe both outcomes before consulting the deadline. Callers have already invoked
    // terminate(), so an expired deadline must not leave a rejected Promise unattached.
    const observed = Promise.resolve(promise).then(
      (value) => ({ settled: true, value }),
      (error) => ({ settled: true, error }),
    );
    const remaining = remainingMsUntil(deadlineNs);
    if (remaining <= 0) return { settled: false };
    let timer = null;
    try {
      return await Promise.race([
        observed,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ settled: false }), remaining);
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  const assertNotStopping = () => {
    if (stopRequested) throw codedError('STOPPING', '정지 중에는 서버 복구·게시 재시도를 시작하지 않습니다.');
  };

  const d9Checkpoint = (name) => {
    opts.d9Checkpoint?.(name);
    assertNotStopping();
    assertFinalizationDeadline();
  };

  const log = (event, fields = {}) => {
    const record = { at: isoNow(now), event, ...fields };
    if (logFd !== null) fs.writeSync(logFd, `${JSON.stringify(record)}\n`);
    opts.log?.(record);
  };

  const openLog = () => {
    if (logFd !== null) return;
    fs.mkdirSync(root, { recursive: true });
    logFd = fs.openSync(path.join(root, 'loop.log'), 'a');
  };

  const readLoopState = () => readJsonOptional(loopStatePath, 'LOOP_STATE');
  const opponentRuntimeOf = () => readLoopState()?.opponentRuntime ?? requestedOpponentRuntime;
  const parseServerLock = (raw) => {
    let lock;
    try {
      lock = JSON.parse(raw);
    } catch (error) {
      throw codedError('BAD_SERVER_LOCK', 'SERVER_LOCK JSON이 올바르지 않습니다.', { cause: error });
    }
    if (
      !lock
      || typeof lock !== 'object'
      || Array.isArray(lock)
      || !Number.isSafeInteger(lock.serverPid)
      || lock.serverPid < 1
      || !Number.isSafeInteger(lock.port)
      || lock.port < 1
      || lock.port > 65_535
      || typeof lock.sessionToken !== 'string'
      || lock.sessionToken.length === 0
    ) {
      throw codedError('BAD_SERVER_LOCK', 'SERVER_LOCK pid/port/sessionToken 계약이 올바르지 않습니다.');
    }
    return lock;
  };
  const openServerLockPin = () => {
    let fd;
    try {
      // #546: non-blocking, so that a FIFO is refused by the check below instead of stopping the loop here.
      fd = fs.openSync(lockPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw codedError('BAD_SERVER_LOCK', 'SERVER_LOCK을 열 수 없습니다.', { cause: error });
    }
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n) {
        throw codedError('BAD_SERVER_LOCK', 'SERVER_LOCK이 일반 단일-link 파일이 아닙니다.');
      }
      const raw = fs.readFileSync(fd, 'utf8');
      return { fd, stat, raw, lock: parseServerLock(raw) };
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  };
  const closeServerLockPin = (pin) => {
    if (!pin || pin.fd === null) return;
    fs.closeSync(pin.fd);
    pin.fd = null;
  };
  const assertPinnedServerLock = (pin) => {
    if (!pin) throw codedError('SERVER_LOCK_REPLACED', '고정한 server lock identity가 없습니다.');
    let stat;
    let raw;
    try {
      stat = fs.lstatSync(lockPath, { bigint: true });
      raw = readRegularFile(lockPath, { noFollow: true });
    } catch (error) {
      throw codedError('SERVER_LOCK_REPLACED', '검증 중 server lock이 사라졌습니다.', { cause: error });
    }
    if (
      !stat.isFile()
      || stat.isSymbolicLink()
      || stat.dev !== pin.stat.dev
      || stat.ino !== pin.stat.ino
      || raw !== pin.raw
    ) {
      throw codedError('SERVER_LOCK_REPLACED', '검증 중 server lock path identity 또는 bytes가 교체됐습니다.');
    }
    return parseServerLock(raw);
  };
  const retirePinnedServerLock = (pin) => {
    assertNotStopping();
    if (!pin || pin.fd === null) {
      throw codedError('SERVER_LOCK_REPLACED', 'retirement할 server lock descriptor가 없습니다.');
    }
    // pathname을 검증한 뒤 unlink하면 그 두 syscall 사이에 들어온 replacement를 지울 수
    // 있다. 먼저 예측 불가능한 같은-directory quarantine으로 원자 이동하고, 실제로
    // 이동된 inode/bytes가 descriptor와 같을 때만 그 quarantine을 지운다.
    const quarantinePath = path.join(root, `.lock.json.retired-${randomUUID()}`);
    try {
      fs.renameSync(lockPath, quarantinePath);
    } catch (error) {
      throw codedError('SERVER_LOCK_REPLACED', 'server lock retirement 원자 이동에 실패했습니다.', { cause: error });
    }

    let movedMatches = false;
    try {
      const moved = fs.lstatSync(quarantinePath, { bigint: true });
      const raw = fs.readFileSync(quarantinePath, 'utf8');
      movedMatches = moved.isFile()
        && !moved.isSymbolicLink()
        && moved.dev === pin.stat.dev
        && moved.ino === pin.stat.ino
        && raw === pin.raw;
    } catch {
      movedMatches = false;
    }

    if (!movedMatches) {
      // replacement가 이동됐다. rename은 destination을 조용히 덮어쓰므로 복구에 쓰지
      // 않는다. 같은-directory hard link는 EEXIST로 두 파일을 모두 보존하며, 성공 시
      // source/destination이 같은 inode임을 증명한 뒤에만 quarantine 이름을 제거한다.
      try {
        fs.linkSync(quarantinePath, lockPath);
      } catch (error) {
        if (error.code === 'EEXIST') {
          throw codedError('SERVER_LOCK_REPLACED', '새 server lock이 있어 quarantine replacement를 함께 보존합니다.', {
            cause: error,
            quarantinePath,
          });
        }
        throw codedError('SERVER_LOCK_REPLACED', 'quarantine replacement를 non-clobber 복구하지 못했습니다.', {
          cause: error,
          quarantinePath,
        });
      }

      let quarantineStat;
      let restoredStat;
      try {
        quarantineStat = fs.lstatSync(quarantinePath, { bigint: true });
        restoredStat = fs.lstatSync(lockPath, { bigint: true });
      } catch (error) {
        throw codedError('SERVER_LOCK_REPLACED', '복구된 replacement identity를 확인할 수 없어 두 경로를 보존합니다.', {
          cause: error,
          quarantinePath,
        });
      }
      if (
        quarantineStat.dev !== restoredStat.dev
        || quarantineStat.ino !== restoredStat.ino
      ) {
        throw codedError('SERVER_LOCK_REPLACED', '복구 경로가 quarantine replacement와 다른 inode라 둘 다 보존합니다.', {
          quarantinePath,
        });
      }
      try {
        fs.unlinkSync(quarantinePath);
      } catch (error) {
        throw codedError('SERVER_LOCK_REPLACED', '복구 성공 뒤 quarantine 이름을 제거하지 못해 두 경로를 보존합니다.', {
          cause: error,
          quarantinePath,
        });
      }
      throw codedError('SERVER_LOCK_REPLACED', 'retirement 직전 server lock inode 또는 bytes가 교체됐습니다.');
    }

    fs.unlinkSync(quarantinePath);
    const pinned = fs.fstatSync(pin.fd, { bigint: true });
    if (pinned.nlink !== 0n) {
      throw codedError('SERVER_LOCK_REPLACED', '고정한 server lock inode retirement를 확인하지 못했습니다.');
    }
  };
  const readServerLock = () => {
    const pin = openServerLockPin();
    if (!pin) return null;
    try {
      return pin.lock;
    } finally {
      closeServerLockPin(pin);
    }
  };
  const writeLoopState = (patch) => {
    const current = readLoopState() ?? {};
    const next = { ...current, ...patch };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
    }
    const quarantinedJevDiagnostics = boundJevDiagnostics(next);
    writeJsonAtomic(loopStatePath, next);
    if (quarantinedJevDiagnostics) log('jev-diagnostics-quarantined', {});
    return next;
  };

  const releaseLock = () => {
    if (!lockHandle) return;
    releaseOwnedLock(lockHandle);
    lockHandle = null;
  };

  // Time-based levels (design D3.7): the play clock runs only between leaving
  // the last park and stopping. Values that leave the loop (engine --play-ms,
  // loop-state, the published level clock) are whole milliseconds. A crash loses
  // only the play time since the last checkpoint that was written.
  const playClock = { baseMs: 0, since: null, timer: null, restored: false };
  const playClockNow = opts.playClockNow ?? monotonicNow;
  let timedLevelMinutes;
  const timedLevelsOf = () => {
    if (timedLevelMinutes === undefined) {
      const config = readJsonOptional(engineStatePath, 'ENGINE_STATE')?.config;
      if (!config) return null;
      timedLevelMinutes = Number.isInteger(config.levelMinutes) ? config.levelMinutes : null;
    }
    return timedLevelMinutes;
  };
  const playNow = () => playClock.baseMs
    + (playClock.since === null ? 0 : Math.max(0, Math.floor(playClockNow() - playClock.since)));
  // Only a loop that restored the recorded clock and still owns the game writes
  // it (an unrestored clock would move the record back). A lost lock is
  // remembered, so no later write is attempted. A failed write is logged and
  // retried by the next checkpoint: it only widens what a crash could lose.
  // Closing a clock and cancelling its timer never depend on any of this.
  const playClockWritable = () => {
    if (stopRequested || lockLostPermanently || !playClock.restored || !timedLevelsOf()) return false;
    if (lockHandle && !ownedLockStillVerified()) {
      lockLostPermanently = true;
      return false;
    }
    return true;
  };
  const checkpointPlayClock = () => {
    if (!playClockWritable()) return;
    try { writeLoopState({ playClockMs: playNow() }); }
    catch (error) {
      try { log('play-clock-checkpoint-error', { code: error.code ?? 'ERROR' }); } catch { /* the log is best-effort too */ }
    }
  };
  const openPlayClock = () => {
    if (playClock.since !== null || stopRequested || !playClock.restored || !timedLevelsOf()) return;
    playClock.since = playClockNow();
    playClock.timer = setInterval(() => {
      // Nothing escapes the timer: an ownership probe that throws only skips this tick.
      try { if (playClock.since !== null) checkpointPlayClock(); } catch { /* next tick retries */ }
    }, opts.playClockCheckpointMs ?? PLAY_CLOCK_CHECKPOINT_MS);
    playClock.timer.unref?.();
  };
  const closePlayClock = ({ persist = true } = {}) => {
    if (playClock.timer) { clearInterval(playClock.timer); playClock.timer = null; }
    if (playClock.since === null) return;
    playClock.baseMs = playNow();
    playClock.since = null;
    if (persist) checkpointPlayClock();
  };
  const restorePlayClock = () => {
    const ms = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
    const engine = readJsonOptional(engineStatePath, 'ENGINE_STATE');
    playClock.baseMs = Math.max(playClock.baseMs, ms(readLoopState()?.playClockMs), ms(engine?.levelClock?.playMs));
    playClock.restored = true;
  };
  const newHandStepArgs = () => ['step', '--new-hand', ...(timedLevelsOf() ? ['--play-ms', String(playNow())] : [])];
  // `levelMs|remainingMs|at|running|sb/bb` for a timed game's live hand view; none
  // once the game is over, so the relay drops the clock with the last view.
  const levelClockFlagFor = (envelope) => {
    const minutes = timedLevelsOf();
    const view = envelope.view;
    if (!minutes || envelope.gameOver || view?.gameOver === true || !Number.isSafeInteger(view?.handNo) || view.handNo < 1) return null;
    const engine = readJsonOptional(engineStatePath, 'ENGINE_STATE');
    const started = engine?.levelClock?.levelStartedMs;
    if (!Number.isSafeInteger(started) || !Number.isSafeInteger(engine.level) || !Array.isArray(engine.config?.blinds0)) return null;
    const levelMs = minutes * 60_000;
    const remainingMs = Math.min(levelMs, Math.max(0, started + levelMs - playNow()));
    const [sb, bb] = blindsForLevel(engine.level + 1, engine.config.blinds0);
    return [levelMs, remainingMs, new Date(paceNow()).toISOString(), playClock.since === null ? 0 : 1, `${sb}/${bb}`].join('|');
  };

  const acquireLoopLock = async ({ mode, force = false }) => {
    if (lockHandle) throw codedError('LOCKED', '이 loop 인스턴스가 이미 락을 보유하고 있습니다.');
    // acquireOwnedLock은 일반 pid-less mutex와의 호환 때문에 오래된 unknown 기록을
    // mtime으로 회수할 수 있다. loop 락은 init의 파괴 경계를 보호하므로 더 엄격하다:
    // 존재하지만 identity가 불명인 기록은 나이와 무관하게 먼저 fail-closed한다.
    const observed = readOwnedLock(lockRoot, LOOP_LOCK, { processStartTime: startTimeOf });
    if (observed?.status === 'unknown') {
      throw codedError('LOOP_LOCK_UNKNOWN', 'loop 락 identity를 확인할 수 없어 중단합니다.');
    }
    try {
      lockHandle = acquireOwnedLock(lockRoot, LOOP_LOCK, { processStartTime: startTimeOf });
      return;
    } catch (error) {
      if (error.code === 'IDENTITY_UNAVAILABLE') throw error;
      if (error.code !== 'LOCKED') throw error;
      const owner = readOwnedLock(lockRoot, LOOP_LOCK, { processStartTime: startTimeOf });
      if (owner?.status === 'unknown') {
        throw codedError('LOOP_LOCK_UNKNOWN', 'loop 락 identity를 확인할 수 없어 중단합니다.');
      }
      if (owner?.status === 'dead') {
        throw codedError('LOOP_LOCK_UNRECLAIMABLE', '죽은 loop 락을 안전하게 회수할 수 없습니다.');
      }
      if (mode === 'bootstrap') {
        if (force) {
          await stopExistingLoopForForce(owner);
          lockHandle = acquireOwnedLock(lockRoot, LOOP_LOCK, { processStartTime: startTimeOf });
          return;
        }
        throw codedError('ACTIVE_GAME', '이미 진행 중인 게임이 있습니다.');
      }
      throw codedError('LOCKED', '다른 loop가 resume을 소유하고 있습니다.');
    }
  };

  const timeoutForChild = (args) => {
    const waits = args.includes('--wait') || args.includes('--wait-only');
    if (!waits) return childTimeoutMs;
    const index = args.lastIndexOf('--wait-ms');
    const declared = index === -1 ? waitMs : Number(args[index + 1]);
    const boundedWait = Number.isFinite(declared) && declared >= 0 ? declared : waitMs;
    // publish.js의 network abort margin(10s)보다 바깥 supervisor가 더 길어야
    // wait child가 자신의 truthful timeout envelope를 쓸 기회를 갖는다.
    return Math.max(childTimeoutMs, boundedWait + waitNetworkMarginMs);
  };

  const runJsonChild = async (script, args, {
    deadlineNs: deadlineOverrideNs,
    deadlineError = finalizationDeadlineError,
  } = {}) => {
    const deadlineNs = deadlineOverrideNs ?? finalizationDeadlineNs;
    const ordinaryTimeout = timeoutForChild(args);
    const deadlineRemaining = deadlineNs === null ? null : remainingMsUntil(deadlineNs);
    if (deadlineRemaining !== null && deadlineRemaining <= 0) {
      return Promise.reject(deadlineError());
    }
    const deadlineLimited = deadlineRemaining !== null && deadlineRemaining <= ordinaryTimeout;
    const timeout = deadlineLimited ? Math.max(1, deadlineRemaining) : ordinaryTimeout;
    const childArgs = [...args, '--game-dir', root];
    if (script === ENGINE_CLI) {
      const gate = opts.onEngineInvoke?.([...childArgs]);
      if (gate && typeof gate.then === 'function') {
        await gate;
        // A suspended preflight must not outlive shutdown. Already-owned atomic
        // transitions, however, must finish their engine mutation and publication.
        if (stopRequested && !atomicTransition) assertNotStopping();
      }
    }
    if (script === coachCliPath) opts.onCoachInvoke?.([...childArgs]);
    return new Promise((resolve, reject) => {
      const argv = [script, ...childArgs];
      const child = execFile(process.execPath, argv, childSpawnOptions({
        encoding: 'utf8',
        timeout,
        maxBuffer: 4 * 1024 * 1024,
      }), (error, stdout, stderr) => {
        activeChildren.delete(child);
        let envelope = null;
        try { envelope = JSON.parse(String(stdout).trim()); } catch { /* classified below */ }
        if (error || envelope?.ok === false) {
          if (
            deadlineNs !== null
            && (envelope?.code === 'DEADLINE_EXPIRED'
              || (deadlineLimited && (error?.code === 'ETIMEDOUT' || error?.killed === true)))
          ) {
            reject(deadlineError());
            return;
          }
          reject(codedError(
            envelope?.code ?? error?.code ?? 'CHILD_FAILED',
            envelope?.message ?? String(stderr).trim() ?? '자식 프로세스가 실패했습니다.',
            { cause: error, envelope, ...(script === coachCliPath ? { childCommand: args[0] } : {}) },
          ));
          return;
        }
        if (!envelope || envelope.ok !== true) {
          reject(codedError(
            'BAD_CHILD_OUTPUT',
            `${path.basename(script)} 출력이 JSON 성공 envelope가 아닙니다.`,
            { details: buildBadChildOutputDetails({ script, exitCode: child.exitCode, signal: child.signalCode, stdout, stderr }) },
          ));
          return;
        }
        if (deadlineNs !== null && remainingMsUntil(deadlineNs) <= 0) {
          reject(deadlineError());
          return;
        }
        resolve(envelope);
      });
      activeChildren.add(child);
    });
  };

  const assertHintEngine = async supervisor => {
    let caps;
    try { caps=await runJsonChild(ENGINE_CLI,['capabilities'],supervisor); }
    catch(error) {
      if (isFatalRuntimeFailure(error) || error.code === 'STOPPING' || error.code === 'FINALIZATION_RESULT_WAIT_CUTOFF') throw error;
      throw codedError('HINT_CAPABILITY_UNAVAILABLE','engine hint capability unavailable',{cause:error});
    }
    if (caps.preActionHints!==1 || caps.hintContractVersion!==1) throw codedError('HINT_CAPABILITY_UNAVAILABLE','engine hint capability missing');
  };
  const runCli = async (args, supervisor) => {
    const contract=readJsonOptional(engineStatePath,'ENGINE_STATE')?.config?.hintContractVersion;
    if ((contract===1 && ['step','apply','new-hand','end','hint-expose','resume-check'].includes(args[0]))
      || (args[0]==='init' && args.includes('--hints'))) await assertHintEngine(supervisor);
    return runJsonChild(ENGINE_CLI,args[0]==='resume-check' && lockRoot!==root ? [...args,'--lock-dir',lockRoot] : args,supervisor);
  };
  const runCoach = (args, supervisor) => runJsonChild(coachCliPath, args, supervisor);
  const resultWaitSupervisor = () => (
    finalizeResultWaitCutoffNs === null
      ? undefined
      : {
          deadlineNs: finalizeResultWaitCutoffNs,
          deadlineError: finalizationResultWaitCutoffError,
        }
  );
  const runCliBeforeResultCutoff = (args) => runCli(args, resultWaitSupervisor());
  const runCoachBeforeResultCutoff = (args) => runCoach(args, resultWaitSupervisor());
  // #192 I4: test seam for wherever the loop spawns the publish CLI — defaults to the real
  // tools/publish.js path.
  const publishCliPath = opts.publishCliPath ?? PUBLISH_CLI;
  // The recorded attempt, read by this process only through the bounded, preinspected,
  // non-blocking reader (tools/rejection-audit.js): a FIFO without a writer, a link, a hard
  // link or an oversize entry can never block the event loop and never reads as absent. Null
  // when truly absent; a syntax-invalid file keeps the publisher's BAD_ATTEMPT classification
  // (BAD_PUBLISH_ATTEMPT with a SyntaxError cause); anything unsafe is a closed failure.
  const readRecordedAttemptJson = () => {
    let read;
    try {
      read = readRecordedAttempt(root);
    } catch (error) {
      throw codedError('REJECTION_EVIDENCE_UNAVAILABLE', '기록된 게시 시도를 안전하게 읽지 못했습니다.', { cause: error });
    }
    if (read.absent) return null;
    try {
      return JSON.parse(read.raw);
    } catch (error) {
      throw codedError('BAD_PUBLISH_ATTEMPT', 'PUBLISH_ATTEMPT을 읽을 수 없습니다.', { cause: error });
    }
  };

  const spawnPublish = (args) => {
    // After the cutoff every publication must carry the single finalization deadline:
    // publish.js refuses new play-time bodies once `noNewPlayTimePublishers` is set, and
    // the deadline is what bounds the residual drain to the remaining budget.
    const deadlined = publishDeadlineNs !== null && !args.includes('--deadline-monotonic-ns')
      ? [...args, '--deadline-monotonic-ns', String(publishDeadlineNs)]
      : args;
    opts.onPublishInvoke?.([...deadlined]);
    return runJsonChild(publishCliPath, deadlined);
  };

  // #292: whether a recorded attempt's coach item has left the queue for good — sealed as
  // exactly that item, or withheld — so that the publisher's removing it unsent is its
  // resolution, not a failure.
  const coachAttemptSettled = (record) => {
    const item = record?.coachAuthority;
    if (!isCoachOnlyAttempt(record) || !isBoundCoachNote(record.body.coach[0], item)) return false;
    const auth = readCoachAuthority();
    const seal = auth?.publishedSeals?.[String(item.handNo)];
    if (seal?.queueId === item.queueId && seal.payloadSha256 === item.payloadSha256) return true;
    return (auth?.withheldPublications ?? []).some((row) => row.queueId === item.queueId && row.handNo === item.handNo
      && row.payloadSha256 === item.payloadSha256 && row.exactEnvelopePath === item.exactEnvelopePath);
  };

  // A resend bound to the exact record captured (its body digest and game epoch): the publisher
  // refuses any other record unsent and untouched (ATTEMPT_CHANGED).
  const boundToRecord = (args, record) => (args.includes('--expect-attempt-sha256')
    ? args
    : [...args, '--expect-attempt-sha256', sha256Text(JSON.stringify(record?.body ?? null)),
      '--expect-game-epoch', String(record?.expectedGameEpoch)]);

  // Removes a settled recorded attempt through the publisher, bound to that record, and checks
  // that it is gone: the publisher ignores a failed unlink. The result names the record removed,
  // so a resend bound to it (executePublishUnlocked) knows its own body was the one resolved.
  const discardSettledAttempt = async (args, record) => {
    const bodySha256 = sha256Text(JSON.stringify(record?.body ?? null));
    try {
      return await spawnPublish(boundToRecord(args, record));
    } catch (error) {
      if (error.code !== 'STALE_COACH_AUTHORITY' && error.code !== 'NO_ATTEMPT') throw error;
      const left = readRecordedAttemptJson();
      if (left && sha256Text(JSON.stringify(left.body ?? null)) === bodySha256) {
        throw codedError('STALE_ATTEMPT_REMAINS', '정리한 코치 게시 시도가 아직 남아 있습니다.');
      }
      return { ok: true, applied: false, discarded: true, bodySha256, publishId: record?.body?.publishId };
    }
  };

  // #292: a coach note accepted under an earlier rule may be refused by the current one, and
  // its body, resent, would hold every later publication. Each coach note about to be sent —
  // a queued envelope or a recorded attempt's body — is judged here first, on the loop's own
  // material and by the relay's own rule, so no relay answer decides anything. A note that
  // cannot be judged is not sent and nothing changes. A refused one is never sent: the coach
  // control withholds its queue item (identity and any recorded attempt kept as evidence, the
  // envelope left on disk) and queues the hand's unavailable note in its place. A recorded
  // attempt of the withheld note is then stale, and the publisher removes exactly that record
  // unsent; a queued envelope is replaced by its successor. Returns null when the body goes
  // out as it is.
  // #310: the claim rule a fresh note is held to (validateCoachNote) can change between versions
  // too. The relay applies it to decision strings only (refusing the body), never to the text, so
  // this gate is the one place that holds the text to it. A fresh note loses only its refused
  // sentences; a queued one is a stored, proof-bound body that is never rewritten, so a refused
  // one is withheld whole for the hand's unavailable note. The participant-card rule decides
  // first; a note both refuse is withheld as FORBIDDEN_LITERAL.
  const withheldCoachPublication = async (args, { replaying, record, envelope }) => {
    const body = replaying ? record?.body : envelope;
    const notes = Array.isArray(body?.coach) ? body.coach : [];
    if (!notes.length) return null;
    const verdicts = notes.map((note) => coachHostTextVerdict(note));
    if (verdicts.includes('FORBIDDEN_LITERAL_UNAVAILABLE')) {
      throw codedError('FORBIDDEN_LITERAL_UNAVAILABLE', '코치 노트의 참가자 카드 판정 자료를 읽지 못해 게시하지 않았습니다.');
    }
    let reason = null;
    if (verdicts.includes('FORBIDDEN_LITERAL')) reason = 'FORBIDDEN_LITERAL';
    else if (notes.some((note) => !coachNoteClaimAllowed(note))) reason = 'REFERENCE_AUTHORITY_CLAIM';
    if (!reason) return null;
    const authority = replaying ? record?.coachAuthority : envelope?.coachAuthority;
    const handNo = notes[0]?.handNo;
    // The note judged must be the queue item's own, and the body carry nothing else: exactly
    // the proof-bearing form of that item (isBoundCoachNote), so every string judged is one its
    // digest covers. Anything else withholds nothing and is not sent: a claim the gate below
    // refuses as before (REFERENCE_AUTHORITY_CLAIM).
    const coachOnly = replaying
      ? isCoachOnlyAttempt(record)
      : Object.keys(envelope ?? {}).every((key) => key === 'coach' || key === 'coachAuthority');
    if (!coachOnly || notes.length !== 1 || typeof authority?.exactEnvelopePath !== 'string'
      || !isBoundCoachNote(notes[0], authority)) {
      if (reason === 'REFERENCE_AUTHORITY_CLAIM') return null;
      throw codedError('COACH_WITHHOLD_UNBOUND', '다른 참가자의 카드를 인용한 코치 노트가 큐 항목에 묶여 있지 않아 게시하지 않았습니다.');
    }
    // Only the queue item the body was made for. A body the queue has already moved past is
    // the publisher's to discard as stale — unless it was a withholding that moved it, which
    // a stop may have interrupted before the attempt was removed. A claim the gate below refuses
    // stays refused, stale or not: within a game an item leaves the queue only sealed or withheld
    // (coachAttemptSettled), and a body handed on unchecked could be another one by the time the
    // publisher reads its record.
    const auth = readCoachAuthority();
    const current = auth?.publishQueue?.[String(handNo)]?.queueId === authority.queueId;
    const withheld = (auth?.withheldPublications ?? []).some((row) => row.queueId === authority.queueId);
    if (!current && !withheld) return null;
    const out = await runCoach([
      'withhold-queued',
      '--hand', String(handNo),
      '--queue-id', authority.queueId,
      '--payload-sha256', String(authority.payloadSha256),
      '--envelope-path', authority.exactEnvelopePath,
      '--reason', reason,
      '--snapshot-file', coachSnapshotPath,
      ...(replaying ? ['--attempt-body-sha256', sha256Text(JSON.stringify(record?.body ?? null))] : []),
    ]);
    log('coach-publish-withheld', { handNo, outcome: out?.outcome ?? 'UNKNOWN', reason, retry: replaying });
    // The recorded attempt now names a queue item that is no longer queued.
    if (replaying) return { result: { ...(await discardSettledAttempt(args, record)), withheld: true } };
    const next = readCoachAuthority()?.publishQueue?.[String(handNo)];
    // Sealed already (the snapshot proved an earlier publication): nothing is left to send.
    if (!next) return { result: { ok: true, applied: false, withheld: true } };
    if (out?.replacementQueueId && next.queueId !== out.replacementQueueId) {
      throw codedError('COACH_WITHHOLD_UNSETTLED', `핸드 ${handNo} 보류 뒤 큐 항목이 대체 노트가 아닙니다.`);
    }
    const from = args.indexOf('--from');
    const replaced = [...args];
    replaced[from + 1] = next.exactEnvelopePath;
    return { args: replaced, envelope: readJsonOptional(next.exactEnvelopePath, 'PUBLISH_ENVELOPE') };
  };

  const runPublish = async (args) => {
    // Replayed bodies and queued/fallback envelopes cross the same output boundary.
    const from = args.indexOf('--from');
    const replaying = args.includes('--retry') || args.includes('--retire-rejected');
    let record = null;
    let envelope;
    try {
      if (replaying) {
        record = readRecordedAttemptJson();
        envelope = record?.body;
      } else {
        envelope = from >= 0 ? readJsonOptional(args[from + 1], 'PUBLISH_ENVELOPE') : null;
      }
    } catch (error) {
      // The publisher owns malformed-attempt rejection and its BAD_ATTEMPT code
      // drives the existing bounded recovery matrix. A syntax-invalid JSON file
      // has no publishable feedback; let that parser reject it, without bypassing
      // claim validation for a readable replay or swallowing I/O failures.
      if (!replaying || error.code !== 'BAD_PUBLISH_ATTEMPT'
        || !(error.cause instanceof SyntaxError)) throw error;
    }
    // #292: a resend bound to a record its caller captured judges and changes nothing for any
    // other record. The publisher, which holds the binding, refuses that one unsent under its
    // lock (ATTEMPT_CHANGED); an absent record is its to answer too (NO_ATTEMPT). A retirement
    // keeps its own binding checks (#274).
    const expected = args.indexOf('--expect-attempt-sha256');
    const retiring = args.includes('--retire-rejected');
    if (replaying && record && expected >= 0 && !retiring) {
      const epochAt = args.indexOf('--expect-game-epoch');
      if (sha256Text(JSON.stringify(record.body ?? null)) !== args[expected + 1]
        || epochAt < 0 || record.expectedGameEpoch !== args[epochAt + 1]) {
        return spawnPublish(args);
      }
    }
    // #292: a recorded coach attempt whose item has left the queue for good — sealed once the
    // snapshot proved an answer that was lost, or withheld — is not resent: the publisher
    // removes exactly that record unsent, which resolves it for the caller.
    // A retirement concerns an annotation-only record bound by the publisher: nothing is judged
    // or changed on its account, whatever the slot holds by then.
    if (replaying && !retiring && coachAttemptSettled(record)) {
      return discardSettledAttempt(args, record);
    }
    const withheld = retiring ? null : await withheldCoachPublication(args, { replaying, record, envelope });
    if (withheld?.result) return withheld.result;
    if (withheld) {
      args = withheld.args;
      envelope = withheld.envelope;
    }
    // #310: a coach note is judged on its text and its decision strings (the relay refuses the
    // latter itself, after the body is recorded); a review on its text.
    const notes = Array.isArray(envelope?.coach) ? envelope.coach : [];
    if (notes.some((note) => !coachNoteClaimAllowed(note)) || !coachingClaimAllowed(envelope?.review)) {
      throw codedError('REFERENCE_AUTHORITY_CLAIM', '게시할 피드백에 근거 범위를 벗어난 표현이 있습니다.');
    }
    return spawnPublish(args);
  };

  const serverHealthy = async (port, { stopAware = false } = {}) => {
    if (!Number.isInteger(port) || port < 1) return false;
    const call = boundedRelayCall(assertAndBoundFinalizationMs(localHttpProbeMs), { reason: relayCallAborted });
    try {
      const response = await call.settle(fetch(`http://127.0.0.1:${port}/api/health`, { signal: call.signal }));
      if (stopAware) assertNotStopping();
      const body = await call.settle(response.json());
      if (stopAware) assertNotStopping();
      return response.ok && body.ok === true;
    } catch (error) {
      if (error.code === 'STOPPING') throw error;
      return false;
    } finally {
      call.release();
    }
  };

  const listenerOwnedBy = async (pid, port) => {
    try {
      return await listenerOwnedByFn(pid, port, { timeoutMs: assertAndBoundFinalizationMs(osVerifyMs) });
    } catch (error) {
      if (error?.code === 'SERVER_LISTENER_UNAVAILABLE') {
        throw codedError('SERVER_LISTENER_UNAVAILABLE', error.message, { cause: error });
      }
      throw codedError('SERVER_LISTENER_UNAVAILABLE', 'pid↔port OS 검증을 완료할 수 없습니다.', { cause: error });
    }
  };

  const assertAuthenticatedServer = async (port, sessionToken, { stopAware = false } = {}) => {
    const requestSnapshot = async (token) => {
      const call = boundedRelayCall(assertAndBoundFinalizationMs(localHttpProbeMs), { reason: relayCallAborted });
      try {
        const response = await call.settle(fetch(
          `http://127.0.0.1:${port}/api/snapshot?token=${encodeURIComponent(token)}`,
          { signal: call.signal, headers: { 'x-loop-probe': '1' } },
        ));
        let body = null;
        try { body = await call.settle(response.json()); } catch { /* validated by caller */ }
        return { response, body };
      } finally {
        call.release();
      }
    };
    try {
      const challenge = `SIDECAR_AUTH_CHALLENGE_${randomBytes(24).toString('hex')}`;
      const denied = await requestSnapshot(challenge);
      if (stopAware) assertNotStopping();
      if (denied.response.status !== 401 || denied.body?.code !== 'UNAUTHORIZED') {
        throw codedError('SERVER_AUTH_FAILED', '서버가 fresh wrong-token challenge를 거부하지 않았습니다.');
      }
      const { response, body: snapshot } = await requestSnapshot(sessionToken);
      if (stopAware) assertNotStopping();
      if (!response.ok) throw codedError('SERVER_AUTH_FAILED', '서버 token 인증 probe가 거부됐습니다.');
      if (
        !snapshot
        || typeof snapshot !== 'object'
        || !Number.isInteger(snapshot.revision)
        || !Object.hasOwn(snapshot, 'view')
        || !Array.isArray(snapshot.log)
        || !Array.isArray(snapshot.coach)
      ) {
        throw codedError('SERVER_AUTH_FAILED', '서버 token 인증 응답이 relay snapshot 계약과 다릅니다.');
      }
      return snapshot;
    } catch (error) {
      if (error.code === 'STOPPING') throw error;
      if (error.code === 'SERVER_AUTH_FAILED') throw error;
      throw codedError('SERVER_AUTH_UNAVAILABLE', '서버 token 인증 probe를 완료할 수 없습니다.', { cause: error });
    }
  };

  const assertServerBinding = async ({ serverPid: pid, port, sessionToken }, { stopAware = false } = {}) => {
    let ownsListener;
    try {
      ownsListener = await listenerOwnedBy(pid, port);
      if (stopAware) assertNotStopping();
    } catch (error) {
      throw error;
    }
    if (!ownsListener) {
      throw codedError('SERVER_LISTENER_MISMATCH', 'lock.serverPid가 lock.port listener를 소유하지 않습니다.');
    }
    const snapshot = await assertAuthenticatedServer(port, sessionToken, { stopAware });
    if (stopAware) assertNotStopping();
    return snapshot;
  };

  const ensureStudyForOwner = async () => {
    if (!ownsStore) return null;
    assertNotStopping();
    if (!lockHandle) throw codedError('PARENT_IDENTITY_MISMATCH', 'store loop ownership가 없습니다.');
    const pending = ensureStudyService(storeDir, {
      parentIdentity: { pid: lockHandle.pid, startTime: lockHandle.startTime },
    });
    studyPromise = pending;
    try {
      let service;
      try { service = await pending; } catch (error) { throw studyRefusal(error, lockHandle, storeDir, { committed: true }); }
      assertNotStopping();
      return service;
    } finally {
      if (studyPromise === pending) studyPromise = null;
    }
  };

  const matchesStoreRelay = async ({ port, sessionToken }, snapshot, study, { stopAware }) => {
    if (!study && !managed) return true;
    const call = boundedRelayCall(assertAndBoundFinalizationMs(localHttpProbeMs), { reason: relayCallTimedOut });
    try {
      const response = await call.settle(fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { 'x-session-token': sessionToken },
        signal: call.signal,
      }));
      if (stopAware) assertNotStopping();
      let health = null;
      try { health = await call.settle(response.json()); } catch { /* incompatible owned relay */ }
      if (stopAware) assertNotStopping();
      return relayHealthCompatible(health, {
        responseOk: response.ok, managed, study, snapshotStudyUrl: snapshot.studyUrl, hints: opts.hints,
      });
    } finally {
      call.release();
    }
  };

  const identityStillAlive = (pid, startTime, { owned = false } = {}) => {
    if (!processAlive(pid)) return false;
    const current = owned ? ownedStartTimeOf(pid) : serverStartTimeOf(pid);
    if (current === null) {
      throw codedError('IDENTITY_UNAVAILABLE', `pid ${pid} startTime을 재검증할 수 없습니다.`);
    }
    return current === startTime;
  };

  // #257 D3: on Windows a recorded `win32-v1` identity is checked and terminated through one
  // process handle (#255 S2), so the pid cannot be reused between the creation-time check and
  // TerminateProcess — which an observation followed by `process.kill(pid)` cannot promise.
  // Used only where `processTerminator` exists (Windows without an injected `signalProcess`);
  // SIGTERM and SIGKILL are both TerminateProcess there. Returns like `sendSignal`: true when
  // terminated, false when the process was already gone. A finalization-bound stop starts the
  // terminator only with at least a whole second left.
  const recordedTerminates = (identity) => Boolean(processTerminator)
    && typeof identity?.startTime === 'string' && identity.startTime.startsWith('win32-v1:');
  const terminateRecorded = (pid, startTime, codes, { boundToFinalizationDeadline = false } = {}) => {
    const options = recordedTerminatorOptions(boundToFinalizationDeadline ? finalizationDeadlineNs : null, monotonicNs);
    if (options === null) throw codedError(codes.unconfirmed, `pid ${pid} 종료를 확인할 시간이 남지 않았습니다.`);
    const outcome = processTerminator(pid, startTime, options);
    if (outcome === 'terminated') return true;
    if (outcome === 'absent') return false;
    if (outcome === 'replaced') throw codedError(codes.mismatch, `pid ${pid}가 다른 프로세스로 재사용되어 종료하지 않습니다.`);
    throw codedError(codes.signalFailed, `pid ${pid} 종료를 확인하지 못했습니다.`);
  };
  const LOOP_TERMINATE_CODES = { mismatch: 'LOOP_IDENTITY_MISMATCH', signalFailed: 'LOOP_SIGNAL_FAILED', unconfirmed: 'LOOP_ALIVE' };
  const SERVER_TERMINATE_CODES = { mismatch: 'SERVER_IDENTITY_MISMATCH', signalFailed: 'SERVER_SIGNAL_FAILED', unconfirmed: 'SERVER_STOP_UNCONFIRMED' };

  const sendSignal = (pid, signal, code) => {
    try {
      signalProcess(pid, signal);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw codedError(code, `pid ${pid}에 ${signal} 전송을 완료하지 못했습니다.`, { cause: error });
    }
  };

  const waitForIdentityDeath = async (pid, startTime, timeoutMs, {
    unavailableCode,
    unavailableSite = null,
    mismatchCode,
    label,
    owned = false,
  }) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!processAlive(pid)) return true;
      const current = owned ? ownedStartTimeOf(pid) : serverStartTimeOf(pid);
      if (current === null) {
        // 종료 직후 kill(0)은 아직 성공하지만 ps identity가 먼저 사라지는
        // 짧은 전이 창이 있다. unknown을 사망으로 승격하지 않고 deadline까지 재확인한다.
        await sleep(pollMs);
        continue;
      }
      if (current !== startTime) {
        // pid 재사용은 원래 대상의 사망 증거가 아니다. 새 프로세스를
        // 살려 둔 채 아카이브나 추가 시그널로 진행하지 않는다.
        throw codedError(mismatchCode, `${label} pid가 다른 프로세스로 재사용됐습니다.`);
      }
      await sleep(pollMs);
    }
    if (!processAlive(pid)) return true;
    const current = owned ? ownedStartTimeOf(pid) : serverStartTimeOf(pid);
    if (current === null) {
      const message = `${label} pid identity를 재검증할 수 없습니다.`;
      throw unavailableSite ? serverIdentityUnavailable(unavailableSite, message, pid) : codedError(unavailableCode, message);
    }
    if (current !== startTime) {
      throw codedError(mismatchCode, `${label} pid가 다른 프로세스로 재사용됐습니다.`);
    }
    return false;
  };

  const assertSameLoopOwner = (expected) => {
    const current = readOwnedLock(lockRoot, LOOP_LOCK, { processStartTime: startTimeOf });
    if (
      current?.status !== 'alive'
      || current.pid !== expected.pid
      || current.startTime !== expected.startTime
    ) {
      throw codedError('LOOP_IDENTITY_CHANGED', '정지 대상 loop identity가 바뀌어 시그널을 보내지 않습니다.');
    }
    return current;
  };

  const stopExistingLoopForForce = async (owner) => {
    const expected = { pid: owner.pid, startTime: owner.startTime };
    const signalLoopOwner = (signal) => {
      assertSameLoopOwner(expected);
      if (recordedTerminates(expected)) return terminateRecorded(expected.pid, expected.startTime, LOOP_TERMINATE_CODES);
      // lock 동일성 검사 직후 startTime을 한 번 더 맞춘 뒤 동기적으로 시그널한다.
      if (!identityStillAlive(expected.pid, expected.startTime, { owned: true })) {
        throw codedError('LOOP_IDENTITY_MISMATCH', '정지 대상 loop pid identity가 바뀌었습니다.');
      }
      return sendSignal(expected.pid, signal, 'LOOP_SIGNAL_FAILED');
    };
    signalLoopOwner('SIGTERM');
    if (await waitForIdentityDeath(expected.pid, expected.startTime, forceStopMs, {
      unavailableCode: 'LOOP_IDENTITY_UNAVAILABLE',
      mismatchCode: 'LOOP_IDENTITY_MISMATCH',
      label: 'loop',
      owned: true,
    })) return;
    // KILL 직전에도 lock pid+startTime이 같은 소유자를 가리킬 때만 신호한다.
    signalLoopOwner('SIGKILL');
    if (!await waitForIdentityDeath(expected.pid, expected.startTime, forceKillMs, {
      unavailableCode: 'LOOP_IDENTITY_UNAVAILABLE',
      mismatchCode: 'LOOP_IDENTITY_MISMATCH',
      label: 'loop',
      owned: true,
    })) {
      throw codedError('LOOP_ALIVE', '기존 게임 루프 종료를 확인하지 못해 아카이브하지 않습니다.');
    }
  };

  const assertSameForceServer = async (expected) => {
    const current = readServerLock();
    const changed = serverLockChangeOf(expected, current);
    if (changed) {
      throw serverIdentityChanged('force-lock-before-signal', '정지 대상 server lock이 바뀌어 시그널을 보내지 않습니다.', { changed });
    }
    if (!identityStillAlive(expected.serverPid, expected.startTime)) {
      throw codedError('SERVER_IDENTITY_MISMATCH', '정지 대상 server pid가 재사용되어 시그널을 보내지 않습니다.');
    }
    await assertServerBinding(current);
  };

  const signalSameForceServer = (expected, signal) => {
    const current = readServerLock();
    const changed = serverLockChangeOf(expected, current);
    if (changed) {
      throw serverIdentityChanged('force-lock-at-signal', '시그널 직전 server lock이 바뀌었습니다.', { changed });
    }
    if (recordedTerminates(expected)) return terminateRecorded(expected.serverPid, expected.startTime, SERVER_TERMINATE_CODES);
    // listener/token 검증은 await를 포함하므로, 그 뒤 신호 직전에
    // pid+startTime을 다시 맞춰 async 간격에서의 pid 재사용을 차단한다.
    if (!identityStillAlive(expected.serverPid, expected.startTime)) {
      throw codedError('SERVER_IDENTITY_MISMATCH', '정지 대상 server pid가 재사용됐습니다.');
    }
    return sendSignal(expected.serverPid, signal, 'SERVER_SIGNAL_FAILED');
  };

  // #265 B: a lock's pid is its recorded relay unless a start time fixed at creation proves
  // the pid reused (`relayMayBeAlive`); then the lock is stale and no signal goes to that pid.
  // #395: the same verdict with what it sampled — whether the pid answered (`alive`) and, if it read one, the
  // start time it read (`read`, with `observed`) — so a check that fails on it reports what it saw.
  const recordedRelayCheck = (lock) => {
    const seen = { read: false };
    const mayBeAlive = relayMayBeAlive(lock, {
      alive: (pid) => (seen.alive = processAlive(pid)),
      startTimeOf: (pid) => { seen.read = true; return (seen.observed = serverStartTimeOf(pid)); },
    });
    return { mayBeAlive, ...seen };
  };
  const recordedRelayAlive = (lock) => recordedRelayCheck(lock).mayBeAlive;
  // #395: the check before the lock of a relay already proved gone (`goneBy`, one of the four closed reasons — each a
  // proof that the recorded relay ended: its pid did not answer, or answered as a process created at another time, or the
  // relay's stop returned) is retired. The relay does not come back, and the lock is pinned to the bytes the first check
  // judged, so this check cannot contradict that proof by failing to read: a pid that answers while its start time cannot
  // be read (its new holder is exiting) no longer makes the relay "possibly alive". Only that: the recorded start time
  // read again, a start time of another kind or one that is not an owned reading, a lock whose record is not an owned
  // start time (nothing is read), and a check without a proof are judged as before. It only lets the lock be retired —
  // it adopts nothing and signals nothing — and the absorbed transition is counted in one closed event.
  const recheckGoneRelay = (lock, { site, goneBy }) => {
    const check = recordedRelayCheck(lock);
    if (!check.mayBeAlive || !goneBy || !check.alive || !validOwnedIdentity(lock.serverStartTime)
      || !check.read || check.observed != null) return check;
    recordServerIdentityAbsorbed(site, goneBy, lock.serverPid);
    return { ...check, mayBeAlive: false };
  };
  // The start time of a recorded relay, or null once the pid stops answering (it is gone). `unknown`
  // means it still answered with no readable start time when the re-check ran out.
  // A stop or an expired finalization deadline ends it before every read (a Windows read is a
  // synchronous child, and relayMayBeAlive may just have made one); the callers check both again
  // before they retire or adopt anything.
  const recordedRelayStartTime = async (pid, { recovery = false, stopAware = true } = {}) => {
    const deadline = Date.now() + serverExitTransitionMs;
    for (;;) {
      if (recovery) d9Checkpoint('relay-identity-transition');
      else if (stopAware) assertNotStopping();
      const startTime = serverStartTimeOf(pid);
      if (startTime !== null) return { startTime };
      if (!processAlive(pid)) return { gone: true };
      if (Date.now() >= deadline) return { unknown: true };
      await sleep(recovery ? assertAndBoundFinalizationMs(pollMs) : pollMs);
    }
  };
  // `goneBy`: why the relay is proved gone (the first check's `reused`/`not-alive`, or `stopped` once its stop was confirmed).
  const removeStoppedForceServerLock = (expected, pin, goneBy) => {
    const current = assertPinnedServerLock(pin);
    const changed = serverLockChangeOf(expected, current);
    if (changed) {
      throw serverIdentityChanged('force-lock-after-stop-replaced', '종료 확인 후 server lock이 바뀌었습니다.', { changed });
    }
    if (recheckGoneRelay(current, { site: 'force-lock-after-stop', goneBy }).mayBeAlive) {
      if (expected.startTime !== undefined) {
        const currentStart = serverStartTimeOf(current.serverPid);
        if (currentStart === null) {
          throw serverIdentityUnavailable('force-lock-after-stop', '종료 후 server pid identity를 확인할 수 없습니다.', current.serverPid);
        }
        if (currentStart !== expected.startTime) {
          throw codedError('SERVER_IDENTITY_MISMATCH', '종료 후 server pid가 재사용되어 lock을 제거하지 않습니다.');
        }
      }
      throw codedError('SERVER_ALIVE', '기존 게임 서버가 살아 있어 lock을 제거하지 않습니다.');
    }
    retirePinnedServerLock(pin);
  };

  const stopRereadServerForForce = async () => {
    // Loop 사망 확인 뒤 lock.json을 새로 읽는다. loop가 종료 직전 교체한 서버가
    // 있더라도, force 시작 전에 보았던 낡은 pid가 아니라 이 identity만 대상이다.
    const pin = openServerLockPin();
    if (!pin) return;
    try {
      const lock = pin.lock;
      const first = recordedRelayCheck(lock);
      if (!first.mayBeAlive) {
        // 시그널 대상이 없는 stale lock도 처음 고정한 descriptor 자체만 retire한다.
        removeStoppedForceServerLock(lock, pin, first.alive ? 'reused' : 'not-alive');
        return;
      }
      const startTime = serverStartTimeOf(lock.serverPid);
      if (startTime === null) {
        throw serverIdentityUnavailable('force-start-time', 'force server startTime을 확인할 수 없습니다.', lock.serverPid);
      }
      const expected = { ...lock, startTime };
      await assertSameForceServer(expected);
      signalSameForceServer(expected, 'SIGTERM');
      if (await waitForIdentityDeath(expected.serverPid, expected.startTime, forceStopMs, {
        unavailableCode: 'SERVER_IDENTITY_UNAVAILABLE',
        unavailableSite: 'force-term-wait',
        mismatchCode: 'SERVER_IDENTITY_MISMATCH',
        label: 'server',
      })) {
        removeStoppedForceServerLock(expected, pin, 'stopped');
        return;
      }
      await assertSameForceServer(expected);
      signalSameForceServer(expected, 'SIGKILL');
      if (!await waitForIdentityDeath(expected.serverPid, expected.startTime, forceKillMs, {
        unavailableCode: 'SERVER_IDENTITY_UNAVAILABLE',
        unavailableSite: 'force-kill-wait',
        mismatchCode: 'SERVER_IDENTITY_MISMATCH',
        label: 'server',
      })) {
        throw codedError('SERVER_ALIVE', '기존 게임 서버 종료를 확인하지 못해 아카이브하지 않습니다.');
      }
      removeStoppedForceServerLock(expected, pin, 'stopped');
    } finally {
      closeServerLockPin(pin);
    }
  };

  const ensureServer = async (sessionToken, {
    port: desiredPort = requestedPort,
    pin: providedPin = null,
    stopAware = true,
    recovery = false,
  } = {}) => {
    if (stopAware) assertNotStopping();
    if (managed && !control) {
      control = createSessionControl(root, gameEpochOf(sessionToken), { startPaused: pauseRequested, gameId:path.basename(root), mustExist:recoveringControl && readLoopState()?.controlProtocolVersion===1 });
      writeLoopState({controlProtocolVersion:1});
    }
    if (!Number.isSafeInteger(desiredPort) || desiredPort < 0 || desiredPort > 65_535) {
      throw codedError('BAD_SERVER_PORT', `서버 재기동 port가 올바르지 않습니다: ${desiredPort}`);
    }
    const study = ownsStore ? await ensureStudyForOwner() : null;
    if (recovery) d9Checkpoint('after-study-ensure');
    let pin = providedPin ?? openServerLockPin();
    try {
      const existing = pin?.lock ?? null;
      if (existing) {
        if (existing.sessionToken !== sessionToken || (existing.controlProtocolVersion ?? null) !== (managed ? 1 : null)) {
          throw codedError('SERVER_LOCK_MISMATCH', '기존 server lock의 sessionToken이 현재 게임과 다릅니다.');
        }
        const first = recordedRelayCheck(existing);
        // #395: why this relay was found gone, reported if the re-check before its lock is retired fails.
        let goneBy = first.mayBeAlive ? null : first.alive ? 'reused' : 'not-alive';
        const recorded = first.mayBeAlive
          ? await recordedRelayStartTime(existing.serverPid, { recovery, stopAware })
          : { gone: true };
        if (recorded.unknown) {
          throw serverIdentityUnavailable('reuse-start-time', '재사용 서버 startTime을 확인할 수 없습니다.', existing.serverPid);
        }
        goneBy ??= recorded.gone ? 'unreadable-then-gone' : null;
        if (!recorded.gone) {
          const { startTime } = recorded;
          await assertServerBinding(existing, { stopAware });
          if (stopAware) assertNotStopping();
          const confirmed = assertPinnedServerLock(pin);
          const lockChanged = serverLockChangeOf(existing, confirmed, sessionToken);
          const confirmedStart = lockChanged ? undefined : serverStartTimeOf(existing.serverPid);
          if (lockChanged || confirmedStart !== startTime) {
            throw serverIdentityChanged('adopt-lock-confirm', '재사용 서버 identity가 adoption 중 바뀌었습니다.', lockChanged
              ? { changed: lockChanged }
              : { changed: 'start', start: { recorded: startTime, observed: confirmedStart } }, existing.serverPid);
          }
          const snapshot = await assertServerBinding(confirmed, { stopAware });
          if (stopAware) assertNotStopping();
          const boundStart = serverStartTimeOf(existing.serverPid);
          if (boundStart !== startTime) {
            throw serverIdentityChanged('adopt-after-binding', '재사용 서버 identity가 binding 재검증 뒤 바뀌었습니다.',
              { start: { recorded: startTime, observed: boundStart } }, existing.serverPid);
          }
          const compatible = study || managed ? await matchesStoreRelay(confirmed, snapshot, study, { stopAware }) : true;
          if (study || managed) {
            assertPinnedServerLock(pin);
            const capableStart = serverStartTimeOf(existing.serverPid);
            if (capableStart !== startTime) {
              throw serverIdentityChanged('adopt-after-capability', 'store relay identity가 capability 검증 중 바뀌었습니다.',
                { start: { recorded: startTime, observed: capableStart } }, existing.serverPid);
            }
          }
          serverChild = serverChild?.pid === existing.serverPid ? serverChild : null;
          serverPid = existing.serverPid;
          serverIdentity = { pid: existing.serverPid, startTime };
          serverBindingVerified = { pid: existing.serverPid, startTime, port: confirmed.port, sessionToken: confirmed.sessionToken };
          serverAdopted = serverChild === null;
          serverStartupIdentityMissing = false;
          if (compatible) return existing.port;
          // Ownership/authentication is already proved. Retire only this pinned
          // relay when it lacks receipts or the current service capability URL.
          await stopServer({ boundToFinalizationDeadline: recovery });
          // The stop of this incompatible relay returned (it may have exited before it was signalled).
          goneBy = 'stopped';
          if (recovery) d9Checkpoint('after-incompatible-relay-stop');
          else if (stopAware) assertNotStopping();
          log('server-capability-replaced', { pid: existing.serverPid });
        }

        const confirmed = assertPinnedServerLock(pin);
        const second = recheckGoneRelay(confirmed, { site: 'retire-relay-alive', goneBy });
        if (second.mayBeAlive) {
          throw serverIdentityChanged('retire-relay-alive', '죽은 server pid가 확인 중 다시 살아났습니다.',
            { goneBy, start: { recorded: confirmed.serverStartTime, ...(second.read ? { observed: second.observed } : {}) } },
            confirmed.serverPid);
        }
        if (recovery) d9Checkpoint('before-retire-existing');
        else if (stopAware) assertNotStopping();
        retirePinnedServerLock(pin);
      }

      if (recovery) d9Checkpoint('before-spawn');
      else if (stopAware) assertNotStopping();
      const argv = [
        SERVER_CLI,
        '--game-dir', root,
        '--port', String(desiredPort),
        '--token', sessionToken,
        ...(study ? ['--study-url', study.studyUrl] : []), ...(managed ? ['--control-protocol', '1'] : []),
      ];
      const child = spawn(process.execPath, argv, childSpawnOptions({
        cwd: ROOT,
        stdio: 'ignore',
      }));
      serverChild = child;
      serverPid = child.pid ?? null;
      serverAdopted = false;
      serverStartupIdentityMissing = false;
      serverIdentity = null; serverBindingVerified = null;
      let spawnError = null;
      child.once('error', (error) => { spawnError = error; });
      const spawnedStartTime = serverPid === null ? null : serverStartTimeOf(serverPid);
      if (spawnedStartTime === null) {
        // spawn handle은 이미 우리 소유다. identity를 세울 수 없는 자식은 첫 await 전에
        // 즉시 KILL+exit 확인한다. 확인 실패면 handle을 유지해 bootstrap catch의
        // requestStop이 같은 직접 자식을 다시 종료하고 확인하게 한다.
        serverStartupIdentityMissing = true;
        const unavailable = serverIdentityUnavailable('spawn-start-time', '새 server child startTime을 spawn 직후 확인할 수 없습니다.', serverPid);
        await terminateUnidentifiedDirectServerChild(500);
        throw unavailable;
      }
      serverIdentity = { pid: serverPid, startTime: spawnedStartTime };
      log('server-spawn', { pid: serverPid, requestedPort: desiredPort });

      const deadline = Date.now() + serverStartMs;
      while (Date.now() < deadline) {
        if (recovery) d9Checkpoint('startup-iteration');
        else if (stopAware) assertNotStopping();
        if (spawnError) throw codedError('SERVER_START_FAILED', spawnError.message, { cause: spawnError });
        if (child.exitCode !== null || child.signalCode !== null) {
          throw codedError('SERVER_START_FAILED', `서버 자식이 조기 종료했습니다: ${child.exitCode ?? child.signalCode}`);
        }
        const lock = readServerLock();
        if (
          lock?.serverPid === child.pid
          && lock.sessionToken === sessionToken
          && await serverHealthy(lock.port, { stopAware })
        ) {
          if (stopAware) assertNotStopping();
          serverPid = lock.serverPid;
          const startTime = serverStartTimeOf(lock.serverPid);
          if (startTime === null) {
            throw serverIdentityUnavailable('startup-start-time', '새 server child startTime을 확인할 수 없습니다.', lock.serverPid);
          }
          const pidChanged = serverIdentity?.pid !== lock.serverPid;
          if (pidChanged || serverIdentity.startTime !== startTime) {
            throw serverIdentityChanged('startup-start-time-changed', '새 server child identity가 startup 중 바뀌었습니다.',
              pidChanged
                ? { changed: 'pid' }
                : { changed: 'start', start: { recorded: serverIdentity.startTime, observed: startTime } }, lock.serverPid);
          }
          // Keep a fresh inode/bytes pin across listener, token and study URL
          // checks, then revalidate both the child and the pinned lock.
          if (pin) closeServerLockPin(pin);
          const startupRootOwner = createRelayRootOwner(root);
          pin = openServerLockPin();
          if (!pin) throw codedError('SERVER_LOCK_REPLACED', '새 server lock을 고정할 수 없습니다.');
          const pinned = assertPinnedServerLock(pin);
          if (pinned.serverPid !== child.pid || pinned.port !== lock.port || pinned.sessionToken !== sessionToken) {
            throw codedError('SERVER_LOCK_REPLACED', '새 server lock identity가 바뀌었습니다.');
          }
          const snapshot = await assertServerBinding(pinned, { stopAware });
          if (study && !await matchesStoreRelay(pinned, snapshot, study, { stopAware })) {
            throw codedError('SERVER_CAPABILITY_MISMATCH', '새 store relay의 학습 capability 연결이 올바르지 않습니다.');
          }
          if (stopAware) assertNotStopping();
          const confirmed = assertPinnedServerLock(pin);
          const childExited = child.exitCode !== null || child.signalCode !== null;
          const boundStart = childExited ? undefined : serverStartTimeOf(child.pid);
          if (childExited || boundStart !== spawnedStartTime) {
            throw serverIdentityChanged('startup-after-binding', '새 server child identity가 binding 뒤 바뀌었습니다.', childExited
              ? { changed: 'exited' }
              : { changed: 'start', start: { recorded: spawnedStartTime, observed: boundStart } }, child.pid);
          }
          closeServerLockPin(pin);
          pin = null;
          writeRelayJsonAtomic(startupRootOwner, 'lock.json', { ...confirmed, serverStartTime: spawnedStartTime });
          const merged = readServerLock();
          const mergeChanged = !merged ? 'absent'
            : merged.serverStartTime !== spawnedStartTime ? 'start'
              : merged.serverPid !== child.pid ? 'pid'
                : merged.port !== confirmed.port ? 'port'
                  : merged.sessionToken !== sessionToken ? 'token'
                    : null;
          if (mergeChanged) {
            throw serverIdentityChanged('startup-lock-merge', 'serverStartTime 병합이 서버 lock을 바꾸었습니다.', { changed: mergeChanged });
          }
          serverBindingVerified = { pid: child.pid, startTime: spawnedStartTime, port: merged.port, sessionToken };
          return merged.port;
        }
        await sleep(recovery ? assertAndBoundFinalizationMs(pollMs) : pollMs);
        if (recovery) d9Checkpoint('after-startup-sleep');
        else if (stopAware) assertNotStopping();
      }
      throw codedError('SERVER_START_TIMEOUT', '서버 health 확인 시간이 초과됐습니다.');
    } finally {
      // A lent pin is the caller's to close (a replacement above closed it already, and closing twice does nothing).
      // The one opened for a new relay is closed here.
      if (pin !== providedPin) closeServerLockPin(pin);
    }
  };

  // #192 I1/sJ4: what a coach-capable adapter (`oneshotStart`) declares about its disposal — 'none' (not coach-capable),
  // 'no-dispose', 'undeclared' (a `dispose` without `disposeConfirmsChildren === true`) or 'confirmed'. #395: a
  // disposal may leave the adapter unreadable; a declaration that cannot be read is 'undeclared', so the stop goes on
  // to end the other children (and record its failures) and the closure receipt is not written.
  const adapterClosureOf = (adapter) => {
    try {
      if (typeof adapter.oneshotStart !== 'function') return 'none';
      if (typeof adapter.dispose !== 'function') return 'no-dispose';
      return adapter.disposeConfirmsChildren === true ? 'confirmed' : 'undeclared';
    } catch { return 'undeclared'; }
  };
  const startAdapterDisposal = (adapter) => {
    if (!adapter || adapterDisposals.has(adapter)) return adapterDisposals.get(adapter) ?? Promise.resolve();
    let disposal;
    try {
      // createPlayerRuntime.dispose()는 호출 동기 구간에서 runtime을 영구 closed로 만든다.
      // stop 중 새로 등록된 adapter가 다음 probe child를 만들기 전에 이 호출을 시작한다.
      disposal = typeof adapter.dispose === 'function'
        ? Promise.resolve(adapter.dispose())
        : Promise.resolve();
    } catch (error) {
      disposal = Promise.reject(error);
    }
    // #273: a failed disposal (its child close unconfirmed) is shared with the rest of this
    // stop attempt, then forgotten when the attempt settles (see requestStop) so a retried
    // requestStop() asks the adapter again instead of replaying the old rejection.
    disposal.catch(() => { if (adapterDisposals.get(adapter) === disposal) failedAdapterDisposals.add(adapter); });
    adapterDisposals.set(adapter, disposal);
    return disposal;
  };

  const registerAdapter = (adapter) => {
    if (!adapter) return;
    adapters.add(adapter);
    if (stopRequested) startAdapterDisposal(adapter);
  };

  const invokeResolverWithCanary = async (need) => {
    const canaryAbsPath = path.join(root, `.runtime-canary-${randomUUID()}`);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(canaryAbsPath, `SIDECAR_CANARY_${randomBytes(24).toString('hex')}`);
    canaries.add(canaryAbsPath);
    try {
      return await Promise.resolve().then(() => resolver({
        need,
        canaryAbsPath,
        registerAdapter,
        lockRoot,
        onProbe: ({ tier, runtime, round, ok, elapsedMs, detail }) => {
          // 스냅샷 boot.probe는 닫힌 5필드다. 진단(#333)은 로그에만 싣는다.
          bootProbe = { tier, runtime, round, ok, elapsedMs };
          if (ok !== null) log('runtime-probe', { ...bootProbe, ...detail });
        },
      }));
    } finally {
      try { fs.unlinkSync(canaryAbsPath); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      canaries.delete(canaryAbsPath);
    }
  };

  const createCanaryAndResolve = async (need) => {
    if (resolverPromise) throw codedError('RESOLVER_OVERLAP', 'runtime resolver 호출이 중첩됐습니다.');
    const invocation = invokeResolverWithCanary(need);
    resolverPromise = invocation;
    try {
      const resolved = await invocation;
      assertNotStopping();
      return resolved;
    } finally {
      if (resolverPromise === invocation) resolverPromise = null;
    }
  };

  // R2 (design §11.2): a new policy/JEV game opens the table while the upper-model
  // probe runs. The probe, its merge into loop-state and adapter registration are
  // one owned promise in `resolverPromise`, so stop, pause and finalization wait
  // for all of it. Coach and explanation work wait for it before reading
  // `upperAdapter`; a result that lands after stop is dropped (its adapter still
  // closes through registerAdapter). Resume keeps the blocking probe: persisted
  // coach reclaim scans runtime processes and resumed descriptors are already
  // reserved, so neither may overlap a probe.
  const startUpperResolveInBackground = () => {
    if (resolverPromise) throw codedError('RESOLVER_OVERLAP', 'runtime resolver 호출이 중첩됐습니다.');
    const gameEpoch = readLoopState()?.gameEpoch ?? null;
    const sameLiveGame = () => {
      if (stopRequested) return false;
      try { return (readLoopState()?.gameEpoch ?? null) === gameEpoch; } catch { return false; }
    };
    const owned = (async () => {
      let resolved;
      try {
        resolved = await invokeResolverWithCanary('upper-only');
      } catch (error) {
        if (!sameLiveGame()) return;
        log('upper-resolve-error', { code: error.code ?? 'ERROR' });
        resolved = { player: null, upper: null, notices: [UPPER_UNAVAILABLE_NOTICE] };
      }
      if (!sameLiveGame()) {
        registerAdapter(resolved?.upper ?? null);
        return;
      }
      upperAdapter = resolved?.upper ?? null;
      upperResolved = true;
      registerAdapter(upperAdapter);
      const notices = Array.isArray(readLoopState()?.notices) ? [...readLoopState().notices] : [];
      for (const notice of Array.isArray(resolved?.notices) ? resolved.notices : []) {
        if (!notices.includes(notice)) notices.push(notice);
      }
      writeLoopState({ notices, upperRuntime: upperAdapter?.kind ?? null });
      log('upper-resolved', { upperRuntime: upperAdapter?.kind ?? null, upper: adapterModelLog(upperAdapter, 'upper') });
    })();
    const tracked = owned.finally(() => {
      if (resolverPromise === tracked) resolverPromise = null;
    });
    tracked.catch((error) => log('upper-resolve-merge-error', { code: error?.code ?? 'ERROR' }));
    resolverPromise = tracked;
  };

  const settleUpperResolution = async () => {
    const pending = resolverPromise;
    if (pending) {
      try { await pending; } catch { /* the owned promise logs and falls back */ }
    }
  };

  const selectAdapters = (resolved) => {
    playerAdapter = resolved.player ?? null;
    upperAdapter = resolved.upper ?? null;
    upperResolved = true;
    registerAdapter(playerAdapter);
    registerAdapter(upperAdapter);
    // 기동(시작·재개)마다 다시 푼 모델이다 — 재개 전후로 id가 달라질 수 있다.
    log('runtime-models', { player: adapterModelLog(playerAdapter, 'player'), upper: adapterModelLog(upperAdapter, 'upper') });
  };

  const haltNoPlayer = async (notices) => {
    writeLoopState({
      notices,
      halt: {
        code: 'NO_PLAYER_RUNTIME',
        message: '적격 플레이어 런타임이 없습니다.',
      },
    });
    throw codedError('NO_PLAYER_RUNTIME', '적격 플레이어 런타임이 없습니다.');
  };

  // #312: 모든 warmup이 호출별 기록을 남긴다. 시작·재개 warmup(deadline 없음)은 어댑터 기본 상한을 명시해 넘기고,
  // 같이 띄운 묶음을 `batch`로 싣는다. `timing`은 어댑터가 관측한 구간 시각(이벤트 이름·exit·close의 ms)뿐이다.
  const createPlayerSession = async (persona, createdAt, {
    deadlineAt = null,
    purpose = 'repair-warmup',
    onWarmupClosed = null,
    signal,
    batch = null,
  } = {}) => {
    const prompt = buildPlayerPrompt({ persona });
    const timeoutMs = deadlineAt === null ? WARMUP_TIMEOUT_MS : Math.ceil(deadlineAt - monotonicNow());
    if (deadlineAt !== null && timeoutMs <= 0) {
      throw codedError('TIMEOUT', `플레이어 ${persona.playerId} 세션 복구 예산이 만료됐습니다.`);
    }
    let result, code='RESPONSE_RECEIVED', timing=null;
    const started=monotonicNow();
    try { result = await playerAdapter.warmup({
      playerId: persona.playerId, prompt, signal, timeoutMs,
    }); timing=result?.timing??null; } catch(error) {code=error.code??'CLI_FAILED';timing=error?.timing??null;throw error;}
    finally {
      const pending = deadlineAt === null ? null : readLoopState()?.pendingDecision;
      log('player-call',{purpose,
        decisionId:pending?.decisionId??null,
        generation:pending?.generation??null,
        runtime:playerAdapter.kind,model:adapterModel(playerAdapter),
        timeoutMs,elapsedMs:Math.max(0,monotonicNow()-started),code,
        category:code==='RESPONSE_RECEIVED'?'response':playerFailureCategory(code),censored:code==='TIMEOUT',
        ...(batch ? { batch } : {}), timing});
    }
    if (!result || typeof result.sessionId !== 'string' || result.sessionId === '') {
      throw codedError('NO_SESSION', `플레이어 ${persona.playerId} 세션이 없습니다.`);
    }
    if (!isArgvSafeSessionId(result.sessionId)) {
      throw codedError('INVALID_SESSION_ID', `플레이어 ${persona.playerId} 세션 id 형식이 안전하지 않습니다.`);
    }
    const session = {
      runtime: playerAdapter.kind,
      sessionId: result.sessionId,
      createdAt,
      runtimeHomeId: result.runtimeHomeId ?? playerAdapter.runtimeHomeId ?? null,
    };
    if (typeof onWarmupClosed === 'function') await onWarmupClosed(session.sessionId);
    return session;
  };

  const preparePlayerSessions = async ({ reuseExisting = false } = {}) => {
    if (!playerAdapter) throw codedError('NO_PLAYER_RUNTIME', '적격 플레이어 런타임이 없습니다.');
    const players = readJsonOptional(playersPath, 'PLAYERS');
    if (!Array.isArray(players)) throw codedError('BAD_PLAYERS', 'players.json이 배열이 아닙니다.');
    const aiPlayers = aiRowsOf(players);
    const createdAt = readLoopState()?.startedAt ?? isoNow(now);
    let existing = {};
    if (reuseExisting) {
      try {
        const parsed = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) existing = parsed;
      } catch {
        // 파일 전체가 없거나 손상돼도 게임 identity와는 독립이다. 해당 entry들을 아래에서
        // 페르소나 카드로 다시 만들고 repaired map을 원자 기록한다.
        existing = {};
      }
    }
    restoredPlayerSessions.clear();
    const reusable = (prior) => reuseExisting
      && prior
      && typeof prior === 'object'
      && !Array.isArray(prior)
      && prior.runtime === playerAdapter.kind
      && isArgvSafeSessionId(prior.sessionId)
      && typeof prior.createdAt === 'string'
      && prior.createdAt !== ''
      && (prior.runtimeHomeId ?? null) === (playerAdapter.runtimeHomeId ?? null);
    // #312: 이번에 실제로 같이 띄우는 warmup만 한 묶음이다(재사용한 좌석은 빠진다).
    const purpose = reuseExisting ? 'restore-warmup' : 'start-warmup';
    const fresh = aiPlayers.filter((persona) => !reusable(existing[persona.playerId]));
    const batchId = randomUUID();
    const batchStarted = monotonicNow();
    const settled = await Promise.allSettled(aiPlayers.map(async (persona) => {
      const prior = existing[persona.playerId];
      if (reusable(prior)) {
        restoredPlayerSessions.add(persona.playerId);
        return [persona.playerId, {
          runtime: prior.runtime,
          sessionId: prior.sessionId,
          createdAt: prior.createdAt,
          runtimeHomeId: prior.runtimeHomeId ?? null,
        }];
      }
      restoredPlayerSessions.delete(persona.playerId);
      return [persona.playerId, await createPlayerSession(persona, createdAt, {
        purpose, batch: { id: batchId, size: fresh.length, index: fresh.indexOf(persona) },
      })];
    }));
    if (fresh.length > 0) {
      const codes = {};
      let answered = 0;
      for (const [index, result] of settled.entries()) {
        if (!fresh.includes(aiPlayers[index])) continue;
        if (result.status === 'fulfilled') answered += 1;
        else {
          const failure = typeof result.reason?.code === 'string' ? result.reason.code : 'CLI_FAILED';
          codes[failure] = (codes[failure] ?? 0) + 1;
        }
      }
      log('player-warmup-batch', { purpose, batchId, size: fresh.length, answered, failed: fresh.length - answered, codes,
        wallMs: Math.max(0, monotonicNow() - batchStarted) });
    }
    const failed = settled.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
    const rows = settled.map((result) => result.value);
    const sessions = Object.fromEntries(rows);
    writeJsonAtomic(sessionsPath, sessions);
    playerSessions = sessions;
    return sessions;
  };
  const warmPlayers = () => preparePlayerSessions({ reuseExisting: false });
  const restorePlayers = () => preparePlayerSessions({ reuseExisting: true });

  const recreatePlayerSession = async (playerId, {
    deadlineAt,
    reason,
    onWarmupClosed = null,
    signal,
  }) => {
    const players = readJsonOptional(playersPath, 'PLAYERS');
    const persona = Array.isArray(players)
      ? players.find((player) => player?.playerId === playerId && !isHumanSeat(player))
      : null;
    if (!persona) throw codedError('BAD_PLAYERS', `복구할 플레이어 ${playerId} 페르소나가 없습니다.`);
    const repaired = await createPlayerSession(persona, isoNow(now), {
      deadlineAt,
      purpose: reason === 'user_fresh_session' ? 'fresh-warmup' : 'repair-warmup',
      onWarmupClosed,signal,
    });
    if (stopRequested) throw codedError('STOPPING', '세션 기록 전에 loop 정지가 요청되었습니다.');
    const nextSessions = { ...(playerSessions ?? {}), [playerId]: repaired };
    writeJsonAtomic(sessionsPath, nextSessions);
    playerSessions = nextSessions;
    restoredPlayerSessions.delete(playerId);
    log('player-session-recreated', {
      playerId,
      runtime: repaired.runtime,
      reason,
      decisionId: readLoopState()?.pendingDecision?.decisionId ?? null,
      generation: readLoopState()?.pendingDecision?.generation ?? null,
    });
    return repaired;
  };

  const repairRestoredPlayerSession = async (playerId, { deadlineAt, signal }) => {
    if (!restoredPlayerSessions.has(playerId)) return null;
    // Consume-before-await prevents a failed repair from recursively recreating the same
    // persisted child. A later process resume may still retry the old on-disk entry.
    restoredPlayerSessions.delete(playerId);
    return recreatePlayerSession(playerId, { deadlineAt, signal, reason: 'restored_session_repair' });
  };

  const clearDirectServerOwnership = () => {
    serverChild = null;
    serverIdentity = null; serverBindingVerified = null;
    serverPid = null;
    serverAdopted = false;
    serverStartupIdentityMissing = false;
  };

  const terminateUnidentifiedDirectServerChild = async (timeoutMs = 500) => {
    const child = serverChild;
    if (!child) return true;
    if (child.exitCode !== null || child.signalCode !== null) {
      clearDirectServerOwnership();
      return true;
    }
    try { child.kill('SIGKILL'); } catch { /* exit confirmation below remains authoritative */ }
    if (await waitForChildExit(child, timeoutMs)) {
      clearDirectServerOwnership();
      return true;
    }
    return false;
  };

  const stopDirectServerChild = async ({ boundToFinalizationDeadline = false } = {}) => {
    const child = serverChild;
    if (!child) return;
    if (serverStartupIdentityMissing) {
      if (!await terminateUnidentifiedDirectServerChild(500)) {
        throw codedError('SERVER_STOP_UNCONFIRMED', 'identity 미확인 startup server child 종료를 확인하지 못했습니다.');
      }
      return;
    }
    const signalDirectChild = (signal) => {
      if (child.exitCode !== null || child.signalCode !== null || !processAlive(child.pid)) return false;
      const identity = serverIdentity;
      if (!identity || identity.pid !== child.pid) {
        throw serverIdentityUnavailable('direct-signal-identity', '직접 server child의 시작 identity가 없습니다.');
      }
      const current = serverStartTimeOf(child.pid);
      if (current === null) {
        throw serverIdentityUnavailable('direct-signal-start-time', '직접 server child startTime을 시그널 직전 확인할 수 없습니다.', child.pid);
      }
      if (current !== identity.startTime) {
        throw codedError('SERVER_IDENTITY_MISMATCH', '직접 server child pid가 다른 프로세스로 재사용됐습니다.');
      }
      const delivered = child.kill(signal);
      if (delivered === false && child.exitCode === null && child.signalCode === null && processAlive(child.pid)) {
        throw codedError('SERVER_SIGNAL_FAILED', `직접 server child에 ${signal}을 전달하지 못했습니다.`);
      }
      return delivered;
    };
    if (child.exitCode === null && child.signalCode === null) {
      let exited = false;
      const exit = new Promise((resolve) => child.once('exit', () => {
        exited = true;
        resolve();
      }));
      signalDirectChild('SIGTERM');
      await exitWithin(exit, boundToFinalizationDeadline ? assertAndBoundFinalizationMs(1_000) : 1_000);
      if (!exited && child.exitCode === null && child.signalCode === null) {
        if (boundToFinalizationDeadline) assertFinalizationDeadline();
        signalDirectChild('SIGKILL');
        await exitWithin(exit, boundToFinalizationDeadline ? assertAndBoundFinalizationMs(1_000) : 1_000);
      }
      if (!exited && child.exitCode === null && child.signalCode === null) {
        throw codedError('SERVER_STOP_UNCONFIRMED', '직접 server child 종료를 확인하지 못했습니다.');
      }
    }
    clearDirectServerOwnership();
  };

  const adoptedIdentityStatus = () => {
    const identity = serverIdentity;
    if (!identity) throw serverIdentityUnavailable('adopted-identity', '재사용 서버 identity가 없습니다.');
    if (!processAlive(identity.pid)) return 'dead';
    const current = serverStartTimeOf(identity.pid);
    if (current === null) {
      throw serverIdentityUnavailable('adopted-start-time', '재사용 서버 startTime 재검증에 실패했습니다.', identity.pid);
    }
    if (current !== identity.startTime) {
      throw codedError('SERVER_IDENTITY_MISMATCH', '재사용 서버 pid가 다른 프로세스로 바뀌었습니다.');
    }
    return 'alive';
  };

  const waitForAdoptedDeath = async (timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!processAlive(serverIdentity.pid)) return true;
      await sleep(pollMs);
    }
    return !processAlive(serverIdentity.pid);
  };

  const signalAdoptedServer = (signal, { boundToFinalizationDeadline = false } = {}) => {
    if (recordedTerminates(serverIdentity)) {
      if (!processAlive(serverIdentity.pid)) return false;
      return terminateRecorded(serverIdentity.pid, serverIdentity.startTime, SERVER_TERMINATE_CODES, { boundToFinalizationDeadline });
    }
    if (adoptedIdentityStatus() === 'dead') return false;
    try {
      signalProcess(serverIdentity.pid, signal);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw codedError('SERVER_SIGNAL_FAILED', `재사용 서버 ${signal} 전송에 실패했습니다.`, { cause: error });
    }
  };

  const stopServer = async ({ boundToFinalizationDeadline = false } = {}) => {
    if (!serverAdopted) {
      await stopDirectServerChild({ boundToFinalizationDeadline });
      return;
    }
    if (adoptedIdentityStatus() === 'dead') return;
    signalAdoptedServer('SIGTERM', { boundToFinalizationDeadline });
    if (!await waitForAdoptedDeath(
      boundToFinalizationDeadline ? assertAndBoundFinalizationMs(1_000) : 1_000,
    )) {
      // pid+startTime을 KILL 직전에 다시 확인한다. unknown/mismatch면 신호 없이 실패한다.
      if (boundToFinalizationDeadline) assertFinalizationDeadline();
      signalAdoptedServer('SIGKILL', { boundToFinalizationDeadline });
      if (!await waitForAdoptedDeath(
        boundToFinalizationDeadline ? assertAndBoundFinalizationMs(1_000) : 1_000,
      )) {
        throw codedError('SERVER_STOP_UNCONFIRMED', '재사용 서버 종료를 확인하지 못했습니다.');
      }
    }
    serverIdentity = null; serverBindingVerified = null;
    serverPid = null;
    serverAdopted = false;
  };

  const currentWatchdog = () => {
    // Compatibility for callers injecting the old test budget: t1 becomes the
    // single hard deadline, never an authorization for automatic fallback.
    const injected = opts.watchdog ? { hardMs: opts.watchdog.t1Ms,
      softMs: Math.max(1, Math.floor(opts.watchdog.t1Ms / 2)) } : undefined;
    return playerBudget(readLoopState()?.playerBudget ?? opts.playerBudget ?? injected ?? {});
  };

  const beginAtomicTransition = () => {
    if (stopRequested) throw codedError('STOPPING', '정지 요청 뒤에는 새 step을 시작하지 않습니다.');
    if (atomicTransition) throw codedError('TRANSITION_OVERLAP', 'step+publish 원자 단위가 중첩됐습니다.');
    let settle;
    const promise = new Promise((resolve) => { settle = resolve; });
    const unit = {
      promise,
      finish() {
        if (atomicTransition === unit) atomicTransition = null;
        settle();
      },
    };
    atomicTransition = unit;
    return unit;
  };

  const decideOnce = async (input, timeoutMs, { callNo }) => {
    const started = monotonicNow();
    let code = 'RESPONSE_RECEIVED';
    let timing = null;
    try {
      // Task 4 adapter owns the child timeout contract: it kills and rejects before
      // this promise settles. Starting a second request before that settlement would
      // let two resume calls race on one persistent player session.
      const result = await playerAdapter.decide({ ...input, timeoutMs });
      timing = result?.timing ?? null;
      return { ok: true, raw: result?.raw, modelMs: Math.max(0, monotonicNow() - started) };
    } catch (error) {
      code = error.code ?? 'CLI_FAILED';
      timing = error?.timing ?? null;
      return { ok: false, error, modelMs: Math.max(0, monotonicNow() - started) };
    } finally {
      log('player-call', { purpose:'decision', decisionId: readLoopState()?.pendingDecision?.decisionId ?? null,
        generation: readLoopState()?.pendingDecision?.generation ?? null,
        runtime: playerAdapter.kind, model: adapterModel(playerAdapter),
        callNo, timeoutMs, elapsedMs: Math.max(0, monotonicNow() - started), code,
        category: code === 'RESPONSE_RECEIVED' ? 'response' : playerFailureCategory(code),
        censored: code === 'TIMEOUT', timing });
    }
  };

  const decideWithPolicy = async (next, stateVersion) => {
    const peek = await runCli([
      'decision-peek', '--for', next.toAct, '--expect-version', String(stateVersion),
    ]);
    const engine = readJsonOptional(engineStatePath, 'ENGINE_STATE');
    const players = readJsonOptional(playersPath, 'PLAYERS');
    if (!engine?.policySeed) throw codedError('NO_POLICY_SEED', 'policySeed가 없습니다.');
    if (!Array.isArray(players)) throw codedError('BAD_PLAYERS', 'players.json이 배열이 아닙니다.');
    const seat = players.find((player) => player.playerId === next.toAct);
    if (!seat?.policy) throw codedError('NO_POLICY', `플레이어 ${next.toAct}에 policy가 없습니다.`);
    const startedAt = monotonicNow();
    const choice = decidePolicy({
      snapshot: peek.snapshot,
      legal: peek.legal,
      policy: seat.policy,
      policySeed: engine.policySeed,
      gameEpoch: gameEpochOf(engine.sessionToken),
      derived: readDerivedPolicyConfigs(root),
    });
    const stepArgs = ['step', next.toAct, choice.action];
    if (choice.action === 'raise') stepArgs.push(String(choice.amount));
    stepArgs.push('--expect-version', String(stateVersion));
    stepArgs.push('--policy-meta', JSON.stringify({
      policyId: choice.policyId,
      policyVersion: choice.policyVersion,
      sampledProbability: choice.sampledProbability,
      reasonCode: choice.reasonCode,
    }));
    const stepStarted = monotonicNow();
    const atomicUnit = beginAtomicTransition();
    try {
      const envelope = await runCli(stepArgs);
      return {
        envelope,
        atomicUnit,
        startedAt,
        outcome: 'policy_accepted',
        modelMs: 0,
        parseMs: 0,
        stepMs: Math.max(0, monotonicNow() - stepStarted),
        sessionRepaired: false,
      };
    } catch (error) {
      atomicUnit.finish();
      throw error;
    }
  };

  const quarantineDiagnostics = (pending, reason) => {
    const {diagnostics: _diagnostics, freshAuthorization: _freshAuthorization, ...rest} = pending;
    const cleaned = {...rest, diagnosticsQuarantined:true};
    writeLoopState({pendingDecision:cleaned});
    log('player-diagnostics-quarantined', {decisionId:pending.decisionId, generation:pending.generation, reason});
    return cleaned;
  };

  let activeDecision=null;
  const interruptDecision=async({gameEpoch,decisionId,generation}={})=>{
    const active=activeDecision,pending=readLoopState()?.pendingDecision;
    const same=value=>value && value.gameEpoch===gameEpoch && value.decisionId===decisionId && value.generation===generation;
    if(!active || !same(active.identity) || !same(pending) || pending.status!=='running' || pending.softWait!==true || pending.proposedAction)return {interrupted:false};
    active.controller.abort();
    await active.settled;
    const outcome=readLoopState()?.pendingDecision;
    return {interrupted:!!(same(outcome) && outcome.status==='recovery_required' && outcome.code==='INTERRUPTED' && outcome.closeConfirmed===true)};
  };
  let jevRuntime = null;
  let jevResyncIdentity = null;
  const decideWithJev = async (next, stateVersion) => {
    const previous = readLoopState()?.pendingDecision;
    if (previous && (!validJevPending(previous) || previous.proposedAction || previous.status !== 'retry_authorized')) return {kind:'recovery_required'};
    if (previous && (previous.decisionId !== next.decisionId || previous.stateVersion !== stateVersion
      || previous.playerId !== next.toAct || previous.gameEpoch !== readLoopState().gameEpoch)) throw jevError('STALE_PLAYER_DECISION');
    const budget = currentWatchdog(), startedAt = monotonicNow();
    let record = {schemaVersion:3,runtime:'jev',executionKind:'http',gameEpoch:readLoopState().gameEpoch,
      decisionId:next.decisionId,stateVersion,playerId:next.toAct,generation:(previous?.generation ?? 0)+1,
      status:'running',budget,startedAt:isoNow(now)};
    // Durability precedes even the fallible engine projection.
    writeLoopState({pendingDecision:record,playerBudget:budget});
    ownedPlayerAttempt = record;
    // Sibling keys ride the same write; memory adopts the record only once it is durable.
    const commit = (patch, siblings = {}) => {
      if (!sameJevIdentity(readLoopState()?.pendingDecision, record) || !ownedLockStillVerified()) throw jevError('STALE_PLAYER_DECISION');
      const next = {...record,...patch};
      writeLoopState({pendingDecision:next,...siblings});
      record = next;
    };
    let selectionUnit;
    let settle;
    const active = {identity:record,controller:new AbortController(),settled:new Promise(resolve => {settle=resolve;})};
    activeDecision = active;
    // hardTimedOut records that the hard timer ended the request: a timer can fire a
    // fraction of a millisecond before the monotonic clock reads hardMs elapsed.
    let httpStarted = false, softTimer, hardTimer, modelMs = 0, hardTimedOut = false;
    const signal = active.controller.signal;
    const lateSettlement = async () => {
      const current = readLoopState()?.pendingDecision;
      if (!ownedLockStillVerified() || !sameJevIdentity(current, record) || current.status !== 'unsafe'
        || current.code !== 'JEV_REQUEST_CLOSE_UNCONFIRMED' || current.proposedAction) return;
      // HTTP had no engine capability. Re-read the actual turn before allowing a retry.
      const engine = readJsonOptional(engineStatePath, 'ENGINE_STATE');
      const hand = engine?.hand;
      const decisionId = hand ? `d-${engine.handNo}-${hand.street}-${hand.actionIndex}` : null;
      if (engine?.stateVersion !== record.stateVersion || decisionId !== record.decisionId
        || engine.seats?.[hand?.toActIdx]?.playerId !== record.playerId
        || gameEpochOf(engine.sessionToken) !== record.gameEpoch) return;
      commit({status:'recovery_required',code:'INTERRUPTED',closeConfirmed:true,retryable:true,softWait:false});
      if (stopRequested) {
        // Settlement may precede the failed stop's persisted error. Wait for that
        // whole attempt before retrying only its closure failure.
        const stopAttempt = stopAttemptSequence;
        await stopPromise?.catch(() => {});
        const cleanup = readLoopState()?.cleanupError;
        if (!stopPromise && stopAttemptSequence === stopAttempt && ownedLockStillVerified()
          && cleanup?.code === 'JEV_REQUEST_CLOSE_UNCONFIRMED'
          && cleanup.details?.stopAttempt === stopAttempt && cleanup.details?.jevClosureOnly === true) await requestStop();
      }
    };
    try {
      // Drawn before any response exists, so the provider cannot steer the class sample. The
      // private sessionToken (clients only see its hash, gameEpoch) keeps players from predicting it.
      selectionUnit = deriveUnit('jev-selection-v1', readLoopState().sessionToken, record.decisionId, String(record.generation));
      softTimer = setTimeout(() => {
        try { if (record.status === 'running' && !record.proposedAction) commit({softWait:true}); }
        catch { active.controller.abort(); }
      }, budget.softMs);
      hardTimer = setTimeout(() => { hardTimedOut = true; active.controller.abort(); }, budget.hardMs);
      const peek = await runCli(['decision-peek','--for',next.toAct,'--expect-version',String(stateVersion)]);
      const candidates = buildJevCandidates(peek.snapshot, peek.legal);
      const player = (readJsonOptional(playersPath, 'PLAYERS') ?? []).find(p => p.playerId === next.toAct);
      const state = projectJevState(peek.snapshot, peek.legal, player?.archetype);
      if (stopRequested || signal.aborted) throw Object.assign(jevError('INTERRUPTED',true),{closeConfirmed:true});
      let result;
      if (candidates.length === 1) {
        const candidate = candidates[0];
        result = {action:{action:candidate.action,...(candidate.amount === undefined ? {} : {amount:candidate.amount})}};
      } else {
        if (!jevRuntime || jevRuntime.phase === 'disposed') jevRuntime = (opts.createJevRuntime ?? createJevRuntime)({onLateSettlement:lateSettlement});
        // A fresh instance binds each generation's closure observer.
        else if (jevRuntime.phase === 'idle') { await jevRuntime.dispose(); jevRuntime = (opts.createJevRuntime ?? createJevRuntime)({onLateSettlement:lateSettlement}); }
        const remaining = Math.floor(budget.hardMs - (monotonicNow() - startedAt));
        if (remaining <= 0) throw jevError('JEV_TIMEOUT',true);
        const modelStarted = monotonicNow();
        httpStarted = true;
        try { result = await jevRuntime.decide({state,candidates,signal,timeoutMs:remaining}); }
        finally { modelMs = Math.max(0,monotonicNow()-modelStarted); }
      }
      if (stopRequested || signal.aborted) throw Object.assign(jevError('INTERRUPTED',true),{closeConfirmed:true});
      if (!sameJevIdentity(readLoopState()?.pendingDecision,record) || readLoopState().gameEpoch !== record.gameEpoch) throw jevError('STALE_PLAYER_DECISION');
      let chosen = result.action, siblings = {};
      if (result.diagnostics) {
        // validateJevConfig admits only a stored descriptor equal to JEV_CONFIG (older ones are
        // rolled forward first), so this is the store's own selectionVersion.
        const rule = JEV_CONFIG.selectionVersion;
        const selected = (opts.selectJevAction ?? selectJevAction)({probabilities:result.diagnostics.probabilities,candidates,
          unit:selectionUnit,apiChoice:result.diagnostics.apiChoice,rule,
          ...(rule === 'class-sample-v2' ? {guard:jevGuardContext(peek.snapshot,peek.legal,candidates)} : {})});
        chosen = selected.action;
        const stored = readLoopState().jevDiagnostics ?? {schemaVersion:1,entries:[],dropped:0};
        const entries = [...stored.entries,{...result.diagnostics,decisionId:record.decisionId,generation:record.generation,actor:state.actor,
          questionVersion:JEV_CONFIG.questionVersion,candidateVersion:JEV_CONFIG.candidateVersion,projectionVersion:JEV_CONFIG.projectionVersion,
          selectionVersion:JEV_CONFIG.selectionVersion,selection:selected.selection}];
        const dropped = Math.max(0,entries.length-5000);
        siblings = {jevDiagnostics:{schemaVersion:1,entries:entries.slice(-5000),dropped:stored.dropped+dropped,
          ...(stored.historyIncomplete ? {historyIncomplete:true} : {})}};
      }
      // One write: the diagnostics entry exists exactly when its proposal is durable.
      commit({closeConfirmed:true,proposedAction:chosen},siblings);
      clearTimeout(softTimer); clearTimeout(hardTimer);
      const atomicUnit = beginAtomicTransition(), stepStarted = monotonicNow();
      try {
        const args = ['step',next.toAct,chosen.action];
        if (chosen.action === 'raise') args.push(String(chosen.amount));
        const envelope = await runCli([...args,'--expect-version',String(stateVersion)]);
        writeLoopState({pendingDecision:undefined});
        return {envelope,atomicUnit,startedAt,modelMs,parseMs:0,stepMs:Math.max(0,monotonicNow()-stepStarted),
          outcome:candidates.length === 1 ? 'jev_single_legal' : 'jev_accepted'};
      } catch (error) { atomicUnit.finish(); throw error; }
    } catch (error) {
      if (error.code === 'VERSION_MISMATCH' && !httpStarted && !record.proposedAction && sameJevIdentity(readLoopState()?.pendingDecision,record)) {
        jevResyncIdentity = record;
        throw error;
      }
      if (!sameJevIdentity(readLoopState()?.pendingDecision,record)) throw error;
      const unconfirmed = error.code === 'JEV_REQUEST_CLOSE_UNCONFIRMED';
      const unsafe = unconfirmed || !!record.proposedAction;
      const cancelled = !unsafe && (stopRequested || signal.aborted);
      const code = unsafe ? (unconfirmed ? 'JEV_REQUEST_CLOSE_UNCONFIRMED' : 'JEV_ENGINE_APPLY_UNCONFIRMED')
        : (hardTimedOut || monotonicNow()-startedAt >= budget.hardMs ? 'JEV_TIMEOUT' : cancelled ? 'INTERRUPTED' : error.code?.startsWith('JEV_') || error.code === 'INTERRUPTED' ? error.code : 'JEV_INPUT_INVALID');
      commit({status:unsafe ? 'unsafe' : 'recovery_required',code,closeConfirmed:!!record.proposedAction || !unsafe,retryable:!unsafe && (cancelled || error.retryable === true),softWait:false});
      appendMetric({runtime:'jev',playerId:record.playerId,decisionId:record.decisionId,outcome:code,
        elapsedMs:Math.max(0,monotonicNow()-startedAt),modelMs,censored:code === 'JEV_TIMEOUT' || unconfirmed});
      log('jev-decision-failed',{code,decisionId:record.decisionId,generation:record.generation});
      return {kind:'recovery_required'};
    } finally {
      clearTimeout(softTimer); clearTimeout(hardTimer);
      if (activeDecision === active) activeDecision = null;
      settle();
    }
  };
  const decideWithWatchdog = async (next, stateVersion) => {
    if (!playerAdapter || typeof playerAdapter.decide !== 'function') {
      throw codedError('NO_PLAYER_RUNTIME', 'AI 결정을 수행할 플레이어 어댑터가 없습니다.');
    }
    playerSessions ??= readJsonOptional(sessionsPath, 'PLAYER_SESSIONS');
    let session = playerSessions?.[next.toAct];
    if (!session || typeof session.sessionId !== 'string' || session.sessionId === '') {
      throw codedError('NO_SESSION', `플레이어 ${next.toAct} 세션이 없습니다.`);
    }
    if (!isArgvSafeSessionId(session.sessionId)) {
      throw codedError('INVALID_SESSION_ID', `플레이어 ${next.toAct} 세션 id 형식이 안전하지 않습니다.`);
    }
    const watchdog = currentWatchdog();
    let previous = readLoopState()?.pendingDecision;
    if (previous) {
      const check = validateDiagnostics(previous.diagnostics, previous);
      if (!check.ok) previous = quarantineDiagnostics(previous, check.reason);
    }
    if (previous && previous.status !== 'retry_authorized') {
      return { kind: 'recovery_required' };
    }
    if (previous && (previous.decisionId !== next.decisionId || previous.stateVersion !== stateVersion
      || previous.gameEpoch !== readLoopState().gameEpoch || previous.playerId !== next.toAct)) {
      throw codedError('STALE_PLAYER_DECISION', '저장된 미해결 결정과 현재 엔진 차례가 다릅니다.');
    }
    const freshRequested = previous?.status === 'retry_authorized'
      && previous.freshAuthorization
      && typeof previous.freshAuthorization === 'object'
      && !Array.isArray(previous.freshAuthorization);
    const inherited = !freshRequested && retryWillCorrect(previous)
      ? projectRejectionForSink(previous.diagnostics.lastRejection, previous) : null;
    const attemptMessage = inherited ? correctionMessage(next.message, inherited, previous) : next.message;
    let record = { schemaVersion: 2, gameEpoch: readLoopState().gameEpoch,
      decisionId: next.decisionId, stateVersion, playerId: next.toAct,
      generation: (previous?.generation ?? 0) + 1, status: 'running',
      budget: watchdog, startedAt: isoNow(now), diagnostics: { v:1, callNo:1, corrections:0, ...(inherited ? {lastRejection:inherited} : {}) } };
    const beginPending = () => {
      writeLoopState({ pendingDecision: record, playerBudget: watchdog });
      ownedPlayerAttempt = record;
    };
    const commitPending = (patch, { drop = [] } = {}) => {
      const current = readLoopState()?.pendingDecision;
      if (!current || ['generation', 'decisionId', 'gameEpoch', 'stateVersion', 'playerId'].some(key => current[key] !== record[key])) {
        throw codedError('STALE_PLAYER_DECISION', '이전 세대의 기록은 갱신하지 않습니다.');
      }
      record = { ...record, ...patch };
      for (const key of drop) delete record[key];
      writeLoopState({ pendingDecision: record });
      return record;
    };
    beginPending();
    let settleAttempt;
    const active={identity:{gameEpoch:record.gameEpoch,decisionId:record.decisionId,generation:record.generation},controller:new AbortController(),settled:new Promise(resolve=>{settleAttempt=resolve;})};
    activeDecision=active;
    const signal=active.controller.signal;
    try {
    let callNo = 1;
    let lastRejection = inherited;
    let candidate = null;
    let corrections = 0;
    let deadlineAt;
    let softDeadlineAt;
    const floor = Math.min(minRepairFloorMs, Math.ceil(watchdog.hardMs / 8));
    const correctionSkip = () => {
      if (signal.aborted) return 'interrupted';
      if (stopRequested) return 'stop';
      if (pauseRequested) return 'pause';
      const remaining = deadlineAt - monotonicNow();
      return remaining <= 0 || remaining < floor ? 'budget' : null;
    };
    const logSkipped = reason => {
      if (reason === 'interrupted') failureCode = 'INTERRUPTED';
      log('player-correction-skipped', {decisionId:next.decisionId,
        generation:record.generation, reason, remainingMs:Math.ceil(deadlineAt - monotonicNow())});
    };
    const rejectionContext = {generation:record.generation, decisionId:record.decisionId, gameEpoch:record.gameEpoch};
    const rejectDecision = (rejection) => {
      lastRejection = projectRejectionForSink({v:1, ...rejectionContext, callNo, code:rejection.code,
        detail:rejection.detail, projection:rejection.projection, at:isoNow(now)}, rejectionContext);
      if (!lastRejection) throw new TypeError('Invalid classified rejection');
      log('player-decision-rejected', {...lastRejection,
        ...(validateRawDiagnostics(rejection.raw).ok ? {raw:rejection.raw} : {})});
      commitPending({diagnostics:{...record.diagnostics, lastRejection}});
      failureCode = rejection.code;
      if (corrections === 0 && CORRECTABLE_DETAILS.has(lastRejection.detail)) {
        const skip = correctionSkip();
        if (skip) logSkipped(skip);
        else candidate = lastRejection;
      }
    };
    let failureCode = 'INVALID_DECISION';
    const startedAt = monotonicNow();
    let modelMs = 0;
    let parseMs = 0;
    let stepMs = 0;
    let sessionRepaired = false;
    let freshSessionUsed = false;
    // #325: one retry per decision generation after a provider capacity rejection, on the same
    // session with the same message — after the first call or after a restored-session repair call.
    // It waits first; an interrupt, pause or a remaining budget under the repair floor skips it
    // (logged), and then the decision ends as it would have without it. A stop is checked first: a stop
    // during the wait is an owned stop like one during a call, nothing is written here, and the stop
    // owner's final patch records the running decision as INTERRUPTED — also when an interrupt came too.
    // With the restored-session repair and the correction, each also at most once per generation, a
    // generation makes at most four calls (`callNumber` in player-decision.js).
    let capacityRetryUsed = false;
    let capacityRetried = false;
    const capacitySkip = () => (stopRequested ? 'stop' : signal.aborted ? 'interrupted' : pauseRequested ? 'pause'
      : deadlineAt - monotonicNow() < floor ? 'budget' : null);
    const retryAfterCapacity = async (message) => {
      capacityRetryUsed = true;
      let skip = capacitySkip();
      if (!skip) {
        await capacityRetryWait({ delayMs: capacityRetryDelayMs, skip: () => capacitySkip() !== null });
        skip = capacitySkip();
      }
      const skipped = (reason) => {
        log('player-capacity-retry-skipped', { decisionId: next.decisionId, generation: record.generation, callNo, reason,
          remainingMs: Math.ceil(deadlineAt - monotonicNow()) });
        if (reason === 'stop') return { stop: true };
        // An interrupt during the wait settles the decision as interrupted, as it would mid-call.
        return reason === 'interrupted'
          ? { round: { ok: false, error: codedError('INTERRUPTED', 'INTERRUPTED: 사용자가 결정을 중단했습니다.'), modelMs: 0 } } : null;
      };
      if (skip) return skipped(skip);
      callNo += 1;
      commitPending({diagnostics:{...record.diagnostics, callNo}});
      // Persisting the call number consumes budget too. Recheck at the dispatch boundary, and
      // count only calls that actually start.
      const remainingForCall = Math.ceil(deadlineAt - monotonicNow());
      if (remainingForCall <= 0 || remainingForCall < floor) {
        callNo -= 1;
        commitPending({diagnostics:{...record.diagnostics, callNo}});
        return skipped('budget_after_commit');
      }
      log('player-capacity-retry', { decisionId: next.decisionId, generation: record.generation, callNo,
        delayMs: capacityRetryDelayMs, remainingMs: remainingForCall });
      capacityRetried = true;
      return { round: await decideOnce({ playerId: next.toAct, signal, sessionId: session.sessionId, message }, remainingForCall, { callNo }) };
    };
    const applyDecision = async (action) => {
      if (readLoopState()?.pendingDecision?.generation !== record.generation) {
        throw codedError('STALE_PLAYER_DECISION', '이전 세대의 응답은 적용하지 않습니다.');
      }
      const stepArgs = ['step', next.toAct];
      {
        stepArgs.push(action.action);
        if (action.action === 'raise') stepArgs.push(String(action.amount));
        if (action.reason) {
          const metaPath = path.join(root, '.decision-meta.json');
          writeJsonAtomic(metaPath, { decisionId: next.decisionId, reason: action.reason });
          stepArgs.push('--meta-file', metaPath);
        }
      }
      stepArgs.push('--expect-version', String(stateVersion));
      commitPending({ closeConfirmed:true, proposedAction:{ action:action.action,
        ...(action.action === 'raise' ? {amount:action.amount} : {}) } });
      const stepStarted = monotonicNow();
      const atomicUnit = beginAtomicTransition();
      try {
        const envelope = await runCli(stepArgs);
        writeLoopState({ pendingDecision: undefined });
        reportDecisionMetaDropped(envelope, next.toAct);
        return { envelope, atomicUnit };
      } catch (error) {
        atomicUnit.finish();
        throw error;
      } finally {
        stepMs += Math.max(0, monotonicNow() - stepStarted);
      }
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let timeoutMs = watchdog.hardMs;
      let message = attemptMessage;
      if (attempt > 0) {
        if (!candidate) break;
        const skip = correctionSkip();
        if (skip) { logSkipped(skip); break; }
        callNo += 1;
        corrections = 1;
        commitPending({status:'running', diagnostics:{v:1, callNo, corrections, lastRejection}},
          {drop:['closeConfirmed', 'proposedAction']});
        log('player-correction', {decisionId:next.decisionId, generation:record.generation,
          callNo, detail:lastRejection.detail, remainingMs:Math.ceil(deadlineAt - monotonicNow())});
        message = correctionMessage(next.message, lastRejection, rejectionContext);
        timeoutMs = Math.ceil(deadlineAt - monotonicNow());
        const finalSkip = signal.aborted ? 'interrupted' : stopRequested ? 'stop' : pauseRequested ? 'pause' : timeoutMs <= 0 || timeoutMs < floor ? 'budget_after_commit' : null;
        if (finalSkip) {
          callNo -= 1; corrections = 0;
          commitPending({diagnostics:{...record.diagnostics, callNo, corrections}});
          logSkipped(finalSkip);
          break;
        }
      } else {
        deadlineAt = monotonicNow() + watchdog.hardMs;
        softDeadlineAt = monotonicNow() + watchdog.softMs;
      }
      const softTimer = setTimeout(() => {
        try {
          if (stopRequested || readLoopState()?.pendingDecision?.generation !== record.generation) return;
          if (record.proposedAction || record.softWait) return;
          commitPending({softWait:true});
          log('player-soft-wait', { decisionId: next.decisionId, budget: watchdog });
        } catch (error) {
          if (error?.code === 'STALE_PLAYER_DECISION') return;
          // Timer diagnostics cannot terminate the awaited decision path. Even
          // the logger may fail; the normal decision path retains authority.
          try { log('player-soft-wait-error', { decisionId: next.decisionId, generation: record.generation, code: error?.code ?? 'ERROR' }); } catch {}
        }
      }, Math.max(0, softDeadlineAt - monotonicNow()));
      let round;
      try {
      if (stopRequested) return { kind: 'recovery_required' };
      if (attempt === 0 && freshRequested && !freshSessionUsed) {
        if (stopRequested) return { kind: 'recovery_required' };
        try {
          session = await recreatePlayerSession(next.toAct, {
            deadlineAt,signal,
            reason: 'user_fresh_session',
            onWarmupClosed: async (freshSessionId) => commitPending({
              closeConfirmed: true,
              freshSessionReady: true,
              freshSessionId,
            }),
          });
        } catch (error) {
          if (error.code === 'STOPPING' || stopRequested) return { kind: 'recovery_required' };
          if (isFatalRuntimeFailure(error) || isFatalRepairFailure(error)) {
            commitPending({status:'unsafe', code:error.code ?? 'REPAIR_FAILED'});
            throw error;
          }
          failureCode = error.code ?? 'REPAIR_FAILED';
          log('player-session-recreate-failed', {
            playerId: next.toAct,
            code: failureCode,
            reason: 'user_fresh_session',
          });
          break;
        }
        sessionRepaired = true;
        freshSessionUsed = true;
        if (stopRequested) return { kind: 'recovery_required' };
        const remainingAfterWarmup = Math.ceil(deadlineAt - monotonicNow());
        if (remainingAfterWarmup <= 0) {
          round = {ok:false, error:codedError('TIMEOUT', '새 세션 생성 뒤 결정 예산이 만료됐습니다.'), modelMs:0};
        } else {
          // The close receipt was durably recorded before the child-session file. A
          // fresh child decision must start with that marker removed; a crash after this
          // point is intentionally unsafe rather than silently replayed.
          commitPending({}, {drop:['closeConfirmed']});
          timeoutMs = Math.ceil(deadlineAt - monotonicNow());
          if (timeoutMs <= 0) {
            round = {ok:false, error:codedError('TIMEOUT', '새 세션 기록 뒤 결정 예산이 만료됐습니다.'), modelMs:0};
          } else {
            round = await decideOnce({
              playerId: next.toAct,signal,
              sessionId: session.sessionId,
              message,
            }, timeoutMs, { callNo });
          }
        }
      } else {
        round = await decideOnce({
          playerId: next.toAct,signal,
          sessionId: session.sessionId,
          message,
        }, timeoutMs, { callNo });
      }
      modelMs += round.modelMs;
      // Disposal is part of an owned stop, not evidence that a live decision
      // became unsafe. Leave the running record for the stop owner's final patch.
      if (stopRequested && (!round.ok && ['STOPPING', 'RUNTIME_CLOSED'].includes(round.error?.code))) {
        return { kind: 'recovery_required' };
      }
      failureCode = round.error?.code ?? 'INVALID_DECISION';
      log('player-attempt', { callNo, decisionId: next.decisionId, generation: record.generation,
        runtime: playerAdapter.kind, model: adapterModel(playerAdapter),
        budget: watchdog, elapsedMs: round.modelMs, code: round.ok ? 'RESPONSE_RECEIVED' : failureCode,
        category: round.ok ? 'response' : playerFailureCategory(failureCode),
        closeConfirmed: round.ok || !isFatalRuntimeFailure(round.error), censored: failureCode === 'TIMEOUT' });
      // #325: true when a stop came during the wait (return without writing).
      const capacityRetry = async (retryMessage) => {
        if (round.ok || capacityRetryUsed || isFatalRuntimeFailure(round.error) || !isCapacityRejection(round.error)) return false;
        // The session resumed and started a turn: like a successful call, that proves a restored
        // session usable, so a later failure of this decision never recreates it.
        restoredPlayerSessions.delete(next.toAct);
        const retried = await retryAfterCapacity(retryMessage);
        if (retried?.stop) return true;
        if (retried) {
          round = retried.round;
          modelMs += round.modelMs;
        }
        return false;
      };
      if (await capacityRetry(message)) return { kind: 'recovery_required' };
      if (
        !round.ok
        && !isFatalRuntimeFailure(round.error)
        && RESTORED_SESSION_REJECTION_CODES.has(round.error?.code)
        && restoredPlayerSessions.has(next.toAct)
      ) {
        const minRepairMs = Math.min(minRepairFloorMs, Math.ceil(watchdog.hardMs / 8));
        const remainingBeforeRepair = Math.max(0, Math.ceil(deadlineAt - monotonicNow()));
        if (remainingBeforeRepair < minRepairMs) continue;
        let repaired = null;
        try {
          repaired = await repairRestoredPlayerSession(next.toAct, { deadlineAt,signal });
        } catch (error) {
          if (error.code === 'STOPPING') return { kind: 'recovery_required' };
          if (isFatalRepairFailure(error)) throw error;
          if (stopRequested) return { kind: 'recovery_required' };
          failureCode = error.code ?? 'REPAIR_FAILED';
          log('player-session-repair-failed', {
            playerId: next.toAct,
            code: error.code ?? 'REPAIR_FAILED',
          });
          continue;
        }
        if (repaired) {
          if (stopRequested) return { kind: 'recovery_required' };
          session = repaired;
          sessionRepaired = true;
          const remainingBeforeRetry = Math.max(0, Math.ceil(deadlineAt - monotonicNow()));
          if (remainingBeforeRetry > 0) {
            callNo += 1;
            commitPending({diagnostics:{...record.diagnostics, callNo}});
            // Persisting the call number consumes budget too. Recheck at the
            // dispatch boundary, and count only calls that actually start.
            const remainingForCall = Math.max(0, Math.ceil(deadlineAt - monotonicNow()));
            if (remainingForCall > 0) {
              round = await decideOnce({
                playerId: next.toAct,signal,
                sessionId: session.sessionId,
                message: attemptMessage,
              }, remainingForCall, { callNo });
              modelMs += round.modelMs;
              if (await capacityRetry(attemptMessage)) return { kind: 'recovery_required' };
            } else {
              callNo -= 1;
              commitPending({diagnostics:{...record.diagnostics, callNo}});
              round = { ok:false, error:codedError('TIMEOUT', 'session repair 기록 뒤 재결정 예산이 만료됐습니다.'), modelMs:0 };
            }
          } else {
            round = { ok: false, error: codedError('TIMEOUT', 'session repair 뒤 재결정 예산이 만료됐습니다.'), modelMs: 0 };
          }
        }
      } else if (round.ok) {
        // A successful call proves the restored remote session is usable; later transient
        // failures must follow the ordinary watchdog rather than trigger recreation.
        restoredPlayerSessions.delete(next.toAct);
      }
      if (!round.ok) {
        failureCode = round.error?.code ?? 'CLI_FAILED';
        if (stopRequested && ['STOPPING', 'RUNTIME_CLOSED'].includes(failureCode)) return { kind: 'recovery_required' };
        if (isFatalRuntimeFailure(round.error)) {
          commitPending({status:'unsafe', code:failureCode});
          throw round.error;
        }
        continue;
      }
      const parseStarted = monotonicNow();
      const classified = classifyDecision(round.raw, next);
      const action = classified.action;
      parseMs += Math.max(0, monotonicNow() - parseStarted);
      if (action) {
        if (action.normalizedFrom) log('player-decision-normalized', {decisionId:next.decisionId, generation:record.generation, callNo, from:'bet', to:'raise', amount:action.amount});
        let applied;
        try {
          applied = await applyDecision(action);
        } catch (error) {
          if (error.code === 'ILLEGAL_ACTION') {
            rejectDecision({code:error.code, detail:'engine_rejected', projection:{action:action.action,
              ...(Number.isSafeInteger(action.amount) ? {amount:action.amount} : {}), decisionIdMatches:true}});
            continue;
          }
          throw error;
        }
        return {
          envelope: applied.envelope,
          atomicUnit: applied.atomicUnit,
          outcome: attempt === 0 && !sessionRepaired && !capacityRetried && !previous ? 'accepted' : 'retried_accepted',
          sessionRepaired,
          freshSession: freshSessionUsed,
          corrected: Boolean(inherited) || corrections === 1,
          startedAt,
          modelMs,
          parseMs,
          stepMs,
        };
      } else rejectDecision(classified.rejection);
      } finally { clearTimeout(softTimer); }
    }
    // The runtime contract settles failed calls only after positive child close;
    // termination/identity failures above are the fail-closed exception. This
    // also applies to repair warmup calls through the same runtime.runOnce.
    commitPending({ status: 'recovery_required', code: failureCode,
      ...(failureCode === 'INTERRUPTED' ? {softWait:false} : {}),
      category: playerFailureCategory(failureCode), elapsedMs: Math.max(0, monotonicNow() - startedAt),
      closeConfirmed: true, sessionRepaired, diagnostics:{...record.diagnostics,
        ...(lastRejection && ['INVALID_DECISION','ILLEGAL_ACTION'].includes(failureCode) ? {detail:lastRejection.detail} : {})} });
    log('player-recovery-required', { decisionId: next.decisionId, generation: record.generation, code: failureCode,
      detail:record.diagnostics.detail, corrections:record.diagnostics.corrections, callNo });
    return { kind: 'recovery_required' };
    } finally {if(activeDecision===active)activeDecision=null;settleAttempt();}
  };

  const recoverServerForPublish = async () => {
    assertNotStopping();
    const state = readLoopState();
    const sessionToken = state?.sessionToken;
    if (typeof sessionToken !== 'string' || sessionToken === '') {
      throw codedError('NO_GAME', '게시 복구에 필요한 sessionToken이 없습니다.');
    }
    const pin = openServerLockPin();
    const expected = pin?.lock ?? null;
    const actualPort = expected?.port
      ?? (Number.isSafeInteger(state?.port) && state.port > 0 ? state.port : requestedPort);
    try {
      if (expected) {
        if (expected.sessionToken !== sessionToken) {
          throw codedError('SERVER_LOCK_MISMATCH', '게시 복구 server lock의 sessionToken이 현재 게임과 다릅니다.');
        }
        const healthy = await serverHealthy(expected.port, { stopAware: true });
        d9Checkpoint('after-health');
        if (healthy) {
          // health만으로는 신뢰하지 않는다. adoption과 동일하게 listener,
          // wrong-token/real-token, startTime, pinned lock을 두 번 맞춘 서버만 재사용한다.
          const port = await ensureServer(sessionToken, {
            port: actualPort,
            pin,
            stopAware: true,
            recovery: true,
          });
          d9Checkpoint('after-verified-reuse');
          writeLoopState({ port });
          log('server-recovery-verified', { port, serverPid });
          return port;
        }

        const first = recordedRelayCheck(expected);
        // A relay this check found gone is proved gone; one this loop stopped below is not taken as proof here.
        const goneBy = first.mayBeAlive ? null : first.alive ? 'reused' : 'not-alive';
        if (first.mayBeAlive) {
          if (expected.serverPid !== serverPid) {
            throw serverIdentityChanged('publish-recovery-owner', '게시 복구 중 검증하지 못한 server lock 소유자가 살아 있습니다.',
              { changed: serverPid === null || serverPid === undefined ? 'loop-none' : 'pid' });
          }
          assertPinnedServerLock(pin);
          await stopServer({ boundToFinalizationDeadline: true });
          d9Checkpoint('after-stop-server');
        } else if (serverChild?.pid === expected.serverPid
          // #265 B: an adopted relay that died (its pid possibly reused) is this lock's relay
          // only when this loop's identity of it matches what the lock recorded.
          || (serverAdopted && serverIdentity?.pid === expected.serverPid
            && serverIdentity.startTime === expected.serverStartTime)) {
          serverChild = null;
          serverIdentity = null; serverBindingVerified = null;
          serverPid = null;
          serverAdopted = false;
          serverStartupIdentityMissing = false;
        }

        const confirmed = assertPinnedServerLock(pin);
        if (recheckGoneRelay(confirmed, { site: 'publish-recovery-retire', goneBy }).mayBeAlive) {
          throw codedError('SERVER_STOP_UNCONFIRMED', '기존 서버가 살아 있어 lock을 지울 수 없습니다.');
        }
        d9Checkpoint('before-retire');
        retirePinnedServerLock(pin);
      }

      d9Checkpoint('before-ensure-server');
      const port = await ensureServer(sessionToken, {
        port: actualPort,
        stopAware: true,
        recovery: true,
      });
      d9Checkpoint('after-ensure-server');
      writeLoopState({ port });
      log('server-recovered', { port, serverPid });
      return port;
    } finally {
      closeServerLockPin(pin);
    }
  };

  // Failures are logged and returned (the review waiver reports them); callers that only
  // need the attempt ignore the result.
  const consumeTrainingNow = async ({ final = false } = {}) => {
    if (!trainingOn || !storeDir) return null;
    try {
      const consumed = await createTrainingControl({ storeDir })
        .consumeTrainingItems(root, { storeDir });
      // The pass that closes a game usually finds everything consumed already, so it leaves no other trace.
      if (final) log('training-consume-final', { failed: consumed.failed ?? 0 });
      if ((consumed.failed ?? 0) > 0) {
        log('training-consume-failed', { failed: consumed.failed });
        return { error: `FAILED_${consumed.failed}` };
      }
      return null;
    } catch (error) {
      log('training-consume-error', { code: error.code ?? 'ERROR' });
      return { error: error.code ?? 'ERROR' };
    }
  };

  const bindTrainingAttempt = (key, handle) => {
    if (!handle || typeof handle.terminate !== 'function') return handle;
    trainingAttempts.set(key, handle);
    Promise.resolve(handle.promise)
      .catch(() => {})
      .finally(() => {
        if (trainingAttempts.get(key) === handle) trainingAttempts.delete(key);
      });
    return handle;
  };

  const publishStopped = () => (
    finalizationDeadlineNs !== null && remainingMsUntil(finalizationDeadlineNs) <= 0
  );

  let machinePublishHalt = null;
  let annotationPublishHalt = null;

  const flushTrainingPublish = async () => {
    if (!trainingOn) return null;
    if (machinePublishHalt) return { error: machinePublishHalt, skipped: true };
    const loop = readLoopState();
    try {
      await flushMachinePublish(root, {
        gameEpoch: loop?.gameEpoch,
        storeDir,
        shouldStop: publishStopped,
        executePublish,
        retirePending: settleRejectedPendingAnnotation,
      });
    } catch (error) {
      log('training-publish-error', {
        code: error.code ?? 'ERROR',
        ...rejectionFieldsOf(error),
        ...(error.details ? { details: error.details } : {}),
      });
      if (error.code === 'TRAINING_MARK_FAILED'
        || error.code === 'TRAINING_FLUSH_NO_PROGRESS') {
        machinePublishHalt = error.code;
        appendNotice(`training machine publish halt: ${error.code}`);
      }
      return { error: error.code ?? 'ERROR' };
    }
    return null;
  };

  // A machine flush that failed is swallowed above (logged, its rows stay queued), so the annotation
  // flush must not send an annotation ahead of its own row (#478). The annotations stay queued; the
  // next flush that finds the row published (the next hand's pipeline, the finalize drain) sends them.
  const annotationHold = annotationHoldFor({ root });

  // Answers null (everything queued went), `{ error: <reason>, rows }` (this much stayed behind, whatever else went), or
  // `{ error: <code>, held }` when a publish failed, with what the flush's last judgment held back.
  const flushAnnotationPublish = async ({ rowsFirst = false, shouldStop = () => false } = {}) => {
    if (!trainingOn) return null;
    if (annotationPublishHalt) return { error: annotationPublishHalt, skipped: true };
    const loop = readLoopState();
    let held;
    const logHeld = () => { if (held) log('training-annotation-held', { reason: held.reason, rows: held.rows }); };
    try {
      await flushAnnotationEnvelope(root, {
        gameEpoch: loop?.gameEpoch,
        storeDir,
        shouldStop: () => publishStopped() || shouldStop(),
        hold: (read) => { held = annotationHold(read, { rowsFirst }); return held; },
        // The final flush asks before every publisher, the second try of one envelope included: one refused for another
        // publisher's lock is not started again once a stop is requested.
        executePublish: (args) => executePublish(args, { beforeStart: () => { if (shouldStop()) assertNotStopping(); } }),
        retirePending: settleRejectedPendingAnnotation,
        onNotice: appendNotice,
      });
    } catch (error) {
      log('training-annotation-publish-error', {
        code: error.code ?? 'ERROR',
        ...rejectionFieldsOf(error),
        ...(error.details ? { details: error.details } : {}),
      });
      if (error.code === 'TRAINING_MARK_FAILED'
        || error.code === 'TRAINING_FLUSH_NO_PROGRESS') {
        annotationPublishHalt = error.code;
        appendNotice(`training annotation publish halt: ${error.code}`);
      }
      logHeld();
      return { error: error.code ?? 'ERROR', ...(held === undefined ? {} : { held }) };
    }
    logHeld();
    return held ? { error: held.reason, rows: held.rows } : null;
  };

  const retryUnresolvedTrainingAttempt = async () => {
    if (machinePublishHalt || annotationPublishHalt) return { error: machinePublishHalt || annotationPublishHalt, skipped: true };
    try {
      await retryTrainingAttempt(root, {
        executePublish, storeDir, retirePending: settleRejectedPendingAnnotation,
      });
    } catch (error) {
      if (error.code === 'NO_ATTEMPT') return null;
      log('training-attempt-retry-error', {
        code: error.code ?? 'ERROR',
        ...rejectionFieldsOf(error),
        ...(error.details ? { details: error.details } : {}),
      });
      if (error.code === 'TRAINING_MARK_FAILED'
        || error.code === 'TRAINING_FLUSH_NO_PROGRESS') {
        machinePublishHalt = error.code;
        annotationPublishHalt = error.code;
        appendNotice(`training retry publish halt: ${error.code}`);
        throw error;
      }
      return { error: error.code ?? 'ERROR' };
    }
    return null;
  };

  const consumeTrainingFinal = () => consumeTrainingNow({ final: true });

  // The last annotation flush of a game: finalize step 5.5 and the review waiver's 'annotations' step.
  const flushAnnotationPublishFinal = annotationFlushAtFinalization({
    flush: flushAnnotationPublish,
    settle: flushTrainingPublish,
    // Out of time: the deadline, or a stop requested meanwhile (neither starts another publisher).
    stopped: () => publishStopped() || stopRequested,
    waiting: () => {
      try {
        const auth = createTrainingControl().loadAuthority(root);
        return auth ? annotationsToSend(auth).length : null;
      } catch {
        return null;
      }
    },
    notice: (text) => appendNotice(text),
  });

  const solveInFlight = new Set();

  const trackTrainingTask = (handNo, work) => {
    let task;
    task = Promise.resolve()
      .then(() => (typeof work === 'function' ? work() : work))
      .catch((error) => {
        log('training-error', { handNo, code: error.code ?? 'ERROR', ...(error.causeCode ? { causeCode: error.causeCode } : {}) });
      })
      .finally(() => trainingTasks.delete(task));
    trainingTasks.add(task);
    return task;
  };

  const evaluateForPipeline = (sessionDir, handNo, options = {}) => {
    const raw = typeof trainingHooks.evaluate === 'function'
      ? trainingHooks.evaluate(sessionDir, handNo, options)
      : defaultEvaluate(sessionDir, handNo, options);
    return bindTrainingAttempt(`${handNo}:evaluate`, toRunnerHandle(raw));
  };

  // solve 자식도 evaluate/explain과 같은 attempt 표에 올린다 — cutoff의 종료
  // 확인 절차가 그 표를 훑기 때문이다.
  const solveForPipeline = (task) => {
    const raw = typeof trainingHooks.solve === 'function'
      ? trainingHooks.solve(task)
      : defaultSolve(task);
    return bindTrainingAttempt(`${task.decisionId}:solve`, toRunnerHandle(raw));
  };

  const explainForPipeline = (evaluation) => {
    if (typeof trainingHooks.explain === 'function') {
      return bindTrainingAttempt(
        `${evaluation.evaluationId}:explain`,
        toRunnerHandle(trainingHooks.explain(evaluation)),
      );
    }
    if (resolverPromise) {
      // R2: hold the explanation until the background probe settles. Terminating
      // while waiting cancels the call before any child starts.
      let cancelled = false;
      let started = null;
      const waiting = {
        promise: settleUpperResolution().then(() => {
          if (cancelled || stopRequested) return null;
          // A pause (or the finalization priority) that closed while this
          // waited: start nothing and let the pipeline re-register the hand.
          if (!trainingMayExplain(evaluation.handNo)) return EXPLAIN_HELD;
          // #303: an explainer that cannot start now (a closed or unverified runtime) makes no
          // attempt, as when a direct call throws; only a started call's failure is final.
          try {
            started = explainForPipeline(evaluation);
          } catch {
            return EXPLAIN_NONE;
          }
          return started.promise;
        }),
        terminate: async () => {
          cancelled = true;
          return started ? started.terminate() : { confirmed: true };
        },
      };
      return bindTrainingAttempt(`${evaluation.evaluationId}:explain`, waiting);
    }
    // #303: no model to call is no attempt; the item stays unsealed for the cutoff.
    if (!upperAdapter || typeof upperAdapter.oneshotStart !== 'function') {
      return { promise: Promise.resolve(EXPLAIN_NONE), terminate: async () => ({ confirmed: true }) };
    }
    // 20초 예산이라 모델 기본 추론 강도로 부른다(`explanationCall`).
    const handle = upperAdapter.oneshotStart(explanationCall(evaluation));
    const wrapped = {
      promise: Promise.resolve(handle.done).then((completed) => {
        try {
          const parsed = JSON.parse(String(completed?.raw ?? '').trim());
          if (parsed.evaluationId !== evaluation.evaluationId) return null;
          return parsed.explanation;
        } catch {
          return null;
        }
      }),
      terminate: async () => {
        if (typeof handle.terminate !== 'function') return { confirmed: true };
        return handle.terminate();
      },
    };
    return bindTrainingAttempt(`${evaluation.evaluationId}:explain`, wrapped);
  };

  const startSolveTask = (task) => {
    if (!trainingOn) return;
    if (trainingAdmissionClosed && task.handNo !== finalizationPriorityHand) { queueDeferredHand(task.handNo); return; }
    // 권위의 solveTasks는 자식이 실제로 뜬 뒤에야 보인다. 그 사이에 같은
    // 파이프라인이 다시 돌면 같은 결정에 두 자식이 뜨므로 로컬 in-flight 집합이
    // 먼저 막는다.
    if (solveInFlight.has(task.decisionId)) return;
    solveInFlight.add(task.decisionId);
    solveHandOf.set(task.decisionId, task.handNo);
    const loop = readLoopState();
    let held = false;
    let accepted = false;
    trackTrainingTask(task.handNo, () => runSolveTask({
      ...task,
      gameEpoch: task.gameEpoch ?? loop?.gameEpoch,
      owner: task.owner ?? loop?.ownerSessionId,
      storeDir,
      solve: solveForPipeline,
      // A solve still queued on the solve lock when a pause closes the gate
      // leaves its pending entry as is (the SOLVE_CUTOFF path) and re-registers.
      shouldStop: () => {
        if (stopRequested || finalizationCutoff || resultWaitPassed()) return true;
        const closed = trainingAdmissionClosed && task.handNo !== finalizationPriorityHand;
        if (closed) held = true;
        return closed;
      },
      publish: async (kind) => {
        if (kind === 'machine') await flushTrainingPublish();
        if (kind === 'annotation') await flushAnnotationPublish();
      },
      consume: consumeTrainingNow,
    }).then((result) => { accepted = result?.ok === true; return result; }).finally(() => {
      solveInFlight.delete(task.decisionId);
      solveHandOf.delete(task.decisionId);
      // A solve that was held re-registers; one that accepted its evaluation
      // runs the hand's pipeline once more so the new item gets explained.
      if (held || accepted) readmitTrainingHand(task.handNo);
      else settleDeferredRecord(task.handNo);
    }));
  };

  const runTrainingPipeline = async (handNo) => {
    const loop = readLoopState();
    const result = await runHandPipeline({
      sessionDir: root,
      handNo,
      gameEpoch: loop.gameEpoch,
      owner: loop.ownerSessionId,
      storeDir,
      evaluate: evaluateForPipeline,
      explain: explainForPipeline,
      solverAdapterId,
      startSolve: startSolveTask,
      admit: () => trainingMayRun(handNo),
      admitExplain: () => trainingMayExplain(handNo),
      // #303: only a stop or the cutoff ends an explainer (a pause lets it finish), so an
      // attempt that comes back without text outside those is a finished, final failure.
      failureFinal: () => !stopRequested && !finalizationCutoff,
      publish: async (kind) => {
        if (kind === 'machine') await flushTrainingPublish();
        if (kind === 'annotation') await flushAnnotationPublish();
      },
      consume: consumeTrainingNow,
    });
    if (!result.ok) log('training-evaluate-failed', { handNo, code: result.code });
    return result;
  };

  const launchTrainingPipeline = (handNo) => {
    if (!trainingOn) return null;
    if (!trainingMayRun(handNo)) { queueDeferredHand(handNo); return null; }
    if (trainingInFlightHands.has(handNo)) return null;
    trainingInFlightHands.add(handNo);
    let result = null;
    const task = trackTrainingTask(handNo, async () => {
      try {
        result = await runTrainingPipeline(handNo);
        return result;
      } finally {
        trainingInFlightHands.delete(handNo);
        trainingTaskByHand.delete(handNo);
        // Same turn as the in-flight release, so a reopen in between cannot lose it.
        if (result?.deferred === true) readmitTrainingHand(handNo);
        else if (result?.ok === true) settleDeferredRecord(handNo);
        if (relaunchAfter.delete(handNo)) readmitTrainingHand(handNo);
      }
    });
    trainingTaskByHand.set(handNo, task);
    return task;
  };
  const joinOrLaunchTraining = (handNo) => trainingTaskByHand.get(handNo) ?? launchTrainingPipeline(handNo);

  // A hand whose work a pause held back: queue it while the gate is closed, or
  // register it now (after its running pipeline, if one is still going).
  const readmitTrainingHand = (handNo) => {
    if (!Number.isInteger(handNo) || stopRequested) return;
    // Past the result-wait time or the finalization cutoff nothing new starts
    // (the sweep may already list the children it ends); the record and
    // pending entries stay for the cutoff seal.
    const priority = finalizationPriorityHand !== null && handNo === finalizationPriorityHand;
    if ((trainingAdmissionClosed && !priority) || finalizationCutoff || resultWaitPassed()
      || (finalizationPriorityHand !== null && !priority)) queueDeferredHand(handNo);
    else if (trainingInFlightHands.has(handNo)) relaunchAfter.add(handNo);
    else launchTrainingPipeline(handNo);
  };

  // loop-state `trainingDeferredHands` is the durable copy of the queue: a hand
  // leaves it only once its pipeline has run through without deferring, so a
  // restart at any point still registers it (reconcile reads it back). Writes
  // happen inside work the pause barrier waits for, never after stop.
  const writeDeferredRecord = (change) => {
    if (stopRequested) return;
    const current = new Set((readLoopState()?.trainingDeferredHands ?? []).filter(Number.isInteger));
    const next = new Set(current);
    change(next);
    if (next.size === current.size && [...next].every((handNo) => current.has(handNo))) return;
    writeLoopState({ trainingDeferredHands: next.size ? [...next].sort((a, b) => a - b) : undefined });
  };
  // A hand leaves the record once nothing of it is queued or still running.
  const settleDeferredRecord = (handNo) => {
    if (admissionDeferredHands.has(handNo) || trainingInFlightHands.has(handNo)
      || [...solveHandOf.values()].includes(handNo)) return;
    writeDeferredRecord((set) => set.delete(handNo));
  };
  const queueDeferredHand = (handNo) => {
    if (!Number.isInteger(handNo) || stopRequested) return;
    admissionDeferredHands.add(handNo);
    writeDeferredRecord((set) => set.add(handNo));
  };

  const drainDeferredHands = () => {
    if (stopRequested || trainingAdmissionClosed || finalizationCutoff || resultWaitPassed() || finalizationPriorityHand !== null) return 0;
    const hands = [...admissionDeferredHands];
    admissionDeferredHands.clear();
    for (const handNo of hands) readmitTrainingHand(handNo);
    if (hands.length) log('training-admission-reopened', { hands });
    return hands.length;
  };
  // Closing records what is still running first: a pipeline or solve that is
  // about to be held back (or a stop/crash before it reports) is found again.
  const closeTrainingAdmission = () => {
    trainingAdmissionClosed = true;
    const running = [...trainingInFlightHands, ...solveHandOf.values()].filter(Number.isInteger);
    if (running.length) writeDeferredRecord((set) => { for (const handNo of running) set.add(handNo); });
  };
  // #300: a stop admits nothing new either, so it records what is still running the
  // same way. A pipeline it refuses (queued at the explain lock, or between items)
  // never reports, and a running explainer it ends leaves its item unsealed; the
  // next start must register those hands again. Hands are recorded, not items: like
  // a hand a pause held back, a recorded hand re-runs every item it has not sealed.
  // An attempt that came back is sealed either way (#303: a failure as explain-failed),
  // so those are exactly the items no attempt finished for. Returned as a patch for
  // requestStop's own ownership-checked stopping write, since writeDeferredRecord
  // writes nothing once a stop is requested.
  const deferredRecordAtStop = () => {
    const running = [...trainingInFlightHands, ...solveHandOf.values()].filter(Number.isInteger);
    if (!running.length) return {};
    const current = (readLoopState()?.trainingDeferredHands ?? []).filter(Number.isInteger);
    return { trainingDeferredHands: [...new Set([...current, ...running])].sort((a, b) => a - b) };
  };
  const openTrainingAdmission = () => { trainingAdmissionClosed = false; };
  const reopenTrainingAdmission = () => { openTrainingAdmission(); return drainDeferredHands(); };
  // Once the game is over the game-over branch registers held-back hands after
  // the last hand; anywhere else they go now.
  const reopenUnlessFinalizing = () => (gameOverPending ? openTrainingAdmission() : reopenTrainingAdmission());
  // Finalization: the last hand explains first. Its priority ends when its
  // pipeline is done; then the hands that yielded (held back by a pause or by
  // the priority) are registered — unless the cutoff has passed, in which case
  // they are sealed unavailable like any unfinished explanation.
  const lastHandBusy = (handNo) => trainingInFlightHands.has(handNo) || relaunchAfter.has(handNo)
    || admissionDeferredHands.has(handNo) || [...solveHandOf.values()].includes(handNo);
  const endFinalizationPriorityAfter = (handNo, lastTask) => {
    trackTrainingTask(null, async () => {
      await lastTask;
      // The last hand's solves and the re-run that explains their results count
      // too: hold the priority until nothing of that hand is running.
      while (lastHandBusy(handNo) && !stopRequested && !finalizationCutoff && !resultWaitPassed()) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (finalizationPriorityHand === handNo) {
        finalizationPriorityHand = null;
        finalizationPriorityDone = handNo;
      }
      drainDeferredHands();
    });
  };

  const settleTrainingTasks = async (deadlineNs) => {
    log('training-settle-start', {
      size: trainingTasks.size,
      producerOpen: trainingProducerOpen,
    });
    for (;;) {
      if (!trainingProducerOpen && trainingTasks.size === 0) {
        log('training-settle-return', { empty: true });
        return true;
      }
      const remaining = remainingMsUntil(deadlineNs);
      if (remaining <= 0) {
        log('training-settle-return', { timeout: true, pending: trainingTasks.size });
        return false;
      }
      if (trainingProducerOpen && trainingTasks.size === 0) {
        await settleOrTimeout(sleep(20), remaining);
        continue;
      }
      await settleOrTimeout(Promise.allSettled([...trainingTasks]), remaining);
    }
  };

  // R8/#25. training settle 직후·cutoff 마커 기록 전에 돈다. reveal 단계는 마커
  // 이후라 마지막 핸드 item이 pending이면 ANNOTATION_ORPHAN이 되고 리뷰 LLM과
  // 예산을 경합한다. 게시는 cutoff 뒤 annotation flush가 함께 처리한다.
  const sealExploitAtCutoff = async () => {
    if (!trainingOn) return;
    try {
      const players = readJsonOptional(playersPath, 'PLAYERS');
      const result = await sealExploitAnnotations({
        sessionDir: root,
        storeDir,
        players: Array.isArray(players) ? players : [],
      });
      log('training-exploit-sealed', result);
      if (result.skipped > 0) {
        appendNotice(`exploit 평가를 남기지 못한 결정 ${result.skipped}건 (상대 정책 없음 또는 평가 불가).`);
      }
    } catch (error) {
      // exploit annotation은 additive UI 정보다. cutoff 마커와 달리 없다고 해서
      // 계약이 깨지지는 않으므로 종료를 중단하지 않는다. 다만 조용히 사라지지도
      // 않게 사용자에게 notice로 남긴다.
      log('training-exploit-error', { code: error.code ?? 'ERROR' });
      appendNotice(`exploit 평가 실패: ${error.code ?? 'ERROR'}`);
    }
  };

  const sealUnfinishedExplanations = async () => {
    if (!trainingOn) return;
    let auth;
    try {
      auth = createTrainingControl({ storeDir }).loadAuthority(root);
    } catch (error) {
      log('training-unavailable-seal-error', { code: error.code ?? 'ERROR' });
      return;
    }
    if (!auth) return;
    for (const item of Object.values(auth.items)) {
      if (item.status !== 'evaluated' && item.status !== 'published') continue;
      const status = item.annotations?.explanation?.status;
      if (status === 'ready' || status === 'unavailable') continue;
      try {
        await createTrainingControl({ storeDir }).sealAnnotation(
          root,
          item.evaluationId,
          'explanation',
          'unavailable',
          { sealReason: 'cutoff' },
        );
      } catch (error) {
        log('training-unavailable-seal-error', { code: error.code ?? 'ERROR' });
      }
    }
  };

  const terminateTrainingChildren = async (deadlineNs) => {
    const handles = [...trainingAttempts.values()];
    const outcomes = await Promise.all(handles.map(async (handle) => {
      let invocation;
      try {
        invocation = handle.terminate();
      } catch (error) {
        invocation = Promise.reject(error);
      }
      const settled = await settleValueBeforeDeadline(invocation, deadlineNs);
      if (settled.error) {
        log('training-terminate-error', { code: settled.error.code ?? 'ERROR' });
      }
      return {
        confirmed: settled.settled && !settled.error && settled.value?.confirmed === true,
      };
    }));
    const confirmed = outcomes.every((row) => row.confirmed);
    const tasksSettled = await settleTrainingTasks(deadlineNs);
    let persisted = readPersistedSolver(root);
    if (persisted.state === 'live' || persisted.state === 'unreadable') {
      const killed = await settleValueBeforeDeadline(
        killSolverGroup(persisted.record?.pid, persisted.record?.startTime),
        deadlineNs,
      );
      if (killed.error) {
        log('training-solver-terminate-error', { code: killed.error.code ?? 'ERROR' });
      }
      persisted = readPersistedSolver(root);
    }
    const solverConfirmed = persisted.state === 'absent' || persisted.state === 'dead';
    if (!solverConfirmed) {
      log('training-solver-terminate-unconfirmed', { state: persisted.state });
    }
    return confirmed && tasksSettled && solverConfirmed;
  };

  const reconcileTrainingNow = async ({ finalizing = false } = {}) => {
    if (!trainingOn) return;
    trainingProducerOpen = true;
    try {
      // 이 프로세스가 들고 있지 않은 solve 점유는 죽은 사이드카의 잔해다.
      // 거두지 않으면 resume이 그 결정의 solve를 영원히 다시 열지 못하고
      // rollback guard도 영원히 닫힌다.
      try {
        const reaped = await createTrainingControl({ storeDir })
          .reapSolveTasks(root, { keepDecisionIds: [...solveInFlight] });
        if (reaped.reaped > 0) log('training-solve-task-reaped', reaped);
      } catch (error) {
        log('training-solve-task-reap-error', { code: error.code ?? 'ERROR' });
      }
      await retryUnresolvedTrainingAttempt();
      const engine = readJsonOptional(engineStatePath, 'ENGINE_STATE');
      const loop = readLoopState();
      const recon = await reconcileSession({
        sessionDir: root,
        gameEpoch: loop.gameEpoch,
        owner: loop.ownerSessionId,
        lastHand: engine?.lastHand ?? null,
      });
      const pendingHands = new Set();
      for (const miss of recon?.missing ?? []) {
        if (Number.isInteger(miss.handNo)) pendingHands.add(miss.handNo);
      }
      const pendingMap = recon?.pending ?? recon?.authority?.pending ?? {};
      for (const entry of Object.values(pendingMap)) {
        if (Number.isInteger(entry?.handNo)) pendingHands.add(entry.handNo);
      }
      const lastHandNo = engine?.lastHand?.handNo;
      if (Number.isInteger(lastHandNo) && lastHandNo >= 1) pendingHands.add(lastHandNo);
      if (stopRequested) return;
      // R1 (b): hands a pause held back (recorded, so a restart still has them;
      // an explanation that simply failed was sealed explain-failed and is not retried, #303).
      for (const handNo of readLoopState()?.trainingDeferredHands ?? []) {
        if (Number.isInteger(handNo)) pendingHands.add(handNo);
      }
      // At finalization the last hand has priority at the explain lock: the
      // others start now (evaluation and solves run before the cutoff) but
      // explain only after it. The last hand's pipeline is joined if the
      // game-over branch already started it.
      // In this process the game-over branch usually set (or already finished)
      // the priority; only a restart into finalization sets it here.
      const priorityHere = finalizing && Number.isInteger(lastHandNo) && lastHandNo >= 1
        && finalizationPriorityHand === null && finalizationPriorityDone !== lastHandNo;
      if (priorityHere) finalizationPriorityHand = lastHandNo;
      let lastTask = null;
      for (const handNo of pendingHands) {
        const task = handNo === lastHandNo ? joinOrLaunchTraining(handNo) : launchTrainingPipeline(handNo);
        if (handNo === lastHandNo) lastTask = task;
      }
      if (priorityHere) endFinalizationPriorityAfter(lastHandNo, lastTask);
      log('training-reconcile-registered', { hands: [...pendingHands] });
      await consumeTrainingNow();
    } catch (error) {
      log('training-reconcile-error', { code: error.code ?? 'ERROR' });
    } finally {
      trainingProducerOpen = false;
    }
  };

  let publishTail = Promise.resolve();
  const executePublish = async (args, { beforeStart = null } = {}) => {
    let release;
    const slot = new Promise((resolve) => { release = resolve; });
    const prev = publishTail;
    publishTail = slot;
    await prev.catch(() => {});
    try {
      beforeStart?.();
      return await executePublishUnlocked(args);
    } finally {
      release();
    }
  };

  const executePublishUnlocked = async (args) => {
    try {
      const out = await runPublish(args);
      reportHandReplay(out);
      if (out.hintDisposition === 'unverifiable') hintReadyLatch = false;
      return out;
    } catch (error) {
      if (error.code !== 'PUBLISH_FAILED' && error.code !== 'PUBLISH_REJECTED') throw error;
      // The relay is alive and judged this exact body; restarting or re-verifying it cannot
      // change that answer. Transport failures and every non-semantic refusal still recover.
      // Classification uses the error's own answer (ownRejectionOf), never an attached one.
      const rejection = ownRejectionOf(error);
      // #274: the first HTTP answer of this publication is recorded here, before anything
      // decides what follows — a semantic refusal the caller settles, a recovery that succeeds,
      // a retirement whose recheck answers differently. Closed fields only (the sanitized
      // status and code); the retirement's own evidence stays bound to the actual recheck.
      logRefusal(error, args);
      if (rejection && isSemanticPublishRejection(rejection.httpStatus, rejection.serverCode)) throw error;
      // #274: whatever ends this recovery — the deadline, relay verification, the retry's own
      // refusal — carries the first closed status/code of the refusal that started it beside
      // its own code (and a different retry answer as the one recheck tuple), so the run
      // failure, the applied-action metric and the cleanup diagnostics keep the first response.
      const first = error;
      const deadlineExceeded = () => finalizationDeadlineNs !== null && remainingMsUntil(finalizationDeadlineNs) <= 0;
      if (deadlineExceeded()) {
        throw preserveInitialRejection(codedError(
          'FINALIZATION_DEADLINE_EXCEEDED',
          'finalization 공통 deadline이 만료됐습니다.',
          { cause: error },
        ), first);
      }
      try {
        await recoverServerForPublish();
      } catch (recoveryError) {
        if (deadlineExceeded()) {
          throw preserveInitialRejection(codedError(
            'FINALIZATION_DEADLINE_EXCEEDED',
            'finalization 공통 deadline이 만료됐습니다.',
            { cause: recoveryError },
          ), first);
        }
        throw preserveInitialRejection(recoveryError, first);
      }
      try {
        d9Checkpoint('before-retry');
      } catch (checkpointError) {
        throw preserveInitialRejection(checkpointError, first);
      }
      // #274: the automatic resend is bound to EXACTLY the record the failed POST carried —
      // the closed identity the publisher reported with its failure, captured before the
      // recovery above awaited anything. The publisher enforces it under its lock before any
      // POST (ATTEMPT_CHANGED leaves a replacement record unsent and intact), and the accepted
      // reply must name that same body before the caller may mark anything from it. A failure
      // that reported no identity cannot be resent safely: it fails closed with its own code.
      const bound = boundAttemptOf(first);
      const alreadyBound = args.includes('--expect-attempt-sha256') || args.includes('--retire-rejected');
      if (!alreadyBound && !bound) {
        throw preserveInitialRejection(codedError(
          'RETRY_BINDING_REQUIRED',
          '실패한 게시가 보낸 본문의 identity를 보고하지 않아 자동 재전송을 묶을 수 없습니다. 기록은 보존됩니다.',
          { cause: first },
        ), first);
      }
      const retryArgs = [
        ...(args.includes('--retry') ? args : [...args, '--retry']),
        ...(alreadyBound ? [] : ['--expect-attempt-sha256', bound.bodySha256, '--expect-game-epoch', bound.expectedGameEpoch]),
      ];
      let retried;
      try {
        retried = await runPublish(retryArgs);
      } catch (retryError) {
        // The resend's own HTTP answer — the first one when the failure that started this
        // recovery was a transport failure — is recorded the same way, before any caller
        // settles it (a retirement whose resend is then accepted leaves no other trace of it).
        logRefusal(retryError, retryArgs);
        throw preserveInitialRejection(retryError, first);
      }
      if (!alreadyBound && (retried?.bodySha256 !== bound.bodySha256 || retried?.publishId !== bound.publishId)) {
        throw preserveInitialRejection(codedError(
          'RETIRE_RESULT_UNBOUND',
          '재전송 결과가 실패한 게시의 본문과 일치하지 않아 아무것도 표시하지 않았습니다.',
          { cause: first },
        ), first);
      }
      reportHandReplay(retried);
      return retried;
    }
  };

  // #274: one publisher invocation's own sanitized HTTP answer, persisted in the owned loop log
  // with closed fields only — the status, the allowlisted code, and which kind of invocation
  // answered (an ordinary send, a --retry, a resend bound to a recorded body, a retirement).
  // Nothing of the relay's text, the body, the token or any path. Logged once per invocation,
  // at the boundary that observed it; a transport failure has no answer and logs nothing here.
  function logRefusal(error, args) {
    const own = ownRejectionOf(error);
    if (!own) return false;
    log('publish-refused', {
      code: error.code, httpStatus: own.httpStatus, serverCode: own.serverCode,
      retry: args.includes('--retry'), bound: args.includes('--expect-attempt-sha256'), retire: args.includes('--retire-rejected'),
    });
    return true;
  }

  // The closed identity of the record a failed POST carried, as the publisher reported it.
  function boundAttemptOf(error) {
    const attempt = error?.envelope?.attempt;
    if (!attempt || typeof attempt !== 'object') return null;
    if (!/^[0-9a-f]{64}$/.test(attempt.bodySha256 ?? '') || !/^[0-9a-f]{64}$/.test(attempt.expectedGameEpoch ?? '')
      || !Number.isSafeInteger(attempt.publishId) || attempt.publishId < 1) return null;
    return { bodySha256: attempt.bodySha256, publishId: attempt.publishId, expectedGameEpoch: attempt.expectedGameEpoch };
  }

  // #274: a recorded explanatory attempt (annotations alone) that the relay keeps refusing
  // must not hold every later publish hostage. Retire it only for a retirable refusal of that
  // exact body (RETIRABLE_ANNOTATION_REJECTIONS), from the re-verified relay, with durable
  // evidence (see retireRejectedAnnotationAttempt). Returns true when the attempt is settled;
  // false when this is not an annotation attempt or the refusal was not semantic (the
  // caller keeps its own error); throws PENDING_ANNOTATION_BLOCKED for a semantic refusal
  // that is not retirable — the attempt and the queue stay as they are.
  const settleRejectedPendingAnnotation = async (error) => {
    // The refusal to settle is this error's own answer; an earlier tuple a recovery boundary
    // attached (a first nonsemantic refusal before this retry's semantic one, for example) is
    // kept for diagnostics but never decides whether this refusal is retirable.
    const rejection = ownRejectionOf(error);
    if (!rejection || !trainingOn) return false;
    // Test seam: a deterministic point before this caller's first read of the record.
    await opts.beforeRetirementRead?.();
    let record = null;
    let absent = false;
    try {
      record = readRecordedAttemptJson();
      absent = record === null;
    } catch (readError) {
      // A syntax-invalid record is the publisher's to classify (BAD_ATTEMPT): nothing to retire
      // here. An entry in doubt (special file, link, oversize) is a closed failure that keeps
      // the first refusal beside it; nothing is sent, disposed or removed on it.
      if (readError?.code === 'BAD_PUBLISH_ATTEMPT') return false;
      throw readError;
    }
    if (absent) {
      // An ABSENT record may have been settled by a competing retirement before this read:
      // only its verified evidence — surviving, or already consumed and proven by the exact
      // identity the publisher reported for the refused attempt against the durable audit and
      // disposition — settles anything. The helper sends nothing for an absent record.
      assertNotStopping();
      const settled = await retireRejectedAnnotationAttempt(root, {
        executePublish, storeDir, expectedAttempt: boundAttemptOf(error),
      });
      return settled.settledElsewhere === true;
    }
    if (!isAnnotationOnlyAttempt(record)) return false;
    if (!isRetirableAnnotationRejection(rejection.httpStatus, rejection.serverCode)) {
      if (!isSemanticPublishRejection(rejection.httpStatus, rejection.serverCode)) return false;
      throw codedError(
        'PENDING_ANNOTATION_BLOCKED',
        '해소되지 않은 학습 설명 게시를 서버가 거부했고 안전하게 폐기할 수 없어 멈춥니다. 기록은 보존됩니다.',
        { cause: error, details: { ...rejection, pending: 'annotation' } },
      );
    }
    assertNotStopping();
    // Test seam: a deterministic point between this caller's presence read and the helper's
    // own read of the record.
    await opts.beforeRetirementHelper?.();
    const settled = await retireRejectedAnnotationAttempt(root, {
      executePublish,
      storeDir,
      verifyRelay: recoverServerForPublish,
      // The identity recoverServerForPublish just proved; the publisher re-checks it around
      // the exact retiring POST and refuses to retire for any other relay.
      relayBinding: () => serverBindingVerified,
      onRetired: (info) => log('training-annotation-retired', info),
      // The refused request's own closed identity, in this branch too: a competitor may
      // complete this very retirement between the read above and the helper's read (record
      // and evidence both gone) — only that identity, proven against the durable audit and
      // disposition, settles it then; a replacement record is never sent or marked by this caller.
      expectedAttempt: boundAttemptOf(error),
    });
    return settled.retired === true || settled.published === true || settled.settledElsewhere === true;
  };

  let hintReadyLatch = true;
  const hintControl = createHintControl({sessionDir:root,runCli:args=>runCliBeforeResultCutoff(args),
    enabled:()=>opts.hints==='on',
    isFatal:isFatalRuntimeFailure,
    assertActive:()=>{assertNotStopping();if(finalizationCutoff) throw codedError('PLAYTIME_PUBLISH_STOPPED','hint cutoff');},log,
    ready:async()=>{
      try {
        const lock=readJsonOptional(path.join(root,'lock.json'),'SERVER_LOCK');
        if (!lock?.port) return false;
        const call=boundedRelayCall(1000,{reason:relayCallTimedOut});
        try {
          const response=await call.settle(fetch(`http://127.0.0.1:${lock.port}/api/health`,{headers:{'x-session-token':lock.sessionToken},signal:call.signal}));
          const health=await call.settle(response.json());
          hintReadyLatch=response.ok && health.capabilities?.preActionHints===1 && health.capabilities?.preActionHintsReady===true;
        } finally { call.release(); }
      } catch {hintReadyLatch=false;}
      return hintReadyLatch;
    }});
  const prepareHintEnvelope = envelope => hintControl.prepare(envelope);
  const turnPath = path.join(root, '.turn.json');

  const snapshotViewGameOver = () => (
    readJsonOptional(coachSnapshotPath, 'UI_SNAPSHOT')?.view?.gameOver === true
  );

  const ensureGameOverViewPublished = async ({ recover = true } = {}) => {
    const publish = recover ? executePublish : runPublish;
    const engine = readJsonOptional(engineStatePath, 'ENGINE_STATE');
    if (engine?.gameOver !== true) return;
    for (let step = 0; step < 4; step += 1) {
      if (snapshotViewGameOver()) return;
      try {
        if (fs.existsSync(publishAttemptPath)) {
          if (!fs.existsSync(turnPath)) writeJsonAtomic(turnPath, { ok: true });
          await publish(['--from', turnPath, '--retry']);
          continue;
        }
        const envelope = await runCli(['step']);
        writeJsonAtomic(turnPath, envelope);
        await publish(['--from', turnPath, '--view-only']);
      } catch (error) {
        if (error.code === 'ATTEMPT_PENDING') continue;
        if (recover && error.code === 'PUBLISH_REJECTED'
          && await settleRejectedPendingAnnotation(error).catch(() => false)) continue;
        appendNotice(`gameOver 뷰 게시 실패: ${error.code ?? 'ERROR'}`);
        return;
      }
    }
  };

  const publishAbortEndView = async () => {
    let pin;
    try {
      const engine=readJsonOptional(engineStatePath,'ENGINE_STATE');
      if(engine?.result!=='abort' || engine.gameOver!==true || !serverIdentity || !serverPid)return;
      pin=openServerLockPin();
      if(!pin)return;
      const lock=assertPinnedServerLock(pin);
      if(lock.sessionToken!==engine.sessionToken || lock.serverPid!==serverPid ||
        serverIdentity.pid!==serverPid || serverStartTimeOf(serverPid)!==serverIdentity.startTime || !processAlive(serverPid))return;
      await assertServerBinding(lock);
      assertPinnedServerLock(pin);
      if(serverStartTimeOf(serverPid)!==serverIdentity.startTime)return;
      await ensureGameOverViewPublished({ recover: false });
    } catch(error) {
      appendNotice(`중도 종료 뷰 게시를 생략했습니다: ${error.code??'ERROR'}`);
    } finally {closeServerLockPin(pin);}
  };

  const humanDeadline = (next, { renew = false } = {}) => {
    const timeoutMs = Number(opts.actionTimeoutMs) || 0;
    if (timeoutMs <= 0 || next?.kind !== 'user') return null;
    let humanTurn = readLoopState()?.humanTurn;
    if (renew || !humanTurn || humanTurn.decisionId !== next.decisionId) {
      humanTurn = {decisionId:next.decisionId, playerId:next.toAct, deadlineAt:Date.now()+timeoutMs};
      writeLoopState({humanTurn});
    }
    return humanTurn;
  };

  const publishEnvelope = async (envelope, flags = []) => {
    // §9.2 (3): the cutoff stops new play-time publishers locally, before the authority
    // flag exists. Coach seals keep flowing through executeCoachPublish under a deadline.
    if (finalizationCutoff) {
      throw codedError('PLAYTIME_PUBLISH_STOPPED', 'game-over cutoff 이후 play-time 게시를 시작하지 않습니다.');
    }
    envelope = await prepareHintEnvelope(envelope);
    let hold = null;
    // The hand that ends the game holds too, so its runout and showdown are seen before
    // the final screen; the loop never waits on that one (finalization goes on at once).
    if (envelope.handOver === true && !flags.includes('--view-only') && !flags.includes('--retry')) {
      const events = envelope.events ?? [];
      const runoutStreets = events.some(event => event.type === 'showdown' || event.type === 'pot_award')
        ? events.filter(event => event.type === 'street').length : 0;
      const start = paceNow();
      const until = start + resultHoldMs + runoutStreets * pace.runoutStepMs;
      if (until > start) {
        hold = { handNo: envelope.view?.handNo ?? envelope.handNo, startAt: new Date(start).toISOString(), until: new Date(until).toISOString(), runoutStepMs: pace.runoutStepMs, runoutStreets };
        flags = [...flags, '--result-hold', [hold.handNo, hold.startAt, hold.until, hold.runoutStepMs, hold.runoutStreets].join('|')];
      }
    }
    if (envelope.view !== undefined && !flags.includes('--retry') && timedLevelsOf()) {
      checkpointPlayClock();
      const levelClock = levelClockFlagFor(envelope);
      if (levelClock) flags = [...flags, '--level-clock', levelClock];
    }
    writeJsonAtomic(turnPath, envelope);
    const timeoutMs = Number(opts.actionTimeoutMs) || 0;
    const hasDeadline = flags.some((flag) => flag === '--turn-deadline' || String(flag).startsWith('--turn-deadline'));
    if (timeoutMs > 0 && envelope.next?.kind === 'user' && !hasDeadline) {
      const deadline = humanDeadline(envelope.next);
      flags = ['--turn-deadline', `${deadline.decisionId}:${new Date(deadline.deadlineAt).toISOString()}`, ...flags];
    }
    let currentArgs = ['--from', turnPath, ...flags];
    let args = currentArgs;
    let resolvingPending = false;
    const recovered = new Set();
    let out;
    // Register before invoking the publisher: the browser can receive the hold
    // before its ACK returns. Keep any skip/pause admitted in that interval.
    const registeredHold = hold && !envelope.gameOver ? { handNo: hold.handNo, until: Date.parse(hold.until), skipped: pauseRequested } : null;
    if (registeredHold) resultHoldState = registeredHold;
    try {
      for (;;) {
        try {
          // A drain (--retry after ATTEMPT_PENDING) publishes whatever recorded body the
          // publisher finds under its own lock — never the current turn: a retry without a
          // record is NO_ATTEMPT (handled below), and the record it finds may be one another
          // publisher installed after this loop last looked. So a successful drain never counts
          // as this transition's publication, whatever the file looked like beforehand: the
          // current args are always published next, in order, without repeating the engine step.
          out = await executePublish(args);
          if (resolvingPending) {
            resolvingPending = false;
            args = currentArgs;
            continue;
          }
          break;
        } catch (error) {
          const code = error.code;
          if (code === 'NO_ATTEMPT' && resolvingPending) {
            resolvingPending = false;
            args = currentArgs;
            continue;
          }
          if (recovered.has(code)) throw error;
          if (code === 'PUBLISH_REJECTED') {
            recovered.add(code);
            let settled;
            try {
              settled = await settleRejectedPendingAnnotation(error);
            } catch (failure) {
              // The recovery failed for its own reason (relay verification, retirement,
              // evidence): that failure is the answer, carrying this first refusal's closed
              // status/code beside it rather than in place of it.
              throw preserveInitialRejection(failure, error);
            }
            if (!settled) throw error;
            log('publish-recovery', { code, mode: 'retire-rejected-annotation' });
            // A caller that only asked to settle the recorded body is done; otherwise the
            // current transition still has to be published, normally and in order.
            if (resolvingPending || !currentArgs.includes('--retry')) {
              resolvingPending = false;
              args = currentArgs;
              continue;
            }
            out = { ok: true, retired: true, applied: false };
            break;
          }
          if (code === 'ATTEMPT_PENDING') {
            recovered.add(code);
            assertNotStopping();
            await opts.attemptPendingCheckpoint?.();
            assertNotStopping();
            resolvingPending = true;
            args = ['--from', turnPath, '--retry'];
            continue;
          }
          if (code === 'BAD_ATTEMPT' || code === 'BAD_ATTEMPT_VERSION') {
            recovered.add(code);
            assertNotStopping();
            const pendingPath = path.join(root, '.publish-attempt.json');
            try { fs.unlinkSync(pendingPath); } catch (unlinkError) {
              if (unlinkError.code !== 'ENOENT') throw unlinkError;
            }
            assertNotStopping();
            const synchronized = await runCli(['step']);
            assertNotStopping();
            writeJsonAtomic(turnPath, await prepareHintEnvelope(synchronized));
            const lastNo = readJsonOptional(engineStatePath, 'ENGINE_STATE')?.lastHand?.handNo;
            if (Number.isInteger(lastNo) && lastNo >= 1) unionReplayPending([lastNo]);
            if (resultHoldState === registeredHold) resultHoldState = null;
            hold = null;
            const recoveryFlags = flags.filter((flag,index) => flag !== '--retry' && flag !== '--view-only'
              && flag !== '--result-hold' && flags[index-1] !== '--result-hold'
              && flag !== '--turn-deadline' && flags[index-1] !== '--turn-deadline' && !String(flag).startsWith('--turn-deadline='));
            const recoveredDeadline=humanDeadline(synchronized.next);
            if(recoveredDeadline)recoveryFlags.push('--turn-deadline',`${recoveredDeadline.decisionId}:${new Date(recoveredDeadline.deadlineAt).toISOString()}`);
            currentArgs = ['--from', turnPath, '--view-only', ...recoveryFlags];
            args = currentArgs;
            resolvingPending = false;
            log('publish-recovery', { code, mode: 'view-only-resync' });
            continue;
          }
          if (code === 'BAD_SNAPSHOT') {
            recovered.add(code);
            await recoverServerForPublish();
            assertNotStopping();
            const snapshotPath = path.join(root, 'ui-snapshot.json');
            try { fs.unlinkSync(snapshotPath); } catch (unlinkError) {
              if (unlinkError.code !== 'ENOENT') throw unlinkError;
            }
            assertNotStopping();
            log('publish-recovery', { code, mode: 'snapshot-rebuild' });
            continue;
          }
          if (code === 'PUBLISH_ID_REUSED') {
            recovered.add(code);
            assertNotStopping();
            appendNotice('publishId 재사용 감지: 새 id로 재게시');
            log('publish-recovery', { code, mode: 'fresh-id-republish' });
            continue;
          }
          if (code === 'LOCK_TIMEOUT') {
            recovered.add(code);
            assertNotStopping();
            log('publish-recovery', { code, mode: 'retry-once' });
            continue;
          }
          if (code === 'NO_LOCK') {
            recovered.add(code);
            await recoverServerForPublish();
            assertNotStopping();
            log('publish-recovery', { code, mode: 'server-lock-rebuild' });
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      if (resultHoldState === registeredHold) resultHoldState = null;
      throw error;
    }
    if (envelope.view !== undefined && !flags.includes('--view-only') && !flags.includes('--retry')) lastPlayPublishAt = paceNow();
    const patch = {};
    if (Number.isInteger(out.publishId)) patch.lastPublishId = out.publishId;
    if (Number.isInteger(out.handNo)) patch.handNo = out.handNo;
    if (Object.keys(patch).length) writeLoopState(patch);
    return out;
  };

  const runAtomicStepPublish = async (stepArgs, publishFlags = [], actionAck) => {
    const atomicUnit = beginAtomicTransition();
    try {
      const envelope = await runCli(stepArgs);
      reportDecisionMetaDropped(envelope, stepArgs[1]);
      const flags = typeof publishFlags === 'function' ? publishFlags(envelope) : publishFlags;
      return await publishEnvelope(actionAck ? { ...envelope, actionAck } : envelope, flags);
    } finally {
      atomicUnit.finish();
    }
  };

  const waitFlags = () => managed ? [] : ['--wait', '--wait-ms', String(waitMs)];

  const coachSnapshotPath = path.join(root, 'ui-snapshot.json');
  const coachStatsPath = (handNo) => path.join(root, `.coach-stats-${handNo}.json`);
  const coachHandPath = (handNo) => path.join(root, `.coach-hand-${handNo}-redacted.json`);
  const coachReplayPath = (handNo) => path.join(root, `.coach-hand-${handNo}-replay.json`);
  const coachDenyPath = (handNo) => path.join(root, `.coach-deny-${handNo}.json`);
  const coachAuthorityPath = path.join(root, '.coach-authority.json');
  const coachAttemptKey = (handNo, generation) => `${handNo}:${generation}`;

  // D2/FO-1: the single transition every coach-attempt termination site must go
  // through. A record leaves coachAttempts only on confirmed close evidence (or when
  // it never had a handle); a rejected/unconfirmed terminate() leaves it in place so a
  // later terminate attempt (heartbeat remediation, finalize cutoff, persisted
  // reclaim) can still confirm it. `finally` blocks must not delete unconditionally.
  const settleCoachAttemptRecord = (record, termination) => {
    if (!record) return record;
    const confirmed = !record.handle || termination?.confirmed === true;
    if (confirmed) {
      const key = coachAttemptKey(record.handNo, record.generation);
      if (coachAttempts.get(key) === record) coachAttempts.delete(key);
    }
    return record;
  };

  // #192 I3: the single entry point every coach-attempt termination site must call instead
  // of `record.handle.terminate()` directly. Two sites can race to terminate the exact same
  // attempt (e.g. the pipeline's own null-identity branch awaiting its termination while
  // `terminateLiveCoachGenerations` independently terminates the same record at finalize) —
  // without sharing, both would call the underlying `terminate()` a second time for one
  // child. This stores the in-flight promise on the record itself so every concurrent
  // caller gets the exact same result from one underlying call, applies
  // `settleCoachAttemptRecord` when it settles, and — only when the result is unconfirmed
  // (including a rejection) — clears the in-flight promise so a later, sequential call (a
  // different call site, after this one has already returned) can still retry. A confirmed
  // result is left in place: the record is already gone from `coachAttempts` at that point,
  // and a stray later call on the same record object should never re-invoke terminate().
  const terminateCoachAttempt = (record) => {
    if (!record) return Promise.resolve({ confirmed: false });
    if (!record.handle || typeof record.handle.terminate !== 'function') {
      const termination = { confirmed: false };
      settleCoachAttemptRecord(record, termination);
      return Promise.resolve(termination);
    }
    if (record.terminating) return record.terminating;
    const shared = (async () => record.handle.terminate())().then(
      (termination) => {
        settleCoachAttemptRecord(record, termination);
        if (termination?.confirmed === true) {
          // #192 O2: this attempt never reached bind-handle (identity was never durably
          // provable), so the authority row still has a null handle. Without this, the row's
          // only persisted evidence is `intent`/`identity-unavailable`, and a later,
          // independent classifier pass (this instance's own persisted closure, or a future
          // resume) has no way to know this exact instance already confirmed the close — it
          // judges the row unresolved (e) and finalize halts despite the child being gone.
          if (record.bound !== true && record.exactResultPath && record.spawnTuple) {
            const sidecarPath = coachSpawnEvidencePath(record.exactResultPath);
            if (sidecarPath) {
              try {
                writeSpawnEvidence(sidecarPath, { phase: 'closed-confirmed', ...record.spawnTuple });
              } catch { /* best effort; the classifier's own fail-closed (e) still applies */ }
            }
          }
        } else {
          record.terminating = null;
        }
        return termination;
      },
      (error) => {
        record.terminating = null;
        throw error;
      },
    );
    record.terminating = shared;
    return shared;
  };

  const semanticChildPayload = (envelope) => {
    const payload = { ...envelope };
    delete payload.ok;
    delete payload.events;
    delete payload.stateVersion;
    return payload;
  };

  const appendNotice = (message) => {
    const state = readLoopState();
    if (!state) return;
    const notices = Array.isArray(state.notices) ? [...state.notices] : [];
    if (!notices.includes(message)) notices.push(message);
    writeLoopState({ notices });
  };

  const replayPendingPath = path.join(root, '.replay-pending.json');

  const readReplayPendingNos = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(replayPendingPath, 'utf8'));
      if (!Array.isArray(raw?.handNos)) return [];
      return raw.handNos.filter((value) => Number.isInteger(value) && value >= 1);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      log('replay-pending-unreadable', { code: error.code ?? 'PARSE' });
      appendNotice('replay-pending unreadable; treated as empty');
      return [];
    }
  };

  const unionReplayPending = (handNos) => {
    const seen = new Set();
    const next = [];
    for (const value of [...readReplayPendingNos(), ...(handNos ?? [])]) {
      if (!Number.isInteger(value) || value < 1 || seen.has(value)) continue;
      seen.add(value);
      next.push(value);
    }
    writeJsonAtomic(replayPendingPath, { handNos: next });
    return next;
  };

  const completedReplayHandNos = (engine) => {
    const nos = [];
    const handsDir = path.join(root, 'hands');
    try {
      for (const name of fs.readdirSync(handsDir)) {
        const match = /^hand-(\d+)\.json$/.exec(name);
        if (match) nos.push(Number(match[1]));
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const lastNo = engine?.lastHand?.handNo;
    if (Number.isInteger(lastNo) && lastNo >= 1) nos.push(lastNo);
    return nos;
  };

  const reportDecisionMetaDropped = (envelope, playerId) => {
    const code = envelope?.meta?.dropped;
    if (typeof code !== 'string' || code === '') return;
    log('decision-meta-dropped', { code, playerId });
    appendNotice(`decision-meta dropped: ${code}`);
  };

  const reportHandReplay = (out) => {
    const report = out?.handReplay;
    if (!report || typeof report !== 'object') return;
    for (const entry of report.markers ?? []) {
      const handNo = entry?.handNo ?? entry;
      const reason = entry?.reason ?? 'REPLAY_UNAVAILABLE';
      log('hand-replay-marker', { handNo, reason });
      appendNotice(`handReplay marker hand ${handNo}: ${reason}`);
    }
    for (const handNo of report.conflicts ?? []) {
      log('hand-replay-conflict', { handNo });
      appendNotice(`handReplay conflict hand ${handNo}`);
    }
  };

  const captureCoachStats = async (label, { beforeResultCutoff = false } = {}) => {
    const runner = beforeResultCutoff ? runCliBeforeResultCutoff : runCli;
    const captured = semanticChildPayload(await runner(['stats']));
    const filePath = label === 'owner'
      ? path.join(root, '.coach-owner-stats.json')
      : coachStatsPath(label);
    writeJsonAtomic(filePath, captured);
    return { path: filePath, raw: fs.readFileSync(filePath, 'utf8') };
  };

  const captureCoachHand = async (handNo, { beforeResultCutoff = false } = {}) => {
    const runner = beforeResultCutoff ? runCliBeforeResultCutoff : runCli;
    const captured = semanticChildPayload(await runner(['hand', String(handNo), '--redacted']));
    const filePath = coachHandPath(handNo);
    writeJsonAtomic(filePath, captured);
    return { path: filePath, raw: fs.readFileSync(filePath, 'utf8') };
  };

  const captureCoachReplay = async (handNo, { beforeResultCutoff = false } = {}) => {
    const runner = beforeResultCutoff ? runCliBeforeResultCutoff : runCli;
    const captured = semanticChildPayload(await runner(['hand', String(handNo), '--replay']));
    const filePath = coachReplayPath(handNo);
    writeJsonAtomic(filePath, captured);
    return { path: filePath, raw: fs.readFileSync(filePath, 'utf8') };
  };

  const captureCoachInputs = async (handNo, prepared = null) => {
    if (prepared) return prepared;
    // reserve consumes the stats file synchronously. Captures therefore finish before
    // the first reservation, and the exact bytes written here are reused in the prompt.
    const hand = await captureCoachHand(handNo, { beforeResultCutoff: true });
    const replay = await captureCoachReplay(handNo, { beforeResultCutoff: true });
    const stats = await captureCoachStats(handNo, { beforeResultCutoff: true });
    return { hand, replay, stats };
  };

  const fullHandRecord = (handNo) => {
    const engine = readJsonOptional(engineStatePath, 'ENGINE_STATE');
    if (engine?.lastHand?.handNo === handNo) return engine.lastHand;
    const archivePath = path.join(root, 'hands', `hand-${String(handNo).padStart(4, '0')}.json`);
    return readJsonOptional(archivePath, 'HAND_RECORD');
  };
  // Issue 406: a hand the final review reads as evidence (the machine review and the play
  // report's checks) is this game's: through the record allow-list and under the game's
  // rules (its ante, or none). Any other throws, and is left out as a missing archive is.
  const gameHandRecord = (handNo, engine) => {
    const record = fullHandRecord(handNo);
    if (!record) return record;
    rulesOfRecord(record);
    if (!recordOfGameHolds(engine?.config, record)) throw codedError('HAND_RECORD_INVALID', `핸드 ${handNo} 기록이 이 게임의 규칙과 맞지 않습니다.`);
    return record;
  };

  // #288: the hands the host was dealt, counted the way engine stats count them (a
  // player is in a hand's sample when the hand dealt them holes). A host who busted
  // while others played on holds fewer than the completed hands. A record that cannot
  // be read is not guessed at: the count is then unavailable (null).
  const hostDealtTally = (completed) => {
    let dealt = 0;
    for (let handNo = 1; handNo <= completed; handNo += 1) {
      let record;
      try {
        record = fullHandRecord(handNo);
      } catch {
        return { unavailableHandNo: handNo };
      }
      const holes = record?.holes;
      if (record?.handNo !== handNo || !holes || typeof holes !== 'object' || Array.isArray(holes)) {
        return { unavailableHandNo: handNo };
      }
      if (Object.hasOwn(holes, HOST_ID)) dealt += 1;
    }
    return { dealt };
  };
  const hostDealtHandsThrough = (completed) => hostDealtTally(completed).dealt ?? null;

  // 규칙 자체는 게시 계약이 갖는다 — 서버의 deny 수집기와 같은 코드여야 한다.
  const coachForbiddenDetailed = (handNo) => collectPrivateLiteralsDetailed({
    players: readJsonOptional(playersPath, 'PLAYERS'),
    engineState: readJsonOptional(engineStatePath, 'ENGINE_STATE'),
    records: [fullHandRecord(handNo)],
  }, { alwaysDenyHumanSeats: true });

  const coachForbiddenLiterals = (handNo) => {
    const { cards, others } = coachForbiddenDetailed(handNo);
    return [...new Set([...cards, ...others])];
  };

  const replayPublicCards = (replay) => {
    const cards = new Set();
    for (const row of Object.values(replay?.holes ?? {})) {
      for (const card of row ?? []) cards.add(String(card));
    }
    for (const card of replay?.board ?? []) cards.add(String(card));
    return cards;
  };

  const writeCoachDeny = (handNo) => {
    const literals = coachForbiddenLiterals(handNo);
    const players = readJsonOptional(playersPath, 'PLAYERS');
    const roster = Array.isArray(players) ? players : (Array.isArray(players?.players) ? players.players : []);
    const aiCount = aiRowsOf(roster).length;
    if (literals.length === 0 && aiCount !== 0) {
      throw codedError('BAD_COACH_DENY', `핸드 ${handNo} private literal deny 목록이 비어 있습니다.`);
    }
    const filePath = coachDenyPath(handNo);
    writeJsonAtomic(filePath, literals);
    return { path: filePath, literals };
  };

  const parseCapturedHand = (raw) => {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };

  const processPracticeFocus = (raw) => {
    try {
      const parsed = JSON.parse(raw);
      const goal = parsed?.goal && typeof parsed.goal === 'object' && !Array.isArray(parsed.goal)
        ? {
          id: parsed.goal.id ?? null,
          recommendedDrill: parsed.goal.recommendedDrill ?? null,
          severity: parsed.goal.severity ?? null,
          sampleWeight: parsed.goal.sampleWeight ?? parsed.goal.confidence ?? null,
          reason: parsed.goal.reason ?? null,
        }
        : null;
      return JSON.stringify({
        origin: parsed?.origin ?? null,
        focus: parsed?.focus ?? null,
        goal,
      });
    } catch {
      return '없음';
    }
  };

  const eligibleProcessInput = (input) => ({
    schemaVersion: input.schemaVersion,
    hands: input.hands.map((hand) => ({
      schemaVersion: hand.schemaVersion, handNo: hand.handNo,
      decisions: hand.decisions.filter((decision) => decision.processStatus === 'available'),
    })).filter((hand) => hand.decisions.length > 0),
  });

  const unavailableProcessNotice = (input) => {
    if (input.unavailableReasons.length === 0) return '';
    const hands = [...new Set(input.unavailableReasons.map((row) => row.handNo).filter(Number.isSafeInteger))];
    return `과정 판정 불가: ${hands.length ? `핸드 ${hands.join(', ')}` : '일부 결정'}의 결정 시점 증거가 없거나 올바르지 않아 해당 결정은 평가에서 제외했습니다.`;
  };

  // The coach prompt is prospective: one target decision chosen by what it can teach and by
  // committed cost, its own validated snapshot and facts (tools/coach-prompt.js). The completed
  // redacted/replay captures stay on disk for validation and publication; the only thing a
  // prompt takes from the replay capture is the intent memo the host wrote on the target
  // decision itself.
  const buildCoachPrompt = ({ handNo, selection, overfoldReserved, retry = false, intentNote = null, focusLines = [] }) => buildProspectiveCoachPrompt({
    handNo,
    selection,
    practiceFocus: processPracticeFocus(readInstalledPracticeFocus(root) ?? 'null'),
    overfoldReserved,
    retry,
    intentNote,
    focusLines,
  });

  // The store's play report (training/play-report.js): its focus lines tell the coach which
  // patterns earlier games repeated. Advisory only — no score, goal or practice-focus file is
  // touched. The scan is started once while the loop boots, before a hand is played, and a
  // coach prompt takes the lines only if they are ready by then: it never waits for the scan
  // and never starts one, so a store too large to read in time simply gives no lines.
  let playFocus = [];
  let playFocusStarted = false;
  const preparePlayFocus = () => {
    if (!storeDir || playFocusStarted) return;
    playFocusStarted = true;
    void (async () => {
      try {
        const { report } = await playReportReader(storeDir).read();
        playFocus = focusLinesKo(report).slice(0, 3);
      } catch {
        playFocus = [];
      }
    })();
  };
  const playFocusLines = () => playFocus;

  // D9: drop out-of-bounds sentences from a fresh model note before it is
  // validated, sealed and proved; a decision row left empty is dropped.
  const sanitizeCoachOutput = (raw) => {
    const note = typeof raw === 'string' ? extractJsonLine(raw) : raw;
    if (!note || typeof note !== 'object' || Array.isArray(note)) return raw;
    const clean = { ...note };
    if (typeof clean.text === 'string') clean.text = sanitizeCoachingText(clean.text).text;
    if (Array.isArray(clean.decisions)) {
      clean.decisions = clean.decisions.map((row) => {
        if (!row || typeof row !== 'object') return row;
        const out = { ...row };
        for (const field of ['why', 'outcome', 'alternative']) {
          if (typeof out[field] === 'string') out[field] = sanitizeCoachingText(out[field]).text;
        }
        // A removed outcome claim must not discard otherwise valid advice.
        // Missing outcome is filled by the prospective contract; a surviving
        // model outcome still passes through the existing private-card checks.
        if (out.outcome === '') delete out.outcome;
        return out;
      }).filter((row) => !row || typeof row !== 'object'
        || ['why', 'alternative'].every((field) => typeof row[field] !== 'string' || row[field].trim() !== ''));
      if (!clean.decisions.length) delete clean.decisions;
    }
    return clean;
  };

  const validateCoachNote = (raw, handNo, { forbiddenDetailed, replay, allowedDecisionIds = null } = {}) => {
    const note = typeof raw === 'string' ? extractJsonLine(raw) : raw;
    if (!note || typeof note !== 'object' || Array.isArray(note)) {
      throw codedError('INVALID_COACH_OUTPUT', '코치 출력이 JSON 객체가 아닙니다.');
    }
    const allowed = new Set(['handNo', 'text', 'overfold', 'unavailable', 'decisions']);
    if (
      note.handNo !== handNo
      || typeof note.text !== 'string'
      || note.text.trim() === ''
      || (note.overfold !== undefined && note.overfold !== true)
      || (note.unavailable !== undefined && note.unavailable !== true)
      || Object.keys(note).some((field) => !allowed.has(field))
    ) {
      throw codedError('INVALID_COACH_OUTPUT', '코치 출력 필드 계약이 올바르지 않습니다.');
    }
    if (note.decisions !== undefined) {
      const reason = validateCoachDecisions(note.decisions, handNo);
      if (reason) {
        throw codedError('INVALID_COACH_OUTPUT', `코치 decisions 계약이 올바르지 않습니다 (${reason}).`);
      }
      const allowedIds = allowedDecisionIds ?? new Set((replay?.decisions ?? []).map((row) => row.decisionId));
      for (const row of note.decisions) {
        if (!allowedIds.has(row.decisionId)) {
          throw codedError('INVALID_COACH_OUTPUT', 'decisionId가 replay user 결정 집합에 없습니다.');
        }
      }
    }
    if (!coachingClaimAllowed(note.text)) {
      throw codedError('INVALID_COACH_OUTPUT', '코치 출력이 근거 범위를 벗어납니다.');
    }
    const strings = coachNoteStrings(note);
    const others = forbiddenDetailed?.others ?? new Set();
    if ([...others].some((literal) => literal && strings.some((value) => value.includes(literal)))) {
      throw codedError('INVALID_COACH_OUTPUT', '코치 출력에 private literal이 포함됐습니다.');
    }
    // #289: in a multiplayer session the relay refuses a note that quotes another
    // participant's hidden card in any spelling (suit case or symbol, joined cards).
    // The same rule refuses it here, so a note accepted is never one the relay refuses.
    // It does not depend on the hand in progress, so it is judged before any deferral.
    if (coachHostTextLeaks(note, handNo)) {
      throw codedError('INVALID_COACH_OUTPUT', '코치 출력이 다른 참가자의 비공개 카드를 인용합니다.');
    }
    const cards = forbiddenDetailed?.cards ?? new Set();
    // A hidden card quoted as a substring, or as a token in another spelling ("KD", "K♦").
    const cardsHit = [...cards].filter((literal) => (
      literal && strings.some((value) => value.includes(literal) || cardTokenLeaks(value, [literal]))
    ));
    if (cardsHit.length) {
      const publicCards = replayPublicCards(replay);
      if (cardsHit.every((card) => publicCards.has(card))) {
        throw codedError('DEFER_COACH_OUTPUT', '카드 인용이 진행 중 핸드와 겹칩니다.', { note });
      }
      throw codedError('INVALID_COACH_OUTPUT', '코치 출력이 replay 공개 범위 밖 카드를 인용합니다.');
    }
    return note;
  };

  // The relay's participant-card rule (assertHostText) on the loop's own material. Null when
  // the note may be shown, FORBIDDEN_LITERAL when it quotes another participant's hidden card,
  // FORBIDDEN_LITERAL_UNAVAILABLE when it cannot be judged (the hand's record, a hand number,
  // or a session nothing can place). #292: a roster that does not exist, or that the engine's
  // seats contradict, is no evidence of a session without participants (participantSessionOf).
  // A corrupt roster still fails as BAD_PLAYERS.
  const coachHostTextVerdict = (note) => {
    const players = readJsonOptional(playersPath, 'PLAYERS');
    const roster = players === null ? undefined : (rosterListOf(players) ?? null);
    // The engine state counts only as the relay counts it: this game's, complete
    // (validatePrivateEngineState). `undefined` when the file does not exist; anything else that
    // is not that (unreadable, null, partial, another game's) is `false`.
    let engine;
    try {
      engine = JSON.parse(fs.readFileSync(engineStatePath, 'utf8'));
      validatePrivateEngineState(engine, { expectedSessionToken: readLoopState()?.sessionToken ?? null });
    } catch (error) {
      engine = error?.code === 'ENOENT' ? undefined : false;
    }
    const seats = engine === undefined ? undefined : (engine ? engine.seats : null);
    const session = participantSessionOf({ roster, seats });
    if (session === 'solo') return null;
    // A session nothing can place, or one whose hand records have no engine state of this game
    // behind them, judges nothing.
    if (session === 'unknown' || !engine) return 'FORBIDDEN_LITERAL_UNAVAILABLE';
    try {
      assertHostText({ coach: [note] }, (n) => {
        // A record that is not a complete hand record of that hand cannot be judged: its
        // missing holes would read as no hidden card.
        let record = null;
        try {
          record = fullHandRecord(n);
          if (record) validatePrivateRecord(record, `hand ${n}`);
        } catch {
          return null;
        }
        return record?.handNo === n ? { ...record, seats } : null;
      });
      return null;
    } catch (error) {
      return error.code === 'FORBIDDEN_LITERAL' ? 'FORBIDDEN_LITERAL' : 'FORBIDDEN_LITERAL_UNAVAILABLE';
    }
  };

  const coachHostTextLeaks = (note, handNo, { event = 'coach-host-text-refused' } = {}) => {
    const code = coachHostTextVerdict({ ...note, handNo });
    // FORBIDDEN_LITERAL: a quoted card. FORBIDDEN_LITERAL_UNAVAILABLE: the hand record could
    // not be read; refused either way, the code keeps the two apart in the log.
    if (code) log(event, { handNo, code });
    return code !== null;
  };

  const readCoachAuthority = () => readJsonOptional(coachAuthorityPath, 'COACH_AUTHORITY');

  const canonicalCoachAuthorityEpoch = () => {
    const loopState = readLoopState();
    const engineState = readJsonOptional(engineStatePath, 'ENGINE_STATE');
    if (typeof engineState?.sessionToken !== 'string' || engineState.sessionToken === '') {
      throw codedError('COACH_EPOCH_UNVERIFIABLE', 'engine의 canonical game epoch를 확인할 수 없습니다.');
    }
    const canonicalEpoch = gameEpochOf(engineState.sessionToken);
    if (
      loopState?.sessionToken !== engineState.sessionToken
      || loopState?.gameEpoch !== canonicalEpoch
    ) {
      throw codedError('COACH_EPOCH_UNVERIFIABLE', 'loop-state와 engine의 canonical game epoch가 일치하지 않습니다.');
    }
    return canonicalEpoch;
  };

  // #214 D4a: the same observation the cleanup writer makes. A start time that may differ
  // only by a time-zone offset is 'unknown', never proof of replacement.
  const persistedCoachIdentityState = (identity) => {
    const observed = observeRecordedIdentity(identity, { processAlive, startTimeOf, ownedStartTimeOf, coachStartTimeOf });
    return observed === 'replaced' ? 'mismatch' : observed;
  };

  const waitForPersistedCoachDeath = async (identity, maxWaitMs, deadlineNs) => {
    const phaseDeadline = monotonicNs() + BigInt(Math.max(0, maxWaitMs)) * 1_000_000n;
    const deadline = phaseDeadline < deadlineNs ? phaseDeadline : deadlineNs;
    for (;;) {
      const state = persistedCoachIdentityState(identity);
      if (state === 'dead' || state === 'mismatch') return state;
      const remaining = remainingMsUntil(deadline);
      if (remaining <= 0) return persistedCoachIdentityState(identity);
      await sleep(Math.min(pollMs, remaining));
    }
  };

  const waitForPersistedCoachIdentity = async (identity, deadlineNs) => {
    for (;;) {
      const state = persistedCoachIdentityState(identity);
      if (state !== 'unknown') return state;
      const remaining = remainingMsUntil(deadlineNs);
      if (remaining <= 0) return 'unknown';
      await sleep(Math.min(pollMs, remaining));
    }
  };

  // #192 O7: phases that must never be downgraded back to `intent`/`aborted-before-spawn` by
  // a later (e.g. duplicate or overlapping) pipeline run for the exact same attempt path —
  // each already proves a live child was spawned or a confirmed close was observed.
  const SIDECAR_REGRESSION_GUARDED_PHASES = new Set(['identity', 'identity-unavailable', 'closed-confirmed']);

  // Re-reads the sidecar with the same pinned read as I2 immediately before a write, and
  // reports whether it already carries this exact attempt's tuple at one of the phases
  // above — a stale tuple from a different attempt (or generation) never blocks the write,
  // only an exact match does, per judgment 0's own tuple-match rule.
  const sidecarPhaseRegressed = (exactResultPath, tuple) => {
    const current = readCoachSpawnSidecar(exactResultPath);
    if (!SIDECAR_REGRESSION_GUARDED_PHASES.has(current.phase)) return false;
    const data = current.data;
    return Boolean(data)
      && data.gameEpoch === tuple.gameEpoch
      && data.owner === tuple.owner
      && data.handNo === tuple.handNo
      && data.generation === tuple.generation
      && data.attempt === tuple.attempt;
  };

  // a/b: resolve one already-parsed identity (from the authority handle or, absent that, a
  // tuple-matched sidecar) through the same poll/signal/poll sequence either source uses.
  // H2: when the very first lookup is `unknown`, consult c/f evidence before spending any of
  // the poll budget — if it closes the row, begin-owner never waits out a dead identity poll
  // for nothing. The same consultation runs again if polling itself never resolves, since c/f
  // evidence can arrive while this attempt was busy waiting.
  const resolvePersistedCoachIdentity = async (identity, deadlineNs, identityDeadlineNs, attempt, closures, sidecar) => {
    const initial = persistedCoachIdentityState(identity);
    let state;
    if (initial === 'unknown') {
      const hook = consultCoachCloseEvidence(attempt, closures, sidecar);
      if (hook) return { outcome: 'released', reason: hook.reason };
      state = await waitForPersistedCoachIdentity(identity, identityDeadlineNs);
    } else {
      state = initial;
    }
    if (state === 'dead') return { outcome: 'released', reason: 'IDENTITY_DEAD' };
    // A different startTime proves that the recorded process identity is gone. Never
    // signal the replacement pid; close the stale record as released instead.
    if (state === 'mismatch') return { outcome: 'released', reason: 'IDENTITY_REPLACED' };
    // #255: the lstart the #247 rule would call alive, without the full identity. Protected
    // like a live coach — the writer refuses to release it, so c/f evidence cannot either —
    // and never signalled. An operator checks the pid and ends it; it then reads dead.
    if (state === 'ambiguous') return { outcome: 'unconfirmed', reason: 'IDENTITY_AMBIGUOUS' };
    if (state !== 'alive') {
      const hook = consultCoachCloseEvidence(attempt, closures, sidecar);
      if (hook) return { outcome: 'released', reason: hook.reason };
      return { outcome: 'unconfirmed', reason: 'IDENTITY_UNKNOWN' };
    }

    // Once alive is confirmed, any failure to prove termination is final here — it never
    // falls through to c/f/d below. #255 S3: the observation that authorises a pid signal is
    // taken in the same synchronous run as the signal — an `await` between them (the wait
    // helpers) lets other work run first. Returns null to go on waiting, else the outcome.
    const signalStillAlive = (signal) => {
      if (recordedTerminator && identity.startTime.startsWith('win32-v1:')) {
        const timeoutMs = recordedTerminatorTimeoutMs(deadlineNs - monotonicNs());
        if (timeoutMs === null) return { outcome: 'unconfirmed', reason: 'DEADLINE_EXCEEDED' };
        const outcome = recordedTerminator(identity.pid, identity.startTime, { timeoutMs });
        if (outcome === 'replaced') return { outcome: 'released', reason: 'IDENTITY_REPLACED' };
        return outcome === 'terminated' || outcome === 'absent' ? null : { outcome: 'unconfirmed', reason: 'SIGNAL_FAILED' };
      }
      // undefined while the identity reads alive, else what this returns.
      const unlessAlive = () => {
        const now = persistedCoachIdentityState(identity);
        if (now === 'alive') return undefined;
        if (now === 'dead') return null;
        if (now === 'mismatch') return { outcome: 'released', reason: 'IDENTITY_REPLACED' };
        if (now === 'ambiguous') return { outcome: 'unconfirmed', reason: 'IDENTITY_AMBIGUOUS' };
        return { outcome: 'unconfirmed', reason: 'IDENTITY_UNKNOWN' };
      };
      let stop = unlessAlive();
      if (stop !== undefined) return stop;
      let viaGroup = false;
      if (recordedSessionLeader) {
        // #311: the leader read is a process of its own on macOS (ps). It gets what is left of the
        // deadline; a deadline spent during it sends nothing, and the identity is observed again
        // after it, so the signal still follows its own observation.
        const leaderMs = remainingMsUntil(deadlineNs);
        if (leaderMs <= 0) return { outcome: 'unconfirmed', reason: 'DEADLINE_EXCEEDED' };
        viaGroup = recordedSessionLeader(identity.pid, { timeoutMs: leaderMs }) === true;
        if (remainingMsUntil(deadlineNs) <= 0) return { outcome: 'unconfirmed', reason: 'DEADLINE_EXCEEDED' };
        stop = unlessAlive();
        if (stop !== undefined) return stop;
      }
      // Nothing is sent past the deadline: the observation just taken is a process read of its own
      // (ps for a start time) and can spend what was left (#311 r2).
      if (remainingMsUntil(deadlineNs) <= 0) return { outcome: 'unconfirmed', reason: 'DEADLINE_EXCEEDED' };
      try {
        // A group signal that fails is not retried at the pid: a group whose leader was just seen
        // is gone only with it (ESRCH, read as dead), and any other error is unconfirmed.
        if (viaGroup) recordedGroupSignal(identity.pid, signal);
        else signalProcess(identity.pid, signal);
      } catch (error) {
        if (error.code !== 'ESRCH') return { outcome: 'unconfirmed', reason: 'SIGNAL_FAILED' };
      }
      return null;
    };
    const afterWait = (observed) => {
      if (observed === 'dead') return { outcome: 'released', reason: 'IDENTITY_DEAD' };
      if (observed === 'mismatch') return { outcome: 'released', reason: 'IDENTITY_REPLACED' };
      if (observed === 'ambiguous') return { outcome: 'unconfirmed', reason: 'IDENTITY_AMBIGUOUS' };
      return null;
    };

    let stop = signalStillAlive('SIGTERM');
    if (stop) return stop;
    state = await waitForPersistedCoachDeath(identity, orphanTerminateGraceMs, deadlineNs);
    stop = afterWait(state);
    if (stop) return stop;
    if (state !== 'alive') return { outcome: 'unconfirmed', reason: 'IDENTITY_UNKNOWN' };
    if (remainingMsUntil(deadlineNs) <= 0) return { outcome: 'unconfirmed', reason: 'DEADLINE_EXCEEDED' };

    stop = signalStillAlive('SIGKILL');
    if (stop) return stop;
    state = await waitForPersistedCoachDeath(identity, orphanTerminateKillWaitMs, deadlineNs);
    stop = afterWait(state);
    if (stop) return stop;
    return {
      outcome: 'unconfirmed',
      reason: state === 'alive' ? 'STILL_ALIVE' : 'IDENTITY_UNKNOWN',
    };
  };

  // #192 E2/E3 evidence classifier (design docs/design/2026-09-13-issue-192-…, §3 판정 순서).
  // Replaces the removed in-memory `allowCurrentReservedWithoutHandle` shortcut: whether a
  // handle-less row may be released now depends only on durable evidence (the spawn sidecar,
  // the `spawnEvidence` stamp, and path attribution), never on which call site is asking.
  const terminatePersistedCoachAttempt = async (attempt, deadlineNs, {
    identityDeadlineNs = deadlineNs,
    gameEpoch = null,
    closures = null,
    getLegacyScan = null,
  } = {}) => {
    const sidecar = readCoachSpawnSidecar(attempt.exactResultPath);
    const attributable = coachEvidenceAttributable(attempt.exactResultPath);
    const evidence = {
      hasHandle: typeof attempt.agentHandle === 'string' && attempt.agentHandle.length > 0,
      spawnEvidence: attempt.spawnEvidence === 1,
      sidecar: sidecar.phase,
      attributable,
    };
    const withEvidence = (result) => ({ ...result, evidence });

    // Step 0: any sidecar carrying a tuple must match this exact row/epoch before it can be
    // trusted for anything below. A stale or replayed tuple can never resolve to a/b/c/d/f;
    // fail closed instead of trusting foreign evidence. (Shared with the #214 writer.)
    if (sidecarTupleMismatch(sidecar, attempt, gameEpoch)) {
      return withEvidence({
        confirmed: false, reason: 'SPAWN_EVIDENCE_MISMATCH', cleanupState: 'termination_unconfirmed',
      });
    }
    const identities = rowIdentities(attempt, sidecar);
    if (identities.conflict) {
      return withEvidence({
        confirmed: false, reason: 'IDENTITY_CONFLICT', cleanupState: 'termination_unconfirmed',
      });
    }

    // a: the authority handle itself parses. b: it does not, but a tuple-matched (step 0
    // already passed) sidecar identity does — resolve through the same path either way.
    const identity = identities.selected;
    if (identity) {
      evidence.identity = { pid: identity.pid, startTime: identity.startTime };
      const outcome = await resolvePersistedCoachIdentity(identity, deadlineNs, identityDeadlineNs, attempt, closures, sidecar);
      return withEvidence(outcome.outcome === 'released'
        ? { confirmed: true, ...(outcome.reason ? { reason: outcome.reason } : {}), cleanupState: 'released' }
        : { confirmed: false, reason: outcome.reason, cleanupState: 'termination_unconfirmed' });
    }

    // Neither a nor b: c/f evidence (including #192 O2's closed-confirmed) can still close
    // this row without any identity at all.
    const hook = consultCoachCloseEvidence(attempt, closures, sidecar);
    if (hook) return withEvidence({ confirmed: true, reason: hook.reason, cleanupState: 'released' });

    // d: no handle was ever recorded (a malformed string handle does not count — only a
    // genuinely absent one), the new-protocol stamp is present, the row is attributable to
    // this root, and the sidecar proves the spawn step itself was never reached.
    if (notSpawnedHolds(attempt, sidecar, attributable)) {
      return withEvidence({ confirmed: true, reason: 'NOT_SPAWNED', cleanupState: 'released' });
    }

    // g: #192 O1/L1 부록 v3.2 — legacy 행 자동 복구. identity는 이미 위에서 null로
    // 확인됐다(핸들 없음, 파싱 불가 핸들, "pid:null" 포함 모두 여기 도달한다). 새
    // 프로토콜 행(spawnEvidence===1)·acceptEvidence가 있는 행·sidecar가 한 번이라도
    // 관측된 행(‘absent’가 아닌 모든 phase)·경로 귀속 안 되는 행은 절대 g를 타지
    // 않는다. closure당 한 번만 lazy하게 스캔한다(`getLegacyScan`이 그 캐시를 쥔다).
    if (legacyEligible(attempt, sidecar, attributable) && getLegacyScan) {
      // #192 J4: bound the scan by the same identity deadline the classifier already uses
      // elsewhere in this function — an unbounded `await` here can otherwise push a
      // following `cleanup-result` past the closure's own deadline, surfacing a generic
      // deadline-exceeded halt instead of this row's actual scan evidence.
      const settled = await settleValueBeforeDeadline(getLegacyScan(), identityDeadlineNs);
      if (!settled.settled) {
        evidence.legacyScanDetail = 'SCAN_DEADLINE';
        return withEvidence({
          confirmed: false, reason: 'LEGACY_SCAN_UNAVAILABLE', cleanupState: 'termination_unconfirmed',
        });
      }
      // #192 sJ3: verify the lock again right before trusting the scan to release a row —
      // the first re-check (immediately after the scan settled, inside `getLegacyScan`
      // itself) catches loss during the scan; this one catches loss in the time between the
      // scan settling and this specific row's own release decision.
      if (!ownedLockStillVerified()) {
        evidence.legacyScanDetail = 'LOCK_LOST_DURING_SCAN';
        return withEvidence({
          confirmed: false, reason: 'LEGACY_SCAN_UNAVAILABLE', cleanupState: 'termination_unconfirmed',
        });
      }
      if (settled.error) {
        // #192 oK5: the scan chain itself rejected after the scanner settled.
        evidence.legacyScanDetail = 'SCAN_THREW';
        return withEvidence({
          confirmed: false, reason: 'LEGACY_SCAN_UNAVAILABLE', cleanupState: 'termination_unconfirmed',
        });
      }
      const scan = settled.value;
      if (scan.status === 'clean') {
        return withEvidence({ confirmed: true, reason: 'LEGACY_NO_RUNTIME_PROCESS', cleanupState: 'released' });
      }
      if (scan.status === 'candidates') {
        evidence.legacyScanPids = scan.candidates.map((candidate) => candidate.pid);
        return withEvidence({
          confirmed: false, reason: 'LEGACY_RUNTIME_PROCESS_PRESENT', cleanupState: 'termination_unconfirmed',
        });
      }
      evidence.legacyScanDetail = scan.reason ?? null;
      return withEvidence({
        confirmed: false, reason: 'LEGACY_SCAN_UNAVAILABLE', cleanupState: 'termination_unconfirmed',
      });
    }

    // e: everything else — intent-only, identity-unavailable, invalid/corrupt sidecar,
    // unattributable path, or a legacy row with no stamp at all.
    const fallbackReason = !attributable
      ? 'NOT_ATTRIBUTABLE'
      : sidecar.phase === 'invalid'
        ? 'SPAWN_EVIDENCE_INVALID'
        : sidecar.phase === 'intent'
          ? 'SPAWN_INTENT_ONLY'
          : 'IDENTITY_UNAVAILABLE';
    return withEvidence({ confirmed: false, reason: fallbackReason, cleanupState: 'termination_unconfirmed' });
  };

  // The recorded cleanupState of exactly this attempt's retired row, or null.
  const committedCleanupState = (attempt) => {
    let authority;
    try { authority = readCoachAuthority(); } catch { return null; }
    const row = [...(authority?.retiredAttempts ?? [])].reverse().find((entry) => (
      entry.ownerSessionId === attempt.ownerSessionId && entry.handNo === attempt.handNo
      && entry.generation === attempt.generation && entry.attempt === attempt.attempt
    ));
    return row?.cleanupState ?? null;
  };

  const persistedCoachAttempts = () => {
    const auth = readCoachAuthority();
    if (!auth) return { owner: null, attempts: [], authorityPresent: false };
    const owner = auth.activeOwnerSessionId;
    let canonicalEpoch;
    try {
      canonicalEpoch = canonicalCoachAuthorityEpoch();
    } catch (error) {
      return {
        owner,
        attempts: [],
        authorityError: {
          reason: error.code ?? 'COACH_EPOCH_UNVERIFIABLE',
          expectedGameEpoch: null,
          actualGameEpoch: auth.gameEpoch ?? null,
        },
      };
    }
    if (auth.gameEpoch !== canonicalEpoch) {
      return {
        owner,
        attempts: [],
        authorityError: {
          reason: 'STALE_GAME_EPOCH',
          expectedGameEpoch: canonicalEpoch,
          actualGameEpoch: auth.gameEpoch ?? null,
        },
      };
    }
    const attempts = [];
    for (const [handKey, hand] of Object.entries(auth.hands ?? {})) {
      if (!['reserved', 'running'].includes(hand?.status)
        && !(hand?.status === 'terminal' && hand?.resultState === 'unread')) continue;
      attempts.push({
        source: 'active',
        handNo: Number(handKey),
        generation: hand.generation,
        status: hand.status,
        agentHandle: hand.agentHandle,
        exactResultPath: hand.exactResultPath,
        attempt: hand.attempt,
        spawnEvidence: hand.spawnEvidence,
        acceptEvidence: hand.acceptEvidence,
        ownerSessionId: hand.ownerSessionId,
        cleanupAuthorized: true,
      });
    }
    // #192 D3 (G5): every retired row that isn't already `released` gets judged, with no
    // filtering on handle presence or reclaimability first — a foreign row this owner can't
    // write to can still be closed by evidence (c/f), or halt unresolved (e), instead of
    // being silently skipped as it was before. `cleanupAuthorized` is the *write* permission
    // only, and must mirror `recordCleanup`'s own row-match predicate exactly (see
    // `recordCleanup` in tools/coach-control.js: `entry.ownerSessionId === owner
    // || entry.cleanupEligible`) — a row failing it is still classified below, it just never
    // gets a `cleanup-result` call (`closePersistedCoachWorkersCore` gates that separately).
    for (const row of auth.retiredAttempts ?? []) {
      if (row?.cleanupState === 'released') continue;
      const cleanupAuthorized = row?.ownerSessionId === owner || row?.cleanupEligible === true;
      attempts.push({
        source: 'retired',
        handNo: row.handNo,
        generation: row.generation,
        status: row.cleanupState,
        agentHandle: row.agentHandle,
        exactResultPath: row.exactResultPath,
        attempt: row.attempt,
        spawnEvidence: row.spawnEvidence,
        acceptEvidence: row.acceptEvidence,
        ownerSessionId: row.ownerSessionId,
        cleanupAuthorized,
      });
    }
    return {
      owner, attempts, authorityPresent: true, gameEpoch: canonicalEpoch, adapterState: auth.adapterState,
    };
  };

  const closePersistedCoachWorkersCore = async ({
    deadlineNs,
    identityDeadlineNs,
    deadlineError,
    reasonPrefix,
  }) => {
    const {
      owner, attempts, authorityError, authorityPresent = true, gameEpoch = null, adapterState = null,
    } = persistedCoachAttempts();
    // #192 D4: read the owner-runtime-closure receipt list exactly once, at the very start of
    // this closure, before any of this closure's own writes (cleanup-result can flip
    // `auth.adapterState` to 'disabled' as a side effect — see coach-control.js's
    // `recordCleanup` — so reading `adapterState` here, before that happens, captures the
    // closure-start value D4 needs, not a value this same closure just produced). Every
    // attempt row's classification below consults this same array — never re-reading
    // loop-state.json per row or per consultation.
    const closures = readLoopState()?.coachRuntimeClosures;
    if (authorityError) {
      return {
        confirmed: false,
        owner,
        authorityPresent,
        unresolved: [{
          handNo: null,
          generation: null,
          cleanupAuthorized: false,
          ...authorityError,
        }],
      };
    }
    if (attempts.length === 0) {
      return { confirmed: true, owner, unresolved: [], authorityPresent };
    }
    if (typeof owner !== 'string' || owner === '') {
      return {
        confirmed: false,
        owner,
        authorityPresent,
        unresolved: [{
          handNo: null,
          generation: null,
          reason: 'NO_COACH_OWNER',
          cleanupAuthorized: false,
        }],
      };
    }
    // #192 O1/L1: the legacy-row scan runs at most once per closure, lazily — created only
    // if some attempt actually turns out to need it (judgment g's own eligibility check),
    // and only while this instance still owns the loop lock (never for an instance that has
    // lost lock ownership mid-flight, e.g. after a lock-identity check like I5's).
    let legacyScanPromise = null;
    const getLegacyScan = () => {
      if (!legacyScanPromise) {
        legacyScanPromise = (ownedLockStillVerified()
          ? Promise.resolve().then(() => scanCoachRuntimeProcessesFn())
          : Promise.resolve({ status: 'unavailable', reason: 'LOCK_NOT_OWNED' })
        ).catch(() => ({ status: 'unavailable', reason: 'SCAN_THREW' })).then((scan) => {
          log('coach-legacy-scan', {
            status: scan.status,
            candidateCount: scan.status === 'candidates' ? scan.candidates.length : 0,
          });
          // #192 sJ3: the lock was only checked before the scan started — the scan itself is
          // an asynchronous lsof exec that can outlive this instance's ownership of the lock
          // (reclaimed by another instance mid-flight). Re-verify immediately once the scan
          // settles; a lost lock discards the result no matter what it says.
          if (!ownedLockStillVerified()) {
            return { status: 'unavailable', reason: 'LOCK_LOST_DURING_SCAN' };
          }
          return scan;
        });
      }
      return legacyScanPromise;
    };
    const outcomes = await Promise.all(attempts.map(async (attempt) => ({
      attempt,
      result: await terminatePersistedCoachAttempt(attempt, deadlineNs, {
        identityDeadlineNs,
        gameEpoch,
        closures,
        getLegacyScan,
      }),
    })));

    // Each hand preserves fence→cleanup ordering, but all hand closures start together.
    // The authority lock serializes its tiny critical sections while the parent keeps one
    // absolute deadline instead of multiplying child timeouts by the hand count.
    const closed = await Promise.all(outcomes.map(async ({ attempt, result }) => {
      let childFailure = null;
      if (attempt.source === 'active') {
        try {
          await runCoach([
            'fence', '--owner', owner,
            '--hand', String(attempt.handNo),
            '--generation', String(attempt.generation),
            '--reason', result.confirmed ? `${reasonPrefix}-closed` : `${reasonPrefix}-unconfirmed`,
          ], { deadlineNs, deadlineError });
        } catch (error) {
          if (error.code === deadlineError().code) throw error;
          if (error.code !== 'STALE_GENERATION') {
            // #265 C, as for a failed cleanup write below (#255): an unconfirmed live judgment
            // survives a failed fence — its recovery is "check pid N". Cleanup stays withheld.
            const liveJudgment = result.confirmed !== true && persistedRecoveryClass(result.reason) === 'live';
            childFailure = liveJudgment
              ? { reason: result.reason, cleanupAuthorized: false, cleanupFailure: 'FENCE_CHILD_FAILED', diagnostic: childFailureDiagnostic(error) }
              : { reason: 'FENCE_CHILD_FAILED', cleanupAuthorized: false, diagnostic: childFailureDiagnostic(error) };
          }
        }
      }
      // #192 D4: a retired row's `attempt.status` is its `cleanupState` as captured by
      // `persistedCoachAttempts()` at this closure's very start (an active row was never
      // retired yet, so it has no prior cleanupState to compare against and always writes
      // its first transition). Writing the identical state again on a later resume would
      // only add a redundant trace entry with no semantic change — skip it. A row whose
      // judgment changed (e.g. termination_unconfirmed → released once identity dies) is
      // unaffected and still writes.
      const cleanupStateUnchanged = attempt.source === 'retired' && attempt.status === result.cleanupState;
      if (attempt.cleanupAuthorized && childFailure === null && !cleanupStateUnchanged) {
        try {
          await runCoach([
            'cleanup-result', '--owner', owner,
            '--hand', String(attempt.handNo),
            '--generation', String(attempt.generation),
            '--cleanup-state', result.cleanupState,
            ...(result.cleanupState === 'released' ? ['--evidence', result.reason] : []),
          ], { deadlineNs, deadlineError });
        } catch (error) {
          // #214/#216: a child can fail after its authority commit (a crash before the
          // response, a lock-release error reported as INTERNAL, a success that arrived past
          // the deadline). This closure only calls the child when the recorded state differs,
          // so finding the requested state now means the transition committed — whatever the
          // failure, including a deadline. Otherwise a deadline still ends the closure.
          if (committedCleanupState(attempt) === result.cleanupState) childFailure = null;
          else if (error.code === deadlineError().code) throw error;
          else {
            const refused = ['RELEASE_TARGET_ALIVE', 'RELEASE_EVIDENCE_REFUTED', 'RELEASE_EVIDENCE_UNVERIFIABLE', 'ROW_CHANGED']
              .includes(error.code);
            // #255: an unconfirmed live judgment (the coach may still run, or its pid is
            // ambiguous) survives a failed termination_unconfirmed write — its recovery is
            // "check pid N", never a release command the writer would refuse.
            const liveJudgment = result.confirmed !== true && persistedRecoveryClass(result.reason) === 'live';
            childFailure = liveJudgment
              ? { reason: result.reason, cleanupAuthorized: true, cleanupFailure: refused ? error.code : 'CLEANUP_CHILD_FAILED', diagnostic: childFailureDiagnostic(error) }
              : { reason: refused ? error.code : 'CLEANUP_CHILD_FAILED', cleanupAuthorized: true, diagnostic: childFailureDiagnostic(error) };
          }
        }
      }
      const effectiveResult = childFailure === null
        ? result
        : {
            confirmed: false,
            reason: childFailure.reason,
            cleanupState: 'termination_unconfirmed',
            cleanupAuthorized: childFailure.cleanupAuthorized,
            evidence: result.evidence,
          };
      if (effectiveResult.confirmed !== true) {
        log(`${reasonPrefix}-unconfirmed`, {
          handNo: attempt.handNo,
          generation: attempt.generation,
          reason: effectiveResult.reason,
          ...(childFailure?.cleanupFailure ? { cleanupFailure: childFailure.cleanupFailure } : {}),
          ...(childFailure?.diagnostic ?? {}),
        });
      }
      return { attempt, result: effectiveResult };
    }));
    const unresolved = closed
      .filter(({ result }) => result.confirmed !== true)
      .map(({ attempt, result }) => ({
        handNo: attempt.handNo,
        generation: attempt.generation,
        reason: result.reason,
        cleanupAuthorized: result.cleanupAuthorized ?? attempt.cleanupAuthorized,
        evidence: result.evidence,
        // #192 O1/L1: only used by `persistedCoachRecovery` to build a foreign row's
        // operator-confirmed recovery command; never affects classification.
        ownerSessionId: attempt.ownerSessionId,
      }));
    const confirmed = unresolved.length === 0;
    if (!confirmed) {
      // #192 D4: call adapter-disable only when the authority's `adapterState` captured at
      // this closure's very start was not already 'disabled'. The very first unresolved
      // closure always sees a non-disabled start state and calls this exactly once; every
      // later closure over the same still-unresolved row(s) sees 'disabled' already and
      // skips the redundant child call and trace entry, while still reflecting the disabled
      // state in this process's own in-memory flag.
      if (adapterState === 'disabled') {
        coachAdapterDisabled = true;
      } else {
        try {
          await runCoach([
            'adapter-disable', '--owner', owner,
            '--reason', `${reasonPrefix}-termination-unconfirmed`,
          ], { deadlineNs, deadlineError });
          coachAdapterDisabled = true;
        } catch (error) {
          if (error.code === deadlineError().code) throw error;
          unresolved.push({
            handNo: null,
            generation: null,
            reason: 'ADAPTER_DISABLE_CHILD_FAILED',
            cleanupAuthorized: false,
          });
        }
      }
    }
    return { confirmed: unresolved.length === 0, owner, unresolved, authorityPresent };
  };

  const closePersistedCoachWorkers = async () => {
    const deadlineNs = ensureFinalizationDeadline();
    return closePersistedCoachWorkersCore({
      deadlineNs,
      identityDeadlineNs: finalizeResultWaitCutoffNs ?? deadlineNs,
      deadlineError: finalizationDeadlineError,
      reasonPrefix: 'finalize-persisted',
    });
  };

  const resumeReclaimDeadlineError = () => codedError(
    'RESUME_RECLAIM_DEADLINE_EXCEEDED',
    'playing resume persisted coach 회수 deadline이 만료됐습니다.',
  );

  const reclaimPersistedCoachWorkersForResume = async (completedHands, { policyMode = false } = {}) => {
    log('resume-reclaim-budget', {
      graceMs: orphanTerminateGraceMs,
      killWaitMs: orphanTerminateKillWaitMs,
      residualMs: resumeReclaimResidualMs,
      scale: platformBudgetScale(budgetPlatform),
    });
    const budgetMs = orphanTerminateGraceMs + orphanTerminateKillWaitMs + resumeReclaimResidualMs;
    const deadlineNs = monotonicNs() + BigInt(budgetMs) * 1_000_000n;
    const identityDeadlineNs = deadlineNs - BigInt(resumeReclaimResidualMs) * 1_000_000n;
    let result;
    try {
      result = await closePersistedCoachWorkersCore({
        deadlineNs,
        identityDeadlineNs,
        deadlineError: resumeReclaimDeadlineError,
        reasonPrefix: 'resume-persisted',
      });
    } catch (error) {
      if (error.code !== 'RESUME_RECLAIM_DEADLINE_EXCEEDED') throw error;
      result = {
        confirmed: false,
        owner: persistedCoachAttempts().owner,
        authorityPresent: persistedCoachAttempts().authorityPresent ?? false,
        unresolved: [{
          handNo: null,
          generation: null,
          reason: error.code,
          cleanupAuthorized: false,
        }],
      };
    }
    // #192 R1: a policy game whose upper adapter never engaged coach (or reserved a
    // hand) has no `.coach-authority.json` at all — that is expected, not evidence loss.
    // Keep reclaiming every recorded persisted row exactly as above; only skip the
    // "authority file itself is missing" halt for policy games. llm playing resume keeps
    // raising AUTHORITY_MISSING unchanged.
    if (!policyMode && result.authorityPresent === false && completedHands >= 1) {
      return {
        ...result,
        confirmed: false,
        unresolved: [...result.unresolved, {
          handNo: null,
          generation: null,
          reason: 'AUTHORITY_MISSING',
          cleanupAuthorized: false,
        }],
      };
    }
    return result;
  };

  const coachEnvelopePathFor = (handNo, fallback = null) => (
    readCoachAuthority()?.publishQueue?.[String(handNo)]?.exactEnvelopePath
    ?? fallback
  );

  const ensureCoachPublishReconciled = async (handNo) => {
    let queued = readCoachAuthority()?.publishQueue?.[String(handNo)];
    if (!queued) return;
    await runCoach(['reconcile', '--snapshot-file', coachSnapshotPath]);
    queued = readCoachAuthority()?.publishQueue?.[String(handNo)];
    if (queued) {
      throw codedError(
        'COACH_RECONCILE_PENDING',
        `핸드 ${handNo} 코치 게시 후 reconcile 증명을 확인하지 못했습니다.`,
      );
    }
  };

  const executeCoachPublish = async (handNo, exactEnvelopePath) => {
    const args = ['--from', exactEnvelopePath];
    try {
      const published = await executePublish(args);
      await ensureCoachPublishReconciled(handNo);
      return published;
    } catch (error) {
      if (error.code === 'COACH_RECONCILE_PENDING') throw error;
      if (error.code === 'LOCK_TIMEOUT') {
        const published = await executePublish(args);
        await ensureCoachPublishReconciled(handNo);
        return published;
      }
      if (error.code !== 'ATTEMPT_PENDING') throw error;
      let attemptedCoachQueueId = null;
      let attemptedPublishId = null;
      try {
        const record = readRecordedAttemptJson();
        attemptedCoachQueueId = record?.coachAuthority?.queueId ?? null;
        attemptedPublishId = Number.isInteger(record?.body?.publishId) ? record.body.publishId : null;
      } catch { /* publish.js owns malformed/stale attempt classification */ }
      let retried;
      try {
        retried = await executePublish([...args, '--retry']);
      } catch (retryError) {
        if (retryError.code !== 'NO_ATTEMPT') throw retryError;
        throw codedError(
          'COACH_RECONCILE_PENDING',
          `핸드 ${handNo} 코치 retry 직전 attempt가 사라져 반영 여부를 확인하지 못했습니다.`,
        );
      }
      await runCoach(['reconcile', '--snapshot-file', coachSnapshotPath]);
      const auth = readCoachAuthority();
      if (auth?.publishedSeals?.[String(handNo)]) return { ok: true, reconciled: true };
      const currentQueueId = auth?.publishQueue?.[String(handNo)]?.queueId ?? null;
      const retryPublishedCurrent = (
        (attemptedCoachQueueId && attemptedCoachQueueId === currentQueueId)
        || (!attemptedCoachQueueId && retried?.hadCoach === true)
      );
      if (retryPublishedCurrent || retried?.reconcilePending === true) {
        throw codedError(
          'COACH_RECONCILE_PENDING',
          `핸드 ${handNo} 코치 retry 후 reconcile 증명을 확인하지 못했습니다.`,
        );
      }
      let recordedBodyProven = false;
      if (attemptedPublishId !== null) {
        try {
          recordedBodyProven = Number(readJsonOptional(coachSnapshotPath, 'COACH_SNAPSHOT')?.publishId) >= attemptedPublishId;
        } catch { /* an unavailable snapshot is not publication proof */ }
      }
      if (!attemptedCoachQueueId && !recordedBodyProven) {
        throw codedError(
          'COACH_RECONCILE_PENDING',
          `핸드 ${handNo} 코치 retry 중 recorded body 반영을 확인하지 못했습니다.`,
        );
      }
      const published = await executePublish(args);
      await ensureCoachPublishReconciled(handNo);
      return published;
    }
  };

  const completeCoachUnavailable = async ({
    owner, handNo, generation, reason, fallbackEnvelopePath = null, replaceDeferred = false,
  }) => {
    // Past the cutoff the single finalize-cutoff transaction owns every remaining seal;
    // a racing per-hand seal would fight it for the same handNo.
    if (finalizationCutoff) return;
    const args = [
      'complete-unavailable',
      '--owner', owner,
      '--hand', String(handNo),
      ...(generation == null ? [] : ['--generation', String(generation)]),
      '--reason', reason,
      '--snapshot-file', coachSnapshotPath,
      ...(replaceDeferred ? ['--replace-deferred'] : []),
    ];
    await runCoachBeforeResultCutoff(args);
    const exactEnvelopePath = coachEnvelopePathFor(handNo, fallbackEnvelopePath);
    if (!exactEnvelopePath) throw codedError('NO_COACH_ENVELOPE', `핸드 ${handNo} unavailable envelope이 없습니다.`);
    if (coachPublicationDeferred()) return;
    await executeCoachPublish(handNo, exactEnvelopePath);
  };

  const reserveCoach = (owner, handNo, attempt, statsPath) => runCoachBeforeResultCutoff([
    'reserve',
    '--owner', owner,
    '--hand', String(handNo),
    '--attempt', String(attempt),
    '--consider-overfold',
    '--stats-file', statsPath,
    '--snapshot-file', coachSnapshotPath,
    '--spawn-evidence', '1',
  ]);

  // A coach that stops because play is pausing while no child of its runs (any
  // point before spawn, or after attempt 1's termination was confirmed) keeps its
  // hand here and starts again on resume or when the game ends. The relaunch
  // reserves afresh: `reserve` retires whatever reservation the hand still holds
  // (including a descriptor a paused recovery handed over), so no stale deadline
  // survives a long pause. Without this the hand would sit unspawned and the
  // heartbeat or the finalization cutoff would seal it unavailable even though
  // the upper model is there. Stop and cutoff still end the work as before.
  const pauseDeferredCoachHands = new Set();
  const deferCoachIfPaused = (handNo) => {
    if (!coachWorkSuspended()) return false;
    if (pauseRequested && !stopRequested && !finalizationCutoff) pauseDeferredCoachHands.add(handNo);
    return true;
  };
  /** Starts every deferred hand again; returns how many were started. */
  const relaunchPauseDeferredCoach = () => {
    const hands = [...pauseDeferredCoachHands].sort((a, b) => a - b);
    pauseDeferredCoachHands.clear();
    for (const handNo of hands) launchCoachPipeline(handNo);
    return hands.length;
  };
  // Once the last hand is over a pause can no longer park (the game finalizes
  // instead); pause() answers `finalizing` and the app reports finalizing.
  let gameOverPending = false;
  let lastHandCoachLaunched = null;
  const releasePauseForFinalization = () => {
    // Finalization owns the remaining training (R1 (b)): the gate opens even if
    // the pause itself has not reached pauseRequested yet; explanations wait for
    // the last hand (finalizationPriorityHand) and held-back hands follow it.
    if (trainingAdmissionClosed) openTrainingAdmission();
    if (!pauseRequested) return;
    pauseRequested = false;
    resolvePause?.({ state: 'finalizing' });
    resolvePause = null;
  };
  // Set once a coach task had to wait for the background probe; the last hand
  // then lets that backlog finish before the finalization clock starts.
  let coachProbeBacklog = false;

  const coachPipeline = async (handNo, { descriptor: initialDescriptor = null, prepared = null } = {}) => {
    if (deferCoachIfPaused(handNo)) return;
    if (resolverPromise) {
      // R2: finish the background probe first so this hand gets the LLM note, not
      // the upper-unavailable fallback. The task stays in coachTasks, so a pause
      // barrier waits for it; if play paused meanwhile, the check after capture
      // defers the hand to resume/finalization instead of reserving now.
      coachProbeBacklog = true;
      await settleUpperResolution();
      if (stopRequested || finalizationCutoff) return;
    }
    const owner = readLoopState()?.ownerSessionId;
    if (typeof owner !== 'string' || owner === '') throw codedError('NO_COACH_OWNER', '코치 ownerSessionId가 없습니다.');
    const upperUsable = upperAdapter && typeof upperAdapter.oneshotStart === 'function';
    if (coachAdapterDisabled || upperAdapter === null) {
      appendNotice(`상위 모델 런타임이 없어 핸드 ${handNo}은 고정 코치 문구로 대체합니다.`);
      await completeCoachUnavailable({
        owner,
        handNo,
        generation: initialDescriptor?.generation,
        reason: coachAdapterDisabled ? 'adapter-disabled' : 'upper-unavailable',
        fallbackEnvelopePath: initialDescriptor?.exactEnvelopePath,
      });
      return;
    }
    // A non-null object that does not implement the probed interface is not a truthful
    // upper-null result. It still must seal the hand; a live descriptor requires its
    // exact generation, while a play-time hand without a reservation uses fallback.
    if (!upperUsable) {
      coachAdapterDisabled = true;
      appendNotice(`핸드 ${handNo} 코치 adapter 인터페이스가 없어 고정 문구로 대체합니다.`);
      await completeCoachUnavailable({
        owner,
        handNo,
        generation: initialDescriptor?.generation,
        reason: 'upper-interface-unavailable',
        fallbackEnvelopePath: initialDescriptor?.exactEnvelopePath,
      });
      return;
    }

    const inputs = await captureCoachInputs(handNo, prepared);
    if (typeof opts.coachCaptureCheckpoint === 'function') {
      await opts.coachCaptureCheckpoint({ handNo });
    }
    if (deferCoachIfPaused(handNo)) return;
    const denyDetailed = coachForbiddenDetailed(handNo);
    const deny = writeCoachDeny(handNo);
    let descriptor = initialDescriptor;
    if (!descriptor) {
      if (deferCoachIfPaused(handNo)) return;
      try {
        descriptor = await reserveCoach(owner, handNo, 1, inputs.stats.path);
      } catch (reserveError) {
        if (reserveError.code !== 'ADAPTER_DISABLED') throw reserveError;
        // Adapter authority can change while the redacted captures are running. No
        // generation exists when the initial reserve is rejected, so use the explicit
        // generation-less fallback instead of degrading to a log-only coach gap.
        coachAdapterDisabled = true;
        appendNotice(`핸드 ${handNo} 코치 reserve 전 adapter가 disabled되어 고정 문구로 대체합니다.`);
        await completeCoachUnavailable({
          owner,
          handNo,
          reason: 'adapter-disabled-before-reserve',
        });
        return;
      }
    }
    if (deferCoachIfPaused(handNo)) return;
    const processInput = buildProcessInput([parseCapturedHand(inputs.hand.raw)]);
    // One target decision, chosen without the result. No valid decision-time snapshot (legacy
    // or invalid legal evidence) is honestly unavailable; the model is never asked about raw data.
    const coachSelection = selectCoachTarget(processInput, handNo);
    if (!coachSelection) {
      await completeCoachUnavailable({ owner, handNo, generation: descriptor.generation,
        reason: 'process-evidence-unavailable', fallbackEnvelopePath: descriptor.exactEnvelopePath });
      return;
    }
    let intentNote = null;
    try { intentNote = targetIntentNote(parseCapturedHand(inputs.replay.raw), coachSelection.decision.decisionId); } catch { intentNote = null; }
    const focusLines = playFocusLines();
    for (let attempt = Number(descriptor.attempt ?? 1); attempt <= 2; attempt += 1) {
      const currentDescriptor = descriptor;
      if (attempt > 1 && !coachReplacementAllowed()) {
        appendNotice(`핸드 ${handNo} 코치 교체 시작 경계에서 예산(5초)이 남지 않아 고정 문구로 대체합니다.`);
        await completeCoachUnavailable({
          owner,
          handNo,
          generation: currentDescriptor.generation,
          reason: 'finalize-no-replacement-budget',
          fallbackEnvelopePath: currentDescriptor.exactEnvelopePath,
        });
        return;
      }
      const prompt = buildCoachPrompt({
        handNo,
        selection: coachSelection,
        overfoldReserved: currentDescriptor.overfoldReserved === true,
        retry: attempt === 2,
        intentNote,
        focusLines,
      });
      let handle = null;
      let record = null;
      let accepted = false;
      let heartbeatTimedOut = false;
      // #192 S2b: once a failure inside the spawn sequence below has already resolved this
      // attempt's termination (e.g. the null-identity branch's own handle.terminate()), the
      // outer catch must reuse that result instead of invoking terminate() a second time for
      // the same failure.
      let terminationOutcome = null;
      // #192 S3: set alongside `terminationOutcome` the instant the null-identity branch
      // settles this attempt, so the outer catch can tell "this failure originated inside
      // the identity-unavailable branch" apart from an ordinary confirmed-termination
      // failure elsewhere in the try. The two must not be treated the same: a confirmed
      // identity-unavailable termination never earns a replacement attempt, even when a
      // later step in that same branch (e.g. fenceCurrentGeneration()) throws.
      let identityUnavailableReason = null;
      try {
        if (deferCoachIfPaused(handNo)) return;
        if (typeof opts.coachSpawnCheckpoint === 'function') {
          const checkpointResult = await opts.coachSpawnCheckpoint({ handNo, attempt });
          // #192 O4: narrow test seam — a real `pause()` winning the race while this
          // checkpoint was awaited flips this same internal flag before its own await
          // resolves; driving the full managed control protocol synchronously inside a test
          // is impractical (`pause()` requires `managed` mode and the `playing` phase, which
          // this coach-only finalize fixture is never in). A checkpoint resolving to
          // `{ pauseRequested: true }` exercises the exact same `coachWorkSuspended()` branch
          // below a real pause would.
          if (checkpointResult?.pauseRequested) pauseRequested = true;
          // #192 O4: narrow test seam — genuinely reproducing "loop-state still names this
          // owner, but this instance never actually issued it" needs a second real loop
          // instance racing this one (every real `resume()`/`bootstrap()` immediately adds
          // its own freshly-minted owner to `issuedOwners`). A checkpoint resolving to
          // `{ retractIssuedOwner: true }` removes the just-captured `owner` from
          // `issuedOwners` in-process, exercising the `issuedOwners.has(owner)` half of the
          // re-check below in isolation from the `ownerSessionId !== owner` half.
          if (checkpointResult?.retractIssuedOwner) issuedOwners.delete(owner);
        }
        // E2 §3a: re-validate synchronously the instant the checkpoint releases. A
        // pause/stop that arrived while it was awaited must never spawn and must never
        // write even the `intent` sidecar — treat it exactly like the pre-checkpoint
        // suspension check above. An owner handoff during the checkpoint is the same:
        // do not spawn on behalf of an owner this loop instance no longer holds.
        // #192 S4 E1: also require that this exact instance is the one that minted
        // `owner` (`issuedOwners`), not merely that loop-state's `ownerSessionId` still
        // reads back the same string this coachPipeline call started with.
        if (deferCoachIfPaused(handNo)) return;
        assertBeforeResultWaitCutoff();
        const spawnLoopState = readLoopState();
        if (spawnLoopState?.ownerSessionId !== owner || !issuedOwners.has(owner)) return;

        const spawnTuple = {
          gameEpoch: spawnLoopState?.gameEpoch,
          owner,
          handNo,
          generation: currentDescriptor.generation,
          attempt,
        };
        const sidecarPath = coachSpawnEvidencePath(currentDescriptor.exactResultPath);
        // #192 O7: never downgrade a sidecar that already proves a live/closed child for
        // this exact attempt back to `intent` — a second pipeline run for the same attempt
        // path (duplicate/overlapping call) must not spawn a second child nor blind a later
        // reader to the first one. Re-read is pinned the same way I2 pins it.
        if (sidecarPath && sidecarPhaseRegressed(currentDescriptor.exactResultPath, spawnTuple)) {
          log('coach-spawn-evidence-regression', {
            handNo, generation: currentDescriptor.generation, attempt, phase: 'intent',
          });
          return;
        }
        // E2 §3b: record intent synchronously before ever spawning. An unwritable sidecar
        // can never later prove NOT_SPAWNED, so fail exactly as a pre-spawn cutoff would.
        if (sidecarPath) {
          try {
            writeSpawnEvidence(sidecarPath, { phase: 'intent', ...spawnTuple });
          } catch {
            await completeCoachUnavailable({
              owner,
              handNo,
              generation: currentDescriptor.generation,
              reason: 'spawn-evidence-unwritable',
              fallbackEnvelopePath: currentDescriptor.exactEnvelopePath,
            });
            return;
          }
        }
        // E2 §3c: the intent write can itself spend real time (commitTmp's rename
        // retries). Re-check the cutoff/suspension boundary before ever calling
        // oneshotStart, and record the abort so a later reader never mistakes a
        // crash-during-write for "never attempted".
        let crossedCutoff = null;
        try {
          assertBeforeResultWaitCutoff();
        } catch (cutoffError) {
          crossedCutoff = cutoffError;
        }
        if (crossedCutoff || coachWorkSuspended()) {
          // #192 O7: same guard as above, immediately before the aborted-before-spawn write
          // — a concurrent pipeline run for this same attempt could have progressed the
          // sidecar to `identity` in the gap since the intent write just above.
          if (sidecarPath && sidecarPhaseRegressed(currentDescriptor.exactResultPath, spawnTuple)) {
            log('coach-spawn-evidence-regression', {
              handNo, generation: currentDescriptor.generation, attempt, phase: 'aborted-before-spawn',
            });
          } else if (sidecarPath) {
            try {
              writeSpawnEvidence(sidecarPath, { phase: 'aborted-before-spawn', ...spawnTuple });
            } catch { /* the intent record already on disk still proves no spawn happened */ }
          }
          if (crossedCutoff) throw crossedCutoff;
          return;
        }

        handle = upperAdapter.oneshotStart({
          tier: 'upper',
          prompt,
          timeoutMs: COACH_GENERATION_MS,
        });
        let interrupt;
        const interrupted = new Promise((_, reject) => {
          interrupt = (code = 'COACH_HEARTBEAT_TIMEOUT') => reject(codedError(
            code,
            code === 'COACH_RESULT_ACCEPTED'
              ? '코치 heartbeat가 준비된 결과를 승격했습니다.'
              : '코치 heartbeat deadline이 만료됐습니다.',
          ));
        });
        // bind-handle is awaited before Promise.race below. Observe the interrupt Promise
        // immediately so a cutoff/heartbeat rejection during that child cannot be unhandled.
        interrupted.catch(() => {});
        // D2/FO-1: register the attempt record immediately after the child exists, before
        // any later step (including the null-identity branch below and bind-handle) can
        // throw and lose track of a live handle.
        // #192 O2: `exactResultPath`/`spawnTuple` let a confirmed termination for an
        // attempt that never reaches `bound: true` (bind-handle never ran) persist a
        // `closed-confirmed` sidecar from inside terminateCoachAttempt itself.
        record = {
          handNo, generation: currentDescriptor.generation, attempt, handle, interrupt,
          exactResultPath: currentDescriptor.exactResultPath, spawnTuple, bound: false,
        };
        coachAttempts.set(coachAttemptKey(handNo, currentDescriptor.generation), record);

        // E2 §3e: identity must be durably provable before bind-handle ever attempts to
        // persist it. #192 O6: reuse the exact same validator the sidecar reader applies
        // (`validSidecarIdentity`) so a blank/whitespace-only startTime can never be written
        // to the identity sidecar or bound as `pid:<blank>` — a plain non-null check let
        // that through even though the parser (`parsePersistedCoachHandle`) rejects it.
        const validIdentity = validSidecarIdentity({ pid: handle.pid, startTime: handle.startTime }) !== null;
        let identityWriteFailed = false;
        if (validIdentity && sidecarPath) {
          try {
            writeSpawnEvidence(sidecarPath, {
              phase: 'identity', ...spawnTuple, pid: handle.pid, startTime: String(handle.startTime),
            });
          } catch {
            identityWriteFailed = true;
          }
        }
        if (!validIdentity || identityWriteFailed) {
          if (sidecarPath) {
            try {
              writeSpawnEvidence(sidecarPath, { phase: 'identity-unavailable', ...spawnTuple });
            } catch { /* best effort; the fail-closed branch below does not depend on it */ }
          }
          // FO-2: a runtime can report a live child without a resolvable pid/startTime, or
          // the identity write itself can fail after a genuinely valid identity. Either way,
          // binding "<pid>:null" (or an identity nobody durably recorded) would let a later
          // resume trust an identity it never actually confirmed (fail-open). Never bind an
          // unverifiable handle — settle this attempt here instead.
          const identityFailureReason = identityWriteFailed ? 'spawn-evidence-unwritable' : 'identity-unavailable';
          // #192 I3: shared with any concurrent caller (e.g. terminateLiveCoachGenerations)
          // that reaches this exact record while this termination is still in flight.
          const termination = await terminateCoachAttempt(record);
          terminationOutcome = termination;
          identityUnavailableReason = identityFailureReason;
          const confirmed = termination?.confirmed === true;
          log('coach-identity-unavailable', {
            handNo,
            generation: currentDescriptor.generation,
            confirmed,
            reason: identityFailureReason,
          });
          const fenceCurrentGeneration = async () => {
            try {
              await runCoachBeforeResultCutoff([
                'fence',
                '--owner', owner,
                '--hand', String(handNo),
                '--generation', String(currentDescriptor.generation),
                '--reason', identityFailureReason,
              ]);
            } catch (fenceError) {
              // heartbeat may retire this exact generation independently; STALE_GENERATION
              // then means there is no live generation left to fence, not a failure.
              if (fenceError.code !== 'STALE_GENERATION') throw fenceError;
              log('coach-fence-already-retired', {
                handNo,
                generation: currentDescriptor.generation,
              });
            }
          };
          if (confirmed) {
            await fenceCurrentGeneration();
            await completeCoachUnavailable({
              owner,
              handNo,
              generation: currentDescriptor.generation,
              reason: identityFailureReason,
              fallbackEnvelopePath: currentDescriptor.exactEnvelopePath,
            });
            return;
          }
          await fenceCurrentGeneration();
          await runCoachBeforeResultCutoff([
            'adapter-disable',
            '--owner', owner,
            '--reason', identityFailureReason,
          ]);
          coachAdapterDisabled = true;
          await completeCoachUnavailable({
            owner,
            handNo,
            generation: currentDescriptor.generation,
            reason: identityFailureReason,
            fallbackEnvelopePath: currentDescriptor.exactEnvelopePath,
          });
          return;
        }
        await runCoachBeforeResultCutoff([
          'bind-handle',
          '--owner', owner,
          '--hand', String(handNo),
          '--generation', String(currentDescriptor.generation),
          '--handle', `${handle.pid}:${handle.startTime}`,
          '--spawn-evidence', '1',
        ]);
        // #192 O2: bind-handle succeeded — the authority row now carries a real handle, so a
        // later confirmed termination never needs (or should write) a `closed-confirmed`
        // sidecar for this attempt.
        record.bound = true;
        const completed = await Promise.race([handle.done, interrupted]);
        assertBeforeResultWaitCutoff();
        // The sidecar injects the fixed outcome before the note that is sealed and proved is
        // validated, and only the target ID is accepted. No text is filtered here. A first
        // pass keeps any outcome the model wrote anyway so the existing private-card
        // validators still see every word it produced; a deferral from that pass carries the
        // fixed outcome, never the model's.
        const parsedNote = sanitizeCoachOutput(completed?.raw);
        const noteChecks = {
          forbiddenDetailed: denyDetailed,
          replay: parseCapturedHand(inputs.replay.raw),
          allowedDecisionIds: new Set([coachSelection.decision.decisionId]),
        };
        try {
          validateCoachNote(applyProspectiveNoteContract(parsedNote, { keepModelOutcome: true }), handNo, noteChecks);
        } catch (containmentError) {
          if (containmentError.code === 'DEFER_COACH_OUTPUT' && containmentError.note) {
            containmentError.note = applyProspectiveNoteContract(containmentError.note);
          }
          throw containmentError;
        }
        const note = validateCoachNote(applyProspectiveNoteContract(parsedNote), handNo, noteChecks);
        const unavailableNotice = unavailableProcessNotice(processInput);
        if (unavailableNotice) note.text += `\n${unavailableNotice}`;
        writeJsonAtomic(currentDescriptor.exactResultPath, note);
        // #192 E3 f: the result was read only after `Promise.race([handle.done, …])`
        // resolved via `done` — the child's own close was observed before this accept.
        await runCoachBeforeResultCutoff([
          'accept',
          '--owner', owner,
          '--hand', String(handNo),
          '--generation', String(currentDescriptor.generation),
          '--forbidden-file', deny.path,
          '--accept-evidence', 'closed-child',
        ]);
        accepted = true;
        // The child's own result was read after `done` resolved (closed-child evidence);
        // treat the attempt as settled regardless of whether anyone calls terminate().
        settleCoachAttemptRecord(record, { confirmed: true });
        // A cutoff between accept and publish leaves this hand in the authority Q; the
        // post-cutoff residual drain owns it from there.
        if (!coachPublicationDeferred()) await executeCoachPublish(handNo, currentDescriptor.exactEnvelopePath);
        return;
      } catch (error) {
        if (error.code === 'DEFER_COACH_OUTPUT') {
          writeJsonAtomic(currentDescriptor.exactResultPath, error.note);
          await runCoachBeforeResultCutoff([
            'defer',
            '--owner', owner,
            '--hand', String(handNo),
            '--generation', String(currentDescriptor.generation),
            '--note-file', currentDescriptor.exactResultPath,
          ]);
          // #192 I3: shared — see the null-identity branch above.
          await terminateCoachAttempt(record);
          return;
        }
        if (error.code === 'COACH_RESULT_ACCEPTED') return;
        // COACH_FINALIZE_CUTOFF is only raised by terminateLiveCoachGenerations, which
        // already awaited handle.terminate() and settled this record before interrupting
        // this race. Terminating again here would call terminate() twice for the same
        // cutoff.
        if (error.code === 'COACH_FINALIZE_CUTOFF') return;
        heartbeatTimedOut = error.code === 'COACH_HEARTBEAT_TIMEOUT';
        if (accepted) throw error;
        // #192 S2b: the null-identity branch above already resolved this attempt's
        // termination when a later step in it threw (e.g. fenceCurrentGeneration()
        // rejecting with a non-STALE_GENERATION error). Reuse that result instead of
        // invoking terminate() a second time for the same failure. #192 I3: when it has
        // not, terminateCoachAttempt() shares any concurrent caller's in-flight call.
        const termination = terminationOutcome ?? await terminateCoachAttempt(record);
        if (coachWorkSuspended()) return;
        // Only the boolean confirmation authorizes replacement. `reason` is diagnostic,
        // never a hidden success signal.
        if (termination?.confirmed !== true) {
          if (!heartbeatTimedOut) {
            try {
              await runCoachBeforeResultCutoff([
                'fence',
                '--owner', owner,
                '--hand', String(handNo),
                '--generation', String(currentDescriptor.generation),
                '--reason', 'termination-unconfirmed',
              ]);
            } catch (fenceError) {
              // heartbeat may retire this exact generation while terminate() is still
              // pending. STALE_GENERATION then means there is no live generation left to
              // fence; it must not skip the fail-closed adapter transition below.
              if (fenceError.code !== 'STALE_GENERATION') throw fenceError;
              log('coach-fence-already-retired', {
                handNo,
                generation: currentDescriptor.generation,
              });
            }
          }
          await runCoachBeforeResultCutoff([
            'adapter-disable',
            '--owner', owner,
            '--reason', 'termination-unconfirmed',
          ]);
          coachAdapterDisabled = true;
          await completeCoachUnavailable({
            owner,
            handNo,
            generation: currentDescriptor.generation,
            reason: 'termination-unconfirmed',
            fallbackEnvelopePath: currentDescriptor.exactEnvelopePath,
          });
          return;
        }
        // #192 S3: a confirmed termination that originated inside the null-identity branch
        // (fenceCurrentGeneration() or a later step in that branch threw) is not an ordinary
        // confirmed failure — it is the exact same identity-unavailable condition the branch
        // itself would have sealed as unavailable had its own fence call succeeded. It must
        // never fall through to the attempt===1 replacement below; seal it here instead.
        if (identityUnavailableReason !== null) {
          await completeCoachUnavailable({
            owner,
            handNo,
            generation: currentDescriptor.generation,
            reason: identityUnavailableReason,
            fallbackEnvelopePath: currentDescriptor.exactEnvelopePath,
          });
          return;
        }
        // Attempt 1's child is confirmed gone: a pause here keeps the hand too.
        if (deferCoachIfPaused(handNo)) return;
        if (attempt === 1) {
          if (!coachReplacementAllowed()) {
            appendNotice(`핸드 ${handNo} 코치 교체 예산(5초)이 남지 않아 고정 문구로 대체합니다.`);
            await completeCoachUnavailable({
              owner,
              handNo,
              generation: currentDescriptor.generation,
              reason: 'finalize-no-replacement-budget',
              fallbackEnvelopePath: currentDescriptor.exactEnvelopePath,
            });
            return;
          }
          try {
            if (deferCoachIfPaused(handNo)) return;
            descriptor = await reserveCoach(owner, handNo, 2, inputs.stats.path);
          } catch (reserveError) {
            if (reserveError.code !== 'ADAPTER_DISABLED') throw reserveError;
            coachAdapterDisabled = true;
            try {
              await runCoachBeforeResultCutoff([
                'fence',
                '--owner', owner,
                '--hand', String(handNo),
                '--generation', String(currentDescriptor.generation),
                '--reason', 'adapter-disabled-before-attempt-2',
              ]);
            } catch (fenceError) {
              if (fenceError.code !== 'STALE_GENERATION') throw fenceError;
            }
            await completeCoachUnavailable({
              owner,
              handNo,
              generation: currentDescriptor.generation,
              reason: 'adapter-disabled-before-attempt-2',
              fallbackEnvelopePath: currentDescriptor.exactEnvelopePath,
            });
            return;
          }
          continue;
        }
        await completeCoachUnavailable({
          owner,
          handNo,
          generation: currentDescriptor.generation,
          reason: error.code ?? 'invalid-coach-output',
          fallbackEnvelopePath: currentDescriptor.exactEnvelopePath,
        });
        return;
      }
      // No `finally` here: every return/throw/continue path above already routed its
      // termination result (if any) through settleCoachAttemptRecord. A record survives
      // this attempt exactly when its last known termination was unconfirmed, so a later
      // terminate (heartbeat remediation, finalize cutoff, persisted reclaim) can still
      // confirm and remove it.
    }
  };

  const trackCoachTask = (handNo, work) => {
    let task;
    task = Promise.resolve()
      .then(() => (typeof work === 'function' ? work() : work))
      .catch((error) => {
        appendNotice(`핸드 ${handNo} 코치 파이프라인 오류: ${error.code ?? 'ERROR'}`);
        log('coach-error', { handNo, code: error.code ?? 'ERROR', ...childFailureDiagnostic(error) });
      })
      .finally(() => coachTasks.delete(task));
    coachTasks.add(task);
    return task;
  };

  const launchCoachPipeline = (handNo, options = {}) => (
    trackCoachTask(handNo, () => coachPipeline(handNo, options))
  );

  const publishQueuedCoachHand = async (handNo) => {
    const exactEnvelopePath = coachEnvelopePathFor(handNo);
    if (exactEnvelopePath && !coachPublicationDeferred()) await executeCoachPublish(handNo, exactEnvelopePath);
  };

  const drainQueuedCoachPublications = async ({ reconcileOnly = false } = {}) => {
    const attemptPath = path.join(root, '.publish-attempt.json');
    // begin-owner also reconciles under the authority lock, but keep this boundary
    // explicit: no queued envelope may reach the network before the latest snapshot has
    // had a reconcile-only chance to prove it was already published.
    await runCoach(['reconcile', '--snapshot-file', coachSnapshotPath]);
    for (;;) {
      const auth = readCoachAuthority();
      const queued = Object.values(auth?.publishQueue ?? {})
        .sort((left, right) => left.handNo - right.handNo)[0];
      if (!queued) return;
      if (reconcileOnly) {
        throw codedError(
          'COACH_RECONCILE_PENDING',
          `핸드 ${queued.handNo} 코치 Q의 reconcile 증명을 아직 확인하지 못했습니다.`,
        );
      }
      if (fs.existsSync(attemptPath)) {
        let attemptedCoachQueueId = null;
        try {
          const record = JSON.parse(fs.readFileSync(attemptPath, 'utf8'));
          if (typeof record?.coachAuthority?.queueId === 'string') {
            attemptedCoachQueueId = record.coachAuthority.queueId;
          }
        } catch {
          // publish.js owns malformed/stale attempt classification and recovery codes.
        }
        // The recorded body owns the current publishId regardless of which queued hand
        // supplied --from. Retry it first, then re-read authority before choosing a Q.
        await executePublish(['--from', queued.exactEnvelopePath, '--retry']);
        await runCoach(['reconcile', '--snapshot-file', coachSnapshotPath]);
        if (attemptedCoachQueueId) {
          const pending = Object.values(readCoachAuthority()?.publishQueue ?? {})
            .find((item) => item.queueId === attemptedCoachQueueId);
          if (pending) {
            throw codedError(
              'COACH_RECONCILE_PENDING',
              `핸드 ${pending.handNo} 코치 게시는 응답했지만 reconcile 증명을 확인하지 못했습니다.`,
            );
          }
        }
        continue;
      }
      await executeCoachPublish(queued.handNo, queued.exactEnvelopePath);
      let remaining = readCoachAuthority()?.publishQueue?.[String(queued.handNo)];
      if (remaining?.queueId === queued.queueId) {
        await runCoach(['reconcile', '--snapshot-file', coachSnapshotPath]);
        remaining = readCoachAuthority()?.publishQueue?.[String(queued.handNo)];
      }
      if (remaining?.queueId === queued.queueId) {
        throw codedError(
          'COACH_RECONCILE_PENDING',
          `핸드 ${queued.handNo} 코치 Q 게시 후 reconcile 증명을 확인하지 못했습니다.`,
        );
      }
    }
  };

  const beginCoachOwner = async (completed, { drainQueued = true } = {}) => {
    const owner = readLoopState()?.ownerSessionId;
    if (typeof owner !== 'string' || owner === '') throw codedError('NO_COACH_OWNER', '코치 ownerSessionId가 없습니다.');
    const reconcileOnly = readLoopState()?.halt?.code === 'COACH_RECONCILE_PENDING';
    const stats = await captureCoachStats('owner', { beforeResultCutoff: true });
    const begun = await runCoachBeforeResultCutoff([
      'begin-owner',
      '--owner', owner,
      '--completed', String(completed),
      '--stats-file', stats.path,
      '--snapshot-file', coachSnapshotPath,
      '--spawn-evidence', '1',
    ]);
    if (begun.adapterState === 'disabled' || begun.adapterState === 'unavailable') {
      coachAdapterDisabled = true;
    }
    // begin-owner has already reconciled the snapshot and atomically selected missing
    // descriptors. Existing owner-neutral Q must become visible before any new worker or
    // turn publication can overtake it; sealedSkipped is never a spawn list.
    if (drainQueued) {
      try {
        await drainQueuedCoachPublications({ reconcileOnly });
      } catch (error) {
        if (error.code === 'COACH_RECONCILE_PENDING') {
          writeLoopState({
            halt: {
              code: 'COACH_RECONCILE_PENDING',
              message: error.message,
            },
          });
        }
        throw error;
      }
      if (readLoopState()?.halt?.code === 'COACH_RECONCILE_PENDING') {
        writeLoopState({ halt: undefined });
      }
    }
    for (const descriptor of begun.descriptors ?? []) {
      if (stopRequested) break;
      const hand = await captureCoachHand(descriptor.handNo, { beforeResultCutoff: true });
      if (stopRequested) break;
      const replay = await captureCoachReplay(descriptor.handNo, { beforeResultCutoff: true });
      if (stopRequested) break;
      launchCoachPipeline(descriptor.handNo, {
        descriptor,
        prepared: { hand, replay, stats },
      });
    }
    for (const handNo of begun.unavailableSealed ?? []) {
      if (stopRequested) break;
      trackCoachTask(handNo, () => publishQueuedCoachHand(handNo));
    }
    return begun;
  };

  const fenceHeartbeatGeneration = async (owner, action, reason, { beforeResultCutoff = false } = {}) => {
    try {
      const runner = beforeResultCutoff ? runCoachBeforeResultCutoff : runCoach;
      await runner([
        'fence',
        '--owner', owner,
        '--hand', String(action.handNo),
        '--generation', String(action.generation),
        '--reason', reason,
      ]);
    } catch (error) {
      if (error.code !== 'STALE_GENERATION') throw error;
    }
  };

  const remediateHeartbeatAction = async (owner, action) => {
    assertBeforeResultWaitCutoff();
    const record = coachAttempts.get(coachAttemptKey(action.handNo, action.generation));
    if (action.action === 'timeout-fence') {
      if (record) record.interrupt();
      else {
        await completeCoachUnavailable({
          owner,
          handNo: action.handNo,
          generation: action.generation,
          reason: 'heartbeat-timeout',
        });
      }
      return;
    }
    if (action.action !== 'result-ready') return;

    let accepted = false;
    try {
      const deny = writeCoachDeny(action.handNo);
      const replayRaw = fs.existsSync(coachReplayPath(action.handNo))
        ? fs.readFileSync(coachReplayPath(action.handNo), 'utf8')
        : (await captureCoachReplay(action.handNo, { beforeResultCutoff: true })).raw;
      validateCoachNote(fs.readFileSync(action.exactResultPath, 'utf8'), action.handNo, {
        forbiddenDetailed: coachForbiddenDetailed(action.handNo),
        replay: parseCapturedHand(replayRaw),
      });
      // #192 E3 f: a `result-ready` heartbeat action only ever targets a result file the
      // pipeline itself wrote after `handle.done` resolved — same closed-child evidence.
      await runCoachBeforeResultCutoff([
        'accept',
        '--owner', owner,
        '--hand', String(action.handNo),
        '--generation', String(action.generation),
        '--forbidden-file', deny.path,
        '--accept-evidence', 'closed-child',
      ]);
      accepted = true;
      await publishQueuedCoachHand(action.handNo);
    } catch (error) {
      if (error.code === 'DEFER_COACH_OUTPUT') {
        writeJsonAtomic(action.exactResultPath, error.note);
        await runCoachBeforeResultCutoff([
          'defer',
          '--owner', owner,
          '--hand', String(action.handNo),
          '--generation', String(action.generation),
          '--note-file', action.exactResultPath,
        ]);
        return;
      }
      if (!record) throw error;
      // #192 I3: shared with any concurrent caller for this exact record.
      const termination = await terminateCoachAttempt(record);
      if (accepted) {
        if (termination?.confirmed !== true) {
          await runCoachBeforeResultCutoff([
            'adapter-disable',
            '--owner', owner,
            '--reason', 'result-ready-termination-unconfirmed',
          ]);
          coachAdapterDisabled = true;
        }
        record.interrupt('COACH_RESULT_ACCEPTED');
        throw error;
      }
      await fenceHeartbeatGeneration(owner, action, 'result-ready-accept-failed', { beforeResultCutoff: true });
      if (termination?.confirmed !== true) {
        await runCoachBeforeResultCutoff([
          'adapter-disable',
          '--owner', owner,
          '--reason', 'result-ready-termination-unconfirmed',
        ]);
        coachAdapterDisabled = true;
      }
      await completeCoachUnavailable({
        owner,
        handNo: action.handNo,
        generation: action.generation,
        reason: error.code ?? 'result-ready-accept-failed',
      });
      record.interrupt('COACH_RESULT_ACCEPTED');
      return;
    }

    if (record) {
      // #192 I3: shared with any concurrent caller for this exact record.
      const termination = await terminateCoachAttempt(record);
      if (termination?.confirmed !== true) {
        await runCoachBeforeResultCutoff([
          'adapter-disable',
          '--owner', owner,
          '--reason', 'result-ready-termination-unconfirmed',
        ]);
        coachAdapterDisabled = true;
      }
      record.interrupt('COACH_RESULT_ACCEPTED');
    }
  };

  const flushDeferredCoachNotes = async ({ finalizing = false } = {}) => {
    const owner = readLoopState()?.ownerSessionId;
    if (typeof owner !== 'string' || owner === '') return;
    const auth = readCoachAuthority();
    const sealFlushFailure = async (handNo, entry, reason) => {
      await completeCoachUnavailable({
        owner,
        handNo,
        generation: entry?.generation,
        reason,
        fallbackEnvelopePath: entry?.exactEnvelopePath ?? null,
        replaceDeferred: true,
      });
    };
    for (const [key, entry] of Object.entries(auth?.deferred ?? {})) {
      if (stopRequested) return;
      const handNo = Number(key);
      const note = entry?.note ?? entry;
      let replayRaw;
      try {
        replayRaw = fs.existsSync(coachReplayPath(handNo))
          ? fs.readFileSync(coachReplayPath(handNo), 'utf8')
          : (await captureCoachReplay(handNo, { beforeResultCutoff: true })).raw;
      } catch (error) {
        if (finalizing) await sealFlushFailure(handNo, entry, error.code ?? 'deferred-replay-missing');
        continue;
      }
      try {
        validateCoachNote(JSON.stringify(note), handNo, {
          forbiddenDetailed: coachForbiddenDetailed(handNo),
          replay: parseCapturedHand(replayRaw),
        });
      } catch (error) {
        if (error.code === 'DEFER_COACH_OUTPUT' && !finalizing) continue;
        if (finalizing) {
          await sealFlushFailure(handNo, entry, error.code ?? 'deferred-flush-failed');
          continue;
        }
        if (error.code === 'INVALID_COACH_OUTPUT' || error.code === 'DEFER_COACH_OUTPUT') continue;
        throw error;
      }
      const live = readCoachAuthority()?.hands?.[key];
      let generation = entry.generation ?? live?.generation;
      let resultPath = entry.exactResultPath ?? live?.exactResultPath;
      let envelopePath = entry.exactEnvelopePath ?? live?.exactEnvelopePath;
      // #192 E3 f: a deferred note is always the record of an already-closed child. If the
      // live generation still matches, this accept reuses that same closed-child evidence;
      // if it doesn't (the generation below was reserved fresh, with no child spawned for
      // it), the evidence is `no-spawn` instead.
      let acceptEvidence = 'closed-child';
      if (!live || live.generation !== generation) {
        const stats = await captureCoachStats(handNo, { beforeResultCutoff: true });
        const reserved = await reserveCoach(owner, handNo, 1, stats.path);
        generation = reserved.generation;
        resultPath = reserved.exactResultPath;
        envelopePath = reserved.exactEnvelopePath;
        acceptEvidence = 'no-spawn';
      }
      writeJsonAtomic(resultPath, note);
      const deny = writeCoachDeny(handNo);
      await runCoachBeforeResultCutoff([
        'accept',
        '--owner', owner,
        '--hand', String(handNo),
        '--generation', String(generation),
        '--forbidden-file', deny.path,
        '--accept-evidence', acceptEvidence,
      ]);
      if (!coachPublicationDeferred()) await executeCoachPublish(handNo, envelopePath);
    }
  };

  const heartbeatCoach = async () => {
    const owner = readLoopState()?.ownerSessionId;
    if (typeof owner !== 'string' || owner === '') return;
    // A fresh game has no authority until its first reserve/unavailable seal. There is
    // nothing to heartbeat before then, and manufacturing it during bootstrap would make
    // game startup depend on the publication lock.
    if (!fs.existsSync(coachAuthorityPath)) return;
    const heartbeat = await runCoachBeforeResultCutoff(['heartbeat', '--owner', owner]);
    if (stopRequested) return;
    await flushDeferredCoachNotes({
      finalizing: readLoopState()?.phase === 'finalizing',
    });
    const latest = readCoachAuthority();
    for (const action of heartbeat.actions ?? []) {
      if (stopRequested) break;
      const key = String(action.handNo);
      if (action.action === 'result-ready' && (
        latest?.deferred?.[key] || latest?.publishQueue?.[key] || latest?.publishedSeals?.[key]
      )) {
        continue;
      }
      log('coach-heartbeat', {
        handNo: action.handNo,
        action: action.action,
        generation: action.generation,
      });
      trackCoachTask(action.handNo, () => remediateHeartbeatAction(owner, action));
    }
  };

  const settleCoachTasks = async (deadlineNs) => {
    for (;;) {
      if (coachTasks.size === 0) return true;
      const remaining = remainingMsUntil(deadlineNs);
      if (remaining <= 0) return false;
      await settleOrTimeout(Promise.allSettled([...coachTasks]), remaining);
    }
  };

  // §9.2 (3): the sidecar owns termination; coach-control only records the boolean the
  // sidecar proves here. Only a positive confirmation authorizes an open review gate —
  // an unconfirmed worker is fenced and disables the adapter exactly as in play time.
  const terminateLiveCoachGenerations = async (owner, deadlineNs) => {
    const records = [...coachAttempts.values()];
    const outcomes = await Promise.all(records.map(async (record) => {
      // #192 I3: shares the in-flight termination with any other concurrent caller for this
      // exact record (e.g. the pipeline's own null-identity branch) instead of invoking
      // `terminate()` a second time. `settleCoachAttemptRecord` is applied inside
      // `terminateCoachAttempt` itself, using the real eventual result rather than the
      // deadline-bounded boolean this call alone observes.
      const invocation = terminateCoachAttempt(record);
      const settled = await settleValueBeforeDeadline(invocation, deadlineNs);
      if (settled.error) {
        log('finalize-terminate-error', {
          handNo: record.handNo,
          code: settled.error.code ?? 'ERROR',
        });
      }
      const confirmed = settled.settled && !settled.error && settled.value?.confirmed === true;
      return { record, confirmed };
    }));

    let confirmed = true;
    for (const outcome of outcomes) {
      if (!outcome.confirmed) confirmed = false;
      outcome.record.interrupt('COACH_FINALIZE_CUTOFF');
    }
    if (!confirmed && remainingMsUntil(deadlineNs) > 0) {
      for (const outcome of outcomes.filter((row) => !row.confirmed)) {
        await fenceHeartbeatGeneration(
          owner,
          { handNo: outcome.record.handNo, generation: outcome.record.generation },
          'finalize-termination-unconfirmed',
        );
      }
      await runCoach([
        'adapter-disable',
        '--owner', owner,
        '--reason', 'finalize-termination-unconfirmed',
      ]);
      coachAdapterDisabled = true;
    }
    const tasksSettled = await settleCoachTasks(deadlineNs);
    return confirmed
      && tasksSettled
      && coachAttempts.size === 0
      && coachTasks.size === 0;
  };

  const haltFinalization = (code, message, extra = {}) => {
    appendNotice(message);
    writeLoopState({ halt: { code, message, ...extra } });
    log('finalize-halt', { code });
    return codedError(code, message, extra);
  };

  const persistedCoachRecovery = ({ owner, unresolved }) => {
    const commands = unresolved.flatMap((attempt) => {
      if (attempt.handNo == null || attempt.generation == null) return [];
      const base = [
        COACH_CLI, 'cleanup-result',
        '--owner', owner,
        '--hand', String(attempt.handNo),
        '--generation', String(attempt.generation),
        '--cleanup-state', 'released',
      ];
      // LIVE takes precedence over both write authorization and foreign ownership.
      if (persistedRecoveryClass(attempt.reason) === 'live') return [];
      if (attempt.cleanupAuthorized) {
        return [{ program: process.execPath, args: [...base, '--game-dir', root], requiresOperatorConfirmation: true }];
      }
      // #192 O1/L1/J5: a genuinely foreign row (its own ownerSessionId differs from the
      // current owner, and it is not cleanupEligible — e.g. a legacy row judgment g could
      // not auto-recover) gets a recovery command naming its actual owner — mirrors
      // coach-control.js's recordCleanup `--row-owner` escape hatch, which the loop itself
      // never runs on its own. `cleanupAuthorized` can also be false for a *same*-owner row
      // whose write attempt itself failed for an unrelated reason (e.g. FENCE_CHILD_FAILED)
      // — that is not a foreign-row case, and must not fabricate a `--row-owner` command
      // for it.
      if (
        typeof attempt.ownerSessionId === 'string'
        && attempt.ownerSessionId
        && attempt.ownerSessionId !== owner
      ) {
        // #192 J5: never pre-fill `--operator-confirmed 1` — that would let an operator run
        // the emitted command verbatim without ever having verified that no coach CLI
        // process of this game remains. `requiresOperatorConfirmation` flags the command so
        // the halt message can say so; the operator must append the flag themselves.
        return [{
          program: process.execPath,
          args: [
            ...base,
            '--row-owner', attempt.ownerSessionId,
            '--game-dir', root,
          ],
          requiresOperatorConfirmation: true,
        }];
      }
      return [];
    });
    return {
      code: 'COACH_HANDLE_UNRESOLVED',
      owner,
      attempts: unresolved,
      // #215: requirement, then observation. The commands need only a lock.json that carries
      // this sessionToken; `observed.serverLock` is what the halt saw, at `observedAt`.
      prerequisites: {
        serverLockSessionToken: readLoopState()?.sessionToken ?? null,
      },
      observed: {
        serverLock: deriveServerLockObservation({
          readLock: readServerLock, expectedToken: readLoopState()?.sessionToken ?? null,
          bindingVerified: serverBindingVerified, processAlive, startTimeOf: serverStartTimeOf,
        }),
      },
      commands,
      ...(commands.some((cmd) => cmd.requiresOperatorConfirmation === true)
        ? { requiresOperatorConfirmation: true }
        : {}),
    };
  };

  const persistedCoachRecoveryMessage = (recovery, phase) => {
    const unresolved = recovery.attempts;
    let base;
    if (unresolved.some((row) => persistedRecoveryClass(row.reason) === 'live')) {
      base = `코치 프로세스가 아직 종료되지 않아 ${phase}를 중단합니다.`;
    } else if (unresolved.length > 0 && unresolved.every((row) => (
      row.handNo == null && row.reason === 'RESUME_RECLAIM_DEADLINE_EXCEEDED'
    ))) {
      base = `persisted coach 회수 deadline이 초과돼 ${phase}를 중단합니다. 다시 resume하세요.`;
    } else if (recovery.commands.length > 0) {
      base = `persisted 코치 handle identity를 확인할 수 없어 ${phase}를 중단합니다.`;
    } else {
      base = `persisted 코치 authority 또는 handle을 확인할 수 없어 ${phase}를 중단합니다. authority 수동 복구가 필요합니다.`;
    }
    const confirmationNote = recovery.requiresOperatorConfirmation
      ? 'halt.recovery.commands를 검토하고, 이 게임의 coach CLI 자식이 남아있지 않은지 직접 확인한 뒤 --operator-confirmed 1을 붙여 실행한 뒤 resume하세요. 명령은 같은 sessionToken의 lock.json만 있으면 실행되며 서버가 떠 있을 필요는 없습니다.'
      : null;
    const reasons = [...new Set(unresolved.map((row) => row.reason).filter(Boolean))];
    return [base, unresolvedEvidenceGuidance(unresolved), confirmationNote, `reasons: ${reasons.join(', ')}`].filter(Boolean).join(' ');
  };

  const haltForPersistedCoachRecovery = ({ owner, unresolved }) => {
    const recovery = persistedCoachRecovery({ owner, unresolved });
    const message = persistedCoachRecoveryMessage(recovery, 'finalize');
    appendNotice(message);
    const current = readLoopState()?.finalization ?? baseFinalizationCheckpoint();
    writeLoopState({
      finalization: {
        ...current,
        cutoff: {
          ...(current.cutoff ?? {}),
          at: isoNow(now),
          terminationConfirmed: false,
          reason: 'persisted_worker_unresolved',
          reviewGate: 'closed',
        },
        recovery,
      },
      halt: { code: 'FINALIZATION_ABORTED', message, recovery },
    });
    log('finalize-halt', { code: 'FINALIZATION_ABORTED', reason: 'persisted_worker_unresolved' });
    return codedError('FINALIZATION_ABORTED', message, { recovery });
  };

  const haltForPlayingCoachRecovery = ({ owner, unresolved }) => {
    const recovery = persistedCoachRecovery({ owner, unresolved });
    const message = persistedCoachRecoveryMessage(recovery, 'playing owner 교대');
    appendNotice(message);
    writeLoopState({ halt: { code: 'COACH_HANDLE_UNRESOLVED', message, recovery } });
    log('resume-halt', { code: 'COACH_HANDLE_UNRESOLVED' });
    return codedError('COACH_HANDLE_UNRESOLVED', message, { recovery });
  };

  const clearPlayingCoachRecoveryHalt = () => {
    if (readLoopState()?.halt?.code === 'COACH_HANDLE_UNRESOLVED') {
      writeLoopState({ halt: undefined });
    }
  };

  const baseFinalizationCheckpoint = () => ({
    startedAt: finalizationDeadlineStartedAt ?? isoNow(now),
    budgetMs: finalizeBudgetMs,
    resultWaitMs: finalizeBudgetMs - finalizeCutoffLeadMs,
  });

  const enterReviewGenerationScope = async (completed) => {
    // The 20-second coach-cutoff budget ends at the open review gate. Evaluator and
    // synthesizer calls in Task 7B own independent 300-second generation deadlines.
    finalizationDeadlineNs = null;
    finalizationDeadlineStartedAt = null;
    finalizeResultWaitCutoffNs = null;
    publishDeadlineNs = null;
    const current = readLoopState()?.finalization ?? baseFinalizationCheckpoint();
    writeLoopState({
      finalization: {
        ...current,
        deadlineScope: 'review_generation',
        reviewGenerationTimeoutMs: REVIEW_GENERATION_MS,
      },
    });
    await opts.reviewGateCheckpoint?.();
    // A fresh child after the reset is the handoff proof: it must not inherit the expired
    // cutoff supervisor timeout, and it revalidates the durable authority gate for 7B.
    const handoff = await runCoach(['completeness', '--completed', String(completed)]);
    if (handoff.reviewGateOpen !== true) {
      throw haltFinalization(
        'REVIEW_GATE_CLOSED',
        'Task 7B handoff에서 코치 completeness review gate를 재확인하지 못했습니다.',
      );
    }
    const refreshed = readLoopState()?.finalization ?? {};
    writeLoopState({
      finalization: {
        ...refreshed,
        reviewHandoff: { at: isoNow(now), reviewGateOpen: true },
      },
    });
    return handoff;
  };

  // D9: an out-of-bounds sentence is removed instead of discarding the review;
  // only an output that loses most of its substance is rejected and retried.
  const REVIEW_MAX_REMOVED_SHARE = 0.4;
  const validateReviewOutput = (raw, { requireHeadings = false, onSanitized } = {}) => {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw codedError('EMPTY_REVIEW_OUTPUT', '리뷰 모델 출력이 비어 있습니다.');
    }
    const sanitized = sanitizeCoachingText(raw.trim());
    const text = sanitized.text;
    if (!text || sanitized.removed > sanitized.total * REVIEW_MAX_REMOVED_SHARE || !coachingClaimAllowed(text)) {
      throw codedError('REVIEW_CLAIM_REJECTED', '리뷰 출력이 근거 범위를 벗어납니다.');
    }
    if (sanitized.removed) onSanitized?.(sanitized.removed, sanitized.total);
    if (requireHeadings && REVIEW_HEADING_PATTERNS.some((pattern) => !pattern.test(text))) {
      throw codedError('REVIEW_HEADINGS_MISSING', '종합 리뷰에 필수 한국어 heading 네 개가 없습니다.');
    }
    return text;
  };

  // A sealed review is checked without rewriting it: the coaching predicate
  // accepts everything the legacy predicate accepted, so older reviews resume.
  const validateStoredReview = (text) => {
    if (typeof text !== 'string' || text.trim() === '') {
      throw codedError('EMPTY_REVIEW_OUTPUT', '리뷰 모델 출력이 비어 있습니다.');
    }
    const trimmed = text.trim();
    if (!coachingClaimAllowed(trimmed)) throw codedError('REVIEW_CLAIM_REJECTED', '리뷰 출력이 근거 범위를 벗어납니다.');
    if (REVIEW_HEADING_PATTERNS.some((pattern) => !pattern.test(trimmed))) {
      throw codedError('REVIEW_HEADINGS_MISSING', '종합 리뷰에 필수 한국어 heading 네 개가 없습니다.');
    }
    return trimmed;
  };

  const terminateReviewAttempt = async (handle) => {
    if (!handle) return { confirmed: true, reason: 'NOT_SPAWNED' };
    if (typeof handle.terminate !== 'function') {
      return { confirmed: false, reason: 'TERMINATE_UNAVAILABLE' };
    }
    try {
      const result = await handle.terminate();
      return result && typeof result === 'object'
        ? result
        : { confirmed: false, reason: 'BAD_TERMINATE_RESULT' };
    } catch (error) {
      return { confirmed: false, reason: error.code ?? 'TERMINATE_FAILED' };
    }
  };

  const runReviewStage = async ({ stage, prompt, requireHeadings = false }) => {
    // Only static instructions cross attempts; rejected output and error messages
    // remain private diagnostics and can never become a subsequent model input.
    const corrections = new Map([
      ['EMPTY_REVIEW_OUTPUT', '빈 출력이 거절되었습니다. 요청한 한국어 평가 본문을 작성하세요.'],
      ['REVIEW_CLAIM_REJECTED', '근거 범위를 벗어난 문장이 많았습니다. 최적·정답·GTO·솔버 판정, 확정 누수, 숫자를 붙인 EV 주장을 쓰지 마세요. 기대값은 숫자 없이 개념으로만 쓰고, 수치는 입력에 주어진 사실 카드 값만 인용하세요.'],
      ['REVIEW_HEADINGS_MISSING', '필수 제목이 누락되었습니다. 원래 요청에 명시된 한국어 제목 네 개를 모두 포함하세요.'],
    ]);
    let correctionCode = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      let handle = null;
      let failure = null;
      let raw;
      try {
        handle = upperAdapter.oneshotStart({
          tier: 'upper',
          prompt: correctionCode
            ? `${prompt}\n\n교정 안내 (${correctionCode}): ${corrections.get(correctionCode)}`
            : prompt,
          timeoutMs: REVIEW_GENERATION_MS,
        });
        if (!handle || !handle.done || typeof handle.done.then !== 'function') {
          throw codedError('INVALID_REVIEW_HANDLE', `${stage} oneshot handle 계약이 올바르지 않습니다.`);
        }
        const completed = await handle.done;
        raw = completed?.raw;
        return validateReviewOutput(raw, { requireHeadings,
          onSanitized: (removed, total) => log('review-sanitized', { stage, attempt, removed, total }) });
      } catch (error) {
        if (error?.code === 'CLI_FAILED' && error?.exitCode === 0 && error?.outputKind === 'empty') {
          raw = '';
          failure = codedError('EMPTY_REVIEW_OUTPUT', '리뷰 모델 출력이 비어 있습니다.');
        } else failure = error;
      }

      // Each failed attempt owns a distinct child and distinct 300-second adapter timer.
      // A second child may start only after the first child has positively terminated.
      const termination = await terminateReviewAttempt(handle);
      const secrets = [readLoopState()?.sessionToken];
      correctionCode = corrections.has(failure?.code) ? failure.code : null;
      log('review-attempt-failed', {
        stage,
        attempt,
        code: failure?.code ?? 'ERROR',
        message: sanitizeReviewDiagnostic(failure?.message, secrets, 512),
        terminationConfirmed: termination.confirmed === true,
        retryCorrectionCode: attempt === 1 && termination.confirmed === true ? correctionCode : null,
        ...preserveReviewFailure(root, { stage, attempt, raw, secrets }),
      });
      if (termination.confirmed !== true) {
        throw codedError(
          'REVIEW_TERMINATION_UNCONFIRMED',
          `${stage} ${attempt}번째 시도 종료를 확인하지 못해 리뷰를 중단합니다.`,
          { cause: failure, stage, attempt },
        );
      }
      if (attempt === 1) continue;
      throw codedError(
        'REVIEW_ATTEMPTS_EXHAUSTED',
        `${stage} 출력이 두 번 모두 계약을 만족하지 못했습니다.`,
        { cause: failure, stage, terminationConfirmed: true },
      );
    }
    throw codedError('REVIEW_ATTEMPTS_EXHAUSTED', `${stage} 시도를 완료하지 못했습니다.`);
  };

  const buildEvaluatorPrompt = ({ completed, processInput, factsLines = [] }) => [
    '역할: 격리 evaluator',
    '아래 인라인 입력만 사용하고 파일·도구·네트워크를 조회하지 마라.',
    '각 결정 시점에 사용자가 볼 수 있었던 공개 정보만으로 과정 품질을 한국어로 평가하라.',
    '실제 게임 결과와 players.json/상대 아키타입은 제공되지 않았으며 추측하거나 언급하지 마라.',
    '표본이 30핸드 미만이면 반드시 참고용이라고 명시하라.',
    ...(trainingOn ? [
      '',
      'training aggregate (qualified reference grades = exactComparable only, independent of chip result; projected references are ungraded):',
      JSON.stringify(trainingAggregate(root)),
    ] : []),
    '',
    `completed hands: ${completed}`,
    'decision-time process input:',
    JSON.stringify(eligibleProcessInput(processInput)),
    '',
    'decision facts (엔진 계산, 사용자 결정별 — 수치는 이 값만 인용):',
    ...(factsLines.length ? factsLines : ['(없음)']),
    '',
    '중요한 결정마다 사실 카드의 수치(필요 승률·SPR·에퀴티·선택 크기)를 근거로 과정을 평가하라.',
    '사실 카드에 "가격 비교(칩 기준 …)" 문장이 있는 결정(콜 뒤에 베팅이 없는 닫힌 결정)은 그 문장을 "추정 레인지 기준"이라는 단서와 함께 인용할 수 있다. 그 밖의 결정에서는 필요 승률과 에퀴티를 직접 견주어 판정하지 마라. "드로 아웃이 나올 확률"은 이길 확률이 아니다.',
    '검증된 최적·GTO 정답·확정 누수를 주장하지 마라. 기대값(EV)은 숫자 없이 개념으로만 쓴다.',
    '출력은 비어 있지 않은 한국어 과정 평가 본문만 작성하라.',
  ].join('\n');

  const exploitReveal = (players) => Object.entries(modelsFromPlayers(players, {
    derived: readDerivedPolicyConfigs(root),
  })).map(([playerId, model]) => ({
    playerId,
    opponentModelId: model.opponentModelId,
    policyVersion: model.policyVersion,
    deviations: (model.deviations ?? []).map((row) => ({
      street: row.selector?.street ?? null,
      from: row.from,
      to: row.to,
    })),
  }));

  const outcomeRecord = (record) => {
    const out = {};
    for (const key of [
      'handNo', 'board', 'endStacks', 'pots', 'showdown', 'folded', 'allIn', 'uncalledReturns',
      'holes', 'positions', 'actions',
    ]) {
      if (Object.hasOwn(record ?? {}, key)) out[key] = structuredClone(record[key]);
    }
    return out;
  };

  const buildSynthesizerPrompt = ({ evaluator, result, outcomeRecords, playersRaw, exploitRaw, selfOpponentsRaw, playBlock = null }) => [
    '역할: 종합자',
    '아래 인라인 입력만 사용하고 파일·도구·네트워크를 조회하지 마라.',
    'evaluator의 결과 독립적 과정 평가를 보존한 뒤 게임 결과와 실제 AI 아키타입을 분리해 해석하라.',
    '결과가 좋았다고 나쁜 과정을 칭찬하거나 결과가 나쁘다고 좋은 과정을 비난하지 마라.',
    '검증된 최적·GTO 정답·확정 누수를 주장하지 마라. 기대값(EV)은 숫자 없이 개념으로만 쓰고, 수치는 evaluator output과 play report에 있는 값만 인용한다.',
    '',
    'evaluator output:',
    evaluator,
    '',
    'game result:',
    JSON.stringify({ result }),
    '',
    'replay outcome records (핸드 종료 후 공개 범위, provided only after evaluator completion):',
    JSON.stringify(outcomeRecords),
    '',
    'players.json:',
    playersRaw,
    '',
    'exploit policies (post-game only, heuristic, no EV):',
    exploitRaw ?? '[]',
    '',
    'selfOpponents:',
    selfOpponentsRaw ?? 'null',
    '',
    'play report (결정론 집계 — 이번 게임의 점검과 최근 게임들의 누적 패턴. 점수가 아니며 evaluator는 보지 않았다):',
    playBlock ?? '없음',
    '',
    "self-mirror 좌석이 있으면 '각 AI의 실제 아키타입 공개' 절에서 어느 좌석이 사용자 복제였는지와 사용자가 그것을 알아챘을 만한 단서를 평가하라. 수치는 selfOpponents의 것만 인용하고 유사도를 실력으로 해석하지 마라.",
    '',
    '마크다운 본문에 다음 네 heading을 모두 그대로 포함하라:',
    '## 내 성향 통계',
    '## 결정적 핸드 2~3개 리플레이',
    '## 각 AI의 실제 아키타입 공개 + 읽기 평가',
    '## 다음 게임에서 연습할 것',
    '마지막 항목에는 다음 게임에서 연습할 것 1~2가지를 제시하라.',
    "play report가 있으면 '다음 게임에서 연습할 것'은 그 패턴과 이번 게임의 근거에 묶어 쓴다. play report에 '직전 게임'과 '그 전'의 비교가 적혀 있으면 한 줄로 옮기고, 없으면 비교를 만들지 마라.",
    "play report의 '살펴볼 패턴'을 확정된 실수로 바꿔 쓰지 말고, '추정 레인지'·'기준표 대조' 수치에는 그것이 참고값이라는 단서를 유지하라.",
  ].join('\n');

  const machineReview = ({ statsRaw, players, result, evaluator = null, records = [], notes = [], seats = 6, gameLines = [], playLines = [] }) => {
    const stats = JSON.parse(statsRaw).perPlayer;
    const user = stats?.user;
    const count = (value) => Number.isSafeInteger(value) && value >= 0 ? String(value) : '확인 불가';
    const percent = (value, sample) => Number.isFinite(value) && value >= 0 && value <= 1 && sample > 0
      ? `${(100 * value).toFixed(1)}%` : '표본 없음';
    const chips = Number.isSafeInteger(user?.net)
      ? `${user.net > 0 ? '+' : ''}${user.net}칩` : '확인 불가';
    const labels = { TAG: '신중한 공격형 (TAG)', LAG: '폭넓은 공격형 (LAG)', Nit: '매우 신중한 유형 (Nit)',
      CallingStation: '콜을 선호하는 유형 (CallingStation)', Maniac: '매우 공격적인 유형 (Maniac)',
      Trickster: '변화를 섞는 유형 (Trickster)',
      SelfMirror: '나를 닮은 복제 상대 (self-mirror)',
      SelfExploiter: '나를 공략하는 상대 (self-exploiter)' };
    const decisionSample = (row) => (Number.isSafeInteger(row?.decisionSample) ? row.decisionSample : row?.sample);
    const names = sanitizePlayersForReview(players, {
      gameOver: true, derived: readDerivedPolicyConfigs(root),
    })
      .filter((player) => player.playerId !== 'user').map((player) => {
        const observed = stats?.[player.playerId];
        const name = String(player.name ?? '이름 미확인').replace(/[\\`*_[\]<>|\r\n]/g, ' ');
        return `- ${name} — 설정된 성향: ${labels[player.archetype] ?? '확인 불가'}. `
          + `관찰 기록: ${count(observed?.sample)}핸드, 자발적 참여 ${percent(observed?.vpip, decisionSample(observed))}, `
          + `프리플롭 레이즈 ${percent(observed?.pfr, decisionSample(observed))}.`;
      });
    const resultText = { completed: '예정 핸드 완료', abort: '중단', win: '승리', lose: '패배' }[result] ?? '종료';
    const band = vpipBand(seats);
    const found = processDetectors(records);
    const checks = detectorLinesKo(found);
    const losses = found.biggestLosses.map((row) => `- 핸드 ${row.handNo}: ${row.lost}칩 손실. ${row.line ?? '결정 시점 증거가 없거나 유효하지 않음'}`);
    const practice = [];
    if (found.foldWhenCheck.length) practice.push('- 체크할 수 있을 때는 폴드 대신 체크해 다음 카드를 무료로 본다.');
    if (found.minRaises.raises >= 3 && found.minRaises.count / found.minRaises.raises >= 0.5) {
      practice.push('- 레이즈 전에 크기의 목적(밸류·블러프·보호)을 한 줄로 정하고, 최소 레이즈를 기본값으로 쓰지 않는다.');
    }
    if (found.weakStackOffs.length) practice.push('- 탑페어 미만으로 남은 스택을 넣기 전에 판단 보조의 필요 승률과 SPR을 확인한다.');
    if (!practice.length) practice.push('- 판단 보조(팟 오즈·필요 승률·SPR)를 보며 결정마다 근거를 한 줄씩 의도 메모로 남긴다.');
    const demote = (text) => text.split('\n').map((line) => line.replace(/^#{1,3}\s/, '#### ')).join('\n');
    return [
      '## 내 성향 통계', '',
      `- 플레이한 핸드: ${count(user?.sample)}핸드 (프리플랍 결정 기회 ${count(decisionSample(user))}핸드)`,
      `- 자발적 프리플롭 참여: ${percent(user?.vpip, decisionSample(user))} (참고 범위 ${band.vpip[0]}~${band.vpip[1]}%)`,
      `- 프리플롭 레이즈: ${percent(user?.pfr, decisionSample(user))} (참고 범위 ${band.pfr[0]}~${band.pfr[1]}%)`,
      `- 칩 증감: ${chips}`,
      `- 게임 결과: ${resultText}`, '',
      '이 값은 이번 세션의 관찰 기록입니다. 참고 범위는 일반적인 캐시 게임 기준이며 실력이나 전략의 우열을 판정하지 않습니다.', '',
      '## 결정적 핸드 2~3개 리플레이', '',
      evaluator
        ? 'LLM 설명을 제공할 수 없습니다. 아래는 결과 공개 전에 작성된 과정 평가와 엔진이 계산한 결정 점검입니다.'
        : 'LLM 설명을 제공할 수 없습니다. 아래는 엔진이 계산한 결정 점검입니다.', '',
      ...(evaluator ? ['### 과정 평가(결과 공개 전 작성)', '', demote(evaluator), ''] : []),
      '### 칩 손실이 컸던 핸드', '',
      ...(losses.length ? losses : ['- 칩을 잃은 핸드가 없습니다.']), '',
      '### 결정 점검(엔진 계산)', '',
      ...(checks.length || gameLines.length ? [...checks, ...gameLines] : ['- 자동 점검에서 두드러진 패턴이 없었습니다.']), '',
      ...(notes.length ? [REVIEW_COACH_HEADING, '', ...notes.map((note) => `- ${note}`), ''] : []),
      '## 각 AI의 실제 아키타입 공개 + 읽기 평가', '',
      '설정된 성향은 게임 시작 시의 정책 설정입니다. 아래 관찰 기록만으로 그 성향이 입증되거나 상대 읽기가 정확했다고 판단할 수는 없습니다.',
      ...(names.length ? names : ['AI 성향 기록을 확인할 수 없습니다.']), '',
      '## 다음 게임에서 연습할 것', '',
      ...practice,
      ...(playLines.length ? ['', '최근 게임들에서 반복된 패턴(결정론 집계, 점수 아님):', '', ...playLines] : []),
    ].join('\n');
  };

  const appendTrainingPendingToReview = (text) => {
    let section = '';
    try {
      const players = readJsonOptional(playersPath, 'PLAYERS') ?? [];
      section = buildSelfOpponentSection({
        root,
        players,
        derived: readDerivedPolicyConfigs(root),
      });
    } catch (error) {
      section = `자기 상대 비교를 만들지 못했습니다 (${error.code ?? 'ERROR'})`;
    }
    const withSection = section ? `${text}\n\n${section}` : text;
    if (!trainingOn) return withSection;
    const pending = trainingAggregate(root).pending ?? 0;
    return `${withSection}\n\n미완료 학습 평가: ${pending}건`;
  };

  // What the play report adds to a review: this game's own pattern lines and the store's
  // cumulative focus and reference rows (training/play-report.js). Deterministic, advisory,
  // never a score. Every part is optional: a missing store, an unreadable archive or a slow
  // read leaves that part out and the review goes on as before.
  const reviewPlayInput = async (completed) => {
    const out = { gameLines: [], focusLines: [], block: null };
    try {
      const engine = readJsonOptional(engineStatePath, 'ENGINE_STATE');
      const records = [];
      for (let handNo = 1; handNo <= completed; handNo += 1) {
        try { const record = gameHandRecord(handNo, engine); if (record) records.push(record); } catch { /* shorter report */ }
      }
      out.gameLines = gameCheckLinesKo(gameChecksOf(records, {
        seats: Array.isArray(engine?.seats) ? engine.seats : [],
        reveal: engine?.config?.replayReveal === 'all' ? 'all' : 'showdown',
        key: `${root}\u0000${typeof engine?.sessionToken === 'string' ? engine.sessionToken : ''}`,
      }));
    } catch { out.gameLines = []; }
    let cumulative = null;
    if (storeDir) {
      // The scan gives the loop back after every hand; at the deadline it is told to stop
      // and the review goes on without the cumulative part.
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), 10_000);
      timer.unref?.();
      try {
        cumulative = await playReportReader(storeDir).read({ signal: deadline.signal });
      } catch { cumulative = null; } finally { clearTimeout(timer); }
    }
    const rows = [];
    if (cumulative?.report?.scope?.heroHands > 0) {
      out.focusLines = focusLinesKo(cumulative.report).slice(0, 3);
      const reference = cumulative.view.sections.find((section) => section.id === 'reference');
      rows.push(`[최근 ${cumulative.report.scope.games}게임 · 내가 받은 ${cumulative.report.scope.heroHands}핸드의 반복 패턴(살펴볼 패턴)]`,
        ...(out.focusLines.length ? out.focusLines : ['- 표본과 비율 기준을 넘긴 반복 패턴 없음']));
      if (reference) rows.push(`[기준표 대조 — ${reference.note}]`, ...reference.rows.slice(0, 6).map((row) => `- ${row.label}: ${row.value}`));
    }
    if (out.gameLines.length || rows.length) {
      out.block = ['[이번 게임 점검(엔진 계산, 살펴볼 패턴)]', ...(out.gameLines.length ? out.gameLines : ['- 두드러진 패턴 없음']), ...rows].join('\n');
    }
    return out;
  };

  const generateReview = async ({ completed, statsRaw }) => {
    // The outcome-blind evaluator text, once produced, backs the fallback review.
    let evaluatorText = null;
    const playInput = await reviewPlayInput(completed);
    const fallback = (reason) => {
      const engine = readJsonOptional(engineStatePath, 'ENGINE_STATE');
      const players = readJsonOptional(playersPath, 'PLAYERS');
      if (engine?.gameOver !== true || !['completed', 'abort', 'win', 'lose'].includes(engine.result)) {
        throw codedError('BAD_REVIEW_RESULT', '기계 리뷰에 필요한 종료 결과가 올바르지 않습니다.');
      }
      if (!Array.isArray(players) || !players.some((player) => player?.playerId === 'user')
        || players.some((player) => !player || typeof player.playerId !== 'string')) {
        throw codedError('BAD_PLAYERS', '기계 리뷰에 필요한 플레이어 정보가 올바르지 않습니다.');
      }
      const stats = JSON.parse(statsRaw)?.perPlayer;
      // A missing measurement can be displayed as unavailable, but a present
      // malformed player row is corrupt evidence, including non-user rows.
      if (!stats || typeof stats !== 'object' || Array.isArray(stats) || !stats.user
        || Object.values(stats).some((row) => !row || !Number.isSafeInteger(row.sample) || row.sample < 0
          || (row.net != null && !Number.isSafeInteger(row.net))
          || ['vpip', 'pfr'].some((key) => row[key] != null && (!Number.isFinite(row[key]) || row[key] < 0 || row[key] > 1)))) {
        throw codedError('BAD_REVIEW_STATS', '기계 리뷰에 필요한 관찰 통계가 올바르지 않습니다.');
      }
      const cutoff = readLoopState()?.finalization?.cutoff;
      if (cutoff?.reviewGate !== 'open' || cutoff.terminationConfirmed !== true
        || cutoff.completed !== completed || engine.lastHand?.handNo !== completed) {
        throw codedError('BAD_REVIEW_EVIDENCE', '종료 체크포인트와 기계 리뷰의 핸드 수가 일치하지 않습니다.');
      }
      const hostDealtHands = hostDealtHandsThrough(completed);
      if (hostDealtHands === null || stats.user.sample !== hostDealtHands) {
        throw codedError('BAD_REVIEW_EVIDENCE', '종료 체크포인트와 기계 리뷰의 핸드 수가 일치하지 않습니다.');
      }
      // Read derived evidence before optional sections can downgrade its errors.
      readDerivedPolicyConfigs(root);
      const records = [];
      for (let handNo = 1; handNo <= completed; handNo += 1) {
        try {
          const record = gameHandRecord(handNo, engine);
          if (record) records.push(record);
        } catch { /* a missing or foreign archive only shortens the report */ }
      }
      const review = validateReviewOutput(appendTrainingPendingToReview(machineReview({
        statsRaw, players, result: engine.result, evaluator: evaluatorText, records,
        // #290: the snapshot keeps every note as published; one the host is not sent is not
        // quoted here either.
        notes: coachNotesDigest(coachSnapshotPath, {
          withhold: (note) => coachHostTextLeaks(note, note.handNo, { event: 'review-coach-note-withheld' }),
        }),
        seats: engine.seats?.length ?? 6,
        gameLines: playInput.gameLines,
        playLines: playInput.focusLines,
      })), { requireHeadings: true });
      appendNotice('LLM 종합 리뷰를 제공할 수 없어 이번 세션의 관찰 기록으로 기계 리뷰를 작성했습니다.');
      log('review-machine-fallback', { reason });
      return review;
    };
    try {
      if (!upperAdapter || typeof upperAdapter.oneshotStart !== 'function') {
        return fallback('UPPER_ADAPTER_UNAVAILABLE');
      }
      const hands = [];
      for (let handNo = 1; handNo <= completed; handNo += 1) {
        const captured = semanticChildPayload(await runCli(['hand', String(handNo), '--redacted']));
        hands.push({ handNo, raw: JSON.stringify(captured) });
      }
      const processInput = buildProcessInput(hands.map(({ raw }) => parseCapturedHand(raw)));
      const eligibleInput = eligibleProcessInput(processInput);
      const eligibleHands = new Set(eligibleInput.hands.map((hand) => hand.handNo));
      const unavailableNotice = unavailableProcessNotice(processInput);
      if (eligibleHands.size === 0) {
        return appendTrainingPendingToReview([
          '## 내 성향 통계', '과정 평가는 판정 불가입니다.',
          '## 결정적 핸드 2~3개 리플레이', unavailableNotice,
          '## 각 AI의 실제 아키타입 공개 + 읽기 평가', '결정 시점 증거가 없어 읽기 평가는 제공할 수 없습니다.',
          '## 다음 게임에서 연습할 것', '다음 게임에서 결정 시점의 공개 정보와 합법 액션을 확인하세요.',
        ].join('\n'));
      }
      const factsLines = eligibleInput.hands.flatMap((hand) => (
        decisionFactsLines(hand).map((line) => `핸드 ${hand.handNo} ${line}`)
      )).slice(0, 160);
      const evaluatorPrompt = buildEvaluatorPrompt({ completed: eligibleHands.size, processInput, factsLines });
      const evaluator = await runReviewStage({
        stage: 'evaluator',
        prompt: evaluatorPrompt,
      });
      evaluatorText = evaluator;

      const engine = readJsonOptional(engineStatePath, 'ENGINE_STATE');
      const players = readJsonOptional(playersPath, 'PLAYERS');
      if (!engine || engine.gameOver !== true || typeof engine.result !== 'string') {
        throw codedError('BAD_REVIEW_RESULT', '종합 리뷰에 필요한 종료 결과가 없습니다.');
      }
      if (!Array.isArray(players)) {
        throw codedError('BAD_PLAYERS', '종합 리뷰에 필요한 players.json이 배열이 아닙니다.');
      }
      const replayRecords = [];
      for (const handNo of [...eligibleHands].sort((a, b) => a - b)) {
        const captured = semanticChildPayload(await runCli(['hand', String(handNo), '--replay']));
        const filePath = path.join(root, `.review-hand-${handNo}-replay.json`);
        writeJsonAtomic(filePath, captured);
        replayRecords.push(outcomeRecord(parseCapturedHand(fs.readFileSync(filePath, 'utf8'))));
      }
      const trimmed = trimReviewReplays(replayRecords);
      if (trimmed.stage) log('review-replay-budget', { stage: trimmed.stage, bytes: Buffer.byteLength(JSON.stringify(trimmed.records)) });
      const synthesizerPrompt = buildSynthesizerPrompt({
        evaluator,
        result: engine.result,
        outcomeRecords: trimmed.records,
        playersRaw: JSON.stringify(sanitizePlayersForReview(players, {
          gameOver: true, derived: readDerivedPolicyConfigs(root),
        })),
        exploitRaw: JSON.stringify(exploitReveal(players)),
        selfOpponentsRaw: (() => {
          try {
            return JSON.stringify(buildSelfOpponentsRaw({
              root,
              players,
              derived: readDerivedPolicyConfigs(root),
            }));
          } catch {
            return 'null';
          }
        })(),
        playBlock: playInput.block,
      });
      const synthesized = await runReviewStage({
        stage: 'synthesizer',
        prompt: synthesizerPrompt,
        requireHeadings: true,
      });
      return appendTrainingPendingToReview([synthesized, unavailableNotice].filter(Boolean).join('\n\n'));
    } catch (error) {
      if (error.code === 'REVIEW_ATTEMPTS_EXHAUSTED' && error.terminationConfirmed === true) {
        try { return fallback(error.code); } catch (fallbackError) { error = fallbackError; }
      }
      throw haltFinalization(
        'REVIEW_FAILED',
        `종합 리뷰 생성을 완료하지 못했습니다(${error.code ?? 'ERROR'}). 게임 상태와 코치 노트는 그대로 남습니다.`,
        { reason: error.code ?? 'ERROR' },
      );
    }
  };

  // The bytes written here are the sanitized review; its digest seals them.
  const checkpointGeneratedReview = (review) => {
    const sanitized = validateReviewOutput(review, { requireHeadings: true });
    writeTextAtomic(reviewPath, sanitized);
    const persisted = fs.readFileSync(reviewPath, 'utf8');
    const reviewSha256 = sha256Text(persisted);
    return writeLoopState({
      phase: 'review_generated',
      reviewSha256,
      halt: undefined,
    });
  };

  const readGeneratedReview = () => {
    const state = readLoopState();
    let review;
    try {
      review = fs.readFileSync(reviewPath, 'utf8');
    } catch (error) {
      throw haltFinalization(
        'REVIEW_FAILED',
        `review_generated 체크포인트의 review.md를 읽지 못했습니다(${error.code ?? 'ERROR'}). 재생성하지 않습니다.`,
      );
    }
    let validated;
    try {
      validated = validateStoredReview(review);
    } catch (error) {
      throw haltFinalization(
        'REVIEW_FAILED',
        `review_generated 체크포인트의 review.md가 검증에 실패했습니다(${error.code ?? 'ERROR'}). 재생성하지 않습니다.`,
      );
    }
    if (validated !== review || state?.reviewSha256 !== sha256Text(review)) {
      throw haltFinalization(
        'REVIEW_FAILED',
        'review_generated 체크포인트의 review.md digest가 일치하지 않아 재생성·게시하지 않습니다.',
      );
    }
    return { review, reviewSha256: state.reviewSha256 };
  };

  const snapshotReviewStatus = (reviewSha256) => {
    const snapshot = readJsonOptional(coachSnapshotPath, 'UI_SNAPSHOT');
    const matches = typeof snapshot?.review === 'string'
      && sha256Text(snapshot.review) === reviewSha256;
    return {
      matches,
      publishId: Number.isInteger(snapshot?.publishId) ? snapshot.publishId : null,
    };
  };

  const checkpointReviewPublished = ({ publishId = null } = {}) => writeLoopState({
    phase: 'review_published',
    ...(Number.isInteger(publishId) ? { lastPublishId: publishId } : {}),
    halt: undefined,
  });

  const publishGeneratedReview = async () => {
    await ensureGameOverViewPublished();
    if (readJsonOptional(engineStatePath, 'ENGINE_STATE')?.gameOver === true
      && !snapshotViewGameOver()) {
      throw haltFinalization(
        'REVIEW_FAILED',
        '스냅샷 view.gameOver가 아니라 리뷰 오버레이를 게시하지 않습니다. review_generated에서 재개할 수 있습니다.',
      );
    }
    const generated = readGeneratedReview();
    writeJsonAtomic(reviewEnvelopePath, { review: generated.review });

    // One loop step resolves either an already-recorded exact body or creates the review
    // attempt. Before every new body, compare the durable snapshot digest so an ack that
    // landed before the phase write never burns a second publishId.
    for (let step = 0; step < 4; step += 1) {
      const retry = fs.existsSync(publishAttemptPath);
      if (!retry) {
        const before = snapshotReviewStatus(generated.reviewSha256);
        if (before.matches) {
          // postPublish() persists the snapshot before publish.js removes its attempt.
          // Recheck that no recorded body appeared across the digest read; such a body
          // must be retried (same publishId) rather than abandoned at done.
          if (fs.existsSync(publishAttemptPath)) continue;
          return checkpointReviewPublished({ publishId: before.publishId });
        }
      }
      let published;
      try {
        published = await executePublish([
          '--from', reviewEnvelopePath,
          ...(retry ? ['--retry'] : []),
        ]);
      } catch (error) {
        // A publisher may win the attempt-file race after the check above. The next loop
        // iteration sees that record and resolves it with --retry before our review body.
        if (error.code === 'ATTEMPT_PENDING') continue;
        let kind = '';
        try {
          const pending = JSON.parse(fs.readFileSync(publishAttemptPath, 'utf8'));
          if (pending?.body && typeof pending.body === 'object' && !Array.isArray(pending.body)) {
            kind = Object.keys(pending.body).filter((key) => key !== 'publishId').join(',');
          }
        } catch { /* malformed leftover attempt must not replace REVIEW_FAILED */ }
        throw haltFinalization(
          'REVIEW_FAILED',
          `종합 리뷰 게시를 완료하지 못했습니다(${error.code ?? 'ERROR'}${kind ? `, attempt=${kind}` : ''}). review_generated에서 재개할 수 있습니다.`,
        );
      }
      if (Number.isInteger(published?.publishId)) writeLoopState({ lastPublishId: published.publishId });
      if (!retry) {
        const afterPublish = snapshotReviewStatus(generated.reviewSha256);
        if (!afterPublish.matches) {
          throw haltFinalization(
            'REVIEW_FAILED',
            '종합 리뷰 non-retry 게시 응답 뒤 ui-snapshot digest가 일치하지 않아 새 publishId 없이 review_generated에서 멈춥니다.',
          );
        }
        return checkpointReviewPublished({ publishId: afterPublish.publishId });
      }
    }

    const after = snapshotReviewStatus(generated.reviewSha256);
    if (!after.matches) {
      throw haltFinalization(
        'REVIEW_FAILED',
        '종합 리뷰 게시 응답 뒤 ui-snapshot digest를 확인하지 못해 review_generated에서 멈춥니다.',
      );
    }
    return checkpointReviewPublished({ publishId: after.publishId });
  };

  const finishDoneLifecycle = async () => {
    const current = readLoopState();
    if (storeDir && !doneResumeNoTrainingWrite) {
      try {
        const store = createProfileStore(storeDir);
        const profile = await store.show();
        writePracticeFocus(storeDir, profile, { events: await store.readEventSnapshot() });
      } catch (error) {
        // #409 boundary (12): an error of the profile store or an fs error; its `code` is read as the other log lines read it.
        log('practice-focus-error', { code: error.code ?? 'ERROR' });
      }
    }
    try {
      fs.unlinkSync(sessionsPath);
    } catch (error) {
      if (stopFailureField(error, 'code') !== 'ENOENT') throw recordedStopFailure(error);
    }
    playerSessions = null;
    restoredPlayerSessions.clear();
    const finalStatePatch = () => ({
      phase: 'done',
      pendingDecision: undefined,
      finishedAt: current?.finishedAt ?? isoNow(now),
      halt: undefined,
    });
    if (typeof opts.beforeDoneRequestStop === 'function') opts.beforeDoneRequestStop();
    await requestStop({ finalStatePatch });
    return readLoopState() ?? current;
  };

  const abortExpiredFinalization = ({ cause = null } = {}) => {
    const current = readLoopState()?.finalization ?? baseFinalizationCheckpoint();
    writeLoopState({
      finalization: {
        ...current,
        cutoff: {
          ...(current.cutoff ?? {}),
          at: isoNow(now),
          terminationConfirmed: false,
          reason: 'deadline_exceeded',
          cause: cause?.code ?? null,
          reviewGate: 'closed',
        },
      },
    });
    return haltFinalization(
      'FINALIZATION_ABORTED',
      'finalization 공통 deadline이 만료돼 리뷰 게이트를 열지 않습니다.',
      { causeCode: cause?.code ?? null },
    );
  };

  const abortResultWaitCutoff = () => {
    const current = readLoopState()?.finalization ?? baseFinalizationCheckpoint();
    writeLoopState({
      finalization: {
        ...current,
        cutoff: {
          ...(current.cutoff ?? {}),
          at: isoNow(now),
          terminationConfirmed: false,
          reason: 'result_wait_cutoff_exceeded',
          reviewGate: 'closed',
        },
      },
    });
    return haltFinalization(
      'FINALIZATION_ABORTED',
      'finalization result-wait cutoff 안에 owner/coach 사전 작업을 완료하지 못해 중단합니다.',
    );
  };

  const abortCompletedHandAuthority = (reason, message, terminationConfirmed) => {
    const current = readLoopState()?.finalization ?? baseFinalizationCheckpoint();
    writeLoopState({
      finalization: {
        ...current,
        cutoff: {
          ...(current.cutoff ?? {}),
          at: isoNow(now),
          terminationConfirmed,
          reason,
          reviewGate: 'closed',
        },
      },
    });
    return haltFinalization('FINALIZATION_ABORTED', message);
  };

  const completedHandFromEngine = (terminationConfirmed) => {
    const engine = readJsonOptional(engineStatePath, 'ENGINE_STATE');
    const completed = engine?.lastHand?.handNo;
    if (!Number.isSafeInteger(completed) || completed < 0) {
      throw abortCompletedHandAuthority(
        'invalid_engine_last_hand',
        '종료 engine lastHand.handNo가 안전한 0 이상 정수가 아니어서 리뷰 게이트를 열지 않습니다.',
        terminationConfirmed,
      );
    }
    return completed;
  };

  const assertStatsCompletedHand = (completed, statsRaw, terminationConfirmed) => {
    let sample;
    try {
      sample = JSON.parse(statsRaw)?.perPlayer?.user?.sample;
    } catch {
      sample = undefined;
    }
    if (!Number.isSafeInteger(sample) || sample < 0) {
      throw abortCompletedHandAuthority(
        'invalid_stats_sample',
        'stats user.sample이 안전한 0 이상 정수가 아니어서 리뷰 게이트를 열지 않습니다.',
        terminationConfirmed,
      );
    }
    // #288: the sample counts only hands the host was dealt. In a multiplayer session
    // the others play on after the host busts, so it is compared with the dealt count —
    // always, since a corrupt sample can equal the completed count by accident.
    const { dealt, unavailableHandNo } = hostDealtTally(completed);
    if (dealt === undefined) {
      throw abortCompletedHandAuthority(
        'host_dealt_unavailable',
        `핸드 ${unavailableHandNo} 기록을 읽지 못해 호스트가 받은 핸드 수를 확인하지 못했으므로 리뷰 게이트를 열지 않습니다.`,
        terminationConfirmed,
      );
    }
    if (sample !== dealt) {
      throw abortCompletedHandAuthority(
        'completed_stats_disagreement',
        `engine lastHand.handNo(${completed}) 중 호스트가 받은 핸드(${dealt})와 stats user.sample(${sample})이 일치하지 않아 리뷰 게이트를 열지 않습니다.`,
        terminationConfirmed,
      );
    }
  };

  const translateFinalizationDeadline = (error) => {
    if (error?.code === 'FINALIZATION_RESULT_WAIT_CUTOFF') return abortResultWaitCutoff();
    if (error?.code !== 'FINALIZATION_DEADLINE_EXCEEDED') return error;
    return abortExpiredFinalization({ cause: error.cause ?? null });
  };

  // #288: the review is waived, its safety is not. Every worker must be confirmed ended,
  // and the coach authority is still sealed (no new play-time publisher, missing hands
  // sealed unavailable) — only without the stats comparison the review gate relies on.
  // What is left to publish is attempted once; a failure there is a notice, not a halt.
  const settleWaivedFinalization = async ({ checkpoint, owner, terminationConfirmed, finalDeadlineNs }) => {
    const closeWaived = (cutoff) => writeLoopState({
      finalization: { ...checkpoint, cutoff: { at: isoNow(now), terminationConfirmed, ...cutoff } },
    });
    if (!terminationConfirmed) {
      closeWaived({ reason: 'termination_unconfirmed', reviewGate: 'closed' });
      throw haltFinalization(
        'FINALIZATION_ABORTED',
        '종료를 확인하지 못한 코치·학습 작업이 있어 리뷰 없이도 결과를 정리하지 않습니다.',
      );
    }
    const completed = completedHandFromEngine(terminationConfirmed);
    let sealed;
    try {
      sealed = await runCoach([
        'finalize-cutoff',
        '--owner', owner,
        '--completed', String(completed),
        '--snapshot-file', coachSnapshotPath,
        '--termination-confirmed', 'true',
      ]);
    } catch (error) {
      if (error.code !== 'FINALIZATION_ABORTED') throw error;
      const reason = error.envelope?.reason ?? 'unknown';
      closeWaived({ reason, reviewGate: 'closed' });
      throw haltFinalization(
        'FINALIZATION_ABORTED',
        `코치 finalization이 ${reason}로 중단돼 리뷰 없이도 결과를 정리하지 않습니다.`,
      );
    }
    closeWaived({ completed, sealed: sealed.sealed ?? [], reason: 'review_waived', reviewGate: 'waived' });
    const failedSteps = [];
    publishDeadlineNs = finalDeadlineNs;
    try {
      for (const [step, settle] of [
        ['training-attempt', retryUnresolvedTrainingAttempt],
        ['game-over-view', ensureGameOverViewPublished],
        ['coach-queue', drainQueuedCoachPublications],
        ...trainingFinalSteps({ flushTrainingPublish, flushAnnotationPublishFinal, consumeTrainingFinal }),
      ]) {
        let outcome = null;
        try {
          outcome = await settle();
        } catch (error) {
          outcome = { error: error.code ?? 'ERROR' };
        }
        if (outcome?.error) {
          // A step an earlier halt stopped is named once, as skipped, not as a new failure.
          failedSteps.push(outcome.skipped ? `${step}:skipped` : `${step}:${outcome.error}`);
          log('review-waived-step-error', { step, code: outcome.error, skipped: outcome.skipped === true });
        }
        if (stopRequested) break;
      }
    } finally {
      publishDeadlineNs = null;
    }
    return recordWaiverOutcome(failedSteps);
  };

  // A step can also leave work behind without failing outright: what is left is counted,
  // for every phase a waiver settles from.
  const recordWaiverOutcome = (failedSteps) => {
    const leftovers = [];
    if (fs.existsSync(publishAttemptPath)) leftovers.push('publish-attempt');
    const queuedCoach = Object.keys(readCoachAuthority()?.publishQueue ?? {}).length;
    if (queuedCoach) leftovers.push(`coach-queue:${queuedCoach}`);
    if (trainingOn) {
      try {
        const training = createTrainingControl({ storeDir }).loadAuthority(root);
        for (const [kind, map] of [
          ['training-queue', training?.publishQueue],
          ['annotation-queue', training?.annotationQueue],
          ['training-pending', training?.pending],
        ]) {
          const count = Object.keys(map ?? {}).length;
          if (count) leftovers.push(`${kind}:${count}`);
        }
      } catch (error) {
        leftovers.push(`training-authority:${error.code ?? 'ERROR'}`);
      }
    }
    if (failedSteps.length || leftovers.length) {
      appendNotice(`리뷰 없는 결과 정리에서 마치지 못한 게시가 있습니다: ${[...failedSteps, ...leftovers].join(', ')}.`);
    }
    const waiver = readLoopState()?.reviewWaiver;
    if (waiver) writeLoopState({ reviewWaiver: { ...waiver, failedSteps, leftovers } });
    return readLoopState();
  };

  // 종료 시퀀스 §5/§9.2. Phase는 이미 finalizing이고, 각 단계가 loop-state 체크포인트다.
  // #288 waiveReview: the cutoff (1)–(3) still runs — it closes explanation admission and
  // ends every worker — but the review stage (4)–(6) is not entered.
  const finalize = async ({ waiveReview = false } = {}) => {
    if (readLoopState()?.phase !== 'finalizing') {
      throw codedError(
        'BAD_LOOP_PHASE',
        'finalize는 finalizing phase에서만 실행할 수 있습니다.',
      );
    }
    // R2: a background probe settles before any finalization budget starts.
    await settleUpperResolution();
    if (stopRequested) return readLoopState();
    // A paused recovery (startPaused) that lands in finalization never parks;
    // release its pause so coach work it deferred can run.
    releasePauseForFinalization();
    relaunchPauseDeferredCoach();
    // finalDeadline/resultWaitCutoff는 owner transfer를 포함한 이 종료 시도에서 한
    // 번만 정한다. finalizing resume은 begin-owner 전에 이미 같은 값을 설치한다.
    const {
      deadlineNs: finalDeadlineNs,
      resultWaitCutoffNs,
    } = ensureFinalizationResultWaitCutoff();
    const checkpoint = baseFinalizationCheckpoint();
    writeLoopState({ finalization: checkpoint });
    log('finalize-start', { budgetMs: finalizeBudgetMs, resultWaitMs: checkpoint.resultWaitMs });
    await reconcileTrainingNow({ finalizing: true });

    const owner = readLoopState()?.ownerSessionId;
    if (typeof owner !== 'string' || owner === '') {
      throw codedError('NO_COACH_OWNER', '코치 ownerSessionId가 없습니다.');
    }

    // (1) heartbeat의 result-ready/timeout-fence와 이미 쓰인 result를 먼저 소비한다.
    try {
      await heartbeatCoach();
    } catch (error) {
      appendNotice(`코치 heartbeat 오류: ${error.code ?? 'ERROR'}`);
      log('coach-heartbeat-error', { phase: 'finalizing', code: error.code ?? 'ERROR' });
    }
    if (stopRequested) return readLoopState();

    // (2) running generation과 training settle은 같은 result-wait cutoff를 공유한다.
    const [settled, trainingSettled] = await Promise.all([
      settleCoachTasks(resultWaitCutoffNs),
      settleTrainingTasks(resultWaitCutoffNs),
    ]);
    log('finalize-coach-settled', { settled, pending: coachTasks.size });
    log('finalize-training-settled', { settled: trainingSettled, pending: trainingTasks.size });
    if (stopRequested) return readLoopState();
    try {
      await flushDeferredCoachNotes({ finalizing: true });
    } catch (error) {
      appendNotice(`코치 deferred flush 오류: ${error.code ?? 'ERROR'}`);
      log('coach-deferred-flush-error', { phase: 'finalizing', code: error.code ?? 'ERROR' });
    }
    if (stopRequested) return readLoopState();

    // (3) cutoff: 새 play-time publisher 금지 + live worker 종료 확인.
    finalizationCutoff = true;
    await sealExploitAtCutoff();
    let trainingTerminationConfirmed = true;
    if (trainingOn) {
      enterExplanationCutoff(root);
      try {
        await createTrainingControl({ storeDir }).writeCutoffMarker(root);
      } catch (error) {
        try {
          trainingTerminationConfirmed = await terminateTrainingChildren(finalDeadlineNs);
        } catch (terminateError) {
          trainingTerminationConfirmed = false;
          log('training-terminate-error', { code: terminateError.code ?? 'ERROR' });
        }
        throw haltFinalization(
          'FINALIZATION_ABORTED',
          'training cutoff marker를 기록하지 못해 종료를 중단합니다.',
          { cause: error.code ?? 'ERROR' },
        );
      }
      log('training-cutoff-marker', { at: isoNow(now) });
      await sealUnfinishedExplanations();
      trainingTerminationConfirmed = await terminateTrainingChildren(finalDeadlineNs);
      // settle이 timeout으로 끝났으면 첫 스캔 이후에도 in-flight evaluate/solve가
      // item을 accept할 수 있다. 자식 종료가 확인된 지금이 생산자 집합이 실제로
      // 닫히는 시점이므로 한 번 더 훑어 늦게 온 item이 exploit 없이 게시되는 것을
      // 막는다. seal은 이미 붙은 annotation을 건너뛰므로 멱등이고, cutoff 마커는
      // explanation 전용이라 이 시점의 exploit ready seal은 정상 경로다.
      await sealExploitAtCutoff();
    }
    const signalAuthority = persistedCoachAttempts();
    if (signalAuthority.authorityError) {
      throw haltForPersistedCoachRecovery({
        owner: signalAuthority.owner,
        unresolved: [{
          handNo: null,
          generation: null,
          cleanupAuthorized: false,
          ...signalAuthority.authorityError,
        }],
      });
    }
    const trackedTerminationConfirmed = await terminateLiveCoachGenerations(owner, finalDeadlineNs);
    const postCutoffPersisted = remainingMsUntil(finalDeadlineNs) > 0
      ? await closePersistedCoachWorkers()
      : { confirmed: false, unresolved: [] };
    const terminationConfirmed = finalizationPriorTerminationConfirmed
      && trackedTerminationConfirmed
      && postCutoffPersisted.confirmed
      && trainingTerminationConfirmed
      && coachAttempts.size === 0
      && coachTasks.size === 0;
    assertFinalizationDeadline();

    if (waiveReview) return settleWaivedFinalization({ checkpoint, owner, terminationConfirmed, finalDeadlineNs });

    // (4) 한 transaction으로 missing 전체를 fence + unavailable Q seal.
    const completed = completedHandFromEngine(terminationConfirmed);
    const stats = await captureCoachStats('final');
    assertStatsCompletedHand(completed, stats.raw, terminationConfirmed);
    let cutoff;
    try {
      cutoff = await runCoach([
        'finalize-cutoff',
        '--owner', owner,
        '--completed', String(completed),
        '--stats-file', stats.path,
        '--snapshot-file', coachSnapshotPath,
        '--termination-confirmed', terminationConfirmed ? 'true' : 'false',
      ]);
    } catch (error) {
      if (error.code !== 'FINALIZATION_ABORTED') throw error;
      const reason = error.envelope?.reason ?? 'unknown';
      writeLoopState({
        finalization: {
          ...checkpoint,
          cutoff: { at: isoNow(now), terminationConfirmed, reason, reviewGate: 'closed' },
        },
      });
      throw haltFinalization(
        'FINALIZATION_ABORTED',
        `코치 finalization이 ${reason}로 중단돼 리뷰 게이트를 열지 않습니다.`,
      );
    }
    const completeness = cutoff.completeness ?? {};
    writeLoopState({
      finalization: {
        ...checkpoint,
        cutoff: {
          at: isoNow(now),
          terminationConfirmed,
          completed,
          sealed: cutoff.sealed ?? [],
          reviewGate: cutoff.reviewGate ?? 'closed',
          pending: completeness.pending ?? [],
          missing: completeness.missing ?? [],
        },
      },
    });
    log('finalize-cutoff', {
      completed,
      sealed: cutoff.sealed ?? [],
      reviewGate: cutoff.reviewGate ?? 'closed',
    });

    // (5) 그 다음에만 남은 예산으로 attempt/Q를 해소한다.
    publishDeadlineNs = finalDeadlineNs;
    try {
      await retryUnresolvedTrainingAttempt();
      await ensureGameOverViewPublished();
      await drainQueuedCoachPublications();
      for (const [, settle] of trainingFinalSteps({ flushTrainingPublish, flushAnnotationPublishFinal, consumeTrainingFinal })) {
        await settle();
      }
    } catch (error) {
      if (error.code === 'COACH_RECONCILE_PENDING') {
        writeLoopState({
          halt: { code: 'COACH_RECONCILE_PENDING', message: error.message },
        });
      }
      throw error;
    } finally {
      publishDeadlineNs = null;
    }
    log('finalize-drained', { remainingMs: remainingMsUntil(finalDeadlineNs) });
    const leftoverPending = trainingOn ? (trainingAggregate(root).pending ?? 0) : 0;
    if (leftoverPending > 0) appendNotice(`학습 평가 미완 ${leftoverPending}건`);

    // (6) missing handNo를 성공처럼 숨기지 않는다.
    if ((cutoff.reviewGate ?? 'closed') !== 'open') {
      const missing = completeness.missing ?? [];
      throw haltFinalization(
        'REVIEW_GATE_CLOSED',
        `코치 봉인이 1..${completed} 핸드를 덮지 못해(누락 ${missing.join(',') || '불명'}) 리뷰를 시작하지 않습니다.`,
      );
    }
    const machineOnly = !upperAdapter || typeof upperAdapter.oneshotStart !== 'function';
    if (!machineOnly) await enterReviewGenerationScope(completed);
    const review = await generateReview({ completed, statsRaw: stats.raw });
    return checkpointGeneratedReview(review);
  };

  const checkArchivePending = async (out) => {
    if (!out?.archivePending) return;
    const handNo = Number(out.handNo);
    if (archiveCheckedHands.has(handNo)) return;
    archiveCheckedHands.add(handNo);
    const checked = await runCli(['resume-check']);
    log('archive-resume-check', { handNo, archiveStatus: checked.archiveStatus });
    if (checked.archiveStatus !== 'repair_failed') return;
    const message = `핸드 ${handNo} 아카이브 복구에 실패해 새 핸드를 시작하지 않습니다.`;
    writeLoopState({
      handNo,
      halt: { code: 'repair_failed', message },
    });
    throw codedError('repair_failed', message);
  };

  const appendMetric = (metric) => {
    const state = readLoopState();
    writeLoopState(appendBoundedMetric(state, metric));
  };

  const waitOnlyForUser = async (out, { drain = false } = {}) => {
    if (!managed) return executePublish(['--from', turnPath, '--wait-only', '--wait-ms', String(waitMs)]);
    const current = out ?? await runCli(['step']);
    if (current.next?.kind !== 'user') return current;
    if (pauseRequested && !drain) return { ...current, controlInterrupted: true };
    const pin=openServerLockPin();
    let lock;
    try {
      lock=assertPinnedServerLock(pin);
      if(!serverIdentity || serverStartTimeOf(lock.serverPid)!==serverIdentity.startTime)throw serverIdentityUnavailable('wait-relay-identity','relay identity changed',lock.serverPid);
      await assertServerBinding(lock);
      lock=assertPinnedServerLock(pin);
    } catch(error){if(drain)throw error;return {...current,waitError:error.code??'WAIT_FAILED'};} finally {closeServerLockPin(pin);}
    if (!lock || lock.sessionToken !== readLoopState()?.sessionToken || lock.serverPid !== serverPid) throw serverIdentityUnavailable('wait-relay-lock', 'relay identity unavailable');
    // #392: a pause or a stop that came while the relay was checked (no controller to abort yet) ends the wait here,
    // before its long poll, as one during the long poll does (its controller's abort). A drain is not interrupted.
    if((pauseRequested||stopRequested)&&!drain)return {...current,controlInterrupted:true};
    const controller = new AbortController();
    if (!drain) waitController = controller;
    const timeoutMs = Number(opts.actionTimeoutMs) || 0;
    let waitFor = drain ? 0 : waitMs;
    if (!drain && timeoutMs > 0 && current.next?.kind === 'user') {
      const humanTurn = humanDeadline(current.next);
      waitFor = Math.max(0, Math.min(waitMs, humanTurn.deadlineAt - Date.now()));
    }
    const query = new URLSearchParams({token:lock.sessionToken, expectDecisionId:current.next.decisionId, timeoutMs:String(waitFor)});
    const call = boundedRelayCall(waitFor + 10000, { reason: relayCallTimedOut, cancel: controller.signal });
    try {
      const response = await call.settle(fetch(`http://127.0.0.1:${lock.port}/api/wait-action?${query}`, {signal:call.signal}));
      if (!response.ok) throw codedError('WAIT_FAILED', 'relay wait failed');
      return { ...current, userAction: await call.settle(response.json()), controlInterrupted: undefined, waitError: undefined };
    } catch (error) {
      if (controller.signal.aborted && (pauseRequested || stopRequested)) return { ...current, controlInterrupted: true };
      if(drain)throw error;
      return {...current,waitError:error.code??'WAIT_FAILED'};
    } finally { call.release(); if (waitController === controller) waitController = null; }
  };

  const pause = () => {
    if (!managed || readLoopState()?.phase !== 'playing' || terminalOperation || stopRequested) throw codedError('INVALID_TRANSITION', '현재 상태에서는 일시정지할 수 없습니다.');
    if (pauseCompletion) return pauseCompletion;
    if (gameOverPending) return Promise.resolve({ state: 'finalizing' });
    if(control.read().playState==='paused')return Promise.resolve({state:'paused'});
    pauseCompletion = (async()=>{
      // R1 (a): the gate closes before the durable pausing write, so training
      // work that lands while that write is in flight is already held back.
      closeTrainingAdmission();
      await retryControlWrite(()=>control.set('pausing',{pauseIntent:true}));
      if(stopRequested)return {state:'stopped'};
      if(readLoopState()?.phase!=='playing'){reopenUnlessFinalizing();return {state:'finalizing'};}
      pauseRequested=true;
      if (resultHoldState) resultHoldState.skipped = true;
      resultHoldController?.abort();
      policyPaceController?.abort();
      const ack=new Promise(resolve=>{resolvePause=resolve;});
      waitController?.abort();
      return ack;
    })().catch(error=>{pauseCompletion=null;reopenUnlessFinalizing();throw error;});
    return pauseCompletion;
  };
  const resumePlay = async () => {
    if (!managed || control?.read().playState !== 'paused' || terminalOperation) throw codedError('INVALID_TRANSITION','일시정지 상태가 아닙니다.');
    if (readLoopState()?.pendingDecision && readLoopState().pendingDecision.status !== 'retry_authorized') {
      throw codedError('PLAYER_RECOVERY_REQUIRED', 'LLM 결정을 재시도하거나 게임을 종료하세요.');
    }
    const current = await runCli(['step']);
    await retryControlWrite(()=>control.set('playing', {pauseIntent:false, closedDecisionId:null}));
    const deadline = humanDeadline(current.next, {renew:true});
    const deadlineFlags = deadline
      ? ['--turn-deadline', `${deadline.decisionId}:${new Date(deadline.deadlineAt).toISOString()}`]
      : [];
    await publishEnvelope(current, ['--view-only', ...deadlineFlags]);
    assertNotStopping();
    pauseRequested = false;
    pauseCompletion = null;
    reopenTrainingAdmission();
    // R1 (c): a coach note accepted while pausing stayed in Q (publication is
    // deferred during a pause). Publish it once now, before the next hand,
    // rather than at game end. Every coach task settled before paused.
    if (Object.keys(readCoachAuthority()?.publishQueue ?? {}).length) {
      try { await drainQueuedCoachPublications(); }
      catch (error) { log('coach-resume-drain-error', { code: error.code ?? 'ERROR' }); }
    }
    parkWake?.();
    relaunchPauseDeferredCoach();
  };
  const retryDecision = async (decisionId, { freshAuthorization = null } = {}) => {
    if (stopRequested || terminalOperation || (managed && control?.read().playState !== 'paused')) {
      throw codedError('INVALID_TRANSITION', '복구 대기 상태에서만 재시도할 수 있습니다.');
    }
    let pending = readLoopState()?.pendingDecision;
    if (!pending || ![1, 2, 3].includes(pending.schemaVersion) || (pending.schemaVersion === 3 && (!validJevPending(pending) || !pending.retryable || pending.proposedAction)) || pending.status !== 'recovery_required'
      || pending.closeConfirmed !== true || pending.decisionId !== decisionId) {
      throw codedError('PLAYER_RECOVERY_REQUIRED', '종료 확인된 미해결 결정이 필요합니다.');
    }
    if (pending.schemaVersion === 3 && freshAuthorization !== null) throw codedError('BAD_FRESH_AUTHORIZATION', 'JEV에는 LLM 세션이 없습니다.');
    if (freshAuthorization !== null && (
      typeof freshAuthorization !== 'object'
      || Array.isArray(freshAuthorization)
      || !['app', 'legacy', 'api'].includes(freshAuthorization.source)
      || !(typeof freshAuthorization.requestId === 'string' || freshAuthorization.requestId === null)
    )) throw codedError('BAD_FRESH_AUTHORIZATION', '새 세션 재시도 권한이 올바르지 않습니다.');
    const check = pending.schemaVersion === 3 ? {ok:true} : validateDiagnostics(pending.diagnostics, pending);
    if (!check.ok) pending = quarantineDiagnostics(pending, check.reason);
    const current = await runCli(['step']);
    if (current.next?.decisionId !== pending.decisionId || current.next?.toAct !== pending.playerId
      || current.stateVersion !== pending.stateVersion || readLoopState().gameEpoch !== pending.gameEpoch) {
      throw codedError('STALE_PLAYER_DECISION', '엔진 결정이 변경되어 재시도하지 않았습니다.');
    }
    if (stopRequested || terminalOperation || (managed && control?.read().playState !== 'paused')) {
      throw codedError('INVALID_TRANSITION', '정지 또는 상태 전환 뒤에는 재시도를 인가하지 않습니다.');
    }
    const latest = readLoopState()?.pendingDecision;
    const samePendingIdentity = (candidate) => candidate &&
      ['schemaVersion', 'gameEpoch', 'decisionId', 'playerId', 'stateVersion', 'generation']
        .every(key => candidate[key] === pending[key]);
    if (!samePendingIdentity(latest) || latest.status !== 'recovery_required') {
      throw codedError('INVALID_TRANSITION', '이미 재시도 중입니다.');
    }
    if (latest.closeConfirmed !== true) {
      throw codedError('PLAYER_RECOVERY_REQUIRED', '종료 확인된 미해결 결정이 필요합니다.');
    }
    const {freshAuthorization: _staleAuthorization, ...base} = pending;
    const authorized = {
      ...base,
      status: 'retry_authorized',
      ...(freshAuthorization === null ? {} : {freshAuthorization: {
        source: freshAuthorization.source,
        requestId: freshAuthorization.requestId,
      }}),
    };
    writeLoopState({ pendingDecision: authorized,
      playerBudget: playerBudget({ ...(readLoopState().playerBudget ?? pending.budget), ...(opts.retryBudget ?? {}) }) });
    if (managed) {
      try { await resumePlay(); }
      catch (error) {
        const authorizedRecord = readLoopState()?.pendingDecision;
        if (authorizedRecord?.status === 'retry_authorized' && samePendingIdentity(authorizedRecord)) {
          writeLoopState({ pendingDecision: { ...base, softWait: false } });
        }
        throw error;
      }
    }
  };
  const endGame = async (operationId) => {
    const pending = readLoopState()?.pendingDecision;
    if (pending?.schemaVersion === 3 && pending.status === 'unsafe' && pending.code !== 'JEV_ENGINE_APPLY_UNCONFIRMED') throw jevError(pending.code);
    if (!managed || control?.read().playState !== 'paused') throw codedError('INVALID_TRANSITION','종료 전에 일시정지가 필요합니다.');
    await retryControlWrite(()=>control.set('stopping', {terminalIntent:{operationId,kind:'end'}}));
    assertNotStopping();
    terminalOperation = operationId;
    parkWake?.();
  };
  const pauseBarrier = async (out) => {
    if (!managed || !pauseRequested || stopRequested) return out;
    const pending = readLoopState()?.pendingDecision;
    // An accepted retry is one decision unit, even across the restored run-entry
    // publishes. Park after consuming that grant, never between grant and warmup.
    if (pending?.status === 'retry_authorized' && pending.closeConfirmed === true
      && out?.next?.kind === 'ai' && pending.decisionId === out.next.decisionId
      && pending.playerId === out.next.toAct && pending.stateVersion === out.stateVersion
      && pending.gameEpoch === readLoopState()?.gameEpoch) return out;
    // Gate is durable before draining a receipt. Delivered replies may be read again.
    if (out?.next?.kind === 'user') {
      let drained;
      try {drained=await waitOnlyForUser(out,{drain:true});}
      catch {
        await recoverServerForPublish();assertNotStopping();
        const current=await runCli(['step']);
        await publishEnvelope(current,['--view-only']);
        drained=await waitOnlyForUser(current,{drain:true});
      }
      if (drained.userAction && !drained.userAction.timeout) out = await handleUserTurn(drained);
    }
    await settleUntilIdle(
      () => [...coachTasks, ...trainingTasks, ...auxiliaryTasks, ...(resolverPromise ? [resolverPromise] : [])],
      () => stopRequested,
    );
    if (stopRequested) return out;
    if (out?.gameOver || readJsonOptional(engineStatePath,'ENGINE_STATE')?.gameOver) {
      pauseRequested = false;
      // The game-over branch registers held-back hands after the last hand.
      openTrainingAdmission();
      resolvePause?.({state:'finalizing'}); resolvePause = null;
      return out;
    }
    closePlayClock();
    await retryControlWrite(()=>control.set('paused'));
    if(stopRequested)return out;
    const parked = new Promise(resolve => {parkWake = resolve;});
    resolvePause?.({state:'paused'}); resolvePause = null;
    await parked;
    parkWake = null;
    if (terminalOperation && !stopRequested) {
      await runCli(['end','--result','abort','--operation-id',terminalOperation]);
      writeLoopState({phase:'aborted',result:'abort',pendingDecision:undefined,endedAt:isoNow(now)});
      await retryControlWrite(()=>control.set('aborted'));
      await publishAbortEndView();
      await requestStop();
      return null;
    }
    openPlayClock();
    return out ? await publishEnvelope(await runCli(['step']), ['--view-only']) : out;
  };

  const userActionAck = (submitted, phase, reason) => {
    const { gameEpoch, decisionId, requestId, digest } = submitted;
    try {
      return validateActionAck({ gameEpoch, decisionId, requestId, digest, phase, reason }, {
        gameEpoch: readLoopState()?.gameEpoch,
        view: { legal: { decisionId: phase === 'rejected' ? decisionId : null } },
      });
    } catch {
      throw codedError('BAD_ACTION_RECEIPT', '접수 identity가 없는 사용자 액션은 적용하지 않습니다.');
    }
  };

  const republishAfterRejectedUserAction = async (code, submitted) => {
    const synchronized = await runCli(['step']);
    const phase = synchronized.next?.decisionId === submitted.decisionId ? 'rejected' : 'consumed';
    const actionAck = userActionAck(submitted, phase, code);
    log('user-action-rejected', { code, decisionId: synchronized.next?.decisionId ?? null });
    const narrationCode = code === 'VERSION_MISMATCH' ? 'RESYNC' : 'ILLEGAL_RETRY';
    return publishEnvelope({ ...synchronized, actionAck }, ['--narration-code', narrationCode, ...waitFlags()]);
  };

  const handleUserTurn = async (out) => {
    const next = out.next;
    if (out.waitError) {
      log('user-wait-error', { decisionId: next.decisionId, message: out.waitError });
      if (stopRequested) return null;
      // health만 맞는 foreign listener에 view-only state를 게시하지 않는다. D9와 같은
      // pid↔port↔token↔startTime↔pinned-lock 전체 증명을 통과한 server만 재사용한다.
      await recoverServerForPublish();
      assertNotStopping();
      const synchronized = await runCli(['step']);
      assertNotStopping();
      await publishEnvelope(synchronized, ['--view-only']);
      assertNotStopping();
      log('user-view-republished', { decisionId: synchronized.next?.decisionId ?? null });
      return waitOnlyForUser(out);
    }

    const submitted = out.userAction;
    if (out.controlInterrupted) return out;
    if (!submitted || submitted.timeout) {
      const timeoutMs = Number(opts.actionTimeoutMs) || 0;
      const humanTurn = readLoopState()?.humanTurn;
      const remaining = timeoutMs > 0 && humanTurn?.decisionId === next.decisionId
        ? humanTurn.deadlineAt - Date.now()
        : timeoutMs > 0 ? timeoutMs : Infinity;
      if (remaining > 0) {
        log('user-wait-timeout', { decisionId: next.decisionId });
        return waitOnlyForUser(out);
      }
      if (managed && control) {
        const closed = control.closeDecision(next.decisionId);
        if (!closed.closed) return out;
        const drained = await waitOnlyForUser(out, { drain: true });
        if (drained.userAction && !drained.userAction.timeout) return handleUserTurn(drained);
        const legal = await runCli(['legal']);
        const narrationCode = legal.canCheck ? 'TIMEOUT_CHECK' : 'TIMEOUT_FOLD';
        return runAtomicStepPublish(
          ['step', next.toAct ?? HOST_ID, '--force-default', '--expect-version', String(out.stateVersion)],
          ['--narration-code', narrationCode, '--narration-params', JSON.stringify({ playerId: next.toAct ?? HOST_ID }), ...waitFlags()],
        );
      }
      log('user-wait-timeout', { decisionId: next.decisionId });
      return waitOnlyForUser(out);
    }
    if (submitted.decisionId !== next.decisionId) {
      log('user-stale-decision', {
        expectedDecisionId: next.decisionId,
        receivedDecisionId: submitted.decisionId ?? null,
      });
      return republishAfterRejectedUserAction('STALE_DECISION', submitted);
    }

    // Relay payload는 외부 입력이다. action/amount를 semantic argv로 검증한 뒤에만
    // engine 인자를 만든다. 특히 `--force-default`가 user 경로에서 flag가 될 수 없다.
    const action = validatedUserAction(submitted);
    if (!action) {
      if (stopRequested) return null;
      return republishAfterRejectedUserAction('ILLEGAL_ACTION', submitted);
    }
    if (submitted.note !== undefined && typeof submitted.note !== 'string') {
      log('user-note-ignored', { type: typeof submitted.note });
    }

    const actor = next.toAct ?? HOST_ID;
    const stepArgs = ['step', actor, action.action];
    if (action.amount !== undefined) stepArgs.push(String(action.amount));
    stepArgs.push('--expect-version', String(out.stateVersion));
    if (action.note && actor === HOST_ID) {
      const metaPath = path.join(root, '.decision-meta.json');
      writeJsonAtomic(metaPath, { decisionId: next.decisionId, note: action.note });
      stepArgs.push('--meta-file', metaPath);
    } else if (action.note && actor !== HOST_ID) {
      log('user-note-ignored', { playerId: actor });
    }
    const actionAck = userActionAck(submitted, 'consumed', 'ACTION_APPLIED');
    try {
      return await runAtomicStepPublish(stepArgs, waitFlags(), actionAck);
    } catch (error) {
      if (error.code !== 'ILLEGAL_ACTION' && error.code !== 'VERSION_MISMATCH') throw error;
      if (stopRequested) return null;
      return republishAfterRejectedUserAction(error.code, submitted);
    }
  };

  const waitForChildExit = async (child, timeoutMs) => {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    let exited = false;
    const exit = new Promise((resolve) => child.once('exit', () => {
      exited = true;
      resolve();
    }));
    await exitWithin(exit, timeoutMs);
    return exited || child.exitCode !== null || child.signalCode !== null;
  };

  const terminateActiveChildren = async () => {
    const children = [...activeChildren];
    await Promise.all(children.map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      if (await waitForChildExit(child, 500)) return;
      child.kill('SIGKILL');
      if (!await waitForChildExit(child, 500)) {
        throw codedError('CHILD_STOP_UNCONFIRMED', `자식 pid ${child.pid} 종료를 확인하지 못했습니다.`);
      }
    }));
  };

  // #192 oK2: `verifyOwnedLock` rethrows non-ENOENT errors (EACCES, EMFILE, win32 EPERM).
  // Every caller needs a yes/no answer and must keep cleaning up, so an unverifiable lock
  // counts as not owned: nothing is written on its behalf and nothing is released by scan.
  const ownedLockStillVerified = () => {
    if (!lockHandle) return false;
    try {
      return verifyOwnedLock(lockHandle);
    } catch (error) {
      // #409 boundary (12): an fs error of the lock check.
      log('loop-lock-verify-failed', { code: error?.code ?? null });
      return false;
    }
  };

  // #192 L2 (design memo §11, appendix v3.3): best-effort `loop-lock-lost-on-stop` log,
  // mirroring persistCleanupFailure's own openLog/log/closeSync handling below — the normal
  // log descriptor may already be closed by the time either caller reaches this point.
  const logLoopLockLostOnStop = () => {
    try {
      openLog();
      log('loop-lock-lost-on-stop', {});
      fs.closeSync(logFd);
      logFd = null;
    } catch { /* best-effort, mirrors persistCleanupFailure's log handling */ }
  };

  const loopLockLostError = () => codedError(
    'LOOP_LOCK_LOST',
    'loop 락을 잃어 stop 결과를 기록하지 않았습니다.',
  );

  // #273: bounded record of the failure that ended bootstrap/resume/run (closed code and, for
  // a relay refusal, status + allowlisted code — never a message), so a cleanup failure that
  // follows is persisted next to it instead of replacing it.
  let lastRunFailure = null;
  const noteRunFailure = (error) => {
    if (!error || error.code === 'STOPPING') return;
    // Closed vocabulary (tools/diagnostic-codes.js): a code a child or adapter printed is
    // untrusted text even when it is shaped like an identifier.
    const code = projectDiagnosticCode(error.code ?? 'ERROR');
    // The first relay refusal of the sequence that ended the run and, when a recheck answered
    // differently, that later tuple — both closed status/code pairs, never text.
    lastRunFailure = { code, ...rejectionFieldsOf(error) };
  };

  // #395: one read of a field of a failure a stop collected — an adapter's or the JEV runtime's error, which need not
  // be an Error at all. A read that throws is a field that is absent.
  const stopFailureField = (error, name) => {
    try { return error?.[name]; } catch { return undefined; }
  };
  // The readings below take a field the way the code that later reads it takes it, each value read once, so the error a
  // stop throws answers every later read with the same plain value.
  // #409 boundary (limits of these readings, none has a producer in the repository — the stop failures come from `codedError`
  // and its kin, Node fs errors, plain `PENDING_ANNOTATION_BLOCKED` details and plain adapters): a getter that answers
  // differently on each read or has side effects between fields (7: the details tuple when `toJSON` gives the object itself,
  // `envelope` against `rejection`, `errorDetail.recheckRejection` against `run`) reads here as the reading's own order says,
  // not as each original reader would have read it; a JEV re-wrap's details are JSON values (`spreadDetails`; 10).
  const isObjectValue = (value) => value !== null && typeof value === 'object';
  const definedEntries = (entries) => Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));
  // The JSON value of `value` written under `key` — its `toJSON` gets that key, as when the object holding it is
  // written — or undefined when nothing is written there. Throws when it cannot be written.
  // #409: the holder answers `undefined` to the first read of an entry named `toJSON`, so that entry is not taken for the
  // holder's own hook; JSON then reads it as the entry it is (a function is left out).
  const jsonEntry = (key, value) => {
    let hookRead = key !== 'toJSON';
    const holder = Object.defineProperty({}, key, {
      enumerable: true,
      get() {
        if (hookRead) return value;
        hookRead = true;
        return undefined;
      },
    });
    const written = JSON.parse(JSON.stringify(holder));
    return Object.hasOwn(written, key) ? written[key] : undefined;
  };
  // `source`'s own enumerable entries, each read once (an entry in `known` was read already) and kept as its JSON
  // value; an entry that cannot be read or written is left out. As an array (`array`), an entry JSON writes as null
  // is kept as null and the length is kept. Throws only when the entries cannot be listed.
  const jsonEntries = (source, { known = {}, array = false } = {}) => {
    const keys = Object.keys(source);
    const out = array ? [] : {};
    for (const key of keys) {
      let value;
      try { value = jsonEntry(key, Object.hasOwn(known, key) ? known[key] : source[key]); } catch { continue; }
      if (value === undefined && !array) continue;
      // Defined, not assigned: an own `__proto__` entry stays an entry.
      Object.defineProperty(out, key, { value: value === undefined ? null : value, enumerable: true, writable: true, configurable: true });
    }
    // #409 boundary (14): an array's non-enumerable indices are not listed (`Object.keys`); JSON writes their values, this reading
    // writes `null` for them; reading every index up to `length` would let a sparse array with a huge `length` hold the stop.
    if (array) {
      try {
        const { length } = source;
        if (Number.isSafeInteger(length) && length > out.length) out.length = length;
      } catch { /* the entries that were read */ }
    }
    return out;
  };
  // A failure's `details`: what loop-state records of them (`recorded`: their JSON value, through their own `toJSON`,
  // read entry by entry so that an entry that cannot be read or written is the only thing left out; details that
  // cannot be read are none) and, `withTuple`, the refusal tuple the rejection readers take from them by name
  // (`tuple`). Each property is read once: a tuple entry that is also an entry is recorded as it was read. Their own
  // `toJSON` runs before the tuple is read, as loop-state wrote them before a run's failure record read them.
  const detailsReadingOf = (value, withTuple) => {
    let tuple = null;
    const readTuple = () => {
      tuple ??= { httpStatus: stopFailureField(value, 'httpStatus'), serverCode: stopFailureField(value, 'serverCode') };
      return tuple;
    };
    let recorded;
    try {
      if (!isObjectValue(value) || utilTypes.isNumberObject(value) || utilTypes.isStringObject(value) || utilTypes.isBooleanObject(value)) {
        // #409: a boxed primitive is written as the value it holds.
        // #409 boundary (14): a boxed primitive with a `toJSON` of its own that gives partly unreadable details loses the readable entries.
        recorded = jsonEntry('details', value);
      } else {
        const toJSON = value.toJSON;
        if (typeof toJSON === 'function') {
          const own = toJSON.call(value, 'details');
          recorded = isObjectValue(own) ? jsonEntries(own, { array: Array.isArray(own) }) : jsonEntry('details', own);
        } else {
          recorded = jsonEntries(value, { known: withTuple ? readTuple() : {}, array: Array.isArray(value) });
        }
      }
    } catch { recorded = undefined; }
    return { recorded, tuple: withTuple ? readTuple() : null };
  };
  // A failure's `details` as a JEV loop spreads them into its own: each own enumerable entry, read once, kept as its
  // JSON value. Details that cannot be listed spread nothing.
  const spreadDetails = (value) => {
    if (value === null || value === undefined) return {};
    try { return jsonEntries(value); } catch { return {}; }
  };
  // A refusal tuple as the rejection readers take it (`publish-contract.js`, the session manager's `closedTuple`): an
  // object's `httpStatus` and `serverCode`; any other value is no tuple.
  const tupleReading = (value) => (isObjectValue(value)
    ? definedEntries({ httpStatus: stopFailureField(value, 'httpStatus'), serverCode: stopFailureField(value, 'serverCode') })
    : undefined);
  // A failure's `errorDetail` as the session manager takes it (`publicDetail`): an object's `run`, `cleanup` and two
  // refusal tuples. A value it takes as no detail (an array, or a value that is not an object) is kept as `false`,
  // which it also takes as no detail; a missing or unreadable one is none, so the manager falls back as it does.
  const errorDetailReading = (value) => {
    if (value === null || value === undefined) return undefined;
    try {
      if (!isObjectValue(value) || Array.isArray(value)) return false;
      return definedEntries({
        run: stopFailureField(value, 'run'),
        cleanup: stopFailureField(value, 'cleanup'),
        rejection: tupleReading(stopFailureField(value, 'rejection')),
        recheckRejection: tupleReading(stopFailureField(value, 'recheckRejection')),
      });
    } catch { return undefined; }
  };
  // A field the session manager or a halt takes only the `code` of (`cleanupFailure`, a deadline's `cause`): present,
  // with its `code`.
  const codeReading = (value) => (value === null || value === undefined
    ? undefined
    : definedEntries({ code: stopFailureField(value, 'code') }));
  // The refusal fields `rejectionFieldsOf` takes when a stop's failure becomes a run's failure (a stop inside `run`):
  // the two attached tuples; the publisher's `envelope` — an object, or any value whose properties it reads (a
  // function), kept as such since only an object envelope stands for the failure's own tuple — with its attached
  // tuples and, for the codes whose own tuple is read, its status and code; and for those codes the failure's own
  // status and code.
  const OWN_TUPLE_CODES = new Set(['PUBLISH_REJECTED', 'REJECTION_AUDIT_FAILED']);
  const refusalReading = (error, code) => {
    const ownTuple = OWN_TUPLE_CODES.has(code);
    const envelope = stopFailureField(error, 'envelope');
    const envelopeFields = () => definedEntries({
      rejection: tupleReading(stopFailureField(envelope, 'rejection')),
      recheckRejection: tupleReading(stopFailureField(envelope, 'recheckRejection')),
      ...(ownTuple ? { httpStatus: stopFailureField(envelope, 'httpStatus'), serverCode: stopFailureField(envelope, 'serverCode') } : {}),
    });
    return definedEntries({
      rejection: tupleReading(stopFailureField(error, 'rejection')),
      recheckRejection: tupleReading(stopFailureField(error, 'recheckRejection')),
      envelope: isObjectValue(envelope) ? envelopeFields()
        : typeof envelope === 'function' ? Object.assign(function envelopeReading() {}, envelopeFields()) : undefined,
      ...(ownTuple ? { httpStatus: stopFailureField(error, 'httpStatus'), serverCode: stopFailureField(error, 'serverCode') } : {}),
    });
  };
  // #395: the one reading of a failure that a stop throws as its own (any failure but a JEV loop's disposals, which
  // its re-wrap reads): every field the repository reads from a stop's failure, each read once and the way its reader
  // reads it. `record` is what loop-state records (`persistCleanupFailure`): the code, the message or else the failure
  // as text, the details' JSON value when the failure has details, and the diagnostic — read, as before, before the
  // details' own `toJSON` runs. `error` is what the stop throws: a failure that is not an object (and not null or
  // undefined) as it is, since it has no field to read twice; otherwise an Error with the failure's own code and
  // message (each absent when the failure has none, as before) and the fields its later readers take — the details
  // (for `PENDING_ANNOTATION_BLOCKED`, the tuple the rejection readers take from them, in a value of their shape),
  // `errorDetail`, `cleanupFailure`, an existing `runError`, a deadline's `cause`, and for an object failure the
  // refusal fields (`rejectionFieldsOf` takes none from any other value) — so every reader answers as it did on the
  // failure itself.
  // #409 boundary (13), intended differences from before #395, each pinned by a test or listed in PR 400: a sealed failure
  // reaches the bootstrap as its reading (which it can mark, so the cleanup code surfaces), and a JEV failure whose message is a
  // Symbol is recorded with its code (a CLI exit 3 instead of 5).
  const stopFailureReadingOf = (failure) => {
    const code = stopFailureField(failure, 'code');
    const message = stopFailureField(failure, 'message');
    let recordMessage;
    // #409: the message as loop-state writes it (a message JSON cannot write would lose the whole record).
    try { const written = jsonEntry('message', message ?? String(failure)); recordMessage = written === undefined ? String(failure) : written; } catch { recordMessage = 'Cleanup failed'; }
    const rawDetails = stopFailureField(failure, 'details');
    const diagnostic = failureDiagnostic(failure, code ?? 'ERROR') ?? {};
    // #409 boundary (8): a function failure with this code and tuple details throws an Error that reports the tuple, which the
    // original readers (`rejectionOf`, object failures only) would not take from a function.
    const tupleInDetails = code === 'PENDING_ANNOTATION_BLOCKED'
      && (isObjectValue(rawDetails) || typeof rawDetails === 'function');
    const { recorded, tuple } = detailsReadingOf(rawDetails, tupleInDetails);
    const recordsDetails = Boolean(rawDetails) && recorded !== undefined;
    const record = { code, message: recordMessage, ...(recordsDetails ? { details: recorded } : {}), diagnostic };
    if (thrownAsItIs(failure)) return { record, error: failure };
    let details;
    if (tupleInDetails) {
      // #409: defined, not assigned — a function's own `name` and `length` take no assignment (an arrow function has no `prototype`).
      details = typeof rawDetails === 'function' ? () => {} : {};
      for (const [name, entry] of Object.entries({ ...(isObjectValue(recorded) ? recorded : {}), httpStatus: tuple.httpStatus, serverCode: tuple.serverCode })) {
        Object.defineProperty(details, name, { value: entry, enumerable: true, writable: true, configurable: true });
      }
    } else if (recordsDetails) {
      details = recorded;
    }
    const fields = {
      ...(code !== undefined ? { code } : {}),
      ...diagnostic,
      ...definedEntries({
        details,
        errorDetail: errorDetailReading(stopFailureField(failure, 'errorDetail')),
        cleanupFailure: codeReading(stopFailureField(failure, 'cleanupFailure')),
        runError: stopFailureField(failure, 'runError'),
        cause: code === 'FINALIZATION_DEADLINE_EXCEEDED' ? codeReading(stopFailureField(failure, 'cause')) : undefined,
      }),
      ...(isObjectValue(failure) ? refusalReading(failure, code) : {}),
    };
    const error = Object.defineProperty(Object.assign(new Error(), fields), 'message', { value: message, writable: true, configurable: true });
    return { record, error };
  };
  // A failure a stop throws as it always did: one that is not an object (and not null or undefined) has no field to
  // read twice.
  const thrownAsItIs = (failure) => failure !== null && failure !== undefined && typeof failure !== 'object' && typeof failure !== 'function';
  // Its message as a string: its own, else `fallback`, else the failure itself as text (what loop-state recorded for
  // a failure without a message).
  const stopFailureMessage = (error, fallback) => {
    const message = stopFailureField(error, 'message');
    try {
      if (message !== undefined && message !== null) return String(message);
      return fallback ?? String(error);
    } catch { return fallback ?? 'Cleanup failed'; }
  };

  // `record` is a failure's reading (`stopFailureReadingOf`, or the JEV re-wrap's): its code, message, recorded details
  // and diagnostic.
  const persistCleanupFailure = (record) => {
    if (!lifecycleStarted) return null;
    // #192 L2: re-validate lock ownership before writing a cleanupError, exactly like the
    // success path does before its own final writeLoopState (design memo §11) — a stale
    // `lockHandle` must not let this instance overwrite another owner's loop-state. The
    // sticky `lockLostPermanently` flag keeps a retried `requestStop()` (its `lockHandle`
    // already nulled by the first attempt's own `releaseLock()`) on this same path.
    // #197: losing the lock suppresses the *write*, never the error. The cleanup failure
    // that actually happened is still logged and still returned to the caller (`null` here
    // means "no replacement error"), so a recovery exit keeps reporting its own cause. Only
    // the success path, which has no other error to report, fails with LOOP_LOCK_LOST.
    const lockLost = Boolean(lockLostPermanently || (lockHandle && !ownedLockStillVerified()));
    if (lockLost) {
      lockLostPermanently = true;
      logLoopLockLostOnStop();
    }
    const cleanupError = {
      code: record.code ?? 'ERROR',
      message: record.message,
      ...(Object.hasOwn(record, 'details') ? { details: record.details } : {}),
      // #319 F5: the closed site of a SERVER_IDENTITY_UNAVAILABLE (#395: and of a SERVER_IDENTITY_CHANGED).
      ...record.diagnostic,
      // #273: the failure that ended the run, beside the cleanup failure that followed it.
      ...(lastRunFailure ? { runError: lastRunFailure } : {}),
    };
    try {
      // requestStop may already have closed the normal log descriptor.
      openLog();
      log('cleanup-failed', cleanupError);
      fs.closeSync(logFd);
      logFd = null;
    } catch { /* Persist state even when the log is unavailable. */ }
    if (lockLost) return null;
    try {
      if (preserveLoopState || !fs.existsSync(loopStatePath)) return null;
      writeLoopState({
        stopping: true,
        stoppedAt: undefined,
        cleanupFailedAt: isoNow(now),
        cleanupError,
      });
    } catch { /* 원래 cleanup failure와 lock ownership을 보존한다 */ }
    return null;
  };
  // #395: records a failure of the stop (or of the cleanup that ends a game) and returns what to throw for it: the one
  // reading that was recorded.
  const recordedStopFailure = (failure) => {
    const { record, error } = stopFailureReadingOf(failure);
    persistCleanupFailure(record);
    return error;
  };

  const requestStop = ({ finalStatePatch = null } = {}) => {
    if (finalStatePatch !== null) pendingFinalStatePatch = finalStatePatch;
    if (stopPromise) return stopPromise;
    stopRequested = true;
    closePlayClock({ persist: false });
    if (activeDecision?.identity.runtime === 'jev') activeDecision.controller.abort();
    resultHoldController?.abort();
    policyPaceController?.abort();
    waitController?.abort();
    parkWake?.();
    resolvePause?.({state:"stopped"});
    const stopAttempt = ++stopAttemptSequence;
    const attempt = (async () => {
      const stopErrors = [];
      // #192 L2: even the "stopping" marker is a write into loop-state. An instance whose
      // loop lock was removed or replaced must not stamp it onto the state of whichever
      // instance owns the game now. Remember the loss so the final block below refuses too.
      if (lockLostPermanently || (lockHandle && !ownedLockStillVerified())) {
        lockLostPermanently = true;
      } else {
        try {
          if (lifecycleStarted && !preserveLoopState && fs.existsSync(loopStatePath)) {
            writeLoopState({ stopping: true, stoppedAt: undefined, stopRequestedAt: isoNow(now), ...deferredRecordAtStop(),
              ...(playClock.restored && timedLevelsOf() ? { playClockMs: playNow() } : {}) });
          }
        } catch (error) {
          stopErrors.push(error);
        }
      }
      if (jevRuntime) {
        try { await jevRuntime.dispose(); } catch (error) { stopErrors.push(error); }
      }
      if (activeDecision?.identity.runtime === 'jev') await activeDecision.settled;
      const inFlight = atomicTransition;
      if (inFlight) {
        // The mutation and its matching publish are one recoverable unit. Its own
        // error is observed by run(); shutdown still proceeds after it settles.
        await inFlight.promise;
      }
      const resolving = resolverPromise;
      // 먼저 현재까지 생성된 adapter를 닫아 in-flight probe를 취소한다. resolver가
      // fallback adapter를 더 만들면 registerAdapter가 즉시 그 adapter도 닫는다.
      for (const adapter of adapters) startAdapterDisposal(adapter);
      if (resolving) {
        try { await resolving; } catch { /* bootstrap/resume 호출자가 원래 오류를 관찰한다 */ }
      }
      if (studyPromise) {
        // Study has an independent lifetime, but parent attachment must settle
        // before this process releases the store-loop ownership it attests.
        try { await studyPromise; } catch { /* caller observes the startup error */ }
      }
      // resolver settlement 뒤에는 더 이상 새 adapter가 생기지 않는다. 전부 settle한
      // 뒤에만 loop lock을 풀어 probe child가 ownership 밖으로 탈출하지 못하게 한다.
      for (const adapter of adapters) startAdapterDisposal(adapter);
      // #192 I1/sJ4: `startAdapterDisposal` treats an adapter with no `dispose` at all the
      // same as one that disposed successfully — but a coach-capable adapter (`oneshotStart`)
      // with no `dispose` never actually confirms its spawned children are closed. `dispose`
      // merely *existing* is not enough either (sJ4): a `dispose()` that resolves without ever
      // actually confirming its registry's children closed would let this receipt overclaim
      // just as badly, so a coach-capable adapter is only trusted when it explicitly declares
      // `disposeConfirmsChildren === true`. Snapshot both checks now, before `adapters.clear()`
      // below empties the set, so a coach-runtime-closure receipt is only ever written when
      // every such adapter's disposal was truly confirmed.
      const closures = [...adapters].filter(Boolean).map(adapterClosureOf);
      const hasCoachAdapterWithoutDispose = closures.includes('no-dispose');
      const hasCoachAdapterWithUndeclaredConfirmation = closures.includes('undeclared');
      const undisposableCoachAdapter = hasCoachAdapterWithoutDispose || hasCoachAdapterWithUndeclaredConfirmation;
      const disposalResults = await Promise.allSettled([...adapterDisposals.values()]);
      const disposalFailure = disposalResults.find((result) => result.status === 'rejected');
      for (const result of disposalResults) if (result.status === 'rejected') stopErrors.push(result.reason);
      // Coach work is nonblocking only with respect to the next hand. Shutdown still owns
      // every task until the upper adapter has cancelled it and its authority/file work settles.
      for (const handle of trainingAttempts.values()) {
        try { handle.terminate(); } catch { /* best-effort */ }
      }
      await Promise.allSettled([...coachTasks]);
      await Promise.allSettled([...trainingTasks, ...auxiliaryTasks]);
      try {
        await terminateActiveChildren();
      } catch (error) {
        stopErrors.push(error);
      }
      try {
        await stopServer();
      } catch (error) {
        stopErrors.push(error);
      }
      if (!disposalFailure) adapters.clear();
      for (const canary of [...canaries]) {
        // #409 boundary (12): an fs error; its `code` is read as the other catches of this loop read it (the sessions-file
        // removal, which records its failure, reads it guarded).
        try { fs.unlinkSync(canary); } catch (error) {
          if (error.code !== 'ENOENT') {
            stopErrors.push(error);
            continue;
          }
        }
        canaries.delete(canary);
      }

      if (logFd !== null) {
        try {
          fs.closeSync(logFd);
          logFd = null;
        } catch (error) {
          stopErrors.push(error);
        }
      }
      if (stopErrors.length) {
        // #395: the stop's failures are read here, once (a read that throws is a field that is absent), and what
        // loop-state records and what this throws are that one reading, so a boundary after this one (the launcher,
        // the session manager's headline, its cleanup detail and journal, a run's failure record) reads plain values
        // that agree with the record. Any failure but a JEV loop's: `recordedStopFailure`. A JEV loop re-wraps its first
        // failure as it always did, adding the attempt and the code of every failure to the details: its code is read
        // once, then its message and diagnostic, then its details are spread.
        const [first] = stopErrors;
        if (!jevRuntime) throw recordedStopFailure(first);
        const code = stopFailureField(first, 'code');
        const stopCode = code ?? 'ERROR';
        const message = stopFailureMessage(first, 'Cleanup failed');
        // #319 F5: the closed site of a SERVER_IDENTITY_UNAVAILABLE survives this re-wrap.
        const diagnostic = failureDiagnostic(first, stopCode) ?? {};
        const details = { ...spreadDetails(stopFailureField(first, 'details')), stopAttempt,
          jevClosureOnly: stopErrors.length === 1 && stopCode === 'JEV_REQUEST_CLOSE_UNCONFIRMED',
          stopFailures: stopErrors.map((error, index) => ({ code: index === 0 ? stopCode : stopFailureField(error, 'code') ?? 'ERROR' })) };
        persistCleanupFailure({ code: stopCode, message, details, diagnostic });
        // A failure that is null or undefined, first or not, made this re-wrap fail before #395 with a TypeError that
        // had no code (and recorded nothing). It is recorded now, and the stop still throws an error without a code, so
        // a caller falls back as it did.
        const codeless = stopErrors.some((error) => error === null || error === undefined);
        throw Object.assign(new Error(message), { ...(codeless ? {} : { code: stopCode, ...diagnostic }), details });
      }

      // #192 L2: read again after the try/catch settles, to decide whether this attempt must
      // still reject even though nothing threw.
      let lockLostOnStop = false;
      try {
        // #192 I5: `lockHandle` being non-null only proves this instance acquired the loop
        // lock at SOME point in the past — not that it still owns it now. Re-validate the
        // exact identity `releaseOwnedLock` itself checks (same inode, pid file pid and
        // startTime) right before trusting it for anything as consequential as a
        // coach-runtime-closure receipt or the stop's own success write (#192 L2).
        // #192 L2: `lockLostPermanently` keeps a retried `requestStop()` (its `lockHandle`
        // already nulled by the first attempt's own `releaseLock()`) failing closed instead
        // of looking like an instance that never held the lock at all.
        // #192 K2: decided before and independently of whether loop-state exists. A missing
        // file only means there is nothing to write; it must never turn a lock-lost stop
        // into a success.
        const lockStillOwned = ownedLockStillVerified();
        lockLostOnStop = lockLostPermanently || (Boolean(lockHandle) && !lockStillOwned);
        if (lockLostOnStop) {
          lockLostPermanently = true;
          log('coach-runtime-closure-lock-lost', {});
        } else if (lifecycleStarted && !preserveLoopState && fs.existsSync(loopStatePath)) {
          const resolvedFinalStatePatch = typeof pendingFinalStatePatch === 'function'
            ? pendingFinalStatePatch()
            : (pendingFinalStatePatch ?? {});
          // #192 S4 E1: reaching this line already proves every disposal, coach/training
          // task settle, terminateActiveChildren, and stopServer step above succeeded (the
          // `stopError` branch a few lines up throws before this point otherwise). The only
          // remaining gate is this instance's own in-memory lock ownership — `lockHandle` is
          // still set here, one line before `releaseLock()` nulls it — and whether this
          // instance ever actually issued an owner at all. A lock-failed instance, or a
          // resume that failed before owner issuance, has an empty `issuedOwners` and writes
          // nothing. Existing entries (from earlier instances, preserved by `writeLoopState`'s
          // merge) are kept verbatim and never duplicated for an owner already listed.
          const existingClosures = Array.isArray(readLoopState()?.coachRuntimeClosures)
            ? readLoopState().coachRuntimeClosures
            : [];
          const alreadyClosed = new Set(existingClosures.map((entry) => entry?.ownerSessionId));
          // #192 I1/sJ4: an unconfirmed coach adapter disposal means this instance cannot
          // attest that every coach child it may have spawned is actually gone — skip the
          // receipt entirely rather than write one that overclaims. Stop itself still
          // succeeds.
          if (undisposableCoachAdapter) {
            log('coach-runtime-closure-skipped', {
              reason: hasCoachAdapterWithoutDispose ? 'ADAPTER_DISPOSE_UNCONFIRMED' : 'DISPOSE_CONFIRMATION_UNDECLARED',
            });
          }
          const newClosures = !undisposableCoachAdapter
            ? [...issuedOwners]
              .filter((ownerSessionId) => !alreadyClosed.has(ownerSessionId))
              .map((ownerSessionId) => ({ ownerSessionId, confirmedAt: isoNow(now) }))
            : [];
          const currentPending = readLoopState()?.pendingDecision;
          let pendingPatch = {};
          if (currentPending) {
            const {freshAuthorization: _freshAuthorization, ...pending} = currentPending;
            const interrupted = ownedPlayerAttempt
              && ['gameEpoch','decisionId','generation'].every(key => pending[key] === ownedPlayerAttempt[key])
              && pending.status === 'running';
            pendingPatch = {pendingDecision: interrupted
              ? {...pending, status: 'recovery_required', code: 'INTERRUPTED', closeConfirmed: true, softWait: false, ...(pending.schemaVersion === 3 ? {retryable:true} : {})}
              : pending};
          }
          writeLoopState({
            stopping: true,
            stoppedAt: isoNow(now),
            cleanupFailedAt: undefined,
            cleanupError: undefined,
            ...pendingPatch,
            ...(newClosures.length > 0
              ? { coachRuntimeClosures: [...existingClosures, ...newClosures] }
              : {}),
            ...resolvedFinalStatePatch,
          });
        }
        // #192 L2: kept unconditional exactly as before — releaseOwnedLock() already no-ops
        // silently when the on-disk identity no longer matches this handle, so calling it
        // here even when `lockLostOnStop` is true is harmless.
        releaseLock();
        // #273: the failure that ended the run is history only once this stop actually
        // succeeded. A stop refused as LOOP_LOCK_LOST keeps the loop retained (session or
        // starting loop), and every later resume must still report that first cause.
        if (!lockLostOnStop) lastRunFailure = null;
      } catch (error) {
        // #395: as for the failures above — the stop throws the one reading of this failure that it recorded.
        throw recordedStopFailure(error);
      }
      if (lockLostOnStop) {
        // #192 L2: thrown *outside* the try/catch above so this never routes back through
        // persistCleanupFailure — that would try to write a cleanupError, which is exactly
        // what "do not write loop-state when the lock is lost" forbids.
        logLoopLockLostOnStop();
        throw loopLockLostError();
      }
    })();
    stopPromise = attempt;
    attempt.catch(() => {
      // A failed attempt keeps ownership/resources but may be retried after the external
      // condition changes (child exits, signal works, filesystem recovers). Concurrent
      // callers during this attempt still shared the exact same Promise above.
      if (stopPromise === attempt) stopPromise = null;
      for (const adapter of failedAdapterDisposals) adapterDisposals.delete(adapter);
      failedAdapterDisposals.clear();
    });
    return attempt;
  };

  const bootstrap = async ({
    ai,
    stack,
    levelEvery,
    levelMinutes,
    blinds,
    mode,
    stackBb,
    hands,
    force = false,
    practiceFocusFile,
    preinitialized,
    skipLock = false,
    opponentRuntime,
    showdownPolicy,
    replayReveal,
    hints,
    dealBias,
    ante,
    anteBbPercent,
    payouts,
  } = {}) => {
    // Issue 406: the payout list init receives is the one checked here - a copy taken by
    // index before the first await, so a caller that keeps the array cannot change it.
    payouts = copyPayoutList(payouts);
    showdownPolicy = initText(showdownPolicy);
    replayReveal = initText(replayReveal);
    hints = initText(hints);
    dealBias = initText(dealBias);
    // Issue 428: every setting init will read is checked here, before the lock and before the
    // running relay is stopped. The runtime init is told is the explicit one or else the one
    // the loop state names (read here, so a state that names none init takes is refused too).
    if (!preinitialized) assertNewGameRules({ mode, ai, stack, stackBb, blinds, hands, levelEvery, levelMinutes, ante, anteBbPercent, payouts,
      opponentRuntime: opponentRuntime ?? opponentRuntimeOf(), showdownPolicy, replayReveal, hints, dealBias });
    if (opponentRuntime !== undefined) {
      validateOpponentRuntime(opponentRuntime);
      if (opts.opponentRuntime !== undefined && opponentRuntime !== opts.opponentRuntime) throw jevError('OPPONENT_RUNTIME_MISMATCH');
      requestedOpponentRuntime = opponentRuntime;
    }
    if (skipLock) {
      if (!lockHandle) throw codedError('LOCKED', 'launcher loop lock handle이 없습니다.');
    } else {
      await acquireLoopLock({ mode: 'bootstrap', force });
    }
    try {
      if (force) {
        // force는 loop 유무와 무관하게 sidecar의 pid+startTime+listener+token
        // 사다리를 수행한다. 이 후 lock 부재가 증명된 상태에서만 init한다.
        await stopRereadServerForForce();
      }
      // engine init의 legacy readLock은 malformed/falsy 값을 부재로 접는다. 파괴적
      // archive/init 경계에 들어가기 전에 sidecar의 strict schema로 먼저 차단한다.
      readServerLock();
      markBootStage('sweep');
      let sweepNotices = [];
      let sweepFailed = 0;
      let sweepDetails = [];
      if (storeDir) {
        try {
          const swept = await sweepStore(storeDir, {
            evaluate: (sessionDir, handNo) => evaluateForPipeline(sessionDir, handNo),
            solve: typeof trainingHooks.solve === 'function' ? trainingHooks.solve : undefined,
          });
          sweepNotices = swept.notices ?? [];
          sweepFailed = swept.failed ?? 0;
          sweepDetails = [...(swept.skipped ?? []).map((row) => ({ event: 'profile-sweep-skipped', ...row })),
            ...(swept.errors ?? []).map((row) => ({ event: 'profile-sweep-error', ...row }))];
          if (sweepFailed > 0) {
            sweepNotices.push(`profile sweep consumer 실패: ${sweepFailed}건`);
          }
        } catch (error) {
          sweepNotices = [`profile sweep 실패: ${error.code ?? 'ERROR'}`];
          log('profile-sweep-error', { code: error.code ?? 'ERROR' });
        }
      }
      if (!preinitialized && (opponentRuntime ?? opponentRuntimeOf()) === 'jev' && ai !== 0) await (opts.jevPreflight ?? preflightJev)();
      const initArgs = ['init', '--ai', initArgText(ai), ...engineInitFlags({
        stack, levelEvery, levelMinutes, blinds, mode, stackBb, hands,
        opponentRuntime: opponentRuntime ?? opponentRuntimeOf(),
        showdownPolicy,
        replayReveal,
        hints,
        dealBias,
        ante,
        anteBbPercent,
        payouts,
      })];
      // Engine의 legacy --force는 PID-only server 정지를 포함한다. sidecar가
      // 안전하게 server lock을 없앤 후이므로 init에 force를 위임하지 않는다.
      const initialized = preinitialized ?? await runCli(initArgs);
      if (storeDir) resolveSessionReference(root, { createNew: true });
      openLog();
      for (const { event, ...detail } of sweepDetails) log(event, detail);
      lifecycleStarted = true;
      const startedAt = isoNow(now);
      const bootstrapOwnerSessionId = randomUUID();
      writeLoopState({
        phase: 'bootstrap',
        handNo: 0,
        port: null,
        sessionToken: initialized.sessionToken,
        gameEpoch: gameEpochOf(initialized.sessionToken),
        opponentRuntime: opponentRuntimeOf(),
        ownerSessionId: bootstrapOwnerSessionId,
        lastPublishId: null,
        playerRuntime: null,
        upperRuntime: null,
        startedAt,
        ...(initialized.archivedTo ? { archivedTo: initialized.archivedTo } : {}),
        notices: [],
        metrics: [],
        metricsDropped: 0,
        playerBudget: undefined,
        ...(opponentRuntimeOf() === 'jev' ? {jev: validateJevConfig(readJsonOptional(engineStatePath, 'ENGINE_STATE').config.jev), jevDiagnostics:{schemaVersion:1,entries:[],dropped:0}} : {}),
      });
      // #192 S4 E1: only an owner this instance itself just durably wrote counts —
      // writeLoopState throwing above (e.g. a write failure) leaves this line unreached.
      issuedOwners.add(bootstrapOwnerSessionId);
      if(opponentRuntimeOf() !== 'policy') writeLoopState({playerBudget:currentWatchdog()});
      log('bootstrap-initialized', { sessionToken: initialized.sessionToken });
      if (sweepFailed > 0) log('profile-sweep-consume-failed', { failed: sweepFailed });

      const policyMode = opponentRuntimeOf() === 'policy';
      const requestedSelf = selfOpponentRequest?.requested;
      let assignedSelf = null;
      if (requestedSelf?.mirror || requestedSelf?.exploiter) {
        const sourceHands = selfOpponentRequest.tendency?.hands ?? 0;
        const sourceSessions = Array.isArray(selfOpponentRequest.sources)
          ? selfOpponentRequest.sources.length
          : 0;
        writeLoopState({
          selfOpponents: {
            requested: { mirror: !!requestedSelf.mirror, exploiter: !!requestedSelf.exploiter },
            sourceHands,
            sourceSessions,
          },
        });
        assignedSelf = assignSelfOpponents({
          root,
          players: readJsonOptional(playersPath, 'PLAYERS') ?? [],
          tendency: selfOpponentRequest.tendency,
          sources: selfOpponentRequest.sources ?? [],
          requested: requestedSelf,
          chooseSeat: selfOpponentRequest.chooseSeat,
        });
      }
      if (policyMode) stampPlayerPolicies(root, { onNotice: appendNotice });
      if (assignedSelf) {
        const sourceHands = selfOpponentRequest.tendency?.hands ?? 0;
        const sourceSessions = Array.isArray(selfOpponentRequest.sources)
          ? selfOpponentRequest.sources.length
          : 0;
        writeLoopState({
          selfOpponents: {
            requested: { mirror: !!requestedSelf.mirror, exploiter: !!requestedSelf.exploiter },
            assigned: {
              mirror: !!assignedSelf.assigned.mirror,
              exploiter: !!assignedSelf.assigned.exploiter,
            },
            sourceHands,
            sourceSessions,
          },
        });
        for (const notice of selfOpponentNotices({
          assigned: assignedSelf.assigned,
          sources: selfOpponentRequest.sources ?? [],
          targets: assignedSelf.targets ?? [],
        })) {
          appendNotice(notice);
        }
      }
      const backgroundUpper = opponentRuntimeOf() !== 'llm';
      let resolved = null;
      if (!backgroundUpper) {
        markBootStage('runtime-probe');
        resolved = await createCanaryAndResolve('player+upper');
      }
      const gtoNotice = gtoEvalNotice(readJsonOptional(engineStatePath, 'ENGINE_STATE')?.config);
      const existingNotices = Array.isArray(readLoopState()?.notices) ? readLoopState().notices : [];
      const notices = [
        ...existingNotices,
        ...(Array.isArray(resolved?.notices) ? resolved.notices : []),
        ...sweepNotices,
        ...(gtoNotice ? [gtoNotice] : []),
        // 레거시 --game-dir는 training이 꺼진 채로 도는데, 지금까지는 아무 말도
        // 하지 않아 평가가 왜 비어 있는지 알 길이 없었다.
        ...(trainingOn ? [] : ['이 세션은 레거시 --game-dir라 training이 꺼져 있습니다. 학습 평가를 남기려면 --store-dir로 시작하세요.']),
      ];
      if (resolved) selectAdapters(resolved);
      writeLoopState({
        notices,
        playerRuntime: playerAdapter?.kind ?? null,
        upperRuntime: upperAdapter?.kind ?? null,
        opponentRuntime: opponentRuntimeOf(),
      });
      if (opponentRuntimeOf() === 'llm' && !playerAdapter) await haltNoPlayer(notices);
      if (backgroundUpper) startUpperResolveInBackground();

      markBootStage('relay');
      const port = await ensureServer(initialized.sessionToken);
      writeLoopState({ port });
      installPracticeFocus({
        destRoot: root,
        storeDir,
        practiceFocusFile,
        onNotice: appendNotice,
      });
      preparePlayFocus();
      if (opponentRuntimeOf() === 'llm') {
        markBootStage('player-warmup');
        await warmPlayers();
      }
      const state = writeLoopState({ phase: 'playing' });
      markBootStage('ready');
      log('bootstrap-playing', { port });
      return state;
    } catch (error) {
      noteRunFailure(error);
      try {
        await requestStop();
      } catch (stopError) {
        // #192 L2: same rule as resume — a lost loop lock must not hide why bootstrap
        // failed; other cleanup failures keep surfacing as before.
        if (stopError?.code !== 'LOOP_LOCK_LOST') {
          if (lastRunFailure && stopError.runError === undefined) stopError.runError = lastRunFailure;
          throw stopError;
        }
        log('bootstrap-cleanup-lock-lost', {});
        // #273: the headline stays the failure that ended bootstrap; the cleanup that was
        // refused is kept beside it, as a closed code only, so the retained launch reports
        // run:<that failure> and cleanup:LOOP_LOCK_LOST — never the run failure twice.
        if (error && typeof error === 'object' && error.cleanupFailure === undefined) {
          error.cleanupFailure = { code: 'LOOP_LOCK_LOST' };
        }
      }
      throw error;
    }
  };

  const adoptAbortedRelay = async (engineState) => {
    const pin = openServerLockPin();
    try {
      if (pin && recordedRelayAlive(pin.lock)) {
        const lock = assertPinnedServerLock(pin);
        if (lock.sessionToken !== engineState.sessionToken) throw codedError('SERVER_LOCK_MISMATCH', '종료 게임 relay identity 불일치');
        const startTime = serverStartTimeOf(lock.serverPid);
        if (!startTime) throw serverIdentityUnavailable('aborted-relay-start-time', '종료 게임 relay identity 미확인', lock.serverPid);
        await assertServerBinding(lock);
        assertPinnedServerLock(pin);
        if (serverStartTimeOf(lock.serverPid) !== startTime) throw codedError('SERVER_IDENTITY_MISMATCH', '종료 게임 relay identity 변경');
        serverPid = lock.serverPid; serverIdentity = {pid:serverPid,startTime};serverBindingVerified = {pid:serverPid,startTime,port:lock.port,sessionToken:lock.sessionToken};serverAdopted = true;
      }
    } finally {closeServerLockPin(pin);}
  };
  const logAbandonedRecovery = audit => log('player-recovery-abandoned', {
    operationId:audit.operationId,mode:audit.mode,sidecar:audit.sidecar,sha256:audit.sha256,
    reason:audit.reason,unverifiedSnapshot:audit.unverifiedSnapshot,abandonedAt:audit.abandonedAt,
  });
  const finishAbortedLifecycle = async (engineState, state = readLoopState()) => {
    let checkpoint = null;
    if (state?.aborting) {
      checkpoint = validateAbortingCheckpoint(root, engineState, state);
      if (!checkpoint) throw codedError('BAD_ABORT_CHECKPOINT','복구 종료 체크포인트를 검증할 수 없습니다.');
    }
    lifecycleStarted = true;
    assertNotStopping();
    const unit=beginAtomicTransition();
    try {
      if (checkpoint) {
        openLog();
        logAbandonedRecovery(state.abandonedPendingDecision);
      }
      await adoptAbortedRelay(engineState);
      writeLoopState({phase:'aborted',result:'abort',pendingDecision:undefined,aborting:undefined,endedAt:readLoopState()?.endedAt ?? isoNow(now)});
    } finally {unit.finish();}
    await publishAbortEndView();
    await requestStop();
    return {ok:true,code:'GAME_ENDED',resumed:false,phase:'aborted'};
  };

  const abandonUnverifiedRecovery = async (engineState, state) => {
    let checkpoint;
    // Rejected checkpoint bytes are evidence too; cleanup must not rewrite them.
    preserveLoopState=true;
    if (state?.aborting) {
      checkpoint=validateAbortingCheckpoint(root,engineState,state);
      if (!checkpoint) throw codedError('BAD_ABORT_CHECKPOINT','복구 종료 체크포인트를 검증할 수 없습니다.');
      preserveLoopState=false;
      logAbandonedRecovery(state.abandonedPendingDecision);
    } else {
      // Until the raw evidence is durably published, cleanup must not serialize it.
      preserveLoopState=true;
      const operationId=opts.abortUnrecoverable?.operationId;
      const mode=abortModeFor(engineState,state);
      if (!validRecoveryOperation(operationId)) throw codedError('BAD_OPERATION_ID','복구 종료 operationId가 올바르지 않습니다.');
      if (!mode) throw codedError('BAD_LOOP_PHASE','복구 종료 대상 상태가 아닙니다.');
      const reason=ABANDON_REASONS.includes(opts.abortUnrecoverable?.reason)
        ? opts.abortUnrecoverable.reason : 'BAD_PLAYER_RECOVERY';
      // The app judged NEVER_DEALT before this launch; a game played since then is not one.
      if (reason==='NEVER_DEALT' && !neverDealt(engineState,state)) throw codedError('BAD_LOOP_PHASE','무핸드 종료 대상이 아닙니다.');
      // #288: likewise a waiver needs a final result still halted in the review stage.
      if (reason==='REVIEW_WAIVED' && !reviewWaivable(engineState,state)) throw codedError('BAD_LOOP_PHASE','리뷰 없이 결과를 정리할 대상이 아닙니다.');
      const snapshotPath=path.join(root,'loop-state.unverified.json');
      const unverifiedSnapshot=fs.existsSync(snapshotPath);
      const bytes=unverifiedSnapshot ? openContained(root,['loop-state.unverified.json'],{maxBytes:Number.MAX_SAFE_INTEGER}) : fs.readFileSync(loopStatePath);
      const sha256=createHash('sha256').update(bytes).digest('hex');
      const sidecar=`loop-state.abandoned.${operationId}.json`;
      try {writeContained(root,[sidecar],bytes,{mode:'create'});}
      catch(error) {
        if (error.code!=='EXISTS') throw error;
        let matches=false;
        try {matches=createHash('sha256').update(openContained(root,[sidecar],{maxBytes:Number.MAX_SAFE_INTEGER})).digest('hex')===sha256;}catch{}
        if (!matches) throw codedError('ABANDON_SIDECAR_CONFLICT','기존 감사 파일이 달라 덮어쓰지 않습니다.');
      }
      checkpoint={operationId,mode};
      const audit={...checkpoint,sidecar,sha256,unverifiedSnapshot,abandonedAt:isoNow(now),reason};
      state=writeLoopState({pendingDecision:undefined,aborting:checkpoint,abandonedPendingDecision:audit});
      preserveLoopState=false;
      logAbandonedRecovery(audit);
    }
    assertNotStopping();
    const unit=beginAtomicTransition();
    try {
      if (checkpoint.mode==='abort') {
        await runCli(['end','--result','abort','--operation-id',checkpoint.operationId]);
        await adoptAbortedRelay(engineState);
        writeLoopState({phase:'aborted',result:'abort',endedAt:isoNow(now),aborting:undefined});
      } else {
        // #288: the waiver rides the same write that clears the checkpoint, so a crash
        // leaves either the checkpoint (finished by the next resume) or the waiver.
        const audit=readLoopState()?.abandonedPendingDecision;
        const waived=audit?.reason==='REVIEW_WAIVED' && audit.operationId===checkpoint.operationId;
        writeLoopState({aborting:undefined,
          ...(waived ? {reviewWaiver:{operationId:checkpoint.operationId,haltCode:state?.halt?.code ?? null,at:isoNow(now)}} : {})});
      }
    } finally {unit.finish();}
    if (checkpoint.mode==='abort') {
      await publishAbortEndView();
      await requestStop();
      return {ok:true,code:'GAME_ENDED',resumed:false,phase:'aborted'};
    }
    return null;
  };

  const resolveForPhase = async (phase, engineState, existingState, {
    beforePlayingResume = null,
  } = {}) => {
    if (phase === 'aborted' || engineState?.result === 'abort') return finishAbortedLifecycle(engineState, existingState);
    if (FINAL_PHASES.has(phase)) {
      if (!engineState) throw codedError('NO_GAME', 'engine state가 없습니다.');
      const policyMode = opponentRuntimeOf() === 'policy'
        || existingState.opponentRuntime === 'policy';
      markBootStage('runtime-probe');
      // #288: a waiver run starts no model work — no probe, no coach or explanation child —
      // so a crash during it leaves nothing a later run could not prove ended.
      const resolved = existingState.reviewWaiver
        ? { player: null, upper: null, notices: [] }
        : await createCanaryAndResolve('upper-only');
      selectAdapters(resolved ?? {});
      const notices = [
        ...(Array.isArray(existingState.notices) ? existingState.notices : []),
        ...(Array.isArray(resolved?.notices) ? resolved.notices : []),
      ];
      writeLoopState({
        notices,
        upperRuntime: upperAdapter?.kind ?? null,
        ...(RESUMABLE_FINAL_HALTS.has(existingState.halt?.code) ? { halt: undefined } : {}),
      });
      // 종료 시퀀스도 잔여 Q·리뷰를 게시해야 한다. 플레이어 워밍업은 여전히 생략하지만
      // 서버는 이 지점부터 살아 있어야 한다.
      const desiredPort = Number.isSafeInteger(existingState.port) && existingState.port > 0
        ? existingState.port
        : requestedPort;
      if (policyMode) {
        const players = readJsonOptional(playersPath, 'PLAYERS') ?? [];
        assertSelfOpponentsConsistent({ root, players });
        stampPlayerPolicies(root, { onNotice: appendNotice });
      }
      markBootStage('relay');
      const port = await ensureServer(engineState.sessionToken, { port: desiredPort });
      const written = writeLoopState({ port });
      markBootStage('ready');
      return written;
    }
    if (phase === 'done') {
      await ensureStudyForOwner();
      const liveLock = readServerLock();
      if (liveLock && recordedRelayAlive(liveLock)) {
        const port = await ensureServer(engineState.sessionToken, { port: liveLock.port });
        return writeLoopState({ port });
      }
      return existingState;
    }
    if (phase !== 'bootstrap' && phase !== 'playing') {
      throw codedError('BAD_LOOP_PHASE', `알 수 없는 loop phase: ${phase}`);
    }
    if (!engineState) throw codedError('NO_GAME', 'engine state가 없습니다.');

    const policyMode = opponentRuntimeOf() === 'policy' || existingState.opponentRuntime === 'policy';
    markBootStage('runtime-probe');
    const resolved = await createCanaryAndResolve(opponentRuntimeOf() === 'llm' ? 'player+upper' : 'upper-only');
    selectAdapters(resolved ?? {});
    const notices = [
      ...(Array.isArray(existingState.notices) ? existingState.notices : []),
      ...(Array.isArray(resolved?.notices) ? resolved.notices : []),
    ];
    writeLoopState({
      notices,
      playerRuntime: playerAdapter?.kind ?? null,
      upperRuntime: upperAdapter?.kind ?? null,
      opponentRuntime: opponentRuntimeOf(),
      ...(existingState.halt?.code === 'NO_PLAYER_RUNTIME' && playerAdapter ? { halt: undefined } : {}),
    });
    if (opponentRuntimeOf() === 'llm' && !playerAdapter) await haltNoPlayer(notices);
    const desiredPort = Number.isSafeInteger(existingState.port) && existingState.port > 0
      ? existingState.port
      : requestedPort;
    markBootStage('relay');
    const port = await ensureServer(engineState.sessionToken, { port: desiredPort });
    writeLoopState({ port });
    // #192 D6 (FO-3): persisted-coach reclaim is a playing-resume step, not a player-restore
    // step — it must run once here for policy and llm resumes alike, after the server is up
    // and before either policy stamping or player restore, and always before `resume()`'s
    // later `beginCoachOwner` call. Skipping it for policy games (the old bug) let a policy
    // resume start a replacement coach owner while an old game's coach child was still alive.
    if (phase === 'playing' && typeof beforePlayingResume === 'function') await beforePlayingResume();
    if (policyMode) {
      const players = readJsonOptional(playersPath, 'PLAYERS') ?? [];
      assertSelfOpponentsConsistent({ root, players });
      stampPlayerPolicies(root, { onNotice: appendNotice });
    } else if (opponentRuntimeOf() === 'llm') {
      markBootStage('player-warmup');
      await restorePlayers();
    }
    const playing = writeLoopState({ phase: 'playing' });
    markBootStage('ready');
    return playing;
  };

  const resume = async ({ skipLock = false } = {}) => {
    recoveringControl = true;
    if (skipLock) {
      if (!lockHandle) throw codedError('LOCKED', 'launcher loop lock handle이 없습니다.');
    } else {
      await acquireLoopLock({ mode: 'resume' });
    }
    let trainingMigrationNotices = [];
    let trainingMigrationError = null;
    try {
      const engineState = readJsonOptional(engineStatePath, 'ENGINE_STATE');
      let state = readLoopState();
      if (!engineState) throw codedError('NO_GAME', 'resume할 engine 상태가 없습니다.');
      if (typeof engineState.sessionToken !== 'string' || engineState.sessionToken === '') {
        throw codedError('BAD_ENGINE_IDENTITY', 'resume할 engine sessionToken이 없습니다.');
      }
      const canonicalEpoch = gameEpochOf(engineState.sessionToken);
      if (state && (
        state.sessionToken !== engineState.sessionToken
        || state.gameEpoch !== canonicalEpoch
      )) {
        throw codedError(
          'LOOP_STATE_IDENTITY_MISMATCH',
          'loop-state sessionToken/gameEpoch가 engine identity와 일치하지 않습니다.',
        );
      }
      if (state?.phase === 'aborted' && engineState.result !== 'abort') throw codedError('LOOP_STATE_IDENTITY_MISMATCH','종료 상태가 엔진과 일치하지 않습니다.');
      if (engineState.result === 'abort') return finishAbortedLifecycle(engineState, state);
      openLog();
      lifecycleStarted = true;
      // #288: a waiver once recorded is the abandonment. An app that crashed after it runs
      // the command again, and a later command may have taken over an earlier one's
      // checkpoint: either way the recorded waiver continues and is not taken twice.
      const replayedWaiver = opts.abortUnrecoverable?.reason === 'REVIEW_WAIVED' && !state?.aborting
        && validRecoveryOperation(state?.reviewWaiver?.operationId);
      if (replayedWaiver) {
        log('review-waiver-continued', {
          operationId: opts.abortUnrecoverable.operationId, waiverOperationId: state.reviewWaiver.operationId,
        });
      }
      else if (opts.abortUnrecoverable || state?.aborting) {
        const ended=await abandonUnverifiedRecovery(engineState,state);
        if (ended) return ended;
        state=readLoopState();
      }
      // Preserve an invalid pending record before configuration checks or the
      // first hint capability await can enter shutdown and serialize its bytes.
      if (state?.phase !== 'done' && state?.pendingDecision) {
        const p = state.pendingDecision;
        if (![1, 2, 3].includes(p.schemaVersion) || (p.schemaVersion === 3 && !validJevPending(p)) || p.gameEpoch !== canonicalEpoch || !Number.isSafeInteger(p.generation) || p.generation < 1
          || !['running', 'recovery_required', 'retry_authorized', 'unsafe'].includes(p.status)) {
          try {
            writeContained(root,['loop-state.unverified.json'],fs.readFileSync(loopStatePath),{mode:'create'});
          } catch(error) {
            if (error.code==='EXISTS') {
              try {openContained(root,['loop-state.unverified.json'],{maxBytes:Number.MAX_SAFE_INTEGER});}
              catch {preserveLoopState=true;}
            } else preserveLoopState=true;
          }
          throw codedError('BAD_PLAYER_RECOVERY', '미해결 결정 기록을 검증할 수 없습니다.');
        }
      }
      const resolvedOpponentRuntime = resolveOpponentRuntime(engineState, { loop: state, setup: readJsonOptional(path.join(root, '.app-setup.json'), 'APP_SETUP'), explicit: opts.opponentRuntime });
      // The loop copy decides: once it holds the current descriptor, nothing is recorded again.
      const jevRoll = resolvedOpponentRuntime === 'jev' ? jevRollForwardOf(engineState, state) : null;
      if ((engineState.config?.humanCount ?? 1) > 1 && !managed) {
        throw codedError('MULTIPLAYER_REQUIRES_APP', '멀티플레이어 세션은 앱으로만 재개합니다.');
      }
      opts.hints=checkHintResume(engineState.config, opts.hints);
      opts.dealBias=checkDealBiasResume(engineState.config,opts.dealBias);
      if (engineState.config?.hintContractVersion === 1) await assertHintEngine();
      openLog();
      lifecycleStarted = true;
      if (state?.phase === 'done' && state.pendingDecision) state = writeLoopState({ pendingDecision: undefined });
      if (state?.pendingDecision) {
        let p = state.pendingDecision;
        // A fresh-session grant only authorizes the immediately following in-process
        // retry. Resume never inherits it, regardless of the persisted status.
        if (Object.hasOwn(p, 'freshAuthorization')) {
          const {freshAuthorization: _freshAuthorization, ...withoutAuthorization} = p;
          p = withoutAuthorization;
          state = writeLoopState({pendingDecision:p});
        }
        const check = p.schemaVersion === 3 ? {ok:true} : validateDiagnostics(p.diagnostics, p);
        if (!check.ok) { p = quarantineDiagnostics(p, check.reason); state = readLoopState(); }
        const applied = [...(engineState.hand?.actions ?? []), ...(engineState.lastHand?.actions ?? [])]
          .find((action) => action.decisionId === p.decisionId && action.playerId === p.playerId);
        if (applied && p.proposedAction && (p.schemaVersion === 3 || p.closeConfirmed === true)
          && applied.action === p.proposedAction.action
          && (applied.action !== 'raise' || applied.amount === p.proposedAction.amount)) {
          state = writeLoopState({ pendingDecision: undefined });
          log('player-decision-reconciled', { decisionId: p.decisionId, generation: p.generation });
        } else {
        // A persisted running child has no post-crash close receipt. Do not
        // convert parent death into permission to spawn another model call.
        if (p.schemaVersion === 3) {
          const canRecover = !p.proposedAction && (p.status !== 'unsafe' || p.code === 'JEV_REQUEST_CLOSE_UNCONFIRMED');
          state = writeLoopState({pendingDecision:{...p,softWait:false,
            status:canRecover ? 'recovery_required' : 'unsafe',closeConfirmed:canRecover || !!p.proposedAction,
            retryable:canRecover && (p.status === 'recovery_required' ? p.retryable : true),
            code:canRecover ? (p.status === 'recovery_required' ? p.code : 'INTERRUPTED') : 'JEV_ENGINE_APPLY_UNCONFIRMED'}});
        } else if (p.status === 'running') state = writeLoopState({ pendingDecision: { ...p, softWait: false,
          status: p.closeConfirmed === true ? 'recovery_required' : 'unsafe',
          code: p.closeConfirmed === true ? 'INTERRUPTED' : 'CHILD_CLOSE_UNCONFIRMED' } });
        if (p.schemaVersion !== 3 && p.status === 'retry_authorized') state = writeLoopState({ pendingDecision: { ...p, softWait: false, status: 'recovery_required' } });
        if (managed) { closeTrainingAdmission(); pauseRequested = true; }
        }
      }
      if (state?.playerBudget) playerBudget(state.playerBudget);

      if (state?.phase === 'done') {
        if (state.halt?.source === 'training-migration') {
          state = writeLoopState({ halt: undefined });
        }
        doneResumeNoTrainingWrite = true;
        const resumed = await resolveForPhase('done', engineState, state);
        log('resume-ready', { phase: resumed.phase });
        return resumed;
      }

      if (trainingOn) {
        try {
          const migration = await createTrainingControl({ storeDir }).migrateAuthority(root, {
            ...(typeof state?.ownerSessionId === 'string' && state.ownerSessionId !== ''
              ? { recoverOwnerId: state.ownerSessionId }
              : {}),
          });
          trainingMigrationNotices = migration?.notices ?? [];
        } catch (error) {
          trainingMigrationError = error;
          trainingMigrationNotices = [
            `training migration halt: ${error.code ?? 'ERROR'}`,
          ];
        }
      }

      const resumeNotices = [...new Set([
        ...(Array.isArray(state?.notices)
          ? state.notices.filter((notice) => (
            trainingMigrationError || !String(notice).startsWith('training migration halt:')
          ))
          : []),
        ...trainingMigrationNotices,
      ])];
      // Conditional spread only: writeLoopState deletes keys whose patch value is undefined.
      // The notice rides the same write as the marker it announces.
      const jevRollPatch = jevRoll?.rolledForward
        ? { jev: jevRoll.config, jevRolledForward: { from: jevRoll.from, at: isoNow(now) },
          notices: [...new Set([...resumeNotices, JEV_ROLL_FORWARD_NOTICE])] } : {};
      if (trainingMigrationError) {
        const code = trainingMigrationError.code ?? 'TRAINING_MIGRATION_FAILED';
        const message = `training authority 마이그레이션을 완료할 수 없습니다 (${code}).`;
        state = writeLoopState({
          halt: { code, message, source: 'training-migration' },
          notices: resumeNotices,
        });
        log('training-migration-halt', { code });
        return state;
      }

      const ownerSessionId = randomUUID();
      // Logged before the marker write: a crash in between leaves no marker, so the next
      // resume records again (marker exactly once, log at least once).
      if (jevRoll?.rolledForward) log('jev-config-rolled-forward', { from: jevVersions(jevRoll.from), to: jevVersions(jevRoll.config) });
      if (!state) {
        const phase = engineState.gameOver ? 'finalizing' : 'playing';
        state = writeLoopState({
          phase,
          handNo: engineState.handNo ?? 0,
          port: null,
          sessionToken: engineState.sessionToken,
          gameEpoch: canonicalEpoch,
          ownerSessionId,
          stopping: false,
          lastPublishId: null,
          playerRuntime: null,
          upperRuntime: null,
          startedAt: isoNow(now),
          notices: resumeNotices,
          metrics: [],
          metricsDropped: 0,
          opponentRuntime: resolvedOpponentRuntime,
          ...(resolvedOpponentRuntime === 'jev' ? { jev: jevRoll.config, jevDiagnostics: {schemaVersion:1,entries:[],dropped:0}, ...jevRollPatch } : {}),
        });
      } else {
        state = writeLoopState({ ownerSessionId, stopping: false, notices: resumeNotices, opponentRuntime: resolvedOpponentRuntime, ...jevRollPatch });
      }
      // #192 S4 E1: same rule as bootstrap — only after the write above has actually
      // succeeded does this instance count `ownerSessionId` as its own issued owner. A
      // throw from either `writeLoopState` call leaves this line unreached, and everything
      // in `resume()` before this point (training migration, `pendingDecision` validation,
      // `lifecycleStarted`) runs before any owner is issued at all.
      issuedOwners.add(ownerSessionId);

      if (state.halt?.source === 'training-migration') {
        state = writeLoopState({ halt: undefined });
      }

      if (trainingOn) {
        try {
          const takeover = await createTrainingControl({ storeDir })
            .takeoverOwner(root, ownerSessionId, { reason: 'resume' });
          log('training-owner-transferred', {
            ownerSessionId,
            transferred: takeover.transferred,
          });
        } catch (error) {
          const code = error.code ?? 'TRAINING_OWNER_TAKEOVER_FAILED';
          const message = `training owner 교대를 완료할 수 없습니다 (${code}).`;
          // Start from the notices just written, which may carry the roll-forward notice.
          const notices = [...new Set([
            ...(Array.isArray(state.notices) ? state.notices : resumeNotices),
            `training owner halt: ${code}`,
          ])];
          state = writeLoopState({
            halt: { code, message, source: 'training-owner' },
            notices,
          });
          log('training-owner-halt', { code });
          return state;
        }
        if (state.halt?.source === 'training-owner') {
          state = writeLoopState({ halt: undefined });
        }
      }

      if (storeDir) {
        try {
          await completeSessionStoreMigration(storeDir, root);
        } catch (error) {
          log('profile-migration-error', { code: error.code ?? 'ERROR' });
        }
        await consumeTrainingNow();
      }

      let phase = state.phase;
      if (phase === 'playing' && engineState?.gameOver) {
        phase = 'finalizing';
        state = writeLoopState({ phase });
      }
      const priorPlayingRecoveryHalt = state.halt?.code === 'COACH_HANDLE_UNRESOLVED';
      let resumed = await resolveForPhase(phase, engineState, state, {
        beforePlayingResume: phase === 'playing'
          ? async () => {
            const persisted = await reclaimPersistedCoachWorkersForResume(
              Number(engineState.lastHand?.handNo ?? 0),
              { policyMode: opponentRuntimeOf() !== 'llm' },
            );
            if (!persisted.confirmed) throw haltForPlayingCoachRecovery(persisted);
            if (priorPlayingRecoveryHalt && persisted.authorityPresent !== true) {
              throw codedError(
                'COACH_HANDLE_UNRESOLVED',
                readLoopState()?.halt?.message ?? 'persisted coach recovery evidence가 부족합니다.',
              );
            }
            clearPlayingCoachRecoveryHalt();
          }
          : null,
      });
      // §5 finalizing 1: --resume으로 종료 국면에 들어온 경우에만 owner를 교체한다.
      // begin-owner가 seal/Q에 없는 핸드만 새 descriptor로 돌려주므로, 살아 있는
      // generation이 없는 크래시 재개에서만 그 핸드를 다시 스폰한다.
      if (resumed.phase === 'playing') {
        preparePlayFocus();
        await beginCoachOwner(Number(engineState.lastHand?.handNo ?? 0));
        await reconcileTrainingNow();
        resumed = readLoopState();
      } else if (resumed.phase === 'finalizing') {
        ensureFinalizationResultWaitCutoff();
        const persisted = await closePersistedCoachWorkers();
        finalizationPriorTerminationConfirmed = persisted.confirmed;
        if (!persisted.confirmed) throw haltForPersistedCoachRecovery(persisted);
        await beginCoachOwner(
          Number(engineState.lastHand?.handNo ?? 0),
          { drainQueued: false },
        );
        resumed = readLoopState();
      }
      resumeEntryPending = resumed.phase === 'playing';
      log('resume-ready', { phase: resumed.phase });
      return resumed;
    } catch (error) {
      const translated = translateFinalizationDeadline(error);
      noteRunFailure(translated);
      // #192 L2: this cleanup stop is best-effort — a failure here (e.g. `LOOP_LOCK_LOST`,
      // surfaced once `requestStop` itself started re-checking lock ownership) must not mask
      // the original halt/finalization reason `translated` already carries.
      try {
        if (lifecycleStarted) await requestStop();
        else releaseLock();
      } catch (stopError) {
        // #192 L2: only a lost loop lock is swallowed here, so the halt that ended this
        // resume (for example FINALIZATION_ABORTED) stays the reported error. Any other
        // cleanup failure keeps surfacing exactly as before this slice — with the failure
        // that ended the resume (#273) carried beside it.
        if (stopError?.code !== 'LOOP_LOCK_LOST') {
          if (lastRunFailure && stopError.runError === undefined) stopError.runError = lastRunFailure;
          throw stopError;
        }
        log('resume-cleanup-lock-lost', {});
        // #273: as for bootstrap — the halt stays the headline, the refused cleanup travels
        // beside it as a closed code for the retained launch's diagnostics.
        if (translated && typeof translated === 'object' && translated.cleanupFailure === undefined) {
          translated.cleanupFailure = { code: 'LOOP_LOCK_LOST' };
        }
      }
      throw translated;
    }
  };

  // #288: the user chose to settle the result without its review. A review already
  // generated stays unpublished; the cutoff ran before it was generated.
  const finishWithoutReview = async (state) => {
    if (state.phase === 'finalizing') {
      await finalize({ waiveReview: true });
      if (stopRequested) return readLoopState();
    } else {
      // review_generated/review_published: the cutoff and drains ran before the review was
      // generated; only what its publication may have left is counted.
      recordWaiverOutcome([]);
    }
    const waiver = readLoopState()?.reviewWaiver;
    appendNotice(`종합 리뷰 없이 결과를 정리합니다 (사유: ${waiver?.haltCode ?? '확인 불가'}).`);
    log('review-waived', { operationId: waiver?.operationId ?? null, haltCode: waiver?.haltCode ?? null, phase: state.phase });
    return finishDoneLifecycle();
  };

  const runFinalization = async () => {
    try {
      let state = readLoopState();
      if (state?.reviewWaiver && FINAL_PHASES.has(state.phase)) return await finishWithoutReview(state);
      if (state?.phase === 'finalizing') {
        await finalize();
        state = readLoopState();
      }
      if (state?.phase === 'review_generated') {
        await publishGeneratedReview();
        state = readLoopState();
      }
      if (state?.phase === 'review_published') return finishDoneLifecycle();
      if (state?.phase === 'done') return finishDoneLifecycle();
      if (stopRequested) return readLoopState() ?? state;
      throw codedError('BAD_LOOP_PHASE', `종료 시퀀스를 재개할 수 없는 phase: ${state?.phase ?? '없음'}`);
    } catch (error) {
      throw translateFinalizationDeadline(error);
    }
  };

  const run = async () => {
    let state = readLoopState();
    if (!state) throw codedError('NOT_BOOTSTRAPPED', 'bootstrap 또는 resume이 필요합니다.');
    if (state.aborting) throw codedError('BAD_LOOP_PHASE','복구 종료 체크포인트는 resume으로 마무리해야 합니다.');
    const engineForPending = readJsonOptional(engineStatePath, 'ENGINE_STATE');
    if (engineForPending) unionReplayPending(completedReplayHandNos(engineForPending));
    const repairingOnResume = resumeEntryPending && state.halt?.code === 'repair_failed';
    if (state.halt?.code && !repairingOnResume) throw codedError(state.halt.code, state.halt.message);
    if (state.phase === 'aborted' || engineForPending?.result === 'abort') { await finishAbortedLifecycle(engineForPending, state); return readLoopState(); }
    if (FINAL_PHASES.has(state.phase)) return runFinalization();
    if (state.phase === 'done') return finishDoneLifecycle();
    if (state.phase !== 'playing') {
      throw codedError('BOOTSTRAP_INCOMPLETE', `run할 수 없는 phase: ${state.phase}`);
    }

    const engine = readJsonOptional(engineStatePath, 'ENGINE_STATE');
    if (!engine) throw codedError('NO_GAME', 'engine state가 없습니다.');
    restorePlayClock();
    if (engine.gameOver) {
      writeLoopState({ phase: 'finalizing', handNo: engine.handNo ?? state.handNo });
      return runFinalization();
    }

    let out;
    if(opts.retryDecisionId && !state.pendingDecision) throw codedError('PLAYER_RECOVERY_REQUIRED','재시도할 미해결 결정이 없습니다.');
    if (state.pendingDecision && state.pendingDecision.status !== 'retry_authorized' && !managed) {
      if (!opts.retryDecisionId) throw codedError('PLAYER_RECOVERY_REQUIRED', '미해결 결정을 보존했습니다. --resume --retry-decision <decisionId>로 재시도하세요.');
      await retryDecision(opts.retryDecisionId, {freshAuthorization: opts.freshAuthorization ?? null});
    }
    if (managed && pauseRequested) {
      // A restored paused session must publish a verified current projection
      // before parking, including legacy snapshots without a viewer anchor.
      const current = await runCli(['step']);
      if (fs.existsSync(path.join(root, '.publish-attempt.json'))) await publishEnvelope(current, ['--retry']);
      await publishEnvelope(current, ['--view-only']);
      await pauseBarrier(current);
      if (stopRequested) return readLoopState();
    }
    openPlayClock();
    if (resumeEntryPending) {
      const current = await runCli(['step']);
      if (fs.existsSync(path.join(root, '.publish-attempt.json'))) {
        await publishEnvelope(current, ['--retry']);
      }
      const checked = await runCli(['resume-check']);
      const checkedHandNo = Number(engine.lastHand?.handNo ?? 0);
      if (Number.isSafeInteger(checkedHandNo) && checkedHandNo >= 0) {
        archiveCheckedHands.add(checkedHandNo);
      }
      log('resume-archive-check', { handNo: checkedHandNo, archiveStatus: checked.archiveStatus });
      if (checked.archiveStatus === 'repair_failed') {
        const message = 'resume 중 아카이브 복구에 실패해 게임을 중단합니다.';
        writeLoopState({ halt: { code: 'repair_failed', message } });
        throw codedError('repair_failed', message);
      }
      if (readLoopState()?.halt?.code === 'repair_failed') writeLoopState({ halt: undefined });
      resumeEntryPending = false;
      if (engine.hand) {
        out = await publishEnvelope(current, ['--view-only', ...waitFlags()]);
      } else {
        out = await runAtomicStepPublish(newHandStepArgs(), waitFlags());
      }
    } else if (engine.hand) {
      const synchronized = await runCli(['step']);
      out = await publishEnvelope(synchronized, ['--view-only', ...waitFlags()]);
    } else {
      out = await runAtomicStepPublish(newHandStepArgs(), waitFlags());
    }

      while (!stopRequested) {
      out = await pauseBarrier(out);
      if (stopRequested || out === null) break;
      await checkArchivePending(out);
      if (out.handOver) {
        const ending = out.gameOver;
        if (ending) {
          gameOverPending = true;
          closePlayClock();
          // The last hand explains first. Its pipeline starts here, before the
          // probe and coach waits (outside the finalization clock), and
          // explanations still waiting at the lock yield to it from now on;
          // other hands may keep evaluating and solving.
          finalizationPriorityHand = out.handNo;
          endFinalizationPriorityAfter(out.handNo, joinOrLaunchTraining(out.handNo));
          // A pending pause cannot park any more: release it first so coach work
          // it deferred runs now, before the finalization clock.
          releasePauseForFinalization();
          const relaunched = relaunchPauseDeferredCoach();
          // R2: never let the background probe spend the finalization budget.
          await settleUpperResolution();
          if (stopRequested) break;
          // Coach work a slow probe or a pause held back gets its own time (bounded
          // by the coach generation limit) instead of the last hand's result-wait
          // window.
          if (coachProbeBacklog || relaunched > 0) {
            await settleOrTimeout(settleUntilIdle(() => [...coachTasks], () => stopRequested), COACH_BACKLOG_WAIT_MS);
            if (stopRequested) break;
          }
          // D10: the last hand's coach starts before the result-wait clock and
          // gets a bounded wait, so a normal-length generation is published
          // instead of being sealed by the cutoff. Waiting cancels nothing; a
          // slower generation still meets the existing cutoff seal.
          try {
            await heartbeatCoach();
          } catch (error) {
            appendNotice(`코치 heartbeat 오류: ${error.code ?? 'ERROR'}`);
            log('coach-heartbeat-error', { handNo: out.handNo, code: error.code ?? 'ERROR' });
          }
          if (stopRequested) break;
          launchCoachPipeline(out.handNo);
          lastHandCoachLaunched = out.handNo;
          await settleOrTimeout(settleUntilIdle(() => [...coachTasks], () => stopRequested), lastHandCoachWaitMs);
          if (stopRequested) break;
          ensureFinalizationResultWaitCutoff();
        }
        if (!ending) launchTrainingPipeline(out.handNo);
        trackAuxiliary(consumeTrainingNow()).catch(() => {});
        // The last hand's coach already started before the cutoff; reserving it
        // again would discard that generation.
        if (lastHandCoachLaunched !== out.handNo) {
          try {
            await heartbeatCoach();
          } catch (error) {
            appendNotice(`코치 heartbeat 오류: ${error.code ?? 'ERROR'}`);
            log('coach-heartbeat-error', { handNo: out.handNo, code: error.code ?? 'ERROR' });
          }
          if (stopRequested) break;
          launchCoachPipeline(out.handNo);
        }
        if (ending) {
          pauseRequested=false;resolvePause?.({state:'finalizing'});resolvePause=null;
          relaunchPauseDeferredCoach();
          // §5 finalizing 1: handOver 분기가 이미 async로 띄운 마지막 핸드 generation을
          // 그대로 둔다. 여기서 reserve를 다시 부르면 그 prior가 discard된다.
          writeLoopState({ phase: 'finalizing', handNo: out.handNo });
          return await runFinalization();
        }
        if (stopRequested) break;
        if (resultHoldState && !resultHoldState.skipped) {
          await paceSleep(Math.max(0, resultHoldState.until - paceNow()), 'result');
          if (stopRequested) break;
          out = await pauseBarrier(out);
          if (stopRequested || out === null) break;
        }
        out = await pauseBarrier(out);
        if (stopRequested || out === null) break;
        resultHoldState = null;
        out = await runAtomicStepPublish(newHandStepArgs(), (started) => {
          const narration = started.events?.find((event) => event.type === 'level_up');
          return narration
            ? ['--narration-code', 'LEVEL_UP', '--narration-params', JSON.stringify({ sb: narration.sb, bb: narration.bb }), ...waitFlags()]
            : waitFlags();
        });
        continue;
      }

      if (out.next?.kind === 'user') {
        try {
          out = await handleUserTurn(out);
        } catch (error) {
          if (stopRequested && error.code !== 'STOPPING') break;
          throw error;
        }
        if (out === null) break;
        continue;
      }
      if (out.next?.kind !== 'ai') {
        throw codedError('BAD_NEXT', '다음 행동자 계약이 ai/user가 아닙니다.');
      }

      if (opponentRuntimeOf() !== 'llm' && pace.aiActionIntervalMs > 0 && lastPlayPublishAt !== null) {
        await paceSleep(Math.max(0, pace.aiActionIntervalMs - (paceNow() - lastPlayPublishAt)), 'policy');
        if (stopRequested) break;
        out = await pauseBarrier(out);
        if (stopRequested || out === null) break;
        if (out.handOver || out.next?.kind !== 'ai') continue;
      }
      const next = out.next;
      let decision;
      try {
        decision = opponentRuntimeOf() === 'policy'
          ? await decideWithPolicy(next, out.stateVersion)
          : opponentRuntimeOf() === 'jev' ? await decideWithJev(next, out.stateVersion)
          : await decideWithWatchdog(next, out.stateVersion);
      } catch (error) {
        if (stopRequested && error.code !== 'STOPPING') break;
        if (error.code !== 'VERSION_MISMATCH') throw error;
        const synchronized = await runCli(['step']);
        if (opponentRuntimeOf() !== 'jev' || sameJevIdentity(readLoopState()?.pendingDecision, jevResyncIdentity)) {
          writeLoopState({ pendingDecision: undefined });
          jevResyncIdentity = null;
        } else throw codedError('STALE_PLAYER_DECISION', 'JEV resync identity changed');
        log('version-resync', {
          staleDecisionId: next.decisionId,
          stateVersion: synchronized.stateVersion,
        });
        out = await publishEnvelope(synchronized, ['--view-only', ...waitFlags()]);
        continue;
      }
      if (decision.kind === 'recovery_required') {
        if (stopRequested) break;
        if (!managed) throw codedError('PLAYER_RECOVERY_REQUIRED', 'LLM 결정이 미해결 상태로 저장되었습니다. 명시적으로 재시도하거나 종료하세요.');
        // An automatic recovery pause closes the training gate like a user pause.
        closeTrainingAdmission();
        pauseRequested = true;
        await retryControlWrite(() => control.set('pausing', { pauseIntent: true }));
        out = await publishEnvelope(await runCli(['step']), ['--view-only']);
        continue;
      }
      const elapsedMs = Math.max(0, monotonicNow() - decision.startedAt);
      const publishStarted = monotonicNow();
      const metric = {
        playerId: next.toAct,
        decisionId: next.decisionId,
        runtime: opponentRuntimeOf() === 'llm' ? playerAdapter.kind : opponentRuntimeOf(),
        outcome: decision.outcome,
        elapsedMs,
        modelMs: decision.modelMs,
        parseMs: decision.parseMs,
        stepMs: decision.stepMs,
        ...(decision.sessionRepaired ? { sessionRepaired: true } : {}),
        ...(decision.freshSession ? { freshSession: true } : {}),
        ...(decision.corrected ? { corrected: true } : {}),
      };
      try {
        out = await publishEnvelope(decision.envelope, waitFlags());
        const publishMs = Math.max(0, monotonicNow() - publishStarted);
        appendMetric({ ...metric, publishMs });
      } catch (error) {
        // Engine step이 적용된 이상 게시 실패로 표본을 숨기지 않는다.
        // outcome은 모델 결정 결과를 그대로 두고, 게시 경계는 별도 code로 정직하게 표시한다.
        appendMetric({
          ...metric,
          publishMs: Math.max(0, monotonicNow() - publishStarted),
          publishError: error.code ?? 'ERROR',
          ...rejectionFieldsOf(error, { prefix: 'publish' }),
        });
        throw error;
      } finally {
        decision.atomicUnit.finish();
      }
    }
    return readLoopState();
  };

  return {
    bootstrap,
    resume,
    async run() {
      try {
        return await run();
      } catch (error) {
        noteRunFailure(error);
        throw error;
      } finally {
        // No exit leaves the play clock's checkpoint timer behind.
        closePlayClock({ persist: false });
      }
    },
    coachPipeline,
    pause, resumePlay, retryDecision, endGame, skipHandResult, interruptDecision,
    get pendingDecision() { return readLoopState()?.pendingDecision ?? null; },
    get playState() { return control?.read().playState ?? null; },
    requestStop,
    get stopping() { return stopRequested; },
    // #273: the bounded failure that ended the last bootstrap/resume/run, if any.
    get runFailure() { return lastRunFailure; },
    get serverPid() { return serverPid; },
    captureRelayAccess: () => relayAccess.capture(),
    // Host lobby read-only progress (tools/session-manager.js snapshot). No
    // tokens, paths or PIDs: stage names, runtime names, counts and times.
    get bootStage() {
      return bootState ? { ...bootState, ...(bootProbe ? { probe: { ...bootProbe } } : {}) } : null;
    },
    get pauseProgress() {
      const waiting = { coach: coachTasks.size, training: trainingTasks.size, evaluate: 0, solve: 0, explain: 0,
        other: auxiliaryTasks.size, resolver: resolverPromise !== null };
      for (const key of trainingAttempts.keys()) {
        const kind = String(key).slice(String(key).lastIndexOf(':') + 1);
        if (kind === 'evaluate' || kind === 'solve' || kind === 'explain') waiting[kind] += 1;
      }
      return waiting;
    },
    get gameOverPending() { return gameOverPending; },
    get upperStatus() {
      if (resolverPromise !== null) return 'probing';
      if (!upperResolved) return null;
      return upperAdapter && !coachAdapterDisabled ? 'ready' : 'unavailable';
    },
    get noticesProjected() { return projectNotices(readLoopState()?.notices); },
  };
}

// What the command line's new game hands to bootstrap (issue 406: exported so the
// forwarding of every option is checked without starting a table).
export function standaloneBootstrapArgs(args, preparedInitialization = null) {
  return {
    ai: args.ai,
    stack: args.stack,
    levelEvery: args.levelEvery,
    levelMinutes: args.levelMinutes,
    blinds: args.blinds,
    mode: args.mode,
    stackBb: args.stackBb,
    hands: args.hands,
    force: args.force,
    practiceFocusFile: args.practiceFocusFile,
    preinitialized: preparedInitialization,
    skipLock: args.storeDir !== undefined,
    opponentRuntime: args.opponentRuntime,
    showdownPolicy: args.showdownPolicy,
    replayReveal: args.replayReveal,
    hints: args.hints,
    dealBias: args.dealBias,
    ante: args.ante,
    anteBbPercent: args.anteBbPercent,
    payouts: args.payouts,
  };
}

export async function initializePreparedSession(gameDir, args) {
  if (args.hints !== undefined) {
    await new Promise((resolve,reject)=>execFile(process.execPath,[ENGINE_CLI,'capabilities'],childSpawnOptions({encoding:'utf8',timeout:5000,maxBuffer:4096}),(error,stdout)=>{
      let caps;try{caps=JSON.parse(stdout);}catch{}
      if(error || caps?.preActionHints!==1 || caps?.hintContractVersion!==1) reject(codedError('HINT_CAPABILITY_UNAVAILABLE','engine hint capability missing'));else resolve();
    }));
  }
  if (args.opponentRuntime === 'jev') {
    const file = path.join(gameDir, '.jev-config.json');
    writeJsonAtomic(file, validateJevConfig(args.jevConfig ?? JEV_CONFIG));
    args = { ...args, jevConfigFile: file };
  }
  const initArgs = ['init', '--ai', initArgText(args.ai), '--game-dir', gameDir, ...engineInitFlags(args)];
  if (Array.isArray(args.participants) && args.participants.length >= 1) {
    const file = path.join(gameDir, '.participants.json');
    writeJsonAtomic(file, participantsDocumentOf({ hostName: args.hostName, participants: args.participants }));
    initArgs.push('--participants-file', file);
  }
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [ENGINE_CLI, ...initArgs], childSpawnOptions({
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    }), (error, stdout, stderr) => {
      let envelope = null;
      try { envelope = JSON.parse(String(stdout).trim()); } catch { /* classified below */ }
      if (error || envelope?.ok !== true) {
        reject(codedError(
          envelope?.code ?? error?.code ?? 'CHILD_FAILED',
          envelope?.message || String(stderr).trim() || 'engine init이 실패했습니다.',
          { cause: error, envelope },
        ));
        return;
      }
      resolve(envelope);
    });
  });
}

// #256: a study service started before #256 cannot read the Linux evidence line of a store
// loop lock, so it refuses that loop as its parent (`PARENT_IDENTITY_MISMATCH`). Only a
// four-line loop lock can be refused that way; the refusal is then named for what it most
// likely is, with the way out (`node tools/study-service.js stop` stops an older service from a newer client).
function hasLockEvidence(lockHandle) {
  try {
    return Boolean(parseOwnedLockIdentity(fs.readFileSync(path.join(lockHandle.dir, 'pid'), 'utf8'))?.evidence);
  } catch {
    return false;
  }
}
// `committed`: the loop's own attach, so this game stays current and is resumed
// once the service is stopped (#264); otherwise nothing was created yet.
export function studyRefusal(error, lockHandle, storeDir, { committed = false } = {}) {
  if (error?.code !== 'PARENT_IDENTITY_MISMATCH' || !lockHandle || !hasLockEvidence(lockHandle)) return error;
  return codedError(
    'STUDY_SERVICE_INCOMPATIBLE',
    `실행 중인 학습 서비스가 이 게임 루프의 락을 확인하지 못했습니다. 업그레이드 전에 시작한 서비스라면 \`node tools/study-service.js stop ${shellQuote(storeDir)}\`로 멈춘 뒤 ${committed ? '이 게임을 재개하세요' : '다시 시작하세요'}.`,
    { cause: error },
  );
}

// #256 D6: the loop attaches its study parent once it runs — after a new session was
// committed. For a four-line loop lock, try the same attach first, before the commit, against
// a service that is already running (nothing is started here): its refusal then leaves the
// store as it was. A service an older client starts between this check and the loop's own
// attach is not covered; that refusal comes after the commit, with the same code, and the
// committed session is resumed once the service is stopped.
async function attachStudyBeforeCommit(storeDir, lockHandle) {
  if (!hasLockEvidence(lockHandle)) return;
  try {
    await ensureStudyService(storeDir, {
      parentIdentity: { pid: lockHandle.pid, startTime: lockHandle.startTime }, existingOnly: true,
    });
  } catch (error) {
    throw studyRefusal(error, lockHandle, storeDir);
  }
}

export async function prepareGameSession(args, { resolver, loopOptions = {}, onReserve } = {}) {
  // Issue 406: the settings are read from a copy taken before the first await, so a caller
  // that reuses its object or its payout list cannot change what was checked. A store game
  // is initialized here and is checked here; a game directory is initialized by bootstrap,
  // which checks the settings it is given (they may arrive only there).
  args = { ...args };
  args.payouts = copyPayoutList(args.payouts);
  // What the live loop is given stays as the caller gave it; what the check reads and init is
  // told is that value as text, fixed once.
  const loopTexts = { hints: args.hints, dealBias: args.dealBias };
  if (!args.resume) for (const field of ['showdownPolicy', 'replayReveal', 'hints', 'dealBias', 'spectatorCards']) args[field] = initText(args[field]);
  // The host name goes into the participants file as JSON: kept as the value that was checked.
  if (args.hostName !== undefined && typeof args.hostName !== 'string') {
    try { args.hostName = JSON.parse(JSON.stringify(args.hostName)); } catch { /* left for the check to refuse */ }
  }
  // The roster counts the seats the payouts are checked on, and init seats it.
  if (Array.isArray(args.participants)) {
    // Each row as the participants file will hold it (JSON): nothing nested stays shared with
    // the caller, so the size checked is the size written.
    args.participants = args.participants.map((row) => {
      if (!row || typeof row !== 'object') return row;
      try { return JSON.parse(JSON.stringify(row)); } catch { return { ...row }; }
    });
  }
  if (!args.resume && args.storeDir !== undefined) {
    assertNewGameRules(args);
    // The descriptor the launcher writes for the JEV runtime: the checked, canonical copy.
    if (args.opponentRuntime === 'jev') args.jevConfig = validateJevConfig(args.jevConfig ?? JEV_CONFIG);
  }
  if (!args.resume && args.opponentRuntime === 'jev' && args.ai !== 0) await (loopOptions.jevPreflight ?? preflightJev)();
  loopOptions = { ...loopOptions, pace:args.pace ?? loopOptions.pace,
    ...((args.resultHoldSec ?? loopOptions.resultHoldSec) !== undefined ? { resultHoldSec: args.resultHoldSec ?? loopOptions.resultHoldSec } : {}),
    dealBias:loopTexts.dealBias, retryDecisionId: args.retryDecisionId,
    ...(args.abortUnrecoverableId !== undefined ? {abortUnrecoverable:{operationId:args.abortUnrecoverableId}} : {}),
    ...(args.freshSession ? {freshAuthorization:{source:'legacy',requestId:null}} : {}),
    retryBudget: { ...(args.playerSoftMs !== undefined ? { softMs: args.playerSoftMs } : {}),
      ...(args.playerHardMs !== undefined ? { hardMs: args.playerHardMs } : {}) },
    playerBudget: args.resume ? undefined : playerBudget({ ...(args.playerSoftMs !== undefined ? { softMs: args.playerSoftMs } : {}),
      ...(args.playerHardMs !== undefined ? { hardMs: args.playerHardMs } : {}) }) };
  let loop = null;
  let preparedInitialization = null;
  let resolvedCurrent = null;
    if (args.storeDir !== undefined) {
      if (args.force) throw codedError('FORCE_UNAVAILABLE', '--store-dir MVP에서는 --force를 지원하지 않습니다.');
      // Process entrypoints restrict umask; the shared launcher never changes
      // process-wide settings or chmods caller-owned directories.

      let selfOpponentSource = null;
      if (!args.resume && (args.mirrorSelf || args.exploitSelf)) {
        selfOpponentSource = requireStoreTendency(args.storeDir);
      }
      ensureSessionStore(args.storeDir);
      let storeLockHandle;
      try {
        storeLockHandle = acquireOwnedLock(args.storeDir, LOOP_LOCK);
      } catch (error) {
        if (error.code === 'LOCKED') throw codedError('ACTIVE_GAME', '이미 진행 중인 게임이 있습니다.');
        throw error;
      }
      try {
        if (args.resume) {
          const current = resolveCurrentSession(args.storeDir);
          if (!current) throw codedError('NO_GAME', '재개할 current session이 없습니다.');
          const storedEngine=JSON.parse(openContained(current.sessionDir,['state.json'],{maxBytes:2*1024*1024}));
          if (args.expectedCurrent) {
            const expected=args.expectedCurrent;
            if (current.gameId!==expected.gameId || current.selectionVersion!==expected.selectionVersion
              || typeof storedEngine.sessionToken!=='string' || gameEpochOf(storedEngine.sessionToken)!==expected.gameEpoch) {
              throw codedError('CURRENT_CHANGED','복구 종료 대상 게임이 변경됐습니다.');
            }
          }
          resolvedCurrent=current;
          const storedConfig=storedEngine.config;
          checkHintResume(storedConfig,args.hints);
          checkDealBiasResume(storedConfig,args.dealBias);
          resolveSessionReference(current.sessionDir);
          loop = createGameLoop({
            gameDir: current.sessionDir,
            lockDir: args.storeDir,
            initialLockHandle: storeLockHandle,
            resolver,
            opts: {
              ...loopOptions,
              port: args.port,
              hints: args.hints,
              trainingEnabled: true,
              storeDir: args.storeDir,
              opponentRuntime: args.opponentRuntime,
              solverAdapterId: args.solverAdapterId,
            },
          });
        } else {
          const previous = resolveCurrentSession(args.storeDir);
          const previousServer = previous ? readStrictServerLock(previous.sessionDir) : null;
          if (relayMayBeAlive(previousServer)) {
            throw codedError('ACTIVE_GAME', '이전 session server가 아직 실행 중입니다.');
          }
          await attachStudyBeforeCommit(args.storeDir, storeLockHandle);
          const reservation = onReserve ? await onReserve(previous) : null;
          const prepared = prepareSession(args.storeDir, reservation);
          const initialized = prepared.recovering ? readPreparation(prepared) : await initializePreparedSession(prepared.stagingDir, args);
          preparedInitialization = initialized;
          if (!prepared.recovering) resolveSessionReference(prepared.stagingDir, { createNew: true });
          if (!prepared.recovering && (args.mirrorSelf || args.exploitSelf)) {
            writeSelfOpponentsMarker(prepared.stagingDir, {
              requested: { mirror: !!args.mirrorSelf, exploiter: !!args.exploitSelf },
              sourceHands: selfOpponentSource?.tendency?.hands ?? 0,
              sourceSessions: selfOpponentSource?.sources?.length ?? 0,
            });
          }
          if (!prepared.recovering && loopOptions.appSetup) writeJsonAtomic(path.join(prepared.stagingDir,'.app-setup.json'),loopOptions.appSetup);
          if (!prepared.recovering) sealPreparation(prepared, initialized);
          const committed = commitSession(args.storeDir, prepared);
          loop = createGameLoop({
            gameDir: committed.sessionDir,
            lockDir: args.storeDir,
            initialLockHandle: storeLockHandle,
            resolver,
            opts: {
              ...loopOptions,
              port: args.port,
              hints: loopTexts.hints,
              trainingEnabled: true,
              storeDir: args.storeDir,
              opponentRuntime: args.opponentRuntime,
              solverAdapterId: args.solverAdapterId,
              selfOpponents: (args.mirrorSelf || args.exploitSelf)
                ? {
                  requested: { mirror: !!args.mirrorSelf, exploiter: !!args.exploitSelf },
                  tendency: selfOpponentSource?.tendency,
                  sources: selfOpponentSource?.sources ?? [],
                }
                : null,
            },
          });
        }
      } catch (error) {
        if (!loop) releaseOwnedLock(storeLockHandle);
        throw error;
      }
    } else {
      assertNotSessionCatalogTarget(args.gameDir);
      loop = createGameLoop({
        gameDir: args.gameDir,
        resolver,
        opts: {
              ...loopOptions, port: args.port, opponentRuntime: args.opponentRuntime, solverAdapterId: args.solverAdapterId },
      });
    }
  return { loop, preparedInitialization, current: resolvedCurrent };
}

async function main() {
  process.umask(0o077);
  let loop = null;
  let preparedInitialization = null;
  let caught = null;
  let handlingSignal = false;
  let signalStopPromise = null;
  let signalStopError = null;
  try {
    const args = applyModeDefaults(parseGameLoopArgs(process.argv.slice(2)));
    validateSelfOpponentArgs(args);
    if (!args.resume && args.ai === undefined) throw codedError('USAGE', '--ai가 필요합니다.');
    const resolver = createProductionResolver({ preferred: args.playerRuntime ?? null });
    ({ loop, preparedInitialization } = await prepareGameSession(args, { resolver }));
    process.once('SIGTERM', () => {
      if (handlingSignal) return;
      handlingSignal = true;
      signalStopPromise = loop.requestStop().catch((error) => {
        signalStopError = error;
      });
    });
    let resumed;
    if (args.resume) {resumed = await loop.resume({ skipLock: args.storeDir !== undefined });if(resumed?.code==='GAME_ENDED')fs.writeSync(1,JSON.stringify(resumed)+'\n');}
    else await loop.bootstrap(standaloneBootstrapArgs(args, preparedInitialization));
    if (resumed?.code!=='GAME_ENDED') await loop.run();
  } catch (error) {
    // 정상 SIGTERM 처리 중의 STOPPING은 실패가 아니다. 다른 runtime/cleanup
    // 실패는 그대로 보고하고 비정상 종료한다.
    if (!(handlingSignal && error.code === 'STOPPING')) caught = error;
  } finally {
    if (loop) {
      try {
        if (signalStopPromise) await signalStopPromise;
        else await loop.requestStop();
      } catch (error) {
        caught ??= error;
      }
    }
    if (signalStopError) caught = signalStopError;
  }
  if (caught) {
    try {
      fs.writeSync(2, `${JSON.stringify({ ok: false, code: caught.code ?? 'ERROR', message: caught.message })}\n`);
    } catch { /* stderr unavailable */ }
  }
  process.exit(exitCodeFor(caught));
}

const isDirectRun = process.argv[1] != null
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) await main();
