// Driver tests: setup draft through the driver, a full mock game to a
// winner or the fuse with a complete record, reproducibility, fallbacks
// and diagnostics, and the Phase 1 open item (robber-block production
// via a seeded roll sequence end to end). No network, no LLM calls.
import { describe, expect, it } from 'vitest';
import { PioneersGame, SETUP_ORDER } from '../src/engine/game.js';
import { RESOURCES, TERRAIN_RESOURCE } from '../src/engine/types.js';
import type { Hand } from '../src/engine/types.js';
import { runGame } from '../src/agents/driver.js';
import { MockProvider, silentThenDefaultHandler } from '../src/agents/mock.js';
import { PioneersAgent } from '../src/agents/agent.js';
import { legalRobberTargets } from '../src/agents/legal.js';
import { setupGame, makeSeats } from './helpers.js';

function runMockGame(seed: string, maxTurns = 150): ReturnType<typeof runGame> {
  const game = new PioneersGame({ seed, maxTurns });
  return runGame(game, makeSeats());
}

describe('setup draft through the driver', () => {
  it('places six settlements in snake order with starting resources', async () => {
    const result = await runMockGame('driver-setup');
    const setupPlaces = result.record.engine.events.filter((e) => e.type === 'setup-place');
    expect(setupPlaces).toHaveLength(6);
    expect(setupPlaces.map((e) => e.seat)).toEqual(SETUP_ORDER);
    const setupResources = result.record.engine.events.filter((e) => e.type === 'setup-resources');
    expect(setupResources).toHaveLength(3);
    // The game ran on after setup, so seats may have built more and
    // upgraded settlements to cities; each seat still holds at least
    // its two setup placements (settlements plus cities).
    for (let seat = 0; seat < 3; seat++) {
      expect(result.game.settlementsOf(seat).length + result.game.citiesOf(seat).length).toBeGreaterThanOrEqual(2);
      expect(result.game.roadsOf(seat).length).toBeGreaterThanOrEqual(2);
    }
  });
});

describe('full mock game', () => {
  it('runs to a winner or the fuse with a complete record', async () => {
    const result = await runMockGame('driver-full-1');
    const { record } = result;
    expect(record.experimentSlug).toBe('pioneers');
    expect(record.seed).toBe('driver-full-1');
    expect(record.turns).toBeGreaterThan(0);
    // A finished game always has a winner: clean win at 10 VP, or the
    // fuse winner at 150 turns.
    expect(record.winner).not.toBeNull();
    if (record.fuse) {
      expect(record.winReason).toBe('fuse');
    } else {
      expect(record.winReason).toBe('vp');
    }
    // Record completeness: engine events, VP trace, trade log, usage.
    expect(record.engine.events.length).toBeGreaterThan(0);
    expect(record.engine.events.some((e) => e.type === 'dice')).toBe(true);
    expect(record.engine.vpTrace.length).toBeGreaterThan(0);
    expect(record.trade.tradeLog.some((e) => e.kind === 'window-open')).toBe(true);
    expect(record.trade.tradeLog.some((e) => e.kind === 'window-close')).toBe(true);
    expect(record.seats.map((s) => s.model)).toEqual(['mock-seat-0', 'mock-seat-1', 'mock-seat-2']);
    // Mock cost is always 0, and every seat made calls.
    for (let seat = 0; seat < 3; seat++) {
      const usage = record.usage[seat] as { calls: number; costUsd: number; mock: boolean };
      expect(usage.calls).toBeGreaterThan(0);
      expect(usage.costUsd).toBe(0);
      expect(usage.mock).toBe(true);
    }
    // No routine call used the 4096 cap: only 2048 appears after the Dec 7, 2026 raise.
    for (let seat = 0; seat < 3; seat++) {
      const budgets = Object.keys((record.usage[seat] as { callsByBudget: Record<string, number> }).callsByBudget);
      expect(budgets).not.toContain('4096');
      expect(budgets.length).toBeGreaterThan(0);
    }
    // VP trace ends at the winner's VP when the win is clean.
    if (!record.fuse && record.winner !== null) {
      const finalVp = result.game.vp(record.winner);
      expect(finalVp).toBeGreaterThanOrEqual(10);
    }
  }, 60000);

  it('is reproducible: same seed plus same mock script is the same game', async () => {
    const first = await runMockGame('driver-repro');
    const second = await runMockGame('driver-repro');
    expect(JSON.stringify(second.record)).toBe(JSON.stringify(first.record));
    expect(second.record.winner).toBe(first.record.winner);
    expect(second.record.turns).toBe(first.record.turns);
  }, 60000);

  it('different seeds play different games', async () => {
    const first = await runMockGame('driver-seed-a');
    const second = await runMockGame('driver-seed-b');
    expect(first.record.engine.board).not.toEqual(second.record.engine.board);
  }, 60000);
});

