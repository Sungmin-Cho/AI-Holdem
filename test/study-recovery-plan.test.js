import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPrivateDirectory } from '../shared/platform-files.js';
import { RUNTIME_REFUSED, commandAnswer, linuxMountId, removeStudyRecoveryPlan, runsAsCommand, studyRecoveryCommand, studyRecoveryPlan } from '../tools/study-recovery-plan.js';
import { createOwnedTempDir, registerOwnedProcess } from './helpers/owned-fixtures.mjs';
import { holdWithoutSharing, within } from './helpers/sharing-holder.mjs';

// #402: the manual recovery of a study store (docs/operations.ko.md): a plan that only reads, and a removal bound to
// the plan the operator checked by its id. These tests pin what it lets an operator remove and where it stops.

const WIN32 = process.platform === 'win32';
const POSIX_ONLY = WIN32 && 'symbolic links and mode bits: POSIX';
const WINDOWS_ONLY = !WIN32 && 'a Windows file system behaviour';
const [UV_MAJOR, UV_MINOR] = process.versions.uv.split('.').map(Number);
// Before libuv 1.49 (Node 20) a Windows unlink is delete-on-close: a name another process holds stays, delete-pending
// (test/owned-release-delete-pending.test.js has the premise test).
const DELETE_PENDING = WIN32 && (UV_MAJOR < 1 || (UV_MAJOR === 1 && UV_MINOR < 49));
// What the tests mock, as it is before any test runs: the last test checks that each is given back. node:test gives a
// test's mocks back in the order they were made, so a method mocked twice in one test is left as one of its mocks, and
// every later test reads through it.
const PLATFORM = process.platform;
const UNMOCKED = [
  ...['appendFileSync', 'closeSync', 'lstatSync', 'openSync', 'readFileSync', 'readdirSync', 'realpathSync', 'rmdirSync',
    'statSync', 'unlinkSync', 'writeFileSync'].map((name) => [fs, name]),
  [path, 'basename'], [process, 'chdir'], [process, 'cwd'],
].map(([owner, name]) => [owner, name, owner[name]]);

// A store as the study service leaves it: the store directory at its real path, a private `.training`.
function store(prefix = 'holdem-recovery-plan') {
  return layout(fs.realpathSync(createOwnedTempDir(prefix)));
}
function layout(root) {
  const training = path.join(root, '.training');
  if (!fs.existsSync(training)) createPrivateDirectory(training);
  return {
    root, training,
    descriptor: path.join(training, 'study-service.json'),
    lock: path.join(training, 'study.lock.d'),
    pid: path.join(training, 'study.lock.d', 'pid'),
  };
}
// A store one level down, so a test can replace the store directory itself (the owned fixture stays as it was made).
function nestedStore() {
  const parent = fs.realpathSync(createOwnedTempDir('holdem-recovery-nested'));
  const root = path.join(parent, 'store');
  createPrivateDirectory(root);
  return { parent, ...layout(root) };
}
function leftovers({ descriptor, lock }, names = ['pid']) {
  fs.writeFileSync(descriptor, '{}\n', { mode: 0o600 });
  fs.mkdirSync(lock);
  for (const name of names) fs.writeFileSync(path.join(lock, name), '1\n2\n');
}
const verdicts = (plan) => plan.lines.map((line) => line.split(' ')[0]);
const planned = (plan) => plan.removals.map(([operation, file]) => [operation, file]);
const remove = (plan) => removeStudyRecoveryPlan(plan, plan.id);
const TOOL = fileURLToPath(new URL('../tools/study-recovery-plan.js', import.meta.url));
const run = (args) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', timeout: 120_000 });
// Whether this node says which module it started with (`import.meta.main`: Node 22.18, 24.2 and later): the command
// plans and removes only there, and elsewhere answers `refused runtime` with the versions it needs.
const NODE_SAYS_MAIN = typeof import.meta.main === 'boolean';
const COMMAND_RUNS = !NODE_SAYS_MAIN && 'the command plans and removes only where node has import.meta.main';
// A link to a directory that every platform makes without privilege (a junction on Windows).
const dirLink = (target, link) => fs.symlinkSync(target, link, WIN32 ? 'junction' : 'dir');
// The last line that names `file` as a whole word (a path may hold spaces).
const lineFor = (plan, file) => plan.lines.findLast((line) => {
  const at = line.indexOf(` ${file}`);
  const end = at + file.length + 1;
  return at > 0 && (end === line.length || line[end] === ' ');
});
const failureCode = (fn) => { try { fn(); return null; } catch (error) { return error.code; } };
// The path a file system call names: removal works from inside the directory a name is in, by the name alone.
const named = (file) => path.resolve(String(file));
const nothingRemoved = (s) => fs.existsSync(s.descriptor) && fs.existsSync(s.pid);

test('#402: a leftover pair is planned descriptor first, then the lock\'s names, then the directory, under an id', () => {
  const s = store();
  const aside = 'pid.reclaim.4242.0123abcd';
  leftovers(s, ['pid', aside]);
  const plan = studyRecoveryPlan(s.root);
  assert.equal(plan.ready, true, plan.lines.join('\n'));
  assert.deepEqual(planned(plan), [
    ['delete', s.descriptor], ['delete', s.pid], ['delete', path.join(s.lock, aside)], ['rmdir', s.lock],
  ]);
  assert.match(plan.id, /^[0-9a-f]{16}$/);
  assert.deepEqual(plan.lines.slice(-2), [`plan ${plan.id}`, 'plan ready']);
  assert.ok(plan.lines.includes(`store ${s.root}`), 'the store line names the path the removals are under');
  assert.deepEqual(plan.lines.slice(-6, -2), planned(plan).map(([operation, file]) => `${operation} ${file}`));
  assert.ok(nothingRemoved(s), 'the plan removes nothing');
  assert.equal(studyRecoveryPlan(s.root).id, plan.id, 'the same store plans to the same id');
});

test('#402: with nothing left the plan is ready and removes nothing', () => {
  const s = store();
  const plan = studyRecoveryPlan(s.root);
  assert.equal(plan.ready, true, plan.lines.join('\n'));
  assert.deepEqual(plan.removals, []);
  assert.equal(lineFor(plan, s.descriptor), `absent ${s.descriptor}`);
  assert.equal(lineFor(plan, s.lock), `absent ${s.lock}`);
  const removed = remove(plan);
  assert.deepEqual([removed.done, removed.lines.at(-1)], [true, 'removal done']);
});

test('#402: an empty lock directory is removed', () => {
  const s = store();
  fs.mkdirSync(s.lock);
  const plan = studyRecoveryPlan(s.root);
  assert.equal(plan.ready, true, plan.lines.join('\n'));
  assert.deepEqual(planned(plan), [['rmdir', s.lock]]);
});

test('#402: a name the engine does not write in the lock directory withholds the plan', async (t) => {
  // Full-width spellings read as `pid` or a reclaim name only once folded (NFKC); the engine never writes them.
  for (const name of ['pid.reclaim.4242.0123abcd.bak', 'pid.reclaim.4242.0123ABCD', 'pid.next', 'other', 'pi', 'p', 'pid.reclaim.4242.0123abc', '\uff50\uff49\uff44', 'pid.reclaim.\uff14\uff12\uff14\uff12.0123abcd']) {
    await t.test(name, () => {
      const s = store();
      leftovers(s, ['pid', name]);
      const plan = studyRecoveryPlan(s.root);
      assert.deepEqual([plan.ready, plan.removals, plan.id], [false, [], null]);
      assert.equal(lineFor(plan, path.join(s.lock, name)), `refused name ${path.join(s.lock, name)}`);
      assert.equal(plan.lines.at(-1), 'plan withheld');
    });
  }
  // Names that read as `pid` or a reclaim name once trimmed or folded: the engine writes them exactly. Alone in the
  // lock, so a case-insensitive volume keeps the name as written (Windows drops a trailing space or refuses a line break).
  const aside = 'pid.reclaim.4242.0123abcd';
  for (const name of ['PID', ' pid', ` ${aside}`, ...(WIN32 ? [] : ['pid ', 'pid\n', 'pid\t', `${aside} `, `${aside}\n`, `\t${aside}`])]) {
    await t.test(JSON.stringify(name), () => {
      const s = store();
      leftovers(s, [name]);
      const plan = studyRecoveryPlan(s.root);
      assert.deepEqual([plan.ready, plan.removals, plan.id], [false, [], null]);
      assert.match(plan.lines.at(-2), /^refused name /);
      assert.equal(plan.lines.at(-1), 'plan withheld');
      assert.deepEqual(fs.readdirSync(s.lock), [name]);
      assert.ok(fs.existsSync(s.descriptor));
    });
  }
  await t.test('a foreign name after three the engine writes', () => {
    const s = store();
    leftovers(s, ['pid', aside, 'pid.reclaim.4243.0123abcd', 'z.keep']);
    const plan = studyRecoveryPlan(s.root);
    assert.deepEqual([plan.ready, plan.removals, plan.lines.slice(-2)], [false, [], [`refused name ${path.join(s.lock, 'z.keep')}`, 'plan withheld']]);
    assert.equal(fs.readdirSync(s.lock).length, 4);
  });
  await t.test('a foreign name after any number the engine writes, and every name planned without it', () => {
    for (const count of [0, 1, 2, 3, 4, 5, 6, 8, 16, 64]) {
      const names = ['pid', ...Array.from({ length: count }, (_, i) => `pid.reclaim.${1000 + i}.0123abcd`)];
      const s = store();
      leftovers(s, [...names, 'z.keep']);
      const refused = studyRecoveryPlan(s.root, { proof: () => true });
      assert.deepEqual([refused.ready, refused.removals, refused.lines.slice(-2)], [false, [], [`refused name ${path.join(s.lock, 'z.keep')}`, 'plan withheld']], String(count));
      fs.unlinkSync(path.join(s.lock, 'z.keep'));
      const plan = studyRecoveryPlan(s.root, { proof: () => true });
      assert.deepEqual(planned(plan), [
        ['delete', s.descriptor], ...names.map((name) => ['delete', path.join(s.lock, name)]), ['rmdir', s.lock],
      ], String(count));
    }
  });
  await t.test('a foreign name after two the engine writes', () => {
    const s = store();
    leftovers(s, ['pid', aside, 'z.keep']);
    const plan = studyRecoveryPlan(s.root);
    assert.deepEqual([plan.ready, plan.removals, plan.lines.slice(-2)], [false, [], [`refused name ${path.join(s.lock, 'z.keep')}`, 'plan withheld']]);
    assert.ok(nothingRemoved(s) && fs.existsSync(path.join(s.lock, aside)) && fs.existsSync(path.join(s.lock, 'z.keep')));
  });
});

test('#402: the lock\'s names are planned in their sorted order, whatever order the listing gives', (t) => {
  const s = store();
  const aside = path.join(s.lock, 'pid.reclaim.4242.0123abcd');
  const other = path.join(s.lock, 'pid.reclaim.4242.0123abce');
  // Reclaimers of different widths: by text `10` comes before `9`, by length after.
  const wide = path.join(s.lock, 'pid.reclaim.10.0123abcd');
  const narrow = path.join(s.lock, 'pid.reclaim.9.0123abcd');
  leftovers(s, ['pid', path.basename(aside), path.basename(other), path.basename(wide), path.basename(narrow)]);
  const plan = studyRecoveryPlan(s.root);
  const original = fs.readdirSync.bind(fs);
  t.mock.method(fs, 'readdirSync', (file, ...rest) => {
    const names = original(file, ...rest);
    return named(file) === s.lock ? [...names].sort().reverse() : names;
  });
  const again = studyRecoveryPlan(s.root);
  assert.deepEqual(planned(again), [
    ['delete', s.descriptor], ['delete', s.pid], ['delete', wide], ['delete', aside], ['delete', other], ['delete', narrow], ['rmdir', s.lock],
  ]);
  assert.equal(again.id, plan.id);
});

test('#402: a lock name with a control character is printed escaped', { skip: POSIX_ONLY }, () => {
  const s = store();
  const name = 'pid\nplan ready';
  leftovers(s, [name]);
  const plan = studyRecoveryPlan(s.root);
  assert.equal(plan.ready, false);
  assert.equal(plan.lines.at(-2), `refused name ${s.lock}/"pid\\u000aplan ready"`);
  assert.ok(plan.lines.every((line) => !line.includes('\n')), 'one line per verdict');
  assert.equal(plan.lines.filter((line) => line === 'plan ready').length, 0);
});

test('#402: a lock name that is a directory withholds the plan', () => {
  const s = store();
  leftovers(s, []);
  fs.mkdirSync(s.pid);
  const plan = studyRecoveryPlan(s.root);
  assert.deepEqual([plan.ready, lineFor(plan, s.pid)], [false, `refused shape ${s.pid}`]);
});

test('#402: a descriptor, lock directory or `.training` of another kind withholds the plan', async (t) => {
  await t.test('the lock directory a file', () => {
    const s = store();
    fs.writeFileSync(s.lock, '1\n2\n');
    const plan = studyRecoveryPlan(s.root);
    assert.deepEqual([plan.ready, lineFor(plan, s.lock)], [false, `refused shape ${s.lock}`]);
  });
  await t.test('the descriptor a directory', () => {
    const s = store();
    fs.mkdirSync(s.descriptor);
    const plan = studyRecoveryPlan(s.root);
    assert.deepEqual([plan.ready, lineFor(plan, s.descriptor)], [false, `refused shape ${s.descriptor}`]);
  });
  // A name to remove of a kind that is neither a directory nor a link, beside a descriptor that is a plain file.
  for (const [kind, bits] of [['a FIFO', 0o010000n], ['a socket', 0o140000n], ['a character device', 0o020000n], ['a block device', 0o060000n]]) {
    for (const [label, key] of [['the descriptor', 'descriptor'], ['the lock record', 'pid']]) {
      await t.test(`${label} ${kind}`, (t) => {
        const s = store();
        leftovers(s);
        const original = fs.lstatSync.bind(fs);
        t.mock.method(fs, 'lstatSync', (file, options) => {
          const stat = original(file, options);
          return named(file) === s[key] && options?.bigint ? asKind(stat, bits) : stat;
        });
        const plan = studyRecoveryPlan(s.root, { platform: 'darwin', proof: () => true });
        assert.deepEqual([plan.ready, plan.removals, lineFor(plan, s[key])], [false, [], `refused shape ${s[key]}`]);
      });
    }
  }
  await t.test('`.training` a private file, refused before its proof', () => {
    const root = fs.realpathSync(createOwnedTempDir('holdem-recovery-plan'));
    const training = path.join(root, '.training');
    fs.writeFileSync(training, '', { mode: 0o600 });
    const proved = [];
    const plan = studyRecoveryPlan(root, { proof: (file) => { proved.push(file); return true; } });
    assert.deepEqual([plan.ready, lineFor(plan, training)], [false, `refused shape ${training}`]);
    assert.ok(!proved.includes(training), 'not proved');
  });
  await t.test('`.training` a link to a private directory', () => {
    const root = fs.realpathSync(createOwnedTempDir('holdem-recovery-plan'));
    const elsewhere = fs.realpathSync(createOwnedTempDir('holdem-recovery-target'));
    createPrivateDirectory(path.join(elsewhere, 'kept'));
    dirLink(path.join(elsewhere, 'kept'), path.join(root, '.training'));
    const plan = studyRecoveryPlan(root, { proof: () => true });
    assert.deepEqual([plan.ready, lineFor(plan, path.join(root, '.training'))], [false, `refused shape ${path.join(root, '.training')}`]);
  });
});

test('#402: the store argument is one absolute path with no character that ends or rewrites a line', () => {
  const s = store();
  const named = path.join(s.root, '-league');
  fs.mkdirSync(named, { mode: 0o700 });
  createPrivateDirectory(path.join(named, '.training'));
  for (const arg of [
    '', 'a\0b', undefined, ['x'], '-league', '--remove', 'league', `.${path.sep}league`, `..${path.sep}league`,
    `${named}\nLeague`, `${named}\tx`, `${named}\0x`, `${named}\u0085`, `${named}\u009b`, `${named}\u007f`,
    `${named}\u2028`, `${named}\u2029`,
  ]) {
    const plan = studyRecoveryPlan(arg);
    assert.deepEqual([plan.ready, plan.lines], [false, ['refused argument', 'plan withheld']], JSON.stringify(arg));
  }
  const plan = studyRecoveryPlan(named);
  assert.equal(plan.ready, true, plan.lines.join('\n'));
  assert.ok(plan.lines.includes(`store ${named}`));
  fs.writeFileSync(path.join(s.root, 'file'), '');
  const file = studyRecoveryPlan(path.join(s.root, 'file'));
  assert.deepEqual([file.ready, file.lines.at(-2)], [false, `refused path ${path.join(s.root, 'file')}`], 'a file is no store');
  const missing = studyRecoveryPlan(path.join(s.root, 'nope'));
  // A store directory that is not there is refused, like `.training` (a wrong store path, most likely).
  assert.deepEqual([missing.ready, missing.lines], [false, [`refused absent ${path.join(s.root, 'nope')}`, 'plan withheld']]);
});

