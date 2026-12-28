/**
 * A point off the water is snapped to water this boat can use (B-10).
 *
 * The main water runs east-west along 52.000, deep and open:
 * M0 (lon 5.00) .. M6 (lon 5.06). The west town T lies ~670 m north of M0,
 * the east town U ~670 m north of M5. Each town has a small canal ~80 m south
 * of it (C1-C2), joined to the main water by one edge at each end. Depending
 * on the fixture the canal itself, or only those two edges, is too low,
 * shallow or narrow for the boat.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import assert from 'node:assert';
import { after, before, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_ENGINE_OPTIONS,
  DEFAULT_REQUEST_LIMITS,
  RouteFailure,
  RoutingDatabase,
  RoutingEngine,
  validateRouteRequest,
  type EngineOptions,
  type RouteResult,
  type RoutingRequest,
  type TideHeightProvider,
} from 'routeiq-core';
import { directoryDatabaseOptions } from '../dist-tsc/data-dir.js';
import { upgradeToPoiModel } from './poi-model-fixture.js';
import { labelUsableComponents } from '../packages/routeiq-core/dist/usable-snap.js';

type Point = { latitude: number; longitude: number };
const at = (latitude: number, longitude: number): Point => ({ latitude, longitude });
/** A point the request lets move. */
const marked = (p: Point): Point & { snap: 'usable' } => ({ ...p, snap: 'usable' });

const M = [0, 1, 2, 3, 4, 5, 6].map(i => at(52.0, 5.0 + i / 100));
/** ~670 m from the main water, ~80 m from the town canal. */
const PLAIN_T = at(52.006, 5.0);
const T = marked(PLAIN_T);
/** ~33 m from the town canal. */
const T33 = at(52.0056, 5.0);
const PLAIN_U = at(52.006, 5.05);
const U = marked(PLAIN_U);
const WEST = { c1: at(52.0053, 4.999), c2: at(52.0053, 5.004), m1: 0, m2: 1 };
const EAST = { c1: at(52.0053, 5.049), c2: at(52.0053, 5.054), m1: 5, m2: 6 };

type Limit = 'air' | 'depth' | 'width';
const TOO_SMALL: Record<Limit, number> = { air: 2.0, depth: 0.5, width: 2.0 };
const VESSEL = {
  draft: 1.2,
  beam: 3.5,
  airDraft: 3.0,
  safetyMarginDraft: 0,
  safetyMarginBeam: 0,
  safetyMarginAirDraft: 0,
};

interface Fixture {
  limit?: Limit;
  /** What is too small: the town canal itself, or only its two ways out. */
  where?: 'canal' | 'exits';
  towns?: Array<typeof WEST>;
  /** A bridge span between T and M0, on no edge. */
  bridge?: boolean;
}

function metres(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  return 6371000 * Math.hypot(
    (b.latitude - a.latitude) * rad,
    (b.longitude - a.longitude) * rad * Math.cos(a.latitude * rad),
  );
}

interface Link {
  /** What is too small for the boat on this edge. */
  small?: Limit;
  /** Sailable from the first node to the second only. */
  oneWay?: boolean;
  /** Crosses land: never sailable. */
  land?: boolean;
}
/** Nodes by id, and the edges between them: [from, to, what]. */
interface GraphFile {
  nodes: Record<number, Point>;
  links: Array<[number, number, Link?]>;
  bridge?: Point;
}

/** The file's coverage: the box around its nodes. */
function boundsOf(nodes: Record<number, Point>): string {
  const lats = Object.values(nodes).map(p => p.latitude);
  const lons = Object.values(nodes).map(p => p.longitude);
  return JSON.stringify({
    min_lat: Math.min(...lats), min_lon: Math.min(...lons), max_lat: Math.max(...lats), max_lon: Math.max(...lons),
  });
}

function writeGraph(file: string, region: string, { nodes, links, bridge }: GraphFile): void {
  const raw = new DatabaseSync(file);
  raw.exec(`CREATE TABLE metadata (id INTEGER PRIMARY KEY AUTOINCREMENT, country TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL, description TEXT, last_update_date TEXT NOT NULL, bounding_box TEXT);
    INSERT INTO metadata (country, name, description, last_update_date, bounding_box)
      VALUES ('${region}', 'Usable snap ${region}', 'Synthetic fixture', '2026-01-01T00:00:00Z', '${boundsOf(nodes)}');
    CREATE TABLE nodes (id INTEGER PRIMARY KEY, lat REAL, lon REAL, resolution REAL DEFAULT 0.0, node_depth REAL DEFAULT -1, region_id INTEGER);
    CREATE TABLE edge_type_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL);
    INSERT INTO edge_type_enum VALUES (0, 'coastal'), (1, 'inland');
    CREATE TABLE poi_type_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL);
    INSERT INTO poi_type_enum VALUES (0, 'harbour'), (1, 'lock'), (2, 'bridge'), (6, 'bridge_span');
    CREATE TABLE edges (source INTEGER, target INTEGER, distance REAL, min_depth REAL, max_air_draft REAL, min_width REAL,
      cost_factor REAL DEFAULT 1.0, distance_to_land REAL, edge_type_id INTEGER DEFAULT 1, traffic_mode INTEGER DEFAULT 0,
      crosses_land INTEGER DEFAULT 0);
    CREATE TABLE pois (id INTEGER PRIMARY KEY, name TEXT, type_id INTEGER, properties TEXT, lat REAL, lon REAL);`);
  for (const [id, p] of Object.entries(nodes)) {
    raw.prepare('INSERT INTO nodes (id, lat, lon, region_id) VALUES (?, ?, ?, 1)').run(Number(id), p.latitude, p.longitude);
  }
  for (const [a, b, what = {}] of links) {
    const value = (l: Limit, open: number): number => (what.small === l ? TOO_SMALL[l] : open);
    for (const [s, t, mode] of [[a, b, what.oneWay ? 1 : 0], [b, a, what.oneWay ? 2 : 0]]) {
      raw.prepare(`INSERT INTO edges (source, target, distance, min_depth, max_air_draft, min_width, distance_to_land, traffic_mode, crosses_land)
        VALUES (?, ?, ?, ?, ?, ?, 5000, ?, ?)`).run(
        s, t, metres(nodes[s], nodes[t]), value('depth', 5), value('air', -1), value('width', -1), mode, what.land ? 1 : 0);
    }
  }
  if (bridge) {
    raw.prepare('INSERT INTO pois (id, name, type_id, properties, lat, lon) VALUES (1, ?, 6, ?, ?, ?)')
      .run('Town bridge', JSON.stringify({ subtype: 'opening' }), bridge.latitude, bridge.longitude);
  }
  upgradeToPoiModel(raw);
  raw.close();
}

