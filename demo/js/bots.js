// Scripted bots for the Pioneers browser demo.
// Pure logic, no DOM: the page controller and scripts/sim-demo.mjs
// both drive these functions against the ported engine in ./game.js.
// Bots decide from public board state plus their own hand. The one
// exception is trade affordability, which the engine validates anyway:
// a bot only proposes a trade the other seat can actually pay, so the
// human never gets an offer they cannot accept.

import { PioneersGame, SETUP_ORDER } from './game.js';
import {
  legalSetupPlacements,
  legalBuilds,
  stealableVictims,
  validateDevPlay,
  validateRoadBuilding,
} from './legal.js';
import { COSTS, RESOURCES, TERRAIN_RESOURCE, emptyHand, handTotal } from './types.js';

export const RESOURCE_LABEL = {
  wood: 'wood',
  brick: 'brick',
  sheep: 'sheep',
  wheat: 'wheat',
  ore: 'ore',
};

const RESOURCE_WEIGHT = { wood: 1.0, brick: 1.08, sheep: 0.88, wheat: 1.12, ore: 1.18 };

export function pipValue(n) {
  if (n === 6 || n === 8) return 5;
  if (n === 5 || n === 9) return 4;
  if (n === 4 || n === 10) return 3;
  if (n === 3 || n === 11) return 2;
  if (n === 2 || n === 12) return 1;
  return 0;
}

export function handText(hand) {
  const parts = [];
  for (const r of RESOURCES) {
    const n = hand[r] ?? 0;
    if (n > 0) parts.push(n > 1 ? `${n} ${RESOURCE_LABEL[r]}` : RESOURCE_LABEL[r]);
  }
  return parts.length ? parts.join(', ') : 'nothing';
}

function occupiedVertices(game) {
  const out = new Map();
  for (let seat = 0; seat < 3; seat++) {
    for (const v of game.settlementsOf(seat)) out.set(v, seat);
    for (const v of game.citiesOf(seat)) out.set(v, seat);
  }
  return out;
}

function occupiedEdges(game) {
  const out = new Set();
  for (let seat = 0; seat < 3; seat++) for (const e of game.roadsOf(seat)) out.add(e);
  return out;
}

/** Expected production per 36 rolls, in pips, by resource. */
export function productionProfile(game, seat) {
  const profile = emptyHand();
  const add = (vertexId, mult) => {
    const vertex = game.board.vertices[vertexId];
    for (const hexId of vertex.hexIds) {
      const hex = game.board.hexes[hexId];
      const resource = TERRAIN_RESOURCE[hex.terrain];
      if (resource) profile[resource] += pipValue(hex.number) * mult;
    }
  };
  for (const v of game.settlementsOf(seat)) add(v, 1);
  for (const v of game.citiesOf(seat)) add(v, 2);
  return profile;
}

function portAt(game, vertexId) {
  return game.board.ports.find((p) => p.vertexIds.includes(vertexId)) ?? null;
}

/**
 * How good a vertex is for this seat right now, in rough pip units.
 * Rewards raw pips, resources the seat produces little of, new
 * resource types, distinct numbers, and ports.
 */
export function vertexScore(game, seat, vertexId, profile = productionProfile(game, seat)) {
  const vertex = game.board.vertices[vertexId];
  let score = 0;
  const numbers = new Set();
  const resourcesHere = new Set();
  for (const hexId of vertex.hexIds) {
    const hex = game.board.hexes[hexId];
    const resource = TERRAIN_RESOURCE[hex.terrain];
    if (!resource) continue;
    const pips = pipValue(hex.number);
    const scarcity = 1 / (1 + profile[resource] / 9);
    score += pips * RESOURCE_WEIGHT[resource] * (0.55 + 0.65 * scarcity);
    if (profile[resource] === 0 && !resourcesHere.has(resource)) score += 3.2;
    resourcesHere.add(resource);
    if (numbers.has(hex.number)) score -= 1.1;
    numbers.add(hex.number);
  }
  score += numbers.size * 0.35;
  const port = portAt(game, vertexId);
  if (port) {
    if (port.kind === 'generic') score += 2.6;
    else score += 1.6 + Math.min(2.4, profile[port.kind] * 0.22);
  }
  return score;
}

