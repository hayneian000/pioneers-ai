// Runner checkpointing for Pioneers: save a mid-game state to disk
// every 10 player-turns and on SIGTERM/SIGINT, and resume from it.
//
// A checkpoint is one JSON file, runs/p-<id>.checkpoint.json, plus a
// small summary alongside it. It holds everything needed to continue
// the game exactly where it stopped:
// - the engine snapshot (players, hands, dev deck, robber, phase,
//   turn, holders, winner, events, VP trace, RNG state) from
//   PioneersGame.snapshot(); the board is regenerated from the seed
// - the trade ledger (messages, trade log, diagnostics, spend, seq)
// - each seat's agent history and usage, so a resumed seat sees the
//   same recent transcript and keeps its accumulated cost and calls
// - driver-level fallbacks and attempt diagnostics so far, and the
//   driver-level per-seat usage (agent usage plus driver-counted
//   errors), so the resumed record does not lose or double-count them
// - the seat models and labels, the cost note, and the fuse: the
//   total game fuse limit and the cost already spent, so a resume
//   builds a FuseProvider with the remaining headroom only
//
// Checkpoints are written only at turn boundaries (stage 'roll',
// after endTurn), so a resume never lands mid-turn. A checkpoint is
// plain JSON with no secrets: agent histories hold only game prompts
// and tool results, and provider errors are scrubbed at the source
// before they reach a diagnostic. No resume happens automatically:
// a resume after a kill is a separate decision, run with
// --mode=resume --checkpoint=runs/<id>.checkpoint.json.

import { PioneersGame, type GameSnapshot } from '../engine/index.js';
import type { SeatUsage } from './types.js';
import type { AgentState } from './agent.js';
import { TradeLedger, type TradeLedgerState } from './trading.js';
import type { AttemptDiagnostic } from './types.js';
import type { FallbackRecord } from './record.js';

/** One seat in a checkpoint: model id and label plus agent state. */
export interface CheckpointSeat {
  seatId: number;
  /** OpenRouter model id, e.g. 'google/gemini-3.8-flash', or a mock label. */
  model: string;
  modelLabel: string;
  agent: AgentState;
}

export interface GameCheckpoint {
  version: 1;
  kind: 'pioneers-checkpoint';
  gameId: string;
  seed: string;
  /** ISO timestamp when this checkpoint was written. */
  savedAt: string;
  /** Player-turns completed at this checkpoint (game turnNumber). */
  turn: number;
  /** True while the game is still running: a checkpoint never claims
   *  a finished game, the final record does that. */
  partial: true;
  game: GameSnapshot;
  ledger: TradeLedgerState;
  seats: CheckpointSeat[];
  /** Driver-level per-seat usage (agent usage plus driver-counted
   *  errors). On resume this becomes each agent's totalUsage and the
   *  driver's error map restarts empty, so nothing is double-counted. */
  usage: Record<number, SeatUsage>;
  fallbacks: FallbackRecord[];
  attemptDiagnostics: AttemptDiagnostic[];
  costNote: string;
  /** Total fuse for the game in USD (game share only, spike excluded). */
  fuseLimitUsd: number;
  /** Cost already spent by this game in USD, summed from usage. */
  spentUsd: number;
}

export interface CheckpointParts {
  game: PioneersGame;
  ledger: TradeLedger;
  seats: Array<{
    seatId: number;
    /** Display label, e.g. 'Gemini 3.8 Flash'. The model id comes
     *  from the agent (getModel), so a resume rebuilds the right seat. */
    model: string;
    agent: { exportState(): AgentState; getModel(): string };
  }>;
  usage: Record<number, SeatUsage>;
  fallbacks: FallbackRecord[];
  attemptDiagnostics: AttemptDiagnostic[];
  costNote: string;
  fuseLimitUsd: number;
}

/** Build a checkpoint from the live game objects. Callers pass the
 *  driver-level usage (agent usage plus driver errors); the function
 *  sums spentUsd from it. */
