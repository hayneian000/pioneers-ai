// One LLM seat at the table. Builds prompts ONLY from its own SeatView
// (already filtered by the engine for the isolation invariant) plus the
// legal options and trading-window messages the driver hands it. It has
// no access path to other agents' histories, system prompts, or private
// messages. The driver (not this class) executes tool calls against the
// engine.
//
// Token budgets, per the spec and the Werewolf lesson (DeepSeek vote
// calls in Werewolf game 001 hit the 4096 cap with no tool call):
// - Routine decision calls (setup, discard, robber, build, dev play):
//   DECISION_MAX_TOKENS = 2048. Raised Dec 7, 2026 by Ian's approval
//   after live game p-20261206-001: 62 finishReason 'length' failures,
//   52 of them at the old 1024 cap (Spark worst, 46 total), 10 at 2048.
//   A decision needs one tool call of about 20-50 tokens, so it does
//   not need the 4096 default. A low cap bounds the waste when a
//   reasoning model burns its budget before emitting a tool call, but
//   1024 starved reasoning models too often. Never 4096 for a routine
//   call.
// - Negotiation calls (trading window): NEGOTIATION_MAX_TOKENS = 2048.
//   Talk needs real text, so the cap is looser, but still half the old
//   waste. The 3-round window cap is the main cost control.
// The cap used per call is recorded in the seat usage (callsByBudget)
// and in every attempt diagnostic (maxTokens), so a failure at exactly
// the cap with finishReason 'length' is diagnosable as cap starvation.

import type { SeatView } from '../engine/types.js';
import {
  buildBuildPrompt,
  buildDiscardPrompt,
  buildRobberPrompt,
  buildSetupPrompt,
  buildSystemPrompt,
  buildTradePrompt,
  type BuildPromptContext,
  type TradePromptContext,
} from './prompts.js';
import { toolsForWindow } from './tools.js';
import type { BankTradeOption, BuildOption, PlayableDevCard, RobberTarget, SetupPlacement } from './legal.js';
import {
  emptyChatUsage,
  emptySeatUsage,
  type ChatMessage,
  type CompleteRequest,
  type ProviderAdapter,
  type SeatUsage,
  type ToolCall,
  type ToolDefinition,
  type ToolResultRecord,
  type TranscriptMessage,
} from './types.js';

/** Default history window: the last 4 transcript turns per seat. */
export const DEFAULT_HISTORY_WINDOW_TURNS = 4;

/** Output cap for routine single-tool decision acts. See the header. */
export const DECISION_MAX_TOKENS = 2048;

/** Output cap for trading-window negotiation acts. See the header. */
export const NEGOTIATION_MAX_TOKENS = 2048;

export class MissingApiKeyError extends Error {
  readonly seatId: number;
  constructor(seatId: number) {
    super(`No API key available for seat ${seatId}.`);
    this.name = 'MissingApiKeyError';
    this.seatId = seatId;
  }
}

/** Serializable per-seat agent state for checkpointing: the private
 *  conversation history (last transcript turns, with tool calls and
 *  tool results paired), the per-turn sizes that keep the history
 *  window trimming correct, and the accumulated usage. Plain JSON, so
 *  a resumed seat sees the same recent context the uninterrupted seat
 *  would have seen, and its cost and call counts continue from the
 *  checkpoint instead of restarting at zero. */
export interface AgentState {
  history: TranscriptMessage[];
  turnSizes: number[];
  totalUsage: SeatUsage;
}

export interface AgentOptions {  seatId: number;
  provider: ProviderAdapter;
  model: string;
  getApiKey: () => string | null;
  /**
   * How many recent transcript turns to keep in the seat's private history.
   * A "turn" is one act() round-trip: its response plus the tool results
   * the driver records for it. Older turns are dropped from the front,
   * whole, so every assistant tool_calls entry stays paired with its tool
   * responses, which provider APIs require.
   */
  historyWindowTurns?: number;
}

export interface ActResult {
  toolCalls: ToolCall[];
  text: string;
  /** Provider finish reason for THIS act call, e.g. 'tool_calls', 'stop',
   *  or 'length' when the output cap was hit before a tool call. */
  stopReason: string;
  /** Output-token cap this call was sent with (2048 routine and
   *  negotiation, after the Dec 7, 2026 raise). Recorded in diagnostics
   *  and in callsByBudget. */
  maxTokens: number;
  /** Token usage consumed by THIS act call (the accumulated total is on `usage`). */
  usage: SeatUsage;
}

