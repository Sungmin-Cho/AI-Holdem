// #446: the study service's code version — a digest of the files its process loads — and the state of a running
// service against the disk. The scanner is held against what Node actually resolves (a resolve hook), so a load the
// scanner cannot see fails here, not as a silent "same".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { REPO_ROOT, STUDY_CODE_LAUNCHED, STUDY_ENTRY, studyCodeClosure, studyCodeVersion, studyVersionState } from '../tools/study-code-version.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function copyClosure() {
  const dir = createOwnedTempDir('holdem-study-closure');
  for (const [relative, bytes] of studyCodeClosure()) {
    const target = path.join(dir, ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  }
  return dir;
}

test('#446: the closure is what Node loads for the study service, lazy lab and replay edges included', () => {
  const dir = createOwnedTempDir('holdem-study-probe');
  const out = path.join(dir, 'resolved.jsonl');
  fs.writeFileSync(out, '');
  fs.mkdirSync(path.join(dir, 'store'));
  execFileSync(process.execPath, ['--input-type=module', '--eval', 'await import(process.env.PROBE)'], {
    timeout: 120_000, stdio: 'ignore',
    env: { ...process.env, ROOT, STORE: path.join(dir, 'store'), PROBE: pathToFileURL(path.join(ROOT, 'test/helpers/study-closure-probe.mjs')).href,
      RECORDER: pathToFileURL(path.join(ROOT, 'test/helpers/import-recorder.mjs')).href, RECORD_OUT: out },
  });
  const loaded = new Set([STUDY_ENTRY]);
  const relative = (url) => path.relative(ROOT, fileURLToPath(url)).split(path.sep).join('/');
  for (const line of fs.readFileSync(out, 'utf8').split('\n').filter(Boolean)) {
    const { parent, url } = JSON.parse(line);
    if (!parent.startsWith('file:') || !url.startsWith('file:')) continue;
    const from = relative(parent), to = relative(url);
    // The probe's own files are not the service's; every edge from a repository file counts.
    if (!from.startsWith('..') && !to.startsWith('..')) loaded.add(to);
  }
  const scanned = [...studyCodeClosure().keys()];
  assert.deepEqual(scanned.filter((file) => !loaded.has(file)), [], 'the scanner reads a file Node did not load');
  assert.deepEqual([...loaded].filter((file) => !scanned.includes(file)).sort(), [], 'Node loaded a file the scanner does not see');
});

test('#446: the version is 16 hex, stable, and changes with one byte of any file of the closure', () => {
  const version = studyCodeVersion();
  assert.match(version, /^[0-9a-f]{16}$/);
  assert.equal(studyCodeVersion(), version);
  const closure = studyCodeClosure();
  assert.ok(closure.has('tools/study-service.js') && closure.has('tools/drill-cli.js') && closure.has('tools/study-code-version.js'));
  assert.deepEqual([...closure.keys()], [...closure.keys()].sort(), 'sorted by relative path, `/` separators');
  assert.ok([...closure.keys()].every((file) => !file.includes('\\') && !file.startsWith('/')));
  const copy = copyClosure();
  assert.equal(studyCodeVersion(copy), version, 'a copy of the same bytes under another root has the same version');
  for (const file of ['tools/study-service.js', 'engine/state.js', 'training/drill-generator.js']) {
    const target = path.join(copy, ...file.split('/'));
    const bytes = fs.readFileSync(target);
    fs.appendFileSync(target, '\n');
    assert.notEqual(studyCodeVersion(copy), version, `${file}: one byte changes the version`);
    fs.writeFileSync(target, bytes);
    assert.equal(studyCodeVersion(copy), version);
  }
  // Raw bytes: a line ending is not normalised away.
  const target = path.join(copy, 'tools/study-service.js');
  const bytes = fs.readFileSync(target);
  fs.writeFileSync(target, Buffer.from(bytes.toString('utf8').replace('\n', '\r\n')));
  assert.notEqual(studyCodeVersion(copy), version);
});

test('#446: a closure that cannot be read or resolved is unknown (null), never an error', () => {
  const copy = copyClosure();
  const target = path.join(copy, 'tools/drill-cli.js');
  const original = fs.readFileSync(target);
  fs.appendFileSync(target, '\nawait import(globalThis.somewhere);\n');
  assert.equal(studyCodeVersion(copy), null, 'a dynamic import with no literal specifier');
  fs.writeFileSync(target, original);
  assert.equal(studyCodeVersion(copy), studyCodeVersion());
  fs.appendFileSync(target, "\nawait import('./not-a-file.js');\n");
  assert.equal(studyCodeVersion(copy), null, 'a literal specifier that is no file');
  fs.writeFileSync(target, original);
  fs.rmSync(path.join(copy, 'engine/state.js'));
  assert.equal(studyCodeVersion(copy), null, 'a file of the closure that is gone');
  assert.equal(studyCodeVersion(path.join(copy, 'does-not-exist')), null);
});

test('#446: a load written in a comment or a string is not a load', () => {
  const copy = copyClosure();
  const target = path.join(copy, 'tools/drill-cli.js');
  fs.appendFileSync(target, "\n// import('./only-in-a-comment.js');\n/* import './nor-here.js'; */\nconst text = \"import('./nor-in-a-string.js')\";\n");
  assert.equal(typeof studyCodeVersion(copy), 'string');
});

test('#446: every file the closure starts as a separate process or thread is in the closure or in the launched list', () => {
  const closure = studyCodeClosure();
  const missing = [];
  for (const [relative, bytes] of closure) {
    const text = bytes.toString('utf8');
    for (const match of text.matchAll(/new URL\(\s*['"](\.[^'"]+\.m?js)['"]\s*,\s*import\.meta\.url/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(relative), match[1]));
      if (!closure.has(target) && !STUDY_CODE_LAUNCHED.includes(target)) missing.push(`${target} <- ${relative}`);
    }
  }
  assert.deepEqual(missing, []);
  for (const file of STUDY_CODE_LAUNCHED) assert.ok(fs.existsSync(path.join(REPO_ROOT, file)), `${file} exists`);
  // The list says what the digest leaves out: none of them is in it (they would count twice otherwise).
  const inside = STUDY_CODE_LAUNCHED.filter((file) => closure.has(file));
  assert.deepEqual(inside, [], 'a launched entry the service imports is part of the digest; take it off the list');
});

test('#446: the state of a running service against the disk', () => {
  const version = studyCodeVersion();
  assert.equal(studyVersionState(version), 'current');
  assert.equal(studyVersionState('0'.repeat(16)), 'stale');
  for (const none of [undefined, null, '', 'zz', 'A'.repeat(16), 12, `${version}0`]) assert.equal(studyVersionState(none), 'unknown');
  const copy = copyClosure();
  assert.equal(studyVersionState(version, copy), 'current');
  fs.appendFileSync(path.join(copy, 'tools/study-service.js'), '\n');
  assert.equal(studyVersionState(version, copy), 'stale', 'the disk changed after the service read its files');
  fs.rmSync(path.join(copy, 'engine/state.js'));
  assert.equal(studyVersionState(version, copy), 'unknown', 'a disk that cannot be read says nothing');
});
