#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { withNamedLock, writeJsonAtomic, ownedProcessStartTime as defaultOwnedProcessStartTime, DELETE_PENDING_WAIT_MS } from '../engine/state.js';
import { processStartTime as defaultProcessStartTime } from '../engine/process-identity.js';
import {
  createCoachEvidenceReader, sidecarTupleMismatch, rowIdentities, observeRecordedIdentity,
  closeEvidenceReasons, notSpawnedHolds, legacyEligible, scanCoachRuntimeProcesses, DEFAULT_LSOF,
  processAlive as defaultProcessAlive, coachProcessStartTime as defaultCoachProcessStartTime,
} from './coach-evidence.js';
import { readPersistedSolver } from './solver-runtime.js';
import { readRecordedAttempt } from './rejection-audit.js';
import {
  MAX_PUBLISH_BODY_BYTES,
  SUPPORTED_COACH_AUTHORITY_SCHEMAS,
  canonicalPayloadJson,
  gameEpochOf,
  isBoundCoachNote,
  isCoachOnlyAttempt,
  payloadSha256,
  proofBearingCoachNote,
  publicProofId,
  publishBodyByteLength,
  coachNoteStrings,
  validateCoachDecisions,
} from '../publish-contract.js';

// A caller declaration for accidental-command protection and audit, not authentication.
export const RELEASE_EVIDENCE_REASONS = Object.freeze([
  'IDENTITY_DEAD', 'IDENTITY_REPLACED', 'NOT_SPAWNED', 'OWNER_RUNTIME_CLOSED',
  'CLOSED_CONFIRMED', 'ACCEPT_EVIDENCE', 'LEGACY_NO_RUNTIME_PROCESS',
]);
const RELEASE_DECLARATION_USAGE = 'released 전이에는 --evidence <REASON>(loop 판정) 또는 --operator-confirmed 1(운영자 확인) 중 하나가 필요합니다. halt.recovery.commands의 명령은 이 게임의 coach CLI 자식이 남아있지 않은지 직접 확인한 뒤 --operator-confirmed 1을 붙여 실행하세요.';

export const UNAVAILABLE_TEXT = '이 핸드의 코치 응답을 생성하지 못했습니다. 종합 리뷰에서 해당 핸드를 다시 확인합니다.';
export const LOCK_NAME = 'publish.lock.d';
const AUTH_FILE = '.coach-authority.json';
export const DEFAULT_ATTEMPT_MS = 120_000;

export class CoachError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
}

function fail(code, message) {
  throw new CoachError(code, message);
}

function isPlainMap(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function mapKeys(value) {
  return isPlainMap(value) ? Object.keys(value) : [];
}

function collectionHasEntries(value) {
  if (value == null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (!isPlainMap(value)) return true;
  return Object.keys(value).length > 0;
}

function queueHasLeftovers(queue) {
  if (queue == null) return false;
  if (!isPlainMap(queue)) return true;
  return Object.keys(queue).length > 0;
}

function authPath(gameDir) {
  return path.join(gameDir, AUTH_FILE);
}

function dehydrate(auth) {
  return JSON.parse(JSON.stringify(auth, (_, value) => (
    typeof value === 'bigint' ? value.toString() : value
  )));
}

function reviveHand(hand) {
  if (!hand) return hand;
  if (hand.startedMono != null) hand.startedMono = BigInt(hand.startedMono);
  if (hand.deadlineMono != null) hand.deadlineMono = BigInt(hand.deadlineMono);
  return hand;
}

function revive(auth) {
  if (!auth) return null;
  for (const hand of Object.values(auth.hands ?? {})) reviveHand(hand);
  return auth;
}

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function canStartReplacement(nowMono, resultWaitCutoffMono) {
  return (resultWaitCutoffMono - nowMono) >= 5_000_000_000n;
}

export async function terminateProcessGroup(pid, { confirmMs = 800 } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { confirmed: false, reason: 'invalid-pid' };
  }
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      if (error.code === 'EPERM') return true;
      throw error;
    }
  };
  if (!alive()) return { confirmed: true };
  try { process.kill(pid, 'SIGTERM'); } catch (error) {
    if (error.code === 'ESRCH') return { confirmed: true };
  }
  const deadline = Date.now() + confirmMs;
  while (Date.now() < deadline) {
    if (!alive()) return { confirmed: true };
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  try { process.kill(pid, 'SIGKILL'); } catch (error) {
    if (error.code === 'ESRCH') return { confirmed: true };
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  return alive()
    ? { confirmed: false, reason: 'termination_unconfirmed' }
    : { confirmed: true };
}

const HOLDER_PENDING_RETRY_MS = 20;
// #306: on Windows a pid file deleted while another process reads it stays pending — before libuv
// 1.49 for as long as that reader holds it, after it for the instant before the remover closes its
// own handle — and opening it answers EPERM. That is the lock's release in progress, not a holder,
// so the read is retried within DELETE_PENDING_WAIT_MS; a pid file still unreadable at the end is
// reported held, as before (fail-closed). A kill(0) EPERM is a live process this user may not
// signal, and stays held at once.
// #384: a Windows sharing violation (EBUSY: another program, an antivirus or backup tool, holds the pid file open
// without read sharing) says only that someone has the file open at that moment, nothing about the owner's life. It is
// read again like EPERM, within the same one bound (the two may alternate), and a file still unreadable at the end is
// held. EBUSY elsewhere is not a sharing violation and is thrown. The wait is synchronous: nothing else in the calling process runs
// during it (its own timers and close callbacks included). The product calls this from the
// finalize-cutoff CLI child, whose parent bounds that child by the finalization budget left. The
// seams are for the decision tests only.
export function hasLiveLockHolder(gameDir, {
  platform = process.platform, waitMs = DELETE_PENDING_WAIT_MS, readFile = fs.readFileSync,
  sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms), now = () => performance.now(),
} = {}) {
  const pidPath = path.join(gameDir, LOCK_NAME, 'pid');
  const deadline = now() + Math.max(0, Math.min(DELETE_PENDING_WAIT_MS, waitMs));
  for (;;) {
    let raw;
    try {
      raw = readFile(pidPath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      if (error.code === 'EBUSY' && platform !== 'win32') throw error;
      if (error.code !== 'EPERM' && error.code !== 'EBUSY') throw error;
      if (platform !== 'win32' || now() >= deadline) return true;
      sleep(HOLDER_PENDING_RETRY_MS);
      continue;
    }
    const pid = Number(raw.trim());
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      if (error.code === 'EPERM') return true;
      throw error;
    }
  }
}

function sessionTokenOf(gameDir) {
  let lock;
  try {
    // #546: the publisher settles the coach queue here with the publish lock held, so a FIFO at this path must not stop it in open(2).
    lock = JSON.parse(fs.readFileSync(path.join(gameDir, 'lock.json'),
      { encoding: 'utf8', flag: fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) }));
  } catch (error) {
    // #215: the recovery commands need only a lock.json carrying this game's sessionToken
    // (no live or authenticated server); a missing one is that precondition, not INTERNAL.
    if (error?.code === 'ENOENT') fail('NO_LOCK', '같은 sessionToken의 lock.json이 필요합니다.');
    throw error;
  }
  if (!lock || typeof lock.sessionToken !== 'string' || !lock.sessionToken) {
    fail('NO_LOCK', 'lock.json에서 sessionToken을 읽지 못했습니다.');
  }
  return lock.sessionToken;
}

function currentEpoch(gameDir) {
  return gameEpochOf(sessionTokenOf(gameDir));
}

function freshAuthority(epoch, owner) {
  return {
    schemaVersion: 2,
    gameEpoch: epoch,
    activeOwnerSessionId: owner,
    adapterState: 'enabled',
    legacyMigrationCompleted: false,
    overfoldLease: null,
    hands: {},
    retiredAttempts: [],
    publishQueue: {},
    publishedSeals: {},
    deferred: {},
    noNewPlayTimePublishers: false,
    finalization: null,
  };
}

function assertSupported(auth) {
  if (!auth) return;
  if (!SUPPORTED_COACH_AUTHORITY_SCHEMAS.includes(auth.schemaVersion)) {
    fail('UNSUPPORTED_COACH_AUTHORITY', `schema ${auth.schemaVersion}은 지원하지 않습니다.`);
  }
}

function loadAuthorityFile(gameDir) {
  const file = authPath(gameDir);
  if (!fs.existsSync(file)) return null;
  const auth = revive(readJsonFile(file));
  assertSupported(auth);
  return auth;
}

function keyOf(handNo) {
  return String(handNo);
}

function coachPaths(gameDir, epoch, owner, handNo, generation, attempt) {
  const base = path.join(
    gameDir,
    `.coach-${epoch.slice(0, 12)}-${owner}-h${handNo}-g${generation}-a${attempt}`,
  );
  return {
    exactResultPath: `${base}.result.json`,
    exactEnvelopePath: `${base}.envelope.json`,
  };
}

function migrationEnvelopePath(gameDir, epoch, handNo, digest) {
  return path.join(
    gameDir,
    `.coach-${epoch.slice(0, 12)}-migration-h${handNo}-${digest.slice(0, 12)}.envelope.json`,
  );
}

function nextGeneration(auth, handNo) {
  const live = auth.hands[keyOf(handNo)]?.generation ?? 0;
  let retired = 0;
  for (const row of [...auth.retiredAttempts, ...(auth.withheldPublications ?? [])]) {
    if (row.handNo === handNo && row.generation > retired) retired = row.generation;
  }
  const queued = auth.publishQueue[keyOf(handNo)]?.generation ?? 0;
  return Math.max(live, retired, queued) + 1;
}

function retireActive(auth, handNo, fields) {
  const hand = auth.hands[keyOf(handNo)];
  if (!hand) return;
  const retired = {
    ownerSessionId: hand.ownerSessionId,
    handNo,
    generation: hand.generation,
    attempt: hand.attempt,
    agentHandle: hand.agentHandle,
    resultState: fields.resultState,
    exactResultPath: hand.exactResultPath,
    exactEnvelopePath: hand.exactEnvelopePath,
    cleanupEligible: Boolean(fields.cleanupEligible),
    replacementGeneration: fields.replacementGeneration ?? null,
    cleanupState: fields.cleanupState ?? 'pending',
  };
  if (hand.spawnEvidence !== undefined) retired.spawnEvidence = hand.spawnEvidence;
  // #192 E3 f: acceptEvidence is supplied by the caller at accept time (unlike
  // spawnEvidence, which lives on the reserved hand itself), so it comes from `fields`.
  if (fields.acceptEvidence !== undefined) retired.acceptEvidence = fields.acceptEvidence;
  auth.retiredAttempts.push(retired);
  delete auth.hands[keyOf(handNo)];
}

function readStats(statsFile) {
  const json = readJsonFile(statsFile);
  const user = json.perPlayer?.user ?? {};
  return { sample: Number(user.sample) || 0, vpip: Number(user.vpip) || 0 };
}

