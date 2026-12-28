import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { startDrillServer } from '../../tools/drill-server.js';
import { createOwnedTempDir, registerOwnedServer, registerOwnedProcess } from './owned-fixtures.mjs';
import { startDrill, answerQuestion } from '../../tools/drill-cli.js';
import { createProfileStore } from '../../tools/training-stores.js';
import { LEGACY_REFERENCE_SOURCE as CANONICAL_REFERENCE_SOURCE } from '../../shared/reference.js';
import { isStudyTransportFailure } from '../../tools/study-service.js';
import { plainIdOf } from '../../shared/exact-stat.js';

// On Windows the service re-proves its boundaries before answering, and each
// proof is a PowerShell child, so a request costs seconds and the owned state
// converges in tens of seconds. These budgets follow the product's own ceiling.
export const WIN32 = process.platform === 'win32';
export const REQUEST_MS = WIN32 ? 30_000 : 2000;
export const CONVERGE_MS = WIN32 ? 90_000 : 3500;

export const descriptorPath = (storeDir) => path.join(storeDir, '.training', 'study-service.json');
export const lockPath = (storeDir) => path.join(storeDir, '.training', 'study.lock.d');
export const service = () => import('../../tools/study-service.js');
export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const source = CANONICAL_REFERENCE_SOURCE;

export async function request(port, token, route, { body, headers = {}, method = body === undefined ? 'GET' : 'POST' } = {}) {
  const deadline = Date.now() + REQUEST_MS;
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, {
        method, headers: { ...(token ? { 'x-drill-token': token } : {}), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      });
      return { status: response.status, body: await response.json() };
    } catch (error) {
      if (!isStudyTransportFailure(error) || Date.now() >= deadline) throw error;
      await wait(25);
    }
  }
}

export async function standalone(t) {
  const storeDir = createOwnedTempDir('holdem-study-http');
  const server = await startDrillServer({ storeDir, token: 'study-http' });
  registerOwnedServer(server.server);
  t.after(() => server.close());
  return { storeDir, ...server };
}

export async function launch(t, options = {}, storeDir = createOwnedTempDir('holdem-study-child')) {
  const api = await service();
  const children = [];
  const started = Date.now();
  let handle;
  for (;;) {
    try {
      handle = await api.ensureStudyService(storeDir, {
        ...options, onChild(child) { child.ref(); children.push(registerOwnedProcess(child, 'study service')); options.onChild?.(child); },
      });
      break;
    } catch (error) {
      // Fresh-dir launch STUDY_DESCRIPTOR_CORRUPT is ACL/budget, not a bad file.
      // Do not retry once a child exists: that instance already owns the store.
      if (!WIN32 || children.length > 0 || error.code !== 'STUDY_DESCRIPTOR_CORRUPT'
        || Date.now() - started > 180_000) throw error;
      await wait(250);
    }
  }
  t.after(async () => {
    try { await api.stopStudyService(storeDir, { expectedInstanceId: handle.instanceId }); }
    catch (error) {
      if (error.code === 'STUDY_IDENTITY_MISMATCH') {
        assert.notEqual((await api.inspectStudyService(storeDir)).instanceId, handle.instanceId);
      } else if (error.code !== 'STUDY_DESCRIPTOR_CORRUPT') throw error;
    }
  });
  return { storeDir, handle, children, api, token: new URL(handle.studyUrl).hash.slice(7) };
}

// The service's stderr and its diagnostic events go to the platform diagnostics directory. CI already sets one (and
// prints it after the run); a local run gets its own. Only what was appended after the launch is read back: the CI
// files are shared with every other test, and pids are reused.
export async function launchWithDiagnostics(t, options = {}, storeDir = undefined) {
  const before = process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS;
  const dir = before ?? createOwnedTempDir('holdem-lab-diagnostics');
  const files = { log: path.join(dir, 'study-children.log'), events: path.join(dir, 'events.jsonl'), proofs: path.join(dir, 'proofs.jsonl') };
  const starts = Object.fromEntries(Object.entries(files).map(([key, file]) => [key, fs.existsSync(file) ? fs.statSync(file).size : 0]));
  process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS = dir;
  let launched;
  try { launched = await launch(t, options, storeDir); }
  finally { if (before === undefined) delete process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS; else process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS = before; }
  const appended = (key) => (fs.existsSync(files[key]) ? fs.readFileSync(files[key]).subarray(starts[key]).toString('utf8') : '');
  const rows = (key) => appended(key).split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  return { ...launched, appended, rows };
}

