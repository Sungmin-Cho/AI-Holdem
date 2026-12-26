import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  annotationValueSha256,
  canonicalHandReplayJson,
  collectPrivateLiterals,
  detailRefOf,
  projectTrainingAnnotation,
  projectTrainingSummary,
  publicProofId,
  replayRecord,
  trainingPayloadSha256,
} from '../publish-contract.js';
import { evaluationIdOf } from '../training/contracts.js';
import { toPublicSummary } from '../training/public-view.js';
import { loadUiState, publicSnapshot, startServer } from '../server/server.js';
import {
  FIXTURE_ARCHETYPE,
  FIXTURE_CONFIG_DIGEST,
  FIXTURE_POLICY_ID,
  FIXTURE_POLICY_SEED,
  handFilePath,
  handRecordFixture,
  writeSecurityFixtures,
} from './helpers/security-fixtures.js';

const EPOCH = 'ab'.repeat(32);
const TOKEN = 'tok';

function tmpDir() {
  return createOwnedTempDir('holdem-secgate');
}

function evaluationId(decisionId = 'd-1-preflop-0', gameEpoch = EPOCH) {
  return evaluationIdOf({
    gameEpoch,
    decisionId,
    providerId: 'local-preflop-baseline',
    providerVersion: '1.0.0',
  });
}

function summaryOf({ decisionId = 'd-1-preflop-0', handNo = 1, gameEpoch = EPOCH } = {}) {
  const id = evaluationId(decisionId, gameEpoch);
  return toPublicSummary({
    schemaVersion: 1,
    evaluationId: id,
    decisionId,
    status: 'supported',
    street: 'preflop',
    spotKey: '6max-100bb-btn-rfi-unopened',
    handClass: 'AA',
    recommended: [{ action: 'raise', sizeBb: 2.5, frequency: 1, evBb: null }],
    chosen: { action: 'raise', sizeBb: 2.5, frequency: 1, evBb: null },
    evLossBb: null,
    grade: 'preferred',
    forced: false,
    source: { id: 'local-preflop-baseline', version: '1.0.0' },
  }, { handNo, detailSha256: 'ab'.repeat(32) });
}

// 서버가 계산하는 canonical을 테스트가 직접 흉내 낸다. 투영 함수를 그대로 부르면
// "투영이 거부해야 하는 값"의 proof를 만들 수 없어 RED가 다른 이유로 통과한다.
function exploitCanonicalValue(value) {
  return {
    opponents: (value.opponents ?? []).map((row) => {
      const out = { opponentId: row.opponentId, policyId: row.policyId, adjustment: row.adjustment };
      if (row.comparison) out.comparison = { summaryCode: row.comparison.summaryCode };
      return out;
    }),
    primary: value.primary,
  };
}

function annotationRow(summary, field, value, { status = 'ready' } = {}) {
  const canonicalValue = field === 'exploit' && status === 'ready'
    ? exploitCanonicalValue(value)
    : (status === 'unavailable' ? null : value);
  const valueSha256 = annotationValueSha256({ field, status, value: canonicalValue });
  return {
    evaluationId: summary.evaluationId,
    payloadSha256: summary.payloadSha256,
    field,
    status,
    value: canonicalValue,
    valueSha256,
    annotationProof: {
      id: publicProofId(`${summary.evaluationId}:${field}`),
      valueSha256,
    },
  };
}

function legacySummaryDigest(summary) {
  const keys = [
    'evaluationId', 'handNo', 'decisionId', 'status', 'street', 'spotKey', 'handClass',
    'chosen', 'recommended', 'evLossBb', 'grade', 'forced', 'source', 'explanation',
    'detailRef', 'detailSha256', 'code', 'reason',
  ];
  const canonical = {};
  for (const key of keys) if (summary[key] !== undefined) canonical[key] = summary[key];
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function exploitValue({
  opponentId = 'p1',
  policyId = 'tight-v1',
  adjustment = { bluff: 'increase', thinValue: 'hold', defense: 'decrease' },
  primary = 'p1',
} = {}) {
  return {
    opponents: [{
      opponentId,
      policyId,
      adjustment,
      comparison: { summaryCode: 'GTO_OK_EXPLOIT_MISSED' },
    }],
    primary,
  };
}

async function post(port, body, token = TOKEN) {
  const res = await fetch(`http://127.0.0.1:${port}/api/publish?token=${token}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

async function snapshotOf(port, token = TOKEN) {
  return (await fetch(`http://127.0.0.1:${port}/api/snapshot?token=${token}`)).json();
}

function collectSse(port, token = TOKEN, windowMs = 250) {
  return new Promise((resolve) => {
    let body = '';
    let settled = false;
    let request;
    const finish = () => {
      if (settled) return;
      settled = true;
      request?.destroy();
      resolve(body);
    };
    const timer = setTimeout(finish, windowMs);
    request = http.get(`http://127.0.0.1:${port}/api/events?token=${token}&after=0`, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
    });
    request.on('error', () => {
      clearTimeout(timer);
      finish();
    });
  });
}

async function withServer(dir, fn) {
  const started = await startServer({ gameDir: dir, port: 0, token: TOKEN });
  try {
    return await fn(started);
  } finally {
    await started.close();
  }
}

// --- C2: exploit 게이트의 권위는 엔진 state.json이다 (S1) ---

test('C2: a published view cannot open the exploit gate — one POST or two', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, { gameOver: false });
  const summary = summaryOf();
  await withServer(dir, async ({ port }) => {
    assert.equal((await post(port, { publishId: 1, training: [summary] })).status, 200);

    const exploit = annotationRow(summary, 'exploit', exploitValue());
    const sameRequest = await post(port, {
      publishId: 2,
      view: { handNo: 1, gameOver: true, toAct: null, seats: [] },
      trainingAnnotations: [exploit],
    });
    assert.equal(sameRequest.status, 409);
    assert.equal(sameRequest.json.code, 'EXPLOIT_BEFORE_GAMEOVER');

    const viewOnly = await post(port, {
      publishId: 2,
      view: { handNo: 1, gameOver: true, toAct: null, seats: [] },
    });
    assert.equal(viewOnly.status, 200);
    const afterView = await post(port, { publishId: 3, trainingAnnotations: [exploit] });
    assert.equal(afterView.status, 409);
    assert.equal(afterView.json.code, 'EXPLOIT_BEFORE_GAMEOVER');

    const snap = await snapshotOf(port);
    assert.equal((snap.trainingAnnotations ?? []).some((row) => row.field === 'exploit'), false);
  });
});

test('C2: an unreadable engine state fails closed — absent, directory, symlink', async () => {
  const summary = summaryOf();
  const exploit = annotationRow(summary, 'exploit', exploitValue());

  const absent = tmpDir();
  writeSecurityFixtures(absent, { gameOver: true });
  fs.rmSync(path.join(absent, 'state.json'));

  const asDirectory = tmpDir();
  writeSecurityFixtures(asDirectory, { gameOver: true });
  fs.rmSync(path.join(asDirectory, 'state.json'));
  fs.mkdirSync(path.join(asDirectory, 'state.json'));

  const viaSymlink = tmpDir();
  writeSecurityFixtures(viaSymlink, { gameOver: true });
  const outside = tmpDir();
  const target = path.join(outside, 'state.json');
  fs.writeFileSync(target, JSON.stringify({ gameOver: true }));
  fs.rmSync(path.join(viaSymlink, 'state.json'));
  fs.symlinkSync(target, path.join(viaSymlink, 'state.json'));

  const corrupt = tmpDir();
  writeSecurityFixtures(corrupt, { gameOver: true });
  fs.writeFileSync(path.join(corrupt, 'state.json'), '{not json');

  const partial = tmpDir();
  writeSecurityFixtures(partial, { gameOver: true });
  fs.writeFileSync(path.join(partial, 'state.json'), JSON.stringify({ gameOver: true }));

  const staleSession = tmpDir();
  writeSecurityFixtures(staleSession, { gameOver: true, state: { sessionToken: 'other-session' } });

  for (const dir of [absent, asDirectory, viaSymlink, corrupt, partial, staleSession]) {
    await withServer(dir, async ({ port }) => {
      assert.equal((await post(port, { publishId: 1, training: [summary] })).status, 200);
      const denied = await post(port, { publishId: 2, trainingAnnotations: [exploit] });
      assert.equal(denied.status, 409, dir);
      assert.equal(denied.json.code, 'EXPLOIT_BEFORE_GAMEOVER', dir);
    });
  }
});

test('C2: the engine gameOver flag alone opens the gate — no view needed', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, { gameOver: true });
  const summary = summaryOf();
  await withServer(dir, async ({ port }) => {
    assert.equal((await post(port, { publishId: 1, training: [summary] })).status, 200);
    const accepted = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'exploit', exploitValue())],
    });
    assert.equal(accepted.status, 200);
    const snap = await snapshotOf(port);
    assert.equal(snap.view, null);
    assert.equal((snap.trainingAnnotations ?? []).some((row) => row.field === 'exploit'), true);
  });
});

test('C2: canonical engine abort is a terminal gameOver state', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, {
    gameOver: true,
    hands: [],
    state: { handNo: 0, lastHand: null, result: 'abort' },
  });
  const summary = summaryOf();
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary] });
    const accepted = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'exploit', exploitValue())],
    });
    assert.equal(accepted.status, 200);
  });
});

test('C2: a persisted exploit annotation is dropped while the engine is not over', async () => {
  const summary = summaryOf();
  const stored = annotationRow(summary, 'exploit', exploitValue());
  delete stored.annotationProof;

  const running = tmpDir();
  writeSecurityFixtures(running, { gameOver: false });
  fs.writeFileSync(path.join(running, 'ui-snapshot.json'), JSON.stringify({
    revision: 2,
    publishId: 2,
    view: { handNo: 1, gameOver: true, toAct: null, seats: [] },
    training: [summary],
    trainingAnnotations: [stored],
    history: [],
  }));
  await withServer(running, async ({ port }) => {
    const snap = await snapshotOf(port);
    assert.equal((snap.trainingAnnotations ?? []).length, 0);
  });

  const over = tmpDir();
  writeSecurityFixtures(over, { gameOver: true });
  fs.writeFileSync(path.join(over, 'ui-snapshot.json'), JSON.stringify({
    revision: 2,
    publishId: 2,
    view: null,
    training: [summary],
    trainingAnnotations: [stored],
    history: [],
  }));
  await withServer(over, async ({ port }) => {
    const snap = await snapshotOf(port);
    assert.equal((snap.trainingAnnotations ?? []).length, 1);
  });
});

// --- C1: deny 목록은 게시자 입력에 의존하지 않는다 ---

test('T7: explanation containing SelfMirror is FORBIDDEN_LITERAL', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, {
    hands: [handRecordFixture(1, { holes: { user: ['Ah', 'Kh'] } })],
    players: [
      { playerId: 'user' },
      {
        playerId: 'p1',
        archetype: 'SelfMirror',
        policy: { policyId: FIXTURE_POLICY_ID, configDigest: FIXTURE_CONFIG_DIGEST },
      },
    ],
  });
  const summary = summaryOf();
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary] });
    const denied = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', '상대는 SelfMirror 이다')],
    });
    assert.equal(denied.status, 400);
    assert.equal(denied.json.code, 'FORBIDDEN_LITERAL');
  });
});

test('C1: nested policy literals are denied', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, { hands: [handRecordFixture(1, { holes: { user: ['Ah', 'Kh'] } })] });
  const summary = summaryOf();
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary] });
    for (const leak of [FIXTURE_POLICY_ID, FIXTURE_CONFIG_DIGEST]) {
      const denied = await post(port, {
        publishId: 2,
        trainingAnnotations: [annotationRow(summary, 'explanation', `상대 정책은 ${leak} 이다`)],
      });
      assert.equal(denied.status, 400, leak);
      assert.equal(denied.json.code, 'FORBIDDEN_LITERAL', leak);
    }
    const snap = await snapshotOf(port);
    assert.equal((snap.trainingAnnotations ?? []).length, 0);
  });
});

test('C1: the deny list is the union over every hand, and ignores the publisher handNo', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, {
    hands: [
      handRecordFixture(1, { holes: { user: ['Ah', 'Kh'], p1: ['7c', '2d'] } }),
      handRecordFixture(2, {
        holes: { user: ['Qs', 'Qd'], p1: ['9s', '9h'] },
        reveals: [{ playerId: 'p1', cards: ['9s', '9h'] }],
      }),
      handRecordFixture(3, { holes: { user: ['3c', '4c'], p1: ['Td', 'Jd'] } }),
    ],
  });
  const first = summaryOf({ decisionId: 'd-1-preflop-0', handNo: 1 });
  const second = summaryOf({ decisionId: 'd-2-preflop-0', handNo: 2 });
  const third = summaryOf({ decisionId: 'd-3-preflop-0', handNo: 3 });
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, training: [first, second, third] });

    const late = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(first, 'explanation', '상대는 7c를 들고 있었다')],
    });
    assert.equal(late.status, 400);
    assert.equal(late.json.code, 'FORBIDDEN_LITERAL');

    // 같은 POST에 handNo 3을 주장하는 machine item을 실어도 결과는 같다.
    const forgedHandNo = summaryOf({ decisionId: 'd-4-preflop-0', handNo: 3 });
    const withForgedItem = await post(port, {
      publishId: 2,
      training: [forgedHandNo],
      trainingAnnotations: [annotationRow(forgedHandNo, 'explanation', '상대는 7c를 들고 있었다')],
    });
    assert.equal(withForgedItem.status, 400);
    assert.equal(withForgedItem.json.code, 'FORBIDDEN_LITERAL');

    // showdown으로 공개된 카드는 오탐이 아니다.
    const revealed = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(second, 'explanation', '보여준 9s는 공개 정보다')],
    });
    assert.equal(revealed.status, 200);
  });
});