interface Loaded { db: RoutingDatabase; dir: string }

async function open(files: GraphFile[], dynamicLoading = false): Promise<Loaded> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routeiq-snap-'));
  files.forEach((file, i) => writeGraph(path.join(dir, `snap${i}.sqlite`), `TEST${i}`, file));
  const db = new RoutingDatabase({ ...directoryDatabaseOptions(dir, { dynamicLoading }), logger: undefined });
  await db.init();
  await db.loadGraph();
  return { db, dir };
}

/** The graph of a fixture; node ids 1..7 are M0..M6, then two per town. */
function townGraph(spec: Fixture): GraphFile {
  const { limit = 'air', where = 'exits', towns = [WEST], bridge = false } = spec;
  const nodes: Record<number, Point> = {};
  const links: GraphFile['links'] = [];
  M.forEach((p, i) => {
    nodes[i + 1] = p;
    if (i) links.push([i, i + 1]);
  });
  towns.forEach((town, t) => {
    const c1 = 8 + 2 * t;
    const c2 = c1 + 1;
    nodes[c1] = town.c1;
    nodes[c2] = town.c2;
    links.push(
      [c1, c2, where === 'canal' ? { small: limit } : {}],
      [c1, town.m1 + 1, { small: limit }],
      [c2, town.m2 + 1, { small: limit }],
    );
  });
  return { nodes, links, ...(bridge ? { bridge: at(52.003, 5.0) } : {}) };
}

const load = (spec: Fixture): Promise<Loaded> => open([townGraph(spec)]);

/** Run `body` on a fixture of its own. */
async function on(graph: GraphFile, body: (db: RoutingDatabase) => Promise<void>): Promise<void> {
  const f = await open([graph]);
  try {
    await body(f.db);
  } finally {
    await unload(f);
  }
}

/** The request comes out as it did before the feature. */
async function assertAsBefore(db: RoutingDatabase, req: RoutingRequest, over: Partial<EngineOptions> = {}): Promise<RouteResult> {
  const now = await engineOf(db, over).calculateRoute(req);
  const old = await engineOf(db, { ...over, usableSnapRadiusM: 0 }).calculateRoute(req);
  assert.deepEqual(stable(now), stable(old));
  return now;
}

/** Which searches a request makes: true for one from chosen nodes. */
async function searches(engine: RoutingEngine, req: RoutingRequest): Promise<boolean[]> {
  const spy = engine as unknown as { astarSearch: (...args: any[]) => Promise<RouteResult> };
  const original = spy.astarSearch.bind(engine);
  const seen: boolean[] = [];
  spy.astarSearch = (...args) => {
    seen.push(args[9]?.start !== undefined || args[9]?.end !== undefined);
    return original(...args);
  };
  await engine.calculateRoute(req);
  return seen;
}

/** A tide that never rises: heights for depth, and nothing gained by them. */
const flatTide = {
  findStations: async () =>
    [[52.08, 5.0], [51.92, 5.0], [52.0, 5.12]].map(([latitude, longitude], i) => ({ id: `s${i}`, name: `s${i}`, latitude, longitude })),
  fetchTimeline: async (_id: string, startMs: number, endMs: number) => ({
    timeline: Array.from({ length: Math.ceil((endMs - startMs) / 600_000) + 1 }, (_, i) => ({
      time: new Date(startMs + i * 600_000).toISOString(),
      level: 0,
    })),
  }),
} as unknown as TideHeightProvider;

async function unload(f: { db: RoutingDatabase; dir: string }): Promise<void> {
  await f.db.close();
  fs.rmSync(f.dir, { recursive: true, force: true });
}

const engineOf = (db: RoutingDatabase, over: Partial<EngineOptions> = {}): RoutingEngine =>
  new RoutingEngine(db, { ...DEFAULT_ENGINE_OPTIONS, ...over });

const request = (start: Point, end: Point, over: Partial<RoutingRequest> = {}): RoutingRequest =>
  ({ start, end, ...VESSEL, ...over });

const codes = (r: RouteResult): string[] => (r.warnings ?? []).map(w => w.code as string);
const constrained = (r: RouteResult): boolean => codes(r).some(c => c.endsWith('CONSTRAINED'));
const line = (r: RouteResult): number[][] =>
  r.features.flatMap((f, i) => (f.geometry.coordinates as number[][]).slice(i ? 1 : 0));
const index = (r: RouteResult, p: Point): number =>
  line(r).findIndex(([lon, lat]) => Math.abs(lat - p.latitude) < 1e-6 && Math.abs(lon - p.longitude) < 1e-6);
const stable = (r: RouteResult): unknown => ({ ...r, calculatedAt: undefined });

/** The route with the feature, and as it was before (radius 0 is off). */
async function both(db: RoutingDatabase, req: RoutingRequest): Promise<{ now: RouteResult; before: RouteResult }> {
  return {
    now: await engineOf(db).calculateRoute(req),
    before: await engineOf(db, { usableSnapRadiusM: 0 }).calculateRoute(req),
  };
}

