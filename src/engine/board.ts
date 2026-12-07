// Board generation and geometry for Pioneers.
// The board is 19 hexes in axial coords, radius 2. The vertex and edge
// graph (54 vertices, 72 edges) is derived from hex adjacency through
// shared 2D corner positions, not hardcoded guesses. The corner dedup
// rounds coordinates to 1e-6 with Math.round, which normalises -0 to 0:
// a toFixed(6) key splits -0.000000 from 0.000000 and produced 56
// vertices in the first prototype. Rounding fixed it to 54.

import { SeededRng } from './rng.js';
import type { Edge, Hex, Port, PortKind, Terrain, Vertex } from './types.js';

export const HEX_COORDS: { q: number; r: number }[] = (() => {
  const coords: { q: number; r: number }[] = [];
  for (let r = -2; r <= 2; r++) {
    for (let q = -2; q <= 2; q++) {
      const s = -q - r;
      if (Math.max(Math.abs(q), Math.abs(r), Math.abs(s)) <= 2) {
        coords.push({ q, r });
      }
    }
  }
  return coords;
})();

export const TERRAIN_COUNTS: { terrain: Terrain; count: number }[] = [
  { terrain: 'forest', count: 4 },
  { terrain: 'pasture', count: 4 },
  { terrain: 'fields', count: 4 },
  { terrain: 'hills', count: 3 },
  { terrain: 'mountains', count: 3 },
  { terrain: 'desert', count: 1 },
];

export const NUMBER_TOKENS: number[] = [2, 3, 3, 4, 4, 5, 5, 6, 6, 8, 8, 9, 9, 10, 10, 11, 11, 12];

// Fixed board for tests and debugging: terrains and numbers in hex order,
// desert on the centre hex. Live games use the seeded random board.
const FIXED_TERRAINS: Terrain[] = [
  'mountains', 'pasture', 'forest',
  'fields', 'hills', 'pasture', 'forest',
  'fields', 'hills', 'desert', 'mountains', 'fields',
  'forest', 'pasture', 'hills', 'fields',
  'pasture', 'forest', 'mountains',
];
const FIXED_NUMBERS: number[] = [5, 2, 6, 3, 8, 10, 9, 12, 11, 4, 8, 10, 9, 4, 5, 6, 3, 11];

export function hexDistance(a: { q: number; r: number }, b: { q: number; r: number }): number {
  const dq = a.q - b.q;
  const dr = a.r - b.r;
  const ds = -a.q - a.r - (-b.q - b.r);
  return (Math.abs(dq) + Math.abs(dr) + Math.abs(ds)) / 2;
}

export function areHexesAdjacent(a: Hex, b: Hex): boolean {
  return hexDistance(a, b) === 1;
}

function hexCenter(q: number, r: number): [number, number] {
  return [Math.sqrt(3) * (q + r / 2), 1.5 * r];
}

function hexCorner(cx: number, cy: number, i: number): [number, number] {
  // Pointy-top hex: corners at -30, 30, 90, 150, 210, 270 degrees.
  const angle = (Math.PI / 180) * (60 * i - 30);
  return [cx + Math.cos(angle), cy + Math.sin(angle)];
}

function cornerKey(x: number, y: number): string {
  return `${Math.round(x * 1e6)},${Math.round(y * 1e6)}`;
}

export interface BoardGraph {
  hexes: Hex[];
  vertices: Vertex[];
  edges: Edge[];
  ports: Port[];
}

function buildGraph(hexes: Hex[]): Omit<BoardGraph, 'ports'> {
  const vertexMap = new Map<string, number>();
  const vertices: Vertex[] = [];
  const vertexHexes = new Map<number, number[]>();

  for (const hex of hexes) {
    const [cx, cy] = hexCenter(hex.q, hex.r);
    for (let i = 0; i < 6; i++) {
      const [x, y] = hexCorner(cx, cy, i);
      const key = cornerKey(x, y);
      let id = vertexMap.get(key);
      if (id === undefined) {
        id = vertices.length;
        vertexMap.set(key, id);
        vertices.push({ id, x, y, hexIds: [], edgeIds: [] });
        vertexHexes.set(id, []);
      }
      const list = vertexHexes.get(id) as number[];
      if (!list.includes(hex.id)) list.push(hex.id);
    }
  }
  for (const v of vertices) {
    v.hexIds = vertexHexes.get(v.id) as number[];
  }

  const edgeMap = new Map<string, number>();
  const edges: Edge[] = [];
  const edgeHexes = new Map<number, number[]>();
  for (const hex of hexes) {
    const [cx, cy] = hexCenter(hex.q, hex.r);
    for (let i = 0; i < 6; i++) {
      const a = hexCorner(cx, cy, i);
      const b = hexCorner(cx, cy, (i + 1) % 6);
      const ia = vertexMap.get(cornerKey(a[0], a[1])) as number;
      const ib = vertexMap.get(cornerKey(b[0], b[1])) as number;
      const key = `${Math.min(ia, ib)}-${Math.max(ia, ib)}`;
      let id = edgeMap.get(key);
      if (id === undefined) {
        id = edges.length;
        edgeMap.set(key, id);
        edges.push({ id, a: Math.min(ia, ib), b: Math.max(ia, ib), hexIds: [] });
        edgeHexes.set(id, []);
      }
      const list = edgeHexes.get(id) as number[];
      if (!list.includes(hex.id)) list.push(hex.id);
    }
  }
  for (const e of edges) {
    e.hexIds = edgeHexes.get(e.id) as number[];
  }

  for (const e of edges) {
    vertices[e.a]?.edgeIds.push(e.id);
    vertices[e.b]?.edgeIds.push(e.id);
  }

  return { hexes, vertices, edges };
}

