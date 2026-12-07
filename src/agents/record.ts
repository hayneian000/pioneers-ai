// End-of-game record for a Pioneers game. Extends the engine's internal
// GameRecord with everything the driver collected: trading-window
// messages and the trade log, per-seat usage, model labels, and
// fallbacks. The full record is public only after the game ends; the
// driver never shows it to seats while live. No invented moments:
// moments are picked from this record only, in a later phase.
//
// Cost honesty: every cost in this record is mock. The mock provider is
// free (costUsd 0) and its token counts are simulated (100 in / 20 out
// per call). Real provider costs replace these numbers in a later phase;
// until then the record says so in plain text.
//
// Public repo: chat message text and fallback reasons are scrubbed
// before they are saved (scrub.ts). A model message or provider error
// that echoes a key, a token, or a URL query is redacted at the source,
// never stored raw. Attempt diagnostics are already scrubbed when they
// are built; the record does not re-add anything raw.

import type { PioneersGame } from '../engine/index.js';
import type { GameRecord } from '../engine/types.js';
import type { AttemptDiagnostic, ChatMessage, SeatUsage } from './types.js';
import type { TradeLedger, TradeLogEntry } from './trading.js';
import type { DriverSeat } from './driver.js';
import { scrubText } from './scrub.js';

/** One driver fallback: a step the model failed to complete, resolved by
 *  a deterministic default. Recorded, never hidden. */
export interface FallbackRecord {
  turn: number;
  seatId: number;
  step: string;
  reason: string;
  /** Per-attempt diagnostics for the failed attempts that led here. */
  diagnostics?: AttemptDiagnostic[];
}

export interface FullGameRecord {
  experimentSlug: 'pioneers';
  gameId: string;
  seed: string;
  winner: number | null;
  winReason: 'vp' | 'fuse' | null;
  fuse: boolean;
  turns: number;
  seats: Array<{ id: number; model: string }>;
  engine: GameRecord;
  trade: {
    tradeBudgetPerWindow: number;
    maxRounds: number;
    maxMessagesPerRound: number;
    messages: ChatMessage[];
    tradeLog: TradeLogEntry[];
    spend: Record<number, Record<number, number>>;
  };
  usage: Record<number, SeatUsage>;
  fallbacks: FallbackRecord[];
  /** Every failed attempt diagnostic in the game: setup, discard,
   *  robber, build, and trade turns that produced no valid tool call.
   *  Successful attempts are not listed here; their outcome is in the
   *  game record itself (events, trades, messages). */
  attemptDiagnostics: AttemptDiagnostic[];
  /** Plain-text cost note, so nobody mistakes mock numbers for real spend. */
  costNote: string;
}

export const MOCK_COST_NOTE =
  'All costs are mock: 0 USD. Token counts are simulated (100 input / 20 output tokens per mock provider call). ' +
  'Real provider costs replace these numbers when a live provider is wired in.';

export const LIVE_COST_NOTE =
  'Live costs: per-seat costUsd comes from the provider response (OpenRouter usage.cost when reported, ' +
  'otherwise priced from the model catalog rates in src/agents/openrouter.ts). Token counts are real.';

export function buildGameRecord(
  game: PioneersGame,
  ledger: TradeLedger,
  seats: DriverSeat[],
  usage: Record<number, SeatUsage>,
  fallbacks: FallbackRecord[],
  costNote: string = MOCK_COST_NOTE,
  attemptDiagnostics: AttemptDiagnostic[] = [],
): FullGameRecord {
  const engineRecord = game.record();
  return {
    experimentSlug: 'pioneers',
    gameId: game.gameId,
    seed: game.seed,
    winner: game.getWinner(),
    winReason: game.getWinReason(),
    fuse: game.isFuse(),
    turns: game.getTurnNumber(),
    seats: seats.map((s) => ({ id: s.seatId, model: s.model })),
    engine: engineRecord,
    trade: {
      tradeBudgetPerWindow: ledger.tradeBudgetPerWindow,
      maxRounds: ledger.maxRounds,
      maxMessagesPerRound: ledger.maxMessagesPerRound,
      messages: ledger.messages.map((m) => ({ ...m, text: scrubText(m.text) })),
      tradeLog: ledger.tradeLog.map((e) => ({ ...e })),
      spend: JSON.parse(JSON.stringify(ledger.spend)) as Record<number, Record<number, number>>,
    },
    usage: JSON.parse(JSON.stringify(usage)) as Record<number, SeatUsage>,
    fallbacks: fallbacks.map((f) => ({ ...f, reason: scrubText(f.reason) })),
    attemptDiagnostics: [...attemptDiagnostics, ...ledger.diagnostics].map((d) => ({ ...d })),
    costNote,
  };
}
