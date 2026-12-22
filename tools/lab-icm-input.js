// The request of a large-field ICM or game-simulation route as the child gets it: a plain object made by reading the
// parsed body field by field (design 15.5). Nothing of the body's own objects reaches the pure modules; what the
// modules mean by the values (limits, ranges) is theirs to say. The drill server checked only shapes and sizes.
const coded = (code, message) => Object.assign(new Error(message), { code });
const invalid = (message) => coded('LAB_ICM_INVALID', message);

const real = (value, what) => { if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid(`${what} must be a finite number`); return value; };
const whole = (value, what) => { if (!Number.isSafeInteger(value)) throw invalid(`${what} must be a whole number`); return value; };
const list = (value, what, max, item) => {
  if (!Array.isArray(value) || value.length > max) throw invalid(`${what} must be a list of at most ${max}`);
  const out = new Array(value.length);
  for (let i = 0; i < value.length; i += 1) out[i] = item(value[i], `${what}[${i}]`);
  return out;
};
const text = (value, what, max) => { if (typeof value !== 'string' || value.length > max) throw invalid(`${what} must be text of at most ${max} characters`); return value; };
const object = (value, what) => { if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${what} must be an object`); return value; };

/** `{ kind: 'field' | 'models', request }` of a POST /api/lab/field-icm body. */
export function fieldRequest(body) {
  const b = object(body, 'the request');
  const table = object(b.table, 'table');
  const request = {
    players: whole(b.players, 'players'),
    totalChips: real(b.totalChips, 'totalChips'),
    table: { stacks: list(table.stacks, 'table.stacks', 9, real), hero: whole(table.hero, 'table.hero') },
    prizes: list(b.prizes, 'prizes', 10000, real),
  };
  if (b.samples !== undefined) request.samples = whole(b.samples, 'samples');
  if (b.seed !== undefined) request.seed = whole(b.seed, 'seed');
  // `field` is meaningful only for one model; a range asks the two models itself.
  const models = b.models === undefined ? (b.field === undefined ? 'range' : 'one') : b.models;
  if (models !== 'range' && models !== 'one') throw invalid('models must be "range" or "one"');
  if (models === 'range' && b.field !== undefined) throw invalid('a range of models chooses its own field models; leave field out or ask for one model');
  if (b.field !== undefined) {
    const f = object(b.field, 'field');
    const field = { model: text(f.model, 'field.model', 16) };
    if (f.cv !== undefined) field.cv = real(f.cv, 'field.cv');
    if (f.bands !== undefined) field.bands = whole(f.bands, 'field.bands');
    if (f.groups !== undefined) field.groups = list(f.groups, 'field.groups', 16, (g, what) => { const o = object(g, what); return { count: whole(o.count, `${what}.count`), stack: real(o.stack, `${what}.stack`) }; });
    request.field = field;
  }
  return { kind: models === 'range' ? 'models' : 'field', request };
}

/** `{ kind: 'fgs' | 'fgsDecision', request }` of a POST /api/lab/fgs body (the pair table is the child's own). */
export function fgsRequest(body) {
  const b = object(body, 'the request');
  const request = {
    stacks: list(b.stacks, 'stacks', 9, real),
    prizes: list(b.prizes, 'prizes', 9, real),
    blinds: list(b.blinds, 'blinds', 64, (level, what) => { const o = object(level, what); return { sb: real(o.sb, `${what}.sb`), bb: real(o.bb, `${what}.bb`), ante: real(o.ante, `${what}.ante`) }; }),
    button: whole(b.button, 'button'),
    depth: whole(b.depth, 'depth'),
  };
  if (b.samples !== undefined) request.samples = whole(b.samples, 'samples');
  if (b.maxSolves !== undefined) request.maxSolves = whole(b.maxSolves, 'maxSolves');
  if (b.seed !== undefined) request.seed = whole(b.seed, 'seed');
  if (b.decision !== undefined) {
    const d = object(b.decision, 'decision');
    request.hero = whole(d.hero, 'decision.hero');
    request.hand = text(d.hand, 'decision.hand', 8);
    request.history = text(d.history, 'decision.history', 16);
  }
  return { kind: b.decision === undefined ? 'fgs' : 'fgsDecision', request };
}
