// Issue 624: while files are replaced under a running server, a page can get its script and a module of it from two versions. A name that is not
// there, or a file that is gone, keeps the whole script from running. theme-boot.js, which every page loads first, says so. What browsers
// raise, and when, is held by test/browser/page-files-journey.mjs; here is what the listener does with it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SOURCE = fs.readFileSync(new URL('../server/public/theme-boot.js', import.meta.url), 'utf8');
const NOTICE = /화면 파일의 짝이 맞지 않아 화면을 열지 못했습니다\..*새로 고쳐 주세요\..*서비스를 다시 시작해야 합니다\./;

/** The boot script in a page of its own. Events reach what it listens with, in the phase it asked for. */
function page() {
  const listeners = [];
  const attrs = () => { const map = new Map(); return { getAttribute: (k) => map.get(k) ?? null, setAttribute: (k, v) => map.set(k, String(v)), removeAttribute: (k) => map.delete(k) }; };
  const body = { children: [], append(node) { this.children.push(node); } };
  const context = {
    document: { documentElement: attrs(), body, createElement: (tag) => ({ tagName: tag.toUpperCase(), style: {}, ...attrs() }) },
    addEventListener: (type, handler, options) => listeners.push({ type, handler, capture: options === true || options?.capture === true }),
    removeEventListener: (type, handler, options) => {
      const at = listeners.findIndex((one) => one.type === type && one.handler === handler && one.capture === (options === true || options?.capture === true));
      if (at >= 0) listeners.splice(at, 1);
    },
  };
  vm.createContext(context);
  const window = vm.runInContext('globalThis', context); // what the script knows itself by; not the object made here
  vm.runInContext(SOURCE, context);
  // An error of a script or a picture does not bubble: on its way to the element, only listeners of the capture phase hear it.
  const send = (type, event) => { for (const one of listeners.filter((l) => l.type === type && (l.capture || event.bubbles || event.target === window))) one.handler(event); };
  return {
    notices: () => body.children,
    thrown: (error) => send('error', { type: 'error', target: window, error }),
    failed: (tagName, type = '') => send('error', { type: 'error', target: { tagName, type } }),
    parsed: () => send('DOMContentLoaded', { type: 'DOMContentLoaded', target: context.document, bubbles: true }),
  };
}

test('#624 a module without a name the page asks for, or a module file that is gone, is said on the page', () => {
  for (const [what, happen] of [
    ['a name', (p) => p.thrown(new SyntaxError("The requested module './motion.js' does not provide an export named 'diffViews'"))],
    ['a file', (p) => p.failed('SCRIPT', 'module')],
  ]) {
    const p = page();
    assert.equal(p.notices().length, 0, `${what}: nothing is said before`);
    happen(p);
    assert.equal(p.notices().length, 1, what);
    assert.match(p.notices()[0].textContent, NOTICE, what);
    assert.equal(p.notices()[0].getAttribute('role'), 'alert', what);
  }
});

test('#624 it is said once, however many failures follow', () => {
  const p = page();
  p.failed('SCRIPT', 'module');
  p.failed('SCRIPT', 'module');
  p.thrown(new SyntaxError('again'));
  assert.equal(p.notices().length, 1);
});

test('#624 no other failure is taken for it', () => {
  const p = page();
  p.failed('IMG');
  p.failed('LINK');
  p.failed('LINK', 'module');
  p.failed('SCRIPT');
  p.failed('SCRIPT', 'text/javascript');
  p.thrown(new TypeError('x is not a function'));
  p.thrown(null); // a script of another origin: the browser tells nothing of its error
  assert.equal(p.notices().length, 0);
  p.failed('SCRIPT', 'module');
  assert.equal(p.notices().length, 1, 'and the page still listens after them');
});

test('#624 once the page has run its scripts, a failure is the page\'s own to tell', () => {
  const p = page();
  p.parsed();
  p.thrown(new SyntaxError('Unexpected token'));
  p.failed('SCRIPT', 'module');
  assert.equal(p.notices().length, 0);
});
