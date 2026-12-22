# AI 홀덤 — 아키텍처

## 1. 개요

AI 홀덤은 브라우저 UI에서 policy 또는 LLM 페르소나를 상대로 플레이하고 복습하는 시스템이다. 새 store 기본값은 cash-training·AI 5명·100BB·20핸드·policy v3·휴리스틱 기준표 v3다. 순수 규칙 엔진(`engine/`)은 네트워크·LLM을 모르고, game-loop(`tools/game-loop.js`)가 게임 진행과 자식 프로세스를 소유한다. 웹 경로에서는 detached 앱 서비스가 이 루프를 동일 프로세스에서 하나만 호스팅하고, 기존 직접 CLI는 독립 사이드카로 실행한다. HTTP relay(`server/`)는 UI 게시와 durable 액션 접수를 소유하며 게임 규칙을 실행하지 않는다. 독립 `tools/study-service.js`가 store 학습 요약·드릴을 제공한다. LLM 호출은 `tools/player-runtime.js` 하나를 통하고, 호스트 딜러는 사전 점검·기동·보고만 맡는다.

실행·운영 절차는 [`README.md`](README.md), 호스트별 딜러 절차는 [`AGENTS.md`](AGENTS.md)와 그것이 가리키는 정본 스킬이 담당한다. 이 문서는 경계와 불변식만 다룬다.

## 2. Codemap

