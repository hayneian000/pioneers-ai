# Pioneers AI

Experiment 003 for AI Plays Board Games (aiplaysboardgames.com).
LLM seats play Pioneers, a Catan-compatible hex trading game, against
each other. We record everything and rank the results.

**[Play the demo](https://hayneian000.github.io/pioneers-ai/)** -
play against two scripted bots on the same rules engine the models
played under, right in your browser, no install.

## Status

Engine, agent driver, and live provider are built, and the first
finished live game is recorded in `runs/` (DeepSeek won at 10 VP in
80 turns). A playable browser demo lives in `demo/` and deploys to
GitHub Pages from this repo; see the Play the demo link above.

Phase 1: the pure deterministic rules engine.

- 3 seats, 19-hex board, seeded random layout per game.
- Setup snake draft, dice and production, robber on 7s, structured
  player trades, bank and port trades, building, 25-card dev deck,
  Longest Road and Largest Army, win at 10 VP, turn fuse at 150.
- Same seed plus the same action sequence reproduces the same game.

Phase 2: agent driver and trading window, mock provider only. No live
LLM calls, no network, no spend.

- Provider interface, mock provider, prompts, tools, trading window
  (max 3 rounds, max 2 messages per seat per round), full-game driver,
  end-of-game record, per-attempt diagnostics, token budgets (2048
  routine and negotiation, routine raised from 1024 Dec 7, 2026,
  see docs/cap-raise-notes.md).
- Structured offers only are binding; chat is non-binding talk.
  Dev-card and robber targets are validated before playDevCard, so a
  bad target never consumes the card.
- Mock games win clean at 10 VP (70 to 129 turns in probes); same seed
  plus same mock script reproduces the same game exactly.
- Public-repo hygiene: provider-facing text is scrubbed at the source
  (no keys, key IDs, tokens, or emails in records or diagnostics).

Phase 3: live OpenRouter provider, spike, then one live game (partial).
See docs/phase3-spike-notes.md.

- OpenRouterProvider behind the ProviderAdapter interface, same
  five-model lineup and catalog prices as Werewolf, cost from
  usage.cost with a catalog fallback, provider errors scrubbed at the
  source. Cost-fuse wrapper trips before or after a call that would
  pass the $2 total fuse for spike + game. scripts/live-run.ts and
  scripts/run-live.py follow the Werewolf pattern (key via authd
  surrogate, transient env var only, key-info headroom check first).
- Spike passed: DeepSeek, 2 calls, $0.00139, isolation checks clean.
- One live game p-20261206-001 (DeepSeek, Spark, Haiku; Gemini and
  Luna sat out): ABORTED at turn 40 on a network error (`fetch
  failed`), partial record saved, no winner. 320 calls, $0.18039,
  VP [2, 2, 5]. Combined spike + game $0.18179, under the $2 fuse.
- Main finding: the 1024 routine cap did not hold, 52 length
  failures at 1024 (Spark worst, 46 total), so the Phase 2 raise-to-
  2048 trigger is met. Trading worked (11 accepted trades, 110
  messages). Cost projects to about $0.45 for a 100-turn game,
  inside the spec's $0.25 to $0.80 range, but at 8 calls per turn,
  3 to 4 times the spec's call-count projection.
- Phase 1, 2, and 3 are pushed to GitHub (commits f9a8f0b, 07d3a60,
  041a08b, verified live).

Retry game p-20261207-001, Dec 7, 2026 (Ian approved): routine cap
raised to 2048, one transport retry added to the OpenRouter
provider, seats rotate to Gemini, Luna, DeepSeek (Spark and Haiku
sit out). Hard fuse $2 for the retry game alone. See
docs/cap-raise-notes.md. Result: KILLED by SIGTERM after 57m 33s
with no record saved, because the runner only wrote the record at
game end or on a caught abort. That attempt consumed its
authorization and stands as no record.

Checkpointing and resume, Dec 7, 2026. See docs/checkpoint-notes.md.

- The driver checkpoints every 10 player-turns (turn boundaries
  only) and keeps the latest checkpoint for a SIGTERM/SIGINT handler
  that saves it synchronously and exits cleanly. A checkpoint holds
  the full engine snapshot (including RNG state), trade ledger,
  agent histories and usage, fallbacks, diagnostics, and fuse state.
- `runGameFrom` continues a checkpointed game without replaying the
  setup draft. Resume is manual only:
  `python3 scripts/run-live.py resume --checkpoint=runs/<id>.checkpoint.json`.
  No auto-resume.
- Mock kill-and-resume test: a mock game killed at turn 10 resumes
  to the identical record as an uninterrupted run (same winner, VP,
  turns, events). No divergence found.

Retry game p-20261207-002, Dec 7, 2026 (Ian approved): same lineup
as the killed retry (Gemini, Luna, DeepSeek; Spark and Haiku sit
out), new seed, hard fuse $2 for the retry game alone, with
checkpointing on. Result: CLEAN WIN for DeepSeek V4.1 Flash (seat 2)
at 10 VP in 80 turns, 71m 47s. Final public VP [5, 6, 10]. Game
cost $1.58762, combined with spike $1.58901, under the $2 fuse.
790 calls (Gemini 276, Luna 276, DeepSeek 238); Gemini cost
$1.21094, 76 percent of spend. 27 accepted trades, 274 messages.
31 length failures at the 2048 cap, all DeepSeek build calls with
no tool call, plus 7 rejected attempts (Gemini 4, DeepSeek 3); 5
build fallbacks, all DeepSeek. Checkpoints written every 10 turns,
last at turn 80; no kill, no resume needed.

## Run it

Requires Node 18 or later.

```bash
npm install
npm test
npm run build
```

- `npm test` runs the test suite with vitest.
- `npm run build` runs `tsc --noEmit`.

## Layout

- `src/engine/` - the rules engine: seeded RNG, board generation and
  geometry, game state, trades, dev cards, titles, win checks,
  per-seat views, and the full game record.
- `src/agents/` - the agent package: provider interface and mock
  provider, prompts, tools and dispatch, legal-action helpers, trading
  window, full-game driver, end-of-game record, secret scrubbing,
  runner checkpointing and resume.
- `tests/` - board tests, engine tests, a full scripted game test, and
  the Phase 2 agent, trading, validation, and driver tests, plus
  checkpointing and resume tests, all deterministic, no network, no
  LLM calls.
- `demo/` - the self-contained playable demo (static HTML, CSS, and
  JS, no build step), deployed to GitHub Pages by
  `.github/workflows/pages.yml`. `scripts/sim-demo.mjs` runs headless
  bot-vs-bot games against the demo engine as a smoke check.
- `docs/00-spec.md` - the Experiment 003 spec, copied from the goal files.
- `docs/phase1-notes.md` - decisions and ambiguities found while building
  Phase 1.
- `docs/phase2-notes.md` - decisions and ambiguities found while building
  Phase 2.

## Docs as system of record

`docs/` is the system of record. Keep plan docs current in the same
branch as the code they describe. `src/engine/` is the stable core.
Agent and UI work in later phases must not redesign the engine.
