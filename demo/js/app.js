// Pioneers demo page controller.
// Adapted from the playable demo first built for aiplaysboardgames.com.
// Drives the ported rules engine in ./game.js with the scripted bots in
// ./bots.js (Marlowe and Vera). No build step, no network calls.
import { PioneersGame } from "./game.js";
import {
  legalSetupPlacements,
  legalBuilds,
  stealableVictims,
  validateDevPlay,
  validateRoadBuilding,
} from "./legal.js";
import {
  chooseSetup,
  chooseDiscard,
  evaluateTrade,
  botTurn,
  pipValue,
  handText,
  RESOURCE_LABEL,
} from "./bots.js";
import { COSTS, RESOURCES, TERRAIN_RESOURCE, emptyHand, handTotal } from "./types.js";

const NAMES = ["You", "Marlowe", "Vera"];
const SEAT_COLORS = ["#22d3ee", "#f5a623", "#fb7185"];
const TERRAIN_COLORS = {
  forest: "#2f6b3c",
  hills: "#b05c33",
  pasture: "#8fae4e",
  fields: "#d9b23a",
  mountains: "#7d8590",
  desert: "#d8c49a",
};
const RESOURCE_COLORS = {
  wood: "#2f6b3c",
  brick: "#b05c33",
  sheep: "#8fae4e",
  wheat: "#d9b23a",
  ore: "#7d8590",
};
const DEV_LABEL = {
  knight: "Knight",
  "victory-point": "Victory Point",
  "road-building": "Road Building",
  "year-of-plenty": "Year of Plenty",
  monopoly: "Monopoly",
};
const HUMAN = 0;
const SCALE = 58;

const el = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const S = {
  game: null,
  seed: "",
  mode: "idle",
  highlight: { vertices: new Set(), edges: new Set(), hexes: new Set() },
  selectedVertex: null,
  freeRoads: [],
  knightCardId: null,
  victimChoice: null,
  discardState: null,
  pendingOffer: null,
  picker: null,
  devPlayedThisTurn: false,
  offersThisTurn: 0,
  lastRoll: null,
  busy: false,
};

function banner(main, sub = "") {
  el("pn-banner-main").textContent = main;
  el("pn-banner-sub").textContent = sub;
  const g = S.game;
  const round = g ? Math.floor(g.getTurnNumber() / 3) + 1 : 1;
  el("pn-banner-meta").textContent = g
    ? `Round ${round}${S.lastRoll ? ` - last roll ${S.lastRoll}` : ""} - seed ${S.seed}`
    : "";
  el("pn-seed-label").textContent = `Seed ${S.seed}. Add ?seed=your-seed to the address for a repeatable board.`;
}

function log(text, seat = null) {
  const li = document.createElement("li");
  const body = seat !== null && text.startsWith(`${NAMES[seat]} `)
    ? text.slice(NAMES[seat].length + 1)
    : text;
  li.innerHTML = seat !== null
    ? `<span class="pn-log-seat" style="color:${SEAT_COLORS[seat]}">${esc(NAMES[seat])}</span> ${esc(body)}`
    : esc(text);
  const list = el("pn-log");
  list.appendChild(li);
  while (list.children.length > 220) list.removeChild(list.firstChild);
  list.scrollTop = list.scrollHeight;
}

// ----- board rendering -----

function hexCenter(hex) {
  return [Math.sqrt(3) * (hex.q + hex.r / 2) * SCALE, 1.5 * hex.r * SCALE];
}
function hexPoints(hex) {
  const [cx, cy] = hexCenter(hex);
  const pts = [];
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 180) * (60 * i - 30);
    pts.push(`${(cx + Math.cos(a) * SCALE).toFixed(1)},${(cy + Math.sin(a) * SCALE).toFixed(1)}`);
  }
  return pts.join(" ");
}
function vertexXY(id) {
  const v = S.game.board.vertices[id];
  return [v.x * SCALE, v.y * SCALE];
}

