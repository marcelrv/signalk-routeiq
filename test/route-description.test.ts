import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import assert from 'node:assert';
import { after, before, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { RoutingDatabase } from 'routeiq-core';
import { createDirectoryDatabase } from '../dist-tsc/data-dir.js';
import { RoutingEngine } from 'routeiq-core';
import { DEFAULT_CONFIG } from '../dist-tsc/types.js';
import {
  attachWaters,
  buildRouteDescription,
  depthQualityLevel,
  ENDPOINT_WATER_REACH_M,
  nameEndpoints,
  noticeLevel,
} from 'routeiq-core';
import { legWarnings, limitPair } from 'routeiq-core';
import {
  describePairs,
  clipLocation,
  noticeActive,
  noticeDay,
  RunCollector,
  type DescribeWorkerResult,
  type RouteLocation,
  noticeSpans,
  parseNoticeShape,
  type NoticeDates,
  detectDescribeFlags,
  findDescribeCollision,
  languageChain,
} from 'routeiq-core';
import { upgradeToPoiModel } from './poi-model-fixture.js';
import { testOptions } from './engine-helper.js';

// Route description: water names and warnings along a found route, read from
// the edge sequence / water body tables of the routing database
// (SPEC-WAYS-AND-WATERWAYS.md in signalk-router-pipeline). Fixtures are built
// in a temp dir, never in the data dir.
//
//   N0 -- N1 -- N2 -- N3 -- N4 -- N5      lat 52, 0.01 deg apart (~690 m)
//   |-- seq 11 (Kanaal) --|-- seq 12 (Kanaal) --|-- seq 21 (Meer) --|
//   N0..N2 / N2..N3 are two sequences in ONE water body (merge), N3..N5 is
//   another water body with an imported origin, unknown depth and a notice.

function nodeIdFor(lat: number, lon: number): number {
  const latInt = Math.round((Math.round(lat * 100000) / 100000 + 90) * 100000);
  const lonInt = Math.round((Math.round(lon * 100000) / 100000 + 180) * 100000);
  return latInt * 36_000_000 + lonInt;
}

function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const LAT = 52;
const LONS = [5.0, 5.01, 5.02, 5.03, 5.04, 5.05];
const NODE = LONS.map(lon => nodeIdFor(LAT, lon));

interface Fixture {
  /** Skip the description tables altogether (an old schema-2 style file). */
  plain?: boolean;
  /** Replace the default enum rows (ids/ranks) or sequences. */
  sequences?: Array<{ id: number; a: number; b: number; wb: number | null; origin: number; quality: number | null }>;
  waterBodies?: Array<{ id: number; name: string; kind: number | null }>;
  /** Extra rows in notices, with edge links over [index of from-node, to-node]. */
  notices?: Array<{ id: number; sourceClass: string; severity: number; text: string; edge: [number, number] }>;
  names?: Array<{ wb: number; lang: string; name: string; kind?: string }>;
}

const DEFAULT_SEQUENCES = [
  { id: 11, a: 0, b: 2, wb: 100, origin: 1, quality: 4 },
  { id: 12, a: 2, b: 3, wb: 100, origin: 1, quality: 4 },
  { id: 21, a: 3, b: 5, wb: 200, origin: 2, quality: 0 },
];
const DEFAULT_WATER_BODIES = [
  { id: 100, name: 'Kanaal', kind: 1 },
  { id: 200, name: 'Meer', kind: 3 },
];
const DEFAULT_NAMES = [
  { wb: 100, lang: 'de', name: 'Kanal Alt', kind: 'alternative' },
  { wb: 100, lang: 'de', name: 'Kanal', kind: 'official' },
  { wb: 100, lang: 'nl', name: 'Kanaal NL', kind: 'official' },
];
const DEFAULT_NOTICES = [
  { id: 1, sourceClass: 'NAVLINE', severity: 1, text: 'Shallow, depth unknown', edge: [4, 5] as [number, number] },
  { id: 2, sourceClass: 'RESARE', severity: 2, text: 'Chart restricted area', edge: [3, 4] as [number, number] },
];

function buildDb(dbPath: string, country: string, fx: Fixture = {}): void {
  const db = new DatabaseSync(dbPath, { open: true });
  const run = (sql: string, params: unknown[] = []) => db.prepare(sql).run(...(params as any[]));
  run(`CREATE TABLE metadata (id INTEGER PRIMARY KEY AUTOINCREMENT, country TEXT NOT NULL, name TEXT NOT NULL,
       description TEXT, last_update_date TEXT NOT NULL, bounding_box TEXT)`);
  run(`INSERT INTO metadata (country, name, description, last_update_date, bounding_box) VALUES (?, ?, 'fixture', '2026-01-01T00:00:00Z', ?)`,
    [country, country, JSON.stringify({ min_lat: 51.9, min_lon: 4.9, max_lat: 52.1, max_lon: 5.2 })]);
  run(`CREATE TABLE nodes (id INTEGER PRIMARY KEY, lat REAL, lon REAL, resolution REAL DEFAULT 0.0, node_depth REAL DEFAULT -1, region_id INTEGER)`);
  for (const lon of LONS) run(`INSERT INTO nodes (id, lat, lon, region_id) VALUES (?, ?, ?, 1)`, [nodeIdFor(LAT, lon), LAT, lon]);
  const seqs = fx.sequences ?? DEFAULT_SEQUENCES;
  run(`CREATE TABLE edges (source INTEGER, target INTEGER, distance REAL, min_depth REAL, max_air_draft REAL, min_width REAL,
       cost_factor REAL DEFAULT 1.0, distance_to_land REAL, edge_type_id INTEGER DEFAULT 0, traffic_mode INTEGER DEFAULT 0,
       edge_kind_id INTEGER DEFAULT 0${fx.plain ? '' : ', edge_sequence_id INTEGER, depth_quality_id INTEGER DEFAULT 0'})`);
  run('CREATE INDEX idx_edges_source ON edges(source)');
  for (let i = 0; i + 1 < LONS.length; i++) {
    const d = Math.round(haversine(LAT, LONS[i], LAT, LONS[i + 1]));
    const seq = seqs.find(s => i >= s.a && i + 1 <= s.b);
    for (const [from, to] of [[i, i + 1], [i + 1, i]]) {
      if (fx.plain) {
        run(`INSERT INTO edges VALUES (?, ?, ?, 12.0, 40.0, 50.0, 1.0, 500, 0, 0, 0)`, [NODE[from], NODE[to], d]);
      } else {
        run(`INSERT INTO edges VALUES (?, ?, ?, 12.0, 40.0, 50.0, 1.0, 500, 0, 0, 0, ?, ?)`, [NODE[from], NODE[to], d, seq ? seq.id : null, seq?.quality ?? 0]);
      }
    }
  }
  run(`CREATE TABLE pois (id INTEGER PRIMARY KEY, name TEXT, type_id INTEGER, properties TEXT, lat REAL, lon REAL)`);
  if (!fx.plain) {
    run('CREATE TABLE origin_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL)');
    for (const [id, d] of [[0, 'other'], [1, 'pipeline'], [2, 'imported'], [3, 'agent'], [4, 'manual'], [5, 'community']] as Array<[number, string]>) {
      run('INSERT INTO origin_enum VALUES (?, ?)', [id, d]);
    }
    run('CREATE TABLE depth_quality_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL, rank INTEGER NOT NULL)');
    for (const [id, d, r] of [[0, 'unknown', 0], [1, 'community', 10], [2, 'class_norm', 20], [3, 'published_minimum', 30], [4, 'charted', 40]] as Array<[number, string, number]>) {
      run('INSERT INTO depth_quality_enum VALUES (?, ?, ?)', [id, d, r]);
    }
    run('CREATE TABLE water_body_kind_enum (id INTEGER PRIMARY KEY, description TEXT NOT NULL)');
    for (const [id, d] of [[0, 'other'], [1, 'canal'], [2, 'river'], [3, 'lake'], [4, 'channel'], [5, 'sea_area'], [6, 'harbour'], [7, 'estuary']] as Array<[number, string]>) {
      run('INSERT INTO water_body_kind_enum VALUES (?, ?)', [id, d]);
    }
    run('CREATE TABLE water_bodies (id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind_id INTEGER, parent_id INTEGER, country TEXT)');
    for (const w of fx.waterBodies ?? DEFAULT_WATER_BODIES) run('INSERT INTO water_bodies (id, name, kind_id) VALUES (?, ?, ?)', [w.id, w.name, w.kind]);
    run(`CREATE TABLE water_body_names (water_body_id INTEGER NOT NULL, lang TEXT NOT NULL, name TEXT NOT NULL,
         kind TEXT NOT NULL DEFAULT 'official', PRIMARY KEY (water_body_id, lang, name))`);
    for (const n of fx.names ?? DEFAULT_NAMES) run('INSERT INTO water_body_names VALUES (?, ?, ?, ?)', [n.wb, n.lang, n.name, n.kind ?? 'official']);
    run(`CREATE TABLE edge_sequences (id INTEGER PRIMARY KEY, node_a INTEGER NOT NULL, node_b INTEGER NOT NULL, water_body_id INTEGER,
         origin_id INTEGER NOT NULL DEFAULT 0, distance REAL, min_depth REAL, depth_quality_id INTEGER, max_air_draft REAL, min_width REAL,
         cost_ab REAL, cost_ba REAL, crosses_obstacle INTEGER DEFAULT 0)`);
    for (const s of seqs) {
      run('INSERT INTO edge_sequences (id, node_a, node_b, water_body_id, origin_id, depth_quality_id) VALUES (?, ?, ?, ?, ?, ?)',
        [s.id, NODE[s.a], NODE[s.b], s.wb, s.origin, s.quality]);
    }
    run(`CREATE TABLE notices (id INTEGER PRIMARY KEY, source_class TEXT NOT NULL, severity INTEGER NOT NULL, name TEXT, text TEXT)`);
    run(`CREATE TABLE edge_notices (source INTEGER, target INTEGER, notice_id INTEGER, severity INTEGER NOT NULL, reason TEXT, PRIMARY KEY (source, target, notice_id))`);
    for (const n of fx.notices ?? DEFAULT_NOTICES) {
      run('INSERT INTO notices (id, source_class, severity, name, text) VALUES (?, ?, ?, ?, ?)', [n.id, n.sourceClass, n.severity, 'Line', n.text]);
      for (const [f, t] of [[n.edge[0], n.edge[1]], [n.edge[1], n.edge[0]]]) {
        run('INSERT INTO edge_notices VALUES (?, ?, ?, ?, NULL)', [NODE[f], NODE[t], n.id, n.severity]);
      }
    }
  }
  upgradeToPoiModel(db);
  db.close();
}

/** Close a handle that may already be closed (Windows cannot delete an open SQLite file). */
function closeQuietly(db: DatabaseSync): void {
  try {
    db.close();
  } catch {
    /* already closed */
  }
}

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'routeiq-desc-'));
}

