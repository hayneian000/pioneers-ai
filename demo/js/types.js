// Ported from hayneian000/pioneers-ai (src/engine/types.ts), types stripped for the browser demo. Rules unchanged.
// Shared types for the Pioneers engine (Experiment 003).
// No agent code, no provider code, no network in this module.
export const RESOURCES = ['wood', 'brick', 'sheep', 'wheat', 'ore'];
export const TERRAIN_RESOURCE = {
    forest: 'wood',
    pasture: 'sheep',
    fields: 'wheat',
    hills: 'brick',
    mountains: 'ore',
    desert: null,
};
export function emptyHand() {
    return { wood: 0, brick: 0, sheep: 0, wheat: 0, ore: 0 };
}
export function handTotal(hand) {
    return RESOURCES.reduce((sum, r) => sum + hand[r], 0);
}
export function cloneHand(hand) {
    return { ...hand };
}
export const COSTS = {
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