function renderBoard() {
  const g = S.game;
  if (!g) return;
  const parts = [];
  // Ports first, under the hexes' edges but over the water.
  for (const port of g.board.ports) {
    const [ax, ay] = vertexXY(port.vertexIds[0]);
    const [bx, by] = vertexXY(port.vertexIds[1]);
    const mx = (ax + bx) / 2;
    const my = (ay + by) / 2;
    const dist = Math.hypot(mx, my) || 1;
    const px = mx + (mx / dist) * 34;
    const py = my + (my / dist) * 34;
    parts.push(`<line class="pn-port-line" x1="${ax}" y1="${ay}" x2="${px}" y2="${py}" />`);
    parts.push(`<line class="pn-port-line" x1="${bx}" y1="${by}" x2="${px}" y2="${py}" />`);
    const label = port.kind === "generic" ? "3:1" : "2:1";
    const sub = port.kind === "generic" ? "any" : RESOURCE_LABEL[port.kind];
    parts.push(
      `<g><circle class="pn-port-badge" cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="19" />` +
      `<text class="pn-port-text" x="${px.toFixed(1)}" y="${(py - 1).toFixed(1)}">${label}</text>` +
      `<text class="pn-port-sub" x="${px.toFixed(1)}" y="${(py + 11).toFixed(1)}">${sub}</text></g>`,
    );
  }
  // Hexes, tokens, labels.
  for (const hex of g.board.hexes) {
    const [cx, cy] = hexCenter(hex);
    const resource = TERRAIN_RESOURCE[hex.terrain];
    parts.push(`<polygon class="pn-hex" points="${hexPoints(hex)}" fill="${TERRAIN_COLORS[hex.terrain]}" />`);
    if (S.highlight.hexes.has(hex.id)) {
      parts.push(`<polygon class="pn-hl-hex" points="${hexPoints(hex)}" />`);
    }
    if (hex.number !== null) {
      const red = hex.number === 6 || hex.number === 8;
      const pips = pipValue(hex.number);
      let dots = "";
      for (let i = 0; i < pips; i++) {
        dots += `<circle class="pn-pip${red ? " pn-red" : ""}" cx="${(cx + (i - (pips - 1) / 2) * 6).toFixed(1)}" cy="${cy + 11}" r="1.9" />`;
      }
      parts.push(
        `<circle class="pn-token" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="18" />` +
        `<text class="pn-token-num${red ? " pn-red" : ""}" x="${cx.toFixed(1)}" y="${(cy + 4).toFixed(1)}">${hex.number}</text>` +
        dots,
      );
    }
    parts.push(`<text class="pn-hex-label" x="${cx.toFixed(1)}" y="${(cy + 34).toFixed(1)}">${resource ?? "desert"}</text>`);
    if (S.highlight.hexes.has(hex.id)) {
      parts.push(`<polygon class="pn-hit-hex" data-kind="hex" data-id="${hex.id}" points="${hexPoints(hex)}"><title>Move the robber here</title></polygon>`);
    }
  }
  // Roads.
  for (let seat = 0; seat < 3; seat++) {
    for (const edgeId of g.roadsOf(seat)) {
      const edge = g.board.edges[edgeId];
      const [ax, ay] = vertexXY(edge.a);
      const [bx, by] = vertexXY(edge.b);
      parts.push(`<line class="pn-road-under" x1="${ax}" y1="${ay}" x2="${bx}" y2="${by}" />`);
      parts.push(`<line class="pn-road" stroke="${SEAT_COLORS[seat]}" x1="${ax}" y1="${ay}" x2="${bx}" y2="${by}" />`);
    }
  }
  // Edge highlights and hit areas.
  for (const edgeId of S.highlight.edges) {
    const edge = g.board.edges[edgeId];
    const [ax, ay] = vertexXY(edge.a);
    const [bx, by] = vertexXY(edge.b);
    parts.push(`<line class="pn-hl-edge" x1="${ax}" y1="${ay}" x2="${bx}" y2="${by}" />`);
    parts.push(`<line class="pn-hit-edge" data-kind="edge" data-id="${edgeId}" x1="${ax}" y1="${ay}" x2="${bx}" y2="${by}"><title>Build here</title></line>`);
  }
  // Settlements and cities.
  for (let seat = 0; seat < 3; seat++) {
    for (const v of g.settlementsOf(seat)) {
      const [x, y] = vertexXY(v);
      parts.push(`<polygon class="pn-building" fill="${SEAT_COLORS[seat]}" points="${x - 10},${y + 8} ${x - 10},${y - 3} ${x},${y - 12} ${x + 10},${y - 3} ${x + 10},${y + 8}"><title>${NAMES[seat]} settlement</title></polygon>`);
    }
    for (const v of g.citiesOf(seat)) {
      const [x, y] = vertexXY(v);
      parts.push(`<polygon class="pn-building" fill="${SEAT_COLORS[seat]}" points="${x - 13},${y + 10} ${x - 13},${y - 2} ${x - 5},${y - 10} ${x - 5},${y - 16} ${x + 5},${y - 16} ${x + 5},${y - 6} ${x + 13},${y - 6} ${x + 13},${y + 10}"><title>${NAMES[seat]} city</title></polygon>`);
    }
  }
  // Robber pawn, offset so the number token stays readable.
  const robberHex = g.board.hexes[g.getRobberHexId()];
  const [rx, ry] = hexCenter(robberHex);
  parts.push(
    `<g transform="translate(${(rx + 24).toFixed(1)},${(ry - 20).toFixed(1)})">` +
    `<polygon class="pn-robber" points="-8,12 8,12 4,-4 -4,-4"><title>Robber</title></polygon>` +
    `<circle class="pn-robber" cx="0" cy="-9" r="6" /><circle class="pn-robber-head" cx="0" cy="-9" r="2.2" /></g>`,
  );
  // Vertex highlights and hit areas on top.
  if (S.selectedVertex !== null) {
    const [x, y] = vertexXY(S.selectedVertex);
    parts.push(`<circle class="pn-selected-vertex" cx="${x}" cy="${y}" r="15" />`);
  }
  for (const v of S.highlight.vertices) {
    const [x, y] = vertexXY(v);
    parts.push(`<circle class="pn-hl-vertex" cx="${x}" cy="${y}" r="13" />`);
    parts.push(`<circle class="pn-hit" data-kind="vertex" data-id="${v}" cx="${x}" cy="${y}" r="24"><title>Build here</title></circle>`);
  }
  el("pn-board").innerHTML =
    `<svg viewBox="-308 -284 616 568" role="img" aria-label="Pioneers hex board">${parts.join("")}</svg>`;
}

