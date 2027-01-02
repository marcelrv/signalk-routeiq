/**
 * Route description: where a finished route runs, by water.
 *
 * The routing database groups edges into edge sequences, each in one named
 * water body (SPEC-WAYS-AND-WATERWAYS.md in signalk-router-pipeline). After a
 * route is found, the db worker looks those up for the route's node pairs
 * (route-metadata.ts); this module, pure and main-thread, groups the answer
 * into legs and hangs the part inside each itinerary leg on the itinerary.
 *
 * Display only: nothing here feeds a routing cost.
 */

import { format } from "./messages.js";
import { clipLocation, RunCollector } from "./itinerary.js";
import { mergeSpans, type Span } from "./notice-match.js";
import {
  ItineraryPoint,
  RouteDescriptionLeg,
  RouteDescriptionWarning,
  RouteLocation,
  RouteWaterPart,
  WarnLevel,
} from "./types.js";

/** What the worker knows about one edge sequence, enums already resolved. */
export interface DescribedSequence {
  waterBodyId: number | null;
  origin: string; // origin_enum description, 'other' for an unknown id
  originWarn: boolean; // imported or community
  depthQuality: string; // depth_quality_enum description, 'unknown' for an unknown id
  depthQualityWarn: boolean; // rank below 'charted'
}

export interface DescribedWaterBody {
  name?: string; // best name for the requested language
  kind: string;
}

export interface DescribedNotice {
  severity: number;
  text: string;
  name: string | null;
  /** A charted notice the database selected to be shown. */
  chartNote?: true;
}

/** A part of a pair's line, as fractions (0 to 1), where a notice applies. */
export interface DescribedSpan {
  id: number;
  from: number;
  to: number;
}

/** What the worker found for one pair. */
export interface DescribedPair {
  seq: number | null;
  /** Notices that apply to the whole pair. */
  notices?: number[];
  /** Notices that apply to a part of its line (see DescribePair.line). */
  noticeParts?: DescribedSpan[];
  /** The severity of a notice on this pair, by notice id, where it is not the
   *  one in `DescribeWorkerResult.notices`. */
  severities?: Record<string, number>;
}

/** Worker answer for `describeRoute`. Keys of the records are ids as strings. */
export interface DescribeWorkerResult {
  /** One entry per requested pair; null when the pair is in no sequence. */
  perPair: Array<DescribedPair | null>;
  sequences: Record<string, DescribedSequence>;
  waterBodies: Record<string, DescribedWaterBody>;
  notices: Record<string, DescribedNotice>;
}

/** The part of a route segment the description needs. */
export interface DescribableSegment {
  distance?: number;
  /** Index of the route segment (vertex seg to seg+1) this graph edge is part of. */
  seg?: number;
  /** The part of that segment this edge covers, as fractions of its length;
   *  absent: all of it. */
  part?: [from: number, to: number];
}

/**
 * The route geometry, for placing warnings (`at`): vertices as [lon, lat] and
 * the cumulative distance at each (itinerary.ts cumulativeDistances).
 */
export interface RouteGeometry {
  coords: Array<[number, number]>;
  cum: number[];
}

function warningKey(w: RouteDescriptionWarning): string {
  if (w.type === "depth_quality") return `d:${w.quality}`;
  if (w.type === "origin") return `o:${w.origin}`;
  return noticeKey(w);
}

/** Notices of one kind with one severity and text are one warning. */
function noticeKey(n: {
  severity: number;
  text: string;
  chartNote?: true;
}): string {
  return `n:${n.chartNote ? "chart" : "line"}:${n.severity}:${n.text}`;
}

/**
 * Add the warnings of `more` that `into` does not have yet. A repeat adds its
 * locations to the one already there (so `into`'s entries must be its own
 * objects, never ones shared with another list).
 */
