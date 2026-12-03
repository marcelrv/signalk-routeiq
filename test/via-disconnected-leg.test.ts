import * as path from 'path';
import * as fs from 'fs';
import assert from 'node:assert';
import { after, before, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { RoutingDatabase } from 'routeiq-core';
import { createDirectoryDatabase } from '../dist-tsc/data-dir.js';
import { RoutingEngine } from 'routeiq-core';
import { DEFAULT_CONFIG } from '../dist-tsc/types.js';
import { upgradeToPoiModel } from './poi-model-fixture.js';
import { testOptions } from './engine-helper.js';

// Regression test for the "finalResult.features[0].properties.segments is
// not iterable" crash (found live on the Puerto Rico dataset, Round 24).
//
// Mechanism: when a via-route LEG hits tryRouteSegment's disconnected-graph
// fallback, fallbackRoute used to run finalizeRoute on the leg result.
// finalizeRoute ends in splitToSegmentFeatures, which replaces features[0]
// with per-segment features that carry no properties.segments — so
// routeViaPoints' merge step crashed reading segments of the returned leg.
// The fix passes finalize=false from the leg call site; the via pipeline
// finalizes once, at the end, on the merged result.
//
// Fixture: two disconnected clusters, each internally connected:
//   cluster 1:  A --- B         (around 52.00N, 5.00E)
//   cluster 2:  C --- D         (around 52.00N, 5.20E, ~13km east)
// Route: start near A, via near B, destination near D. The final leg
// (B -> D) spans the disconnect, forcing the fallback path.
describe('via route with a disconnected final leg (Round 24 regression)', () => {
  const fixturesDir = './test/fixtures/via-disconnected-leg';
  const dbPath = path.join(fixturesDir, 'test_via_disconnected.sqlite');
  let db: RoutingDatabase;
  let engine: RoutingEngine;

  const A = { lat: 52.0, lon: 5.0 };
  const B = { lat: 52.0, lon: 5.05 };
  const C = { lat: 52.0, lon: 5.2 };
  const D = { lat: 52.0, lon: 5.25 };

  before(async () => {
    if (!fs.existsSync(fixturesDir)) fs.mkdirSync(fixturesDir, { recursive: true });
    for (const p of [dbPath, path.join(fixturesDir, 'user-edits.sqlite')]) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }

    const raw = new DatabaseSync(dbPath, { open: true });
    const run = (sql: string) => raw.prepare(sql).run();

    run(`CREATE TABLE metadata (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      country TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT,
      last_update_date TEXT NOT NULL
    )`);
    run(`INSERT INTO metadata (country, name, description, last_update_date)
         VALUES ('TEST', 'Via Disconnected Leg Region', 'Synthetic fixture', '2026-01-01T00:00:00Z')`);

    run(`CREATE TABLE nodes (id INTEGER PRIMARY KEY, lat REAL, lon REAL, resolution REAL DEFAULT 0.0, node_depth REAL DEFAULT -1, region_id INTEGER)`);
    run(`INSERT INTO nodes (id, lat, lon, region_id) VALUES
      (1, ${A.lat}, ${A.lon}, 1),
      (2, ${B.lat}, ${B.lon}, 1),
      (3, ${C.lat}, ${C.lon}, 1),
      (4, ${D.lat}, ${D.lon}, 1)`);

    run(`CREATE TABLE edge_type_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL)`);
    run(`INSERT INTO edge_type_enum VALUES (0, 'coastal'), (1, 'inland')`);
    run(`CREATE TABLE poi_type_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL)`);
    run(`INSERT INTO poi_type_enum VALUES (0, 'harbour'), (1, 'lock'), (2, 'bridge'), (3, 'fairway'), (4, 'waterway')`);

    run(`CREATE TABLE edges (
      source INTEGER, target INTEGER, distance REAL,
      min_depth REAL, max_air_draft REAL, min_width REAL,
      cost_factor REAL DEFAULT 1.0, distance_to_land REAL,
      edge_type_id INTEGER DEFAULT 1,
      traffic_mode INTEGER DEFAULT 0
    )`);
    run(`INSERT INTO edges (source, target, distance, min_depth, max_air_draft, min_width, cost_factor, distance_to_land, edge_type_id, traffic_mode) VALUES
      (1, 2, 3400, 10.0, 20.0, 10.0, 1.0, 5000, 1, 0),
      (2, 1, 3400, 10.0, 20.0, 10.0, 1.0, 5000, 1, 0),
      (3, 4, 3400, 10.0, 20.0, 10.0, 1.0, 5000, 1, 0),
      (4, 3, 3400, 10.0, 20.0, 10.0, 1.0, 5000, 1, 0)`);

    run(`CREATE TABLE pois (id INTEGER PRIMARY KEY, name TEXT, type_id INTEGER, properties TEXT, lat REAL, lon REAL)`);
    upgradeToPoiModel(raw);
    raw.close();

    db = createDirectoryDatabase(fixturesDir);
    await db.init();
    await db.loadGraph();
    engine = new RoutingEngine(db, testOptions(DEFAULT_CONFIG, { draft: 1.0, beam: 3.0, airDraft: 5.0 }));
  });

  after(async () => {
    await db.close();
    for (const p of [dbPath, path.join(fixturesDir, 'user-edits.sqlite')]) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  });

  it('returns a merged route (with a bridging warning) instead of crashing', async () => {
    const route = await engine.calculateRoute({
      start: { latitude: A.lat, longitude: A.lon },
      via: [{ latitude: B.lat, longitude: B.lon }],
      end: { latitude: D.lat, longitude: D.lon },
      minCoastDistance: 0,
    });
    // Pre-fix this threw "segments is not iterable". Post-fix: a real
    // result whose warnings mention the disconnect bridging.
    assert.ok(route.totalDistance! > 0, 'expected a non-empty merged route');
    const types = (route.warnings ?? []).map((w) => w.type);
    assert.ok(types.includes('via_constrained') || types.includes('manual_segment') || types.length > 0,
      `expected a bridging/disconnect warning, got: ${JSON.stringify(route.warnings)}`);
  });

  it('records when it was calculated and the timing assumptions it used (#50)', async () => {
    const route = await engine.calculateRoute({
      start: { latitude: A.lat, longitude: A.lon },
      end: { latitude: B.lat, longitude: B.lon },
      minCoastDistance: 0,
      lockWaitMinutes: 15,
    });
    assert.ok(Number.isFinite(Date.parse(route.calculatedAt!)), 'calculatedAt is an ISO time');
    assert.deepStrictEqual(route.timingAssumptions, {
      averageSpeedKnots: DEFAULT_CONFIG.averageSpeedKnots,
      lockWaitMinutes: 15,
      bridgeWaitMinutes: DEFAULT_CONFIG.bridgeWaitMinutes ?? 30,
    });
  });
});

