import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseWorkflowYaml, WorkflowYamlError } from './helpers/workflow-yaml.mjs';
import { repoRootFrom } from './helpers/ci-shards.mjs';

const ROOT = repoRootFrom();
const WORKFLOW = fs.readFileSync(path.join(ROOT, '.github/workflows/test.yml'), 'utf8');

test('the reader parses mappings, sequences, `- key: value` items and keeps every scalar a string', () => {
  const doc = parseWorkflowYaml([
    'name: Test # a comment',
    'on:',
    '  pull_request:',
    '  push:',
    '    branches:',
    '      - main',
    'jobs:',
    '  one:',
    '    timeout-minutes: 40',
    '    continue-on-error: true',
    '    steps:',
    '      - uses: actions/checkout@abc # v5',
    '        with:',
    '          fetch-depth: 0',
    '      - name: Run',
    '        run: node --test "x y" = \'z\'',
    '      -',
    '        name: bare dash item',
    '      - plain scalar item',
  ].join('\n'));
  assert.deepEqual(doc, {
    name: 'Test',
    on: { pull_request: null, push: { branches: ['main'] } },
    jobs: { one: {
      'timeout-minutes': '40',
      'continue-on-error': 'true',
      steps: [
        { uses: 'actions/checkout@abc', with: { 'fetch-depth': '0' } },
        { name: 'Run', run: 'node --test "x y" = \'z\'' },
        { name: 'bare dash item' },
        'plain scalar item',
      ],
    } },
  });
});

test('quoted scalars, expressions and CRLF line ends read as written', () => {
  const doc = parseWorkflowYaml("a: 'it''s #1'\r\nb: \"x\\ty\\\\z\" # c\r\nc: ${{ format('{0}', a) }} # tail\r\nd: ~/.npm\r\ne: http://host:80/x\r\nf: ${{ x == '#' }}\r\n");
  assert.deepEqual(doc, { a: "it's #1", b: 'x\ty\\z', c: "${{ format('{0}', a) }}", d: '~/.npm', e: 'http://host:80/x', f: "${{ x == '#' }}" });
});

test('YAML rules hold inside an expression too: a colon-space or a space-hash is not hidden by ${{ }}', () => {
  assert.throws(() => parseWorkflowYaml("c: ${{ format('{0}: {1}', a, b) }}\n"), WorkflowYamlError);
  // ` #` starts a comment even inside the braces, exactly as YAML reads it.
  assert.deepEqual(parseWorkflowYaml("c: ${{ a }} # ${{ b }}\n"), { c: '${{ a }}' });
  assert.deepEqual(parseWorkflowYaml('c: "${{ format(\'{0}: {1}\', a, b) }}"\n'), { c: "${{ format('{0}: {1}', a, b) }}" });
});

test('a bare CR, NEL, LS, PS or another control character is refused: a real YAML parser sees a line break there', () => {
  for (const ch of ['\r', '\u0085', '\u2028', '\u2029', '\u000B', '\u000C', '\u0000', '\u001B', '\u007F']) {
    assert.throws(() => parseWorkflowYaml(`a: x # note${ch}b: y\n`), WorkflowYamlError, JSON.stringify(ch));
    assert.throws(() => parseWorkflowYaml(`a:\n  - x${ch}y\n`), WorkflowYamlError, JSON.stringify(ch));
  }
  assert.throws(() => parseWorkflowYaml('a: x # note\rif: false\n'), /line 1/);
  assert.deepEqual(parseWorkflowYaml('a: x\r\nb: y\r\n'), { a: 'x', b: 'y' });
});

test('a whitespace-only line inside a literal block keeps the spaces beyond the block indentation', () => {
  assert.deepEqual(parseWorkflowYaml('k: |\n  hello\n    \n  then\n'), { k: 'hello\n  \nthen\n' });
  assert.deepEqual(parseWorkflowYaml('k: |\n  hello\n\n  then\n'), { k: 'hello\n\nthen\n' });
});

test('literal block scalars keep their text, relative indentation and clip or strip the final newline', () => {
  const doc = parseWorkflowYaml([
    'steps:',
    '  - run: |',
    '      $dir = Join-Path $env:RUNNER_TEMP \'x\'',
    '',
    '        if (Test-Path $file) { node a.mjs $file } # kept: not a comment',
    '',
    '    name: after',
    '  - run: |-',
    '      one',
    '      two',
    '  - run: |',
    '    next: item',
  ].join('\n'));
  assert.deepEqual(doc.steps[0], {
    run: "$dir = Join-Path $env:RUNNER_TEMP 'x'\n\n  if (Test-Path $file) { node a.mjs $file } # kept: not a comment\n",
    name: 'after',
  });
  assert.deepEqual(doc.steps[1], { run: 'one\ntwo' });
  assert.deepEqual(doc.steps[2], { run: '', next: 'item' });
});