test('#402: the command takes `<store>` or `--remove <plan id> <store>`, and nothing else', () => {
  const s = store();
  leftovers(s);
  const { id } = studyRecoveryPlan(s.root);
  for (const args of [
    [], [s.root, s.root], ['--remove'], ['--remove', s.root], ['--remove', id], [s.root, '--remove'], [s.root, '--remove', id],
    ['--remove', id, s.root, s.root], ['--remove', id.slice(1), s.root], [`--remove`, `${id}0`, s.root],
    ['--remove', `A${id.slice(1)}`, s.root], ['--remove', `${id.slice(1)}g`, s.root], ['--remove', ` ${id.slice(1)}`, s.root],
    ['--remove', s.root, id], undefined,
    // A well-formed id and store after any other first word.
    ['--plan', id, s.root], ['-remove', id, s.root], ['--REMOVE', id, s.root], ['--remove=', id, s.root], ['', id, s.root],
    ['--remove ', id, s.root], [' --remove', id, s.root],
  ]) {
    assert.deepEqual(studyRecoveryCommand(args), { code: 1, lines: ['refused argument', 'plan withheld'] }, JSON.stringify(args));
    assert.ok(nothingRemoved(s), `${JSON.stringify(args)}: nothing removed`);
  }
  const planOnly = studyRecoveryCommand([s.root]);
  assert.deepEqual([planOnly.code, planOnly.lines.at(-1)], [0, 'plan ready']);
  assert.ok(nothingRemoved(s));
  const removed = studyRecoveryCommand(['--remove', id, s.root]);
  assert.deepEqual([removed.code, removed.lines.at(-1)], [0, 'removal done']);
  assert.deepEqual(fs.readdirSync(s.training), []);
  const withheld = studyRecoveryCommand([path.join(s.root, 'nope')]);
  assert.equal(withheld.code, 1);
});

// What a command that refuses its arguments prints, where it runs; where it does not run, nothing.
const refusedOrNothing = (runs) => (runs ? [1, 'refused argument\nplan withheld\n'] : [0, '']);

test('#402: a linked spelling of the tool is the command only where node says so', { skip: POSIX_ONLY }, () => {
  // Before node said which module it started with, only the tool's own path answers (`refused runtime`); a link's
  // spelling answers nothing.
  const dir = fs.realpathSync(createOwnedTempDir('holdem-recovery-link'));
  const link = path.join(dir, 'study-recovery-plan.js');
  fs.symlinkSync(TOOL, link);
  const result = spawnSync(process.execPath, [link], { encoding: 'utf8', timeout: 120_000 });
  assert.deepEqual([result.status, result.stdout], refusedOrNothing(NODE_SAYS_MAIN), result.stderr);
  // The tool's own path answers everywhere: as the command, or with the runtime refused.
  const own = spawnSync(process.execPath, [TOOL], { encoding: 'utf8', timeout: 120_000 });
  assert.deepEqual([own.status, own.stdout], [1, NODE_SAYS_MAIN ? 'refused argument\nplan withheld\n' : `${RUNTIME_REFUSED}\nplan withheld\n`]);
});

test('#402: without node\'s word that the tool is its main module, nothing is read, planned or removed', (t) => {
  const s = store();
  leftovers(s);
  const { id } = studyRecoveryPlan(s.root);
  assert.equal(RUNTIME_REFUSED, 'refused runtime (needs Node 22.18+ or 24.2+)');
  const refused = { code: 1, lines: [RUNTIME_REFUSED, 'plan withheld'] };
  // Every file system call the plan and the removal make (and the diagnostics a proof could write), watched while the
  // refusal answers: none is made.
  const touched = [];
  for (const method of ['lstatSync', 'statSync', 'readdirSync', 'openSync', 'readFileSync', 'realpathSync', 'unlinkSync', 'rmdirSync', 'appendFileSync', 'writeFileSync']) {
    const original = fs[method];
    t.mock.method(fs, method, function watched(...args) { touched.push([method, String(args[0])]); return original.apply(this, args); });
  }
  const chdirs = [];
  t.mock.method(process, 'chdir', (dir) => { chdirs.push(String(dir)); });
  // The whole refusal: whether to answer (the path node was given, as text) and what.
  const answers = [];
  const entries = [];
  for (const args of [[s.root], ['--remove', id, s.root]]) entries.push(runsAsCommand(undefined, ['node', TOOL, ...args]));
  for (const main of [undefined, false, null, 'true', 1]) {
    answers.push(commandAnswer(main, [s.root]), commandAnswer(main, ['--remove', id, s.root]));
  }
  const refusedTouches = [...touched];
  const refusedChdirs = [...chdirs];
  // The control: the command itself, under the same watch, reads the store.
  const planned = commandAnswer(true, [s.root]);
  t.mock.restoreAll();
  assert.deepEqual([refusedTouches, refusedChdirs], [[], []]);
  assert.deepEqual(entries, [true, true]);
  for (const answer of answers) assert.deepEqual(answer, refused);
  assert.ok(nothingRemoved(s));
  assert.deepEqual(planned.lines.slice(-2), [`plan ${id}`, 'plan ready']);
  assert.ok(touched.some(([method, file]) => method === 'lstatSync' && file === s.descriptor), 'the watch sees the plan\'s reads');
  // The command line on this node: a removal, or the runtime refused with nothing removed.
  const removal = run(['--remove', id, s.root]);
  if (NODE_SAYS_MAIN) {
    assert.deepEqual([removal.status, removal.stdout.trim().split('\n').at(-1)], [0, 'removal done'], removal.stderr);
  } else {
    assert.deepEqual([removal.status, removal.stdout], [1, `${RUNTIME_REFUSED}\nplan withheld\n`], removal.stderr);
    assert.ok(nothingRemoved(s));
  }
});

test('#402: the tool without its `.js` is the command only where node says so', () => {
  // Before node said which module it started with, a spelling with no file of its own runs nothing.
  const result = spawnSync(process.execPath, [TOOL.slice(0, -'.js'.length)], { encoding: 'utf8', timeout: 120_000 });
  assert.deepEqual([result.status, result.stdout], refusedOrNothing(NODE_SAYS_MAIN), result.stderr);
});

test('#402: a program that imports a `.js` spelling of the tool runs itself, with a removal\'s arguments too', { skip: POSIX_ONLY }, () => {
  // `preview` is a program beside `preview.js` (a link to the tool); `gone` renames itself away before its import (the
  // disk no longer has the file node started); `retarget` replaces itself with a link to the tool before its import
  // (the disk now has the tool where node started the program); stdin (`-`) beside `-` and `-.js` links to the tool.
  const dir = fs.realpathSync(createOwnedTempDir('holdem-recovery-wrapper'));
  const importer = (name) => `import(require('node:url').pathToFileURL(require('node:path').join(__dirname, '${name}.js')).href).then(() => console.log('wrapper'));\n`;
  for (const name of ['preview', 'gone', 'retarget', '-', 'alias']) fs.symlinkSync(TOOL, path.join(dir, `${name}.js`));
  fs.symlinkSync(TOOL, path.join(dir, '-'));
  fs.writeFileSync(path.join(dir, 'preview'), importer('preview'));
  fs.writeFileSync(path.join(dir, 'gone'), `require('node:fs').renameSync(__filename, __filename + '.moved'); ${importer('gone')}`);
  fs.writeFileSync(path.join(dir, 'retarget'), `require('node:fs').unlinkSync(__filename); require('node:fs').symlinkSync(${JSON.stringify(TOOL)}, __filename); ${importer('retarget')}`);
  for (const [argv, expected] of [
    [path.join(dir, 'preview'), false], [path.join(dir, 'alias'), false], [path.join(dir, 'preview.js'), false], ['-', false],
    [path.join(dir, '-'), false],
  ]) {
    assert.equal(runsAsCommand(undefined, ['node', argv]), expected, argv);
  }
  const s = store();
  leftovers(s);
  const { id } = studyRecoveryPlan(s.root);
  for (const program of ['preview', 'gone', 'retarget']) {
    const result = spawnSync(process.execPath, [path.join(dir, program), '--remove', id, s.root], { encoding: 'utf8', timeout: 120_000 });
    assert.deepEqual([result.status, result.stdout], [0, 'wrapper\n'], `${program}: ${result.stderr}`);
    assert.ok(nothingRemoved(s), program);
  }
  const stdin = spawnSync(process.execPath, ['--input-type=module', '-', '--remove', id, s.root], {
    cwd: dir, input: "await import('./-.js'); console.log('wrapper');\n", encoding: 'utf8', timeout: 120_000,
  });
  assert.deepEqual([stdin.status, stdin.stdout], [0, 'wrapper\n'], stdin.stderr);
  assert.ok(nothingRemoved(s), 'stdin');
  // A `.js`-less spelling of a link to the tool is the command only where node says so.
  const alias = spawnSync(process.execPath, [path.join(dir, 'alias')], { encoding: 'utf8', timeout: 120_000 });
  assert.deepEqual([alias.status, alias.stdout], refusedOrNothing(NODE_SAYS_MAIN), alias.stderr);
});

test('#402: the command runs only as node\'s main module, never for a program that imports the tool', () => {
  const bare = TOOL.slice(0, -'.js'.length);
  // Where node says (`import.meta.main`), that decides.
  assert.equal(runsAsCommand(true, ['node']), true);
  assert.equal(runsAsCommand(true, ['node', bare]), true);
  assert.equal(runsAsCommand(false, ['node', TOOL]), false);
  // Before node said: whether the path node was given is, as text, this file's own — then the command answers only
  // `refused runtime` (commandAnswer).
  for (const [argv, expected] of [
    [['node', TOOL], true],
    [['node', path.join(path.dirname(TOOL), 'Study-recovery-plan.js')], false],
    [['node', `${TOOL}.preview.mjs`], false],
    [['node', bare], false],
    [['node', '-'], false],
    [['node'], false],
    [['node', ''], false],
    [['node', path.join(path.dirname(TOOL), 'study-service.js')], false],
  ]) {
    assert.equal(runsAsCommand(undefined, argv), expected, JSON.stringify(argv));
  }
  // Programs that import the tool with a removal's arguments as theirs: evaluated code (`-e`, `--eval`) given the
  // tool's own spelling or another, and a preload under a syntax check (`--check`, `-c`) of the tool. Nothing is
  // removed; where node does not say which module is its main, the tool's own spelling has it answer `refused runtime`.
  const s = store();
  leftovers(s);
  const { id } = studyRecoveryPlan(s.root);
  const url = JSON.stringify(new URL('../tools/study-recovery-plan.js', import.meta.url).href);
  const refusal = (spelling) => (!NODE_SAYS_MAIN && spelling === TOOL ? [1, `${RUNTIME_REFUSED}\nplan withheld\n`] : [0, '']);
  for (const flag of ['-e', '--eval']) {
    for (const spelling of [TOOL, bare]) {
      const result = spawnSync(process.execPath, ['--input-type=module', flag, `await import(${url}); console.log('imported')`, spelling, '--remove', id, s.root], { encoding: 'utf8', timeout: 120_000 });
      const [status, said] = refusal(spelling);
      assert.deepEqual([result.status, result.stdout], [status, `${said}imported\n`], `${flag} ${spelling}: ${result.stderr}`);
      assert.ok(nothingRemoved(s), `${flag} ${spelling}`);
    }
  }
  const preload = path.join(fs.realpathSync(createOwnedTempDir('holdem-recovery-preload')), 'preview.mjs');
  fs.writeFileSync(preload, `await import(${url});\nconsole.log('preloaded');\n`);
  for (const flag of ['--check', '-c']) {
    for (const spelling of [TOOL, bare]) {
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, flag, spelling, '--remove', id, s.root], { encoding: 'utf8', timeout: 120_000 });
      const [status, said] = refusal(spelling);
      assert.deepEqual([result.status, result.stdout], [status, `${said}preloaded\n`], `${flag} ${spelling}: ${result.stderr}`);
      assert.ok(nothingRemoved(s), `${flag} ${spelling}`);
    }
  }
});

test('#402: a relative store is refused by both commands, from inside the store too', { skip: COMMAND_RUNS }, () => {
  // Run in the store, `.` names it: only the argument's form refuses it, for the plan and for a removal whose id is
  // the store's own.
  const s = store();
  leftovers(s);
  const { id } = studyRecoveryPlan(s.root);
  for (const args of [['.'], ['--remove', id, '.'], ['--remove', id, path.basename(s.root)]]) {
    const cwd = args.at(-1) === '.' ? s.root : path.dirname(s.root);
    const result = spawnSync(process.execPath, [TOOL, ...args], { cwd, encoding: 'utf8', timeout: 120_000 });
    assert.deepEqual([result.status, result.stdout], [1, 'refused argument\nplan withheld\n'], JSON.stringify(args));
    assert.ok(nothingRemoved(s), JSON.stringify(args));
  }
  assert.equal(studyRecoveryPlan(s.root).id, id, 'the store as it was');
});

test('#402: the store line and the id are the store\'s resolved path, however the argument spells it', () => {
  // `.` and `..` are resolved as text, as the study service does: the line the operator checks is the path removed.
  const s = store();
  leftovers(s);
  const plan = studyRecoveryPlan(s.root);
  for (const spelling of [`${s.root}${path.sep}.training${path.sep}..`, `${s.root}${path.sep}.`, `${s.root}${path.sep}`]) {
    const again = studyRecoveryPlan(spelling);
    assert.ok(again.lines.includes(`store ${s.root}`), `${spelling}: ${again.lines.join(' | ')}`);
    assert.ok(!again.lines.includes(`store ${spelling}`), spelling);
    assert.equal(again.id, plan.id, spelling);
    assert.deepEqual(planned(again), planned(plan), spelling);
  }
  const removed = studyRecoveryCommand(['--remove', plan.id, `${s.root}${path.sep}.training${path.sep}..`]);
  assert.deepEqual([removed.code, removed.lines.at(-1)], [0, 'removal done']);
  assert.deepEqual(fs.readdirSync(s.training), []);
});

test('#402: a store without `.training` has nothing to recover and withholds the plan', () => {
  const root = fs.realpathSync(createOwnedTempDir('holdem-recovery-plan'));
  const plan = studyRecoveryPlan(root);
  assert.deepEqual([plan.ready, plan.lines.slice(-2)], [false, [`refused absent ${path.join(root, '.training')}`, 'plan withheld']]);
});

test('#402: a store path through a symbolic link is refused, whatever it resolves to', { skip: POSIX_ONLY }, () => {
  const s = store();
  leftovers(s);
  const base = fs.realpathSync(createOwnedTempDir('holdem-recovery-links'));
  // An ancestor link the study service would follow to the same directory: still not the real path.
  fs.symlinkSync(path.dirname(s.root), path.join(base, 'parent'));
  const throughParent = path.join(base, 'parent', path.basename(s.root));
  // The store itself a link, also with a trailing separator (the service refuses both).
  fs.symlinkSync(s.root, path.join(base, 'store'));
  // A link whose target holds `..`: `view` -> `hop/../tables`, `hop` -> `<archive>/slot`. The kernel reads
  // `view/league` as `<archive>/tables/league`; Node's realpath folds the target first and names `<base>/tables/league`.
  // Two stores, both private and stopped.
  const archive = fs.realpathSync(createOwnedTempDir('holdem-recovery-archive'));
  fs.mkdirSync(path.join(archive, 'slot'));
  for (const parent of [archive, base]) {
    fs.mkdirSync(path.join(parent, 'tables', 'league'), { recursive: true });
    createPrivateDirectory(path.join(parent, 'tables', 'league', '.training'));
  }
  fs.symlinkSync(path.join(archive, 'slot'), path.join(base, 'hop'));
  fs.symlinkSync('hop/../tables', path.join(base, 'view'));
  // The same links with an ordinary directory between them and the store: a link anywhere above it, not just right above.
  for (const parent of [archive, base]) {
    fs.mkdirSync(path.join(parent, 'tables', 'division', 'league'), { recursive: true });
    createPrivateDirectory(path.join(parent, 'tables', 'division', 'league', '.training'));
  }
  const real = path.join(base, 'real', 'division', 'league');
  fs.mkdirSync(real, { recursive: true });
  createPrivateDirectory(path.join(real, '.training'));
  fs.symlinkSync(path.join(base, 'real'), path.join(base, 'up'));
  for (const arg of [
    throughParent, path.join(base, 'store'), `${path.join(base, 'store')}/`, path.join(base, 'view', 'league'),
    path.join(base, 'view', 'division', 'league'), path.join(base, 'up', 'division', 'league'),
  ]) {
    const plan = studyRecoveryPlan(arg);
    assert.equal(plan.ready, false, `${arg}\n${plan.lines.join('\n')}`);
    assert.deepEqual(plan.removals, []);
    assert.ok(!plan.lines.some((line) => line.startsWith('store ')), `no store line for ${arg}`);
    assert.ok(plan.lines.some((line) => line.startsWith('refused path ')), `${arg}: ${plan.lines.join(' | ')}`);
  }
  assert.ok(nothingRemoved(s));
});

