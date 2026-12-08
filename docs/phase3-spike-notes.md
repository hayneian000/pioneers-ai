# Phase 3 spike notes - first live game (partial)

Date: Dec 6, 2026 evening PT (run Dec 7, 2026 05:59-06:27 UTC).
Status: Spike passed. One live game started, ABORTED at turn 40 of an
unfinished game on a network error (`fetch failed`), partial record
saved. No winner. Local only, no GitHub push.
Hard fuse for spike + game: $2.00. Spent $0.18179 combined, under the fuse.

UPDATE Dec 7, 2026: the routine cap in this run was 1024. Ian
approved raising it to 2048 and retrying with one live game. See
docs/cap-raise-notes.md. This note is the historical record of the
1024-cap run; it is not rewritten.

## What was wired in

- `src/agents/openrouter.ts` - OpenRouterProvider behind the existing
  ProviderAdapter interface. OpenAI-compatible /chat/completions, tools
  in OpenAI function format, tool_choice always "auto", usage
  { include: true } so OpenRouter returns usage.cost. Cost comes from
  usage.cost when reported, otherwise from the catalog prices in the
  same file. Same five-model lineup and prices as Werewolf. The
  provider takes maxTokens from the request (1024 routine, 2048
  negotiation) and never overrides it to 4096; the default when a
  request sets no cap is 1024, not 4096. Provider errors are scrubbed
  at the source with scrub.ts before they are thrown, so a 402-style
  error URL carrying a key ID never reaches a record, a diagnostic, or
  a log. The key is passed per call only; the class never logs it,
  never persists it, never puts it in an error.
- `src/agents/openrouter.ts` also holds FuseProvider (shared across
  seats, fuse on the run total) and CostFuseError. The fuse checks
  before a call (spend plus a conservative estimate of the next call
  must stay under the limit, so a call is never started when it would
  predictably exceed the remaining budget) and after a call (spend
  over the limit stops the run instead of starting another call).
- `src/agents/index.ts` - exports the live provider, the fuse, and the
  model catalog. `src/agents/types.ts` comments updated: the mock is
  no longer the only provider.
- `tests/openrouter.test.ts` - 13 offline tests with stubbed fetch:
  wire shape, maxTokens honored (1024 and 2048, default 1024),
  catalog cost fallback, malformed tool-call JSON, key-free errors,
  error scrubbing (a fake 402-style error URL carrying a key ID comes
  out redacted, as does a fake sk- key echoed in an error body), the
  five-model lineup, and fuse trips (post-call and pre-call, with the
  pre-call trip never starting the inner call). 121 tests total, all
  green (was 108). tsc clean.
- `scripts/live-run.ts` + `scripts/run-live.py` - spike and game runner,
  following the Werewolf pattern exactly. run-live.py obtains the
  OpenRouter credential surrogate from authd, shows key headroom via
  key-info first and refuses to start if that fails, and passes the
  key only as a transient environment variable of the child process.
  The game runs through the real Phase 2 driver (runGame), not a
  separate scripted path. On any abort (fuse trip or other error) the
  runner saves a partial record and summary marked partial, then exits
  non-zero. vite-node was already available via vitest, so no new
  dependency was added.
- Key headroom before the run: $11.34 remaining of the $40 limit.

## Step 1 - Spike: PASSED

Cheapest model first (DeepSeek V4.1 Flash), 2 live calls, 6.9 seconds.

- Isolation checks (offline, before any live call): passed, 0 failures.
  Build prompts for all three seats never contain another seat's hand
  composition or dev card type and id; trade prompts never contain
  another seat's hand composition. One fix during the spike: the first
  version of the trade check asserted an exact wheat count that setup
  resources had already changed, so the check now reads the counts
  from the actual hands, like the build check does.
- Setup call: place_settlement, vertex 15, road 17, 3,365 in / 674 out
  tokens, $0.000751, finishReason 'tool_calls', maxTokens 1024.
- Trade call: send_message plus propose_trade (1 ore for 1 wood),
  6,618 in / 647 out tokens, $0.000643, finishReason 'tool_calls',
  maxTokens 2048.
- Spike total: 2 calls, 9,983 in / 1,321 out tokens, $0.001394.

## Step 2 - One live game: p-20261206-001 (PARTIAL, aborted turn 40)

Record: runs/p-20261206-001.json. Summary:
runs/p-20261206-001-summary.json. Both marked partial in the summary.