function addWarnings(
  into: RouteDescriptionWarning[],
  more: RouteDescriptionWarning[],
): void {
  const byKey = new Map(into.map((w) => [warningKey(w), w]));
  for (const w of more) {
    const k = warningKey(w);
    const have = byKey.get(k);
    if (!have) {
      byKey.set(k, w);
      into.push(w);
    } else if (w.at && w.at.length > 0) {
      have.at = [...(have.at ?? []), ...w.at].sort(
        (a, b) =>
          a.coordIndex - b.coordIndex ||
          a.distanceFromStart - b.distanceFromStart,
      );
    }
  }
}

/**
 * Copies of `warnings` with their locations cut down to route vertices
 * from..to; a warning located only outside that range is left out. One
 * without a location is kept as it is (copied).
 */
function clipWarnings(
  warnings: RouteDescriptionWarning[],
  from: number,
  to: number,
  geometry: RouteGeometry,
): RouteDescriptionWarning[] {
  const out: RouteDescriptionWarning[] = [];
  for (const w of warnings) {
    if (!w.at) {
      out.push({ ...w });
      continue;
    }
    const at: RouteLocation[] = [];
    for (const loc of w.at) {
      const c = clipLocation(geometry.coords, geometry.cum, loc, from, to);
      if (c) at.push(c);
    }
    if (at.length > 0) out.push({ ...w, at });
  }
  return out;
}

/**
 * Level of a notice by the pipeline's severity (hazards.py): 0 info,
 * 1 caution, 2 depth, 3 prohibited. Depth and prohibited are dangers; any
 * value the pipeline may add later reads as a caution, never as harmless.
 */
export function noticeLevel(severity: number): WarnLevel {
  if (severity >= 2) return "danger";
  if (severity === 0) return "info";
  return "caution";
}

/** Depth not charted is worth knowing; depth not known at all is a caution. */
export function depthQualityLevel(quality: string): WarnLevel {
  return quality === "unknown" ? "caution" : "info";
}

/** Warnings for one edge sequence plus the notices on one pair. */
function warningsFor(
  seq: DescribedSequence | undefined,
  notices: Array<DescribedNotice | undefined>,
  lang?: string | null,
): RouteDescriptionWarning[] {
  const out: RouteDescriptionWarning[] = [];
  if (seq?.depthQualityWarn) {
    const unknown = seq.depthQuality === "unknown";
    const code = unknown ? "DEPTH_UNKNOWN" : "DEPTH_NOT_CHARTED";
    const params = unknown ? {} : { quality: seq.depthQuality };
    out.push({
      type: "depth_quality",
      level: depthQualityLevel(seq.depthQuality),
      quality: seq.depthQuality,
      code,
      params,
      message: format(code, params, lang),
    });
  }
  if (seq?.originWarn) {
    out.push({
      type: "origin",
      // Not surveyed or reviewed: check it, it is not known to be wrong.
      level: "caution",
      origin: seq.origin,
      code: "ORIGIN_UNREVIEWED",
      params: { origin: seq.origin },
      message: format("ORIGIN_UNREVIEWED", { origin: seq.origin }, lang),
    });
  }
  for (const n of notices) {
    if (!n) continue;
    out.push({
      type: "notice",
      level: noticeLevel(n.severity),
      severity: n.severity,
      text: n.text,
      ...(n.name ? { name: n.name } : {}),
      ...(n.chartNote ? { chartNote: n.chartNote } : {}),
      code: "NOTICE",
      params: {
        severity: n.severity,
        text: n.text,
        ...(n.name ? { name: n.name } : {}),
      },
      message: format("NOTICE", { text: n.text }, lang),
    });
  }
  return out;
}

/**
 * Group the route's segments into legs.
 *
 * A leg is a run of segments in the same water body; a route may enter an edge
 * sequence partway, so the distance is the sum of the route's own segments, not
 * the sequence's stored distance. A sequence with no water body has no name
 * (its parent is only reachable through a water body), so such runs, and
 * segments in no sequence at all, merge into unnamed legs.
 *
 * Returns undefined when nothing on the route has a name or a warning, so a
 * database without the tables leaves `description` off the result.
 */
