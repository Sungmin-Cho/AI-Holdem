---
name: start-game
description: AI 홀덤 웹 로비 열기 — 모드 선택, 게임 시작과 일시정지
metadata:
  argument-hint: "[AI수 1~8] | resume [--stack N] [--level-every N]"
  user-invocable: true
---

# start-game

## L. 기본 진입: 웹 로비

새 게임 요청(`start game`, `/start-game`)은 웹 로비를 연다. 아직 엔진 init이나 플레이어·코치 LLM을 호출하지 않는다. 모드와 AI 수를 고르고 실제 게임을 시작하는 것은 웹 UI의 `게임 시작` 버튼이다.

1. 저장소 루트와 `node --version`(20 이상)을 확인한다.
2. store의 절대 경로를 정한다(기본은 이 저장소의 `game/`). 기존 게임 파일·락·토큰을 직접 수정하지 않는다.
3. `node tools/app-service.js <absolute-store> --player-runtime <host>`를 실행한다. host는 Claude Code=`claude`, Codex=`codex`, Grok=`grok`이다. 서비스가 있으면 검증 후 같은 인스턴스에 연결한다. app-service가 하나의 game-loop를 직접 소유하므로 별도 game-loop 사이드카를 추가 기동하지 않는다.
4. 반환된 `http://127.0.0.1:<port>/#token=...` 링크를 브라우저로 열고 **“게임 로비를 열었습니다. 모드와 AI 수를 선택해 시작하세요.”**라고 보고한다. 링크는 현재 사용자에게만 제공하며 로그·PR·위키에 토큰을 복사하지 않는다.

명시한 모드·AI 수·스택·블라인드·핸드 수·상대 방식·공개 옵션은 로비 기본 선택으로 보존한다. 구조화 JSON 파일을 작성하고 위 명령에 `--setup-file <absolute-json-file>`을 추가한다. 허용 키는 `shared/game-setup.js`의 SETUP_KEYS이며 `aiCount`는 숫자 1~8이다. raw shell 옵션/모델 문장을 JSON 값이나 argv에 끼워 넣지 않는다. 충돌한 옵션은 검증 오류를 보고하고 임의로 버리지 않는다. cash의 칩 단위 `stack`을 명시했다면 `stackBb`를 추가하지 않는다. 로비 토너먼트의 기본 상대 방식은 policy이며 명시 LLM은 유지한다.

로비 **온라인 세션**은 공개 포트 8899(옵션 `--public-port`, 표시 호스트는 `--public-host`)로 LAN 참가 링크를 만든다. HTTP가 기본이고 `--tls-cert`/`--tls-key`가 있으면 HTTPS다. 멀티 세션은 앱으로만 재개한다.

끝난 게임(완료·중도 종료)이 current로 남아 있으면 로비가 먼저 열리고, 직전 결과는 **직전 게임 결과 보기**로 볼 수 있다. 로비를 연 채로 게임이 끝나면 결과가 먼저 보이고 테이블이 유지된다.

웹 메뉴는 일시정지, 계속하기, 같은 설정의 새 게임, 모드 선택, 게임 종료를 제공한다. 메뉴 닫기·Escape·모드 선택에서 돌아가기는 자동 재개가 아니다. 모드 변경/재시작/종료 확인은 웹 UI에서 처리한다. 앱 종료는 `npm run app:stop -- <absolute-store>`이고 학습 서비스는 독립적으로 유지된다.

기존 standalone loop가 살아 있으면 로비는 외부 실행 상태를 표시한다. 해당 loop를 탈취하거나 강제 종료하지 않는다. 인증된 앱 서비스가 있다면 `resume` 요청도 로비로 연결하여 웹에서 계속하도록 한다. 앱 서비스가 없는 기존 standalone 게임에 사용자가 **명시적으로 legacy 직접 실행 또는 `resume`을 요청했을 때만 아래 기존 §1~§7 절차를 사용한다**. 새 게임 요청에 아래 직접 실행 절차를 적용하지 않는다. 중도 종료는 `phase: aborted`, 정상 완료는 `phase: done`이며 둘을 혼동하지 않는다.

## Legacy 직접 실행 참고

아래는 위 §L에서 지정한 기존 standalone 실행/재개에만 적용한다. 새 게임 요청은 웹 로비 경로를 사용한다.

게임 루프는 **사이드카**(`tools/game-loop.js`)가 소유한다. 부트스트랩(loop 락 → `init` → 서버 기동)부터 핸드 안 액션, 코치, 종합 리뷰, 종료까지 전부 그 노드 프로세스 안에서 돌고, 플레이어·코치·리뷰 LLM은 사이드카가 부르는 무도구 CLI 자식이다.

딜러(이 세션)가 하는 일은 셋뿐이다: **사전 점검 → 사이드카 기동 → 보고.** 게임이 시작된 뒤에는 **개입하지 않는다** — 핸드 안 딜러 라운드는 0회다.

