import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPrivateDirectory } from '../shared/platform-files.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { nodeOptionsRequire } from './helpers/stalling-fetch.mjs';

// #416: the recovery tool's command on every supported Node (Node 20 included). `tools/study-recovery-run.cjs` is a
// CommonJS entry whose one decision is node's own record of the module it started (`require.main`, the module's
// parent, the thread): the tool's `import.meta.main` exists only from Node 22.18 and 24.2. A program that loads the
// entry (a require, an import(), a preload, `-e`, stdin, a wrapper, a worker) starts nothing and reads nothing.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The command as the runbook gives it, from the app's folder, by a relative path.
const ENTRY_RELATIVE = path.join('tools', 'study-recovery-run.cjs');
const ENTRY = path.join(ROOT, ENTRY_RELATIVE);
const node = (args, options = {}) => spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 120_000, ...options });
const command = (args) => node([ENTRY_RELATIVE, ...args], { cwd: ROOT });

// A store as the study service leaves it after a crash: a descriptor and a lock directory with a pid file.
function leftoverStore() {
  const root = fs.realpathSync(createOwnedTempDir('holdem-recovery-entry'));
  const training = path.join(root, '.training');
  createPrivateDirectory(training);
  const descriptor = path.join(training, 'study-service.json');
  const lock = path.join(training, 'study.lock.d');
  fs.writeFileSync(descriptor, '{}\n', { mode: 0o600 });
  // The modes the study service gives them (a umask that clears fewer bits must not loosen them).
  fs.mkdirSync(lock, { mode: 0o700 });
  fs.writeFileSync(path.join(lock, 'pid'), '1\n2\n', { mode: 0o600 });
  return { root, training, descriptor, lock };
}
const intact = (s) => fs.existsSync(s.descriptor) && fs.existsSync(path.join(s.lock, 'pid'));

test('#416: the command plans, then removes by the plan\'s id, from a relative path on every Node', () => {
  const s = leftoverStore();
  const plan = command([s.root]);
  assert.equal(plan.status, 0, plan.stderr + plan.stdout);
  const lines = plan.stdout.trim().split('\n');
  assert.equal(lines.at(-1), 'plan ready', plan.stdout);
  const id = /^plan ([0-9a-f]{16})$/.exec(lines.at(-2))?.[1];
  assert.ok(id, plan.stdout);
  assert.ok(intact(s), 'the plan removes nothing');
  // Arguments that are not the grammar are refused before the store is read.
  for (const args of [[], ['--remove', s.root], ['--remove', id], ['--remove', id, s.root, s.root], [s.root, '--remove', id]]) {
    const refused = command(args);
    assert.deepEqual([refused.status, refused.stdout.trim().split('\n')], [1, ['refused argument', 'plan withheld']], args.join(' '));
    assert.ok(intact(s), `${args.join(' ')}: nothing removed`);
  }
  const removal = command(['--remove', id, s.root]);
  assert.equal(removal.status, 0, removal.stderr + removal.stdout);
  assert.equal(removal.stdout.trim().split('\n').at(-1), 'removal done');
  assert.deepEqual(fs.readdirSync(s.training), []);
});

test('#416: the command prints what the tool\'s own command function answers', async () => {
  const { studyRecoveryCommand } = await import('../tools/study-recovery-plan.js');
  const s = leftoverStore();
  const expected = studyRecoveryCommand([s.root]);
  const result = command([s.root]);
  assert.deepEqual([result.status, result.stdout.trim().split('\n')], [expected.code, expected.lines]);
});

test('#416: the entry that cannot load the plan module refuses and reads nothing', () => {
  // The entry alone in an empty folder: its plan module is not beside it.
  const dir = fs.realpathSync(createOwnedTempDir('holdem-recovery-entry-alone'));
  const alone = path.join(dir, 'study-recovery-run.cjs');
  fs.copyFileSync(ENTRY, alone);
  const s = leftoverStore();
  const result = node([alone, s.root], { cwd: dir });
  assert.deepEqual([result.status, result.stdout.trim().split('\n')], [1, ['refused runtime (cannot load the plan module)', 'plan withheld']], result.stderr);
  assert.ok(intact(s));
});

