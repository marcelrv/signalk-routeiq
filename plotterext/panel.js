/**
 * RouteIQ panel — Freeboard-SK plotter extension.
 *
 * The host chartplotter renders the chart and owns the route edit buffer;
 * this panel only supplies geometry. Flow: read the visible route's points
 * (first = start, last = destination, middle = via), ask the server-side
 * routing engine for a safe path, hand back the engine's simplified
 * `waypoints` with route.replace (staged, unsaved), and render the engine's
 * `itinerary` (major turns, legs, crossings). All simplification and leg
 * aggregation happens server-side — this file only renders.
 */
import { connectExtension } from "./bus/extension.js";

const API = "/signalk/v1/api/router";
// The routing database's POI model: wholes (0 harbour, 1 lock, 2 bridge) and
// parts (5 lock_chamber, 6 bridge_span, drawn with the lock / bridge icon).
// An unknown type is skipped, never shown as a harbour.
const POI_TYPES = {
  0: "harbour",
  1: "lock",
  2: "bridge",
  5: "lock",
  6: "bridge",
};
const CROSSING_COLORS = {
  lock: "#f59e0b",
  fixed: "#ef4444",
  opening: "#22c55e",
};
/* Overhead power line (bridge POI of kind "cable"); same as the webapp. */
const CABLE_COLOR = "#64748b";
const POI_COLORS = {
  harbour: "#3b8fd4",
  lock: "#f59e0b",
  bridge: "#ef4444",
  fairway: "#8b5cf6",
  waterway: "#14b8a6",
};

/* Same icons as the webapp (poiIcon in public/index.html) — keep in sync. */
function poiIcon(type, props, size) {
  size = size || 14;
  if (type === "bridge") {
    // An overhead power line (`kind` "cable", sent by the server; absent
    // means a bridge) gets a pylon, whatever its subtype.
    if (props.kind === "cable") {
      return (
        '<svg width="' +
        size +
        '" height="' +
        size +
        '" viewBox="0 0 22 22"><polyline points="7,19 11,3 15,19" stroke="white" stroke-width="2" fill="none" stroke-linejoin="round" stroke-linecap="round"/><line x1="5" y1="7" x2="17" y2="7" stroke="white" stroke-width="2" stroke-linecap="round"/><line x1="8.7" y1="12.5" x2="13.3" y2="12.5" stroke="white" stroke-width="1.5" stroke-linecap="round"/><path d="M5 7 Q3 11 1 11 M17 7 Q19 11 21 11" stroke="white" stroke-width="1.2" fill="none" stroke-linecap="round"/></svg>'
      );
    }
    if (props.subtype === "opening") {
      return (
        '<svg width="' +
        size +
        '" height="' +
        size +
        '" viewBox="0 0 22 22"><line x1="3" y1="11" x2="7" y2="11" stroke="white" stroke-width="2" stroke-linecap="round"/><line x1="7" y1="11" x2="9.7" y2="3.5" stroke="white" stroke-width="2" stroke-linecap="round"/><line x1="15" y1="11" x2="19" y2="11" stroke="white" stroke-width="2" stroke-linecap="round"/><line x1="7" y1="11" x2="7" y2="18" stroke="white" stroke-width="2" stroke-linecap="round"/><line x1="15" y1="11" x2="15" y2="18" stroke="white" stroke-width="2" stroke-linecap="round"/></svg>'
      );
    }
    return (
      '<svg width="' +
      size +
      '" height="' +
      size +
      '" viewBox="0 0 22 22"><line x1="3" y1="11" x2="19" y2="11" stroke="white" stroke-width="2" stroke-linecap="round"/><line x1="7" y1="11" x2="7" y2="18" stroke="white" stroke-width="2" stroke-linecap="round"/><line x1="15" y1="11" x2="15" y2="18" stroke="white" stroke-width="2" stroke-linecap="round"/></svg>'
    );
  }
  if (type === "lock") {
    return (
      '<svg width="' +
      size +
      '" height="' +
      size +
      '" viewBox="0 0 22 22"><line x1="3" y1="8" x2="3" y2="18" stroke="white" stroke-width="2" stroke-linecap="round"/><line x1="3" y1="18" x2="19" y2="18" stroke="white" stroke-width="2" stroke-linecap="round"/><line x1="19" y1="8" x2="19" y2="18" stroke="white" stroke-width="2" stroke-linecap="round"/><polyline points="8,14 11,16 14,14" stroke="white" stroke-width="1.5" fill="none" stroke-linejoin="round"/><line x1="11" y1="14" x2="11" y2="10" stroke="white" stroke-width="1.5" stroke-linecap="round"/></svg>'
    );
  }
  return { harbour: "⚓", fairway: "⛵", waterway: "💧" }[type] || "📍";
}

function poiBadge(type, props, color) {
  const span = document.createElement("span");
  span.className = "poi-badge";
  span.style.background = color;
  span.innerHTML = poiIcon(type, props);
  return span;
}

const $ = (id) => document.getElementById(id);

let client = null;
let routes = []; // visible set from route.list
let selectedId = null;
let busy = false;
let engineReady = false;
let tidesAvailable = false;
let cfg = { averageSpeedKnots: 5 };
let units = { distance: "naut-mile" };
// Per-route calculation session:
//   requestPoints — the user's original start/via/end (survives re-calcs)
//   generated     — the points we last wrote with route.replace
//   requestAt     — per generated point, the index of the request point it
//                   is (start, a via, the end), or -1 for a point in between
//   revertPoints  — the points before our first replace (for Revert)
//   result        — the engine's last result, minus its geometry features:
//                   sent back on save so the server can attach its passage
//                   profile (times, waits) to the saved route resource
//   profiledRev   — the host rev the profile was last attached for
const sessions = new Map();
// Points of a stored route as it was loaded, for routes this panel has not
// calculated: an edit made on the chart afterwards is told apart from the
// route as saved by comparing against this (see currentRequestPoints).
const baselines = new Map();
// Click-start / via / destination planning, fed by chart actions and by
// map.pick. Until the destination is known there is no route on the chart
// (a route needs two points), so the start and any early vias live here;
// from then on the plan is a draft route (routeId) and its request points
// live in `sessions` like any other route's.
//   start    — route point { position, name, href? }
//   fromVessel — the start is the vessel position, not a chosen point
//   vias     — vias added before the draft existed
//   routeId  — the draft once created
let planning = null;
// Route vertices ([lon, lat]) of the result on show, for drawing a warning's
// stretch (`at` vertex ranges) on the host's highlight overlay.
let routeVertices = [];
let highlightShown = false;
let pendingPick = null; // { pickId, actionId } of our map.pick in flight

init().catch((e) => {
  $("unsupported").style.display = "block";
  $("unsupported").textContent =
    "Failed to connect to the chartplotter: " + (e?.message || e);
});

async function init() {
  client = await connectExtension();

  if (!client.hasCapability("routes")) {
    $("unsupported").style.display = "block";
    return;
  }
  $("main").style.display = "block";

  // Non-fatal extras: plugin config (avg speed, coast distance default),
  // display units, engine status, waypoint list.
  await Promise.allSettled([
    fetch(API + "/config")
      .then((r) => r.json())
      .then((c) => {
        cfg = { ...cfg, ...c };
      }),
    client.hasCapability("units")
      ? client.call("units.get").then((r) => {
          units = { ...units, ...r.units };
        })
      : Promise.resolve(),
  ]);
  await checkEngine();
  // The server checks daily; an open panel looks at what it found now and then.
  const updatePoll = window.setInterval(showDatabaseUpdates, DB_UPDATE_POLL_MS);
  window.addEventListener("pagehide", () => window.clearInterval(updatePoll));
  await checkTides();
  loadWaypoints();

  await client.subscribe(["route.**"], onRouteEvent);
  await refreshRoutes();

  $("route-select").addEventListener("change", () => {
    selectedId = $("route-select").value || null;
    renderRouteState();
  });
  $("route-refresh").addEventListener("click", () => {
    checkEngine();
    loadWaypoints();
    refreshRoutes();
  });
  $("btn-calc").addEventListener("click", () => run(calculate));
  $("btn-revert").addEventListener("click", () => run(revert));
  $("btn-save").addEventListener("click", () => run(save));
  $("btn-dest").addEventListener("click", () => run(routeToDestination));
  $("btn-wp").addEventListener("click", () => run(routeToWaypoint));
  $("wp-select").addEventListener("change", () => {
    $("btn-wp").disabled = !$("wp-select").value;
  });
  $("poi-go").addEventListener("click", () => run(searchPois));
  $("poi-query").addEventListener("keydown", (e) => {
    if (e.key === "Enter") run(searchPois);
  });

  $("tide-cb").addEventListener("change", () => {
    $("tide-depart").style.display = $("tide-cb").checked ? "" : "none";
    if ($("tide-cb").checked) syncDepartureToNow();
  });
  $("departure-time").addEventListener("change", () => {
    // Only a real edit counts — setDepartureInput() does not fire this.
    departureEdited = true;
  });
  // "Best…" toggles the departure list: scan on first click, hide on the next.
  $("btn-departures").addEventListener("click", () => {
    if (depScanVisible) hideDepartures();
    else run(scanDepartures);
  });

  // Pick planner: each 📍 asks the host for one tap on the chart and feeds
  // the answer through the same path as the matching chart action.
  if (client.hasCapability("map.pick")) {
    $("plan-section").style.display = "";
    await client.subscribe(["map.picked"], onPicked);
    $("plan-start-vessel").addEventListener("click", () =>
      run(async () => startPlanning(await vesselStartPoint())),
    );
    $("plan-start-pick").addEventListener("click", () =>
      run(() => pick("route-from", "Tap the start of the route")),
    );
    $("plan-dest-pick").addEventListener("click", () =>
      run(() => pick("set-dest", "Tap the destination")),
    );
    $("plan-via-pick").addEventListener("click", () =>
      run(() => pick("add-via", "Tap a point to route via")),
    );
    $("plan-clear").addEventListener("click", () => endPlanning());
    renderPlan();
  }

  // Chart actions. A host remembers action visibility only for as long as it
  // runs, so after a panel reload put it back in line with `planning` (null).
  if (client.hasCapability("actions")) {
    syncActionVisibility();
    await client.subscribe(["action.invoked"], (_name, inv) => onAction(inv));
  }
  // A panel loaded by an action gets that action in its handshake instead of
  // as an event.
  if (client.context?.invocation) onAction(client.context.invocation);
}

/* ---------- chart actions + planning session ---------- */

/** Route point for an action/pick target: the feature's own position when it
 * has one, its name, and the waypoint link when it is a waypoint. */
function targetPoint(target) {
  const pos = target?.featurePosition ?? target?.position;
  if (
    !Array.isArray(pos) ||
    typeof pos[0] !== "number" ||
    typeof pos[1] !== "number"
  ) {
    return null;
  }
  const p = { position: [pos[0], pos[1]] };
  if (typeof target.name === "string" && target.name) p.name = target.name;
  // Only a waypoint reference is a valid point link — a note's href would be
  // rejected by route.create/route.replace.
  if (
    target.kind === "waypoint" &&
    typeof target.href === "string" &&
    target.href.indexOf("/resources/waypoints/") === 0
  ) {
    p.href = target.href;
  }
  return p;
}