export function buildRouteDescription(
  segments: DescribableSegment[],
  described: DescribeWorkerResult,
  geometry?: RouteGeometry,
  lang?: string | null,
): RouteDescriptionLeg[] | undefined {
  const legs: RouteDescriptionLeg[] = [];
  // Per leg, where each of its warnings (by key) applies, by route segment.
  const runs: Array<Map<string, RunCollector>> = [];
  let chainage = 0;
  let last: number | null | undefined; // water body id of the open leg
  let any = false;

  for (let i = 0; i < segments.length; i++) {
    const dist = segments[i].distance ?? 0;
    const info = described.perPair[i] ?? null;
    const seq =
      info && info.seq !== null
        ? described.sequences[String(info.seq)]
        : undefined;
    const waterBodyId = seq?.waterBodyId ?? null;
    const body =
      waterBodyId !== null
        ? described.waterBodies[String(waterBodyId)]
        : undefined;
    const whole = info?.notices ?? [];
    const partIds = new Set((info?.noticeParts ?? []).map((p) => p.id));
    /** The notice as it applies to this segment. */
    const noticeOf = (id: number): DescribedNotice | undefined => {
      const n = described.notices[String(id)];
      const severity = info?.severities?.[String(id)];
      return n && severity !== undefined ? { ...n, severity } : n;
    };
    const warnings: RouteDescriptionWarning[] = [];
    addWarnings(
      warnings,
      warningsFor(seq, [...whole, ...partIds].map(noticeOf), lang),
    );
    // Where on the segment a warning applies, for the ones that do not apply
    // to all of it. Two notices with one text are one warning.
    const partsOf = new Map<string, Span[]>();
    if (partIds.size > 0) {
      const key = (id: number) => {
        const n = noticeOf(id);
        return n && noticeKey(n);
      };
      const all = new Set(whole.map(key));
      const [start, end] = segments[i].part ?? [0, 1];
      for (const p of info!.noticeParts!) {
        const k = key(p.id);
        if (!k || all.has(k)) continue;
        const spans = partsOf.get(k) ?? [];
        spans.push([
          start + p.from * (end - start),
          start + p.to * (end - start),
        ]);
        partsOf.set(k, spans);
      }
    }
    if (body?.name || warnings.length > 0) any = true;

    const opensLeg = !(legs.length > 0 && last === waterBodyId);
    if (opensLeg) runs.push(new Map());
    const seg = segments[i].seg;
    if (geometry && seg !== undefined) {
      const legRuns = runs[runs.length - 1];
      for (const w of warnings) {
        const k = warningKey(w);
        let r = legRuns.get(k);
        if (!r)
          legRuns.set(k, (r = new RunCollector(geometry.coords, geometry.cum)));
        const parts = partsOf.get(k);
        if (parts) for (const s of mergeSpans(parts)) r.add(seg, s[0], s[1]);
        // Of several edges in one segment a chart note covers only its own.
        else if (w.type === "notice" && w.chartNote)
          r.add(seg, ...(segments[i].part ?? []));
        else r.add(seg);
      }
    }

    if (!opensLeg) {
      const leg = legs[legs.length - 1];
      leg.distance += dist;
      addWarnings(leg.warnings, warnings);
    } else {
      legs.push({
        distanceFromStart: chainage,
        distance: dist,
        ...(waterBodyId !== null ? { waterBodyId } : {}),
        ...(body?.name ? { name: body.name } : {}),
        ...(body ? { kind: body.kind } : {}),
        warnings,
      });
      last = waterBodyId;
    }
    chainage += dist;
  }

  if (!any) return undefined;
  for (let l = 0; l < legs.length; l++) {
    const leg = legs[l];
    leg.distanceFromStart = Math.round(leg.distanceFromStart);
    leg.distance = Math.round(leg.distance);
    for (const w of leg.warnings) {
      const at = runs[l].get(warningKey(w))?.close();
      if (at && at.length > 0) w.at = at;
    }
  }
  return legs;
}

/** Parts of an itinerary leg shorter than this, with no warning, are left out of `leg.waters`. */
const MIN_WATER_PART_M = 100;

