/**
 * Bridges and locks a request reports as out of service
 * (`RoutingRequest.outOfService`).
 *
 * One object per request: nothing here is written to the database or shared
 * with another request. A lock part (chamber, or span over a lock head) of a
 * listed lock cannot be passed. A span of a listed bridge that is not a fixed
 * one does not open: it is passable only under a known closed height, by the
 * same comparison as a fixed bridge. A part is found on the graph as crossing
 * detection finds it: by the `edge_pois` links, and by distance on an edge no
 * file knows.
 */

import {
  parsePoiJson,
  POI_TYPE_BRIDGE,
  POI_TYPE_BRIDGE_SPAN,
  POI_TYPE_LOCK,
  POI_TYPE_LOCK_CHAMBER,
  type PoiRow,
  type RoutingDatabase,
} from "./database.js";

/** How far (m) a point may lie beside an edge to be taken as on it, when the
 *  nearest node is on the far side of a structure from the point. */
const BESIDE_EDGE_M = 100;

/** A part of a listed structure that does not work as charted. */
export interface ClosedPart {
  poiId: number;
  /** The whole's id, as `RouteCrossing.structure`. */
  structure: string;
  type: "bridge" | "lock";
  /** The whole's name, else the part's. */
  name: string;
  lat: number;
  lon: number;
  typeId: number;
  /** Closed clearance in metres, of a bridge span that has one. */
  closedHeight?: number;
  /** Whether this boat passes under it as it is. */
  passable: boolean;
}

/** The test whether the line a-b ([lon, lat]) passes a part's structure;
 *  undefined when its spans give none. */
export type AxisOf = (
  spans: ReadonlyArray<{ lat: number; lon: number; typeId: number }>,
  whole: PoiRow,
) =>
  | {
      meets: (
        a: [number, number],
        b: [number, number],
        at?: [number, number],
      ) => boolean;
    }
  | undefined;

/** Where the line a-b passes a point: distance and position along it. */
export type Projection = (
  lat: number,
  lon: number,
  a: [number, number],
  b: [number, number],
) => { dist: number; t: number };

export class OutOfService {
  /** Listed ids that match no bridge or lock in the loaded data. */
  unknown: string[] = [];
  /** Every affected part, passable or not, by POI id. */
  parts: ReadonlyMap<number, ClosedPart> = new Map();
  /** node -> neighbour -> the parts that edge cannot pass (both ways). */
  private blocked = new Map<number, Map<number, ClosedPart[]>>();
  private impassable: ClosedPart[] = [];
  private axes = new Map<string, ReturnType<AxisOf>>();
  private generation = -1;

  /**
   * @param ids - The listed structure ids, not empty.
   * @param required - Air draft plus margin (m), as the edge checks use it.
   * @param near - How close (m) an unknown stretch must pass to a part.
   */
  constructor(
    private readonly db: RoutingDatabase,
    private readonly ids: readonly string[],
    private readonly required: number,
    private readonly near: number,
    private readonly project: Projection,
    private readonly axisOf: AxisOf,
  ) {}

