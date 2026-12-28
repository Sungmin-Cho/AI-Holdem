// #446: a running study service says the version of the code it loaded; the app and the CLI say when the disk's differs.
// Real service processes on temporary stores only; the real store and its service are never touched. The compatibility
// rule of the old direction (a new service, an old client) is a frozen copy of what the client before #446 accepted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { createOwnedTempDir, registerOwnedProcess } from './helpers/owned-fixtures.mjs';
import { descriptorPath, lockPath, launch, request, readDescriptor } from './helpers/study-service-fixtures.mjs';
import { startDrillServer } from '../tools/drill-server.js';
import { startAppService } from '../tools/app-service.js';
import { parseOwnedLockIdentity, ownedIdentityStatus } from '../engine/state.js';
import { REPO_ROOT, studyCodeClosure, studyCodeVersion, studyVersionState } from '../tools/study-code-version.js';
import { inspectStudyService, studyRestartNotice } from '../tools/study-service.js';

const OLD_DESCRIPTOR_KEYS = ['schemaVersion', 'pid', 'startTime', 'instanceId', 'storeIdentity', 'port', 'drillToken', 'controlToken'];
const OTHER_VERSION = 'abcdef0123456789';
const bearer = (app) => ({ authorization: `Bearer ${app.token}` });
const study = async (app) => {
  const response = await fetch(`${app.origin}/api/study`, { method: 'POST', headers: bearer(app) });
  return { status: response.status, body: await response.json() };
};
async function appOn(t, storeDir) {
  const app = await startAppService(storeDir);
  t.after(() => app.close());
  return app;
}

// What the client before #446 accepted of a running service, kept as it was (tools/study-service.js at 59099149:
// `descriptorFields`, `verified()`, the owner checks of `descriptorMatches`/`sameLock`), run against a live service and its real
// descriptor and lock. `change.health` rewrites the health answer, `change.descriptor` the descriptor as it is read and
// `change.owner` the owner record read the second time, the way a different service would: the negative controls show this
// function is not one that accepts all.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX_RE = /^[0-9a-f]{64}$/;
function oldDescriptorFields(value) {
  const keys = ['schemaVersion', 'pid', 'startTime', 'instanceId', 'storeIdentity', 'port', 'drillToken', 'controlToken'];
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
    && value.schemaVersion === 1 && Number.isSafeInteger(value.pid) && value.pid > 0
    && typeof value.startTime === 'string' && value.startTime.length > 0 && value.startTime.length <= 128
    && UUID_RE.test(value.instanceId) && HEX_RE.test(value.storeIdentity)
    && Number.isSafeInteger(value.port) && value.port > 0 && value.port <= 65535
    && HEX_RE.test(value.drillToken) && HEX_RE.test(value.controlToken) && value.drillToken !== value.controlToken;
}
async function oldClientAccepts(storeDir, change = {}) {
  const readText = () => fs.readFileSync(descriptorPath(storeDir), 'utf8');
  const readOwner = () => parseOwnedLockIdentity(fs.readFileSync(path.join(lockPath(storeDir), 'pid'), 'utf8'));
  // The old reader's `sameLock`: the lock directory and its pid file are the same files (device and inode) before and after.
  const lockFiles = () => {
    // Exact (bigint) ids: two file ids above 2^53 that round to the same Number are different files.
    const dir = fs.statSync(lockPath(storeDir), { bigint: true }), pid = fs.statSync(path.join(lockPath(storeDir), 'pid'), { bigint: true });
    return [dir.dev, dir.ino, pid.dev, pid.ino].join(':');
  };
  // The store's own identity as the old reader computed it (`ctx.storeIdentity`): the real path and the directory's device and inode as plain numbers.
  const real = fs.realpathSync(storeDir), stat = fs.statSync(real);
  const storeIdentity = createHash('sha256').update(JSON.stringify([real, Number(stat.dev), Number(stat.ino)])).digest('hex');
  const lockBefore = lockFiles();
  // The old reader judged an owner with the Linux evidence line of its lock record when the record has one.
  const aliveOwner = (id) => (change.liveness ?? ((status) => status))(ownedIdentityStatus(id.pid, id.startTime, undefined, id.evidence ?? null));
  const text = readText();
  const value = (change.descriptor ?? ((v) => v))(JSON.parse(text));
  assert.ok(oldDescriptorFields(value), 'the old reader reads exactly these eight keys and values');
  assert.equal(value.storeIdentity, storeIdentity, 'the descriptor is the one of this store');
  const owner = readOwner();
  assert.equal(aliveOwner(owner), 'alive', 'the lock owner is proved alive before the exchange');
  assert.equal(value.pid, owner.pid, 'the descriptor names the lock owner');
  assert.equal(value.startTime, owner.startTime);
  const ask = async (token) => {
    const response = await fetch(`http://127.0.0.1:${value.port}/api/health`, { headers: { 'x-drill-token': token } });
    return { status: response.status, body: (change.health ?? ((body) => body))(await response.json()) };
  };
  const denied = await ask('invalid-study-health-probe');
  const health = await ask(value.drillToken);
  assert.equal(denied.status, 401);
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(health.body.protocolVersion, 1);
  assert.equal(health.body.capabilities?.study, true);
  for (const key of ['pid', 'startTime', 'instanceId', 'storeIdentity', 'port']) assert.equal(health.body[key], value[key], key);
  assert.equal(readText(), text, 'the descriptor read again is the one read first');
  assert.equal((change.lockAfter ?? ((id) => id))(lockFiles()), lockBefore, 'the same lock directory and pid file before and after the answer');
  const after = (change.owner ?? ((o) => o))(readOwner());
  assert.equal(aliveOwner(after), 'alive', 'and proved alive after it');
  assert.equal(after.pid, owner.pid, 'the same lock owner before and after the answer');
  assert.equal(after.startTime, owner.startTime);
  return value;
}

