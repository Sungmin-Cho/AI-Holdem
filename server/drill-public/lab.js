// The solver lab page: build a spot, solve it, browse the solution, train on
// it, and compare a played decision with it. All numbers come from the study
// service (/api/lab/*); this file is the page's state and its DOM. Importing
// it without a document does nothing.
import { renderCard } from '../public/card-render.js';
import { startReplayHeartbeat } from './replay-library-state.js';
import { EXPLOITABILITY_NOTE_KO, LAB_CHIP_EV_KO, LAB_FOCUS_MENU_KO, LAB_HONESTY_KO, LAB_NOTHING_SOLVED_KO, LAB_SAMPLING_KO, actionLabel, actionRows,
  bb, cellBackground, decisionRow, gradeView, hidesContent, historyLine, labError, lineLabel, matrixModel, parseBoard, pct, potTypeLabel, readLabEntry,
  retryable, serviceLost, sessionSummary, solveLine, spotLines, stepLabel, streetLabel, treeLabel } from './lab-format.js';

const POLL_MS = 1000;
const POLL_TRIES = 5;
const GATE_MS = 30_000;

/**
 * The page's state machine, without a DOM. `api(path, { method, body })`
 * resolves to the response body with `ok` (false with `code` on failure).
 * `onState(state)` is called after every change.
 *
 * Four rules keep what is on screen true, whatever order answers come back in:
 *   1. Making a spot and starting, continuing or replacing a solve happen one at
 *      a time (`busy`), from the click to the service's answer.
 *   2. The solve's state comes from the answer to a start and from the progress
 *      poll, never from an answer that carries content.
 *   3. An answer with content is put on screen only if the spot, the solve and
 *      the revision it was asked of are still the ones on screen, the solve is
 *      standing still, and nothing was selected since (`turn`).
 *   4. The poll follows the solve on screen until another spot takes its place
 *      or the solve is gone; picking, listing or failing to make something else
 *      does not end it.
 */
