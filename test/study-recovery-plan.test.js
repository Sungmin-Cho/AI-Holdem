import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPrivateDirectory } from '../shared/platform-files.js';
import { removeStudyRecoveryPlan, studyRecoveryPlan } from '../tools/study-recovery-plan.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

// #388 (2): the plan for the manual recovery of a study store (docs/operations.ko.md). It only reads; these tests pin
// what it lets an operator remove and where it withholds the plan.

const WIN32 = process.platform === 'win32';
const POSIX_ONLY = WIN32 && 'symbolic links and mode bits: POSIX';

// A store as the study service leaves it: the store directory at its real path, a private `.training`.
function store(prefix = 'holdem-recovery-plan') {
  const root = fs.realpathSync(createOwnedTempDir(prefix));
  const training = path.join(root, '.training');
  createPrivateDirectory(training);
  return {
    root, training,
    descriptor: path.join(training, 'study-service.json'),
    lock: path.join(training, 'study.lock.d'),
  };
}
function leftovers({ descriptor, lock }, names = ['pid']) {
  fs.writeFileSync(descriptor, '{}\n', { mode: 0o600 });
  fs.mkdirSync(lock);
  for (const name of names) fs.writeFileSync(path.join(lock, name), '1\n2\n');
}
const verdicts = (plan) => plan.lines.map((line) => line.split(' ')[0]);
const planned = (plan) => plan.removals.map(([operation, file]) => [operation, file]);
const TOOL = fileURLToPath(new URL('../tools/study-recovery-plan.js', import.meta.url));
// A link to a directory that every platform makes without privilege (a junction on Windows).
const dirLink = (target, link) => fs.symlinkSync(target, link, WIN32 ? 'junction' : 'dir');
// The last line that names `file` as a whole word (a path may hold spaces).
const lineFor = (plan, file) => plan.lines.findLast((line) => {
  const at = line.indexOf(` ${file}`);
  const end = at + file.length + 1;
  return at > 0 && (end === line.length || line[end] === ' ');
});

test('#388 (2): a leftover pair is removed descriptor first, then the lock\'s names, then the directory', () => {
  const s = store();
  const aside = 'pid.reclaim.4242.0123abcd';
  leftovers(s, ['pid', aside]);
  const plan = studyRecoveryPlan([s.root]);
  assert.equal(plan.ready, true, plan.lines.join('\n'));
  assert.deepEqual(planned(plan), [
    ['delete', s.descriptor], ['delete', path.join(s.lock, 'pid')], ['delete', path.join(s.lock, aside)], ['rmdir', s.lock],
  ]);
  assert.equal(plan.lines.at(-1), 'plan ready');
  assert.ok(plan.lines.includes(`store ${s.root}`), 'the store line names the path the removals are under');
  assert.deepEqual(plan.lines.slice(-5, -1), planned(plan).map(([operation, file]) => `${operation} ${file}`));
  assert.ok(fs.existsSync(path.join(s.lock, 'pid')) && fs.existsSync(s.descriptor), 'the plan removes nothing');
});

test('#388 (2): with nothing left the plan is ready and removes nothing', () => {
  const s = store();
  const plan = studyRecoveryPlan([s.root]);
  assert.equal(plan.ready, true, plan.lines.join('\n'));
  assert.deepEqual(plan.removals, []);
  assert.equal(lineFor(plan, s.descriptor), `absent ${s.descriptor}`);
  assert.equal(lineFor(plan, s.lock), `absent ${s.lock}`);
});

test('#388 (2): an empty lock directory is removed', () => {
  const s = store();
  fs.mkdirSync(s.lock);
  const plan = studyRecoveryPlan([s.root]);
  assert.equal(plan.ready, true, plan.lines.join('\n'));
  assert.deepEqual(planned(plan), [['rmdir', s.lock]]);
});

