// Full scripted game test: greedy scripted seats play a whole game
// using only engine calls, to 10 VP or to the turn fuse. No network,
// no LLM calls.
import { describe, expect, it } from 'vitest';
import { PioneersGame, SETUP_ORDER } from '../src/engine/game.js';
import type { Hand } from '../src/engine/types.js';
import { RESOURCES, handTotal } from '../src/engine/types.js';

function trySetupPlace(game: PioneersGame, seat: number): boolean {
  // Spread placements across the board: try vertices furthest from
  // existing settlements first, so scripted seats are not all packed
  // into one corner.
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

function safeRobberHex(game: PioneersGame): number {
  for (const hex of game.board.hexes) {
    if (hex.id === game.getRobberHexId()) continue;
    let safe = true;
    for (const v of game.board.vertices) {
      if (!v.hexIds.includes(hex.id)) continue;
      for (let seat = 0; seat < 3; seat++) {
        const hasPiece =
          game.settlementsOf(seat).includes(v.id) || game.citiesOf(seat).includes(v.id);
        if (hasPiece && game.handCount(seat) > 0 && seat !== game.getCurrentPlayer()) safe = false;
      }
    }
    if (safe) return hex.id;
  }
  return game.board.hexes.find((h) => h.id !== game.getRobberHexId())?.id as number;
}

function discardHalf(game: PioneersGame, seat: number): void {
  const hand = game.handOf(seat);
  const need = Math.floor(handTotal(hand) / 2);
  const discards: Partial<Hand> = {};
  let left = need;
  for (const r of RESOURCES) {
    if (left === 0) break;
    const take = Math.min(hand[r], left);
    if (take > 0) discards[r] = take;
    left -= take;
  }
  game.discardCards(seat, discards);
}

// One greedy scripted turn for the current player.
function scriptedTurn(game: PioneersGame): void {
  const seat = game.getCurrentPlayer();
  const result = game.rollDice();
  if (result.total === 7) {
    for (const s of [...game.getPendingDiscards()]) discardHalf(game, s);
    game.moveRobber(seat, safeRobberHex(game), null);
  }
  // Bank trade: turn surplus wood into a missing resource.
  for (let i = 0; i < 3; i++) {
    try {
      const hand = game.handOf(seat);
      if (hand.wood >= 4 && hand.sheep === 0) game.tradeWithBank(seat, 'wood', 'sheep');
      else break;
    } catch {
      break;
    }
  }
  // Greedy builds: city, settlement, road, dev card, in that order.
  // Build a road along the first fresh edge touching our network.
  const tryBuildRoad = (): boolean => {
    for (const edge of game.board.edges) {
      try {
        game.buildRoad(seat, edge.id);
        return true;
      } catch {
        // Not connected, occupied, or unaffordable.
      }
    }
    return false;
  };
  const tryBuildSettlement = (): boolean => {
    for (const vertex of game.board.vertices) {
      try {
        game.buildSettlement(seat, vertex.id);
        return true;
      } catch {
        // Not connected, too close, occupied, or unaffordable.
      }
    }
    return false;
  };
  for (const settlement of [...game.settlementsOf(seat)]) {
    try {
      game.buildCity(seat, settlement);
    } catch {
      // Unaffordable.
    }
    if (game.getPhase() === 'over') return;
  }
  tryBuildSettlement();
  if (game.getPhase() === 'over') return;
  tryBuildRoad();
  if (game.getPhase() === 'over') return;
  // Play a Knight bought on an earlier turn, if one is held.
  for (const card of game.devCardsOf(seat)) {
    if (card.type === 'knight' && card.boughtTurn !== game.getTurnNumber()) {
      try {
        game.playDevCard(seat, card.id, { robberHexId: safeRobberHex(game), victimSeat: null });
      } catch {
        // Robber target invalid, skip.
      }
      break;
    }
  }
  if (game.getPhase() === 'over') return;
  if (game.getDevDeckRemaining() > 0) {
    try {
      game.buyDevCard(seat);
    } catch {
      // Unaffordable.
    }
  }
  if (game.getPhase() === 'over') return;
  game.endTurn();
}

function playScriptedGame(seed: string, maxTurns = 150): PioneersGame {
  const game = new PioneersGame({ seed, fixedBoard: true, maxTurns });
  for (const seat of SETUP_ORDER) expect(trySetupPlace(game, seat)).toBe(true);
  let guard = 0;
  while (game.getPhase() === 'playing' && guard < maxTurns + 5) {
    scriptedTurn(game);
    guard += 1;
  }
  return game;
}

describe('full scripted game', () => {
  it('plays to a winner, VP or fuse, with a complete record', () => {
    const game = playScriptedGame('scripted-seed-1');
    expect(game.getPhase()).toBe('over');
    expect(game.getWinner()).not.toBeNull();
    const record = game.record();
    expect(record.events.length).toBeGreaterThan(20);
    expect(record.vpTrace.length).toBeGreaterThan(0);
    expect(record.winner).toBe(game.getWinner());
    if (game.getWinReason() === 'vp') {
      expect(game.vp(game.getWinner() as number)).toBeGreaterThanOrEqual(10);
    } else {
      expect(game.isFuse()).toBe(true);
    }
    // Every event turn is within the game length.
    for (const event of record.events) {
      expect(event.turn).toBeLessThanOrEqual(game.getTurnNumber());
    }
  });

  it('is reproducible: the same seed and script gives the same game', () => {
    const a = playScriptedGame('scripted-seed-2');
    const b = playScriptedGame('scripted-seed-2');
    expect(a.boardHash()).toBe(b.boardHash());
    expect(a.getWinner()).toBe(b.getWinner());
    expect(JSON.stringify(a.record().events)).toBe(JSON.stringify(b.record().events));
  });

  it('ends by VP win on a short fuse when a seat is fed resources', () => {
    const game = new PioneersGame({ seed: 'scripted-seed-3', fixedBoard: true, maxTurns: 150 });
    for (const seat of SETUP_ORDER) expect(trySetupPlace(game, seat)).toBe(true);
    // Feed seat 0 every turn so it builds to 10 VP quickly.
    let guard = 0;
    while (game.getPhase() === 'playing' && guard < 40) {
      const seat = game.getCurrentPlayer();
      if (seat === 0) {
        const hand: Partial<Hand> = {};
        for (const r of RESOURCES) hand[r] = 10;
        game.grantResources(0, hand);
      }
      scriptedTurn(game);
      guard += 1;
    }
    expect(game.getPhase()).toBe('over');
    expect(game.getWinner()).toBe(0);
    expect(game.getWinReason()).toBe('vp');
  });
});