async function onAction(inv) {
  const actionId = inv?.actionId;
  const target = inv?.target;
  if (!actionId || !target) return;
  if (busy) {
    setStatus(
      "route-status",
      "RouteIQ is still busy — try again when it has finished.",
      "error",
    );
    return;
  }
  // The panel's own buttons wait for the engine; actions must too. The flag
  // is only refreshed on demand, so look again before turning the user away.
  if (!engineReady) await checkEngine();
  if (!engineReady) {
    setStatus(
      "route-status",
      "The routing engine is not ready yet — try again shortly.",
      "error",
    );
    return;
  }

  if (actionId === "optimise" || actionId === "best-departure") {
    if (!target.routeId) {
      setStatus(
        "route-status",
        "This chartplotter did not hand over that route — open it for editing and use Auto-route.",
        "error",
      );
      return;
    }
    // Busy from the start, so nothing else can begin while the list refreshes.
    await run(async () => {
      selectedId = target.routeId;
      await refreshRoutes(target.routeId);
      if (selectedId !== target.routeId) {
        setStatus("route-status", "That route is no longer on the chart.", "");
        return;
      }
      await (actionId === "optimise" ? calculate() : bestDeparture());
    });
    return;
  }

  const point = targetPoint(target);
  if (!point) {
    setStatus("route-status", "No position for that target.", "error");
    return;
  }
  if (actionId === "route-from") {
    await run(() => startPlanning(point));
  } else if (actionId === "set-dest") {
    await run(() => setDestination(point));
  } else if (actionId === "add-via") {
    await run(() => addVia(point));
  }
}

function setActionsVisible(ids, visible) {
  if (!client.hasCapability("actions")) return;
  // Cosmetic: a failure only means the menu shows a stale entry, which the
  // handlers below cope with.
  client.call("actions.setVisibility", { ids, visible }).catch(() => {});
}

async function vesselStartPoint() {
  const pos = await vesselPosition();
  return {
    position: [pos.longitude, pos.latitude],
    name: "Start",
    fromVessel: true,
  };
}

function planningRoute() {
  return planning?.routeId
    ? routes.find((r) => r.routeId === planning.routeId) || null
    : null;
}

async function startPlanning(start) {
  const fromVessel = !!start.fromVessel;
  delete start.fromVessel;
  if (!start.name) start.name = "Start";

  // Destination already chosen (the draft is on the chart): move its start
  // and recalculate, so start and destination can be set in either order.
  if (planningRoute()) {
    const plan = planning;
    const derived = await currentRequestPoints(plan.routeId);
    if (planning !== plan) return; // draft left the chart meanwhile
    selectedId = plan.routeId;
    await calculate([start, ...derived.requestPoints.slice(1)], derived);
    // Only once routed: a failed move leaves the plan on the old start.
    plan.start = start;
    plan.fromVessel = fromVessel;
    renderPlan();
    return;
  }

  // Destination chosen first (no vessel position to route from): now both
  // ends are known, so the draft can be created.
  if (planning?.dest) {
    planning.start = start;
    planning.fromVessel = fromVessel;
    await createPlanDraft();
    return;
  }

  // A start chosen again before the destination moves the start; vias
  // already added stay (Clear is the way to start over).
  planning = {
    start,
    dest: null,
    fromVessel,
    vias: planning?.vias || [],
    routeId: null,
  };
  syncActionVisibility();
  setStatus(
    "route-status",
    "Start set. Right-click the destination" +
      (client.hasCapability("map.pick") ? ", or tap 📍." : "."),
    "ok",
  );
  renderPlan();
}

async function setDestination(dest) {
  if (!dest.name) dest.name = "Destination";

  // Draft already on the chart: move its destination and recalculate.
  if (planningRoute()) {
    const plan = planning;
    const derived = await currentRequestPoints(plan.routeId);
    if (planning !== plan) return; // draft left the chart meanwhile
    selectedId = plan.routeId;
    await calculate([...derived.requestPoints.slice(0, -1), dest], derived);
    return;
  }

  // No start yet: route from the vessel, or — without a vessel position —
  // keep the destination and wait for a start.
  if (!planning?.start) {
    let vessel = null;
    try {
      vessel = await vesselStartPoint();
    } catch {
      // no position fix; handled below
    }
    if (!vessel) {
      planning = planning || { start: null, fromVessel: false, vias: [] };
      planning.dest = dest;
      planning.routeId = null;
      syncActionVisibility();
      setStatus(
        "route-status",
        "Destination set. No vessel position — right-click the start" +
          (client.hasCapability("map.pick") ? ", or tap 📍." : "."),
        "ok",
      );
      renderPlan();
      return;
    }
    delete vessel.fromVessel;
    planning = {
      start: vessel,
      fromVessel: true,
      vias: planning?.vias || [],
      routeId: null,
    };
    syncActionVisibility();
  }
  planning.dest = dest;
  await createPlanDraft();
}

/** Both ends known: create the draft route and calculate it. Like the other
 * auto-created routes it replaces our previous unsaved draft instead of
 * piling up next to it. */
async function createPlanDraft() {
  const plan = planning;
  await discardPendingAutoRoute();
  const dest = plan.dest;
  const vias = plan.vias.map((v, i) => ({
    ...v,
    name: v.name || "Via " + (i + 1),
  }));
  const { routeId } = await client.call("route.create", {
    name: "RouteIQ to " + dest.name,
    points: [plan.start, ...vias, dest],
  });
  lastAutoRouteId = routeId;
  selectedId = routeId;
  if (planning !== plan) return; // plan ended meanwhile
  plan.routeId = routeId;
  await refreshRoutes(routeId);
  renderPlan();
  // No session yet, so calculate() takes the draft's points (start, vias,
  // destination) as the request points.
  await calculate();
  // Kept until routed: without a session the Plan section counts these.
  plan.vias = [];
}

async function addVia(via) {
  if (!planning) {
    setStatus("route-status", "Set a start or destination first.", "error");
    return;
  }
  if (!planningRoute()) {
    // Start or destination still missing — keep it for when the draft is
    // created.
    planning.vias.push(via);
    setStatus(
      "route-status",
      planning.dest
        ? "Via added. Now set the start."
        : "Via added. Now set the destination.",
      "ok",
    );
    renderPlan();
    return;
  }
  // The new via goes last, just before the destination. Starting from the
  // current request points keeps any reordering the user did on the chart.
  const plan = planning;
  const derived = await currentRequestPoints(plan.routeId);
  if (planning !== plan) return; // draft left the chart meanwhile
  const req = derived.requestPoints;
  if (!via.name) via.name = "Via " + (req.length - 1);
  selectedId = plan.routeId;
  await calculate([...req.slice(0, -1), via, req[req.length - 1]], derived);
  renderPlan();
}

function endPlanning() {
  if (!planning) return;
  // A pick still waiting for a tap belongs to this plan.
  if (pendingPick) {
    client
      .call("map.cancelPick", { pickId: pendingPick.pickId })
      .catch(() => {});
    pendingPick = null;
  }
  // The draft is the user's now ("the route stays on the chart"), so the
  // next auto-route must not discard it as its own leftover.
  if (planning.routeId && lastAutoRouteId === planning.routeId) {
    lastAutoRouteId = null;
  }
  planning = null;
  syncActionVisibility();
  renderPlan();
}

/** "Set start" and "Set destination" always show; "Add via" only inside a
 * plan. */
function syncActionVisibility() {
  setActionsVisible(["add-via"], !!planning);
}

async function pick(actionId, prompt) {
  if (pendingPick) {
    client
      .call("map.cancelPick", { pickId: pendingPick.pickId })
      .catch(() => {});
    pendingPick = null;
  }
  try {
    const { pickId } = await client.call("map.pick", {
      prompt,
      targets: ["waypoint", "position"],
    });
    pendingPick = { pickId, actionId };
  } catch (e) {
    const reason = e?.data?.reason || e?.reason;
    if (reason === "map.pickBusy") {
      setStatus("route-status", "Finish drawing on the chart first.", "error");
      return;
    }
    throw e;
  }
}

function onPicked(_name, picked) {
  if (!pendingPick || picked?.pickId !== pendingPick.pickId) return;
  const { actionId } = pendingPick;
  pendingPick = null;
  // Cancelled (by the user, or superseded by another pick): nothing to do.
  if (picked.cancelled || !picked.target) return;
  onAction({ actionId, target: picked.target });
}

/** A point's position as "lat, lon". */
function fmtPos(p) {
  return p.position[1].toFixed(4) + ", " + p.position[0].toFixed(4);
}

/** A point's real name, else its position. */
function fmtPoint(p) {
  return isPlaceholderName(p.name) ? fmtPos(p) : p.name.trim();
}

/** The Plan section (pick hosts only) mirrors `planning` until the draft has
 * been routed, and from then on the request points it was routed by — one
 * source for start, vias and destination, so they always describe one route. */
function renderPlan() {
  if ($("plan-section").style.display === "none") return;
  const r = planningRoute();
  const session = r ? sessions.get(r.routeId) : null;
  const req =
    session?.requestPoints?.length >= 2 ? session.requestPoints : null;
  const start = req ? req[0] : planning?.start;
  const fromVessel =
    !planning ||
    (planning.fromVessel && (!req || samePoints([req[0]], [planning.start])));
  $("plan-start").textContent = fromVessel
    ? "Vessel"
    : start
      ? fmtPoint(start)
      : "—";
  const dest = req ? req[req.length - 1] : planning?.dest;
  $("plan-dest").textContent = dest ? fmtPoint(dest) : "—";
  const viaCount = req ? req.length - 2 : planning ? planning.vias.length : 0;
  $("plan-vias").textContent = viaCount > 0 ? viaCount + " via" : "";
  $("plan-via-pick").disabled = !planning;
  // Ending the plan mid-calculation would pull `planning` out from under it.
  $("plan-clear").disabled = busy || !planning;
}

/* ---------- tides ---------- */

function tideEnabled() {
  return tidesAvailable && $("tide-cb").checked;
}

function departureIso() {
  const v = $("departure-time").value;
  const d = v ? new Date(v) : null;
  return d && !isNaN(d) ? d.toISOString() : undefined;
}

function setDepartureInput(date) {
  const p = (n) => String(n).padStart(2, "0");
  $("departure-time").value =
    date.getFullYear() +
    "-" +
    p(date.getMonth() + 1) +
    "-" +
    p(date.getDate()) +
    "T" +
    p(date.getHours()) +
    ":" +
    p(date.getMinutes());
}

// The field only holds a *chosen* departure once the user has chosen one — by
// editing it, or by picking a row in the departure list. Until then it tracks
// "now". Guarding on "is the field empty" instead meant the value written when
// the panel first appeared stayed put, so enabling tides or scanning departures
// later planned from a departure time already in the past.
let departureEdited = false;
function syncDepartureToNow() {
  if (!departureEdited) setDepartureInput(new Date());
}

let tideCheckSeq = 0;
let tideCheckedFor; // selectedId the tide controls were last checked for
let tideDefaultApplied = false; // considerTidesDefault applied this load
const MAX_TIDE_PROBES = 8;

/**
 * Where to ask the server about tide data: the selected route's start, vias
 * and end plus the start–end midpoint; with no route, the vessel, else the
 * chart centre (a boat without a position fix, or planning from home).
 */
async function tideProbePoints() {
  const r = selectedRoute();
  if (r) {
    try {
      const { requestPoints } = await currentRequestPoints(r.routeId);
      let pts = requestPoints.map((p) => p.position);
      // A hand-drawn route can have many points; sample it evenly.
      if (pts.length > MAX_TIDE_PROBES - 1) {
        const n = MAX_TIDE_PROBES - 1;
        pts = Array.from(
          { length: n },
          (_, i) => pts[Math.round((i * (pts.length - 1)) / (n - 1))],
        );
      }
      const a = pts[0],
        b = pts[pts.length - 1];
      pts.push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
      return pts;
    } catch {
      // route gone meanwhile; fall back below
    }
  }
  try {
    const pos = await vesselPosition();
    return [[pos.longitude, pos.latitude]];
  } catch {
    // no position fix
  }
  if (client.hasCapability("map")) {
    try {
      const { center } = await client.call("map.getView");
      if (Array.isArray(center)) return [center];
    } catch {
      // no view; nothing to probe
    }
  }
  return [];
}