/** Best setup placement: vertex score plus where the road points. */
export function chooseSetup(game, seat) {
  const placements = legalSetupPlacements(game, seat);
  if (!placements.length) return null;
  const profile = productionProfile(game, seat);
  const isSecond = game.settlementsOf(seat).length === 1;
  const occupied = occupiedVertices(game);
  let best = null;
  for (const p of placements) {
    let score = vertexScore(game, seat, p.vertexId, profile);
    // Second settlement also pays starting resources: value the cards,
    // especially ones the first settlement does not produce.
    if (isSecond) {
      for (const r of p.resources) score += profile[r] === 0 ? 2.4 : 1.2;
    }
    // Road direction: point at the best reachable next vertex.
    const edge = game.board.edges[p.roadEdgeId];
    const far = edge.a === p.vertexId ? edge.b : edge.a;
    if (!occupied.has(far)) score += vertexScore(game, seat, far, profile) * 0.16;
    const farPort = portAt(game, far);
    if (farPort) score += 0.8;
    if (!best || score > best.score) best = { ...p, score };
  }
  return best;
}

/**
 * Best expansion target: a vertex that passes the distance rule,
 * reached by the shortest road path from the seat's network.
 * Returns { vertexId, score, pathEdges } or null.
 */
export function findExpansion(game, seat) {
  const occupied = occupiedVertices(game);
  const takenEdges = occupiedEdges(game);
  const myRoads = new Set(game.roadsOf(seat));
  const starts = new Set([...game.settlementsOf(seat), ...game.citiesOf(seat)]);
  for (const e of myRoads) {
    starts.add(game.board.edges[e].a);
    starts.add(game.board.edges[e].b);
  }
  // BFS over vertices through unoccupied edges. Opponent buildings
  // block passage; own buildings and empty vertices do not.
  const dist = new Map();
  const prev = new Map();
  const queue = [];
  for (const v of starts) {
    dist.set(v, 0);
    queue.push(v);
  }
  while (queue.length) {
    const v = queue.shift();
    const owner = occupied.get(v);
    if (owner !== undefined && owner !== seat) continue;
    for (const edgeId of game.board.vertices[v].edgeIds) {
      if (takenEdges.has(edgeId) && !myRoads.has(edgeId)) continue;
      const edge = game.board.edges[edgeId];
      const to = edge.a === v ? edge.b : edge.a;
      const step = myRoads.has(edgeId) ? 0 : 1;
      const nd = dist.get(v) + step;
      if (dist.has(to) && dist.get(to) <= nd) continue;
      dist.set(to, nd);
      prev.set(to, { from: v, edgeId, step });
      queue.push(to);
    }
  }
  const profile = productionProfile(game, seat);
  let best = null;
  for (const vertex of game.board.vertices) {
    if (occupied.has(vertex.id)) continue;
    if (!dist.has(vertex.id)) continue;
    let distanceOk = true;
    for (const edgeId of vertex.edgeIds) {
      const edge = game.board.edges[edgeId];
      const neighbor = edge.a === vertex.id ? edge.b : edge.a;
      if (occupied.has(neighbor)) distanceOk = false;
    }
    if (!distanceOk) continue;
    if (!vertex.hexIds.some((h) => TERRAIN_RESOURCE[game.board.hexes[h].terrain])) continue;
    const pathEdges = [];
    let cur = vertex.id;
    while (prev.has(cur)) {
      const step = prev.get(cur);
      if (step.step === 1) pathEdges.unshift(step.edgeId);
      cur = step.from;
    }
    const score = vertexScore(game, seat, vertex.id, profile) - pathEdges.length * 2.3;
    if (!best || score > best.score) best = { vertexId: vertex.id, score, pathEdges };
  }
  return best;
}

function missingFor(hand, cost) {
  const missing = [];
  for (const r of RESOURCES) {
    for (let i = hand[r]; i < cost[r]; i++) missing.push(r);
  }
  return missing;
}

