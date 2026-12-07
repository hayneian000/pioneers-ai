// Legal-action validation tests: robber and dev-card targets are
// validated BEFORE playDevCard is called, because Phase 1 removes the
// card before its effect runs and a failed play still consumes it.
// These tests prove a bad target never reaches the engine and the card
// stays in hand. No network, no LLM calls.
import { describe, expect, it } from 'vitest';
import {
  isValidHandShape,
  legalRobberTargets,
  playableDevCards,
  stealableVictims,
  validateDevPlay,
  validateRoadBuilding,
  validateRobberTarget,
} from '../src/agents/legal.js';
import { dispatchPlayDevCard, dispatchMoveRobber, validateOfferShape } from '../src/agents/tools.js';
import { setupGame, grantAll, advanceTurns, advanceToTradeBuild } from './helpers.js';
import type { PioneersGame } from '../src/engine/game.js';

function ensureTradeBuild(game: PioneersGame): void {
  if (game.getTurnStage() === 'roll') advanceToTradeBuild(game);
  if (game.getTurnStage() !== 'trade-build') throw new Error(`expected trade-build stage, got ${game.getTurnStage()}`);
}

/** Buy dev cards for seat 0 until one of the given type is held, then
 *  age it past its buy turn so it is playable. Returns the card.
 *  `notType` excludes a type already held (for the one-per-turn test). */
function buyCardOfType(
  game: PioneersGame,
  type: string,
  seedLabel: string,
  notType?: string,
): { id: number; type: string } {
  ensureTradeBuild(game);
  for (let i = 0; i < 25; i++) {
    grantAll(game, 0, 5);
    const card = game.buyDevCard(0);
    if (card.type === type && card.type !== notType) {
      // Age the card: end this turn, let seats 1 and 2 play, then roll
      // for seat 0 again. Bought turn 0, playable from turn 3.
      game.endTurn();
      advanceTurns(game, 2);
      advanceToTradeBuild(game);
      const held = game.devCardsOf(0).find((c) => c.id === card.id);
      if (!held) throw new Error(`${seedLabel}: card ${card.id} vanished`);
      return held;
    }
    if (game.getPhase() !== 'playing') throw new Error(`${seedLabel}: game ended while buying cards`);
  }
  throw new Error(`${seedLabel}: no ${type} card in the deck after 25 buys`);
}

/** Graph distance (in edges) from a vertex to the nearest vertex in
 *  `targets`. Used to pick a road edge far from seat 0's network. */
function vertexDistance(game: PioneersGame, start: number, targets: Set<number>): number {
  const adjacency = new Map<number, number[]>();
  for (const edge of game.board.edges) {
    adjacency.set(edge.a, [...(adjacency.get(edge.a) ?? []), edge.b]);
    adjacency.set(edge.b, [...(adjacency.get(edge.b) ?? []), edge.a]);
  }
  const seen = new Map<number, number>([[start, 0]]);
  const queue = [start];
  while (queue.length > 0) {
    const current = queue.shift() as number;
    const d = seen.get(current) as number;
    if (targets.has(current)) return d;
    for (const next of adjacency.get(current) ?? []) {
      if (!seen.has(next)) {
        seen.set(next, d + 1);
        queue.push(next);
      }
    }
  }
  return Infinity;
}

/** A free edge at least 3 edges from every vertex of seat 0's network
 *  (settlements, cities, road endpoints). Even after Road Building
 *  places one road, this edge stays disconnected. */
function farEdge(game: PioneersGame, seat: number): number | undefined {
  const network = new Set<number>();
  for (const v of game.settlementsOf(seat)) network.add(v);
  for (const v of game.citiesOf(seat)) network.add(v);
  for (const e of game.roadsOf(seat)) {
    const edge = game.board.edges[e] as { a: number; b: number };
    network.add(edge.a);
    network.add(edge.b);
  }
  const taken = new Set([...game.roadsOf(0), ...game.roadsOf(1), ...game.roadsOf(2)]);
  for (const edge of game.board.edges) {
    if (taken.has(edge.id)) continue;
    if (vertexDistance(game, edge.a, network) >= 3 && vertexDistance(game, edge.b, network) >= 3) {
      return edge.id;
    }
  }
  return undefined;
}