/** Show the tide controls when any probe point has tide data. */
async function checkTides() {
  const seq = ++tideCheckSeq;
  tideCheckedFor = selectedId;
  const pts = await tideProbePoints();
  const answers = await Promise.all(
    pts.map(([lon, lat]) =>
      fetch(API + `/tides/status?latitude=${lat}&longitude=${lon}`)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    ),
  );
  if (seq !== tideCheckSeq) return; // superseded by a newer check
  const st = answers.find((a) => a && a.available);
  tidesAvailable = !!st;
  $("tide-row").style.display = tidesAvailable ? "" : "none";
  // Apply the configured default the first time tides show up only, so a
  // re-check after a route change — even one that hid the controls for a
  // while — does not undo the user's choice.
  if (tidesAvailable && !tideDefaultApplied) {
    tideDefaultApplied = true;
    if (st.considerTidesDefault) {
      $("tide-cb").checked = true;
      $("tide-depart").style.display = "";
      syncDepartureToNow();
    }
  }
}

/**
 * "Best departure time" chart action. The scan's list lives inside the tide
 * controls, which stay hidden without tide data or with "Consider tide"
 * off — so check tides along this route and open the controls first.
 */
async function bestDeparture() {
  await checkTides();
  if (!tidesAvailable) {
    setStatus(
      "route-status",
      "No tide data for this area, so the departure time does not change the route.",
      "error",
    );
    return;
  }
  $("tide-cb").checked = true;
  $("tide-depart").style.display = "";
  await scanDepartures();
}

/* ---------- routing engine status ---------- */

async function checkEngine() {
  const el = $("engine-status");
  try {
    const st = await fetch(API + "/databases/status").then((r) => r.json());
    if (st.initError) {
      engineReady = false;
      el.className = "status error";
      el.textContent = "Routing engine error: " + st.initError;
    } else if (!st.loaded) {
      engineReady = false;
      el.className = "status";
      el.textContent = "Routing database loading…";
    } else {
      engineReady = true;
      el.className = "status ok";
      el.textContent =
        "Routing engine ready (" + (st.filenames || []).join(", ") + ")";
    }
  } catch (e) {
    engineReady = false;
    el.className = "status error";
    el.textContent = "RouteIQ plugin not reachable: " + (e?.message || e);
  }
  renderRouteState();
  // Not awaited: nothing in the panel waits for this line.
  showDatabaseUpdates();
}

const DB_UPDATE_POLL_MS = 30 * 60 * 1000;

async function showDatabaseUpdates() {
  let names;
  try {
    const resp = await fetch(API + "/databases/updates");
    if (!resp.ok) return;
    const { mode, updates } = await resp.json();
    // With automatic downloads, only what needs the user.
    names = updates
      .filter((u) => mode !== "auto" || !u.autoInstall)
      .map((u) => u.name);
  } catch {
    // An older server or no connection: leave the line as it is.
    return;
  }
  $("db-updates").textContent = names.length
    ? "Newer routing data is available for " +
      names.join(", ") +
      " — update it in the RouteIQ web app."
    : "";
}

/* ---------- visible route set ---------- */

async function onRouteEvent(name, params) {
  if (name === "route.hidden" && params?.routeId) {
    sessions.delete(params.routeId);
    baselines.delete(params.routeId);
  }
  if (name === "route.visible" || name === "route.saved") {
    await rememberBaseline(params);
  }
  // The planning draft is done once it leaves the chart or the user saves
  // it — from then on it is an ordinary route.
  if (
    planning?.routeId &&
    params?.routeId === planning.routeId &&
    (name === "route.hidden" || name === "route.saved")
  ) {
    endPlanning();
  }
  let profileNote = "";
  if (name === "route.saved") profileNote = await attachPassageProfile(params);
  if (name === "route.saved" && params?.routeId === selectedId) {
    setStatus(
      "route-status",
      "Saved as “" + (params.name || "route") + "”" + profileNote,
      profileNote.startsWith(" — timing not") ? "" : "ok",
    );
  }
  await refreshRoutes(name === "route.visible" ? params?.routeId : undefined);
}

// The host saved a route this panel calculated: have the server add the
// calculated times to the stored resource, which the host's save has no way
// to carry. The server checks the stored geometry is still the calculated one
// and refuses (409) otherwise — the panel does not compare anything itself.
// Returns a note for the status line ("" when there is nothing to say).
async function attachPassageProfile(params) {
  const session = params?.routeId ? sessions.get(params.routeId) : null;
  if (!session?.result || !params.href) return "";
  if (session.profiledRev === params.rev) return "";
  try {
    const resp = await fetch(API + "/route/profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ href: params.href, route: session.result }),
    });
    // Only a final answer settles this rev; a failure is tried again on the
    // next route.saved for it.
    if (resp.ok || resp.status === 409) session.profiledRev = params.rev;
    if (resp.ok) return " with its passage timing";
    if (resp.status === 409)
      return " — timing not attached (route edited after calculation)";
    const err = await resp.json().catch(() => ({}));
    // A 404 without a reason is the endpoint itself missing: an older server.
    if (resp.status === 404 && err.reason !== "routeNotFound") return "";
    if (resp.status === 401 || resp.status === 403)
      return " — timing not attached: log into Signal K with write access";
    return " — timing not attached: " + (err.error || resp.status);
  } catch (e) {
    return " — timing not attached: " + (e?.message || e);
  }
}

async function refreshRoutes(autoSelectId) {
  try {
    const res = await client.call("route.list");
    routes = res.routes || [];
  } catch {
    routes = [];
  }
  const sel = $("route-select");
  sel.innerHTML = "";
  if (!routes.length) {
    sel.appendChild(new Option("— no route on the chart —", ""));
    selectedId = null;
  } else {
    for (const r of routes) {
      // An unsaved stand-in name shows the name Save will suggest.
      const s = sessions.get(r.routeId);
      const suggested = s && s.rev === r.rev ? s.suggestedName : undefined;
      const name =
        suggested && isPlaceholderRouteName(r.name) ? suggested : r.name;
      const label =
        (name || "Unnamed route") +
        " (" +
        r.pointCount +
        " pts" +
        (r.dirty ? ", unsaved" : "") +
        ")";
      sel.appendChild(new Option(label, r.routeId));
    }
    if (autoSelectId && routes.some((r) => r.routeId === autoSelectId)) {
      selectedId = autoSelectId;
    } else if (!routes.some((r) => r.routeId === selectedId)) {
      selectedId = routes[routes.length - 1].routeId; // most recent
    }
    sel.value = selectedId;
  }
  renderRouteState();
}

function selectedRoute() {
  return routes.find((r) => r.routeId === selectedId) || null;
}

function renderRouteState() {
  const r = selectedRoute();
  // Tide data depends on where the route goes; re-check when it changes.
  if (selectedId !== tideCheckedFor) checkTides();
  // A departure list belongs to the route it was scanned for.
  if (depRouteId && selectedId !== depRouteId) hideDepartures();
  const info = $("route-info");
  if (!r) {
    info.textContent = "";
  } else {
    info.innerHTML = "";
    info.append(r.pointCount + " waypoints");
    const badge = document.createElement("span");
    badge.className = "badge" + (r.dirty ? " dirty" : "");
    badge.textContent = r.dirty
      ? "unsaved changes"
      : r.saved
        ? "saved"
        : "draft";
    info.appendChild(badge);
  }
  $("btn-calc").disabled = busy || !r || !engineReady;
  $("btn-revert").disabled =
    busy || !r || !sessions.get(selectedId)?.revertPoints;
  $("btn-save").disabled = busy || !r || !(r.dirty || !r.saved);
  $("btn-dest").disabled = busy || !engineReady;
  $("btn-wp").disabled = busy || !engineReady || !$("wp-select").value;
  renderPlan();
}

/* ---------- actions ---------- */

async function run(fn) {
  if (busy) return;
  busy = true;
  renderRouteState();
  try {
    await fn();
  } catch (e) {
    const reason = e?.data?.reason || e?.reason;
    if (reason === "routes.saveCancelled") {
      setStatus("route-status", "Save cancelled", "");
    } else {
      setStatus("route-status", e?.message || String(e), "error");
    }
  } finally {
    busy = false;
    renderRouteState();
  }
}

function samePosition(p, q) {
  const EPS = 1e-7;
  return (
    Math.abs(p.position[0] - q.position[0]) < EPS &&
    Math.abs(p.position[1] - q.position[1]) < EPS
  );
}

function samePoints(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((p, i) => samePosition(p, b[i]));
}

/**
 * samePoints, and every point also keeps its name and waypoint link: a point
 * renamed on the chart changes what the route asks for even where it stays.
 * @param {object[]} a One list of route points.
 * @param {object[]} b The other.
 * @returns {boolean} True when nothing about the points changed.
 */
function unchangedPoints(a, b) {
  return (
    samePoints(a, b) &&
    a.every(
      (p, i) =>
        (p.name || "").trim() === (b[i].name || "").trim() &&
        (p.href || "") === (b[i].href || ""),
    )
  );
}

/**
 * Whether a route point is one this panel put in between the request points
 * ("WP7"): the start, the vias and the end carry a real name (or a waypoint
 * link), so a saved route says which of its points the user chose.
 * @param {{name?: string, href?: string}} p The route point.
 * @returns {boolean} True for a point in between.
 */
function isFillerPoint(p) {
  return !p.href && /^WP[1-9]\d*$/.test((p.name || "").trim());
}

/**
 * The start/via/end a route on the chart asks for. The ends are always its
 * first and last point. A point in between is a via when it was one in
 * `base` (the route as calculated or loaded) and is still in place, when the
 * user moved or added it on the chart, or when it carries a real name; the
 * generated points in between are left out, so the route is routed through
 * the user's points only and the legs nobody touched come out the same.
 * Without `base`, the names alone decide.
 * @param {object[]} points The route's current points.
 * @param {{points: object[], request: function(number): ?object}} [base]
 *   The earlier points, and for each index the request point it was (null
 *   for a point in between).
 * @returns {object[]} The request points, start first.
 */
function deriveRequestPoints(points, base) {
  if (points.length < 2) return points;
  const out = [points[0]];
  let from = 1; // base is matched in order: a route can pass a spot twice
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i];
    let k = -1;
    if (base) {
      for (let m = from; m < base.points.length - 1; m++) {
        if (samePosition(base.points[m], p)) {
          k = m;
          break;
        }
      }
    }
    if (k < 0) {
      // Moved or added on the chart (or no base to tell): the user's point.
      if (base || !isFillerPoint(p)) out.push(p);
      continue;
    }
    from = k + 1;
    const orig = base.request(k);
    if (orig) {
      // Renamed or relinked on the chart: the change wins. The link is
      // compared with the point as written, which has one only when the
      // route passes exactly through the waypoint, so a via whose link was
      // left off there keeps it.
      const was = base.points[k];
      const via = { ...orig };
      if (p.name && p.name !== was.name) via.name = p.name;
      if ((p.href || "") !== (was.href || "")) {
        if (p.href) via.href = p.href;
        else delete via.href;
      }
      out.push(via);
    } else if (!isFillerPoint(p)) {
      out.push(p); // a generated point the user gave a name of its own
    }
  }
  out.push(points[points.length - 1]);
  return out;
}

/**
 * The start/via/end to route a visible route by. Re-running on a route we
 * calculated, unchanged, reuses the user's start/via/end exactly; a route
 * edited on the chart, or a stored one, is read point by point
 * (deriveRequestPoints), so a generated waypoint never becomes a via.
 */
