// OpenRouter adapter tests. Offline: global fetch is stubbed, no network,
// no key, no spend. Verifies the wire shape, token caps, usage and cost
// accounting, error scrubbing, and the cost-fuse wrapper.
//
// Public repo: every fake secret below is an obviously fake marker (the
// word FAKE, short made-up values), never a realistic key, token, or
// key ID, even as a fixture.

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  OpenRouterProvider,
  FuseProvider,
  CostFuseError,
  OPENROUTER_MODELS,
  DEFAULT_MAX_TOKENS,
} from '../src/agents/openrouter.js';
import type { CompleteRequest, CompleteResponse, ProviderAdapter } from '../src/agents/types.js';

function baseRequest(overrides: Partial<CompleteRequest> = {}): CompleteRequest {
  return {
    apiKey: 'test-key-never-logged',
    model: 'deepseek/deepseek-v4.1-flash',
    system: 'You are Seat 0.',
    transcript: [{ role: 'user', content: 'Place a settlement.' }],
    tools: [
      {
        name: 'place_settlement',
        description: 'Place a settlement and a road.',
        parameters: { type: 'object', properties: { vertex_id: { type: 'integer' } }, required: ['vertex_id'] },
      },
    ],
    maxTokens: 1024,
    ...overrides,
  };
}