test('#388 (2): a name the engine does not write in the lock directory withholds the plan', async (t) => {
  for (const name of ['pid.reclaim.4242.0123abcd.bak', 'pid.reclaim.4242.0123ABCD', 'pid.next', 'other']) {
    await t.test(name, () => {
      const s = store();
      leftovers(s, ['pid', name]);
      const plan = studyRecoveryPlan([s.root]);
      assert.deepEqual([plan.ready, plan.removals], [false, []]);
      assert.equal(lineFor(plan, path.join(s.lock, name)), `refused name ${path.join(s.lock, name)}`);
      assert.equal(plan.lines.at(-1), 'plan withheld');
    });
  }
});

test('#388 (2): a lock name that is a directory withholds the plan', () => {
  const s = store();
  leftovers(s, []);
  fs.mkdirSync(path.join(s.lock, 'pid'));
  const plan = studyRecoveryPlan([s.root]);
  assert.deepEqual([plan.ready, lineFor(plan, path.join(s.lock, 'pid'))], [false, `refused shape ${path.join(s.lock, 'pid')}`]);
});

test('#388 (2): a descriptor or lock directory of another kind withholds the plan', async (t) => {
  await t.test('the lock directory a file', () => {
    const s = store();
    fs.writeFileSync(s.lock, '1\n2\n');
    const plan = studyRecoveryPlan([s.root]);
    assert.deepEqual([plan.ready, lineFor(plan, s.lock)], [false, `refused shape ${s.lock}`]);
  });
  await t.test('the descriptor a directory', () => {
    const s = store();
    fs.mkdirSync(s.descriptor);
    const plan = studyRecoveryPlan([s.root]);
    assert.deepEqual([plan.ready, lineFor(plan, s.descriptor)], [false, `refused shape ${s.descriptor}`]);
  });
});

test('#388 (2): the store argument is one absolute path with no control character', () => {
  const s = store();
  const named = path.join(s.root, '-league');
  fs.mkdirSync(named);
  createPrivateDirectory(path.join(named, '.training'));
  for (const args of [
    [], [''], [named, named], ['a\0b'], undefined, ['-league'], ['--remove'], [path.relative(process.cwd(), named)],
    [`${named}\nLeague`], [`${named}\tx`], [`${named}\0x`], [`${named}\u0085`], [`${named}\u009b`], [`${named}\u007f`],
  ]) {
    const plan = studyRecoveryPlan(args);
    assert.deepEqual([plan.ready, plan.lines], [false, ['refused argument', 'plan withheld']], JSON.stringify(args));
  }
  const plan = studyRecoveryPlan([named]);
  assert.equal(plan.ready, true, plan.lines.join('\n'));
  assert.ok(plan.lines.includes(`store ${named}`));
  fs.writeFileSync(path.join(s.root, 'file'), '');
  const file = studyRecoveryPlan([path.join(s.root, 'file')]);
  assert.deepEqual([file.ready, file.lines.at(-2)], [false, `refused path ${path.join(s.root, 'file')}`], 'a file is no store');
  const missing = studyRecoveryPlan([path.join(s.root, 'nope')]);
  assert.deepEqual([missing.ready, missing.lines[0]], [false, `absent ${path.join(s.root, 'nope')}`]);
});

test('#388 (2): a store without `.training` has nothing to recover and withholds the plan', () => {
  const root = fs.realpathSync(createOwnedTempDir('holdem-recovery-plan'));
  const plan = studyRecoveryPlan([root]);
  assert.deepEqual([plan.ready, lineFor(plan, path.join(root, '.training'))], [false, `absent ${path.join(root, '.training')}`]);
});

test('#388 (2): a store path through a symbolic link is refused, whatever it resolves to', { skip: POSIX_ONLY }, () => {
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
  for (const [arg, first] of [
    [throughParent, 'refused path'],
    [path.join(base, 'store'), 'refused path'],
    [`${path.join(base, 'store')}/`, 'refused path'],
    [path.join(base, 'view', 'league'), 'refused path'],
  ]) {
    const plan = studyRecoveryPlan([arg]);
    assert.equal(plan.ready, false, `${arg}\n${plan.lines.join('\n')}`);
    assert.deepEqual(plan.removals, []);
    assert.ok(!plan.lines.some((line) => line.startsWith('store ')), `no store line for ${arg}`);
    assert.ok(plan.lines.some((line) => line.startsWith(`${first} `)), `${arg}: ${plan.lines.join(' | ')}`);
  }
  assert.ok(fs.existsSync(s.descriptor) && fs.existsSync(path.join(s.lock, 'pid')));
});

