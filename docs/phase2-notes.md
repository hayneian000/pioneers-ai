# Phase 2 notes

Date: Dec 6, 2026. Agent driver and trading window, on top of the Phase 1
engine. No live LLM calls, no network, no spend. All provider calls go
through a deterministic mock provider. Local only: do not push without
review (see AGENTS.md). Public repo: follow the Axis and Allies
standards in AGENTS.md (no secrets anywhere, scrub provider errors at
the source, no invented moments, Pioneers name only, no em dashes).

UPDATE Dec 7, 2026: the routine cap in this phase was 1024. Ian
approved raising it to 2048 after live game p-20261206-001. See
docs/cap-raise-notes.md. This note is the historical record of the
1024-cap phase; it is not rewritten.

## What was built

- `src/agents/types.ts` - provider interface, transcript, tool
  definitions, usage accounting (with a trade breakout and
  callsByBudget), chat message and pending-offer types, attempt
  diagnostics (same shape as the Werewolf vote diagnostics fix, plus
  the output-token cap per attempt).
- `src/agents/scrub.ts` - secret scrubbing for the public repo. Redacts
  URL query strings, sk- style keys, Bearer tokens, key/token/secret
  assignments, Authorization headers, email addresses, and long opaque
  runs. Applied at the source: diagnostics are scrubbed when built,
  chat messages and fallback reasons when the record is built. Tests
  use obviously fake markers (the word FAKE, short made-up values),
  never a realistic key, token, or key ID, even as a fixture.
- `src/agents/legal.ts` - legal-action helpers over the engine's public
  API: setup placements (scored best-first, see decision 5), builds,
  bank and port trades, robber targets, dev-card validation. Every
  helper mirrors an engine check; the engine remains the final
  authority. `validateDevPlay` is the gate that stops a bad Knight or
  Road Building from reaching `playDevCard` and consuming the card
  (Phase 1, item 10).
- `src/agents/tools.ts` - tool definitions and dispatch for
  place_settlement, discard_cards, move_robber, propose_trade,
  counter_trade, accept_trade, reject_trade, trade_with_bank,
  build_road, build_settlement, build_city, buy_dev_card, play_dev_card,
  send_message, end_trading, end_turn. Dispatch validates shape
  (bad_args) and targets before calling the engine. There is no
  roll_dice tool: the driver auto-rolls (decision 1).
- `src/agents/prompts.ts` - prompt builders. Every prompt is built only
  from the seat's own SeatView plus the legal options the driver
  computed for that seat and the public trading-window messages. Every
  prompt carries a machine-readable STATE block (Seat, Turn, Stage,
  Hand, My VP, Public VP, Robber hex, Other hand counts, My dev cards,
  Dev card counts, Longest road, Largest army, Knights) that the mock
  provider parses. Setup lines list adjacent hexes (resource and
  number) so a seat can judge a placement.
- `src/agents/agent.ts` - `PioneersAgent`: one provider round-trip per
  act (setup, discard, robber, trade, build), private history windowed
  to the last 4 turns, usage totals plus a trade breakout. Token caps:
  1024 for routine decisions, 2048 for negotiation (decision 2). The
  cap used per call is recorded in usage (callsByBudget) and in every
  attempt diagnostic.
- `src/agents/mock.ts` - `MockProvider`: deterministic, one instance per
  seat, handler closes over that seat's scripted behaviour. The default
  handler parses the STATE block and picks a legal tool call: best
  setup placement, first legal robber target, discard in resource
  order, first trade idea, accept a pending offer only when it can pay
  and wants what it receives, first legal build (city, then settlement,
  then road, then dev card), play a playable dev card first, bank-trade
  only when the trade immediately unlocks a build. Tool-call ids are
  per provider instance, so two games with fresh providers are
  byte-identical. Fixed usage per call (100 in / 20 out), cost always 0.
- `src/agents/trading.ts` - `TradeLedger` and `runTradingWindow`,
  following the Werewolf debate window shape: round-robin turns, token
  budget per seat per window (6000), strikes for fully-rejected turns.
  Spec caps enforced: max 3 negotiation rounds per turn, max 2
  messages per seat per round, then the window closes. At most one
  pending offer at a time. Chat is public and non-binding; only a
  structured offer the engine validates and executes moves resources.