function readSnapshot(snapshotFile) {
  try {
    return readJsonFile(snapshotFile);
  } catch {
    return null;
  }
}

function tupleOf(note) {
  return note;
}

function overfoldUsed(auth, snapshot) {
  const lease = auth.overfoldLease;
  if (lease && ['active', 'queued', 'spent'].includes(lease.state)) return true;
  for (const note of snapshot?.coach ?? []) {
    if (note.overfold === true) return true;
  }
  for (const item of Object.values(auth.publishQueue)) {
    if (item.overfold) return true;
  }
  for (const item of Object.values(auth.publishedSeals)) {
    if (item.overfold) return true;
  }
  return false;
}

function overfoldEligible(stats) {
  return stats.sample >= 12 && stats.vpip < 0.12;
}

function matchingCaller(hand, owner, generation) {
  return Boolean(
    hand
    && hand.ownerSessionId === owner
    && (generation == null || hand.generation === generation),
  );
}

function assertExactFile(gameDir, filePath) {
  const root = `${path.resolve(gameDir)}${path.sep}`;
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(root)) fail('UNSAFE_PATH', `${filePath}가 gameDir 밖입니다.`);
  let st;
  try {
    st = fs.lstatSync(resolved);
  } catch {
    fail('MISSING_PATH', `${filePath}를 읽을 수 없습니다.`);
  }
  if (st.isSymbolicLink()) fail('SYMLINK_PATH');
  if (!st.isFile()) fail('NOT_FILE');
  if (st.nlink !== 1) fail('MULTI_LINK_PATH');
}

function peekCoachResult(gameDir, hand, handNo) {
  try {
    assertExactFile(gameDir, hand.exactResultPath);
  } catch (error) {
    if (error instanceof CoachError) {
      return { ok: false, code: error.code === 'MISSING_PATH' ? 'NO_RESULT' : error.code };
    }
    throw error;
  }
  const raw = fs.readFileSync(hand.exactResultPath, 'utf8');
  return validateCoachOutput(raw, handNo);
}

function occupiedReject(auth, handNo, owner, generation, code) {
  const key = keyOf(handNo);
  const item = auth.publishQueue[key] ?? auth.publishedSeals[key];
  const hand = auth.hands[key];
  const matching = matchingCaller(hand, owner, generation) && generation != null;
  if (item?.overfold) {
    auth.overfoldLease = {
      handNo,
      generation: item.generation ?? auth.overfoldLease?.generation ?? 0,
      ownerSessionId: item.sourceOwnerSessionId ?? 'seal',
      state: auth.publishQueue[key] ? 'queued' : 'spent',
      queueId: item.queueId,
    };
  } else if (matching && auth.overfoldLease?.handNo === handNo && auth.overfoldLease.state === 'active') {
    auth.overfoldLease = null;
  }
  if (matching) {
    retireActive(auth, handNo, { resultState: 'discarded', cleanupEligible: true });
  }
  return { ok: false, code };
}

function writeEnvelope(filePath, envelope) {
  writeJsonAtomic(filePath, envelope);
}

function coachEnvelope(tuple, proof, authority) {
  return {
    coach: [proofBearingCoachNote(tuple, proof)],
    coachAuthority: authority,
  };
}

function queueItem({
  queueId, epoch, handNo, generation, owner, attempt, noteKind, exactEnvelopePath, digest, proofId, overfold,
}) {
  return {
    queueId,
    gameEpoch: epoch,
    handNo,
    generation,
    sourceOwnerSessionId: owner,
    sourceAttempt: attempt,
    noteKind,
    exactEnvelopePath,
    payloadSha256: digest,
    publicProofId: proofId,
    publicationState: 'pending',
    overfold: Boolean(overfold),
  };
}

function insertReservation(auth, {
  gameDir, epoch, owner, handNo, attempt, deadlineMs, now, spawnEvidence = false,
}) {
  const generation = nextGeneration(auth, handNo);
  const paths = coachPaths(gameDir, epoch, owner, handNo, generation, attempt);
  const hand = {
    generation,
    attempt,
    ownerSessionId: owner,
    agentHandle: null,
    startedMono: now,
    deadlineMono: now + BigInt(deadlineMs) * 1_000_000n,
    status: 'reserved',
    resultState: 'unread',
    exactResultPath: paths.exactResultPath,
    exactEnvelopePath: paths.exactEnvelopePath,
    cleanupEligible: false,
    replacementGeneration: null,
  };
  if (spawnEvidence) hand.spawnEvidence = 1;
  auth.hands[keyOf(handNo)] = hand;
  return {
    handNo,
    generation,
    attempt,
    exactResultPath: paths.exactResultPath,
    exactEnvelopePath: paths.exactEnvelopePath,
    overfoldReserved: false,
  };
}

function validLegacyNote(note) {
  if (!note || !Number.isInteger(note.handNo) || typeof note.text !== 'string' || !note.text.trim()) {
    return false;
  }
  if (note.overfold !== undefined && note.overfold !== true && note.overfold !== false) return false;
  if (note.unavailable !== undefined && note.unavailable !== true && note.unavailable !== false) {
    return false;
  }
  return true;
}

function migrateLocked(gameDir, auth, snapshotFile) {
  if (auth.legacyMigrationCompleted) return auth;
  const snapshot = readSnapshot(snapshotFile) ?? { coach: [] };
  const epoch = auth.gameEpoch;
  for (const note of snapshot.coach ?? []) {
    const key = keyOf(note.handNo);
    if (auth.publishQueue[key] || auth.publishedSeals[key]) continue;
    if (!validLegacyNote(note)) continue;
    const tuple = tupleOf(note);
    const digest = payloadSha256(tuple);
    const queueId = `${epoch}:migration:${note.handNo}:${digest}`;
    const proof = { id: publicProofId(queueId), payloadSha256: digest };
    if (publishBodyByteLength(tuple, proof) > MAX_PUBLISH_BODY_BYTES) continue;
    const envPath = migrationEnvelopePath(gameDir, epoch, note.handNo, digest);
    const envelope = coachEnvelope(tuple, proof, {
      expectedGameEpoch: epoch,
      queueId,
      handNo: note.handNo,
      generation: 0,
      exactEnvelopePath: envPath,
      payloadSha256: digest,
    });
    if (fs.existsSync(envPath)) {
      let existing;
      try { existing = JSON.parse(fs.readFileSync(envPath, 'utf8')); }
      catch { existing = null; }
      if (existing?.coachAuthority?.payloadSha256 !== digest) {
        writeEnvelope(envPath, envelope);
      }
    } else {
      writeEnvelope(envPath, envelope);
    }
    auth.publishQueue[key] = queueItem({
      queueId,
      epoch,
      handNo: note.handNo,
      generation: 0,
      owner: 'migration',
      attempt: 0,
      noteKind: tuple.unavailable ? 'unavailable' : 'coach',
      exactEnvelopePath: envPath,
      digest,
      proofId: proof.id,
      overfold: tuple.overfold,
    });
    if (tuple.overfold) {
      auth.overfoldLease = {
        handNo: note.handNo,
        generation: 0,
        ownerSessionId: 'migration',
        state: 'queued',
        queueId,
      };
    }
  }
  auth.legacyMigrationCompleted = true;
  return auth;
}

function reconcileLocked(auth, snapshotFile) {
  const snapshot = readSnapshot(snapshotFile);
  if (!snapshot) return { reconciled: [] };
  const reconciled = [];
  for (const [key, item] of Object.entries(auth.publishQueue)) {
    const note = (snapshot.coach ?? []).find((entry) => entry.handNo === item.handNo);
    if (!note?.coachProof) continue;
    const recomputed = payloadSha256(tupleOf(note));
    if (recomputed !== item.payloadSha256) continue;
    if (note.coachProof.payloadSha256 !== item.payloadSha256) continue;
    if (note.coachProof.id !== item.publicProofId) continue;
    auth.publishedSeals[key] = {
      queueId: item.queueId,
      handNo: item.handNo,
      noteKind: item.noteKind,
      payloadSha256: item.payloadSha256,
      publicProofId: item.publicProofId,
      overfold: Boolean(item.overfold),
      publishedAtRevision: snapshot.revision ?? null,
    };
    delete auth.publishQueue[key];
    if (auth.overfoldLease?.queueId === item.queueId) auth.overfoldLease.state = 'spent';
    for (const row of auth.retiredAttempts) {
      if (row.exactEnvelopePath === item.exactEnvelopePath) row.cleanupEligible = true;
    }
    reconciled.push(item.handNo);
  }
  return { reconciled };
}

function completenessOf(auth, sample) {
  const publishedSealHandNos = Object.keys(auth?.publishedSeals ?? {}).map(Number).sort((a, b) => a - b);
  const pendingItems = Object.values(auth?.publishQueue ?? {});
  const publishQueueHandNos = pendingItems.map((item) => item.handNo).sort((a, b) => a - b);
  const pending = pendingItems
    .map((item) => ({ handNo: item.handNo, noteKind: item.noteKind }))
    .sort((a, b) => a.handNo - b.handNo);
  const unionSet = new Set([...publishedSealHandNos, ...publishQueueHandNos]);
  const expected = Array.from({ length: sample }, (_, i) => i + 1);
  const missing = expected.filter((handNo) => !unionSet.has(handNo));
  const extra = [...unionSet].filter((handNo) => handNo < 1 || handNo > sample);
  const disjoint = publishedSealHandNos.every((handNo) => !publishQueueHandNos.includes(handNo));
  const covers = missing.length === 0 && extra.length === 0;
  const ok = disjoint && covers && sample >= 0;
  const reviewGateOpen = ok && auth?.finalization?.status === 'SEALED';
  return {
    ok,
    disjoint,
    covers,
    union: [...unionSet].sort((a, b) => a - b),
    publishedSealHandNos,
    publishQueueHandNos,
    pending,
    missing,
    uiVisibilityClaimed: ok && pending.length === 0,
    reviewGateOpen,
    reviewDisclosure: pending,
  };
}

function validateCoachOutput(raw, handNo) {
  let note;
  try {
    note = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'INVALID_COACH_OUTPUT', reason: 'malformed' };
  }
  if (!note || typeof note !== 'object' || Array.isArray(note)) {
    return { ok: false, code: 'INVALID_COACH_OUTPUT', reason: 'not-object' };
  }
  if (note.handNo !== handNo) {
    return { ok: false, code: 'INVALID_COACH_OUTPUT', reason: 'wrong-hand' };
  }
  if (typeof note.text !== 'string' || !note.text.trim()) {
    return { ok: false, code: 'INVALID_COACH_OUTPUT', reason: 'empty' };
  }
  if (note.overfold !== undefined && note.overfold !== true) {
    return { ok: false, code: 'INVALID_COACH_OUTPUT', reason: 'overfold' };
  }
  if (note.unavailable !== undefined && note.unavailable !== true) {
    return { ok: false, code: 'INVALID_COACH_OUTPUT', reason: 'unavailable' };
  }
  const allowed = new Set(['handNo', 'text', 'overfold', 'unavailable', 'decisions']);
  for (const field of Object.keys(note)) {
    if (!allowed.has(field)) {
      return { ok: false, code: 'INVALID_COACH_OUTPUT', reason: 'extra-field' };
    }
  }
  if (note.decisions !== undefined) {
    const reason = validateCoachDecisions(note.decisions, handNo);
    if (reason) return { ok: false, code: 'INVALID_COACH_OUTPUT', reason };
  }
  return { ok: true, note };
}