// A step of a test that asks a launched service something. A service that stopped by itself first answers with a refused
// connection and no more, so a failure is thrown with what the service said on its stderr (`appended`, of
// launchWithDiagnostics): its STUDY_CHILD_STOPPED line names the reason (#586). Other services may write to the same file on
// CI: the line of this one is told by its instance, and the end of the file only when there is none.
export async function askingService({ handle, appended }, step, ask) {
  try { return await ask(); } catch (error) {
    const log = appended('log').trim();
    const said = log.split('\n').filter((line) => line.includes(`instance=${handle.instanceId}`)).join('\n') || log.slice(-2000);
    throw new Error(`${step}: ${error?.message ?? error} (cause ${error?.cause?.code ?? 'none'}); the service (pid ${handle.pid}) said: ${said || 'nothing'}`, { cause: error });
  }
}

// The service child started the way an ensure starts it (`--serve <root> <config> <store> <training>`),
// with the two identities computed the way the client computes them (tools/study-service.js
// `context`, `trainingIdentity`). Returns its exit code and stderr.
export function serveChild(t, storeDir, extra = {}, { execArgv = [], env = process.env } = {}) {
  const root = fs.realpathSync(storeDir);
  const training = path.join(root, '.training');
  const identity = (file, stat) => createHash('sha256').update(JSON.stringify([file, plainIdOf(stat.dev), plainIdOf(stat.ino)])).digest('hex');
  const store = identity(root, fs.lstatSync(path.resolve(storeDir), { bigint: true }));
  const trainingId = identity(training, fs.lstatSync(training, { bigint: true }));
  const self = new URL('../../tools/study-service.js', import.meta.url);
  const child = registerOwnedProcess(spawn(process.execPath, [...execArgv, fileURLToPath(self), '--serve', root,
    JSON.stringify({ idleTimeoutMs: 600_000, checkpointMs: 1000, ...extra }), store, trainingId], { stdio: ['ignore', 'ignore', 'pipe'], env }), 'study service');
  let err = '';
  child.stderr.on('data', (chunk) => { err += chunk; });
  const closed = new Promise((resolve) => child.on('close', (code) => resolve({ code, err })));
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); });
  return { child, closed, stderr: () => err };
}

export async function until(predicate, timeout = CONVERGE_MS) {
  const deadline = Date.now() + timeout;
  while (!await predicate()) {
    if (Date.now() >= deadline) assert.fail('owned state did not converge before deadline');
    await wait(25);
  }
}

export function readDescriptor(storeDir) { return JSON.parse(fs.readFileSync(descriptorPath(storeDir), 'utf8')); }

// An unauthenticated body remains deliberately unfinished: authorization must
// produce a response without waiting for JSON, touching files, or draining it.
export function unfinishedRequest(port, route, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method: 'POST', path: route,
      headers: { 'content-length': '99999999', ...headers } }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => { req.destroy(); resolve({ status: res.statusCode, body: JSON.parse(text) }); });
    });
    req.setTimeout(WIN32 ? REQUEST_MS : 1500, () => req.destroy(new Error('authorization waited for request body')));
    req.on('error', reject);
    req.flushHeaders();
  });
}

export async function assessmentEvent(storeDir) {
  const run = await startDrill(storeDir, { mode: 'assessment', idempotencyKey: randomUUID(),
    spotKey: '6max-100bb-btn-rfi-unopened', handClass: 'AJo' });
  await answerQuestion(storeDir, { action: 'fold', sessionId: run.sessionId, questionId: run.queue[0].questionId, attemptNo: 0 });
  return (await createProfileStore(storeDir).readEventSnapshot())[0];
}

export function replaceEvents(storeDir, events) {
  fs.writeFileSync(path.join(storeDir, '.training', 'profile-events.jsonl'), events.map((event) => JSON.stringify(event)).join('\n') + '\n');
}
