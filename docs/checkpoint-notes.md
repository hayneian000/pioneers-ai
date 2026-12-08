# Checkpointing and resume

Added Dec 7, 2026, after retry game p-20261207-001 was killed by
SIGTERM after 57m 33s with nothing saved: the runner only wrote the
record at game end (or on a caught abort), so a kill lost the game,
the summary, and the cost. Checkpointing fixes that: the driver saves
a resumable checkpoint every 10 player-turns, and a signal handler
saves the latest checkpoint synchronously on SIGTERM or SIGINT.

## Checkpoint format

One JSON file per game: `runs/p-<id>.checkpoint.json`, plus a small
summary alongside it, `runs/p-<id>-checkpoint-summary.json`. The
checkpoint is plain JSON, no secrets: agent histories hold only game
prompts and tool results, and provider errors are scrubbed at the
source before they reach a diagnostic.

```json
{
  "version": 1,
  "kind": "pioneers-checkpoint",
  "gameId": "p-20261207-002",
  "seed": "p-20261207-002",
  "savedAt": "2026-12-07T...",
  "turn": 40,
  "partial": true,
  "game": { "version": 1, "players": [...], "deck": [...], "nextDevCardId": 1, "robberHexId": 0, "phase": "playing", "turnStage": "roll", "currentPlayer": 1, "turnNumber": 40, "setupIndex": 6, "pendingDiscards": [], "longestRoadHolder": null, "largestArmyHolder": null, "winner": null, "winReason": null, "fuse": false, "events": [...], "vpTrace": [...], "rngState": 123456789 },
  "ledger": { "gameId": "...", "messages": [...], "tradeLog": [...], "diagnostics": [...], "spend": {}, "tradeBudgetPerWindow": 6000, "maxRounds": 3, "maxMessagesPerRound": 2, "seqCounter": 42 },
  "seats": [{ "seatId": 0, "model": "google/gemini-3.8-flash", "modelLabel": "Gemini 3.8 Flash", "agent": { "history": [...], "turnSizes": [...], "totalUsage": {...} } }],
  "usage": { "0": {...}, "1": {...}, "2": {...} },
  "fallbacks": [...],
  "attemptDiagnostics": [...],
  "costNote": "...",
  "fuseLimitUsd": 1.9986,
  "spentUsd": 0.18039
}
```

Fields:

- `game`: the engine snapshot from `PioneersGame.snapshot()`:
  players (hands, settlements, cities, roads, dev cards, knights,
  dev-card-played flag), dev deck order and next card id, robber,
  phase, turn stage, current player, turn number, setup index,
  pending discards, title holders, winner and win reason, fuse flag,
  full event log, VP trace, and the RNG stream state. The board is
  NOT stored: it is deterministic from the seed, so restore
  regenerates it (the test suite verifies the board hash matches).
- `ledger`: the trade ledger: messages, trade log, trade
  diagnostics, per-seat per-turn spend, window constants, and the
  message sequence counter, so no seq is ever reused.
- `seats`: per seat, the OpenRouter model id, the display label, and
  the agent state: private history (last transcript turns, tool calls
  paired with tool results), per-turn sizes for window trimming, and
  accumulated usage (calls, tokens, cost).
- `usage`: driver-level per-seat usage (agent usage plus
  driver-counted errors). On resume this becomes each agent's
  totalUsage and the driver's error map restarts empty, so nothing is
  counted twice.
- `fallbacks` and `attemptDiagnostics`: driver-level history so far,
  carried forward so the resumed record keeps the full history.
  Ledger diagnostics live inside `ledger` instead.
- `fuseLimitUsd` and `spentUsd`: the total game fuse and the cost
  already spent, so a resume rebuilds a FuseProvider with the
  remaining headroom only.

## When checkpoints are written

- Every 10 player-turns, at a turn boundary: after `endTurn`, when
  the stage is back to `roll` and the next player is about to roll.
  The driver calls the runner's `onCheckpoint` callback, which
  writes the checkpoint and its summary synchronously.
- On SIGTERM or SIGINT: a signal handler saves the latest checkpoint
  (whatever the last 10-turn boundary was) synchronously, plus a
  partial record and summary marked as signal-ended, then exits 0.
  If no checkpoint exists yet (killed during setup or before turn
  10), the handler logs that and exits 0 with nothing to resume.
