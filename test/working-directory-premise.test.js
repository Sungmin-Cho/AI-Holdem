// #385: the short mutex resolves a relative lock path at each call, against the working directory of that moment, and
// takes it that no thread of the process changes the working directory while a lock is held or its release is left for
// later (engine/state.js, before withMutation). That premise is why its paths are not anchored (#369). This is a
// tripwire, not a proof: a call of `chdir(` appearing in the product's source (its top folders and the modules at the
// root, such as publish-contract.js, which coach control calls while it holds the publish lock) fails here, so that the premise and the
// decision resting on it are looked at again before it ships. It reads one line at a time: a call spelled otherwise
// (`process['chdir']`) or split across lines (`chdir` and its `(` on the next) is not seen.
//
// One exception, pinned so that any change to it fails here (#402): tools/study-recovery-plan.js, the study store
// recovery command, removes each name by its bare name from inside the name's directory (Node has no unlinkat), so it
// changes the working directory, and gives it back when the removal ends. It runs as its own command-line process and
// takes no engine lock: its imports are pinned to four node built-ins, `isPrivatePath` and `isReclaimAsideName`, and
// no lock function of engine/state.js is named in it. Its chdir lines are counted exactly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRODUCT = ['engine', 'tools', 'training', 'server', 'shared', 'scripts', 'export'];
const SOURCE = /\.(?:m|c)?js$/;
const EXCEPTION = 'tools/study-recovery-plan.js';
const EXCEPTION_CHDIR_LINES = 2;
const EXCEPTION_IMPORTS = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { createHash } from 'node:crypto';",
  "import { fileURLToPath } from 'node:url';",
  "import { isPrivatePath } from '../shared/platform-files.js';",
  "import { isReclaimAsideName } from '../engine/state.js';",
];

function sources(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'node_modules') found.push(...sources(file)); }
    else if (entry.isFile() && SOURCE.test(entry.name)) found.push(file);
  }
  return found;
}

test('#385: no product source changes the working directory (the premise of the short mutex\'s relative lock paths)', () => {
  const calls = [];
  let scanned = 0;
  const atRoot = fs.readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => entry.isFile() && SOURCE.test(entry.name)).map((entry) => path.join(ROOT, entry.name));
  assert.ok(atRoot.some((file) => path.basename(file) === 'publish-contract.js'), 'the root modules are scanned');
  const files = [...atRoot];
  for (const top of PRODUCT) {
    const dir = path.join(ROOT, top);
    if (fs.existsSync(dir)) files.push(...sources(dir));
  }
  const excepted = [];
  for (const file of files) {
    scanned += 1;
    const relative = path.relative(ROOT, file).split(path.sep).join('/');
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if (/\bchdir\s*\(/.test(line)) (relative === EXCEPTION ? excepted : calls).push(`${relative}:${i + 1}`);
    });
  }
  assert.ok(scanned > 50, `only ${scanned} source files were scanned`);
  assert.deepEqual(calls, [], 'a product source calls chdir: see engine/state.js (before withMutation) and #369 D3 before keeping it');
  assert.equal(excepted.length, EXCEPTION_CHDIR_LINES, `${EXCEPTION} changes the working directory on other lines: ${excepted.join(', ')}`);
});

