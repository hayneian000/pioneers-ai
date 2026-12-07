// JSON-Schema tool definitions for the Phase 2 Pioneers agent tools,
// and the dispatch functions that map a parsed tool call to the real
// engine action. The driver executes tool calls; the agent never touches
// game state beyond reading its own seat view.
//
// Tool allowlists, enforced by the driver:
// - Setup: place_settlement
// - Discard on 7: discard_cards
// - Robber: move_robber
// - Trading window: send_message, propose_trade, counter_trade,
//   accept_trade, reject_trade, trade_with_bank (active seat only for
//   propose/counter/accept of its own offers, bank, and end_trading)
// - Build phase: build_road, build_settlement, build_city, buy_dev_card,
//   play_dev_card, trade_with_bank, end_turn
// end_trading and end_turn are consumed by the driver, never dispatched
// to the engine. roll_dice is NOT a tool: the driver auto-rolls (see
// docs/phase2-notes.md, decision 1).
//
// Dispatch never calls playDevCard without validateDevPlay passing
// first: a failed play would still consume the card (Phase 1, item 10).

import type { PioneersGame } from '../engine/game.js';
import type { Hand, Resource } from '../engine/types.js';
import { RESOURCES } from '../engine/types.js';
import { handTotalOf, isValidHandShape, stealableVictims, validateDevPlay, validateRobberTarget } from './legal.js';
import type { ToolDefinition } from './types.js';

/** Max chat message length, same as the Werewolf MAX_CHAT_LENGTH. */
export const MAX_CHAT_LENGTH = 500;

/** Result of dispatching one tool call against the engine. */
export type DispatchResult =
  | { ok: true; summary: string; stolen?: Resource | null }
  | { ok: false; code: string; error: string };

function badArgs(detail: string): DispatchResult {
  return { ok: false, code: 'bad_args', error: `Malformed tool arguments: ${detail}` };
}