- Never mid-turn: a resume must land at a turn boundary, so
  `runGameFrom` refuses a game whose stage is not `roll`.

The checkpoint summary (`runs/p-<id>-checkpoint-summary.json`) is a
small readable file: game id, turn, phase, public VP, winner, spend,
fuse, calls, message and trade counts, fallback and diagnostic
counts. It exists so a killed run can be understood without opening
the full checkpoint JSON.

## Resume procedure

No auto-resume. A resume after a kill is a separate decision for Ian,
run by hand:

```bash
python3 scripts/run-live.py resume --checkpoint=runs/p-20261207-002.checkpoint.json
```

The runner rebuilds the game with `PioneersGame.restore`, the ledger
with `restoreLedger`, each seat's agent with `importState` (history
and usage), and a FuseProvider with the remaining fuse (game fuse
minus cost already spent, from the checkpoint usage). It then
continues through `runGameFrom`, which skips the setup draft and
runs the turn loop from the checkpoint turn. The resumed run writes
the same record and summary files as a fresh game, with the full
history (pre- and post-resume fallbacks, diagnostics, usage, and
trade log) merged in.

## The RNG decision

`SeededRng` used to hold its mulberry32 state inside a closure, which
is not serializable. It now holds the running value as a plain number
field with `getState()` and `setState()`, using the exact same
mulberry32 step, so the draw sequence for a given seed is unchanged
(a test compares the class against the old closure function). The
snapshot captures the state after the board and deck draws, and
restore sets it back, so the next dice roll and the next steal draw
the same values the uninterrupted game would have drawn. The
`mulberry32()` closure helper is kept for compatibility.

One subtlety: construction regenerates the board and deck from the
seed, which consumes RNG draws. That is harmless because restore
overwrites the RNG state and the deck from the snapshot right after
construction. The board is deterministic from the seed plus the
fixed-board flag, which the snapshot carries.

## Divergence found

None. The mock kill-and-resume test (`tests/checkpoint.test.ts`)
runs a mock game, throws from the checkpoint callback at turn 10 to
simulate a kill, resumes from the turn-10 checkpoint with fresh mock
providers and restored state, and compares the finished record
against an uninterrupted run of the same seed: winner, win reason,
turns, and the entire record (engine events, VP trace, trade log and
messages, usage, fallbacks, diagnostics) are identical. A resumed
mock game matches an uninterrupted one exactly.

Two things make that exactness hold for mocks but need care live:

- The mock provider decides only from the prompt, which is rebuilt
  from the restored game state, so history does not change its
  decisions. A live model does see its restored history (the last 4
  transcript turns), which is why history is checkpointed at all.
- Mock tool-call ids restart per provider instance on resume, but
  ids never appear in the record. Live OpenRouter ids are globally
  unique per call, so no collision there either.

## Files

- `src/engine/rng.ts`: serializable RNG state (`getState/setState`).
- `src/engine/game.ts`: `GameSnapshot`, `snapshot()`,
  `PioneersGame.restore()`.
- `src/agents/agent.ts`: `AgentState`, `exportState/importState`.
- `src/agents/trading.ts`: `TradeLedgerState`,
  `exportState/importState`.
- `src/agents/checkpoint.ts`: checkpoint format, `buildCheckpoint`,
  `buildCheckpointSummary`, `restoreGame`, `restoreLedger`,
  `remainingFuseUsd`, `installCheckpointSignalHandlers`.
- `src/agents/driver.ts`: `runGameFrom`, checkpoint options
  (`checkpointEveryTurns`, `onCheckpoint`, `checkpointHolder`,
  `fuseLimitUsd`, `initialFallbacks`, `initialDiagnostics`).
- `scripts/live-run.ts`: `--mode=resume`, checkpointing every 10
  turns, signal handlers, new game id `p-20261207-002`.
- `scripts/run-live.py`: `resume` mode with `--checkpoint=`.
- `tests/checkpoint.test.ts`: RNG, snapshot, agent, ledger,
  checkpoint-writing, kill-and-resume, and signal-handler tests.
- `tests/signal-child.ts`: child process used by the signal test.
