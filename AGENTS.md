# AI 홀덤

스킬 정본: `.agents/skills/start-game/SKILL.md`

**새 `start game` 요청은 `tools/app-service.js`로 웹 로비를 연다.** 모드·AI 수 선택과 시작, 일시정지·재개·재시작·종료는 웹 UI에서 처리한다. 온라인 세션은 공개 포트 8899의 참가 링크를 쓰고, 멀티 게임은 앱으로만 재개한다. 앱 서비스는 동일 프로세스에서 하나의 game-loop를 호스팅한다. 기존 standalone 직접 실행/재개 경로는 정본 스킬의 legacy 절차를 사용한다.

**게임 루프는 `tools/game-loop.js`가 소유한다.** 부트스트랩(loop 락 → `init` → 서버)부터 핸드 안 액션, 코치, 종합 리뷰, 종료까지 앱이 호스팅하는 loop 또는 legacy detached 노드 프로세스가 전부 한다. 딜러 세션이 하는 일은 사전 점검 → 앱 로비 기동 → 보고 셋뿐이고, 핸드 안 딜러 LLM 라운드는 0회다.

새 `--store-dir` 게임은 cash-training·AI 5명·100BB·20핸드·policy v3·기준표 v3·showdownPolicy=open·replayReveal=all이 기본이다. 옵션 `--showdown-policy open|standard`, `--replay-reveal all|showdown`. 로그 탭의 복기 뷰와 액션 바의 의도 메모를 쓴다. export는 쇼다운 카드만 싣는다. 명시한 `--opponent-runtime llm`, `--mode tournament`, `--mirror-self`·`--exploit-self`, AI 수·스택·블라인드·핸드 수를 보존한다. mode 없는 `--stack`/`--level-every`는 기존 토너먼트 설정이며, resume과 legacy `--game-dir`에는 새 기본값을 적용하지 않는다. policy 게임은 플레이어 LLM 없이 실행하고 상위 모델만 코치·리뷰 용도로 검사한다. 적격 상위 모델이 없으면 LLM 설명 불가를 알리고 사실 기반 기계 피드백을 남긴다.

새 세션은 휴리스틱 기준표 v3(2~9인 80~150BB 오픈·오픈 대응·3벳 대응, 15BB 이하 푸시/폴드)와 정책 v3를 쓰고, 기존 세션·배정은 기록된 v1/v2를 그대로 쓴다. 판단 보조·복기 사실 카드는 공개 산술만 보이고, HUD·점검·정체 공개는 호스트 전용 경로(`/api/game/:id/hud|report|reveal`)다.

플레이 리포트(`training/play-report.js`, 학습실 `/api/report`)는 끝난 핸드 전체의 빈도·기준표 대조·살펴볼 패턴·런아웃 운을 세는 별도 집계다. 점수·목표·복습·학습 효과 평가에 섞지 않는다. 입력은 호스트가 복기에서 보는 투영과 호스트 자신의 결정 스냅샷뿐이라 참가자의 비공개 패는 어떤 수치에도 들어가지 않는다. 가격 비교는 콜 뒤에 베팅이 없는 닫힌 결정에서만, 추정 레인지 기준 참고값으로 낸다. 종료 화면의 복습 문제는 그 게임이 낸 문제만 받고, 답마다 호스트 전용 `POST /api/game/:id/quiz-answer`가 스팟을 차트 열람으로 기록한 뒤에만 기준 빈도를 돌려준다. 그 쌍이 학습실 규칙으로 복습 시각이 된 v3 오답 은행 항목이면 복습 1회로 기록한다(게임·쌍마다 한 번, profile·점수 무관).

