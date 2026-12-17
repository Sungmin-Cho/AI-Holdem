import { JEV_CONFIG, rollForwardJevConfig, validateJevConfig } from '../shared/opponent-runtime.js';
import { validateDiagnostics, projectRejectionForSink, retryWillCorrect } from './player-decision.js';
import fs from "node:fs";
import {
  readPrivateJson,
  writePrivateJson as writeJsonAtomic,
} from "./app-files.js";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { readOwnedLock, ownedIdentityStatus } from "../engine/state.js";
import {
  resolveCurrentSession,
  ensureSessionStore,
} from "../engine/session-catalog.js";
import { normalizeSetup, setupError, setupToArgs } from "../shared/game-setup.js";
import { assertNewGameRules } from "./game-loop.js";
import {
  ALLOWED_COMMANDS,
  ABORTABLE_ERROR_CODES,
  validateCommand,
  controlError,
} from "../shared/session-control-contract.js";
import { launchSession } from "./session-launcher.js";
import { abortModeFor, neverDealt, reviewWaivable, validateAbortingCheckpoint } from './recovery-exit.js';
import { createRoomManager } from "./room-manager.js";
import { projectNotices } from "./notice-projection.js";
import { validateParticipantName } from "../shared/seat-roles.js";
import { sanitizeRejectionFields } from "../publish-contract.js";
import { failureDiagnostic, projectDiagnosticCode, projectPublicCode } from "./diagnostic-codes.js";
const read = readPrivateJson;
const stable = (value) =>
  value && typeof value === "object"
    ? Object.fromEntries(
        Object.keys(value)
          .sort()
          .filter((k) => value[k] !== undefined)
          .map((k) => [k, stable(value[k])]),
      )
    : value;
