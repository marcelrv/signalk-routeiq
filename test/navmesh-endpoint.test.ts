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
import { after, afterEach, before, describe, it } from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { RoutingDatabase, RoutingEngine, type RouteResult } from 'routeiq-core';
import { createDirectoryDatabase } from '../dist-tsc/data-dir.js';
import { DEFAULT_CONFIG } from '../dist-tsc/types.js';
import { upgradeToPoiModel } from './poi-model-fixture.js';
import { testOptions } from './engine-helper.js';

type XY = [x: number, y: number];
let UNIT = 0.1; // degrees; the far-from-any-node tests use a wider one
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

/** A further region beside the L: a rectangle attached at these nodes. With
 *  `split`, its mesh covers only the outer thirds, which do not touch. */
interface Rect {
  min: XY;
  max: XY;
  boundary: XY[];
  split?: boolean;
}

/** A charted notice. `on`: also linked to the edges of these legs' nodes. */
interface Note {
  text: string;
  geometry: object;
  show?: number;
  on?: XY[];
  severity?: number;
  /** The severity of its links; 'no column' for a file without one. */
  linkSeverity?: number | null | 'no column';
  from?: string;
  until?: string;
}

interface Leg {
  path: XY[];
  depth?: number;
  /** Only the rows from the first node to the last, none back. */
  oneWay?: boolean;
  crossesLand?: boolean;
}