function renderPlayers() {
  const g = S.game;
  if (!g) return;
  const over = g.getPhase() === "over";
  el("pn-players").innerHTML = [0, 1, 2].map((seat) => {
    const vp = seat === HUMAN || over ? g.vp(seat) : g.publicVp(seat);
    const vpLabel = seat === HUMAN ? `${vp} VP` : over ? `${vp} VP final` : `${vp} VP public`;
    const badges = [
      g.getLongestRoadHolder() === seat ? `<span class="pn-badge">Longest Road</span>` : "",
      g.getLargestArmyHolder() === seat ? `<span class="pn-badge">Largest Army</span>` : "",
      !over && g.getCurrentPlayer() === seat && g.getPhase() !== "setup" ? `<span class="pn-turn-tag">Turn</span>` : "",
    ].join(" ");
    return `<div class="pn-player">
      <span class="pn-dot" style="background:${SEAT_COLORS[seat]}"></span>
      <span class="pn-player-name">${NAMES[seat]}</span>
      <span class="pn-player-vp">${vpLabel}</span>
      ${badges}
      <span class="pn-player-meta">${g.handCount(seat)} cards - ${g.devCardsOf(seat).length} dev - ${g.knightsPlayedOf(seat)} knights - road ${g.longestRoadLengthFor(seat)}</span>
    </div>`;
  }).join("");
}

function renderHand() {
  const g = S.game;
  if (!g) return;
  const hand = g.handOf(HUMAN);
  el("pn-hand").innerHTML = RESOURCES.map((r) =>
    `<div class="pn-res"><span class="pn-res-swatch" style="background:${RESOURCE_COLORS[r]}"></span><b>${hand[r]}</b><span>${RESOURCE_LABEL[r]}</span></div>`,
  ).join("");
  const cards = g.devCardsOf(HUMAN);
  el("pn-devcards").innerHTML = cards.length
    ? `<p class="pn-subhead">Development cards (${g.getDevDeckRemaining()} left in deck)</p>` +
      cards.map((c) => {
        const playable = S.mode === "main" && c.type !== "victory-point" &&
          c.boughtTurn !== g.getTurnNumber() && !S.devPlayedThisTurn;
        const note = c.type === "victory-point" ? "counts in secret"
          : c.boughtTurn === g.getTurnNumber() ? "bought this turn"
          : S.devPlayedThisTurn ? "one card per turn" : "";
        return `<div class="pn-devcard"><span class="pn-devcard-name">${DEV_LABEL[c.type]}</span>` +
          (note ? `<span class="pn-devcard-note">${note}</span>` : "") +
          (c.type !== "victory-point" ? `<button class="pn-btn" data-action="play-dev" data-card="${c.id}" ${playable ? "" : "disabled"}>Play</button>` : "") +
          `</div>`;
      }).join("")
    : `<p class="pn-hint" style="margin-top:0.7rem">No development cards. ${g.getDevDeckRemaining()} left in the deck.</p>`;
}

function renderAll() {
  renderBoard();
  renderPlayers();
  renderHand();
}

function clearHighlight() {
  S.highlight = { vertices: new Set(), edges: new Set(), hexes: new Set() };
  S.selectedVertex = null;
}

// ----- actions panel -----

function costText(cost) {
  return handText(cost);
}

function resourceOptions(selected) {
  return RESOURCES.map((r) =>
    `<option value="${r}" ${r === selected ? "selected" : ""}>${RESOURCE_LABEL[r]}</option>`).join("");
}