test('#402: the store\'s path is read name by name from the root down, then `.training`', (t) => {
  const s = store();
  const read = [];
  const original = fs.lstatSync.bind(fs);
  t.mock.method(fs, 'lstatSync', (file, ...rest) => { read.push(String(file)); return original(file, ...rest); });
  const plan = studyRecoveryPlan(s.root, { platform: 'darwin', proof: () => true });
  t.mock.restoreAll();
  assert.equal(plan.ready, true, plan.lines.join('\n'));
  const names = [];
  for (let at = s.root; ; at = path.dirname(at)) {
    names.unshift(at);
    if (path.dirname(at) === at) break;
  }
  assert.ok(names.length >= 3, names.join(' '));
  assert.deepEqual(read.slice(0, names.length + 1), [...names, s.training]);
});

test('#402: a store path through a Windows junction is refused', { skip: WINDOWS_ONLY }, () => {
  const s = store();
  leftovers(s);
  const base = fs.realpathSync(createOwnedTempDir('holdem-recovery-links'));
  dirLink(path.dirname(s.root), path.join(base, 'parent'));
  dirLink(s.root, path.join(base, 'store'));
  // A junction with an ordinary directory between it and the store.
  const real = path.join(base, 'real', 'division', 'league');
  fs.mkdirSync(real, { recursive: true });
  createPrivateDirectory(path.join(real, '.training'));
  dirLink(path.join(base, 'real'), path.join(base, 'up'));
  for (const arg of [path.join(base, 'parent', path.basename(s.root)), path.join(base, 'store'), path.join(base, 'up', 'division', 'league')]) {
    const plan = studyRecoveryPlan(arg);
    assert.deepEqual([plan.ready, plan.removals, plan.lines], [false, [], [`refused path ${arg}`, 'plan withheld']], arg);
    const removed = studyRecoveryCommand(['--remove', studyRecoveryPlan(s.root).id, arg]);
    assert.equal(removed.code, 1);
  }
  assert.ok(nothingRemoved(s));
});

test('#402: a link whose target folds back to itself is refused, and the command ends', { skip: POSIX_ONLY || COMMAND_RUNS }, () => {
  // `view` -> `hop/../view`, `hop` -> `<archive>/slot`: the kernel reads `view/league` as `<archive>/view/league`, a real
  // private store; Node's resolver folds the target back to `view` and starts again from the same path. The command
  // runs as a child with a wall-clock limit, as an operator runs it, so a resolver that never finishes fails here.
  const base = fs.realpathSync(createOwnedTempDir('holdem-recovery-fold'));
  const archive = fs.realpathSync(createOwnedTempDir('holdem-recovery-fold-archive'));
  fs.mkdirSync(path.join(archive, 'slot'));
  fs.mkdirSync(path.join(archive, 'view', 'league'), { recursive: true });
  createPrivateDirectory(path.join(archive, 'view', 'league', '.training'));
  fs.symlinkSync(path.join(archive, 'slot'), path.join(base, 'hop'));
  fs.symlinkSync('hop/../view', path.join(base, 'view'));
  const arg = path.join(base, 'view', 'league');
  const child = spawnSync(process.execPath, [TOOL, arg], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(child.error, undefined, 'the command ended');
  assert.equal(child.status, 1, child.stderr);
  assert.deepEqual(child.stdout.trim().split('\n').slice(-2), [`refused path ${arg}`, 'plan withheld']);
  const physical = studyRecoveryPlan(path.join(archive, 'view', 'league'));
  assert.equal(physical.ready, true, physical.lines.join('\n'));
});

test('#402: a `.training` or store the study service would refuse withholds the plan', { skip: POSIX_ONLY }, async (t) => {
  await t.test('`.training` readable by others', () => {
    const s = store();
    leftovers(s);
    fs.chmodSync(s.training, 0o755);
    const plan = studyRecoveryPlan(s.root);
    assert.deepEqual([plan.ready, verdicts(plan).slice(0, 3)], [false, ['ok', 'store', 'refused']]);
  });
  await t.test('the store readable by others is a store the service opens', () => {
    const s = store();
    leftovers(s);
    fs.chmodSync(s.root, 0o755);
    const plan = studyRecoveryPlan(s.root);
    assert.equal(plan.ready, true, plan.lines.join('\n'));
  });
  await t.test('the store writable by its group', () => {
    const s = store();
    fs.chmodSync(s.root, 0o770);
    const plan = studyRecoveryPlan(s.root);
    assert.deepEqual([plan.ready, verdicts(plan)], [false, ['refused', 'plan']]);
  });
});

// Windows verdicts, driven on every platform: a name whose metadata read is refused is pending (Windows deletes a
// name another program holds open only when that program lets go); a proof that could not run is retried.
test('#402: Windows names still being deleted, and a proof that could not run', async (t) => {
  const proved = () => true;
  // Every metadata read of `target` refused, from now to the end of the subtest `t`.
  const refuse = (t, target, code = 'EPERM') => {
    const original = fs.lstatSync.bind(fs);
    t.mock.method(fs, 'lstatSync', (file, ...rest) => {
      if (named(file) === target) throw Object.assign(new Error(code), { code });
      return original(file, ...rest);
    });
  };
  // The first reads: the store's path from the root down (reported as the store), then `.training`.
  for (const [label, at, reported] of [
    ['the store', (s) => s.root, (s) => s.root],
    ['a directory above the store', (s) => path.dirname(s.root), (s) => s.root],
    ['`.training`', (s) => s.training, (s) => s.training],
  ]) {
    for (const [code, verdict] of [['EPERM', 'pending'], ['EIO', 'refused stat:EIO']]) {
      await t.test(`${label} unreadable (${code})`, (t) => {
        const s = store();
        leftovers(s);
        refuse(t, at(s), code);
        const plan = studyRecoveryPlan(s.root, { platform: 'win32', proof: proved });
        assert.deepEqual([plan.ready, plan.lines.slice(-2)], [false, [`${verdict} ${reported(s)}`, 'plan withheld']]);
      });
    }
  }
  await t.test('the lock directory pending', (t) => {
    const s = store();
    leftovers(s);
    refuse(t, s.lock);
    const plan = studyRecoveryPlan(s.root, { platform: 'win32', proof: proved });
    assert.deepEqual([plan.ready, lineFor(plan, s.lock)], [false, `pending ${s.lock}`]);
  });
  await t.test('a lock name pending', (t) => {
    const s = store();
    leftovers(s);
    refuse(t, s.pid);
    const plan = studyRecoveryPlan(s.root, { platform: 'win32', proof: proved });
    assert.deepEqual([plan.ready, lineFor(plan, s.pid)], [false, `pending ${s.pid}`]);
  });
  await t.test('the descriptor pending', (t) => {
    const s = store();
    leftovers(s);
    refuse(t, s.descriptor);
    const plan = studyRecoveryPlan(s.root, { platform: 'win32', proof: proved });
    assert.deepEqual([plan.ready, lineFor(plan, s.descriptor)], [false, `pending ${s.descriptor}`]);
  });
  await t.test('the same refusal off Windows is not a deletion', (t) => {
    const s = store();
    leftovers(s);
    refuse(t, s.lock);
    const plan = studyRecoveryPlan(s.root, { platform: 'darwin', proof: proved });
    assert.deepEqual([plan.ready, lineFor(plan, s.lock)], [false, `refused stat:EPERM ${s.lock}`]);
  });
  await t.test('a listing refused as busy (a holder without listing share): pending, and the plan once it lets go', (t) => {
    const s = store();
    leftovers(s);
    const original = fs.readdirSync.bind(fs);
    let held = true;
    t.mock.method(fs, 'readdirSync', (file, ...rest) => {
      if (held && named(file) === s.lock) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      return original(file, ...rest);
    });
    const plan = studyRecoveryPlan(s.root, { platform: 'win32', proof: proved });
    assert.deepEqual([plan.ready, plan.removals, lineFor(plan, s.lock)], [false, [], `pending ${s.lock}`]);
    held = false;
    assert.equal(studyRecoveryPlan(s.root, { platform: 'win32', proof: proved }).ready, true);
    held = true;
    const posix = studyRecoveryPlan(s.root, { platform: 'darwin', proof: proved });
    assert.deepEqual([posix.ready, lineFor(posix, s.lock)], [false, `refused list:EBUSY ${s.lock}`], 'off Windows, not a holder');
  });
  await t.test('a listing refused while the metadata reads: a permission, not a deletion', (t) => {
    const s = store();
    leftovers(s);
    const original = fs.readdirSync.bind(fs);
    t.mock.method(fs, 'readdirSync', (file, ...rest) => {
      if (named(file) === s.lock) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return original(file, ...rest);
    });
    const plan = studyRecoveryPlan(s.root, { platform: 'win32', proof: proved });
    assert.deepEqual([plan.ready, lineFor(plan, s.lock)], [false, `refused list:EPERM ${s.lock}`]);
  });
  await t.test('a listing refused for another reason: refused with its code, not pending', (t) => {
    const s = store();
    leftovers(s);
    const original = fs.readdirSync.bind(fs);
    t.mock.method(fs, 'readdirSync', (file, ...rest) => {
      if (named(file) === s.lock) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return original(file, ...rest);
    });
    const plan = studyRecoveryPlan(s.root, { platform: 'win32', proof: proved });
    assert.deepEqual([plan.ready, lineFor(plan, s.lock)], [false, `refused list:EIO ${s.lock}`]);
  });
  await t.test('a listing refused with the metadata refused too: pending', (t) => {
    const s = store();
    leftovers(s);
    const original = fs.readdirSync.bind(fs);
    t.mock.method(fs, 'readdirSync', (file, ...rest) => {
      if (named(file) !== s.lock) return original(file, ...rest);
      refuse(t, s.lock);
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    });
    const plan = studyRecoveryPlan(s.root, { platform: 'win32', proof: proved });
    assert.deepEqual([plan.ready, lineFor(plan, s.lock)], [false, `pending ${s.lock}`]);
  });
  await t.test('a proof that could not run is retried; one that refused is not', () => {
    const s = store();
    leftovers(s);
    const timedOut = (file, { onUnproven }) => {
      if (file !== s.training) return true;
      onUnproven('powershell:status=null error=ETIMEDOUT stderr=first\r\nsecond');
      return false;
    };
    const retried = studyRecoveryPlan(s.root, { platform: 'win32', proof: timedOut });
    assert.equal(retried.ready, false);
    assert.equal(lineFor(retried, s.training), `retry ${s.training} powershell:status=null error=ETIMEDOUT stderr=first\\u000d\\u000asecond`);
    assert.ok(retried.lines.every((line) => !/[\r\n]/.test(line)), 'one line per verdict');
    const denied = (file, { onUnproven }) => {
      if (file !== s.training) return true;
      onUnproven(`acl:${file} {"owner":"S-1-5-32-544"}`);
      return false;
    };
    const refused = studyRecoveryPlan(s.root, { platform: 'win32', proof: denied });
    assert.equal(refused.ready, false);
    assert.match(lineFor(refused, s.training), /^refused /);
  });
  await t.test('the parent lock is checked on Windows, and left out of the removals', () => {
    const s = store();
    leftovers(s);
    const parent = path.join(s.root, 'loop.lock.d');
    const seen = [];
    const plan = studyRecoveryPlan(s.root, { platform: 'win32', proof: (file) => { seen.push(file); return true; } });
    assert.equal(plan.ready, true, plan.lines.join('\n'));
    assert.ok(seen.includes(s.lock), 'the lock directory is proved');
    assert.equal(lineFor(plan, parent), `absent ${parent}`);
    assert.ok(!plan.removals.some(([, file]) => file.startsWith(parent)));
    fs.mkdirSync(parent);
    const refusedParent = studyRecoveryPlan(s.root, {
      platform: 'win32',
      proof: (file, { onUnproven }) => (file === parent ? (onUnproven(`acl:${file} {}`), false) : true),
    });
    assert.deepEqual([refusedParent.ready, lineFor(refusedParent, parent)?.split(' ')[0]], [false, 'refused']);
    const unprovedParent = studyRecoveryPlan(s.root, {
      platform: 'win32',
      proof: (file, { onUnproven }) => (file === parent ? (onUnproven('powershell:status=null error=ETIMEDOUT stderr='), false) : true),
    });
    assert.deepEqual([unprovedParent.ready, lineFor(unprovedParent, parent)?.split(' ')[0]], [false, 'retry']);
    // Off Windows the study service's proof does not read it: the same parent neither shows nor withholds the plan.
    const posix = studyRecoveryPlan(s.root, {
      platform: 'darwin',
      proof: (file, { onUnproven }) => (file.startsWith(parent) ? (onUnproven(`acl:${file} {}`), false) : true),
    });
    assert.equal(posix.ready, true, posix.lines.join('\n'));
    assert.equal(lineFor(posix, parent), undefined);
  });
  await t.test('a lock directory the proof refuses withholds the plan', () => {
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan(s.root, {
      platform: 'win32',
      proof: (file, { onUnproven }) => (file === s.lock ? (onUnproven(`acl:${file} {}`), false) : true),
    });
    assert.deepEqual([plan.ready, lineFor(plan, s.lock)?.split(' ')[0]], [false, 'refused']);
  });
  await t.test('the parent lock record the proof refuses withholds the plan', () => {
    const s = store();
    leftovers(s);
    const parent = path.join(s.root, 'loop.lock.d');
    fs.mkdirSync(parent);
    fs.writeFileSync(path.join(parent, 'pid'), '1\n2\n');
    const record = path.join(parent, 'pid');
    const plan = studyRecoveryPlan(s.root, {
      platform: 'win32',
      proof: (file, { onUnproven }) => (file === record ? (onUnproven(`acl:${file} {}`), false) : true),
    });
    assert.deepEqual([plan.ready, plan.removals, lineFor(plan, record)?.split(' ')[0]], [false, [], 'refused']);
    assert.ok(!plan.lines.some((line) => /^(delete|rmdir) /.test(line)), 'no removal line');
  });
  await t.test('the parent lock pending withholds the plan', (t) => {
    const s = store();
    leftovers(s);
    const parent = path.join(s.root, 'loop.lock.d');
    fs.mkdirSync(parent);
    refuse(t, parent);
    const plan = studyRecoveryPlan(s.root, { platform: 'win32', proof: proved });
    assert.deepEqual([plan.ready, lineFor(plan, parent)], [false, `pending ${parent}`]);
  });
  for (const [label, at] of [['the parent lock', (s) => path.join(s.root, 'loop.lock.d')], ['its record', (s) => path.join(s.root, 'loop.lock.d', 'pid')]]) {
    await t.test(`${label} unreadable (EIO) is refused, not pending`, (t) => {
      const s = store();
      leftovers(s);
      fs.mkdirSync(path.join(s.root, 'loop.lock.d'));
      fs.writeFileSync(path.join(s.root, 'loop.lock.d', 'pid'), '1\n2\n');
      refuse(t, at(s), 'EIO');
      const plan = studyRecoveryPlan(s.root, { platform: 'win32', proof: proved });
      assert.deepEqual([plan.ready, plan.lines.slice(-2)], [false, [`refused stat:EIO ${at(s)}`, 'plan withheld']]);
    });
  }
});

test('#402: a name to remove that is a link withholds the plan, on every platform', async (t) => {
  const target = () => {
    const dir = fs.realpathSync(createOwnedTempDir('holdem-recovery-target'));
    fs.writeFileSync(path.join(dir, 'kept'), 'kept');
    return dir;
  };
  for (const [label, at] of [
    ['the descriptor', (s) => s.descriptor],
    ['the lock record', (s) => s.pid],
    ['a reclaim name', (s) => path.join(s.lock, 'pid.reclaim.4242.0123abcd')],
  ]) {
    await t.test(label, () => {
      const s = store();
      fs.mkdirSync(s.lock);
      const elsewhere = target();
      dirLink(elsewhere, at(s));
      const plan = studyRecoveryPlan(s.root);
      assert.deepEqual([plan.ready, lineFor(plan, at(s))], [false, `refused shape ${at(s)}`]);
      assert.equal(remove(plan).done, false, 'a withheld plan removes nothing');
      assert.equal(fs.readFileSync(path.join(elsewhere, 'kept'), 'utf8'), 'kept');
    });
  }
  await t.test('the lock directory', () => {
    const s = store();
    const elsewhere = target();
    fs.writeFileSync(path.join(elsewhere, 'pid'), '1\n2\n');
    dirLink(elsewhere, s.lock);
    const plan = studyRecoveryPlan(s.root);
    assert.deepEqual([plan.ready, lineFor(plan, s.lock)], [false, `refused shape ${s.lock}`]);
    assert.ok(fs.existsSync(path.join(elsewhere, 'pid')));
  });
});

test('#402: removal removes exactly a ready plan\'s names, in order, and leaves a store that plans empty', () => {
  const s = store();
  leftovers(s, ['pid', 'pid.reclaim.4242.0123abcd']);
  const plan = studyRecoveryPlan(s.root);
  const removed = remove(plan);
  assert.equal(removed.done, true, removed.lines.join('\n'));
  const shownPlan = plan.lines.filter((line) => line !== `plan ${plan.id}`);
  assert.deepEqual(removed.lines.slice(0, shownPlan.length), shownPlan, 'the plan is printed first, without its id');
  assert.ok(removed.lines.every((line) => !line.includes(plan.id)));
  assert.deepEqual(removed.lines.filter((line) => line.startsWith('removed ')), planned(plan).map(([, file]) => `removed ${file}`));
  assert.equal(removed.lines.at(-1), 'removal done');
  assert.deepEqual(fs.readdirSync(s.training), []);
  const again = studyRecoveryPlan(s.root);
  assert.deepEqual([again.ready, again.removals], [true, []]);
});

test('#402: a reclaim name that is a hard link to `pid` (a reclaimer that died holding it) is removed with it', () => {
  // The engine's reclaim links `pid` to its reclaim name: both names one file. Removing `pid` changes that file's
  // change time and link count, which removal must not read as a change.
  const s = store();
  leftovers(s, ['pid']);
  const aside = path.join(s.lock, 'pid.reclaim.4242.0123abcd');
  fs.linkSync(s.pid, aside);
  const plan = studyRecoveryPlan(s.root);
  assert.deepEqual(planned(plan), [['delete', s.descriptor], ['delete', s.pid], ['delete', aside], ['rmdir', s.lock]]);
  const removed = remove(plan);
  assert.deepEqual([removed.done, removed.lines.at(-1)], [true, 'removal done'], removed.lines.join('\n'));
  assert.deepEqual(fs.readdirSync(s.training), []);
});

test('#402: removal needs the id of the plan it makes again', async (t) => {
  await t.test('another id removes nothing', () => {
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan(s.root);
    const other = plan.id === '0123456789abcdef' ? 'fedcba9876543210' : '0123456789abcdef';
    const removed = removeStudyRecoveryPlan(plan, other);
    assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, ['changed plan', 'removal stopped']]);
    assert.ok(nothingRemoved(s));
    const command = studyRecoveryCommand(['--remove', other, s.root]);
    assert.deepEqual([command.code, command.lines.slice(-2)], [1, ['changed plan', 'removal stopped']]);
    // The id of the plan it met is not printed: an operator gets an id only from a plan, with its store line.
    assert.ok(command.lines.every((line) => !line.includes(plan.id)), command.lines.join('\n'));
    assert.ok(nothingRemoved(s));
  });
  await t.test('a withheld plan removes nothing, whatever the id', () => {
    const s = store();
    leftovers(s, ['pid', 'other']);
    const plan = studyRecoveryPlan(s.root);
    const removed = removeStudyRecoveryPlan(plan, '0123456789abcdef');
    assert.deepEqual([removed.done, removed.lines], [false, plan.lines]);
    assert.ok(nothingRemoved(s));
  });
});