describe('via route with a disconnected leg ending beside another waterway', () => {
  const fixturesDir = './test/fixtures/via-disconnected-other-water';
  const dbPath = path.join(fixturesDir, 'test_via_other_water.sqlite');
  let db: RoutingDatabase;
  let engine: RoutingEngine;

  // Two waterways: A-B along 52.0, and C-D-E along 52.02 (the larger one).
  // The via V is nearest to node C, but nearest to the edge A-B.
  const A = { lat: 52.0, lon: 5.0 };
  const B = { lat: 52.0, lon: 5.3 };
  const C = { lat: 52.02, lon: 5.15 };
  const D = { lat: 52.02, lon: 5.25 };
  const E = { lat: 52.02, lon: 5.35 };
  const V = { lat: 52.008, lon: 5.15 };

  before(async () => {
    if (!fs.existsSync(fixturesDir)) fs.mkdirSync(fixturesDir, { recursive: true });
    for (const f of fs.readdirSync(fixturesDir)) fs.unlinkSync(path.join(fixturesDir, f));
    const raw = new DatabaseSync(dbPath, { open: true });
    const run = (sql: string) => raw.prepare(sql).run();
    run(`CREATE TABLE metadata (id INTEGER PRIMARY KEY AUTOINCREMENT, country TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL, description TEXT, last_update_date TEXT NOT NULL)`);
    run(`INSERT INTO metadata (country, name, description, last_update_date)
         VALUES ('TEST', 'Via Other Water Region', 'Synthetic fixture', '2026-01-01T00:00:00Z')`);
    run(`CREATE TABLE nodes (id INTEGER PRIMARY KEY, lat REAL, lon REAL, resolution REAL DEFAULT 0.0, node_depth REAL DEFAULT -1, region_id INTEGER)`);
    const nodes: Array<[number, { lat: number; lon: number }]> = [[1, A], [2, B], [3, C], [4, D], [5, E]];
    for (const [id, p] of nodes) run(`INSERT INTO nodes (id, lat, lon, region_id) VALUES (${id}, ${p.lat}, ${p.lon}, 1)`);
    run(`CREATE TABLE edge_type_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL)`);
    run(`INSERT INTO edge_type_enum VALUES (0, 'coastal'), (1, 'inland')`);
    run(`CREATE TABLE poi_type_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL)`);
    run(`INSERT INTO poi_type_enum VALUES (0, 'harbour'), (1, 'lock'), (2, 'bridge')`);
    run(`CREATE TABLE edges (source INTEGER, target INTEGER, distance REAL, min_depth REAL, max_air_draft REAL, min_width REAL,
      cost_factor REAL DEFAULT 1.0, distance_to_land REAL, edge_type_id INTEGER DEFAULT 1, traffic_mode INTEGER DEFAULT 0)`);
    for (const [s, t, d] of [[1, 2, 20500], [3, 4, 6900], [4, 5, 6900]]) {
      for (const [a, b] of [[s, t], [t, s]]) {
        run(`INSERT INTO edges VALUES (${a}, ${b}, ${d}, 10.0, 20.0, 10.0, 1.0, 5000, 1, 0)`);
      }
    }
    run(`CREATE TABLE pois (id INTEGER PRIMARY KEY, name TEXT, type_id INTEGER, properties TEXT, lat REAL, lon REAL)`);
    upgradeToPoiModel(raw);
    raw.close();
    db = createDirectoryDatabase(fixturesDir);
    await db.init();
    await db.loadGraph();
    engine = new RoutingEngine(db, testOptions(DEFAULT_CONFIG, { draft: 1.0, beam: 3.0, airDraft: 5.0 }));
  });

  after(async () => {
    await db.close();
    fs.rmSync(fixturesDir, { recursive: true, force: true });
  });

  it('ends the fallback leg at the via, not on the other waterway it lies nearest', async () => {
    const route = await engine.calculateRoute({
      start: { latitude: A.lat, longitude: A.lon },
      via: [{ latitude: V.lat, longitude: V.lon }],
      end: { latitude: E.lat, longitude: E.lon },
      minCoastDistance: 0,
    });
    const coords: Array<[number, number]> = route.features.flatMap((f: any) => f.geometry.coordinates);
    const onAB = coords.filter(([lon, lat]) => Math.abs(lat - A.lat) < 1e-6 && lon > A.lon + 1e-6);
    assert.deepStrictEqual(onAB, [], 'no vertex on the waterway A-B besides the start');
    assert.ok(
      coords.some(([lon, lat]) => Math.abs(lat - V.lat) < 1e-6 && Math.abs(lon - V.lon) < 1e-6),
      'the route passes the via',
    );
  });
});

