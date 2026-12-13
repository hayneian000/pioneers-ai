// Live runner for Pioneers Phase 3: spike first, then one real game.
// Run ONLY through scripts/run-live.py, which obtains the OpenRouter
// credential surrogate and passes it in the environment. Never run this
// with a real key on the command line, and never log the key: this file
// prints costs, tokens, and game events only, never credentials.
//
// Modes:
//   --mode spike   1-2 live calls on the cheapest model, plus offline
//                  isolation checks. Exits non-zero if anything fails.
//   --mode game    Exactly one full live game, through the real Phase 2
//                  driver (runGame). Requires the spike to have passed
//                  first (reads runs/spike-summary.json for the spike
//                  cost, so spike + game stay under $2).
//   --mode resume --checkpoint=runs/<id>.checkpoint.json
//                  Continue a checkpointed game through runGameFrom.
//                  No auto-resume: a resume after a kill is a separate
//                  decision, run by hand with this flag. See
//                  docs/checkpoint-notes.md.
//
// Checkpointing: the driver writes a checkpoint every 10 player-turns
// (runs/p-<id>.checkpoint.json plus a summary alongside it) and keeps
// the latest one in memory, so a SIGTERM/SIGINT handler can save it
// synchronously and exit cleanly. A checkpoint holds the full engine
// state, ledger, agent histories, usage, fallbacks, and diagnostics.
//
// Cost fuse: spike + game together must stay under $2.00 total. If the
// fuse trips mid-game, the run stops and a partial record is saved.

import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PioneersGame, SETUP_ORDER } from '../src/engine/index.js';
import { RESOURCES, handTotal } from '../src/engine/types.js';
import type { Hand } from '../src/engine/types.js';
import {
  PioneersAgent,
  OpenRouterProvider,
  FuseProvider,
  CostFuseError,
  LIVE_COST_NOTE,
  runGame,
  runGameFrom,
  restoreGame,
  restoreLedger,
  remainingFuseUsd,
  installCheckpointSignalHandlers,
  buildCheckpointSummary,
  buildAttemptDiagnostic,
  buildBuildPrompt,
  buildTradePrompt,
  legalSetupPlacements,
  legalBuilds,
  legalBankTrades,
  legalRobberTargets,
  playableDevCards,
  tradeIdeas,
  TradeLedger,
  buildGameRecord,
  scrubText,
  type AttemptDiagnostic,
  type FallbackRecord,
  type SeatUsage,
  type DriverSeat,
  type GameCheckpoint,
} from '../src/agents/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUNS_DIR = join(ROOT, 'runs');
const SPIKE_FILE = join(RUNS_DIR, 'spike-summary.json');
const GAME_ID = 'p-20261207-002';
const GAME_SEED = 'p-20261207-002';
const TOTAL_FUSE_USD = 2.0;
const SPIKE_FUSE_USD = 0.5;

const DEEPSEEK = 'deepseek/deepseek-v4.1-flash';
const SPARK = 'meta/muse-spark-1.3'; // standard tier; Contributor deprecated Dec 16, 2026
const HAIKU = 'anthropic/claude-haiku-5.5';
const GEMINI = 'google/gemini-3.8-flash';
const LUNA = 'openai/gpt-5.6-luna';

/** Seat-to-model assignment for the retry game p-20261207-002, Dec 7,
 *  2026. Game p-20261206-001 played the three cheapest models
 *  (DeepSeek, Spark, Haiku). The retry p-20261207-001 rotated in
 *  Gemini and Luna with DeepSeek as the third seat, but was killed by
 *  SIGTERM after 57m 33s with no record saved, because the runner
 *  only wrote the record at game end. This game keeps the same
 *  lineup and adds checkpointing (see docs/checkpoint-notes.md), so
 *  a kill now leaves a resumable checkpoint on disk. Spark and Haiku
 *  sit out. Cost risk is real: Gemini is the most expensive model in
 *  the lineup ($0.83 in / $4.12 out per 1M tokens), so the $2 fuse
 *  may trip before a winner. That is the fuse doing its job: the game
 *  saves a partial record and stops. */