export class PioneersAgent {
  private readonly seatId: number;
  private readonly provider: ProviderAdapter;
  private readonly model: string;
  private readonly getApiKey: () => string | null;
  private readonly historyWindowTurns: number;
  /** Private conversation memory for THIS seat only. Never exposed. */
  private history: TranscriptMessage[] = [];
  private turnSizes: number[] = [];
  private totalUsage: SeatUsage;

  constructor(opts: AgentOptions) {
    this.seatId = opts.seatId;
    this.provider = opts.provider;
    this.model = opts.model;
    this.getApiKey = opts.getApiKey;
    this.historyWindowTurns = opts.historyWindowTurns ?? DEFAULT_HISTORY_WINDOW_TURNS;
    this.totalUsage = emptySeatUsage(opts.provider.id === 'mock');
  }

  /** Drop transcript turns older than the window, whole turns from the
   *  front. Called at the start of every act(), before the fresh prompt
   *  is appended. */
  private trimHistory(): void {
    const w = this.historyWindowTurns;
    if (w <= 0) return; // 0 (or negative) = unbounded
    let drop = 0;
    while (this.turnSizes.length > w) drop += this.turnSizes.shift() as number;
    if (drop > 0) this.history.splice(0, drop);
  }

  /** Shared single-round-trip implementation behind every act method:
   *  build the prompt from the seat's own inputs, send it, and file the
   *  response in the private history. Tool results are recorded afterwards
   *  by the driver via recordToolResults. */
  private async complete(
    userPrompt: string,
    tools: ToolDefinition[],
    maxTokens: number,
  ): Promise<ActResult> {
    // The mock provider needs no key. Every real provider does.
    const apiKey = this.getApiKey();
    if (!apiKey && this.provider.id !== 'mock') throw new MissingApiKeyError(this.seatId);

    this.trimHistory();
    const historyBefore = this.history.length;
    const system = buildSystemPrompt(this.seatId, this.model);
    const transcript: TranscriptMessage[] = [...this.history, { role: 'user', content: userPrompt }];
    const delta: SeatUsage = emptySeatUsage(this.provider.id === 'mock');

    const req: CompleteRequest = {
      apiKey: apiKey ?? 'mock-key',
      model: this.model,
      system,
      transcript,
      tools,
      maxTokens,
    };
    const resp = await this.provider.complete(req);
    delta.inputTokens += resp.usage.inputTokens;
    delta.outputTokens += resp.usage.outputTokens;
    delta.calls += 1;
    // Cost accounting: live providers report costUsd per round-trip.
    // Mock providers report none, so the total stays 0 and the record
    // stays labelled mock.
    delta.costUsd += resp.costUsd ?? 0;
    delta.callsByBudget[String(maxTokens)] = (delta.callsByBudget[String(maxTokens)] ?? 0) + 1;

    const assistantMsg: TranscriptMessage = { role: 'assistant', content: resp.text };
    if (resp.toolCalls.length > 0) assistantMsg.toolCalls = resp.toolCalls;
    this.history.push(assistantMsg);
    this.turnSizes.push(this.history.length - historyBefore);

    this.totalUsage.inputTokens += delta.inputTokens;
    this.totalUsage.outputTokens += delta.outputTokens;
    this.totalUsage.calls += delta.calls;
    this.totalUsage.costUsd += delta.costUsd;
    this.totalUsage.callsByBudget[String(maxTokens)] =
      (this.totalUsage.callsByBudget[String(maxTokens)] ?? 0) + 1;

    return { toolCalls: resp.toolCalls, text: resp.text, stopReason: resp.stopReason, maxTokens, usage: { ...delta } };
  }

  /** Model label for diagnostics, e.g. 'mock-seat-0'. */
  getModel(): string {
    return this.model;
  }

  /** Setup draft: place one settlement and one road. Routine decision:
   *  capped at DECISION_MAX_TOKENS. */
  async setupAct(view: SeatView, placements: SetupPlacement[], placementNumber: number): Promise<ActResult> {
    return this.complete(
      buildSetupPrompt(view, placements, placementNumber),
      toolsForWindow('setup'),
      DECISION_MAX_TOKENS,
    );
  }