| 모듈 | 책임 |
|---|---|
| `engine/cards.js` | 표준 52장 덱 생성·셔플·순위 값(`newDeck`/`shuffle`/`rankValue`). |
| `engine/evaluator.js` | 7장 중 최고 5장 핸드 평가(`evaluate7`)와 점수 비교(`compareScore`). |
| `engine/sidepots.js` | 컨트리뷰션·폴드 집합으로부터 사이드팟을 구성(`buildPots`)하고 승자에게 분배(`awardPots`). |
| `engine/personas.js` | AI 좌석의 표현 필드(이름·말투·성격·아키타입)만 생성. 빈도 파라미터는 `training/policies/`가 소유한다. |
| `training/policies/` | deterministic strategy policy와 RNG. 레이즈 사이징 규칙은 `sizing.js` 한 곳. 엔진은 정책 모듈을 import하지 않는다. |
| `training/tendency/` | 핸드 아카이브에서 관측 빈도 프로파일을 만드는 순수 계층. `compare.js`는 휴리스틱 유사도만 계산한다. |
| `training/policies/strategy-mirror.js` | 관측 빈도로 preflop을 재생하는 파생 정책 `strategy-mirror-v1`. |
| `tools/self-opponents.js` | `--mirror-self`/`--exploit-self` 좌석 배정·마커·재개 검사·리뷰 비교 절. |
| `tools/tendency-cli.js` | store 성향 프로파일 `show`/`check`. |
| `tools/policy-player.js` | `--opponent-runtime policy`일 때 인프로세스 결정. LLM 워밍업을 생략한다. |
| `training/exploit/` | 종료 후 heuristic exploit 비교. EV 숫자는 만들지 않는다. |
| `tools/solver-runtime.js` | Postflop solver 자식. detached process group, RSS/stdout cap, fake adapter. |
| `tools/solve-cli.js` | 한 postflop 결정을 풀어 evaluate와 같은 evaluation 봉투로 돌려준다. |
| 계층 방향 | `tools/ → training/`(순수 함수 import만 허용), `training/ → engine/state.js`(락만), `engine/ → training,tools` 금지, `server/*.js`는 `publish-contract.js`와 담기 원시자만. `test/boundaries.test.js`가 강제한다. |
| `training/postflop/solved-decision.js` | solver 결과 → evaluation 투영(순수). heuristic이면 EV는 전부 null. |
| `tools/evaluate-cli.js` | preflop 평가 프로세스 진입점. 데이터셋 읽기는 여기(호출자)의 책임이다. |
| `tools/preflop-dataset.js` | 데이터셋을 읽어 digest를 대조하고 순수 파서에 넘기는 유일한 지점. 파서가 통과시킨 dataset에만 모듈 전용 브랜드를 달고 `lookup`이 그것을 요구하므로(R5), raw `JSON.parse`로 만든 dataset은 전략이 될 수 없다. |
| `tools/training-stores.js` | R12의 주입자 — `tools/training-store.js`의 fs helper를 `training/`의 저장 모듈에 넘긴다. |
| `tools/fake-solver-adapter.js`, `tools/solver-adapter.js` | solver adapter 레지스트리와 fake adapter. 프로세스 spawn은 tools 책임이다. |
| `tools/build-preflop-baseline.js` | 데이터셋 빌드 스크립트. |
| `engine/hand.js` | 핸드 상태 전이의 본체 — 블라인드 레벨(`blindsForLevel`), `createGame`, `startHand`, `legalFor`, `applyAction`, `forceDefault`. `mode: cash-training`이면 고정 블라인드·핸드 간 top-up·`result: completed`. 토너먼트 레벨은 핸드 주기(`levelEvery`) 또는 플레이 시간(`levelMinutes`, `state.levelClock`, 새 핸드마다 루프가 주는 `--play-ms`)으로 오른다. 토너먼트 규칙 설정(`config.ante`·`config.payouts`)의 검증은 `tournamentRulesOf` 하나다. |
| `engine/positions.js` | 버튼부터의 생존 좌석 순서와 엔진 포지션 라벨(`seatedFromButton`/`positionsOf`). |
| `engine/decision.js` | 액션 적용 전 canonical decision snapshot(`snapshotDecision`). 영속화는 user만, redacted view는 viewer 스냅샷만. |
| `training/` | 엔진 밖 학습 계층. Preflop baseline lookup과 frequency grade. **순수 계층 — 파일 I/O도 `tools/` import도 없다**(R12). fs helper와 데이터셋은 주입받는다. |
| `tools/training-control.js` | 세션 스코프 training authority·평가 멱등·reconcile. 코치 authority와 파일을 합치지 않는다. |
| `training/profile-store.js` | 장기 skill profile. 저장은 `<store>/.training/`. fs helper를 **기본값 없이 주입**받으며, 주입자는 `tools/training-stores.js`다. |
| `tools/drill-server.js` | 게임 서버와 분리된 스팟 드릴 HTTP(별도 프로세스, 게임 서버와 무관). 자체 토큰, 정적 파일은 `server/drill-public/`. |
| `tools/study-service.js` | store inode·pid/startTime·instance identity와 private descriptor를 검증하는 독립 study 수명 소유자. parent attach와 제어 토큰은 UI 토큰과 분리된다. |
| `tools/study-summary.js` | 검증된 학습 이벤트를 게임·연습·평가·재시험별 공개 요약으로 투영한다. |
| `training/play-report.js` | 플레이 리포트(순수): 게임 하나를 합칠 수 있는 요약으로 줄이고 요약들을 닫힌 DTO와 표시 행으로 만든다. 빈도, v3 기준표 대조(실제 든 패 기준), 살펴볼 패턴, 런아웃 운. 점수가 아니다. |
| `tools/play-report-store.js` | store의 끝난 핸드를 복기 라이브러리의 봉쇄 읽기로 읽어 플레이 리포트를 만든다. 끝난 게임을 빠짐없이 읽었을 때만 요약을 메모리에 둔다. |
| `server/public/review-quiz.js` | 종료 화면의 복습 문제(호스트 전용). 문제는 학습 항목에서, 낼 행동은 앱 서버 `POST /api/game/:id/quiz`에서, 기준 빈도와 복습 기록 결과는 답마다 `POST /api/game/:id/quiz-answer`에서 온다. |
| `training/solver/` | 솔버 연구실의 순수 계층. `tree.js`(베팅 트리 추상화), `cfr.js`(벡터형 할인 CFR·착취 가능성), `spot.js`·`ranges.js`(스팟 정규형·digest·한도), `locks.js`(전략을 정해 둔 결정 — 노드 고정의 한도·검사·공유 배열·요약 해시; 고정한 결정은 `cfr.js`와 커널의 모든 순회에서 받은 전략으로만 돌고, 상대가 전부 고정이면 `cfr.js` `bestResponse` 한 번이 정확한 최적 대응이다), `solution.js`(노드 조회·비교·문제 추첨), `preflop.js`·`presets.js`(프리플랍 상황 → 레인지, 프리셋 스팟), `from-replay.js`(복기 접두사 → 스팟). 난수·시계·I/O·데이터셋 읽기가 없다(주입받는다). |
| `tools/lab-service.js` | 솔버 연구실의 서비스: 서버가 들고 있는 스팟, 풀이 자식 하나의 소유, 내용이 나가는 문(`labGate`). 학습 서비스 핸들러(`tools/drill-server.js`)가 첫 `/api/lab/*` 요청 때 만든다. |
| `tools/lab-solver-process.js`, `lab-solver-relay.js`, `lab-solver-child.js`, `lab-solver-watch.js`, `lab-solver-job.js`, `tools/solver-resources.js` | 풀이 자식: 서비스가 말하는 워커(중계 스레드)와 그 스레드에서 자식을 띄우고 메시지를 넘기는 중계, 자식 진입점, 부모의 끝을 지키는 감시 스레드, 풀이 하나의 상태 기계, 스레드·메모리·게임 중 정책. |
| `training/preflop-solver/`, `tools/lab-solver-preflop.js`, `tools/lab-solver-preflop-thread.js` | 깊은 프리플랍 솔버(#498: 2~9인, 15~100BB, BB 앤티, 칩 EV)의 순수 계층과 스레드 실행기. 아직 연구실에 붙지 않았고 시험과 측정만 쓴다. `spec.js`(스펙 정규형과 풀이가 읽는 표의 묶음), `tree.js`·`caps.js`·`sizes.js`(트리 v1·상한 표·크기 표, 단위와 바깥 칸), `settle.js`·`endstate.js`(층별 정산, 끝 상태의 팟·SPR 띠), `model.js`(2·3인 결합 모델과 4인 이상 독립 좌석 모델 — 쇼다운 몫은 `training/pushfold/`의 올인 표에서 읽는다), `eqr.js`(플랍 끝의 EQR 표 v1, 보정 전), `lowrank.js`(3인 가족의 클래스별 저계수 분해, 기본 16항), `kernel.js`·`split.js`(할인 CFR 한 부분의 계산과 단위 나눔의 순서 — 결과 바이트는 스레드 수·답의 도착 순서와 무관하다), `solver.js`·`profile.js`·`result.js`·`labels.js`(같은 스레드 풀이기, 주어진 전략의 평가, 결과 바이트, 단순화 라벨), `footprint.js`(단계별 메모리 추정 — 형식 배열은 실제 할당과 바이트까지 같다). 실행기는 `tools/solver-workers.js`처럼 실패에 닫히고, 모델 텐서·분해 인자·대칭화한 S 는 SharedArrayBuffer 에 두어 워커가 복사 없이 읽는다. `training/pushfold/`와 `training/solver/kernel*.js`는 고치지 않는다. 값은 적어 둔 모델(독립 좌석·보정 전 EQR·정해 둔 크기) 안의 근사이고 GTO 정답의 증명이 아니다. |
| `server/drill-public/lab.html`·`lab.js`·`lab-format.js`·`lab.css` | 솔버 연구실 페이지. 수치는 전부 `/api/lab/*`에서 받고, `shared/`의 솔버 상수를 import하지 않는다. |
| `training/icm/` | 대형 필드 ICM 근사의 순수 계층(#472). `field-model.js`(요청 검증·필드 묶음 모형·작업량 한도), `field-exact.js`(필드가 같은 스택 한 묶음일 때의 정확 동적계획 — 표본 오차 0), `field-mc.js`(지수 경주 몬테카를로 — 표·필드 시계의 전순서, 같은 스택 좌석 평균화, 구성 간 공통 난수), `field-icm.js`(좌석별 지분·버블 팩터·위험 프리미엄과 오차, 두 필드 모형의 범위), `input.js`(호출자 목록을 길이·항목 한 번씩 읽는 단일 리더), `prng.js`(xoshiro128**·자체 ln — `Math.log/exp/pow` 없이 Node 버전 간 같은 바이트), `exact-oracle.js`(≤20인 부분집합 DP 기준값), `error-table.js`(정확 기준 대비 오차 표·층별 판정), `fgs.js`(FGS — 테이블 ICM(2~9인)에서 다음 핸드 몇 개를 푸시/폴드 균형 정책으로 굴린 뒤 ICM을 읽는 미래 게임 시뮬레이션. 정책 집합을 파일럿으로 먼저 얼려 표본 오차와 절단을 분리하고, 쌍 표는 호출자가 넘긴다). 근사의 가정(MH·필드 스택 분포 모형)은 출력에 그대로 싣고 실력·수익·GTO 정답의 증명이 아니다. `shared/icm.js`·`training/pushfold/icm-value.js`는 고치지 않고 `riskPremium`만 가져다 쓴다. |
| `training/pushfold/` | 푸시/폴드 솔버의 순수 계층. `allin-format.js`(올인 에퀴티 표의 바이트 형식·조각·병합), `allin-build.js`(2인 정확 열거·3인 몬테카를로 생성), `allin-tables.js`(SHA-256을 대조하고 클래스 번호로 조회), `pf-game.js`(푸시/폴드 게임 정의 — 2~9좌석, 짧은 스택·강제 올인, 결정이 없는 좌석, BB 앤티를 뺀 라이브 스택, 1/2520칩 단위 층별 정산), `icm-value.js`(ICM 핸드 값·칩 환산 효용·버블 팩터. `shared/icm.js`·`shared/payouts.js`를 그대로 쓴다), `pf-utility.js`(칩 정산 또는 ICM 효용 중 풀이기가 쓰는 보수), `pf-source.js`(표를 가중치·결과 분포 source로 감쌈), `pf-open.js`(재숏의 오픈 레인지 — 2인 표의 "무작위 상대 대비 에퀴티 상위 X%"를 등급별 몫으로. 풀이기는 그 몫을 옵션으로 받아 쓰고 결과에 그대로 싣는다), `pf-solver.js`(2·3인 할인 CFR 풀이기 — 칩 EV 또는 ICM 효용, 2·3인 재숏(`spec.open`) — 와 최적 대응 이득), `pf-model.js`·`pf-indep.js`(4~9인용 **독립 좌석 모델**: 좌석마다 등급을 따로 뽑고 쇼다운 결과만 기존 2·3인 표에서 읽는다. 결정론적이고 이득을 모델 안에서 정확히 계산한다. 팟에 남는 좌석 수 상한 `spec.maxIn`은 `pf-game.js`가 다룬다), `pf-deals.js`·`pf-realdeck.js`(실제 덱 대비 오차 진단 — 인증이 아니라 참고 수치). |
| `tools/build-allin-tables.js`, `tools/solver-cache-dir.js` | 올인 표를 조각으로 만들고 합치는 명령. 2인 표는 `training/data/allin2-v1.bin`으로 커밋하고, 3인 표(19.7 MB)는 해시(`allin3-v1.sha256`)만 커밋해 사용자 캐시에 만든다. |
| `training/pushfold/pf-lab-icm.js`, `training/pushfold/pf-lab-job.js`, `tools/pushfold-tables.js`, `tools/pushfold-lab-service.js`, `tools/pushfold-lab-worker.js` | 연구실의 ICM 계산기와 푸시/폴드 풀이 작업. 계산기(`icmCalculator`)와 작업(`createPushFoldJob`: 모델 선택·반복 한도·이득 인증·노드 격자)은 순수 계층이고, 표 파일을 읽고 SHA-256을 대조하는 일은 `tools/pushfold-tables.js`(3인 표는 `solverCacheDir()`)가 한다. 풀이는 학습 서비스 프로세스 안의 `worker_threads` 스레드 하나(`pushfold-lab-worker.js`)에서 돌고, 서비스 쪽 관리자(`pushfold-lab-service.js`)가 요청을 검사하고(모양·메모리 상한·필요한 표) 스레드의 힙 한도를 요청의 상한에서 정하며(`resourceLimits`; 서비스 안의 스레드는 힙이 차면 프로세스 전체가 끝나므로 상한을 넘는 요청은 시작 전에 거절한다), 종료가 확인된 뒤에만 다음 스레드를 만든다. 풀이는 한 번에 하나이고 CFR 풀이와 서로의 자리를 `replace`로만 대신한다(`tools/lab-service.js`). 자식 프로세스 프로토콜(`lab-solver-*`)은 건드리지 않는다. 화면은 `lab.html`의 ICM·푸시/폴드 탭이며 점수·목표·복습·차트 노출 기록에 아무것도 쓰지 않는다. |
| `shared/reference.js` | 휴리스틱 기준표의 출처·허용 액션·분포 일치 계약. 학습 효과나 solver 권위로 승격하지 않는다. |
| `shared/free-text.js` | 사유·메모 정규화(`normalizeFreeText`). 코드포인트·바이트 상한. import 없음. |
| `shared/seat-roles.js` | 호스트 id `'user'`, 참가자 `h1..hK`, `isHumanSeat`/`humanIdsOf`/`seatLabel`. 서버는 `publish-contract.js` 재수출만 쓴다. |
| `shared/reserved-names.js` | 좌석 예약어(`나` 등). 엔진 페르소나와 참가 이름이 공유한다. |
| `shared/hand-replay.js` | 완료 핸드 복기 투영(`replayRecord`). 엔진 CLI와 서버가 같은 함수를 부른다. 기록의 규칙 버전 판독(`rulesOfRecord`: 버전 없는 옛 기록과 v2·v3만 받고, v3는 닫힌 `antes` 행을 요구)도 여기 하나다. |
| `shared/payouts.js` | 토너먼트 상금 구조(만분율 프리셋·사용자 목록 정규화 `normalizePayouts`, 승자 독식 기본)와 탈락 순위 배정(`placeBusts`). |
| `shared/icm.js` | Malmuth-Harville ICM 기대 상금(부분집합 DP). 스택 합·상금 합은 안전 정수 안이어야 한다. |
| `shared/final-stacks.js` | 최종 스택(`finalStackOf`·`shownStackOf`) — 핸드 도중 종료한(`result: abort`, 열린 핸드 없음, 마지막으로 딜한 `handNo` 가 끝난 `lastHand.handNo` 보다 뒤) 게임은 저장된 좌석 스택 대신 그 핸드를 시작하기 직전의 스택(바로 앞 핸드의 끝 스택, 첫 핸드면 시작 스택, 캐시는 시작 스택, 탈락은 0)을 낸다. 앞 핸드 기록이 없거나 바로 앞 핸드가 아니면 null. 요약·좌석 투영·참가자 최종 결과·ICM 기준이 이 함수 하나를 읽고, 저장 상태는 고치지 않는다. 읽을 수 없으면 요약은 null, 투영은 저장 값. |
| `shared/tournament-equity.js` | 토너먼트 표시 값 — 공개 순위·상금(`placementsOf`: 요약·참가자 최종 상태)과 호스트 전용 ICM 지분(`standingsOf`: HUD, `handEquities`: 리포트). 서버에서만 계산한다. |
| `tools/room-manager.js` | 로비 룸 상태(`open/locked/closed/error`), 참가 코드·토큰 세대, `lockForStart`/`bind`/`unlock`/`release`. |
| `server/public/replay-format.js` | 복기 오버레이용 순수 행 모델(`formatReplay`). 표식 문구와 벳/레이즈 동사. |
| `server/action-receipts.js` | 접수·전달·소비/거절을 원자적 영속 receipt로 기록한다. UI 커밋 뒤 ACK를 기록하고 재시작 시 정확한 identity로 복구한다. 일시정지 gate가 거부한 요청의 취소 원장(`ui-action-cancellations.json`, 현재 결정 한정)도 소유하며, 기록된 요청은 이후 `ACTION_CANCELLED`로만 거부된다. relay 파일 쓰기(`writeRelayJsonAtomic`, 루프의 relay 기동 `lock.json` 병합도 같은 함수)는 rename이 `EPERM`·`EBUSY`·`EACCES`로 거절되면 25ms 간격으로 최대 20번 다시 시도한다(Windows에서 다른 프로세스가 대상을 열고 있는 충돌, `engine/state.js` `commitTmp`와 같은 관례). 시도마다 root identity, 대상이 링크 아닌 단일 링크 일반 파일(또는 없음)인지, 임시 파일의 fd·이름 identity를 다시 확인한다. 실패한 rename 오류는 `renameAttempts`를 싣고, 충돌 끝에 성공한 쓰기는 owner의 관찰자(`observeRelayRenameRetries`)에 알린다. |
| `server/relay-diagnostics.js` | relay의 저장 진단 기록(게임 폴더의 `relay-diagnostics.json`, 최근 32건) — `PERSIST_FAILED`로 답한 게시의 단계·code·syscall·rename 시도 횟수(영수증 판독 실패면 원인의 code·syscall)와, 충돌을 재시도해 성공한 relay rename의 파일 이름·code·횟수. 닫힌 어휘만 쓰고 경로·메시지 원문은 싣지 않으며, 어떤 HTTP 응답에도 싣지 않는다. 기록은 최선 노력이고 자기 쓰기는 재시도·기록하지 않는다. |
| `export/` | 핸드 히스토리 read-only export. 엔진 상태를 바꾸지 않는다. |
| `engine/views.js` | 상태를 플레이어별 공개 뷰·핸드 요약·redacted 기록·통계로 투영(`viewFor`/`turnSummary`/`redactRecord`/`statsReport`). |
| `engine/game-archive.js` | 게임 디렉터리 초기화, 이전 게임 vacate/archive, 서버 pid 생존 판정(`isAlive`), 사이드카 락 존중(내부 `assertLoopAllowsInit`). |
| `engine/state.js` | `state.json` 원자적 I/O(`loadState`/`saveState`)와 이 저장소 전체가 재사용하는 pid(+startTime) identity 기반 owned-lock 프리미티브(`withMutation`/`withNamedLock`/`acquireOwnedLock`). |
| `engine/cli.js` | 엔진의 유일한 외부 표면 — `init`/`new-hand`/`legal`/`apply`/`view`/`step`/`hand`/`stats`/`end`/`resume-check`/`decision-peek` 서브커맨드. |
| `engine/init-options.js` | `init`이 읽는 새 게임 설정의 읽기와 검사 하나 — 플래그 파서, 참가자 파일 문서(8,192바이트), `resolveNewGame`(CLI와 런처의 사전 검사 `assertNewGameRules`가 같이 부른다), `dryRunNewGame`(메모리에서 `createGame`만 불러 보는 시험 호출: 파일·프로세스 없음, 좌석 순서·버튼은 고정). 런처는 락·relay 정지·보관 앞에서 이 읽기로 거절하고, 거절은 같은 이유와 같은 항목 이름(`field`)으로 나온다. |
| `engine/session-catalog.js` | store의 영구 `sessions/<gameId>` namespace와 atomic current selector. normal resolve는 directory scan을 하지 않는다. |
| `tools/app-service.js`, `tools/app-server.js` | store별 앱 수명 락, 비공개 descriptor, 인증된 로비 HTTP와 current game에 한정된 relay 프록시. |
| `tools/session-manager.js` | requestId 저널, app/selection CAS, 순차 명령, 시작/정지/교체 및 crash 복구. |
| `tools/session-control.js` | loop와 relay의 공통 액션 게이트 락. pause ACK 전에 접수 행동·진행 중 작업을 drain한다. |
| `tools/session-launcher.js`, `tools/session-preparation.js` | 기존 CLI와 앱이 공유하는 store launcher 및 초기화 완료 증거. |
| `tools/game-loop.js` | 사이드카 본체 — 부트스트랩(loop 락 → `init` → 서버 기동), 핸드 안 액션 루프, 워치독, 코치 파이프라인, 종합 리뷰, 종료 시퀀스를 한 detached 프로세스에서 오케스트레이션. |
| `tools/player-decision.js` | LLM 결정 분류·베팅이 없는 스트리트의 bet 정규화·안전 진단 투영·교정 메시지. game-loop는 남은 예산 안에서 교정 1회 후 미해결 결정을 보존한다. |
| `tools/player-runtime.js` | LLM CLI를 부르는 유일한 어댑터 — 런타임별 probe·워밍업·세션 유지 결정·1회성 상위 모델 호출과 컨테인먼트 계약을 소유(`RUNTIME_TABLE`). POSIX에서 CLI 자식은 자기 프로세스 그룹으로 띄우고, 직계가 살아 있는 동안 종료 신호를 그 그룹에 보낸다(npm 런처의 손자까지, #297). |
| `tools/coach-control.js` | 코치 authority 상태기계 — `gameEpoch`/`activeOwnerSessionId`/핸드별 `generation`으로 큐·재개·중복 요청을 판정. `.coach-authority.json`이 정본이다: released 전이는 선언과 writer 자신의 검증 결과(`release.verification`)를 행에 같은 원자 쓰기로 남기고, `.coach-adapter-trace.jsonl`은 `traceOutbox`로 뒤따라 맞추는 감사 mirror다(추가 실패가 커밋을 실패시키지 않는다). released는 종착 상태다. |
| `tools/coach-evidence.js` | 영속 코치 행 판정(sidecar 읽기, tuple·identity 충돌, NOT_SPAWNED·legacy 적격성, lsof 스캐너, 시작 시각 관찰)을 loop와 cleanup writer가 공유하는 모듈. `--evidence`는 어떤 검증을 할지 고르는 선택자일 뿐 증거가 아니며, writer는 같은 판정을 자기 관찰로 다시 한다. POSIX 시작 시각은 zone이 없어 TZ 오프셋만큼 다른 값은 교체가 아니라 unknown이다. |
| `tools/publish.js` | 게시 CLI — `engine/cli.js step` envelope의 공개분만 골라 서버에 POST하고 `publishId`를 관리. |
| `publish-contract.js` | `server/`와 `tools/`가 공유하는 계약 하나 — body-byte 상한(65,536)·`publishId` 상한·`gameEpoch = sha256(sessionToken)` 파생. |
| `server/server.js` | HTTP 중계 — `/api/events`(SSE), `/api/snapshot`, `/api/wait-action`, `/api/action`, `/api/publish`, `/api/health`. 토큰 검증만 하고 게임 규칙은 모른다. |
| `shared/player-budget.js` | soft 25초·hard 300초의 결정 세대 예산 검증과 실패 분류. |
| `shared/runtime-bounds.js` | 최근 5,000개 결정 지표·폐기 개수, 마지막 핸드를 보존하는 1 MiB 로그 절단, 만료 참가 요청 정리. |
| `shared/pace.js` | 즉시·빠름·보통·느림의 정책 결정 간격과 절대 결과 표시 구간. |
| `server/public/hand-result.js` | 공개 팟 수여·쇼다운 이벤트에서 핸드 배너와 좌석 행동을 계산한다. |
| `server/public/final-summary.js`, `server/public/final-panel.js` | 최종 순위·누적 손익·개인 요약 표시와 DOM 생성. |
| `tools/session-summary.js` | 완료 핸드 아카이브의 제한된 읽기·증분 캐시·공개 세션 요약. |
| `server/public/app-transport.js` | 앱 SSE 단일 연결·35초 워치독·백오프·종료 스냅샷 복구. |
| `server/public/` | 정적 UI — 테이블(`index.html`/`app.js`/`table.css`), 호스트 로비(`lobby.html`/`lobby.js`/`lobby.css`), 참가 페이지(`join.html`/`join.js`/`join.css`). 한국어. |
| `server/public/design-tokens.css`, `ui-base.css`, `theme-boot.js` | 의미 토큰(테마 B 기본, A·C는 `[data-theme]`), 자체 호스팅 폰트와 공용 컴포넌트, 첫 페인트 전 표시 설정 적용. 페이지 CSS는 토큰만 쓴다(`test/ui-token-usage.test.js`). |
| `server/public/card-render.js`, `motion.js` | 공용 카드 렌더러(접근 이름·4색/2색 덱)와 최종 DOM 위의 장식 모션(모션 줄이기 존중). |
| `server/public/shell-bridge.js`, `shell-embed.js`, `shell-context.js` | 로비·참가 페이지(부모) ↔ 테이블 iframe(자식) 핸드셰이크. 부모가 응답하면 테이블은 자기 상단바를 숨기고 공개 문맥(핸드·블라인드·손익·연결)만 부모 헤더로 보낸다. |
| `server/public/replay-model.js`, `replayer.js` | 복기 레코드를 엔진 정산 규칙으로 재구성·검산하는 순수 모델과 시각 리플레이어. 한 곳이라도 어긋나면 텍스트 목록으로 대체한다. |
| `server/public/help-panel.js`, `display-settings.js`, `onboarding.js` | 도움말 드로어(학습 수치의 의미 = 정직성 고지 정본), 브라우저별 표시 설정, 첫 내 차례 안내(비차단·포커스 유지). |
| `server/public/invite.js`, `vendor-qrcode.js` | 온라인 세션 초대 카드의 복사·QR(무수정 벤더 모듈, sha256 고정). |
| `server/drill-public/` | 학습실(`drill.html`/`drill.js`/`study-format.js`) — 모드 설명, 포지션 다이어그램·핸드 클래스 카드, 기준 빈도 막대. 공용 모듈은 `/public/` 경로로 받는다. |
| `game/` | gitignore된 runtime store — `loop.lock.d/`와 `.session-store/current.json`; 선택된 `.session-store/sessions/<gameId>/` 아래에 `loop-state.json`, `state.json`, server/publish/coach 파일이 있다. |
| `test/` | `node --test` 스위트 — 엔진 단위 테스트부터 사이드카 통합(`game-loop.test.js`), 어댑터 계약(`player-runtime.test.js`), step→publish 통합 계약(`turn-contract.test.js`)까지. |
| `test/helpers/ci-aggregate.mjs`, `workflow-yaml.mjs`, `workflow-matrix.mjs`, `workflow-contract.mjs` | 필수 검사 `linux-suite`·`windows-suite`의 집계 단계(`needs` 결과와 이번 attempt의 jobs API를 함께 보고 matrix가 펼친 다리마다 성공을 요구, API를 못 읽으면 실패 — #407)와 워크플로를 줄·정규식이 아닌 구조로 읽는 YAML 부분집합 판독기·matrix 펼침·계약 점검(지원 밖 구문은 throw — #408). |

## 3. 아키텍처 불변식

- `engine/`은 네트워크도 LLM도 몰라야 한다 — 외부 npm 의존성이 없고, `node:fs`/`node:path`/`node:crypto`/`node:child_process`(로컬 pid 조회) 밖의 무언가를 끌어들이면 안 된다.
- 선택된 session의 `state.json`은 `engine/state.js`의 락(`withMutation`)을 통해서만 바뀌어야 한다 — 사이드카·게시 도구도 상태를 직접 쓰지 않고 `engine/cli.js`를 자식 프로세스로 부른다.
- LLM CLI는 `tools/player-runtime.js` 바깥에서 spawn되면 안 된다.
- 그 자식의 argv에는 세션 id 외의 런타임 값(모델 문자열, 프롬프트, decisionId, 저장소·게임 경로)이 실리면 안 된다 — 프롬프트는 반드시 stdin, cwd는 레포·`game/` 밖의 per-runtime 빈 tmp 디렉터리, env는 `HOME`/`PATH`/`USER`만 상속한다(`USER`는 자격이 아니라 계정 이름이며, 그것 없이는 claude CLI가 자기 credential 저장소를 열지 못한다).
- 활성 게임 여부는 서버 pid와 loop 락 pid **양쪽**이 살아 있다는 것으로만 증명돼야 한다 — 한쪽만 보고 활성/비활성을 판정하면 안 된다(`engine/game-archive.js`의 `assertLoopAllowsInit`, `resume-check`의 `serverPidAlive`·`loopPidAlive`).
- `--resume`은 어떤 경로로도 `init`을 호출하면 안 된다.
- 종료 phase 체크포인트는 역행하면 안 된다: `playing → finalizing → review_generated → review_published → done`. `review_generated` 이후 재개는 선택된 session의 `review.md`를 다시 만들지 않고, 먼저 기록해 둔 sha256으로 그 산출물을 재사용해야 한다.
- 서버는 세션 디렉터리의 `players.json`·`.coach-authority.json`·`state.json`·`hands/hand-*.json`을 **읽기 전용**으로만 참조하며(보안 술어와 완료 핸드의 복기 재계산) 어느 것도 쓰지 않는다 — 게시자의 주장(`view`·machine item의 `handNo`·복기 트리거)은 exploit 게이트·deny 목록·복기 내용의 입력이 될 수 없다; 트리거의 `handNo`는 선택자다.
- **핸드 진행 중** 상대 홀카드·결정 사유·정책 필드는 플레이어 채널로 나가지 않는다. 관전자 예외: `spectatorView`는 게임 config `spectatorCards`가 없거나 정확히 `all`일 때만 진행 중 전 좌석의 홀카드를 싣고, 그 밖의 값(방을 열 때 호스트가 고른 `public`)이면 하나도 싣지 않는다(`test/spectator-projection.test.js`). 결정 사유·비공개 정책 필드는 이 예외에 포함되지 않는다.
- **상대 LLM 플레이어는 사용자 정보를 더 얻지 않는다.** `open`은 AI 좌석만 넓히고, 사용자가 진 쇼다운 패·폴드 카드·사유·메모는 상대 프롬프트에 들어가지 않는다.
- **아키타입·정책 정체는 종합 리뷰까지 비공개.** 복기 투영은 `policyId`·`policyVersion`·`sampledProbability`·`reasonCode`를 싣지 않는다.
- **핸드 종료 후** 공개 범위와 내용은 서버가 저장된 `state.json`·`hands/`에서 재계산한다 — 게시자는 트리거일 뿐이다.
- `reason`·`note`·`forced`·`positions`는 `SAFE_ACTION_KEYS`·`PRIOR_ACTION_KEYS` 밖.
- 코치 proof tuple은 `canonicalPayloadJson` 한 함수.
- 오래된 `gameEpoch`/`activeOwnerSessionId`의 코치 콜백이 새 게임의 상태를 오염시키면 안 된다.
- decision snapshot은 `engine/` 소유이며, redacted 핸드·코치 입력은 viewer 자신의 스냅샷만 남기고 `decisions[].priorActions`를 최상위 액션과 같은 허용 키로 다시 걸러 상대 홀카드·비공개 정책 필드가 새면 안 된다.
- **참가자 채널은 자기 좌석 view·공개 이벤트·나레이션·턴 마감만 싣는다.** 코치·학습·힌트·복기·종합 리뷰·study 링크는 호스트 채널(`'user'`) 전용이다.
- **인간 좌석의 홀카드는 쇼다운 공개분 외에 진행 중·종료 후 다른 플레이어 채널로 나가지 않는다.** 관전자 `spectatorView`에는 위 예외가 적용된다(`spectatorCards=public` 게임은 탈락한 참가자·탈락한 호스트·게임 시작 뒤 들어온 관전자 모두 살아 있는 플레이어가 볼 수 있는 공개분만 받는다. 키가 없으면 `all`이고 `all`은 키를 쓰지 않는다. 호스트 기기의 게임 파일 접근은 범위 밖). `showdownPolicy=open`·`replayReveal=all`은 AI 좌석에만 적용된다. 공개 채널은 닫힌 스키마와 엔진 결합으로, 호스트 텍스트는 그 핸드의 참가자 숨은 홀 집합으로 relay가 검사한다.
- **relay는 loopback 전용이다.** 외부에 열리는 것은 앱 서버의 공개 리스너뿐이고, 그 리스너는 참가 라우트만 안다.
- **좌석 집합은 시작 명령 접수 시점에 룸에서 고정된다.** 게임 중 좌석은 추가·삭제·교체되지 않는다. 참가자가 있는 게임은 새 게임마다 누가 어느 좌석에 앉는지(좌석 순서)를 무작위로 뽑고, 혼자 하는 게임은 호스트 먼저 순서를 유지한다.
- **relay의 접수·전달·ACK는 좌석이 아니라 게시된 유일한 `legal`이 가리키는 결정 하나에 결합된다.**
- **참가자 좌석의 view는 디스크에 이력으로 남지 않는다**(현재 호스트 view만 `ui-snapshot.json`에). 사용자가 입력한 이름은 LLM 프롬프트에 들어가지 않는다.

## 4. 레이어 경계

```
브라우저 (server/public)
   │ SSE /api/events, POST /api/action·/api/publish (token)
   ▼
server/server.js  ──────────────────────────── 중계만, 게임 규칙 모름
   ▲ POST /api/publish (body-byte·publishId 계약 검증)
   │
tools/game-loop.js  (사이드카, detached 프로세스)
   ├─ execFile 자식 ── engine/cli.js (step/apply/…), tools/publish.js, tools/coach-control.js
   ├─ spawn 자식    ── server/server.js (기동만, 이후 독립)
   └─ tools/player-runtime.js → LLM CLI 자식(claude/codex/grok, stdin 프롬프트만)
```

| 의존 방향 | 허용 | 금지 |
|---|---|---|
| `tools/` → `engine/` | `engine/cli.js`를 **자식 프로세스**로 호출, `engine/state.js`의 락·원자적 쓰기·pid 프리미티브를 직접 import(사이드카·게시 도구 자신의 수명 락에 재사용) | `engine/hand.js` 등 게임 로직 함수를 tools에서 직접 import — 상태 변경은 항상 `engine/cli.js` 서브커맨드를 거친다 |
| `server/` → `tools/`, `engine/` | `publish-contract.js`, 그리고 `tools/training-store.js`의 담기 원시자(`openContained`/`writeContained`)와 `tools/session-control.js`의 `withActionGate`/`retryControlWrite`만 — 서버는 별도 프로세스라 주입이 불가능하고 담기 helper를 재구현해선 안 된다. `shared/free-text.js`·`shared/hand-replay.js`는 `publish-contract.js` re-export 경유 | 사이드카 로직 모듈 전부. `test/boundaries.test.js`가 이름 단위로 강제한다 |
| `engine/` → `tools/`, `server/` | 없음 | 엔진이 상위 계층을 참조 |
| 딜러 세션(호스트 LLM) → 게임 루프 | current가 선택한 session의 `loop-state.json` 폴링, 사이드카 기동 | 핸드 안 진행에 관여, 상태 파일 직접 수정 |

## 5. 횡단 관심사

- **락**: pid(+startTime) identity 기반 owned-lock 프리미티브 하나(`engine/state.js`의 `acquireOwnedLock`/`readOwnedLock`/`withMutation`/`withNamedLock`)가 엔진 mutex, 사이드카 수명 락(`loop.lock.d/`), 게시 락(`publish.lock.d/`) 전부에 재사용된다. 새 락 구현을 따로 만들지 않는다. 회수는 stale pid 파일에 하드링크 aside를 붙여 inode를 검증하고 그 aside가 디렉터리를 비어 있지 않게 고정하는 동안만 지운다(경로 재바인딩 방지); 획득은 고유 이름 임시 디렉터리에 pid를 먼저 기록하고 rename으로 설치해 산 락이 한순간도 비어 있지 않게 한다. 회수에는 rename을 쓰지 않는다. 학습 서비스의 읽는 쪽은 회수 이름이 붙은(이름이 둘인) pid 파일을 받아들이지 않는다. 회수자가 죽어 남긴 이름은 서비스 자식만, 락 디렉터리의 경계를 검증한 뒤 치운다(#347 C).
- **게시 계약**: `publish-contract.js`가 body-byte 상한·`publishId` 상한·`gameEpoch` 파생을 `server/`와 `tools/` 양쪽에 단일 소스로 공급해, 두 프로세스가 같은 상수를 따로 정의하지 않게 한다. 복기 채널은 `handReplay` 트리거(`handNos`)만 받고 내용은 서버가 아카이브에서 재계산한다. 형태 불량만 `BAD_HAND_REPLAY` 400이고, 그 밖의 실패는 표식(`REPLAY_NOT_COMPLETED`·`REPLAY_UNAVAILABLE`)으로 강등한 채 `view`·`events`를 커밋한다.
- **원자적 쓰기**: JSON 상태 파일은 `engine/state.js`의 `writeJsonAtomic`이, 리뷰 같은 텍스트 산출물은 `tools/game-loop.js`의 `writeTextAtomic`이 각각 tmp-write-then-rename으로 쓴다 — 프로세스가 도중에 죽어도 부분 쓰기로 상태가 깨지지 않는다.
- **contained I/O**: `tools/training-store.js`의 `openContained`/`writeContained`는 세그먼트 문법(`BAD_SEGMENT`)·조상 `lstat`(symlink 거부)·`O_NOFOLLOW`·열기 후 조상 재-`lstat`(dev/ino)로 경계를 좁힌다. Node 공개 API에 `openat`이 없어 이 검사-열기-재검사는 **완전 봉쇄가 아니다** — TOCTOU 창은 줄어들 뿐이고, 호출자는 root를 신뢰 경계로 둬야 한다. `writeContained({mode:'create'})`는 `link(tmp, dest)`만 허용하며(EEXIST → `EXISTS`) 존재 검사 후 rename으로 덮어쓰지 않는다.
- **관찰 지점**: `game/.session-store/current.json`이 선택한 concrete session의 `loop-state.json`이 딜러 세션의 폴링 대상이다 — phase·port·notices·metrics·halt가 여기 모인다.
- **영구 세션**: 새 게임은 `.session-store/sessions/<gameId>`에서 초기화되고 그 directory는 다음 init 때문에 이동·복사·삭제되지 않는다.
- **로그**: 로그 파일을 여는 것은 사이드카뿐이다(선택된 session의 `loop.log`, append). 사이드카가 띄우는 서버는 `stdio: 'ignore'`로 spawn되므로 자체 로그 파일을 갖지 않는다 — `server.log`는 서버를 손으로 띄울 때 쓰는 셸 리다이렉트일 뿐이다. 공용 로거는 없다.
- **런타임 폴백**: 플레이어·상위 모델 런타임 선택은 `tools/player-runtime.js`의 probe 사다리(`claude → codex → grok`) 하나로 결정되며, 이 판정은 사이드카·서버 어느 쪽에도 복제되지 않는다.
- **기본값과 학습 범위**: fresh store 요청만 새 기본값을 받는다. 명시 llm/tournament·스택·레벨·AI 수·핸드 수·블라인드는 보존한다. legacy API와 resume은 기록된 설정을 사용한다. 새 세션의 휴리스틱 기준표는 v3다: 2~9인 80~150BB 깊이의 오픈(2.5BB)·오픈 대응(3벳 8.5BB)·3벳 대응(4벳 20BB)과 15BB 이하 푸시/폴드·쇼브 대응을 비교한다. 25~250BB 깊이·직면 크기 투영과 트리 밖 선택(림프·소액 레이즈·깊은 올인 4벳)은 점수에서 제외한다. 기존 세션은 기록된 출처(v1·v2)를 그대로 쓰며, v2 기준표는 cash-training 6·8·9인 100BB의 미오픈 2.5BB 오픈과 단일 오픈 대응 8.5BB 3-bet을 지원했다. 80~120BB 스택·2~3BB 오픈·6.5~10.5BB 선택 3-bet은 제한적 투영 참고이며 점수·분포·오답·재시험 통계에서 제외한다. limp·cold-call·multiway·4-bet+·postflop은 지원하지 않는다. 기존 세션과 정책 v1은 기존 기준표를 유지한다. 게임 지표와 연습 지표, source 버전별 점수는 합치지 않는다.
- **별도 study 수명**: store loop 락 소유자가 검증된 서비스에 parent로 붙는다. relay adoption은 pid·listener·세션 인증에 더해 protocol 2/actionReceipts/studyLink와 현재 study URL 일치를 요구한다. 서비스 재시작으로 URL이 바뀌면 identity를 증명한 relay만 교체하고 엔진 view를 동기화한다. 게임 종료는 study를 정지하지 않으며 인증 활동/부모 종료 후 유휴 10분에 정지한다.
- **생성 권한**: 실제 store CLI 프로세스는 catalog·loop 락 생성 전에 umask 077을 설정한다. 호스트·API 호출자의 umask나 기존 디렉터리·foreign 락은 변경하지 않는다.
- **버전 복구**: v1 배정은 정확한 v1 identity로 읽고 v2는 그대로 보존한다. 구버전 profile 검증은 복사본에서 실제 reader로 실행하며 raw 이벤트·평가·processed digest를 대조한다. 결과가 미확인인 accepted/delivered 액션은 rollback을 차단한다. 권위 동기화 후 matching study만 정지하고 호환 버전으로 roll-forward한다.
- **파생 정책 identity**: 자기 복제·공략 좌석은 `players.json`의 삼중항(`policyId`/`policyVersion`/`configDigest`)과 세션 `.policy-configs.json`에 묶인다. digest가 config 본문을 결박하며, 서버·export는 그 파일을 읽지 않는다.

### 학습 보정 (기준표 v3·정책 v3·사실 카드)

- **기준표 v3**: `training/preflop-reference-v3.js`가 결정 스냅샷을 닫힌 coverage 입력(`shared/reference-coverage-v3.js`, schema 2·`preflop-projection-v2`)으로 투영하고, 검증기는 입력에서 다시 유도한 결과와 바이트 단위로 같아야 받는다. 출처 버전과 coverage 스키마는 결박된다(v2=schema 1, v3=schema 2). 비교는 출처별 계약을 따른다(`matchReferenceActionFor`: v3는 행동 클래스, v1/v2는 크기 일치). v1/v2 바이트는 `test/compat-v2-baseline.test.js`가 main 기준선으로 고정한다.
- **결정 사실**: `shared/poker-eval.js`(비트마스크 평가, 콤보 단위 카드 제거, 결합 분포 몬테카를로)와 `shared/decision-facts.js`(이길 수 있는 팟 기준 필요 승률, 분할 팟이면 단일 승률 없음)가 코치·리뷰·복기·판단 보조의 공통 숫자다. 판단 보조는 공개 산술만 보여 주며 사전 힌트(assisted)가 아니다.
- **호스트 전용 학습 경로**: `/api/game/:id/hud`(AI가 받는 것과 같은 엔진 누적 통계, 순위를 기록하는 토너먼트는 순위·상금·ICM 지분), `/report`(완료 핸드의 결정론 점검, 같은 토너먼트는 핸드 전후 호스트 지분), `/reveal`(loop phase `review_published`·`done` 이후에만 AI 성향). `tools/host-insights.js`가 닫힌 투영을 만들고 `app-server`는 인증·현재 게임·epoch만 검사한다. 참가자 리스너에는 없다.
- **코칭 문구**: 새 출력은 `sanitizeCoachingText`로 범위 밖 문장(솔버 권위 주장, 정량 EV)만 지우고 봉인한다. 저장본은 다시 쓰지 않고 검증만 한다. 종합 리뷰 합성이 실패하면 결과 공개 전 평가기 원문과 결정론 점검을 남긴다.
- **정책 v3**: `training/policies/strategy-v3.js`가 기준표 v3와 같은 차트 생성기에 페르소나 폭 변형(`personas-v3.js`)을 얹고, 포스트플랍은 보드 기준으로 좁힌 추정 레인지 대비 에퀴티를 쓴다. 새 게임 배정만 v3이며 저장된 배정은 자기 identity를 유지한다. `tools/simulate-policies.js`가 성향(G5)과 퇴화 전략 내성(G6)을 잰다.
- **학습실**: SR v2(`srsVersion: 2`, 졸업), 통합 목표(`training/goal.js`), v3 층화 평가(`training/drill-strata.js`), 일반화 연습, 차트 보기(`/api/spot`, 평가·재평가·일반화 중 차단, 노출 7일 반영), 추세, 팟 오즈 연습(브라우저 전용).

### 학습 피드백 고리 (플레이 리포트·닫힌 결정·종료 화면 복습)

- **닫힌 결정**: `shared/decision-facts.js` `closureOf`는 콜 뒤에 어떤 베팅도 일어날 수 없는 결정만 닫혔다고 한다 — hero가 액션을 닫고(칩 남은 상대 전원이 벳을 맞춤), 콜 뒤에 칩이 남는 사람이 한 명 이하이거나 리버다. 그 경우에만 `priceVerdict`가 필요 승률과 **추정 레인지** 에퀴티를 칩 기준으로 견준다(10%p는 보고 문턱, 무작위 패 에퀴티는 근거가 아니다). `drawOdds`는 드로 아웃이 나올 확률을 가격 옆에 적을 뿐 판정하지 않는다. 사실 카드 한 줄(`factsLineKo`)과 브라우저 복기 카드가 같은 표식을 쓴다.
- **플레이 리포트**: `training/play-report.js`가 게임별 요약(빈도, 실제 든 패의 v3 기준 빈도 합과 실제 행동, 살펴볼 패턴, 런아웃 운)을 만들고 최근 600핸드 창으로 합친다. 입력은 `tools/replay-library.js` `readReportGame`이 내주는 **검증된 복기 DTO와 호스트 결정 스냅샷**뿐이다 — 참가자의 비공개 패는 어떤 수치에도 들어가지 않는다. 유리한 딜 핸드와 강제 액션은 뺀다. 100핸드당 수치는 비교 가능한 모집단(혼자, 캐시 트레이닝, 모든 AI 액션이 같은 정책 버전을 기록, 파생 정책 없음, 같은 인원·스택, 200핸드 이상)에만 낸다. 기존 점수·목표·SR·학습 효과 프로토콜에는 들어가지 않는다.
- **제공 경로**: 학습실 `GET /api/report`(capability `playReport`), 게임 중 호스트 `report`의 패턴 줄(완료 핸드별 캐시), 종합 리뷰 synthesizer의 `play report` 블록과 기계 리뷰. evaluator는 결과를 모르는 채로 두므로 블록을 받지 않는다. 누적 스캔은 학습실 요청, 루프 부팅·재개(코치용 focus 준비), 종료 리뷰(10초 기한, 넘으면 누적 부분 없이 진행), 로비 진척 요청(아래)에서만 시작하고, 핸드 하나를 줄일 때마다 이벤트 루프를 양보한다. 캐시는 프로세스별이다(학습 서비스와 게임 루프가 각자 읽는다). 세션이 1,000개를 넘거나 읽기 예산(128 MiB)을 넘으면 리포트에 일부만 읽었다고 표시한다.
- **훈련 세션 프리셋과 진척**: 로비의 "훈련 세션" 버튼은 기존 필드(캐시 트레이닝·로컬 정책·AI 5명·BB 단위 100BB·50핸드·빠름·쇼다운/복기 AI 카드 공개·유리한 딜과 파생 정책 끔)를 채울 뿐이다. "적용됨" 표시는 시작 버튼이 보낼 setup(`setupFromForm`)에서 프리셋 항목과 칩 스택·`totalSeats`가 없는지만 견준다(블라인드·힌트·결과 표시 시간은 비교 모집단과 무관해 보지 않는다). 세션 방이 열려 있거나 진행 중이면 setup이 `totalSeats`를 실으므로 버튼을 비활성화한다. 진척은 600핸드 창이 아니라 읽은 전체 게임의 비교 가능한 세그먼트(`segmentRows`)에서만 센다 — `report.results.progress`의 첫 행은 프리셋 모집단(`TRAINING_PRESET_YARDSTICK`, 6인·100BB·정책 `3.0.0`, 없으면 0)이고 나머지는 200핸드 미만인 다른 모집단이다. 결과 세그먼트도 프리셋 모집단을 맨 앞에 둔다. 로비는 설정 화면이 숨김에서 보임으로 바뀔 때 루프백 전용 `GET /api/training-progress`(원격 허용 목록·참가자 리스너에 없음)를 묻고 `{ok, progress: {hands, target, line} | null, pending?}`를 받는다. `pending`이면 화면이 보이는 동안 5초 간격으로 다시 묻고(최대 10번), 원격 호스트 페이지는 묻지 않으며, 503·404·형식 밖 응답이면 줄을 숨긴다. 앱 서버는 이 경로의 스캔 하나와 마지막으로 끝난 결과를 들고 있다. 스캔은 60초가 지나면 이 경로의 몫만 놓고(다른 호출자가 기다리는 스캔은 계속되고, 다 읽은 끝난 게임은 캐시에 남는다) 서버를 닫을 때도 놓는다. 응답 기한(2.5초) 안에 끝나지 않으면 마지막으로 끝난 결과(처음이면 `null`)를 `pending`으로 주므로, 기한 뒤에 끝난 스캔도 다음 요청이 받는다. 같은 게임·상태에서 15초 안의 요청은 그 결과를 다시 쓴다. 다른 게임·상태에서 시작된 스캔의 결과와, 게임 루프 등 다른 호출자가 먼저 시작한 스캔에 합류해 얻은 결과(`reader.scanning()`)는 `pending`으로 주고 다시 쓰지 않는다 — 다음 요청이 새로 읽는다. 앱 서비스 안에서는 게임 루프와 이 경로가 같은 리더·캐시를 쓴다.
- **코치**: 대상은 점검에 걸린 결정 → 그 밖의 결정 → 프리플랍 폴드 순(같은 등급 안에서 비용순)으로 고른다. 프리플랍 폴드만 있는 핸드는 한 문장 평가다. 프롬프트는 사실 카드에 적힌 가격 비교 한 문장만 인용할 수 있고, 준비된 누적 패턴 줄과 대상 결정에 호스트가 적은 의도 메모(같은 decisionId의 호스트 액션 것만)를 자료로 받는다. 핸드마다 봉인 노트 1건이라는 불변식은 그대로다.
- **종료 화면 복습**: 호스트의 로컬 테이블에서 방금 끝난 게임에만 뜬다(참가자·관전자·원격 호스트·지난 기록 열람에는 없음). 두 호스트 경로(원격 허용 목록에 없음)는 끝난 게임(`state.json` `gameOver`)에만 답하고, 본문을 읽은 뒤와 응답 직전에 게임·epoch을 다시 확인한다. 응답 직전 확인에 걸리면 이미 쓴 노출·복습은 남고 기준 빈도는 보내지 않는다(보수적인 쪽).
  - 받는 쌍은 **그 게임이 낸 문제**뿐이다: 그 순간 호스트 snapshot 경로가 주는 학습 항목에 브라우저와 같은 `quizCandidates`(최대 5개)를 적용한 집합이다. 앱에 게임 세션(`manager.session`)이 붙어 있으면 `proxyGame`과 같은 relay capability로 relay의 호스트 snapshot을 읽는다 — 요청자가 끊으면 읽기를 버리고, 64 MiB를 넘으면 거절하며, 본문을 다 받은 뒤 게임과 바인딩을 다시 확인한다. 실패하면 디스크로 돌아가지 않고 503 `RELAY_UNAVAILABLE`(게임이 바뀌었으면 409 `STALE_GAME`)이다. 세션이 없으면 앱 상태가 `ended`/`completed`일 때만 `loadUiState` 복원을 쓰고, 그 밖이나 복원 실패는 빈 집합이다. 캐시하지 않는다.
  - `POST /api/game/:id/quiz`(열기): 기준 빈도를 주지 않고 노출도 쓰지 않는다. 차트 칸이 있는 쌍만 `{spotKey, handClass, choices}`로 돌려준다(`choices`는 드릴 문제와 같은 `legalActionsFor`의 행동 종류 — 드릴 연습 목록 밖 스팟 포함). 발급된 쌍이 있으면 답 경로와 같은 드릴 세션 검사(`quizGate`)를 한다: 측정 모드(평가·재평가·일반화) 세션이 끝났음을 증명할 수 없으면 `GRID_LOCKED`, 세션을 읽거나 모양을 증명할 수 없거나 드릴 답이 미해결이거나 락 경합이면 `STUDY_BUSY`.
  - `POST /api/game/:id/quiz-answer`(답, `{spotKey, handClass, action}`): `tools/drill-cli.js` `answerQuizQuestion`이 드릴 락 안에서 `quizGate`를 통과하고, 그 문제가 내지 않는 행동을 거절(400)한 뒤, 차트 열람 노출을 **먼저** 기록하고 나서야 그 칸의 기준 빈도를 돌려준다(브라우저는 이 응답으로만 피드백을 그린다). 노출 원장 행만 쓰고 최근 열람 파일 쓰기가 실패하면 `STUDY_BUSY`이고 원장 행은 남는다. 이어 v3 스팟이고 같은 출처·스팟·패의 오답 은행 항목이 학습실 규칙(`dueForReview`)으로 복습 시각이 되었으면, 드릴의 채점(`lookupStrategy`·`evaluateDrillAnswer`)과 전이(`scheduleTarget`·`applySrsTarget`)로 복습 시각이 된 항목 중 은행 목록 순서의 첫 항목 하나의 복습 상태만 움직인다. profile·연습 이벤트는 쓰지 않는다. v1/v2 스팟은 노출·피드백만 있고 기록하지 않는다(레이즈 크기 채점). 복습 단계의 오류는 `REVIEW_UNCONFIRMED`로 답하고 노출·기준 빈도는 그대로 돌려준다.
  - `.training/quiz-reviews.json`(1 MiB·500행 상한)이 (게임, 스팟, 패)마다 한 번만 세게 한다: 행은 `pending → applied`, 다음 답이 먼저 끊긴 쓰기를 마무리하고(그 뒤 은행을 다시 읽어 대상을 고른다), 드릴이 그 사이 같은 항목을 복습했으면 `unconfirmed`. 자리가 모자라면 다른 게임의 끝난 행을 삽입 순서로 지우고, 이 게임의 행만으로 차면 기록하지 않는다(`REVIEW_UNCONFIRMED`). 행마다 다시 채점하고 행이 기록된 SR 버전으로 전이를 재현해 검증하며, 하나라도 어긋나면(또는 pending 행의 은행 항목이 없으면) 파일을 그대로 두고 복습 기록만 멈춘다(`REVIEW_LOG_INVALID`, 사람이 고칠 때까지).

### 솔버 연구실 (턴·리버 풀이)

- **무엇인가**: 헤즈업 포스트플랍 부분 게임(턴·리버)을 저장소 안의 순수 JS 할인 CFR로 푼다. 입력은 보드, 시작 팟과 유효 스택, 두 레인지(169 클래스 가중치), 벳 크기 설정뿐이다. 풀이는 그 크기만 있는 게임의 근사 균형이며, 착취 가능성(평균 전략에 대한 두 최선 응수 값의 평균, 레인지 평균 수치)을 함께 낸다(풀이 중에는 20반복마다 재므로 첫 측정 전에는 값이 없다). 플랍·프리플랍·멀티웨이·2인 테이블은 풀지 않는다(2인 차트는 BB가 포지션을 가진다고 보고 만들어졌다).
- **권위의 분리**: 연구실 결과는 게임 평가 authority(`tools/solver-adapter.js` → `evaluateSolvedDecision`)로 올라가지 않는다. 점수·목표·SR·학습 효과 프로토콜·플레이 리포트·profile·오답 은행을 읽지도 쓰지도 않는다. 연구실이 만드는 파일은 트레이너 답 기록 하나(`.training/lab-trainer.json`, 아래 "트레이너 기록")이고, 그것을 해석·집계·수정하는 코드는 `tools/lab-trainer-log.js`와 연구실 서비스뿐이다(보호 store 무결성 검증이 `.training/` 바이트를 해시하는 것은 해석이 아니다). 학습 원장 등록부(`tools/learning-ledgers.js`)에도 없다.
- **레인지와 노출**: 레인지는 고정된 v3 데이터셋의 칸(`tools/drill-cli.js` `labChart`, "차트 보기"가 보이는 양자화 값)을 프리플랍 상황(오픈-콜, 오픈-3벳-콜)에 맞춰 고르고, 이전 스트리트의 행동으로 `training/ranges/coach-estimate.js` `reweightRange`가 재가중한 추정이다(보정되지 않음, 클래스 단위). 레인지 편집으로 만든 스팟은 그 추정 대신 사용자가 13×13 격자에서 정한 가중치를 시작 레인지로 쓴다(서비스 메모리의 스팟 표에만 있고 저장하지 않는다; 원래 스팟은 그대로다). 이것은 차트 내용이므로 내용이 있는 모든 응답(스팟, 노드, 비교, 문제, 그리고 편집기가 읽는 시작 레인지 `spot-ranges`와 편집 결과 `spot-edit` — 이 둘은 원래 스팟의 차트 키로)은 `labGate`를 지난다: 드릴 락 안에서 세션을 검사하고(측정 실행이 끝났음을 증명할 수 없으면 `GRID_LOCKED` — 끝은 "위치가 큐의 끝이고, 지나온 문제마다 바로 그 문제의 답(`questionId` 일치)이 있음"으로만 증명된다; 문제가 하나도 없는 실행은 드릴 자신의 세션 검증(`assertSession`)을 통과하는 기록일 때만 끝난 것으로 본다, 알 수 없는 상태는 `STUDY_BUSY`, 일반 연습은 통과), 차트 열람을 기록하고, **응답을 락 안에서 내보낸다**. 열람 시각은 락을 얻은 뒤에 읽는다. 최근 열람 파일은 키마다 60초에 한 번, 노출 원장 행은 60분에 한 번 그리고 드릴 세션 상태가 바뀌면 즉시 쓴다(원장은 유계라 클릭마다 쓰면 실제 열람 이력을 밀어낸다). 연구실은 드릴 락을 제자리에서 기다리지 않는다: 한 번만 시도해(소유자가 죽은 락은 그 한 번에 회수한다) 잡혀 있으면 `LOCKED`로 물러나고, 서비스가 타이머로 다시 시도한다(100ms 간격, 3초). 제자리 대기는 학습 리스너를 멈추고, 같은 프로세스의 요청이 락을 쥔 채 I/O를 기다리는 중이면 그 요청이 필요한 이벤트 루프까지 멈춘다. store 소유 증명은 문 안에서, 락을 쥔 채, 기록·전달과 같은 호출 스택에서 한다(증명과 기록 사이에 마이크로태스크도 없다 — 그래서 증명은 즉시 답해야 하고, 나중에 답하는 증명은 거절한다). Windows에서 지워지는 중인 락 이름이 내는 `EPERM`은 경합(`LOCKED`)으로 다룬다. 락을 놓거나 죽은 소유자의 락을 회수할 때의 유계 대기(Windows에서 다른 프로세스가 그 이름을 쥐고 있을 때 최대 2초, #265)는 다른 드릴 라우트와 같고 줄이지 않는다: 줄이면 6초 동안 아무도 못 잡는 빈 락 디렉터리가 남는다.
- **내 핸드의 입력 경계**: `training/solver/from-replay.js` `replayPrefix`가 복기 DTO에서 그 결정 시점까지 알려진 것(블라인드, 시작 스택, 포스트, 포지션, 그 결정까지의 액션, 그때까지의 보드, 호스트의 패)만 골라낸다. 다른 좌석의 패, 쇼다운, 이후 액션·카드·결과는 쓰지 않는다. 접두사는 `replayChips`가 엔진 규칙 v2(차례, 맞출 금액, 최소·최대 레이즈, 쇼트 올인의 재오픈, 스트리트 종료) 그대로 정수 칩으로 다시 돌려 모든 행을 대조하고, 어긋나면 고치지 않고 거절한다. 행이 말하는 것은 다른 계산이 쓰든 안 쓰든 전부 대조한다(맞출 금액 `currentBet`, 프리플랍의 빈 보드, 블라인드 포스트의 올인 표시, 엔진의 결정 ID `d-<핸드>-<스트리트>-<순번>`과 그 유일성, 기록의 `button`과 포지션 라벨의 BTN이 같은 좌석인지). 대조는 고른 결정까지의 행에 한한다: 그 뒤의 행이 어긋나도 앞선 결정은 풀 수 있다. rules v2 기록은 v2 행의 모든 필드를 실어야 하고, 그 이전 규칙으로 기록된 핸드는 재생하지 않는다(사유 `legacy`). 앤티가 있는 rules v3 핸드도 풀지 않는다(사유 `ante`). 적격은 처음부터 두 사람이 플랍을 본 오픈-콜·오픈-3벳-콜 팟, v3 크기·깊이 구간 안, 강제 액션 없음이다. 호스트의 실제 패는 추정 레인지에 넣지 않으며, 레인지에 없는 패는 "상대 전략 고정 + 그 패의 최선 응수" 가상 비교로 따로 표시한다.
- **값의 뜻**: 한 결정의 행동 값은 그 뒤로 두 사람 모두 그 풀이의 평균 전략을 따른다고 볼 때의 기대 칩 변화(폴드 0)다. 어떤 노드에 한 번도 오지 않은 손패는 평균이 없으므로 현재 후회 매칭 전략을 쓴다. 레인지 전체가 0.5% 미만으로 쓰는 행동은 그 뒤의 상대 대응이 훈련되지 않아 값을 내지 않는다(표시 규칙; 그 행동 뒤에 상대의 결정이 없으면 — 베팅을 끝내는 콜처럼 — 드물게 쓰여도 값을 낸다). 트리의 금액(`to`, `commit`)은 스팟 시작부터의 누적이고, 화면의 "레이즈 N까지"·"올인 N"은 노드의 `base`(그 스트리트가 시작될 때 두 사람이 넣어 둔 금액)를 뺀 스트리트 기준이다. 판정 라벨은 없고, 표시 구간(팟의 1%·5%)은 수렴한 풀이(착취 가능성 ≤ 시작 팟의 0.5%)에서 값이 있는 행동이 둘 이상일 때만 낸다. 값은 칩 기준이며 토너먼트의 상금 가치를 반영하지 않는다.
- **서비스**: 스팟은 서버가 만들어 서버 메모리의 유계 표에 두고(클라이언트는 `spotId`만), 풀이는 서비스 전체에 풀이 자식(아래 "풀이 자식", 이 항목에서는 워커) 하나다. 워커는 띄운 순간부터 사라진 것이 확인될 때까지(종료 성공 또는 exit 관측) 서비스가 소유하며, 교체·유휴 정지·실패·서비스 종료가 같은 종료를 기다린다. 종료를 확인하지 못한 워커가 남아 있으면 새 워커를 띄우지 않고(`LAB_STUCK`: 페이지는 학습 서비스를 다시 시작하면 풀린다고 알린다), 서비스 종료도 그 사실을 오류로 알린다. 다른 스팟의 풀이는 요청자가 살아 있는 풀이를 지목할 때만 대체한다(`LAB_OCCUPIED`). 내용은 풀이가 멈춰 있을 때만 읽고, 응답마다 개정(반복 수)이 실리며, 비교는 문제를 받은 개정으로만 한다(`LAB_STALE`). 이어 풀기를 워커에 보낸 순간부터 그 응답을 듣기 전까지도 이전 개정의 내용은 나가지 않는다. 페이지는 문제마다 받은 풀이 ID와 개정을 붙여 두고 그 값으로만 채점을 요청하며, 스팟·풀이·선택이 바뀐 뒤에 도착한 응답은 버린다. 페이지는 서비스에 보내는 모든 요청(스팟 만들기, 풀이의 시작·이어 풀기·교체·정지, 진행 폴링, 문 점검, 내용 읽기)을 한 줄로 세워 한 번에 하나만 보낸다. 그래서 두 응답의 도착 순서가 화면을 정하는 일이 없고, 요청을 보낼 때 화면에 있던 스팟·풀이·개정은 응답이 올 때도 그대로다(그것들을 바꾸는 것은 줄에 선 작업뿐이다). 줄에서 기다린 작업은 차례가 왔을 때 전제(같은 스팟·풀이·개정·문제·핸드)를 다시 보고, 달라졌으면 아무것도 하지 않는다. 풀이를 움직이려는 순간 그 풀이에서 읽은 내용은 화면에서 내려가고, 폴링이 다른 개정을 알려 와도 마찬가지다. 진행 폴링이 연속 5번 실패하면 스스로 묻기를 멈추고 따로 "진행 상태 다시 보기"를 낸다(다른 요청의 재시도와 자리를 나누지 않는다). 개정 불일치(`LAB_STALE`)를 만난 읽기는 그 작업 안에서 풀이 상태를 한 번만 묻고, 다시 읽기는 줄 맨 뒤의 새 작업으로 간다(이미 기다리던 문 점검과 클릭이 먼저다); 두 번 연달아 그러면 멈춘다 — 멈춘 동안에는 폴링도 자동 읽기도 하지 않고, 사용자가 "진행 상태 다시 보기"를 누르거나 풀이가 바뀔 때만 다시 움직인다. 문 점검은 한 번에 하나만 줄에 선다. 내용은 문이 확실하게(잠금 경합으로 인한 "다시 물어 달라"나 실패가 아니라) 열려 있다고 답한 지 1분 안에만 보이고, 그 시간이 되면 줄과 무관한 자체 타이머가 가린다(타이머는 시계를 다시 묻지 않고, 경과 시간은 뒤로 가지 않는 시계로 잰다; 잠김 응답은 가림을 걷지 않고, 그 화면 기간의 확실한 "열림"이 가림과 잠김 알림을 함께 걷는다). 페이지가 보이지 않게 되면(숨은 채 열린 페이지는 처음부터) 가리고, 다시 보이면 한 번 더 가린 뒤 돌아온 뒤에 보낸 점검의 확실한 답만 가림을 걷는다(숨은 동안 답한 점검은 걷지 않는다). 가림 뒤에 도착한 내용 읽기의 응답(노드와 그 클래스 상세·답의 클래스 상세·문제·트레이너 답과 그 끝난 거절 `LAB_ANSWERED`·`LAB_QUESTION_GONE`·내 핸드 비교)은 화면 상태에 놓지 않는다: 그 선택이 아직 유효하면 가림을 걷은 뒤 탭을 채우는 차례가 한 번 다시 읽고(같은 문제의 답 클릭이 줄에서 기다리면 그 클릭에 맡기고, 그 클릭의 차례가 다시 가려져 보내지 못하면 빚은 남는다), 그 사이 보낸 다른 읽기가 있으면 그것이 대신한다(#371). 다른 실패는 지금처럼 다루고, 읽기 다시 시도는 가린 동안 쓰지 않으며 걷은 뒤에도 남는다. 보장은 설치 수준이다 — 놓인 읽기 결과는 그것이 놓인, 가림으로 끊기지 않은 보기에서 받은 응답이고(내용은 그때 문을 지났다; 끝난 거절은 문 앞에서 돌아올 수 있다), 가림 전에 놓인 내용은 지금처럼 다시 읽지 않는다. 변경(스팟 만들기·편집 제출·핸드 스팟·풀이)의 응답은 묶지 않는다: 가림 아래 놓인 스팟의 줄 설명(보드·자리·팟·스택)은 걷힐 때 처음 보이고, 그 차트 내용은 걷힌 뒤의 읽기가 가져온다. 기록하는 서비스의 트레이너 답은 채점으로 받은 행동을 알게 된 뒤에는 그 문제에 그 행동만 보낸다(서비스는 같은 행동에 처음 응답을 그대로 돌려준다). 읽기에는 그 읽기를 시킨 탭·선택이 전제로 붙어, 떠난 탭의 읽기는 성공해도 실패해도 새 탭에 아무것도 남기지 않는다. 다만 떠난 읽기가 "개정이 바뀌었다"를 받으면 그 개정에서 읽은 내용은 어느 탭 것이든 즉시 화면에서 내리고, 서비스의 답을 들을 때까지 다음 읽기 직전마다 풀이 상태를 다시 묻고, 비워진 탭은 줄 뒤에 선 작업 하나가 스스로 다시 읽는다. 변경의 실패와 읽기의 실패는 알림과 재시도 버튼을 따로 가지고, 풀이 진행을 읽지 못한 알림은 풀이에 붙어 탭을 바꿔도 남는다. 읽기의 전제가 바뀌는 순간(다른 선택, 다른 탭, 변경) 그 읽기의 재시도와 알림은 함께 사라지므로, 화면에 있는 재시도는 언제나 지금도 유효한 요청이다. 페이지를 떠날 때는 내용을 DOM에서 먼저 지우고 멈추며, 뒤로가기 캐시에서 복원된 페이지는 다시 불러온다. 학습 서비스의 keepalive(heartbeat)는 연구실 내용을 싣지 않는 별개의 요청이라 이 줄에 서지 않는다. 플레이한 핸드의 스팟은 "내 핸드" 탭에서만, 프리셋 스팟은 나머지 두 탭에서만 보인다. 풀기 전에 결정 노드 20,000·추정 메모리 192 MiB로 거절하고, 워커와 타이머는 이벤트 루프를 붙잡지 않는다. capability `solverLab`은 라우트와, 페이지가 불러오는 자산 전부(연구실 파일과 공유 모듈·스타일)가 그 리스너에 함께 있을 때만 싣고, 싣지 않는 리스너는 연구실 전용 파일도 서빙하지 않는다(대상 파일이 실제로 있는지도 기동 때 확인한다; 글꼴은 대체되므로 조건에 넣지 않는다). 종료를 확인하지 못한 워커가 있어도 학습 서비스의 종료 정리(descriptor·락)는 진행한다 — 워커는 이벤트 루프를 붙들지 않고 부모보다 오래 살지 않으므로, 서비스 프로세스는 그대로 끝나고 워커도 따라 끝난다.
- **풀이 자식**: 풀이는 학습 서비스가 `spawn`한 자식 프로세스에서 돈다(`detached` 아님, 파일·락·소켓·자기 자식 없음, 서비스를 넘어 남는 기록 없음). **자식은 부모보다 오래 살지 않는다**: 부모가 fd 3에 파이프를 쥐고 아무것도 쓰지 않으며, 자식의 감시 스레드가 그 끝을 읽기로 기다리다가 EOF나 오류가 오면 자기 프로세스를 SIGKILL로 끝낸다. 부모가 어떻게 죽든, 자식의 다른 스레드가 무엇을 하든 동작하고, 남의 pid를 보거나 남에게 신호를 보내지 않는다. 감시 스레드가 읽기에 이르렀다고 알린 뒤에야 풀이를 시작하며, 알리지 않는 자식은 시작 응답의 상한(30초)에 끝낸다. 그 전에 부모가 사라지면 채널(IPC)이 끊긴 것을 메인 스레드가 듣고 끝낸다. 알린 뒤에는 파이프만 본다. 막힌 읽기 때문에 `process.exit()`와 잡히지 않은 오류가 자식을 끝내지 못하므로 자식이 스스로 끝나는 길은 자기 SIGKILL 하나다(잡히지 않은 오류·거절, 감시 스레드의 끝, 부모에게 메시지를 보낼 수 없을 때 — 부모 쪽 끝이 닫혔거나, 다른 이유의 거절이 줄이 빈 뒤로 20번(250 ms 간격)을 넘음). 서비스는 자식과 직접 말하지 않는다. 서비스가 말하는 것은 계산하지 않는 워커 스레드(중계)이고, 중계가 자식을 띄워 fd 3·채널·`ChildProcess`를 쥔다. 밖에서 끝내는 길은 그 `ChildProcess` 하나이고, 중계 스레드의 이벤트 루프 check 단계에서만 부른다(libuv가 함께 거둔 자식들의 exit를 차례로 알리는 사이에는 풀린 pid에 신호가 갈 수 있다). 자식이 살아 있는데 채널만 끊기면 중계가 끝낸다. 풀이가 실패한 자식은 `failed`를 알리고 계산 스레드와 풀이의 큰 자료를 놓은 뒤 남아, 서비스가 그것을 듣기 전에 보낸 요청에 워커 스레드일 때처럼 답한다. 끝내는 것은 서비스다(다음 풀이·유휴·종료). 멈춘 풀이의 계산 스레드를 잃으면 보이는 것은 바뀌지 않고(상태 그대로, 질의는 멈출 때의 사본으로) 다음 이어 풀기의 첫 반복이 실패한다. 중계는 자식의 메시지를 읽는 즉시 워커의 포트로 넘기므로, 서비스가 듣는 때와 순서는 Node가 워커 스레드의 메시지를 전하는 규칙 그대로다. 중계는 자식의 끝과 채널의 끝을 모두 본 뒤에 끝나고, 워커의 `exit`는 포트를 비운 뒤에 온다. 그래서 마지막 상태가 끝보다 먼저 온다. 서비스가 청하지 않은 자식의 끝은 중계가 채널을 다 읽은 뒤 자식의 끝을 실은 잡히지 않은 오류(`LAB_CHILD_ENDED`)로 스레드를 끝내 알리므로, main의 워커가 죽을 때와 같이 `error`와 이어지는 `exit`로 온다. `failed` 없이 끝이 오면 실패한 풀이다. 자식에게 보내기가 닫힘이 아닌 이유로 거절되면(할당 거절) 중계가 자식을 끝내고, 그 풀이는 `LAB_FAILED`다(main의 워커는 그 요청 하나만 실패했다; 의도한 차이). 스레드의 끝은 그 스레드가 띄운 자식의 파이프를 닫지 않는다(Linux·macOS): 중계 스레드가 자식의 끝을 보기 전에 끝나면 워커는 `exit` 대신 `LAB_RELAY_LOST` 오류를 내고, 서비스는 그 자식을 종료 미확인으로 두어 새 풀이를 받지 않는다(학습 서비스를 다시 시작하면 풀린다). 그 자식은 서비스 프로세스와 함께 끝나며, 그때까지 마지막으로 받은 스레드 수로 돌 수 있고(그 사이 게임이 시작돼도 한 스레드로 줄지 않는다) 메모리를 쥔다. 중계만 잃었으면 자식은 지금 풀이와 이미 넘겨진 이어 풀기를 스스로 멈출 때까지 돈다: 실행마다 계산 시한 120초를 반복 사이에서 보므로, 명목상 (1 + 요청 상한 8) × 120초에 실행마다 진행 중이던 반복·측정·사본만큼의 넘침을 더한 시간이고 엄격한 상한이 아니다(넘침 실측, turn standard 프리셋, 이 Mac 두 run: 한 스레드로 반복 최대 152–157 ms·측정 119–120 ms·사본 29–30 ms, 다섯 스레드로 91–101·36–37·20–21 ms; 더 큰 스팟과 느린 기계에서는 더 길다). 커널에는 요청마다의 시한이 없으므로(실행의 시한은 서비스의 watchdog 하나가 정한다), 끝나지 않는 커널 요청이라는 결함이 겹치면 자식은 학습 서비스가 끝날 때까지 계산한다. 제품에서 중계는 자식을 먼저 끝내므로 이 길로 가지 않는다: 중계가 한꺼번에 쥐는 메시지는 답을 기다리는 요청(풀이마다 8개, 30초 안에 답이 없으면 풀이를 은퇴시킨다)과 시작·스레드 알림(쓰기 줄은 형식상 많아야 8.8 KB), 읽고 있는 메시지 하나(실측 최대 21 KB)뿐이라 중계의 힙은 실측 최대 11 MB다. 내용이 나가지 않는 기준은 서비스가 끝을 들은 때다(main과 같다, 따로 두는 표시는 없다). 자식이 죽은 뒤 서비스가 듣기까지 나가는 것은 서비스가 이미 다 받은 메시지에서 나온 것뿐이고(쓰다 만 메시지는 전해지지 않는다), 모든 순서는 main의 워커가 죽음을 그만큼 늦게 알린 경우와 같다. 그 시간은 스케줄링의 값이라 엄밀한 상한이 없다(자식이 끝나기 직전부터 20회: macOS 중앙값 2.71 ms·최대 3.04 ms, CI의 Linux·Windows × Node 20·22 두 run 중앙값 4.16–9.24 ms·최대 112.86 ms(Linux Node 20의 20회 중 한 번, 그 밖은 10.37 ms 이하); main의 워커는 macOS 중앙값 0.45 ms·최대 0.49 ms, CI 두 run 중앙값 0.72–1.34 ms·최대 1.77 ms). 부모가 죽은 뒤 자식이 사라지기까지의 겹침은 측정에서 최대 442 ms였다(Linux, 자식 6 GB; Windows 229 ms, macOS 11 GB에서 212 ms; 중계 스레드로 바꾼 뒤 다시 잰 값은 최대 270 ms). 메모리가 크면 길어지고, 16 GB와 기계 수면은 재지 않았다. 자식 자신이 멈춰(SIGSTOP) 있으면 깨어날 때까지 끝나지 않는다. 반복은 자식의 계산 워커 스레드(`tools/solver-workers.js`)가 저장을 쥔 채 돌리고, 멈출 때마다 저장의 사본을 JS 트리 아래에 놓아 `cfr.js`의 질의 함수가 읽는다. 다시 돌면 첫 반복 직전에 그 사본을 놓으므로 도는 동안에는 읽을 것이 없다. 워커 수는 성능 코어 수(`hw.perflevel0.physicalcpu`, 없으면 논리 코어 절반 − 2, 최소 1)이고 메모리 한도(물리의 40%, 최대 16 GiB; 사본까지 센다)에 들 때까지 줄인다. 하나로도 넘으면 `LAB_TOO_LARGE`다. store에 `loop.lock.d`가 있으면(읽지 않고 있는지만 본다, 판단할 수 없으면 있는 것으로) 저장을 옮기지 않고 한 번에 한 워커만 계산한다. 시작·이어 풀기 때와 도는 동안 2초마다 본다. 값은 워커 수·동시에 도는 수와 무관하다.
- **트레이너 기록(#363)**: 프리셋 스팟의 풀이가 낸 문제(`deal`)에는 서비스가 발급한 `questionId`가 붙고, 서비스는 그 풀이에 최근 64문제의 자기 사본(경로·자리·패·스트리트·깊이)을 둔다. `POST /api/lab/answer`(`{questionId, action}`만 — 문제가 무엇이었는지는 서비스의 것)는 그 사본으로 채점하고, 첫 답만 응답을 내보내는 `labGate` 안(드릴 락 안, 열람 기록 뒤, 전달 직전)에서 행 하나를 덧붙인다. 같은 행동의 재전송은 워커에 묻지 않고 처음 응답을 그대로 돌려주며(행 없음), 다른 행동은 `LAB_ANSWERED`, 표에 없는 id(축출·다른 풀이·모름)는 `LAB_QUESTION_GONE`(둘 다 409)이다. 락을 기다리는 사이 풀이가 교체·은퇴하면 `LAB_NOT_FOUND`, 같은 풀이가 움직이면 `LAB_STALE`, 채점 중 워커가 끝나도 풀이를 다시 봐 같은 구분을 한다. 행을 쓰지 못해도 응답은 나가고 `recorded: false`가 실린다(재전송도 같은 값). 옛 `grade`(내 핸드 비교 포함)는 행을 쓰지 않는다. 행은 허용 목록 투영이다: 스팟의 종류(스트리트·팟 종류·인원·오프너·포지션·라인·트리 이름·고친 쪽), 버전(차트 키별 출처·내용 해시, 레인지 방법, 정규화한 트리, 규칙 `LAB_TRAINER_RULES`), 풀이의 착취 가능성·반복 수, 문제의 패·클래스·자리·깊이, 답의 행동·빈도, 채점(견줄 수 있음·이유·대안 수·반올림 전 차이 비율 `exact.gapShare` — 공개 응답에는 반올림 값만). 전략·레인지·다른 패의 값은 없다. 파일은 `schemaVersion: 1` 문서 하나를 원자적으로 바꿔 쓰고, 2,000행·2 MiB를 넘으면 오래된 행부터 한 번에 잘라 새 행은 언제나 남긴다(`dropped`·`lastDroppedAt`; 실제 행은 약 1.1 KB라 바이트 상한이 약 1,900행에서 먼저 닿는다). 읽기는 다섯 가지다: 없음·정상·더 새 형식(읽지도 덮어쓰지도 않음)·손상(UTF-8이 아니거나 JSON·모양이 틀림 — 앞의 UTF-8 서명(BOM)은 본문이 아니다; 판정한 그 바이트를 `lab-trainer.corrupt-<시각>.json`으로 보존한 뒤 새로 시작, 보존할 수 없으면 쓰지 않음)·읽을 수 없음(4 MiB 초과 등). 캐시는 없다. 게시는 새 문서를 새 임시 이름에 쓰고 동기화한 뒤 rename으로 제자리에 놓는다 — 첫 파일도 같다(링크를 만들지 않으므로 기록에는 자기 이름 외의 링크가 생기지 않고, 지우는 것은 이 행의 임시 파일뿐이다). rename 직전에 기록을 다시 본다: 없던 파일이면 여전히 없어야 하고, 있던 파일이면 처음 읽은 바이트 그대로이고(크기만큼 다 읽혀야 한다), 다시 읽은 디스크립터의 파일이 읽기 전과 후의 이름 항목(장치·inode·크기·수정·변경 시각)과 같고 이름이 하나여야 한다 — 읽은 뒤의 이름 확인은 그 디스크립터를 연 채로 해서, 그 사이 정체(inode)가 다른 파일로 넘어갈 수 없다(읽는 사이 rename으로 들어오거나 제자리에서 쓰인 파일, 읽기 동안만 바꿔 끼운 디렉터리를 본다). 그리고 `writeContained`가 동기화 직후 임시 파일을 다시 열어 읽어 자기가 쓴 파일(이름 하나)이고 쓴 바이트 그대로이며 읽는 동안 바뀌지 않았는지 확인한 뒤(마지막 확인보다 먼저), rename 직전에는 임시 이름을 한 번 더 보아 링크가 아니고 그 파일 그대로(정체·이름 하나·크기·시각)인지 확인한다(`STAGING_CHANGED`). 그래서 마지막 확인과 rename 사이에는 상위 디렉터리를 다시 보는 조회와 임시 이름 조회만 있다. 실패한 쓰기는 임시 파일을 연 채로, 바뀌지 않은 디렉터리에서 그 이름이 아직 자기 파일일 때만 그 이름을 지운다. 지우지 못했으면 디스크립터의 링크 수를 먼저 보고(이름 조회가 내는 링크 수는 시스템에 따라 꾸며질 수 있다), 하나일 때만 다시 보아(상위 디렉터리, 이름) 디렉터리가 바뀌었거나 이름이 여전히 자기 파일이고 링크가 하나이면 그 조회 바로 뒤에 내용을 비운다 — 지우기와 비우기는 언제나 바로 앞의 조회를 근거로 하고(조회와 비우기는 별개 호출이라, 그 조회가 시작된 뒤 비우기 전에 생긴 변화는 놓칠 수 있다), 다른 이름이 생긴 파일, 바뀌지 않은 디렉터리에서 남이 옮기거나 덮은 파일, 판단할 수 없는 조회는 건드리지 않는다. 아니면 쓰지 않는다(`recorded: false`). 그 확인과 rename 사이, 그리고 게시 뒤에 드릴 락 밖의 프로세스가 하는 일은 확인할 수 없으므로 복원은 학습 서비스를 멈추고 한다(시계가 거친 파일 시스템에서는 마지막 확인과 같은 시계 눈금 안에 같은 길이로 제자리에서 쓰인 기록, 다시 읽은 뒤 같은 눈금 안에 같은 길이로 제자리에서 고친 임시 파일도 그 창에 든다. 정체·크기·두 시각을 그대로 두는 변경 — 수정·변경 시각을 되돌려 쓰는 도구가 같은 길이로 제자리에서 고친 임시 파일이나 기록 — 은 바뀐 바이트를 이미 읽은 뒤라면(나머지를 아직 읽는 중이어도) 시계와 무관하게 보지 못한다; Node는 Windows에서 다른 쓰기를 막는 공유 모드로 열 수 없다. 저장소 디렉터리 안에서 서비스의 호출 사이에 끼어드는 프로세스 — 디렉터리를 바꿔 끼우거나 임시 이름을 빼앗는 — 는 확인 시점까지 해 둔 일만 보여 거절된다). 두 번째 링크가 있는 기록(어떤 이름이든)은 읽지도 쓰지도 않고 아무것도 지우지 않는다(추세는 "읽을 수 없음"). 다시 쓸 때 JSON이 읽은 그대로 쓰지 못하는 행(1e400처럼 담을 수 없는 수, 너무 깊은 중첩)은 어떤 형식도 받지 않는 표식으로 써서 계속 읽지 못한 행으로 남기고, 지운 행 수가 안전 정수를 넘게 되면 쓰지 않는다(`TRAINER_FULL`). 추세(`POST /api/lab/trainer-history`, `period` 7d·30d·all)도 `labGate`를 지나지만(측정 실행 중 `GRID_LOCKED`) 열람을 기록하지 않는다. 행마다 형식(정본 키·타입·트리 설정의 모양·풀이 스트리트 앞의 라인 스트리트) → 규칙 버전(다르면 그 규칙의 단어로 판단하지 않고 `otherVersion`, 차트 조회 없음) → 이 규칙에서의 뜻(프리셋이 만들 수 있는 스팟·자리 순서·문제·채점 조합·차트 키) → 차트 출처·방법·트리가 지금과 같은가 순으로 보고(지금 차트를 읽지 못하면 행의 탓이 아니므로 추세 전체가 이유 `charts`로 읽을 수 없음이며, 조회는 한 번이다), 빼는 이유는 하나만 이 순서로 센다: 다른 버전 → 고친 레인지 → 견줄 수 없음(대안 1개 이하 포함) → 덜 풀린 풀이(착취 가능성 > 0.5%). 행동 번호는 노드 메뉴의 번호라 그 트리의 메뉴 최대 크기로 묶는다(지원 행동 수 `alternatives`보다 클 수 있다). 날짜는 서비스의 지역 날짜다: 행은 그 시각의 지역 날짜에 속하고, 기간의 날짜는 달력 산술로 정한다(자정이 건너뛰어지거나 되풀이되거나, 시계가 자정을 넘어 되돌아가거나, 하루가 통째로 빠져도 날짜는 하루씩이다). `all`은 남은 행 전부(시계를 되돌린 뒤의 "내일" 행 포함), 표는 날짜(7·30일)·스팟 종류 8칸(턴/리버 × SRP/3BP × IP/OOP)·벳 크기 설정 3칸이다. 페이지는 `presets.trainerLog`가 있을 때만 트레이너 탭에 기록 카드를 그리고 답을 id로 보낸다(없는 옛 서비스면 `grade`). 답 버튼은 그것을 그린 문제에 묶여 있어 다른 문제가 그 자리를 차지했으면 보내지 않고, 행동이 메뉴 밖이라는 거절(`LAB_SPEC_INVALID`)은 다시 시도를 내지 않는다. 저장했다는 문구는 서비스가 `recorded: true`라고 했을 때만 보이고(`false`는 저장 못 함, 그 밖의 응답은 "확인하지 못함"), 요청한 기간과 다른 기간의 추세는 보이지 않는다(`LAB_HISTORY_MISMATCH`). 보이는 추세는 내용처럼 1분 가림·문 점검을 따르고, 가림·잠금·탭 이탈·다른 기간·페이지 떠남·인증 거절(어느 요청에서든)에 지워지며, 늦은 응답은 요청 때의 세대가 그대로일 때만 설치한다(설치한 뒤에 1분을 건다). 지워진 추세는 렌더의 맨 처음(포커스를 찾기 전)에 그것을 그렸던 카드에서 숨기고 비운다 — 이후 무엇이 실패해도 화면에 남지 않는다. 보존 줄의 답 수는 읽지 못한 행을 빼고 세고, 잘라낸 수는 행으로 센다. 가장 오래된 답의 날짜는 서비스의 지역 날짜(표의 날짜와 같은 기준)다. 0–99년도 그 해로 세고, 0000–9999 밖의 해는 ISO 8601처럼 부호와 여섯 자리로 쓴다. 한 답의 기록 비용은 `lab-gate` 진단에 있다: 벽시계 `trainerMs`, 그중 서비스 프로세스가 쓴 CPU 시간 `trainerCpuMs`(기록이 클수록 커지는 읽기·검증·자르기·직렬화·복사·비교; 읽지 못하면 `null`이고 답·행은 그대로), 쓰기 단계별 벽시계 `trainerSteps`(read·keep·build·stage·look·publish, 마지막 재읽기가 거절하면 cleanup; 실패한 쓰기는 실패한 단계까지). 설계 합격선 150 ms는 CPU 시간에 건다 — Windows CI 러너에서 staging 파일의 sync가 간헐적으로 수백 ms 걸려(1행 파일도) 벽시계가 150 ms를 넘었다(#378). 벽시계는 보고만 하고, 시험은 답 하나가 게이트 안에서 drill 락을 쥐는 시간을 2.5초(대기자의 3초 − 500 ms) 안으로 본다(`test/lab-study-service.test.js`; 로컬 macOS 2 MiB 직전·2,000행 픽스처에서 벽 약 20 ms, CPU 약 13 ms).
- **호환**: 학습실과 플레이 기록 페이지는 새 import 없이 숨은 링크만 얻었고, 링크는 인증된 health가 `solverLab: 1`을 답할 때만 보인다. 연구실 이전의 서비스가 새 파일을 디스크에서 읽어 서빙해도 두 페이지는 온전히 뜬다(`test/study-static-compat.test.js`).

### Reference coverage v2 (#150)

`training/preflop-reference.js` separates choice-free lookup from choice comparison.
The parser pins immutable data; query results are bound by object identity to their
public decision snapshot. No opponent policy strength or future outcome is read.
`reference-source.json` pins new sessions before catalog commit; absent legacy bindings
resolve v1, conflicting history halts. `training-control` replays v2 evaluation against
the completed canonical decision before acceptance. Optional coverage participates
in summary/detail digests without rewriting v1 canonical bytes.

Profile schema 5 retains raw coverage and source identity while admitting only exact
comparisons to scores, calibration and practice candidates. Event schemas 1–4 remain
readable and their journal bytes are preserved. Source-aware drills resume the source
of their stored queue or assessment. Roll forward with a compatible reader; do not
open v2 stores with an older binary. Issue #147 hint publication remains separate.

새 store 세션은 사전 힌트가 기본적으로 꺼져 있다. `--hints on`으로 켜면 현재 사용자 프리플랍 판단의 휴리스틱 기준표(새 세션 v3, 기존 세션 v2) 빈도를 표시한다. `--hints off`는 수치를 표시하지 않는다. 설정은 세션 동안 고정되며 재개 시 생략하면 기존 값을 따른다. 구버전 세션에는 힌트를 추가하지 않으며 새 세션을 시작해야 한다. 힌트 게시 전에 보조 기록을 영속 저장하므로 실제 화면을 보지 못했어도 보조받은 판단으로 남을 수 있다. 해당 판단은 독립 점수·분포·오답·재시험·목표에서 제외하고, 해당 핸드 전체는 자기 성향의 독립 60핸드 표본에서 제외한다. 투영은 계속 비채점이며 기존 v1 출처는 보존한다.

힌트 숫자의 권한은 엔진 `hint-expose` 마커와 순수 사전 조회 결과의 재계산으로 검증한다. relay의 `tools/hint-proof.js` 예외는 제한된 읽기와 검증만 허용한다. relay는 명시적 판정이나 출처 descriptor가 바뀐 증거(relay가 처음 본 정체·내용과 다름, 읽는 중 교체)에만 그 수명 동안 힌트를 끄고, 읽기 기한 초과 같은 일시 실패는 그 게시의 힌트만 버린다. 판정 없이 끝난 초기화는 힌트가 실린 게시에서 최대 3번, 5초 간격으로 다시 한다(#347 C). SSE 이력에는 숫자를 저장하지 않고 현재 판단만 재검증하여 전달한다. 액션 durable 접수 직후 revision 없는 `hint-clear`로 숨기며, 브라우저는 별도 세대로 오래된 snapshot의 재표시를 막는다. Profile/event schema 6은 명시적 assistance를 저장하고 기존 1~5 저널은 다시 쓰지 않는다. 새 drill session은 schema 3이며 기존 1/2의 pending 비교 형식을 유지한다. 이 형식을 쓴 store는 호환 버전으로 roll-forward하며 구버전 프로그램으로 열지 않는다.

Schema 1~5 derived profile을 `show` 등으로 읽어 schema 6으로 재구축하는 것도 roll-forward 경계다. 원본 저널을 보존한 채 호환 바이너리에서 재구축하며, `--hints off`나 구 profile 백업만으로 이미 추가된 schema 6 저널을 downgrade하지 않는다.

## 웹 로비 수명

`app.lock.d`는 앱 수명, `loop.lock.d`는 현재 게임 수명이다. pause는 loop lock과 relay를 유지한 채 `run()`을 park한다. managed relay는 명시된 control protocol v1을 사용하며 `.session-control.json`이 없거나 손상되면 액션을 거부한다. legacy relay에 자동으로 이 규칙을 추정 적용하지 않는다. 공유 제어 락 안에서 게이트 변경과 receipt 접수를 직렬화하며 네트워크/엔진 await는 락 밖에서 수행한다.

앱 HTTP는 Host·Origin·Authorization을 검사하고 current gameId/epoch에 묶인 snapshot/events/action-status/training-detail/action만 전달한다. publish/wait-action은 공개 프록시가 없다. gameEpoch는 기존 private sessionToken의 SHA-256이며 앱 토큰과 구별한다. 중도 종료는 엔진 `result: abort`와 loop `phase: aborted`, `endedAt`으로 기록한다. 정상 완료 `done`, `finishedAt`, 종합 리뷰와 구분한다. 미완료 핸드는 private abort audit에 남기고 완료 핸드 archive에는 쓰지 않는다.

공개 리스너는 앱 서버만 띄운다(기본 `0.0.0.0:8899`, `--public-port`/`--public-host`, `--tls-cert`/`--tls-key`). 참가 라우트(`/join`, `/api/join`, `/api/p/*`) 외는 404다. 주소당 연결 32·전체 128, 같은 주소의 `/api/join`은 분당 10을 넘으면 429, 참가자 SSE는 좌석당 4다. relay history는 바이트 예산으로 자르고, 참가자 프레임은 메모리 링(200)이며 영속 `ui-snapshot.json` history에는 `views`가 없다.

명령은 부작용 전에 `.app/commands/<requestId>.json`에 저장한다. 동일 payload 재전송은 CAS보다 먼저 같은 receipt를 반환한다. 새 게임은 락 획득 후 UUID/selectionVersion을 예약하고 staging init 완료 hash를 남긴 뒤 current를 교체한다. crash 복구에서 불완전한 staging은 보존하고 `RECOVERY_REQUIRED`로 닫는다. 게임이 복원되면 자동 플레이하지 않고 paused 상태로 대기한다. 구현·검증 근거는 `docs/implementation/lobby-session-*.md`에 있다.

### 진행 속도와 결과 대기

`shared/pace.js`의 프리셋을 game-loop가 적용한다. policy 결정 전에 액션 간격을 기다리고, 마지막 액션 게시 뒤 다음 `--new-hand` 전에 결과 대기를 기다린다. 결과 대기 길이는 setup `resultHoldSec`(0~30초)가 있으면 그 값, 없으면(기존 게임) pace의 결과 대기이고, 올인 런아웃 간격은 늘 pace를 따른다. 두 대기는 별도 AbortController를 쓰며 반환 직후 stop/pause를 다시 확인한다. pause는 현재 결과 대기를 소진한 것으로 취급한다.

`resultHold {handNo,startAt,until,runoutStepMs,runoutStreets}`는 `turnDeadline`과 같은 envelope 층의 절대 시각 메타데이터다. relay는 검증·보관·전달만 하며, 부가 게시와 같은 완료 핸드 재게시에도 유지하고 새 핸드에는 지운다. 스냅샷과 영속 파일에도 들어가므로 재접속자의 기준 시각이 같다. 지난 `until`은 무해하다. 게시 재시도는 최초 시각을 유지한다.

호스트 전용 `POST /api/game/:id/skip-result`는 게임 epoch와 handNo를 검사한다. 이는 durable 게임 명령이 아닌 활성 타이머 해제이므로 명령 저널 밖에 있고, 현재 결과 대기만 끊으며 policy 간격에는 영향을 주지 않는다. 사람 좌석이 둘 이상이면 적용하지 않는다.

### 토너먼트 앤티·상금·순위 (규칙 v3)

`rulesVersion`은 그 핸드가 따른 **규칙 집합의 id**다(형식 번호가 아니다). v2는 블라인드만, v3는 v2에 BB 앤티를 더한 규칙이다. `config.ante {format:'bb', bbPercent}`가 있는 게임의 핸드만 v3이고, 그 밖의 핸드(옛 게임, 앤티 없는 토너먼트, cash)는 v2 그대로다.

- **앤티는 죽은 돈이다.** 순서는 SB → BB → BB가 남은 스택에서 앤티(`max(1, round(BB×bbPercent/100))`, 정수 반올림). 기록은 `hand.antes = [{playerId, amount, allIn}]`(행 최대 하나, 블라인드가 스택을 다 쓰면 빈 배열)이고, `contribs`·`bets`·`currentBet`은 살아 있는 칩만 센다. `potTotal`·`potBefore`·`pots[0]`에는 앤티가 들어 있다 — 앤티를 낸 좌석이 올인이어도 앤티는 모든 좌석이 다툴 수 있는 첫 팟에만 들어간다.
- **읽는 자리는 허용 목록이다.** 기록·복기·내보내기·relay 검사는 `rulesOfRecord`로 버전 없는 옛 기록과 v2·v3만 받고, v3는 `antes` 배열을, 그 밖은 `antes`가 없음을 요구한다. 모르는 버전은 고치지 않고 "지원하지 않음"이다. 솔버 연구실은 그렇게 걸러진 복기 DTO를 받아 v3를 사유 `ante`로, 버전 없는 기록을 `legacy`로 거절한다.
- **state schema 3**은 앤티 또는 승자 독식이 아닌 상금이 있는 게임이다(`engine/hand.js` `assertStoredTournamentRules`가 둘을 묶고 저장된 설정의 모양을 검사한다 — 엔진은 딜과 결정 기록 전에 `STATE_INVALID`로, relay는 `validatePrivateEngineState`에서 거절한다). 상금만 있는 게임의 핸드는 v2이지만 state는 3이다 — 옛 학습 서비스가 그 게임을 칩 기준으로 채점하지 못하게 하려는 것이다.
- **순위**: 새 토너먼트는 `state.placements`에 탈락 순서대로 순위를 남긴다(같은 핸드에서 둘 이상 탈락하면 시작 스택이 큰 쪽이 위, 같으면 공동 순위). 옛 게임 재개에는 이 키가 생기지 않는다.
- **채점 제외**: 결정 스냅샷의 `anteChips`(v3 핸드면 0이어도 있음)·`paidPlaces`(2 이상)를 보고 기준표 v1·v2·v3 채점기·사전 힌트·플레이 리포트 대조가 `ANTE_UNSUPPORTED`·`PAYOUTS_UNSUPPORTED`로 뺀다(`tournamentScopeReason` 하나). 솔버 연구실은 v3 핸드를 사유 `ante`로 거절한다. 기준표·정책·솔버는 앤티와 상금 구조를 모델링하지 않는다.
- **바이트 보장**: 옛 게임의 재개, 앤티 없는 새 승자 독식 토너먼트(`placements` 키만 다름), cash는 이전과 기록·이벤트·뷰가 바이트까지 같다(`test/rules-v2-unchanged.test.js`의 골든 대조).

### 시간 기반 블라인드 레벨

토너먼트의 `levelMinutes`(1~60, 로비 기본 2) 게임은 루프가 재는 **플레이 시간**으로 레벨을 올린다. 플레이 시계는 루프가 마지막 park에서 깨어난 뒤 정지 전까지만 흐르고(일시정지·정지·앱 종료 동안 멈춤), 바깥으로 나가는 값은 정수 ms다. 레벨은 적용된 핸드 시작부터 `levelMinutes`분 동안 유지되고, 시간이 다 되면 다음 핸드에서 한 단계만 오른다(긴 핸드가 레벨을 건너뛰지 않음). 엔진이 `state.levelClock {levelStartedMs, playMs}`를 단조로 보관하고, 루프는 `loop-state.playClockMs`를 게시 전·10초마다·park 때 기록한다(정지와 잠금을 잃은 인스턴스는 기록하지 않음). 재시작은 두 값 중 큰 쪽에서 이어 간다.

`levelClock {levelMs, remainingMs, at, running, nextBlinds}`는 `resultHold`와 같은 envelope 층의 공개 메타데이터다. 루프가 진행 중 핸드의 view 게시에만 싣고(재전송 `--retry` 제외), 종료 view에는 싣지 않아 relay가 지운다. relay는 view 없는 부가 게시에 유지하고, 시간 방식이 아닌 게임에는 키 자체를 보이지 않는다. 임베드된 테이블은 상단바를 숨기므로 남은 시간은 셸 헤더 컨텍스트(`levelSecondsLeft`)로 올리고, 일시정지는 그것을 아는 로비·참가 페이지가 `일시정지`로 표시한다.

## 결과 표시와 제어 경계

새 로비의 진행 속도는 `즉시/빠름/보통/느림` 중 기본 `보통`이다. setup의 `pace` 및 legacy `--pace`는 `instant/fast/normal/slow`를 쓴다. pace가 없는 기존 게임은 즉시 진행한다. 핸드 결과 배너·런아웃·좌석 행동 배지는 공개 이벤트로 만들고, 턴 카운트다운은 서버가 저장한 같은 마감 시각을 쓴다. 결과 카드는 그 핸드의 공개 이벤트(쇼다운 공개 패·보드)만으로 승자별 획득액·족보·베스트 5장, 모든 자격 상대가 공개된 팟의 판별 근거, 스트리트별 보드와 런아웃, 모든 팟의 수령자를 보이며, 금액은 그 핸드의 블라인드로 환산한다. 다음 핸드가 시작된 뒤와 게임 종료 후에는 `직전 결과`로 다시 연다. 폴드 표시는 다음 핸드 시작까지 남고, 토너먼트 탈락 좌석은 자리를 지킨 채 이름+탈락으로 축약된다. 단독 인간 게임의 호스트만 결과 대기를 건너뛸 수 있다. 모바일의 금액·메모 버튼은 보조 입력을 펼친다.

게임 종료 시 리뷰를 기다리지 않고 결과 화면을 표시한다. 요약을 읽는 동안 기존 순위가 보이며, 확인된 종료 시 리뷰가 없으면 그 사실을 표시한다. 종료 후 로비·참가자 테이블을 유지한다. 호스트 `GET /api/game/:gameId/summary`와 참가자 `GET /api/p/game/:gameId/summary`는 인증·게임 세대·종료 상태를 검사하며, 참가자 요약은 토큰당 2초에 한 번 허용한다. 손상·누락 기록은 손익을 임의로 채우지 않고 불완전으로 표시한다.

호스트 `POST /api/game/:gameId/skip-result`는 같은 핸드의 대기만, `POST /api/app/interrupt-decision`은 soft 대기 중인 같은 게임·결정·세대의 AI 호출만 제어한다. 취소는 자식 종료 확인을 기다린 뒤 복구 상태로 전환한다. 이후 웹 UI에서 재시도한다. 늦은 완료·이미 반영된 액션을 취소로 덮어쓰지 않는다. 두 제어는 일반 명령 저널을 기다리지 않아 일시정지와 교착하지 않는다.

진단 `metrics`는 최근 5,000건을 보존하고 `metricsDropped`에 폐기 개수를 누적한다. relay 화면 로그는 1 MiB를 넘으면 오래된 핸드 단위로 줄이되 마지막 핸드는 단독으로 1 MiB를 넘어도 보존하므로 하드 상한은 아니다. 새로고침 후 잘린 과거 핸드의 로그 복기 진입점은 사라질 수 있다. 전체 결과 요약은 화면 로그가 아닌 완료 아카이브에서 계산한다. 진단 이력은 기존 loop-state로 재개하면 유지된다. loop-state가 없어 재구성한 경우에는 `metrics`와 `metricsDropped`가 0부터 시작하므로, 폐기 누계가 0이어도 게임 전체 표본이라고 단정하지 않는다. 참가 요청 주소 목록은 1,024개 초과 시 60초가 지난 항목을 청소하며 활성 주소 수의 하드 상한은 아니다.