솔버 연구실(학습실의 `lab.html`, `/api/lab/*`)은 헤즈업 턴·리버 부분 게임을 순수 JS 할인 CFR(`training/solver/`)로 풀어 스팟 풀이·트레이너·내 핸드 비교를 보여 준다. 프리셋 스팟의 두 시작 레인지는 13×13 편집기로 고쳐 새 스팟으로 풀 수 있다(`/api/lab/spot-edit`·`spot-ranges`; 편집 스팟도 같은 gate를 지나고, 고친 레인지는 서비스 메모리에만 있으며 저장하지 않는다). 풀이는 추정 레인지(기준표 v3 데이터셋 칸 + 공개 행동 휴리스틱, 편집했다면 사용자가 정한 레인지)와 정해 둔 벳 크기만 있는 단순화한 게임의 근사 균형이고, 값은 칩(BB) 기준 비교이지 GTO 정답·실력·수익의 증명이 아니다. 점수·목표·복습·학습 효과 평가·플레이 리포트에 아무것도 넣지 않는다. 쓰는 것은 기존 차트 노출 기록 둘(스팟의 레인지가 기준표 내용이므로)과 트레이너 답 기록 파일 하나(`.training/lab-trainer.json`)뿐이다 — 후자는 서비스가 낸 문제의 첫 답만 행 하나로 남기는 별도 집계로(`/api/lab/answer`; 형식은 `schemaVersion`·규칙 버전으로 묶이고, 추세 `/api/lab/trainer-history`는 다른 버전·고친 레인지·견줄 수 없음·덜 풀린 풀이의 답을 빼고 센다), `tools/lab-trainer-log.js`와 연구실 서비스만 읽고 쓰며 원장 등록부에 없다. 내용이 있는 응답(추세 포함)은 측정 실행(평가·재평가·일반화)이 열려 있으면 `GRID_LOCKED`로 막힌다. 내 핸드의 입력은 호스트가 복기에서 보는 투영 가운데 그 결정 시점까지의 공개 행동과 호스트 자신의 패뿐이다 — 다른 좌석의 패는 공개 여부와 무관하게 쓰지 않는다. 풀이는 학습 서비스 프로세스의 워커 스레드 하나에서 돌고(한 번에 풀이 하나; 반복은 솔버 커널 `training/solver/kernel*.js`가 같은 스레드에서 돌고, 답은 그 저장을 함께 읽는 `cfr.js`가 낸다 — 두 구현의 값은 비트까지 같아야 한다), 플랍·프리플랍·멀티웨이·2인 테이블은 풀지 않는다. 기존 `tools/solver-adapter.js` 경로(게임 평가 authority)와는 별개다. 연구실에는 ICM 계산기와 푸시/폴드 13×13 표 탭도 있다(`training/pushfold/`의 올인 표 위 풀이, 2~9인, 칩 EV 또는 ICM). 결과에는 모델 이름과 "이 모델에서 이득 ≤ 0.01BB" 인증이 붙으며, 이는 적어 둔 모델 안의 계산이지 GTO 정답이 아니다. 3인 이상은 사용자 캐시의 3인 올인 표(커밋된 SHA와 다르면 거절)가 있어야 풀리고, 트레이너의 복습 대기열은 페이지 안에만 있다. 푸시/폴드·ICM 은 아무것도 쓰지 않고 차트 노출도 기록하지 않는다 — 내용은 측정 실행이 열려 있으면 `GRID_LOCKED`로 막히고, 기준표(v3 데이터셋)를 쓰거나 견주지 않는다.

로비의 "훈련 세션" 프리셋은 기존 설정 필드를 캐시 트레이닝·로컬 정책·AI 5명·100BB·빠름·50핸드(쇼다운·복기 AI 카드 공개, 유리한 딜·파생 정책 끔)로 채우는 묶음이다. 서버 설정 schema·새 게임 기본값·재개 설정은 바꾸지 않고, 세션 방이 열려 있거나 진행 중이면 고를 수 없다. 비교 가능한 핸드 진척은 `yardstickKey`가 묶은 세그먼트에서만 센다(`report.results.progress`, `trainingProgressOf`). 로비는 그 수를 루프백 전용 호스트 경로 `GET /api/training-progress`로 받으며, 이 경로는 원격 호스트 허용 목록과 참가자 리스너에 넣지 않는다.

학습 서비스(`tools/study-service.js`)는 store마다 별도 수명·토큰을 가진다. 게임 relay가 종료되어도 study가 유지되며, 다음 게임은 검증된 같은 서비스를 재사용한다. 열기는 `npm run study -- /absolute/store`, 정지는 `npm run study:stop -- /absolute/store`다. 열기·정지가 계속 `STUDY_DESCRIPTOR_CORRUPT`로 실패하면 그 store를 쓰는 프로세스가 없는 정비 시간에 `tools/study-recovery-plan.js`로 계획을 보고 `--remove <계획 id>`로 치운다(절차는 `docs/operations.ko.md` "끝날 때와 이어서 할 때"의 학습 서비스 문단). URL과 descriptor의 토큰은 공유하지 않는다. 학습 수치는 휴리스틱 기준표 비교이며 실제 포커 실력·수익·GTO 정답의 증명이 아니다. v2 정책과 원본 이벤트를 보존하고, 구버전으로 강제 변환하지 말고 호환 버전으로 roll-forward한다. 미해소 액션의 엔진 결과부터 확인한 뒤 복구한다.

