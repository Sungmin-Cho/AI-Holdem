import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gameEpochOf, projectTrainingSummary } from '../publish-contract.js';
import { startServer } from '../server/server.js';
import {
  annotationFlushAtFinalization,
  annotationHoldCheck,
  annotationHoldFor,
  annotationRowsOwed,
  relaySavedRowProves,
  relaySavedTraining,
  trainingFinalSteps,
} from '../tools/game-loop.js';
import { annotationExactSegments, createTrainingControl } from '../tools/training-control.js';
import * as pipeline from '../tools/training-pipeline.js';
import { evaluationIdOf } from '../training/contracts.js';
import { writeSecurityFixtures } from './helpers/security-fixtures.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { q3Evaluation, readJson } from './helpers/q3-fixtures.js';

// #478: the loop must not send an annotation ahead of the machine row it annotates (the relay refuses
// it as ANNOTATION_ORPHAN, a refusal that is not retirable and wedges every later publish). The loop
// holds its annotation flush while a row is owed here and the relay's saved state does not prove the
// relay keeps it. "Owed" is the machine flush's own definition (training-pipeline unpublishedEnvelope):
// the row is not published, is still queued for the machine flush and has the summary that flush would
// send. A row that flush can never send must not hold an annotation back, or the hold would never end.
// Whether the relay keeps the row is asked of the relay's own saved state (ui-snapshot.json) and proven
// by the rule a reloading relay applies to what it saved: a row the loop still owes but the relay took —
// a publisher that died after the relay answered, a local mark that failed — is no reason to wait; a row
// the file lists but a reloading relay would drop (a digest of an older rule, a duplicate, an invalid row)
// is no proof.
const EPOCH = gameEpochOf('tok');
const OWNER = 'owner-478';

const item = (evaluationId, over = {}) => ({
  evaluationId, handNo: 1, status: 'evaluated', summary: { evaluationId }, ...over,
});
const note = (over = {}) => ({ explanation: { status: 'unavailable', valueSha256: 'a'.repeat(64), published: false, ...over } });

function authority({ items = [], queue = {}, annotations = {} } = {}) {
  return {
    items: Object.fromEntries(items.map((row) => [row.evaluationId, row])),
    publishQueue: Object.fromEntries(queue === 'all' ? items.map((row) => [row.evaluationId, { evaluationId: row.evaluationId }]) : Object.entries(queue)),
    annotationQueue: annotations,
  };
}

test('#478 an annotation whose own machine row is still owed is owed a row', () => {
  const auth = authority({ items: [item('e1')], queue: 'all', annotations: { e1: note() } });
  assert.deepEqual(annotationRowsOwed(auth), ['e1']);
});

test('#478 an annotation whose machine row is already published is not held', () => {
  const auth = authority({ items: [item('e1', { status: 'published' })], queue: {}, annotations: { e1: note() } });
  assert.deepEqual(annotationRowsOwed(auth), []);
  // The queue entry alone does not make a published row owed: status is the first word.
  const stale = authority({ items: [item('e1', { status: 'published' })], queue: 'all', annotations: { e1: note() } });
  assert.deepEqual(annotationRowsOwed(stale), []);
});

test('#478 only the exact status "published" ends a row being owed: the machine flush compares the status whole', () => {
  // unpublishedEnvelope keeps every item whose status is not exactly 'published' (item.status !== 'published'). The writers
  // put only 'evaluated' or 'published' there, but the authority reader takes any value, and an annotation that was sealed
  // earlier stays queued whatever the item's status says now. The machine flush would publish such a row, so the annotation
  // waits for it — whatever the word begins with, contains, goes on to, or is made of once it is cut at a character, lowered,
  // trimmed or turned into a string.
  const ask = (status) => annotationRowsOwed(authority({ items: [item('e1', { status })], queue: 'all', annotations: { e1: note() } }));
  assert.deepEqual(ask('published'), []);
  assert.deepEqual(ask('evaluated'), ['e1']);
  for (const status of ['published@pending', 'published:pending', 'unpublished', 'publishedX', 'Published', ' published', 'published ',
    'pub', '', undefined, null, 1, true, {}, ['published']]) {
    assert.deepEqual(ask(status), ['e1'], `status ${JSON.stringify(status) ?? String(status)}`);
  }
});

test('#478 a row the machine flush no longer owes (no queue entry, e.g. applied by a migrated attempt) does not hold', () => {
  const auth = authority({ items: [item('e1')], queue: {}, annotations: { e1: note() } });
  assert.deepEqual(annotationRowsOwed(auth), []);
});

test('#478 a row without the summary the machine flush would send does not hold', () => {
  const auth = authority({ items: [item('e1', { summary: undefined })], queue: 'all', annotations: { e1: note() } });
  assert.deepEqual(annotationRowsOwed(auth), []);
  const empty = authority({ items: [item('e1', { summary: null })], queue: 'all', annotations: { e1: note() } });
  assert.deepEqual(annotationRowsOwed(empty), []);
});

test('#478 an annotation already marked published does not hold, one still to send does', () => {
  const sent = authority({ items: [item('e1')], queue: 'all', annotations: { e1: note({ published: true }) } });
  assert.deepEqual(annotationRowsOwed(sent), []);
  const mixed = authority({
    items: [item('e1')],
    queue: 'all',
    annotations: { e1: { ...note({ published: true }), exploit: { status: 'unavailable', valueSha256: 'b'.repeat(64), published: false } } },
  });
  assert.deepEqual(annotationRowsOwed(mixed), ['e1']);
});

test('#478 a queued field that carries no published mark is still to send', () => {
  // The queue entry the envelope builder and the publisher accept without the mark (publish-rejection-recovery): nothing
  // marked it, so nothing sent it. Only `true` is a send.
  const field = { status: 'unavailable', valueSha256: 'a'.repeat(64) };
  const ask = (explanation) => annotationRowsOwed(authority({ items: [item('e1')], queue: 'all', annotations: { e1: { explanation } } }));
  assert.deepEqual(ask(field), ['e1']);
  assert.deepEqual(ask({ ...field, published: undefined }), ['e1']);
  assert.deepEqual(ask(null), ['e1'], 'nor was an entry that is no record at all');
  assert.deepEqual(ask({ ...field, published: true }), []);
});

test('#478 items are named once, and only the owed ones', () => {
  const auth = authority({
    items: [item('e1'), item('e2'), item('e3', { status: 'published' })],
    queue: { e1: {}, e2: {} },
    annotations: {
      e1: { ...note(), exploit: { status: 'unavailable', valueSha256: 'c'.repeat(64), published: false } },
      e2: note(),
      e3: note(),
    },
  });
  assert.deepEqual(annotationRowsOwed(auth), ['e1', 'e2']);
});

test('#478 an owed row nobody annotated yet does not hold anything', () => {
  const auth = authority({ items: [item('e1'), item('e2')], queue: 'all', annotations: { e2: note() } });
  // e1 is owed but has no queued annotation; e2 has one and is owed too.
  assert.deepEqual(annotationRowsOwed(auth), ['e2']);
  const none = authority({ items: [item('e1')], queue: 'all', annotations: {} });
  assert.deepEqual(annotationRowsOwed(none), []);
});

test('#478 an annotation of an item the authority does not hold is not counted (the body builder skips it too)', () => {
  const auth = authority({ items: [item('e1', { status: 'published' })], queue: {}, annotations: { ghost: note(), e1: note() } });
  assert.deepEqual(annotationRowsOwed(auth), []);
});

test('#478 an authority that is absent or has missing parts holds nothing and does not throw', () => {
  for (const value of [null, undefined, 0, 'x', [], {}, { annotationQueue: null }, { annotationQueue: { e1: null }, items: {} },
    { annotationQueue: { e1: note() } }, { annotationQueue: { e1: note() }, items: { e1: item('e1') } },
    { annotationQueue: { e1: null }, items: { e1: item('e1') }, publishQueue: { e1: {} } }]) {
    assert.deepEqual(annotationRowsOwed(value), [], JSON.stringify(value));
  }
});