async function currentRequestPoints(routeId) {
  const route = await client.call("route.get", { routeId });
  const points = route.points;
  const session = sessions.get(routeId);
  if (session && unchangedPoints(points, session.generated)) {
    return { points, requestPoints: session.requestPoints };
  }
  let base = null;
  if (session) {
    base = {
      points: session.generated,
      request: (k) =>
        session.requestAt?.[k] >= 0
          ? session.requestPoints[session.requestAt[k]]
          : null,
    };
  } else {
    // The first clean copy stays until the route leaves the chart or is
    // calculated: an edit saved meanwhile is still an edit against it.
    if (route.saved && !route.dirty && !baselines.has(routeId))
      baselines.set(routeId, points);
    const loaded = baselines.get(routeId);
    if (loaded) {
      base = {
        points: loaded,
        request: (k) => (isFillerPoint(loaded[k]) ? null : loaded[k]),
      };
    }
  }
  return { points, requestPoints: deriveRequestPoints(points, base) };
}

/**
 * Remember how a stored route looked when it came onto the chart (or was
 * first saved here), unless this panel calculated it and so knows its points
 * already. A later save keeps the first copy: a point moved and saved before
 * any calculation is still told apart from the route as loaded. (After a
 * reload that is lost: the moved point is saved under its generated name.)
 * @param {{routeId: string, saved?: boolean, dirty?: boolean}} params The
 *   route.visible / route.saved event.
 */
async function rememberBaseline(params) {
  if (!params?.routeId || !params.saved || params.dirty) return;
  if (sessions.has(params.routeId) || baselines.has(params.routeId)) return;
  try {
    const route = await client.call("route.get", { routeId: params.routeId });
    if (route.saved && !route.dirty && !baselines.has(params.routeId))
      baselines.set(params.routeId, route.points);
  } catch {
    /* gone meanwhile */
  }
}

/**
 * Route the selected route and stage the result on the chart.
 * `forcedRequestPoints` replaces the derived start/via/end — the planning
 * session uses it to add a via or move the destination. `known` is a
 * currentRequestPoints() answer the caller already has for this route, which
 * saves a second route.get.
 */
