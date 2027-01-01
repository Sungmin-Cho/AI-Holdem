// #397: a page for a test that runs a whole page module (server/public/app.js), not parts of it with stubs
// in place of the rest. The page's own markup is read into a small DOM, and the globals the module meets
// are put on globalThis for the length of the page.
//
// What it models is what the table's code asks of a browser: the tree, the attributes the properties
// reflect (`hidden`, `disabled`, `dataset`, …), selectors, events that bubble, focus, a range input that
// keeps its value within its ends and on its step, timers on the case's clock. It has no layout and no
// CSS: a node is "rendered" unless `hidden` (or a closed <details>) takes it away, and every size is 0.
// What it does not know it refuses: an unknown selector, tag or entity throws, so a test cannot pass on a
// lookup that silently found nothing.
import { strict as assert } from 'node:assert';

const VOID = new Set(['meta', 'link', 'input', 'br', 'hr', 'img', 'source']);
const RAW = new Set(['script', 'style', 'title']);
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' };
const decode = (text) => text.replace(/&(#?\w+);/g, (whole, name) => {
  if (!(name in ENTITIES)) throw new Error(`page-dom: the entity ${whole}`);
  return ENTITIES[name];
});
const camel = (name) => name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
const kebab = (name) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

// One compound selector: tag, #id, .class, [attribute], [attribute="value"], :not(compound), :checked, :disabled.
function compound(source) {
  const tests = [];
  let rest = source;
  const take = (pattern) => { const match = pattern.exec(rest); if (match) rest = rest.slice(match[0].length); return match; };
  const tag = take(/^[a-z][\w-]*/i);
  if (tag) tests.push((node) => node.localName === tag[0]);
  while (rest) {
    let match;
    if ((match = take(/^#([\w-]+)/))) { const [, id] = match; tests.push((node) => node.id === id); }
    else if ((match = take(/^\.([\w-]+)/))) { const [, name] = match; tests.push((node) => node.classList.contains(name)); }
    else if ((match = take(/^\[([\w-]+)(?:="([^"]*)")?\]/))) {
      const [, name, value] = match;
      tests.push((node) => node.hasAttribute(name) && (value === undefined || node.getAttribute(name) === value));
    } else if ((match = take(/^:not\(([^()]+)\)/))) { const inner = compound(match[1]); tests.push((node) => !inner(node)); }
    else if ((match = take(/^:(checked|disabled)/))) { const [, state] = match; tests.push((node) => node[state] === true); }
    else throw new Error(`page-dom: the selector ${source}`);
  }
  if (!tests.length) throw new Error(`page-dom: the selector ${source}`);
  return (node) => tests.every((test) => test(node));
}
const selectors = new Map();
function selector(source) {
  let match = selectors.get(source);
  if (!match) {
    // Alternatives, each a compound or compounds under one another (the descendant combinator).
    const alternatives = source.split(/,(?![^[]*\])/).map((part) => part.trim().split(/\s+(?![^[]*\])/).map(compound));
    match = (node) => alternatives.some((chain) => {
      if (!chain.at(-1)(node)) return false;
      let at = node.parentNode;
      for (let index = chain.length - 2; index >= 0; index -= 1) {
        while (at && !(at.nodeType === 1 && chain[index](at))) at = at.parentNode;
        if (!at) return false;
        at = at.parentNode;
      }
      return true;
    });
    selectors.set(source, match);
  }
  return match;
}

// Like a browser's NodeList: indexable and iterable, with no array methods but forEach.
class PageNodeList {
  constructor(nodes) { nodes.forEach((node, index) => { this[index] = node; }); this.length = nodes.length; Object.freeze(this); }
  item(index) { return this[index] ?? null; }
  forEach(callback) { for (let index = 0; index < this.length; index += 1) callback(this[index], index, this); }
  *[Symbol.iterator]() { for (let index = 0; index < this.length; index += 1) yield this[index]; }
}

export class PageEvent {
  constructor(type, { bubbles = false, cancelable = false, ...fields } = {}) {
    Object.assign(this, { type, bubbles, cancelable, defaultPrevented: false, target: null, currentTarget: null, stopped: false }, fields);
  }
  preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
  stopPropagation() { this.stopped = true; }
}

class PageTarget {
  #listeners = new Map();
  addEventListener(type, handler, options = {}) {
    const { once = false, signal, ...rest } = typeof options === 'boolean' ? { capture: options } : options;
    for (const [key, value] of Object.entries(rest)) if (value && key !== 'passive') throw new Error(`page-dom: a listener's option ${key}`);
    const rows = this.#listeners.get(type) ?? [];
    if (rows.some((row) => row.handler === handler)) return;
    rows.push({ handler, once });
    this.#listeners.set(type, rows);
    signal?.addEventListener('abort', () => this.removeEventListener(type, handler), { once: true });
  }
  removeEventListener(type, handler) { this.#listeners.set(type, (this.#listeners.get(type) ?? []).filter((row) => row.handler !== handler)); }
  hears(event) {
    event.currentTarget = this;
    for (const { handler, once } of [...(this.#listeners.get(event.type) ?? [])]) {
      if (once) this.removeEventListener(event.type, handler);
      if (typeof handler === 'function') handler.call(this, event); else handler.handleEvent(event);
    }
    const own = this[`on${event.type}`];
    if (typeof own === 'function') own.call(this, event);
  }
  dispatchEvent(event) { event.target ??= this; this.hears(event); return !event.defaultPrevented; }
}

class PageNode extends PageTarget {
  constructor(doc) { super(); this.ownerDocument = doc; this.parentNode = null; }
  get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
  get isConnected() { for (let at = this; at; at = at.parentNode) if (at === this.ownerDocument) return true; return false; }
  remove() { this.parentNode?.removeChild(this); }
  after(...nodes) { const { parentNode } = this; parentNode.insertBefore(this.ownerDocument.createFragment(nodes), this.nextSibling); }
  get nextSibling() { const row = this.parentNode?.childNodes ?? []; return row[row.indexOf(this) + 1] ?? null; }
}
class PageText extends PageNode {
  constructor(doc, data) { super(doc); this.data = String(data); }
  get nodeType() { return 3; }
  get textContent() { return this.data; }
  set textContent(value) { this.data = String(value); }
  get nodeValue() { return this.data; }
  set nodeValue(value) { this.data = String(value); }
}
class PageParent extends PageNode {
  childNodes = [];
  get children() { return this.childNodes.filter((node) => node.nodeType === 1); }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  get firstElementChild() { return this.children[0] ?? null; }
  get lastElementChild() { return this.children.at(-1) ?? null; }
  insertBefore(node, anchor) {
    const at = anchor === null ? this.childNodes.length : this.childNodes.indexOf(anchor);
    assert.ok(at >= 0, 'page-dom: insertBefore a node that is not a child');
    const nodes = node instanceof PageFragment ? node.childNodes.slice() : [node];
    for (const child of nodes) {
      assert.ok(child !== this && !child.contains?.(this), 'page-dom: a node put inside itself');
      child.parentNode?.removeChild(child);
    }
    this.childNodes.splice(anchor === null ? this.childNodes.length : this.childNodes.indexOf(anchor), 0, ...nodes);
    for (const child of nodes) child.parentNode = this;
    return node;
  }
  append(...nodes) { this.insertBefore(this.ownerDocument.createFragment(nodes), null); }
  prepend(...nodes) { this.insertBefore(this.ownerDocument.createFragment(nodes), this.firstChild); }
  removeChild(child) {
    const at = this.childNodes.indexOf(child);
    assert.ok(at >= 0, 'page-dom: removeChild a node that is not a child');
    // Removing the node that has the focus leaves the focus on the body.
    if (child.contains?.(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = this.ownerDocument.body;
    this.childNodes.splice(at, 1);
    child.parentNode = null;
    return child;
  }
  replaceChildren(...nodes) { const fragment = this.ownerDocument.createFragment(nodes); for (const child of this.childNodes.slice()) this.removeChild(child); this.insertBefore(fragment, null); }
  contains(node) { for (let at = node; at; at = at.parentNode) if (at === this) return true; return false; }
  *walk() { for (const child of this.childNodes) if (child.nodeType === 1) { yield child; yield* child.walk(); } }
  querySelectorAll(source) { const match = selector(source); return new PageNodeList([...this.walk()].filter(match)); }
  querySelector(source) { const match = selector(source); for (const node of this.walk()) if (match(node)) return node; return null; }
  get textContent() { return this.childNodes.map((child) => child.textContent).join(''); }
  set textContent(value) { this.replaceChildren(...(value === null || value === undefined || value === '' ? [] : [String(value)])); }
}
class PageFragment extends PageParent { get nodeType() { return 11; } }

const reflected = (Type, strings, flags) => {
  for (const [property, attribute] of Object.entries(strings)) Object.defineProperty(Type.prototype, property, {
    get() { return this.getAttribute(attribute) ?? ''; }, set(value) { this.setAttribute(attribute, value); } });
  for (const flag of flags) Object.defineProperty(Type.prototype, flag, {
    get() { return this.hasAttribute(flag); }, set(value) { if (value) this.setAttribute(flag, ''); else this.removeAttribute(flag); } });
};
const HTML_NS = 'http://www.w3.org/1999/xhtml', SVG_NS = 'http://www.w3.org/2000/svg';
class PageElement extends PageParent {
  #attributes = new Map();
  // An element made by createElement is an HTML one, which no browser draws as SVG, whatever its name.
  constructor(doc, localName, namespaceURI = HTML_NS) {
    super(doc);
    this.namespaceURI = namespaceURI;
    this.localName = localName;
    this.tagName = localName.toUpperCase();
    const names = () => new Set(this.className.split(/\s+/).filter(Boolean));
    const write = (set) => { this.className = [...set].join(' '); };
    this.classList = {
      contains: (name) => names().has(name),
      add: (...list) => { const set = names(); for (const name of list) set.add(name); write(set); },
      remove: (...list) => { const set = names(); for (const name of list) set.delete(name); write(set); },
      toggle: (name, force) => { const on = force === undefined ? !names().has(name) : Boolean(force); this.classList[on ? 'add' : 'remove'](name); return on; },
    };
    this.dataset = new Proxy({}, {
      get: (_, name) => (typeof name === 'string' ? this.getAttribute(`data-${kebab(name)}`) ?? undefined : undefined),
      set: (_, name, value) => { this.setAttribute(`data-${kebab(name)}`, value); return true; },
      has: (_, name) => this.hasAttribute(`data-${kebab(name)}`),
      deleteProperty: (_, name) => { this.removeAttribute(`data-${kebab(name)}`); return true; },
      ownKeys: () => [...this.#attributes.keys()].filter((name) => name.startsWith('data-')).map((name) => camel(name.slice(5))),
      getOwnPropertyDescriptor: (_, name) => ({ value: this.dataset[name], enumerable: true, configurable: true, writable: true }),
    });
    const style = {};
    this.style = Object.defineProperties(style, Object.fromEntries(Object.entries({
      setProperty: (name, value) => { style[name] = String(value); },
      removeProperty: (name) => { delete style[name]; },
      getPropertyValue: (name) => style[name] ?? '',
    }).map(([name, value]) => [name, { value, enumerable: false }])));
    this.scrollTop = 0; this.scrollHeight = 0; this.clientHeight = 0; this.offsetTop = 0; this.offsetHeight = 0;
  }
  get nodeType() { return 1; }
  getAttribute(name) { return this.#attributes.get(name) ?? null; }
  setAttribute(name, value) { this.#attributes.set(name, String(value)); }
  hasAttribute(name) { return this.#attributes.has(name); }
  removeAttribute(name) { this.#attributes.delete(name); }
  get attributes() { return [...this.#attributes].map(([name, value]) => ({ name, value })); }
  get tabIndex() { return Number(this.getAttribute('tabindex') ?? (['button', 'input', 'select', 'a', 'summary'].includes(this.localName) ? 0 : -1)); }
  set tabIndex(value) { this.setAttribute('tabindex', value); }
  matches(source) { return selector(source)(this); }
  closest(source) { for (let at = this; at?.nodeType === 1; at = at.parentNode) if (at.matches(source)) return at; return null; }
  set innerHTML(html) { this.replaceChildren(); read(this.ownerDocument, this, html); }
  // In the page's rendering: connected, with no `hidden` (or closed <details>) above it. There is no CSS here.
  get rendered() {
    if (!this.isConnected) return false;
    for (let at = this; at?.nodeType === 1; at = at.parentNode) {
      if (at.hidden) return false;
      if (at.parentNode?.localName === 'details' && !at.parentNode.open && at.localName !== 'summary') return false;
    }
    return true;
  }
  getClientRects() { return this.rendered ? [this.getBoundingClientRect()] : []; }
  getBoundingClientRect() { return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  scrollIntoView() {}
  focus() {
    const { ownerDocument: doc } = this, from = doc.activeElement;
    if (from === this || !this.rendered || this.disabled || this.closest('[inert]')) return;
    doc.activeElement = doc.body;
    if (from !== doc.body) from.dispatchEvent(new PageEvent('blur'));
    doc.activeElement = this;
    this.dispatchEvent(new PageEvent('focus'));
  }
  blur() { const { ownerDocument: doc } = this; if (doc.activeElement !== this) return; doc.activeElement = doc.body; this.dispatchEvent(new PageEvent('blur')); }
  // Up the tree to the document and the window, as a browser's event goes when it bubbles.
  dispatchEvent(event) {
    event.target ??= this;
    for (let at = this; at; at = at === this.ownerDocument ? this.ownerDocument.defaultView : at.parentNode) {
      at.hears(event);
      if (!event.bubbles || event.stopped) break;
    }
    return !event.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    const go = this.dispatchEvent(new PageEvent('click', { bubbles: true, cancelable: true }));
    // A details element's summary opens or shuts it when activated (HTML, "the summary element").
    const details = this.parentNode;
    if (go && this.localName === 'summary' && details?.localName === 'details' && [...details.children].find(({ localName }) => localName === 'summary') === this) {
      details.open = !details.open;
      details.dispatchEvent(new PageEvent('toggle'));
    }
  }
}
reflected(PageElement, { id: 'id', className: 'class', title: 'title', type: 'type', href: 'href', rel: 'rel', scope: 'scope', min: 'min', max: 'max', step: 'step', name: 'name', htmlFor: 'for' },
  ['hidden', 'disabled', 'open', 'inert', 'checked']);

class PageField extends PageElement {
  #value = null;
  // The selected text as [start, end]; null is a caret after the last character, where setting the value puts it.
  #selection = null;
  get value() { return this.#value ?? this.#clean(this.getAttribute('value') ?? ''); }
  set value(value) { this.#value = this.#clean(String(value)); this.#selection = null; }
  get selectionStart() { return this.#selection?.[0] ?? this.value.length; }
  get selectionEnd() { return this.#selection?.[1] ?? this.value.length; }
  setSelectionRange(start, end) { this.#selection = [start, end]; }
  select() { this.#selection = [0, this.value.length]; }
  // A range input holds a number within its ends and on its step (HTML, "value sanitization algorithm").
  #clean(value) {
    if (this.type !== 'range') return value;
    const min = Number(this.min || 0), max = Math.max(min, Number(this.max || 100)), step = Number(this.step || 1);
    const number = value.trim() === '' || !Number.isFinite(Number(value)) ? min + (max - min) / 2 : Number(value);
    const held = Math.min(Math.max(number, min), max), on = min + Math.round((held - min) / step) * step;
    return String(on > max ? on - step : on);
  }
}
class PageOption extends PageElement {
  get value() { return this.getAttribute('value') ?? this.textContent; }
  set value(value) { this.setAttribute('value', value); }
}
class PageSelect extends PageElement {
  #value = null;
  get options() { return [...this.walk()].filter((node) => node.localName === 'option'); }
  get value() { return this.#value ?? (this.options.find((node) => node.hasAttribute('selected')) ?? this.options[0])?.value ?? ''; }
  set value(value) { this.#value = this.options.some((node) => node.value === String(value)) ? String(value) : ''; }
}
class PageDialog extends PageElement {
  showModal() { this.open = true; }
  close() { if (!this.open) return; this.open = false; this.dispatchEvent(new PageEvent('close')); }
}
class PageTable extends PageElement {
  get tHead() { return this.children.find(({ localName }) => localName === 'thead') ?? null; }
  get tBodies() { return new PageNodeList(this.children.filter(({ localName }) => localName === 'tbody')); }
}
const TYPES = { input: PageField, textarea: PageField, option: PageOption, select: PageSelect, dialog: PageDialog, table: PageTable };

class PageDocument extends PageParent {
  constructor() { super(null); this.ownerDocument = this; this.hidden = false; this.visibilityState = 'visible'; this.activeElement = null; this.defaultView = null; }
  get nodeType() { return 9; }
  createElement(tag) { return new (TYPES[tag] ?? PageElement)(this, tag); }
  createElementNS(namespace, tag) { assert.equal(namespace, SVG_NS); return new PageElement(this, tag, SVG_NS); }
  createTextNode(data) { return new PageText(this, data); }
  createFragment(nodes) {
    const fragment = new PageFragment(this);
    for (const node of nodes) fragment.insertBefore(node instanceof PageNode ? node : new PageText(this, node), null);
    return fragment;
  }
  getElementById(id) { for (const node of this.walk()) if (node.id === id) return node; return null; }
  get documentElement() { return this.children.find(({ localName }) => localName === 'html'); }
  get body() { return this.documentElement.children.find(({ localName }) => localName === 'body'); }
  dispatchEvent(event) { event.target ??= this; this.hears(event); if (event.bubbles && !event.stopped) this.defaultView.hears(event); return !event.defaultPrevented; }
}

// Reads markup into `parent`: every element closed by its own end tag, as the repository's pages are written.
function read(doc, parent, html) {
  const open = [parent];
  let at = 0;
  const top = () => open.at(-1);
  while (at < html.length) {
    if (html.startsWith('<!--', at)) { at = html.indexOf('-->', at) + 3; continue; }
    if (/^<!doctype/i.test(html.slice(at, at + 9))) { at = html.indexOf('>', at) + 1; continue; }
    if (html[at] !== '<') {
      const end = html.indexOf('<', at), text = html.slice(at, end < 0 ? html.length : end);
      top().append(doc.createTextNode(decode(text)));
      at += text.length;
      continue;
    }
    const close = /^<\/([a-zA-Z][\w-]*)\s*>/.exec(html.slice(at, at + 80));
    if (close) {
      const node = open.pop();
      if (node === parent || node.localName !== close[1].toLowerCase()) throw new Error(`page-dom: ${close[0]} closes ${node.localName ?? 'nothing'}`);
      at += close[0].length;
      continue;
    }
    const tag = /^<([a-zA-Z][\w-]*)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*(\/?)>/.exec(html.slice(at));
    if (!tag) throw new Error(`page-dom: the markup at ${html.slice(at, at + 60)}`);
    // An <svg> in markup, and what is inside it, are SVG elements, as an HTML parser makes them.
    const name = tag[1].toLowerCase(), node = name === 'svg' || top().namespaceURI === SVG_NS ? doc.createElementNS(SVG_NS, tag[1]) : doc.createElement(name);
    for (const [, key, value] of tag[2].matchAll(/\s+([^\s=>/]+)(?:="([^"]*)")?/g)) node.setAttribute(key, decode(value ?? ''));
    top().append(node);
    at += tag[0].length;
    if (VOID.has(name) || tag[3]) continue;
    if (RAW.has(name)) {
      const end = html.indexOf(`</${name}>`, at);
      if (end > at) node.append(doc.createTextNode(html.slice(at, end)));
      at = end + name.length + 3;
      continue;
    }
    open.push(node);
  }
  if (open.length !== 1) throw new Error(`page-dom: ${top().localName} is not closed`);
}

class PageStorage {
  #rows;
  constructor(rows) { this.#rows = new Map(Object.entries(rows)); }
  getItem(key) { return this.#rows.get(key) ?? null; }
  setItem(key, value) { this.#rows.set(key, String(value)); }
  removeItem(key) { this.#rows.delete(key); }
  get length() { return this.#rows.size; }
  key(index) { return [...this.#rows.keys()][index] ?? null; }
}

// The page's timers and clock: they run only when the case advances them.
function pageClock(start) {
  let now = start, sequence = 0;
  const timers = new Map();
  const add = (run, ms, every) => { sequence += 1; timers.set(sequence, { run, at: now + Math.max(0, Number(ms) || 0), every }); return sequence; };
  const clear = (id) => { timers.delete(id); };
  return {
    now: () => now,
    globals: {
      // The page's monotonic clock is this one too (server/public/shell-embed.js spaces its messages by it).
      performance: { now: () => now - start },
      setTimeout: (run, ms, ...args) => add(() => run(...args), ms, null),
      setInterval: (run, ms, ...args) => add(() => run(...args), ms, Math.max(1, Number(ms) || 0)),
      clearTimeout: clear, clearInterval: clear,
    },
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= until).sort(([a, x], [b, y]) => x.at - y.at || a - b)[0];
        if (!next) break;
        const [id, timer] = next;
        now = timer.at;
        if (timer.every === null) timers.delete(id); else timer.at = now + timer.every;
        timer.run();
      }
      now = until;
    },
  };
}

/** Puts the page of `html` on globalThis until `close()`. `fetch` answers the page's requests. One page at a
 * time, and every page of a process at one address: app-transport.js reads it once, when it is first loaded. */
let address = null, open = false;
export function openPage({ html, url, fetch, session = {}, local = {}, media = () => false, now = Date.UTC(2026, 11, 15), parent = null }) {
  assert.ok(!open, 'page-dom: one page at a time');
  assert.equal(url, address ??= url, 'page-dom: every page of a process has the same address');
  open = true;
  const doc = new PageDocument();
  read(doc, doc, html);
  doc.activeElement = doc.body;
  const clock = pageClock(now), events = new PageTarget();
  const location = new URL(url);
  const constant = (name) => ({ [Symbol.hasInstance]: (node) => node instanceof PageElement && (name === null || node.localName === name) });
  const globals = {
    document: doc, window: globalThis, top: parent ?? globalThis, parent: parent ?? globalThis,
    location: { href: location.href, origin: location.origin, search: location.search, pathname: location.pathname, hash: location.hash,
      replace(to) { throw new Error(`page-dom: the page went to ${to}`); }, reload() { throw new Error('page-dom: the page reloaded'); } },
    sessionStorage: new PageStorage(session), localStorage: new PageStorage(local),
    matchMedia: (query) => ({ matches: Boolean(media(query)), media: query, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: () => { throw new Error('page-dom: there is no CSS here'); },
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, HTMLElement: constant(null), HTMLDetailsElement: constant('details'),
    addEventListener: (...args) => events.addEventListener(...args), removeEventListener: (...args) => events.removeEventListener(...args),
    // The page's own events are the runtime's (CustomEvent), whose currentTarget cannot be set.
    dispatchEvent: (event) => { events.hears(event instanceof PageEvent ? event : new PageEvent(event.type, { detail: event.detail })); return true; },
    fetch, Date: class extends Date { constructor(...args) { super(...(args.length ? args : [clock.now()])); } static now() { return clock.now(); } },
    ...clock.globals,
  };
  doc.defaultView = { hears: (event) => events.hears(event), dispatchEvent: (event) => globals.dispatchEvent(event) };
  const before = new Map(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true, enumerable: true });
  return {
    document: doc, advance: clock.advance, now: clock.now,
    $: (id) => { const node = doc.getElementById(id); assert.ok(node, `the page has #${id}`); return node; },
    /** The host presses a button: one that is there to press. */
    press(node) {
      assert.ok(node.rendered && !node.disabled && !node.closest('[inert]'), `${node.id || node.textContent} can be pressed`);
      node.focus();
      node.click();
    },
    /** Types `text` in the field as the host does: a field without the focus is clicked at its end first, and
     * `text` takes the place of what is selected then, or goes in at the caret. With `all`, the host selects
     * everything in the field before typing. */
    type(node, text, { all = false } = {}) {
      assert.ok(node.rendered && !node.disabled, `${node.id} can be typed in`);
      // Only a text field keeps what is typed as it is written (a number field drops "1,250", a password hides it).
      assert.ok(node.localName === 'textarea' || (node.localName === 'input' && (node.getAttribute('type') ?? 'text') === 'text'), `${node.id} is a text field`);
      if (doc.activeElement !== node) { node.setSelectionRange(node.value.length, node.value.length); node.focus(); }
      if (all) node.select();
      const { value, selectionStart: start, selectionEnd: end } = node;
      node.value = value.slice(0, start) + text + value.slice(end);
      node.dispatchEvent(new PageEvent('input', { bubbles: true }));
    },
    /** Types `text` a key at a time, each character with its own input event, as a host's keys do: a value the page
     * writes back between two keys is where the next one goes. `all` is as in `type`; `each` sees the field after a
     * key, with what has been typed so far. */
    keys(node, text, { all = false, each = () => {} } = {}) {
      [...text].forEach((key, index, typed) => { this.type(node, key, { all: all && index === 0 }); each(node.value, typed.slice(0, index + 1).join('')); });
    },
    /** Picks `value` in a select, or drags a range input to it. */
    set(node, value, type = node.localName === 'select' ? 'change' : 'input') {
      assert.ok(node.rendered && !node.disabled, `${node.id} can be set`);
      node.focus();
      node.value = value;
      node.dispatchEvent(new PageEvent(type, { bubbles: true }));
    },
    /** A key pressed on `node`, which has the focus for it; whether the page let the key do what it does. An arrow
     * the page lets through moves a range input a step, within its ends, as a browser's does: its value, then
     * input and change. */
    key(node, key) {
      node.focus();
      assert.equal(doc.activeElement, node, `${node.id} has the focus for ${key}`);
      const through = node.dispatchEvent(new PageEvent('keydown', { bubbles: true, cancelable: true, key, repeat: false, altKey: false, ctrlKey: false, metaKey: false }));
      const way = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[key];
      if (through && way && node.localName === 'input' && node.type === 'range') {
        const step = Number(node.step) || 1, value = Math.min(Number(node.max), Math.max(Number(node.min), Number(node.value) + way * step));
        if (String(value) !== node.value) {
          node.value = String(value);
          node.dispatchEvent(new PageEvent('input', { bubbles: true }));
          node.dispatchEvent(new PageEvent('change', { bubbles: true }));
        }
      }
      return through;
    },
    emit: (type, fields) => events.hears(new PageEvent(type, fields)),
    /** Another document of this origin stores `value`: this one holds it and hears of it. */
    store(key, value) { const oldValue = globals.localStorage.getItem(key); globals.localStorage.setItem(key, value); events.hears(new PageEvent('storage', { key, oldValue, newValue: value })); },
    focused: () => doc.activeElement,
    close() { open = false; for (const [name, descriptor] of before) if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; },
  };
}