function renderActions() {
  const g = S.game;
  const box = el("pn-actions");
  if (!g) { box.innerHTML = ""; return; }

  if (g.getPhase() === "over") {
    const winner = g.getWinner();
    const standings = [0, 1, 2]
      .map((seat) => ({ seat, vp: g.vp(seat), cities: g.citiesOf(seat).length, settlements: g.settlementsOf(seat).length }))
      .sort((a, b) => b.vp - a.vp);
    box.innerHTML = `<div class="pn-offer pn-end">
      <p><strong>${winner === HUMAN ? "You win." : `${NAMES[winner]} wins.`}</strong>
      ${g.isFuse() ? "The 150-turn fuse ended the game, so the highest VP takes it." : `First to 10 VP, in round ${Math.floor(g.getTurnNumber() / 3) + 1}.`}</p>
      <table class="pn-standings"><thead><tr><th>Seat</th><th>VP</th><th>Cities</th><th>Settlements</th></tr></thead>
      <tbody>${standings.map((s) => `<tr><td>${NAMES[s.seat]}</td><td>${s.vp}</td><td>${s.cities}</td><td>${s.settlements}</td></tr>`).join("")}</tbody></table>
      <div class="pn-btn-row"><button class="pn-btn pn-btn-solid" data-action="new-game">Play again, new board</button></div>
    </div>`;
    return;
  }

  if (S.pendingOffer) {
    const { offer } = S.pendingOffer;
    box.innerHTML = `<div class="pn-offer">
      <p><strong>${NAMES[offer.fromSeat]} offers you a trade:</strong> you give ${handText(offer.receive)}, you get ${handText(offer.give)}.</p>
      <p class="pn-reason">${esc(offer.reason)}</p>
      <div class="pn-btn-row">
        <button class="pn-btn pn-btn-solid" data-action="offer-accept">Accept</button>
        <button class="pn-btn" data-action="offer-reject">Reject</button>
      </div>
    </div>`;
    return;
  }

  if (S.discardState) {
    const { counts, needed } = S.discardState;
    const chosen = handTotal(counts);
    const hand = g.handOf(HUMAN);
    box.innerHTML = `<p class="pn-hint">A 7 was rolled and you hold ${handTotal(hand)} cards. Choose ${needed} to discard (${chosen} chosen).</p>` +
      RESOURCES.map((r) => `<div class="pn-stepper-row">
        <span class="pn-stepper-name">${RESOURCE_LABEL[r]}</span>
        <span class="pn-stepper-have">have ${hand[r]}</span>
        <button class="pn-step-btn" data-action="discard-minus" data-res="${r}" ${counts[r] <= 0 ? "disabled" : ""}>-</button>
        <span class="pn-step-count">${counts[r]}</span>
        <button class="pn-step-btn" data-action="discard-plus" data-res="${r}" ${counts[r] >= hand[r] || chosen >= needed ? "disabled" : ""}>+</button>
      </div>`).join("") +
      `<button class="pn-btn pn-btn-solid" data-action="discard-confirm" ${chosen !== needed ? "disabled" : ""}>Discard ${needed} cards</button>`;
    return;
  }

  if (S.victimChoice) {
    box.innerHTML = `<p class="pn-hint">Steal a random card from whom?</p><div class="pn-btn-row">` +
      S.victimChoice.victims.map((seat) =>
        `<button class="pn-btn" data-action="victim" data-seat="${seat}">${NAMES[seat]} (${g.handCount(seat)} cards)</button>`).join("") +
      `</div>`;
    return;
  }

  if (S.picker === "year-of-plenty") {
    box.innerHTML = `<p class="pn-hint">Year of Plenty: take any two resources from the bank.</p>
      <div class="pn-trade-grid">
        <div class="pn-field"><label for="pn-yop-1">First</label><select id="pn-yop-1">${resourceOptions("wheat")}</select></div>
        <span class="pn-trade-arrow">+</span>
        <div class="pn-field"><label for="pn-yop-2">Second</label><select id="pn-yop-2">${resourceOptions("ore")}</select></div>
      </div>
      <div class="pn-btn-row">
        <button class="pn-btn pn-btn-solid" data-action="yop-confirm">Take both</button>
        <button class="pn-btn" data-action="picker-cancel">Cancel</button>
      </div>`;
    return;
  }

  if (S.picker === "monopoly") {
    box.innerHTML = `<p class="pn-hint">Monopoly: name a resource and take every card of it from Marlowe and Vera.</p>
      <div class="pn-field"><label for="pn-mono-res">Resource</label><select id="pn-mono-res">${resourceOptions("ore")}</select></div>
      <div class="pn-btn-row">
        <button class="pn-btn pn-btn-solid" data-action="mono-confirm">Play Monopoly</button>
        <button class="pn-btn" data-action="picker-cancel">Cancel</button>
      </div>`;
    return;
  }

  switch (S.mode) {
    case "setup-vertex":
      box.innerHTML = `<p class="pn-hint">Click a glowing vertex to place your settlement. Pips under a number show how often it rolls: 6 and 8 are best. Ports on the coast improve bank trades.</p>`;
      return;
    case "setup-road":
      box.innerHTML = `<p class="pn-hint">Now click a glowing edge next to it for your road.</p>
        <button class="pn-btn" data-action="setup-back">Choose a different vertex</button>`;
      return;
    case "roll":
      box.innerHTML = `<button class="pn-btn pn-btn-solid" data-action="roll">Roll the dice</button>
        <p class="pn-hint">Production happens for everyone on the rolled number, then you trade and build.</p>`;
      return;
    case "robber-hex":
    case "knight-hex":
      box.innerHTML = `<p class="pn-hint">Click a hex to move the robber there. It blocks production and lets you steal from a neighbor.</p>` +
        (S.mode === "knight-hex" ? `<button class="pn-btn" data-action="picker-cancel">Cancel Knight</button>` : "");
      return;
    case "road-building":
      box.innerHTML = `<p class="pn-hint">Road Building: click ${S.freeRoads.length === 0 ? "the first" : "the second"} glowing edge for a free road.</p>
        <button class="pn-btn" data-action="picker-cancel">Cancel</button>`;
      return;
    case "build-road":
    case "build-settlement":
    case "build-city": {
      const what = S.mode.replace("build-", "");
      box.innerHTML = `<p class="pn-hint">Click a glowing ${what === "road" ? "edge" : "vertex"} to build the ${what}.</p>
        <button class="pn-btn" data-action="build-cancel">Cancel</button>`;
      return;
    }
    case "main": {
      const builds = legalBuilds(g, HUMAN);
      const has = (kind) => builds.some((b) => b.kind === kind);
      const hand = g.handOf(HUMAN);
      const bankGive = RESOURCES.find((r) => hand[r] >= g.portRate(HUMAN, r)) ?? "wood";
      box.innerHTML = `
        <p class="pn-subhead">Build</p>
        <button class="pn-btn" data-action="build" data-kind="road" ${has("road") ? "" : "disabled"}>Road <span class="pn-cost">${costText(COSTS.road)}</span></button>
        <button class="pn-btn" data-action="build" data-kind="settlement" ${has("settlement") ? "" : "disabled"}>Settlement, 1 VP <span class="pn-cost">${costText(COSTS.settlement)}</span></button>
        <button class="pn-btn" data-action="build" data-kind="city" ${has("city") ? "" : "disabled"}>City, 2 VP <span class="pn-cost">${costText(COSTS.city)}</span></button>
        <button class="pn-btn" data-action="buy-dev" ${has("buy-dev") ? "" : "disabled"}>Development card <span class="pn-cost">${costText(COSTS["dev-card"])}</span></button>
        <p class="pn-subhead">Trade with the bank or a port</p>
        <div class="pn-trade-grid">
          <div class="pn-field"><label for="pn-bank-give">You give</label><select id="pn-bank-give">${RESOURCES.map((r) => `<option value="${r}" ${r === bankGive ? "selected" : ""}>${g.portRate(HUMAN, r)} ${RESOURCE_LABEL[r]} (have ${hand[r]})</option>`).join("")}</select></div>
          <span class="pn-trade-arrow">-&gt;</span>
          <div class="pn-field"><label for="pn-bank-get">You get 1</label><select id="pn-bank-get">${resourceOptions("ore")}</select></div>
        </div>
        <button class="pn-btn" data-action="bank-trade">Make bank trade</button>
        <p class="pn-subhead">Offer a bot a trade (${3 - S.offersThisTurn} offers left this turn)</p>
        <div class="pn-field"><label for="pn-trade-target">Offer to</label>
          <select id="pn-trade-target"><option value="1">Marlowe</option><option value="2">Vera</option></select></div>
        <div class="pn-trade-grid">
          <div class="pn-field"><label for="pn-trade-give">You give</label>
            <select id="pn-trade-give">${RESOURCES.map((r) => `<option value="${r}">${RESOURCE_LABEL[r]} (have ${hand[r]})</option>`).join("")}</select></div>
          <span class="pn-trade-arrow">for</span>
          <div class="pn-field"><label for="pn-trade-get">You get</label><select id="pn-trade-get">${resourceOptions("brick")}</select></div>
        </div>
        <div class="pn-trade-grid">
          <div class="pn-field"><label for="pn-trade-give-n">Give count</label>
            <select id="pn-trade-give-n"><option>1</option><option>2</option><option>3</option></select></div>
          <span class="pn-trade-arrow"></span>
          <div class="pn-field"><label for="pn-trade-get-n">Get count</label>
            <select id="pn-trade-get-n"><option>1</option><option>2</option></select></div>
        </div>
        <button class="pn-btn" data-action="player-trade" ${S.offersThisTurn >= 3 ? "disabled" : ""}>Make offer</button>
        <p class="pn-subhead">Done?</p>
        <button class="pn-btn pn-btn-solid" data-action="end-turn">End turn</button>`;
      return;
    }
    default:
      box.innerHTML = `<p class="pn-hint">${S.busy ? "The bots are taking their turns. Watch the log." : "One moment."}</p>`;
  }
}

