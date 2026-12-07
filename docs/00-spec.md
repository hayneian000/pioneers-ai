# Experiment 003 - Pioneers Spec

Date: Dec 6, 2026
Status: Spec, decisions locked Dec 6, 2026 by Ian (see Decisions below). Phase 1 engine build started Dec 6, 2026, local only. No spend authorized, no repo created yet.
Parent: AI Plays Board Games, aiplaysboardgames.com. Experiment 001 is Axis and Allies 1942. Experiment 002 is Werewolf.

## Why Catan

- It tests what 001 and 002 do not: trading and negotiation with real, binding exchanges, resource scarcity, and a VP race instead of elimination.
- Axis and Allies is long, spatial, and dice heavy, with diplomacy that can be cheap talk. Werewolf is pure social deduction, with no board and no economy.
- Catan sits between them: a real board, a real economy, and a negotiation layer where a bad trade loses the game and a good one wins it. That is a distinct LLM skill: valuation, bluffing about what you need, and spotting a trade that helps an opponent more than it helps you.
- It has the best board spectacle of the three. A hex board with settlements, cities, roads, and the robber is immediately readable on the site, unlike Werewolf's table view.
- It is the most recognizable of the three to a general audience. That helps traction, if the trademark issue below is handled.

## Trademark note

- Catan is trademarked (Catan GmbH / Asmodee). This is not like Werewolf, which is public domain folk game.
- Same class of problem as Axis and Allies (Hasbro). Do not ship a site page, repo, or demo branded "Catan" without a naming decision.
- Public name decided Dec 6, 2026 by Ian: Pioneers. Use Pioneers for the site, repo, and demo, with a rules note that it is a Catan-compatible hex trading game. Do not use the Catan name, logo, or art.
- Rules themselves are not the issue: the board, resources, trading, and VP race can be implemented as a Catan-compatible ruleset. Branding, art, and the name are the issue. No Catan art, logos, or card art in v1.

## What changes vs 001 and 002

- No elimination. All 4 seats play to the end, which changes the ranking: win rate plus average VP, not just who survives.
- Trading is the core mechanic, not a side channel. It needs a structured, engine-enforced protocol, not just free chat. See Trading below.
- The board is smaller and more legible than 1942, but placement matters more: the opening settlement draft decides much of the game.
- Games are mid-length: longer than Werewolf (5 minutes), shorter than Axis and Allies (hours of model time across a block). See Cost estimate.

## Starting config (v1, locked unless Ian changes it)

- Seats: 3 (decided Dec 6, 2026 by Ian)
- Board: standard 19-hex Catan board. 4 forest (wood), 4 pasture (sheep), 4 fields (wheat), 3 hills (brick), 3 mountains (ore), 1 desert.
- Numbers: 2, 3, 3, 4, 4, 5, 5, 6, 6, 8, 8, 9, 9, 10, 10, 11, 11, 12. One per non-desert hex, no number on the desert. Red numbers 6 and 8 never adjacent in v1.
- Ports: 9 total. 4x 3:1 generic, 5x 2:1 (one per resource: wood, brick, sheep, wheat, ore).
- Board layout: randomized seeded layout in v1 (decided Dec 6, 2026 by Ian). Terrain and numbers are shuffled per game from a seed, recorded in the game record. 6 and 8 are never adjacent. Ports stay in fixed standard positions in v1. A fixed board option remains available for tests and for debugging, but live games use the random seeded board.
- No expansions in v1: no Seafarers, no Cities and Knights, no 5-6 player extension, no scenarios.
- Models rotate seats. Over a block, each model plays each seat a similar number of times. With 3 seats and a 5-model lineup, two models sit out per game, rotated evenly. A model is never judged on one lucky seat draw.

## Rules