export function createLabController({ api, onState = () => {}, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id) }) {
  const state = { mode: 'spot', presets: null, spot: null, solve: null, starting: false, node: null, path: [], steps: [], view: 'strategy', detail: null,
    question: null, feedback: null, feedbackDetail: null, feedbackRows: null, grading: false, results: [], side: null, hand: null, mine: null,
    notice: '', error: null, lost: false, locked: false, occupied: null, busy: false, retry: null, retryContent: null };
  let turn = 0;          // moves with every selection: of two content requests, the later one is shown
  let detailing = 0;     // the class picked last in a trainer answer
  let listing = 0;       // the hand asked for last
  let released = 0;      // content answers received: a gate check that one of them overtook is void
  let locks = 0;         // times a measurement run took the content off the screen
  let polling = 0;
  let poller = null;
  let disposed = false;
  // The solve this page last started, shown or not: the one it may ask the service to replace.
  let ownSolveId = null;
  const emit = () => { if (!disposed) onState(state); };
  const NO_CONTENT = { node: null, path: [], steps: [], detail: null, question: null, feedback: null, feedbackDetail: null, feedbackRows: null, mine: null, grading: false, retryContent: null };
  // A selection: content asked for before it is no longer wanted.
  const select = () => { turn += 1; detailing += 1; state.grading = false; state.retryContent = null; };
  const unwatch = () => { polling += 1; if (poller) { clearTimer(poller); poller = null; } };
  const fail = (code) => {
    state.error = code;
    if (hidesContent(code)) clearContent(true);
    if (serviceLost(code)) state.lost = true;
    if (code === 'LAB_NOT_FOUND') { unwatch(); select(); Object.assign(state, { ...NO_CONTENT, solve: null, starting: false }); }
    emit();
  };
  function clearContent(locked) {
    if (locked) locks += 1;
    select();
    unwatch();
    Object.assign(state, { ...NO_CONTENT, spot: null, solve: null, starting: false, occupied: null, retry: null, locked });
  }
  async function call(path, options) {
    try { return await api(path, options); } catch { return { ok: false, code: 'CONNECTION' }; }
  }
  // Rule 1. `run` makes the change; nothing else of its kind starts until it has its answer.
  async function oneAtATime(run) {
    if (state.busy || disposed) return;
    Object.assign(state, { busy: true, retry: null, error: null, occupied: null });
    emit();
    try { await run(); } finally { state.busy = false; emit(); }
  }
  // A change the service was too busy for keeps `again` for the retry button until it is made or another one starts.
  const refused = (code, again) => {
    if (!retryable(code)) { fail(code); return; }
    state.error = code;
    state.retry = again;
  };

  async function start() {
    const presets = await call('/api/lab/presets');
    if (!presets.ok) { fail(presets.code); return; }
    state.presets = presets;
    emit();
  }

  // A new spot takes the screen: nothing of the one before it stays, and its solve is no longer followed.
  function install(spot) {
    select();
    unwatch();
    Object.assign(state, { ...NO_CONTENT, spot, solve: null, starting: false, locked: false, notice: '' });
  }
  /** Makes a preset spot and solves it. `form` holds the preset fields; `board` null draws a random one. */
  function build(form) {
    return oneAtATime(async () => {
      state.notice = '스팟을 만들고 있습니다.';
      emit();
      const seen = locks;
      const made = await call('/api/lab/spot', { method: 'POST', body: form });
      state.notice = '';
      // A measurement run was found open while this was on its way: what was asked before that is not shown.
      if (locks !== seen) return;
      if (!made.ok) { refused(made.code, () => build(form)); return; }
      released += 1;
      install({ spotId: made.spotId, spec: made.spec, context: made.context, hero: null, form });
      await begin({});
    });
  }
  // Starts, continues or replaces the solve of the spot on screen; runs inside `oneAtATime`.
  async function begin({ iterations, replace }) {
    const spotId = state.spot.spotId;
    // While the solve is asked to move, nothing of the revision that stood is shown or asked for.
    select();
    Object.assign(state, { ...NO_CONTENT, starting: true, notice: '풀이를 시작합니다.' });
    emit();
    const named = replace ?? ownSolveId;
    const started = await call('/api/lab/solve', { method: 'POST', body: { spotId, ...(iterations ? { iterations } : {}), ...(named ? { replace: named } : {}) } });
    state.starting = false;
    state.notice = '';
    // The solve is this page's from the moment the service says so, whatever the screen shows by now.
    if (started.ok) ownSolveId = started.solve.solveId;
    if (state.spot?.spotId !== spotId) return;
    if (!started.ok) {
      if (started.code === 'LAB_OCCUPIED') state.occupied = started.solve ?? {};
      else refused(started.code, () => solve({ iterations, replace }));
      // A solve that could not be continued is still what it was: show it again.
      if (state.solve) { emit(); await show(); }
      return;
    }
    state.solve = started.solve;
    emit();
    if (started.solve.state === 'running') watch();
    else await show();
  }
  /** Starts the solve of the spot on screen again: after a refusal, or to take another tab's place (`replace`). */
  function solve(options = {}) {
    if (!state.spot) return Promise.resolve();
    return oneAtATime(() => begin(options));
  }

  // Rule 4. Asks for progress one second after the last answer came back (a request can take seconds on some
  // hosts). One lost request does not end the watch; after several in a row the user is offered to look again.
  function watch(failures = 0) {
    unwatch();
    const ticket = polling;
    const id = state.solve.solveId;
    const current = () => ticket === polling && state.solve?.solveId === id;
    poller = setTimer(async () => {
      poller = null;
      if (!current()) return;
      const progress = await call(`/api/lab/solve?id=${id}`);
      if (!current()) return;
      if (!progress.ok) {
        if (progress.code === 'LAB_NOT_FOUND' || progress.code === 'UNAUTHORIZED' || progress.code === 'FORBIDDEN' || hidesContent(progress.code)) { fail(progress.code); return; }
        state.error = progress.code;
        if (failures + 1 >= POLL_TRIES) state.retry = async () => { if (state.solve?.solveId === id) watch(); };
        emit();
        if (failures + 1 < POLL_TRIES) watch(failures + 1);
        return;
      }
      state.solve = progress.solve;
      state.notice = '';
      if (failures) state.error = null;
      emit();
      if (progress.solve.state === 'running') { watch(); return; }
      if (progress.solve.state === 'done') await show();
    }, POLL_MS);
  }

  // A solve can be read once it stands still with at least one iteration behind it.
  const readable = () => !state.starting && state.solve?.state === 'done' && (state.solve.iteration ?? 0) >= 1 && state.solve.spotId === state.spot?.spotId;
  // A played hand's spot belongs to the "my hands" tab, a preset spot to the other two.
  const visible = () => Boolean(state.spot) && (state.spot.hero ? state.mode === 'mine' : state.mode !== 'mine');
  // Puts on screen what the tab shows of a solve that stands still.
  async function show() {
    if (!state.solve || state.solve.state !== 'done') return;
    if (!readable()) { state.notice = LAB_NOTHING_SOLVED_KO; emit(); return; }
    if (!visible()) return;
    if (state.spot.hero) { if (!state.mine) await compare(); return; }
    if (state.mode === 'trainer') { if (!state.question) await deal(); return; }
    if (!state.node) await go([], []);
  }

  /**
   * A content request (rule 3). `body` names the solve and the revision it reads. The answer is dropped when the
   * screen has moved on; `valid()` adds the request's own condition and is asked before anything is changed. A solve
   * that moved on is polled and read again; a failure that says "try again" keeps `again` for the retry button.
   */
  async function content(route, body, { again = null, valid = () => true } = {}) {
    const asked = { spotId: state.spot.spotId, turn };
    const answer = await call(route, { method: 'POST', body });
    const still = state.spot?.spotId === asked.spotId && turn === asked.turn && readable() && state.solve.solveId === body.solveId
      && state.solve.revision === body.revision && valid();
    if (!still) return null;
    if (!answer.ok) {
      if (answer.code === 'LAB_STALE' || answer.code === 'LAB_NOT_READY') {
        // What is on screen was read from a revision that is gone: the service is asked where the solve stands.
        select();
        Object.assign(state, { ...NO_CONTENT, error: answer.code });
        emit();
        watch();
        return null;
      }
      state.grading = false;
      if (retryable(answer.code)) { state.error = answer.code; state.retryContent = again; emit(); return null; }
      fail(answer.code);
      return null;
    }
    released += 1;
    state.retryContent = null;
    if (!state.retry) state.error = null;
    return answer;
  }
  const reading = (extra) => ({ solveId: state.solve.solveId, revision: state.solve.revision, ...extra });
  /** Makes the request that last failed with "try again" once more: a change first, then a content request. */
  function retry() {
    const again = state.retry ?? state.retryContent;
    if (!again || state.busy) return;
    if (state.retry) state.retry = null; else state.retryContent = null;
    state.error = null;
    emit();
    void again();
  }

  /** Opens a node of the solution. `steps` are the labels of the path, for the breadcrumb. */
  async function go(path, steps, detail = null) {
    if (!readable() || !visible() || state.mode === 'trainer') return;
    select();
    const answer = await content('/api/lab/node', reading({ path, ...(detail ? { detail } : {}) }), { again: () => go(path, steps, detail) });
    if (!answer) return;
    Object.assign(state, { node: answer.node, path, steps, detail });
    emit();
  }
  // A click on a node that has just left the screen goes nowhere.
  const descend = (index) => (state.node?.actions?.[index] ? go([...state.path, index], [...state.steps, actionLabel(state.node.actions[index], state.node)]) : Promise.resolve());
  const dealCard = (card) => (state.node ? go([...state.path, card], [...state.steps, `${card} 딜`]) : Promise.resolve());
  const back = (length) => go(state.path.slice(0, length), state.steps.slice(0, length));
  const pickClass = (cls) => go(state.path, state.steps, cls === state.detail ? null : cls);
  function setView(view) { state.view = view; emit(); }

  /** A new training question from the solved spot. It remembers the solve and the revision it was dealt from. */
  async function deal() {
    if (!readable() || !visible() || state.spot.hero || state.mode !== 'trainer') return;
    select();
    // The question on screen is over the moment the next one is asked for: it can no longer be answered.
    Object.assign(state, { question: null, feedback: null, feedbackDetail: null, feedbackRows: null });
    emit();
    const body = reading(state.side === null ? {} : { side: state.side });
    const answer = await content('/api/lab/deal', body, { again: () => deal() });
    if (!answer) return;
    Object.assign(state, { question: { ...answer.question, solveId: body.solveId, revision: body.revision } });
    emit();
  }
  /** Answers the open question, once: the action is graded against the very revision the question was dealt from. */
  async function answer(index) {
    const question = state.question;
    if (!question || state.feedback || state.grading) return;
    state.grading = true;
    emit();
    const graded = await content('/api/lab/grade', { solveId: question.solveId, revision: question.revision, path: question.path, side: question.side,
      hand: question.hand, action: index }, { again: () => answer(index), valid: () => state.question === question });
    if (!graded) return;
    state.grading = false;
    state.feedback = graded.grade;
    state.results = [...state.results, { comparable: graded.grade.comparable && graded.grade.alternatives >= 2 && !graded.grade.outside,
      converged: state.solve.converged === true, gapShare: graded.grade.gapShare ?? 0 }];
    emit();
  }
  /** The combos of one hand class at the node of the answered question (the feedback's own node, not the browser's). */
  async function selectFeedback(cls) {
    const question = state.question;
    const feedback = state.feedback;
    if (!question || !feedback) return;
    // The class clicked last is the one shown, whichever answer comes back last, and whatever that answer says.
    const ticket = (detailing += 1);
    if (cls === state.feedbackDetail) { Object.assign(state, { feedbackDetail: null, feedbackRows: null }); emit(); return; }
    const answered = await content('/api/lab/node', { solveId: question.solveId, revision: question.revision, path: question.path, detail: cls },
      { again: () => selectFeedback(cls), valid: () => ticket === detailing && state.feedback === feedback });
    if (!answered) return;
    Object.assign(state, { feedbackDetail: cls, feedbackRows: answered.node.detail ?? null });
    emit();
  }

  /** The host's decisions of a played hand. The spot and the solve on screen are left as they are. */
  async function openHand(gameId, handNo) {
    const ticket = (listing += 1);
    select();
    Object.assign(state, { mode: 'mine', hand: null, question: null, feedback: null, feedbackDetail: null, feedbackRows: null, notice: '핸드를 읽고 있습니다.' });
    emit();
    const list = await call(`/api/lab/hand?game=${encodeURIComponent(gameId)}&hand=${handNo}`);
    if (ticket !== listing) return;
    state.notice = '';
    if (!list.ok) { fail(list.code); return; }
    state.hand = { gameId, handNo, bigBlind: list.bigBlind ?? null, decisions: list.decisions, picked: null, refused: null };
    emit();
    await show();
  }
  /** Builds and solves the spot of one played decision, then compares what the host did with the solution. */
  function pick(decisionId, tree = 'standard') {
    if (!state.hand) return Promise.resolve();
    const hand = state.hand;
    return oneAtATime(async () => {
      Object.assign(hand, { picked: decisionId, refused: null });
      state.notice = '스팟을 만들고 있습니다.';
      emit();
      const seen = locks;
      const made = await call('/api/lab/hand-spot', { method: 'POST', body: { gameId: hand.gameId, handNo: hand.handNo, decisionId, tree } });
      state.notice = '';
      if (locks !== seen) return;
      if (!made.ok) { refused(made.code, () => pick(decisionId, tree)); return; }
      if (!made.eligible) { hand.refused = made.reason; return; }
      released += 1;
      install({ spotId: made.spotId, spec: made.spec, context: made.context, hero: made.hero });
      await begin({});
    });
  }
  async function compare() {
    if (!readable() || !visible() || !state.spot.hero) return;
    select();
    const hero = state.spot.hero;
    const graded = await content('/api/lab/grade', reading({ path: hero.path, side: hero.side, hand: hero.hand, action: hero.action }), { again: () => compare() });
    if (!graded) return;
    Object.assign(state, { mine: graded.grade, node: graded.grade.node, path: hero.path, steps: hero.line.map((step) => stepLabel(step)), detail: null });
    emit();
  }

  function setMode(mode) {
    if (mode === state.mode) return;
    select();
    Object.assign(state, { mode, question: null, feedback: null, feedbackDetail: null, feedbackRows: null });
    emit();
    void show();
  }
  function setSide(side) { state.side = side; emit(); }

  function more() {
    if (!state.solve || state.solve.state !== 'done' || !state.spot) return Promise.resolve();
    // A solve that never iterated goes on to the default target; any other one to about twice what it has done.
    const iterations = (state.solve.iteration ?? 0) < 1 ? undefined
      : Math.min(state.presets?.limits?.maxIterations ?? 1000, Math.max(state.solve.iteration * 2, state.solve.target + 100));
    return oneAtATime(() => begin({ iterations }));
  }
  async function stop() {
    if (!state.solve || state.solve.state !== 'running') return;
    const id = state.solve.solveId;
    const stopped = await call('/api/lab/stop', { method: 'POST', body: { solveId: id } });
    // The answer is about the solve that was stopped: if another one is on screen by now it says nothing.
    if (!stopped.ok && state.solve?.solveId === id) fail(stopped.code);
  }
  /** Asks whether content may still be shown; another tab may have opened a measurement run. */
  async function checkGate() {
    if (!state.spot && !state.node && !state.question) return;
    const seen = released;
    const gate = await call('/api/lab/gate');
    // Content that was let through since the question was asked is the newer answer to it.
    if (released !== seen) return;
    if (gate.ok && gate.locked) fail(gate.code ?? 'GRID_LOCKED');
    else if (!gate.ok && serviceLost(gate.code)) fail(gate.code);
  }

  return { state, start, build, solve, go, descend, dealCard, back, select: pickClass, setView, deal, answer, selectFeedback, retry, openHand, pick, setMode,
    setSide, more, stop, checkGate,
    dispose() { disposed = true; select(); listing += 1; unwatch(); } };
}

