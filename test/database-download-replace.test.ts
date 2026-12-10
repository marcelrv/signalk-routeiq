/**
 * A downloaded database replaces its previous version, identified by filename
 * (the database files carry no stable dataset id): an installed copy is
 * overwritten and a disabled copy is deleted. Other files are never touched,
 * even with the same country — zeeland.sqlite was a different dataset from the
 * later europe_nl_nl-routing.sqlite, not an older version of it.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'node:zlib';
import { Readable } from 'node:stream';
import assert from 'node:assert';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Router } from 'express';
import { ServerAPI } from '@signalk/server-api';
import { RoutingEngine } from 'routeiq-core';
import { ApiHandler } from '../dist-tsc/api.js';
import { DEFAULT_CONFIG } from '../dist-tsc/types.js';
import { createDirectoryDatabase } from '../dist-tsc/data-dir.js';
import { testOptions } from './engine-helper.js';
import { upgradeToPoiModel } from './poi-model-fixture.js';

const CATALOG_URL =
  'https://raw.githubusercontent.com/marcelrv/signalk-router-data/main/routing-index.json';
const DOWNLOAD_URL =
  'https://github.com/marcelrv/signalk-router-data/releases/download/routing-databases-latest/';

const tmpDirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'routeiq-replace-'));
  tmpDirs.push(d);
  return d;
}

/** A minimal region file of the current format. */
function buildRegion(
  file: string,
  o: { country: string; name: string; updated: string; lat: number; lon: number },
): void {
  const raw = new DatabaseSync(file, { open: true });
  const run = (sql: string, params: unknown[] = []) => raw.prepare(sql).run(...(params as any[]));
  run(`CREATE TABLE metadata (
    id INTEGER PRIMARY KEY AUTOINCREMENT, country TEXT NOT NULL,
    name TEXT NOT NULL, description TEXT, last_update_date TEXT NOT NULL,
    bounding_box TEXT
  )`);
  run(
    `INSERT INTO metadata (country, name, description, last_update_date, bounding_box)
     VALUES (?, ?, '', ?, ?)`,
    [
      o.country,
      o.name,
      o.updated,
      JSON.stringify({ min_lat: o.lat - 0.5, min_lon: o.lon - 0.5, max_lat: o.lat + 0.5, max_lon: o.lon + 0.5 }),
    ],
  );
  run(`CREATE TABLE nodes (id INTEGER PRIMARY KEY, lat REAL, lon REAL, resolution REAL DEFAULT 0.0, node_depth REAL DEFAULT -1, region_id INTEGER)`);
  run(`CREATE TABLE edges (
    source INTEGER, target INTEGER, distance REAL, min_depth REAL,
    max_air_draft REAL, min_width REAL, cost_factor REAL DEFAULT 1.0,
    distance_to_land REAL, edge_type_id INTEGER DEFAULT 0,
    traffic_mode INTEGER DEFAULT 0, edge_kind_id INTEGER DEFAULT 0
  )`);
  run(`CREATE TABLE pois (id INTEGER PRIMARY KEY, name TEXT, type_id INTEGER, properties TEXT, lat REAL, lon REAL)`);
  upgradeToPoiModel(raw);
  raw.close();
}

const NL_OLD = { country: 'NL', name: 'Netherlands waterways', updated: '2026-07-24T00:00:00Z', lat: 51.5, lon: 3.5 };
const NL_NEW = { ...NL_OLD, updated: '2026-12-09T22:20:40Z' };
const BE = { country: 'BE', name: 'Belgium', updated: '2026-01-01T00:00:00Z', lat: 51.0, lon: 4.5 };

let originalFetch: typeof fetch;
let served: Buffer = Buffer.alloc(0);
beforeEach(() => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    ({
      ok: true,
      status: 200,
      body: Readable.toWeb(Readable.from(served)),
    }) as unknown as Response) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** The region files in a directory, in either state (not the overlay). */
function regionFiles(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((f) => f.includes('.sqlite') && !f.startsWith('user-edits'))
    .sort();
}

/** Gzipped bytes of a region file built in a scratch directory. */
function gzippedRegion(o: typeof NL_NEW): Buffer {
  const scratch = tmpDir();
  const file = path.join(scratch, 'build.sqlite');
  buildRegion(file, o);
  return zlib.gzipSync(fs.readFileSync(file));
}

async function handlerOn(dir: string, reloads: string[]) {
  const app = {
    debug: () => {},
    error: () => {},
    setPluginStatus: () => {},
    getSelfPath: () => undefined,
  } as unknown as ServerAPI;
  const handler = new ApiHandler(
    { ...DEFAULT_CONFIG, routingDataDir: dir, catalogUrl: CATALOG_URL },
    app,
  );
  const db = createDirectoryDatabase(dir, true);
  await db.init();
  handler.setComponents(db, new RoutingEngine(db, testOptions({ ...DEFAULT_CONFIG })));
  handler.onReloadRequested = async (d: string) => {
    reloads.push(d);
  };
  return { router: handler.getRouter(), db };
}

function post(router: Router, url: string, body: unknown): Promise<{ status: number; body: any }> {
  return call(router, 'POST', url, body);
}

function call(router: Router, method: string, url: string, body: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = {
      method,
      url,
      path: url,
      originalUrl: '/router' + url,
      headers: {},
      query: {},
      body,
      skIsAuthenticated: true,
      skPrincipal: { identifier: 'test', permissions: 'admin' },
    };
    const res = {
      statusCode: 200,
      headersSent: false,
      header: () => res,
      setHeader: () => res,
      getHeader: () => undefined,
      status(code: number) {
        res.statusCode = code;
        return res;
      },
      json: (b: unknown) => resolve({ status: res.statusCode, body: b }),
      send: (b: unknown) => resolve({ status: res.statusCode, body: b }),
      end: () => resolve({ status: res.statusCode, body: undefined }),
    };
    (router as unknown as (q: unknown, s: unknown, n: (err?: unknown) => void) => void)(
      req,
      res,
      (err?: unknown) => reject(err instanceof Error ? err : new Error(`POST ${url} reached no handler`)),
    );
  });
}