function engineError(e: unknown): DispatchResult {
  return { ok: false, code: 'engine', error: e instanceof Error ? e.message : String(e) };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

function parseHand(v: unknown): Partial<Hand> | null {
  if (!isValidHandShape(v)) return null;
  return v as Partial<Hand>;
}

const RESOURCE_SCHEMA = { type: 'string', enum: [...RESOURCES] };

const HAND_SCHEMA = {
  type: 'object',
  properties: Object.fromEntries(RESOURCES.map((r) => [r, { type: 'integer', minimum: 0 }])),
  additionalProperties: false,
};

export const TOOLS: Record<string, ToolDefinition> = {
  place_settlement: {
    name: 'place_settlement',
    description:
      'Place one settlement and its road during the setup draft. ' +
      'The settlement goes on a vertex at least 2 edges from any other settlement or city, adjacent to at least one resource hex. ' +
      'The road goes on an unoccupied edge touching that vertex. ' +
      'Call this exactly once per setup turn. Your second settlement collects one of each resource from its adjacent hexes.',
    parameters: {
      type: 'object',
      properties: {
        vertex_id: { type: 'integer', description: 'Vertex id for the settlement.' },
        road_edge_id: { type: 'integer', description: 'Edge id for the road, touching the settlement vertex.' },
      },
      required: ['vertex_id', 'road_edge_id'],
      additionalProperties: false,
    },
  },

  discard_cards: {
    name: 'discard_cards',
    description:
      'Discard exactly half of your hand, rounded down, after a 7 is rolled. ' +
      'Name how many of each resource to discard. The counts must add up to exactly half your hand. ' +
      'Call this exactly once when a discard is pending for you.',
    parameters: {
      type: 'object',
      properties: {
        discards: HAND_SCHEMA,
      },
      required: ['discards'],
      additionalProperties: false,
    },
  },

  move_robber: {
    name: 'move_robber',
    description:
      'Move the robber to a different hex after a 7 (or when playing a Knight, via play_dev_card). ' +
      'The hex blocks production from it. If any other player with cards has a settlement or city adjacent to that hex, ' +
      'you must name one as victim_seat: you steal 1 random card from them. ' +
      'Pass victim_seat null only when no such player exists.',
    parameters: {
      type: 'object',
      properties: {
        hex_id: { type: 'integer', description: 'Hex id to move the robber to. Must differ from its current hex.' },
        victim_seat: {
          description: 'Seat id of the player to steal from, or null when no player with cards is adjacent.',
          type: ['integer', 'null'],
        },
      },
      required: ['hex_id', 'victim_seat'],
      additionalProperties: false,
    },
  },

  propose_trade: {
    name: 'propose_trade',
    description:
      'Propose a structured player trade as the active player. ' +
      'Give X resources, receive Y resources, to a named seat or to any seat (to_seat null). ' +
      'Both sides must give and receive at least 1 resource: no gift trades, no 0-for-0 trades. ' +
      'The offer is binding only if the other seat accepts it and both sides can pay at that moment; chat alone never moves resources. ' +
      'A promise of a future trade is not enforced.',
    parameters: {
      type: 'object',
      properties: {
        to_seat: {
          description: 'Seat id to offer to, or null to offer to any seat.',
          type: ['integer', 'null'],
        },
        give: HAND_SCHEMA,
        receive: HAND_SCHEMA,
      },
      required: ['to_seat', 'give', 'receive'],
      additionalProperties: false,
    },
  },

  counter_trade: {
    name: 'counter_trade',
    description:
      'Counter a pending offer as a non-active player. You offer different terms back to the active player: ' +
      'give is what YOU give, receive is what YOU receive. Both sides must give and receive at least 1 resource. ' +
      'The active player may then accept, reject, or counter again. Only one pending offer exists at a time.',
    parameters: {
      type: 'object',
      properties: {
        give: HAND_SCHEMA,
        receive: HAND_SCHEMA,
      },
      required: ['give', 'receive'],
      additionalProperties: false,
    },
  },

  accept_trade: {
    name: 'accept_trade',
    description:
      'Accept the pending offer. The engine validates that both sides can pay, then executes the trade atomically. ' +
      'If you are the active player, you accept a counter-offer addressed to you. ' +
      'If you are not the active player, you accept the active player\'s offer.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },

  reject_trade: {
    name: 'reject_trade',
    description:
      'Reject the pending offer. The offer is withdrawn and no resources move. ' +
      'The active player may propose a new offer afterwards.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },

  trade_with_bank: {
    name: 'trade_with_bank',
    description:
      'Trade with the bank or a port: give N of one resource, receive 1 of a different resource. ' +
      'The rate is 4:1 with the bank, 3:1 at a generic port you have a settlement or city on, ' +
      '2:1 at a resource port for that resource. No negotiation needed.',
    parameters: {
      type: 'object',
      properties: {
        give_resource: RESOURCE_SCHEMA,
        receive_resource: RESOURCE_SCHEMA,
      },
      required: ['give_resource', 'receive_resource'],
      additionalProperties: false,
    },
  },

  build_road: {
    name: 'build_road',
    description:
      'Build a road on an unoccupied edge connected to your settlements, cities, or roads. ' +
      'Costs 1 wood and 1 brick. Roads count toward Longest Road (2 VP at 5 or more, strictly longest).',
    parameters: {
      type: 'object',
      properties: {
        edge_id: { type: 'integer', description: 'Edge id for the road.' },
      },
      required: ['edge_id'],
      additionalProperties: false,
    },
  },

  build_settlement: {
    name: 'build_settlement',
    description:
      'Build a settlement on an unoccupied vertex at least 2 edges from any other settlement or city, ' +
      'connected to one of your roads. Costs 1 wood, 1 brick, 1 sheep, 1 wheat. Worth 1 VP.',
    parameters: {
      type: 'object',
      properties: {
        vertex_id: { type: 'integer', description: 'Vertex id for the settlement.' },
      },
      required: ['vertex_id'],
      additionalProperties: false,
    },
  },

  build_city: {
    name: 'build_city',
    description:
      'Upgrade one of your settlements to a city. Costs 2 wheat and 3 ore. ' +
      'A city is worth 2 VP (replacing the settlement\'s 1 VP) and produces 2 resources instead of 1.',
    parameters: {
      type: 'object',
      properties: {
        vertex_id: { type: 'integer', description: 'Vertex id of your settlement to upgrade.' },
      },
      required: ['vertex_id'],
      additionalProperties: false,
    },
  },

  buy_dev_card: {
    name: 'buy_dev_card',
    description:
      'Buy the top development card from the deck. Costs 1 sheep, 1 wheat, 1 ore. ' +
      'A card bought on this turn cannot be played until a later turn. ' +
      'Victory Point cards count immediately and are never played. ' +
      'The count of cards you hold is public; the type is hidden.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },

  play_dev_card: {
    name: 'play_dev_card',
    description:
      'Play one development card from your hand. Only one non-VP card per turn, and never on the turn it was bought. ' +
      'Knight: move the robber (robber_hex_id, victim_seat, same rules as move_robber) and steal 1 random card. ' +
      'Road Building: place 2 free roads (road_edges, exactly 2 edge ids, the second may connect via the first). ' +
      'Year of Plenty: take any 2 resources from the bank (resources, exactly 2). ' +
      'Monopoly: name a resource and take all of it from every other player (resource). ' +
      'Targets are validated before the card is played: a bad target does not consume the card.',
    parameters: {
      type: 'object',
      properties: {
        card_id: { type: 'integer', description: 'Id of the dev card in your hand to play.' },
        robber_hex_id: { type: 'integer', description: 'Knight only: hex id to move the robber to.' },
        victim_seat: {
          description: 'Knight only: seat id to steal from, or null when no player with cards is adjacent.',
          type: ['integer', 'null'],
        },
        road_edges: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Road Building only: exactly 2 edge ids.',
        },
        resources: {
          type: 'array',
          items: RESOURCE_SCHEMA,
          description: 'Year of Plenty only: exactly 2 resources.',
        },
        resource: { ...RESOURCE_SCHEMA, description: 'Monopoly only: the resource to take from everyone else.' },
      },
      required: ['card_id'],
      additionalProperties: false,
    },
  },

  send_message: {
    name: 'send_message',
    description:
      'Send a chat message in the trading window. The window is public: every seat sees every message. ' +
      'Talk is non-binding: the game enforces nothing about what you promise, only what a structured offer executes. ' +
      'Text must be non-empty and at most 500 characters. At most 2 messages per seat per negotiation round.',
    parameters: {
      type: 'object',
      properties: {
        recipients: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['recipients', 'text'],
      additionalProperties: false,
    },
  },

  end_trading: {
    name: 'end_trading',
    description:
      'Close the trading window as the active player. Call this when you are done trading this turn. ' +
      'Consumed by the driver; ends the window whether or not a trade happened.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },

  end_turn: {
    name: 'end_turn',
    description:
      'End your turn. Call this when you are done building and playing dev cards. ' +
      'Consumed by the driver; the next seat rolls next.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
};

/** All canonical tool names. */
export const TOOL_NAMES = Object.keys(TOOLS);

/** Tool allowlist per window. The driver enforces this. */
export function toolsForWindow(
  window: 'setup' | 'discard' | 'robber' | 'trade' | 'build',
): ToolDefinition[] {
  const pick = (names: string[]): ToolDefinition[] => names.map((n) => TOOLS[n] as ToolDefinition);
  switch (window) {
    case 'setup':
      return pick(['place_settlement']);
    case 'discard':
      return pick(['discard_cards']);
    case 'robber':
      return pick(['move_robber']);
    case 'trade':
      return pick(['send_message', 'propose_trade', 'counter_trade', 'accept_trade', 'reject_trade', 'trade_with_bank', 'end_trading']);
    case 'build':
      return pick(['build_road', 'build_settlement', 'build_city', 'buy_dev_card', 'play_dev_card', 'trade_with_bank', 'end_turn']);
  }
}

/** Validate chat text the way the engine would: non-empty, max length. */
export function validateMessageText(text: unknown): { ok: true; text: string } | { ok: false; code: string; error: string } {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return { ok: false, code: 'bad_args', error: 'send_message.text must be a non-empty string' };
  }
  if (text.length > MAX_CHAT_LENGTH) {
    return { ok: false, code: 'bad_args', error: `send_message.text must be at most ${MAX_CHAT_LENGTH} characters` };
  }
  return { ok: true, text };
}

/** Validate the recipients for the trading window. The window is public
 *  in v1: recipients must be "all". */
export function validateRecipients(recipients: unknown): { ok: true } | { ok: false; code: string; error: string } {
  if (typeof recipients !== 'string') {
    return { ok: false, code: 'bad_args', error: 'send_message.recipients must be a string' };
  }
  if (recipients.trim().toLowerCase() !== 'all') {
    return { ok: false, code: 'bad_args', error: 'the trading window is public in v1: recipients must be "all"' };
  }
  return { ok: true };
}

/** Validate a structured offer's shape and totals before it becomes a
 *  pending offer: both sides must give and receive at least 1 resource
 *  (no gift trades), counts must be non-negative integers, and the
 *  proposer must hold what it offers. Whether the other side can pay is
 *  checked at accept time, when the trade executes. */
export function validateOfferShape(
  give: unknown,
  receive: unknown,
): { ok: true; give: Partial<Hand>; receive: Partial<Hand> } | { ok: false; code: string; error: string } {
  const g = parseHand(give);
  const r = parseHand(receive);
  if (!g) return { ok: false, code: 'bad_args', error: 'offer.give must be a resource hand (non-negative integer counts)' };
  if (!r) return { ok: false, code: 'bad_args', error: 'offer.receive must be a resource hand (non-negative integer counts)' };
  if (handTotalOf(g) < 1 || handTotalOf(r) < 1) {
    return { ok: false, code: 'bad_args', error: 'A player trade must give and receive at least 1 resource (no gift trades)' };
  }
  return { ok: true, give: g, receive: r };
}

/** Dispatch a place_settlement call against the engine. */
export function dispatchPlaceSettlement(
  game: PioneersGame,
  seat: number,
  args: Record<string, unknown>,
): DispatchResult {
  if (!isInt(args.vertex_id)) return badArgs('place_settlement.vertex_id must be an integer vertex id');
  if (!isInt(args.road_edge_id)) return badArgs('place_settlement.road_edge_id must be an integer edge id');
  try {
    game.setupPlaceSettlement(seat, args.vertex_id, args.road_edge_id);
  } catch (e) {
    return engineError(e);
  }
  return { ok: true, summary: `ok: placed settlement on vertex ${args.vertex_id} with road on edge ${args.road_edge_id}` };
}

/** Dispatch a discard_cards call against the engine. */
export function dispatchDiscard(
  game: PioneersGame,
  seat: number,
  args: Record<string, unknown>,
): DispatchResult {
  const discards = parseHand(args.discards);
  if (!discards) return badArgs('discard_cards.discards must be a resource hand (non-negative integer counts)');
  try {
    game.discardCards(seat, discards);
  } catch (e) {
    return engineError(e);
  }
  return { ok: true, summary: `ok: discarded ${JSON.stringify(discards)}` };
}

/** Dispatch a move_robber call against the engine. The target is
 *  validated first, mirroring the engine, so the error names the bad
 *  target instead of surfacing as a bare engine throw. */
export function dispatchMoveRobber(
  game: PioneersGame,
  seat: number,
  args: Record<string, unknown>,
): DispatchResult {
  if (!('hex_id' in args)) return badArgs('move_robber.hex_id is required');
  if (!('victim_seat' in args)) return badArgs('move_robber.victim_seat is required (null when no player with cards is adjacent)');
  const check = validateRobberTarget(game, seat, args.hex_id, args.victim_seat);
  if (!check.ok) return { ok: false, code: check.code, error: check.error };
  try {
    const stolen = game.moveRobber(seat, args.hex_id as number, (args.victim_seat as number | null) ?? null);
    return {
      ok: true,
      summary: stolen === null
        ? `ok: moved robber to hex ${args.hex_id}, no steal`
        : `ok: moved robber to hex ${args.hex_id}, stole 1 ${stolen} from seat ${args.victim_seat}`,
      stolen,
    };
  } catch (e) {
    return engineError(e);
  }
}

/** Dispatch a trade_with_bank call against the engine. */
export function dispatchTradeWithBank(
  game: PioneersGame,
  seat: number,
  args: Record<string, unknown>,
): DispatchResult {
  if (typeof args.give_resource !== 'string' || !RESOURCES.includes(args.give_resource as Resource)) {
    return badArgs(`trade_with_bank.give_resource must be one of ${RESOURCES.join(', ')}`);
  }
  if (typeof args.receive_resource !== 'string' || !RESOURCES.includes(args.receive_resource as Resource)) {
    return badArgs(`trade_with_bank.receive_resource must be one of ${RESOURCES.join(', ')}`);
  }
  try {
    const rate = game.tradeWithBank(seat, args.give_resource as Resource, args.receive_resource as Resource);
    return { ok: true, summary: `ok: bank trade ${rate}:1 ${args.give_resource} for 1 ${args.receive_resource}` };
  } catch (e) {
    return engineError(e);
  }
}

/** Dispatch a build_road call against the engine. */
export function dispatchBuildRoad(game: PioneersGame, seat: number, args: Record<string, unknown>): DispatchResult {
  if (!isInt(args.edge_id)) return badArgs('build_road.edge_id must be an integer edge id');
  try {
    game.buildRoad(seat, args.edge_id);
  } catch (e) {
    return engineError(e);
  }
  return { ok: true, summary: `ok: built a road on edge ${args.edge_id}` };
}

/** Dispatch a build_settlement call against the engine. */
export function dispatchBuildSettlement(game: PioneersGame, seat: number, args: Record<string, unknown>): DispatchResult {
  if (!isInt(args.vertex_id)) return badArgs('build_settlement.vertex_id must be an integer vertex id');
  try {
    game.buildSettlement(seat, args.vertex_id);
  } catch (e) {
    return engineError(e);
  }
  return { ok: true, summary: `ok: built a settlement on vertex ${args.vertex_id}` };
}

/** Dispatch a build_city call against the engine. */
export function dispatchBuildCity(game: PioneersGame, seat: number, args: Record<string, unknown>): DispatchResult {
  if (!isInt(args.vertex_id)) return badArgs('build_city.vertex_id must be an integer vertex id');
  try {
    game.buildCity(seat, args.vertex_id);
  } catch (e) {
    return engineError(e);
  }
  return { ok: true, summary: `ok: built a city on vertex ${args.vertex_id}` };
}

/** Dispatch a buy_dev_card call against the engine. The card type is
 *  returned to the driver only so the record can note the buy; it is
 *  never put into another seat's prompt. */
export function dispatchBuyDevCard(
  game: PioneersGame,
  seat: number,
): DispatchResult & { cardId?: number; cardType?: string } {
  try {
    const card = game.buyDevCard(seat);
    return { ok: true, summary: `ok: bought dev card ${card.id}`, cardId: card.id, cardType: card.type };
  } catch (e) {
    return engineError(e);
  }
}

/** Dispatch a play_dev_card call against the engine. The target is
 *  validated FIRST via validateDevPlay: a Knight with a bad robber
 *  target, a Road Building with a disconnected second road, or a
 *  Monopoly with no resource never reaches playDevCard, so the card
 *  stays in hand. */
export function dispatchPlayDevCard(
  game: PioneersGame,
  seat: number,
  args: Record<string, unknown>,
  devCardPlayedThisTurn: boolean,
): DispatchResult {
  if (!isRecord(args)) return badArgs('play_dev_card arguments must be an object');
  const check = validateDevPlay(game, seat, args.card_id, {
    robberHexId: args.robber_hex_id,
    victimSeat: args.victim_seat,
    roadEdges: args.road_edges,
    resources: args.resources,
    resource: args.resource,
  }, devCardPlayedThisTurn);
  if (!check.ok) return { ok: false, code: check.code as string, error: check.error as string };
  try {
    game.playDevCard(seat, args.card_id as number, {
      ...(args.robber_hex_id !== undefined ? { robberHexId: args.robber_hex_id as number } : {}),
      ...(args.victim_seat !== undefined ? { victimSeat: (args.victim_seat as number | null) ?? null } : {}),
      ...(args.road_edges !== undefined ? { roadEdges: args.road_edges as [number, number] } : {}),
      ...(args.resources !== undefined ? { resources: args.resources as [Resource, Resource] } : {}),
      ...(args.resource !== undefined ? { resource: args.resource as Resource } : {}),
    });
  } catch (e) {
    return engineError(e);
  }
  return { ok: true, summary: `ok: played ${check.card?.type ?? 'dev card'} ${args.card_id}` };
}

/** The stealable victims for a robber move, for prompts and fallbacks. */
export { stealableVictims };
