// Trading window: freeform talk plus structured offers, bounded by the
// spec's caps. One window per player turn, after the dice roll and any
// robber phase, before the build phase. Only the active player may
// initiate trades, and only on their own turn.
//
// Shape follows the Werewolf debate window (agents/debate.ts):
// round-robin turns, token budget per seat per window, strikes for
// fully-rejected turns. Pioneers differences: the window is public
// (every seat sees every message), structured offers are binding and
// execute atomically through the engine, and the caps are the spec's
// own: max 3 negotiation rounds per turn, max 2 messages per seat per
// round, then the window closes whether or not a trade happened.
//
// At most one pending offer exists at a time. A proposal while one is
// pending is rejected: the table answers the open offer first
// (accept, reject, or counter), which keeps the negotiation legible
// and the mock deterministic.
//
// Chat is non-binding talk. A promise of a future trade is not
// enforced by the engine, and no trade moves resources except through
// a structured offer the engine validates and executes.

import type { PioneersGame } from '../engine/game.js';
import type { Hand } from '../engine/types.js';
import type { PioneersAgent } from './agent.js';
import { legalBankTrades, tradeIdeas } from './legal.js';
import { dispatchTradeWithBank, validateMessageText, validateOfferShape, validateRecipients } from './tools.js';
import { buildAttemptDiagnostic } from './types.js';
import type { AttemptDiagnostic, ChatMessage, PendingOffer, ToolResultRecord } from './types.js';

/** Max negotiation rounds per turn, per the spec. */
export const MAX_TRADE_ROUNDS = 3;

/** Max messages per seat per round, per the spec. */
export const MAX_MESSAGES_PER_SEAT_PER_ROUND = 2;

/** Token budget per seat per trading window (input + output). Charged
 *  only for round-trips that produced an accepted message, an executed
 *  structured trade action, or an end_trading signal. */
export const TRADE_BUDGET_PER_WINDOW = 6000;

/**
 * Consecutive fully-rejected turns (no accepted message, no executed
 * action, no end signal) before a seat is marked done for the window.
 * Rejections cost no budget, so without this a seat could burn
 * unlimited real provider calls on malformed messages.
 */
export const TRADE_MAX_STRIKES = 2;

/** One entry in the trade log, recorded in the end-of-game record. */
export type TradeLogKind =
  | 'window-open'
  | 'window-close'
  | 'message'
  | 'offer'
  | 'counter'
  | 'accept'
  | 'reject'
  | 'bank';

export interface TradeLogEntry {
  turn: number;
  round: number;
  seat: number;
  kind: TradeLogKind;
  fromSeat?: number;
  toSeat?: number | null;
  give?: Partial<Hand>;
  receive?: Partial<Hand>;
  rate?: number;
  text?: string;
  reason?: string;
}

/** Serializable TradeLedger state, for checkpointing. See
 *  TradeLedger.exportState/importState. */
export interface TradeLedgerState {
  gameId: string;
  messages: ChatMessage[];
  tradeLog: TradeLogEntry[];
  diagnostics: AttemptDiagnostic[];
  spend: Record<number, Record<number, number>>;
  tradeBudgetPerWindow: number;
  maxRounds: number;
  maxMessagesPerRound: number;
  seqCounter: number;
}

export class TradeLedger {
  readonly gameId: string;
  readonly messages: ChatMessage[] = [];
  readonly tradeLog: TradeLogEntry[] = [];
  /** Diagnostics for turns that produced no accepted message and no
   *  executed action: the silent-failure case, same as a failed vote. */
  readonly diagnostics: AttemptDiagnostic[] = [];
  /** spend[seatId][turn] = trade tokens charged to that seat that turn. */
  readonly spend: Record<number, Record<number, number>> = {};
  /** Effective window constants for this game (set by the first window). */
  tradeBudgetPerWindow: number = TRADE_BUDGET_PER_WINDOW;
  maxRounds: number = MAX_TRADE_ROUNDS;
  maxMessagesPerRound: number = MAX_MESSAGES_PER_SEAT_PER_ROUND;
  private seqCounter = 0;

