# Pioneers AI

Experiment 003 for AI Plays Board Games (aiplaysboardgames.com).
LLM seats play Pioneers, a Catan-compatible hex trading game, against
each other. We record everything and rank the results.

## Status

Phase 1: the pure deterministic rules engine only. No agent code, no
provider code, no network, no site, no demo, no spend.

- 3 seats, 19-hex board, seeded random layout per game.
- Setup snake draft, dice and production, robber on 7s, structured
  player trades, bank and port trades, building, 25-card dev deck,
  Longest Road and Largest Army, win at 10 VP, turn fuse at 150.
- Same seed plus the same action sequence reproduces the same game.

Phase 2: agent driver and trading window, mock provider only. No live
LLM calls, no network, no spend.

- Provider interface, mock provider, prompts, tools, trading window
  (max 3 rounds, max 2 messages per seat per round), full-game driver,
  end-of-game record, per-attempt diagnostics, token budgets (1024
  routine, 2048 negotiation).
- Structured offers only are binding; chat is non-binding talk.
  Dev-card and robber targets are validated before playDevCard, so a
  bad target never consumes the card.
- Mock games win clean at 10 VP (70 to 129 turns in probes); same seed
  plus same mock script reproduces the same game exactly.
- Public-repo hygiene: provider-facing text is scrubbed at the source
  (no keys, key IDs, tokens, or emails in records or diagnostics).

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
  window, full-game driver, end-of-game record, secret scrubbing.
- `tests/` - board tests, engine tests, a full scripted game test, and
  the Phase 2 agent, trading, validation, and driver tests, all
  deterministic, no network, no LLM calls.
- `docs/00-spec.md` - the Experiment 003 spec, copied from the goal files.
- `docs/phase1-notes.md` - decisions and ambiguities found while building
  Phase 1.
- `docs/phase2-notes.md` - decisions and ambiguities found while building
  Phase 2.

## Docs as system of record

`docs/` is the system of record. Keep plan docs current in the same
branch as the code they describe. `src/engine/` is the stable core.
Agent and UI work in later phases must not redesign the engine.
