// Public exports for the Phase 2 agent package.
// Mock provider plus the live OpenRouter provider (Phase 3). The live
// provider touches the network and spends real money; it only runs
// through scripts/run-live.py, never in tests.

export { PioneersAgent, DECISION_MAX_TOKENS, NEGOTIATION_MAX_TOKENS, DEFAULT_HISTORY_WINDOW_TURNS, MissingApiKeyError } from './agent.js';
export type { AgentState } from './agent.js';
export { OpenRouterProvider, FuseProvider, CostFuseError, OPENROUTER_MODELS, OPENROUTER_BASE_URL, DEFAULT_MAX_TOKENS } from './openrouter.js';
export type { OpenRouterModelId } from './openrouter.js';
export type { AgentOptions, ActResult } from './agent.js';
export { MockProvider, MockHandler, MOCK_USAGE, defaultMockHandler, scriptedHandler, silentThenDefaultHandler, parseStateLine, parseSection, parsePendingOffer } from './mock.js';
export { TradeLedger, runTradingWindow, MAX_TRADE_ROUNDS, MAX_MESSAGES_PER_SEAT_PER_ROUND, TRADE_BUDGET_PER_WINDOW, TRADE_MAX_STRIKES } from './trading.js';
export type { TradeSeat, TradeEvents, TradeLogEntry, TradeLogKind, RunTradeWindowOpts, TradeLedgerState } from './trading.js';
export { runGame, runGameFrom } from './driver.js';
export { buildCheckpoint, buildCheckpointSummary, restoreGame, restoreLedger, remainingFuseUsd, installCheckpointSignalHandlers } from './checkpoint.js';
export type { GameCheckpoint, CheckpointSeat, CheckpointParts } from './checkpoint.js';
export type { DriverSeat, DriverEvents, DriverOptions, GameResult } from './driver.js';
export { buildGameRecord, MOCK_COST_NOTE, LIVE_COST_NOTE } from './record.js';
export type { FallbackRecord, FullGameRecord } from './record.js';
export { TOOLS, TOOL_NAMES, toolsForWindow, validateMessageText, validateRecipients, validateOfferShape } from './tools.js';
export type { DispatchResult } from './tools.js';
export { dispatchPlaceSettlement, dispatchDiscard, dispatchMoveRobber, dispatchTradeWithBank, dispatchBuildRoad, dispatchBuildSettlement, dispatchBuildCity, dispatchBuyDevCard, dispatchPlayDevCard } from './tools.js';
export { legalSetupPlacements, legalBuilds, legalBankTrades, legalRobberTargets, stealableVictims, validateRobberTarget, validateRoadBuilding, validateYearOfPlenty, validateMonopoly, validateDevPlay, playableDevCards, tradeIdeas, handWith, isValidHandShape, handTotalOf } from './legal.js';
export type { SetupPlacement, BuildOption, BankTradeOption, RobberTarget, PlayableDevCard, ValidationResult, DevPlayValidation } from './legal.js';
export { buildStateBlock, buildSystemPrompt, buildSetupPrompt, buildDiscardPrompt, buildRobberPrompt, buildTradePrompt, buildBuildPrompt, formatHand } from './prompts.js';
export type { TradePromptContext, BuildPromptContext } from './prompts.js';
export { buildAttemptDiagnostic, truncateDiagnosticText, MAX_DIAGNOSTIC_TEXT_CHARS, emptySeatUsage, emptyChatUsage } from './types.js';
export type { ProviderId, SeatConfig, TranscriptMessage, ToolDefinition, ToolCall, TokenUsage, ChatUsage, SeatUsage, CompleteRequest, CompleteResponse, ProviderAdapter, ChatMessage, PendingOffer, ToolResultRecord, AttemptOutcome, AttemptDiagnostic } from './types.js';
export { scrubText, scrubValue } from './scrub.js';