// What the relay holds, read from its own saved state (the file it writes before it answers a publish).
function snapshotFile(t, content) {
  const dir = createOwnedTempDir('holdem-478-snapshot');
  const file = path.join(dir, 'ui-snapshot.json');
  if (content !== undefined) fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

test('#478 the relay\'s saved rows are the training list of its saved state, as saved', (t) => {
  const rows = [{ evaluationId: 'e1', handNo: 1 }, { evaluationId: 'e2', handNo: 2 }];
  assert.deepEqual(relaySavedTraining(snapshotFile(t, { revision: 3, training: rows, trainingAnnotations: { e1: {} } })), rows);
});

test('#478 a relay that has saved nothing yet lists no row, and a saved state without a usable list lists none either', (t) => {
  assert.deepEqual(relaySavedTraining(snapshotFile(t)), [], 'no file: the relay has not saved a state');
  for (const content of [{}, { training: null }, { training: 'e1' }, { training: {} }]) {
    assert.deepEqual(relaySavedTraining(snapshotFile(t, content)), [], JSON.stringify(content));
  }
});

test('#478 a saved state that cannot be read is an error, not an empty list', (t) => {
  assert.throws(() => relaySavedTraining(snapshotFile(t, '{"training": [')), { code: 'BAD_UI_SNAPSHOT' });
  const dir = createOwnedTempDir('holdem-478-snapshot');
  assert.throws(() => relaySavedTraining(dir), { code: 'BAD_UI_SNAPSHOT' }, 'a directory where the file should be');
});

// An item the authority owes, and the row the relay keeps for it: the summary the machine flush sends, as the
// relay's own projection stores it. Their digests are the one the annotation will carry.
const owedItem = (n, over = {}, decision = 'preflop', parts = {}) => {
  const summary = projectTrainingSummary({
    evaluationId: evaluationIdOf({
      gameEpoch: EPOCH, decisionId: `d-1-${decision}-${n}`, providerId: 'local-preflop-baseline', providerVersion: '1.0.0', ...parts,
    }),
    handNo: n,
    status: 'supported',
  });
  return { evaluationId: summary.evaluationId, handNo: n, status: 'evaluated', summary, payloadSha256: summary.payloadSha256, ...over };
};
const savedRow = (owedRow, over = {}) => ({ ...owedRow.summary, ...over });
const A = owedItem(1);
const B = owedItem(2);
const annotated = (...rows) => Object.fromEntries(rows.map((row) => [row.evaluationId, note()]));
const owedAuthority = (...rows) => authority({ items: rows, queue: 'all', annotations: annotated(...rows) });

// What proves that the relay keeps a machine row. A row the file lists is not enough: a relay that reloads keeps
// only the rows that pass its own rule, and does not rewrite the file until its next commit.
test('#478 a saved row proves the relay keeps the item\'s row: the only row of the id, with the item\'s digest, projecting to it', () => {
  assert.equal(relaySavedRowProves([savedRow(A)], A), true);
  assert.equal(relaySavedRowProves([savedRow(B), savedRow(A)], A), true, 'rows of other items beside it do not matter');
  assert.equal(relaySavedRowProves([savedRow(B), savedRow(A)], B), true);
});

test('#478 no saved row of the id is no proof', () => {
  assert.equal(relaySavedRowProves([], A), false);
  assert.equal(relaySavedRowProves([savedRow(B)], A), false);
  assert.equal(relaySavedRowProves([null, 7, {}, { evaluationId: 5 }], A), false, 'rows that are not rows of an item are not read');
});

test('#478 the proof reads a row by its id: the other decision of the same hand is not the item\'s row, and does not spoil it', () => {
  // A hand can have more than one evaluated decision: their rows share the hand number and differ in the id.
  const flop = owedItem(A.handNo, {}, 'flop');
  assert.notEqual(flop.evaluationId, A.evaluationId);
  assert.equal(flop.handNo, A.handNo);
  assert.equal(relaySavedRowProves([savedRow(A), savedRow(flop)], A), true, 'the other decision\'s row does not make the id ambiguous');
  assert.equal(relaySavedRowProves([savedRow(A), savedRow(flop)], flop), true);
  assert.equal(relaySavedRowProves([savedRow(flop)], A), false, 'a row of the same hand is not the item\'s row');
});

test('#478 the proof reads a row by the whole id: a row that differs only in the game, the provider or its version is another item\'s row', () => {
  // The id is `<game>:<decision>:<provider>@<version>` and the relay keeps one row per id: the rows of one decision under two
  // versions of its provider (the provider moved on in the middle of a game) are two rows, each the proof of its own item.
  const sameDecision = (parts) => owedItem(A.handNo, {}, 'preflop', parts);
  const variants = {
    'the provider\'s version': sameDecision({ providerVersion: '1.0.1' }),
    'a version of more digits': sameDecision({ providerVersion: '1.0.10' }),
    // The item's id is the front of this one (the contract grammar ends an id with three numbers, and the last may grow a digit):
    // a row is the item's row only if the whole id is the same, not if one id begins the other.
    'a version that goes on from the item\'s own, so that the item\'s id begins this one': sameDecision({ providerVersion: '1.0.01' }),
    'the provider': sameDecision({ providerId: 'local-postflop-baseline' }),
    'the game': sameDecision({ gameEpoch: gameEpochOf('another-token') }),
  };
  for (const [differsIn, variant] of Object.entries(variants)) {
    assert.notEqual(variant.evaluationId, A.evaluationId, differsIn);
    assert.equal(variant.handNo, A.handNo, differsIn);
    assert.equal(relaySavedRowProves([savedRow(A), savedRow(variant)], A), true, `a row that differs in ${differsIn} does not make the id ambiguous`);
    assert.equal(relaySavedRowProves([savedRow(A), savedRow(variant)], variant), true, `and proves its own item: ${differsIn}`);
    assert.equal(relaySavedRowProves([savedRow(variant)], A), false, `it is not the item's row: ${differsIn}`);
    assert.equal(relaySavedRowProves([savedRow(A)], variant), false, `nor is the item's row the variant's: ${differsIn}`);
  }
});

test('#478 a row listed twice is no proof: a reloading relay drops both', () => {
  assert.equal(relaySavedRowProves([savedRow(A), savedRow(A)], A), false);
  assert.equal(relaySavedRowProves([savedRow(A), savedRow(B), savedRow(A)], A), false);
});

test('#478 a row listed any number of times but once is no proof: ten or twenty-one listings are as little proof as two', () => {
  // The count is compared as a number, not as the digits it is written with (a count that begins with a 1, or has one in it).
  for (const times of [2, 3, 9, 10, 11, 12, 19, 21, 31]) {
    assert.equal(relaySavedRowProves(Array.from({ length: times }, () => savedRow(A)), A), false, `${times} listings of one row`);
  }
});

test('#478 a row listed twice under two digests is no proof either: a reloading relay drops every row of an id it finds twice', () => {
  const stale = savedRow(A, { payloadSha256: 'f'.repeat(64) });
  assert.equal(relaySavedRowProves([savedRow(A), stale], A), false, 'the current row first');
  assert.equal(relaySavedRowProves([stale, savedRow(A)], A), false, 'the current row last');
  assert.equal(relaySavedRowProves([savedRow(A), savedRow(B), stale], A), false, 'with another item\'s row between');
  assert.equal(relaySavedRowProves([savedRow(B), stale], B), true, 'a stale row of another item is that item\'s business');
});

test('#478 a row saved under another digest is no proof: a digest of an older rule or another summary (a reloading relay drops it without provenance)', () => {
  assert.equal(relaySavedRowProves([savedRow(A, { payloadSha256: 'f'.repeat(64) })], A), false, 'the fields are the item\'s, the stored digest is not');
  assert.equal(relaySavedRowProves([savedRow(A)], { ...A, payloadSha256: 'f'.repeat(64) }), false, 'the row is intact, the authority\'s digest moved on');
  assert.equal(relaySavedRowProves([savedRow(A, { payloadSha256: undefined })], A), false);
});

test('#478 the digests are compared as a whole: a stored digest that begins with, ends with or goes on from the item\'s is no proof', () => {
  const D = A.payloadSha256;
  // The row's fields are the item's and the digest it stores holds the item's digest, with something around it.
  for (const [what, stored] of Object.entries({
    'something after it': `${D}x`,
    'something before it': `x${D}`,
    'a mark and something after it': `${D}@x`,
    'a colon and something after it': `${D}:x`,
  })) {
    assert.equal(relaySavedRowProves([savedRow(A, { payloadSha256: stored })], A), false, `the stored digest is the item's with ${what}`);
  }
  // The other way round: the digest the item holds is a part of what the row's fields project to, or goes on from it, and the
  // row stores the same, so that the two stored digests agree and only the projection tells them from the row's own.
  for (const [what, held] of Object.entries({
    'the front of it': D.slice(0, 10),
    'a middle part of it': D.slice(20, 30),
    'all of it with a mark and something after it': `${D}@x`,
    'all of it with a colon and something after it': `${D}:x`,
  })) {
    assert.equal(relaySavedRowProves([savedRow(A, { payloadSha256: held })], { ...A, payloadSha256: held }), false, `the digest the item holds is ${what}`);
  }
});

test('#478 a row whose fields no longer project to its digest is no proof, and neither is one that cannot be projected', () => {
  assert.equal(relaySavedRowProves([savedRow(A, { handNo: 99 })], A), false, 'the stored digest is the item\'s, the fields are not what it was taken over');
  assert.equal(relaySavedRowProves([savedRow(A, { handNo: 1.5 })], A), false, 'a field the projection refuses');
});

// The check the annotation flush asks before it builds each envelope. It wraps the rows owed above with
// the three things they cannot know: whether the relay already keeps a row (it is then no reason to wait),
// an authority or a saved relay state that cannot be read now (nothing may go that cannot be judged), and
// the passing of time (the answer is never remembered).
const owed = () => owedAuthority(A);
const settled = () => authority({ items: [{ ...A, status: 'published' }], queue: {}, annotations: annotated(A) });
const judge = ({ auth = owed(), unreadable = false, saved = [], loadRelayRows, attempt = false } = {}) => (options) => annotationHoldCheck({
  loadRelayRows: loadRelayRows ?? (() => saved),
  attemptRecorded: () => attempt,
})({ auth, unreadable }, options);
// The reason and the count, as the loop logs them; `judge` says which items too.
const check = (given) => (options) => {
  const answer = judge(given)(options);
  return answer && { reason: answer.reason, rows: answer.rows };
};
const BUSY = () => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); };

