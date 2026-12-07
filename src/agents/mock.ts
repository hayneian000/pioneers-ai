// Mock provider for Phase 2 tests. Deterministic, no network, no spend.
// A MockProvider is built for one seat: its handler closes over that
// seat's scripted behaviour. The default handler parses the STATE block
// in the prompt (see prompts.ts for the exact labels) and picks a legal
// tool call: first legal setup placement, first legal robber target,
// discard in resource order, first trade idea, accept a pending offer
// only when it can pay and wants what it receives, first legal build
// (city, then settlement, then road, then buy a dev card), play a
// playable dev card first. Tests supply custom handlers to script
// specific behaviour, e.g. a seat that proposes a gift trade, or one
// that answers text-only.
//
// Fixed usage per call (100 in, 20 out) so budget accounting is testable.
// Cost is always zero: the mock is free. Tool-call ids are per-provider
// instance, starting at 1, so two games run with fresh providers are
// byte-identical in their records, including diagnostics.

import type { CompleteRequest, CompleteResponse, ProviderAdapter, ToolCall } from './types.js';
import { RESOURCES } from '../engine/types.js';
import type { Resource } from '../engine/types.js';

/** A scripted response for one provider round-trip. */
export type MockHandler = (req: CompleteRequest) => CompleteResponse;

export const MOCK_USAGE = { inputTokens: 100, outputTokens: 20 } as const;

/** Parse one `Label: value` line from the STATE block in the prompt. */
export function parseStateLine(prompt: string, label: string): string | null {
  const match = prompt.match(new RegExp(`^${label}: (.*)$`, 'm'));
  return match ? (match[1] as string).trim() : null;
}

/** Parse the lines of a section headed by `header`, up to the next
 *  blank line. Used for LEGAL SETUP and LEGAL ROBBER. */
export function parseSection(prompt: string, header: string): string[] {
  const lines = prompt.split('\n');
  const start = lines.findIndex((l) => l.trim() === header);
  if (start === -1) return [];
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = (lines[i] as string).trim();
    if (line === '') break;
    out.push(line);
  }
  return out;
}

function parseHandCounts(value: string | null): Record<Resource, number> {
  const hand: Record<Resource, number> = { wood: 0, brick: 0, sheep: 0, wheat: 0, ore: 0 };
  if (!value) return hand;
  for (const part of value.split(' ')) {
    const [name, count] = part.split('=');
    if (name && count !== undefined && RESOURCES.includes(name as Resource)) {
      hand[name as Resource] = Number.parseInt(count, 10) || 0;
    }
  }
  return hand;
}

function parseHandShort(value: string): Partial<Record<Resource, number>> {
  const out: Partial<Record<Resource, number>> = {};
  if (value === 'nothing') return out;
  for (const part of value.split(', ')) {
    const match = part.match(/^(\d+) (\w+)$/);
    if (match && RESOURCES.includes(match[2] as Resource)) {
      out[match[2] as Resource] = Number.parseInt(match[1] as string, 10);
    }
  }
  return out;
}

/** Parse a pending-offer line into its parts, or null when there is no
 *  pending offer. */
export function parsePendingOffer(
  value: string | null,
): { fromSeat: number; toSeat: number | null; give: Partial<Record<Resource, number>>; receive: Partial<Record<Resource, number>>; kind: 'offer' | 'counter' } | null {
  if (!value || value === 'none') return null;
  const match = value.match(/^Seat (\d+) (offers|counters) give (.+) receive (.+) to (any seat|seat \d+) \(round \d+\)$/);
  if (!match) return null;
  const to = match[5] as string;
  return {
    fromSeat: Number.parseInt(match[1] as string, 10),
    toSeat: to === 'any seat' ? null : Number.parseInt(to.replace('seat ', ''), 10),
    give: parseHandShort(match[3] as string),
    receive: parseHandShort(match[4] as string),
    kind: match[2] === 'counters' ? 'counter' : 'offer',
  };
}

