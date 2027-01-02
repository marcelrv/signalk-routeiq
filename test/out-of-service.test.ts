/**
 * `RoutingRequest.outOfService`: a listed bridge does not open (its opening
 * spans count at their closed height), a listed lock cannot be passed.
 *
 * Fixture: a waterway along 52.0N, nodes 1-4 ~685 m apart, the structures on
 * the stretch 2-3. Where a case needs one there is a second way past that
 * stretch over node 6 (~220 m north) and a long way round over nodes 11 and 12
 * (5.5 km north, more than four times the direct route).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import assert from 'node:assert';
import { after, describe, it } from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  DEFAULT_REQUEST_LIMITS,
  format,
  RoutingDatabase,
  RoutingEngine,
  validateRouteRequest,
  type RouteResult,
  type RoutingRequest,
} from 'routeiq-core';
import { OutOfService } from '../packages/routeiq-core/dist/out-of-service.js';
import { createDirectoryDatabase } from '../dist-tsc/data-dir.js';
import { DEFAULT_CONFIG } from '../dist-tsc/types.js';
import { POIS_DDL, upgradeToPoiModel } from './poi-model-fixture.js';
import { testOptions } from './engine-helper.js';

const NODES: Record<number, [number, number]> = {
  1: [52.0, 5.0],
  2: [52.0, 5.01],
  3: [52.0, 5.02],
  4: [52.0, 5.03],
  5: [52.0, 5.05],
  6: [52.002, 5.015],
  7: [52.0003, 5.015],
  8: [52.004, 5.0],
  9: [51.999, 5.0],
  10: [51.998, 4.99],
  11: [52.05, 5.01],
  12: [52.05, 5.02],
};
const point = (node: number) => ({ latitude: NODES[node][0], longitude: NODES[node][1] });

const LINE: Array<[number, number]> = [[1, 2], [2, 3], [3, 4]];
const SIDE: Array<[number, number]> = [[2, 6], [6, 3]];
const ROUND: Array<[number, number]> = [[2, 11], [11, 12], [12, 3]];

interface Poi {
  id: number;
  type: number;
  parent?: number;
  name: string;
  properties?: Record<string, unknown>;
  at: [number, number];
}

const whole = (id: number, type: 1 | 2, name: string): Poi => ({ id, type, name, at: [52.0, 5.015] });
/** A span in the middle of the edge a-b. */
const span = (id: number, parent: number, a: number, b: number, properties: Record<string, unknown>, type = 6): Poi => ({
  id,
  type,
  parent,
  name: `part ${id}`,
  properties,
  at: [(NODES[a][0] + NODES[b][0]) / 2, (NODES[a][1] + NODES[b][1]) / 2],
});

const opening = (closed?: number) => ({ subtype: 'opening', ...(closed === undefined ? {} : { closed_height: closed }) });

interface Spec {
  edges: Array<[number, number]>;
  pois: Poi[];
  edgePois: Array<[number, number, number]>;
  /** Edges with 0.5 m of water. */
  shallow?: Array<[number, number]>;
  /** The height limit of every edge (m). */
  limit?: number;
}