const GAME_MODELS = [GEMINI, LUNA, DEEPSEEK];
const GAME_MODEL_LABELS = ['Gemini 3.8 Flash', 'GPT-5.6 Luna', 'DeepSeek V4.1 Flash'];
const SIT_OUT_MODELS = [SPARK, HAIKU];
const SIT_OUT_LABELS = ['Muse Spark 1.3', 'Claude Haiku 5.5'];

function getApiKey(): string {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error('OPENROUTER_API_KEY is not set. Run through scripts/run-live.py.');
  return key;
}

function log(obj: Record<string, unknown>): void {
  console.log(JSON.stringify(obj));
}

/** Place the six setup settlements on a throwaway game, best-first. */
function setupThrowaway(seed: string): PioneersGame {
  const game = new PioneersGame({ seed });
  for (const seat of SETUP_ORDER) {
    const first = legalSetupPlacements(game, seat)[0];
    if (!first) throw new Error(`No legal setup placement for seat ${seat}.`);
    game.setupPlaceSettlement(seat, first.vertexId, first.roadEdgeId);
  }
  if (game.getPhase() !== 'playing') throw new Error('Throwaway setup did not finish.');
  return game;
}

/** Roll the dice and resolve a 7 on a throwaway game, stopping at the
 *  trade-build stage. Same shape as the test helper, inline so the
 *  live script does not import test code. */
function advanceThrowawayToTradeBuild(game: PioneersGame): void {
  game.rollDice();
  if (game.getTurnStage() === 'discard') {
    for (const seat of game.getPendingDiscards()) {
      const hand = game.handOf(seat);
      let left = Math.floor(handTotal(hand) / 2);
      const discards: Partial<Hand> = {};
      for (const r of RESOURCES) {
        if (left <= 0) break;
        const take = Math.min(hand[r], left);
        if (take > 0) {
          discards[r] = take;
          left -= take;
        }
      }
      game.discardCards(seat, discards);
    }
  }
  if (game.getTurnStage() === 'robber') {
    const seat = game.getCurrentPlayer();
    const first = legalRobberTargets(game, seat)[0];
    if (!first) throw new Error('No legal robber target.');
    game.moveRobber(seat, first.hexId, first.victimSeat);
  }
  if (game.getTurnStage() !== 'trade-build') throw new Error(`Expected trade-build, got ${game.getTurnStage()}.`);
}

/** Offline isolation checks: no live calls. Mirrors the Phase 2 prompt
 *  isolation tests on throwaway games. grantResources is used here
 *  only to give the throwaway game distinctive hands for the leak
 *  check; it is never called on the live game or by the driver.
 *  Returns the list of failures (empty means pass). */