- `src/agents/driver.ts` - `runGame`: setup snake draft, then per player
  turn auto-roll, discard on a 7, robber move on a 7, trading window,
  build and dev-card phase, end turn, repeat until 10 VP or the
  engine's 150-turn fuse. Retries with error feedback, then
  deterministic fallbacks that are recorded, never hidden. Build-phase
  bank trades are logged to the trade ledger, same as window bank
  trades (decision 6).
- `src/agents/record.ts` - `buildGameRecord`: the engine record plus
  trading-window messages and the trade log, per-seat usage, model
  labels, and fallbacks. The cost note says in plain text that all
  costs are mock.
- `src/agents/index.ts` - public exports.
- `tests/agents.test.ts` (24 tests) - prompt isolation, mock behaviour,
  token budgets, diagnostics, secret scrubbing.
- `tests/legal.test.ts` (19 tests) - robber and dev-card target
  validation before playDevCard, offer shape validation.
- `tests/trading.test.ts` (17 tests) - window caps, offer binding and
  counters, gift and invalid offer rejection, bank and port trades.
- `tests/driver.test.ts` (7 tests) - setup draft, full mock game,
  reproducibility, fallbacks, robber-block production end to end.
- `tests/helpers.ts` - shared setup and turn-advance helpers.
- Phase 1 engine tests (42) still pass untouched: 108 tests total.

## Decisions and spec ambiguities

1. **The driver auto-rolls the dice; there is no roll_dice tool.**
   Dice are pure seeded RNG with no decision in them. A tool call per
   turn would spend about 60 to 80 calls per game on nothing, and the
   spec itself lists auto-roll as the option to decide in Phase 2.
   The driver calls `rollDice()` directly and records the result in
   the engine events, which the record already carries.
2. **Token budgets: 1024 routine, 2048 negotiation, never 4096.**
   Routine decision calls (setup, discard, robber, build, dev play)
   are capped at 1024 output tokens, negotiation (trading window) at
   2048. The Werewolf lesson: DeepSeek vote calls in game 001 hit the
   4096 cap with no tool call, spending budget on reasoning. 1024
   gives about 2x headroom over the observed successful Werewolf vote
   (501 output tokens). The cap used per call is recorded in
   callsByBudget and in every attempt diagnostic (maxTokens), so a
   failure at exactly the cap with finishReason 'length' is
   diagnosable as cap starvation. If live games show repeated length
   failures at 1024, raise that cap to 2048 (still half the old waste).
3. **Setup needs its own tool, place_settlement.** The spec's tool list
   has no setup tool, but setup places a settlement AND a road in one
   engine call, so the driver needs one tool carrying both ids.
   place_settlement is that tool, offered only in the setup window.
4. **Bank trades are allowed in the build phase as well as the trading
   window.** The spec says bank and port trades are "always available
   to the active player, no negotiation needed", so the driver offers
   trade_with_bank in both windows. The mock uses it in the build
   phase only when the trade immediately unlocks a build.
5. **Setup placements are scored best-first, not in vertex order.**
   The first version listed placements in vertex order and the mock
   picked the first, which clustered all six settlements in one board
   corner. On some seeds that corner is all sheep and wheat, so no
   seat ever saw brick or ore and nothing was ever buildable: three
   probe games fused at 2 to 5 VP with zero builds. Scoring by
   distinct resources first (a settlement that only ever produces
   sheep can never build a road), then by dice pips, spreads
   settlements across the board's economy. The list order is the
   mock's pick and the deterministic fallback. After this change plus
   decision 4, three probe games won clean at 10 VP in 70 to 129
   turns, with 13 to 22 accepted trades and 7 to 31 bank trades each.
6. **Build-phase bank trades are logged to the trade ledger.** The
   first version only logged window bank trades, so a probe game showed
   31 engine trade-bank events and 0 trade-log entries. The driver now
   records every build-phase bank trade in the ledger (round 0, kind
   'bank'), so the log matches the engine exactly.
7. **Only one pending offer at a time.** A proposal while one is
   pending is rejected: the table answers the open offer first
   (accept, reject, or counter). The spec does not say this explicitly,
   but parallel open offers would make the negotiation illegible and
   the mock nondeterministic about which offer an accept refers to.
   The active player may propose again once the pending offer is
   answered.