test('#388 (2): a link whose target folds back to itself is refused, and the command ends', { skip: POSIX_ONLY }, () => {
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
  const run = spawnSync(process.execPath, [TOOL, arg], {
    encoding: 'utf8', timeout: 20_000,
  });
  assert.equal(run.error, undefined, 'the command ended');
  assert.equal(run.status, 1, run.stderr);
  const lines = run.stdout.trim().split('\n');
  assert.deepEqual(lines.slice(-2), [`refused path ${arg}`, 'plan withheld']);
  const physical = studyRecoveryPlan([path.join(archive, 'view', 'league')]);
  assert.equal(physical.ready, true, physical.lines.join('\n'));
});

test('#388 (2): a `.training` or store the study service would refuse withholds the plan', { skip: POSIX_ONLY }, async (t) => {
  await t.test('`.training` readable by others', () => {
    const s = store();
    leftovers(s);
    fs.chmodSync(s.training, 0o755);
    const plan = studyRecoveryPlan([s.root]);
    assert.deepEqual([plan.ready, verdicts(plan).slice(0, 3)], [false, ['ok', 'store', 'refused']]);
  });
  await t.test('the store readable by others is a store the service opens', () => {
    const s = store();
    leftovers(s);
    fs.chmodSync(s.root, 0o755);
    const plan = studyRecoveryPlan([s.root]);
    assert.equal(plan.ready, true, plan.lines.join('\n'));
  });
  await t.test('the store writable by its group', () => {
    const s = store();
    fs.chmodSync(s.root, 0o770);
    const plan = studyRecoveryPlan([s.root]);
    assert.deepEqual([plan.ready, verdicts(plan)], [false, ['refused', 'plan']]);
  });
});

