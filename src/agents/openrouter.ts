// OpenRouter provider adapter for Pioneers agents.
// OpenAI-compatible /chat/completions endpoint, one model per seat.
// Shape follows the Werewolf adapter (werewolf-ai src/agents/openrouter.ts):
// system + transcript messages, tools in OpenAI function format,
// tool_choice always "auto" (Meta endpoints support only "auto"),
// usage { include: true } so OpenRouter returns usage.cost.
//
// Pioneers differences from Werewolf:
// - Token caps come from the request, never overridden: the agent
//   passes 2048 for routine decisions and 2048 for negotiation (routine
//   raised from 1024 on Dec 7, 2026, Ian approved, after 62 length
//   failures in live game p-20261206-001). The default here is 2048
//   (the routine cap), never 4096: a low cap can starve a reasoning
//   model, but the Werewolf lesson was the opposite waste (DeepSeek
//   vote calls burning the full 4096 budget with no tool call), and
//   the agent always sets the cap explicitly.
// - Provider errors are scrubbed at the source (scrub.ts) before they
//   are thrown, so a 402-style error URL carrying a key ID never
//   reaches a record, a diagnostic, or a log. See AGENTS.md.
//
// Connector rules (see custom.openrouter CONNECTOR.md):
// - The API key is passed per call in CompleteRequest.apiKey. This class
//   never logs it, never persists it, and never puts it in an error.
// - usage: { include: true } so OpenRouter returns usage.cost.

import type {
  CompleteRequest,
  CompleteResponse,
  ProviderAdapter,
  ToolCall,
  TranscriptMessage,
} from './types.js';
import { scrubText } from './scrub.js';

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

/** Default output cap when the request sets none. The Pioneers agent
 *  always sets one (2048 routine and negotiation), so this only
 *  guards direct callers. It is the routine cap, never 4096. */
export const DEFAULT_MAX_TOKENS = 2048;

/** The five-model league lineup, OpenRouter ids, with catalog prices
 *  per 1M tokens (input / output) used only as a cost fallback when
 *  OpenRouter does not report usage.cost. Prices verified Nov 24, 2026
 *  for Spark, Haiku, Luna, DeepSeek; Gemini 3.8 Flash from the league
 *  data (google/gemini-3.8-flash). Same lineup as Werewolf. */
export const OPENROUTER_MODELS = {
  'deepseek/deepseek-v4.1-flash': { label: 'DeepSeek V4.1 Flash', inPerM: 0.05, outPerM: 0.2 },
  'anthropic/claude-haiku-5.5': { label: 'Claude Haiku 5.5', inPerM: 0.1, outPerM: 0.5 },
  'meta/muse-spark-1.3-contributor': { label: 'Muse Spark 1.3 Contributor', inPerM: 0.1, outPerM: 0.2 },
  'meta/muse-spark-1.3': { label: 'Muse Spark 1.3', inPerM: 1.25, outPerM: 4.25 },
  'openai/gpt-5.6-luna': { label: 'GPT-5.6 Luna', inPerM: 0.2, outPerM: 1.2 },
  'google/gemini-3.8-flash': { label: 'Gemini 3.8 Flash', inPerM: 0.83, outPerM: 4.12 },
} as const;

export type OpenRouterModelId = keyof typeof OPENROUTER_MODELS;

interface WireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

function toWireMessages(system: string, transcript: TranscriptMessage[]): WireMessage[] {
  const messages: WireMessage[] = [{ role: 'system', content: system }];
  for (const m of transcript) {
    if (m.role === 'assistant') {
      const msg: WireMessage = { role: 'assistant', content: m.content };
      if (m.toolCalls && m.toolCalls.length > 0) {
        msg.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function' as const,
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        }));
      }
      messages.push(msg);
    } else if (m.role === 'tool') {
      messages.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content });
    } else {
      messages.push({ role: 'user', content: m.content });
    }
  }
  return messages;
}

/** Parse a tool-call arguments JSON string; malformed JSON becomes {}. */
function parseToolArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through to {}
  }
  return {};
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : ''))
      .join('');
  }
  return '';
}