function isolationChecks(): string[] {
  const failures: string[] = [];

  // Check 1: build prompts never carry another seat's hand or dev card.
  const game = setupThrowaway('spike-iso');
  advanceThrowawayToTradeBuild(game);
  game.grantResources(0, { wood: 7, sheep: 1, wheat: 1, ore: 1 });
  game.grantResources(1, { brick: 5 });
  game.grantResources(2, { sheep: 4 });
  const card = game.buyDevCard(0);
  const ownCardTag = `${card.type}#${card.id}`;
  const wood0 = game.handOf(0).wood;
  for (const seat of [0, 1, 2]) {
    const view = game.seatView(seat);
    const prompt = buildBuildPrompt(view, {
      builds: seat === 0 ? legalBuilds(game, 0) : [],
      bankTrades: [],
      playableDevCards: seat === 0 ? playableDevCards(game, 0, false) : [],
      devCardPlayedThisTurn: false,
    });
    if (seat === 0) {
      if (!prompt.includes(`wood=${wood0}`)) failures.push('seat 0: prompt missing its own wood count');
      if (!prompt.includes(ownCardTag)) failures.push('seat 0: prompt missing its own dev card');
    } else {
      if (prompt.includes(`wood=${wood0}`)) failures.push(`seat ${seat}: prompt leaks seat 0 wood count`);
      if (prompt.includes(ownCardTag)) failures.push(`seat ${seat}: prompt leaks seat 0 dev card`);
      if (!prompt.includes('Other hand counts:')) failures.push(`seat ${seat}: prompt missing other-hand counts`);
    }
  }

  // Check 2: trade prompts never carry another seat's hand composition.
  // Counts are read from the actual hands: setup already gives each
  // seat resources, so the granted amounts add to them.
  const game2 = setupThrowaway('spike-iso-trade');
  game2.grantResources(0, { ore: 6 });
  game2.grantResources(1, { wheat: 3 });
  const ore0 = game2.handOf(0).ore;
  const wheat1 = game2.handOf(1).wheat;
  const tradePrompt = buildTradePrompt(game2.seatView(1), [], {
    round: 1,
    maxRounds: 3,
    messagesSentThisRound: 0,
    maxMessagesPerRound: 2,
    budgetRemaining: 6000,
    pendingOffer: null,
    tradeIdeas: [],
    bankTrades: [],
    proposedThisWindow: false,
    isActivePlayer: false,
  });
  if (tradePrompt.includes(`ore=${ore0}`)) failures.push('trade prompt leaks seat 0 ore count');
  if (!tradePrompt.includes(`wheat=${wheat1}`)) failures.push('trade prompt missing seat 1 own wheat count');

  return failures;
}

