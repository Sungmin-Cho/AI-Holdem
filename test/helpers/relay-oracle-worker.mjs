// #397: the recording side of test/helpers/relay-oracle.mjs, run in a worker thread so that the test's
// own thread can wait for a recording synchronously. It holds one real relay (server/server.js
// startServer, on a loopback port, in this thread) and the input history it has applied; it answers each
// request of the test's thread by reaching the asked history (going on from the relay it holds when that
// relay's history is a prefix of the asked one, else replaying it from the root on a fresh store) and
// recording what each op it applies produces, then the asked read.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { isMainThread, workerData } from 'node:worker_threads';
import { startServer } from '../../server/server.js';
import { writeJsonAtomic } from '../../engine/state.js';
import { gameEpochOf } from '../../publish-contract.js';
import { HOST_ID } from '../../shared/seat-roles.js';
import { createSessionControl } from '../../tools/session-control.js';

// `node --test` with no file list runs every file under test/, this one too: run that way, outside the
// oracle's worker, it patches nothing and does nothing.
const inOracle = !isMainThread && workerData?.relayOracle === true;
const { port, flag, root, token, fault } = inOracle ? workerData : {};
const epoch = inOracle ? gameEpochOf(token) : null;
const CONTROL_FILE = '.session-control.json';

// The relay's timers that the recording controls: each stream's 15 s heartbeat never fires on its own (its
// callback is kept, and a 'heartbeat' read runs it), and the long poll the loop parks is seen registered by
// its timer (server/server.js attachWait, the one timer of that length the relay sets), which then never
// fires: how long a case leaves the loop waiting is the case's to say, not this thread's clock's.
const realSetInterval = globalThis.setInterval, realSetTimeout = globalThis.setTimeout;
let lastHeartbeat = null, parking = null;
if (inOracle) {
  globalThis.setInterval = function (fn, ms, ...rest) {
    if (ms === 15000) { lastHeartbeat = fn; const id = realSetInterval.call(this, fn, 2 ** 31 - 1, ...rest); id.unref?.(); return id; }
    return realSetInterval.call(this, fn, ms, ...rest);
  };
  globalThis.setTimeout = function (fn, ms, ...rest) {
    if (!parking || ms !== parking.timeoutMs) return realSetTimeout.call(this, fn, ms, ...rest);
    const { registered } = parking; parking = null;
    const id = realSetTimeout.call(this, fn, 2 ** 31 - 1, ...rest); id.unref?.();
    registered();
    return id;
  };
}
const pause = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));
// The relay's flushes to disk (fs.fsyncSync, server/action-receipts.js and tools/app-files.js) are skipped in
// this thread: every byte the relay writes to its files, and every answer and record it gives, is the same
// with or without them, and the recordings are of those bytes, not of what a crash leaves on disk (the
// relay's own tests keep the flush). A flush costs milliseconds per write, and the relay writes on every
// publication, action, wait and gate change.
if (inOracle) fs.fsyncSync = () => {};
// The control file's lock reads this process's own start time with a `ps` of its own each time it is taken
// (engine/state.js readOwnedProcessStartTime), except on Windows, where the product keeps the first answer
// (engine/process-identity.js cacheSelfOnWin32). Here the first answer is kept on every platform: a process
// starts once. A `ps` of another process runs each time.
if (inOracle) {
  const { execFileSync } = childProcess, own = new Map();
  childProcess.execFileSync = function (file, args, options) {
    if (file !== 'ps' || args[1] !== String(process.pid)) return execFileSync.call(this, file, args, options);
    const key = JSON.stringify([args, options?.encoding, options?.env?.TZ, options?.env?.LC_ALL]);
    if (!own.has(key)) own.set(key, execFileSync.call(this, file, args, options));
    return own.get(key);
  };
  syncBuiltinESMExports();
}
// The control file as a reader of the relay's finds it when the loop replaces it (a rename over it,
// tools/app-files.js writePrivateJson) between the reader's open and its stat: the descriptor holds the old
// file, whose contents are whole and valid but which has no link left (tools/session-control.js:19-20).
// While `replacing`, every open of the control file through this module's fs gets such a descriptor.
let replacing = false;
if (inOracle) {
  const { openSync, fstatSync, closeSync } = fs, replaced = new Set();
  fs.openSync = function (file, ...rest) {
    const fd = openSync.call(this, file, ...rest);
    if (replacing && typeof file === 'string' && path.basename(file) === CONTROL_FILE) replaced.add(fd);
    return fd;
  };
  fs.fstatSync = function (fd, ...rest) {
    const stat = fstatSync.call(this, fd, ...rest);
    if (!replaced.has(fd)) return stat;
    return Object.create(Object.getPrototypeOf(stat), { ...Object.getOwnPropertyDescriptors(stat),
      nlink: { value: typeof stat.nlink === 'bigint' ? 0n : 0, writable: true, enumerable: true, configurable: true } });
  };
  fs.closeSync = function (fd) { replaced.delete(fd); return closeSync.call(this, fd); };
}
// #397 b9: the loop's write of the control file failing inside the product's writer (tools/app-files.js
// writePrivateJson), at the step `failing` names: 'write', the temporary file's contents (no room left on the
// disk), or 'rename', the temporary file put in place of the control file.
let failing = null;
if (inOracle) {
  const { writeFileSync, renameSync } = fs, failingFds = new Set();
  const temporary = (file) => typeof file === 'string' && path.basename(file).startsWith(`.${CONTROL_FILE}.`) && file.endsWith('.tmp');
  const opened = fs.openSync; // (the one above, which keeps its own work)
  fs.openSync = function (file, ...rest) {
    const fd = opened.call(this, file, ...rest);
    if (failing === 'write' && temporary(file)) failingFds.add(fd);
    return fd;
  };
  fs.writeFileSync = function (target, ...rest) {
    if (typeof target === 'number' && failingFds.delete(target)) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', syscall: 'write' });
    return writeFileSync.call(this, target, ...rest);
  };
  fs.renameSync = function (from, to, ...rest) {
    if (failing === 'rename' && temporary(from) && path.basename(to) === CONTROL_FILE) throw Object.assign(new Error(`EIO: i/o error, rename '${from}' -> '${to}'`), { code: 'EIO', syscall: 'rename' });
    return renameSync.call(this, from, to, ...rest);
  };
}
// Wakes a recording waiting for a stream's records (waitFor) when one arrives.
const wakers = new Set();
const wake = () => { for (const waker of [...wakers]) waker(); };

