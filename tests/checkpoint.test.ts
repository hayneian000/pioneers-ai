// Checkpointing and resume tests: RNG state round-trip, game
// snapshot/restore, agent-history and ledger round-trips, checkpoint
// writing during a mock game, signal-handler saving, and a mock
// kill-and-resume that must finish with the same record as an
// uninterrupted mock run. No network, no LLM calls.
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { PioneersGame } from '../src/engine/game.js';
import { SeededRng, hashSeed, mulberry32 } from '../src/engine/rng.js';
import { PioneersAgent } from '../src/agents/agent.js';
import { MockProvider } from '../src/agents/mock.js';
import { TradeLedger } from '../src/agents/trading.js';
import { runGame, runGameFrom } from '../src/agents/driver.js';
import {
  buildCheckpoint,
  buildCheckpointSummary,
  restoreGame,
  restoreLedger,
  remainingFuseUsd,
  installCheckpointSignalHandlers,
  type GameCheckpoint,
} from '../src/agents/checkpoint.js';
import { legalSetupPlacements } from '../src/agents/legal.js';
import { setupGame, makeSeats, advanceToTradeBuild, advanceTurns } from './helpers.js';

describe('RNG state round-trip', () => {
  it('restores the exact draw sequence after a mid-stream capture', () => {
    const a = new SeededRng('rng-checkpoint');
    const first = Array.from({ length: 50 }, () => a.float());
    const state = a.getState();
    const expected = Array.from({ length: 50 }, () => a.float());
    const b = new SeededRng('rng-checkpoint');
    b.setState(state);
    expect(Array.from({ length: 50 }, () => b.float())).toEqual(expected);
    // The captured draws themselves are unchanged by the capture.
    expect(first).toHaveLength(50);
    expect(expected).not.toEqual(first);
  });

  it('keeps the same sequence for a given seed as the closure version', () => {
    const fromClass = new SeededRng('rng-sequence');
    const fromFn = mulberry32(hashSeed('rng-sequence'));
    expect(Array.from({ length: 20 }, () => fromClass.float())).toEqual(
      Array.from({ length: 20 }, () => fromFn()),
    );
  });

  it('setState masks to uint32', () => {
    const rng = new SeededRng('rng-mask');
    rng.setState(-1);
    expect(rng.getState()).toBe(0xffffffff);
  });
});

describe('game snapshot and restore', () => {
  it('rebuilds the same game, board, deck, and future dice', () => {
    const game = setupGame('snapshot-1');
    advanceTurns(game, 5);
    advanceToTradeBuild(game);
    game.endTurn();
    const hashBefore = game.boardHash();
    const deckBefore = game.snapshot().deck;
    const snap = game.snapshot();
    const restored = PioneersGame.restore(snap);
    expect(restored.boardHash()).toBe(hashBefore);
    expect(restored.snapshot().deck).toEqual(deckBefore);
    expect(restored.record()).toEqual(game.record());
    // Future draws match: same dice on both copies.
    const diceA = game.rollDice();
    const diceB = restored.rollDice();
    expect(diceB).toEqual(diceA);
  });

  it('regenerates the same random board from the seed on restore', () => {
    const game = new PioneersGame({ seed: 'snapshot-random-board' });
    const snap = game.snapshot();
    const restored = PioneersGame.restore(snap);
    expect(restored.boardHash()).toBe(game.boardHash());
    expect(restored.record().board).toEqual(game.record().board);
  });

  it('captures hands, dev cards, robber, holders, and VP trace', () => {
    const game = setupGame('snapshot-2');
    game.grantResources(0, { wood: 5, brick: 5, sheep: 5, wheat: 5, ore: 5 });
    advanceToTradeBuild(game);
    game.buyDevCard(0);
    const snap = game.snapshot();
    expect(snap.players[0]?.devCards).toHaveLength(1);
    expect(snap.deck).toHaveLength(24);
    expect(snap.nextDevCardId).toBe(2);
    const restored = PioneersGame.restore(snap);
    expect(restored.devCardsOf(0)).toEqual(game.devCardsOf(0));
    expect(restored.getDevDeckRemaining()).toBe(24);
    expect(restored.record().vpTrace).toEqual(game.record().vpTrace);
  });

  it('rejects an unknown snapshot version', () => {
    const game = setupGame('snapshot-3');
    const snap = game.snapshot();
    expect(() => PioneersGame.restore({ ...snap, version: 99 as 1 })).toThrow('Unknown game snapshot version');
  });
});

