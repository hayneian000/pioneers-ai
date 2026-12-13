// Ported from hayneian000/pioneers-ai (src/engine/rng.ts), types stripped for the browser demo. Rules unchanged.
// Seeded RNG for Pioneers. One stream per game, created at construction.
// Board shuffle, deck shuffle, dice, and random steals all draw from the
// same stream in a fixed order, so the same seed plus the same action
// sequence reproduces the same game exactly.
//
// The stream state is a plain number field (getState/setState), so a
// game can be checkpointed and resumed mid-stream: the state after the
// board and deck draws is captured in the game snapshot, and restoring
// it reproduces the exact dice and steal sequence the uninterrupted
// game would have drawn. The sequence for a given seed is unchanged
// from the old closure version: the step below is the same mulberry32
// step, with the running value held on the instance instead of in a
// closure.
export function hashSeed(seed) {
    // FNV-1a 32-bit hash. Any string maps to a stable uint32.
    let h = 0x811c9dc5;
    for (let i = 0; i < seed.length; i++) {
        h ^= seed.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}
export function mulberry32(seed) {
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
    /** The mulberry32 running value. This is the whole stream state:
     *  one uint32, serializable as a plain number. */
    state;
    constructor(seed) {
        this.state = hashSeed(seed);
    }
    /** Current stream state, for checkpointing. */
    getState() {
        return this.state >>> 0;
    }
    /** Restore stream state captured by getState(). The next draw after
     *  a setState matches the next draw the original stream would have
     *  made at capture time. */
    setState(state) {
        this.state = state >>> 0;
    }
    // Float in [0, 1).
    float() {
        let a = this.state;
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        this.state = a;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    // Integer in [0, n).
    int(n) {
        if (n <= 0)
            throw new Error('RNG int() needs n > 0');
        return Math.floor(this.float() * n);
    }
    // Roll one six-sided die, 1 to 6.
    die() {
        return this.int(6) + 1;
    }
    // Fisher-Yates shuffle, in place, using this stream.
    shuffle(arr) {
        for (let i = arr.length - 1; i > 0; i--) {
            const j = this.int(i + 1);
            const tmp = arr[i];
            arr[i] = arr[j];
            arr[j] = tmp;
        }
        return arr;
    }
    // Pick one element at random from a non-empty array.
    pick(arr) {
        if (arr.length === 0)
            throw new Error('RNG pick() on empty array');
        return arr[this.int(arr.length)];
    }
}