// ----- game flow -----

function checkOver() {
  if (S.game.getPhase() === "over") {
    S.mode = "over";
    clearHighlight();
    const winner = S.game.getWinner();
    banner(winner === HUMAN ? "You win." : `${NAMES[winner]} wins.`, "Final standings are in the actions panel.");
    renderAll();
    renderActions();
    return true;
  }
  return false;
}

async function advanceSetup() {
  const g = S.game;
  while (g.getPhase() === "setup" && g.getCurrentPlayer() !== HUMAN) {
    const seat = g.getCurrentPlayer();
    banner(`${NAMES[seat]} is placing`, "Snake order: you, Marlowe, Vera, Vera, Marlowe, you.");
    renderAll();
    renderActions();
    await sleep(750);
    const before = g.handOf(seat);
    const placement = chooseSetup(g, seat);
    g.setupPlaceSettlement(seat, placement.vertexId, placement.roadEdgeId);
    const gained = emptyHand();
    for (const r of RESOURCES) gained[r] = g.handOf(seat)[r] - before[r];
    log(`${NAMES[seat]} places a settlement and road${handTotal(gained) ? `, collecting ${handText(gained)}` : ""}.`, seat);
    renderAll();
  }
  if (g.getPhase() === "setup") {
    const second = g.settlementsOf(HUMAN).length === 1;
    S.mode = "setup-vertex";
    S.highlight.vertices = new Set(legalSetupPlacements(g, HUMAN).map((p) => p.vertexId));
    banner(second ? "Place your second settlement" : "Place your first settlement",
      second ? "You collect one resource from each hex it touches." : "Glowing vertices are legal spots.");
  } else {
    S.mode = "roll";
    banner("Your turn - roll the dice", "Setup is done. You go first.");
    log("Setup complete. Your turn.", HUMAN);
  }
  renderAll();
  renderActions();
}

function humanSetupVertex(vertexId) {
  const g = S.game;
  S.selectedVertex = vertexId;
  S.mode = "setup-road";
  S.highlight = { vertices: new Set(), hexes: new Set(),
    edges: new Set(legalSetupPlacements(g, HUMAN).filter((p) => p.vertexId === vertexId).map((p) => p.roadEdgeId)) };
  banner("Place your road", "Click a glowing edge next to your settlement.");
  renderAll();
  renderActions();
}

async function humanSetupRoad(edgeId) {
  const g = S.game;
  const before = g.handOf(HUMAN);
  g.setupPlaceSettlement(HUMAN, S.selectedVertex, edgeId);
  const gained = emptyHand();
  for (const r of RESOURCES) gained[r] = g.handOf(HUMAN)[r] - before[r];
  log(`You place a settlement and road${handTotal(gained) ? `, collecting ${handText(gained)}` : ""}.`, HUMAN);
  clearHighlight();
  S.mode = "idle";
  renderAll();
  renderActions();
  await advanceSetup();
}

async function humanRoll() {
  const g = S.game;
  const roll = g.rollDice();
  S.lastRoll = roll.total;
  log(`You roll ${roll.d1} + ${roll.d2} = ${roll.total}.`, HUMAN);
  if (roll.total === 7) {
    for (const seat of g.getPendingDiscards()) {
      if (seat === HUMAN) continue;
      const discards = chooseDiscard(g, seat);
      g.discardCards(seat, discards);
      log(`${NAMES[seat]} discards ${handText(discards)}.`, seat);
    }
    if (g.getPendingDiscards().includes(HUMAN)) {
      await requestHumanDiscard();
    }
    S.mode = "robber-hex";
    S.highlight.hexes = new Set(g.board.hexes.filter((h) => h.id !== g.getRobberHexId()).map((h) => h.id));
    banner("Move the robber", "Click a hex. It blocks production there, and you steal from a neighbor.");
  } else {
    if (roll.production.length) {
      const bySeat = new Map();
      for (const gain of roll.production) {
        const hand = bySeat.get(gain.seat) ?? emptyHand();
        hand[gain.resource] += gain.count;
        bySeat.set(gain.seat, hand);
      }
      for (const [seat, hand] of bySeat) {
        log(`${NAMES[seat]} ${seat === HUMAN ? "collect" : "collects"} ${handText(hand)}.`, seat);
      }
    } else {
      log("No production on that roll.");
    }
    enterMain();
  }
  renderAll();
  renderActions();
}