const keyOf = (op) => JSON.stringify(op);
let stores = 0, live = null;

// What the app server forwards from a page carries the page's seat and the relay's token beside the one in the
// query (tools/app-server.js:768-810); what the loop sends for itself, the query's alone (tools/publish.js
// postPublish, tools/game-loop.js waitOnlyForUser).
const forwardedFrom = (seat) => ({ 'x-seat': seat, 'x-session-token': token });
async function http(relay, endpoint, { method = 'GET', body, seat = null } = {}) {
  const url = `http://127.0.0.1:${relay.port}/api/${endpoint}${endpoint.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
  const response = await fetch(url, { method, ...(method === 'GET' ? {} : { body }), headers: { ...(seat === null ? {} : forwardedFrom(seat)), ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) } });
  return { status: response.status, contentType: response.headers.get('content-type'), text: await response.text() };
}
// A condition on the records the relay wrote to a stream: checked again as each record arrives, for as long as
// `waitMs` (none once the frame it waits for has been lost, `loseFrame`: nothing else will come).
const RECORD_WAIT_MS = 20000;
let waitMs = RECORD_WAIT_MS;
async function waitFor(what, predicate) {
  const from = Date.now();
  while (!predicate()) {
    const left = from + waitMs - Date.now();
    if (left <= 0) throw new Error(`relay recording: timed out waiting for ${what}`);
    let waker;
    const arrived = new Promise((resolve) => { waker = resolve; wakers.add(waker); });
    await Promise.race([arrived, pause(Math.min(left, 50))]);
    wakers.delete(waker);
  }
}
// A stream attached to the relay: the records it has received (the blank line that ends each one
// removed), in order, and the heartbeat callback the relay gave it.
async function attachStream(relay, after) {
  const controller = new AbortController();
  lastHeartbeat = null;
  const response = await fetch(`http://127.0.0.1:${relay.port}/api/events?after=${after}&token=${encodeURIComponent(token)}`, { signal: controller.signal, headers: forwardedFrom(HOST_ID) });
  const stream = { status: response.status, contentType: response.headers.get('content-type'), records: [], ended: false, heartbeat: null,
    close: () => controller.abort() };
  if (!response.body) { stream.ended = true; return stream; }
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let rest = '';
  stream.pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const parts = (rest + decoder.decode(value, { stream: true })).split('\n\n');
        rest = parts.pop();
        for (const record of parts) {
          if (fault?.loseFrame !== undefined && record.startsWith(`id: ${fault.loseFrame}\n`)) { delete fault.loseFrame; waitMs = 0; continue; }
          stream.records.push(record);
        }
        if (parts.length) wake();
      }
    } catch { /* aborted */ }
    stream.ended = true;
    wake();
  })();
  await waitFor('the stream\'s first record', () => stream.records.length > 0 || stream.ended);
  stream.heartbeat = lastHeartbeat;
  return stream;
}
async function closeStream(stream) { stream.close(); await stream.pump; }
// The end of what an attach writes. The relay writes 'retry: 3000' as it attaches the stream, then its
// backlog once a hint check that does no I/O here has settled (server/server.js attachSse, sendCommitted:
// hints are off, so currentHint settles in microtasks): both in the request's own turn of this thread,
// before the stream's answer reaches its reader in a later one. So when the reader has the first record,
// the stream's own heartbeat, run then, writes after the whole attach on the same connection, in order:
// the attach's records are those before it. The mark itself is not one of them.
async function endOfAttach(stream) {
  if (stream.ended) return;
  const from = stream.records.length;
  if (typeof stream.heartbeat !== 'function') throw new Error('relay recording: the stream got no heartbeat');
  stream.heartbeat();
  await waitFor('the attach\'s end mark', () => stream.ended || stream.records.length > from && stream.records.at(-1) === ':heartbeat');
  if (stream.records.at(-1) !== ':heartbeat') throw new Error(`relay recording: the stream ended before its end mark: ${JSON.stringify(stream.records)}`);
  stream.records.pop();
}

