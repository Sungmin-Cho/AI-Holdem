// The solver lab page: build a spot, solve it, browse the solution, train on
// it, and compare a played decision with it. All numbers come from the study
// service (/api/lab/*); this file is the page's state and its DOM. Importing
// it without a document does nothing.
import { renderCard } from '../public/card-render.js';
import { startReplayHeartbeat } from './replay-library-state.js';
// The words and view models, all through the module's namespace (#590): this file and lab-format.js may come from two versions, while files are
// being replaced under a running service or where only some were put back. A name imported that is not there keeps the whole page from
// loading, in silence; one read off the namespace is only undefined.
import * as labFormat from './lab-format.js';

// What the page cannot do without, each name written here and nowhere else: one that is not there is noted as it is read, and the page
// then says so and starts nothing (mountLab). What #498 PR-C3 reads as `labFormat.<name>` is left out on purpose: the page is whole
// without it, and asks for none of it.
const missingWords = [];
const { EDITOR_BRUSHES, EXPLOITABILITY_NOTE_KO, LAB_CHIP_EV_KO, LAB_HAND_ANTE_KO, LAB_HAND_PRIZES_KO, LAB_PRIZE_SPOT_KO, ICM_UNIT_KO, accuracyLine, playedAnte, prizesLine, spotUnit, LAB_EDIT_EXPIRED_KO, LAB_EDITED_BADGE_KO, LAB_EDITED_NOTE_KO, LAB_FOCUS_MENU_KO, LAB_HONESTY_KO,
  LAB_FLOP_ELSEWHERE_KO, LAB_FLOP_ESTIMATE_AGAIN_KO, LAB_FLOP_LOCKED_KO, LAB_FLOP_NO_TRAINER_KO, LAB_FLOP_STALLED_KO, LAB_FLOP_STREET_NOTE_KO, LAB_FLOP_UNSOLVED_KO, flopEstimateLines, limitLabel, parseSizes,
  LAB_NOTHING_SOLVED_KO, LAB_RECORD_UNCONFIRMED_KO, LAB_SAMPLING_KO, LAB_STALLED_KO, actionLabel, actionRows, bb, cellBackground, decisionRow, editorCells, evText, gradeView, hidesContent, historyLine,
  handEquityLine, labError, lineLabel, matrixModel, normalizeDraft, parseBoard, pct, potTypeLabel, rangeSize, readLabEntry, reasonText, retryable, sameDraft, serviceLost,
  sessionSummary, solveLine, spotLines, stepLabel, streetLabel, treeLabel, weightLabel,
  LAB_NOT_RECORDED_KO, LAB_SESSION_ONLY_KO, LAB_TRAINER_HISTORY_NOTE_KO, LAB_TRAINER_SAVED_KO, LAB_WINDOW_ONLY_KO, TRAINER_PERIOD_LABELS, trainerHistoryView,
  ICM_NOTE_KO, PF_HONESTY_KO, PF_QUEUE_NOTE_KO, icmBubbleRows, icmRows, pfCellLabel, pfCellSegments, pfClaimView, pfError, pfGrade, pfNodeLabel, pfPositions, preflopPositions, pfProgressLine, pfQuestion, pfSetupKey, pfSetupLabel, icmPayoutLabel,
  FIELD_ICM_NOTE_KO, computeError, fgsView, fieldIcmView, readFgsForm, readFieldIcmForm,
  LAB_BOT_HONESTY_KO, LAB_BOT_SPOT_KO, LAB_BOT_UNREAD_KO, botLabel, botNodeLine, botPhaseLine, botSummaryLines,
  LAB_RARE_VIEWS_KO, LAB_EQUITY_NOTE_KO, LAB_EV_NOTE_KO, LAB_EXPLOIT_SHARES_KO, LAB_FILTER_NOTE_KO, LAB_FLOP_ELSEWHERE_VIEWS_KO, LAB_FLOP_ROW_WAIT_KO, LAB_ICM_SPOT_KO,
  LAB_MINE_CHIP_ONLY_KO, LAB_MINE_CHIP_UNKNOWN_KO, LAB_RANGE_CAVEAT_KO, LAB_VIEWS_READING_KO, LAB_VIEWS_MISSED_KO, LAB_VIEWS_UNREAD_KO, LAB_HAND_READING_KO, LAB_HAND_MISSED_KO, LAB_HAND_UNREAD_KO, LAB_READ_AGAIN_KO, VIEW_LABELS, categoryLabel, flopEstimateNotes, inCategory, valueMatrixModel,
  ANALYSIS_EXPOSURE_KO, ANALYSIS_HONESTY_KO, ANALYSIS_LIVE_KO, ANALYSIS_NONE_KO, ANALYSIS_NO_VALUE_KO, ANALYSIS_OUTDATED_KO, ANALYSIS_RESUME_KO, ANALYSIS_ROUNDED_KO,
  ANALYSIS_SMALL_KO, ANALYSIS_SOURCE_KO, ANALYSIS_STALLED_KO, ANALYSIS_STOP_SENT_KO, ANALYSIS_UNSEEN_KO, LAB_OCCUPIED_KO, analysisAxes, analysisBounds, analysisCauseRows, analysisDecisionView, analysisError, analysisGameLabel,
  LIBRARY_EXPOSURE_KO, LIBRARY_HONESTY_KO, LIBRARY_REPLACE_KO, LIBRARY_SLEEP_KO, LIBRARY_STALLED_KO, LIBRARY_STAR_KO, LIBRARY_STOP_SENT_KO, LIBRARY_WEIGHT_KO, flopCards, libraryBundleRows,
  libraryClassView, libraryCompareView, libraryConfigLabel, libraryConfigs, libraryOrigins, libraryDepths, libraryError, libraryFlopEnd, libraryNodeView, libraryPlace, libraryReportView, libraryRunView, libraryWhole,
  analysisLeakRows, analysisMergedView, analysisOrder, analysisOutcome, analysisReasonRows, analysisRowLabel, analysisRunLine, analysisSummaryView,
  PREFLOP_HONESTY_KO, preflopCells, preflopDetail, preflopError, preflopHistoryLine, preflopSlots, preflopStateLine, preflopSummaryView,
  LAB_LOCK_FULL_KO, LAB_LOCK_HONESTY_KO, LAB_LOCK_NODES, LAB_LOCK_UNGRADED_KO, LAB_TENDENCY_NOTE_KO, lockFrequencies, lockPercents, manualNodeLine, manualSummaryLines, tendencyFill, tendencyRows,
  LAB_THREE_ALLIN_KO, LAB_THREE_ELSEWHERE_KO, LAB_THREE_GAIN_NOTE_KO, LAB_THREE_HONESTY_KO, LAB_THREE_LOCKED_KO, LAB_THREE_NO_COMBO_KO, LAB_THREE_NO_TRAINER_KO, LAB_THREE_STACKS_KO, LAB_THREE_STREET_NOTE_KO,
  gainTable, seatRange, threeEstimateLines, threeFoldedText, threeLineLabel, threePotText, threeSpotLines, threeTakesText, threeTreeLabel, threeTreeName, threeTrioLabel } = new Proxy({}, { get(_none, name) { if (!Object.hasOwn(labFormat, name)) missingWords.push(name); return labFormat[name]; } });
const LAB_FILES_APART_KO = '연구실 파일의 짝이 맞지 않습니다. 파일이 바뀌는 중일 수 있으니 새로 고쳐 주세요. 새로 고쳐도 같으면 학습 서비스를 다시 시작하세요.';

const POLL_MS = 1000;
const POLL_TRIES = 5;
// How many reads in a row may be answered "the solve moved on" before the page stops reading by itself.
const STALE_TRIES = 2;

// How often a flop solve that stands still, or that is not shown, is asked about (#445): what it answers comes from its
// workers, so the page has to hear that it failed.
const FLOP_POLL_MS = 5000;
// How long one request may take: so much more than the service waits for its solver, or, where it does not say, 40 s.
const REPLY_MARGIN_MS = 10_000;
const REPLY_MS = 40_000;

const GATE_MS = 30_000;
// Content is shown for at most this long after the gate last said, conclusively, that it may be.
// (A read that takes longer would be covered before its answer, and read again, for ever. None does: on the largest flops the lab takes
// the longest read of a node took 28 s on one thread, of three players, and 21 s of two, and 6 s on five threads, all on one machine, #599.)
const VIEW_LIMIT_MS = 2 * GATE_MS;
// How many pairs of a game and a seat the tendency count takes (tools/lab-service.js TENDENCY_SEATS), and how many played games
// the panel lists to add seats from (the replay library's page of games at its largest).
const TENDENCY_PICKS = 20;
const TENDENCY_GAME_PAGE = 50;

/**
 * The page's state machine, without a DOM. `api(path, { method, body })`
 * resolves to the response body with `ok` (false with `code` on failure).
 * `onState(state)` is called after every change.
 *
 * Everything this page asks of the service goes through one queue and is
 * asked one at a time: making a spot, starting or continuing a solve,
 * stopping it, the progress poll, the gate check, and every read of content.
 * So no two answers can arrive in an order the page did not choose, and what
 * an operation found on screen when it sent its request is still there when
 * the answer comes: only operations change the spot, the solve and the
 * content. An operation that waited in the queue looks at its premise again
 * when its turn comes (the same spot, solve, revision, question, hand) and
 * does nothing if that has moved on.
 *
 * What the user changes at once, without the service, is small: the tab, the
 * seat, the matrix view, and inside an open range editor the brush, the side
 * and the draft. None of it decides whose content is shown.
 *
 * A cover (the end of the minute since the gate last said "open", the page
 * going out of view, the page coming back) takes the content off the screen
 * until a check made for the view the page is in says "open" while the page is
 * in view (#371). What a content read brings back under a cover (its content,
 * or a refusal that closes a trainer question) is not put in place: if what it
 * was read for is still wanted, it is owed, and the first turn that fills the
 * tab once the cover is lifted reads it again (a read sent meanwhile replaces
 * it; an owed answer is left to a click on its question that waits behind that
 * turn, and stays owed if that click's turn finds the page covered again).
 * Other failures are dealt with as before. What was put in place before a
 * cover stays and is not read again — of a turn or river solve. Of a flop
 * solve nothing stays (see "a flop solve" below).
 */
// What the push/fold and ICM tabs hold. `icm`, `result`, `grid` and `question` are content (they came through the gate and
// come off the screen with it); `solve` is the progress of the solve; `misses` is this window's own review list.
// What the preflop tab holds (#498): `summary`, `node`, `trail` and `picked` are content (they came through the gate and come off the
// screen with it); `solve` is the metadata of the solve shown (no value: its state, phase, iteration and time), which stays through a
// cover, a lock and a tab change, like its stop button.
function newPre() {
  return { solve: null, summary: null, node: null, trail: [], picked: null, error: null, errorAnswer: null, solveError: null, solveAnswer: null, starting: false,
    stalled: false, occupied: null };
}
// What the tab of a tournament's analysis holds (#545). `record` (a game's), `all` (of every game), `ended` (how a run ended), `occupied`
// (whose solve keeps an analysis from starting), an `error` said inside the gate, and what a run says of itself (`run.seen`) are content.
// `run` is the analysis this page can stop: its id, the game once it is known, and `stopSent` once a stop was sent whose answer could
// not be shown. `games` is the play record's list. The rest is how the content is looked at.
const AN_ROWS = 100;
const AN_EMPTY = Object.freeze({ record: null, all: null, error: null, occupied: null, reading: false, picked: null, shown: AN_ROWS, valueless: false, errorOf: null });
function newAn() {
  return { offered: false, games: null, next: null, limit: 25, listing: false, listError: null, gameId: null, ...AN_EMPTY, axis: 'street', ended: null,
    run: null, starting: false, stopping: false, stalled: false };
}
// What the tab of the precomputed library holds (#577). `there` (which items there are, and the batch), a `report`, the reports set
// side by side (`compare`), one `flop`, `occupied` (whose solve keeps a batch from starting) and an `error` said inside the gate are
// content. The page goes on with the configuration and the origin (`from`) picked and with whether there is a batch to stop (`live`; `stopSent`: it was told
// to end, and how it did could not be shown; `live` is null until the service has said). `at` and `picked` are the decision of the flop, and the class, that are looked at.
const LIB_POLL_MS = 5000;
const LIB_READ = Object.freeze({ report: null, compare: null, flop: null, at: 0, picked: null, reading: false });
const LIB_EMPTY = Object.freeze({ there: null, ...LIB_READ, occupied: null, error: null, errorAnswer: null, stalled: false });
// (`chosen`: the configuration is the user's pick, or one that was read.)
function newLib() { return { offered: false, config: null, from: null, chosen: false, live: null, stopSent: false, starting: false, stopping: false, ...LIB_EMPTY }; }
// The items of the help that are about postflop solves (their values count a fold as 0, their distance is a share of the pot): not
// shown on the preflop tab.
const POSTFLOP_HELP = ['help-post-solve', 'help-post-edit', 'help-post-flop', 'help-post-distance', 'help-post-value', 'help-post-gap', 'help-post-novalue', 'help-post-mine'];
// What it says of a spot of three players (#521), in their place.
const THREE_HELP = ['help-three-solve', 'help-three-gain', 'help-three-value', 'help-three-use'];
// A preflop solve in one of these states is live: it is polled, and it can be stopped.
const PRE_LIVE = new Set(['starting', 'running', 'finishing']);
function newPf() {
  return { icm: null, solve: null, result: null, grid: null, nodeKey: null, question: null, graded: null, error: null, busy: false, starting: false, stalled: false, solveError: null, occupied: null, misses: [] };
  // (`misses`: { setup, key, cls, kind, label } — the solve's request it was missed in, the node, the hand class.)
}

// The street whose limits a solve of the spot goes by: a spot of three players by a flop's, whatever its street (#521).
const boundsStreet = (spot) => (spot?.spec?.kind === 'threeway' ? 'flop' : spot?.spec?.street);
// How many iterations a solve of that street may be asked for (the street's own number, from a service that says it).
const maxIterationsOf = (presets, street) => presets?.limits?.streets?.[street]?.maxIterations ?? presets?.limits?.maxIterations ?? 1000;

/**
 * Whether what the page remembers under `key` of the lab's views is of the solve `solveId`: a node view's
 * (`solve|revision|node|class`), the solve's own (`solve|revision|*`), or a trainer question's (an object that names its solve).
 * By the solve exactly: another whose id begins the same is not (#445 PR-D r8).
 */
export const reasonOfSolve = (key, solveId) => (typeof key === 'string' ? key.split('|', 1)[0] === solveId : key?.solveId === solveId);

export function createLabController({ api, onState = () => {}, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id),
  // `now` measures elapsed time: a clock that never goes back (a wall clock can be set back).
  onPaintError = (error) => queueMicrotask(() => { throw error; }), now = () => performance.now(),
  setDeadline = (fn, ms) => setTimeout(fn, ms), clearDeadline = (id) => clearTimeout(id),
  // Called in the step in which what the page shows has to come off it, with what takes it off: `withdraw` (a refused
  // authorization, with its code: everything the service gave), `lock` (a measurement run: the content and the solve),
  // `cover` (the minute is over: the content). The page takes that off the screen there and then, without waiting for
  // (or depending on) the next paint, which draws what is left.
  onWithdraw = () => {},
  // The trainer of the push/fold tab draws its hand with this (a test hands in a fixed one).
  random = () => Math.random(),
  // Whether the page has a place for what is asked with a preflop solve's ranges (#498 PR-C3): an older lab.html has none.
  solvedPage = false }) {
  const state = { mode: 'spot', presets: null, spot: null, solve: null, starting: false, stalled: false, node: null, path: [], steps: [], view: 'strategy', detail: null,
    question: null, feedback: null, feedbackDetail: null, feedbackRows: null, grading: false, results: [], side: null, hand: null, mine: null,
    // Three notices, each cleared by its own kind of success: `error` is about a change (a spot, a solve, a hand,
    // the page as a whole), `readError` about a read of what the tab shows, `progressError` about the solve's
    // progress (it stays with the solve whatever tab is open).
    notice: '', error: null, readError: null, progressError: null, lost: false, locked: false, veiled: false, gateUnknown: false, occupied: null, busy: false, retry: null, retryContent: null,
    // The range editor of the preset spot on screen, or null (see "the range editor" below).
    editor: null,
    // The trainer question's own end: refused for good by the service (LAB_ANSWERED, LAB_QUESTION_GONE), and whether
    // the answer was kept in the trainer record (null: not asked of a service that keeps one).
    questionClosed: null, recorded: null,
    // Whether the service solves a played tournament hand for the prizes of its game, and how close such a solve is: said with
    // its result, `{ solveId, revision, stopped, exploitabilityShare, converged }`.
    handPrizes: false, handAnte: false, accuracy: null,
    // The trainer record's trends (see "the trainer record" below): the summary on screen, the period picked.
    history: null, historyPeriod: '7d', historyLoading: false, historyError: null,
    // The ICM calculator and push/fold tabs (see "the push/fold and ICM tabs" below).
    pf: newPf(),
    // The preflop tab (see "the preflop tab" below).
    pre: newPre(),
    // The tab of a tournament's analysis (see "the analyses of finished tournaments" below).
    an: newAn(),
    // The tab of the precomputed library (see "the precomputed library" below).
    lib: newLib(),
    // The solve asked to stop whose answer has not come (a flop solve hears it when its iteration is over).
    stopping: null,
    // What went with `error`, when the service said why it refused (`reason` and its numbers).
    refused: null,
    // A flop spot's solve before it is started: the settings the user gave it (null: the service's own) and what a solve
    // of the spot takes with them.
    flop: { threads: null, memoryShare: null, estimate: null, estimating: false, error: null },
    // Of a spot of three players (#521), whose range the view `opponent` shows (any of the three, the one who acts too).
    seat: 0,
    // The large-field tab (see "the large-field lane" below): `icm` is content that came through the gate ({ route, answer, refusal }), `icmUi` is
    // the request on its way and the notice of a request that failed.
    icm: null, icmUi: { busy: false, error: null },
    // The lab's views (#445 PR-D; a service that offers them says `labViews: 1`): what the node on screen says besides its
    // strategy (`more`: { extra, equity, equityRefused }), the hand category it is filtered by ({ group, id, at }: the path it was
    // picked at), what a trainer answer's hand says besides its grade (`feedbackMore`), why a played flop decision has no
    // comparison (`mineRefused`), a played hand's flop decisions as the gate let them through (`flopHand`), and why a turn or river
    // spot was refused (`spotRefused`, an answer with its reason).
    more: null, filter: null, feedbackMore: null, mineRefused: null, flopHand: null, spotRefused: null, equityRefused: null,
    // Ranges from a finished preflop solve (#498 PR-C3; see "ranges from a preflop solve" below): a played hand's decisions that may be asked
    // for with them, as the gate let them through (`solvedHand`), the decision whose game is being solved first (`link`), and the end of a solve the
    // form makes its spots from (`source`).
    solvedHand: null, link: null, source: null,
    // Locks set by hand (#487 PR-C): the lock being written for the node on screen ({ at, path, percents, error, revision,
    // iteration, gapShare, filled }), and an opponent's observed tendencies ({ gameId, seats, picked, result, error, reading }).
    lockDraft: null, tendency: { gameId: null, seats: null, picked: [], games: null, gamesError: null, result: null, error: null, reading: false } };
  let queue = Promise.resolve();
  let gateWaiting = null; // the gate check that has not had its turn yet
  let gatePeriod = 0;     // moves each time the page comes back into view, and as the minute of the last "open" ends
  let lastOpen = now();   // when the gate last let something through, conclusively
  let deadline = null;    // the timer that covers the content a minute after that
  let needsLook = null;   // a solve an abandoned read found to have moved on: looked at before it is read again
  let dealsWaiting = 0;   // "next question" clicks that have not had their turn: the empty question is theirs to fill
  let disposed = false;
  let poller = null;
  let watching = 0;      // moves whenever the watch is stopped or restarted: a poll queued for an earlier one is skipped
  let looking = null;    // the watch whose poll came due and waits for its turn
  let turn = 0;          // the selection made last: an earlier one still waiting in the queue is skipped
  let detailing = 0;     // the class picked last in a trainer answer
  let listing = 0;       // the hand asked for last
  let gradingFor = null; // the reservation of the answer being graded: a mark ({ question }) of its own (#371)
  let staleRuns = 0;     // reads answered "the solve moved on" in a row
  let lostBy = null;
  let historyGen = 0;    // moves whenever the trainer record's trends on screen (or on their way) stop applying
  // Covers and what came back under one (#371): the page is out of view (`hide`, until `resume`); the one content
  // read whose answer came after a cover and is still wanted, made again by the next `show()` that sends it; the
  // action a service that keeps the trainer record is known to have taken for a question (it graded it); and the
  // clicks on a choice that wait for their turn (a change takes their reservation, not their place in the queue).
  let away = false;
  let owed = null;
  let took = null;
  const clicks = new Set();
  // The lab's views (#445 PR-D design 3.2, 10): the reads of what they show that wait in the queue or are on their way, by what
  // they are of — a node's views by `refusalKey` (solve, revision, node, class open), a trainer answer's own by its question —, and
  // why the last read of one ended without its values (`viewMisses`: the answer; `solve|revision|*`, of every view of that solve
  // as it stood, when the page heard it gone or failed). Only while a read of exactly the view on screen waits or is out does the
  // view say its values are on their way; otherwise it says why they are not there, with its own way to read them again.
  // (r7: what is said of a view is numbered as it is said, `missSeq`, and the newer of the view's own and its solve's is said; a
  // read that goes out is said of its view only, not of the solve's other views. The reads waiting in the queue are `viewQueue`.)
  const viewReads = new Map();
  const viewMisses = new Map();
  const viewQueue = [];
  let missSeq = 0;
  const allOf = (key) => (typeof key === 'string' ? `${key.split('|', 2).join('|')}|*` : `${key.solveId}|${key.revision}|*`);
  // The view on screen whose values are read: the node's (its class open), or a trainer answer's own.
  const onScreen = (key) => key === state.question || key === refusalKey(state.path, state.detail);
  function counted(key, by) {
    if (key === null || key === undefined) return;
    const n = (viewReads.get(key) ?? 0) + by;
    if (n > 0) viewReads.set(key, n); else viewReads.delete(key);
    // (A view on screen that was not waiting for its values is told, as the read is asked for, that they are on their way.)
    if (by > 0 && n === 1 && onScreen(key)) emit();
  }
  function noteMiss(key, answer) {
    viewMisses.delete(key);
    viewMisses.set(key, { answer, seq: (missSeq += 1) });
    if (viewMisses.size > 256) viewMisses.delete(viewMisses.keys().next().value);
  }
  // A read of `key` goes out: why the last one ended without its values (or what was heard of its solve before) is not said of
  // that view any more. Of the solve's other views it still is.
  function readOut(key) {
    noteMiss(key, null);
    counted(key, 1);
  }
  function viewMissed(key, answer) { noteMiss(key, { ...answer }); }
  // Why the values of `key` are not there: the newer of what was said of that view and what was heard of its solve.
  function missOf(key) {
    const own = viewMisses.get(key);
    const all = viewMisses.get(allOf(key));
    return (!all || (own && own.seq > all.seq) ? own : all)?.answer ?? null;
  }
  // Whether a read of `key` waits in the queue (or is being made): a selection's until a later one supersedes it (it is skipped
  // then); a trainer answer's own; a `show` not yet begun, as long as no selection waits before it (the screen changes first)
  // and it would read that view as the page stands (`shownViews`, the conditions `show` reads them under).
  function queuedFor(key) {
    let ahead = false;
    for (const read of viewQueue) {
      if (read.about === SHOWN) { if (!read.started && !ahead && shownViews() === key) return true; continue; }
      if (read.live && !read.live()) continue;
      if (read.about === key) return true;
      if (read.live) ahead = true;
    }
    return false;
  }
  /** What the view of `key` says while its values are not on the page: that they are on their way, or why not. */
  const viewWait = (key) => (viewReads.has(key) || queuedFor(key) ? { reading: true, missed: null } : { reading: false, missed: missOf(key) });
  // What the views on screen say of their reads, to paint them again when a read queued or superseded changes it.
  const screenWaits = () => [refusalKey(state.path, state.detail), state.question].map((key) => Boolean(key) && (viewReads.has(key) || queuedFor(key))).join();
  // The solve this page last started, shown or not: the one it may ask the service to replace.
  let ownSolveId = null;
  // The push/fold solve this page holds (the last one the service accepted): one solve of either kind lives at a time, so a start
  // of the other kind names this one as the replacement. Moved by whichever kind was accepted last.
  let pfHeld = null;
  // The live preflop solve this page holds (the last one the service started for it): a start of another kind names it. A start that the
  // service answers from a result it already has (a hit) replaces nothing and does not move it.
  let preHeld = null;
  // A flop solve (see "a flop solve" below): moves whenever what the page knew of it is put away; the node last asked for;
  // and the settings the solve this page holds was started with.
  let flopGen = 0;
  let flopWanted = null;
  let flopSettings = null;
  // The large-field lane (see below): `restrictGen` moves only when a restriction takes everything off (a lock, a refused authorization, the
  // page left); `icmTicket` whenever what the lane holds stops applying (another run, the tab left); `restricting` from the step in which
  // the lane hears a measurement restriction until the queue has applied it.
  let restrictGen = 0;
  let icmTicket = 0;
  let restricting = false;
  // A painter that throws is reported, but does not stop the state machine half-way (a flag set before the paint
  // would never be cleared).
  // A paint is never interrupted by a refusal: one heard while the page is being painted (by something the paint set
  // off) is held until that paint is over, and takes effect at the first of the next request, the next answer looked
  // at, or the microtask after — before the browser can show anything, and before anything is sent.
  let painting = 0;
  let unpainted = false; // whether the last paint failed
  let heldRefusal = null;
  const emit = () => {
    if (disposed) return;
    painting += 1;
    try { onState(state); unpainted = false; } catch (error) { unpainted = true; onPaintError(error); } finally { painting -= 1; }
  };
  function takeHeldRefusal() {
    if (painting || heldRefusal === null) return;
    const code = heldRefusal;
    heldRefusal = null;
    heard(code);
  }
  const GONE = { ok: false, code: 'DISPOSED' };
  // A `show` waiting in the queue, as what it reads: whichever view of the tab it will read when its turn comes (`queuedFor`).
  const SHOWN = Symbol('show');
  // What an operation says that changed nothing of what is on screen: the page is not painted again for it.
  const NOTHING_NEW = Symbol('nothing new');
  // Runs `op` after everything asked before it; an operation never overlaps another.
  // (`about`: the view this operation reads, if it is one that reads what the tab shows — a `show` (SHOWN: whichever view it
  // will read), a selection (`live`: until a later one supersedes it), a trainer answer's own read —, a read of it in the queue
  // from now until it is over: `queuedFor`.)
  function enqueue(op, about = op === show ? SHOWN : null, live = null) {
    const read = about === null ? null : { about, live, started: false };
    if (read) {
      const before = screenWaits();
      viewQueue.push(read);
      // (A view on screen that was not waiting for its values is told, as the read is asked for, that they are on their way.)
      if (screenWaits() !== before) emit();
    }
    const unqueue = () => { if (read && viewQueue.includes(read)) viewQueue.splice(viewQueue.indexOf(read), 1); };
    const run = queue.then(async () => {
      if (read) read.started = true;
      if (disposed) { unqueue(); return; }
      let said;
      try { said = await op(); } finally { unqueue(); follow(); if (said !== NOTHING_NEW || about !== null) emit(); }
    });
    queue = run.catch(() => {});
    return run;
  }
  // A refused authorization is final for this page (the link has to be opened again): asking again with the same
  // credentials changes nothing, so nothing more is sent.
  const authLost = () => lostBy === 'UNAUTHORIZED' || lostBy === 'FORBIDDEN';
  // The service is lost for `code`. Whatever goes wrong afterwards (a request that was on its way times out, say), a
  // refused authorization stays the reason: nothing turns it back into a connection that may come back.
  // A refused authorization takes everything the service gave the page off it, in the very step in which the refusal
  // becomes known (see withdraw()).
  function lose(code) {
    state.lost = true;
    if (authLost()) return;
    lostBy = code;
    if (authLost()) withdraw();
  }
  // An answer that restricts the page further (a measurement run is open, the drill cannot be read, the gate says
  // "locked") takes effect even after the authorization was refused: the content has to come off all the same.
  // (A restricting code counts on a failure only; "locked" as a successful answer is the gate's alone: on any other
  // route, or on a success, such an answer is nothing of the kind.)
  const GATE = '/api/lab/gate';
  const restricts = (answer, route) => (answer?.ok === false && hidesContent(answer.code)) || (route === GATE && answer?.ok === true && answer.locked === true);
  // An answer as its caller uses it, looked at once more in the caller's own turn (the keepalive can be refused
  // between the answer's arrival and this turn): after the page was left nothing is used, and after a refused
  // authorization nothing but a restriction is.
  function usable(answer, route = null) {
    if (disposed || answer?.code === 'DISPOSED') return GONE;
    takeHeldRefusal();
    if (authLost() && !restricts(answer, route)) return { ok: false, code: lostBy };
    return answer;
  }
  // One request. After the page was left nothing is sent and no answer is used. `about` names the solve a request is about
  // when its body does not (a trainer answer names its question); it is not sent.
  async function ask(path, options) {
    if (disposed) return GONE;
    takeHeldRefusal();
    if (authLost()) return { ok: false, code: lostBy };
    const { about = null, ...sent } = options ?? {};
    let answer;
    try { answer = await api(path, options ? sent : options); } catch { answer = { ok: false, code: 'CONNECTION' }; }
    if (disposed) return GONE;
    takeHeldRefusal();
    // Refused while this request was on its way (the keepalive, another request): final. The reply is not handed to
    // anyone, unless it restricts the page further. (Its caller looks again in its own turn: `usable`.)
    if (authLost() && !restricts(answer, path)) return { ok: false, code: lostBy };
    // The service answered: a connection that was lost is back, and the notice that said so goes with it.
    if (answer.code !== 'CONNECTION' && lostBy === 'CONNECTION') { lostBy = null; state.lost = false; for (const slot of ['error', 'readError', 'progressError']) if (state[slot] === 'CONNECTION') state[slot] = null; }
    // A lost authorization takes effect here, whoever asked and whether or not the answer is still wanted (a reply
    // that arrives after its request was superseded is dropped by its caller): everything the service gave comes off
    // the page, and nothing more is sent. The caller still puts up its own notice.
    if (answer.code === 'UNAUTHORIZED' || answer.code === 'FORBIDDEN') lose(answer.code);
    // The solve on screen heard to be gone or failed, by any request about it, whoever asked and whatever the caller does with
    // the answer: what the lab's views read of it comes off the page here, and only here (#445 PR-D design 10). Its node stays
    // where it always did (what else goes is the caller's, as on main).
    if (heardGone(path, sent.body, about, answer)) dropViews(answer);
    return answer;
  }
  // Whether an answer says that the solve on screen is gone or failed: a request that names it (in its body, as a trainer
  // answer's `about`, or as the id of a progress read), or its spot (the service always knows the live solve's spot, so a spot
  // it does not know is a solve it no longer has).
  function heardGone(path, body, about, answer) {
    if (answer?.code !== 'LAB_NOT_FOUND' && answer?.code !== 'LAB_FAILED') return false;
    const solve = state.solve;
    if (typeof solve?.solveId !== 'string') return false;
    const progressOf = path.startsWith('/api/lab/solve?') ? new URLSearchParams(path.slice(path.indexOf('?') + 1)).get('id') : null;
    return [about, progressOf, body?.solveId].includes(solve.solveId) || (typeof body?.spotId === 'string' && body.spotId === solve.spotId);
  }

  const NO_CONTENT = { node: null, path: [], steps: [], detail: null, question: null, feedback: null, feedbackDetail: null, feedbackRows: null, mine: null, grading: false,
    questionClosed: null, recorded: null, botSummary: null, lockBases: null, more: null, feedbackMore: null, mineRefused: null, equityRefused: null, accuracy: null };
  // Whatever was being read for the screen as it was is no longer wanted: a read still waiting is skipped, and the
  // retry and the notice of one that failed go with it (so a retry that is on offer is always one that still applies).
  // (The retry of a read of the push/fold, the preflop or the analysis tab is not of that screen: its tab lets go of it, `dropTabRetry`.)
  const tabsOwn = () => (state.retryContent?.of ? state.retryContent : null);
  function supersede() {
    turn += 1;
    detailing += 1;
    gradingFor = null;
    state.grading = false;
    state.retryContent = tabsOwn();
    if (!state.stalled) state.readError = null;
  }
  function clearContent() {
    // (What the views say may be a refusal with its numbers, or what their reads met, with no values: r8 check. A played decision's
    // comparison is of the solve too.)
    const viewed = Boolean(state.mine || state.more || state.feedbackMore || state.equityRefused) || viewMisses.size > 0;
    supersede();
    Object.assign(state, NO_CONTENT);
    viewMisses.clear();
    owed = null;
    // (What the lab's views said comes off the screen in this step, whatever paints next: dropViews.)
    if (viewed) offScreen('views');
  }
  // What the lab's views read of the solve on screen goes, of a turn or river solve too: the solve failed, or was replaced
  // (#445 PR-D design 10). It is read again by the next read that succeeds.
  // (`answer`: what was heard of the solve, said in their place until a read of one of them goes out.)
  function dropViews(answer = null) {
    const solveId = state.solve?.solveId;
    let forgot = false;
    if (typeof solveId === 'string') {
      // (What the reads of the solve met may be what a view says, a refusal's numbers with it, with no values on screen: it comes
      // off the screen in this step too, whatever paints next; r8 check.)
      if (answer) { forgot = [...viewMisses.keys()].some((key) => reasonOfSolve(key, solveId)); viewMissed(`${solveId}|${state.solve.revision}|*`, answer); }
      // (The page itself asks to replace that solve: what its reads met goes too, a refusal's numbers with it — they come of the
      // solve's reach, as its values do — and is not said again without a read; r8.)
      else for (const key of [...viewMisses.keys()]) if (reasonOfSolve(key, solveId)) { viewMisses.delete(key); forgot = true; }
    }
    // (The solve is no longer there, another one in its place: a played decision's comparison with it goes too, with the node it was
    // made at. Its tab compares it again, and hears that. Of a solve that failed the comparison stays, as its node does.)
    const compared = Boolean(answer && answer.code !== 'LAB_FAILED' && state.spot?.hero && state.mine);
    if (compared) Object.assign(state, { mine: null, node: null, path: [], steps: [], detail: null, accuracy: null });
    if (!compared && !forgot && !state.more && !state.feedbackMore && !state.equityRefused) return;
    // (A refusal of the equities says how long they would take at a node of that solve: it goes with them.)
    Object.assign(state, { more: null, feedbackMore: null, equityRefused: null });
    offScreen('views');
  }
  // A played hand's flop decisions (#445 PR-D design 8.3) passed the gate like content: a cover, a lock, leaving the tab, another
  // hand and a refused authorization take them off at once (the hand's turn and river decisions stay, as they always did), and a
  // list on its way when that happened is not put on screen. They are asked for again as the tab shows the hand again.
  let flopHandGen = 0;
  // (The list of the decisions that may be asked for with a preflop solve's ranges goes by the same rules, and with it which game a decision has no
  // solve of: #498 PR-C3. `flopHandGen` is then the view a request for such a spot was made in, too.)
  function dropFlopHand() {
    flopHandGen += 1;
    if (!state.flopHand && !state.solvedHand) return;
    state.flopHand = null;
    state.solvedHand = null;
    offScreen('views');
  }
  const unwatch = () => { watching += 1; if (poller) { clearTimer(poller); poller = null; } };
  // The page stops asking about the solve by itself (progress could not be read, or its reads keep being answered
  // "the solve moved on"): no poll, no automatic read, until the user says "look again" or the solve is replaced.
  // (Of a flop solve nothing it was told stays: it asks no more, so nothing would tell it that this is not so any more. Why
  // it stopped stays said, and the way to look again.)
  function stall() {
    unwatch();
    const { readError, progressError } = state;
    if (isFlop()) unseeFlop();
    Object.assign(state, { stalled: true, readError, progressError });
  }
  // A measurement run is open (or the drill's state cannot be read): everything comes off the screen.
  function lockScreen(code) {
    // (A batch that was told to go before this says nothing of one that another page began since.)
    if (!state.locked) state.lib.stopSent = false;
    unwatch();
    dropReachRefusal();
    clearContent();
    dropFlopHand();
    clearHistory();
    clearPf();
    // (A preflop solve's content comes off; its metadata and its stop stay, as a flop solve's do.)
    clearPreContent();
    clearAn();
    clearLib();
    restrictGen += 1;
    clearIcm();
    // A cover that is on stays on: only the gate saying "open" to a check of this view takes it off.
    // A flop solve is not let go of: it goes on, it can be stopped, and it is asked about until its status comes again.
    // What was known of it is.
    const flop = isFlop() && state.solve ? { spot: state.spot, solve: state.solve } : { spot: null, solve: null };
    Object.assign(state, { ...flop, starting: false, stalled: false, occupied: null, retry: null, locked: true, error: code, refused: null, readError: null, progressError: null, editor: null });
    unseeFlop();
    offScreen('lock');
    follow();
  }
  // What locked the page is over.
  function unlock() {
    if (!state.locked) return;
    state.locked = false;
    if (hidesContent(state.error)) state.error = null;
  }
  function offScreen(kind) { try { onWithdraw(kind, kind === 'withdraw' ? lostBy : null); } catch (error) { onPaintError(error); } }
  // A refused authorization: the page keeps nothing the service gave it (the spot and its solve, what was read of
  // them, a question and its grades, this window's practice, a played hand's decisions, the editor), and no retry,
  // since asked again with the same credentials nothing can succeed. What is left is the preset list and the notice.
  // Taken in the step in which the refusal becomes known, before anything is painted again: whatever the page held,
  // painted or not, cannot be shown for the first time by the refusal's own paint, and nothing new is put in after it
  // (`ask` sends nothing more, `usable` hands on only a restriction, and a restriction empties the screen too).
  function withdraw() {
    unwatch();
    revokeEditor();
    clearContent();
    dropFlopHand();
    Object.assign(state, { spot: null, solve: null, starting: false, stalled: false, occupied: null, retry: null, retryContent: null, results: [], hand: null,
      notice: '', error: null, readError: null, progressError: null, editor: null });
    clearHistory();
    clearPf();
    clearPre();
    resetAn();
    resetLib();
    restrictGen += 1;
    clearIcm();
    Object.assign(state, { link: null, source: null });
    state.pf.misses = [];
    unseeFlop();
    Object.assign(state, { stopping: null, refused: null });
    flopWanted = null;
    offScreen('withdraw');
  }
  function failure(code, slot = 'error') {
    if (code === 'DISPOSED') return;
    if (hidesContent(code)) { lockScreen(code); return; }
    // Off the page already if the refusal came through `ask`, and taken off once more here, whatever a caller put in
    // place meanwhile; then the notice that says so, in the caller's slot.
    if (code === 'UNAUTHORIZED' || code === 'FORBIDDEN') { lose(code); withdraw(); state[slot] = code; return; }
    // The solve is gone: what is left to say is about the spot, which has to be solved again.
    // (Unless that slot holds the notice of a change that is waiting to be retried: that one stays with its button.)
    if (code === 'LAB_NOT_FOUND') { unwatch(); state.stalled = false; clearContent(); Object.assign(state, { solve: null, starting: false, progressError: null }); slot = state.retry ? 'readError' : 'error'; }
    state[slot] = code;
    if (serviceLost(code)) lose(code);
  }
  // A request that names the flop on screen (its spot or its solve) failed: one that says that the solve or the spot is gone takes
  // the flop's place back to where a spot is made (`flopLost`); anything else is what `failure` says. (A request about the whole
  // lab, or about something else, is heard as `failure` hears it, as on main: what is left of a flop on screen goes when a request
  // about it hears so. It cannot start anything meanwhile: told to go on with a solve that is not live, the service starts nothing.)
  // (A start that was refused because the solve before it would not go down, LAB_STUCK, says what to do about it. The service has let go
  // of that solve by then, and the look after it hears that it is gone: the page takes the solve off, and what to do stays said, #601.
  // With no solve on screen there was none to look after: what is gone then is something else, and is said to be.)
  const staysStuck = () => state.error === 'LAB_STUCK' && state.solve !== null;
  function failureAbout(code, slot = 'error') {
    if (code === 'LAB_NOT_FOUND' && isFlop()) { flopLost(); return; }
    const stuck = code === 'LAB_NOT_FOUND' && staysStuck();
    failure(code, slot);
    if (stuck) state.error = 'LAB_STUCK';
  }
  // A change the service was too busy for keeps a way to make it again, for as long as its premise holds.
  function refuse(code, again, valid = () => true, about = 'spot') {
    if (retryable(code)) { state.error = code; state.retry = { again, valid, about }; } else failure(code);
  }
  // The same of a change about a flop. Why it was refused was said of the flop, and goes with it (`unseeFlop`); if the
  // flop has left the screen since (`current`), only that it was refused is said, with the way to ask again.
  // (`asked`: of a request about three players, what it asked for: threeAsked.)
  function refuseFlop({ answer, current, asked = null }, again, valid) {
    const { code } = answer;
    if (code === 'LAB_NOT_FOUND') { failureAbout(code); return; }
    if (retryable(code) || hidesContent(code) || serviceLost(code)) { refuse(code, again, valid); return; }
    if (!current) { state.error = asked ? 'THREE_LATE' : 'FLOP_LATE'; state.retry = { again, valid: valid ?? (() => true), about: 'spot' }; return; }
    failure(code);
    state.refused = asked ? { ...answer, asked } : answer;
    // (It came through the gate just now, and is on the screen for as long as what the gate let through may be.)
    opened();
  }
  // (A solve against a bot has content once it has ended, its best responses made: not while it stands between phases.)
  const readable = () => !state.starting && state.solve?.state === 'done' && (state.solve.iteration ?? 0) >= 1 && state.solve.spotId === state.spot?.spotId
    && (!state.solve.exploit || state.solve.exploit.phase === 'done');
  // A played hand's spot belongs to the "my hands" tab, a preset spot to the other two.
  // A played hand's spot is shown under the hand it came from.
  const ofListedHand = () => Boolean(state.hand && state.spot?.origin && state.spot.origin.gameId === state.hand.gameId && state.spot.origin.handNo === state.hand.handNo);
  // Whether the spot on screen is the one the open tab (and, for a played hand, the listed hand) is about.
  // (A flop spot is on the spot tab only: the trainer asks nothing on the flop.)
  // (With the lab's views a flop spot is on the trainer tab too: viewsOn.)
  const onItsTab = () => Boolean(state.spot) && (state.spot.hero ? state.mode === 'mine' && ofListedHand() : isFlop() ? flopTab() : state.mode !== 'mine');
  const visible = () => onItsTab() && !state.veiled && !state.locked;
  const here = () => ({ spotId: state.spot?.spotId, solveId: state.solve?.solveId, revision: state.solve?.revision });
  const same = (at) => at.spotId === state.spot?.spotId && at.solveId === state.solve?.solveId && at.revision === state.solve?.revision;
  const reading = (extra) => ({ solveId: state.solve.solveId, revision: state.solve.revision, ...extra });

  // ---- a flop solve (#445) ------------------------------------------------------------------------------------------
  // What a flop solve answers comes from its workers, not from a copy laid beside them, and all of it, its progress
  // included, passes the gate: while a measurement run is open the service says GRID_LOCKED to everything about it. So the
  // page shows of a flop only what it has just been told, by three rules:
  // - a flop is on the screen in one state only (`flopShown`): on the spot tab, neither covered nor locked. Whatever takes
  //   it out of that state puts away, in that very step and by one function (`unseeFlop`), everything the page was told of
  //   it: the solve's progress (it is `unseen` from then on), the node, what a solve takes, the numbers of a refusal.
  // - the answer to every request about a flop is heard by one function (`hearing`), which tells whether the flop has been
  //   on the screen all along (`current`). Of an answer that is not, no number is used: only which solve it is and whether it
  //   runs, and what a refusal says of the page as a whole. What is drawn next was asked for since.
  // - it is asked about for as long as it is there, standing still or not (`follow`): one that failed answers nothing any
  //   more, and what was read of it goes. Off the screen it is not asked about at all (`watched`).
  // (Another view or another node of a flop that is on the screen is no such step: the node goes, and is read again.)
  // Of a turn or river solve nothing of this is so: it goes by the rules it had.
  // (A flop that was refused is on the screen by what the refusal said, whatever spot there is, or none.)
  const isThree = () => state.spot?.spec?.kind === 'threeway';
  // What a flop's rules are for: a flop spot, and one of three players whatever its street (#521).
  const isFlop = () => isThree() || state.spot?.spec?.street === 'flop';
  const saysFlop = () => isFlop() || state.refused !== null;
  const isUnseen = () => state.solve?.state === 'unseen';
  const goesOn = (solve) => solve?.state === 'running' || solve?.state === 'starting';
  // Whether the service offers the lab's views (#445 PR-D): the views of a node, the flop's trainer and played decisions,
  // tournament spots from the form. A page served by an older service (which reads the same files) asks for none of it.
  const viewsOn = () => state.presets?.labViews === 1;
  // Whether a node of the spot on screen has them: one of three players has none (the service refuses them of it), so none is asked
  // for, waited for or drawn.
  const nodeViews = () => viewsOn() && !isThree();
  // The tab a flop is on the screen from: a played hand's on its own tab under its hand, a preset's on the spot tab and, with the
  // lab's views, the trainer's. (Three tabs hold what a flop solve said: the node, a trainer question, a played decision's
  // comparison. Whatever takes the flop off the screen takes all of it: unseeFlop.)
  // (`three`: a spot of three players is on the spot tab only, as the form that makes one is.)
  const presetTab = (three) => state.mode === 'spot' || (!three && viewsOn() && state.mode === 'trainer');
  const flopTab = () => (state.spot?.hero ? state.mode === 'mine' && ofListedHand() : presetTab(isThree()));
  const flopShown = () => flopTab() && !state.veiled && !state.locked;
  // Whether a solve of the flop spot on screen may be started from this page: one with the settings as they are was told to
  // fit. Every way to start one asks this, and only this (the button, the one that takes another solve's place, a start that
  // waits to be retried); going on with a solve is no start.
  const flopStartable = () => isFlop() && state.flop.estimate?.fits === true;
  // Whether the flop solve `going` may be told to go on from this page: while it is the one on screen, where it stands is known,
  // and it has not failed. It goes on by its id and its new target alone (the settings are those it was started with): the
  // service goes on with that solve if it is live, and if it is not, starts or ends nothing and says it is not found.
  const flopGoesOn = (going) => state.solve?.solveId === going && state.solve.state !== 'unseen' && state.solve.state !== 'failed';
  function clearEstimate() {
    flopAsked += 1;
    Object.assign(state.flop, { estimate: null, estimating: false, error: null });
  }
  let flopAsked = 0; // moves with every estimate asked for or put away: an earlier one's answer is dropped
  // The node on screen, and a read on its way to it, are over; which one was wanted is remembered.
  function dropFlopNode() {
    supersede();
    owed = null;
    Object.assign(state, { node: null, path: [], steps: [], detail: null, more: null, equityRefused: null, accuracy: null });
  }
  // Everything a flop solve said on any tab: the node and its views, a trainer question whether it was answered or not (its
  // cards, the play before it, its grade; it is never shown again, and a new one is dealt as the flop comes back), and a played
  // decision's comparison or why it has none (#445 PR-D design 7.2, 10).
  function dropFlopContent() {
    dropFlopNode();
    Object.assign(state, { question: null, feedback: null, feedbackDetail: null, feedbackRows: null, feedbackMore: null, grading: false, questionClosed: null, recorded: null,
      mine: null, mineRefused: null });
  }
  // What was known of the solve goes; which it is, and (`runs`) whether it was running when last heard of, stays.
  function unseeSolve(solve = state.solve) {
    unwatch();
    const { solveId, spotId, runs = goesOn(solve) } = solve;
    Object.assign(state, { solve: { solveId, spotId, state: 'unseen', runs }, stalled: false, progressError: null });
  }
  /** The flop leaves the screen (or the page has no business showing it): everything known of it is put away. */
  function dropRefused() {
    if (!state.refused) return;
    if (state.error === state.refused.code) state.error = null;
    state.refused = null;
  }
  function unseeFlop() {
    flopGen += 1;
    clearEstimate();
    dropRefused();
    if (!isFlop()) return;
    dropFlopContent();
    if (state.editor) state.editor.error = null;
    if (state.solve) unseeSolve();
  }
  /**
   * Taken as a request is sent: what hears its answer, in the turn of whoever uses it (as `usable` does). It gives
   * { answer, current }, `current` when the answer may be shown: of a turn or river solve always, of a flop as said above.
   * `here`: whether what was said to a request that makes a spot may be said on the page: on a tab with its form (`formTab`),
   * whatever spot is installed. That one may be of another tab (a played hand's, say), and `current` is about its tab.
   */
  function hearing(flop, formTab = flopTab) {
    if (!flop) return (raw) => ({ answer: usable(raw), current: true, here: true });
    const gen = flopGen;
    return (raw) => {
      const answer = usable(raw);
      // It came through the gate just now: a run that had locked the page is over.
      if (answer.ok && gen === flopGen && flopTab() && !state.veiled) { opened(); unlock(); }
      const open = gen === flopGen && !state.veiled && !state.locked;
      return { answer, current: open && flopTab(), here: open && formTab() };
    };
  }
  // Whether the solve on the page may be asked about on a timer. A flop's only from its place on the screen, neither from
  // another tab nor under a cover: every look takes the drill lock, which a measurement run writes its answers under. (While
  // the page is locked it is asked about there: the answer says that the run is over.) As it comes back it is asked about.
  const watched = () => !isFlop() || (flopTab() && !state.veiled);
  // Looked after when an operation is over: a flop solve that is there has its next look coming, whatever became of the
  // last one. (One that is due waits for its turn: no other is put in its place meanwhile.)
  function follow() {
    if (poller || looking === watching || disposed || authLost() || !isFlop() || !state.solve || state.solve.state === 'failed' || state.starting || state.stalled) return;
    watch(0);
  }
  // The solve answered that it failed: nothing it said before holds, whoever asked.
  function flopFailed() {
    unwatch();
    if (!flopShown()) { state.solve.runs = false; return; }
    clearContent();
    flopWanted = null;
    Object.assign(state, { solve: { solveId: state.solve.solveId, spotId: state.solve.spotId, state: 'failed' }, stalled: false, progressError: null });
    // (What solving it again takes is asked for, if that is not known any more.)
    void enqueue(show);
  }
  // The flop solve on screen, or its spot, is gone: the service said so of either (it always knows the spot of the solve it
  // has), or this page's push/fold solve took the solve's place (`notice` null: nothing to say of that). The flop's place goes
  // back to where a spot is made, and nothing of that spot is asked about, offered or retried any more: no estimate, no start
  // nor its retry, no going on, no taking another solve's place, no editor. The form keeps what it held, so the same spot is
  // made again from what it holds (a random board is drawn again; edited ranges are edited again). Whichever request heard of
  // it, this is what is done, and all of it. What this page holds of that solve goes with it — its id as the page's own, a
  // push/fold notice that names it — and nothing else: another solve of the page's, a turn's or a river's, is still its own.
  function flopLost(notice = staysStuck() ? 'LAB_STUCK' : isThree() ? 'THREE_LOST' : 'FLOP_LOST') {
    if (!isFlop()) return;
    const lost = state.solve?.solveId ?? null;
    if (lost !== null && ownSolveId === lost) ownSolveId = null;
    if (lost !== null && state.pf.occupied?.id === lost) state.pf.occupied = null;
    if (lost !== null && state.pre.occupied?.id === lost) state.pre.occupied = null;
    unwatch();
    staleRuns = 0;
    clearContent();
    unseeFlop();
    flopWanted = null;
    flopSettings = null;
    Object.assign(state, { spot: null, solve: null, starting: false, stalled: false, stopping: null, occupied: null, retry: null, editor: null,
      notice: '', error: notice, refused: null, readError: null, progressError: null });
    offScreen('lost');
  }
  /** What a solve of the flop spot takes with the settings as they are: asked for whenever it is not known. */
  async function estimateNow() {
    if (!isFlop() || !visible() || state.flop.estimate || state.flop.error || authLost()) return;
    const mine = (flopAsked += 1);
    const spotId = state.spot.spotId;
    state.flop.estimating = true;
    emit();
    const hear = hearing(true);
    const { answer, current } = hear(await ask('/api/lab/estimate', { method: 'POST', body: { spotId, ...settingsGiven() } }));
    if (answer.code === 'DISPOSED') return;
    if (!answer.ok && (hidesContent(answer.code) || answer.code === 'UNAUTHORIZED' || answer.code === 'FORBIDDEN')) { failure(answer.code, 'readError'); return; }
    if (answer.code === 'LAB_NOT_FOUND') { if (state.spot?.spotId === spotId) flopLost(); return; }
    // (Other settings since, or the flop has left the screen: it is asked for again as it is wanted.)
    if (!current || mine !== flopAsked) return;
    state.flop.estimating = false;
    if (!answer.ok) { state.flop.error = isThree() ? { ...answer, asked: threeOnScreen() } : answer; if (serviceLost(answer.code)) lose(answer.code); return; }
    state.flop.estimate = answer.estimate;
  }
  // What a request about three players asks for, for the words of its refusal: the street and the tree, and what is solved of them
  // (null from a service that does not say: threeTakesText), of spots with a side pot on their own (`sideTakes`).
  function threeAsked(street, tree) {
    const { takes, depths } = state.presets?.threeway ?? {};
    const of = (list) => { const taken = list?.[street]?.[tree]; return taken ? { ...taken, depths: depths[street] } : null; };
    return { players: 3, street, tree, takes: of(takes), sideTakes: of(takes?.sidePots) };
  }
  // Whether the service plays for side pots: it then says of which spots.
  const threeSidePots = () => Boolean(state.presets?.threeway?.takes?.sidePots);
  const threeOnScreen = () => (isThree() ? threeAsked(state.spot.spec.street, state.spot.context.tree) : null);
  const settingsGiven = () => ({ ...(state.flop.threads === null ? {} : { threads: state.flop.threads }), ...(state.flop.memoryShare === null ? {} : { memoryShare: state.flop.memoryShare }) });
  /** Asks once more what a solve of the flop spot takes, after that was refused. */
  function estimateAgain() {
    if (disposed || authLost() || !isFlop() || state.flop.estimate || !state.flop.error) return Promise.resolve();
    clearEstimate();
    emit();
    return enqueue(estimateNow);
  }
  /** How many threads (`threads`) or what share of the memory (`memoryShare`) a flop solve may take; null is the service's own. */
  function setFlop(key, value) {
    if (disposed || authLost() || !['threads', 'memoryShare'].includes(key) || state.flop[key] === value) return Promise.resolve();
    state.flop[key] = value;
    clearEstimate();
    emit();
    return enqueue(estimateNow);
  }
  // Whether the settings are those the solve on screen was started with (another setting is another solve).
  const flopAsStarted = () => flopSettings !== null && flopSettings.threads === state.flop.threads && flopSettings.memoryShare === state.flop.memoryShare;
  // How long a request about a solve of that street may take: what the service itself waits for its solver, and for a
  // solve's turn when one is asked for. (A service that does not say so waits no longer than the page always did.)
  // (Every request a flop solve or one of three players answers waits for a turn too: a stop for a start to end, a long read for the
  // one before it, and each may take minutes, #600.)
  function patience(street, { queued = false } = {}) {
    const limits = state.presets?.limits;
    const replyMs = limits?.streets?.[street]?.replyMs;
    return Number.isFinite(replyMs) ? { waitMs: replyMs + REPLY_MARGIN_MS + (queued ? limits.queueMs ?? 0 : 0) } : {};
  }

  function start() {
    return enqueue(async () => {
      const presets = usable(await ask(asksSolved ? '/api/lab/presets?solvedRanges=1' : '/api/lab/presets'));
      if (!presets.ok) { failure(presets.code); return; }
      state.presets = presets;
      // Whether the service analyses finished tournaments is said by its health (the presets are as they were): asked once, and of
      // a service with a play record only. One that does not say so, or cannot be asked, is not asked for an analysis.
      if (presets.replay !== true) return;
      emit();
      const health = usable(await ask('/api/health'));
      if (health.code === 'UNAUTHORIZED' || health.code === 'FORBIDDEN') { failure(health.code); return; }
      state.an.offered = health.ok && [1, 2].includes(health.capabilities?.labAnalysis);
      state.lib.offered = health.ok && health.capabilities?.labLibrary === 1;
      // (So is whether it solves a played tournament hand for the prizes of its game: one that does not say so is not asked to.)
      state.handPrizes = health.ok && health.capabilities?.labHandPrizes === 1;
      // (And whether it takes a hand with a big-blind ante.)
      state.handAnte = health.ok && health.capabilities?.labHandAnte === 1;
    });
  }

  // ---- changes: a spot, a solve --------------------------------------------------------------------------------
  // One change at a time, from the click on: a second click while one is under way does nothing.
  function change(premise, run) {
    // (After a refused authorization nothing is asked any more: a change would only take down what is on screen.)
    if (state.busy || disposed || authLost()) return Promise.resolve();
    state.busy = true;
    // A change comes after every selection made before it: one still on its way is not shown.
    supersede();
    emit();
    return enqueue(async () => {
      try {
        // Looked at again in its turn: an authorization refused while it waited leaves what is on screen as it is.
        if (!premise() || authLost()) return;
        Object.assign(state, { retry: null, error: null, refused: null, spotRefused: null });
        await run();
      } finally { state.busy = false; }
    });
  }
  // The settings of `state.flop` are those of a solve of `flopFor` players, whatever became of the spot they were given for; the other
  // number's wait here (#521).
  let flopFor = 2;
  let flopOther = { threads: null, memoryShare: null };
  // A new spot takes the screen: nothing of the one before it stays, and its solve is no longer followed.
  function install(spot) {
    unwatch();
    staleRuns = 0;
    state.stalled = false;
    clearContent();
    // The spot came through the gate just now.
    opened();
    const { estimate = null, ...made } = spot;
    clearEstimate();
    flopWanted = null;
    // A spot of another number of players: its solve's settings are those last given for as many, and what was picked of the nodes
    // (a view, a seat) is not carried over.
    const players = made.spec?.kind === 'threeway' ? 3 : 2;
    if (players !== flopFor) {
      const { threads, memoryShare } = state.flop;
      Object.assign(state.flop, flopOther);
      flopOther = { threads, memoryShare };
      flopFor = players;
      Object.assign(state, { view: 'strategy', seat: 0 });
    }
    Object.assign(state, { spot: made, solve: null, starting: false, stopping: null, occupied: null, locked: false, notice: '', progressError: null, editor: null, filter: null });
    // (What it takes as the service would solve it by itself: with settings of the user's own it is asked for again.)
    if (isFlop() && state.flop.threads === null && state.flop.memoryShare === null) state.flop.estimate = estimate;
  }
  // A turn or river spot is solved as soon as it is made; a flop spot shows first what that takes, and is solved when told.
  async function begun() {
    if (isFlop()) { await show(); return; }
    await begin({});
  }
  /** Makes a preset spot and solves it (a flop: shows what solving it takes). `form` holds the preset fields; `board` null draws a random one. */
  function build(form) {
    // A spot of a preflop solve (`preflop` in the form, #498 PR-C3) is asked for in the view it was asked from, whatever its street: once that is left,
    // covered or locked, or another source chosen, it is not sent, and what comes of it is not used.
    const solved = form.preflop !== undefined;
    const gen = flopHandGen;
    const { source } = state;
    const wanted = () => !solved || (gen === flopHandGen && state.source === source && !state.veiled && !state.locked);
    return change(wanted, async () => {
      state.notice = '스팟을 만들고 있습니다.';
      emit();
      // (`three`: what is asked for of three players. It is made, and why it was refused is said, on the form's own tab.)
      const three = form.players === 3 ? threeAsked(form.street, form.tree) : null;
      const flop = three !== null || form.street === 'flop';
      const onTab = () => presetTab(three !== null);
      const hear = hearing(flop, onTab);
      // (A bot to solve against is the solve's, not the spot's: it is not sent with the spot.)
      const { exploit = null, ...spotForm } = form;
      const { answer: made, current, here } = hear(await ask('/api/lab/spot', { method: 'POST', body: spotForm }));
      state.notice = '';
      if (!wanted()) { heardLate(made); return; }
      // A change voids the selections before it. This one did not take the screen: what the tab shows of the solve
      // that is still there is read again.
      if (!made.ok) {
        const again = () => build(form);
        // (What it says is of that solve: it came through the gate just now, and leaves the screen with what else the gate let through, as a refusal of a
        // flop does. The preflop solve may be gone: the solve on screen, if any, is not what was asked about.)
        if (solved && !retryable(made.code) && !hidesContent(made.code) && !serviceLost(made.code)) {
          const gone = made.code === 'LAB_NOT_FOUND';
          if (gone) Object.assign(state, { source: null, error: 'SOURCE_GONE' }); else failure(made.code);
          state.refused = gone ? { ...made, code: 'SOURCE_GONE' } : made;
          opened();
        } else if (solved) refuse(made.code, again, wanted);
        // (Making a spot names none: that the lab is closed is heard as on main. Why it was refused is said on a tab with the form;
        // of two players also where the spot on screen may be spoken of: a flop is asked for again from a played hand's tab too.)
        else if (flop && made.code !== 'LAB_NOT_FOUND') refuseFlop({ answer: made, current: here || (!three && current), asked: three }, again, three ? onTab : wanted);
        else {
          refuse(made.code, again, wanted);
          // (Why a turn or river spot was refused, as the service said: a tournament spot's stacks or prizes, its depth.)
          if (!retryable(made.code) && typeof made.reason === 'string') state.spotRefused = made;
        }
        void enqueue(show);
        return;
      }
      // (What a flop of two players takes is asked for once more where the spot before it was of another tab, as it was.)
      install({ spotId: made.spotId, spec: made.spec, context: made.context, hero: null, form, exploit: flop ? null : exploit, estimate: (three ? here : current) ? made.estimate : null });
      await begun();
    });
  }
  // Starts, continues or replaces the solve of the spot on screen. A flop solve goes on (`going`: its id) by its id and its new
  // target alone; a turn's or a river's goes on as it is started, by its spot.
  async function begin({ iterations, replace, going = null, locks = null, basis = null }) {
    const spotId = state.spot.spotId;
    const flop = isFlop();
    const three = threeOnScreen();
    // (What waits to be retried holds for the spot it was asked of; of a flop, a start as `flopStartable` says, going on as
    // `flopGoesOn` says.)
    const valid = () => state.spot?.spotId === spotId && (!flop || (going === null ? flopStartable() : flopGoesOn(going)));
    // A flop start carries the settings as they are; a solve that goes on carries none.
    const asked = flop && going === null ? { threads: state.flop.threads, memoryShare: state.flop.memoryShare } : null;
    // While the solve is asked to move, nothing of the revision that stood is shown or asked for, and the poll of
    // the solve as it stood is over.
    unwatch();
    staleRuns = 0;
    state.stalled = false;
    clearContent();
    // (Whatever comes of it, what is shown next of a flop solve is what it says after this. One that is told to go on may run
    // from here on, whether its answer is heard or not: it can be stopped until it says that it does not.)
    if (flop && state.solve) unseeSolve(going !== null ? { ...state.solve, runs: true } : state.solve);
    Object.assign(state, { starting: true, progressError: null });
    emit();
    const named = replace ?? ownSolveId ?? pfHeld ?? preHeld;
    // Every request to start, go on with or replace the solve of a spot names the bot it is solved against, if any: the
    // same spot without it is another solve (#487).
    const bot = flop ? null : state.spot.exploit ?? null;
    const body = going !== null ? { spotId, solveId: going, ...(iterations ? { iterations } : {}) } : { spotId, ...(iterations ? { iterations } : {}),
      ...(asked?.threads == null ? {} : { threads: asked.threads }), ...(asked?.memoryShare == null ? {} : { memoryShare: asked.memoryShare }), ...(named ? { replace: named } : {}),
      ...(bot ? { exploit: { policyId: bot.policyId, side: bot.side } } : {}), ...(locks ? { locks } : {}), ...(basis ? { basis } : {}) };
    const hear = hearing(flop);
    const { answer: started, current } = hear(await ask('/api/lab/solve', { method: 'POST', ...patience(boundsStreet(state.spot), { queued: true }), body }));
    state.starting = false;
    if (started.code === 'DISPOSED') return;
    // (Asked again as it was asked: a start with the settings as they are by then, going on with that same solve. A start with
    // locks is asked again with them, and its basis: without them it would be another solve — #487 PR-C.)
    const again = () => (going !== null ? goOn(going, iterations) : locks ? change(() => state.spot?.spotId === spotId, () => begin({ iterations, replace, locks, basis }))
      : solve({ iterations, replace }));
    if (!started.ok) {
      if (started.code === 'LAB_OCCUPIED') {
        state.occupied = started.solve ?? {};
        // (Another solve holds the place: the one on screen was replaced, and what the views read of it goes — design 10.)
        if (typeof started.solve?.solveId === 'string' && started.solve.solveId !== state.solve?.solveId) dropViews(started);
      }
      else if (started.code === 'CONNECTION' && state.solve) {
        // The answer was lost, not the request: the service may well have taken it. Ask where the solve stands
        // (now: the write is in doubt); what the tab shows is read as an operation of its own, behind what waits.
        state.readError = started.code;
        // (Only if the service was heard: when that look fails too, the poll it armed brings the tab back, and
        // nothing is read meanwhile from a revision that may be gone.)
        if (await progress(state.solve.solveId, 0, { thenShow: false })) void enqueue(show);
        return;
      } else if (started.code === 'CONNECTION') {
        // The same for a first start, but there is no solve id to ask about: starting again finds the solve the
        // service may have started for this spot, or starts it.
        Object.assign(state, { error: started.code, retry: { again, valid, about: 'spot' } });
        lose(started.code);
      } else if (flop) refuseFlop({ answer: started, current, asked: three }, again, valid);
      else {
        refuse(started.code, again, valid);
        // (Why locks were refused, as the service said: #487 PR-C.)
        if (locks && !retryable(started.code) && typeof started.reason === 'string') state.spotRefused = started;
        if (state.veiled || state.locked) dropReachRefusal();
      }
      // A solve that was not continued is still what it was: followed if it runs (another tab may have continued
      // it), shown if it stands.
      // (As an operation of its own: a gate check that was waiting has its turn first.)
      if (goesOn(state.solve)) watch(0); else void enqueue(show);
      return;
    }
    ownSolveId = started.solve.solveId;
    if (going === null) flopSettings = asked;
    // (a push/fold solve this page held was replaced by this start: its poll, its content and its id go with it, and what the user asked
    // of its tab since keeps its turn, #535)
    if (pfHeld !== null || state.pf.solve) pfReplaced();
    // (and a preflop one likewise)
    if (preHeld !== null || state.pre.solve) preReplaced();
    noOffers();
    Object.assign(state, { solve: asProgress(started.solve), stopping: null });
    // (It left the screen while it was asked for: nothing of it is shown until it is asked about again.)
    if (!current) { unseeSolve(); return; }
    if (goesOn(started.solve)) watch(0);
    else await show();
  }
  /** Starts the solve of the spot on screen: after a refusal, or to take another tab's place (`replace`). */
  function solve({ iterations, replace } = {}) {
    const spotId = state.spot?.spotId;
    // (Of a flop, a start only, as `flopStartable` says, as it is pressed and again as its turn comes.)
    const may = () => state.spot?.spotId === spotId && (!isFlop() || flopStartable());
    if (!spotId || !may()) return Promise.resolve();
    return change(may, () => begin({ iterations, replace }));
  }
  // Tells the flop solve `going` to go on once more, after a refusal (its retry, made only while that may be, `begin`'s
  // `valid`): as `flopGoesOn` says again as its turn comes.
  function goOn(going, iterations) {
    const spotId = state.spot?.spotId;
    return change(() => state.spot?.spotId === spotId && flopGoesOn(going), () => begin({ iterations, going }));
  }
  function more() {
    // From the tab (and the hand) that shows the solve's spot only.
    if (!state.solve || state.solve.state !== 'done' || !onItsTab()) return Promise.resolve();
    const spotId = state.spot.spotId;
    const id = state.solve.solveId;
    // "More of this solve": it holds for the solve wherever a poll finds it by the time its turn comes, and the
    // target is counted from there.
    return change(() => state.spot?.spotId === spotId && state.solve?.solveId === id && state.solve.state === 'done' && onItsTab(), () => {
      // A solve that never iterated goes on to the default target; any other one to about twice what it has done.
      const iterations = (state.solve.iteration ?? 0) < 1 ? undefined
        : Math.min(maxIterationsOf(state.presets, boundsStreet(state.spot)), Math.max(state.solve.iteration * 2, state.solve.target + 100));
      // A solve with locks set by hand goes on as itself only when asked with those locks, all kept, and its id (#487 PR-C).
      const held = heldLocks();
      return begin({ iterations, going: isFlop() ? id : null, ...(held.length > 0 ? { locks: held.map((path) => ({ path, frequencies: null })), replace: id } : {}) });
    });
  }
  // ---- locks set by hand (#487 PR-C) ----------------------------------------------------------------------------
  // The decisions the solve on screen holds locked by hand (its progress says them), as paths.
  const heldLocks = () => (Array.isArray(state.solve?.locks?.paths) ? state.solve.locks.paths : []);
  const samePath = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const heldAt = (path) => heldLocks().some((held) => samePath(held, path));
  // A played hand whose decision of the host's is locked by hand: it has no comparison, and its nodes are read as a spot's are,
  // with the views asked of them (#487 PR-C, astra c3).
  const heldHero = () => Boolean(state.spot?.hero) && !state.mine && !state.mineRefused && heldAt(state.spot.hero.path);
  // Whether the node on screen may be locked: a turn or river solve in chips, of no bot, standing with content.
  // (Only of a service that takes locks: an older one says nothing of them and would refuse the request — #487 PR-C.)
  const lockable = () => state.presets?.locks === 1 && !isFlop() && !tournament() && !state.spot?.exploit && !state.solve?.exploit && readable();
  /** Opens the lock of the node on screen, filled with its overall frequencies now. */
  function openLock() {
    const node = state.node;
    // (A solve that holds as many locks as it may takes no other: the request would be refused for its form — astra c3.)
    if (!lockable() || node?.kind !== 'decision' || heldAt(state.path) || heldLocks().length >= LAB_LOCK_NODES) return;
    // (A line too rare to show a strategy of has none to start from: its inputs start empty — cd2.)
    const percents = lockPercents(node.overall);
    state.lockDraft = { at: lockKey(), path: [...state.path], percents: percents ? percents.map(String) : node.actions.map(() => ''), error: null, unfilled: false, filled: null,
      revision: state.solve.revision, iteration: state.solve.iteration ?? null, gapShare: state.solve.exploitabilityShare ?? null };
    emit();
  }
  const lockKey = () => `${state.solve?.solveId}|${state.solve?.revision}|${JSON.stringify(state.path)}`;
  // Why a lock was refused, when it says something of the basis's reaches (no hand of it reaches the decision, how long the
  // decision's equities would take): content, as a refusal of the views is (`dropViews`). It goes with a cover or a lock, and
  // one heard while the page is covered or locked is not put on the screen (c2).
  const reachRefusal = (answer) => answer?.reason === 'lock-unreached' || answer?.reason === 'equity-cost';
  function dropReachRefusal() {
    if (!reachRefusal(state.spotRefused)) return;
    if (state.error === state.spotRefused.code) state.error = null;
    state.spotRefused = null;
  }
  // The lock being written, while it is of the node on screen, of the solve and revision it was opened on.
  const lockDraft = () => (state.lockDraft && state.lockDraft.at === lockKey() ? state.lockDraft : null);
  function closeLock() { state.lockDraft = null; emit(); }
  function setLockPercent(a, text) { const draft = lockDraft(); if (!draft) return; draft.percents[a] = text; draft.error = null; draft.filled = null; }
  // The tendency read is no longer the one a lock being written was filled from (seats picked or let go of, a reading again,
  // refused or not): the numbers stay as they are, and are no longer said to be of it (c2). Nor is why it filled nothing said any
  // more (`unfilled`); what is wrong with the numbers written is of them, and stays.
  function tendencyGone() {
    const draft = state.lockDraft;
    if (!draft) return;
    draft.filled = null;
    if (draft.unfilled) Object.assign(draft, { error: null, unfilled: false });
  }
  /** Fills the lock being written with the opponent's observed tendency (design 4.7): an input, to be changed before it is set. */
  function fillLock() {
    const draft = lockDraft();
    if (!draft || !state.tendency.result || state.node?.kind !== 'decision') return;
    const filled = tendencyFill(state.tendency.result, state.node, draft.path);
    if (filled.error) Object.assign(draft, { error: filled.error, unfilled: true, filled: null });
    else Object.assign(draft, { percents: filled.percents.map(String), error: null, unfilled: false, filled: { scope: filled.scope, n: filled.cell.n } });
    emit();
  }
  /** Locks the node on screen at the frequencies written, and solves again (the solve on screen is the basis, and is replaced). */
  function lockNode() {
    const draft = lockDraft();
    if (!draft) return Promise.resolve();
    const made = lockFrequencies(draft.percents);
    if (made.error) { Object.assign(draft, { error: made.error, unfilled: false }); emit(); return Promise.resolve(); }
    const spotId = state.spot.spotId;
    const id = state.solve.solveId;
    const kept = heldLocks().map((path) => ({ path, frequencies: null }));
    const { path, revision } = draft;
    return change(() => state.spot?.spotId === spotId && state.solve?.solveId === id && state.solve.revision === revision && lockable(), () => {
      state.lockDraft = null;
      return begin({ locks: [...kept, { path, frequencies: made.frequencies }], basis: { revision }, replace: id });
    });
  }
  /** Lets go of the lock at `path`: the solve is solved again with the others, or with none. */
  function unlockNode(path) {
    const spotId = state.spot?.spotId;
    const id = state.solve?.solveId;
    if (!spotId || !id || !heldAt(path)) return Promise.resolve();
    const rest = heldLocks().filter((held) => !samePath(held, path)).map((held) => ({ path: held, frequencies: null }));
    return change(() => state.spot?.spotId === spotId && state.solve?.solveId === id && state.solve.state === 'done' && heldAt(path), () => {
      return begin({ replace: id, ...(rest.length > 0 ? { locks: rest } : {}) });
    });
  }
  // The iterations of the solve the lock at `path` was made from, as the service keeps them with the lock.
  const lockedFrom = (path) => {
    const at = Array.isArray(state.lockBases) ? state.lockBases.find((one) => samePath(one.path, path))?.iteration : null;
    return Number.isSafeInteger(at) ? at : null;
  };
  // ---- an opponent's observed tendencies (#487 PR-C) --------------------------------------------------------------
  // Pairs of a game and one of its seats, of one game or several (design 4.7): a pick stays as another game's seats are looked
  // at, and a result is of the pairs it was read for, so it goes when they change. What restricts the page is heard whatever
  // was asked for since, and only an answer the gate let through renews the minute (`opened`).
  const pickedKey = (picked) => JSON.stringify(picked.map(({ gameId, playerId }) => [gameId, playerId]));
  /** The played games of the replay library, to add another game's seats from (design 4.7; the replay page's own list). */
  function tendencyGames() {
    const t = state.tendency;
    t.gamesError = null;
    emit();
    return enqueue(async () => {
      // (Not the lab's: the list is not said through its gate, and renews nothing.)
      const answer = usable(await ask(`/api/replays/games?offset=0&limit=${TENDENCY_GAME_PAGE}`));
      if (!answer.ok) { t.gamesError = answer; emit(); return; }
      // Those that have finished hands (a game the library cannot read has no count).
      t.games = (Array.isArray(answer.games) ? answer.games : []).filter((game) => game.completedHandCount > 0)
        .map(({ gameId, savedAt, completedHandCount }) => ({ gameId, savedAt, hands: completedHandCount }));
      emit();
    });
  }
  /** The seats of a played game one may count, for the tendency panel. */
  function tendencyGame(gameId) {
    const t = state.tendency;
    Object.assign(t, { gameId, seats: null, error: null });
    emit();
    if (!gameId) return Promise.resolve();
    return enqueue(async () => {
      if (t.gameId !== gameId) return;
      const answer = usable(await ask(`/api/lab/tendency-seats?game=${encodeURIComponent(gameId)}`));
      if (!answer.ok && hidesContent(answer.code)) { failure(answer.code); emit(); }
      if (t.gameId !== gameId) return;
      if (!answer.ok) { t.error = answer; emit(); return; }
      opened();
      t.seats = { list: answer.seats, hands: answer.hands, running: answer.running === true };
      emit();
    });
  }
  function pickTendencySeat(playerId, on) {
    const t = state.tendency;
    const seat = t.seats?.list.find((one) => one.playerId === playerId);
    if (!t.gameId || !seat) return;
    const rest = t.picked.filter((one) => !(one.gameId === t.gameId && one.playerId === playerId));
    if (on && rest.length >= TENDENCY_PICKS) return;
    t.picked = on ? [...rest, { gameId: t.gameId, playerId, name: seat.name }] : rest;
    t.result = null;
    tendencyGone();
    emit();
  }
  function dropTendencySeat(gameId, playerId) {
    const t = state.tendency;
    t.picked = t.picked.filter((one) => !(one.gameId === gameId && one.playerId === playerId));
    t.result = null;
    tendencyGone();
    emit();
  }
  /** Counts the public actions of the seats picked (POST /api/lab/tendency). */
  function readTendency() {
    const t = state.tendency;
    if (t.picked.length === 0 || t.reading) return Promise.resolve();
    const seats = t.picked.map(({ gameId, playerId }) => ({ gameId, playerId }));
    const key = pickedKey(t.picked);
    t.reading = true;
    t.error = null;
    emit();
    return enqueue(async () => {
      try {
        const answer = usable(await ask('/api/lab/tendency', { method: 'POST', body: { seats } }));
        if (!answer.ok && hidesContent(answer.code)) failure(answer.code);
        if (pickedKey(t.picked) !== key) return;
        // (A reading again that is refused takes off the one before: the game may have been resumed since — c2.)
        tendencyGone();
        if (!answer.ok) { t.error = answer; t.result = null; return; }
        opened();
        const { ok: _ok, ...result } = answer;
        t.result = result;
      } finally { t.reading = false; emit(); }
    });
  }
  function stop() {
    const id = state.solve?.solveId;
    // (A flop solve that is starting is stopped too, and one the page may not see.)
    const stoppable = () => state.solve?.solveId === id && (state.solve.state === 'running' || (isFlop() && (state.solve.state === 'starting' || isUnseen())));
    if (!id || !stoppable() || state.stopping === id) return Promise.resolve();
    return enqueue(async () => {
      if (!stoppable()) return;
      const flop = isFlop();
      // It hears it when the iteration under way is over, which on a flop takes a while.
      if (flop) { state.stopping = id; emit(); }
      try {
        const hear = hearing(flop);
        const { answer: stopped, current } = hear(await ask('/api/lab/stop', { method: 'POST', ...(flop ? patience('flop', { queued: true }) : {}), body: { solveId: id } }));
        if (stopped.code === 'DISPOSED') return;
        // (A flop's says where the solve stands, as the answer to a look does; a turn's or a river's next look says it.)
        if (state.stopping === id) state.stopping = null;
        if (stopped.ok) { if (flop && state.solve?.solveId === id) await stands(stopped.solve, { current }); return; }
        if (flop && stopped.code === 'LAB_FAILED' && state.solve?.solveId === id) { flopFailed(); return; }
        failureAbout(stopped.code, 'readError');
      } finally { if (state.stopping === id) state.stopping = null; }
    });
  }

  // ---- progress -------------------------------------------------------------------------------------------------
  // Asks for progress one second after the last answer came back (a request can take seconds on some hosts). The
  // poll belongs to the solve on screen: it ends when another spot takes the screen or the solve is gone.
  function watch(failures) {
    unwatch();
    if (disposed || state.stalled || !watched()) return;
    const id = state.solve.solveId;
    const mine = watching;
    // A poll that waited in the queue while the watch was stopped or started anew is not made.
    poller = setTimer(() => { poller = null; looking = mine; return enqueue(() => { if (mine !== watching) return undefined; looking = null; return progress(id, failures); }); },
      isFlop() && !goesOn(state.solve) ? FLOP_POLL_MS : POLL_MS);
  }
  // One look at where the solve stands. One lost request does not end the watch; after several in a row the page
  // stops asking by itself and says so (`stalled`), with a way to look again that nothing else takes away.
  async function progress(id, failures, { thenShow = true, quiet = false } = {}) {
    // (Whoever wants it asked — a start whose answer was lost, a look asked for by hand that waited its turn —: not from elsewhere.)
    if (state.solve?.solveId !== id || state.stalled || !watched()) return false;
    const flop = isFlop();
    // (A notice up now may be taken down by the answer itself, however little it says.)
    const noticed = state.lost || state.progressError !== null;
    const hear = hearing(flop);
    const { answer, current } = hear(await ask(`/api/lab/solve?id=${id}`));
    if (answer.code === 'DISPOSED') return false;
    if (flop && answer.code === 'LAB_FAILED') { flopFailed(); return false; }
    if (!answer.ok) {
      if (answer.code === 'LAB_NOT_FOUND' || answer.code === 'UNAUTHORIZED' || answer.code === 'FORBIDDEN' || hidesContent(answer.code)) { failureAbout(answer.code, 'progressError'); return false; }
      // A look made on the side (for a read nobody waits for) says nothing when it fails; the next read will.
      if (quiet) return false;
      state.progressError = answer.code;
      if (failures + 1 >= POLL_TRIES) stall(); else watch(failures + 1);
      return false;
    }
    // Standing still as it stood, with all there is to show of it on screen.
    // (A paint that failed since left less there than that.)
    if (flop && !unpainted && current && answer.solve.state === 'done' && sameStand(answer.solve) && state.node
      && !noticed && (state.flop.estimate || state.flop.error)) return NOTHING_NEW;
    return stands(answer.solve, { current, thenShow });
  }
  // A played hand's solve for the prizes: how close it is, and how it ended, are kept with its result (`state.accuracy`). Of a flop's
  // the service says them in its progress as well: they are not kept from there.
  const forPrizes = () => Boolean(state.spot?.hero) && tournament();
  const asProgress = (solve) => (forPrizes() && Object.hasOwn(solve, 'exploitabilityShare')
    ? { ...solve, stopped: null, exploitabilityBb: null, exploitabilityShare: null, measuredAt: null, converged: false } : solve);
  // Whether the solve stands as the page knows it: what its status says of how it ended (a flop's does) is what was read with its result.
  const sameStand = (solve) => JSON.stringify(asProgress(solve)) === JSON.stringify(state.solve)
    && (solve.stopped == null || !state.accuracy || (solve.stopped === state.accuracy.stopped && solve.exploitabilityShare === state.accuracy.exploitabilityShare));
  /** What was said of it with the result on screen, of the solve as it stands; null when nothing was. */
  const accuracy = () => (state.accuracy && state.accuracy.solveId === state.solve?.solveId && state.accuracy.revision === state.solve?.revision ? state.accuracy : null);
  // What the service says of where the solve on screen stands takes the place of what was known of it.
  async function stands(solve, { current = true, thenShow = true } = {}) {
    const flop = isFlop();
    if (flop && solve.state === 'failed') { flopFailed(); return false; }
    if (!current) { state.solve.runs = goesOn(solve); return false; }
    // Content read from another revision than the one the solve is at now is not its content any more. (Nor is what was read of a
    // solve for the prizes that went on since and got no further: how it ended is part of its result.)
    if (solve.revision !== state.solve.revision || solve.state !== 'done' || (forPrizes() && !sameStand(solve))) clearContent();
    Object.assign(state, { solve: asProgress(solve), stalled: false, progressError: null });
    // (What was read of a flop solve as it stood before goes now, not with the answer to the next request.)
    if (flop) emit();
    if (goesOn(solve)) { watch(0); if (flop) await estimateNow(); return true; }
    // It stands: nothing is left to watch (but a flop solve, which can still fail: `follow`).
    if (!flop) unwatch();
    if (solve.state === 'done' && thenShow) await show();
    return true;
  }
  /** Looks again at a solve whose progress could not be read. */
  function recheck() {
    const id = state.solve?.solveId;
    if (!id || authLost()) return Promise.resolve();
    unwatch();
    staleRuns = 0;
    Object.assign(state, { stalled: false, readError: null, progressError: null, retryContent: tabsOwn() });
    emit();
    return enqueue(() => progress(id, 0));
  }

  // ---- content --------------------------------------------------------------------------------------------------
  // Puts on screen what the tab shows of a solve that stands still, if it is not there yet.
  // A solve that an abandoned read found to have moved on is looked at, quietly, before anything is read from it.
  // The obligation stays until the service has been heard: a look that fails is made again before the next read.
  async function look() {
    if (!needsLook || needsLook !== state.solve?.solveId) { needsLook = null; return false; }
    const id = needsLook;
    const before = state.solve.revision;
    if (await progress(id, 0, { thenShow: false, quiet: true })) needsLook = null;
    return state.solve?.solveId !== id || state.solve.revision !== before || state.solve.state !== 'done';
  }
  async function show() {
    if (isPfMode()) { await pfShow(); return; }
    if (state.mode === 'preflop') { await preShow(); return; }
    if (state.mode === 'analysis') { await anShow(); return; }
    if (state.mode === 'library') { if (!state.lib.stalled) await libLook(libGen); return; }
    // The large-field tab reads nothing: what it holds is drawn from the state when the cover is lifted.
    if (state.mode === 'fieldIcm') return;
    // A played hand's flop decisions, on its tab, once the gate lets them through (whatever spot there is).
    if (flopListWanted()) await flopListNow();
    if (solvedListWanted()) await solvedListNow();
    // What the page knew of a flop solve was put away: it is asked about first, and shown from what it says now.
    if (isFlop() && isUnseen()) { if (flopShown()) await progress(state.solve.solveId, 0); return; }
    if (state.stalled) return;
    if (isFlop()) await estimateNow();
    await look();
    if (!readable() || !visible() || state.stalled) return;
    // A read that failed and waits for the user is not made again behind their back.
    if (state.retryContent) return;
    // A read whose answer came after a cover, and is still wanted, is made now, in place of the tab's own. Only a turn
    // that sends it takes it: one that finds the page covered (returned above) leaves it for the next.
    if (owed) {
      const debt = owed;
      // (An answer owed for a question that a click, waiting behind this turn, is to answer is left to that click.)
      if (debt.valid() && debt.waiting?.()) return;
      owed = null;
      if (debt.valid()) { await debt.redo(); return; }
    }
    // What is read for the tab as it is now is not shown if the tab is left meanwhile.
    const mine = turn;
    const latest = () => mine === turn;
    // (A service or a flop solve started before #542 has no comparison of a hand outside its range: the range's node is read instead.)
    if (state.spot.hero) {
      // A flop's comparison made again (its view or filter changed), or refused for a hand outside the range, goes back to where
      // the user was on its tree afterwards.
      const place = isFlop() && flopWanted?.solveId === state.solve.solveId ? flopWanted : null;
      const away = place && (JSON.stringify(place.path) !== JSON.stringify(state.spot.hero.path) || place.detail !== null);
      const back = () => goNow(place.path, place.steps, state.view !== 'opponent' ? place.detail : null, latest);
      if (state.mineRefused) {
        if (!state.node) await (away ? back() : goNow(state.spot.hero.path, state.spot.hero.line.map((step) => stepLabel(step)), null, latest));
        return;
      }
      // (A decision of the host's that is locked by hand is not compared: its strategy was set, not solved — #487 PR-C. Its node
      // is read instead.)
      if (heldAt(state.spot.hero.path)) {
        if (!state.node) await goNow(state.spot.hero.path, state.spot.hero.line.map((step) => stepLabel(step)), null, latest);
        // (Its views not all there — a view picked while the page was covered, or gone with a failure: read now, as a spot's are.)
        else if (viewsMissing()) await goNow(state.path, state.steps, state.view !== 'opponent' ? state.detail : null, latest);
        return;
      }
      if (!state.mine) {
        await compareNow(latest, { views: !away });
        if (away && (state.mine || state.mineRefused) && latest()) await back();
        return;
      }
      // A comparison kept on screen whose views are not (they went with a failure, or their read was refused or left): read now.
      if (viewsMissing()) await moreNow(state.path, latest);
      return;
    }
    if (state.mode === 'trainer') { if (!state.question && !dealsWaiting) await dealNow(latest); return; }
    // A node kept on screen whose views are not all there (their read was left with the tab, or they went with a failure):
    // read now, with what the view asks of it (design 3.2, 10).
    if (state.node) {
      if (viewsMissing()) await goNow(state.path, state.steps, state.view !== 'opponent' ? state.detail : null, latest, null, state.view === 'opponent');
      return;
    }
    const at = isFlop() && flopWanted?.solveId === state.solve.solveId ? flopWanted : { path: [], steps: [], detail: null };
    await goNow(at.path, at.steps, state.view !== 'opponent' ? at.detail : null, latest);
  }
  /**
   * One read of content, inside an operation. Null when there is nothing to show: the page was left, the solve
   * moved on (it is then looked at again), a measurement run is open, or the request failed (`again` is kept for
   * the retry button when the service was merely busy). What it brings is put on screen by `install`, in the turn in
   * which it is found usable and still `valid`, and only if no cover came while it was on its way: then, if still
   * wanted, it is owed, and `redo` makes it again once the cover is lifted (#371). `arrived` hears every success;
   * `waiting` says whether the read, owed, is to be left to a click that is waiting its turn. `grading` is the answer
   * reservation this read may release. `missed` hears why a read failed (or was refused) that the caller does not install,
   * of the view it was of, wanted still or not (r7: a view superseded may stay on screen); `about` is that view, owed.
   */
  async function content(route, body, again, valid, install, { detail = false, own = [], refuse = () => {}, final = [], redo, arrived = () => {}, waiting = null, grading = null,
    solveId = body.solveId, missed = () => {}, about = null } = {}) {
    // A read sent now is newer than the one owed, if any: that one was sent before the cover, and whatever has its
    // turn since queued after it (or is the owed read itself, made again).
    owed = null;
    const flop = isFlop();
    const hear = hearing(flop);
    const { answer, current } = hear(await ask(route, { method: 'POST', body, about: solveId, ...(flop ? patience('flop', { queued: true }) : {}) }));
    const release = () => { if (grading && gradingFor === grading) { gradingFor = null; state.grading = false; } };
    if (answer.code === 'DISPOSED') return null;
    // Content reads are sent only on an uncovered page, and nothing lifts a cover while one is on its way (only a gate
    // check's own turn does): an answer that finds the page covered was asked for in a view that has ended since.
    // It is not put in place. If it is still wanted, it is owed, and its retry and notice go (the read went through).
    const owe = () => {
      state.retryContent = null;
      if (!state.stalled) state.readError = null;
      owed = { valid, redo, waiting, about };
    };
    if (!answer.ok) {
      // A failure that is about the whole page is acted on whoever asked.
      if (hidesContent(answer.code) || answer.code === 'LAB_NOT_FOUND' || answer.code === 'UNAUTHORIZED' || answer.code === 'FORBIDDEN') { failureAbout(answer.code, 'readError'); return null; }
      // A flop solve that failed: nothing read of it holds any more, whoever asked for this and however long ago.
      // (A trainer answer names its question, not the solve: the solve is the question's.)
      if (answer.code === 'LAB_FAILED' && flop && solveId === state.solve?.solveId) { flopFailed(); emit(); return null; }
      // (Of a turn or river solve that failed, what the lab's views read of it went in `ask`, whoever asked and whether or not
      // the read is still wanted (design 10, dd4): it is shown again only after a read that succeeds. Its node stays.)
      if (answer.code === 'LAB_FAILED' && solveId === state.solve?.solveId) emit();
      // (Of a flop that has left the screen since: what is wanted of it is asked for as it comes back.)
      if (!current) return null;
      // A refusal the caller answers itself (no retry: asking again gets the same answer), in this same turn.
      if (own.includes(answer.code)) {
        staleRuns = 0;
        release();
        if (state.veiled) { if (valid()) owe(); return null; }
        if (valid()) refuse(answer.code, answer); else missed(answer);
        // Painted in this turn too, like content that is installed: a refusal heard later never paints it first.
        emit();
        return null;
      }
      const moved = answer.code === 'LAB_STALE' || answer.code === 'LAB_NOT_READY';
      // Anything else than "moved on" ends a run of them, whoever asked.
      if (!moved) staleRuns = 0;
      if (!valid()) {
        // (Why it failed is said of the view it was of, which may still be on screen: a click took the page elsewhere, and its
        // read failed too, say. Of a solve moved on, the views go below.)
        if (!moved) missed(answer);
        // Nobody is waiting for this read any more (another tab, another class, another question): its failure is
        // nobody's business as the page's. But if it says the solve moved on, everything read from the revision that is gone
        // comes off the screen now (the tab's own selection, if one is waiting, is left alone), and the solve is
        // looked at, quietly, before the next read.
        // (Of a flop solve what its progress said is as old, and goes too: `show` asks about it first.)
        if (moved) {
          if (flop) unseeSolve(); else needsLook = state.solve.solveId;
          gradingFor = null;
          Object.assign(state, { node: null, path: [], steps: [], detail: null, question: null, feedback: null, feedbackDetail: null, feedbackRows: null, mine: null, grading: false,
            more: null, feedbackMore: null, mineRefused: null, equityRefused: null, accuracy: null });
          // The tab that is open has lost what it showed: it is read again, once, behind whatever is waiting.
          void enqueue(show);
        }
        return null;
      }
      if (moved) {
        // What is on screen was read from a revision that is gone. The service is asked once where the solve
        // stands, and what the tab shows is read again as an operation of its own, behind whatever is already
        // waiting. A second "moved on" in a row and the page stops by itself.
        const id = state.solve.solveId;
        clearContent();
        if (flop) unseeSolve();
        state.readError = answer.code;
        staleRuns += 1;
        if (staleRuns >= STALE_TRIES) { stall(); return null; }
        emit();
        await progress(id, 0, { thenShow: false });
        void enqueue(show);
        return null;
      }
      release();
      // Any other failure of a read can be tried again by the user (unless asking again cannot change the answer).
      state.readError = answer.code;
      state.retryContent = final.includes(answer.code) ? null : { again, valid, detail };
      // (Why, to the view the read was of, for as long as no other read of it goes out: the notice above can go with a click.)
      missed(answer);
      if (serviceLost(answer.code)) lose(answer.code);
      return null;
    }
    if (!current) return null;
    staleRuns = 0;
    arrived(answer);
    // It came through the gate just now.
    opened();
    if (!valid()) return null;
    if (state.veiled) { owe(); return null; }
    state.retryContent = null;
    if (!state.stalled) state.readError = null;
    // (What a solve against a bot found comes with every content answer of it, and is shown with that content.)
    if (answer.exploit) state.botSummary = answer.exploit;
    // (How close a played hand's solve for the prizes is comes with every content answer of it too, and is part of the result: it is
    // put on screen and taken off with it, and is not in `state.solve`, whose line is painted through a cover.)
    if (forPrizes() && answer.solve) {
      const { solveId: of, revision, stopped, exploitabilityShare, converged } = answer.solve;
      state.accuracy = { solveId: of, revision, stopped, exploitabilityShare, converged };
    }
    // (And of a solve with locks set by hand, which solve each lock was made from: #487 PR-C.)
    if (Array.isArray(answer.lockBases)) state.lockBases = answer.lockBases;
    // Put on screen in this very turn, the one in which it was found usable and still wanted, and painted in it too:
    // nothing (a refused keepalive, another tab, the page closing) can come in between, and a refusal heard later
    // never paints it first.
    install(answer);
    emit();
    return answer;
  }
  // A selection: of those still waiting in the queue only the last one is made.
  function selection(run, about = null) {
    const at = here();
    // (A read of a view waiting in the queue that this selection supersedes is skipped: the view on screen says so at once.)
    // (So is a read that failed: what was said of it, and the way to make it again, go now, not with this selection's own answer.)
    const said = () => `${screenWaits()}|${state.readError}|${Boolean(state.retryContent)}`;
    const before = said();
    supersede();
    // (Its button by itself first, as with a tab's own retry: the paint may not get that far.)
    if (said() !== before) { offScreen('retry'); emit(); }
    const mine = turn;
    return enqueue(async () => {
      if (mine !== turn) return;
      // The solve moved on behind the user's back: what the tab shows is read again from where it stands.
      // (Finding that out takes the old content down, which counts as a selection of its own: the click that was
      // waiting is about a revision that is gone and is not made, but the tab is read, behind what is waiting.)
      if (await look()) { void enqueue(show); return; }
      if (mine !== turn) return;
      if (same(at) && readable() && visible()) await run(() => mine === turn);
    }, about, () => mine === turn);
  }
  // Where a node was read, for what the lab's views say of it.
  const nodeKey = (path) => `${state.solve?.solveId}|${state.solve?.revision}|${JSON.stringify(path)}`;
  // What an equity refusal is of: what the values asked for are of, the class open included (its combos add to the work).
  const refusalKey = (path, detail) => `${nodeKey(path)}|${detail ?? ''}`;
  // Whether a read of the views on screen would ask for anything that the one just answered (of `key`, with the equities or without)
  // did not: the equity view was picked since. If not, the service left values out of its answer, and would again: the page asks no
  // more by itself, and the view says so in the words of a service that cannot do it.
  const asksMore = (key, equity) => state.view === 'equity' && !equity && state.equityRefused?.at !== key;
  const LEFT_OUT = { code: 'NOT_FOUND' };
  // (`refused`: an equity refused at this node for what it would take, read without them now: put on screen with the node this read
  // brings, not before — a read that fails leaves what is on screen as it was, r7. `keep`: the node on screen read again for the opponent's
  // view, which is asked without the class open there: it stays open, with its combos, for the views that have it.)
  async function goNow(path, steps, detail, latest = () => true, refused = null, keep = false) {
    if (state.spot.hero ? state.mode !== 'mine' : state.mode !== 'spot') return;
    // The combos of a class are read for the views of the acting range only: not asked for, and not shown, on the opponent's.
    if (detail && state.view === 'opponent') return;
    if (isFlop()) flopWanted = { solveId: state.solve.solveId, path, steps, detail };
    const wanted = detail ? () => latest() && state.view !== 'opponent' : latest;
    // With the lab's views every node read says what the node's hands are worth and what they hold (`extra`), and the equity view
    // asks for the equities too, unless they were refused at this node for what they would take: then the node is read without
    // them, and the refusal is said in their place (design 3.2).
    const views = nodeViews();
    const key = refusalKey(path, detail);
    const equity = views && state.view === 'equity' && state.equityRefused?.at !== key && refused?.at !== key;
    const body = reading({ path, ...(detail ? { detail } : {}), ...(views ? { extra: true } : {}), ...(equity ? { equity: true } : {}) });
    let costly = null;
    let put = false;
    if (views) readOut(key);
    try {
      await content('/api/lab/node', body, () => go(path, steps, detail, keep), wanted,
        (answer) => {
          const kept = refused?.at === key ? refused : state.equityRefused?.at === key ? state.equityRefused : null;
          Object.assign(state, { node: keep ? { ...answer.node, detail: state.node?.detail ?? null } : answer.node, path, steps, detail: keep ? state.detail : detail, more: views ? { extra: answer.extra ?? null, equity: answer.equity ?? null } : null, equityRefused: kept });
          put = true;
        },
        { detail: Boolean(detail), redo: () => goNow(path, steps, detail, latest, refused, keep), own: equity ? ['LAB_SPEC_INVALID'] : [],
          refuse: (code, answer) => { costly = answer; }, missed: (answer) => { if (views) viewMissed(key, answer); }, about: views ? key : null });
      // The view may have changed while the node was on its way (the equity view picked over the node that was on screen then,
      // which had them): what it asks of this node is read now (design 3.2, 10).
      if (put && viewsMissing() && wanted()) {
        if (!asksMore(key, equity)) { viewMissed(key, LEFT_OUT); return; }
        await goNow(path, steps, state.detail, latest);
        return;
      }
      if (!costly) return;
      if (costly.reason === 'equity-cost') {
        await goNow(path, steps, detail, latest, { at: key, answer: costly });
        return;
      }
      state.readError = costly.code;
      if (views) viewMissed(key, costly);
    } finally {
      if (views) counted(key, -1);
      // (Of three players what is wanted is then what is on screen again, for whatever reads it next: another seat's range, say.)
      if (!put && isThree() && state.node) flopWanted = { solveId: state.solve.solveId, path: state.path, steps: state.steps, detail: state.detail };
    }
  }
  /** Opens a node of the solution. `steps` are the labels of the path, for the breadcrumb. */
  const go = (path, steps, detail = null, keep = false) => selection((latest) => goNow(path, steps, detail, latest, null, keep), refusalKey(path, detail));
  // A click on a node that has just left the screen goes nowhere.
  // (Of three players a step says whose it is: the action alone does not.)
  const stepTaken = (index) => `${isThree() ? `${state.spot.context.positions[state.node.player]} ` : ''}${actionLabel(state.node.actions[index], state.node)}`;
  const descend = (index) => (state.node?.actions?.[index] ? go([...state.path, index], [...state.steps, stepTaken(index)]) : Promise.resolve());
  const dealCard = (card) => (state.node ? go([...state.path, card], [...state.steps, `${card} 딜`]) : Promise.resolve());
  const back = (length) => go(state.path.slice(0, length), state.steps.slice(0, length));
  // (The class that is open is closed as it is pressed, as one of a question's answer is: nothing has to be read for that, and
  // whatever reads the node next — another view, the tab come back to, a retry — reads it without the class, #619. The node is
  // read as before; that says nothing to the page by itself where the values of the view without the class are on their way already.)
  function pickClass(cls) {
    if (cls !== state.detail) return go(state.path, state.steps, cls);
    Object.assign(state, { detail: null, node: state.node && { ...state.node, detail: null } });
    if (flopWanted) flopWanted = { ...flopWanted, detail: null };
    emit();
    return go(state.path, state.steps, null);
  }
  // (`seat`: of three players, whose range `opponent` shows. The view is the two of them: another seat's range is another view.)
  function setView(view, seat = 0) {
    if (isFlop() && (view !== state.view || seat !== state.seat)) {
      Object.assign(state, { view, seat });
      // The other view is a node of its own to be read (the solver may be gone since this one was); one on its way is not it.
      // So is everything else a flop solve said on any tab — a trainer question and its grade, a played decision's comparison
      // (design 10): read again, a question dealt anew.
      dropFlopContent();
      emit();
      return enqueue(show);
    }
    state.view = view;
    // The combos of a class are a thing of the acting range's views: a retry for them does not follow to the opponent's.
    if (view === 'opponent' && state.retryContent?.detail) { state.retryContent = null; if (!state.stalled) state.readError = null; }
    emit();
    // The equities of a turn or river node are read when the equity view asks for them (they take a while), unless refused there;
    // and what its hands are worth and hold, when that is not on the page (it went with a failure, design 10).
    return readViews();
  }
  /** The views of the node on screen read, when they are not all there: a view picked, or the view's own "read again". */
  function readViews() {
    if (!viewsMissing()) return Promise.resolve();
    // (A played hand's comparison has its views read beside it. A hand without one — its decision locked by hand, or its hand
    // outside the range — has its nodes read again, as a spot's are. The opponent's view has none of the class open: asked with
    // it, nothing is read; sol c4. It stays open but of a hand locked by hand, whose class closes as it did.)
    const detail = state.view !== 'opponent' ? state.detail : null;
    return state.spot?.hero && state.mine ? selection((latest) => moreNow(state.path, latest), refusalKey(state.path, detail)) : go(state.path, state.steps, detail, state.view === 'opponent' && !heldHero());
  }
  // What a `show` waiting in the queue reads of the views on screen: those of the spot tab's node, or of a played decision's
  // compared node, when they are not all there — under the conditions `show` reads them under, as the page stands: not on a page
  // stalled, covered, hidden or without a readable solve; not while a failed read's retry waits for the user; and while a read
  // owed since a cover is made in their place, that read's own view (none while a click waiting its turn is to make it).
  function shownViews() {
    if (state.stalled || !readable() || !visible() || state.retryContent) return null;
    if (owed?.valid()) return owed.waiting?.() ? null : owed.about ?? null;
    return (state.mode === 'spot' || (state.mode === 'mine' && ((state.mine && !state.mineRefused) || heldHero()))) && viewsMissing()
      ? refusalKey(state.path, state.view !== 'opponent' ? state.detail : null) : null;
  }
  // Whether what the lab's views say of the node on screen is not all there: what its hands are worth and hold, its class's
  // combos one by one when a class is open, and in the equity view the equities (unless refused there for what they take).
  // (Only a decision has them: a deal or the hand's end has nothing more to read.)
  const viewsMissing = () => nodeViews() && state.node?.kind === 'decision' && (!state.more?.extra || (state.detail !== null && state.view !== 'opponent' && !state.more.extra.detail)
    || (state.view === 'equity' && (!state.more?.equity || (state.detail !== null && !state.more.equity.detail)) && state.equityRefused?.at !== refusalKey(state.path, state.detail)));
  /**
   * The lab's views of the node of a played decision's comparison: what its hands are worth and hold (`extra`) and, in the
   * equity view, their equities. The node itself stays the comparison's.
   */
  // (`refused`: as goNow's, put on screen with the views this read brings.)
  async function moreNow(path, latest = () => true, refused = null) {
    if (!viewsOn() || !state.spot?.hero || state.mode !== 'mine') return;
    // (The class open on screen is read with them: its combos' categories and equities are the views' too.)
    const detail = state.view !== 'opponent' ? state.detail : null;
    const key = refusalKey(path, detail);
    const equity = state.view === 'equity' && state.equityRefused?.at !== key && refused?.at !== key;
    const here = () => JSON.stringify(state.path) === JSON.stringify(path) && (state.detail === detail || (detail === null && state.view === 'opponent'));
    let costly = null;
    let put = false;
    readOut(key);
    try {
      await content('/api/lab/node', reading({ path, ...(detail ? { detail } : {}), extra: true, ...(equity ? { equity: true } : {}) }),
        () => selection((later) => moreNow(path, later), key), () => latest() && Boolean(state.mine) && here(),
        (answer) => { Object.assign(state, { more: { extra: answer.extra ?? null, equity: answer.equity ?? null }, ...(refused?.at === key ? { equityRefused: refused } : {}) }); put = true; },
        { detail: Boolean(detail), redo: () => moreNow(path, latest, refused), own: equity ? ['LAB_SPEC_INVALID'] : [], refuse: (code, answer) => { costly = answer; },
          missed: (answer) => viewMissed(key, answer), about: key });
      // (As in goNow: what the view picked meanwhile asks of this node is read now.)
      if (put && viewsMissing() && latest() && Boolean(state.mine)) {
        if (!asksMore(key, equity)) { viewMissed(key, LEFT_OUT); return; }
        await moreNow(state.path, latest);
        return;
      }
      if (!costly) return;
      if (costly.reason === 'equity-cost') {
        await moreNow(path, latest, { at: key, answer: costly });
        return;
      }
      state.readError = costly.code;
      viewMissed(key, costly);
    } finally { counted(key, -1); }
  }
  /** A played hand's flop decisions asked for again (their list was refused). */
  function relistFlop() {
    if (!state.flopHand?.error) return Promise.resolve();
    dropFlopHand();
    emit();
    return enqueue(show);
  }
  /** Filters the range on screen by one hand category (`{ group: 'made' | 'draws', id }`), or by none. A flop's node is read again. */
  function setFilter(filter) {
    const same = (filter?.group ?? null) === (state.filter?.group ?? null) && (filter?.id ?? null) === (state.filter?.id ?? null);
    if (same) return Promise.resolve();
    state.filter = filter ? { group: filter.group, id: filter.id } : null;
    if (isFlop()) { dropFlopContent(); emit(); return enqueue(show); }
    emit();
    return Promise.resolve();
  }

  async function dealNow(latest = () => true) {
    if (state.spot.hero || state.mode !== 'trainer') return;
    // The question on screen is over the moment the next one is asked for: it can no longer be answered.
    gradingFor = null;
    Object.assign(state, { question: null, feedback: null, feedbackDetail: null, feedbackRows: null, feedbackMore: null, grading: false, questionClosed: null, recorded: null });
    emit();
    // (Against a bot the questions are the hero's, whatever seat is picked: the bot's decisions are its own.)
    const bot = state.solve?.exploit ?? null;
    const seat = bot ? 1 - bot.side : state.side;
    // (A service of the lab's views is asked for an id of a tournament spot's question too, its answer kept apart: `apart`.)
    const body = reading({ ...(seat === null ? {} : { side: seat }), ...(viewsOn() ? { apart: true } : {}) });
    // It remembers the solve and the revision it was dealt from.
    // (Owed, it is dealt again as the tab stands then: a question that was never on screen, for the seat chosen now.)
    await content('/api/lab/deal', body, () => deal(), latest, (answer) => { state.question = { ...answer.question, solveId: body.solveId, revision: body.revision }; },
      { redo: () => dealNow(latest) });
  }
  /** A new training question from the solved spot. The one on screen is over at the click. */
  function deal() {
    // (After a refused authorization the question on screen stays: no next one can be asked for.)
    if (authLost()) return Promise.resolve();
    gradingFor = null;
    Object.assign(state, { question: null, feedback: null, feedbackDetail: null, feedbackRows: null, feedbackMore: null, grading: false, questionClosed: null, recorded: null });
    emit();
    // Until this click has had its turn, a read of the tab made for another reason leaves the question to it.
    dealsWaiting += 1;
    let counted = true;
    const turnOver = () => { if (counted) { counted = false; dealsWaiting -= 1; } };
    // If the click ends without a question and nothing else is on its way to one (the solve moved on meanwhile),
    // the tab is read once more.
    // (Not after a failure that is about the whole page: asking again with the same credentials changes nothing.)
    return selection((latest) => { turnOver(); return dealNow(latest); }).finally(() => { turnOver(); if (!state.question && !dealsWaiting && !state.lost && !state.locked) void enqueue(show); });
  }
  /**
   * Answers the open question, once: the action is graded against the very revision the question was dealt from. A
   * question the service issued (`questionId`, from a service that keeps the trainer record) is answered by its id,
   * and the service grades the question it issued; any other is graded as before.
   */
  /** An answer to `asked`, the question the clicked choice was drawn for: if another question has taken its place
   * (a redraw that failed left the old choices on the page), nothing is sent. */
  function answer(index, asked = state.question) {
    const question = state.question;
    if (!question || question !== asked || state.feedback || state.grading || state.questionClosed) return Promise.resolve();
    // The click's reservation, its own: no other answer releases it (only its own, or whatever supersedes the tab's
    // reads or takes the question away).
    const mark = { question };
    gradingFor = mark;
    state.grading = true;
    clicks.add(mark);
    emit();
    return enqueue(() => answerNow(question, index, mark));
  }
  // An answer in its turn (also an owed one, made again by show()). The question is being graded until its turn is over:
  // under the click's reservation, or, when it has none (a change took it, or it is an owed answer made again), under
  // one of its own, painted before the answer is awaited; not over another click's.
  async function answerNow(question, index, mark = { question }) {
    clicks.delete(mark);
    // (With the lab's views, the answer's own read follows its grade in this same turn: its view says so from the grade on.)
    const viewing = viewsOn() ? question : null;
    counted(viewing, 1);
    try {
      // Its question must still be the one on screen, unanswered, of the solve that stands there.
      // (A click queued while an earlier one was on its way finds the question closed if that one was refused for good.)
      if (state.question !== question || state.feedback || state.questionClosed || !readable() || !visible() || state.solve.solveId !== question.solveId || state.solve.revision !== question.revision) return;
      if (!gradingFor) { gradingFor = mark; state.grading = true; emit(); }
      const logged = typeof question.questionId === 'string' && state.presets?.trainerLog === true;
      // A service that keeps the record keeps the first action it takes for a question and answers another
      // "answered": once it is known to have taken one (it graded it), that is the action the question is answered
      // with, whatever was clicked since. (A refusal says nothing of which one it took; one that keeps nothing grades
      // whatever it is sent.)
      const sent = logged && took?.question === question ? took.index : index;
      const valid = () => state.question === question && !state.feedback;
      const install = (graded) => {
        state.feedback = graded.grade;
        // Three states: saved (the service said so), not saved, and not said (worded as neither).
        state.recorded = logged ? (graded.recorded === true ? true : graded.recorded === false ? false : null) : null;
        state.results = [...state.results, { comparable: graded.grade.comparable && graded.grade.alternatives >= 2 && !graded.grade.outside,
          converged: state.solve.converged === true, gapShare: graded.grade.gapShare ?? 0, icm: tournament(), ...(state.solve.exploit || state.solve.locks ? { locked: true } : {}) }];
      };
      // Answered elsewhere, or no longer answerable: this question is over; the next one is what is left.
      // (A retry of it that a busy service left on offer goes too: it would be refused the same way.)
      // (A flop question that is gone goes off the screen whole — its cards, the play before it —, with why and the way to the next one.)
      const refuse = (code) => {
        Object.assign(state, { questionClosed: code, retryContent: null, readError: null });
        if (isFlop() && code === 'LAB_QUESTION_GONE') Object.assign(state, { question: null, feedback: null, feedbackDetail: null, feedbackRows: null, feedbackMore: null });
      };
      // An answer the service cannot take as it is (an action outside the question's menu) is not offered again.
      const final = ['LAB_SPEC_INVALID'];
      const owing = { redo: () => answerNow(question, sent), waiting: () => [...clicks].some((click) => click.question === question), grading: mark };
      if (logged) {
        await content('/api/lab/answer', { questionId: question.questionId, action: sent }, () => answer(sent, question), valid, install,
          { own: ['LAB_ANSWERED', 'LAB_QUESTION_GONE'], refuse, final, ...owing, solveId: question.solveId, arrived: () => { took = { question, index: sent }; } });
      } else {
        await content('/api/lab/grade', { solveId: question.solveId, revision: question.revision, path: question.path, side: question.side,
          hand: question.hand, action: sent }, () => answer(sent, question), valid, install, { final, ...owing });
      }
      // With the lab's views, the answered hand's equity is read at the question's node (design 3.2), and with it what the pot
      // there is worth to the player who acts (a tournament spot's gap is said against it).
      if (state.feedback && state.question === question && viewsOn()) await feedbackMoreNow(question, state.feedback);
    } finally {
      counted(viewing, -1);
      if (gradingFor === mark) { gradingFor = null; state.grading = false; }
    }
  }
  // Whether the spot on screen is solved in prize-equivalent big blinds (a tournament spot made from the form, or a played hand's).
  const tournament = () => state.spot?.spec?.utility !== undefined && state.spot?.spec?.utility !== null;
  // (`equity` false: asked again without the equity, refused for what it would take; why is kept with what is read.)
  // (Counted as a read of its question's view while it is out; why it ended without its values is said there, and a class picked
  // in the feedback since does not take that away: `selectFeedback`.)
  async function feedbackMoreNow(question, feedback, { equity = true, refused = null } = {}) {
    const current = () => state.question === question && state.feedback === feedback;
    if (!current() || !readable() || !visible()) return;
    let costly = null;
    readOut(question);
    try {
      await content('/api/lab/node', { solveId: question.solveId, revision: question.revision, path: question.path, side: question.side, hand: question.hand,
        extra: true, ...(equity ? { equity: true } : {}) }, () => enqueue(() => feedbackMoreNow(question, feedback, { equity, refused }), question),
      current, (answered) => { state.feedbackMore = { ...(answered.extra ?? {}), handEquity: equity ? (answered.equity?.hand ?? null) : null, equityRefused: refused }; },
      { redo: () => feedbackMoreNow(question, feedback, { equity, refused }), solveId: question.solveId, own: equity ? ['LAB_SPEC_INVALID'] : [],
        refuse: (code, answer) => { costly = answer; }, missed: (answer) => viewMissed(question, answer), about: question });
      if (costly?.reason === 'equity-cost') await feedbackMoreNow(question, feedback, { equity: false, refused: costly });
      else if (costly) viewMissed(question, costly);
    } finally { counted(question, -1); }
  }
  /** A trainer answer's own read made again (the answered hand's equity, and what the pot is worth there): its view's button. */
  function readHand() {
    const { question, feedback } = state;
    if (!question || !feedback || state.feedbackMore || !viewsOn()) return Promise.resolve();
    return enqueue(() => feedbackMoreNow(question, feedback), question);
  }
  /** The combos of one hand class at the node of the answered question (the feedback's own node, not the browser's). */
  function selectFeedback(cls) {
    const question = state.question;
    const feedback = state.feedback;
    if (!question || !feedback) return Promise.resolve();
    // The class clicked last is the one shown; a click that closes a class counts, and takes its retry with it.
    const ticket = (detailing += 1);
    state.retryContent = null;
    if (!state.stalled) state.readError = null;
    if (cls === state.feedbackDetail) { Object.assign(state, { feedbackDetail: null, feedbackRows: null }); emit(); return Promise.resolve(); }
    const current = () => ticket === detailing && state.question === question && state.feedback === feedback && state.view !== 'opponent';
    return enqueue(() => feedbackNow(question, cls, current));
  }
  async function feedbackNow(question, cls, current) {
    if (!current() || !readable() || !visible()) return;
    await content('/api/lab/node', { solveId: question.solveId, revision: question.revision, path: question.path, detail: cls },
      () => selectFeedback(cls), current, (answered) => { Object.assign(state, { feedbackDetail: cls, feedbackRows: answered.node.detail ?? null }); },
      { detail: true, redo: () => feedbackNow(question, cls, current) });
  }
  async function compareNow(latest = () => true, { views = true } = {}) {
    const hero = state.spot.hero;
    if (!hero || state.mode !== 'mine') return;
    // A service or a flop solve started before #542 does not compare a hand outside its range (design 9): why is said on its
    // own, and the range's node is read afresh in place of the comparison, which goes first.
    const flop = isFlop();
    let outside = null;
    await content('/api/lab/grade', reading({ path: hero.path, side: hero.side, hand: hero.hand, action: hero.action }), () => enqueue(show), latest,
      (graded) => {
        Object.assign(state, { mine: graded.grade, node: graded.grade.node, path: hero.path, steps: hero.line.map((step) => stepLabel(step)), detail: null, mineRefused: null });
        // (Where the user is on a flop's tree: the comparison's node, until they go elsewhere.)
        if (flop) flopWanted = { solveId: state.solve.solveId, path: hero.path, steps: state.steps, detail: null };
      },
      { redo: () => compareNow(latest), ...(flop ? { own: ['LAB_SPEC_INVALID'], refuse: (code, answer) => { outside = answer; } } : {}) });
    // Compared: with the lab's views, what the node's hands are worth and hold is read too (a turn or river decision's as well).
    if (!outside) { if (state.mine && views) await moreNow(hero.path, latest); return; }
    if (outside.reason !== 'flop-hand') { state.readError = outside.code; return; }
    Object.assign(state, { mine: null, mineRefused: outside, node: null, more: null, accuracy: null });
    emit();
    // (Read where the caller goes back to, when it does: the decision's node is not read on the way.)
    if (views) await goNow(hero.path, hero.line.map((step) => stepLabel(step)), null, latest);
  }

  // ---- played hands ---------------------------------------------------------------------------------------------
  /** The host's decisions of a played hand. The spot and the solve on screen are left as they are. */
  function openHand(gameId, handNo) {
    const ticket = (listing += 1);
    leaveTab('mine');
    // (The decision whose game was being solved first was of the hand that is left.)
    dropLink();
    // The list that was there, and a retry that belonged to it, go at the click: a row of it can no longer be picked.
    state.hand = null;
    dropFlopHand();
    if (state.retry?.about === 'hand') state.retry = null;
    state.notice = '핸드를 읽고 있습니다.';
    emit();
    return enqueue(async () => {
      if (ticket !== listing) return;
      const list = usable(await ask(`/api/lab/hand?game=${encodeURIComponent(gameId)}&hand=${handNo}${state.handAnte ? '&ante=1' : ''}`));
      // A lost authorization is acted on whoever asked; otherwise another hand asked for meanwhile makes this answer
      // nobody's.
      if (list.code === 'UNAUTHORIZED' || list.code === 'FORBIDDEN') { state.notice = ''; failure(list.code); return; }
      if (ticket !== listing) return;
      state.notice = '';
      if (!list.ok) { refuse(list.code, () => openHand(gameId, handNo), () => ticket === listing, 'hand'); return; }
      state.hand = { gameId, handNo, bigBlind: list.bigBlind ?? null, decisions: list.decisions, attempt: null, refusedAt: null, refused: null };
      // The list is there: a notice that it, or the one before it, could not be read is over.
      if (!state.retry) state.error = null;
      await show();
    });
  }
  // Whether a played hand's flop decisions are to be asked for: the service offers them, the hand is listed on its tab, and the
  // gate may be asked (nothing covers or locks the page).
  const flopListWanted = () => viewsOn() && state.mode === 'mine' && Boolean(state.hand) && !state.flopHand && !state.veiled && !state.locked && !authLost();
  async function flopListNow() {
    const hand = state.hand;
    const gen = flopHandGen;
    const raw = await ask(`/api/lab/hand?game=${encodeURIComponent(hand.gameId)}&hand=${hand.handNo}&street=flop${state.handAnte ? '&ante=1' : ''}`);
    const list = usable(raw);
    if (list.code === 'DISPOSED') return;
    if (list.code === 'UNAUTHORIZED' || list.code === 'FORBIDDEN' || hidesContent(list.code)) { failure(list.code); return; }
    // (Asked for a list that has left the screen since: nothing of it is shown.)
    if (gen !== flopHandGen || state.hand !== hand || state.mode !== 'mine' || state.veiled || state.locked) return;
    // (Refused: whether the hand is a tournament's is not known either; the list can be asked for again.)
    if (!list.ok) { state.flopHand = { gameId: hand.gameId, handNo: hand.handNo, decisions: [], error: list.code, tournament: null }; return; }
    // It came through the gate just now.
    opened();
    state.flopHand = { gameId: hand.gameId, handNo: hand.handNo, decisions: list.decisions, error: null, tournament: list.tournament === true };
  }
  /** Builds and solves the spot of one played decision, then compares what the host did with the solution. A flop decision (one of
   * the flop list, `street` 'flop') shows first what solving it takes, as a flop spot from the form does. */
  function pick(decisionId, tree = 'standard', street = null) {
    const hand = state.hand;
    // (After a refused authorization the row keeps what it said: nothing can be asked.)
    if (!hand || state.busy || authLost()) return Promise.resolve();
    // The row being tried is marked as such; the row whose spot is on screen stays the current one until it is replaced.
    // Another row's refusal reason stays until this pick has its turn (one called off in the queue leaves it as it was).
    hand.attempt = decisionId;
    return change(() => state.hand === hand, async () => {
      Object.assign(hand, { refusedAt: null, refused: null });
      state.notice = '스팟을 만들고 있습니다.';
      emit();
      const flop = street === 'flop';
      const gen = flopHandGen;
      const made = usable(await ask('/api/lab/hand-spot', { method: 'POST', body: { gameId: hand.gameId, handNo: hand.handNo, decisionId, tree, ...(flop ? { street: 'flop' } : {}), ...(state.handPrizes ? { prizes: true } : {}), ...(state.handAnte ? { ante: true } : {}) } }));
      state.notice = '';
      // (A flop decision's spot is said through the gate: one that comes after its list left the screen is not shown.)
      const current = !flop || (gen === flopHandGen && state.mode === 'mine' && !state.veiled && !state.locked);
      if (!made.ok) {
        const again = () => pick(decisionId, tree, street);
        if (flop && current && !retryable(made.code) && !hidesContent(made.code) && !serviceLost(made.code) && made.code !== 'UNAUTHORIZED' && made.code !== 'FORBIDDEN') {
          failure(made.code);
          state.refused = made;
          opened();
        } else refuse(made.code, again, () => state.hand === hand, 'hand');
        void enqueue(show);
        return;
      }
      if (!current) return;
      if (!made.eligible) { Object.assign(hand, { refusedAt: decisionId, refused: made.reason }); void enqueue(show); return; }
      install({ spotId: made.spotId, spec: made.spec, context: made.context, hero: made.hero, origin: { gameId: hand.gameId, handNo: hand.handNo, decisionId },
        ...(flop ? { estimate: made.estimate ?? null } : {}) });
      await begun();
    }).finally(() => { if (hand.attempt === decisionId) hand.attempt = null; emit(); });
  }

  // ---- ranges from a preflop solve (#498 PR-C3, DESIGN §14.4) --------------------------------------------------------
  // A spot's two ranges may come from a finished preflop solve instead of the chart: from an end of the solve on the preflop tab (`source`, which the
  // form then makes its spots from), or for a decision of a hand played at a two-seat table (`solvedHand`, the list of those). All of it is asked for
  // only of a service that says it has it, by a page that has the place and the words for it. What is asked so passes the gate whatever its street,
  // so an answer is used only in the view it was asked from (`flopHandGen`: the tab, the hand, no cover and no lock since); of a later one only what is
  // about the page as a whole is heard. The lab starts no preflop solve on its own: a decision whose game has none says which game that is, and the user
  // solves it first by the link made of it: the decision, and the very body that starts the solve.
  const asksSolved = solvedPage && typeof labFormat.rangeSourceTexts === 'function';
  const solvedOn = () => asksSolved && state.presets?.solvedRanges === 1;
  function heardLate(answer) {
    if (!answer.ok && (hidesContent(answer.code) || answer.code === 'UNAUTHORIZED' || answer.code === 'FORBIDDEN')) failure(answer.code);
  }
  const solvedListWanted = () => solvedOn() && state.mode === 'mine' && Boolean(state.hand) && !state.solvedHand && !state.veiled && !state.locked && !authLost();
  async function solvedListNow() {
    const hand = state.hand;
    const gen = flopHandGen;
    const list = usable(await ask(`/api/lab/hand?game=${encodeURIComponent(hand.gameId)}&hand=${hand.handNo}&ranges=preflop`));
    if (list.code === 'DISPOSED') return;
    if (list.code === 'UNAUTHORIZED' || list.code === 'FORBIDDEN' || hidesContent(list.code)) { failure(list.code); return; }
    if (gen !== flopHandGen || state.hand !== hand || state.mode !== 'mine' || state.veiled || state.locked) return;
    const { gameId, handNo } = hand;
    const kept = { gameId, handNo, decisions: [], error: null, more: false, attempt: null, refused: null };
    if (!list.ok) { state.solvedHand = { ...kept, error: list.code }; return; }
    opened();
    state.solvedHand = { ...kept, decisions: list.decisions, more: list.table === 'more' };
  }
  /** That list asked for again (it was refused). */
  function relistSolved() {
    if (!state.solvedHand?.error) return Promise.resolve();
    dropFlopHand();
    emit();
    return enqueue(show);
  }
  /**
   * Builds and solves the spot of one played decision with the ranges of a finished preflop solve of its hand's game (a flop decision: shows what
   * solving it takes).
   */
  function pickSolved(decisionId, tree, street) {
    const hand = state.hand;
    const gen = flopHandGen;
    const wanted = () => gen === flopHandGen && state.hand === hand && state.mode === 'mine' && !state.veiled && !state.locked;
    if (!hand || !solvedOn() || state.busy || authLost() || !wanted()) return Promise.resolve();
    const mark = (fields) => { if (state.solvedHand && gen === flopHandGen) Object.assign(state.solvedHand, fields); };
    mark({ attempt: decisionId });
    return change(wanted, async () => {
      mark({ attempt: decisionId, refused: null });
      state.notice = '스팟을 만들고 있습니다.';
      emit();
      const flop = street === 'flop';
      const made = usable(await ask('/api/lab/hand-spot', { method: 'POST', body: { gameId: hand.gameId, handNo: hand.handNo, decisionId, tree, ...(flop ? { street } : {}), ranges: 'preflop' } }));
      state.notice = '';
      if (!wanted()) { heardLate(made); return; }
      if (!made.ok) {
        const { code } = made;
        refuse(code, () => pickSolved(decisionId, tree, street), wanted, 'hand');
        // (Why, in the numbers the service said: it came through the gate just now.)
        if (!retryable(code) && !hidesContent(code) && !serviceLost(code)) { state.refused = made; opened(); }
        void enqueue(show);
        return;
      }
      // (`preflop`: the body that starts the solve of the hand's game, when there is none yet.)
      if (!made.eligible) { mark({ refused: { decisionId, street, tree, reason: made.reason, body: made.preflop ?? null } }); opened(); void enqueue(show); return; }
      install({ spotId: made.spotId, spec: made.spec, context: made.context, hero: made.hero, origin: { gameId: hand.gameId, handNo: hand.handNo, decisionId, solved: true },
        ...(flop ? { estimate: made.estimate ?? null } : {}) });
      await begun();
    }).finally(() => { mark({ attempt: null }); emit(); });
  }
  /** The link goes, and with it what its start was answered with when the place was another solve's: the offer to start it there. */
  function dropLink() {
    if (state.link && state.pre.occupied?.link === state.link) state.pre.occupied = null;
    state.link = null;
  }
  /** "Solve this game first": a link of the decision that has no solve yet, and its game's solve started on the preflop tab, with the body as it was given. */
  function linkSolve() {
    const refused = state.solvedHand?.refused;
    if (!refused?.body || !solvedOn() || !pfUsable()) return Promise.resolve();
    const { gameId, handNo } = state.solvedHand;
    const { decisionId, street, tree, body } = refused;
    leaveTab('preflop');
    // (What is offered there was to start something else in the place of another solve: this hand's start asks for the place itself.)
    state.pre.occupied = null;
    state.link = { gameId, handNo, decisionId, street, tree, body, solveId: null };
    emit();
    return startLinked();
  }
  /** Starts the linked game's solve (again, or in the place of the solve `replace` names): the form is not read. */
  function startLinked(replace = null) { return state.link ? preStart(state.link.body, replace, state.link) : Promise.resolve(); }
  // Where the linked solve stands: null when the solve on the tab is not it.
  const linkedSolve = () => (state.link && state.link.solveId !== null && state.pre.solve?.solveId === state.link.solveId ? state.pre.solve : null);
  const linkReady = () => linkedSolve()?.state === 'done' && state.pre.summary?.converged === true && preUsable();
  /** Back to the decision once its game is solved: asked for again, once, as it was. The link is over. */
  function returnLinked() {
    const { link } = state;
    if (!link || !linkReady() || state.busy || state.hand?.gameId !== link.gameId || state.hand.handNo !== link.handNo) return Promise.resolve();
    state.link = null;
    leaveTab('mine');
    emit();
    void enqueue(show);
    return pickSolved(link.decisionId, link.tree, link.street);
  }
  /** The flop end that an action of the preflop node on screen leads to is what the form's spots are made from. */
  function takeSource(actionIndex) {
    const { node, summary, solve } = state.pre;
    const action = node?.actions?.[actionIndex];
    if (!solvedOn() || !action || !labFormat.preflopEndView(action.end ?? null, summary).offered) return Promise.resolve();
    const { seats, stacksBb, anteBbPercent } = summary;
    state.source = { id: solve.solveId, history: `${node.history}${node.history ? ' ' : ''}${node.seat}${action.code}`, seats, stacksBb: [...stacksBb], anteBbPercent, pot: action.end.pot, behind: action.end.behind };
    return setMode('spot');
  }
  function clearSource() { state.source = null; dropRefused(); emit(); }

  // ---- what needs no service ------------------------------------------------------------------------------------
  // Another tab: what was being read for the one that is left is not shown, and a trainer question does not wait.
  function leaveTab(mode) {
    supersede();
    revokeEditor();
    clearHistory();
    // What the tab showed comes off the screen now, not with the next paint (which may fail).
    offScreen(saysFlop() ? 'flop' : 'tab');
    clearPfContent();
    clearPreContent();
    clearAn();
    clearLib();
    // (A list that could not be read is asked for again as the tab is opened again.)
    state.an.listError = null;
    clearIcm();
    state.icmUi.error = null;
    Object.assign(state, { mode, question: null, feedback: null, feedbackDetail: null, feedbackRows: null, feedbackMore: null });
    dropFlopHand();
    unseeFlop();
  }
  function setMode(mode) {
    if (mode === state.mode) return Promise.resolve();
    leaveTab(mode);
    emit();
    return enqueue(show);
  }
  function setSide(side) { state.side = side; emit(); }

  // ---- the range editor -------------------------------------------------------------------------------------
  // The editor belongs to the preset spot on screen (`state.editor.spotId`) and lives on the spot tab. Its weights
  // are painted only under a grant (`shown`) that one thing gives: an answer to `spot-ranges`, which came through
  // the gate (with the chart views on record), for this opening of the editor (`gen`) and this view of the page
  // (`gatePeriod`). A cover, a lock, leaving the tab, closing the editor, another spot and a lost authorization take
  // the grant back, and only the user opens it again (with a new read). The draft stays with its spot.
  // Painting, choosing a side and going back to the defaults are local and immediate: the one answer brings both
  // sides and both defaults, as one node answer brings the acting range and the opponent's (`setView`).
  // Every editor request carries a ticket; a request lets go only of its own wait, and is sent only while its
  // ticket still holds. A submit changes the screen only at its turn in the queue (not at the click).
  let editorSide = 0;
  let editorBrush = 1;
  let editorTokens = 0;
  // (`solved`: a preset spot whose ranges come from a preflop solve, #498 PR-C3.)
  const editorOffered = () => Boolean(state.presets?.edit) && Boolean(state.spot) && !state.spot.hero && ['preset', 'solved'].includes(state.spot.context?.origin)
    && state.spot.editable !== false && state.mode === 'spot' && !state.veiled && !state.locked && !authLost();
  function revokeEditor() {
    const editor = state.editor;
    if (!editor) return;
    editor.gen += 1;
    Object.assign(editor, { open: false, shown: false, waiting: null });
  }
  function editorFor(spotId) {
    if (state.editor?.spotId !== spotId) {
      state.editor = { spotId, open: false, shown: false, side: editorSide < (state.spot.context.positions?.length ?? 2) ? editorSide : 0, brush: editorBrush, draft: null, installed: null, defaults: null, gen: 0, waiting: null, error: null };
    }
    return state.editor;
  }
  const ticketOf = (kind) => ({ kind, token: (editorTokens += 1), spotId: state.editor.spotId, gen: state.editor.gen, period: gatePeriod });
  const owns = (ticket) => state.editor?.spotId === ticket.spotId && state.editor.gen === ticket.gen && state.editor.waiting?.token === ticket.token;
  // The request a ticket is for is still the one wanted: the same editor and opening, the same view, the spot tab.
  const holds = (ticket) => owns(ticket) && state.spot?.spotId === ticket.spotId && gatePeriod === ticket.period && editorOffered();
  const letGo = (ticket) => { if (state.editor?.waiting?.token === ticket.token) state.editor.waiting = null; };
  // A failed editor request, in this order: a failure about the whole page (a measurement run, an unreadable
  // drill state, a lost authorization) whoever asked; the spot unknown to the service (the solve on screen stays);
  // anything else as the editor's own notice, while the request is still its editor's. False when nothing more may
  // be asked of the service for the page as it is.
  function editorFailure(code, ticket) {
    if (code === 'DISPOSED') return false;
    if (hidesContent(code) || code === 'UNAUTHORIZED' || code === 'FORBIDDEN') { failure(code); return false; }
    if (code === 'LAB_NOT_FOUND') {
      // (Of a flop, the spot is gone, and its solve with it: the flop's place is back to where a spot is made.)
      if (state.spot?.spotId === ticket.spotId) { if (isFlop()) flopLost(); else { state.spot.editable = false; state.editor = null; } }
      return true;
    }
    if (owns(ticket)) state.editor.error = code;
    return true;
  }
  const editing = () => {
    const editor = state.editor;
    return editor && editor.open && editor.shown && !editor.waiting && editor.spotId === state.spot?.spotId && editorOffered() ? editor : null;
  };
  /** Opens the editor: its weights are read (through the gate) before anything of them is painted. */
  function openEditor() {
    if (disposed || !editorOffered()) return Promise.resolve();
    const editor = editorFor(state.spot.spotId);
    if (editor.waiting || (editor.open && editor.shown)) return Promise.resolve();
    const ticket = ticketOf('open');
    // (The editor's last notice stays until the open is sent: one called off, or never sent, leaves it standing.)
    editor.waiting = { kind: 'open', token: ticket.token };
    emit();
    return enqueue(async () => {
      try {
        if (!holds(ticket)) return;
        // Sent in the very turn its ticket was found to hold; the paint (which may run anything) comes after it.
        const asked = ask('/api/lab/spot-ranges', { method: 'POST', body: { spotId: ticket.spotId } });
        if (owns(ticket)) state.editor.error = null;
        emit();
        const answer = usable(await asked);
        if (!answer.ok) { editorFailure(answer.code, ticket); return; }
        if (!holds(ticket)) return;
        // It came through the gate just now.
        opened();
        const copy = (ranges) => ranges.map((range) => ({ ...range }));
        Object.assign(state.editor, { installed: copy(answer.ranges), defaults: copy(answer.defaults), open: true, shown: true, error: null });
        if (!state.editor.draft) state.editor.draft = copy(answer.ranges);
      } finally { letGo(ticket); }
    });
  }
  /** Closes the editor, at any time; a submit not sent yet is not sent, one already sent goes on. */
  function closeEditor() {
    if (!state.editor) return;
    revokeEditor();
    emit();
  }
  function setEditorSide(side) {
    const editor = editing();
    if (!editor || !Number.isInteger(side) || side < 0 || side >= editor.draft.length) return;
    editor.side = editorSide = side;
    emit();
  }
  function setBrush(weight) {
    const editor = editing();
    if (!editor || !EDITOR_BRUSHES.includes(weight)) return;
    editor.brush = editorBrush = weight;
    emit();
  }
  function paintClass(cls) {
    const editor = editing();
    if (!editor || typeof cls !== 'string' || !/^[2-9TJQKA]{2}[so]?$/.test(cls)) return;
    const range = { ...editor.draft[editor.side] };
    if (editor.brush > 0) range[cls] = editor.brush; else delete range[cls];
    editor.draft[editor.side] = range;
    emit();
  }
  function resetSide() {
    const editor = editing();
    if (!editor) return;
    editor.draft[editor.side] = { ...editor.defaults[editor.side] };
    emit();
  }
  function resetAll() {
    const editor = editing();
    if (!editor) return;
    editor.draft = editor.defaults.map((range) => ({ ...range }));
    emit();
  }
  // The draft says something else than the ranges the spot on screen was made with.
  const draftChanged = (editor = state.editor) => Boolean(editor?.draft && editor.installed)
    && editor.draft.some((range, side) => !sameDraft(range, editor.installed[side]));
  /** Solves the draft: a new spot from the one on screen, made by the service and then solved in its place. */
  function submitEdit() {
    const editor = editing();
    if (!editor || state.busy || !draftChanged(editor)) return Promise.resolve();
    // What is sent is the draft as it is at the click (nothing in the editor can change until the answer).
    const ranges = editor.draft.map((range) => normalizeDraft(range));
    const form = state.spot.form;
    const ticket = ticketOf('submit');
    // (An edit of a spot of a preflop solve is asked for, and used, in the view and with the source it was asked with, as the spot was.)
    const { source } = state;
    const gen = flopHandGen;
    const left = state.spot.context?.origin === 'solved' ? () => gen !== flopHandGen || state.source !== source || state.veiled || state.locked : () => false;
    // (The editor's last notice stays until the submit is sent: one that is not sent leaves it standing.)
    editor.waiting = { kind: 'submit', token: ticket.token };
    emit();
    return enqueue(async () => {
      // Looked at before anything is sent: a submit whose editor was closed or replaced, or that another change got
      // ahead of, sends nothing.
      if (!holds(ticket) || state.busy || left()) { letGo(ticket); return; }
      // What the tab is reading, and what the user picked after the click, is left as it is: a made spot takes the
      // screen (install supersedes it all), a refused one leaves it to go on.
      // (A change the service was too busy for keeps its retry and its notice: a refused edit changes nothing of the
      // spot on screen, so they still apply. A made spot replaces them.)
      state.busy = true;
      let readAgain = true;
      try {
        // Sent in the very turn its ticket was found to hold; the paint (which may run anything) comes after it.
        const hear = hearing(isFlop());
        const asked = ask('/api/lab/spot-edit', { method: 'POST', body: { spotId: ticket.spotId, ranges } });
        if (owns(ticket)) state.editor.error = null;
        emit();
        const { answer: made, current } = hear(await asked);
        if (left()) { heardLate(made); return; }
        if (made.ok) {
          readAgain = false;
          Object.assign(state, { retry: null, error: null, refused: null });
          // (An edited spot is not solved against a bot: the policy does not know the edit.)
          install({ spotId: made.spotId, spec: made.spec, context: made.context, defaults: made.defaults, hero: null, form, exploit: null, estimate: current ? made.estimate : null });
          await begun();
          return;
        }
        readAgain = editorFailure(made.code, ticket);
      } finally {
        state.busy = false;
        letGo(ticket);
      }
      // Refused: the tab is read again if it has nothing to show, behind whatever waits (a gate check, a later click).
      if (readAgain) void enqueue(show);
    });
  }
  // Makes a request that failed with "try again" once more. The two kinds have a button each: a change (making a
  // spot, starting a solve) and a read of what is on screen.
  function again(slot) {
    const kept = state[slot];
    // (A read is not made while the page is covered: its retry is kept for when the cover is lifted.)
    if (!kept || state.busy || authLost() || (slot === 'retryContent' && state.veiled)) return;
    state[slot] = null;
    state[slot === 'retry' ? 'error' : 'readError'] = null;
    emit();
    if (kept.valid()) void kept.again();
  }
  const retryChange = () => again('retry');
  const retryRead = () => again('retryContent');
  /** Asks whether content may still be shown; another tab may have opened a measurement run. */
  function cover() {
    revokeEditor();
    dropReachRefusal();
    clearHistory();
    clearPfContent();
    clearPreContent();
    clearAn();
    clearLib();
    if (state.veiled) return;
    state.veiled = true;
    const flop = saysFlop();
    dropFlopHand();
    unseeFlop();
    offScreen(flop ? 'flop' : 'cover');
    follow();
    emit();
  }
  // The gate let something through just now. A minute from now, unless it does again, the content is covered:
  // by a timer of its own, so that the minute does not depend on when the next check happens to come round.
  function opened() {
    lastOpen = now();
    if (deadline !== null) clearDeadline(deadline);
    if (disposed) return;
    // The timer that is armed is the minute: when it fires, it covers (no clock is asked again).
    deadline = setDeadline(() => { deadline = null; if (hasContent()) { gatePeriod += 1; cover(); } }, VIEW_LIMIT_MS);
  }
  // Whether that minute is over by the clock, whose timer may not have come round yet.
  const minuteOver = () => now() >= lastOpen + VIEW_LIMIT_MS;
  // Whether there is anything on the page the gate has to have let through.
  const hasContent = () => Boolean(state.spot || state.refused || state.history || pfHas() || preHas() || anHas() || libHas() || state.icm || state.flopHand || state.solvedHand || state.link || state.source);
  /**
   * Asks whether content may still be shown; another tab may have opened a measurement run. One check waits at a
   * time. Content stays on screen only while the gate has said "open" conclusively within the last minute: a check
   * that is held up in the queue, fails, or comes back "ask again" does not count, and when the minute is over the
   * content is covered until one does.
   */
  function checkGate() {
    if (hasContent() && minuteOver()) cover();
    if (gateWaiting) return gateWaiting;
    const run = enqueue(async () => {
      gateWaiting = null;
      if (!hasContent() && !state.veiled && !state.locked) return;
      // The view this check is for, and until when its answer counts: one to a check sent before the page last came back, or before
      // the minute was over and heard after it, does not uncover the page; the gate is asked again. (Both are settled as it is
      // sent, whatever is heard meanwhile. The answer to a check sent after the minute counts for a minute from then.)
      const period = gatePeriod;
      const until = (minuteOver() ? now() : lastOpen) + VIEW_LIMIT_MS;
      const gate = usable(await ask(GATE), GATE);
      if (gate.code === 'DISPOSED') return;
      // "Locked", or a failure that says the same (a measurement run is open, the drill's state cannot be read).
      if (gate.ok && gate.locked) { lockScreen(gate.code ?? 'GRID_LOCKED'); return; }
      if (!gate.ok && hidesContent(gate.code)) { lockScreen(gate.code); return; }
      if (!gate.ok && serviceLost(gate.code)) failure(gate.code, 'readError');
      const open = gate.ok && gate.locked === false && gate.retry !== true;
      state.gateUnknown = !open;
      const stale = period !== gatePeriod || now() >= until;
      // (Nor does any answer while the page is out of view: nobody would see what it shows.)
      // (A measurement restriction heard on the large-field lane is being applied in the queue behind this check: the cover stays.)
      // (One that says nothing for certain keeps nothing on screen: what is there goes as its minute does, by the clock too.)
      if (!open && hasContent() && minuteOver()) cover();
      if (open && stale && !away && !restricting) void checkGate();
      if (!open || stale || away || restricting) return;
      opened();
      // The run that locked the page is over: the notice goes (what was on screen then stays gone).
      const wasLocked = state.locked;
      unlock();
      // (What the tab shows is read behind whatever is waiting, another gate check included. The preflop tab reads its solve
      // again once a lock is over, as after a cover: the lock took its content and kept its metadata.)
      // (A played hand's flop decisions that a lock took off are asked for again. So is where an analysis stands, and what there is of the
      // library; none of their values.)
      if (state.veiled || (isFlop() && flopTab() && isUnseen()) || flopListWanted() || solvedListWanted() || (wasLocked && ((state.mode === 'preflop' && state.pre.solve) || state.mode === 'analysis' || state.mode === 'library'))) { state.veiled = false; void enqueue(show); }
    });
    gateWaiting = run;
    return run;
  }
  /** The page comes back into view after a while unseen: whatever it shows is covered until the gate has been asked. */
  function resume() {
    away = false;
    gatePeriod += 1;
    state.gateUnknown = false;
    cover();
    return checkGate();
  }
  /**
   * The page goes out of view: what it shows is covered at once, like the minute's cover, so that nothing is read for
   * the screen, and nothing read before is put on it, until it is back in view and the gate says "open" (#371).
   */
  function hide() {
    away = true;
    cover();
  }

  // ---- the trainer record -------------------------------------------------------------------------------------
  // The trends of the answers the service kept, on the trainer tab of a service that keeps them (`trainerLog`). They
  // passed the gate like content: on screen they are covered by the same minute and checks, and a cover, a lock,
  // leaving the tab, another period and a lost authorization take them off (`historyGen`); only the user asks again.
  const historyOffered = () => state.presets?.trainerLog === true;
  function clearHistory() {
    historyGen += 1;
    Object.assign(state, { history: null, historyLoading: false, historyError: null });
  }
  /** Asks for the trends of the period picked. A later ask, or anything that clears them, voids an earlier one. */
  function loadHistory() {
    // (After a refused authorization nothing is asked for: the trends would not be used.)
    if (!historyOffered() || state.mode !== 'trainer' || state.veiled || state.locked || disposed || authLost()) return Promise.resolve();
    clearHistory();
    const gen = historyGen;
    const period = state.historyPeriod;
    state.historyLoading = true;
    emit();
    return enqueue(async () => {
      try {
        if (gen !== historyGen) return;
        const answer = usable(await ask('/api/lab/trainer-history', { method: 'POST', body: { period } }));
        if (answer.code === 'DISPOSED') return;
        if (!answer.ok) {
          // About the whole page, whoever asked and whenever the answer comes.
          if (hidesContent(answer.code) || answer.code === 'LAB_NOT_FOUND' || answer.code === 'UNAUTHORIZED' || answer.code === 'FORBIDDEN') { failure(answer.code, 'readError'); return; }
          if (serviceLost(answer.code)) lose(answer.code);
          if (gen === historyGen) state.historyError = answer.code;
          return;
        }
        if (gen !== historyGen || state.mode !== 'trainer' || state.veiled || state.locked || state.historyPeriod !== period) return;
        // Bound to the period it was asked for: an unreadable record's answer names no period of its own (it is given
        // the one asked for); trends of another period than the one asked for are not shown under it.
        const { ok: _ok, ...summary } = answer;
        if (summary.available !== false && summary.period !== period) { state.historyError = 'LAB_HISTORY_MISMATCH'; return; }
        state.history = summary.available === false ? { ...summary, period } : summary;
        // They came through the gate just now (installed first: the minute is theirs).
        opened();
      } finally {
        if (gen === historyGen) state.historyLoading = false;
      }
    });
  }
  /** Picks a period: the trends of another one come off, and this one's are asked for. */
  function setHistoryPeriod(period) {
    // (After a refused authorization or once the page is left, nothing changes: no trends can be asked for.)
    if (disposed || authLost() || !Object.hasOwn(TRAINER_PERIOD_LABELS, period) || period === state.historyPeriod) return Promise.resolve();
    clearHistory();
    state.historyPeriod = period;
    return loadHistory();
  }

  // ---- the push/fold and ICM tabs (#413 PR-C) -------------------------------------------------------------------
  // Two more tabs on the same page: an ICM calculator and the push/fold solve with its 13x13 grid and trainer. They are
  // content like the trainer record's trends: what they hold passed the gate, is covered by the same minute and checks, and
  // a cover, a lock, leaving the tab and a lost authorization take it off (`pfGen` voids what was on its way); only the user
  // asks again. The solve's progress is numbers, not content: it stays through a cover and a tab change (so a long solve is
  // not lost), and goes with a lock or a refused authorization. The review list of missed hands is this window's own and
  // is gone when the page is refreshed.
  const isPfMode = () => state.mode === 'icm' || state.mode === 'pushfold';
  // A read of the push/fold, the preflop or the analysis tab (`of`: its place in the state) that failed waits to be made again by the
  // page's own button for that, as a postflop read does (`retryContent`), for as long as it is still the one wanted (`valid`). What was
  // said of it goes with it: as it is made again, as another read takes its place, and as the tab's content comes off.
  function tabRetry(of, again, valid) {
    state.retryContent = { of, again: () => { tabSaid(of); emit(); return again(); }, valid, detail: false };
  }
  function tabSaid(of) { state[of].error = null; }
  function dropTabRetry(of) {
    if (state.retryContent?.of !== of) return;
    state.retryContent = null;
    tabSaid(of);
    // (Its button too, whatever paints next: it would do nothing.)
    offScreen('retry');
  }
  // The minute is the postflop view's: what is on screen is covered a minute after the gate last let something through, and an
  // answer that comes late is shown and arms the minute again (the service passes its gate on every request, so what it answers was
  // let through when it answered). Requests on their way are not content. `busy` is the user's asks (a count, so that the answer
  // to one does not free the button of another).
  const pfHas = () => Boolean(state.pf.icm || state.pf.result || state.pf.grid || state.pf.question);
  let pfAsks = 0;
  const pfAsking = (delta) => { pfAsks = Math.max(0, pfAsks + delta); state.pf.busy = pfAsks > 0; };
  let pfGen = 0;       // moves whenever the content comes off: an answer asked for before is dropped
  let pfPickSeq = 0;   // moves with every look at a node: only the latest one's answer is put on screen
  let pfWatch = 0;     // moves whenever the poll of the solve is cancelled
  let pfPoller = null;
  function clearPfContent() {
    // What was on screen comes off the screen now, not with the next paint (which may fail): and by the mode it was shown for,
    // not by what the controller holds (a resubmission has cleared that already).
    if (pfHas()) offScreen('tab');
    dropTabRetry('pf');
    pfGen += 1;
    pfPickSeq += 1;
    Object.assign(state.pf, { icm: null, result: null, grid: null, nodeKey: null, question: null, graded: null, error: null, busy: false });
  }
  // The id of the solve the service holds for this page (the last one it accepted): a start that is refused must still name it
  // when it is tried again, as the replacement. Only a lock, a lost authorization, leaving the page or the service saying it is
  // gone let it go.
  function clearPf(keepHeld = false) {
    if (!keepHeld) pfHeld = null;
    clearPfContent();
    pfWatch += 1;
    if (pfPoller) { clearTimer(pfPoller); pfPoller = null; }
    state.pf.solve = null;
    state.pf.stalled = false;
    state.pf.starting = false;
    state.pf.solveError = null;
    state.pf.occupied = null;
  }
  // A failure of one of these requests. About the whole page whoever asked and whenever the answer comes: a measurement
  // run (the content comes off), a refused authorization; the rest is the tab's own notice.
  // A refusal about the whole page (a measurement run, a refused authorization) is taken whoever asked, however late the
  // answer comes: a request that was superseded does not hide it.
  const pfPageWide = (code) => hidesContent(code) || code === 'UNAUTHORIZED' || code === 'FORBIDDEN';
  // `scope` 'solve': a failure of the background look at the solve (it is shown on the push/fold tab only, apart from the notice
  // of what the user asked for on the tab they are on).
  function pfFail(code, gen, current = true, scope = 'tab') {
    if (code === 'DISPOSED') return;
    if (pfPageWide(code)) { failure(code, 'readError'); return; }
    if (serviceLost(code)) lose(code);
    if (scope === 'solve') { state.pf.solveError = code; return; }
    if (gen === pfGen && current) state.pf.error = code;
  }
  // A refusal that says the solve is gone, for the solve the page holds: only what belongs to it goes (a newer solve or the
  // calculator's answer is not touched: the ids must be the same).
  function pfGone(code, id) {
    // (a solve the service says it lost, or that failed there, is over: the slot is free and its id is no longer anyone's)
    if ((code !== 'LAB_NOT_FOUND' && code !== 'LAB_FAILED') || state.pf.solve?.id !== id) return false;
    pfDropSolve(code);
    return true;
  }
  // The solve is gone from the service (it let it go, or the page's token changed): only what belongs to it goes.
  function pfDropSolve(code = 'LAB_NOT_FOUND') {
    pfWatch += 1;
    pfHeld = null;
    if (pfPoller) { clearTimer(pfPoller); pfPoller = null; }
    // (not `pfGen`: that is the calculator's ticket too, and a calculation on its way is not the solve's)
    pfPickSeq += 1;
    dropTabRetry('pf');
    if (state.pf.result || state.pf.grid || state.pf.question) offScreen('tab');
    Object.assign(state.pf, { solve: null, result: null, grid: null, nodeKey: null, question: null, graded: null, stalled: false, starting: false,
      solveError: code });
  }
  // The push/fold solve this page held was replaced by a start of another kind: its poll, its content and its id go, as when the service let
  // it go (`pfDropSolve`, with no notice). What the user asked of the tab since is not the solve's and keeps its turn: a calculation
  // (its ticket, `pfGen`, does not move) and a push/fold start on its way behind that one, which names the solve it meant to replace
  // and is answered by the service (the place is the other solve's now: LAB_OCCUPIED, said with the solve to replace by name).
  function pfReplaced() {
    pfHeld = null;
    if (!state.pf.starting) pfDropSolve(null);
  }
  const pfUsable = () => !state.veiled && !state.locked && !disposed && !authLost();
  /** The calculator: stacks (whole chips) and a payout preset id or share list. */
  function pfIcm(input) {
    if (!pfUsable() || state.mode !== 'icm') return Promise.resolve();
    clearPfContent();
    const gen = pfGen;
    pfAsking(1);
    emit();
    return enqueue(async () => {
      try {
        if (gen !== pfGen) return;
        const answer = usable(await ask('/api/lab/icm', { method: 'POST', body: input }));
        if (answer.code === 'DISPOSED') return;
        if (!answer.ok) { pfFail(answer.code, gen); return; }
        if (gen !== pfGen || state.mode !== 'icm' || !pfUsable()) return;
        state.pf.icm = answer.icm;
        opened();
      } finally { pfAsking(-1); }
    });
  }
  /** Starts a push/fold solve: `{ seats, stacksBb, ante, payouts }`. It replaces the solve this page had. */
  function pfStart(input, replace = null) {
    if (!pfUsable() || state.mode !== 'pushfold') return Promise.resolve();
    // One start at a time: while one is on its way (it may have been accepted without the page knowing yet) another cannot be sent.
    if (state.pf.starting) return Promise.resolve();
    // (`replace` is the user's own word for a solve that the service says is open and the page does not hold)
    const old = replace ?? state.pf.solve?.id ?? pfHeld ?? ownSolveId ?? preHeld;
    clearPf(true);
    state.pf.occupied = null;
    const gen = pfGen;
    const watching = pfWatch;
    pfAsking(1);
    state.pf.starting = true;
    emit();
    return enqueue(async () => {
      try {
        if (watching !== pfWatch) return;
        // Asked to replace the turn or river solve on screen: what the lab's views read of it goes as the request goes, as it does
        // when a postflop start is sent (`begin`) — the service may let that solve go whatever its answer says. If it is still
        // there, they are read again as the tab that shows it does (the spot tab or "my hand": `show`; design 10).
        // (What the views said is taken off the screen with them, and with it whatever this tab shows: it is painted again at once.)
        if (old && old === state.solve?.solveId) { dropViews(); emit(); }
        // (It takes its turn behind whatever solve is being asked for, as a postflop one does.)
        const answer = usable(await ask('/api/lab/pushfold-solve', { method: 'POST', ...patience('river', { queued: true }), body: { ...input, ...(old ? { replace: old } : {}) } }));
        if (answer.code === 'DISPOSED') return;
        if (!answer.ok) {
          // The table that was there when the page asked is not there now: the page says so, with how to build it.
          const tables = state.presets?.pushFold?.tables;
          if (tables && (answer.code === 'PFLAB_TABLE_MISSING' || answer.code === 'PFLAB_TABLE_MISMATCH')) {
            // the table the refusal is about (the service names it); without a name, the one a solve of that many seats reads last
            const which = answer.table === 'pair' || answer.table === 'triple' ? answer.table : input.seats >= 3 ? 'triple' : 'pair';
            tables[which] = answer.code === 'PFLAB_TABLE_MISSING' ? 'missing' : 'mismatch';
          }
          // Another solve is open (another tab's, or this page's from before a reload): the page says so and offers to replace it by name.
          if (answer.code === 'LAB_OCCUPIED' && typeof answer.solve?.solveId === 'string' && watching === pfWatch) state.pf.occupied = { id: answer.solve.solveId, input, ...(answer.solve.kind ? { kind: answer.solve.kind } : {}) };
          // (A postflop solve this page showed is not the one in the place: what the views read of it goes — design 10.)
          if (answer.code === 'LAB_OCCUPIED' && typeof answer.solve?.solveId === 'string' && answer.solve.solveId !== state.solve?.solveId) dropViews(answer);
          pfFail(answer.code, gen);
          return;
        }
        // The solve that was accepted is the page's to control (progress, stop, replace) however the tab or the cover moved
        // meanwhile: only a lock, a lost authorization, another start or leaving the page let it go.
        if (watching !== pfWatch) return;
        state.pf.solve = answer.pushfold;
        pfHeld = answer.pushfold.id;
        if (preHeld !== null || state.pre.solve) preReplaced();
        noOffers();
        // (a postflop solve this page held was replaced by this start: its poll, its content and its id go with it; a flop's
        // takes the flop's place back to where a spot is made)
        if (isFlop() && state.solve) flopLost(null);
        else if (ownSolveId !== null || state.solve) { unwatch(); staleRuns = 0; state.stalled = false; clearContent(); Object.assign(state, { solve: null, occupied: null, progressError: null }); }
        ownSolveId = null;
        pfSchedule(answer.pushfold.id);
      } finally { pfAsking(-1); if (watching === pfWatch) state.pf.starting = false; }
    });
  }
  function pfSchedule(id) {
    if (pfPoller) clearTimer(pfPoller);
    const watching = pfWatch;
    pfPoller = setTimer(() => { pfPoller = null; if (watching === pfWatch) void enqueue(() => pfPoll(id, watching)); }, POLL_MS);
  }
  // One look at the solve: its progress, and, once it is over, what it came to.
  async function pfPoll(id, watching) {
    if (watching !== pfWatch || state.pf.solve?.id !== id) return;
    const gen = pfGen;   // the content this look is for: if it comes off meanwhile, a finished solve is read again, not shown from here
    const answer = usable(await ask(`/api/lab/pushfold-solve?id=${encodeURIComponent(id)}`));
    if (answer.code === 'DISPOSED') return;
    if (!answer.ok && pfPageWide(answer.code)) { pfFail(answer.code, pfGen); return; }
    if (watching !== pfWatch) return;
    if (!answer.ok) {
      if (answer.code === 'LAB_NOT_FOUND' || answer.code === 'LAB_FAILED') { pfDropSolve(answer.code); return; }
      pfFail(answer.code, pfGen, true, 'solve');
      // The connection is gone: the page stops asking by itself ("look again" is the user's), like the postflop solve's.
      if (serviceLost(answer.code)) { state.pf.stalled = true; return; }
      if (hidesContent(answer.code)) return;
      pfSchedule(id);
      return;
    }
    state.pf.stalled = false;
    state.pf.solveError = null;
    state.pf.solve = { id, ...answer.pushfold };
    if (answer.pushfold.phase === 'running') { pfSchedule(id); return; }
    await pfShow(gen === pfGen ? answer : null);
  }
  /** What the tab shows once the solve is over: its result, and the grid of a node. Read again after a cover. */
  async function pfShow(known = null) {
    // (A read that failed and waits for the user is not made again behind their back, as in `show`.)
    if (state.mode !== 'pushfold' || state.retryContent) return;
    const solve = state.pf.solve;
    if (!solve || solve.phase === 'running' || !pfUsable()) return;
    const gen = pfGen;
    const pick = (pfPickSeq += 1);
    if (!state.pf.result) {
      const answer = known ?? usable(await ask(`/api/lab/pushfold-solve?id=${encodeURIComponent(solve.id)}`));
      if (answer.code === 'DISPOSED') return;
      if (!answer.ok) { if (!pfPageWide(answer.code) && pfGone(answer.code, solve.id)) return; pfReadFail(answer.code, gen, pick); return; }
      if (gen !== pfGen || !pfUsable() || !answer.result) return;
      state.pf.result = answer.result;
      opened();
    }
    const first = state.pf.nodeKey ?? state.pf.result.nodes[0]?.key;
    if (first !== undefined && !state.pf.grid && pick === pfPickSeq) await pfGrid(first, gen, pick);
  }
  // A read of the finished solve failed: what the tab lacks is read again when the user says so, unless the page looks elsewhere by then.
  function pfReadFail(code, gen, pick, again = null) {
    pfFail(code, gen, pick === pfPickSeq);
    const valid = () => gen === pfGen && pick === pfPickSeq && state.mode === 'pushfold';
    // (Looked at again in its turn: a missed hand picked while it waited is asked with a read of its own, which this one would void.)
    const anew = () => enqueue(async () => { if (valid()) await pfShow(); });
    if (state.pf.error === code && valid()) tabRetry('pf', again ?? anew, valid);
  }
  async function pfGrid(key, gen, pick, again) {
    const id = state.pf.solve?.id;
    if (!id || !pfUsable()) return;
    const answer = usable(await ask('/api/lab/pushfold-node', { method: 'POST', body: { id, key } }));
    if (answer.code === 'DISPOSED') return;
    if (!answer.ok) { if (!pfPageWide(answer.code) && pfGone(answer.code, id)) return; pfReadFail(answer.code, gen, pick, again); return; }
    if (gen !== pfGen || pick !== pfPickSeq || state.mode !== 'pushfold' || !pfUsable() || state.pf.solve?.id !== id) return;
    state.pf.nodeKey = key;
    state.pf.error = null;
    state.pf.grid = answer.grid;
    state.pf.question = null;
    state.pf.graded = null;
    opened();
  }
  /** Looks at a decision node of the finished solve. */
  function pfPick(key) {
    if (!pfUsable() || state.mode !== 'pushfold' || !state.pf.result?.nodes.some((node) => node.key === key)) return Promise.resolve();
    const gen = pfGen;
    const pick = (pfPickSeq += 1);
    dropTabRetry('pf');
    state.pf.nodeKey = key;
    state.pf.grid = null;
    state.pf.question = null;
    state.pf.graded = null;
    emit();
    return enqueue(async () => { if (gen === pfGen && pick === pfPickSeq) await pfGrid(key, gen, pick); });
  }
  /** Stops the solve after the iteration in hand. */
  function pfStop() {
    const id = state.pf.solve?.id;
    if (!id || state.pf.solve.phase !== 'running' || !pfUsable()) return Promise.resolve();
    const watching = pfWatch;
    return enqueue(async () => {
      // (a look before this one may have found the solve gone, or a lock: then there is nothing to stop)
      if (watching !== pfWatch || state.pf.solve?.id !== id) return;
      const answer = usable(await ask('/api/lab/pushfold-stop', { method: 'POST', body: { id } }));
      if (answer.code === 'DISPOSED') return;
      if (!answer.ok && pfPageWide(answer.code)) { pfFail(answer.code, pfGen); return; }
      if (watching !== pfWatch) return;
      if (!answer.ok) { if (pfGone(answer.code, id)) return; pfFail(answer.code, pfGen, true, 'solve'); return; }
      state.pf.solveError = null;
      state.pf.solve = { id, ...answer.pushfold };
      pfSchedule(id);
    });
  }
  /** The poll gave up (the connection dropped): look again. */
  function pfRecheck() {
    const id = state.pf.solve?.id;
    if (id && pfUsable()) { state.pf.stalled = false; pfSchedule(id); emit(); }
    return Promise.resolve();
  }
  /** A question: a hand drawn at the node on screen. */
  function pfAsk() {
    const { grid, result } = state.pf;
    if (!grid || !result || !pfUsable()) return;
    const node = result.nodes.find((n) => n.key === grid.key);
    if (!node) return;
    state.pf.question = pfQuestion(grid, node.kind, random);
    state.pf.graded = null;
    emit();
  }
  /** The answer, 'go' (push or call) or 'fold'. A wrong one goes to this window's review list. */
  function pfAnswer(choice, asked) {
    const question = state.pf.question;
    // The answer is for the question the button was drawn for: a button that is still on screen after the question changed (a
    // repaint that failed) does not grade the new one.
    if (asked !== undefined && asked !== question) return;
    if (!question || state.pf.graded || (choice !== 'go' && choice !== 'fold') || !pfUsable()) return;
    const graded = pfGrade(question, choice);
    state.pf.graded = graded;
    const done = state.pf.result;
    // A miss belongs to the solve it was missed in (its stacks, ante, prizes and how far it was solved): the same node and hand of
    // another solve is another spot.
    if (graded.verdict === 'wrong' && done && !state.pf.misses.some((m) => m.setup === pfSetupKey(done) && m.key === question.key && m.cls === question.cls)) {
      const node = done.nodes.find((n) => n.key === question.key);
      state.pf.misses.push({ setup: pfSetupKey(done), setupLabel: pfSetupLabel(done), key: question.key, cls: question.cls, kind: question.kind, label: node ? pfNodeLabel(node) : question.key });
    }
    emit();
  }
  /** Asks a missed hand again (its node is read again if it is not the one on screen). */
  function pfReview(index) {
    const miss = state.pf.misses[index];
    // Only against the solve it was missed in (the same request solves to the same strategy): another one has other frequencies.
    if (!miss || !pfUsable() || state.mode !== 'pushfold' || !state.pf.result || miss.setup !== pfSetupKey(state.pf.result)) return Promise.resolve();
    const again = () => {
      const cell = state.pf.grid?.rows.flat().find((c) => c.cls === miss.cls);
      if (!cell) return;
      state.pf.question = { key: miss.key, seat: state.pf.grid.seat, kind: miss.kind, cls: miss.cls, p: cell.p };
      state.pf.graded = null;
    };
    const gen = pfGen;
    const pick = (pfPickSeq += 1);
    dropTabRetry('pf');
    state.pf.nodeKey = miss.key;
    state.pf.grid = null;
    state.pf.question = null;
    state.pf.graded = null;
    emit();
    return enqueue(async () => { if (gen === pfGen && pick === pfPickSeq) { await pfGrid(miss.key, gen, pick, () => pfReview(index)); if (gen === pfGen && pick === pfPickSeq && state.pf.grid?.key === miss.key) again(); } });
  }

  // ---- the preflop tab (#498 PR-B1) -----------------------------------------------------------------------------
  // A deep preflop solve, run in the lab's solver child. What the tab shows of a finished result (its summary and its nodes) is
  // content like the push/fold tab's: it passed the gate, is covered by the same minute and checks (each answer arms the minute
  // with `opened()`), and a cover, a lock, leaving the tab and a lost authorization take it off (`preGen` voids what was on its
  // way). The solve's metadata is not content: the poll of it does not arm the minute; it stays through a cover, a lock and a tab
  // change with its stop button, and goes with a lost authorization. A live solve shows no value at all.
  // Every way the content comes off (a cover, a lock, a tab change, a lost authorization, leaving the page, another start, the
  // solve gone) goes through clearPreContent or preDropSolve and so moves `preGen`, and every change of the solve is one of them:
  // an answer about the content checks `preGen` and nothing else of the page.
  const preHas = () => Boolean(state.pre.summary);    // (a node is read only under a summary)
  let preGen = 0;       // moves whenever the content comes off: an answer asked for before is dropped
  let prePickSeq = 0;   // moves with every look at a node: only the latest one's answer is put on screen
  let preWatch = 0;     // moves whenever the poll of the solve is cancelled
  let prePoller = null;
  let preInput = null;  // what the solve shown was asked with (the user's own input, not content): "다시 풀기" asks it again
  function clearPreContent() {
    if (preHas()) offScreen('tab');
    dropTabRetry('pre');
    preGen += 1;
    Object.assign(state.pre, { summary: null, node: null, trail: [], picked: null, error: null, errorAnswer: null });
  }
  function clearPre(keepHeld = false) {
    if (!keepHeld) preHeld = null;
    clearPreContent();
    preWatch += 1;
    if (prePoller) { clearTimer(prePoller); prePoller = null; }
    Object.assign(state.pre, { solve: null, stalled: false, starting: false, solveError: null, solveAnswer: null, occupied: null });
  }
  // The preflop solve this page held was replaced by a start of another kind: its poll, its content and its id go. A preflop start
  // the user sent since, on its way behind that one, keeps its turn: it names the solve it meant to replace and is answered by the
  // service (LAB_OCCUPIED when the place is another's, said with the solve to replace by name), as the push/fold tab's is.
  function preReplaced() {
    preHeld = null;
    if (!state.pre.starting) clearPre();
  }
  // A failure of one of the tab's requests: about the whole page (a measurement run, a refused authorization) whoever asked and
  // however late; the rest is the tab's own notice (`answer` says why, when the service did).
  function preFail(code, gen, answer = null, current = true, scope = 'tab') {
    if (code === 'DISPOSED') return;
    if (pfPageWide(code)) { failure(code, 'readError'); return; }
    if (serviceLost(code)) lose(code);
    if (scope === 'solve') { state.pre.solveError = code; state.pre.solveAnswer = answer; return; }
    if (gen === preGen && current) { state.pre.error = code; state.pre.errorAnswer = answer; }
  }
  // The service no longer has the solve, or its result (LAB_NOT_FOUND, `gone`): what belongs to it goes; why stays said.
  // (Nothing is waiting to go on with it: a start pending lets the solve go first, or, started for a hand, goes on without it; a look or a stop of it
  // checks the solve.)
  function preDropSolve(answer) {
    if (state.pre.solve?.solveId === preHeld) preHeld = null;
    if (prePoller) { clearTimer(prePoller); prePoller = null; }
    if (preHas()) offScreen('tab');
    dropTabRetry('pre');
    preGen += 1;
    Object.assign(state.pre, { solve: null, summary: null, node: null, trail: [], picked: null, stalled: false, starting: false, solveError: answer.code, solveAnswer: answer });
  }
  const preUsable = () => pfUsable();
  // Another solve holds the place: the push/fold and the postflop solve this page held were replaced by it.
  function heldOver() {
    if (pfHeld !== null || state.pf.solve) pfReplaced();
    if (isFlop() && state.solve) flopLost(null);
    else if (ownSolveId !== null || state.solve) { unwatch(); staleRuns = 0; state.stalled = false; clearContent(); Object.assign(state, { solve: null, occupied: null, progressError: null }); }
    ownSolveId = null;
  }
  // A solve that this page started took the place: an offer to replace the one that held it is no one's now, on whichever tab, nor
  // is it so any more that another holds it. (The start may have waited to be retried, which any tab lets it be.)
  function noOffers() {
    for (const tab of [state, state.pf, state.pre, state.an, state.lib]) tab.occupied = null;
    for (const tab of [state.pf, state.pre]) if (tab.error === 'LAB_OCCUPIED') tab.error = null;
  }
  function placeTaken() {
    heldOver();
    noOffers();
  }
  /**
   * Starts a preflop solve: `{ seats, stacksBb, anteBbPercent, payouts }`. A solve this page holds, of any kind, is named as the one it replaces.
   * `link` (#498 PR-C3): the solve is of a played hand's game, and `input` the whole body the service gave for it, sent as it is; any other start, one
   * the user made of the form, ends the link.
   */
  function preStart(input, replace = null, link = null) {
    if (!preUsable() || state.mode !== 'preflop' || state.pre.starting) return Promise.resolve();
    if (link === null) state.link = null; else link.solveId = null;
    // (`preHeld` is the last preflop solve the service took for this page: set as it starts, let go once it is stopped, gone or
    // replaced. A live one is always it.)
    const old = replace ?? preHeld ?? pfHeld ?? ownSolveId;
    // (One started for a hand may yet not be sent: until it is its turn, the solve that is on the tab stays there, with its stop.)
    if (link === null) clearPre(true);
    let gen = preGen;
    let watching = preWatch;
    state.pre.starting = true;
    emit();
    return enqueue(async () => {
      try {
        if (watching !== preWatch) return;
        // (One started for a hand is the hand's: sent only while its link stands on the tab it was started on, with nothing over it.)
        if (link !== null) {
          if (state.link !== link || state.mode !== 'preflop' || state.veiled || state.locked) return;
          clearPre(true);
          state.pre.starting = true;
          [gen, watching] = [preGen, preWatch];
          emit();
        }
        // Asked to replace the turn or river solve on screen: what the lab's views read of it goes as the request goes, as it does
        // for a push/fold start — the service may let that solve go whatever its answer says (design 10).
        if (old && old === state.solve?.solveId) { dropViews(); emit(); }
        // (It may take its turn behind a solve that is being asked for, as a push/fold start does.)
        const answer = usable(await ask('/api/lab/preflop-solve', { method: 'POST', ...patience('river', { queued: true }), body: { ...input, ...(old ? { replace: old } : {}) } }));
        if (answer.code === 'DISPOSED') return;
        if (!answer.ok) {
          // (A table the start needs is not there, or not the committed one: the refusal says which, and the tab words it from the
          // refusal alone. The push/fold tab's table status is the push/fold tab's: nothing of the preflop tab changes it.)
          // (Nor is it offered for a hand whose link is gone.)
          if (answer.code === 'LAB_OCCUPIED' && typeof answer.solve?.solveId === 'string' && watching === preWatch && (link === null || state.link === link)) state.pre.occupied = { id: answer.solve.solveId, input, ...(answer.solve.kind ? { kind: answer.solve.kind } : {}), ...(link === null ? {} : { link }) };
          // (A postflop solve this page showed is not the one in the place: what the views read of it goes — design 10.)
          if (answer.code === 'LAB_OCCUPIED' && typeof answer.solve?.solveId === 'string' && answer.solve.solveId !== state.solve?.solveId) dropViews(answer);
          preFail(answer.code, gen, answer);
          return;
        }
        // (Nothing lets the solve go while its start is on its way: a second start waits for this one, `starting`; a lost
        // authorization or leaving the page answers this one with a refusal; anything else waits its turn behind it.)
        state.pre.solve = answer.preflop;
        preInput = input;
        if (link !== null) link.solveId = answer.preflop.solveId;
        const live = PRE_LIVE.has(answer.preflop.state);
        // A solve was started (or the same live one found): whatever solve of another kind this page held was replaced by it, and an
        // offer to replace the solve that held the place is no one's now (the place is this page's). One that was started may be over
        // before its answer came (done, failed or stopped): it says its deadline all the same. A hit, a record of a result that was
        // there, has none (`limitMs` null) and took nothing: the solve that is live, of whatever kind, goes on.
        if (live || typeof answer.preflop.limitMs === 'number') {
          // (the last preflop solve the service took for this page, over or not, as one polled to its end stays)
          preHeld = answer.preflop.solveId;
          placeTaken();
        }
        if (live) { preSchedule(answer.preflop.solveId); return; }
        // Over: what it came to (a hit's result, or that of a solve done before its answer came) is read through the gate.
        if (answer.preflop.state === 'done') await preShow();
      } finally { if (watching === preWatch) state.pre.starting = false; }
    });
  }
  function preSchedule(id) {
    if (prePoller) clearTimer(prePoller);
    const watching = preWatch;
    prePoller = setTimer(() => { prePoller = null; void enqueue(() => prePoll(id, watching)); }, POLL_MS);
  }
  // One look at the solve: its metadata; once it is done, its summary (that answer came through the gate).
  async function prePoll(id, watching) {
    // (A poll that waited behind a stop, or behind anything else that heard the solve is over, has nothing to ask.)
    if (watching !== preWatch || state.pre.solve?.solveId !== id || !PRE_LIVE.has(state.pre.solve.state)) return;
    const gen = preGen;
    const answer = usable(await ask(`/api/lab/preflop-solve?id=${encodeURIComponent(id)}`));
    if (answer.code === 'DISPOSED') return;
    if (!answer.ok && pfPageWide(answer.code)) { preFail(answer.code, preGen); return; }
    if (watching !== preWatch) return;
    if (!answer.ok) {
      if (answer.code === 'LAB_NOT_FOUND') { preDropSolve(answer); return; }
      preFail(answer.code, preGen, answer, true, 'solve');
      // The connection is gone: the page stops asking by itself ("look again" is the user's).
      if (serviceLost(answer.code)) { state.pre.stalled = true; return; }
      preSchedule(id);
      return;
    }
    // (A poll is made only while the page is not stalled: nothing to take back of that.)
    state.pre.solveError = null;
    state.pre.solveAnswer = null;
    state.pre.solve = answer.preflop;
    if (PRE_LIVE.has(answer.preflop.state)) { preSchedule(id); return; }
    if (answer.preflop.state === 'done') await preShow(gen === preGen && answer.summary ? answer : null);
  }
  /** What the tab shows of a finished solve: its summary and the node on screen. Read again after a cover, a lock or a tab change. */
  async function preShow(known = null) {
    // (As pfShow.)
    if (state.mode !== 'preflop' || state.retryContent) return;
    const solve = state.pre.solve;
    if (!solve || !preUsable()) return;
    // (A live solve that is not polled — a lock stopped its poll — is polled again.)
    if (solve.state !== 'done') { if (PRE_LIVE.has(solve.state) && prePoller === null && !state.pre.stalled) preSchedule(solve.solveId); return; }
    const gen = preGen;
    const pick = (prePickSeq += 1);
    if (!state.pre.summary) {
      const answer = known ?? usable(await ask(`/api/lab/preflop-solve?id=${encodeURIComponent(solve.solveId)}`));
      if (answer.code === 'DISPOSED') return;
      if (!answer.ok) {
        if (!pfPageWide(answer.code) && answer.code === 'LAB_NOT_FOUND' && state.pre.solve?.solveId === solve.solveId) { preDropSolve(answer); return; }
        preReadFail(answer, gen, pick);
        return;
      }
      if (gen !== preGen || !answer.summary) return;
      state.pre.summary = answer.summary;
      state.pre.trail = [answer.summary.root];
      opened();
    }
    // (Nothing else looks at a node while this one waited for the summary: there was no node to go down from.)
    if (!state.pre.node) await preRead(solve.solveId, state.pre.trail.at(-1), gen, pick);
  }
  // (As pfReadFail.)
  function preReadFail(answer, gen, pick) {
    preFail(answer.code, gen, answer, pick === prePickSeq);
    const valid = () => gen === preGen && pick === prePickSeq && state.mode === 'preflop';
    if (state.pre.error === answer.code && valid()) tabRetry('pre', () => enqueue(preShow), valid);
  }
  // One look at a node of the solve on screen: put on screen only if the content did not come off meanwhile (`gen`) and it is
  // still the latest look (`pick`).
  async function preRead(id, index, gen, pick) {
    const answer = usable(await ask('/api/lab/preflop-node', { method: 'POST', body: { id, node: index, ...(solvedOn() ? { ends: true } : {}) } }));
    if (answer.code === 'DISPOSED') return;
    if (!answer.ok) {
      if (!pfPageWide(answer.code) && answer.code === 'LAB_NOT_FOUND' && gen === preGen) { preDropSolve(answer); return; }
      preReadFail(answer, gen, pick);
      return;
    }
    if (gen !== preGen || pick !== prePickSeq || answer.node?.index !== index) return;
    state.pre.node = answer.node;
    state.pre.error = null;
    state.pre.errorAnswer = null;
    if (state.pre.picked !== null && !answer.node.classes?.[state.pre.picked]) state.pre.picked = null;
    opened();
  }
  // Looks at the last node of `trail` after `trail` is set. (Called only with a node or a trail on screen, and so with its solve.)
  function preGoTo(trail) {
    const id = state.pre.solve.solveId;
    const gen = preGen;
    const pick = (prePickSeq += 1);
    dropTabRetry('pre');
    state.pre.trail = trail;
    state.pre.node = null;
    emit();
    return enqueue(async () => { if (gen === preGen && pick === prePickSeq) await preRead(id, trail.at(-1), gen, pick); });
  }
  /** Goes down an action of the node on screen; an action that ends the hand has no node after it. */
  function preDescend(actionIndex) {
    const child = state.pre.node?.actions?.[actionIndex]?.child;
    if (!Number.isInteger(child)) return Promise.resolve();
    return preGoTo([...state.pre.trail, child]);
  }
  /** Goes back to the node at `depth` of the trail (0 is the first decision). */
  function preBack(depth) {
    if (!Number.isInteger(depth) || depth < 0 || depth >= state.pre.trail.length - 1) return Promise.resolve();
    return preGoTo(state.pre.trail.slice(0, depth + 1));
  }
  /** Picks a class of the grid (again: unpicks it). Nothing is asked: the node holds every class. */
  function prePick(cls) {
    if (!state.pre.node?.classes?.[cls]) return;
    state.pre.picked = state.pre.picked === cls ? null : cls;
    emit();
  }
  /** Stops the solve: it ends with no value. Works through a cover and a lock, as its metadata stays. */
  function preStop() {
    const id = state.pre.solve?.solveId;
    // (A refused authorization and leaving the page let the solve go: there is none to stop.)
    if (!id || !PRE_LIVE.has(state.pre.solve.state)) return Promise.resolve();
    const watching = preWatch;
    return enqueue(async () => {
      if (watching !== preWatch || state.pre.solve?.solveId !== id) return;
      const answer = usable(await ask('/api/lab/preflop-stop', { method: 'POST', body: { id } }));
      if (answer.code === 'DISPOSED') return;
      if (!answer.ok && pfPageWide(answer.code)) { preFail(answer.code, preGen); return; }
      if (watching !== preWatch) return;
      if (!answer.ok) { if (answer.code === 'LAB_NOT_FOUND') { preDropSolve(answer); return; } preFail(answer.code, preGen, answer, true, 'solve'); return; }
      // (what the service says of the solve is heard: a poll that gave up is no longer said, as the solve is over)
      Object.assign(state.pre, { solveError: null, solveAnswer: null, stalled: false });
      state.pre.solve = answer.preflop;
      if (prePoller) { clearTimer(prePoller); prePoller = null; }
      if (answer.preflop.solveId === preHeld && !PRE_LIVE.has(answer.preflop.state)) preHeld = null;
      // (It was over before the stop came: what it came to is shown.)
      if (answer.preflop.state === 'done') await preShow();
    });
  }
  /** The poll gave up (the connection dropped): look again. */
  function preRecheck() {
    const id = state.pre.solve?.solveId;
    if (id && preUsable()) { state.pre.stalled = false; preSchedule(id); emit(); }
    return Promise.resolve();
  }
  /** Solves what the solve shown (or gone) was asked with, again. */
  const preAgain = () => (state.link && preInput === state.link.body ? startLinked() : preInput ? preStart(preInput) : Promise.resolve());

  // ---- the analyses of finished tournaments (#545 PR-B) --------------------------------------------------------------
  // The tab picks a finished tournament, starts the analysis of the decisions made in it, and shows what is on record of one
  // tournament or of all. Whatever these routes answer left the service's gate, how far a run got and why it was refused included: all
  // of it is content (`anHas`), covered by the same minute and checks, and a cover, a lock, leaving the tab, a lost authorization and
  // leaving the page take it off (`clearAn`). What stays is what the page goes on with: which run it can stop, the game picked, and the
  // list of games (the play record's, not the lab's).
  // Values are read when the user asks for them and at no other time, for each reading goes on record as a view of the charts behind
  // them: not as the tab opens, not as a cover is lifted, not as an analysis ends.
  let anGen = 0;       // moves whenever the content comes off: what was asked for before is not sent, and its answer is not shown
  let anReads = 0;     // moves with it, and with every reading and every game picked: only the latest reading's answer is shown
  let anPoller = null;
  const anOpen = () => state.mode === 'analysis' && pfUsable();
  // (What the page says by itself, of a lost connection or a busy service, came through no gate. A view that could not be recorded did.)
  const anSaid = (code) => code !== null && !['ANALYSIS_UNSURE', 'LOCKED', 'LAB_BUSY'].includes(code) && !serviceLost(code);
  const anHas = () => { const { record, all, ended, occupied, error, run } = state.an; return Boolean(record || all || ended || occupied || anSaid(error) || run?.seen); };
  const anUnwatch = () => { if (anPoller) { clearTimer(anPoller); anPoller = null; } };
  // The values on screen, and a reading on its way, are over (another game, another reading).
  function dropAnResult() {
    anReads += 1;
    dropTabRetry('an');
    Object.assign(state.an, AN_EMPTY);
  }
  // (Whoever calls it takes it off the screen in the same step: a cover, a lock, leaving the tab, a lost authorization.)
  function clearAn() {
    anGen += 1;
    anReads += 1;
    dropTabRetry('an');
    anUnwatch();
    Object.assign(state.an, AN_EMPTY, { ended: null, stalled: false });
    if (state.an.run) state.an.run.seen = null;
  }
  // (That the service offers analyses is no more than which tab there is.)
  function resetAn() { clearAn(); state.an = { ...newAn(), offered: state.an.offered }; }

  /** Picks a game (of the list, or the one a link names): what is shown of another goes, and nothing is asked for. */
  function anChoose(gameId) {
    if (disposed || authLost() || gameId === state.an.gameId) return;
    dropAnResult();
    state.an.gameId = gameId;
    emit();
  }
  // The next page of the play record's games, its finished tournaments only. (A game played meanwhile moves the pages: none is listed twice.)
  async function anListNow() {
    if (!anOpen() || state.an.listing) return;
    Object.assign(state.an, { listing: true, listError: null });
    emit();
    const answer = usable(await ask(`/api/replays/games?offset=${state.an.next ?? 0}&limit=${state.an.limit}`));
    state.an.listing = false;
    if (answer.code === 'DISPOSED') return;
    if (!answer.ok) {
      if (pfPageWide(answer.code)) { failure(answer.code, 'readError'); return; }
      if (serviceLost(answer.code)) lose(answer.code);
      state.an.listError = answer.code;
      return;
    }
    const listed = state.an.games ?? [];
    const more = answer.games.filter((game) => game.mode === 'tournament' && game.status === 'completed' && !listed.some(({ gameId }) => gameId === game.gameId));
    Object.assign(state.an, { games: [...listed, ...more], next: answer.nextOffset ?? null });
    state.an.gameId ??= state.an.games[0]?.gameId ?? null;
  }
  /** More of the list, or the page that could not be read once more: of half as many games where they were too much for one reading. */
  function anMoreGames() {
    const { games, next, listError, limit } = state.an;
    if (listError === null && games !== null && next === null) return Promise.resolve();
    // (Said at once, however long the list waits for its turn: whether the next click still asks for fewer.)
    if (listError === 'REPLAY_LIMIT_EXCEEDED') { state.an.limit = Math.max(1, Math.floor(limit / 2)); emit(); }
    return enqueue(anListNow);
  }

  // One reading of what is on record: of the game `gameId`, or of every game there is (null).
  function anReading(gameId) {
    if (!anOpen()) return Promise.resolve();
    dropAnResult();
    const mine = anReads;
    const gen = anGen;
    if (gameId !== null) state.an.gameId = gameId;
    state.an.reading = true;
    emit();
    return enqueue(async () => {
      if (mine !== anReads) return;
      const answer = usable(await ask(gameId === null ? '/api/lab/analyses' : `/api/lab/analysis?game=${encodeURIComponent(gameId)}`));
      if (answer.code === 'DISPOSED') return;
      if (!answer.ok && pfPageWide(answer.code)) { failure(answer.code, 'readError'); return; }
      // An analysis of the game goes on, this window's or another's: it can be stopped from here, however late this answer is. The place
      // for a solve is its: one this page held is gone (as a refused start hears).
      if (answer.ok && answer.run?.state === 'running') { anCame(answer.run.id, answer.run.gameId); anFollow(); }
      // The run this page holds is over: told here as a look at it would tell it (the page may have stopped looking).
      else if (answer.ok && gen === anGen && answer.run && answer.run.id === state.an.run?.id) anHear(answer.run);
      if (answer.ok && answer.run && answer.run.state !== 'running') anOffersOver(answer.run.id);
      if (mine !== anReads) return;
      state.an.reading = false;
      if (!answer.ok) {
        // (A start asked for since is what the tab tells of: it waits its turn behind this read.)
        if (state.an.starting) return;
        anFail(answer.code);
        tabRetry('an', () => anReading(gameId), () => mine === anReads && anOpen());
        return;
      }
      const { ok: _ok, run: _run, ...said } = answer;
      if (gameId === null) state.an.all = said; else state.an.record = { gameId, ...said };
      opened();
    });
  }
  /** Reads what is on record of the analysis of a game (the one picked). */
  const anRead = (gameId = state.an.gameId) => (gameId === null ? Promise.resolve() : anReading(gameId));
  /** Reads what is on record of every analysis, as one sum. */
  const anReadAll = () => anReading(null);
  // (`gameId`: the game whose start was refused; the user may have picked another since. A reading is of the one picked.)
  function anFail(code, gameId = null) {
    if (serviceLost(code)) lose(code);
    Object.assign(state.an, { error: code, errorOf: gameId });
    if (anSaid(code)) opened();
  }
  /** Looks at what was read another way: a decision opened, another axis, more rows. Nothing is asked for. */
  function anView(change) {
    if (!anOpen()) return;
    Object.assign(state.an, change);
    emit();
  }

  // An analysis goes on, as an answer just said: from now on it is the one this page can stop. There is one at a time, so one held under
  // another id is over. (How far it is, and of which game, is content and is asked for: `anFollow`.)
  function anFound(id, gameId = null) {
    if (state.an.run?.id === id) return;
    if (state.an.run) anOver();
    Object.assign(state.an, { run: { id, gameId, seen: null, stopSent: false }, ended: null, stalled: false });
  }
  // One that this page did not know of: it holds the place, and closed the postflop or push/fold solve the page held, as one started
  // here does. A preflop solve that was over by then holds no place, and its result is there to be read; one that was not is not there
  // any more, which its next look is told. An offer to end this very run is good; one to end anything else is no one's.
  function anCame(id, gameId = null) {
    if (state.an.run?.id !== id) {
      const { spot, occupied } = state;
      heldOver();
      preHeld = null;
      state.occupied = occupied?.solveId === id && state.spot === spot ? occupied : null;
      for (const tab of [state.an, state.pf, state.pre]) if (tab.occupied?.id !== id) tab.occupied = null;
    }
    anFound(id, gameId);
  }
  // An offer to end the run `id`, which is over, is no one's, on whichever tab.
  function anOffersOver(id) {
    if (state.occupied?.solveId === id) state.occupied = null;
    for (const tab of [state.pf, state.pre]) if (tab.occupied?.id === id) tab.occupied = null;
  }
  // The run is over, or the service knows it no more: it can be stopped no more.
  function anOver() {
    const { id } = state.an.run;
    anUnwatch();
    Object.assign(state.an, { run: null, stalled: false });
    if (state.an.error === 'ANALYSIS_FOUND') state.an.error = null;
    anOffersOver(id);
  }
  // Where the run stands, as the service just said to a page that may show it.
  function anHear(told) {
    const { run, record } = state.an;
    opened();
    // (That nothing of its game is on record, or only what is to be made again, was so before it.)
    if (record && record.gameId === told.gameId && !record.summary) state.an.record = null;
    if (told.state === 'running') {
      Object.assign(run, { gameId: told.gameId, seen: told, stopSent: false });
      state.an.stalled = false;
      anWatch();
      return;
    }
    anOver();
    state.an.ended = told;
  }
  function anWatch() {
    anUnwatch();
    const { id } = state.an.run;
    const gen = anGen;
    anPoller = setTimer(() => { anPoller = null; void enqueue(() => anLook(id, gen)); }, POLL_MS);
  }
  // Asks where the run stands, unless that is on its way: as the tab is shown (again), and as a run was found.
  function anFollow() {
    const { run, stalled } = state.an;
    if (!run || stalled || anPoller || !anOpen()) return;
    const gen = anGen;
    void enqueue(() => anLook(run.id, gen));
  }
  // One look at the run. What it says is shown only where it was asked for: after a cover, a lock or another tab it is asked for again.
  async function anLook(id, gen) {
    if (gen !== anGen || state.an.run?.id !== id) return NOTHING_NEW;
    const seen = () => JSON.stringify([state.an.run, state.lost, state.an.record === null]);
    const before = seen();
    const answer = usable(await ask(`/api/lab/analysis-run?id=${encodeURIComponent(id)}`));
    if (answer.code === 'DISPOSED') return undefined;
    if (!answer.ok && pfPageWide(answer.code)) { failure(answer.code, 'readError'); return undefined; }
    if (gen !== anGen) return undefined;
    if (answer.ok) anHear(answer.run);
    else if (answer.code === 'LAB_NOT_FOUND') anHear({ id, gameId: state.an.run.gameId, state: 'unknown' });
    // The connection is gone: the page stops asking by itself ("look again" is the user's). A busy service is asked again.
    // (Nor does one it had planned since it asked.)
    else if (serviceLost(answer.code)) { lose(answer.code); anUnwatch(); state.an.stalled = true; } else if (!state.an.stalled) anWatch();
    // (Nothing moved: what is on screen is not painted again, and stays as it was scrolled and focused.)
    return !unpainted && seen() === before && !state.an.stalled ? NOTHING_NEW : undefined;
  }
  /** What the tab needs to be used: the list, and where the run stands. No value is read. */
  async function anShow() {
    if (state.an.games === null && state.an.listError === null) await anListNow();
    anFollow();
  }
  /** The looks at the run stopped (the connection dropped): look again. */
  function anRecheck() {
    if (!anOpen() || !state.an.stalled) return;
    state.an.stalled = false;
    emit();
    anFollow();
  }

  /**
   * Starts the analysis of a game, or goes on with it. A solve that is open is not closed for it unasked, this page's own no more than
   * another's: the service says which it is, and `replace` is the user's word for that one.
   */
  function anStart(gameId = state.an.gameId, replace = null) {
    if (!anOpen() || gameId === null || state.an.starting || state.an.run) return Promise.resolve();
    dropTabRetry('an');
    Object.assign(state.an, { starting: true, error: null, errorOf: null, occupied: null, ended: null });
    const gen = anGen;
    emit();
    return enqueue(async () => {
      try {
        // (One that a reading before this found going on is the one there is.)
        if (gen !== anGen || state.an.run) return;
        // Asked to replace the turn or river solve on screen: what the lab's views read of it goes as the request goes, as for a preflop start.
        if (replace !== null && replace === state.solve?.solveId) { dropViews(); emit(); }
        const answer = usable(await ask('/api/lab/analysis-start', { method: 'POST', ...patience('river', { queued: true }), body: { gameId, ...(replace === null ? {} : { replace }) } }));
        if (answer.code === 'DISPOSED') return;
        if (answer.ok) {
          // It holds the place now: whatever solve this page held is over. It is this page's to stop however late this answer is.
          // (But a preflop solve this start was not asked to replace was over, or the place would not have been free: its result is
          // there to be read, also when the page has not heard yet that it is over — its own look says it, as in `anCame`.)
          placeTaken();
          if (replace !== null && replace === state.pre.solve?.solveId) preReplaced();
          else preHeld = null;
          anFound(answer.run.id, answer.run.gameId);
          if (gen === anGen) anHear(answer.run);
          return;
        }
        if (pfPageWide(answer.code)) { failure(answer.code, 'readError'); return; }
        const holder = answer.code === 'LAB_OCCUPIED' && typeof answer.solve?.solveId === 'string' ? answer.solve : null;
        // (A postflop solve this page showed is not the one in the place: what the views read of it goes — design 10 of #445 PR-D.)
        if (holder && holder.solveId !== state.solve?.solveId) dropViews(answer);
        // An analysis goes on already (another window's, this one's from before it was loaded again, or one whose start was not heard of).
        if (holder?.kind === 'analysis') { anCame(holder.solveId); anFollow(); }
        if (gen !== anGen) { if (serviceLost(answer.code)) lose(answer.code); return; }
        if (holder && holder.kind !== 'analysis') { state.an.occupied = { id: holder.solveId, gameId }; opened(); return; }
        if (serviceLost(answer.code)) lose(answer.code);
        if (holder) anFail('ANALYSIS_FOUND'); else anFail(answer.code === 'CONNECTION' ? 'ANALYSIS_UNSURE' : answer.code, gameId);
      } finally { state.an.starting = false; }
    });
  }
  /** Stops the run `id`, the one the button was drawn for. It works through a cover and a lock; what comes of it is told once it may be. */
  function anStop(id = state.an.run?.id) {
    if (id === undefined || state.an.run?.id !== id || state.an.stopping) return Promise.resolve();
    state.an.stopping = true;
    emit();
    return enqueue(async () => {
      try {
        if (state.an.run?.id !== id) return;
        const gen = anGen;
        const answer = usable(await ask('/api/lab/analysis-stop', { method: 'POST', body: { solveId: id } }));
        if (answer.code === 'DISPOSED') return;
        // (Refused, or not heard: nothing was asked of the run as far as the page knows, and it can be asked again.)
        if (serviceLost(answer.code)) { if (answer.code === 'CONNECTION') lose(answer.code); else failure(answer.code); return; }
        if (gen === anGen && anOpen() && (answer.ok || answer.code === 'LAB_NOT_FOUND')) { anHear(answer.ok ? answer.run : { id, gameId: state.an.run.gameId, state: 'unknown' }); return; }
        // The service ends it whatever it may say of that. What it did say is not for the screen, or it could not say it.
        if (hidesContent(answer.code)) failure(answer.code);
        // (An authorization refused meanwhile took the run off the page too.)
        if (state.an.run?.id !== id) return;
        state.an.run.stopSent = true;
        state.an.stalled = false;
        anFollow();
      } finally { state.an.stopping = false; }
    });
  }

  // ---- the precomputed library (#577) -------------------------------------------------------------------------------
  // The tab says which bundles there are and how the batch stands, and shows the report over a configuration's solved flops. Whatever
  // its routes answer left the service's gate, so all of it is content (`libHas`), covered and taken off like an analysis's. What stays
  // is the configuration picked, and that there is a batch to stop (`live`).
  // A report and a flop are read when the user asks for them and at no other time: each reading is a view of the charts behind them.
  let libGen = 0;      // moves whenever the content comes off
  let libReads = 0;    // moves with it, and with every reading and every configuration picked: only the latest reading's answer is shown
  let libPoller = null;
  const libOpen = () => state.mode === 'library' && pfUsable();
  // (What the page says by itself, of a lost connection or a busy service, came through no gate.)
  const libSaid = (code) => code !== null && !['LOCKED', 'LAB_BUSY'].includes(code) && !serviceLost(code);
  const libHas = () => { const { there, report, compare, flop, occupied, error } = state.lib; return Boolean(there || report || compare || flop || occupied || libSaid(error)); };
  const libUnwatch = () => { if (libPoller) { clearTimer(libPoller); libPoller = null; } };
  // (Whoever calls it takes it off the screen in the same step.)
  function clearLib() {
    libGen += 1;
    libReads += 1;
    libUnwatch();
    Object.assign(state.lib, LIB_EMPTY);
  }
  function resetLib() { clearLib(); state.lib = { ...newLib(), offered: state.lib.offered }; }
  function libFail(code, answer = null) {
    if (serviceLost(code)) lose(code);
    Object.assign(state.lib, { error: code, errorAnswer: answer });
    if (libSaid(code)) opened();
  }
  // How the batch stands was asked and not heard: the page stops looking by itself until it hears of it again, whatever it asks.
  function libLost(code) {
    lose(code);
    libUnwatch();
    state.lib.stalled = true;
  }
  // The batch as an answer just said it, on a page that may show it.
  function libHear(run) {
    opened();
    state.lib.stalled = false;
    if (state.lib.there) state.lib.there = { ...state.lib.there, run };
  }
  // (What the service says of the batch is newer than that a stop was asked for.)
  const libLives = (run) => { state.lib.live = run !== null && ['running', 'waiting'].includes(run.state); state.lib.stopSent = false; };
  function libPick() {
    const { there, from, chosen, config } = state.lib;
    if (chosen || !there) return;
    const ready = libraryConfigs(there, from).filter(({ have }) => libraryWhole(have) > 0).map(({ id }) => id);
    if (!ready.includes(config)) state.lib.config = ready[0] ?? config ?? there.configs[0].id;
  }
  // One look at what there is. It is made again while there is something to wait for: a batch, or files the service has not read yet.
  async function libLook(gen) {
    if (gen !== libGen || !libOpen()) return NOTHING_NEW;
    const seen = () => JSON.stringify([state.lib.there, state.lib.live, state.lost]);
    const before = seen();
    const answer = usable(await ask('/api/lab/library'));
    if (answer.code === 'DISPOSED') return undefined;
    if (!answer.ok && pfPageWide(answer.code)) { failure(answer.code, 'readError'); return undefined; }
    if (answer.ok) libLives(answer.run);
    if (gen !== libGen) return undefined;
    if (answer.ok) {
      const { ok: _ok, ...there } = answer;
      Object.assign(state.lib, { there, stalled: false });
      // The first with a report, unless the user picked one. (A service that has just begun knows of none until it has read the files.)
      // (An imported file that is gone: what was read of it goes with it.)
      if (state.lib.from !== null && !(there.imports ?? []).some(({ id }) => id === state.lib.from)) libTurn({ from: null });
      libPick();
      opened();
    // (The connection is gone: the page stops asking by itself. A busy service is asked again.)
    } else if (serviceLost(answer.code)) libLost(answer.code);
    if (!state.lib.stalled && (!answer.ok || state.lib.live || state.lib.there.checking)) libWatch();
    return !unpainted && seen() === before && !state.lib.stalled ? NOTHING_NEW : undefined;
  }
  function libWatch() {
    libUnwatch();
    const gen = libGen;
    libPoller = setTimer(() => { libPoller = null; void enqueue(() => libLook(gen)); }, LIB_POLL_MS);
  }
  /** The looks stopped (the connection dropped): look again. */
  function libRecheck() {
    if (!libOpen() || !state.lib.stalled) return;
    state.lib.stalled = false;
    emit();
    const gen = libGen;
    void enqueue(() => libLook(gen));
  }
  /**
   * Solves what a bundle has not got. A solve that is open is not closed for it unasked, this page's own no more than another's: the
   * service says which it is, and `replace` is the user's word for that one.
   */
  function libStart(bundle, replace = null) {
    if (!libOpen() || state.lib.starting) return Promise.resolve();
    Object.assign(state.lib, { starting: true, error: null, errorAnswer: null, occupied: null });
    const gen = libGen;
    emit();
    return enqueue(async () => {
      try {
        if (gen !== libGen) return;
        // Asked to replace the turn or river solve on screen: what the lab's views read of it goes as the request goes, as for a preflop start.
        if (replace !== null && replace === state.solve?.solveId) { dropViews(); emit(); }
        const answer = usable(await ask('/api/lab/library-start', { method: 'POST', ...patience('river', { queued: true }), body: { bundle, ...(replace === null ? {} : { replace }) } }));
        if (answer.code === 'DISPOSED') return;
        if (answer.ok) {
          // (What was named was closed for it. Without a name nothing of this page's was in the place, or the batch was there already.
          // A preflop solve that was not the one named was over, or that one had not had the place: its result stays.)
          if (replace !== null) { placeTaken(); if (replace === state.pre.solve?.solveId) preReplaced(); else preHeld = null; }
          libLives(answer.run);
          if (gen === libGen) { libHear(answer.run); libWatch(); }
          return;
        }
        if (pfPageWide(answer.code)) { failure(answer.code, 'readError'); return; }
        const holder = answer.code === 'LAB_OCCUPIED' && typeof answer.solve?.solveId === 'string' ? answer.solve : null;
        // (A postflop solve this page showed is not the one in the place: what the views read of it goes — design 10 of #445 PR-D.)
        if (holder && holder.solveId !== state.solve?.solveId) dropViews(answer);
        if (gen !== libGen) { if (serviceLost(answer.code)) lose(answer.code); return; }
        if (holder) { state.lib.occupied = { id: holder.solveId, kind: holder.kind ?? null, bundle }; opened(); return; }
        // (Not heard: it may have begun all the same. As for a look that was not: what there is is looked at again when the user says so.)
        if (serviceLost(answer.code)) { libLost(answer.code); return; }
        libFail(answer.code, answer);
        // (Another page has begun one since this page looked.)
        if (answer.code === 'LIBRARY_BUSY') libWatch();
      } finally { state.lib.starting = false; }
    });
  }
  // Whether there is a batch to stop; or there may be one, while the gate keeps that from being said: another page may have begun it
  // since this one heard of none, or since it stopped one. (The gate may have been open meanwhile without this page seeing it.)
  const libMayStop = () => state.lib.live === true || state.locked;
  /** Ends the batch. It works through a cover and a lock; what comes of it is told once it may be. */
  function libStop() {
    if (!libMayStop() || state.lib.stopping || disposed || authLost()) return Promise.resolve();
    state.lib.stopping = true;
    emit();
    return enqueue(async () => {
      try {
        const gen = libGen;
        const answer = usable(await ask('/api/lab/library-stop', { method: 'POST', body: {} }));
        if (answer.code === 'DISPOSED') return;
        // (Refused, or not heard: nothing was asked of the batch as far as the page knows, and it can be asked again.)
        if (serviceLost(answer.code)) { if (answer.code === 'CONNECTION') lose(answer.code); else failure(answer.code); return; }
        if (hidesContent(answer.code)) failure(answer.code);
        // The service ends it whatever it may say of that.
        state.lib.live = false;
        if (answer.ok && gen === libGen && libOpen()) libHear(answer.run); else state.lib.stopSent = true;
      } finally { state.lib.stopping = false; }
    });
  }
  /** Turns to another thing to read of: what was read goes, what is still asked for is not shown, and nothing is asked for. */
  function libTurn(to) { libReads += 1; Object.assign(state.lib, LIB_READ, { ...to, error: null, errorAnswer: null }); }
  /** Picks a configuration. */
  function libChoose(config) {
    if (disposed || authLost() || config === state.lib.config) return;
    libTurn({ config, chosen: true });
    emit();
  }
  /** Picks where what is reported on was solved: an imported file, or null for this machine. The two are never put together. */
  function libChooseFrom(from) {
    if (disposed || authLost() || from === state.lib.from) return;
    libTurn({ from });
    libPick();
    emit();
  }
  const libFrom = (from) => (from === null ? '' : `&from=${from}`);
  // One reading: `read()` asks and says { answer } of what failed, or { put } what is shown of it. `gone` goes as it is asked for.
  function libReading(gone, read) {
    if (!libOpen()) return Promise.resolve();
    libReads += 1;
    const mine = libReads;
    Object.assign(state.lib, gone, { chosen: true, error: null, errorAnswer: null, reading: true });
    emit();
    return enqueue(async () => {
      if (mine !== libReads) return;
      const { answer, put } = await read(() => mine === libReads);
      if (answer?.code === 'DISPOSED') return;
      if (answer && pfPageWide(answer.code)) { failure(answer.code, 'readError'); return; }
      if (mine !== libReads) return;
      state.lib.reading = false;
      if (answer) { libFail(answer.code, answer); return; }
      Object.assign(state.lib, put);
      opened();
    });
  }
  const libAsk = async (route) => usable(await ask(`/api/lab/${route}`));
  /** The report of the configuration picked. */
  function libRead() {
    const { config, from } = state.lib;
    if (config === null) return Promise.resolve();
    return libReading(LIB_READ, async () => {
      const answer = await libAsk(`library-report?config=${encodeURIComponent(config)}${libFrom(from)}`);
      return answer.ok ? { put: { report: answer } } : { answer };
    });
  }
  /** The reports of the same situation at every depth there is one of, all over the largest set they all have. */
  function libCompare() {
    const { config, there, from } = state.lib;
    const configs = there ? libraryConfigs(there, from) : [];
    let depths = libraryDepths(configs, config); // those a report is to come of
    if (depths.length < 2) return Promise.resolve();
    return libReading({ compare: null, flop: null }, async (still) => {
      // Each over the largest set it has, and all again over the smallest of those where they are not the same.
      // (One that was short of flops when they were counted may have them by now: another service writes to the library as well.)
      for (let most = '', asked = libraryDepths(configs, config, { all: true });; asked = depths) {
        const [reports, had] = [[], []];
        for (const depth of asked) {
          const answer = await libAsk(`library-report?config=${encodeURIComponent(depth.id)}${most}${libFrom(from)}`);
          const short = answer.code === 'LIBRARY_SET_MISSING' && !depths.includes(depth);
          if (!answer.ok && !short) return { answer };
          if (!still()) return {};
          if (!short) { reports.push(answer); had.push(depth); }
        }
        depths = had;
        const least = Math.min(...reports.map(({ report }) => report.flops));
        if (reports.every(({ report }) => report.flops === least)) return { put: { compare: reports } };
        most = `&most=${least}`;
      }
    });
  }
  /** One flop of the report on screen (`null`: back to the report). */
  function libFlop(flop) {
    const { report } = state.lib;
    if (!libOpen() || !report) return Promise.resolve();
    if (flop === null) { libReads += 1; Object.assign(state.lib, { flop: null, at: 0, picked: null, reading: false, error: null, errorAnswer: null }); emit(); return Promise.resolve(); }
    return libReading({ flop: null, at: 0, picked: null }, async () => {
      const answer = await libAsk(`library-flop?config=${encodeURIComponent(report.config.id)}&board=${encodeURIComponent(flop)}${libFrom(report.from ?? null)}`);
      return answer.ok ? { put: { flop: answer } } : { answer };
    });
  }
  /** Looks at the flop another way: at another decision of it, or at a class. Nothing is asked for. */
  function libView(change) {
    if (!libOpen() || !state.lib.flop) return;
    Object.assign(state.lib, change);
    emit();
  }
  /** The flop on screen as a spot of the lab's own, on the tab where spots are solved. */
  function libSpot() {
    const { flop, there } = state.lib;
    const form = flop && there ? there.configs.find(({ id }) => id === flop.config.id)?.form : null;
    if (!libOpen() || !form) return Promise.resolve();
    const { board } = flop;
    leaveTab('spot');
    return build({ ...form, board });
  }

  // ---- the large-field lane (#472 PR-C) -------------------------------------------------------------------------
  // The large-field ICM and game-simulation computations take longer than the lab's other requests, so they run on a lane of their
  // own: not through `enqueue`, which the solve's progress, the stop and the gate checks go through. The service answers a second
  // computation with LAB_BUSY, so the page locks the buttons while one is on its way. What came back passed the gate (the service
  // answers inside it) and is content like the trainer record's trends: the same minute, the same checks, and a cover, a lock,
  // leaving the tab and a lost authorization take it off. Under a cover an answer is put in place and not shown until the gate says
  // "open"; after a lock or a refused authorization (`restrictGen`) or when the tab was left or another run began (`icmTicket`) it is
  // dropped. A restriction it hears is applied in the same step (the cover), and in the queue (the lock), so that no gate check
  // that was sent before can lift the cover meanwhile (`restricting`).
  function clearIcm() {
    icmTicket += 1;
    state.icmUi.error = null;
    if (state.icm) { state.icm = null; offScreen('tab'); }
  }
  const FIELD_ROUTE = '/api/lab/field-icm';
  const FGS_ROUTE = '/api/lab/fgs';
  /** One computation: `route` is FIELD_ROUTE or FGS_ROUTE, `body` the request, `timeoutMs` how long the page waits for the answer. */
  function icmRun(route, body, timeoutMs) {
    if (disposed || authLost() || state.mode !== 'fieldIcm' || state.veiled || state.locked || state.icmUi.busy) return Promise.resolve();
    clearIcm();
    const ticket = icmTicket;
    const gen = restrictGen;
    state.icmUi = { busy: true, error: null };
    emit();
    return (async () => {
      let answer;
      try { answer = usable(await ask(route, { method: 'POST', body, timeoutMs })); } catch { answer = { ok: false, code: 'CONNECTION' }; }
      if (answer.code === 'DISPOSED') return;
      state.icmUi.busy = false;
      const code = answer.code;
      // A refused authorization is final whoever asked and whenever the answer comes (a superseded answer included).
      if (!answer.ok && (code === 'UNAUTHORIZED' || code === 'FORBIDDEN')) { heard(code); emit(); return; }
      // A measurement run: everything the gate lets through comes off in this step; the lock itself is applied in the queue.
      if (!answer.ok && hidesContent(code)) {
        clearIcm();
        cover();
        gatePeriod += 1;
        restricting = true;
        void enqueue(async () => { try { lockScreen(code); } finally { restricting = false; } });
        emit();
        return;
      }
      if (ticket !== icmTicket || gen !== restrictGen) { emit(); return; }
      if (!answer.ok) {
        // What the simulation says of the request itself came through the gate: it is content, with the counts that go with it.
        if (code === 'LAB_FGS_UNREACHED' || code === 'LAB_FGS_OUT_OF_RANGE') {
          state.icm = { route, answer: null, refusal: { code, detail: answer.detail ?? null } };
          opened();
        } else {
          if (serviceLost(code)) lose(code);
          state.icmUi.error = { code, detail: typeof answer.detail === 'string' ? answer.detail : null };
        }
        emit();
        return;
      }
      state.icm = { route, answer: route === FGS_ROUTE ? answer.fgs : answer.fieldIcm, refusal: null };
      opened();
      emit();
    })();
  }

  /** The keepalive (not one of the lab's requests) was refused: a lost authorization takes effect at once. */
  function heard(code) {
    if (disposed || (code !== 'UNAUTHORIZED' && code !== 'FORBIDDEN')) return;
    if (painting) {
      if (heldRefusal === null) queueMicrotask(takeHeldRefusal);
      heldRefusal ??= code;
      return;
    }
    failure(code);
    emit();
  }

  /** Resolves when nothing is waiting in the queue any more (for tests and for an orderly close). */
  async function settled() {
    let seen;
    do { seen = queue; await seen; } while (seen !== queue);
  }
  // Lost, or about to be: a refusal held during a paint counts (nothing may be sent meanwhile, a keepalive included).
  const refusing = () => authLost() || heldRefusal !== null;
  // The refused authorization, while it holds (the status line says so whatever else was cleared since).
  const refusal = () => (authLost() ? lostBy : null);
  return { state, start, build, solve, go, descend, dealCard, back, select: pickClass, setView, deal, answer, selectFeedback, retryChange, retryRead, recheck, openHand, pick, authLost,
    readViews, readHand, viewWait, viewsMissing, reachRefused: () => reachRefusal(state.spotRefused),
    lockable, heldLocks, heldAt, lockedFrom, lockDraft, openLock, closeLock, setLockPercent, fillLock, lockNode, unlockNode, tendencyGames, tendencyGame, pickTendencySeat,
    dropTendencySeat, readTendency,
    refusing, refusal, setMode, setSide, more, stop, checkGate, resume, hide, settled, onItsTab, forPrizes, accuracy,
    openEditor, closeEditor, setEditorSide, setBrush, paintClass, resetSide, resetAll, submitEdit, editorOffered, draftChanged, heard,
    loadHistory, setHistoryPeriod, setFlop, flopAsStarted, saysFlop, saysAnalysis: () => anHas() || libHas(), flopStartable, estimateAgain, setFilter, viewsOn, nodeViews, isFlop, isThree, threeAsked, threeSidePots, threeOnScreen, flopTab, relistFlop,
    pfIcm, pfStart, pfStop, pfPick, pfAsk, pfAnswer, pfReview, pfRecheck,
    preStart, preStop, preDescend, preBack, prePick, preRecheck, preAgain,
    solvedOn, relistSolved, pickSolved, linkSolve, startLinked, linkedSolve, linkReady, returnLinked, takeSource, clearSource,
    anChoose, anMoreGames, anRead, anReadAll, anView, anStart, anStop, anRecheck,
    libChoose, libChooseFrom, libStart, libStop, libMayStop, libRead, libCompare, libFlop, libView, libSpot, libRecheck,
    // The large-field lane: one computation at a time, on a lane of its own (FIELD_ROUTE, FGS_ROUTE).
    icmRun, FIELD_ROUTE, FGS_ROUTE,
    // A paint of the page as it is, made the way every other is (a refusal heard during it is held).
    repaint: () => emit(),
    dispose() {
      // A refusal still held takes effect first: what the page held is withdrawn even though it is being left.
      if (!disposed && heldRefusal !== null) { const code = heldRefusal; heldRefusal = null; lose(code); }
      disposed = true; restrictGen += 1; pfAsks = 0; state.pf.busy = false; owed = null; clicks.clear(); unwatch(); revokeEditor(); clearHistory(); clearPf(); clearPre(); resetAn(); resetLib(); clearIcm(); if (deadline !== null) { clearDeadline(deadline); deadline = null; }
    } };
}

// ---- the page ------------------------------------------------------------------------------------------------

// The page whose words are of another version: the one sentence, beside the title, and nothing to press. (The header's links have no token
// yet, and would lead to a page that says so.) Nothing is asked of the service, and the address keeps its token, so that reading the page
// again can work.
function sayFilesApart(status) {
  for (let at = status; at.parentNode && at !== status.ownerDocument.body; at = at.parentNode)
    for (const node of at.parentNode.children) if (node !== at && node.id !== 'lab-title') node.hidden = true;
  status.textContent = LAB_FILES_APART_KO;
}

/**
 * Puts the page on `doc` and starts it; returns its controller. The options other than the document's own are
 * seams for the page's DOM tests: the controller's timers, the repeat of the gate check and the keepalive.
 */
export function mountLab({ doc = document, location = window.location, history = window.history, fetcher = fetch,
  controllerOptions = {}, every = (fn, ms) => setInterval(fn, ms), stopEvery = (id) => clearInterval(id), heartbeat = startReplayHeartbeat } = {}) {
  const $ = (id) => doc.getElementById(id);
  // (And an older lab.html: what this page came with last is not in it.)
  if (missingWords.length > 0 || ['lib-from', 'f-three-stacks-note', 'help-three-capped', 'help-three-side'].some((id) => $(id) === null)) { sayFilesApart($('lab-status')); return null; }
  // The boxes that hold what the service gave, looked up once: taking it off the page never depends on finding them
  // again.
  const editorBox = $('range-editor');
  const viewBox = $('lab-view');
  const handBox = $('hand-panel');
  const flopHandBox = $('flop-hand-panel');
  // (#498 PR-C3: what an older lab.html has not; without them nothing is asked with a preflop solve's ranges.)
  const solvedHandBox = $('solved-hand-panel');
  const sourceBox = $('f-source');
  const solveBoxes = { panel: $('solve-panel'), line: $('solve-line'), note: $('solve-note'), occupied: $('occupied') };
  const flopBoxes = { panel: $('flop-panel'), estimate: $('flop-estimate') };
  const anBoxes = { games: $('an-games'), list: $('an-list'), line: $('an-line'), stop: $('an-stop') };
  const libBoxes = { panel: $('lib-panel'), bundles: $('lib-bundles'), line: $('lib-line'), notes: $('lib-notes'), stop: $('lib-stop'), config: $('lib-config'), from: $('lib-from') };
  const controlBoxes = { status: $('lab-status'), retry: $('lab-retry'), retryChange: $('lab-retry-change'), submit: $('spot-submit') };
  // A paint going on, one asked for meanwhile, and what was taken down meanwhile (see render()).
  let rendering = false;
  let renderAgain = false;
  let scrubbedDuring = null;
  const entry = readLabEntry(location);
  history.replaceState(null, '', entry.cleanUrl);
  $('back-study').href = entry.studyUrl;
  $('lab-honesty').textContent = LAB_HONESTY_KO;
  const el = (tag, text, cls) => { const node = doc.createElement(tag); if (text != null) node.textContent = text; if (cls) node.className = cls; return node; };
  const button = (text, action, cls = 'ui-btn ui-btn--ghost') => { const b = el('button', text, cls); b.type = 'button'; b.addEventListener('click', action); return b; };
  const cards = (codes) => { const box = el('span', null, 'lab-cards'); for (const code of codes) box.append(renderCard(code, { small: true, doc })); return box; };

  async function api(pathname, options = {}) {
    const abort = new AbortController();
    // As long as a request names: a solve's (`waitMs`, by its street), or a large-field computation's (`timeoutMs`: its deadline at
    // the service, and a margin).
    const timer = setTimeout(() => abort.abort(), options.waitMs ?? options.timeoutMs ?? REPLY_MS);
    try {
      const response = await fetcher(pathname, { method: options.method ?? 'GET', signal: abort.signal, cache: 'no-store', referrerPolicy: 'no-referrer',
        headers: { 'x-drill-token': entry.token, ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}) });
      const body = await response.json();
      return { ...body, ok: response.ok && body.ok === true };
    } finally { clearTimeout(timer); }
  }
  // The trainer record's card last painted, and the trends on it if any (see withdrawHistory).
  let historyPainted = null;
  // (`solvedPage`: this page has the places for what is asked with a preflop solve's ranges, #498 PR-C3.)
  const controller = createLabController({ solvedPage: Boolean(solvedHandBox && sourceBox), ...controllerOptions, api, onState: render, onWithdraw: (kind, code) => { scrub(kind, code); controllerOptions.onWithdraw?.(kind, code); } });
  const { state } = controller;
  // A box emptied: by replacing its children, or (if that throws) by removing them one by one, or by clearing its
  // text. Whichever works first; none of them throws past here. True when the box is empty.
  function emptyBox(box) {
    try { box.replaceChildren(); return true; } catch { /* the next way */ }
    try { while (box.lastChild) box.removeChild(box.lastChild); } catch { /* the next way */ }
    try { if (box.firstChild || box.children?.length) box.textContent = ''; } catch { /* nothing more to try */ }
    try { return !(box.firstChild || box.children?.length); } catch { return false; }
  }
  // A control hidden or turned off, and a line's text written: by the property, or (if that does not take) by the
  // attribute it reflects / by emptying the line and putting the text in. None of them throws past here.
  function hideNode(node) {
    try { node.hidden = true; } catch { /* the next way */ }
    try { if (node.hidden !== true) node.setAttribute('hidden', ''); } catch { /* nothing more to try */ }
  }
  function disableNode(node) {
    try { node.disabled = true; } catch { /* the next way */ }
    try { if (node.disabled !== true) node.setAttribute('disabled', ''); } catch { /* nothing more to try */ }
  }
  function writeText(node, text) {
    try { node.textContent = text; return; } catch { /* the next way */ }
    try { if (emptyBox(node)) node.append(text); } catch { /* nothing more to try */ }
  }
  // What is painted afresh goes into an empty box, or not at all.
  const emptied = (box) => { if (!emptyBox(box)) throw new Error('the box could not be emptied'); };
  // What a step that takes content down takes off the screen, at once and each part on its own: none depends on
  // another being found, hidden or emptied, nor on the next paint (which may fail).
  // - `tab` (a tab is left): the view.
  //   (Of every kind but `views`: the line that says how far an analysis got, too.)
  // - `cover` (the minute is over): the content — the editor's weights, the view, the trainer record's card. The solve's progress and a played
  //   hand's decisions are not content the gate lets through: they stay, as they always did. (Why a lock was refused, which is of the
  //   solve's ranges, goes from the status: `reachesSaid`, what was painted there with it and what of that stays, whatever the state holds by now.)
  // - `flop` (a flop is covered, or its tab is left): that, and what the solve's progress and a refusal say (they passed
  //   the gate like content). The panel stays, with the way to stop the solve.
  // - `lost` (the flop solve on screen, or its spot, is gone: `flopLost`): that, and the solve's panel, the notice of another
  //   solve in its place and the retries (there is no solve, and nothing of it is asked again).
  // - `lock` (a measurement run): that, and the solve's progress (the solve is let go; of a flop's, what was known).
  // - `withdraw` (a refused authorization) and `leave` (the page is left): everything the service gave — that, a played
  //   hand's decisions, the retries — and nothing more can be asked for; the status says why (or, left, nothing).
  // Taken while a paint is going on (by something that paint set off), it is taken again once that paint is over.
  // - `views` (what the lab's views said of a solve is over: it failed, was replaced, or a played hand's flop decisions went): the
  //   view and the flop decisions, nothing else (#445 PR-D design 10).
  // - `retry` (a tab's own read that failed is no longer to be made again: `dropTabRetry`): its button, nothing else.
  const SCRUB_RANK = { retry: -2, views: -1, tab: 0, cover: 1, flop: 2, lost: 3, lock: 4, withdraw: 5, leave: 6 };
  let reachesSaid = null;
  function scrub(kind = 'leave', code = null) {
    const rank = SCRUB_RANK[kind] ?? SCRUB_RANK.leave;
    if (rendering && (!scrubbedDuring || rank > SCRUB_RANK[scrubbedDuring.kind])) scrubbedDuring = { kind, code };
    // (A retry that went with what comes off, or that a cover holds back: its button would do nothing.)
    const deadRetry = () => { if (!state.retryContent || state.veiled) hideNode(controlBoxes.retry); };
    if (kind === 'retry') { try { deadRetry(); } catch { /* the next paint hides it */ } return; }
    if (kind === 'views') {
      for (const step of [() => emptyBox(viewBox), () => emptyBox(flopHandBox), () => hideNode(flopHandBox), () => emptyBox(solvedHandBox), () => hideNode(solvedHandBox)]) { try { step(); } catch { /* the next step is taken all the same */ } }
      return;
    }
    const steps = [
      () => emptyBox(flopHandBox),
      () => hideNode(flopHandBox),
      () => { if (solvedHandBox) emptyBox(solvedHandBox); },
      () => { if (solvedHandBox) hideNode(solvedHandBox); },
      () => { if (sourceBox) emptyBox($('f-source-text')); },
      () => hideNode(editorBox),
      () => { editorBuilt = null; editorControls = null; },
      () => emptyBox(editorBox),
      // (The trainer record's card on its own too, loaded or not: hidden and emptied even if the view cannot be.)
      () => withdrawHistory(true),
      () => emptyBox(viewBox),
      () => hideNode(flopBoxes.panel),
      () => emptyBox(flopBoxes.estimate),
      () => emptyBox(anBoxes.line),
      () => { bundlesDrawn = null; configsDrawn = null; originsDrawn = null; },
      () => emptyBox(libBoxes.bundles),
      () => emptyBox(libBoxes.line),
      () => emptyBox(libBoxes.notes),
      () => emptyBox(libBoxes.config),
      () => emptyBox(libBoxes.from),
      deadRetry,
    ];
    // (Not when something else was written there since: a refused authorization, by a scrub.)
    if (rank === SCRUB_RANK.cover) steps.push(() => { if (reachesSaid?.text === controlBoxes.status.textContent) writeText(controlBoxes.status, reachesSaid.rest); });
    if (rank >= SCRUB_RANK.flop) steps.push(() => emptyBox(solveBoxes.line), () => emptyBox(solveBoxes.note), () => emptyBox(controlBoxes.status));
    // (What is lost has no solve, no other solve in its place and nothing waiting to be retried: none of that is offered.)
    if (rank >= SCRUB_RANK.lost) steps.push(() => hideNode(solveBoxes.panel), () => hideNode(solveBoxes.occupied), () => hideNode(controlBoxes.retry), () => hideNode(controlBoxes.retryChange));
    if (rank >= SCRUB_RANK.lock) {
      steps.push(
        () => emptyBox($('pf-line')),
        () => hideNode($('pf-stop')));
    }
    if (rank >= SCRUB_RANK.withdraw) {
      steps.push(
        () => emptyBox($('pre-line')),
        () => hideNode($('pre-stop')),
        () => emptyBox(anBoxes.games),
        () => emptyBox(anBoxes.list),
        () => hideNode(anBoxes.stop),
        () => hideNode(libBoxes.stop),
        () => emptyBox(handBox),
        () => hideNode(controlBoxes.retry),
        () => hideNode(controlBoxes.retryChange),
        () => disableNode(controlBoxes.submit),
        () => { if (kind === 'withdraw' && !left) writeText(controlBoxes.status, labError(code ?? 'FORBIDDEN')); else emptyBox(controlBoxes.status); });
    }
    for (const step of steps) { try { step(); } catch { /* the next step is taken all the same */ } }
  }
  // Leaving the page, whichever way (pagehide, or a caller closing the page's controller): the editor's weights come
  // off first, then the rest of the content (a document kept in the back/forward cache keeps its DOM), then
  // everything stops. Every step is taken whatever an earlier one did.
  const close = controller.dispose;
  const stopping = [];
  let left = false;
  controller.dispose = () => {
    if (left) return;
    left = true;
    const steps = [
      () => scrub('leave'),
      close,
      ...stopping,
    ];
    for (const step of steps) { try { step(); } catch { /* the next step is taken all the same */ } }
  };

  // ---- the form -------------------------------------------------------------------------------------------
  const form = { seated: $('f-seated'), potType: $('f-pot'), pair: $('f-pair'), street: $('f-street'), flopLine: $('f-flop'), turnLine: $('f-turn'),
    board: $('f-board'), random: $('f-random'), tree: $('f-tree'), side: $('f-side'),
    depth: $('f-depth'), bet: $('f-bet'), raise: $('f-raise'), raises: $('f-raises'), bot: $('f-bot'), botSide: $('f-bot-side') };
  const flopForm = { threads: $('flop-threads'), memory: $('flop-memory') };
  // Spots of three players (#521) have fields of their own; the table, the street, the board and the utility are both forms'.
  const threeForm = { players: $('f-players'), pair: $('f-three-pair'), flopLine: $('f-three-flop'), turnLine: $('f-three-turn'), tree: $('f-three-tree'), depth: $('f-three-depth'),
    ante: $('f-three-ante'), stacks: $('f-three-stacks'), why: $('f-three-why'), moved: $('f-three-moved') };
  const option = (value, text) => { const o = el('option', text); o.value = value; return o; };
  // The form is filled from the presets by the first paint after they arrive, and by every paint after it until a fill
  // has gone through (a fill that fails is a paint that fails: it is reported, and made again next time). The links to
  // played hands and the play record are put up the same way, on their own.
  let formFilled = false;
  function fillFormOnce() {
    if (formFilled || !state.presets) return;
    fillForm();
    if (state.presets.pushFold) fillPf();
    fillPre();
    formFilled = true;
  }
  let linksSet = false;
  function linkReplayOnce() {
    if (linksSet || !state.presets) return;
    // Played hands and the play record exist only on a listener that serves the replay library.
    $('tab-mine').hidden = !state.presets.replay;
    for (const mode of ['icm', 'pushfold']) $(`tab-${mode}`).hidden = !state.presets.pushFold;
    // (A service of before the preflop tab says nothing of it: the tab is not offered.)
    $('tab-preflop').hidden = !state.presets.preflop;
    $('tab-fieldIcm').hidden = !state.presets.fieldIcm;
    if (state.presets.replay) { $('to-replay').href = entry.replayUrl; $('to-replay').hidden = false; }
    linksSet = true;
  }
  function fillForm() {
    const presets = state.presets;
    form.seated.replaceChildren(...presets.seated.map((n) => option(String(n), `${n}인`)));
    form.seated.value = '6';
    form.potType.replaceChildren(...presets.potTypes.map((type) => option(type, potTypeLabel(type))));
    const streets = presets.streets.filter((street) => street !== 'flop' || flopOffered());
    form.street.replaceChildren(...streets.map((street) => option(street, streetLabel(street))));
    form.street.value = streets.includes('turn') ? 'turn' : streets[0];
    for (const select of [form.flopLine, form.turnLine]) select.replaceChildren(...presets.lines.map((line) => option(line, lineLabel(line))));
    if (flopOffered()) fillFlop();
    fillThree();
    // The bots of a service that solves against them (#487); none is picked to begin with.
    const bots = Array.isArray(presets.exploit?.policies) ? presets.exploit.policies : [];
    form.bot.replaceChildren(option('', '없음(균형 풀이)'), ...bots.map((id) => option(id, botLabel(id))));
    form.bot.value = '';
    fillPairs();
    fillTrios();
    fillIcmForm();
    syncForm();
  }
  // Whether this service solves flops (one of before the flop, serving this page, says nothing of its streets).
  const flopOffered = () => Boolean(state.presets?.streets.includes('flop') && state.presets.streetTrees?.flop && state.presets.limits?.streets?.flop);
  const isFlopForm = () => form.street.value === 'flop';
  function fillFlop() {
    const { flopDepths, custom, limits } = state.presets;
    form.depth.replaceChildren(...flopDepths.map((depth) => option(String(depth), `${depth}BB`)));
    form.depth.value = '100';
    form.raises.replaceChildren(...Array.from({ length: custom.maxRaises + 1 }, (_, n) => option(String(n), n === 0 ? '없음' : `${n}회`)));
    form.raises.value = '1';
    form.bet.value = '50';
    form.raise.value = '60';
    const { threads, memory } = limits;
    flopForm.threads.replaceChildren(option('', `자동(최대 ${threads.default}개)`), ...Array.from({ length: threads.default }, (_, n) => option(String(n + 1), `${n + 1}개`)));
    flopForm.threads.value = '';
    // (Shares in steps of 5%, in whole hundredths as the service takes them.)
    const shares = [];
    for (let hundredths = Math.round(memory.defaultShare * 100); hundredths <= Math.round(memory.maxShare * 100); hundredths += 5) shares.push(hundredths / 100);
    flopForm.memory.replaceChildren(option('', `기본(${limitLabel(memory.bytes)})`), ...shares.map((share) => option(String(share), `이 컴퓨터의 ${Math.round(share * 100)}%(${limitLabel(memory.total * share)})`)));
    flopForm.memory.value = '';
  }
  // The bet-size settings of the street picked; the one that was picked stays, if the street has it.
  function fillTrees() {
    const { trees, streetTrees } = state.presets;
    const names = isFlopForm() ? [...streetTrees.flop, 'custom'] : streetTrees?.[form.street.value] ?? Object.keys(trees);
    const kept = form.tree.value;
    form.tree.replaceChildren(...names.map((tree) => option(tree, treeLabel(tree))));
    form.tree.value = names.includes(kept) ? kept : 'light';
  }
  function fillPairs() {
    const pairs = state.presets.pairs[form.seated.value] ?? [];
    form.pair.replaceChildren(...pairs.map((pair) => option(`${pair.opener}:${pair.defender}`, `${pair.opener} 오픈 · ${pair.defender}`)));
    const wanted = pairs.find((pair) => pair.opener === 'BTN' && pair.defender === 'BB') ?? pairs[0];
    if (wanted) form.pair.value = `${wanted.opener}:${wanted.defender}`;
  }
  // Whether the form makes its spots from an end of a preflop solve (#498 PR-C3): the seats, the depth, the ante and the utility are the solve's, and no
  // bot plays its ranges.
  const sourced = () => sourceBox !== null && state.source !== null;
  // ---- three players (#521): offered by a service that solves them ----------------------------------------------------
  // (Of two while the ranges are a preflop solve's: those are of the two seats that saw its flop. What was picked is kept for after.)
  const isThreeForm = () => Boolean(state.presets?.threeway) && threeForm.players.value === '3' && !sourced();
  function fillThree() {
    const { threeway } = state.presets;
    $('f-players-field').hidden = !threeway;
    threeForm.players.value = '2';
    // (What the page and its help say is solved: a service of before three players solves two only.)
    for (const [two, three] of [['intro-two', 'intro-three'], ['help-solve-two', 'help-solve-three']]) { $(two).hidden = Boolean(threeway); $(three).hidden = !threeway; }
    $('help-three-capped').hidden = controller.threeSidePots();
    $('help-three-side').hidden = !controller.threeSidePots();
    $('f-three-stacks-note').textContent = LAB_THREE_STACKS_KO;
    if (!threeway) return;
    for (const select of [threeForm.flopLine, threeForm.turnLine]) { select.replaceChildren(...threeway.lines.map((line) => option(line, threeLineLabel(line)))); select.value = threeway.lines[0]; }
    $('f-three-tree-note').textContent = LAB_THREE_ALLIN_KO;
    threeForm.tree.replaceChildren();
  }
  function fillTrios() {
    const trios = state.presets.threeway?.trios[form.seated.value] ?? [];
    const values = trios.map(({ opener, caller }) => `${opener}:${caller}`);
    const kept = threeForm.pair.value;
    threeForm.pair.replaceChildren(...trios.map((trio, k) => option(values[k], threeTrioLabel(trio))));
    threeForm.pair.value = [kept, 'CO:BTN'].find((value) => values.includes(value)) ?? values[0] ?? '';
  }
  // The sizes and the stacks to pick from, for the street and the tree picked, each marked by whether spots of it are solved (which
  // the service says, or does not: threeAsked). One that is not solved cannot be picked, and why is said below. What was picked and
  // cannot be any more is moved, the tree before the stack, and that is said until the user picks again; the first time the form is
  // at three players it is only set.
  const UNTAKEN = ' (받지 않음)';
  function fillTaken() {
    const { trees, depths } = state.presets.threeway;
    const street = form.street.value;
    const names = Object.keys(trees);
    const taken = (tree) => controller.threeAsked(street, tree).takes;
    const none = (tree) => { const takes = taken(tree); return takes !== null && takes.all.length + takes.some.length === 0; };
    const first = threeForm.tree.children.length === 0;
    const moved = [];
    let tree = first ? names[0] : threeForm.tree.value;
    if (none(tree)) {
      const to = names.find((name) => !none(name));
      if (to !== undefined) { moved.push(`${threeTreeName(tree)}는 이 스트리트에서 받지 않아 ${threeTreeName(to)}로 바꿨습니다.`); tree = to; }
    }
    const takes = taken(tree);
    const mark = (depth) => (!takes || takes.all.includes(depth) ? '' : takes.some.includes(depth) ? ' (일부만 받음)' : UNTAKEN);
    const offered = depths[street];
    const able = offered.filter((depth) => mark(depth) !== UNTAKEN);
    let depth = first ? (street === 'flop' ? offered[0] : 100) : Number(threeForm.depth.value);
    if (!able.includes(depth) && able.length > 0) {
      const to = able.includes(100) && !mark(100) ? 100 : Math.max(...(takes.all.length > 0 ? takes.all : takes.some));
      moved.push(`시작 스택 ${depth}BB는 이 스트리트와 트리에서 받지 않아 ${to}BB로 바꿨습니다.`);
      depth = to;
    }
    const choice = (value, text, said) => { const o = option(value, `${text}${said}`); o.disabled = said === UNTAKEN; return o; };
    threeForm.tree.replaceChildren(...names.map((name) => choice(name, threeTreeLabel(name, trees[name]), none(name) ? UNTAKEN : '')));
    threeForm.tree.value = tree;
    threeForm.depth.replaceChildren(...offered.map((value) => choice(String(value), `${value}BB`, mark(value))));
    threeForm.depth.value = String(depth);
    const why = [...(offered.some((value) => mark(value) !== '') ? [tree] : []), ...names.filter((name) => name !== tree && none(name))].map((name) => threeTakesText(controller.threeAsked(street, name)));
    threeForm.why.replaceChildren(...why.map((line) => el('p', line)));
    threeForm.why.hidden = why.length === 0;
    threeForm.moved.textContent = first ? '' : moved.join(' ');
    followDepth();
  }
  // The stacks of a tournament of three are the starting stack, whatever it is changed to, until one of them is given.
  let stacksAt = '100';
  function followDepth() {
    const inputs = [...threeForm.stacks.querySelectorAll('input')];
    if (inputs.every((input) => input.value === stacksAt)) for (const input of inputs) input.value = threeForm.depth.value;
    stacksAt = threeForm.depth.value;
  }
  // Whether what a list says is one of its choices, and may be picked.
  const offers = (select) => [...select.children].some((choice) => choice.value === select.value && !choice.disabled);
  // Each number of players has its own fields: the other's are off the form, with what they say left in them.
  function syncThree() {
    const three = isThreeForm();
    $('f-three').hidden = !three;
    // (The two players' own fields, but for those a preflop solve says.)
    for (const id of ['f-pot-field', 'f-pair-field']) $(id).hidden = three || sourced();
    for (const id of ['f-tree-field', 'f-ante-field']) $(id).hidden = three;
    $('f-players-field').hidden = !state.presets?.threeway || sourced();
    if (three) for (const id of ['f-flop-field', 'f-turn-field', 'f-depth-field', 'f-bot-field']) $(id).hidden = true;
    $('f-three-flop-field').hidden = isFlopForm();
    $('f-three-turn-field').hidden = form.street.value !== 'river';
    for (const control of [form.potType, form.pair, form.flopLine, form.turnLine, form.tree, form.depth, form.bet, form.raise, form.raises, form.bot, form.botSide, spotIcm.depth, spotIcm.ante]) control.disabled = three;
    for (const control of [threeForm.pair, threeForm.flopLine, threeForm.turnLine, threeForm.tree, threeForm.depth, threeForm.ante]) control.disabled = !three;
  }
  function syncForm() {
    syncIcmForm();
    fillTrees();
    const flop = isFlopForm();
    $('f-flop-field').hidden = flop;
    $('f-turn-field').hidden = form.street.value !== 'river';
    $('f-depth-field').hidden = !flop || sourced();
    if (sourceBox) for (const id of ['f-seated-field', 'f-pot-field', 'f-pair-field']) $(id).hidden = sourced();
    if (sourceBox) $('f-utility-field').hidden = !controller.viewsOn() || sourced();
    // (Against a bot: the turn and the river of a service that offers it.)
    $('f-bot-field').hidden = flop || !(state.presets?.exploit?.policies?.length > 0) || sourced();
    $('f-bot-side-wrap').hidden = form.bot.value === '';
    form.board.disabled = form.random.checked;
    form.board.placeholder = { flop: 'Ks 9d 4c', river: 'Ks 9d 4c 7h 2s' }[form.street.value] ?? 'Ks 9d 4c 7h';
    syncTree();
    syncThree();
  }
  function syncTree() { $('f-custom').hidden = isThreeForm() || !(isFlopForm() && form.tree.value === 'custom'); }
  // ---- a tournament spot from the form (#445 PR-D design 5): offered by a service with the lab's views ----------------
  const ICM_PAYOUTS = [['sng-50-30-20', '3인 입상 50/30/20'], ['mtt-ft-9', '9인 결승 테이블'], ['custom', '직접 입력']];
  const spotIcm = { utility: $('f-utility'), depth: $('f-street-depth'), stacks: $('f-icm-stacks'), payouts: $('f-icm-payouts'), custom: $('f-icm-custom'), ante: $('f-ante') };
  const isIcmForm = () => controller.viewsOn() && spotIcm.utility.value === 'icm' && !sourced();
  const formDepth = () => Number(isFlopForm() ? form.depth.value : spotIcm.depth.value);
  function fillIcmForm() {
    const views = controller.viewsOn();
    $('f-utility-field').hidden = !views;
    if (!views) return;
    spotIcm.utility.value = 'chip';
    spotIcm.depth.replaceChildren(...(state.presets.streetDepths ?? [100]).map((depth) => option(String(depth), `${depth}BB`)));
    spotIcm.depth.value = '100';
    spotIcm.payouts.replaceChildren(...ICM_PAYOUTS.map(([value, text]) => option(value, text)));
    spotIcm.payouts.value = 'sng-50-30-20';
    fillIcmStacks();
  }
  // One stack per seat, in the order the service takes them (the preflop order); what was typed stays where the seat does.
  // (The two players' form and the three's have a list each: a seat that comes to the table has the starting stack of its own form.)
  function fillIcmStacks() {
    fillStacks(spotIcm.stacks, 'f-icm-stack', formDepth(), !isIcmForm() || isThreeForm());
    if (state.presets.threeway) fillStacks(threeForm.stacks, 'f-three-stack', Number(threeForm.depth.value), !isIcmForm() || !isThreeForm());
  }
  function fillStacks(box, id, depth, off) {
    const seats = state.presets.positions?.[form.seated.value] ?? [];
    const old = new Map([...box.querySelectorAll('input')].map((input) => [input.dataset.seat, input.value]));
    const rows = seats.map((seat, k) => {
      const row = el('div', null, 'lab-stack-row');
      const label = el('label', `${seat} 스택(BB)`, 'ui-label');
      const input = el('input', null, 'ui-input');
      input.id = `${id}-${k}`;
      input.type = 'number';
      input.inputMode = 'decimal';
      // (Any positive number of big blinds, as the service takes them: it keeps four decimals. Off under chip EV, where the form
      // has no stacks to check.)
      input.step = 'any';
      input.disabled = off;
      input.dataset.seat = seat;
      input.value = old.get(seat) ?? String(depth || 100);
      label.htmlFor = input.id;
      row.append(label, input);
      return row;
    });
    box.replaceChildren(...rows);
  }
  function syncIcmForm() {
    const icm = isIcmForm();
    const three = isThreeForm();
    $('f-icm').hidden = !icm;
    // (A control that is hidden is still checked on submit unless it is off: under chip EV none of them is the form's.)
    for (const control of [spotIcm.payouts, spotIcm.custom]) control.disabled = !icm;
    for (const input of spotIcm.stacks.querySelectorAll('input')) input.disabled = !icm || three;
    for (const input of threeForm.stacks.querySelectorAll('input')) input.disabled = !icm || !three;
    spotIcm.stacks.hidden = three;
    // (What was wrong with the stacks and the prizes is said of the form they were read for.)
    $('f-icm-error').hidden = three;
    $('f-three-icm-error').hidden = !three;
    spotIcm.custom.setAttribute('aria-describedby', three ? 'f-three-icm-error' : 'f-icm-error');
    threeForm.stacks.hidden = !icm || !three;
    $('f-three-stacks-note').hidden = !icm || !three || !controller.threeSidePots();
    $('f-three-depth-label').textContent = icm ? '시작 스택(세 사람 가운데 가장 작은 쪽)' : '시작 스택';
    $('f-street-depth-field').hidden = isFlopForm() || three;
    $('f-icm-custom-field').hidden = spotIcm.payouts.value !== 'custom';
    $('f-icm-note').textContent = icm ? LAB_RANGE_CAVEAT_KO : '';
  }
  // The stacks of the list `box` and the prizes, or null (and a notice in `error`).
  function readIcmTable(box, error) {
    const stacks = [...box.querySelectorAll('input')].map((input) => Number(input.value));
    if (!stacks.length || stacks.some((value) => !Number.isFinite(value) || value <= 0)) { error.textContent = '좌석마다 0보다 큰 스택(BB)을 적어 주세요.'; return null; }
    let payouts = spotIcm.payouts.value;
    if (payouts === 'custom') { payouts = readShares(spotIcm.custom, error); if (!payouts) return null; }
    error.textContent = '';
    return { stacks, payouts };
  }
  function readIcmForm(input) {
    const icm = readIcmTable(spotIcm.stacks, $('f-icm-error'));
    return icm && { ...input, ...(isFlopForm() ? {} : { depth: formDepth() }), icm, ...(spotIcm.ante.checked ? { ante: 'bb' } : {}) };
  }
  spotIcm.utility.addEventListener('change', () => { syncIcmForm(); syncSubmit(); });
  spotIcm.payouts.addEventListener('change', syncIcmForm);
  // (Of the list on the form.)
  $('f-icm-equal').addEventListener('click', () => {
    const [box, depth] = isThreeForm() ? [threeForm.stacks, threeForm.depth.value] : [spotIcm.stacks, String(formDepth())];
    for (const input of box.querySelectorAll('input')) input.value = depth;
  });
  // What the form's button does: a flop spot is made first, and solved once what that takes was seen.
  function syncSubmit() {
    const three = isThreeForm();
    const flop = three || isFlopForm();
    const trainer = state.mode === 'trainer';
    $('spot-submit').textContent = flop ? '스팟 만들기' : trainer ? '새 보드로 풀고 연습' : '스팟 만들어 풀기';
    $('f-street-note').textContent = three ? LAB_THREE_STREET_NOTE_KO : LAB_FLOP_STREET_NOTE_KO;
    // (A service with the lab's views asks questions on the flop too; of three players none asks any.)
    const closed = flop && trainer && (three || !controller.viewsOn());
    $('f-street-note').hidden = !closed;
    $('spot-submit').disabled = state.busy || controller.authLost() || closed;
  }
  // Bet sizes given by hand, or null (and a notice): what they may be, the service says.
  function readCustom() {
    const bet = parseSizes(form.bet.value);
    const raise = parseSizes(form.raise.value);
    $('f-custom-error').textContent = bet && raise ? '' : '크기는 팟 대비 %를 쉼표로 나눠 씁니다(예: 33, 75).';
    return bet && raise ? { bet, raise, maxRaises: Number(form.raises.value) } : null;
  }
  // The board typed in, undefined for a random one, or null (and a notice).
  function readBoard(street) {
    const board = form.random.checked ? undefined : parseBoard(form.board.value, state.presets.boardCards[street]);
    $('f-board-error').textContent = board === null ? `보드는 서로 다른 카드 ${state.presets.boardCards[street]}장입니다(예: ${form.board.placeholder}).` : '';
    return board;
  }
  function readThree() {
    if (state.mode !== 'spot' || ![threeForm.pair, threeForm.tree, threeForm.depth].every(offers)) return null;
    const [opener, caller] = threeForm.pair.value.split(':');
    const street = form.street.value;
    const board = readBoard(street);
    if (board === null) return null;
    const icm = isIcmForm() ? readIcmTable(threeForm.stacks, $('f-three-icm-error')) : undefined;
    if (icm === null) return null;
    return { players: 3, seated: Number(form.seated.value), opener, caller, street, tree: threeForm.tree.value, depth: Number(threeForm.depth.value),
      ...(street === 'flop' ? {} : { flopLine: threeForm.flopLine.value }), ...(street === 'river' ? { turnLine: threeForm.turnLine.value } : {}),
      ...(board ? { board } : {}), ...(threeForm.ante.checked ? { ante: 'bb' } : {}), ...(icm ? { icm } : {}) };
  }
  function readForm() {
    if (isThreeForm()) return readThree();
    const [opener, defender] = form.pair.value.split(':');
    const street = form.street.value;
    const flop = isFlopForm();
    if (flop && state.mode === 'trainer' && !controller.viewsOn()) return null;
    const tree = flop && form.tree.value === 'custom' ? readCustom() : form.tree.value;
    if (!tree) return null;
    const input = sourced() ? { preflop: { id: state.source.id, history: state.source.history }, street, ...(flop ? {} : { flopLine: form.flopLine.value }), tree, ...(street === 'river' ? { turnLine: form.turnLine.value } : {}) } : {
      seated: Number(form.seated.value), potType: form.potType.value, opener, defender, street, ...(flop ? { depth: Number(form.depth.value) } : { flopLine: form.flopLine.value }), tree,
      ...(street === 'river' ? { turnLine: form.turnLine.value } : {}),
      ...(!flop && form.bot.value !== '' ? { exploit: { policyId: form.bot.value, side: Number(form.botSide.value) } } : {}) };
    const board = readBoard(street);
    if (board === null) return null;
    if (board) input.board = board;
    return isIcmForm() ? readIcmForm(input) : input;
  }
  // (Going to three players says nothing of an earlier move; what has to be moved then is said.)
  threeForm.players.addEventListener('change', () => { syncForm(); syncSubmit(); threeForm.moved.textContent = ''; if (isThreeForm()) fillTaken(); });
  threeForm.tree.addEventListener('change', fillTaken);
  threeForm.depth.addEventListener('change', () => { threeForm.moved.textContent = ''; followDepth(); });
  form.seated.addEventListener('change', () => { fillPairs(); fillTrios(); if (controller.viewsOn()) fillIcmStacks(); });
  form.random.addEventListener('change', syncForm);
  form.street.addEventListener('change', () => { syncForm(); syncSubmit(); if (isThreeForm()) fillTaken(); });
  form.tree.addEventListener('change', syncTree);
  form.bot.addEventListener('change', syncForm);
  flopForm.threads.addEventListener('change', () => controller.setFlop('threads', flopForm.threads.value === '' ? null : Number(flopForm.threads.value)));
  flopForm.memory.addEventListener('change', () => controller.setFlop('memoryShare', flopForm.memory.value === '' ? null : Number(flopForm.memory.value)));
  $('f-source-clear')?.addEventListener('click', () => controller.clearSource());
  $('flop-solve').addEventListener('click', () => controller.solve());
  $('flop-estimate-again').addEventListener('click', () => controller.estimateAgain());
  form.side.addEventListener('change', () => controller.setSide(form.side.value === '' ? null : Number(form.side.value)));
  $('spot-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const input = readForm();
    if (input) void controller.build(input);
  });
  for (const mode of ['spot', 'trainer', 'mine']) $(`tab-${mode}`).addEventListener('click', () => controller.setMode(mode));
  $('solve-more').addEventListener('click', () => controller.more());
  $('solve-stop').addEventListener('click', () => controller.stop());
  // (The solve the button was drawn for: one left on screen by a paint that failed does not name another.)
  $('occupied-replace').addEventListener('click', () => controller.solve({ replace: $('occupied-replace').dataset.solve || undefined }));
  $('lab-retry').addEventListener('click', () => controller.retryRead());
  $('lab-retry-change').addEventListener('click', () => controller.retryChange());
  $('solve-recheck').addEventListener('click', () => controller.recheck());

  // ---- the ICM and push/fold forms -----------------------------------------------------------------------------
  const PAYOUT_CHOICES = [['winner-take-all', '승자 독식'], ['sng-50-30-20', '3인 입상 50/30/20'], ['mtt-ft-9', '9인 결승 테이블'], ['custom', '직접 입력']];
  const pfForm = { seats: $('pf-seats'), stacks: $('pf-stacks'), ante: $('pf-ante'), payouts: $('pf-payouts'), custom: $('pf-custom') };
  const icmForm = { seats: $('icm-seats'), stacks: $('icm-stacks'), payouts: $('icm-payouts'), custom: $('icm-custom') };
  // One input per seat, keeping what was typed when the number of seats changes.
  function stackRows(box, count, kind) {
    const old = [...box.querySelectorAll('input')].map((input) => input.value);
    // (the preflop form names its seats as the preflop result does)
    const names = kind === 'pre' ? preflopPositions(count) : pfPositions(count);
    const rows = [];
    for (let seat = 0; seat < count; seat += 1) {
      const row = el('div', null, 'lab-stack-row');
      const label = el('label', kind === 'pf' || kind === 'pre' ? `${names[seat]} 스택(BB)` : `좌석 ${seat + 1} 스택`, 'ui-label');
      const input = el('input', null, 'ui-input');
      input.id = `${kind}-stack-${seat}`;
      input.type = 'number';
      input.inputMode = 'decimal';
      if (kind === 'pf') { input.min = '5'; input.max = '25'; input.step = '0.01'; } else if (kind === 'pre') { input.min = '15'; input.max = '100'; input.step = '0.01'; } else { input.min = '1'; input.step = '1'; }
      input.value = old[seat] ?? (kind === 'pf' ? '15' : kind === 'pre' ? '100' : '1000');
      label.htmlFor = input.id;
      row.append(label, input);
      rows.push(row);
    }
    box.replaceChildren(...rows);
  }
  function fillPf() {
    const seatOptions = () => Array.from({ length: 8 }, (_, k) => option(String(k + 2), `${k + 2}인`));
    icmForm.seats.replaceChildren(...seatOptions());
    pfForm.seats.replaceChildren(...seatOptions());
    icmForm.seats.value = '3'; pfForm.seats.value = '2';
    icmForm.payouts.replaceChildren(...PAYOUT_CHOICES.map(([value, text]) => option(value, text)));
    pfForm.payouts.replaceChildren(option('chips', '칩 EV(상금 없음)'), ...PAYOUT_CHOICES.map(([value, text]) => option(value, text)));
    icmForm.payouts.value = 'sng-50-30-20'; pfForm.payouts.value = 'chips';
    stackRows(icmForm.stacks, 3, 'icm');
    stackRows(pfForm.stacks, 2, 'pf');
    syncPf();
  }
  function syncPf() {
    $('icm-custom-field').hidden = icmForm.payouts.value !== 'custom';
    $('pf-custom-field').hidden = pfForm.payouts.value !== 'custom';
  }
  // "5000, 3000, 2000" -> [5000, 3000, 2000]; null (and a notice) when it is not a list of whole numbers.
  function readShares(input, errorBox) {
    const parts = input.value.split(',').map((part) => part.trim());
    const shares = parts.map((part) => (/^[0-9]+$/.test(part) ? Number(part) : NaN));
    if (!parts.length || shares.some((n) => !Number.isSafeInteger(n) || n < 1)) { errorBox.textContent = '상금 지분은 쉼표로 나눈 양의 정수입니다(합 10000).'; return null; }
    return shares;
  }
  function readIcm() {
    const stacks = [...icmForm.stacks.querySelectorAll('input')].map((input) => Number(input.value));
    if (stacks.some((n) => !Number.isSafeInteger(n) || n < 1)) { $('icm-error').textContent = pfError('ICM_INVALID'); return null; }
    let payouts = icmForm.payouts.value;
    if (payouts === 'custom') { payouts = readShares(icmForm.custom, $('icm-error')); if (!payouts) return null; }
    $('icm-error').textContent = '';
    return { stacks, payouts };
  }
  function readPf() {
    const stacksBb = [...pfForm.stacks.querySelectorAll('input')].map((input) => Number(input.value));
    if (stacksBb.some((n) => !Number.isFinite(n) || n < 5 || n > 25)) { $('pf-error').textContent = pfError('PFLAB_INVALID'); return null; }
    let payouts = null;
    if (pfForm.payouts.value === 'custom') { payouts = readShares(pfForm.custom, $('pf-error')); if (!payouts) return null; } else if (pfForm.payouts.value !== 'chips') payouts = pfForm.payouts.value;
    $('pf-error').textContent = '';
    return { seats: stacksBb.length, stacksBb, ante: pfForm.ante.checked, payouts };
  }
  // The preflop tab's form: seats, a stack per seat, the ante, and the value basis (chip EV, or prizes solved with ICM since #498
  // PR-B2b; winner-take-all is chip EV).
  const preForm = { seats: $('pre-seats'), stacks: $('pre-stacks'), ante: $('pre-ante'), antePct: $('pre-ante-pct'), payouts: $('pre-payouts'), custom: $('pre-custom') };
  // The fewest seats a preset structure fits (shared/payouts.js PRESET_MIN_SEATS, which is not served to the page): one that does not
  // fit the seats cannot be chosen on the preflop form (the other tabs keep their choices as they were).
  const PRE_PRESET_SEATS = { 'sng-50-30-20': 3, 'mtt-ft-9': 9 };
  function fillPre() {
    preForm.seats.replaceChildren(...Array.from({ length: 8 }, (_, k) => option(String(k + 2), `${k + 2}인`)));
    preForm.seats.value = '2';
    preForm.payouts.replaceChildren(option('chips', '칩 EV(상금 없음)'), ...PAYOUT_CHOICES.map(([value, text]) => option(value, text)));
    preForm.payouts.value = 'chips';
    stackRows(preForm.stacks, 2, 'pre');
    syncPre();
  }
  function syncPre() {
    const seats = Number(preForm.seats.value);
    // (a structure the seats no longer fit is not kept chosen: the value basis goes back to chip EV, which the form then shows)
    for (const choice of preForm.payouts.querySelectorAll('option')) {
      choice.disabled = Object.hasOwn(PRE_PRESET_SEATS, choice.value) && seats < PRE_PRESET_SEATS[choice.value];
      if (choice.disabled && choice.value === preForm.payouts.value) preForm.payouts.value = 'chips';
    }
    $('pre-ante-field').hidden = !preForm.ante.checked;
    // (Disabled while hidden: a value out of its range there would stop the form's submission with nothing on screen to say why.)
    preForm.antePct.disabled = !preForm.ante.checked;
    $('pre-custom-field').hidden = preForm.payouts.value !== 'custom';
  }
  // The request as the form says it; null (and a notice) when a field is not a number of the kind asked for. A value basis other than
  // chip EV (a prize structure) is sent as it is: the service solves it with ICM (#498 PR-B2b) or says, in words, why not (prizes
  // that pay every seat the same; a service from before B2b refuses prizes, and says so, as one from before B2a refuses stacks that
  // differ seat by seat).
  function readPre() {
    const stacksBb = [...preForm.stacks.querySelectorAll('input')].map((input) => Number(input.value));
    if (stacksBb.some((n) => !Number.isFinite(n) || n < 15 || n > 100)) { $('pre-error').textContent = preflopError('LAB_SPEC_INVALID'); return null; }
    const anteBbPercent = preForm.ante.checked ? Number(preForm.antePct.value) : 0;
    if (preForm.ante.checked && !(Number.isInteger(anteBbPercent) && anteBbPercent >= 10 && anteBbPercent <= 100)) { $('pre-error').textContent = preflopError('LAB_SPEC_INVALID'); return null; }
    let payouts = null;
    if (preForm.payouts.value === 'custom') { payouts = readShares(preForm.custom, $('pre-error')); if (!payouts) return null; } else if (preForm.payouts.value !== 'chips') payouts = preForm.payouts.value;
    $('pre-error').textContent = '';
    return { seats: stacksBb.length, stacksBb, anteBbPercent, payouts };
  }
  preForm.seats.addEventListener('change', () => { stackRows(preForm.stacks, Number(preForm.seats.value), 'pre'); syncPre(); controller.repaint(); });
  for (const input of [preForm.ante, preForm.payouts]) input.addEventListener('change', syncPre);
  $('pre-equal').addEventListener('click', () => { const inputs = [...preForm.stacks.querySelectorAll('input')]; for (const input of inputs) input.value = inputs[0].value; });
  $('pre-form').addEventListener('submit', (event) => { event.preventDefault(); const input = readPre(); if (input) void controller.preStart(input); });
  $('pre-stop').addEventListener('click', () => controller.preStop());
  $('tab-preflop').addEventListener('click', () => controller.setMode('preflop'));
  // The tab of a tournament's analysis.
  $('an-source').textContent = ANALYSIS_SOURCE_KO;
  $('an-resume').textContent = ANALYSIS_RESUME_KO;
  $('an-exposure').textContent = ANALYSIS_EXPOSURE_KO;
  $('tab-analysis').addEventListener('click', () => controller.setMode('analysis'));
  anBoxes.games.addEventListener('change', () => { if (anBoxes.games.value) controller.anChoose(anBoxes.games.value); });
  $('an-more').addEventListener('click', () => controller.anMoreGames());
  // (Of the game the list shows: where a painting failed, that may not be the one picked last.)
  $('an-read').addEventListener('click', () => controller.anRead(anBoxes.games.value || null));
  $('an-start').addEventListener('click', () => controller.anStart(anBoxes.games.value || null));
  $('an-all').addEventListener('click', () => controller.anReadAll());
  // (The run the button was drawn for.)
  anBoxes.stop.addEventListener('click', () => controller.anStop(anBoxes.stop.dataset.run));
  $('an-recheck').addEventListener('click', () => controller.anRecheck());
  // The tab of the precomputed library.
  $('lib-sleep').textContent = LIBRARY_SLEEP_KO;
  $('lib-exposure').textContent = LIBRARY_EXPOSURE_KO;
  $('tab-library').addEventListener('click', () => controller.setMode('library'));
  libBoxes.stop.addEventListener('click', () => controller.libStop());
  libBoxes.config.addEventListener('change', () => { if (libBoxes.config.value) controller.libChoose(libBoxes.config.value); });
  libBoxes.from.addEventListener('change', () => controller.libChooseFrom(libBoxes.from.value || null));
  $('lib-read').addEventListener('click', () => controller.libRead());
  $('lib-compare').addEventListener('click', () => controller.libCompare());
  $('lib-recheck').addEventListener('click', () => controller.libRecheck());
  icmForm.seats.addEventListener('change', () => stackRows(icmForm.stacks, Number(icmForm.seats.value), 'icm'));
  pfForm.seats.addEventListener('change', () => { stackRows(pfForm.stacks, Number(pfForm.seats.value), 'pf'); controller.repaint(); });
  for (const select of [icmForm.payouts, pfForm.payouts]) select.addEventListener('change', syncPf);
  $('pf-equal').addEventListener('click', () => { const inputs = [...pfForm.stacks.querySelectorAll('input')]; for (const input of inputs) input.value = inputs[0].value; });
  $('icm-form').addEventListener('submit', (event) => { event.preventDefault(); const input = readIcm(); if (input) void controller.pfIcm(input); });
  $('pf-form').addEventListener('submit', (event) => { event.preventDefault(); const input = readPf(); if (input) void controller.pfStart(input); });
  $('pf-stop').addEventListener('click', () => controller.pfStop());
  for (const mode of ['icm', 'pushfold', 'fieldIcm']) $(`tab-${mode}`).addEventListener('click', () => controller.setMode(mode));
  // The large-field tab's form: one form for the two computations, the parts that apply shown.
  const fi = (id) => $(id);
  function syncFi() {
    const fgs = fi('fi-kind').value === 'fgs';
    fi('fi-field-part').hidden = fgs;
    fi('fi-fgs-part').hidden = !fgs;
    fi('fi-one-part').hidden = fgs || fi('fi-models').value !== 'one';
    fi('fi-cv-field').hidden = fi('fi-model').value !== 'spread';
    fi('fi-groups-field').hidden = fi('fi-model').value !== 'groups';
    fi('fg-decision-part').hidden = !fi('fg-decision').checked;
  }
  for (const id of ['fi-kind', 'fi-models', 'fi-model', 'fg-decision']) fi(id).addEventListener('change', syncFi);
  syncFi();
  $('fi-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const value = (id) => fi(id).value;
    const fgs = value('fi-kind') === 'fgs';
    const read = fgs
      ? readFgsForm({ stacks: value('fg-stacks'), prizes: value('fg-prizes'), blinds: value('fg-blinds'), button: value('fg-button'), depth: value('fg-depth'), samples: value('fg-samples'),
        decision: fi('fg-decision').checked, hero: value('fg-hero'), hand: value('fg-hand'), history: value('fg-history') })
      : readFieldIcmForm({ players: value('fi-players'), totalChips: value('fi-total'), stacks: value('fi-stacks'), hero: value('fi-hero'), prizes: value('fi-prizes'),
        models: value('fi-models'), model: value('fi-model'), cv: value('fi-cv'), groups: value('fi-groups'), samples: value('fi-samples') });
    $('fi-error').textContent = read.ok ? '' : read.message;
    if (!read.ok) return;
    const limits = state.presets?.fieldIcm ?? {};
    // The page waits for the service's deadline and a margin; the service answers with LAB_TIMEOUT at the deadline.
    const wait = (fgs ? limits.fgsMs ?? 90_000 : limits.fieldMs ?? 30_000) + 10_000;
    void controller.icmRun(fgs ? controller.FGS_ROUTE : controller.FIELD_ROUTE, read.body, wait);
  });

  // ---- rendering -------------------------------------------------------------------------------------------
  // The matrix is one tab stop: the arrow keys move inside it, and every cell, clickable or not, can be reached and
  // read (its label says what the colours show). `key` tells this matrix from another one on the page.
  // `range` ({ rows, name }): of three players, whose range `opponent` draws.
  // `values` (a Map of class to value) and `unit` draw the value views; `kept` (a Set of classes, or null) is the filter: the other
  // classes are drawn dimmed.
  function renderMatrix(box, node, view, { picked = null, select = null, key = 'node', values = null, unit = 'BB', kept = null, range = null } = {}) {
    const valued = view === 'ev' || view === 'equity';
    const model = valued ? valueMatrixModel(node, values ?? new Map(), view, { unit }) : matrixModel(node, view, range ?? {});
    const grid = el('div', null, 'lab-matrix');
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-label', `${view === 'opponent' ? `${range?.name ?? '상대'} 레인지` : valued ? `행동하는 쪽 레인지의 ${VIEW_LABELS[view]}` : '행동하는 쪽의 레인지와 전략'}. 화살표 키로 칸을 옮깁니다.`);
    const cells = [];
    const own = view !== 'opponent';
    for (const cell of model.cells) {
      const act = cell.present && own && select;
      const dim = kept && own && cell.present && !kept.has(cell.cls);
      const b = el('button', cell.cls, `lab-cell${cell.present ? '' : ' is-absent'}${cell.cls === picked && own ? ' is-picked' : ''}${dim ? ' is-filtered' : ''}${valued && cell.present ? ' is-valued' : ''}`);
      b.type = 'button';
      b.title = cell.label;
      b.setAttribute('aria-label', cell.label);
      b.dataset.labCell = `${key}:${view}:${cell.cls}`;
      b.tabIndex = -1;
      if (cell.present) {
        b.style.setProperty('--lab-weight', cell.weight.toFixed(3));
        if (valued) { if (cell.heat === null) b.classList.add('is-plain'); else b.style.setProperty('--lab-heat', cell.heat.toFixed(3)); }
        else if (cell.segments.length) b.style.background = cellBackground(cell.segments);
        else b.classList.add('is-plain');
      }
      if (act) b.addEventListener('click', () => select(cell.cls));
      else b.setAttribute('aria-disabled', 'true');
      cells.push(b);
      grid.append(b);
    }
    const first = cells.find((b) => b.classList.contains('is-picked')) ?? cells.find((b) => !b.classList.contains('is-absent')) ?? cells[0];
    if (first) first.tabIndex = 0;
    arrowKeys(grid, cells);
    box.append(grid);
  }
  // A 13x13 grid is one tab stop: the arrow keys move inside it.
  function arrowKeys(grid, cells) {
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
  }

  // ---- the range editor's card ----------------------------------------------------------------------------
  // Drawn outside the content area (which is drawn anew at every change, a progress poll included): the card is
  // built when an opening of the editor is granted and otherwise brought up to date in place, so a click or the
  // focus inside it survives. It holds weights only while the controller's grant holds.
  // What the editor's submit does: a flop spot of the ranges is made (and solved when told, as any flop spot); another is solved.
  const editMakesSpot = () => controller.isFlop();
  const editSubmitLabel = (editor) => (editMakesSpot()
    ? (editor.waiting?.kind === 'submit' ? '고친 레인지로 스팟을 만들고 있습니다' : '고친 레인지로 스팟 만들기')
    : (editor.waiting?.kind === 'submit' ? '고친 레인지로 풀 준비를 하고 있습니다' : '고친 레인지로 풀기'));
  let editorBuilt = null;
  let editorControls = null; // the card's controls by key, for the opening it was built for
  const positionsOf = () => state.spot?.context?.positions ?? ['먼저 행동하는 쪽', '나중에 행동하는 쪽'];
  function buildEditor(box, editor) {
    const positions = positionsOf();
    const head = el('div', null, 'lab-editor-head');
    const close = button('닫기', () => controller.closeEditor(), 'ui-btn ui-btn--quiet');
    close.dataset.labEdit = 'close';
    // Where the focus goes when the card opens.
    const title = el('h2', '레인지 편집', 'ui-h3');
    title.tabIndex = -1;
    title.dataset.labEdit = 'title';
    head.append(title, close);
    const sides = el('div', null, 'ui-segmented');
    sides.setAttribute('role', 'group');
    sides.setAttribute('aria-label', '고칠 쪽');
    for (const side of editor.draft.keys()) {
      const b = button(`${positions[side]}${side === 0 ? '(먼저 행동)' : ''}`, () => controller.setEditorSide(side), '');
      b.dataset.labEdit = `side:${side}`;
      sides.append(b);
    }
    const brushes = el('div', null, 'ui-segmented');
    brushes.setAttribute('role', 'group');
    brushes.setAttribute('aria-label', '붓 가중치');
    for (const weight of EDITOR_BRUSHES) {
      const b = button(weightLabel(weight), () => controller.setBrush(weight), '');
      b.dataset.labEdit = `brush:${weight}`;
      brushes.append(b);
    }
    const grid = el('div', null, 'lab-range-grid');
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-label', '레인지 격자. 화살표 키로 칸을 옮기고 Enter나 Space로 칠합니다.');
    const cells = editorCells(editor.draft[editor.side]).map((cell) => {
      const b = el('button', null, 'lab-cell');
      b.type = 'button';
      b.tabIndex = -1;
      b.dataset.labEdit = `cell:${cell.cls}`;
      b.addEventListener('click', () => controller.paintClass(cell.cls));
      grid.append(b);
      return b;
    });
    cells[0].tabIndex = 0;
    arrowKeys(grid, cells);
    const summary = el('p', null, 'lab-editor-summary ui-caption');
    summary.dataset.labEdit = 'summary';
    const actions = el('div', null, 'lab-editor-actions');
    for (const [key, text, run, cls] of [['reset-side', '이 쪽 기본값으로', () => controller.resetSide(), 'ui-btn ui-btn--ghost'],
      ['reset-all', '모두 기본값으로', () => controller.resetAll(), 'ui-btn ui-btn--ghost'], ['submit', editSubmitLabel(editor), () => controller.submitEdit(), 'ui-btn ui-btn--primary']]) {
      const b = button(text, run, cls);
      b.dataset.labEdit = key;
      actions.append(b);
    }
    box.replaceChildren(head, el('p', `칸을 누르면 고른 붓 가중치로 바뀝니다. 고친 레인지로 ${editMakesSpot() ? '스팟을 만들면' : '풀면'} 그 레인지의 새 스팟이 화면을 대신합니다(원래 스팟은 바뀌지 않습니다).`, 'ui-caption'),
      sides, brushes, grid, summary, actions);
    return new Map([...box.querySelectorAll('[data-lab-edit]')].map((node) => [node.dataset.labEdit, node]));
  }
  // Brings the card up to date in place: the cells of the side being edited, the pressed buttons, the summary and
  // what can be pressed (while a submit waits, nothing but "close").
  function syncEditor(editor) {
    // (The controls as they are now: a card whose controls were revoked meanwhile is left as it is.)
    const controls = editorControls;
    if (!controls) return;
    const at = (key) => controls.get(key);
    // The card control the focus is on, taken before anything is disabled (a browser may move the focus away from a
    // control the moment it is disabled).
    const focused = doc.activeElement;
    const inCard = Boolean(focused?.dataset?.labEdit) && controls.get(focused.dataset.labEdit) === focused;
    const pending = Boolean(editor.waiting);
    for (const side of editor.draft.keys()) { const b = at(`side:${side}`); b.setAttribute('aria-pressed', String(editor.side === side)); b.disabled = pending; }
    for (const weight of EDITOR_BRUSHES) { const b = at(`brush:${weight}`); b.setAttribute('aria-pressed', String(editor.brush === weight)); b.disabled = pending; }
    for (const cell of editorCells(editor.draft[editor.side])) {
      const b = at(`cell:${cell.cls}`);
      b.textContent = cell.text;
      b.title = cell.label;
      b.setAttribute('aria-label', cell.label);
      b.style.setProperty('--lab-weight', String(cell.weight));
      b.classList.toggle('is-absent', cell.weight === 0);
      b.disabled = pending;
    }
    const sideName = positionsOf()[editor.side];
    const same = sameDraft(editor.draft[editor.side], editor.defaults[editor.side]);
    at('summary').textContent = `${sideName} 레인지 크기 ${pct(rangeSize(editor.draft[editor.side]), 1)}(1,326 조합 대비, 보드 무시) · 기본값과 ${same ? '같음' : '다름'}`;
    at('reset-side').disabled = pending || same;
    at('reset-all').disabled = pending || editor.draft.every((range, side) => sameDraft(range, editor.defaults[side]));
    at('submit').disabled = pending || state.busy || !controller.draftChanged(editor);
    at('submit').textContent = editSubmitLabel(editor);
    // A control the focus is on that can no longer be used (a reset once its side is back to the defaults, the
    // submit while it is on its way) hands the focus to the card's title: the keyboard keeps its place in the card.
    if (inCard && focused.disabled) at('title').focus();
  }
  function renderEditor() {
    const box = editorBox;
    const editor = state.editor;
    const granted = Boolean(editor && editor.open && editor.shown && editor.draft && editor.spotId === state.spot?.spotId && controller.editorOffered());
    if (!granted) {
      // Hidden, forgotten and emptied, each whatever the others did: the weights leave the page whatever fails.
      try { box.hidden = true; } catch { /* emptied all the same */ }
      editorBuilt = null;
      editorControls = null;
      emptyBox(box);
      return;
    }
    const key = `${editor.spotId}:${editor.gen}`;
    if (key !== editorBuilt) { editorControls = buildEditor(box, editor); editorBuilt = key; }
    syncEditor(editor);
    box.hidden = false;
  }
  // The toggle line under the spot's summary, with the editor's own notice beside it.
  function editorToggle() {
    const row = el('div', null, 'lab-edit-toggle');
    if (state.spot.editable === false) { row.append(el('p', LAB_EDIT_EXPIRED_KO, 'ui-caption')); return row; }
    const editor = state.editor?.spotId === state.spot.spotId ? state.editor : null;
    const open = Boolean(editor?.open && editor.shown);
    const loading = editor?.waiting?.kind === 'open';
    const b = button(open ? '레인지 편집 닫기' : loading ? '레인지를 불러오고 있습니다' : '레인지 편집', () => (open ? controller.closeEditor() : controller.openEditor()), 'ui-btn ui-btn--ghost');
    b.dataset.labEdit = 'toggle';
    b.setAttribute('aria-expanded', String(open));
    b.setAttribute('aria-controls', 'range-editor');
    b.disabled = loading;
    row.append(b);
    // An opening that is waiting can be called off from here (its card does not exist yet).
    if (loading) { const cancel = button('취소', () => controller.closeEditor(), 'ui-btn ui-btn--quiet'); cancel.dataset.labEdit = 'cancel'; row.append(cancel); }
    if (editor?.error) row.append(el('p', labError(editor.error, { code: editor.error, asked: controller.threeOnScreen() }), 'ui-error'));
    return row;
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
  // With the lab's views (`more`), each combo also says what its mix is worth, its equity when read, and what it holds on the board;
  // a filter keeps the combos of its category only.
  // Of three players a combo without a strategy is not said to be one that cannot be held: the answer does not tell the two apart.
  function renderDetail(box, node, picked, { more = null, unit = 'BB', filter = null } = {}) {
    const three = controller.isThree();
    if (!node.detail) return;
    const rows = more?.extra?.detail ?? null;
    const equities = more?.equity?.detail ?? null;
    const table = el('table', null, 'lab-detail');
    table.append(el('caption', `${picked} 콤보별 전략과 값(${unit.trim()})`));
    const head = el('tr');
    head.append(el('th', '패'), ...node.actions.map((action) => el('th', actionLabel(action, node))));
    if (rows) head.append(el('th', '전략의 값'), el('th', '분류'));
    if (equities) head.append(el('th', '에퀴티'));
    table.append(head);
    const signedText = (value) => evText(value, { sign: true });
    // With the lab's views, the class's own row first: each action's share and its average value over the class (design 3.1),
    // then what the mix the class plays is worth and its equity, as the grid says them.
    const own = rows ? node.classes?.find((row) => row.cls === picked) : null;
    if (own && !filter) {
      const tr = el('tr', null, 'lab-detail-class');
      tr.append(el('th', '클래스 평균'));
      own.freq.forEach((share, a) => tr.append(el('td', `${pct(share)} · ${evText(own.ev?.[a])}`, 'ui-num')));
      const mix = more?.extra?.classes?.find((row) => row.cls === picked);
      tr.append(el('td', signedText(mix?.value), 'ui-num'), el('td', ''));
      if (equities) {
        const share = more?.equity?.classes?.find((row) => row.cls === picked)?.value;
        tr.append(el('td', Number.isFinite(share) ? pct(share, 1) : '값 없음', 'ui-num'));
      }
      table.append(tr);
    }
    node.detail.forEach((combo, k) => {
      const kinds = rows?.[k] ?? null;
      // (A filter keeps the combos it knows to be of its category: one whose categories have not come is not shown yet.)
      if (filter && (!kinds || !inCategory(filter, kinds))) return;
      const tr = el('tr');
      const th = el('th');
      th.append(cards(combo.cards));
      tr.append(th);
      // (A hand without a strategy here — on a line too rare to show, or one that meets too little of the opponent's range for
      // its strategy to be shown — that the board leaves its cards still has its categories and equity, as the views said.)
      const valued = !combo.reached && Boolean(kinds?.made);
      if (!combo.reached && !valued) { const td = el('td', three ? '전략·값 없음' : '이 자리에서 가질 수 없음'); td.colSpan = node.actions.length + (rows ? 2 : 0) + (equities ? 1 : 0); tr.append(td); table.append(tr); return; }
      if (valued) { const td = el('td', node.reached === false ? '드문 라인 · 전략 없음' : '전략 없음'); td.colSpan = node.actions.length; tr.append(td); }
      else combo.freq.forEach((share, a) => tr.append(el('td', `${pct(share)} · ${evText(combo.ev[a])}`, 'ui-num')));
      if (rows) {
        tr.append(el('td', signedText(kinds?.value), 'ui-num'),
          el('td', kinds ? [kinds.made ? categoryLabel('made', kinds.made) : '', ...(kinds.draws ?? []).map((id) => categoryLabel('draws', id))].filter(Boolean).join(' · ') : ''));
      }
      // (An equity read as none — no hand of the opponent's range left to meet — is said so; one not read is a dash.)
      if (equities) tr.append(el('td', Number.isFinite(equities[k]) ? pct(equities[k], 1) : equities[k] === null ? '값 없음' : '—', 'ui-num'));
      table.append(tr);
    });
    box.append(table);
    if (three && node.detail.some((combo) => !combo.reached)) box.append(el('p', LAB_THREE_NO_COMBO_KO, 'ui-caption'));
  }
  // The hand categories of the acting range at the node, as filters: one picked dims the other classes and keeps its combos.
  function renderFilters(box, extra) {
    const categories = extra?.categories;
    if (!categories) return;
    const bar = el('div', null, 'lab-filters');
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', '패 분류로 거르기');
    const chip = (filter, text) => {
      const on = (filter?.group ?? null) === (state.filter?.group ?? null) && (filter?.id ?? null) === (state.filter?.id ?? null);
      const b = button(text, () => controller.setFilter(filter), `ui-btn ui-btn--quiet lab-filter${on ? ' is-on' : ''}`);
      b.setAttribute('aria-pressed', String(on));
      return b;
    };
    bar.append(chip(null, '전체'));
    for (const group of ['made', 'draws']) {
      for (const row of categories[group] ?? []) bar.append(chip({ group, id: row.id }, `${categoryLabel(group, row.id)} ${pct(row.share, 1)}`));
    }
    box.append(bar, el('p', LAB_FILTER_NOTE_KO, 'ui-caption'));
  }
  // The classes a filter keeps at the node (null: no filter, or one this node has no hands of: all are dimmed then).
  function keptBy(extra) {
    if (!state.filter || !extra?.categories) return null;
    const row = (extra.categories[state.filter.group] ?? []).find((entry) => entry.id === state.filter.id);
    return new Set(row ? row.classes : []);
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
    // (Of three players: who folded, the ranges of all three to pick from, and which one is picked.)
    const seats = controller.isThree() ? state.spot.context.positions : null;
    const gone = seats ? seats.filter((_, seat) => seatRange(node, seat).folded) : [];
    const head = el('p', null, 'lab-node-head');
    head.append(cards(node.board), el('span', ` ${who} 차례 · ${seats ? threePotText(node, state.spot.spec, seats) : `팟 ${bb(node.pot)}BB`}${node.toCall > 0 ? ` · 콜 ${bb(node.toCall)}BB` : ''}${gone.map((seat) => ` · ${seat} 폴드`).join('')}`));
    box.append(head);
    // (A decision of the bot a solve is against: its strategy is the bot's, laid on the tree, not solved. One locked by hand is
    // said as what it is: no bot, no sizes moved — #487 PR-C.)
    const manual = !state.solve?.exploit && controller.heldLocks().length > 0;
    const held = manual ? manualNodeLine(node, controller.lockedFrom(state.path)) : botNodeLine(node);
    if (held) box.append(el('p', held, `ui-caption ${manual ? 'lab-lock-node' : 'lab-bot-node'}`));
    if (key === 'node') renderLock(box, node);
    if (!node.reached) {
      box.append(el('p', '모델에서는 이 라인이 거의 나오지 않아(이 보드에서 0.1% 미만) 보여 줄 전략이 없습니다.', 'ui-banner ui-banner--warn'));
      // (A line that rare still has its reaches: the lab's views show its hands' categories and equities. Of a strategy, a
      // value or the opponent's range it has nothing, as before.)
      if (controller.nodeViews() && key === 'node') renderRareViews(box, node, { picked, select, key });
      return;
    }
    box.append(el('p', `이 보드에서 이 라인이 나오는 비율 ${pct(node.lineShare, 1)}`, 'ui-caption'));
    renderLegend(box, node, { navigate });
    // The lab's views are the browser's (the node on screen); a trainer answer's node shows its strategy as before.
    const views = controller.nodeViews() && key === 'node';
    const more = views ? state.more : null;
    const view = views || state.view === 'strategy' || state.view === 'opponent' ? state.view : 'strategy';
    const unit = unitOnScreen();
    const toggle = el('div', null, `ui-segmented${seats ? ' lab-seats' : ''}`);
    const choices = views ? Object.entries(VIEW_LABELS) : seats ? [['strategy', '전략'], ...seats.map((seat, p) => ['opponent', `${seat} 레인지${gone.includes(seat) ? '(폴드)' : ''}`, p])]
      : [['strategy', '전략'], ['opponent', '상대 레인지']];
    for (const [name, text, seat = 0] of choices) {
      const b = button(text, () => controller.setView(name, seat), '');
      b.setAttribute('aria-pressed', String(view === name && (!seats || name !== 'opponent' || state.seat === seat)));
      toggle.append(b);
    }
    box.append(toggle);
    if (views && view !== 'opponent') renderFilters(box, more?.extra);
    const kept = views ? keptBy(more?.extra) : null;
    if (view === 'ev' || view === 'equity') {
      const refused = view === 'equity' && state.equityRefused?.at === refusalKeyOf(state.path, state.detail) ? state.equityRefused.answer : null;
      if (refused) box.append(el('p', labError(refused.code, refused), 'ui-banner ui-banner--warn'));
      const source = view === 'ev' ? more?.extra?.classes : more?.equity?.classes;
      const values = new Map((source ?? []).map((row) => [row.cls, row.value]));
      // (Values not read yet are not values of none: the view says they are on their way, or why they are not there.)
      if (source) renderMatrix(box, node, view, { picked, select, key, values, unit, kept });
      // (Nor are those of the open class's combos, which a service may leave out of an answer that has the classes'.)
      if (!refused && (!source || (state.detail !== null && controller.viewsMissing()))) renderViewsWait(box, refusalKeyOf(state.path, state.detail));
      box.append(el('p', view === 'ev' ? LAB_EV_NOTE_KO : LAB_EQUITY_NOTE_KO, 'ui-caption'));
      renderDetail(box, node, picked, { more, unit, filter: state.filter });
      return;
    }
    const seat = seats && view === 'opponent' ? seats[state.seat] : null;
    if (seat !== null && gone.includes(seat)) box.append(el('p', threeFoldedText(seat), 'ui-caption'));
    renderMatrix(box, node, view, { picked, select, key, kept, range: seat === null ? null : { rows: seatRange(node, state.seat).classes, name: seat } });
    if (view === 'strategy') {
      box.append(el('p', '칸을 누르면 그 패의 콤보별 전략과 값을 봅니다. 흐린 칸은 이 자리에 드물게 오는 패입니다.', 'ui-caption'));
      // (What the views add here — the categories to filter by, the open class's value and categories — not on the page: that
      // they are on their way, or why not, with their own way to read them again, r7.)
      if (views && controller.viewsMissing()) renderViewsWait(box, refusalKeyOf(state.path, state.detail));
      renderDetail(box, node, picked, { more, unit, filter: views ? state.filter : null });
    } else box.append(el('p', `칸에 초점을 두거나 마우스를 올리면 그 패가 ${seat ?? '상대'} 레인지에서 차지하는 비율을 읽을 수 있습니다.`, 'ui-caption'));
  }
  // What each of three players could still gain, under the spot, once that was measured (#521). (Of a solve that starts, failed or is
  // not to be shown the page holds no gains.)
  function renderGains(box) {
    const { solve, spot } = state;
    if (solve?.spotId !== spot.spotId) return;
    const gains = gainTable(solve, spot.context.positions, unitOnScreen());
    if (!gains) return;
    const table = el('table', null, 'lab-gains');
    const head = el('tr');
    head.append(...gains.head.map((text) => el('th', text)));
    table.append(el('caption', '플레이어별 최적 대응 이득'), head);
    for (const { seat, gain, share, most } of gains.rows) {
      const row = el('tr', null, most ? 'is-most' : '');
      row.append(el('th', seat), el('td', gain), el('td', share));
      table.append(row);
    }
    box.append(table, el('p', gains.note, 'ui-caption lab-gains-note'));
  }
  // The lock of the node on screen (#487 PR-C design 4.8): a decision of a turn or river solve in chips, of no bot. One that is
  // locked is said so, with the way to let go of it; another may be locked at frequencies written here, filled with its overall
  // frequencies now (and, on asking, with an opponent's observed tendency).
  function renderLock(box, node) {
    if (node.kind !== 'decision' || !controller.lockable()) return;
    const panel = el('div', null, 'lab-lock');
    panel.dataset.lab = 'lock';
    if (controller.heldAt(state.path)) {
      panel.append(el('p', '고정한 노드', 'ui-pill lab-lock-held'));
      const b = button('이 노드 고정 풀기', () => controller.unlockNode(state.path), 'ui-btn ui-btn--secondary');
      b.dataset.lab = 'unlock';
      panel.append(b);
      box.append(panel);
      return;
    }
    const draft = controller.lockDraft();
    // (A solve that holds as many locks as it may: why there is no lock to open here.)
    if (!draft && controller.heldLocks().length >= LAB_LOCK_NODES) {
      panel.append(el('p', LAB_LOCK_FULL_KO, 'ui-caption lab-lock-full'));
      box.append(panel);
      return;
    }
    if (!draft) {
      const b = button('이 노드 고정', () => controller.openLock(), 'ui-btn ui-btn--secondary');
      b.dataset.lab = 'lock-open';
      panel.append(b);
      box.append(panel);
      return;
    }
    panel.append(el('h3', '이 노드 고정', 'ui-h3'));
    panel.append(el('p', `기준 풀이: 반복 ${draft.iteration ?? '—'}회 · ${draft.gapShare == null ? '균형까지 측정 전' : `균형까지 팟의 ${pct(draft.gapShare, 2)}`}`, 'ui-caption'));
    const list = el('div', null, 'lab-lock-inputs');
    node.actions.forEach((action, a) => {
      const label = el('label', null, 'lab-lock-input');
      const input = doc.createElement('input');
      input.type = 'number';
      input.min = '0';
      input.max = '100';
      input.step = '0.1';
      input.value = draft.percents[a] ?? '';
      input.dataset.lab = `lock-pct-${a}`;
      input.addEventListener('input', () => controller.setLockPercent(a, input.value));
      label.append(el('span', actionLabel(action, node)), input, el('span', '%'));
      list.append(label);
    });
    panel.append(list);
    if (draft.filled) panel.append(el('p', `관측 성향으로 채웠습니다(${draft.filled.scope === 'headsUp' ? '헤즈업' : '멀티웨이 포함'}, ${draft.filled.n}번).`, 'ui-caption'));
    if (draft.error) panel.append(el('p', draft.error, 'ui-banner ui-banner--warn'));
    panel.append(el('p', '이 빈도를 강도 순으로 패에 채워 고정합니다: 강한 패부터 공격, 그다음 콜·체크, 약한 패가 폴드합니다(블러프 없음). 빈도는 이 풀이의 도달 기준입니다.', 'ui-caption'));
    const row = el('div', null, 'ui-row');
    if (state.tendency.result) {
      const f = button('관측 성향으로 채우기', () => controller.fillLock(), 'ui-btn ui-btn--quiet');
      f.dataset.lab = 'lock-fill';
      row.append(f);
    }
    const go = button('고정하고 다시 풀기', () => controller.lockNode(), 'ui-btn ui-btn--primary');
    go.dataset.lab = 'lock-go';
    row.append(go, button('닫기', () => controller.closeLock(), 'ui-btn ui-btn--quiet'));
    panel.append(row);
    box.append(panel);
  }
  // The locks the solve on screen holds, with the way to let go of each, and an opponent's observed tendencies (#487 PR-C).
  function renderLocks(parent) {
    const held = controller.heldLocks();
    const box = el('div', null, 'lab-locks');
    box.dataset.lab = 'locks';
    if (held.length > 0) {
      box.append(el('h2', `고정한 노드 ${held.length}개`, 'ui-h3'));
      box.append(el('p', LAB_LOCK_HONESTY_KO, 'ui-caption'));
      const list = el('ul', null, 'lab-lock-list');
      held.forEach((path, k) => {
        const item = el('li', null, 'lab-lock-item');
        item.append(el('span', `고정 ${k + 1}: ${path.length === 0 ? '첫 결정' : path.join(' → ')}`), button('고정 풀기', () => controller.unlockNode(path), 'ui-btn ui-btn--quiet'));
        list.append(item);
      });
      box.append(list);
      for (const line of manualSummaryLines(state.botSummary, state.spot?.context?.positions)) box.append(el('p', line));
    }
    if (state.presets?.tendency === true && controller.lockable()) renderTendency(box);
    if (box.children.length > 0) parent.append(box);
  }
  // A played game as the list names it: when it was last saved (local time) and the start of its id.
  function tendencyGameLabel({ gameId, savedAt }) {
    const at = new Date(savedAt);
    const when = Number.isFinite(at.getTime()) ? `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')} ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}` : '저장 시각 모름';
    return `${when} · ${gameId.slice(0, 8)}`;
  }
  function renderTendency(box) {
    const t = state.tendency;
    const panel = el('details', null, 'lab-tendency');
    panel.dataset.lab = 'tendency';
    if (t.gameId || t.result || t.games || t.gamesError || t.picked.length > 0) panel.open = true;
    panel.append(el('summary', '상대의 관측 성향'));
    panel.append(el('p', LAB_TENDENCY_NOTE_KO, 'ui-caption'));
    const pick = el('div', null, 'ui-row');
    const game = doc.createElement('input');
    game.type = 'text';
    game.placeholder = '게임 id';
    game.value = t.gameId ?? state.hand?.gameId ?? '';
    game.dataset.lab = 'tendency-game';
    const look = button('좌석 보기', () => controller.tendencyGame(game.value.trim()), 'ui-btn ui-btn--quiet');
    look.dataset.lab = 'tendency-seats';
    // Another game's seats are added from the replay library's list (design 4.7).
    const others = button('다른 게임 목록', () => controller.tendencyGames(), 'ui-btn ui-btn--quiet');
    others.dataset.lab = 'tendency-games';
    pick.append(game, look, others);
    panel.append(pick);
    if (t.gamesError) panel.append(el('p', labError(t.gamesError.code, t.gamesError), 'ui-banner ui-banner--warn'));
    if (t.games) {
      const list = el('div', null, 'ui-row');
      list.dataset.lab = 'tendency-game-list';
      if (t.games.length === 0) list.append(el('p', '끝난 핸드가 있는 게임이 없습니다.', 'ui-caption'));
      for (const one of t.games) {
        const b = button(`${tendencyGameLabel(one)} · 핸드 ${one.hands}개`, () => controller.tendencyGame(one.gameId), 'ui-btn ui-btn--quiet');
        b.dataset.lab = 'tendency-pick-game';
        b.setAttribute('aria-pressed', String(one.gameId === t.gameId));
        list.append(b);
      }
      panel.append(list);
    }
    if (t.seats) {
      if (t.seats.running) panel.append(el('p', '이 게임은 진행 중이라 행동을 세지 않습니다. 게임을 멈추거나 끝낸 뒤 읽어 주세요.', 'ui-banner ui-banner--warn'));
      panel.append(el('p', `끝난 핸드 ${t.seats.hands}개`, 'ui-caption'));
      for (const seat of t.seats.list) {
        const label = el('label', null, 'lab-tendency-seat');
        const box2 = doc.createElement('input');
        box2.type = 'checkbox';
        box2.checked = t.picked.some((one) => one.gameId === t.gameId && one.playerId === seat.playerId);
        box2.disabled = !box2.checked && t.picked.length >= TENDENCY_PICKS;
        box2.addEventListener('change', () => controller.pickTendencySeat(seat.playerId, box2.checked));
        label.append(box2, el('span', seat.name));
        panel.append(label);
      }
    }
    if (t.picked.length > 0) {
      panel.append(el('p', `고른 좌석 ${t.picked.length}개${t.picked.length >= TENDENCY_PICKS ? ` (최대 ${TENDENCY_PICKS}개)` : ''}`, 'ui-caption'));
      const chosen = el('ul', null, 'lab-tendency-picked');
      chosen.dataset.lab = 'tendency-picked';
      for (const one of t.picked) {
        const item = el('li', `${one.name} · 게임 ${one.gameId.slice(0, 8)}`);
        const drop = button('빼기', () => controller.dropTendencySeat(one.gameId, one.playerId), 'ui-btn ui-btn--quiet');
        drop.dataset.lab = 'tendency-drop';
        item.append(drop);
        chosen.append(item);
      }
      panel.append(chosen);
    }
    const read = button(t.reading ? '읽는 중' : '성향 읽기', () => controller.readTendency(), 'ui-btn ui-btn--secondary');
    read.dataset.lab = 'tendency-read';
    read.disabled = t.reading || t.picked.length === 0;
    panel.append(read);
    if (t.error) panel.append(el('p', labError(t.error.code, t.error), 'ui-banner ui-banner--warn'));
    if (t.result) {
      panel.append(el('p', `${t.result.seats.map((seat) => seat.name).join(', ')} · 게임 ${t.result.games}개 · 핸드 ${t.result.hands}개${t.result.skipped > 0 ? ` · 세지 않은 핸드 ${t.result.skipped}개` : ''}`, 'ui-caption'));
      const table = el('table', null, 'lab-tendency-table');
      table.dataset.lab = 'tendency-table';
      const head = el('tr');
      head.append(el('th', '스트리트'), el('th', '상황'), el('th', '범위'), el('th', '표본'), el('th', '빈도(95% 구간)'));
      table.append(head);
      for (const row of tendencyRows(t.result)) {
        const tr = el('tr', null, row.low ? 'lab-tendency-low' : '');
        tr.append(el('td', row.street), el('td', row.situation), el('td', row.scope), el('td', `${row.n}${row.low ? ' (기준 미만)' : ''}`), el('td', row.actions));
        table.append(tr);
      }
      panel.append(table);
    }
    box.append(panel);
  }
  function renderRareViews(box, node, { picked, select, key }) {
    const more = state.more;
    const view = state.view;
    const toggle = el('div', null, 'ui-segmented');
    for (const [name, text] of Object.entries(VIEW_LABELS)) {
      const b = button(text, () => controller.setView(name), '');
      b.setAttribute('aria-pressed', String(view === name));
      toggle.append(b);
    }
    box.append(toggle);
    if (view === 'ev' || view === 'opponent') { box.append(el('p', LAB_RARE_VIEWS_KO, 'ui-caption')); return; }
    renderFilters(box, more?.extra);
    if (view === 'equity') {
      const refused = state.equityRefused?.at === refusalKeyOf(state.path, state.detail) ? state.equityRefused.answer : null;
      if (refused) box.append(el('p', labError(refused.code, refused), 'ui-banner ui-banner--warn'));
      const source = more?.equity?.classes;
      if (source) renderMatrix(box, node, 'equity', { picked, select, key, values: new Map(source.map((row) => [row.cls, row.value])), kept: keptBy(more?.extra) });
      if (!refused && (!source || (state.detail !== null && controller.viewsMissing()))) renderViewsWait(box, refusalKeyOf(state.path, state.detail));
      box.append(el('p', LAB_EQUITY_NOTE_KO, 'ui-caption'));
    } else {
      box.append(el('p', LAB_RARE_VIEWS_KO, 'ui-caption'));
      if (controller.viewsMissing()) renderViewsWait(box, refusalKeyOf(state.path, state.detail));
    }
    renderDetail(box, node, picked, { more, unit: unitOnScreen(), filter: state.filter });
  }
  const tournament = () => state.spot?.spec?.utility !== undefined && state.spot?.spec?.utility !== null;
  const unitOnScreen = () => spotUnit(state.spot?.spec, state.spot?.context);
  // Values of a view that are not on the page (#445 PR-D design 3.2, 10): on their way only while a read of that very view waits or
  // is out; otherwise why they are not there, and the view's own way to read them again.
  function renderViewsWait(box, key, { texts = VIEWS_WAIT_KO, again = () => controller.readViews(), mark = 'views-again' } = {}) {
    const wait = controller.viewWait(key);
    if (wait.reading) { box.append(el('p', texts.reading, 'ui-muted lab-views-reading')); return; }
    box.append(el('p', wait.missed ? `${texts.missed} ${labError(wait.missed.code, wait.missed)}` : texts.unread, `ui-banner ui-banner--warn lab-views-missed`));
    const b = button(LAB_READ_AGAIN_KO, again, 'ui-btn ui-btn--secondary');
    b.dataset.lab = mark;
    box.append(b);
  }
  const VIEWS_WAIT_KO = { reading: LAB_VIEWS_READING_KO, missed: LAB_VIEWS_MISSED_KO, unread: LAB_VIEWS_UNREAD_KO };
  const HAND_WAIT_KO = { reading: LAB_HAND_READING_KO, missed: LAB_HAND_MISSED_KO, unread: LAB_HAND_UNREAD_KO };
  const nodeKeyOf = (path) => `${state.solve?.solveId}|${state.solve?.revision}|${JSON.stringify(path)}`;
  // (The controller's `refusalKey`: an equity refusal is said only of the node and class it was asked with.)
  const refusalKeyOf = (path, detail) => `${nodeKeyOf(path)}|${detail ?? ''}`;
  // Trends the state no longer holds (a lost authorization, a cover, a lock, another period, the tab left) come off
  // the card last painted with them first, on their own, before the rest is painted again: a paint that fails after
  // this leaves no withdrawn trends on screen. Leaving the page takes them off too.
  function withdrawHistory(always = false) {
    if (!historyPainted || (!always && historyPainted.summary === state.history)) return;
    const { node } = historyPainted;
    historyPainted = null;
    try { node.hidden = true; } catch { /* emptied all the same */ }
    emptyBox(node);
  }
  // The trainer record's trends: three periods, a button that asks for them, and what came back for the period picked.
  function historyCard() {
    const card = el('section', null, 'lab-history ui-card');
    card.append(el('h2', '저장된 트레이너 기록', 'ui-h3'));
    const periods = el('div', null, 'lab-history-periods');
    periods.setAttribute('role', 'group');
    periods.setAttribute('aria-label', '기간');
    for (const [period, label] of Object.entries(TRAINER_PERIOD_LABELS)) {
      const b = button(label, () => controller.setHistoryPeriod(period), 'ui-btn ui-btn--quiet');
      b.setAttribute('aria-pressed', String(state.historyPeriod === period));
      b.dataset.period = period;
      periods.append(b);
    }
    const load = button(state.history ? '다시 불러오기' : '기록 불러오기', () => controller.loadHistory(), 'ui-btn ui-btn--secondary');
    load.dataset.history = 'load';
    load.disabled = state.historyLoading || controller.authLost();
    card.append(periods, load);
    if (state.historyLoading) card.append(el('p', '기록을 불러오고 있습니다.', 'ui-muted'));
    else if (state.historyError) card.append(el('p', labError(state.historyError), 'ui-banner ui-banner--warn'));
    const summary = state.history?.period === state.historyPeriod ? state.history : null;
    if (summary) {
      const view = trainerHistoryView(summary);
      // One set of trends: its headline, what was left out, its rows and what is held.
      const body = (part, headline) => {
        headline(part.headline);
        if (part.excluded) card.append(el('p', part.excluded, 'ui-caption'));
        for (const [title, rows] of [['스팟 종류별', part.kinds], ['벳 크기 설정별', part.trees], ['날짜별', part.days]]) {
          if (!rows.length) continue;
          const list = el('ul', null, 'lab-history-rows');
          for (const row of rows) { const item = el('li'); item.append(el('strong', row.label), el('span', ` — ${row.text}`)); list.append(item); }
          card.append(el('p', title, 'lab-history-title'), list);
        }
        card.append(el('p', part.retention, 'ui-caption lab-history-kept'));
      };
      if (view.unavailable) {
        card.append(el('p', `기록을 읽을 수 없습니다. ${view.unavailable}`, 'ui-banner ui-banner--warn lab-history-unavailable'));
      } else body(view, (text) => card.append(el('p', text, 'lab-history-headline')));
      if (view.apart) card.append(el('p', view.apart, 'ui-caption lab-history-apart'));
      // The flop answers and the tournament answers, each by themselves: a service that sends none leaves the line above alone.
      for (const part of view.sections ?? []) {
        const title = el('h3', part.title, 'lab-history-section ui-h3');
        title.dataset.section = part.key;
        card.append(title);
        if (part.caption) card.append(el('p', part.caption, 'ui-caption'));
        if (part.unavailable) card.append(el('p', `기록을 읽을 수 없습니다. ${part.unavailable}`, 'ui-banner ui-banner--warn'));
        else body(part, (text) => card.append(el('p', text, 'lab-history-section-headline')));
      }
      if (view.apartKept) card.append(el('p', view.apartKept, 'ui-caption'));
    }
    card.append(el('p', LAB_TRAINER_HISTORY_NOTE_KO, 'ui-caption'));
    historyPainted = { node: card, summary };
    return card;
  }
  function renderGrade(box, grade, own, { potValue = null } = {}) {
    const view = gradeView(grade, { own, icm: tournament(), potValue, unit: unitOnScreen(), fine: controller.forPrizes() });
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

  // A paint is never made inside another: one asked for while a paint is going on (by something that paint set off) is
  // made once that one is over. When something took content down while a paint was going on (a cover, a lock, a
  // refusal's withdrawal, the page being left), whatever the paint put in after it comes off again once it is over —
  // always, however many paints were asked for meanwhile — and the page as it now is is painted on a clean screen
  // (unless it was left). Once the page is left nothing is painted. Every paint that failed is reported: the first is
  // thrown (to the controller, which reports it), the others reported here.
  // (In a browser nothing of the page reaches the controller from inside a DOM call of a paint: see §15 of the
  // design. This guards against it all the same.)
  // What a paint that failed left on the screen may be older than the state. Of a flop nothing may be: what of it could be
  // there, by this paint or the last one that went well (`flopDrawn`), comes off in the step in which the paint failed.
  // The same of an analysis, and of the library (`anDrawn`).
  let flopDrawn = false;
  let anDrawn = false;
  const reportPaintError = controllerOptions.onPaintError ?? ((error) => queueMicrotask(() => { throw error; }));
  function render() {
    if (left) return;
    if (rendering) { renderAgain = true; return; }
    const failures = [];
    const once = () => {
      const flop = controller.saysFlop();
      const analysis = controller.saysAnalysis();
      flopDrawn ||= flop;
      anDrawn ||= analysis;
      let painted = false;
      rendering = true;
      try { renderOnce(); painted = true; } catch (error) { failures.push(error); } finally { rendering = false; }
      if (!painted && flopDrawn) scrub('flop'); else if (!painted && anDrawn) scrub('tab');
      flopDrawn = painted && flop;
      anDrawn = painted && analysis;
    };
    once();
    for (let round = 0; round < 3 && (scrubbedDuring || renderAgain); round += 1) {
      const taken = scrubbedDuring;
      scrubbedDuring = null;
      renderAgain = false;
      if (taken) scrub(taken.kind, taken.code);
      if (left) break;
      once();
    }
    if (scrubbedDuring) { const taken = scrubbedDuring; scrubbedDuring = null; scrub(taken.kind, taken.code); }
    renderAgain = false;
    for (const error of failures.slice(1)) { try { reportPaintError(error); } catch { /* reported as far as it can be */ } }
    if (failures.length > 0) throw failures[0];
  }
  function renderOnce() {
    // Trends the state no longer holds come off first, before anything of the page is looked at.
    try { withdrawHistory(); } catch { /* the editor and the paint all the same */ }
    // (A fill that fails does not keep the rest from being painted: the first failure is thrown once the paint is done,
    // and any other reported here.)
    const failed = [];
    for (const step of [fillFormOnce, linkReplayOnce]) { try { step(); } catch (error) { failed.push(error); } }
    try { paintPage(); } catch (error) { failed.unshift(error); }
    for (const error of failed.slice(1)) { try { reportPaintError(error); } catch { /* reported as far as it can be */ } }
    if (failed.length > 0) throw failed[0];
  }
  function paintPage() {
    const wasBuilt = editorBuilt;
    // A matrix cell (or the editor's toggle) that had the focus gets it back after the redraw. Looking for it can fail:
    // then the focus is not put back (nothing of a look that failed half-way is used), and nothing else depends on it.
    let seen = null;
    try {
      const active = doc.activeElement;
      const inLab = viewBox.contains(active) ? active : null;
      seen = { focused: inLab?.dataset?.labCell ?? null, toggled: inLab?.dataset?.labEdit ?? null, inEditor: editorBox.contains(active),
        loose: !active || active === doc.body };
    } catch { /* painted without putting the focus back */ }
    const { focused = null, toggled = null, inEditor = false, loose = false } = seen ?? {};
    // The editor first, on its own: weights the grant no longer covers come off even when the rest of the paint fails.
    try { renderEditor(); } finally {
      const lab = viewBox;
      try { paint(lab, $('lab-status')); } finally {
        const control = (key) => [...lab.querySelectorAll('[data-lab-edit]')].find((node) => node.dataset.labEdit === key && !node.disabled) ?? null;
        if (focused) for (const cell of lab.querySelectorAll('[data-lab-cell]')) if (cell.dataset.labCell === focused) { cell.focus(); break; }
        if (editorBuilt && editorBuilt !== wasBuilt && (loose || toggled === 'toggle' || toggled === 'cancel')) editorControls?.get('title')?.focus();
        else if (!editorBuilt && wasBuilt && inEditor) control('toggle')?.focus();
        // The toggle and "cancel" stand in for each other while one of them cannot take the focus.
        else if (toggled) (control(toggled) ?? control(toggled === 'toggle' ? 'cancel' : toggled === 'cancel' ? 'toggle' : ''))?.focus();
      }
    }
  }
  // ---- the ICM and push/fold tabs: what they draw into the content area ------------------------------------------
  function paintIcm(lab, asking) {
    const answer = state.pf.icm;
    if (!answer) { if (asking && !state.pf.error) lab.append(el('p', state.pf.busy ? '계산하고 있습니다.' : '스택과 상금 구조를 넣고 "계산"을 누르세요.', 'ui-muted')); return; }
    const card = el('div', null, 'lab-summary ui-card');
    card.append(el('h2', '기대 상금 지분', 'ui-h3'), el('p', `상금 구조: ${icmPayoutLabel(answer.payouts)}`, 'ui-caption'));
    const table = el('table', null, 'lab-pf-table');
    const head = el('tr');
    for (const text of ['좌석', '스택', '칩 비중', '상금 지분', '차이']) head.append(el('th', text));
    table.append(head);
    for (const row of icmRows(answer)) {
      const tr = el('tr');
      tr.append(el('td', `좌석 ${row.seat}`), el('td', row.stack), el('td', row.chips), el('td', row.prize), el('td', row.gap));
      table.append(tr);
    }
    card.append(table);
    lab.append(card);
    const bubble = el('div', null, 'lab-summary ui-card');
    bubble.append(el('h2', '버블 팩터(행의 좌석이 열의 좌석에게 칩을 걸 때)', 'ui-h3'));
    const grid = el('table', null, 'lab-pf-table');
    const gridHead = el('tr');
    gridHead.append(el('th', ''));
    answer.seats.forEach((_, j) => gridHead.append(el('th', `좌석 ${j + 1}`)));
    grid.append(gridHead);
    for (const row of icmBubbleRows(answer)) {
      const tr = el('tr');
      tr.append(el('td', `좌석 ${row.seat}`));
      for (const cell of row.cells) {
        const td = el('td', cell.text);
        // The break-even win rate is on the screen, not in a tooltip alone (the tooltip adds the risk premium).
        if (cell.detail) { td.append(el('br'), el('span', cell.detail, 'ui-caption')); }
        if (cell.note) td.title = cell.note;
        tr.append(td);
      }
      grid.append(tr);
    }
    bubble.append(grid, el('p', ICM_NOTE_KO, 'ui-caption'));
    lab.append(bubble);
  }
  // ---- the large-field tab (#472 PR-C) ---------------------------------------------------------------------------
  const fiCell = (cell) => {
    const node = el('span', cell.text, cell.gray ? 'lab-gray' : null);
    const wrap = el('span');
    wrap.append(node);
    if (cell.note) wrap.append(el('br'), el('span', cell.note, 'ui-caption'));
    return wrap;
  };
  const fiTable = (heads, rows) => {
    const table = el('table', null, 'lab-pf-table');
    const head = el('tr');
    for (const text of heads) head.append(el('th', text));
    table.append(head);
    for (const cells of rows) {
      const tr = el('tr');
      for (const cell of cells) { const td = el('td'); if (typeof cell === 'string') td.textContent = cell; else td.append(cell); tr.append(td); }
      table.append(tr);
    }
    return table;
  };
  const fiAssumptions = (box, lines, notes) => {
    for (const note of notes) box.append(el('p', note, 'ui-caption'));
    const details = el('details', null, 'ui-accordion');
    details.append(el('summary', '이 계산이 두는 가정'));
    const list = el('ul', null, 'lab-explain');
    for (const line of lines) list.append(el('li', line));
    details.append(list);
    box.append(details);
  };
  function renderFieldIcm(lab, view) {
    for (const section of view.sections) {
      const card = el('div', null, 'lab-summary ui-card');
      card.append(el('h2', section.title, 'ui-h3'), el('p', `${section.sampling}${section.model?.cv != null ? ` · 변동계수 ${section.model.cv}` : ''}`, 'ui-caption'));
      card.append(fiTable(['좌석', '스택', '기대 상금', '지분', '비고'], section.seats.map((row) => [`${row.hero ? '영웅 ' : ''}좌석 ${row.seat}`, row.stack, row.value, row.share, row.notes.join(' · ')])));
      card.append(el('p', section.field, 'ui-caption'));
      if (section.bubble.length) {
        card.append(el('h3', '영웅의 버블 팩터(각 상대 좌석과 칩을 걸 때)', 'ui-h3'));
        const list = el('ul', null, 'lab-explain');
        for (const row of section.bubble) list.append(el('li', `상대 좌석 ${row.villain}: ${row.lines.join(' · ')}`));
        card.append(list);
      }
      lab.append(card);
    }
    if (view.range.length) {
      const card = el('div', null, 'lab-summary ui-card');
      card.append(el('h2', '필드 모형을 바꿨을 때의 범위(초과분)', 'ui-h3'));
      card.append(fiTable(['좌석', '보장', '초과분 범위', '차이', '비고'], view.range.map((row) => [`좌석 ${row.seat}`, row.floor ?? '—', row.span, row.diff ?? '—', row.note ?? ''])));
      card.append(el('p', view.rangeNote, 'ui-caption'));
      lab.append(card);
    }
    const foot = el('div', null, 'lab-summary ui-card');
    fiAssumptions(foot, view.assumptions, view.notes);
    lab.append(foot);
  }
  function renderFgs(lab, view) {
    const card = el('div', null, 'lab-summary ui-card');
    card.append(el('h2', '게임 시뮬레이션', 'ui-h3'), el('p', view.headline, 'ui-caption'));
    if (view.kind === 'fgs') card.append(fiTable(['좌석', '기대 상금(FGS)'], view.values.map((row) => [`좌석 ${row.seat}`, fiCell(row.cell)])));
    else card.append(fiTable(['시점', '폴드', '푸시', '푸시−폴드'], view.horizons.map((h) => [h.title, fiCell(h.fold), fiCell(h.shove), fiCell(h.gain)])));
    if (view.diagnostics.length) {
      const list = el('ul', null, 'lab-explain');
      for (const line of view.diagnostics) list.append(el('li', line));
      card.append(el('h3', '진단', 'ui-h3'), list);
    }
    lab.append(card);
    const foot = el('div', null, 'lab-summary ui-card');
    fiAssumptions(foot, view.assumptions, view.notes);
    lab.append(foot);
  }
  function paintFieldIcm(lab, asking) {
    const ui = state.icmUi;
    if (ui.error) lab.append(el('p', computeError(ui.error.code, ui.error.detail), 'ui-banner ui-banner--warn'));
    if (ui.busy) lab.append(el('p', '계산하고 있습니다. 끝나기 전에 다른 계산은 시작할 수 없습니다.', 'ui-muted'));
    const held = state.icm;
    if (!held) { if (asking && !ui.busy && !ui.error) lab.append(el('p', '입력을 넣고 "계산"을 누르세요.', 'ui-muted')); return; }
    if (held.refusal) { lab.append(el('p', computeError(held.refusal.code, held.refusal.detail), 'ui-banner ui-banner--warn')); return; }
    if (held.route === controller.FGS_ROUTE) renderFgs(lab, fgsView(held.answer));
    else renderFieldIcm(lab, fieldIcmView(held.answer));
  }
  function renderPfGrid(box, grid, kind) {
    const board = el('div', null, 'lab-matrix');
    board.setAttribute('role', 'group');
    board.setAttribute('aria-label', `${kind === 'push' ? '푸시' : '콜'} 빈도. 화살표 키로 칸을 옮깁니다.`);
    const cells = [];
    for (const { cls, p } of grid.rows.flat()) {
      const b = el('button', cls, 'lab-cell');
      b.type = 'button';
      b.title = pfCellLabel(cls, p, kind);
      b.setAttribute('aria-label', pfCellLabel(cls, p, kind));
      b.dataset.labCell = `pf:${grid.key}:${cls}`;
      b.setAttribute('aria-disabled', 'true');
      b.tabIndex = -1;
      b.style.background = cellBackground(pfCellSegments(p, kind));
      cells.push(b);
      board.append(b);
    }
    if (cells[0]) cells[0].tabIndex = 0;
    arrowKeys(board, cells);
    const legend = el('ul', null, 'lab-actions');
    for (const [slot, text] of [['fold', '폴드'], [kind === 'push' ? 'allin' : 'passive', kind === 'push' ? '푸시(올인)' : '콜']]) {
      const item = el('li', null, 'lab-action');
      const swatch = el('span', null, `lab-swatch lab-swatch--${slot}`);
      swatch.setAttribute('aria-hidden', 'true');
      item.append(swatch, el('span', text, 'lab-action-label'));
      legend.append(item);
    }
    box.append(board, legend);
  }
  // The review list of this window: each miss with the solve it was missed in. It is asked again only against that solve.
  function renderMisses(box, asking) {
    const pf = state.pf;
    if (!pf.misses.length) return;
    const card = el('div', null, 'lab-pf-question ui-card');
    card.append(el('h3', '틀린 칸 복습', 'ui-h3'));
    const list = el('ul', null, 'lab-pf-misses');
    const now = pf.result ? pfSetupKey(pf.result) : null;
    pf.misses.forEach((miss, index) => {
      const item = el('li');
      const b = button(`${miss.setupLabel} · ${miss.label} · ${miss.cls}`, () => controller.pfReview(index), 'ui-btn ui-btn--ghost');
      b.disabled = !asking || pf.busy || miss.setup !== now || !pf.grid && !pf.result;
      if (miss.setup !== now) b.title = '이 설정으로 다시 풀면 복습할 수 있습니다.';
      item.append(b);
      list.append(item);
    });
    card.append(list, el('p', PF_QUEUE_NOTE_KO, 'ui-caption'));
    box.append(card);
  }
  // The button that takes another solve's place, by what it ends.
  const replaceLabel = (kind) => (kind === 'analysis' ? '분석을 멈추고 풀기' : '그 풀이를 닫고 풀기');
  // The refusal a tab shows for a place that is taken: where an analysis holds it, what comes of that is said by the button instead.
  const occupiedByRun = (tab, code) => code === 'LAB_OCCUPIED' && tab.occupied?.kind === 'analysis';
  // The box of a postflop start: what goes on in the place, and the button that closes just that. The words come first: where the paint
  // fails half-way, the button still names the solve that was there before, which holds the place no more, and closes nothing.
  // (Of a flop's start nothing is said under a cover, so not that it is an analysis either: `hushed`, and the button is off.)
  function paintOccupied(holder, off, hushed) {
    const replace = $('occupied-replace');
    const kind = hushed ? undefined : holder?.kind;
    $('occupied-text').textContent = kind === 'analysis' ? ANALYSIS_LIVE_KO : LAB_OCCUPIED_KO;
    replace.textContent = replaceLabel(kind);
    $('occupied').hidden = !holder;
    replace.dataset.solve = holder?.solveId ?? '';
    replace.disabled = off;
  }
  function paintPf(lab, asking) {
    const pf = state.pf;
    const pushfold = state.mode === 'pushfold';
    $('pf-stop').hidden = !(pushfold && pf.solve?.phase === 'running');
    $('pf-stop').disabled = !asking;
    $('pf-line').textContent = pushfold && pf.solve ? pfProgressLine(pf.solve) : '';
    $('icm-submit').disabled = pf.busy || !asking;
    const tables = state.presets?.pushFold?.tables;
    const tripleBad = Boolean(tables) && Number(pfForm.seats.value) >= 3 && tables.triple !== 'present';
    const pairBad = Boolean(tables) && tables.pair !== 'present';
    const missing = tripleBad || pairBad;
    $('pf-submit').disabled = pf.busy || pf.starting || !asking || Boolean(missing) || pf.solve?.phase === 'running';
    for (const code of pushfold ? [pf.error, pf.solveError] : [pf.error]) if (code && !occupiedByRun(pf, code)) lab.append(el('p', pfError(code), 'ui-banner ui-banner--warn'));
    if (pushfold && pf.occupied && asking) {
      const { id, kind } = pf.occupied;
      if (kind === 'analysis') lab.append(el('p', ANALYSIS_LIVE_KO, 'ui-banner ui-banner--warn'));
      // (the form as it is now, not as it was when the start was refused)
      lab.append(button(replaceLabel(kind), () => { const current = readPf(); if (current) void controller.pfStart(current, id); }, 'ui-btn ui-btn--danger'));
    }
    if (!pushfold) { paintIcm(lab, asking); return; }
    if (pf.stalled && asking) {
      lab.append(el('p', '풀이의 상태를 확인하지 못해 읽기를 멈췄습니다.', 'ui-muted'), button('진행 상태 다시 보기', () => controller.pfRecheck(), 'ui-btn ui-btn--ghost'));
    }
    if (pairBad) {
      lab.append(el('p', `2인 올인 에퀴티 표(allin2-v1.bin)가 ${tables.pair === 'mismatch' ? '저장소에 고정된 값과 다릅니다' : '없습니다'}. 저장소의 파일을 다시 받아 주세요. 이 표 없이는 어느 풀이도 시작할 수 없습니다.`, 'ui-banner ui-banner--warn'));
    }
    if (tripleBad) {
      const note = el('div', null, 'ui-banner ui-banner--warn');
      note.append(el('p', `3인 이상 풀이에는 올인 에퀴티 표(${tables.tripleFile})가 필요한데 ${tables.triple === 'wrong-size' ? '크기가 맞지 않습니다' : tables.triple === 'mismatch' ? '저장소에 고정된 값과 다릅니다' : '없습니다'}. ${pairBad ? '' : '2인(헤즈업)은 지금도 풀 수 있습니다. '}표는 아래 명령으로 만들며 몇 시간 걸립니다. 만든 뒤 이 화면을 새로 열어 주세요.`));
      const commands = el('pre', tables.build.join('\n'));
      note.append(commands);
      lab.append(note);
    }
    const result = pf.result;
    if (!result) {
      if (asking && !pf.error && !missing) lab.append(el('p', pf.solve ? '풀고 있습니다. 끝나면 여기에 표가 나옵니다.' : '스택과 가치 기준을 정하고 "풀기"를 누르세요.', 'ui-muted'));
      renderMisses(lab, asking);
      return;
    }
    const view = pfClaimView(result);
    if (view) {
      const card = el('div', null, `lab-pf-claim ui-card is-${view.tone}`);
      if (view.claim) card.append(el('strong', view.claim));
      card.append(el('p', `푼 설정: ${view.setup}`), el('p', `모델: ${view.model}`), el('p', view.gain), el('p', view.progress, 'ui-caption'));
      if (view.files.length) card.append(el('p', `이 표들 안에서의 값입니다: ${view.files.join(' · ')}`, 'ui-caption'));
      if (view.stopped) card.append(el('p', '중지한 풀이입니다.', 'ui-caption'));
      if (view.diagnostic) card.append(el('p', view.diagnostic, 'ui-caption'));
      lab.append(card);
    }
    const nodes = el('div', null, 'lab-pf-nodes');
    nodes.setAttribute('role', 'group');
    nodes.setAttribute('aria-label', '결정 자리');
    for (const node of result.nodes) {
      const b = button(pfNodeLabel(node), () => controller.pfPick(node.key), 'ui-btn ui-btn--ghost');
      b.setAttribute('aria-pressed', String(pf.nodeKey === node.key));
      b.disabled = pf.busy || !asking;
      nodes.append(b);
    }
    lab.append(nodes);
    if (!pf.grid) { if (asking && !pf.error) lab.append(el('p', '표를 불러오고 있습니다.', 'ui-muted')); renderMisses(lab, asking); return; }
    const node = result.nodes.find((n) => n.key === pf.grid.key);
    const kind = node?.kind ?? 'push';
    renderPfGrid(lab, pf.grid, kind);
    // The trainer: a hand drawn at this node, answered go or fold; a wrong answer goes on this window's review list.
    const train = el('div', null, 'lab-pf-question ui-card');
    train.append(el('h2', '연습', 'ui-h3'));
    const question = pf.question;   // the buttons are for this one, whatever the state says when they are clicked
    if (!pf.question) {
      train.append(button('이 자리에서 한 문제', () => controller.pfAsk(), 'ui-btn ui-btn--secondary'));
    } else {
      train.append(el('p', `${node ? pfNodeLabel(node) : ''} — ${pf.question.cls}`));
      const choices = el('div', null, 'lab-choices');
      for (const [value, text] of [['go', kind === 'push' ? '푸시' : '콜'], ['fold', '폴드']]) {
        const b = button(text, () => controller.pfAnswer(value, question), 'ui-btn ui-btn--secondary');
        b.disabled = Boolean(pf.graded) || !asking;
        choices.append(b);
      }
      train.append(choices);
      if (pf.graded) {
        train.append(el('p', pf.graded.text, pf.graded.verdict === 'wrong' ? 'ui-banner ui-banner--warn' : 'ui-muted'), button('다음 문제', () => controller.pfAsk(), 'ui-btn ui-btn--primary'));
      }
    }
    if (!pf.misses.length) train.append(el('p', PF_QUEUE_NOTE_KO, 'ui-caption'));
    lab.append(train);
    renderMisses(lab, asking);
  }

  // ---- the preflop tab: what it draws into the content area ------------------------------------------------------
  function preNotice(lab, code, answer, asking) {
    lab.append(el('p', preflopError(code, answer), 'ui-banner ui-banner--warn'));
    if (code === 'LAB_NOT_FOUND' && answer?.reason === 'gone' && asking) lab.append(button('다시 풀기', () => controller.preAgain(), 'ui-btn ui-btn--secondary'));
    // A table the start needed, as the refusal names it (the service names the table, and tells a two-seat table of the wrong size as
    // missing): what to do about it, with how to build the three-way one (its file name and command, from the push/fold presets).
    if (code === 'PFLAB_TABLE_MISSING' || code === 'PFLAB_TABLE_MISMATCH') {
      const missing = code === 'PFLAB_TABLE_MISSING';
      if (answer?.table === 'pair') lab.append(el('p', `2인 올인 에퀴티 표(allin2-v1.bin)가 ${missing ? '없거나 크기가 맞지 않습니다' : '저장소에 고정된 값과 다릅니다'}. 저장소의 파일을 다시 받아 주세요.`, 'ui-banner ui-banner--warn'));
      else {
        const tables = state.presets?.pushFold?.tables;
        const note = el('div', null, 'ui-banner ui-banner--warn');
        note.append(el('p', `3인 이상 풀이에는 올인 에퀴티 표(${tables?.tripleFile ?? 'allin3-v1.bin'})가 필요한데 ${missing ? '없습니다' : '크기나 내용이 저장소에 고정된 값과 다릅니다'}. 2인(헤즈업)은 지금도 풀 수 있습니다. 표는 아래 명령으로 만들며 몇 시간 걸립니다. 만든 뒤 이 화면을 새로 열어 주세요.`));
        if (tables?.build?.length) note.append(el('pre', tables.build.join('\n')));
        lab.append(note);
      }
    }
  }
  function renderPreGrid(box, node, picked) {
    const model = preflopCells(node);
    const grid = el('div', null, 'lab-matrix');
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-label', `${node.position}의 행동 빈도. 화살표 키로 칸을 옮기고, 누르면 그 패의 빈도와 값을 봅니다.`);
    const cells = [];
    for (const cell of model.cells) {
      const b = el('button', cell.cls, `lab-cell${cell.present ? '' : ' is-absent'}${cell.cls === picked ? ' is-picked' : ''}`);
      b.type = 'button';
      b.title = cell.label;
      b.setAttribute('aria-label', cell.label);
      b.dataset.labCell = `pre:${node.index}:${cell.cls}`;
      b.tabIndex = -1;
      if (cell.present) {
        b.style.setProperty('--lab-weight', cell.weight.toFixed(3));
        if (cell.segments.length) b.style.background = cellBackground(cell.segments);
        else b.classList.add('is-plain');
      }
      b.setAttribute('aria-pressed', String(cell.cls === picked));
      b.addEventListener('click', () => controller.prePick(cell.cls));
      cells.push(b);
      grid.append(b);
    }
    const first = cells.find((b) => b.classList.contains('is-picked')) ?? cells.find((b) => !b.classList.contains('is-absent')) ?? cells[0];
    if (first) first.tabIndex = 0;
    arrowKeys(grid, cells);
    box.append(grid);
  }
  // The played decision whose game is solved first (#498 PR-C3): which it is, its game, and what can be done now — start it (again), or go back to the
  // decision once the solve is there. Painted with the tab's content only, so neither under a cover nor while the page is locked.
  function paintLink(lab, asking) {
    const { link } = state;
    const box = el('div', null, 'lab-summary ui-card lab-link');
    box.append(el('p', `핸드 ${link.handNo}의 내 ${streetLabel(link.street)} 결정을 풀 판입니다: ${labFormat.preflopSetupLabel({ ...link.body, positions: preflopPositions(link.body.seats) })}`));
    const solve = controller.linkedSolve();
    const act = (text, action, cls) => { const b = button(text, action, cls); b.disabled = !asking || state.busy || state.pre.starting; box.append(b); };
    if (controller.linkReady()) act('내 핸드로 돌아가기', () => controller.returnLinked(), 'ui-btn ui-btn--primary');
    else if (solve?.state === 'done' && state.pre.summary) box.append(el('p', '목표 이득에 닿지 못한 채 끝나, 이 결과의 레인지로는 내 핸드를 풀지 않습니다.', 'ui-banner ui-banner--warn'));
    else if (!state.pre.starting && !state.pre.occupied && (!solve || solve.state === 'stopped' || solve.state === 'failed')) act('이 판 풀기', () => controller.startLinked(), 'ui-btn ui-btn--secondary');
    lab.append(box);
  }
  function paintPre(lab, asking) {
    const pre = state.pre;
    if (pre.error && !occupiedByRun(pre, pre.error)) preNotice(lab, pre.error, pre.errorAnswer, asking);
    if (pre.solveError) preNotice(lab, pre.solveError, pre.solveAnswer, asking);
    if (pre.occupied && asking) {
      const { id, kind } = pre.occupied;
      if (kind === 'analysis') lab.append(el('p', ANALYSIS_LIVE_KO, 'ui-banner ui-banner--warn'));
      // (the form as it is now, not as it was when the start was refused)
      // (A played hand's game is asked for again as the service gave it, whatever the form says: #498 PR-C3.)
      lab.append(button(replaceLabel(kind), () => { if (state.link) { void controller.startLinked(id); return; } const current = readPre(); if (current) void controller.preStart(current, id); }, 'ui-btn ui-btn--danger'));
    }
    if (state.link) paintLink(lab, asking);
    if (pre.stalled && asking) lab.append(el('p', '풀이의 상태를 확인하지 못해 읽기를 멈췄습니다.', 'ui-muted'), button('진행 상태 다시 보기', () => controller.preRecheck(), 'ui-btn ui-btn--ghost'));
    const summary = pre.summary;
    if (!summary) {
      if (asking && !pre.error && !pre.solveError) {
        const live = PRE_LIVE.has(pre.solve?.state);
        if (live || pre.starting) lab.append(el('p', '풀고 있습니다. 끝나면 여기에 결과가 나옵니다. 풀고 있는 동안에는 값을 보이지 않습니다.', 'ui-muted'));
        else if (pre.solve?.state === 'done') lab.append(el('p', '결과를 불러오고 있습니다.', 'ui-muted'));
        else if (!pre.solve) lab.append(el('p', '인원·스택·앤티를 정하고 "풀기"를 누르세요.', 'ui-muted'));
      }
      return;
    }
    const view = preflopSummaryView(summary);
    const card = el('div', null, `lab-pf-claim ui-card is-${view.tone}`);
    if (view.claim) card.append(el('strong', view.claim));
    card.append(el('p', `푼 설정: ${view.setup}`), el('p', view.progress, 'ui-caption'));
    if (view.unsolved) card.append(el('p', view.unsolved, 'ui-caption'));
    const table = el('table', null, 'lab-detail lab-pre-seats');
    table.append(el('caption', view.caption));
    const head = el('tr');
    head.append(el('th', '자리'), el('th', 'EV'), el('th', '이득'));
    table.append(head);
    for (const seat of view.seats) { const tr = el('tr'); tr.append(el('th', seat.position), el('td', seat.ev, 'ui-num'), el('td', seat.gain, 'ui-num')); table.append(tr); }
    card.append(table);
    if (view.exploitability) card.append(el('p', view.exploitability));
    const simplified = el('ul', null, 'lab-pre-abstraction');
    for (const line of view.abstraction) simplified.append(el('li', line));
    card.append(el('p', '이 풀이의 단순화', 'ui-label'), simplified);
    lab.append(card);
    const node = pre.node;
    if (!node) { if (asking && !pre.error) lab.append(el('p', '결정 자리를 불러오고 있습니다.', 'ui-muted')); return; }
    const where = el('div', null, 'lab-pre-where');
    where.append(el('p', `${preflopHistoryLine(node.history, summary.positions)} · ${node.position}의 결정`, 'lab-node-head'));
    if (pre.trail.length > 1) {
      where.append(button('처음 결정으로', () => controller.preBack(0), 'ui-btn ui-btn--quiet'), button('한 단계 뒤로', () => controller.preBack(pre.trail.length - 2), 'ui-btn ui-btn--quiet'));
    }
    lab.append(where);
    // The actions: a swatch and a name each, and a way down where a decision follows (an action that ends the hand has none).
    const slots = preflopSlots(node.actions);
    const list = el('ul', null, 'lab-actions');
    node.actions.forEach((action, a) => {
      const item = el('li', null, 'lab-action');
      const swatch = el('span', null, `lab-swatch lab-swatch--${slots[a]}`);
      swatch.setAttribute('aria-hidden', 'true');
      item.append(swatch, el('span', action.label, 'lab-action-label'));
      if (Number.isInteger(action.child)) {
        const down = button('이 행동 뒤', () => controller.preDescend(a), 'ui-btn ui-btn--quiet');
        item.append(down);
      } else {
        // (#498 PR-C3) where it ends, and a way on from a flop two seats go to.
        const view = action.end ? labFormat.preflopEndView(action.end, summary) : { text: '여기서 끝', offered: false };
        item.append(el('span', view.text, 'ui-caption'));
        if (view.offered && controller.solvedOn()) { const on = button('이 레인지로 플랍부터 풀기', () => controller.takeSource(a), 'ui-btn ui-btn--quiet'); on.disabled = !asking; item.append(on); }
      }
      list.append(item);
    });
    lab.append(list);
    // (#626) how rough this decision is, when the node says it (read as `labFormat.<name>`: a page with the module of before has none)
    const rough = labFormat.preflopLossView?.(node, summary) ?? null;
    if (rough) {
      const box = el('div', null, 'lab-pre-loss');
      for (const line of rough.lines) box.append(el('p', line));
      if (rough.note) box.append(el('p', rough.note, 'ui-caption'));
      lab.append(box);
    }
    renderPreGrid(lab, node, pre.picked);
    lab.append(el('p', '칸을 누르면 그 패의 행동 빈도와 이 자리에 왔을 때의 EV를 봅니다. 흐린 칸은 이 자리에 오지 않거나 드물게 오는 패입니다.', 'ui-caption'));
    const detail = pre.picked ? preflopDetail(node, pre.picked, summary) : null;
    if (detail) {
      const box = el('div', null, 'lab-pre-detail ui-card');
      box.append(el('h3', detail.cls, 'ui-h3'));
      const rows = el('ul', null, 'lab-pre-freq');
      for (const row of detail.rows) rows.append(el('li', `${row.label} ${row.share}`));
      box.append(rows, el('p', detail.value));
      lab.append(box);
    }
  }

  // ---- the tab of a tournament's analysis ---------------------------------------------------------------------------
  const gameName = (gameId) => analysisGameLabel(state.an.games?.find((game) => game.gameId === gameId) ?? { gameId });
  // The left column. What it says of the content is the run's line alone; the rest is what the page knows by itself: the list, whether
  // there is a run and whether something is on its way.
  let gamesDrawn = null;
  function paintAnForm(on, asking) {
    $('an-panel').hidden = !on;
    $('help-an').hidden = !on;
    if (!on) return;
    const { an } = state;
    const usable = asking && !state.locked && !state.veiled;
    const listed = an.games ?? [];
    // (A game a link names may be further down the list than what was read of it.)
    const games = an.gameId === null || listed.some(({ gameId }) => gameId === an.gameId) ? listed : [{ gameId: an.gameId }, ...listed];
    // (The one a link names says more of itself once the list has it.)
    const entries = games.map((game) => [game.gameId, analysisGameLabel(game)]);
    const drawn = JSON.stringify(entries);
    if (gamesDrawn !== drawn || anBoxes.games.children.length !== games.length) {
      anBoxes.games.replaceChildren(...entries.map(([gameId, text]) => option(gameId, text)));
      gamesDrawn = drawn;
    }
    anBoxes.games.value = an.gameId ?? '';
    anBoxes.games.disabled = games.length === 0;
    const more = $('an-more');
    more.hidden = !asking || (an.listError === null && (an.games === null || an.next === null));
    more.disabled = an.listing || !usable;
    more.textContent = an.listError === null ? '목록 더 보기' : an.listError === 'REPLAY_LIMIT_EXCEEDED' && an.limit > 1 ? '줄여서 다시 읽기' : '목록 다시 읽기';
    writeLine(anBoxes.list, an.listing ? '토너먼트 목록을 읽고 있습니다.' : an.listError !== null ? analysisError(an.listError)
      : an.games === null || an.games.length > 0 ? '' : an.next === null ? '끝난 토너먼트의 기록이 없습니다.' : '여기까지는 끝난 토너먼트가 없습니다. "목록 더 보기"를 누르면 이어서 찾습니다.');
    $('an-read').disabled = !usable || an.gameId === null || an.reading;
    $('an-all').disabled = !usable || an.reading;
    $('an-start').disabled = !usable || an.gameId === null || an.starting || an.run !== null;
    const { run } = an;
    // (Which game it is goes with how it stands: both were said inside the gate.)
    writeLine(anBoxes.line, run ? (an.stalled ? ANALYSIS_STALLED_KO : run.stopSent ? ANALYSIS_STOP_SENT_KO : run.seen ? `${gameName(run.gameId)} — ${analysisRunLine(run.seen)}` : ANALYSIS_UNSEEN_KO)
      : an.ended ? `${an.ended.gameId ? `${gameName(an.ended.gameId)} — ` : ''}${analysisRunLine(an.ended)}` : an.starting ? '분석을 시작하고 있습니다.' : '');
    anBoxes.stop.hidden = !run;
    anBoxes.stop.disabled = !asking || an.stopping;
    anBoxes.stop.dataset.run = run?.id ?? '';
    $('an-recheck').hidden = !an.stalled || !usable;
  }
  // (Written anew only when it says something else: it is read out as it changes, and the page is painted every second.)
  function writeLine(box, text) { if (box.textContent !== text) box.textContent = text; }

  const card = (title, ...children) => { const box = el('div', null, 'lab-summary ui-card'); if (title) box.append(el('h3', title, 'ui-h3')); box.append(...children); return box; };
  const listOf = (lines, cls = 'lab-explain') => { const list = el('ul', null, cls); for (const line of lines) list.append(typeof line === 'string' ? el('li', line) : line); return list; };
  const keyed = (b, key) => { b.dataset.labCell = `an:${key}`; return b; };
  // Why decisions have no value, with what there is to do about the three-seat table where it is one of the reasons. (Those that wait
  // or could not be solved are counted beside the sums: they have no value either, and no reason.)
  function anReasons(totals) {
    const rows = analysisReasonRows(totals);
    if (rows.length === 0 && totals.pending === 0 && totals.notSolved === 0) return [];
    const box = card('값이 없는 결정', el('p', ANALYSIS_NO_VALUE_KO), ...(rows.length ? [listOf(rows.map(({ label, count }) => `${label}: ${count}개`))] : []));
    if (rows.some(({ reason }) => reason === 'table-missing')) {
      const tables = state.presets?.pushFold?.tables;
      box.append(el('p', `3인 이상의 푸시/폴드 결정에는 올인 에퀴티 표(${tables?.tripleFile ?? 'allin3-v1.bin'})가 필요한데 없거나 저장소에 고정된 값과 다릅니다. 표는 아래 명령으로 만들며 몇 시간 걸립니다. 만든 뒤 분석을 다시 시작하면 이 결정들을 풉니다.`));
      if (tables?.build?.length) box.append(el('pre', tables.build.join('\n')));
    }
    return [box];
  }
  // The sums by one axis at a time. `open` opens the largest decision of a cell, one of `decisions` (a game's own view only).
  function anLeaks(leaks, decisions = [], open = null) {
    // (An axis the sums do not have is one the service does not know.)
    const axes = analysisAxes(leaks);
    const { name: axis, label: divided } = axes.find(({ name }) => name === state.an.axis) ?? axes[0];
    const picks = el('div', null, 'lab-an-axes');
    picks.setAttribute('role', 'group');
    picks.setAttribute('aria-label', '나누는 기준');
    for (const { name, label } of axes) {
      const b = keyed(button(label, () => controller.anView({ axis: name })), `axis:${name}`);
      b.setAttribute('aria-pressed', String(axis === name));
      picks.append(b);
    }
    const rows = analysisLeakRows(leaks, axis, decisions);
    const table = fiTable([divided, '결정', '손실 합', ...(open ? ['$EV 손실이 가장 큰 결정'] : [])],
      rows.map((row) => [row.name, `${row.decisions}`, row.loss, ...(open ? [row.largest ? keyed(button(`핸드 ${row.largest.id.split(':')[0]} · ${row.largest.text}`, () => open(row.largest.id)), `largest:${row.name}`) : '—'] : [])]));
    const wide = el('div', null, 'lab-an-wide');
    wide.append(table);
    return card('어디에서 잃었나', el('p', ANALYSIS_SMALL_KO, 'ui-caption'), picks, rows.length ? wide : el('p', '합계에 든 결정이 없습니다.', 'ui-muted'));
  }
  const anBounds = (of) => card('이 값이 뜻하는 것', listOf(analysisBounds(of)));
  // One decision, under its row of the list.
  function anDecision(gameId, row, asking) {
    const view = analysisDecisionView(row);
    const box = el('div', null, 'lab-an-decision ui-card');
    const head = el('p', null, 'lab-node-head');
    if (view.hole.length) head.append(el('span', '내 패 '), cards(view.hole));
    if (view.board.length) head.append(el('span', '보드 '), cards(view.board));
    box.append(head, el('p', view.situation, 'ui-caption'), el('p', view.played));
    for (const line of view.result) box.append(el('p', line));
    for (const line of view.solved) box.append(el('p', line, 'ui-caption'));
    const links = el('div', null, 'lab-solve-buttons');
    const replay = keyed(el('a', '이 핸드 복기', 'ui-btn ui-btn--ghost'), 'replay');
    replay.href = `/replay.html?${new URLSearchParams({ game: gameId, hand: String(row.hand) })}#${new URLSearchParams({ token: entry.token })}`;
    links.append(replay);
    if (view.inHand) { const b = keyed(button('내 핸드에서 보기', () => { handOver(gameId, row.hand); return controller.openHand(gameId, row.hand); }), 'hand'); b.disabled = !asking; links.append(b); }
    box.append(links);
    return box;
  }
  function anRows(gameId, rows, asking) {
    return rows.map((row) => {
      const item = el('li');
      const open = state.an.picked === row.id;
      const b = keyed(button(`${analysisRowLabel(row)} · ${analysisOutcome(row)}`, () => controller.anView({ picked: open ? null : row.id }), 'ui-btn ui-btn--ghost lab-an-row'), `row:${row.id}`);
      b.setAttribute('aria-expanded', String(open));
      item.append(b);
      if (open) item.append(anDecision(gameId, row, asking));
      return item;
    });
  }
  function paintAnRecord(lab, asking) {
    const { an } = state;
    const { gameId, analysis, summary, terms = null } = an.record;
    lab.append(el('h2', `${gameName(gameId)}의 솔버 분석`, 'ui-h2'), el('p', ANALYSIS_SOURCE_KO, 'ui-caption'));
    if (!summary) { lab.append(el('p', analysis?.outdated ? ANALYSIS_OUTDATED_KO : ANALYSIS_NONE_KO, 'ui-muted')); return; }
    const { decisions } = analysis;
    const view = analysisSummaryView({ totals: summary.totals, unreadableHands: analysis.game.unreadableHands, causes: analysisCauseRows(decisions), terms });
    const { valued, valueless } = analysisOrder(decisions);
    // Opens a decision wherever it is in the list, and goes to it.
    const open = (id) => {
      controller.anView({ picked: id, shown: Math.max(an.shown, valued.findIndex((row) => row.id === id) + 1) });
      for (const b of viewBox.querySelectorAll('[data-lab-cell]')) if (b.dataset.labCell === `an:row:${id}`) { b.focus(); break; }
    };
    lab.append(card(null, el('p', view.head), el('p', view.loss, 'lab-an-loss'), ...view.lines.map((line) => el('p', line)), el('p', ANALYSIS_ROUNDED_KO, 'ui-caption')), ...anReasons(summary.totals), anLeaks(summary.leaks, decisions, open));
    const list = card('결정', el('p', '합계에 든 결정을 $EV 손실이 큰 순서로(같으면 칩 EV 손실이 큰 순서로) 보이고, 레인지 밖과 견줄 행동이 없던 결정은 그 뒤에 둡니다.', 'ui-caption'));
    if (valued.length === 0) list.append(el('p', '값이 나온 결정이 없습니다.', 'ui-muted'));
    // (Every row of both lists counts: a long tournament is not drawn whole at once.)
    const rows = an.valueless ? [...valued, ...valueless] : valued;
    list.append(listOf(anRows(gameId, rows.slice(0, an.shown), asking), 'lab-decisions'));
    if (rows.length > an.shown) list.append(keyed(button(`더 보기(${rows.length - an.shown}개 남음)`, () => controller.anView({ shown: an.shown + AN_ROWS })), 'more'));
    if (valueless.length > 0) list.append(keyed(button(an.valueless ? '값이 없는 결정 접기' : `값이 없는 결정도 보기(${valueless.length}개)`, () => controller.anView({ valueless: !an.valueless })), 'valueless'));
    lab.append(list, anBounds({ totals: summary.totals, decisions }));
  }
  function paintAnAll(lab, asking) {
    const { summary } = state.an.all;
    const view = analysisMergedView(state.an.all);
    lab.append(el('h2', '저장된 분석을 합친 것', 'ui-h2'), el('p', ANALYSIS_SOURCE_KO, 'ui-caption'));
    const left = view.left.map((line) => el('p', line));
    if (summary) {
      const sums = analysisSummaryView({ totals: summary.totals, unreadableHands: summary.unreadableHands, merged: true });
      lab.append(card(null, el('p', view.head), el('p', sums.head), el('p', sums.loss, 'lab-an-loss'), ...left, ...sums.lines.map((line) => el('p', line)), el('p', ANALYSIS_ROUNDED_KO, 'ui-caption')), ...anReasons(summary.totals), anLeaks(summary.leaks));
    } else lab.append(card(null, el('p', '합칠 수 있는 기록이 없습니다.'), ...left));
    if (view.games.length) {
      lab.append(card('기록이 있는 토너먼트', listOf(view.games.map(({ gameId, text }) => {
        const item = el('li', text);
        const b = keyed(button('결과 보기', () => controller.anRead(gameId)), `game:${gameId}`);
        b.disabled = !asking;
        item.append(b);
        return item;
      }), 'lab-decisions')));
    }
    if (summary) lab.append(anBounds({ totals: summary.totals }));
  }
  function paintAnalysis(lab, asking) {
    const { an } = state;
    if (an.error) lab.append(el('p', `${an.errorOf ? `${gameName(an.errorOf)} — ` : ''}${analysisError(an.error)}`, 'ui-banner ui-banner--warn'));
    if (an.occupied) {
      const { id, gameId } = an.occupied;
      const b = button('그 풀이를 닫고 분석 시작', () => controller.anStart(gameId, id), 'ui-btn ui-btn--danger');
      b.disabled = !asking || an.starting || an.run !== null;
      lab.append(el('p', `${gameName(gameId)} — ${analysisError('LAB_OCCUPIED')}`, 'ui-banner ui-banner--warn'), b);
    }
    if (an.record) paintAnRecord(lab, asking);
    else if (an.all) paintAnAll(lab, asking);
    else if (an.reading) lab.append(el('p', '분석 기록을 읽고 있습니다.', 'ui-muted'));
    else if (asking && !an.error && !an.occupied) lab.append(el('p', '토너먼트를 고르고 "분석 시작"이나 "결과 보기"를 누르세요. 저장된 값은 누를 때만 읽습니다.', 'ui-muted'));
  }

  // ---- the tab of the precomputed library ---------------------------------------------------------------------------
  // The left column: the bundles and the batch, and what a report is asked for with. All of it but the stop was said inside the gate.
  let bundlesDrawn = null;
  let configsDrawn = null;
  let originsDrawn = null;
  function paintLibForm(on, asking) {
    libBoxes.panel.hidden = !on;
    $('help-lib').hidden = !on;
    if (!on) return;
    const { lib } = state;
    const usable = asking && !state.locked && !state.veiled;
    const { bundles = [], imports = [], run = null, checking = false } = lib.there ?? {};
    const configs = lib.there ? libraryConfigs(lib.there, lib.from) : [];
    // (Drawn anew only when they say something else: the page is painted every few seconds, and a button may have the focus.)
    const drawn = JSON.stringify([bundles, usable, lib.starting, lib.live]);
    if (bundlesDrawn !== drawn) {
      emptied(libBoxes.bundles);
      for (const { id, text, action } of libraryBundleRows(bundles)) {
        const item = el('li');
        item.append(el('span', text));
        if (action !== null) {
          const b = button(action, () => controller.libStart(id), 'ui-btn ui-btn--secondary');
          b.setAttribute('aria-label', `${bundles.find((bundle) => bundle.id === id).name} ${action}`);
          b.disabled = !usable || lib.starting || lib.live;
          item.append(b);
        }
        libBoxes.bundles.append(item);
      }
      bundlesDrawn = drawn;
    }
    const view = libraryRunView(run, { bundles, configs });
    writeLine(libBoxes.line, lib.stalled ? LIBRARY_STALLED_KO : lib.starting ? '시작하고 있습니다.' : lib.stopSent ? LIBRARY_STOP_SENT_KO : view.line !== '' ? view.line : checking ? '푼 파일을 확인하고 있습니다.' : '');
    writeLine(libBoxes.notes, view.notes.join(' '));
    libBoxes.stop.hidden = !controller.libMayStop();
    libBoxes.stop.disabled = !asking || lib.stopping;
    $('lib-recheck').hidden = !lib.stalled || !usable;
    const origins = libraryOrigins(imports);
    const from = JSON.stringify(origins);
    if (originsDrawn !== from) { libBoxes.from.replaceChildren(...origins.map(([id, text]) => option(id, text))); originsDrawn = from; }
    libBoxes.from.value = lib.from ?? '';
    $('lib-from-field').hidden = imports.length === 0;
    const entries = configs.map((config) => [config.id, libraryConfigLabel(config)]);
    const listed = JSON.stringify(entries);
    if (configsDrawn !== listed) { libBoxes.config.replaceChildren(...entries.map(([id, text]) => option(id, text))); configsDrawn = listed; }
    libBoxes.config.value = lib.config ?? '';
    libBoxes.config.disabled = entries.length === 0;
    $('lib-read').disabled = !usable || lib.config === null || lib.reading || !lib.there;
    $('lib-compare').disabled = !usable || lib.reading || libraryDepths(configs, lib.config).length < 2;
  }
  const wide = (table) => { const box = el('div', null, 'lab-an-wide'); box.append(table); return box; };
  function paintLibrary(lab, asking) {
    const { lib } = state;
    if (lib.error) lab.append(el('p', libraryError(lib.error, lib.errorAnswer), 'ui-banner ui-banner--warn'));
    if (lib.occupied) {
      const { id, kind, bundle } = lib.occupied;
      const b = button(kind === 'analysis' ? '분석을 멈추고 라이브러리 풀기' : '그 풀이를 닫고 라이브러리 풀기', () => controller.libStart(bundle, id), 'ui-btn ui-btn--danger');
      b.disabled = !asking || lib.starting;
      lab.append(el('p', kind === 'analysis' ? ANALYSIS_LIVE_KO : LIBRARY_REPLACE_KO, 'ui-banner ui-banner--warn'), b);
    }
    if (lib.flop) { paintLibFlop(lab, asking); return; }
    if (lib.compare) {
      const view = libraryCompareView(lib.compare);
      lab.append(card(view.title, wide(fiTable(view.heads, view.rows)), listOf(view.lines)));
    }
    if (lib.report) paintLibReport(lab, asking);
    else if (lib.reading) lab.append(el('p', '리포트를 읽고 있습니다.', 'ui-muted'));
    else if (asking && !lib.error && !lib.occupied && !lib.compare) lab.append(el('p', '구성을 고르고 "리포트 보기"를 누르세요. 푼 플랍이 25개를 채운 구성부터 볼 수 있습니다.', 'ui-muted'));
  }
  function paintLibReport(lab, asking) {
    const view = libraryReportView(state.lib.report);
    lab.append(card(view.title, listOf(view.lines), wide(fiTable(view.all.heads, view.all.rows)), listOf(view.values), ...(view.note ? [el('p', view.note, 'ui-caption')] : [])),
      card('질감별', wide(fiTable(view.groups.heads, view.groups.rows))));
    const rows = view.flops.rows.map(({ flop, cells }) => {
      const b = button('', () => controller.libFlop(flop));
      b.append(cards(flopCards(flop)));
      b.setAttribute('aria-label', `${flop} 플랍 보기`);
      b.dataset.labCell = `lib:${flop}`;
      b.disabled = !asking || state.lib.reading;
      return [b, ...cells];
    });
    lab.append(card('플랍마다', wide(fiTable(view.flops.heads, rows)), ...(view.flops.starred ? [el('p', view.flops.starNote ?? LIBRARY_STAR_KO, 'ui-caption')] : []), el('p', LIBRARY_WEIGHT_KO, 'ui-caption')));
  }
  function paintLibFlop(lab, asking) {
    const { flop, at, picked } = state.lib;
    const { config, nodes, board } = flop;
    const open = button('이 플랍을 스팟 풀이에서 열기', () => controller.libSpot(), 'ui-btn ui-btn--secondary');
    open.disabled = !asking;
    const head = el('div', null, 'lab-pre-where');
    head.append(cards(board), button('리포트로 돌아가기', () => controller.libFlop(null)), open);
    const places = el('div', null, 'lab-pf-nodes');
    places.setAttribute('role', 'group');
    places.setAttribute('aria-label', '플랍의 결정 자리');
    nodes.forEach((_node, i) => {
      const b = button(libraryPlace(nodes, i, config), () => controller.libView({ at: i, picked: null }));
      b.setAttribute('aria-pressed', String(i === at));
      b.dataset.labCell = `lib:at:${i}`;
      places.append(b);
    });
    lab.append(card(config.name, head, el('p', libraryFlopEnd(flop), 'ui-caption')), places);
    const node = nodes[at];
    const view = libraryNodeView(node, config);
    lab.append(card(libraryPlace(nodes, at, config), el('p', view.reached), ...(view.mix.length ? [listOf(view.mix.map(({ label, share }) => `${label} ${share}`), 'lab-pre-freq')] : []), ...(view.value ? [el('p', view.value)] : []), ...(view.note ? [el('p', view.note, 'ui-caption')] : [])));
    if (node.classes.length === 0) return;
    renderMatrix(lab, node, 'strategy', { picked, select: (cls) => controller.libView({ picked: cls === picked ? null : cls }), key: `lib:${at}` });
    const one = picked === null ? null : libraryClassView(node, picked, config);
    lab.append(one ? card(null, el('p', one.head), fiTable(['행동', '빈도', '값'], one.rows)) : el('p', '칸을 누르면 그 패의 빈도와 값을 봅니다.', 'ui-caption'));
  }

  // The bet-size setting a played decision is solved with: the form's, if the turn and the river have it (the flop has more).
  // (A played flop decision is solved with the flop tree the form names, if it names one, or the light one: the deeper trees of a
  // flop are refused for their size more often than not.)
  // (A hand come to from its tournament's analysis: with the setting the analysis solved that street with, as its record says, so that
  // the two say the same of a decision (#596) — until the user picks a setting or a street on the form, which is followed from then on.)
  const treesOn = (street) => (street === 'flop' ? state.presets.flopTrees : state.presets.trees) ?? {};
  function handTree(street) {
    const over = handedOver && handedOver.gameId === state.hand?.gameId && handedOver.handNo === state.hand.handNo ? handedOver.trees[street] : undefined;
    if (over !== undefined && Object.hasOwn(treesOn(street), over)) return over;
    if (street === 'flop' && !isFlopForm()) return 'light';
    return Object.hasOwn(treesOn(street), form.tree.value) ? form.tree.value : street === 'flop' ? 'light' : 'standard';
  }
  let handedOver = null;
  function handOver(gameId, handNo) {
    const trees = {};
    for (const { hand, street, kind, measured } of state.an.record?.analysis?.decisions ?? []) if (hand === handNo && kind === 'postflop' && typeof measured?.tree === 'string') trees[street] = measured.tree;
    // (The form keeps what the user has on it: it is of the spots made there.)
    handedOver = { gameId, handNo, trees };
  }
  for (const select of [form.tree, form.street]) select.addEventListener('change', () => { handedOver = null; });
  // What solving the flop spot on screen takes, the settings it is solved with, and the way to start.
  function paintFlop(on, asking) {
    flopBoxes.panel.hidden = !on;
    if (!on) { emptied(flopBoxes.estimate); return; }
    const { threads, memoryShare, estimate, estimating, error } = state.flop;
    flopForm.threads.value = threads === null ? '' : String(threads);
    flopForm.memory.value = memoryShare === null ? '' : String(memoryShare);
    for (const select of [flopForm.threads, flopForm.memory]) select.disabled = !asking || state.busy;
    const warn = 'ui-banner ui-banner--warn';
    const three = controller.threeOnScreen();
    flopBoxes.panel.setAttribute('aria-label', three ? '3인 풀이 시작' : '플랍 풀이 시작');
    const lines = estimate && three ? threeEstimateLines(estimate, three, { icm: tournament() }).map(({ kind, text }) => [text, { refused: warn, note: 'ui-caption' }[kind] ?? null])
      : estimate ? [...flopEstimateLines(estimate).map((line, k) => [line, k === 2 ? warn : null]),
      ...(estimate.perIterationMs == null ? [] : flopEstimateNotes({ icm: tournament() }).map((line) => [line, 'ui-caption']))]
      : estimating ? [['이 풀이에 드는 메모리와 시간을 계산하고 있습니다.', 'ui-muted']] : error ? [[labError(error.code, error), warn], [LAB_FLOP_ESTIMATE_AGAIN_KO, 'ui-muted']] : [];
    // (Written anew only when it says something else: it is read out as it changes, and the page is painted every second.)
    if (flopBoxes.estimate.textContent !== lines.map(([line]) => line).join('')) { emptied(flopBoxes.estimate); flopBoxes.estimate.append(...lines.map(([line, cls]) => el('p', line, cls))); }
    // Started already with these settings: it goes on by "more"; with others it is another solve, in place of this one.
    const { solve } = state;
    const there = Boolean(solve) && solve.state !== 'failed';
    const start = $('flop-solve');
    start.textContent = there ? '바꾼 설정으로 새로 풀기' : '풀기';
    start.hidden = there && (solve.state === 'unseen' || controller.flopAsStarted());
    start.disabled = !asking || state.busy || !controller.flopStartable();
    const again = $('flop-estimate-again');
    again.hidden = !asking || Boolean(estimate) || estimating || !error;
    again.disabled = state.busy;
  }

  // A played hand's flop decisions (#445 PR-D design 8.3): only while the gate lets them through, under the hand's own list.
  function paintFlopHand(asking) {
    const on = state.mode === 'mine' && Boolean(state.hand) && controller.viewsOn() && !state.locked && !state.veiled;
    flopHandBox.hidden = !on;
    emptied(flopHandBox);
    if (!on) return;
    const listed = state.flopHand;
    if (!listed || listed.gameId !== state.hand.gameId || listed.handNo !== state.hand.handNo) { flopHandBox.append(el('p', LAB_FLOP_ROW_WAIT_KO, 'ui-muted')); return; }
    flopHandBox.append(el('h2', `핸드 ${listed.handNo}의 플랍 결정`, 'ui-h3'));
    if (listed.error) {
      flopHandBox.append(el('p', labError(listed.error), 'ui-muted'));
      const again = button('다시 읽기', () => controller.relistFlop(), 'ui-btn ui-btn--ghost');
      again.disabled = state.busy || !asking;
      flopHandBox.append(again);
      return;
    }
    if (!listed.decisions.length) { flopHandBox.append(el('p', '이 핸드에는 플랍의 내 결정이 없습니다.', 'ui-muted')); return; }
    const list = el('ul', null, 'lab-decisions');
    for (const raw of listed.decisions) {
      const row = decisionRow(raw, state.hand.bigBlind);
      const item = el('li');
      const b = button(row.text, () => controller.pick(row.decisionId, handTree('flop'), 'flop'), 'ui-btn ui-btn--ghost');
      b.disabled = !row.eligible || state.busy || !asking;
      const origin = state.spot?.origin;
      if (origin && !origin.solved && origin.gameId === listed.gameId && origin.handNo === listed.handNo && origin.decisionId === row.decisionId) b.setAttribute('aria-current', 'true');
      item.append(b);
      if (row.reason) item.append(el('span', rowReason(row), 'ui-caption'));
      else if (state.hand.attempt === row.decisionId) item.append(el('span', '이 결정의 스팟을 만드는 중입니다.', 'ui-caption'));
      else if (state.hand.refusedAt === row.decisionId) item.append(el('span', reasonText(state.hand.refused), 'ui-caption'));
      list.append(item);
    }
    flopHandBox.append(list);
  }

  // A played hand's decisions that may be asked for with the ranges of a preflop solve of its game (#498 PR-C3): under the lists there were, by the same
  // rules. One without a solve says so, with the way to solve its game first.
  function paintSolvedHand(asking) {
    if (!solvedHandBox) return;
    const listed = state.solvedHand;
    const on = state.mode === 'mine' && Boolean(state.hand) && controller.solvedOn() && !state.locked && !state.veiled && Boolean(listed) && !listed.more;
    solvedHandBox.hidden = !on;
    emptied(solvedHandBox);
    if (!on) return;
    solvedHandBox.append(el('h2', `핸드 ${listed.handNo} · 프리플랍 풀이의 레인지로`, 'ui-h3'));
    if (listed.error) {
      solvedHandBox.append(el('p', labError(listed.error), 'ui-muted'));
      const again = button('다시 읽기', () => controller.relistSolved(), 'ui-btn ui-btn--ghost');
      again.disabled = state.busy || !asking;
      solvedHandBox.append(again);
      return;
    }
    if (!listed.decisions.length) { solvedHandBox.append(el('p', '이 핸드에는 플랍 이후의 내 결정이 없습니다.', 'ui-muted')); return; }
    const list = el('ul', null, 'lab-decisions');
    for (const raw of listed.decisions) {
      const row = decisionRow(raw, state.hand.bigBlind);
      const item = el('li');
      const b = button(row.text, () => controller.pickSolved(row.decisionId, handTree(raw.street), raw.street), 'ui-btn ui-btn--ghost');
      b.disabled = !row.eligible || state.busy || !asking;
      const origin = state.spot?.origin;
      if (origin?.solved && origin.gameId === listed.gameId && origin.handNo === listed.handNo && origin.decisionId === row.decisionId) b.setAttribute('aria-current', 'true');
      item.append(b);
      const refused = listed.refused?.decisionId === row.decisionId ? listed.refused : null;
      if (row.reason) item.append(el('span', row.reason, 'ui-caption'));
      else if (listed.attempt === row.decisionId) item.append(el('span', '이 결정의 스팟을 만드는 중입니다.', 'ui-caption'));
      else if (refused) {
        item.append(el('span', reasonText(refused.reason), 'ui-caption'));
        if (refused.body) { const first = button('이 판부터 풀기', () => controller.linkSolve(), 'ui-btn ui-btn--secondary'); first.disabled = state.busy || !asking; item.append(first); }
      }
      list.append(item);
    }
    solvedHandBox.append(list, el('p', LAB_CHIP_EV_KO, 'ui-caption'));
  }
  // Why the lab's own ranges cannot solve a decision, and that the list below can (#498 PR-C3).
  const rowReason = (row) => (row.reason && state.solvedHand?.decisions.some((other) => other.decisionId === row.decisionId && other.eligible) && !state.locked && !state.veiled ? `${row.reason} ${labFormat.LAB_SOLVED_LIST_KO}` : row.reason);
  // The sentences about where the ranges of `spot` come from (none: the page's own, which are of the chart).
  const rangeTexts = (spot) => {
    if (typeof labFormat.rangeSourceTexts === 'function') return labFormat.rangeSourceTexts(spot?.context ?? null, spot?.spec ?? null);
    return { solved: false, lines: spot ? spotLines(spot.spec, spot.context) : [], simplified: [], honesty: LAB_HONESTY_KO, caveat: LAB_RANGE_CAVEAT_KO, editedNote: LAB_EDITED_NOTE_KO, kept: null, help: null };
  };
  // The help items that speak of the chart say what is so of a solve's ranges while a spot of one is on screen; the page's own words come back after.
  const helpKept = new Map();
  function paintHelp(help) {
    for (const [id, [name, text]] of Object.entries(help ?? {})) {
      const node = $(id);
      if (!node || helpKept.has(id)) continue;
      helpKept.set(id, [...node.childNodes]);
      node.replaceChildren(el('strong', name), text);
    }
    if (help) return;
    for (const [id, nodes] of helpKept) $(id).replaceChildren(...nodes);
    helpKept.clear();
  }
  // What the form makes its spots from, when it is not the chart.
  let sourceDrawn = null;
  function paintSource() {
    if (!sourceBox) return;
    const { source } = state;
    // (Back at three players, what may be picked is of the street as it is now.)
    if (source !== sourceDrawn && formFilled) { sourceDrawn = source; syncForm(); if (isThreeForm()) fillTaken(); }
    sourceBox.hidden = !source;
    const shown = source && !state.locked && !state.veiled ? labFormat.solvedSourceLines(source) : source ? ['레인지: 프리플랍 풀이의 결과'] : [];
    emptied($('f-source-text'));
    $('f-source-text').append(...shown.map((line) => el('p', line, 'ui-caption')));
  }

  function paint(lab, status) {
    for (const mode of ['spot', 'trainer', 'mine', 'icm', 'pushfold', 'preflop', 'fieldIcm', 'analysis', 'library']) $(`tab-${mode}`).setAttribute('aria-pressed', String(state.mode === mode));
    const preMode = state.mode === 'preflop';
    const pfMode = state.mode === 'icm' || state.mode === 'pushfold';
    const fiMode = state.mode === 'fieldIcm';
    const anMode = state.mode === 'analysis';
    const libMode = state.mode === 'library';
    // (Offered by a service that says so in its health.)
    $('tab-analysis').hidden = !state.an.offered;
    $('tab-library').hidden = !state.lib.offered;
    $('fi-form').hidden = !fiMode || !state.presets?.fieldIcm;
    $('help-fi').hidden = !fiMode;
    $('fi-submit').disabled = state.icmUi.busy || controller.authLost() || state.veiled || state.locked;
    const pfOffered = Boolean(state.presets?.pushFold);
    $('spot-form').hidden = pfMode || fiMode || preMode || anMode || libMode || state.mode === 'mine' || !state.presets;
    // (The tab is offered only by a service that has it: linkReplayOnce.)
    $('pre-form').hidden = !preMode;
    $('help-pre').hidden = !preMode;
    // (What the help says of postflop solves is not said of the preflop tab: its values are counted from the starting stack. Nor of an
    // analysis: some of its decisions are of a push/fold game, and its losses are in prize money too.)
    // (Of a spot of three players the help is its own: the two players' says a distance from equilibrium, and of tabs that show none.)
    const three = controller.isThree();
    const threeHere = three && controller.onItsTab();
    for (const id of POSTFLOP_HELP) $(id).hidden = preMode || anMode || libMode || threeHere;
    for (const id of THREE_HELP) $(id).hidden = !threeHere;
    $('icm-form').hidden = state.mode !== 'icm' || !pfOffered;
    $('pf-form').hidden = state.mode !== 'pushfold' || !pfOffered;
    $('help-pf').hidden = !pfMode;
    // (While a spot of a preflop solve is on its tab, what the page says of ranges and records is what is so of it: #498 PR-C3.)
    const texts = rangeTexts(controller.onItsTab() && !three ? state.spot : null);
    paintHelp(preMode || anMode || libMode || pfMode || fiMode ? null : texts.help);
    paintSource();
    $('lab-honesty').textContent = pfMode ? PF_HONESTY_KO : fiMode ? FIELD_ICM_NOTE_KO : preMode ? PREFLOP_HONESTY_KO : anMode ? ANALYSIS_HONESTY_KO : libMode ? LIBRARY_HONESTY_KO
      : threeHere ? LAB_THREE_HONESTY_KO : state.solve?.exploit ? `${texts.honesty} ${LAB_BOT_HONESTY_KO}` : controller.heldLocks().length > 0 ? `${texts.honesty} ${LAB_LOCK_HONESTY_KO}` : texts.honesty;
    $('f-side-field').hidden = state.mode !== 'trainer';
    // After a refused authorization nothing more can be asked of the service from this page.
    const asking = !controller.authLost();
    syncSubmit();
    const said = [controller.refusal(), state.error, state.readError, state.progressError].filter(Boolean).map((code) => labError(code, state.refused ?? state.spotRefused));
    const words = [...new Set(said)];
    status.textContent = said.length ? words.join(' ') : state.starting ? '풀이를 시작합니다.' : state.notice;
    const reaches = controller.reachRefused() ? labError(state.spotRefused.code, state.spotRefused) : null;
    reachesSaid = words.includes(reaches) ? { text: words.join(' '), rest: words.filter((text) => text !== reaches).join(' ') } : null;
    $('lab-retry').hidden = !state.retryContent || state.busy || state.veiled;
    $('lab-retry-change').hidden = !state.retry || state.busy || !state.retry.valid();
    $('lab-retry-change').textContent = state.retry?.about === 'hand' ? '핸드 요청 다시 시도' : '스팟 만들기·풀이 시작 다시 시도';
    $('lab-lost').hidden = !state.lost;
    // The solve's progress.
    const solve = state.solve;
    // The solve is continued from the tab that shows its spot.
    const shown = controller.onItsTab() && !state.veiled;
    const unread = solve?.state === 'done' && (solve.iteration ?? 0) < 1;
    // A solve against a bot that stands between its phases has nothing to show yet (#487).
    const botWaits = solve?.state === 'done' && Boolean(solve.exploit) && solve.exploit.phase !== 'done';
    $('solve-panel').hidden = pfMode || fiMode || preMode || anMode || libMode || (!solve && !state.occupied);
    // The preflop solve's progress and its stop: metadata, painted through a cover and a lock.
    const preSolve = state.pre.solve;
    $('pre-line').textContent = preMode && preSolve ? preflopStateLine(preSolve) : '';
    $('pre-stop').hidden = !(preMode && PRE_LIVE.has(preSolve?.state));
    $('pre-submit').disabled = state.pre.starting || !asking || state.locked || state.veiled || PRE_LIVE.has(preSolve?.state);
    const flop = controller.isFlop();
    // (Of a flop solve nothing is known while it starts, after it failed, and until its status comes again.)
    const measured = !flop || solve?.state === 'running' || solve?.state === 'done';
    const stopping = Boolean(solve) && state.stopping === solve.solveId;
    $('solve-line').textContent = !solve ? '' : flop && state.locked && state.error !== 'STUDY_BUSY' && !stopping ? (three ? LAB_THREE_LOCKED_KO : LAB_FLOP_LOCKED_KO)
      : flop && !controller.flopTab() && !stopping ? (three ? LAB_THREE_ELSEWHERE_KO : controller.viewsOn() ? LAB_FLOP_ELSEWHERE_VIEWS_KO : LAB_FLOP_ELSEWHERE_KO) : flop && state.starting && !stopping ? solveLine({ state: 'starting' })
        : flop && state.stalled && !stopping ? LAB_FLOP_STALLED_KO : [botPhaseLine(solve), solveLine(solve, { stopping, untold: controller.forPrizes() })].filter(Boolean).join(' · ');
    $('solve-note').textContent = solve && measured ? (botWaits ? LAB_BOT_UNREAD_KO : unread ? LAB_NOTHING_SOLVED_KO : three ? LAB_THREE_GAIN_NOTE_KO : EXPLOITABILITY_NOTE_KO) : '';
    $('solve-stop').hidden = !(solve?.state === 'running' || solve?.state === 'starting' || solve?.runs);
    $('solve-stop').disabled = !asking || stopping;
    // (A solve against a bot that has ended has nothing to go on with.)
    $('solve-more').hidden = solve?.state !== 'done' || state.starting || !shown || solve.iteration >= maxIterationsOf(state.presets, boundsStreet(state.spot)) || solve.exploit?.phase === 'done';
    $('solve-more').disabled = state.busy || !asking;
    $('solve-recheck').hidden = !state.stalled || !asking;
    // The help says what this service does with trainer answers (an older service, still running, keeps none).
    const keeps = state.presets?.trainerLog === true;
    for (const [id, visibleHelp] of [['help-trainer-log', keeps], ['help-trainer-none', !keeps]]) { const node = doc.getElementById(id); if (node) node.hidden = !visibleHelp; }
    // (And what it solves a played tournament hand for.)
    for (const [id, visibleHelp] of [['help-value-chips', !state.handPrizes], ...['help-value-prizes', 'help-distance-prizes', 'help-gap-prizes', 'help-mine-prizes'].map((name) => [name, state.handPrizes]), ['help-mine-ante', state.handAnte]]) {
      const node = doc.getElementById(id);
      if (node) node.hidden = !visibleHelp;
    }
    const hushed = flop && (state.locked || state.veiled);
    paintOccupied(state.occupied, state.busy || !asking || hushed || (flop && !controller.flopStartable()), hushed);
    paintFlop(flop && shown && !state.locked, asking);
    paintAnForm(anMode, asking);
    paintLibForm(libMode, asking);
    // Played hand: its decisions.
    handBox.hidden = state.mode !== 'mine';
    emptied(handBox);
    if (state.mode === 'mine') {
      if (!state.hand) { if (asking) handBox.append(el('p', '플레이 기록의 핸드 화면에서 "솔버 연구실에서 보기"를 눌러 들어오면 그 핸드의 내 결정을 풀 수 있습니다.', 'ui-muted')); }
      else {
        handBox.append(el('h2', `핸드 ${state.hand.handNo}의 내 결정`, 'ui-h3'));
        const list = el('ul', null, 'lab-decisions');
        for (const raw of state.hand.decisions) {
          const row = decisionRow(raw, state.hand.bigBlind);
          const item = el('li');
          const b = button(row.text, () => controller.pick(row.decisionId, handTree(raw.street)), 'ui-btn ui-btn--ghost');
          b.disabled = !row.eligible || state.busy || !asking;
          // The current row is the one whose spot is on screen, not the one being tried.
          const origin = state.spot?.origin;
          if (origin && !origin.solved && origin.gameId === state.hand.gameId && origin.handNo === state.hand.handNo && origin.decisionId === row.decisionId) b.setAttribute('aria-current', 'true');
          item.append(b);
          if (row.reason) item.append(el('span', rowReason(row), 'ui-caption'));
          else if (state.hand.attempt === row.decisionId) item.append(el('span', '이 결정의 스팟을 만드는 중입니다.', 'ui-caption'));
          else if (state.hand.refusedAt === row.decisionId) item.append(el('span', reasonText(state.hand.refused), 'ui-caption'));
          list.append(item);
        }
        if (!state.hand.decisions.length) handBox.append(el('p', '이 핸드에는 플랍 이후의 내 결정이 없습니다.', 'ui-muted'));
        handBox.append(list, el('p', state.handPrizes ? LAB_HAND_PRIZES_KO : LAB_CHIP_EV_KO, 'ui-caption'));
      }
    }
    paintFlopHand(asking);
    paintSolvedHand(asking);
    // The content.
    emptied(lab);
    if (state.locked) {
      lab.append(el('p', labError(state.error ?? 'GRID_LOCKED'), 'ui-banner ui-banner--warn'));
      if (asking) lab.append(button('지금 다시 확인', () => controller.checkGate()));
      return;
    }
    if (state.veiled) {
      lab.append(el('p', !asking ? '내용을 보여도 되는지 확인할 수 없습니다. 학습실 링크를 다시 열어 주세요.'
        : state.gateUnknown ? '내용을 보여도 되는지 확인하지 못했습니다. 잠시 뒤 자동으로 다시 확인합니다.' : '내용을 보여도 되는지 학습 서비스에 확인하고 있습니다.', 'ui-muted'));
      if (asking) lab.append(button('지금 다시 확인', () => controller.checkGate()));
      return;
    }
    // The push/fold and ICM tabs draw their own content; nothing of the postflop spot is shown on them.
    if (pfMode) { paintPf(lab, asking); return; }
    if (preMode) { paintPre(lab, asking); return; }
    if (fiMode) { paintFieldIcm(lab, asking); return; }
    if (anMode) { paintAnalysis(lab, asking); return; }
    if (libMode) { paintLibrary(lab, asking); return; }
    // The trainer record's card: on the trainer tab of a service that keeps the record, with or without a spot.
    // (After a refused authorization no spot can be made and nothing can be asked: the notice above says what to do.)
    const records = state.mode === 'trainer' && state.presets?.trainerLog === true && asking;
    if (!state.spot) {
      if (asking) lab.append(el('p', '스팟을 만들면 여기에 풀이가 나옵니다.', 'ui-muted'));
      if (records) lab.append(historyCard());
      return;
    }
    // A played hand's spot is shown on its own tab, a preset spot on the other two.
    if (Boolean(state.spot.hero) !== (state.mode === 'mine')) {
      lab.append(el('p', state.spot.hero ? '지금 풀어 둔 것은 플레이한 핸드의 스팟입니다. "내 핸드" 탭에서 봅니다.' : state.hand ? '위에서 결정을 고르면 그 스팟을 풉니다. 지금 풀어 둔 프리셋 스팟은 "스팟 풀이"' + (three || (flop && !controller.viewsOn()) ? '' : '·"트레이너"') + ' 탭에 있습니다.' : '', 'ui-muted'));
      if (records) lab.append(historyCard());
      return;
    }
    // A played hand's spot is shown under the hand it came from.
    if (state.spot.hero) {
      const origin = state.spot.origin;
      const listed = state.hand && origin && origin.gameId === state.hand.gameId && origin.handNo === state.hand.handNo;
      if (!listed) { lab.append(el('p', state.hand ? `지금 풀어 둔 것은 다른 핸드(핸드 ${origin?.handNo ?? '?'})의 결정입니다. 위에서 이 핸드의 결정을 고르면 그 스팟을 풉니다.` : '', 'ui-muted')); return; }
    }
    // (A spot of three players is on the spot tab only: here it is said to be there, and nothing of it is shown.)
    if (three && !threeHere) {
      lab.append(el('p', LAB_THREE_NO_TRAINER_KO, 'ui-muted'));
      if (records) lab.append(historyCard());
      return;
    }
    const summary = el('div', null, 'lab-summary ui-card');
    const edited = Array.isArray(state.spot.context.edited) && state.spot.context.edited.some(Boolean);
    if (edited) summary.append(el('span', LAB_EDITED_BADGE_KO, 'ui-pill lab-edited'));
    summary.append(cards(state.spot.spec.board));
    // (The lines of a spot of three players say all of theirs themselves: whose ranges they are, the unit, the depth and the ante.)
    const ofSpot = rangeTexts(three ? null : state.spot);
    for (const line of three ? threeSpotLines(state.spot.spec, state.spot.context, state.presets.threeway?.trees, { sidePots: controller.threeSidePots() }) : ofSpot.lines) summary.append(el('p', line));
    if (ofSpot.simplified.length) {
      const simplified = el('ul', null, 'lab-pre-abstraction');
      for (const line of ofSpot.simplified) simplified.append(el('li', line));
      summary.append(el('p', '프리플랍 풀이의 단순화', 'ui-label'), simplified);
    }
    // (A tournament spot's values are in prize-equivalent big blinds; its ranges, and those of an ante or another depth, are not
    // fitted to it. What a played hand of a tournament was solved for is said at the head of the comparison, below.)
    if (tournament() && !three) summary.append(el('p', unitOnScreen() === ICM_UNIT_KO ? LAB_ICM_SPOT_KO : LAB_PRIZE_SPOT_KO, 'ui-caption'));
    if (!three && ofSpot.caveat && (tournament() || (!state.spot.hero && (state.spot.context.ante !== undefined || (Number.isFinite(state.spot.context.depth) && state.spot.context.depth !== 100))))) {
      summary.append(el('p', ofSpot.caveat, 'ui-caption'));
    }
    if (tournament() && Array.isArray(state.solve?.icm?.gainShares)) summary.append(el('p', LAB_EXPLOIT_SHARES_KO, 'ui-caption'));
    // About the solve, not the spot: said only while the solve on screen is this spot's.
    if (edited && state.solve?.spotId === state.spot.spotId) summary.append(el('p', ofSpot.editedNote, 'ui-caption'));
    // The bot it is solved against (#487), and what that found: content, read with the solution and shown with it.
    const bot = state.spot.exploit ?? null;
    if (bot) summary.append(el('p', `상대 봇: ${botLabel(bot.policyId)} · 봇 자리: ${state.spot.context.positions?.[bot.side] ?? (bot.side === 0 ? '먼저 행동하는 쪽' : '나중에 행동하는 쪽')}`));
    else if (edited && state.spot.form?.exploit) summary.append(el('p', LAB_BOT_SPOT_KO, 'ui-caption'));
    if (bot && state.botSummary && !state.veiled) {
      const found = el('div', null, 'lab-bot-summary');
      found.append(el('h2', '봇 공략 결과', 'ui-h3'));
      for (const line of botSummaryLines(state.botSummary)) found.append(el('p', line));
      summary.append(found);
    }
    // Locks set by hand, and an opponent's observed tendencies to set them by (#487 PR-C): of the solve on screen, while it is the spot's.
    if (!bot && !state.veiled && state.solve?.spotId === state.spot.spotId) renderLocks(summary);
    if (state.mode === 'spot' && !state.spot.hero && ['preset', 'solved'].includes(state.spot.context.origin) && state.presets?.edit && !controller.authLost()) summary.append(editorToggle());
    lab.append(summary);
    if (three) renderGains(lab);
    // (Nothing is asked on the flop.)
    if (flop && state.mode === 'trainer' && !controller.viewsOn()) {
      lab.append(el('p', LAB_FLOP_NO_TRAINER_KO, 'ui-muted'));
      if (records) lab.append(historyCard());
      return;
    }
    if (state.mode === 'trainer' && !state.spot.hero) {
      const question = state.question;
      // (A question that is gone went off the screen whole — a flop's —: why, and the way to the next one, stay.)
      if (!question && state.questionClosed) {
        const b = button('다음 문제', () => controller.deal(), 'ui-btn ui-btn--primary');
        b.dataset.lab = 'next';
        b.disabled = !asking;
        lab.append(el('p', labError(state.questionClosed), 'ui-banner ui-banner--warn'), b);
        if (records) lab.append(historyCard());
        return;
      }
      if (!question) {
        const waiting = botWaits ? LAB_BOT_UNREAD_KO : unread ? LAB_NOTHING_SOLVED_KO : state.stalled ? LAB_STALLED_KO : state.retryContent || state.readError ? '' : solve?.state === 'done' && !state.starting ? '문제를 준비하고 있습니다.' : '풀이가 끝나면 문제가 나옵니다.';
        if (waiting) lab.append(el('p', waiting, 'ui-muted'));
        if (records) lab.append(historyCard());
        return;
      }
      const who = state.spot.context.positions?.[question.side] ?? '';
      const card = el('div', null, 'lab-question ui-card');
      card.append(el('h2', `내 자리: ${who}`, 'ui-h3'));
      const table = el('p', null, 'lab-node-head');
      table.append(el('span', '보드 '), cards(question.node.board), el('span', ' · 내 패 '), cards(question.hand));
      card.append(table, el('p', question.history.length ? historyLine(question.history, state.spot.context.positions) : '첫 행동입니다.'),
        el('p', `팟 ${bb(question.node.pot)}BB${question.node.toCall > 0 ? ` · 콜 ${bb(question.node.toCall)}BB` : ''}`));
      const choices = el('div', null, 'lab-choices');
      question.node.actions.forEach((action, a) => {
        const b = button(actionLabel(action, question.node), () => controller.answer(a, question), 'ui-btn ui-btn--secondary');
        b.disabled = Boolean(state.feedback) || state.grading || Boolean(state.questionClosed) || !asking;
        choices.append(b);
      });
      card.append(choices);
      lab.append(card);
      // (After a refused authorization no next question can be asked for.)
      const next = () => { const b = button('다음 문제', () => controller.deal(), 'ui-btn ui-btn--primary'); b.dataset.lab = 'next'; b.disabled = !asking; return b; };
      if (state.questionClosed) lab.append(el('p', labError(state.questionClosed), 'ui-banner ui-banner--warn'), next());
      if (state.feedback) {
        renderGrade(lab, state.feedback, '고른 행동', { potValue: state.feedbackMore?.potValue ?? null });
        // The answered hand's equity at its node (design 3.2), once read; or why it was not computed.
        const worth = state.feedbackMore;
        if (worth?.equityRefused) lab.append(el('p', labError(worth.equityRefused.code, worth.equityRefused), 'ui-caption lab-hand-equity'));
        else if (worth && Object.hasOwn(worth, 'handEquity')) lab.append(el('p', handEquityLine(worth.handEquity), 'ui-caption lab-hand-equity'));
        // (Not read yet: on its way, or why not, with its own way to read it again.)
        else if (!worth && controller.viewsOn()) renderViewsWait(lab, state.question, { texts: HAND_WAIT_KO, again: () => controller.readHand(), mark: 'hand-again' });
        if (state.recorded === false) lab.append(el('p', LAB_NOT_RECORDED_KO, 'ui-banner ui-banner--warn lab-unrecorded'));
        const node = el('div', null, 'lab-node');
        renderNode(node, { ...state.feedback.node, detail: state.feedbackRows }, { navigate: false, picked: state.feedbackDetail,
          select: (cls) => controller.selectFeedback(cls), key: 'feedback' });
        // What happened to this answer, as the service said: kept, not kept (the banner above says so), not known (a
        // service that keeps a record and said neither), or a service that keeps nothing.
        // (Of ranges that are not the chart's nothing is kept, whatever the service keeps: #498 PR-C3.)
        const kept = ofSpot.kept ?? (state.recorded === true ? LAB_TRAINER_SAVED_KO : state.recorded === false ? LAB_WINDOW_ONLY_KO
          : state.presets?.trainerLog === true ? LAB_RECORD_UNCONFIRMED_KO : LAB_SESSION_ONLY_KO);
        lab.append(node, next(), el('p', sessionSummary(state.results), 'ui-caption'), el('p', `${LAB_SAMPLING_KO} ${kept}`, 'ui-caption'));
      }
      if (records) lab.append(historyCard());
      return;
    }
    // What a played hand of a tournament was solved for is said at the head of the comparison, above its values: by the spot itself
    // where the service said it with it (whatever list of the hand's flop decisions there is), otherwise that it was solved in chips.
    // While that is not known (the hand's flop list was refused), it is said that it may be.
    // (So it is while the list is asked for again, or not yet back: only a list of this hand that says it is a cash hand's
    // takes the notice off. A service without the lab's views lists no flop decisions and says nothing of it, as before.)
    const ofHand = Boolean(state.spot.hero) && state.flopHand?.gameId === state.spot.origin?.gameId && state.flopHand?.handNo === state.spot.origin?.handNo;
    const handKind = ofHand ? state.flopHand.tournament : null;
    const played = state.spot.hero && state.spot.context.prizes ? prizesLine(state.spot.context.prizes) : null;
    if (played) lab.append(el('p', played, 'ui-banner lab-hand-prizes'));
    else if (handKind === true) lab.append(el('p', LAB_MINE_CHIP_ONLY_KO, 'ui-banner lab-chip-only'));
    else if (state.spot.hero && controller.viewsOn() && handKind !== false) lab.append(el('p', LAB_MINE_CHIP_UNKNOWN_KO, 'ui-banner lab-chip-only'));
    if (state.spot.hero && playedAnte(state.spot.context)) lab.append(el('p', LAB_HAND_ANTE_KO, 'ui-banner lab-hand-ante'));
    const close = controller.accuracy();
    if (close) lab.append(el('p', accuracyLine(close), 'ui-caption lab-accuracy'));
    if (state.spot.hero && state.mineRefused) {
      const held = el('p', null, 'lab-node-head');
      held.append(el('span', '내 패 '), cards(state.spot.hero.hand));
      lab.append(held, el('p', labError(state.mineRefused.code, state.mineRefused), 'ui-banner ui-banner--warn'));
    }
    // A decision of the host's that is locked by hand is not compared (design 4.5): said so, above its node (c2).
    if (state.spot.hero && controller.heldAt(state.spot.hero.path)) {
      const held = el('p', null, 'lab-node-head');
      held.append(el('span', '내 패 '), cards(state.spot.hero.hand));
      lab.append(held, el('p', LAB_LOCK_UNGRADED_KO, 'ui-banner lab-lock-ungraded'));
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
    if (!state.node) {
      if (state.stalled) lab.append(el('p', LAB_STALLED_KO, 'ui-muted'));
      else if (flop && !solve && !state.starting && controller.flopStartable()) lab.append(el('p', LAB_FLOP_UNSOLVED_KO, 'ui-muted'));
      else if (botWaits) lab.append(el('p', LAB_BOT_UNREAD_KO, 'ui-muted'));
      else if (solve?.state === 'done' && !unread && !state.starting && !state.readError) lab.append(el('p', '풀이를 불러오고 있습니다.', 'ui-muted'));
      return;
    }
    const crumbs = el('nav', null, 'lab-crumbs');
    crumbs.setAttribute('aria-label', '행동 경로');
    crumbs.append(button('처음', () => controller.back(0), 'ui-btn ui-btn--quiet'));
    state.steps.forEach((step, k) => crumbs.append(el('span', '›', 'lab-crumb-sep'), button(step, () => controller.back(k + 1), 'ui-btn ui-btn--quiet')));
    const node = el('div', null, 'lab-node');
    renderNode(node, state.node, { navigate: true });
    lab.append(crumbs, node);
  }

  if (!entry.token) { $('lab-status').textContent = '접속 토큰이 없습니다. 학습실 링크를 다시 열어 주세요.'; return controller; }
  // The keepalive is the study service's own (it tells the service a page is open and carries no lab content); it
  // is not one of the lab's requests and does not wait in their queue.
  const stopHeartbeat = heartbeat({ api, visible: () => doc.visibilityState !== 'hidden' && !state.lost && !controller.refusing(), onError: (code) => controller.heard(code) });
  const gateTimer = every(() => { if (doc.visibilityState !== 'hidden') void controller.checkGate(); }, GATE_MS);
  stopping.push(() => stopHeartbeat(), () => stopEvery(gateTimer));
  doc.defaultView?.addEventListener('pagehide', () => controller.dispose(), { once: true });
  // Out of view the content is covered (#371); back in view after being hidden, it stays covered until a check made
  // since says "open" (one answered while it was out of view lifts nothing). A page opened out of view starts covered.
  doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'visible') void controller.resume(); else if (doc.visibilityState === 'hidden') controller.hide(); });
  if (doc.visibilityState === 'hidden') controller.hide();
  // A page brought back from the back/forward cache has a controller that was closed and content nobody has checked
  // since: it starts over (as the play record page does).
  doc.defaultView?.addEventListener('pageshow', (event) => { if (event.persisted) location.reload(); });
  // Once the presets are in: the played hand of the link opened, or the page painted (the paint fills the form and puts
  // up the replay links).
  void controller.start().then(() => {
    if (left || !state.presets) return;
    if (entry.game && entry.hand && state.presets.replay) void controller.openHand(entry.game, entry.hand);
    // (The tournament a link of the play record names: chosen on its tab. Nothing is read of it, and nothing started.)
    else if (entry.analysis && state.an.offered) { controller.anChoose(entry.analysis); void controller.setMode('analysis'); }
    else controller.repaint();
  });
  return controller;
}

if (typeof document !== 'undefined') mountLab();