  /** Discard on a 7. Routine decision: capped at DECISION_MAX_TOKENS. */
  async discardAct(view: SeatView, discardNeeded: number): Promise<ActResult> {
    return this.complete(
      buildDiscardPrompt(view, discardNeeded),
      toolsForWindow('discard'),
      DECISION_MAX_TOKENS,
    );
  }

  /** Robber move on a 7. Routine decision: capped at DECISION_MAX_TOKENS. */
  async robberAct(view: SeatView, targets: RobberTarget[]): Promise<ActResult> {
    return this.complete(
      buildRobberPrompt(view, targets),
      toolsForWindow('robber'),
      DECISION_MAX_TOKENS,
    );
  }

  /** One act in the trading window. Negotiation: capped at
   *  NEGOTIATION_MAX_TOKENS, looser than routine calls because talk
   *  needs real text. */
  async tradeAct(view: SeatView, messages: ChatMessage[], ctx: TradePromptContext): Promise<ActResult> {
    return this.complete(
      buildTradePrompt(view, messages, ctx),
      toolsForWindow('trade'),
      NEGOTIATION_MAX_TOKENS,
    );
  }

  /** One act in the build phase: build, buy, play, bank-trade, or end
   *  the turn. Routine decision: capped at DECISION_MAX_TOKENS. */
  async buildAct(view: SeatView, ctx: BuildPromptContext): Promise<ActResult> {
    return this.complete(
      buildBuildPrompt(view, ctx),
      toolsForWindow('build'),
      DECISION_MAX_TOKENS,
    );
  }

  /** Charge tokens against the trading-window budget breakout. Called by
   *  the trading driver only for round-trips that produced at least one
   *  accepted message, an executed structured trade action, or an
   *  end_trading signal. Fully-rejected round-trips cost no budget
   *  (they still count in the totals above). */
  chargeTrade(inputTokens: number, outputTokens: number): void {
    this.totalUsage.trade.inputTokens += inputTokens;
    this.totalUsage.trade.outputTokens += outputTokens;
    this.totalUsage.trade.calls += 1;
  }

  /** Token usage accumulated across all act() calls for this seat. */
  get usage(): SeatUsage {
    return {
      ...this.totalUsage,
      trade: { ...this.totalUsage.trade },
      callsByBudget: { ...this.totalUsage.callsByBudget },
    };
  }

  /** Record the outcomes of this seat's own tool calls into the private
   *  history as `{role:'tool'}` messages. The driver calls this after
   *  executing each batch. Two purposes: provider APIs require every
   *  assistant `tool_calls` entry to have a matching tool response, and
   *  the model sees what succeeded and why rejections happened before its
   *  next act(). */
  recordToolResults(results: ToolResultRecord[]): void {
    for (const r of results) {
      this.history.push({ role: 'tool', toolCallId: r.toolCallId, content: r.summary });
    }
    if (this.turnSizes.length === 0) this.turnSizes.push(0);
    this.turnSizes[this.turnSizes.length - 1] = (this.turnSizes[this.turnSizes.length - 1] as number) + results.length;
  }

  /** Forget this seat's private conversation memory. */
  resetHistory(): void {
    this.history = [];
    this.turnSizes = [];
  }

  /** Capture this seat's history and usage as plain JSON, for a
   *  checkpoint. Deep-copied: later acts do not mutate the snapshot. */
  exportState(): AgentState {
    return JSON.parse(
      JSON.stringify({ history: this.history, turnSizes: this.turnSizes, totalUsage: this.totalUsage }),
    ) as AgentState;
  }

  /** Restore history and usage captured by exportState(). The seat
   *  continues exactly where the checkpoint left it: same recent
   *  transcript turns in its prompts, same accumulated cost and calls. */
  importState(state: AgentState): void {
    const copy = JSON.parse(JSON.stringify(state)) as AgentState;
    this.history = copy.history;
    this.turnSizes = copy.turnSizes;
    this.totalUsage = copy.totalUsage;
  }
}

/** Re-exported for drivers that only need the delta shape. */
export type { ChatMessage, BankTradeOption, BuildOption, PlayableDevCard };
export { emptyChatUsage };
