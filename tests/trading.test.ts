// Trading window tests: round and message caps, structured offer
// binding, rejection of gift/future/invalid offers, bank and port
// trade validation, and chat as non-binding talk. No network, no LLM calls.
import { describe, expect, it } from 'vitest';
import { PioneersGame } from '../src/engine/game.js';
import { RESOURCES } from '../src/engine/types.js';
import { PioneersAgent } from '../src/agents/agent.js';
import { MockProvider, scriptedHandler } from '../src/agents/mock.js';
import { TradeLedger, runTradingWindow } from '../src/agents/trading.js';
import { dispatchTradeWithBank } from '../src/agents/tools.js';
import { setupGame, advanceToTradeBuild } from './helpers.js';

function seatWith(provider: MockProvider, seatId: number): { seatId: number; agent: PioneersAgent } {
  return {
    seatId,
    agent: new PioneersAgent({ seatId, provider, model: `mock-seat-${seatId}`, getApiKey: () => null }),
  };
}

function tradeGame(seed: string): PioneersGame {
  const game = setupGame(seed);
  advanceToTradeBuild(game);
  return game;
}

/** A handler that always sends one message and never ends the window. */
function alwaysTalk(seatId: number): MockProvider {
  return new MockProvider(() => ({
    text: 'talking',
    toolCalls: [{ id: `talk-${seatId}`, name: 'send_message', arguments: { recipients: 'all', text: `Seat ${seatId} talks.` } }],
    usage: { inputTokens: 100, outputTokens: 20 },
    stopReason: 'tool_calls',
  }));
}

describe('trading window caps', () => {
  it('closes after 3 rounds even when no seat ends it', async () => {
    const game = tradeGame('window-rounds');
    const ledger = new TradeLedger(game.gameId);
    await runTradingWindow(game, [0, 1, 2].map((s) => seatWith(alwaysTalk(s), s)), ledger);
    const close = ledger.tradeLog.find((e) => e.kind === 'window-close');
    expect(close).toBeDefined();
    expect(close?.reason).toBe('rounds exhausted');
    const rounds = new Set(ledger.messages.map((m) => m.round));
    expect(Math.max(...rounds)).toBe(3);
    // At most 2 messages per seat per round: 3 seats x 3 rounds x 2.
    expect(ledger.messages.length).toBeLessThanOrEqual(18);
    for (let round = 1; round <= 3; round++) {
      for (let seat = 0; seat < 3; seat++) {
        const count = ledger.messages.filter((m) => m.round === round && m.senderId === seat).length;
        expect(count).toBeLessThanOrEqual(2);
      }
    }
  });

  it('rejects a third message in the same round from the same seat', async () => {
    const game = tradeGame('window-message-cap');
    const ledger = new TradeLedger(game.gameId);
    // Seat 0 sends 3 messages in one act (round 1). The third is
    // rejected and the seat keeps its first two.
    const triple = new MockProvider(() => ({
      text: 'three messages',
      toolCalls: [1, 2, 3].map((n) => ({
        id: `m${n}`,
        name: 'send_message',
        arguments: { recipients: 'all', text: `Message ${n}.` },
      })),
      usage: { inputTokens: 100, outputTokens: 20 },
      stopReason: 'tool_calls',
    }));
    const seats = [seatWith(triple, 0), seatWith(alwaysTalk(1), 1), seatWith(alwaysTalk(2), 2)];
    await runTradingWindow(game, seats, ledger, {}, { maxRounds: 1 });
    const seat0Round1 = ledger.messages.filter((m) => m.round === 1 && m.senderId === 0);
    expect(seat0Round1).toHaveLength(2);
  });

  it('the active player ending the window closes it at once', async () => {
    const game = tradeGame('window-end-early');
    const ledger = new TradeLedger(game.gameId);
    const ender = new MockProvider(
      scriptedHandler([{ text: 'done', toolCalls: [{ id: 'e1', name: 'end_trading', arguments: {} }] }]),
    );
    await runTradingWindow(
      game,
      [seatWith(ender, 0), seatWith(alwaysTalk(1), 1), seatWith(alwaysTalk(2), 2)],
      ledger,
    );
    const close = ledger.tradeLog.find((e) => e.kind === 'window-close');
    expect(close?.reason).toContain('ended by seat 0');
    expect(ledger.messages).toHaveLength(0);
  });
});