export function buildCheckpoint(parts: CheckpointParts): GameCheckpoint {
  const spentUsd = Object.values(parts.usage).reduce((sum, u) => sum + u.costUsd, 0);
  return {
    version: 1,
    kind: 'pioneers-checkpoint',
    gameId: parts.game.gameId,
    seed: parts.game.seed,
    savedAt: new Date().toISOString(),
    turn: parts.game.getTurnNumber(),
    partial: true,
    game: parts.game.snapshot(),
    ledger: parts.ledger.exportState(),
    seats: parts.seats.map((s) => ({
      seatId: s.seatId,
      model: s.agent.getModel(),
      modelLabel: s.model,
      agent: s.agent.exportState(),
    })),
    usage: JSON.parse(JSON.stringify(parts.usage)) as Record<number, SeatUsage>,
    fallbacks: JSON.parse(JSON.stringify(parts.fallbacks)) as FallbackRecord[],
    attemptDiagnostics: JSON.parse(JSON.stringify(parts.attemptDiagnostics)) as AttemptDiagnostic[],
    costNote: parts.costNote,
    fuseLimitUsd: parts.fuseLimitUsd,
    spentUsd,
  };
}

/** Small human-readable summary written next to a checkpoint file, so
 *  a killed run can be understood without opening the full JSON. */
export function buildCheckpointSummary(cp: GameCheckpoint): Record<string, unknown> {
  return {
    kind: 'pioneers-checkpoint-summary',
    gameId: cp.gameId,
    seed: cp.seed,
    savedAt: cp.savedAt,
    turn: cp.turn,
    partial: true,
    phase: cp.game.phase,
    publicVp: [0, 1, 2].map((seat) => {
      const p = cp.game.players[seat];
      if (!p) return null;
      let vp = p.settlements.length + p.cities.length * 2;
      if (cp.game.longestRoadHolder === seat) vp += 2;
      if (cp.game.largestArmyHolder === seat) vp += 2;
      return vp;
    }),
    winner: cp.game.winner,
    spentUsd: cp.spentUsd,
    fuseLimitUsd: cp.fuseLimitUsd,
    calls: Object.values(cp.usage).reduce((sum, u) => sum + u.calls, 0),
    messages: cp.ledger.messages.length,
    tradeLogEntries: cp.ledger.tradeLog.length,
    fallbacks: cp.fallbacks.length,
    attemptDiagnostics: cp.attemptDiagnostics.length,
  };
}

/** Rebuild the engine game from a checkpoint. The board is
 *  regenerated from the seed; the snapshot carries everything else. */
export function restoreGame(cp: GameCheckpoint): PioneersGame {
  if (cp.version !== 1 || cp.kind !== 'pioneers-checkpoint') {
    throw new Error(`Not a Pioneers checkpoint (version ${cp.version}, kind ${cp.kind}).`);
  }
  return PioneersGame.restore(cp.game);
}

/** Rebuild the trade ledger from a checkpoint. */
export function restoreLedger(cp: GameCheckpoint): TradeLedger {
  const ledger = new TradeLedger(cp.gameId);
  ledger.importState(cp.ledger);
  return ledger;
}

/** Remaining fuse headroom for a resume: the game fuse minus the cost
 *  already spent, from the checkpoint usage. Never negative. */
export function remainingFuseUsd(cp: GameCheckpoint): number {
  return Math.max(0, cp.fuseLimitUsd - cp.spentUsd);
}

/** Install SIGTERM and SIGINT handlers that save the latest checkpoint
 *  synchronously and then exit cleanly. `save` must be synchronous
 *  (writeFileSync): nothing async runs reliably inside a signal
 *  handler. Returns an uninstall function. The handlers are registered
 *  once per process: calling install twice throws, so a runner that
 *  restarts in-process cannot stack handlers.
 *
 *  Exit code is 0: the signal was handled, the state is saved, and the
 *  run ends as a partial checkpoint, not a crash. The checkpoint
 *  summary records that the run ended on a signal. */
let signalHandlersInstalled = false;

export function installCheckpointSignalHandlers(save: () => void): () => void {
  if (signalHandlersInstalled) throw new Error('Checkpoint signal handlers are already installed.');
  signalHandlersInstalled = true;
  const onSignal = (signal: string): void => {
    try {
      save();
    } catch {
      // Saving must never mask the exit: a failed save still exits.
    }
    console.log(JSON.stringify({ step: 'signal-checkpoint-saved', signal }));
    process.exit(0);
  };
  const onTerm = (): void => onSignal('SIGTERM');
  const onInt = (): void => onSignal('SIGINT');
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onInt);
  return () => {
    process.off('SIGTERM', onTerm);
    process.off('SIGINT', onInt);
    signalHandlersInstalled = false;
  };
}
