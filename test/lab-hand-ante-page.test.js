// The hand tab of the lab page and a played hand with a big-blind ante (#587; server/drill-public/lab.js, lab-format.js): it is asked
// for of a service that says it takes one, what its ranges leave out is said above its values, and a hand that is too shallow is
// said to be left out for its depth, not for its ante.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANALYSIS_ANTE_RANGES_KO, LAB_HAND_ANTE_KO, decisionRow, playedAnte, reasonText, spotLines } from '../server/drill-public/lab-format.js';
import { ESTIMATE, GAME, HTML, PRESETS, open, service } from './helpers/lab-page-harness.mjs';
import { treePreset } from '../training/solver/presets.js';

const VIEWS = { ...PRESETS, labViews: 1 };
const BOTH = { labHandPrizes: 1, labHandAnte: 1 };
const NODE = { kind: 'decision', street: 'turn', player: 1, pot: 6.5, toCall: 0, commit: [0, 0], base: 0, board: ['Ks', '9d', '4c', '7h'], reached: true, lineShare: 1, overall: [0.5, 0.5], classes: [], opponent: [],
  actions: [{ kind: 'check', to: null, supported: true }, { kind: 'bet', to: 2.75, supported: true }], hand: { cards: ['As', 'Kd'], reached: true, reach: 1, freq: [0.25, 0.75], ev: [1, 2] } };
const GRADE = { node: NODE, action: 0, comparable: true, reason: null, outside: false, best: 2, bestAction: 1, alternatives: 2, gap: 2.75, gapShare: 0.18, band: 'clear', frequency: 0.25 };
const idOf = (street) => `d-3-${street}-7`;

/**
 * A service with one decision on `street` of a tournament hand. `offered` is what its health says; as the real one, it refuses an
 * ante hand it is not asked for with the ante, and does not know the field unless it says so.
 */
function playing(street = 'turn', { offered = BOTH, ante = true, prizes = null, depthBb = null, health = null } = {}) {
  const flop = street === 'flop';
  const takes = offered?.labHandAnte === 1;
  const rowOf = (asked) => {
    const reason = ante && !asked ? 'ante' : depthBb !== null ? 'no-preflop-range' : null;
    return { decisionId: idOf(street), street, action: 'check', amount: 0, eligible: reason === null, reason, ...(reason === 'no-preflop-range' && ante ? { depthBb } : {}) };
  };
  // (The list of the turn and the river has a flop's decision too, as one it does not solve.)
  const listOf = (asked, ofFlop) => (ofFlop === flop ? [rowOf(asked)] : ofFlop ? [] : [{ ...rowOf(asked), eligible: false, reason: ante && !asked ? 'ante' : 'street' }]);
  return service({ presets: VIEWS, answers: {
    '/api/health': () => health ?? { ok: true, capabilities: offered },
    '/api/lab/hand': (body, query) => ({ ok: true, gameId: GAME, handNo: 3, bigBlind: 100, tournament: true, decisions: listOf(takes && query.get('ante') === '1', query.get('street') === 'flop') }),
    '/api/lab/hand-spot': (body, query, s) => {
      if (body.ante !== undefined && !takes) return { ok: false, code: 'USAGE' };
      const row = rowOf(body.ante === true);
      if (!row.eligible) return { ok: true, eligible: false, reason: row.reason };
      s.spot = { spotId: 'spot-h1', street };
      s.streets['spot-h1'] = street;
      return { ok: true, eligible: true, spotId: 'spot-h1', spec: { street, board: NODE.board.slice(0, flop ? 3 : 4), pot: 6.5, stack: 37.5, tree: treePreset(flop ? 'minimal' : 'light', street), line: [{ player: 0, kind: 'check' }] },
        context: { origin: 'replay', seated: 6, potType: 'srp', positions: ['BB', 'BTN'], lines: [], tree: flop ? 'minimal' : 'light', gameId: GAME, handNo: 3, decisionId: row.decisionId, depthBb: 40,
          ranges: { depthBb: 40, projection: ante ? ['depth', 'ante'] : ['depth'] }, ...(prizes ? { prizes } : {}) },
        hero: { side: 1, hand: ['As', 'Kd'], line: [{ player: 0, kind: 'check' }], chosen: { player: 1, kind: 'check' }, path: [0], action: 0 }, ...(flop ? { estimate: ESTIMATE } : {}) };
    },
    '/api/lab/node': (body, query, s, base) => { const said = base(body, query); return said.ok && body.extra ? { ...said, extra: { classes: [], categories: { made: [], draws: [] } } } : said; },
    '/api/lab/grade': (body, query, s) => (body.revision === s.solve.revision ? { ok: true, grade: GRADE, solve: { ...s.solve } } : { ok: false, code: 'LAB_STALE' }),
    '/api/lab/estimate': () => ({ ok: true, estimate: ESTIMATE }),
  } });
}
async function listed(t, svc) {
  const page = await open(t, { svc, search: `?game=${GAME}&hand=3` });
  await page.settled();
  return page;
}
async function picked(t, street, svc) {
  const page = await listed(t, svc);
  await page.controller.pick(idOf(street), street === 'flop' ? 'minimal' : 'light', street === 'flop' ? 'flop' : null);
  await page.settled();
  return page;
}
async function solved(page, street) {
  if (street === 'flop') { page.$('flop-solve').click(); await page.settled(); }
  page.svc.at(40, 'done');
  await page.poll();
  await page.settled();
  assert.ok(page.controller.state.mine, 'the decision is compared');
}
const notes = (page) => [...page.$('lab-view').querySelectorAll('.lab-hand-ante')].map((node) => node.textContent);
const buttonsOf = (page, street) => [...page.$(street === 'flop' ? 'flop-hand-panel' : 'hand-panel').querySelectorAll('button')].filter((node) => node.textContent.includes('체크'));