test('C1: engine seed, absolute paths and store markers are denied', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, { hands: [handRecordFixture(1, { holes: { user: ['Ah', 'Kh'] } })] });
  const summary = summaryOf();
  const other = summaryOf({ decisionId: 'd-2-preflop-0', handNo: 1 });
  const third = summaryOf({ decisionId: 'd-3-preflop-0', handNo: 1 });
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary, other, third] });
    const cases = [
      [summary, `시드 ${FIXTURE_POLICY_SEED} 유출`],
      [other, '경로 /Users/tester/game/state.json 유출'],
      [third, 'path=(/Users/tester/game/state.json) 및 .session-store/sessions/s-1 유출'],
    ];
    for (const [item, text] of cases) {
      const denied = await post(port, {
        publishId: 2,
        trainingAnnotations: [annotationRow(item, 'explanation', text)],
      });
      assert.equal(denied.status, 400, text);
      assert.equal(denied.json.code, 'FORBIDDEN_LITERAL', text);
    }
  });
});

test('C1: missing or unreadable security material fails closed with 500', async () => {
  const summary = summaryOf();
  const build = () => {
    const dir = tmpDir();
    writeSecurityFixtures(dir, {
      hands: [
        handRecordFixture(1, { holes: { user: ['Ah', 'Kh'], p1: ['7c', '2d'] } }),
        handRecordFixture(2, { holes: { user: ['Qs', 'Qd'], p1: ['9s', '9h'] } }),
        handRecordFixture(3, { holes: { user: ['3c', '4c'], p1: ['Td', 'Jd'] } }),
      ],
    });
    return dir;
  };

  const noPlayers = build();
  fs.rmSync(path.join(noPlayers, 'players.json'));
  const badPlayers = build();
  fs.writeFileSync(path.join(badPlayers, 'players.json'), '{broken');
  const noState = build();
  fs.rmSync(path.join(noState, 'state.json'));
  const noHands = build();
  fs.rmSync(path.join(noHands, 'hands'), { recursive: true });
  const missingHand = build();
  fs.rmSync(handFilePath(missingHand, 1));
  const brokenHand = build();
  fs.writeFileSync(handFilePath(brokenHand, 2), 'not json');
  const emptyPlayers = build();
  fs.writeFileSync(path.join(emptyPlayers, 'players.json'), JSON.stringify([{ playerId: 'user' }]));
  fs.writeFileSync(path.join(emptyPlayers, 'state.json'), JSON.stringify({ gameOver: false }));
  for (const record of [1, 2, 3]) fs.rmSync(handFilePath(emptyPlayers, record));

  for (const dir of [noPlayers, badPlayers, noState, noHands, missingHand, brokenHand, emptyPlayers]) {
    await withServer(dir, async ({ port }) => {
      await post(port, { publishId: 1, training: [summary] });
      const denied = await post(port, {
        publishId: 2,
        trainingAnnotations: [annotationRow(summary, 'explanation', '아무 문제 없는 해설')],
      });
      assert.equal(denied.status, 500, dir);
      assert.equal(denied.json.code, 'FORBIDDEN_LITERAL_UNAVAILABLE', dir);
    });
  }
});

test('C1: parseable but incomplete security schemas fail closed', async () => {
  const summary = summaryOf();
  const cases = [];

  const stringCards = tmpDir();
  writeSecurityFixtures(stringCards, {
    handInProgress: { handNo: 2, holes: { user: ['Ah', 'Kh'], p1: 'Qs' } },
  });
  cases.push(stringCards);

  const nestedPolicy = tmpDir();
  writeSecurityFixtures(nestedPolicy, {
    players: [
      { playerId: 'user' },
      { playerId: 'p1', policy: { policyId: { nested: 'secret-policy' } } },
    ],
  });
  cases.push(nestedPolicy);

  const archiveMismatch = tmpDir();
  writeSecurityFixtures(archiveMismatch, {
    hands: [
      handRecordFixture(1, { holes: { user: ['Ah', 'Kh'] } }),
      handRecordFixture(2, { holes: { user: ['Qs', 'Qd'], p1: ['9s', '9h'] } }),
    ],
  });
  fs.writeFileSync(handFilePath(archiveMismatch, 2), JSON.stringify(
    handRecordFixture(3, { holes: { user: ['Qs', 'Qd'], p1: ['9s', '9h'] } }),
  ));
  cases.push(archiveMismatch);

  const forgedReveal = tmpDir();
  writeSecurityFixtures(forgedReveal, {
    hands: [handRecordFixture(1, {
      holes: { user: ['Ah', 'Kh'], p1: ['7c', '2d'] },
      reveals: [{ playerId: 'user', cards: ['7c', '2d'] }],
    })],
  });
  cases.push(forgedReveal);

  const duplicateCards = tmpDir();
  writeSecurityFixtures(duplicateCards, {
    hands: [handRecordFixture(1, { holes: { user: ['Ah', 'Kh'], p1: ['Ah', '2d'] } })],
  });
  cases.push(duplicateCards);

  const ghostParticipant = tmpDir();
  writeSecurityFixtures(ghostParticipant, {
    handInProgress: { handNo: 2, holes: { user: ['Ah', 'Kh'], ghost: ['Qs', 'Qd'] } },
  });
  cases.push(ghostParticipant);

  const boardOverlap = tmpDir();
  writeSecurityFixtures(boardOverlap, {
    handInProgress: {
      handNo: 2,
      holes: { user: ['Ah', 'Kh'], p1: ['7c', '2d'] },
      board: ['7c'],
      deck: [],
    },
  });
  cases.push(boardOverlap);

  const deckOverlap = tmpDir();
  writeSecurityFixtures(deckOverlap, {
    handInProgress: {
      handNo: 2,
      holes: { user: ['Ah', 'Kh'], p1: ['7c', '2d'] },
      board: [],
      deck: ['7c'],
    },
  });
  cases.push(deckOverlap);

  const phaseMismatch = tmpDir();
  writeSecurityFixtures(phaseMismatch, {
    handInProgress: { handNo: 2, holes: { user: ['Ah', 'Kh'], p1: ['7c', '2d'] } },
    state: { phase: 'idle' },
  });
  cases.push(phaseMismatch);

  const handNoMismatch = tmpDir();
  writeSecurityFixtures(handNoMismatch, {
    hands: [handRecordFixture(1)],
    state: { handNo: 2 },
  });
  cases.push(handNoMismatch);

  const tokenMismatch = tmpDir();
  writeSecurityFixtures(tokenMismatch, { state: { sessionToken: 'other-session' } });
  cases.push(tokenMismatch);

  for (const dir of cases) {
    await withServer(dir, async ({ port }) => {
      await post(port, { publishId: 1, training: [summary] });
      const denied = await post(port, {
        publishId: 2,
        trainingAnnotations: [annotationRow(summary, 'explanation', 'schema 누락을 통과하면 안 된다')],
      });
      assert.equal(denied.status, 500, dir);
      assert.equal(denied.json.code, 'FORBIDDEN_LITERAL_UNAVAILABLE', dir);
    });
  }
});

test('C1: the deny list is never cached — a new in-progress hole card is denied at once', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, { hands: [handRecordFixture(1, { holes: { user: ['Ah', 'Kh'], p1: ['7c', '2d'] } })] });
  const first = summaryOf({ decisionId: 'd-1-preflop-0', handNo: 1 });
  const second = summaryOf({ decisionId: 'd-2-preflop-0', handNo: 2 });
  const handsMtime = fs.statSync(path.join(dir, 'hands')).mtimeMs;
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, training: [first, second] });
    const clean = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(first, 'explanation', 'Qd는 아직 아무 데도 없다')],
    });
    assert.equal(clean.status, 200);

    // hands/는 그대로 두고 state.json의 진행 중 핸드만 바꾼다.
    writeSecurityFixtures(dir, {
      hands: [handRecordFixture(1, { holes: { user: ['Ah', 'Kh'], p1: ['7c', '2d'] } })],
      handInProgress: { handNo: 2, holes: { user: ['2h', '3h'], p1: ['Qd', 'Js'] } },
    });
    assert.equal(fs.statSync(path.join(dir, 'hands')).mtimeMs, handsMtime);

    const denied = await post(port, {
      publishId: 3,
      trainingAnnotations: [annotationRow(second, 'explanation', '상대가 Qd를 들고 있다')],
    });
    assert.equal(denied.status, 400);
    assert.equal(denied.json.code, 'FORBIDDEN_LITERAL');
  });
});

test('C1: a clean explanation with every material present is accepted', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, { hands: [handRecordFixture(1, { holes: { user: ['Ah', 'Kh'], p1: ['7c', '2d'] } })] });
  const summary = summaryOf();
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary] });
    const accepted = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', '레인지 상단으로 밸류를 뽑는 스팟이다')],
    });
    assert.equal(accepted.status, 200);
    const snap = await snapshotOf(port);
    assert.equal(snap.trainingAnnotations.length, 1);
  });
});

test('C1: hand-10000.json remains a canonical security source', { timeout: 20_000 }, async () => {
  const dir = tmpDir();
  const hands = Array.from({ length: 10_000 }, (_, index) => handRecordFixture(index + 1, {
    holes: index === 9_999
      ? { user: ['Ah', 'Kh'], p1: ['As', 'Ks'] }
      : { user: ['Ah', 'Kh'] },
  }));
  writeSecurityFixtures(dir, { hands });
  const summary = summaryOf();
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary] });
    const denied = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', '마지막 상대 카드는 As다')],
    });
    assert.equal(denied.status, 400);
    assert.equal(denied.json.code, 'FORBIDDEN_LITERAL');
  });
});

// --- M1: 투영은 identity·detail·adjustment를 검사한다 ---

test('M1: evaluationId grammar and detail proofs are contract-checked in the projection', () => {
  const summary = summaryOf();
  const other = summaryOf({ decisionId: 'd-9-preflop-0' });
  const throwsMismatch = (item, label) => assert.throws(
    () => projectTrainingSummary(item),
    (error) => error.code === 'TRAINING_PROOF_MISMATCH',
    label,
  );
  throwsMismatch({ ...summary, evaluationId: '__proto__' }, '__proto__');
  throwsMismatch({ ...summary, evaluationId: 'not-an-evaluation-id' }, 'grammar');
  throwsMismatch({ ...summary, detailRef: { policySeed: 'x' } }, 'object detailRef');
  throwsMismatch({ ...summary, detailSha256: { configDigest: 'x' } }, 'object detailSha256');
  throwsMismatch({ ...summary, detailSha256: null }, 'null detailSha256');
  throwsMismatch({ ...summary, detailRef: 'zz'.repeat(32) }, 'non-hex detailRef');
  throwsMismatch(
    { ...summary, detailRef: detailRefOf(other.evaluationId) },
    'detailRef bound to another evaluation',
  );
  const evaluationWithoutDetail = { ...summary };
  for (const key of ['handNo', 'detailRef', 'detailSha256', 'payloadSha256', 'recommendedTruncated']) {
    delete evaluationWithoutDetail[key];
  }
  const withoutDigest = toPublicSummary(evaluationWithoutDetail, { handNo: 1 });
  assert.equal(Object.hasOwn(withoutDigest, 'detailSha256'), false);
  assert.equal(projectTrainingSummary(summary).detailRef, detailRefOf(summary.evaluationId));
});