/** A free edge touching seat 0's network (settlement, city, or road). */
function connectedEdge(game: PioneersGame, seat: number): number | undefined {
  const taken = new Set([...game.roadsOf(0), ...game.roadsOf(1), ...game.roadsOf(2)]);
  for (const edge of game.board.edges) {
    if (taken.has(edge.id)) continue;
    const touches = [edge.a, edge.b].some(
      (v) =>
        game.settlementsOf(seat).includes(v) ||
        game.citiesOf(seat).includes(v) ||
        game.roadsOf(seat).some((r) => {
          const other = game.board.edges[r] as { a: number; b: number };
          return other.a === v || other.b === v;
        }),
    );
    if (touches) return edge.id;
  }
  return undefined;
}

describe('robber target validation', () => {
  it('rejects moving the robber to its current hex', () => {
    const game = setupGame('robber-same-hex');
    const current = game.getRobberHexId();
    const r = validateRobberTarget(game, 0, current, null);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected validation to fail');
    expect(r.error).toContain('different hex');
  });

  it('requires a victim when one is stealable', () => {
    const game = setupGame('robber-victim-required');
    const targets = legalRobberTargets(game, 0);
    const withVictim = targets.find((t) => t.victimSeat !== null);
    expect(withVictim).toBeDefined();
    const r = validateRobberTarget(game, 0, withVictim?.hexId, null);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected validation to fail');
    expect(r.error).toContain('victim must be chosen');
    const ok = validateRobberTarget(game, 0, withVictim?.hexId, withVictim?.victimSeat);
    expect(ok.ok).toBe(true);
  });

  it('allows a null victim only when no one is stealable there', () => {
    const game = setupGame('robber-no-victim');
    const targets = legalRobberTargets(game, 0);
    const withoutVictim = targets.find((t) => t.victimSeat === null);
    expect(withoutVictim).toBeDefined();
    expect(validateRobberTarget(game, 0, withoutVictim?.hexId, null).ok).toBe(true);
    const other = [1, 2].find((s) => s !== 0) as number;
    const r = validateRobberTarget(game, 0, withoutVictim?.hexId, other);
    expect(r.ok).toBe(false);
  });

  it('rejects stealing from yourself', () => {
    const game = setupGame('robber-self');
    const targets = legalRobberTargets(game, 0);
    const withVictim = targets.find((t) => t.victimSeat !== null);
    expect(withVictim).toBeDefined();
    expect(validateRobberTarget(game, 0, withVictim?.hexId, 0).ok).toBe(false);
  });

  it('stealableVictims only lists adjacent players holding cards', () => {
    const game = setupGame('robber-victims');
    for (const hex of game.board.hexes) {
      const victims = stealableVictims(game, 0, hex.id);
      for (const v of victims) {
        expect(v).not.toBe(0);
        expect(game.handCount(v)).toBeGreaterThan(0);
        const adjacent = game.board.vertices.some(
          (vertex) =>
            vertex.hexIds.includes(hex.id) &&
            (game.settlementsOf(v).includes(vertex.id) || game.citiesOf(v).includes(vertex.id)),
        );
        expect(adjacent).toBe(true);
      }
    }
  });
});

