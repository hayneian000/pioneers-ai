// Full-game driver: runs a Pioneers game end to end with AI seats.
// Setup snake draft, then per player turn: auto-roll the dice, discard
// on a 7, robber move on a 7, trading window, build and dev-card phase,
// end turn. Repeat until a seat reaches 10 VP or the engine's turn fuse
// fires. The driver executes every tool call against the engine and
// records the outcome back into the calling agent's history, so the
// model sees what succeeded and why rejections happened.
//
// Retry semantics (scoped, with error feedback): a rejected tool call is
// recorded into the agent's history and the step is re-planned once,
// with a fresh seat view. Retries are bounded; on exhaustion a
// deterministic fallback runs and is recorded as a fallback in the
// result, never hidden: setup falls back to the first legal placement,
// a discard falls back to discarding in resource order, a robber move
// falls back to the first legal hex, a build phase falls back to ending
// the turn.
//
// The dice are auto-rolled by the driver, not by a roll_dice tool call:
// dice are pure seeded RNG with no decision in them, and a tool call per
// turn would spend about 60 to 80 calls per game on nothing. See
// docs/phase2-notes.md, decision 1.
//
// Safety fuse: the engine caps a game at maxTurns (default 150
// player-turns) and flags it as a fuse win, not a clean win.

import { PioneersGame, SETUP_ORDER } from '../engine/index.js';
import type { DiceResult } from '../engine/index.js';
import { RESOURCES, handTotal } from '../engine/types.js';
import type { Hand, Resource } from '../engine/types.js';
import { PioneersAgent, type ActResult } from './agent.js';
import { buildAttemptDiagnostic } from './types.js';
import type { AttemptDiagnostic, SeatUsage, ToolResultRecord } from './types.js';
import {
  legalBankTrades,
  legalBuilds,
  legalRobberTargets,
  legalSetupPlacements,
  playableDevCards,
} from './legal.js';
import {
  dispatchBuildCity,
  dispatchBuildRoad,
  dispatchBuildSettlement,
  dispatchBuyDevCard,
  dispatchDiscard,
  dispatchMoveRobber,
  dispatchPlaceSettlement,
  dispatchPlayDevCard,
  dispatchTradeWithBank,
} from './tools.js';
import { runTradingWindow, TradeLedger, type TradeEvents, type RunTradeWindowOpts } from './trading.js';
import { buildGameRecord, MOCK_COST_NOTE, type FallbackRecord, type FullGameRecord } from './record.js';
import { buildCheckpoint, type GameCheckpoint } from './checkpoint.js';

export interface DriverSeat {
  seatId: number;
  agent: PioneersAgent;
  /** Model label for the record, e.g. 'mock-seat-0'. */
  model: string;
}

export interface DriverEvents {
  onTradeMessage?: TradeEvents['onTradeMessage'];
  onTradeWindow?: TradeEvents['onTradeWindow'];
  onTradeToolCall?: TradeEvents['onTradeToolCall'];
  onTradeLog?: TradeEvents['onTradeLog'];
  /** Engine validation outcome for a setup, discard, robber, or build tool call. */
  onToolCall?: (seatId: number, name: string, ok: boolean, code?: string) => void;
  onDice?: (turn: number, seatId: number, result: DiceResult) => void;
  onSetupPlace?: (seatId: number, vertexId: number, roadEdgeId: number) => void;
  onFallback?: (fallback: FallbackRecord) => void;
  /** One failed attempt diagnostic, as it happens. */
  onAttemptDiagnostic?: (diagnostic: AttemptDiagnostic) => void;
  onGameEnd?: (winner: number | null, winReason: 'vp' | 'fuse' | null) => void;
}

