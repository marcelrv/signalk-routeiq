/**
 * Route simplification and itinerary building.
 *
 * The routing graph is a dense quadtree mesh, so a raw path contains many
 * near-collinear micro-jogs. This module derives from it, server-side, the two
 * client-facing representations (single source of truth for all frontends —
 * webapp, Freeboard-SK extension, third parties):
 *
 * - `waypoints`  — a navigable polyline: Douglas-Peucker with a bounded
 *   deviation (meters) from the computed path, safe to load as an actual
 *   chartplotter/autopilot route.
 * - `itinerary`  — the human-readable plan: start/end, via points and major
 *   course changes, each annotated with chainage, course, and aggregates of
 *   the leg to the next entry (distance, min depth/width, max air draft,
 *   bridge/lock crossings) computed from the exact graph edges.
 */

import { format } from "./messages.js";
import {
  ItineraryPoint,
  LegWarning,
  RouteCrossing,
  RouteLocation,
  RouteWaypoint,
} from "./types.js";

/** Subset of the per-edge segment attributes the itinerary needs. */
export interface PathSegment {
  distance: number;
  minDepth?: number;
  minDepthKnown?: boolean;
  minDepthAtPassage?: number;
  maxAirDraft?: number;
  minWidth?: number;
  seconds?: number; // tide-corrected traversal time
  currentKn?: number; // estimated along-track current, + = fair
}

type LonLat = [number, number];

const EARTH_M_PER_DEG_LAT = 111320;

/** Great-circle initial bearing in degrees true [0, 360). */
export function bearingDeg(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const φ1 = (lat1 * Math.PI) / 180;
  const φ2 = (lat2 * Math.PI) / 180;
  const Δλ = ((lon2 - lon1) * Math.PI) / 180;
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x =
    Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  const θ = (Math.atan2(y, x) * 180) / Math.PI;
  return (θ + 360) % 360;
}

/** Signed course change from bearing b1 to b2, in (-180, 180]. */
function signedTurn(b1: number, b2: number): number {
  let d = b2 - b1;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

function haversineM(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return (
    2 *
    R *
    Math.atan2(
      Math.sqrt(Math.min(1, Math.max(0, a))),
      Math.sqrt(Math.min(1, Math.max(0, 1 - a))),
    )
  );
}

/**
 * Douglas-Peucker on [lon, lat] coordinates with tolerance in meters.
 * Returns the kept indices (sorted, always including first and last).
 * The simplified line deviates at most `toleranceM` from the original.
 * `pinned` indices (the via vertices) are always kept, however straight the
 * line runs through them, and each stretch between them is simplified on
 * its own.
 */
export function simplifyIndices(
  coords: LonLat[],
  toleranceM: number,
  pinned: Iterable<number> = [],
): number[] {
  if (coords.length <= 2 || toleranceM <= 0) {
    return coords.map((_, i) => i);
  }

  // Local equirectangular projection (meters); fine at route scale.
  const latMid = (coords[0][1] + coords[coords.length - 1][1]) / 2;
  const mPerDegLon = EARTH_M_PER_DEG_LAT * Math.cos((latMid * Math.PI) / 180);
  const pts = coords.map(([lon, lat]) => [
    lon * mPerDegLon,
    lat * EARTH_M_PER_DEG_LAT,
  ]);

  const keep = new Array<boolean>(coords.length).fill(false);
  keep[0] = keep[coords.length - 1] = true;
  for (const i of pinned) {
    if (Number.isInteger(i) && i > 0 && i < coords.length - 1) keep[i] = true;
  }

  const stack: Array<[number, number]> = [];
  for (let a = 0, b = 1; b < coords.length; b++) {
    if (!keep[b]) continue;
    stack.push([a, b]);
    a = b;
  }
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    if (b - a < 2) continue;
    const [ax, ay] = pts[a];
    const [bx, by] = pts[b];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;

    let maxDist = -1;
    let maxIdx = -1;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = pts[i];
      let dist: number;
      if (len2 === 0) {
        dist = Math.hypot(px - ax, py - ay);
      } else {
        // Perpendicular distance to the (clamped) chord a→b
        const t = Math.max(
          0,
          Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2),
        );
        dist = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      }
      if (dist > maxDist) {
        maxDist = dist;
        maxIdx = i;
      }
    }

    if (maxDist > toleranceM) {
      keep[maxIdx] = true;
      stack.push([a, maxIdx], [maxIdx, b]);
    }
  }

  const kept: number[] = [];
  for (let i = 0; i < coords.length; i++) if (keep[i]) kept.push(i);
  return kept;
}

