# 운영 및 복구 가이드

[English README](../README.md) · [한국어 README](../README.ko.md)

게임 운영, 진단, legacy CLI와 복구 절차를 위한 상세 참고 문서입니다. 처음 시작하려면 README를 참고하세요.

브라우저에서 플레이하고 결정 기록을 복습하는 노리밋 텍사스 홀덤이다. 새 store 게임은 cash-training·AI 5명·100BB·20핸드·policy v3·휴리스틱 기준표 v3를 기본으로 한다. 옵션 `--showdown-policy open|standard`, `--replay-reveal all|showdown`. 핸드가 끝나면 로그 탭의 복기 뷰에서 상대 카드·사유와 코치 3줄을 보고, 액션 바의 의도 메모는 그 결정에 붙는다. export는 쇼다운 카드만 싣는다. 각 AI는 버전이 고정된 페르소나 정책으로 결정하며, `--opponent-runtime llm`을 선택하면 무도구 LLM 플레이어가 결정한다. 적격 상위 모델이 있으면 코치와 종합 리뷰를 제공하고, 없으면 설명 불가를 알리면서 실제 기록으로 만든 기계 피드백을 남긴다.

요구: Node ≥ 20, npm ci로 @typesafe-ai/sdk를 설치한다. 플레이어 런타임은 Claude Code · Codex · Grok을 지원한다.

## 어떻게 생겼나

게임 진행과 종료 후 학습의 소유권을 분리한다.

- **엔진**(`engine/`) — 덱·핸드 전이·사이드팟·핸드 평가. 네트워크도 LLM도 모른다.
- **사이드카**(`tools/game-loop.js`) — 게임 진행 전체를 소유하는 루프. 앱 서비스가 같은 프로세스에서 호스팅하며 legacy 직접 실행은 detached 노드 프로세스를 사용한다. 부트스트랩부터 핸드 안 액션 루프, 워치독, 코치, 종합 리뷰, 종료까지.
- **서버**(`server/`) — SSE와 액션 대기만 중계한다. 게임 규칙을 모른다.
- **학습 서비스**(`tools/study-service.js`) — store별 독립 프로세스에서 학습 요약·드릴을 제공한다. 게임 relay가 종료되어도 유지된다.

계층 경계와 불변식은 [`ARCHITECTURE.md`](../ARCHITECTURE.md)에 있다.

Preflop 학습 평가는 `training/`에 있다. 기준은 버전이 고정된 휴리스틱 frequency-only 표(새 세션 v3: 2~9인 80~150BB와 15BB 이하 푸시/폴드, 기존 세션 v1·v2)이며 EV 숫자는 만들지 않는다. `--store-dir` 세션은 핸드 종료 후 평가를 게시하고 UI 학습 탭에 표시한다. 장기 skill profile은 `<store>/.training/`에 남고 `node tools/profile-cli.js apply|rebuild|show|reset|sweep --store-dir game`으로 관리한다. 스팟 드릴은 `node tools/drill-cli.js start --store-dir game --mode assessment|retest|leak|mistake-review|daily|free` 또는 `node tools/drill-server.js --store-dir game`(게임 세션 토큰과 다른 전용 토큰)이다. 핸드 히스토리 export는 `node tools/export-hh.js --game-dir <session|archive> --format canonical-json|pokerstars --out <path>`. PLAY 칩·synthetic ID이며 상용 사이트 핸드를 위조하지 않는다. 이미 있는 파일·symlink는 덮어쓰지 않는다. `--opponent-runtime policy`는 LLM 플레이어 없이 deterministic 정책을 쓰고, 종료 전에는 policy/deviation을 공개하지 않는다. `--mirror-self`와 `--exploit-self`는 같은 store의 종료된 핸드에서 관측 빈도를 뽑아 휴리스틱 복제·공략 좌석을 만들며, 누적 60핸드가 필요하고 종료 전에는 어느 좌석인지 공개하지 않는다. 정책 레이즈 사이징은 스팟별 고정 휴리스틱(오픈 2.5bb·3벳 3.4x·4벳 2.3x·5벳 이상 올인·포스트플랍 벳 2/3팟·레이즈 3/4팟)이며 페르소나와 무관하고 GTO·solver 값이 아니다. 종료 후 exploit 평가는 결정 시점의 공개 증거가 있는 상대를 대상으로 돌고, heuristic 방향만 보여 주며 가짜 EV를 만들지 않는다. Postflop solver는 `node tools/solve-cli.js` fake adapter가 CI 기본이며, 실제 solver는 사용자 설치형이다. `--solver <adapterId>`를 주면 postflop 결정을 unsupported로 접수하지 않고 solve로 미루며, 재개는 플래그 없이도 기록된 adapterId로 이어진다. Training detail은 `GET /api/training-detail?token=&ref=`(token-first, `detailSha256` 대조)이다. 레거시 `--game-dir`에서는 training이 꺼진다. 데이터 출처는 [`training/data/README.md`](../training/data/README.md).

## 왜 사이드카인가

이전 구조에서는 딜러 역할을 맡은 LLM 세션이 루프를 직접 돌렸다. AI 한 명이 액션할 때마다 딜러 LLM 왕복이 한 번씩 끼어들었고, 그게 게임 속도를 지배했다. 지금은 그 루프가 노드 프로세스 안으로 들어갔다.

| 기준 | 값 |
|---|---|
| 핸드 안 AI 액션 경로의 딜러 LLM 라운드 | **0회** |
| 남는 지연 | policy는 로컬 결정, llm은 플레이어 CLI 왕복 + 노드 오버헤드 |
| 사이드카 오버헤드(`parseMs+stepMs+publishMs`, LLM 제외) | ≤ 1s/액션 |

부수 효과가 더 크다. 사이드카는 detached라 **딜러 세션이 죽어도 게임은 계속 돈다.** 호스트 세션이 하는 일은 사전 점검 → 기동 → 보고 셋뿐이다.

판정 근거는 지어내지 않는다. 사이드카는 선택된 session의 `loop-state.json` `metrics`에 결정별 시간을 남긴다. `outcome`은 `accepted`·`retried_accepted`·`policy_accepted`이며, `sessionRepaired`·`corrected` 플래그로 세션 복구와 교정 수락을 구분한다. 유효 결정이 없으면 액션 없이 `pendingDecision.status=recovery_required`로 보존되고 `code`(마지막 호출 실패)와 `diagnostics`(직전 회신의 안전 투영·교정 횟수)가 남는다. `loop.log`의 `player-call`(`callNo`)·`player-decision-normalized`·`player-decision-rejected`·`player-correction`·`player-correction-skipped`·`player-diagnostics-quarantined`·`player-recovery-required`로 원인을 확인한다. 거부된 원문 출력은 로그에 남기지 않는다. 자동 교정은 자식 종료 확인 후 남은 예산 안에서 1회이며, TIMEOUT만 발생한 결정은 자동 재질문하지 않는다. provider가 용량 부족으로 turn을 실패시킨 결정 호출(codex `player-call.timing`의 `turnEnd:'failed'`·`turnError:'capacity'`)은 결정 세대당 1회, 3초 기다린 뒤 남은 예산 안에서 같은 세션·같은 메시지로 다시 묻는다(`player-capacity-retry`). 기다리는 동안 중단·일시정지가 오거나 남은 예산이 최소 여유보다 작으면 다시 묻지 않고 `player-capacity-retry-skipped`로 남긴다. 정지는 진행 중 호출과 같이 `INTERRUPTED`로 마감된다. 복원 세션 복구 뒤의 호출에도 같은 규칙이 적용된다. 두 번째 호출도 실패하면 위와 같이 `recovery_required`로 보존된다. 용량 거절은 세션이 turn을 시작했다는 뜻이므로, 그 결정에서는 복원 세션을 다시 만들지 않는다. 한 결정 세대의 호출은 원 호출에 복원 복구 재시도·교정·용량 재시도(각 1회 이하)를 더해 최대 4회다. `player-correction`은 호출 준비 이벤트이므로 뒤따르는 `player-correction-skipped`를 제외하고 실제 호출은 `player-call`로 센다. v2 pending이 남은 게임은 호환 버전으로 이어서 복구하며, 구버전으로 배포를 되돌리기 전 현재 버전에서 안전 종료한다.

같은 무효 회신을 반복하는 LLM 좌석은 일시정지 메뉴의 **새 세션으로 재시도**를 명시적으로 선택할 수 있다. 대화 기억은 사라지지만 페르소나 카드·칩·핸드 기록은 유지된다. 새 세션에는 교정 문맥을 상속하지 않고 현재 결정을 처음부터 묻는다. 자동 재생성은 없으며, 같은 결정의 identity와 자식 종료 증거를 확인하고 저장된 한 세대 예산 안에서 워밍업과 결정을 수행한다. 명령 영수증의 `succeeded`는 인가 완료이며, 실제 재생성은 `player-call`의 `purpose:'fresh-warmup'`·`player-session-recreated` 또는 `player-session-recreate-failed`, 성공 결정은 `metrics.freshSession:true`·`outcome:'retried_accepted'`로 확인한다. legacy는 정지된 게임에 `node tools/game-loop.js --game-dir /absolute/game --resume --retry-decision <decisionId> --fresh-session`을 사용한다. 인가 후 프로세스가 중단되면 자동 재실행하지 않으며 다시 명령해야 한다.


`BAD_PLAYER_RECOVERY`는 저장된 LLM 결정 기록을 검증할 수 없다는 뜻이다. 앱의 private JSON reader는 **2 MiB**를 넘는 loop 파일을 읽지 않으며, 이것은 snapshot/core의 크기 제한이 아니다. 이때 앱 제어는 fail-closed로 unavailable일 수 있다. 파일을 직접 삭제하거나 손상 결정을 재실행하지 않는다. 중단됐고 소유자가 없는 게임만 legacy 명령으로 처리한다. 명시 종료는 prior `BAD_PLAYER_RECOVERY` 관찰 여부와 무관하게 eligible playing state를 버릴 수 있으며, audit `reason`은 모든 호출자가 그 오류를 봤다는 증명이 아니라 이 operator recovery 경로의 분류다. 최초 실패 전 바이트는 `loop-state.unverified.json`, 명시 종료에 사용한 바이트는 `loop-state.abandoned.<operationId>.json`에 create-only로 보존하며 `player-recovery-abandoned` 로그가 감사 기록을 가리킨다. 이미 엔진 결과가 확정된 게임은 **기록을 버리고 결과 정리**로 진행하며 엔진 결과는 바뀌지 않는다. 이 경로의 플레이어 호출은 0회지만 기존 코치·리뷰 정리는 실행되거나 halt할 수 있으므로 완료를 보장하지 않는다. live session을 중단하지 말고, 먼저 소유권과 정지를 확인한다.

새 게임이 저장소에 기록된 뒤 시작이 실패하면(런타임 확인·학습 서비스 거부 등) 그 게임이 현재 게임으로 남고, 온라인 세션은 그 게임에 묶인 채 유지된다. 원인을 없애고 **불러오기**로 이어 간다. 원인을 없앨 수 없으면, 아직 한 핸드도 시작하지 않은 게임은 오류 코드와 관계없이 **게임 종료** 또는 **같은 설정으로 새 게임**을 쓸 수 있다(감사 사유 `NEVER_DEALT`, 같은 보존 파일 경로). 종료하면 온라인 세션이 다시 열린다.

결과가 확정된 게임의 종료 처리가 멈추면(`FINALIZATION_ABORTED`·`REVIEW_GATE_CLOSED`·`REVIEW_FAILED`·`COACH_RECONCILE_PENDING`) **불러오기**는 같은 검사에서 다시 멈출 수 있다. 이때 앱은 오류 코드와 관계없이, 앱을 다시 켠 뒤에도 **리뷰 없이 결과 정리**를 보여 준다. 누르면 엔진 결과는 그대로 두고 종합 리뷰 없이 게임을 끝낸다. 이 정리에서는 모델을 부르지 않는다(런타임 확인·코치·설명 자식을 띄우지 않으며, 남은 코치 노트는 고정 문구로 봉인한다). 학습 cutoff, 코치·학습 자식 종료 확인, 코치 권한 봉인은 생략하지 않으므로 그 단계가 실패하면 다시 멈춘다. 남은 코치·학습 게시는 한 번 시도하고, 마치지 못한 항목은 `reviewWaiver.failedSteps`·`leftovers`와 notice로 남긴다. 감사 사유는 `REVIEW_WAIVED`이고 같은 보존 파일 경로를 쓰며, loop-state의 `reviewWaiver`가 리뷰 없이 끝난 게임임을 기록한다. 한 번 고른 리뷰 생략은 취소되지 않는다: 정리 단계가 실패해 다시 멈춘 뒤 **불러오기**를 눌러도 리뷰 없이 이어서 정리한다. 다음 경우에는 이 버튼을 주지 않는다: 운영자 복구 명령이 붙은 halt(코치 worker 미해소), cleanup 실패 기록이 남은 게임, 멈춘 loop의 owner에 코치 런타임 종료 영수증(`coachRuntimeClosures`)이 없는 게임. 마지막 경우는 이전 프로세스의 리뷰 자식이 종료됐는지 증명할 수 없기 때문이다.

legacy 정지 게임의 명시 종료는 `node tools/game-loop.js --game-dir /absolute/game --resume --abort-unrecoverable recovery-1`이다. operationId는 필수이며 `--retry-decision`과 함께 쓸 수 없다. `GAME_ENDED`이면 게임 실행을 다시 시작하지 않는다. audit retry 이벤트는 operationId/SHA 기준으로 반복될 수 있으므로 exactly-once라고 해석하지 않는다. `pendingDecision`, accepted 명령, 미완료 `aborting`/`abandonedPendingDecision` 체크포인트가 남아 있으면 구버전으로 내리지 말고 호환 버전에서 먼저 수렴시킨다. [복구 종료와 롤백 조건](implementation/unrecoverable-recovery-exit.md)을 참고한다.

## JEV 상대 플레이어

상세 설정에서 **JEV 플레이어 (테이블 전체)**를 선택하면 모든 AI 좌석이 TypeSafe AI의 `jev-1.13.0`으로 행동한다. 인간 좌석과 기본 로컬 정책 모드는 그대로다. 개발 설치는 `npm ci`, 서버 환경은 `TYPESAFE_API_KEY`를 사용한다. legacy CLI는 `--opponent-runtime jev`이며 온라인 게임은 앱 로비에서 시작·재개한다.

각 호출에는 행동하는 AI의 자기 패와 공개 보드·스택·액션만 보낸다. 이름, 참가자 ID, 다른 좌석의 패, 메모·채팅은 제외한다. 합법 액션/금액 후보 중 하나를 선택하며 자유 생성 설명이나 자동 정책 대체는 없다. 코치·종합 리뷰는 기존 상위 LLM 또는 사실 기반 피드백이다. JEV는 포커 solver나 GTO 정답이 아니다.

응답 대기 예산과 일시정지·재시도는 로비에서 관리한다. 오래 기다림 알림 이후 **AI 응답 취소**가 가능하고, 일반 일시정지는 진행 중 결정을 한 번 마친 뒤 멈춘다. 원격 실패는 명시적 재시도 또는 종료를 기다리며 **새 LLM 세션**은 JEV에 해당하지 않는다. 키가 없어도 종료와 완료 화면은 이용할 수 있다. 확률·confidence·usage는 private `loop-state.jevDiagnostics`에만 보관하며 최근 최대 5,000건 및 256 KiB/전체 loop 파일 크기로 제한한다. `dropped`는 폐기 누계다. 실제 API의 0.01 단위 확률 반올림 오차만 제한적으로 허용한다. 실행할 행동은 API 라벨이 아니라 검증된 확률의 행동 클래스(fold/check/call/raise)를 시드로 추첨하고, 레이즈 사이즈는 클래스 안의 확률 가중 중앙값이다. 결정 규칙 v3는 유효 잔여 40bb 초과에서 올인·콜오프(95% 이상 포함) 후보의 확률 합이 0.6 미만이면 추첨 전에 그 후보를 제외하고(프리플랍 AA·KK·QQ·AK 예외), 프리플랍 레이즈 후보를 full raise 수 기반 사다리(3벳 3–4×, 4벳 2.2–2.5×, 5벳은 올인)로 만든다. v1·v2 descriptor로 진행 중인 저장소는 재개할 때 v3로 roll-forward하며 loop-state의 notice·log에 남고 호스트 로비 알림에 표시된다. v3 store를 구 코드로 되돌리려면 진행 중 JEV 게임을 먼저 종료한다.

`JEV_REQUEST_CLOSE_UNCONFIRMED`는 로컬 요청 종료를 확인하지 못했다는 뜻이다. 재시도·새 게임을 막고 락을 유지한다. 먼저 `npm run app:stop -- /absolute/store`를 실행한다. 실패하면 앱 descriptor와 app lock의 PID/startTime을 재검증한 뒤 해당 앱 소유 프로세스만 종료하고 사망을 확인해야 한다. 임의의 node 프로세스를 종료하거나 락 파일을 삭제하지 않는다. 이후 정상 앱 재개에서 미적용 HTTP 결정만 명시 재시도할 수 있다. 진행 중 JEV 저장소를 구버전으로 열지 말고 호환 버전에서 게임을 종료한 후 롤백한다.

실제 provider를 쓰는 별도 검증은 `node test/browser/jev-live-play.mjs --live --out-dir output/playwright/jev-live`다. 기존 게임을 변경하지 않는 임시 저장소에서 2핸드, 최대 40회 호출하며 상위 코치 LLM은 끈다. 일반 CI는 외부 API를 호출하지 않는다.

## LLM은 어디에만 있나

플레이어 결정·코치 노트·종합 리뷰 셋뿐이다. 전부 `tools/player-runtime.js`가 부르는 **무도구 CLI 자식**이고, 이 파일이 LLM을 부르는 유일한 표면이다. 플레이어는 CLI 세션 resume으로 대화 하나를 게임 내내 이어 가서 자기 페르소나를 기억한다. 프롬프트 정본은 `tools/player-prompt.md` 한 곳이고, 회신 규약은 "JSON 한 줄을 최종 출력으로"다.

**컨테인먼트**가 이 설계의 핵심이다. 자식은 도구 없이, 레포와 `game/` 밖의 빈 임시 디렉터리에서, `HOME`/`PATH`/`USER`만 상속한 채 돈다(grok은 `HOME`을 스토어별 격리 홈으로 바꾸고 자격 경로만 `GROK_AUTH_PATH`로 준다). 프롬프트는 stdin으로만 가고 argv에 실리는 런타임 값은 세션 id와, 런타임별 허용 형식(`gpt-<버전>-luna|sol`, `grok-<버전>`, claude 별칭 `sonnet`·`opus`)을 통과한 모델 id뿐이다(자식을 띄우기 직전에 다시 검사한다). 플레이어 에이전트가 남의 홀카드를 파일에서 읽어 오는 경로 자체를 없앤 것이다. 기동할 때마다 게임 디렉터리에 카나리를 심어 자식이 그걸 읽어 오지 **못하는지** 부정 검증하고, 읽어 오면 그 런타임은 부적격 처리한다.

| 런타임 | 격리 수단 | 한계 |
|---|---|---|
| `claude` | `--safe-mode --restricted` + `--settings`로 CLI 내장 플러그인 끔(`CLAUDE_DISABLED_BUILTIN_PLUGINS`) + probe stream 감사(모든 `system/init`의 도구·MCP·플러그인 빈 배열, hook 이벤트 0) | managed/`--settings` SessionEnd hook은 스트림에 없어 탐지하지 못한다. 끄는 내장 플러그인 목록은 이름 고정이라, CLI가 새 내장 플러그인을 켜면 표면 감사로 탈락하고 codex로 폴백한다 |
| `codex` | `exec --ignore-user-config` + `--disable hooks` | 실행 중 감사 스트림이 없다. 플래그 의미 변경은 자동으로 알 수 없다 |
| `grok` | 스토어별 격리 홈 + `inspect --json`·세션 기록 감사 + `--disallowed-tools`/`--deny`(도구 표면 `[read_file]`, 호출은 전부 거부) | Windows 미지원(fail-closed). 격리 홈은 스토어별 약 14 MB(`~/.ai-holdem/runtime-home/`, 지워도 다음 기동에서 재생성). 도구 목록은 이름 기반이라 새 기본 도구가 생기면 표면 감사로 탈락한다. 읽기 차단은 권한 계층이지 OS 샌드박스가 아니다. 부트 1–2분(카나리 거부 왕복 각 25–50 s). 같은 uid 프로세스의 홈 변조는 위협 모델 밖. API 키 env 인증은 미지원 |

