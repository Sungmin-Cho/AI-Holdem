// #408: a reader for the small YAML subset .github/workflows/test.yml uses, so the contract tests and
// the CI aggregate (ci-aggregate.mjs) read the workflow as a structure instead of by line and regex.
//
// It is deliberately not a YAML parser. Supported: block mappings and block sequences nested by
// space indentation, `- key: value` sequence items, plain scalars, single- and double-quoted scalars
// on one line, literal block scalars (`|` and `|-`), and `#` comments. Every scalar is returned as a
// string (`true`, `20` and `~` are not converted). Anything else throws a WorkflowYamlError that
// names the line: anchors, aliases, tags, several documents, directives, flow collections, folded or
// indented block scalars, multi-line plain or quoted scalars, complex keys, merge keys, duplicate
// keys, tabs in indentation. When the workflow starts to use one of them the contract tests must
// fail loudly, so the reader is extended on purpose and never skips what it does not understand.
// `${{ ... }}` expressions are plain text here; they are not evaluated.

export class WorkflowYamlError extends Error {
  constructor(message, line) {
    super(line ? `workflow yaml line ${line}: ${message}` : `workflow yaml: ${message}`);
    this.name = 'WorkflowYamlError';
    this.line = line ?? null;
  }
}

const KEY = /^([A-Za-z0-9_][A-Za-z0-9_./ -]*?)[ ]*:(?=[ ]|$)/;
const SPECIAL_START = /^[&*!>%@`[\]{},]/;

function unquoteSingle(text, line) {
  let out = '';
  let i = 1;
  for (;;) {
    if (i >= text.length) throw new WorkflowYamlError('unterminated single-quoted scalar (multi-line quoted scalars are not supported)', line);
    if (text[i] === "'") {
      if (text[i + 1] === "'") { out += "'"; i += 2; continue; }
      break;
    }
    out += text[i];
    i += 1;
  }
  return { value: out, rest: text.slice(i + 1) };
}

function unquoteDouble(text, line) {
  let out = '';
  let i = 1;
  for (;;) {
    if (i >= text.length) throw new WorkflowYamlError('unterminated double-quoted scalar (multi-line quoted scalars are not supported)', line);
    const ch = text[i];
    if (ch === '"') break;
    if (ch === '\\') {
      const escape = { '\\': '\\', '"': '"', n: '\n', t: '\t', '/': '/' }[text[i + 1]];
      if (escape === undefined) throw new WorkflowYamlError(`unsupported escape \\${text[i + 1] ?? ''} in a double-quoted scalar`, line);
      out += escape;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return { value: out, rest: text.slice(i + 1) };
}

function parseScalar(text, line) {
  const first = text[0];
  if (first === "'" || first === '"') {
    const { value, rest } = first === "'" ? unquoteSingle(text, line) : unquoteDouble(text, line);
    if (rest.trim() !== '' && !/^\s+#/.test(rest)) throw new WorkflowYamlError(`unexpected text after a quoted scalar: ${rest.trim()}`, line);
    return value;
  }
  if (SPECIAL_START.test(text)) {
    throw new WorkflowYamlError(`unsupported YAML at the start of a value (anchor, alias, tag, flow collection, folded scalar or reserved indicator): ${text}`, line);
  }
  if (/^[?-](?: |$)/.test(text)) throw new WorkflowYamlError(`unsupported complex key or nested sequence marker: ${text}`, line);
  // YAML's own rules, also inside `${{ ... }}`: ` #` starts a comment and `: ` cannot be in a plain scalar.
  const comment = text.search(/(?:^|\s)#/);
  const plain = (comment >= 0 ? text.slice(0, comment) : text).trimEnd();
  if (/:(?: |$)/.test(plain)) throw new WorkflowYamlError(`a plain scalar cannot contain ': ' (quote it): ${plain}`, line);
  return plain;
}

class Reader {
  constructor(text) {
    if (text.charCodeAt(0) === 0xFEFF) throw new WorkflowYamlError('byte order mark is not supported', 1);
    // YAML takes a bare CR, NEL, LS and PS as line breaks too, so a reader that splits on LF and CRLF only
    // would see one line where a real parser sees two (`name: x # note<CR>if: false`). Refuse them, and
    // any other control character, instead of guessing.
    // JS `trim()` also takes NBSP and the other Unicode spaces as blanks, which YAML reads as scalar content, and a tab
    // separates a key from its value in YAML but not here: refuse them all.
    const odd = /\r(?!\n)|[\u0000-\u0008\u0009\u000B\u000C\u000E-\u001F\u007F\u0085\u00A0\u1680\u2000-\u200B\u2028\u2029\u202F\u205F\u3000\uFEFF]/.exec(text);
    if (odd) {
      const line = text.slice(0, odd.index).split('\n').length;
      throw new WorkflowYamlError(`unsupported control, tab, line-break or Unicode space character U+${odd[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`, line);
    }
    this.lines = text.split(/\r\n|\n/);
    this.i = 0;
    this.lines.forEach((raw, index) => {
      if (/^(?:---|\.\.\.)(?:\s|$)/.test(raw)) throw new WorkflowYamlError('document markers and multiple documents are not supported', index + 1);
      if (/^%/.test(raw)) throw new WorkflowYamlError('directives are not supported', index + 1);
    });
  }

  // The next line that is neither blank nor a comment, as { no, indent, body }; not consumed.
  peek() {
    while (this.i < this.lines.length) {
      const raw = this.lines[this.i];
      const body = raw.trimStart();
      if (body === '' || body.startsWith('#')) { this.i += 1; continue; }
      return { no: this.i + 1, indent: raw.length - body.length, body: body.trimEnd() };
    }
    return null;
  }

  parseBlock(parentIndent) {
    const next = this.peek();
    if (!next || next.indent <= parentIndent) return null;
    if (next.body === '-' || next.body.startsWith('- ')) return this.parseSequence(next.indent);
    if (KEY.test(next.body)) return this.parseMapping(next.indent);
    throw new WorkflowYamlError(`expected a mapping or a sequence here (multi-line scalars are not supported): ${next.body}`, next.no);
  }

  parseMapping(indent) {
    const out = {};
    for (;;) {
      const next = this.peek();
      if (!next || next.indent < indent) break;
      if (next.indent > indent) throw new WorkflowYamlError(`unexpected indentation: ${next.body}`, next.no);
      if (next.body === '-' || next.body.startsWith('- ')) {
        throw new WorkflowYamlError('a sequence item at the indentation of its mapping key is not supported', next.no);
      }
      const match = KEY.exec(next.body);
      if (!match) throw new WorkflowYamlError(`expected "key: value": ${next.body}`, next.no);
      const key = match[1].trimEnd();
      if (key === '<<') throw new WorkflowYamlError('merge keys are not supported', next.no);
      if (key === '__proto__') throw new WorkflowYamlError('key __proto__ is not supported', next.no);
      if (Object.hasOwn(out, key)) throw new WorkflowYamlError(`duplicate key "${key}"`, next.no);
      const rest = next.body.slice(match[0].length).trim();
      this.i += 1;
      if (rest === '' || rest.startsWith('#')) out[key] = this.parseBlock(indent);
      else if (/^\|/.test(rest)) out[key] = this.parseBlockScalar(rest, indent, next.no);
      else out[key] = parseScalar(rest, next.no);
    }
    return out;
  }

  parseSequence(indent) {
    const out = [];
    for (;;) {
      const next = this.peek();
      if (!next || next.indent < indent) break;
      if (next.indent > indent) throw new WorkflowYamlError(`unexpected indentation: ${next.body}`, next.no);
      if (!(next.body === '-' || next.body.startsWith('- '))) break;
      const content = next.body.slice(1);
      const content1 = content.trimStart();
      if (content1 === '' || content1.startsWith('#')) {
        this.i += 1;
        out.push(this.parseBlock(indent));
        continue;
      }
      if (content1 === '-' || content1.startsWith('- ')) throw new WorkflowYamlError('nested sequence markers are not supported', next.no);
      if (KEY.test(content1)) {
        // `- key: value`: the item is the mapping that starts at the column of `key`.
        const column = indent + 1 + (content.length - content1.length);
        this.lines[this.i] = ' '.repeat(column) + content1;
        out.push(this.parseMapping(column));
      } else {
        this.i += 1;
        out.push(/^\|/.test(content1) ? this.parseBlockScalar(content1, indent, next.no) : parseScalar(content1, next.no));
      }
    }
    return out;
  }

  parseBlockScalar(header, parentIndent, line) {
    const match = /^\|(-?)(?:\s+#.*)?$/.exec(header);
    if (!match) throw new WorkflowYamlError(`unsupported block scalar header "${header}" (only | and |- are supported)`, line);
    const collected = [];
    let blockIndent = null;
    let leadingBlank = 0;
    while (this.i < this.lines.length) {
      const raw = this.lines[this.i];
      if (raw.trim() === '') {
        // A blank line inside the block keeps the spaces beyond the block's indentation.
        if (blockIndent === null) leadingBlank = Math.max(leadingBlank, raw.length);
        collected.push(blockIndent !== null && raw.length > blockIndent ? raw.slice(blockIndent) : '');
        this.i += 1;
        continue;
      }
      const indent = raw.length - raw.trimStart().length;
      if (blockIndent === null) {
        if (indent <= parentIndent) break;
        blockIndent = indent;
        // YAML: a leading blank line indented more than the first content line is an error.
        if (leadingBlank > blockIndent) throw new WorkflowYamlError('a blank line before the block scalar content is indented more than the content', this.i);
      }
      if (indent < blockIndent) break;
      collected.push(raw.slice(blockIndent));
      this.i += 1;
    }
    while (collected.length && collected[collected.length - 1] === '') collected.pop();
    // Blank lines after the content belong to whatever follows; keep the cursor after them.
    if (!collected.length) return '';
    return collected.join('\n') + (match[1] === '-' ? '' : '\n');
  }
}

export function parseWorkflowYaml(text) {
  if (typeof text !== 'string') throw new WorkflowYamlError('input is not a string');
  const reader = new Reader(text);
  const first = reader.peek();
  if (!first) return {};
  if (first.indent !== 0) throw new WorkflowYamlError('the document must start at column 0', first.no);
  const root = reader.parseBlock(-1);
  const extra = reader.peek();
  if (extra) throw new WorkflowYamlError(`unexpected content after the document: ${extra.body}`, extra.no);
  if (root === null || typeof root !== 'object' || Array.isArray(root)) throw new WorkflowYamlError('the document must be a mapping', first.no);
  return root;
}
