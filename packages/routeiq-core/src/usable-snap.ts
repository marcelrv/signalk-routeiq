/**
 * Snapping a point marked `snap: "usable"` to water this boat can use.
 *
 * A start, end or via snaps to the nearest graph node whether or not the boat
 * can get anywhere from it (a town canal closed in by low bridges). When a
 * route with a marked point comes out violating or not at all, this labels the
 * connected parts of the network the boat can use and picks, for every marked
 * point, the nearest water of a part that reaches all the points. Choosing
 * only: the search and the connectors stay in routing.ts.
 */

import {
  isSailableEdge,
  type EdgeRow,
  type RoutingDatabase,
} from "./database.js";

/** Edges are found by their nodes: searched this far (m) past the snap radius,
 *  so a long edge whose nodes lie outside it is still seen. */
const NODE_SLACK_M = 1000;

/** Nodes labeled between two stop checks (and yields to the event loop). */
const CHECK_EVERY = 4096;

/** What the boat needs of an edge, margins included (meters). */
export interface UsableLimits {
  depth: number;
  width: number;
  airDraft: number;
  /** An edge that is closed for this request. */
  closed?: (source: number, target: number) => boolean;
}

/**
 * Whether the boat can use an edge: sailable, and deep, wide and high enough by
 * the rules of the violation audit. Unknown values pass; charted depth, no tide.
 */
export function isUsableEdge(edge: EdgeRow, need: UsableLimits): boolean {
  if (!isSailableEdge(edge)) return false;
  const depthKnown = edge.min_depth_known ?? edge.min_depth >= 0;
  if (depthKnown && edge.min_depth < need.depth) return false;
  if (edge.max_air_draft >= 0 && edge.max_air_draft < need.airDraft)
    return false;
  return !(edge.min_width >= 0 && edge.min_width < need.width);
}

/** The connected part of the usable network a node lies in; undefined when no
 *  usable edge touches it. */
export type ComponentOf = (node: number) => number | undefined;

/**
 * Label the connected parts of the usable network, edges taken as undirected,
 * over everything loaded.
 *
 * @param check - Called regularly; throws when the request has to stop.
 */
export async function labelUsableComponents(
  db: RoutingDatabase,
  need: UsableLimits,
  check: () => void,
): Promise<ComponentOf> {
  const parent = new Map<number, number>();
  const root = (node: number): number => {
    let at = node;
    for (;;) {
      const up = parent.get(at)!;
      if (up === at) return at;
      // Path halving.
      const over = parent.get(up)!;
      parent.set(at, over);
      at = over;
    }
  };
  let seen = 0;
  for (const id of db.getNodeMap().keys()) {
    if (++seen % CHECK_EVERY === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      check();
    }
    for (const edge of await db.getOutgoingEdges(id)) {
      if (!isUsableEdge(edge, need) || need.closed?.(id, edge.target)) continue;
      if (!parent.has(id)) parent.set(id, id);
      if (!parent.has(edge.target)) parent.set(edge.target, edge.target);
      const a = root(id);
      const b = root(edge.target);
      if (a !== b) parent.set(a, b);
    }
  }
  check();
  return (node) => (parent.has(node) ? root(node) : undefined);
}

/** One point of a request, as the choice sees it. */
export interface SnapPoint {
  latitude: number;
  longitude: number;
  /** Marked `snap: "usable"`, and neither inside a navmesh region nor next
   *  to a manual leg. */
  movable: boolean;
  /** The node(s) the point snaps to without moving: one for a point on the
   *  graph, the boundary nodes for one in a navmesh region. */
  nodes: number[];
}

interface NearEdge {
  edge: EdgeRow;
  source: number;
  /** Projected distance (m), along the edge's polyline where it has one. */
  distance: number;
}

/**
 * The edges around a point, nearest first: those leaving a node in the area,
 * and those coming into one from outside it (a one-way edge is listed under its
 * source only).
 */
async function edgesAround(
  db: RoutingDatabase,
  point: { latitude: number; longitude: number },
  radiusM: number,
  check: () => void,
): Promise<NearEdge[]> {
  const { latitude, longitude } = point;
  const reachM = radiusM + NODE_SLACK_M;
  const out: NearEdge[] = [];
  const nodes = await db.getNodesInRadius(latitude, longitude, reachM);
  const inside = new Set(nodes.map((node) => node.id));
  const add = (source: number, edge: EdgeRow): void => {
    const from = db.getNodeSync(source);
    const target = db.getNodeSync(edge.target);
    if (!from || !target) return;
    const line: Array<[number, number]> = [
      [from.lat, from.lon],
      ...(edge.path_points ?? []),
      [target.lat, target.lon],
    ];
    let distance = Infinity;
    for (let i = 1; i < line.length; i++) {
      distance = Math.min(
        distance,
        db.projectOnEdge(
          line[i - 1][1],
          line[i - 1][0],
          line[i][1],
          line[i][0],
          longitude,
          latitude,
        ).distance,
      );
    }
    out.push({ edge, source, distance });
  };

  let seen = 0;
  for (const node of nodes) {
    if (++seen % CHECK_EVERY === 0) check();
    for (const edge of await db.getOutgoingEdges(node.id)) add(node.id, edge);
  }

  // The box getNodesInRadius cuts its circle from.
  const dLat = reachM / 111320;
  const dLon = dLat / Math.cos((latitude * Math.PI) / 180);
  const near = await db.getEdgesInBBox(
    latitude - dLat,
    longitude - dLon,
    latitude + dLat,
    longitude + dLon,
    Infinity,
  );
  const outside = new Set<number>();
  for (const { source, target } of near) {
    if (inside.has(target) && !inside.has(source)) outside.add(source);
  }
  for (const source of outside) {
    if (++seen % CHECK_EVERY === 0) check();
    for (const edge of await db.getOutgoingEdges(source)) {
      if (inside.has(edge.target)) add(source, edge);
    }
  }
  return out.sort((a, b) => a.distance - b.distance);
}

