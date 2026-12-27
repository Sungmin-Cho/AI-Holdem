// Locks set by hand on the lab page (#487 PR-C design 4.8), as the user sees them, against a scripted study service
// (test/helpers/lab-page-harness.mjs): a service that says `locks: 1` is offered them, one that does not (an older study
// service, which would refuse the request) is not; what a lock is sent with, what the locked solve says of itself, going on
// with it, letting go of it, asking again after a refusal, and why a lock was refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LAB_LOCK_HONESTY_KO, labError } from '../server/drill-public/lab-format.js';
import { PRESETS, open, service } from './helpers/lab-page-harness.mjs';

const LOCKS = { ...PRESETS, locks: 1 };
const HASH = 'a'.repeat(64);
const lockOf = (paths) => ({ paths, nodes: paths.length });
/** The scripted service: a start with locks is another solve that says them (going on with that one when they are all kept and
 * it is named), and its nodes say which of them are locked, with the basis each was made from. */
function lockService({ presets = LOCKS } = {}) {
  let made = 0;
  return service({ presets, answers: {
    '/api/lab/solve': (body, query, svc, base) => {
      if (body === undefined || !Array.isArray(body.locks)) return base(body, query);
      if (svc.locked) return { ok: false, code: svc.locked };
      const paths = body.locks.map((lock) => lock.path);
      const kept = body.locks.every((lock) => lock.frequencies === null);
      if (kept && svc.solve?.solveId === body.replace) { svc.at(svc.solve.iteration, 'running', { target: body.iterations ?? 300, locks: lockOf(paths) }); return { ok: true, solve: svc.solve }; }
      made += 1;
      svc.solve = { solveId: `locked-${made}`, spotId: body.spotId, state: 'running', locks: lockOf(paths) };
      return { ok: true, solve: svc.solve };
    },
    '/api/lab/node': (body, query, svc, base) => {
      const said = base(body, query);
      if (!said.ok || !svc.solve.locks) return said;
      const locked = svc.solve.locks.paths.some((path) => JSON.stringify(path) === JSON.stringify(body.path));
      return { ...said, node: { ...said.node, ...(locked ? { locked: true } : {}) }, locked: { nodes: svc.solve.locks.nodes, hash: HASH },
        lockBases: svc.solve.locks.paths.map((path) => ({ path, iteration: 40, gapShare: 0.004 })) };
    },
  } });
}
async function riverSolved(page) {
  page.pick('f-street', 'river');
  page.$('spot-form').dispatch('submit');
  await page.settled();
  page.svc.at(40, 'done');
  await page.poll();
  assert.match(page.view(), /팟 40001BB/);
}
const lockButton = (page) => [...page.$('lab-view').querySelectorAll('button')].find((node) => node.textContent === '이 노드 고정') ?? null;
const input = (page, a) => page.$('lab-view').querySelector(`[data-lab="lock-pct-${a}"]`);
const write = (page, values) => values.forEach((value, a) => { const node = input(page, a); node.value = value; node.dispatch('input'); });
const starts = (page) => page.svc.sent('/api/lab/solve', 'POST').map((request) => request.body);

test('an older study service, which says nothing of locks, is offered none, and asked for none; tendencies only beside locks', async (t) => {
  // (Main's presets; and a service that would say `tendency` and not `locks`, which none does: no lock, so no tendency either.)
  for (const presets of [PRESETS, { ...PRESETS, tendency: true }]) {
    const page = await open(t, { svc: lockService({ presets }) });
    await riverSolved(page);
    assert.equal(lockButton(page), null);
    assert.equal(page.$('lab-view').querySelector('[data-lab="lock"]'), null);
    assert.equal(page.$('lab-view').querySelector('[data-lab="tendency"]'), null);
    assert.ok(starts(page).every((body) => !('locks' in body) && !('basis' in body)));
    assert.equal(page.svc.sent('/api/lab/tendency-seats').length + page.svc.sent('/api/lab/tendency').length, 0);
  }
  // `locks: 1` without `tendency`: the lock, and no tendency panel.
  const page = await open(t, { svc: lockService() });
  await riverSolved(page);
  assert.notEqual(lockButton(page), null);
  assert.equal(page.$('lab-view').querySelector('[data-lab="tendency"]'), null);
  // With both: the panel.
  const both = await open(t, { svc: lockService({ presets: { ...LOCKS, tendency: true } }) });
  await riverSolved(both);
  assert.notEqual(both.$('lab-view').querySelector('[data-lab="tendency"]'), null);
});

