// Ported from hayneian000/pioneers-ai (src/engine/game.ts), types stripped for the browser demo. Rules unchanged.
// Pioneers engine (Experiment 003, Phase 1).
// Pure deterministic rules engine only. No agent code, no provider code,
// no network, no site, no demo. All randomness comes from one seeded
// stream created at construction: board shuffle, then deck shuffle,
// then dice and random steals in action order. The same seed plus the
// same action sequence reproduces the same game exactly.
//
// The full record returned by record() is internal while the game is
// live: it includes every hand and every dev card type. Callers must
// not show it to seats. Use seatView() for prompts.
import { boardHash, generateBoard, longestRoadLength } from './board.js';
import { SeededRng } from './rng.js';
import { COSTS, DEFAULT_MAX_TURNS, LARGEST_ARMY_MIN, LARGEST_ARMY_VP, LONGEST_ROAD_MIN, LONGEST_ROAD_VP, RESOURCES, SEAT_COUNT, TERRAIN_RESOURCE, WIN_VP, cloneHand, emptyHand, handTotal, } from './types.js';
export const SETUP_ORDER = [0, 1, 2, 2, 1, 0];
const DEV_DECK = [
    { type: 'knight', count: 14 },
    { type: 'victory-point', count: 5 },
    { type: 'road-building', count: 2 },
    { type: 'year-of-plenty', count: 2 },
    { type: 'monopoly', count: 2 },
];
export class PioneersGame {
    gameId;
    seed;
    maxTurns;
    fixedBoard;
    board;
    rng;
    players;
    robberHexId;
    phase = 'setup';
    turnStage = null;
    currentPlayer = 0;
    turnNumber = 0;
    setupIndex = 0;
    pendingDiscards = new Set();
    events = [];
    vpTrace = [];
    winner = null;
    winReason = null;
    fuse = false;
    deck = [];
    nextDevCardId = 1;
    longestRoadHolder = null;
    largestArmyHolder = null;
    constructor(options) {
        this.seed = options.seed;
        this.gameId = options.gameId ?? `p-${options.seed}`;
        this.maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
        this.fixedBoard = options.fixedBoard ?? false;
        this.rng = new SeededRng(options.seed);
        this.board = generateBoard(this.rng, this.fixedBoard);
        this.robberHexId = this.board.hexes.find((h) => h.terrain === 'desert')?.id ?? 0;
        this.players = Array.from({ length: SEAT_COUNT }, (_, seat) => ({
            seat,
            hand: emptyHand(),
            settlements: [],
            cities: [],
            roads: [],
            devCards: [],
            knightsPlayed: 0,
            devCardPlayedThisTurn: false,
        }));
        const deck = [];
        for (const entry of DEV_DECK) {
            for (let i = 0; i < entry.count; i++)
                deck.push(entry.type);
        }
        this.deck = this.rng.shuffle(deck);
        this.currentPlayer = SETUP_ORDER[0];
    }
    // ----- public state -----
    getPhase() {
        return this.phase;
    }
    getTurnStage() {
        return this.turnStage;
    }
    getCurrentPlayer() {
        return this.currentPlayer;
    }
    getTurnNumber() {
        return this.turnNumber;
    }
    getRobberHexId() {
        return this.robberHexId;
    }
    getWinner() {
        return this.winner;
    }
    getWinReason() {
        return this.winReason;
    }
    isFuse() {
        return this.fuse;
    }
    getSetupIndex() {
        return this.setupIndex;
    }
    getPendingDiscards() {
        return [...this.pendingDiscards];
    }
    getDevDeckRemaining() {
        return this.deck.length;
    }
    getLongestRoadHolder() {
        return this.longestRoadHolder;
    }
    getLargestArmyHolder() {
        return this.largestArmyHolder;
    }
    boardHash() {
        return boardHash(this.board);
    }
    handOf(seat) {
        return cloneHand(this.player(seat).hand);
    }
    handCount(seat) {
        return handTotal(this.player(seat).hand);
    }
    settlementsOf(seat) {
        return [...this.player(seat).settlements];
    }
    citiesOf(seat) {
        return [...this.player(seat).cities];
    }
    roadsOf(seat) {
        return [...this.player(seat).roads];
    }
    devCardsOf(seat) {
        return this.player(seat).devCards.map((c) => ({ ...c }));
    }
    knightsPlayedOf(seat) {
        return this.player(seat).knightsPlayed;
    }
    longestRoadLengthFor(seat) {
        return this.computeLongestRoadLength(seat);
    }
    vp(seat) {
        const p = this.player(seat);
        let total = p.settlements.length + p.cities.length * 2;
        if (this.longestRoadHolder === seat)
            total += LONGEST_ROAD_VP;
        if (this.largestArmyHolder === seat)
            total += LARGEST_ARMY_VP;
        total += p.devCards.filter((c) => c.type === 'victory-point').length;
        return total;
    }
    publicVp(seat) {
        const p = this.player(seat);
        let total = p.settlements.length + p.cities.length * 2;
        if (this.longestRoadHolder === seat)
            total += LONGEST_ROAD_VP;
        if (this.largestArmyHolder === seat)
            total += LARGEST_ARMY_VP;
        return total;
    }
    canAfford(seat, cost) {
        const hand = this.player(seat).hand;
        return RESOURCES.every((r) => hand[r] >= cost[r]);
    }
    // Test harness helper only. Adds resources without a game action and
    // without consuming RNG, so seeded reproducibility is preserved. The
    // Phase 2 driver must never call this: it uses only rules actions.
    grantResources(seat, resources) {
        const hand = this.player(seat).hand;
        for (const r of RESOURCES) {
            hand[r] += resources[r] ?? 0;
        }
    }
    // ----- setup -----
    setupPlaceSettlement(seat, vertexId, roadEdgeId) {
        if (this.phase !== 'setup')
            throw new Error('Setup is already complete');
        if (seat !== SETUP_ORDER[this.setupIndex]) {
            throw new Error(`Expected seat ${SETUP_ORDER[this.setupIndex]} to place, got seat ${seat}`);
        }
        const vertex = this.board.vertices[vertexId];
        if (!vertex)
            throw new Error(`Unknown vertex ${vertexId}`);
        if (this.vertexOccupiedBy(vertexId) !== null)
            throw new Error(`Vertex ${vertexId} is occupied`);
        this.checkDistanceRule(vertexId);
        if (!vertex.hexIds.some((h) => this.board.hexes[h].terrain !== 'desert')) {
            throw new Error(`Vertex ${vertexId} is not adjacent to any resource hex`);
        }
        const edge = this.board.edges[roadEdgeId];
        if (!edge)
            throw new Error(`Unknown edge ${roadEdgeId}`);
        if (this.edgeOccupiedBy(roadEdgeId) !== null)
            throw new Error(`Edge ${roadEdgeId} is occupied`);
        if (edge.a !== vertexId && edge.b !== vertexId) {
            throw new Error(`Road edge ${roadEdgeId} does not touch settlement vertex ${vertexId}`);
        }
        const p = this.player(seat);
        p.settlements.push(vertexId);
        p.roads.push(roadEdgeId);
        this.log('setup-place', seat, { vertexId, roadEdgeId });
        if (p.settlements.length === 2) {
            const gained = {};
            for (const hexId of vertex.hexIds) {
                const hex = this.board.hexes[hexId];
                const resource = TERRAIN_RESOURCE[hex.terrain];
                if (resource) {
                    p.hand[resource] += 1;
                    gained[resource] = (gained[resource] ?? 0) + 1;
                }
            }
            this.log('setup-resources', seat, { vertexId, gained });
        }
        this.setupIndex += 1;
        if (this.setupIndex >= SETUP_ORDER.length) {
            this.phase = 'playing';
            this.currentPlayer = 0;
            this.turnStage = 'roll';
            this.turnNumber = 0;
        }
        else {
            this.currentPlayer = SETUP_ORDER[this.setupIndex];
        }
    }
    // ----- turn: dice and production -----
    rollDice() {
        this.requirePlaying('rollDice');
        if (this.turnStage !== 'roll')
            throw new Error(`Cannot roll dice in stage ${this.turnStage}`);
        const d1 = this.rng.die();
        const d2 = this.rng.die();
        const total = d1 + d2;
        this.log('dice', this.currentPlayer, { d1, d2, total });
        if (total === 7) {
            this.pendingDiscards = new Set(this.players.filter((p) => handTotal(p.hand) > 7).map((p) => p.seat));
            this.turnStage = this.pendingDiscards.size > 0 ? 'discard' : 'robber';
            return { d1, d2, total, production: [] };
        }
        const production = this.produce(total);
        this.turnStage = 'trade-build';
        return { d1, d2, total, production };
    }
    produce(total) {
        const gains = [];
        for (const hex of this.board.hexes) {
            if (hex.number !== total)
                continue;
            if (hex.id === this.robberHexId)
                continue;
            const resource = TERRAIN_RESOURCE[hex.terrain];
            if (!resource)
                continue;
            for (const vertexId of this.vertexHexes(hex.id)) {
                const owner = this.vertexOccupiedBy(vertexId);
                if (owner === null)
                    continue;
                const p = this.player(owner);
                const count = p.cities.includes(vertexId) ? 2 : 1;
                p.hand[resource] += count;
                const existing = gains.find((g) => g.seat === owner && g.resource === resource);
                if (existing)
                    existing.count += count;
                else
                    gains.push({ seat: owner, resource, count });
            }
        }
        if (gains.length > 0)
            this.log('production', this.currentPlayer, { roll: total, gains });
        return gains;
    }
    // ----- robber -----
    discardCards(seat, discards) {
        this.requirePlaying('discardCards');
        if (this.turnStage !== 'discard')
            throw new Error(`No discard is pending in stage ${this.turnStage}`);
        if (!this.pendingDiscards.has(seat))
            throw new Error(`Seat ${seat} has no discard pending`);
        const p = this.player(seat);
        const total = handTotal(p.hand);
        const discardTotal = RESOURCES.reduce((sum, r) => sum + (discards[r] ?? 0), 0);
        if (discardTotal !== Math.floor(total / 2)) {
            throw new Error(`Seat ${seat} must discard ${Math.floor(total / 2)} cards, got ${discardTotal}`);
        }
        for (const r of RESOURCES) {
            if ((discards[r] ?? 0) > p.hand[r])
                throw new Error(`Seat ${seat} cannot discard more ${r} than it holds`);
            if ((discards[r] ?? 0) < 0)
                throw new Error('Discard counts cannot be negative');
        }
        for (const r of RESOURCES)
            p.hand[r] -= discards[r] ?? 0;
        this.pendingDiscards.delete(seat);
        this.log('discard', seat, { discards });
        if (this.pendingDiscards.size === 0)
            this.turnStage = 'robber';
        return this.getPendingDiscards();
    }
    moveRobber(seat, hexId, victimSeat) {
        this.requirePlaying('moveRobber');
        if (this.turnStage !== 'robber')
            throw new Error(`No robber move is pending in stage ${this.turnStage}`);
        if (seat !== this.currentPlayer)
            throw new Error(`Only the current player may move the robber`);
        return this.doRobberMove(seat, hexId, victimSeat, true);
    }
    doRobberMove(seat, hexId, victimSeat, advanceStage) {
        const hex = this.board.hexes[hexId];
        if (!hex)
            throw new Error(`Unknown hex ${hexId}`);
        if (hexId === this.robberHexId)
            throw new Error('Robber must move to a different hex');
        const stealable = this.stealableVictims(seat, hexId);
        if (victimSeat === null) {
            if (stealable.length > 0)
                throw new Error('A victim with cards is adjacent, a victim must be chosen');
        }
        else {
            if (victimSeat === seat)
                throw new Error('Cannot steal from yourself');
            if (!stealable.includes(victimSeat)) {
                throw new Error(`Seat ${victimSeat} has no settlement or city adjacent to hex ${hexId}, or holds no cards`);
            }
        }
        this.robberHexId = hexId;
        this.log('robber-move', seat, { hexId, victimSeat });
        let stolen = null;
        if (victimSeat !== null) {
            stolen = this.stealRandomCard(seat, victimSeat);
        }
        if (advanceStage)
            this.turnStage = 'trade-build';
        return stolen;
    }
    stealableVictims(seat, hexId) {
        const victims = new Set();
        for (const vertexId of this.vertexHexes(hexId)) {
            const owner = this.vertexOccupiedBy(vertexId);
            if (owner !== null && owner !== seat && handTotal(this.player(owner).hand) > 0) {
                victims.add(owner);
            }
        }
        return [...victims].sort();
    }
    stealRandomCard(thief, victimSeat) {
        const victim = this.player(victimSeat);
        const pool = [];
        for (const r of RESOURCES) {
            for (let i = 0; i < victim.hand[r]; i++)
                pool.push(r);
        }
        const stolen = this.rng.pick(pool);
        victim.hand[stolen] -= 1;
        this.player(thief).hand[stolen] += 1;
        this.log('robber-steal', thief, { victimSeat, resource: stolen });
        return stolen;
    }
    // ----- trading -----
    tradeWithPlayer(giverSeat, receiverSeat, give, receive) {
        this.requireTradeBuild('tradeWithPlayer');
        if (giverSeat !== this.currentPlayer)
            throw new Error('Only the current player may initiate a trade');
        if (receiverSeat === giverSeat)
            throw new Error('Cannot trade with yourself');
        this.player(receiverSeat);
        const giveTotal = RESOURCES.reduce((sum, r) => sum + (give[r] ?? 0), 0);
        const receiveTotal = RESOURCES.reduce((sum, r) => sum + (receive[r] ?? 0), 0);
        if (giveTotal < 1 || receiveTotal < 1) {
            throw new Error('A player trade must give and receive at least 1 resource');
        }
        const giver = this.player(giverSeat);
        const receiver = this.player(receiverSeat);
        for (const r of RESOURCES) {
            if ((give[r] ?? 0) > giver.hand[r])
                throw new Error(`Seat ${giverSeat} cannot give more ${r} than it holds`);
            if ((receive[r] ?? 0) > receiver.hand[r])
                throw new Error(`Seat ${receiverSeat} cannot give more ${r} than it holds`);
            if ((give[r] ?? 0) < 0 || (receive[r] ?? 0) < 0)
                throw new Error('Trade counts cannot be negative');
        }
        for (const r of RESOURCES) {
            giver.hand[r] -= give[r] ?? 0;
            giver.hand[r] += receive[r] ?? 0;
            receiver.hand[r] -= receive[r] ?? 0;
            receiver.hand[r] += give[r] ?? 0;
        }
        this.log('trade-player', giverSeat, { receiverSeat, give, receive });
    }
    portRate(seat, resource) {
        const ownedVertices = new Set([...this.player(seat).settlements, ...this.player(seat).cities]);
        let hasGeneric = false;
        for (const port of this.board.ports) {
            if (!port.vertexIds.some((v) => ownedVertices.has(v)))
                continue;
            if (port.kind === resource)
                return 2;
            if (port.kind === 'generic')
                hasGeneric = true;
        }
        return hasGeneric ? 3 : 4;
    }
    tradeWithBank(seat, giveResource, receiveResource) {
        this.requireTradeBuild('tradeWithBank');
        if (seat !== this.currentPlayer)
            throw new Error('Only the current player may trade with the bank');
        if (giveResource === receiveResource)
            throw new Error('Bank trade must give and receive different resources');
        const rate = this.portRate(seat, giveResource);
        const p = this.player(seat);
        if (p.hand[giveResource] < rate) {
            throw new Error(`Seat ${seat} holds ${p.hand[giveResource]} ${giveResource}, needs ${rate} for this trade`);
        }
        p.hand[giveResource] -= rate;
        p.hand[receiveResource] += 1;
        this.log('trade-bank', seat, { giveResource, rate, receiveResource });
        return rate;
    }
    // ----- building -----
    buildRoad(seat, edgeId) {
        this.requireTradeBuild('buildRoad');
        if (seat !== this.currentPlayer)
            throw new Error('Only the current player may build');
        const edge = this.board.edges[edgeId];
        if (!edge)
            throw new Error(`Unknown edge ${edgeId}`);
        if (this.edgeOccupiedBy(edgeId) !== null)
            throw new Error(`Edge ${edgeId} is occupied`);
        if (!this.roadConnected(seat, edgeId)) {
            throw new Error(`Edge ${edgeId} is not connected to seat ${seat}`);
        }
        this.pay(seat, COSTS.road);
        this.player(seat).roads.push(edgeId);
        this.log('build-road', seat, { edgeId });
        this.afterVpChange('build-road');
    }
    buildSettlement(seat, vertexId) {
        this.requireTradeBuild('buildSettlement');
        if (seat !== this.currentPlayer)
            throw new Error('Only the current player may build');
        const vertex = this.board.vertices[vertexId];
        if (!vertex)
            throw new Error(`Unknown vertex ${vertexId}`);
        if (this.vertexOccupiedBy(vertexId) !== null)
            throw new Error(`Vertex ${vertexId} is occupied`);
        this.checkDistanceRule(vertexId);
        const connected = vertex.edgeIds.some((e) => this.player(seat).roads.includes(e));
        if (!connected)
            throw new Error(`Vertex ${vertexId} is not connected to a road of seat ${seat}`);
        this.pay(seat, COSTS.settlement);
        this.player(seat).settlements.push(vertexId);
        this.log('build-settlement', seat, { vertexId });
        this.afterVpChange('build-settlement');
    }
    buildCity(seat, vertexId) {
        this.requireTradeBuild('buildCity');
        if (seat !== this.currentPlayer)
            throw new Error('Only the current player may build');
        const p = this.player(seat);
        if (!p.settlements.includes(vertexId))
            throw new Error(`Seat ${seat} has no settlement at vertex ${vertexId}`);
        this.pay(seat, COSTS.city);
        p.settlements = p.settlements.filter((v) => v !== vertexId);
        p.cities.push(vertexId);
        this.log('build-city', seat, { vertexId });
        this.afterVpChange('build-city');
    }
    buyDevCard(seat) {
        this.requireTradeBuild('buyDevCard');
        if (seat !== this.currentPlayer)
            throw new Error('Only the current player may buy a dev card');
        if (this.deck.length === 0)
            throw new Error('The dev card deck is empty');
        this.pay(seat, COSTS['dev-card']);
        const type = this.deck.pop();
        const card = { id: this.nextDevCardId++, type, boughtTurn: this.turnNumber };
        this.player(seat).devCards.push(card);
        this.log('buy-dev-card', seat, { cardId: card.id, type });
        this.afterVpChange('buy-dev-card');
        return { ...card };
    }
    playDevCard(seat, cardId, options = {}) {
        this.requireTradeBuild('playDevCard');
        if (seat !== this.currentPlayer)
            throw new Error('Only the current player may play a dev card');
        const p = this.player(seat);
        const card = p.devCards.find((c) => c.id === cardId);
        if (!card)
            throw new Error(`Seat ${seat} does not hold dev card ${cardId}`);
        if (card.type === 'victory-point')
            throw new Error('Victory point cards are never played, they count on their own');
        if (card.boughtTurn === this.turnNumber)
            throw new Error('A dev card cannot be played on the turn it was bought');
        if (p.devCardPlayedThisTurn)
            throw new Error('Only one dev card may be played per turn');
        p.devCardPlayedThisTurn = true;
        p.devCards = p.devCards.filter((c) => c.id !== cardId);
        this.log('play-dev-card', seat, { cardId, type: card.type });
        if (card.type === 'knight') {
            if (options.robberHexId === undefined)
                throw new Error('Playing a Knight needs a robber hex');
            this.doRobberMove(seat, options.robberHexId, options.victimSeat ?? null, false);
            p.knightsPlayed += 1;
        }
        else if (card.type === 'road-building') {
            const roadEdges = options.roadEdges;
            if (!roadEdges || roadEdges.length !== 2)
                throw new Error('Road Building needs exactly 2 road edges');
            this.placeFreeRoads(seat, roadEdges);
        }
        else if (card.type === 'year-of-plenty') {
            const resources = options.resources;
            if (!resources || resources.length !== 2)
                throw new Error('Year of Plenty needs exactly 2 resources');
            for (const r of resources)
                p.hand[r] += 1;
            this.log('play-dev-card', seat, { cardId, type: card.type, effect: 'year-of-plenty', resources });
        }
        else if (card.type === 'monopoly') {
            const resource = options.resource;
            if (!resource)
                throw new Error('Monopoly needs a named resource');
            let taken = 0;
            for (const other of this.players) {
                if (other.seat === seat)
                    continue;
                taken += other.hand[resource];
                p.hand[resource] += other.hand[resource];
                other.hand[resource] = 0;
            }
            this.log('play-dev-card', seat, { cardId, type: card.type, effect: 'monopoly', resource, taken });
        }
        this.afterVpChange('play-dev-card');
    }
    placeFreeRoads(seat, roadEdges) {
        const p = this.player(seat);
        const placed = [...p.roads];
        for (const edgeId of roadEdges) {
            const edge = this.board.edges[edgeId];
            if (!edge)
                throw new Error(`Unknown edge ${edgeId}`);
            if (this.edgeOccupiedBy(edgeId) !== null || placed.includes(edgeId)) {
                throw new Error(`Edge ${edgeId} is occupied`);
            }
            const connected = edge.a !== undefined &&
                (p.settlements.includes(edge.a) ||
                    p.settlements.includes(edge.b) ||
                    p.cities.includes(edge.a) ||
                    p.cities.includes(edge.b) ||
                    placed.some((e) => {
                        const other = this.board.edges[e];
                        return other.a === edge.a || other.b === edge.a || other.a === edge.b || other.b === edge.b;
                    }));
            if (!connected)
                throw new Error(`Edge ${edgeId} is not connected to seat ${seat}`);
            placed.push(edgeId);
        }
        for (const edgeId of roadEdges) {
            p.roads.push(edgeId);
            this.log('build-road', seat, { edgeId, free: true });
        }
    }
    // ----- end turn and fuse -----
    endTurn() {
        this.requirePlaying('endTurn');
        if (this.turnStage !== 'trade-build')
            throw new Error(`Cannot end turn in stage ${this.turnStage}`);
        const ending = this.currentPlayer;
        this.player(ending).devCardPlayedThisTurn = false;
        this.log('end-turn', ending, { turn: this.turnNumber });
        this.recordVp('end-turn');
        this.turnNumber += 1;
        if (this.turnNumber >= this.maxTurns) {
            this.phase = 'over';
            this.turnStage = null;
            this.fuse = true;
            this.winReason = 'fuse';
            this.winner = this.fuseWinner();
            this.log('fuse-win', this.winner, { turn: this.turnNumber, vp: this.winner !== null ? this.vp(this.winner) : null });
            return;
        }
        this.currentPlayer = (ending + 1) % SEAT_COUNT;
        this.turnStage = 'roll';
    }
    fuseWinner() {
        let best = 0;
        for (let seat = 1; seat < SEAT_COUNT; seat++) {
            if (this.compareFuse(seat, best) > 0)
                best = seat;
        }
        return best;
    }
    compareFuse(a, b) {
        if (this.vp(a) !== this.vp(b))
            return this.vp(a) - this.vp(b);
        if (this.player(a).cities.length !== this.player(b).cities.length) {
            return this.player(a).cities.length - this.player(b).cities.length;
        }
        if (this.player(a).settlements.length !== this.player(b).settlements.length) {
            return this.player(a).settlements.length - this.player(b).settlements.length;
        }
        return this.computeLongestRoadLength(a) - this.computeLongestRoadLength(b);
    }
    // ----- views and record -----
    seatView(seat) {
        const me = this.player(seat);
        const settlements = {};
        const cities = {};
        const roads = {};
        for (const p of this.players) {
            settlements[p.seat] = [...p.settlements];
            cities[p.seat] = [...p.cities];
            roads[p.seat] = [...p.roads];
        }
        return {
            gameId: this.gameId,
            seed: this.seed,
            experimentSlug: 'pioneers',
            phase: this.phase,
            turnStage: this.turnStage,
            currentPlayer: this.currentPlayer,
            turnNumber: this.turnNumber,
            mySeat: seat,
            myHand: cloneHand(me.hand),
            myDevCards: me.devCards.map((c) => ({ ...c })),
            myVp: this.vp(seat),
            otherHandCounts: this.players.map((p) => (p.seat === seat ? 0 : handTotal(p.hand))),
            publicVp: this.players.map((p) => this.publicVp(p.seat)),
            board: this.board.hexes.map((h) => ({ ...h })),
            robberHexId: this.robberHexId,
            ports: this.board.ports.map((p) => ({ ...p, vertexIds: [...p.vertexIds] })),
            settlements,
            cities,
            roads,
            longestRoadHolder: this.longestRoadHolder,
            longestRoadLength: this.computeLongestRoadLength(seat),
            largestArmyHolder: this.largestArmyHolder,
            knightsPlayed: this.players.map((p) => p.knightsPlayed),
            devCardCounts: this.players.map((p) => p.devCards.length),
            winner: this.winner,
            winReason: this.winReason,
        };
    }
    record() {
        return {
            experimentSlug: 'pioneers',
            gameId: this.gameId,
            seed: this.seed,
            board: this.board.hexes.map((h) => ({ ...h })),
            ports: this.board.ports.map((p) => ({ ...p, vertexIds: [...p.vertexIds] })),
            vertices: this.board.vertices.map((v) => ({ ...v, hexIds: [...v.hexIds], edgeIds: [...v.edgeIds] })),
            edges: this.board.edges.map((e) => ({ ...e, hexIds: [...e.hexIds] })),
            seats: this.players.map((p) => ({
                ...p,
                hand: cloneHand(p.hand),
                settlements: [...p.settlements],
                cities: [...p.cities],
                roads: [...p.roads],
                devCards: p.devCards.map((c) => ({ ...c })),
            })),
            robberHexId: this.robberHexId,
            phase: this.phase,
            turnNumber: this.turnNumber,
            currentPlayer: this.currentPlayer,
            longestRoadHolder: this.longestRoadHolder,
            largestArmyHolder: this.largestArmyHolder,
            events: this.events.map((e) => ({ ...e, detail: { ...e.detail } })),
            vpTrace: this.vpTrace.map((t) => ({ ...t })),
            winner: this.winner,
            winReason: this.winReason,
            fuse: this.fuse,
            cost: { callsPerSeat: [0, 0, 0], costUsdPerSeat: [0, 0, 0] },
        };
    }
    // ----- snapshot / restore (checkpointing) -----
    /** Capture the full engine state as plain JSON. Safe to call at a
     *  turn boundary (stage 'roll', after endTurn) or at any point: the
     *  snapshot is exact either way, but the driver only checkpoints at
     *  boundaries so a resume never lands mid-turn. */
    snapshot() {
        return {
            version: 1,
            gameId: this.gameId,
            seed: this.seed,
            fixedBoard: this.fixedBoard,
            maxTurns: this.maxTurns,
            players: this.players.map((p) => ({
                ...p,
                hand: cloneHand(p.hand),
                settlements: [...p.settlements],
                cities: [...p.cities],
                roads: [...p.roads],
                devCards: p.devCards.map((c) => ({ ...c })),
            })),
            deck: [...this.deck],
            nextDevCardId: this.nextDevCardId,
            robberHexId: this.robberHexId,
            phase: this.phase,
            turnStage: this.turnStage,
            currentPlayer: this.currentPlayer,
            turnNumber: this.turnNumber,
            setupIndex: this.setupIndex,
            pendingDiscards: [...this.pendingDiscards],
            longestRoadHolder: this.longestRoadHolder,
            largestArmyHolder: this.largestArmyHolder,
            winner: this.winner,
            winReason: this.winReason,
            fuse: this.fuse,
            events: this.events.map((e) => ({ ...e, detail: { ...e.detail } })),
            vpTrace: this.vpTrace.map((t) => ({ ...t })),
            rngState: this.rng.getState(),
        };
    }
    /** Rebuild a game from a snapshot. Construction regenerates the
     *  board from the seed (deterministic, same hash as the original),
     *  then every field is overwritten from the snapshot, including the
     *  RNG stream state, so the next dice roll and the next steal draw
     *  the same values the uninterrupted game would have drawn. */
    static restore(snapshot) {
        if (snapshot.version !== 1)
            throw new Error(`Unknown game snapshot version ${snapshot.version}.`);
        const game = new PioneersGame({
            seed: snapshot.seed,
            gameId: snapshot.gameId,
            fixedBoard: snapshot.fixedBoard,
            maxTurns: snapshot.maxTurns,
        });
        game.players = snapshot.players.map((p) => ({
            ...p,
            hand: cloneHand(p.hand),
            settlements: [...p.settlements],
            cities: [...p.cities],
            roads: [...p.roads],
            devCards: p.devCards.map((c) => ({ ...c })),
        }));
        game.deck = [...snapshot.deck];
        game.nextDevCardId = snapshot.nextDevCardId;
        game.robberHexId = snapshot.robberHexId;
        game.phase = snapshot.phase;
        game.turnStage = snapshot.turnStage;
        game.currentPlayer = snapshot.currentPlayer;
        game.turnNumber = snapshot.turnNumber;
        game.setupIndex = snapshot.setupIndex;
        game.pendingDiscards = new Set(snapshot.pendingDiscards);
        game.longestRoadHolder = snapshot.longestRoadHolder;
        game.largestArmyHolder = snapshot.largestArmyHolder;
        game.winner = snapshot.winner;
        game.winReason = snapshot.winReason;
        game.fuse = snapshot.fuse;
        game.events = snapshot.events.map((e) => ({ ...e, detail: { ...e.detail } }));
        game.vpTrace = snapshot.vpTrace.map((t) => ({ ...t }));
        game.rng.setState(snapshot.rngState);
        return game;
    }
    // ----- internal helpers -----
    player(seat) {
        const p = this.players[seat];
        if (!p)
            throw new Error(`Unknown seat ${seat}`);
        return p;
    }
    requirePlaying(action) {
        if (this.phase === 'setup')
            throw new Error(`${action} is not available during setup`);
        if (this.phase === 'over')
            throw new Error(`${action} is not available, the game is over`);
    }
    requireTradeBuild(action) {
        this.requirePlaying(action);
        if (this.turnStage !== 'trade-build')
            throw new Error(`${action} needs the trade-build stage, got ${this.turnStage}`);
    }
    log(type, seat, detail) {
        this.events.push({ turn: this.turnNumber, type, seat, detail });
    }
    recordVp(reason) {
        for (const p of this.players) {
            this.vpTrace.push({
                turn: this.turnNumber,
                seat: p.seat,
                vp: this.vp(p.seat),
                publicVp: this.publicVp(p.seat),
                reason,
            });
        }
    }
    afterVpChange(reason) {
        this.recomputeTitles();
        this.recordVp(reason);
        this.checkWin();
    }
    checkWin() {
        if (this.phase !== 'playing')
            return;
        if (this.vp(this.currentPlayer) >= WIN_VP) {
            this.phase = 'over';
            this.turnStage = null;
            this.winner = this.currentPlayer;
            this.winReason = 'vp';
            this.log('win', this.currentPlayer, { vp: this.vp(this.currentPlayer) });
        }
    }
    recomputeTitles() {
        const lengths = this.players.map((p) => this.computeLongestRoadLength(p.seat));
        // Strictly longest holds it. A tie for the top length means no one
        // holds it until one player is strictly ahead.
        const topLength = Math.max(...lengths);
        let roadHolder = null;
        if (topLength >= LONGEST_ROAD_MIN) {
            const leaders = lengths.map((len, seat) => (len === topLength ? seat : -1)).filter((s) => s >= 0);
            roadHolder = leaders.length === 1 ? leaders[0] : null;
        }
        if (roadHolder !== this.longestRoadHolder) {
            this.longestRoadHolder = roadHolder;
            this.log('longest-road', roadHolder, { holder: roadHolder, length: topLength });
        }
        const knights = this.players.map((p) => p.knightsPlayed);
        const topKnights = Math.max(...knights);
        let armyHolder = null;
        if (topKnights >= LARGEST_ARMY_MIN) {
            const leaders = knights.map((k, seat) => (k === topKnights ? seat : -1)).filter((s) => s >= 0);
            armyHolder = leaders.length === 1 ? leaders[0] : null;
        }
        if (armyHolder !== this.largestArmyHolder) {
            this.largestArmyHolder = armyHolder;
            this.log('largest-army', armyHolder, { holder: armyHolder, knights: topKnights });
        }
    }
    computeLongestRoadLength(seat) {
        const blockers = new Set();
        for (const other of this.players) {
            if (other.seat === seat)
                continue;
            for (const v of [...other.settlements, ...other.cities])
                blockers.add(v);
        }
        return longestRoadLength(this.player(seat).roads, this.board.edges, blockers);
    }
    vertexOccupiedBy(vertexId) {
        for (const p of this.players) {
            if (p.settlements.includes(vertexId) || p.cities.includes(vertexId))
                return p.seat;
        }
        return null;
    }
    edgeOccupiedBy(edgeId) {
        for (const p of this.players) {
            if (p.roads.includes(edgeId))
                return p.seat;
        }
        return null;
    }
    vertexHexes(hexId) {
        const out = [];
        for (const v of this.board.vertices) {
            if (v.hexIds.includes(hexId))
                out.push(v.id);
        }
        return out;
    }
    checkDistanceRule(vertexId) {
        const vertex = this.board.vertices[vertexId];
        for (const edgeId of vertex.edgeIds) {
            const edge = this.board.edges[edgeId];
            const neighbor = edge.a === vertexId ? edge.b : edge.a;
            if (this.vertexOccupiedBy(neighbor) !== null) {
                throw new Error(`Vertex ${vertexId} is too close to the settlement at vertex ${neighbor}`);
            }
        }
    }
    roadConnected(seat, edgeId) {
        const edge = this.board.edges[edgeId];
        const p = this.player(seat);
        if (p.settlements.includes(edge.a) || p.settlements.includes(edge.b))
            return true;
        if (p.cities.includes(edge.a) || p.cities.includes(edge.b))
            return true;
        return p.roads.some((e) => {
            const other = this.board.edges[e];
            return other.a === edge.a || other.b === edge.a || other.a === edge.b || other.b === edge.b;
        });
    }
    pay(seat, cost) {
        const p = this.player(seat);
        if (!this.canAfford(seat, cost)) {
            throw new Error(`Seat ${seat} cannot afford ${JSON.stringify(cost)}`);
        }
        for (const r of RESOURCES)
            p.hand[r] -= cost[r];
    }
}
