// Legal-action helpers for the Phase 2 driver.
//
// These are pure reads over the engine's public API (seatView, handOf,
// settlementsOf, roadsOf, portRate, board graph). They exist for two
// reasons:
//
// 1. Prompts need a short list of legal options so a model (and the mock
//    provider, which parses the prompt) can pick a valid action instead
//    of guessing ids.
// 2. Dev-card and robber targets must be validated BEFORE playDevCard
//    is called. Phase 1 removes the card before its effect runs, so a
//    failed Knight or Road Building still consumes the card. Nothing in
//    the driver calls playDevCard without passing validateDevPlay first.
//
// No rule is reimplemented here that the engine does not already enforce:
// every helper mirrors an engine check, and the engine remains the final
// authority. A helper saying "legal" and the engine disagreeing is a bug
// to report, not something to work around by catching the throw.

import type { PioneersGame } from '../engine/game.js';
import type { DevCardType, Hand, Resource } from '../engine/types.js';
import { COSTS, RESOURCES, TERRAIN_RESOURCE, emptyHand } from '../engine/types.js';

export interface SetupPlacement {
  vertexId: number;
  roadEdgeId: number;
  /** Resources the second settlement would collect (empty on the first). */
  resources: Resource[];
  /** Adjacent resource hexes, for scoring and for the prompt. */
  hexes: Array<{ resource: Resource; number: number | null }>;
  /** Production score: distinct resources matter most (a settlement
   *  that only ever produces sheep can never build a road), then dice
   *  pips. Higher is better. */
  score: number;
}

export interface BuildOption {
  kind: 'road' | 'settlement' | 'city' | 'buy-dev';
  edgeId?: number;
  vertexId?: number;
}

export interface BankTradeOption {
  giveResource: Resource;
  receiveResource: Resource;
  rate: number;
}

export interface RobberTarget {
  hexId: number;
  victimSeat: number | null;
}

export interface PlayableDevCard {
  cardId: number;
  type: DevCardType;
  /** Knight only: the robber hex and victim to use. */
  robberHexId?: number;
  victimSeat?: number | null;
  /** Road Building only: the two free road edges to place. */
  roadEdges?: [number, number];
  /** Year of Plenty only: the two resources to take. */
  resources?: [Resource, Resource];
  /** Monopoly only: the resource to take from everyone else. */
  resource?: Resource;
}

/** A validation failure. `code` is 'bad_args' for malformed tool
 *  arguments and 'engine' for a target the engine would reject. */
export interface ValidationFailure {
  ok: false;
  code: 'bad_args' | 'engine';
  error: string;
}

export type ValidationResult = { ok: true } | ValidationFailure;

function fail(code: 'bad_args' | 'engine', error: string): ValidationFailure {
  return { ok: false, code, error };
}

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

export function isValidHandShape(v: unknown): v is Partial<Hand> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  for (const [key, value] of Object.entries(v as Record<string, unknown>)) {
    if (!RESOURCES.includes(key as Resource)) return false;
    if (!isInt(value) || (value as number) < 0) return false;
  }
  return true;
}

export function handTotalOf(hand: Partial<Hand>): number {
  return RESOURCES.reduce((sum, r) => sum + (hand[r] ?? 0), 0);
}

function occupiedVertices(game: PioneersGame): Map<number, number> {
  const out = new Map<number, number>();
  for (let seat = 0; seat < 3; seat++) {
    for (const v of game.settlementsOf(seat)) out.set(v, seat);
    for (const v of game.citiesOf(seat)) out.set(v, seat);
  }
  return out;
}

function occupiedEdges(game: PioneersGame): Set<number> {
  const out = new Set<number>();
  for (let seat = 0; seat < 3; seat++) {
    for (const e of game.roadsOf(seat)) out.add(e);
  }
  return out;
}

function vertexHasResourceHex(game: PioneersGame, vertexId: number): boolean {
  const vertex = game.board.vertices[vertexId];
  if (!vertex) return false;
  return vertex.hexIds.some((h) => TERRAIN_RESOURCE[game.board.hexes[h]?.terrain ?? 'desert'] !== null);
}

