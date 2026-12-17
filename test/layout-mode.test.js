import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { COMPACT_QUERY, PHONE_LANDSCAPE_QUERY, PHONE_PORTRAIT_QUERY, compactLayout, onCompactChange } from '../server/public/layout-mode.js';

// table-mobile.css repeats the queries as literal @media strings; a drift would
// let the script and the stylesheet disagree about which layout is on screen.
test('the phone queries in layout-mode.js are the ones table-mobile.css uses', () => {
  const css = fs.readFileSync(new URL('../server/public/table-mobile.css', import.meta.url), 'utf8');
  const medias = [...css.matchAll(/@media ([^{]+)\{/g)].map((match) => match[1].trim());
  assert.ok(medias.includes(COMPACT_QUERY), 'the shared shell block');
  assert.ok(medias.includes(PHONE_PORTRAIT_QUERY), 'the upright block');
  assert.ok(medias.includes(PHONE_LANDSCAPE_QUERY), 'the sideways block');
  for (const query of medias.filter((query) => !/prefers-reduced-motion/.test(query))) {
    assert.ok([COMPACT_QUERY, PHONE_PORTRAIT_QUERY, PHONE_LANDSCAPE_QUERY].includes(query), `unexpected query: ${query}`);
  }
});

test('compactLayout is false without matchMedia and follows it when present', () => {
  assert.equal(compactLayout({}), false);
  assert.equal(compactLayout({ matchMedia: () => { throw new Error('blocked'); } }), false);
  const seen = [];
  const listeners = new Set();
  const list = { matches: true, addEventListener: (_type, fn) => listeners.add(fn), removeEventListener: (_type, fn) => listeners.delete(fn) };
  const win = { matchMedia: (query) => { seen.push(query); return list; } };
  assert.equal(compactLayout(win), true);
  assert.deepEqual(seen, [COMPACT_QUERY]);
  const changes = [];
  const stop = onCompactChange((compact) => changes.push(compact), win);
  list.matches = false;
  for (const fn of listeners) fn();
  assert.deepEqual(changes, [false]);
  stop();
  assert.equal(listeners.size, 0);
  assert.doesNotThrow(() => onCompactChange(() => {}, {})());
});

// #429: the width where the rail no longer fits. A frame must get exactly one of the upright
// layout, the sideways rail and the desktop table, at every size a phone or a lobby iframe has.
const matches = (query, width, height) => query.split(',').some((part) => part.split(' and ').every((term) => {
  const range = /^\s*\(width < (\d+)px\)\s*$/.exec(term);
  if (range) return width < Number(range[1]);
  const [, name, value] = /^\s*\(([a-z-]+):\s*(\d+|portrait|landscape)(?:px)?\)\s*$/.exec(term) ?? [];
  const number = Number(value);
  switch (name) {
    case 'max-width': return width <= number;
    case 'min-width': return width >= number;
    case 'max-height': return height <= number;
    case 'min-height': return height >= number;
    case 'orientation': return (value === 'portrait') === (height >= width);
    default: throw new Error(`unknown media feature in: ${term}`);
  }
}));
// Written from the rule, not from the strings above: the rail where a phone is held sideways and
// has room for it, the upright layout where it is narrow or upright, the desktop table otherwise.
const expectedLayout = (width, height) => {
  if (width > height && height <= 500 && width >= 440 && width <= 1023) return 'L';
  if (width < 440 || (width <= 600 && (height >= width || height >= 501))) return 'P';
  return 'D';
};

test('every frame size from 300x240 to 1100x900 (half pixels in the width) gets exactly one of the upright, sideways and desktop layouts', () => {
  const wrong = [];
  for (let width = 300; width <= 1100; width += 0.5) {
    for (let height = 240; height <= 900; height++) {
      const portrait = matches(PHONE_PORTRAIT_QUERY, width, height), landscape = matches(PHONE_LANDSCAPE_QUERY, width, height);
      const got = portrait && landscape ? 'both' : portrait ? 'P' : landscape ? 'L' : 'D';
      if (got !== expectedLayout(width, height)) wrong.push(`${width}x${height}: ${got}`);
      if (matches(COMPACT_QUERY, width, height) !== (got === 'P' || got === 'L')) wrong.push(`${width}x${height}: compact`);
    }
  }
  assert.deepEqual(wrong.slice(0, 10), []);
});

test('a phone held sideways keeps the rail and a narrow frame gets the upright layout', () => {
  for (const [width, height] of [[568, 320], [667, 375], [844, 390], [926, 428], [440, 320], [470, 460]]) assert.equal(expectedLayout(width, height), 'L', `${width}x${height}`);
  for (const [width, height] of [[320, 240], [360, 240], [439, 320], [439, 500], [390, 667]]) assert.equal(expectedLayout(width, height), 'P', `${width}x${height}`);
  assert.ok(matches(PHONE_LANDSCAPE_QUERY, 568, 320) && !matches(PHONE_PORTRAIT_QUERY, 568, 320));
  assert.ok(matches(PHONE_PORTRAIT_QUERY, 320, 240) && !matches(PHONE_LANDSCAPE_QUERY, 320, 240));
});

test('each phone block of the stylesheets uses the query of its own layout', () => {
  const queries = (name) => [...fs.readFileSync(new URL(`../server/public/${name}`, import.meta.url), 'utf8').matchAll(/@media ([^{]+)\{/g)]
    .map((match) => match[1].trim()).filter((query) => !/prefers-reduced-motion/.test(query));
  // table-mobile.css: the shared shell, the upright block, the sideways block, the fallback list that both share.
  assert.deepEqual(queries('table-mobile.css'), [COMPACT_QUERY, PHONE_PORTRAIT_QUERY, PHONE_LANDSCAPE_QUERY, COMPACT_QUERY]);
  // join.css: the pause note beside the rail is the sideways phone's alone.
  assert.deepEqual(queries('join.css').filter((query) => /orientation|width < /.test(query)), [PHONE_LANDSCAPE_QUERY]);
});

// #429: a game page lower than its header, table and result bar together scrolls, for every game.
test('the game page scrolls on a low screen and the frame keeps its own minimum', () => {
  const css = fs.readFileSync(new URL('../server/public/lobby.css', import.meta.url), 'utf8');
  const rule = (selector) => css.match(new RegExp(`^${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`, 'm'))?.[1] ?? '';
  assert.match(rule('body.has-game'), /overflow: hidden auto;/);
  assert.match(rule('body.has-game #game'), /min-height: auto;/);
  assert.match(rule('body.has-game #game iframe'), /min-height: 240px;/);
  assert.doesNotMatch(css, /shell-ante[^{]*\{[^}]*(overflow(-[xy])?|min-height)\s*:/, 'no ante-only copy of the scroll rule');
});