export interface DriverOptions {
  /** Tool-call retries per step before the fallback runs. Default 3. */
  maxRetries?: number;
  /** Max build-phase acts per player turn before the driver ends the
   *  turn. Default 12. Each build consumes resources, so a real seat
   *  ends on its own; this only bounds a seat that never calls end_turn. */
  maxBuildActs?: number;
  trade?: RunTradeWindowOpts;
  /** Bring your own ledger (the caller keeps one for live meters). */
  ledger?: TradeLedger;
  /** Cost note for the record. Defaults to the mock note; live runners
   *  pass LIVE_COST_NOTE from record.ts. */
  costNote?: string;
  /** Checkpoint every N player-turns (at turn boundaries, after
   *  endTurn). 0 or unset disables periodic checkpointing. The latest
   *  checkpoint is also kept in checkpointHolder for a signal handler
   *  to save synchronously on SIGTERM/SIGINT. */
  checkpointEveryTurns?: number;
  /** Called with each periodic checkpoint (synchronously, at the turn
   *  boundary). The runner writes it to disk here. A throw aborts the
   *  run after the checkpoint is already stored in checkpointHolder. */
  onCheckpoint?: (cp: GameCheckpoint) => void;
  /** Mutable holder for the latest checkpoint. The driver updates it
   *  at every periodic checkpoint; a signal handler reads it. */
  checkpointHolder?: { current: GameCheckpoint | null };
  /** Total game fuse in USD, recorded in checkpoints so a resume can
   *  rebuild a FuseProvider with the remaining headroom. Default 0
   *  (no fuse recorded, e.g. mock runs). */
  fuseLimitUsd?: number;
  /** Fallbacks and diagnostics from before a resume, carried forward
   *  so the resumed record keeps the full history. Only runGameFrom
   *  uses these; runGame starts empty. */
  initialFallbacks?: FallbackRecord[];
  initialDiagnostics?: AttemptDiagnostic[];
}

export interface GameResult {
  game: PioneersGame;
  record: FullGameRecord;
  usage: Record<number, SeatUsage>;
  turns: number;
  ledger: TradeLedger;
  fallbacks: FallbackRecord[];
  attemptDiagnostics: AttemptDiagnostic[];
}

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_MAX_BUILD_ACTS = 12;

/** Record "skipped" results for tool calls that will never execute, so
 *  every tool_call keeps exactly one tool response. */
function recordSkipped(agent: PioneersAgent, calls: Array<{ id: string }>, summary: string): void {
  if (calls.length === 0) return;
  agent.recordToolResults(calls.map((tc) => ({ toolCallId: tc.id, ok: false, summary })));
}

interface StepContext {
  game: PioneersGame;
  seatId: number;
  maxRetries: number;
  events: DriverEvents;
  errors: Map<number, number>;
  fallbacks: FallbackRecord[];
  /** All failed attempt diagnostics in this game, in order. */
  diagnostics: AttemptDiagnostic[];
  /** Model label per seat, for diagnostics. */
  models: Map<number, string>;
}

function noteError(ctx: StepContext): void {
  ctx.errors.set(ctx.seatId, (ctx.errors.get(ctx.seatId) ?? 0) + 1);
}

function noteFallback(ctx: StepContext, step: string, reason: string, diagnostics?: AttemptDiagnostic[]): void {
  const fb: FallbackRecord = {
    turn: ctx.game.getTurnNumber(),
    seatId: ctx.seatId,
    step,
    reason,
    ...(diagnostics && diagnostics.length > 0 ? { diagnostics } : {}),
  };
  ctx.fallbacks.push(fb);
  ctx.events.onFallback?.(fb);
}

/** Build and store one failed-attempt diagnostic. Call this for every
 *  attempt that did not produce a valid expected tool call, including
 *  text-only replies, wrong tools, and rejected calls. A successful
 *  attempt needs no diagnostic: its outcome is in the game record. */
function diagnoseAttempt(
  ctx: StepContext,
  step: string,
  seatId: number,
  attempt: number,
  act: ActResult,
  expectedTool: string,
  dispatch?: { code: string; error: string },
): AttemptDiagnostic {
  const d = buildAttemptDiagnostic({
    step,
    turn: ctx.game.getTurnNumber(),
    seatId,
    attempt,
    model: ctx.models.get(seatId) ?? 'unknown',
    expectedTool,
    text: act.text,
    toolCalls: act.toolCalls,
    finishReason: act.stopReason,
    inputTokens: act.usage.inputTokens,
    outputTokens: act.usage.outputTokens,
    maxTokens: act.maxTokens,
    costUsd: act.usage.costUsd,
    ...(dispatch ? { dispatchCode: dispatch.code, dispatchError: dispatch.error } : {}),
  });
  ctx.diagnostics.push(d);
  ctx.events.onAttemptDiagnostic?.(d);
  return d;
}