사용법: `/start-game [AI수 1~8]` (옵션 `--stack N`, `--level-every N`, `--level-minutes N`, `--result-hold-sec N`, `--blinds SB/BB`, `--mode cash-training|tournament`, `--stack-bb N`, `--hands N`, `--opponent-runtime llm|policy`, `--showdown-policy open|standard`, `--replay-reveal all|showdown`, `--mirror-self`, `--exploit-self`). 새 store 게임의 기본은 cash-training·AI 5명(6인)·100BB·20핸드·policy v2·showdownPolicy=open·replayReveal=all이다. `--mirror-self`/`--exploit-self`는 policy 런타임과 누적 60핸드가 필요하다. 부트 로그 코드 `TENDENCY_INSUFFICIENT`는 표본 부족으로 기동을 거부한 것이다. 중단 재개: `/start-game resume`.

저장소 루트에서 실행. `game/`은 런타임 상태(gitignore)이고 사이드카·엔진만 쓴다.

## 절대 규약

- **게시는 `tools/publish.js`만 한다.** 그 도구만이 `visibility==="public"` 필터와 `publishId` 증가를 책임진다. 딜러는 게시하지 않는다 — 사이드카가 한다.
- **모델이 만든 문자열을 셸 인자에 넣지 않는다.** 사이드카는 프롬프트를 stdin으로, 본문을 파일로만 흘린다. 딜러가 남기는 모델 유래 문자열은 practiceFocus 파일 하나뿐이고, argv에는 그 **경로만** 넘긴다.
- 사용자 노출 문자열은 한국어. **핸드 진행 중** 상대 홀카드·결정 사유·정책 필드는 공개하지 않는다. **핸드 종료 후** 공개 범위는 store 초기화 시 기록된 `showdownPolicy`(AI 좌석 쇼다운 전원 공개, 기본 open — 사용자 좌석은 표준 규칙)와 `replayReveal`(복기 뷰·코치 입력의 상대 카드·사유 범위, 기본 all)이 정하고, 복기 내용은 서버가 아카이브에서 재계산하며, 상대 LLM 플레이어는 복기 정보를 받지 않는다. 아키타입·정책 정체는 종합 리뷰까지 비공개다.
- 워치독·사용자 무제한 대기·서버 자가치유는 사이드카 소관이다. 명시한 llm 모드에서 적격 플레이어 런타임이 없으면 기동을 중단한다. 기본 policy 모드는 플레이어 LLM을 요구하지 않는다. 상위 모델이 없으면 LLM 코치·리뷰 설명 불가를 알리고 사실 기반 기계 피드백을 제공한다. 소유권·저장·복구 오류는 halt로 보고한다.

---

## 1. 사전 점검

1. `node --version` — major ≥ 20이어야 한다. 미달이면 중단하고 사용자에게 알린다.
2. **영구 세션**: 새 게임은 `game/.session-store/sessions/<gameId>/`에 처음부터 생성된다. 이전 세션은 다음 init 때 이동·복사·삭제되지 않는다. 이번 MVP에서는 이전 review 자동 전달은 하지 않는다.
3. **잔여 게임 판정** — `game/`에 상태가 남아 있으면:

```bash
if [ -f game/.session-store/current.json ]; then
  SESSION_DIR=$(node -e 'const fs=require("fs"),p=require("path"); const c=JSON.parse(fs.readFileSync("game/.session-store/current.json")); process.stdout.write(p.join("game/.session-store",c.sessionRel))')
  node engine/cli.js resume-check --game-dir "$SESSION_DIR" --lock-dir game
else
  echo '{"ok":true,"current":null}'
fi
# {ok, serverPidAlive, loopPidAlive, port, sessionToken, stateVersion, phase, toAct,
#  archiveRepaired, archiveStatus: "healthy"|"repaired"|"repair_failed"}
```

`serverPidAlive`와 `loopPidAlive`는 **동격**이다 — 둘 중 하나라도 참이면 활성/잔여 게임이다. 하나라도 참이면 **사용자에게 묻는다**: 이어서 할지(§5) vs 새 게임. 추측으로 기동하지 마라.

`archiveStatus`가 `repair_failed`면 그 사실을 사용자에게 먼저 알린다. 그 핸드 기록은 코치·리뷰가 읽을 수 없다.

---

## 2. 시작