const dirs: string[] = [];
const databases: RoutingDatabase[] = [];
after(async () => {
  for (const db of databases) await db.close();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function metres(a: number, b: number): number {
  const dy = (NODES[b][0] - NODES[a][0]) * 111195;
  const dx = (NODES[b][1] - NODES[a][1]) * 111195 * Math.cos((52 * Math.PI) / 180);
  return Math.round(Math.hypot(dx, dy));
}

function write(spec: Spec, dir: string, name = 'a', bbox: number[] = [51.9, 4.9, 52.1, 5.1]): void {
  const file = new DatabaseSync(path.join(dir, `${name}.sqlite`));
  const run = (sql: string, params: unknown[] = []) => file.prepare(sql).run(...(params as SQLInputValue[]));
  run(`CREATE TABLE metadata (id INTEGER PRIMARY KEY, country TEXT, name TEXT, description TEXT, last_update_date TEXT, bounding_box TEXT)`);
  run(`INSERT INTO metadata VALUES (1, ?, ?, '', '2026-01-01T00:00:00Z', ?)`,
    [name, name, JSON.stringify({ min_lat: bbox[0], min_lon: bbox[1], max_lat: bbox[2], max_lon: bbox[3] })]);
  run(`CREATE TABLE nodes (id INTEGER PRIMARY KEY, lat REAL, lon REAL, resolution REAL DEFAULT 0, node_depth REAL DEFAULT -1, region_id INTEGER)`);
  for (const n of new Set(spec.edges.flat())) run('INSERT INTO nodes (id, lat, lon, region_id) VALUES (?, ?, ?, 1)', [n, ...NODES[n]]);
  run(`CREATE TABLE edges (source INTEGER, target INTEGER, distance REAL, min_depth REAL, max_air_draft REAL, min_width REAL,
       cost_factor REAL DEFAULT 1.0, distance_to_land REAL, edge_type_id INTEGER DEFAULT 1, traffic_mode INTEGER DEFAULT 0)`);
  for (const [a, b] of spec.edges) {
    for (const [s, t] of [[a, b], [b, a]]) run('INSERT INTO edges VALUES (?, ?, ?, 10, 999, 50, 1, 5000, 1, 0)', [s, t, metres(a, b)]);
  }
  if (spec.limit !== undefined) run('UPDATE edges SET max_air_draft = ?', [spec.limit]);
  for (const [a, b] of spec.shallow ?? []) run('UPDATE edges SET min_depth = 0.5 WHERE source IN (?, ?) AND target IN (?, ?)', [a, b, a, b]);
  run(POIS_DDL);
  for (const p of spec.pois) {
    run('INSERT INTO pois (id, type_id, parent_id, name, properties, lat, lon) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [p.id, p.type, p.parent ?? null, p.name, JSON.stringify(p.properties ?? {}), ...p.at]);
  }
  upgradeToPoiModel(file);
  for (const [a, b, poi] of spec.edgePois) run('INSERT INTO edge_pois VALUES (?, ?, ?)', [Math.min(a, b), Math.max(a, b), poi]);
  file.close();
}

function temporary(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routeiq-oos-'));
  dirs.push(dir);
  return dir;
}

async function open(spec: Spec, bboxMarginDeg?: number): Promise<RoutingEngine> {
  const dir = temporary();
  write(spec, dir);
  const db = createDirectoryDatabase(dir, false);
  databases.push(db);
  await db.init();
  await db.loadGraph();
  const options = testOptions(DEFAULT_CONFIG);
  options.losSearchRadiusM = 0;
  if (bboxMarginDeg !== undefined) options.bboxMarginDeg = bboxMarginDeg;
  return new RoutingEngine(db, options);
}

const route = (engine: RoutingEngine, extra: Partial<RoutingRequest> = {}) =>
  engine.calculateRoute({
    start: point(1),
    end: point(4),
    draft: 1,
    beam: 3.5,
    airDraft: 2.2,
    safetyMarginAirDraft: 0.2,
    speedKnots: 6,
    ...extra,
  });

/** The fixture nodes the route runs through. */
const via = (r: RouteResult): number[] => {
  const coords = [
    ...r.features.map((f) => f.geometry.coordinates[0]),
    r.features[r.features.length - 1].geometry.coordinates.slice(-1)[0],
  ];
  return Object.entries(NODES)
    .filter(([, [lat, lon]]) => coords.some(([x, y]) => Math.abs(x - lon) < 1e-6 && Math.abs(y - lat) < 1e-6))
    .map(([id]) => Number(id));
};
const codes = (r: RouteResult) => (r.warnings ?? []).map((w) => w.code);
const long = (r: RouteResult) => (r.totalDistance ?? r.features.reduce((s, f) => s + (f.properties.distance ?? 0), 0)) > 8000;
const stable = (r: RouteResult) => JSON.stringify({ ...r, calculatedAt: undefined });

const BRIDGE: Spec = {
  edges: [...LINE, ...ROUND],
  pois: [whole(300, 2, 'Test Bridge'), span(302, 300, 2, 3, opening(1.5))],
  edgePois: [[2, 3, 302]],
};
const ONLY_WAY: Spec = { ...BRIDGE, edges: LINE };

describe('outOfService: a bridge that does not open', () => {
  it('goes the long way round, however long, when the boat does not fit under it closed', async () => {
    const engine = await open(BRIDGE);
    const before = await route(engine);
    assert.ok(!long(before));
    assert.strictEqual(before.totalWaitSeconds, 15 * 60);
    assert.strictEqual(before.outOfService, undefined);

    const r = await route(engine, { outOfService: ['300'] });
    assert.ok(long(r), 'the detour is over four times the direct route and still chosen');
    assert.deepStrictEqual(via(r).filter((n) => n > 10), [11, 12]);
    assert.deepStrictEqual(codes(r), []);
    assert.deepStrictEqual(r.outOfService, { passable: true, unknown: [], unplaced: [] });
    assert.deepStrictEqual(r.crossings, []);

    // Nothing of the request stays behind.
    assert.strictEqual(stable(await route(engine)), stable(before));
    assert.strictEqual(stable(await route(engine, { outOfService: [] })), stable(before));
  });

  it('widens the search box until it finds the way around', async () => {
    // The first boxes hold only the way through the bridge.
    const engine = await open(BRIDGE, 0.01);
    const r = await route(engine, { outOfService: ['300'] });
    assert.deepStrictEqual(via(r).filter((n) => n > 5), [11, 12]);
    assert.deepStrictEqual(codes(r), []);
  });

  it('passes it closed, without a wait, when the boat fits (equal height included)', async () => {
    const engine = await open(BRIDGE);
    for (const airDraft of [0.5, 1.3]) {
      const r = await route(engine, { airDraft, outOfService: ['300'] });
      assert.ok(!long(r), `air draft ${airDraft}`);
      const [c] = r.crossings!;
      assert.strictEqual(c.passesClosed, true);
      assert.strictEqual(c.outOfService, true);
      assert.strictEqual(c.noteCode, 'CROSSING_OUT_OF_SERVICE_CLOSED');
      assert.strictEqual(c.waitSeconds, undefined);
      assert.strictEqual(r.totalWaitSeconds, undefined);
      assert.deepStrictEqual(codes(r), []);
    }
    assert.ok(long(await route(engine, { airDraft: 1.31, outOfService: ['300'] })));
  });

  it('treats an unknown air draft as it does under a fixed bridge, and says so', async () => {
    const engine = await open(BRIDGE);
    const r = await route(engine, { airDraft: 0, outOfService: ['300'] });
    assert.ok(!long(r));
    assert.strictEqual(r.crossings![0].noteCode, 'CROSSING_OUT_OF_SERVICE_AIR_UNKNOWN');
    assert.match(r.crossings![0].note!, /air draft is unknown/);
  });

  it('cannot be passed at an unknown closed height, not even with an unknown air draft', async () => {
    const engine = await open({ ...BRIDGE, pois: [whole(300, 2, 'Test Bridge'), span(302, 300, 2, 3, opening())] });
    for (const airDraft of [0, 0.5]) assert.ok(long(await route(engine, { airDraft, outOfService: ['300'] })));
  });

  it('takes a span that is not said to be fixed as one that opens', async () => {
    const engine = await open({ ...BRIDGE, pois: [whole(300, 2, 'Test Bridge'), span(302, 300, 2, 3, {})] });
    assert.ok(long(await route(engine, { airDraft: 0.5, outOfService: ['300'] })));
  });

  it('shows the route through it as constrained, naming the bridge, when there is no other way', async () => {
    const engine = await open(ONLY_WAY);
    const r = await route(engine, { outOfService: ['300'] });
    assert.deepStrictEqual(codes(r).sort(), ['OUT_OF_SERVICE_NOT_PASSABLE', 'ROUTE_CONSTRAINED']);
    const cause = {
      type: 'bridge',
      poiId: '300',
      name: 'Test Bridge',
      position: { latitude: 52, longitude: 5.015 },
      closedHeight: 1.5,
      dimension: 'airDraft',
      value: 2.2,
      need: 2.4,
    };
    for (const w of r.warnings!) assert.deepStrictEqual(w.blocking, [cause]);
    assert.strictEqual(r.outOfService!.passable, false);
    const constrained = r.warnings!.find((w) => w.code === 'ROUTE_CONSTRAINED')!;
    assert.strictEqual(constrained.params.airDraft, 1.5);
    assert.strictEqual(constrained.params.airDraftRequired, 2.4);
    assert.match(constrained.message, /out of service: Test Bridge/);
    assert.ok(r.features.every((f) => (f.properties.totalCost ?? 0) < 1e9));
    const [c] = r.crossings!;
    assert.strictEqual(c.outOfService, true);
    assert.strictEqual(c.passesClosed, undefined);
    assert.strictEqual(c.noteCode, 'CROSSING_OUT_OF_SERVICE_BLOCKED');
    assert.strictEqual(c.waitSeconds, undefined);

    const named = r.warnings!.find((w) => w.code === 'OUT_OF_SERVICE_NOT_PASSABLE')!;
    assert.strictEqual(named.message, 'Test Bridge is out of service and cannot be passed (closed height 1.5 m)');
    assert.match(format(named.code, named.params, 'nl'), /Test Bridge is buiten gebruik/);
  });

  it('leaves a fixed span of the same bridge usable', async () => {
    const engine = await open({
      edges: [...LINE, ...SIDE, ...ROUND],
      pois: [whole(300, 2, 'Test Bridge'), span(302, 300, 2, 3, opening(1.5)), span(301, 300, 2, 6, { subtype: 'fixed' })],
      edgePois: [[2, 3, 302], [2, 6, 301]],
      limit: 10,
    });
    const r = await route(engine, { outOfService: ['300'] });
    assert.deepStrictEqual(via(r).filter((n) => n > 5), [6]);
    assert.deepStrictEqual(codes(r), []);
  });

  it('leaves a linked edge to its links, however close another span lies', async () => {
    const engine = await open({
      edges: [...LINE, [2, 7], [7, 3]],
      pois: [whole(300, 2, 'Test Bridge'), span(302, 300, 2, 3, opening(1.5)), span(301, 300, 2, 7, { subtype: 'fixed' })],
      edgePois: [[2, 3, 302], [2, 7, 301]],
      limit: 10,
    });
    const r = await route(engine, { outOfService: ['300'] });
    assert.deepStrictEqual(via(r).filter((n) => n > 5), [7]);
    assert.deepStrictEqual(codes(r), []);
  });

  it('judges parallel spans each by its own closed height', async () => {
    const engine = await open({
      edges: [...LINE, ...SIDE],
      pois: [whole(300, 2, 'Test Bridge'), span(302, 300, 2, 3, opening(1.5)), span(303, 300, 2, 6, opening(3))],
      edgePois: [[2, 3, 302], [2, 6, 303]],
    });
    const r = await route(engine, { outOfService: ['300'] });
    assert.deepStrictEqual(via(r).filter((n) => n > 5), [6]);
    assert.deepStrictEqual(r.crossings!.map((c) => [c.partId, c.passesClosed]), [[303, true]]);
  });

  it('needs every span of an edge that passes several, and lists the one in the way', async () => {
    const engine = await open({
      ...ONLY_WAY,
      pois: [whole(300, 2, 'Test Bridge'), span(301, 300, 2, 3, { subtype: 'fixed' }), span(302, 300, 2, 3, opening(1.5))],
      edgePois: [[2, 3, 301], [2, 3, 302]],
    });
    const r = await route(engine, { outOfService: ['300'] });
    assert.ok(codes(r).includes('OUT_OF_SERVICE_NOT_PASSABLE'));
    assert.deepStrictEqual(r.crossings!.map((c) => [c.partId, c.noteCode]), [[302, 'CROSSING_OUT_OF_SERVICE_BLOCKED']]);
  });

  it('finds the spans by distance where the file links none', async () => {
    const engine = await open({ ...BRIDGE, edgePois: [] });
    assert.ok(long(await route(engine, { outOfService: ['300'] })));
  });

  it('ignores ids it does not know and names them, digits and all', async () => {
    const engine = await open(BRIDGE);
    const plain = await route(engine);
    // 302 is a span of bridge 300, not a structure.
    const unknown = ['9007199254740993', '18446744073709551615', '302'];
    const r = await route(engine, { outOfService: unknown });
    assert.deepStrictEqual(r.outOfService, { passable: true, unknown, unplaced: [] });
    assert.strictEqual(stable({ ...r, outOfService: undefined }), stable(plain));
  });

  it('holds for via legs, and reports a drawn leg that goes through it', async () => {
    const engine = await open(BRIDGE);
    const auto = await route(engine, { via: [point(2)], outOfService: ['300'] });
    assert.ok(long(auto));
    assert.deepStrictEqual(codes(auto), []);

    const manual = await route(engine, { via: [point(2)], end: point(3), endMode: 'manual', outOfService: ['300'] });
    assert.ok(codes(manual).includes('OUT_OF_SERVICE_NOT_PASSABLE'));
    assert.strictEqual(manual.crossings![0].outOfService, true);
    assert.strictEqual(manual.outOfService!.passable, false);
  });

  it('does not search from the far side of the bridge for a point lying before it', async () => {
    const engine = await open(BRIDGE);
    // Just west of the span, on the blocked stretch; the nearest node is 3, east of it.
    const near = { latitude: 52.0, longitude: 5.0149 };
    const nearer = { latitude: 52.0, longitude: 5.0151 };
    const east = await route(engine, { start: nearer, outOfService: ['300'] });
    assert.ok(!long(east), 'east of the span: straight on to node 4');
    const west = await route(engine, { start: near, outOfService: ['300'] });
    assert.ok(long(west), 'west of the span: round from node 2');
    assert.ok(!codes(west).includes('OUT_OF_SERVICE_NOT_PASSABLE'));
    const back = await route(engine, { start: point(4), end: nearer, outOfService: ['300'] });
    assert.ok(!long(back));
    const toWest = await route(engine, { start: point(4), end: near, outOfService: ['300'] });
    assert.ok(long(toWest));
  });

  it('does not snap a drawn point across the bridge', async () => {
    const engine = await open({
      ...BRIDGE,
      pois: [whole(300, 2, 'Test Bridge'), { ...span(302, 300, 2, 3, opening(1.5)), at: [52.0, 5.019] }],
    });
    // 34 m short of the span, 103 m from node 3 behind it.
    const drawn = { latitude: 52.0, longitude: 5.0185, mode: 'manual' as const };
    const r = await route(engine, { via: [drawn], end: point(1), outOfService: ['300'] });
    assert.ok(!long(r), 'back from node 2, not round from node 3');
  });

  it('does not count a structure beyond where an edge is cut at the destination', async () => {
    const engine = await open({
      ...ONLY_WAY,
      pois: [whole(300, 2, 'Test Bridge'), { ...span(302, 300, 2, 3, opening(1.5)), at: [52.0, 5.019] }],
    });
    // Off the line, nearer node 3 than node 2, and 137 m short of the span.
    const r = await route(engine, { end: { latitude: 52.0015, longitude: 5.017 }, outOfService: ['300'] });
    assert.ok(!codes(r).includes('OUT_OF_SERVICE_NOT_PASSABLE'), codes(r).join());
  });

  it('refuses the request over a store that cannot list the edges', async () => {
    const engine = await open(BRIDGE);
    const db = (engine as unknown as { db: { store: { poiEdges?: unknown } } }).db;
    db.store.poiEdges = undefined;
    await assert.rejects(route(engine, { outOfService: ['300'] }), /cannot list the edges/);
  });

  it('does not move an end with shallow water across the bridge', async () => {
    // Node 1 has a shallow stub only. Node 8 lies 445 m north behind the
    // span, node 10 685 m west with nothing in between.
    const engine = await open({
      edges: [[1, 9], [8, 4], [10, 4]],
      shallow: [[1, 9]],
      pois: [whole(300, 2, 'Test Bridge'), { ...span(302, 300, 2, 3, opening(1.5)), at: [52.002, 5.0] }],
      edgePois: [],
    });
    const points = (r: RouteResult) => r.features.flatMap((f) => f.geometry.coordinates);
    assert.ok(points(await route(engine)).some(([, lat]) => lat > 52.003), 'north, to the nearer node');
    const r = await route(engine, { outOfService: ['300'] });
    assert.ok(points(r).some(([, lat]) => lat < 51.9999), 'south-west instead');
    assert.ok(points(r).every(([, lat]) => lat < 52.0001));
    assert.ok(!codes(r).includes('OUT_OF_SERVICE_NOT_PASSABLE'), codes(r).join());
  });

  it('does not add a piece of the closed edge to reach the destination', async () => {
    const engine = await open({
      ...ONLY_WAY,
      pois: [whole(300, 2, 'Test Bridge'), { ...span(302, 300, 2, 3, opening(1.5)), at: [52.0, 5.0125] }],
    });
    // 167 m off the line, past the span as seen from node 2.
    const r = await route(engine, { end: { latitude: 52.0015, longitude: 5.0135 }, outOfService: ['300'] });
    assert.ok(!codes(r).includes('OUT_OF_SERVICE_NOT_PASSABLE'), codes(r).join());
  });

  it('takes a closed edge as unusable water when a marked point may move', async () => {
    const engine = await open({ ...BRIDGE, edges: [...LINE, [4, 5]] });
    const request = { start: { ...point(2), snap: 'usable' as const }, end: point(5) };
    assert.strictEqual((await route(engine, request)).features[0].geometry.coordinates[0][0], 5.01);
    const r = await route(engine, { ...request, outOfService: ['300'] });
    // As under a low fixed bridge: the point moves past it, over land, and
    // the warning says so.
    // The line that moved it runs past the bridge, and says so.
    assert.deepStrictEqual(codes(r), ['CONNECTOR_START', 'OUT_OF_SERVICE_ON_CONNECTOR']);
    assert.strictEqual(r.warnings![1].params.name, 'Test Bridge');
    assert.strictEqual(r.outOfService!.passable, false);
    assert.ok(r.features.length >= 2);
    assert.deepStrictEqual(r.crossings, []);
  });
});

const LOCK: Spec = {
  edges: [...LINE, ...SIDE, ...ROUND],
  pois: [
    whole(100, 1, 'Test Lock'),
    span(101, 100, 2, 3, {}, 5),
    span(102, 100, 2, 6, {}, 5),
  ],
  edgePois: [[2, 3, 101], [2, 6, 102]],
};

describe('outOfService: a lock', () => {
  it('cannot be passed through either chamber', async () => {
    const engine = await open(LOCK);
    const r = await route(engine, { airDraft: 0.5, outOfService: ['100'] });
    assert.deepStrictEqual(via(r).filter((n) => n > 5), [11, 12]);
    assert.deepStrictEqual(codes(r), []);
    assert.deepStrictEqual(r.crossings, []);
  });

  it('is reported when there is no way around', async () => {
    const engine = await open({ ...LOCK, edges: [...LINE, ...SIDE] });
    const r = await route(engine, { outOfService: ['100'] });
    const w = r.warnings!.find((x) => x.code === 'OUT_OF_SERVICE_NOT_PASSABLE')!;
    assert.deepStrictEqual(w.blocking!.map((b) => [b.type, b.poiId, b.name, b.closedHeight]), [['lock', '100', 'Test Lock', undefined]]);
    const [c] = r.crossings!;
    assert.strictEqual(c.outOfService, true);
    assert.strictEqual(c.waitSeconds, undefined);
    assert.strictEqual(r.totalWaitSeconds, undefined);
  });

  it('closes the bridge over its head with it', async () => {
    const engine = await open({
      edges: [...LINE, ...ROUND],
      pois: [whole(100, 1, 'Test Lock'), span(401, 100, 2, 3, { subtype: 'fixed' })],
      edgePois: [[2, 3, 401]],
    });
    assert.ok(long(await route(engine, { outOfService: ['100'] })));
  });
});

describe('outOfService in the request validator', () => {
  const body = (outOfService: unknown) => ({ start: point(1), end: point(4), outOfService });
  const check = (outOfService: unknown) => validateRouteRequest(body(outOfService), DEFAULT_REQUEST_LIMITS);

  it('takes at most 200 decimal strings, once each, and drops an empty list', () => {
    const ok = check(['18446744073709551615', '7', '7']);
    assert.ok(ok.ok);
    assert.deepStrictEqual(ok.request.outOfService, ['18446744073709551615', '7']);
    assert.deepStrictEqual(ok.unknownFields, []);
    for (const none of [[], null, undefined]) {
      const r = check(none);
      assert.ok(r.ok && !('outOfService' in r.request));
    }
    assert.ok(check(Array.from({ length: 200 }, (_, i) => String(i))).ok);
  });

  it('refuses anything else', () => {
    const bad = ['300', [300], ['3e2'], [''], ['-1'], ['007'], [' 3'], ['123456789012345678901'], Array.from({ length: 201 }, (_, i) => String(i))];
    for (const value of bad) {
      const r = check(value);
      assert.ok(!r.ok, JSON.stringify(value).slice(0, 40));
      assert.deepStrictEqual([r.error.code, r.error.field, r.error.messageKey], ['INVALID_VALUE', 'outOfService', 'INVALID_OUT_OF_SERVICE']);
    }
  });

  it('is checked again by the engine', async () => {
    const engine = await open(BRIDGE);
    await assert.rejects(route(engine, { outOfService: [300] as unknown as string[] }), { code: 'INVALID_REQUEST' });
  });
});

describe('outOfService inside a navmesh region', () => {
  // An L-shaped region (as in navmesh-integration.test.ts): the funnel path
  // from the foot to the upright bends at (1, 1). A and B are its boundary
  // nodes, C a node of an ordinary way round outside it.
  const vertices = [[0, 0], [0, 3], [1, 3], [1, 1], [3, 1], [3, 0], [0.5, 3], [2.5, 0], [0, 1]];
  const triangles = [[8, 1, 6], [8, 6, 2], [8, 2, 3], [0, 8, 3], [0, 3, 4], [4, 5, 7], [4, 7, 0]];
  const ring = [[0, 0], [1, 0], [3, 0], [3, 0.5], [3, 1], [1, 1], [1, 3], [0, 3], [0, 2.5], [0, 0]];
  const [a, b, c] = [[0.5, 3], [2.5, 0], [-0.5, 1.5]];
  // Far off, on the way round of a region with nothing attached.
  const d = [-3, -3];

  /** The region, `scale` times a degree wide. */
  async function mesh(scale: number, bridgeAt = [1, 1], attached = '[1,2]', config = DEFAULT_CONFIG): Promise<{ engine: RoutingEngine; request: RoutingRequest }> {
    const at = ([lat, lon]: number[]): [number, number] => [lat * scale, lon * scale];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routeiq-oos-mesh-'));
    dirs.push(dir);
    const file = new DatabaseSync(path.join(dir, 'a.sqlite'));
    const run = (sql: string, params: unknown[] = []) => file.prepare(sql).run(...(params as SQLInputValue[]));
    run(`CREATE TABLE metadata (id INTEGER PRIMARY KEY, country TEXT, name TEXT, description TEXT, last_update_date TEXT)`);
    run(`INSERT INTO metadata VALUES (1, 'AAA', 'A', '', '2026-01-01T00:00:00Z')`);
    run(`CREATE TABLE nodes (id INTEGER PRIMARY KEY, lat REAL, lon REAL, resolution REAL DEFAULT 0, node_depth REAL DEFAULT -1, region_id INTEGER)`);
    [a, b, c, d].forEach((p, i) => run('INSERT INTO nodes (id, lat, lon, region_id) VALUES (?, ?, ?, 1)', [i + 1, ...at(p)]));
    run(`CREATE TABLE edges (source INTEGER, target INTEGER, distance REAL, min_depth REAL, max_air_draft REAL, min_width REAL,
         cost_factor REAL DEFAULT 1.0, distance_to_land REAL, edge_type_id INTEGER DEFAULT 0, traffic_mode INTEGER DEFAULT 0, edge_kind_id INTEGER DEFAULT 0)`);
    for (const [s, t, kind] of attached === '[]' ? [[1, 3, 0], [3, 4, 0], [4, 2, 0]] : [[1, 2, 1], [1, 3, 0], [3, 2, 0]]) {
      for (const [x, y] of [[s, t], [t, s]]) run('INSERT INTO edges VALUES (?, ?, ?, 5, 999, 50, 1, 5000, 0, 0, ?)', [x, y, Math.round(300000 * scale), kind]);
    }
    run(`CREATE TABLE navmesh_regions (id INTEGER PRIMARY KEY, region_id INTEGER, boundary_geometry TEXT, vertices TEXT,
         triangles TEXT, triangle_adjacency TEXT, boundary_node_ids TEXT, depth_ceiling_m REAL)`);
    run('INSERT INTO navmesh_regions VALUES (1, 1, ?, ?, ?, NULL, ?, 5)',
      [JSON.stringify({ type: 'Polygon', coordinates: [ring.map(([x, y]) => [x * scale, y * scale])] }), JSON.stringify(vertices.map(at)), JSON.stringify(triangles), attached]);
    run(POIS_DDL);
    for (const p of [whole(300, 2, 'Test Bridge'), { ...span(302, 300, 2, 3, opening(1.5)), at: at(bridgeAt) }]) {
      run('INSERT INTO pois (id, type_id, parent_id, name, properties, lat, lon) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [p.id, p.type, p.parent ?? null, p.name, JSON.stringify(p.properties ?? {}), ...p.at]);
    }
    upgradeToPoiModel(file);
    file.close();
    const db = createDirectoryDatabase(dir, false);
    databases.push(db);
    await db.init();
    await db.loadGraph();
    const engine = new RoutingEngine(db, testOptions(config));
    const request = {
      start: { latitude: 0.5 * scale, longitude: 2 * scale },
      end: { latitude: 2 * scale, longitude: 0.5 * scale },
      airDraft: 2.2,
      minCoastDistance: 0,
    };
    return { engine, request };
  }

  it('leaves the direct path through the region for a way that passes no closed span', async () => {
    const { engine, request } = await mesh(0.01);
    assert.strictEqual((await engine.calculateRoute(request)).features.length, 2);
    const r = await engine.calculateRoute({ ...request, outOfService: ['300'] });
    assert.ok(!codes(r).includes('OUT_OF_SERVICE_NOT_PASSABLE'), codes(r).join());
    assert.ok(r.features.some((f) => f.geometry.coordinates.some(([, lat]) => lat === -0.005)), 'round over C');
  });

  it('shows the direct path, reported, when no node is near enough for another', async () => {
    const { engine, request } = await mesh(1);
    const r = await engine.calculateRoute({ ...request, outOfService: ['300'] });
    assert.ok(codes(r).includes('OUT_OF_SERVICE_NOT_PASSABLE'), codes(r).join());
    assert.strictEqual(r.features.length, 2);
  });

  it('does both for a leg of a route with a via too', async () => {
    // The first leg stays in the foot; the second passes the bridge.
    const near = await mesh(0.01);
    const via = (scale: number) => [{ latitude: 0.5 * scale, longitude: 1.5 * scale }];
    const r = await near.engine.calculateRoute({ ...near.request, via: via(0.01), outOfService: ['300'] });
    assert.ok(!codes(r).includes('OUT_OF_SERVICE_NOT_PASSABLE'), codes(r).join());
    assert.ok(r.features.some((f) => f.geometry.coordinates.some(([, lat]) => lat === -0.005)), 'round over C');

    // Attached to nothing and no node near: there is no other way.
    const far = await mesh(1, [1, 1], '[]');
    const shown = await far.engine.calculateRoute({ ...far.request, via: via(1), outOfService: ['300'] });
    assert.ok(codes(shown).includes('OUT_OF_SERVICE_NOT_PASSABLE'), codes(shown).join());
    assert.strictEqual(shown.outOfService!.passable, false);
    assert.ok(!codes(shown).includes('VIA_SKIPPED'));
  });

  it('takes a way round that only the whole graph holds, for a via leg', async () => {
    // Every search box is too small for D, and the region has no way out.
    const narrow = { ...DEFAULT_CONFIG, routingBBoxMargin: 0.001, routingBBoxMaxExtent: 0.002 };
    const { engine, request } = await mesh(0.01, [1, 1], '[]', narrow);
    const r = await engine.calculateRoute({ ...request, via: [{ latitude: 0.005, longitude: 0.015 }], outOfService: ['300'] });
    assert.strictEqual(r.outOfService!.passable, true);
    assert.ok(!codes(r).some((c) => /NOT_PASSABLE|DISCONNECTED|VIA_SKIPPED/.test(c)), codes(r).join());
    assert.ok(r.features.some((f) => f.geometry.coordinates.some(([, lat]) => lat === -0.03)), 'round over D');
  });

  it('does not finish at the nearest node when the last stretch from it passes the bridge', async () => {
    // The bridge lies on the straight line from A to the destination.
    const { engine, request } = await mesh(0.01, [0.625, 2.4]);
    const r = await engine.calculateRoute({
      ...request,
      start: { latitude: -0.005, longitude: 0.015 },
      end: { latitude: 0.0075, longitude: 0.018 },
      outOfService: ['300'],
    });
    assert.ok(!codes(r).includes('OUT_OF_SERVICE_NOT_PASSABLE'), codes(r).join());
    assert.strictEqual(r.outOfService!.passable, true);
  });
});

/** A link far from the structures under test: the file has `edge_pois`, so an
 *  edge without a row is one the data says passes nothing. */
const ELSEWHERE: Poi[] = [whole(900, 2, 'Elsewhere'), span(901, 900, 3, 4, { subtype: 'fixed' })];
const ELSEWHERE_LINK: Array<[number, number, number]> = [[3, 4, 901]];

/** A span far from every edge. */
const astray = (id: number, parent: number, properties: Record<string, unknown>): Poi => ({
  ...span(id, parent, 2, 3, properties),
  at: [52.08, 5.08],
});

describe('outOfService: parts the files link to no edge', () => {
  const lock: Spec = {
    edges: [...LINE, ...ROUND],
    pois: [whole(100, 1, 'Test Lock'), span(101, 100, 2, 3, {}, 5), ...ELSEWHERE],
    edgePois: ELSEWHERE_LINK,
  };

  it('finds a chamber on a known edge by distance, and lists it there', async () => {
    const around = await route(await open(lock), { outOfService: ['100'] });
    assert.ok(long(around));
    assert.deepStrictEqual(around.outOfService, { passable: true, unknown: [], unplaced: [] });

    const r = await route(await open({ ...lock, edges: LINE }), { outOfService: ['100'] });
    assert.strictEqual(r.outOfService!.passable, false);
    assert.ok(codes(r).includes('OUT_OF_SERVICE_NOT_PASSABLE'));
    assert.ok(r.crossings!.some((c) => c.partId === 101 && c.outOfService));
  });

  const bridge = (limit?: number): Spec & { limit?: number } => ({
    edges: LINE,
    pois: [whole(300, 2, 'Test Bridge'), span(301, 300, 2, 3, { subtype: 'fixed' }), astray(302, 300, opening(1.5)), ...ELSEWHERE],
    edgePois: [[2, 3, 301], ...ELSEWHERE_LINK],
    limit,
  });

  it('takes no way through a fixed span of unknown height while an opening span is unaccounted for', async () => {
    const r = await route(await open(bridge()), { outOfService: ['300'] });
    assert.strictEqual(r.outOfService!.passable, false);
    assert.deepStrictEqual(r.outOfService!.unplaced, []);
    assert.ok(codes(r).includes('OUT_OF_SERVICE_NOT_PASSABLE'));
  });

  it('does take it when the edge gives a height, and names the bridge as unchecked', async () => {
    const r = await route(await open(bridge(10)), { outOfService: ['300'] });
    assert.deepStrictEqual(r.outOfService, { passable: true, unknown: [], unplaced: ['300'] });
    assert.ok(!codes(r).includes('OUT_OF_SERVICE_NOT_PASSABLE'));
  });

  it('leaves it open when the boat fits under the opening span anyway', async () => {
    const r = await route(await open(bridge()), { airDraft: 0.5, outOfService: ['300'] });
    assert.deepStrictEqual(r.outOfService, { passable: true, unknown: [], unplaced: [] });
  });

  it('goes by the link of a sibling span on an edge near the unlinked one', async () => {
    const engine = await open({
      edges: LINE,
      pois: [whole(300, 2, 'Test Bridge'), span(301, 300, 2, 3, { subtype: 'fixed' }), span(302, 300, 2, 3, opening(1.5)), ...ELSEWHERE],
      edgePois: [[2, 3, 301], ...ELSEWHERE_LINK],
      limit: 10,
    });
    const r = await route(engine, { outOfService: ['300'] });
    // The opening span is on no edge of its own, so it is not checked.
    assert.deepStrictEqual(r.outOfService, { passable: true, unknown: [], unplaced: ['300'] });
  });

  it('keeps the way through another opening span the files put on that edge', async () => {
    const engine = await open({
      edges: LINE,
      pois: [whole(300, 2, 'Test Bridge'), span(301, 300, 2, 3, { subtype: 'fixed' }), span(303, 300, 2, 3, opening(5)), astray(302, 300, opening(1.5)), ...ELSEWHERE],
      edgePois: [[2, 3, 301], [2, 3, 303], ...ELSEWHERE_LINK],
    });
    const r = await route(engine, { outOfService: ['300'] });
    assert.deepStrictEqual(r.outOfService, { passable: true, unknown: [], unplaced: ['300'] });
  });

  it('names a structure with no part on the network, or none at all', async () => {
    const engine = await open({
      edges: LINE,
      pois: [whole(300, 2, 'Test Bridge'), astray(302, 300, opening(1.5)), whole(100, 1, 'Lock Without Chambers'), ...ELSEWHERE],
      edgePois: ELSEWHERE_LINK,
    });
    const r = await route(engine, { outOfService: ['300', '100'] });
    assert.deepStrictEqual(r.outOfService, { passable: true, unknown: [], unplaced: ['300', '100'] });
  });
});

describe('outOfService: what the answer says', () => {
  it('does not call a structure at the start of the route impassable', async () => {
    // 100 m past the last node, where the waterway ends.
    const engine = await open({
      ...ONLY_WAY,
      pois: [whole(300, 2, 'Test Bridge'), { ...span(302, 300, 2, 3, opening(1.5)), at: [52.0, 5.0315] }, ...ELSEWHERE],
      edgePois: ELSEWHERE_LINK,
    });
    const at = { latitude: 52.0, longitude: 5.0315 };
    for (const ends of [{ start: at, end: point(1) }, { end: at }]) {
      const r = await route(engine, { ...ends, outOfService: ['300'] });
      assert.strictEqual(r.outOfService!.passable, true);
      assert.ok(!codes(r).includes('OUT_OF_SERVICE_NOT_PASSABLE'));
      const c = r.crossings!.find((x) => x.partId === 302)!;
      assert.strictEqual(c.noteCode, 'CROSSING_OUT_OF_SERVICE_AT_END');
      assert.match(c.note!, /starts or ends here/);
    }
  });

  it('says per step of a departure scan whether it passes something closed', async () => {
    const engine = await open(ONLY_WAY);
    const scan = async (extra: Partial<RoutingRequest>) => {
      const steps = await engine.scanDepartures(
        { start: point(1), end: point(4), draft: 1, beam: 3.5, airDraft: 2.2, speedKnots: 6, ...extra },
        1,
        60,
      );
      return steps.map((s) => s.passable);
    };
    assert.deepStrictEqual(await scan({ outOfService: ['300'] }), [false, false]);
    assert.deepStrictEqual(await scan({ outOfService: ['1'] }), [true, true]);
    assert.deepStrictEqual(await scan({}), [undefined, undefined]);
  });

  it('refuses a sparse list', async () => {
    const sparse = new Array(3) as string[];
    sparse[1] = '300';
    const checked = validateRouteRequest({ start: point(1), end: point(4), outOfService: sparse }, DEFAULT_REQUEST_LIMITS);
    assert.ok(!checked.ok);
    await assert.rejects(route(await open(BRIDGE), { outOfService: sparse }), { code: 'INVALID_REQUEST' });
  });
});

describe('outOfService over several database files', () => {
  it('closes what each file holds, also a region loaded after the first look', async () => {
    const dir = temporary();
    const south: Spec = { edges: [[1, 2]], pois: [whole(300, 2, 'South'), span(302, 300, 1, 2, opening(1.5))], edgePois: [[1, 2, 302]] };
    const north: Spec = { edges: [[11, 12]], pois: [whole(500, 2, 'North'), span(502, 500, 11, 12, opening(1.5))], edgePois: [[11, 12, 502]] };
    write(south, dir, 'a', [51.99, 4.9, 52.01, 5.1]);
    write(north, dir, 'b', [52.04, 4.9, 52.06, 5.1]);
    const db = createDirectoryDatabase(dir, true);
    databases.push(db);
    await db.init();
    await db.ensureRegionsLoaded([point(1)]);
    const closed = new OutOfService(db, ['300', '500'], [], 2.4, 50, () => ({ dist: Infinity, t: 0 }), () => undefined);
    await closed.refresh();
    assert.deepStrictEqual(closed.unknown, ['500']);
    assert.ok(closed.onEdge(1, 2));
    await db.ensureRegionsLoaded([point(11)]);
    await closed.refresh();
    assert.deepStrictEqual(closed.unknown, []);
    assert.ok(closed.onEdge(1, 2) && closed.onEdge(11, 12) && closed.onEdge(12, 11));
  });
});

describe('blockedStructures', () => {
  it('stops the boat that passes an out-of-service bridge', async () => {
    const engine = await open(BRIDGE);
    assert.ok(!long(await route(engine, { airDraft: 0.5, outOfService: ['300'] })));
    for (const airDraft of [0, 0.5]) {
      const r = await route(engine, { airDraft, blockedStructures: ['300'] });
      assert.ok(long(r), `air draft ${airDraft}`);
      assert.deepStrictEqual(codes(r), []);
      assert.deepStrictEqual(r.outOfService, { passable: true, unknown: [], unplaced: [] });
    }
  });

  it('closes fixed spans too, and names the bridge when there is no way around', async () => {
    const engine = await open({
      edges: [...LINE, ...SIDE],
      pois: [whole(300, 2, 'Test Bridge'), span(302, 300, 2, 3, opening(9)), span(301, 300, 2, 6, { subtype: 'fixed' })],
      edgePois: [[2, 3, 302], [2, 6, 301]],
    });
    const r = await route(engine, { airDraft: 0, blockedStructures: ['300'], outOfService: ['300'] });
    assert.deepStrictEqual(codes(r).sort(), ['BLOCKED_NOT_PASSABLE', 'ROUTE_CONSTRAINED']);
    assert.strictEqual(r.outOfService!.passable, false);
    const named = r.warnings!.find((w) => w.code === 'BLOCKED_NOT_PASSABLE')!;
    assert.strictEqual(named.message, 'Test Bridge is blocked: no boat can pass it');
    assert.deepStrictEqual(named.blocking!.map((b) => [b.type, b.poiId, b.closedHeight, b.dimension]), [['bridge', '300', undefined, undefined]]);
    assert.match(r.warnings!.find((w) => w.code === 'ROUTE_CONSTRAINED')!.message, /blocked: Test Bridge/);
    assert.doesNotMatch(r.warnings!.map((w) => w.message).join(), /out of service/);
    const [c] = r.crossings!;
    assert.deepStrictEqual([c.blocked, c.outOfService, c.passesClosed, c.waitSeconds], [true, undefined, undefined, undefined]);
    assert.strictEqual(c.noteCode, 'CROSSING_BLOCKED');
  });

  it('closes both chambers of a lock and waits for none', async () => {
    const around = await route(await open(LOCK), { blockedStructures: ['100'] });
    assert.deepStrictEqual(via(around).filter((n) => n > 5), [11, 12]);
    const r = await route(await open({ ...LOCK, edges: [...LINE, ...SIDE] }), { blockedStructures: ['100'] });
    assert.strictEqual(r.totalWaitSeconds, undefined);
    assert.strictEqual(r.crossings![0].noteCode, 'CROSSING_BLOCKED');
  });

  it('has the same notes, unknown, unplaced, snapping and scan', async () => {
    const engine = await open({
      edges: [...LINE, [4, 5]],
      pois: [whole(300, 2, 'Test Bridge'), span(302, 300, 2, 3, opening(9)), whole(100, 1, 'Lock Without Chambers')],
      edgePois: [[2, 3, 302]],
    });
    const snapped = await route(engine, {
      start: { ...point(2), snap: 'usable' as const },
      end: point(5),
      blockedStructures: ['300', '100', '7'],
    });
    assert.deepStrictEqual(codes(snapped), ['CONNECTOR_START', 'BLOCKED_ON_CONNECTOR']);
    assert.deepStrictEqual(snapped.outOfService, { passable: false, unknown: ['7'], unplaced: ['100'] });
    const steps = await engine.scanDepartures(
      { start: point(1), end: point(4), draft: 1, beam: 3.5, airDraft: 2.2, speedKnots: 6, blockedStructures: ['300'] },
      0,
      60,
    );
    assert.deepStrictEqual(steps.map((s) => s.passable), [false]);
  });

  it('does not call it impassable where the route only starts there', async () => {
    const engine = await open({
      ...ONLY_WAY,
      pois: [whole(300, 2, 'Test Bridge'), { ...span(302, 300, 2, 3, { subtype: 'fixed' }), at: [52.0, 5.0315] }, ...ELSEWHERE],
      edgePois: ELSEWHERE_LINK,
    });
    const r = await route(engine, { start: { latitude: 52.0, longitude: 5.0315 }, end: point(1), blockedStructures: ['300'] });
    assert.strictEqual(r.outOfService!.passable, true);
    const c = r.crossings!.find((x) => x.partId === 302)!;
    assert.deepStrictEqual([c.blocked, c.noteCode], [true, 'CROSSING_BLOCKED_AT_END']);
  });

  it('is validated like outOfService', async () => {
    const check = (body: object) => validateRouteRequest({ start: point(1), end: point(4), ...body }, DEFAULT_REQUEST_LIMITS);
    const many = Array.from({ length: 200 }, (_, i) => String(i));
    const both = check({ outOfService: many, blockedStructures: many });
    assert.ok(both.ok && both.request.blockedStructures!.length === 200);
    assert.deepStrictEqual(both.unknownFields, []);
    for (const bad of [['1', '2'].map(Number), [...many, '200'], new Array(1), 'x']) {
      const r = check({ blockedStructures: bad });
      assert.ok(!r.ok);
      assert.deepStrictEqual([r.error.field, r.error.messageKey], ['blockedStructures', 'INVALID_BLOCKED_STRUCTURES']);
    }
    await assert.rejects(route(await open(BRIDGE), { blockedStructures: [300] as unknown as string[] }), { code: 'INVALID_REQUEST' });
  });
});

describe('outOfService: a lock known only by the span over it', () => {
  /** High water all the time: with tides the waits are worked out twice. */
  const tides = {
    findStations: async () => [{ id: 's', name: 's', latitude: 52, longitude: 5 }],
    fetchTimeline: async (_id: string, from: number, to: number) => ({
      timeline: Array.from({ length: Math.ceil((to - from) / 600000) + 1 }, (_, i) => ({
        time: new Date(from + i * 600000).toISOString(),
        level: 1 + Math.sin(i / 10),
      })),
    }),
  } as unknown as Parameters<RoutingEngine['setTidesClient']>[0];

  it('charges no wait at it, also with tides', async () => {
    const engine = await open({
      edges: LINE,
      pois: [whole(100, 1, 'Test Lock'), span(103, 100, 2, 3, { subtype: 'fixed' })],
      edgePois: [[2, 3, 103]],
    });
    engine.setTidesClient(tides);
    for (const field of ['outOfService', 'blockedStructures'] as const) {
      const r = await route(engine, { [field]: ['100'], useTides: true, departureTime: '2026-06-01T08:00:00Z' });
      assert.strictEqual(r.totalWaitSeconds, undefined, field);
      const lock = r.crossings!.find((c) => c.type === 'lock')!;
      assert.deepStrictEqual([lock.waitSeconds, lock.outOfService ?? lock.blocked], [undefined, true], field);
    }
  });
});

describe('a listed structure and the shared wait of the ones beside it', () => {
  /** Two bridges, or a lock and a bridge, 70 m apart on the stretch 2-3. */
  const pair = (first: Poi[], firstPart: number) =>
    open({
      edges: LINE,
      pois: [...first, whole(400, 2, 'East'), { ...span(402, 400, 2, 3, opening(1.5)), at: [52.0, 5.016] }],
      edgePois: [[2, 3, firstPart], [2, 3, 402]],
    });
  const bridges = () => pair([whole(300, 2, 'West'), span(302, 300, 2, 3, opening(1.5))], 302);
  const lockFirst = (wait?: number) =>
    pair([whole(100, 1, 'Lock'), span(101, 100, 2, 3, wait === undefined ? {} : { typical_wait_minutes: wait }, 5)], 101);

  const waits = (r: RouteResult) =>
    Object.fromEntries(r.crossings!.map((c) => [c.partId, [c.waitSeconds, c.sharesWaitWith]]));
  const none = [undefined, undefined];

  it('is one stop for two bridges that work', async () => {
    const r = await route(await bridges());
    assert.deepStrictEqual(waits(r), { 302: [900, undefined], 402: [undefined, 'West (opening, closed 1.5m)'] });
  });

  it('leaves the bridge beside a listed one its own full wait, whichever is listed', async () => {
    const engine = await bridges();
    for (const field of ['outOfService', 'blockedStructures'] as const) {
      for (const [id, listed, other] of [['300', 302, 402], ['400', 402, 302]] as const) {
        const r = await route(engine, { [field]: [id] });
        assert.deepStrictEqual(waits(r), { [listed]: none, [other]: [900, undefined] }, `${field} ${id}`);
        assert.strictEqual(r.totalWaitSeconds, 900);
      }
    }
    // Passed closed, it still neither waits nor shares.
    const r = await route(engine, { airDraft: 0.5, outOfService: ['400'] });
    assert.deepStrictEqual(waits(r)[402], none);
  });

  it('spends the wait at the bridge that works, not at a listed one before it', async () => {
    const engine = (await bridges()) as any;
    const plan = engine.crossingWaitSchedule;
    let schedule: unknown;
    engine.crossingWaitSchedule = (...args: unknown[]) => (schedule = plan.apply(engine, args));
    const spent = async (extra: Partial<RoutingRequest>) => {
      const r = await route(engine, extra);
      const [west, east] = [302, 402].map((id) => r.crossings!.find((c) => c.partId === id)!.distanceFromStart!);
      assert.ok(east - west > 50);
      return { schedule, west: [{ atMetres: west, seconds: 900 }], east: [{ atMetres: east, seconds: 900 }] };
    };
    const both = await spent({});
    assert.deepStrictEqual(both.schedule, both.west);
    for (const field of ['outOfService', 'blockedStructures'] as const) {
      const first = await spent({ [field]: ['300'] });
      assert.deepStrictEqual(first.schedule, first.east, field);
      const second = await spent({ [field]: ['400'] });
      assert.deepStrictEqual(second.schedule, second.west, field);
    }
  });

  it('gives a listed lock no wait to take, so the bridge beside it waits', async () => {
    for (const wait of [undefined, 0]) {
      const engine = await lockFirst(wait);
      for (const field of ['outOfService', 'blockedStructures'] as const) {
        const r = await route(engine, { [field]: ['100'] });
        assert.deepStrictEqual(waits(r), { 101: none, 402: [900, undefined] }, `${field} ${wait}`);
      }
    }
  });

  it('does not let a listed bridge share the wait of the lock beside it', async () => {
    const engine = await lockFirst();
    assert.deepStrictEqual(waits(await route(engine))[402], [undefined, 'Lock']);
    for (const field of ['outOfService', 'blockedStructures'] as const) {
      const r = await route(engine, { [field]: ['400'] });
      assert.deepStrictEqual(waits(r), { 101: [3600, undefined], 402: none });
    }
  });
});

/** A point `east` m along the waterway from 52.0N 5.015E, `north` m off it. */
const off = (east: number, north: number): [number, number] => [52 + north / 111195, 5.015 + east / 68460];
/** Waterways beside the stretch 2-3, so many metres north of it. */
Object.assign(NODES, {
  13: [off(0, 2)[0], 5.01],
  14: [off(0, 2)[0], 5.02],
  15: [off(0, 10)[0], 5.01],
  16: [off(0, 10)[0], 5.02],
  17: [off(0, 30)[0], 5.01],
  18: [off(0, 30)[0], 5.02],
  // An end just past the middle, and a waterway across it 10 m further east.
  19: off(0.5, 0),
  21: off(10, -100),
  22: off(10, 100),
});

describe('outOfService: which edge a part with no link closes', () => {
  const BESIDE: Array<[number, number]> = [[2, 3], [13, 14], [15, 16], [17, 18]];
  /** A part of 100 (a lock) or 300 (a bridge) that no edge is linked to. */
  const at = (id: number, parent: number, north: number, properties = {}, type = 5, east = 0): Poi => ({
    id, type, parent, name: `part ${id}`, properties, at: off(east, north),
  });
  const LOCK_POI = whole(100, 1, 'Test Lock');
  const BRIDGE_POI = whole(300, 2, 'Test Bridge');
  /** A structure elsewhere, linked to `edge`. */
  const OTHER: Poi[] = [whole(950, 2, 'Other'), span(952, 950, 2, 3, opening(1.5))];

  async function judge(spec: Spec, blocked = false) {
    const dir = temporary();
    write({ ...spec, pois: [...spec.pois, ...ELSEWHERE], edgePois: [...spec.edgePois, ...ELSEWHERE_LINK] }, dir);
    const db = createDirectoryDatabase(dir, false);
    databases.push(db);
    await db.init();
    await db.loadGraph();
    const ids = spec.pois.filter((p) => p.type <= 2 && p.id !== 950).map((p) => String(p.id));
    const engine = RoutingEngine as unknown as {
      pointSegmentProjection: ConstructorParameters<typeof OutOfService>[5];
      bridgeAxis: ConstructorParameters<typeof OutOfService>[6];
    };
    const closed = new OutOfService(db, blocked ? [] : ids, blocked ? ids : [], 2.4, 50, engine.pointSegmentProjection, engine.bridgeAxis);
    await closed.refresh();
    return {
      shut: spec.edges.filter(([a, b]) => closed.onEdge(a, b)).map(([a, b]) => `${a}-${b}`),
      unplaced: closed.unplaced,
    };
  }

  it('closes the nearest edge that passes it and those as near, where nothing of it is linked', async () => {
    const r = await judge({ edges: BESIDE, pois: [LOCK_POI, at(101, 100, -1)], edgePois: [] });
    // 1 m and 3 m off; 11 m and 31 m are other water.
    assert.deepStrictEqual(r, { shut: ['2-3', '13-14'], unplaced: [] });
  });

  it('closes nothing on an edge that only ends near it', async () => {
    const r = await judge({ edges: LINE, pois: [LOCK_POI, at(101, 100, 3, {}, 5, -342)], edgePois: [] });
    assert.deepStrictEqual(r, { shut: [], unplaced: ['100'] });
  });

  it('takes an edge that ends just past the line of the bridge', async () => {
    const parts = [BRIDGE_POI, at(301, 300, -1, opening(1.5), 6), at(302, 300, 40, opening(1.5), 6)];
    const r = await judge({ edges: [[2, 19]], pois: parts, edgePois: [] });
    assert.deepStrictEqual(r.shut, ['2-19']);
  });

  it('leaves an edge that stays on one side of the line of the bridge', async () => {
    const parts = [BRIDGE_POI, at(301, 300, -1, opening(1.5), 6), at(302, 300, 40, opening(1.5), 6)];
    const r = await judge({ edges: [[21, 22]], pois: parts, edgePois: [] });
    assert.deepStrictEqual(r, { shut: [], unplaced: ['300'] });
  });

  /** A second chamber of the lock, linked far away. */
  const linkedPart = span(102, 100, 11, 12, {}, 5);
  const partly = (north: number, edges: Array<[number, number]>, pois: Poi[] = [], edgePois: Array<[number, number, number]> = []) =>
    judge({
      edges: [...edges, [11, 12]],
      pois: [LOCK_POI, linkedPart, at(101, 100, north), ...pois],
      edgePois: [[11, 12, 102], ...edgePois],
    });

  it('reaches 15 m where another part of the structure is linked', async () => {
    assert.deepStrictEqual(await partly(-1, BESIDE), { shut: ['2-3', '13-14', '15-16', '11-12'], unplaced: [] });
    assert.deepStrictEqual(await partly(-1, [[17, 18]]), { shut: ['11-12'], unplaced: ['100'] });
  });

  it('never closes an edge of another structure then', async () => {
    const r = await partly(-1, [[2, 3]], OTHER, [[2, 3, 952]]);
    assert.deepStrictEqual(r, { shut: ['11-12'], unplaced: ['100'] });
  });

  it('leaves an edge through an opening span the boat can pass, however near another lies', async () => {
    const r = await judge({
      edges: [[2, 3]],
      pois: [BRIDGE_POI, span(303, 300, 2, 3, opening(5)), at(301, 300, -1, opening(1.5), 6)],
      edgePois: [[2, 3, 303]],
    });
    assert.deepStrictEqual(r, { shut: [], unplaced: ['300'] });
  });

  it('counts a part as checked beside the edge another part closes', async () => {
    const link: Array<[number, number, number]> = [[2, 3, 103]];
    const second = span(103, 100, 2, 3, {}, 5);
    assert.deepStrictEqual((await partly(10, [[2, 3]], [second], link)).unplaced, []);
    assert.deepStrictEqual((await partly(30, [[2, 3]], [second], link)).unplaced, ['100']);
  });

  it('lets a side span of a lock be checked by what is closed within 50 m', async () => {
    const r = await judge({
      edges: [[2, 3], [11, 12]],
      pois: [LOCK_POI, span(103, 100, 2, 3, {}, 5), at(101, 100, 30, { subtype: 'fixed' }, 6)],
      edgePois: [[2, 3, 103]],
    });
    assert.deepStrictEqual(r, { shut: ['2-3'], unplaced: [] });
  });

  it('leaves another structure its edge at a side span of a lock, not at a chamber', async () => {
    const lockWith = (part: Poi) => judge({ edges: [[2, 3]], pois: [LOCK_POI, part, ...OTHER], edgePois: [[2, 3, 952]] });
    assert.deepStrictEqual(await lockWith(at(101, 100, -1)), { shut: ['2-3'], unplaced: [] });
    assert.deepStrictEqual(await lockWith(at(101, 100, -1, { subtype: 'fixed' }, 6)), { shut: [], unplaced: ['100'] });
  });

  it('takes no way through a fixed span of unknown height beside a linked opening span', async () => {
    const spec: Spec = {
      edges: [...LINE, ...SIDE],
      pois: [BRIDGE_POI, span(302, 300, 2, 3, opening(1.5)), span(301, 300, 2, 6, { subtype: 'fixed' })],
      edgePois: [[2, 3, 302], [2, 6, 301]],
    };
    assert.deepStrictEqual(await judge(spec), { shut: ['2-3', '2-6'], unplaced: [] });
    assert.deepStrictEqual((await judge({ ...spec, limit: 10 })).shut, ['2-3']);
  });

  it('takes no edge further along the line of a blocked bridge as crossing it', async () => {
    Object.assign(NODES, { 23: off(0, 100), 24: off(0, 130) });
    const r = await judge(
      {
        edges: [[2, 3], [23, 24]],
        pois: [BRIDGE_POI, span(302, 300, 2, 3, opening(1.5)), at(301, 300, 70, opening(1.5), 6)],
        edgePois: [[2, 3, 302]],
      },
      true,
    );
    assert.deepStrictEqual(r, { shut: ['2-3'], unplaced: [] });
  });

  it('leaves a blocked bridge out of the unchecked ones when no open edge crosses its spans', async () => {
    const spec = (edges: Array<[number, number]>, north: number): Spec => ({
      edges: [[2, 3], ...edges],
      pois: [BRIDGE_POI, span(302, 300, 2, 3, opening(1.5)), at(301, 300, north, opening(1.5), 6)],
      edgePois: [[2, 3, 302]],
    });
    assert.deepStrictEqual((await judge(spec([], 70), true)).unplaced, []);
    assert.deepStrictEqual((await judge(spec([[17, 18]], 70), true)).unplaced, ['300']);
    // Out of service, the list stays as it was.
    assert.deepStrictEqual((await judge(spec([], 70))).unplaced, ['300']);
  });
});

describe('outOfService: searching and costing', () => {
  it('does not move a drawn end further than it snaps, to stay before a bridge', async () => {
    // The bridge 50 m past node 2, the end of the drawn leg 100 m past it.
    const past = (metres: number) => ({ latitude: 52, longitude: 5.01 + metres / 68460 });
    const engine = await open({
      ...ONLY_WAY,
      pois: [whole(300, 2, 'Test Bridge'), { ...span(302, 300, 2, 3, opening(1.5)), at: [52, past(50).longitude] }],
    });
    const r = await route(engine, { via: [{ ...past(100), mode: 'manual' }], outOfService: ['300'] });
    const drawn = r.features[0].geometry.coordinates.slice(-1)[0];
    assert.ok(Math.abs(drawn[0] - past(100).longitude) * 68460 <= 150, `drawn to ${drawn}`);
    assert.strictEqual(r.outOfService!.passable, false);
  });

  it('widens the search box for a leg after a via, too', async () => {
    const r = await route(await open(BRIDGE, 0.01), { via: [point(2)], outOfService: ['300'] });
    assert.deepStrictEqual(via(r).filter((n) => n > 5), [11, 12]);
    assert.deepStrictEqual(codes(r), []);
  });

  it('reports the cost of a route through a closed edge without the penalty', async () => {
    const engine = await open(ONLY_WAY);
    const before = await route(engine);
    const r = await route(engine, { outOfService: ['300'] });
    assert.ok((before.totalCost ?? 0) > 0);
    assert.strictEqual(r.totalCost, before.totalCost);
  });
});