test('#478 the check holds while an annotation awaits a row the relay does not keep, and names how many', () => {
  assert.deepEqual(check()(), { reason: 'MACHINE_ROW_UNPUBLISHED', rows: 1 });
  assert.deepEqual(check({ auth: owedAuthority(A, B) })(), { reason: 'MACHINE_ROW_UNPUBLISHED', rows: 2 });
  assert.deepEqual(check({ saved: [savedRow(owedItem(9))] })(), { reason: 'MACHINE_ROW_UNPUBLISHED', rows: 1 }, 'a row of another item does not count');
});

test('#478 the check lets the flush go when nothing awaits a machine row', () => {
  assert.equal(check({ auth: settled(), saved: [savedRow(A)] })(), null);
  assert.equal(check({ auth: null })(), null, 'no authority yet: nothing to hold for');
  assert.equal(check({ auth: authority({ items: [A], queue: 'all', annotations: {} }) })(), null, 'an owed row nobody annotated');
});

test('#478 a row the relay\'s saved state proves is no reason to wait, however it came to be owed here', () => {
  assert.equal(check({ saved: [savedRow(A)] })(), null, 'owed here, kept there: the relay would take the annotation');
  assert.deepEqual(check({ auth: owedAuthority(A, B), saved: [savedRow(A)] })(), { reason: 'MACHINE_ROW_UNPUBLISHED', rows: 1 }, 'only the row it lacks holds the flush');
  assert.equal(check({ auth: owedAuthority(A, B), saved: [savedRow(A), savedRow(B)] })(), null);
});

test('#478 every owed row is judged, wherever it stands in the queue', () => {
  const C = owedItem(3);
  const three = owedAuthority(A, B, C);
  const hold = (rows) => ({ reason: 'MACHINE_ROW_UNPUBLISHED', rows });
  assert.deepEqual(check({ auth: three, saved: [savedRow(A), savedRow(B)] })(), hold(1), 'the last one is the row the relay lacks');
  assert.deepEqual(check({ auth: three, saved: [savedRow(B), savedRow(C)] })(), hold(1), 'the first');
  assert.deepEqual(check({ auth: three, saved: [savedRow(A), savedRow(C)] })(), hold(1), 'the middle one');
  assert.deepEqual(check({ auth: three, saved: [savedRow(A)] })(), hold(2));
  assert.deepEqual(check({ auth: three })(), hold(3));
  assert.equal(check({ auth: three, saved: [savedRow(A), savedRow(B), savedRow(C)] })(), null);
});

test('#478 ten owed rows or more hold the flush as one does, and are counted', () => {
  // The number of rows owed is compared with none as a number: ten, twenty and thirty have a 0 among their digits.
  for (const n of [9, 10, 11, 20, 30]) {
    const many = Array.from({ length: n }, (_, index) => owedItem(index + 1));
    assert.deepEqual(check({ auth: owedAuthority(...many) })(), { reason: 'MACHINE_ROW_UNPUBLISHED', rows: n }, `${n} rows owed, the relay keeps none`);
    assert.equal(check({ auth: owedAuthority(...many), saved: many.map((row) => savedRow(row)) })(), null, `${n} rows owed, the relay keeps them all`);
  }
});

test('#478 a row the saved state lists without proving it holds the flush: the relay may not keep it', () => {
  const hold = { reason: 'MACHINE_ROW_UNPUBLISHED', rows: 1 };
  assert.deepEqual(check({ saved: [savedRow(A, { payloadSha256: 'f'.repeat(64) })] })(), hold, 'listed under an older digest (legacy, dropped at reload)');
  assert.deepEqual(check({ saved: [savedRow(A), savedRow(A)] })(), hold, 'listed twice');
  assert.deepEqual(check({ saved: [savedRow(A), savedRow(A, { payloadSha256: 'f'.repeat(64) })] })(), hold, 'listed twice under two digests');
  assert.deepEqual(check({ saved: [savedRow(A, { handNo: 99 })] })(), hold, 'listed with fields that do not project to its digest');
});

test('#478 the check judges a row against the digest the authority holds for the item: the one its annotation will carry', () => {
  // The envelope carries the item's own digest and the relay refuses an annotation whose digest is not its row's. A saved row
  // that is intact (its summary projects to the digest it stores) but is not the item's digest is no row for that annotation,
  // although the item's own summary still matches it — so what is judged is the item, not the summary inside it.
  const moved = { ...A, payloadSha256: 'f'.repeat(64) };
  assert.equal(moved.summary.payloadSha256, savedRow(A).payloadSha256, 'the summary the item holds is the saved row\'s');
  assert.deepEqual(check({ auth: owedAuthority(moved), saved: [savedRow(A)] })(), { reason: 'MACHINE_ROW_UNPUBLISHED', rows: 1 });
  assert.equal(check({ auth: owedAuthority(A), saved: [savedRow(A)] })(), null, 'the same saved row proves the item whose digest it is');
});

test('#478 the relay\'s state is read only when an annotation is to be sent', () => {
  let reads = 0;
  const watched = (given) => check({ loadRelayRows: () => { reads += 1; return []; }, ...given });
  const sent = authority({ items: [A], queue: 'all', annotations: { [A.evaluationId]: note({ published: true }) } });
  for (const auth of [null, sent, authority({ items: [A], queue: 'all', annotations: {} }), authority({ annotations: { ghost: note() } })]) {
    assert.equal(watched({ auth })(), null);
  }
  assert.equal(reads, 0, 'the usual pass reads nothing more than before');
  assert.equal(watched({ auth: null, unreadable: true })()?.reason, 'AUTHORITY_UNREADABLE');
  assert.equal(reads, 0, 'and an authority that cannot be read is judged before the relay is asked');
  assert.equal(watched({ auth: owed() })()?.reason, 'MACHINE_ROW_UNPUBLISHED');
  assert.equal(reads, 1);
});

test('#478 an authority that cannot be read holds the flush instead of letting it send blind', () => {
  assert.deepEqual(judge({ auth: null, unreadable: true })(), { reason: 'AUTHORITY_UNREADABLE', rows: 0, items: null });
});

test('#478 #504 a relay state that cannot be read holds the whole flush, whether a row is owed or not: the row may be missing there', () => {
  const whole = { reason: 'RELAY_STATE_UNREADABLE', rows: 0, items: null };
  assert.deepEqual(judge({ loadRelayRows: BUSY })(), whole);
  assert.deepEqual(judge({ auth: settled(), loadRelayRows: BUSY })(), whole);
});

// #504: what stays behind is named, item by item.
const published = (row) => ({ ...row, status: 'published' });
const mixed = (...rows) => authority({
  items: rows,
  queue: Object.fromEntries(rows.filter((row) => row.status !== 'published').map((row) => [row.evaluationId, {}])),
  annotations: annotated(...rows),
});

test('#504 a stuck row holds its own annotation, not the annotation of a row the relay keeps', () => {
  const auth = mixed(published(A), B);
  assert.deepEqual(judge({ auth, saved: [savedRow(A)] })(), { reason: 'MACHINE_ROW_UNPUBLISHED', rows: 1, items: [B.evaluationId] });
  assert.equal(judge({ auth, saved: [savedRow(A), savedRow(B)] })(), null);
});

test('#504 past a stuck row only a proven row\'s annotation goes: a listed row a reloaded relay dropped would earn a refusal that blocks the stuck row too', () => {
  const auth = mixed(published(A), B);
  const both = { reason: 'MACHINE_ROW_UNPUBLISHED', rows: 2, items: [A.evaluationId, B.evaluationId] };
  assert.deepEqual(judge({ auth, saved: [savedRow(A), savedRow(A)] })(), both, 'listed twice');
  assert.deepEqual(judge({ auth, saved: [savedRow(A, { payloadSha256: 'f'.repeat(64) })] })(), both, 'listed under an older digest');
  assert.deepEqual(judge({ auth })(), both, 'not listed');
});

test('#504 with no row stuck, a published row that is listed holds nothing, whatever digest it is listed under', () => {
  // A relay that reloads an older digest with its provenance keeps the row and takes its annotation, as it always has.
  const auth = mixed(published(A), published(B));
  assert.equal(judge({ auth, saved: [savedRow(A, { payloadSha256: 'f'.repeat(64) }), savedRow(B)] })(), null);
});

test('#504 a row published here that the relay does not list holds its own annotation alone', () => {
  const auth = mixed(published(A), published(B));
  assert.deepEqual(judge({ auth, saved: [savedRow(B)] })(), { reason: 'RELAY_ROW_ABSENT', rows: 1, items: [A.evaluationId] });
  assert.deepEqual(judge({ auth })(), { reason: 'RELAY_ROW_ABSENT', rows: 2, items: [A.evaluationId, B.evaluationId] });
  assert.deepEqual(judge({ auth, saved: [savedRow(B)], attempt: true })({ rowsFirst: true }).items, [A.evaluationId],
    'no machine flush sends such a row, so nothing waits for one');
});

test('#504 while an attempt is recorded, or a machine flush is still to run, a stuck row holds everything', () => {
  const auth = mixed(published(A), B);
  const whole = { reason: 'MACHINE_ROW_UNPUBLISHED', rows: 2, items: null };
  assert.deepEqual(judge({ auth, saved: [savedRow(A)], attempt: true })(), whole);
  assert.deepEqual(judge({ auth, saved: [savedRow(A)] })({ rowsFirst: true }), whole);
  assert.equal(judge({ auth, saved: [savedRow(A), savedRow(B)], attempt: true })({ rowsFirst: true }), null, 'no row stuck, nothing held');
});

