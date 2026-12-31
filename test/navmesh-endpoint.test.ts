/**
 * A route that ends inside a navmesh region (an area of open water that was
 * checked for depth) must reach that point through the region. The
 * graph node nearest the point is no way in by itself: it can lie across
 * shallows the region was drawn around.
 *
 * The region is an L of 0.1 degree units: a left column (x 0-1, y 0-3) and a
 * bottom arm (x 0-3, y 0-1). Everything with x > 1 and y > 1 is the notch:
 * outside the region, unchecked water. Its inner corner is (1, 1).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import assert from 'node:assert';
import { afterEach, describe, it } from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { RoutingDatabase, RoutingEngine, type RouteResult } from 'routeiq-core';
import { createDirectoryDatabase } from '../dist-tsc/data-dir.js';
import { DEFAULT_CONFIG } from '../dist-tsc/types.js';
import { upgradeToPoiModel } from './poi-model-fixture.js';
import { testOptions } from './engine-helper.js';

type XY = [x: number, y: number];
const UNIT = 0.1; // degrees
const lat = (p: XY) => p[1] * UNIT;
const lon = (p: XY) => p[0] * UNIT;
const pt = (p: XY) => ({ latitude: lat(p), longitude: lon(p) });

/** Node id, routing-database-format-specification.md §2.7. */
const idOf = (p: XY) =>
  Math.round((lat(p) + 90) * 100000) * 36_000_000 + Math.round((lon(p) + 180) * 100000);

function metres(a: XY, b: XY): number {
  const rad = Math.PI / 180;
  const s =
    Math.sin(((lat(b) - lat(a)) * rad) / 2) ** 2 +
    Math.cos(lat(a) * rad) * Math.cos(lat(b) * rad) * Math.sin(((lon(b) - lon(a)) * rad) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(s));
}
const along = (...points: XY[]) =>
  points.slice(1).reduce((sum, p, i) => sum + metres(points[i], p), 0);

const CORNER: XY = [1, 1];
const RING: XY[] = [[0, 0], [1, 0], [3, 0], [3, 1], [2, 1], CORNER, [1, 2], [1, 3], [0, 3], [0, 2], [0, 1]];
const TRIANGLES = [
  [0, 1, 5], [0, 5, 10], // the corner square
  [1, 2, 4], [1, 4, 5], [2, 3, 4], // bottom arm
  [10, 5, 6], [10, 6, 9], [9, 6, 7], [9, 7, 8], // left column
];
const RIGHT_TIP: XY = [3, 1];
const TOP_TIP: XY = [1, 3];

const inRegion = (x: number, y: number) =>
  x > -1e-6 && y > -1e-6 && x < 3 + 1e-6 && y < 3 + 1e-6 && (x < 1 + 1e-6 || y < 1 + 1e-6);

interface Leg {
  path: XY[];
  depth?: number;
  /** Only the rows from the first node to the last, none back. */
  oneWay?: boolean;
}