- Seats and models (recorded): 0 DeepSeek V4.1 Flash, 1 Muse Spark
  1.3 Contributor, 2 Claude Haiku 5.5. Sit-outs: Gemini 3.8 Flash and
  GPT-5.6 Luna (the two most expensive models; mock games ran 400 to
  770 calls, so they would have put the $2 fuse at risk). Seeded
  random board, seed 20261206-001.
- No winner. Aborted at turn 40 (of 150 max) after 27 minutes 13
  seconds, when a provider call failed with a bare `fetch failed`
  network error. That is a transient network failure, not a cost
  fuse trip (spend was $0.18 of the $2 fuse) and not an engine or
  driver error. The abort path worked as designed: the partial record
  and summary were saved, then the runner exited non-zero. The
  background session was then lost to a runtime restart, which also
  wiped the ephemeral log in /tmp; the saved records in runs/ are the
  authoritative evidence.
- State at abort: public VP [2, 2, 5], seat 2 (Haiku) leading. 41 dice
  rolls, 11 player trades executed, 4 bank trades, 13 roads, 1
  settlement, 3 dev cards bought, 3 dev cards played, 6 robber moves
  with 6 steals, 3 discards.
- Trading worked: 110 messages (35 / 39 / 36 by seat), 35 offers, 10
  counters, 11 accepted, 17 rejected, 4 bank trades. Negotiation is
  not broken: offers are being made, countered, accepted, and
  rejected in roughly even measure.
- Fallbacks: 10. Setup 2 (both seat 1 Spark, place_settlement, all 4
  attempts hit the 1024 cap with finishReason 'length'). Build 8
  (seat 0 DeepSeek 3, seat 1 Spark 5), each after 4 failed attempts.
  The deterministic fallbacks kept the game moving; no step ever
  hard-failed.

## Cost - the spec projection roughly HOLDS on cost, misses on calls

- Game total to the abort: $0.18039 over 320 calls, 1,064,626 input /
  233,702 output tokens. That is 8.0 calls per turn and $0.00451 per
  turn. Projected at that rate: a 100-turn game is about 800 calls
  and $0.45; a 150-turn fuse game is about 1,200 calls and $0.68.
- Spike + game combined: $0.18179, far under the $2.00 fuse.
- The spec projection was $0.25 to $0.80 per game at 90 to 180 calls.
  The cost range holds (projected $0.45 to $0.68 lands inside it), but
  the call count does not: 8 calls per turn is 3 to 4 times the
  spec's 1 to 2 calls per turn. The cost held anyway because the
  per-call cost on the three cheapest models is low (about $0.00056
  per call) and input tokens dominate. A Gemini seat would change
  this: Gemini output at $4.12 per 1M tokens is 20 times DeepSeek's.
- The mock's 400 to 770 calls per game was the better call-count
  predictor; the live rate is higher still because retries multiply
  failed steps (each fallback burns up to 4 attempts).

Per seat (to the abort):

| Seat | Model | Calls | In | Out | Cost |
| --- | --- | --- | --- | --- | --- |
| 0 | DeepSeek | 104 | 361,206 | 69,157 | $0.07129 |
| 1 | Spark | 110 | 308,247 | 123,780 | $0.04920 |
| 2 | Haiku | 106 | 395,173 | 40,765 | $0.05990 |

- Spark produced the most output tokens (123,780) and the most
  failures. Haiku produced the least output (40,765) and no length
  failures, but the most trade diagnostics (see below).
- Trade calls dominate: 52 to 61 of each seat's calls were at the
  2048 negotiation cap, 26 to 49 at the 1024 routine cap.

## Diagnostics - the 1024 routine cap did NOT hold

- 98 diagnostics total: 71 no_tool_call, 14 malformed_args, 11
  wrong_tool, 2 rejected.
- 62 finishReason 'length' failures: 52 at the 1024 cap, 10 at the
  2048 cap. By model: Spark 46, DeepSeek 16, Haiku 0. By step:
  place_settlement 8, build 43, discard 1, trade 10.
- Spark is the worst hit: all 8 setup length failures and 36 of the
  build length failures are Spark, and its output tokens run past the
  cap (1,057 to 1,070 reported against a 1,024 cap, because OpenRouter
  counts reasoning tokens in completion tokens). DeepSeek hit the
  1024 cap 16 times, including the spike-passing model failing build
  calls it passed in the spike. Haiku never hit a length failure.