### Setup
1. Placement draft, snake order: seat 0, 1, 2, then 2, 1, 0. Each seat places one settlement and one road on each of its two turns.
2. Settlement placement rules: on a vertex, at least 2 edges away from any other settlement or city, adjacent to at least one resource hex.
3. Starting resources: after the second settlement is placed, that seat collects one of each resource from the hexes adjacent to that second settlement. No resources from the first settlement.
4. Longest road and largest army start unheld.

### Turn structure
Each player turn, in order:
1. Roll 2d6. Seeded RNG, recorded in the game record.
2. Production: every settlement adjacent to a hex with the rolled number produces 1 of that hex's resource for its owner. Every city produces 2. No production from a hex with the robber on it. No production on a 7.
3. On a 7: robber phase (below) happens before trading.
4. Trading phase: the active player may trade with other players and/or with the bank/ports. See Trading.
5. Build phase: the active player may build any number of affordable items, in any order, and may buy and/or play development cards subject to the limits below.
6. End turn. The driver advances to the next seat.

### Costs
- Road: 1 wood + 1 brick.
- Settlement: 1 wood + 1 brick + 1 sheep + 1 wheat. Worth 1 VP.
- City (upgrade a settlement): 2 wheat + 3 ore. Worth 2 VP total, replacing the 1 VP settlement.
- Development card: 1 sheep + 1 wheat + 1 ore.

### Robber (on a 7)
1. Every player with more than 7 resource cards discards half, rounded down. The discarding player chooses which cards to discard.
2. The active player moves the robber to any hex other than the desert, or any hex except its current hex in v1. The robber blocks production from that hex.
3. The active player steals 1 resource card at random from one player with a settlement or city adjacent to the robber hex, if any. Choice of victim is the active player's; which card is stolen is random, not chosen.
4. Knight cards also move the robber the same way, see Development cards.

### Trading
This is the hardest part of the engine and the driver. V1 rules:
1. Trading window: only the active player may initiate trades, only on their own turn, after the dice roll and any robber phase. No trading on other players' turns in v1.
2. Structured offers only for binding trades. An offer is: give X resources, receive Y resources, to a named seat or to any seat. The engine validates that both sides can pay, then executes it atomically. Chat alone never moves resources.
3. Free chat is allowed during the trading window, as negotiation talk, with the same token budget shape as Werewolf day debate. Talk is non-binding. A promise of a future trade is not enforced by the engine.
4. Counter-offers are allowed: a non-active player may respond to an offer with a structured counter-offer, and the active player may accept, reject, or counter again.
5. Bank and port trades are always available to the active player, no negotiation needed: 4:1 with the bank, 3:1 at a generic port if the active player has a settlement or city on it, 2:1 at a resource port for that resource.
6. Trading window limits in v1: max 3 negotiation rounds per turn, max 2 messages per seat per round, then the window closes whether or not a trade happened. This caps cost and prevents a turn from stalling in negotiation.
7. No trades of development cards, no trades for future resources, no 0-for-0 or gift trades that move resources with nothing in return in v1. Every player trade must give and receive at least 1 resource.

### Development cards
- Deck: 25 cards, shuffled, seeded. 14 Knight, 5 Victory Point, 2 Road Building, 2 Year of Plenty, 2 Monopoly.
- A card bought on a turn cannot be played on that same turn, except a Victory Point card, which counts immediately and is held face down until the game ends or the player reaches 10 VP.
- Knight: move the robber as above, steal 1 random card from an adjacent player, count toward Largest Army.
- Road Building: place 2 free roads, following normal road placement rules.
- Year of Plenty: take any 2 resource cards of the player's choice from the bank.
- Monopoly: name a resource, take all of that resource from every other player.
- Victory Point cards are hidden until revealed at game end or on winning. The count of development cards held is public; the type is hidden, except Knights played, which are public.

### Longest Road and Largest Army
- Longest Road: 2 VP, held by the player with the longest continuous road of 5 or more segments. Ties: no one holds it until one player is strictly longest. It can change hands, and can be broken by a settlement or city interrupting a road.
- Largest Army: 2 VP, held by the player who has played 3 or more Knight cards, and more than any other player. Ties: no one holds it until one player is strictly ahead.
- Both are recalculated after every build or Knight play.