test('a node is locked at the frequencies written, the spot solved again with it; the solve says what it is, goes on as itself, and lets go of it', async (t) => {
  const page = await open(t, { svc: lockService() });
  await riverSolved(page);
  lockButton(page).click();
  await page.settled();
  // The inputs start at the node's overall frequencies, with the basis said.
  assert.deepEqual([input(page, 0).value, input(page, 1).value], ['50', '50']);
  assert.match(page.view(), /기준 풀이: 반복 40회/);
  // A sum other than 100 is not sent.
  write(page, ['90', '0']);
  page.press('고정하고 다시 풀기');
  await page.settled();
  assert.match(page.view(), /빈도의 합이 100%여야 합니다\(지금 90%\)/);
  assert.equal(starts(page).length, 1, 'nothing sent');
  write(page, ['100', '0']);
  page.press('고정하고 다시 풀기');
  await page.settled();
  assert.deepEqual(starts(page).at(-1), { spotId: 'spot-1', replace: 'solve-1', locks: [{ path: [], frequencies: [1, 0] }], basis: { revision: 40 } });
  page.svc.at(80, 'done', { locks: lockOf([[]]) });
  await page.poll();
  const view = page.view();
  assert.match(view, /고정한 노드 1개/);
  assert.match(view, /고정 1: 첫 결정/);
  assert.match(view, /직접 정한 고정입니다: 강도 순으로 채워 블러프가 없습니다\. 빈도는 반복 40회 풀이의 도달 기준입니다\./);
  assert.doesNotMatch(view, /봇의 결정/);
  assert.ok(page.$('lab-honesty').textContent.includes(LAB_LOCK_HONESTY_KO));
  assert.equal(lockButton(page), null, 'a locked node is let go of, not locked again');
  // More of it: the same solve, by its id, with its locks kept (to its target and a hundred more: 300 + 100 over 2 × 80).
  page.$('solve-more').click();
  await page.settled();
  assert.deepEqual(starts(page).at(-1), { spotId: 'spot-1', iterations: 400, locks: [{ path: [], frequencies: null }], replace: 'locked-1' });
  page.svc.at(400, 'done', { locks: lockOf([[]]) });
  await page.poll();
  assert.match(page.view(), /고정한 노드 1개/);
  // Let go of it: the spot solved again without it.
  page.press('이 노드 고정 풀기');
  await page.settled();
  assert.deepEqual(starts(page).at(-1), { spotId: 'spot-1', replace: 'locked-1' });
});

test('a lock asked again after a refusal that may pass is asked with its locks and basis; a refusal with a reason says it', async (t) => {
  const page = await open(t, { svc: lockService() });
  await riverSolved(page);
  lockButton(page).click();
  await page.settled();
  write(page, ['100', '0']);
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_BUSY' };
  page.press('고정하고 다시 풀기');
  await page.settled();
  assert.equal(page.$('lab-retry-change').hidden, false);
  page.$('lab-retry-change').click();
  await page.settled();
  const [first, again] = starts(page).slice(-2);
  assert.deepEqual(again, first);
  assert.deepEqual(again.locks, [{ path: [], frequencies: [1, 0] }]);
  // Refused for a reason of its own: said in its words.
  page.svc.at(80, 'done', { locks: lockOf([[]]) });
  await page.poll();
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_STALE', reason: 'lock-basis' };
  page.$('solve-more').click();
  await page.settled();
  assert.ok(page.status().includes(labError('LAB_STALE', { code: 'LAB_STALE', reason: 'lock-basis' })), page.status());
});