/**
 * Hang the part of the description inside each itinerary leg on the itinerary
 * as `leg.waters`, so a client never has to work out the overlap itself.
 * Only waters with a name or a warning are listed, and slivers under
 * MIN_WATER_PART_M without a warning are dropped; neighbours in the same water
 * (which a turn or a dropped sliver can separate) are merged again.
 *
 * With the route geometry, each warning's `at` is cut down to the itinerary
 * leg, and a warning that applies only outside it is not listed there.
 */
export function attachWaters(
  itinerary: ItineraryPoint[],
  description: RouteDescriptionLeg[],
  geometry?: RouteGeometry,
): void {
  for (let i = 0; i < itinerary.length - 1; i++) {
    const point = itinerary[i];
    if (!point.leg) continue;
    const from = point.distanceFromStart;
    const to = itinerary[i + 1].distanceFromStart;
    const waters: RouteWaterPart[] = [];
    let lastLeg: RouteDescriptionLeg | undefined;
    for (const leg of description) {
      const overlap =
        Math.min(to, leg.distanceFromStart + leg.distance) -
        Math.max(from, leg.distanceFromStart);
      if (overlap < 1) continue;
      // Copies: merging below adds locations to them.
      const legWarnings = geometry
        ? clipWarnings(
            leg.warnings,
            point.coordIndex,
            itinerary[i + 1].coordIndex,
            geometry,
          )
        : leg.warnings.map((w) => ({ ...w }));
      // A sliver is skipped without breaking the merge of its neighbours.
      if (overlap < MIN_WATER_PART_M && legWarnings.length === 0) continue;
      if (!leg.name && legWarnings.length === 0) {
        lastLeg = undefined; // a gap: do not merge the waters either side of it
        continue;
      }
      if (lastLeg && lastLeg.waterBodyId === leg.waterBodyId && waters.length) {
        const prev = waters[waters.length - 1];
        prev.distance += Math.round(overlap);
        addWarnings(prev.warnings, legWarnings);
      } else {
        waters.push({
          ...(leg.name ? { name: leg.name } : {}),
          ...(leg.kind ? { kind: leg.kind } : {}),
          distance: Math.round(overlap),
          warnings: legWarnings,
        });
      }
      lastLeg = leg;
    }
    if (waters.length > 0) point.leg.waters = waters;
  }
}

/** A harbour, lock or bridge this close to an end names that end. */
export const ENDPOINT_POI_RADIUS_M = 250;

/**
 * A named water reached within this many metres of an end names it, so the
 * last bit of unnamed basin or connecting leg next to the quay does not hide
 * the canal or river the end is on.
 */
export const ENDPOINT_WATER_REACH_M = 500;

/**
 * Give the start and end of the itinerary a `name` for clients that have
 * none of their own: the nearest named point of interest (`poiName`, given
 * the end's position), else the named water the route starts or ends in.
 * An end that gets neither is left without a name.
 *
 * `connectors` are the metres of straight line from each end to the graph
 * (in no water at all): the water reach is counted from where they join it.
 */
export function nameEndpoints(
  itinerary: ItineraryPoint[],
  description: RouteDescriptionLeg[] | undefined,
  poiName: (latitude: number, longitude: number) => string | undefined,
  connectors: { start: number; end: number } = { start: 0, end: 0 },
): void {
  if (itinerary.length < 2) return;
  const start = itinerary[0];
  const end = itinerary[itinerary.length - 1];
  const total = end.distanceFromStart;
  const named = (description ?? []).filter((l) => l.name);
  const startWater = named.find(
    (l) => l.distanceFromStart <= connectors.start + ENDPOINT_WATER_REACH_M,
  )?.name;
  const endWater = [...named]
    .reverse()
    .find(
      (l) =>
        l.distanceFromStart + l.distance >=
        total - connectors.end - ENDPOINT_WATER_REACH_M,
    )?.name;
  for (const [point, water] of [
    [start, startWater],
    [end, endWater],
  ] as Array<[ItineraryPoint, string | undefined]>) {
    const poi = poiName(point.latitude, point.longitude);
    if (poi) {
      point.name = poi;
      point.nameSource = "poi";
    } else if (water) {
      point.name = water;
      point.nameSource = "water";
    }
  }
}