function distanceRuleOk(game: PioneersGame, vertexId: number, occupied: Map<number, number>): boolean {
  const vertex = game.board.vertices[vertexId];
  if (!vertex) return false;
  for (const edgeId of vertex.edgeIds) {
    const edge = game.board.edges[edgeId];
    if (!edge) continue;
    const neighbor = edge.a === vertexId ? edge.b : edge.a;
    if (occupied.has(neighbor)) return false;
  }
  return true;
}

/** Dice pips for a number token: 6 and 8 are the most likely rolls. */
function pipValue(n: number | null): number {
  switch (n) {
    case 6:
    case 8:
      return 5;
    case 5:
    case 9:
      return 4;
    case 4:
    case 10:
      return 3;
    case 3:
    case 11:
      return 2;
    case 2:
    case 12:
      return 1;
    default:
      return 0;
  }
}

/** Every legal setup placement for this seat right now: an unoccupied
 *  vertex that passes the distance rule and touches a resource hex,
 *  paired with each unoccupied edge touching it. Ordered best-first by
 *  production score (distinct resources, then dice pips), then by
 *  vertex id, then edge id, so the first entry is both the mock's pick
 *  and the deterministic fallback.
 *
 *  Best-first matters: the first-legal placement in vertex order
 *  clusters every settlement in one board corner, and on some seeds
 *  that corner is all sheep and wheat, so no seat ever sees brick or
 *  ore and nothing is ever buildable. Scoring by distinct resources
 *  first spreads settlements across the board's economy. */
export function legalSetupPlacements(game: PioneersGame, seat: number): SetupPlacement[] {
  const occupied = occupiedVertices(game);
  const edgesTaken = occupiedEdges(game);
  const isSecond = game.settlementsOf(seat).length === 1;
  const out: SetupPlacement[] = [];
  for (const vertex of game.board.vertices) {
    if (occupied.has(vertex.id)) continue;
    if (!distanceRuleOk(game, vertex.id, occupied)) continue;
    if (!vertexHasResourceHex(game, vertex.id)) continue;
    const hexes: Array<{ resource: Resource; number: number | null }> = [];
    for (const hexId of vertex.hexIds) {
      const hex = game.board.hexes[hexId];
      if (!hex) continue;
      const resource = TERRAIN_RESOURCE[hex.terrain];
      if (resource) hexes.push({ resource, number: hex.number });
    }
    const distinct = new Set(hexes.map((h) => h.resource)).size;
    const score = distinct * 10 + hexes.reduce((sum, h) => sum + pipValue(h.number), 0);
    for (const edgeId of vertex.edgeIds) {
      if (edgesTaken.has(edgeId)) continue;
      const resources: Resource[] = [];
      if (isSecond) {
        for (const hexId of vertex.hexIds) {
          const resource = TERRAIN_RESOURCE[game.board.hexes[hexId]?.terrain ?? 'desert'];
          if (resource) resources.push(resource);
        }
      }
      out.push({ vertexId: vertex.id, roadEdgeId: edgeId, resources, hexes, score });
    }
  }
  out.sort((a, b) => b.score - a.score || a.vertexId - b.vertexId || a.roadEdgeId - b.roadEdgeId);
  return out;
}

function edgeTouchesSeat(game: PioneersGame, seat: number, edgeId: number, extraRoads: number[] = []): boolean {
  const edge = game.board.edges[edgeId];
  if (!edge) return false;
  const settlements = game.settlementsOf(seat);
  const cities = game.citiesOf(seat);
  if (settlements.includes(edge.a) || settlements.includes(edge.b)) return true;
  if (cities.includes(edge.a) || cities.includes(edge.b)) return true;
  const roads = [...game.roadsOf(seat), ...extraRoads];
  return roads.some((e) => {
    const other = game.board.edges[e];
    if (!other) return false;
    return other.a === edge.a || other.b === edge.a || other.a === edge.b || other.b === edge.b;
  });
}

/** Every legal build for this seat right now that it can afford, in
 *  mock priority order (city, settlement, road, buy-dev). The driver
 *  lists these in the build prompt; the mock picks the first. */