### Win
- First player to reach 10 VP on their own turn wins immediately. VP sources: settlements (1), cities (2), Longest Road (2), Largest Army (2), Victory Point cards (1 each).
- VP is counted only from public sources plus hidden VP cards, which the engine tracks and reveals on a win check. A player who reaches 10 VP only via a hidden VP card wins on their turn when the engine checks.
- No turn cap in the engine in v1. A driver safety fuse caps a game at 150 player-turns (50 rounds at 3 seats). If the fuse hits, the highest VP wins, tie broken by most cities, then most settlements, then longest road length. Record it as a fuse win, not a clean win, and flag it for retuning.

## Agent contract (reuse from 001 and 002)

- Same provider setup: OpenRouter, same five-model lineup to start (Gemini 3.8 Flash, Muse Spark 1.3, Claude Haiku 5.5, DeepSeek V4.1 Flash, GPT-5.6 Luna). 3 seats per game, two models sit out per game, rotated.
- Same per-seat isolation invariant: a seat sees its own hand exactly, other players' hand counts only, the public board, public road/settlement/city placements, public Knight count, and public trade offers. It never sees another seat's hand, development card types, or private reasoning.
- Same token budget shape: a per-turn budget per seat, recorded in the dump. Only successful provider round-trips spend budget. Routine decisions (build, bank trade) use a lower max_tokens cap than negotiation, after the Werewolf lesson: DeepSeek vote calls in game 001 hit the 4,096 cap with no tool call, spending budget on reasoning. Cap routine calls tight, negotiation calls looser.
- Same tool shape, renamed for the game:
  - Turn: `roll_dice` (or auto-roll by the driver, to save a call - decide in Phase 2)
  - Discard on 7: `discard_cards`
  - Robber: `move_robber`
  - Trade: `propose_trade`, `counter_trade`, `accept_trade`, `reject_trade`, `trade_with_bank`
  - Build: `build_road`, `build_settlement`, `build_city`, `buy_dev_card`, `play_dev_card`
  - Talk: `send_message`, `end_trading`
  - Turn: `end_turn`
- Same test rule as the other repos: `tsc` clean and the full suite green before any PR. Mock-first for provider tests.
- Fallbacks must be recorded, not silent: if a seat fails to produce a valid tool call, the driver records the diagnostic (attempt, raw text truncated, finish reason, tokens, error) and takes the safe fallback (no trade, no build, end turn), same as the Werewolf vote diagnostics fix.

## Record contract (same shape as 001 and 002, new fields)

- Game record gains `experimentSlug: "pioneers"`.
- Per game: gameId, board layout and seed, seats with model and seat order, every dice roll, every production event, every trade offer / counter / accept / reject, every bank/port trade, every build, every dev card buy/play, every robber move and steal, Longest Road and Largest Army changes, VP trace per turn, winner, cost per seat, calls per seat.
- No invented moments. Moments are picked from the record only: a trade that swings the VP lead, a Monopoly play, a robber steal that blocks a city, a Longest Road flip, a 10 VP win on a hidden VP card.
- Exhibition games never move ratings. Same rule as 001 and 002.

## Ranking (per experiment, no cross-game score)

- No cross-game ranking. A Catan rating says nothing about Axis and Allies or Werewolf, and vice versa.
- Primary: win rate, overall, with games played shown.
- Secondary: average VP per game, win rate by seat order (to check first-player advantage), trade success rate (accepted offers / proposed offers), trade value (VP gained in the 3 turns after a trade, as a rough proxy, not a claim), Longest Road holds per game, Largest Army holds per game, robber steals per game.
- Provisional under 10 completed games in this experiment, same as 001 and 002. Elo is per experiment only, and stays secondary until the sample is bigger.
- Average finish does not apply here in the same way as 001. There is a finish order by VP at game end, so average VP is the better secondary, not average placement.