describe('download replaces the previous version', () => {
  const download = (router: Router) =>
    post(router, '/databases/download', {
      url: DOWNLOAD_URL + 'europe_nl_nl-routing.sqlite.gz',
      filename: 'europe_nl_nl-routing.sqlite.gz',
    });

  it('deletes the disabled copy of the same file', async () => {
    const dir = tmpDir();
    buildRegion(path.join(dir, 'europe_nl_nl-routing.sqlite.disabled'), NL_OLD);
    served = gzippedRegion(NL_NEW);
    const reloads: string[] = [];
    const { router, db } = await handlerOn(dir, reloads);
    try {
      const res = await download(router);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(res.body.removedPrevious, ['europe_nl_nl-routing.sqlite.disabled']);
      assert.deepStrictEqual(regionFiles(dir), ['europe_nl_nl-routing.sqlite']);
      assert.deepStrictEqual(reloads, [dir]);
    } finally {
      await db.close();
    }
  });

  it('puts the disabled copy back when the install fails', async () => {
    const dir = tmpDir();
    const disabled = path.join(dir, 'europe_nl_nl-routing.sqlite.disabled');
    buildRegion(disabled, NL_OLD);
    const before = fs.readFileSync(disabled);
    // A directory in the way makes the final rename fail (EISDIR).
    fs.mkdirSync(path.join(dir, 'europe_nl_nl-routing.sqlite'));
    fs.writeFileSync(path.join(dir, 'europe_nl_nl-routing.sqlite', 'keep'), 'x');
    served = gzippedRegion(NL_NEW);
    const { router, db } = await handlerOn(dir, []);
    try {
      const res = await download(router);
      assert.equal(res.status, 500, JSON.stringify(res.body));
      assert.deepStrictEqual(fs.readFileSync(disabled), before, 'the old copy is back, unchanged');
      assert.deepStrictEqual(
        fs.readdirSync(dir).filter((f) => f.includes('.replaced') || f.endsWith('.tmp')),
        [],
      );
    } finally {
      await db.close();
    }
  });

  it('overwrites the installed copy of the same file', async () => {
    const dir = tmpDir();
    buildRegion(path.join(dir, 'europe_nl_nl-routing.sqlite'), NL_OLD);
    served = gzippedRegion(NL_NEW);
    const { router, db } = await handlerOn(dir, []);
    try {
      const res = await download(router);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(res.body.removedPrevious, []);
      assert.deepStrictEqual(regionFiles(dir), ['europe_nl_nl-routing.sqlite']);
      const raw = new DatabaseSync(path.join(dir, 'europe_nl_nl-routing.sqlite'));
      const row = raw.prepare('SELECT last_update_date AS d FROM metadata').get() as { d: string };
      raw.close();
      assert.equal(row.d, NL_NEW.updated);
    } finally {
      await db.close();
    }
  });

  it('leaves databases with another filename alone, whatever their metadata', async () => {
    const dir = tmpDir();
    buildRegion(path.join(dir, 'zeeland.sqlite'), NL_OLD);
    buildRegion(path.join(dir, 'belgium.sqlite.disabled'), BE);
    served = gzippedRegion(NL_NEW);
    const { router, db } = await handlerOn(dir, []);
    try {
      const res = await download(router);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(regionFiles(dir), [
        'belgium.sqlite.disabled',
        'europe_nl_nl-routing.sqlite',
        'zeeland.sqlite',
      ]);
    } finally {
      await db.close();
    }
  });
});


describe('same-database requests do not overlap', () => {
  it('refuses a second download and a switch of a file while it is being downloaded', async () => {
    const dir = tmpDir();
    buildRegion(path.join(dir, 'europe_nl_nl-routing.sqlite.disabled'), NL_OLD);
    const bytes = gzippedRegion(NL_NEW);
    // The first download's body stays open until released.
    const body = new Readable({ read() {} });
    let first = true;
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        body: Readable.toWeb(first ? ((first = false), body) : Readable.from(bytes)),
      }) as unknown as Response) as typeof fetch;
    const { router, db } = await handlerOn(dir, []);
    try {
      const req = {
        url: DOWNLOAD_URL + 'europe_nl_nl-routing.sqlite.gz',
        filename: 'europe_nl_nl-routing.sqlite.gz',
      };
      const running = post(router, '/databases/download', req);
      // Its temp file exists once it holds the database: wait for that, not a
      // fixed delay.
      const tmp = path.join(dir, 'europe_nl_nl-routing.sqlite.tmp');
      for (let i = 0; i < 1000 && !fs.existsSync(tmp); i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.ok(fs.existsSync(tmp), 'the first download started writing');

      const second = await post(router, '/databases/download', req);
      assert.equal(second.status, 409, JSON.stringify(second.body));
      const toggle = await post(router, '/databases/enabled', {
        filename: 'europe_nl_nl-routing.sqlite',
        enabled: true,
      });
      assert.equal(toggle.status, 409, JSON.stringify(toggle.body));

      body.push(bytes);
      body.push(null);
      const done = await running;
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.deepStrictEqual(regionFiles(dir), ['europe_nl_nl-routing.sqlite']);

      // Released again: the switch works now.
      const after = await post(router, '/databases/enabled', {
        filename: 'europe_nl_nl-routing.sqlite',
        enabled: false,
      });
      assert.equal(after.status, 200, JSON.stringify(after.body));
    } finally {
      await db.close();
    }
  });
});