async function startRelay(dir, after) {
  const relay = await startServer({ gameDir: dir, port: 0, token, controlProtocolVersion: 1 });
  try { return { relay, stream: await openStream(relay, after) }; } catch (error) { await relay.close().catch(() => {}); throw error; }
}
async function openStream(relay, after) {
  // Ready once it answers a read.
  await http(relay, 'snapshot', { seat: HOST_ID });
  const stream = await attachStream(relay, after);
  if (stream.records[0] !== 'retry: 3000') throw new Error(`relay recording: the host stream opened with ${JSON.stringify(stream.records[0])}`);
  await endOfAttach(stream);
  if (stream.records.length !== 1) throw new Error(`relay recording: the host stream attached at its revision sent ${JSON.stringify(stream.records.slice(1))}`);
  stream.records.length = 0;
  return stream;
}
async function closeLive() {
  if (!live) return;
  const current = live; live = null;
  for (const wait of current.parked.values()) wait.abort.abort();
  await closeStream(current.stream);
  await current.relay.close();
}
// An op or a read that failed leaves the relay where its history no longer says (a publication it committed,
// its frame not seen, say): that relay and its store are let go, and the next call starts from a fresh store.
async function discardLive() {
  parking = null; replacing = false; waitMs = RECORD_WAIT_MS;
  await closeLive().catch(() => {});
}
async function freshLive() {
  await closeLive();
  const dir = path.join(root, `store-${++stores}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  createSessionControl(dir, epoch);
  replacing = false;
  live = { dir, keys: [], revision: 0, parked: new Map(), ...await startRelay(dir, 0) };
}

async function apply(op) {
  const { relay, stream } = live;
  const from = stream.records.length;
  let answer = null;
  const output = {};
  if (op.type === 'publish') {
    answer = await http(relay, 'publish', { method: 'POST', body: op.body });
    // #397 b4: the loop goes on only from a publication the relay committed: one it refused, or failed to keep,
    // is no step of a history (the relay and its store are let go, discardLive).
    // (#397 b5: as the publisher takes it, tools/publish.js postPublish: `ok` first.)
    const { ok = false, applied = false, revision = null } = answer.status === 200 ? JSON.parse(answer.text) : {};
    if (!ok || !applied || revision !== live.revision + 1) throw new Error(`relay recording: the relay did not commit the publication: ${answer.status} ${answer.text}`);
    live.revision = revision;
    await waitFor(`the frame of revision ${revision}`, () => stream.records.slice(from).some((record) => record.startsWith(`id: ${revision}\n`)));
  } else if (op.type === 'action') {
    const parked = live.parked.get(op.decisionId);
    answer = await http(relay, 'action', { method: 'POST', body: op.body, seat: op.seat });
    // The relay writes 'hint-clear' to every host stream when it accepts an action (before it answers; the
    // stream's own connection may deliver it after the answer's).
    if (answer.status === 200) await waitFor('the action\'s hint-clear', () => stream.records.slice(from).some((record) => record.startsWith('event: hint-clear\n')));
    if (parked) {
      // The long poll the loop parked on this decision: the acceptance answers it, and nothing else does.
      const result = await Promise.race([parked.answer, pause(answer.status === 200 ? RECORD_WAIT_MS : 50).then(() => 'open')]);
      if (answer.status === 200) {
        if (result === 'open' || result === null) throw new Error('relay recording: an accepted action did not answer the parked wait');
        live.parked.delete(op.decisionId);
        output.waitAnswer = result;
      } else if (result !== 'open') throw new Error(`relay recording: a refused action ended the parked wait: ${JSON.stringify(result)}`);
    }
  } else if (op.type === 'wait') {
    // The loop's wait on a decision, with the time it gives it (tools/game-loop.js waitOnlyForUser :8395-8407).
    // With none (a drain) the relay answers it: the receipt it holds, or the timeout. A long poll it answers
    // when it holds a receipt; otherwise the poll parks (`answer` null), until an action arrives.
    if (live.parked.has(op.decisionId)) throw new Error('relay recording: a second wait parked on one decision');
    const abort = new AbortController();
    const registered = new Promise((resolve) => { if (op.timeoutMs > 0) parking = { timeoutMs: op.timeoutMs, registered: () => resolve('parked') }; });
    const waited = fetch(`http://127.0.0.1:${relay.port}/api/wait-action?expectDecisionId=${encodeURIComponent(op.decisionId)}&timeoutMs=${op.timeoutMs}&token=${encodeURIComponent(token)}`,
      { signal: abort.signal }).then(async (response) => ({ status: response.status, text: await response.text() }), () => null);
    const first = await Promise.race([registered, waited]);
    parking = null;
    if (first === null) throw new Error('relay recording: the loop\'s wait failed');
    if (first === 'parked') live.parked.set(op.decisionId, { abort, answer: waited });
    else answer = first;
  } else if (op.type === 'save') {
    // #397 b6: what the engine keeps of a game with a participant, which the relay reads for itself as it takes a
    // publication (server/server.js publishRoster, validateViewsAgainstEngine, prepareViewerProjection): the
    // roster its init wrote, and its state as the step the loop then publishes saved it (engine/state.js saveState).
    // No read of state.json is open here, which Windows would refuse to replace: the relay's own one as it starts
    // has found no such file (a store gets its first with the history's first 'save'), and the others, with hints
    // off, are synchronous.
    writeJsonAtomic(path.join(live.dir, 'players.json'), op.players);
    writeJsonAtomic(path.join(live.dir, 'state.json'), op.state);
  } else if (op.type === 'gate') {
    if (fault?.failGate?.length) {
      // #397 b9: the product's writer runs and fails, and what it left is read on this store, before the op fails
      // and the store is let go (a failed op is no step of the history): the control file's bytes before and
      // after the write, and the relay's status of the gate.
      const file = path.join(live.dir, CONTROL_FILE), before = fs.readFileSync(file, 'utf8');
      failing = fault.failGate.shift();
      let code = null;
      try { createSessionControl(live.dir, epoch, { mustExist: true }).set(op.state, op.patch ?? {}); } catch (error) { code = error?.code ?? String(error); } finally { failing = null; }
      let after = null;
      try { after = fs.readFileSync(file, 'utf8'); } catch (error) { after = error?.code ?? String(error); }
      const status = await http(live.relay, 'action-status', { seat: HOST_ID });
      throw new Error(`relay recording: the control file was not written; the store after it: ${JSON.stringify({ code, before, after, status: { status: status.status, text: status.text } })}`);
    }
    // (The write that puts the new file in place of one being replaced, if one was: 'unreadable'.)
    replacing = false;
    output.control = createSessionControl(live.dir, epoch, { mustExist: true }).set(op.state, op.patch ?? {});
  } else if (op.type === 'unreadable') {
    replacing = true;
  } else if (op.type === 'restart') {
    // The same store under the resumed session's relay: what it restores (receipt, revision, history) is
    // recorded with the restart, beside what the old relay answered just before it stopped. The resumed loop
    // closes the gate before it starts its relay (tools/game-loop.js ensureServer :2523, startPaused), and the
    // manager's pause writes that once more before the loop publishes anything (tools/session-manager.js
    // recoverPaused :632-639, tools/game-loop.js pause :8422).
    const before = { status: await http(relay, 'action-status', { seat: HOST_ID }), backlog: await attachRead(0) };
    if (live.parked.size) throw new Error('relay recording: a restart with a parked wait');
    await closeStream(stream);
    await relay.close();
    const started = createSessionControl(live.dir, epoch, { startPaused: true, mustExist: true }).read();
    Object.assign(live, await startRelay(live.dir, live.revision));
    // #397 b5: what that first write left, and what the new relay answers of it, before the manager's.
    output.started = { control: started, status: await http(live.relay, 'action-status', { seat: HOST_ID }) };
    output.control = createSessionControl(live.dir, epoch, { mustExist: true }).set('pausing', { pauseIntent: true });
    output.before = before;
    output.after = { status: await http(live.relay, 'action-status', { seat: HOST_ID }), backlog: await attachRead(0) };
  } else {
    throw new Error(`relay recording: unknown op ${op.type}`);
  }
  // #397 b9: all the relay wrote to the host's stream for the op is there before it is recorded. The op's answer comes
  // on another connection, so a record the relay wrote before it (one it writes as it refuses an action, say) can
  // reach the stream's reader after it, and would otherwise be left out of this op's records and the next one's: the
  // stream's own heartbeat, run now, writes after all of them on the same connection (endOfAttach).
  await endOfAttach(live.stream);
  output.answer = answer;
  output.records = live.stream.records.slice(op.type === 'restart' ? 0 : from);
  if (op.type === 'restart') live.stream.records.length = 0;
  live.keys.push(keyOf(op));
  return output;
}