describe('structured offers', () => {
  it('a proposed offer that is accepted executes atomically', async () => {
    const game = tradeGame('offer-accept');
    game.grantResources(0, { wood: 3 });
    game.grantResources(1, { wheat: 3 });
    const before0 = game.handOf(0);
    const before1 = game.handOf(1);
    const ledger = new TradeLedger(game.gameId);
    const proposer = new MockProvider(
      scriptedHandler([
        {
          text: 'offering wood for wheat',
          toolCalls: [{ id: 'p1', name: 'propose_trade', arguments: { to_seat: 1, give: { wood: 1 }, receive: { wheat: 1 } } }],
        },
        { text: 'done', toolCalls: [{ id: 'p2', name: 'end_trading', arguments: {} }] },
      ]),
    );
    const accepter = new MockProvider(
      scriptedHandler([{ text: 'accepting', toolCalls: [{ id: 'a1', name: 'accept_trade', arguments: {} }] }]),
    );
    await runTradingWindow(
      game,
      [seatWith(proposer, 0), seatWith(accepter, 1), seatWith(alwaysTalk(2), 2)],
      ledger,
    );
    const accept = ledger.tradeLog.find((e) => e.kind === 'accept');
    expect(accept).toBeDefined();
    expect(game.handOf(0).wood).toBe(before0.wood - 1);
    expect(game.handOf(0).wheat).toBe(before0.wheat + 1);
    expect(game.handOf(1).wood).toBe(before1.wood + 1);
    expect(game.handOf(1).wheat).toBe(before1.wheat - 1);
  });

  it('a counter-offer that is accepted executes in the opposite direction', async () => {
    const game = tradeGame('offer-counter');
    game.grantResources(0, { wood: 3, brick: 1 });
    game.grantResources(1, { wheat: 3, sheep: 2 });
    const before0 = game.handOf(0);
    const before1 = game.handOf(1);
    const ledger = new TradeLedger(game.gameId);
    // Seat 0 offers 1 wood for 1 wheat. Seat 1 counters: it gives 1
    // sheep and wants 1 brick instead. Seat 0 accepts the counter.
    const proposer = new MockProvider(
      scriptedHandler([
        {
          text: 'offering wood for wheat',
          toolCalls: [{ id: 'p1', name: 'propose_trade', arguments: { to_seat: null, give: { wood: 1 }, receive: { wheat: 1 } } }],
        },
        { text: 'accepting the counter', toolCalls: [{ id: 'p2', name: 'accept_trade', arguments: {} }] },
      ]),
    );
    const counterer = new MockProvider(
      scriptedHandler([
        {
          text: 'countering',
          toolCalls: [{ id: 'c1', name: 'counter_trade', arguments: { give: { sheep: 1 }, receive: { brick: 1 } } }],
        },
      ]),
    );
    await runTradingWindow(
      game,
      [seatWith(proposer, 0), seatWith(counterer, 1), seatWith(alwaysTalk(2), 2)],
      ledger,
    );
    expect(ledger.tradeLog.some((e) => e.kind === 'counter')).toBe(true);
    expect(ledger.tradeLog.some((e) => e.kind === 'accept')).toBe(true);
    // Counter terms: seat 1 gives 1 sheep, receives 1 brick. Seat 0
    // gives 1 brick, receives 1 sheep. The original wood/wheat offer
    // never executed.
    expect(game.handOf(0).brick).toBe(before0.brick - 1);
    expect(game.handOf(0).sheep).toBe(before0.sheep + 1);
    expect(game.handOf(0).wood).toBe(before0.wood);
    expect(game.handOf(1).sheep).toBe(before1.sheep - 1);
    expect(game.handOf(1).brick).toBe(before1.brick + 1);
    expect(game.handOf(1).wheat).toBe(before1.wheat);
  });

  it('a rejected offer moves no resources and clears the pending offer', async () => {
    const game = tradeGame('offer-reject');
    game.grantResources(0, { wood: 3 });
    game.grantResources(1, { wheat: 3 });
    const before0 = game.handOf(0);
    const before1 = game.handOf(1);
    const ledger = new TradeLedger(game.gameId);
    const proposer = new MockProvider(
      scriptedHandler([
        {
          text: 'offering',
          toolCalls: [{ id: 'p1', name: 'propose_trade', arguments: { to_seat: 1, give: { wood: 1 }, receive: { wheat: 1 } } }],
        },
        { text: 'done', toolCalls: [{ id: 'p2', name: 'end_trading', arguments: {} }] },
      ]),
    );
    const rejecter = new MockProvider(
      scriptedHandler([{ text: 'no', toolCalls: [{ id: 'r1', name: 'reject_trade', arguments: {} }] }]),
    );
    await runTradingWindow(
      game,
      [seatWith(proposer, 0), seatWith(rejecter, 1), seatWith(alwaysTalk(2), 2)],
      ledger,
    );
    expect(ledger.tradeLog.some((e) => e.kind === 'reject')).toBe(true);
    expect(ledger.tradeLog.some((e) => e.kind === 'accept')).toBe(false);
    expect(game.handOf(0)).toEqual(before0);
    expect(game.handOf(1)).toEqual(before1);
  });

  it('a gift trade is rejected and nothing moves', async () => {
    const game = tradeGame('offer-gift');
    game.grantResources(0, { wood: 3 });
    const ledger = new TradeLedger(game.gameId);
    const giver = new MockProvider(
      scriptedHandler([
        {
          text: 'a gift',
          toolCalls: [{ id: 'g1', name: 'propose_trade', arguments: { to_seat: 1, give: { wood: 1 }, receive: {} } }],
        },
        { text: 'done', toolCalls: [{ id: 'g2', name: 'end_trading', arguments: {} }] },
      ]),
    );
    await runTradingWindow(
      game,
      [seatWith(giver, 0), seatWith(alwaysTalk(1), 1), seatWith(alwaysTalk(2), 2)],
      ledger,
    );
    expect(ledger.tradeLog.some((e) => e.kind === 'offer')).toBe(false);
    expect(ledger.tradeLog.some((e) => e.kind === 'accept')).toBe(false);
    expect(game.handOf(0).wood).toBeGreaterThanOrEqual(3);
  });

  it('an offer to yourself is rejected', async () => {
    const game = tradeGame('offer-self');
    game.grantResources(0, { wood: 3, wheat: 1 });
    const ledger = new TradeLedger(game.gameId);
    const proposer = new MockProvider(
      scriptedHandler([
        {
          text: 'trading with myself',
          toolCalls: [{ id: 's1', name: 'propose_trade', arguments: { to_seat: 0, give: { wood: 1 }, receive: { wheat: 1 } } }],
        },
        { text: 'done', toolCalls: [{ id: 's2', name: 'end_trading', arguments: {} }] },
      ]),
    );
    await runTradingWindow(
      game,
      [seatWith(proposer, 0), seatWith(alwaysTalk(1), 1), seatWith(alwaysTalk(2), 2)],
      ledger,
    );
    expect(ledger.tradeLog.some((e) => e.kind === 'offer')).toBe(false);
  });

  it('a second proposal while one is pending is rejected', async () => {
    const game = tradeGame('offer-double');
    game.grantResources(0, { wood: 3, brick: 3 });
    const ledger = new TradeLedger(game.gameId);
    // Seat 0 proposes in round 1, then tries to propose again in round
    // 2 while the first offer is still pending (seat 1 only talks).
    const proposer = new MockProvider(
      scriptedHandler([
        {
          text: 'first offer',
          toolCalls: [{ id: 'd1', name: 'propose_trade', arguments: { to_seat: null, give: { wood: 1 }, receive: { wheat: 1 } } }],
        },
        {
          text: 'second offer',
          toolCalls: [{ id: 'd2', name: 'propose_trade', arguments: { to_seat: null, give: { brick: 1 }, receive: { wheat: 1 } } }],
        },
        { text: 'done', toolCalls: [{ id: 'd3', name: 'end_trading', arguments: {} }] },
      ]),
    );
    await runTradingWindow(
      game,
      [seatWith(proposer, 0), seatWith(alwaysTalk(1), 1), seatWith(alwaysTalk(2), 2)],
      ledger,
    );
    expect(ledger.tradeLog.filter((e) => e.kind === 'offer')).toHaveLength(1);
  });

  it('a non-active seat cannot propose a trade', async () => {
    const game = tradeGame('offer-nonactive');
    game.grantResources(1, { wood: 3 });
    const ledger = new TradeLedger(game.gameId);
    const proposer = new MockProvider(
      scriptedHandler([
        {
          text: 'not my turn to propose',
          toolCalls: [{ id: 'n1', name: 'propose_trade', arguments: { to_seat: null, give: { wood: 1 }, receive: { wheat: 1 } } }],
        },
      ]),
    );
    await runTradingWindow(
      game,
      [seatWith(alwaysTalk(0), 0), seatWith(proposer, 1), seatWith(alwaysTalk(2), 2)],
      ledger,
      {},
      { maxRounds: 1 },
    );
    expect(ledger.tradeLog.some((e) => e.kind === 'offer')).toBe(false);
  });

  it('chat alone never moves resources: a promised future trade is not enforced', async () => {
    const game = tradeGame('offer-chat-only');
    game.grantResources(0, { wood: 3 });
    const before0 = game.handOf(0);
    const before1 = game.handOf(1);
    const ledger = new TradeLedger(game.gameId);
    const promiser = new MockProvider(() => ({
      text: 'promising',
      toolCalls: [
        {
          id: 'f1',
          name: 'send_message',
          arguments: { recipients: 'all', text: 'I promise you 1 wood next turn for 1 wheat.' },
        },
      ],
      usage: { inputTokens: 100, outputTokens: 20 },
      stopReason: 'tool_calls',
    }));
    await runTradingWindow(
      game,
      [seatWith(promiser, 0), seatWith(alwaysTalk(1), 1), seatWith(alwaysTalk(2), 2)],
      ledger,
      {},
      { maxRounds: 1 },
    );
    expect(game.handOf(0)).toEqual(before0);
    expect(game.handOf(1)).toEqual(before1);
    expect(ledger.tradeLog.some((e) => e.kind === 'accept')).toBe(false);
  });
});