test('a hand is asked for with its ante of a service that says it takes one, in both lists and for the spot, and of no other', async (t) => {
  for (const [offered, sent] of [[BOTH, true], [{ labHandAnte: 1 }, true], [{ labHandAnte: 2 }, false], [{ labHandPrizes: 1 }, false], [null, false]]) {
    for (const street of ['turn', 'flop']) {
      const page = await picked(t, street, playing(street, { offered, ante: false }));
      const lists = page.svc.sent('/api/lab/hand').map((request) => request.search);
      assert.deepEqual([...new Set(lists)], [`game=${GAME}&hand=3${sent ? '&ante=1' : ''}`, `game=${GAME}&hand=3&street=flop${sent ? '&ante=1' : ''}`], JSON.stringify(offered));
      const [{ body }] = page.svc.sent('/api/lab/hand-spot');
      assert.deepEqual([body.ante, Object.hasOwn(body, 'ante')], [sent ? true : undefined, sent]);
      assert.equal(page.$('help-mine-ante').hidden, !sent);
    }
  }
  assert.match(HTML, /<span id="help-mine-ante" hidden>/, 'an older service\'s page says nothing of it');
});

test('a flop decision in the list of the turn and the river is said to be of the other list, not to be one that is not solved', async (t) => {
  const page = await listed(t, playing('flop'));
  const [inList] = buttonsOf(page, 'turn');
  const [inFlops] = buttonsOf(page, 'flop');
  assert.deepEqual([inList.disabled, inFlops.disabled], [true, false]);
  assert.ok(inList.parentNode.textContent.includes('이 목록에서는 턴·리버의 결정만 풉니다.'));
});