function migratableLegacyNote(note) {
  if (!validLegacyNote(note)) return false;
  const tuple = tupleOf(note);
  const digest = payloadSha256(tuple);
  const proof = { id: publicProofId('x'), payloadSha256: digest };
  return publishBodyByteLength(tuple, proof) <= MAX_PUBLISH_BODY_BYTES;
}

function snapshotOccupies(snapshotFile, handNo) {
  const snapshot = snapshotFile ? readSnapshot(snapshotFile) : null;
  const note = (snapshot?.coach ?? []).find((entry) => entry.handNo === handNo);
  return Boolean(note && migratableLegacyNote(note));
}

const TRACE_FILE = '.coach-adapter-trace.jsonl';

// #216: the trace is a derived audit mirror of the authority file. A torn last line (a
// crash mid-append) is isolated by a newline before the next row, never parsed as data.
function appendTrace(gameDir, row) {
  const file = path.join(gameDir, TRACE_FILE);
  let prefix = '';
  try {
    const size = fs.statSync(file).size;
    if (size > 0) {
      const fd = fs.openSync(file, 'r');
      try {
        const last = Buffer.alloc(1);
        fs.readSync(fd, last, 0, 1, size - 1);
        if (last[0] !== 0x0a) prefix = '\n';
      } finally { fs.closeSync(fd); }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  fs.appendFileSync(file, `${prefix}${JSON.stringify(row)}\n`);
}

function traceAuditIds(gameDir) {
  let text;
  try {
    text = fs.readFileSync(path.join(gameDir, TRACE_FILE), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return new Set();
    throw error;
  }
  const ids = new Set();
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (typeof row?.auditId === 'string') ids.add(row.auditId);
    } catch { /* torn or foreign line: not an audit row */ }
  }
  return ids;
}

function sealUnavailable(auth, {
  gameDir, epoch, owner, handNo, generation, reason, snapshotFile, replaceDeferred = false,
}) {
  const key = keyOf(handNo);
  if (auth.deferred?.[key]) {
    if (!replaceDeferred) return { ok: false, code: 'HAND_DEFERRED' };
    delete auth.deferred[key];
  }
  if (auth.publishQueue[key]) return occupiedReject(auth, handNo, owner, generation, 'QUEUE_ALREADY_SEALED');
  if (auth.publishedSeals[key]) return occupiedReject(auth, handNo, owner, generation, 'HAND_ALREADY_PUBLISHED');
  if (generation == null && snapshotOccupies(snapshotFile, handNo)) {
    return { ok: false, code: 'HAND_SNAPSHOT_OCCUPIED' };
  }
  const hand = auth.hands[key];
  const retired = [...(auth.retiredAttempts ?? [])].reverse().find((entry) => (
    entry.handNo === handNo
    && entry.ownerSessionId === owner
    && (generation == null || entry.generation === generation)
  ));
  let gen = generation;
  let attempt = hand?.attempt ?? retired?.attempt ?? 0;
  let envPath;
  if (gen == null) {
    if (hand) fail('GENERATION_REQUIRED');
    gen = nextGeneration(auth, handNo);
    envPath = coachPaths(gameDir, epoch, owner, handNo, gen, 0).exactEnvelopePath;
  } else if (matchingCaller(hand, owner, gen)) {
    envPath = hand.exactEnvelopePath;
    attempt = hand.attempt;
  } else if (retired && retired.generation === gen) {
    envPath = retired.exactEnvelopePath;
    attempt = retired.attempt;
  } else {
    fail('STALE_GENERATION');
  }
  const tuple = {
    handNo,
    text: UNAVAILABLE_TEXT,
    unavailable: true,
  };
  const digest = payloadSha256(tuple);
  const queueId = `${epoch}:${handNo}:${gen}:${digest}`;
  const proof = { id: publicProofId(queueId), payloadSha256: digest };
  writeEnvelope(envPath, coachEnvelope(tuple, proof, {
    expectedGameEpoch: epoch,
    queueId,
    handNo,
    generation: gen,
    exactEnvelopePath: envPath,
    payloadSha256: digest,
    reason,
  }));
  auth.publishQueue[key] = queueItem({
    queueId,
    epoch,
    handNo,
    generation: gen,
    owner,
    attempt,
    noteKind: 'unavailable',
    exactEnvelopePath: envPath,
    digest,
    proofId: proof.id,
    overfold: false,
  });
  if (auth.overfoldLease?.handNo === handNo && auth.overfoldLease.state === 'active') {
    auth.overfoldLease = null;
  }
  if (hand) retireActive(auth, handNo, { resultState: 'discarded', cleanupEligible: false });
  return { ok: true, queueId, noteKind: 'unavailable' };
}

const WATCH_ACCEPT_PUBLISH_REFUSED = 'watch-accept --publish는 지원하지 않습니다. 코치 노트는 루프의 게시 관문만 게시합니다.';

// #292: why a queued note may be withheld. The publisher's own judgment of the note against
// the rule the relay applies (assertHostText) refused it, or (#310) the claim rule a fresh
// note is held to (coachingClaimAllowed) refuses its text; nothing else (a relay answer, a
// network failure, an unreadable record) withholds one.
const WITHHOLD_REASONS = new Set(['FORBIDDEN_LITERAL', 'REFERENCE_AUTHORITY_CLAIM']);

// #292: a note accepted under an earlier rule and not yet published can be refused by the
// current one, and resending it forever would hold every later publication. Withholding moves
// it out of the queue for good, with its identity kept as evidence and its envelope left on
// disk, and queues the hand's unavailable note in its place (the text every unavailable note
// carries, so the hand shows nothing a withheld note would). A recorded attempt of the note is
// copied, byte for byte, beside it before the publisher may remove it as stale. A note the
// snapshot already proves published is sealed instead; a queue that no longer holds the exact
// item named, a recorded attempt that is not the one named, or one that carries more than this
// note, is left alone. Idempotent: the same queueId again answers with what was done the first
// time.
function withholdLocked(auth, {
  gameDir, epoch, handNo, queueId, payloadSha256: digest, exactEnvelopePath: namedEnvelope, reason, snapshotFile,
  attemptBodySha256 = null,
}) {
  const key = keyOf(handNo);
  const prior = (auth.withheldPublications ?? []).find((row) => row.queueId === queueId);
  if (prior) {
    if (prior.handNo !== handNo || prior.payloadSha256 !== digest || prior.exactEnvelopePath !== namedEnvelope) {
      fail('WITHHOLD_TARGET_CHANGED');
    }
    return { ok: true, outcome: 'already-withheld', replacementQueueId: prior.replacementQueueId };
  }
  // Whether the note was already published is read from the snapshot. One that exists but
  // cannot be read proves nothing either way, so nothing is withheld on it. One that does not
  // exist holds no note the relay could show.
  if (fs.existsSync(snapshotFile) && !readSnapshot(snapshotFile)) {
    fail('WITHHOLD_SNAPSHOT_UNREADABLE', 'ui-snapshot을 읽지 못해 게시 여부를 확인할 수 없습니다.');
  }
  reconcileLocked(auth, snapshotFile);
  if (auth.publishedSeals[key]?.queueId === queueId) return { ok: true, outcome: 'published' };
  const item = auth.publishQueue[key];
  if (!item || item.queueId !== queueId || item.payloadSha256 !== digest || item.handNo !== handNo
    || item.exactEnvelopePath !== namedEnvelope) {
    fail('WITHHOLD_TARGET_CHANGED', `핸드 ${handNo} 큐 항목이 보류 대상과 다릅니다.`);
  }
  if (item.noteKind !== 'coach') fail('WITHHOLD_NOT_ALLOWED', `핸드 ${handNo} 큐 항목은 보류 대상이 아닙니다.`);
  // The recorded attempt is read under the lock the publisher sends it under, so the one kept is
  // the one it would send. Whatever way the withholding was asked for, a record of this item is
  // kept before the publisher may remove it as stale, and only a record that carries this note
  // alone, bound to this item, may be: one with anything else in it is left as it is, and so is
  // the queue. A record of another item is not this withholding's.
  let read;
  try {
    read = readRecordedAttempt(gameDir);
  } catch {
    fail('WITHHOLD_TARGET_CHANGED', '기록된 게시 시도를 안전하게 읽지 못했습니다.');
  }
  let record = null;
  try { record = read.absent ? null : JSON.parse(read.raw); } catch { record = null; }
  const bodySha256 = record ? createHash('sha256').update(JSON.stringify(record.body ?? null)).digest('hex') : null;
  const ofThisItem = record?.coachAuthority?.queueId === queueId;
  if (attemptBodySha256 !== null && (!ofThisItem || bodySha256 !== attemptBodySha256)) {
    fail('WITHHOLD_TARGET_CHANGED', '기록된 게시 시도가 보류 대상과 다릅니다.');
  }
  let attempt = null;
  if (ofThisItem) {
    if (!isCoachOnlyAttempt(record) || !isBoundCoachNote(record.body.coach[0], record.coachAuthority)) {
      fail('WITHHOLD_NOT_ALLOWED', '코치 노트 말고 다른 것도 실은 기록이라 보류하지 않습니다.');
    }
    if (record.expectedGameEpoch !== epoch || record.coachAuthority.payloadSha256 !== digest
      || record.coachAuthority.handNo !== handNo || record.coachAuthority.exactEnvelopePath !== namedEnvelope) {
      fail('WITHHOLD_TARGET_CHANGED', '기록된 게시 시도가 보류 대상과 다릅니다.');
    }
    const evidencePath = path.join(gameDir, `.coach-${epoch.slice(0, 12)}-withheld-h${handNo}-g${item.generation}.attempt.json`);
    writeJsonAtomic(evidencePath, { raw: read.raw });
    attempt = {
      attemptPublishId: record.body?.publishId ?? null,
      attemptBodySha256: bodySha256,
      attemptEvidencePath: evidencePath,
      attemptRecordSha256: createHash('sha256').update(read.raw).digest('hex'),
    };
  }
  const generation = nextGeneration(auth, handNo);
  const exactEnvelopePath = coachPaths(gameDir, epoch, 'withheld', handNo, generation, 0).exactEnvelopePath;
  // An overfold note keeps its claim: the hand's single overfold note is spent either way, and
  // the relay keeps an overfold mark a snapshot already holds for the hand (a legacy note).
  const tuple = { handNo, text: UNAVAILABLE_TEXT, unavailable: true, ...(item.overfold ? { overfold: true } : {}) };
  const replacementDigest = payloadSha256(tuple);
  const replacementQueueId = `${epoch}:${handNo}:${generation}:${replacementDigest}`;
  const proof = { id: publicProofId(replacementQueueId), payloadSha256: replacementDigest };
  // The envelope first: a stop before the authority write leaves the queue as it was, and the
  // next attempt writes the same file again.
  writeEnvelope(exactEnvelopePath, coachEnvelope(tuple, proof, {
    expectedGameEpoch: epoch,
    queueId: replacementQueueId,
    handNo,
    generation,
    exactEnvelopePath,
    payloadSha256: replacementDigest,
    reason: `withheld:${reason}`,
  }));
  auth.withheldPublications = [...(auth.withheldPublications ?? []), {
    queueId,
    handNo,
    generation: item.generation,
    sourceOwnerSessionId: item.sourceOwnerSessionId,
    sourceAttempt: item.sourceAttempt,
    noteKind: item.noteKind,
    exactEnvelopePath: item.exactEnvelopePath,
    payloadSha256: item.payloadSha256,
    publicProofId: item.publicProofId,
    overfold: Boolean(item.overfold),
    reason,
    replacementQueueId,
    ...(attempt ?? {}),
  }];
  auth.publishQueue[key] = queueItem({
    queueId: replacementQueueId,
    epoch,
    handNo,
    generation,
    owner: item.sourceOwnerSessionId,
    attempt: item.sourceAttempt,
    noteKind: 'unavailable',
    exactEnvelopePath,
    digest: replacementDigest,
    proofId: proof.id,
    overfold: item.overfold,
  });
  if (auth.overfoldLease?.queueId === queueId) auth.overfoldLease.queueId = replacementQueueId;
  return { ok: true, outcome: 'withheld', replacementQueueId, exactEnvelopePath };
}

export function createCoachControl(deps = {}) {
  const nowNs = deps.now ?? (() => process.hrtime.bigint());
  const writeAuthority = deps.writeAuthority ?? writeJsonAtomic;
  const lockTimeoutMs = deps.lockTimeoutMs ?? 20_000;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  // #214/#216 seams. Production: real append, kill(0), ps/PowerShell start time, lsof scan.
  const appendTraceRow = deps.appendTrace ?? appendTrace;
  const processAlive = deps.processAlive ?? defaultProcessAlive;
  const startTimeOf = deps.processStartTime ?? defaultProcessStartTime;
  const ownedStartTimeOf = deps.ownedProcessStartTime ?? defaultOwnedProcessStartTime;
  const coachStartTimeOf = deps.coachProcessStartTime ?? defaultCoachProcessStartTime;
  const scanRuntimeProcesses = deps.scanRuntimeProcesses
    ?? (() => scanCoachRuntimeProcesses({ lsofPath: DEFAULT_LSOF }));
  const wallClock = deps.wallClock ?? (() => new Date());
  const platform = deps.platform ?? process.platform;

  // #216: the authority file is canonical. Trace rows are committed into `traceOutbox`
  // with the state change they describe (one atomic authority write), appended after the
  // commit, and removed from the outbox by the next persisting operation once the trace
  // holds their `auditId`. An append failure never fails the committed operation.
  function flushTraceOutbox(gameDir, auth) {
    const pending = Array.isArray(auth.traceOutbox) ? auth.traceOutbox : [];
    if (pending.length === 0) return;
    let present;
    try { present = traceAuditIds(gameDir); } catch { return; }
    // In order: already mirrored rows leave the outbox; after the first failed append the
    // rest wait too, so the trace never records them out of order.
    const remaining = [];
    let failed = false;
    for (const entry of pending) {
      if (present.has(entry?.auditId)) continue;
      if (!failed) {
        try { appendTraceRow(gameDir, entry); continue; } catch { failed = true; }
      }
      remaining.push(entry);
    }
    if (remaining.length > 0) auth.traceOutbox = remaining;
    else delete auth.traceOutbox;
  }

  function persist(gameDir, auth, { trace = null } = {}) {
    flushTraceOutbox(gameDir, auth);
    // FIFO: while an earlier row still waits, the new one waits behind it.
    const blocked = (auth.traceOutbox ?? []).length > 0;
    if (trace) auth.traceOutbox = [...(auth.traceOutbox ?? []), trace];
    writeAuthority(authPath(gameDir), dehydrate(auth));
    if (!trace) return null;
    if (blocked) return 'pending';
    try {
      appendTraceRow(gameDir, trace);
      return 'recorded';
    } catch {
      return 'pending';
    }
  }

  function loadOrInit(gameDir, owner) {
    const epoch = currentEpoch(gameDir);
    const existing = loadAuthorityFile(gameDir);
    if (!existing) return { epoch, auth: freshAuthority(epoch, owner) };
    if (existing.gameEpoch !== epoch) fail('STALE_GAME_EPOCH');
    return { epoch, auth: existing };
  }

  function requireAuth(gameDir, { owner, requireActiveOwner = true } = {}) {
    const epoch = currentEpoch(gameDir);
    const auth = loadAuthorityFile(gameDir);
    if (!auth) fail('NO_AUTHORITY');
    if (auth.gameEpoch !== epoch) fail('STALE_GAME_EPOCH');
    if (requireActiveOwner && owner && auth.activeOwnerSessionId !== owner) fail('STALE_OWNER');
    return { epoch, auth };
  }

  function withLock(gameDir, fn) {
    return withNamedLock(gameDir, LOCK_NAME, fn, { timeoutMs: lockTimeoutMs });
  }

  function loadAuthority(gameDir) {
    return loadAuthorityFile(gameDir);
  }

  function completeness(gameDir, sample) {
    return completenessOf(loadAuthority(gameDir), sample);
  }

  async function beginOwner({ gameDir, owner, completed, statsFile, snapshotFile, spawnEvidence = false }) {
    return withLock(gameDir, () => {
      const { epoch, auth } = loadOrInit(gameDir, owner);
      migrateLocked(gameDir, auth, snapshotFile);
      reconcileLocked(auth, snapshotFile);
      auth.activeOwnerSessionId = owner;
      const descriptors = [];
      const sealedSkipped = [];
      const leaseHand = auth.overfoldLease?.state === 'active' ? auth.overfoldLease.handNo : null;
      for (let handNo = 1; handNo <= completed; handNo += 1) {
        const key = keyOf(handNo);
        if (auth.publishedSeals[key] || auth.publishQueue[key] || auth.deferred?.[key]) {
          sealedSkipped.push(handNo);
          continue;
        }
        const prior = auth.hands[key];
        const transfer = leaseHand === handNo;
        if (prior && (
          prior.status === 'reserved'
          || prior.status === 'running'
          || (prior.status === 'terminal' && prior.resultState === 'unread')
        )) {
          retireActive(auth, handNo, {
            resultState: 'discarded',
            cleanupEligible: true,
            replacementGeneration: nextGeneration(auth, handNo),
          });
        }
        const descriptor = insertReservation(auth, {
          gameDir,
          epoch,
          owner,
          handNo,
          attempt: 1,
          deadlineMs: DEFAULT_ATTEMPT_MS,
          now: nowNs(),
          spawnEvidence,
        });
        if (transfer) {
          descriptor.overfoldReserved = true;
          auth.overfoldLease = {
            ...auth.overfoldLease,
            handNo,
            generation: descriptor.generation,
            ownerSessionId: owner,
          };
        }
        descriptors.push(descriptor);
      }
      const stats = readStats(statsFile);
      const snapshot = readSnapshot(snapshotFile);
      if (overfoldEligible(stats) && !overfoldUsed(auth, snapshot)) {
        const fresh = descriptors.find((row) => !row.overfoldReserved);
        if (fresh) {
          auth.overfoldLease = {
            handNo: fresh.handNo,
            generation: fresh.generation,
            ownerSessionId: owner,
            state: 'active',
            queueId: null,
          };
          fresh.overfoldReserved = true;
        }
      }
      if (auth.adapterState === 'disabled' || auth.adapterState === 'unavailable') {
        const unavailableSealed = [];
        for (const descriptor of descriptors) {
          const result = sealUnavailable(auth, {
            gameDir,
            epoch,
            owner,
            handNo: descriptor.handNo,
            generation: descriptor.generation,
            reason: 'adapter-disabled',
            snapshotFile,
          });
          if (result.ok) unavailableSealed.push(descriptor.handNo);
        }
        persist(gameDir, auth);
        return {
          ok: true,
          owner,
          descriptors: [],
          sealedSkipped,
          unavailableSealed,
          adapterState: auth.adapterState,
        };
      }
      persist(gameDir, auth);
      return { ok: true, owner, descriptors, sealedSkipped };
    });
  }

  async function reserve({
    gameDir, owner, handNo, attempt = 1, deadlineMs = DEFAULT_ATTEMPT_MS,
    considerOverfold = false, statsFile, snapshotFile, spawnEvidence = false,
  }) {
    return withLock(gameDir, () => {
      const { epoch, auth } = loadOrInit(gameDir, owner);
      if (auth.activeOwnerSessionId !== owner) fail('STALE_OWNER');
      if (auth.adapterState === 'disabled' || auth.adapterState === 'unavailable') {
        return { ok: false, code: 'ADAPTER_DISABLED' };
      }
      const key = keyOf(handNo);
      if (auth.publishQueue[key]) return { ok: false, code: 'QUEUE_ALREADY_SEALED' };
      if (auth.publishedSeals[key]) return { ok: false, code: 'HAND_ALREADY_PUBLISHED' };
      const prior = auth.hands[key];
      if (prior) {
        retireActive(auth, handNo, {
          resultState: 'discarded',
          cleanupEligible: false,
          replacementGeneration: nextGeneration(auth, handNo),
        });
      }
      const descriptor = insertReservation(auth, {
        gameDir, epoch, owner, handNo, attempt, deadlineMs, now: nowNs(), spawnEvidence,
      });
      if (considerOverfold) {
        const stats = readStats(statsFile);
        const snapshot = readSnapshot(snapshotFile);
        const transfer = auth.overfoldLease?.state === 'active' && auth.overfoldLease.handNo === handNo;
        if (transfer) {
          auth.overfoldLease = {
            ...auth.overfoldLease,
            generation: descriptor.generation,
            ownerSessionId: owner,
          };
          descriptor.overfoldReserved = true;
        } else if (overfoldEligible(stats) && !overfoldUsed(auth, snapshot)) {
          auth.overfoldLease = {
            handNo,
            generation: descriptor.generation,
            ownerSessionId: owner,
            state: 'active',
            queueId: null,
          };
          descriptor.overfoldReserved = true;
        }
      }
      persist(gameDir, auth);
      return { ok: true, ...descriptor };
    });
  }

  async function bindHandle({ gameDir, owner, handNo, generation, handle }) {
    return withLock(gameDir, () => {
      const { auth } = requireAuth(gameDir, { owner });
      const hand = auth.hands[keyOf(handNo)];
      if (!matchingCaller(hand, owner, generation)) {
        return { ok: false, code: 'SUPERSEDED', discard: true };
      }
      hand.agentHandle = handle;
      hand.status = 'running';
      const audit = persist(gameDir, auth, { trace: {
        auditId: randomUUID(), gameEpoch: auth.gameEpoch, ownerSessionId: owner, operation: 'bind-handle',
        handNo, generation, handle, outcome: 'ok',
      } });
      return { ok: true, audit };
    });
  }

  async function accept({
    gameDir, owner, handNo, generation, forbiddenLiterals = [], acceptEvidence,
  }) {
    return withLock(gameDir, () => {
      const { epoch, auth } = requireAuth(gameDir, { owner });
      // #192 E3 f: an accept can optionally carry the caller's own close evidence
      // (`closed-child` — the result was read only after the child's own close was
      // observed — or `no-spawn` — no child exists for this generation at all). Any
      // other non-undefined value is a caller bug, not a runtime state to tolerate.
      if (
        acceptEvidence !== undefined
        && acceptEvidence !== 'closed-child'
        && acceptEvidence !== 'no-spawn'
      ) {
        fail('USAGE', `알 수 없는 acceptEvidence: ${acceptEvidence}`);
      }
      const key = keyOf(handNo);
      if (auth.publishQueue[key]) {
        const result = occupiedReject(auth, handNo, owner, generation, 'QUEUE_ALREADY_SEALED');
        persist(gameDir, auth);
        return result;
      }
      if (auth.publishedSeals[key]) {
        const result = occupiedReject(auth, handNo, owner, generation, 'HAND_ALREADY_PUBLISHED');
        persist(gameDir, auth);
        return result;
      }
      const hand = auth.hands[key];
      if (!matchingCaller(hand, owner, generation)) fail('STALE_GENERATION');
      const peeked = peekCoachResult(gameDir, hand, handNo);
      if (!peeked.ok) {
        if (peeked.code === 'INVALID_COACH_OUTPUT') return peeked;
        if (!(nowNs() < hand.deadlineMono)) {
          retireActive(auth, handNo, {
            resultState: 'discarded',
            cleanupEligible: false,
            cleanupState: 'pending',
          });
          persist(gameDir, auth);
          return { ok: false, code: 'ATTEMPT_TIMEOUT' };
        }
        fail('MISSING_PATH', `${hand.exactResultPath}를 읽을 수 없습니다.`);
      }
      const parsed = peeked;
      const noteStrings = coachNoteStrings(parsed.note);
      for (const lit of forbiddenLiterals) {
        if (lit && noteStrings.some((value) => value.includes(lit))) {
          return { ok: false, code: 'INVALID_COACH_OUTPUT', reason: 'forbidden-literal' };
        }
      }
      const tuple = tupleOf(parsed.note);
      const digest = payloadSha256(tuple);
      const queueId = `${epoch}:${handNo}:${generation}:${digest}`;
      const proof = { id: publicProofId(queueId), payloadSha256: digest };
      if (publishBodyByteLength(tuple, proof) > MAX_PUBLISH_BODY_BYTES) {
        return { ok: false, code: 'INVALID_COACH_OUTPUT', reason: 'oversize' };
      }
      const envelope = coachEnvelope(tuple, proof, {
        expectedGameEpoch: epoch,
        queueId,
        handNo,
        generation,
        exactEnvelopePath: hand.exactEnvelopePath,
        payloadSha256: digest,
      });
      writeEnvelope(hand.exactEnvelopePath, envelope);
      assertExactFile(gameDir, hand.exactEnvelopePath);
      auth.publishQueue[key] = queueItem({
        queueId,
        epoch,
        handNo,
        generation,
        owner,
        attempt: hand.attempt,
        noteKind: tuple.unavailable ? 'unavailable' : 'coach',
        exactEnvelopePath: hand.exactEnvelopePath,
        digest,
        proofId: proof.id,
        overfold: tuple.overfold,
      });
      if (tuple.overfold) {
        auth.overfoldLease = {
          handNo,
          generation,
          ownerSessionId: owner,
          state: 'queued',
          queueId,
        };
      } else if (auth.overfoldLease?.handNo === handNo && auth.overfoldLease.state === 'active') {
        auth.overfoldLease = null;
      }
      retireActive(auth, handNo, { resultState: 'consumed', cleanupEligible: false, acceptEvidence });
      if (auth.deferred) delete auth.deferred[key];
      persist(gameDir, auth);
      return { ok: true, queueId };
    });
  }

  // #310: accept only. Publishing a coach note is the loop's alone: its publish gate judges the
  // note against the participant-card and claim rules and withholds a refused one (#292), and a
  // publisher handed the envelope directly would skip all of that.
  async function watchAccept({
    gameDir, owner, handNo, generation, forbiddenLiterals = [], pollMs = 200, publish = false,
  }) {
    if (publish) fail('USAGE', WATCH_ACCEPT_PUBLISH_REFUSED);
    for (;;) {
      let out;
      try {
        out = await accept({ gameDir, owner, handNo, generation, forbiddenLiterals });
      } catch (error) {
        if (error instanceof CoachError && (error.code === 'MISSING_PATH' || error.code === 'NO_RESULT')) {
          out = { ok: false, code: 'NO_RESULT' };
        } else {
          throw error;
        }
      }
      if (out.ok) return out;
      if (out.code === 'NO_RESULT' || out.code === 'MISSING_PATH') {
        await sleep(pollMs);
        continue;
      }
      return out;
    }
  }

  async function completeUnavailable({
    gameDir, owner, handNo, generation, reason, snapshotFile, replaceDeferred = false,
  }) {
    return withLock(gameDir, () => {
      const { epoch, auth } = loadOrInit(gameDir, owner);
      if (auth.activeOwnerSessionId && auth.activeOwnerSessionId !== owner) fail('STALE_OWNER');
      if (snapshotFile) migrateLocked(gameDir, auth, snapshotFile);
      if (reason === 'gate0') auth.adapterState = 'unavailable';
      const result = sealUnavailable(auth, {
        gameDir, epoch, owner, handNo, generation, reason, snapshotFile, replaceDeferred,
      });
      persist(gameDir, auth);
      return result;
    });
  }

  async function withholdQueued({
    gameDir, handNo, queueId, payloadSha256: digest, exactEnvelopePath, reason, snapshotFile, attemptBodySha256 = null,
  }) {
    const sha = /^[0-9a-f]{64}$/;
    if (!Number.isSafeInteger(handNo) || handNo < 1 || typeof queueId !== 'string' || !queueId
      || !sha.test(digest ?? '') || typeof exactEnvelopePath !== 'string' || !exactEnvelopePath
      || !WITHHOLD_REASONS.has(reason) || !snapshotFile
      || (attemptBodySha256 !== null && !sha.test(attemptBodySha256))) {
      fail('USAGE', 'withhold-queued에는 --hand, --queue-id, --payload-sha256, --envelope-path, --reason, --snapshot-file이 필요합니다.');
    }
    return withLock(gameDir, () => {
      const { epoch, auth } = requireAuth(gameDir, { requireActiveOwner: false });
      const result = withholdLocked(auth, {
        gameDir, epoch, handNo, queueId, payloadSha256: digest, exactEnvelopePath, reason, snapshotFile, attemptBodySha256,
      });
      if (result.outcome !== 'already-withheld') persist(gameDir, auth);
      return result;
    });
  }

  async function reconcile({ gameDir, snapshotFile }) {
    return withLock(gameDir, () => {
      const existing = loadAuthorityFile(gameDir);
      if (!existing) return { ok: true, reconciled: [] };
      if (existing.gameEpoch !== currentEpoch(gameDir)) fail('STALE_GAME_EPOCH');
      const result = reconcileLocked(existing, snapshotFile);
      persist(gameDir, existing);
      return { ok: true, ...result };
    });
  }

  async function heartbeat({ gameDir, owner }) {
    return withLock(gameDir, () => {
      const { auth } = requireAuth(gameDir, { owner });
      const now = nowNs();
      const actions = [];
      for (const [key, hand] of Object.entries(auth.hands)) {
        if (hand.ownerSessionId !== owner) continue;
        if (auth.publishQueue[key] || auth.publishedSeals[key] || auth.deferred?.[key]) continue;
        if (!['reserved', 'running'].includes(hand.status)) continue;
        if (hand.resultState !== 'unread') continue;
        if (now < hand.deadlineMono) continue;
        const handNo = Number(key);
        const generation = hand.generation;
        const agentHandle = hand.agentHandle;
        const exactResultPath = hand.exactResultPath;
        const peeked = peekCoachResult(gameDir, hand, handNo);
        if (peeked.ok) {
          actions.push({
            handNo, action: 'result-ready', generation, agentHandle, exactResultPath,
          });
          continue;
        }
        retireActive(auth, handNo, {
          resultState: 'discarded',
          cleanupEligible: false,
          cleanupState: 'pending',
        });
        actions.push({
          handNo, action: 'timeout-fence', generation, agentHandle, exactResultPath,
        });
      }
      persist(gameDir, auth);
      return { ok: true, owner, actions };
    });
  }

  async function fence({ gameDir, owner, handNo, generation, reason }) {
    return withLock(gameDir, () => {
      const { auth } = requireAuth(gameDir, { owner });
      const hand = auth.hands[keyOf(handNo)];
      if (!matchingCaller(hand, owner, generation)) fail('STALE_GENERATION');
      retireActive(auth, handNo, {
        resultState: 'discarded',
        cleanupEligible: false,
        cleanupState: 'pending',
      });
      persist(gameDir, auth);
      return { ok: true, reason };
    });
  }

  async function defer({ gameDir, owner, handNo, generation, note }) {
    return withLock(gameDir, () => {
      const { auth } = requireAuth(gameDir, { owner });
      const key = keyOf(handNo);
      const hand = auth.hands[key];
      if (!matchingCaller(hand, owner, generation)) fail('STALE_GENERATION');
      if (!note || typeof note !== 'object' || Array.isArray(note)) fail('INVALID_COACH_OUTPUT');
      auth.deferred = auth.deferred ?? {};
      auth.deferred[key] = {
        note,
        generation,
        exactResultPath: hand.exactResultPath,
        exactEnvelopePath: hand.exactEnvelopePath,
      };
      persist(gameDir, auth);
      return { ok: true, deferred: true, handNo };
    });
  }

  async function adapterDisable({ gameDir, owner, reason }) {
    return withLock(gameDir, () => {
      const { auth } = requireAuth(gameDir, { owner });
      auth.adapterState = 'disabled';
      const audit = persist(gameDir, auth, { trace: {
        auditId: randomUUID(), gameEpoch: auth.gameEpoch, ownerSessionId: owner, operation: 'adapter-disable',
        outcome: 'disabled', reason,
      } });
      return { ok: true, adapterState: 'disabled', reason, audit };
    });
  }

  function reclaimableHandles(gameDir) {
    const auth = loadAuthorityFile(gameDir);
    if (!auth) return [];
    return (auth.retiredAttempts ?? []).filter((row) => (
      (row.ownerSessionId === auth.activeOwnerSessionId
        || (row.cleanupEligible && row.replacementGeneration != null))
      && (row.resultState === 'consumed' || row.resultState === 'discarded')
      && typeof row.agentHandle === 'string'
      && row.agentHandle.length > 0
      && !['released', 'termination_unconfirmed', 'release_failed'].includes(row.cleanupState)
    ));
  }

  // #192 O1/L1: `rowOwner` lets the caller (who must still be the current active owner —
  // `requireAuth` below already enforces that) reach a genuinely foreign retired row (its
  // own `ownerSessionId` differs from the caller and it is not `cleanupEligible`) for
  // manual operator recovery — e.g. a legacy row judgment g could not auto-recover on its
  // own. It is honoured only together with `operatorConfirmed === true`; the CLI itself
  // refuses `--row-owner` without `--operator-confirmed 1` before ever calling this.
  const RELEASE_METHOD = Object.freeze({
    IDENTITY_DEAD: 'identity', IDENTITY_REPLACED: 'identity', OWNER_RUNTIME_CLOSED: 'closure-receipt',
    CLOSED_CONFIRMED: 'sidecar', ACCEPT_EVIDENCE: 'row-stamp', NOT_SPAWNED: 'sidecar-absence',
    LEGACY_NO_RUNTIME_PROCESS: 'process-scan',
  });
  const rowFingerprint = (row) => JSON.stringify([
    row.ownerSessionId, row.handNo, row.generation, row.attempt, row.agentHandle ?? null,
    row.spawnEvidence ?? null, row.acceptEvidence ?? null, row.cleanupState,
  ]);
  const matchCleanupRow = (auth, { owner, handNo, generation, rowOwner, operatorConfirmed }) => (
    [...auth.retiredAttempts].reverse().find((entry) => (
      entry.handNo === handNo
      && (generation == null || entry.generation === generation)
      && (
        entry.ownerSessionId === owner
        || entry.cleanupEligible
        || (operatorConfirmed === true && rowOwner != null && entry.ownerSessionId === rowOwner)
      )
    ))
  );
  const readClosures = (gameDir) => {
    try {
      const closures = readJsonFile(path.join(gameDir, 'loop-state.json'))?.coachRuntimeClosures;
      return Array.isArray(closures) ? closures : null;
    } catch { return null; }
  };

  // #214: everything the writer can observe about one retired row. Identity probes and the
  // legacy scan run before the publish lock (identity death and replacement are monotonic);
  // the in-lock step re-reads the non-monotonic files and compares this fingerprint.
  async function observeReleaseRow(gameDir, auth, row, { scanLegacy }) {
    const reader = createCoachEvidenceReader({ root: gameDir });
    const sidecar = reader.readCoachSpawnSidecar(row.exactResultPath);
    const attributable = reader.coachEvidenceAttributable(row.exactResultPath);
    const tupleMismatch = sidecarTupleMismatch(sidecar, row, auth.gameEpoch);
    const ids = rowIdentities(row, tupleMismatch ? null : sidecar);
    const probe = (identity) => (identity ? observeRecordedIdentity(identity, {
      processAlive, startTimeOf, ownedStartTimeOf, coachStartTimeOf, platform,
    }) : null);
    const authorityState = probe(ids.authority);
    const sidecarState = ids.sidecar && (!ids.authority || ids.conflict) ? probe(ids.sidecar) : authorityState;
    const scan = scanLegacy && !ids.selected && legacyEligible(row, sidecar, attributable)
      ? await scanRuntimeProcesses() : null;
    return {
      fingerprint: rowFingerprint(row),
      sidecarKey: JSON.stringify([sidecar.phase, sidecar.data]),
      tupleMismatch, conflict: ids.conflict, hasIdentity: Boolean(ids.selected),
      identityStates: [authorityState, sidecarState].filter((state) => state !== null),
      selectedState: ids.selected ? (ids.authority ? authorityState : sidecarState) : null,
      scan,
    };
  }

  function codedFail(code, message) { fail(code, message); }

  // Decide a release under the publish lock. Returns the verification record or throws a
  // coded refusal; a refusal writes nothing.
  function verifyRelease(gameDir, auth, row, observed, { evidence, operatorConfirmed }) {
    const reader = createCoachEvidenceReader({ root: gameDir });
    const sidecar = reader.readCoachSpawnSidecar(row.exactResultPath);
    if (JSON.stringify([sidecar.phase, sidecar.data]) !== observed.sidecarKey) {
      codedFail('ROW_CHANGED', 'spawn sidecar가 검증 중에 바뀌었습니다. 다시 실행하세요.');
    }
    const attributable = reader.coachEvidenceAttributable(row.exactResultPath);
    const summary = {
      identity: observed.selectedState, sidecar: sidecar.phase,
      ...(observed.tupleMismatch ? { tupleMismatch: true } : {}),
      ...(observed.conflict ? { conflict: true } : {}),
      ...(observed.scan ? { scan: observed.scan.status } : {}),
    };
    // The declared-evidence path judges in the loop's order: Step 0 tuple and identity
    // conflict first, then a live identity. The operator path refuses a live identity first.
    if (!operatorConfirmed) {
      if (observed.tupleMismatch) codedFail('RELEASE_EVIDENCE_REFUTED', 'spawn sidecar가 이 행의 것이 아닙니다(SPAWN_EVIDENCE_MISMATCH).');
      if (observed.conflict) codedFail('RELEASE_EVIDENCE_REFUTED', 'authority와 sidecar의 코치 identity가 다릅니다(IDENTITY_CONFLICT).');
    }
    if (observed.identityStates.includes('alive')) {
      codedFail('RELEASE_TARGET_ALIVE', '기록된 코치 프로세스가 아직 살아 있습니다. 종료된 뒤 다시 실행하세요.');
    }
    // #255: the lstart the #247 rule called alive without the full identity — protected the
    // same way. The loop never signals it, so a person checks this pid and ends it if it is
    // the coach; it then reads dead.
    if (observed.identityStates.includes('ambiguous')) {
      codedFail('RELEASE_TARGET_ALIVE', '기록된 코치와 시작 시각이 같은 프로세스가 살아 있어 해제할 수 없습니다(IDENTITY_AMBIGUOUS). 그 pid를 확인해 코치면 종료한 뒤 다시 실행하세요.');
    }
    if (operatorConfirmed) {
      const verified = !observed.tupleMismatch && !observed.conflict && observed.hasIdentity
        && observed.identityStates.every((state) => state === 'dead' || state === 'replaced');
      return { status: verified ? 'verified' : 'unverified', method: verified ? 'identity' : 'operator', observed: summary };
    }
    const holds = new Set();
    if (observed.selectedState === 'dead' || observed.selectedState === 'replaced') {
      holds.add('IDENTITY_DEAD'); holds.add('IDENTITY_REPLACED');
    }
    for (const reason of closeEvidenceReasons(row, readClosures(gameDir), sidecar)) holds.add(reason);
    if (notSpawnedHolds(row, sidecar, attributable)) holds.add('NOT_SPAWNED');
    if (!observed.hasIdentity && legacyEligible(row, sidecar, attributable) && observed.scan?.status === 'clean') {
      holds.add('LEGACY_NO_RUNTIME_PROCESS');
    }
    if (holds.has(evidence)) return { status: 'verified', method: RELEASE_METHOD[evidence], observed: summary };
    const unobservable = ((evidence === 'IDENTITY_DEAD' || evidence === 'IDENTITY_REPLACED') && observed.selectedState === 'unknown')
      || (evidence === 'LEGACY_NO_RUNTIME_PROCESS' && observed.scan?.status === 'unavailable');
    codedFail(
      unobservable ? 'RELEASE_EVIDENCE_UNVERIFIABLE' : 'RELEASE_EVIDENCE_REFUTED',
      `${evidence} 선언을 이 writer가 관찰로 확인하지 못했습니다.`,
    );
  }

  async function recordCleanup({
    gameDir, owner, handNo, generation, cleanupState, rowOwner = null, operatorConfirmed = false, evidence = null,
  }) {
    // #192 J1: `requireAuth`'s STALE_OWNER check only runs when `owner` is truthy
    // (`requireActiveOwner && owner && …`), so a `rowOwner` request made without `owner` would
    // otherwise skip it entirely and could release a foreign row without ever confirming who
    // the active owner is. Refuse before touching the lock or the authority file.
    if (rowOwner != null && (typeof owner !== 'string' || owner === '')) {
      fail('USAGE', '--row-owner에는 --owner가 함께 필요합니다.');
    }
    if (cleanupState === 'released' && (
      typeof operatorConfirmed !== 'boolean'
      || ((evidence !== null) === (operatorConfirmed === true))
      || (evidence !== null && !RELEASE_EVIDENCE_REASONS.includes(evidence))
    )) {
      fail('USAGE', RELEASE_DECLARATION_USAGE);
    }
    const match = { owner, handNo, generation, rowOwner, operatorConfirmed };
    // #214: probe before the lock. These `--evidence`/`--operator-confirmed` strings select
    // what to verify; they are never taken as proof.
    let observed = null;
    if (cleanupState === 'released') {
      let before = null;
      try { before = loadAuthorityFile(gameDir); } catch { before = null; }
      const row = before ? matchCleanupRow(before, match) : null;
      if (row && row.cleanupState !== 'released') {
        observed = await observeReleaseRow(gameDir, before, row, { scanLegacy: evidence === 'LEGACY_NO_RUNTIME_PROCESS' });
      }
    }
    return withLock(gameDir, () => {
      const { auth } = requireAuth(gameDir, { owner });
      const allowed = new Set(['cancelled', 'released', 'termination_unconfirmed', 'release_failed', 'pending']);
      if (!allowed.has(cleanupState)) fail('USAGE', `알 수 없는 cleanupState: ${cleanupState}`);
      const row = matchCleanupRow(auth, match);
      if (!row) fail('NO_RETIRED', '회수 대상 retired entry가 없습니다.');
      // #214 D6: released is terminal. A repeat is idempotent and writes nothing.
      if (row.cleanupState === 'released') {
        if (cleanupState !== 'released') fail('ALREADY_RELEASED', '이미 released로 닫힌 행입니다.');
        return {
          ok: true, cleanupState: 'released', adapterState: auth.adapterState, idempotent: true,
          ...(row.release?.verification ? { verification: row.release.verification } : {}),
        };
      }
      let release = null;
      if (cleanupState === 'released') {
        if (!observed || observed.fingerprint !== rowFingerprint(row)) {
          fail('ROW_CHANGED', '회수 대상 행이 검증 중에 바뀌었습니다. 다시 실행하세요.');
        }
        const verification = verifyRelease(gameDir, auth, row, observed, { evidence, operatorConfirmed });
        release = {
          auditId: randomUUID(), at: wallClock().toISOString(),
          declared: evidence !== null ? { evidence } : { operatorConfirmed: true },
          verification,
        };
        row.release = release;
      } else {
        delete row.release;
      }
      row.cleanupState = cleanupState;
      if (cleanupState === 'termination_unconfirmed' || cleanupState === 'release_failed') {
        auth.adapterState = 'disabled';
      }
      const audit = persist(gameDir, auth, { trace: {
        auditId: release?.auditId ?? randomUUID(),
        gameEpoch: auth.gameEpoch, ownerSessionId: owner, operation: 'cleanup-result',
        handNo, generation, outcome: cleanupState,
        ...(release && evidence !== null ? { evidence } : {}),
        ...(release && operatorConfirmed === true ? { operatorConfirmed: true } : {}),
        ...(release ? { verification: release.verification } : {}),
      } });
      return {
        ok: true, cleanupState, adapterState: auth.adapterState, audit,
        ...(release ? { verification: release.verification } : {}),
      };
    });
  }

  async function assertRollbackAllowed(gameDir) {
    return withLock(gameDir, () => {
      const reasons = [];
      const loopStatePath = path.join(gameDir, 'loop-state.json');
      if (!fs.existsSync(loopStatePath)) {
        reasons.push({ code: 'loop_state_unreadable', detail: { error: 'LOOP_STATE_MISSING' } });
      }
      let loopState = null;
      if (fs.existsSync(loopStatePath)) {
        try { loopState = readJsonFile(loopStatePath); } catch {
          reasons.push({ code: 'loop_state_unreadable', detail: { error: 'LOOP_STATE_UNREADABLE' } });
        }
      }
      if (loopState) {
        const phases = new Set(['bootstrap', 'playing', 'finalizing', 'review_generated', 'review_published', 'done', 'aborted']);
        if (!phases.has(loopState.phase)) reasons.push({ code: 'loop_state_unreadable', detail: { error: 'UNKNOWN_PHASE' } });
        if (loopState.cleanupError) reasons.push({ code: 'cleanup_error', detail: { code: loopState.cleanupError.code ?? null } });
        if (['finalizing', 'review_generated', 'review_published'].includes(loopState.phase)) {
          reasons.push({ code: 'phase_incomplete', detail: { phase: loopState.phase } });
        }
      }
      let auth = null;
      const authorityPath = authPath(gameDir);
      if (fs.existsSync(authorityPath)) {
        try {
          auth = loadAuthorityFile(gameDir);
          if (!auth || typeof auth.gameEpoch !== 'string' || !auth.hands || !Array.isArray(auth.retiredAttempts)
            || !auth.publishQueue || !auth.publishedSeals) throw new Error('minimum schema');
        } catch (error) {
          reasons.push({ code: 'coach_authority_unreadable', detail: { error: error.code ?? 'INVALID_SCHEMA' } });
          auth = null;
        }
      } else {
        let completedHands = 1;
        try {
          const engine = readJsonFile(path.join(gameDir, 'state.json'));
          completedHands = engine?.lastHand === null ? 0 : Number(engine?.lastHand?.handNo ?? 1);
        } catch { completedHands = 1; }
        if (completedHands >= 1) reasons.push({ code: 'coach_authority_missing', detail: { completedHands } });
      }
      const attemptPending = fs.existsSync(path.join(gameDir, '.publish-attempt.json'));
      if (attemptPending) reasons.unshift({ code: 'attempt_pending', detail: {} });
      let trainingAttemptPending = false;
      if (attemptPending) {
        try {
          const attempt = readJsonFile(path.join(gameDir, '.publish-attempt.json'));
          if (attempt?.trainingAuthority) trainingAttemptPending = true;
        } catch { /* malformed attempt already covered by attempt_pending */ }
      }
      if (trainingAttemptPending) {
        reasons.push({ code: 'training_attempt_pending', detail: {} });
      }
      const solver = readPersistedSolver(gameDir);
      if (solver.state === 'live') {
        reasons.push({ code: 'solver_child_live', detail: { pid: solver.record?.pid ?? null } });
      } else if (solver.state === 'unreadable') {
        reasons.push({ code: 'solver_record_unreadable', detail: {} });
      }
      const trainingAuthPath = path.join(gameDir, 'training', '.training-authority.json');
      if (fs.existsSync(trainingAuthPath)) {
        try {
          const trainingAuth = readJsonFile(trainingAuthPath);
          if (trainingAuth?.pending != null && !isPlainMap(trainingAuth.pending)) {
            reasons.push({ code: 'pending_training', detail: { error: 'INVALID_SHAPE' } });
          }
          const pendingIds = mapKeys(trainingAuth?.pending);
          if (pendingIds.length) {
            reasons.push({
              code: 'pending_training',
              detail: { decisionIds: pendingIds },
            });
          }
          if (queueHasLeftovers(trainingAuth?.annotationQueue)) {
            reasons.push({
              code: 'pending_annotation',
              detail: { evaluationIds: Object.keys(trainingAuth.annotationQueue) },
            });
          }
          if (collectionHasEntries(trainingAuth?.solveTasks) || deps.hasLiveSolveTasks?.(gameDir)) {
            reasons.push({ code: 'solver_child_live', detail: { source: 'solveTasks' } });
          }
        } catch {
          reasons.push({ code: 'pending_training', detail: { error: 'UNREADABLE' } });
        }
      } else if (deps.hasLiveSolveTasks?.(gameDir)) {
        reasons.push({ code: 'solver_child_live', detail: { source: 'solveTasks' } });
      }
      const activeHands = Object.entries(auth?.hands ?? {}).filter(([, hand]) => (
        hand.status === 'reserved'
        || hand.status === 'running'
        || (hand.status === 'terminal' && hand.resultState === 'unread')
      )).map(([handNo]) => Number(handNo));
      if (activeHands.length) reasons.push({ code: 'active_hands', detail: { handNos: activeHands } });
      const queued = Object.keys(auth?.publishQueue ?? {}).map(Number);
      if (queued.length) reasons.push({ code: 'publish_queue', detail: { handNos: queued } });
      const unresolved = (auth?.retiredAttempts ?? []).filter((row) => ['termination_unconfirmed', 'release_failed'].includes(row.cleanupState));
      const unresolvedSet = new Set(unresolved);
      if (unresolved.length) reasons.push({ code: 'retired_unresolved', detail: unresolved.map(({ handNo, generation, cleanupState }) => ({ handNo, generation, cleanupState })) });
      const reclaimable = (auth?.retiredAttempts ?? []).filter((row) => !unresolvedSet.has(row)
        && row.cleanupState !== 'released' && typeof row.agentHandle === 'string' && row.agentHandle.length > 0);
      const reclaimableSet = new Set(reclaimable);
      if (reclaimable.length) reasons.push({ code: 'retired_reclaimable', detail: reclaimable.map(({ handNo, generation, cleanupState }) => ({ handNo, generation, cleanupState })) });
      const unreclaimed = (auth?.retiredAttempts ?? []).filter((row) => row.cleanupState !== 'released'
        && !unresolvedSet.has(row) && !reclaimableSet.has(row));
      if (unreclaimed.length) reasons.push({ code: 'retired_unreclaimed', detail: unreclaimed.map(({ handNo, generation, cleanupState, agentHandle }) => ({ handNo, generation, cleanupState, hasHandle: typeof agentHandle === 'string' && agentHandle.length > 0 })) });
      if (reasons.length) {
        const order = [
          'attempt_pending', 'active_hands', 'publish_queue',
          'retired_unresolved', 'retired_reclaimable', 'retired_unreclaimed',
          'coach_authority_missing', 'coach_authority_unreadable',
          'cleanup_error', 'phase_incomplete', 'loop_state_unreadable',
          'pending_training', 'pending_annotation', 'training_attempt_pending',
          'solver_child_live', 'solver_record_unreadable',
        ];
        reasons.sort((left, right) => order.indexOf(left.code) - order.indexOf(right.code));
        return { ok: false, code: 'ROLLBACK_REFUSED', reasons };
      }
      return { ok: true };
    });
  }

  // Operator CLI only (the loop never calls it): it scans 1..host sample, which in a
  // multiplayer game whose host busted early is shorter than the completed hands (#288).
  async function missing({ gameDir, statsFile }) {
    return withLock(gameDir, () => {
      const stats = readStats(statsFile);
      const auth = loadAuthorityFile(gameDir);
      const sample = stats.sample;
      const out = [];
      for (let handNo = 1; handNo <= sample; handNo += 1) {
        const key = keyOf(handNo);
        if (!auth?.publishedSeals?.[key] && !auth?.publishQueue?.[key] && !auth?.deferred?.[key]) {
          out.push(handNo);
        }
      }
      return { ok: true, missing: out };
    });
  }

  async function finalizeCutoff({ gameDir, owner, completed, snapshotFile, statsFile, host }) {
    try {
      if (loadAuthorityFile(gameDir)) {
        await withLock(gameDir, () => requireAuth(gameDir, { owner }));
      }
    } catch (error) {
      return {
        ok: false,
        code: 'FINALIZATION_ABORTED',
        reason: error.code ?? error.message,
        reviewGate: 'closed',
      };
    }
    host.stopNewPlayTimePublishers();
    const live = host.listLivePublishers?.() ?? [];
    const term = await host.terminateLive(live);
    if (!term?.confirmed) {
      return {
        ok: false,
        code: 'FINALIZATION_ABORTED',
        reason: term?.reason ?? 'termination_unconfirmed',
        reviewGate: 'closed',
      };
    }
    // #384: a check that cannot read the lock's pid file (EIO, too many open files, a sharing violation outside
    // Windows) aborts as designed, as the locked steps around it do, rather than surfacing as an internal error.
    let held;
    try {
      held = host.hasLiveLockHolder(gameDir);
    } catch (error) {
      return {
        ok: false,
        code: 'FINALIZATION_ABORTED',
        reason: error.code ?? error.message,
        reviewGate: 'closed',
      };
    }
    if (held) {
      return {
        ok: false,
        code: 'FINALIZATION_ABORTED',
        reason: 'lock_held',
        reviewGate: 'closed',
      };
    }
    try {
      return await withLock(gameDir, () => {
        const { epoch, auth } = loadOrInit(gameDir, owner);
        if (auth.activeOwnerSessionId && auth.activeOwnerSessionId !== owner) fail('STALE_OWNER');
        if (snapshotFile) {
          migrateLocked(gameDir, auth, snapshotFile);
          reconcileLocked(auth, snapshotFile);
        }
        auth.noNewPlayTimePublishers = true;
        // #288: the loop's completed count (engine lastHand.handNo) is the seal range. The
        // host sample counts only the hands the host was dealt, so a host who busted while
        // others played on holds fewer; it can never hold more.
        let n = completed;
        if (statsFile) {
          const stats = readStats(statsFile);
          if (!Number.isInteger(completed)) n = stats.sample;
          else if (stats.sample > completed) fail('COMPLETED_MISMATCH');
        }
        const missingHands = [];
        for (let handNo = 1; handNo <= n; handNo += 1) {
          const key = keyOf(handNo);
          if (!auth.publishedSeals[key] && !auth.publishQueue[key] && !auth.deferred?.[key]) {
            missingHands.push(handNo);
          }
        }
        for (const handNo of missingHands) {
          const hand = auth.hands[keyOf(handNo)];
          const result = sealUnavailable(auth, {
            gameDir,
            epoch,
            owner,
            handNo,
            generation: hand ? hand.generation : null,
            reason: 'game-over-cutoff',
            snapshotFile,
          });
          if (!result.ok) fail(result.code);
        }
        auth.finalization = { status: 'SEALED', completed: n };
        persist(gameDir, auth);
        const completeness = completenessOf(auth, n);
        return {
          ok: true,
          sealed: missingHands,
          reviewGate: completeness.ok ? 'open' : 'closed',
          completeness,
        };
      });
    } catch (error) {
      return {
        ok: false,
        code: 'FINALIZATION_ABORTED',
        reason: error.code ?? error.message,
        reviewGate: 'closed',
      };
    }
  }

  return {
    loadAuthority,
    completeness,
    beginOwner,
    reserve,
    bindHandle,
    accept,
    watchAccept,
    completeUnavailable,
    withholdQueued,
    reconcile,
    heartbeat,
    fence,
    defer,
    adapterDisable,
    missing,
    finalizeCutoff,
    reclaimableHandles,
    recordCleanup,
    assertRollbackAllowed,
  };
}

function readForbiddenFile(file) {
  if (!file) return [];
  const denyPath = path.resolve(file);
  const st = fs.lstatSync(denyPath);
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    fail('BAD_FORBIDDEN_FILE', 'forbidden-file 경로가 안전하지 않습니다.');
  }
  const parsed = JSON.parse(fs.readFileSync(denyPath, 'utf8'));
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string' || item.length === 0)) {
    fail('BAD_FORBIDDEN_FILE', 'forbidden-file은 비어 있지 않은 문자열 배열이어야 합니다.');
  }
  return parsed;
}