describe('road building validation', () => {
  it('rejects a second road that is not connected, even via the first', () => {
    const game = setupGame('road-building-bad');
    advanceToTradeBuild(game);
    const first = connectedEdge(game, 0);
    const far = farEdge(game, 0);
    expect(first).toBeDefined();
    expect(far).toBeDefined();
    const r = validateRoadBuilding(game, 0, [first as number, far as number]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected validation to fail');
    expect(r.error).toContain('not connected');
  });

  it('accepts a second road connected via the first', () => {
    const game = setupGame('road-building-good');
    advanceToTradeBuild(game);
    const settlements = game.settlementsOf(0);
    let pair: [number, number] | null = null;
    for (const vertexId of settlements) {
      const vertex = game.board.vertices[vertexId] as { edgeIds: number[] };
      for (const first of vertex.edgeIds) {
        if ([...game.roadsOf(0), ...game.roadsOf(1), ...game.roadsOf(2)].includes(first)) continue;
        const firstEdge = game.board.edges[first] as { a: number; b: number };
        const farVertex = firstEdge.a === vertexId ? firstEdge.b : firstEdge.a;
        const farVertexEdges = game.board.vertices[farVertex]?.edgeIds ?? [];
        for (const second of farVertexEdges) {
          if (second === first) continue;
          if ([...game.roadsOf(0), ...game.roadsOf(1), ...game.roadsOf(2)].includes(second)) continue;
          pair = [first, second];
          break;
        }
        if (pair) break;
      }
      if (pair) break;
    }
    expect(pair).not.toBeNull();
    expect(validateRoadBuilding(game, 0, pair as [number, number]).ok).toBe(true);
  });

  it('rejects two identical edges and occupied edges', () => {
    const game = setupGame('road-building-dup');
    advanceToTradeBuild(game);
    const mine = game.roadsOf(0)[0] as number;
    expect(validateRoadBuilding(game, 0, [mine, mine]).ok).toBe(false);
    const other = connectedEdge(game, 0) as number;
    expect(validateRoadBuilding(game, 0, [mine, other]).ok).toBe(false);
  });
});

describe('dev-card play validation before playDevCard', () => {
  it('a Knight with a bad robber target is rejected and the card stays in hand', () => {
    const game = setupGame('knight-bad-target');
    const card = buyCardOfType(game, 'knight', 'knight-bad-target');
    const before = game.devCardsOf(0).length;
    const dispatch = dispatchPlayDevCard(game, 0, {
      card_id: card.id,
      robber_hex_id: game.getRobberHexId(),
      victim_seat: null,
    }, false);
    expect(dispatch.ok).toBe(false);
    expect(game.devCardsOf(0).length).toBe(before);
    expect(game.devCardsOf(0).some((c) => c.id === card.id)).toBe(true);
    const targets = legalRobberTargets(game, 0);
    const good = dispatchPlayDevCard(game, 0, {
      card_id: card.id,
      robber_hex_id: targets[0]?.hexId,
      victim_seat: targets[0]?.victimSeat,
    }, false);
    expect(good.ok).toBe(true);
    expect(game.devCardsOf(0).some((c) => c.id === card.id)).toBe(false);
    expect(game.knightsPlayedOf(0)).toBe(1);
  });

  it('a Knight that names no victim when one is stealable keeps its card', () => {
    const game = setupGame('knight-no-victim');
    const card = buyCardOfType(game, 'knight', 'knight-no-victim');
    const withVictim = legalRobberTargets(game, 0).find((t) => t.victimSeat !== null);
    expect(withVictim).toBeDefined();
    const dispatch = dispatchPlayDevCard(game, 0, {
      card_id: card.id,
      robber_hex_id: withVictim?.hexId,
      victim_seat: null,
    }, false);
    expect(dispatch.ok).toBe(false);
    expect(game.devCardsOf(0).some((c) => c.id === card.id)).toBe(true);
  });

  it('a Road Building with a disconnected second road keeps its card', () => {
    const game = setupGame('road-building-card');
    const card = buyCardOfType(game, 'road-building', 'road-building-card');
    const before = game.devCardsOf(0).length;
    const first = connectedEdge(game, 0);
    const far = farEdge(game, 0);
    expect(first).toBeDefined();
    expect(far).toBeDefined();
    const dispatch = dispatchPlayDevCard(game, 0, {
      card_id: card.id,
      road_edges: [first as number, far as number],
    }, false);
    expect(dispatch.ok).toBe(false);
    expect(game.devCardsOf(0).length).toBe(before);
    expect(game.devCardsOf(0).some((c) => c.id === card.id)).toBe(true);
  });

  it('Year of Plenty with the wrong number of resources keeps its card', () => {
    const game = setupGame('plenty-bad-args');
    const card = buyCardOfType(game, 'year-of-plenty', 'plenty-bad-args');
    const dispatch = dispatchPlayDevCard(game, 0, { card_id: card.id, resources: ['wood'] }, false);
    expect(dispatch.ok).toBe(false);
    if (dispatch.ok) throw new Error('expected dispatch to fail');
    expect(dispatch.code).toBe('bad_args');
    expect(game.devCardsOf(0).some((c) => c.id === card.id)).toBe(true);
    const good = dispatchPlayDevCard(game, 0, { card_id: card.id, resources: ['wood', 'wheat'] }, false);
    expect(good.ok).toBe(true);
  });

  it('Monopoly with no resource keeps its card, and a valid one takes all of it', () => {
    const game = setupGame('monopoly-card');
    const card = buyCardOfType(game, 'monopoly', 'monopoly-card');
    const bad = dispatchPlayDevCard(game, 0, { card_id: card.id }, false);
    expect(bad.ok).toBe(false);
    if (bad.ok) throw new Error('expected dispatch to fail');
    expect(bad.code).toBe('bad_args');
    expect(game.devCardsOf(0).some((c) => c.id === card.id)).toBe(true);
    const before = game.handOf(0).brick + game.handOf(1).brick + game.handOf(2).brick;
    const good = dispatchPlayDevCard(game, 0, { card_id: card.id, resource: 'brick' }, false);
    expect(good.ok).toBe(true);
    expect(game.handOf(1).brick).toBe(0);
    expect(game.handOf(2).brick).toBe(0);
    expect(game.handOf(0).brick).toBe(before);
  });

  it('a card bought this turn cannot be played', () => {
    const game = setupGame('card-fresh');
    advanceToTradeBuild(game);
    grantAll(game, 0, 5);
    const card = game.buyDevCard(0);
    if (card.type === 'victory-point') {
      // VP cards are never played; the check below still applies to
      // any other card bought this turn.
      const next = game.buyDevCard(0);
      expect(validateDevPlay(game, 0, next.id, {}, false).ok).toBe(false);
      return;
    }
    const check = validateDevPlay(game, 0, card.id, {}, false);
    expect(check.ok).toBe(false);
    expect(check.error).toContain('turn it was bought');
  });

  it('a second dev card in the same turn is rejected before the engine sees it', () => {
    const game = setupGame('card-one-per-turn');
    const knight = buyCardOfType(game, 'knight', 'card-one-per-turn');
    // Hold a second aged non-VP card, so the per-turn flag is the only
    // reason the second play fails.
    let second: { id: number; type: string } | null = null;
    ensureTradeBuild(game);
    for (let i = 0; i < 25 && !second; i++) {
      grantAll(game, 0, 5);
      const card = game.buyDevCard(0);
      if (card.type !== 'victory-point') second = card;
    }
    expect(second).not.toBeNull();
    game.endTurn();
    advanceTurns(game, 2);
    advanceToTradeBuild(game);
    const targets = legalRobberTargets(game, 0);
    const first = dispatchPlayDevCard(game, 0, {
      card_id: knight.id,
      robber_hex_id: targets[0]?.hexId,
      victim_seat: targets[0]?.victimSeat,
    }, false);
    expect(first.ok).toBe(true);
    const check = validateDevPlay(game, 0, (second as { id: number }).id, {}, true);
    expect(check.ok).toBe(false);
    expect(check.error).toContain('Only one dev card');
  });

  it('playableDevCards lists only cards bought on an earlier turn', () => {
    const game = setupGame('playable-list');
    advanceToTradeBuild(game);
    grantAll(game, 0, 5);
    const fresh = game.buyDevCard(0);
    const listed = playableDevCards(game, 0, false);
    expect(listed.some((c) => c.cardId === fresh.id)).toBe(false);
    const aged = buyCardOfType(game, 'knight', 'playable-list-aged');
    const listedAfter = playableDevCards(game, 0, false);
    expect(listedAfter.some((c) => c.cardId === aged.id && c.type === 'knight')).toBe(true);
  });

  it('dispatchMoveRobber validates before the engine moves anything', () => {
    const game = setupGame('dispatch-robber');
    const before = game.getRobberHexId();
    const bad = dispatchMoveRobber(game, 0, { hex_id: before, victim_seat: null });
    expect(bad.ok).toBe(false);
    expect(game.getRobberHexId()).toBe(before);
  });
});

describe('offer shape validation', () => {
  it('rejects gift and empty offers, accepts a real one', () => {
    expect(validateOfferShape({ wood: 1 }, {}).ok).toBe(false);
    expect(validateOfferShape({}, { wheat: 1 }).ok).toBe(false);
    expect(validateOfferShape({}, {}).ok).toBe(false);
    expect(validateOfferShape({ wood: -1 }, { wheat: 1 }).ok).toBe(false);
    const good = validateOfferShape({ wood: 1 }, { wheat: 1 });
    expect(good.ok).toBe(true);
  });

  it('hand shape validation rejects unknown resources and fractions', () => {
    expect(isValidHandShape({ wood: 1 })).toBe(true);
    expect(isValidHandShape({ gold: 1 })).toBe(false);
    expect(isValidHandShape({ wood: 1.5 })).toBe(false);
    expect(isValidHandShape({ wood: -1 })).toBe(false);
  });
});