// ---- the page ------------------------------------------------------------------------------------------------

function mountLab({ doc = document, location = window.location, history = window.history, fetcher = fetch } = {}) {
  const $ = (id) => doc.getElementById(id);
  const entry = readLabEntry(location);
  history.replaceState(null, '', entry.cleanUrl);
  $('back-study').href = entry.studyUrl;
  $('lab-honesty').textContent = LAB_HONESTY_KO;
  const el = (tag, text, cls) => { const node = doc.createElement(tag); if (text != null) node.textContent = text; if (cls) node.className = cls; return node; };
  const button = (text, action, cls = 'ui-btn ui-btn--ghost') => { const b = el('button', text, cls); b.type = 'button'; b.addEventListener('click', action); return b; };
  const cards = (codes) => { const box = el('span', null, 'lab-cards'); for (const code of codes) box.append(renderCard(code, { small: true, doc })); return box; };

  async function api(pathname, options = {}) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 40_000);
    try {
      const response = await fetcher(pathname, { method: options.method ?? 'GET', signal: abort.signal, cache: 'no-store', referrerPolicy: 'no-referrer',
        headers: { 'x-drill-token': entry.token, ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}) });
      const body = await response.json();
      return { ...body, ok: response.ok && body.ok === true };
    } finally { clearTimeout(timer); }
  }
  const controller = createLabController({ api, onState: render });
  const { state } = controller;

  // ---- the form -------------------------------------------------------------------------------------------
  const form = { seated: $('f-seated'), potType: $('f-pot'), pair: $('f-pair'), street: $('f-street'), flopLine: $('f-flop'), turnLine: $('f-turn'),
    board: $('f-board'), random: $('f-random'), tree: $('f-tree'), side: $('f-side') };
  const option = (value, text) => { const o = el('option', text); o.value = value; return o; };
  function fillForm() {
    const presets = state.presets;
    form.seated.replaceChildren(...presets.seated.map((n) => option(String(n), `${n}인`)));
    form.seated.value = '6';
    form.potType.replaceChildren(...presets.potTypes.map((type) => option(type, potTypeLabel(type))));
    form.street.replaceChildren(...presets.streets.map((street) => option(street, streetLabel(street))));
    for (const select of [form.flopLine, form.turnLine]) select.replaceChildren(...presets.lines.map((line) => option(line, lineLabel(line))));
    form.tree.replaceChildren(...Object.keys(presets.trees).map((tree) => option(tree, treeLabel(tree))));
    form.tree.value = 'light';
    fillPairs();
    syncForm();
  }
  function fillPairs() {
    const pairs = state.presets.pairs[form.seated.value] ?? [];
    form.pair.replaceChildren(...pairs.map((pair) => option(`${pair.opener}:${pair.defender}`, `${pair.opener} 오픈 · ${pair.defender}`)));
    const wanted = pairs.find((pair) => pair.opener === 'BTN' && pair.defender === 'BB') ?? pairs[0];
    if (wanted) form.pair.value = `${wanted.opener}:${wanted.defender}`;
  }
  function syncForm() {
    $('f-turn-field').hidden = form.street.value !== 'river';
    form.board.disabled = form.random.checked;
    form.board.placeholder = form.street.value === 'river' ? 'Ks 9d 4c 7h 2s' : 'Ks 9d 4c 7h';
  }
  function readForm() {
    const [opener, defender] = form.pair.value.split(':');
    const street = form.street.value;
    const input = { seated: Number(form.seated.value), potType: form.potType.value, opener, defender, street, flopLine: form.flopLine.value, tree: form.tree.value,
      ...(street === 'river' ? { turnLine: form.turnLine.value } : {}) };
    if (!form.random.checked) {
      const board = parseBoard(form.board.value, state.presets.boardCards[street]);
      if (!board) { $('f-board-error').textContent = `보드는 서로 다른 카드 ${state.presets.boardCards[street]}장입니다(예: ${form.board.placeholder}).`; return null; }
      input.board = board;
    }
    $('f-board-error').textContent = '';
    return input;
  }
  form.seated.addEventListener('change', fillPairs);
  for (const key of ['street', 'random']) form[key].addEventListener('change', syncForm);
  form.side.addEventListener('change', () => controller.setSide(form.side.value === '' ? null : Number(form.side.value)));
  $('spot-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const input = readForm();
    if (input) void controller.build(input);
  });
  for (const mode of ['spot', 'trainer', 'mine']) $(`tab-${mode}`).addEventListener('click', () => controller.setMode(mode));
  $('solve-more').addEventListener('click', () => controller.more());
  $('solve-stop').addEventListener('click', () => controller.stop());
  $('occupied-replace').addEventListener('click', () => controller.solve({ replace: state.occupied?.solveId }));
  $('lab-retry').addEventListener('click', () => controller.retry());

  // ---- rendering -------------------------------------------------------------------------------------------
  // The matrix is one tab stop: the arrow keys move inside it, and every cell, clickable or not, can be reached and
  // read (its label says what the colours show). `key` tells this matrix from another one on the page.
  function renderMatrix(box, node, view, { picked = null, select = null, key = 'node' } = {}) {
    const model = matrixModel(node, view);
    const grid = el('div', null, 'lab-matrix');
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-label', `${view === 'opponent' ? '상대 레인지' : '행동하는 쪽의 레인지와 전략'}. 화살표 키로 칸을 옮깁니다.`);
    const cells = [];
    for (const cell of model.cells) {
      const act = cell.present && view === 'strategy' && select;
      const b = el('button', cell.cls, `lab-cell${cell.present ? '' : ' is-absent'}${cell.cls === picked && view === 'strategy' ? ' is-picked' : ''}`);
      b.type = 'button';
      b.title = cell.label;
      b.setAttribute('aria-label', cell.label);
      b.dataset.labCell = `${key}:${view}:${cell.cls}`;
      b.tabIndex = -1;
      if (cell.present) {
        b.style.setProperty('--lab-weight', cell.weight.toFixed(3));
        if (cell.segments.length) b.style.background = cellBackground(cell.segments);
        else b.classList.add('is-plain');
      }
      if (act) b.addEventListener('click', () => select(cell.cls));
      else b.setAttribute('aria-disabled', 'true');
      cells.push(b);
      grid.append(b);
    }
    const first = cells.find((b) => b.classList.contains('is-picked')) ?? cells.find((b) => !b.classList.contains('is-absent')) ?? cells[0];
    if (first) first.tabIndex = 0;
    grid.addEventListener('focusin', (event) => { for (const b of cells) b.tabIndex = b === event.target ? 0 : -1; });
    grid.addEventListener('keydown', (event) => {
      const at = cells.indexOf(event.target);
      const move = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -13, ArrowDown: 13 }[event.key];
      if (at < 0 || move === undefined) return;
      const row = Math.floor(at / 13);
      const to = at + move;
      if (to < 0 || to >= cells.length || (Math.abs(move) === 1 && Math.floor(to / 13) !== row)) return;
      event.preventDefault();
      cells[to].focus();
    });
    box.append(grid);
  }
  function renderLegend(box, node, { navigate }) {
    const list = el('ul', null, 'lab-actions');
    for (const row of actionRows(node)) {
      const item = el('li', null, 'lab-action');
      const swatch = el('span', null, `lab-swatch lab-swatch--${row.slot}`);
      swatch.setAttribute('aria-hidden', 'true');
      item.append(swatch, el('span', row.label, 'lab-action-label'), el('span', row.share === null ? '—' : pct(row.share, 1), 'lab-action-share ui-num'));
      if (row.note) item.append(el('span', row.note, 'ui-caption'));
      if (navigate) item.append(button('이 행동 뒤', () => controller.descend(row.index), 'ui-btn ui-btn--quiet'));
      list.append(item);
    }
    box.append(list);
  }
  function renderDetail(box, node, picked) {
    if (!node.detail) return;
    const table = el('table', null, 'lab-detail');
    table.append(el('caption', `${picked} 콤보별 전략과 값(BB)`));
    const head = el('tr');
    head.append(el('th', '패'), ...node.actions.map((action) => el('th', actionLabel(action, node))));
    table.append(head);
    for (const combo of node.detail) {
      const tr = el('tr');
      const th = el('th');
      th.append(cards(combo.cards));
      tr.append(th);
      if (!combo.reached) { const td = el('td', '이 자리에서 가질 수 없음'); td.colSpan = node.actions.length; tr.append(td); table.append(tr); continue; }
      combo.freq.forEach((share, a) => tr.append(el('td', `${pct(share)} · ${combo.ev[a] === null ? '값 없음' : combo.ev[a].toFixed(2)}`, 'ui-num')));
      table.append(tr);
    }
    box.append(table);
  }
  // `picked` / `select` belong to the node being drawn: the browser's node and a trainer answer's node each have
  // their own selection.
  function renderNode(box, node, { navigate, picked = state.detail, select = (cls) => controller.select(cls), key = 'node' }) {
    if (node.kind === 'chance') {
      box.append(el('p', `${streetLabel(node.street)} 카드를 고르세요.`, 'lab-node-head'));
      const picker = el('div', null, 'lab-picker');
      for (const card of node.cards) { const b = button('', () => controller.dealCard(card), 'lab-card-btn'); b.setAttribute('aria-label', `${card} 딜`); b.append(renderCard(card, { small: true, doc })); picker.append(b); }
      box.append(picker);
      return;
    }
    if (node.kind !== 'decision') { box.append(el('p', node.kind === 'fold' ? '폴드로 핸드가 끝났습니다.' : '쇼다운으로 핸드가 끝났습니다.', 'lab-node-head')); return; }
    const who = state.spot.context.positions?.[node.player] ?? (node.player === 0 ? '선' : '후');
    const head = el('p', null, 'lab-node-head');
    head.append(cards(node.board), el('span', ` ${who} 차례 · 팟 ${bb(node.pot)}BB${node.toCall > 0 ? ` · 콜 ${bb(node.toCall)}BB` : ''}`));
    box.append(head);
    if (!node.reached) { box.append(el('p', '모델에서는 이 라인이 거의 나오지 않아(이 보드에서 0.1% 미만) 보여 줄 전략이 없습니다.', 'ui-banner ui-banner--warn')); return; }
    box.append(el('p', `이 보드에서 이 라인이 나오는 비율 ${pct(node.lineShare, 1)}`, 'ui-caption'));
    renderLegend(box, node, { navigate });
    const toggle = el('div', null, 'ui-segmented');
    for (const [view, text] of [['strategy', '전략'], ['opponent', '상대 레인지']]) {
      const b = button(text, () => controller.setView(view), '');
      b.setAttribute('aria-pressed', String(state.view === view));
      toggle.append(b);
    }
    box.append(toggle);
    renderMatrix(box, node, state.view, { picked, select, key });
    if (state.view === 'strategy') {
      box.append(el('p', '칸을 누르면 그 패의 콤보별 전략과 값을 봅니다. 흐린 칸은 이 자리에 드물게 오는 패입니다.', 'ui-caption'));
      renderDetail(box, node, picked);
    } else box.append(el('p', '칸에 초점을 두거나 마우스를 올리면 그 패가 상대 레인지에서 차지하는 비율을 읽을 수 있습니다.', 'ui-caption'));
  }
  function renderGrade(box, grade, own) {
    const view = gradeView(grade, { own });
    const card = el('div', null, 'lab-grade ui-card');
    card.append(el('h3', view.title, 'ui-h3'));
    if (view.bandText) card.append(el('span', view.bandText, `ui-pill lab-band lab-band--${view.band}`));
    for (const line of view.lines) card.append(el('p', line));
    if (view.rows.length) {
      const table = el('table', null, 'lab-detail');
      table.append(el('caption', '이 패의 행동별 값과 모델 빈도'));
      for (const row of view.rows) {
        const tr = el('tr', null, row.chosen ? 'is-chosen' : '');
        tr.append(el('th', `${row.label}${row.chosen ? ' (선택)' : ''}${row.best ? ' ★' : ''}`), el('td', row.evText, 'ui-num'), el('td', row.freq === null ? '—' : pct(row.freq), 'ui-num'));
        table.append(tr);
      }
      card.append(table);
    }
    for (const note of view.notes) card.append(el('p', note, 'ui-caption'));
    box.append(card);
  }

  function render() {
    const lab = $('lab-view');
    const status = $('lab-status');
    // A matrix cell that had the focus gets it back after the redraw.
    const focused = lab.contains(doc.activeElement) ? doc.activeElement.dataset?.labCell ?? null : null;
    try { paint(lab, status); } finally {
      if (focused) for (const cell of lab.querySelectorAll('[data-lab-cell]')) if (cell.dataset.labCell === focused) { cell.focus(); break; }
    }
  }
  function paint(lab, status) {
    for (const mode of ['spot', 'trainer', 'mine']) $(`tab-${mode}`).setAttribute('aria-pressed', String(state.mode === mode));
    $('spot-form').hidden = state.mode === 'mine' || !state.presets;
    $('f-side-field').hidden = state.mode !== 'trainer';
    $('spot-submit').textContent = state.mode === 'trainer' ? '새 보드로 풀고 연습' : '스팟 만들어 풀기';
    $('spot-submit').disabled = state.busy;
    status.textContent = state.error ? labError(state.error) : state.notice;
    $('lab-retry').hidden = !(state.retry || state.retryContent) || state.busy;
    $('lab-lost').hidden = !state.lost;
    // The solve's progress.
    const solve = state.solve;
    $('solve-panel').hidden = !solve && !state.occupied;
    $('solve-line').textContent = solve ? solveLine(solve) : '';
    $('solve-note').textContent = solve ? EXPLOITABILITY_NOTE_KO : '';
    $('solve-stop').hidden = solve?.state !== 'running';
    $('solve-more').hidden = solve?.state !== 'done' || state.starting || solve.iteration >= (state.presets?.limits?.maxIterations ?? 1000);
    $('solve-more').disabled = state.busy;
    $('occupied-replace').disabled = state.busy;
    $('occupied').hidden = !state.occupied;
    // Played hand: its decisions.
    const handBox = $('hand-panel');
    handBox.hidden = state.mode !== 'mine';
    handBox.replaceChildren();
    if (state.mode === 'mine') {
      if (!state.hand) handBox.append(el('p', '플레이 기록의 핸드 화면에서 "솔버 연구실에서 보기"를 눌러 들어오면 그 핸드의 내 결정을 풀 수 있습니다.', 'ui-muted'));
      else {
        handBox.append(el('h2', `핸드 ${state.hand.handNo}의 내 결정`, 'ui-h3'));
        const list = el('ul', null, 'lab-decisions');
        for (const raw of state.hand.decisions) {
          const row = decisionRow(raw, state.hand.bigBlind);
          const item = el('li');
          const b = button(row.text, () => controller.pick(row.decisionId, form.tree.value || 'standard'), 'ui-btn ui-btn--ghost');
          b.disabled = !row.eligible || state.busy;
          if (state.hand.picked === row.decisionId) b.setAttribute('aria-current', 'true');
          item.append(b);
          if (row.reason) item.append(el('span', row.reason, 'ui-caption'));
          list.append(item);
        }
        if (!state.hand.decisions.length) handBox.append(el('p', '이 핸드에는 플랍 이후의 내 결정이 없습니다.', 'ui-muted'));
        handBox.append(list, el('p', LAB_CHIP_EV_KO, 'ui-caption'));
      }
    }
    // The content.
    lab.replaceChildren();
    if (state.locked) { lab.append(el('p', labError(state.error ?? 'GRID_LOCKED'), 'ui-banner ui-banner--warn')); return; }
    if (!state.spot) { lab.append(el('p', '스팟을 만들면 여기에 풀이가 나옵니다.', 'ui-muted')); return; }
    // A played hand's spot is shown on its own tab, a preset spot on the other two.
    if (Boolean(state.spot.hero) !== (state.mode === 'mine')) {
      lab.append(el('p', state.spot.hero ? '지금 풀어 둔 것은 플레이한 핸드의 스팟입니다. "내 핸드" 탭에서 봅니다.' : state.hand ? '위에서 결정을 고르면 그 스팟을 풉니다. 지금 풀어 둔 프리셋 스팟은 "스팟 풀이"·"트레이너" 탭에 있습니다.' : '', 'ui-muted'));
      return;
    }
    const summary = el('div', null, 'lab-summary ui-card');
    summary.append(cards(state.spot.spec.board));
    for (const line of spotLines(state.spot.spec, state.spot.context)) summary.append(el('p', line));
    lab.append(summary);
    if (state.mode === 'trainer' && !state.spot.hero) {
      const question = state.question;
      if (!question) { lab.append(el('p', solve?.state === 'done' ? '문제를 준비하고 있습니다.' : '풀이가 끝나면 문제가 나옵니다.', 'ui-muted')); return; }
      const who = state.spot.context.positions?.[question.side] ?? '';
      const card = el('div', null, 'lab-question ui-card');
      card.append(el('h2', `내 자리: ${who}`, 'ui-h3'));
      const table = el('p', null, 'lab-node-head');
      table.append(el('span', '보드 '), cards(question.node.board), el('span', ' · 내 패 '), cards(question.hand));
      card.append(table, el('p', question.history.length ? historyLine(question.history, state.spot.context.positions) : '첫 행동입니다.'),
        el('p', `팟 ${bb(question.node.pot)}BB${question.node.toCall > 0 ? ` · 콜 ${bb(question.node.toCall)}BB` : ''}`));
      const choices = el('div', null, 'lab-choices');
      question.node.actions.forEach((action, a) => { const b = button(actionLabel(action, question.node), () => controller.answer(a), 'ui-btn ui-btn--secondary'); b.disabled = Boolean(state.feedback) || state.grading; choices.append(b); });
      card.append(choices);
      lab.append(card);
      if (state.feedback) {
        renderGrade(lab, state.feedback, '고른 행동');
        const node = el('div', null, 'lab-node');
        renderNode(node, { ...state.feedback.node, detail: state.feedbackRows }, { navigate: false, picked: state.feedbackDetail,
          select: (cls) => controller.selectFeedback(cls), key: 'feedback' });
        lab.append(node, button('다음 문제', () => controller.deal(), 'ui-btn ui-btn--primary'), el('p', sessionSummary(state.results), 'ui-caption'),
          el('p', LAB_SAMPLING_KO, 'ui-caption'));
      }
      return;
    }
    if (state.mine) {
      const held = el('p', null, 'lab-node-head');
      held.append(el('span', '내 패 '), cards(state.spot.hero.hand));
      lab.append(held);
      renderGrade(lab, state.mine, '내 선택');
      const chosen = state.spot.hero.chosen;
      if (chosen?.raw !== undefined) lab.append(el('p', `기록된 행동은 ${bb(chosen.raw)}BB까지의 벳·레이즈입니다. 상대가 받을 수 있는 ${bb(chosen.to)}BB까지만 게임에 들어가므로, 모델에서는 그 금액의 올인으로 견줍니다.`, 'ui-caption'));
      lab.append(el('p', LAB_FOCUS_MENU_KO, 'ui-caption'));
    }
    if (!state.node) { if (solve?.state === 'done' && !state.error) lab.append(el('p', '풀이를 불러오고 있습니다.', 'ui-muted')); return; }
    const crumbs = el('nav', null, 'lab-crumbs');
    crumbs.setAttribute('aria-label', '행동 경로');
    crumbs.append(button('처음', () => controller.back(0), 'ui-btn ui-btn--quiet'));
    state.steps.forEach((step, k) => crumbs.append(el('span', '›', 'lab-crumb-sep'), button(step, () => controller.back(k + 1), 'ui-btn ui-btn--quiet')));
    const node = el('div', null, 'lab-node');
    renderNode(node, state.node, { navigate: true });
    lab.append(crumbs, node);
  }

  if (!entry.token) { $('lab-status').textContent = '접속 토큰이 없습니다. 학습실 링크를 다시 열어 주세요.'; return controller; }
  const stopHeartbeat = startReplayHeartbeat({ api, visible: () => doc.visibilityState !== 'hidden' && !state.lost });
  const gateTimer = setInterval(() => { if (doc.visibilityState !== 'hidden') void controller.checkGate(); }, GATE_MS);
  doc.defaultView?.addEventListener('pagehide', () => { controller.dispose(); stopHeartbeat(); clearInterval(gateTimer); }, { once: true });
  void controller.start().then(() => {
    if (!state.presets) return;
    fillForm();
    // Played hands and the play record exist only on a listener that serves the replay library.
    $('tab-mine').hidden = !state.presets.replay;
    if (state.presets.replay) { $('to-replay').href = entry.replayUrl; $('to-replay').hidden = false; }
    if (entry.game && entry.hand && state.presets.replay) void controller.openHand(entry.game, entry.hand);
    else render();
  });
  return controller;
}

if (typeof document !== 'undefined') mountLab();