/** The node to search from or to for one point. */
export interface SnapChoice {
  node: number;
  /** The node is not the one the point snaps to today: the line from the point
   *  to it runs over land. */
  moved: boolean;
}

/** Great-circle distance in meters. */
function metresBetween(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.latitude - a.latitude) * rad) / 2) ** 2 +
    Math.cos(a.latitude * rad) *
      Math.cos(b.latitude * rad) *
      Math.sin(((b.longitude - a.longitude) * rad) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(Math.min(1, h)));
}

/**
 * Pick one part of the usable network for all points, and the node of each.
 *
 * Only a movable point moves: to the nearest usable edge of the part within
 * `radiusM`, entered at its nearer end. The others keep the node they snap to
 * today.
 *
 * @param legs - The searched legs, as pairs of indices into points. On a leg
 *   with a moved end, the two lines from the points to the water together have
 *   to be shorter than the straight line between the points. The share of the
 *   finished route over land is judged later, on the route itself.
 * @returns One entry per point (undefined for a point in a navmesh region,
 *   which keeps its own seeding), or null to leave the request as it is: no
 *   point may move, all already sit in one part, no part reaches them all, or
 *   a leg would be shorter over land.
 */
export async function chooseUsableNodes(
  db: RoutingDatabase,
  points: SnapPoint[],
  legs: Array<[number, number]>,
  radiusM: number,
  need: UsableLimits,
  components: () => Promise<ComponentOf>,
  check: () => void,
): Promise<Array<SnapChoice | undefined> | null> {
  if (!points.some((point) => point.movable)) return null;

  // Per point: the edges around it, if it may move, and how far it lies from
  // the nearest edge, or from its node when no edge is found around it. A
  // navmesh point is on the water.
  const around: Array<NearEdge[] | null> = [];
  const offEdge: number[] = [];
  for (const point of points) {
    check();
    const edges =
      point.nodes.length === 1
        ? await edgesAround(db, point, radiusM, check)
        : [];
    let off = 0;
    if (edges.length) off = edges[0].distance;
    else if (point.nodes.length === 1) {
      const node = db.getNodeSync(point.nodes[0])!;
      off = metresBetween(point, { latitude: node.lat, longitude: node.lon });
    }
    offEdge.push(off);
    around.push(point.movable ? edges : null);
  }

  const componentOf = await components();
  const today = points.map((point) => {
    const found = new Set<number>();
    for (const node of point.nodes) {
      const c = componentOf(node);
      if (c !== undefined) found.add(c);
    }
    return found;
  });
  if ([...today[0]].some((c) => today.every((set) => set.has(c)))) return null;

  // Per movable point: its nearest usable edge in each part within reach.
  const reach = points.map((point, i) => {
    const edges = around[i];
    if (!edges) return null;
    const best = new Map<number, { node: number; distance: number }>();
    for (const { edge, source, distance } of edges) {
      if (distance > radiusM) break;
      if (!isUsableEdge(edge, need) || need.closed?.(source, edge.target))
        continue;
      const c = componentOf(source);
      if (c === undefined || best.has(c)) continue;
      const toEnd = (id: number): number => {
        const n = db.getNodeSync(id)!;
        return db.projectOnEdge(
          n.lon,
          n.lat,
          n.lon,
          n.lat,
          point.longitude,
          point.latitude,
        ).distance;
      };
      const toSource = toEnd(source);
      const toTarget = toEnd(edge.target);
      const node = toSource <= toTarget ? source : edge.target;
      // The point moves to an end of the edge, so that end must be in reach
      // too, unless it is the point's own node: then nothing moves.
      if (node !== point.nodes[0] && Math.min(toSource, toTarget) > radiusM)
        continue;
      best.set(c, { node, distance });
    }
    return best;
  });

  let chosen: number | undefined;
  let chosenSum = Infinity;
  const first = reach.find((r) => r !== null)!;
  for (const c of first.keys()) {
    let sum = 0;
    const reachesAll = reach.every((r, i) => {
      if (!r) return today[i].has(c);
      const candidate = r.get(c);
      if (candidate) sum += candidate.distance;
      return !!candidate;
    });
    if (reachesAll && sum < chosenSum) {
      chosen = c;
      chosenSum = sum;
    }
  }
  if (chosen === undefined) return null;

  const choices = points.map((point, i): SnapChoice | undefined => {
    const candidate = reach[i]?.get(chosen!);
    if (candidate) {
      return {
        node: candidate.node,
        moved: candidate.node !== point.nodes[0],
      };
    }
    // A navmesh point has many nodes and is seeded by the search itself.
    return point.nodes.length === 1
      ? { node: point.nodes[0], moved: false }
      : undefined;
  });

  // The length of the line from a point to the water it will use.
  const offWater = (i: number): number => {
    const choice = choices[i];
    if (!choice?.moved) return offEdge[i];
    const node = db.getNodeSync(choice.node)!;
    return metresBetween(points[i], {
      latitude: node.lat,
      longitude: node.lon,
    });
  };
  const overLand = legs.some(
    ([a, b]) =>
      (choices[a]?.moved || choices[b]?.moved) &&
      offWater(a) + offWater(b) >= metresBetween(points[a], points[b]),
  );
  return overLand ? null : choices;
}