function enterMain() {
  S.mode = "main";
  clearHighlight();
  banner("Your turn - trade and build", "Build, trade, play a development card, then end your turn.");
}

function requestHumanDiscard() {
  return new Promise((resolve) => {
    const hand = S.game.handOf(HUMAN);
    S.discardState = { counts: emptyHand(), needed: Math.floor(handTotal(hand) / 2), resolve };
    banner("Discard half your hand", "A 7 was rolled.");
    renderAll();
    renderActions();
  });
}

function finishRobberChoice(hexId, cardId) {
  const g = S.game;
  const victims = stealableVictims(g, HUMAN, hexId);
  if (victims.length > 1) {
    S.victimChoice = { hexId, victims, cardId };
    clearHighlight();
    banner("Choose who to steal from", "The card itself is random.");
    renderAll();
    renderActions();
    return;
  }
  executeRobber(hexId, victims[0] ?? null, cardId);
}

function executeRobber(hexId, victimSeat, cardId) {
  const g = S.game;
  S.victimChoice = null;
  clearHighlight();
  const hex = g.board.hexes[hexId];
  const resource = TERRAIN_RESOURCE[hex.terrain];
  const where = resource ? `the ${hex.number} ${RESOURCE_LABEL[resource]}` : "the desert";
  if (cardId !== null && cardId !== undefined) {
    const check = validateDevPlay(g, HUMAN, cardId, { robberHexId: hexId, victimSeat }, S.devPlayedThisTurn);
    if (!check.ok) { log(`That Knight cannot be played: ${check.error}`); enterMain(); renderAll(); renderActions(); return; }
    const before = g.handOf(HUMAN);
    g.playDevCard(HUMAN, cardId, { robberHexId: hexId, victimSeat });
    S.devPlayedThisTurn = true;
    const gained = RESOURCES.find((r) => g.handOf(HUMAN)[r] > before[r]);
    log(`You play a Knight, move the robber to ${where}${victimSeat !== null ? `, and steal ${gained ? RESOURCE_LABEL[gained] : "a card"} from ${NAMES[victimSeat]}` : ""}.`, HUMAN);
    if (!checkOver()) enterMain();
  } else {
    const stolen = g.moveRobber(HUMAN, hexId, victimSeat);
    log(`You move the robber to ${where}${victimSeat !== null && stolen ? ` and steal ${RESOURCE_LABEL[stolen]} from ${NAMES[victimSeat]}` : ""}.`, HUMAN);
    enterMain();
  }
  renderAll();
  renderActions();
}

async function runBotTurns() {
  const g = S.game;
  S.busy = true;
  S.mode = "idle";
  clearHighlight();
  renderAll();
  renderActions();
  while (g.getPhase() === "playing" && g.getCurrentPlayer() !== HUMAN) {
    const seat = g.getCurrentPlayer();
    banner(`${NAMES[seat]} is taking a turn`, "Watch the log.");
    renderAll();
    renderActions();
    await sleep(650);
    const gen = botTurn(g, seat, { names: NAMES, humanSeat: HUMAN });
    let step = gen.next();
    while (!step.done) {
      const event = step.value;
      if (event.type === "log") {
        if (event.text.includes(" rolls ")) {
          const match = event.text.match(/= (\d+)\./);
          if (match) S.lastRoll = Number(match[1]);
        }
        log(event.text, event.seat);
        renderAll();
        await sleep(620);
        step = gen.next();
      } else if (event.type === "human-discard") {
        await requestHumanDiscard();
        banner(`${NAMES[seat]} is taking a turn`, "Watch the log.");
        renderActions();
        step = gen.next();
      } else if (event.type === "offer") {
        const accept = await requestOffer(event.offer);
        banner(`${NAMES[seat]} is taking a turn`, "Watch the log.");
        renderActions();
        step = gen.next(accept);
      } else {
        step = gen.next();
      }
    }
    renderAll();
    if (checkOver()) { S.busy = false; return; }
    await sleep(350);
  }
  S.busy = false;
  if (checkOver()) return;
  S.devPlayedThisTurn = false;
  S.offersThisTurn = 0;
  S.mode = "roll";
  banner("Your turn - roll the dice", "");
  renderAll();
  renderActions();
}

function requestOffer(offer) {
  return new Promise((resolve) => {
    S.pendingOffer = { offer, resolve };
    banner(`${NAMES[offer.fromSeat]} offers you a trade`, "Accept or reject in the actions panel.");
    renderAll();
    renderActions();
  });
}

function startBuildMode(kind) {
  const g = S.game;
  const builds = legalBuilds(g, HUMAN).filter((b) => b.kind === kind);
  if (!builds.length) return;
  S.mode = `build-${kind}`;
  clearHighlight();
  if (kind === "road") S.highlight.edges = new Set(builds.map((b) => b.edgeId));
  else S.highlight.vertices = new Set(builds.map((b) => b.vertexId));
  banner(`Build a ${kind}`, `Click a glowing ${kind === "road" ? "edge" : "vertex"}.`);
  renderAll();
  renderActions();
}