// What a program that loads the entry is watched by: a preload that records every file system call whose path is in
// the store (and the working directory changes), and writes the record when its thread ends. Each thread writes its own
// record (the file name carries the thread id), so a worker's reads are not overwritten by the main thread's exit.
function observer(dir) {
  const file = path.join(dir, 'observer.cjs');
  fs.writeFileSync(file, `
const fs = require('node:fs');
const touched = [];
for (const method of ['lstatSync', 'statSync', 'readdirSync', 'openSync', 'readFileSync', 'realpathSync', 'unlinkSync',
  'rmdirSync', 'existsSync', 'accessSync', 'opendirSync', 'readlinkSync', 'writeFileSync', 'appendFileSync', 'mkdirSync']) {
  const original = fs[method];
  fs[method] = function watched(...args) {
    if (String(args[0]).startsWith(process.env.OBSERVE_STORE)) touched.push([method, String(args[0])]);
    return original.apply(this, args);
  };
}
const chdir = process.chdir;
process.chdir = function watched(...args) { touched.push(['chdir', String(args[0])]); return chdir.apply(this, args); };
const { threadId } = require('node:worker_threads');
process.on('exit', () => { fs.writeFileSync(process.env.OBSERVE_OUT + '.' + threadId, JSON.stringify(touched)); });
`);
  return file;
}

// The programs that load the entry, each by one way. Each is given the entry's arguments as its own and, where the way
// needs it, puts them where the entry reads them (`process.argv.slice(2)`).
function programs(dir) {
  const entry = JSON.stringify(ENTRY);
  const url = JSON.stringify(pathToFileURL(ENTRY).href);
  const write = (name, source) => { const file = path.join(dir, name); fs.writeFileSync(file, source); return file; };
  const restore = 'const args = process.argv.slice(2); process.argv.splice(1, 1, ' + entry + ');';
  const preload = write('preload.mjs', `await import(${url});\n`);
  const preloadCjs = write('preload.cjs', `require(${entry});\n`);
  const idle = write('idle.cjs', '// a program that does nothing\n');
  return [
    { name: 'a require', file: write('require.cjs', `require(${entry});\n`), flags: [], useArgs: (a) => a },
    { name: 'an import()', file: write('import.mjs', `await import(${url});\n`), flags: [], useArgs: (a) => a },
    { name: 'a wrapper that puts the entry in argv[1] (cjs)', file: write('splice.cjs', `${restore} require(${entry});\n`), flags: [], useArgs: (a) => a },
    { name: 'a wrapper that puts the entry in argv[1] (esm)', file: write('splice.mjs', `${restore} await import(${url});\n`), flags: [], useArgs: (a) => a },
    {
      name: 'a program that redefines process.mainModule before the require',
      file: write('forge.cjs', `const p = require.resolve(${entry});
Object.defineProperty(process, 'mainModule', { configurable: true, get: () => require.cache[p] });
process.argv.splice(1, 1, p);
require(p);\n`),
      flags: [], useArgs: (a) => a,
    },
    {
      name: 'a worker that requires it with the arguments',
      file: write('worker-require.cjs', `const { Worker } = require('node:worker_threads');
new Worker(${JSON.stringify(`require(${entry})`)}, { eval: true, argv: process.argv.slice(2) });\n`),
      flags: [], useArgs: (a) => a,
    },
    {
      name: 'a worker started on the entry file itself',
      file: write('worker-script.cjs', `const { Worker } = require('node:worker_threads');
new Worker(${entry}, { argv: process.argv.slice(2) });\n`),
      flags: [], useArgs: (a) => a,
    },
    { name: 'an --import preload with --check', file: ENTRY, flags: ['--import', pathToFileURL(preload).href, '--check'], useArgs: (a) => a },
    { name: 'a --require preload', file: idle, flags: ['--require', preloadCjs], useArgs: (a) => a },
    { name: '-e', file: null, flags: ['-e', `require(${entry})`, 'placeholder'], useArgs: (a) => a },
    { name: 'stdin', file: null, flags: ['-'], input: `require(${entry});\n`, useArgs: (a) => a },
    { name: 'NODE_OPTIONS --require', file: idle, flags: [], env: { NODE_OPTIONS: nodeOptionsRequire(preloadCjs) }, useArgs: (a) => a },
  ];
}