/** The default deterministic handler. Reads the STATE block, then picks
 *  the first legal tool for the window it is in, based on the tools
 *  offered in the request. */
export function defaultMockHandler(req: CompleteRequest): CompleteResponse {
  const lastUser = [...req.transcript].reverse().find((m) => m.role === 'user');
  const prompt = lastUser ? lastUser.content : '';
  const seatId = Number.parseInt(parseStateLine(prompt, 'Seat') ?? '-1', 10);
  const currentPlayer = Number.parseInt(parseStateLine(prompt, 'Current player') ?? '-1', 10);
  const hand = parseHandCounts(parseStateLine(prompt, 'Hand'));
  const offered = new Set(req.tools.map((t) => t.name));
  const isActive = seatId === currentPlayer;

  // The handler needs fresh ids per provider instance, but the default
  // handler is a bare function shared across instances. Tool-call ids
  // come from the provider wrapper instead: defaultMockHandler returns
  // calls with placeholder ids that the wrapper rewrites. See
  // MockProvider.complete below.
  const toolCall = (name: string, args: Record<string, unknown>): ToolCall => ({ id: '__mock__', name, arguments: args });
  const reply = (text: string, calls: ToolCall[]): CompleteResponse => ({
    text,
    toolCalls: calls,
    usage: { ...MOCK_USAGE },
    stopReason: calls.length > 0 ? 'tool_calls' : 'stop',
  });

  if (offered.has('place_settlement')) {
    const lines = parseSection(prompt, 'LEGAL SETUP');
    const first = lines[0];
    const match = first?.match(/^vertex (\d+) road (\d+)/);
    if (!match) return reply('No legal placement.', []);
    return reply(`Placing on vertex ${match[1]}.`, [
      toolCall('place_settlement', {
        vertex_id: Number.parseInt(match[1] as string, 10),
        road_edge_id: Number.parseInt(match[2] as string, 10),
      }),
    ]);
  }

  if (offered.has('discard_cards')) {
    const needed = Number.parseInt(parseStateLine(prompt, 'Discard needed') ?? '0', 10);
    const discards: Partial<Record<Resource, number>> = {};
    let left = needed;
    for (const r of RESOURCES) {
      if (left <= 0) break;
      const take = Math.min(hand[r], left);
      if (take > 0) {
        discards[r] = take;
        left -= take;
      }
    }
    if (left > 0) return reply('Cannot discard enough.', []);
    return reply(`Discarding ${needed}.`, [toolCall('discard_cards', { discards })]);
  }

  if (offered.has('move_robber')) {
    const lines = parseSection(prompt, 'LEGAL ROBBER');
    const first = lines[0];
    const match = first?.match(/^hex (\d+) victim (null|\d+)$/);
    if (!match) return reply('No legal robber move.', []);
    return reply(`Moving the robber to hex ${match[1]}.`, [
      toolCall('move_robber', {
        hex_id: Number.parseInt(match[1] as string, 10),
        victim_seat: match[2] === 'null' ? null : Number.parseInt(match[2] as string, 10),
      }),
    ]);
  }

  if (offered.has('propose_trade') || offered.has('accept_trade') || offered.has('end_trading')) {
    const pending = parsePendingOffer(parseStateLine(prompt, 'Pending offer'));
    // A pending offer addressed to me (or to anyone, when I did not make
    // it): accept when I can pay what I would give and I hold at most 1
    // of what I would receive. give/receive are always from the
    // proposer's perspective, so I give `receive` and receive `give`.
    if (pending && pending.fromSeat !== seatId && (pending.toSeat === null || pending.toSeat === seatId)) {
      const myGive = pending.receive;
      const myReceive = pending.give;
      const canPay = RESOURCES.every((r) => hand[r] >= (myGive[r] ?? 0));
      const wants = RESOURCES.some((r) => (myReceive[r] ?? 0) > 0 && hand[r] <= 1);
      if (canPay && wants) {
        return reply('Accepting the offer.', [toolCall('accept_trade', {})]);
      }
      return reply('Rejecting the offer.', [toolCall('reject_trade', {})]);
    }
    if (isActive && offered.has('propose_trade')) {
      const proposed = parseStateLine(prompt, 'Proposed this window');
      const ideas = parseStateLine(prompt, 'Trade ideas');
      if (proposed === 'no' && ideas && ideas !== 'none') {
        const match = ideas.match(/^give (\w+) receive (\w+)/);
        if (match) {
          return reply(`Offering ${(match[1] as string)} for ${(match[2] as string)}.`, [
            toolCall('propose_trade', {
              to_seat: null,
              give: { [match[1] as string]: 1 },
              receive: { [match[2] as string]: 1 },
            }),
          ]);
        }
      }
      if (offered.has('end_trading')) {
        return reply('Done trading.', [toolCall('end_trading', {})]);
      }
    }
    if (!isActive) {
      // Non-active seat with nothing to answer: one short message per
      // round, naming the resource it most wants, then it is done.
      const wanted = RESOURCES.find((r) => hand[r] === 0);
      const text = wanted ? `Seat ${seatId}: looking for ${wanted}.` : `Seat ${seatId}: no trade needed.`;
      return reply('Speaking once.', [toolCall('send_message', { recipients: 'all', text })]);
    }
    return reply('Nothing to do.', []);
  }

  if (offered.has('build_road') || offered.has('end_turn')) {
    const playable = parseStateLine(prompt, 'Playable dev cards');
    if (playable && playable !== 'none') {
      const first = playable.split('; ')[0] as string;
      const knight = first.match(/^knight#(\d+) \(robber hex (\d+) victim (null|\d+)\)$/);
      if (knight) {
        return reply(`Playing knight ${knight[1]}.`, [
          toolCall('play_dev_card', {
            card_id: Number.parseInt(knight[1] as string, 10),
            robber_hex_id: Number.parseInt(knight[2] as string, 10),
            victim_seat: knight[3] === 'null' ? null : Number.parseInt(knight[3] as string, 10),
          }),
        ]);
      }
      const roadBuilding = first.match(/^road-building#(\d+) \(edges (\d+), (\d+)\)$/);
      if (roadBuilding) {
        return reply(`Playing road building ${roadBuilding[1]}.`, [
          toolCall('play_dev_card', {
            card_id: Number.parseInt(roadBuilding[1] as string, 10),
            road_edges: [Number.parseInt(roadBuilding[2] as string, 10), Number.parseInt(roadBuilding[3] as string, 10)],
          }),
        ]);
      }
      const plenty = first.match(/^year-of-plenty#(\d+) \(take (\w+), (\w+)\)$/);
      if (plenty) {
        return reply(`Playing year of plenty ${plenty[1]}.`, [
          toolCall('play_dev_card', {
            card_id: Number.parseInt(plenty[1] as string, 10),
            resources: [plenty[2], plenty[3]],
          }),
        ]);
      }
      const monopoly = first.match(/^monopoly#(\d+) \(take (\w+)\)$/);
      if (monopoly) {
        return reply(`Playing monopoly ${monopoly[1]}.`, [
          toolCall('play_dev_card', {
            card_id: Number.parseInt(monopoly[1] as string, 10),
            resource: monopoly[2],
          }),
        ]);
      }
    }
    const builds = parseStateLine(prompt, 'Legal builds');
    if (builds && builds !== 'none affordable') {
      const parts = builds.split('; ');
      const pick = (kind: string): string | undefined => parts.find((p) => p.startsWith(`${kind} `));
      const city = pick('city');
      if (city) {
        const id = city.replace('city ', '');
        return reply(`Building a city on ${id}.`, [toolCall('build_city', { vertex_id: Number.parseInt(id, 10) })]);
      }
      const settlement = pick('settlement');
      if (settlement) {
        const id = settlement.replace('settlement ', '');
        return reply(`Building a settlement on ${id}.`, [toolCall('build_settlement', { vertex_id: Number.parseInt(id, 10) })]);
      }
      const road = pick('road');
      if (road) {
        const id = road.replace('road ', '');
        return reply(`Building a road on ${id}.`, [toolCall('build_road', { edge_id: Number.parseInt(id, 10) })]);
      }
      if (parts.includes('buy-dev')) {
        return reply('Buying a dev card.', [toolCall('buy_dev_card', {})]);
      }
    }
    // Nothing affordable: bank-trade only when the trade immediately
    // unlocks a build (road, settlement, city, or dev card). The next
    // act then builds, so this cannot loop and drain the hand.
    const bankTrades = parseStateLine(prompt, 'Bank trades');
    if (bankTrades && bankTrades !== 'none') {
      const canBuild = (h: Record<Resource, number>): boolean =>
        (h.wood >= 1 && h.brick >= 1) ||
        (h.wood >= 1 && h.brick >= 1 && h.sheep >= 1 && h.wheat >= 1) ||
        (h.wheat >= 2 && h.ore >= 3) ||
        (h.sheep >= 1 && h.wheat >= 1 && h.ore >= 1);
      for (const part of bankTrades.split('; ')) {
        const m = part.match(/^(\w+)->(\w+) (\d+):1$/);
        if (!m) continue;
        const give = m[1] as Resource;
        const receive = m[2] as Resource;
        const rate = Number.parseInt(m[3] as string, 10);
        if (hand[give] < rate) continue;
        const after = { ...hand, [give]: hand[give] - rate, [receive]: hand[receive] + 1 };
        if (canBuild(after)) {
          return reply(`Bank trading ${give} for ${receive}.`, [
            toolCall('trade_with_bank', { give_resource: give, receive_resource: receive }),
          ]);
        }
      }
    }
    return reply('Done building.', [toolCall('end_turn', {})]);
  }

  return reply('Nothing to do.', []);
}

/** A mock provider. One instance per seat: the handler closes over that
 *  seat's scripted behaviour. Tool-call ids are per instance, starting
 *  at mock-call-1, so two games with fresh providers are identical. */
export class MockProvider implements ProviderAdapter {
  readonly id = 'mock' as const;
  readonly label = 'Mock (deterministic, no network)';
  private readonly handler: MockHandler;
  private callCounter = 0;

  constructor(handler: MockHandler = defaultMockHandler) {
    this.handler = handler;
  }

  async complete(req: CompleteRequest): Promise<CompleteResponse> {
    const resp = this.handler(req);
    const toolCalls = resp.toolCalls.map((tc) => {
      if (tc.id !== '__mock__') return tc;
      this.callCounter += 1;
      return { ...tc, id: `mock-call-${this.callCounter}` };
    });
    return { ...resp, toolCalls };
  }
}

/** Build a handler that always returns the same tool calls, in order, one
 *  per provider round-trip, then falls back to the default handler. Useful
 *  for scripting a single decisive act, e.g. a seat that proposes a gift
 *  trade once, or a voter that answers text-only. */
export function scriptedHandler(calls: Array<{ text: string; toolCalls: ToolCall[] }>): MockHandler {
  let index = 0;
  return (req) => {
    const next = calls[index];
    if (!next) return defaultMockHandler(req);
    index += 1;
    return { text: next.text, toolCalls: next.toolCalls, usage: { ...MOCK_USAGE }, stopReason: 'tool_calls' };
  };
}

/** Build a handler that returns no tool call at all for the first `n`
 *  round-trips (text only, or empty), then falls back to the default
 *  handler. Useful for testing retries, fallbacks, and diagnostics. */
export function silentThenDefaultHandler(n: number, text = 'Thinking out loud, no tool call.'): MockHandler {
  let count = 0;
  return (req) => {
    count += 1;
    if (count <= n) return { text, toolCalls: [], usage: { ...MOCK_USAGE }, stopReason: 'stop' };
    return defaultMockHandler(req);
  };
}