/** One setup placement for one seat, with retries and a fallback. */
async function runSetupPlacement(
  game: PioneersGame,
  seat: DriverSeat,
  ctx: Omit<StepContext, 'seatId'>,
  events: DriverEvents,
): Promise<void> {
  const seatCtx: StepContext = { ...ctx, seatId: seat.seatId };
  const stepDiagnostics: AttemptDiagnostic[] = [];
  const placementNumber = game.settlementsOf(seat.seatId).length + 1;
  for (let attempt = 0; attempt <= ctx.maxRetries; attempt++) {
    const view = game.seatView(seat.seatId);
    const act = await seat.agent.setupAct(view, legalSetupPlacements(game, seat.seatId), placementNumber);
    const { toolCalls } = act;
    const placeCall = toolCalls.find((tc) => tc.name === 'place_settlement');
    const results: ToolResultRecord[] = [];
    if (!placeCall) {
      stepDiagnostics.push(diagnoseAttempt(seatCtx, 'place_settlement', seat.seatId, attempt, act, 'place_settlement'));
      recordSkipped(seat.agent, toolCalls, 'skipped: no place_settlement in this turn');
      if (toolCalls.length > 0) noteError(seatCtx);
      continue;
    }
    const rest = toolCalls.filter((tc) => tc.id !== placeCall.id);
    const dispatch = dispatchPlaceSettlement(game, seat.seatId, placeCall.arguments);
    events.onToolCall?.(seat.seatId, 'place_settlement', dispatch.ok, dispatch.ok ? undefined : dispatch.code);
    if (dispatch.ok) {
      results.push({ toolCallId: placeCall.id, ok: true, summary: dispatch.summary });
      recordSkipped(seat.agent, rest, 'skipped: settlement already placed');
      seat.agent.recordToolResults(results);
      events.onSetupPlace?.(
        seat.seatId,
        placeCall.arguments.vertex_id as number,
        placeCall.arguments.road_edge_id as number,
      );
      return;
    }
    stepDiagnostics.push(
      diagnoseAttempt(seatCtx, 'place_settlement', seat.seatId, attempt, act, 'place_settlement', {
        code: dispatch.code,
        error: dispatch.error,
      }),
    );
    noteError(seatCtx);
    results.push({
      toolCallId: placeCall.id,
      ok: false,
      summary: `rejected [${dispatch.code}]: ${dispatch.error}`,
    });
    recordSkipped(seat.agent, rest, 'skipped: not attempted after a rejected placement');
    seat.agent.recordToolResults(results);
  }
  const first = legalSetupPlacements(game, seat.seatId)[0];
  if (!first) throw new Error(`No legal setup placement remains for seat ${seat.seatId}.`);
  game.setupPlaceSettlement(seat.seatId, first.vertexId, first.roadEdgeId);
  events.onSetupPlace?.(seat.seatId, first.vertexId, first.roadEdgeId);
  noteFallback(
    seatCtx,
    'place_settlement',
    `no valid placement after ${ctx.maxRetries + 1} attempts; fell back to vertex ${first.vertexId} road ${first.roadEdgeId}`,
    stepDiagnostics,
  );
}