test('#402: the id is compared as text: two ids one digit apart are two ids', () => {
  const plan = { ready: true, id: '1000000000000000', removals: [], lines: ['plan 1000000000000000', 'plan ready'] };
  for (const other of ['1000000000000001', '100000000000000f', '0000000000000000']) {
    assert.deepEqual(removeStudyRecoveryPlan(plan, other), { done: false, lines: ['plan ready', 'changed plan', 'removal stopped'] }, other);
  }
  assert.deepEqual(removeStudyRecoveryPlan(plan, plan.id), { done: true, lines: ['plan ready', 'removal done'] });
});

// The id's encoding, from values with their upper bits set — the device and `.training`'s inode as the negative
// (signed) values Node can give (shared/exact-stat.js): a known answer computed here from the design's formula.
test('#402: the plan id is the design\'s hash of the values it binds', (t) => {
  const s = store();
  leftovers(s);
  const dev = -0x0123456789abcdf0n; // 0xfedcba9876543210 as unsigned 64 bits
  const fixed = new Map([
    [s.root, { ino: 0x1111000000000001n }],
    [s.training, { ino: -0x2222000000000002n }], // 0xddddfffffffffffe
    [s.descriptor, { ino: 0x3333000000000003n, size: 3n, ctimeNs: 1700000000123456789n }],
    [s.lock, { ino: 0x5555000000000005n, size: 64n, ctimeNs: 1700000000555555555n }],
    [s.pid, { ino: 0x4444000000000004n, size: 4n, ctimeNs: 1700000000987654321n }],
  ]);
  const original = fs.lstatSync.bind(fs);
  t.mock.method(fs, 'lstatSync', (file, options) => {
    const stat = original(file, options);
    const fields = fixed.get(String(file));
    return fields && options?.bigint ? withField(stat, { dev, ...fields }) : stat;
  });
  const plan = studyRecoveryPlan(s.root, { platform: 'darwin', proof: () => true });
  assert.equal(plan.ready, true, plan.lines.join('\n'));
  const expected = createHash('sha256').update(JSON.stringify([
    s.root, 'fedcba9876543210', ['1111000000000001', 'ddddfffffffffffe'],
    [[s.descriptor, '3333000000000003', '3', '1700000000123456789'], [s.pid, '4444000000000004', '4', '1700000000987654321'],
      [s.lock, '5555000000000005', '64', '1700000000555555555']],
  ])).digest('hex').slice(0, 16);
  assert.equal(plan.id, expected);
  assert.deepEqual(plan.lines.slice(-5), [`delete ${s.descriptor}`, `delete ${s.pid}`, `rmdir ${s.lock}`, `plan ${expected}`, 'plan ready']);
});

// What the id binds: the operator checked one plan; a removal under that id meets only that plan.
test('#402: a change between the plan and the removal gives another id', async (t) => {
  const before = (s) => { leftovers(s, ['pid']); return studyRecoveryPlan(s.root); };
  const stopsWith = (s, plan) => {
    const removed = studyRecoveryCommand(['--remove', plan.id, s.root]);
    assert.equal(removed.code, 1, removed.lines.join('\n'));
    assert.equal(removed.lines.at(-2), 'changed plan');
    const again = studyRecoveryPlan(s.root).id;
    assert.ok(removed.lines.every((line) => !line.includes(again) && !/^plan [0-9a-f]{16}$/.test(line)), `no id printed: ${removed.lines.join(' | ')}`);
    assert.ok(fs.existsSync(s.descriptor), 'nothing removed');
  };
  await t.test('a removal name given another file', () => {
    const s = store();
    const plan = before(s);
    fs.renameSync(s.pid, `${s.pid}.old`);
    fs.writeFileSync(s.pid, '1\n2\n');
    fs.unlinkSync(`${s.pid}.old`);
    stopsWith(s, plan);
  });
  await t.test('a lock name added', () => {
    const s = store();
    const plan = before(s);
    fs.linkSync(s.pid, path.join(s.lock, 'pid.reclaim.4242.0123abcd'));
    stopsWith(s, plan);
  });
  await t.test('the descriptor rewritten in place (same identity, a new change time)', () => {
    const s = store();
    const plan = before(s);
    const was = fs.lstatSync(s.descriptor, { bigint: true });
    // Rewritten until its change time moves on: a file system's clock can be coarser than this test.
    const end = Date.now() + 10_000;
    let now = was;
    while (now.ctimeNs === was.ctimeNs && Date.now() < end) {
      fs.writeFileSync(s.descriptor, '{}\n');
      now = fs.lstatSync(s.descriptor, { bigint: true });
    }
    assert.deepEqual([now.dev, now.ino], [was.dev, was.ino], 'the same file');
    assert.notEqual(now.ctimeNs, was.ctimeNs, 'its change time moved');
    stopsWith(s, plan);
  });
  await t.test('the same directory spelled another way', (t) => {
    const s = store();
    const base = path.basename(s.root);
    const other = path.join(path.dirname(s.root), base === base.toUpperCase() ? base.toLowerCase() : base.toUpperCase());
    const seen = (() => { try { return fs.lstatSync(other, { bigint: true }); } catch { return null; } })();
    const real = fs.lstatSync(s.root, { bigint: true });
    if (!seen || seen.dev !== real.dev || seen.ino !== real.ino) { t.skip('a case-sensitive volume'); return; }
    // With nothing to remove, the spelling is the only value that differs.
    const [empty, emptyOther] = [studyRecoveryPlan(s.root), studyRecoveryPlan(other)];
    assert.deepEqual([empty.ready, emptyOther.ready], [true, true], [...empty.lines, ...emptyOther.lines].join('\n'));
    assert.notEqual(emptyOther.id, empty.id);
    const plan = before(s);
    const again = studyRecoveryPlan(other);
    assert.equal(again.ready, true, again.lines.join('\n'));
    assert.notEqual(again.id, plan.id);
    stopsWith({ ...s, root: other }, plan);
  });
  // With nothing to remove, the directory's own inode is the only value that differs.
  const replaced = (s, at, make) => {
    const plan = studyRecoveryPlan(s.root);
    assert.equal(plan.ready, true, plan.lines.join('\n'));
    const fresh = `${at}.new`;
    make(fresh);
    fs.renameSync(at, `${at}.old`);
    fs.renameSync(fresh, at);
    const again = studyRecoveryPlan(s.root);
    assert.equal(again.ready, true, again.lines.join('\n'));
    assert.deepEqual(planned(again), planned(plan));
    assert.notEqual(again.id, plan.id);
    const removed = removeStudyRecoveryPlan(again, plan.id);
    assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, ['changed plan', 'removal stopped']]);
  };
  await t.test('`.training` replaced by another directory', () => {
    const s = store();
    replaced(s, s.training, (fresh) => createPrivateDirectory(fresh));
  });
  await t.test('the store directory replaced by another', () => {
    const s = nestedStore();
    replaced(s, s.root, (fresh) => { createPrivateDirectory(fresh); createPrivateDirectory(path.join(fresh, '.training')); });
  });
});

// Each value the id binds, moved alone: the metadata read answers with one field changed, everything else as it was.
// The store and `.training` with nothing to remove, so only their own values are in the id. The device is moved for
// the store and every name below it (each must be on the store's device).
test('#402: every value the plan id binds changes it alone', async (t) => {
  const moved = (t, at, field, by = 1n) => {
    const original = fs.lstatSync.bind(fs);
    t.mock.method(fs, 'lstatSync', (file, options) => {
      const stat = original(file, options);
      if (!at(String(file)) || !options?.bigint) return stat;
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { [field]: stat[field] + by });
    });
  };
  const only = (name) => (file) => file === name;
  const under = (root) => (file) => file === root || file.startsWith(`${root}${path.sep}`);
  for (const [label, at, field, names] of [
    ['the store and every name below it', (s) => under(s.root), 'dev', null],
    ['the store directory', (s) => only(s.root), 'ino', null],
    ['`.training`', (s) => only(s.training), 'ino', null],
    ['the descriptor', (s) => only(s.descriptor), 'ino', ['pid']],
    ['the descriptor', (s) => only(s.descriptor), 'size', ['pid']],
    ['the descriptor', (s) => only(s.descriptor), 'ctimeNs', ['pid']],
  ]) {
    await t.test(`${label}: ${field}`, (t) => {
      const s = store();
      if (names) leftovers(s, names);
      const plan = studyRecoveryPlan(s.root);
      assert.equal(plan.ready, true, plan.lines.join('\n'));
      moved(t, at(s), field);
      const again = studyRecoveryPlan(s.root);
      assert.equal(again.ready, true, again.lines.join('\n'));
      assert.deepEqual(planned(again), planned(plan), 'the same removals');
      assert.notEqual(again.id, plan.id);
    });
  }
  await t.test('values past 2^53 are told apart (no JavaScript number in the id)', (t) => {
    const s = store();
    leftovers(s);
    const ids = [];
    for (const ino of [2n ** 60n + 2n, 2n ** 60n + 3n, 0x1001000000000002n, 0x1000000100000002n, 0xf000000000000002n]) {
      const original = fs.lstatSync.bind(fs);
      t.mock.method(fs, 'lstatSync', (file, options) => {
        const stat = original(file, options);
        if (named(file) !== s.descriptor || !options?.bigint) return stat;
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino });
      });
      const plan = studyRecoveryPlan(s.root);
      t.mock.restoreAll();
      assert.equal(plan.ready, true, plan.lines.join('\n'));
      ids.push(plan.id);
    }
    assert.equal(new Set(ids).size, ids.length, 'every inode its own id: the low bits alone, the upper bits alone');
  });
  await t.test('a lock name: the same file under another reclaim name', (t) => {
    const s = store();
    const [first, second] = ['pid.reclaim.4242.0123abcd', 'pid.reclaim.4242.0123abce'];
    leftovers(s, [first]);
    // The second name is not on the disk: no mount id is read for it (Linux reads one from an open descriptor).
    const proof = () => true;
    const plan = studyRecoveryPlan(s.root, { platform: 'darwin', proof });
    const stat = fs.lstatSync(path.join(s.lock, first), { bigint: true });
    const listed = fs.readdirSync.bind(fs);
    const original = fs.lstatSync.bind(fs);
    t.mock.method(fs, 'readdirSync', (file, ...rest) => (named(file) === s.lock ? [second] : listed(file, ...rest)));
    t.mock.method(fs, 'lstatSync', (file, ...rest) => (named(file) === path.join(s.lock, second) ? stat : original(file, ...rest)));
    const again = studyRecoveryPlan(s.root, { platform: 'darwin', proof });
    assert.deepEqual(planned(again), [['delete', s.descriptor], ['delete', path.join(s.lock, second)], ['rmdir', s.lock]]);
    assert.notEqual(again.id, plan.id);
  });
});