인자가 없으면 기본 cash-training으로 `n=5`(6인), 100BB, 20핸드, policy v3, 휴리스틱 기준표 v3다. 범위 1~8. 아래 기동문의 `--ai <n>`에는 기본 5를 넣는다. 새 `--store-dir` 게임은 mode와 무관하게 `showdownPolicy=open`, `replayReveal=all`을 주입한다. 명시한 `--showdown-policy standard`·`--replay-reveal showdown`은 덮지 않는다. resume과 legacy `--game-dir`에는 이 두 기본값을 주입하지 않는다. 로그 탭의 복기 뷰는 핸드 종료 후 그 범위의 상대 카드·사유를 보여 주고, 액션 바의 의도 메모는 사용자 결정에만 붙는다. export는 쇼다운 카드만 싣는다. 사용자가 `--mode tournament` 또는 mode 없이 `--stack`/`--level-every`를 요청하면 기존 토너먼트 기본 `n=3`과 LLM 모드를 사용한다. LLM 상대만 원하는 경우 `--opponent-runtime llm`을 명시한다. AI 수·`--hands`·`--blinds` 등 명시 값은 보존하며, 요청하지 않은 블라인드는 주입하지 않는다. 명시 cash-training의 `--stack`은 칩 단위이므로 `--stack-bb`를 함께 추가하지 않는다. 상충 옵션은 엔진의 거부를 그대로 보고한다.

store 루트를 `--game-dir`로 주면 `BAD_DIRECTORY_MODE`다. 장기 학습 기록은 `game/.training/`이며 `node tools/profile-cli.js show --store-dir game`으로 본다. 새 세션의 휴리스틱 기준표는 v3다: 2~9인 80~150BB 깊이의 오픈(2.5BB)·오픈 대응(3벳 8.5BB)·3벳 대응(4벳 20BB)과 15BB 이하 푸시/폴드·쇼브 대응을 비교한다. 25~250BB 깊이·직면 크기 투영과 트리 밖 선택(림프·소액 레이즈·깊은 올인 4벳)은 점수에서 제외한다. 기존 세션은 기록된 출처(v1·v2)를 그대로 쓰며, v2 기준표는 cash-training 6·8·9인 100BB의 미오픈 2.5BB 오픈과 단일 오픈 대응 8.5BB 3-bet을 지원했다. 80~120BB 스택·2~3BB 오픈·6.5~10.5BB 선택 3-bet은 제한적 투영 참고이며 점수·분포·오답·재시험 통계에서 제외한다. limp·cold-call·multiway·4-bet+·postflop은 지원하지 않는다. 기존 세션과 정책 v1은 기존 기준표를 유지한다. 기준표의 허용 액션 비율과 분포 일치는 실제 실력·수익·GTO 정답을 뜻하지 않는다.

`init`·서버 기동·페르소나 생성·브라우저 URL 확보는 전부 사이드카가 한다. 딜러는 이 한 줄만 친다.

```bash
nohup node tools/game-loop.js --store-dir game --ai <n> \
  --player-runtime <이 호스트의 값: Claude Code=claude, Codex=codex, Grok=grok> \
  [--stack N] [--level-every N] [--blinds SB/BB] \
  [--mode cash-training|tournament] [--stack-bb N] [--hands N] [--opponent-runtime llm|policy] \
  [--showdown-policy open|standard] [--replay-reveal all|showdown] \
  [--mirror-self] [--exploit-self] \
  > /tmp/ai-holdem-boot.log 2>&1 &
```

살아 있는 게임이 있으면 사이드카가 `ACTIVE_GAME`으로 즉시 종료한다. session-store MVP의
`--force`는 `FORCE_UNAVAILABLE`로 fail-closed하므로 먼저 기존 게임을 정상 정지/재개한다.

current가 생기면 `game/.session-store/current.json`의 `sessionRel`을
`game/.session-store/<sessionRel>`에 결합해 `SESSION_DIR`로 고정한다. 그다음 약 250ms
간격으로 `$SESSION_DIR/loop-state.json`과 아래 명령을 함께 폴링한다.

```bash
node engine/cli.js resume-check --game-dir "$SESSION_DIR" --lock-dir game
```

**종료 조건은 벽시계가 아니라 셋 중 하나다:**

1. `halt` 기록 — 기동 실패다. `halt.code`·`message`와 `/tmp/ai-holdem-boot.log`를 보고 중단한다.
2. `phase`가 `bootstrap`을 지남(`playing` 이후) — 정상 기동이다.
3. `resume-check`의 **`loopPidAlive:false`** — 사이드카 pid가 사망했다. `/tmp/ai-holdem-boot.log`를 보고 중단한다.

런타임 probe 사다리(런타임 × 플레이어/상위 모델/컨테인먼트)가 있어 부트가 수십 초를 넘을 수 있다. grok은 격리 홈(`~/.ai-holdem/runtime-home/…`, 지워도 됨)에서 inspect·세션 감사를 돌며, 카나리 거부 왕복이 각 25–50 s라 부트가 1–2분(Grok 호스트는 2–3분) 걸릴 수 있다. grok 탈락 notice의 코드(`RUNTIME_HOME_*`·`GROK_*`)가 어떤 검사에서 떨어졌는지를 말한다. claude·codex probe 호출이 30초 안에 모델 응답 진행 신호를 내지 않으면 그 자식을 종료하고 같은 런타임으로 한 번 다시 돈다 — 그것도 무응답이면 notice `…probe 실패(…): NO_RESPONSE`를 남기고 다음 런타임으로 넘어간다. `loop.log`의 `runtime-probe` 기록에 호출별 코드·구간 시각과 재시도 여부가 남는다. **pid가 살아 있는 한 "기동 중"으로 보고하고 계속 기다린다** — 중단하거나 `--force`로 다시 띄우지 마라.

