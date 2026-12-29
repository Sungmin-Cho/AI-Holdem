// Whether the code a library item is solved with is the code its service started with (#577): the solver child reads the disk anew
// for every solve, so an item solved after an update would stand at an address the old code gave.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LIBRARY_CODE_ENTRIES, createCodeWatch } from '../tools/library-code.js';
import { REPO_ROOT, STUDY_CODE_LAUNCHED, STUDY_ENTRY, studyCodeClosure } from '../tools/study-code-version.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const root = createOwnedTempDir('library-code');
const HOUR = 3600_000;
let made = 0;
/** A small program: a service and a child, one module of each their own and one of both. Written an hour before `startedAt`. */
function program() {
  made += 1;
  const dir = path.join(root, `p${made}`);
  fs.mkdirSync(dir);
  const files = { 'service.js': "import './shared.js';\nimport './only-service.js';\n", 'child.js': "import './shared.js';\nimport './only-child.js';\n", 'shared.js': 'export const a = 1;\n', 'only-service.js': 'export const b = 1;\n', 'only-child.js': 'export const c = 1;\n' };
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  // (The time a file's record changed cannot be set: the service starts after them.)
  const startedAt = Date.now() + HOUR;
  return { dir, files, startedAt, at: (name) => path.join(dir, name), watch: (options = {}) => createCodeWatch({ root: dir, entries: ['service.js', 'child.js'], startedAt, ...options }) };
}

test('code that was not written since the service started is the same, however often it is asked', () => {
  const { watch } = program();
  const code = watch();
  assert.equal(code.same(), true);
  assert.equal(code.same(), true);
});

test('a file written since is noticed, of the service, of the child and of both, with other text or the same', () => {
  for (const name of ['service.js', 'child.js', 'shared.js', 'only-service.js', 'only-child.js']) {
    for (const text of ['export const changed = 1;\n', null]) {
      const { files, at, watch } = program();
      const code = watch();
      assert.equal(code.same(), true);
      // (As git writes one: a new file put in place of the old one. Two of its records differ even within a clock's tick.)
      fs.writeFileSync(at('new.tmp'), text ?? files[name]);
      fs.renameSync(at('new.tmp'), at(name));
      assert.equal(code.same(), false, `${name} ${text === null ? 'as it was' : 'changed'}`);
    }
  }
});

test('code changed and changed back is still not the same', () => {
  const { files, at, watch } = program();
  const code = watch();
  for (const text of ['export const a = 2;\n', files['shared.js']]) { fs.writeFileSync(at('new.tmp'), text); fs.renameSync(at('new.tmp'), at('shared.js')); }
  assert.equal(fs.readFileSync(at('shared.js'), 'utf8'), files['shared.js']);
  assert.equal(code.same(), false);
});

test('a file that is gone, or cannot be read, is not the same', () => {
  const gone = program();
  const code = gone.watch();
  fs.unlinkSync(gone.at('only-child.js'));
  assert.equal(code.same(), false);
  const { watch } = program();
  let refuse = false;
  const unreadable = watch({ fsApi: { ...fs, readFileSync: (...args) => { if (refuse) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); return fs.readFileSync(...args); } } });
  assert.equal(unreadable.same(), true);
  refuse = true;
  assert.equal(unreadable.same(), false);
  refuse = false;
  assert.equal(unreadable.same(), true, 'what could not be read once is looked at again');
});

test('a file written after the start but before the watch was made is noticed: the service may have read the one before', () => {
  for (const field of ['mtimeNs', 'ctimeNs']) {
    const { dir, startedAt } = program();
    const late = BigInt(Math.round(startedAt + 1)) * 1_000_000n;
    const fsApi = { ...fs, statSync: (file, options) => { const stat = fs.statSync(file, options); if (path.basename(file) === 'only-child.js') stat[field] = late; return stat; } };
    assert.equal(createCodeWatch({ root: dir, entries: ['service.js', 'child.js'], startedAt, fsApi }).same(), false, field);
  }
});

test('a file written in the very moment the service started is taken for one written since', () => {
  const { watch, at } = program();
  const latest = Math.max(...['service.js', 'child.js', 'shared.js', 'only-service.js', 'only-child.js'].flatMap((name) => { const { mtimeNs, ctimeNs } = fs.statSync(at(name), { bigint: true }); return [Number(mtimeNs) / 1e6, Number(ctimeNs) / 1e6]; }));
  assert.deepEqual([watch({ startedAt: latest }).same(), watch({ startedAt: latest + 1 }).same()], [false, true]);
});

