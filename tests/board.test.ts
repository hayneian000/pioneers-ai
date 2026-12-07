// Board generation and geometry tests. No network, no LLM calls.
import { describe, expect, it } from 'vitest';
import { generateBoard, boardHash, longestRoadLength, HEX_COORDS } from '../src/engine/board.js';
import { SeededRng } from '../src/engine/rng.js';
import type { Terrain } from '../src/engine/types.js';

function boardFor(seed: string, fixed = false) {
  return generateBoard(new SeededRng(seed), fixed);
}

describe('board generation', () => {
  it('has 19 hexes with the right terrain counts', () => {
    const board = boardFor('test-seed-1');
    expect(board.hexes.length).toBe(19);
    const counts = new Map<Terrain, number>();
    for (const hex of board.hexes) counts.set(hex.terrain, (counts.get(hex.terrain) ?? 0) + 1);
    expect(counts.get('forest')).toBe(4);
    expect(counts.get('pasture')).toBe(4);
    expect(counts.get('fields')).toBe(4);
    expect(counts.get('hills')).toBe(3);
    expect(counts.get('mountains')).toBe(3);
    expect(counts.get('desert')).toBe(1);
  });

  it('has the right number tokens, none on the desert', () => {
    const board = boardFor('test-seed-2');
    const numbers = board.hexes.map((h) => h.number).filter((n): n is number => n !== null).sort((a, b) => a - b);
    expect(numbers).toEqual([2, 3, 3, 4, 4, 5, 5, 6, 6, 8, 8, 9, 9, 10, 10, 11, 11, 12]);
    const desert = board.hexes.find((h) => h.terrain === 'desert');
    expect(desert?.number).toBeNull();
  });

  it('never places 6 and 8 adjacent, across many seeds', () => {
    for (let i = 0; i < 50; i++) {
      const board = boardFor(`adjacency-seed-${i}`);
      const byId = new Map(board.hexes.map((h) => [h.id, h]));
      for (const hex of board.hexes) {
        if (hex.number !== 6 && hex.number !== 8) continue;
        for (const other of board.hexes) {
          if (other.id === hex.id) continue;
          const dq = hex.q - other.q;
          const dr = hex.r - other.r;
          const ds = -hex.q - hex.r - (-other.q - other.r);
          const dist = (Math.abs(dq) + Math.abs(dr) + Math.abs(ds)) / 2;
          if (dist === 1) {
            expect(other.number).not.toBe(6);
            expect(other.number).not.toBe(8);
          }
        }
        expect(byId.get(hex.id)?.number).toBe(hex.number);
      }
    }
  });

  it('is reproducible for the same seed', () => {
    const a = boardFor('repro-seed');
    const b = boardFor('repro-seed');
    expect(boardHash(a)).toBe(boardHash(b));
    expect(a).toEqual(b);
  });

  it('differs across seeds', () => {
    const hashes = new Set(['seed-a', 'seed-b', 'seed-c', 'seed-d', 'seed-e'].map((s) => boardHash(boardFor(s))));
    expect(hashes.size).toBeGreaterThan(1);
  });

  it('fixed board is deterministic and valid', () => {
    const a = boardFor('ignored', true);
    const b = boardFor('also-ignored', true);
    expect(boardHash(a)).toBe(boardHash(b));
    expect(a.hexes.length).toBe(19);
  });

  it('derives 54 vertices and 72 edges from hex adjacency', () => {
    const board = boardFor('graph-seed');
    expect(board.vertices.length).toBe(54);
    expect(board.edges.length).toBe(72);
    for (const v of board.vertices) {
      expect(v.hexIds.length).toBeGreaterThanOrEqual(1);
      expect(v.hexIds.length).toBeLessThanOrEqual(3);
      expect(v.edgeIds.length).toBeGreaterThanOrEqual(2);
      expect(v.edgeIds.length).toBeLessThanOrEqual(3);
    }
    for (const e of board.edges) {
      expect(e.hexIds.length).toBeGreaterThanOrEqual(1);
      expect(e.hexIds.length).toBeLessThanOrEqual(2);
    }
    // Hex coords cover the radius-2 board.
    expect(HEX_COORDS.length).toBe(19);
  });

  it('has 9 ports, 4 generic and one 2:1 per resource', () => {
    const board = boardFor('port-seed');
    expect(board.ports.length).toBe(9);
    const kinds = board.ports.map((p) => p.kind).sort();
    expect(kinds).toEqual(['brick', 'generic', 'generic', 'generic', 'generic', 'ore', 'sheep', 'wheat', 'wood']);
    const edgeIds = board.ports.map((p) => p.edgeId);
    expect(new Set(edgeIds).size).toBe(9);
    for (const port of board.ports) {
      const edge = board.edges[port.edgeId];
      expect(edge?.hexIds.length).toBe(1);
      expect([edge?.a, edge?.b].sort()).toEqual([...port.vertexIds].sort());
    }
  });
});

describe('longestRoadLength', () => {
  it('measures a straight chain of roads', () => {
    const board = boardFor('road-seed');
    // Depth-first search for a simple path of 6 edges from vertex 0.
    // A greedy walk dead-ends at 5, so backtracking is needed.
    const findPath = (start: number, length: number): number[] => {
      const dfs = (current: number, visited: Set<number>, path: number[]): number[] | null => {
        if (path.length === length) return [...path];
        const vertex = board.vertices[current] as { edgeIds: number[] };
        for (const edgeId of vertex.edgeIds) {
          if (path.includes(edgeId)) continue;
          const edge = board.edges[edgeId] as { a: number; b: number };
          const other = edge.a === current ? edge.b : edge.a;
          if (visited.has(other)) continue;
          const nextVisited = new Set(visited);
          nextVisited.add(other);
          const found = dfs(other, nextVisited, [...path, edgeId]);
          if (found) return found;
        }
        return null;
      };
      return dfs(start, new Set([start]), []) ?? [];
    };
    const path = findPath(0, 6);
    expect(path.length).toBe(6);
    expect(longestRoadLength(path, board.edges, new Set())).toBe(6);
  });

  it('is broken by an opponent settlement in the middle', () => {
    const board = boardFor('road-seed');
    const findPath = (start: number, length: number): { path: number[]; vertices: number[] } => {
      const dfs = (
        current: number,
        visited: Set<number>,
        path: number[],
      ): { path: number[]; vertices: number[] } | null => {
        if (path.length === length) return { path: [...path], vertices: [...visited] };
        const vertex = board.vertices[current] as { edgeIds: number[] };
        for (const edgeId of vertex.edgeIds) {
          if (path.includes(edgeId)) continue;
          const edge = board.edges[edgeId] as { a: number; b: number };
          const other = edge.a === current ? edge.b : edge.a;
          if (visited.has(other)) continue;
          const nextVisited = new Set(visited);
          nextVisited.add(other);
          const found = dfs(other, nextVisited, [...path, edgeId]);
          if (found) return found;
        }
        return null;
      };
      return dfs(0, new Set([0]), []) as { path: number[]; vertices: number[] };
    };
    const { path, vertices: pathVertices } = findPath(0, 6);
    expect(path.length).toBe(6);
    // Block the middle vertex of the chain.
    const middle = pathVertices[3] as number;
    expect(longestRoadLength(path, board.edges, new Set([middle]))).toBeLessThan(6);
    expect(longestRoadLength(path, board.edges, new Set([middle]))).toBe(3);
  });

  it('returns 0 with no roads', () => {
    const board = boardFor('road-seed');
    expect(longestRoadLength([], board.edges, new Set())).toBe(0);
  });
});