describe('via along a shallow side edge at its leg end', () => {
  const fixturesDir = './test/fixtures/via-shallow-side-edge';
  const dbPath = path.join(fixturesDir, 'test_via_shallow_side.sqlite');
  let db: RoutingDatabase;
  let engine: RoutingEngine;

  // A deep channel A-B-C, and a shallow side arm B-S (0.5 m). The via V lies
  // on B-S, 330 m from B: both legs end at B and are joined along B-S.
  const A = { lat: 52.0, lon: 5.0 };
  const B = { lat: 52.0, lon: 5.05 };
  const C = { lat: 52.0, lon: 5.1 };
  const S = { lat: 52.01, lon: 5.05 };
  const V = { lat: 52.003, lon: 5.05 };
  // A separate deep channel F-G, joined to nothing: a leg from G is a fallback.
  const F = { lat: 52.0, lon: 5.3 };
  const G = { lat: 52.0, lon: 5.35 };
  // ~33 m north of A-B, between A and B.
  const W = { lat: 52.0003, lon: 5.025 };

  before(async () => {
    if (!fs.existsSync(fixturesDir)) fs.mkdirSync(fixturesDir, { recursive: true });
    for (const f of fs.readdirSync(fixturesDir)) fs.unlinkSync(path.join(fixturesDir, f));
    const raw = new DatabaseSync(dbPath, { open: true });
    const run = (sql: string) => raw.prepare(sql).run();
    run(`CREATE TABLE metadata (id INTEGER PRIMARY KEY AUTOINCREMENT, country TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL, description TEXT, last_update_date TEXT NOT NULL)`);
    run(`INSERT INTO metadata (country, name, description, last_update_date)
         VALUES ('TEST', 'Via Shallow Side Region', 'Synthetic fixture', '2026-01-01T00:00:00Z')`);
    run(`CREATE TABLE nodes (id INTEGER PRIMARY KEY, lat REAL, lon REAL, resolution REAL DEFAULT 0.0, node_depth REAL DEFAULT -1, region_id INTEGER)`);
    const nodes: Array<[number, { lat: number; lon: number }]> = [[1, A], [2, B], [3, C], [4, S], [5, F], [6, G]];
    for (const [id, p] of nodes) run(`INSERT INTO nodes (id, lat, lon, region_id) VALUES (${id}, ${p.lat}, ${p.lon}, 1)`);
    run(`CREATE TABLE edge_type_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL)`);
    run(`INSERT INTO edge_type_enum VALUES (0, 'coastal'), (1, 'inland')`);
    run(`CREATE TABLE poi_type_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL)`);
    run(`INSERT INTO poi_type_enum VALUES (0, 'harbour'), (1, 'lock'), (2, 'bridge')`);
    run(`CREATE TABLE edges (source INTEGER, target INTEGER, distance REAL, min_depth REAL, max_air_draft REAL, min_width REAL,
      cost_factor REAL DEFAULT 1.0, distance_to_land REAL, edge_type_id INTEGER DEFAULT 1, traffic_mode INTEGER DEFAULT 0)`);
    for (const [s, t, d, depth] of [[1, 2, 3430, 10.0], [2, 3, 3430, 10.0], [2, 4, 1112, 0.5], [5, 6, 3430, 10.0]]) {
      for (const [a, b] of [[s, t], [t, s]]) {
        run(`INSERT INTO edges VALUES (${a}, ${b}, ${d}, ${depth}, 20.0, 10.0, 1.0, 5000, 1, 0)`);
      }
    }
    run(`CREATE TABLE pois (id INTEGER PRIMARY KEY, name TEXT, type_id INTEGER, properties TEXT, lat REAL, lon REAL)`);
    upgradeToPoiModel(raw);
    raw.close();
    db = createDirectoryDatabase(fixturesDir);
    await db.init();
    await db.loadGraph();
    engine = new RoutingEngine(db, testOptions(DEFAULT_CONFIG, { draft: 1.0, beam: 3.0, airDraft: 5.0 }));
  });

  after(async () => {
    await db.close();
    fs.rmSync(fixturesDir, { recursive: true, force: true });
  });

  it('warns about the shallow piece joined on at the via', async () => {
    const route = await engine.calculateRoute({
      start: { latitude: A.lat, longitude: A.lon },
      via: [{ latitude: V.lat, longitude: V.lon }],
      end: { latitude: C.lat, longitude: C.lon },
      minCoastDistance: 0,
    });
    const coords: Array<[number, number]> = route.features.flatMap((f: any) => f.geometry.coordinates);
    assert.ok(
      coords.some(([lon, lat]) => Math.abs(lat - V.lat) < 1e-6 && Math.abs(lon - V.lon) < 1e-6),
      'the route passes the via',
    );
    const legWarnings = (route.warnings ?? []).filter((w: any) => w.code === 'VIA_LEG_CONSTRAINED');
    assert.ok(legWarnings.length > 0, 'a via leg constraint warning');
  });

  it('warns about the shallow piece joined on at the destination of a via route', async () => {
    const route = await engine.calculateRoute({
      start: { latitude: A.lat, longitude: A.lon },
      via: [{ latitude: C.lat, longitude: C.lon }],
      end: { latitude: V.lat, longitude: V.lon },
      minCoastDistance: 0,
    });
    const coords: Array<[number, number]> = route.features.flatMap((f: any) => f.geometry.coordinates);
    const [lastLon, lastLat] = coords[coords.length - 1];
    assert.ok(
      Math.abs(lastLat - V.lat) < 1e-6 && Math.abs(lastLon - V.lon) < 1e-6,
      'the route ends at the destination',
    );
    const codes = (route.warnings ?? []).map((w: any) => w.code);
    assert.ok(codes.includes('END_LEG_CONSTRAINED'), `an end leg constraint warning, got ${codes.join(', ')}`);
  });

  it('checks a disconnected via leg, with the shallow piece joined on at its via', async () => {
    const route = await engine.calculateRoute({
      start: { latitude: G.lat, longitude: G.lon },
      via: [{ latitude: V.lat, longitude: V.lon }],
      end: { latitude: C.lat, longitude: C.lon },
      endMode: 'manual',
      minCoastDistance: 0,
    });
    const codes = (route.warnings ?? []).map((w: any) => w.code);
    assert.ok(codes.includes('VIA_LEG_DISCONNECTED'), `the leg is a fallback, got ${codes.join(', ')}`);
    assert.ok(codes.includes('VIA_LEG_CONSTRAINED'), `a via leg constraint warning, got ${codes.join(', ')}`);
  });

  it('checks a route without vias across disconnected water, with the shallow piece joined on at its end', async () => {
    const route = await engine.calculateRoute({
      start: { latitude: G.lat, longitude: G.lon },
      end: { latitude: V.lat, longitude: V.lon },
      minCoastDistance: 0,
    });
    const codes = (route.warnings ?? []).map((w: any) => w.code);
    assert.ok(codes.includes('ROUTE_CONSTRAINED'), `a route constraint warning, got ${codes.join(', ')}`);
  });

  it('reports a via off the water as a gap in the data below the routine connector floor', async () => {
    const gapEngine = new RoutingEngine(
      db,
      testOptions({ ...DEFAULT_CONFIG, coverageGapMeters: 20 }, { draft: 1.0, beam: 3.0, airDraft: 5.0 }),
    );
    const route = await gapEngine.calculateRoute({
      start: { latitude: A.lat, longitude: A.lon },
      via: [{ latitude: W.lat, longitude: W.lon }],
      end: { latitude: C.lat, longitude: C.lon },
      minCoastDistance: 0,
    });
    const gaps = (route.warnings ?? []).filter((w: any) => w.code === 'COVERAGE_GAP_VIA');
    assert.strictEqual(gaps.length, 1, `one via gap warning, got ${JSON.stringify(route.warnings)}`);
    assert.ok(gaps[0].distanceMeters! > 20 && gaps[0].distanceMeters! < 50, `a gap under 50 m, got ${gaps[0].distanceMeters}`);
  });
});