function parseCli(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg.startsWith('--') && next != null && !next.startsWith('--')) {
      out[arg.slice(2)] = next;
      i += 1;
    } else if (arg.startsWith('--')) {
      out[arg.slice(2)] = true;
    } else {
      out._.push(arg);
    }
  }
  return out;
}

// E3: a loop that cannot prove it wrote the spawn-protocol flag never gets a reservation
// or a bound handle. This is what makes a pre-protocol loop process fail-closed against
// the new CLI instead of persisting an authority row nothing else can attribute.
function requireSpawnEvidence(opts) {
  if (opts['spawn-evidence'] !== '1') {
    fail('SPAWN_PROTOCOL_REQUIRED', '--spawn-evidence 1이 필요합니다.');
  }
}

// `deps` reaches createCoachControl: a test CLI shim injects the writer's observations
// (identity probes, runtime scan) the same way loop tests inject the loop's.
export async function runCoachControlCli(argv = process.argv.slice(2), deps = {}) {
  const command = argv[0];
  const opts = parseCli(argv.slice(1));
  const cc = createCoachControl(deps);
  const gameDir = path.resolve(opts['game-dir'] ?? 'game');
  let result;
  if (command === 'begin-owner') {
    requireSpawnEvidence(opts);
    result = await cc.beginOwner({
      gameDir,
      owner: opts.owner,
      completed: Number(opts.completed),
      statsFile: opts['stats-file'],
      snapshotFile: opts['snapshot-file'],
      spawnEvidence: true,
    });
  } else if (command === 'reserve') {
    requireSpawnEvidence(opts);
    result = await cc.reserve({
      gameDir,
      owner: opts.owner,
      handNo: Number(opts.hand),
      attempt: Number(opts.attempt ?? 1),
      deadlineMs: Number(opts['deadline-ms'] ?? DEFAULT_ATTEMPT_MS),
      considerOverfold: Boolean(opts['consider-overfold']),
      statsFile: opts['stats-file'],
      snapshotFile: opts['snapshot-file'],
      spawnEvidence: true,
    });
  } else if (command === 'bind-handle') {
    requireSpawnEvidence(opts);
    result = await cc.bindHandle({
      gameDir,
      owner: opts.owner,
      handNo: Number(opts.hand),
      generation: Number(opts.generation),
      handle: opts.handle,
    });
  } else if (command === 'accept') {
    result = await cc.accept({
      gameDir,
      owner: opts.owner,
      handNo: Number(opts.hand),
      generation: Number(opts.generation),
      forbiddenLiterals: readForbiddenFile(opts['forbidden-file']),
      acceptEvidence: opts['accept-evidence'],
    });
  } else if (command === 'watch-accept') {
    // #310: refused before anything is read (the forbidden file included).
    if (opts.publish) fail('USAGE', WATCH_ACCEPT_PUBLISH_REFUSED);
    result = await cc.watchAccept({
      gameDir,
      owner: opts.owner,
      handNo: Number(opts.hand),
      generation: Number(opts.generation),
      forbiddenLiterals: readForbiddenFile(opts['forbidden-file']),
      pollMs: Number(opts['poll-ms'] ?? 200),
    });
  } else if (command === 'complete-unavailable') {
    result = await cc.completeUnavailable({
      gameDir,
      owner: opts.owner,
      handNo: Number(opts.hand),
      generation: opts.generation == null ? undefined : Number(opts.generation),
      reason: opts.reason,
      snapshotFile: opts['snapshot-file'],
      replaceDeferred: Boolean(opts['replace-deferred']),
    });
  } else if (command === 'finalize-cutoff') {
    result = await cc.finalizeCutoff({
      gameDir,
      owner: opts.owner,
      completed: Number(opts.completed),
      snapshotFile: opts['snapshot-file'],
      statsFile: opts['stats-file'],
      host: {
        stopNewPlayTimePublishers() {},
        listLivePublishers() { return []; },
        async terminateLive() {
          return { confirmed: String(opts['termination-confirmed'] ?? 'true') !== 'false' };
        },
        hasLiveLockHolder,
      },
    });
  } else if (command === 'completeness') {
    result = { ok: true, ...cc.completeness(gameDir, Number(opts.completed ?? opts.sample)) };
  } else if (command === 'withhold-queued') {
    result = await cc.withholdQueued({
      gameDir,
      handNo: Number(opts.hand),
      queueId: opts['queue-id'],
      payloadSha256: opts['payload-sha256'],
      exactEnvelopePath: opts['envelope-path'],
      reason: opts.reason,
      snapshotFile: opts['snapshot-file'],
      attemptBodySha256: opts['attempt-body-sha256'] ?? null,
    });
  } else if (command === 'reconcile') {
    result = await cc.reconcile({ gameDir, snapshotFile: opts['snapshot-file'] });
  } else if (command === 'heartbeat') {
    result = await cc.heartbeat({ gameDir, owner: opts.owner });
  } else if (command === 'fence') {
    result = await cc.fence({
      gameDir,
      owner: opts.owner,
      handNo: Number(opts.hand),
      generation: Number(opts.generation),
      reason: opts.reason,
    });
  } else if (command === 'defer') {
    const notePath = opts['note-file'];
    if (!notePath) fail('USAGE', 'defer는 --note-file이 필요합니다.');
    assertExactFile(gameDir, notePath);
    result = await cc.defer({
      gameDir,
      owner: opts.owner,
      handNo: Number(opts.hand),
      generation: Number(opts.generation),
      note: JSON.parse(fs.readFileSync(path.resolve(notePath), 'utf8')),
    });
  } else if (command === 'adapter-disable') {
    result = await cc.adapterDisable({ gameDir, owner: opts.owner, reason: opts.reason });
  } else if (command === 'missing') {
    result = await cc.missing({
      gameDir,
      statsFile: opts['stats-file'],
      snapshotFile: opts['snapshot-file'],
    });
  } else if (command === 'cleanup-result') {
    // #192 O1/L1: --row-owner is an operator-only escape hatch for a genuinely foreign
    // retired row (e.g. a legacy row automatic recovery could not resolve on its own) —
    // it is honoured only alongside --operator-confirmed 1; without that flag it is USAGE
    // and nothing is written.
    const operatorConfirmed = opts['operator-confirmed'] === '1';
    if (opts['row-owner'] != null && !operatorConfirmed) {
      fail('USAGE', '--row-owner에는 --operator-confirmed 1이 함께 필요합니다.');
    }
    result = await cc.recordCleanup({
      gameDir,
      owner: opts.owner,
      handNo: Number(opts.hand),
      generation: opts.generation == null ? undefined : Number(opts.generation),
      cleanupState: opts['cleanup-state'] ?? opts.reason,
      rowOwner: opts['row-owner'] ?? null,
      operatorConfirmed,
      evidence: opts.evidence ?? null,
    });
  } else if (command === 'rollback-guard') {
    result = await cc.assertRollbackAllowed(gameDir);
  } else {
    fail('USAGE', `알 수 없는 명령: ${command}`);
  }
  fs.writeSync(1, `${JSON.stringify(result)}\n`);
}

