// #407, #408: what a workflow job really expands to. The aggregate (ci-aggregate.mjs) takes the legs it
// waits for from here and the contract tests assert on the same expansion, so there is one list of
// legs: the workflow's own matrix. Only what test.yml uses is supported; anything else throws
// instead of guessing (an expression-valued matrix, a name expression other than a matrix value).
import { parseWorkflowYaml } from './workflow-yaml.mjs';

export class WorkflowMatrixError extends Error {
  constructor(message) {
    super(`workflow matrix: ${message}`);
    this.name = 'WorkflowMatrixError';
  }
}

export function loadWorkflow(text) {
  return parseWorkflowYaml(text);
}

// A matrix value is taken as the text it is. An expression in one (`${{ vars.X }}`) would be evaluated by
// Actions to something else, so it is refused rather than compared as text.
// A YAML scalar that is not a string (a boolean, a number, null) would be typed by Actions and compared by its
// number or boolean value; this reader keeps text only, so a matrix value that looks like one is refused.
const TYPED_SCALAR = /^(?:|~|null|true|false|[-+]?(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][-+]?\d+)?|0x[0-9a-fA-F]+|0o[0-7]+|[-+]?\.(?:inf|nan))$/i;
const isScalar = (value) => typeof value === 'string' && !value.includes('${{') && !TYPED_SCALAR.test(value);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function scalarEntries(entry, where) {
  if (!isObject(entry)) throw new WorkflowMatrixError(`${where} must be a mapping of keys to values`);
  for (const [key, value] of Object.entries(entry)) {
    if (!new RegExp(`^${NAME}$`).test(key)) throw new WorkflowMatrixError(`${where}: "${key}" is not a property name Actions accepts`);
    if (!isScalar(value)) throw new WorkflowMatrixError(`${where}: value of "${key}" must be a plain value without an expression or a typed (number, boolean, null) value`);
  }
  return Object.entries(entry);
}

// GitHub's expansion: the cartesian product of the plain keys, minus every combination an `exclude`
// entry matches, then each `include` entry added to the combinations it does not contradict (or kept
// as a combination of its own when it matches none). An include never overwrites an original key.
export function expandMatrix(strategy) {
  if (strategy === undefined || strategy === null) return [{}];
  if (!isObject(strategy)) throw new WorkflowMatrixError('strategy must be a mapping');
  const { matrix } = strategy;
  if (matrix === undefined || matrix === null) return [{}];
  if (!isObject(matrix)) throw new WorkflowMatrixError('matrix must be a mapping (an expression-valued matrix is not supported)');
  const { include = [], exclude = [], ...axes } = matrix;
  const keys = Object.keys(axes);
  for (const key of keys) {
    if (!new RegExp(`^${NAME}$`).test(key)) throw new WorkflowMatrixError(`axis name "${key}" is not a property name Actions accepts`);
    if (!Array.isArray(axes[key]) || !axes[key].length || !axes[key].every(isScalar)) {
      throw new WorkflowMatrixError(`axis "${key}" must be a non-empty list of plain values without an expression or a typed (number, boolean, null) value (an expression-valued axis is not supported)`);
    }
  }
  if (!Array.isArray(include) || !Array.isArray(exclude)) throw new WorkflowMatrixError('include and exclude must be lists');
  let combos = keys.length ? [{}] : [];
  for (const key of keys) combos = combos.flatMap((combo) => axes[key].map((value) => ({ ...combo, [key]: value })));
  for (const [index, entry] of exclude.entries()) {
    const pairs = scalarEntries(entry, `exclude[${index}]`);
    combos = combos.filter((combo) => !pairs.every(([key, value]) => combo[key] === value));
  }
  const original = combos.map((combo) => ({ ...combo }));
  const extra = [];
  for (const [index, entry] of include.entries()) {
    const pairs = scalarEntries(entry, `include[${index}]`);
    const originals = pairs.filter(([key]) => keys.includes(key));
    const matching = combos.filter((combo, at) => originals.every(([key, value]) => original[at][key] === value));
    if (matching.length) {
      for (const combo of matching) for (const [key, value] of pairs) if (!keys.includes(key)) combo[key] = value;
    } else {
      extra.push(Object.fromEntries(pairs));
    }
  }
  return [...combos, ...extra];
}