test('#416: a program that loads the entry starts no plan and no removal, and reads nothing of the store', () => {
  const dir = fs.realpathSync(createOwnedTempDir('holdem-recovery-entry-programs'));
  const watch = observer(dir);
  const s = leftoverStore();
  const gone = path.join(dir, 'no-such-store');
  const id = (() => {
    const planned = command([s.root]);
    return /^plan ([0-9a-f]{16})$/m.exec(planned.stdout)?.[1];
  })();
  assert.ok(id, 'a plan id to try the removal with');
  const observe = (extra, args) => {
    const name = `observed-${Math.random().toString(16).slice(2)}`;
    const out = path.join(dir, `${name}.json`);
    // Where the program loads from NODE_OPTIONS (it runs before any command-line preload), the watch is the first of
    // them; elsewhere it is the command line's first preload.
    const env = { ...process.env, OBSERVE_STORE: extra.store, OBSERVE_OUT: out, ...(extra.env ?? {}) };
    if (extra.env?.NODE_OPTIONS) env.NODE_OPTIONS = `${nodeOptionsRequire(watch)} ${extra.env.NODE_OPTIONS}`;
    const result = node([...(extra.env?.NODE_OPTIONS ? [] : ['--require', watch]), ...extra.flags, ...(extra.file ? [extra.file] : []), ...args], {
      cwd: dir, input: extra.input, env,
    });
    // One record per thread: none at all (a thread that was not watched) is not "nothing touched".
    const records = fs.readdirSync(dir).filter((file) => file.startsWith(`${name}.json.`));
    const touched = records.flatMap((file) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')));
    return { result, touched, threads: records.length };
  };

  // The control: the real command under the same watch reads the store (so the watch sees what a plan does).
  const control = observe({ flags: [], file: ENTRY, store: s.root }, [s.root]);
  assert.equal(control.result.status, 0, control.result.stderr + control.result.stdout);
  assert.match(control.result.stdout, /plan ready/);
  assert.ok(control.touched.some(([method, file]) => method === 'lstatSync' && file === s.descriptor), 'the watch sees a plan\'s reads');
  // The controls for the two places the first watch missed: a read from a worker, and one from a NODE_OPTIONS preload.
  const reader = path.join(dir, 'reader.cjs');
  fs.writeFileSync(reader, "require('node:fs').lstatSync(process.env.OBSERVE_STORE);\n");
  const readsStore = (seen) => seen.touched.some(([method, file]) => method === 'lstatSync' && file === s.root);
  const workerRead = observe({ flags: ['-e', `new (require('node:worker_threads').Worker)(${JSON.stringify(`require(${JSON.stringify(reader)})`)}, { eval: true })`], store: s.root }, []);
  assert.equal(workerRead.result.status, 0, workerRead.result.stderr);
  assert.ok(workerRead.threads >= 2 && readsStore(workerRead), 'the watch sees a worker\'s reads');
  const optionsRead = observe({ flags: [], file: path.join(dir, 'reader.cjs'), store: s.root, env: { NODE_OPTIONS: nodeOptionsRequire(reader) } }, []);
  assert.equal(optionsRead.result.status, 0, optionsRead.result.stderr);
  assert.ok(readsStore(optionsRead), 'the watch sees a NODE_OPTIONS preload\'s reads');

  for (const program of programs(dir)) {
    for (const [label, store, args] of [
      ['plan', s.root, [s.root]],
      ['removal', s.root, ['--remove', id, s.root]],
      ['plan of a store that is not there', gone, [gone]],
    ]) {
      const seen = observe({ ...program, store }, program.useArgs(args));
      const where = `${program.name}: ${label}`;
      assert.equal(seen.result.status, 0, `${where}: ${seen.result.stderr}`);
      assert.equal(seen.result.stdout, '', `${where}: the entry says nothing when it was not started as the command`);
      assert.ok(seen.threads >= 1, `${where}: the watch ran`);
      assert.deepEqual(seen.touched, [], `${where}: the store is not read, planned or removed`);
      assert.ok(intact(s), `${where}: nothing removed`);
    }
  }
});