function finishBuild(kind, id) {
  const g = S.game;
  if (kind === "road") { g.buildRoad(HUMAN, id); log("You build a road.", HUMAN); }
  if (kind === "settlement") { g.buildSettlement(HUMAN, id); log("You build a settlement. That is 1 VP.", HUMAN); }
  if (kind === "city") { g.buildCity(HUMAN, id); log("You upgrade a settlement to a city. That is 2 VP.", HUMAN); }
  if (!checkOver()) enterMain();
  renderAll();
  renderActions();
}

function playDevCard(cardId) {
  const g = S.game;
  const card = g.devCardsOf(HUMAN).find((c) => c.id === cardId);
  if (!card) return;
  if (card.type === "knight") {
    S.knightCardId = cardId;
    S.mode = "knight-hex";
    clearHighlight();
    S.highlight.hexes = new Set(g.board.hexes.filter((h) => h.id !== g.getRobberHexId()).map((h) => h.id));
    banner("Play a Knight - move the robber", "Click a hex.");
  } else if (card.type === "road-building") {
    const candidates = legalFreeRoadEdges([]);
    if (!candidates.length) {
      log("Road Building needs two connected free edges, and there is no legal pair right now.");
      return;
    }
    S.knightCardId = cardId;
    S.freeRoads = [];
    S.mode = "road-building";
    clearHighlight();
    S.highlight.edges = new Set(candidates);
    banner("Play Road Building", "Click two glowing edges for free roads.");
  } else if (card.type === "year-of-plenty") {
    S.knightCardId = cardId;
    S.picker = "year-of-plenty";
    banner("Play Year of Plenty", "Pick two resources.");
  } else if (card.type === "monopoly") {
    S.knightCardId = cardId;
    S.picker = "monopoly";
    banner("Play Monopoly", "Name a resource.");
  }
  renderAll();
  renderActions();
}

function legalFreeRoadEdges(chosen) {
  const g = S.game;
  const taken = new Set([0, 1, 2].flatMap((s) => g.roadsOf(s)));
  const out = [];
  for (const edge of g.board.edges) {
    if (taken.has(edge.id) || chosen.includes(edge.id)) continue;
    if (chosen.length === 1) {
      if (validateRoadBuilding(g, HUMAN, [chosen[0], edge.id]).ok) out.push(edge.id);
    } else {
      const hasPair = g.board.edges.some((other) =>
        other.id !== edge.id && !taken.has(other.id) &&
        validateRoadBuilding(g, HUMAN, [edge.id, other.id]).ok);
      if (hasPair) out.push(edge.id);
    }
  }
  return out;
}

function finishDevPlay(options, logText) {
  const g = S.game;
  const check = validateDevPlay(g, HUMAN, S.knightCardId, options, S.devPlayedThisTurn);
  if (!check.ok) {
    log(`That card cannot be played: ${check.error}`);
  } else {
    g.playDevCard(HUMAN, S.knightCardId, options);
    S.devPlayedThisTurn = true;
    log(logText, HUMAN);
  }
  S.knightCardId = null;
  S.picker = null;
  S.freeRoads = [];
  if (!checkOver()) enterMain();
  renderAll();
  renderActions();
}

// ----- events -----

el("pn-board").addEventListener("click", (event) => {
  const target = event.target.closest("[data-kind]");
  if (!target || S.busy) return;
  const kind = target.dataset.kind;
  const id = Number(target.dataset.id);
  if (kind === "vertex" && S.mode === "setup-vertex") humanSetupVertex(id);
  else if (kind === "edge" && S.mode === "setup-road") humanSetupRoad(id);
  else if (kind === "hex" && S.mode === "robber-hex") finishRobberChoice(id, null);
  else if (kind === "hex" && S.mode === "knight-hex") finishRobberChoice(id, S.knightCardId);
  else if (kind === "edge" && S.mode === "build-road") finishBuild("road", id);
  else if (kind === "vertex" && S.mode === "build-settlement") finishBuild("settlement", id);
  else if (kind === "vertex" && S.mode === "build-city") finishBuild("city", id);
  else if (kind === "edge" && S.mode === "road-building") {
    S.freeRoads.push(id);
    if (S.freeRoads.length === 2) {
      finishDevPlay({ roadEdges: [...S.freeRoads] }, "You play Road Building and place two free roads.");
    } else {
      clearHighlight();
      S.highlight.edges = new Set(legalFreeRoadEdges(S.freeRoads));
      banner("Play Road Building", "Now click the second glowing edge.");
      renderAll();
      renderActions();
    }
  }
});