2번에 도달하면 `loop-state.json`의 `port`·`sessionToken`으로 브라우저를 연다.

```bash
open "http://127.0.0.1:<port>/?token=<sessionToken>"
```

macOS `open`. Windows Git Bash/cmd는 `start "" "http://127.0.0.1:<port>/?token=<sessionToken>"`. 브라우저가 없으면 URL을 사용자에게 보여 준다.

마지막으로 선택된 `gameId`와 영구 `SESSION_DIR`을 보고하고, `notices`에 항목이 있으면 각각을 **한 줄씩** 사용자에게 보고한다. 새 init의 `archivedTo`는 더 이상 사용하지 않는다.
engine init 뒤 runtime/server 기동이 실패한 경우에도 새 session이 current로 남으므로,
오류를 고친 뒤 `/start-game resume`으로 같은 gameId를 재시도한다.

---

## 3. 게임 중

**딜러는 개입하지 않는다.** 핸드 안 AI 액션 경로의 딜러 LLM 라운드는 **0회**이고, 그것이 이 구조의 성공 기준이다. 액션 전달·워치독·코치 스폰·게시·서버 재기동은 전부 사이드카가 한다.

사용자가 진행 상황을 물으면 **선택된 `$SESSION_DIR/loop-state.json`을 한 번 읽고** 답한다: `phase`, `handNo`, `notices`, 그리고 결정별 `metrics`(`{playerId, decisionId, runtime, outcome, elapsedMs, modelMs, parseMs, stepMs, publishMs}`) 요약. `pendingDecision`이 `recovery_required`면 웹 UI의 재시도 버튼으로 복구한다. `retryWillCorrect`가 참이면 교정 안내를 함께 보낸다. `loop.log`의 `player-decision-rejected`로 직전 회신의 안전한 요약을 확인한다. 상세 로그는 `$SESSION_DIR/loop.log`다. `metrics`는 최근 5,000건이며 버린 개수는 `metricsDropped`에 누적된다. `metricsDropped > 0`이면 이 배열만으로 게임 전체의 실패율·지연 분포를 계산하지 않는다. 진단 이력은 기존 loop-state로 재개하면 유지된다. loop-state가 없어 재구성한 경우에는 `metrics`와 `metricsDropped`가 0부터 시작하므로, 폐기 누계가 0이어도 게임 전체 표본이라고 단정하지 않는다. 참가 요청 주소 목록은 1,024개 초과 시 60초가 지난 항목을 청소하며 활성 주소 수의 하드 상한은 아니다.

---

`freshSessionAvailable`이면 웹 메뉴의 **새 세션으로 재시도**가 가능하다. 대화 기억 소실 경고를 확인한 사용자 명령만 실행하며, 페르소나 카드·칩·핸드 기록은 보존하고 교정 문맥 없이 다시 묻는다. 자동 재생성하지 않는다. `freshSessionAuthorized`는 인가 상태일 뿐 실행 완료가 아니다. 실행은 `player-call`의 `purpose:'fresh-warmup'`, `player-session-recreated`·`player-session-recreate-failed`, 성공은 `metrics.freshSession:true`·`outcome:'retried_accepted'`로 구분한다. legacy 정지 게임은 `node tools/game-loop.js --game-dir /absolute/game --resume --retry-decision <decisionId> --fresh-session`이다. 인가 뒤 중단되면 사용자 명령을 다시 받아야 한다.


`BAD_PLAYER_RECOVERY`로 불러오기가 실패하면 손상된 결정을 직접 수정·삭제·재실행하지 않는다. 앱의 private JSON reader는 loop 파일 **2 MiB**를 넘으면 거부하며, 이는 snapshot/core 경계가 아니라 app-reader 경계다. 그러면 제어 버튼은 fail-closed로 unavailable일 수 있다. stopped·unowned game에만 legacy 복구를 쓴다. 명시 legacy flag는 prior `BAD_PLAYER_RECOVERY` 관찰이 없어도 eligible playing state를 버릴 수 있고, audit reason은 이 operator recovery 경로의 분류일 뿐 모든 호출자가 오류를 관찰했다는 증명이 아니다. 웹 결과 패널의 **게임 종료** 또는 **같은 설정으로 새 게임**을 사용자가 확인하면 원문은 `loop-state.unverified.json`과 `loop-state.abandoned.<operationId>.json`에 보존되고 `player-recovery-abandoned`로 추적된다. 엔진이 아직 진행 중이면 abort하며 칩·완료 핸드 기록은 유지하고 진행 핸드는 감사 파일로 보존한다. 이미 결과가 확정된 경우 **기록을 버리고 결과 정리**는 결과를 바꾸지 않고 기존 finalization만 재개한다. 플레이어 호출은 없지만 upper/relay/리뷰 단계는 허용되고 halt할 수 있다. live session을 중단하지 말고 먼저 owner identity와 stop을 확인한다.