// Every construct the reader does not support must throw, with the line it is on.
const UNSUPPORTED = [
  ['an anchor', 'a: &x 1\n'],
  ['an alias', 'a: 1\nb: *x\n'],
  ['a tag', 'a: !!str 1\n'],
  ['a tag-looking if value', 'jobs:\n  a:\n    if: !cancelled()\n'],
  ['a flow sequence', 'a: [1, 2]\n'],
  ['a flow mapping', 'a: {b: 1}\n'],
  ['a document marker', '---\na: 1\n'],
  ['a second document', 'a: 1\n---\nb: 2\n'],
  ['a document end marker', 'a: 1\n...\n'],
  ['a directive', '%YAML 1.2\na: 1\n'],
  ['a folded block scalar', 'a: >\n  text\n'],
  ['a keep-chomped block scalar', 'a: |+\n  text\n'],
  ['an indented block scalar', 'a: |2\n   text\n'],
  ['a merge key', 'a:\n  <<: 1\n'],
  ['a duplicate key', 'a: 1\na: 2\n'],
  ['a duplicate key in a sequence item', 'steps:\n  - run: x\n    run: y\n'],
  ['a tab in indentation', 'a:\n\tb: 1\n'],
  ['a multi-line plain scalar', 'a: first\n  second\n'],
  ['a multi-line quoted scalar', 'a: "first\n  second"\n'],
  ['text after a quoted scalar', 'a: "x" y\n'],
  ['a colon-space inside a plain scalar', 'a: b: c\n'],
  ['a trailing-colon plain scalar', 'a: b:\n'],
  ['an unsupported double-quote escape', 'a: "\\u0041"\n'],
  ['a complex key', '? a\n: b\n'],
  ['a quoted key', '"a": 1\n'],
  ['a nested sequence marker', 'a:\n  - - b\n'],
  ['a sequence at the indentation of its key', 'a:\n- b\n'],
  ['an over-indented line', 'a: 1\n    b: 2\n'],
  ['an indented first line', '  a: 1\n'],
  ['a top-level sequence', '- a\n'],
  ['a byte order mark', '\uFEFFa: 1\n'],
  ['a __proto__ key', '__proto__: 1\n'],
];
for (const [label, text] of UNSUPPORTED) {
  test(`the reader throws on ${label}`, () => {
    assert.throws(() => parseWorkflowYaml(text), (error) => error instanceof WorkflowYamlError && /workflow yaml/.test(error.message));
  });
}

test('an error names the line of the unsupported construct', () => {
  assert.throws(() => parseWorkflowYaml('a: 1\nb:\n  c: &x 2\n'), (error) => error.line === 3 && /line 3/.test(error.message));
});

test('the real workflow parses into the jobs the contract tests read', () => {
  const workflow = parseWorkflowYaml(WORKFLOW);
  assert.deepEqual(Object.keys(workflow.jobs), ['ui-presentation', 'ui-sessions', 'ui-study', 'windows-publisher', 'test', 'linux-suite', 'windows', 'windows-suite']);
  assert.deepEqual(workflow.jobs.test.strategy.matrix.partition, ['services', 'loops', 'mixed', 'mixed-b', 'rest']);
  assert.equal(workflow.jobs.windows.steps.at(-1).with.overwrite, 'true');
});

// The reader must not drop content it does not understand: put each unsupported construct at several
// places of the real workflow and it has to throw every time instead of skipping the line.
test('an unsupported construct anywhere in the real workflow makes the reader throw', () => {
  const lines = WORKFLOW.split('\n');
  const keyLines = lines.map((line, index) => ({ line, index })).filter(({ line }) => /^\s+[a-z-]+: \S/.test(line) && !/: \|/.test(line));
  assert.ok(keyLines.length > 60, `only ${keyLines.length} key lines`);
  let mutated = 0;
  for (const { line, index } of keyLines.filter((_, n) => n % 7 === 0)) {
    for (const [from, to] of [[/: (\S)/, ': &anchor $1'], [/: (\S)/, ': !tag $1'], [/: (\S)/, ': *alias $1'], [/: (\S)/, ': [$1]']]) {
      const copy = [...lines];
      copy[index] = line.replace(from, to);
      assert.throws(() => parseWorkflowYaml(copy.join('\n')), WorkflowYamlError, copy[index]);
      mutated += 1;
    }
  }
  assert.ok(mutated >= 40, `only ${mutated} mutations tried`);
  // A second copy of any key at its own level is a duplicate key.
  const copy = [...lines];
  copy.splice(keyLines[3].index + 1, 0, keyLines[3].line);
  assert.throws(() => parseWorkflowYaml(copy.join('\n')), WorkflowYamlError);
});

test('a non-breaking or other Unicode space and any tab are refused: YAML does not read them the way JS trim() does', () => {
  for (const ch of ['\u00A0', '\u1680', '\u2000', '\u200A', '\u200B', '\u202F', '\u205F', '\u3000', '\uFEFF', '\t']) {
    assert.throws(() => parseWorkflowYaml(`a: x\n  ${ch}# note || true\n`), WorkflowYamlError, JSON.stringify(ch));
    assert.throws(() => parseWorkflowYaml(`a:\n  - key:${ch}value\n`), WorkflowYamlError, JSON.stringify(ch));
    assert.throws(() => parseWorkflowYaml(`a: x${ch}# c\n`), WorkflowYamlError, JSON.stringify(ch));
  }
  assert.deepEqual(parseWorkflowYaml('a: x # c\n'), { a: 'x' });
});

test('a blank line before a literal block\'s content may not be indented more than the content', () => {
  assert.throws(() => parseWorkflowYaml('k: |\n          \n    run\n'), /indented more than the content/);
  assert.deepEqual(parseWorkflowYaml('k: |\n  \n  run\n'), { k: '\nrun\n' });
  assert.deepEqual(parseWorkflowYaml('k: |\n\n  run\n'), { k: '\nrun\n' });
});