test('#446: the health answer says the code version; the descriptor stays eight keys and the health object has none', async (t) => {
  const { storeDir, handle } = await launch(t);
  const descriptor = readDescriptor(storeDir);
  assert.deepEqual(Object.keys(descriptor).sort(), [...OLD_DESCRIPTOR_KEYS].sort());
  const answer = await request(descriptor.port, descriptor.drillToken, '/api/health');
  assert.equal(answer.status, 200);
  assert.equal(answer.body.studyCodeVersion, studyCodeVersion());
  assert.equal(handle.serviceCodeVersion, studyCodeVersion());
  assert.match(handle.serviceCodeVersion, /^[0-9a-f]{16}$/);
  // The version rides beside the descriptor value, never in it.
  assert.equal(Object.hasOwn(descriptor, 'studyCodeVersion'), false);
  assert.deepEqual(Object.keys(handle).sort(), ['instanceId', 'pid', 'port', 'serviceCodeVersion', 'startTime', 'storeIdentity', 'studyUrl']);
});

test('#446: a server that is given no version, or a malformed one, says none', async (t) => {
  for (const codeVersion of [undefined, null, '', 'not-a-version', 'ABCDEF0123456789', 12]) {
    const storeDir = createOwnedTempDir('holdem-study-noversion');
    const server = await startDrillServer({ storeDir, token: 'version-token', codeVersion });
    t.after(() => server.close());
    const answer = await request(server.port, 'version-token', '/api/health');
    assert.equal(Object.hasOwn(answer.body, 'studyCodeVersion'), false, String(codeVersion));
  }
  const storeDir = createOwnedTempDir('holdem-study-version');
  const server = await startDrillServer({ storeDir, token: 'version-token', codeVersion: OTHER_VERSION, health: { studyCodeVersion: 'ffffffffffffffff' } });
  t.after(() => server.close());
  assert.equal((await request(server.port, 'version-token', '/api/health')).body.studyCodeVersion, OTHER_VERSION, 'the option, not a field of `health`');
});