/** The build this seat is saving toward, or null. */
export function currentGoal(game, seat) {
  const hand = game.handOf(seat);
  const candidates = [];
  if (game.settlementsOf(seat).length > 0) {
    candidates.push({ kind: 'city', cost: COSTS.city, missing: missingFor(hand, COSTS.city), value: 3.2 });
  }
  const expansion = findExpansion(game, seat);
  if (expansion && expansion.pathEdges.length <= 2) {
    candidates.push({
      kind: 'settlement',
      cost: COSTS.settlement,
      missing: missingFor(hand, COSTS.settlement),
      value: 3.0 - expansion.pathEdges.length * 0.5,
    });
  }
  if (game.getDevDeckRemaining() > 0) {
    candidates.push({ kind: 'dev-card', cost: COSTS['dev-card'], missing: missingFor(hand, COSTS['dev-card']), value: 1.7 });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.value - a.missing.length * 1.15 - (a.value - b.missing.length * 1.15));
  return candidates[0];
}

/** Marginal value of one card of each resource to this seat. */
export function cardValues(game, seat) {
  const hand = game.handOf(seat);
  const profile = productionProfile(game, seat);
  const goal = currentGoal(game, seat);
  const values = {};
  for (const r of RESOURCES) {
    let v = 1;
    if (profile[r] === 0) v += 1.1;
    else if (profile[r] <= 3) v += 0.65;
    else if (profile[r] <= 6) v += 0.3;
    if (hand[r] === 0) v += 0.45;
    if (hand[r] >= 4) v -= 0.55;
    else if (hand[r] >= 3) v -= 0.28;
    if (goal && goal.missing.includes(r)) v += 1.5;
    if (goal && hand[r] > goal.cost[r]) v -= 0.35;
    values[r] = Math.max(0.25, v);
  }
  return values;
}

function bundleValue(values, bundle, hand) {
  let total = 0;
  for (const r of RESOURCES) {
    const n = bundle[r] ?? 0;
    for (let i = 0; i < n; i++) {
      // Each extra card of the same resource is worth a little less
      // when receiving, and hurts a little more when giving away the
      // last copies. A mild curve is enough.
      total += values[r] * (i === 0 ? 1 : 0.82);
    }
    if (hand && n > 0 && hand[r] - n === 0) total += 0.25;
  }
  return total;
}

/**
 * Would this bot accept a trade? botGives and botReceives are hands.
 * Returns { accept, reason } with a one-line reason either way.
 */
export function evaluateTrade(game, seat, botGives, botReceives, giverSeat = null) {
  const hand = game.handOf(seat);
  for (const r of RESOURCES) {
    if ((botGives[r] ?? 0) > hand[r]) {
      return { accept: false, reason: `I do not have ${handText(botGives)} to give.` };
    }
  }
  const values = cardValues(game, seat);
  const giveVal = bundleValue(values, botGives, hand);
  const recvVal = bundleValue(values, botReceives, null);
  const goal = currentGoal(game, seat);
  const wanted = RESOURCES.filter((r) => (botReceives[r] ?? 0) > 0);
  const needed = goal ? wanted.filter((r) => goal.missing.includes(r)) : [];
  let threshold = 0.94;
  if (giverSeat !== null && game.publicVp(giverSeat) >= 9) threshold = 1.45;
  else if (giverSeat !== null && game.publicVp(giverSeat) >= 8) threshold = 1.18;
  if (game.publicVp(seat) >= 9) threshold = Math.min(threshold, 0.85);
  if (recvVal >= giveVal * threshold) {
    const reason = needed.length
      ? `That ${needed.map((r) => RESOURCE_LABEL[r]).join(' and ')} gets me closer to a ${goal.kind === 'dev-card' ? 'development card' : goal.kind}. Deal.`
      : 'That works for me. Deal.';
    return { accept: true, reason };
  }
  const scarce = RESOURCES.filter((r) => (botGives[r] ?? 0) > 0 && values[r] >= 2);
  if (giverSeat !== null && game.publicVp(giverSeat) >= 8) {
    return { accept: false, reason: 'You are too close to winning for me to help you.' };
  }
  if (scarce.length) {
    return { accept: false, reason: `I need my ${scarce.map((r) => RESOURCE_LABEL[r]).join(' and ')} too much to part with it.` };
  }
  return { accept: false, reason: 'That trade does not help my plan.' };
}