LLM 모드의 플레이어와 LLM 코치·evaluator·종합자는 사이드카가 부르는 **무도구 LLM CLI 자식**이다(`tools/player-runtime.js`). 기본 policy 플레이어는 로컬 정책으로 결정한다. 호스트의 서브에이전트 스폰 경로는 쓰지 않으며, 호스트별 플레이어 정의 파일도 없다 — LLM 플레이어 프롬프트 정본은 `tools/player-prompt.md` 하나이고 회신 규약은 "JSON 한 줄을 최종 출력으로"다.

호스트가 갈리는 지점은 **`--player-runtime` 값 하나**다: Claude Code=claude, Codex=codex, Grok=grok. 기동 문면과 폴링·보고는 호스트 중립이며 정본은 스킬 §2·§7이다.

## 호스트 경로

- **Claude Code:** `.claude/skills/start-game` → `../../.agents/skills/start-game` 심볼릭 링크.
- **Codex:** 공식 저장소 스킬 경로는 `.agents/skills/`(CWD부터 리포 루트까지 스캔). 이 머신 `~/.codex/`에는 프로젝트 스킬 오버라이드가 없다. 일부 문서의 `.codex/skills/`는 심볼릭 디렉터리를 무시하므로 브리지 링크를 두지 않는다 — 이 포인터가 Codex 산출물이다.
- **Grok:** `.grok/skills/start-game` → 같은 정본 심볼릭 링크. Grok는 `.agents/skills/`도 네이티브 스캔한다.
- **Windows:** `core.symlinks=false`면 위 링크가 일반 파일/빈 경로로 풀릴 수 있다. git config를 바꾸지 말고 정본 `.agents/skills/start-game/SKILL.md`를 읽는다. 사이드카 identity는 POSIX `ps`/`lsof`가 아니라 플랫폼 어댑터다.


새 로비 게임의 진행 속도는 `normal`(보통)이며, 즉시/빠름/보통/느림을 선택한다. resume과 같은 설정 재시작은 저장된 `pace`를 유지하고 기록이 없는 예전 게임은 `instant`다. legacy CLI의 `--pace`는 명시한 값만 적용한다. 핸드 결과 표시 시간은 pace와 별도인 `resultHoldSec`(0~30초, 로비 기본 4초, legacy `--result-hold-sec`)이고 키가 없는 기존 게임은 pace의 결과 대기를 쓴다. 로비 토너먼트는 기본 레벨당 2분(`levelMinutes`, 플레이 시간 — 일시정지 중 멈추고 만료 후 다음 핸드에서 한 단계)이며 핸드 주기를 고를 수 있다. legacy CLI 토너먼트는 핸드 8 기본을 유지하고 `--level-minutes N`을 받는다. 시간 방식 게임은 이전 버전으로 resume하지 않는다. 금액을 BB로 표시하면 레이즈 입력도 BB(소수 둘째 자리)로 받고, 보내는 금액은 칩이다.

관전자에게 보일 카드는 방을 열 때 호스트가 고른다(`spectatorCards` `all`|`public`, 키가 없거나 `all`이면 모든 홀카드, `public`이면 공개분만; 탈락한 참가자·호스트와 늦은 관전자 모두에게 적용되고 방을 연 뒤 바꾸지 않으며 `public` 게임은 옛 버전으로 resume하지 않는다).

토너먼트는 BB 앤티와 상금 구조를 받는다. 앤티는 setup `ante: off|bb`·`anteBbPercent`(10~100, 기본 100), legacy CLI `--ante bb --ante-bb-percent N`이며 BB가 블라인드를 낸 뒤 남은 스택에서 내는 죽은 돈이다. 상금은 setup·CLI `payouts`(기본 `winner-take-all`, `sng-50-30-20`(3석 이상), `mtt-ft-9`(9석), 또는 CLI에선 쉼표로 쓰는 만분율 목록 — 양의 정수, 아래 순위가 위 순위보다 크지 않음, 합 10000, 좌석 수 이하)다. mode 없는 `--ante bb`/`--payouts`는 토너먼트이고 cash에는 둘 다 쓸 수 없으며, 검증은 기존 게임을 정리하기 전에 한다. 앤티 게임의 핸드는 rules v3(`antes` 행), 앤티 또는 여러 순위 상금 게임의 state는 schema 3이고, 새 토너먼트는 `state.placements`에 탈락 순위를 남긴다. 로비는 토너먼트 상세 설정에서 둘을 고르며(기본 앤티 없음·승자 독식), 순위와 상금은 종료 요약·참가자 최종 화면에 나오고 ICM 상금 지분은 호스트 전용 `/hud`(참가자 탭·종료 화면)와 `/report`(복기)에만 싣는다. 앤티 핸드와 여러 순위 상금 게임의 결정은 기준표 채점·사전 힌트·플레이 리포트 대조(`ANTE_UNSUPPORTED`·`PAYOUTS_UNSUPPORTED`)에서 빠지고, 솔버 연구실은 앤티 핸드를 풀지 않는다(`ante`). 옛 게임·cash의 기록과 앤티 없는 승자 독식 토너먼트의 핸드 기록은 바뀌지 않는다(새 토너먼트의 state에는 `placements`만 더해진다). 앤티·상금 게임을 만든 store는 이전 버전으로 resume하거나 학습 서비스로 열지 않는다 — 되돌리기 절차는 `docs/operations.ko.md` "토너먼트 앤티와 상금".