test('what the ranges of an ante hand leave out is said above its values, from the spot on, and of no hand without one', async (t) => {
  for (const street of ['turn', 'flop']) {
    for (const prizes of [null, { basis: 'icm', contested: 10000 }]) {
      const page = await picked(t, street, playing(street, { prizes }));
      assert.deepEqual(notes(page), [LAB_HAND_ANTE_KO], `${street}: before there is a value`);
      await solved(page, street);
      assert.deepEqual(notes(page), [LAB_HAND_ANTE_KO], `${street}: with them`);
      const text = page.view();
      const [unit, note, value] = [text.indexOf(prizes ? '이 게임의 상금(ICM)' : '칩 EV로 풀었습니다'), text.indexOf(LAB_HAND_ANTE_KO), text.indexOf('내 선택')];
      assert.ok(unit >= 0 && unit < note && note < value, `${street}: ${unit} ${note} ${value}`);
    }
    const plain = await picked(t, street, playing(street, { ante: false }));
    await solved(plain, street);
    assert.deepEqual(notes(plain), []);
  }
});

test('a service that does not take one, or does not say, is left as it was: its refusal is on the row, which cannot be picked, and says what would help', async (t) => {
  // So it is where the service could not be asked: the row then does not say that the service cannot, for that is not known.
  for (const street of ['turn', 'flop']) {
    for (const asked of [{ offered: { labHandPrizes: 1 } }, { health: { ok: false, code: 'INTERNAL' } }]) {
      const page = await listed(t, playing(street, asked));
      const [row] = buttonsOf(page, street);
      assert.equal(row.disabled, true);
      assert.ok(row.parentNode.textContent.includes(reasonText('ante')));
    }
  }
  assert.equal(reasonText('ante'), '앤티가 있는 핸드입니다. 이런 핸드를 푸는 학습 서비스인지 확인되지 않아 풀지 않습니다. 이 화면을 새로 고치고, 그래도 같으면 학습 서비스를 다시 시작하세요.');
});

test('an ante hand that is too shallow is left out for its depth, in so many words', async (t) => {
  for (const street of ['turn', 'flop']) {
    const page = await listed(t, playing(street, { depthBb: 18.4 }));
    const [row] = buttonsOf(page, street);
    assert.equal(row.disabled, true);
    assert.match(row.parentNode.textContent, /스택 깊이 때문에 풀지 않습니다\(앤티 때문이 아닙니다\)\. 두 사람 가운데 작은 시작 스택이 18\.4BB인데, 기준표의 레인지는 25~250BB만 다룹니다\./);
  }
  const row = { decisionId: 'd', street: 'turn', action: 'check', amount: 0, eligible: false, reason: 'no-preflop-range' };
  assert.equal(decisionRow(row, 100).reason, reasonText('no-preflop-range'), 'a row that says no depth reads as it did');
  // A depth that would be rounded to an end of what the chart covers does not read as one that is covered.
  assert.match(decisionRow({ ...row, depthBb: 24.9975 }, 100).reason, /24\.998BB인데/);
  assert.match(decisionRow({ ...row, depthBb: 250.0025 }, 100).reason, /250\.003BB인데/);
});

test('the words: the ante is in the pot that is shown, and the ranges are said to be those the analysis says they are', () => {
  const spec = { street: 'turn', pot: 6.5, stack: 37.5, tree: treePreset('light', 'turn') };
  const context = { origin: 'replay', seated: 6, potType: 'srp', positions: ['BB', 'BTN'], lines: [], tree: 'light', ranges: { depthBb: 40, projection: ['depth', 'ante'] } };
  const plain = { ...context, ranges: { ...context.ranges, projection: ['depth'] } };
  assert.match(spotLines(spec, context)[1], /^시작 팟 6\.5BB\(BB 앤티 포함\) · 남은 스택 37\.5BB/);
  assert.deepEqual(spotLines(spec, plain), spotLines(spec, context).map((line) => line.replace('(BB 앤티 포함)', '')));
  assert.deepEqual([playedAnte(context), playedAnte(plain), playedAnte({ origin: 'preset' }), playedAnte({ ...context, origin: 'preset' })], [true, false, false, false]);
  for (const text of [LAB_HAND_ANTE_KO, ANALYSIS_ANTE_RANGES_KO]) assert.match(text, /앤티 없는 기준표의 것입니다\.$/);
});