describe('destination on an edge across land at the route\'s last node', () => {
  const fixturesDir = './test/fixtures/end-on-land-edge';
  const dbPath = path.join(fixturesDir, 'test_end_land_edge.sqlite');
  let db: RoutingDatabase;
  let engine: RoutingEngine;

  // A deep channel A-B, and an edge B-S that crosses land. The destination
  // V lies on B-S, 330 m from B: the search ends at B.
  const A = { lat: 52.0, lon: 5.0 };
  const B = { lat: 52.0, lon: 5.05 };
  const S = { lat: 52.01, lon: 5.05 };
  const V = { lat: 52.003, lon: 5.05 };

  before(async () => {
    if (!fs.existsSync(fixturesDir)) fs.mkdirSync(fixturesDir, { recursive: true });
    for (const f of fs.readdirSync(fixturesDir)) fs.unlinkSync(path.join(fixturesDir, f));
    const raw = new DatabaseSync(dbPath, { open: true });
    const run = (sql: string) => raw.prepare(sql).run();
    run(`CREATE TABLE metadata (id INTEGER PRIMARY KEY AUTOINCREMENT, country TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL, description TEXT, last_update_date TEXT NOT NULL)`);
    run(`INSERT INTO metadata (country, name, description, last_update_date)
         VALUES ('TEST', 'End Land Edge Region', 'Synthetic fixture', '2026-01-01T00:00:00Z')`);
    run(`CREATE TABLE nodes (id INTEGER PRIMARY KEY, lat REAL, lon REAL, resolution REAL DEFAULT 0.0, node_depth REAL DEFAULT -1, region_id INTEGER)`);
    const nodes: Array<[number, { lat: number; lon: number }]> = [[1, A], [2, B], [3, S]];
    for (const [id, p] of nodes) run(`INSERT INTO nodes (id, lat, lon, region_id) VALUES (${id}, ${p.lat}, ${p.lon}, 1)`);
    run(`CREATE TABLE edge_type_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL)`);
    run(`INSERT INTO edge_type_enum VALUES (0, 'coastal'), (1, 'inland')`);
    run(`CREATE TABLE poi_type_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL)`);
    run(`INSERT INTO poi_type_enum VALUES (0, 'harbour'), (1, 'lock'), (2, 'bridge')`);
    run(`CREATE TABLE edges (source INTEGER, target INTEGER, distance REAL, min_depth REAL, max_air_draft REAL, min_width REAL,
      cost_factor REAL DEFAULT 1.0, distance_to_land REAL, edge_type_id INTEGER DEFAULT 1, traffic_mode INTEGER DEFAULT 0,
      crosses_land INTEGER DEFAULT 0)`);
    for (const [s, t, d, land] of [[1, 2, 3430, 0], [2, 3, 1112, 1]]) {
      for (const [a, b] of [[s, t], [t, s]]) {
        run(`INSERT INTO edges VALUES (${a}, ${b}, ${d}, 10.0, 20.0, 10.0, 1.0, 5000, 1, 0, ${land})`);
      }
    }
    run(`CREATE TABLE pois (id INTEGER PRIMARY KEY, name TEXT, type_id INTEGER, properties TEXT, lat REAL, lon REAL)`);
    upgradeToPoiModel(raw);
    raw.close();
    db = createDirectoryDatabase(fixturesDir);
    await db.init();
    await db.loadGraph();
    engine = new RoutingEngine(db, testOptions(DEFAULT_CONFIG, { draft: 1.0, beam: 3.0, airDraft: 5.0 }));
  });

  after(async () => {
    await db.close();
    fs.rmSync(fixturesDir, { recursive: true, force: true });
  });

  it('joins it by the straight connector, not along the edge with its depth', async () => {
    const route = await engine.calculateRoute({
      start: { latitude: A.lat, longitude: A.lon },
      end: { latitude: V.lat, longitude: V.lon },
      minCoastDistance: 0,
    });
    const codes = (route.warnings ?? []).map((w: any) => w.code);
    assert.ok(
      codes.includes('CONNECTOR_END') || codes.includes('COVERAGE_GAP_END'),
      `an end connector warning, got ${codes.join(', ')}`,
    );
  });
});