test('M1: the exploit adjustment vocabulary is closed and prototype-free', () => {
  const summary = summaryOf();
  const rowFor = (adjustment, primary = 'p1') => ({
    evaluationId: summary.evaluationId,
    payloadSha256: summary.payloadSha256,
    field: 'exploit',
    status: 'ready',
    value: exploitValue({ adjustment, primary }),
  });
  const throwsMismatch = (row, label) => assert.throws(
    () => projectTrainingAnnotation(row),
    (error) => error.code === 'ANNOTATION_PROOF_MISMATCH',
    label,
  );
  throwsMismatch(rowFor({ configDigest: 'x', bluff: 'increase' }), 'unknown key');
  throwsMismatch(rowFor({ bluff: 'lots' }), 'unknown level');
  throwsMismatch(rowFor({ bluff: null }), 'null level');
  throwsMismatch(rowFor({ bluff: 'increase' }), 'incomplete adjustment');
  throwsMismatch(rowFor(JSON.parse('{"__proto__":"increase"}')), '__proto__ key');
  throwsMismatch(rowFor({ bluff: 'increase' }, 'ghost'), 'primary outside opponents');
  throwsMismatch({ ...rowFor({ bluff: 'increase' }), value: { opponents: null, primary: null } }, 'null opponents');
  throwsMismatch({ ...rowFor({ bluff: 'increase' }), value: { opponents: [], primary: null } }, 'empty opponents');
  throwsMismatch({
    ...rowFor({ bluff: 'increase' }),
    value: { opponents: [{ opponentId: 'p1', policyId: null, adjustment: null }], primary: 'p1' },
  }, 'null exploit leaves');

  const projected = projectTrainingAnnotation(rowFor({ bluff: 'increase', thinValue: 'hold', defense: 'decrease' }));
  assert.equal(projected.value.opponents[0].adjustment.bluff, 'increase');
  assert.equal(Object.getPrototypeOf(projected.value.opponents[0].adjustment), null);
  assert.equal(Object.prototype.explanation, undefined);
  assert.equal({}.increase, undefined);
});

test('M1: forged identity and detail leaves are rejected at the server, snapshot and SSE', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, { gameOver: true, hands: [handRecordFixture(1, { holes: { user: ['Ah', 'Kh'] } })] });
  const summary = summaryOf();
  const other = summaryOf({ decisionId: 'd-9-preflop-0' });
  const forge = (patch) => {
    const item = { ...summary, ...patch };
    delete item.payloadSha256;
    return { ...item, payloadSha256: trainingPayloadSha256(item) };
  };
  await withServer(dir, async ({ port }) => {
    const cases = [
      forge({ detailRef: { policySeed: 'x' } }),
      forge({ detailSha256: { configDigest: 'x' } }),
      forge({ evaluationId: '__proto__' }),
      forge({ evaluationId: 'not-an-evaluation-id' }),
      forge({ detailRef: detailRefOf(other.evaluationId), detailSha256: 'cd'.repeat(32) }),
    ];
    let publishId = 1;
    for (const item of cases) {
      publishId += 1;
      const denied = await post(port, { publishId, training: [item] });
      assert.equal(denied.status, 400, JSON.stringify(item.evaluationId));
      assert.equal(denied.json.code, 'TRAINING_PROOF_MISMATCH', JSON.stringify(item.evaluationId));
    }
    const snap = await snapshotOf(port);
    assert.equal((snap.training ?? []).length, 0);
    assert.equal(JSON.stringify(snap).includes('policySeed'), false);

    await post(port, { publishId: 20, training: [summary] });
    const badAdjustment = await post(port, {
      publishId: 21,
      trainingAnnotations: [annotationRow(summary, 'exploit', exploitValue({
        adjustment: { configDigest: 'x', bluff: 'increase' },
      }))],
    });
    assert.equal(badAdjustment.status, 400);
    assert.equal(badAdjustment.json.code, 'ANNOTATION_PROOF_MISMATCH');

    const badPrimary = await post(port, {
      publishId: 21,
      trainingAnnotations: [annotationRow(summary, 'exploit', exploitValue({ primary: 'ghost' }))],
    });
    assert.equal(badPrimary.status, 400);
    assert.equal(badPrimary.json.code, 'ANNOTATION_PROOF_MISMATCH');

    const sse = await collectSse(port);
    assert.equal(sse.includes('policySeed'), false);
    assert.equal(sse.includes('configDigest'), false);
    assert.equal(Object.prototype.explanation, undefined);
  });
});

// --- M4: 복원된 history는 live merge와 같은 다섯 술어를 통과한 재투영이다 ---

function seedSnapshot(dir, { training = [], trainingAnnotations = [], history = [], view = null, coach = [], review }) {
  fs.writeFileSync(path.join(dir, 'ui-snapshot.json'), JSON.stringify({
    revision: history.length + 1,
    publishId: history.length + 1,
    view,
    log: [],
    coach,
    training,
    trainingAnnotations,
    history,
    ...(review === undefined ? {} : { review }),
  }));
}

function storedRow(summary, field, value, options) {
  const row = annotationRow(summary, field, value, options);
  delete row.annotationProof;
  return row;
}

test('M4: a v1 history payload is reprojected before it is replayed', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, { hands: [handRecordFixture(1, { holes: { user: ['Ah', 'Kh'] } })] });
  const summary = summaryOf();
  const legacyItem = {
    ...summary,
    chosen: { action: 'raise', sizeBb: 2.5, frequency: 1, evBb: null, policySeed: 'LEAKED-SEED' },
    source: { id: 'local-preflop-baseline', version: '1.0.0', path: '/Users/tester/secret.json' },
  };
  seedSnapshot(dir, {
    training: [summary],
    history: [
      { revision: 1, at: '2026-01-01T00:00:00.000Z', payload: { training: [legacyItem] } },
    ],
  });
  await withServer(dir, async ({ port }) => {
    const sse = await collectSse(port);
    assert.equal(sse.includes('LEAKED-SEED'), false);
    assert.equal(sse.includes('/Users/tester/secret.json'), false);
    assert.equal(sse.includes(summary.evaluationId), true);
  });
});

test('M4: history annotations must clear all five predicates to be replayed', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, {
    hands: [handRecordFixture(1, { holes: { user: ['Ah', 'Kh'], p1: ['7c', '2d'] } })],
  });
  const summary = summaryOf();
  const kept = storedRow(summary, 'explanation', '남아야 하는 해설');

  const deniedLiteral = storedRow(summary, 'explanation', `정책 ${FIXTURE_POLICY_ID} 유출`);
  const exploitRow = storedRow(summary, 'exploit', exploitValue());
  const missingPayload = { ...storedRow(summary, 'explanation', '결박 없는 해설') };
  delete missingPayload.payloadSha256;
  const wrongPayload = { ...storedRow(summary, 'explanation', '다른 결박'), payloadSha256: 'ff'.repeat(32) };
  const forgedValueSha = { ...storedRow(summary, 'explanation', '위조된 digest'), valueSha256: 'ff'.repeat(32) };
  const staleValue = storedRow(summary, 'explanation', '최종 상태에 없는 과거 값');
  const orphanRow = storedRow({ ...summary, evaluationId: evaluationId('d-8-preflop-0') }, 'explanation', '고아 해설');

  seedSnapshot(dir, {
    training: [summary],
    trainingAnnotations: [kept],
    history: [
      { revision: 1, at: '2026-01-01T00:00:00.000Z', payload: { trainingAnnotations: [kept] } },
      {
        revision: 2,
        at: '2026-01-01T00:00:01.000Z',
        payload: {
          trainingAnnotations: [
            deniedLiteral, exploitRow, missingPayload, wrongPayload,
            forgedValueSha, staleValue, orphanRow,
          ],
        },
      },
    ],
  });

  await withServer(dir, async ({ port }) => {
    const sse = await collectSse(port);
    assert.equal(sse.includes('남아야 하는 해설'), true);
    for (const leak of [
      FIXTURE_POLICY_ID, 'exploit', '결박 없는 해설', '다른 결박',
      '위조된 digest', '최종 상태에 없는 과거 값', '고아 해설',
    ]) {
      assert.equal(sse.includes(leak), false, leak);
    }
    const snap = await snapshotOf(port);
    assert.equal(snap.trainingAnnotations.length, 1);
    assert.equal(snap.trainingAnnotations[0].value, '남아야 하는 해설');
  });
});

test('M4: a history machine item absent from the final training list is dropped', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, { hands: [handRecordFixture(1, { holes: { user: ['Ah', 'Kh'] } })] });
  const summary = summaryOf();
  const ghost = summaryOf({ decisionId: 'd-7-preflop-0', handNo: 7 });
  const rewritten = { ...summary, grade: 'off-policy' };
  rewritten.payloadSha256 = trainingPayloadSha256(rewritten);
  seedSnapshot(dir, {
    training: [summary],
    history: [
      { revision: 1, at: '2026-01-01T00:00:00.000Z', payload: { training: [summary] } },
      { revision: 2, at: '2026-01-01T00:00:01.000Z', payload: { training: [ghost, rewritten] } },
    ],
  });
  await withServer(dir, async ({ port }) => {
    const sse = await collectSse(port);
    assert.equal(sse.includes(summary.evaluationId), true);
    assert.equal(sse.includes(ghost.evaluationId), false);
    assert.equal(sse.includes('off-policy'), false);
  });
});

test('M4: forged final digests and conflicting duplicate set-once rows are dropped', async () => {
  const summary = summaryOf();
  const forged = { ...summary, grade: 'off-policy', payloadSha256: summary.payloadSha256 };
  const conflicting = { ...summary, grade: 'mixed' };
  conflicting.payloadSha256 = trainingPayloadSha256(conflicting);

  const forgedDir = tmpDir();
  writeSecurityFixtures(forgedDir);
  seedSnapshot(forgedDir, {
    training: [forged],
    history: [{ revision: 1, payload: { training: [forged] } }],
  });
  await withServer(forgedDir, async ({ port }) => {
    const snap = await snapshotOf(port);
    assert.equal(snap.training.length, 0);
    const sse = await collectSse(port);
    assert.equal(sse.includes('off-policy'), false);
  });

  const duplicateDir = tmpDir();
  writeSecurityFixtures(duplicateDir);
  const ready = storedRow(summary, 'explanation', '첫 값');
  const conflict = storedRow(summary, 'explanation', '둘째 값');
  seedSnapshot(duplicateDir, {
    training: [summary, conflicting],
    trainingAnnotations: [ready, conflict],
    history: [{ revision: 1, payload: { training: [summary], trainingAnnotations: [ready] } }],
  });
  await withServer(duplicateDir, async ({ port }) => {
    const snap = await snapshotOf(port);
    assert.equal(snap.training.length, 0);
    assert.equal(snap.trainingAnnotations.length, 0);
    const sse = await collectSse(port);
    assert.equal(sse.includes('첫 값'), false);
  });

  const outerMismatchDir = tmpDir();
  writeSecurityFixtures(outerMismatchDir);
  const otherId = evaluationId('d-9-preflop-0');
  seedSnapshot(outerMismatchDir, { training: [summary] });
  const raw = JSON.parse(fs.readFileSync(path.join(outerMismatchDir, 'ui-snapshot.json'), 'utf8'));
  raw.trainingAnnotations = { [otherId]: { explanation: ready } };
  fs.writeFileSync(path.join(outerMismatchDir, 'ui-snapshot.json'), JSON.stringify(raw));
  await withServer(outerMismatchDir, async ({ port }) => {
    assert.equal((await snapshotOf(port)).trainingAnnotations.length, 0);
  });
});

test('M4: unsigned legacy text and every duplicate final authority key are dropped', async () => {
  const summary = summaryOf();

  const unsignedLegacyDir = tmpDir();
  writeSecurityFixtures(unsignedLegacyDir);
  seedSnapshot(unsignedLegacyDir, { training: [{ ...summary, explanation: 'digest에 없는 해설' }] });
  await withServer(unsignedLegacyDir, async ({ port }) => {
    const snap = await snapshotOf(port);
    assert.equal(snap.training.length, 1);
    assert.equal(snap.trainingAnnotations.length, 0);
  });

  const forgedLegacyDir = tmpDir();
  writeSecurityFixtures(forgedLegacyDir);
  const forgedLegacy = { ...summary, explanation: '공식 provenance 없는 legacy 해설' };
  forgedLegacy.payloadSha256 = legacySummaryDigest(forgedLegacy);
  seedSnapshot(forgedLegacyDir, { training: [forgedLegacy] });
  await withServer(forgedLegacyDir, async ({ port }) => {
    const snap = await snapshotOf(port);
    assert.equal(snap.training.length, 0);
    assert.equal(snap.trainingAnnotations.length, 0);
  });

  const invalidFirstDir = tmpDir();
  writeSecurityFixtures(invalidFirstDir);
  const invalid = { ...summary, payloadSha256: 'ff'.repeat(32) };
  seedSnapshot(invalidFirstDir, { training: [invalid, summary] });
  await withServer(invalidFirstDir, async ({ port }) => {
    assert.equal((await snapshotOf(port)).training.length, 0);
  });

  const validFirstDir = tmpDir();
  writeSecurityFixtures(validFirstDir);
  seedSnapshot(validFirstDir, { training: [summary, invalid] });
  await withServer(validFirstDir, async ({ port }) => {
    assert.equal((await snapshotOf(port)).training.length, 0);
  });

  const duplicateAnnotationDir = tmpDir();
  writeSecurityFixtures(duplicateAnnotationDir);
  const ready = storedRow(summary, 'explanation', '동일 값');
  seedSnapshot(duplicateAnnotationDir, {
    training: [summary],
    trainingAnnotations: [ready, { ...ready }],
  });
  await withServer(duplicateAnnotationDir, async ({ port }) => {
    assert.equal((await snapshotOf(port)).trainingAnnotations.length, 0);
  });

  const malformedOuterDir = tmpDir();
  writeSecurityFixtures(malformedOuterDir);
  const legacy = { ...summary, explanation: 'authority가 증명한 구 해설' };
  legacy.payloadSha256 = legacySummaryDigest(legacy);
  fs.mkdirSync(path.join(malformedOuterDir, 'training'), { recursive: true });
  fs.writeFileSync(
    path.join(malformedOuterDir, 'training', '.training-authority.json'),
    JSON.stringify({ schemaVersion: 1 }),
  );
  seedSnapshot(malformedOuterDir, { training: [legacy] });
  const raw = JSON.parse(fs.readFileSync(path.join(malformedOuterDir, 'ui-snapshot.json'), 'utf8'));
  raw.trainingAnnotations = { [summary.evaluationId]: { explanation: null } };
  fs.writeFileSync(path.join(malformedOuterDir, 'ui-snapshot.json'), JSON.stringify(raw));
  await withServer(malformedOuterDir, async ({ port }) => {
    assert.equal((await snapshotOf(port)).trainingAnnotations.length, 0);
  });
});