/** Cards to discard on a 7: surplus first, easy-to-replace first. */
export function chooseDiscard(game, seat) {
  const hand = { ...game.handOf(seat) };
  const total = handTotal(hand);
  let toDiscard = Math.floor(total / 2);
  const goal = currentGoal(game, seat);
  const reserve = goal ? goal.cost : emptyHand();
  const profile = productionProfile(game, seat);
  const discards = emptyHand();
  while (toDiscard > 0) {
    let best = null;
    let bestScore = -Infinity;
    for (const r of RESOURCES) {
      if (hand[r] <= 0) continue;
      const surplus = hand[r] - (reserve[r] ?? 0);
      const score = surplus * 3 + profile[r] * 0.35 + hand[r] * 0.4 - RESOURCE_WEIGHT[r];
      if (score > bestScore) {
        bestScore = score;
        best = r;
      }
    }
    hand[best] -= 1;
    discards[best] += 1;
    toDiscard -= 1;
  }
  return discards;
}

/** Robber target: block the leader's best production, steal from them. */
export function chooseRobber(game, seat) {
  const occupied = occupiedVertices(game);
  let best = null;
  for (const hex of game.board.hexes) {
    if (hex.id === game.getRobberHexId()) continue;
    const pips = pipValue(hex.number);
    let score = 0;
    const victims = stealableVictims(game, seat, hex.id);
    for (const vertex of game.board.vertices) {
      if (!vertex.hexIds.includes(hex.id)) continue;
      const owner = occupied.get(vertex.id);
      if (owner === undefined) continue;
      const mult = game.citiesOf(owner).includes(vertex.id) ? 2 : 1;
      if (owner === seat) score -= pips * mult * 2.4;
      else score += pips * mult * (1 + game.publicVp(owner) * 0.38);
    }
    let victimSeat = null;
    let victimScore = -Infinity;
    for (const v of victims) {
      const s = game.publicVp(v) * 2 + Math.min(game.handCount(v), 7) * 0.7;
      if (s > victimScore) {
        victimScore = s;
        victimSeat = v;
      }
    }
    if (victimSeat !== null) score += 2.2 + victimScore * 0.35;
    if (!best || score > best.score) best = { hexId: hex.id, victimSeat, score };
  }
  return best;
}

function logEvent(text, seat = null) {
  return { type: 'log', text, seat };
}

function describeHex(game, hexId) {
  const hex = game.board.hexes[hexId];
  const resource = TERRAIN_RESOURCE[hex.terrain];
  if (!resource) return 'the desert';
  return `the ${hex.number} ${RESOURCE_LABEL[resource]}`;
}

/**
 * One full bot turn as a generator. Yields log events, plus two kinds
 * of request the driver must answer with next(value):
 * - { type: 'human-discard' } when the human owes a discard on a 7.
 *   The driver runs its discard UI, then resumes.
 * - { type: 'offer', offer } when the bot offers the human a trade.
 *   Resume with true to accept, false to reject.
 * In bot-vs-bot simulation neither request fires for a human seat.
 */