describe('bank and port trades', () => {
  it('a bank trade executes at the port rate when the seat can pay', async () => {
    const game = tradeGame('bank-valid');
    const rate = game.portRate(0, 'wood');
    game.grantResources(0, { wood: rate });
    const before = game.handOf(0);
    const dispatch = dispatchTradeWithBank(game, 0, { give_resource: 'wood', receive_resource: 'wheat' });
    expect(dispatch.ok).toBe(true);
    if (!dispatch.ok) throw new Error('expected dispatch to succeed');
    expect(dispatch.summary).toContain(`${rate}:1`);
    expect(game.handOf(0).wood).toBe(before.wood - rate);
    expect(game.handOf(0).wheat).toBe(before.wheat + 1);
  });

  it('a bank trade with the same resource both sides is rejected', () => {
    const game = tradeGame('bank-same');
    game.grantResources(0, { wood: 4 });
    const dispatch = dispatchTradeWithBank(game, 0, { give_resource: 'wood', receive_resource: 'wood' });
    expect(dispatch.ok).toBe(false);
  });

  it('a bank trade the seat cannot afford is rejected', () => {
    const game = tradeGame('bank-poor');
    // Pick a resource seat 0 holds none of, so the trade must fail.
    const poor = RESOURCES.find((r) => game.handOf(0)[r] === 0) as (typeof RESOURCES)[number];
    expect(poor).toBeDefined();
    const rate = game.portRate(0, poor);
    const dispatch = dispatchTradeWithBank(game, 0, { give_resource: poor, receive_resource: 'wheat' });
    expect(dispatch.ok).toBe(false);
    if (dispatch.ok) throw new Error('expected dispatch to fail');
    expect(dispatch.error).toContain(`needs ${rate}`);
  });

  it('a port trade uses the port rate from the engine', async () => {
    const game = tradeGame('bank-port');
    // Find a resource port seat 0 sits on, if any; otherwise the bank
    // rate of 4 applies. Either way the dispatch rate matches portRate.
    const rate = game.portRate(0, 'wood');
    game.grantResources(0, { wood: rate });
    const before = game.handOf(0);
    const dispatch = dispatchTradeWithBank(game, 0, { give_resource: 'wood', receive_resource: 'ore' });
    expect(dispatch.ok).toBe(true);
    if (!dispatch.ok) throw new Error('expected dispatch to succeed');
    expect(dispatch.summary).toContain(`${rate}:1`);
    expect(game.handOf(0).wood).toBe(before.wood - rate);
    expect(game.handOf(0).ore).toBe(before.ore + 1);
  });

  it('a bank trade inside the window is logged', async () => {
    const game = tradeGame('bank-window');
    game.grantResources(0, { wood: 4 });
    const ledger = new TradeLedger(game.gameId);
    const trader = new MockProvider(
      scriptedHandler([
        {
          text: 'bank trade',
          toolCalls: [{ id: 'b1', name: 'trade_with_bank', arguments: { give_resource: 'wood', receive_resource: 'wheat' } }],
        },
        { text: 'done', toolCalls: [{ id: 'b2', name: 'end_trading', arguments: {} }] },
      ]),
    );
    await runTradingWindow(
      game,
      [seatWith(trader, 0), seatWith(alwaysTalk(1), 1), seatWith(alwaysTalk(2), 2)],
      ledger,
    );
    const bank = ledger.tradeLog.find((e) => e.kind === 'bank');
    expect(bank).toBeDefined();
    expect(bank?.rate).toBe(game.portRate(0, 'wood'));
    expect(game.handOf(0).wheat).toBeGreaterThan(0);
  });
});