describe('agent history round-trip', () => {
  it('exports and imports history and usage, and keeps acting', async () => {
    const game = setupGame('agent-roundtrip');
    const agent = new PioneersAgent({
      seatId: 0,
      provider: new MockProvider(),
      model: 'mock-seat-0',
      getApiKey: () => null,
    });
    const view = game.seatView(0);
    await agent.setupAct(view, legalSetupPlacements(game, 0), 1);
    agent.recordToolResults([{ toolCallId: 'mock-call-1', ok: true, summary: 'ok: placed' }]);
    await agent.buildAct(view, { builds: [], bankTrades: [], playableDevCards: [], devCardPlayedThisTurn: false });
    const state = agent.exportState();
    expect(state.history.length).toBeGreaterThan(0);
    expect(state.totalUsage.calls).toBe(2);

    const revived = new PioneersAgent({
      seatId: 0,
      provider: new MockProvider(),
      model: 'mock-seat-0',
      getApiKey: () => null,
    });
    revived.importState(state);
    expect(revived.exportState()).toEqual(state);
    expect(revived.usage.calls).toBe(2);
    // The revived seat keeps acting and its usage keeps accumulating.
    const act = await revived.setupAct(view, legalSetupPlacements(game, 0), 1);
    expect(act.toolCalls.length).toBeGreaterThan(0);
    expect(revived.usage.calls).toBe(3);
  });
});

describe('ledger round-trip', () => {
  it('exports and imports messages, log, spend, and seq without reuse', () => {
    const ledger = new TradeLedger('ledger-roundtrip');
    ledger.recordMessage({ turn: 0, round: 1, senderId: 0, text: 'hello', tokens: 120 });
    ledger.recordMessage({ turn: 0, round: 1, senderId: 1, text: 'hi', tokens: 130 });
    ledger.recordTrade({ turn: 0, round: 1, seat: 0, kind: 'offer', fromSeat: 0, toSeat: 1, give: { wood: 1 }, receive: { brick: 1 } });
    ledger.recordSpend(0, 0, 250);
    const state = ledger.exportState();
    const revived = new TradeLedger('ledger-roundtrip');
    revived.importState(state);
    expect(revived.exportState()).toEqual(state);
    const next = revived.recordMessage({ turn: 0, round: 2, senderId: 0, text: 'again', tokens: 0 });
    expect(next.seq).toBe(2);
  });
});

describe('checkpoint writing during a mock game', () => {
  it('writes a checkpoint every 10 turns with a full, serializable state', async () => {
    const game = new PioneersGame({ seed: 'checkpoint-write' });
    const holder: { current: GameCheckpoint | null } = { current: null };
    const seen: GameCheckpoint[] = [];
    const result = await runGame(game, makeSeats(), {}, {
      checkpointEveryTurns: 10,
      checkpointHolder: holder,
      onCheckpoint: (cp) => {
        seen.push(cp);
      },
      fuseLimitUsd: 2,
    });
    expect(result.record.winner).not.toBeNull();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.map((cp) => cp.turn)).toEqual(seen.map((cp) => cp.turn).filter((t) => t % 10 === 0));
    const cp = seen[0] as GameCheckpoint;
    expect(cp.version).toBe(1);
    expect(cp.kind).toBe('pioneers-checkpoint');
    expect(cp.gameId).toBe(game.gameId);
    expect(cp.seats).toHaveLength(3);
    expect(cp.seats.map((s) => s.seatId)).toEqual([0, 1, 2]);
    expect(cp.fuseLimitUsd).toBe(2);
    expect(cp.spentUsd).toBe(0);
    expect(remainingFuseUsd(cp)).toBe(2);
    // JSON round trip: the checkpoint is plain data, safe to write.
    expect(JSON.parse(JSON.stringify(cp)) as GameCheckpoint).toEqual(cp);
    expect(holder.current).toEqual(seen[seen.length - 1]);
    const summary = buildCheckpointSummary(cp);
    expect(summary.gameId).toBe(game.gameId);
    expect(summary.turn).toBe(10);
  });

  it('buildCheckpoint sums spent cost from usage', () => {
    const game = setupGame('checkpoint-cost');
    const ledger = new TradeLedger(game.gameId);
    const seats = makeSeats();
    const u0 = (seats[0] as { agent: PioneersAgent }).agent.usage;
    const u1 = (seats[1] as { agent: PioneersAgent }).agent.usage;
    const u2 = (seats[2] as { agent: PioneersAgent }).agent.usage;
    const cp = buildCheckpoint({
      game,
      ledger,
      seats,
      usage: {
        0: { ...u0, costUsd: 0.5 },
        1: { ...u1, costUsd: 0.25 },
        2: { ...u2, costUsd: 0 },
      },
      fallbacks: [],
      attemptDiagnostics: [],
      costNote: 'test',
      fuseLimitUsd: 2,
    });
    expect(cp.spentUsd).toBeCloseTo(0.75);
    expect(remainingFuseUsd(cp)).toBeCloseTo(1.25);
  });
});