export function* botTurn(game, seat, opts = {}) {
  const names = opts.names ?? ['Seat 0', 'Seat 1', 'Seat 2'];
  const humanSeat = opts.humanSeat ?? null;
  const name = names[seat];
  const ctx = { devPlayed: false, offeredToHuman: false, playerTrades: 0, bankTrades: 0 };

  const roll = game.rollDice();
  yield logEvent(`${name} rolls ${roll.d1} + ${roll.d2} = ${roll.total}.`, seat);
  if (roll.total === 7) {
    for (const pending of game.getPendingDiscards()) {
      if (pending === humanSeat) continue;
      const discards = chooseDiscard(game, pending);
      game.discardCards(pending, discards);
      yield logEvent(`${names[pending]} discards ${handText(discards)}.`, pending);
    }
    if (game.getPendingDiscards().includes(humanSeat)) {
      yield { type: 'human-discard' };
    }
    const target = chooseRobber(game, seat);
    const stolen = game.moveRobber(seat, target.hexId, target.victimSeat);
    yield logEvent(
      target.victimSeat !== null
        ? `${name} moves the robber to ${describeHex(game, target.hexId)} and steals ${target.victimSeat === humanSeat && stolen ? `your ${RESOURCE_LABEL[stolen]}` : 'a card'} from ${names[target.victimSeat]}.`
        : `${name} moves the robber to ${describeHex(game, target.hexId)}.`,
      seat,
    );
  } else if (roll.production.length) {
    const bySeat = new Map();
    for (const gain of roll.production) {
      const hand = bySeat.get(gain.seat) ?? emptyHand();
      hand[gain.resource] += gain.count;
      bySeat.set(gain.seat, hand);
    }
    for (const [s, hand] of bySeat) {
      yield logEvent(`${names[s]} ${s === humanSeat ? 'collect' : 'collects'} ${handText(hand)}.`, s);
    }
  } else {
    yield logEvent('No production on that roll.', seat);
  }

  yield* botMainPhase(game, seat, { ...opts, names, humanSeat, ctx });
  if (game.getPhase() !== 'over') game.endTurn();
}

function* botMainPhase(game, seat, opts) {
  const { names, humanSeat, ctx } = opts;
  const name = names[seat];

  for (let iter = 0; iter < 60; iter++) {
    if (game.getPhase() === 'over') return;

    // 1. Development card, if one is worth playing now.
    if (!ctx.devPlayed) {
      const played = yield* maybePlayDevCard(game, seat, opts);
      if (played) continue;
    }

    // 2. Builds in priority order.
    const built = tryBuild(game, seat);
    if (built) {
      yield logEvent(`${name} ${built}.`, seat);
      continue;
    }

    // 3. Trades that complete (or nearly complete) the current goal.
    if (ctx.playerTrades < 2) {
      const traded = yield* tryPlayerTrade(game, seat, opts);
      if (traded) continue;
    }
    if (ctx.bankTrades < 2 && tryBankTrade(game, seat)) {
      ctx.bankTrades += 1;
      yield logEvent(`${name} trades with the bank.`, seat);
      continue;
    }

    // 4. A big hand is a liability on a 7. Spend it down.
    if (game.handCount(seat) >= 10 && trySpendDown(game, seat)) {
      yield logEvent(`${name} spends down a large hand.`, seat);
      continue;
    }
    return;
  }
}

function tryBuild(game, seat) {
  const hand = game.handOf(seat);
  const builds = legalBuilds(game, seat);
  const profile = productionProfile(game, seat);

  const cities = builds.filter((b) => b.kind === 'city');
  if (cities.length) {
    cities.sort((a, b) => vertexScore(game, seat, b.vertexId, profile) - vertexScore(game, seat, a.vertexId, profile));
    game.buildCity(seat, cities[0].vertexId);
    return 'upgrades a settlement to a city';
  }

  const settlements = builds.filter((b) => b.kind === 'settlement');
  if (settlements.length) {
    settlements.sort((a, b) => vertexScore(game, seat, b.vertexId, profile) - vertexScore(game, seat, a.vertexId, profile));
    game.buildSettlement(seat, settlements[0].vertexId);
    return 'builds a settlement';
  }

  const goal = currentGoal(game, seat);
  const expansion = findExpansion(game, seat);
  const roads = builds.filter((b) => b.kind === 'road');
  const canDev = builds.some((b) => b.kind === 'buy-dev');

  // Save toward a city or settlement that is one card away instead of
  // spending the pieces on a development card or a road.
  const savingForBigBuild = goal && goal.kind !== 'dev-card' && goal.missing.length <= 1;

  if (canDev && !savingForBigBuild) {
    const handSize = handTotal(hand);
    const devIsPlan = goal?.kind === 'dev-card';
    if (devIsPlan || handSize >= 8 || game.settlementsOf(seat).length === 0) {
      game.buyDevCard(seat);
      return 'buys a development card';
    }
  }

  if (roads.length && expansion && expansion.pathEdges.length > 0) {
    const nextEdge = expansion.pathEdges[0];
    const surplusRoadCards = hand.wood >= 2 && hand.brick >= 2;
    const noSpotYet = !settlements.length && expansion.pathEdges.length >= 1;
    const roadRace =
      game.longestRoadLengthFor(seat) >= 4 && game.getLongestRoadHolder() !== seat;
    const bigHand = handTotal(hand) >= 9;
    const notSavingSettlement =
      !(goal?.kind === 'settlement' && goal.missing.length <= 2 && expansion.pathEdges.length === 0);
    if (
      roads.some((b) => b.edgeId === nextEdge) &&
      notSavingSettlement &&
      (surplusRoadCards || noSpotYet || roadRace || bigHand) &&
      !(savingForBigBuild && goal.kind === 'city')
    ) {
      game.buildRoad(seat, nextEdge);
      return expansion.pathEdges.length > 1
        ? 'builds a road toward a new settlement spot'
        : 'builds a road to reach a settlement spot';
    }
  }

  if (canDev && !savingForBigBuild && handTotal(hand) >= 7) {
    game.buyDevCard(seat);
    return 'buys a development card';
  }
  return null;
}