// #265 C: INTERNAL folds every unexpected exception into one code, and the loop logs no raw
// child text. A closed-set `cause` (errno-like code) and `syscall` say which failure it was
// without paths, tokens or messages.
const INTERNAL_CAUSES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOENT', 'ENOTDIR', 'ENOTEMPTY', 'EEXIST',
  'ENOSPC', 'EIO', 'EMFILE', 'ENFILE', 'EXDEV', 'EINVAL', 'LOCKED']);
const INTERNAL_SYSCALLS = new Set(['open', 'read', 'write', 'rename', 'unlink', 'rmdir', 'mkdir', 'stat',
  'lstat', 'fstat', 'fsync', 'close', 'copyfile']);
export function failureEnvelope(error) {
  if (error instanceof CoachError) return { ok: false, code: error.code, message: error.message };
  const cause = INTERNAL_CAUSES.has(error?.code) ? error.code : error instanceof SyntaxError ? 'JSON_PARSE' : 'OTHER';
  return { ok: false, code: 'INTERNAL', message: error?.message, cause,
    ...(INTERNAL_SYSCALLS.has(error?.syscall) ? { syscall: error.syscall } : {}) };
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
export function runCoachControlCliMain(argv = process.argv.slice(2), deps = {}) {
  return runCoachControlCli(argv, deps).catch((error) => {
    fs.writeSync(1, `${JSON.stringify(failureEnvelope(error))}\n`);
    process.exitCode = 1;
  });
}

if (isDirect) {
  runCoachControlCli().catch((error) => {
    fs.writeSync(1, `${JSON.stringify(failureEnvelope(error))}\n`);
    process.exit(1);
  });
}

export { canonicalPayloadJson, validateCoachOutput };