// The loop hands the check to the pipeline as `hold`. These two tests pin what that relies on, with
// the pipeline's own flush functions on a real authority and a fake publisher (no relay, no children):
// the flush asks before it builds each envelope, and only after the flushes ahead of it have finished.
const SAFE_EXPLANATION = 'BTN에서 AJo는 레이즈가 주력이고 폴드는 낮은 빈도입니다.';

async function twoRows(t, prefix) {
  const dir = createOwnedTempDir(prefix);
  writeSecurityFixtures(dir, { gameOver: true });
  const tc = createTrainingControl();
  const first = q3Evaluation(EPOCH, 'd-1-preflop-0');
  const second = q3Evaluation(EPOCH, 'd-1-preflop-1');
  await tc.acceptEvaluations(dir, { gameEpoch: EPOCH, owner: OWNER, handNo: 1, evaluations: [first, second] });
  return { dir, tc, first, second };
}

// Seals an annotation from inside a synchronous callback, as another process would: in a process of its own.
function sealSync(dir, evaluationId) {
  const control = new URL('../tools/training-control.js', import.meta.url).href;
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { createTrainingControl } = await import(${JSON.stringify(control)});
    const sealed = await createTrainingControl().sealAnnotation(${JSON.stringify(dir)}, ${JSON.stringify(evaluationId)}, 'explanation', ${JSON.stringify(SAFE_EXPLANATION)});
    if (sealed.ok !== true) process.exit(3);
  `], { stdio: 'inherit' });
}

const bodyOf = (args) => readJson(args[args.indexOf('--from') + 1]);
const markPublished = async (tc, dir, evaluation) => tc.markPublished(
  dir, evaluation.evaluationId, tc.loadAuthority(dir).items[evaluation.evaluationId].payloadSha256,
);

test('#478 the pipeline asks the hold before every envelope it builds, so an annotation sealed while the first one was on the wire is held back, not carried along', async (t) => {
  const { dir, tc, first, second } = await twoRows(t, 'holdem-478-pass-');
  await markPublished(tc, dir, first);
  assert.equal((await tc.sealAnnotation(dir, first.evaluationId, 'explanation', SAFE_EXPLANATION)).ok, true);
  // `second`'s machine row is owed: its publish has not gone. Its annotation is sealed only after
  // the first envelope has been handed to the publisher.
  const rowOf = (evaluation) => tc.loadAuthority(dir).items[evaluation.evaluationId].summary;
  const saved = [rowOf(first)];
  const hold = annotationHoldCheck({ loadRelayRows: () => saved });
  const asked = [];
  const posted = [];
  await pipeline.flushAnnotationPublish(dir, {
    gameEpoch: EPOCH,
    trainingControl: tc,
    hold: (read) => { const answer = hold(read); asked.push(answer?.reason ?? null); return answer; },
    executePublish: async (args) => {
      posted.push(bodyOf(args).trainingAnnotations.map((note) => note.evaluationId));
      if (posted.length === 1) {
        assert.equal((await tc.sealAnnotation(dir, second.evaluationId, 'explanation', SAFE_EXPLANATION)).ok, true);
      }
    },
  });
  assert.deepEqual(posted, [[first.evaluationId]], 'the second annotation did not travel ahead of its row');
  assert.deepEqual(asked, [null, 'MACHINE_ROW_UNPUBLISHED'], 'asked again before the second envelope');
  const auth = tc.loadAuthority(dir);
  assert.ok(auth.annotationQueue[second.evaluationId], 'the held annotation is still queued');
  assert.ok(auth.publishQueue[second.evaluationId], 'and its row is still owed');
});

test('#478 a flush queued behind a machine flush in flight asks the hold only after that flush has finished, and then sends as before', async (t) => {
  const { dir, tc, first, second } = await twoRows(t, 'holdem-478-order-');
  await markPublished(tc, dir, first);
  for (const evaluation of [first, second]) {
    assert.equal((await tc.sealAnnotation(dir, evaluation.evaluationId, 'explanation', SAFE_EXPLANATION)).ok, true);
  }
  const rowOf = (evaluation) => tc.loadAuthority(dir).items[evaluation.evaluationId].summary;
  const saved = [rowOf(first)];
  const hold = annotationHoldCheck({ loadRelayRows: () => saved });
  const events = [];
  let release;
  const parked = new Promise((resolve) => { release = resolve; });
  const machine = pipeline.flushMachinePublish(dir, {
    gameEpoch: EPOCH,
    trainingControl: tc,
    executePublish: async () => { events.push('machine-start'); await parked; saved.push(rowOf(second)); events.push('machine-end'); },
  });
  while (!events.includes('machine-start')) await new Promise((resolve) => setTimeout(resolve, 5));
  const annotation = pipeline.flushAnnotationPublish(dir, {
    gameEpoch: EPOCH,
    trainingControl: tc,
    hold: (read) => { const answer = hold(read); events.push(answer ? 'hold' : 'go'); return answer; },
    executePublish: async (args) => { events.push(`annotation:${bodyOf(args).trainingAnnotations.length}`); },
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(events, ['machine-start'], 'the hold is not asked while the machine flush is ahead of the annotation flush');
  release();
  await Promise.all([machine, annotation]);
  assert.deepEqual(events.slice(0, 4), ['machine-start', 'machine-end', 'go', 'annotation:2'],
    'the row was published first, then the hold said go, then both annotations went in one envelope');
  assert.equal(events.includes('hold'), false);
});

// The loop builds its hold with `annotationHoldFor`: these are the rules of that wiring, on a real directory — the whole
// training list of the relay's saved file in the game directory, wherever in the list a row stands, and the publisher's
// recorded attempt beside it.
test('#478 the hold as the loop wires it reads every row of the relay\'s saved list', async (t) => {
  const dir = createOwnedTempDir('holdem-478-wired-');
  writeSecurityFixtures(dir, { gameOver: true });
  const tc = createTrainingControl();
  const evaluations = [0, 1, 2].map((n) => q3Evaluation(EPOCH, `d-1-preflop-${n}`));
  await tc.acceptEvaluations(dir, { gameEpoch: EPOCH, owner: OWNER, handNo: 1, evaluations });
  for (const evaluation of evaluations) {
    assert.equal((await tc.sealAnnotation(dir, evaluation.evaluationId, 'explanation', SAFE_EXPLANATION)).ok, true);
  }
  const rowOf = (evaluation) => tc.loadAuthority(dir).items[evaluation.evaluationId].summary;
  const [first, middle, last] = evaluations.map(rowOf);
  const hold = (training) => {
    if (training === undefined) fs.rmSync(path.join(dir, 'ui-snapshot.json'), { force: true });
    else fs.writeFileSync(path.join(dir, 'ui-snapshot.json'), typeof training === 'string' ? training : JSON.stringify({ training }));
    const answer = annotationHoldFor({ root: dir })({ auth: tc.loadAuthority(dir) });
    return answer && { reason: answer.reason, rows: answer.rows };
  };
  const missing = (rows) => ({ reason: 'MACHINE_ROW_UNPUBLISHED', rows });

  assert.equal(hold([first, middle, last]), null, 'the relay keeps every row');
  assert.deepEqual(hold([middle, last]), missing(1), 'the first is the row it lacks');
  assert.deepEqual(hold([first, last]), missing(1), 'the middle one');
  assert.deepEqual(hold([first, middle]), missing(1), 'the last one');
  assert.deepEqual(hold([first]), missing(2));
  assert.deepEqual(hold([last]), missing(2));
  assert.deepEqual(hold([]), missing(3));
  assert.deepEqual(hold(undefined), missing(3), 'a relay that has saved nothing yet keeps none');
  assert.deepEqual(hold('{"training": ['), { reason: 'RELAY_STATE_UNREADABLE', rows: 0 }, 'a saved file that cannot be read holds the flush');
  fs.writeFileSync(path.join(dir, '.publish-attempt.json'), '{}');
  assert.deepEqual(hold([middle, last]), missing(3), 'an attempt recorded there keeps everything back');
  assert.equal(hold([first, middle, last]), null);
});

// The closing steps of a finalization (the finalize drain and the review waiver run the same list): the machine rows, then the
// annotations that follow their rows, then the consumers — which have no stop test, so they come last and spend only what is left.
test('#478 the training work that closes a finalization runs the machine rows first, then the annotations, then the consumers', () => {
  const machine = async () => {};
  const annotations = async () => {};
  const consume = async () => {};
  const steps = trainingFinalSteps({ flushTrainingPublish: machine, flushAnnotationPublishFinal: annotations, consumeTrainingFinal: consume });
  assert.deepEqual(steps.map(([name]) => name), ['training', 'annotations', 'training-consume'], 'the order, by the names the waiver reports');
  assert.deepEqual(steps.map(([, run]) => run), [machine, annotations, consume], 'each name runs its own step (the waiver names its failures by them)');
  assert.equal(steps.length, 3, 'and there is nothing else in the list');
});

// Which function each closing step is handed is seen by no loop fixture: a loop that consumed every item hand by hand takes
// nothing from its last pass (the pass rewrites what is already consumed), so it cannot tell a pass that ran from one that did
// not. The two places that run the list are therefore pinned where they spell it, the way #395 pins the sites of its closed set.
test('#478 the two places that close a finalization run the one list, handed the same three steps, after the same three older steps', () => {
  const source = fs.readFileSync(new URL('../tools/game-loop.js', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  const list = 'trainingFinalSteps({ flushTrainingPublish, flushAnnotationPublishFinal, consumeTrainingFinal })';
  assert.equal(source.split(list).length - 1, 3, 'its definition, the review waiver and the finalize drain, and nothing else');
  assert.ok(
    source.includes(`['training-attempt', retryUnresolvedTrainingAttempt], ['game-over-view', ensureGameOverViewPublished], ['coach-queue', drainQueuedCoachPublications], ...${list}, ]) {`),
    'the review waiver: the three older steps in their order, then the list, spread into the one array it walks',
  );
  assert.ok(
    source.includes(`await retryUnresolvedTrainingAttempt(); await ensureGameOverViewPublished(); await drainQueuedCoachPublications(); for (const [, settle] of ${list}) { await settle(); } } catch (error) {`),
    'the finalize drain: the three older steps in their order, then every step of the list, in its order',
  );
});

// The last annotation flush of a game.
function finalFlush(outcomes, { settle = async () => {}, stopped = () => false, waiting } = {}) {
  const calls = [];
  const notices = [];
  const run = annotationFlushAtFinalization({
    flush: async () => { calls.push('flush'); return outcomes.shift() ?? null; },
    settle: async () => { calls.push('settle'); return settle(); },
    stopped: () => stopped(calls),
    ...(waiting ? { waiting } : {}),
    notice: (text) => notices.push(text),
  });
  return { run, calls, notices };
}
const HELD = (rows = 1) => ({ error: 'MACHINE_ROW_UNPUBLISHED', rows });

test('#478 a final flush that was not held settles nothing and says nothing', async () => {
  const done = finalFlush([null]);
  assert.equal(await done.run(), null);
  assert.deepEqual(done.calls, ['flush']);
  assert.deepEqual(done.notices, []);
  const failed = finalFlush([{ error: 'LOCK_TIMEOUT' }]);
  assert.deepEqual(await failed.run(), { error: 'LOCK_TIMEOUT' }, 'a publish error is not a hold: returned as it is');
  assert.deepEqual(failed.calls, ['flush']);
  assert.deepEqual(failed.notices, []);
});

test('#478 a held final flush gives the machine side one more flush and asks again; a flush that then goes through says nothing', async () => {
  const done = finalFlush([HELD(), null]);
  assert.equal(await done.run(), null);
  assert.deepEqual(done.calls, ['flush', 'settle', 'flush']);
  assert.deepEqual(done.notices, []);
});

test('#478 a flush still held after the settlement is returned with the game\'s last word on what it held back', async () => {
  const done = finalFlush([HELD(3), HELD(2)]);
  assert.deepEqual(await done.run(), HELD(2));
  assert.deepEqual(done.calls, ['flush', 'settle', 'flush'], 'one settlement, one more ask — not a loop');
  assert.deepEqual(done.notices, ['training annotation publish held: MACHINE_ROW_UNPUBLISHED (2)']);
});

test('#478 a settlement that fails does not end the finalization: the flush is asked again', async () => {
  const done = finalFlush([HELD(), HELD()], { settle: async () => { throw Object.assign(new Error('mark failed'), { code: 'TRAINING_MARK_FAILED' }); } });
  assert.deepEqual(await done.run(), HELD());
  assert.deepEqual(done.calls, ['flush', 'settle', 'flush']);
});

test('#478 a final flush built without a stop test is never stopped: it settles and asks again', async () => {
  const calls = [];
  const run = annotationFlushAtFinalization({
    flush: async () => { calls.push('flush'); return calls.length === 1 ? HELD() : null; },
    settle: async () => { calls.push('settle'); },
    notice: (text) => calls.push(text),
  });
  assert.equal(await run(), null);
  assert.deepEqual(calls, ['flush', 'settle', 'flush']);
});

// The finalization's deadline: the settlement is a publish and a publish is bounded by it, so a flush that finds
// the time gone does not start one, and a second look after the time went is not a look at all (the flush would
// stop before it judged anything and report nothing) — the first look is then what the game says.
test('#478 a final flush that finds the time gone does not settle, and says what its first look found', async () => {
  const done = finalFlush([HELD(2)], { stopped: () => true });
  assert.deepEqual(await done.run(), HELD(2));
  assert.deepEqual(done.calls, ['flush']);
  assert.deepEqual(done.notices, ['training annotation publish held: MACHINE_ROW_UNPUBLISHED (2)']);
});

test('#478 a deadline that falls during the settlement ends the final flush with the first look\'s word', async () => {
  const done = finalFlush([HELD(2), null], { stopped: (calls) => calls.includes('settle') });
  assert.deepEqual(await done.run(), HELD(2));
  assert.deepEqual(done.calls, ['flush', 'settle'], 'no second ask that could only stop at once');
  assert.deepEqual(done.notices, ['training annotation publish held: MACHINE_ROW_UNPUBLISHED (2)']);
});

test('#478 time left after the settlement is time for the second look', async () => {
  const done = finalFlush([HELD(2), null], { stopped: () => false });
  assert.equal(await done.run(), null);
  assert.deepEqual(done.calls, ['flush', 'settle', 'flush']);
  assert.deepEqual(done.notices, []);
});

// A second look that falls in the last instant: the flush waits its turn in the shared publish queue, and the time
// can go while it waits. It then stops at once, before it judged anything, and says nothing — which is not the
// same as a flush that went through. What it judged, it says; what it did not, the first look's word stands.
const secondLookTimeGone = (calls) => calls.filter((call) => call === 'flush').length >= 2;

test('#478 a second look that says nothing once the time is gone leaves the first look\'s word standing', async () => {
  const done = finalFlush([HELD(2), null], { stopped: secondLookTimeGone });
  assert.deepEqual(await done.run(), HELD(2));
  assert.deepEqual(done.calls, ['flush', 'settle', 'flush']);
  assert.deepEqual(done.notices, ['training annotation publish held: MACHINE_ROW_UNPUBLISHED (2)']);
});

test('#478 a second look that judged something is believed, whatever the time', async () => {
  const done = finalFlush([HELD(3), HELD(1)], { stopped: secondLookTimeGone });
  assert.deepEqual(await done.run(), HELD(1));
  assert.deepEqual(done.notices, ['training annotation publish held: MACHINE_ROW_UNPUBLISHED (1)']);
  const unreadable = finalFlush([HELD(3), { error: 'RELAY_STATE_UNREADABLE', rows: 0 }], { stopped: secondLookTimeGone });
  assert.equal((await unreadable.run()).error, 'RELAY_STATE_UNREADABLE');
});

test('#504 the first look leaves everything behind a stuck row to the settlement; the second sends what it can', async () => {
  const asked = [];
  const stopped = () => false;
  const run = annotationFlushAtFinalization({
    flush: async (options) => { asked.push(options ?? null); return HELD(); },
    settle: async () => { asked.push('settle'); },
    stopped,
    notice: () => {},
  });
  await run();
  assert.deepEqual(asked, [{ rowsFirst: true }, 'settle', { shouldStop: stopped }]);
});

test('#504 a second look cut short says what is still queued, and nothing when everything went', async () => {
  const cut = async (second, left) => {
    const done = finalFlush([HELD(3), second], { stopped: secondLookTimeGone, waiting: () => left });
    return [await done.run(), done.notices];
  };
  const said = (rows) => [`training annotation publish held: MACHINE_ROW_UNPUBLISHED (${rows})`];
  assert.deepEqual(await cut(null, 0), [null, []], 'the last envelope went and was marked before the time was gone');
  assert.deepEqual(await cut(null, 1), [HELD(1), said(1)], 'stopped between two envelopes: what is left is said');
  assert.deepEqual(await cut(null, null), [HELD(3), said(3)], 'a queue that cannot be read takes nothing back');
  assert.deepEqual(await cut(HELD(1), 2), [HELD(2), said(2)], 'one waits for its row, another was not reached');
  const late = { error: 'FINALIZATION_DEADLINE_EXCEEDED', held: null };
  const failed = (rows) => ({ ...late, held: { reason: 'MACHINE_ROW_UNPUBLISHED', rows } });
  assert.deepEqual(await cut(late, 1), [failed(1), said(1)], 'every row was there and the time ran out in the middle of a publish');
  assert.deepEqual(await cut(late, null), [failed(3), said(3)]);
  assert.deepEqual(await cut(failed(1), 2), [failed(2), said(2)], 'the answer and the notice give one count');
  assert.deepEqual(await cut(failed(1), null), [failed(1), said(1)], 'the last count taken');
  const unreadable = { reason: 'AUTHORITY_UNREADABLE', rows: 0 };
  assert.deepEqual(await cut({ error: unreadable.reason, rows: 0 }, null),
    [{ error: unreadable.reason, rows: 3 }, ['training annotation publish held: AUTHORITY_UNREADABLE (3)']], 'a look that could not count takes no count back');
  assert.deepEqual(await cut(late, 0), [late, []], 'the failure is the answer, and nothing stayed behind');
  const inTime = finalFlush([HELD(3), HELD(1)], { waiting: () => assert.fail('a look that was not cut short is believed as it is') });
  assert.deepEqual([await inTime.run(), inTime.notices], [HELD(1), said(1)]);
});

test('#504 a flush that failed after it held something back still says what it held', async () => {
  const held = { reason: 'MACHINE_ROW_UNPUBLISHED', rows: 1, items: ['e1'] };
  const done = finalFlush([HELD(2), { error: 'PUBLISH_FAILED', held }]);
  assert.deepEqual(await done.run(), { error: 'PUBLISH_FAILED', held }, 'the failure is the answer');
  assert.deepEqual(done.notices, ['training annotation publish held: MACHINE_ROW_UNPUBLISHED (1)']);
  const first = finalFlush([{ error: 'PUBLISH_FAILED', held: { reason: 'RELAY_ROW_ABSENT', rows: 1, items: ['e1'] } }]);
  await first.run();
  assert.deepEqual([first.calls, first.notices], [['flush'], ['training annotation publish held: RELAY_ROW_ABSENT (1)']]);
});

test('#504 a second look that judged nothing leaves the first look\'s word standing, and one that judged nothing held clears it', async () => {
  const skipped = finalFlush([HELD(2), { error: 'TRAINING_MARK_FAILED', skipped: true }]);
  await skipped.run();
  assert.deepEqual(skipped.notices, ['training annotation publish held: MACHINE_ROW_UNPUBLISHED (2)']);
  const clear = finalFlush([HELD(2), { error: 'PUBLISH_FAILED', held: null }]);
  await clear.run();
  assert.deepEqual(clear.notices, [], 'the row arrived; what failed is the publish, and its own error says so');
});

test('#504 a row the relay lost settles nothing (no machine flush sends it again) and is said', async () => {
  const done = finalFlush([{ error: 'RELAY_ROW_ABSENT', rows: 2 }]);
  assert.deepEqual(await done.run(), { error: 'RELAY_ROW_ABSENT', rows: 2 });
  assert.deepEqual([done.calls, done.notices], [['flush'], ['training annotation publish held: RELAY_ROW_ABSENT (2)']]);
});

// What cannot be read cannot be judged: the authority, or the relay's saved state (is the row there?).
for (const reason of ['AUTHORITY_UNREADABLE', 'RELAY_STATE_UNREADABLE']) {
  test(`#478 ${reason} settles nothing (nothing can be judged) and is still said`, async () => {
    const done = finalFlush([{ error: reason, rows: 0 }]);
    assert.deepEqual(await done.run(), { error: reason, rows: 0 });
    assert.deepEqual(done.calls, ['flush']);
    assert.deepEqual(done.notices, [`training annotation publish held: ${reason}`]);
  });

  test(`#478 ${reason} at the second look is said too`, async () => {
    const done = finalFlush([HELD(), { error: reason, rows: 0 }]);
    assert.equal((await done.run()).error, reason);
    assert.deepEqual(done.notices, [`training annotation publish held: ${reason}`]);
  });
}