function replaySha(replay) {
  return createHash('sha256').update(canonicalHandReplayJson(replay)).digest('hex');
}

function foldAction(playerId, reason) {
  return {
    decisionId: `d-1-preflop-${playerId}`,
    playerId,
    action: 'fold',
    amount: null,
    street: 'preflop',
    potTotal: 150,
    callAmount: 100,
    minRaiseTo: 200,
    maxRaiseTo: 10_000,
    board: [],
    currentBet: 100,
    reason,
  };
}

function findReplay(snap, handNo) {
  return (snap.handReplays ?? []).find((row) => row.handNo === handNo);
}

test('server recomputes a completed-hand trigger from the archive', async () => {
  const dir = tmpDir();
  const record = handRecordFixture(1, {
    positions: { user: 'BTN', p1: 'SB' },
    actions: [foldAction('p1', 'secret-fold')],
    folded: ['p1'],
  });
  writeSecurityFixtures(dir, { hands: [record], config: { replayReveal: 'all' } });
  await withServer(dir, async ({ port }) => {
    const posted = await post(port, {
      publishId: 1,
      view: { handNo: 1 },
      handReplay: { handNos: [1] },
    });
    assert.equal(posted.status, 200);
    assert.deepEqual(posted.json.handReplay.stored, [1]);
    const snap = await snapshotOf(port);
    const stored = findReplay(snap, 1);
    const expected = replayRecord(record, { reveal: 'all' });
    assert.equal(replaySha(stored), replaySha(expected));
  });
});