function surplusFor(game, seat, goal) {
  const hand = game.handOf(seat);
  const reserve = goal ? { ...goal.cost } : emptyHand();
  // Keep one wood and brick for a road if expansion is still needed.
  const expansion = findExpansion(game, seat);
  if (expansion && expansion.pathEdges.length > 0 && goal?.kind !== 'settlement') {
    reserve.wood = Math.max(reserve.wood, 1);
    reserve.brick = Math.max(reserve.brick, 1);
  }
  return RESOURCES.filter((r) => hand[r] > (reserve[r] ?? 0)).sort(
    (a, b) => hand[b] - (reserve[b] ?? 0) - (hand[a] - (reserve[a] ?? 0)),
  );
}

function* tryPlayerTrade(game, seat, opts) {
  const { names, humanSeat, ctx } = opts;
  const goal = currentGoal(game, seat);
  if (!goal || goal.missing.length === 0 || goal.missing.length > 2) return false;
  const surplus = surplusFor(game, seat, goal);
  if (!surplus.length) return false;
  const wanted = [...new Set(goal.missing)];

  for (const want of wanted) {
    for (const give of surplus) {
      if (give === want) continue;
      // One-for-one first, two-for-one only to finish a big build.
      const offers = [{ giveCount: 1 }];
      const hand = game.handOf(seat);
      if (goal.missing.length === 1 && goal.kind !== 'dev-card' && hand[give] >= 3) {
        offers.push({ giveCount: 2 });
      }
      for (const { giveCount } of offers) {
        for (let other = 0; other < 3; other++) {
          if (other === seat) continue;
          if (game.handOf(other)[want] < 1) continue;
          const giveHand = { ...emptyHand(), [give]: giveCount };
          const receiveHand = { ...emptyHand(), [want]: 1 };
          if (other === humanSeat) {
            if (ctx.offeredToHuman) continue;
            ctx.offeredToHuman = true;
            const accept = yield {
              type: 'offer',
              offer: {
                fromSeat: seat,
                give: giveHand,
                receive: receiveHand,
                reason: `${names[seat]} needs ${RESOURCE_LABEL[want]} for a ${goal.kind === 'dev-card' ? 'development card' : goal.kind}.`,
              },
            };
            if (accept) {
              game.tradeWithPlayer(seat, other, giveHand, receiveHand);
              ctx.playerTrades += 1;
              yield logEvent(
                `${names[seat]} trades ${handText(giveHand)} to ${names[other]} for ${handText(receiveHand)}.`,
                seat,
              );
              return true;
            }
            yield logEvent(other === humanSeat ? `You turn down a trade from ${names[seat]}.` : `${names[other]} turns down a trade from ${names[seat]}.`, other);
            continue;
          }
          const verdict = evaluateTrade(game, other, receiveHand, giveHand, seat);
          if (verdict.accept) {
            game.tradeWithPlayer(seat, other, giveHand, receiveHand);
            ctx.playerTrades += 1;
            yield logEvent(
              `${names[seat]} trades ${handText(giveHand)} to ${names[other]} for ${handText(receiveHand)}. ${names[other]}: "${verdict.reason}"`,
              seat,
            );
            return true;
          }
        }
      }
    }
  }
  return false;
}