// The same pipeline, on an authority that cannot be read at that moment: the hold is told so, and nothing is built or sent.
// The failure has to be a transient one that falls between the flush's own settlement step (it reads the authority before
// the first pass) and the pass; a file that stays corrupt makes the flush throw in that step and never reaches the hold.
test('#478 #504 a pass reads the authority once: the hold is told when that read failed, and the envelope is built from what the hold judged', async (t) => {
  const { dir, tc, first, second } = await twoRows(t, 'holdem-478-unreadable-');
  await markPublished(tc, dir, first);
  await markPublished(tc, dir, second);
  assert.equal((await tc.sealAnnotation(dir, first.evaluationId, 'explanation', SAFE_EXPLANATION)).ok, true);
  const authorityFile = path.join(dir, 'training', '.training-authority.json');
  const whole = fs.readFileSync(authorityFile);
  const posted = [];
  const executePublish = async (args) => { posted.push(bodyOf(args).trainingAnnotations.map((row) => row.evaluationId)); };
  const told = [];
  await pipeline.flushAnnotationPublish(dir, {
    gameEpoch: EPOCH,
    trainingControl: tc,
    // The pass begins with the deadline: the file is unreadable from here until the hold has been asked.
    shouldStop: () => { fs.writeFileSync(authorityFile, '{"items": '); return false; },
    hold: (read) => {
      told.push(read);
      fs.writeFileSync(authorityFile, whole);
      return annotationHoldCheck({ loadRelayRows: () => [] })(read);
    },
    executePublish,
  });
  assert.deepEqual(told, [{ auth: null, unreadable: true }]);
  assert.deepEqual(posted, [], 'nothing went on a read that failed, although the next one would succeed');

  // An annotation sealed after the pass's read was not judged, so it is not in that pass's envelope.
  let passes = 0;
  await pipeline.flushAnnotationPublish(dir, {
    gameEpoch: EPOCH,
    trainingControl: tc,
    hold: () => {
      passes += 1;
      if (passes === 1) {
        const auth = JSON.parse(fs.readFileSync(authorityFile, 'utf8'));
        assert.ok(!auth.annotationQueue[second.evaluationId]);
        sealSync(dir, second.evaluationId);
      }
      return null;
    },
    executePublish,
  });
  assert.deepEqual(posted, [[first.evaluationId], [second.evaluationId]]);
});