test('#402: removal stops at a name that changed since the plan, or that could not be removed', async (t) => {
  await t.test('a name given another file', () => {
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan(s.root);
    fs.renameSync(s.pid, `${s.pid}.old`);
    fs.writeFileSync(s.pid, '1\n2\n');
    fs.unlinkSync(`${s.pid}.old`);
    const removed = removeStudyRecoveryPlan({ ...plan }, plan.id);
    assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`changed ${s.pid}`, 'removal stopped']]);
    assert.ok(!fs.existsSync(s.descriptor), 'the name before it was removed');
    assert.ok(fs.existsSync(s.pid) && fs.existsSync(s.lock), 'nothing after it');
  });
  await t.test('a name gone', () => {
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan(s.root);
    fs.unlinkSync(s.descriptor);
    const removed = remove(plan);
    assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`changed ${s.descriptor}`, 'removal stopped']]);
    assert.ok(fs.existsSync(s.pid));
  });
  await t.test('a name made a link to the planned file', (t) => {
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan(s.root);
    fs.renameSync(s.pid, `${s.pid}.moved`);
    try { fs.symlinkSync(`${s.pid}.moved`, s.pid, 'file'); } catch (error) {
      if (WIN32 && error?.code === 'EPERM') { t.skip('no symbolic link privilege'); return; }
      throw error;
    }
    const removed = remove(plan);
    assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`changed ${s.pid}`, 'removal stopped']]);
    assert.ok(fs.lstatSync(s.pid).isSymbolicLink() && fs.existsSync(`${s.pid}.moved`) && fs.existsSync(s.lock));
  });
  await t.test('the lock directory made a directory link', () => {
    const s = store();
    leftovers(s, []);
    const plan = studyRecoveryPlan(s.root);
    assert.deepEqual(planned(plan).at(-1), ['rmdir', s.lock]);
    const elsewhere = fs.realpathSync(createOwnedTempDir('holdem-recovery-target'));
    fs.renameSync(s.lock, path.join(s.training, 'moved'));
    dirLink(elsewhere, s.lock);
    const removed = remove(plan);
    assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`changed ${s.lock}`, 'removal stopped']]);
    assert.ok(fs.lstatSync(s.lock).isSymbolicLink() && fs.existsSync(elsewhere));
  });
  await t.test('a name whose metadata cannot be read', (t) => {
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan(s.root);
    const original = fs.lstatSync.bind(fs);
    t.mock.method(fs, 'lstatSync', (file, ...rest) => {
      if (named(file) === s.pid) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return original(file, ...rest);
    });
    const removed = remove(plan);
    t.mock.restoreAll();
    assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`failed EIO ${s.pid}`, 'removal stopped']]);
    assert.ok(!fs.existsSync(s.descriptor), 'the name before it was removed');
    assert.ok(fs.existsSync(s.pid) && fs.existsSync(s.lock), 'nothing after it');
  });
  for (const code of ['EBUSY', 'EROFS']) {
    await t.test(`a removal refused (${code})`, (t) => {
      const s = store();
      leftovers(s);
      const plan = studyRecoveryPlan(s.root);
      const original = fs.unlinkSync.bind(fs);
      t.mock.method(fs, 'unlinkSync', (file, ...rest) => {
        if (named(file) === s.pid) throw Object.assign(new Error(code), { code });
        return original(file, ...rest);
      });
      const removed = remove(plan);
      assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`failed ${code} ${s.pid}`, 'removal stopped']]);
      assert.ok(fs.existsSync(s.pid) && fs.existsSync(s.lock));
    });
  }
  await t.test('a directory removal refused', (t) => {
    const s = store();
    leftovers(s, []);
    const plan = studyRecoveryPlan(s.root);
    t.mock.method(fs, 'rmdirSync', () => { throw Object.assign(new Error('ENOTEMPTY'), { code: 'ENOTEMPTY' }); });
    const removed = remove(plan);
    assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`failed ENOTEMPTY ${s.lock}`, 'removal stopped']]);
  });
});

// One field of a bigint metadata read changed, the rest as read.
const withField = (stat, fields) => Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, fields);
const S_IFMT = 0o170000n;
const asKind = (stat, kind) => withField(stat, { mode: (stat.mode & ~S_IFMT) | kind });
// Every call of `fs[method]`, passed through.
const spy = (t, method) => {
  const original = fs[method].bind(fs);
  const calls = [];
  t.mock.method(fs, method, (file, ...rest) => { calls.push(named(file)); return original(file, ...rest); });
  return calls;
};

