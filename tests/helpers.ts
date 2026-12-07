// Shared helpers for the Phase 2 agent tests. No network, no LLM calls.
// trySetupPlace is the same spread-placement helper the engine tests use.

import { PioneersGame, SETUP_ORDER } from '../src/engine/game.js';
import type { Hand } from '../src/engine/types.js';
import { RESOURCES } from '../src/engine/types.js';
import { PioneersAgent } from '../src/agents/agent.js';
import { MockProvider } from '../src/agents/mock.js';
import type { DriverSeat } from '../src/agents/driver.js';
import { legalRobberTargets } from '../src/agents/legal.js';

export function trySetupPlace(game: PioneersGame, seat: number): boolean {
  const adjacency = new Map<number, number[]>();
  for (const edge of game.board.edges) {
    adjacency.set(edge.a, [...(adjacency.get(edge.a) ?? []), edge.b]);
    adjacency.set(edge.b, [...(adjacency.get(edge.b) ?? []), edge.a]);
  }
  const occupied: number[] = [];
  for (let other = 0; other < 3; other++) occupied.push(...game.settlementsOf(other));
  const minDistance = (start: number): number => {
    if (occupied.length === 0) return Infinity;
    const seen = new Map<number, number>([[start, 0]]);
    const queue = [start];
    while (queue.length > 0) {
      const current = queue.shift() as number;
      const d = seen.get(current) as number;
      if (occupied.includes(current)) return d;
      for (const next of adjacency.get(current) ?? []) {
        if (!seen.has(next)) {
          seen.set(next, d + 1);
          queue.push(next);
        }
      }
    }
    return Infinity;
  };
  const candidates = [...game.board.vertices].sort((a, b) => {
    const da = minDistance(a.id);
    const db = minDistance(b.id);
    if (da !== db) return db - da;
    return a.id - b.id;
  });
  for (const vertex of candidates) {
    for (const edgeId of vertex.edgeIds) {
      try {
        game.setupPlaceSettlement(seat, vertex.id, edgeId);
        return true;
      } catch {
        // Try the next vertex or edge.
      }
    }
  }
  return false;
}

export function setupGame(seed = 'test-seed', fixed = true): PioneersGame {
  const game = new PioneersGame({ seed, fixedBoard: fixed });
  for (const seat of SETUP_ORDER) {
    if (!trySetupPlace(game, seat)) throw new Error(`setup failed for seat ${seat}`);
  }
  if (game.getPhase() !== 'playing') throw new Error('setup did not finish');
  return game;
}

export function makeSeats(models = ['mock-seat-0', 'mock-seat-1', 'mock-seat-2']): DriverSeat[] {
  return models.map((model, seatId) => ({
    seatId,
    model,
    agent: new PioneersAgent({
      seatId,
      provider: new MockProvider(),
      model,
      getApiKey: () => null,
    }),
  }));
}

export function grantAll(game: PioneersGame, seat: number, n = 20): void {
  const hand: Partial<Hand> = {};
  for (const r of RESOURCES) hand[r] = n;
  game.grantResources(seat, hand);
}

/** Advance the game to the trade-build stage of the current turn: roll
 *  the dice, resolve discards and the robber directly, then stop. */
export function advanceToTradeBuild(game: PioneersGame): void {
  if (game.getTurnStage() !== 'roll') throw new Error(`expected roll stage, got ${game.getTurnStage()}`);
  game.rollDice();
  if (game.getTurnStage() === 'discard') {
    for (const seat of game.getPendingDiscards()) {
      const hand = game.handOf(seat);
      const needed = Math.floor(Object.values(hand).reduce((s, n) => s + n, 0) / 2);
      const discards: Partial<Hand> = {};
      let left = needed;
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
    if (!first) throw new Error('no legal robber target');
    game.moveRobber(seat, first.hexId, first.victimSeat);
  }
  if (game.getTurnStage() !== 'trade-build') throw new Error(`expected trade-build stage, got ${game.getTurnStage()}`);
}

/** Advance `n` full player turns by rolling, resolving 7s, and ending
 *  each turn with no builds. Used to age dev cards past their buy turn. */
export function advanceTurns(game: PioneersGame, n: number): void {
  for (let i = 0; i < n; i++) {
    if (game.getPhase() !== 'playing') throw new Error('game ended while advancing turns');
    advanceToTradeBuild(game);
    game.endTurn();
  }
}