export function legalBuilds(game: PioneersGame, seat: number): BuildOption[] {
  const out: BuildOption[] = [];
  const occupied = occupiedVertices(game);
  const edgesTaken = occupiedEdges(game);
  if (game.canAfford(seat, COSTS.city)) {
    for (const vertexId of game.settlementsOf(seat)) {
      out.push({ kind: 'city', vertexId });
    }
  }
  if (game.canAfford(seat, COSTS.settlement)) {
    const myRoads = new Set(game.roadsOf(seat));
    for (const vertex of game.board.vertices) {
      if (occupied.has(vertex.id)) continue;
      if (!distanceRuleOk(game, vertex.id, occupied)) continue;
      if (!vertex.edgeIds.some((e) => myRoads.has(e))) continue;
      out.push({ kind: 'settlement', vertexId: vertex.id });
    }
  }
  if (game.canAfford(seat, COSTS.road)) {
    for (const edge of game.board.edges) {
      if (edgesTaken.has(edge.id)) continue;
      if (!edgeTouchesSeat(game, seat, edge.id)) continue;
      out.push({ kind: 'road', edgeId: edge.id });
    }
  }
  if (game.canAfford(seat, COSTS['dev-card']) && game.getDevDeckRemaining() > 0) {
    out.push({ kind: 'buy-dev' });
  }
  return out;
}

/** Every bank/port trade this seat can afford right now: each resource
 *  it holds at least the port rate of, against each different resource.
 *  Rate comes from the engine (2:1 at a matching resource port, 3:1 at
 *  a generic port, 4:1 with the bank). */
export function legalBankTrades(game: PioneersGame, seat: number): BankTradeOption[] {
  const hand = game.handOf(seat);
  const out: BankTradeOption[] = [];
  for (const give of RESOURCES) {
    const rate = game.portRate(seat, give);
    if (hand[give] < rate) continue;
    for (const receive of RESOURCES) {
      if (receive === give) continue;
      out.push({ giveResource: give, receiveResource: receive, rate });
    }
  }
  return out;
}

/** Seats with a settlement or city adjacent to this hex that hold at
 *  least one card, excluding `seat`. These are the only legal victims
 *  for a robber move to this hex. */
export function stealableVictims(game: PioneersGame, seat: number, hexId: number): number[] {
  const victims = new Set<number>();
  for (const vertex of game.board.vertices) {
    if (!vertex.hexIds.includes(hexId)) continue;
    for (let other = 0; other < 3; other++) {
      if (other === seat) continue;
      if (game.settlementsOf(other).includes(vertex.id) || game.citiesOf(other).includes(vertex.id)) {
        if (game.handCount(other) > 0) victims.add(other);
      }
    }
  }
  return [...victims].sort();
}

/** Every legal robber target: any hex except the current one, each with
 *  its first stealable victim (or null when no one is stealable there).
 *  Ordered by hex id, so the first entry is the deterministic fallback.
 *  Mirrors the engine: a victim must be named when one is stealable. */
export function legalRobberTargets(game: PioneersGame, seat: number): RobberTarget[] {
  const out: RobberTarget[] = [];
  for (const hex of game.board.hexes) {
    if (hex.id === game.getRobberHexId()) continue;
    const victims = stealableVictims(game, seat, hex.id);
    out.push({ hexId: hex.id, victimSeat: victims[0] ?? null });
  }
  return out;
}

/** Validate a robber move before it is executed, mirroring the engine:
 *  the hex must exist and differ from the current robber hex, and a
 *  victim must be named exactly when one is stealable. */
export function validateRobberTarget(
  game: PioneersGame,
  seat: number,
  hexId: unknown,
  victimSeat: unknown,
): ValidationResult {
  if (!isInt(hexId)) return fail('bad_args', 'move_robber.hex_id must be an integer hex id');
  const hex = game.board.hexes[hexId];
  if (!hex) return fail('bad_args', `Unknown hex ${hexId}`);
  if (hexId === game.getRobberHexId()) return fail('engine', 'Robber must move to a different hex');
  const stealable = stealableVictims(game, seat, hexId);
  if (victimSeat === null || victimSeat === undefined) {
    if (stealable.length > 0) {
      return fail('engine', `A victim with cards is adjacent to hex ${hexId}, a victim must be chosen`);
    }
    return { ok: true };
  }
  if (!isInt(victimSeat)) return fail('bad_args', 'move_robber.victim_seat must be an integer seat id or null');
  if (victimSeat === seat) return fail('engine', 'Cannot steal from yourself');
  if (!stealable.includes(victimSeat)) {
    return fail('engine', `Seat ${victimSeat} has no settlement or city adjacent to hex ${hexId}, or holds no cards`);
  }
  return { ok: true };
}