| 런타임 | 플레이어 모델 | 상위 모델(코치·evaluator·종합자) | 최신을 찾는 방법 · 폴백 고정값 | 플레이어 예산 soft / hard |
|---|---|---|---|---|
| `claude` | `sonnet --effort medium` | `opus` | 별칭을 CLI가 매번 최신으로 해석(카탈로그 호출 없음) | 25s / 300s |
| `codex` | sol 계열 최신, 추론 강도 `low`(플레이어 probe·생성·재개·일회성 호출) | sol 계열 최신, 추론 강도 `medium`(`-c model_reasoning_effort="medium"`; 코치·evaluator·종합자와 상위 probe. 20초 예산인 학습 설명만 모델 기본값) | `codex debug models`의 `visibility: list`인 `gpt-<버전>-sol` 중 최신 · 두 역할 모두 `gpt-6.1-sol` 폴백 | 25s / 300s |
| `grok` | 기본 계열 최신 | 기본 계열 최신 | 격리 홈 `inspect` 통과 뒤, 호출마다 만들고 지우는 일회용 HOME(자격은 `GROK_AUTH_PATH`)에서 `grok --no-auto-update models` 목록의 `grok-<버전>` 중 최신(`-build-fast` 같은 변형 제외) · `grok-4.7` | 25s / 300s |

모델은 기동(새 게임·재개·종료 단계의 상위 모델 재해석)마다 첫 probe 직전에 런타임당 한 번 해석한다. 카탈로그 명령이 실패하거나 형식(`gpt-<숫자>[.<숫자>]-luna|sol`, `grok-<숫자>[.<숫자>]`)에 맞는 id가 없으면 폴백 고정값을 쓰고, 카탈로그로 고른 모델이 probe에서 정상 응답을 주지 못하면 그 런타임 안에서 폴백 고정값으로 한 번 더 probe한다. 카나리 유출·도구 표면 같은 컨테인먼트 실패는 모델을 바꿔 재시도하지 않는다. 실제로 쓴 모델은 게임 로그의 `runtime-models`·`upper-resolved` 이벤트(`model`·`source: catalog|fallback|alias`·`catalog` 상태)와 `player-call`·`player-attempt`의 `model`에 남는다. claude는 컨테인먼트를 통과한 probe 스트림의 `init.model`(예: `claude-sonnet-5-5`)을 기록한다 — probe 시점의 서빙 id이며, 같은 기동 안에서 별칭이 다른 id로 바뀌어도 로그는 갱신되지 않는다. 스트림에 init이 여럿이고 모델이 서로 다르면 어느 쪽이 서빙했는지 알 수 없으므로 기록하지 않고 별칭으로 남긴다. 카탈로그는 계정 범위라, 인증이 깨진 grok은 번들 목록(더 오래된 모델)을 내놓을 수 있다. `grok models`를 스토어 격리 홈에서 직접 실행하지 말 것 — 처음 보는 홈의 `config.toml`에 마켓플레이스 소스를 써 넣어 격리 홈 검증이 깨진다(grok 1.0.46 실측). 카탈로그 자식의 종료를 확인하지 못하면 그 런타임은 그 기동에서 부적격으로 처리한다.

플레이어 예산은 `--player-soft-ms`·`--player-hard-ms` 또는 로비 setup의 `playerSoftMs`·`playerHardMs`로 설정한다. soft는 대기 안내 기준이며, hard가 결정 세대의 전체 호출 예산이다. `RUNTIME_TABLE.watchdog`의 `t1Ms`·`t2Ms`는 테스트 주입 호환 값이며 실제 기본 예산 표가 아니다.

Claude CLI는 `--safe-mode`와 `--effort`를 지원하는 2.1.278 이상을 사용한다(2.1.278 실측). 이 CLI는 `--safe-mode`에서도 내장 플러그인을 켜 두고 probe stream의 `init.plugins`에 싣는다. 이름과 개수는 버전마다 다르다(2.1.278 `plugin-authoring`, 2.1.287 `cc-plugin-agents-md`·`cc-plugin-telemetry`, 2.1.292·2.1.293·2.1.296 여기에 `cc-plugin-plugin-authoring`까지 셋). 그래서 claude 자식은 `--settings '{"enabledPlugins":{"<이름>@builtin":false,…}}'`로 이 셋을 끈다. 2.1.278·2.1.287·2.1.292·2.1.293·2.1.296에서 `init.plugins`가 빈 배열이 되는 것을 실측했다. 다만 2.1.278의 `plugin-authoring`은 끄는 목록에 없는 이름인데도 함께 사라진다(`--settings '{}'`만 주면 남는다). 이름 일치가 아닌 다른 기전으로 보이며 확인하지 않았다. 새 내장 플러그인이 보여 목록에 이름을 더할 때는 모든 지원 버전에서 빈 배열이 되는지 다시 실측한다. AI 연결 확인 알림이 "claude를 안전하게 쓸 수 없어 제외"이고 loop-state notice가 `컨테인먼트 실패(claude/…): 도구·MCP·플러그인 표면이 비어 있지 않습니다.`(이전 기록은 `도구·MCP 표면`)라면, 같은 argv로 `claude -p … --output-format stream-json --verbose`를 한 번 돌려 `init.plugins`에 새 이름이 생겼는지 먼저 본다.

grok 세션 기록 감사는 grok 1.0.46 형식을 기준으로 한다(2026-10-13 실측, `test/fixtures/grok-1.0.46-session/`). `events.jsonl`은 `session_id`를 `turn_started` 줄에만 싣는다. 그래서 첫 줄이 `turn_started`이고 모든 `turn_started`가 이 세션 id를 실어야 하며, `session_id`가 있는 다른 줄도 같은 id여야 한다(필드가 없는 줄은 앞선 `turn_started`의 턴에 속한다). `updates.jsonl`은 지금처럼 모든 줄에 `params.sessionId`가 있어야 한다. grok은 resume할 때 `updates.jsonl`에 `background_tasks` 줄을 남긴다(실측은 첫 턴의 `turn_completed` 바로 뒤 한 줄). 감사는 이 줄의 개수와 위치를 따지지 않는다. `tasks`가 빈 배열이면 통과시키고, 작업이 하나라도 있으면 도구 실행으로, 배열이 아니면 알 수 없는 이벤트로 보아 탈락시킨다. 이 줄은 그 시점의 스냅샷일 뿐이고, 작업이 시작되는 것 자체는 도구 표면(`[read_file]`)과 호출 거부 감사가 막는다. 이전 형식(모든 이벤트 줄에 `session_id`)도 그대로 통과한다. AI 연결 확인에서 grok이 `세션 기록이 불완전합니다.`나 `세션 기록에 알 수 없는 이벤트가 있습니다.`로 빠지면 grok CLI가 기록 형식을 또 바꿨을 수 있으니, 격리 홈의 `~/.grok/sessions/<cwd>/<세션 id>/`에서 두 파일을 먼저 본다.

LLM 모드 게임을 재개하면 그 시점의 최신 모델로 다시 해석한다. 기존 플레이어 세션은 새 모델로 이어진다(세 CLI 모두 다른 모델로 세션을 이어 가도 대화 기억이 유지된다). 그래서 진행 중 게임에서도 재개 전후로 플레이어 모델이 달라질 수 있다. Claude 플레이어는 sonnet medium으로 실행하며, 턴 요약의 판단 보조를 사용합니다.

기본 런타임은 `/start-game`을 실행한 호스트이고, 딜러가 `--player-runtime`으로 명시한다. policy 모드는 상위 모델만 검사하고 LLM 플레이어 probe·세션을 만들지 않는다. llm 모드에서는 플레이어 모델 왕복이나 컨테인먼트 검증에 실패하면 폴백 사다리(claude → codex → grok)가 돌며, 모두 부적격일 때 `NO_PLAYER_RUNTIME`으로 기동을 중단한다. 상위 모델만 없으면 LLM 설명을 제공할 수 없음을 알린다.


### 결과 표시와 진행 제어

새 로비의 진행 속도는 `즉시/빠름/보통/느림` 중 기본 `보통`이다. setup의 `pace` 및 legacy `--pace`는 `instant/fast/normal/slow`를 쓴다. pace가 없는 기존 게임은 즉시 진행한다. 핸드 결과 배너·런아웃·좌석 행동 배지는 공개 이벤트로 만들고, 턴 카운트다운은 서버가 저장한 같은 마감 시각을 쓴다. 결과 카드는 그 핸드의 공개 이벤트(쇼다운 공개 패·보드)만으로 승자별 획득액·족보·베스트 5장, 모든 자격 상대가 공개된 팟의 판별 근거, 스트리트별 보드와 런아웃, 모든 팟의 수령자를 보이며, 금액은 그 핸드의 블라인드로 환산한다. 다음 핸드가 시작된 뒤와 게임 종료 후에는 `직전 결과`로 다시 연다. 폴드 표시는 다음 핸드 시작까지 남고, 토너먼트 탈락 좌석은 자리를 지킨 채 이름+탈락으로 축약된다. 단독 인간 게임의 호스트만 결과 대기를 건너뛸 수 있다. 모바일의 금액·메모 버튼은 보조 입력을 펼친다.

게임 종료 시 리뷰를 기다리지 않고 결과 화면을 표시한다. 요약을 읽는 동안 기존 순위가 보이며, 확인된 종료 시 리뷰가 없으면 그 사실을 표시한다. 종료 후 로비·참가자 테이블을 유지한다. 호스트 `GET /api/game/:gameId/summary`와 참가자 `GET /api/p/game/:gameId/summary`는 인증·게임 세대·종료 상태를 검사하며, 참가자 요약은 토큰당 2초에 한 번 허용한다. 손상·누락 기록은 손익을 임의로 채우지 않고 불완전으로 표시한다.

호스트 `POST /api/game/:gameId/skip-result`는 같은 핸드의 대기만, `POST /api/app/interrupt-decision`은 soft 대기 중인 같은 게임·결정·세대의 AI 호출만 제어한다. 취소는 자식 종료 확인을 기다린 뒤 복구 상태로 전환한다. 이후 웹 UI에서 재시도한다. 늦은 완료·이미 반영된 액션을 취소로 덮어쓰지 않는다. 두 제어는 일반 명령 저널을 기다리지 않아 일시정지와 교착하지 않는다.

진단 `metrics`는 최근 5,000건을 보존하고 `metricsDropped`에 폐기 개수를 누적한다. relay 화면 로그는 1 MiB를 넘으면 오래된 핸드 단위로 줄이되 마지막 핸드는 단독으로 1 MiB를 넘어도 보존하므로 하드 상한은 아니다. 새로고침 후 잘린 과거 핸드의 로그 복기 진입점은 사라질 수 있다. 전체 결과 요약은 화면 로그가 아닌 완료 아카이브에서 계산한다. 진단 이력은 기존 loop-state로 재개하면 유지된다. loop-state가 없어 재구성한 경우에는 `metrics`와 `metricsDropped`가 0부터 시작하므로, 폐기 누계가 0이어도 게임 전체 표본이라고 단정하지 않는다. 참가 요청 주소 목록은 1,024개 초과 시 60초가 지난 항목을 청소하며 활성 주소 수의 하드 상한은 아니다.

relay는 stdio 없이 뜨므로 저장 문제를 게임 폴더의 `relay-diagnostics.json`(`{schemaVersion: 1, entries}`, 최근 32건, relay가 다시 떠도 이어 씀)에 남긴다. 항목은 `event`·`at`(시각)과 닫힌 값만 가진다. `persist-failed`는 `PERSIST_FAILED`(500)로 답한 게시의 단계(`stage`: `receipt-check`·`ui-commit`·`receipt-acknowledge`·`receipt-reconcile`)·`code`·`syscall`이고, rename이 실패한 경우 rename 시도 횟수(`attempts`, 첫 시도 포함 최대 21)를, 영수증 판독 실패(`ACTION_RECEIPT_CORRUPT`)면 원인의 `causeCode`·`causeSyscall`을 더한다. `rename-retried`는 다른 프로세스가 파일을 열고 있어(Windows) rename을 다시 시도한 끝에 성공한 relay 쓰기의 파일 이름(`target`)·`code`·횟수다. 목록 밖의 값은 `OTHER`, 없는 값은 `null`이고 경로·메시지 원문은 없다. 이 파일은 어떤 응답에도 실리지 않는다. 읽을 수 없거나 형식이 다른 파일은 다음 기록 때 새로 쓴다.

relay 파일 쓰기는 이런 rename 충돌(`EPERM`·`EBUSY`·`EACCES`)을 25ms 간격으로 최대 20번 다시 시도한다. 그래도 거절되면 그 쓰기는 전과 같이 실패한다. 게시 커밋이면 `PERSIST_FAILED`(500)로 답하고, 루프는 relay를 다시 확인(필요하면 다시 띄움)한 뒤 같은 게시를 기록에 묶어 재전송한다. 액션 접수·전달과 relay 기동의 `lock.json` 쓰기는 전과 같은 자기 오류로 끝난다. relay 기동의 `lock.json` 쓰기가 이미 듣기 시작한 뒤에 실패하면 서버를 닫고(닫힘을 기다린다) 시작을 그 오류로 거부한다 — 포트를 쥔 채 남지 않고, 직접 실행은 코드 1로 끝난다(#552). 파일이 자리에 놓인 뒤에 난 실패라면 끝난 relay의 `lock.json`이 남는데, 그 게임을 재개할 때 그 pid가 죽은 것을 보고 치운다. 그 pid를 그사이 다른 프로세스가 받았으면 치우지 않고 멈춘다(relay가 비정상으로 끝났을 때와 같다).

## 시작하기

저장소 루트에서.

### 스킬 (권장)

이 저장소의 Claude Code·Codex·Grok 세션에서 `start game` 또는 `/start-game`을 요청하면 웹 로비가 열린다. 웹에서 모드와 AI 수(1~8명)를 선택하고 게임을 시작한다. 상세 설정의 기본은 캐시 트레이닝·AI 5명·100BB·20핸드·로컬 정책이다. 명시한 옵션은 로비 선택값으로 보존한다. 이미 앱이 실행 중이면 같은 로비로 연결한다. 기존 standalone 게임의 명시 `resume`은 legacy 절차를 유지한다.

절차 정본은 [`.agents/skills/start-game/SKILL.md`](../.agents/skills/start-game/SKILL.md), 호스트 포인터는 [`AGENTS.md`](../AGENTS.md)다.

### 웹 로비

```bash
npm run app -- /absolute/path/to/game --player-runtime codex
# 앱 자체를 종료할 때
npm run app:stop -- /absolute/path/to/game
```

출력된 링크를 열어 모드(캐시 트레이닝/토너먼트)와 AI 1~8명을 고른 뒤 시작한다. 로비를 여는 것만으로 게임이나 LLM 호출이 시작되지는 않는다. 기본은 캐시·AI 5명·100BB·20핸드·로컬 정책이다. 로비 토너먼트도 로컬 정책을 기본으로 하며 LLM/JEV 상대는 상세 설정에서 선택한다. 학습실은 별도 창으로 열린다.

온라인 세션은 로비에서 세션을 열면 LAN 참가 링크(`http://<LAN IP>:8899/join?code=ABCD-EFGH`)가 생긴다. 기본은 암호화 없는 HTTP이며 포트포워딩·터널·인증서는 사용자 몫이다. 공개 포트는 `HOLDEM_PUBLIC_PORT` 또는 `--public-port`이고, 표시 호스트는 `--public-host`다. `--tls-cert`와 `--tls-key`를 함께 주면 HTTPS다. 같은 NAT 뒤에서는 여러 참가자가 한 주소로 보일 수 있다. 참가자가 있는 새 게임은 매번 좌석 순서를 무작위로 배정한다(호스트도 고정 좌석이 아니다). 멀티 세션은 앱으로만 재개하고, 직접 CLI `--resume`은 거부한다. 롤백 전에는 게임을 종료하고 룸을 닫는다.

게임 중 `일시정지 · 메뉴`를 누르면 현재 접수된 행동을 마친 뒤 정지한다. 계속하기, 같은 설정의 새 게임, 모드 선택, 종료를 제공한다. 메뉴 닫기와 Escape는 일시정지를 유지한다. 새 게임은 새 ID를 사용하고 완료한 핸드 기록은 보존한다. 중도 종료는 `aborted`이며 진행 중이던 핸드를 완료 성적에 포함하지 않는다. 정상 완주 리뷰는 종료된 게임의 `게임 기록 보기`에서 다시 열 수 있다.

헤더의 `도움말·설정`에서 도움말(기본 규칙과 족보, 용어, 게임 방식, 학습 수치의 의미, 공개 범위와 외부 전송)과 표시 설정을 연다. 표시 설정은 테마(미드나잇 기본·클래식·페이퍼), 금액 단위(BB/칩), 덱 색(4색/2색), 모션 줄이기, 처음 안내 다시 보기이며 브라우저별로 저장되고 서버로 보내지 않는다. 학습실·참가 페이지는 다른 주소라 각각 따로 저장된다. 첫 게임의 첫 내 차례에는 3단계 처음 안내가 사이드 패널에 뜨며, 행동 제한 시간이 있는 차례(온라인)에는 띄우지 않는다. 로그 탭의 `복기`는 좌석·보드·팟을 단계별로 재생하는 리플레이어로 열리고(←/→/Home/End/Space), 기록이 엔진 정산 규칙과 맞지 않는 핸드는 텍스트 목록으로 보여 준다. 참가 페이지는 게임 중 표 상단바 대신 페이지 헤더 한 줄에 핸드·블라인드·손익·연결을 보여 준다.

앱 서비스와 학습 서비스는 게임보다 오래 유지된다. 로비의 접속 토큰은 URL fragment에서 sessionStorage로 옮겨지고 relay 토큰은 브라우저에 전달하지 않는다. 링크와 private descriptor를 공유하지 않는다. 기존 직접 실행 게임이 활성 상태면 로비가 소유권을 가져오지 않는다.

### 상시 서버와 원격 호스트

맥미니처럼 늘 켜 둔 컴퓨터에서 앱을 돌리고, 호스트가 노트북·폰·태블릿 어느 기기에서든 브라우저로 로그인해 게임을 진행할 수 있다. 원격 호스트 리스너는 기본으로 꺼져 있고(`serve --remote-host-port`로 켠다), 루프백 로비·참가자 리스너(8899)는 그대로다. **처음부터 따라 하는 배포 순서(확인 기록 포함)는 [맥미니 상시 서버 배포 가이드](deploy-mac-mini.ko.md)에 있다.** 이 절은 옵션과 동작 요약이다.

- **HTTPS 전용**이다. 인증서·키(`--remote-tls-cert`·`--remote-tls-key`)가 없으면 서비스가 시작하지 않는다. 로그인 화면도 이 리스너에서만 열린다(참가자 포트·로컬 로비에는 없다).
- 접속 이름을 `--remote-host-name`으로 등록한다(여러 번 가능, `127.0.0.1`은 로컬 로비 주소라 쓸 수 없다). Host 헤더가 등록한 이름·포트가 아니면 거부한다.
- 바인드 주소 `--remote-host-listen`은 **기본값이 없다**. 서버의 Tailscale IP(`tailscale ip -4`, 예: `100.101.102.103`)를 권한다 — 그래야 tailnet에 들어온 기기만 로그인 화면에 닿고, 앱 비밀번호가 두 번째 층이 된다. `0.0.0.0`(모든 인터페이스)을 고르면 같은 LAN의 기기도 로그인 화면에 닿는다. 그때는 macOS 방화벽이나 공유기 설정으로 막을지 직접 판단한다.
- 로그인은 서버에 설정한 **비밀번호 하나**다. 세션은 서버 메모리에만 있어 서비스가 다시 시작하면 다시 로그인한다.
- 공유기 포트포워딩으로 인터넷에 직접 여는 것은 권하지 않는다.

**1) 준비 (서버 컴퓨터)**

1. Node 20 이상, 이 저장소, `npm ci`.
2. 서버와 호스트 기기 모두 Tailscale에 로그인한다. 관리 콘솔 DNS 설정에서 MagicDNS와 HTTPS 인증서를 켠다.
3. 인증서를 만든다. 이름은 `tailscale status`에 보이는 서버의 MagicDNS 이름(예: `mini.tail1234.ts.net`)이다.
   ```bash
   scripts/macmini/renew-tailscale-cert.sh mini.tail1234.ts.net ~/holdem-tls
   ```
   스크립트는 `tailscale cert --cert-file - --key-file -` 한 번으로 인증서 체인과 키를 함께 받아, 모두 검증한 뒤 **한 파일 `host.pem`**(600)으로 바꾼다(이름 바꾸기 한 번 — 어긋난 쌍이 생기지 않는다). 앱에는 이 파일을 인증서와 키 양쪽으로 준다. App Store판 CLI는 샌드박스 탓에 파일 경로에 직접 쓰면 `~/Library/Containers/…` 아래로 가기 때문에 표준 출력으로 받는다. CLI 경로는 기본 `/Applications/Tailscale.app/Contents/MacOS/Tailscale`이고 환경 변수 `TAILSCALE`로 바꾼다.
4. 원격 호스트 비밀번호를 정한다(12자 이상, 입력은 화면에 보이지 않는다). store 경로는 절대 경로다.
   ```bash
   node tools/app-service.js host-password /Users/me/holdem-store
   ```
   다시 실행하면 비밀번호가 바뀌고, 이전 비밀번호로 로그인한 원격 세션은 모두 끊긴다. 서비스를 다시 시작할 필요는 없다.

**2) 실행**

```bash
node tools/app-service.js serve /Users/me/holdem-store --player-runtime codex \
  --remote-host-port 8898 --remote-host-listen 100.101.102.103 --remote-host-name mini.tail1234.ts.net \
  --remote-tls-cert ~/holdem-tls/host.pem --remote-tls-key ~/holdem-tls/host.pem
# remote host: https://mini.tail1234.ts.net:8898/
```