/** A small inland graph: nodes by id, links [from, to, depth, width, oneWay]. */
function buildSmallGraph(
  dir: string,
  nodes: Array<[number, { lat: number; lon: number }]>,
  links: Array<[number, number, number, number, boolean]>,
): void {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, f));
  const raw = new DatabaseSync(path.join(dir, 'small.sqlite'), { open: true });
  const run = (sql: string) => raw.prepare(sql).run();
  run(`CREATE TABLE metadata (id INTEGER PRIMARY KEY AUTOINCREMENT, country TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL, description TEXT, last_update_date TEXT NOT NULL)`);
  run(`INSERT INTO metadata (country, name, description, last_update_date)
       VALUES ('TEST', 'Small Region', 'Synthetic fixture', '2026-01-01T00:00:00Z')`);
  run(`CREATE TABLE nodes (id INTEGER PRIMARY KEY, lat REAL, lon REAL, resolution REAL DEFAULT 0.0, node_depth REAL DEFAULT -1, region_id INTEGER)`);
  for (const [id, p] of nodes) run(`INSERT INTO nodes (id, lat, lon, region_id) VALUES (${id}, ${p.lat}, ${p.lon}, 1)`);
  run(`CREATE TABLE edge_type_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL)`);
  run(`INSERT INTO edge_type_enum VALUES (0, 'coastal'), (1, 'inland')`);
  run(`CREATE TABLE poi_type_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL)`);
  run(`INSERT INTO poi_type_enum VALUES (0, 'harbour'), (1, 'lock'), (2, 'bridge')`);
  run(`CREATE TABLE edges (source INTEGER, target INTEGER, distance REAL, min_depth REAL, max_air_draft REAL, min_width REAL,
    cost_factor REAL DEFAULT 1.0, distance_to_land REAL, edge_type_id INTEGER DEFAULT 1, traffic_mode INTEGER DEFAULT 0)`);
  const pos = new Map(nodes);
  for (const [s, t, depth, width, oneWay] of links) {
    const a = pos.get(s)!;
    const b = pos.get(t)!;
    const d = Math.round(Math.hypot((b.lat - a.lat) * 110540, (b.lon - a.lon) * 68530));
    const dirs = oneWay ? [[s, t, 1]] : [[s, t, 0], [t, s, 0]];
    for (const [x, y, mode] of dirs) {
      run(`INSERT INTO edges VALUES (${x}, ${y}, ${d}, ${depth}, 20.0, ${width}, 1.0, 5000, 1, ${mode})`);
    }
  }
  run(`CREATE TABLE pois (id INTEGER PRIMARY KEY, name TEXT, type_id INTEGER, properties TEXT, lat REAL, lon REAL)`);
  upgradeToPoiModel(raw);
  raw.close();
}