/** One discard for one seat after a 7, with retries and a fallback. */
async function runDiscard(
  game: PioneersGame,
  seat: DriverSeat,
  ctx: Omit<StepContext, 'seatId'>,
  events: DriverEvents,
): Promise<void> {
  const seatCtx: StepContext = { ...ctx, seatId: seat.seatId };
  const stepDiagnostics: AttemptDiagnostic[] = [];
  const discardNeeded = Math.floor(handTotal(game.handOf(seat.seatId)) / 2);
  for (let attempt = 0; attempt <= ctx.maxRetries; attempt++) {
    const view = game.seatView(seat.seatId);
    const act = await seat.agent.discardAct(view, discardNeeded);
    const { toolCalls } = act;
    const discardCall = toolCalls.find((tc) => tc.name === 'discard_cards');
    if (!discardCall) {
      stepDiagnostics.push(diagnoseAttempt(seatCtx, 'discard_cards', seat.seatId, attempt, act, 'discard_cards'));
      recordSkipped(seat.agent, toolCalls, 'skipped: no discard_cards in this turn');
      if (toolCalls.length > 0) noteError(seatCtx);
      continue;
    }
    const rest = toolCalls.filter((tc) => tc.id !== discardCall.id);
    const dispatch = dispatchDiscard(game, seat.seatId, discardCall.arguments);
    events.onToolCall?.(seat.seatId, 'discard_cards', dispatch.ok, dispatch.ok ? undefined : dispatch.code);
    if (dispatch.ok) {
      seat.agent.recordToolResults([{ toolCallId: discardCall.id, ok: true, summary: dispatch.summary }]);
      recordSkipped(seat.agent, rest, 'skipped: discard already submitted');
      return;
    }
    stepDiagnostics.push(
      diagnoseAttempt(seatCtx, 'discard_cards', seat.seatId, attempt, act, 'discard_cards', {
        code: dispatch.code,
        error: dispatch.error,
      }),
    );
    noteError(seatCtx);
    seat.agent.recordToolResults([
      { toolCallId: discardCall.id, ok: false, summary: `rejected [${dispatch.code}]: ${dispatch.error}` },
    ]);
    recordSkipped(seat.agent, rest, 'skipped: not attempted after a rejected discard');
  }
  // Fallback: discard in resource order (wood, brick, sheep, wheat, ore).
  const hand = game.handOf(seat.seatId);
  const discards: Partial<Hand> = {};
  let left = discardNeeded;
  for (const r of RESOURCES) {
    if (left <= 0) break;
    const take = Math.min(hand[r], left);
    if (take > 0) {
      discards[r] = take;
      left -= take;
    }
  }
  game.discardCards(seat.seatId, discards);
  noteFallback(
    seatCtx,
    'discard_cards',
    `no valid discard after ${ctx.maxRetries + 1} attempts; fell back to discarding ${JSON.stringify(discards)}`,
    stepDiagnostics,
  );
}

/** One robber move for the active seat after a 7, with retries and a fallback. */
async function runRobber(
  game: PioneersGame,
  seat: DriverSeat,
  ctx: Omit<StepContext, 'seatId'>,
  events: DriverEvents,
): Promise<void> {
  const seatCtx: StepContext = { ...ctx, seatId: seat.seatId };
  const stepDiagnostics: AttemptDiagnostic[] = [];
  for (let attempt = 0; attempt <= ctx.maxRetries; attempt++) {
    const view = game.seatView(seat.seatId);
    const act = await seat.agent.robberAct(view, legalRobberTargets(game, seat.seatId));
    const { toolCalls } = act;
    const robberCall = toolCalls.find((tc) => tc.name === 'move_robber');
    if (!robberCall) {
      stepDiagnostics.push(diagnoseAttempt(seatCtx, 'move_robber', seat.seatId, attempt, act, 'move_robber'));
      recordSkipped(seat.agent, toolCalls, 'skipped: no move_robber in this turn');
      if (toolCalls.length > 0) noteError(seatCtx);
      continue;
    }
    const rest = toolCalls.filter((tc) => tc.id !== robberCall.id);
    const dispatch = dispatchMoveRobber(game, seat.seatId, robberCall.arguments);
    events.onToolCall?.(seat.seatId, 'move_robber', dispatch.ok, dispatch.ok ? undefined : dispatch.code);
    if (dispatch.ok) {
      seat.agent.recordToolResults([{ toolCallId: robberCall.id, ok: true, summary: dispatch.summary }]);
      recordSkipped(seat.agent, rest, 'skipped: robber already moved');
      return;
    }
    stepDiagnostics.push(
      diagnoseAttempt(seatCtx, 'move_robber', seat.seatId, attempt, act, 'move_robber', {
        code: dispatch.code,
        error: dispatch.error,
      }),
    );
    noteError(seatCtx);
    seat.agent.recordToolResults([
      { toolCallId: robberCall.id, ok: false, summary: `rejected [${dispatch.code}]: ${dispatch.error}` },
    ]);
    recordSkipped(seat.agent, rest, 'skipped: not attempted after a rejected robber move');
  }
  const first = legalRobberTargets(game, seat.seatId)[0];
  if (!first) throw new Error(`No legal robber target remains for seat ${seat.seatId}.`);
  game.moveRobber(seat.seatId, first.hexId, first.victimSeat);
  noteFallback(
    seatCtx,
    'move_robber',
    `no valid robber move after ${ctx.maxRetries + 1} attempts; fell back to hex ${first.hexId} victim ${first.victimSeat}`,
    stepDiagnostics,
  );
}