8. **A counter-offer replaces the pending offer and is addressed to the
   active player.** Accepting it executes the exchange in the opposite
   direction (the active player gives the counter's receive and
   receives the counter's give), through the same atomic engine call.
   The active player answers a counter with accept_trade or
   reject_trade, not with a counter of its own.
9. **The trading window budget is 6000 tokens per seat per window.**
   Charged only for round-trips that produced an accepted message, an
   executed structured action, or an end_trading signal, same charging
   rule as the Werewolf debate. The 3-round cap is the main cost
   control; the budget is the backstop.
10. **Dev-card validation happens in dispatch, not just in the driver.**
    `dispatchPlayDevCard` calls `validateDevPlay` before touching the
    engine, so even a direct dispatch with a bad Knight target or a
    disconnected Road Building road keeps the card in hand. The driver
    also computes playable cards with valid targets for the prompt, so
    a well-behaved seat never hits the rejection, but the gate does not
    depend on that.
11. **No engine change was needed.** Everything Phase 2 needs is in the
    engine's public API (seatView, handOf, portRate, legal getters,
    board graph). The one gap found was a record gap in the driver,
    not the engine (decision 6). `grantResources()` was never called
    by the driver; it appears only in tests, as intended.

## Isolation: how it is enforced and tested

- Prompts are built from `seatView()` (engine-filtered) plus
  driver-computed legal options for that seat and public window
  messages. The prompt builder never touches `record()`. The mock
  parses only its own prompt's STATE block.
- Tests assert prompts built for all three seats never contain another
  seat's hand composition (a distinctive wood count) or another seat's
  dev card type and id, and that trade prompts leak neither.
- What is NOT tested yet: a live provider leaking through prompt
  caching or a shared transcript. Mock-only in Phase 2, so there is no
  shared transcript to leak through. A live-provider review must
  re-check this before any real game.

## Public repo hygiene (new in Phase 2)

- No secrets or personal details anywhere: no API keys, key IDs,
  tokens, credentials, emails, or personal info, in code, docs, tests,
  game records, logs, or diagnostics.
- `src/agents/scrub.ts` redacts provider-facing text at the source:
  URL query strings (where the Axis and Allies 402 error carried a key
  ID), sk- style keys, Bearer tokens, key/token/secret assignments,
  Authorization headers, email addresses, long opaque runs.
  Diagnostics are scrubbed when built; chat messages and fallback
  reasons when the record is built. Verified by grep before reporting:
  no fetch, no network calls, no realistic key or token in `src/` or
  `tests/`, no em dashes, only "Catan-compatible" wording.
- The provider interface still carries an `apiKey` field for the later
  live adapters (same shape as Werewolf), but Phase 2 passes only the
  literal 'mock-key' to the mock provider, and no key is stored,
  logged, or read from anywhere.

## Robber-block production (Phase 1 open item, closed here)

- `tests/driver.test.ts` covers it end to end with a seeded roll
  sequence: the robber moves onto a hex, that hex's number rolls while
  the robber is on it, and the test compares every seat's hand before
  and after against the production computed from the board with the
  robber hex excluded. Intervening 7s move the robber away and back.
  The blocked roll is observed and the hands match exactly.

## Not in Phase 2

- Live providers (OpenRouter, Anthropic, OpenAI, Meta). The interface
  is compatible with the Werewolf ProviderAdapter shape, but no adapter
  exists yet.
- Record aggregator, leaderboard, moments, site data, demo.
- Any GitHub push. Phase 1 is committed; Phase 2 is local only until
  reviewed.

## Open for Phase 3

- Wire a live provider and measure real cost per game against the
  spec's $0.25 to $0.80 projection (mock games run 400 to 770 calls
  per game; live calls will cost more per call than the mock's fixed
  100/20).
  The first 5 live games replace the estimate.
- Balance check: stop and retune if one seat wins more than 50 percent
  in the first 5 (first-player advantage), or if more than 1 in 5
  games hits the turn fuse, or if no trades are accepted in the first
  5 (negotiation is broken). The mock's fuse rate is now 0 in 3 probe
  games, but the mock is not a balance signal.
- Record aggregator and leaderboard: win rate, average VP, win rate by
  seat order, trade success rate, trade value, Longest Road and
  Largest Army holds, robber steals. Provisional under 10 games.
- Whether the 3-round trading window is the right size once real
  models talk: too small and they cannot negotiate, too large and it
  dominates cost. The spec's fallback is 2 rounds or structured
  offers only.
- Whether the mock's setup scoring (distinct resources first) is the
  right shape for a live-model prompt, or whether live models place
  better with the raw hex list alone.
- Longest Road through a revisited vertex (Phase 1, item 6) is still
  untested and may need a ruling if a real game produces that shape.