// A machine publish that the relay answered with a refusal after the publisher had recorded its attempt
// (PERSIST_FAILED, a relay that is not yet fit to take the body) leaves that machine attempt recorded and
// the row owed. Before the hold, the annotation flush's own publish met the recorded attempt first
// (ATTEMPT_PENDING), resent it, and then sent the annotation. The hold skips that publish; the final
// flush therefore gives the machine side one more flush, which does, and asks again. A publisher that dies
// after the relay took the row leaves no attempt at all, and the same flush sends the row again. These tests
// run it against the real relay and the real publisher.
const TOOL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../tools/publish.js');
const TOKEN = 'tok';

// A relay started on the game directory. Closing it twice (the test closes it to restart it, its teardown closes it
// again) must be harmless.
async function startRelay(t, dir) {
  const relay = await startServer({ gameDir: dir, port: 0, token: TOKEN });
  let closing = null;
  const close = () => (closing ??= relay.close());
  t.after(close);
  return { ...relay, close };
}

function runPublisher(dir, args) {
  return new Promise((resolve, reject) => {
    // A child that never answers fails the test; the cap is generous because a loaded runner (Windows CI) starts a
    // child slowly, and it decides nothing else: a publisher that answers always answers within it.
    execFile(process.execPath, [TOOL, ...args, '--game-dir', dir], { encoding: 'utf8', timeout: 60_000 }, (error, stdout) => {
      let envelope = null;
      try { envelope = JSON.parse(String(stdout).trim()); } catch { /* classified below */ }
      if (error || envelope?.ok !== true) {
        reject(Object.assign(new Error(envelope?.message ?? 'publisher failed'), { code: envelope?.code ?? error?.code ?? 'CHILD_FAILED', envelope }));
        return;
      }
      resolve(envelope);
    });
  });
}

async function rowWithRecordedMachineAttempt(t) {
  const dir = createOwnedTempDir('holdem-478-attempt');
  writeSecurityFixtures(dir, { handInProgress: { handNo: 2, holes: { p1: ['7c', '2d'] } } });
  const relay = await startRelay(t, dir);
  const tc = createTrainingControl();
  const evaluation = q3Evaluation(EPOCH);
  await tc.acceptEvaluations(dir, { gameEpoch: EPOCH, owner: OWNER, handNo: 1, evaluations: [evaluation] });
  assert.equal((await tc.sealAnnotation(dir, evaluation.evaluationId, 'explanation', SAFE_EXPLANATION)).ok, true);

  // The relay is not fit to take the body: the publisher records its attempt, the POST is refused.
  const lockFile = path.join(dir, 'lock.json');
  const realLock = fs.readFileSync(lockFile, 'utf8');
  const unfit = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'PERSIST_FAILED' }));
    });
  });
  await new Promise((resolve) => unfit.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(lockFile, JSON.stringify({ ...JSON.parse(realLock), port: unfit.address().port }));
  const failure = await pipeline.flushMachinePublish(dir, {
    gameEpoch: EPOCH, trainingControl: tc, executePublish: (args) => runPublisher(dir, args),
  }).then(() => null, (error) => error);
  await new Promise((resolve) => { unfit.closeAllConnections?.(); unfit.close(resolve); });
  fs.writeFileSync(lockFile, realLock);
  assert.equal(failure?.code, 'PUBLISH_REJECTED');
  const attempt = readJson(path.join(dir, '.publish-attempt.json'));
  assert.equal(attempt.body.training.length, 1, 'the attempt left recorded is the machine row\'s');
  assert.equal(tc.loadAuthority(dir).items[evaluation.evaluationId].status, 'evaluated', 'and the row is still owed locally');
  return { dir, tc, evaluation, relay };
}

// The final flush on a real relay and the real publisher. The relay's rows are read by the loop's own reader
// from the relay's own saved state unless `relayRows` says otherwise; `settlements()` is how often the
// settlement was asked for.
function finalFlushOn({ dir, tc }, { settle, relayRows } = {}) {
  const execute = (args) => runPublisher(dir, args);
  const notices = [];
  let settled = 0;
  const run = annotationFlushAtFinalization({
    flush: async (options) => {
      let held = null;
      const check = annotationHoldCheck({
        loadRelayRows: relayRows ?? (() => relaySavedTraining(path.join(dir, 'ui-snapshot.json'))),
        attemptRecorded: () => fs.existsSync(path.join(dir, '.publish-attempt.json')),
      });
      await pipeline.flushAnnotationPublish(dir, {
        gameEpoch: EPOCH, trainingControl: tc, executePublish: execute, hold: (read) => { held = check(read, options); return held; },
      });
      return held ? { error: held.reason, rows: held.rows } : null;
    },
    settle: () => {
      settled += 1;
      return (settle ?? (() => pipeline.flushMachinePublish(dir, { gameEpoch: EPOCH, trainingControl: tc, executePublish: execute })))();
    },
    notice: (text) => notices.push(text),
  });
  return { run, notices, settlements: () => settled };
}