async function calculate(forcedRequestPoints, known) {
  const r = selectedRoute();
  if (!r) return;
  setStatus("route-status", "Calculating route…", "");
  hideSummary();

  const routeId = r.routeId;
  const session = sessions.get(routeId);
  const derived = known ?? (await currentRequestPoints(routeId));
  const points = derived.points;
  const asked = Array.isArray(forcedRequestPoints)
    ? forcedRequestPoints
    : derived.requestPoints;
  // A via with no name of its own is numbered by its place in the route, so
  // it reads as a via on the chart and is recognised as one once saved.
  const requestPoints = asked.map((p, i) =>
    i > 0 && i < asked.length - 1 && isPlaceholderName(p.name)
      ? { ...p, name: "Via " + i }
      : p,
  );

  const toLatLon = (p) => ({
    latitude: p.position[1],
    longitude: p.position[0],
  });
  // Coast distance, safety margins etc. come from the plugin settings —
  // the server applies its configured defaults when they are omitted here.
  const body = {
    start: toLatLon(requestPoints[0]),
    end: toLatLon(requestPoints[requestPoints.length - 1]),
    via: requestPoints.slice(1, -1).map(toLatLon),
    useTides: tideEnabled(),
  };
  if (tideEnabled() && departureIso()) body.departureTime = departureIso();
  // Language for water names in the route description.
  if (window.navigator.language) body.lang = window.navigator.language;

  const resp = await fetch(API + "/route", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = await resp.json();
  if (!resp.ok) {
    throw new Error(result.error || "Routing failed (" + resp.status + ")");
  }

  // The engine returns simplified, navigable waypoints (bounded deviation
  // from the computed path). Fall back to raw geometry for older servers.
  const coords = (result.waypoints || []).map((w) => [w.longitude, w.latitude]);
  const fromWaypoints = coords.length >= 2;
  if (coords.length < 2) {
    for (const f of result.features || []) {
      for (const c of f.geometry?.coordinates || []) {
        const last = coords[coords.length - 1];
        if (!last || last[0] !== c[0] || last[1] !== c[1]) coords.push(c);
      }
    }
  }
  if (coords.length < 2)
    throw new Error("Routing engine returned no usable geometry");

  // Every point needs a name, and it has to be a real one. The host turns each
  // point into a coordinatesMeta entry, and Signal K's route schema requires
  // every entry to be either {name} or {href}; a point with no name — or with
  // an empty one, which the host discards just the same — becomes {}, which is
  // neither. Saving then fails with a schema error naming every unnamed index,
  // and reshaping a route into dozens of graph nodes made that a certainty
  // rather than an edge case. Numbered rather than blank because a blank name
  // only works for as long as the host keeps preserving whitespace, and the
  // failure it comes back with says nothing about the cause.
  const newPoints = coords.map(([lon, lat], i) => ({
    position: [lon, lat],
    name: "WP" + (i + 1),
  }));
  // Keep the user's start/end waypoint names — and their waypoint links — on
  // the reshaped route. The engine's path begins and ends at exactly those
  // points, so a linked endpoint still sits on its waypoint.
  const first = requestPoints[0],
    last = requestPoints[requestPoints.length - 1];
  // An end the user never named (blank, or a placeholder this panel gave it)
  // takes the server's name for it: a nearby POI, else the water it is in.
  // A name an earlier calculation took from the server counts as unnamed
  // too, so an end moved on the chart is named afresh instead of keeping
  // the name of where it was.
  const itin = result.itinerary || [];
  const endName = (p, auto, i) => {
    const own = auto && p.name === auto.name ? auto.was : p.name;
    const fromServer = isPlaceholderName(own)
      ? (itin.length > 1 && itin[i].name) || undefined
      : undefined;
    return {
      own,
      name: fromServer || own,
      auto: fromServer ? { name: fromServer, was: own } : undefined,
    };
  };
  const firstEnd = endName(first, session?.autoNames?.first, 0);
  const lastEnd = endName(last, session?.autoNames?.last, itin.length - 1);
  const firstName = firstEnd.name;
  const lastName = lastEnd.name;
  if (firstName) newPoints[0].name = firstName;
  if (lastName) newPoints[newPoints.length - 1].name = lastName;
  if (first.href) newPoints[0].href = first.href;
  if (last.href) newPoints[newPoints.length - 1].href = last.href;
  // The vias keep their names too, which is what tells them apart from the
  // generated points once the route is saved and loaded again. The server
  // marks the waypoint of each via (an older one does not: then the vias are
  // known only until the route is edited or saved). A waypoint link stays
  // only when the route really passes through the waypoint.
  const requestAt = newPoints.map(() => -1);
  requestAt[0] = 0;
  requestAt[newPoints.length - 1] = requestPoints.length - 1;
  if (fromWaypoints) {
    result.waypoints.forEach((w, i) => {
      const via = w.kind === "via" ? requestPoints[w.viaIndex + 1] : null;
      if (!via || i === 0 || i === newPoints.length - 1) return;
      requestAt[i] = w.viaIndex + 1;
      newPoints[i].name = via.name;
      if (via.href && samePosition(via, newPoints[i]))
        newPoints[i].href = via.href;
    });
  }

  // The session keeps the request with the ends' own names (the stand-ins,
  // not the server's), so a later run on it reads them as unnamed again.
  const withOwnName = (p, own) => {
    const q = { ...p };
    if (own) q.name = own;
    else delete q.name;
    return q;
  };
  const storedRequest = [
    withOwnName(first, firstEnd.own),
    ...requestPoints.slice(1, -1),
    withOwnName(last, lastEnd.own),
  ];
  baselines.delete(routeId);
  sessions.set(routeId, {
    requestPoints: storedRequest,
    generated: newPoints,
    requestAt,
    revertPoints: session?.revertPoints ?? points,
    result: { ...result, features: [] },
    autoNames: { first: firstEnd.auto, last: lastEnd.auto },
    suggestedName: routeNameFor(firstName, lastName),
    suggestedDescription: routeDescriptionFor(
      { ...first, name: firstName },
      requestPoints.slice(1, -1),
      { ...last, name: lastName },
      result,
    ),
  });
  const replaced = await client.call("route.replace", {
    routeId,
    points: newPoints,
  });
  // The route's rev right after our replace: a later rev means it was edited
  // on the chart, and the suggestions no longer describe it.
  const stored = sessions.get(routeId);
  if (stored) stored.rev = replaced?.rev;
  // Tide probes sit on the request points, so only a changed request (a new
  // via, a moved end) needs a fresh check — a plain re-run does not.
  if (!samePoints(requestPoints, session?.requestPoints)) {
    tideCheckedFor = undefined;
  }
  // The host's route.dirty event for this replace can arrive before the rev
  // is known, so the route list is drawn again now that it is.
  if (stored) await refreshRoutes();

  setStatus(
    "route-status",
    "Route updated on the chart — review and Save to keep it.",
    "ok",
  );
  renderSummary(result);
}

/**
 * Whether a route point's name says nothing: blank, or one of the stand-ins
 * this panel and the host hand out ("Start", "Destination", "Via 2", "WP7",
 * "Point 3").
 * @param {string} [name] The point's name.
 * @returns {boolean} True when the server's name for that end should be used.
 */
function isPlaceholderName(name) {
  const n = (name || "").trim();
  return !n || /^(Start|Destination|Via \d+|WP\d+|Point \d+)$/.test(n);
}

/**
 * The route name the webapp shows (its updateRouteTitle): "A → B", else
 * "Route to B" or "From A", from the ends' real names.
 * @param {string} [startName] The first point's name.
 * @param {string} [endName] The last point's name.
 * @returns {string} The name, or "" when neither end has a real name.
 */
function routeNameFor(startName, endName) {
  const sn = isPlaceholderName(startName) ? "" : startName.trim();
  const dn = isPlaceholderName(endName) ? "" : endName.trim();
  if (sn && dn) return sn + " → " + dn;
  if (dn) return "Route to " + dn;
  if (sn) return "From " + sn;
  return "";
}

/** Last line of the descriptions we write. */
const DESCRIPTION_MARK = "Planned with RouteIQ";

/**
 * Whether a route description is one of ours as written by
 * routeDescriptionFor, unchanged: "Start: …", "Destination: …", an optional
 * "Via: …", the distance/time line, then DESCRIPTION_MARK, and nothing else.
 * A line the user added or removed makes it theirs.
 * @param {string} text The route's description.
 * @returns {boolean} True when Save may replace it.
 */
function isGeneratedDescription(text) {
  const lines = text.trim().split("\n");
  if (lines.length !== 4 && lines.length !== 5) return false;
  if (lines[lines.length - 1].trim() !== DESCRIPTION_MARK) return false;
  if (!lines[0].startsWith("Start: ")) return false;
  if (!lines[1].startsWith("Destination: ")) return false;
  return lines.length === 4 || lines[2].startsWith("Via: ");
}

/**
 * A plain-text route description for the host's save dialog, like the top of
 * the webapp's route pane: start, destination and vias (name and position),
 * then the distance/time line shown in this panel.
 * @param {{position: number[], name?: string}} start The first request point.
 * @param {{position: number[], name?: string}[]} vias The via request points.
 * @param {{position: number[], name?: string}} end The last request point.
 * @param {object} result The route result.
 * @returns {string} The description.
 */
function routeDescriptionFor(start, vias, end, result) {
  const named = (p) =>
    isPlaceholderName(p.name) ? fmtPos(p) : p.name.trim() + "  ·  " + fmtPos(p);
  const lines = ["Start: " + named(start), "Destination: " + named(end)];
  if (vias.length) lines.push("Via: " + vias.map(named).join("  |  "));
  lines.push(summaryLine(result));
  lines.push(DESCRIPTION_MARK);
  return lines.join("\n");
}

/**
 * Whether a route's name is a stand-in this panel or the host gave it, so a
 * name built from the route's ends may replace it on save. A name the user
 * typed is kept.
 * @param {string|null} [name] The route's current name.
 * @returns {boolean} True when the name may be replaced.
 */
function isPlaceholderRouteName(name) {
  return !name || !name.trim() || /^RouteIQ to /i.test(name.trim());
}

async function revert() {
  const session = sessions.get(selectedId);
  if (!session?.revertPoints) return;
  // Same naming rule as above: these came back from the host, and a route drawn
  // on the chart rather than imported can have points with no name at all.
  // Not "WPn": that name marks a point this panel generated (isFillerPoint),
  // and the next calculation would leave every restored point out.
  const points = session.revertPoints.map((p, i) => ({
    ...p,
    name: p.name || "Point " + (i + 1),
  }));
  await client.call("route.replace", { routeId: selectedId, points });
  tideCheckedFor = undefined;
  sessions.delete(selectedId);
  hideSummary();
  setStatus("route-status", "Original waypoints restored (still unsaved).", "");
}

async function save() {
  const r = selectedRoute();
  if (!r) return;
  // dialog:true → the host prompts for name/description (its Route Details
  // dialog in Freeboard-SK, filled in with `name`) and persists through the
  // user's session. A stand-in name ("RouteIQ to destination") is replaced
  // by one built from the route's ends, as the webapp names its routes.
  const params = { routeId: r.routeId, dialog: true };
  const session = sessions.get(r.routeId);
  if (session?.suggestedName || session?.suggestedDescription) {
    const current = await client.call("route.get", { routeId: r.routeId });
    // Suggestions describe the route as calculated: once it has been edited
    // on the chart they no longer fit, until the next calculation.
    if (samePoints(current?.points, session.generated)) {
      if (session.suggestedName && isPlaceholderRouteName(current?.name))
        params.name = session.suggestedName;
      // A route with no description, or with one exactly as we write them
      // (for an earlier calculation), gets the current one; anything the
      // user changed or added is kept.
      const text = current?.description;
      if (
        session.suggestedDescription &&
        (!text?.trim() || isGeneratedDescription(text))
      )
        params.description = session.suggestedDescription;
    }
  }
  // The call stays open until the user answers that dialog, so the bus's
  // default 10 s call timeout must not apply (0 = no timeout).
  await client.call("route.save", params, { timeoutMs: 0 });
}

/* ---------- route creation ---------- */

// Tracks the routeId created by the last createAndCalculate() call, so the
// next one can clean it up instead of piling another draft onto the chart.
let lastAutoRouteId = null;

// Auto-created routes (Active destination / Go to waypoint / POI "Route")
// are throwaway drafts. Only discard it if it's still an unsaved draft —
// once the user Saves it, it's theirs and later auto-route clicks must
// leave it alone.
async function discardPendingAutoRoute() {
  if (!lastAutoRouteId) return;
  const prev = routes.find((r) => r.routeId === lastAutoRouteId);
  lastAutoRouteId = null;
  if (!prev || prev.saved) return;
  try {
    await client.call("route.hide", { routeId: prev.routeId });
  } catch {
    /* already gone */
  }
  sessions.delete(prev.routeId);
}

async function createAndCalculate(name, destination, destName) {
  const pos = await vesselPosition();
  await discardPendingAutoRoute();
  const { routeId } = await client.call("route.create", {
    name,
    points: [
      { position: [pos.longitude, pos.latitude], name: "Start" },
      {
        position: [destination.longitude, destination.latitude],
        name: destName || "Destination",
      },
    ],
  });
  lastAutoRouteId = routeId;
  selectedId = routeId;
  await refreshRoutes(routeId);
  await calculate();
}

async function routeToDestination() {
  const dest = await activeDestination();
  if (!dest) {
    setStatus(
      "route-status",
      "No active destination — set one first (e.g. “Navigate to here” on the chart).",
      "error",
    );
    return;
  }
  await createAndCalculate("RouteIQ to destination", dest, "Destination");
  // The route now covers the trip; drop the direct "Navigate to here" course
  // so the chart doesn't show both. (Hosts with chart actions also offer the
  // one-step "Set destination" — this path is for those without.)
  const cleared = await clearActiveDestination();
  if (cleared) {
    setStatus(
      "route-status",
      "Route created and active destination cleared — review and Save to keep it.",
      "ok",
    );
  }
}

async function clearActiveDestination() {
  try {
    const resp = await fetch("/signalk/v2/api/vessels/self/navigation/course", {
      method: "DELETE",
    });
    return resp.ok;
  } catch {
    return false;
  }
}

async function activeDestination() {
  // v2 course API (what Freeboard's "Go to"/course activation writes)
  try {
    const course = await fetch(
      "/signalk/v2/api/vessels/self/navigation/course",
    ).then((r) => (r.ok ? r.json() : null));
    const p = course?.nextPoint?.position;
    if (typeof p?.latitude === "number" && typeof p?.longitude === "number")
      return p;
  } catch {
    /* fall through */
  }
  // v1 fallback
  try {
    const p = await fetch(
      "/signalk/v1/api/vessels/self/navigation/courseGreatCircle/nextPoint/position/value",
    ).then((r) => (r.ok ? r.json() : null));
    if (typeof p?.latitude === "number" && typeof p?.longitude === "number")
      return p;
  } catch {
    /* fall through */
  }
  return null;
}

async function loadWaypoints() {
  try {
    const wps = await fetch("/signalk/v2/api/resources/waypoints").then((r) =>
      r.ok ? r.json() : {},
    );
    const sel = $("wp-select");
    const current = sel.value;
    sel.innerHTML = "";
    sel.appendChild(new Option("Waypoint…", ""));
    const entries = Object.entries(wps || {})
      .map(([id, wp]) => {
        const c = wp?.feature?.geometry?.coordinates;
        if (!Array.isArray(c)) return null;
        return {
          id,
          name: wp.name || wp?.feature?.properties?.name || "Unnamed",
          lon: c[0],
          lat: c[1],
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const w of entries) {
      const opt = new Option(w.name, w.id);
      opt.dataset.lat = w.lat;
      opt.dataset.lon = w.lon;
      sel.appendChild(opt);
    }
    sel.value = current && entries.some((w) => w.id === current) ? current : "";
    $("wp-row").style.display = entries.length ? "" : "none";
  } catch {
    $("wp-row").style.display = "none";
  }
}

async function routeToWaypoint() {
  const sel = $("wp-select");
  const opt = sel.selectedOptions[0];
  if (!opt?.value) return;
  const dest = {
    latitude: parseFloat(opt.dataset.lat),
    longitude: parseFloat(opt.dataset.lon),
  };
  await createAndCalculate("To " + opt.textContent, dest, opt.textContent);
}

async function vesselPosition() {
  const resp = await fetch(
    "/signalk/v1/api/vessels/self/navigation/position/value",
  );
  if (!resp.ok) throw new Error("No vessel position available");
  const pos = await resp.json();
  if (typeof pos?.latitude !== "number" || typeof pos?.longitude !== "number") {
    throw new Error("No vessel position available");
  }
  return pos;
}

/* ---------- POI search ---------- */

async function searchPois() {
  const q = $("poi-query").value.trim();
  const list = $("poi-results");
  list.innerHTML = "";
  setStatus("poi-status", "", "");
  if (!q) return;
  const resp = await fetch(
    API + "/search?q=" + encodeURIComponent(q) + "&limit=15",
  );
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || "Search failed");
  if (!data.results?.length) {
    setStatus("poi-status", "No matches for “" + q + "”", "");
    return;
  }
  for (const poi of data.results) {
    const t = POI_TYPES[poi.typeId];
    if (!t) continue;
    const li = document.createElement("li");
    const props = poi.properties || {};
    // Search returns wholes, which carry their kind in `info`.
    const kind = poi.info?.kind;
    const color =
      t === "bridge" && kind === "cable"
        ? CABLE_COLOR
        : t === "bridge" && props.subtype === "opening"
          ? CROSSING_COLORS.opening
          : POI_COLORS[t] || "#6d96c0";
    li.appendChild(poiBadge(t, { subtype: props.subtype, kind }, color));
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = poi.name || "Unnamed";
    name.title = t + " — " + poi.name;
    li.appendChild(name);

    if (client.hasCapability("map")) {
      const show = document.createElement("button");
      show.textContent = "Show";
      show.addEventListener("click", () =>
        run(() =>
          client.call("map.center", {
            position: [poi.longitude, poi.latitude],
            zoom: 14,
          }),
        ),
      );
      li.appendChild(show);
    }
    const routeTo = document.createElement("button");
    routeTo.textContent = "Route";
    routeTo.addEventListener("click", () =>
      run(() =>
        createAndCalculate(
          "To " + (poi.name || "destination"),
          { latitude: poi.latitude, longitude: poi.longitude },
          poi.name,
        ),
      ),
    );
    li.appendChild(routeTo);

    list.appendChild(li);
  }
}

/* ---------- result summary + itinerary ---------- */

/**
 * The route's distance/time line: distance, total time at the configured
 * speed, waiting, and the tide effect when tides were used.
 * @param {object} result The route result.
 * @returns {string} The line.
 */
function summaryLine(result) {
  const distM = result.totalDistance || 0;
  const speed = cfg.averageSpeedKnots > 0 ? cfg.averageSpeedKnots : 5;
  const tideActive =
    result.tide &&
    result.tide.enabled &&
    typeof result.totalSeconds === "number";
  // The server's total whenever it has one, tide or not — it is the only
  // figure that includes waiting at locks, and so the only one that matches
  // the legs listed below.
  const hasTotal = typeof result.totalSeconds === "number";
  let line =
    fmtDistance(distM) +
    "  ·  " +
    (hasTotal ? fmtDurationSec(result.totalSeconds) : fmtDuration(distM)) +
    "  @ " +
    speed.toFixed(1) +
    " kn";
  if (result.totalWaitSeconds > 0) {
    line += "  ·  ⏳ " + fmtDurationSec(result.totalWaitSeconds) + " waiting";
  }
  if (tideActive && typeof result.totalSecondsNoTide === "number") {
    const deltaMin = Math.round(
      (result.totalSeconds - result.totalSecondsNoTide) / 60,
    );
    // Only current stations give a current; with tide heights alone
    // (source "heights") there is no time difference to show.
    if (result.tide.source === "stations" && deltaMin !== 0) {
      line +=
        "  ·  tide " + (deltaMin > 0 ? "+" : "−") + Math.abs(deltaMin) + "m";
    }
    const arrival = Date.parse(result.arrivalTime);
    if (Number.isFinite(arrival)) {
      const departed = planDeparture(result);
      const from = departed === null ? arrival : departed;
      line += "  ·  arr " + clockTime(from, (arrival - from) / 1000).text;
    }
  }
  return line;
}

function renderSummary(result) {
  clearHighlight();
  // Feature k runs from vertex k to k+1.
  routeVertices = [];
  for (const f of result.features || []) {
    const c = f.geometry?.coordinates || [];
    if (routeVertices.length === 0 && c.length > 0) routeVertices.push(c[0]);
    if (c.length > 1) routeVertices.push(c[c.length - 1]);
  }
  $("sum-line").textContent = summaryLine(result);

  const warnings = $("warnings");
  warnings.innerHTML = "";
  for (const w of result.warnings || []) {
    // Same relevance filter as the webapp: connection notices and
    // zero-distance via adjustments are noise, not warnings.
    if (w.type === "start_connecting" || w.type === "end_connecting") continue;
    if (w.type === "via_constrained" && !w.distanceMeters) continue;
    const li = document.createElement("li");
    li.textContent = "⚠ " + w.message;
    warnings.appendChild(li);
  }

  const departureMs = planDeparture(result);
  const timesShown = renderItinerary(result.itinerary || [], departureMs);
  const note = $("sum-note");
  note.textContent = timesShown ? crossingTimesNote(departureMs) : "";
  note.style.display = timesShown ? "" : "none";
  $("summary").style.display = "block";
}

/* ---------- times at bridges and locks ---------- */

/**
 * The departure of a dated plan, from the result itself: never the departure
 * field, which can be edited without recalculating.
 * @param {object} result The route result.
 * @returns {number|null} Milliseconds, or null for an undated plan.
 */
function planDeparture(result) {
  const ms = Date.parse(result.departureTime);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The local clock time some seconds after departure, to the nearest minute.
 * A later day gets "+N": a bare clock time would read as before departure.
 * @param {number} departureMs Departure.
 * @param {number} sec Seconds after departure.
 * @returns {{ms: number, days: number, text: string}} The rounded instant,
 *   calendar days after the departure day, and "HH:MM" or "HH:MM+N".
 */
function clockTime(departureMs, sec) {
  const ms = Math.round((departureMs + Math.round(sec) * 1000) / 60000) * 60000;
  const a = new Date(ms);
  const d = new Date(departureMs);
  // Counted on the calendar dates, so a 23 or 25 hour day is still one day.
  const days = Math.round(
    (Date.UTC(a.getFullYear(), a.getMonth(), a.getDate()) -
      Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())) /
      86400000,
  );
  const hhmm =
    String(a.getHours()).padStart(2, "0") +
    ":" +
    String(a.getMinutes()).padStart(2, "0");
  return { ms, days, text: days > 0 ? hhmm + "+" + days : hhmm };
}

/**
 * One time at a crossing: a clock time on a dated plan, else the time after
 * departure.
 * @param {number|null} departureMs Departure, null for an undated plan.
 * @param {number} sec Seconds after departure.
 * @returns {{at: number, text: string, title: string}} `at` is the shown
 *   (rounded) time in seconds, `title` what the text leaves unsaid.
 */
function crossingTime(departureMs, sec) {
  if (departureMs === null) {
    const at = Math.round(sec / 60) * 60;
    return {
      at,
      text: "+" + fmtDurationSec(at),
      title: "time after departure",
    };
  }
  const c = clockTime(departureMs, sec);
  return {
    at: c.ms / 1000,
    text: c.text,
    title:
      c.days > 1
        ? c.days + " days after departure"
        : c.days === 1
          ? "the day after departure"
          : "",
  };
}

/**
 * The entries of a crossing group whose times the row shows: each one the
 * server charged a wait to, else the one the row is named after. Usually one;
 * the bridges over both heads of a long lock can each have a wait of their own.
 * @param {object[]} entries Crossings of one group.
 * @param {object} main The named entry.
 * @returns {object[]} The entries, in route order.
 */
function groupTimeEntries(entries, main) {
  const waiting = entries.filter((e) => e.waitSeconds > 0);
  if (waiting.length > 0) return waiting;
  return [entries.find((e) => e.sharesWaitWith) || main];
}

/**
 * "arr · ⏳ · dep", or "pass" without a wait. "pass · ⏳ shared with X"
 * when the wait is counted at a crossing close by. The wait is the difference of the
 * two shown times, so a row always adds up.
 * @param {number|null} departureMs Departure, null for an undated plan.
 * @param {object} entry A crossing with arriveSeconds and departSeconds.
 * @returns {Array<{text: string, title: string}>|null} The parts, or null when
 *   the result carries no times (an older server).
 */
function crossingTimeParts(departureMs, entry) {
  if (
    !Number.isFinite(entry.arriveSeconds) ||
    !Number.isFinite(entry.departSeconds)
  )
    return null;
  const arr = crossingTime(departureMs, entry.arriveSeconds);
  const dep = crossingTime(departureMs, entry.departSeconds);
  const wait = dep.at - arr.at;
  if (wait <= 0) {
    const parts = [{ text: "pass " + arr.text, title: arr.title }];
    if (entry.sharesWaitWith) {
      // Without the span info the server puts behind the name.
      const owner = entry.sharesWaitWith.replace(
        /\s*\((?:opening|fixed)[^()]*\)$/,
        "",
      );
      parts.push({
        text: "\u23f3 shared with " + owner,
        title: "One wait is counted for bridges and locks close together",
      });
    }
    return parts;
  }
  return [
    { text: "arr " + arr.text, title: arr.title },
    { text: "⏳ " + fmtDurationSec(wait), title: "" },
    { text: "dep " + dep.text, title: dep.title },
  ];
}

/**
 * Append the parts to an element, each part unbreakable.
 * @param {HTMLElement} el - Where to put them.
 * @param {Array<{text: string, title: string}>} parts From crossingTimeParts.
 */
function appendCrossingTimes(el, parts) {
  parts.forEach((p, i) => {
    if (i > 0) el.append(" · ");
    const span = document.createElement("span");
    span.className = "ctime";
    span.textContent = p.text;
    if (p.title) span.title = p.title;
    el.appendChild(span);
  });
}

/**
 * The note under the summary of a route that shows times at crossings.
 * @param {number|null} departureMs Departure, null for an undated plan.
 * @returns {string} The note.
 */
function crossingTimesNote(departureMs) {
  return (
    (departureMs === null ? "+ is time after departure. " : "") +
    "Times at bridges and locks are estimates. Opening hours are not taken into account."
  );
}

/**
 * The grouping key of a crossing: type + the server's `structure` id + its
 * `passage` (which pass through the structure; absent from an older server,
 * read as one pass). Without a structure id the entry is its own key.
 */
function crossingGroupKey(c) {
  if (!c.structure) return c;
  return (
    c.type + ":" + c.structure + ":" + (c.passage == null ? "" : c.passage)
  );
}

/**
 * Fill the itinerary list: one item per route point (start, turns, vias,
 * destination) with its running time, and under it the leg that follows:
 * distance, time, the bridges and locks crossed with their times and waits,
 * and the waters it runs through. Crossings with a position centre the host chart
 * on them.
 *
 * @param {Array<object>} itinerary - The server's itinerary points, in route order.
 * @param {number|null} departureMs - Departure, null for an undated plan.
 * @returns {boolean} Whether any crossing shows its times.
 */
function renderItinerary(itinerary, departureMs) {
  let timesShown = false;
  const ol = $("itinerary");
  ol.innerHTML = "";
  let turnNo = 0;
  // Running total of the server's own leg times. Falling back to
  // distance/speed here would ignore tides and lock waits, so the point
  // headers would disagree with the leg lines under them.
  let cumSeconds = 0;
  let cumExact = itinerary.every(
    (p, i) =>
      i === itinerary.length - 1 ||
      (p.leg && typeof p.leg.seconds === "number"),
  );

  for (let i = 0; i < itinerary.length; i++) {
    const p = itinerary[i];
    const isLast = i === itinerary.length - 1;

    let label;
    if (p.kind === "start") label = "Start";
    else if (p.kind === "end") label = "Destination";
    else if (p.kind === "via") label = "Via " + ((p.viaIndex ?? 0) + 1);
    else label = "Turn " + ++turnNo;

    const li = document.createElement("li");

    const head = document.createElement("div");
    head.className = "it-point";
    const dot = document.createElement("span");
    dot.className = "it-dot";
    dot.textContent = p.kind === "start" ? "▲" : p.kind === "end" ? "■" : "●";
    const lab = document.createElement("span");
    lab.className = "it-label";
    lab.textContent = label;
    head.append(dot, lab);

    if (typeof p.turn === "number" && Math.abs(p.turn) >= 10) {
      const turn = document.createElement("span");
      turn.className = "it-turn";
      turn.textContent =
        (p.turn > 0 ? "↱ stb " : "↰ port ") + Math.abs(p.turn) + "°";
      head.appendChild(turn);
    }

    const meta = document.createElement("span");
    meta.className = "it-meta";
    meta.textContent =
      fmtDistance(p.distanceFromStart) +
      (p.distanceFromStart > 0
        ? " · " +
          (cumExact
            ? fmtDurationSec(cumSeconds)
            : fmtDuration(p.distanceFromStart))
        : "");
    if (!isLast && p.leg && typeof p.leg.seconds === "number")
      cumSeconds += p.leg.seconds;
    head.appendChild(meta);
    li.appendChild(head);

    if (!isLast && p.leg) {
      const leg = document.createElement("div");
      leg.className = "it-leg";

      const bits = [];
      if (typeof p.courseToNext === "number")
        bits.push("→ " + String(p.courseToNext).padStart(3, "0") + "°");
      bits.push(fmtDistance(p.leg.distance));
      if (typeof p.leg.seconds === "number")
        bits.push(fmtDurationSec(p.leg.seconds));
      // Part of the leg time above — shown separately so an hour at a lock is
      // not mistaken for slow going.
      if (p.leg.waitSeconds > 0)
        bits.push("incl. ⏳ " + fmtDurationSec(p.leg.waitSeconds) + " wait");
      if (typeof p.leg.currentKn === "number") {
        bits.push(
          "current " +
            (p.leg.currentKn > 0 ? "+" : "") +
            p.leg.currentKn.toFixed(1) +
            " kn",
        );
      }
      if (typeof p.leg.minDepth === "number")
        bits.push("depth ≥ " + p.leg.minDepth.toFixed(1) + " m");
      // 999 m is the graph's "no clearance limit", not a real height.
      if (typeof p.leg.maxAirDraft === "number" && p.leg.maxAirDraft < 999)
        bits.push("air ≤ " + p.leg.maxAirDraft.toFixed(1) + " m");
      // Likewise 999 m is "no width limit".
      if (typeof p.leg.minWidth === "number" && p.leg.minWidth < 999)
        bits.push("width ≥ " + p.leg.minWidth.toFixed(0) + " m");
      const stats = document.createElement("div");
      stats.innerHTML = bits
        .map((b) => '<span class="constraint">' + b + "</span>")
        .join(" · ");
      leg.appendChild(stats);

      // Waters, warnings and crossings fold away under the stats line; the
      // point header toggles them.
      const details = document.createElement("div");
      details.className = "it-details";

      const waters = p.leg.waters || [];
      if (
        waters.some((w) => w.name || !(w.warnings || []).every(isChartNote))
      ) {
        const line = document.createElement("div");
        line.className = "it-waters";
        line.textContent = waters
          .map((w) => fmtDistance(w.distance) + (w.name ? " " + w.name : ""))
          .join(", then ");
        details.appendChild(line);
      }

      // The leg's warnings with the levels and messages the server decided:
      // too shallow/narrow for the vessel, then what the routing database
      // says about the waters.
      const legWarns = [];
      for (const lw of p.leg.warnings || [])
        legWarns.push({ level: lw.level, text: lw.message, at: lw.at || [] });
      const chartNotes = [];
      for (const w of waters)
        for (const ww of w.warnings || [])
          if (isChartNote(ww)) addChartNote(chartNotes, ww);
          else
            legWarns.push({
              level: ww.level,
              text: (w.name ? w.name + ": " : "") + (ww.message || ww.type),
              at: ww.at || [],
            });
      // Worst first, then dedupe by text so a repeat keeps its worst level.
      // Index tiebreak: Chrome 66's sort is unstable past 10 items.
      legWarns.forEach((w, k) => (w.i = k));
      legWarns.sort(
        (a, b) =>
          WARN_SEV_ORDER[a.level] - WARN_SEV_ORDER[b.level] || a.i - b.i,
      );
      if (chartNotes.length > 0) leg.appendChild(chartNotesLine(chartNotes));
      const seenWarn = new Map();
      /**
       * Keep the first of each text; a repeat's locations go to it.
       * @param {object} w - A leg warning entry.
       * @returns {boolean} Whether to keep it.
       */
      const uniqueWarns = legWarns.filter((w) => {
        const kept = seenWarn.get(w.text);
        if (kept) {
          kept.at = kept.at.concat(w.at);
          return false;
        }
        seenWarn.set(w.text, w);
        return true;
      });
      for (const w of uniqueWarns) {
        const warn = document.createElement("div");
        warn.className = "it-warn lvl-" + w.level;
        const text = document.createElement("span");
        text.textContent = w.text;
        warn.append(sevBadge(w.level), text);
        // Where it applies, as the server located it; any warning type with
        // a location links up the same way.
        if (w.at.length > 0 && client.hasCapability("map")) {
          const at = w.at;
          makeMapLink(warn, () => showLocationsOnMap(at));
        }
        details.appendChild(warn);
      }
      if (uniqueWarns.length > 0) {
        const n = uniqueWarns.length;
        const badge = sevBadge(uniqueWarns[0].level);
        badge.classList.add("it-point-warn");
        // Danger and caution share the "!" glyph, so name the level too.
        badge.title =
          uniqueWarns[0].level +
          ", " +
          n +
          (n === 1 ? " warning" : " warnings");
        badge.setAttribute("aria-label", badge.title);
        head.insertBefore(badge, meta);
      }

      // Group crossings of one structure (a bridge can have a fixed and an
      // opening span) — same presentation as the webapp's route leg details.
      // Keyed by type too: a span over a lock head has the lock as its whole,
      // so the lock and that bridge share one id, and keyed by id alone the
      // lock disappeared into the bridge's row. Entries without the server's
      // structure id stay separate: names are not unique, so two same-named
      // locks are two places.
      const grouped = new Map();
      for (const c of p.leg.crossings || []) {
        const key = crossingGroupKey(c);
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(c);
      }
      for (const [, entries] of grouped) {
        // A span's own `kind` wins over its whole's, so a bridge can have a
        // power-line span: draw the bridge from its other spans and add a
        // pylon, whatever the order. `e0` is the entry named and linked.
        const nonCable =
          entries[0].type === "lock"
            ? entries
            : entries.filter((e) => e.kind !== "cable");
        const allCable = nonCable.length === 0;
        const bridges = allCable ? [] : nonCable;
        const e0 = allCable ? entries[0] : nonCable[0];
        const cable = allCable
          ? undefined
          : entries.find((e) => e.kind === "cable");
        const hasFixed = bridges.some((e) => e.subtype === "fixed");
        const hasOpening = bridges.some((e) => e.subtype === "opening");
        const row = document.createElement("div");
        row.className = "crossing";
        const color =
          e0.type === "lock"
            ? CROSSING_COLORS.lock
            : allCable
              ? CABLE_COLOR
              : hasFixed
                ? CROSSING_COLORS.fixed
                : CROSSING_COLORS.opening;
        row.appendChild(
          poiBadge(e0.type, { subtype: e0.subtype, kind: e0.kind }, color),
        );
        if (hasFixed && hasOpening) {
          row.appendChild(
            poiBadge("bridge", { subtype: "opening" }, CROSSING_COLORS.opening),
          );
        }
        if (cable) {
          row.appendChild(poiBadge("bridge", { kind: "cable" }, CABLE_COLOR));
        }
        const cn = document.createElement("span");
        cn.className = "cname";
        // Span info (subtype/height) is baked into c.name by the server when
        // known (e.g. "... (opening span)", "... (opening, closed 6.6m)" /
        // "... (fixed, 18.4m)"). Only synthesize a separate suffix for
        // older/raw data that lacks it.
        // A non-bridge `kind` always comes with its suffix from the server
        // ("(power line, 38.8m)").
        const nameHasSpanInfo =
          (e0.kind && e0.kind !== "bridge") ||
          /\((?:opening(?: span|,[^)]*)|fixed(?:,[^)]*)?)\)/.test(
            e0.name || "",
          );
        let info = "";
        if (nameHasSpanInfo) {
          info = "";
        } else if (e0.type === "bridge") {
          const fixed = bridges.find((e) => e.subtype === "fixed");
          if (fixed && typeof fixed.height === "number") {
            info =
              " (" +
              fixed.height.toFixed(1) +
              " m" +
              (hasOpening ? " / opening" : "") +
              ")";
          } else {
            info = hasOpening ? " (opening)" : " (fixed)";
          }
        } else {
          info = " (lock)";
        }
        cn.textContent = (e0.name || e0.type) + info;
        cn.title = cn.textContent;
        const cdist = document.createElement("span");
        cdist.className = "cdist";
        if (typeof e0.distanceFromStart === "number") {
          cdist.textContent = fmtDistance(e0.distanceFromStart);
        }
        // Every wait is charged to exactly one crossing, so summing the group
        // cannot double-count.
        const waitS = entries.reduce((t, e) => t + (e.waitSeconds || 0), 0);
        const times = groupTimeEntries(entries, e0)
          .map((e) => crossingTimeParts(departureMs, e))
          .filter(Boolean);
        if (times.length > 0) timesShown = true;
        // "pass …" sits where the wait did; "arr · ⏳ · dep" is too long for
        // the row and gets a line of its own.
        const inRow = times.length === 1 && times[0].length === 1;
        if (inRow) {
          if (cdist.textContent) cdist.append(" · ");
          appendCrossingTimes(cdist, times[0]);
        } else if (times.length === 0 && waitS > 0) {
          cdist.textContent +=
            (cdist.textContent ? " · " : "") + "⏳ " + fmtDurationSec(waitS);
        }
        row.append(cn, cdist);
        const cpos = e0.position;
        // An out-of-range position (bad data) stays plain text: the host
        // would clamp it and centre the map somewhere else.
        if (
          cpos &&
          typeof cpos.latitude === "number" &&
          typeof cpos.longitude === "number" &&
          Math.abs(cpos.latitude) <= 90 &&
          Math.abs(cpos.longitude) <= 180 &&
          client.hasCapability("map")
        ) {
          makeMapLink(row, () =>
            client.call("map.center", {
              position: [cpos.longitude, cpos.latitude],
              zoom: 15,
            }),
          );
        }
        details.appendChild(row);
        for (const parts of inRow ? [] : times) {
          const line = document.createElement("div");
          line.className = "cnote";
          appendCrossingTimes(line, parts);
          details.appendChild(line);
        }
        // A span low enough to pass closed charges no wait; the server says
        // why, so the skipped wait stays visible.
        for (const e of entries) {
          if (!e.note) continue;
          const note = document.createElement("div");
          note.className = "cnote";
          note.textContent = e.note;
          details.appendChild(note);
        }
      }
      if (details.childNodes.length > 0) {
        leg.appendChild(details);
        // Collapsed unless something on the leg needs attention: info-only
        // legs stay folded.
        const worst = uniqueWarns.length > 0 ? uniqueWarns[0].level : null;
        makeLegToggle(head, leg, worst === "danger" || worst === "caution");
      }
      li.appendChild(leg);
    }
    ol.appendChild(li);
  }
  return timesShown;
}