const canonical = (value) => JSON.stringify(stable(value));
const START_KINDS = ["start", "restart", "replace-current"];
export function createSessionManager({
  storeDir,
  instanceId = randomUUID(),
  playerRuntime = "codex",
  resolver,
  onChange = () => {},
  room: injectedRoom,
}) {
  const root = path.resolve(storeDir);
  ensureSessionStore(root);
  const journalDir = path.join(root, ".app", "commands");
  fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });
  const room = injectedRoom ?? createRoomManager({ storeDir: root });
  let defaultSetup = normalizeSetup({});
  let current = resolveCurrentSession(root),
    state = "starting",
    revision = 0,
    error = null,
    session = null,
    startingLoop = null,
    runPromise = null,
    pending = null,
    closed = false,
    initialized = false,
    errorDetail = null,
    stateSince = new Date().toISOString();
  const setupFile = () =>
    current && path.join(current.sessionDir, ".app-setup.json");
  const readSetupFile = () => {
    try {
      return normalizeSetup(read(setupFile()));
    } catch {
      return null;
    }
  };
  const currentSetup = () => {
    const stored = readSetupFile();
    if (!stored) return null;
    const { participants, hostName, totalSeats, actionTimeoutSec, aiCount, ...rest } = stored;
    // Strip old identities, not the table size. A full-human table has zero
    // AIs, which is only valid together with its roster; the next lock derives
    // the actual AI count from the current room again.
    return normalizeSetup({ ...rest, ...(totalSeats ? { totalSeats } : { aiCount }) });
  };
  const readPlayers = () => {
    if (!current?.sessionDir) return [];
    try {
      const rows = read(path.join(current.sessionDir, "players.json"));
      return Array.isArray(rows) ? rows : [];
    } catch {
      return [];
    }
  };
  const setupHasParticipants = (setup) =>
    Array.isArray(setup?.participants) && setup.participants.length >= 1;
  const actionTimeoutMsFor = (setup) =>
    setupHasParticipants(setup) ? (setup.actionTimeoutSec ?? 60) * 1000 : 0;
  const roomBoundToCurrent = () => {
    const existing = room.load();
    return Boolean(
      existing &&
        existing.status === "locked" &&
        existing.lock?.boundGameId &&
        existing.lock.boundGameId === current?.gameId,
    );
  };
  const requireBoundRoom = (setup) => {
    if (!setupHasParticipants(setup) && !(readPlayers().some((row) => row.playerId !== "user" && row.kind === "human")))
      return;
    if (roomBoundToCurrent()) return;
    emit("error", "ROOM_UNBOUND");
    throw controlError("ROOM_UNBOUND");
  };
  const injectFromLock = (clientSetup, locked) => {
    const members = locked.participants ?? [];
    const participants = members.map((row, index) => ({
      playerId: `h${index + 1}`,
      name: row.name,
      participantId: row.participantId,
    }));
    const base = { ...(clientSetup ?? {}) };
    delete base.aiCount;
    delete base.participants;
    delete base.hostName;
    // Issue 430: the room owns what spectators are shown. Whatever a client's setup or a
    // restarted game's stored setup says is replaced by the room's value (no key for 'all').
    delete base.spectatorCards;
    if (locked.spectatorCards === "public") base.spectatorCards = "public";
    const totalSeats = room.load().totalSeats;
    if (participants.length >= 1) {
      for (const row of participants) {
        try {
          validateParticipantName(row.name, { hostName: locked.hostName });
        } catch {
          throw controlError("NAME_TAKEN");
        }
      }
      return normalizeSetup({
        ...base,
        hostName: locked.hostName,
        totalSeats,
        participants,
        actionTimeoutSec: locked.actionTimeoutSec || 60,
      });
    }
    return normalizeSetup({
      ...base,
      totalSeats,
      actionTimeoutSec: 0,
    });
  };
  const shouldLockRoom = (kind) => {
    if (!START_KINDS.includes(kind)) return false;
    const existing = room.load();
    return Boolean(existing && (existing.status === "open" || existing.status === "locked"));
  };
  const safeUnlock = (requestId) => {
    try {
      room.unlock(requestId);
    } catch {
      /* no room */
    }
  };
  // What the current game shows spectators: "all" for an absent key, "public", or the raw value
  // (never equal to a room's); undefined when the engine state cannot be read.
  const gameSpectatorCards = () => {
    try {
      const value = read(path.join(current.sessionDir, "state.json")).config?.spectatorCards;
      return value === undefined ? "all" : value;
    } catch {
      return undefined;
    }
  };
  const safeBind = (gameId) => {
    try {
      room.bind(gameId, readPlayers(), { spectatorCards: gameSpectatorCards() });
    } catch {
      /* bind is best-effort after a committed session */
    }
  };
  // true / false, or null when the session cannot be read. An aborted engine is
  // terminal even if its loop-state is damaged.
  const sessionIsTerminal = (sessionDir) => {
    try {
      if (read(path.join(sessionDir, "state.json")).result === "abort") return true;
      const loopFile = path.join(sessionDir, "loop-state.json");
      return fs.existsSync(loopFile) ? read(loopFile).phase === "done" : false;
    } catch {
      return null;
    }
  };
  const currentIsTerminal = () => Boolean(current) && sessionIsTerminal(current.sessionDir) === true;
  // #260: a start-type command that fails after its reservation was committed
  // leaves that game current with the room's participants seated in it. Binding
  // it (as a successful start does) keeps the game resumable; only a failure
  // before the commit, or on a game that has already ended, restores the room
  // the command locked.
  const committedReservation = (row) => {
    if (!START_KINDS.includes(row.kind) || !row.reservation) return null;
    try {
      const actual = resolveCurrentSession(root);
      return actual?.gameId === row.reservation.gameId &&
        actual.selectionVersion === row.reservation.selectionVersion
        ? actual
        : null;
    } catch {
      return null;
    }
  };
  const settleRoomAfterFailure = (row, { bindWhen }) => {
    const committed = committedReservation(row);
    if (!committed || sessionIsTerminal(committed.sessionDir) !== false) {
      if (row.roomLocked) safeUnlock(row.requestId);
      return;
    }
    if (!bindWhen) return;
    // `current` still names the previous game until a launch succeeds.
    current = committed;
    safeBind(committed.gameId);
  };
  // #263: emit() keeps an ended game's room locked while a start-type command is
  // pending, for that start to rebind it. A command that settles without a live
  // game (its start failed before committing, or it recovered a game that had
  // already ended) never rebinds, so the deferred release happens here — only
  // when the command leaves the app `ended`/`completed`, and then for whatever
  // game the room is bound to (the app runs no game in those states).
  const releaseDeferredRoom = (row) => {
    if (!START_KINDS.includes(row.kind) || !["ended", "completed"].includes(state)) return;
    try {
      const bound = room.load()?.lock?.boundGameId;
      if (bound) room.release(bound);
    } catch {
      /* room may be absent */
    }
  };
  // #273: what a host may be told about why the app is in `error`, as closed codes only —
  // the failure that ended the run and, when cleanup then failed too, that failure (a
  // relay refusal adds its status and allowlisted code). Never a message.
  // Closed vocabulary only (tools/diagnostic-codes.js): an identifier-shaped code is still
  // untrusted text, so anything unlisted is 'UNLISTED'.
  const safeCode = projectDiagnosticCode;
  // #395: one read of a field of a failure (a read that throws is no value), so no boundary below reads a failure twice
  // or lets a read stop its own reporting.
  const errorFieldOf = (error, name) => {
    try { return error?.[name]; } catch { return undefined; }
  };
  // `cleanupCode`: the cleanup failure's code as its caller already read it (#395; null for none), so the detail names
  // that same code.
  const failureDetail = (runFailure, cleanupCode) => {
    const rejection = runFailure?.rejection
      ? sanitizeRejectionFields(runFailure.rejection.httpStatus, runFailure.rejection.serverCode)
      : null;
    // #274: `rejection` is the FIRST relay refusal of the sequence that ended the run; when a
    // recheck answered differently, that later closed tuple travels beside it.
    const recheckRejection = runFailure?.recheckRejection
      ? sanitizeRejectionFields(runFailure.recheckRejection.httpStatus, runFailure.recheckRejection.serverCode)
      : null;
    return {
      run: safeCode(runFailure?.code),
      cleanup: safeCode(cleanupCode),
      rejection,
      ...(recheckRejection ? { recheckRejection } : {}),
    };
  };
  // The failed cleanup of a retained session or launching loop, re-wrapped for the command that retried it. #319 F5:
  // the closed site of a SERVER_IDENTITY_UNAVAILABLE survives the re-wrap. #395: the code is read once, for the
  // headline, the cleanup detail and the diagnostic alike.
  const retainedCleanupError = (cleanup, runFailure) => {
    const code = errorFieldOf(cleanup, "code");
    return Object.assign(controlError(code ?? "CLEANUP_FAILED"), {
      errorDetail: failureDetail(runFailure, code ?? null),
      ...(failureDiagnostic(cleanup, code ?? "CLEANUP_FAILED") ?? {}),
    });
  };
  // #273/#274: the one projection of a command receipt for a host. Every code-bearing field a
  // journal row can carry — written by this version or by an earlier one that stored a raw
  // adapter/child code — passes the closed vocabulary on the way out: the receipt's `error`,
  // its `result` snapshot's `error`, `errorDetail` (run/cleanup codes and refusal tuples) and
  // `pendingDecision.code`. The journal row itself is never rewritten and never returned
  // directly, so its bytes (and the payload the request-id conflict check compares) stay as
  // recorded. Returns a deep copy.
  // #319 F5: a failure's closed diagnostic (SERVER_IDENTITY_SITES) on its journal row and so on
  // receipt(); the HTTP receipt (app-server) never carries it.
  // #395: of the code the row names (`row.error`, read once from the error), whatever the error answers again.
  const recordFailureDiagnostic = (row, err) => {
    const diagnostic = failureDiagnostic(err, row.error);
    if (diagnostic) row.diagnostic = diagnostic;
    else delete row.diagnostic;
  };
  const publicReceipt = (row) => {
    if (!row || typeof row !== "object") return row;
    const out = structuredClone(row);
    if (out.error !== undefined) out.error = projectPublicCode(out.error);
    // #319 F5: a stored diagnostic is the closed site of the row's own failure, or nothing.
    if (out.diagnostic !== undefined) {
      const diagnostic = out.status === "failed" ? failureDiagnostic({ ...(typeof out.diagnostic === "object" ? out.diagnostic : {}), code: out.error }) : null;
      if (diagnostic) out.diagnostic = diagnostic;
      else delete out.diagnostic;
    }
    const result = out.result;
    if (result && typeof result === "object") {
      if (result.error !== undefined) result.error = projectPublicCode(result.error);
      const detail = result.errorDetail;
      if (detail && typeof detail === "object") {
        // The same closed projection as the live snapshot: codes, the two tuples, nothing else.
        result.errorDetail = publicDetail(detail);
      }
      const pendingDecision = result.pendingDecision;
      if (pendingDecision && typeof pendingDecision === "object" && pendingDecision.code !== undefined) {
        pendingDecision.code = projectPublicCode(pendingDecision.code);
      }
    }
    return out;
  };
  // #273/#274: the one closed projection of an error detail for a host, applied at the public
  // state boundary to EVERY incoming detail whatever produced it (this manager, a loop, a
  // resolver or adapter error carrying its own `errorDetail`): run/cleanup through the closed
  // code vocabulary (unknown => UNLISTED, absent => null), the first and recheck refusal
  // tuples re-sanitized, every other key dropped. Known codes stay exactly as useful as before.
  const closedTuple = (tuple) => (tuple && typeof tuple === "object"
    ? sanitizeRejectionFields(tuple.httpStatus, tuple.serverCode)
    : null);
  const publicDetail = (detail) => {
    if (!detail || typeof detail !== "object" || Array.isArray(detail)) return null;
    const recheck = closedTuple(detail.recheckRejection);
    return {
      run: safeCode(detail.run),
      cleanup: safeCode(detail.cleanup),
      rejection: closedTuple(detail.rejection),
      ...(recheck ? { recheckRejection: recheck } : {}),
    };
  };
  const emit = (next, code = null, detail = null) => {
    if (next !== state) stateSince = new Date().toISOString();
    state = next;
    error = code;
    errorDetail = next === "error" ? publicDetail(detail) : null;
    revision++;
    if (["ended", "completed"].includes(next) && current?.gameId) {
      const keepLock = pending && START_KINDS.includes(pending.kind);
      try {
        room.release(current.gameId, { pendingRequestId: keepLock ? pending.requestId : null });
      } catch {
        /* room may be absent */
      }
    }
    onChange(snapshot());
  };
  function abortTarget() {
    if (state !== 'error' || session || startingLoop || !current) return null;
    try {
      const engine=read(path.join(current.sessionDir,'state.json'));
      const loop=read(path.join(current.sessionDir,'loop-state.json'));
      const epoch=createHash('sha256').update(engine.sessionToken).digest('hex');
      if (loop.sessionToken!==engine.sessionToken || loop.gameEpoch!==epoch) return null;
      if (loop.aborting) {
        const checkpoint=validateAbortingCheckpoint(current.sessionDir,engine,loop);
        // #288: a waiver interrupted before it was recorded is still a waiver.
        const waived=loop.abandonedPendingDecision?.reason==='REVIEW_WAIVED';
        return checkpoint ? {mode:checkpoint.mode,...(waived ? {reason:'REVIEW_WAIVED'} : {})} : null;
      }
      const mode=abortModeFor(engine,loop);
      if (ABORTABLE_ERROR_CODES.includes(error))
        return mode ? {mode,reason:error==='ROOM_UNBOUND' ? 'ROOM_UNBOUND' : 'BAD_PLAYER_RECOVERY'} : null;
      // #260: a committed game that never dealt a hand loses nothing by ending, so
      // it can end whatever made its start fail (the cause may not be removable).
      if (mode==='abort' && neverDealt(engine,loop)) return {mode,reason:'NEVER_DEALT'};
      // #288: a final result whose review stage halted can be settled without the
      // review. Judged from the loop's halt, not this process's error code, so it
      // holds after an app restart (SESSION_RECOVERABLE) as well.
      return mode==='finalize' && reviewWaivable(engine,loop) ? {mode,reason:'REVIEW_WAIVED'} : null;
    } catch { return null; }
  }
  function snapshot() {
    if (initialized && state === "external" && !pending) {
      const owner = readOwnedLock(root, "loop.lock.d");
      if (!owner || owner.status === "dead")
        reconcileFailure("SESSION_RECOVERABLE");
    }

    let epoch = null;
    if (current) {
      try {
        epoch = createHash("sha256")
          .update(
            read(path.join(current.sessionDir, "state.json")).sessionToken,
          )
          .digest("hex");
      } catch {}
    }
    let publicState = state;
    const pendingDecision = session?.loop.pendingDecision ?? null;
    const diagnosticCheck = pendingDecision?.schemaVersion === 3 ? {ok:true} : pendingDecision ? validateDiagnostics(pendingDecision.diagnostics, pendingDecision) : null;
    const diagnostics = diagnosticCheck?.ok && !pendingDecision.diagnosticsQuarantined ? pendingDecision.diagnostics : null;
    const rejection = diagnostics?.lastRejection ? projectRejectionForSink(diagnostics.lastRejection, pendingDecision) : null;
    if (session && state === 'playing' && session.loop.playState === 'paused') publicState = 'paused';
    // One read serves the finalizing check and the notices projection (loop-state
    // carries up to 5,000 metrics, so it is not free to parse twice per poll).
    let loopState = null;
    if (current?.sessionDir) {
      try { loopState = read(path.join(current.sessionDir, "loop-state.json")); } catch {}
    }
    if (session && state === "playing"
      && (["finalizing", "review_generated", "review_published"].includes(loopState?.phase)
        || session.loop.gameOverPending === true))
      publicState = "finalizing";
    const exit=abortTarget();
    // #288: the waiver settles the result without its review; the lobby names that.
    const recoveryExit=exit ? {mode:exit.mode,...(exit.reason==='REVIEW_WAIVED' ? {waivesReview:true} : {})} : null;
    const progress = lobbyProgress(publicState, loopState);
    return {
      instanceId,
      appRevision: revision,
      state: publicState,
      gameId: current?.gameId ?? null,
      selectionVersion: current?.selectionVersion ?? 0,
      gameEpoch: epoch,
      setup: currentSetup(),
      defaultSetup,
      pendingDecision: pendingDecision ? {
        decisionId: pendingDecision.decisionId, generation:pendingDecision.generation, status: pendingDecision.status,
        code: projectPublicCode(pendingDecision.code ?? null), softWait: pendingDecision.softWait === true,
        closeConfirmed: pendingDecision.closeConfirmed === true,
        retryable: pendingDecision.schemaVersion === 3 ? pendingDecision.retryable === true : true,
        diagnostics: diagnostics ? {detail:diagnostics.detail ?? null, corrections:diagnostics.corrections,
          lastRejection:rejection ? {action:rejection.projection.action, amount:rejection.projection.amount ?? null, detail:rejection.detail} : null} : null,
        diagnosticsQuarantined: pendingDecision.diagnosticsQuarantined === true || !diagnosticCheck.ok,
        retryWillCorrect: retryWillCorrect(pendingDecision),
        freshSessionAvailable: !closed && initialized && publicState === 'paused' && pendingDecision.status === 'recovery_required' && pendingDecision.closeConfirmed === true && currentSetup()?.opponentRuntime === 'llm',
        freshSessionAuthorized: !!pendingDecision.freshAuthorization && typeof pendingDecision.freshAuthorization === 'object',
      } : null,
      allowedCommands:
        closed || !initialized ? [] : (ALLOWED_COMMANDS[publicState] ?? []).filter((kind) =>
          pendingDecision?.schemaVersion === 3 && pendingDecision.status === 'unsafe' ? pendingDecision.code === 'JEV_ENGINE_APPLY_UNCONFIRMED' && kind === 'end'
            : pendingDecision?.schemaVersion === 3 && pendingDecision.status === 'recovery_required' && !pendingDecision.retryable ? kind === 'end'
            : kind === 'retry-decision' ? pendingDecision?.status === 'recovery_required' && pendingDecision.closeConfirmed === true
            : kind === 'resume' && publicState === 'paused' ? !pendingDecision
            : publicState === 'error' && ['end','restart'].includes(kind) ? !!recoveryExit && (kind!=='restart' || currentSetup()!==null) : true),
      pendingRequestId: pending?.requestId ?? null,
      // #273/#274: a host sees only codes this repository defines; a child's or adapter's own
      // text is 'UNLISTED' (the raw value stays inside this process).
      error: projectPublicCode(error),
      errorDetail: state === "error" ? publicDetail(errorDetail) : null,
      recoveryExit,
      ...progress,
    };
  }
  // Additive host-only progress fields (/api/app). While starting, read only
  // the launching loop: `current` still names the previous game until
  // launchTracked returns, so its notices must not leak into the boot screen.
  function lobbyProgress(publicState, loopState) {
    const guard = (read) => { try { return read(); } catch { return null; } };
    let boot = null, notices = null, pausing = null, upperStatus = null;
    if (publicState === "starting") {
      const loopBoot = guard(() => startingLoop?.bootStage ?? null);
      const probe = loopBoot?.probe && ["claude", "codex", "grok"].includes(loopBoot.probe.runtime)
        ? { tier: loopBoot.probe.tier === "upper" ? "upper" : "player", runtime: loopBoot.probe.runtime,
          round: Number.isSafeInteger(loopBoot.probe.round) ? loopBoot.probe.round : 0,
          ok: typeof loopBoot.probe.ok === "boolean" ? loopBoot.probe.ok : null,
          elapsedMs: Number.isFinite(loopBoot.probe.elapsedMs) ? Math.max(0, Math.round(loopBoot.probe.elapsedMs)) : 0 }
        : null;
      boot = {
        stage: loopBoot?.stage ?? "preparing",
        startedAt: stateSince,
        stageAt: loopBoot?.stageAt ?? stateSince,
        ...(probe ? { probe } : {}),
      };
      notices = startingLoop ? guard(() => startingLoop.noticesProjected ?? null) : null;
    } else if (loopState) {
      notices = projectNotices(loopState.notices);
    }
    if (publicState === "pausing" && session) {
      pausing = { since: stateSince, waitingFor: guard(() => session.loop.pauseProgress ?? null) };
    }
    if (session && ["playing", "pausing", "paused", "finalizing"].includes(publicState)) {
      const status = guard(() => session.loop.upperStatus ?? null);
      upperStatus = ["probing", "ready", "unavailable"].includes(status) ? status : null;
    }
    return { boot, notices, pausing, upperStatus };
  }
  const save = (row) =>
    writeJsonAtomic(path.join(journalDir, `${row.requestId}.json`), row);
  const sameCurrent = (expected) => {
    const actual = resolveCurrentSession(root);
    if (
      (actual?.gameId ?? null) !== expected.expectedGameId ||
      (actual?.selectionVersion ?? 0) !== expected.expectedSelectionVersion
    )
      throw controlError("CURRENT_CHANGED");
  };
  async function launchTracked(args, options) {
    let launched;
    try { launched=await launchSession(args,options); return launched; }
    finally {
      if (launched) startingLoop=null;
      else {
        try {
          const lock=readOwnedLock(root,'loop.lock.d');
          if (!lock || lock.status==='dead') startingLoop=null;
        } catch { /* An unverified owner keeps the recovery gate closed. */ }
      }
    }
  }
  function observeRun(launched) {
    session = launched;
    current = resolveCurrentSession(root);
    runPromise = launched.loop
      .run()
      .then(async (result) => {
        await launched.loop.requestStop();
        if (session === launched) {
          session = null;
          emit(result?.phase === "aborted" ? "ended" : "completed");
        }
        return result;
      })
      .catch(async (err) => {
        let cleanupConfirmed = true;
        // #395: each failure's code is read once, for the headline and the detail alike; a read that throws is no
        // code, so no read keeps the cleanup below from being tried.
        let code = errorFieldOf(err, "code");
        // #273: the failure that ended the run, kept beside a cleanup failure that follows.
        const runFailure = launched.loop.runFailure ?? { code };
        let cleanupCode = null;
        try {
          await launched.loop.requestStop();
        } catch (cleanup) {
          cleanupCode = errorFieldOf(cleanup, "code") ?? null;
          // #192 L2 x #197: a lost or unverifiable loop lock means this instance could not
          // record the cleanup, not that the lock is the failure worth reporting. Keep the
          // original run error in that case; every other cleanup failure still replaces it.
          if (cleanupCode !== 'LOOP_LOCK_LOST') {
            err = cleanup;
            code = cleanupCode;
          }
          cleanupConfirmed = false;
        }
        if (session === launched) {
          if (cleanupConfirmed) session = null;
          emit("error", code ?? "SESSION_FAILED", failureDetail(runFailure, cleanupCode));
        }
        throw err;
      });
    runPromise.catch(() => {});
  }
  async function start(row, { recover = false } = {}) {
    const setup = row.setup;
    const args = { ...setupToArgs(setup, root), port: 0, playerRuntime, ...(row.jevConfig ? {jevConfig:validateJevConfig(row.jevConfig)} : {}) };
    const launched = await launchTracked(args, {
      resolver,
      onLoop: async (loop) => {
        startingLoop = loop;
        if (closed) {
          await loop.requestStop();
          throw controlError("APP_STOPPING");
        }
      },
      loopOptions: {
        controlProtocolVersion: 1,
        startPaused: recover,
        appSetup: setup,
        pace: setup?.pace ?? "instant",
        ...(setup?.resultHoldSec !== undefined ? { resultHoldSec: setup.resultHoldSec } : {}),
        actionTimeoutMs: actionTimeoutMsFor(setup),
      },
      onReserve: (previous) => {
        // This comparison runs while the launcher owns loop.lock.d.
        sameCurrent(row);
        row.reservation ??= {
          gameId: randomUUID(),
          selectionVersion: (previous?.selectionVersion ?? 0) + 1,
        };
        save(row);
        return row.reservation;
      },
    });
    startingLoop = null;
    current = resolveCurrentSession(root);
    writeJsonAtomic(setupFile(), setup);
    observeRun(launched);
    if (recover) {
      const paused = await launched.loop.pause();
      if (!["paused", "finalizing"].includes(paused.state))
        throw controlError("SESSION_STOPPED");
      emit(paused.state);
    } else emit("playing");
  }
  function consumeEndedLaunch(launched) {
    if (launched.resumed?.code!=='GAME_ENDED') return false;
    // A terminal launch has released its lock. Never relabel a newly selected
    // game with this launch's outcome; publication remains bound to its target.
    sameCurrent({expectedGameId:launched.gameId,expectedSelectionVersion:launched.selectionVersion});
    current={gameId:launched.gameId,selectionVersion:launched.selectionVersion,sessionDir:launched.sessionDir};
    session=null;
    emit('ended');
    return true;
  }
  async function recoverPaused() {
    const setup = readSetupFile();
    const launched = await launchTracked(
      { storeDir: root, resume: true, port: 0, playerRuntime },
      {
        resolver,
        onLoop: async (loop) => {
          startingLoop = loop;
          if (closed) {
            await loop.requestStop();
            throw controlError("APP_STOPPING");
          }
        },
        loopOptions: {
          controlProtocolVersion: 1,
          startPaused: true,
          actionTimeoutMs: actionTimeoutMsFor(setup),
          pace: setup?.pace ?? "instant",
          ...(setup?.resultHoldSec !== undefined ? { resultHoldSec: setup.resultHoldSec } : {}),
        },
      },
    );
    startingLoop = null;
    if (consumeEndedLaunch(launched)) return false;
    current = resolveCurrentSession(root);
    const phase = read(path.join(current.sessionDir, "loop-state.json")).phase;
    if (["aborted", "done"].includes(phase)) {
      await launched.loop.run();
      await launched.loop.requestStop();
      session = null;
      emit(phase === "aborted" ? "ended" : "completed");
      return false;
    }
    observeRun(launched);
    if (
      ["finalizing", "review_generated", "review_published"].includes(phase)
    ) {
      emit("finalizing");
      return false;
    }
    const paused = await launched.loop.pause();
    if (!["paused", "finalizing"].includes(paused.state))
      throw controlError("SESSION_STOPPED");
    emit(paused.state);
    return paused.state === "paused";
  }
  async function abortUnrecoverable(row) {
    const recovery=row.recovery;
    if (session || startingLoop || recovery?.kind!=='abort-unrecoverable'
      || !['abort','finalize'].includes(recovery.mode)) throw controlError('INVALID_TRANSITION');
    const launched=await launchTracked({storeDir:root,resume:true,port:0,playerRuntime,
      expectedCurrent:{gameId:recovery.gameId,selectionVersion:recovery.selectionVersion,gameEpoch:recovery.gameEpoch}}, {
      resolver,
      onLoop:async loop=>{startingLoop=loop;if(closed){await loop.requestStop();throw controlError('APP_STOPPING');}},
      loopOptions:{controlProtocolVersion:1,abortUnrecoverable:{operationId:row.requestId,reason:row.recovery?.reason ?? 'BAD_PLAYER_RECOVERY'}},
    });
    if (consumeEndedLaunch(launched)) return;
    observeRun(launched);
    emit('finalizing');
    await runPromise;
  }
  function reconcileFailure(code, detail = null) {
    try {
      current = resolveCurrentSession(root);
      if (session && !session.loop.stopping) {
        const playing = session.loop.playState;
        if (["playing", "paused"].includes(playing)) {
          emit(playing, code);
          return;
        }
      }
      const lock = readOwnedLock(root, "loop.lock.d");
      if (lock && lock.status !== "dead") {
        emit(lock.pid === process.pid ? "error" : "external", code, detail);
        return;
      }
      if (!current) {
        emit("lobby", code);
        return;
      }
      const engine = read(path.join(current.sessionDir, "state.json"));
      const loopFile = path.join(current.sessionDir, "loop-state.json");
      const loop = fs.existsSync(loopFile) ? read(loopFile) : null;
      if (engine.result === "abort" && loop?.aborting) {
        emit("error", code, detail);
        return;
      }
      if (engine.result === "abort") {
        emit("ended", code);
        return;
      }
      if (loop?.phase === "done") {
        emit("completed", code);
        return;
      }
      emit("error", code, detail);
    } catch {
      emit("error", code ?? "SESSION_UNAVAILABLE", detail);
    }
  }
  const RESUMED_STATES = ["playing", "paused", "finalizing", "completed", "ended"];
  // #273: retry the cleanup a failed loop could not confirm. On failure ownership stays with
  // the retained session and the error names both the failure that ended the run and the
  // cleanup failure that still blocks it.
  async function settleRetainedSession() {
    const retained = session;
    const runFailure = retained.loop.runFailure ?? null;
    emit("stopping");
    try {
      await retained.loop.requestStop();
    } catch (cleanup) {
      throw retainedCleanupError(cleanup, runFailure);
    }
    if (session === retained) session = null;
  }
  // #273: a launch whose bootstrap/recovery failed and whose cleanup could not be confirmed
  // keeps its loop in `startingLoop` (it still owns the loop lock and maybe children). It is
  // owned work like a retained session: resume retries its cleanup first and keeps it on
  // every unconfirmed result; only a confirmed stop lets a replacement launch.
  async function settleRetainedLaunch() {
    const retained = startingLoop;
    const runFailure = retained.runFailure ?? null;
    emit("stopping");
    try {
      await retained.requestStop();
    } catch (cleanup) {
      throw retainedCleanupError(cleanup, runFailure);
    }
    if (startingLoop === retained) startingLoop = null;
  }
  // The run and cleanup failure of a launch that left its loop retained, for the error state.
  // The launch's headline is its run failure when the cleanup was refused as LOOP_LOCK_LOST
  // (the loop keeps that refusal beside it as `cleanupFailure`); otherwise the thrown error is
  // the cleanup failure itself. Either way the cleanup column names the actual cleanup outcome.
  // `code`: the thrown error's code as the command already read it (#395), which is the cleanup column's code when
  // that error is the cleanup failure itself.
  const retainedLaunchDetail = (err, code) => {
    if (session || !startingLoop) return null;
    const lockRefusal = errorFieldOf(err, "cleanupFailure");
    return lockRefusal !== undefined && lockRefusal !== null
      ? failureDetail(startingLoop.runFailure ?? null, errorFieldOf(lockRefusal, "code") ?? null)
      : failureDetail(startingLoop.runFailure ?? null, code ?? null);
  };
  async function execute(row) {
    try {
      sameCurrent(row);
      if (row.recovery?.kind==='abort-unrecoverable') {
        await abortUnrecoverable(row);
        if (row.kind==='restart') {emit('starting');await start(row);}
      } else if (row.kind === "start") {
        emit("starting");
        await start(row);
      } else if (row.kind === "pause") {
        emit("pausing");
        const paused = await session.loop.pause();
        if (!["paused", "finalizing"].includes(paused.state))
          throw controlError("SESSION_STOPPED");
        emit(paused.state);
      } else if (row.kind === 'retry-decision') {
        if (!session) throw controlError('SESSION_STOPPED');
        await session.loop.retryDecision(row.decisionId, {freshAuthorization: row.freshSession ? {source:'app',requestId:row.requestId} : null});
        emit('playing');
      } else if (row.kind === "resume") {
        // #273: a session kept in `error` is a loop whose cleanup could not be confirmed (it
        // still owns its children or relay). Resuming it first re-checks that cleanup; only
        // a confirmed one lets recovery launch, and nothing else may stand in for it.
        if (session && state === "error") await settleRetainedSession();
        else if (!session && startingLoop) await settleRetainedLaunch();
        if (!session) {
          // Shutdown may have begun while cleanup was retried; it forbids any new launch. The
          // caller's selector must still name the game this cleanup released.
          if (closed) throw controlError("APP_STOPPING");
          sameCurrent(row);
          emit("starting");
          await recoverPaused();
        }
        if (session?.loop.playState === "paused") {
          if (session.loop.pendingDecision) emit('paused');
          else {
            const resumed = session;
            await resumed.loop.resumePlay();
            // The run may already have failed again; that failure is the answer, not "playing".
            if (session === resumed && state !== "error") emit("playing");
          }
        }
        // A command that changed nothing must not be recorded as success.
        if (!RESUMED_STATES.includes(state)) {
          // The failure already reported for this state (run and cleanup detail) stays the answer.
          throw Object.assign(controlError(state === "error" && error ? error : "RESUME_NOT_APPLIED"), {
            errorDetail: state === "error" ? errorDetail : null,
          });
        }
      } else {
        if (state === "paused" || session) {
          emit("stopping");
          await session.loop.endGame(row.requestId);
          await runPromise;
        }
        if (row.kind === "end") {
          emit("ended");
        } else {
          // Preserve the caller's selector CAS across cleanup; an external loop can win here.
          emit("starting");
          await start(row);
        }
      }
      if (row.roomLocked && START_KINDS.includes(row.kind) && current?.gameId) {
        safeBind(current.gameId);
      }
      row.status = "succeeded";
      delete row.diagnostic;
      row.result = snapshot();
    } catch (err) {
      settleRoomAfterFailure(row, { bindWhen: row.roomLocked });
      row.status = "failed";
      // #395: the error's code is read once, for the row, its diagnostic and the cleanup detail.
      const code = errorFieldOf(err, "code");
      row.error = projectPublicCode(code ?? "COMMAND_FAILED");
      recordFailureDiagnostic(row, err);
      reconcileFailure(row.error, errorFieldOf(err, "errorDetail") ?? retainedLaunchDetail(err, code));
    } finally {
      row.completedAt = new Date().toISOString();
      save(row);
      pending = null;
      // After the save: if it fails, the app stops and the next initialize settles
      // the still-accepted row (and its room lock) again.
      releaseDeferredRoom(row);
      revision++;
      onChange(snapshot());
    }
  }
  function command(body) {
    validateCommand(body);
    const normalized = { ...body };
    if (["start", "replace-current"].includes(body.kind))
      normalized.setup = normalizeSetup(body.setup);
    // Stable deep encoding: setup's key order must not change request identity.
    // Payload is the client surface — room injection must not change identity.
    const payload = canonical(normalized);
    const file = path.join(journalDir, `${body.requestId}.json`);
    if (fs.existsSync(file)) {
      const old = read(file);
      if (old.payload !== payload) throw controlError("REQUEST_ID_CONFLICT");
      // An idempotent replay is a receipt like any other: projected, never the raw row.
      return publicReceipt(old);
    }
    if (closed) throw controlError("APP_STOPPING");
    if (pending) throw controlError("COMMAND_PENDING");
    if (
      body.expectedInstanceId !== instanceId ||
      body.expectedAppRevision !== revision
    )
      throw controlError("STALE_APP");
    sameCurrent(body);
    if (!snapshot().allowedCommands.includes(body.kind))
      throw controlError("INVALID_TRANSITION");
    if (["resume", "retry-decision"].includes(body.kind)) {
      requireBoundRoom(readSetupFile());
    }
    let setup = body.kind === "restart" ? currentSetup() : normalized.setup;
    if (["restart", "replace-current", "start"].includes(body.kind) && !setup)
      throw controlError("SETUP_UNAVAILABLE");
    let roomLocked = false;
    if (shouldLockRoom(body.kind)) {
      let locked;
      try {
        locked = room.lockForStart({ requestId: body.requestId });
        roomLocked = true;
        const source = body.kind === "restart" ? currentSetup() : body.setup;
        setup = injectFromLock(source, locked);
      } catch (err) {
        if (roomLocked) safeUnlock(body.requestId);
        throw err;
      }
    }
    // Issue 406: a new game's chip total is checked over the roster resolved here (the
    // room's participants included) before the command is accepted: a replacement or a
    // restart that the launcher would refuse must not end the current game first.
    if (setup && ["restart", "replace-current", "start"].includes(body.kind)) {
      try {
        assertNewSetup(setup);
      } catch (error) {
        if (roomLocked) safeUnlock(body.requestId);
        throw error;
      }
    }
    let jevConfig;
    try {
      // A same-setup restart is a new game: a known older descriptor starts on the current one.
      if (setup?.opponentRuntime === 'jev') jevConfig = body.kind === 'restart'
        ? rollForwardJevConfig(read(path.join(current.sessionDir, 'state.json')).config.jev).config
        : validateJevConfig(JEV_CONFIG);
    } catch (error) { if (roomLocked) safeUnlock(body.requestId); throw error; }
    const row = {
      ...normalized,
      ...(jevConfig ? {jevConfig} : {}),
      setup,
      payload,
      roomLocked,
      status: "accepted",
      acceptedAt: new Date().toISOString(),
    };
    if (state==='error' && ['end','restart'].includes(body.kind)) {
      const recoveryExit=abortTarget();
      if (!recoveryExit) throw controlError('INVALID_TRANSITION');
      row.recovery={kind:'abort-unrecoverable',mode:recoveryExit.mode,gameId:current.gameId,
        selectionVersion:current.selectionVersion,gameEpoch:snapshot().gameEpoch,
        reason: recoveryExit.reason ?? (error === 'ROOM_UNBOUND' ? 'ROOM_UNBOUND' : 'BAD_PLAYER_RECOVERY')};
    }
    try {
      save(row);
    } catch (err) {
      if (roomLocked) safeUnlock(body.requestId);
      throw err;
    }
    pending = row;
    revision++;
    onChange(snapshot());
    queueMicrotask(() => {
      void execute(row).catch(async () => {
        pending = null;
        closed = true;
        emit("error", "COMMAND_PERSISTENCE_FAILED");
        try {
          await session?.loop.requestStop();
        } catch {
          /* preserve ownership on unconfirmed cleanup */
        }
      });
    });
    return publicReceipt(row);
  }
  // Issue 406: the game loop's new-game check over a setup whose roster is resolved,
  // answered as the setup error the lobby shows.
  // `jevConfig`: the descriptor a journaled row carries for its game, which start(row) validates.
  function assertNewSetup(setup, jevConfig) {
    try {
      // start(row) validates a descriptor the row carries whatever its runtime: so does this.
      if (jevConfig) validateJevConfig(jevConfig);
      assertNewGameRules({ ...setupToArgs(setup), ...(jevConfig ? { jevConfig } : {}) });
    } catch (error) {
      throw error?.code === "USAGE" ? setupError(error.field ?? "stack") : error;
    }
  }
  async function initialize() {
    try {
      current = resolveCurrentSession(root);
      const rows = fs
        .readdirSync(journalDir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => read(path.join(journalDir, f)));
      const unfinished = rows.filter((r) => r.status === "accepted");
      try {
        room.recover({
          current,
          players: readPlayers(),
          unfinishedRow: unfinished.length === 1 ? unfinished[0] : null,
          gameTerminal: currentIsTerminal(),
          gameSpectatorCards: gameSpectatorCards(),
        });
      } catch {
        /* no room yet */
      }
      if (unfinished.length > 1) {
        emit("error", "RECOVERY_REQUIRED");
        return snapshot();
      }
      if (unfinished.length === 1) {
        const row = unfinished[0];
        pending = row;
        try {
          const reservedCurrent =
            row.reservation &&
            current?.gameId === row.reservation.gameId &&
            current.selectionVersion === row.reservation.selectionVersion;
          if (!reservedCurrent) sameCurrent(row);
          const lock = readOwnedLock(root, "loop.lock.d");
          if (lock && lock.status !== "dead") throw controlError("ACTIVE_GAME");
          if (reservedCurrent) {
            if (!readSetupFile()) writeJsonAtomic(setupFile(), row.setup);
            if (row.roomLocked || setupHasParticipants(row.setup)) safeBind(current.gameId);
            await recoverPaused();
          } else if (row.recovery?.kind==='abort-unrecoverable') {
            // A row accepted before this check existed (issue 406) is checked before
            // anything is ended for it.
            if (row.kind === 'restart') assertNewSetup(row.setup, row.jevConfig);
            await abortUnrecoverable(row);
            if (row.kind==='restart') {
              await start(row,{recover:true});
              if (row.roomLocked || setupHasParticipants(row.setup)) safeBind(current.gameId);
            }
          } else if (row.kind === "start") {
            await start(row, { recover: true });
            if (row.roomLocked || setupHasParticipants(row.setup)) safeBind(current.gameId);
          }
          else {
            await recoverPaused();
            // The recovered game stays parked when a row accepted before this check
            // existed (issue 406) names a game the launcher would refuse.
            if (["restart", "replace-current"].includes(row.kind)) assertNewSetup(row.setup, row.jevConfig);
            if (["end", "restart", "replace-current"].includes(row.kind)) {
              if (session) {
                emit("stopping");
                await session.loop.endGame(row.requestId);
                await runPromise;
              }
              if (row.kind === "end") emit("ended");
              else {
                await start(row, { recover: true });
                if (row.roomLocked || setupHasParticipants(row.setup)) safeBind(current.gameId);
              }
            }
            // A crash-restored resume is parked; opening the app never silently plays.
          }
          row.status = row.kind === "retry-decision" ? "failed" : "succeeded";
          delete row.diagnostic;
          if (row.kind === "retry-decision") row.error = "RETRY_NOT_APPLIED";
          row.result = snapshot();
        } catch (err) {
          settleRoomAfterFailure(row, { bindWhen: row.roomLocked || setupHasParticipants(row.setup) });
          row.status = "failed";
          // #395: the error's code is read once, for the row, its diagnostic and the cleanup detail.
          const code = errorFieldOf(err, "code");
          row.error = projectPublicCode(code ?? "RECOVERY_REQUIRED");
          recordFailureDiagnostic(row, err);
          reconcileFailure(row.error, errorFieldOf(err, "errorDetail") ?? retainedLaunchDetail(err, code));
        } finally {
          row.completedAt = new Date().toISOString();
          save(row);
          pending = null;
          releaseDeferredRoom(row);
          revision++;
        }
        return snapshot();
      }
      if (!current) {
        emit("lobby");
        return snapshot();
      }
      const lock = readOwnedLock(root, "loop.lock.d");
      if (lock && lock.status !== "dead") {
        emit("external", "ACTIVE_GAME");
        return snapshot();
      }
      const engine = read(path.join(current.sessionDir, "state.json"));
      const loopState = fs.existsSync(
        path.join(current.sessionDir, "loop-state.json"),
      )
        ? read(path.join(current.sessionDir, "loop-state.json"))
        : null;
      if (engine.result === "abort" && loopState?.aborting) {
        emit("error", "SESSION_RECOVERABLE");
        return snapshot();
      }
      if (engine.result === "abort") {
        emit("ended");
        return snapshot();
      }
      if (loopState?.phase === "done") {
        emit("completed");
        return snapshot();
      }
      // Attaching never resumes play implicitly, nor invokes a model until requested.
      emit("error", "SESSION_RECOVERABLE");
      return snapshot();
    } finally {
      initialized = true;
      revision++;
    }
  }
  async function close() {
    closed = true;
    revision++;
    const deadline =
      Date.now() + (process.platform === "win32" ? 300000 : 120000);
    // #192 L2 x #197: shutting down releases this process's own resources. A loop whose lock
    // can no longer be verified refuses to record its stop (LOOP_LOCK_LOST) — that lock is
    // not ours to release, and it must not turn an ordinary close into a failure. Every other
    // stop failure still surfaces.
    const stopQuietly = async (loop) => {
      if (!loop) return;
      try {
        await loop.requestStop();
      } catch (error) {
        if (error?.code !== 'LOOP_LOCK_LOST') throw error;
      }
    };
    // Stop first: this cancels waits, resolves pending pauses and interrupts bootstrap.
    await Promise.all([stopQuietly(session?.loop), stopQuietly(startingLoop)]);
    while (pending) {
      if (Date.now() >= deadline) throw controlError("APP_STOP_UNCONFIRMED");
      await new Promise((r) => setTimeout(r, 20));
    }
    await stopQuietly(startingLoop);
    if (session) {
      await stopQuietly(session.loop);
      await runPromise.catch(() => {});
    }
  }
  return {
    initialize,
    initializationFailed(error) {
      closed = true;
      emit("error", error?.code ?? "APP_INIT_FAILED");
    },
    snapshot,
    command,
    close,
    room,
    setPrefill(value) {
      defaultSetup = normalizeSetup(value);
      revision++;
      onChange(snapshot());
    },
    get current() {
      return current;
    },
    get session() {
      return session;
    },
    receipt(id) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw controlError("BAD_COMMAND");
      // Rows written before this boundary existed may carry raw codes; the same projection
      // every public return path uses applies on the way out.
      return publicReceipt(read(path.join(journalDir, `${id}.json`)));
    },
  };
}
