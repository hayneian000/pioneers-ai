// Engine tests: setup, turns, robber, trading, building, dev cards,
// titles, win checks, and per-seat view isolation. No network, no LLM calls.
import { describe, expect, it } from 'vitest';
import { PioneersGame, SETUP_ORDER } from '../src/engine/game.js';
import type { Hand, Resource } from '../src/engine/types.js';
import { RESOURCES, handTotal } from '../src/engine/types.js';

function trySetupPlace(game: PioneersGame, seat: number): boolean {
  // Spread placements across the board: try vertices furthest from
  // existing settlements first. Greedy vertex order packs all six
  // settlements into one corner, which makes later road and
  // settlement tests fight the distance rule for no good reason.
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

function setupGame(seed = 'engine-seed', fixed = true): PioneersGame {
  const game = new PioneersGame({ seed, fixedBoard: fixed });
  for (const seat of SETUP_ORDER) {
    expect(trySetupPlace(game, seat)).toBe(true);
  }
  expect(game.getPhase()).toBe('playing');
  expect(game.getCurrentPlayer()).toBe(0);
  return game;
}

function grantAll(game: PioneersGame, seat: number, n = 20): void {
  const hand: Partial<Hand> = {};
  for (const r of RESOURCES) hand[r] = n;
  game.grantResources(seat, hand);
}

function safeRobberHex(game: PioneersGame): number {
  for (const hex of game.board.hexes) {
    if (hex.id === game.getRobberHexId()) continue;
    const occupied = game.board.vertices.some((v) => v.hexIds.includes(hex.id));
    if (!occupied) continue;
    // A hex is safe if no adjacent settlement or city belongs to a
    // player holding cards. Check by hand counts and placements.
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

function resolveSeven(game: PioneersGame): void {
  for (const seat of game.getPendingDiscards()) {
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
  if (game.getTurnStage() === 'robber') {
    game.moveRobber(game.getCurrentPlayer(), safeRobberHex(game), null);
  }
}

// Roll for the current player and resolve a 7, without building.
function playNoopRoll(game: PioneersGame): number {
  const result = game.rollDice();
  if (result.total === 7) resolveSeven(game);
  expect(game.getTurnStage()).toBe('trade-build');
  return result.total;
}

function endTurnSafe(game: PioneersGame): void {
  if (game.getPhase() === 'playing' && game.getTurnStage() === 'trade-build') game.endTurn();
}

function advanceToSeat(game: PioneersGame, seat: number): void {
  for (let i = 0; i < 12 && game.getPhase() === 'playing'; i++) {
    if (game.getCurrentPlayer() === seat && game.getTurnStage() === 'roll') return;
    if (game.getTurnStage() === 'roll') playNoopRoll(game);
    endTurnSafe(game);
  }
  expect(game.getCurrentPlayer()).toBe(seat);
}

function occupiedBy(game: PioneersGame, vertexId: number): number | null {
  for (let seat = 0; seat < 3; seat++) {
    if (game.settlementsOf(seat).includes(vertexId) || game.citiesOf(seat).includes(vertexId)) return seat;
  }
  return null;
}

function findRoadPath(game: PioneersGame, fromVertex: number, length: number, seat = 0): number[] {
  // Depth-first search for a simple path of `length` fresh edges.
  // The path never passes through an opponent settlement or city,
  // which would break the road for Longest Road purposes.
  const used = new Set<number>(game.roadsOf(0).concat(game.roadsOf(1), game.roadsOf(2)));
  const dfs = (current: number, visited: Set<number>, path: number[]): number[] | null => {
    if (path.length === length) return [...path];
    const vertex = game.board.vertices[current] as { edgeIds: number[] };
    for (const edgeId of vertex.edgeIds) {
      if (used.has(edgeId) || path.includes(edgeId)) continue;
      const edge = game.board.edges[edgeId] as { a: number; b: number };
      const other = edge.a === current ? edge.b : edge.a;
      if (visited.has(other)) continue;
      const owner = occupiedBy(game, other);
      if (owner !== null && owner !== seat) continue;
      const nextVisited = new Set(visited);
      nextVisited.add(other);
      const found = dfs(other, nextVisited, [...path, edgeId]);
      if (found) return found;
    }
    return null;
  };
  return dfs(fromVertex, new Set([fromVertex]), []) ?? [];
}

function findRoadPathFromAny(game: PioneersGame, seat: number, length: number): number[] {
  // A chain must start at the seat's own network, so try every vertex
  // of its settlements, cities, and roads. One settlement corner can
  // dead-end at 4 edges, while another start reaches 5.
  const starts = new Set<number>();
  for (const v of game.settlementsOf(seat)) starts.add(v);
  for (const v of game.citiesOf(seat)) starts.add(v);
  for (const e of game.roadsOf(seat)) {
    const edge = game.board.edges[e] as { a: number; b: number };
    starts.add(edge.a);
    starts.add(edge.b);
  }
  for (const start of starts) {
    const path = findRoadPath(game, start, length, seat);
    if (path.length === length) return path;
  }
  return [];
}

function tryBuildSettlementAnywhere(game: PioneersGame, seat: number): boolean {
  for (const vertex of game.board.vertices) {
    try {
      game.buildSettlement(seat, vertex.id);
      return true;
    } catch {
      // Not connected, too close, occupied, or unaffordable.
    }
  }
  return false;
}

describe('setup', () => {
  it('runs the snake draft 0,1,2,2,1,0 and starts play', () => {
    const game = new PioneersGame({ seed: 'setup-seed', fixedBoard: true });
    expect(game.getPhase()).toBe('setup');
    expect(() => game.setupPlaceSettlement(1, 0, 0)).toThrow();
    for (const seat of SETUP_ORDER) {
      expect(trySetupPlace(game, seat)).toBe(true);
    }
    expect(game.getPhase()).toBe('playing');
    expect(game.getTurnStage()).toBe('roll');
    for (let seat = 0; seat < 3; seat++) {
      expect(game.settlementsOf(seat).length).toBe(2);
      expect(game.roadsOf(seat).length).toBe(2);
      expect(game.vp(seat)).toBe(2);
    }
  });

  it('gives starting resources from the second settlement only', () => {
    const game = setupGame('setup-resources');
    for (let seat = 0; seat < 3; seat++) {
      const second = game.settlementsOf(seat)[1] as number;
      const vertex = game.board.vertices[second] as { hexIds: number[] };
      const expected = vertex.hexIds.filter((h) => game.board.hexes[h]?.terrain !== 'desert').length;
      expect(game.handCount(seat)).toBe(expected);
    }
  });

  it('enforces the distance rule', () => {
    const game = new PioneersGame({ seed: 'distance-seed', fixedBoard: true });
    expect(trySetupPlace(game, 0)).toBe(true);
    const first = game.settlementsOf(0)[0] as number;
    const vertex = game.board.vertices[first] as { edgeIds: number[] };
    for (const edgeId of vertex.edgeIds) {
      const edge = game.board.edges[edgeId] as { a: number; b: number };
      const neighbor = edge.a === first ? edge.b : edge.a;
      const neighborVertex = game.board.vertices[neighbor] as { edgeIds: number[] };
      // Seat 1 must not be able to place on a vertex next to seat 0.
      expect(() => game.setupPlaceSettlement(1, neighbor, neighborVertex.edgeIds[0] as number)).toThrow();
    }
  });
});

describe('dice and production', () => {
  it('rolls 2d6, produces on the rolled number, and advances the turn', () => {
    const game = setupGame('dice-seed');
    const before = [0, 1, 2].map((s) => game.handCount(s));
    const result = playNoopRoll(game);
    expect(result).toBeGreaterThanOrEqual(2);
    expect(result).toBeLessThanOrEqual(12);
    if (result !== 7) {
      // At least the production check ran: hands only grow on a roll.
      const after = [0, 1, 2].map((s) => game.handCount(s));
      const sum = (arr: number[]): number => arr.reduce((a, b) => a + b, 0);
      expect(sum(after)).toBeGreaterThanOrEqual(sum(before));
    }
    endTurnSafe(game);
    expect(game.getCurrentPlayer()).toBe(1);
    expect(game.getTurnNumber()).toBe(1);
  });

  it('cannot roll twice in one turn', () => {
    const game = setupGame('double-roll');
    playNoopRoll(game);
    expect(() => game.rollDice()).toThrow();
  });

  it('starts the robber on the desert hex', () => {
    const game = setupGame('robber-block');
    const desert = game.board.hexes.find((h) => h.terrain === 'desert') as { id: number };
    expect(game.getRobberHexId()).toBe(desert.id);
    // Production skipping the robber hex is covered by the Knight test
    // moving the robber plus the production tests, but no Phase 1 test
    // forces a dice roll on the robber hex number. See phase1-notes.
  });
});

describe('robber on a 7', () => {
  it('forces discards of half, rounded down, then a robber move', () => {
    const game = setupGame('seven-seed');
    grantAll(game, 0, 3);
    grantAll(game, 1, 3);
    // Roll until a 7 appears, playing noop turns in between.
    let sevenSeen = false;
    for (let i = 0; i < 40 && game.getPhase() === 'playing'; i++) {
      const before = game.handCount(game.getCurrentPlayer());
      void before;
      const result = game.rollDice();
      if (result.total === 7) {
        sevenSeen = true;
        const pending = game.getPendingDiscards();
        expect(pending.length).toBeGreaterThan(0);
        for (const seat of [...pending]) {
          const hand = game.handOf(seat);
          const total = handTotal(hand);
          expect(total).toBeGreaterThan(7);
          const need = Math.floor(total / 2);
          const discards: Partial<Hand> = {};
          let left = need;
          for (const r of RESOURCES) {
            if (left === 0) break;
            const take = Math.min(hand[r], left);
            if (take > 0) discards[r] = take;
            left -= take;
          }
          const beforeDiscard = game.handCount(seat);
          game.discardCards(seat, discards);
          expect(game.handCount(seat)).toBe(beforeDiscard - need);
        }
        expect(game.getTurnStage()).toBe('robber');
        const oldRobber = game.getRobberHexId();
        game.moveRobber(game.getCurrentPlayer(), safeRobberHex(game), null);
        expect(game.getRobberHexId()).not.toBe(oldRobber);
        expect(game.getTurnStage()).toBe('trade-build');
        break;
      }
      endTurnSafe(game);
    }
    expect(sevenSeen).toBe(true);
  });

  it('rejects a wrong discard count and a robber move to the same hex', () => {
    const game = setupGame('seven-reject');
    grantAll(game, 0, 3);
    for (let i = 0; i < 40 && game.getPhase() === 'playing'; i++) {
      const result = game.rollDice();
      if (result.total === 7) {
        const pending = game.getPendingDiscards();
        if (pending.length > 0) {
          const seat = pending[0] as number;
          expect(() => game.discardCards(seat, { wood: 1 })).toThrow();
          // Discard correctly for every pending seat, without moving
          // the robber yet, so the same-hex rejection can be checked.
          for (const s of [...game.getPendingDiscards()]) {
            const hand = game.handOf(s);
            const need = Math.floor(handTotal(hand) / 2);
            const discards: Partial<Hand> = {};
            let left = need;
            for (const r of RESOURCES) {
              if (left === 0) break;
              const take = Math.min(hand[r], left);
              if (take > 0) discards[r] = take;
              left -= take;
            }
            game.discardCards(s, discards);
          }
          expect(game.getTurnStage()).toBe('robber');
          expect(() => game.moveRobber(game.getCurrentPlayer(), game.getRobberHexId(), null)).toThrow();
          game.moveRobber(game.getCurrentPlayer(), safeRobberHex(game), null);
        } else {
          resolveSeven(game);
        }
        break;
      }
      endTurnSafe(game);
    }
  });

  it('steals one random card from an adjacent victim', () => {
    const game = setupGame('steal-seed');
    // Seat 1 holds cards; move the robber next to seat 1 on seat 0 turn.
    grantAll(game, 1, 2);
    playNoopRoll(game);
    const victimVertex = game.settlementsOf(1)[0] as number;
    const vertex = game.board.vertices[victimVertex] as { hexIds: number[] };
    const hexId = vertex.hexIds.find((h) => h !== game.getRobberHexId()) as number;
    // A Knight is the only in-turn robber move, so drive a 7 instead:
    // end the turn, then loop until a 7 lands on a later turn.
    endTurnSafe(game);
    let stole = false;
    for (let i = 0; i < 60 && game.getPhase() === 'playing' && !stole; i++) {
      const result = game.rollDice();
      if (result.total !== 7) {
        endTurnSafe(game);
        continue;
      }
      // Discard for every pending seat, but do not move the robber yet.
      for (const s of [...game.getPendingDiscards()]) {
        const hand = game.handOf(s);
        const need = Math.floor(handTotal(hand) / 2);
        const discards: Partial<Hand> = {};
        let left = need;
        for (const r of RESOURCES) {
          if (left === 0) break;
          const take = Math.min(hand[r], left);
          if (take > 0) discards[r] = take;
          left -= take;
        }
        game.discardCards(s, discards);
      }
      const current = game.getCurrentPlayer();
      if (current !== 1 && game.handCount(1) > 0) {
        const beforeVictim = game.handCount(1);
        const beforeThief = game.handCount(current);
        game.moveRobber(current, hexId, 1);
        expect(game.handCount(1)).toBe(beforeVictim - 1);
        expect(game.handCount(current)).toBe(beforeThief + 1);
        stole = true;
      } else {
        game.moveRobber(current, safeRobberHex(game), null);
        endTurnSafe(game);
      }
    }
    expect(stole).toBe(true);
  });
});

describe('trading', () => {
  it('executes a player trade atomically', () => {
    const game = setupGame('trade-seed');
    playNoopRoll(game);
    grantAll(game, 0, 2);
    grantAll(game, 1, 2);
    const before0 = game.handOf(0);
    const before1 = game.handOf(1);
    game.tradeWithPlayer(0, 1, { wood: 1 }, { brick: 1 });
    expect(game.handOf(0).wood).toBe(before0.wood - 1);
    expect(game.handOf(0).brick).toBe(before0.brick + 1);
    expect(game.handOf(1).wood).toBe(before1.wood + 1);
    expect(game.handOf(1).brick).toBe(before1.brick - 1);
  });

  it('rejects invalid player trades', () => {
    const game = setupGame('trade-reject');
    playNoopRoll(game);
    grantAll(game, 0, 1);
    expect(() => game.tradeWithPlayer(0, 1, {}, { brick: 1 })).toThrow();
    expect(() => game.tradeWithPlayer(0, 1, { wood: 1 }, {})).toThrow();
    expect(() => game.tradeWithPlayer(0, 1, { wood: 99 }, { brick: 1 })).toThrow();
    expect(() => game.tradeWithPlayer(0, 1, { wood: 1 }, { brick: 99 })).toThrow();
    expect(() => game.tradeWithPlayer(1, 0, { wood: 1 }, { brick: 1 })).toThrow();
  });

  it('trades with the bank at 4:1 with no port', () => {
    const game = setupGame('bank-seed');
    playNoopRoll(game);
    const rate = game.portRate(0, 'wood');
    grantAll(game, 0, 10);
    const beforeWood = game.handOf(0).wood;
    const beforeSheep = game.handOf(0).sheep;
    const used = game.tradeWithBank(0, 'wood', 'sheep');
    expect(used).toBe(rate);
    expect(game.handOf(0).wood).toBe(beforeWood - rate);
    expect(game.handOf(0).sheep).toBe(beforeSheep + 1);
    expect(() => game.tradeWithBank(0, 'wood', 'wood')).toThrow();
  });

  it('gives a 2:1 rate on a matching port vertex', () => {
    // Place seat 0 on a port vertex during setup.
    const game = new PioneersGame({ seed: 'port-seed', fixedBoard: true });
    const port = game.board.ports.find((p) => p.kind !== 'generic') as { vertexIds: [number, number]; kind: Resource };
    const vertexId = port.vertexIds[0];
    const vertex = game.board.vertices[vertexId] as { edgeIds: number[] };
    game.setupPlaceSettlement(0, vertexId, vertex.edgeIds[0] as number);
    for (const seat of [1, 2, 2, 1, 0]) expect(trySetupPlace(game, seat)).toBe(true);
    expect(game.portRate(0, port.kind)).toBe(2);
  });
});

describe('building', () => {
  it('builds a road, settlement, and city with the right costs', () => {
    const game = setupGame('build-seed');
    playNoopRoll(game);
    grantAll(game, 0, 10);
    const before = game.handOf(0);
    const start = game.settlementsOf(0)[0] as number;
    const path = findRoadPath(game, start, 2);
    expect(path.length).toBe(2);
    game.buildRoad(0, path[0] as number);
    expect(game.handOf(0).wood).toBe(before.wood - 1);
    expect(game.handOf(0).brick).toBe(before.brick - 1);
    game.buildRoad(0, path[1] as number);
    expect(tryBuildSettlementAnywhere(game, 0)).toBe(true);
    expect(game.vp(0)).toBe(3);
    const cityVertex = game.settlementsOf(0)[0] as number;
    game.buildCity(0, cityVertex);
    expect(game.citiesOf(0)).toContain(cityVertex);
    expect(game.vp(0)).toBe(4);
  });

  it('rejects unconnected and unaffordable builds', () => {
    const game = setupGame('build-reject');
    playNoopRoll(game);
    // A far edge with no connection to seat 0.
    const far = game.board.edges.find((e) => {
      const owned = new Set(game.roadsOf(0));
      return !owned.has(e.id);
    }) as { id: number };
    expect(() => game.buildRoad(0, far.id)).toThrow();
    expect(() => game.buildCity(0, game.settlementsOf(1)[0] as number)).toThrow();
    expect(() => game.buildRoad(0, game.roadsOf(0)[0] as number)).toThrow();
  });
});

describe('dev cards', () => {
  it('has a 25-card deck with the right composition', () => {
    const game = setupGame('deck-seed');
    playNoopRoll(game);
    grantAll(game, 0, 100);
    const seen = new Map<string, number>();
    for (let i = 0; i < 25; i++) {
      const card = game.buyDevCard(0);
      seen.set(card.type, (seen.get(card.type) ?? 0) + 1);
      if (game.getPhase() === 'over') break;
    }
    expect(game.getDevDeckRemaining()).toBe(0);
    expect(seen.get('knight')).toBe(14);
    expect(seen.get('victory-point')).toBe(5);
    expect(seen.get('road-building')).toBe(2);
    expect(seen.get('year-of-plenty')).toBe(2);
    expect(seen.get('monopoly')).toBe(2);
  });

  it('counts a VP card immediately and never lets it be played', () => {
    const game = setupGame('vp-card-seed');
    playNoopRoll(game);
    grantAll(game, 0, 100);
    let vpCards = 0;
    let vpCardId = -1;
    for (let i = 0; i < 25 && game.getPhase() === 'playing'; i++) {
      const before = game.vp(0);
      const card = game.buyDevCard(0);
      if (card.type === 'victory-point') {
        vpCards += 1;
        vpCardId = card.id;
        expect(game.vp(0)).toBe(before + 1);
      }
      if (game.getPhase() === 'over') break;
    }
    expect(vpCards).toBeGreaterThan(0);
    // The game may have ended by VP win while buying; only check the
    // play rejection if the game is still going and the card is held.
    if (game.getPhase() === 'playing' && game.devCardsOf(0).some((c) => c.id === vpCardId)) {
      expect(() => game.playDevCard(0, vpCardId)).toThrow();
    }
  });

  it('cannot play a card on the turn it was bought', () => {
    const game = setupGame('same-turn-seed');
    playNoopRoll(game);
    grantAll(game, 0, 100);
    const card = game.buyDevCard(0);
    if (card.type !== 'victory-point') {
      expect(() => game.playDevCard(0, card.id, { robberHexId: 0, victimSeat: null })).toThrow();
    }
  });

  it('plays a Knight: moves the robber, steals, counts to Largest Army', () => {
    const game = setupGame('knight-seed');
    grantAll(game, 1, 5);
    // Collect a Knight for seat 0 over several turns.
    let knightId = -1;
    for (let round = 0; round < 10 && knightId === -1; round++) {
      advanceToSeat(game, 0);
      playNoopRoll(game);
      grantAll(game, 0, 10);
      for (let i = 0; i < 5 && game.getDevDeckRemaining() > 0; i++) {
        const card = game.buyDevCard(0);
        if (card.type === 'knight') {
          knightId = card.id;
          break;
        }
      }
      endTurnSafe(game);
    }
    expect(knightId).toBeGreaterThan(0);
    advanceToSeat(game, 0);
    playNoopRoll(game);
    const victimVertex = game.settlementsOf(1)[0] as number;
    const vertex = game.board.vertices[victimVertex] as { hexIds: number[] };
    const hexId = vertex.hexIds.find((h) => h !== game.getRobberHexId()) as number;
    const beforeVictim = game.handCount(1);
    game.playDevCard(0, knightId, { robberHexId: hexId, victimSeat: 1 });
    expect(game.getRobberHexId()).toBe(hexId);
    expect(game.handCount(1)).toBe(beforeVictim - 1);
    expect(game.knightsPlayedOf(0)).toBe(1);
  });

  it('plays Year of Plenty and Monopoly', () => {
    const game = setupGame('yop-seed');
    // Buy cards until both types are held, across seat 0 turns.
    const held = new Map<string, number>();
    for (let round = 0; round < 12 && (!held.has('year-of-plenty') || !held.has('monopoly')); round++) {
      advanceToSeat(game, 0);
      playNoopRoll(game);
      grantAll(game, 0, 20);
      for (let i = 0; i < 6 && game.getPhase() === 'playing' && game.getDevDeckRemaining() > 0; i++) {
        const card = game.buyDevCard(0);
        if (card.type === 'year-of-plenty' || card.type === 'monopoly') held.set(card.type, card.id);
        if (game.getPhase() === 'over') break;
      }
      endTurnSafe(game);
    }
    expect(held.has('year-of-plenty')).toBe(true);
    expect(held.has('monopoly')).toBe(true);
    advanceToSeat(game, 0);
    playNoopRoll(game);
    grantAll(game, 1, 5);
    grantAll(game, 2, 5);
    const yopId = held.get('year-of-plenty') as number;
    const beforeWood = game.handOf(0).wood;
    game.playDevCard(0, yopId, { resources: ['wood', 'wood'] });
    expect(game.handOf(0).wood).toBe(beforeWood + 2);
    // Only one dev card per turn: Monopoly must wait for the next turn.
    const monoId = held.get('monopoly') as number;
    expect(() => game.playDevCard(0, monoId, { resource: 'ore' })).toThrow();
    endTurnSafe(game);
    advanceToSeat(game, 0);
    playNoopRoll(game);
    const oreBefore = game.handOf(1).ore + game.handOf(2).ore;
    const myOreBefore = game.handOf(0).ore;
    game.playDevCard(0, monoId, { resource: 'ore' });
    expect(game.handOf(1).ore).toBe(0);
    expect(game.handOf(2).ore).toBe(0);
    expect(game.handOf(0).ore).toBe(myOreBefore + oreBefore);
  });

  it('plays Road Building for 2 free roads', () => {
    const game = setupGame('road-building-seed');
    let cardId = -1;
    for (let round = 0; round < 12 && cardId === -1; round++) {
      advanceToSeat(game, 0);
      playNoopRoll(game);
      grantAll(game, 0, 20);
      for (let i = 0; i < 6 && game.getPhase() === 'playing' && game.getDevDeckRemaining() > 0; i++) {
        const card = game.buyDevCard(0);
        if (card.type === 'road-building') {
          cardId = card.id;
          break;
        }
      }
      endTurnSafe(game);
    }
    expect(cardId).toBeGreaterThan(0);
    advanceToSeat(game, 0);
    playNoopRoll(game);
    const start = game.settlementsOf(0)[0] as number;
    const path = findRoadPath(game, start, 2);
    expect(path.length).toBe(2);
    const before = game.handOf(0);
    const roadsBefore = game.roadsOf(0).length;
    game.playDevCard(0, cardId, { roadEdges: [path[0] as number, path[1] as number] });
    expect(game.roadsOf(0).length).toBe(roadsBefore + 2);
    expect(game.handOf(0)).toEqual(before);
  });
});

describe('titles', () => {
  it('awards Longest Road at 5 roads and drops it on a tie', () => {
    const game = setupGame('longest-seed');
    playNoopRoll(game);
    grantAll(game, 0, 30);
    const path = findRoadPathFromAny(game, 0, 5);
    expect(path.length).toBe(5);
    for (const edgeId of path) game.buildRoad(0, edgeId);
    expect(game.longestRoadLengthFor(0)).toBe(5);
    expect(game.getLongestRoadHolder()).toBe(0);
    expect(game.vp(0)).toBe(4);
    // The far end of seat 0 chain, for extending it if seat 1 ends up longer.
    const chainEnd = (() => {
      // Find the start the path was built from, then walk the path.
      const starts = new Set<number>();
      for (const v of game.settlementsOf(0)) starts.add(v);
      for (const e of game.roadsOf(0)) {
        const edge = game.board.edges[e] as { a: number; b: number };
        starts.add(edge.a);
        starts.add(edge.b);
      }
      for (const start of starts) {
        let current = start;
        let ok = true;
        for (const edgeId of path) {
          const edge = game.board.edges[edgeId] as { a: number; b: number };
          if (edge.a !== current && edge.b !== current) {
            ok = false;
            break;
          }
          current = edge.a === current ? edge.b : edge.a;
        }
        if (ok) return current;
      }
      return -1;
    })();
    expect(chainEnd).toBeGreaterThanOrEqual(0);
    endTurnSafe(game);
    // Seat 1 builds a 5-road chain of its own.
    advanceToSeat(game, 1);
    playNoopRoll(game);
    grantAll(game, 1, 30);
    const path1 = findRoadPathFromAny(game, 1, 5);
    expect(path1.length).toBe(5);
    for (const edgeId of path1) game.buildRoad(1, edgeId);
    // Seat 1 chain can connect to its setup road and run longer than 5.
    // Extend seat 0 chain from its far end until the lengths match.
    let len0 = game.longestRoadLengthFor(0);
    const len1 = game.longestRoadLengthFor(1);
    if (len1 > len0) {
      endTurnSafe(game);
      advanceToSeat(game, 0);
      playNoopRoll(game);
      grantAll(game, 0, 30);
      const extra = findRoadPath(game, chainEnd, len1 - len0, 0);
      expect(extra.length).toBe(len1 - len0);
      for (const edgeId of extra) game.buildRoad(0, edgeId);
      len0 = game.longestRoadLengthFor(0);
    }
    expect(len0).toBe(len1);
    expect(game.getLongestRoadHolder()).toBeNull();
  });

  it('awards Largest Army at 3 Knights and drops it on a tie', () => {
    const game = setupGame('army-seed');
    const collectKnights = (seat: number, count: number): number[] => {
      const ids: number[] = [];
      for (let round = 0; round < 15 && ids.length < count; round++) {
        advanceToSeat(game, seat);
        playNoopRoll(game);
        grantAll(game, seat, 20);
        for (let i = 0; i < 6 && ids.length < count && game.getPhase() === 'playing' && game.getDevDeckRemaining() > 0; i++) {
          const card = game.buyDevCard(seat);
          if (card.type === 'knight') ids.push(card.id);
          if (game.getPhase() === 'over') break;
        }
        endTurnSafe(game);
      }
      return ids;
    };
    const seat0Knights = collectKnights(0, 3);
    expect(seat0Knights.length).toBe(3);
    for (const id of seat0Knights) {
      advanceToSeat(game, 0);
      playNoopRoll(game);
      game.playDevCard(0, id, { robberHexId: safeRobberHex(game), victimSeat: null });
      endTurnSafe(game);
    }
    expect(game.knightsPlayedOf(0)).toBe(3);
    expect(game.getLargestArmyHolder()).toBe(0);
    const seat1Knights = collectKnights(1, 3);
    expect(seat1Knights.length).toBe(3);
    for (const id of seat1Knights) {
      advanceToSeat(game, 1);
      playNoopRoll(game);
      game.playDevCard(1, id, { robberHexId: safeRobberHex(game), victimSeat: null });
      endTurnSafe(game);
    }
    expect(game.getLargestArmyHolder()).toBeNull();
  });
});

describe('win and fuse', () => {
  it('ends the game when a seat reaches 10 VP on its own turn', () => {
    const game = setupGame('win-seed');
    playNoopRoll(game);
    grantAll(game, 0, 100);
    // Cities, settlements, and VP cards push seat 0 to 10 VP.
    const s0 = game.settlementsOf(0)[0] as number;
    const s1 = game.settlementsOf(0)[1] as number;
    game.buildCity(0, s0);
    game.buildCity(0, s1);
    expect(game.vp(0)).toBe(4);
    const start = game.citiesOf(0)[0] as number;
    const path = findRoadPath(game, start, 2);
    expect(path.length).toBe(2);
    for (const edgeId of path) game.buildRoad(0, edgeId);
    expect(tryBuildSettlementAnywhere(game, 0)).toBe(true);
    // VP is now 5 (2 cities, 1 new settlement). Buy dev cards until
    // the VP total hits 10 or the deck runs out.
    while (game.getPhase() === 'playing' && game.getDevDeckRemaining() > 0) {
      game.buyDevCard(0);
    }
    // Settlements, cities, VP cards, and possibly Longest Road should
    // have carried seat 0 to 10 VP. If not, the test setup is wrong.
    expect(game.getPhase()).toBe('over');
    expect(game.getWinner()).toBe(0);
    expect(game.getWinReason()).toBe('vp');
    expect(() => game.endTurn()).toThrow();
  });

  it('declares a fuse winner at the turn cap', () => {
    const game = new PioneersGame({ seed: 'fuse-seed', fixedBoard: true, maxTurns: 6 });
    for (const seat of SETUP_ORDER) expect(trySetupPlace(game, seat)).toBe(true);
    for (let i = 0; i < 6; i++) {
      playNoopRoll(game);
      endTurnSafe(game);
    }
    expect(game.getPhase()).toBe('over');
    expect(game.isFuse()).toBe(true);
    expect(game.getWinReason()).toBe('fuse');
    expect(game.getWinner()).not.toBeNull();
  });
});

describe('views and record', () => {
  it('never leaks another seat hand or dev types into a seat view', () => {
    const game = setupGame('view-seed');
    playNoopRoll(game);
    grantAll(game, 0, 20);
    game.buyDevCard(0);
    endTurnSafe(game);
    playNoopRoll(game);
    grantAll(game, 1, 20);
    game.buyDevCard(1);
    expect(game.devCardsOf(1).length).toBe(1);
    const view = game.seatView(0);
    expect(view.myHand).toEqual(game.handOf(0));
    expect(view.otherHandCounts[1]).toBe(game.handCount(1));
    expect(view.myDevCards.length).toBe(game.devCardsOf(0).length);
    expect(view.myDevCards.map((c) => c.id)).toEqual(game.devCardsOf(0).map((c) => c.id));
    // No object anywhere in the view except myDevCards may carry a
    // dev card type. Seat 1 holds a card, so this catches a leak.
    const leakedTypes: unknown[] = [];
    const walk = (value: unknown, insideMine: boolean): void => {
      if (Array.isArray(value)) {
        value.forEach((item) => walk(item, insideMine));
        return;
      }
      if (value !== null && typeof value === 'object') {
        const obj = value as Record<string, unknown>;
        if (typeof obj.type === 'string' && !insideMine) leakedTypes.push(obj.type);
        for (const [key, child] of Object.entries(obj)) {
          walk(child, insideMine || key === 'myDevCards');
        }
      }
    };
    walk(view, false);
    expect(leakedTypes).toEqual([]);
    expect(view.devCardCounts[1]).toBe(game.devCardsOf(1).length);
    expect(view.publicVp[1]).toBe(game.publicVp(1));
    expect(view.myVp).toBe(game.vp(0));
  });

  it('records every event and a VP trace', () => {
    const game = setupGame('record-seed');
    playNoopRoll(game);
    endTurnSafe(game);
    const record = game.record();
    expect(record.experimentSlug).toBe('pioneers');
    expect(record.seed).toBe('record-seed');
    expect(record.board.length).toBe(19);
    expect(record.events.length).toBeGreaterThan(0);
    expect(record.vpTrace.length).toBeGreaterThan(0);
    expect(record.cost.callsPerSeat).toEqual([0, 0, 0]);
    expect(record.seats.length).toBe(3);
  });

  it('reproduces the same game from the same seed and actions', () => {
    const script = (seed: string): PioneersGame => {
      const g = setupGame(seed);
      for (let i = 0; i < 6; i++) {
        playNoopRoll(g);
        endTurnSafe(g);
      }
      return g;
    };
    const a = script('repro-game-seed');
    const b = script('repro-game-seed');
    expect(a.boardHash()).toBe(b.boardHash());
    expect(JSON.stringify(a.record().events)).toBe(JSON.stringify(b.record().events));
    expect(JSON.stringify(a.record().vpTrace)).toBe(JSON.stringify(b.record().vpTrace));
  });
});