test('#402: removal compares the device, the inode and the kind of each name, and removes no directory\'s contents', async (t) => {
  // A name whose metadata read at removal answers `change(stat)` (the plan made before).
  const changedAt = (t, target, change) => {
    const original = fs.lstatSync.bind(fs);
    t.mock.method(fs, 'lstatSync', (file, options) => {
      const stat = original(file, options);
      return named(file) === target && options?.bigint ? change(stat) : stat;
    });
  };
  for (const [label, change] of [
    ['the device alone (higher)', (stat) => withField(stat, { dev: stat.dev + 1n })],
    ['the device alone (lower)', (stat) => withField(stat, { dev: stat.dev - 1n })],
    ['the inode alone', (stat) => withField(stat, { ino: stat.ino + 1n })],
    ['the device alone (its top bit)', (stat) => withField(stat, { dev: stat.dev ^ (1n << 63n) })],
    ['the inode alone (its top bit)', (stat) => withField(stat, { ino: stat.ino ^ (1n << 63n) })],
    ['the kind alone (a directory)', (stat) => asKind(stat, 0o040000n)],
    ['the kind alone (a link)', (stat) => asKind(stat, 0o120000n)],
    ['the kind alone (a FIFO)', (stat) => asKind(stat, 0o010000n)],
    ['the kind alone (a socket)', (stat) => asKind(stat, 0o140000n)],
    ['the kind alone (a character device)', (stat) => asKind(stat, 0o020000n)],
    ['the kind alone (a block device)', (stat) => asKind(stat, 0o060000n)],
  ]) {
    await t.test(`a lock name: ${label}`, (t) => {
      const s = store();
      leftovers(s);
      const plan = studyRecoveryPlan(s.root);
      const unlinked = spy(t, 'unlinkSync');
      changedAt(t, s.pid, change);
      const removed = remove(plan);
      assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`changed ${s.pid}`, 'removal stopped']]);
      assert.deepEqual(unlinked, [s.descriptor], 'only the name before it');
      t.mock.restoreAll();
      assert.ok(fs.existsSync(s.pid) && fs.existsSync(s.lock));
    });
  }
  for (const [label, change] of [
    ['the device alone (higher)', (stat) => withField(stat, { dev: stat.dev + 1n })],
    ['the device alone (lower)', (stat) => withField(stat, { dev: stat.dev - 1n })],
    ['the inode alone', (stat) => withField(stat, { ino: stat.ino + 1n })],
    ['the device alone (its top bit)', (stat) => withField(stat, { dev: stat.dev ^ (1n << 63n) })],
    ['the inode alone (its top bit)', (stat) => withField(stat, { ino: stat.ino ^ (1n << 63n) })],
    ['the kind alone (a file)', (stat) => asKind(stat, 0o100000n)],
    ['the kind alone (a link)', (stat) => asKind(stat, 0o120000n)],
    ['the kind alone (a FIFO)', (stat) => asKind(stat, 0o010000n)],
    ['the kind alone (a socket)', (stat) => asKind(stat, 0o140000n)],
    ['the kind alone (a character device)', (stat) => asKind(stat, 0o020000n)],
    ['the kind alone (a block device)', (stat) => asKind(stat, 0o060000n)],
  ]) {
    await t.test(`the lock directory: ${label}`, (t) => {
      const s = store();
      leftovers(s, []);
      const plan = studyRecoveryPlan(s.root);
      const removedDirs = spy(t, 'rmdirSync');
      changedAt(t, s.lock, change);
      const removed = remove(plan);
      assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`changed ${s.lock}`, 'removal stopped']]);
      assert.deepEqual(removedDirs, []);
    });
  }
  // A directory on the way from the store, changed after the plan: every name below it is the planned one's no more,
  // whatever its own identity reads.
  for (const [label, change] of [
    ['the device alone (higher)', (stat) => withField(stat, { dev: stat.dev + 1n })],
    ['the device alone (lower)', (stat) => withField(stat, { dev: stat.dev - 1n })],
    ['the device alone (its top bit)', (stat) => withField(stat, { dev: stat.dev ^ (1n << 63n) })],
    ['the inode alone', (stat) => withField(stat, { ino: stat.ino + 1n })],
    ['the inode alone (its top bit)', (stat) => withField(stat, { ino: stat.ino ^ (1n << 63n) })],
    ['the kind alone (a link)', (stat) => asKind(stat, 0o120000n)],
  ]) {
    for (const [where, at] of [['the store', (s) => s.root], ['`.training`', (s) => s.training], ['the lock directory', (s) => s.lock]]) {
      // What the plan holds: each removal checks its own way down, whatever was removed before it (a removal stopped
      // partway leaves a plan with no descriptor, or with the empty lock alone).
      for (const [holds, make] of [
        ['the descriptor and the lock', (s) => leftovers(s)],
        ['the lock alone', (s) => { fs.mkdirSync(s.lock); fs.writeFileSync(s.pid, '1\n2\n'); }],
        ['the empty lock alone', (s) => fs.mkdirSync(s.lock)],
      ]) {
        await t.test(`${where}, the plan holding ${holds}: ${label}`, (t) => {
          const s = store();
          make(s);
          const plan = studyRecoveryPlan(s.root);
          assert.equal(plan.ready, true, plan.lines.join('\n'));
          const unlinked = spy(t, 'unlinkSync');
          const removedDirs = spy(t, 'rmdirSync');
          changedAt(t, at(s), change);
          const removed = remove(plan);
          assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`changed ${at(s)}`, 'removal stopped']]);
          // Only the descriptor is reached without the lock directory.
          const before = at(s) === s.lock && holds === 'the descriptor and the lock' ? [s.descriptor] : [];
          assert.deepEqual([unlinked, removedDirs], [before, []], 'nothing below it');
        });
      }
    }
  }
  await t.test('each removal reads its way down from the store, then from inside its directory that and the name', (t) => {
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan(s.root);
    const home = process.cwd();
    const calls = [];
    for (const method of ['lstatSync', 'unlinkSync', 'rmdirSync']) {
      const original = fs[method].bind(fs);
      t.mock.method(fs, method, (file, ...rest) => {
        calls.push([method.replace('Sync', ''), String(file), process.cwd()]);
        return original(file, ...rest);
      });
    }
    assert.equal(remove(plan).done, true);
    assert.deepEqual(calls, [
      ['lstat', s.root, home], ['lstat', s.training, home],
      ['lstat', '.', s.training], ['lstat', 'study-service.json', s.training], ['unlink', 'study-service.json', s.training],
      ['lstat', s.root, s.training], ['lstat', s.training, s.training], ['lstat', s.lock, s.training],
      ['lstat', '.', s.lock], ['lstat', 'pid', s.lock], ['unlink', 'pid', s.lock],
      ['lstat', s.root, s.lock], ['lstat', s.training, s.lock],
      ['lstat', '.', s.training], ['lstat', 'study.lock.d', s.training], ['rmdir', 'study.lock.d', s.training],
    ]);
    assert.equal(process.cwd(), home, 'the working directory given back');
  });
  // The same files in another store: a store whose names are hard links to the planned ones (a hard-link backup, say),
  // put at a planned directory's spelling after the plan was made (a mount change would do it too). Each name alone
  // reads as planned; the directory it is reached through does not.
  for (const key of ['root', 'training', 'lock']) {
    await t.test(`another store's ${key} with the same files, put at the planned one's spelling after the plan`, () => {
      const s = nestedStore();
      leftovers(s);
      const plan = studyRecoveryPlan(s.root);
      assert.equal(plan.ready, true, plan.lines.join('\n'));
      const otherRoot = path.join(s.parent, 'other');
      createPrivateDirectory(otherRoot);
      const other = layout(otherRoot);
      fs.mkdirSync(other.lock);
      fs.linkSync(s.descriptor, other.descriptor);
      fs.linkSync(s.pid, other.pid);
      fs.renameSync(s[key], `${s[key]}.planned`);
      fs.renameSync(other[key], s[key]);
      const removed = remove(plan);
      // Only the descriptor is reached without the lock directory: removed where it was planned, in the planned `.training`.
      const first = key === 'lock' ? [`removed ${s.descriptor}`] : [];
      assert.deepEqual([removed.done, removed.lines.slice(-2 - first.length)], [false, [...first, `changed ${s[key]}`, 'removal stopped']]);
      assert.ok(fs.existsSync(s.pid), 'the swapped-in pid stays');
      assert.equal(fs.existsSync(s.descriptor), key !== 'lock', 'the swapped-in descriptor stays');
    });
  }
  // The same swap at the last moment: right after a removal's last read by path (`.training`, from the store down),
  // before it enters the directory, and right after it has entered it and read the name.
  const swapStores = (s) => {
    const otherRoot = path.join(s.parent, 'other');
    createPrivateDirectory(otherRoot);
    const other = layout(otherRoot);
    fs.mkdirSync(other.lock);
    fs.linkSync(s.descriptor, other.descriptor);
    fs.linkSync(s.pid, other.pid);
    return () => {
      fs.renameSync(s.root, `${s.root}.planned`);
      fs.renameSync(otherRoot, s.root);
    };
  };
  await t.test('a store swapped in after the last read by path: the directory entered is not the planned one', (t) => {
    const s = nestedStore();
    leftovers(s);
    const plan = studyRecoveryPlan(s.root);
    const swap = swapStores(s);
    const original = fs.lstatSync.bind(fs);
    let swapped = false;
    t.mock.method(fs, 'lstatSync', (file, ...rest) => {
      const stat = original(file, ...rest);
      if (!swapped && String(file) === s.training) { swapped = true; swap(); }
      return stat;
    });
    const unlinked = spy(t, 'unlinkSync');
    const removed = remove(plan);
    assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`changed ${s.training}`, 'removal stopped']]);
    assert.deepEqual(unlinked, []);
    t.mock.restoreAll();
    assert.ok(fs.existsSync(s.descriptor) && fs.existsSync(s.pid), 'the swapped-in store keeps its names');
    assert.ok(fs.existsSync(path.join(`${s.root}.planned`, '.training', 'study-service.json')), 'and the planned one its');
  });
  await t.test('a store swapped in after the directory was entered: the planned name goes, the other stays', { skip: POSIX_ONLY }, (t) => {
    // On Windows the working directory keeps every directory above it from being renamed (the next case).
    const s = nestedStore();
    leftovers(s);
    const plan = studyRecoveryPlan(s.root);
    const swap = swapStores(s);
    const original = fs.lstatSync.bind(fs);
    let swapped = false;
    t.mock.method(fs, 'lstatSync', (file, ...rest) => {
      const stat = original(file, ...rest);
      if (!swapped && String(file) === 'study-service.json') { swapped = true; swap(); }
      return stat;
    });
    const removed = remove(plan);
    t.mock.restoreAll();
    assert.deepEqual([removed.done, removed.lines.slice(-3)], [false, [`removed ${s.descriptor}`, `changed ${s.root}`, 'removal stopped']]);
    assert.equal(fs.existsSync(path.join(`${s.root}.planned`, '.training', 'study-service.json')), false, 'the planned descriptor went');
    assert.ok(fs.existsSync(s.descriptor) && fs.existsSync(s.pid), 'the swapped-in store keeps its names');
  });
  await t.test('Windows: a directory above the working directory cannot be renamed', { skip: WINDOWS_ONLY }, (t) => {
    // The premise the removal's binding rests on there: relative names resolve against the working directory's path,
    // which no rename can move while the removal works in it.
    const s = nestedStore();
    leftovers(s);
    const home = process.cwd();
    t.after(() => process.chdir(home));
    process.chdir(s.training);
    for (const [from, to] of [[s.training, `${s.training}.x`], [s.root, `${s.root}.x`], [s.parent, `${s.parent}.x`]]) {
      assert.match(String(failureCode(() => fs.renameSync(from, to))), /^(EPERM|EBUSY|EACCES)$/, from);
    }
    process.chdir(home);
    // The control: out of them, the same renames go (and back), so the refusals were the working directory's.
    for (const [from, to] of [[s.training, `${s.training}.x`], [s.root, `${s.root}.x`], [s.parent, `${s.parent}.x`]]) {
      fs.renameSync(from, to);
      fs.renameSync(to, from);
    }
    assert.ok(fs.existsSync(s.descriptor));
  });
  await t.test('the working directory is given back after a stop and after a failure', (t) => {
    const home = process.cwd();
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan(s.root);
    const original = fs.unlinkSync.bind(fs);
    t.mock.method(fs, 'unlinkSync', (file, ...rest) => {
      if (named(file) === s.pid) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      return original(file, ...rest);
    });
    assert.deepEqual(remove(plan).lines.slice(-2), [`failed EBUSY ${s.pid}`, 'removal stopped']);
    assert.equal(process.cwd(), home);
    t.mock.restoreAll();
    // A stop from inside the lock directory: `pid` replaced (made before the old one goes, so a new inode).
    const later = studyRecoveryPlan(s.root);
    fs.writeFileSync(`${s.pid}.new`, '3\n4\n');
    fs.renameSync(`${s.pid}.new`, s.pid);
    assert.deepEqual(remove(later).lines.slice(-2), [`changed ${s.pid}`, 'removal stopped']);
    assert.equal(process.cwd(), home);
  });
  await t.test('the working directory is the same after a refusal before the removal, and after a throw inside it', (t) => {
    const home = process.cwd();
    const here = () => { const stat = fs.statSync('.', { bigint: true }); return [process.cwd(), stat.dev, stat.ino]; };
    const before = here();
    const s = store();
    leftovers(s);
    const { id } = studyRecoveryPlan(s.root);
    // Another id: the new plan's differs (`changed plan`); a foreign name: the new plan is withheld.
    const other = id === '0123456789abcdef' ? 'fedcba9876543210' : '0123456789abcdef';
    assert.deepEqual(studyRecoveryCommand(['--remove', other, s.root]).lines.slice(-2), ['changed plan', 'removal stopped']);
    assert.deepEqual(here(), before);
    fs.writeFileSync(path.join(s.lock, 'z.keep'), 'x');
    assert.equal(studyRecoveryCommand(['--remove', id, s.root]).lines.at(-1), 'plan withheld');
    assert.deepEqual(here(), before);
    fs.unlinkSync(path.join(s.lock, 'z.keep'));
    // A throw no check expects, from inside `.training` (after the descriptor is removed): it leaves the removal, and the
    // working directory is given back on its way out.
    const plan = studyRecoveryPlan(s.root);
    const original = path.basename;
    t.mock.method(path, 'basename', (name, ...rest) => {
      if (name === s.pid) throw new TypeError('unexpected');
      return original(name, ...rest);
    });
    const entered = [];
    const chdir = process.chdir.bind(process);
    t.mock.method(process, 'chdir', (dir) => { entered.push(String(dir)); return chdir(dir); });
    assert.throws(() => remove(plan), /unexpected/);
    t.mock.restoreAll();
    assert.deepEqual(entered, [s.training, home], 'entered `.training`, then given back');
    assert.deepEqual(here(), before);
    assert.ok(!fs.existsSync(s.descriptor) && fs.existsSync(s.pid));
  });
  await t.test('a directory that cannot be entered stops the removal there, with nothing removed', (t) => {
    // The store renamed away after the removal's last read by path, its spelling left empty.
    const home = process.cwd();
    const s = nestedStore();
    leftovers(s);
    const plan = studyRecoveryPlan(s.root);
    const original = fs.lstatSync.bind(fs);
    let moved = false;
    t.mock.method(fs, 'lstatSync', (file, ...rest) => {
      const stat = original(file, ...rest);
      if (!moved && String(file) === s.training) { moved = true; fs.renameSync(s.root, `${s.root}.planned`); }
      return stat;
    });
    const unlinked = spy(t, 'unlinkSync');
    const removed = remove(plan);
    t.mock.restoreAll();
    assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`failed ENOENT ${s.training}`, 'removal stopped']]);
    assert.deepEqual(unlinked, []);
    assert.equal(process.cwd(), home);
    assert.ok(fs.existsSync(path.join(`${s.root}.planned`, '.training', 'study-service.json')));
  });
  await t.test('a working directory that cannot be given back is said after what was removed', (t) => {
    // The directory the removal was started from, renamed away while it works elsewhere.
    const home = process.cwd();
    t.after(() => process.chdir(home));
    const from = path.join(fs.realpathSync(createOwnedTempDir('holdem-recovery-home')), 'cwd');
    fs.mkdirSync(from);
    process.chdir(from);
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan(s.root);
    const original = fs.unlinkSync.bind(fs);
    t.mock.method(fs, 'unlinkSync', (file, ...rest) => {
      const result = original(file, ...rest);
      if (named(file) === s.pid) fs.renameSync(from, `${from}.moved`);
      return result;
    });
    const removed = remove(plan);
    t.mock.restoreAll();
    assert.deepEqual([removed.done, removed.lines.slice(-5)], [false, [
      `removed ${s.descriptor}`, `removed ${s.pid}`, `removed ${s.lock}`, `failed ENOENT ${from}`, 'removal stopped',
    ]]);
    assert.deepEqual(fs.readdirSync(s.training), []);
  });
  await t.test('another directory put at the working directory\'s path is said changed', (t) => {
    const home = process.cwd();
    t.after(() => process.chdir(home));
    const from = path.join(fs.realpathSync(createOwnedTempDir('holdem-recovery-home')), 'cwd');
    fs.mkdirSync(from);
    process.chdir(from);
    const s = store();
    leftovers(s, []);
    const plan = studyRecoveryPlan(s.root);
    t.mock.method(fs, 'rmdirSync', ((original) => (file, ...rest) => {
      const result = original(file, ...rest);
      fs.renameSync(from, `${from}.moved`);
      fs.mkdirSync(from);
      return result;
    })(fs.rmdirSync.bind(fs)));
    const removed = remove(plan);
    t.mock.restoreAll();
    assert.deepEqual([removed.done, removed.lines.slice(-3)], [false, [`removed ${s.lock}`, `changed ${from}`, 'removal stopped']]);
  });
  await t.test('another directory with a line break in its name, at the working directory\'s path, is said escaped', { skip: POSIX_ONLY }, (t) => {
    const home = process.cwd();
    t.after(() => process.chdir(home));
    const from = path.join(fs.realpathSync(createOwnedTempDir('holdem-recovery-home')), 'cwd\nremoved phantom');
    fs.mkdirSync(from);
    process.chdir(from);
    const s = store();
    leftovers(s, []);
    const plan = studyRecoveryPlan(s.root);
    t.mock.method(fs, 'rmdirSync', ((original) => (file, ...rest) => {
      const result = original(file, ...rest);
      fs.renameSync(from, `${path.dirname(from)}${path.sep}moved`);
      fs.mkdirSync(from);
      return result;
    })(fs.rmdirSync.bind(fs)));
    const removed = remove(plan);
    t.mock.restoreAll();
    assert.deepEqual(removed.lines.slice(-3), [`removed ${s.lock}`, `changed "${from.replace('\n', '\\u000a')}"`, 'removal stopped']);
    assert.ok(!removed.lines.includes('removed phantom'));
  });
  await t.test('the working directory given back on another device alone is said changed', (t) => {
    const home = process.cwd();
    const s = store();
    leftovers(s, []);
    const plan = studyRecoveryPlan(s.root);
    // The second read of the working directory (once given back): its inode as before, its device not.
    let reads = 0;
    const original = fs.statSync.bind(fs);
    t.mock.method(fs, 'statSync', (file, options) => {
      const stat = original(file, options);
      if (file !== '.' || !options?.bigint) return stat;
      reads += 1;
      return reads === 2 ? withField(stat, { dev: stat.dev ^ (1n << 63n) }) : stat;
    });
    const removed = remove(plan);
    t.mock.restoreAll();
    assert.deepEqual([reads, removed.lines.slice(-3)], [2, [`removed ${s.lock}`, `changed ${home}`, 'removal stopped']]);
  });
  for (const code of ['EACCES', 'EIO']) {
    await t.test(`a working directory that cannot be read stops the removal before it starts (${code})`, (t) => {
      const s = store();
      leftovers(s);
      const plan = studyRecoveryPlan(s.root);
      const original = fs.statSync.bind(fs);
      t.mock.method(fs, 'statSync', (file, ...rest) => {
        if (file === '.') throw Object.assign(new Error(code), { code });
        return original(file, ...rest);
      });
      const unlinked = spy(t, 'unlinkSync');
      const removed = remove(plan);
      t.mock.restoreAll();
      assert.deepEqual([removed.done, removed.lines.slice(-2), unlinked], [false, [`failed ${code} .`, 'removal stopped'], []]);
      assert.ok(nothingRemoved(s));
    });
  }
  await t.test('a working directory whose path cannot be read stops the removal before it starts', (t) => {
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan(s.root);
    const unlinked = spy(t, 'unlinkSync');
    const removedDirs = spy(t, 'rmdirSync');
    t.mock.method(process, 'cwd', () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
    let removed;
    try { removed = remove(plan); } finally { t.mock.restoreAll(); }
    assert.deepEqual([removed.done, removed.lines.slice(-2), unlinked, removedDirs], [false, ['failed ENOENT .', 'removal stopped'], [], []]);
    assert.ok(nothingRemoved(s));
  });
  await t.test('a working directory whose path names a directory on another device alone stops the removal before it starts', (t) => {
    const home = process.cwd();
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan(s.root);
    // The read of the start path (not `.`): its inode as `.`'s, its device not.
    const original = fs.statSync.bind(fs);
    let reads = 0;
    t.mock.method(fs, 'statSync', (file, options) => {
      const stat = original(file, options);
      if (file !== home || !options?.bigint) return stat;
      reads += 1;
      return withField(stat, { dev: stat.dev ^ (1n << 63n) });
    });
    const unlinked = spy(t, 'unlinkSync');
    const removed = remove(plan);
    t.mock.restoreAll();
    assert.deepEqual([reads, removed.done, removed.lines.slice(-2), unlinked], [1, false, [`changed ${home}`, 'removal stopped'], []]);
    assert.ok(nothingRemoved(s));
  });
  // Node keeps the working directory's path from its last read: the directory renamed away (or another put at its
  // path) before the removal starts stops it, with nothing removed.
  // A name with a line break is said escaped, as a name read from the disk.
  for (const [label, after, expected, leaf] of [
    ['renamed away', (from) => fs.renameSync(from, `${from}.moved`), (from) => `failed ENOENT ${from}`, 'cwd'],
    ['replaced by another directory', (from) => { fs.renameSync(from, `${from}.moved`); fs.mkdirSync(from); }, (from) => `changed ${from}`, 'cwd'],
    ['renamed away, with a line break in its name', (from) => fs.renameSync(from, `${path.dirname(from)}${path.sep}moved`), (from) => `failed ENOENT "${from.replace('\n', '\\u000a')}"`, 'cwd\nremoved phantom'],
    ['replaced, with a line break in its name', (from) => { fs.renameSync(from, `${path.dirname(from)}${path.sep}moved`); fs.mkdirSync(from); }, (from) => `changed "${from.replace('\n', '\\u000a')}"`, 'cwd\nremoved phantom'],
  ]) {
    await t.test(`a working directory ${label} before the removal starts stops it`, { skip: POSIX_ONLY }, (t) => {
      const home = process.cwd();
      t.after(() => process.chdir(home));
      const from = path.join(fs.realpathSync(createOwnedTempDir('holdem-recovery-home')), leaf);
      fs.mkdirSync(from);
      process.chdir(from);
      assert.equal(process.cwd(), from, 'node keeps this path');
      const s = store();
      leftovers(s);
      const plan = studyRecoveryPlan(s.root);
      after(from);
      const unlinked = spy(t, 'unlinkSync');
      const removed = remove(plan);
      t.mock.restoreAll();
      assert.deepEqual([removed.done, removed.lines.slice(-2), unlinked], [false, [expected(from), 'removal stopped'], []]);
      assert.ok(nothingRemoved(s));
    });
  }
  await t.test('a stop and a working directory that cannot be given back are both said', (t) => {
    const home = process.cwd();
    t.after(() => process.chdir(home));
    const from = path.join(fs.realpathSync(createOwnedTempDir('holdem-recovery-home')), 'cwd');
    fs.mkdirSync(from);
    process.chdir(from);
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan(s.root);
    t.mock.method(fs, 'unlinkSync', ((original) => (file, ...rest) => {
      if (named(file) !== s.pid) return original(file, ...rest);
      fs.renameSync(from, `${from}.moved`);
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    })(fs.unlinkSync.bind(fs)));
    const removed = remove(plan);
    t.mock.restoreAll();
    assert.deepEqual([removed.done, removed.lines.slice(-4)], [false, [
      `removed ${s.descriptor}`, `failed EBUSY ${s.pid}`, `failed ENOENT ${from}`, 'removal stopped',
    ]]);
  });
  await t.test('a working directory with a line break in its name is said quoted and escaped', { skip: POSIX_ONLY }, (t) => {
    const home = process.cwd();
    t.after(() => process.chdir(home));
    const from = path.join(fs.realpathSync(createOwnedTempDir('holdem-recovery-home')), 'cwd\nremoved phantom');
    fs.mkdirSync(from);
    process.chdir(from);
    const s = store();
    leftovers(s, []);
    const plan = studyRecoveryPlan(s.root);
    t.mock.method(fs, 'rmdirSync', ((original) => (file, ...rest) => {
      const result = original(file, ...rest);
      fs.renameSync(from, `${path.dirname(from)}${path.sep}moved`);
      return result;
    })(fs.rmdirSync.bind(fs)));
    const removed = remove(plan);
    t.mock.restoreAll();
    assert.deepEqual(removed.lines.slice(-3), [`removed ${s.lock}`, `failed ENOENT "${from.replace('\n', '\\u000a')}"`, 'removal stopped']);
    assert.ok(!removed.lines.includes('removed phantom'));
  });
  await t.test('the lock directory replaced by another empty directory', (t) => {
    const s = store();
    leftovers(s, []);
    const plan = studyRecoveryPlan(s.root);
    // Made before the planned one goes, so it cannot reuse its inode.
    fs.mkdirSync(`${s.lock}.new`);
    fs.rmdirSync(s.lock);
    fs.renameSync(`${s.lock}.new`, s.lock);
    const removedDirs = spy(t, 'rmdirSync');
    const removed = remove(plan);
    assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`changed ${s.lock}`, 'removal stopped']]);
    assert.deepEqual(removedDirs, []);
    assert.ok(fs.lstatSync(s.lock).isDirectory());
  });
  await t.test('a name added to the lock directory after the plan stays, and so does the directory', () => {
    // The plan made before the name came: removal reaches the directory, which is no longer empty.
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan(s.root);
    fs.writeFileSync(path.join(s.lock, '.DS_Store'), 'kept');
    const removed = remove(plan);
    assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`failed ENOTEMPTY ${s.lock}`, 'removal stopped']]);
    assert.deepEqual(fs.readdirSync(s.lock), ['.DS_Store']);
  });
  await t.test('a removal stopped partway is finished by a new plan', (t) => {
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan(s.root);
    const original = fs.unlinkSync.bind(fs);
    t.mock.method(fs, 'unlinkSync', (file, ...rest) => {
      if (named(file) === s.pid) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      return original(file, ...rest);
    });
    assert.equal(remove(plan).done, false);
    t.mock.restoreAll();
    const later = studyRecoveryPlan(s.root);
    assert.deepEqual(planned(later), [['delete', s.pid], ['rmdir', s.lock]]);
    assert.equal(remove(later).done, true);
    assert.deepEqual(fs.readdirSync(s.training), []);
  });
});

test('#402: a name whose metadata cannot be read while planning withholds the plan', async (t) => {
  // EACCES as a lock directory without search permission gives it: listed, but not read.
  for (const [label, at] of [['the descriptor', (s) => s.descriptor], ['the lock directory', (s) => s.lock], ['a lock name', (s) => s.pid]]) {
    for (const code of ['EIO', 'EACCES']) {
      await t.test(`${label} (${code})`, (t) => {
        const s = store();
        leftovers(s);
        const original = fs.lstatSync.bind(fs);
        t.mock.method(fs, 'lstatSync', (file, ...rest) => {
          if (named(file) === at(s)) throw Object.assign(new Error(code), { code });
          return original(file, ...rest);
        });
        const plan = studyRecoveryPlan(s.root, { proof: () => true });
        assert.deepEqual([plan.ready, plan.removals, lineFor(plan, at(s))], [false, [], `refused stat:${code} ${at(s)}`]);
        assert.ok(!plan.lines.some((line) => /^(delete|rmdir) /.test(line)), 'no removal line');
      });
    }
  }
});

test('#402: a name gone while its proof ran is refused absent, not absent', async (t) => {
  for (const [label, at, gone] of [
    ['a lock name', (s) => s.pid, (s) => fs.unlinkSync(s.pid)],
    ['`.training`', (s) => s.training, (s) => fs.renameSync(s.training, `${s.training}.gone`)],
  ]) {
    await t.test(label, () => {
      const s = store();
      leftovers(s);
      const proof = (file, { onUnproven }) => {
        if (file !== at(s)) return true;
        gone(s);
        onUnproven('powershell:status=1');
        return false;
      };
      const plan = studyRecoveryPlan(s.root, { platform: 'darwin', proof });
      assert.deepEqual([plan.ready, plan.removals, plan.lines.slice(-2)], [false, [], [`refused absent ${at(s)} powershell:status=1`, 'plan withheld']]);
    });
  }
});

test('#402: each path is proved with the mode the study service proves it with', () => {
  const s = store();
  const aside = path.join(s.lock, 'pid.reclaim.4242.0123abcd');
  leftovers(s, ['pid', path.basename(aside)]);
  const parent = path.join(s.root, 'loop.lock.d');
  fs.mkdirSync(parent);
  fs.writeFileSync(path.join(parent, 'pid'), '1\n2\n');
  const seen = [];
  const plan = studyRecoveryPlan(s.root, { platform: 'win32', proof: (file, { privateMode }) => { seen.push([file, privateMode]); return true; } });
  assert.equal(plan.ready, true, plan.lines.join('\n'));
  assert.deepEqual(seen, [
    [s.root, false], [s.training, true], [s.descriptor, true], [s.lock, false], [s.pid, false], [aside, false],
    [parent, false], [path.join(parent, 'pid'), false],
  ]);
  // The parent lock is proved, never planned: the removal leaves both its names.
  assert.deepEqual(planned(plan), [['delete', s.descriptor], ['delete', s.pid], ['delete', aside], ['rmdir', s.lock]]);
  assert.equal(remove(plan).done, true);
  assert.deepEqual([fs.existsSync(parent), fs.existsSync(path.join(parent, 'pid'))], [true, true]);
});