// Windows verdicts, driven on every platform: a name whose metadata read is refused is pending (Windows deletes a
// name another program holds open only when that program lets go); a proof that could not run is retried.
test('#388 (2): Windows names still being deleted, and a proof that could not run', async (t) => {
  const proved = () => true;
  // Every metadata read of `target` refused, from now to the end of the subtest `t`.
  const refuse = (t, target) => {
    const original = fs.lstatSync.bind(fs);
    t.mock.method(fs, 'lstatSync', (file, ...rest) => {
      if (String(file) === target) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return original(file, ...rest);
    });
  };
  await t.test('the lock directory pending', (t) => {
    const s = store();
    leftovers(s);
    refuse(t, s.lock);
    const plan = studyRecoveryPlan([s.root], { platform: 'win32', proof: proved });
    assert.deepEqual([plan.ready, lineFor(plan, s.lock)], [false, `pending ${s.lock}`]);
  });
  await t.test('a lock name pending', (t) => {
    const s = store();
    leftovers(s);
    refuse(t, path.join(s.lock, 'pid'));
    const plan = studyRecoveryPlan([s.root], { platform: 'win32', proof: proved });
    assert.deepEqual([plan.ready, lineFor(plan, path.join(s.lock, 'pid'))], [false, `pending ${path.join(s.lock, 'pid')}`]);
  });
  await t.test('the descriptor pending', (t) => {
    const s = store();
    leftovers(s);
    refuse(t, s.descriptor);
    const plan = studyRecoveryPlan([s.root], { platform: 'win32', proof: proved });
    assert.deepEqual([plan.ready, lineFor(plan, s.descriptor)], [false, `pending ${s.descriptor}`]);
  });
  await t.test('the same refusal off Windows is not a deletion', (t) => {
    const s = store();
    leftovers(s);
    refuse(t, s.lock);
    const plan = studyRecoveryPlan([s.root], { platform: 'linux', proof: proved });
    assert.deepEqual([plan.ready, lineFor(plan, s.lock)], [false, `refused stat:EPERM ${s.lock}`]);
  });
  await t.test('a listing refused as busy (a holder without listing share): pending, and the plan once it lets go', (t) => {
    const s = store();
    leftovers(s);
    const original = fs.readdirSync.bind(fs);
    let held = true;
    t.mock.method(fs, 'readdirSync', (file, ...rest) => {
      if (held && String(file) === s.lock) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      return original(file, ...rest);
    });
    const plan = studyRecoveryPlan([s.root], { platform: 'win32', proof: proved });
    assert.deepEqual([plan.ready, plan.removals, lineFor(plan, s.lock)], [false, [], `pending ${s.lock}`]);
    held = false;
    assert.equal(studyRecoveryPlan([s.root], { platform: 'win32', proof: proved }).ready, true);
    held = true;
    const linux = studyRecoveryPlan([s.root], { platform: 'linux', proof: proved });
    assert.deepEqual([linux.ready, lineFor(linux, s.lock)], [false, `refused list:EBUSY ${s.lock}`], 'off Windows, not a holder');
  });
  await t.test('a listing refused while the metadata reads: a permission, not a deletion', (t) => {
    const s = store();
    leftovers(s);
    const original = fs.readdirSync.bind(fs);
    t.mock.method(fs, 'readdirSync', (file, ...rest) => {
      if (String(file) === s.lock) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return original(file, ...rest);
    });
    const plan = studyRecoveryPlan([s.root], { platform: 'win32', proof: proved });
    assert.deepEqual([plan.ready, lineFor(plan, s.lock)], [false, `refused list:EPERM ${s.lock}`]);
  });
  await t.test('a listing refused with the metadata refused too: pending', (t) => {
    const s = store();
    leftovers(s);
    const original = fs.readdirSync.bind(fs);
    t.mock.method(fs, 'readdirSync', (file, ...rest) => {
      if (String(file) !== s.lock) return original(file, ...rest);
      refuse(t, s.lock);
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    });
    const plan = studyRecoveryPlan([s.root], { platform: 'win32', proof: proved });
    assert.deepEqual([plan.ready, lineFor(plan, s.lock)], [false, `pending ${s.lock}`]);
  });
  await t.test('a proof that could not run is retried; one that refused is not', () => {
    const s = store();
    leftovers(s);
    const timedOut = (file, { onUnproven }) => {
      if (file !== s.training) return true;
      onUnproven('powershell:status=null error=ETIMEDOUT stderr=');
      return false;
    };
    const retried = studyRecoveryPlan([s.root], { platform: 'win32', proof: timedOut });
    assert.equal(retried.ready, false);
    assert.match(lineFor(retried, s.training), /^retry /);
    const denied = (file, { onUnproven }) => {
      if (file !== s.training) return true;
      onUnproven(`acl:${file} {"owner":"S-1-5-32-544"}`);
      return false;
    };
    const refused = studyRecoveryPlan([s.root], { platform: 'win32', proof: denied });
    assert.equal(refused.ready, false);
    assert.match(lineFor(refused, s.training), /^refused /);
  });
  await t.test('the parent lock is checked on Windows, and left out of the removals', () => {
    const s = store();
    leftovers(s);
    const parent = path.join(s.root, 'loop.lock.d');
    const seen = [];
    const plan = studyRecoveryPlan([s.root], { platform: 'win32', proof: (file) => { seen.push(file); return true; } });
    assert.equal(plan.ready, true, plan.lines.join('\n'));
    assert.ok(seen.includes(s.lock), 'the lock directory is proved');
    assert.equal(lineFor(plan, parent), `absent ${parent}`);
    assert.ok(!plan.removals.some(([, file]) => file.startsWith(parent)));
    fs.mkdirSync(parent);
    const refusedParent = studyRecoveryPlan([s.root], {
      platform: 'win32',
      proof: (file, { onUnproven }) => (file === parent ? (onUnproven(`acl:${file} {}`), false) : true),
    });
    assert.deepEqual([refusedParent.ready, lineFor(refusedParent, parent)?.split(' ')[0]], [false, 'refused']);
    const unprovedParent = studyRecoveryPlan([s.root], {
      platform: 'win32',
      proof: (file, { onUnproven }) => (file === parent ? (onUnproven('powershell:status=null error=ETIMEDOUT stderr='), false) : true),
    });
    assert.deepEqual([unprovedParent.ready, lineFor(unprovedParent, parent)?.split(' ')[0]], [false, 'retry']);
  });
  await t.test('a lock directory the proof refuses withholds the plan', () => {
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan([s.root], {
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
    const plan = studyRecoveryPlan([s.root], {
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
    const plan = studyRecoveryPlan([s.root], { platform: 'win32', proof: proved });
    assert.deepEqual([plan.ready, lineFor(plan, parent)], [false, `pending ${parent}`]);
  });
});

test('#388 (2): a name to remove that is a link withholds the plan, on every platform', async (t) => {
  const target = () => {
    const dir = fs.realpathSync(createOwnedTempDir('holdem-recovery-target'));
    fs.writeFileSync(path.join(dir, 'kept'), 'kept');
    return dir;
  };
  for (const [label, at] of [
    ['the descriptor', (s) => s.descriptor],
    ['the lock record', (s) => path.join(s.lock, 'pid')],
    ['a reclaim name', (s) => path.join(s.lock, 'pid.reclaim.4242.0123abcd')],
  ]) {
    await t.test(label, () => {
      const s = store();
      fs.mkdirSync(s.lock);
      const elsewhere = target();
      dirLink(elsewhere, at(s));
      const plan = studyRecoveryPlan([s.root]);
      assert.deepEqual([plan.ready, lineFor(plan, at(s))], [false, `refused shape ${at(s)}`]);
      assert.equal(removeStudyRecoveryPlan(plan).done, false, 'a withheld plan removes nothing');
      assert.equal(fs.readFileSync(path.join(elsewhere, 'kept'), 'utf8'), 'kept');
    });
  }
  await t.test('the lock directory', () => {
    const s = store();
    const elsewhere = target();
    fs.writeFileSync(path.join(elsewhere, 'pid'), '1\n2\n');
    dirLink(elsewhere, s.lock);
    const plan = studyRecoveryPlan([s.root]);
    assert.deepEqual([plan.ready, lineFor(plan, s.lock)], [false, `refused shape ${s.lock}`]);
    assert.ok(fs.existsSync(path.join(elsewhere, 'pid')));
  });
});

test('#388 (2): removal removes exactly a ready plan\'s names, in order, and leaves a store that plans empty', () => {
  const s = store();
  leftovers(s, ['pid', 'pid.reclaim.4242.0123abcd']);
  const plan = studyRecoveryPlan([s.root]);
  const removed = removeStudyRecoveryPlan(plan);
  assert.equal(removed.done, true, removed.lines.join('\n'));
  assert.deepEqual(removed.lines.filter((line) => line.startsWith('removed ')), planned(plan).map(([, file]) => `removed ${file}`));
  assert.equal(removed.lines.at(-1), 'removal done');
  assert.deepEqual(fs.readdirSync(s.training), []);
  const again = studyRecoveryPlan([s.root]);
  assert.deepEqual([again.ready, again.removals], [true, []]);
});

test('#388 (2): removal stops at a name that changed since the plan, or that could not be removed', async (t) => {
  await t.test('a name given another file', () => {
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan([s.root]);
    const record = path.join(s.lock, 'pid');
    fs.renameSync(record, `${record}.old`);
    fs.writeFileSync(record, '1\n2\n');
    fs.unlinkSync(`${record}.old`);
    const removed = removeStudyRecoveryPlan(plan);
    assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`changed ${record}`, 'removal stopped']]);
    assert.ok(!fs.existsSync(s.descriptor), 'the name before it was removed');
    assert.ok(fs.existsSync(record) && fs.existsSync(s.lock), 'nothing after it');
  });
  await t.test('a name gone', () => {
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan([s.root]);
    fs.unlinkSync(s.descriptor);
    const removed = removeStudyRecoveryPlan(plan);
    assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`changed ${s.descriptor}`, 'removal stopped']]);
    assert.ok(fs.existsSync(path.join(s.lock, 'pid')));
  });
  await t.test('a name made a link to the planned file', (t) => {
    const s = store();
    leftovers(s);
    const plan = studyRecoveryPlan([s.root]);
    const record = path.join(s.lock, 'pid');
    fs.renameSync(record, `${record}.moved`);
    try { fs.symlinkSync(`${record}.moved`, record, 'file'); } catch (error) {
      if (WIN32 && error?.code === 'EPERM') { t.skip('no symbolic link privilege'); return; }
      throw error;
    }
    const removed = removeStudyRecoveryPlan(plan);
    assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`changed ${record}`, 'removal stopped']]);
    assert.ok(fs.lstatSync(record).isSymbolicLink() && fs.existsSync(`${record}.moved`) && fs.existsSync(s.lock));
  });
  await t.test('a name whose metadata cannot be read', (t) => {
    const s = store();
    leftovers(s);
    const record = path.join(s.lock, 'pid');
    const plan = studyRecoveryPlan([s.root]);
    const original = fs.lstatSync.bind(fs);
    t.mock.method(fs, 'lstatSync', (file, ...rest) => {
      if (String(file) === record) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return original(file, ...rest);
    });
    const removed = removeStudyRecoveryPlan(plan);
    t.mock.restoreAll();
    assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`failed EIO ${record}`, 'removal stopped']]);
    assert.ok(!fs.existsSync(s.descriptor), 'the name before it was removed');
    assert.ok(fs.existsSync(record) && fs.existsSync(s.lock), 'nothing after it');
  });
  await t.test('a removal refused', (t) => {
    const s = store();
    leftovers(s);
    const record = path.join(s.lock, 'pid');
    const plan = studyRecoveryPlan([s.root]);
    const original = fs.unlinkSync.bind(fs);
    t.mock.method(fs, 'unlinkSync', (file, ...rest) => {
      if (String(file) === record) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      return original(file, ...rest);
    });
    const removed = removeStudyRecoveryPlan(plan);
    assert.deepEqual([removed.done, removed.lines.slice(-2)], [false, [`failed EBUSY ${record}`, 'removal stopped']]);
    assert.ok(fs.existsSync(record) && fs.existsSync(s.lock));
  });
});