function tryBankTrade(game, seat) {
  const goal = currentGoal(game, seat);
  if (!goal || goal.missing.length === 0) return false;
  const hand = game.handOf(seat);
  const surplus = surplusFor(game, seat, goal);
  for (const want of [...new Set(goal.missing)]) {
    for (const give of surplus) {
      if (give === want) continue;
      const rate = game.portRate(seat, give);
      const completes = goal.missing.length === 1;
      if (hand[give] >= rate && (completes || rate === 2 || handTotal(hand) >= 10)) {
        game.tradeWithBank(seat, give, want);
        return true;
      }
    }
  }
  return false;
}

function trySpendDown(game, seat) {
  const builds = legalBuilds(game, seat);
  if (builds.some((b) => b.kind === 'buy-dev')) {
    game.buyDevCard(seat);
    return true;
  }
  const expansion = findExpansion(game, seat);
  const road = builds.find((b) => b.kind === 'road' && expansion?.pathEdges[0] === b.edgeId)
    ?? builds.find((b) => b.kind === 'road');
  if (road) {
    game.buildRoad(seat, road.edgeId);
    return true;
  }
  // Bank-trade the most abundant resource toward the goal.
  const hand = game.handOf(seat);
  const goal = currentGoal(game, seat);
  const give = [...RESOURCES].sort((a, b) => hand[b] - hand[a])[0];
  const want = goal?.missing[0] ?? RESOURCES.find((r) => r !== give);
  if (want && give !== want && hand[give] >= game.portRate(seat, give)) {
    game.tradeWithBank(seat, give, want);
    return true;
  }
  return false;
}