describe('mock kill-and-resume', () => {
  it('finishes with the same record as an uninterrupted mock run', async () => {
    const seed = 'checkpoint-kill-resume';
    // Uninterrupted reference run.
    const reference = await runGame(new PioneersGame({ seed }), makeSeats());

    // Killed run: the checkpoint callback throws once the turn-10
    // checkpoint is written, simulating a SIGTERM mid-game.
    const holder: { current: GameCheckpoint | null } = { current: null };
    let killed: unknown = null;
    try {
      await runGame(new PioneersGame({ seed }), makeSeats(), {}, {
        checkpointEveryTurns: 10,
        checkpointHolder: holder,
        onCheckpoint: (cp) => {
          if (cp.turn >= 10) throw new Error('simulated kill at turn 10');
        },
      });
    } catch (err) {
      killed = err;
    }
    expect(killed).toBeInstanceOf(Error);
    const cp = holder.current;
    expect(cp).not.toBeNull();
    expect(cp?.turn).toBe(10);

    // Resume from the checkpoint with fresh providers and restored state.
    const game = restoreGame(cp as GameCheckpoint);
    const ledger = restoreLedger(cp as GameCheckpoint);
    const seats = (cp as GameCheckpoint).seats.map((s) => {
      const agent = new PioneersAgent({
        seatId: s.seatId,
        provider: new MockProvider(),
        model: s.model,
        getApiKey: () => null,
      });
      agent.importState(s.agent);
      return { seatId: s.seatId, model: s.modelLabel, agent };
    });
    const resumed = await runGameFrom(game, seats, {}, {
      ledger,
      initialFallbacks: (cp as GameCheckpoint).fallbacks,
      initialDiagnostics: (cp as GameCheckpoint).attemptDiagnostics,
    });
    expect(resumed.record.winner).toBe(reference.record.winner);
    expect(resumed.record.winReason).toBe(reference.record.winReason);
    expect(resumed.record.turns).toBe(reference.record.turns);
    expect(resumed.record).toEqual(reference.record);
  });

  it('runGameFrom refuses a game that is not at a turn boundary', async () => {
    const game = setupGame('resume-refuse');
    advanceToTradeBuild(game);
    await expect(runGameFrom(game, makeSeats())).rejects.toThrow('Cannot resume mid-turn');
    const fresh = new PioneersGame({ seed: 'resume-refuse-2' });
    await expect(runGameFrom(fresh, makeSeats())).rejects.toThrow('Cannot resume a game in phase setup');
  });
});

describe('signal-handler saving', () => {
  it('installs and uninstalls handlers without exiting', () => {
    const before = process.listenerCount('SIGTERM');
    const uninstall = installCheckpointSignalHandlers(() => {});
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);
    uninstall();
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });

  it('refuses a second install while handlers are live', () => {
    const uninstall = installCheckpointSignalHandlers(() => {});
    expect(() => installCheckpointSignalHandlers(() => {})).toThrow('already installed');
    uninstall();
  });

  it('saves synchronously on SIGTERM in a child process, then exits 0', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pioneers-signal-'));
    const outFile = join(dir, 'saved.json');
    const child = spawn(join(process.cwd(), 'node_modules', '.bin', 'vite-node'), ['tests/signal-child.ts', outFile], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    // Wait for the child to print ready, then signal it.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('child never became ready')), 60000);
      const check = (): void => {
        if (stdout.includes('ready')) {
          clearTimeout(timer);
          resolve();
        } else {
          setTimeout(check, 100);
        }
      };
      check();
    });
    child.kill('SIGTERM');
    const code = await new Promise<number | null>((resolve) => child.on('exit', (c) => resolve(c)));
    expect(code).toBe(0);
    expect(existsSync(outFile)).toBe(true);
    expect(JSON.parse(readFileSync(outFile, 'utf-8'))).toEqual({ saved: true, signal: 'handled' });
  }, 90000);
});