async function runSpike(): Promise<void> {
  const started = Date.now();
  const isoFailures = isolationChecks();
  log({ step: 'isolation-checks', failures: isoFailures, passed: isoFailures.length === 0 });
  if (isoFailures.length > 0) {
    throw new Error(`Isolation checks failed: ${isoFailures.join('; ')}`);
  }

  const fuse = new FuseProvider(new OpenRouterProvider(), SPIKE_FUSE_USD);
  const apiKey = getApiKey();

  // Call 1: routine decision (setup placement), capped at 2048
  // (raised Dec 7, 2026).
  const setupGame = new PioneersGame({ seed: 'spike-live' });
  const setupAgent = new PioneersAgent({
    seatId: 0,
    provider: fuse,
    model: DEEPSEEK,
    getApiKey: () => apiKey,
  });
  let setup = await setupAgent.setupAct(setupGame.seatView(0), legalSetupPlacements(setupGame, 0), 1);
  let setupCall = setup.toolCalls.find((tc) => tc.name === 'place_settlement');
  if (!setupCall) {
    setup = await setupAgent.setupAct(setupGame.seatView(0), legalSetupPlacements(setupGame, 0), 1);
    setupCall = setup.toolCalls.find((tc) => tc.name === 'place_settlement');
  }
  const setupDiagnostic = buildAttemptDiagnostic({
    step: 'place_settlement',
    turn: 0,
    seatId: 0,
    attempt: 0,
    model: 'DeepSeek V4.1 Flash',
    expectedTool: 'place_settlement',
    text: setup.text,
    toolCalls: setup.toolCalls,
    finishReason: setup.stopReason,
    inputTokens: setup.usage.inputTokens,
    outputTokens: setup.usage.outputTokens,
    maxTokens: setup.maxTokens,
    costUsd: setup.usage.costUsd,
  });
  log({
    step: 'spike-setup-call',
    model: DEEPSEEK,
    maxTokens: setup.maxTokens,
    toolCalls: setup.toolCalls.map((tc) => tc.name),
    placeVertex: (setupCall?.arguments.vertex_id as number | undefined) ?? null,
    inputTokens: setup.usage.inputTokens,
    outputTokens: setup.usage.outputTokens,
    costUsd: setup.usage.costUsd,
    setupDiagnostic,
  });
  if (!setupCall) throw new Error('Spike failed: DeepSeek made no place_settlement tool call.');

  // Call 2: negotiation (trading window), capped at 2048.
  const tradeGame = setupThrowaway('spike-trade');
  advanceThrowawayToTradeBuild(tradeGame);
  const tradeAgent = new PioneersAgent({
    seatId: 0,
    provider: fuse,
    model: DEEPSEEK,
    getApiKey: () => apiKey,
  });
  const tradeCtx = {
    round: 1,
    maxRounds: 3,
    messagesSentThisRound: 0,
    maxMessagesPerRound: 2,
    budgetRemaining: 6000,
    pendingOffer: null,
    tradeIdeas: tradeIdeas(tradeGame, 0),
    bankTrades: legalBankTrades(tradeGame, 0),
    proposedThisWindow: false,
    isActivePlayer: true,
  };
  let trade = await tradeAgent.tradeAct(tradeGame.seatView(0), [], tradeCtx);
  let tradeCalls = trade.toolCalls.map((tc) => tc.name);
  if (tradeCalls.length === 0) {
    // One retry: a text-only reply ends the turn with nothing said.
    trade = await tradeAgent.tradeAct(tradeGame.seatView(0), [], tradeCtx);
    tradeCalls = trade.toolCalls.map((tc) => tc.name);
  }
  const tradeDiagnostic = buildAttemptDiagnostic({
    step: 'trade',
    turn: 0,
    seatId: 0,
    attempt: 0,
    model: 'DeepSeek V4.1 Flash',
    expectedTool: 'send_message',
    text: trade.text,
    toolCalls: trade.toolCalls,
    finishReason: trade.stopReason,
    inputTokens: trade.usage.inputTokens,
    outputTokens: trade.usage.outputTokens,
    maxTokens: trade.maxTokens,
    costUsd: trade.usage.costUsd,
  });
  log({
    step: 'spike-trade-call',
    model: DEEPSEEK,
    maxTokens: trade.maxTokens,
    toolCalls: tradeCalls,
    inputTokens: trade.usage.inputTokens,
    outputTokens: trade.usage.outputTokens,
    costUsd: trade.usage.costUsd,
    tradeDiagnostic,
  });
  if (tradeCalls.length === 0) {
    throw new Error('Spike failed: DeepSeek made no trade tool call after a retry.');
  }

  const usage = setupAgent.usage;
  const tradeUsage = tradeAgent.usage;
  const summary = {
    mode: 'spike',
    passed: true,
    model: DEEPSEEK,
    calls: usage.calls + tradeUsage.calls,
    inputTokens: usage.inputTokens + tradeUsage.inputTokens,
    outputTokens: usage.outputTokens + tradeUsage.outputTokens,
    costUsd: usage.costUsd + tradeUsage.costUsd,
    isolationChecksPassed: true,
    durationMs: Date.now() - started,
    fuseLimitUsd: SPIKE_FUSE_USD,
    spentUsd: fuse.spent,
    setupDiagnostic,
    tradeDiagnostic,
    at: new Date().toISOString(),
  };
  mkdirSync(RUNS_DIR, { recursive: true });
  writeFileSync(SPIKE_FILE, JSON.stringify(summary, null, 2));
  log({ step: 'spike-summary', ...summary, file: SPIKE_FILE });
}

function readSpikeCost(): number {
  if (!existsSync(SPIKE_FILE)) {
    throw new Error('No spike summary found: run --mode=spike first.');
  }
  return (JSON.parse(readFileSync(SPIKE_FILE, 'utf-8')) as { costUsd: number }).costUsd ?? 0;
}