test('#388 (2): the command plans by default and removes only with --remove', () => {
  const s = store();
  leftovers(s);
  const plan = spawnSync(process.execPath, [TOOL, s.root], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(plan.status, 0, plan.stderr);
  assert.equal(plan.stdout.trim().split('\n').at(-1), 'plan ready');
  assert.ok(fs.existsSync(s.descriptor), 'the plan removed nothing');
  const removal = spawnSync(process.execPath, [TOOL, '--remove', s.root], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(removal.status, 0, removal.stderr);
  assert.equal(removal.stdout.trim().split('\n').at(-1), 'removal done');
  assert.deepEqual(fs.readdirSync(s.training), []);
  for (const args of [['--remove'], ['--remove', s.root, s.root], [s.root, '--remove']]) {
    if (!fs.existsSync(s.lock)) leftovers(s);
    const refused = spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', timeout: 60_000 });
    assert.deepEqual([refused.status, refused.stdout.trim().split('\n')], [1, ['refused argument', 'plan withheld']], args.join(' '));
    assert.ok(fs.existsSync(s.descriptor) && fs.existsSync(path.join(s.lock, 'pid')), `${args.join(' ')}: nothing removed`);
  }
});

test('#388 (2): the plan writes no platform diagnostics', () => {
  // The Windows proof appends a row per PowerShell child to the file this variable names; the plan turns it off. The
  // plan runs with the Windows proof on every platform: off Windows the PowerShell child cannot start (the plan is
  // then withheld), but its row is still appended.
  const s = store();
  leftovers(s);
  const diagnostics = fs.realpathSync(createOwnedTempDir('holdem-recovery-diagnostics'));
  const saved = process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS;
  process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS = diagnostics;
  try {
    const plan = studyRecoveryPlan([s.root], { platform: 'win32' });
    if (WIN32) assert.equal(plan.ready, true, plan.lines.join('\n'));
    assert.equal(process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS, diagnostics, 'restored');
  } finally {
    if (saved === undefined) delete process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS; else process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS = saved;
  }
  assert.deepEqual(fs.readdirSync(diagnostics), []);
});