test('in-progress, abort and future handNos mark NOT_COMPLETED and still commit the body', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, {
    hands: [handRecordFixture(1)],
    handInProgress: { handNo: 2, holes: { user: ['2h', '3h'], p1: ['4c', '5d'] } },
  });
  await withServer(dir, async ({ port }) => {
    await post(port, {
      publishId: 1,
      view: { handNo: 2, toAct: 'user', legal: { decisionId: 'd-2-preflop-0' } },
    });
    const actionRes = await fetch(`http://127.0.0.1:${port}/api/action?token=${TOKEN}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decisionId: 'd-2-preflop-0', requestId: 'ack-1', action: 'call' }),
    });
    assert.equal(actionRes.status, 200);
    await actionRes.text();
    const receipt = JSON.parse(fs.readFileSync(path.join(dir, 'ui-action-receipt.json'), 'utf8'));
    const posted = await post(port, {
      publishId: 2,
      view: { handNo: 2, toAct: 'p1', legal: { decisionId: 'd-2-preflop-0' } },
      events: [{ seq: 9, visibility: 'public', type: 'street', street: 'flop' }],
      actionAck: {
        gameEpoch: receipt.gameEpoch,
        decisionId: receipt.decisionId,
        requestId: receipt.requestId,
        digest: receipt.digest,
        phase: 'rejected',
        reason: 'ILLEGAL_ACTION',
      },
      handReplay: { handNos: [2] },
    });
    assert.equal(posted.status, 200);
    assert.deepEqual(posted.json.handReplay.markers, [{ handNo: 2, reason: 'REPLAY_NOT_COMPLETED' }]);
    const snap = await snapshotOf(port);
    assert.equal(snap.view.toAct, 'p1');
    assert.equal(snap.log.some((entry) => entry.type === 'street'), true);
    assert.equal(findReplay(snap, 2).unavailable, true);
    const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'ui-snapshot.json'), 'utf8'));
    assert.equal(persisted.lastActionAck.requestId, 'ack-1');
  });

  const aborted = tmpDir();
  writeSecurityFixtures(aborted, {
    gameOver: true,
    hands: [handRecordFixture(1)],
    state: { result: 'abort', handNo: 2, hand: null, phase: 'idle' },
  });
  await withServer(aborted, async ({ port }) => {
    const posted = await post(port, {
      publishId: 1,
      view: { aborted: true },
      events: [{ seq: 1, visibility: 'public', type: 'hand_start', handNo: 1 }],
      handReplay: { handNos: [2, 99] },
    });
    assert.equal(posted.status, 200);
    assert.deepEqual(
      posted.json.handReplay.markers.map((row) => row.handNo).sort((a, b) => a - b),
      [2, 99],
    );
    assert.ok(posted.json.handReplay.markers.every((row) => row.reason === 'REPLAY_NOT_COMPLETED'));
    const snap = await snapshotOf(port);
    assert.equal(snap.view.aborted, true);
    assert.equal(snap.log[0].type, 'hand_start');
  });
});

test('{handNos:[]} is a 200 no-op', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, { hands: [handRecordFixture(1)] });
  await withServer(dir, async ({ port }) => {
    const posted = await post(port, {
      publishId: 1,
      view: { idle: true },
      handReplay: { handNos: [] },
    });
    assert.equal(posted.status, 200);
    const snap = await snapshotOf(port);
    assert.equal(snap.view.idle, true);
    assert.equal((snap.handReplays ?? []).length, 0);
  });
});

test('corrupt state.json marks every trigger UNAVAILABLE without rejecting the body', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, { hands: [handRecordFixture(1)] });
  fs.writeFileSync(path.join(dir, 'state.json'), '{broken');
  await withServer(dir, async ({ port }) => {
    const posted = await post(port, {
      publishId: 1,
      view: { kept: true },
      handReplay: { handNos: [1, 2] },
    });
    assert.equal(posted.status, 200);
    assert.deepEqual(posted.json.handReplay.markers.map((row) => row.reason), [
      'REPLAY_UNAVAILABLE',
      'REPLAY_UNAVAILABLE',
    ]);
    assert.equal((await snapshotOf(port)).view.kept, true);
  });
});

test('archive parse failure and handNo mismatch are UNAVAILABLE', async () => {
  const parseFail = tmpDir();
  writeSecurityFixtures(parseFail, { hands: [handRecordFixture(1), handRecordFixture(2)] });
  fs.mkdirSync(path.join(parseFail, 'hands'), { recursive: true });
  fs.writeFileSync(handFilePath(parseFail, 3), 'not json');
  await withServer(parseFail, async ({ port }) => {
    const posted = await post(port, { publishId: 1, view: { n: 1 }, handReplay: { handNos: [3] } });
    assert.equal(posted.status, 200);
    assert.deepEqual(posted.json.handReplay.markers, [{ handNo: 3, reason: 'REPLAY_UNAVAILABLE' }]);
  });

  const mismatch = tmpDir();
  writeSecurityFixtures(mismatch, { hands: [handRecordFixture(1), handRecordFixture(2)] });
  fs.writeFileSync(handFilePath(mismatch, 3), JSON.stringify(handRecordFixture(4)));
  await withServer(mismatch, async ({ port }) => {
    const posted = await post(port, { publishId: 1, view: { n: 1 }, handReplay: { handNos: [3] } });
    assert.equal(posted.status, 200);
    assert.deepEqual(posted.json.handReplay.markers, [{ handNo: 3, reason: 'REPLAY_UNAVAILABLE' }]);
  });
});

test('archivePending lastHand-only hands are stored', async () => {
  const dir = tmpDir();
  const record = handRecordFixture(1);
  writeSecurityFixtures(dir, { hands: [record], config: { replayReveal: 'all' } });
  fs.rmSync(handFilePath(dir, 1));
  await withServer(dir, async ({ port }) => {
    const posted = await post(port, { publishId: 1, view: { n: 1 }, handReplay: { handNos: [1] } });
    assert.equal(posted.status, 200);
    assert.deepEqual(posted.json.handReplay.stored, [1]);
    assert.equal(replaySha(findReplay(await snapshotOf(port), 1)), replaySha(replayRecord(record, { reveal: 'all' })));
  });
});

test('legacy store without replayReveal projects showdown', async () => {
  const dir = tmpDir();
  const record = handRecordFixture(1, { folded: ['p1'], actions: [foldAction('p1', 'hidden-reason')] });
  writeSecurityFixtures(dir, { hands: [record] });
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, view: { n: 1 }, handReplay: { handNos: [1] } });
    const stored = findReplay(await snapshotOf(port), 1);
    assert.equal(stored.reveal, 'showdown');
    assert.equal(replaySha(stored), replaySha(replayRecord(record, { reveal: 'showdown' })));
  });
});

test('17 handNos are BAD_HAND_REPLAY 400', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, { hands: [handRecordFixture(1)] });
  await withServer(dir, async ({ port }) => {
    const posted = await post(port, {
      publishId: 1,
      view: { shouldNotCommit: true },
      handReplay: { handNos: Array.from({ length: 17 }, (_, i) => i + 1) },
    });
    assert.equal(posted.status, 400);
    assert.equal(posted.json.code, 'BAD_HAND_REPLAY');
    const snap = await snapshotOf(port);
    assert.equal(snap.view, null);
  });
});

test('set-once: no-op, marker replacement, archive conflict', async () => {
  const dir = tmpDir();
  const first = handRecordFixture(1, { folded: ['p1'] });
  const second = handRecordFixture(2);
  writeSecurityFixtures(dir, { hands: [first, second], config: { replayReveal: 'all' } });
  await withServer(dir, async ({ port }) => {
    const stored = await post(port, { publishId: 1, view: { n: 1 }, handReplay: { handNos: [1] } });
    assert.deepEqual(stored.json.handReplay.stored, [1]);
    const again = await post(port, { publishId: 2, view: { n: 2 }, handReplay: { handNos: [1] } });
    assert.deepEqual(again.json.handReplay.stored, [1]);
    assert.deepEqual(again.json.handReplay.conflicts, []);
    const firstSha = replaySha(findReplay(await snapshotOf(port), 1));

    const marked = await post(port, { publishId: 3, view: { n: 3 }, handReplay: { handNos: [3] } });
    assert.deepEqual(marked.json.handReplay.markers, [{ handNo: 3, reason: 'REPLAY_NOT_COMPLETED' }]);
    const third = handRecordFixture(3);
    fs.writeFileSync(handFilePath(dir, 3), JSON.stringify(third));
    const engine = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    engine.lastHand = third;
    engine.handNo = 3;
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(engine));
    const replaced = await post(port, { publishId: 4, view: { n: 4 }, handReplay: { handNos: [3] } });
    assert.deepEqual(replaced.json.handReplay.stored, [3]);
    assert.equal(findReplay(await snapshotOf(port), 3).unavailable, undefined);

    const mutated = JSON.parse(fs.readFileSync(handFilePath(dir, 1), 'utf8'));
    mutated.board = ['2c', '3d', '4h'];
    fs.writeFileSync(handFilePath(dir, 1), JSON.stringify(mutated));
    const conflicted = await post(port, { publishId: 5, view: { n: 5 }, handReplay: { handNos: [1] } });
    assert.deepEqual(conflicted.json.handReplay.conflicts, [1]);
    assert.equal(replaySha(findReplay(await snapshotOf(port), 1)), firstSha);
  });
});

test('showdown projection hides folded opponent holes and reasons; posted holes are ignored', async () => {
  const dir = tmpDir();
  const record = handRecordFixture(1, {
    folded: ['p1'],
    actions: [foldAction('p1', 'secret-reason')],
  });
  writeSecurityFixtures(dir, { hands: [record], config: { replayReveal: 'showdown' } });
  await withServer(dir, async ({ port }) => {
    await post(port, {
      publishId: 1,
      view: { n: 1 },
      handReplay: { handNos: [1], holes: { p1: ['As', 'Ah'] } },
    });
    const stored = findReplay(await snapshotOf(port), 1);
    assert.equal(stored.holes.p1, undefined);
    assert.deepEqual(stored.holes.user, ['Ah', 'Kh']);
    const hidden = stored.actions.find((row) => row.playerId === 'p1');
    assert.equal(hidden.reasonKind, 'hidden');
    assert.equal('reason' in hidden, false);
    assert.equal(JSON.stringify(stored).includes('As'), false);
  });
});

test('loadUiState and history reproject: tamper replaced, lastHand-only kept, missing dropped, markers kept', async () => {
  const dir = tmpDir();
  const first = handRecordFixture(1);
  const second = handRecordFixture(2);
  writeSecurityFixtures(dir, { hands: [first, second], config: { replayReveal: 'all' } });
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, view: { n: 1 }, handReplay: { handNos: [1, 2, 99] } });
  });

  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'ui-snapshot.json'), 'utf8'));
  const list = Array.isArray(raw.handReplays)
    ? raw.handReplays
    : Object.values(raw.handReplays ?? {});
  const one = list.find((row) => row.handNo === 1);
  one.holes = { ...one.holes, p1: ['As', 'Ah'] };
  fs.writeFileSync(path.join(dir, 'ui-snapshot.json'), JSON.stringify(raw));
  fs.rmSync(handFilePath(dir, 2));

  await withServer(dir, async ({ port }) => {
    const snap = await snapshotOf(port);
    const restoredOne = findReplay(snap, 1);
    assert.equal(replaySha(restoredOne), replaySha(replayRecord(first, { reveal: 'all' })));
    assert.equal(JSON.stringify(restoredOne.holes).includes('As'), false);
    assert.equal(findReplay(snap, 2)?.handNo, 2);
    assert.equal(findReplay(snap, 99)?.unavailable, true);
    const sse = await collectSse(port, TOKEN, 400);
    assert.equal(sse.includes('As'), false);
  });

  fs.rmSync(handFilePath(dir, 1));
  const engine = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  engine.lastHand = second;
  engine.handNo = 2;
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(engine));
  await withServer(dir, async ({ port }) => {
    const snap = await snapshotOf(port);
    assert.equal(findReplay(snap, 1), undefined);
    assert.equal(findReplay(snap, 2)?.handNo, 2);
    assert.equal(findReplay(snap, 99)?.unavailable, true);
  });
});

test('deny list is policy-aware: all completed fold cards 200, in-progress 400, no subject-hand exemption', async () => {
  const completed = tmpDir();
  writeSecurityFixtures(completed, {
    hands: [handRecordFixture(1, { holes: { user: ['Ah', 'Kh'], p1: ['7c', '2d'] } })],
    config: { replayReveal: 'all' },
  });
  const summary = summaryOf();
  await withServer(completed, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary] });
    const allowed = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', '상대는 7c를 들고 있었다')],
    });
    assert.equal(allowed.status, 200);
  });

  const inProgress = tmpDir();
  writeSecurityFixtures(inProgress, {
    hands: [handRecordFixture(1, { holes: { user: ['Ah', 'Kh'], p1: ['9s', '9h'] } })],
    handInProgress: { handNo: 2, holes: { user: ['2h', '3h'], p1: ['7c', '2d'] } },
    config: { replayReveal: 'all' },
  });
  await withServer(inProgress, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary] });
    const denied = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', '상대는 7c를 들고 있었다')],
    });
    assert.equal(denied.status, 400);
    assert.equal(denied.json.code, 'FORBIDDEN_LITERAL');
  });

  const overlap = tmpDir();
  writeSecurityFixtures(overlap, {
    players: [
      { playerId: 'user' },
      {
        playerId: 'p1',
        archetype: FIXTURE_ARCHETYPE,
        policy: { policyId: FIXTURE_POLICY_ID, configDigest: FIXTURE_CONFIG_DIGEST },
      },
      { playerId: 'p2', archetype: 'P2_ARCHETYPE', personality: 'p2-person' },
    ],
    hands: [
      handRecordFixture(1, { holes: { user: ['Ah', 'Kh'], p1: ['7c', '2d'], p2: ['Qs', 'Qd'] } }),
      handRecordFixture(2, { holes: { user: ['Ah', 'Kh'], p1: ['7c', '2d'], p2: ['Qs', 'Qd'] } }),
      handRecordFixture(3, {
        holes: { user: ['Ah', 'Ac'], p1: ['7c', '2d'], p2: ['Kh', '7s'] },
        folded: ['p2'],
      }),
      handRecordFixture(4, { holes: { user: ['Ah', 'Kh'], p1: ['7c', '2d'], p2: ['Qs', 'Qd'] } }),
    ],
    handInProgress: {
      handNo: 5,
      holes: { user: ['2h', '3h'], p1: ['4c', '5d'], p2: ['Kh', '9c'] },
    },
    config: { replayReveal: 'all' },
  });
  await withServer(overlap, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary] });
    const denied = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', '핸드 3에서 p2는 Kh')],
    });
    assert.equal(denied.status, 400);
    assert.equal(denied.json.code, 'FORBIDDEN_LITERAL');
  });
});

test('deny list is never empty under all for policy and llm runtimes', async () => {
  const summary = summaryOf();
  const policyDir = tmpDir();
  writeSecurityFixtures(policyDir, {
    hands: [handRecordFixture(1)],
    config: { replayReveal: 'all' },
  });
  await withServer(policyDir, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary] });
    const denied = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', `정책 ${FIXTURE_POLICY_ID}`)],
    });
    assert.equal(denied.status, 400);
    assert.equal(denied.json.code, 'FORBIDDEN_LITERAL');
  });

  const llmDir = tmpDir();
  writeSecurityFixtures(llmDir, {
    players: [
      { playerId: 'user' },
      { playerId: 'p1', archetype: FIXTURE_ARCHETYPE, personality: 'FIXTURE_PERSONALITY_SENTINEL' },
    ],
    hands: [handRecordFixture(1)],
    config: { replayReveal: 'all' },
    state: { policySeed: null },
  });
  await withServer(llmDir, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary] });
    const denied = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', `아키타입 ${FIXTURE_ARCHETYPE}`)],
    });
    assert.equal(denied.status, 400);
    assert.equal(denied.json.code, 'FORBIDDEN_LITERAL');
    const personality = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', '성격 FIXTURE_PERSONALITY_SENTINEL')],
    });
    assert.equal(personality.status, 400);
  });
});

// #289: a session with no AI seat has no persona/policy literal, and under replay-all
// between hands no hidden card is in the deny scope. The empty list is then the
// truthful answer from validated inputs, not a collection failure.
function noAiSessionFixtures(dir, { players, seats, h1Holes = ['7c', '2d'] } = {}) {
  const record = handRecordFixture(1, { holes: { user: ['Ah', 'Kh'], h1: h1Holes } });
  delete record.holes.p1;
  delete record.startStacks.p1;
  delete record.endStacks.p1;
  const rows = players ?? [
    { playerId: 'user', kind: 'human' },
    { playerId: 'h1', kind: 'human', participantId: 'part-1' },
  ];
  return writeSecurityFixtures(dir, {
    players: rows,
    hands: [record],
    config: { replayReveal: 'all', aiCount: 0, humanCount: 2 },
    state: {
      policySeed: null,
      seats: seats ?? rows.map((row) => ({ playerId: row.playerId, stack: 10_000, out: false, kind: 'human' })),
    },
  });
}

test('#289 AI 0명 replay-all 세션의 핸드 사이 explanation은 게시되고 재기동 뒤에도 복원된다', async () => {
  const dir = tmpDir();
  noAiSessionFixtures(dir);
  const summary = summaryOf();
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary] });
    const accepted = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', '레인지 상단으로 밸류를 뽑는 스팟이다')],
    });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
    assert.equal((await snapshotOf(port)).trainingAnnotations.length, 1);
  });
  await withServer(dir, async ({ port }) => {
    const snap = await snapshotOf(port);
    assert.equal(snap.trainingAnnotations.length, 1);
    assert.equal(snap.trainingAnnotations[0].value, '레인지 상단으로 밸류를 뽑는 스팟이다');
  });
});

test('#289 AI 0명 세션의 빈 deny 목록도 경로 표지와 다른 인간의 비공개 카드는 막는다', async () => {
  const dir = tmpDir();
  noAiSessionFixtures(dir);
  const summary = summaryOf();
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary] });
    const pathLeak = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', '기록은 /Users/someone/game 에 있다')],
    });
    assert.equal(pathLeak.status, 400);
    assert.equal(pathLeak.json.code, 'FORBIDDEN_LITERAL');
    const participantCard = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', '상대는 7c를 들고 있었다')],
    });
    assert.equal(participantCard.status, 400);
    assert.equal(participantCard.json.code, 'FORBIDDEN_LITERAL');
  });
});

test('#289 AI 0명 세션의 live 게시는 붙여 쓴 카드와 핸드를 알 수 없는 evaluationId를 막는다', async () => {
  const dir = tmpDir();
  noAiSessionFixtures(dir);
  const summary = summaryOf();
  const unnamed = summaryOf({ decisionId: 'd-0-preflop-0' });
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary, unnamed] });
    const joined = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', '상대 패는 7c2d였다')],
    });
    assert.equal(joined.status, 400);
    assert.equal(joined.json.code, 'FORBIDDEN_LITERAL');
    const noHand = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(unnamed, 'explanation', '레인지 상단으로 밸류를 뽑는 스팟이다')],
    });
    assert.equal(noHand.status, 500);
    assert.equal(noHand.json.code, 'FORBIDDEN_LITERAL_UNAVAILABLE');
    const upper = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', '상대 패는 7C 2D였다')],
    });
    assert.equal(upper.status, 400);
    assert.equal(upper.json.code, 'FORBIDDEN_LITERAL');
  });
});

test('#289 영어 As 예외는 같은 해설의 A♠ 인용을 숨기지 않는다', async () => {
  const dir = tmpDir();
  noAiSessionFixtures(dir, { h1Holes: ['As', '2d'] });
  const summary = summaryOf();
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary] });
    const leak = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', 'As you can see: 상대의 A♠가 블로커입니다.')],
    });
    assert.equal(leak.status, 400, JSON.stringify(leak.json));
    assert.equal(leak.json.code, 'FORBIDDEN_LITERAL');
  });
});

test('#289 멀티 세션의 기계 행은 다이제스트 안의 카드 같은 글자 때문에 거절되지 않는다', async () => {
  const dir = tmpDir();
  noAiSessionFixtures(dir);
  // h1 hides 7c 2d, and this evaluationId opens with those letters: a digest, not a card.
  const summary = summaryOf({ gameEpoch: `7c2d${'ab'.repeat(30)}` });
  await withServer(dir, async ({ port }) => {
    const published = await post(port, { publishId: 1, training: [summary] });
    assert.equal(published.status, 200, JSON.stringify(published.json));
  });
});

test('#289 래퍼 roster의 세션도 참가자 카드 검사를 받는다', async () => {
  const dir = tmpDir();
  // An AI keeps the deny list non-empty, so only the participant check stands between
  // h1's hidden card and the host text.
  const rows = [
    { playerId: 'user', kind: 'human' },
    { playerId: 'h1', kind: 'human', participantId: 'part-1' },
    { playerId: 'p1', kind: 'ai', archetype: FIXTURE_ARCHETYPE },
  ];
  const record = handRecordFixture(1, { holes: { user: ['Ah', 'Kh'], h1: ['7c', '2d'], p1: ['9s', '9h'] } });
  writeSecurityFixtures(dir, {
    players: rows,
    hands: [record],
    config: { replayReveal: 'all', aiCount: 1, humanCount: 2 },
    state: { seats: rows.map((row) => ({ playerId: row.playerId, stack: 10_000, out: false, kind: row.kind })) },
  });
  fs.writeFileSync(path.join(dir, 'players.json'), JSON.stringify({ players: rows }));
  const summary = summaryOf();
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary] });
    const leak = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', '상대는 7c 2d를 들고 있었다')],
    });
    assert.equal(leak.status, 400, JSON.stringify(leak.json));
    assert.equal(leak.json.code, 'FORBIDDEN_LITERAL');
  });
});

test('#289 핸드 클래스 표기는 숨은 카드와 글자가 겹쳐도 카드로 막지 않는다', async () => {
  const dir = tmpDir();
  // h1 hides Ks: "AKs" contains the letters "Ks" but names a hand class, not that card.
  noAiSessionFixtures(dir, { h1Holes: ['Ks', '2d'] });
  const summary = summaryOf();
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary] });
    const handClass = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', 'AKs로 오픈하는 스팟이다')],
    });
    assert.equal(handClass.status, 200, JSON.stringify(handClass.json));
    const card = await post(port, {
      publishId: 3,
      trainingAnnotations: [annotationRow(summary, 'explanation', '상대는 Ks를 들고 있었다')],
    });
    assert.equal(card.status, 400, JSON.stringify(card.json));
    assert.equal(card.json.code, 'FORBIDDEN_LITERAL');
  });
});

test('#289 멀티 세션의 복원은 다른 인간의 비공개 카드를 담은 explanation을 snapshot과 history에서 버린다', async () => {
  const dir = tmpDir();
  noAiSessionFixtures(dir);
  const summary = summaryOf();
  const leaking = storedRow(summary, 'explanation', '상대는 7c 2d를 들고 있었다');
  seedSnapshot(dir, {
    training: [summary],
    trainingAnnotations: [leaking],
    history: [{ revision: 1, at: '2026-01-01T00:00:00.000Z', payload: { trainingAnnotations: [leaking] } }],
  });
  await withServer(dir, async ({ port }) => {
    const sse = await collectSse(port);
    assert.equal(sse.includes('7c 2d'), false);
    assert.equal((await snapshotOf(port)).trainingAnnotations.length, 0);
  });
});

// #290: a coach note restored in a multiplayer session meets the live participant rule. The
// snapshot's own notes stay in the file, where the coach's reconcile reads them back, but the
// host is not sent one that quotes a hidden card or names no readable hand; the history drops
// such notes. A clean note is sent from both.
test('#290 멀티 세션의 복원은 숨은 카드를 인용한 코치 노트를 호스트에게 보내지 않고 파일에는 남긴다', async () => {
  const leaking = tmpDir();
  noAiSessionFixtures(leaking, { h1Holes: ['Th', '2d'] });
  const ten = { handNo: 1, text: '상대는 10♥를 버렸다' };
  seedSnapshot(leaking, {
    coach: [ten],
    history: [
      { revision: 1, at: '2026-01-01T00:00:00.000Z', payload: { coach: [{ handNo: 1, text: '상대는 2d3장을 버렸다' }] } },
      { revision: 2, at: '2026-01-01T00:00:01.000Z', payload: { coach: [{ handNo: 9, text: '기록 없는 핸드의 노트' }] } },
      { revision: 3, at: '2026-01-01T00:00:02.000Z', payload: { coach: [{ text: '핸드를 적지 않은 노트' }] } },
    ],
  });
  await withServer(leaking, async ({ port }) => {
    // The host's SSE replays the history; the snapshot's own note is pinned by /api/snapshot.
    const sse = await collectSse(port);
    for (const text of ['2d3장', '기록 없는 핸드의 노트', '핸드를 적지 않은 노트']) assert.equal(sse.includes(text), false, text);
    assert.deepEqual((await snapshotOf(port)).coach, []);
    // A later publication rewrites the file: the withheld note is still there for reconcile.
    const rewrite = await post(port, { publishId: 5, training: [summaryOf()] });
    assert.deepEqual([rewrite.status, rewrite.json.applied], [200, true], JSON.stringify(rewrite.json));
    const file = JSON.parse(fs.readFileSync(path.join(leaking, 'ui-snapshot.json'), 'utf8'));
    assert.deepEqual(file.coach, [ten]);
    assert.equal((await snapshotOf(port)).coach.length, 0);
    // A note published today for the same hand replaces the withheld one and is shown.
    const replaced = { handNo: 1, text: '프리플랍 콜 범위를 다시 봅니다.' };
    assert.equal((await post(port, { publishId: 6, coach: [replaced] })).status, 200);
    assert.deepEqual((await snapshotOf(port)).coach.map((row) => row.text), [replaced.text]);
  });
  const clean = tmpDir();
  noAiSessionFixtures(clean, { h1Holes: ['Th', '2d'] });
  const note = { handNo: 1, text: '내 AhKh로 3벳했고 10bb를 더 넣었다' };
  const historyOnly = { handNo: 1, text: '히스토리에만 남은 깨끗한 노트' };
  seedSnapshot(clean, {
    coach: [note],
    history: [{ revision: 1, at: '2026-01-01T00:00:00.000Z', payload: { coach: [historyOnly] } }],
  });
  await withServer(clean, async ({ port }) => {
    assert.equal((await collectSse(port)).includes(historyOnly.text), true);
    assert.deepEqual((await snapshotOf(port)).coach.map((row) => row.text), [note.text]);
  });
});

// #290: a roster that cannot be read does not make a multiplayer session look solo: the
// engine's seats decide, so a leaking note is still withheld, and a solo session sends it.
test('#290 로스터를 읽지 못해도 엔진 좌석이 참가자를 보이면 복원 코치 노트를 검사한다', async () => {
  for (const roster of ['missing', 'corrupt']) {
    const spoil = (dir) => {
      const file = path.join(dir, 'players.json');
      if (roster === 'missing') fs.rmSync(file);
      else fs.writeFileSync(file, '{not json');
    };
    const note = { handNo: 1, text: '상대는 10♥를 버렸다' };
    const multi = tmpDir();
    noAiSessionFixtures(multi, { h1Holes: ['Th', '2d'] });
    seedSnapshot(multi, { coach: [note], history: [{ revision: 1, at: '2026-01-01T00:00:00.000Z', payload: { coach: [note] } }] });
    spoil(multi);
    await withServer(multi, async ({ port }) => {
      assert.equal((await collectSse(port)).includes('10♥'), false, roster);
      assert.deepEqual((await snapshotOf(port)).coach, [], roster);
    });
    const solo = tmpDir();
    writeSecurityFixtures(solo);
    seedSnapshot(solo, { coach: [note], history: [{ revision: 1, at: '2026-01-01T00:00:00.000Z', payload: { coach: [note] } }] });
    spoil(solo);
    await withServer(solo, async ({ port }) => {
      assert.equal((await collectSse(port)).includes('10♥'), true, roster);
      assert.deepEqual((await snapshotOf(port)).coach.map((row) => row.text), [note.text], roster);
    });
  }
});

// #292 A: a review written under an earlier rule may quote, in its coach summary, a note the
// current rule withholds. The stored review is kept byte for byte (the loop proves its
// publication from it); a host in a session with participants is sent the old summary
// withheld whole, on every host path, whatever cards it names.
function machineReviewText(coachLines, heading = '### 핸드별 코치 노트 요약') {
  return [
    '## 내 성향 통계', '', '- 플레이한 핸드: 1핸드', '',
    '## 결정적 핸드 2~3개 리플레이', '',
    heading, '', ...coachLines, '',
    '## 각 AI의 실제 아키타입 공개 + 읽기 평가', '', '- 관찰 기록',
    '## 다음 게임에서 연습할 것', '', '- 판단 보조를 본다.',
  ].join('\n');
}

const sha256Of = (text) => createHash('sha256').update(text).digest('hex');
const SECTION_WITHHELD = '- 이전 버전에서 만든 코치 노트 요약이라 현재 공개 규칙으로 확인할 수 없어 표시하지 않습니다.';

test('#292 구버전 기계 리뷰의 코치 요약은 멀티 호스트에게 통째로 가려 보내고 저장 리뷰는 바이트 그대로다', async () => {
  const dir = tmpDir();
  noAiSessionFixtures(dir, { h1Holes: ['Th', '2d'] });
  const review = machineReviewText(['- 핸드 1: 상대는 10♥를 버렸다', '- 핸드 1: 내 AhKh로 3벳했다']);
  seedSnapshot(dir, {
    review,
    history: [{ revision: 1, at: '2026-01-01T00:00:00.000Z', payload: { review } }],
  });
  const stored = () => JSON.parse(fs.readFileSync(path.join(dir, 'ui-snapshot.json'), 'utf8'));
  await withServer(dir, async ({ port }) => {
    const shown = (await snapshotOf(port)).review;
    for (const quoted of ['10♥', 'AhKh로']) assert.equal(shown.includes(quoted), false, quoted);
    assert.ok(shown.includes(SECTION_WITHHELD));
    assert.ok(shown.includes('## 다음 게임에서 연습할 것'));
    const sse = await collectSse(port);
    for (const quoted of ['10♥', 'AhKh로']) assert.equal(sse.includes(quoted), false, quoted);
    assert.ok(sse.includes('현재 공개 규칙으로 확인할 수 없어 표시하지 않습니다'));
    // A later publication rewrites the file: the review in it, and in its history, is unchanged.
    const rewrite = await post(port, { publishId: 5, training: [summaryOf()] });
    assert.deepEqual([rewrite.status, rewrite.json.applied], [200, true], JSON.stringify(rewrite.json));
    assert.equal(sha256Of(stored().review), sha256Of(review));
    assert.equal(stored().history.find((entry) => entry.payload?.review !== undefined).payload.review, review);
    // The same review published live is stored as sent and shown the same way.
    const republished = await post(port, { publishId: 6, review });
    assert.deepEqual([republished.status, republished.json.applied], [200, true], JSON.stringify(republished.json));
    assert.equal(stored().review, review);
    assert.equal((await snapshotOf(port)).review, shown);
    assert.equal((await collectSse(port)).includes('10♥'), false);
  });
  // An ended game opened from the lobby is read through loadUiState + publicSnapshot.
  const lobby = hostSnapshotReview(dir);
  assert.equal(lobby.includes('10♥'), false);
  assert.ok(lobby.includes(SECTION_WITHHELD));
});

function hostSnapshotReview(dir) {
  return publicSnapshot(loadUiState(dir, TOKEN)).review;
}

test('#292 solo 세션과 현재 제목의 코치 요약은 그대로 보인다', async () => {
  const legacy = machineReviewText(['- 핸드 1: 상대는 10♥를 버렸다']);
  const current = machineReviewText(['- 핸드 1: 내 AhKh로 3벳했다'], '### 코치 노트 요약');
  const multi = tmpDir();
  noAiSessionFixtures(multi, { h1Holes: ['Th', '2d'] });
  seedSnapshot(multi, { review: current });
  await withServer(multi, async ({ port }) => {
    assert.equal((await snapshotOf(port)).review, current);
  });
  const solo = tmpDir();
  writeSecurityFixtures(solo, { hands: [handRecordFixture(1, { holes: { user: ['Ah', 'Kh'], p1: ['Th', '2d'] } })] });
  seedSnapshot(solo, { review: legacy, history: [{ revision: 1, at: '2026-01-01T00:00:00.000Z', payload: { review: legacy } }] });
  await withServer(solo, async ({ port }) => {
    assert.equal((await snapshotOf(port)).review, legacy);
    assert.ok((await collectSse(port)).includes('10♥'));
  });
});

test('#292 참가자 세션을 판별할 수 없으면 구버전 코치 요약을 가린다', async () => {
  const dir = tmpDir();
  noAiSessionFixtures(dir, { h1Holes: ['Th', '2d'] });
  const review = machineReviewText(['- 핸드 1: 프리플랍 콜 범위를 다시 봅니다']);
  seedSnapshot(dir, { review });
  fs.writeFileSync(path.join(dir, 'players.json'), '{not json');
  fs.writeFileSync(path.join(dir, 'state.json'), '{not json');
  const shown = hostSnapshotReview(dir);
  assert.equal(shown.includes('프리플랍 콜 범위'), false);
  assert.ok(shown.includes(SECTION_WITHHELD));
  assert.ok(shown.includes('## 다음 게임에서 연습할 것'));
});

// #292: a past hand is judged only by its complete record. One whose holes are gone would read
// as no hidden card at all, so a note naming that hand cannot be judged and is refused.
test('#292 지난 핸드의 기록이 온전하지 않으면 그 핸드를 말하는 코치 노트는 판정 불가로 거절한다', async () => {
  const dir = tmpDir();
  const rows = [{ playerId: 'user', kind: 'human' }, { playerId: 'h1', kind: 'human', participantId: 'part-1' }];
  const hand = (handNo, h1) => {
    const record = handRecordFixture(handNo, { holes: { user: ['Ah', 'Kh'], h1 } });
    delete record.holes.p1;
    delete record.startStacks.p1;
    delete record.endStacks.p1;
    return record;
  };
  writeSecurityFixtures(dir, {
    players: rows,
    hands: [hand(1, ['Th', '2d']), hand(2, ['9c', '8c'])],
    config: { replayReveal: 'all', aiCount: 0, humanCount: 2 },
    state: { policySeed: null, seats: rows.map((row) => ({ playerId: row.playerId, stack: 10_000, out: false, kind: 'human' })) },
  });
  const archive = path.join(dir, 'hands', 'hand-0001.json');
  await withServer(dir, async ({ port }) => {
    let publishId = 0;
    for (const spoiled of [{ handNo: 1 }, { ...JSON.parse(fs.readFileSync(archive, 'utf8')), handNo: 3 }]) {
      fs.writeFileSync(archive, JSON.stringify(spoiled));
      const refused = await post(port, { publishId: (publishId += 1), coach: [{ handNo: 1, text: '상대는 10♥를 버렸다' }] });
      assert.deepEqual([refused.status, refused.json.code], [500, 'FORBIDDEN_LITERAL_UNAVAILABLE'], JSON.stringify(spoiled).slice(0, 40));
    }
    // The last hand is read from the engine and is judged as before.
    const leak = await post(port, { publishId: (publishId += 1), coach: [{ handNo: 2, text: '상대는 9c를 버렸다' }] });
    assert.deepEqual([leak.status, leak.json.code], [400, 'FORBIDDEN_LITERAL']);
  });
});

// #292 C: the live relay no longer reads a roster it cannot read as "no participants". The
// engine's seats decide; a session they say has participants is not published without its
// roster, and nothing is stored.
test('#292 라이브 relay는 읽지 못한 로스터를 단일 세션으로 보지 않는다', async () => {
  const note = { handNo: 1, text: '상대는 10♥를 버렸다' };
  const spoilers = {
    missing: (file) => fs.rmSync(file),
    corrupt: (file) => fs.writeFileSync(file, '{not json'),
    shape: (file) => fs.writeFileSync(file, JSON.stringify({ roster: [] })),
    ...(process.platform === 'win32' ? {} : { unreadable: (file) => fs.chmodSync(file, 0o000) }),
  };
  for (const [name, spoil] of Object.entries(spoilers)) {
    const multi = tmpDir();
    noAiSessionFixtures(multi, { h1Holes: ['Th', '2d'] });
    const file = path.join(multi, 'players.json');
    spoil(file);
    try {
      await withServer(multi, async ({ port }) => {
        const refused = await post(port, { publishId: 1, coach: [note] });
        assert.deepEqual([refused.status, refused.json.code], [500, 'PRIVATE_LITERAL_INVALID'], name);
        const clean = await post(port, { publishId: 2, coach: [{ handNo: 1, text: '프리플랍 콜 범위' }] });
        assert.deepEqual([clean.status, clean.json.code], [500, 'PRIVATE_LITERAL_INVALID'], name);
        assert.deepEqual((await snapshotOf(port)).coach, [], name);
      });
    } finally {
      if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
    }
    // A solo session's engine names no participant: a spoiled roster still publishes.
    const solo = tmpDir();
    writeSecurityFixtures(solo);
    spoil(path.join(solo, 'players.json'));
    try {
      await withServer(solo, async ({ port }) => {
        const accepted = await post(port, { publishId: 1, coach: [{ handNo: 1, text: '프리플랍 콜 범위' }] });
        assert.equal(accepted.status, 200, `${name} ${JSON.stringify(accepted.json)}`);
      });
    } finally {
      if (fs.existsSync(path.join(solo, 'players.json'))) fs.chmodSync(path.join(solo, 'players.json'), 0o600);
    }
  }
  // A roster whose rows are not players is no roster: beside an engine state that cannot be read,
  // nothing places the session. It is not published, and a restored review's old coach summary
  // and coach note stay withheld.
  for (const rows of [[null], [{}], [{ playerId: 'user' }, { playerId: 'user' }]]) {
    const broken = tmpDir();
    noAiSessionFixtures(broken, { h1Holes: ['Th', '2d'] });
    seedSnapshot(broken, { coach: [note], review: machineReviewText(['- 핸드 1: 상대는 10♥를 버렸다']) });
    fs.writeFileSync(path.join(broken, 'players.json'), JSON.stringify(rows));
    fs.writeFileSync(path.join(broken, 'state.json'), '{not json');
    await withServer(broken, async ({ port }) => {
      // The seeded snapshot already holds publishId 1.
      const refused = await post(port, { publishId: 5, coach: [{ handNo: 1, text: '프리플랍 콜 범위' }] });
      assert.deepEqual([refused.status, refused.json.code], [500, 'PRIVATE_LITERAL_INVALID'], JSON.stringify(rows));
    });
    // The host's live snapshot already fails closed on such a roster (no seat can be parsed);
    // the ended game's lobby path restores withholding the note and the old summary.
    const restored = publicSnapshot(loadUiState(broken, TOKEN));
    assert.deepEqual(restored.coach, [], JSON.stringify(rows));
    assert.equal(restored.review.includes('10♥'), false, JSON.stringify(rows));
  }
  // A roster that cannot be read beside an engine state that cannot be read either refuses too.
  const neither = tmpDir();
  noAiSessionFixtures(neither, { h1Holes: ['Th', '2d'] });
  fs.writeFileSync(path.join(neither, 'players.json'), '{not json');
  fs.writeFileSync(path.join(neither, 'state.json'), '{not json');
  await withServer(neither, async ({ port }) => {
    const refused = await post(port, { publishId: 1, coach: [{ handNo: 1, text: '프리플랍 콜 범위' }] });
    assert.deepEqual([refused.status, refused.json.code], [500, 'PRIVATE_LITERAL_INVALID']);
  });
  // Both files absent is the bare relay directory: still solo.
  const bare = tmpDir();
  await withServer(bare, async ({ port }) => {
    assert.equal((await post(port, { publishId: 1, coach: [{ handNo: 1, text: '프리플랍 콜 범위' }] })).status, 200);
  });
});

// #292 C: a roster the engine's seats contradict decides nothing either way.
test('#292 로스터와 엔진 좌석이 참가자 구성에서 어긋나면 게시하지 않는다', async () => {
  const soloRoster = [{ playerId: 'user', kind: 'human' }, { playerId: 'p1', kind: 'ai', archetype: FIXTURE_ARCHETYPE }];
  for (const roster of [[], soloRoster]) {
    const dir = tmpDir();
    noAiSessionFixtures(dir, { h1Holes: ['Th', '2d'] });
    fs.writeFileSync(path.join(dir, 'players.json'), JSON.stringify(roster));
    await withServer(dir, async ({ port }) => {
      const refused = await post(port, { publishId: 1, coach: [{ handNo: 1, text: '상대는 10♥를 버렸다' }] });
      assert.deepEqual([refused.status, refused.json.code], [500, 'PRIVATE_LITERAL_INVALID'], JSON.stringify(roster));
      assert.deepEqual((await snapshotOf(port)).coach, []);
    });
  }
  // The other way round: a roster naming a participant the engine does not seat.
  const solo = tmpDir();
  writeSecurityFixtures(solo);
  fs.writeFileSync(path.join(solo, 'players.json'), JSON.stringify([
    { playerId: 'user', kind: 'human' }, { playerId: 'h1', kind: 'human', participantId: 'part-1' },
  ]));
  await withServer(solo, async ({ port }) => {
    const refused = await post(port, { publishId: 1, coach: [{ handNo: 1, text: '프리플랍 콜 범위' }] });
    assert.deepEqual([refused.status, refused.json.code], [500, 'PRIVATE_LITERAL_INVALID']);
  });
});

// #292 D: in a multiplayer session a coach note must name its hand; one that does not is
// refused as unjudgeable instead of being let through unread.
test('#292 멀티 세션의 라이브 코치 노트는 정수 handNo가 없으면 FORBIDDEN_LITERAL_UNAVAILABLE이다', async () => {
  const dir = tmpDir();
  noAiSessionFixtures(dir, { h1Holes: ['Th', '2d'] });
  await withServer(dir, async ({ port }) => {
    let publishId = 0;
    for (const handNo of [undefined, '1', null, 1.5]) {
      const note = { text: '상대는 10♥를 버렸다' };
      if (handNo !== undefined) note.handNo = handNo;
      const refused = await post(port, { publishId: (publishId += 1), coach: [note] });
      assert.deepEqual([refused.status, refused.json.code], [500, 'FORBIDDEN_LITERAL_UNAVAILABLE'], String(handNo));
    }
    const accepted = await post(port, { publishId: (publishId += 1), coach: [{ handNo: 1, text: '프리플랍 콜 범위를 다시 봅니다.' }] });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
    assert.deepEqual((await snapshotOf(port)).coach.map((row) => row.handNo), [1]);
  });
});

test('#289 config가 AI를 세는데 좌석이 모두 human으로 적힌 세션은 빈 deny 목록을 허용하지 않는다', async () => {
  const dir = tmpDir();
  const players = [{ playerId: 'user', kind: 'human' }, { playerId: 'h1', kind: 'human', participantId: 'part-1' }];
  noAiSessionFixtures(dir, { players });
  const statePath = path.join(dir, 'state.json');
  const engine = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  fs.writeFileSync(statePath, JSON.stringify({ ...engine, config: { ...engine.config, aiCount: 1, humanCount: 1 } }));
  const summary = summaryOf();
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary] });
    const refused = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', '레인지 상단으로 밸류를 뽑는 스팟이다')],
    });
    assert.equal(refused.status, 500);
    assert.equal(refused.json.code, 'FORBIDDEN_LITERAL_UNAVAILABLE');
  });
});

test('#289 AI 좌석이 있는 세션의 빈 deny 목록은 여전히 fail closed다', async () => {
  const dir = tmpDir();
  // An AI row without any private field: nothing to collect, which for an AI seat means
  // the collection is broken, not that the session has nothing private.
  const players = [{ playerId: 'user', kind: 'human' }, { playerId: 'h1', kind: 'ai' }];
  const fixture = noAiSessionFixtures(dir, {
    players,
    seats: [
      { playerId: 'user', stack: 10_000, out: false, kind: 'human' },
      { playerId: 'h1', stack: 10_000, out: false, kind: 'ai' },
    ],
  });
  // The inputs are valid and the list is empty: the 500 is the empty-list branch itself.
  assert.deepEqual(collectPrivateLiterals({ players, engineState: fixture.state, records: fixture.hands }), []);
  const summary = summaryOf();
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary] });
    const refused = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', '레인지 상단으로 밸류를 뽑는 스팟이다')],
    });
    assert.equal(refused.status, 500);
    assert.equal(refused.json.code, 'FORBIDDEN_LITERAL_UNAVAILABLE');
  });
});

test('open showdown archive may quote a former muck-target AI card', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, {
    hands: [handRecordFixture(1, {
      holes: { user: ['Ah', 'Kh'], p1: ['7c', '2d'] },
      reveals: [{ playerId: 'p1', cards: ['7c', '2d'] }],
    })],
    config: { showdownPolicy: 'open', replayReveal: 'showdown' },
  });
  const summary = summaryOf();
  await withServer(dir, async ({ port }) => {
    await post(port, { publishId: 1, training: [summary] });
    const allowed = await post(port, {
      publishId: 2,
      trainingAnnotations: [annotationRow(summary, 'explanation', '오픈 쇼다운의 7c')],
    });
    assert.equal(allowed.status, 200);
  });
});

test('handReplays keep the latest 200 hands', async () => {
  const dir = tmpDir();
  const hands = Array.from({ length: 201 }, (_, i) => handRecordFixture(i + 1));
  writeSecurityFixtures(dir, { hands, config: { replayReveal: 'showdown' } });
  await withServer(dir, async ({ port }) => {
    let publishId = 1;
    for (let start = 1; start <= 201; start += 16) {
      const handNos = [];
      for (let n = start; n < start + 16 && n <= 201; n += 1) handNos.push(n);
      const posted = await post(port, { publishId, view: { handNo: 201 }, handReplay: { handNos } });
      assert.equal(posted.status, 200, `batch ${start}`);
      publishId += 1;
    }
    const snap = await snapshotOf(port);
    assert.equal(snap.handReplays.length, 200);
    assert.equal(snap.handReplays[0].handNo, 2);
    assert.equal(snap.handReplays.at(-1).handNo, 201);
    assert.equal(snap.handReplays.some((row) => row.handNo === 1), false);
  });
});

test('SSE deltas include only this publish\'s stored or replaced replays', async () => {
  const dir = tmpDir();
  writeSecurityFixtures(dir, {
    hands: [handRecordFixture(1), handRecordFixture(2)],
    config: { replayReveal: 'all' },
  });
  await withServer(dir, async ({ port }) => {
    const pending = collectSse(port, TOKEN, 800);
    await post(port, { publishId: 1, view: { n: 1 }, handReplay: { handNos: [1] } });
    await post(port, { publishId: 2, view: { n: 2 }, handReplay: { handNos: [2] } });
    const body = await pending;
    const blocks = body.split('\n\n').filter((block) => block.includes('data:'));
    const payloads = blocks.map((block) => JSON.parse(block.split('data: ').pop()));
    const lastWithReplay = [...payloads].reverse().find((row) => Array.isArray(row.handReplays));
    assert.deepEqual(lastWithReplay.handReplays.map((row) => row.handNo), [2]);
  });
});

import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createOwnedTempDir, registerOwnedProcess, registerOwnedServer } from './helpers/owned-fixtures.mjs';
import { ensureStudyService, stopStudyService } from '../tools/study-service.js';

const STUDY_TOKEN = 'd'.repeat(64);
const STUDY_URL = `http://127.0.0.1:45678/#token=${STUDY_TOKEN}`;

async function linkedRelay(t, studyUrl, gameDir = createOwnedTempDir('holdem-study-relay')) {
  const relay = await startServer({ gameDir, port: 0, token: TOKEN, studyUrl });
  registerOwnedServer(relay.server, 'study-linked relay');
  t.after(async () => { if (relay.server.listening) await relay.close(); });
  return { ...relay, gameDir };
}
function persistedFiles(dir) {
  const result=[];
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const file=path.join(dir,item.name);
    if (item.isDirectory()) result.push(...persistedFiles(file));
    else if (item.isFile()) result.push({ file, bytes: fs.readFileSync(file, 'utf8') });
  }
  return result;
}

test('P3 F1: study-capability literal in a replay note becomes a marker, not a FORBIDDEN_LITERAL boot-loop', async (t) => {
  const dir = tmpDir();
  const record = handRecordFixture(1, {
    actions: [{
      decisionId: 'd-1-preflop-0',
      playerId: 'user',
      action: 'call',
      street: 'preflop',
      potTotal: 150,
      note: `study ${STUDY_TOKEN}`,
    }],
  });
  writeSecurityFixtures(dir, { hands: [record], config: { replayReveal: 'all' } });
  const first = await startServer({ gameDir: dir, port: 0, token: TOKEN, studyUrl: STUDY_URL });
  registerOwnedServer(first.server, 'p3-f1-first');
  t.after(async () => { if (first.server.listening) await first.close(); });
  const posted = await post(first.port, { publishId: 1, view: { n: 1 }, handReplay: { handNos: [1] } });
  assert.equal(posted.status, 200);
  assert.equal(posted.json.code, undefined);
  assert.notEqual(posted.json.code, 'FORBIDDEN_LITERAL');
  const snap = await snapshotOf(first.port);
  const row = snap.handReplays.find((entry) => entry.handNo === 1);
  assert.ok(row);
  assert.equal(row.unavailable, true);
  assert.equal(JSON.stringify(row).includes(STUDY_TOKEN), false);
  await first.close();

  const restarted = await startServer({ gameDir: dir, port: 0, token: TOKEN, studyUrl: STUDY_URL });
  registerOwnedServer(restarted.server, 'p3-f1-restart');
  t.after(async () => { if (restarted.server.listening) await restarted.close(); });
  const again = await snapshotOf(restarted.port);
  const restored = again.handReplays.find((entry) => entry.handNo === 1);
  assert.ok(restored);
  assert.equal(restored.unavailable, true);
  assert.equal(JSON.stringify(restored).includes(STUDY_TOKEN), false);
  const persisted = fs.readFileSync(path.join(dir, 'ui-snapshot.json'), 'utf8');
  assert.equal(persisted.includes(STUDY_TOKEN), false);
});

test('REQ-010: only authenticated snapshots synthesize the trusted startup study link', async (t) => {
  const relay = await linkedRelay(t, STUDY_URL);
  assert.equal((await snapshotOf(relay.port)).studyUrl, STUDY_URL);
  for (const suffix of ['', '?token=wrong', `?token=${STUDY_TOKEN}`]) {
    const response = await fetch(`http://127.0.0.1:${relay.port}/api/snapshot${suffix}`);
    assert.equal(response.status, 401);
    assert.equal((await response.text()).includes(STUDY_TOKEN), false);
  }
  const before = await snapshotOf(relay.port);
  assert.equal((await post(relay.port, { publishId: 1, studyUrl: 'http://attacker.invalid/#token=spoof',
    view: { handNo: 1, legal: { decisionId: null } }, review: 'Completed local fixture.' })).status, 200);
  assert.equal((await snapshotOf(relay.port)).studyUrl, before.studyUrl);
  const stream = await collectSse(relay.port);
  assert.equal(stream.includes(STUDY_URL), false); assert.equal(stream.includes(STUDY_TOKEN), false);
  for (const row of persistedFiles(relay.gameDir)) {
    assert.equal(row.bytes.includes(STUDY_TOKEN), false, path.basename(row.file));
    assert.equal(row.bytes.includes(STUDY_URL), false, path.basename(row.file));
    assert.equal(row.bytes.includes('attacker.invalid'), false, path.basename(row.file));
  }
});

test('REQ-010: invalid startup study URLs fail before any relay store creation', () => {
  for (const url of [null, {}, '', `https://127.0.0.1:1234/#token=${STUDY_TOKEN}`,
    `http://localhost:1234/#token=${STUDY_TOKEN}`, `http://127.1:1234/#token=${STUDY_TOKEN}`,
    `http://127.0.0.1:0/#token=${STUDY_TOKEN}`, `http://127.0.0.1:65536/#token=${STUDY_TOKEN}`,
    `http://127.0.0.1:01234/#token=${STUDY_TOKEN}`, `http://127.0.0.1:1234/path#token=${STUDY_TOKEN}`,
    `http://127.0.0.1:1234/?token=${STUDY_TOKEN}`, `http://127.0.0.1:1234/#token=${STUDY_TOKEN}&control=x`,
    `http://user@127.0.0.1:1234/#token=${STUDY_TOKEN}`, `http://127.0.0.1:1234/#token=short`,
    ` http://127.0.0.1:1234/#token=${STUDY_TOKEN}`, `${STUDY_URL}\n`]) {
    const root = createOwnedTempDir('holdem-study-bad-url');
    const gameDir = path.join(root, 'uncreated');
    assert.throws(() => startServer({ gameDir, port: 0, token: TOKEN, studyUrl: url }), { code: 'STUDY_URL_INVALID' });
    assert.equal(fs.existsSync(gameDir), false);
  }
});

test('REQ-010: persisted studyUrl cannot restore capability and an unlinked legacy relay stays unlinked', async (t) => {
  const root = createOwnedTempDir('holdem-study-stale-link');
  fs.writeFileSync(path.join(root, 'ui-snapshot.json'), JSON.stringify({ revision: 1, publishId: 1,
    history: [], studyUrl: STUDY_URL, view: null, log: [], coach: [] }));
  const relay = await linkedRelay(t, undefined, root);
  assert.equal('studyUrl' in await snapshotOf(relay.port), false);
  assert.equal((await post(relay.port, { publishId: 2 })).status, 200);
  assert.equal(fs.readFileSync(path.join(root, 'ui-snapshot.json'), 'utf8').includes(STUDY_TOKEN), false);
});

test('REQ-010: study outlives relay completion and another relay reuses the same private service', async (t) => {
  const storeDir = createOwnedTempDir('holdem-study-after-relay');
  const handle = await ensureStudyService(storeDir, { onChild(child) { child.ref(); registerOwnedProcess(child, 'independent study lifetime'); } });
  t.after(async () => {
    try { await stopStudyService(storeDir, { expectedInstanceId: handle.instanceId }); }
    catch (error) { if (error.code !== 'STUDY_DESCRIPTOR_CORRUPT') throw error; }
  });
  const descriptor = JSON.parse(fs.readFileSync(path.join(storeDir, '.training', 'study-service.json'), 'utf8'));
  let relay = await linkedRelay(t, handle.studyUrl);
  const gameDir = relay.gameDir;
  assert.equal((await post(relay.port, { publishId: 1, view: { gameOver: true, toAct: null, legal: null },
    review: 'Game completed.' })).status, 200);
  const linked = (await snapshotOf(relay.port)).studyUrl;
  await relay.close();
  const token = new URL(linked).hash.slice(7);
  const summary = await fetch(`http://127.0.0.1:${handle.port}/api/summary`, { headers: { 'x-drill-token': token } });
  assert.equal(summary.status, 200); await summary.json();
  const current = await ensureStudyService(storeDir);
  assert.equal(current.instanceId, handle.instanceId);
  relay = await linkedRelay(t, current.studyUrl, gameDir);
  assert.equal((await snapshotOf(relay.port)).studyUrl, linked);
  for (const row of persistedFiles(gameDir)) {
    for (const secret of [descriptor.drillToken, descriptor.controlToken, linked]) {
      assert.equal(row.bytes.includes(secret), false, path.basename(row.file));
    }
  }
  for (const endpoint of ['/.training/study-service.json','/study-service.json','/shared/study-service.js','/shared/study-contract.js']) {
    for (const port of [handle.port, relay.port]) {
      const response = await fetch(`http://127.0.0.1:${port}${endpoint}`);
      assert.equal(response.status, 404); await response.text();
    }
  }
  const shared = await fetch(`http://127.0.0.1:${relay.port}/shared/reference.js`);
  assert.equal(shared.status, 200); assert.ok((await shared.text()).includes('referenceQuality'));
});

test('REQ-010: the relay CLI accepts a trusted study link without printing or persisting its capability', async () => {
  const dir = createOwnedTempDir('holdem-study-cli');
  const child = registerOwnedProcess(spawn(process.execPath, [path.resolve('server/server.js'),
    '--game-dir',dir,'--port','0','--token',TOKEN,'--study-url',STUDY_URL], { stdio:['ignore','pipe','pipe'] }), 'study relay CLI');
  let output='', error='';
  child.stdout.on('data', chunk=>{output+=chunk;}); child.stderr.on('data', chunk=>{error+=chunk;});
  try {
    const deadline=Date.now()+4000;
    while(!/listening 127\.0\.0\.1:(\d+)/.test(output)) {
      assert.equal(child.exitCode,null);
      assert.ok(Date.now()<deadline,'relay did not start');
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    const port=Number(/listening 127\.0\.0\.1:(\d+)/.exec(output)[1]);
    assert.equal((await snapshotOf(port)).studyUrl,STUDY_URL);
    assert.equal(output.includes(STUDY_TOKEN),false); assert.equal(error.includes(STUDY_TOKEN),false);
    assert.equal(persistedFiles(dir).some(row=>row.bytes.includes(STUDY_TOKEN)),false);
  } finally {
    child.kill('SIGTERM'); if(child.exitCode===null && child.signalCode===null) await once(child,'exit');
  }
});

// #508: the CLI does not await its start at the top level (server/server.js says why), so it has to end a start that fails itself, as Node did
// for it: with code 1, and the reason on stderr. startServer() fails by a rejection (a port it cannot listen on) or by a throw (a study link it
// does not take). A relay inherits NODE_OPTIONS from whatever starts it. Here it ignores unhandled rejections; then it loads a listener that writes
// what it hears, with a mark of its own, so that an error which is only printed does not pass for one that is thrown. The listener ends the process
// only for an unhandled rejection, which both failures were while the start was awaited there: now the code of 1 has to be there without it.
test('#508: a relay CLI that cannot start ends with code 1 and says why, as it did when its start was awaited at the top level', async () => {
  const taken = registerOwnedServer(http.createServer(), 'the port the relay CLI is given').listen(0, '127.0.0.1');
  await once(taken, 'listening');
  const { port } = taken.address();
  for (const [options, mark] of [['--unhandled-rejections=none', ''],
    ["--import=data:text/javascript,process.on('uncaughtException',(e,origin)=>{console.error('heard:'+e.stack);if(origin==='unhandledRejection')process.exit(1)})", 'heard:']]) {
    for (const [link, reason] of [[[], `listen EADDRINUSE: address already in use 127.0.0.1:${port}`],
      [['--study-url', 'http://example.invalid/'], 'Invalid study service URL']]) {
      const { error, status, signal, stdout, stderr } = spawnSync(process.execPath, [path.resolve('server/server.js'),
        '--game-dir', createOwnedTempDir('holdem-relay-cannot-start'), '--port', String(port), '--token', TOKEN, ...link],
      { encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL', env: { ...process.env, NODE_OPTIONS: options } });
      assert.ifError(error);
      assert.deepEqual({ status, signal, stdout }, { status: 1, signal: null, stdout: '' }, `${options} ended with ${status ?? signal}: ${stderr}`);
      assert.ok(stderr.includes(`${mark}Error: ${reason}`), `${options} gave no reason (${reason}): ${stderr}`);
    }
  }
});

test('REQ-010: known study capabilities cannot be published into view, log, coach or review sinks', async (t) => {
  const relay = await linkedRelay(t, STUDY_URL);
  await post(relay.port, { publishId: 1, view: { legal: null } });
  const before = fs.readFileSync(path.join(relay.gameDir, 'ui-snapshot.json'));
  for (const content of [{ view: { legal: null, note: STUDY_URL } }, { log: [STUDY_TOKEN] },
    { coach: [STUDY_URL] }, { review: STUDY_TOKEN }]) {
    const result = await post(relay.port, { publishId: 2, ...content });
    assert.equal(result.status, 400);
    assert.equal(result.json.code, 'FORBIDDEN_LITERAL');
    assert.deepEqual(fs.readFileSync(path.join(relay.gameDir, 'ui-snapshot.json')), before);
  }
});

test('REQ-010: preexisting study capabilities in persisted public state block startup without rewriting evidence', async (t) => {
  const root = createOwnedTempDir('holdem-study-persisted-secret');
  const raw = JSON.stringify({ revision: 1, publishId: 1, history: [], view: { legal: null, note: STUDY_TOKEN } });
  fs.writeFileSync(path.join(root, 'ui-snapshot.json'), raw);
  let relay;
  t.after(async () => { if(relay?.server.listening) await relay.close(); });
  await assert.rejects(async () => {
    relay = await startServer({ gameDir: root, port: 0, token: TOKEN, studyUrl: STUDY_URL });
    registerOwnedServer(relay.server, 'persisted capability negative');
  }, { code: 'FORBIDDEN_LITERAL' });
  assert.equal(fs.readFileSync(path.join(root, 'ui-snapshot.json'), 'utf8'), raw);
  assert.equal(fs.existsSync(path.join(root, 'lock.json')), false);
});

for(const [field,value] of [['studyUrl',STUDY_URL],['unknown',{nested:STUDY_TOKEN}]]) {
  test(`S7 repair: active capability in raw ${field} blocks startup before projection`,async(t)=>{
    const dir=createOwnedTempDir('holdem-study-raw-capability');
    const raw=JSON.stringify({revision:0,history:[],[field]:value});
    fs.writeFileSync(path.join(dir,'ui-snapshot.json'),raw);
    let relay;
    t.after(async()=>{if(relay?.server.listening)await relay.close();});
    await assert.rejects(async()=>{
      relay=await startServer({gameDir:dir,port:0,token:TOKEN,studyUrl:STUDY_URL});
      registerOwnedServer(relay.server,'raw capability negative');
    },{code:'FORBIDDEN_LITERAL'});
    assert.equal(fs.readFileSync(path.join(dir,'ui-snapshot.json'),'utf8'),raw);
    assert.equal(fs.existsSync(path.join(dir,'lock.json')),false);
  });
}