async function attachRead(after) {
  const { relay } = live;
  const stream = await attachStream(relay, after);
  await endOfAttach(stream);
  await closeStream(stream);
  return { status: stream.status, contentType: stream.contentType, records: stream.records };
}

async function read(request) {
  const { relay } = live;
  if (request.type === 'snapshot') return http(relay, 'snapshot', { seat: HOST_ID });
  if (request.type === 'status') return http(relay, 'action-status', { seat: HOST_ID });
  if (request.type === 'attach') return attachRead(request.after);
  if (request.type === 'heartbeat') {
    // The bytes the relay writes on a stream's heartbeat, by the relay's own callback for that stream,
    // once its attach has written all it writes.
    const stream = await attachStream(relay, live.revision);
    await endOfAttach(stream);
    const from = stream.records.length;
    stream.heartbeat();
    await waitFor('the heartbeat', () => stream.ended || stream.records.length > from);
    await closeStream(stream);
    return { records: stream.records.slice(from) };
  }
  throw new Error(`relay recording: unknown read ${request.type}`);
}

const timing = {};
const timed = async (kind, fn) => { const start = performance.now(); try { return await fn(); } finally { const t = (timing[kind] ??= { n: 0, ms: 0 }); t.n += 1; t.ms += performance.now() - start; } };
async function handle({ ops, read: request }) {
  if (request?.type === 'timing') return { outputs: [], answer: timing, replayed: false };
  const keys = ops.map(keyOf);
  const shared = live && live.keys.length <= keys.length && live.keys.every((key, i) => key === keys[i]);
  if (!shared) await timed('fresh', freshLive);
  const outputs = [];
  for (let depth = live.keys.length; depth < ops.length; depth += 1) outputs.push({ depth, output: await timed(`op:${ops[depth].type}${shared ? '' : ':replay'}`, () => apply(ops[depth])) });
  return { outputs, answer: request ? await timed(`read:${request.type}`, () => read(request)) : null, replayed: !shared };
}

if (inOracle) {
  let calls = 0;
  port.on('message', async (message) => {
    let reply;
    try {
      if (fault?.stall === 'call' && calls++ >= (fault.after ?? 0)) await new Promise(() => {});
      reply = { result: await handle(message) };
    } catch (error) { await discardLive(); reply = { error: String(error?.stack ?? error) }; }
    port.postMessage(reply);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
  });
  if (fault?.stall !== 'start') {
    Atomics.store(flag, 0, 2);
    Atomics.notify(flag, 0);
  }
}
