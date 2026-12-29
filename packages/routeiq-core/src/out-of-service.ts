/**
 * Bridges and locks a request reports as out of service
 * (`RoutingRequest.outOfService`) or as blocked
 * (`RoutingRequest.blockedStructures`). Nothing passes a blocked one: every
 * span, fixed ones too, and every chamber; what follows on spans that stay
 * passable is about the first list only.
 *
 * One object per request: nothing here is written to the database or shared
 * with another request. A lock part (chamber, or span over a lock head) of a
 * listed lock cannot be passed. A span of a listed bridge that is not a fixed
 * one does not open: it is passable only under a known closed height, by the
 * same comparison as a fixed bridge. A part is found on the graph by the
 * `edge_pois` links, and by distance on an edge no file knows. A part the
 * files link to no edge at all closes, of the edges they do know, only one
 * whose line runs past it (see `closeByDistance`), and a structure that
 * cannot be placed so is named in `unplaced`.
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
/** How far (m) an unlinked part reaches to close an edge when another part of
 *  its structure is linked. */
const BESIDE_LINKED_M = 15;
/** Edges this much (m) further from a part than the nearest one are as near. */
const AS_NEAR_M = 3;
/** An edge whose nearest point is this close (m) to one of its ends does not
 *  run past a part: it only ends near it. */