원격 옵션 하나라도 주면서 `--remote-host-port`를 빠뜨리거나, 바인드 주소·이름·인증서·비밀번호 중 하나라도 없으면 시작하지 않는다(오류 코드가 표준 오류로 나온다). 바인드 주소가 아직 없으면(부팅 직후 Tailscale이 늦게 뜬 경우) `EADDRNOTAVAIL`로 끝나고, launchd가 다시 띄울 때 성공한다. 참가자 리스너도 같은 인증서로 HTTPS를 쓰려면 `--tls-cert`·`--tls-key`, 참가 링크에 MagicDNS 이름을 보이려면 `--public-host`를 더한다.

**3) 접속**

호스트 기기에서 Tailscale을 켜고 `https://mini.tail1234.ts.net:8898/`을 연다. 로그인 화면에서 비밀번호를 넣으면 로컬과 같은 로비가 열린다. 로그인은 브라우저 탭마다 따로이고, `도움말·설정` 메뉴의 `로그아웃`으로 끝낸다.

- 세션은 2시간 동안 **요청이** 없거나 로그인 뒤 24시간이 지나면 끝난다. 로비를 열어 둔 탭은 계속 상태를 묻기 때문에 사실상 24시간까지 유지된다. 동시에 8개까지 유지하고 넘치면 가장 오래된 세션을 끊는다. 세션이 끝나면 로비와 테이블은 로그인 화면으로 돌아간다.
- 한 주소에서 비밀번호를 5번 틀리면 그 주소는 15분 동안 로그인할 수 없다. 모든 주소를 합쳐 15분에 50번 틀리면 15분 동안 새 로그인을 막는다(이미 로그인한 세션은 그대로).
- 로그인 성공·실패·잠김은 서비스의 표준 오류에 `[remote-host]`로 시작하는 줄(주소만)로 남는다 — 아래 launchd 예시에서는 `<store>/.app/launchd.log`, 터미널에서 직접 `serve`하면 그 터미널이다.
- 원격에서는 **앱 정지와 학습실을 쓸 수 없다**. 학습실은 서버 컴퓨터에서 연다. 앱 정지는 서버에서 한다(아래 launchd).

**4) launchd로 상시 실행 (macOS)**

`~/Library/LaunchAgents/com.ai-holdem.app.plist` 예시(경로는 자기 환경으로 바꾼다):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.ai-holdem.app</string>
  <key>WorkingDirectory</key><string>/Users/me/AI-Holdem</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>tools/app-service.js</string>
    <string>serve</string>
    <string>/Users/me/holdem-store</string>
    <string>--player-runtime</string><string>codex</string>
    <string>--remote-host-port</string><string>8898</string>
    <string>--remote-host-listen</string><string>100.101.102.103</string>
    <string>--remote-host-name</string><string>mini.tail1234.ts.net</string>
    <string>--remote-tls-cert</string><string>/Users/me/holdem-tls/host.pem</string>
    <string>--remote-tls-key</string><string>/Users/me/holdem-tls/host.pem</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/Users/me/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>/Users/me/holdem-store/.app/launchd.log</string>
  <key>StandardErrorPath</key><string>/Users/me/holdem-store/.app/launchd.log</string>
</dict>
</plist>
```

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.ai-holdem.app.plist   # 등록·시작
launchctl kickstart -k gui/$(id -u)/com.ai-holdem.app                            # 재시작(업데이트 뒤)
launchctl bootout gui/$(id -u)/com.ai-holdem.app                                 # 정지·해제
```

- `serve`는 포그라운드로 돈다. `npm run app`(분리 기동)은 launchd에 쓰지 않는다.
- `KeepAlive.SuccessfulExit=false`라 비정상 종료만 다시 띄운다. `npm run app:stop`처럼 정상 정지하면 다시 뜨지 않는다.
- `PATH`에 node와 플레이어·코치 CLI(`codex`, `claude`)가 있는 디렉터리를 넣는다. launchd 기본 PATH에는 `/opt/homebrew/bin`과 `~/.local/bin`이 없다.
- LaunchAgent는 그 사용자(로그인한 계정)로 돈다. store·인증서·CLI 자격 모두 그 사용자의 것이어야 한다.
- 서비스가 다시 시작하면 진행 중이던 게임은 저절로 재개되지 않는다. 로비에 "저장된 게임이 있습니다"가 뜨면 **저장된 게임 불러오기**를 눌러 이어 간다(처리 중이던 명령이 있었다면 일시정지 상태로 복구된다).
- 이 서비스가 떠 있는 동안 `start game`(스킬)은 같은 store의 이 서비스에 연결한다.
- 업데이트: `git pull && npm ci` 뒤 `launchctl kickstart -k …`.

**5) 늘 켜 두기**

- 잠자기를 끈다: `sudo pmset -a sleep 0 disksleep 0`. 정전 뒤 자동 부팅: `sudo pmset -a autorestart 1`.
- LaunchAgent는 사용자가 로그인해야 실행된다. 재부팅 뒤에도 바로 뜨게 하려면 자동 로그인을 켠다(FileVault를 켜 두면 자동 로그인을 쓸 수 없다).
- claude CLI 자격은 로그인 키체인에 있어 로그인 세션 밖에서는 열리지 않을 수 있다. codex CLI 자격은 `~/.codex/auth.json` 파일이다. 기본 로컬 정책 게임은 플레이어 LLM 없이 돌고, 코치·리뷰 모델이 없으면 사실 기반 기계 피드백을 남긴다.
- 인증서 갱신: Tailscale 인증서는 90일짜리다. tailscaled는 갱신할 때가 되면(CA 권고 시점, 없으면 수명의 2/3) 백그라운드에서 갱신하고 다음 호출에 새 쌍을 준다. 서비스는 10분마다 인증서·키 파일 내용이 바뀌었는지 확인해 재시작 없이 교체한다(원격 호스트 리스너와 HTTPS 참가자 포트 모두). 그래서 위 스크립트를 하루 한 번 돌리는 launchd 주기 작업(`StartCalendarInterval`)을 둔다 — plist 예시는 배포 가이드 §7.2. 경로가 심볼릭 링크여도 링크가 가리키는 파일의 변경을 감지한다. 인증서와 키가 서로 맞지 않는 중간 상태는 적용하지 않고 다음 확인에서 다시 시도한다.
- Tailscale ACL로 8898 포트를 자기 기기에만 열어 두면 비밀번호 추측 시도도 tailnet 안으로 줄어든다.
- 인증서 만료일 확인: `openssl x509 -in ~/holdem-tls/host.pem -noout -enddate`. 파일은 서비스 사용자가 읽을 수 있어야 한다.

**6) 브라우저로 안 될 때 (SSH로 서버에서)**

원격 로그인이 막히면 브라우저만으로는 고칠 수 없다. 서버에 SSH(같은 Tailscale 망의 `tailscale ssh` 포함)로 들어가 처리한다.

- 비밀번호를 잊었거나 자격 파일이 손상됐다(`HOST_AUTH_INVALID`): `node tools/app-service.js host-password <store>`로 다시 정한다. 재시작은 필요 없다.
- 서비스가 뜨지 않는다: `<store>/.app/launchd.log`의 마지막 오류 코드(`REMOTE_HOST_…`, `HOST_PASSWORD_NOT_SET`, `EADDRINUSE` 등)를 보고 고친 뒤 `launchctl kickstart -k …`.
- 로그인이 잠겼다(`LOGIN_RATE_LIMIT`): 15분을 기다리거나 서비스를 다시 시작한다(잠금 기록은 메모리에만 있다).
- 원격 호스트를 끄려면 plist에서 `--remote-…` 옵션을 지우고 다시 시작한다. 남은 `<store>/.app/host-auth.json`은 원격 리스너가 없으면 쓰이지 않는다. 지우면 다음에 켤 때 비밀번호를 다시 정해야 한다.

### 사이드카 직접 기동

스킬 없이 같은 게임을 띄울 때. `init`과 서버 기동은 사이드카가 하므로 직접 부르지 않는다.

```bash
nohup node tools/game-loop.js --store-dir game --player-runtime claude \
  > /tmp/ai-holdem-boot.log 2>&1 &
# game/.session-store/current.json의 sessionRel을 해석한 concrete session의
# loop-state.json을 폴링해 phase가 bootstrap을 지나면 port·sessionToken으로
open "http://127.0.0.1:<port>/?token=<t>"
```

재개는 `--resume`을 추가한다. 명시 토너먼트 예시는 `--mode tournament --ai 3`, LLM 상대는 `--opponent-runtime llm`이다. 기존 `--game-dir` API와 resume에는 새 기본값을 주입하지 않는다. 직접 store CLI는 새 디렉터리·락을 private 모드로 만들며 기존 디렉터리나 다른 소유자의 락 권한은 바꾸지 않는다.

개발용 임시 store에서는 `--port 0`으로 OS가 고르는 relay 포트를 사용한다. `--port` 범위는 0..65535이며 생략 시 기존 8877을 쓴다. 재개는 이미 기록된 포트를 보존한다. 이 옵션은 엔진의 게임 설정을 바꾸지 않는다.

Windows Git Bash에서는 `nohup`/`/tmp` 대신 `node tools/game-loop.js ... > "%TEMP%\ai-holdem-boot.log" 2>&1 &` 와 `start "" "http://127.0.0.1:<port>/?token=<t>"` 를 쓴다. `ps -o lstart=` 는 쓰지 않는다 — 사이드카가 플랫폼 identity를 소유한다.


### 엔진·서버만 (LLM 없이, legacy 개발 디렉터리)

session store root인 `game/`에는 engine `init`을 직접 실행하지 않는다. 독립 임시 directory를
`--game-dir`로 명시한 legacy 개발 흐름만 허용하며 production은 위 사이드카 명령을 쓴다.

## 게임 중에 볼 것

선택된 `game/.session-store/sessions/<gameId>/loop-state.json` 하나다. phase·port·notices·`metrics`·halt가 전부 여기 모인다.

새 게임은 처음부터 `game/.session-store/sessions/<gameId>/`에 생성된다. 다음 게임을
시작해도 이전 session directory를 archive로 이동·복사·삭제하지 않는다.
engine init 뒤 runtime/server 기동이 실패해도 그 새 session은 current로 남아 `--resume`으로
재시도한다. current가 가리키는 directory는 수동 삭제하지 않는다. `.<gameId>.creating`은
init 실패 보존물이며 자동 선택되지 않는다.

활성 게임의 정의는 **선택된 session의 서버 pid와 store loop 락 pid 동격**이다.
`resume-check --game-dir "$SESSION_DIR" --lock-dir game`가 둘을 함께 보고한다. store MVP의
`--force`는 `FORCE_UNAVAILABLE`이며, 먼저 기존 게임을 정상 정지·재개해야 한다.

`game/`은 gitignore 런타임 store다. 엔진 상태는 선택된 concrete session 아래에만 있다.

## 끝날 때와 이어서 할 때

게임이 끝나면(`gameOver` 또는 사용자 bust) 사이드카가 phase 체크포인트를 밟는다.

```
playing → finalizing → review_generated → review_published → done
```

- **finalizing** — 마지막 핸드 코치를 재-reserve하지 않고 20초 절대 예산 안에서 정리하고, 잔여 pending 게시를 비운다.
- **review_generated** — evaluator(redacted 트레이스+stats만) → 종합자(evaluator 출력+결과+아키타입 공개)로 리뷰를 만들고 선택된 session의 `review.md`와 그 sha256을 **먼저** 기록한다. 이후 재개는 재생성하지 않고 이 산출물을 재사용한다. 두 번 실패하면 리뷰를 지어내지 않고 `halt.code = REVIEW_FAILED`다.
- **review_published** — 게시 전에 `ui-snapshot.json`의 review digest를 대조해 이중 게시를 생략한다.
- **done** — 세션·adapter·서버 정리가 성공한 뒤 `finishedAt`과 `phase: "done"`을 기록하고 exit 0.

**종료 코드로 완료를 판정하지 마라.** 종료 코드 `0`은 SIGTERM을 포함한 정상 프로세스 정리이며 게임 완료를 뜻하지 않는다. 완료는 오직 `phase: "done"` + `finishedAt`이다. 비정상 종료 코드는 `2` repair_failed/USAGE, `3` REVIEW_FAILED, `4` NO_PLAYER_RUNTIME, `5` 기타 halt다.

`--resume`은 **어떤 경로에서도 `init`을 부르지 않는다.** 기록된 phase부터 멱등 재개하고, 종료 국면이면 플레이어 probe·워밍업을 생략한다. 재개 여부의 분기는 `loopPidAlive` 하나다 — 참이면 사이드카를 다시 띄우지 않고 attach해 관찰만 하고, 거짓일 때만 `--resume`으로 기동한다. 종료 정리가 실패하면(`cleanupFailedAt`) 그 프로세스는 이미 끝났으므로 복구는 새 `--resume` 프로세스가 한다.

학습 페이지는 게임 relay와 다른 URL·토큰을 쓴다. 게임이 끝나도 요약과 드릴을 쓸 수 있고, 다음 게임은 검증된 서비스를 재사용한다. 다시 열거나 명시적으로 정지할 때는 존재하는 store 경로를 지정한다. 아래 명령은 실제 게임 store를 기본값으로 선택하지 않는다. 저장소 루트에서 `node`를 직접 부르고 경로는 작은따옴표로 감싼다(PowerShell도 같다).

```bash
node tools/study-service.js open '/absolute/store'
node tools/study-service.js stop '/absolute/store'
```