결과 대기 건너뛰기는 단독 인간 호스트의 `POST /api/game/:gameId/skip-result`, 오래 걸리는 AI 취소는 호스트 `POST /api/app/interrupt-decision`으로 처리한다. 후자는 자식 종료 확인 후 복구 상태를 남기므로 UI에서 재시도한다. 게임을 끝낸 핸드도 결과 표시 시간만큼 테이블에 결과(런아웃·쇼다운)를 보인 뒤 최종 결과를 연다 — 루프는 기다리지 않고 종료 정리를 바로 하며, 관람자 누구나 **결과 보기**로 바로 열 수 있다. 최종 결과는 리뷰보다 먼저 표시하고 종료 후 테이블을 유지한다. 종료 요약은 호스트 `/api/game/:gameId/summary`, 참가자 `/api/p/game/:gameId/summary`이며 인증·세대·완료 상태를 검사한다. `metrics`는 최근 5,000건, 폐기 누계는 `metricsDropped`다. 진단 이력은 기존 loop-state로 재개하면 유지된다. loop-state가 없어 재구성한 경우에는 `metrics`와 `metricsDropped`가 0부터 시작하므로, 폐기 누계가 0이어도 게임 전체 표본이라고 단정하지 않는다. 참가 요청 주소 목록은 1,024개 초과 시 60초가 지난 항목을 청소하며 활성 주소 수의 하드 상한은 아니다.

**원격 호스트(선택):** `serve --remote-host-port N --remote-host-listen <주소> --remote-host-name <이름> --remote-tls-cert <crt> --remote-tls-key <key>`가 HTTPS 원격 호스트 리스너를 연다(바인드 주소 기본값 없음, Tailscale IP 권장). 비밀번호는 `node tools/app-service.js host-password <absolute-store>`(scrypt, `<store>/.app/host-auth.json`)로 정하고, 로그인 세션은 메모리에만 둔다. 원격 리스너는 서비스 토큰을, 루프백 리스너는 세션 토큰을 받지 않는다. 원격에서는 앱 정지·prefill·학습실을 거부하고 참가자 경로를 내지 않는다. 운영 요약은 `docs/operations.ko.md` "상시 서버와 원격 호스트", 단계별 배포는 `docs/deploy-mac-mini.ko.md`(인증서 갱신 스크립트 `scripts/macmini/renew-tailscale-cert.sh`)다.

테이블 전체 JEV는 `--opponent-runtime jev` 또는 로비 상세 설정에서 선택한다. Node 내부 `tools/jev-runtime.js`가 TypeSafe SDK로 `jev-1.13.0`을 호출하고 모든 AI 좌석에 적용한다. 인간 좌석은 유지하고 플레이어 CLI 세션은 만들지 않는다. 코치·리뷰는 기존 상위 런타임이다. 신규 게임은 config.opponentRuntime/jev를 최초 저장에 고정하고 재개·재시작에서 검사하며 알려진 v1·v2 descriptor는 v3로 roll-forward한다. JEV 결정은 후보 확률의 행동 클래스 시드 샘플링 + 클래스 내 가중 중앙값 사이즈이며, 유효 잔여 40bb 초과에서는 추첨 전에 올인·콜오프(95% 이상 포함) 후보를 그 확률 합이 0.6 미만이면 제외한다(프리플랍 AA·KK·QQ·AK 예외, 리샘플 없음). 프리플랍 레이즈 후보는 full raise 수 기반 사다리다. JEV 입력은 행동자의 패와 익명화한 공개 정보만 포함한다. 실패는 명시적 재시도/종료, HTTP 종료 미확인은 락 보존과 재시도 차단이다. 진행 중 JEV store의 구버전 downgrade는 금지한다. 실제 테스트는 별도 임시 store를 사용한다.