새 게임 commit 뒤 시작이 실패하면 그 게임이 current로 남고 온라인 세션은 그 게임에 묶인 채 유지된다(원인 제거 후 불러오기). 한 핸드도 시작하지 않은 게임은 오류 코드와 무관하게 **게임 종료**·**같은 설정으로 새 게임**을 허용하며 audit reason은 `NEVER_DEALT`다.

결과가 확정된 게임의 종료 처리가 멈추면(`FINALIZATION_ABORTED`·`REVIEW_GATE_CLOSED`·`REVIEW_FAILED`·`COACH_RECONCILE_PENDING` halt) 오류 코드와 무관하게 앱 재시작 뒤에도 **리뷰 없이 결과 정리**를 허용한다. 단 운영자 복구 명령이 붙은 halt, cleanup 실패 기록, 마지막 owner의 코치 런타임 종료 영수증이 없는 게임은 제외한다. 이 경우에는 엔진 결과를 바꾸지 않고 종합 리뷰를 생성·게시하지 않은 채 `done`으로 끝낸다. 이 정리는 모델을 부르지 않는다(probe·코치·설명 자식 없음). 학습 cutoff, 코치·학습 자식 종료 확인, 코치 권한 봉인은 그대로 거치며, 그 단계가 실패하면 다시 halt한다. 남은 게시는 한 번 시도하고, 마치지 못한 항목은 `reviewWaiver.failedSteps`·`leftovers`와 notice로 남긴다. audit reason은 `REVIEW_WAIVED`이고 loop-state에 `reviewWaiver`가 남는다.

legacy 정지 게임은 `node tools/game-loop.js --game-dir /absolute/game --resume --abort-unrecoverable recovery-1`로 명시 종료한다(operationId 필수, `--retry-decision`과 배타). `GAME_ENDED` 뒤에는 run을 다시 호출하지 않는다. audit retry 이벤트는 operationId/SHA별로 반복될 수 있어 exactly-once를 주장하지 않는다. pendingDecision·accepted 명령·terminal 엔진과 미수렴한 aborting/abandonedPendingDecision이 남으면 downgrade하지 않는다. 호환 버전에서 roll-forward하고 원문 sidecar는 삭제하지 않는다. 상세 행렬은 `docs/implementation/unrecoverable-recovery-exit.md`다.

## 4. 종료 보고

종료까지 관찰할 때의 관찰 종료 조건도 셋이다: `phase`가 done, `halt` 기록, `resume-check.loopPidAlive:false`. exit 0은 SIGTERM을 포함한 **정상적인 프로세스 정리**일 뿐 게임 완료 증명이 아니다. 완료는 오직 `loop-state.json`의 `phase:"done"`과 `finishedAt`으로 판정한다. 정상 완료면 종합 리뷰가 UI 오버레이로 게시돼 있고 본문이 `$SESSION_DIR/review.md`에 있다 — 사용자에게 리뷰가 준비됐다는 것과 '다음 게임에서 연습할 것' 항목을 한 줄로 전한다. 단 loop-state에 `reviewWaiver`가 있으면 리뷰 없이 결과만 확정된 게임이다 — 리뷰가 준비됐다고 말하지 말고 그 사실과 halt 코드(`reviewWaiver.haltCode`)를 전한다.

`halt`가 기록돼 있으면 `halt.code`로 분기해 **한 줄씩** 안내한다.

| `halt.code` | 사용자 안내 |
|---|---|
| `REVIEW_FAILED` | 게임은 끝났고 상태·코치 노트는 온전하지만 종합 리뷰 생성 또는 게시가 실패했습니다. `halt.message`가 게시 거절을 가리키면 CLI 인증이 아니라 그 코드와 남은 attempt를 본다. 그 다음 `/start-game resume`으로 리뷰 단계부터 다시 시도합니다 |
| `repair_failed` | 직전 핸드 아카이브를 쓰지 못해 멈췄습니다. 그 핸드는 코치·리뷰가 읽을 수 없습니다. `$SESSION_DIR/hands/` 상태를 확인해야 합니다 |
| `NO_PLAYER_RUNTIME` | 적격 플레이어 런타임이 하나도 없어 게임을 시작(또는 재개)하지 않았습니다. `notices`의 probe 실패 내역대로 CLI 인증·설치를 고친 뒤 다시 시도합니다 |
| `TRAINING_MIGRATION_CORRUPT` | training authority 마이그레이션 증거가 불완전해 재개 전에 멈췄습니다. `message`가 지목한 authority·digest map·JSONL·attempt 파일을 복구한 뒤 `/start-game resume`으로 다시 시도합니다 |
| `SELF_OPPONENT_INCOMPLETE` | 자기 복제·공략 좌석 요청은 기록됐는데 배정이 없습니다. 이 세션은 재개하지 말고 새 게임을 시작합니다 |
| `POLICY_CONFIG_MISMATCH` | 파생 정책 config가 없거나 digest가 맞지 않습니다. `.policy-configs.json`을 복구한 뒤 `/start-game resume`으로 다시 시도합니다 |