  constructor(gameId?: string) {
    this.gameId = gameId ?? `game-${Date.now().toString(36)}`;
  }

  /** Serializable ledger state for checkpointing. Plain JSON. */
  exportState(): TradeLedgerState {
    return JSON.parse(
      JSON.stringify({
        gameId: this.gameId,
        messages: this.messages,
        tradeLog: this.tradeLog,
        diagnostics: this.diagnostics,
        spend: this.spend,
        tradeBudgetPerWindow: this.tradeBudgetPerWindow,
        maxRounds: this.maxRounds,
        maxMessagesPerRound: this.maxMessagesPerRound,
        seqCounter: this.seqCounter,
      }),
    ) as TradeLedgerState;
  }

  /** Restore ledger state captured by exportState(). Message sequence
   *  numbers continue from the checkpoint, so no seq is ever reused. */
  importState(state: TradeLedgerState): void {
    const copy = JSON.parse(JSON.stringify(state)) as TradeLedgerState;
    this.messages.splice(0, this.messages.length, ...copy.messages);
    this.tradeLog.splice(0, this.tradeLog.length, ...copy.tradeLog);
    this.diagnostics.splice(0, this.diagnostics.length, ...copy.diagnostics);
    for (const k of Object.keys(this.spend)) delete this.spend[Number(k)];
    Object.assign(this.spend, copy.spend);
    this.tradeBudgetPerWindow = copy.tradeBudgetPerWindow;
    this.maxRounds = copy.maxRounds;
    this.maxMessagesPerRound = copy.maxMessagesPerRound;
    this.seqCounter = copy.seqCounter;
  }

  recordMessage(m: Omit<ChatMessage, 'seq'>): ChatMessage {
    const rec: ChatMessage = { ...m, seq: this.seqCounter++ };
    this.messages.push(rec);
    return rec;
  }

  recordTrade(entry: TradeLogEntry): TradeLogEntry {
    const rec: TradeLogEntry = { ...entry };
    this.tradeLog.push(rec);
    return rec;
  }

  recordDiagnostic(d: AttemptDiagnostic): AttemptDiagnostic {
    this.diagnostics.push(d);
    return d;
  }

  recordSpend(seatId: number, turn: number, tokens: number): void {
    const r = (this.spend[seatId] ??= {});
    r[turn] = (r[turn] ?? 0) + tokens;
  }

  spendFor(seatId: number, turn: number): number {
    return this.spend[seatId]?.[turn] ?? 0;
  }

  /** Messages from one turn only, in order. The window is public, so
   *  every seat sees all of them. */
  messagesForTurn(turn: number): ChatMessage[] {
    return this.messages.filter((m) => m.turn === turn);
  }
}

export interface TradeSeat {
  seatId: number;
  agent: PioneersAgent;
}

export interface TradeEvents {
  /** A message was accepted into the ledger. */
  onTradeMessage?: (msg: ChatMessage) => void;
  /** Window opened/closed for a turn. */
  onTradeWindow?: (turn: number, open: boolean) => void;
  /** Validation outcome for a seat's trade tool call. */
  onTradeToolCall?: (seatId: number, name: string, ok: boolean, code?: string) => void;
  /** A trade log entry was recorded (offer, accept, reject, bank). */
  onTradeLog?: (entry: TradeLogEntry) => void;
}

export interface RunTradeWindowOpts {
  budgetPerSeat?: number;
  maxRounds?: number;
  maxMessagesPerRound?: number;
  maxStrikes?: number;
}

interface TradeTurnOutcome {
  /** The seat is done with this window. */
  finished: boolean;
  /** Whether the turn's tokens charge against the budget: true when the
   *  turn produced at least one accepted message, an executed structured
   *  action, or an end_trading signal. Fully-rejected (or empty) turns
   *  cost no budget. */
  charged: boolean;
  inputTokens: number;
  outputTokens: number;
}