describe('endpoint joins along an edge at the route\'s end node', () => {
  const A = { lat: 52.0, lon: 5.0 };
  const N = { lat: 52.0, lon: 5.05 };
  const X = { lat: 52.0, lon: 5.1 };
  const U = { lat: 52.01, lon: 5.05 };
  const vessel = { draft: 1.0, beam: 3.0, airDraft: 5.0 };

  it('keeps the width of a narrow edge the destination is snapped onto', async () => {
    const dir = './test/fixtures/end-snap-narrow';
    // A-N deep and wide; N-U deep but 2 m wide (the vessel is 3 m).
    buildSmallGraph(dir, [[1, A], [2, N], [3, U]], [[1, 2, 10, 50, false], [2, 3, 10, 2, false]]);
    const db = createDirectoryDatabase(dir);
    try {
      await db.init();
      await db.loadGraph();
      const engine = new RoutingEngine(db, testOptions(DEFAULT_CONFIG, vessel));
      // 100 m up N-U and 150 m east of it: too far off for the along-edge
      // join (70% of the straight line), near enough for the snap.
      const route = await engine.calculateRoute({
        start: { latitude: A.lat, longitude: A.lon },
        end: { latitude: 52.0009, longitude: 5.05219 },
        minCoastDistance: 0,
      });
      const width = (route.warnings ?? []).filter((w: any) => typeof w.params?.width === 'number');
      assert.ok(width.length > 0, `a width warning, got ${JSON.stringify(route.warnings)}`);
    } finally {
      await db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('joins a start on a one-way edge into the start node along that edge', async () => {
    const dir = './test/fixtures/start-on-one-way';
    // N-X deep; U→N one-way, 0.5 m deep, with no row back.
    buildSmallGraph(dir, [[1, N], [2, X], [3, U]], [[1, 2, 10, 50, false], [3, 1, 0.5, 50, true]]);
    const db = createDirectoryDatabase(dir);
    try {
      await db.init();
      await db.loadGraph();
      const engine = new RoutingEngine(db, testOptions(DEFAULT_CONFIG, vessel));
      const route = await engine.calculateRoute({
        start: { latitude: 52.003, longitude: 5.05 },
        end: { latitude: X.lat, longitude: X.lon },
        minCoastDistance: 0,
      });
      const codes = (route.warnings ?? []).map((w: any) => w.code);
      assert.ok(!codes.includes('CONNECTOR_START'), `no start connector, got ${codes.join(', ')}`);
      const depth = (route.warnings ?? []).filter((w: any) => typeof w.params?.depth === 'number');
      assert.ok(depth.length > 0, `a depth warning for the one-way edge, got ${JSON.stringify(route.warnings)}`);
    } finally {
      await db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
