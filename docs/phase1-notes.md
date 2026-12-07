# Phase 1 notes

Date: Dec 6, 2026. Engine only. No agents, no site, no demo, no spend.

## What was built

- `src/engine/rng.ts` - seeded RNG (FNV-1a hash plus mulberry32),
  one stream per game: board shuffle, then deck shuffle, then dice
  and random steals in action order.
- `src/engine/board.ts` - hex coords (radius 2, 19 hexes), vertex and
  edge graph derived from shared 2D corner positions, seeded terrain
  and number shuffle with the 6/8 non-adjacency rule, 9 fixed ports,
  Longest Road path search.
- `src/engine/game.ts` - `PioneersGame`: setup snake draft, dice and
  production, robber and discards, structured trades, bank and port
  trades, building, dev cards, Longest Road and Largest Army, win
  check at 10 VP, turn fuse, per-seat views, full game record.
- `src/engine/types.ts` - resources, terrains, dev cards, hands,
  board types, events, seat views, records, costs, constants.
- `tests/board.test.ts` - board counts, 6/8 rule over 50 seeds,
  reproducibility, 54 vertices and 72 edges, ports, Longest Road.
- `tests/engine.test.ts` - setup, dice, robber, trades, building,
  all dev card effects, titles, win and fuse, view isolation.
- `tests/game.test.ts` - a full scripted game to a winner, and a
  reproducibility check running the same script twice.

## Decisions and spec ambiguities

The spec left these points open. Each decision below is what the
engine does, so Phase 2 can rely on it or ask Ian to change it.

1. **Board geometry is derived, not hardcoded.** Vertices and edges
   come from shared 2D corner positions of pointy-top hexes. The
   first prototype produced 56 vertices and 76 edges because a
   toFixed(6) dedup key split -0.000000 from 0.000000. Rounding
   coordinates with Math.round(x * 1e6) normalises -0 to 0 and gives
   the correct 54 vertices and 72 edges, with 30 coastal edges.
2. **Ports are fixed to 9 evenly spaced coastal edges.** Coastal
   edges are sorted by angle around the centre, ports sit at indices
   0, 3, 7, 10, 14, 17, 20, 24, 27, with kinds in order generic,
   wood, generic, brick, generic, sheep, generic, wheat, ore. This
   is a standard-like ring, not the official Catan port placement,
   which depends on board rotation. Ports stay fixed while terrain
   and numbers are shuffled.
3. **Robber may move to the desert.** The spec text is ambiguous
   ("any hex other than the desert, or any hex except its current
   hex"). The task text says a different hex, so the engine allows
   any hex except the current one, including the desert.
4. **A robber move must name a victim when one is stealable.** If
   any other player with cards has a settlement or city adjacent to
   the new robber hex, the caller must pick one. A null victim is
   only allowed when no such player exists. This applies to 7s and
   to Knights alike.
5. **Win is checked for the current player only.** A player wins by
   reaching 10 VP on their own turn. Only the acting player can gain
   VP from an action (building, buying a VP card, taking a title),
   so checking the current player is enough, and it matches the
   official rule that you win on your turn. The check runs after
   every VP-changing action.
6. **Longest Road paths never reuse a vertex.** The search is a
   simple path over edges, and it may end at an opponent settlement
   vertex but never passes through one. This can undercount a road
   that loops back through a vertex it already visited, which the
   official rules arguably count. No Phase 1 test hits that shape,
   and the simple-path reading is the common one.
7. **Road placement connectivity ignores opponent settlements.**
   A new road counts as connected if it touches your settlement,
   city, or road, even if the shared vertex holds an opponent
   settlement. Only Longest Road continuity is broken by opponent
   settlements, not placement.
8. **Setup settlement needs a resource hex, not a specific one.**
   The spec says adjacent to at least one resource hex. Any
   non-desert adjacent hex qualifies, even a low-production one.
9. **Road Building validates both roads before placing either.**
   If the second road is not connected (including via the first
   road just placed), no road is placed. But the card is removed
   before the effect runs (see item 10), so a failed Road Building
   still consumes the card. Phase 2 should validate both road
   edges before calling playDevCard.
10. **Dev card play order: the card is removed before its effect
    runs.** A Knight that fails its robber validation therefore
    still consumes the card and the one-card-per-turn flag. This
    matches the "play it and it is gone" reading, but Phase 2
    should validate the robber target before calling playDevCard.
11. **VP cards count the moment they are bought.** Buying the 5th
    VP card that takes a player to 10 VP wins immediately on that
    turn. VP cards are never played.
12. **Only one dev card per turn, VP cards excluded from play.**
    The flag is set when any non-VP card is played and cleared at
    end of turn. Buying any number of cards per turn is allowed.
13. **The turn fuse winner uses true VP, including hidden VP
    cards.** Tiebreaks are most cities, then most settlements,
    then longest road length. A fuse win is flagged in the record
    and is not a clean win.
14. **Turn numbers count completed player-turns.** Turn 0 is the
    first player turn. The fuse fires when turnNumber reaches
    maxTurns (default 150) at endTurn, after 150 player-turns.
15. **The RNG stream order is fixed: board, then deck, then play.**
    Board terrain shuffle, then number shuffles until the 6/8 rule
    passes, then deck shuffle, then dice and steals. Anything that
    consumes RNG in a different order changes later dice. Tests
    must not interleave extra RNG draws.
16. **`record()` is internal while the game is live.** It returns
    the full record, including hands and dev card types, even
    before the game ends. Callers must not show it to seats. Use
    `seatView()` for prompts. After the game ends, the record is
    public, as the spec requires.
17. **`grantResources()` is a test harness helper, not a rule.**
    It adds resources without an event and without consuming RNG.
    The Phase 2 driver must never call it.
18. **Fixed board exists for tests and debugging only.** Live
    games use the seeded random board. The fixed board puts the
    desert on the centre hex and uses a fixed terrain and number
    order that passes the 6/8 rule.

## Not in Phase 1

- Agent driver, trading window and chat, providers, token budgets,
  cost accounting. Trading here is validation plus execution only.
- Record aggregator, leaderboard, moments, site data, demo.
- Any GitHub repo or push. Ian creates the repo later.

## Open for Phase 2

- Robber-block production is not directly exercised by a forced
  dice roll in Phase 1 tests: no test forces the robber hex number
  to come up after the robber moves there. `produce()` skips the
  robber hex, the Knight test moves the robber, and production
  tests cover normal gains, but a seeded roll sequence in Phase 2
  should cover the blocked case end to end.
- Longest Road through a revisited vertex (item 6) is untested and
  may need a ruling if a real game produces that shape.
- The trade negotiation rounds and the 3-round window cap from the
  spec belong to the driver, not the engine, and are not enforced
  here.