test('unless it is told, a service started when its process did: not when the watch was made', () => {
  const { dir } = program();
  for (const [ms, same] of [[-1, true], [1, false]]) {
    const at = BigInt(Math.round(performance.timeOrigin + ms)) * 1_000_000n;
    const fsApi = { ...fs, statSync: (file, options) => Object.assign(fs.statSync(file, options), { mtimeNs: at, ctimeNs: at }) };
    assert.equal(createCodeWatch({ root: dir, entries: ['service.js', 'child.js'], fsApi }).same(), same, String(ms));
  }
});

test('each record of a file is looked at, and its text when every record is the same', () => {
  for (const field of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']) for (const by of [-1n, 1n]) {
    const { watch } = program();
    let moved = false;
    // (A clock set back: written later, with an earlier time, or a later one that is still before the start.)
    const fsApi = { ...fs, statSync: (file, options) => { const stat = fs.statSync(file, options); if (moved && path.basename(file) === 'shared.js') stat[field] += by; return stat; } };
    const code = watch({ fsApi });
    assert.equal(code.same(), true, field);
    moved = true;
    assert.equal(code.same(), false, `${field} ${by}`);
  }
  const { watch } = program();
  let copied = false;
  // A copy that keeps the size and the times (as copying does on Windows).
  const fsApi = { ...fs, readFileSync: (file, ...rest) => (copied && path.basename(String(file)) === 'shared.js' ? Buffer.from('export const a = 2;\n') : fs.readFileSync(file, ...rest)) };
  const code = watch({ fsApi });
  assert.equal(code.same(), true);
  copied = true;
  assert.equal(code.same(), false);
});

test('code whose files cannot be told is never the same', () => {
  const { dir, startedAt, watch } = program();
  assert.equal(createCodeWatch({ root: dir, entries: ['service.js', 'missing.js'], startedAt }).same(), false);
  fs.writeFileSync(path.join(dir, 'only-child.js'), 'import(process.env.X);\n');
  assert.equal(watch().same(), false, 'a load that no one can follow');
});

test('the library\'s own watch covers the service and everything its flop solves run', () => {
  assert.equal(LIBRARY_CODE_ENTRIES[0], STUDY_ENTRY);
  const watched = new Map();
  for (const entry of LIBRARY_CODE_ENTRIES) for (const [file, bytes] of studyCodeClosure(REPO_ROOT, entry)) watched.set(file, bytes);
  for (const file of ['tools/lab-solver-relay.js', 'tools/lab-solver-child.js', 'tools/lab-solver-watch.js', 'tools/lab-solver-job.js', 'tools/solver-worker-thread.js', 'training/solver/kernel.js', 'training/solver/kernel-hot.js', 'training/solver/solution.js']) assert.ok(watched.has(file), file);
  // A module that is started by its address, and not imported, is not found by following imports: each of them is watched, or
  // is one of the service's other work.
  const OTHER = ['tools/lab-analysis-worker.js', 'tools/lab-icm-child.js', 'tools/pushfold-lab-worker.js'];
  for (const file of OTHER) assert.ok(STUDY_CODE_LAUNCHED.includes(file));
  let seen = 0;
  for (const [file, bytes] of watched) for (const [, name] of bytes.toString('utf8').matchAll(/new URL\(\s*['"](\.[^'"]+\.m?js)['"]/g)) {
    seen += 1;
    const target = path.posix.join(path.posix.dirname(file), name);
    assert.ok(watched.has(target) || OTHER.includes(target), `${file} starts ${target}`);
  }
  assert.ok(seen >= 9, String(seen));
  // As a service would make it: this checkout was written before this process started, or it was not (a test run while files are
  // edited); either way it is a plain answer.
  assert.equal(typeof createCodeWatch().same(), 'boolean');
  assert.equal(createCodeWatch({ startedAt: Date.now() + HOUR }).same(), true);
  // With no entries named it watches these, and what they load.
  for (const name of [...LIBRARY_CODE_ENTRIES, 'training/solver/kernel.js']) {
    let changed = false;
    const fsApi = { ...fs, readFileSync: (file, ...rest) => (changed && file === path.join(REPO_ROOT, name) ? Buffer.from('changed') : fs.readFileSync(file, ...rest)) };
    const code = createCodeWatch({ startedAt: Date.now() + HOUR, fsApi });
    assert.equal(code.same(), true, name);
    changed = true;
    assert.equal(code.same(), false, name);
  }
});