그 밖의 `halt.code`는 코드와 `message`를 그대로 전하고 `$SESSION_DIR/loop.log`를 가리킨다. 딜러가 원인을 추측해 지어내지 않는다.

---

## 5. resume

`/start-game resume` 또는 사전 점검에서 이어하기를 고른 경우. **분기는 `resume-check`의 `loopPidAlive` 하나다.**

- **`loopPidAlive: true` → attach.** 사이드카를 **다시 띄우지 않는다**(loop 락이 살아 있는 선점자를 거부하므로 이것이 유일한 정상 경로다). `loop-state.json`을 읽어 "게임 진행 중"과 `phase`·`handNo`를 보고하고, 사용자가 원하면 §4처럼 종료까지 관찰만 한다. 브라우저가 닫혔으면 `port`·`sessionToken`으로 다시 열어 준다.
- **`loopPidAlive: false` → `--resume` 기동.** 새 게임 기동과 같은 문면이되 `--ai`·`--force` 자리에 `--resume`이 온다. 멀티 세션(`humanCount > 1`)은 앱 관리 모드가 아니면 `MULTIPLAYER_REQUIRES_APP`로 거부되므로 웹 로비에서 재개한다.

```bash
nohup node tools/game-loop.js --store-dir game --resume \
  --player-runtime <이 호스트의 값: Claude Code=claude, Codex=codex, Grok=grok> \
  > /tmp/ai-holdem-boot.log 2>&1 &
```

폴링·보고는 §2와 같다. 재진입 체크리스트(미해소 게시 시도 `--retry`, `repair_failed` 정지, 재게시, 코치 owner 교대, 플레이어 세션 복원/재생성, 종료 국면이면 플레이어 probe 생략)는 전부 사이드카가 기계적으로 밟는다 — 딜러가 손으로 할 일은 없다.

`loop-state.json`도 엔진 상태도 없으면 재개할 게임이 아니다. 사이드카가 `NO_GAME`으로 거부하므로, 새 게임을 시작할지 사용자에게 묻는다.

---

## 6. 중단·롤백

사용자가 게임을 접겠다고 하면 사이드카를 먼저 정지하고(아래 1단계와 같이 identity 재검증 → SIGTERM → 사망 확인) 중단을 마킹한다.

```bash
node engine/cli.js end --result abort --game-dir "$SESSION_DIR"
```

멀티 세션이 current이면 롤백 전에 게임을 종료하고 룸을 닫는다. S0+S1(엔진 계약·복기·relay)은 한 단위로만 revert한다.

**이 변경을 되돌리거나(revert) 새 버전을 얹기 전에는 아래 3단계를 순서대로 밟는다.** detached 사이드카는 revert 뒤에도 메모리에 올린 코드로 계속 돌기 때문에 revert 단독으로는 부족하다.

1. **정지와 lifecycle 선행 복구.** 정지 전에 `$SESSION_DIR/loop-state.json`의 `port`·`sessionToken`을 보관한다. loop lock은 session 디렉터리가 아니라 `--store-dir`의 **store root**인 `game/loop.lock.d/`가 소유한다. 그 pid+startTime identity를 직전에 재검증한 뒤에만 SIGTERM을 보내고 사망을 확인한다. 불일치면 절대 시그널하지 않는다. `phase_incomplete`는 새 `--resume`으로 finalizing/review lifecycle을 완주하고, `cleanup_error`는 원인을 해소한 뒤 새 `--resume`을 띄워 SIGTERM 정지를 다시 완주한다. 이 두 reason을 relay drain보다 먼저 해소한다.
2. **미해소 게시 해소.** 보관한 port·sessionToken으로 `node server/server.js --game-dir "$SESSION_DIR" --port <port> --token <sessionToken>` 임시 relay를 띄우고 기동 즉시 `RELAY_PID=$!`와 `RELAY_START_TIME=$(ps -p "$RELAY_PID" -o lstart=)`를 캡처한 뒤 token-authenticated snapshot을 확인한다. `.publish-attempt.json`은 `publish.js --retry`, pending Q인 `publishQueue`는 하나의 `DEADLINE_NS`로 drain한다. `rollback-guard`의 reason은 `attempt_pending`, `active_hands`, `publish_queue`, `retired_unresolved`, `retired_reclaimable`, `retired_unreclaimed`, `coach_authority_missing`, `coach_authority_unreadable`, `cleanup_error`, `phase_incomplete`, `loop_state_unreadable`다. **`{"ok":true}`**일 때만 계속한다. relay 종료 직전 `ps -p "$RELAY_PID" -o lstart=`를 다시 읽어 `$RELAY_START_TIME`과 일치할 때만 kill한다. relay identity 불일치 시 kill 금지다.
3. **버전 호환성을 확인한다.** v2 정책 배정·profile4·bank2가 생긴 뒤에는 이를 v1로 다시 쓰지 않는다. 원본 이벤트·평가·processed digest를 보존하고 기록된 호환 버전으로 roll-forward한다. 실제 이전 버전 profile rebuild/show/apply는 복사본에서 검증한다. accepted/delivered 액션의 엔진 결과가 불명확하면 `OUTCOME_UNRESOLVED`로 중단하고 권위 상태를 동기화한다. study는 아래 helper로 검증된 instance만 정지한다. `git revert`는 v2 데이터가 없고 정지 확인이 끝난 **quiescent** 게임에서만 고려한다. 참가자가 있었던 store는 #292 이전 relay·앱으로 되돌리지 않는다. 이전 버전은 이전 규칙으로 봉인된 종합 리뷰의 코치 요약을 원문 그대로 다시 보여 준다.