/**
 * Whether a warning is a general note from the chart. Those share one line
 * per leg, with the texts in a popup. One the server calls a danger is listed
 * like any other warning.
 *
 * @param {object} w - A warning of a water part.
 * @returns {boolean}
 */
function isChartNote(w) {
  return w.chartNote === true && w.level !== "danger";
}

/**
 * Add a chart note to a leg's list; a repeat only adds its locations.
 *
 * @param {Array<object>} notes - The list so far: { level, text, at }.
 * @param {object} w - The warning.
 */
function addChartNote(notes, w) {
  const text = w.message || w.type;
  const have = notes.find((n) => n.text === text);
  if (have) {
    have.at = have.at.concat(w.at || []);
    if (w.level === "caution") have.level = w.level;
  } else notes.push({ level: w.level, text, at: w.at || [] });
}

/**
 * One line with the number of chart notes on a leg; their texts show in a
 * popup on mouse-over (CSS), tap, click or keyboard focus. A second tap,
 * Escape, or the focus going elsewhere closes it.
 *
 * @param {Array<object>} notes - From addChartNote, at least one.
 * @returns {HTMLElement}
 */
function chartNotesLine(notes) {
  const worst = notes.some((n) => n.level === "caution") ? "caution" : "info";
  const box = document.createElement("div");
  box.className = "chart-notes";
  const line = document.createElement("div");
  line.className = "chart-notes-line lvl-" + worst;
  line.tabIndex = 0;
  line.setAttribute("role", "button");
  const count = document.createElement("span");
  count.textContent =
    notes.length + (notes.length === 1 ? " chart note" : " chart notes");
  line.append(sevBadge(worst), count);
  const popup = document.createElement("div");
  popup.className = "chart-notes-popup";
  popup.tabIndex = -1; // a press on plain text keeps the focus, so it stays open
  for (const n of notes) {
    const row = document.createElement("div");
    row.className = "chart-note";
    row.textContent = n.text;
    if (n.at.length > 0 && client.hasCapability("map"))
      makeMapLink(row, () => showLocationsOnMap(n.at));
    popup.appendChild(row);
  }
  box.append(line, popup);

  const isOpen = () => box.classList.contains("open");
  // "shut" keeps it closed until the mouse comes back to it.
  const set = (on) => {
    box.classList.toggle("open", on);
    box.classList.toggle("shut", !on);
    line.setAttribute("aria-expanded", String(on));
  };
  line.setAttribute("aria-expanded", "false");
  // A press also moves the focus here, which opens the popup before the
  // click: remember how it was.
  let wasOpen = null;
  line.addEventListener("mousedown", () => (wasOpen = isOpen()));
  box.addEventListener("mouseenter", () => box.classList.remove("shut"));
  box.addEventListener("focusin", () => set(true));
  box.addEventListener("focusout", (ev) => {
    if (!box.contains(ev.relatedTarget)) set(false);
  });
  line.addEventListener("click", () => {
    set(wasOpen === null ? !isOpen() : !wasOpen);
    wasOpen = null;
  });
  box.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      line.focus(); // it would be lost with a text that had it
      set(false);
    } else if (ev.target === line && (ev.key === "Enter" || ev.key === " ")) {
      ev.preventDefault();
      set(!isOpen());
    }
  });
  return box;
}