/**
 * Cumulative distance (m) at every coordinate. Uses the graph edge distances
 * when the segments align with the coordinates (segment i spans coord i→i+1),
 * falling back to haversine where they do not.
 */
export function cumulativeDistances(
  coords: LonLat[],
  segments: PathSegment[],
): number[] {
  const cum = new Array<number>(coords.length).fill(0);
  for (let i = 1; i < coords.length; i++) {
    const seg = segments[i - 1];
    const d =
      seg && typeof seg.distance === "number" && seg.distance > 0
        ? seg.distance
        : haversineM(
            coords[i - 1][1],
            coords[i - 1][0],
            coords[i][1],
            coords[i][0],
          );
    cum[i] = cum[i - 1] + d;
  }
  return cum;
}

/** Index of the coordinate closest to (lat, lon). */
export function closestCoordIndex(
  coords: LonLat[],
  lat: number,
  lon: number,
): number {
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < coords.length; i++) {
    const d = haversineM(lat, lon, coords[i][1], coords[i][0]);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

/** [west, south, east, north] of route vertices from..to (inclusive). */
function vertexBounds(
  coords: LonLat[],
  from: number,
  to: number,
): [number, number, number, number] {
  let w = Infinity,
    s = Infinity,
    e = -Infinity,
    n = -Infinity;
  for (let i = from; i <= to && i < coords.length; i++) {
    const [lon, lat] = coords[i];
    if (lon < w) w = lon;
    if (lon > e) e = lon;
    if (lat < s) s = lat;
    if (lat > n) n = lat;
  }
  return [w, s, e, n];
}

/**
 * The location of a run of route segments firstSeg..lastSeg (segment i spans
 * vertex i to i+1), for a warning's `at`.
 *
 * @param cum  cumulative distance at every vertex (cumulativeDistances)
 * @param from where on firstSeg the run starts, as a fraction of its length
 * @param to   where on lastSeg it ends. The vertices stay those of the whole
 *   segments; the distances and the bounds are those of the run itself.
 */
export function locationFromRun(
  coords: LonLat[],
  cum: number[],
  firstSeg: number,
  lastSeg: number,
  from: number = 0,
  to: number = 1,
): RouteLocation {
  const last = Math.min(lastSeg + 1, coords.length - 1);
  const whole = from <= 0 && to >= 1;
  const start = whole
    ? cum[firstSeg]
    : cum[firstSeg] + from * (cum[firstSeg + 1] - cum[firstSeg]);
  const end = whole
    ? cum[last]
    : cum[last - 1] + to * (cum[last] - cum[last - 1]);
  const between = (i: number, t: number): LonLat => [
    coords[i][0] + t * (coords[i + 1][0] - coords[i][0]),
    coords[i][1] + t * (coords[i + 1][1] - coords[i][1]),
  ];
  const line = whole
    ? null
    : [
        between(firstSeg, from),
        ...coords.slice(firstSeg + 1, last),
        between(last - 1, to),
      ];
  return {
    coordIndex: firstSeg,
    toCoordIndex: last,
    distanceFromStart: Math.round(start),
    distance: whole
      ? Math.round(end - start)
      : Math.round(end) - Math.round(start),
    bounds: line
      ? vertexBounds(line, 0, line.length - 1)
      : vertexBounds(coords, firstSeg, last),
    ...(line ? { ends: [line[0], line[line.length - 1]] } : {}),
  };
}

/**
 * The part of `loc` between route vertices from..to, or null when they do not
 * overlap. Used to cut a warning's location down to one itinerary leg.
 *
 * A point (coordIndex === toCoordIndex, a bridge or lock) cannot be cut: it
 * is kept whole, with its `position`, on the leg it falls in. Like a
 * crossing, a point on a leg boundary belongs to the leg it starts, so it is
 * listed once — except at the route's last vertex, where there is no next
 * leg to carry it.
 */
export function clipLocation(
  coords: LonLat[],
  cum: number[],
  loc: RouteLocation,
  from: number,
  to: number,
): RouteLocation | null {
  if (loc.coordIndex === loc.toCoordIndex) {
    const closedEnd = to >= coords.length - 1;
    const inside =
      loc.coordIndex >= from &&
      (closedEnd ? loc.coordIndex <= to : loc.coordIndex < to);
    return inside ? loc : null;
  }
  const a = Math.max(from, loc.coordIndex);
  const b = Math.min(to, loc.toCoordIndex);
  if (b <= a) return null;
  if (a === loc.coordIndex && b === loc.toCoordIndex) return loc;
  // A location can start and end partway a segment (RunCollector.add): keep
  // the end that is not cut where it was.
  const start = loc.distanceFromStart;
  const end = start + loc.distance;
  const ROUNDING = 1.01; // both are whole metres
  const fraction = (seg: number, at: number) => {
    const length = cum[seg + 1] - cum[seg];
    return length > 0
      ? Math.min(1, Math.max(0, (at - cum[seg]) / length))
      : undefined;
  };
  return locationFromRun(
    coords,
    cum,
    a,
    b - 1,
    a === loc.coordIndex && Math.abs(start - cum[a]) > ROUNDING
      ? fraction(a, start)
      : 0,
    b === loc.toCoordIndex && Math.abs(end - cum[b]) > ROUNDING
      ? fraction(b - 1, end)
      : 1,
  );
}

/**
 * Collects runs of segment indices into locations. Call `add` with
 * non-decreasing segment indices (a repeat is fine: several graph edges can
 * make up one route segment); a gap closes the open run. A run may start and
 * end partway a segment.
 */
export class RunCollector {
  readonly out: RouteLocation[] = [];
  private first = -1;
  private last = -1;
  private from = 0;
  private to = 1;
  /**
   * @param coords route vertices as [lon, lat]
   * @param cum    cumulative distance at every vertex
   */
  constructor(
    private coords: LonLat[],
    private cum: number[],
  ) {}
  /**
   * Add a segment, or the part of it between two fractions of its length:
   * extends the open run, or closes it and opens a new one.
   */
  add(seg: number, from: number = 0, to: number = 1): void {
    const EPS = 1e-6;
    if (this.first >= 0) {
      if (seg === this.last && from <= this.to + EPS) {
        this.to = Math.max(this.to, to);
        if (this.first === seg) this.from = Math.min(this.from, from);
        return;
      }
      if (seg === this.last + 1 && from <= EPS && this.to >= 1 - EPS) {
        this.last = seg;
        this.to = to;
        return;
      }
    }
    this.close();
    this.first = this.last = seg;
    this.from = from;
    this.to = to;
  }
  /** Close the open run, if any; returns every location collected. */
  close(): RouteLocation[] {
    if (this.first >= 0)
      this.out.push(
        locationFromRun(
          this.coords,
          this.cum,
          this.first,
          this.last,
          this.from,
          this.to,
        ),
      );
    this.first = this.last = -1;
    return this.out;
  }
}

/** What the vessel the route was planned for needs, in meters. */
export interface VesselNeeds {
  requiredDepth: number; // draft + safetyMarginDraft
  beam: number;
  requiredWidth: number; // beam + safetyMarginBeam
  /** airDraft + safetyMarginAirDraft; absent: no clearance warnings. */
  requiredAirDraft?: number;
}

/**
 * Where a leg is tight for the vessel, worst first.
 *
 * Shallow: charted depth under `requiredDepth`. If the tide at the time of
 * passage brings it back to `requiredDepth` or more, it is a caution (check
 * the timing), else a danger. Narrow: under the beam itself is a danger,
 * under beam + margin a caution. Low clearance: a fixed clearance under
 * `requiredAirDraft` is a danger, the same test (and level) as shallow water
 * the tide does not cure — the route-level `via_constrained` warning counts it
 * exactly so.
 *
 * `minDepthAtPassage` is the leg's unrounded worst depth at passage, or
 * undefined when no tide was applied. `at` holds where on the leg each one
 * applies, attached as the warning's `at`.
 */
export function legWarnings(
  agg: {
    minDepth?: number;
    minDepthAtPassage?: number;
    minWidth?: number;
    maxAirDraft?: number;
  },
  vessel: VesselNeeds,
  at: {
    shallow?: RouteLocation[];
    narrow?: RouteLocation[];
    lowClearance?: RouteLocation[];
  } = {},
  lang?: string | null,
): LegWarning[] {
  const out: LegWarning[] = [];
  const { minDepth, minDepthAtPassage, minWidth, maxAirDraft } = agg;
  if (minDepth !== undefined && belowLimit(minDepth, vessel.requiredDepth)) {
    const tideAdds =
      minDepthAtPassage !== undefined && minDepthAtPassage > minDepth;
    const code = tideAdds ? "LEG_SHALLOW_AT_PASSAGE" : "LEG_SHALLOW";
    const params = tideAdds ? { minDepth, minDepthAtPassage } : { minDepth };
    out.push({
      type: "shallow",
      code,
      params,
      level:
        tideAdds && !belowLimit(minDepthAtPassage, vessel.requiredDepth)
          ? "caution"
          : "danger",
      minDepth,
      ...(tideAdds
        ? { minDepthAtPassage: Math.round(minDepthAtPassage * 100) / 100 }
        : {}),
      requiredDepth: round2(vessel.requiredDepth),
      message: format(code, params, lang),
      ...(at.shallow && at.shallow.length > 0 ? { at: at.shallow } : {}),
    });
  }
  if (minWidth !== undefined && belowLimit(minWidth, vessel.requiredWidth)) {
    out.push({
      type: "narrow",
      code: "LEG_NARROW",
      params: { minWidth },
      level: minWidth < vessel.beam ? "danger" : "caution",
      minWidth,
      beam: vessel.beam,
      requiredWidth: round2(vessel.requiredWidth),
      message: format("LEG_NARROW", { minWidth }, lang),
      ...(at.narrow && at.narrow.length > 0 ? { at: at.narrow } : {}),
    });
  }
  const requiredAirDraft = vessel.requiredAirDraft;
  if (
    requiredAirDraft !== undefined &&
    maxAirDraft !== undefined &&
    belowLimit(maxAirDraft, requiredAirDraft)
  ) {
    const params = { maxAirDraft, requiredAirDraft };
    out.push({
      type: "low_clearance",
      code: "LEG_LOW_CLEARANCE",
      params,
      level: "danger",
      maxAirDraft,
      requiredAirDraft: round2(requiredAirDraft),
      message: format("LEG_LOW_CLEARANCE", params, lang),
      ...(at.lowClearance && at.lowClearance.length > 0
        ? { at: at.lowClearance }
        : {}),
    });
  }
  // Danger before caution; a stable sort keeps shallow before narrow.
  return out.sort((a, b) => levelRank(a.level) - levelRank(b.level));
}

/** Under a required depth, width or air draft, compared at centimetre
 *  precision so the float noise of adding the margin (2.1 + 0.2 =
 *  2.3000000000000003, 15.56 + 1.5 = 17.060000000000002) does not call a
 *  value exactly at the limit short. A real shortfall of 1 cm still is. */
function belowLimit(value: number, required: number): boolean {
  return value < round2(required);
}

/** Margins are added in floating point (15.56 + 1.5 = 17.060000000000002). */
function round2(m: number): number {
  return Math.round(m * 100) / 100;
}

function levelRank(level: LegWarning["level"]): number {
  return level === "danger" ? 0 : level === "caution" ? 1 : 2;
}

export interface ItineraryResult {
  waypoints: RouteWaypoint[];
  itinerary: ItineraryPoint[];
}

/**
 * Build the simplified waypoint list and the itinerary for a computed route.
 *
 * @param coords     full route geometry ([lon, lat]), aligned with `segments`
 * @param segments   per-edge attributes; segment i spans coords i → i+1
 * @param crossings  bridges/locks on the route (mutated: distanceFromStart is set)
 * @param via        the user's via points, marked as itinerary entries
 * @param toleranceM Douglas-Peucker tolerance for the navigable waypoints
 * @param vessel     what the vessel needs; when given, legs too shallow or
 *                   narrow for it, or under a clearance too low, carry
 *                   `leg.warnings`
 * @param viaAt      where each via is on the route, as vertex index → via
 *                   index: the vertex where the leg to that via ends (a
 *                   skipped via has none). Without it each via is looked up
 *                   as the nearest vertex (`viaVertices`).
 */
export function buildItinerary(
  coords: LonLat[],
  segments: PathSegment[],
  crossings: RouteCrossing[],
  via: Array<{ latitude: number; longitude: number }>,
  toleranceM: number,
  vessel?: VesselNeeds,
  viaAt?: ReadonlyMap<number, number>,
  lang?: string | null,
): ItineraryResult {
  if (coords.length < 2) {
    return {
      waypoints: coords.map(([lon, lat]) => ({
        latitude: lat,
        longitude: lon,
      })),
      itinerary: [],
    };
  }

  const cum = cumulativeDistances(coords, segments);
  const totalKm = cum[cum.length - 1] / 1000;
  const viaIdxByCoord = viaAt
    ? knownViaVertices(coords, via, viaAt)
    : viaVertices(coords, via);
  const kept = simplifyIndices(coords, toleranceM, viaIdxByCoord.keys());

  // Annotate crossings with chainage along the route, keeping one the
  // detector already placed (where the line passes the structure, which on a
  // long edge or a route that turns back is not the nearest vertex).
  for (const c of crossings) {
    if (typeof c.distanceFromStart === "number") continue;
    const idx = closestCoordIndex(
      coords,
      c.position.latitude,
      c.position.longitude,
    );
    c.distanceFromStart = Math.round(cum[idx]);
  }
  crossings.sort(
    (a, b) => (a.distanceFromStart ?? 0) - (b.distanceFromStart ?? 0),
  );

  // --- major course changes, evaluated on the simplified polyline so grid
  // micro-jogs cannot register as turns ---
  // Adaptive threshold: short hops list gentler turns than long passages.
  const turnThreshold = Math.max(15, Math.min(50, 20 + totalKm * 0.5));
  const turns: Array<{ idx: number; change: number }> = [];
  for (let k = 1; k < kept.length - 1; k++) {
    const [pLon, pLat] = coords[kept[k - 1]];
    const [cLon, cLat] = coords[kept[k]];
    const [nLon, nLat] = coords[kept[k + 1]];
    const change = signedTurn(
      bearingDeg(pLat, pLon, cLat, cLon),
      bearingDeg(cLat, cLon, nLat, nLon),
    );
    if (Math.abs(change) > turnThreshold) {
      turns.push({ idx: kept[k], change: Math.abs(change) });
    }
  }
  // Keep the itinerary glanceable: drop the weakest turns beyond the cap.
  const MAX_TURNS = 15;
  if (turns.length > MAX_TURNS) {
    turns.sort((a, b) => b.change - a.change);
    turns.length = MAX_TURNS;
  }

  // Assemble itinerary indices: start, turns, via points, end.
  const entries = new Map<number, ItineraryPoint["kind"]>();
  entries.set(0, "start");
  for (const t of turns) entries.set(t.idx, "turn");
  // A via wins over a coinciding turn.
  for (const idx of viaIdxByCoord.keys()) entries.set(idx, "via");
  entries.set(coords.length - 1, "end");

  const indices = [...entries.keys()].sort((a, b) => a - b);

  /**
   * One itinerary point at route vertex `idx`, with the aggregates (and the
   * warnings, when the vessel is known) of the leg to the next point.
   */
  const itinerary: ItineraryPoint[] = indices.map((idx, i) => {
    const [lon, lat] = coords[idx];
    const point: ItineraryPoint = {
      kind:
        idx === 0
          ? "start"
          : idx === coords.length - 1
            ? "end"
            : entries.get(idx)!,
      latitude: lat,
      longitude: lon,
      distanceFromStart: Math.round(cum[idx]),
      coordIndex: idx,
    };
    if (viaIdxByCoord.has(idx)) point.viaIndex = viaIdxByCoord.get(idx);

    const nextIdx = indices[i + 1];
    if (nextIdx !== undefined) {
      const [nLon, nLat] = coords[nextIdx];
      point.courseToNext = Math.round(bearingDeg(lat, lon, nLat, nLon));
      if (i > 0) {
        const [pLon, pLat] = coords[indices[i - 1]];
        point.turn = Math.round(
          signedTurn(
            bearingDeg(pLat, pLon, lat, lon),
            bearingDeg(lat, lon, nLat, nLon),
          ),
        );
      }

      // Aggregate the exact graph edges of this leg.
      let minDepth = Infinity;
      // Worst depth at the time this leg is actually crossed. Tracked
      // separately from the charted minimum because they can pick different
      // segments: the shallowest bit of chart is not always the tightest
      // moment once the tide is counted.
      let minDepthAtPassage = Infinity;
      let minWidth = Infinity;
      let maxAirDraft = Infinity;
      let legDistance = 0;
      let legSeconds = 0;
      let hasSeconds = false;
      let currentWeighted = 0;
      let currentDist = 0;
      // Where on the leg it is too shallow / too narrow, by the same tests
      // legWarnings applies to the leg minimum.
      const shallowRuns = new RunCollector(coords, cum);
      const narrowRuns = new RunCollector(coords, cum);
      const lowClearanceRuns = new RunCollector(coords, cum);
      for (let s = idx; s < nextIdx && s < segments.length; s++) {
        const seg = segments[s];
        if (!seg) continue;
        if (vessel) {
          if (
            typeof seg.minDepth === "number" &&
            seg.minDepthKnown &&
            belowLimit(seg.minDepth, vessel.requiredDepth)
          )
            shallowRuns.add(s);
          if (
            typeof seg.minWidth === "number" &&
            seg.minWidth >= 0 &&
            belowLimit(seg.minWidth, vessel.requiredWidth)
          )
            narrowRuns.add(s);
          if (
            vessel.requiredAirDraft !== undefined &&
            typeof seg.maxAirDraft === "number" &&
            seg.maxAirDraft >= 0 &&
            belowLimit(seg.maxAirDraft, vessel.requiredAirDraft)
          )
            lowClearanceRuns.add(s);
        }
        legDistance += seg.distance ?? 0;
        if (typeof seg.minDepth === "number" && seg.minDepthKnown) {
          minDepth = Math.min(minDepth, seg.minDepth);
          minDepthAtPassage = Math.min(
            minDepthAtPassage,
            seg.minDepthAtPassage ?? seg.minDepth,
          );
        }
        if (typeof seg.minWidth === "number" && seg.minWidth >= 0)
          minWidth = Math.min(minWidth, seg.minWidth);
        if (typeof seg.maxAirDraft === "number" && seg.maxAirDraft >= 0)
          maxAirDraft = Math.min(maxAirDraft, seg.maxAirDraft);
        if (typeof seg.seconds === "number") {
          legSeconds += seg.seconds;
          hasSeconds = true;
        }
        if (typeof seg.currentKn === "number") {
          currentWeighted += seg.currentKn * (seg.distance ?? 0);
          currentDist += seg.distance ?? 0;
        }
      }
      const legStart = cum[idx];
      const legEnd = cum[nextIdx];
      const isLastLeg = i === indices.length - 2;
      const legCrossings = crossings.filter((c) => {
        const d = c.distanceFromStart ?? 0;
        return d >= legStart && (isLastLeg ? d <= legEnd : d < legEnd);
      });
      // Time held up at the locks and opening spans on this leg. Without it the
      // legs sum to the moving time while the route total includes the waiting,
      // so an expanded itinerary would not reconcile with its own summary.
      const legWaitSeconds = legCrossings.reduce(
        (t, c) => t + (c.waitSeconds ?? 0),
        0,
      );
      if (legWaitSeconds > 0) {
        legSeconds += legWaitSeconds;
        hasSeconds = true;
      }
      point.leg = {
        distance: Math.round(legDistance > 0 ? legDistance : legEnd - legStart),
        ...(legWaitSeconds > 0 ? { waitSeconds: legWaitSeconds } : {}),
        ...(minDepth < Infinity ? { minDepth } : {}),
        // Only when the tide actually added something — otherwise it would
        // just repeat minDepth and imply a tide that was never consulted.
        ...(minDepthAtPassage < Infinity && minDepthAtPassage > minDepth
          ? { minDepthAtPassage: Math.round(minDepthAtPassage * 100) / 100 }
          : {}),
        ...(minWidth < Infinity ? { minWidth } : {}),
        ...(maxAirDraft < Infinity ? { maxAirDraft } : {}),
        ...(hasSeconds ? { seconds: Math.round(legSeconds) } : {}),
        ...(currentDist > 0
          ? {
              currentKn:
                Math.round((currentWeighted / currentDist) * 100) / 100,
            }
          : {}),
        ...(legCrossings.length > 0 ? { crossings: legCrossings } : {}),
      };
      if (vessel) {
        const warnings = legWarnings(
          {
            ...(minDepth < Infinity ? { minDepth } : {}),
            ...(minDepthAtPassage < Infinity ? { minDepthAtPassage } : {}),
            ...(minWidth < Infinity ? { minWidth } : {}),
            ...(maxAirDraft < Infinity ? { maxAirDraft } : {}),
          },
          vessel,
          {
            shallow: shallowRuns.close(),
            narrow: narrowRuns.close(),
            lowClearance: lowClearanceRuns.close(),
          },
          lang,
        );
        if (warnings.length > 0) point.leg.warnings = warnings;
      }
    }
    return point;
  });

  return {
    waypoints: kept.map((idx) => {
      const wp: RouteWaypoint = {
        latitude: coords[idx][1],
        longitude: coords[idx][0],
      };
      if (idx === 0) wp.kind = "start";
      else if (idx === coords.length - 1) wp.kind = "end";
      else if (viaIdxByCoord.has(idx)) {
        wp.kind = "via";
        wp.viaIndex = viaIdxByCoord.get(idx);
      }
      return wp;
    }),
    itinerary,
  };
}

/**
 * The via vertices the router reported, minus any that is not a vertex of
 * its own (the start, the end, out of range) or names no via.
 */
function knownViaVertices(
  coords: LonLat[],
  via: Array<{ latitude: number; longitude: number }>,
  viaAt: ReadonlyMap<number, number>,
): Map<number, number> {
  const out = new Map<number, number>();
  for (const [idx, v] of viaAt) {
    if (!Number.isInteger(idx) || idx <= 0 || idx >= coords.length - 1)
      continue;
    if (!Number.isInteger(v) || v < 0 || v >= via.length) continue;
    out.set(idx, v);
  }
  return out;
}

/**
 * The route vertex of each via, as a map vertex index → via index. Vias are
 * found in order, each after the previous one's vertex, so a route that
 * passes the same place twice (out and back) still puts every via on the
 * right pass. A via that falls on the start or end vertex has no vertex of
 * its own and is left out.
 */
function viaVertices(
  coords: LonLat[],
  via: Array<{ latitude: number; longitude: number }>,
): Map<number, number> {
  const out = new Map<number, number>();
  let from = 0;
  for (let v = 0; v < via.length && from < coords.length; v++) {
    const rest = coords.slice(from);
    const idx =
      from + closestCoordIndex(rest, via[v].latitude, via[v].longitude);
    if (idx > 0 && idx < coords.length - 1) out.set(idx, v);
    // The next via lies further along: the route reached this one first.
    from = idx + 1;
  }
  return out;
}