interface PlayGameArgs {
  game: PioneersGame;
  ledger: TradeLedger;
  seats: DriverSeat[];
  fuse: FuseProvider;
  /** Original game fuse in USD (game share only, spike excluded).
   *  Recorded in checkpoints; on a resume this is the checkpoint's
   *  original fuse limit, not the remaining headroom. */
  fuseLimitUsd: number;
  spikeCost: number;
  models: string[];
  modelLabels: string[];
  resume: boolean;
  initialFallbacks: FallbackRecord[];
  initialDiagnostics: AttemptDiagnostic[];
}

/** Play one game (fresh or resumed) to a winner, the turn fuse, a
 *  cost-fuse trip, or an abort, with checkpointing on. Shared by the
 *  fresh-game and resume modes so both save the same record, summary,
 *  and checkpoints. */
async function playGame(args: PlayGameArgs): Promise<void> {
  const started = Date.now();
  const { game, ledger, seats, fuse, spikeCost } = args;
  const gameId = game.gameId;
  const seed = game.seed;
  log({
    step: args.resume ? 'resume-start' : 'game-start',
    gameId,
    seed,
    spikeCostUsd: spikeCost,
    gameFuseUsd: args.fuseLimitUsd,
    models: args.models,
    sitOutModels: SIT_OUT_MODELS,
  });

  const checkpointPath = join(RUNS_DIR, `${gameId}.checkpoint.json`);
  const checkpointSummaryPath = join(RUNS_DIR, `${gameId}-checkpoint-summary.json`);
  const holder: { current: GameCheckpoint | null } = { current: null };
  const writeCheckpoint = (cp: GameCheckpoint): void => {
    mkdirSync(RUNS_DIR, { recursive: true });
    writeFileSync(checkpointPath, JSON.stringify(cp, null, 2));
    writeFileSync(checkpointSummaryPath, JSON.stringify(buildCheckpointSummary(cp), null, 2));
    log({ step: 'checkpoint', turn: cp.turn, file: checkpointPath });
  };

  let turnLogged = 0;
  // Seeded from the checkpoint on a resume, so the saved record keeps
  // the full history; the driver gets the same seeds through
  // driverOpts and only adds new entries via these events.
  const fallbacks: FallbackRecord[] = [...args.initialFallbacks];
  const diagnostics: AttemptDiagnostic[] = [...args.initialDiagnostics];
  const events = {
    onDice: (turn: number) => {
      // Progress line every 10 turns: turn, VP, spend so far.
      if (turn >= turnLogged + 10) {
        turnLogged = turn;
        const vp = game.seatView(0).publicVp;
        log({ event: 'progress', turn, publicVp: vp, spentUsd: fuse.spent, calls: seats.reduce((s, x) => s + x.agent.usage.calls, 0) });
      }
    },
    onFallback: (fb: FallbackRecord) => {
      fallbacks.push(fb);
      log({ event: 'fallback', ...fb });
    },
    onAttemptDiagnostic: (d: AttemptDiagnostic) => {
      diagnostics.push(d);
      log({ event: 'attempt-diagnostic', step: d.step, seat: d.seatId, outcome: d.outcome, finishReason: d.finishReason, outputTokens: d.outputTokens, maxTokens: d.maxTokens });
    },
    onGameEnd: (winner: number | null, winReason: 'vp' | 'fuse' | null) => {
      log({ event: 'game-end', winner, winReason });
    },
  };

  const saveRecord = (partial: boolean, error: string | null) => {
    const usage: Record<number, SeatUsage> = {};
    for (const s of seats) usage[s.seatId] = s.agent.usage;
    const record = buildGameRecord(game, ledger, seats, usage, fallbacks, LIVE_COST_NOTE, diagnostics);
    const recordPath = join(RUNS_DIR, `${gameId}.json`);
    mkdirSync(RUNS_DIR, { recursive: true });
    writeFileSync(recordPath, JSON.stringify(record, null, 2));
    const totalCost = Object.values(usage).reduce((sum, u) => sum + u.costUsd, 0);
    const totalCalls = Object.values(usage).reduce((sum, u) => sum + u.calls, 0);
    const totalIn = Object.values(usage).reduce((sum, u) => sum + u.inputTokens, 0);
    const totalOut = Object.values(usage).reduce((sum, u) => sum + u.outputTokens, 0);
    const perSeat = Object.entries(usage).map(([seatId, u]) => ({
      seat: Number(seatId),
      model: args.models[Number(seatId)],
      modelLabel: args.modelLabels[Number(seatId)],
      calls: u.calls,
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      costUsd: u.costUsd,
      errors: u.errors,
      callsByBudget: u.callsByBudget,
      trade: u.trade,
    }));
    const winner = game.getWinner();
    const summary = {
      mode: 'game',
      gameId,
      seed,
      partial,
      error,
      winner,
      winnerVp: winner === null ? null : game.seatView(winner).myVp,
      publicVp: game.seatView(0).publicVp,
      winReason: game.getWinReason(),
      fuse: game.isFuse(),
      turns: game.getTurnNumber(),
      checkpointTurn: holder.current?.turn ?? null,
      durationMs: Date.now() - started,
      totalCostUsd: totalCost,
      spikeCostUsd: spikeCost,
      combinedCostUsd: spikeCost + totalCost,
      totalCalls,
      totalInputTokens: totalIn,
      totalOutputTokens: totalOut,
      perSeat,
      models: args.models,
      modelLabels: args.modelLabels,
      sitOutModels: SIT_OUT_MODELS,
      sitOutLabels: SIT_OUT_LABELS,
      messages: ledger.messages.length,
      tradeLogEntries: ledger.tradeLog.length,
      acceptedTrades: ledger.tradeLog.filter((e) => e.kind === 'accept').length,
      fallbacks,
      attemptDiagnostics: diagnostics,
    };
    writeFileSync(join(RUNS_DIR, `${gameId}-summary.json`), JSON.stringify(summary, null, 2));
    log({ step: 'game-summary', ...summary, recordFile: recordPath });
    return summary;
  };

  // Signal handler: save the latest checkpoint synchronously, plus a
  // partial record and summary marked as signal-ended, then exit
  // cleanly. The checkpoint is the resume state (last turn boundary);
  // the record is informational and may be mid-turn.
  installCheckpointSignalHandlers(() => {
    if (holder.current) {
      writeCheckpoint(holder.current);
      saveRecord(true, `ended on signal; checkpoint at turn ${holder.current.turn}`);
    } else {
      log({ step: 'signal-no-checkpoint', note: 'no checkpoint written yet' });
    }
  });

  const driverOpts = {
    costNote: LIVE_COST_NOTE,
    ledger,
    checkpointEveryTurns: 10,
    checkpointHolder: holder,
    onCheckpoint: writeCheckpoint,
    fuseLimitUsd: args.fuseLimitUsd,
    initialFallbacks: args.initialFallbacks,
    initialDiagnostics: args.initialDiagnostics,
  };

  try {
    const result = args.resume
      ? await runGameFrom(game, seats, events, driverOpts)
      : await runGame(game, seats, events, driverOpts);
    log({
      step: 'game-complete',
      winner: result.record.winner,
      winReason: result.record.winReason,
      turns: result.turns,
      fallbacks: result.fallbacks.length,
      diagnostics: result.attemptDiagnostics.length,
    });
    saveRecord(false, null);
  } catch (err) {
    // Fuse trip or any other abort: save the partial record and report
    // it as partial, then exit non-zero. The error text is scrubbed:
    // provider errors are scrubbed at the source, but this is the last
    // line of defence before anything is written to disk or logged.
    const message = scrubText(err instanceof Error ? err.message : String(err));
    log({ step: 'game-aborted', error: message, turns: game.getTurnNumber(), spentUsd: fuse.spent });
    saveRecord(true, message);
    throw new Error(`Live game aborted: ${message}`);
  }
}