interface OpenRouterResponse {
  choices?: Array<{
    message?: {
      content?: unknown;
      tool_calls?: Array<{
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    cost?: number;
  };
  error?: { message?: string; code?: number | string };
}

function pricedCost(model: string, inputTokens: number, outputTokens: number): number {
  const price = (OPENROUTER_MODELS as Record<string, { inPerM: number; outPerM: number } | undefined>)[model];
  if (!price) return 0;
  return (inputTokens * price.inPerM + outputTokens * price.outPerM) / 1_000_000;
}

function isTransportError(err: unknown): boolean {
  // Bare transport failures from fetch(): the live game
  // p-20261206-001 aborted on a bare 'fetch failed' with no HTTP
  // status at all. Only these are retried, once, below. HTTP error
  // responses (4xx/5xx) are not transport errors and are never retried.
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return (
    err.name === 'TypeError' ||
    msg.includes('fetch failed') ||
    msg.includes('network') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('eai_again') ||
    msg.includes('socket hang up') ||
    msg.includes('undici')
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class OpenRouterProvider implements ProviderAdapter {
  readonly id = 'openrouter' as const;
  readonly label = 'OpenRouter';

  async complete(req: CompleteRequest): Promise<CompleteResponse> {
    const body = {
      model: req.model,
      messages: toWireMessages(req.system, req.transcript),
      tools: req.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      })),
      // Meta endpoints support only "auto"; every other model accepts it too.
      tool_choice: 'auto',
      // The cap comes from the request (2048 routine and negotiation).
      // Never overridden to 4096 here.
      max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
      usage: { include: true },
    };

    // One retry on a bare transport error only (Dec 7, 2026): live
    // game p-20261206-001 aborted at turn 40 on a bare 'fetch failed'
    // with no HTTP status. A single re-attempt, after a short pause,
    // would likely have saved that 27-minute game. HTTP error
    // responses, cost-fuse trips, and engine errors are never retried.
    let res: Response;
    try {
      res = await fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${req.apiKey}`,
          'content-type': 'application/json',
          'HTTP-Referer': 'https://aiplaysboardgames.com',
          'X-Title': 'pioneers-ai',
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      if (!isTransportError(err)) throw err;
      await sleep(500);
      res = await fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${req.apiKey}`,
          'content-type': 'application/json',
          'HTTP-Referer': 'https://aiplaysboardgames.com',
          'X-Title': 'pioneers-ai',
        },
        body: JSON.stringify(body),
      });
    }

    if (!res.ok) {
      // Scrub at the source: a provider error body can echo a key ID
      // in a URL query (the Axis and Allies 402 lesson). The thrown
      // error must never carry one.
      const snippet = scrubText((await res.text()).slice(0, 500));
      throw new Error(`OpenRouter API error: ${res.status} ${res.statusText} - ${snippet}`.trim());
    }

    const json = (await res.json()) as OpenRouterResponse;
    if (json.error) {
      throw new Error(scrubText(`OpenRouter API error: ${json.error.message ?? JSON.stringify(json.error)}`));
    }
    const choice = json.choices?.[0];
    const message = choice?.message ?? {};
    const toolCalls: ToolCall[] = (message.tool_calls ?? []).map((tc) => ({
      id: tc.id ?? '',
      name: tc.function?.name ?? '',
      arguments: parseToolArgs(tc.function?.arguments),
    }));
    const inputTokens = json.usage?.prompt_tokens ?? 0;
    const outputTokens = json.usage?.completion_tokens ?? 0;
    const costUsd =
      typeof json.usage?.cost === 'number' ? json.usage.cost : pricedCost(req.model, inputTokens, outputTokens);

    return {
      text: messageText(message.content),
      toolCalls,
      usage: { inputTokens, outputTokens },
      stopReason: choice?.finish_reason ?? 'unknown',
      costUsd,
    };
  }
}

/** Thrown when the cost fuse trips. Distinct from provider errors so
 *  the runner can save a partial record instead of treating it as a
 *  crash. */
export class CostFuseError extends Error {
  readonly spentUsd: number;
  readonly limitUsd: number;
  constructor(spentUsd: number, limitUsd: number) {
    super(`Cost fuse tripped: $${spentUsd.toFixed(4)} spent, limit $${limitUsd.toFixed(2)}. Stopping.`);
    this.name = 'CostFuseError';
    this.spentUsd = spentUsd;
    this.limitUsd = limitUsd;
  }
}

/** Provider wrapper that trips a hard cost fuse. Two checks:
 *  - Before a call: if the spend so far plus a conservative estimate
 *    of the next call (the most expensive call seen so far, at least
 *    $0.002) would pass the limit, throw without starting the call.
 *    A call is never started when it would predictably exceed the
 *    remaining budget.
 *  - After a call: if the spend now exceeds the limit, throw instead
 *    of returning the response. The call has already been charged, so
 *    the runner reports the spent total and stops instead of starting
 *    another call.
 *  One instance is shared across all seats in a run, so the fuse is
 *  on the run total, not per seat. */
export class FuseProvider implements ProviderAdapter {
  readonly id = 'openrouter' as const;
  readonly label = 'OpenRouter (cost-fused)';
  private spentUsd = 0;
  private maxCallCostUsd = 0;
  constructor(
    private readonly inner: ProviderAdapter,
    private readonly limitUsd: number,
  ) {}
  get spent(): number {
    return this.spentUsd;
  }
  async complete(req: CompleteRequest): Promise<CompleteResponse> {
    const estimate = Math.max(this.maxCallCostUsd, 0.002);
    if (this.spentUsd + estimate > this.limitUsd) {
      throw new CostFuseError(this.spentUsd, this.limitUsd);
    }
    const resp = await this.inner.complete(req);
    const cost = resp.costUsd ?? 0;
    this.spentUsd += cost;
    if (cost > this.maxCallCostUsd) this.maxCallCostUsd = cost;
    if (this.spentUsd > this.limitUsd) {
      throw new CostFuseError(this.spentUsd, this.limitUsd);
    }
    return resp;
  }
}