- The Phase 2 decision-2 trigger is met: live games show repeated
  length failures at 1024. The notes said to raise the routine cap
  to 2048 in that case. That change was NOT made mid-game (the task
  authorizes the 1024 cap for this run); it is the first open issue
  below, for Ian to approve before the next batch.
- Trade diagnostics (44, from the ledger): Haiku accounts for 24 of
  them, mostly wrong_tool (11) and malformed_args (13). The pattern
  is Haiku calling accept_trade or end_trading when no offer is
  pending, or proposing with bad args. The diagnostic's "expected
  send_message" wording is misleading here: those are legal trade
  tools used at the wrong time, and the trade driver records the turn
  as a failed attempt when it produces nothing accepted. The
  diagnosis is real (the turn wasted a call), but the expected-tool
  label should name the trade window, not send_message.
- Two rejected attempts: seat 2 tried to play a dev card it does not
  hold ([engine] Seat 2 does not hold dev card 0), and a counter
  with no pending offer. Both are model errors caught by validation,
  not engine bugs.
- One cosmetic inconsistency: driver diagnostics carry the model
  label ('Muse Spark 1.3 Contributor') while ledger trade
  diagnostics carry the model id ('meta/muse-spark-1.3-contributor').
  The record mixes the two; normalize to one before any aggregator
  reads them.

## Isolation

- No leak observed. The spike isolation checks passed offline, and
  the game transcript shows each seat acting only on its own hand:
  seats propose trades for resources they hold and ask for resources
  they lack, with no sign of another seat's hidden hand or dev cards
  in their messages. One caveat from Phase 2 still applies: this is
  prompt construction plus the transcript, not a review of
  provider-side caching, and no shared transcript exists between
  seats (each seat has its own agent instance and history).

## Balance

- No conclusion possible from a partial game. VP [2, 2, 5] at turn 40
  says Haiku is ahead, not that any seat or model is dominant. The
  spec's balance check (stop and retune if one seat wins more than 50
  percent in the first 5, or more than 1 in 5 games hits the turn
  fuse) needs finished games before it means anything. VP progress is
  slow: [2, 2, 3] at turn 20, [2, 2, 5] at turn 40, which is
  consistent with build fallbacks eating turns, not with a broken
  economy (11 trades executed, 13 roads built).

## Public-repo hygiene

- Grep over runs/ before reporting: zero matches for key/token/URL
  query/email patterns, zero URL queries in the saved records. The
  scrubbed-error tests cover the 402 key-ID case.
- Em dashes: 9 of the 110 model chat messages contain em dashes
  (DeepSeek trade talk), plus one diagnostic textPreview. Those are
  verbatim model output in the saved record, left unedited so the
  record stays true evidence. If run records are ever published, the
  em dashes in model chat need a decision: normalize at record-build
  time, or keep verbatim. No em dashes in code, docs, or tests.
- No Catan branding beyond the pre-existing spec discussion and
  "Catan-compatible" wording.

## Open issues for the next batch

- Raise the routine cap? The 1024 trigger from Phase 2 decision 2 is
  met (52 length failures at 1024, Spark worst). Options: routine
  1024 to 2048, or keep 1024 and accept the fallback rate (the game
  still progressed, at the cost of up to 4 attempts per failed step).
  Needs Ian's approval; it changes cost per call, so re-measure
  after. Do not change it silently mid-batch.
- Retry the aborted game? This task authorized exactly one live game
  and no second game, so the abort stands as the result. A fresh
  attempt would be a second game. If Ian wants a finished game 001,
  that is a new authorization, and it should reuse the same seed so
  the board matches this partial run.
- Network resilience: the run died on one bare `fetch failed` with no
  retry. The driver retries rejected tool calls but not provider
  transport errors. A small retry (one re-attempt on a transport
  failure, then abort) would have saved this 27-minute game. Add it
  before the next batch, or accept aborts as the cost of live runs.
- Trade diagnostic wording: "expected send_message" mislabels
  wrong-tool trade turns. Name the trade window, not send_message.
- Model label vs id: normalize diagnostics to one form (label, as
  the driver does) before any aggregator reads them.
- Haiku trade discipline: 24 trade diagnostics, mostly accept/end
  calls with no pending offer. Worth a prompt nudge (only call
  accept_trade when an offer is actually pending) if it recurs.
- Em dashes in model chat: decide normalize-at-save vs verbatim
  before any record is published.
- Not done in this task, per the brief: no GitHub push, no record
  aggregator, no leaderboard, no site data, no demo, no second game.