test('#402: a name to remove that its proof refuses withholds the plan', async (t) => {
  for (const [label, at] of [
    ['the descriptor', (s) => s.descriptor],
    ['the lock record', (s) => s.pid],
    ['a reclaim name', (s) => path.join(s.lock, 'pid.reclaim.4242.0123abcd')],
  ]) {
    await t.test(label, () => {
      const s = store();
      leftovers(s, ['pid', 'pid.reclaim.4242.0123abcd']);
      const plan = studyRecoveryPlan(s.root, {
        proof: (file, { onUnproven }) => (file === at(s) ? (onUnproven(`acl:${file} {}`), false) : true),
      });
      assert.deepEqual([plan.ready, plan.removals, lineFor(plan, at(s))], [false, [], `refused ${at(s)} acl:${at(s)} {}`]);
    });
  }
  await t.test('a proof refused while the name became pending (Windows)', (t) => {
    const s = store();
    leftovers(s);
    const original = fs.lstatSync.bind(fs);
    const plan = studyRecoveryPlan(s.root, {
      platform: 'win32',
      proof: (file, { onUnproven }) => {
        if (file !== s.pid) return true;
        t.mock.method(fs, 'lstatSync', (name, ...rest) => {
          if (String(name) === s.pid) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
          return original(name, ...rest);
        });
        onUnproven(`acl:${file} {}`);
        return false;
      },
    });
    assert.deepEqual([plan.ready, lineFor(plan, s.pid)?.split(' ')[0]], [false, 'pending']);
  });
});

test('#402: POSIX modes and owners the study service refuses on the names to remove withhold the plan', { skip: POSIX_ONLY }, async (t) => {
  await t.test('a descriptor readable by others', () => {
    const s = store();
    leftovers(s);
    fs.chmodSync(s.descriptor, 0o644);
    const plan = studyRecoveryPlan(s.root);
    assert.deepEqual([plan.ready, lineFor(plan, s.descriptor)], [false, `refused ${s.descriptor} mode:${s.descriptor} 644`]);
  });
  await t.test('a lock record writable by others', () => {
    const s = store();
    leftovers(s);
    fs.chmodSync(s.pid, 0o666);
    const plan = studyRecoveryPlan(s.root);
    assert.deepEqual([plan.ready, lineFor(plan, s.pid)], [false, `refused ${s.pid} mode:${s.pid} 666`]);
  });
  await t.test('a lock record readable by others is one the service opens', () => {
    const s = store();
    leftovers(s);
    fs.chmodSync(s.pid, 0o644);
    assert.equal(studyRecoveryPlan(s.root).ready, true);
  });
  await t.test('`.training` of another owner', (t) => {
    const s = store();
    leftovers(s);
    const original = fs.lstatSync.bind(fs);
    t.mock.method(fs, 'lstatSync', (file, options) => {
      const stat = original(file, options);
      if (named(file) !== s.training || options?.bigint) return stat;
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: stat.uid + 1 });
    });
    const plan = studyRecoveryPlan(s.root);
    assert.deepEqual([plan.ready, lineFor(plan, s.training)?.split(' ')[0]], [false, 'refused']);
  });
});

test('#402: nothing below the store may be a mount', async (t) => {
  // A name on another device than the store (a mount, or a Windows volume mount point libuv reads through), lower or
  // higher: the device is compared for equality.
  for (const [label, at, names] of [
    ['`.training`', (s) => s.training, ['pid']],
    ['the descriptor', (s) => s.descriptor, ['pid']],
    ['the lock directory', (s) => s.lock, ['pid']],
    ['a lock name', (s) => s.pid, ['pid']],
  ]) {
    for (const [how, by] of [['higher', 1n], ['lower', -1n], ['its top bit alone', 1n << 63n]]) {
      await t.test(`${label} on another device (${how})`, (t) => {
        const s = store();
        leftovers(s, names);
        const original = fs.lstatSync.bind(fs);
        t.mock.method(fs, 'lstatSync', (file, options) => {
          const stat = original(file, options);
          return named(file) === at(s) && options?.bigint ? withField(stat, { dev: stat.dev + by }) : stat;
        });
        const plan = studyRecoveryPlan(s.root, { proof: () => true });
        assert.deepEqual([plan.ready, plan.removals, lineFor(plan, at(s))], [false, [], `refused mount ${at(s)}`]);
      });
    }
  }
  // Linux: a bind mount keeps the device, so each name's mount id is compared with the store's — whatever the names
  // are spelled (a case-insensitive directory finds one mount under two spellings).
  const linuxPlan = (s, mountId) => studyRecoveryPlan(s.root, { platform: 'linux', proof: () => true, mountId });
  await t.test('a name on another mount by its mount id (Linux)', () => {
    const s = store();
    leftovers(s);
    // Mount ids are compared for equality, as text: lower and higher, of another length, one the other's prefix or suffix.
    for (const [mine, other] of [['40', '41'], ['41', '40'], ['99', '100'], ['100', '99'], ['40', '401'], ['401', '40'], ['40', '140'], ['140', '40']]) {
      for (const at of [s.training, s.descriptor, s.lock, s.pid]) {
        const read = [];
        const plan = linuxPlan(s, (file) => { read.push(String(file)); return named(file) === at ? other : mine; });
        assert.deepEqual([plan.ready, plan.removals, plan.lines.slice(-2)], [false, [], [`refused mount ${at}`, 'plan withheld']], `${at} ${other}`);
        assert.equal(read[0], s.root, 'the store is read first');
      }
    }
    assert.ok(nothingRemoved(s));
  });
  await t.test('the plan reads mount ids with the kernel\'s reader by default (Linux)', (t) => {
    // Each name opened gets a descriptor of its own, whose fdinfo gives the mount id `idOf` gives that name.
    const kernel = (idOf) => {
      t.mock.restoreAll();
      const opened = new Map();
      const originalRead = fs.readFileSync.bind(fs);
      const originalClose = fs.closeSync.bind(fs);
      t.mock.method(fs, 'openSync', (file) => { const fd = 9000 + opened.size; opened.set(fd, String(file)); return fd; });
      t.mock.method(fs, 'readFileSync', (file, ...rest) => {
        const fd = Number(/^\/proc\/self\/fdinfo\/(\d+)$/.exec(String(file))?.[1]);
        return opened.has(fd) ? `pos:\t0\nmnt_id:\t${idOf(opened.get(fd))}\n` : originalRead(file, ...rest);
      });
      t.mock.method(fs, 'closeSync', (fd) => (opened.has(fd) ? undefined : originalClose(fd)));
    };
    const s = store();
    leftovers(s);
    for (const at of [s.training, s.descriptor, s.lock, s.pid]) {
      kernel((file) => (file === at ? '41' : '40'));
      const plan = studyRecoveryPlan(s.root, { platform: 'linux', proof: () => true });
      assert.deepEqual([plan.ready, plan.lines.slice(-2)], [false, [`refused mount ${at}`, 'plan withheld']], at);
    }
    kernel(() => '40');
    assert.equal(studyRecoveryPlan(s.root, { platform: 'linux', proof: () => true }).ready, true, 'one mount: ready');
    t.mock.restoreAll();
    assert.ok(nothingRemoved(s));
  });
  await t.test('every name the removal goes through is read, the store first (Linux)', () => {
    const s = store();
    const aside = path.join(s.lock, 'pid.reclaim.4242.0123abcd');
    leftovers(s, ['pid', path.basename(aside)]);
    const read = [];
    const plan = linuxPlan(s, (file, stat) => { read.push([String(file), stat.isDirectory()]); return '40'; });
    assert.equal(plan.ready, true, plan.lines.join('\n'));
    assert.deepEqual(read, [[s.root, true], [s.training, true], [s.descriptor, false], [s.lock, true], [s.pid, false], [aside, false]]);
  });
  await t.test('a mount id that cannot be read withholds the plan (Linux)', () => {
    const s = store();
    leftovers(s);
    for (const at of [s.root, s.training, s.pid]) {
      const plan = linuxPlan(s, (file) => {
        if (named(file) === at) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return '40';
      });
      assert.deepEqual([plan.ready, plan.lines.slice(-2)], [false, [`refused mount:EACCES ${at}`, 'plan withheld']], at);
    }
  });
  await t.test('off Linux no mount id is read', () => {
    const s = store();
    leftovers(s);
    for (const platform of ['darwin', 'win32']) {
      const plan = studyRecoveryPlan(s.root, { platform, proof: () => true, mountId: () => { throw new Error('read'); } });
      assert.equal(plan.ready, true, plan.lines.join('\n'));
    }
  });
  await t.test('the mount id is the kernel\'s for an open descriptor of the name, read without following it', (t) => {
    const calls = [];
    // One mock of each method, its answer changed between the cases (see UNMOCKED).
    let fdinfo = () => 'pos:\t0\nflags:\t0100000\nmnt_id:\t31\nino:\t12\n';
    t.mock.method(fs, 'openSync', (file, flags) => { calls.push(['open', String(file), flags]); return 977; });
    t.mock.method(fs, 'readFileSync', (file, encoding) => {
      calls.push(['read', String(file), encoding]);
      return fdinfo();
    });
    t.mock.method(fs, 'closeSync', (fd) => { calls.push(['close', fd]); });
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY } = fs.constants;
    assert.equal(linuxMountId('/s/.training', { isDirectory: () => true }), '31');
    assert.equal(linuxMountId('/s/.training/study.lock.d/pid', { isDirectory: () => false }), '31');
    assert.deepEqual(calls, [
      ['open', '/s/.training', O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_DIRECTORY], ['read', '/proc/self/fdinfo/977', 'utf8'], ['close', 977],
      ['open', '/s/.training/study.lock.d/pid', O_RDONLY | O_NOFOLLOW | O_NONBLOCK], ['read', '/proc/self/fdinfo/977', 'utf8'], ['close', 977],
    ]);
    // The id is the whole `mnt_id:` line's: not a field that ends in it, nor one with more after the number.
    fdinfo = () => 'pos:\t0\nfanotify mnt_id:99 mflags:0\nmnt_id:\t31\n';
    assert.equal(linuxMountId('/s', { isDirectory: () => true }), '31', 'the mount id line, not a field ending in it');
    fdinfo = () => 'pos:\t0\nmnt_id:\t31 7\n';
    assert.equal(failureCode(() => linuxMountId('/s', { isDirectory: () => true })), 'unknown', 'more after the number, no id');
    fdinfo = () => 'pos:\t0\nmnt_id_x:\t31\n';
    const before = calls.length;
    assert.equal(failureCode(() => linuxMountId('/s', { isDirectory: () => true })), 'unknown', 'no mount id line, no id');
    fdinfo = () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };
    assert.equal(failureCode(() => linuxMountId('/s', { isDirectory: () => true })), 'EACCES', 'an unreadable fdinfo');
    assert.deepEqual(calls.slice(before).map(([what]) => what), ['open', 'read', 'close', 'open', 'read', 'close'], 'closed after a failed read too');
  });
  await t.test('the store and the names below it share its mount; procfs does not (Linux, real)', { skip: process.platform !== 'linux' && 'Linux mount ids' }, () => {
    const s = store();
    leftovers(s);
    const ids = [s.root, s.training, s.descriptor, s.lock, s.pid].map((file) => linuxMountId(file, fs.lstatSync(file)));
    assert.equal(new Set(ids).size, 1, ids.join(' '));
    assert.match(ids[0], /^\d+$/);
    assert.notEqual(linuxMountId('/proc', fs.lstatSync('/proc')), ids[0]);
    assert.equal(studyRecoveryPlan(s.root).ready, true);
  });
});

test('#402: a lock name with a character that ends or rewrites a line is printed quoted and escaped', async (t) => {
  for (const [name, printed] of [
    ['x\u0085plan ready\u0085', '"x\\u0085plan ready\\u0085"'],
    ['x\u007f', '"x\\u007f"'],
    ['x\u009b2J', '"x\\u009b2J"'],
    ['x\u2028plan ready', '"x\\u2028plan ready"'],
    ['x\u2029', '"x\\u2029"'],
    ['q"\\\n', '"q\\"\\\\\\u000a"'],
  ]) {
    await t.test(JSON.stringify(name), (t) => {
      const s = store();
      leftovers(s, []);
      const listed = fs.readdirSync.bind(fs);
      t.mock.method(fs, 'readdirSync', (file, ...rest) => (named(file) === s.lock ? [name] : listed(file, ...rest)));
      const plan = studyRecoveryPlan(s.root);
      assert.deepEqual([plan.ready, plan.lines.slice(-2)], [false, [`refused name ${s.lock}${path.sep}${printed}`, 'plan withheld']]);
      assert.ok(plan.lines.every((line) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(line)), 'no such character in any line');
    });
  }
  await t.test('a name with a quote alone is printed as it is', (t) => {
    const s = store();
    leftovers(s, []);
    const listed = fs.readdirSync.bind(fs);
    t.mock.method(fs, 'readdirSync', (file, ...rest) => (named(file) === s.lock ? ['a"b'] : listed(file, ...rest)));
    assert.equal(studyRecoveryPlan(s.root).lines.at(-2), `refused name ${path.join(s.lock, 'a"b')}`);
  });
});

test('#402: an id given with another store removes nothing in either', { skip: COMMAND_RUNS }, () => {
  const [a, b] = [store(), store()];
  leftovers(a);
  leftovers(b);
  const first = run([a.root]);
  const id = /^plan ([0-9a-f]{16})$/m.exec(first.stdout)?.[1];
  assert.ok(id, first.stdout);
  const wrong = run(['--remove', id, b.root]);
  assert.deepEqual([wrong.status, wrong.stdout.trim().split('\n').slice(-2)], [1, ['changed plan', 'removal stopped']]);
  assert.ok(!wrong.stdout.includes(id), 'the id is not printed back');
  assert.ok(nothingRemoved(a) && nothingRemoved(b));
  const right = run(['--remove', id, a.root]);
  assert.equal(right.status, 0, right.stdout);
  assert.deepEqual(fs.readdirSync(a.training), []);
  assert.ok(nothingRemoved(b));
});

test('#402: two stores whose paths differ only by a trailing space are two stores', { skip: POSIX_ONLY || COMMAND_RUNS }, () => {
  // The store argument is taken as it is (resolved, not trimmed): a shell that drops or adds a space names another
  // store, and the id of one does not remove the other's names.
  const parent = fs.realpathSync(createOwnedTempDir('holdem-recovery-space'));
  const [a, b] = ['league', 'league '].map((name) => {
    createPrivateDirectory(path.join(parent, name));
    const s = layout(path.join(parent, name));
    leftovers(s);
    return s;
  });
  const [planA, planB] = [studyRecoveryPlan(a.root), studyRecoveryPlan(b.root)];
  assert.deepEqual([planA.ready, planB.ready], [true, true]);
  assert.ok(planA.lines.includes(`store ${a.root}`) && planB.lines.includes(`store ${b.root}`));
  assert.notEqual(planA.id, planB.id);
  for (const [id, other] of [[planA.id, b], [planB.id, a]]) {
    const wrong = studyRecoveryCommand(['--remove', id, other.root]);
    assert.deepEqual([wrong.code, wrong.lines.slice(-2)], [1, ['changed plan', 'removal stopped']]);
  }
  assert.ok(nothingRemoved(a) && nothingRemoved(b));
  // The command line takes each argument as node hands it over.
  for (const [s, plan] of [[b, planB], [a, planA]]) {
    const planned = run([s.root]);
    assert.deepEqual(planned.stdout.trim().split('\n'), plan.lines, JSON.stringify(s.root));
  }
  const removal = run(['--remove', planB.id, b.root]);
  assert.equal(removal.stdout.trim().split('\n').at(-1), 'removal done', removal.stdout);
  assert.deepEqual(fs.readdirSync(b.training), []);
  assert.ok(nothingRemoved(a), 'the other store keeps its names');
});