describe('fallbacks and diagnostics', () => {
  it('a silent seat falls back at setup and the game still completes', async () => {
    const game = new PioneersGame({ seed: 'driver-silent-setup' });
    const seats = makeSeats();
    // Seat 0 stays silent for its first 8 provider calls (setup needs
    // 4 attempts to fall back, twice), then behaves like the default mock.
    seats[0] = {
      seatId: 0,
      model: 'mock-seat-0',
      agent: new PioneersAgent({
        seatId: 0,
        provider: new MockProvider(silentThenDefaultHandler(8)),
        model: 'mock-seat-0',
        getApiKey: () => null,
      }),
    };
    const result = await runGame(game, seats);
    const setupFallback = result.fallbacks.find((f) => f.step === 'place_settlement' && f.seatId === 0);
    expect(setupFallback).toBeDefined();
    expect(setupFallback?.diagnostics?.length).toBeGreaterThan(0);
    expect(setupFallback?.diagnostics?.[0]?.outcome).toBe('no_tool_call');
    expect(result.game.settlementsOf(0).length + result.game.citiesOf(0).length).toBeGreaterThanOrEqual(2);
    expect(result.record.turns).toBeGreaterThan(0);
  }, 60000);

  it('silent attempts are diagnosed with the cap that starved them', async () => {
    const game = new PioneersGame({ seed: 'driver-silent-diag' });
    const seats = makeSeats();
    seats[0] = {
      seatId: 0,
      model: 'mock-seat-0',
      agent: new PioneersAgent({
        seatId: 0,
        provider: new MockProvider(silentThenDefaultHandler(8)),
        model: 'mock-seat-0',
        getApiKey: () => null,
      }),
    };
    const result = await runGame(game, seats);
    expect(result.attemptDiagnostics.length).toBeGreaterThan(0);
    const silent = result.attemptDiagnostics.filter((d) => d.outcome === 'no_tool_call');
    expect(silent.length).toBeGreaterThan(0);
    for (const d of silent) {
      expect(d.maxTokens).toBe(2048);
      expect(d.textPreview).toBe('Thinking out loud, no tool call.');
    }
  }, 60000);
});