/** Validate both Road Building edges before either is placed, mirroring
 *  the engine's placeFreeRoads: each edge must exist, be unoccupied, be
 *  distinct, and be connected to the seat's settlements, cities, or
 *  roads, including via the first road just placed. */
export function validateRoadBuilding(
  game: PioneersGame,
  seat: number,
  roadEdges: unknown,
): ValidationResult {
  if (!Array.isArray(roadEdges) || roadEdges.length !== 2) {
    return fail('bad_args', 'Road Building needs exactly 2 road edges');
  }
  const [first, second] = roadEdges as unknown[];
  if (!isInt(first) || !isInt(second)) return fail('bad_args', 'Road Building edges must be integer edge ids');
  if (first === second) return fail('bad_args', 'Road Building edges must be two different edges');
  const taken = occupiedEdges(game);
  const placed = [...game.roadsOf(seat)];
  for (const edgeId of [first, second]) {
    const edge = game.board.edges[edgeId];
    if (!edge) return fail('bad_args', `Unknown edge ${edgeId}`);
    if (taken.has(edgeId) || placed.includes(edgeId)) return fail('engine', `Edge ${edgeId} is occupied`);
    if (!edgeTouchesSeat(game, seat, edgeId, placed.filter((e) => e !== edgeId))) {
      // First road: connected to the seat's existing network. Second
      // road: connected including via the first road.
      const viaFirst = edgeId === second && edgeTouchesSeat(game, seat, edgeId, [first]);
      if (!viaFirst) return fail('engine', `Edge ${edgeId} is not connected to seat ${seat}`);
    }
    placed.push(edgeId);
  }
  return { ok: true };
}

/** The two resources a Year of Plenty would take: any two resources,
 *  duplicates allowed. */
export function validateYearOfPlenty(resources: unknown): ValidationResult {
  if (!Array.isArray(resources) || resources.length !== 2) {
    return fail('bad_args', 'Year of Plenty needs exactly 2 resources');
  }
  for (const r of resources) {
    if (!RESOURCES.includes(r as Resource)) return fail('bad_args', `Year of Plenty resource must be one of ${RESOURCES.join(', ')}`);
  }
  return { ok: true };
}

export function validateMonopoly(resource: unknown): ValidationResult {
  if (!RESOURCES.includes(resource as Resource)) {
    return fail('bad_args', `Monopoly resource must be one of ${RESOURCES.join(', ')}`);
  }
  return { ok: true };
}

export interface DevPlayValidation {
  ok: boolean;
  code?: 'bad_args' | 'engine';
  error?: string;
  /** The card, when the play is valid. */
  card?: { id: number; type: DevCardType };
}

/** Validate a dev-card play BEFORE calling playDevCard. Phase 1 removes
 *  the card before its effect runs, so a failed play still consumes it.
 *  This is the gate that stops that: a Knight with a bad robber target,
 *  a Road Building with a disconnected second road, or a Monopoly with
 *  no resource never reaches the engine, and the card stays in hand.
 *
 *  `devCardPlayedThisTurn` is tracked by the driver (the engine flag is
 *  private): pass true when the seat already played a card this turn. */
export function validateDevPlay(
  game: PioneersGame,
  seat: number,
  cardId: unknown,
  options: {
    robberHexId?: unknown;
    victimSeat?: unknown;
    roadEdges?: unknown;
    resources?: unknown;
    resource?: unknown;
  },
  devCardPlayedThisTurn: boolean,
): DevPlayValidation {
  if (!isInt(cardId)) return { ok: false, code: 'bad_args', error: 'play_dev_card.card_id must be an integer card id' };
  const card = game.devCardsOf(seat).find((c) => c.id === cardId);
  if (!card) return { ok: false, code: 'engine', error: `Seat ${seat} does not hold dev card ${cardId}` };
  if (card.type === 'victory-point') {
    return { ok: false, code: 'engine', error: 'Victory point cards are never played, they count on their own' };
  }
  if (card.boughtTurn === game.getTurnNumber()) {
    return { ok: false, code: 'engine', error: 'A dev card cannot be played on the turn it was bought' };
  }
  if (devCardPlayedThisTurn) {
    return { ok: false, code: 'engine', error: 'Only one dev card may be played per turn' };
  }
  if (card.type === 'knight') {
    if (options.robberHexId === undefined) {
      return { ok: false, code: 'bad_args', error: 'Playing a Knight needs a robber hex' };
    }
    const r = validateRobberTarget(game, seat, options.robberHexId, options.victimSeat ?? null);
    if (!r.ok) return { ok: false, code: r.code, error: r.error };
    return { ok: true, card };
  }
  if (card.type === 'road-building') {
    const r = validateRoadBuilding(game, seat, options.roadEdges);
    if (!r.ok) return { ok: false, code: r.code, error: r.error };
    return { ok: true, card };
  }
  if (card.type === 'year-of-plenty') {
    const r = validateYearOfPlenty(options.resources);
    if (!r.ok) return { ok: false, code: r.code, error: r.error };
    return { ok: true, card };
  }
  if (card.type === 'monopoly') {
    const r = validateMonopoly(options.resource);
    if (!r.ok) return { ok: false, code: r.code, error: r.error };
    return { ok: true, card };
  }
  return { ok: false, code: 'bad_args', error: `Unknown dev card type ${(card as { type: string }).type}` };
}