async function routeAcross(
  dir: string,
  lang?: string,
  opts: {
    loadAll?: string[];
    start?: { latitude: number; longitude: number };
    end?: { latitude: number; longitude: number };
  } = {},
) {
  const db = createDirectoryDatabase(dir, true);
  await db.init();
  await db.loadGraph();
  for (const f of opts.loadAll ?? []) await db.loadDatabaseGraph(f);
  const engine = new RoutingEngine(db, testOptions(DEFAULT_CONFIG, { draft: 0, beam: 4, airDraft: 0 }));
  try {
    const route = await engine.calculateRoute({
      start: opts.start ?? { latitude: LAT, longitude: LONS[0] },
      end: opts.end ?? { latitude: LAT, longitude: LONS[5] },
      minCoastDistance: 0,
      ...(lang ? { lang } : {}),
    });
    return { db, route };
  } catch (e) {
    await db.close();
    throw e;
  }
}

describe('route description from a routing database', () => {
  let dir: string;
  before(() => {
    dir = tmpDir();
    buildDb(path.join(dir, 'a_navlines.sqlite'), 'AAA');
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('groups the route by water body and merges neighbouring sequences of one water', async () => {
    const { db, route } = await routeAcross(dir, undefined, { loadAll: ['a_navlines.sqlite'] });
    try {
      const d = route.description!;
      assert.ok(d, 'expected a description');
      assert.deepStrictEqual(d.map(l => l.name), ['Kanaal', 'Meer']);
      assert.deepStrictEqual(d.map(l => l.kind), ['canal', 'lake']);
      assert.strictEqual(d[0].distanceFromStart, 0);
      assert.ok(Math.abs(d[0].distance + d[1].distance - route.totalDistance!) < 2);
      assert.ok(Math.abs(d[0].distance - 3 * 686) < 30, `kanaal ${d[0].distance}`);
      // Kanaal: charted, pipeline -> no warnings. Meer: unknown depth, imported, one NAVLINE notice (RESARE ignored).
      assert.deepStrictEqual(d[0].warnings, []);
      assert.deepStrictEqual(d[1].warnings.map(w => w.type).sort(), ['depth_quality', 'notice', 'origin']);
      const notices = d[1].warnings.filter(w => w.type === 'notice');
      assert.strictEqual(notices.length, 1);
      assert.strictEqual((notices[0] as any).text, 'Shallow, depth unknown');
      // Where each applies: the notice on the last edge only, the Meer's
      // sequence-wide warnings on the whole of it.
      const at = (w: any) => w.at.map((l: any) => [l.coordIndex, l.toCoordIndex]);
      assert.deepStrictEqual(at(notices[0]), [[4, 5]]);
      const quality = d[1].warnings.find(w => w.type === 'depth_quality')!;
      assert.deepStrictEqual(at(quality), [[3, 5]]);
      assert.deepStrictEqual(quality.at![0].bounds, [LONS[3], LAT, LONS[5], LAT]);
    } finally {
      await db.close();
    }
  });

  it('names the start and end after the water they lie in when no POI is near', async () => {
    const { db, route } = await routeAcross(dir, undefined, { loadAll: ['a_navlines.sqlite'] });
    try {
      const it = route.itinerary!;
      assert.deepStrictEqual([it[0].name, it[0].nameSource], ['Kanaal', 'water']);
      const end = it[it.length - 1];
      assert.deepStrictEqual([end.name, end.nameSource], ['Meer', 'water']);
      assert.ok(it.slice(1, -1).every(p => p.name === undefined), 'only the ends are named');
    } finally {
      await db.close();
    }
  });

  it('counts the water reach at both ends from where the connector joins the graph', async () => {
    // Both points about 700 m off the graph: longer than the reach on its
    // own, so the ends are named only if the connectors are left out.
    const off = 700 / 111320;
    const { db, route } = await routeAcross(dir, undefined, {
      loadAll: ['a_navlines.sqlite'],
      start: { latitude: LAT + off, longitude: LONS[0] },
      end: { latitude: LAT + off, longitude: LONS[5] },
    });
    try {
      const it = route.itinerary!;
      assert.deepStrictEqual([it[0].name, it[0].nameSource], ['Kanaal', 'water']);
      const end = it[it.length - 1];
      assert.deepStrictEqual([end.name, end.nameSource], ['Meer', 'water']);
    } finally {
      await db.close();
    }
  });

  it('names an end that lies inside a named edge after its water', async () => {
    // The start 15% along the first Kanaal edge (just off it), so the route
    // cuts that edge at the start: the piece left (about 580 m, longer than
    // the reach) must still read as Kanaal.
    const { db, route } = await routeAcross(dir, undefined, {
      loadAll: ['a_navlines.sqlite'],
      start: { latitude: LAT + 20 / 111320, longitude: LONS[0] + 0.15 * (LONS[1] - LONS[0]) },
    });
    try {
      const it = route.itinerary!;
      assert.deepStrictEqual([it[0].name, it[0].nameSource], ['Kanaal', 'water']);
      // Kanaal starts where the 20 m connector joins the cut edge.
      const kanaal = route.description!.find(l => l.name)!;
      assert.strictEqual(kanaal.name, 'Kanaal');
      assert.ok(kanaal.distanceFromStart < 50, `${kanaal.distanceFromStart}`);
    } finally {
      await db.close();
    }
  });

  it('puts the part inside each itinerary leg on leg.waters', async () => {
    const { db, route } = await routeAcross(dir, undefined, { loadAll: ['a_navlines.sqlite'] });
    try {
      const legs = route.itinerary!.filter(p => p.leg);
      const waters = legs.flatMap(p => p.leg!.waters ?? []);
      assert.deepStrictEqual(waters.map(w => w.name), ['Kanaal', 'Meer']);
      // Every warning on a water says where it is, inside its own leg.
      for (const p of legs) {
        const next = route.itinerary![route.itinerary!.indexOf(p) + 1];
        for (const w of (p.leg!.waters ?? []).flatMap(x => x.warnings)) {
          assert.ok(w.at && w.at.length > 0, `${w.type} has no location`);
          for (const l of w.at!)
            assert.ok(l.coordIndex >= p.coordIndex && l.toCoordIndex <= next.coordIndex);
        }
      }
      const sum = waters.reduce((t, w) => t + w.distance, 0);
      assert.ok(Math.abs(sum - route.totalDistance!) < 3);
    } finally {
      await db.close();
    }
  });

  it('picks the name by language: de-CH -> de (official before alternative), unknown -> default', async () => {
    for (const [lang, expected] of [['de-CH', 'Kanal'], ['de', 'Kanal'], ['nl', 'Kanaal NL'], ['fr', 'Kanaal'], [undefined, 'Kanaal']] as Array<[string | undefined, string]>) {
      const { db, route } = await routeAcross(dir, lang, { loadAll: ['a_navlines.sqlite'] });
      try {
        assert.strictEqual(route.description![0].name, expected, `lang ${lang}`);
      } finally {
        await db.close();
      }
    }
  });

  it('does not describe the departure-scan steps', async () => {
    const db = createDirectoryDatabase(dir, true);
    await db.init();
    await db.loadGraph();
    await db.loadDatabaseGraph('a_navlines.sqlite');
    const engine = new RoutingEngine(db, testOptions(DEFAULT_CONFIG, { draft: 0, beam: 4, airDraft: 0 }));
    let called = 0;
    const orig = db.describeRoute.bind(db);
    db.describeRoute = async (...a: Parameters<typeof orig>) => { called++; return orig(...a); };
    try {
      await engine.scanDepartures({
        start: { latitude: LAT, longitude: LONS[0] },
        end: { latitude: LAT, longitude: LONS[5] },
        minCoastDistance: 0,
      }, 2, 60);
      assert.strictEqual(called, 0);
    } finally {
      await db.close();
    }
  });
});

describe('old databases without the description tables', () => {
  it('route as before, with no description and no leg.waters', async () => {
    const withDir = tmpDir();
    const plainDir = tmpDir();
    try {
      buildDb(path.join(withDir, 'a_navlines.sqlite'), 'AAA');
      buildDb(path.join(plainDir, 'a_navlines.sqlite'), 'AAA', { plain: true });
      const a = await routeAcross(withDir, undefined, { loadAll: ['a_navlines.sqlite'] });
      const b = await routeAcross(plainDir, undefined, { loadAll: ['a_navlines.sqlite'] });
      try {
        assert.strictEqual(b.route.description, undefined);
        assert.ok(b.route.itinerary!.every(p => !p.leg?.waters));
        assert.deepStrictEqual((b.route.warnings ?? []).filter(w => w.type === 'description_unavailable'), []);
        assert.strictEqual(b.route.totalDistance, a.route.totalDistance);
        assert.strictEqual(b.route.features.length, a.route.features.length);
      } finally {
        await a.db.close();
        await b.db.close();
      }
    } finally {
      fs.rmSync(withDir, { recursive: true, force: true });
      fs.rmSync(plainDir, { recursive: true, force: true });
    }
  });
});

describe('notices: dates and geometry', () => {
  const active = (n: NoticeDates, ...days: string[]) => days.map(d => noticeActive(n, d));

  it('reads validity dates, also without day or month', () => {
    assert.deepStrictEqual(active({}, '20270101'), [true]);
    assert.deepStrictEqual(active({ valid_from: '20270201' }, '20270131', '20270201'), [false, true]);
    assert.deepStrictEqual(active({ valid_until: '20270201' }, '20270201', '20270202'), [true, false]);
    assert.deepStrictEqual(active({ valid_from: '202702', valid_until: '202702' }, '20270131', '20270201', '20270228', '20270301'), [false, true, true, false]);
    assert.deepStrictEqual(active({ valid_from: '2027', valid_until: '2027' }, '20261231', '20270101', '20271231', '20280101'), [false, true, true, false]);
  });

  it('reads recurring periods, also over New Year', () => {
    const summer = { period_start: '--0401', period_end: '--0930' };
    assert.deepStrictEqual(active(summer, '20270331', '20270401', '20270930', '20271001'), [false, true, true, false]);
    const winter = { period_start: '--1101', period_end: '--0515' };
    assert.deepStrictEqual(active(winter, '20271031', '20271101', '20270101', '20270515', '20270516'), [false, true, true, true, false]);
    assert.deepStrictEqual(active({ period_start: '--11', period_end: '--02' }, '20271031', '20271101', '20270228', '20270301'), [false, true, true, false]);
    assert.deepStrictEqual(active({ period_start: '--06', period_end: '--06' }, '20270531', '20270601', '20270630', '20270701'), [false, true, true, false]);
  });

  it('shows a notice whose dates it cannot read', () => {
    assert.deepStrictEqual(active({ valid_until: 'soon', period_start: '0401', period_end: '--0930' }, '20271231'), [true]);
  });

  const spans = (line: [[number, number], [number, number]], geometry: object) =>
    noticeSpans(line, parseNoticeShape(JSON.stringify(geometry))!).map(s => s.map(v => Math.round(v * 1000) / 1000));
  const M = 1 / 111320; // degrees per metre at the equator

  it('finds every part of a line inside an area', () => {
    const u = { type: 'Polygon', coordinates: [[[1, 0], [4, 0], [4, 2], [3, 2], [3, 1], [2, 1], [2, 2], [1, 2], [1, 0]]] };
    assert.deepStrictEqual(spans([[0, 1.5], [5, 1.5]], u), [[0.2, 0.4], [0.6, 0.8]]);
    assert.deepStrictEqual(spans([[1.2, 1.5], [1.8, 1.5]], u), [[0, 1]]);
    assert.deepStrictEqual(spans([[0, 3], [5, 3]], u), []);
    // Through a corner of the outline, and along an edge.
    assert.deepStrictEqual(spans([[0, 0], [2, 2]], { type: 'Polygon', coordinates: [[[0.5, 0.5], [1.5, 0.5], [1.5, 1.5], [0.5, 1.5], [0.5, 0.5]]] }), [[0.25, 0.75]]);
  });

  it('cuts at a corner the line goes exactly through', () => {
    const ring = [[5.47878, 50.54661], [5.5608, 50.54338], [5.58444, 50.55692], [5.59836, 50.56994], [5.62328, 50.63153], [5.47878, 50.54661]];
    assert.deepStrictEqual(spans([[5.50224, 50.56389], [5.45532, 50.52933]], { type: 'Polygon', coordinates: [ring] }), []);
  });

  it('takes the UTC day of the departure', () => {
    assert.strictEqual(noticeDay('2027-05-01T00:30:00+02:00'), '20270430');
    assert.strictEqual(noticeDay('2027-04-30T20:00:00-07:00'), '20270501');
    assert.strictEqual(noticeDay('2027-04-30T22:30:00Z'), '20270430');
    const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    for (const none of [null, undefined, 'soon', '2027-99-99']) assert.strictEqual(noticeDay(none), today);
  });

  it('joins and cuts runs that start and end partway a segment', () => {
    const coords: Array<[number, number]> = [[0, 0], [1, 0], [2, 0], [3, 0]];
    const cum = [0, 1000, 2000, 3000];
    const run = (...adds: Array<[number, number?, number?]>) => {
      const r = new RunCollector(coords, cum);
      adds.forEach((a) => r.add(...a));
      return r.close();
    };
    const short = (l: RouteLocation) => [l.coordIndex, l.toCoordIndex, l.distanceFromStart, l.distance, l.bounds[0], l.bounds[2]];
    assert.deepStrictEqual(run([0, 0.5, 1], [1], [2, 0, 0.25]).map(short), [[0, 3, 500, 1750, 0.5, 2.25]]);
    assert.deepStrictEqual(run([0, 0.5, 0.75], [1]).map(short), [[0, 1, 500, 250, 0.5, 0.75], [1, 2, 1000, 1000, 1, 2]]);
    assert.deepStrictEqual(run([0, 0.5, 0.75], [0]).map(short), [[0, 1, 0, 1000, 0, 1]]);
    const [loc] = run([0, 0.5, 1], [1], [2, 0, 0.25]);
    assert.deepStrictEqual(short(clipLocation(coords, cum, loc, 0, 2)!), [0, 2, 500, 1500, 0.5, 2]);
    assert.deepStrictEqual(short(clipLocation(coords, cum, loc, 2, 3)!), [2, 3, 2000, 250, 2, 2.25]);
    assert.strictEqual(clipLocation(coords, cum, loc, 0, 3), loc);
    // `ends` only where the vertices do not say it.
    assert.deepStrictEqual(loc.ends, [[0.5, 0], [2.25, 0]]);
    assert.deepStrictEqual(clipLocation(coords, cum, loc, 2, 3)!.ends, [[2, 0], [2.25, 0]]);
    assert.strictEqual(run([0], [1])[0].ends, undefined);
  });

  it('measures 30 m from a point and from a line', () => {
    const line: [[number, number], [number, number]] = [[0, 0], [1000 * M, 0]];
    assert.deepStrictEqual(spans(line, { type: 'Point', coordinates: [500 * M, 0] }), [[0.47, 0.53]]);
    assert.deepStrictEqual(spans(line, { type: 'Point', coordinates: [500 * M, 31 * M] }), []);
    assert.deepStrictEqual(spans(line, { type: 'Point', coordinates: [1020 * M, 0] }), [[0.99, 1]]);
    assert.deepStrictEqual(spans(line, { type: 'LineString', coordinates: [[200 * M, 10 * M], [600 * M, 10 * M]] }), [[0.172, 0.628]]);
    assert.deepStrictEqual(spans(line, { type: 'LineString', coordinates: [[500 * M, -500 * M], [500 * M, 500 * M]] }), [[0.47, 0.53]]);
    assert.deepStrictEqual(spans(line, { type: 'LineString', coordinates: [[200 * M, 40 * M], [600 * M, 40 * M]] }), []);
  });
});

describe('chart notes in the description', () => {
  const geometry = { coords: [[0, 0], [1, 0]] as Array<[number, number]>, cum: [0, 1000] };
  const notices = {
    1: { severity: 1, text: 'Same', name: null },
    2: { severity: 1, text: 'Same', name: null, chartNote: true as const },
  };
  const build = (perPair: DescribeWorkerResult['perPair']) =>
    buildRouteDescription(
      [{ distance: 500, seg: 0, part: [0, 0.5] }, { distance: 500, seg: 0, part: [0.5, 1] }],
      { perPair, sequences: {}, waterBodies: {}, notices },
      geometry,
    )!.flatMap((l) => l.warnings).map((w) => [w.type === 'notice' && !!w.chartNote, (w.at ?? []).map((a) => [a.distanceFromStart, a.distance])]);

  it('covers only its own edge of a segment made of several', () => {
    assert.deepStrictEqual(build([{ seq: null, notices: [2] }, { seq: null, noticeParts: [{ id: 2, from: 0.5, to: 1 }] }]), [[true, [[0, 500], [750, 250]]]]);
  });

  it('is not merged with a line notice of the same text', () => {
    assert.deepStrictEqual(build([{ seq: null, notices: [1, 2] }, null]), [[false, [[0, 1000]]], [true, [[0, 500]]]]);
  });
});

describe('describePairs: enums, ranks, origins, notices', () => {
  const dirs: string[] = [];
  const opened: DatabaseSync[] = [];
  function open(fx: Fixture): DatabaseSync {
    const d = tmpDir();
    dirs.push(d);
    const p = path.join(d, 'x.sqlite');
    buildDb(p, 'XXX', fx);
    const db = new DatabaseSync(p);
    opened.push(db);
    return db;
  }
  function handleOf(db: DatabaseSync, file = 'x.sqlite') {
    const edgeCols = db.prepare("PRAGMA table_info('edges')").all() as Array<{ name: string }>;
    return { db, path: `/tmp/${file}`, flags: detectDescribeFlags(db, edgeCols) };
  }
  after(() => {
    opened.forEach(closeQuietly);
    dirs.forEach(d => fs.rmSync(d, { recursive: true, force: true }));
  });

  const pairOf = (i: number) => ({ source: NODE[i], target: NODE[i + 1] });

  it('treats unknown enum ids as other / unknown', () => {
    const db = open({
      sequences: [{ id: 11, a: 0, b: 5, wb: 100, origin: 9, quality: 77 }],
      waterBodies: [{ id: 100, name: 'Kanaal', kind: 42 }],
    });
    const r = describePairs([handleOf(db)], [pairOf(0)]);
    const seq = r.sequences['11'];
    assert.strictEqual(seq.origin, 'other');
    assert.strictEqual(seq.originWarn, false);
    assert.strictEqual(seq.depthQuality, 'unknown');
    assert.strictEqual(seq.depthQualityWarn, true);
    assert.strictEqual(r.waterBodies['100'].kind, 'other');
    db.close();
  });

  it('compares depth quality by rank against the charted row, never by id', () => {
    const db = open({ sequences: [
      { id: 1, a: 0, b: 1, wb: null, origin: 1, quality: 4 }, // charted
      { id: 2, a: 1, b: 2, wb: null, origin: 1, quality: 3 }, // published_minimum
      { id: 3, a: 2, b: 3, wb: null, origin: 1, quality: 50 }, // future level: id above charted, rank above
      { id: 4, a: 3, b: 4, wb: null, origin: 1, quality: 51 }, // future level: id above charted, rank below
    ] });
    db.prepare('INSERT INTO depth_quality_enum VALUES (50, ?, 55)').run('surveyed');
    db.prepare('INSERT INTO depth_quality_enum VALUES (51, ?, 35)').run('sketchy');
    const r = describePairs([handleOf(db)], [0, 1, 2, 3].map(pairOf));
    assert.strictEqual(r.sequences['1'].depthQualityWarn, false);
    assert.strictEqual(r.sequences['2'].depthQualityWarn, true);
    assert.strictEqual(r.sequences['3'].depthQualityWarn, false);
    assert.strictEqual(r.sequences['4'].depthQualityWarn, true);
    // And a renumbered charted row (id 9, rank 40) still sets the bar.
    db.prepare("UPDATE depth_quality_enum SET description = 'charted_old' WHERE id = 4").run();
    db.prepare("INSERT INTO depth_quality_enum VALUES (9, 'charted', 40)").run();
    const r2 = describePairs([handleOf(db)], [pairOf(0), pairOf(2)]);
    assert.strictEqual(r2.sequences['1'].depthQualityWarn, false, 'rank 40 meets charted rank 40');
    db.close();
  });

  it('warns on imported (2) and community (5) origins only', () => {
    const db = open({ sequences: [0, 1, 2, 3, 4].map(i => ({ id: i + 1, a: i, b: i + 1, wb: null, origin: [1, 2, 3, 4, 5][i], quality: 4 })) });
    const r = describePairs([handleOf(db)], [0, 1, 2, 3, 4].map(pairOf));
    assert.deepStrictEqual([1, 2, 3, 4, 5].map(i => r.sequences[String(i)].originWarn), [false, true, false, false, true]);
    db.close();
  });

  it('reads only NAVLINE notices', () => {
    const db = open({});
    const r = describePairs([handleOf(db)], [3, 4].map(pairOf));
    assert.deepStrictEqual(r.perPair[0]?.notices ?? [], [], 'RESARE notice on N3-N4 ignored');
    assert.deepStrictEqual(r.perPair[1]?.notices, [1]);
    assert.strictEqual(r.notices['1'].text, 'Shallow, depth unknown');
    db.close();
  });

  it('reads the notices the file selects, on the days they are active', () => {
    const db = open({});
    const ids = (day?: string) => describePairs([handleOf(db)], [pairOf(3), pairOf(4)], undefined, day).perPair.map(p => p?.notices ?? []);
    db.exec('ALTER TABLE notices ADD COLUMN show_on_route INTEGER');
    assert.deepStrictEqual(ids(), [[], [1]], 'NULL is not selected');
    db.exec('UPDATE notices SET show_on_route = 0');
    assert.deepStrictEqual(ids(), [[], [1]], '0 is not selected');
    db.exec('UPDATE notices SET show_on_route = 1 WHERE id = 2');
    assert.deepStrictEqual(ids(), [[2], [1]]);
    const { notices } = describePairs([handleOf(db)], [pairOf(3), pairOf(4)]);
    assert.deepStrictEqual([notices['2'].chartNote, notices['1'].chartNote], [true, undefined]);
    db.exec("ALTER TABLE notices ADD COLUMN valid_until TEXT");
    db.exec("UPDATE notices SET valid_until = '20270630'");
    assert.deepStrictEqual(ids('20270630'), [[2], [1]]);
    assert.deepStrictEqual(ids('20270701'), [[], [1]], 'NAVLINE notices keep ignoring dates');
    db.close();
  });

  it('gives a selected notice the severity of its link, also when two files disagree on the notice', () => {
    const zone = (severity: number, edge: [number, number]) =>
      open({ notices: [{ id: 7, sourceClass: 'RESARE', severity, text: 'Zone', edge }] });
    const a = zone(3, [0, 1]); // closed, and so is its edge N0-N1
    const b = zone(1, [1, 2]); // the other file calls the same notice a caution
    for (const db of [a, b]) db.exec('ALTER TABLE notices ADD COLUMN show_on_route INTEGER; UPDATE notices SET show_on_route = 1');
    const handles = [handleOf(a, 'a.sqlite'), handleOf(b, 'b.sqlite')];
    const first = { ...pairOf(0), dbIndex: 0 };
    const second = { ...pairOf(1), dbIndex: 1 };
    for (const [pairs, want] of [[[first, second], [3, 1]], [[second, first], [1, 3]]] as const) {
      const legs = buildRouteDescription(pairs.map(() => ({ distance: 100 })), describePairs(handles, [...pairs]))!;
      const found = legs.flatMap((l) => l.warnings).flatMap((w) => (w.type === 'notice' ? [w.severity] : []));
      assert.deepStrictEqual(found, want);
    }
    // One severity everywhere needs no word per pair.
    assert.strictEqual(describePairs(handles, [first]).perPair[0]!.severities, undefined);
  });

  it('keeps the severity of the notice itself by line, and for a NAVLINE notice', () => {
    const db = open({});
    db.exec(`ALTER TABLE notices ADD COLUMN show_on_route INTEGER; ALTER TABLE notices ADD COLUMN geometry TEXT;
      UPDATE notices SET severity = 3; UPDATE notices SET show_on_route = 1 WHERE id = 2; UPDATE edge_notices SET severity = 1`);
    const [west, east] = [LONS[3], LONS[4]];
    db.prepare('UPDATE notices SET geometry = ? WHERE id = 2').run(
      JSON.stringify({ type: 'Polygon', coordinates: [[[west, 51.99], [east, 51.99], [east, 52.01], [west, 52.01], [west, 51.99]]] }),
    );
    const severities = (pair: Parameters<typeof describePairs>[1][number]) => {
      const legs = buildRouteDescription([{ distance: 100 }], describePairs([handleOf(db)], [pair]))!;
      return legs.flatMap((l) => l.warnings).flatMap((w) => (w.type === 'notice' ? [w.severity] : []));
    };
    const line: [[number, number], [number, number]] = [[west, LAT], [east, LAT]];
    assert.deepStrictEqual(severities({ ...pairOf(3), line }), [1]);
    assert.deepStrictEqual(severities({ ...pairOf(3), line, byLine: true }), [3]);
    assert.deepStrictEqual(severities(pairOf(4)), [3], 'NAVLINE');
    db.close();
  });

  it('returns null for pairs that are not database edges, and for a handle without the tables', () => {
    const db = open({});
    const r = describePairs([handleOf(db)], [{ source: 1, target: 2 }, { ...pairOf(0), dbIndex: -1 }]);
    assert.deepStrictEqual(r.perPair, [null, null]);
    db.close();
    const plain = open({ plain: true });
    assert.deepStrictEqual(describePairs([handleOf(plain)], [pairOf(0)]).perPair, [null]);
    plain.close();
  });

  it('language chain', () => {
    assert.deepStrictEqual(languageChain('de-CH'), ['de-CH', 'de']);
    assert.deepStrictEqual(languageChain('nl'), ['nl']);
    assert.deepStrictEqual(languageChain("x'; DROP"), []);
    assert.deepStrictEqual(languageChain(undefined), []);
  });
});

describe('buildRouteDescription / attachWaters (pure)', () => {
  it('merges legs of one water body, keeps unnamed gaps apart, and splits across itinerary legs', () => {
    const segs = [{ distance: 100 }, { distance: 100 }, { distance: 50 }, { distance: 200 }];
    const described = {
      perPair: [{ seq: 1 }, { seq: 2 }, null, { seq: 3 }],
      sequences: {
        '1': { waterBodyId: 7, origin: 'pipeline', originWarn: false, depthQuality: 'charted', depthQualityWarn: false },
        '2': { waterBodyId: 7, origin: 'pipeline', originWarn: false, depthQuality: 'unknown', depthQualityWarn: true },
        '3': { waterBodyId: 7, origin: 'pipeline', originWarn: false, depthQuality: 'charted', depthQualityWarn: false },
      },
      waterBodies: { '7': { name: 'Maas', kind: 'river' } },
      notices: {},
    };
    const d = buildRouteDescription(segs, described)!;
    assert.deepStrictEqual(d.map(l => [l.name, l.distanceFromStart, l.distance]), [['Maas', 0, 200], [undefined, 200, 50], ['Maas', 250, 200]]);
    assert.strictEqual(d[0].warnings.length, 1);

    const itinerary: any[] = [
      { kind: 'start', distanceFromStart: 0, leg: { distance: 150 } },
      { kind: 'turn', distanceFromStart: 150, leg: { distance: 300 } },
      { kind: 'end', distanceFromStart: 450 },
    ];
    attachWaters(itinerary, d);
    assert.deepStrictEqual(itinerary[0].leg.waters.map((w: any) => [w.name, w.distance]), [['Maas', 150]]);
    assert.deepStrictEqual(itinerary[1].leg.waters.map((w: any) => [w.name, w.distance]), [['Maas', 250]] /* the 50 m gap is a sliver, so the Maas parts merge */);
  });

  it('drops slivers under 100 m without a warning and merges the water around them', () => {
    const w = (id: number | undefined, name: string | undefined, from: number, distance: number, warn = false) => ({
      distanceFromStart: from, distance, ...(id ? { waterBodyId: id } : {}), ...(name ? { name } : {}),
      warnings: warn ? [{ type: 'origin' as const, level: 'caution' as const, origin: 'imported', message: 'm', code: 'ORIGIN_UNREVIEWED' as const, params: { origin: 'imported' } }] : [],
    });
    const itinerary = () => [
      { kind: 'start', distanceFromStart: 0, leg: { distance: 1000 } },
      { kind: 'end', distanceFromStart: 1000 },
    ] as any[];
    // Maas, 32 m other canal, Maas -> one Maas part (the sliver is not counted).
    let it = itinerary();
    attachWaters(it, [w(1, 'Maas', 0, 400), w(2, 'Bosscherveld', 400, 32), w(1, 'Maas', 432, 568)]);
    assert.deepStrictEqual(it[0].leg.waters.map((x: any) => [x.name, x.distance]), [['Maas', 968]]);
    // The same sliver with a warning stays.
    it = itinerary();
    attachWaters(it, [w(1, 'Maas', 0, 400), w(2, 'Bosscherveld', 400, 32, true), w(1, 'Maas', 432, 568)]);
    assert.deepStrictEqual(it[0].leg.waters.map((x: any) => x.name), ['Maas', 'Bosscherveld', 'Maas']);
    // An unnamed gap of 100 m or more keeps the two parts apart.
    it = itinerary();
    attachWaters(it, [w(1, 'Maas', 0, 400), w(undefined, undefined, 400, 100), w(1, 'Maas', 500, 500)]);
    assert.deepStrictEqual(it[0].leg.waters.map((x: any) => [x.name, x.distance]), [['Maas', 400], ['Maas', 500]]);
    // Top-level description is not touched by this.
  });

  it('locates warnings by route segment, splits at gaps, and clips them to each itinerary leg', () => {
    // Six route segments along lat 52; graph edges: segment 1 is two edges.
    const coords: Array<[number, number]> = [0, 1, 2, 3, 4, 5, 6].map(i => [5 + i * 0.01, 52]);
    const cum = coords.map((_, i) => i * 100);
    const units = [0, 1, 1, 2, 3, 4, 5].map(seg => ({ distance: seg === 1 ? 50 : 100, seg }));
    const notice = { severity: 1, text: 'Mind the weir', name: null };
    const described = {
      perPair: [{ seq: 1 }, { seq: 1, notices: [9] }, { seq: 1, notices: [9] }, { seq: 1 }, { seq: 1, notices: [9] }, { seq: 1, notices: [9] }, { seq: 1 }],
      sequences: { '1': { waterBodyId: 7, origin: 'pipeline', originWarn: false, depthQuality: 'charted', depthQualityWarn: false } },
      waterBodies: { '7': { name: 'Maas', kind: 'river' } },
      notices: { '9': notice },
    };
    const d = buildRouteDescription(units, described, { coords, cum })!;
    const w = d[0].warnings[0];
    // Segment 1 (both its edges), then a gap, then segments 3-4.
    assert.deepStrictEqual(w.at!.map(l => [l.coordIndex, l.toCoordIndex, l.distanceFromStart, l.distance]), [[1, 2, 100, 100], [3, 5, 300, 200]]);

    // Turn at vertex 4: the second stretch is cut in two, and neither part
    // touches the stretch on the other leg.
    const itinerary: any[] = [
      { kind: 'start', distanceFromStart: 0, coordIndex: 0, leg: { distance: 400 } },
      { kind: 'turn', distanceFromStart: 400, coordIndex: 4, leg: { distance: 200 } },
      { kind: 'end', distanceFromStart: 600, coordIndex: 6 },
    ];
    attachWaters(itinerary, d, { coords, cum });
    const at = (i: number) => itinerary[i].leg.waters[0].warnings[0].at.map((l: any) => [l.coordIndex, l.toCoordIndex]);
    assert.deepStrictEqual(at(0), [[1, 2], [3, 4]]);
    assert.deepStrictEqual(at(1), [[4, 5]]);
    // The description itself is left whole.
    assert.strictEqual(d[0].warnings[0].at!.length, 2);

    // A warning located only on the first leg is not listed on the second.
    const only = buildRouteDescription(units, { ...described, perPair: described.perPair.map((p, i) => (i < 3 ? p : { seq: 1 })) }, { coords, cum })!;
    const it2: any[] = itinerary.map(p => ({ ...p, leg: p.leg && { distance: p.leg.distance } }));
    attachWaters(it2, only, { coords, cum });
    assert.strictEqual(it2[0].leg.waters[0].warnings.length, 1);
    assert.strictEqual(it2[1].leg.waters[0].warnings.length, 0);
  });

  it('returns undefined when nothing has a name or a warning', () => {
    assert.strictEqual(buildRouteDescription([{ distance: 10 }], { perPair: [null], sequences: {}, waterBodies: {}, notices: {} }), undefined);
  });
});

describe('id collisions between regional files', () => {
  const dirs: string[] = [];
  const opened: DatabaseSync[] = [];
  function handle(fx: Fixture, file: string) {
    const d = tmpDir();
    dirs.push(d);
    const p = path.join(d, file);
    buildDb(p, file, fx);
    const db = new DatabaseSync(p);
    opened.push(db);
    const edgeCols = db.prepare("PRAGMA table_info('edges')").all() as Array<{ name: string }>;
    return { db, path: p, flags: detectDescribeFlags(db, edgeCols) };
  }
  after(() => {
    opened.forEach(closeQuietly);
    dirs.forEach(d => fs.rmSync(d, { recursive: true, force: true }));
  });

  it('accepts files that agree', () => {
    const a = handle({}, 'a_navlines.sqlite');
    const b = handle({}, 'b_navlines.sqlite');
    assert.strictEqual(findDescribeCollision(b, [a]), null);
  });

  it('names both files and the id when a sequence has different end nodes', () => {
    const a = handle({}, 'a_navlines.sqlite');
    const b = handle({ sequences: [{ id: 12, a: 2, b: 4, wb: 100, origin: 1, quality: 4 }] }, 'b_navlines.sqlite');
    const err = findDescribeCollision(b, [a])!;
    assert.ok(err, 'expected a collision');
    assert.match(err, /edge sequence id 12/);
    assert.match(err, /a_navlines\.sqlite/);
    assert.match(err, /b_navlines\.sqlite/);
  });

  it('names both files and the id when a water body has a different name or kind', () => {
    const a = handle({}, 'a_navlines.sqlite');
    const byName = handle({ waterBodies: [{ id: 100, name: 'Anders', kind: 1 }, { id: 200, name: 'Meer', kind: 3 }] }, 'b_navlines.sqlite');
    assert.match(findDescribeCollision(byName, [a])!, /water body id 100.*a_navlines\.sqlite.*b_navlines\.sqlite|water body id 100.*b_navlines\.sqlite.*a_navlines\.sqlite/);
    const byKind = handle({ waterBodies: [{ id: 100, name: 'Kanaal', kind: 2 }, { id: 200, name: 'Meer', kind: 3 }] }, 'c_navlines.sqlite');
    assert.match(findDescribeCollision(byKind, [a])!, /water body id 100/);
  });

  it('ignores a file without the tables', () => {
    const a = handle({}, 'a_navlines.sqlite');
    const old = handle({ plain: true }, 'old_navlines.sqlite');
    assert.strictEqual(findDescribeCollision(old, [a]), null);
    assert.strictEqual(findDescribeCollision(a, [old]), null);
  });

  it('skips a partner whose description is already off', () => {
    const a = handle({}, 'a_navlines.sqlite');
    const b = handle({ sequences: [{ id: 12, a: 2, b: 4, wb: 100, origin: 1, quality: 4 }] }, 'b_navlines.sqlite');
    assert.ok(findDescribeCollision(a, [b]), 'a clashes with a healthy b');
    assert.strictEqual(findDescribeCollision(a, [{ ...b, describeError: 'already off' }]), null);
  });

  it('after the first file is evicted and reloaded, it is not switched off by the colliding one', async () => {
    const dir = tmpDir();
    dirs.push(dir);
    buildDb(path.join(dir, 'a_navlines.sqlite'), 'AAA');
    buildDb(path.join(dir, 'b_navlines.sqlite'), 'BBB', { sequences: [{ id: 12, a: 2, b: 4, wb: 100, origin: 1, quality: 4 }, { id: 11, a: 0, b: 2, wb: 100, origin: 1, quality: 4 }, { id: 21, a: 4, b: 5, wb: 200, origin: 2, quality: 0 }] });
    const db = createDirectoryDatabase(dir, true);
    await db.init();
    await db.loadGraph();
    try {
      await db.loadDatabaseGraph('a_navlines.sqlite');
      await db.loadDatabaseGraph('b_navlines.sqlite'); // collides with a: b off
      await db.unloadDatabaseGraph('a_navlines.sqlite');
      await db.loadDatabaseGraph('a_navlines.sqlite'); // checked against b, which is already off
      const byName = new Map((await db.getDatabaseCatalog()).map(c => [c.filename, c]));
      assert.strictEqual(byName.get('a_navlines.sqlite')!.descriptionError, null);
      assert.match(byName.get('b_navlines.sqlite')!.descriptionError!, /edge sequence id 12/);
    } finally {
      await db.close();
    }
  });

  it('a colliding file still loads and routes, but its description is off and the catalog says why', async () => {
    const dir = tmpDir();
    dirs.push(dir);
    buildDb(path.join(dir, 'a_navlines.sqlite'), 'AAA');
    buildDb(path.join(dir, 'b_navlines.sqlite'), 'BBB', { sequences: [{ id: 12, a: 2, b: 4, wb: 100, origin: 1, quality: 4 }, { id: 11, a: 0, b: 2, wb: 100, origin: 1, quality: 4 }, { id: 21, a: 4, b: 5, wb: 200, origin: 2, quality: 0 }] });
    const db = createDirectoryDatabase(dir, true);
    await db.init();
    await db.loadGraph();
    await db.loadDatabaseGraph('a_navlines.sqlite');
    await db.loadDatabaseGraph('b_navlines.sqlite');
    try {
      const catalog = await db.getDatabaseCatalog();
      const byName = new Map(catalog.map(c => [c.filename, c]));
      assert.strictEqual(byName.get('a_navlines.sqlite')!.descriptionError, null);
      assert.match(byName.get('b_navlines.sqlite')!.descriptionError!, /edge sequence id 12/);
      assert.strictEqual(byName.get('b_navlines.sqlite')!.state, 'loaded');
      const engine = new RoutingEngine(db, testOptions(DEFAULT_CONFIG, { draft: 0, beam: 4, airDraft: 0 }));
      const route = await engine.calculateRoute({
        start: { latitude: LAT, longitude: LONS[0] },
        end: { latitude: LAT, longitude: LONS[5] },
        minCoastDistance: 0,
      });
      assert.ok(route.totalDistance! > 0);
      assert.ok(route.description, 'file a still describes');
    } finally {
      await db.close();
    }
  });
});

// Real data: a navline build from the pipeline (never the live data dir, and
// never the provenance database). Skipped when the file is not there.
const REAL = process.env.ROUTEIQ_NAVLINES_DB ?? '/tmp/nl_build/nl_navlines.sqlite';
/** Whether `file` is a build in the current format (POI model). routeiq refuses
 *  older builds, so a test that routes over one is skipped, not failed. */
function isCurrentFormat(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const poiCols = (db.prepare("PRAGMA table_info('pois')").all() as Array<{ name: string }>).map(c => c.name);
    const edgePois = db.prepare("PRAGMA table_info('edge_pois')").all();
    return poiCols.includes('parent_id') && edgePois.length > 0;
  } finally {
    db.close();
  }
}
describe('real navline database', { skip: !isCurrentFormat(REAL) }, () => {
  let dir: string;
  before(() => {
    dir = tmpDir();
    fs.copyFileSync(REAL, path.join(dir, 'nl_navlines.sqlite'));
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  async function nijmegenMaastricht(lang?: string) {
    const db = createDirectoryDatabase(dir, true);
    await db.init();
    await db.loadGraph();
    const engine = new RoutingEngine(db, testOptions({ ...DEFAULT_CONFIG }, { draft: 1.0, beam: 3, airDraft: 0 }));
    try {
      return await engine.calculateRoute({
        start: { latitude: 51.8497, longitude: 5.8680 },
        end: { latitude: 50.8498, longitude: 5.6900 },
        minCoastDistance: 0,
        ...(lang ? { lang } : {}),
      });
    } finally {
      await db.close();
    }
  }

  it('Nijmegen to Maastricht runs through named waters with warnings', async () => {
    const route = await nijmegenMaastricht();
    const names = (route.description ?? []).map(l => l.name).filter(Boolean);
    assert.ok(names.length > 0, 'expected named legs');
    assert.ok(names.some(n => /Maas/.test(n!)), `expected a Maas leg, got ${names.join(', ')}`);
    const total = route.description!.reduce((t, l) => t + l.distance, 0);
    assert.ok(Math.abs(total - route.totalDistance!) < 50, `description covers ${total} of ${route.totalDistance}`);
    assert.ok(route.itinerary!.some(p => (p.leg?.waters?.length ?? 0) > 0));
  });

  it('an edge in a non-charted or imported sequence yields warnings', () => {
    const db = new DatabaseSync(path.join(dir, 'nl_navlines.sqlite'));
    try {
      const edgeCols = db.prepare("PRAGMA table_info('edges')").all() as Array<{ name: string }>;
      const handle = { db, path: 'nl_navlines.sqlite', flags: detectDescribeFlags(db, edgeCols) };
      const rows = db.prepare(`SELECT e.source, e.target, es.origin_id, es.depth_quality_id FROM edges e
        JOIN edge_sequences es ON es.id = e.edge_sequence_id
        WHERE es.depth_quality_id <> 4 OR es.origin_id IN (2, 5) LIMIT 20`).all() as Array<{ source: number; target: number }>;
      assert.ok(rows.length > 0, 'this build has non-charted or imported sequences');
      const r = describePairs([handle], rows.map(x => ({ source: x.source, target: x.target })));
      assert.ok(Object.values(r.sequences).some(sq => sq.depthQualityWarn || sq.originWarn));
    } finally {
      db.close();
    }
  });

  it('lang fr reads the Maas as Meuse when a French name exists', async () => {
    const wanted = new DatabaseSync(path.join(dir, 'nl_navlines.sqlite'));
    let hasFr: boolean;
    try {
      hasFr = (wanted.prepare("SELECT COUNT(*) AS c FROM water_body_names WHERE lang = 'fr' AND name LIKE 'Meuse%'").get() as { c: number }).c > 0;
    } finally {
      wanted.close();
    }
    const route = await nijmegenMaastricht('fr');
    const names = (route.description ?? []).map(l => l.name ?? '');
    if (hasFr) assert.ok(names.some(n => /Meuse/.test(n)), `got ${names.join(', ')}`);
    else assert.ok(names.length > 0);
  });
});

// Warning levels are decided server-side so every client shows the same; the
// webapp renders `level` as sent.
describe('warning levels', () => {
  it('maps notice severities 0 info, 1 caution, 2 depth and 3 prohibited', () => {
    assert.strictEqual(noticeLevel(0), 'info');
    assert.strictEqual(noticeLevel(1), 'caution');
    assert.strictEqual(noticeLevel(2), 'danger');
    assert.strictEqual(noticeLevel(3), 'danger');
    // A severity the pipeline adds later is never read as harmless.
    assert.strictEqual(noticeLevel(-1), 'caution');
    assert.strictEqual(noticeLevel(4), 'danger');
  });

  it('only an unknown depth quality is a caution', () => {
    assert.strictEqual(depthQualityLevel('unknown'), 'caution');
    assert.strictEqual(depthQualityLevel('estimated'), 'info');
  });

  it('puts a level on every description warning', () => {
    const described = {
      perPair: [{ seq: 1, notices: [100, 101, 102, 103] }],
      sequences: {
        '1': { waterBodyId: 7, origin: 'imported', originWarn: true, depthQuality: 'unknown', depthQualityWarn: true },
      },
      waterBodies: { '7': { name: 'Maas', kind: 'river' } },
      notices: {
        '100': { severity: 0, text: 'Ferry', name: null },
        '101': { severity: 1, text: 'Works', name: null },
        '102': { severity: 2, text: 'Silting', name: null },
        '103': { severity: 3, text: 'No entry', name: null },
      },
    };
    const d = buildRouteDescription([{ distance: 500 }], described)!;
    assert.deepStrictEqual(
      d[0].warnings.map((w) => [w.type, w.level]),
      [['depth_quality', 'caution'], ['origin', 'caution'], ['notice', 'info'], ['notice', 'caution'], ['notice', 'danger'], ['notice', 'danger']],
    );
    // Purely additive: the existing fields are unchanged.
    const n = d[0].warnings[5] as any;
    assert.deepStrictEqual([n.severity, n.text, n.message], [3, 'No entry', 'No entry']);
  });
});

describe('leg warnings', () => {
  // draft 2.0 + margin 0.3, beam 4.0 + margin 2.0
  const vessel = { requiredDepth: 2.3, beam: 4.0, requiredWidth: 6.0 };

  it('nothing for a leg deep and wide enough, or without data', () => {
    assert.deepStrictEqual(legWarnings({ minDepth: 2.3, minWidth: 6.0 }, vessel), []);
    assert.deepStrictEqual(legWarnings({}, vessel), []);
  });

  it('shallow without tide is a danger', () => {
    assert.deepStrictEqual(legWarnings({ minDepth: 1.5 }, vessel), [
      { type: 'shallow', code: 'LEG_SHALLOW', params: { minDepth: 1.5 }, level: 'danger', minDepth: 1.5, requiredDepth: 2.3, message: 'Shallow (1.5m)' },
    ]);
    // A passage depth equal to the charted one means no tide was added.
    assert.strictEqual(legWarnings({ minDepth: 1.5, minDepthAtPassage: 1.5 }, vessel)[0].message, 'Shallow (1.5m)');
  });

  it('shallow the tide covers is a caution, exactly at the threshold included', () => {
    const [w] = legWarnings({ minDepth: 1.5, minDepthAtPassage: 2.3 }, vessel);
    assert.strictEqual(w.level, 'caution');
    assert.strictEqual(w.message, 'Shallow (1.5m charted, 2.3m at passage)');
    assert.strictEqual((w as any).minDepthAtPassage, 2.3);
    assert.strictEqual(legWarnings({ minDepth: 1.5, minDepthAtPassage: 2.2999 }, vessel)[0].level, 'danger');
  });

  it('narrower than the beam is a danger, within the margin a caution', () => {
    assert.deepStrictEqual(legWarnings({ minWidth: 3.9 }, vessel), [
      { type: 'narrow', code: 'LEG_NARROW', params: { minWidth: 3.9 }, level: 'danger', minWidth: 3.9, beam: 4.0, requiredWidth: 6.0, message: 'Narrow (3.9m)' },
    ]);
    assert.strictEqual(legWarnings({ minWidth: 4.0 }, vessel)[0].level, 'caution');
    assert.strictEqual(legWarnings({ minWidth: 5.9 }, vessel)[0].level, 'caution');
  });

  it('a clearance under the air draft plus margin is a danger, like shallow water', () => {
    // Air draft 15.56 + the default 1.5 margin is 17.060000000000002 in
    // floating point (the sum behind the original report); the payload
    // carries it rounded.
    const tall = { ...vessel, requiredAirDraft: 15.56 + 1.5 };
    assert.notStrictEqual(tall.requiredAirDraft, 17.06); // the fixture is noisy
    assert.deepStrictEqual(legWarnings({ maxAirDraft: 6.7 }, tall), [
      {
        type: 'low_clearance',
        code: 'LEG_LOW_CLEARANCE',
        // The raw figures the message was worded from, noise and all.
        params: { maxAirDraft: 6.7, requiredAirDraft: 15.56 + 1.5 },
        level: 'danger',
        maxAirDraft: 6.7,
        requiredAirDraft: 17.06,
        message: 'Low clearance (6.7m, need 17.1m)',
      },
    ]);
    assert.deepStrictEqual(legWarnings({ maxAirDraft: 17.06 + 0.01 }, tall), []);
    // Exactly the required height clears, despite the sum's float noise...
    assert.deepStrictEqual(legWarnings({ maxAirDraft: 17.06 }, tall), []);
    // ...and a real 1 cm shortfall is still a danger, printed to the
    // centimetre because one decimal would read 17.1 against 17.1.
    const [short] = legWarnings({ maxAirDraft: 17.05 }, tall);
    assert.strictEqual(short.level, 'danger');
    assert.strictEqual(short.message, 'Low clearance (17.05m, need 17.06m)');
    // Without a required air draft there is nothing to test against.
    assert.deepStrictEqual(legWarnings({ maxAirDraft: 6.7 }, vessel), []);
  });

  it('limitPair prints a second decimal only when one would hide the gap', () => {
    assert.deepStrictEqual(limitPair(6.7, 17.06), ['6.7', '17.1']);
    assert.deepStrictEqual(limitPair(17.05, 17.06), ['17.05', '17.06']);
    assert.deepStrictEqual(limitPair(2.29, 2.3), ['2.29', '2.30']);
    assert.deepStrictEqual(limitPair(2.2, 2.3), ['2.2', '2.3']);
  });

  it('a depth exactly at the limit is enough, despite float noise', () => {
    // draft 2.1 + margin 0.2 is 2.3000000000000003.
    const v = { requiredDepth: 2.1 + 0.2, beam: 4.0, requiredWidth: 6.0 };
    assert.notStrictEqual(v.requiredDepth, 2.3); // the fixture is noisy
    assert.deepStrictEqual(legWarnings({ minDepth: 2.3 }, v), []);
    // A tide that brings it exactly to the limit makes it a caution.
    assert.strictEqual(legWarnings({ minDepth: 1.0, minDepthAtPassage: 2.3 }, v)[0].level, 'caution');
    const [w] = legWarnings({ minDepth: 2.29 }, v);
    assert.deepStrictEqual([w.type, w.level, (w as any).requiredDepth], ['shallow', 'danger', 2.3]);
  });

  it('a width exactly at the limit is enough, despite float noise', () => {
    // beam 2.2 + margin 0.1 is 2.3000000000000003.
    const v = { requiredDepth: 1.0, beam: 2.2, requiredWidth: 2.2 + 0.1 };
    assert.notStrictEqual(v.requiredWidth, 2.3); // the fixture is noisy
    assert.deepStrictEqual(legWarnings({ minWidth: 2.3 }, v), []);
    const [w] = legWarnings({ minWidth: 2.29 }, v);
    assert.deepStrictEqual([w.type, w.level, (w as any).requiredWidth], ['narrow', 'caution', 2.3]);
  });

  it('lists the worst first', () => {
    const ws = legWarnings({ minDepth: 1.5, minDepthAtPassage: 2.5, minWidth: 3 }, vessel);
    assert.deepStrictEqual(ws.map((w) => [w.type, w.level]), [['narrow', 'danger'], ['shallow', 'caution']]);
  });
});

describe('nameEndpoints', () => {
  const ends = (total: number): any[] => [
    { kind: 'start', latitude: 52, longitude: 5, distanceFromStart: 0, coordIndex: 0 },
    { kind: 'end', latitude: 52, longitude: 5.1, distanceFromStart: total, coordIndex: 9 },
  ];
  const leg = (from: number, dist: number, name?: string): any => ({
    distanceFromStart: from, distance: dist, ...(name ? { name } : {}), warnings: [],
  });

  it('prefers a nearby POI over the water', () => {
    const it = ends(5000);
    nameEndpoints(it, [leg(0, 5000, 'Kanaal')], (_lat, lon) => (lon === 5 ? 'Jachthaven' : undefined));
    assert.deepStrictEqual([it[0].name, it[0].nameSource], ['Jachthaven', 'poi']);
    assert.deepStrictEqual([it[1].name, it[1].nameSource], ['Kanaal', 'water']);
  });

  it('looks past an unnamed basin at the quay, but not further than the reach', () => {
    const it = ends(10000);
    const r = ENDPOINT_WATER_REACH_M;
    nameEndpoints(
      it,
      [leg(0, r - 100), leg(r - 100, 4000, 'Rivier'), leg(r + 3900, 4000, 'Meer'), leg(r + 7900, 10000 - r - 7900)],
      () => undefined,
    );
    assert.strictEqual(it[0].name, 'Rivier');
    // The end lies in an unnamed stretch longer than the reach: no name.
    assert.strictEqual(it[1].name, undefined);
    assert.strictEqual(it[1].nameSource, undefined);
    // Just inside the reach, the named water before it counts.
    const near = ends(5000 + r - 100);
    nameEndpoints(near, [leg(0, 5000, 'Rivier'), leg(5000, r - 100)], () => undefined);
    assert.deepStrictEqual([near[1].name, near[1].nameSource], ['Rivier', 'water']);
  });

  it('counts the reach from where the connector to the graph ends', () => {
    const it = ends(10000);
    // 900 m of connector at each end, then 300 m of unnamed water.
    const d = [leg(0, 1200), leg(1200, 7600, 'IJmeer'), leg(8800, 1200)];
    nameEndpoints(it, d, () => undefined);
    assert.ok(it.every(p => p.name === undefined), 'beyond the reach without the connectors');
    nameEndpoints(it, d, () => undefined, { start: 900, end: 900 });
    assert.deepStrictEqual(it.map(p => p.name), ['IJmeer', 'IJmeer']);
  });

  it('leaves both ends unnamed without POIs or a description', () => {
    const it = ends(5000);
    nameEndpoints(it, undefined, () => undefined);
    assert.ok(it.every(p => p.name === undefined && p.nameSource === undefined));
  });
});
