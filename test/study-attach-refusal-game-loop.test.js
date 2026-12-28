// #384: what a new game shows when a running study service refuses its loop as a parent. Only the explicit refusal of
// the parent (409 PARENT_IDENTITY_MISMATCH), met with a loop lock that carries its evidence line (#256: four lines), is
// named STUDY_SERVICE_INCOMPATIBLE, with its upgrade hint (stop the service, start again). Any other parsed refusal — the
// service child's own read of the loop lock refused (500 STUDY_DESCRIPTOR_CORRUPT, a Windows sharing violation there),
// 500 ERROR — is the study failure it is: STUDY_DESCRIPTOR_CORRUPT, without the hint. Before #384 the client reported
// every refusal as a mismatch, and the game loop gave that hint for them all.
//
// The running service is a stand-in that answers what the client checks (as in test/lifetime-lock-identity.test.js).
// A Linux loop lock carries its evidence line itself. Elsewhere the loop's own look at its lock record for that line
// (tools/game-loop.js hasLockEvidence, its `fs.readFileSync`) is handed the record with one, so the same rule runs; the
// client's own reads of the loop lock are not touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { lifetimeProcessStartTime, ownedProcessStartTime, parseLinuxReading } from '../engine/state.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const LINUX = process.platform === 'linux';
const EVIDENCE = 'linux-v1:boot=0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0;pidns=4026531836;timens=4026531834;start=1234567';

// The stand-in: a spec file the test writes once it knows the child's pid and port; a parent attach is counted and
// answered with the spec's `answer`.
const FAKE_SERVICE = `
const http = require('node:http'); const fs = require('node:fs');
const file = process.argv[1];
const server = http.createServer((req, res) => {
  let spec; try { spec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { res.writeHead(503); res.end('{}'); return; }
  const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (req.url === '/api/health') return req.headers['x-drill-token'] === spec.drillToken
    ? send(200, { ok: true, protocolVersion: 1, capabilities: { study: true }, ...spec.health }) : send(401, { ok: false });
  if (req.url === '/internal/parent-attach') {
    spec.attaches = (spec.attaches ?? 0) + 1; fs.writeFileSync(file, JSON.stringify(spec));
    return send(spec.answer.status, spec.answer.body);
  }
  send(404, {});
});
server.listen(0, '127.0.0.1', () => process.stdout.write(server.address().port + '\\n'));
`;

async function startFakeService(t) {
  const specFile = path.join(createOwnedTempDir('holdem-attach-refusal-spec'), 'spec.json');
  const child = spawn(process.execPath, ['-e', FAKE_SERVICE, specFile], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } });
  const port = await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; if (out.includes('\n')) resolve(Number(out.trim())); });
    child.once('exit', () => reject(new Error('fake service exited')));
  });
  return {
    child, port,
    spec: (value) => fs.writeFileSync(specFile, JSON.stringify(value)),
    read: () => JSON.parse(fs.readFileSync(specFile, 'utf8')),
  };
}

