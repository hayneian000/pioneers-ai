# Cap raise and transport retry notes

Date: Dec 7, 2026. Approved by Ian Dec 7, 2026 evening: raise the
routine cap, then retry with exactly one live game.

## The raise

- Routine decision calls: 1024 to 2048 output tokens. Negotiation
  calls were already 2048, unchanged. Nothing goes to 4096.
- Why: live game p-20261206-001 had 62 finishReason 'length'
  failures, 52 at the 1024 cap and 10 at 2048. Spark worst with 46,
  DeepSeek 16, Haiku 0. Those failures produced 10 fallbacks (2
  setup, 8 build). The Phase 2 raise-to-2048 trigger was met.
- Cost tradeoff: a failed call can now burn up to 2048 output tokens
  instead of 1024, and output tokens are the expensive ones. The
  $2 hard fuse per game is unchanged and is the cost control.
- What changed: DECISION_MAX_TOKENS in src/agents/agent.ts (1024
  to 2048), DEFAULT_MAX_TOKENS in src/agents/openrouter.ts (1024
  to 2048), comments in src/agents/types.ts, tests in
  tests/agents.test.ts, tests/driver.test.ts, and
  tests/openrouter.test.ts, plus this note and the README update.
  Phase 2 and Phase 3 notes are historical records of what those
  runs used; they are not rewritten, they are superseded by this
  note for all runs after Dec 7, 2026.

## Transport retry

- One re-attempt on a bare transport error only, in
  OpenRouterProvider.complete in src/agents/openrouter.ts.
- Why: game p-20261206-001 aborted at turn 40 after 27m13s on a
  bare 'fetch failed' with no HTTP status. A single re-attempt
  would likely have saved that game.
- Scope: fetch() throwing a transport error (TypeError, 'fetch
  failed', network, ECONNRESET, ETIMEDOUT, EAI_AGAIN, 'socket hang
  up', undici). One retry, after a 500 ms pause. If the retry also
  fails, the error propagates and the runner saves a partial record.
- Never retried: HTTP error responses (4xx/5xx), cost-fuse trips,
  engine errors, and provider error bodies. Those are not
  transport errors.
- Tests: tests/openrouter.test.ts now covers retry-then-success,
  give-up-after-one-retry (exactly two fetch attempts), and
  no-retry-on-402.

## Retry game

- Game id p-20261207-001, seed 20261207-001, new record, does not
  overwrite p-20261206-001. That partial game stands as is.
- Seats rotate from game 001 (DeepSeek, Spark, Haiku; Gemini and
  Luna sat out). This game: seat 0 Gemini 3.8 Flash, seat 1 GPT-5.6
  Luna, seat 2 DeepSeek V4.1 Flash. Spark and Haiku sit out.
- Hard fuse $2 for the retry game (spike cost $0.00139 already
  spent is subtracted by the runner, so the game fuse is $1.9986).
  No new spike: the spike already passed. Run to a winner or to
  the 150-turn fuse. If it aborts again on a network error, save
  the partial record and stop. Do not start another game.
- Cost risk, stated in scripts/live-run.ts: Gemini is the most
  expensive model in the lineup ($0.83 in / $4.12 out per 1M
  tokens), so the $2 fuse may trip before a winner.