interface WindowState {
  pendingOffer: PendingOffer | null;
  proposedThisWindow: boolean;
  closed: boolean;
  closeReason: string;
}

function canPay(game: PioneersGame, seat: number, hand: Partial<Hand>): boolean {
  const held = game.handOf(seat);
  return (Object.keys(hand) as Array<keyof Hand>).every((r) => held[r] >= (hand[r] ?? 0));
}

/**
 * One AI seat's turn in the window: a single provider round-trip, then
 * dispatch each tool call in order. send_message calls are validated
 * and recorded; at most one structured action executes per turn (the
 * rest are skipped); end_trading closes the window. Outcomes are
 * recorded back into the agent's history (transcript validity plus
 * rejection feedback).
 */
async function tradeTurn(
  game: PioneersGame,
  agent: PioneersAgent,
  seatId: number,
  activeSeat: number,
  round: number,
  messagesSentThisRound: number,
  state: WindowState,
  ledger: TradeLedger,
  events: TradeEvents,
  opts: Required<RunTradeWindowOpts>,
  attempt: number,
): Promise<TradeTurnOutcome> {
  const turn = game.getTurnNumber();
  const isActive = seatId === activeSeat;
  const view = game.seatView(seatId);
  const budgetRemaining = opts.budgetPerSeat - ledger.spendFor(seatId, turn);
  const result = await agent.tradeAct(view, ledger.messagesForTurn(turn), {
    round,
    maxRounds: opts.maxRounds,
    messagesSentThisRound,
    maxMessagesPerRound: opts.maxMessagesPerRound,
    budgetRemaining,
    pendingOffer: state.pendingOffer,
    tradeIdeas: isActive ? tradeIdeas(game, seatId) : [],
    bankTrades: isActive ? legalBankTrades(game, seatId) : [],
    proposedThisWindow: state.proposedThisWindow,
    isActivePlayer: isActive,
  });
  const { toolCalls, usage, text, stopReason } = result;
  const turnTokens = usage.inputTokens + usage.outputTokens;
  const results: ToolResultRecord[] = [];
  let finished = toolCalls.length === 0;
  let sawEnd = false;
  let acceptedAny = false;
  let executedAction = false;
  let sentThisTurn = messagesSentThisRound;
  const sent: ChatMessage[] = [];

  const recordTrade = (entry: TradeLogEntry): void => {
    ledger.recordTrade(entry);
    events.onTradeLog?.(entry);
  };

  let i = 0;
  for (; i < toolCalls.length; i++) {
    const tc = toolCalls[i] as { id: string; name: string; arguments: Record<string, unknown> };
    if (state.closed) {
      results.push({ toolCallId: tc.id, ok: false, summary: 'skipped: trading window is closed' });
      continue;
    }
    if (tc.name === 'end_trading') {
      if (!isActive) {
        results.push({ toolCallId: tc.id, ok: false, summary: 'rejected [engine]: only the active player may end the trading window' });
        i++;
        break;
      }
      results.push({ toolCallId: tc.id, ok: true, summary: 'ok: closing the trading window' });
      sawEnd = true;
      finished = true;
      state.closed = true;
      state.closeReason = `ended by seat ${seatId}`;
      i++;
      break;
    }
    if (tc.name === 'send_message') {
      if (sentThisTurn >= opts.maxMessagesPerRound) {
        events.onTradeToolCall?.(seatId, 'send_message', false, 'bad_args');
        results.push({
          toolCallId: tc.id,
          ok: false,
          summary: `rejected [bad_args]: at most ${opts.maxMessagesPerRound} messages per seat per round`,
        });
        i++;
        break;
      }
      const textCheck = validateMessageText(tc.arguments.text);
      const recipCheck = validateRecipients(tc.arguments.recipients);
      const failed = !textCheck.ok ? textCheck : !recipCheck.ok ? recipCheck : null;
      if (failed) {
        events.onTradeToolCall?.(seatId, 'send_message', false, failed.code);
        results.push({ toolCallId: tc.id, ok: false, summary: `rejected [${failed.code}]: ${failed.error}` });
        i++;
        break;
      }
      acceptedAny = true;
      sentThisTurn += 1;
      const msg = ledger.recordMessage({
        turn,
        round,
        senderId: seatId,
        text: (textCheck as { ok: true; text: string }).text,
        tokens: 0, // filled below once charging is decided
      });
      sent.push(msg);
      events.onTradeMessage?.(msg);
      events.onTradeToolCall?.(seatId, 'send_message', true);
      results.push({ toolCallId: tc.id, ok: true, summary: 'ok: sent message' });
      continue;
    }
    if (executedAction) {
      results.push({ toolCallId: tc.id, ok: false, summary: 'skipped: one structured action per turn' });
      continue;
    }
    if (tc.name === 'propose_trade') {
      if (!isActive) {
        events.onTradeToolCall?.(seatId, 'propose_trade', false, 'engine');
        results.push({ toolCallId: tc.id, ok: false, summary: 'rejected [engine]: only the active player may propose a trade' });
        i++;
        break;
      }
      if (state.pendingOffer) {
        events.onTradeToolCall?.(seatId, 'propose_trade', false, 'engine');
        results.push({ toolCallId: tc.id, ok: false, summary: 'rejected [engine]: an offer is already pending, wait for an answer first' });
        i++;
        break;
      }
      const shape = validateOfferShape(tc.arguments.give, tc.arguments.receive);
      if (!shape.ok) {
        events.onTradeToolCall?.(seatId, 'propose_trade', false, shape.code);
        results.push({ toolCallId: tc.id, ok: false, summary: `rejected [${shape.code}]: ${shape.error}` });
        i++;
        break;
      }
      const toSeat = tc.arguments.to_seat;
      if (toSeat !== null && (typeof toSeat !== 'number' || !Number.isInteger(toSeat) || toSeat < 0 || toSeat > 2 || toSeat === seatId)) {
        events.onTradeToolCall?.(seatId, 'propose_trade', false, 'bad_args');
        results.push({ toolCallId: tc.id, ok: false, summary: 'rejected [bad_args]: propose_trade.to_seat must be another seat id or null' });
        i++;
        break;
      }
      if (!canPay(game, seatId, shape.give)) {
        events.onTradeToolCall?.(seatId, 'propose_trade', false, 'engine');
        results.push({ toolCallId: tc.id, ok: false, summary: 'rejected [engine]: you cannot give more than you hold' });
        i++;
        break;
      }
      state.pendingOffer = {
        fromSeat: seatId,
        toSeat: toSeat as number | null,
        give: shape.give,
        receive: shape.receive,
        round,
        kind: 'offer',
      };
      state.proposedThisWindow = true;
      executedAction = true;
      events.onTradeToolCall?.(seatId, 'propose_trade', true);
      recordTrade({ turn, round, seat: seatId, kind: 'offer', fromSeat: seatId, toSeat: toSeat as number | null, give: shape.give, receive: shape.receive });
      results.push({ toolCallId: tc.id, ok: true, summary: 'ok: offer proposed' });
      continue;
    }
    if (tc.name === 'counter_trade') {
      if (isActive) {
        events.onTradeToolCall?.(seatId, 'counter_trade', false, 'engine');
        results.push({ toolCallId: tc.id, ok: false, summary: 'rejected [engine]: the active player answers a counter with accept_trade or reject_trade, not a counter of its own' });
        i++;
        break;
      }
      if (!state.pendingOffer) {
        events.onTradeToolCall?.(seatId, 'counter_trade', false, 'engine');
        results.push({ toolCallId: tc.id, ok: false, summary: 'rejected [engine]: no offer is pending to counter' });
        i++;
        break;
      }
      if (state.pendingOffer.fromSeat === seatId) {
        events.onTradeToolCall?.(seatId, 'counter_trade', false, 'engine');
        results.push({ toolCallId: tc.id, ok: false, summary: 'rejected [engine]: you cannot counter your own offer' });
        i++;
        break;
      }
      if (state.pendingOffer.toSeat !== null && state.pendingOffer.toSeat !== seatId) {
        events.onTradeToolCall?.(seatId, 'counter_trade', false, 'engine');
        results.push({ toolCallId: tc.id, ok: false, summary: 'rejected [engine]: this offer is addressed to another seat' });
        i++;
        break;
      }
      const shape = validateOfferShape(tc.arguments.give, tc.arguments.receive);
      if (!shape.ok) {
        events.onTradeToolCall?.(seatId, 'counter_trade', false, shape.code);
        results.push({ toolCallId: tc.id, ok: false, summary: `rejected [${shape.code}]: ${shape.error}` });
        i++;
        break;
      }
      if (!canPay(game, seatId, shape.give)) {
        events.onTradeToolCall?.(seatId, 'counter_trade', false, 'engine');
        results.push({ toolCallId: tc.id, ok: false, summary: 'rejected [engine]: you cannot give more than you hold' });
        i++;
        break;
      }
      state.pendingOffer = {
        fromSeat: seatId,
        toSeat: activeSeat,
        give: shape.give,
        receive: shape.receive,
        round,
        kind: 'counter',
      };
      executedAction = true;
      events.onTradeToolCall?.(seatId, 'counter_trade', true);
      recordTrade({ turn, round, seat: seatId, kind: 'counter', fromSeat: seatId, toSeat: activeSeat, give: shape.give, receive: shape.receive });
      results.push({ toolCallId: tc.id, ok: true, summary: 'ok: counter-offer proposed' });
      continue;
    }
    if (tc.name === 'accept_trade') {
      const offer = state.pendingOffer;
      if (!offer) {
        events.onTradeToolCall?.(seatId, 'accept_trade', false, 'engine');
        results.push({ toolCallId: tc.id, ok: false, summary: 'rejected [engine]: no offer is pending to accept' });
        i++;
        break;
      }
      if (offer.fromSeat === seatId) {
        events.onTradeToolCall?.(seatId, 'accept_trade', false, 'engine');
        results.push({ toolCallId: tc.id, ok: false, summary: 'rejected [engine]: you cannot accept your own offer' });
        i++;
        break;
      }
      if (offer.toSeat !== null && offer.toSeat !== seatId) {
        events.onTradeToolCall?.(seatId, 'accept_trade', false, 'engine');
        results.push({ toolCallId: tc.id, ok: false, summary: 'rejected [engine]: this offer is addressed to another seat' });
        i++;
        break;
      }
      // The exchange, from the active player's side: the active player
      // is always one party (proposer of an offer, addressee of a
      // counter). tradeWithPlayer requires the giver to be the current
      // player, so the active side is the giver argument.
      const otherSeat = offer.fromSeat === activeSeat ? seatId : offer.fromSeat;
      const activeGives = offer.fromSeat === activeSeat ? offer.give : offer.receive;
      const activeReceives = offer.fromSeat === activeSeat ? offer.receive : offer.give;
      if (!canPay(game, activeSeat, activeGives) || !canPay(game, otherSeat, activeReceives)) {
        events.onTradeToolCall?.(seatId, 'accept_trade', false, 'engine');
        results.push({ toolCallId: tc.id, ok: false, summary: 'rejected [engine]: one side can no longer pay this offer' });
        i++;
        break;
      }
      try {
        game.tradeWithPlayer(activeSeat, otherSeat, activeGives, activeReceives);
      } catch (e) {
        events.onTradeToolCall?.(seatId, 'accept_trade', false, 'engine');
        results.push({ toolCallId: tc.id, ok: false, summary: `rejected [engine]: ${e instanceof Error ? e.message : String(e)}` });
        i++;
        break;
      }
      state.pendingOffer = null;
      executedAction = true;
      events.onTradeToolCall?.(seatId, 'accept_trade', true);
      recordTrade({ turn, round, seat: seatId, kind: 'accept', fromSeat: offer.fromSeat, toSeat: offer.toSeat, give: offer.give, receive: offer.receive });
      results.push({ toolCallId: tc.id, ok: true, summary: 'ok: trade executed' });
      continue;
    }
    if (tc.name === 'reject_trade') {
      const offer = state.pendingOffer;
      if (!offer) {
        events.onTradeToolCall?.(seatId, 'reject_trade', false, 'engine');
        results.push({ toolCallId: tc.id, ok: false, summary: 'rejected [engine]: no offer is pending to reject' });
        i++;
        break;
      }
      const isParty = offer.fromSeat === seatId || offer.toSeat === null || offer.toSeat === seatId;
      if (!isParty) {
        events.onTradeToolCall?.(seatId, 'reject_trade', false, 'engine');
        results.push({ toolCallId: tc.id, ok: false, summary: 'rejected [engine]: this offer is not addressed to you' });
        i++;
        break;
      }
      state.pendingOffer = null;
      executedAction = true;
      events.onTradeToolCall?.(seatId, 'reject_trade', true);
      recordTrade({ turn, round, seat: seatId, kind: 'reject', fromSeat: offer.fromSeat, toSeat: offer.toSeat, give: offer.give, receive: offer.receive });
      results.push({ toolCallId: tc.id, ok: true, summary: 'ok: offer rejected' });
      continue;
    }
    if (tc.name === 'trade_with_bank') {
      if (!isActive) {
        events.onTradeToolCall?.(seatId, 'trade_with_bank', false, 'engine');
        results.push({ toolCallId: tc.id, ok: false, summary: 'rejected [engine]: only the active player may trade with the bank' });
        i++;
        break;
      }
      const dispatch = dispatchTradeWithBank(game, seatId, tc.arguments);
      events.onTradeToolCall?.(seatId, 'trade_with_bank', dispatch.ok, dispatch.ok ? undefined : dispatch.code);
      if (dispatch.ok) {
        executedAction = true;
        const rate = game.portRate(seatId, tc.arguments.give_resource as keyof Hand);
        recordTrade({
          turn,
          round,
          seat: seatId,
          kind: 'bank',
          give: { [tc.arguments.give_resource as string]: rate } as Partial<Hand>,
          receive: { [tc.arguments.receive_resource as string]: 1 } as Partial<Hand>,
          rate,
        });
        results.push({ toolCallId: tc.id, ok: true, summary: dispatch.summary });
      } else {
        results.push({ toolCallId: tc.id, ok: false, summary: `rejected [${dispatch.code}]: ${dispatch.error}` });
        i++;
        break;
      }
      continue;
    }
    results.push({
      toolCallId: tc.id,
      ok: false,
      summary: `rejected [unknown_tool]: "${tc.name}" is not available here`,
    });
    i++;
    break;
  }
  for (; i < toolCalls.length; i++) {
    const tc = toolCalls[i] as { id: string };
    results.push({ toolCallId: tc.id, ok: false, summary: 'skipped: not attempted' });
  }
  agent.recordToolResults(results);

  const charged = acceptedAny || executedAction || sawEnd;
  if (charged) {
    for (const m of sent) m.tokens = turnTokens;
  }
  if (!charged) {
    // Silent or rejected turn: diagnose it the same way as a failed
    // vote, so a seat that keeps talking without ever sending a message
    // is visible in the record instead of just burning strikes.
    const rejected = results.find((r) => !r.ok);
    ledger.recordDiagnostic(
      buildAttemptDiagnostic({
        step: 'trade',
        turn,
        seatId,
        attempt,
        model: agent.getModel(),
        expectedTool: 'send_message',
        text,
        toolCalls,
        finishReason: stopReason,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        maxTokens: result.maxTokens,
        ...(rejected
          ? {
              dispatchCode: rejected.summary.includes('[bad_args]') ? 'bad_args' : 'rejected',
              dispatchError: rejected.summary,
            }
          : {}),
      }),
    );
  }
  return { finished, charged, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
}

/**
 * Run one trading window for the current turn. Seats speak round-robin
 * in seat order (active first, then the others). A seat's turn ends when
 * it ends the window (active only), sends nothing, exhausts its budget,
 * hits the strike limit, or the round cap is reached. The window closes
 * after MAX_TRADE_ROUNDS rounds whether or not a trade happened.
 */
export async function runTradingWindow(
  game: PioneersGame,
  seats: TradeSeat[],
  ledger: TradeLedger,
  events: TradeEvents = {},
  opts: RunTradeWindowOpts = {},
): Promise<void> {
  const full: Required<RunTradeWindowOpts> = {
    budgetPerSeat: opts.budgetPerSeat ?? TRADE_BUDGET_PER_WINDOW,
    maxRounds: opts.maxRounds ?? MAX_TRADE_ROUNDS,
    maxMessagesPerRound: opts.maxMessagesPerRound ?? MAX_MESSAGES_PER_SEAT_PER_ROUND,
    maxStrikes: opts.maxStrikes ?? TRADE_MAX_STRIKES,
  };
  const turn = game.getTurnNumber();
  const activeSeat = game.getCurrentPlayer();
  ledger.tradeBudgetPerWindow = full.budgetPerSeat;
  ledger.maxRounds = full.maxRounds;
  ledger.maxMessagesPerRound = full.maxMessagesPerRound;

  const order = [activeSeat, ...[0, 1, 2].filter((s) => s !== activeSeat)];
  const state: WindowState = { pendingOffer: null, proposedThisWindow: false, closed: false, closeReason: 'rounds exhausted' };
  ledger.recordTrade({ turn, round: 0, seat: activeSeat, kind: 'window-open' });
  events.onTradeWindow?.(turn, true);
  try {
    const done = new Set<number>();
    const attempts = new Map<number, number>();
    const strikes = new Map<number, number>();
    for (let round = 1; round <= full.maxRounds; round++) {
      if (state.closed) break;
      const sentThisRound = new Map<number, number>();
      for (const seatId of order) {
        if (state.closed) break;
        if (done.has(seatId)) continue;
        const seat = seats.find((s) => s.seatId === seatId);
        if (!seat) throw new Error(`No agent configured for seat ${seatId}.`);
        if (ledger.spendFor(seatId, turn) >= full.budgetPerSeat) {
          done.add(seatId); // budget exhausted: silent for the rest of the window
          continue;
        }
        const attempt = (attempts.get(seatId) ?? 0) + 1;
        attempts.set(seatId, attempt);
        const turnOutcome = await tradeTurn(
          game,
          seat.agent,
          seatId,
          activeSeat,
          round,
          sentThisRound.get(seatId) ?? 0,
          state,
          ledger,
          events,
          full,
          attempt,
        );
        // Count messages this seat sent this round, for the cap.
        const sent = ledger.messagesForTurn(turn).filter((m) => m.round === round && m.senderId === seatId).length;
        sentThisRound.set(seatId, sent);
        if (turnOutcome.charged) {
          const t = turnOutcome.inputTokens + turnOutcome.outputTokens;
          ledger.recordSpend(seatId, turn, t);
          seat.agent.chargeTrade(turnOutcome.inputTokens, turnOutcome.outputTokens);
          strikes.set(seatId, 0);
        } else {
          const s = (strikes.get(seatId) ?? 0) + 1;
          strikes.set(seatId, s);
          if (s >= full.maxStrikes) done.add(seatId);
        }
        if (turnOutcome.finished) done.add(seatId);
      }
    }
    if (!state.closed) state.closeReason = 'rounds exhausted';
  } finally {
    ledger.recordTrade({ turn, round: full.maxRounds, seat: activeSeat, kind: 'window-close', reason: state.closeReason });
    events.onTradeWindow?.(turn, false);
  }
}