test('#446: a new service answers an old client as before, and the old client\'s whole acceptance rule holds against it', async (t) => {
  const { storeDir, handle } = await launch(t);
  const value = await oldClientAccepts(storeDir);
  assert.equal(value.instanceId, handle.instanceId);
  // Negative controls: the frozen function refuses what the old reader refused - a different protocol, another identity, a
  // missing capability, a descriptor of another schema or with another key, and an owner that changed during the exchange.
  const bad = [
    { health: (body) => ({ ...body, protocolVersion: 2 }) },
    { health: (body) => ({ ...body, pid: body.pid + 1 }) },
    { health: (body) => ({ ...body, instanceId: '00000000-0000-4000-8000-000000000000' }) },
    { health: (body) => ({ ...body, capabilities: { ...body.capabilities, study: false } }) },
    { descriptor: (v) => ({ ...v, schemaVersion: 2 }) },
    { descriptor: (v) => ({ ...v, studyCodeVersion: OTHER_VERSION }) },
    { descriptor: (v) => { const { controlToken, ...rest } = v; return rest; } },
    { owner: (o) => ({ ...o, pid: o.pid + 1 }) },
    { owner: (o) => ({ ...o, startTime: `${o.startTime}x` }) },
    // On Linux the lock record carries an evidence line (start tick, namespaces): the same pid and start time with other
    // evidence is another process. (A record without the line - macOS, Windows - has nothing to change.)
    ...(parseOwnedLockIdentity(fs.readFileSync(path.join(lockPath(storeDir), 'pid'), 'utf8')).evidence
      ? [{ owner: (o) => ({ ...o, evidence: `${o.evidence}0` }) }] : []),
    // An owner whose liveness is not proved.
    { liveness: () => 'dead' },
    { liveness: () => 'unknown' },
    // The lock directory or its pid file replaced by another with the same owner text (another device or inode).
    { lockAfter: (id) => id.replace(/\d(?=:|$)/, (digit) => String((Number(digit) + 1) % 10)) },
    // A descriptor and a health answer that agree with each other on another store's identity.
    { descriptor: (v) => ({ ...v, storeIdentity: 'f'.repeat(64) }), health: (body) => ({ ...body, storeIdentity: 'f'.repeat(64) }) },
  ];
  for (const change of bad) await assert.rejects(oldClientAccepts(storeDir, change), JSON.stringify(Object.keys(change)) + String(change.descriptor ?? change.health ?? change.owner ?? change.lockAfter ?? change.liveness));
  // The same instance is still the one running: nothing in that exchange touched it.
  assert.equal(readDescriptor(storeDir).instanceId, handle.instanceId);
});

test('#446: a service that says no version is "unknown" to the new app: usable, the same instance, no restart offered', async (t) => {
  const { storeDir, handle } = await launch(t, { testOptions: { codeVersion: false } });
  assert.equal(handle.serviceCodeVersion, null);
  const app = await appOn(t, storeDir);
  const opened = await study(app);
  assert.equal(opened.status, 200);
  assert.equal(opened.body.url, handle.studyUrl);
  assert.deepEqual(opened.body.version, { state: 'unknown' });
  assert.equal((await inspectStudyService(storeDir)).instanceId, handle.instanceId);
  assert.equal(studyRestartNotice(handle, storeDir), null);
});

test('#446: the same version is "current": no instance named, no notice', async (t) => {
  const { storeDir, handle } = await launch(t);
  const app = await appOn(t, storeDir);
  const opened = await study(app);
  assert.equal(opened.status, 200);
  assert.deepEqual(opened.body, { url: handle.studyUrl, version: { state: 'current' } });
  assert.equal(studyRestartNotice(handle, storeDir), null);
});

test('#446: a service whose version is not the disk\'s is "stale", names its instance, and nothing stops it', async (t) => {
  const { storeDir, handle } = await launch(t, { testOptions: { codeVersion: OTHER_VERSION } });
  assert.equal(handle.serviceCodeVersion, OTHER_VERSION);
  const app = await appOn(t, storeDir);
  const opened = await study(app);
  assert.equal(opened.status, 200);
  assert.deepEqual(opened.body, { url: handle.studyUrl, version: { state: 'stale', instanceId: handle.instanceId } });
  // Asking again changes nothing: the service is still the same process.
  assert.deepEqual((await study(app)).body.version, { state: 'stale', instanceId: handle.instanceId });
  assert.equal(readDescriptor(storeDir).instanceId, handle.instanceId);
  assert.doesNotThrow(() => process.kill(handle.pid, 0));
});

function copyTree() {
  // The closure the service loads, and the package file that makes them modules: nothing else of the checkout.
  const dir = createOwnedTempDir('holdem-study-upgrade');
  for (const rel of [...studyCodeClosure(REPO_ROOT).keys(), 'package.json']) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, rel), path.join(dir, rel));
  }
  return dir;
}