describe('route ends inside a navmesh region', () => {
  let open: { db: RoutingDatabase; dir: string } | undefined;

  afterEach(async () => {
    await open?.db.close();
    if (open) fs.rmSync(open.dir, { recursive: true, force: true });
    open = undefined;
  });

  /** An engine over the region, with these boundary nodes and charted legs. */
  async function build(boundary: XY[], legs: Leg[], config = DEFAULT_CONFIG): Promise<RoutingEngine> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routeiq-navmesh-endpoint-'));
    const sdb = new DatabaseSync(path.join(dir, 'region.sqlite'));
    const run = (sql: string, params: SQLInputValue[] = []) => sdb.prepare(sql).run(...params);
    run(`CREATE TABLE metadata (id INTEGER PRIMARY KEY, country TEXT, name TEXT, description TEXT, last_update_date TEXT)`);
    run(`INSERT INTO metadata (country, name, last_update_date) VALUES ('TEST', 'L', '2026-01-01T00:00:00Z')`);
    run(`CREATE TABLE nodes (id INTEGER PRIMARY KEY, lat REAL, lon REAL, resolution REAL DEFAULT 0, node_depth REAL DEFAULT -1, region_id INTEGER)`);
    run(`CREATE TABLE edges (source INTEGER, target INTEGER, distance REAL, min_depth REAL, max_air_draft REAL,
      min_width REAL, cost_factor REAL, distance_to_land REAL, edge_type_id INTEGER, traffic_mode INTEGER, edge_kind_id INTEGER DEFAULT 0)`);
    run(`CREATE TABLE navmesh_regions (id INTEGER PRIMARY KEY, region_id INTEGER, boundary_geometry TEXT, vertices TEXT,
      triangles TEXT, triangle_adjacency TEXT, boundary_node_ids TEXT, depth_ceiling_m REAL)`);
    for (const p of [...boundary, ...legs.flatMap((l) => l.path)])
      run('INSERT OR IGNORE INTO nodes (id, lat, lon, region_id) VALUES (?, ?, ?, 1)', [idOf(p), lat(p), lon(p)]);
    for (const { path: nodes, depth = 10, oneWay } of legs)
      for (let i = 1; i < nodes.length; i++)
        for (const [a, b] of [[nodes[i - 1], nodes[i]], [nodes[i], nodes[i - 1]]].slice(0, oneWay ? 1 : 2))
          run('INSERT INTO edges VALUES (?, ?, ?, ?, -1, -1, 1, 9999, 0, 0, 0)', [idOf(a), idOf(b), metres(a, b), depth]);
    run('INSERT INTO navmesh_regions VALUES (1, 1, ?, ?, ?, NULL, ?, 5)', [
      JSON.stringify({ type: 'Polygon', coordinates: [[...RING, RING[0]].map((p) => [lon(p), lat(p)])] }),
      JSON.stringify(RING.map((p) => [lat(p), lon(p)])),
      JSON.stringify(TRIANGLES),
      JSON.stringify(boundary.map(idOf)),
    ]);
    upgradeToPoiModel(sdb);
    sdb.close();
    const db = createDirectoryDatabase(dir);
    open = { db, dir };
    await db.init();
    await db.loadGraph();
    return new RoutingEngine(db, testOptions(config, { draft: 1.5, beam: 4, airDraft: 10 }));
  }

  const codes = (r: RouteResult) => (r.warnings ?? []).map((w) => w.code as string);
  const gaps = (r: RouteResult) => codes(r).filter((c) => c.startsWith('COVERAGE_GAP'));

  /** Metres of the route that are on no charted leg and outside the region. */
  function uncheckedMetres(r: RouteResult, legs: Leg[]): number {
    const onLeg = (x: number, y: number) =>
      legs.some(({ path: n }) =>
        n.slice(1).some((b, i) => {
          const a = n[i];
          const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
          const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy)));
          return Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy) < 1e-3;
        }),
      );
    let sum = 0;
    for (const f of r.features) {
      const c = f.geometry.coordinates.map(([x, y]): XY => [x / UNIT, y / UNIT]);
      for (let i = 1; i < c.length; i++)
        for (let k = 0; k < 200; k++) {
          const t = (k + 0.5) / 200;
          const x = c[i - 1][0] + (c[i][0] - c[i - 1][0]) * t;
          const y = c[i - 1][1] + (c[i][1] - c[i - 1][1]) * t;
          if (!inRegion(x, y) && !onLeg(x, y)) sum += metres(c[i - 1], c[i]) / 200;
        }
    }
    return sum;
  }

  function assertRoute(r: RouteResult, legs: Leg[], expected: XY[]): void {
    assert.strictEqual(Math.round(uncheckedMetres(r, legs)), 0, 'the route leaves the region and the charted legs');
    assert.deepStrictEqual(gaps(r), []);
    const want = along(...expected);
    assert.ok(Math.abs(r.totalDistance! - want) < 20, `expected ${want.toFixed(0)} m, got ${r.totalDistance}`);
  }

  // A gate in the notch, with a leg to the tip of each arm.
  const GATE: XY = [1.5, 1.5];
  const GATE_LEGS: Leg[] = [{ path: [GATE, RIGHT_TIP] }, { path: [GATE, TOP_TIP] }];
  const DEST: XY = [1.6, 0.7]; // in the bottom arm, the gate is its nearest node

  it('enters through a boundary node, not straight from the nearest node outside', async () => {
    const engine = await build([RIGHT_TIP, TOP_TIP], GATE_LEGS);
    const r = await engine.calculateRoute({ start: pt(GATE), end: pt(DEST) });
    assertRoute(r, GATE_LEGS, [GATE, RIGHT_TIP, DEST]);
  });

  it('gives the same route the other way round', async () => {
    const engine = await build([RIGHT_TIP, TOP_TIP], GATE_LEGS);
    const r = await engine.calculateRoute({ start: pt(DEST), end: pt(GATE) });
    assertRoute(r, GATE_LEGS, [DEST, RIGHT_TIP, GATE]);
  });

  it('counts the water still to sail from a nearest node on the boundary', async () => {
    // INNER is nearest the destination in a straight line, but only across
    // the notch; through the region the other way in is shorter.
    const INNER: XY = [1, 2];
    const FAR: XY = [3, 0];
    const from: XY = [2.95, 2];
    const legs: Leg[] = [{ path: [from, INNER] }, { path: [from, FAR] }];
    const engine = await build([INNER, FAR], legs);
    const dest: XY = [1.8, 0.9];
    const r = await engine.calculateRoute({ start: pt(from), end: pt(dest) });
    assertRoute(r, legs, [from, FAR, dest]);
  });

  describe('a charted leg that ends inside the region', () => {
    const OUT: XY = [-0.5, 1.6];
    const INSIDE: XY = [0.9, 1.6];
    const legs: Leg[] = [{ path: [OUT, INSIDE] }, { path: [OUT, [-0.5, 3.4], TOP_TIP] }];

    it('leaves its last node through the region, round the corner', async () => {
      const engine = await build([RIGHT_TIP, TOP_TIP], legs);
      const dest: XY = [1.5, 0.95];
      const r = await engine.calculateRoute({ start: pt(OUT), end: pt(dest) });
      assertRoute(r, legs, [OUT, INSIDE, CORNER, dest]);
    });

    it('ends right beside that node without going round by the boundary', async () => {
      const engine = await build([RIGHT_TIP, TOP_TIP], legs);
      const dest: XY = [0.9, 1.59];
      const r = await engine.calculateRoute({ start: pt(OUT), end: pt(dest) });
      assertRoute(r, legs, [OUT, INSIDE, dest]);
    });

    it('ends exactly on that node without a zero-length segment', async () => {
      const engine = await build([RIGHT_TIP, TOP_TIP], legs);
      const r = await engine.calculateRoute({ start: pt(OUT), end: pt(INSIDE) });
      assertRoute(r, legs, [OUT, INSIDE]);
      assert.strictEqual(r.features.length, 1);
    });
  });

  for (const oneWay of [false, true])
    it(`does not sail past a destination beside a ${oneWay ? 'one-way' : 'two-way'} leg and back`, async () => {
      const legs: Leg[] = [{ path: [[-0.5, 1.5], [0.1, 1.5], [0.9, 1.5]], oneWay }];
      const engine = await build([RIGHT_TIP, TOP_TIP], legs);
      const dest: XY = [0.6, 1.5]; // nearest node is the leg's far end
      const r = await engine.calculateRoute({ start: pt([-0.5, 1.5]), end: pt(dest) });
      assertRoute(r, legs, [[-0.5, 1.5], dest]);
    });

  it('checks the draft against the depth of the region on the stretch into and out of it', async () => {
    const engine = await build([RIGHT_TIP, TOP_TIP], GATE_LEGS.map((l) => ({ ...l, depth: 50 })));
    for (const [start, end] of [[GATE, DEST], [DEST, GATE]]) {
      const ok = await engine.calculateRoute({ start: pt(start), end: pt(end) });
      assert.deepStrictEqual(codes(ok), []);
      const deep = await engine.calculateRoute({ start: pt(start), end: pt(end), draft: 20 });
      assert.ok(codes(deep).includes('ROUTE_CONSTRAINED'), `got ${codes(deep).join(', ') || 'no warnings'}`);
    }
  });

  it('counts the last stretch through the region in the cost', async () => {
    const engine = await build([RIGHT_TIP, TOP_TIP], GATE_LEGS);
    const there = await engine.calculateRoute({ start: pt(GATE), end: pt(DEST) });
    const back = await engine.calculateRoute({ start: pt(DEST), end: pt(GATE) });
    assert.ok(Math.abs(there.totalCost! - back.totalCost!) < 20, `${there.totalCost} there, ${back.totalCost} back`);
  });

  it('keeps to the region into and out of a via inside it', async () => {
    const engine = await build([RIGHT_TIP, TOP_TIP], GATE_LEGS);
    const r = await engine.calculateRoute({ start: pt(GATE), via: [pt(DEST)], end: pt(TOP_TIP) });
    assertRoute(r, GATE_LEGS, [GATE, RIGHT_TIP, DEST, CORNER, TOP_TIP]);
    assert.ok(!codes(r).includes('VIA_SKIPPED'));
  });

  it('searches again from the nearest start node when the deeper one only reaches the node outside', async () => {
    // The start's own node has a shallow leg to the region. 1 km away a deep
    // leg runs to the gate in the notch, which is joined to nothing else.
    const NEAR: XY = [3.5, 1.5];
    const DEEP: XY = [3.5, 1.6];
    const legs: Leg[] = [{ path: [NEAR, RIGHT_TIP], depth: 1 }, { path: [DEEP, GATE] }];
    const engine = await build([RIGHT_TIP, TOP_TIP], legs);
    const r = await engine.calculateRoute({ start: pt(NEAR), end: pt(DEST) });
    assertRoute(r, legs, [NEAR, RIGHT_TIP, DEST]);
    assert.ok(codes(r).includes('ROUTE_CONSTRAINED'), `no depth warning in ${codes(r)}`);
  });

  it('widens the search box when the way into the region leaves the first one', async () => {
    const away: XY = [6, 1.5]; // 0.3 degrees beyond the region
    const legs: Leg[] = [{ path: [GATE, away, RIGHT_TIP] }];
    const engine = await build([RIGHT_TIP, TOP_TIP], legs);
    const r = await engine.calculateRoute({ start: pt(GATE), end: pt(DEST) });
    assertRoute(r, legs, [GATE, away, RIGHT_TIP, DEST]);
  });

  it('does not call a leg disconnected when the whole graph has a way into the region', async () => {
    const away: XY = [6, 1.5];
    const legs: Leg[] = [{ path: [GATE, away, RIGHT_TIP] }];
    const config = { ...DEFAULT_CONFIG, routingBBoxMargin: 0.001, routingBBoxMaxExtent: 0.001 };
    const engine = await build([RIGHT_TIP, TOP_TIP], legs, config);
    const r = await engine.calculateRoute({ start: pt(GATE), via: [pt(DEST)], end: pt(RIGHT_TIP) });
    assertRoute(r, legs, [GATE, away, RIGHT_TIP, DEST, RIGHT_TIP]);
    assert.deepStrictEqual(codes(r).filter((c) => c.endsWith('LEG_DISCONNECTED')), []);
  });

  it('falls back to a line reported as a gap when the graph never meets the region', async () => {
    const legs: Leg[] = [{ path: [[2.5, 2.5], GATE] }];
    const engine = await build([RIGHT_TIP, TOP_TIP], legs);
    const r = await engine.calculateRoute({ start: pt([2.5, 2.5]), end: pt(DEST) });
    assert.deepStrictEqual(gaps(r), ['COVERAGE_GAP_END']);
    assert.ok(Math.abs(r.totalDistance! - along([2.5, 2.5], GATE, DEST)) < 20);
  });
});