**떠 있는 학습 서비스가 옛 코드일 때(#446).** 학습 서비스는 시작할 때 자기가 읽은 코드(`tools/study-service.js`가 정적으로 불러오는 파일 전부 — 풀이 자식·워커의 진입 파일과 정적 페이지는 제외)의 해시를 `/api/health` 답의 `studyCodeVersion`으로 말하고, 앱과 `open`은 열 때마다 지금 디스크의 같은 해시와 견준다. 다르면 로비의 학습 단추 옆에 사실만 쓴 알림과 **다시 시작** 단추가 뜨고, `node tools/study-service.js open`·`npm run study`는 stderr에 `study-service restart-needed: …` 한 줄을 더한다(stdout의 URL·종료 코드는 그대로). 해시는 "디스크와 달라짐"만 말한다 — 무엇이 어떻게 바뀌었는지, 되돌려 놓았는지는 모른다. 자동으로 멈추거나 다시 띄우지 않는다. 단추를 눌러야만 서비스가 내려가고 새로 뜬다. 열린 측정 실행(평가·재평가·일반화)이 있으면 한 번 더 확인을 받는다(서비스가 드릴 락을 쥔 채 판정하므로 다른 프로세스가 그 사이 실행을 열 수 없다). 열려 있는지 확인하지 못한 경우도 같다. 다시 시작하면 열린 학습 창의 연결이 끊기고 풀이 중인 계산이 멈추며 기록은 디스크에 남는다. 이미 열린 테이블 화면의 학습실 링크(게임 relay가 시작 때 받은 주소)는 재시작 전 서비스를 가리키므로 로비의 학습 단추로 연다. 버전 키가 없는 옛 서비스는 "알 수 없음"이라 알림도 단추도 없이 지금처럼 쓰인다 — 이 변경을 받은 뒤 첫 한 번은 위 `stop`으로 직접 멈추고 다시 연다. 거절하는 쪽(열린 실행이 있어 다시 시작을 거절한 경우)에서 드릴 락 해제가 실패하면(파일 시스템 오류) 로비가 그 사실을 알린다. 이 수정이 든 코드로 뜬 서비스는 그 락을 스스로 이어서 푼다(#578; 그 전 코드로 떠 있는 서비스는 전처럼 멈출 때까지 락을 쥔 채 남는다): 서비스의 다음 드릴 요청이 락을 되찾아 쓰고, 요청이 없어도 12번까지 다시 지운다(예약한 간격을 더하면 약 43초). 풀리기 전까지 다른 프로세스의 드릴 명령은 기다리다가 제 시한이 지나면 `LOCKED`로 실패하고, 오류가 계속되는 동안에는 서비스의 드릴 요청도 오류로 답한다. 12번이 모두 실패하면 서비스의 다음 드릴 요청이 되찾을 때까지 락이 남는다. 락 파일은 없어졌는데 빈 락 폴더가 남은 경우만은 이어서 풀지 않는다 — 폴더가 마지막으로 바뀌고 6초가 지나면 다음 요청이 낡은 락으로 치우고 잡는다. 확인된 재시작(**그래도 다시 시작**)이나 `stop` 뒤 `open`도 복구한다.

`npm run study`·`npm run study:stop`은 같은 일을 하지만 문서의 안내로 쓰지 않는다. npm은 인자를 `sh -c`로 넘기면서 감싸지 않아서, 경로에 `[`·`*`·`?` 같은 글자가 있으면 셸이 패턴으로 펼쳐 다른 store를 열거나 멈출 수 있다(`store[12]`가 `store1`이 된다). 위 명령은 인자가 곧 프로세스의 인자라 따옴표가 지켜진다.

학습실의 **플레이 기록**은 관리형 sessions의 완료된 핸드를 읽기 전용으로 제공합니다. 과거 게임과 미종료 게임의 완료 핸드를 선택할 수 있으며 legacy archive는 지원하지 않습니다. 기본 내 시점에서는 상대 패·미래 기록·결과를 가리고, 전체 복기는 저장된 공개 범위만 보여 줍니다. 이 가리기는 사후 학습 UI이며 개발자 도구의 데이터 접근을 막는 시험 기능이 아닙니다. 과거 코치·학습 카드 연결, 새 채점·LLM 호출은 제공하지 않습니다. 호스트 학습 토큰만 사용하며 참가자 공개 API는 없습니다. 기록 열기는 진행 중인 게임을 멈추지 않습니다.

기존 서비스에 replay capability가 없으면 학습실에서 안내하고 진입을 막습니다. 위 study:stop 명령으로 서비스를 종료한 뒤 학습실을 다시 열어 새 토큰 URL을 사용하세요. 열기만 재호출하면 구 서비스를 재사용합니다. REPLAY_BUSY는 읽는 동안 저장이 바뀌었거나 조회가 몰린 상태이므로 명시적으로 다시 시도합니다. 손상·지원하지 않는 기록은 복구·변환하지 않고 해당 행에 표시합니다. 대량 기록이 조회 상한을 넘으면 오류를 표시하며 전체 목록처럼 잘라 보여 주지 않습니다.

솔버 연구실은 학습 서비스가 띄우는 풀이 자식 프로세스 하나(`tools/lab-solver-child.js`)에서 풀이를 돌린다. 풀이는 한 번에 하나이고, 15분 동안 요청이 없으면 자식을 내린다. 자식은 낮은 우선순위로 성능 코어 수만큼의 스레드를 쓰고, 그 store에서 게임이 도는 동안(`loop.lock.d`가 있는 동안)에는 한 스레드로 푼다. 앱이 비정상으로 끝나 이 락이 남아 있으면 다음 게임이 치울 때까지 느리게 풀 뿐 결과는 같다. 메모리 한도는 물리 메모리의 40%(최대 16 GB)다(플랍은 아래처럼 고를 수 있다). 학습 서비스가 강제로 끝나도 자식은 스스로 끝나므로 따로 정리할 프로세스나 파일이 없다(메모리를 많이 쓰는 자식은 잠깐 더 보일 수 있다. 측정한 최댓값은 0.44초다). 직접 신호를 보내 끝내지 않아도 된다. 연구실이 "이전 풀이가 끝난 것을 확인하지 못해 새 풀이를 시작하지 않았습니다"라고 거절하고 잠시 뒤에도 같으면 학습 서비스를 다시 시작한다(`node tools/study-service.js stop '/absolute/store'` 뒤 `node tools/study-service.js open '/absolute/store'`, 또는 학습실 페이지를 모두 닫고 그 store에서 게임이 돌지 않는 채로 10분이 지나 서비스가 내려간 뒤 학습실을 다시 연다 — 열린 페이지의 확인 요청도 활동으로 센다). 서비스 프로세스가 끝나면 그 풀이 자식도 끝난다. 학습 서비스가 유휴 10분으로 먼저 내려가면 풀이도 사라지며, 그때는 학습실 링크를 다시 열어야 한다(주소와 토큰이 바뀐다). 앱을 새 버전으로 바꾸거나 이전 버전으로 되돌릴 때는 먼저 `study:stop`으로 학습 서비스를 내리고, 바꾼 뒤 다시 연다. 떠 있는 채로 파일만 바꾸면 이미 도는 풀이는 그대로지만 새 풀이는 시작하지 못하거나 실패한다. 연구실이 없던 버전의 서비스가 떠 있으면 학습실·플레이 기록에 연구실 링크가 보이지 않는다 — 이때도 내린 뒤 다시 연다. 평가·재평가·일반화 연습이 진행 중이면 연구실은 내용을 보여 주지 않는다. 봇 공략(턴·리버 스팟에 "상대 봇"을 고른 풀이)은 변환 → 균형 풀이 → 최적 대응 세 단계를 한 풀이로 돌며, 시간 한도(2분)에 걸려 단계 중간에 서면 "더 풀기"가 그 단계부터 잇는다. 변환 워커는 워커마다 힙 상한(128+32 MB)을 두고 메모리 몫에 함께 센다. 게임이 도는 동안에는 한 스레드로 옮기므로 큰 턴 스팟은 몇 번 이어 풀어야 끝날 수 있다. 끝나기 전에는 내용이 없고, 아무것도 쓰지 않는다(차트 노출 기록만 다른 풀이와 같다).

**연구실의 플랍 풀이**: "스팟 풀이" 탭에서 스트리트를 플랍으로 고르면 시작 스택(5~100BB)과 트리(최소·가벼움·표준·큰 벳, 또는 직접 정한 크기)를 정하고, 스팟을 만든 뒤 나오는 예상(필요한 메모리, 반복 하나의 대략 시간)을 보고 "풀기"를 눌러 시작한다. "풀기"는 지금 설정의 예상이 메모리에 맞는다고 나온 뒤에만 눌린다. 예상을 계산하지 못했으면(예: 다른 작업이 학습 상태를 쓰는 중) 이유와 함께 "다시 계산" 버튼이 나온다. 턴·리버보다 메모리와 시간을 훨씬 많이 쓴다. 성능 코어 5개인 Apple 실리콘 Mac에서 다섯 스레드로 푼 예(버튼 대 빅 블라인드, 연구실이 스스로 멈추는 시작 팟의 0.3%까지, 풀이 자식의 최대 메모리; #502)는 최소 트리 20·40BB 약 12초·1.4 GB, 가벼운 트리 40·100BB 약 64~72초·3.9~5.0 GB, 표준 트리 20BB 약 130~140초·5.9 GB다(Node 22와 26이 거의 같다). 이 시간은 칩 EV 풀이가 WebAssembly로 돌 때의 것이다(아래). JS 커널로 풀면 반복 하나가 세 배쯤 걸리고, 토너먼트(ICM) 플랍은 늘 JS라 반복 하나가 WebAssembly로 푼 같은 칩 플랍의 네 배쯤 걸린다(최소·가벼운 트리 20BB로 잰 값). 한 스레드로는 다섯 배쯤 걸린다. "고급 설정"에서 스레드 수와 메모리 몫(물리 메모리의 40~60%)을 고를 수 있다. 몫을 40%보다 크게 고르면 그 초과분은 큰 필드 ICM·게임 시뮬레이션 계산이 연구실 풀이 몫으로 남겨 두는 예약에 들지 않는다 — 둘이 함께 돌면 연구실이 물리 메모리의 약 60%에 그 계산의 자식(약 1 GiB)까지 쓸 수 있다. 메모리가 모자라다고 거절하면 필요한 양과 한도가 함께 나오니, 메모리 몫을 올리거나 더 작은 트리·얕은 스택을 고른다. 트리가 너무 크다는 거절(표준 트리 60·100BB 등)은 설정으로 풀리지 않는다. 플랍 풀이는 최대 30분 계산하고 멈춘다("더 풀기"로 이어 풀면 다시 30분이다). 화면을 가려 두거나 다른 탭에 두면 상태를 묻지 않고, 그대로 15분이 지나면 그 풀이는 도는 중이어도 내려가고 메모리도 돌려준다(평가·재평가·일반화 연습이 15분 넘게 열려 있을 때도 같다). 풀이가 내려가면 스팟을 다시 만든다(폼 입력은 그대로 — 무작위 보드면 새 보드가 나오고, 고친 레인지는 다시 고친다): 그 플랍 풀이·스팟에 관한 요청(상태 조회·노드·더 풀기·풀기·중단·예상·레인지 편집)이 풀이·스팟이 없다고 들으면(15분 동안 보지 않았거나, 다른 창이 다른 풀이를 시작하거나 스팟을 많이 만들었거나, 풀이가 실패했거나, 연구실이 닫혔을 때), 화면은 그 풀이를 더 쓸 수 없다고 알리고 플랍 칸을 스팟 만들기 처음으로 되돌리니 "스팟 만들기"를 한 번 더 누른다. 연구실이 닫혔다는 것을 다른 요청(게이트·트레이너 기록·계산기 등)이 먼저 들으면 플랍은 턴·리버처럼 남아 있다가, 그 플랍에 관한 다음 요청이 풀이·스팟이 없다고 들을 때 위처럼 정리된다. 닫히는 중인 연구실은 그 요청에 바쁘다고 답할 수도 있는데, 그러면 화면은 측정 실행 때처럼 잠기고 내용을 내린다(풀이가 이미 내려간 스팟이면 스팟도 내려가고, 이 알림은 나오지 않는다). 연결이 끊겼으면 연결 오류로 알린다. 어느 쪽이든 그동안 계산은 생기지 않는다. "더 풀기"는 그 풀이를 이어 갈 뿐이다: 그 풀이가 이미 내려갔거나 실패했으면 새로 풀지 않고, 더 쓸 수 없다고 알린다. 게임을 시작하면 한 스레드로 줄어 많이 느려지므로, 긴 풀이는 게임이 없을 때 하는 편이 낫다. 평가·재평가·일반화 연습이 진행 중이면 플랍 풀이는 진행 상황까지 보이지 않고, 중단만 할 수 있다(중단했다는 확인도 연습이 끝난 뒤에 보인다). 그동안 플랍에 관한 응답은 모두 `GRID_LOCKED`이지만(트레이너의 답은 문제 id만 대므로, 마지막으로 산 포스트플랍 풀이가 플랍이었으면 — 푸시/폴드 풀이는 세지 않는다 — 플랍에 관한 요청이다), 스팟·풀이를 보기 전에 정해지는 답(드릴 락을 못 얻었거나 서비스가 자기 파일을 잠깐 읽지 못한 `LOCKED`, 드릴 상태를 읽지 못했거나 관문을 아예 지나지 못한 `STUDY_BUSY`, 인증 실패, 읽을 수 없는 본문)과 다음의 이름 붙인 예외는 그대로 나간다. ① 플랍을 이름 대지 않은 시작 요청은 살아 있는 플랍 풀이가 있으면 도착한 자리에서 `LAB_OCCUPIED`를 듣는다(플랍이면 어느 풀이인지만 싣고, 줄을 서지 않는다). 살아 있는 플랍이 없을 때(교체 중 포함) 들어와 플랍 요청 뒤에서 기다린 시작은 그 플랍이 살아나면 차례에서 같은 답을 듣는다(푸시/폴드 시작은 그 전에 요청과 표를 검사하므로 거기서 거절되면 그 거절이다 — 예: 3인 올인 표가 없으면 `PFLAB_TABLE_MISSING`). 토너먼트 분석이 자리를 쓰고 있을 때도 같다(차례에서 듣고, 어느 분석인지만 싣는다). ② 같은 요청은 앞 풀이기가 끝났는지 확인하지 못했으면 `LAB_STUCK`을 듣는다(앞 풀이기가 리버의 것일 때와 바이트까지 같다; 이미 시작된 자동 회수를 기다린 경우도 같은 답이고, 그 요청이 부른 끝내기 시도 수만 다를 수 있다). ③ 같은 요청은 아직 시작하지 않은 플랍 요청이 대기열을 채웠거나, 플랍 요청 뒤에서 기다리다 기다림이 다 되면 `LAB_BUSY`를 듣는다(그 요청들에는 아직 풀이가 없다). ④ 연구실을 내지 않는 서버의 `/api/lab/*`은 모두 `NOT_FOUND`다. ⑤ 관문을 지난 직후 연습이 열리면 그 요청이 들어온 한 가지 일은 마저 하고 답은 `GRID_LOCKED`다. ⑥ 15분 동안 아무도 보지 않은 플랍 풀이는 내려간다(앞에 적은 대로). 연결이 끊겨 화면이 상태를 알 수 없게 되면 플랍의 수치와 표를 내리고 "진행 상태 다시 보기"만 남긴다. 새 학습 서비스(시작 정보에 `labViews: 1`을 싣는 것)에서는 플랍도 트레이너 문제와 내 핸드 비교에 쓴다. 트레이너의 플랍 문제는 id가 `flop-`로 시작해 측정 실행 중에는 그 답도 `GRID_LOCKED`이고, 화면을 떠나면(다른 탭·가림·잠금) 그 문제는 카드·앞 행동·채점까지 버리며 돌아오면 새 문제를 낸다. 풀이가 바뀌어 문제가 사라졌으면 그 문제를 통째로 내리고 "다음 문제"만 남긴다. 내 핸드 탭은 핸드의 턴·리버 결정 목록(지금 그대로) 아래에 플랍 결정 목록을 관문 안에서 따로 읽어 보이고, 측정 실행 중에는 플랍 목록만 내린다. 내 패가 그 자리의 추정 레인지 밖이면 플랍에서도 턴·리버처럼 가상 비교를 보인다(갱신 전에 떠서 아직 도는 학습 서비스나 풀이에서는 값 없이 이유를 보이고 그 자리의 레인지 노드를 새로 읽어 보인다). 토너먼트 핸드는 상금 순위가 여럿이고 그 핸드의 스택에 적용할 수 있으면 그 게임의 상금(ICM)으로 풀고, 그 밖에는(승자 독식, 상금을 읽지 못함, 남은 상금이 모두 같거나 칩에 비례함) 칩 EV로 푼다. 어느 쪽인지는 비교 위의 한 줄이 말한다. 상금으로 푼 풀이는 진행 줄에 반복 수만 보이고, 균형까지의 거리와 끝난 까닭은 결과와 함께 보인다. `/api/health`에 `labHandPrizes: 1`이 없는 옛 학습 서비스에서는 전처럼 칩 EV로만 풀고 "칩 EV로 풀었습니다(ICM 아님)"를 보인다. BB 앤티를 낸 핸드도 푼다(비율과 관계없이 실제로 낸 앤티를 팟에 넣는다). 레인지는 앤티 없는 기준표의 것이라 실제 앤티 판보다 좁을 수 있고, 비교 위의 한 줄이 이를 말한다. 두 사람 가운데 작은 시작 스택이 25~250BB 밖이면 앤티와 관계없이 풀지 않으며, 깊이만 문제인 앤티 핸드의 목록은 그 깊이를 적는다. `labHandAnte: 1`이 없는 옛 학습 서비스는 앤티 핸드를 전처럼 거절하므로 서비스를 다시 시작한다. 노드는 전략·EV·에퀴티·상대 레인지로 볼 수 있고, 에퀴티는 노드마다 2초 안에 정해진 정밀도(10⁻⁶)로 계산할 수 있을 때만 보이며 넘으면 그 이유 한 줄을 보이고 다른 보기는 그대로 쓴다. 옛 학습 서비스가 떠 있으면 새 화면은 이것들을 청하지 않고 지금처럼 동작한다 — `study:stop` 뒤 다시 연다.

**플랍 풀이의 WebAssembly(#502)**: 플랍을 칩 EV로 풀 때 가장 오래 걸리는 루프는 WebAssembly로 돈다. 답은 JS 커널과 비트까지 같고 따로 설치할 것은 없다. 쓸 수 없는 환경이면 JS로 풀며 그만큼 느릴 뿐이다. 어느 쪽으로 도는지는 화면이 아니라 상태 응답(`GET /api/lab/solve?id=`)의 `engine`(`wasm`·`js`·`mixed`)과 `engineReason`에 나온다: `no-webassembly`·`not-compiled`(이 Node에서 쓸 수 없음), `no-memory`·`shape`(메모리를 잡지 못함), `not-admitted`(한도에 JS만 맞음), `check-failed`(시작 때 하는 자가 점검이 JS와 다른 답을 냄 — 그 풀이 자식은 JS로만 푼다), `pin-stale`(`engine`이 `wasm`일 때만 혼자 나온다: 이 Node의 JS 커널과 WebAssembly가 서로 같은 답을 냈지만 코드에 적어 둔 답과는 다르다. 풀이는 WebAssembly로 돌고 믿어도 되며, 적어 둔 답을 고칠 일이다. 점검에서 JS로도 한 번 풀므로 풀이 자식마다 시작이 약 0.3초 더 걸린다). 턴·리버·토너먼트(ICM)·노드 고정 풀이는 전처럼 JS이고 `engine`이 없다. 3인 풀이도 그렇다. 토너먼트 분석(#545)이 칩으로 푸는 플랍도 같다(쓸 수 있으면 WebAssembly, 아니면 JS). 남은 상금으로 한 번 더 푸는 플랍은 늘 JS다. 다만 분석의 상태와 기록에는 `engine`이 나오지 않는다. "내 핸드"를 상금으로 푸는 플랍도 늘 JS이고, 그 상태에는 `engine`이 없다. **코드를 갱신한 뒤에는 학습 서비스를 다시 시작한다**(`study:stop` 뒤 다시 연다): 그 전까지 화면의 필요량과 시간은 JS 커널의 값이고, 새로 뜬 풀이 자식의 실제 예산은 그보다 최대 약 1.3% 크다. 한도는 자식이 다시 확인해 지킨다(WebAssembly로 넘치면 JS로 푼다).

**연구실의 노드 고정과 관측 성향**: 봇 없이 푼 턴·리버 칩 EV 스팟은 풀이가 끝난 뒤 결정 노드 칸의 "이 노드 고정"으로 그 노드의 행동 빈도를 직접 정하고 "고정하고 다시 풀기"로 그 고정을 넣어 다시 푼다(플랍·토너먼트 스팟·봇 공략에는 이 칸이 없다). 입력은 그 노드의 지금 빈도(소수 한 자리, 합 100)로 시작하고, 합이 100에서 0.05 넘게 벗어나면 보내지 않는다. 정한 빈도는 강도 순으로 패에 채운다: 그 노드에 오는 패를 에퀴티 순으로 늘어놓고 강한 패부터 벳·레이즈, 그다음 콜·체크, 약한 패가 폴드한다. 그래서 고정한 전략에는 블러프가 없고, 빈도는 고정할 때 풀이(그 반복·revision)의 도달 기준이다 — 다시 푼 풀이에서 그 노드에 오는 패가 달라지면 실제 빈도도 달라질 수 있다. 고정한 노드는 "고정한 노드"로 표시되고 채점·트레이너 문제에서 빠지며, 고정한 풀이의 답은 연습 기록에 들어가지 않는다. 고정은 64개까지 쌓을 수 있고(64개가 차면 고정 칸 대신 한도를 알리니, 새로 고정하려면 다른 고정을 먼저 푼다), "더 풀기"는 같은 고정으로 그 풀이를 잇고, "고정 풀기"는 나머지 고정(또는 고정 없음)으로 다시 푼다. 고정하려는 사이에 풀이가 바뀌었으면(다른 창에서 다시 풀었거나 더 풀었다) "풀이가 그사이 바뀌었습니다"라고 거절하고 아무것도 바꾸지 않으니, 지금 풀이를 보고 다시 고정한다. 한쪽 결정이 전부 고정되고 다른 쪽은 어디도 고정되지 않았으면 요약에 다른 쪽의 정확한 최적 대응 값이 나온다 — 착취 전략이라 상대가 바뀌면 손해일 수 있다. 고정 빈도는 "상대의 관측 성향"으로 채울 수도 있다: 연구실을 연 게임(또는 넣은 게임 id)의 좌석을 "좌석 보기"로 보거나 "다른 게임 목록"(복기 라이브러리의 게임)에서 다른 게임을 골라, 상대 좌석을 20개까지 고른다(게임을 바꿔도 고른 좌석은 남고 "빼기"로 뺀다; 같은 이름이라도 게임이 다르면 다른 좌석이다). "성향 읽기"를 누르면 그 좌석들의 끝난 핸드의 공개 행동(체크·벳·콜·레이즈·폴드)만 세어 스트리트와 상황(첫 행동·체크를 받음·베팅을 마주함), 헤즈업·전체로 나눈 표(표본과 95% 구간)를 보인다. 카드·쇼다운·다른 좌석의 패는 공개 여부와 무관하게 세지 않고, 표에는 셈과 복기에 보이는 좌석 이름만 나온다. 내 좌석은 고를 수 없고, 게임이 도는 동안에는 그 게임을 세지 않는다(멈추거나 끝낸 뒤 읽는다). 표본이 20보다 적은 칸으로는 채우지 않으며, 채운 값은 입력일 뿐이라 고친 뒤 고정해도 된다. 고른 좌석을 바꾸면 그 전에 읽은 표는 지워진다(표는 읽을 때 고른 좌석들의 것이다). 아무것도 쓰지 않고(차트 노출 기록만 다른 풀이와 같다), 측정 실행이 열려 있으면 `GRID_LOCKED`다. 거절 이유: `lock-bot`(봇 공략 풀이)·`lock-spot`(플랍·토너먼트)·`locks`(형식·합)·`lock-blocking`(두 레인지가 서로 거의 다 막힘)·`lock-unreached`(그 노드에 오는 패가 없음)·`LAB_STALE` `lock-basis`·`LAB_TOO_LARGE` `locks`(고정한 전략의 숫자 65,536개 초과 — 한 요청의 고정이 64개를 넘으면 라우트가 요청 형식으로 `USAGE` 거절한다)·`tendency`·`tendency-seat`·`tendency-running`·`LAB_TOO_LARGE` `tendency-size`(고른 게임의 기록이 한 번에 읽을 수 있는 양을 넘음). 새 화면은 `presets`에 `tendency: true`를 싣는 학습 서비스에서만 성향 칸을 보이고, `locks: 1`을 싣는 서비스에서만 고정 칸을 보인다 — 옛 서비스가 떠 있으면 `study:stop` 뒤 다시 연다.

**연구실의 토너먼트 스팟(API)**: 프리셋 스팟 요청(`POST /api/lab/spot`)은 턴·리버의 시작 깊이 `depth`(5·10·20·40·60·100·150·200BB — 핸드를 시작할 때의 스택이다; 앞 스트리트에서 스택을 다 쓰는 조합은 `depth`로 거절), BB 앤티 `ante: "bb"`, ICM `icm: { stacks, payouts }`(핸드를 시작할 때 모든 좌석의 스택 — 좌석마다 2,000BB 이하 — 과 `sng-50-30-20`·`mtt-ft-9`·만분율 목록의 상금 구조, 3~9석)를 받는다. 화면은 새 학습 서비스(`labViews: 1`)에서만 스팟 풀이 탭의 "토너먼트($EV)"로 이것을 고른다(깊이·좌석마다의 스택·상금 구조·앤티; 플랍은 자기 시작 스택을 깊이로 쓰고, 칩 EV를 고르면 이 칸들은 꺼져 보내지 않는다). 거절은 이유를 싣는다(`icm-stacks`·`icm-payouts`·`icm-chip`(승자 독식은 칩 게임과 같다)·`icm-flat`(팟이 한 사람에게 거의 아무 값도 없다)·`depth`). ICM 스팟의 값은 상금 등가 BB(상금 풀 대비 칩으로 바꾼 ICM 지분의 변화)이고, 칩 스팟은 전과 바이트까지 같다. ICM 풀이는 반복이 칩보다 느리고(배치 계산을 쓰지 않는다), 그래서 ICM 플랍 예상의 반복 시간(`perIterationMs`)은 같은 칸·스레드를 JS 커널로 푸는 칩 어림(반올림한 값)의 2배로 낸 더 거친 어림이다. 기준 컴퓨터(5스레드)에서 잰 반복 시간은 플랍(최소·가벼운 트리 20BB)이 WebAssembly로 푼 칩의 약 4배, 턴·리버(가벼운·표준 트리)가 약 1.3~1.6배(둘 다 JS)였고, ICM 플랍의 어림은 잰 시간보다 약 1.5~1.7배 길었다. 수렴 표시는 두 사람의 이득을 각자에게 팟이 갖는 값으로 나눈 몫의 평균으로 판단하고, 상태에 각자의 몫(`icm`)을 함께 싣는다. 앤티·100BB 아닌 깊이의 칩 스팟 트레이너 문제는 채점만 하고 기록 파일·추세에 넣지 않는다(문제에 `questionId`가 없다). ICM 스팟의 문제도 `deal`에 `apart: true`가 없으면 그렇다 — 새 연구실 화면은 그것을 붙여 묻고, 그 답은 아래 `lab-trainer-flop-icm.json`에 따로 남는다. 측정 실행이 열려 있으면 다른 스팟처럼 `GRID_LOCKED`다.

**연구실의 3인 스팟**: 오픈에 한 사람이 콜하고 BB도 콜한 세 사람의 플랍·턴·리버를 푼다(#521). "스팟 풀이" 탭에서 "팟에 남은 사람"을 3명으로 바꾸고 상황·스트리트·벳 크기 설정·시작 스택을 고른 뒤 "스팟 만들기"를 누르면 드는 메모리와 시간이 먼저 나오고, "풀기"를 눌러야 시작한다. 풀이가 돌거나 끝나면 세 사람의 이득 표가, 끝나거나 멈추면 노드마다 행동하는 사람의 전략과 세 자리의 레인지가 나온다. "레인지 편집"은 세 자리를 모두 고칠 수 있다. 화면이 받지 않는 시작 스택과 벳 크기 설정은 "(받지 않음)"으로 꺼져 있고 이유가 아래에 나오며, 스트리트나 벳 크기 설정을 바꿔 고른 것이 그렇게 되면 다른 값으로 옮기고 그렇다고 알린다. **코드를 갱신한 뒤 3명을 고르는 칸이 보이지 않으면 떠 있는 학습 서비스가 옛것이다**: `study:stop` 뒤 다시 연다.

API로는 `POST /api/lab/spot`에 `players: 3`을 준다. 요청은 인원·오픈 자리·콜 자리·스트리트·트리(`small`·`medium`·`large`)·시작 스택을, 턴·리버면 플랍의 줄거리(`flopLine`)를, 리버면 턴의 줄거리(`turnLine`)도 말해야 한다. 보드는 말하지 않으면 무작위이고 앤티·ICM은 선택이다. 고를 수 있는 값은 `GET /api/lab/presets`의 `threeway`에 있다.

다 풀리지는 않는다. 트리의 크기로는 플랍은 10BB까지의 `small`·`medium`과 20BB 가운데 BB 앤티가 있는 경우까지(토너먼트는 BB의 스택에 따라 받지 않는 것도 있다), 턴의 `large`는 20BB까지와 플랍의 벳으로 남은 스택이 그만큼 줄어든 40·60·100BB까지다(세 사람의 남은 스택 가운데 작은 두 개가 다르면 아래 사이드팟의 크기를 먼저 보고, 차이가 1BB 이하이면 이 크기로 근사할 수 있다. 칩의 20BB 앤티 플랍은 모두 이 근사다). 트리가 그보다 크면 스팟을 만들지 않고 `threeway-tree`(핸드가 끝나는 자리의 수와 그 상한)로 거절하며, 스레드 수나 메모리 몫으로 풀리지 않는다. 그 안에서도 레인지가 너무 넓거나 시한 안에 끝나지 않을 것으로 어림하면 스팟은 만들되 풀이를 `threeway-time`으로 거절한다: 예를 들어 6인 테이블의 보드 Ks 9d 4c 7h, 시작 스택 100BB에서 버튼이 오픈하고 스몰 블라인드가 콜한 팟의 플랍을 모두 체크한(`flopLine: "xx"`) `medium` 턴은 스레드 다섯 개로 칩이면 약 2분, ICM이면 약 4분으로 어림하지만, 칩은 스레드가 하나뿐이면, ICM은 셋 이하면 5분을 넘어 거절된다(레인지가 더 좁은 자리이거나 플랍의 벳으로 남은 스택이 준 턴이면 그래도 받는 것이 있다). 플랍도 그렇다: 같은 테이블의 Ks 9d 4c에서 CO가 오픈하고 버튼이 콜한 10BB `small` 플랍은 스레드 다섯 개로 칩이면 약 16분이라 받지만, ICM이면 약 41분으로 어림해 30분을 넘으므로 거절된다. 보드가 다르면 레인지에 남는 손패 수가 달라 어림도 조금 다르다. 메모리가 모자라면 `memory`다. 보드에 따라 어림보다 오래 걸릴 수 있다(짝이 많은 보드의 ICM 턴이 그렇다). 그러면 시한에 멈추고 그때까지의 이득을 보인다. 시한은 플랍 30분·턴과 리버 5분이고, 멈춘 풀이를 이어 풀면 다시 그만큼이다.

그 store에 게임 락(`loop.lock.d`)이 있는 동안에는 3인 플랍을 시작하거나 이어 풀지 않는다(`threeway-game`; 이미 도는 플랍은 한 스레드로 계속하고, 게임이 시작되기 전에 받아들인 시작·이어 풀기도 그렇다). 앱이 비정상으로 끝나 락만 남았을 때도 그렇다 — 다음 게임이 락을 치우면 다시 된다. 턴·리버는 그동안에도 받지만 한 스레드로 풀어, 큰 턴은 목표에 닿기 전에 5분에서 멈출 수 있다.

결과는 세 사람 각자가 혼자 전략을 바꿔 더 얻을 수 있는 값(`gains`)과 그것을 그 사람에게 팟이 갖는 값으로 나눈 몫(`gainShares`; 칩이면 팟, ICM이면 팟을 땄을 때와 못 땄을 때의 상금 차)으로 판단하며 헤즈업의 착취 가능성과 다른 지표다. 3인 풀이는 수렴이 보장되지 않고, 수렴했다고 나와도 여러 근사해 가운데 하나이며 정해 둔 벳 크기만 있는 단순화한 게임의 답이다. 세 사람의 남은 스택 가운데 작은 두 개가 서로 다르면 사이드팟까지 계산한다(스팟의 `spec.sidePot: "exact"`; 팟을 정확히 나눈다는 뜻이지 답이 정확하다는 뜻이 아니다). 사이드팟이 있는 트리는 받는 크기가 따로 있다(`presets().threeway.takes.sidePots`). 그 크기를 넘으면, 차이가 1BB 이하이고 사이드팟 없는 트리는 받는 크기일 때만 가장 작은 스택까지만 거는 게임으로 근사해 풀고 상태에 `approximate.sidePot: true`를 싣는다(그 밖에는 `false`다). 상금(ICM)으로 푸는 근사에서는 나머지 두 사람에게 차이만큼의 칩이 늘 남아, 그 둘이 탈락하는 경우가 상금 계산에 들어가지 않는다. 둘 다 안 되면 `threeway-tree`(사이드팟이 있는 트리면 `sidePots: 1`도 싣는다)나 `threeway-time`으로 거절한다. 업데이트한 뒤에는 3인 풀이를 쓰기 전에 학습 서비스를 다시 시작하고(떠 있던 서비스의 어림과 새 풀이 자식의 어림이 달라 풀이가 `LAB_FAILED`로 시작하지 못할 수 있다) 열어 둔 연구실 탭을 새로 고친다: 옛 화면은 사이드팟까지 계산한 스팟도 가장 작은 스택까지만 거는 게임이라고 적는다. 측정 실행이 열려 있는 동안에는 턴·리버도 플랍처럼 상태·오류까지 `GRID_LOCKED`이고, 중단은 되지만 그 답도 `GRID_LOCKED`다. 트레이너·내 핸드·봇 공략·토너먼트 분석에는 쓰지 않으며, 세 자리의 차트 칸을 보았다는 열람 기록 말고는 아무것도 쓰지 않는다.

연구실이 store에 쓰는 파일은 차트 노출 기록 둘(`<store>/.training/grid-exposure-log.json`·`grid-exposures.json`), 아래 토너먼트 분석의 기록, 트레이너 답 기록 `<store>/.training/lab-trainer.json`·`<store>/.training/lab-trainer-flop-icm.json`이다(트레이너 기록 둘은 점수·목표·복습·학습 효과 평가·플레이 리포트와 별개의 집계, 2,000행·2 MiB 상한에서 오래된 행부터 지움). 다른 학습 파일처럼 사람이 고치지 않는다. 손상된 트레이너 기록은 다음 답이 `lab-trainer.corrupt-<시각>.json`으로 바이트 그대로 옮겨 두고 새로 시작한다 — 옮겨 둔 파일은 읽지 않으니 확인 뒤 지워도 된다. 더 새 형식(`schemaVersion` 2 이상)이나 4 MiB를 넘는 파일은 읽지도 덮어쓰지도 않는다(추세에 "읽을 수 없음", 답에는 "기록하지 못했습니다"). 이전 앱으로 되돌린 뒤의 새 형식 파일도 그대로 둔다. 답은 새 파일을 임시 이름에 다 쓴 뒤 이름 바꾸기로 제자리에 놓는다(첫 파일도 같다). 놓기 전에 임시 파일을 다시 읽어 쓴 그대로인지 확인한다. 이어 기록 파일을 다시 보고, 처음 읽은 것과 다르면(그 사이 다른 프로세스가 놓거나 고친 파일, 없던 자리에 생긴 파일) 덮어쓰지 않고 "기록하지 못했습니다"로 둔다. 그 뒤 상위 디렉터리와 임시 파일 이름을 한 번씩 더 보고 이름을 바꾼다. 다만 그 확인들과 이름 바꾸기 사이의 아주 짧은 틈(시계가 거친 파일 시스템에서는 확인과 같은 시계 눈금 안에 같은 길이로 제자리에서 고친 것도, 수정 시각과 변경 시각을 모두 그 전 값으로 되돌려 쓰는 도구가 이미 읽은 부분을 같은 길이로 제자리에서 고친 것도 여기에 든다), 그리고 놓은 뒤의 일은 막지 못하므로 이 파일을 백업에서 되돌릴 때는 학습 서비스를 멈춘 뒤(`study:stop`) 한다. 하드 링크로 이 파일의 두 번째 이름을 만들면(하드 링크 백업 등) 그 이름을 지울 때까지 읽지도 쓰지도 않는다. 중간에 끝난 프로세스가 남긴 `.lab-trainer.json.*.tmp`는 기록이 아니니 지워도 된다. 연구실 이전의 학습 서비스가 떠 있으면 기록 카드가 보이지 않고 답은 기록되지 않는다 — `study:stop` 뒤 다시 연다.

`lab-trainer-flop-icm.json`은 플랍 스팟과 토너먼트($EV) 프리셋 스팟의 답만 따로 담는다(토너먼트 스팟의 문제는 `deal`에 `apart: true`를 붙인 요청 — 새 화면 — 에만 `questionId`가 붙는다; 없으면 전처럼 채점만 한다. 같은 코드·같은 규칙: 형식·상한·손상 처리·이름 바꾸기·하드 링크 규칙이 위와 같고, 손상본은 `lab-trainer-flop-icm.corrupt-<시각>.json`이다). 이 답들은 `lab-trainer.json`의 추세와 견줄 수 없으므로 그 추세에 넣지 않는다. 기록 카드는 그 아래에 "플랍 스팟(칩 EV) 답"과 "토너먼트($EV) 스팟 답"을 따로 보인다(같은 기간·같은 제외 규칙; 답이 남은 쪽만, 없으면 아무것도 적지 않는다). 토너먼트 쪽의 차이는 그 팟이 자신에게 갖는 상금 가치에 대한 비율이라 짧은 스택에서는 100%를 넘을 수 있다. 이 파일을 읽지 못하면 이유를 적는다. 추세를 나눠 보이기 전의 학습 서비스가 떠 있으면 전처럼 답의 수만 적는다(학습 서비스를 다시 시작하면 보인다). 칩 EV의 턴·리버 스팟이라도 앤티가 있거나 시작 스택이 100BB가 아니면 지금처럼 채점만 하고 어느 파일에도 남기지 않는다. 이 파일은 새 학습 서비스만 만들고 쓴다 — 옛 서비스는 만들지도 읽지도 않으므로 이전 앱으로 되돌려도 그대로 남고, 지워도 다른 기록에 영향이 없다.

**올인 에퀴티 표**(푸시/폴드 솔버가 쓰는 표): 2인 표는 저장소에 있고, 3인 표(19.7 MB)는 저장소에 없어 필요할 때 한 번 만든다. `node tools/build-allin-tables.js --table 3 --part 1/8` … `--part 8/8`로 조각을 만든 뒤 `--table 3 --merge --parts 8`로 합친다. 끝난 조각은 다시 만들지 않는다(조각 도중에 끊기면 그 조각만 처음부터 다시 한다). 모든 코어를 쓰며 `--workers`로 줄인다. 합치기는 조각의 체크섬과 설정만 검사하고 완성된 파일의 해시는 대조하지 않는다 — 읽는 쪽이 파일을 `training/data/allin3-v1.sha256`과 대조해 다르면 거부한다. 기본 위치는 사용자 캐시(macOS `~/Library/Caches/ai-holdem/solver`, Windows `%LOCALAPPDATA%\ai-holdem\solver`, Linux는 절대 경로인 `$XDG_CACHE_HOME`이 있으면 그 아래, 없으면 `~/.cache/ai-holdem/solver`)이고, 조각은 그 안의 `parts/`, 합친 파일은 `allin3-v1.bin`이다. 모두 지워도 다시 만들 수 있다. `--table 3 --check`는 `--dir`을 무시하고 임시 폴더에서 표 전체를 처음부터 다시 만들어 고정 해시와 대조한다(오래 걸린다; `--parts n`으로 분할을 고른다).

**푸시/폴드 풀이기(칩 EV 또는 ICM, 2~9인)**: `training/pushfold/pf-solver.js`의 `createSolver(spec, source)`가 2인(정확 표)·3인(몬테카를로 표) 풀이를 만든다. 3인 풀이에는 3인 표 파일이 필요하다. 표가 없으면 풀이를 시작하지 않는다. 게임 정의(`pf-game.js`)는 2~9좌석을 다루고, `createSolver` 한 가지만 놓고 보면 2·3인만 푼다(4인 이상 스펙은 `PF_UNSUPPORTED`). 4~9인은 아래의 독립 좌석 풀이기가 푼다. 모든 시작 스택은 1,000BB 이하여야 한다(깊은 스택은 이득 계산의 부동소수 상쇄 오차를 키운다 — 칩 하나의 계산 오차는 1e-12 BB 아래이고, 칸마다 더해진 이득은 약 1e-10 BB 안에서 맞는다). 앤티를 낸 뒤 남는 라이브 스택이 블라인드보다 작은 좌석도 허용된다 — SB·BB가 블라인드로 스택을 다 걸면 강제 올인이고, 이미 덮인 베팅 앞의 좌석은 결정 없이 참가해 결정 노드가 생기지 않는다. 정산은 1/2520칩 단위의 정수로 하고 홀수 칩은 최대 9명까지 정확히 나뉜다. `spec.utility`에 `{ kind: 'icm', prizes: [...] }`를 주면 풀이기는 칩 대신 ICM 칩 환산 효용을 최대화한다(승자 독식 상금은 칩 경로와 바이트가 같고, 결과에는 `utility`를 넣은 입력에만 `utility`가 실린다). `icm-value.js`의 버블 팩터는 `status`(`ok`·`flat`·`no-contest`·`numerical-limit`)와 함께 돌려준다 — 수치 한계에서는 틀린 숫자 대신 `numerical-limit`이다. `spec.open = { seat, chips, openPct }`는 한 좌석이 2.0~3.0BB(`chips`, 블라인드를 포함한 총액)로 연 뒤의 **재숏**이다: 오픈 앞 좌석은 폴드, 뒤 좌석은 폴드·올인을 고르고 이어서 폴드·콜, 오픈한 좌석은 마지막에 콜·폴드(폴드해도 오픈 칩은 팟에 남는다)를 고른다. 이길 수 있는 콜 금액은 오픈 밑으로 내려가지 않는다. 오픈 레인지는 등급별 몫 169개이고 풀이기 옵션(`createSolver(spec, source, { opening })`)으로 받는다 — 오픈 스펙에는 필수, 없는 스펙에는 금지. `pf-open.js`의 `openFractions(2인표, openPct)`가 "무작위 상대 대비 에퀴티 상위 `openPct`%"(동률은 등급 번호, 경계 등급은 일부 콤보, 1e-9 콤보 아래 잔여는 반올림으로 보아 경계에 붙임)를 만들고, 풀이 결과 `open.fractions`가 실제로 푼 몫이다. 딜되는 칸의 최대 몫 대비 1e-12 미만인 칸은 거절한다. 오픈하는 결정 자체는 풀지 않는 조건이고 이득의 단위는 BB/(오픈한 핸드)다. 재숏이 없으면 B2a와 바이트가 같다. 재숏 뒤 다시 레이즈·림프콜은 없고 오픈 크기는 입력이다. `createSolver`는 팟 상한 `maxIn`도 거절한다(위와 같이 2·3인만 푼다). 4~9인(재숏 포함)은 `pf-indep.js`의 `createIndependentSolver(spec, model, options)`가 푼다. **독립 좌석 모델**: 좌석마다 등급을 서로 독립으로(가중치 = 콤보 수/1,326) 뽑고, 접은 좌석의 카드 제거는 무시하며, 쇼다운 결과만 기존 2인(정확)·3인(몬테카를로) 표에서 읽는다. 이 모델에서 최적 대응 이득을 **정확히** 계산하므로(무작위·표집 없음) 풀이는 결정론적이고 목표 이득(≤ 0.01BB) 인증은 "이 모델 안에서"의 값이다. 4인 이상이 동시에 올인한 팟은 모델에 없다: `spec.maxIn`(2 또는 3)이 팟에 남는 좌석 수를 막아, 그보다 많은 좌석이 남는 끝 상태는 게임에서 빠지고 해당 좌석은 접는다(결정이 하나뿐인 노드는 결정이 아니다). 결과에는 `cardModel: 'independent-seats'`와 모델 이름·가정(`model`)이 실린다. 모델 만들기는 `pf-model.js`: `buildIndependentModel({ pairTable, tripleTable })`(3인 행렬을 읽는 데 몇 초·약 250MB). 실제 덱과의 차이는 `pf-realdeck.js`의 `realDeckCheck(spec, result, options)`가 홀드아웃 추정(결정적 SHA-256 딜, 좌석별 표준오차)으로 **참고로만** 낸다. 로컬 인수 시험 `test/pushfold-indep-real.test.js`(`PF_ALLIN3_FILE` 필요, CI에서는 건너뜀)가 4~9인 대표 18칸을 풀어 칸마다 수렴·유한·목표 이하·예산(시간 600초·메모리 1.5GB) 안인지 본다. CI에는 3인 표가 없으므로 3인 경로는 표 없는 합성 source(`test/helpers/pushfold-fixtures.mjs`)와 작은 합성 표(`test/pushfold-source.test.js`)로 시험하고, 실제 표를 쓰는 인수 시험(`test/pushfold-real-table.test.js`)은 `PF_ALLIN3_FILE`이 없으면 건너뛴다. 로컬에서 표를 만든 뒤 `PF_ALLIN3_FILE=<표 경로>`로 고정 스펙 일곱(10BB 균등, 불균등 스택+BB 앤티, 15BB 균등+ICM 50/30/20, 짧은 스택+앤티, 재숏 셋: 버튼 오픈 칩·ICM, SB 오픈 불균등 스택 ICM)을 푼다. 헤즈업 경계 스택은 공개 HoldemResources 표와 몇 손패에서 `test/pushfold-public-chart.test.js`로 대조한다.

**연구실의 토너먼트 분석**(#545): 끝난 토너먼트에서 내 결정마다 칩·상금 손실을 계산한다. 연구실의 "내 토너먼트" 탭에서 토너먼트를 고르고 "분석 시작"을 누른다(복기의 핸드 화면에 있는 "이 토너먼트의 솔버 분석"도 이 탭을 연다). 값은 "결과 보기"를 누를 때만 읽고, 다른 탭으로 가거나 창을 가려 화면에서 걷힌 뒤에는 다시 눌러야 한다. 플랍·턴·리버의 값을 읽으면 그 결정의 기준표를 본 것으로 기록되기 때문이다. 결정에 있는 "내 핸드에서 보기"로 넘어가면 분석이 그 핸드의 거리마다 쓴 벳 크기 설정으로 푼다(그 뒤 폼에서 스트리트나 벳 크기를 바꾸면 폼을 따른다). "저장된 분석 합쳐 보기"는 기록이 있는 토너먼트를 모두 합쳐 센다(한 번에 200개, 64 MiB까지. 읽지 않은 것이 있으면 그 수를 보인다). 탭이 보이지 않으면 떠 있는 학습 서비스가 이전 버전이니 `study:stop` 뒤 다시 연다. 결정마다 `<store>/.training/solver/analysis/v1/<게임 id>.json`에 적으므로, 멈추거나("중단") 서비스가 끝나도 끝난 결정은 남고 다시 시작하면 이어진다(시한·메모리·실패로 값이 없는 결정은 다시 푼다). $EV 손실은 전체 상금을 테이블의 칩 전부로 본 상금 환산 BB이고, 요약에는 전체 상금의 몇 %인지도 적는다. 여러 순위에 상금이 있으면 남은 인원과 상금에 따라 같은 결정을 상금 기준으로 한 번 더 풀므로 그만큼 더 걸리고(만든 토너먼트로 재면 두 풀이의 합이 올인·폴드·턴·리버는 칩만 풀 때의 약 2~2.5배, 상금 풀이가 늘 JS인 플랍 여섯 개는 4.6~10.3배였다. 가장 오래 걸린 상금 플랍 하나는 438초였다), 둘 가운데 하나라도 풀리지 않으면 값이 없다. 앤티 핸드의 플랍·턴·리버는 앤티 없는 기준표의 레인지로 풀며 결과에 그렇게 적는다. 프리플랍은 모든 좌석이 5~25BB인 올인·폴드 결정만 푼다: 그 밖의 깊이는 값 없이 이유로만 센다(연구실의 "프리플랍" 탭은 15~100BB를 풀지만 그 풀이는 아직 분석에 잇지 않았다). 앤티가 없거나 BB의 100%로 정한 게임만 푸는 것도 같다(10~99%는 이유로만 센다). 학습 서비스는 요청 없이 10분이 지나면 끝난다(살아 있는 게임이 붙어 있으면 끝나지 않는다). 이때도 같다. 시작하면 다른 풀이의 자리를 쓰므로 둘을 함께 돌릴 수 없고, 게임 중에는 한 스레드로 돌아 오래 걸린다. 측정 실행(평가·재평가·일반화)을 열면 닫을 때까지 결과도 진행도 보이지 않는다. 풀던 결정은 끝까지 계산하고(플랍은 시한이 30분이다), 기록할 때도 열려 있으면 그 값을 버리고 분석이 멈춘다. 바로 멈추려면 "중단"을 누른다(측정 실행이 열려 있어도 멈추고, 멈췄다는 것은 닫힌 뒤에 보인다). 전 좌석이 5~25BB인 3인 이상의 올인·폴드 결정은 3인 올인 표가 있어야 풀린다(없으면 `table-missing`으로 센다. 만드는 법은 위 "올인 에퀴티 표"이고, 만든 뒤 다시 시작하면 그 결정들이 풀린다. 풀어 둔 값은 표가 없어져도 남는다). 기록 파일은 언제든 지워도 된다. 지우면 처음부터 다시 푼다. 손상된 분석 기록은 사본을 남기지 않고 다음 시작이 새로 쓴다. 상금을 셈하기 전 버전이 쓴 기록은 값을 보이지 않으며, 분석을 시작하면 새로 푼다. 되돌리려면 학습 서비스를 멈춘 뒤 되돌리고 다시 연다. 되돌린 서비스는 새 기록을 "더 새 버전의 기록"으로 보이고 고쳐 쓰지 않는다(그 버전으로 다시 분석하려면 그 파일을 옮기거나 지운다). 도는 서비스 아래에서 파일만 되돌리지 않는다: 새로 뜨는 풀이가 옛 코드라 플랍·턴·리버의 결정은 상금 구조와 관계없이 값을 얻지 못하고(다 풀린 것도 실패로 남고, 시한에 걸린 것은 시한으로 남는다), 올인·폴드 결정도 상금으로 한 번 더 푸는 것은 그렇게 될 수 있다.

분석이 쓰는 메모리: 올인·폴드 결정은 학습 서비스 프로세스 안의 스레드에서 푼다. 만든 토너먼트로 게임마다 한 번씩 잰 프로세스 전체의 최대 RSS는 802~1,071 MiB였다(일곱 게임이고, 여섯은 다른 시험 프로세스 하나가 함께 도는 동안 쟀다). 첫 올인·폴드 풀이 전에는 111~179 MiB이고, 그 뒤로는 풀이 사이에도 그리로 돌아가지 않고 685~987 MiB에 머물렀다. 새는 것은 아니다(#591): macOS에서 `vmmap`으로 보니 남은 것은 끝난 스레드가 풀어 놓은 메모리를 메모리 할당기가 빈 영역으로 붙들고 있는 것이었고, 언제 운영체제에 돌려주는지는 할당기가 정한다. 가장 큰 1,071 MiB는 3인 결정의 $EV 손실을 셈할 때 한 번 나왔다. 서비스가 대형 필드 ICM에 남길 메모리를 셈할 때 쓰는 1,056 MiB는 풀이 스레드 하나의 몫이지 프로세스 전체의 한도가 아니다. 플랍·턴·리버 풀이는 자식 프로세스가 따로 쓴다.

**연구실의 ICM 계산기·푸시/폴드 탭**: 학습실 연구실(`lab.html`)의 두 탭은 ICM 계산기(스택과 상금 구조 → 기대 상금 지분·버블 팩터)와 푸시/폴드 13×13 표(포지션·스택·앤티·칩 EV 또는 ICM)다. 풀이는 위 풀이기를 `training/pushfold/pf-lab-job.js`가 감싼 작업이고, 결과에는 모델 이름(정확 표·표본 표·독립 좌석)과 "이 모델에서 이득 ≤ 0.01BB"라는 인증(수렴했고 최대 이득이 0.01 이하일 때만)이 붙는다. 인증은 적어 둔 모델 안에서 계산한 값이며 GTO 정답이나 실력·수익의 증명이 아니다. 3인 이상 풀이에는 3인 올인 표가 필요하다 — 표는 `solverCacheDir()`에 있어야 하고 커밋된 SHA와 다르면 거절한다. 표가 없으면 3인 이상 풀이는 고를 수 없고 화면이 빠진 표와 만드는 명령을 알려 준다(헤즈업은 항상 풀 수 있다). 푸시/폴드 풀이는 학습 서비스 프로세스 안의 스레드 하나에서 돌고 한 번에 하나만 있다(포스트플랍 풀이와 합쳐서 하나 — 다른 쪽을 대신하려면 그 풀이 id를 `replace`로 대야 한다). 스레드의 힙 한도는 기계 메모리가 아니라 요청이 낼 수 있는 상한(좌석 수·표 크기에서 정한 값)의 2배이고, 상한을 넘는 요청은 시작하지 않고 이유를 보인다(`PFLAB_TOO_LARGE`). 스레드가 끝난 것이 확인되지 않으면 새 풀이를 받지 않고 이유를 보인다(`LAB_STUCK`). 트레이너의 복습 대기열은 페이지 안에만 있고 새로 고치면 사라진다(저장은 후속 이슈 #459). 푸시/폴드·ICM 은 아무것도 쓰지 않고 차트 노출도 기록하지 않는다 — 측정 실행이 열려 있으면 두 탭의 내용은 `GRID_LOCKED`로 막힌다.

**연구실의 미리 푼 라이브러리**(#577): "라이브러리" 탭에서 묶음(기본, 토너먼트(ICM) 20BB·40BB, 큰 트리, 기본을 플랍 95개로 늘리기)을 골라 "풀기"를 누르면 자주 나오는 헤즈업 플랍 상황을 대표 플랍마다 미리 푼다. 묶음마다 몇 시간이 걸린다(탭에 참고 장비에서 잰 어림이 보이고, 세 개를 푼 뒤에는 이 컴퓨터의 속도로 고쳐 말한다). `node tools/solver-library.js plan`은 같은 어림과 이 컴퓨터의 메모리 한도를 아무것도 풀지 않고 보인다. `node tools/solver-library.js status`는 폴더의 자리와 쓴 용량, 묶음마다 풀어 둔 수를 말한다. 폴더를 옮기는 방법은 없고, 지우면 다시 풀면 된다.
- **다른 컴퓨터로 옮기기**: `node tools/solver-library.js export <묶음 | all> <파일>.p8lx '/abs/store'`가 푼 것을 파일 하나로 쓰고, 받는 컴퓨터에서 `node tools/solver-library.js import <파일>`을 한다. 받는 컴퓨터의 프로그램이 담긴 항목을 모두 알아야 한다(버전이 같으면 언제나 그렇고, 모르는 항목이 하나라도 있으면 받지 않는다). 파일은 store와 라이브러리 폴더 밖에 `.p8lx`로 끝나는 새 이름으로만 쓴다. 내보내기는 풀이의 내용이 나가는 일이라 측정 실행이 열려 있으면 하지 않고, 담긴 기준표를 본 것으로 그 store에 기록한다. 가져온 것은 이 컴퓨터가 푼 것과 섞지 않고 탭의 "푼 곳"에서 골라 본다. 형식과 해시만 확인하므로 값은 준 사람을 믿는 것이다. `node tools/solver-library.js verify`가 항목이 온전한지, 가져온 항목 가운데 이 컴퓨터도 푼 것의 값이 같은지 말한다.
- **이미 푼 파일을 받았으면**: 몇 시간을 다시 풀지 않고 그 파일로 볼 수 있다. ① `node tools/solver-library.js verify <파일>`로 온전한지 보고 ② `node tools/solver-library.js import <파일>`로 가져온 뒤 ③ "라이브러리" 탭의 "푼 곳"에서 그 파일을 고른다(탭을 다시 열면 보인다. 떠 있는 학습 서비스가 이 기능보다 앞선 버전일 때만 한 번 다시 시작한다). 파일은 폴더의 `v1/imports/`에 받은 그대로 남는다(폴더를 지울 수도 있으면 원본을 따로 둔다). 한도(20GB)에는 함께 세지만 프로그램이 지우지는 않으니, 필요 없어지면 그 폴더에서 직접 지운다. 같은 묶음을 나중에 이 컴퓨터로 풀면 따로 쌓이며, `verify`가 둘의 값이 같은지 말한다.
- **언제나 비킨다**: 연구실에서 다른 것을 풀거나 게임을 하거나 측정 실행(평가·재평가·일반화)을 열면 풀던 항목을 버리고 기다렸다가 그 항목부터 다시 푼다. 시작할 때 연구실에 풀이가 열려 있으면 그것을 닫을지 먼저 묻는다. 실패한 턴·리버 풀이가 남아 있으면 묻지 않고 그것이 물러날 때까지(쓰지 않은 지 15분) 기다린다. 창을 닫아도 계속 푼다. 컴퓨터가 잠들면 멈추고, 학습 서비스가 꺼지면 끝난다: 다시 열어도 스스로 잇지 않으니 "이어서 풀기"를 누른다. 있는 항목은 다시 풀지 않는다.
- **게임을 오래 하면**: 배치가 마지막으로 풀던 때(아직 풀지 못했으면 시작한 때)부터 4시간이 지나도록 게임을 기다리면 배치는 학습 서비스를 더 붙들지 않는다: 그 뒤로는 배치가 없을 때와 같다(등록된 게임 루프가 살아 있거나 연구실의 다른 풀이가 도는 동안은 켜져 있고, 그런 것도 요청도 없으면 10분 뒤 끝난다). 비정상으로 끝난 게임의 락(`loop.lock.d`)이 남아 있어도 게임 중으로 보고 기다린다.
- **앱을 업데이트하면**: 서비스가 뜬 뒤 프로그램 파일이 바뀌면 배치는 멈추고 새로 시작하지도 않는다. 학습 서비스를 다시 시작한 뒤 이어서 푼다.
- **메모리가 모자라면**: 이 컴퓨터의 한도(물리 메모리의 40%, 최대 16GB)에 들지 않는 구성은 건너뛰고 필요한 양과 한도를 보인다.
- **리포트**: 구성을 고르고 "리포트 보기"를 누른다. 그 구성의 플랍 25개가 다 풀렸을 때부터 나오고, 49개·95개가 차면 그것으로 낸다. "스택 깊이별로 견주기"는 같은 상황의 다른 깊이와 같은 플랍 묶음으로 나란히 놓고, 깊이마다 푼 정확도를 함께 적는다. 플랍을 누르면 그 플랍의 결정마다 전략을 보고, "이 플랍을 스팟 풀이에서 열기"로 같은 스팟을 만든다. 리포트와 플랍을 보면 그 레인지의 기준표를 본 것으로 기록된다. 그래서 다른 탭으로 가거나 창을 가려 걷힌 뒤에는 스스로 다시 읽지 않는다.
- **플랍의 값**: 플랍을 고르면 나오는 값과 리포트의 값에는 어림한 것이 섞일 수 있다. 레인지가 거의 쓰지 않는 행동에는 푼 항목에 값이 없어서, 그 몫만큼 틀릴 수 있는 폭(±)을 값 옆에 적는다(표에는 `*`). 폭이 시작 팟의 3%를 넘으면 값을 내지 않는다(플랍 하나와 구성 전체의 값에는 폭과 이유를, 깊이 비교에는 폭을 적고, '플랍마다' 표에는 `—` 만 있다). 이미 푼 항목을 다시 풀 필요는 없다. 학습 서비스가 이 변경보다 앞선 버전이면 전처럼 보이므로 다시 시작한다.
- **읽을 때 주의**: 대표 플랍으로 낸 어림이고, 오차는 모든 플랍을 풀어 본 작은 게임 둘의 베팅 빈도와 먼저 행동하는 쪽의 값에서만 쟀다. 값은 추정 레인지와 정해 둔 벳 크기만 있는 단순화한 게임의 근사이며 GTO 정답·실력·수익의 증명이 아니다.
- **파일**: 사용자 캐시 폴더의 `ai-holdem/solver/library/`에 최대 20GB까지 두고(넘으면 이 컴퓨터가 푼 것 가운데 만든 지 오래된 것부터 지운다) 게임 store에는 쓰지 않는다. 지워도 된다: 이 컴퓨터가 푼 것은 다시 풀면 같은 파일이 되고, 가져온 것은 원본을 다시 가져와야 한다. 자리를 옮기는 설정은 없다. 읽을 때의 확인은 잘림·손상·다른 스팟·끝나지 않은 풀이를 가리지만, 손으로 지어낸 수는 가리지 못한다.
- **탭이 보이지 않으면** 떠 있는 학습 서비스가 이전 버전이니 `study:stop` 뒤 다시 연다. store와 라이브러리 폴더(`status`가 말하는 자리) 가운데 하나가 다른 것 안에 있거나, 계정의 홈 폴더를 알 수 없어도 탭이 없다.

**연구실의 프리플랍 탭**(#498): "프리플랍" 탭에서 인원(2~9인), 좌석별 스택(좌석마다 15~100BB, 좌석마다 달라도 된다 — 같게 하려면 "모두 첫 자리와 같은 스택으로"), BB 앤티(없음 또는 BB의 10~100%)를 정하고 "풀기"를 누른다. 가치 기준은 칩 EV(승자 독식도 같다) 또는 상금 구조의 ICM이다. 상금 구조는 프리셋 가운데 그 인원에 맞는 것만 고를 수 있고(인원을 줄여 맞지 않게 되면 칩 EV로 돌아간다), 만분율 목록을 직접 넣을 수도 있다. ICM의 값은 기대 상금 가치의 변화를 칩으로 환산한 상금 등가 BB이고 블라인드를 낸 자리의 폴드도 +일 수 있다. 끝마다 순위별로 정산한 스택에 ICM을 매기며(`icm-outcome-v1`), 플랍 끝은 팟 전체를 실현 몫의 확률로 한 좌석에 주고 남은 스택은 그대로 두므로 플랍 뒤에 남은 칩이 걸리는 위험이 빠져 플랍까지 가는 선택을 대개 실제보다 좋게 본다 — 결과의 단순화 목록 첫 문장이 이를 말한다(정산 결과마다 상금 가치의 변화가 칩 변화에 비례하는 구조 — 2인, 2등부터 마지막 자리까지 같은 상금 — 는 그 비례를 말한다). 3인 플랍 끝의 실현 몫이 0보다 작은 드문 칸은 ICM에서만 0에서 잘라 다시 나누고, 그 칸의 도달 비율이 단순화 목록에 나온다. 모든 자리의 상금이 같은 구조는 풀 것이 없어 "모든 자리의 상금이 같아 풀 것이 없습니다."로 거절한다. 이 변경 이전의 학습 서비스는 상금 구조를(그보다 앞선 서비스는 좌석마다 다른 스택도) "이 판은 아직 프리플랍 풀이가 받지 않습니다."로 거절하고 화면은 학습 서비스를 다시 띄우라고 답한다 — 다시 띄우면 받는다. 좌석마다 스택이 다르면 짧은 스택이 콜로 칩을 다 넣을 수 있고, 팟에 두 좌석 이상이 남고 그중 그런 좌석이 있는 채 베팅이 끝나면 남은 좌석도 더 걸지 않고 바로 쇼다운한다 — 예: 100·100·100·15BB(앤티 100%)에서 두 좌석이 30.36BB씩 넣은 뒤 15BB인 BB가 콜로 올인해 베팅이 끝나면, 두 좌석은 69.64BB씩 남긴 채 쇼다운한다. 이 단순화는 결과의 단순화 목록에 예와 함께 나온다. 결과 요약의 푼 설정은 좌석마다 다르면 자리마다 스택을 적는다(예: "스택 SB 20 · BB 15BB"). 풀이는 포스트플랍 풀이와 같은 풀이 자식에서 한 번에 하나만 돌고(다른 창에서 연 풀이가 돌고 있으면 그 풀이를 닫고 풀지 묻는다), 시한은 헤즈업 1분·3인 이상 8분이고 ICM은 그 두 배(2분·16분)다. 4인 이상 ICM의 가장 무거운 계산은 WebAssembly로 돈다. 쓸 수 없는 환경이면 JS로 풀며, 답은 같고 그만큼 느릴 뿐이다. ICM 6인도 칩 EV 6인처럼 단계마다 세 좌석까지 팟에 남긴다. 이전 판은 4벳부터 두 좌석까지만 남겼으므로(결과의 단순화 목록이 그렇게 말한다) 그 판이 남긴 6인 ICM 결과는 쓰지 않고 다시 푼다. 3인 이상은 위의 3인 올인 표가 있어야 한다. 메모리 허용량(추정의 1.7배)이 학습 서비스의 한도(물리 메모리의 40%, 최대 16 GB)를 넘는 판은 시작하지 않고 필요량과 한도를 보인다(거절 문구는 이 허용량을 "필요", 한도를 "허용량"이라고 부른다) — 물리 메모리 4·6 GiB 장비에서는 이전 판이 받던 큰 판 일부를 이제 거절한다(한 스레드로 계산한 표본 격자에서 본 예: 6 GiB 에서 9인 50BB 이상, 4 GiB 에서 6인 70BB 이상·8인 40BB 이상·9인 20~40BB — 4 GiB 의 9인 50BB 이상은 이전 판도 거절했고, 이전 판이 거절하던 3인은 이제 받는다; 8 GiB 이상은 표본에서 그대로. 이 예는 칩 EV다 — ICM 3인은 순위 확률의 표만큼 더 들어 같은 판도 더 거절한다: 3인 100BB 앤티 100%의 허용량이 칩 1.64 GB, ICM 2.82 GB라 4 GiB(한도 1.72 GB)에서는 ICM 3인을 받지 않는다. ICM 4인 이상은 준비할 때만 읽는 약 290 MB를 풀이 스레드가 뜨기 전에 운영체제에 돌려준다(#581). 9인의 깊은 판은 그래도 칩보다 크지만(100BB 앤티 100%의 한 스레드 허용량이 ICM 3.10 GB, 칩 2.81 GB) 8 GiB(한도 3.44 GB)에서 받는다. 정확한 경계는 스택·앤티·인원·가치 기준에 따라 다르니 거절 문구의 필요량과 한도를 본다). 도는 동안에는 단계·반복·경과만 보이고 값은 끝난 뒤에 나온다. 멈추거나 시한을 넘긴 풀이의 값은 보이지 않는다. 결과는 요약(좌석별 EV와 이 모델 안 최적 대응 이득 — ICM이면 상금 등가 BB, 2인이면 착취 가능성, 이 풀이의 단순화 목록 — ICM의 결과 모형, 행동을 줄인 트리, 보정 전 EQR 표, 3인 이상의 근사)과 결정 자리의 13×13 격자이고, "이 행동 뒤"로 다음 결정 자리로 내려간다. 격자 위에는 "이 자리의 평균 손실"이 나온다: 이 결정 하나만 패마다 가장 나은 행동으로 바꾸고 나머지는 풀이대로 둘 때, 이 자리에 온 핸드 하나가 더 얻는 값이다. 좌석별 이득은 나눠 받은 핸드 하나당 값이라, 드물게 이르는 자리는 빈도가 거칠어도 그 이득에 거의 나타나지 않는다. 보이는 손실이 0.050BB(ICM이면 상금 등가 BB) 이상이면 "이 자리의 빈도는 거칩니다.", 이를 확률이 100만분의 1보다 작으면 "거의 이르지 않는 자리입니다"가 붙는다(이를 확률이 0이라 평균을 낼 수 없는 자리에는 이 말만 나온다). 이 수를 내기 전의 학습 서비스가 푼 결과와 그때 캐시에 남은 결과에는 이 줄이 없다(다시 풀지 않는다). 이 EQR 표(v1)는 보정 전이라 블라인드가 콜하는 레인지가 실제보다 크게 넓게 나올 수 있다. 잰 것은 둘이다(모두 칩 EV): BB 앤티 100%인 판의 레이즈가 있던 헤즈업 플랍 33개 상황에서 연구실의 플랍 풀이와 견주면 콜한 쪽의 팟 몫을 평균 5~7%p 크게 보았고, 6인·앤티 없는 판(20·40·60·100BB)을 이 표로 풀면 버튼 오픈 뒤 SB가 접었을 때 BB가 모든 손패의 84~88%를 콜했다(휴리스틱 기준표는 100BB에서 39%). 끝난 결과는 사용자 캐시(위 올인 표와 같은 폴더의 `preflop/v1/`, 최근 24개)에 남아 같은 설정은 다시 풀지 않고, 4인 이상 판이 풀 때마다 올인 표에서 다시 구하던 중간값(분해 인자)도 `preflop/factors/v1/`(최대 6개, 하나에 33 MB 이하)에 남아 두 번째 풀이부터 시작이 빨라진다. 자리마다의 평균 손실은 결과와 따로 `preflop/node-loss/v1/`(최근 24개, 하나에 수백 KB 이하)에 남는다. 이 파일만 지우거나 망가지면, 학습 서비스가 그 결과를 다음에 디스크에서 읽을 때부터 그 수만 보이지 않고 결과는 그대로다. 학습 서비스를 다시 띄워도 그대로 읽는다(트리 규칙이 바뀐 판의 서비스는 이전 판이 남긴 결과를 쓰지 않고 다시 푼다 — 남은 파일은 24개 정리에서 밀려난다). 폴더째 지워도 되고(다음에 다시 푼다), store에는 아무것도 쓰지 않는다. 게임이 돌고 있으면(store의 게임 루프 락) 한 스레드로 푼다 — 풀이를 시작한 뒤에 게임이 시작되면 학습 서비스가 알아챈 뒤(2초 주기) 풀이 자식의 다음 계산 요청부터 한 스레드이고, 그 사이 여러 스레드로 도는 시간은 길어야 그 풀이의 시한이나 반복 상한까지다. 프리플랍 탭은 점수·목표·복습·학습 효과 평가·플레이 리포트·차트 노출 기록·트레이너 기록에 아무것도 넣지 않고, 측정 실행이 열려 있으면 내용이 `GRID_LOCKED`로 막힌다. 학습 서비스가 프리플랍 탭이 생기기 전 판으로 떠 있으면 탭이 보이지 않는다(서비스가 프리셋에 프리플랍을 알리지 않는다) — 학습 서비스를 다시 띄우면 나온다. 그런 서비스가 새 파일의 풀이 자식을 띄워도 포스트플랍 풀이는 그대로 돈다(중계가 디스크의 값이 아니라 그 서비스의 프로토콜 값을 자식에게 전하고, 값이 다르면 자식이 곧바로 끝나 그 풀이만 실패한다). 앱을 좌석마다 다른 스택을 받는 판으로 바꾼 뒤 이전 판의 학습 서비스가 떠 있으면, 같은 스택이라도 캐시에 없는 새 프리플랍 풀이는 시작된 뒤 준비 중에 실패한다(값은 나오지 않는다; 좌석마다 다른 스택은 "학습 서비스를 다시 띄운 뒤 푸세요"라고 거절한다). 학습 서비스를 다시 띄운 뒤 푼다. 좌석마다 다른 스택을 받는 판에서 이전 판으로 되돌릴 때도 위 규칙대로 학습 서비스를 먼저 내리고(`node tools/study-service.js stop '/absolute/store'`), 되돌린 뒤 다시 열고 학습실 페이지를 새로 연다 — 떠 있는 새 서비스가 쥔 좌석별 결과를 이전 화면이 받으면 스택을 "모든 좌석 같음"으로 잘못 보이고, 단순화는 설명 문장 없이 `tree-v2`라는 이름으로만 보인다. 상금 구조(ICM)를 받는 판에서 되돌릴 때도 같은 순서다 — 떠 있는 새 서비스가 쥔 ICM 결과를 이전 화면이 받으면 상금 등가 BB 값을 칩 EV의 BB로 잘못 보인다. ICM 6인의 상한이 바뀐 판(#583)을 앞뒤로 오갈 때도 같다: 앱의 파일만 바뀌고 학습 서비스가 그대로 떠 있으면, 캐시에 없는 ICM 6인 풀이는 시작된 뒤 준비 중에 실패한다(값은 나오지 않는다; 칩 EV와 다른 인원은 그대로 풀린다). 새 판으로 바꾼 뒤에는 학습 서비스를 다시 띄우고, 되돌릴 때는 먼저 내린다. ICM 4인 이상의 메모리 추정을 줄인 판(#581)에서 되돌릴 때도 먼저 내린다: 새 서비스가 떠 있는 채 파일을 바꾸면, 바꾸는 도중에 시작했거나 허용량을 계산하는 스레드가 답 없이 끝나 서비스가 제 코드로 계산한 작은 ICM 판은 메모리 부족(`LAB_TOO_LARGE`)으로 거절될 수 있다(값은 나오지 않는다; 다 바꾼 뒤 학습 서비스를 다시 띄우고 푼다). 반대로 이전 판의 학습 서비스 위에서 새 화면으로 상금 구조를 풀면 "상금 구조의 ICM은 아직 풀지 않습니다 — 지금 떠 있는 학습 서비스가 이전 판입니다. 학습 서비스를 다시 띄운 뒤 푸세요."로 거절한다.

**프리플랍 풀이의 레인지로 플랍부터 풀기**(#498): 프리플랍 탭에서 끝난 풀이(칩 EV, 목표 이득에 닿은 것)의 행동을 따라가 두 좌석이 플랍에 가는 자리에 오면 "이 레인지로 플랍부터 풀기"가 나온다. 누르면 "스팟 풀이" 탭의 폼이 그 판의 것이 되어 스트리트·보드·이전 라인·벳 크기만 고른다("기준표 레인지로 돌아가기"로 되돌린다). 2인 테이블에서 플레이한 핸드는 "내 핸드" 탭의 아래 목록에서 같은 방식으로 푼다. 앤티가 있어도 된다. 그 핸드의 스택과 앤티로 푼 결과가 아직 없으면 "이 판부터 풀기"가 프리플랍 탭에서 그 판을 풀고(2인은 1분 안), 끝나면 "내 핸드로 돌아가기"로 같은 결정을 다시 연다. 두 스택이 15~100BB이고(큰 쪽만 넘으면 100BB로 낮춰 풀고 그렇게 적는다), 앤티가 없거나 BB의 10~100%이고, 프리플랍 크기가 푼 트리의 크기와 비슷하고, 올인이 없던 핸드만 받는다. 이 스팟들은 차트 열람도 트레이너 답도 기록하지 않는다. 버튼이나 목록이 보이지 않으면 떠 있는 학습 서비스가 이전 버전이니 `study:stop` 뒤 다시 연다.

`study-service` helper는 pid·startTime·store identity·인증 응답을 검증한다. 살아 있는 store loop 또는 인증된 학습 요청이 없으면 10분 유휴 후 정지한다. 연구실의 풀이나 토너먼트 분석이 도는 동안에는 학습실을 닫아도 유휴로 세지 않는다. 다만 마지막 요청(또는 게임)에서 2시간 20분이 지나면 도는 일이 있어도 10분 뒤 정지한다. 그때 끊긴 분석은 적은 데까지 남고, 다시 시작하면 이어진다. 미리 푼 라이브러리의 배치는 이 한도를 받지 않는다: 실제로 푸는 동안은 얼마나 걸리든 서비스가 떠 있고, 게임을 기다리는 것만 4시간까지 센다. 요청이 없는 포스트플랍·푸시/폴드 풀이를 15분 뒤 내리는 것은 그대로다. 죽은 서비스의 락을 회수하던 서비스 자식이 중간에 죽으면 락 디렉터리(`<store>/.training/study.lock.d/`)에 회수 이름(`pid.reclaim.<pid>.<hex>`)이 남는데, 다음 열기가 새 서비스 자식을 띄우고 그 자식이 회수자가 살아 있지 않은 이름만 치운다. 회수자 pid가 다른 프로세스에 재사용됐거나 Windows에서 다른 프로세스가 그 이름을 오래 쥐고 있었으면 자동으로 치워지지 않는다. 게임 루프(`loop.lock.d`)·게시(`publish.lock.d`) 등 같은 회수 이름을 쓰는 다른 락도 마찬가지로, 죽은 회수자의 pid를 다른 프로세스가 받으면 적어도 그 프로세스가 끝날 때까지 회수 이름만 남은 락 디렉터리가 치워지지 않아 막힐 수 있다. 살아 있는 락을 빼앗지는 않는다. 학습 서비스 열기·확인·정지(`node tools/study-service.js open`·`stop`, 또는 npm 스크립트)가 계속 `STUDY_DESCRIPTOR_CORRUPT`로 실패하는 경우도 있다. 죽은 서비스의 락을 회수한 서비스 자식이 정리 없이 끝나 그 자식의 락과 앞서 죽은 서비스의 기록(`<store>/.training/study-service.json`)이 어긋난 채 남았거나, 빈 락 디렉터리가 남은 경우다(해제·회수 도중 끝난 프로세스, 또는 Windows에서 해제가 다른 프로그램이 쥔 이름을 끝내 지우지 못함). 이런 경우는 모두 사람이 복구 도구 `tools/study-recovery-run.cjs`로 다음 순서에 따라 치운다. 열기가 `STUDY_LOCK_PERMISSION_DENIED`로 끝나면 이 목록이 아니다: store의 `.training` 폴더가 새 하위 폴더 만들기를 거부한 것(Windows는 그 폴더의 "하위 폴더 만들기" 거부 항목)이라 복구 도구로 풀리지 않으니, 권한을 되돌린 뒤 다시 연다. 전제가 하나 있다: 1부터 6까지의 정비 시간 동안 그 store를 쓰는 프로세스가 하나도 없음을 운영자가 보장해야 한다(그 store 경로에 걸친 마운트를 바꾸는 작업도 하지 않는다). 도구는 이것을 증명하지 않고 프로세스도 보지 않는다. 정비 중에 학습 서비스가 새로 뜨거나 보이지 않는 곳에서 돌고 있으면, 이 절차가 그 서비스의 파일을 지울 수 있다. 그래서 store를 이 컴퓨터의 프로세스만 쓸 때 이 절차를 쓴다. 컨테이너나 다른 컴퓨터(네트워크 공유)가 같은 store를 쓰면 쓰지 않는다. 아래 2의 목록 확인은 그 전제를 점검하는 도움이지 증명이 아니다. 목록은 store를 가리지 않는다(상대 경로 인자 때문에 어느 store의 프로세스인지 목록으로 가를 수 없다) — 다른 store의 앱·학습 서비스·게임 루프도 이 정비 동안 끈다(학습 서비스는 `node tools/study-service.js stop '/그/store'`). 그중 하나라도 계속 떠 있어야 하면 복구를 미룬다. 복구와 마지막 확인은 그 store를 평소 쓰는 계정과 권한 수준으로 한다(Windows에서는 관리자 권한으로 실행했는지 여부까지 평소와 같게 — 관리자 토큰으로 실행하면 `BUILTIN\Administrators` 소유 폴더도 소유자 검사를 통과한다. 권한 목록 조건은 같다). 정비 내내(아래 1의 정지 명령부터 마지막 열기 확인까지) 진단 변수 `AI_HOLDEM_PLATFORM_DIAGNOSTICS`는 비워 두거나 모든 store 밖을 가리키는 절대 경로로 둔다. 이 변수가 store 안(예: 락 디렉터리)을 가리키면 정지·열기 명령이 그 안에 진단 파일을 남겨, 락이 비지 않고 복구가 낯선 이름으로 멈춘다. 상대 경로는 명령을 실행하는 폴더마다 다른 곳을 가리킨다(복구 도구 자신은 진단 파일을 쓰지 않는다).

1. 그 store를 쓰는 앱(`npm run app:stop -- /absolute/store`), `npm run study`, 게임 루프를 모두 끈다. 상시 서버(LaunchAgent)는 `launchctl bootout gui/$(id -u)/com.ai-holdem.app`으로 내리고, 정비가 끝날 때까지 다시 올리지 않는다. 이 저장소의 도구를 띄우는 다른 것(예약 작업, 셸 스크립트, 다른 터미널에서 친 `npm run …`)도 모두 멈추고, 이미 친 명령은 끝날 때까지 기다린다.
2. 명령줄에 `study-service.js`, `app-service.js`, `game-loop.js` 중 하나라도 든 프로세스가 하나도 없고, 이 저장소에서 친 `npm` 프로세스(`npm run study` 같은 실행기 — 그 명령줄에는 도구 이름이 없다)도 없음을 확인한다. store 경로가 아니라 도구 이름으로 찾는 까닭이 있다. 학습 서비스 자식(`tools/study-service.js --serve <store> …`)은 앱이나 `npm run study`가 끝난 뒤에도 따로 살아 있을 수 있다. 막 떠서 아직 락을 잡지 않은 자식은 락 기록에도 서비스 기록에도 없다. 실행기는 store를 상대 경로로 받았을 수도 있다. 목록은 잘리지 않게 본다. macOS·Linux는 `ps -axww -o pid,command`를 쓴다. Windows는 PowerShell `Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.Name) $($_.CommandLine)" }`을 쓴다(표 형식은 명령줄을 자른다). 하나라도 있거나, 목록을 볼 수 없거나, 명령줄이 비어 보이는 node 프로세스(다른 사용자·관리자 권한 프로세스)가 있으면 여기서 멈춘다.
3. store의 절대 경로(`npm run study`에 주는 것과 같은 경로)를 셸 변수에 한 번 담는다: macOS·Linux는 `STORE='<store>'`(경로 안의 작은따옴표는 `'\''`로), PowerShell은 `$store = '<store>'`(경로 안의 작은따옴표는 `''`로 — PowerShell은 둥근 작은따옴표 `‘` `’` `‚` `‛`도 작은따옴표로 읽으니 그것도 둘로 쓴다. Windows PowerShell 5.1은 공백이 든 경로가 `\`로 끝나면 인자를 잘못 넘기니 경로 끝에 `\`를 붙이지 않는다). 작은따옴표 안의 글자는 셸이 바꾸지 않는다. 큰따옴표나 따옴표 없이 쓰면 셸이 `$`·백틱 같은 글자를 바꿔 읽어 다른 store를 가리킬 수 있다 — 예: `league-$USER`가 `league-alex`가 된다. Windows 명령 프롬프트(cmd)는 `%이름%`을 바꾸니 PowerShell을 쓴다. 이 뒤의 명령은 경로를 다시 치지 않고 이 변수만 쓴다(macOS·Linux `"$STORE"`, PowerShell `$store`). 앱을 설치한 폴더(`npm run study`를 실행하는 곳)에서 복구 계획을 본다: `node tools/study-recovery-run.cjs "$STORE"`(PowerShell은 `node tools/study-recovery-run.cjs $store`). 이 명령은 지원하는 모든 Node(20 포함)에서 된다 — CommonJS 진입 파일이라 Node가 직접 실행됐는지 알려 주기 때문이다. 옛 경로 `tools/study-recovery-plan.js`를 직접 띄우는 것은 Node 22.18·24.2 이상에서만 계획하고 지운다. 그보다 낮은 Node(예: Node 20)에서는 그 파일이 `refused runtime (needs Node 22.18+ or 24.2+)`와 `plan withheld`만 내고(종료 코드 1) 아무것도 읽거나 지우지 않는다 — 이 줄이 나오면 `tools/study-recovery-run.cjs`로 다시 친다. 다른 프로그램이 진입 파일을 불러오면(`require`·`import()`·미리 불러오기 옵션·`-e`·표준 입력·워커) 아무 줄도 내지 않고 아무것도 읽거나 지우지 않는다. 진입 파일을 가리키는 링크를 직접 띄우는 것은 계획한다. 아무 줄도 나오지 않으면 `--import` 같은 미리 불러오기 옵션이나 `NODE_OPTIONS`가 켜져 있는지 보고, 그것 없이 다시 친다. `plan ready`(지우기는 `removal done`)가 나오지 않았으면 어느 경우든 복구된 것이 아니다. 이 명령은 아무것도 지우지 않는다. 출력의 `store <경로>` 줄이 의도한 경로와 글자 하나까지 같은지 확인하고, 다르면 아무것도 지우지 말고 멈춘다. 상대 경로나 제어 문자(줄 바꿈 등)가 든 경로, 인자 수가 틀린 명령(예: 따옴표 없이 쓴 공백 든 경로)은 `refused argument`로, 없는 store 폴더나 `.training`은 `refused absent`로 받지 않는다(경로를 잘못 친 경우가 가장 흔하다). 도구는 학습 서비스가 열 때 쓰는 것과 같은 판정으로 store 폴더와 `.training`을 확인하고(macOS·Linux는 소유자·권한 비트·심볼릭 링크 여부, Windows는 소유자와 권한 목록 — 사용자 SID를 명시한 허용 항목(상속 항목 포함)과 신뢰하지 않는 SID), 지울 이름도 서비스가 쓴 그대로인지 같은 판정으로 본다(macOS·Linux에서 서비스 기록은 소유자만 읽고 쓰는 `600`, 락 이름은 소유자 말고는 쓸 수 없는 권한). 그런 뒤 지울 경로를 순서대로 `delete <경로>`·`rmdir <경로>` 줄로 보이고, `plan <16자리 16진 id>` 줄과 마지막 줄 `plan ready`를 쓴다. 확인을 통과하지 못하면 마지막 줄은 `plan withheld`이고 지울 줄도 id도 나오지 않는다. store 인자는 심볼릭 링크(Windows junction 포함)를 하나도 거치지 않는 경로만 받는다. 링크를 거치는 철자는 학습 서비스가 다른 폴더로 풀거나 거절할 수 있어, 이 절차가 다른 store의 파일을 지울 수 있다. 그래서 `refused path`로 멈춘다(store 경로가 폴더가 아니어도 `refused path`다). 대소문자와 Windows 짧은 이름(`PROGRA~1` 같은)은 검사하지 않으니 평소 `npm run study`에 주던 철자 그대로 쓴다. 그때는 링크를 거치지 않는 실제 경로를 직접 확인해 그 경로로 1부터 다시 한다(링크를 따라간 결과를 그대로 쓰지 않는다 — 링크 대상 안의 `..`는 다른 폴더를 가리킬 수 있다). store까지 가는 길의 마운트는 링크가 아니라 받아들이지만, 지우기가 거쳐 가는 store 아래의 이름은 마운트를 넘을 수 없다: `.training`·락 디렉터리·지울 이름이 store와 다른 볼륨에 있거나, Linux에서 store와 다른 마운트에 있으면(같은 볼륨의 bind mount 포함) `refused mount`로 멈춘다. Linux에서 마운트를 확인하지 못하면 `refused mount:<오류 코드>`다 — `/proc`가 없는 환경이거나, store 폴더·`.training`·락 디렉터리·지울 이름 가운데 소유자가 읽을 수 없는 것이 있을 때다(도구가 그 이름을 열어 마운트를 읽는다. 학습 서비스가 만든 그대로의 권한이면 읽을 수 있다). Windows의 볼륨 마운트 지점은 권한 증명이 거절한다(`refused <경로> acl:…`). 락 디렉터리(`study.lock.d`)나 지울 이름이 링크나 junction이면, 그리고 락 디렉터리 안에 학습 서비스가 쓰지 않는 이름(`pid`와 `pid.reclaim.<10진 숫자>.<소문자 16진 여덟 자리>`가 아닌 것)이 있어도 멈춘다. 디스크에서 읽은 이름에 줄 바꿈 같은 제어 문자가 있으면 그 이름을 큰따옴표 안에 `\u000a`처럼 적어 보인다(한 줄에 이름 하나). 각 줄의 첫 단어가 판정이다: `ok`(통과), `store`(통과한 store 경로), `absent`(없음 — 지울 것이 없는 이름), `delete`·`rmdir`(지울 이름), `pending`(Windows에서 그 이름이 아직 지워지는 중이거나, 다른 프로그램이 쥐고 있어 읽을 수 없음), `retry`(Windows에서 판정을 하지 못함 — PowerShell 시간 초과 등), `refused`(학습 서비스 열기가 거절하는 상태이거나 이 도구가 지우지 않는 상태 — 예: 관리자 권한으로 실행한 게임이 남긴 `BUILTIN\Administrators` 소유 폴더, 권한이 `755`가 된 `.training`, 심볼릭 링크인 store 인자). `plan withheld`이면 마지막 판정 줄에 따라 한다. `pending`이면 기다렸다가 다시 실행하고, 그 이름을 쥔 프로그램(백업·백신·색인)을 끈 뒤에도 이어지면 이 절차로 풀리지 않는 권한 문제이니 멈춘다. `retry`이면 다시 실행하고, 몇 번 해도 판정을 하지 못하면 결론이 없는 것이니 아무것도 지우지 말고 나중에 다시 한다 — 줄 끝의 이유가 접근 거부(예: 다른 계정 소유라 권한 목록을 읽을 수 없음)이면 기다려도 풀리지 않으니 `refused`처럼 멈춘다. `refused`이면 아무것도 지우지 말고 멈춘다 — 원인(소유자·권한 비트·낯선 이름·마운트)을 사람이 확인해 서비스가 쓰는 상태로 되돌릴 수 있으면 되돌린 뒤 1부터 다시 하고, 그럴 수 없으면 그대로 둔다. `store` 줄이 이미 나온 뒤의 `refused absent`는 그 이름이 처음부터 없었거나(`.training`이 없는 store — 학습 기록이 없으니 치울 짝도 없다. 경로를 잘못 쳤을 수도 있다) 확인하는 동안 사라졌다는 뜻이다. 경로가 맞는지 다시 보고, 맞는데 전에는 있던 이름이면 정비 중 무언가 그 store를 쓴 것이니 1부터 다시 한다. Windows에서는 1에서 끈 게임 루프의 락(`loop.lock.d`와 그 `pid`)도 같은 판정으로 본다 — 학습 서비스의 첫 권한 증명이 그것도 읽기 때문이다. 이 락은 지울 목록에 넣지 않는다.
4. `plan ready`였고 `store` 줄을 확인했으면, 같은 창에서 같은 변수로 지운다: `node tools/study-recovery-run.cjs --remove <계획 id> "$STORE"`(PowerShell은 `node tools/study-recovery-run.cjs --remove <계획 id> $store`). `<계획 id>`는 3에서 본 계획의 `plan` 줄에 있는 16자리 소문자 16진 글자다 — 셸이 바꿔 읽지 않는 글자뿐이다. id 꼴이 틀리거나(대문자, 글자 수) 인자 수가 틀리면 계획을 세우지 않고 `refused argument`와 `plan withheld`만 쓴다 — 3의 `plan` 줄을 다시 옮겨 친다. 이 명령은 계획을 같은 방식으로 다시 세우고, 그 계획의 id가 준 id와 같을 때만 그 계획의 이름을 나온 순서대로 지운다. 계획 id는 store 경로, store의 볼륨, store 폴더와 `.training`, 지울 이름마다 그 경로·파일 번호(inode)·크기·변경 시각에서 나온다. 그래서 3 뒤에 store 인자가 다르게 읽혔거나 지울 이름이 다른 파일로 바뀌었거나 이름이 늘었으면 id가 달라지고, 그때는 아무것도 지우지 않고 `changed plan`과 `removal stopped`를 쓴다. 이 명령은 id를 찍지 않는다 — 넣는 id는 늘 `store` 줄을 확인한 계획에서 온다. 지우기 직전에는 그 이름과, store에서 그 이름까지 거치는 폴더가 계획에서 본 것과 같은 파일·폴더인지 다시 보고, 그 이름이 든 폴더 안에서 이름만으로 지운다. 링크를 따라가지 않으며, 디렉터리는 빈 것만 지운다. 출력은 다시 세운 계획의 줄(`plan <id>` 줄만 뺀다)로 시작하므로 결과는 마지막 줄로 판단한다: 지운 이름마다 `removed <경로>`, 끝에 `removal done`을 쓴다. 이번 계획이 `plan withheld`이면 아무것도 지우지 않는다(3의 판정대로 한다). 계획 뒤 바뀐 이름을 만나면 `changed <경로>`, 지우기가 거부되면 `failed <오류 코드> <경로>`를 쓰고 `removal stopped`로 그 자리에서 멈춘다. `changed plan`·`changed`·`failed`면 잠시 뒤 2부터 다시 한다(백업 도구가 속성을 바꾼 것처럼 해롭지 않은 원인도 있다). 그 이름을 쥔 프로그램을 끈 뒤에도 거부가 이어지면 멈춘다. 명령을 실행한 폴더가 지우는 동안 옮겨지거나 다른 폴더로 바뀌면 지운 줄 뒤에 그 폴더의 `failed`나 `changed`가 나온다(시작할 때 그 폴더를 읽지 못하면 아무것도 지우지 않고 `failed <오류 코드> .`). 이때는 앱을 설치한 폴더로 다시 들어가(셸이 아직 옮겨진 폴더에 있을 수 있다) 그곳이 맞는지 확인한 뒤 2부터 다시 한다 — 새 계획이 남은 것만 보인다. 볼륨이 읽기 전용이라는 거부(`failed EROFS`)면 기다리지 말고 바로 멈춘다. 지운 경로를 손으로 셸에 옮겨 지우지 않는다 — 셸이 경로의 일부(예: `$`)를 바꿔 읽을 수 있고, Windows의 `del`은 디렉터리 링크를 받으면 그 대상 안을 지운다.
5. 3의 계획 명령을 같은 변수로 다시 실행한다. 지울 줄 없이 `plan ready`가 나오면 된다. Windows에서는 지우기가 성공해도 다른 프로그램(백업·백신·색인)이 쥐고 있던 이름이 그 프로그램이 놓을 때까지 남을 수 있다(예: 새 방식 삭제를 받지 않는 볼륨) — `pending`이면 기다렸다 다시 보고, 풀린 뒤에 아래 열기 확인을 한다. 그 프로그램을 끈 뒤에도 이어지면 멈춘다. 지울 줄이 다시 나오면 정비 중에 무언가 그 store를 썼다는 뜻이니 1부터 다시 한다.
6. 2를 다시 한다. 정비 중에 뜬 프로세스가 있었으면 그것이 무엇이든 끄고 1부터 다시 한다. 이미 끝난 실행은 이 목록에 보이지 않으므로, 1에서 모든 실행을 막아 두는 것이 이 절차의 전제다.

그다음, 실행 근원을 되살리기 전에 학습 서비스를 실제로 열어 복구를 확인한다. 같은 폴더·같은 창에서 3의 변수로 node를 직접 부른다: `node --input-type=module -e "import fs from 'node:fs'; import {ensureStudyService} from './tools/study-service.js'; const store=process.argv[1]??''; if(process.argv.length>2||store==='') throw new Error('usage: <absolute store>'); const handle=await ensureStudyService(store); fs.writeSync(1,handle.studyUrl+'\n'); process.exit(0)" "$STORE"`(`npm run study`가 실행하는 코드에 빈 인자 검사를 더한 것이다 — 변수가 비면 `usage`로 멈춘다. PowerShell은 끝의 `"$STORE"` 대신 `$store`). 진단 변수는 위 전제대로 비어 있거나 모든 store 밖의 절대 경로여야 한다(이 명령이 띄우는 서비스 자식도 그 변수를 물려받는다). 여기서는 `npm run study`를 쓰지 않는다 — npm은 인자를 셸에 넘길 때 대괄호 같은 글자를 감싸지 않아, 그런 글자가 든 경로를 셸이 다른 store로 읽을 수 있다. 새 학습 URL이 나오면 복구된 것이다(먼저 상시 서버를 올리면, 그 서버가 기록된 명령을 이어 받아 학습 서비스를 먼저 띄울 수 있어 이 확인은 그것을 재사용할 뿐이다). 5에서 지울 줄 없는 `plan ready`였는데도 열기가 실패하면 원인은 남은 짝이 아니다 — 예를 들어 `.training`에 파일이나 하위 디렉터리를 만들 권한이 없을 수 있다(도구는 학습 서비스와 같은 판정이라 거부 항목을 보지 않는다. Windows는 `.training`의 권한 목록에서 거부 항목을 확인한다). 확인이 끝나면 상시 서버를 내렸다면 다시 올린다(`launchctl bootstrap …`). 재시작은 토큰을 회전하므로 새 URL을 사용한다. URL fragment와 private control token을 공유하지 않는다. 이전 relay를 재사용할 때는 인증된 protocol 2 capability와 현재 study URL이 모두 맞아야 한다.

평가는 **휴리스틱 기준표 비교**다. 새 세션의 휴리스틱 기준표는 v3다: 2~9인 80~150BB 깊이의 오픈(2.5BB)·오픈 대응(3벳 8.5BB)·3벳 대응(4벳 20BB)과 15BB 이하 푸시/폴드·쇼브 대응을 비교한다. 25~250BB 깊이·직면 크기 투영과 트리 밖 선택(림프·소액 레이즈·깊은 올인 4벳)은 점수에서 제외한다. 기존 세션은 기록된 출처(v1·v2)를 그대로 쓰며, v2 기준표는 cash-training 6·8·9인 100BB의 미오픈 2.5BB 오픈과 단일 오픈 대응 8.5BB 3-bet을 지원했다. 80~120BB 스택·2~3BB 오픈·6.5~10.5BB 선택 3-bet은 제한적 투영 참고이며 점수·분포·오답·재시험 통계에서 제외한다. limp·cold-call·multiway·4-bet+·postflop은 지원하지 않는다. 기존 세션과 정책 v1은 기존 기준표를 유지한다. 기본 6인·100BB 자체가 모든 결정을 지원한다는 뜻은 아니다. 허용 액션 비율, 최빈 액션 비율, 표본이 충분할 때의 분포 일치는 실제 실력·수익·solver 정답의 증명이 아니다. 게임과 연습 지표는 분리되며, 연습을 많이 해도 게임 통계·후보·분포 일치 값은 바뀌지 않는다.

v2 정책 배정이나 profile4·bank2 데이터가 생긴 뒤에는 구버전에 맞춰 덮어쓰지 않는다. 원본 이벤트·평가·processed digest를 보존하고 호환 버전으로 **roll-forward**한다. 실제 구버전 profile rebuild/show/apply 검증은 복사본에서만 수행한다. accepted/delivered 액션의 엔진 결과가 불명확하면 `OUTCOME_UNRESOLVED`로 복구를 멈추고 엔진 상태부터 동기화한다. 그 뒤 검증된 study instance만 helper로 정지하고 호환 버전으로 재개한다.

## 테스트

```bash
node --test
```

인자 없이 실행한다. **`node --test test/`처럼 디렉터리 인자를 주면 Node v26에서 실패하므로 금지.** 단건은 `node --test test/<파일>.test.js`.

CI는 프로세스·락 통합 테스트끼리의 교차 부하를 피하기 위해 테스트 파일만 직렬화하는 `npm run test:ci`를 사용한다. Windows는 10샤드다. 각 테스트가 내부에서 만드는 동시성·race는 그대로 검증한다.

멀티플레이 브라우저 저니(`npm run test:multiplayer:browser`)는 접속 가능한 LAN IPv4가 필요하며, 없으면 실패로 종료한다.

정책 검증은 `npm run benchmark:policies`다. 릴리스 검증은 `node tools/verify-learning-release.js --baseline <commit> --before-manifest <manifest> --out-dir <evidence>`로 실행하며, 실제 이전 버전 호환성·브라우저·정리 증빙 등이 없거나 실패하면 통과하지 않는다. 테스트 통과만으로 사람의 학습 효과를 주장하지 않는다.

`test/tempo-skill-contract.test.js`는 코드가 아니라 **문서 문면**을 검사한다. 이 운영 가이드와 `AGENTS.md`, 스킬 정본이 옛 딜러 루프를 다시 가리키지 않도록 고정하는 계약이라, 문서를 고치면 이 테스트를 함께 돌려야 한다.

## 문서 지도

| 문서 | 담당 |
|---|---|
| [`README.md`](../README.md) · [`README.ko.md`](../README.ko.md) | 프로젝트 소개와 빠른 시작 |
| `docs/operations.ko.md` | 이 문서 — 운영과 복구 |
| [`ARCHITECTURE.md`](../ARCHITECTURE.md) | 소유권 경계, 계층 규칙, 아키텍처 불변식 |
| [`AGENTS.md`](../AGENTS.md) | 호스트 중립 에이전트 지침과 호스트별 스킬 경로 |
| [`CLAUDE.md`](../CLAUDE.md) | Claude Code 고유 사항 (`AGENTS.md`를 import) |
| [`.agents/skills/start-game/SKILL.md`](../.agents/skills/start-game/SKILL.md) | 딜러 절차 정본 (SSOT) |

## 라이선스

[Apache License 2.0](../LICENSE)에 따라 사용할 수 있다.

새 store 세션은 사전 힌트가 기본적으로 꺼져 있다. `--hints on`으로 켜면 현재 사용자 프리플랍 판단의 휴리스틱 기준표(새 세션 v3, 기존 세션 v2) 빈도를 표시한다. `--hints off`는 수치를 표시하지 않는다. 설정은 세션 동안 고정되며 재개 시 생략하면 기존 값을 따른다. 구버전 세션에는 힌트를 추가하지 않으며 새 세션을 시작해야 한다. 힌트 게시 전에 보조 기록을 영속 저장하므로 실제 화면을 보지 못했어도 보조받은 판단으로 남을 수 있다. 해당 판단은 독립 점수·분포·오답·재시험·목표에서 제외하고, 해당 핸드 전체는 자기 성향의 독립 60핸드 표본에서 제외한다. 투영은 계속 비채점이며 기존 v1 출처는 보존한다. relay는 힌트를 게시마다 다시 검증한다. 일시적인 읽기 실패는 그 판단의 힌트만 빠지고 다음 판단부터 다시 나오며, 세션의 기준표 출처 파일(`reference-source.json`)이 바뀐 증거가 보이면 그 게임 동안 힌트를 끈다.

### 진행 속도

새 로비 게임은 **보통**을 선택한다. 즉시/빠름/보통/느림은 policy AI 액션 간격과 올인 런아웃 간격을 정한다. LLM 응답 자체에는 추가 AI 간격을 넣지 않는다. legacy CLI는 `--pace instant|fast|normal|slow`로 선택하며, 옵션이 없거나 예전 setup에 기록이 없으면 즉시다. 재개와 같은 설정으로 재시작은 저장된 선택을 따른다.

핸드 결과 표시 시간은 AI 속도와 별도다. 로비의 `핸드 결과 표시`(대기 없음/2초/4초 기본/6초/10초, setup `resultHoldSec`, legacy CLI `--result-hold-sec 0..30`)만큼 결과를 보여 준 뒤 다음 핸드를 시작한다. "대기 없음"에도 올인 런아웃 연출은 남는다. 이 키가 없는 기존 게임은 pace의 결과 대기를 그대로 쓴다.

결과 대기는 서버가 소유한다. 사람 좌석이 하나인 게임만 현재 핸드의 대기를 건너뛸 수 있고, 일시정지 후 재개하면 남은 대기를 반복하지 않는다. 이 기능을 되돌릴 때는 진행 중 게임을 먼저 종료하고 해당 세션의 `.app-setup.json`에서 `pace`·`resultHoldSec` 키를 제거한 뒤 이전 버전으로 되돌린다.

### 관전자에게 보일 카드

온라인 세션을 열 때(로비의 `관전자에게 보일 카드`) `모든 카드`(기본)와 `공개된 카드만`을 고른다. 선택은 `room.json`의 `spectatorCards`(`public`일 때만 기록, 없으면 `all`)이고 그 방에서 시작하는 모든 게임의 엔진 config로 고정된다. 방을 연 뒤에는 바꿀 수 없다 — 바꾸려면 세션을 닫고 다시 연다. 재개는 그 게임의 config를, 같은 설정 재시작은 방의 값을 쓴다. 관전 화면은 서버의 관전 투영(`spectatorView`)에서 막으므로 탈락한 참가자·탈락한 호스트·게임 시작 뒤 들어온 관전자 모두에게 적용된다. 호스트 기기에서 게임 파일을 여는 것은 막지 않는다. 앱이 꺼진 사이 다른 실행기가 같은 store에 값이 다른 게임을 골랐다면 방은 복구 때 `ROOM_MISMATCH`로 멈추고 관전자에게는 그 게임을 내지 않는다. legacy 직접 실행(`--game-dir`)에는 이 옵션이 없다(방 경로가 아니다). 이 기능을 넣은 버전으로 올린 뒤에는 실행 중이던 앱 서비스를 다시 시작해야 선택이 적용된다 — 옛 앱 서비스는 키를 모르는 채 모든 카드 방을 열므로, 로비는 `공개된 카드만`을 골랐는데 돌아온 방에 그 값이 없으면 방을 닫고 재시작을 안내한다.

`공개된 카드만` 게임은 이전 버전으로 resume하지 않는다. 이전 앱은 `.app-setup.json`의 `spectatorCards`를 모르는 키로 읽어 설정을 못 읽고, 이전 관전 투영은 그 값을 무시해 모든 홀카드를 관전자에게 보낸다. 되돌리기 전에 진행 중인 `공개된 카드만` 게임을 끝내고, 열려 있는 `공개된 카드만` 방은 닫고(게임이 끝나면 방은 같은 선택을 유지한 채 다시 열린다), 앱·루프 프로세스가 종료됐는지 확인한다.

### 토너먼트 블라인드 레벨

로비 토너먼트의 기본은 **레벨당 2분**(`블라인드 상승 방식` 시간, 1~60분)이고 핸드 수(`levelEvery`)로 바꿀 수 있다. 시간은 플레이한 시간이다 — 일시정지·앱 종료 동안 멈추고, 레벨 시간이 다 되면 다음 핸드부터 블라인드가 한 단계 오른다. 남은 시간은 헤더의 `다음 레벨`에 보이고 일시정지 중에는 `일시정지`로 표시된다. legacy CLI는 기본 핸드 8을 유지하며 `--level-minutes N`을 받는다(`--level-every`와 함께 쓸 수 없다). 앱이 갑자기 꺼지면 마지막 기록(약 10초 간격) 이후의 플레이 시간만 잃는다.

시간 방식 게임은 이전 버전으로 resume하지 않는다. 이전 엔진은 `levelEvery`가 없는 토너먼트에서 다음 핸드를 시작하다 멈춘다. 되돌리기 전에 진행 중인 시간 방식 게임을 끝내고 그 앱·루프 프로세스가 종료됐는지 확인한다.

### 토너먼트 앤티와 상금

토너먼트에는 BB 앤티(BB가 블라인드 뒤 남은 스택에서 내는 죽은 돈, BB의 10~100%, 기본 100%)와 상금 구조를 정할 수 있다. 로비에서는 토너먼트를 고른 뒤 상세 설정의 **앤티**(새 토너먼트의 기본은 BB 앤티 100%)·**앤티 크기**·**상금 구조**(기본 승자 독식, 직접 입력은 1위부터 쉼표로 쓰는 퍼센트)로 정한다. 세션 방이 열려 있으면 상금 구조는 방의 총 인원으로 검사한다. legacy CLI는 아래 옵션을 쓰고 앤티의 기본은 없음이다.

앤티 기본값은 로비 화면만 정한다. `--setup-file`로 미리 채운 토너먼트에 앤티가 적혀 있지 않으면 화면도 "없음"으로 시작하고(같은 앱 서비스에 새로 연 탭은 마지막으로 받은 미리 채우기를 다시 받는다), 같은 설정 재시작과 이어하기는 저장된 설정 그대로다. 작은 블라인드가 큰 블라인드의 절반보다 크면(예: 30/50) 앤티를 "없음"으로 바꿔야 시작된다.

- 앤티: `--ante bb`, 비율은 `--ante-bb-percent N`(`--ante bb`와 함께만).
- 상금: `--payouts <프리셋|목록>`(앤티와 별개). 프리셋은 `winner-take-all`(기본), `sng-50-30-20`(3석 이상), `mtt-ft-9`(9석). 목록은 쉼표로 쓰는 만분율(`6000,4000`)이고, 양의 정수·아래 순위가 위 순위보다 크지 않음·합 10000·좌석 수 이하여야 한다.
- mode 없이 쓰면 토너먼트이고, cash와 resume에는 쓸 수 없다. 값이 틀리거나 시작 스택 × 좌석 수가 안전 정수를 넘으면 기존 게임을 정리하기 전에 `USAGE`로 멈춘다.

- 탈락 순위를 기록하는 토너먼트(이 기능이 들어간 뒤에 만든 게임)는 호스트 참가자 탭에 좌석마다 칩 비율과 **상금 지분**을 보인다. 탈락한 좌석은 순위와 상금이다. 지분은 남은 칩으로 계산한 ICM(Malmuth-Harville) 추정이라 자리·블라인드·실력을 넣지 않으며, 핸드 중에는 핸드 시작 스택을 쓴다. 호스트 복기에는 그 핸드 전후의 내 지분이 나온다.
- 종료 화면의 순위는 기록된 탈락 순위다. 같은 핸드에 같은 칩으로 탈락한 좌석은 순위를 나누고(`3–4`), 우승자가 정해지기 전에 끝난 게임(중도 종료, 또는 사람이 모두 탈락하고 AI가 둘 이상 남은 게임)의 남은 좌석은 `미확정`이다. 순위·상금 구조는 공개 정보라 참가자 화면에도 나오고, 지분은 호스트 화면에만 나온다.
- 앤티가 있는 핸드는 규칙 v3로 기록되고, 앤티나 여러 순위 상금이 있는 게임의 `state.json`은 schema 3이다. 옛 게임·cash의 기록과 앤티 없는 승자 독식 토너먼트의 핸드 기록은 이전과 같다(새 토너먼트의 state에는 `placements`만 더해진다).
- 앤티 핸드와 여러 순위 상금 게임의 결정은 기준표 채점·힌트·플레이 리포트 대조에서 "지원하지 않음"으로 빠진다. 솔버 연구실의 내 핸드 탭과 토너먼트 분석은 앤티 핸드의 플랍·턴·리버를 앤티 없는 기준표의 레인지로 풀고 화면에 그렇게 적는다. 기준표·정책은 앤티와 상금 구조를 가정하지 않는다.
- 업그레이드 뒤에도 이전 버전 학습 서비스가 떠 있으면 앤티·상금 게임의 복기·리포트가 "지원하지 않음"으로 보인다. `node tools/study-service.js stop '/absolute/store'` 뒤 다시 열면 된다.

**되돌리기.** 앤티·상금 게임을 만든 store는 이 기능이 없는 이전 버전으로 resume하지 않는다. 새 로비 토너먼트는 기본으로 앤티 게임이므로, 설정을 바꾸지 않고 시작한 토너먼트도 여기에 든다. 이전 엔진은 진행 중인 앤티 핸드를 이어 가며 앤티 칩을 잃고, 이전 평가 sweep은 대기 중인 앤티·상금 결정을 칩 기준으로 채점할 수 있으며, 이전 내보내기는 앤티 핸드를 지불 합과 팟이 맞지 않는 텍스트로 낸다. 되돌려야 하면:

1. 진행 중인 앤티·상금 게임을 끝내고, 앱·루프 프로세스가 종료됐는지와 대기 중인 평가가 없는지 확인한다.
2. 필요한 핸드 기록은 **지금 버전으로** 먼저 내보낸다.
3. 업그레이드 전에 둔 store 사본으로 돌아가거나, 앤티·상금 게임이 든 store는 이전 버전으로 열지 않는다. 이전 버전에서 그 게임의 복기는 열리지 않는다(닫힌 실패).