const relayHolds = (dir) => {
  // A relay that has accepted nothing has not written its snapshot at all.
  if (!fs.existsSync(path.join(dir, 'ui-snapshot.json'))) return { rows: [], annotated: '{}' };
  const snapshot = readJson(path.join(dir, 'ui-snapshot.json'));
  return { rows: (snapshot.training ?? []).map((row) => row.evaluationId), annotated: JSON.stringify(snapshot.trainingAnnotations ?? {}) };
};

test('#478 a machine attempt left recorded is settled before the final hold becomes permanent, and the annotation then reaches the relay', async (t) => {
  const row = await rowWithRecordedMachineAttempt(t);
  const done = finalFlushOn(row, {});
  assert.equal(await done.run(), null);
  assert.equal(done.settlements(), 1, 'the relay did not hold the row, so the settlement was needed');

  const held = relayHolds(row.dir);
  assert.deepEqual(held.rows, [row.evaluation.evaluationId], 'the relay took the machine row the attempt carried');
  assert.ok(held.annotated.includes(row.evaluation.evaluationId), 'and the annotation after it');
  assert.equal(fs.existsSync(path.join(row.dir, '.publish-attempt.json')), false);
  const auth = row.tc.loadAuthority(row.dir);
  assert.equal(auth.items[row.evaluation.evaluationId].status, 'published');
  assert.deepEqual([Object.keys(auth.publishQueue ?? {}).length, Object.keys(auth.annotationQueue ?? {}).length], [0, 0]);
  assert.deepEqual(done.notices, []);
});

test('#478 without that settlement the same final flush would leave the annotation held for good (the case it exists for)', async (t) => {
  const row = await rowWithRecordedMachineAttempt(t);
  const done = finalFlushOn(row, { settle: async () => {} });
  assert.deepEqual(await done.run(), { error: 'MACHINE_ROW_UNPUBLISHED', rows: 1 });
  assert.deepEqual(done.notices, ['training annotation publish held: MACHINE_ROW_UNPUBLISHED (1)']);
  assert.equal(relayHolds(row.dir).annotated.includes(row.evaluation.evaluationId), false);
  assert.equal(fs.existsSync(path.join(row.dir, '.publish-attempt.json')), true);
});

// A publisher that dies after the relay took the row: the relay holds it, the publisher removed its attempt,
// and the loop heard no success — so the row is owed locally and no attempt is recorded.
async function rowTheRelayTookUnreported(t) {
  const dir = createOwnedTempDir('holdem-478-lost');
  writeSecurityFixtures(dir, { handInProgress: { handNo: 2, holes: { p1: ['7c', '2d'] } } });
  const relay = await startRelay(t, dir);
  const tc = createTrainingControl();
  const evaluation = q3Evaluation(EPOCH);
  await tc.acceptEvaluations(dir, { gameEpoch: EPOCH, owner: OWNER, handNo: 1, evaluations: [evaluation] });
  assert.equal((await tc.sealAnnotation(dir, evaluation.evaluationId, 'explanation', SAFE_EXPLANATION)).ok, true);
  const failure = await pipeline.flushMachinePublish(dir, {
    gameEpoch: EPOCH,
    trainingControl: tc,
    // The real publisher runs to its end; what it says never reaches the loop.
    executePublish: async (args) => {
      await runPublisher(dir, args);
      throw Object.assign(new Error('the publisher died'), { code: 'CHILD_FAILED' });
    },
  }).then(() => null, (error) => error);
  assert.equal(failure?.code, 'CHILD_FAILED');
  assert.deepEqual(relayHolds(dir).rows, [evaluation.evaluationId], 'the relay took the row');
  assert.equal(fs.existsSync(path.join(dir, '.publish-attempt.json')), false, 'its attempt is gone');
  assert.equal(tc.loadAuthority(dir).items[evaluation.evaluationId].status, 'evaluated', 'and the row is still owed locally');
  return { dir, tc, evaluation, relay };
}

test('#478 a machine row the relay took whose publisher died before saying so holds nothing back: the relay\'s saved state has it', async (t) => {
  const row = await rowTheRelayTookUnreported(t);
  const done = finalFlushOn(row, {});
  assert.equal(await done.run(), null);
  assert.equal(done.settlements(), 0, 'nothing was held, so nothing needed settling');

  const held = relayHolds(row.dir);
  assert.deepEqual(held.rows, [row.evaluation.evaluationId]);
  assert.ok(held.annotated.includes(row.evaluation.evaluationId), 'the annotation went, as on the tree without the hold');
  const auth = row.tc.loadAuthority(row.dir);
  assert.equal(auth.items[row.evaluation.evaluationId].status, 'evaluated', 'the annotation did not wait for the mark: the row is still owed here');
  assert.deepEqual([Object.keys(auth.publishQueue ?? {}).length, Object.keys(auth.annotationQueue ?? {}).length], [1, 0]);
  assert.deepEqual(done.notices, []);
});

test('#478 without the relay\'s saved state the same final flush holds, and its settlement sends the row again so the annotation goes (the control)', async (t) => {
  const row = await rowTheRelayTookUnreported(t);
  // The first look finds no saved state; the relay saves one before it answers the settlement's publish.
  let looks = 0;
  const relayRows = () => ((looks += 1) === 1 ? [] : relaySavedTraining(path.join(row.dir, 'ui-snapshot.json')));
  const done = finalFlushOn(row, { relayRows });
  assert.equal(await done.run(), null);
  assert.equal(done.settlements(), 1, 'the check held, and the machine flush was the settlement');
  const held = relayHolds(row.dir);
  assert.deepEqual(held.rows, [row.evaluation.evaluationId], 'the relay holds the row once, however often it was sent');
  assert.ok(held.annotated.includes(row.evaluation.evaluationId));
  assert.equal(row.tc.loadAuthority(row.dir).items[row.evaluation.evaluationId].status, 'published', 'and the settlement marked the row');
  assert.deepEqual(done.notices, []);
});

test('#478 a relay state that cannot be read holds the final flush, which settles nothing and says so', async (t) => {
  const row = await rowTheRelayTookUnreported(t);
  const done = finalFlushOn(row, { relayRows: BUSY });
  assert.deepEqual(await done.run(), { error: 'RELAY_STATE_UNREADABLE', rows: 0 });
  assert.equal(done.settlements(), 0, 'nothing can be judged, so no publish is made on its account');
  assert.deepEqual(done.notices, ['training annotation publish held: RELAY_STATE_UNREADABLE']);
  assert.equal(relayHolds(row.dir).annotated.includes(row.evaluation.evaluationId), false);
});

// What the relay does with the file when it starts again: it keeps the rows that pass its reload rule and drops the
// rest, and it does not rewrite the file until its next commit. So a relay that took a row, was restarted, and a
// saved state that is the same file hold the row alike — while a saved state that lists the row under a digest the
// relay would not keep (an older rule, without the provenance that maps it) lists an id the reloaded relay lacks.
async function restartedRelay(t, row, { staleDigest = false } = {}) {
  await row.relay.close();
  const file = path.join(row.dir, 'ui-snapshot.json');
  const saved = readJson(file);
  if (staleDigest) {
    fs.writeFileSync(file, JSON.stringify({ ...saved, training: saved.training.map((listed) => ({ ...listed, payloadSha256: 'f'.repeat(64) })) }));
  }
  assert.deepEqual(relaySavedTraining(file).map((listed) => listed.evaluationId), [row.evaluation.evaluationId], 'the file lists the id');
  return { ...row, relay: await startRelay(t, row.dir) };
}

test('#478 what the saved state proves is kept by a relay that reloads it: the annotation goes with no settlement', async (t) => {
  const row = await restartedRelay(t, await rowTheRelayTookUnreported(t));
  const done = finalFlushOn(row, {});
  assert.equal(await done.run(), null);
  assert.equal(done.settlements(), 0, 'the saved row proved the relay keeps the row, so nothing waited');
  assert.ok(relayHolds(row.dir).annotated.includes(row.evaluation.evaluationId), 'and the relay that had reloaded took the annotation');
  assert.deepEqual(done.notices, []);
});

test('#478 a row the saved state lists under a stale digest is not a row a reloaded relay keeps: sent as it is listed, its annotation is refused as an orphan (the control)', async (t) => {
  const row = await restartedRelay(t, await rowTheRelayTookUnreported(t), { staleDigest: true });
  const failure = await pipeline.flushAnnotationPublish(row.dir, {
    gameEpoch: EPOCH, trainingControl: row.tc, executePublish: (args) => runPublisher(row.dir, args),
  }).then(() => null, (error) => error);
  assert.equal(failure?.code, 'PUBLISH_REJECTED');
  assert.equal(failure.envelope.httpStatus, 409);
  assert.equal(failure.envelope.serverCode, 'ANNOTATION_ORPHAN');
});