const BUILD_TOOL_NAMES = new Set([
  'build_road',
  'build_settlement',
  'build_city',
  'buy_dev_card',
  'play_dev_card',
  'trade_with_bank',
  'end_turn',
]);

/** The build and dev-card phase: repeated single-action acts until the
 *  seat calls end_turn, fails to produce a tool call, exhausts retries
 *  on a rejected action, or hits the per-turn act cap. A rejected
 *  action is fed back and re-planned; the fallback is ending the turn.
 *  Bank trades here are logged to the trade ledger, same as window
 *  bank trades: the record's trade log must show every bank trade,
 *  whichever phase it happened in. */
async function runBuildPhase(
  game: PioneersGame,
  seat: DriverSeat,
  ctx: Omit<StepContext, 'seatId'>,
  events: DriverEvents,
  ledger: TradeLedger,
  maxRetries: number,
  maxBuildActs: number,
): Promise<void> {
  const seatCtx: StepContext = { ...ctx, seatId: seat.seatId };
  let devCardPlayedThisTurn = false;
  let acts = 0;
  while (game.getPhase() === 'playing' && game.getTurnStage() === 'trade-build' && acts < maxBuildActs) {
    acts += 1;
    const stepDiagnostics: AttemptDiagnostic[] = [];
    let acted = false;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const view = game.seatView(seat.seatId);
      const act = await seat.agent.buildAct(view, {
        builds: legalBuilds(game, seat.seatId),
        bankTrades: legalBankTrades(game, seat.seatId),
        playableDevCards: playableDevCards(game, seat.seatId, devCardPlayedThisTurn),
        devCardPlayedThisTurn,
      });
      const { toolCalls } = act;
      const actionCall = toolCalls.find((tc) => BUILD_TOOL_NAMES.has(tc.name));
      if (!actionCall) {
        stepDiagnostics.push(diagnoseAttempt(seatCtx, 'build', seat.seatId, attempt, act, 'end_turn'));
        recordSkipped(seat.agent, toolCalls, 'skipped: no build action in this turn');
        if (toolCalls.length > 0) noteError(seatCtx);
        continue;
      }
      const rest = toolCalls.filter((tc) => tc.id !== actionCall.id);
      if (actionCall.name === 'end_turn') {
        seat.agent.recordToolResults([{ toolCallId: actionCall.id, ok: true, summary: 'ok: ending the turn' }]);
        recordSkipped(seat.agent, rest, 'skipped: turn already ended');
        return;
      }
      let dispatch: { ok: boolean; code?: string; error?: string; summary?: string };
      switch (actionCall.name) {
        case 'build_road':
          dispatch = dispatchBuildRoad(game, seat.seatId, actionCall.arguments);
          break;
        case 'build_settlement':
          dispatch = dispatchBuildSettlement(game, seat.seatId, actionCall.arguments);
          break;
        case 'build_city':
          dispatch = dispatchBuildCity(game, seat.seatId, actionCall.arguments);
          break;
        case 'buy_dev_card':
          dispatch = dispatchBuyDevCard(game, seat.seatId);
          break;
        case 'play_dev_card':
          dispatch = dispatchPlayDevCard(game, seat.seatId, actionCall.arguments, devCardPlayedThisTurn);
          break;
        case 'trade_with_bank':
          dispatch = dispatchTradeWithBank(game, seat.seatId, actionCall.arguments);
          break;
        default:
          dispatch = { ok: false, code: 'bad_args', error: `Unknown build tool ${actionCall.name}` };
      }
      events.onToolCall?.(seat.seatId, actionCall.name, dispatch.ok, dispatch.ok ? undefined : dispatch.code);
      if (dispatch.ok) {
        if (actionCall.name === 'play_dev_card') devCardPlayedThisTurn = true;
        if (actionCall.name === 'trade_with_bank') {
          const give = actionCall.arguments.give_resource as Resource;
          const receive = actionCall.arguments.receive_resource as Resource;
          const rate = game.portRate(seat.seatId, give);
          const entry = {
            turn: game.getTurnNumber(),
            round: 0,
            seat: seat.seatId,
            kind: 'bank' as const,
            give: { [give]: rate } as Partial<Hand>,
            receive: { [receive]: 1 } as Partial<Hand>,
            rate,
          };
          ledger.recordTrade(entry);
          events.onTradeLog?.(entry);
        }
        seat.agent.recordToolResults([
          { toolCallId: actionCall.id, ok: true, summary: dispatch.summary ?? 'ok' },
        ]);
        recordSkipped(seat.agent, rest, 'skipped: action already executed');
        acted = true;
        break;
      }
      stepDiagnostics.push(
        diagnoseAttempt(seatCtx, 'build', seat.seatId, attempt, act, actionCall.name, {
          code: dispatch.code as string,
          error: dispatch.error as string,
        }),
      );
      noteError(seatCtx);
      seat.agent.recordToolResults([
        { toolCallId: actionCall.id, ok: false, summary: `rejected [${dispatch.code}]: ${dispatch.error}` },
      ]);
      recordSkipped(seat.agent, rest, 'skipped: not attempted after a rejected action');
    }
    if (!acted) {
      noteFallback(
        seatCtx,
        'build',
        `no valid build action after ${maxRetries + 1} attempts; fell back to ending the turn`,
        stepDiagnostics,
      );
      return;
    }
    if (game.getPhase() !== 'playing') return; // win during the build phase
  }
  if (acts >= maxBuildActs && game.getPhase() === 'playing' && game.getTurnStage() === 'trade-build') {
    noteFallback(
      { ...seatCtx },
      'build',
      `hit the ${maxBuildActs} build-act cap for the turn; fell back to ending the turn`,
    );
  }
}

