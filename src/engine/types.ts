// Shared types for the Pioneers engine (Experiment 003).
// No agent code, no provider code, no network in this module.

export type Resource = 'wood' | 'brick' | 'sheep' | 'wheat' | 'ore';

export const RESOURCES: Resource[] = ['wood', 'brick', 'sheep', 'wheat', 'ore'];

export type Terrain = 'forest' | 'pasture' | 'fields' | 'hills' | 'mountains' | 'desert';

export const TERRAIN_RESOURCE: Record<Terrain, Resource | null> = {
  forest: 'wood',
  pasture: 'sheep',
  fields: 'wheat',
  hills: 'brick',
  mountains: 'ore',
  desert: null,
};

export type DevCardType = 'knight' | 'victory-point' | 'road-building' | 'year-of-plenty' | 'monopoly';

export type PortKind = 'generic' | Resource;

export interface Hex {
  id: number;
  q: number;
  r: number;
  terrain: Terrain;
  number: number | null;
}

export interface Vertex {
  id: number;
  x: number;
  y: number;
  hexIds: number[];
  edgeIds: number[];
}

export interface Edge {
  id: number;
  a: number;
  b: number;
  hexIds: number[];
}

export interface Port {
  id: number;
  edgeId: number;
  vertexIds: [number, number];
  kind: PortKind;
}

export type Hand = Record<Resource, number>;

export function emptyHand(): Hand {
  return { wood: 0, brick: 0, sheep: 0, wheat: 0, ore: 0 };
}

export function handTotal(hand: Hand): number {
  return RESOURCES.reduce((sum, r) => sum + hand[r], 0);
}

export function cloneHand(hand: Hand): Hand {
  return { ...hand };
}

export interface DevCard {
  id: number;
  type: DevCardType;
  boughtTurn: number;
}

export interface PlayerState {
  seat: number;
  hand: Hand;
  settlements: number[];
  cities: number[];
  roads: number[];
  devCards: DevCard[];
  knightsPlayed: number;
  devCardPlayedThisTurn: boolean;
}

export type TurnStage = 'roll' | 'discard' | 'robber' | 'trade-build';

export type GamePhase = 'setup' | 'playing' | 'over';

export type WinReason = 'vp' | 'fuse' | null;

export interface VpTraceEntry {
  turn: number;
  seat: number;
  vp: number;
  publicVp: number;
  reason: string;
}

export type GameEventType =
  | 'setup-place'
  | 'setup-resources'
  | 'dice'
  | 'production'
  | 'discard'
  | 'robber-move'
  | 'robber-steal'
  | 'trade-player'
  | 'trade-bank'
  | 'build-road'
  | 'build-settlement'
  | 'build-city'
  | 'buy-dev-card'
  | 'play-dev-card'
  | 'longest-road'
  | 'largest-army'
  | 'end-turn'
  | 'win'
  | 'fuse-win';

export interface GameEvent {
  turn: number;
  type: GameEventType;
  seat: number | null;
  detail: Record<string, unknown>;
}

export interface SeatView {
  gameId: string;
  seed: string;
  experimentSlug: 'pioneers';
  phase: GamePhase;
  turnStage: TurnStage | null;
  currentPlayer: number;
  turnNumber: number;
  mySeat: number;
  myHand: Hand;
  myDevCards: DevCard[];
  myVp: number;
  otherHandCounts: number[];
  publicVp: number[];
  board: Hex[];
  robberHexId: number;
  ports: Port[];
  settlements: Record<number, number[]>;
  cities: Record<number, number[]>;
  roads: Record<number, number[]>;
  longestRoadHolder: number | null;
  longestRoadLength: number;
  largestArmyHolder: number | null;
  knightsPlayed: number[];
  devCardCounts: number[];
  winner: number | null;
  winReason: WinReason;
}

export interface GameRecord {
  experimentSlug: 'pioneers';
  gameId: string;
  seed: string;
  board: Hex[];
  ports: Port[];
  vertices: Vertex[];
  edges: Edge[];
  seats: PlayerState[];
  robberHexId: number;
  phase: GamePhase;
  turnNumber: number;
  currentPlayer: number;
  longestRoadHolder: number | null;
  largestArmyHolder: number | null;
  events: GameEvent[];
  vpTrace: VpTraceEntry[];
  winner: number | null;
  winReason: WinReason;
  fuse: boolean;
  // Cost fields are placeholders in Phase 1: no provider calls exist yet.
  cost: { callsPerSeat: number[]; costUsdPerSeat: number[] };
}

export const COSTS: Record<'road' | 'settlement' | 'city' | 'dev-card', Hand> = {
  road: { wood: 1, brick: 1, sheep: 0, wheat: 0, ore: 0 },
  settlement: { wood: 1, brick: 1, sheep: 1, wheat: 1, ore: 0 },
  city: { wood: 0, brick: 0, sheep: 0, wheat: 2, ore: 3 },
  'dev-card': { wood: 0, brick: 0, sheep: 1, wheat: 1, ore: 1 },
};

export const WIN_VP = 10;
export const LONGEST_ROAD_MIN = 5;
export const LONGEST_ROAD_VP = 2;
export const LARGEST_ARMY_MIN = 3;
export const LARGEST_ARMY_VP = 2;
export const DEFAULT_MAX_TURNS = 150;
export const SEAT_COUNT = 3;