종료 정리가 실패하면(`loop-state.json`에 `cleanupFailedAt`·`cleanupError`가 남고 프로세스가 비정상 종료) 그 프로세스는 이미 끝났으므로 **같은 프로세스에서 재시도되지 않는다.** 복구는 **새 `--resume` 프로세스**가 한다 — 락·서버·미해소 게시를 다시 들고 정리한다. 원인(자식 종료 미확인·디스크 오류 등)을 먼저 해소한 뒤 §5의 `--resume`을 띄운다.

학습 서비스는 `tools/study-service.js`가 store별 별도 수명으로 소유한다. 게임 relay와 loop 종료는 study를 죽이지 않는다. 게임 종료 후 study URL로 요약·드릴을 계속 쓰며, 다음 게임은 현재 검증된 URL의 서비스를 재사용한다. 살아 있는 store loop 또는 인증된 학습 요청이 없으면 10분 유휴 후 정지한다. 다시 열기는 `node tools/study-service.js open '/absolute/store'`, 명시 정지는 같은 명령의 `stop`이다(경로는 따옴표로 — `npm run`은 인자를 셸이 펼친다). helper가 pid·startTime·store identity·토큰을 검증하므로 descriptor를 손으로 수정하거나 PID만 보고 kill하지 않는다. 재시작하면 URL 토큰이 바뀌므로 이전 링크 대신 새 URL을 사용한다. URL의 fragment와 private control token은 공유하지 않는다.

---

## 7. 호스트 어댑테이션

기동·폴링·보고 문면은 호스트 중립이다. 갈리는 것은 `--player-runtime` 값과 종료를 어떻게 알아채느냐 둘뿐이다.

| 호스트 | `--player-runtime` | 기동 | 종료 인지 |
|---|---|---|---|
| Claude Code | `Claude Code=claude` | §2 문면. `run_in_background` Bash로 띄우면 종료 시 자동 보고(권장) | 자동 wake 또는 사용자 질의 시 `loop-state.json` 읽기 |
| Codex | `Codex=codex` | §2 문면 그대로 | 사용자 질의 시 `loop-state.json` 읽기 (UI 리뷰 오버레이가 1차 통지) |
| Grok | `Grok=grok` | §2 문면 그대로 | 동일 |
| Windows (Git Bash) | 위 호스트와 동일 | `nohup` 불필요. 로그는 `%TEMP%\ai-holdem-boot.log` (`os.tmpdir()`). 브라우저는 `start "" "http://127.0.0.1:<port>/?token=..."` (POSIX `open` 예시는 그대로 둔다). `core.symlinks=false`면 `.claude/skills/start-game`이 링크가 아닐 수 있다 — 정본은 `.agents/skills/start-game/SKILL.md`. git config를 바꾸지 마라. | Node `process.kill(SIGTERM)`은 핸들러 없이 즉시 종료다. 잔여 서버는 `--resume`이 회수한다. 롤백 §6은 Windows-capable 리비전에서 identity 확인 정지 후에만 revert한다. |

`--player-runtime`은 **딜러가 명시해야 하는 인자다.** detached 노드 프로세스는 자기를 띄운 호스트를 추론할 수 없으므로, 각 호스트의 딜러가 위 값을 넣는 것이 "기본 런타임 = 시작 호스트"의 유일한 캐리어다. 빠뜨리면 사이드카가 폴백 사다리(claude → codex → grok)의 첫 적격 런타임을 쓰고 `notices`에 남긴다 — 게임은 진행되지만 사용자가 의도한 런타임이 아닐 수 있다.

호스트별 플레이어 에이전트 정의 파일은 없다. 플레이어 프롬프트 정본은 `tools/player-prompt.md` 한 곳이고, 회신 규약은 "JSON 한 줄을 최종 출력으로" 하나다.

---

## 딜러가 쓰는 명령 전부

