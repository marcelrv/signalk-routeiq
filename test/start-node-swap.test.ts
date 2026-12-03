import * as fs from 'fs';
import * as path from 'path';
import assert from 'node:assert';
import { after, before, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { RoutingDatabase } from 'routeiq-core';
import { createDirectoryDatabase } from '../dist-tsc/data-dir.js';
import { RouteSearchError, RoutingEngine } from 'routeiq-core';
import { DEFAULT_CONFIG } from '../dist-tsc/types.js';
import { upgradeToPoiModel } from './poi-model-fixture.js';
import { testOptions } from './engine-helper.js';

// The start node's "better depth" swap. When every edge from the nearest
// node toward the destination is too shallow, astarSearch looks within 2 km
// for a node with a deep edge and starts there instead. It used to take the
// nearest such node blindly: from a harbour whose only exit is a little too
// shallow it jumped to a tiny island of deep water (in the field, a stray
// user-edit), every bounding box failed, and the user got "graph is
// connected but A* could not find a path".
//
//   I1 (51.996, 5.000) == I2 (51.993, 5.000)    island, deep, unconnected
//
//   H (52.000, 5.000) -- 2.0 m -- K (52.000, 5.010) ====== D (52.000, 5.050)
//   harbour (start)    shallow     channel end      deep    destination
//
//   M (52.003, 5.000) ====== deep ====== far loop to D (only in "other water")
//
// Draft 1.9 + safetyMarginDraft 0.2 needs 2.1 m, so H's only exit is shallow.
// I1 (445 m) is the nearest deep node but leads nowhere; K (686 m) is deep
// but H reaches it along the channel anyway. Neither is a better start: the
// route has to start at H and carry a depth warning for H-K.

const H = { lat: 52.0, lon: 5.0 };
const K = { lat: 52.0, lon: 5.01 };
const D = { lat: 52.0, lon: 5.05 };
const I1 = { lat: 51.996, lon: 5.0 };
const I2 = { lat: 51.993, lon: 5.0 };
// "Other water": M, ~340 m north of H, joins D only by a loop far longer than
// the 4 km the swap looks along the waterway, so H does not lead into it.
// Slightly west, so a deep H-M edge does not point toward D (which would keep H).
const M = { lat: 52.003, lon: 4.998 };
const M2 = { lat: 52.03, lon: 5.0 };
const M3 = { lat: 52.03, lon: 5.05 };

// West of H, for the destination case: H's only way out is shallow H-Y.
const Y = { lat: 52.0, lon: 4.995 };

const NODE_H = 1, NODE_K = 2, NODE_D = 3, NODE_I1 = 4, NODE_I2 = 5;
const NODE_M = 6, NODE_M2 = 7, NODE_M3 = 8, NODE_Y = 9;

// Deep water nearer than M (~260 m from H) that reaches D only across land:
// C == deep == C2 ~~ land ~~ D.
const C = { lat: 51.998, lon: 4.998 };
const C2 = { lat: 51.99, lon: 4.99 };
const NODE_C = 10, NODE_C2 = 11;
const W = { lat: 51.995, lon: 5.005 };
const NODE_W = 12;
const Y2 = { lat: 52.0015, lon: 4.99 };
const Y3 = { lat: 52.0015, lon: 5.005 };
const NODE_Y2 = 13, NODE_Y3 = 14;
// For the one-way approach from outside the end's reach: B→A enters it (B
// reaches H only by ~2450 m, beyond the 2 km reach) and crosses the line
// from H north to N.
const A = { lat: 52.0, lon: 4.99 };
const B = { lat: 52.01, lon: 5.01 };
const N = { lat: 52.008, lon: 5.0 };
const NODE_A = 15, NODE_B = 16, NODE_N = 17;
const BF = { lat: 52.03, lon: 5.03 };
const V = { lat: 52.005, lon: 5.0 };
const NODE_BF = 18, NODE_V = 19;
// East of H, toward D: the far end of a deep edge from H that A* may not take.
const Z = { lat: 52.0005, lon: 5.004 };
const NODE_Z = 20;
// With crossedFar: Y3 moved east, beyond the end's 2 km reach.
const Y3F = { lat: 52.0015, lon: 5.02 };

interface FixtureOptions {
  /** Deep water M joined to D by a long loop. */
  otherWater?: boolean;
  /** A land-crossing edge H-M (needs otherWater). */
  landToOtherWater?: boolean;
  /** K-H one-way K→H, plus shallow H-Y: H is reached from K but does not lead to it. */
  oneWayApproach?: boolean;
  /** Deep C-C2, nearer than M, joined to D only by a land-crossing edge C2-D. */
  landLockedDeep?: boolean;
  /** H's only edge is deep and runs west, away from D, to Y; Y reaches K by W. */
  deepExitAway?: boolean;
  /** Besides shallow H-K: deep H-Y-W-K, and deep Y-Y2-Y3 running across the line from H to M. */
  crossedDeep?: boolean;
  /** As crossedDeep, but H-Y is shallow too: every way into H is shallow. */
  shallowIntoH?: boolean;
  /** No H-K: H's only sailable edge is shallow H-Y, away from D (with landToOtherWater, a deep H-M across land, also away). */
  shallowExitAway?: boolean;
  /** No K-D or H-K: D-B deep, one-way deep B→A, shallow A-H; deep N joined to D by a loop, the line H-N crossing B→A. */
  enteringOneWay?: boolean;
  /** With enteringOneWay: the one-way approach starts at BF, ~4 km from H (outside the reach's circle), not at B. */
  enteringFar?: boolean;
  /** With enteringOneWay: B→A runs as B→V→A, V on the line from H to N (it touches the line, no segment crosses it). */
  enteringViaLine?: boolean;
  /** Besides shallow H-K: a deep edge H→Z toward D that A* may not take, across land or stored one-way the other way. */
  deepTowardDest?: 'land' | 'reverse';
  /** With crossedDeep: Y3 lies beyond the end's reach, Y2→Y3 is deep but Y3→Y2 shallow. */
  crossedFar?: boolean;
}

function metres(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 6371000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function buildFixture(dir: string, opts: FixtureOptions = {}): void {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, f));

  const raw = new DatabaseSync(path.join(dir, 'start_swap.sqlite'), { open: true });
  const run = (sql: string, params: any[] = []) => raw.prepare(sql).run(...params);
  run(`CREATE TABLE metadata (
    id INTEGER PRIMARY KEY AUTOINCREMENT, country TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL, description TEXT, last_update_date TEXT NOT NULL
  )`);
  run(`INSERT INTO metadata (country, name, description, last_update_date)
       VALUES ('TEST', 'Start Swap Region', 'Synthetic fixture', '2026-01-01T00:00:00Z')`);
  run(`CREATE TABLE nodes (id INTEGER PRIMARY KEY, lat REAL, lon REAL, resolution REAL DEFAULT 0.0, node_depth REAL DEFAULT -1, region_id INTEGER)`);
  run(`CREATE TABLE edge_type_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL)`);
  run(`INSERT INTO edge_type_enum VALUES (0, 'coastal'), (1, 'inland')`);
  run(`CREATE TABLE poi_type_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL)`);
  run(`INSERT INTO poi_type_enum VALUES (0, 'harbour'), (1, 'lock'), (2, 'bridge')`);
  run(`CREATE TABLE edges (
    source INTEGER, target INTEGER, distance REAL,
    min_depth REAL, max_air_draft REAL, min_width REAL,
    cost_factor REAL DEFAULT 1.0, distance_to_land REAL,
    edge_type_id INTEGER DEFAULT 1, traffic_mode INTEGER DEFAULT 0,
    crosses_land INTEGER DEFAULT 0
  )`);
  run(`CREATE TABLE pois (id INTEGER PRIMARY KEY, name TEXT, type_id INTEGER, properties TEXT, lat REAL, lon REAL)`);

  const nodes: Array<[number, { lat: number; lon: number }]> = [
    [NODE_H, H], [NODE_K, K], [NODE_D, D], [NODE_I1, I1], [NODE_I2, I2],
  ];
  // [from, to, depth, flags]. Both directions unless oneWay; inland
  // (edge_type_id 1) so the coastal distance rule never applies — depth is
  // the only constraint in play.
  type Link = [number, number, number, { oneWay?: boolean; land?: boolean; trafficMode?: number; backDepth?: number }?];
  const links: Link[] = [[NODE_I1, NODE_I2, 10.0]];
  if (!opts.enteringOneWay) links.push([NODE_K, NODE_D, 10.0]);
  if (opts.enteringOneWay) {
    const from = opts.enteringFar ? NODE_BF : NODE_B;
    nodes.push([NODE_A, A], [from, opts.enteringFar ? BF : B], [NODE_N, N], [NODE_M2, M2], [NODE_M3, M3]);
    links.push([NODE_D, from, 10.0], [NODE_A, NODE_H, 2.0]);
    if (opts.enteringViaLine) {
      nodes.push([NODE_V, V]);
      links.push([from, NODE_V, 10.0, { oneWay: true }], [NODE_V, NODE_A, 10.0, { oneWay: true }]);
    } else {
      links.push([from, NODE_A, 10.0, { oneWay: true }]);
    }
    links.push(
      [NODE_N, NODE_M2, 10.0], [NODE_M2, NODE_M3, 10.0], [NODE_M3, NODE_D, 10.0],
    );
  } else if (opts.crossedDeep) {
    nodes.push([NODE_Y, Y], [NODE_W, W], [NODE_Y2, Y2], [NODE_Y3, opts.crossedFar ? Y3F : Y3]);
    links.push(
      [NODE_H, NODE_K, 2.0],
      [NODE_H, NODE_Y, opts.shallowIntoH ? 2.0 : 10.0], [NODE_Y, NODE_W, 10.0], [NODE_W, NODE_K, 10.0],
      [NODE_Y, NODE_Y2, 10.0], [NODE_Y2, NODE_Y3, 10.0, opts.crossedFar ? { backDepth: 2.0 } : undefined],
    );
  } else if (opts.deepExitAway) {
    nodes.push([NODE_Y, Y], [NODE_W, W]);
    links.push([NODE_H, NODE_Y, 10.0], [NODE_Y, NODE_W, 10.0], [NODE_W, NODE_K, 10.0]);
  } else if (opts.shallowExitAway) {
    nodes.push([NODE_Y, Y]);
    links.push([NODE_H, NODE_Y, 2.0]);
  } else if (opts.oneWayApproach) {
    nodes.push([NODE_Y, Y]);
    links.push([NODE_K, NODE_H, 2.0, { oneWay: true }], [NODE_H, NODE_Y, 2.0]);
  } else {
    links.push([NODE_H, NODE_K, 2.0]);
  }
  if (opts.deepTowardDest) {
    nodes.push([NODE_Z, Z]);
    links.push(
      opts.deepTowardDest === 'land'
        ? [NODE_H, NODE_Z, 10.0, { land: true }]
        : [NODE_H, NODE_Z, 10.0, { oneWay: true, trafficMode: 2 }],
    );
  }
  if (opts.otherWater) {
    nodes.push([NODE_M, M], [NODE_M2, M2], [NODE_M3, M3]);
    links.push([NODE_M, NODE_M2, 10.0], [NODE_M2, NODE_M3, 10.0], [NODE_M3, NODE_D, 10.0]);
    if (opts.landToOtherWater) links.push([NODE_H, NODE_M, 10.0, { land: true }]);
  }
  if (opts.landLockedDeep) {
    nodes.push([NODE_C, C], [NODE_C2, C2]);
    links.push([NODE_C, NODE_C2, 10.0], [NODE_C2, NODE_D, 10.0, { land: true }]);
  }
  const pos = new Map(nodes);
  for (const [id, p] of nodes) {
    run(`INSERT INTO nodes (id, lat, lon, region_id) VALUES (?, ?, ?, 1)`, [id, p.lat, p.lon]);
  }
  for (const [a, b, depth, flags] of links) {
    const dist = metres(pos.get(a)!, pos.get(b)!);
    const dirs = flags?.oneWay ? [[a, b]] : [[a, b], [b, a]];
    for (const [s, t] of dirs) {
      run(
        `INSERT INTO edges (source, target, distance, min_depth, max_air_draft, min_width, cost_factor, distance_to_land, edge_type_id, traffic_mode, crosses_land)
         VALUES (?, ?, ?, ?, 20.0, 50.0, 1.0, 5000, 1, ?, ?)`,
        [s, t, dist, s === b && flags?.backDepth !== undefined ? flags.backDepth : depth, flags?.trafficMode ?? 0, flags?.land ? 1 : 0],
      );
    }
  }
  upgradeToPoiModel(raw);
  raw.close();
}