test('#446: a real upgrade - a loaded file changes on disk after the service read it: the service keeps saying what it loaded, the disk says otherwise', async (t) => {
  const copy = copyTree();
  const api = await import(pathToFileURL(path.join(copy, 'tools/study-service.js')).href);
  const storeDir = createOwnedTempDir('holdem-study-upgrade-store');
  const handle = await api.ensureStudyService(storeDir, { onChild(child) { child.ref(); registerOwnedProcess(child, 'study service (copy)'); } });
  t.after(async () => { try { await api.stopStudyService(storeDir, { expectedInstanceId: handle.instanceId }); } catch { /* already gone */ } });
  assert.equal(handle.serviceCodeVersion, studyCodeVersion(copy), 'started from the copy, it says the copy\'s version');
  assert.equal(studyVersionState(handle.serviceCodeVersion, copy), 'current');
  assert.equal(api.studyRestartNotice(handle, storeDir, copy), null);
  const loaded = path.join(copy, 'tools/drill-cli.js');
  assert.ok(studyCodeClosure(copy).has('tools/drill-cli.js'));
  const original = fs.readFileSync(loaded);
  fs.appendFileSync(loaded, '\n// the disk moved on\n');
  const again = await api.inspectStudyService(storeDir);
  assert.equal(again.instanceId, handle.instanceId, 'nothing restarted the service');
  assert.equal(again.pid, handle.pid);
  assert.equal(again.serviceCodeVersion, handle.serviceCodeVersion, 'what the service says does not follow the disk');
  assert.equal(studyVersionState(again.serviceCodeVersion, copy), 'stale');
  assert.match(api.studyRestartNotice(again, storeDir, copy), /^study-service restart-needed: /);
  fs.writeFileSync(loaded, original);
  assert.equal(studyVersionState(again.serviceCodeVersion, copy), 'current', 'put back, the bytes are the ones it loaded');
});

test('#446: `open` and `npm run study` say a stale service on stderr, once, and leave stdout and the exit status as they were', async (t) => {
  const stale = await launch(t, { testOptions: { codeVersion: OTHER_VERSION } });
  const script = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).scripts.study;
  const body = /-e "(.*)" --$/.exec(script)[1];
  for (const run of [
    () => spawnForStderr(process.execPath, ['tools/study-service.js', 'open', stale.storeDir]),
    // The script's own body, as the package script runs it (its quotes are the shell's).
    () => spawnForStderr(process.execPath, ['--input-type=module', '-e', body.replace(/\\"/g, '"'), '--', stale.storeDir]),
  ]) {
    const result = run();
    assert.equal(result.status, 0);
    assert.equal(result.stdout, `${stale.handle.studyUrl}\n`);
    const lines = result.stderr.split('\n').filter(Boolean);
    assert.equal(lines.length, 1, result.stderr);
    assert.match(lines[0], /^study-service restart-needed: /);
    // #555: the command names exactly this store, not a path that merely contains it.
    assert.ok(lines[0].endsWith(`: node tools/study-service.js stop '${stale.storeDir}' and open it again`), lines[0]);
  }
  assert.equal(readDescriptor(stale.storeDir).instanceId, stale.handle.instanceId, 'the same service all along');
  for (const quiet of [await launch(t), await launch(t, { testOptions: { codeVersion: false } })]) {
    const result = spawnForStderr(process.execPath, ['tools/study-service.js', 'open', quiet.storeDir]);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, `${quiet.handle.studyUrl}\n`);
    assert.equal(result.stderr, '');
  }
});

function spawnForStderr(file, args) {
  const result = spawnSync(file, args, { cwd: REPO_ROOT, encoding: 'utf8', timeout: 120_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('#446: a stderr that cannot be written never changes what `open` and `npm run study` print on stdout or their exit status', async (t) => {
  if (process.platform === 'win32') { t.skip('the closed descriptor is a POSIX shell redirect'); return; }
  const stale = await launch(t, { testOptions: { codeVersion: OTHER_VERSION } });
  const script = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).scripts.study;
  // stderr is a descriptor opened read-only (`2</dev/null`): every write to it fails (EBADF). A closed one (`2>&-`) is replaced
  // by a writable /dev/null on some Node versions, which would let a write that is not guarded pass.
  for (const command of [`node tools/study-service.js open "$1" 2</dev/null`, `${script} "$1" 2</dev/null`]) {
    const result = spawnSync('sh', ['-c', command, 'sh', stale.storeDir], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 120_000 });
    assert.equal(result.status, 0, `${command}: ${result.stderr}`);
    assert.equal(result.stdout, `${stale.handle.studyUrl}\n`, command);
  }
});
