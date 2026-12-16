import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writePrivateJson, readPrivateJson } from './app-files.js';
import { validateParticipantName } from '../shared/seat-roles.js';

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const FILE = ['.app', 'room.json'];
export const SPECTATOR_CAPACITY = 20;

// Issue 430: what a spectating audience is shown. A room stores the key only for 'public'
// (an absent key is 'all', as every room before it was), and cannot change it once open.
const SPECTATOR_CARDS = ['all', 'public'];
const spectatorCardsOf = (room) => (room?.spectatorCards === 'public' ? 'public' : 'all');
// A game's value (all for an absent key) against the room's; undefined = the game's value is unknown,
// which only an all room accepts.
const valueMatches = (room, value) => (value === undefined ? spectatorCardsOf(room) === 'all' : value === spectatorCardsOf(room));

function coded(code, message) {
  return Object.assign(new Error(message || code), { code });
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function randomCode(random) {
  const bytes = random ? random(8) : randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i += 1) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

function randomToken(random) {
  const bytes = random ? random(32) : randomBytes(32);
  return Buffer.from(bytes).toString('hex');
}

function normalizeCode(value) {
  return String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function codesEqual(left, right) {
  const a = Buffer.from(normalizeCode(left));
  const b = Buffer.from(normalizeCode(right));
  if (a.length !== 8 || b.length !== 8 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function displayCode(code) {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function createRoomManager({
  storeDir,
  now = () => new Date(),
  random,
  writeThrottleMs = 5000,
  onRevoke = () => {},
} = {}) {
  if (!storeDir) throw new Error('storeDir required');
  const file = path.join(storeDir, ...FILE);
  let memory = null;
  let lastWrite = 0;
  let pendingTouch = false;
  const revokeListeners = [];
  function notifyRevoke(event) {
    try { onRevoke(event); } catch { /* constructor hook must not break room ops */ }
    for (const fn of revokeListeners) {
      try { fn(event); } catch { /* listener errors must not break room ops */ }
    }
  }

  const iso = () => now().toISOString();

  function load() {
    if (memory) return memory;
    try {
      memory = readPrivateJson(file);
    } catch {
      memory = null;
    }
    if (memory) {
      if (![1, 2].includes(memory.schemaVersion) || !Array.isArray(memory.participants)
        || (memory.spectatorCards !== undefined && memory.spectatorCards !== 'public')) {
        memory = null;
        throw coded('ROOM_SCHEMA_INVALID');
      }
      const restored = structuredClone(memory);
      memory = null;
      for (const row of restored.participants) {
        if (restored.schemaVersion === 1) {
          if (row.roomRole !== undefined) throw coded('ROOM_SCHEMA_INVALID');
          row.roomRole = 'seated';
        }
        if (!['seated', 'spectator'].includes(row.roomRole)) throw coded('ROOM_SCHEMA_INVALID');
        row.viewerGeneration ??= 1;
      }
      restored.schemaVersion = 2;
      restored.revision ??= 0;
      memory = restored;
    }
    return memory;
  }

  function save(room, { force = false } = {}) {
    const t = now().getTime();
    if (!force && t - lastWrite < writeThrottleMs) {
      memory = room;
      pendingTouch = true;
      return room;
    }
    room.updatedAt = iso();
    if (force) room.revision = (room.revision ?? 0) + 1;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writePrivateJson(file, room);
    lastWrite = t;
    pendingTouch = false;
    memory = room;
    return room;
  }

  function requireRoom() {
    const room = load();
    if (!room) throw coded('ROOM_NOT_FOUND', '룸이 없습니다.');
    return structuredClone(room);
  }

  function activeParticipants(room) {
    return (room.participants ?? []).filter((row) => row.status === 'active');
  }

  function seatedParticipants(room) {
    return activeParticipants(room).filter(row => row.roomRole === 'seated');
  }

  function hostView() {
    const room = load();
    if (!room) return null;
    const active = seatedParticipants(room);
    const spectators = activeParticipants(room).filter(row => row.roomRole === 'spectator');
    const capacity = Math.max(0, (room.totalSeats ?? 9) - 1);
    const lockedAddresses = Object.keys(room.joinFailures ?? {}).length;
    return {
      status: room.status,
      roomId: room.roomId,
      revision: room.revision,
      errorCode: room.errorCode ?? null,
      hostName: room.hostName,
      totalSeats: room.totalSeats,
      actionTimeoutSec: room.actionTimeoutSec,
      ...(room.spectatorCards === 'public' ? { spectatorCards: 'public' } : {}),
      joinCode: displayCode(room.joinCode),
      tls: false,
      capacity,
      lockedAddresses,
      participants: active.map((row) => ({
        participantId: row.participantId,
        name: row.name,
        connected: now().getTime() - Date.parse(row.lastSeenAt ?? row.joinedAt) < 10_000,
        playerId: row.playerId ?? null,
      })),
      spectators: spectators.map(row => ({participantId:row.participantId,name:row.name,
        connected:now().getTime()-Date.parse(row.lastSeenAt ?? row.joinedAt)<10_000})),
      spectatorCapacity: SPECTATOR_CAPACITY,
      aiPreview: Math.max(0, room.totalSeats - 1 - active.length),
    };
  }

  function participantView(participantId) {
    const room = requireRoom();
    const me = room.participants.find((row) => row.participantId === participantId);
    if (!me || me.status !== 'active') throw coded('UNAUTHORIZED');
    return {
      status: room.status,
      roomId: room.roomId,
      revision: room.revision,
      hostName: room.hostName,
      totalSeats: room.totalSeats,
      ...(room.spectatorCards === 'public' ? { spectatorCards: 'public' } : {}),
      me: { participantId: me.participantId, name: me.name, playerId: me.playerId ?? null,
        roomRole:me.roomRole,viewerGeneration:me.viewerGeneration },
      canRequestSeat: room.status === 'open' && me.roomRole === 'spectator' && seatedParticipants(room).length < room.totalSeats - 1,
      spectatorCount: activeParticipants(room).filter(row => row.roomRole === 'spectator').length,
      participants: activeParticipants(room).map((row) => ({
        name: row.name,
        roomRole: row.roomRole,
        connected: now().getTime() - Date.parse(row.lastSeenAt ?? row.joinedAt) < 10_000,
        me: row.participantId === participantId,
      })),
    };
  }

  function open({ hostName = '호스트', totalSeats = 9, actionTimeoutSec = 60, spectatorCards } = {}) {
    if (load() && !['closed', 'error'].includes(load().status)) throw coded('ROOM_EXISTS');
    if (!Number.isInteger(totalSeats) || totalSeats < 2 || totalSeats > 9) throw coded('INVALID_SETUP');
    if (actionTimeoutSec !== 0 && (actionTimeoutSec < 10 || actionTimeoutSec > 600)) throw coded('INVALID_SETUP');
    if (spectatorCards !== undefined && !SPECTATOR_CARDS.includes(spectatorCards)) throw coded('INVALID_SETUP');
    const room = {
      schemaVersion: 2,
      revision: 0,
      roomId: randomBytes(16).toString('hex'),
      status: 'open',
      errorCode: null,
      createdAt: iso(),
      updatedAt: iso(),
      hostName,
      totalSeats,
      actionTimeoutSec,
      ...(spectatorCards === 'public' ? { spectatorCards } : {}),
      joinCode: randomCode(random),
      codeRotatedAt: iso(),
      joinFailures: {},
      publicOrigin: null,
      lock: { requestId: null, boundGameId: null, previous: null },
      participants: [],
    };
    return save(room, { force: true });
  }

  function join({ code, name, addr, game } = {}) {
    const room = requireRoom();
    const spectator = room.status === 'locked' && ['playing','paused'].includes(game?.state)
      && Boolean(room.lock?.boundGameId) && room.lock.boundGameId === game?.gameId && !game.pendingRequestId;
    if (room.status === 'locked' && !spectator) throw coded('ROOM_LOCKED', '게임 준비 중입니다. 잠시 후 다시 시도하세요.');
    if (room.status !== 'open' && !spectator) throw coded('ROOM_NOT_FOUND');
    if (game?.pendingRequestId) throw coded('ROOM_LOCKED');
    const failures = room.joinFailures[addr] ?? [];
    const windowStart = now().getTime() - 10 * 60 * 1000;
    const recent = failures.map((t) => Date.parse(t)).filter((t) => t >= windowStart);
    if (recent.length >= 10) throw coded('JOIN_LOCKED');
    if (!codesEqual(code, room.joinCode)) {
      room.joinFailures[addr ?? 'unknown'] = [...recent.map((t) => new Date(t).toISOString()), iso()];
      save(room, { force: true });
      throw coded('BAD_CODE');
    }
    try {
      validateParticipantName(name, { hostName: room.hostName });
    } catch (error) {
      const host = String(room.hostName ?? '').trim().toLowerCase();
      if (error?.code === 'BAD_CONFIG' && String(name ?? '').trim().toLowerCase() === host) {
        throw coded('NAME_TAKEN', error.message);
      }
      throw error;
    }
    const taken = activeParticipants(room).some((row) => row.name.toLowerCase() === name.trim().toLowerCase());
    if (taken) throw coded('NAME_TAKEN');
    if (spectator) {
      if (activeParticipants(room).filter(row => row.roomRole === 'spectator').length >= SPECTATOR_CAPACITY) throw coded('SPECTATOR_FULL');
    } else if (seatedParticipants(room).length >= room.totalSeats - 1) throw coded('ROOM_FULL');
    const token = randomToken(random);
    const participant = {
      participantId: randomBytes(16).toString('hex'),
      name: name.trim(),
      tokenSha256: sha256(token),
      tokenGeneration: 1,
      joinedAt: iso(),
      lastSeenAt: iso(),
      status: 'active',
      playerId: null,
      roomRole: spectator ? 'spectator' : 'seated',
      viewerGeneration: 1,
    };
    room.participants.push(participant);
    save(room, { force: true });
    return { participantToken: token, participantId: participant.participantId, roomId: room.roomId, roomRole:participant.roomRole };
  }

  function requestSeat(participantId, {expectedRoomId, expectedRevision} = {}) {
    const room = requireRoom();
    if (room.roomId !== expectedRoomId) throw coded('STALE_ROOM');
    if (room.status !== 'open') throw coded('ROOM_LOCKED');
    const row = activeParticipants(room).find(entry => entry.participantId === participantId);
    if (!row) throw coded('UNAUTHORIZED');
    if (row.roomRole === 'seated') return participantView(participantId);
    if (room.revision !== expectedRevision) throw coded('STALE_ROOM');
    if (seatedParticipants(room).length >= room.totalSeats - 1) throw coded('ROOM_FULL');
    row.roomRole = 'seated';
    row.playerId = null;
    row.boundGameId = null;
    row.viewerGeneration += 1;
    save(room, {force:true});
    notifyRevoke({participantId, previousGeneration:row.tokenGeneration});
    return participantView(participantId);
  }

  function authenticate(token) {
    const room = requireRoom();
    const digest = sha256(token);
    const row = room.participants.find((entry) => entry.tokenSha256 === digest && entry.status === 'active');
    if (!row) throw coded('UNAUTHORIZED');
    return row;
  }

  function rotateCode() {
    const room = requireRoom();
    if (!['open','locked'].includes(room.status)) throw coded('ROOM_NOT_FOUND');
    room.joinCode = randomCode(random);
    room.codeRotatedAt = iso();
    save(room, { force: true });
    return displayCode(room.joinCode);
  }

  function reissue(participantId) {
    const room = requireRoom();
    if (room.status === 'locked') throw coded('ROOM_LOCKED');
    const row = room.participants.find((entry) => entry.participantId === participantId && entry.status === 'active');
    if (!row) throw coded('UNAUTHORIZED');
    const previous = row.tokenGeneration;
    const token = randomToken(random);
    row.tokenSha256 = sha256(token);
    row.tokenGeneration += 1;
    save(room, { force: true });
    notifyRevoke({ participantId, previousGeneration: previous });
    return { token, link: `/join#rejoin=${token}` };
  }

  function remove(participantId) {
    const room = requireRoom();
    const row = room.participants.find((entry) => entry.participantId === participantId);
    if (!row) return;
    if (room.status === 'locked' && row.roomRole !== 'spectator') throw coded('ROOM_LOCKED');
    const previous = row.tokenGeneration;
    row.status = 'removed';
    row.tokenSha256 = sha256(randomToken(random));
    save(room, { force: true });
    notifyRevoke({ participantId, previousGeneration: previous });
  }

  // Caller must establish committed elimination; retain the game's recovery roster.
  function leaveEliminated(participantId) {
    const room = requireRoom();
    const row = seatedParticipants(room).find(entry => entry.participantId === participantId);
    if (!row || !room.lock?.boundGameId) throw coded('ROOM_LOCKED');
    const previous = row.tokenGeneration;
    row.tokenSha256 = sha256(randomToken(random));
    row.tokenGeneration += 1;
    row.lastSeenAt = new Date(0).toISOString();
    save(room, {force:true});
    notifyRevoke({participantId,previousGeneration:previous});
  }

  function update({ totalSeats, actionTimeoutSec, ...rest } = {}) {
    const room = requireRoom();
    if (room.status !== 'open') throw coded('ROOM_LOCKED');
    // The value is chosen when the room opens; to change it the host closes the room and opens another.
    if (Object.hasOwn(rest, 'spectatorCards')) throw coded('INVALID_SETUP');
    if (totalSeats !== undefined) {
      if (!Number.isInteger(totalSeats) || totalSeats < 2 || totalSeats > 9) throw coded('INVALID_SETUP');
      if (totalSeats < 1 + seatedParticipants(room).length) throw coded('INVALID_SETUP');
      room.totalSeats = totalSeats;
    }
    if (actionTimeoutSec !== undefined) room.actionTimeoutSec = actionTimeoutSec;
    save(room, { force: true });
    return room;
  }

  function close() {
    const room = requireRoom();
    if (room.status === 'locked') throw coded('ROOM_LOCKED');
    for (const row of room.participants) {
      if (row.status === 'active') notifyRevoke({ participantId: row.participantId, previousGeneration: row.tokenGeneration });
      row.status = 'removed';
    }
    room.status = 'closed';
    save(room, { force: true });
    memory = room;
    return room;
  }

  function lockForStart({ requestId } = {}) {
    const room = requireRoom();
    if (room.status === 'locked' && room.lock?.boundGameId) {
      const previous = { status: room.status, boundGameId: room.lock.boundGameId, requestId: room.lock.requestId };
      room.lock = { ...room.lock, requestId, previous };
      save(room, { force: true });
      return {
        roomId: room.roomId,
        hostName: room.hostName,
        actionTimeoutSec: room.actionTimeoutSec,
        ...(room.spectatorCards === 'public' ? { spectatorCards: 'public' } : {}),
        participants: seatedParticipants(room)
          .slice()
          .sort((a, b) => Date.parse(a.joinedAt) - Date.parse(b.joinedAt))
          .map((row) => ({ participantId: row.participantId, name: row.name })),
      };
    }
    if (room.status !== 'open') throw coded('ROOM_LOCKED');
    room.lock = {
      requestId,
      boundGameId: null,
      previous: { status: room.status, boundGameId: room.lock?.boundGameId ?? null, requestId: room.lock?.requestId ?? null },
    };
    room.status = 'locked';
    save(room, { force: true });
    return {
      roomId: room.roomId,
      hostName: room.hostName,
      actionTimeoutSec: room.actionTimeoutSec,
      ...(room.spectatorCards === 'public' ? { spectatorCards: 'public' } : {}),
      participants: seatedParticipants(room)
        .slice()
        .sort((a, b) => Date.parse(a.joinedAt) - Date.parse(b.joinedAt))
        .map((row) => ({ participantId: row.participantId, name: row.name })),
    };
  }

  function bind(gameId, players, options = {}) {
    const room = requireRoom();
    // A room never binds to a game that shows spectators something else than the room says.
    // A game value that is not given or could not be read (undefined) verifies only an all room.
    if (!valueMatches(room, options.spectatorCards)) throw coded('ROOM_MISMATCH');
    const list = Array.isArray(players) ? players : [];
    for (const row of seatedParticipants(room)) {
      const mapped = list.find((player) => player.participantId === row.participantId);
      row.playerId = mapped?.playerId ?? null;
      row.boundGameId = gameId;
    }
    room.lock = { ...(room.lock ?? {}), boundGameId: gameId };
    room.status = 'locked';
    save(room, { force: true });
    return room;
  }

  function unlock(requestId) {
    const room = requireRoom();
    if (room.lock?.requestId !== requestId) return room;
    const previous = room.lock.previous;
    if (previous?.status === 'locked' && previous.boundGameId) {
      room.status = 'locked';
      room.lock = { requestId: previous.requestId, boundGameId: previous.boundGameId, previous: null };
    } else {
      room.status = 'open';
      room.lock = { requestId: null, boundGameId: null, previous: null };
    }
    save(room, { force: true });
    return room;
  }

  function release(gameId, { pendingRequestId } = {}) {
    const room = requireRoom();
    if (room.lock?.boundGameId !== gameId) return room;
    if (pendingRequestId && room.lock.requestId && room.lock.requestId !== pendingRequestId) return room;
    if (pendingRequestId) return room;
    room.status = 'open';
    room.lock = { requestId: null, boundGameId: null, previous: null };
    for (const row of room.participants) row.playerId = row.status === 'active' ? row.playerId : row.playerId;
    save(room, { force: true });
    return room;
  }

  function recover(args = {}) {
    const { current, players, unfinishedRow, gameTerminal, gameSpectatorCards } = args;
    const room = load();
    if (!room) return null;
    if (unfinishedRow) {
      room.status = 'locked';
      room.lock = { ...(room.lock ?? {}), requestId: unfinishedRow.requestId ?? room.lock?.requestId };
      save(room, { force: true });
      return room;
    }
    if (room.status === 'locked') {
      if (gameTerminal) {
        room.status = 'open';
        room.lock = { requestId: null, boundGameId: null, previous: null };
        save(room, { force: true });
        return room;
      }
      if (!room.lock?.boundGameId && !current) {
        room.status = 'open';
        room.lock = { requestId: null, boundGameId: null, previous: null };
        save(room, { force: true });
        return room;
      }
      const roomIds = new Set(seatedParticipants(room).map((row) => row.participantId));
      const playerIds = new Set((players ?? []).map((row) => row.participantId).filter(Boolean));
      const same = roomIds.size === playerIds.size && [...roomIds].every((id) => playerIds.has(id))
        && valueMatches(room, gameSpectatorCards);
      if (same) {
        bind(current?.gameId ?? current, players ?? [], { spectatorCards: gameSpectatorCards });
        return load();
      }
      room.status = 'error';
      room.errorCode = 'ROOM_MISMATCH';
      save(room, { force: true });
      return room;
    }
    return room;
  }

  function touch(participantId) {
    const room = requireRoom();
    const row = room.participants.find((entry) => entry.participantId === participantId);
    if (!row) return;
    row.lastSeenAt = iso();
    save(room, { force: false });
  }

  function flush() {
    if (pendingTouch && memory) save(memory, { force: true });
  }

  return {
    open, join, authenticate, rotateCode, reissue, remove, update, close, requestSeat, leaveEliminated,
    lockForStart, bind, unlock, release, recover, touch, flush,
    hostView, participantView, load, displayCode,
    addRevokeListener(fn) { revokeListeners.push(fn); },
    get boundGameId() { return load()?.lock?.boundGameId ?? null; },
  };
}