/** Driver-level per-seat usage: each agent's accumulated usage plus
 *  the driver-counted errors for that seat. Used for the final record
 *  and for checkpoints; on a resume the agent usage already includes
 *  the pre-checkpoint errors, and the error map restarts empty, so
 *  nothing is counted twice. */
function currentUsage(seats: DriverSeat[], errors: Map<number, number>): Record<number, SeatUsage> {
  const usage: Record<number, SeatUsage> = {};
  for (const s of seats) {
    const u = s.agent.usage;
    usage[s.seatId] = { ...u, errors: u.errors + (errors.get(s.seatId) ?? 0) };
  }
  return usage;
}

/** The main turn loop, shared by runGame (after the setup draft) and
 *  runGameFrom (from a checkpoint at a turn boundary). One iteration
 *  per player turn: dice, discards, robber, trading window, build
 *  phase, end turn. Checkpoints fire after endTurn, only at turn
 *  boundaries, never mid-turn. */
async function runTurnLoop(
  game: PioneersGame,
  seats: DriverSeat[],
  events: DriverEvents,
  opts: DriverOptions,
  ledger: TradeLedger,
  baseCtx: Omit<StepContext, 'seatId'>,
  maxRetries: number,
  maxBuildActs: number,
): Promise<void> {
  const maybeCheckpoint = (): void => {
    const every = opts.checkpointEveryTurns ?? 0;
    if (every <= 0) return;
    if (game.getPhase() !== 'playing') return;
    if (game.getTurnNumber() % every !== 0) return;
    const cp = buildCheckpoint({
      game,
      ledger,
      seats,
      usage: currentUsage(seats, baseCtx.errors),
      fallbacks: baseCtx.fallbacks,
      attemptDiagnostics: baseCtx.diagnostics,
      costNote: opts.costNote ?? MOCK_COST_NOTE,
      fuseLimitUsd: opts.fuseLimitUsd ?? 0,
    });
    if (opts.checkpointHolder) opts.checkpointHolder.current = cp;
    opts.onCheckpoint?.(cp);
  };

  while (game.getPhase() === 'playing') {
    const turn = game.getTurnNumber();
    const seatId = game.getCurrentPlayer();
    const seat = seats.find((s) => s.seatId === seatId);
    if (!seat) throw new Error(`No agent configured for seat ${seatId}.`);

    // Dice are auto-rolled by the driver: pure seeded RNG, no decision.
    const dice = game.rollDice();
    events.onDice?.(turn, seatId, dice);

    if (game.getTurnStage() === 'discard') {
      for (const pendingSeat of game.getPendingDiscards()) {
        const pending = seats.find((s) => s.seatId === pendingSeat);
        if (!pending) throw new Error(`No agent configured for seat ${pendingSeat}.`);
        await runDiscard(game, pending, baseCtx, events);
      }
    }
    if (game.getTurnStage() === 'robber') {
      await runRobber(game, seat, baseCtx, events);
    }
    if (game.getPhase() !== 'playing') break;

    await runTradingWindow(
      game,
      seats.map((s) => ({ seatId: s.seatId, agent: s.agent })),
      ledger,
      {
        onTradeMessage: events.onTradeMessage,
        onTradeWindow: events.onTradeWindow,
        onTradeToolCall: events.onTradeToolCall,
        onTradeLog: events.onTradeLog,
      },
      opts.trade,
    );
    if (game.getPhase() !== 'playing') break;

    await runBuildPhase(game, seat, baseCtx, events, ledger, maxRetries, maxBuildActs);
    if (game.getPhase() !== 'playing') break;

    game.endTurn();
    maybeCheckpoint();
  }
}

