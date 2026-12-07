// Seeded RNG for Pioneers. One stream per game, created at construction.
// Board shuffle, deck shuffle, dice, and random steals all draw from the
// same stream in a fixed order, so the same seed plus the same action
// sequence reproduces the same game exactly.

export function hashSeed(seed: string): number {
  // FNV-1a 32-bit hash. Any string maps to a stable uint32.
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class SeededRng {
  private next: () => number;

  constructor(seed: string) {
    this.next = mulberry32(hashSeed(seed));
  }

  // Float in [0, 1).
  float(): number {
    return this.next();
  }

  // Integer in [0, n).
  int(n: number): number {
    if (n <= 0) throw new Error('RNG int() needs n > 0');
    return Math.floor(this.next() * n);
  }

  // Roll one six-sided die, 1 to 6.
  die(): number {
    return this.int(6) + 1;
  }

  // Fisher-Yates shuffle, in place, using this stream.
  shuffle<T>(arr: T[]): T[] {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      const tmp = arr[i] as T;
      arr[i] = arr[j] as T;
      arr[j] = tmp;
    }
    return arr;
  }

  // Pick one element at random from a non-empty array.
  pick<T>(arr: readonly T[]): T {
    if (arr.length === 0) throw new Error('RNG pick() on empty array');
    return arr[this.int(arr.length)] as T;
  }
}