// Actions property names start with a letter or an underscore.
const NAME = '[A-Za-z_][A-Za-z0-9_-]*';
const MATRIX_REFERENCE = new RegExp(`\\$\\{\\{\\s*matrix\\.(${NAME})\\s*\\}\\}`, 'g');

// Replaces `${{ matrix.<key> }}`; any other expression, or a key the combination does not define, throws.
export function substituteMatrix(template, combo, where = 'template') {
  if (typeof template !== 'string') throw new WorkflowMatrixError(`${where} must be a string`);
  const out = template.replace(MATRIX_REFERENCE, (_, key) => {
    if (!Object.hasOwn(combo, key)) throw new WorkflowMatrixError(`${where} uses matrix.${key}, which the matrix does not define`);
    return combo[key];
  });
  if (out.includes('${{')) throw new WorkflowMatrixError(`${where} uses an expression other than \${{ matrix.<key> }}: ${template}`);
  return out;
}

// The legs of a job: [{ name, combo }], one per expanded combination, named as GitHub names them.
export function jobLegs(workflow, jobId) {
  const job = workflow?.jobs?.[jobId];
  if (!isObject(job)) throw new WorkflowMatrixError(`job "${jobId}" is not in the workflow`);
  const combos = expandMatrix(job.strategy);
  if (!combos.length) throw new WorkflowMatrixError(`job "${jobId}" expands to no legs`);
  const legs = combos.map((combo) => {
    if (job.name === undefined) {
      if (Object.keys(combo).length) throw new WorkflowMatrixError(`job "${jobId}" has a matrix but no name (its default name is not supported)`);
      return { name: jobId, combo };
    }
    return { name: substituteMatrix(job.name, combo, `job "${jobId}" name`), combo };
  });
  const seen = new Set();
  for (const { name } of legs) {
    if (seen.has(name)) throw new WorkflowMatrixError(`job "${jobId}" has two legs named "${name}"`);
    seen.add(name);
  }
  return legs;
}

// A step or job `if:` for one combination. Supported: absent, always(), success(), true, false and
// `matrix.<key> ==|!= '<value>'`, optionally inside `${{ }}`. Anything else throws.
export function evaluateCondition(condition, combo) {
  if (condition === undefined) return true;
  if (typeof condition !== 'string') throw new WorkflowMatrixError(`unsupported condition (not a string): ${JSON.stringify(condition)}`);
  const text = condition.trim().replace(/^\$\{\{\s*(.*?)\s*\}\}$/, '$1');
  if (text === 'always()' || text === 'success()' || text === 'true') return true;
  if (text === 'false') return false;
  if (text.includes('${{')) throw new WorkflowMatrixError(`unsupported condition (an expression inside a condition): ${condition}`);
  const match = new RegExp(`^matrix\\.(${NAME})\\s*(==|!=)\\s*'([^']*)'$`).exec(text);
  if (match) {
    if (!Object.hasOwn(combo, match[1])) throw new WorkflowMatrixError(`condition uses matrix.${match[1]}, which the matrix does not define: ${condition}`);
    // Actions compares strings without regard to case.
    return (combo[match[1]].toLowerCase() === match[3].toLowerCase()) === (match[2] === '==');
  }
  throw new WorkflowMatrixError(`unsupported condition: ${condition}`);
}

// The steps of a job that run for one combination, in order.
export function legSteps(job, combo) {
  if (!Array.isArray(job?.steps)) throw new WorkflowMatrixError('job has no steps list');
  return job.steps.filter((step) => evaluateCondition(step.if, combo));
}
