# AI Hold'em

**Play a hand. Understand your decisions. Come back sharper.**

A self-hosted, browser-based No-Limit Texas Hold'em playground with AI opponents, multiplayer tables, hand replays, and a personal study room.

[![Tests](https://github.com/Sungmin-Cho/AI-Holdem/actions/workflows/test.yml/badge.svg)](https://github.com/Sungmin-Cho/AI-Holdem/actions/workflows/test.yml)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=nodedotjs&logoColor=white)](#quick-start)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

**English** · [한국어](README.ko.md)

[Quick start](#quick-start) · [Opponents](#choose-your-opponents) · [Multiplayer](#play-with-friends) · [Docs](#documentation) · [Contributing](#contributing)

![AI Hold’em browser table](docs/images/table.png)

A six-player cash-training game against the local policy AIs, in the host lobby (browser test session, Korean UI).

## Why AI Hold'em?

- **Three ways to play against AI.** Local persona policies, LLM players through Claude Code, Codex, or Grok, and table-wide JEV opponents.
- **Your table, your pace.** Cash training and tournaments, 1–8 AI opponents in solo play, adjustable pace, and browser controls for pause, resume, and restart.
- **Review the decision, not just the result.** Attach an intent note to an action, replay completed hands, and read coaching and end-of-game reviews when a compatible LLM is available.
- **A study room that stays with you.** Track supported preflop spots and practice drills across sessions, even after the game ends.
- **A solver lab.** Solve preflop spots and flop, turn and river spots (heads-up, and some three-way pots) yourself and browse the strategies, practise on heads-up postflop spots, and compare the decisions you actually played, up to a whole finished tournament.
- **Bring friends—or watch.** Host multiplayer rooms with human and AI seats, participant join links, and a spectator role.
- **A local engine owns the rules.** Cards, legal actions, chips, and side pots are handled by the engine. AI providers choose actions; they do not run the game.

The game UI is currently primarily Korean. This English README does not imply an English UI is available. Games use play chips; training feedback is heuristic, not a solver-backed GTO guarantee.

## Quick start

You need **Node.js 20+**, npm, and Git. Install dependencies even when using local opponents.

```bash
git clone https://github.com/Sungmin-Cho/AI-Holdem.git
cd AI-Holdem
npm ci
```

Start the app with an **absolute path** for your game store:

```bash
# macOS / Linux
npm run app -- "$PWD/game"
```

```powershell
# Windows PowerShell
npm run app -- "$($PWD.Path)\game"
```

Open the URL printed in your terminal, choose your settings, and start from the lobby. Opening the lobby does not start a game or an LLM call.

The default table is **cash training · 5 AI opponents · 100BB · 20 hands · local policy v3 · normal pace**. Local opponent decisions need no provider credentials. LLM coaching is optional; when unavailable, the game provides factual feedback from recorded events.

The app runs in the background. Stop it using the same store path:

```bash
npm run app:stop -- /absolute/path/to/game
```

Using Claude Code, Codex, or Grok inside this repository? Ask it to **`start game`**. The [start-game skill](.agents/skills/start-game/SKILL.md) opens the web lobby.

## Choose your opponents

Select an opponent mode in the lobby's advanced settings.

| Mode | Decision source | Requirements |
| --- | --- | --- |
| **Local policy** (default) | Versioned persona policies running locally | No player API key or LLM CLI |
| **LLM** | Tool-free CLI players with a conversation maintained during the game | An installed, authenticated, compatible Claude Code, Codex, or Grok CLI |
| **JEV** | TypeSafe AI's `jev-1.13.0` for every AI seat | `TYPESAFE_API_KEY` in the app server environment |

### LLM players and coaching

```bash
npm run app -- /absolute/path/to/game --player-runtime codex
# Alternatives: --player-runtime claude or --player-runtime grok
```

`--player-runtime` selects the CLI integration. Choose **LLM** in the lobby to use it for opponents. The same integration can provide coaching in local-policy or JEV games. Runtime compatibility and isolation are checked before use. Grok's player integration is currently unsupported on Windows. Provider authentication, model access, and usage limits apply.

With the Codex runtime, LLM players use the Sol model family (falling back to `gpt-6.1-sol`) at low reasoning effort, and coaching uses Sol at medium effort. These are operational defaults, not a claim that Sol plays better poker. Coaching's opponent range estimate is an uncalibrated heuristic built only from actions visible before the decision, so treat simulated equity as a rough guide rather than a solver result. Pot odds and required-equity thresholds are public price arithmetic; neither establishes action EV. Local policy v3 raises on the river only for value, so it never bluff-raises there; LLM bluff and persona frequencies are likewise uncalibrated. Do not generalize either to real opponents.

### JEV players

Set `TYPESAFE_API_KEY` in your shell before starting the app, then select **JEV 플레이어 (테이블 전체)** in advanced settings. If the app is already running, stop it and relaunch it from that environment. `npm ci` installs the pinned JavaScript SDK; Python is not required.

Each request contains only the acting AI's own cards and public table state, using seat aliases. Other seats' hidden cards, participant names and IDs, chat, and intent notes are excluded. JEV chooses among legal action and amount candidates, and the app samples the action from the candidate probabilities. Failed requests wait for explicit recovery instead of silently switching to local policy. Coaching still uses the optional LLM integration or factual feedback.

## Play with friends

Open an online session from the lobby and share its **participant join link**. The public listener uses port **8899** by default. Players on the same reachable LAN can join; internet access requires your own networking and HTTPS setup. Share join links, not the private host URL.

Spectators do not occupy engine seats. The host chooses what they are shown when the session opens: **all cards** (the default; every hole card live) or **public cards only** (the board and what a showdown reveals, as a player sees them). The choice covers eliminated players, an eliminated host and anyone who joins after the game starts, and does not change once the room is open. Choose public cards only when you play in the same room. Seats are assigned randomly for each new game. Multiplayer games are started and resumed through the app.

The default connection is HTTP. Public-host, port, and TLS configuration are covered in the [operations guide](docs/operations.ko.md#시작하기).

### Host remotely from an always-on server

Run the app on an always-on machine such as a Mac mini and host games from any device's browser with a **password login**. The remote host listener is opt-in and HTTPS-only; pairing it with a private network such as Tailscale is recommended. A step-by-step deployment guide is in [docs/deploy-mac-mini.ko.md](docs/deploy-mac-mini.ko.md), and an options summary in the [operations guide](docs/operations.ko.md#상시-서버와-원격-호스트) (both Korean).

## Play → review → practice

1. **Play:** choose cash training or a tournament, set the pace, and record your thinking with an action note.
2. **Review:** open completed hands from the log and inspect their replays and feedback. Card visibility follows saved showdown and replay settings; exports include only showdown cards.
3. **Practice:** revisit supported spots in the study room and work through drills. Profiles and history belong to the store selected at startup.

Open or stop the independent study service for an existing store (run from the repository root, with the path in quotes):

```bash
node tools/study-service.js open '/absolute/store'
node tools/study-service.js stop '/absolute/store'
```

The study room's **Play history** opens completed hands from managed sessions, including completed hands in an unfinished game. Replays start in **My perspective**, hiding opponents' cards, future actions and results. Use **Full review** to reveal only what the saved disclosure policy allows, or jump to your own decisions. Browsing does not pause a running game. Legacy archives are not supported yet; archived coach feedback is not shown.

If an older study service is running, stop it with `node tools/study-service.js stop '/absolute/store'`, then open the study room again. Reopening alone reuses the existing service.

The study room suggests one explicit next step from your verified summary: due review, a delayed retest of a completed assessment, practice on an observed leak, or a fresh assessment. Nothing starts until you press the button, and it never replaces a run in progress. Practice is not a measured run; only assessments and retests are. When few game decisions can be compared directly with the reference, it says so and suggests more fixed-100BB cash-training games, which may add comparable preflop examples but does not guarantee coverage or improvement.

New sessions use preflop reference v3: opens, facing an open and facing a 3-bet at 80–150BB for 2–9 players, plus push/fold and calling a shove at 15BB or less (earlier sessions keep reference v1/v2). Unsupported spots are not treated as solved. Scores and frequency comparisons do not establish profitability or poker skill. See the [training data notes](training/data/README.md) for coverage and provenance.

The study room's **play report** counts frequencies and patterns to look at over every finished hand (tournaments, LLM and multiplayer games included): entries and raises by table size, your actions against what the v3 reference does with the hands you actually held, entries at ten big blinds or less that were not all-in, open limps, and, for decisions where a call ends the betting, required equity against an estimated equity. It is not a score and feeds no goal, review queue or assessment. The estimated range is uncalibrated, and a pattern is not an established mistake. The luck of the cards dealt after the last bet is shown separately; a per-100-hands figure exists only for cash training played alone against the same local policy at one table size and depth, from 200 hands. The same patterns reach the in-game coach and the final review: the coach explains a decision a check caught first and passes a plain preflop fold in one sentence.

The lobby's **training session** button sets the form to cash training · local policy · 6 players · 100BB · fast pace · 50 hands in one click (AI cards shown at showdown and in replays; favourable deal and self-modelled opponents off). Hands played alone with it build up the comparable population behind the per-100 figure above, and the lobby and the play report show how many comparable hands there are out of 200, with the table size, depth and policy version (from 200 hands the line points to the per-100 figure). It is a hand count, not a measure of skill. The lobby line appears only in the lobby opened on this computer. The button only fills existing fields, so new-game defaults, resumed games and same-setup restarts are unchanged; it cannot be chosen while a multiplayer session is open or in play.

The study room and the play history open the **solver lab**. Its main uses:

- **Solve a spot**: choose a table size (3–9), a single-raised or 3-bet pot, the positions, the line on the earlier streets, a board and a bet-size setting, and solve the flop, the turn or the river. A 13×13 matrix shows each hand's action frequencies; follow an action to browse the tree node by node, with strategies and values in big blinds. **Range editing** lets you change either player's starting range on a 13×13 grid, hand by hand (weights 0, 25, 50, 75 or 100%), and solve the result as a new spot. A solve of an edited range is about the range you set, not the reference or a real opponent, and edited ranges are not saved. On a chip-EV turn or river spot solved without a bot you can also set a decision node's action frequencies, lock them (**node locking**; the strongest hands are filled first) and solve again. Flop and tournament spots do not have this.
- **Three-way pots**: for a pot where one player opens, one calls and the big blind calls, choose three "players left in the pot" and solve the flop, the turn or the river (chip EV or tournament). Only the starting stacks and tree sizes it takes are solved, within this computer's time and memory limits; beyond them it says why and does not start. A three-way solve is not guaranteed to converge and is one of several approximate solutions; the trainer, my hands, node locking and tournament analysis do not use it.
- **Preflop**: solve a game of 2–9 players with 15–100BB per seat (no big-blind ante, or 10–100%) in chip EV or with ICM for a prize structure (winner-take-all is chip EV). Three or more players need the three-way all-in table in your user cache (without it the screen shows the command that builds it). From a chip-EV result that reached its goal, the ranges of two seats that see a flop can start a postflop spot.
- **Trainer**: get one decision "as it comes up when the model plays itself" on the solved spot, choose an action, and see the model's frequency and the value gap between actions. The "this window" summary lives in that tab only. Some answers on preset spots are also kept in the study service's trainer records (`.training/lab-trainer.json` and `.training/lab-trainer-flop-icm.json`), which the tab's "saved trainer record" summarises: the flop and tournament ($EV) answers of the second file have trends of their own, apart from those of the first.
- **My hands**: from a hand in the play history, solve your own flop, turn and river decisions of single-raised and 3-bet pots that were heads-up from the flop, and compare what you did. Your opponent's actual cards are never used. A decision is not solved, and says why, when the record up to that decision disagrees with the engine's rules in any row, or when the hand was saved under the earlier rules version.
- **My tournament**: start the analysis of a finished tournament and it solves your decisions one by one, works out the chips and prize money each gave up and adds them up. Each decision is written to `.training/solver/analysis/v1/`, so a stopped run goes on from there, and values are shown when you press to see the results. Decisions that cannot be solved are counted apart, with the reason.
- **Library**: solve common heads-up flop situations ahead of time over representative flops, and read how often each side bets and what it is worth over the whole situation in one report. Pick a bundle in the tab and solve it (the base bundle is 15 situations with 49 flops each, 735 solves, and takes several hours), or bring in a file exported on another computer with `node tools/solver-library.js import <file>`. A report is an estimate from representative flops of a simplified game's approximate solutions, and the values of a file you bring in are not solved again. A value that had to be estimated, because an action the range seldom takes has none, is shown with how far off it may be, and is left out when that is over 3% of the starting pot.

Solutions come from a solver (discounted CFR) in this repository, written in plain JS with only the hot loops of chip-EV flop solves in WebAssembly, and run in a separate process that the study service starts: heads-up, about a second for a river, seconds to tens of seconds for a turn depending on the bet sizes, and from ten-odd seconds to a few minutes for a flop depending on the stack and the bet sizes, with up to several GB of memory. Postflop starting ranges are estimates from the v3 reference and a public-action heuristic (uncalibrated), or the ranges you edited, or those of a solved preflop result. A heads-up postflop solve shows how far it is from equilibrium, its exploitability; a three-way solve shows instead what each player could gain by changing strategy alone. Values are in chips (big blinds); spots and preflop solves that use ICM are in prize-equivalent big blinds (winner-take-all is chip EV), and a tournament analysis reports both the chip loss and the loss in prize money, in prize-equivalent big blinds with its share of the whole prize pool. The lab feeds no score, goal, review queue, assessment or play report. The files the lab writes of its own are the two trainer answer records, the tournament analysis records, caches of preflop results and of the factors of solves with four or more players, and the library of precomputed flops; only the lab and its commands read them (they are not a proof of skill, winnings or a GTO answer). Its ranges are reference-chart content, though: showing them is recorded as a chart view (opening the range editor too; a spot made from solved preflop ranges reads no reference and records none), and the lab hides ranges and solve results while an assessment, retest or transfer run is open.

When a game ends, the host's final screen offers a **review of this game**: up to five of its compared preflop spots asked again, each answer followed by the reference. Each answer records its spot as a chart view in the study record before the reference is shown. While an assessment, retest or transfer run is open (or a study-room answer is unfinished) the quiz neither opens nor takes answers, and no reference is shown. Answers are not saved as scores, but when the spot and hand are a mistake-bank item of the v3 reference that the study room counts as due for review, the answer counts as one review of it and moves its next review time — once per game and question. Spots from the older v1/v2 references (whose raises are graded by size) are shown but not recorded as reviews.

To observe a learner's change under rules fixed in advance, use the consented, sealed-schedule evaluation (`npm run learning-eval -- enroll --store /absolute/store --consent`). Its result is a personal observation of agreement with the heuristic reference, not evidence of a coaching effect, skill or profit. See [learning effect evaluation](docs/implementation/learning-effect-evaluation.md) (Korean).

## How it works

```text
Browser lobby & table
        │
   App service ─── Game loop ─── Poker engine
                       │
                       ├── Local policy / LLM CLI / JEV
                       └── Session records ─── Study service
```

The app hosts one game loop at a time. The loop owns decisions, persistence, coaching, and completion; a separate study service owns post-game learning. The controlling agent is not part of the per-action loop.

Sessions are stored locally. LLM and JEV modes send permitted decision context to the selected provider. Keep private store files and host tokens private. Before upgrading or rolling back an active game, follow the [recovery guide](docs/operations.ko.md); preserve existing records and use a compatible version to roll-forward.

## Documentation

Some technical guides are currently in Korean.

| Guide | Contents |
| --- | --- |
| [Architecture](ARCHITECTURE.md) | Engine, app, relay, runtime, and persistence boundaries |
| [Operations and recovery](docs/operations.ko.md) | Legacy CLI, diagnostics, shutdown, resume, and recovery |
| [Start-game skill](.agents/skills/start-game/SKILL.md) | Agent-assisted launch workflow |
| [Training data](training/data/README.md) | Heuristic reference coverage and provenance |
| [Learning effect evaluation](docs/implementation/learning-effect-evaluation.md) | What the metrics mean, their limits, and the pre-fixed evaluation procedure (Korean) |
| [JEV design](docs/implementation/jev-player-design.md) | Provider contract and failure handling |
| [JEV validation](docs/implementation/jev-player-validation.md) | Automated and real-provider verification |

## Contributing

Bug reports and focused pull requests are welcome. Include reproduction steps, OS and Node.js version, and opponent mode. Remove API keys, host URLs, tokens, and private game records from shared materials.

```bash
npm ci
npm run test:ci
npm run benchmark:policies
```

Run individual tests with `node --test test/<file>.test.js`. Browser journeys are available through `npm run test:lobby:browser`, `npm run test:multiplayer:browser`, and `npm run test:ui:browser`. They require browser tooling; multiplayer checks also need a reachable LAN IPv4 address. See the [CI workflow](.github/workflows/test.yml) for the browser installation used in automation.

Regular CI does not call the JEV API. The opt-in [live JEV journey](test/browser/jev-live-play.mjs) uses a temporary store and requires provider credentials.

## License

[Apache License 2.0](LICENSE).
