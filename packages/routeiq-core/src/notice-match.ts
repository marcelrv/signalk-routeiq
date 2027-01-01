/**
 * When and where a charted notice applies, for the notices a database selects
 * to be shown on a route (`notices.show_on_route`, format spec §2.12).
 *
 * Where a route follows database edges, `edge_notices` says which notices it
 * meets. Through a free-routing area (navmesh region) and over a macro edge
 * there is no such link, so there the line sailed is compared with the
 * notice's own geometry: an area applies where the line crosses it, a point or
 * a line where the route passes within NOTICE_REACH_M.
 */

/** A point or line notice applies to a route that passes this close (spec §2.12). */
export const NOTICE_REACH_M = 30;

/** A straight piece of route: [lon, lat] of its two ends. */
export type NoticeLine = [[number, number], [number, number]];

/** A part of a line, as fractions (0 to 1) of its length. */
export type Span = [from: number, to: number];

/** The time columns of a notice, raw S-57 text; null or absent = open. */
export interface NoticeDates {
  valid_from?: string | null;
  valid_until?: string | null;
  period_start?: string | null;
  period_end?: string | null;
}

/** `value` when it is a date of the right form, else null (reads as open). */
function dateOf(value: string | null | undefined, form: RegExp): string | null {
  return typeof value === "string" && form.test(value) ? value : null;
}

/**
 * Whether a notice is active on a date.
 *
 * S-57 allows a validity date without day or month (`CCYY`, `CCYYMM`): it then
 * covers that whole year or month. A recurring period (`--MMDD` or `--MM`) whose
 * start is later in the year than its end runs over New Year. A date in any
 * other form is ignored: better a note too many than one left out.
 *
 * @param date the day asked about, `CCYYMMDD`
 */
export function noticeActive(n: NoticeDates, date: string): boolean {
  const full = /^\d{4}(\d{2}(\d{2})?)?$/;
  const from = dateOf(n.valid_from, full);
  const until = dateOf(n.valid_until, full);
  if (from && date.slice(0, from.length) < from) return false;
  if (until && date.slice(0, until.length) > until) return false;

  const recurring = /^--\d{2}(\d{2})?$/;
  const start = dateOf(n.period_start, recurring)?.slice(2);
  const end = dateOf(n.period_end, recurring)?.slice(2);
  if (!start || !end) return true;
  const day = date.slice(4);
  const afterStart = day.slice(0, start.length) >= start;
  const beforeEnd = day.slice(0, end.length) <= end;
  const wraps = start.padEnd(4, "0") > end.padEnd(4, "9");
  return wraps ? afterStart || beforeEnd : afterStart && beforeEnd;
}

/** [west, south, east, north] */
export type Box = [number, number, number, number];

type Position = number[];

/** A GeoJSON geometry taken apart into what the matching needs. */
export interface NoticeShape {
  polygons: Position[][][];
  lines: Position[][];
  points: Position[];
  box: Box;
}

/** Read a notice's GeoJSON. Null when there is nothing in it to match. */
export function parseNoticeShape(geojson: unknown): NoticeShape | null {
  if (typeof geojson !== "string") return null;
  const shape: NoticeShape = {
    polygons: [],
    lines: [],
    points: [],
    box: [Infinity, Infinity, -Infinity, -Infinity],
  };
  const see = (p: Position) => {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1]))
      throw new Error("not a position");
    shape.box[0] = Math.min(shape.box[0], p[0]);
    shape.box[1] = Math.min(shape.box[1], p[1]);
    shape.box[2] = Math.max(shape.box[2], p[0]);
    shape.box[3] = Math.max(shape.box[3], p[1]);
  };
  const polygon = (rings: Position[][]) => {
    if (rings.length === 0) return;
    rings.forEach((r) => r.forEach(see));
    shape.polygons.push(rings);
  };
  const line = (l: Position[]) => {
    l.forEach(see);
    shape.lines.push(l);
  };
  const point = (p: Position) => {
    see(p);
    shape.points.push(p);
  };
  const read = (g: any): void => {
    if (g.type === "Polygon") polygon(g.coordinates);
    else if (g.type === "MultiPolygon") g.coordinates.forEach(polygon);
    else if (g.type === "LineString") line(g.coordinates);
    else if (g.type === "MultiLineString") g.coordinates.forEach(line);
    else if (g.type === "Point") point(g.coordinates);
    else if (g.type === "MultiPoint") g.coordinates.forEach(point);
    else if (g.type === "GeometryCollection") g.geometries.forEach(read);
  };
  try {
    read(JSON.parse(geojson));
  } catch {
    return null; // one unreadable notice must not cost the others
  }
  return shape.box[0] <= shape.box[2] ? shape : null;
}

const M_PER_DEG_LAT = 111320;

/** Two spans closer than this (as a fraction) are one. */
const SPAN_EPS = 1e-9;

/** Sort spans and join the ones that overlap or touch. */
export function mergeSpans(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && from <= last[1] + SPAN_EPS) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

/** Even-odd over all rings, so a point in a hole is outside. */
function insidePolygon(x: number, y: number, rings: Position[][]): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)
        inside = !inside;
    }
  }
  return inside;
}