describe('route ends inside a navmesh region', () => {
  let open: { db: RoutingDatabase; dir: string } | undefined;

  afterEach(async () => {
    await open?.db.close();
    if (open) fs.rmSync(open.dir, { recursive: true, force: true });
    open = undefined;
  });

  /** An engine over the region, with these boundary nodes and charted legs. */
  async function build(boundary: XY[], legs: Leg[], config = DEFAULT_CONFIG, rects: Rect[] = [], unknown: XY[] = [], notes: Note[] = []): Promise<RoutingEngine> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routeiq-navmesh-endpoint-'));
    const sdb = new DatabaseSync(path.join(dir, 'region.sqlite'));
    const run = (sql: string, params: SQLInputValue[] = []) => sdb.prepare(sql).run(...params);
    run(`CREATE TABLE metadata (id INTEGER PRIMARY KEY, country TEXT, name TEXT, description TEXT, last_update_date TEXT)`);
    run(`INSERT INTO metadata (country, name, last_update_date) VALUES ('TEST', 'L', '2026-01-01T00:00:00Z')`);
    run(`CREATE TABLE nodes (id INTEGER PRIMARY KEY, lat REAL, lon REAL, resolution REAL DEFAULT 0, node_depth REAL DEFAULT -1, region_id INTEGER)`);
    run(`CREATE TABLE edges (source INTEGER, target INTEGER, distance REAL, min_depth REAL, max_air_draft REAL,
      min_width REAL, cost_factor REAL, distance_to_land REAL, edge_type_id INTEGER, traffic_mode INTEGER, edge_kind_id INTEGER DEFAULT 0,
      crosses_land INTEGER DEFAULT 0)`);
    run(`CREATE TABLE navmesh_regions (id INTEGER PRIMARY KEY, region_id INTEGER, boundary_geometry TEXT, vertices TEXT,
      triangles TEXT, triangle_adjacency TEXT, boundary_node_ids TEXT, depth_ceiling_m REAL)`);
    for (const p of [...boundary, ...legs.flatMap((l) => l.path), ...rects.flatMap((r) => r.boundary)])
      run('INSERT OR IGNORE INTO nodes (id, lat, lon, region_id) VALUES (?, ?, ?, 1)', [idOf(p), lat(p), lon(p)]);
    for (const { path: nodes, depth = 10, oneWay, crossesLand } of legs)
      for (let i = 1; i < nodes.length; i++)
        for (const [a, b] of [[nodes[i - 1], nodes[i]], [nodes[i], nodes[i - 1]]].slice(0, oneWay ? 1 : 2))
          run('INSERT INTO edges VALUES (?, ?, ?, ?, -1, -1, 1, 9999, 0, 0, 0, ?)', [idOf(a), idOf(b), metres(a, b), depth, crossesLand ? 1 : 0]);
    run('INSERT INTO navmesh_regions VALUES (1, 1, ?, ?, ?, NULL, ?, 5)', [
      JSON.stringify({ type: 'Polygon', coordinates: [[...RING, RING[0]].map((p) => [lon(p), lat(p)])] }),
      JSON.stringify(RING.map((p) => [lat(p), lon(p)])),
      JSON.stringify(TRIANGLES),
      JSON.stringify([...unknown, ...boundary].map(idOf)),
    ]);
    rects.forEach(({ min, max, boundary: attached, split }, i) => {
      const [w, e] = [min[0] + (max[0] - min[0]) / 3, max[0] - (max[0] - min[0]) / 3];
      const ring: XY[] = split
        ? [min, [w, min[1]], [e, min[1]], [max[0], min[1]], max, [e, max[1]], [w, max[1]], [min[0], max[1]]]
        : [min, [max[0], min[1]], max, [min[0], max[1]]];
      const mesh = split
        ? [[0, 1, 6], [0, 6, 7], [2, 3, 4], [2, 4, 5]]
        : [[0, 1, 2], [0, 2, 3]];
      run('INSERT INTO navmesh_regions VALUES (?, 1, ?, ?, ?, NULL, ?, 5)', [
        i + 2,
        JSON.stringify({ type: 'Polygon', coordinates: [[...ring, ring[0]].map((p) => [lon(p), lat(p)])] }),
        JSON.stringify(ring.map((p) => [lat(p), lon(p)])),
        JSON.stringify(mesh),
        JSON.stringify(attached.map(idOf)),
      ]);
    });
    if (notes.length > 0) {
      run(`CREATE TABLE notices (id INTEGER PRIMARY KEY, source_class TEXT, severity INTEGER, name TEXT, text TEXT,
        valid_from TEXT, valid_until TEXT, geometry TEXT, show_on_route INTEGER)`);
      run('CREATE TABLE edge_notices (source INTEGER, target INTEGER, notice_id INTEGER, severity INTEGER, reason TEXT)');
      notes.forEach((n, i) => {
        run(`INSERT INTO notices VALUES (?, 'CTNARE', ?, NULL, ?, ?, ?, ?, ?)`, [
          i + 1, n.severity ?? 1, n.text, n.from ?? null, n.until ?? null, JSON.stringify(n.geometry), n.show ?? 1,
        ]);
        const on = n.on ?? [];
        for (let k = 1; k < on.length; k++)
          for (const [a, b] of [[on[k - 1], on[k]], [on[k], on[k - 1]]])
            run('INSERT INTO edge_notices VALUES (?, ?, ?, ?, NULL)', [
              idOf(a), idOf(b), i + 1, typeof n.linkSeverity === 'string' ? 1 : n.linkSeverity === undefined ? (n.severity ?? 1) : n.linkSeverity,
            ]);
      });
      if (notes.some((n) => n.linkSeverity === 'no column')) run('ALTER TABLE edge_notices DROP COLUMN severity');
    }
    upgradeToPoiModel(sdb);
    sdb.close();
    const db = createDirectoryDatabase(dir);
    open = { db, dir };
    await db.init();
    await db.loadGraph();
    return new RoutingEngine(db, testOptions(config, { draft: 1.5, beam: 4, airDraft: 10 }));
  }

  const inRect = ({ min, max }: Rect, x: number, y: number) =>
    x > min[0] - 1e-6 && y > min[1] - 1e-6 && x < max[0] + 1e-6 && y < max[1] + 1e-6;

  const codes = (r: RouteResult) => (r.warnings ?? []).map((w) => w.code as string);
  const gaps = (r: RouteResult) => codes(r).filter((c) => c.startsWith('COVERAGE_GAP'));

  /** Metres of the route that are on no charted leg and outside the region. */
  function uncheckedMetres(r: RouteResult, legs: Leg[], more: Rect[] = []): number {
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
          if (!inRegion(x, y) && !more.some((r) => inRect(r, x, y)) && !onLeg(x, y)) sum += metres(c[i - 1], c[i]) / 200;
        }
    }
    return sum;
  }

  function assertRoute(r: RouteResult, legs: Leg[], expected: XY[], more: Rect[] = []): void {
    assert.strictEqual(Math.round(uncheckedMetres(r, legs, more)), 0, 'the route leaves the region and the charted legs');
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

  describe('a via between two points of the region', () => {
    const WEST: XY = [0.5, 0.5];
    const MID: XY = [1.2, 0.5];
    const EAST: XY = [1.8, 0.5];
    const NORTH: XY = [0.5, 2];

    it('stays in the region, as the route without the via', async () => {
      const engine = await build([RIGHT_TIP, TOP_TIP], GATE_LEGS);
      const plain = await engine.calculateRoute({ start: pt(WEST), end: pt(EAST) });
      const r = await engine.calculateRoute({ start: pt(WEST), via: [pt(MID)], end: pt(EAST) });
      assertRoute(r, [], [WEST, MID, EAST]);
      assert.ok(Math.abs(r.totalDistance! - plain.totalDistance!) < 20);
      assert.deepStrictEqual(codes(r), codes(plain));
    });

    it('does so for every via, round a corner, over a via on the start, and back', async () => {
      const engine = await build([RIGHT_TIP, TOP_TIP], GATE_LEGS);
      const r = await engine.calculateRoute({
        start: pt(EAST),
        via: [pt(EAST), pt(MID), pt(NORTH), pt(WEST)],
        end: pt(EAST),
      });
      assertRoute(r, [], [EAST, MID, CORNER, NORTH, WEST, EAST]);
      assert.ok(!codes(r).includes('VIA_SKIPPED'));
    });

    it('leaves by the search on the leg that leaves', async () => {
      const engine = await build([RIGHT_TIP, TOP_TIP], GATE_LEGS);
      const r = await engine.calculateRoute({ start: pt(WEST), via: [pt(EAST)], end: pt(GATE) });
      assertRoute(r, GATE_LEGS, [WEST, EAST, RIGHT_TIP, GATE]);
    });

    it('goes on from a manual leg', async () => {
      const engine = await build([RIGHT_TIP, TOP_TIP], GATE_LEGS);
      const r = await engine.calculateRoute({
        start: pt(WEST),
        via: [{ ...pt(MID), mode: 'manual' }],
        end: pt(EAST),
      });
      assertRoute(r, [], [WEST, MID, EAST]);
    });

    it('needs no node: one far away, attached to nothing', async () => {
      const engine = await build([], [{ path: [[20, 20], [20.1, 20]] }]);
      const r = await engine.calculateRoute({ start: pt(WEST), via: [pt(MID)], end: pt(EAST) });
      assertRoute(r, [], [WEST, MID, EAST]);
      const manual = await engine.calculateRoute({ start: pt(WEST), via: [pt(MID)], end: pt(EAST), endMode: 'manual' });
      assertRoute(manual, [], [WEST, MID, EAST]);
    });

    it('is refused at once when the route then has to leave a region without a node', async () => {
      const engine = await build([], [{ path: [[20, 20], [20.1, 20]] }]);
      const [inside, outside] = [[pt(WEST), pt(MID)], pt([20, 20])];
      for (const request of [
        { start: inside[0], via: [inside[1]], end: outside },
        { start: outside, via: [inside[1]], end: inside[0] },
        { start: inside[0], via: [inside[1], outside], end: inside[1] },
      ])
        await assert.rejects(engine.calculateRoute(request), (e: Error & { code?: string }) => e.code === 'NO_NODE_NEAR_POINT');
    });

    it('warns on each leg when the region is too shallow', async () => {
      const engine = await build([RIGHT_TIP, TOP_TIP], GATE_LEGS);
      const r = await engine.calculateRoute({ start: pt(WEST), via: [pt(MID)], end: pt(EAST), draft: 20 });
      assertRoute(r, [], [WEST, MID, EAST]);
      assert.strictEqual(codes(r).filter((c) => /CONSTRAINED/.test(c)).length, 2, codes(r).join(', '));
    });
  });

  // The same L five times as wide: its corner is over 100 km from any node.
  describe('a point in the region more than 50 km from any node', () => {
    before(() => {
      UNIT = 0.5;
    });
    after(() => {
      UNIT = 0.1;
    });

    const HARBOUR: XY = [3.6, 1];
    const FAR: XY = [0.5, 2]; // round the corner from RIGHT_TIP
    const LEGS: Leg[] = [{ path: [HARBOUR, RIGHT_TIP] }];
    const WAY: XY[] = [HARBOUR, RIGHT_TIP, CORNER, FAR];
    // Into the region only by a loop that leaves every search box.
    const AWAY: XY = [9, 5];
    const NARROW = { ...DEFAULT_CONFIG, routingBBoxMargin: 0.001, routingBBoxMaxExtent: 0.001 };

    const refused = (code: string) => (e: Error & { code?: string }) => {
      assert.strictEqual(e.code, code, e.message);
      return true;
    };

    function assertWay(r: RouteResult, legs: Leg[], from: XY, to: XY, more: Rect[] = []): void {
      assert.strictEqual(Math.round(uncheckedMetres(r, legs, more)), 0, 'the route leaves the regions and the legs');
      assert.deepStrictEqual(codes(r).filter((c) => /COVERAGE_GAP|CONNECTOR|DISCONNECTED|SKIPPED/.test(c)), []);
      const line = r.features.flatMap((f) => f.geometry.coordinates);
      for (const [at, want] of [[line[0], from], [line[line.length - 1], to]] as const)
        assert.ok(Math.hypot(at[0] - lon(want), at[1] - lat(want)) < 1e-6, `${at} is not ${want}`);
    }

    it('starts and ends there, the same length both ways', async () => {
      const engine = await build([RIGHT_TIP, TOP_TIP], LEGS);
      const there = await engine.calculateRoute({ start: pt(HARBOUR), end: pt(FAR) });
      const back = await engine.calculateRoute({ start: pt(FAR), end: pt(HARBOUR) });
      assertWay(there, LEGS, HARBOUR, FAR);
      assertWay(back, LEGS, FAR, HARBOUR);
      assert.ok(Math.abs(there.totalDistance! - back.totalDistance!) < 20);
      assert.ok(Math.abs(there.totalDistance! - along(...WAY)) < 100, `${there.totalDistance}`);
    });

    it('checks the draft against the depth of the region', async () => {
      const engine = await build([RIGHT_TIP, TOP_TIP], LEGS.map((l) => ({ ...l, depth: 50 })));
      for (const [start, end] of [[HARBOUR, FAR], [FAR, HARBOUR]]) {
        const deep = await engine.calculateRoute({ start: pt(start), end: pt(end), draft: 20 });
        assert.ok(codes(deep).includes('ROUTE_CONSTRAINED'), `got ${codes(deep).join(', ') || 'no warnings'}`);
      }
    });

    /** There and back by way of FAR, which the line itself has to reach. */
    function assertCallsAtFar(r: RouteResult, ...way: XY[]): void {
      const line = r.features.flatMap((f) => f.geometry.coordinates);
      assert.ok(line.some(([x, y]) => Math.hypot(x - lon(FAR), y - lat(FAR)) < 1e-6), 'the line misses the via');
      const want = 2 * along(...way);
      assert.ok(Math.abs(r.totalDistance! - want) < 100, `expected ${want.toFixed(0)} m, got ${r.totalDistance}`);
    }

    it('passes a via there', async () => {
      const engine = await build([RIGHT_TIP, TOP_TIP], LEGS);
      const r = await engine.calculateRoute({ start: pt(HARBOUR), via: [pt(FAR)], end: pt(HARBOUR) });
      assertWay(r, LEGS, HARBOUR, HARBOUR);
      assertCallsAtFar(r, ...WAY);
    });

    it('passes a via there that only the fallback reaches', async () => {
      const legs: Leg[] = [{ path: [HARBOUR, AWAY, RIGHT_TIP] }];
      const engine = await build([RIGHT_TIP], legs, NARROW);
      const r = await engine.calculateRoute({ start: pt(HARBOUR), via: [pt(FAR)], end: pt(HARBOUR) });
      assertWay(r, legs, HARBOUR, HARBOUR);
      assertCallsAtFar(r, HARBOUR, AWAY, RIGHT_TIP, CORNER, FAR);
    });

    it('starts and ends there in a request with vias', async () => {
      const engine = await build([RIGHT_TIP, TOP_TIP], LEGS);
      const from = await engine.calculateRoute({ start: pt(FAR), via: [pt(RIGHT_TIP)], end: pt(HARBOUR) });
      assertWay(from, LEGS, FAR, HARBOUR);
      const to = await engine.calculateRoute({ start: pt(HARBOUR), via: [pt(RIGHT_TIP)], end: pt(FAR) });
      assertWay(to, LEGS, HARBOUR, FAR);
    });

    it('starts there ahead of a manual leg', async () => {
      const engine = await build([RIGHT_TIP, TOP_TIP], LEGS);
      const r = await engine.calculateRoute({
        start: pt(FAR),
        via: [pt(HARBOUR)],
        end: pt([3.6, 1.2]),
        endMode: 'manual',
      });
      assert.ok(!codes(r).includes('VIA_SKIPPED'));
      assert.ok(Math.abs(r.totalDistance! - along(FAR, CORNER, RIGHT_TIP, HARBOUR, [3.6, 1.2])) < 100);
    });

    for (const oneWay of [false, true]) {
      const name = oneWay ? 'one-way legs' : 'two-way legs';
      const out: Leg = { path: [HARBOUR, AWAY, RIGHT_TIP], oneWay };
      const home: Leg = { path: [RIGHT_TIP, AWAY, HARBOUR], oneWay };

      it(`reaches it in the fallback (${name})`, async () => {
        const legs = [out, ...(oneWay ? [home] : [])];
        const engine = await build([RIGHT_TIP], legs, NARROW);
        for (const [from, to] of [[HARBOUR, FAR], [FAR, HARBOUR]]) {
          assertWay(await engine.calculateRoute({ start: pt(from), end: pt(to) }), legs, from, to);
          assertWay(await engine.calculateRoute({ start: pt(from), via: [pt(to)], end: pt(to) }), legs, from, to);
        }
      });

      // A region whose mesh is in two parts: the attached node listed first is
      // in the other one, which the point cannot reach.
      it(`takes the attached node the mesh leads to (${name})`, async () => {
        const split: Rect = { min: [5, 0], max: [8, 1], boundary: [[5, 0], [7, 0]], split: true };
        const far: XY = [7.9, 0.5];
        const legs: Leg[] = [
          { path: [[5, 0], [5, -0.5]] },
          { path: [HARBOUR, AWAY, [7, 0]], oneWay },
          ...(oneWay ? [{ path: [[7, 0], AWAY, HARBOUR] as XY[], oneWay }] : []),
        ];
        const engine = await build([], legs, NARROW, [split]);
        for (const [from, to] of [[HARBOUR, far], [far, HARBOUR]]) {
          assertWay(await engine.calculateRoute({ start: pt(from), end: pt(to) }), legs, from, to, [split]);
          assertWay(await engine.calculateRoute({ start: pt(from), via: [pt(to)], end: pt(to) }), legs, from, to, [split]);
        }
      });

      it(`fails with NO_PATH when no attached node connects (${name})`, async () => {
        const engine = await build([RIGHT_TIP], [{ path: [HARBOUR, AWAY], oneWay }], NARROW);
        for (const [from, to] of [[HARBOUR, FAR], [FAR, HARBOUR]]) {
          await assert.rejects(engine.calculateRoute({ start: pt(from), end: pt(to) }), refused('NO_PATH'));
          await assert.rejects(
            engine.calculateRoute({ start: pt(from), via: [pt(HARBOUR)], end: pt(to) }),
            refused('NO_PATH'),
          );
        }
      });
    }

    it('asks for a way from the start to the end, not the other way round', async () => {
      const legs: Leg[] = [{ path: [HARBOUR, AWAY, RIGHT_TIP], oneWay: true }];
      const engine = await build([RIGHT_TIP], legs, NARROW);
      assertWay(await engine.calculateRoute({ start: pt(HARBOUR), end: pt(FAR) }), legs, HARBOUR, FAR);
      await assert.rejects(engine.calculateRoute({ start: pt(FAR), end: pt(HARBOUR) }), refused('NO_PATH'));
    });

    it('goes by the region of the other end when its nearest node leads nowhere', async () => {
      // A short leg in the second region, joined to nothing, beside NEAR.
      const NEAR: XY = [5.2, 0.35];
      const attached: Rect = { min: [5, 0], max: [7, 1], boundary: [[5, 0]] };
      const legs: Leg[] = [{ path: [RIGHT_TIP, AWAY, [5, 0]] }, { path: [[5.2, 0.3], [5.2, -0.5]] }];
      const engine = await build([RIGHT_TIP], legs, NARROW, [attached]);
      for (const [from, to] of [[FAR, NEAR], [NEAR, FAR]]) {
        assertWay(await engine.calculateRoute({ start: pt(from), end: pt(to) }), legs, from, to, [attached]);
      }
    });

    it('ends by a node beside the nearest one, as the search does', async () => {
      // NEAR can only be left, towards BESIDE; the region's attached node has
      // no leg at all.
      const NEAR: XY = [6, 0.5];
      const BESIDE: XY = [5.5, 0.5];
      const dest: XY = [6, 0.55];
      const attached: Rect = { min: [5, 0], max: [7, 1], boundary: [[7, 0]] };
      const legs: Leg[] = [
        { path: [RIGHT_TIP, AWAY, BESIDE] },
        { path: [NEAR, BESIDE], oneWay: true },
        { path: [HARBOUR, RIGHT_TIP] },
      ];
      const engine = await build([RIGHT_TIP], legs, NARROW, [attached]);
      assertWay(await engine.calculateRoute({ start: pt(FAR), end: pt(dest) }), legs, FAR, dest, [attached]);
      const r = await engine.calculateRoute({ start: pt(HARBOUR), via: [pt(FAR)], end: pt(dest) });
      assertWay(r, legs, HARBOUR, dest, [attached]);
    });

    it('routes by the attached nodes the graph has when it lacks some', async () => {
      const engine = await build([RIGHT_TIP], LEGS, DEFAULT_CONFIG, [], [TOP_TIP]);
      assertWay(await engine.calculateRoute({ start: pt(HARBOUR), end: pt(FAR) }), LEGS, HARBOUR, FAR);
      assertWay(await engine.calculateRoute({ start: pt(FAR), end: pt(HARBOUR) }), LEGS, FAR, HARBOUR);
    });

    it('is still refused when the graph lacks every attached node', async () => {
      const engine = await build([], [{ path: [HARBOUR, [4, 1]] }], DEFAULT_CONFIG, [], [RIGHT_TIP, TOP_TIP]);
      for (const [start, end] of [[HARBOUR, FAR], [FAR, HARBOUR]])
        await assert.rejects(engine.calculateRoute({ start: pt(start), end: pt(end) }), refused('NO_NODE_NEAR_POINT'));
    });

    it('is still refused where the mesh does not lead to an attached node', async () => {
      // In the outline, between the two parts of the mesh.
      const split: Rect = { min: [5, 0], max: [11, 1], boundary: [[5, 0], [9, 0]], split: true };
      // And in a mesh whose only attached node is none of its corners.
      const loose: Rect = { min: [12, 0], max: [14, 1], boundary: [[13, -0.5]] };
      const legs: Leg[] = [{ path: [HARBOUR, [9, 0]] }, { path: [HARBOUR, [13, -0.5]] }];
      const engine = await build([], legs, DEFAULT_CONFIG, [split, loose]);
      for (const off of [[8, 0.5], [13, 0.9]] as XY[])
        for (const [start, end] of [[HARBOUR, off], [off, HARBOUR]])
          await assert.rejects(engine.calculateRoute({ start: pt(start), end: pt(end) }), refused('NO_NODE_NEAR_POINT'));
    });

    it('only skips a via there that nothing leads to', async () => {
      const engine = await build([RIGHT_TIP], [{ path: [HARBOUR, [4, 1]] }], NARROW);
      const r = await engine.calculateRoute({ start: pt(HARBOUR), via: [pt(FAR)], end: pt([4, 1]) });
      assert.deepStrictEqual(codes(r), ['VIA_SKIPPED']);
    });

    it('only skips a via there whose only way in crosses land', async () => {
      const legs: Leg[] = [{ path: [HARBOUR, [4, 1]] }, { path: [HARBOUR, RIGHT_TIP], crossesLand: true }];
      const engine = await build([RIGHT_TIP], legs);
      const r = await engine.calculateRoute({ start: pt(HARBOUR), via: [pt(FAR)], end: pt([4, 1]) });
      assert.deepStrictEqual(codes(r), ['VIA_SKIPPED']);
    });

    it('only skips a via there that the start node leads to and the start region does not', async () => {
      // The leg starts in a second region, beside a node of its own that is
      // not one of that region's attached nodes.
      const NEAR: XY = [5.2, 0.35];
      const attached: Rect = { min: [5, 0], max: [7, 1], boundary: [[5, 0]] };
      const legs: Leg[] = [{ path: [[5.2, 0.3], RIGHT_TIP] }, { path: [[5, 0], [5, -0.5]] }];
      const engine = await build([RIGHT_TIP], legs, DEFAULT_CONFIG, [attached]);
      const r = await engine.calculateRoute({ start: pt(NEAR), via: [pt(FAR)], end: pt([5, -0.5]) });
      assert.deepStrictEqual(codes(r), ['VIA_SKIPPED']);
    });

    const OTHER: Rect = { min: [5, 0], max: [7, 1], boundary: [[5, 0]] };
    const OTHER_FAR: XY = [6.8, 0.5];
    for (const [name, link, config] of [
      ['in the box search', [RIGHT_TIP, [5, 0]] as XY[], DEFAULT_CONFIG],
      ['in the fallback', [RIGHT_TIP, [4, 5], [5, 0]] as XY[], NARROW],
    ] as const)
      it(`runs from one region to another, both ends far from any node, ${name}`, async () => {
        const legs: Leg[] = [{ path: link }];
        const engine = await build([RIGHT_TIP, TOP_TIP], legs, config, [OTHER]);
        for (const [from, to] of [[FAR, OTHER_FAR], [OTHER_FAR, FAR]]) {
          assertWay(await engine.calculateRoute({ start: pt(from), end: pt(to) }), legs, from, to, [OTHER]);
        }
      });

    it('is still refused outside every region', async () => {
      const engine = await build([RIGHT_TIP, TOP_TIP], LEGS);
      for (const [start, end] of [[HARBOUR, [2, 2]], [[2, 2], HARBOUR]] as XY[][])
        await assert.rejects(engine.calculateRoute({ start: pt(start), end: pt(end) }), refused('NO_NODE_NEAR_POINT'));
    });

    it('is still refused in a region with no attached node', async () => {
      const engine = await build([], LEGS);
      for (const [start, end] of [[HARBOUR, FAR], [FAR, HARBOUR]])
        await assert.rejects(engine.calculateRoute({ start: pt(start), end: pt(end) }), refused('NO_NODE_NEAR_POINT'));
    });
  });

  describe('chart notes selected by the database (notices.show_on_route)', () => {
    const box = (w: number, so: number, e: number, n: number, hole?: [number, number, number, number]) => {
      const ring = (a: number, b: number, c: number, d: number) =>
        [[a, b], [c, b], [c, d], [a, d], [a, b]].map(([x, y]) => [x * UNIT, y * UNIT]);
      return { type: 'Polygon', coordinates: [ring(w, so, e, n), ...(hole ? [ring(...hole)] : [])] };
    };
    const withNotes = (boundary: XY[], legs: Leg[], ...notes: Note[]) =>
      build(boundary, legs, DEFAULT_CONFIG, [], [], notes);
    const go = (engine: RoutingEngine, start: XY, end: XY, via: XY[] = [], departureTime?: string) =>
      engine.calculateRoute({ start: pt(start), end: pt(end), via: via.map(pt), ...(departureTime ? { departureTime } : {}) });
    /** text -> the stretches it applies to, whole route. */
    const notesOf = (r: RouteResult) => {
      assert.ok(!codes(r).includes('DESCRIPTION_UNAVAILABLE'));
      const out: Record<string, Array<{ start: number; end: number; bounds: number[] }>> = {};
      for (const leg of r.description ?? [])
        for (const w of leg.warnings)
          if (w.type === 'notice')
            (out[w.text] ??= []).push(...(w.at ?? []).map((l) => ({ start: l.distanceFromStart, end: l.distanceFromStart + l.distance, bounds: l.bounds })));
      return out;
    };
    const near = (actual: number, expected: number, slack = 30) =>
      assert.ok(Math.abs(actual - expected) < slack, `${actual} is not about ${expected}`);

    it('shows a note on the part of the route inside it, both ends in the region', async () => {
      const engine = await withNotes([RIGHT_TIP], [], { text: 'Wells', geometry: box(1, 0, 2, 1) });
      const r = await go(engine, [0.5, 0.5], [2.5, 0.5]);
      const at = notesOf(r).Wells;
      assert.strictEqual(at.length, 1);
      near(at[0].start, metres([0.5, 0.5], [1, 0.5]));
      near(at[0].end, metres([0.5, 0.5], [2, 0.5]));
      near(at[0].bounds[0] * 1e5, 1 * UNIT * 1e5);
      near(at[0].bounds[2] * 1e5, 2 * UNIT * 1e5);
      // The same stretch hangs on the itinerary, still cut to the area.
      const listed = (r.itinerary ?? []).flatMap((p) => p.leg?.waters ?? []).flatMap((w) => w.warnings);
      assert.deepStrictEqual(listed.map((w) => w.at?.[0].distanceFromStart), [at[0].start]);
    });

    it('cuts the stretch at a via inside the area', async () => {
      const engine = await withNotes([RIGHT_TIP], [], { text: 'Wells', geometry: box(1, 0, 2, 1) });
      const r = await go(engine, [0.5, 0.5], [2.5, 0.5], [[1.5, 0.5]]);
      const via = (r.itinerary ?? []).find((p) => p.kind === 'via')!;
      const parts = (r.itinerary ?? [])
        .flatMap((p) => p.leg?.waters ?? [])
        .flatMap((w) => w.warnings)
        .flatMap((w) => w.at ?? [])
        .map((l) => ({ start: l.distanceFromStart, end: l.distanceFromStart + l.distance, west: l.bounds[0], east: l.bounds[2] }));
      // One stretch up to the via and one from it, each cut to the area at its other end.
      const before = parts.find((p) => p.end === via.distanceFromStart)!;
      const after = parts.find((p) => p.start === via.distanceFromStart)!;
      // (From which side the route reaches the via is not the point here: #102.)
      for (const p of [before, after]) {
        const other = Math.abs(p.west - 1.5 * UNIT) < 1e-5 ? p.east : p.west;
        near(Math.min(Math.abs(p.west - 1.5 * UNIT), Math.abs(p.east - 1.5 * UNIT)) * 1e5, 0);
        near(Math.min(Math.abs(other - UNIT), Math.abs(other - 2 * UNIT)) * 1e5, 0);
      }
    });

    it('shows it on the stretch into the region, with one end inside', async () => {
      const engine = await withNotes([RIGHT_TIP], [{ path: [RIGHT_TIP, [4, 1]] }], { text: 'Wells', geometry: box(1, 0, 2, 1) });
      const at = notesOf(await go(engine, [4, 1], [0.5, 0.5])).Wells;
      assert.strictEqual(at.length, 1);
      assert.ok(at[0].start > metres([4, 1], [2, 1]) - 50, `starts at ${at[0].start}`);
    });

    it('shows it on a passage between two attached nodes', async () => {
      const engine = await withNotes(
        [RIGHT_TIP, TOP_TIP],
        [{ path: [RIGHT_TIP, [4, 1]] }, { path: [TOP_TIP, [1, 4]] }],
        { text: 'Corner', geometry: box(0.5, 0.5, 1.5, 1.5) },
        { text: 'Elsewhere', geometry: box(0, 0, 0.4, 0.4) },
      );
      const notes = notesOf(await go(engine, [4, 1], [1, 4]));
      assert.deepStrictEqual(Object.keys(notes), ['Corner']);
      const total = along([4, 1], RIGHT_TIP, CORNER);
      assert.strictEqual(notes.Corner.length, 1);
      near(notes.Corner[0].start, total - metres([1.5, 1], CORNER), 60);
      near(notes.Corner[0].end, total + metres(CORNER, [1, 1.5]), 60);
    });

    it('does not show an area beside the route, or one with the route in its hole', async () => {
      const engine = await withNotes(
        [RIGHT_TIP], [],
        { text: 'Beside', geometry: box(1, 0, 2, 0.4) },
        { text: 'Around', geometry: box(0, 0, 3, 1, [0.2, 0.2, 2.8, 0.8]) },
      );
      assert.deepStrictEqual(notesOf(await go(engine, [0.5, 0.5], [2.5, 0.5])), {});
    });

    it('shows a point note within 30 m of the route, not at 100 m', async () => {
      const north = (m: number) => 0.5 * UNIT + m / 111195;
      const engine = await withNotes(
        [RIGHT_TIP], [],
        { text: 'Near', geometry: { type: 'Point', coordinates: [1.5 * UNIT, north(20)] } },
        { text: 'Far', geometry: { type: 'Point', coordinates: [1.5 * UNIT, north(100)] } },
      );
      const notes = notesOf(await go(engine, [0.5, 0.5], [2.5, 0.5]));
      assert.deepStrictEqual(Object.keys(notes), ['Near']);
      near(notes.Near[0].start, metres([0.5, 0.5], [1.5, 0.5]));
      near(notes.Near[0].end - notes.Near[0].start, 2 * Math.sqrt(30 ** 2 - 20 ** 2), 5);
    });

    it('shows a note on a line and in the region once, over both stretches', async () => {
      const engine = await withNotes(
        [RIGHT_TIP],
        [{ path: [RIGHT_TIP, [4, 1], [5, 1]] }],
        { text: 'Wells', geometry: box(1, 0, 2, 1) },
        { text: 'Wells', geometry: box(4, 0, 5, 2), on: [[4, 1], [5, 1]] },
      );
      const r = await go(engine, [5, 1], [0.5, 0.5]);
      const at = notesOf(r).Wells;
      assert.strictEqual(at.length, 2);
      near(at[0].start, 0);
      near(at[0].end, metres([5, 1], [4, 1]));
      assert.strictEqual((r.description ?? []).flatMap((l) => l.warnings).filter((w) => w.type === 'notice').length, 1);
    });

    it('keeps the stretches apart when the curved passage is joined with the line after it', async () => {
      // TOP_TIP lies on the line from the region's corner to P, so it is
      // smoothed away: passage and line become one stretch with a curve in it.
      const P: XY = [0.5, 3.5];
      const engine = await withNotes(
        [RIGHT_TIP, TOP_TIP],
        [{ path: [RIGHT_TIP, [5, 1.5]] }, { path: [TOP_TIP, P, [0, 5]] }],
        { text: 'Linked', geometry: box(-1, 3.1, 0.95, 5), on: [TOP_TIP, P, [0, 5]] },
        { text: 'Area', geometry: box(0.5, 0.5, 1.5, 1.5) },
      );
      const notes = notesOf(await go(engine, [5, 1.5], [0, 5]));
      const toCorner = along([5, 1.5], RIGHT_TIP, CORNER);
      assert.strictEqual(notes.Area.length, 1);
      near(notes.Area[0].start, toCorner - metres([1.5, 1], CORNER), 60);
      near(notes.Area[0].end, toCorner + metres(CORNER, [1, 1.5]), 60);
      assert.strictEqual(notes.Linked.length, 1);
      near(notes.Linked[0].start, toCorner + metres(CORNER, TOP_TIP), 60);
    });

    describe('severity', () => {
      const LINE: Leg[] = [{ path: [RIGHT_TIP, [4, 1], [5, 1]] }];
      const ALL = box(0, 0, 6, 2);
      const ON: XY[] = [[4, 1], [5, 1]];
      const levels = (r: RouteResult) =>
        (r.description ?? [])
          .flatMap((l) => l.warnings)
          .flatMap((w) => (w.type === 'notice' ? [{ text: w.text, severity: w.severity, level: w.level, at: w.at! }] : []));

      it('is that of the link on an edge, for each note', async () => {
        const engine = await withNotes([RIGHT_TIP], LINE,
          { text: 'Accepted', geometry: ALL, on: ON, severity: 3, linkSeverity: 1 },
          { text: 'Closed', geometry: ALL, on: ON, severity: 3 },
          { text: 'Raised', geometry: ALL, on: ON, severity: 0, linkSeverity: 2 },
        );
        const found = levels(await go(engine, [5, 1], [4, 1]));
        assert.deepStrictEqual(
          found.map((w) => [w.text, w.severity, w.level]).sort(),
          [['Accepted', 1, 'caution'], ['Closed', 3, 'danger'], ['Raised', 2, 'danger']],
        );
      });

      it('is that of the note in the region: one warning for each of the two', async () => {
        const engine = await withNotes([RIGHT_TIP], LINE, { text: 'Zone', geometry: ALL, on: ON, severity: 3, linkSeverity: 1 });
        const found = levels(await go(engine, [5, 1], [0.5, 0.5]));
        const [line, area] = [found.find((w) => w.severity === 1)!, found.find((w) => w.severity === 3)!];
        assert.strictEqual(found.length, 2);
        assert.deepStrictEqual([line.level, area.level], ['caution', 'danger']);
        near(line.at[0].distanceFromStart, 0);
        near(line.at[0].distance, metres([5, 1], [4, 1]));
        assert.ok(area.at[0].distanceFromStart > metres([5, 1], [4, 1]) - 30);
      });

      for (const linkSeverity of [null, 'no column'] as const)
        it(`is that of the note when the link has none (${linkSeverity})`, async () => {
          const engine = await withNotes([RIGHT_TIP], LINE, { text: 'Zone', geometry: ALL, on: ON, severity: 3, linkSeverity });
          assert.deepStrictEqual(levels(await go(engine, [5, 1], [4, 1])).map((w) => w.severity), [3]);
        });
    });

    it('compares the geometry over a macro edge, not its links', async () => {
      const engine = await withNotes(
        [RIGHT_TIP],
        [{ path: [RIGHT_TIP, [4, 1], [5, 1]] }],
        { text: 'Linked', geometry: box(8, 8, 9, 9), on: [[4, 1], [5, 1]] },
        { text: 'Crossed', geometry: box(4.2, 0, 4.4, 2) },
      );
      const edges = (open!.db as any).edgesBySource as Map<number, Array<{ target: number; edge_kind_id: number }>>;
      for (const [a, b] of [[idOf([4, 1]), idOf([5, 1])], [idOf([5, 1]), idOf([4, 1])]])
        edges.get(a)!.find((e) => e.target === b)!.edge_kind_id = 3;
      const notes = notesOf(await go(engine, [5, 1], [3.5, 1]));
      assert.deepStrictEqual(Object.keys(notes), ['Crossed']);
      near(notes.Crossed[0].start, metres([5, 1], [4.4, 1]));
      near(notes.Crossed[0].end, metres([5, 1], [4.2, 1]));
    });

    it('does not look at the geometry on a line: only the links count there', async () => {
      const engine = await withNotes([RIGHT_TIP], [{ path: [RIGHT_TIP, [4, 1], [5, 1]] }], { text: 'Unlinked', geometry: box(4, 0, 5, 2) });
      assert.deepStrictEqual(notesOf(await go(engine, [5, 1], [3.5, 1])), {});
    });

    it('leaves out notes that are not selected or not active on the day of departure', async () => {
      const whole = box(0, 0, 3, 3);
      const engine = await withNotes(
        [RIGHT_TIP], [],
        { text: 'Not selected', geometry: whole, show: 0 },
        { text: 'Expired', geometry: whole, until: '2026' },
        { text: 'Later', geometry: whole, from: '20270602' },
        { text: 'Now', geometry: whole, from: '202706', until: '202706' },
      );
      assert.deepStrictEqual(Object.keys(notesOf(await go(engine, [0.5, 0.5], [2.5, 0.5], [], '2027-06-01T10:00:00Z'))), ['Now']);
      assert.deepStrictEqual(Object.keys(notesOf(await go(engine, [0.5, 0.5], [2.5, 0.5], [], '2026-06-01T10:00:00Z'))), ['Expired']);
    });

    it('is not put off by a notice whose geometry cannot be read', async () => {
      const engine = await withNotes(
        [RIGHT_TIP], [],
        { text: 'Broken', geometry: { type: 'Polygon', coordinates: [[['x']]] } },
        { text: 'Wells', geometry: box(1, 0, 2, 1) },
      );
      assert.deepStrictEqual(Object.keys(notesOf(await go(engine, [0.5, 0.5], [2.5, 0.5]))), ['Wells']);
    });
  });
});