test('#402: the command plans by default and removes only with --remove and the plan\'s id', { skip: COMMAND_RUNS }, () => {
  const s = store();
  leftovers(s);
  const plan = run([s.root]);
  assert.equal(plan.status, 0, plan.stderr);
  const lines = plan.stdout.trim().split('\n');
  assert.equal(lines.at(-1), 'plan ready');
  const id = /^plan ([0-9a-f]{16})$/.exec(lines.at(-2))?.[1];
  assert.ok(id, lines.join('\n'));
  assert.ok(nothingRemoved(s), 'the plan removed nothing');
  for (const args of [
    ['--remove', s.root], ['--remove', id], ['--remove', id, s.root, s.root], [s.root, '--remove', id],
    ['--remove', id, s.root, ''], ['', '--remove', id, s.root], [' --remove', id, s.root], ['--remove ', id, s.root],
  ]) {
    const refused = run(args);
    assert.deepEqual([refused.status, refused.stdout.trim().split('\n')], [1, ['refused argument', 'plan withheld']], args.join(' '));
    assert.ok(nothingRemoved(s), `${args.join(' ')}: nothing removed`);
  }
  const removal = run(['--remove', id, s.root]);
  assert.equal(removal.status, 0, removal.stderr);
  assert.equal(removal.stdout.trim().split('\n').at(-1), 'removal done');
  assert.deepEqual(fs.readdirSync(s.training), []);
});

test('#402: the plan writes no platform diagnostics', (t) => {
  // The Windows proof appends a row per PowerShell child to the file this variable names; the plan turns it off. The
  // plan runs with the Windows proof on every platform: off Windows the PowerShell child cannot start (the plan is
  // then withheld), but its row is still appended.
  const s = store();
  leftovers(s);
  const diagnostics = fs.realpathSync(createOwnedTempDir('holdem-recovery-diagnostics'));
  const saved = process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS;
  process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS = diagnostics;
  // No append anywhere: not to the directory named, nor to one a variable set to another value would name.
  const appended = spy(t, 'appendFileSync');
  try {
    const plan = studyRecoveryPlan(s.root, { platform: 'win32' });
    if (WIN32) assert.equal(plan.ready, true, plan.lines.join('\n'));
    assert.equal(process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS, diagnostics, 'restored');
    // The command's plan, and its removal's plan.
    const planned = studyRecoveryCommand([s.root], { platform: 'win32' });
    studyRecoveryCommand(['--remove', plan.id ?? '0123456789abcdef', s.root], { platform: 'win32' });
    if (WIN32) assert.equal(planned.code, 0, planned.lines.join('\n'));
    assert.equal(process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS, diagnostics, 'restored');
  } finally {
    if (saved === undefined) delete process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS; else process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS = saved;
  }
  assert.deepEqual(appended, []);
  assert.deepEqual(fs.readdirSync(diagnostics), []);
});

test('#402: both commands prove the store again: a store the service would refuse now is not removed under its old id', { skip: POSIX_ONLY || COMMAND_RUNS }, () => {
  const s = store();
  leftovers(s);
  const { id } = studyRecoveryPlan(s.root);
  // Writable by its group after the plan: nothing the id binds changed, but the service would refuse the store.
  fs.chmodSync(s.root, 0o770);
  const planned = studyRecoveryCommand([s.root]);
  assert.deepEqual([planned.code, planned.lines.at(-1)], [1, 'plan withheld']);
  const removed = studyRecoveryCommand(['--remove', id, s.root]);
  assert.deepEqual([removed.code, removed.lines.at(-1)], [1, 'plan withheld']);
  // The same from the command line.
  for (const args of [[s.root], ['--remove', id, s.root]]) {
    const result = run(args);
    assert.deepEqual([result.status, result.stdout.trim().split('\n').at(-1)], [1, 'plan withheld'], args.join(' '));
  }
  assert.ok(nothingRemoved(s));
});

test('#402: the command line reads each name\'s mount id (Linux)', { skip: (process.platform !== 'linux' && 'Linux mount ids') || COMMAND_RUNS }, () => {
  // A preload gives `.training` or the lock directory a mount id of its own through the kernel's reader
  // (`/proc/self/fdinfo`), as a bind mount would: both commands refuse it, and nothing is removed.
  const s = store();
  leftovers(s);
  const { id } = studyRecoveryPlan(s.root);
  const dir = fs.realpathSync(createOwnedTempDir('holdem-recovery-mount'));
  const preload = path.join(dir, 'mount.mjs');
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    'const opened = new Map();',
    'const open = fs.openSync.bind(fs);',
    'const read = fs.readFileSync.bind(fs);',
    'fs.openSync = (file, ...rest) => { const fd = open(file, ...rest); opened.set(fd, String(file)); return fd; };',
    'fs.readFileSync = (file, ...rest) => {',
    '  const fd = Number(/^\\/proc\\/self\\/fdinfo\\/(\\d+)$/.exec(String(file))?.[1]);',
    "  if (!opened.has(fd)) return read(file, ...rest);",
    "  return `mnt_id:\\t${opened.get(fd) === process.env.RECOVERY_OTHER_MOUNT ? '41' : '40'}\\n`;",
    '};',
    '',
  ].join('\n'));
  const once = (args, other) => spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, TOOL, ...args], {
    encoding: 'utf8', timeout: 120_000, env: { ...process.env, RECOVERY_OTHER_MOUNT: other },
  });
  for (const other of [s.training, s.lock]) {
    for (const args of [[s.root], ['--remove', id, s.root]]) {
      const result = once(args, other);
      assert.deepEqual([result.status, result.stdout.trim().split('\n').slice(-2)], [1, [`refused mount ${other}`, 'plan withheld']], result.stderr);
    }
  }
  assert.ok(nothingRemoved(s));
  const unmoved = once([s.root], '');
  assert.deepEqual([unmoved.status, unmoved.stdout.trim().split('\n').at(-1)], [0, 'plan ready'], 'one mount: ready');
});

test('#402: the command plans with the kernel\'s mount reader (any POSIX host, read as Linux)', { skip: POSIX_ONLY }, (t) => {
  // The answer the command gives, in this process, with the platform read as Linux and the kernel's reader
  // (`/proc/self/fdinfo`) giving `.training` or the lock directory a mount id of its own: the command passes the plan
  // no reader of its own, so it refuses that mount, and nothing is removed. Runs where node has no word on the main
  // module too.
  const s = store();
  leftovers(s);
  const { id } = studyRecoveryPlan(s.root);
  let other = '';
  const opened = new Map();
  const open = fs.openSync.bind(fs);
  const read = fs.readFileSync.bind(fs);
  t.mock.method(fs, 'openSync', (file, ...rest) => { const fd = open(file, ...rest); opened.set(fd, named(file)); return fd; });
  t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    const fd = Number(/^\/proc\/self\/fdinfo\/(\d+)$/.exec(String(file))?.[1]);
    if (!opened.has(fd)) return read(file, ...rest);
    return `mnt_id:\t${opened.get(fd) === other ? '41' : '40'}\n`;
  });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  const answers = [];
  let unmoved;
  try {
    for (other of [s.training, s.lock]) {
      for (const args of [[s.root], ['--remove', id, s.root]]) answers.push(commandAnswer(true, args));
    }
    other = '';
    unmoved = commandAnswer(true, [s.root]);
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
  t.mock.restoreAll();
  assert.equal(process.platform, platform.value);
  assert.deepEqual(answers.map(({ code, lines }) => [code, lines.slice(-2)]), [s.training, s.training, s.lock, s.lock]
    .map((name) => [1, [`refused mount ${name}`, 'plan withheld']]));
  assert.ok(nothingRemoved(s));
  assert.deepEqual([unmoved.code, unmoved.lines.at(-1)], [0, 'plan ready'], 'one mount: ready');
  assert.ok(opened.size > 0, 'the kernel reader opened the names');
});

test('#402: the command line writes no platform diagnostics either', { skip: COMMAND_RUNS }, () => {
  // On Windows the proof would append to the directory the variable names (elsewhere the proof appends nothing).
  const s = store();
  leftovers(s);
  const diagnostics = fs.realpathSync(createOwnedTempDir('holdem-recovery-diagnostics'));
  const env = { ...process.env, AI_HOLDEM_PLATFORM_DIAGNOSTICS: diagnostics };
  const once = (args) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', timeout: 120_000, env });
  const planned = once([s.root]);
  assert.equal(planned.status, 0, planned.stdout + planned.stderr);
  const id = /^plan ([0-9a-f]{16})$/m.exec(planned.stdout)?.[1];
  const removed = once(['--remove', id, s.root]);
  assert.equal(removed.stdout.trim().split('\n').at(-1), 'removal done', removed.stdout + removed.stderr);
  assert.deepEqual(fs.readdirSync(diagnostics), []);
});

// Windows, as it is: the real proof (a PowerShell child), real junctions, ACL entries, holders and deletions.
const icacls = (...args) => {
  const result = spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe'), args, { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `icacls ${args.join(' ')}: ${result.stdout} ${result.stderr}`);
};
const EVERYONE = '*S-1-1-0';

test('#402: Windows ACL entries the study service refuses withhold the plan (the real proof)', { skip: WINDOWS_ONLY }, async (t) => {
  const refusedFor = (plan, file) => {
    assert.equal(plan.ready, false, plan.lines.join('\n'));
    assert.deepEqual(plan.removals, []);
    assert.match(lineFor(plan, file) ?? '', /^refused .* acl:/, plan.lines.join('\n'));
  };
  await t.test('a store as the service leaves it is planned', () => {
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan(s.root);
    assert.equal(plan.ready, true, plan.lines.join('\n'));
  });
  await t.test('`.training` readable by everyone', () => {
    const s = store();
    leftovers(s);
    icacls(s.training, '/grant', `${EVERYONE}:(R)`);
    refusedFor(studyRecoveryPlan(s.root), s.training);
  });
  await t.test('the store writable by everyone', () => {
    const s = store();
    leftovers(s);
    icacls(s.root, '/grant', `${EVERYONE}:(W)`);
    refusedFor(studyRecoveryPlan(s.root), s.root);
  });
  await t.test('read grants the service allows (store, lock, its record, the parent lock), and none on the descriptor', () => {
    const s = store();
    leftovers(s);
    const parent = path.join(s.root, 'loop.lock.d');
    fs.mkdirSync(parent);
    fs.writeFileSync(path.join(parent, 'pid'), '1\n2\n');
    for (const file of [s.root, s.lock, s.pid, parent, path.join(parent, 'pid')]) icacls(file, '/grant', `${EVERYONE}:(R)`);
    const plan = studyRecoveryPlan(s.root);
    assert.equal(plan.ready, true, plan.lines.join('\n'));
    icacls(s.descriptor, '/grant', `${EVERYONE}:(R)`);
    refusedFor(studyRecoveryPlan(s.root), s.descriptor);
  });
  await t.test('the parent lock writable by everyone', () => {
    const s = store();
    leftovers(s);
    const parent = path.join(s.root, 'loop.lock.d');
    fs.mkdirSync(parent);
    icacls(parent, '/grant', `${EVERYONE}:(W)`);
    refusedFor(studyRecoveryPlan(s.root), parent);
  });
});

test('#402: a Windows lock directory whose listing is denied is refused, not pending', { skip: WINDOWS_ONLY }, (t) => {
  const s = store();
  leftovers(s);
  icacls(s.lock, '/deny', `${EVERYONE}:(RD)`);
  t.after(() => icacls(s.lock, '/remove:d', EVERYONE));
  assert.equal(failureCode(() => fs.lstatSync(s.lock)), null, 'its metadata reads');
  assert.equal(failureCode(() => fs.readdirSync(s.lock)), 'EPERM', 'its listing is refused');
  const plan = studyRecoveryPlan(s.root);
  assert.deepEqual([plan.ready, lineFor(plan, s.lock)], [false, `refused list:EPERM ${s.lock}`]);
});

test('#402: a Windows lock directory held without sharing its listing is pending, and planned once let go', { skip: WINDOWS_ONLY }, async (t) => {
  const s = store();
  leftovers(s);
  const gate = path.join(fs.realpathSync(createOwnedTempDir('holdem-recovery-gate')), 'go');
  const holder = holdWithoutSharing(s.lock, { goFile: gate, holdMs: 0, directory: true });
  t.after(() => holder.stop());
  await holder.held;
  assert.equal(failureCode(() => fs.readdirSync(s.lock)), 'EBUSY', holder.output());
  const plan = studyRecoveryPlan(s.root);
  assert.deepEqual([plan.ready, lineFor(plan, s.lock)], [false, `pending ${s.lock}`], plan.lines.join('\n'));
  holder.go();
  assert.equal(await holder.closed, 0, holder.output());
  const later = studyRecoveryPlan(s.root);
  assert.equal(later.ready, true, later.lines.join('\n'));
});

// A second process that opens `file` (libuv shares delete, like every reader) until `go` exists, then closes it.
const OPEN_UNTIL = `
const fs = require('node:fs');
const fd = fs.openSync(process.argv[1], 'r');
process.stdout.write('held\\n');
const end = Date.now() + 60000;
const poll = setInterval(() => {
  if (!fs.existsSync(process.argv[2]) && Date.now() < end) return;
  clearInterval(poll); fs.closeSync(fd); process.exit(0);
}, 10);`;

test('#402: a Windows lock name deleted while another process holds it is pending until it lets go', { skip: WINDOWS_ONLY }, async (t) => {
  const s = store();
  leftovers(s);
  const gate = path.join(fs.realpathSync(createOwnedTempDir('holdem-recovery-gate')), 'go');
  const child = registerOwnedProcess(spawn(process.execPath, ['-e', OPEN_UNTIL, s.pid, gate], { stdio: ['ignore', 'pipe', 'pipe'] }), 'recovery plan holder');
  t.after(() => { fs.closeSync(fs.openSync(gate, 'w')); });
  let out = '';
  const closed = new Promise((resolve) => child.on('close', resolve));
  await within(new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => { out += chunk; if (out.includes('held')) resolve(); });
    closed.then((code) => reject(new Error(`the holder ended (${code}) before it held the file`)));
  }), 30_000, 'the holder to open the file');
  fs.unlinkSync(s.pid);
  const seen = failureCode(() => fs.lstatSync(s.pid));
  t.diagnostic(`node=${process.version} uv=${process.versions.uv} lstat after unlink=${seen}`);
  if (DELETE_PENDING) assert.equal(seen, 'EPERM', 'libuv before 1.49 has no POSIX delete');
  const plan = studyRecoveryPlan(s.root);
  if (seen === 'EPERM') {
    assert.deepEqual([plan.ready, lineFor(plan, s.pid)], [false, `pending ${s.pid}`], plan.lines.join('\n'));
  } else {
    assert.equal(seen, 'ENOENT');
    assert.deepEqual([plan.ready, planned(plan)], [true, [['delete', s.descriptor], ['rmdir', s.lock]]], plan.lines.join('\n'));
  }
  fs.closeSync(fs.openSync(gate, 'w'));
  assert.equal(await within(closed, 30_000, 'the holder to close'), 0);
  const later = studyRecoveryPlan(s.root);
  assert.deepEqual([later.ready, planned(later)], [true, [['delete', s.descriptor], ['rmdir', s.lock]]], later.lines.join('\n'));
  assert.equal(remove(later).done, true);
  assert.deepEqual(fs.readdirSync(s.training), []);
});

test('#402: a Windows removal another program refuses stops there, and a new plan finishes once it lets go', { skip: WINDOWS_ONLY }, async (t) => {
  const s = store();
  leftovers(s);
  const gate = path.join(fs.realpathSync(createOwnedTempDir('holdem-recovery-gate')), 'go');
  const holder = holdWithoutSharing(s.pid, { goFile: gate, holdMs: 0 });
  t.after(() => holder.stop());
  await holder.held;
  const plan = studyRecoveryPlan(s.root);
  assert.equal(plan.ready, true, plan.lines.join('\n'));
  const removed = remove(plan);
  assert.equal(removed.done, false);
  assert.match(removed.lines.at(-2), new RegExp(`^failed (EBUSY|EPERM) ${s.pid.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}$`), holder.output());
  assert.equal(removed.lines.at(-1), 'removal stopped');
  assert.ok(!fs.existsSync(s.descriptor) && fs.existsSync(s.lock), 'stopped after the descriptor');
  holder.go();
  assert.equal(await holder.closed, 0, holder.output());
  const later = studyRecoveryPlan(s.root);
  assert.notEqual(later.id, plan.id);
  assert.equal(remove(later).done, true, later.lines.join('\n'));
  assert.deepEqual(fs.readdirSync(s.training), []);
});

test('#402: every method the tests mock is given back', () => {
  assert.deepEqual(UNMOCKED.filter(([owner, name, original]) => owner[name] !== original).map(([, name]) => name), []);
  assert.equal(process.platform, PLATFORM);
});