const END_OF_LINE_M = 1;
/** Parts closer together than this (m) give no line through a bridge. */
const MIN_BRIDGE_LINE_M = 8;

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
  /** Of a blocked structure, which no boat passes. */
  blocked?: true;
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
      crosses: (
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

/** Whether the lines a-b and c-d cross or touch. */
function meet(
  a: [number, number],
  b: [number, number],
  c: [number, number],
  d: [number, number],
): boolean {
  const side = (
    p: [number, number],
    q: [number, number],
    r: [number, number],
  ): number => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  // Lines in one line have no side; they must also overlap.
  const overlap = [0, 1].every(
    (i) =>
      Math.max(Math.min(a[i], b[i]), Math.min(c[i], d[i])) <=
      Math.min(Math.max(a[i], b[i]), Math.max(c[i], d[i])),
  );
  return (
    overlap &&
    side(a, b, c) * side(a, b, d) <= 0 &&
    side(c, d, a) * side(c, d, b) <= 0
  );
}

export class OutOfService {
  /** Listed ids that match no bridge or lock in the loaded data. */
  unknown: string[] = [];
  /** Listed structures with a part, one this boat cannot pass, that is on no
   *  edge: routes cannot be checked against these. */
  unplaced: string[] = [];
  /** Every affected part, passable or not, by POI id. */
  parts: ReadonlyMap<number, ClosedPart> = new Map();
  /** node -> neighbour -> the parts that edge cannot pass (both ways). */
  private blocked = new Map<number, Map<number, ClosedPart[]>>();
  private impassable: ClosedPart[] = [];
  private axes = new Map<string, ReturnType<AxisOf>>();
  private generation = -1;
  /** Both lists, each id once. */
  private readonly ids: readonly string[];
  private readonly blockedIds: ReadonlySet<string>;

  /**
   * @param outOfService - The ids listed as out of service.
   * @param blockedStructures - The ids listed as blocked; these win.
   * @param required - Air draft plus margin (m), as the edge checks use it.
   * @param near - How close (m) an unknown stretch must pass to a part.
   */
  constructor(
    private readonly db: RoutingDatabase,
    outOfService: readonly string[],
    blockedStructures: readonly string[],
    private readonly required: number,
    private readonly near: number,
    private readonly project: Projection,
    private readonly axisOf: AxisOf,
  ) {
    this.ids = [...new Set([...outOfService, ...blockedStructures])];
    this.blockedIds = new Set(blockedStructures);
  }

  /** Bring the parts and edges up to the graph as it is now. Cheap when
   *  nothing was loaded or edited since. */
  async refresh(): Promise<void> {
    const generation = this.db.graphGeneration;
    if (generation === this.generation) return;

    const listed = new Set(this.ids);
    const known = new Set<string>();
    const parts = new Map<number, ClosedPart>();
    const spans = new Map<string, PoiRow[]>();
    /** Per structure, its spans that are said to be fixed. */
    const fixed = new Map<string, number[]>();
    /** Per structure, all its parts, and those that are side spans of a
     *  lock. */
    const withParts = new Map<string, number[]>();
    const lockSides = new Set<number>();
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
      const all = withParts.get(structure);
      if (all) all.push(row.id);
      else withParts.set(structure, [row.id]);
      if (row.type_id === POI_TYPE_BRIDGE_SPAN) {
        const list = spans.get(structure);
        if (list) list.push(row);
        else spans.set(structure, [row]);
      }
      const lock =
        row.type_id === POI_TYPE_LOCK_CHAMBER ||
        whole?.type_id === POI_TYPE_LOCK;
      const properties = parsePoiJson(row.properties);
      const barred = this.blockedIds.has(structure);
      // Only a span said to be fixed works as before.
      if (!barred && !lock && properties.subtype === "fixed") {
        const ids = fixed.get(structure);
        if (ids) ids.push(row.id);
        else fixed.set(structure, [row.id]);
        continue;
      }
      if (
        lock &&
        row.type_id === POI_TYPE_BRIDGE_SPAN &&
        properties.subtype === "fixed"
      )
        lockSides.add(row.id);
      const closed = properties.closed_height;
      const closedHeight =
        !barred &&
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
        ...(barred ? { blocked: true as const } : {}),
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
    /** Impassable parts that are linked to an edge, or found near one. */
    const placed = new Set<number>();
    if (impassable.length > 0) {
      for (const link of await this.db.getPoiEdges(
        impassable.map((p) => p.poiId),
      )) {
        add(link.source, link.target, parts.get(link.poiId)!);
        placed.add(link.poiId);
      }
      const unlinked = new Set(
        impassable.map((p) => p.poiId).filter((id) => !placed.has(id)),
      );

      await this.closeByDistance(
        impassable,
        unlinked,
        withParts,
        lockSides,
        add,
        placed,
      );
      await this.closeUncheckedSpans(
        impassable.filter((p) => p.type === "bridge"),
        unlinked,
        fixed,
        add,
        placed,
      );
    }

    this.parts = parts;
    this.impassable = impassable;
    this.blocked = blocked;
    this.unknown = this.ids.filter((id) => !known.has(id));
    const lost = new Set(
      impassable.filter((p) => !placed.has(p.poiId)).map((p) => p.structure),
    );
    this.dropCheckedBridges(lost, spans, placed);
    this.unplaced = this.ids.filter(
      (id) => known.has(id) && (lost.has(id) || !withParts.has(id)),
    );
    this.generation = generation;
  }

  /**
   * The edges closed for want of a link.
   *
   * An edge no file knows (graph edits, navmesh shortcuts, a file without
   * links) is judged by distance, as crossing detection does. On an edge the
   * files do know their links decide, except for a part they link nowhere,
   * and that one closes only an edge that runs past it:
   * - with another part of its structure linked, within `BESIDE_LINKED_M`,
   *   and never an edge linked to some other structure;
   * - with none linked, the nearest such edge, and those as near.
   * So an edge linked to another part of the same structure goes through that
   * one. A fixed side span of a lock leaves another structure's edge.
   */
  private async closeByDistance(
    impassable: ClosedPart[],
    unlinked: ReadonlySet<number>,
    partsOf: ReadonlyMap<string, number[]>,
    lockSides: ReadonlySet<number>,
    add: (a: number, b: number, part: ClosedPart) => void,
    placed: Set<number>,
  ): Promise<void> {
    type Hit = { part: ClosedPart; line: Array<[number, number]> };
    const candidates = new Map<
      string,
      { pair: [number, number]; hits: Hit[] }
    >();
    this.db.forEachEdgeNear(impassable, this.near, (edge, line, index) => {
      const part = impassable[index];
      if (!line.some((b, i) => i > 0 && this.passes(part, line[i - 1], b)))
        return;
      const lo = Math.min(edge.source, edge.target);
      const hi = Math.max(edge.source, edge.target);
      const key = `${lo}:${hi}`;
      const found = candidates.get(key);
      if (!found)
        candidates.set(key, { pair: [lo, hi], hits: [{ part, line }] });
      else if (!found.hits.some((h) => h.part === part))
        found.hits.push({ part, line });
    });
    const list = [...candidates.values()];
    const answers = await this.db.getRoutePois(list.map((c) => c.pair));

    type Past = {
      pair: [number, number];
      metres: number;
      /** Whether its line runs past the part, and does not only end near it. */
      runs: boolean;
      /** The structures the edge is linked to, and those of them it is closed
       *  for by a link. */
      links: string[];
      shut: string[];
    };
    const impassableIds = new Set(impassable.map((p) => p.poiId));
    const past = new Map<ClosedPart, Past[]>();
    list.forEach((c, i) => {
      const links: string[] = [];
      const shut: string[] = [];
      for (const id of answers[i].poiIds) {
        const row = this.db.getPoiRow(id);
        if (!row) continue;
        const structure = this.structureOf(row);
        links.push(structure);
        if (impassableIds.has(id)) shut.push(structure);
      }
      for (const { part, line } of c.hits) {
        if (!answers[i].known) {
          add(c.pair[0], c.pair[1], part);
          placed.add(part.poiId);
          continue;
        }
        if (!unlinked.has(part.poiId)) continue;
        const { metres, past: runs } = this.runsPast(part, line);
        const found = past.get(part);
        const one = { pair: c.pair, metres, runs, links, shut };
        if (found) found.push(one);
        else past.set(part, [one]);
      }
    });

    // Whether the files link any part of the structure.
    const listed = [...new Set([...past.keys()].map((p) => p.structure))];
    const ids = listed.flatMap((s) => partsOf.get(s) ?? []);
    const linked = new Set(
      (ids.length > 0 ? await this.db.getPoiEdges(ids) : []).map(
        (l) => l.poiId,
      ),
    );
    for (const [part, edges] of past) {
      const partly = (partsOf.get(part.structure) ?? []).some((id) =>
        linked.has(id),
      );
      const reach = partly
        ? BESIDE_LINKED_M
        : Math.min(...edges.filter((e) => e.runs).map((e) => e.metres)) +
          AS_NEAR_M;
      // A part of a passage of its own is beside the edge that passes it; a
      // side span of a lock is one passage with whatever is closed near it.
      const beside = lockSides.has(part.poiId) ? this.near : BESIDE_LINKED_M;
      for (const { pair, metres, runs, links, shut } of edges) {
        // Closed already, by the link of another part.
        if (shut.includes(part.structure) && metres <= beside)
          placed.add(part.poiId);
        if (!runs || metres > reach) continue;
        if (links.length > 0 && (partly || lockSides.has(part.poiId))) continue;
        add(pair[0], pair[1], part);
        placed.add(part.poiId);
      }
    }
  }

  /**
   * How far (m) a line is from the part, and whether it runs past it or only
   * ends near it. It runs past when its nearest point is not an end of it, or
   * it crosses the line of the part's bridge.
   */
  private runsPast(
    part: ClosedPart,
    line: Array<[number, number]>,
  ): { metres: number; past: boolean } {
    let nearest = Infinity;
    let along = 0;
    let at = 0;
    const axis = part.type === "bridge" && this.axes.get(part.structure);
    let crosses = false;
    for (let i = 1; i < line.length; i++) {
      const a = line[i - 1];
      const b = line[i];
      const length = this.project(a[1], a[0], b, b).dist;
      const { dist, t } = this.project(part.lat, part.lon, a, b);
      if (dist < nearest) {
        nearest = dist;
        at = along + t * length;
      }
      along += length;
      if (axis && axis.crosses(a, b, [part.lon, part.lat])) crosses = true;
    }
    const interior = at > END_OF_LINE_M && at < along - END_OF_LINE_M;
    return { metres: nearest, past: interior || crosses };
  }

  private structureOf(row: PoiRow): string {
    return String(this.db.getPoiParent(row)?.id ?? row.id);
  }

  /**
   * A blocked bridge with a part on no edge is still checked in full when
   * another part is on one and no open edge crosses the line through its two
   * furthest parts.
   */
  private dropCheckedBridges(
    lost: Set<string>,
    spans: ReadonlyMap<string, PoiRow[]>,
    placed: ReadonlySet<number>,
  ): void {
    type Line = {
      structure: string;
      a: [number, number];
      b: [number, number];
      lat: number;
      lon: number;
      length: number;
    };
    const lines: Line[] = [];
    for (const structure of lost) {
      const rows = spans.get(structure);
      if (!this.blockedIds.has(structure) || !rows) continue;
      if (this.db.getPoiParent(rows[0])?.type_id !== POI_TYPE_BRIDGE) continue;
      if (!rows.some((r) => placed.has(r.id))) continue;
      let line: Line | undefined;
      for (const p of rows) {
        for (const q of rows) {
          const b: [number, number] = [q.lon, q.lat];
          const length = this.project(p.lat, p.lon, b, b).dist;
          if (length >= MIN_BRIDGE_LINE_M && length > (line?.length ?? 0))
            line = {
              structure,
              a: [p.lon, p.lat],
              b,
              lat: (p.lat + q.lat) / 2,
              lon: (p.lon + q.lon) / 2,
              length,
            };
        }
      }
      if (line) lines.push(line);
    }
    if (lines.length === 0) return;

    const open = new Set<string>();
    const reach = Math.max(...lines.map((l) => l.length));
    this.db.forEachEdgeNear(lines, reach, (edge, path, index) => {
      const { structure, a, b } = lines[index];
      if (
        !this.onEdge(edge.source, edge.target)?.some(
          (p) => p.structure === structure,
        ) &&
        path.some((d, i) => i > 0 && meet(a, b, path[i - 1], d))
      )
        open.add(structure);
    });
    for (const { structure } of lines)
      if (!open.has(structure)) lost.delete(structure);
  }

  /**
   * A bridge with an opening span this boat cannot pass: an edge the files put
   * through a fixed span of it, with no height limit, is no way through. Its
   * height is not known there, and it may as well be the opening.
   */
  private async closeUncheckedSpans(
    spans: ClosedPart[],
    unlinked: ReadonlySet<number>,
    fixed: ReadonlyMap<string, number[]>,
    add: (a: number, b: number, part: ClosedPart) => void,
    placed: Set<number>,
  ): Promise<void> {
    const ids = [...new Set(spans.map((p) => p.structure))].flatMap(
      (s) => fixed.get(s) ?? [],
    );
    if (ids.length === 0) return;
    const links = await this.db.getPoiEdges(ids);
    const answers = await this.db.getRoutePois(
      links.map((l) => [l.source, l.target]),
    );
    links.forEach((link, i) => {
      const { source, target } = link;
      const edges = [
        this.db.getEdgeSync(source, target),
        this.db.getEdgeSync(target, source),
      ].flatMap((e) => e ?? []);
      // 999 and a negative figure both say there is none.
      const limited = edges.some(
        (e) => e.max_air_draft >= 0 && e.max_air_draft < 999,
      );
      const node = this.db.getNodeSync(source);
      if (!node || edges.length === 0 || limited) return;
      const row = this.db.getPoiRow(link.poiId)!;
      const structure = String(this.db.getPoiParent(row)?.id ?? row.id);
      // Named after a span the files link nowhere, where there is one.
      const openings = spans.filter((p) => p.structure === structure);
      const astray = openings.filter((p) => unlinked.has(p.poiId));
      const throughAnother = answers[i].poiIds.some((id) => {
        const other = this.db.getPoiRow(id);
        if (!other || fixed.get(structure)?.includes(id)) return false;
        return (
          String(this.db.getPoiParent(other)?.id ?? other.id) === structure
        );
      });
      if (throughAnother) return;
      const away = (p: ClosedPart): number =>
        Math.hypot(p.lat - node.lat, p.lon - node.lon);
      const named = astray.length > 0 ? astray : openings;
      add(source, target, [...named].sort((a, b) => away(a) - away(b))[0]);
      for (const p of astray) placed.add(p.poiId);
    });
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

  /** Whether the structure is listed as blocked. */
  isBlocked(structure: string): boolean {
    return this.blockedIds.has(structure);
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