/**
 * Make an itinerary row a "Show on map" link, by click or keyboard. Not
 * through run(): panning must not block the panel or drop a second click
 * while the first is still in flight. The event stops here so a link inside
 * a point header or leg does not also fold it.
 *
 * @param {HTMLElement} el - The row.
 * @param {() => Promise<unknown>} go - Moves the host chart.
 */
function makeMapLink(el, go) {
  el.classList.add("crossing-link");
  el.title = "Show on map";
  el.tabIndex = 0;
  el.setAttribute("role", "button");
  /**
   * Move the chart; report a failure in the route status line.
   * @param {Event} ev - The click or keydown that asked for it.
   */
  const show = (ev) => {
    ev.stopPropagation();
    go().catch((e) =>
      setStatus("route-status", e?.message || String(e), "error"),
    );
  };
  el.addEventListener("click", show);
  /**
   * Enter or Space acts like a click.
   * @param {KeyboardEvent} ev - The key press.
   */
  el.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      show(ev);
    }
  });
}

/**
 * Move the host chart to a warning's server locations: centre on a single
 * point, else fit the chart to all of them. With `overlays.data` the
 * stretches (and points) are also drawn on RouteIQ's highlight overlay.
 *
 * @param {Array<object>} at - The warning's `at` locations.
 * @returns {Promise<unknown>}
 */
function showLocationsOnMap(at) {
  highlight(at);
  if (at.length === 1 && at[0].position) {
    const { latitude, longitude } = at[0].position;
    return client.call("map.center", {
      position: [longitude, latitude],
      zoom: 15,
    });
  }
  // Only locations the server gave a box: a location without one cannot be
  // fitted to, and reading it would throw out of here instead of reaching
  // the caller's catch.
  let w = Infinity,
    s = Infinity,
    e = -Infinity,
    n = -Infinity;
  for (const l of at) {
    const b = l.bounds;
    if (!b || b.length !== 4) continue;
    w = Math.min(w, b[0]);
    s = Math.min(s, b[1]);
    e = Math.max(e, b[2]);
    n = Math.max(n, b[3]);
  }
  if (w === Infinity) {
    // No box anywhere: centre on the first point that has a position.
    const p = at.find((l) => l.position);
    if (!p) return Promise.resolve();
    return client.call("map.center", {
      position: [p.position.longitude, p.position.latitude],
      zoom: 15,
    });
  }
  return client.call("map.fitBounds", { bounds: [w, s, e, n] });
}