  /** Bring the parts and edges up to the graph as it is now. Cheap when
   *  nothing was loaded or edited since. */
  async refresh(): Promise<void> {
    const generation = this.db.graphGeneration;
    if (generation === this.generation) return;

    const listed = new Set(this.ids);
    const known = new Set<string>();
    const parts = new Map<number, ClosedPart>();
    const spans = new Map<string, PoiRow[]>();
    for (const row of this.db.getStructurePois()) {
      if (row.type_id === POI_TYPE_LOCK || row.type_id === POI_TYPE_BRIDGE) {
        if (listed.has(String(row.id))) known.add(String(row.id));
        continue;
      }
      const whole = this.db.getPoiParent(row);
      // As crossing detection names it: a part without a loaded whole is a
      // structure of its own.
      const structure = String(whole?.id ?? row.id);
      if (!listed.has(structure)) continue;
      known.add(structure);
      if (row.type_id === POI_TYPE_BRIDGE_SPAN) {
        const list = spans.get(structure);
        if (list) list.push(row);
        else spans.set(structure, [row]);
      }
      const lock =
        row.type_id === POI_TYPE_LOCK_CHAMBER ||
        whole?.type_id === POI_TYPE_LOCK;
      const properties = parsePoiJson(row.properties);
      // Only a span said to be fixed works as before.
      if (!lock && properties.subtype === "fixed") continue;
      const closed = properties.closed_height;
      const closedHeight =
        !lock &&
        typeof closed === "number" &&
        Number.isFinite(closed) &&
        closed > 0
          ? closed
          : undefined;
      parts.set(row.id, {
        poiId: row.id,
        structure,
        type: lock ? "lock" : "bridge",
        name: whole?.name || row.name || "",
        lat: row.lat,
        lon: row.lon,
        typeId: row.type_id,
        ...(closedHeight !== undefined ? { closedHeight } : {}),
        passable: closedHeight !== undefined && !(closedHeight < this.required),
      });
    }

    const impassable = [...parts.values()].filter((p) => !p.passable);
    const axes = new Map<string, ReturnType<AxisOf>>();
    for (const [structure, rows] of spans) {
      const whole = this.db.getPoiParent(rows[0]);
      if (!whole) continue;
      axes.set(
        structure,
        this.axisOf(
          rows.map((r) => ({ lat: r.lat, lon: r.lon, typeId: r.type_id })),
          whole,
        ),
      );
    }
    this.axes = axes;

    const blocked = new Map<number, Map<number, ClosedPart[]>>();
    const add = (a: number, b: number, part: ClosedPart): void => {
      for (const [from, to] of [
        [a, b],
        [b, a],
      ]) {
        let targets = blocked.get(from);
        if (!targets) blocked.set(from, (targets = new Map()));
        const list = targets.get(to);
        if (!list) targets.set(to, [part]);
        else if (!list.includes(part)) list.push(part);
      }
    };
    if (impassable.length > 0) {
      for (const link of await this.db.getPoiEdges(
        impassable.map((p) => p.poiId),
      ))
        add(link.source, link.target, parts.get(link.poiId)!);

      // Edges no file knows (graph edits, navmesh shortcuts, a file without
      // links): judged by distance, as crossing detection does.
      const candidates = new Map<
        string,
        { pair: [number, number]; parts: ClosedPart[] }
      >();
      this.db.forEachEdgeNear(impassable, this.near, (edge, line, index) => {
        const part = impassable[index];
        if (!line.some((b, i) => i > 0 && this.passes(part, line[i - 1], b)))
          return;
        const lo = Math.min(edge.source, edge.target);
        const hi = Math.max(edge.source, edge.target);
        const key = `${lo}:${hi}`;
        const found = candidates.get(key);
        if (found) found.parts.push(part);
        else candidates.set(key, { pair: [lo, hi], parts: [part] });
      });
      const list = [...candidates.values()];
      const answers = await this.db.getRoutePois(list.map((c) => c.pair));
      list.forEach((c, i) => {
        if (answers[i].known) return;
        for (const part of c.parts) add(c.pair[0], c.pair[1], part);
      });
    }

    this.parts = parts;
    this.impassable = impassable;
    this.blocked = blocked;
    this.unknown = this.ids.filter((id) => !known.has(id));
    this.generation = generation;
  }

  /** Whether the line a-b ([lon, lat]) passes the part. */
  private passes(
    part: ClosedPart,
    a: [number, number],
    b: [number, number],
  ): boolean {
    if (this.project(part.lat, part.lon, a, b).dist > this.near) return false;
    const axis = part.type === "bridge" && this.axes.get(part.structure);
    return !axis || axis.meets(a, b, [part.lon, part.lat]);
  }

  /** The parts the edge between two nodes cannot pass. */
  onEdge(from: number, to: number): readonly ClosedPart[] | undefined {
    return this.blocked.get(from)?.get(to);
  }

  /**
   * The impassable parts a line off the graph passes ([lon, lat] ends).
   *
   * @param openA - `a` is an end of the route: a structure behind it, seen
   *   from the line, is not passed. `openB` likewise for `b`.
   */
  onLine(
    a: [number, number],
    b: [number, number],
    openA = true,
    openB = true,
  ): ClosedPart[] {
    return this.impassable.filter((part) => {
      if (!this.passes(part, a, b)) return false;
      const { t } = this.project(part.lat, part.lon, a, b);
      return !((openA && t === 0) || (openB && t === 1));
    });
  }

  /**
   * The node to search from for a point whose nearest node is `node`. A point
   * lying along a blocked edge, beyond the structure as seen from that node,
   * belongs to the node at the other end: searching from the near node would
   * put the point on the far side of a structure it cannot pass.
   */
  sameSideNode(
    latitude: number,
    longitude: number,
    node: number,
    seen: Set<number> = new Set(),
  ): number {
    seen.add(node);
    const from = this.db.getNodeSync(node);
    if (!from) return node;
    for (const [other, parts] of this.blocked.get(node) ?? []) {
      const to = this.db.getNodeSync(other);
      if (!to || seen.has(other)) continue;
      const along = (lat: number, lon: number) =>
        this.db.projectOnEdge(from.lon, from.lat, to.lon, to.lat, lon, lat);
      const point = along(latitude, longitude);
      if (point.distance > BESIDE_EDGE_M) continue;
      if (parts.some((p) => point.fraction > along(p.lat, p.lon).fraction))
        return this.sameSideNode(latitude, longitude, other, seen);
    }
    return node;
  }
}