/** The parts of a line inside a polygon. */
function polygonSpans([a, b]: NoticeLine, rings: Position[][]): Span[] {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const cuts = [0, 1];
  for (const ring of rings) {
    for (let i = 1; i < ring.length; i++) {
      const [px, py] = ring[i - 1];
      const ex = ring[i][0] - px;
      const ey = ring[i][1] - py;
      const det = dx * ey - dy * ex;
      if (det === 0) continue; // parallel: the edges next to it give the cuts
      const t = ((px - a[0]) * ey - (py - a[1]) * ex) / det;
      const u = ((px - a[0]) * dy - (py - a[1]) * dx) / det;
      // A little beyond the edge's ends too, so a line exactly through a
      // corner is never missed by rounding; a cut too many does no harm.
      if (t > 0 && t < 1 && u >= -1e-6 && u <= 1 + 1e-6) cuts.push(t);
    }
  }
  cuts.sort((p, q) => p - q);
  const out: Span[] = [];
  for (let i = 1; i < cuts.length; i++) {
    if (cuts[i] - cuts[i - 1] <= SPAN_EPS) continue;
    const mid = (cuts[i] + cuts[i - 1]) / 2;
    if (insidePolygon(a[0] + mid * dx, a[1] + mid * dy, rings))
      out.push([cuts[i - 1], cuts[i]]);
  }
  return out;
}

/** The part of a line within `reach` metres of the piece p-q (p = q: a point). */
function nearSpan(
  [a, b]: NoticeLine,
  p: Position,
  q: Position,
  reach: number,
): Span | null {
  // Metres on a flat plane with p as the origin: only what lies close matters.
  const kx = M_PER_DEG_LAT * Math.cos((p[1] * Math.PI) / 180);
  const ax = (a[0] - p[0]) * kx;
  const ay = (a[1] - p[1]) * M_PER_DEG_LAT;
  const dx = (b[0] - a[0]) * kx;
  const dy = (b[1] - a[1]) * M_PER_DEG_LAT;
  const qx = (q[0] - p[0]) * kx;
  const qy = (q[1] - p[1]) * M_PER_DEG_LAT;
  // All points within reach of p-q form a convex shape (two discs and the
  // strip between them), so the line is inside it along one unbroken part.
  let from = Infinity;
  let to = -Infinity;
  const take = (t0: number, t1: number) => {
    t0 = Math.max(0, t0);
    t1 = Math.min(1, t1);
    if (t0 > t1) return;
    from = Math.min(from, t0);
    to = Math.max(to, t1);
  };
  const dd = dx * dx + dy * dy;
  const disc = (cx: number, cy: number) => {
    const fx = ax - cx;
    const fy = ay - cy;
    const c = fx * fx + fy * fy - reach * reach;
    if (dd === 0) {
      if (c <= 0) take(0, 1);
      return;
    }
    const half = fx * dx + fy * dy;
    const root = half * half - dd * c;
    if (root < 0) return;
    const r = Math.sqrt(root);
    take((-half - r) / dd, (-half + r) / dd);
  };
  disc(0, 0);
  const len = Math.hypot(qx, qy);
  if (len > 0) {
    disc(qx, qy);
    // The strip: along p-q between 0 and its length, across it within reach.
    const ux = qx / len;
    const uy = qy / len;
    let t0 = 0;
    let t1 = 1;
    const within = (start: number, change: number, lo: number, hi: number) => {
      if (change === 0) {
        if (start < lo || start > hi) t1 = -1;
        return;
      }
      const s = (lo - start) / change;
      const e = (hi - start) / change;
      t0 = Math.max(t0, Math.min(s, e));
      t1 = Math.min(t1, Math.max(s, e));
    };
    within(ax * ux + ay * uy, dx * ux + dy * uy, 0, len);
    within(ay * ux - ax * uy, dy * ux - dx * uy, -reach, reach);
    take(t0, t1);
  }
  return from <= to ? [from, to] : null;
}

/** The parts of a straight line where a notice applies; empty when nowhere. */
export function noticeSpans(line: NoticeLine, shape: NoticeShape): Span[] {
  const [a, b] = line;
  const padLat = NOTICE_REACH_M / M_PER_DEG_LAT;
  const padLon =
    padLat /
    Math.max(
      0.01,
      Math.cos((Math.max(Math.abs(a[1]), Math.abs(b[1])) * Math.PI) / 180),
    );
  const [w, s, e, n] = shape.box;
  if (
    Math.max(a[0], b[0]) < w - padLon ||
    Math.min(a[0], b[0]) > e + padLon ||
    Math.max(a[1], b[1]) < s - padLat ||
    Math.min(a[1], b[1]) > n + padLat
  )
    return [];
  const spans: Span[] = [];
  for (const rings of shape.polygons) spans.push(...polygonSpans(line, rings));
  const near = (p: Position, q: Position) => {
    const span = nearSpan(line, p, q, NOTICE_REACH_M);
    if (span) spans.push(span);
  };
  for (const p of shape.points) near(p, p);
  for (const l of shape.lines) {
    if (l.length === 1) near(l[0], l[0]);
    for (let i = 1; i < l.length; i++) near(l[i - 1], l[i]);
  }
  return mergeSpans(spans);
}