async function runFromPhase(
  game: PioneersGame,
  seats: DriverSeat[],
  events: DriverEvents,
  opts: DriverOptions,
  doSetup: boolean,
): Promise<GameResult> {
  if (seats.length !== 3) {
    throw new Error(`Driver needs 3 seats: got ${seats.length}.`);
  }
  for (const s of seats) {
    if (!s.agent) throw new Error(`Seat ${s.seatId} has no agent.`);
  }
  if (!doSetup) {
    // Resume only lands at a turn boundary in a mid-game checkpoint:
    // phase 'playing', stage 'roll', at the start of a player turn.
    if (game.getPhase() !== 'playing') {
      throw new Error(`Cannot resume a game in phase ${game.getPhase()}: resume needs a mid-game checkpoint.`);
    }
    if (game.getTurnStage() !== 'roll') {
      throw new Error(`Cannot resume mid-turn: turn stage is ${game.getTurnStage()}, expected roll.`);
    }
  }
  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
  const maxBuildActs = opts.maxBuildActs ?? DEFAULT_MAX_BUILD_ACTS;
  const ledger = opts.ledger ?? new TradeLedger(game.gameId);
  const errors = new Map<number, number>();
  const fallbacks: FallbackRecord[] = [...(opts.initialFallbacks ?? [])];
  const diagnostics: AttemptDiagnostic[] = [...(opts.initialDiagnostics ?? [])];
  const models = new Map<number, string>(seats.map((s) => [s.seatId, s.model]));
  const baseCtx: Omit<StepContext, 'seatId'> = {
    game,
    maxRetries,
    events,
    errors,
    fallbacks,
    diagnostics,
    models,
  };

  if (doSetup) {
    // Setup snake draft: 0, 1, 2, then 2, 1, 0.
    for (const seatId of SETUP_ORDER) {
      const seat = seats.find((s) => s.seatId === seatId);
      if (!seat) throw new Error(`No agent configured for seat ${seatId}.`);
      await runSetupPlacement(game, seat, baseCtx, events);
    }
  }

  await runTurnLoop(game, seats, events, opts, ledger, baseCtx, maxRetries, maxBuildActs);

  events.onGameEnd?.(game.getWinner(), game.getWinReason());
  const usage = currentUsage(seats, errors);
  const record = buildGameRecord(game, ledger, seats, usage, fallbacks, opts.costNote, diagnostics);
  return { game, record, usage, turns: game.getTurnNumber(), ledger, fallbacks, attemptDiagnostics: record.attemptDiagnostics };
}

export async function runGame(
  game: PioneersGame,
  seats: DriverSeat[],
  events: DriverEvents = {},
  opts: DriverOptions = {},
): Promise<GameResult> {
  return runFromPhase(game, seats, events, opts, true);
}

/** Continue a mid-game PioneersGame from a checkpoint, instead of
 *  replaying the setup draft. The game must be at a turn boundary
 *  (phase 'playing', stage 'roll'), as a checkpoint written by the
 *  driver always is. Callers rebuild the game with
 *  PioneersGame.restore(checkpoint.game), the ledger with
 *  restoreLedger, and each seat's agent with importState, and pass the
 *  checkpoint's fallbacks, diagnostics, and ledger through opts, so
 *  the resumed record keeps the full history. No auto-resume: the
 *  caller decides to resume; this only continues the loop. */
export async function runGameFrom(
  game: PioneersGame,
  seats: DriverSeat[],
  events: DriverEvents = {},
  opts: DriverOptions = {},
): Promise<GameResult> {
  return runFromPhase(game, seats, events, opts, false);
}