## Site integration

- `experiments.json`: add `{ slug: "pioneers", number: 3, title: "Pioneers", game: "Pioneers", status: "in-build", featured: false, seats: 3, blurb: "Three seats. Nineteen hexes. Every trade is a bet." }`
- `/experiments` gets a third card. `/experiments/catan` gets its own page: rules in brief, leaderboard, runs, moments.
- Model pages gain a third row per experiment. No single cross-game score is added.
- Play: a playable demo in the browser, hot seat or vs AI, same as 001. Human can play one seat against scripted or model opponents in the demo. The hex board is the visual centerpiece: settlements, cities, roads, robber, and resource counts, with a trade log and a VP trace.
- Visual: Dark Editorial, same as the site. Hex board view, not a map. No Catan art in the demo.

## Cost estimate (to be measured, not promised)

- Axis and Allies Block 0: about $3.07 per game, 300 to 400 calls.
- Werewolf games 001 and 002: $0.035 and $0.058 per game, 30 and 43 calls. Cheap because a game is 2 to 3 rounds with short messages.
- Catan projection: between the two. A game is about 60 to 80 player-turns at 3 seats. If each turn is 1 main decision call plus up to 2 trade negotiation calls, that is 90 to 180 calls per game, but with shorter prompts than Axis and Allies and tighter max_tokens on routine calls. Rough projection $0.25 to $0.80 per game at the current lineup. Measure the first 5 games and replace this estimate with the measured number.
- First block proposal: 10 games, same as Block 0 and the Werewolf proposal. At the projection that is $2.50 to $8.00 total, plus site work. No spend is authorized by this spec alone.
- Cost risk: negotiation is the wildcard. If models talk in circles for 3 rounds every turn, cost doubles. The 3-round trading window cap is the main cost control. If the spike shows negotiation dominating spend, cut it to 2 rounds or to structured offers only, with chat as a single message per seat per turn.

## Build plan

1. Engine + tests: board, setup draft, dice and production, robber and discard, trading validation, building, dev cards, Longest Road and Largest Army, win check, VP trace. No agent code yet.
2. Agent driver + trading window: reuse the Werewolf debate window shape, with the Catan tools above. Structured offers first, chat second. Mock provider only.
3. Record + aggregator: game record, leaderboard, moments, cost. Same shape as Werewolf Phase 3.
4. Site data + playable demo: experiments.json entry, experiment page, model rows, hex board replay, demo link.
5. First batch: 5 games to measure cost and balance, then 5 more if the balance holds. Stop and retune if one seat wins more than 50 percent in the first 5 (first-player advantage), or if more than 1 in 5 games hits the turn fuse, or if no trades are accepted in the first 5 (negotiation is broken).

## Repo

- New repo, separate from axis-allies-ai and werewolf-ai, same pattern: `hayneian000/pioneers-ai` (Ian creates it, like he did for the site and Werewolf repos). Local work tree is `~/workspace/pioneers-ai/`.
- TypeScript, same stack as 001 and 002 where it fits.
- `docs/` is the system of record, same as the other repos. This spec moves into the new repo as `docs/00-spec.md` on first push.

## Decisions locked Dec 6, 2026 by Ian

- Public name: Pioneers.
- Seats: 3, not 4.
- Board: random seeded board in v1, not fixed.
- Dev cards: in v1, not cut.
- Build order: engine first (Phase 1), before any agent driver or live game.

## Open decisions for Ian

- Trading window: 3 rounds as above, or structured offers only with no free chat in v1? Chat is the fun part and the quotable part, but it is also the cost and the collusion risk.
- Start Phase 2 now after the engine, or finish the Werewolf batch first? The two compete for the same budget and attention, and Werewolf is already in live games. Pioneers is the bigger build: the engine alone is larger than all of Werewolf Phase 1 and 2.