document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-action]");
  if (!button || button.disabled) return;
  const g = S.game;
  const action = button.dataset.action;

  if (action === "new-game") { startGame(randomSeed()); return; }
  if (action === "roll" && S.mode === "roll") { S.mode = "idle"; renderActions(); await humanRoll(); return; }
  if (action === "setup-back") {
    S.mode = "setup-vertex";
    clearHighlight();
    S.highlight.vertices = new Set(legalSetupPlacements(g, HUMAN).map((p) => p.vertexId));
    banner("Place your settlement", "Glowing vertices are legal spots.");
    renderAll(); renderActions(); return;
  }
  if (action === "build") { startBuildMode(button.dataset.kind); return; }
  if (action === "build-cancel" || action === "picker-cancel") {
    S.picker = null; S.knightCardId = null; S.freeRoads = [];
    enterMain(); renderAll(); renderActions(); return;
  }
  if (action === "buy-dev") {
    const card = g.buyDevCard(HUMAN);
    log(`You buy a development card: ${DEV_LABEL[card.type]}.${card.type === "victory-point" ? " It counts toward your VP in secret." : " It cannot be played until your next turn."}`, HUMAN);
    if (!checkOver()) enterMain();
    renderAll(); renderActions(); return;
  }
  if (action === "play-dev") { playDevCard(Number(button.dataset.card)); return; }
  if (action === "yop-confirm") {
    const resources = [el("pn-yop-1").value, el("pn-yop-2").value];
    finishDevPlay({ resources }, `You play Year of Plenty and take ${resources.map((r) => RESOURCE_LABEL[r]).join(" and ")}.`);
    return;
  }
  if (action === "mono-confirm") {
    const resource = el("pn-mono-res").value;
    const before = g.handOf(HUMAN)[resource];
    const cardId = S.knightCardId;
    const check = validateDevPlay(g, HUMAN, cardId, { resource }, S.devPlayedThisTurn);
    if (check.ok) {
      g.playDevCard(HUMAN, cardId, { resource });
      S.devPlayedThisTurn = true;
      log(`You play Monopoly on ${RESOURCE_LABEL[resource]} and take ${g.handOf(HUMAN)[resource] - before} cards.`, HUMAN);
    }
    S.knightCardId = null; S.picker = null;
    if (!checkOver()) enterMain();
    renderAll(); renderActions(); return;
  }
  if (action === "victim") {
    const choice = S.victimChoice;
    executeRobber(choice.hexId, Number(button.dataset.seat), choice.cardId);
    return;
  }
  if (action === "discard-plus" || action === "discard-minus") {
    const r = button.dataset.res;
    S.discardState.counts[r] += action === "discard-plus" ? 1 : -1;
    renderActions(); return;
  }
  if (action === "discard-confirm") {
    const { counts, resolve } = S.discardState;
    g.discardCards(HUMAN, counts);
    log(`You discard ${handText(counts)}.`, HUMAN);
    S.discardState = null;
    renderAll(); renderActions();
    resolve();
    return;
  }
  if (action === "offer-accept" || action === "offer-reject") {
    const { resolve } = S.pendingOffer;
    S.pendingOffer = null;
    renderActions();
    resolve(action === "offer-accept");
    return;
  }
  if (action === "bank-trade") {
    const give = el("pn-bank-give").value;
    const get = el("pn-bank-get").value;
    if (give === get) { log("A bank trade must give and receive different resources."); return; }
    const rate = g.portRate(HUMAN, give);
    if (g.handOf(HUMAN)[give] < rate) {
      log(`You need ${rate} ${RESOURCE_LABEL[give]} for that trade and hold ${g.handOf(HUMAN)[give]}.`);
      return;
    }
    g.tradeWithBank(HUMAN, give, get);
    log(`You trade ${rate} ${RESOURCE_LABEL[give]} to the bank for 1 ${RESOURCE_LABEL[get]}.`, HUMAN);
    renderAll(); renderActions(); return;
  }
  if (action === "player-trade") {
    const target = Number(el("pn-trade-target").value);
    const giveRes = el("pn-trade-give").value;
    const getRes = el("pn-trade-get").value;
    const giveN = Number(el("pn-trade-give-n").value);
    const getN = Number(el("pn-trade-get-n").value);
    if (giveRes === getRes) { log("Offer a different resource than the one you want."); return; }
    if (g.handOf(HUMAN)[giveRes] < giveN) { log(`You only hold ${g.handOf(HUMAN)[giveRes]} ${RESOURCE_LABEL[giveRes]}.`); return; }
    if (g.handOf(target)[getRes] < getN) {
      log(`${NAMES[target]} does not hold ${getN} ${RESOURCE_LABEL[getRes]} to trade.`, target);
      return;
    }
    const give = { ...emptyHand(), [giveRes]: giveN };
    const receive = { ...emptyHand(), [getRes]: getN };
    S.offersThisTurn += 1;
    const verdict = evaluateTrade(g, target, receive, give, HUMAN);
    if (verdict.accept) {
      g.tradeWithPlayer(HUMAN, target, give, receive);
      log(`You trade ${handText(give)} to ${NAMES[target]} for ${handText(receive)}. ${NAMES[target]}: "${verdict.reason}"`, HUMAN);
    } else {
      log(`${NAMES[target]} rejects your offer of ${handText(give)} for ${handText(receive)}: "${verdict.reason}"`, target);
    }
    renderAll(); renderActions(); return;
  }
  if (action === "end-turn" && S.mode === "main") {
    g.endTurn();
    log("You end your turn.", HUMAN);
    if (checkOver()) return;
    await runBotTurns();
    return;
  }
});

function randomSeed() {
  return Math.random().toString(36).slice(2, 9);
}

function startGame(seed) {
  S.seed = seed;
  S.game = new PioneersGame({ seed });
  S.mode = "idle";
  S.busy = false;
  S.devPlayedThisTurn = false;
  S.offersThisTurn = 0;
  S.lastRoll = null;
  S.discardState = null;
  S.pendingOffer = null;
  S.victimChoice = null;
  S.picker = null;
  S.knightCardId = null;
  S.freeRoads = [];
  clearHighlight();
  el("pn-log").innerHTML = "";
  const url = new URL(window.location.href);
  url.searchParams.set("seed", seed);
  window.history.replaceState(null, "", url);
  log(`New game, seed ${seed}. You are cyan, Marlowe is amber, Vera is rose.`);
  log("Setup draft: you place first and last.");
  banner("Place your first settlement", "Glowing vertices are legal spots.");
  renderAll();
  renderActions();
  advanceSetup();
}

const params = new URLSearchParams(window.location.search);
startGame(params.get("seed") || randomSeed());