test('#478 the same saved state does not release the hold: the settlement sends the row the reloaded relay lacks, and the annotation then goes', async (t) => {
  const row = await restartedRelay(t, await rowTheRelayTookUnreported(t), { staleDigest: true });
  const done = finalFlushOn(row, {});
  assert.equal(await done.run(), null);
  assert.equal(done.settlements(), 1, 'the listed row proved nothing, so the settlement was needed');
  const held = relayHolds(row.dir);
  assert.deepEqual(held.rows, [row.evaluation.evaluationId], 'the relay took the row once the settlement sent it');
  assert.ok(held.annotated.includes(row.evaluation.evaluationId), 'and the annotation after it');
  const auth = row.tc.loadAuthority(row.dir);
  assert.equal(auth.items[row.evaluation.evaluationId].status, 'published');
  assert.deepEqual([Object.keys(auth.publishQueue ?? {}).length, Object.keys(auth.annotationQueue ?? {}).length], [0, 0]);
  assert.deepEqual(done.notices, []);
});

// #504: one item held back, the others sent.
const holdOn = (dir) => annotationHoldFor({ root: dir });

async function annotatedPair(t, prefix) {
  const { dir, tc, first, second } = await twoRows(t, prefix);
  for (const evaluation of [first, second]) {
    assert.equal((await tc.sealAnnotation(dir, evaluation.evaluationId, 'explanation', SAFE_EXPLANATION)).ok, true);
  }
  await markPublished(tc, dir, first);
  const row = (evaluation) => tc.loadAuthority(dir).items[evaluation.evaluationId].summary;
  const relayLists = (...rows) => fs.writeFileSync(path.join(dir, 'ui-snapshot.json'), JSON.stringify({ training: rows.map(row) }));
  const posted = [];
  const answers = [];
  const notices = [];
  const flush = () => pipeline.flushAnnotationPublish(dir, {
    gameEpoch: EPOCH,
    trainingControl: tc,
    onNotice: (text) => notices.push(text),
    hold: (read) => { const answer = holdOn(dir)(read); answers.push(answer?.reason ?? null); return answer; },
    executePublish: async (args) => { posted.push(bodyOf(args).trainingAnnotations.map((entry) => entry.evaluationId)); },
  });
  return { dir, tc, first, second, relayLists, posted, answers, notices, flush };
}
const exactFile = ({ dir, tc }, evaluation) => path.join(
  dir, 'training', ...annotationExactSegments(tc.loadAuthority(dir).items[evaluation.evaluationId].detailRef, 'explanation'),
);

test('#504 a stuck row keeps its own annotation queued while the other goes, and the annotation goes once the row has arrived', async (t) => {
  const pair = await annotatedPair(t, 'holdem-504-item-');
  const { dir, tc, first, second, posted } = pair;
  pair.relayLists(first);
  await pair.flush();
  assert.deepEqual(posted, [[first.evaluationId]]);
  assert.equal(pair.answers.at(-1), 'MACHINE_ROW_UNPUBLISHED', 'the flush ends held: not everything went');
  const between = tc.loadAuthority(dir);
  assert.deepEqual(Object.keys(between.annotationQueue), [second.evaluationId]);
  assert.equal(between.items[second.evaluationId].annotations.explanation.published, false, 'what stayed behind is not marked sent');

  pair.relayLists(first, second);
  await pair.flush();
  assert.deepEqual(posted, [[first.evaluationId], [second.evaluationId]], 'the next flush judged it again, and sent it');
  assert.deepEqual(Object.keys(tc.loadAuthority(dir).annotationQueue), []);
});

test('#504 the canonical file of an annotation that stays behind is not asked for: the others go, and its place in the queue is kept', async (t) => {
  const pair = await annotatedPair(t, 'holdem-504-file-');
  const { dir, tc, first, second, posted } = pair;
  fs.rmSync(exactFile(pair, second));
  pair.relayLists(first);
  await pair.flush();
  assert.deepEqual(posted, [[first.evaluationId]]);
  const auth = tc.loadAuthority(dir);
  assert.deepEqual(Object.keys(auth.annotationQueue), [second.evaluationId]);
  assert.equal(auth.items[second.evaluationId].annotations.explanation.publishFailed, undefined);
  assert.deepEqual(pair.notices, []);
});

test('#504 a stuck row does not put off the recovery of the others, and the recovery leaves the stuck one alone', async (t) => {
  const pair = await annotatedPair(t, 'holdem-504-recover-');
  const { dir, tc, first, second, posted } = pair;
  fs.rmSync(exactFile(pair, first));
  fs.rmSync(exactFile(pair, second));
  pair.relayLists(first);
  await pair.flush();
  const auth = tc.loadAuthority(dir);
  assert.equal(auth.items[first.evaluationId].annotations.explanation.publishFailed, 'exact-file-missing', 'nothing could restore it: dropped, as ever');
  assert.deepEqual(Object.keys(auth.annotationQueue), [second.evaluationId]);
  assert.equal(auth.items[second.evaluationId].annotations.explanation.publishFailed, undefined);
  assert.equal(pair.notices.length, 1);
  assert.deepEqual(posted, []);
});

test('#504 the annotation of a row the relay lost stays behind, and every other publish goes on', async (t) => {
  const dir = createOwnedTempDir('holdem-504-lost');
  writeSecurityFixtures(dir, { handInProgress: { handNo: 2, holes: { p1: ['7c', '2d'] } } });
  let relay = await startRelay(t, dir);
  const tc = createTrainingControl();
  const [lost, kept, late] = [0, 1, 2].map((n) => q3Evaluation(EPOCH, `d-1-preflop-${n}`));
  const accept = (evaluation) => tc.acceptEvaluations(dir, { gameEpoch: EPOCH, owner: OWNER, handNo: 1, evaluations: [evaluation] });
  const seal = async (evaluation) => assert.equal((await tc.sealAnnotation(dir, evaluation.evaluationId, 'explanation', SAFE_EXPLANATION)).ok, true);
  const machine = () => pipeline.flushMachinePublish(dir, { gameEpoch: EPOCH, trainingControl: tc, executePublish: (args) => runPublisher(dir, args) });
  await accept(lost);
  await machine();
  assert.equal(tc.loadAuthority(dir).items[lost.evaluationId].status, 'published');

  // The saved state is removed (what the recovery from an unreadable one does), and the relay starts again without rows.
  await relay.close();
  fs.rmSync(path.join(dir, 'ui-snapshot.json'));
  relay = await startRelay(t, dir);
  await accept(kept);
  await machine();
  assert.deepEqual(relayHolds(dir).rows, [kept.evaluationId]);
  await seal(lost);
  await seal(kept);

  const done = finalFlushOn({ dir, tc }, {});
  assert.deepEqual(await done.run(), { error: 'RELAY_ROW_ABSENT', rows: 1 });
  assert.equal(done.settlements(), 0);
  assert.deepEqual(done.notices, ['training annotation publish held: RELAY_ROW_ABSENT (1)']);
  const held = relayHolds(dir);
  assert.ok(held.annotated.includes(kept.evaluationId));
  assert.equal(held.annotated.includes(lost.evaluationId), false);
  assert.deepEqual(Object.keys(tc.loadAuthority(dir).annotationQueue), [lost.evaluationId]);
  assert.equal(fs.existsSync(path.join(dir, '.publish-attempt.json')), false, 'no refused attempt is left for the next publisher to meet');
  await accept(late);
  await machine();
  assert.deepEqual(relayHolds(dir).rows, [kept.evaluationId, late.evaluationId], 'the next publish goes');
});

test('#504 a recorded machine attempt is settled, and its row marked, before an annotation that could go is sent past it', async (t) => {
  const row = await rowWithRecordedMachineAttempt(t);
  const { dir, tc } = row;
  const other = q3Evaluation(EPOCH, 'd-1-preflop-7');
  await tc.acceptEvaluations(dir, { gameEpoch: EPOCH, owner: OWNER, handNo: 1, evaluations: [other] });
  // The other row is one the relay took and this side marked; the first one's attempt is still recorded.
  const attempt = fs.readFileSync(path.join(dir, '.publish-attempt.json'));
  fs.rmSync(path.join(dir, '.publish-attempt.json'));
  const otherRow = tc.loadAuthority(dir).items[other.evaluationId];
  const body = pipeline.writeTrainingEnvelope(dir, {
    training: [otherRow.summary],
    trainingAuthority: { expectedGameEpoch: EPOCH, items: [{ evaluationId: other.evaluationId, payloadSha256: otherRow.payloadSha256 }] },
  }, { kind: 'machine' });
  await runPublisher(dir, ['--from', body]);
  await markPublished(tc, dir, other);
  const taken = readJson(path.join(dir, 'ui-snapshot.json')).publishId;
  const moved = JSON.parse(attempt);
  moved.body.publishId = taken + 1;
  fs.writeFileSync(path.join(dir, '.publish-attempt.json'), JSON.stringify(moved));
  assert.equal((await tc.sealAnnotation(dir, other.evaluationId, 'explanation', SAFE_EXPLANATION)).ok, true);

  const midGame = annotationHoldFor({ root: dir })({ auth: tc.loadAuthority(dir) });
  assert.deepEqual(midGame, { reason: 'MACHINE_ROW_UNPUBLISHED', rows: 2, items: null });
  const done = finalFlushOn(row, {});
  assert.equal(await done.run(), null);
  const auth = tc.loadAuthority(dir);
  assert.equal(auth.items[row.evaluation.evaluationId].status, 'published', 'the machine flush marked the row its attempt carried');
  assert.deepEqual([Object.keys(auth.publishQueue), Object.keys(auth.annotationQueue)], [[], []]);
  const held = relayHolds(dir).annotated;
  assert.ok(held.includes(row.evaluation.evaluationId) && held.includes(other.evaluationId));
});
