// Applies per-browser display preferences (theme, deck colours, motion) to
// <html> before first paint. Loaded as a classic render-blocking script at the
// top of <head>; inline scripts are not allowed by the app CSP. Storage can be
// unavailable (private mode, blocked site data): every access is guarded and
// the defaults (theme B, four-colour deck, system motion) apply.
(function applyDisplayPreferences() {
  if (typeof document === 'undefined') return;
  var root = document.documentElement;
  var read = function (key) {
    try { return globalThis.localStorage ? globalThis.localStorage.getItem(key) : null; } catch (error) { return null; }
  };
  var set = function (name, value) {
    if (value) root.setAttribute(name, value); else root.removeAttribute(name);
  };
  // display-settings.js lists here the choices this page could not save.
  var local = function (name) {
    return (' ' + (root.getAttribute('data-display-local') || '') + ' ').indexOf(' ' + name + ' ') >= 0;
  };
  var unmark = function (name) {
    var rest = (root.getAttribute('data-display-local') || '').split(' ').filter(function (item) { return item && item !== name; });
    set('data-display-local', rest.length ? rest.join(' ') : null);
  };
  var applyOne = function (name) {
    if (local(name)) return;
    if (name === 'theme') { var theme = read('holdem.theme.v1'); set('data-theme', theme === 'a' || theme === 'c' ? theme : null); }
    if (name === 'deck') set('data-deck', read('holdem.deck-colors.v1') === '2' ? '2' : null);
    if (name === 'motion') set('data-motion', read('holdem.motion.v1') === 'reduce' ? 'reduce' : null);
  };
  var KEYS = { 'holdem.theme.v1': 'theme', 'holdem.deck-colors.v1': 'deck', 'holdem.motion.v1': 'motion' };
  var apply = function () { applyOne('theme'); applyOne('deck'); applyOne('motion'); };
  apply();
  try {
    globalThis.addEventListener('storage', function (event) {
      // A choice saved in another document replaces this page's unsaved one;
      // unrelated keys never touch what this page shows.
      if (event.key && KEYS[event.key]) { unmark(KEYS[event.key]); applyOne(KEYS[event.key]); }
      else if (!event.key) apply();
    });
  } catch (error) { /* no storage events: preferences apply on next load */ }
}());
// Says so when the page's own modules do not fit together (issue 624): files replaced under a running server can reach the
// browser from two versions, and then one name or one file that is not there keeps the whole page script from running, in
// silence. The browser tells the window (a SyntaxError) or the script element before any code of the page runs, so this
// file, which every page loads first and which imports nothing, is where it can be heard. Everything the notice needs is
// here: the HTML and the stylesheets may be of the other version too. What the page's code meets later is its own to tell.
(function tellUnjoinedModules() {
  if (typeof document === 'undefined' || typeof globalThis.addEventListener !== 'function') return;
  var said = false;
  var tell = function (event) {
    var from = event.target;
    var ours = from === globalThis ? Boolean(event.error) && event.error.name === 'SyntaxError'
      : Boolean(from) && from.tagName === 'SCRIPT' && from.type === 'module';
    if (!ours || said) return;
    said = true;
    var notice = document.createElement('div');
    notice.setAttribute('role', 'alert');
    notice.textContent = '화면 파일의 짝이 맞지 않아 화면을 열지 못했습니다. 파일이 바뀌는 중일 수 있으니 새로 고쳐 주세요. 새로 고쳐도 같으면 이 화면을 연 컴퓨터(호스트)에서 서비스를 다시 시작해야 합니다.';
    // Set through the object model, which the app's CSP does not stop.
    Object.assign(notice.style, { position: 'fixed', zIndex: '2147483647', top: '0', left: '0', right: '0', boxSizing: 'border-box', padding: '16px',
      background: '#7a1f1f', color: '#ffffff', font: '600 16px/1.5 system-ui, sans-serif', textAlign: 'center', wordBreak: 'keep-all' });
    document.body.append(notice);
  };
  // In the capture phase: an element's error does not bubble up to the window.
  globalThis.addEventListener('error', tell, true);
  // Module scripts run, or fail to, before this event.
  globalThis.addEventListener('DOMContentLoaded', function () { globalThis.removeEventListener('error', tell, true); });
}());