const PORT_KINDS: PortKind[] = ['generic', 'wood', 'generic', 'brick', 'generic', 'sheep', 'generic', 'wheat', 'ore'];
// Indices into the coastal-edge ring, sorted by angle around the centre.
// 30 coastal edges, 9 ports, spaced 3 to 4 edges apart around the board.
const PORT_EDGE_INDICES = [0, 3, 7, 10, 14, 17, 20, 24, 27];

function buildPorts(edges: Edge[], vertices: Vertex[]): Port[] {
  const coastal = edges.filter((e) => e.hexIds.length === 1);
  const withAngle = coastal.map((e) => {
    const va = vertices[e.a] as Vertex;
    const vb = vertices[e.b] as Vertex;
    const mx = (va.x + vb.x) / 2;
    const my = (va.y + vb.y) / 2;
    return { edge: e, angle: Math.atan2(my, mx) };
  });
  withAngle.sort((p, q) => p.angle - q.angle);
  return PORT_EDGE_INDICES.map((idx, i) => {
    const entry = withAngle[idx] as { edge: Edge; angle: number };
    return {
      id: i,
      edgeId: entry.edge.id,
      vertexIds: [entry.edge.a, entry.edge.b] as [number, number],
      kind: PORT_KINDS[i] as PortKind,
    };
  });
}

function numbersAreValid(hexes: Hex[]): boolean {
  for (let i = 0; i < hexes.length; i++) {
    for (let j = i + 1; j < hexes.length; j++) {
      const a = hexes[i] as Hex;
      const b = hexes[j] as Hex;
      if (a.number !== null && b.number !== null && (a.number === 6 || a.number === 8) && (b.number === 6 || b.number === 8)) {
        if (areHexesAdjacent(a, b)) return false;
      }
    }
  }
  return true;
}

export function generateBoard(rng: SeededRng, fixed = false): BoardGraph {
  const terrains: Terrain[] = [];
  for (const entry of TERRAIN_COUNTS) {
    for (let i = 0; i < entry.count; i++) terrains.push(entry.terrain);
  }

  let hexes: Hex[];
  if (fixed) {
    hexes = HEX_COORDS.map((c, i) => ({
      id: i,
      q: c.q,
      r: c.r,
      terrain: FIXED_TERRAINS[i] as Terrain,
      number: null as number | null,
    }));
    const numbers = [...FIXED_NUMBERS];
    for (const hex of hexes) {
      if (hex.terrain !== 'desert') hex.number = numbers.shift() as number;
    }
    if (!numbersAreValid(hexes)) throw new Error('Fixed board violates the 6/8 rule');
  } else {
    rng.shuffle(terrains);
    hexes = HEX_COORDS.map((c, i) => ({
      id: i,
      q: c.q,
      r: c.r,
      terrain: terrains[i] as Terrain,
      number: null as number | null,
    }));
    // Reshuffle numbers deterministically until no 6 and 8 are adjacent.
    for (let attempt = 0; attempt < 500; attempt++) {
      const numbers = [...NUMBER_TOKENS];
      rng.shuffle(numbers);
      for (const hex of hexes) {
        hex.number = hex.terrain === 'desert' ? null : (numbers.shift() as number);
      }
      if (numbersAreValid(hexes)) break;
      if (attempt === 499) throw new Error('Could not place numbers without adjacent 6/8 after 500 attempts');
    }
  }

  const graph = buildGraph(hexes);
  const ports = buildPorts(graph.edges, graph.vertices);
  return { ...graph, ports };
}

export function boardHash(graph: BoardGraph): string {
  return JSON.stringify({
    hexes: graph.hexes.map((h) => [h.q, h.r, h.terrain, h.number]),
    ports: graph.ports.map((p) => [p.edgeId, p.kind]),
  });
}

// Longest continuous road for one player, in road segments.
// Opponent settlements and cities break continuity: a path may end at
// such a vertex but may not pass through it. Own settlements and cities
// do not break a road. Paths never reuse an edge or a vertex.
export function longestRoadLength(
  roadEdgeIds: readonly number[],
  edges: Edge[],
  blockerVertexIds: ReadonlySet<number>,
): number {
  if (roadEdgeIds.length === 0) return 0;
  const roadSet = new Set(roadEdgeIds);
  const adjacency = new Map<number, { to: number; edgeId: number }[]>();
  for (const edgeId of roadSet) {
    const edge = edges[edgeId] as Edge;
    const add = (from: number, to: number) => {
      const list = adjacency.get(from) ?? [];
      list.push({ to, edgeId });
      adjacency.set(from, list);
    };
    add(edge.a, edge.b);
    add(edge.b, edge.a);
  }

  let best = 0;
  const dfs = (v: number, visitedEdges: Set<number>, visitedVertices: Set<number>, length: number): void => {
    if (length > best) best = length;
    if (blockerVertexIds.has(v)) return;
    for (const step of adjacency.get(v) ?? []) {
      if (visitedEdges.has(step.edgeId)) continue;
      if (visitedVertices.has(step.to)) continue;
      const nextEdges = new Set(visitedEdges);
      nextEdges.add(step.edgeId);
      const nextVertices = new Set(visitedVertices);
      nextVertices.add(step.to);
      if (blockerVertexIds.has(step.to)) {
        if (length + 1 > best) best = length + 1;
      } else {
        dfs(step.to, nextEdges, nextVertices, length + 1);
      }
    }
  };

  for (const start of adjacency.keys()) {
    dfs(start, new Set(), new Set([start]), 0);
  }
  return best;
}
