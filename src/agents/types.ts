// Shared types for the Phase 2 agent package (live OpenRouter provider
// added in Phase 3, src/agents/openrouter.ts).
// Shape follows the Werewolf agent package (agents/types.ts) where it
// fits: provider interface, transcript, tool definitions, usage,
// attempt diagnostics. Pioneers-specific: 3 seats, token budgets split
// into routine (1024) and negotiation (2048) caps, trade ledger types.
//
// The mock provider is free and touches no network. The OpenRouter
// provider is live: it only runs through scripts/run-live.py, which
// passes the key as a transient environment variable.

import type { Hand } from '../engine/types.js';

/** LLM providers. 'mock' is the deterministic offline provider;
 *  'openrouter' is the live adapter (Phase 3). The interface is kept
 *  compatible with the Werewolf ProviderAdapter shape. */
export type ProviderId = 'mock' | 'openrouter' | 'anthropic' | 'openai' | 'meta';

/** One seat at the table. All Phase 2 seats are AI-driven (mock). */
export interface SeatConfig {
  seatId: number;
  /** Model label for the record, e.g. 'mock-seat-0'. */
  model: string;
  /** Provider id. Phase 2 only runs 'mock'. */
  provider?: ProviderId;
}

/** Provider-agnostic conversation transcript. Adapters translate this to
 *  wire format. */
export type TranscriptMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string };

/** A tool the agent may call. `parameters` is a JSON Schema object. */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** One tool call requested by the model. */
export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** Token counts for a single provider round-trip. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

/** Trading-window token accounting for one seat. */
export interface ChatUsage extends TokenUsage {
  calls: number;
}

export function emptyChatUsage(): ChatUsage {
  return { inputTokens: 0, outputTokens: 0, calls: 0 };
}

/** Accumulated usage for one seat across a game. */
export interface SeatUsage extends TokenUsage {
  calls: number;
  /** Tool calls rejected by validation or by the engine. */
  errors: number;
  /** Trading-window breakout. Charged only for round-trips that produced
   *  at least one accepted message, an executed structured trade action,
   *  or an end_trading signal. Fully-rejected round-trips cost no
   *  budget, but still count in the totals above. */
  trade: ChatUsage;
  /** Cost in USD. Always 0 for the mock provider. Live providers
   *  report costUsd per round-trip (usage.cost when reported,
   *  otherwise priced from the catalog in openrouter.ts); the record
   *  says which in its cost note. */
  costUsd: number;
  /** True when every call in this usage came from the mock provider. */
  mock: boolean;
  /** How many provider calls were made at each output-token cap. The
   *  cap used per call, so a routine call that hit 4096 shows up here
   *  instead of hiding in a total. Keys are the cap as a string. */
  callsByBudget: Record<string, number>;
}

export function emptySeatUsage(mock: boolean): SeatUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    calls: 0,
    errors: 0,
    trade: emptyChatUsage(),
    costUsd: 0,
    mock,
    callsByBudget: {},
  };
}

/** Single round-trip request to a provider. */
export interface CompleteRequest {
  apiKey: string;
  model: string;
  system: string;
  transcript: TranscriptMessage[];
  tools: ToolDefinition[];
  maxTokens?: number;
}

/** Single round-trip response from a provider. */
export interface CompleteResponse {
  text: string;
  toolCalls: ToolCall[];
  usage: TokenUsage;
  stopReason: string;
  /** Cost in USD for this round-trip, when the provider reports it.
   *  The mock never reports one, so the total stays 0. */
  costUsd?: number;
}

/** Common interface every provider adapter implements.
 *  Implementations MUST NOT log or persist apiKey; it is passed per call only. */
export interface ProviderAdapter {
  id: ProviderId;
  label: string;
  complete(req: CompleteRequest): Promise<CompleteResponse>;
}

/** One chat message in the trading window, as recorded in the ledger. */
export interface ChatMessage {
  seq: number;
  turn: number;
  round: number;
  senderId: number;
  text: string;
  /** Tokens (in+out) of the provider round-trip that produced this message.
   *  When one call yields several messages each carries the call's full
   *  count: do NOT sum this column; ledger spend is authoritative. */
  tokens: number;
}

/** One structured trade offer pending in the trading window. At most one
 *  exists at a time. `give` is what fromSeat gives, `receive` is what
 *  fromSeat receives. A counter-offer is the same shape with kind
 *  'counter' and fromSeat set to the countering seat: accepting it
 *  executes the exchange in the opposite direction (the active player
 *  gives `receive` and receives `give`). */
export interface PendingOffer {
  fromSeat: number;
  toSeat: number | null;
  give: Partial<Hand>;
  receive: Partial<Hand>;
  round: number;
  kind: 'offer' | 'counter';
}

/** One tool-call outcome, recorded into the agent's history by the driver
 *  after it executes the batch from an act() call. */