// A running study stand-in for `store`, owning a lock record with its real identity: the Linux evidence line where the
// runner reads it, the three-line owned record elsewhere.
function seedFakeStudy(store, service, answer) {
  const lstart = ownedProcessStartTime(service.child.pid).slice('utc-v1:'.length);
  const real = LINUX ? parseLinuxReading(lifetimeProcessStartTime(service.child.pid)) : null;
  const training = path.join(store, '.training');
  fs.mkdirSync(training, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(store);
  const identity = {
    pid: service.child.pid, startTime: `utc-v1:${lstart}`, instanceId: randomUUID(),
    storeIdentity: createHash('sha256').update(JSON.stringify([fs.realpathSync(store), st.dev, st.ino])).digest('hex'),
    port: service.port,
  };
  const drillToken = randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(training, 'study-service.json'),
    JSON.stringify({ schemaVersion: 1, ...identity, drillToken, controlToken: randomBytes(32).toString('hex') }), { mode: 0o600 });
  service.spec({ drillToken, health: identity, answer });
  const evidence = real ? `\nlinux-v1:boot=${real.boot};pidns=${real.pidns};timens=${real.timens};start=${real.start}` : '';
  fs.mkdirSync(path.join(training, 'study.lock.d'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(training, 'study.lock.d', 'pid'), `${service.child.pid}\nutc-v1\n${lstart}${evidence}`, { mode: 0o600 });
}

// Outside Linux: the game loop's look for the evidence line (and only that call) reads the loop lock record with one.
function evidenceLine(t, store) {
  if (LINUX) return;
  const record = path.resolve(path.join(store, 'loop.lock.d', 'pid'));
  const realRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function readSeen(file, ...rest) {
    const text = realRead.call(this, file, ...rest);
    if (typeof file !== 'string' || path.resolve(file) !== record || !/\bhasLockEvidence\b/.test(new Error().stack)) return text;
    return typeof text === 'string' && text.split('\n').length === 3 ? `${text}\n${EVIDENCE}` : text;
  });
}

test('#384: a new game whose running study service refuses its loop shows the upgrade hint only for the explicit mismatch', {
  skip: process.platform === 'win32' ? 'the study stand-in writes POSIX private files' : false, timeout: 120_000,
}, async (t) => {
  const { prepareGameSession } = await import('../tools/game-loop.js');
  const { resolveCurrentSession } = await import('../engine/session-catalog.js');
  const answers = [
    ['409 PARENT_IDENTITY_MISMATCH', { status: 409, body: { ok: false, code: 'PARENT_IDENTITY_MISMATCH' } }],
    ['500 STUDY_DESCRIPTOR_CORRUPT', { status: 500, body: { ok: false, code: 'STUDY_DESCRIPTOR_CORRUPT' } }],
    ['500 ERROR', { status: 500, body: { ok: false, code: 'ERROR' } }],
  ];
  const seen = [];
  for (const [label, answer] of answers) {
    await t.test(label, async (t) => {
      const service = await startFakeService(t);
      const store = createOwnedTempDir('holdem-attach-refusal');
      seedFakeStudy(store, service, answer);
      evidenceLine(t, store);
      let reserved = false;
      const error = await prepareGameSession({ storeDir: store, ai: 1, port: 0 },
        { resolver: async () => ({ player: null, upper: null, notices: [] }), onReserve: () => { reserved = true; } })
        .then(() => null, (e) => e);
      t.mock.restoreAll();
      // #555: the hint names this store, not the loop lock or anything near it.
      if (error?.code === 'STUDY_SERVICE_INCOMPATIBLE') assert.ok(error.message.includes(`stop '${store}'\``), error.message);
      // The answer as the client names it in the error's message (`status=… code=…`), where it does.
      const detail = /status=\S+ code=\S+/.exec(String(error?.message))?.[0] ?? null;
      seen.push([label, error?.code, error?.cause?.code ?? null, /study-service\.js stop/.test(String(error?.message)), detail, service.read().attaches,
        reserved, resolveCurrentSession(store), fs.existsSync(path.join(store, 'loop.lock.d'))]);
    });
  }
  assert.deepEqual(seen, [
    // The control: the explicit mismatch, met with the evidence line, is named for what it most likely is.
    ['409 PARENT_IDENTITY_MISMATCH', 'STUDY_SERVICE_INCOMPATIBLE', 'PARENT_IDENTITY_MISMATCH', true, null, 1, false, null, false],
    ['500 STUDY_DESCRIPTOR_CORRUPT', 'STUDY_DESCRIPTOR_CORRUPT', null, false, 'status=500 code=STUDY_DESCRIPTOR_CORRUPT', 1, false, null, false],
    ['500 ERROR', 'STUDY_DESCRIPTOR_CORRUPT', null, false, 'status=500 code=ERROR', 1, false, null, false],
  ]);
});