/** The connector from `point` goes to `node` over its real length. */
function assertConnector(r: RouteResult, code: string, node: Point, point: Point): void {
  const warning = (r.warnings ?? []).find(w => w.code === code);
  assert.ok(warning, `expected ${code}, got ${codes(r)}`);
  assert.ok(Math.abs(warning.distanceMeters! - metres(point, node)) < 3, `${warning.distanceMeters}`);
  assert.ok(index(r, node) >= 0, 'the route joins the main water there');
}

describe('snapping to water the boat can use', () => {
  for (const limit of ['air', 'depth', 'width'] as const) {
    for (const where of ['canal', 'exits'] as const) {
      describe(`town canal unusable by ${limit} (${where})`, () => {
        let f: Awaited<ReturnType<typeof load>>;
        before(async () => { f = await load({ limit, where }); });
        after(() => unload(f));

        it('moves the start', async () => {
          const { now, before: old } = await both(f.db, request(T, M[6]));
          assert.ok(constrained(old));
          assert.ok(!constrained(now), `${codes(now)}`);
          assertConnector(now, 'CONNECTOR_START', M[0], T);
          assert.equal(index(now, WEST.c1), -1);
        });

        it('moves the end', async () => {
          const { now, before: old } = await both(f.db, request(M[6], T));
          assert.ok(constrained(old));
          assert.ok(!constrained(now), `${codes(now)}`);
          assertConnector(now, 'CONNECTOR_END', M[0], T);
          assert.equal(index(now, WEST.c1), -1);
        });
      });
    }
  }

  describe('two towns, too low to leave', () => {
    let f: Awaited<ReturnType<typeof load>>;
    before(async () => { f = await load({ towns: [WEST, EAST] }); });
    after(() => unload(f));

    it('moves both ends', async () => {
      const { now } = await both(f.db, request(T, U));
      assert.ok(!constrained(now), `${codes(now)}`);
      assertConnector(now, 'CONNECTOR_START', M[0], T);
      assertConnector(now, 'CONNECTOR_END', M[5], U);
    });

    it('uses one node for the leg into a via and the leg out of it', async () => {
      const { now, before: old } = await both(f.db, request(M[3], M[6], { via: [T] }));
      assert.ok(constrained(old));
      assert.ok(!constrained(now), `${codes(now)}`);
      const i = index(now, T);
      assert.ok(i > 0);
      assert.deepEqual(line(now)[i - 1], [M[0].longitude, M[0].latitude]);
      assert.deepEqual(line(now)[i + 1], [M[0].longitude, M[0].latitude]);
      assert.equal(codes(now).filter(c => c === 'CONNECTOR_VIA').length, 1);
    });

    it('starts over when only a later leg is penalized, and moves start, via and end', async () => {
      for (const req of [request(M[3], T, { via: [M[1]] }), request(T, U, { via: [M[3]] })]) {
        const now = await engineOf(f.db).calculateRoute(req);
        assert.ok(!constrained(now), `${codes(now)}`);
        assert.equal(index(now, WEST.c1), -1);
        assert.equal(index(now, EAST.c1), -1);
      }
    });

    it('does the same for every step of a departure scan', async () => {
      const now = await engineOf(f.db).calculateRoute(request(T, U));
      const steps = await engineOf(f.db).scanDepartures(request(T, U), 2, 60);
      assert.equal(steps.length, 3);
      for (const step of steps) assert.equal(step.totalDistance, now.totalDistance);
    });

    it('leaves a point next to a manual leg where it is', async () => {
      const { now, before: old } = await both(f.db, request(T, M[6], { via: [{ ...M[3], mode: 'manual' }] }));
      assert.deepEqual(stable(now), stable(old));
    });

    it('returns a clean route exactly as before, marked or not', async () => {
      for (const req of [request(M[0], M[6]), request({ ...M[0], snap: 'usable' } as Point, M[6])]) {
        const { now, before: old } = await both(f.db, req);
        assert.deepEqual(stable(now), stable(old));
      }
    });

    it('changes nothing when both ends are on the same water', async () => {
      const { now, before: old } = await both(f.db, request(T, WEST.c2));
      assert.deepEqual(stable(now), stable(old));
    });

    it('keeps a fixed point on a constrained canal, warning included', async () => {
      const { now, before: old } = await both(f.db, request(WEST.c1, U));
      assert.ok(codes(now).includes('ROUTE_CONSTRAINED'));
      assert.deepEqual(stable(now), stable(old));
    });

    it('keeps the old result without usable water within the radius', async () => {
      const old = await engineOf(f.db, { usableSnapRadiusM: 0 }).calculateRoute(request(T, M[6]));
      const near = await engineOf(f.db, { usableSnapRadiusM: 500 }).calculateRoute(request(T, M[6]));
      assert.ok(constrained(old));
      assert.deepEqual(stable(near), stable(old));
    });

    it('moves a point 33 m from the canal only when the request asks', async () => {
      const unmarked = await both(f.db, request(T33, M[6]));
      assert.ok(constrained(unmarked.now));
      assert.deepEqual(stable(unmarked.now), stable(unmarked.before));
      const asked = await engineOf(f.db).calculateRoute(request(marked(T33), M[6]));
      assert.ok(!constrained(asked), `${codes(asked)}`);
      assertConnector(asked, 'CONNECTOR_START', M[0], T33);
    });

    it('keeps the constrained result for an unmarked point far from the water', async () => {
      for (const req of [request(PLAIN_T, M[6]), request(M[6], PLAIN_T), request(M[3], M[6], { via: [PLAIN_T] })]) {
        assert.ok(constrained(await assertAsBefore(f.db, req)));
      }
    });

    it('never looks for usable water without a marked point', async () => {
      const engine = engineOf(f.db);
      const spy = engine as unknown as { chooseSnapPins: (...args: unknown[]) => Promise<unknown> };
      const choose = spy.chooseSnapPins.bind(engine);
      let looked = 0;
      spy.chooseSnapPins = (...args) => {
        looked++;
        return choose(...args);
      };
      for (const req of [request(PLAIN_T, M[6]), request(M[3], M[6], { via: [PLAIN_T] })]) {
        assert.ok(constrained(await engine.calculateRoute(req)));
      }
      assert.equal(looked, 0);
      await engine.calculateRoute(request(T, M[6]));
      assert.equal(looked, 1);
    });

    it('moves nothing when a point it would take to move is not marked', async () => {
      for (const req of [request(T, PLAIN_U), request(PLAIN_T, U), request(T, U, { via: [PLAIN_T] })]) {
        assert.ok(constrained(await assertAsBefore(f.db, req)));
      }
    });

    it('spends the same budget on the second search', async () => {
      const engine = engineOf(f.db);
      await engine.calculateRoute(request(T, M[6]));
      const total = engine.getCounters().search.iterations.sum;
      await assert.rejects(
        engineOf(f.db).calculateRoute(request(T, M[6]), { budget: { maxIterations: total - 1 } }),
        (e: unknown) => e instanceof RouteFailure && e.code === 'BUDGET_EXCEEDED',
      );
      const enough = await engineOf(f.db).calculateRoute(request(T, M[6]), { budget: { maxIterations: total } });
      assert.ok(!constrained(enough));
    });

    it('ends as ABORTED when aborted while looking for usable water', async () => {
      const controller = new AbortController();
      const original = f.db.getNodesInRadius.bind(f.db);
      f.db.getNodesInRadius = async (...args: Parameters<typeof original>) => {
        controller.abort();
        return original(...args);
      };
      try {
        await assert.rejects(
          engineOf(f.db).calculateRoute(request(T, M[6]), { signal: controller.signal }),
          (e: unknown) => e instanceof RouteFailure && e.code === 'ABORTED',
        );
      } finally {
        f.db.getNodesInRadius = original;
      }
    });
  });

  describe('marked and unmarked points together', () => {
    it('moves only the marked one', async () => {
      // The east town's canal is open: its unmarked point stays on it.
      const g = townGraph({});
      Object.assign(g.nodes, { 20: EAST.c1, 21: EAST.c2 });
      g.links.push([20, 21], [20, 6], [21, 7]);
      await on(g, async db => {
        const route = await engineOf(db).calculateRoute(request(T, PLAIN_U));
        assert.ok(!constrained(route), `${codes(route)}`);
        assertConnector(route, 'CONNECTOR_START', M[0], T);
        // 78 m to its canal; the main water is ~670 m off.
        const end = (route.warnings ?? []).find(w => w.code === 'CONNECTOR_END');
        assert.ok(end!.distanceMeters! < 100, `${end!.distanceMeters}`);
        assert.ok(index(route, EAST.c2) >= 0 || index(route, EAST.c1) >= 0);
      });
    });
  });

  describe('a town with no way out at all', () => {
    const closed = (): GraphFile => {
      const g = townGraph({});
      g.links = g.links.filter(([a, b]) => !(a === 8 && b === 1) && !(a === 9 && b === 2));
      return g;
    };
    /** How often a request ends up in the fallback over disconnected networks. */
    const fallbacks = async (db: RoutingDatabase, req: RoutingRequest): Promise<number> => {
      const engine = engineOf(db);
      const spy = engine as unknown as { fallbackRoute: (...args: unknown[]) => Promise<RouteResult> };
      const original = spy.fallbackRoute.bind(engine);
      let calls = 0;
      spy.fallbackRoute = (...args) => {
        calls++;
        return original(...args);
      };
      await engine.calculateRoute(req);
      return calls;
    };

    it('keeps the fallback result for an unmarked point, and connects a marked one', async () => {
      await on(closed(), async db => {
        await assertAsBefore(db, request(PLAIN_T, M[6]));
        assert.equal(await fallbacks(db, request(PLAIN_T, M[6])), 1);
        assert.equal(await fallbacks(db, request(T, M[6])), 0);
        const route = await engineOf(db).calculateRoute(request(T, M[6]));
        assertConnector(route, 'CONNECTOR_START', M[0], T);
      });
    });
  });

  describe('a bridge under the line from the point to the water', () => {
    it('is a crossing when the point was not moved', async () => {
      const f = await load({ towns: [], bridge: true });
      try {
        const route = await engineOf(f.db).calculateRoute(request(T, M[6]));
        assert.equal(route.crossings?.length, 1);
        assert.ok(route.totalWaitSeconds! > 0);
      } finally {
        await unload(f);
      }
    });

    it('is no crossing and no wait on the line of a moved point', async () => {
      // The canal is far east of the bridge, so only the connector passes it.
      const f = await load({ towns: [{ c1: at(52.0053, 5.001), c2: at(52.0053, 5.004), m1: 1, m2: 2 }], bridge: true });
      try {
        for (const req of [request(T, M[6]), request(M[6], T), request(M[3], M[6], { via: [T] })]) {
          const route = await engineOf(f.db).calculateRoute(req);
          assert.ok(!constrained(route), `${codes(route)}`);
          assert.ok(index(route, M[0]) >= 0);
          assert.deepEqual(route.crossings ?? [], []);
          assert.equal(route.totalWaitSeconds, undefined);
        }
      } finally {
        await unload(f);
      }
    });
  });

  describe('a one-way edge that comes in from outside the area searched', () => {
    // From F, ~2.7 km west of the town, to G inside the radius + 1 km, and on
    // to the main water. F is outside: the edge is listed under F only.
    const incoming = (latitude: number, what: Link): GraphFile => {
      const graph = townGraph({});
      graph.nodes[20] = at(latitude, 4.96);
      graph.nodes[21] = at(latitude, 5.012);
      graph.links.push([20, 21, what], [21, 3]);
      return graph;
    };
    const radius = { usableSnapRadiusM: 900 };

    it('is water to move to', async () => {
      await on(incoming(52.004, { oneWay: true }), async db => {
        const route = await engineOf(db, radius).calculateRoute(request(T, M[6]));
        assert.ok(!constrained(route), `${codes(route)}`);
        assertConnector(route, 'CONNECTOR_START', at(52.004, 5.012), T);
      });
    });

    it('is left alone when its end lies outside the radius', async () => {
      // The edge passes at ~220 m, its end is ~850 m away.
      await on(incoming(52.004, { oneWay: true }), async db => {
        assert.ok(constrained(await assertAsBefore(db, request(T, M[6]), { usableSnapRadiusM: 500 })));
      });
    });
  });

  it('lets the other point move when a marked point on good water has its node outside the radius', async () => {
    // A lies ~55 m from the middle of a ~1.5 km edge of the main water.
    const graph = townGraph({});
    graph.nodes[20] = at(52.0, 5.082);
    graph.links.push([7, 20]);
    const A = marked(at(52.0005, 5.0709));
    await on(graph, async db => {
      const engine = engineOf(db, { usableSnapRadiusM: 700 });
      for (const req of [request(T, A), request(M[3], M[6], { via: [T, A] })]) {
        const route = await engine.calculateRoute(req);
        assert.ok(!constrained(route), `${codes(route)}`);
      }
    });
  });

  describe('a route mostly over land is no route', () => {
    it('keeps the old result when both ends would get the same node', async () => {
      await on(townGraph({ where: 'canal' }), async db => {
        // No detour limit: only the over-land rule stands in the way.
        const route = await assertAsBefore(db, request(T, marked(at(52.006, 5.004))), { maxPenaltyDetourRatio: 0 });
        assert.ok(constrained(route));
      });
    });

    it('keeps the old result when the lines to the water are as long as the way itself', async () => {
      await on(townGraph({ where: 'canal' }), async db => {
        // No detour limit: only the over-land rule stands in the way.
        const route = await assertAsBefore(db, request(T, marked(at(52.006, 5.008))), { maxPenaltyDetourRatio: 0 });
        assert.ok(constrained(route));
      });
    });
  });

  describe('the share of a leg over land', () => {
    // The line from the town to the main water is 667 m: half the route to a
    // destination about 667 m east of M0 (lon 5.00975).
    let f: Loaded;
    before(async () => { f = await load({}); });
    after(() => unload(f));

    it('takes a route with just under half of it over land', async () => {
      for (const req of [request(T, at(52.0, 5.01)), request(at(52.0, 5.01), T)]) {
        const route = await engineOf(f.db, { maxPenaltyDetourRatio: 0 }).calculateRoute(req);
        assert.ok(!constrained(route), `${codes(route)}`);
        assert.ok(index(route, M[0]) >= 0);
      }
    });

    it('keeps the old result when just over half of it is over land', async () => {
      for (const req of [request(T, at(52.0, 5.0095)), request(at(52.0, 5.0095), T)]) {
        assert.ok(constrained(await assertAsBefore(f.db, req, { maxPenaltyDetourRatio: 0 })));
      }
    });

    it('judges each leg of a via route on its own', async () => {
      // The first leg is nearly all water, the second mostly over land.
      const req = request(M[6], at(52.0, 5.0095), { via: [T] });
      assert.ok(constrained(await assertAsBefore(f.db, req, { maxPenaltyDetourRatio: 0 })));
    });

    it('judges the first leg of a via route too', async () => {
      // The first leg is mostly over land, the second nearly all water.
      const req = request(at(52.0, 5.0095), M[6], { via: [T] });
      assert.ok(constrained(await assertAsBefore(f.db, req, { maxPenaltyDetourRatio: 0 })));
    });

    it('does not judge a leg without a moved end', async () => {
      // The last leg, 34 m along the water between two points 44 m off it, is
      // mostly over land and was before.
      const req = request(T, at(51.9996, 5.0555), { via: [at(51.9996, 5.055)] });
      const route = await engineOf(f.db, { maxPenaltyDetourRatio: 0 }).calculateRoute(req);
      assert.ok(!constrained(route), `${codes(route)}`);
    });

    it('does not look when the lines to the water are as long as the direct distance', async () => {
      // Two points 822 m apart, each 667 m from a water that goes a long way
      // round between them: little of that route is over land.
      const g: GraphFile = {
        nodes: { 1: M[0], 2: at(51.95, 5.0), 3: at(51.95, 5.012), 4: at(52.0, 5.012), 8: at(52.0053, 4.999), 9: at(52.0053, 5.013) },
        links: [[1, 2], [2, 3], [3, 4], [8, 9, { small: 'air' }], [8, 1, { small: 'air' }], [9, 4, { small: 'air' }]],
      };
      await on(g, async db => {
        assert.ok(constrained(await assertAsBefore(db, request(T, marked(at(52.006, 5.012))), { maxPenaltyDetourRatio: 0 })));
      });
    });

    it('counts how far a point that stays lies from the water', async () => {
      // As above, with the far end not marked: it stays 667 m off its node.
      const g: GraphFile = {
        nodes: { 1: M[0], 2: at(51.95, 5.0), 3: at(51.95, 5.012), 4: at(52.0, 5.012), 8: at(52.0053, 4.999), 9: at(52.0053, 5.001) },
        links: [[1, 2], [2, 3], [3, 4], [8, 9, { small: 'air' }], [8, 1, { small: 'air' }], [9, 1, { small: 'air' }]],
      };
      await on(g, async db => {
        assert.ok(constrained(await assertAsBefore(db, request(T, at(52.006, 5.012)), { maxPenaltyDetourRatio: 0 })));
      });
    });

    it('counts it for a point with no edge around it too', async () => {
      // The end lies 2.1 km from its node, beyond the radius + 1 km, and
      // 2.3 km from the town: with the town's 667 m more than that.
      const g = townGraph({});
      Object.assign(g.nodes, { 20: at(51.95, 5.0), 21: at(51.95, 4.967), 22: at(51.987, 4.967) });
      g.links.push([1, 20], [20, 21], [21, 22]);
      const far = at(52.006, 4.967);
      await on(g, async db => {
        const over = { usableSnapRadiusM: 700, maxPenaltyDetourRatio: 0 };
        assert.ok(constrained(await assertAsBefore(db, request(T, far), over)));
        assert.ok(constrained(await assertAsBefore(db, request(far, T), over)));
      });
    });
  });

  describe('the final line is what counts', () => {
    /** A low spur runs north from M6, past the point E on it. */
    const spur = (): GraphFile => {
      const g = townGraph({});
      g.nodes[20] = at(52.008, 5.06);
      g.links.push([7, 20, { small: 'air' }]);
      return g;
    };
    const E = at(52.002, 5.06);

    it('refuses a clean search joined to its end along a low edge', async () => {
      await on(spur(), async db => {
        for (const req of [request(T, E), request(M[3], E, { via: [T] })]) {
          assert.ok(constrained(await assertAsBefore(db, req)));
        }
      });
    });

    /** M3-M4 runs westward only, and the way round it is low. */
    const oneWayMain = (): GraphFile => {
      const g = townGraph({});
      g.links = g.links.filter(([a, b]) => !(a === 4 && b === 5));
      g.nodes[20] = at(51.998, 5.035);
      g.links.push([5, 4, { oneWay: true }], [4, 20, { small: 'air' }], [20, 5, { small: 'air' }]);
      return g;
    };

    it('refuses a second search that still has a violation', async () => {
      await on(oneWayMain(), async db => {
        assert.ok(constrained(await assertAsBefore(db, request(T, M[6]))));
        assert.ok(constrained(await assertAsBefore(db, request(M[2], M[6], { via: [T] }))));
        assert.ok(constrained(await assertAsBefore(db, request(T, M[6], { via: [M[2]] }))));
      });
    });

    it('never sails an edge against its direction from usable water', async () => {
      const g = townGraph({});
      g.links = g.links.filter(([a, b]) => !(a === 2 && b === 3));
      g.links.push([2, 3, { oneWay: true }]);
      await on(g, async db => {
        await assertAsBefore(db, request(M[6], T));
      });
    });
  });

  describe('the detour limit', () => {
    let f: Loaded;
    // The town canal leads only east, to M6: a short cut, so the route from
    // usable water (by M0) is about a tenth longer.
    before(async () => { f = await load({ towns: [{ ...WEST, m1: 6, m2: 6 }] }); });
    after(() => unload(f));

    it('keeps the penalized route when the clean one is too long, and takes it without a limit', async () => {
      for (const req of [request(T, M[6]), request(M[6], M[6], { via: [T] })]) {
        assert.ok(constrained(await assertAsBefore(f.db, req, { maxPenaltyDetourRatio: 1.02 })));
        const free = await engineOf(f.db, { maxPenaltyDetourRatio: 0 }).calculateRoute(req);
        assert.ok(!constrained(free), `${codes(free)}`);
      }
    });

    it('applies it as well when the retry waits for the search to end', async () => {
      const engine = engineOf(f.db, { maxPenaltyDetourRatio: 1.02 });
      engine.setTidesClient(flatTide);
      assert.ok(constrained(await engine.calculateRoute(request(T, M[6], { useTides: true }))));
    });
  });

  describe('the line as delivered is what is looked at', () => {
    /** A tide of 2 m range, low at midnight. */
    const tide = {
      findStations: flatTide.findStations.bind(flatTide),
      fetchTimeline: async (_id: string, startMs: number, endMs: number) => ({
        timeline: Array.from({ length: Math.ceil((endMs - startMs) / 600_000) + 1 }, (_, i) => {
          const t = startMs + i * 600_000;
          const sinceLow = (t - Date.parse('2026-06-01T00:00:00Z')) / 1000;
          return { time: new Date(t).toISOString(), level: 1 - Math.cos((sinceLow / 44712) * 2 * Math.PI) };
        }),
      }),
    } as unknown as TideHeightProvider;

    it('keeps a route that the connector makes late enough for the tide', async () => {
      const g = townGraph({ limit: 'depth' });
      g.links = g.links.filter(([a, b]) => !(a === 9 && b === 2));
      await on(g, async db => {
        for (const via of [undefined, [M[3]]]) {
          const req = request(marked(at(52.0083, 5.0)), M[6], {
            useTides: true, speedKnots: 6, departureTime: '2026-06-01T03:23:10Z', ...(via ? { via } : {}),
          });
          const results: RouteResult[] = [];
          for (const usableSnapRadiusM of [3000, 0]) {
            const engine = engineOf(db, { usableSnapRadiusM });
            engine.setTidesClient(tide);
            results.push(await engine.calculateRoute(req));
          }
          assert.ok(!constrained(results[1]), `${codes(results[1])}`);
          assert.deepEqual(stable(results[0]), stable(results[1]));
        }
      });
    });
  });

  describe('the shortest route found is what the detour is measured from', () => {
    /** The town canal leads only east, over a long low edge to M6 or a shorter
     *  one north to F, which the first box does not reach. The main water dips
     *  south, which makes the way from usable water the longest of the three. */
    const graph = (): GraphFile => {
      const g = townGraph({ towns: [{ ...WEST, m1: 6, m2: 6 }] });
      g.nodes[4] = at(51.975, 5.03);
      g.nodes[20] = at(52.022, 5.03);
      g.links.push([9, 20, { small: 'air' }], [20, 7]);
      return g;
    };

    it('not the longer one with less violation from a wider box', async () => {
      await on(graph(), async db => {
        const when = { useTides: true, departureTime: '2026-06-01T00:00:00Z' };
        for (const req of [request(T, M[6], when), request(M[6], M[6], { via: [T], ...when })]) {
          const results: RouteResult[] = [];
          for (const usableSnapRadiusM of [3000, 0]) {
            const engine = engineOf(db, { usableSnapRadiusM, bboxMarginDeg: 0.009, maxPenaltyDetourRatio: 1.5 });
            engine.setTidesClient(flatTide);
            results.push(await engine.calculateRoute(req));
          }
          assert.ok(index(results[1], at(52.022, 5.03)) >= 0, 'today takes the way by F');
          assert.deepEqual(stable(results[0]), stable(results[1]));
        }
      });
    });
  });

  describe('what the detour and the entry are measured with', () => {
    it('counts the lines to the points when it looks early', async () => {
      // The way from 330 m north of the canal is 4.5 km with that line and
      // 4.2 km without it; from usable water it is 5.0 km.
      await on(townGraph({ towns: [{ ...WEST, m1: 6, m2: 6 }] }), async db => {
        const route = await engineOf(db, { maxPenaltyDetourRatio: 1.14 })
          .calculateRoute(request(marked(at(52.0083, 5.0)), M[6]));
        assert.ok(!constrained(route), `${codes(route)}`);
      });
    });

    it('enters the water at the nearer end of the edge', async () => {
      // A town near the west end of M0-M1, and one near its east end.
      const east = { c1: at(52.0053, 5.006), c2: at(52.0053, 5.009), m1: 0, m2: 1 };
      for (const [town, from, node] of [[WEST, T, M[0]], [east, marked(at(52.006, 5.008)), M[1]]] as const) {
        await on(townGraph({ towns: [town] }), async db => {
          const route = await engineOf(db).calculateRoute(request(from, M[6]));
          assert.ok(!constrained(route), `${codes(route)}`);
          assertConnector(route, 'CONNECTOR_START', node, from);
        });
      }
      // And when the only edge there runs toward the nearer end.
      const g = townGraph({});
      g.links = g.links.filter(([a, b]) => !(a === 1 && b === 2));
      g.links.push([2, 1, { oneWay: true }]);
      await on(g, async db => {
        const route = await engineOf(db).calculateRoute(request(M[6], T));
        assert.ok(!constrained(route), `${codes(route)}`);
        assertConnector(route, 'CONNECTOR_END', M[0], T);
      });
    });
  });

  describe('when to look', () => {
    let f: Loaded;
    before(async () => { f = await load({}); });
    after(() => unload(f));

    it('looks at the first penalized search on a graph that cannot grow', async () => {
      const seen = await searches(engineOf(f.db), request(T, M[6]));
      assert.deepEqual(seen, [false, true]);
    });

    it('lets the search finish first when there are tide heights', async () => {
      const engine = engineOf(f.db);
      engine.setTidesClient(flatTide);
      const seen = await searches(engine, request(T, M[6], { useTides: true }));
      assert.ok(seen.length > 2, `${seen}`);
      assert.equal(seen.indexOf(true), seen.length - 1, `${seen}`);
    });

    it('keeps a clean route that a not yet loaded file completes', async () => {
      // The town canal (~220 m) is low on its way to the main water (~1.3 km
      // south), and open to it only through a second file east of the first box.
      const p = {
        c1: at(52.004, 4.999), c2: at(52.004, 5.004), c3: at(52.004, 5.09),
        m0: at(51.994, 5.0), m1: at(51.994, 5.06), m2: at(51.994, 5.09),
        s1: at(52.004, 5.135), s2: at(52.004, 5.15), s3: at(51.994, 5.15), s4: at(51.994, 5.135),
      };
      const west: GraphFile = {
        // Node 11 only widens the file's coverage to take in the town.
        nodes: { 1: p.c1, 2: p.c2, 3: p.c3, 4: p.m0, 5: p.m1, 6: p.m2, 7: p.s1, 10: p.s4, 11: at(52.01, 4.99) },
        links: [[1, 2], [2, 3], [2, 4, { small: 'air' }], [4, 5], [5, 6], [3, 7], [6, 10]],
      };
      const east: GraphFile = {
        nodes: { 7: p.s1, 8: p.s2, 9: p.s3, 10: p.s4 },
        links: [[7, 8], [8, 9], [9, 10]],
      };
      const over = { bboxMarginDeg: 0.05, maxPenaltyDetourRatio: 0 };
      const results: RouteResult[] = [];
      for (const usableSnapRadiusM of [3000, 0]) {
        const two = await open([west, east], true);
        try {
          results.push(await engineOf(two.db, { ...over, usableSnapRadiusM }).calculateRoute(request(T, p.m1)));
        } finally {
          await unload(two);
        }
      }
      assert.ok(!constrained(results[1]), `${codes(results[1])}`);
      assert.deepEqual(stable(results[0]), stable(results[1]));
    });
  });

  describe('the rules of the choice', () => {
    it('does not swap a chosen node for a deeper one', async () => {
      // From H the way east is shallow and the open way leaves west, round a
      // long loop. M, on a second loop, is what the depth swap would take.
      const g = townGraph({ limit: 'depth' });
      g.nodes = { 1: at(52.0, 5.0), 2: at(52.0, 4.99), 3: at(51.96, 4.99), 4: at(51.96, 5.06), 5: at(52.0, 5.06), 6: at(52.0, 5.01),
        8: WEST.c1, 9: WEST.c2, 11: at(52.013, 4.996), 12: at(52.06, 4.996), 13: at(52.06, 5.06) };
      g.links = [[1, 2], [2, 3], [3, 4], [4, 5], [1, 6, { small: 'depth' }], [6, 5],
        [8, 9], [8, 1, { small: 'depth' }], [9, 6, { small: 'depth' }], [11, 12], [12, 13], [13, 5]];
      await on(g, async db => {
        const route = await engineOf(db, { maxPenaltyDetourRatio: 0 }).calculateRoute(request(T, at(52.0, 5.06)));
        assert.ok(!constrained(route), `${codes(route)}`);
        assert.ok(index(route, at(51.96, 4.99)) >= 0, 'the route leaves H westward');
        assert.equal(index(route, at(52.013, 4.996)), -1);
      });
    });

    it('never joins a moved point along an edge', async () => {
      // A low spur from M0 passes ~77 m from the town.
      const g = townGraph({});
      g.nodes[20] = at(52.008, 5.0015);
      g.links.push([1, 20, { small: 'air' }]);
      await on(g, async db => {
        for (const req of [request(T, M[6]), request(M[6], T)]) {
          const route = await engineOf(db).calculateRoute(req);
          assert.ok(!constrained(route), `${codes(route)}`);
        }
      });
    });

    it('does not count an edge across land as a way out', async () => {
      const g = townGraph({});
      g.links.push([8, 1, { land: true }]);
      await on(g, async db => {
        const route = await engineOf(db).calculateRoute(request(T, M[6]));
        assert.ok(!constrained(route), `${codes(route)}`);
        assertConnector(route, 'CONNECTOR_START', M[0], T);
      });
    });

    it('takes the water with the smallest sum of distances', async () => {
      // A second water north of the towns, nearer to the west town than the
      // main water but much further from the east one.
      const g = townGraph({ towns: [WEST, EAST] });
      Object.assign(g.nodes, { 20: at(52.0115, 4.995), 21: at(52.0115, 5.005), 22: at(52.02, 5.05), 23: at(52.02, 5.055) });
      g.links.push([20, 21], [21, 22], [22, 23]);
      await on(g, async db => {
        const route = await engineOf(db).calculateRoute(request(T, U));
        assert.ok(!constrained(route), `${codes(route)}`);
        assertConnector(route, 'CONNECTOR_START', M[0], T);
        assertConnector(route, 'CONNECTOR_END', M[5], U);
      });
    });

    it('leaves a point between a searched and a manual leg where it is', async () => {
      const f = await load({});
      try {
        await assertAsBefore(f.db, request(M[3], M[6], { via: [T], endMode: 'manual' }));
      } finally {
        await unload(f);
      }
    });

    it('leaves a point in a navmesh region where it is', async () => {
      const f = await load({});
      const engine = engineOf(f.db);
      const spy = engine as unknown as { chooseSnapPins: (...args: any[]) => Promise<unknown> };
      const choose = spy.chooseSnapPins.bind(engine);
      const regionAt = f.db.findNavmeshRegionAt.bind(f.db);
      // A region around T, seen by the choice only: the searches stay as they are.
      spy.chooseSnapPins = async (...args) => {
        f.db.findNavmeshRegionAt = (lat, lon) =>
          lat === T.latitude && lon === T.longitude
            ? ({ anchorNodeIds: [], boundaryNodeIds: [8] } as unknown as ReturnType<typeof regionAt>)
            : regionAt(lat, lon);
        try {
          return await choose(...args);
        } finally {
          f.db.findNavmeshRegionAt = regionAt;
        }
      };
      try {
        const now = await engine.calculateRoute(request(T, M[6]));
        const old = await engineOf(f.db, { usableSnapRadiusM: 0 }).calculateRoute(request(T, M[6]));
        assert.deepEqual(stable(now), stable(old));
      } finally {
        await unload(f);
      }
    });

    it('checks for a stop while labeling', async () => {
      let read = 0;
      const db = {
        getNodeMap: () => new Map(Array.from({ length: 20_000 }, (_, i) => [i, {}])),
        getOutgoingEdges: async () => { read++; return []; },
      } as unknown as RoutingDatabase;
      await assert.rejects(
        labelUsableComponents(db, { depth: 1, width: 1, airDraft: 1 }, () => { throw new Error('stop'); }),
        /stop/,
      );
      assert.ok(read < 5000, `${read} nodes read`);
    });

    it('ends as ABORTED when aborted during the second search', async () => {
      const f = await load({});
      const engine = engineOf(f.db);
      const spy = engine as unknown as {
        astarSearch: (...args: any[]) => Promise<RouteResult>;
        stopFailure: (inputs: unknown, stop: unknown) => Error;
      };
      const original = spy.astarSearch.bind(engine);
      spy.astarSearch = (...args) => {
        if (args[9]?.start !== undefined) throw spy.stopFailure(args[5], { code: 'ABORTED', params: {} });
        return original(...args);
      };
      try {
        await assert.rejects(
          engine.calculateRoute(request(T, M[6])),
          (e: unknown) => e instanceof RouteFailure && e.code === 'ABORTED',
        );
      } finally {
        await unload(f);
      }
    });
  });

  describe('request validation', () => {
    it('keeps snap on start, end and vias', () => {
      const checked = validateRouteRequest(
        { start: { ...T, snap: 'usable' }, end: U, via: [{ ...M[1], snap: 'usable', mode: 'auto' }] },
        DEFAULT_REQUEST_LIMITS,
      );
      assert.ok(checked.ok);
      assert.deepEqual(checked.request.start, { ...T, snap: 'usable' });
      assert.deepEqual(checked.request.end, U);
      assert.deepEqual(checked.request.via, [{ ...M[1], mode: 'auto', snap: 'usable' }]);
    });

    it('refuses any other value', () => {
      for (const [field, body] of [
        ['start.snap', { start: { ...T, snap: 'nearest' }, end: U }],
        ['end.snap', { start: T, end: { ...U, snap: true } }],
        ['via[0].snap', { start: T, end: U, via: [{ ...M[1], snap: null }] }],
      ] as const) {
        const checked = validateRouteRequest(body, DEFAULT_REQUEST_LIMITS);
        assert.ok(!checked.ok);
        assert.equal(checked.error.code, 'INVALID_REQUEST');
        assert.equal(checked.error.field, field);
        assert.equal(checked.error.message, `Invalid ${field} — expected 'usable'`);
      }
    });

    it('refuses a negative radius', () => {
      assert.throws(() => engineOf({} as RoutingDatabase, { usableSnapRadiusM: -1 }), /usableSnapRadiusM/);
    });
  });
});