/** Dev cards this seat may play right now, each with the concrete
 *  targets the driver computed, so the prompt can list them and the
 *  mock can play one without guessing. A Knight with no stealable
 *  victim anywhere still lists its first legal hex (victim null).
 *  Cards bought this turn are never listed. */
export function playableDevCards(game: PioneersGame, seat: number, devCardPlayedThisTurn: boolean): PlayableDevCard[] {
  if (devCardPlayedThisTurn) return [];
  const turn = game.getTurnNumber();
  const out: PlayableDevCard[] = [];
  const hand = game.handOf(seat);
  for (const card of game.devCardsOf(seat)) {
    if (card.type === 'victory-point') continue;
    if (card.boughtTurn === turn) continue;
    if (card.type === 'knight') {
      const targets = legalRobberTargets(game, seat);
      const first = targets[0];
      if (!first) continue;
      out.push({ cardId: card.id, type: 'knight', robberHexId: first.hexId, victimSeat: first.victimSeat });
    } else if (card.type === 'road-building') {
      // First two legal free roads, the second connected via the first.
      const taken = occupiedEdges(game);
      const placed = [...game.roadsOf(seat)];
      const found: number[] = [];
      for (const edge of game.board.edges) {
        if (found.length === 2) break;
        if (taken.has(edge.id) || placed.includes(edge.id)) continue;
        if (!edgeTouchesSeat(game, seat, edge.id, found)) continue;
        found.push(edge.id);
      }
      if (found.length === 2) out.push({ cardId: card.id, type: 'road-building', roadEdges: [found[0] as number, found[1] as number] });
    } else if (card.type === 'year-of-plenty') {
      const scarce = [...RESOURCES].sort((a, b) => hand[a] - hand[b] || RESOURCES.indexOf(a) - RESOURCES.indexOf(b));
      out.push({ cardId: card.id, type: 'year-of-plenty', resources: [scarce[0] as Resource, scarce[1] as Resource] });
    } else if (card.type === 'monopoly') {
      // The resource this seat holds least of is the one it most wants
      // to take from everyone else. The mock cannot see other hands.
      const scarce = [...RESOURCES].sort((a, b) => hand[a] - hand[b] || RESOURCES.indexOf(a) - RESOURCES.indexOf(b));
      out.push({ cardId: card.id, type: 'monopoly', resource: scarce[0] as Resource });
    }
  }
  return out;
}

/** Trade ideas for the active seat: give 1 of a resource it holds at
 *  least 2 of, receive 1 of a resource it holds 0 of. The mock proposes
 *  the first; a real model may propose any of these or its own. */
export function tradeIdeas(game: PioneersGame, seat: number): Array<{ give: Resource; receive: Resource }> {
  const hand = game.handOf(seat);
  const surplus = RESOURCES.filter((r) => hand[r] >= 2);
  const wanted = RESOURCES.filter((r) => hand[r] === 0);
  const out: Array<{ give: Resource; receive: Resource }> = [];
  for (const give of surplus) {
    for (const receive of wanted) out.push({ give, receive });
  }
  return out;
}

/** An empty hand, for building trade argument objects. */
export function handWith(entries: Array<[Resource, number]>): Hand {
  const hand = emptyHand();
  for (const [r, n] of entries) hand[r] = n;
  return hand;
}
