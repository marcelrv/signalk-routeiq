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
} from 'routeiq-core';
import { directoryDatabaseOptions } from '../dist-tsc/data-dir.js';
import { upgradeToPoiModel } from './poi-model-fixture.js';

type Point = { latitude: number; longitude: number };
const at = (latitude: number, longitude: number): Point => ({ latitude, longitude });

const M = [0, 1, 2, 3, 4, 5, 6].map(i => at(52.0, 5.0 + i / 100));
const T = at(52.006, 5.0);
/** ~33 m from the town canal: on the water, unless the request says otherwise. */
const T33 = at(52.0056, 5.0);
const U = at(52.006, 5.05);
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

async function load(spec: Fixture): Promise<{ db: RoutingDatabase; dir: string }> {
  const { limit = 'air', where = 'exits', towns = [WEST], bridge = false } = spec;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routeiq-snap-'));
  const raw = new DatabaseSync(path.join(dir, 'snap.sqlite'));
  raw.exec(`CREATE TABLE metadata (id INTEGER PRIMARY KEY AUTOINCREMENT, country TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL, description TEXT, last_update_date TEXT NOT NULL);
    INSERT INTO metadata (country, name, description, last_update_date)
      VALUES ('TEST', 'Usable snap', 'Synthetic fixture', '2026-01-01T00:00:00Z');
    CREATE TABLE nodes (id INTEGER PRIMARY KEY, lat REAL, lon REAL, resolution REAL DEFAULT 0.0, node_depth REAL DEFAULT -1, region_id INTEGER);
    CREATE TABLE edge_type_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL);
    INSERT INTO edge_type_enum VALUES (0, 'coastal'), (1, 'inland');
    CREATE TABLE poi_type_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL);
    INSERT INTO poi_type_enum VALUES (0, 'harbour'), (1, 'lock'), (2, 'bridge'), (6, 'bridge_span');
    CREATE TABLE edges (source INTEGER, target INTEGER, distance REAL, min_depth REAL, max_air_draft REAL, min_width REAL,
      cost_factor REAL DEFAULT 1.0, distance_to_land REAL, edge_type_id INTEGER DEFAULT 1, traffic_mode INTEGER DEFAULT 0,
      crosses_land INTEGER DEFAULT 0);
    CREATE TABLE pois (id INTEGER PRIMARY KEY, name TEXT, type_id INTEGER, properties TEXT, lat REAL, lon REAL);`);
  const points: Point[] = [];
  const node = (p: Point): number => {
    points.push(p);
    raw.prepare('INSERT INTO nodes (id, lat, lon, region_id) VALUES (?, ?, ?, 1)').run(points.length, p.latitude, p.longitude);
    return points.length;
  };
  const link = (a: number, b: number, small: boolean): void => {
    const value = (l: Limit, open: number): number => (small && limit === l ? TOO_SMALL[l] : open);
    for (const [s, t] of [[a, b], [b, a]]) {
      raw.prepare(`INSERT INTO edges (source, target, distance, min_depth, max_air_draft, min_width, distance_to_land)
        VALUES (?, ?, ?, ?, ?, ?, 5000)`).run(
        s, t, metres(points[a - 1], points[b - 1]), value('depth', 5), value('air', -1), value('width', -1));
    }
  };
  const main = M.map(node);
  for (let i = 1; i < main.length; i++) link(main[i - 1], main[i], false);
  for (const town of towns) {
    const c1 = node(town.c1);
    const c2 = node(town.c2);
    link(c1, c2, where === 'canal');
    link(c1, main[town.m1], true);
    link(c2, main[town.m2], true);
  }
  if (bridge) {
    raw.prepare('INSERT INTO pois (id, name, type_id, properties, lat, lon) VALUES (1, ?, 6, ?, 52.003, 5.0)')
      .run('Town bridge', JSON.stringify({ subtype: 'opening' }));
  }
  upgradeToPoiModel(raw);
  raw.close();
  const db = new RoutingDatabase({ ...directoryDatabaseOptions(dir, { dynamicLoading: false }), logger: undefined });
  await db.init();
  await db.loadGraph();
  return { db, dir };
}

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

    it('starts over when only a later leg is penalised, and moves start, via and end', async () => {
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
      const marked = await engineOf(f.db).calculateRoute(request({ ...T33, snap: 'usable' } as Point, M[6]));
      assert.ok(!constrained(marked), `${codes(marked)}`);
      assertConnector(marked, 'CONNECTOR_START', M[0], T33);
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
      }
    });

    it('refuses a negative radius', () => {
      assert.throws(() => engineOf({} as RoutingDatabase, { usableSnapRadiusM: -1 }), /usableSnapRadiusM/);
    });
  });
});