async function runLiveGame(): Promise<void> {
  const spikeCost = readSpikeCost();
  const gameFuse = TOTAL_FUSE_USD - spikeCost;
  if (gameFuse <= 0) throw new Error(`No fuse headroom left: spike already cost $${spikeCost}.`);

  const fuse = new FuseProvider(new OpenRouterProvider(), gameFuse);
  const apiKey = getApiKey();
  const game = new PioneersGame({ seed: GAME_SEED, gameId: GAME_ID });
  const ledger = new TradeLedger(GAME_ID);
  const seats: DriverSeat[] = GAME_MODELS.map((model, seatId) => ({
    seatId,
    model: GAME_MODEL_LABELS[seatId] as string,
    agent: new PioneersAgent({
      seatId,
      provider: fuse,
      model,
      getApiKey: () => apiKey,
    }),
  }));

  await playGame({
    game,
    ledger,
    seats,
    fuse,
    fuseLimitUsd: gameFuse,
    spikeCost,
    models: [...GAME_MODELS],
    modelLabels: [...GAME_MODEL_LABELS],
    resume: false,
    initialFallbacks: [],
    initialDiagnostics: [],
  });
}

async function runResumeGame(checkpointPath: string): Promise<void> {
  const spikeCost = readSpikeCost();
  const cp = JSON.parse(readFileSync(checkpointPath, 'utf-8')) as GameCheckpoint;
  if (cp.kind !== 'pioneers-checkpoint') throw new Error(`${checkpointPath} is not a Pioneers checkpoint.`);
  const remaining = remainingFuseUsd(cp);
  log({
    step: 'resume-checkpoint',
    gameId: cp.gameId,
    checkpointTurn: cp.turn,
    spentUsd: cp.spentUsd,
    fuseLimitUsd: cp.fuseLimitUsd,
    remainingFuseUsd: remaining,
    models: cp.seats.map((s) => s.model),
  });
  if (remaining <= 0) throw new Error(`No fuse headroom left: checkpoint already spent $${cp.spentUsd} of $${cp.fuseLimitUsd}.`);

  const fuse = new FuseProvider(new OpenRouterProvider(), remaining);
  const apiKey = getApiKey();
  const game = restoreGame(cp);
  const ledger = restoreLedger(cp);
  const seats: DriverSeat[] = cp.seats.map((s) => {
    const agent = new PioneersAgent({
      seatId: s.seatId,
      provider: fuse,
      model: s.model,
      getApiKey: () => apiKey,
    });
    agent.importState(s.agent);
    return { seatId: s.seatId, model: s.modelLabel, agent };
  });

  await playGame({
    game,
    ledger,
    seats,
    fuse,
    fuseLimitUsd: cp.fuseLimitUsd,
    spikeCost,
    models: cp.seats.map((s) => s.model),
    modelLabels: cp.seats.map((s) => s.modelLabel),
    resume: true,
    initialFallbacks: cp.fallbacks,
    initialDiagnostics: cp.attemptDiagnostics,
  });
}

async function main(): Promise<void> {
  const mode = process.argv.find((a) => a.startsWith('--mode='))?.slice('--mode='.length);
  if (mode === 'spike') await runSpike();
  else if (mode === 'game') await runLiveGame();
  else if (mode === 'resume') {
    const checkpoint = process.argv.find((a) => a.startsWith('--checkpoint='))?.slice('--checkpoint='.length);
    if (!checkpoint) throw new Error('Usage: live-run.ts --mode=resume --checkpoint=runs/<id>.checkpoint.json');
    await runResumeGame(checkpoint);
  } else throw new Error('Usage: live-run.ts --mode=spike | --mode=game | --mode=resume --checkpoint=runs/<id>.checkpoint.json');
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  log({ step: 'error', error: scrubText(message) });
  process.exit(1);
});