function makeEngine(db: RoutingDatabase): RoutingEngine {
  const engine = new RoutingEngine(db, testOptions({
    ...DEFAULT_CONFIG,
    safetyMarginDraft: 0.2,
    lineOfSightSearchRadius: 0,
  }, { draft: 1.9, beam: 3.6, airDraft: 16 }));
  return engine;
}

const request = {
  start: { latitude: H.lat, longitude: H.lon },
  end: { latitude: D.lat, longitude: D.lon },
  minCoastDistance: 0,
};

/** Whether a route vertex sits on `p` (to ~1 m). */
function passes(route: any, p: { lat: number; lon: number }): boolean {
  return route.features.some((f: any) =>
    (f.geometry?.coordinates ?? []).some(
      ([lon, lat]: [number, number]) => Math.abs(lat - p.lat) < 1e-5 && Math.abs(lon - p.lon) < 1e-5,
    ),
  );
}

describe('start-node better-depth swap', () => {
  const dir = './test/fixtures/start-node-swap';
  let db: RoutingDatabase;

  before(async () => {
    buildFixture(dir);
    db = createDirectoryDatabase(dir);
    await db.init();
    await db.loadGraph();
  });

  after(async () => {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('routes a slightly shallow harbour exit with a depth warning instead of jumping to an island', async () => {
    const route = await makeEngine(db).calculateRoute(request);
    assert.ok(passes(route, H), 'the route starts at the harbour node');
    assert.ok(passes(route, K), 'the route sails the shallow channel H-K');
    assert.ok(!passes(route, I1) && !passes(route, I2), 'the route never touches the island');
    const depth = (route.warnings ?? []).find(
      (w: any) => w.type === 'via_constrained' && /depth/.test(w.message),
    );
    assert.ok(depth, `expected a shallow-depth warning, got ${JSON.stringify(route.warnings)}`);
  });

  it('retries from the nearest node when a swapped start still leads nowhere', async () => {
    // Defeat the island check so the swap lands on I1 again, as it did
    // before: the search from there fails and must be redone from H.
    const anyDb = db as any;
    const orig = anyDb.leadsAnywhere;
    anyDb.leadsAnywhere = () => true;
    const engine = makeEngine(db) as any;
    const origLocal = engine.localGraphReach.bind(engine);
    engine.localGraphReach = async () => new Set<number>();
    try {
      const route = await engine.calculateRoute(request);
      assert.ok(passes(route, H) && passes(route, K), 'the retry routes from the harbour node');
      assert.ok(!passes(route, I1), 'the route never touches the island');
    } finally {
      anyDb.leadsAnywhere = orig;
      engine.localGraphReach = origLocal;
    }
  });

  it('puts the last A* error in the final "No route found" message', async () => {
    const engine = makeEngine(db) as any;
    engine.astarSearch = async () => {
      throw RouteSearchError.create('NO_PATH', { reason: 'start_outside_box' }, 'en');
    };
    await assert.rejects(engine.calculateRoute(request), (e: Error) => {
      assert.match(e.message, /graph is connected but A\* could not find a path/);
      assert.match(e.message, /Last search error: Start node is outside the routing bounding box/);
      return true;
    });
  });

  it('lets an unexpected (non-A*) error propagate instead of widening the box', async () => {
    const engine = makeEngine(db) as any;
    let calls = 0;
    engine.pathViolationMeters = async () => {
      calls++;
      throw new TypeError('synthetic bug');
    };
    await assert.rejects(engine.calculateRoute(request), /synthetic bug/);
    assert.strictEqual(calls, 1, 'no retry with a wider box after a bug');
  });

  it('keeps a route already found when a later, wider box hits a bug', async () => {
    const engine = makeEngine(db) as any;
    let calls = 0;
    // The first box finds a penalized route (so the box widens); the
    // second attempt then hits a bug. The first route must survive.
    engine.pathViolationMeters = async () => {
      calls++;
      if (calls === 1) return 100;
      throw new TypeError('synthetic bug');
    };
    const route = await engine.calculateRoute(request);
    assert.ok(passes(route, H), 'the route from the first box is returned');
    assert.strictEqual(calls, 2);
  });

  it('keeps a route already found when a wider box fails to load a region', async () => {
    const engine = makeEngine(db) as any;
    const anyDb = db as any;
    const origEnsure = anyDb.ensureRegionsForBbox;
    let loads = 0;
    anyDb.ensureRegionsForBbox = async () => {
      loads++;
      if (loads > 1) throw new Error('synthetic load failure');
    };
    // A penalized first route makes the box widen; the wider box's
    // region load then fails.
    engine.pathViolationMeters = async () => 100;
    try {
      const route = await engine.calculateRoute(request);
      assert.ok(passes(route, H), 'the route from the first box is returned');
      assert.strictEqual(loads, 2);
    } finally {
      anyDb.ensureRegionsForBbox = origEnsure;
    }
  });

  it('puts the last A* error in the message of a route with via points', async () => {
    const engine = makeEngine(db) as any;
    engine.astarSearch = async () => {
      throw RouteSearchError.create('NO_PATH', { reason: 'start_outside_box' }, 'en');
    };
    const viaRequest = { ...request, via: [{ latitude: K.lat, longitude: K.lon }] };
    await assert.rejects(engine.calculateRoute(viaRequest), (e: Error) => {
      assert.match(e.message, /No route found to destination/);
      assert.match(e.message, /Last search error: Start node is outside the routing bounding box/);
      return true;
    });
  });
});

describe('start-node better-depth swap into other water', () => {
  const dir = './test/fixtures/start-node-swap-other';
  let db: RoutingDatabase;

  before(async () => {
    buildFixture(dir, { otherWater: true });
    db = createDirectoryDatabase(dir);
    await db.init();
    await db.loadGraph();
  });

  after(async () => {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('still swaps to deep water the harbour does not lead into nearby', async () => {
    const route = await makeEngine(db).calculateRoute(request);
    assert.ok(passes(route, M), 'the route starts in the other, deep water at M');
    assert.ok(!passes(route, I1), 'the route never touches the island');
  });
});

for (const variant of [
  { kind: 'land' as const, name: 'across land' },
  { kind: 'reverse' as const, name: 'stored one-way the other way' },
]) {
  describe(`start-node better-depth swap with a deep edge toward the destination ${variant.name}`, () => {
    const dir = `./test/fixtures/start-node-swap-toward-${variant.kind}`;
    let db: RoutingDatabase;

    before(async () => {
      buildFixture(dir, { otherWater: true, deepTowardDest: variant.kind });
      db = createDirectoryDatabase(dir);
      await db.init();
      await db.loadGraph();
    });

    after(async () => {
      await db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('does not keep the shallow start for an edge A* may not take', async () => {
      const route = await makeEngine(db).calculateRoute(request);
      assert.ok(passes(route, M), 'the route starts in the other, deep water at M');
      assert.ok(!passes(route, Z), 'the route does not take H→Z');
    });
  });
}

describe('start-node better-depth swap with a deep exit away from the destination', () => {
  const dir = './test/fixtures/start-node-swap-away';
  let db: RoutingDatabase;

  before(async () => {
    buildFixture(dir, { otherWater: true, deepExitAway: true });
    db = createDirectoryDatabase(dir);
    await db.init();
    await db.loadGraph();
  });

  after(async () => {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the start on its deep exit, not on other water across land', async () => {
    const route = await makeEngine(db).calculateRoute(request);
    assert.ok(passes(route, Y), 'the route leaves the harbour by its own exit at Y');
    assert.ok(!passes(route, M), 'the route does not start in the other water at M');
  });
});

describe('start-node better-depth swap across water the start already reaches', () => {
  const dir = './test/fixtures/start-node-swap-crossed';
  let db: RoutingDatabase;

  before(async () => {
    buildFixture(dir, { otherWater: true, crossedDeep: true });
    db = createDirectoryDatabase(dir);
    await db.init();
    await db.loadGraph();
  });

  after(async () => {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not swap to water whose straight line crosses deep water the harbour reaches', async () => {
    const route = await makeEngine(db).calculateRoute(request);
    assert.ok(!passes(route, M), 'the route does not start in the other water at M');
    assert.ok(passes(route, Y), 'the route leaves by its own deep exit at Y');
  });
});

describe('end-node better-depth swap across water the end already reaches', () => {
  const dir = './test/fixtures/start-node-swap-crossed-end';
  let db: RoutingDatabase;

  before(async () => {
    buildFixture(dir, { otherWater: true, crossedDeep: true, shallowIntoH: true });
    db = createDirectoryDatabase(dir);
    await db.init();
    await db.loadGraph();
  });

  after(async () => {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not move a shallow destination across deep water that leads to it', async () => {
    const route = await makeEngine(db).calculateRoute({
      start: { latitude: D.lat, longitude: D.lon },
      end: { latitude: H.lat, longitude: H.lon },
      minCoastDistance: 0,
    });
    assert.ok(!passes(route, M), 'the route does not end in the other water at M');
    assert.ok(passes(route, H), 'the route reaches the destination node');
    // H is the destination itself: a search that ended at H needs no line to it.
    const endLines = (route.warnings ?? []).filter((w: any) => /^(CONNECTOR|COVERAGE_GAP)_END$/.test(w.code));
    assert.deepStrictEqual(endLines, [], 'the search ended at H, not at a node beside it');
  });
});

describe('end-node better-depth swap past deep water that leads away from the end', () => {
  const dir = './test/fixtures/start-node-swap-crossed-far';
  let db: RoutingDatabase;

  before(async () => {
    buildFixture(dir, { otherWater: true, crossedDeep: true, shallowIntoH: true, crossedFar: true });
    db = createDirectoryDatabase(dir);
    await db.init();
    await db.loadGraph();
  });

  after(async () => {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('moves the destination across water whose only way toward it is shallow', async () => {
    const route = await makeEngine(db).calculateRoute({
      start: { latitude: D.lat, longitude: D.lon },
      end: { latitude: H.lat, longitude: H.lon },
      minCoastDistance: 0,
    });
    assert.ok(passes(route, M), 'the route ends in the deep water at M');
  });
});

describe('start-node better-depth swap past a land-crossing edge', () => {
  const dir = './test/fixtures/start-node-swap-land';
  let db: RoutingDatabase;

  before(async () => {
    buildFixture(dir, { otherWater: true, landToOtherWater: true });
    db = createDirectoryDatabase(dir);
    await db.init();
    await db.loadGraph();
  });

  after(async () => {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not count an edge across land as the harbour leading into the other water', async () => {
    const route = await makeEngine(db).calculateRoute(request);
    assert.ok(passes(route, M), 'the route starts in the other, deep water at M');
  });
});

describe('start-node better-depth swap with only a land-crossing deep exit', () => {
  const dir = './test/fixtures/start-node-swap-land-exit';
  let db: RoutingDatabase;

  before(async () => {
    buildFixture(dir, { otherWater: true, landToOtherWater: true, shallowExitAway: true });
    db = createDirectoryDatabase(dir);
    await db.init();
    await db.loadGraph();
  });

  after(async () => {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not take an edge across land for the deep way out', async () => {
    const route = await makeEngine(db).calculateRoute(request);
    assert.ok(passes(route, M), 'the route starts in the other, deep water at M');
    // A start swapped to M is joined from H by a reported line; a search
    // from H over the land edge H-M would report none.
    assert.ok(
      (route.warnings ?? []).some((w: any) => /^(CONNECTOR|COVERAGE_GAP)_START$/.test(w.code)),
      'the search started at M, joined from H by a connector',
    );
  });
});

describe('start-node better-depth swap past deep water that leads on only across land', () => {
  const dir = './test/fixtures/start-node-swap-landlocked';
  let db: RoutingDatabase;

  before(async () => {
    buildFixture(dir, { otherWater: true, landLockedDeep: true });
    db = createDirectoryDatabase(dir);
    await db.init();
    await db.loadGraph();
  });

  after(async () => {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not count an edge across land as leading somewhere', async () => {
    // C is the nearest deep node and reaches D, but only across land, which
    // A* never sails. Taking it failed the search and fell back to the
    // shallow H-K route; the usable deep water at M is the better start.
    const route = await makeEngine(db).calculateRoute(request);
    assert.ok(passes(route, M), 'the route starts in the other, deep water at M');
    assert.ok(!passes(route, C) && !passes(route, C2), 'the route never touches the land-locked water');
  });
});

describe('end-node better-depth swap with a one-way approach', () => {
  // Routing D → H: H's only outgoing edge (H-Y) is shallow, so the end swap
  // looks for a deeper node. K leads into H (one-way K→H) though H does not
  // lead to K, so a forward-only check let the swap end the route at K and
  // drop the shallow K→H approach from it.
  const dir = './test/fixtures/start-node-swap-oneway';
  let db: RoutingDatabase;

  before(async () => {
    buildFixture(dir, { oneWayApproach: true });
    db = createDirectoryDatabase(dir);
    await db.init();
    await db.loadGraph();
  });

  after(async () => {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the shallow approach into the destination, with a depth warning', async () => {
    const route = await makeEngine(db).calculateRoute({
      start: { latitude: D.lat, longitude: D.lon },
      end: { latitude: H.lat, longitude: H.lon },
      minCoastDistance: 0,
    });
    assert.ok(passes(route, K) && passes(route, H), 'the route ends at H via the K→H approach');
    assert.ok(!passes(route, I1), 'the route never touches the island');
    const depth = (route.warnings ?? []).find(
      (w: any) => w.type === 'via_constrained' && /depth/.test(w.message),
    );
    assert.ok(depth, `expected a shallow-depth warning, got ${JSON.stringify(route.warnings)}`);
  });
});

describe('end-node better-depth swap across a one-way approach from outside the reach', () => {
  // Routing D → H: H's only edges are shallow (A-H). The deep one-way B→A
  // leads to H, but B is beyond the end's 2 km reach, so only the edge
  // entering the reach shows that water. The straight line from H to the
  // deep node N crosses B→A: swapping to N would replace that approach with
  // an unchecked line.
  const dir = './test/fixtures/start-node-swap-entering';
  let db: RoutingDatabase;

  before(async () => {
    buildFixture(dir, { enteringOneWay: true });
    db = createDirectoryDatabase(dir);
    await db.init();
    await db.loadGraph();
  });

  after(async () => {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not move the destination across a one-way edge that enters its reach', async () => {
    const route = await makeEngine(db).calculateRoute({
      start: { latitude: D.lat, longitude: D.lon },
      end: { latitude: H.lat, longitude: H.lon },
      minCoastDistance: 0,
    });
    assert.ok(!passes(route, N), 'the route does not end at N');
    assert.ok(passes(route, B) && passes(route, A) && passes(route, H), 'the route ends at H via B→A');
    const endLines = (route.warnings ?? []).filter((w: any) => /^(CONNECTOR|COVERAGE_GAP)_END$/.test(w.code));
    assert.deepStrictEqual(endLines, [], 'the search ended at H, not at a node beside it');
  });
});

for (const variant of [
  {
    name: 'that starts far outside the reach',
    opts: { enteringFar: true },
    from: BF,
    dir: './test/fixtures/start-node-swap-entering-far',
  },
  {
    name: 'that meets the line at a vertex',
    opts: { enteringViaLine: true },
    from: B,
    dir: './test/fixtures/start-node-swap-entering-vertex',
  },
]) {
  describe(`end-node better-depth swap across a one-way approach ${variant.name}`, () => {
    let db: RoutingDatabase;

    before(async () => {
      buildFixture(variant.dir, { enteringOneWay: true, ...variant.opts });
      db = createDirectoryDatabase(variant.dir);
      await db.init();
      await db.loadGraph();
    });

    after(async () => {
      await db.close();
      fs.rmSync(variant.dir, { recursive: true, force: true });
    });

    it('does not move the destination across it', async () => {
      const route = await makeEngine(db).calculateRoute({
        start: { latitude: D.lat, longitude: D.lon },
        end: { latitude: H.lat, longitude: H.lon },
        minCoastDistance: 0,
      });
      assert.ok(!passes(route, N), 'the route does not end at N');
      assert.ok(passes(route, variant.from) && passes(route, A) && passes(route, H), 'the route ends at H via the approach');
      const endLines = (route.warnings ?? []).filter((w: any) => /^(CONNECTOR|COVERAGE_GAP)_END$/.test(w.code));
      assert.deepStrictEqual(endLines, [], 'the search ended at H, not at a node beside it');
    });

    it('looks for approaches in a box that holds the whole reach circle', async () => {
      const boxes: number[][] = [];
      const real = db.getEdgesInBBox.bind(db);
      (db as any).getEdgesInBBox = (minLat: number, minLon: number, maxLat: number, maxLon: number, ...rest: any[]) => {
        const c = { lat: (minLat + maxLat) / 2, lon: (minLon + maxLon) / 2 };
        if (metres(c, H) < 1) boxes.push([minLat, minLon, maxLat, maxLon]);
        return (real as any)(minLat, minLon, maxLat, maxLon, ...rest);
      };
      try {
        await makeEngine(db).calculateRoute({
          start: { latitude: D.lat, longitude: D.lon },
          end: { latitude: H.lat, longitude: H.lon },
          minCoastDistance: 0,
        });
      } finally {
        (db as any).getEdgesInBBox = real;
      }
      assert.ok(boxes.length > 0, 'the approach box around H was asked for');
      // Points 2 km (the end's reach) from H, every degree of bearing.
      const R = 6371000;
      const rad = (d: number) => (d * Math.PI) / 180;
      const deg = (r: number) => (r * 180) / Math.PI;
      const a = 2000 / R;
      for (const [minLat, minLon, maxLat, maxLon] of boxes) {
        for (let b = 0; b < 360; b++) {
          const lat1 = rad(H.lat);
          const lat2 = Math.asin(Math.sin(lat1) * Math.cos(a) + Math.cos(lat1) * Math.sin(a) * Math.cos(rad(b)));
          const lon2 = rad(H.lon) + Math.atan2(Math.sin(rad(b)) * Math.sin(a) * Math.cos(lat1), Math.cos(a) - Math.sin(lat1) * Math.sin(lat2));
          const p = { lat: deg(lat2), lon: deg(lon2) };
          assert.ok(p.lat >= minLat && p.lat <= maxLat && p.lon >= minLon && p.lon <= maxLon, `bearing ${b}° lies in the box`);
        }
      }
    });
  });
}