describe('robber-block production (Phase 1 open item)', () => {
  it('a hex with the robber produces nothing when its number rolls, end to end', () => {
    const game = setupGame('robber-block-seed');
    // Pick a target hex: number 6 or 8 if one has an adjacent
    // settlement (common numbers, so the roll comes up soon), else any
    // numbered hex with an adjacent settlement.
    const hasAdjacentSettlement = (hexId: number): boolean =>
      game.board.vertices.some(
        (v) =>
          v.hexIds.includes(hexId) &&
          [0, 1, 2].some((s) => game.settlementsOf(s).includes(v.id) || game.citiesOf(s).includes(v.id)),
      );
    const candidates = game.board.hexes.filter((h) => h.number !== null && h.id !== game.getRobberHexId() && hasAdjacentSettlement(h.id));
    expect(candidates.length).toBeGreaterThan(0);
    const target = (candidates.find((h) => h.number === 6 || h.number === 8) ?? candidates[0]) as {
      id: number;
      number: number | null;
      terrain: string;
    };
    const targetNumber = target.number as number;

    // Expected production for a roll of targetNumber, computed from
    // the board with the robber hex excluded. Settlements produce 1,
    // cities 2.
    const expectedProduction = (): Array<{ seat: number; resource: string; count: number }> => {
      const gains: Array<{ seat: number; resource: string; count: number }> = [];
      for (const hex of game.board.hexes) {
        if (hex.number !== targetNumber) continue;
        if (hex.id === game.getRobberHexId()) continue;
        const resource = TERRAIN_RESOURCE[hex.terrain];
        if (!resource) continue;
        for (const vertex of game.board.vertices) {
          if (!vertex.hexIds.includes(hex.id)) continue;
          for (let seat = 0; seat < 3; seat++) {
            const isCity = game.citiesOf(seat).includes(vertex.id);
            const isSettlement = game.settlementsOf(seat).includes(vertex.id);
            if (!isCity && !isSettlement) continue;
            const count = isCity ? 2 : 1;
            const existing = gains.find((g) => g.seat === seat && g.resource === resource);
            if (existing) existing.count += count;
            else gains.push({ seat, resource, count });
          }
        }
      }
      return gains;
    };

    const snapshot = (): Array<Record<string, number>> =>
      [0, 1, 2].map((s) => ({ ...game.handOf(s) }));

    let robberOnTarget = false;
    let blockedRollObserved = false;
    // Bound the loop well under the 150-turn fuse.
    for (let roll = 0; roll < 120 && !blockedRollObserved; roll++) {
      if (game.getPhase() !== 'playing') throw new Error('game ended before the blocked roll');
      if (game.getTurnStage() !== 'roll') throw new Error(`expected roll stage, got ${game.getTurnStage()}`);
      const before = snapshot();
      const dice = game.rollDice();
      if (dice.total === 7) {
        // Discards, if any, then move the robber: back onto the target
        // when it is elsewhere, away when it is on the target (the
        // engine requires a different hex each move).
        if (game.getTurnStage() === 'discard') {
          for (const seat of game.getPendingDiscards()) {
            const hand = game.handOf(seat);
            const needed = Math.floor(Object.values(hand).reduce((s, n) => s + n, 0) / 2);
            const discards: Partial<Record<string, number>> = {};
            let left = needed;
            for (const r of RESOURCES) {
              if (left <= 0) break;
              const take = Math.min(hand[r], left);
              if (take > 0) {
                discards[r] = take;
                left -= take;
              }
            }
            game.discardCards(seat, discards as Partial<Hand>);
          }
        }
        const seat = game.getCurrentPlayer();
        if (robberOnTarget) {
          const away = legalRobberTargets(game, seat).find((t) => t.hexId !== target.id);
          expect(away).toBeDefined();
          game.moveRobber(seat, (away as { hexId: number }).hexId, (away as { victimSeat: number | null }).victimSeat);
          robberOnTarget = false;
        } else {
          const victims = legalRobberTargets(game, seat).find((t) => t.hexId === target.id);
          expect(victims).toBeDefined();
          game.moveRobber(seat, target.id, (victims as { victimSeat: number | null }).victimSeat);
          robberOnTarget = true;
        }
      } else if (dice.total === targetNumber && robberOnTarget) {
        // The blocked roll: hands must change only by production from
        // the OTHER hex with this number, never from the robber hex.
        const expected = expectedProduction();
        for (let seat = 0; seat < 3; seat++) {
          const after = game.handOf(seat);
          const prev = before[seat] as Record<string, number> | undefined;
          for (const r of RESOURCES) {
            const want = expected.find((g) => g.seat === seat && g.resource === r)?.count ?? 0;
            expect(after[r]).toBe((prev?.[r] ?? 0) + want);
          }
        }
        // And the target hex itself produced nothing: no owner adjacent
        // only to it gained its resource beyond the expected amount.
        // (Covered by the exact per-resource comparison above.)
        blockedRollObserved = true;
      }
      if (game.getTurnStage() === 'trade-build') game.endTurn();
    }
    expect(robberOnTarget).toBe(true);
    expect(blockedRollObserved).toBe(true);
  });
});