test('#402: the one source that changes the working directory takes no engine lock', () => {
  const source = fs.readFileSync(path.join(ROOT, EXCEPTION), 'utf8');
  // Its imports, exactly; and no other way in (a dynamic import, require).
  const imports = source.split('\n').filter((line) => /^\s*import\b/.test(line));
  assert.deepEqual(imports, EXCEPTION_IMPORTS, `${EXCEPTION} imports something new: look at the premise again`);
  assert.ok(!/\bimport\s*\(|\brequire\s*\(|\bcreateRequire\b/.test(source), `${EXCEPTION} loads a module another way`);
  // The lock functions engine/state.js exports, none named in it.
  const state = fs.readFileSync(path.join(ROOT, 'engine', 'state.js'), 'utf8');
  const exported = [...state.matchAll(/^export (?:async )?(?:function\*?|const|let|class) (\w+)/gm)].map((match) => match[1]);
  const locks = exported.filter((name) => /mutation|mutex|acquire|release|ensure|lock/i.test(name));
  for (const name of ['withMutation', 'withNamedLock', 'acquireOwnedLock', 'releaseOwnedLock']) assert.ok(locks.includes(name), name);
  assert.deepEqual(locks.filter((name) => new RegExp(`\\b${name}\\b`).test(source)), [], `${EXCEPTION} names an engine lock function`);
});

// #416: the command that runs on every Node. It is a CommonJS file because only a CommonJS module is told by node
// whether it is the module node started (`require.main`, the module's parent, the thread); a path or argv comparison in
// an ES module can be forged by a preload, a wrapper or a worker (the review rounds of #416 and #402 d4-d8).
const ENTRY = 'tools/study-recovery-run.cjs';
const GUARD = 'if (require.main === module && module.parent === null && isMainThread) {';
const code = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');

test('#416: the command entry has no export, no static import, one worker_threads require and one import() inside its guard', () => {
  const source = code(ENTRY);
  assert.deepEqual(source.split('\n').filter((line) => /^\s*import\b(?!\s*\()/.test(line)), [], 'a static import');
  assert.ok(!/\bexport\b|\bmodule\.exports\b|\bexports\s*[.[=]/.test(source), 'the entry exports something');
  assert.deepEqual([...source.matchAll(/\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)/g)].map((match) => match[2]), ['node:worker_threads'], 'the entry requires something');
  assert.ok(!/\bcreateRequire\b|\brequire\s*\(\s*[^'"\s]/.test(source), 'the entry loads a module another way');
  const imports = [...source.matchAll(/\bimport\s*\(/g)];
  assert.equal(imports.length, 1, 'one dynamic import');
  assert.match(source, /\bimport\(\s*'\.\/study-recovery-plan\.js'\s*\)/, 'it loads the plan module and nothing else');
  assert.equal(source.split(GUARD).length, 2, 'the guard is there once, as the plan: require.main, the parent, the thread');
  // The import is in the guard's block (after it), never above it: a loader that is not the command loads nothing.
  assert.ok(imports[0].index > source.indexOf(GUARD), 'the plan module is loaded before the decision');
  assert.ok(source.indexOf(GUARD) > source.indexOf("require('node:worker_threads')"), 'isMainThread is read before the decision');
  assert.ok(source.trimEnd().endsWith('}'), 'nothing runs after the guard\'s block');
  // The whole of what it runs, exactly (comments aside): a body that loads or runs the plan module outside the guard, or
  // that sets a flag in the guard and acts on it elsewhere, is a different entry and goes through the design again.
  assert.equal(source.trim(), [
    "'use strict';",
    "const { isMainThread } = require('node:worker_threads');",
    '',
    GUARD,
    "  import('./study-recovery-plan.js').then(({ studyRecoveryCommand }) => {",
    '    const { code, lines } = studyRecoveryCommand(process.argv.slice(2));',
    "    console.log(lines.join('\\n'));",
    '    process.exitCode = code;',
    '  }, () => {',
    "    console.log(['refused runtime (cannot load the plan module)', 'plan withheld'].join('\\n'));",
    '    process.exitCode = 1;',
    '  });',
    '}',
  ].join('\n'), 'the entry is not the one the design reviewed');
  // No file system access of its own, no engine lock.
  assert.ok(!/\bfs\b|\bprocess\.chdir\b|\bchild_process\b/.test(source), 'the entry reaches the file system itself');
  const state = fs.readFileSync(path.join(ROOT, 'engine', 'state.js'), 'utf8');
  const names = [...state.matchAll(/^export (?:async )?(?:function\*?|const|let|class) (\w+)/gm)].map((match) => match[1])
    .filter((name) => /mutation|mutex|acquire|release|ensure|lock/i.test(name));
  assert.deepEqual(names.filter((name) => new RegExp(`\\b${name}\\b`).test(source)), [], 'the entry names an engine lock function');
});

test('#416: the runbook\'s plan and removal steps run the command that works on every Node', () => {
  const runbook = fs.readFileSync(path.join(ROOT, 'docs', 'operations.ko.md'), 'utf8');
  // Both shells' examples of step 3 (plan) and step 4 (removal); the old path only as the one that needs Node 22.18+.
  for (const example of [
    'node tools/study-recovery-run.cjs "$STORE"', 'node tools/study-recovery-run.cjs $store',
    'node tools/study-recovery-run.cjs --remove <계획 id> "$STORE"', 'node tools/study-recovery-run.cjs --remove <계획 id> $store',
  ]) assert.ok(runbook.includes(`\`${example}\``), `the runbook lacks the whole command ${example}`);
  assert.ok(!/node tools\/study-recovery-plan\.js/.test(runbook), 'a runbook step still runs the command that needs Node 22.18+');
  // Beside the refusal a Node 20 operator sees, the way out.
  const refusal = runbook.split('\n').find((line) => line.includes('refused runtime (needs Node 22.18+ or 24.2+)'));
  assert.ok(refusal && refusal.includes('tools/study-recovery-run.cjs'), 'the runbook names the command next to the runtime refusal');
  // The tool's own file names the command a refused operator needs, in the guidance the project loads.
  assert.ok(fs.readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8').includes('tools/study-recovery-run.cjs'), 'AGENTS.md names the command');
});