/**
 * Draw a warning's locations on the host's highlight overlay: a line along
 * the route vertices of each stretch, a point for each point location. A
 * failure only costs the highlight, never the chart move.
 *
 * @param {Array<object>} at - The warning's `at` locations.
 */
function highlight(at) {
  if (!client.hasCapability("overlays.data")) return;
  const features = [];
  for (const l of at) {
    if (l.position) {
      features.push({
        type: "Feature",
        properties: {},
        geometry: {
          type: "Point",
          coordinates: [l.position.longitude, l.position.latitude],
        },
      });
      continue;
    }
    // `ends`: it starts and ends between two vertices.
    const line = l.ends
      ? [
          l.ends[0],
          ...routeVertices.slice(l.coordIndex + 1, l.toCoordIndex),
          l.ends[1],
        ]
      : routeVertices.slice(l.coordIndex, l.toCoordIndex + 1);
    if (line.length > 1)
      features.push({
        type: "Feature",
        properties: {},
        geometry: { type: "LineString", coordinates: line },
      });
  }
  highlightShown = features.length > 0;
  client
    .call("overlay.setData", {
      overlayId: "highlight",
      source: "hl",
      data: { type: "FeatureCollection", features },
    })
    .catch(() => {});
}

/** Empty the highlight overlay, if anything is drawn on it. */
function clearHighlight() {
  if (!highlightShown || !client?.hasCapability("overlays.data")) return;
  highlightShown = false;
  client
    .call("overlay.setData", {
      overlayId: "highlight",
      source: "hl",
      data: { type: "FeatureCollection", features: [] },
    })
    .catch(() => {});
}

// Display order of the server's warning levels, worst first.
const WARN_SEV_ORDER = { danger: 0, caution: 1, info: 2 };

/**
 * A CSS-drawn severity badge (the glyph comes from ::before, no emoji, so it
 * looks the same on old plotter browsers).
 *
 * @param {string} level - The server's level: "danger", "caution" or "info".
 * @returns {HTMLElement} The badge, labelled with its level.
 */
function sevBadge(level) {
  const b = document.createElement("span");
  b.className = "sev-badge lvl-" + level;
  // The glyph is CSS content, so give assistive tech the level itself.
  b.setAttribute("role", "img");
  b.setAttribute("aria-label", level);
  b.title = level;
  return b;
}

/**
 * Let an itinerary point header fold and unfold the details of the leg that
 * follows it, by click or keyboard.
 *
 * @param {HTMLElement} head - The point header that toggles.
 * @param {HTMLElement} leg - The leg whose details fold.
 * @param {boolean} expanded - Whether the leg starts unfolded.
 */
function makeLegToggle(head, leg, expanded) {
  const chev = document.createElement("span");
  chev.className = "it-chev";
  chev.setAttribute("aria-hidden", "true");
  head.appendChild(chev);
  head.classList.add("it-toggle");
  head.tabIndex = 0;
  head.setAttribute("role", "button");
  const set = (on) => {
    leg.classList.toggle("collapsed", !on);
    head.setAttribute("aria-expanded", String(on));
    chev.textContent = on ? "▾" : "▸";
  };
  set(expanded);
  const toggle = () => set(leg.classList.contains("collapsed"));
  head.addEventListener("click", toggle);
  head.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      toggle();
    }
  });
}

function hideSummary() {
  $("summary").style.display = "none";
  $("sum-note").style.display = "none";
  $("sum-note").textContent = "";
  clearHighlight();
}

/* ---------- formatting ---------- */

function fmtDistance(meters) {
  if (units.distance === "kilometer") {
    return meters >= 1000
      ? (meters / 1000).toFixed(1) + " km"
      : Math.round(meters) + " m";
  }
  const nm = meters / 1852;
  return (nm >= 10 ? nm.toFixed(1) : nm.toFixed(2)) + " NM";
}

/** Sailing time for a distance at the configured average speed, as h:mm. */
function fmtDuration(meters) {
  const speed = cfg.averageSpeedKnots > 0 ? cfg.averageSpeedKnots : 5;
  const totalMinutes = Math.round((meters / 1852 / speed) * 60);
  return (
    Math.floor(totalMinutes / 60) +
    ":" +
    String(totalMinutes % 60).padStart(2, "0")
  );
}

/** Seconds as h:mm (used for tide-corrected times from the server). */
function fmtDurationSec(sec) {
  const m = Math.round(sec / 60);
  return Math.floor(m / 60) + ":" + String(m % 60).padStart(2, "0");
}

/* ---------- departure planner (24h scan) ---------- */

let depScanVisible = false;
let depAbort = null; // AbortController of the scan in flight, if any
let depSteps = []; // one slot per step: { departureTime, result }
let depRouteId = null; // the route the list was scanned for

function hideDepartures() {
  if (depAbort) depAbort.abort(); // also tells the server to stop calculating
  depAbort = null;
  depRouteId = null;
  depSteps = [];
  $("dep-list").innerHTML = "";
  $("btn-departures").textContent = "Best…";
  depScanVisible = false;
}

/**
 * Read a newline-delimited JSON body, one parsed object at a time.
 * Kept in step with the copy in public/index.html — that one is an inline
 * script and this is a module, with no bundler between them.
 */
async function readNdjson(resp, onEvent) {
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) onEvent(JSON.parse(line));
    }
  }
  const tail = buffer.trim();
  if (tail) onEvent(JSON.parse(tail));
}

// A scan is a full route calculation per hour of the window, so it can run for
// minutes on a long passage. The server streams each step as it finishes and
// the list is drawn from whatever has arrived. Steps come back coarse to fine —
// both ends of the window, then the midpoints — rather than in clock order, so
// every result carries its index and the rows are laid out from the `meta` line
// before any of them has a time in it.
async function scanDepartures() {
  const r = selectedRoute();
  if (!r) {
    setStatus("route-status", "Select a route on the chart first.", "error");
    return;
  }
  const list = $("dep-list");
  list.innerHTML = '<div class="hint">Scanning departures…</div>';
  // Scan forward from now unless a departure was actually chosen.
  syncDepartureToNow();

  const { requestPoints } = await currentRequestPoints(r.routeId);
  // Another route selected while route.get ran: depRouteId was not set yet,
  // so the selection change could not cancel this scan — drop it here.
  if (selectedId !== r.routeId) {
    hideDepartures();
    return;
  }
  const toLatLon = (p) => ({
    latitude: p.position[1],
    longitude: p.position[0],
  });

  const body = {
    start: toLatLon(requestPoints[0]),
    end: toLatLon(requestPoints[requestPoints.length - 1]),
    via: requestPoints.slice(1, -1).map(toLatLon),
    departureTime: departureIso() || new Date().toISOString(),
    scanHours: 24,
    stepMinutes: 60,
  };

  if (depAbort) depAbort.abort();
  const ctrl = new AbortController();
  depAbort = ctrl;
  depSteps = [];
  depRouteId = r.routeId;

  try {
    const resp = await fetch(API + "/route/departures", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/x-ndjson",
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      const data = await resp.json().catch(() => null);
      hideDepartures();
      throw new Error(
        (data && data.error) || "Departure scan failed (" + resp.status + ")",
      );
    }
    depScanVisible = true;
    $("btn-departures").textContent = "Hide";

    // A server still answering with the single JSON document — an older plugin
    // behind the same panel — renders the same way, just all at once.
    const streamed =
      (resp.headers.get("content-type") || "").indexOf("x-ndjson") >= 0;
    if (!streamed || !resp.body) {
      const data = await resp.json();
      depSteps = (data.departures || []).map((d) => ({
        departureTime: d.departureTime,
        result: d,
      }));
      renderDepartures();
    } else {
      await readNdjson(resp, (ev) => {
        if (ev.type === "meta") {
          depSteps = (ev.departureTimes || []).map((t) => ({
            departureTime: t,
            result: null,
          }));
        } else if (ev.type === "departure") {
          if (depSteps[ev.index]) depSteps[ev.index].result = ev;
        } else if (ev.type === "error") {
          setStatus("route-status", ev.error, "error");
          return;
        }
        renderDepartures();
      });
    }
  } catch (err) {
    // Hiding the list aborts the request; that is not a failure worth reporting.
    if (err.name !== "AbortError") throw err;
  } finally {
    if (depAbort === ctrl) depAbort = null;
  }
}

function renderDepartures() {
  const list = $("dep-list");
  if (!depSteps.length) {
    list.innerHTML = "";
    return;
  }

  // The ramp is normalised over what has been computed so far, so colours and
  // the ★ shift as the window fills in — which is the point: the best-so-far is
  // readable from the first few results rather than only at the end.
  const done = depSteps.filter(
    (s) => s.result && typeof s.result.totalSeconds === "number",
  );
  if (!done.length && !depAbort) {
    list.innerHTML =
      '<div class="hint">No departures could be evaluated.</div>';
    return;
  }
  const secs = done.map((s) => s.result.totalSeconds);
  const minS = secs.length ? Math.min(...secs) : 0;
  const maxS = secs.length ? Math.max(...secs) : 0;

  list.innerHTML = "";
  for (const step of depSteps) {
    const dep = new Date(step.departureTime);
    const row = document.createElement("div");
    row.className = "dep-row";
    const t = document.createElement("span");
    t.className = "dep-time";
    t.textContent =
      String(dep.getHours()).padStart(2, "0") +
      ":" +
      String(dep.getMinutes()).padStart(2, "0");
    const bar = document.createElement("span");
    bar.className = "dep-bar";
    const dur = document.createElement("span");
    dur.className = "dep-dur";
    const star = document.createElement("span");
    star.className = "dep-best";
    row.append(t, bar, dur, star);

    if (!step.result) {
      row.classList.add("pending");
      dur.textContent = "· ·";
      list.appendChild(row);
      continue;
    }
    if (typeof step.result.totalSeconds !== "number") {
      row.classList.add("pending");
      dur.textContent = "—";
      row.title = "No route for this departure";
      list.appendChild(row);
      continue;
    }

    // Green (fastest) → red (slowest), same ramp as the webapp planner.
    const total = step.result.totalSeconds;
    const norm = maxS > minS ? (total - minS) / (maxS - minS) : 0;
    const color = "hsl(" + Math.round(120 * (1 - norm)) + ",65%,42%)";
    // 24 h, to match the row's own clock time built from getHours() above —
    // the locale's default would put "8:50 PM" next to a column reading 20:50.
    row.title =
      "Depart " +
      dep.toLocaleString([], {
        weekday: "short",
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }) +
      " — travel time " +
      fmtDurationSec(total);
    const fill = document.createElement("i");
    fill.style.width = Math.round(30 + 55 * norm) + "%";
    fill.style.background = color;
    bar.appendChild(fill);
    dur.style.color = color;
    dur.textContent = fmtDurationSec(total);
    star.textContent = total === minS ? "★" : "";
    row.addEventListener("click", () =>
      run(async () => {
        hideDepartures();
        // Picking a row is a deliberate choice, so it stops tracking "now".
        setDepartureInput(dep);
        departureEdited = true;
        $("tide-cb").checked = true;
        $("tide-depart").style.display = "";
        await calculate();
      }),
    );
    list.appendChild(row);
  }
}

function setStatus(id, text, kind) {
  const el = $(id);
  el.textContent = text;
  el.className = "status" + (kind ? " " + kind : "");
}