function stubFetch(body: unknown, ok = true, status = 200, statusText = 'OK'): { calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return {
        ok,
        status,
        statusText,
        text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
        json: async () => body,
      } as Response;
    }),
  );
  return { calls };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('OpenRouterProvider', () => {
  it('posts to the OpenRouter chat completions endpoint with tool_choice auto', async () => {
    const { calls } = stubFetch({
      choices: [
        {
          message: {
            content: 'Placing.',
            tool_calls: [{ id: 'call-1', function: { name: 'place_settlement', arguments: '{"vertex_id":12}' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 500, completion_tokens: 40, cost: 0.000033 },
    });
    const provider = new OpenRouterProvider();
    const resp = await provider.complete(baseRequest());
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    const sent = JSON.parse(String(calls[0]?.init.body));
    expect(sent.model).toBe('deepseek/deepseek-v4.1-flash');
    expect(sent.tool_choice).toBe('auto');
    expect(sent.max_tokens).toBe(1024);
    expect(sent.usage).toEqual({ include: true });
    expect(sent.messages[0]).toEqual({ role: 'system', content: 'You are Seat 0.' });
    expect(sent.messages[1]).toEqual({ role: 'user', content: 'Place a settlement.' });
    expect(sent.tools[0].function.name).toBe('place_settlement');
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-key-never-logged');
    expect(resp.text).toBe('Placing.');
    expect(resp.toolCalls).toEqual([{ id: 'call-1', name: 'place_settlement', arguments: { vertex_id: 12 } }]);
    expect(resp.usage).toEqual({ inputTokens: 500, outputTokens: 40 });
    expect(resp.costUsd).toBeCloseTo(0.000033, 10);
    expect(resp.stopReason).toBe('tool_calls');
  });

  it('takes maxTokens from the request, never overriding it to 4096', async () => {
    const { calls } = stubFetch({
      choices: [{ message: { content: 'hi', tool_calls: [] }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });
    const provider = new OpenRouterProvider();
    await provider.complete(baseRequest({ maxTokens: 2048 }));
    expect(JSON.parse(String(calls[0]?.init.body)).max_tokens).toBe(2048);
    await provider.complete(baseRequest({ maxTokens: 1024 }));
    expect(JSON.parse(String(calls[1]?.init.body)).max_tokens).toBe(1024);
  });

  it('defaults to the routine cap, not 4096, when the request sets no cap', async () => {
    const { calls } = stubFetch({
      choices: [{ message: { content: 'hi', tool_calls: [] }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });
    expect(DEFAULT_MAX_TOKENS).toBe(2048);
    const provider = new OpenRouterProvider();
    const req = baseRequest();
    delete req.maxTokens;
    await provider.complete(req);
    expect(JSON.parse(String(calls[0]?.init.body)).max_tokens).toBe(2048);
  });

  it('retries once on a bare fetch failed transport error, then succeeds', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let attempts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        attempts += 1;
        if (attempts === 1) throw new TypeError('fetch failed');
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: async () => '{}',
          json: async () => ({
            choices: [{ message: { content: 'ok', tool_calls: [] }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.00001 },
          }),
        } as Response;
      }),
    );
    const provider = new OpenRouterProvider();
    const resp = await provider.complete(baseRequest());
    expect(calls).toHaveLength(2);
    expect(resp.text).toBe('ok');
  });

  it('gives up after the one transport retry, with exactly two attempts', async () => {
    let attempts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        attempts += 1;
        throw new TypeError('fetch failed');
      }),
    );
    const provider = new OpenRouterProvider();
    await expect(provider.complete(baseRequest())).rejects.toThrow('fetch failed');
    expect(attempts).toBe(2);
  });

  it('does not retry a non-200 HTTP error response', async () => {
    const { calls } = stubFetch({ error: { message: 'insufficient credits', code: 402 } }, false, 402, 'Payment Required');
    const provider = new OpenRouterProvider();
    await expect(provider.complete(baseRequest())).rejects.toThrow('OpenRouter API error: 402');
    expect(calls).toHaveLength(1);
  });

  it('converts assistant tool calls and tool results back to wire format', async () => {
    const { calls } = stubFetch({
      choices: [{ message: { content: '', tool_calls: [] }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });
    const provider = new OpenRouterProvider();
    await provider.complete(
      baseRequest({
        transcript: [
          { role: 'user', content: 'Place a settlement.' },
          { role: 'assistant', content: 'Placing.', toolCalls: [{ id: 'c1', name: 'place_settlement', arguments: { vertex_id: 3 } }] },
          { role: 'tool', toolCallId: 'c1', content: 'ok: placed settlement' },
        ],
      }),
    );
    const sent = JSON.parse(String(calls[0]?.init.body));
    expect(sent.messages[2]).toEqual({
      role: 'assistant',
      content: 'Placing.',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'place_settlement', arguments: '{"vertex_id":3}' } }],
    });
    expect(sent.messages[3]).toEqual({ role: 'tool', tool_call_id: 'c1', content: 'ok: placed settlement' });
  });

  it('falls back to catalog pricing when usage.cost is absent', async () => {
    stubFetch({
      choices: [{ message: { content: 'hi', tool_calls: [] }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 },
    });
    const provider = new OpenRouterProvider();
    const resp = await provider.complete(baseRequest());
    // DeepSeek 0.05 in + 0.20 out per 1M tokens.
    expect(resp.costUsd).toBeCloseTo(0.25, 10);
  });

  it('returns empty arguments for malformed tool-call JSON instead of throwing', async () => {
    stubFetch({
      choices: [
        {
          message: {
            content: '',
            tool_calls: [{ id: 'call-9', function: { name: 'place_settlement', arguments: '{not json' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });
    const provider = new OpenRouterProvider();
    const resp = await provider.complete(baseRequest());
    expect(resp.toolCalls).toEqual([{ id: 'call-9', name: 'place_settlement', arguments: {} }]);
  });

  it('throws a key-free error on a non-200 response', async () => {
    stubFetch({ error: { message: 'insufficient credits', code: 402 } }, false, 402, 'Payment Required');
    const provider = new OpenRouterProvider();
    await expect(provider.complete(baseRequest())).rejects.toThrow('OpenRouter API error: 402');
    await expect(provider.complete(baseRequest())).rejects.not.toThrow('test-key-never-logged');
  });

  it('redacts a key ID in a 402-style error URL before throwing', async () => {
    // Fake 402 body of the kind that once leaked a key ID in Axis and
    // Allies: an error URL carrying the key ID in its query string.
    // Markers are obviously fake (FAKE, short made-up values).
    stubFetch(
      '402 Payment Required: https://openrouter.ai/api/v1/auth/key?key_id=FAKEKEYID9&detail=insufficient',
      false,
      402,
      'Payment Required',
    );
    const provider = new OpenRouterProvider();
    await expect(provider.complete(baseRequest())).rejects.toThrow('OpenRouter API error: 402');
    try {
      await provider.complete(baseRequest());
      expect.unreachable();
    } catch (err) {
      const message = (err as Error).message;
      expect(message).not.toContain('FAKEKEYID9');
      expect(message).not.toContain('key_id=');
      expect(message).not.toContain('?key_id');
      expect(message).toContain('https://openrouter.ai/api/v1/auth/key');
    }
  });

  it('redacts a fake sk- key echoed in a provider error body', async () => {
    stubFetch('error: key sk-FAKE12345678 was rejected', false, 401, 'Unauthorized');
    const provider = new OpenRouterProvider();
    try {
      await provider.complete(baseRequest());
      expect.unreachable();
    } catch (err) {
      const message = (err as Error).message;
      expect(message).not.toContain('sk-FAKE12345678');
      expect(message).toContain('[redacted-key]');
    }
  });

  it('knows the five-model lineup with prices', () => {
    expect(Object.keys(OPENROUTER_MODELS)).toEqual([
      'deepseek/deepseek-v4.1-flash',
      'anthropic/claude-haiku-5.5',
      'meta/muse-spark-1.3-contributor',
      'meta/muse-spark-1.3',
      'openai/gpt-5.6-luna',
      'google/gemini-3.8-flash',
    ]);
  });
});

describe('FuseProvider', () => {
  function stubInner(costs: number[]): { provider: ProviderAdapter; callsMade: () => number } {
    let calls = 0;
    const provider: ProviderAdapter = {
      id: 'openrouter',
      label: 'stub',
      complete: async (): Promise<CompleteResponse> => {
        const cost = costs[calls] ?? 0;
        calls += 1;
        return { text: '', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 }, stopReason: 'stop', costUsd: cost };
      },
    };
    return { provider, callsMade: () => calls };
  }

  it('passes calls through under the limit and tracks spend', async () => {
    const inner = stubInner([0.01, 0.01]);
    const fuse = new FuseProvider(inner.provider, 1.0);
    await fuse.complete(baseRequest());
    await fuse.complete(baseRequest());
    expect(inner.callsMade()).toBe(2);
    expect(fuse.spent).toBeCloseTo(0.02, 10);
  });

  it('trips after a call pushes spend over the limit', async () => {
    // First call is cheap (0.1), so the second call starts; it costs
    // 1.0, pushing spend to 1.1 over the 1.0 limit: post-call trip.
    const inner = stubInner([0.1, 1.0]);
    const fuse = new FuseProvider(inner.provider, 1.0);
    await fuse.complete(baseRequest());
    await expect(fuse.complete(baseRequest())).rejects.toBeInstanceOf(CostFuseError);
    expect(inner.callsMade()).toBe(2);
    expect(fuse.spent).toBeCloseTo(1.1, 10);
  });

  it('refuses to start a call that would predictably exceed the remaining budget', async () => {
    const inner = stubInner([0.6, 0.6]);
    const fuse = new FuseProvider(inner.provider, 1.0);
    await fuse.complete(baseRequest()); // spent 0.6; next call would cost ~0.6, over the 1.0 limit
    await expect(fuse.complete(baseRequest())).rejects.toBeInstanceOf(CostFuseError);
    expect(inner.callsMade()).toBe(1); // the tripped call never started
    expect(fuse.spent).toBeCloseTo(0.6, 10);
  });
});