export interface ToolResultRecord {
  /** Matches the `id` of the ToolCall this result answers. */
  toolCallId: string;
  ok: boolean;
  /** Short human-readable summary, e.g. `ok: built a road on edge 12`. */
  summary: string;
}

/** Why one provider round-trip did not produce a valid expected tool call.
 *  'success' is only used when a diagnostic is built for a call that did
 *  work; diagnostics stored in a record are normally the failures. */
export type AttemptOutcome =
  | 'success'
  | 'no_tool_call'
  | 'wrong_tool'
  | 'rejected'
  | 'malformed_args'
  | 'error';

/** One diagnosed provider attempt. Same shape as the Werewolf vote
 *  diagnostics fix: per attempt, the raw text (truncated), the tool
 *  calls present (names and args, or none), the finish reason, the
 *  token usage, the output-token cap the call was sent with, and the
 *  dispatch error with its code in brackets, e.g. '[bad_args] ...' or
 *  '[engine] ...'. Text is truncated to 500 chars: enough to see a
 *  reasoning tail or a bare claim, never a full transcript. No API key
 *  or prompt is stored. Public repo: the text preview, tool-call
 *  arguments, and error are scrubbed (scrub.ts) before they are stored,
 *  so a provider error echoing a key ID or token never lands in a record. */
export interface AttemptDiagnostic {
  step: string;
  turn: number;
  seatId: number;
  attempt: number;
  model: string;
  outcome: AttemptOutcome;
  textPreview: string;
  toolCalls: Array<{ name: string; arguments: Record<string, unknown> }>;
  finishReason: string;
  inputTokens: number;
  outputTokens: number;
  /** Output-token cap the call was sent with (1024 routine, 2048
   *  negotiation). A failure at exactly this output count with
   *  finishReason 'length' means the cap starved the model. */
  maxTokens?: number;
  costUsd?: number;
  error?: string;
}

export const MAX_DIAGNOSTIC_TEXT_CHARS = 500;

export function truncateDiagnosticText(text: string): string {
  if (text.length <= MAX_DIAGNOSTIC_TEXT_CHARS) return text;
  return `${text.slice(0, MAX_DIAGNOSTIC_TEXT_CHARS)}... [truncated]`;
}

import { scrubText, scrubValue } from './scrub.js';

/** Classify one act() round-trip against the tool the driver expected.
 *  Pass dispatchCode when the expected tool was present but dispatch
 *  rejected it ('bad_args' means malformed args, anything else is a
 *  rejection by validation or by the engine). Pass maxTokens so the
 *  diagnostic records the cap the call was sent with.
 *
 *  Public repo: the text preview, tool-call arguments, and dispatch
 *  error are scrubbed before they are stored. A provider error that
 *  echoes a key ID, a token, or a URL query is redacted at the source,
 *  never saved raw. See scrub.ts. */
export function buildAttemptDiagnostic(args: {
  step: string;
  turn: number;
  seatId: number;
  attempt: number;
  model: string;
  expectedTool: string;
  text: string;
  toolCalls: ToolCall[];
  finishReason: string;
  inputTokens: number;
  outputTokens: number;
  maxTokens?: number;
  costUsd?: number;
  dispatchCode?: string;
  dispatchError?: string;
}): AttemptDiagnostic {
  const { expectedTool, toolCalls } = args;
  const expected = toolCalls.find((tc) => tc.name === expectedTool);
  let outcome: AttemptOutcome;
  let error: string | undefined;
  if (expected) {
    if (args.dispatchCode) {
      outcome = args.dispatchCode === 'bad_args' ? 'malformed_args' : 'rejected';
      error = `[${args.dispatchCode}] ${args.dispatchError ?? args.dispatchCode}`;
    } else {
      outcome = 'success';
    }
  } else if (toolCalls.length === 0) {
    outcome = 'no_tool_call';
  } else {
    outcome = 'wrong_tool';
    error = `expected ${expectedTool}, got ${toolCalls.map((tc) => tc.name || '(empty name)').join(', ')}`;
  }
  return {
    step: args.step,
    turn: args.turn,
    seatId: args.seatId,
    attempt: args.attempt,
    model: args.model,
    outcome,
    textPreview: scrubText(truncateDiagnosticText(args.text ?? '')),
    toolCalls: toolCalls.map((tc) => ({
      name: tc.name,
      arguments: scrubValue(tc.arguments) as Record<string, unknown>,
    })),
    finishReason: args.finishReason ?? 'unknown',
    inputTokens: args.inputTokens,
    outputTokens: args.outputTokens,
    ...(args.maxTokens !== undefined ? { maxTokens: args.maxTokens } : {}),
    ...(args.costUsd !== undefined ? { costUsd: args.costUsd } : {}),
    ...(error ? { error: scrubText(error) } : {}),
  };
}