function* maybePlayDevCard(game, seat, opts) {
  const { names, ctx } = opts;
  const name = names[seat];
  const cards = game.devCardsOf(seat).filter(
    (c) => c.type !== 'victory-point' && c.boughtTurn !== game.getTurnNumber(),
  );
  if (!cards.length) return false;
  const goal = currentGoal(game, seat);
  const hand = game.handOf(seat);

  const play = (card, options, text) => {
    const check = validateDevPlay(game, seat, card.id, options, ctx.devPlayed);
    if (!check.ok) return false;
    game.playDevCard(seat, card.id, options);
    ctx.devPlayed = true;
    return text;
  };

  // Year of Plenty and Monopoly first when they finish a build.
  const yop = cards.find((c) => c.type === 'year-of-plenty');
  if (yop && goal && goal.missing.length >= 1 && goal.missing.length <= 2) {
    const resources = [goal.missing[0], goal.missing[1] ?? goal.missing[0]];
    const text = play(yop, { resources }, `${name} plays Year of Plenty and takes ${resources.map((r) => RESOURCE_LABEL[r]).join(' and ')}.`);
    if (text) {
      yield logEvent(text, seat);
      return true;
    }
  }
  const monopoly = cards.find((c) => c.type === 'monopoly');
  if (monopoly && goal && goal.missing.length >= 1) {
    const othersCards = [0, 1, 2].filter((s) => s !== seat).reduce((sum, s) => sum + game.handCount(s), 0);
    if (othersCards >= 7 || goal.missing.length === 1) {
      const resource = goal.missing[0];
      const before = game.handOf(seat)[resource];
      const text = play(monopoly, { resource }, null);
      if (text !== false) {
        const taken = game.handOf(seat)[resource] - before;
        yield logEvent(`${name} plays Monopoly on ${RESOURCE_LABEL[resource]} and takes ${taken} card${taken === 1 ? '' : 's'}.`, seat);
        return true;
      }
    }
  }

  const knight = cards.find((c) => c.type === 'knight');
  if (knight) {
    const robberHex = game.board.hexes[game.getRobberHexId()];
    const ownBlocked = game.board.vertices.some(
      (v) =>
        v.hexIds.includes(robberHex.id) &&
        (game.settlementsOf(seat).includes(v.id) || game.citiesOf(seat).includes(v.id)),
    );
    const target = chooseRobber(game, seat);
    const armyRace = game.knightsPlayedOf(seat) >= 2 && game.getLargestArmyHolder() !== seat;
    const leaderThreat = [0, 1, 2].some((s) => s !== seat && game.publicVp(s) >= 7);
    if (ownBlocked || armyRace || leaderThreat || target.score >= 14 || handTotal(hand) >= 9) {
      const text = play(
        knight,
        { robberHexId: target.hexId, victimSeat: target.victimSeat },
        target.victimSeat !== null
          ? `${name} plays a Knight, moves the robber to ${describeHex(game, target.hexId)}, and steals from ${names[target.victimSeat]}.`
          : `${name} plays a Knight and moves the robber to ${describeHex(game, target.hexId)}.`,
      );
      if (text) {
        yield logEvent(text, seat);
        return true;
      }
    }
  }

  const roadBuilding = cards.find((c) => c.type === 'road-building');
  if (roadBuilding) {
    const expansion = findExpansion(game, seat);
    const roadRace = game.longestRoadLengthFor(seat) >= 3 && game.getLongestRoadHolder() !== seat;
    if (expansion && (expansion.pathEdges.length >= 2 || roadRace)) {
      let edges = expansion.pathEdges.slice(0, 2);
      if (edges.length === 1) {
        // Need a second legal edge connected via the first.
        const taken = occupiedEdges(game);
        const extra = game.board.edges.find(
          (e) =>
            !taken.has(e.id) &&
            e.id !== edges[0] &&
            validateRoadBuilding(game, seat, [edges[0], e.id]).ok,
        );
        if (extra) edges = [edges[0], extra.id];
      }
      if (edges.length === 2 && validateRoadBuilding(game, seat, edges).ok) {
        const text = play(roadBuilding, { roadEdges: edges }, `${name} plays Road Building and places two free roads.`);
        if (text) {
          yield logEvent(text, seat);
          return true;
        }
      }
    }
  }

  // Late game, spend a held Year of Plenty or Monopoly rather than die with it.
  if (yop && game.publicVp(seat) >= 7) {
    const scarce = [...RESOURCES].sort((a, b) => hand[a] - hand[b]);
    const resources = [scarce[0], scarce[1]];
    const text = play(yop, { resources }, `${name} plays Year of Plenty and takes ${resources.map((r) => RESOURCE_LABEL[r]).join(' and ')}.`);
    if (text) {
      yield logEvent(text, seat);
      return true;
    }
  }
  return false;
}

/** Drive one all-bot game to completion. Used by the simulation. */
export function playBotGame(seed, opts = {}) {
  const game = new PioneersGame({ seed, maxTurns: opts.maxTurns ?? 150 });
  const names = opts.names ?? ['Seat 0', 'Seat 1', 'Seat 2'];
  let logLines = 0;
  for (const seat of SETUP_ORDER) {
    const placement = chooseSetup(game, seat);
    if (!placement) throw new Error(`No legal setup placement for seat ${seat} (seed ${seed})`);
    game.setupPlaceSettlement(seat, placement.vertexId, placement.roadEdgeId);
  }
  let guard = 0;
  while (game.getPhase() !== 'over') {
    guard += 1;
    if (guard > 400) throw new Error(`Game did not finish (seed ${seed})`);
    const seat = game.getCurrentPlayer();
    const gen = botTurn(game, seat, { names });
    let step = gen.next();
    while (!step.done) {
      if (step.value?.type === 'log') logLines += 1;
      step = gen.next(false);
    }
    // Invariants after every turn.
    for (let s = 0; s < 3; s++) {
      const hand = game.handOf(s);
      for (const r of RESOURCES) {
        if (hand[r] < 0) throw new Error(`Negative ${r} for seat ${s} (seed ${seed})`);
      }
    }
  }
  return {
    game,
    winner: game.getWinner(),
    winReason: game.getWinReason(),
    fuse: game.isFuse(),
    turns: game.getTurnNumber(),
    vp: [0, 1, 2].map((s) => game.vp(s)),
    publicVp: [0, 1, 2].map((s) => game.publicVp(s)),
    logLines,
  };
}