| 명령 | 역할 |
|---|---|
| `node engine/cli.js resume-check --game-dir "$SESSION_DIR" --lock-dir game` | 사전 점검·resume 분기 (`serverPidAlive`·`loopPidAlive` 동격, `archiveStatus`) |
| `node tools/game-loop.js --store-dir game --ai <n> …` | 영구 session 새 게임 기동 (§2) |
| `node tools/game-loop.js --store-dir game --resume …` | current session 재개 기동 (§5) |
| `node engine/cli.js end --result abort --game-dir "$SESSION_DIR"` | 중단 마킹 (§6) |
| `node tools/publish.js … --retry` · `node tools/coach-control.js rollback-guard` | 롤백 2단계에서만 (§6) |

관찰 지점: `$SESSION_DIR/loop-state.json`(phase·port·sessionToken·notices·metrics·halt·finishedAt), `$SESSION_DIR/loop.log`(사이드카 로그), `/tmp/ai-holdem-boot.log`(부트 크래시 안전망). 엔진 상태와 게시 경로는 딜러가 열지 않는다.

새 store 세션은 사전 힌트가 기본적으로 꺼져 있다. `--hints on`으로 켜면 현재 사용자 프리플랍 판단의 휴리스틱 기준표(새 세션 v3, 기존 세션 v2) 빈도를 표시한다. `--hints off`는 수치를 표시하지 않는다. 설정은 세션 동안 고정되며 재개 시 생략하면 기존 값을 따른다. 구버전 세션에는 힌트를 추가하지 않으며 새 세션을 시작해야 한다. 힌트 게시 전에 보조 기록을 영속 저장하므로 실제 화면을 보지 못했어도 보조받은 판단으로 남을 수 있다. 해당 판단은 독립 점수·분포·오답·재시험·목표에서 제외하고, 해당 핸드 전체는 자기 성향의 독립 60핸드 표본에서 제외한다. 투영은 계속 비채점이며 기존 v1 출처는 보존한다.


## 진행 속도

새 로비 게임의 진행 속도는 보통(`normal`)이다. 사용자는 즉시/빠름/보통/느림을 고를 수 있다. 기록된 `pace`는 재개·같은 설정 재시작에서도 유지하며, 기록이 없는 예전 게임은 즉시(`instant`)다. legacy CLI는 `--pace instant|fast|normal|slow`를 받는다. 일시정지 후 남은 결과 대기를 다시 기다리지 않는다. 사람 좌석이 하나일 때만 현재 핸드 결과 대기를 건너뛴다.

이 기능을 revert할 때는 게임을 먼저 종료하고 해당 세션 `.app-setup.json`의 `pace` 키를 제거한다. 진행 중인 게임의 설정을 임의로 바꾸지 않는다.

### 결과 화면과 수동 제어

단독 인간 호스트의 결과 건너뛰기는 `POST /api/game/:gameId/skip-result`, soft 대기 중 AI 취소는 `POST /api/app/interrupt-decision`을 웹 UI가 호출한다. 취소 뒤 종료 확인된 복구 상태에서 재시도한다. 게임을 끝낸 핸드도 결과 표시 시간 동안 테이블에 남고(카운트다운 `최종 결과 N초`, 누구나 **결과 보기**로 바로 열기), 그 뒤 종료 결과가 리뷰 대기와 독립적으로 먼저 표시되며 테이블을 유지한다. 종료 요약은 호스트 `GET /api/game/:gameId/summary`, 참가자 `GET /api/p/game/:gameId/summary`로 읽는다. 참가자 요약은 토큰당 2초 제한이며 모든 요청은 인증·현재 게임 세대와 종료 상태 검사를 받는다.

## JEV 테이블 모드

사용자가 JEV 상대를 요청하면 새 게임 로비의 상대 행동 방식을 `jev`로 지정한다. 모든 AI 좌석은 JEV, 인간 좌석은 그대로다. `--opponent-runtime jev`는 legacy CLI에도 전달할 수 있지만 새 게임 시작 정본은 앱 로비다. 서버 `TYPESAFE_API_KEY`를 사용하며 키 값을 출력하거나 클라이언트에 넣지 않는다. JEV 플레이어는 Node SDK 내부 HTTP이고 상위 코치/리뷰 CLI만 검사한다. AI 0이면 SDK/키 검사를 생략한다. 저장된 모델은 유지하고, 알려진 v1·v2 질문·후보·투영·선택 버전은 재개 시 v3로 roll-forward한다(loop-state 기록과 호스트 로비 알림).

원격 오류는 일시정지 후 명시적 재시도 또는 종료로 처리하며 자동 LLM/정책 대체가 없다. JEV에는 새 LLM 세션 재시도가 없다. `JEV_REQUEST_CLOSE_UNCONFIRMED`는 README의 소유 앱 프로세스 종료·사망 확인 절차를 따른다. 락 파일을 직접 지우거나 종료 미확인을 성공으로 보고하지 않는다. 기존 진행 중 JEV 게임은 호환 버전에서 종료한 뒤 downgrade한다.
