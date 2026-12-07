// Agent tests: prompt isolation, mock behaviour, token budgets,
// diagnostics, and secret scrubbing. No network, no LLM calls.
import { describe, expect, it } from 'vitest';
import { PioneersGame } from '../src/engine/game.js';
import { PioneersAgent, DECISION_MAX_TOKENS, NEGOTIATION_MAX_TOKENS } from '../src/agents/agent.js';
import { MockProvider, scriptedHandler } from '../src/agents/mock.js';
import { buildStateBlock, buildBuildPrompt, buildTradePrompt } from '../src/agents/prompts.js';
import { buildAttemptDiagnostic } from '../src/agents/types.js';
import { scrubText } from '../src/agents/scrub.js';
import { legalBuilds, legalBankTrades, legalSetupPlacements, playableDevCards, legalRobberTargets } from '../src/agents/legal.js';
import { setupGame, makeSeats, grantAll, advanceToTradeBuild } from './helpers.js';

function makeAgent(seatId: number, provider = new MockProvider()): PioneersAgent {
  return new PioneersAgent({ seatId, provider, model: `mock-seat-${seatId}`, getApiKey: () => null });
}

describe('prompt isolation', () => {
  it('builds prompts for all seats without leaking another seat hand or dev types', () => {
    const game = setupGame('isolation-seed');
    // Roll first, while hands are small (3 cards each), so no discard
    // can fire and change the hands below.
    advanceToTradeBuild(game);
    // Distinctive hands: seat 0 holds 7 granted wood on top of its
    // setup resources, so its wood count (7 to 10) can never match
    // another seat's wood (setup only, 0 to 3). The string "wood=N"
    // therefore identifies seat 0's hand composition exactly.
    game.grantResources(0, { wood: 7, sheep: 1, wheat: 1, ore: 1 });
    game.grantResources(1, { brick: 5 });
    game.grantResources(2, { sheep: 4 });
    // Give seat 0 a dev card: its type must stay private to seat 0.
    const card = game.buyDevCard(0);
    const ownCardTag = `${card.type}#${card.id}`;
    const wood0 = game.handOf(0).wood;

    for (const seat of [0, 1, 2]) {
      const view = game.seatView(seat);
      const prompt = buildBuildPrompt(view, {
        builds: seat === 0 ? legalBuilds(game, 0) : [],
        bankTrades: [],
        playableDevCards: [],
        devCardPlayedThisTurn: false,
      });
      if (seat === 0) {
        expect(prompt).toContain(`wood=${wood0}`);
        expect(prompt).toContain(ownCardTag);
      } else {
        expect(prompt).not.toContain(`wood=${wood0}`);
        expect(prompt).not.toContain(ownCardTag);
        // Other seats see only a count for seat 0's hand, never the
        // composition.
        expect(prompt).toContain('Other hand counts:');
      }
    }
  });

  it('never puts another seat hand composition in a trade prompt', () => {
    const game = setupGame('isolation-trade-seed');
    game.grantResources(0, { ore: 6 });
    game.grantResources(1, { wheat: 3 });
    const view = game.seatView(1);
    const prompt = buildTradePrompt(view, [], {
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
    expect(prompt).not.toContain('ore=6');
    expect(prompt).toContain('wheat=3');
  });

  it('state block carries counts only for other seats', () => {
    const game = setupGame('isolation-counts-seed');
    game.grantResources(0, { wood: 2, ore: 2 });
    const block = buildStateBlock(game.seatView(1));
    expect(block).toContain('Other hand counts:');
    expect(block).toContain('Dev card counts:');
    expect(block).not.toContain('wood=2');
    expect(block).not.toContain('ore=2');
  });
});

// Shared helpers are imported at the top of this file.

describe('mock provider behaviour', () => {
  it('setup act picks the first legal placement', async () => {
    const game = new PioneersGame({ seed: 'mock-setup', fixedBoard: true });
    const agent = makeAgent(0);
    const placements = legalSetupPlacements(game, 0);
    const act = await agent.setupAct(game.seatView(0), placements, 1);
    expect(act.toolCalls).toHaveLength(1);
    expect(act.toolCalls[0]?.name).toBe('place_settlement');
    expect(act.toolCalls[0]?.arguments.vertex_id).toBe(placements[0]?.vertexId);
    expect(act.toolCalls[0]?.arguments.road_edge_id).toBe(placements[0]?.roadEdgeId);
  });

  it('discard act discards exactly half in resource order', async () => {
    const game = setupGame('mock-discard');
    game.grantResources(0, { wood: 4, brick: 4 });
    const agent = makeAgent(0);
    // Discard exactly half, in resource order (wood, brick, sheep,
    // wheat, ore). The expected counts come from the actual hand, since
    // setup resources vary by board.
    const hand = game.handOf(0);
    const needed = Math.floor(Object.values(hand).reduce((s, n) => s + n, 0) / 2);
    const expected: Record<string, number> = {};
    let left = needed;
    for (const r of ['wood', 'brick', 'sheep', 'wheat', 'ore'] as const) {
      if (left <= 0) break;
      const take = Math.min(hand[r], left);
      if (take > 0) {
        expected[r] = take;
        left -= take;
      }
    }
    const act = await agent.discardAct(game.seatView(0), needed);
    expect(act.toolCalls).toHaveLength(1);
    expect(act.toolCalls[0]?.name).toBe('discard_cards');
    expect(act.toolCalls[0]?.arguments.discards).toEqual(expected);
  });

  it('robber act picks the first legal target', async () => {
    const game = setupGame('mock-robber');
    const agent = makeAgent(0);
    const targets = legalRobberTargets(game, 0);
    const act = await agent.robberAct(game.seatView(0), targets);
    expect(act.toolCalls).toHaveLength(1);
    expect(act.toolCalls[0]?.name).toBe('move_robber');
    expect(act.toolCalls[0]?.arguments.hex_id).toBe(targets[0]?.hexId);
    expect(act.toolCalls[0]?.arguments.victim_seat).toBe(targets[0]?.victimSeat);
  });

  it('build act prefers a city, then settlement, then road, then a dev card', async () => {
    const game = setupGame('mock-build');
    advanceToTradeBuild(game);
    grantAll(game, 0);
    const agent = makeAgent(0);
    const act = await agent.buildAct(game.seatView(0), {
      builds: legalBuilds(game, 0),
      bankTrades: legalBankTrades(game, 0),
      playableDevCards: playableDevCards(game, 0, false),
      devCardPlayedThisTurn: false,
    });
    expect(act.toolCalls).toHaveLength(1);
    expect(act.toolCalls[0]?.name).toBe('build_city');
  });

  it('build act ends the turn when nothing is affordable', async () => {
    const game = setupGame('mock-build-empty');
    advanceToTradeBuild(game);
    const agent = makeAgent(0);
    const act = await agent.buildAct(game.seatView(0), {
      builds: legalBuilds(game, 0),
      bankTrades: legalBankTrades(game, 0),
      playableDevCards: playableDevCards(game, 0, false),
      devCardPlayedThisTurn: false,
    });
    expect(act.toolCalls).toHaveLength(1);
    expect(act.toolCalls[0]?.name).toBe('end_turn');
  });
});

describe('token budgets', () => {
  it('routine acts use the 1024 cap and negotiation acts use 2048, never 4096', async () => {
    const game = setupGame('budget-seed');
    const agent = makeAgent(0);
    const setup = await agent.setupAct(game.seatView(0), [], 1);
    expect(setup.maxTokens).toBe(DECISION_MAX_TOKENS);
    expect(setup.maxTokens).toBe(1024);
    const discard = await agent.discardAct(game.seatView(0), 0);
    expect(discard.maxTokens).toBe(1024);
    const robber = await agent.robberAct(game.seatView(0), []);
    expect(robber.maxTokens).toBe(1024);
    const build = await agent.buildAct(game.seatView(0), {
      builds: [],
      bankTrades: [],
      playableDevCards: [],
      devCardPlayedThisTurn: false,
    });
    expect(build.maxTokens).toBe(1024);
    const trade = await agent.tradeAct(game.seatView(0), [], {
      round: 1,
      maxRounds: 3,
      messagesSentThisRound: 0,
      maxMessagesPerRound: 2,
      budgetRemaining: 6000,
      pendingOffer: null,
      tradeIdeas: [],
      bankTrades: [],
      proposedThisWindow: false,
      isActivePlayer: true,
    });
    expect(trade.maxTokens).toBe(NEGOTIATION_MAX_TOKENS);
    expect(trade.maxTokens).toBe(2048);
    const budgets = Object.keys(agent.usage.callsByBudget);
    expect(budgets).toEqual(expect.arrayContaining(['1024', '2048']));
    expect(budgets).not.toContain('4096');
  });

  it('records the budget used per call in usage', async () => {
    const agent = makeAgent(1);
    const game = setupGame('budget-usage-seed');
    await agent.setupAct(game.seatView(1), [], 1);
    await agent.setupAct(game.seatView(1), [], 2);
    expect(agent.usage.callsByBudget['1024']).toBe(2);
    expect(agent.usage.calls).toBe(2);
  });
});

describe('attempt diagnostics', () => {
  const base = {
    step: 'build',
    turn: 3,
    seatId: 0,
    attempt: 0,
    model: 'mock-seat-0',
    expectedTool: 'end_turn',
    finishReason: 'stop',
    inputTokens: 100,
    outputTokens: 20,
  };

  it('classifies a text-only reply as no_tool_call', () => {
    const d = buildAttemptDiagnostic({ ...base, text: 'I will end my turn.', toolCalls: [] });
    expect(d.outcome).toBe('no_tool_call');
    expect(d.textPreview).toBe('I will end my turn.');
    expect(d.toolCalls).toEqual([]);
  });

  it('classifies the wrong tool as wrong_tool and names what arrived', () => {
    const d = buildAttemptDiagnostic({
      ...base,
      text: '',
      toolCalls: [{ id: 'c1', name: 'build_road', arguments: { edge_id: 5 } }],
    });
    expect(d.outcome).toBe('wrong_tool');
    expect(d.error).toContain('build_road');
  });

  it('classifies malformed args from a bad_args dispatch code', () => {
    const d = buildAttemptDiagnostic({
      ...base,
      text: '',
      toolCalls: [{ id: 'c1', name: 'end_turn', arguments: {} }],
      dispatchCode: 'bad_args',
      dispatchError: 'Malformed tool arguments: bad id',
    });
    expect(d.outcome).toBe('malformed_args');
    expect(d.error).toBe('[bad_args] Malformed tool arguments: bad id');
  });

  it('classifies an engine rejection as rejected', () => {
    const d = buildAttemptDiagnostic({
      ...base,
      text: '',
      toolCalls: [{ id: 'c1', name: 'end_turn', arguments: {} }],
      dispatchCode: 'engine',
      dispatchError: 'Edge 5 is occupied',
    });
    expect(d.outcome).toBe('rejected');
    expect(d.error).toBe('[engine] Edge 5 is occupied');
  });

  it('truncates long raw text to 500 chars', () => {
    const d = buildAttemptDiagnostic({ ...base, text: 'x'.repeat(600), toolCalls: [] });
    expect(d.textPreview.length).toBeLessThanOrEqual(510);
    expect(d.textPreview).toContain('[truncated]');
  });

  it('records the output cap so cap starvation is diagnosable', () => {
    const d = buildAttemptDiagnostic({
      ...base,
      text: '',
      toolCalls: [],
      finishReason: 'length',
      outputTokens: 1024,
      maxTokens: 1024,
    });
    expect(d.maxTokens).toBe(1024);
    expect(d.finishReason).toBe('length');
    expect(d.outputTokens).toBe(1024);
  });

  it('a successful attempt classifies as success', () => {
    const d = buildAttemptDiagnostic({
      ...base,
      text: '',
      toolCalls: [{ id: 'c1', name: 'end_turn', arguments: {} }],
    });
    expect(d.outcome).toBe('success');
  });
});

describe('secret scrubbing (public repo)', () => {
  it('strips URL query strings from provider error text', () => {
    const scrubbed = scrubText('402 Payment Required: https://provider.example/v1/chat?api_key=FAKE-QUERY-VALUE&other=1 failed');
    expect(scrubbed).not.toContain('FAKE-QUERY-VALUE');
    expect(scrubbed).not.toContain('?api_key=');
    expect(scrubbed).toContain('https://provider.example/v1/chat');
    expect(scrubbed).toContain('402 Payment Required');
  });

  it('redacts bearer tokens and key assignments', () => {
    const scrubbed = scrubText('call failed: Bearer FAKE-TOKEN-12345 and api_key=FAKEVALUE123');
    expect(scrubbed).not.toContain('FAKE-TOKEN-12345');
    expect(scrubbed).not.toContain('FAKEVALUE123');
    expect(scrubbed).toContain('Bearer [redacted-token]');
    expect(scrubbed).toContain('api_key=[redacted]');
  });

  it('redacts email addresses', () => {
    expect(scrubText('contact fake-person@example.com please')).toContain('[redacted-email]');
    expect(scrubText('contact fake-person@example.com please')).not.toContain('fake-person@example.com');
  });

  it('leaves ordinary game text untouched', () => {
    const text = 'Seat 0: looking for wheat. I offer 1 wood for 1 brick.';
    expect(scrubText(text)).toBe(text);
  });

  it('scrubs diagnostics at build time, never storing raw provider text', () => {
    const d = buildAttemptDiagnostic({
      step: 'build',
      turn: 0,
      seatId: 0,
      attempt: 0,
      model: 'mock-seat-0',
      expectedTool: 'end_turn',
      text: 'error at https://provider.example/v1?api_key=FAKE-QUERY-VALUE',
      toolCalls: [],
      finishReason: 'error',
      inputTokens: 0,
      outputTokens: 0,
      dispatchCode: 'engine',
      dispatchError: 'upstream: https://provider.example/v1?api_key=FAKE-QUERY-VALUE',
    });
    expect(d.textPreview).not.toContain('FAKE-QUERY-VALUE');
    expect(d.error ?? '').not.toContain('FAKE-QUERY-VALUE');
  });
});

describe('scripted mock handlers', () => {
  it('scriptedHandler plays its script in order, then falls back to default', async () => {
    const provider = new MockProvider(
      scriptedHandler([
        { text: 'first', toolCalls: [{ id: 's1', name: 'end_turn', arguments: {} }] },
      ]),
    );
    const agent = makeAgent(0, provider);
    const game = setupGame('scripted-seed');
    const first = await agent.buildAct(game.seatView(0), {
      builds: [],
      bankTrades: [],
      playableDevCards: [],
      devCardPlayedThisTurn: false,
    });
    expect(first.toolCalls[0]?.id).toBe('s1');
    const second = await agent.buildAct(game.seatView(0), {
      builds: [],
      bankTrades: [],
      playableDevCards: [],
      devCardPlayedThisTurn: false,
    });
    // Script exhausted: the default handler answers, still end_turn here.
    expect(second.toolCalls[0]?.name).toBe('end_turn');
  });

  it('makeSeats builds three isolated mock seats', () => {
    const seats = makeSeats();
    expect(seats).toHaveLength(3);
    expect(seats.map((s) => s.model)).toEqual(['mock-seat-0', 'mock-seat-1', 'mock-seat-2']);
    expect(seats[0]?.agent.usage.calls).toBe(0);
  });
});
