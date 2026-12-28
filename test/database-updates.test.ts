/**
 * The check for newer versions of installed databases, its API and Signal K
 * notification, and the two installer guards: a download this version cannot
 * read is refused, and one that stops sending data is given up on. Downloads
 * and the catalog come from a local HTTP server, never the network.
 */
import * as fs from "fs";
import * as http from "node:http";
import * as os from "os";
import * as path from "path";
import assert from "node:assert";
import { after, before, describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Router } from "express";
import { ServerAPI } from "@signalk/server-api";
import { ApiHandler } from "../dist-tsc/api.js";
import { pluginConstructor } from "../dist-tsc/index.js";
import { DEFAULT_CONFIG } from "../dist-tsc/types.js";
import {
  DatabaseUpdateChecker,
  computeUpdates,
  databaseUpdatesMode,
  NOTIFICATION_PATH,
  type DatabaseUpdatesMode,
  type InstalledDatabase,
} from "../dist-tsc/database-updates.js";
import { fetchCatalog } from "../dist-tsc/catalog.js";
import { createDirectoryDatabase } from "../dist-tsc/data-dir.js";
import { upgradeToPoiModel } from "./poi-model-fixture.js";

const tmpDirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "routeiq-updates-"));
  tmpDirs.push(d);
  return d;
}

const OLD = "2026-07-24T00:00:00Z";
const NEW = "2026-12-09T22:20:40Z";

/** A minimal region file. */
function buildRegion(
  file: string,
  updated: string,
  formatGeneration = 0,
): void {
  const raw = new DatabaseSync(file);
  raw.exec(`CREATE TABLE metadata (
    id INTEGER PRIMARY KEY, country TEXT, name TEXT, description TEXT,
    last_update_date TEXT, bounding_box TEXT)`);
  raw
    .prepare(`INSERT INTO metadata VALUES (1, 'NL', 'Netherlands', '', ?, ?)`)
    .run(
      updated,
      JSON.stringify({ min_lat: 51, min_lon: 3, max_lat: 52, max_lon: 4 }),
    );
  raw.exec(
    `CREATE TABLE nodes (id INTEGER PRIMARY KEY, lat REAL, lon REAL, resolution REAL, node_depth REAL, region_id INTEGER)`,
  );
  raw.exec(`CREATE TABLE edges (
    source INTEGER, target INTEGER, distance REAL, min_depth REAL,
    max_air_draft REAL, min_width REAL, cost_factor REAL,
    distance_to_land REAL, edge_type_id INTEGER, traffic_mode INTEGER, edge_kind_id INTEGER)`);
  raw.exec(
    `CREATE TABLE pois (id INTEGER PRIMARY KEY, name TEXT, type_id INTEGER, properties TEXT, lat REAL, lon REAL)`,
  );
  upgradeToPoiModel(raw, { formatGeneration });
  raw.close();
}

function regionBytes(updated: string, formatGeneration = 0): Buffer {
  const file = path.join(tmpDir(), "build.sqlite");
  buildRegion(file, updated, formatGeneration);
  return fs.readFileSync(file);
}

// --- a local catalog and download server ------------------------------------

let server: http.Server;
let base = "";
const routes = new Map<string, (res: http.ServerResponse) => void>();
let catalogHits = 0;

before(async () => {
  server = http.createServer((req, res) => {
    const handler = routes.get(req.url ?? "");
    if (handler) handler(res);
    else res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  for (const d of tmpDirs.splice(0))
    fs.rmSync(d, { recursive: true, force: true });
});

const region = (
  name: string,
  updated: string | undefined,
  extra: object = {},
) => ({
  id: name,
  name,
  filename: `${name}.sqlite.gz`,
  last_update: updated,
  size_bytes: 1000,
  sha256: "a".repeat(64),
  downloadUrl: `${base}${name}.sqlite.gz`,
  ...extra,
});

/** A catalog URL under which those downloads are trusted. */
const catalogUrl = () => base + "routing-index.json";

function serveCatalog(regions: object[]): string {
  routes.set("/routing-index.json", (res) => {
    catalogHits++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ regions }));
  });
  return base + "routing-index.json";
}

const installed = (
  filename: string,
  lastUpdateDate: string | null,
  extra: Partial<InstalledDatabase> = {},
): InstalledDatabase => ({
  filename,
  name: null,
  lastUpdateDate,
  unsupported: false,
  disabled: false,
  ...extra,
});

describe("which databases have an update", () => {
  const names = (list: InstalledDatabase[], regions: object[]) =>
    computeUpdates(list, { regions: regions as never }, catalogUrl()).map(
      (u) => u.filename,
    );

  it("takes a newer catalog date, not the same or an older one", () => {
    const list = [
      installed("a.sqlite", OLD),
      installed("b.sqlite", NEW),
      installed("c.sqlite", NEW),
    ];
    assert.deepStrictEqual(
      names(list, [region("a", NEW), region("b", NEW), region("c", OLD)]),
      ["a.sqlite"],
    );
  });

  it("compares dates as dates", () => {
    assert.deepStrictEqual(
      names(
        [installed("a.sqlite", "2026-12-09T22:20:40+00:00")],
        [region("a", NEW)],
      ),
      [],
    );
  });

  it("ignores missing and invalid dates", () => {
    const list = [
      installed("a.sqlite", null),
      installed("b.sqlite", "soon"),
      installed("c.sqlite", OLD),
    ];
    assert.deepStrictEqual(
      names(list, [region("a", NEW), region("b", NEW), region("c", undefined)]),
      [],
    );
  });

  it("offers an unreadable file a newer version, or any when its date is unknown", () => {
    const bad = { unsupported: true };
    const list = [
      installed("a.sqlite", null, bad),
      installed("b.sqlite", OLD, bad),
      installed("c.sqlite", NEW, bad),
    ];
    assert.deepStrictEqual(
      names(list, [region("a", NEW), region("b", NEW), region("c", NEW)]),
      ["a.sqlite", "b.sqlite"],
    );
  });

  it("flags disabled databases and never lists what is not installed", () => {
    const updates = computeUpdates(
      [installed("a.sqlite", OLD, { disabled: true })],
      { regions: [region("a", NEW), region("other", NEW)] },
      catalogUrl(),
    );
    assert.equal(updates.length, 1);
    assert.deepStrictEqual(updates[0], {
      filename: "a.sqlite",
      name: "a",
      installedDate: OLD,
      availableDate: NEW,
      sizeBytes: 1000,
      downloadUrl: base + "a.sqlite.gz",
      downloadFilename: "a.sqlite.gz",
      sha256: "a".repeat(64),
      disabled: true,
    });
  });

  it("reads the name from `file` in an older catalog", () => {
    const old = {
      file: "regions/nl/a.sqlite.gz",
      last_update: NEW,
      downloadUrl: base + "a",
    };
    assert.deepStrictEqual(names([installed("a.sqlite", OLD)], [old]), [
      "a.sqlite",
    ]);
  });

  it("offers only downloads the installer would accept", () => {
    const offered = (downloadUrl: string) =>
      names([installed("a.sqlite", OLD)], [region("a", NEW, { downloadUrl })]);
    assert.deepStrictEqual(offered(base + "a.sqlite"), ["a.sqlite"]);
    for (const url of ["https://elsewhere.invalid/a.sqlite", "nonsense"]) {
      assert.deepStrictEqual(offered(url), [], url);
    }
  });

  it("lets a valid date win over an invalid one for the same file", () => {
    const list = [installed("a.sqlite", OLD)];
    assert.deepStrictEqual(
      names(list, [region("a", "soon"), region("a", NEW)]),
      ["a.sqlite"],
    );
    assert.deepStrictEqual(
      names(list, [region("a", NEW), region("a", "soon")]),
      ["a.sqlite"],
    );
  });

  it("skips catalog entries that are not objects", async () => {
    routes.set("/broken.json", (res) =>
      res
        .writeHead(200)
        .end(JSON.stringify({ regions: [null, "x", [], region("a", NEW)] })),
    );
    const catalog = await fetchCatalog(base + "broken.json");
    assert.deepStrictEqual(
      catalog.regions!.map((r) => r.id),
      ["a"],
    );
  });

  it("reads an unknown setting as the default", () => {
    assert.equal(databaseUpdatesMode("off"), "off");
    assert.equal(databaseUpdatesMode("auto"), "auto");
    for (const v of ["notify", "on", undefined, 3]) {
      assert.equal(databaseUpdatesMode(v), "notify");
    }
  });
});

// --- the checker ------------------------------------------------------------

function makeChecker(mode: DatabaseUpdatesMode = "notify") {
  const state = {
    mode,
    offline: false,
    installed: [installed("a.sqlite", OLD)],
    regions: [region("a", NEW)] as object[],
    fetches: 0,
    deltas: [] as { state: string; method: string[]; message: string }[],
    gate: null as Promise<void> | null,
    url: catalogUrl(),
    unreadable: false,
  };
  const checker = new DatabaseUpdateChecker({
    mode: () => state.mode,
    catalogUrl: () => state.url,
    fetchCatalog: async () => {
      state.fetches++;
      // What the catalog held when the fetch started.
      const { regions } = state;
      await state.gate;
      if (state.offline) throw new Error("fetch failed");
      return { regions: regions as never };
    },
    installed: async () => {
      if (state.unreadable) throw new Error("EACCES");
      return state.installed;
    },
    sendDelta: (delta: any) => {
      const [{ path: p, value }] = delta.updates[0].values;
      assert.equal(p, NOTIFICATION_PATH);
      state.deltas.push(value);
    },
  });
  return { checker, state };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !condition(); i++) await wait(5);
  assert.ok(condition(), "timed out waiting");
}

/** Run `fn` collecting what is written with console.log. */
async function captureLog(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines;
}

describe("update checker", () => {
  it("logs being offline once, retries sooner, and recovers", async () => {
    const { checker, state } = makeChecker();
    state.offline = true;
    checker.timings = {
      firstDelayMs: 1,
      intervalMs: 60000,
      retryMs: 5,
      routeWaitMs: 60000,
    };
    const lines = await captureLog(async () => {
      checker.start();
      await until(() => state.fetches >= 3);
      assert.match(checker.status().lastError!, /fetch failed/);
      assert.ok(checker.status().lastCheck);
      assert.deepStrictEqual(checker.status().updates, []);
      state.offline = false;
      await until(() => checker.status().updates.length === 1);
      await wait(20);
    });
    assert.equal(lines.filter((l) => l.includes("Could not check")).length, 1);
    assert.equal(checker.status().lastError, null);
    const after = state.fetches;
    await wait(30);
    assert.equal(state.fetches, after, "the next check is a day away");
    checker.stop();
  });

  it("publishes nothing from a check that finishes after stop", async () => {
    const { checker, state } = makeChecker();
    let release!: () => void;
    state.gate = new Promise((r) => (release = r));
    checker.start();
    const running = checker.check();
    checker.stop();
    release();
    await running;
    assert.deepStrictEqual(checker.status().updates, []);
    assert.equal(checker.status().lastCheck, null);
    assert.deepStrictEqual(state.deltas, []);
    assert.equal(checker.scheduled, false);
  });

  /** A check held on its way, with a newer catalog fetched meanwhile. */
  async function overtakenCheck() {
    const { checker, state } = makeChecker();
    let release!: () => void;
    state.gate = new Promise((r) => (release = r));
    state.regions = [];
    checker.timings = {
      firstDelayMs: 60000,
      intervalMs: 20,
      retryMs: 60000,
      routeWaitMs: 60000,
    };
    checker.start();
    const running = checker.check();
    const order = checker.beginFetch();
    await checker.adopt(
      state.url,
      { regions: [region("a", NEW)] as never },
      order,
    );
    state.gate = null;
    const after = { lastCheck: checker.status().lastCheck };
    await wait(5);
    return { checker, state, release, running, after };
  }

  it("keeps a newer catalog when an older check answers late", async () => {
    const { checker, state, release, running, after } = await overtakenCheck();
    release();
    await running;
    assert.equal(checker.status().updates.length, 1);
    assert.equal(checker.status().lastCheck, after.lastCheck);
    assert.deepStrictEqual(
      state.deltas.map((d) => d.state),
      ["alert"],
    );
    state.regions = [region("a", NEW)];
    await until(() => state.fetches >= 2);
    checker.stop();
  });

  it("keeps a newer result when an older check fails late", async () => {
    const { checker, state, release, running } = await overtakenCheck();
    state.offline = true;
    release();
    await running;
    assert.equal(checker.status().lastError, null);
    state.offline = false;
    state.regions = [region("a", NEW)];
    await until(() => state.fetches >= 2);
    checker.stop();
  });

  it("ignores an adopted catalog that a later check has overtaken", async () => {
    const { checker, state } = makeChecker();
    checker.start();
    const order = checker.beginFetch();
    await checker.check();
    const { lastCheck } = checker.status();
    await wait(5);
    await checker.adopt(state.url, { regions: [] }, order);
    assert.equal(checker.status().updates.length, 1);
    assert.equal(checker.status().lastCheck, lastCheck);
    checker.stop();
  });

  it("replaces the pending timer on restart and clears it on stop", async () => {
    const { checker, state } = makeChecker();
    checker.timings = {
      firstDelayMs: 10,
      intervalMs: 60000,
      retryMs: 60000,
      routeWaitMs: 60000,
    };
    checker.start();
    checker.timings.firstDelayMs = 150;
    checker.start();
    await wait(60);
    assert.equal(state.fetches, 0, "the first timer is gone");
    await until(() => state.fetches === 1);

    checker.timings.firstDelayMs = 10;
    checker.start();
    assert.equal(checker.scheduled, true);
    checker.stop();
    assert.equal(checker.scheduled, false);
    await wait(40);
    assert.equal(state.fetches, 1);
  });

  it("schedules nothing when off, but still checks on request", async () => {
    const { checker, state } = makeChecker("off");
    checker.start();
    assert.equal(checker.scheduled, false);
    await checker.check();
    assert.equal(checker.scheduled, false);
    assert.equal(checker.status().updates.length, 1);
    assert.deepStrictEqual(state.deltas, [], "no notification when off");
    checker.stop();
  });

  it("shares one fetch between concurrent checks", async () => {
    const { checker, state } = makeChecker();
    await Promise.all([checker.check(), checker.check(), checker.check()]);
    assert.equal(state.fetches, 1);
  });

  it("notifies once per new version, silently, and clears when nothing is left", async () => {
    const { checker, state } = makeChecker();
    await checker.check();
    await checker.check();
    assert.deepStrictEqual(
      state.deltas.map((d) => d.state),
      ["alert"],
    );
    assert.deepStrictEqual(state.deltas[0].method, []);

    state.regions = [region("a", "2026-12-20T00:00:00Z")];
    await checker.check();
    assert.deepStrictEqual(
      state.deltas.map((d) => d.state),
      ["alert", "alert"],
    );

    state.installed = [installed("a.sqlite", "2026-12-20T00:00:00Z")];
    await checker.refresh();
    await checker.refresh();
    assert.deepStrictEqual(
      state.deltas.map((d) => d.state),
      ["alert", "alert", "normal"],
    );
  });

  it("rewrites the notification when fewer updates are left", async () => {
    const { checker, state } = makeChecker();
    state.installed = [installed("a.sqlite", OLD), installed("b.sqlite", OLD)];
    state.regions = [region("a", NEW), region("b", NEW)];
    await checker.check();
    state.installed = [installed("a.sqlite", NEW), installed("b.sqlite", OLD)];
    await checker.refresh();
    await checker.refresh();
    assert.deepStrictEqual(
      state.deltas.map((d) => [
        d.state,
        /for a, b\./.test(d.message),
        /for b\./.test(d.message),
      ]),
      [
        ["alert", true, false],
        ["alert", false, true],
      ],
    );
  });

  it("drops the list on a restart, as the installed files may be others", async () => {
    const { checker, state } = makeChecker();
    await checker.check();
    checker.start();
    assert.deepStrictEqual(checker.status().updates, []);
    assert.deepStrictEqual(
      state.deltas.map((d) => d.state),
      ["alert"],
      "not cleared yet",
    );
    await checker.refresh();
    assert.equal(checker.status().updates.length, 1, "from the kept catalog");
    assert.equal(state.fetches, 1);
    checker.stop();
  });

  it("empties the list when switched off, until asked to check", async () => {
    const { checker, state } = makeChecker();
    await checker.check();
    state.mode = "off";
    checker.start();
    await checker.refresh();
    assert.deepStrictEqual(checker.status().updates, []);
    assert.equal(checker.status().lastCheck, null);
    assert.deepStrictEqual(
      state.deltas.map((d) => d.state),
      ["alert", "normal"],
    );
    await checker.check();
    assert.equal(checker.status().updates.length, 1);
    checker.stop();
  });

  it("takes the alert down when the catalog URL changes", async () => {
    const { checker, state } = makeChecker();
    await checker.check();
    state.url = base + "other.json";
    state.offline = true;
    checker.start();
    await captureLog(() => checker.check());
    assert.deepStrictEqual(
      state.deltas.map((d) => d.state),
      ["alert", "normal"],
    );
    assert.deepStrictEqual(checker.status().updates, []);
    checker.stop();
  });

  it("counts an unreadable installed list as a failed check and keeps the list", async () => {
    const { checker, state } = makeChecker();
    await checker.check();
    state.unreadable = true;
    const warn = console.warn;
    console.warn = () => {};
    try {
      await checker.refresh();
    } finally {
      console.warn = warn;
    }
    assert.equal(checker.status().updates.length, 1, "kept after a recompute");
    assert.equal(checker.status().lastError, null);

    checker.timings = {
      firstDelayMs: 60000,
      intervalMs: 60000,
      retryMs: 5,
      routeWaitMs: 60000,
    };
    checker.start();
    await captureLog(async () => {
      await checker.check();
      assert.match(checker.status().lastError ?? "", /EACCES/);
      await until(() => state.fetches >= 4);
      state.unreadable = false;
      await until(() => checker.status().updates.length === 1);
    });
    checker.stop();
  });

  it("ignores a catalog from a URL that is no longer configured", async () => {
    const { checker, state } = makeChecker();
    await checker.adopt(base + "old.json", {
      regions: state.regions as never,
    });
    assert.deepStrictEqual(checker.status().updates, []);
    assert.equal(checker.status().lastCheck, null);
    assert.deepStrictEqual(state.deltas, []);
  });

  it("reports a failed comparison of a handed-over catalog", async () => {
    const { checker, state } = makeChecker();
    const catalog = { regions: state.regions as never };
    state.unreadable = true;
    const warn = console.warn;
    console.warn = () => {};
    try {
      await checker.adopt(state.url, catalog);
    } finally {
      console.warn = warn;
    }
    assert.match(checker.status().lastError ?? "", /EACCES/);
    assert.ok(checker.status().lastCheck);

    state.unreadable = false;
    await checker.adopt(state.url, catalog);
    assert.equal(checker.status().lastError, null);
    assert.equal(checker.status().updates.length, 1);
  });

  it("recomputes from the last catalog without fetching", async () => {
    const { checker, state } = makeChecker();
    await checker.check();
    state.installed = [];
    await checker.refresh();
    assert.deepStrictEqual(checker.status().updates, []);
    assert.equal(state.fetches, 1);
  });
});

// --- API and installer --------------------------------------------------------

const app = () =>
  ({
    debug: () => {},
    error: () => {},
    setPluginStatus: () => {},
    getSelfPath: () => undefined,
  }) as unknown as ServerAPI;

function handlerFor(dir: string, catalogUrl: string): ApiHandler {
  const handler = new ApiHandler(
    { ...DEFAULT_CONFIG, routingDataDir: dir, catalogUrl },
    app(),
  );
  handler.onReloadRequested = async () => {};
  return handler;
}

function call(
  router: Router,
  method: string,
  url: string,
  body?: unknown,
  auth: object = {
    skIsAuthenticated: true,
    skPrincipal: { permissions: "admin" },
  },
): Promise<{ status: number; body: any; headers: Record<string, string> }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    const req = {
      method,
      url,
      path: url,
      originalUrl: "/router" + url,
      headers: {},
      query: {},
      body,
      ...auth,
    };
    const done = (b?: unknown) =>
      resolve({ status: res.statusCode, body: b, headers });
    const res = {
      statusCode: 200,
      headersSent: false,
      header: (k: string, v: string) => {
        headers[k] = v;
        return res;
      },
      setHeader: () => res,
      getHeader: () => undefined,
      status(code: number) {
        res.statusCode = code;
        return res;
      },
      json: done,
      send: done,
      end: done,
    };
    (
      router as unknown as (
        q: unknown,
        s: unknown,
        n: (err?: unknown) => void,
      ) => void
    )(req, res, (err) =>
      reject(
        err instanceof Error
          ? err
          : new Error(`${method} ${url} reached no handler`),
      ),
    );
  });
}

describe("database update API", () => {
  it("answers without a database, also for files none of which can be read", async () => {
    const dir = tmpDir();
    // Built before the POI model: refused, and its date is older.
    const file = path.join(dir, "a.sqlite");
    buildRegion(file, OLD);
    const raw = new DatabaseSync(file);
    raw.exec("DROP TABLE edge_pois");
    raw.close();
    buildRegion(path.join(dir, "b.sqlite.disabled"), OLD);
    const handler = handlerFor(
      dir,
      serveCatalog([region("a", NEW), region("b", NEW)]),
    );
    const router = handler.getRouter();

    const first = await call(router, "GET", "/databases/updates");
    assert.deepStrictEqual(first.body, {
      mode: "notify",
      lastCheck: null,
      lastError: null,
      updates: [],
      automatic: { running: false, current: null, results: {} },
    });

    const checked = await call(router, "POST", "/databases/updates/check");
    assert.equal(checked.status, 200);
    assert.equal(
      checked.headers["Access-Control-Allow-Origin"],
      undefined,
      "not CORS-safe",
    );
    assert.deepStrictEqual(
      checked.body.updates.map((u: any) => [u.filename, u.disabled]).sort(),
      [
        ["a.sqlite", false],
        ["b.sqlite", true],
      ],
    );

    // Deleting recomputes without another fetch.
    const hits = catalogHits;
    const gone = await call(router, "POST", "/databases/delete", {
      filename: "a.sqlite",
    });
    assert.equal(gone.status, 200);
    const now = await call(router, "GET", "/databases/updates");
    assert.deepStrictEqual(
      now.body.updates.map((u: any) => u.filename),
      ["b.sqlite"],
    );
    const enabled = await call(router, "POST", "/databases/enabled", {
      filename: "b.sqlite",
      enabled: true,
    });
    assert.equal(enabled.status, 200);
    const then = await call(router, "GET", "/databases/updates");
    assert.equal(then.body.updates[0].disabled, false);
    assert.equal(catalogHits, hits);
  });

  it("compares the catalog fetched for the Available tab", async () => {
    const dir = tmpDir();
    buildRegion(path.join(dir, "a.sqlite"), OLD);
    const url = serveCatalog([region("a", NEW)]);
    const states: string[] = [];
    for (const databaseUpdates of ["notify", "off"] as const) {
      const handler = new ApiHandler(
        {
          ...DEFAULT_CONFIG,
          routingDataDir: dir,
          catalogUrl: url,
          databaseUpdates,
        },
        {
          ...app(),
          handleMessage: (_id: string, d: any) =>
            states.push(
              `${databaseUpdates} ${d.updates[0].values[0].value.state}`,
            ),
        } as unknown as ServerAPI,
      );
      const res = await call(
        handler.getRouter(),
        "GET",
        "/databases/available",
      );
      assert.equal(res.status, 200);
      assert.equal(handler.updates.status().updates.length, 1, databaseUpdates);

      handler.updates.stop();
      const stopped = handler.updates.status().lastCheck;
      await wait(5);
      await call(handler.getRouter(), "GET", "/databases/available");
      assert.equal(handler.updates.status().lastCheck, stopped);
    }
    assert.deepStrictEqual(states, ["notify alert"]);
  });

  it("offers an unreadable undated disabled file with a database open too", async () => {
    const dir = tmpDir();
    buildRegion(path.join(dir, "open.sqlite"), OLD);
    buildRegion(path.join(dir, "a.sqlite.disabled"), "", 99);
    const handler = handlerFor(dir, serveCatalog([region("a", NEW)]));
    await handler.updates.check();
    const closed = handler.updates.status().updates;
    const db = createDirectoryDatabase(dir, true);
    await db.init();
    handler.setComponents(db, {} as never);
    try {
      await handler.updates.refresh();
      assert.equal(closed.length, 1);
      assert.deepStrictEqual(handler.updates.status().updates, closed);
    } finally {
      await db.close();
    }
  });

  it("requires an admin for a check", async () => {
    const handler = handlerFor(tmpDir(), serveCatalog([]));
    const hits = catalogHits;
    const anonymous = await call(
      handler.getRouter(),
      "POST",
      "/databases/updates/check",
      {},
      {},
    );
    assert.equal(anonymous.status, 401);
    const reader = await call(
      handler.getRouter(),
      "POST",
      "/databases/updates/check",
      {},
      {
        skIsAuthenticated: true,
        skPrincipal: { permissions: "readonly" },
      },
    );
    assert.equal(reader.status, 403);
    assert.equal(catalogHits, hits);
  });

  it("drops the update after it is downloaded", async () => {
    const dir = tmpDir();
    buildRegion(path.join(dir, "a.sqlite"), OLD);
    const bytes = regionBytes(NEW);
    routes.set("/a.sqlite", (res) => res.writeHead(200).end(bytes));
    const catalog = serveCatalog([
      region("a", NEW, {
        filename: "a.sqlite",
        downloadUrl: undefined,
        download_url: base + "a.sqlite",
        sha256: undefined,
      }),
    ]);
    const handler = handlerFor(dir, catalog);
    await handler.updates.check();
    const [update] = handler.updates.status().updates;
    const done = await call(
      handler.getRouter(),
      "POST",
      "/databases/download",
      {
        url: update.downloadUrl,
        filename: update.downloadFilename,
      },
    );
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.deepStrictEqual(handler.updates.status().updates, []);
  });

  it("does not let a slow Available answer replace a newer check", async () => {
    const dir = tmpDir();
    buildRegion(path.join(dir, "a.sqlite"), OLD);
    let slow: http.ServerResponse | undefined;
    routes.set("/routing-index.json", (res) => {
      slow = res;
    });
    const handler = handlerFor(dir, catalogUrl());
    const router = handler.getRouter();
    const available = call(router, "GET", "/databases/available");
    await until(() => !!slow);
    serveCatalog([region("a", NEW)]);
    await call(router, "POST", "/databases/updates/check");
    slow!.writeHead(200, { "Content-Type": "application/json" });
    slow!.end(JSON.stringify({ regions: [] }));
    assert.equal((await available).status, 200);
    assert.equal(handler.updates.status().updates.length, 1);
    handler.updates.stop();
  });
});

describe("download guards", () => {
  const download = (handler: ApiHandler, name: string) =>
    call(handler.getRouter(), "POST", "/databases/download", {
      url: base + name,
      filename: name,
    });

  it("keeps the installed file when the new one cannot be read", async () => {
    const dir = tmpDir();
    const file = path.join(dir, "a.sqlite");
    buildRegion(file, OLD);
    const before = fs.readFileSync(file);
    const handler = handlerFor(dir, base + "routing-index.json");
    for (const bytes of [
      regionBytes(NEW, 99),
      Buffer.from("<html>not a database</html>"),
    ]) {
      routes.set("/a.sqlite", (res) => res.writeHead(200).end(bytes));
      const res = await download(handler, "a.sqlite");
      assert.equal(res.status, 422, JSON.stringify(res.body));
      assert.match(
        res.body.error,
        /was not installed.*installed copy was kept/,
      );
      assert.deepStrictEqual(fs.readFileSync(file), before);
      assert.deepStrictEqual(fs.readdirSync(dir), ["a.sqlite"]);
    }
  });

  it("refuses a first install of something that is no database", async () => {
    const dir = tmpDir();
    routes.set("/a.sqlite", (res) =>
      res.writeHead(200).end("<html>Not found</html>"),
    );
    const res = await download(handlerFor(dir, catalogUrl()), "a.sqlite");
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.match(res.body.error, /not a routing database/);
    assert.deepStrictEqual(fs.readdirSync(dir), []);
  });

  it("closes the connection of an error answer", async () => {
    let closed = false;
    routes.set("/a.sqlite", (res) => {
      // An error page that never ends.
      res.writeHead(500).write("x");
      res.on("close", () => (closed = true));
    });
    const res = await download(handlerFor(tmpDir(), catalogUrl()), "a.sqlite");
    assert.equal(res.status, 502);
    await until(() => closed);
  });

  it("refuses an unreadable first install", async () => {
    const dir = tmpDir();
    routes.set("/a.sqlite", (res) =>
      res.writeHead(200).end(regionBytes(NEW, 99)),
    );
    const res = await download(
      handlerFor(dir, base + "routing-index.json"),
      "a.sqlite",
    );
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.match(res.body.error, /format generation 99/);
    assert.deepStrictEqual(fs.readdirSync(dir), []);
  });

  it("lets a slow but steady download finish", async () => {
    const dir = tmpDir();
    const bytes = regionBytes(NEW);
    const step = Math.ceil(bytes.length / 8);
    routes.set("/a.sqlite", (res) => {
      res.writeHead(200);
      let at = 0;
      const send = () => {
        res.write(bytes.subarray(at, (at += step)));
        if (at < bytes.length) setTimeout(send, 60);
        else res.end();
      };
      send();
    });
    const handler = handlerFor(dir, base + "routing-index.json");
    // Longer in total (~420 ms) than the longest silence allowed.
    handler.downloadStallTimeoutMs = 300;
    const res = await download(handler, "a.sqlite");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(fs.readFileSync(path.join(dir, "a.sqlite")), bytes);
  });

  for (const [when, serve] of [
    ["before any answer", () => {}],
    [
      "part way",
      (res: http.ServerResponse) => void res.writeHead(200).write("abc"),
    ],
  ] as const) {
    it(`gives up on a download that stalls ${when}`, async () => {
      const dir = tmpDir();
      routes.set("/a.sqlite", serve);
      const handler = handlerFor(dir, base + "routing-index.json");
      handler.downloadStallTimeoutMs = 100;
      const res = await download(handler, "a.sqlite");
      assert.equal(res.status, 500, JSON.stringify(res.body));
      assert.match(res.body.error, /no data received for 0\.1 s/);
      assert.deepStrictEqual(fs.readdirSync(dir), []);
      server.closeAllConnections();
    });
  }
});

describe("plugin and updates", () => {
  it("offers the setting, and starts and stops on a server without handleMessage", async () => {
    const plugin = pluginConstructor({
      use: () => undefined,
      registerResourceProvider: () => undefined,
      getSelfPath: () => undefined,
    } as unknown as ServerAPI);
    const setting = (plugin.schema({}) as any).properties.databaseUpdates;
    assert.equal(setting.title, "Routing database updates");
    assert.deepStrictEqual(setting.enum, ["off", "notify", "auto"]);
    assert.equal(setting.default, "notify");
    plugin.start({ routingDataDir: tmpDir(), databaseUpdates: "on" });
    await plugin.stop();
  });

  /** A plugin and the calls a client makes to it. */
  function runningPlugin() {
    const plugin = pluginConstructor({
      use: () => undefined,
      registerResourceProvider: () => undefined,
      getSelfPath: () => undefined,
    } as unknown as ServerAPI);
    let router!: Router;
    plugin.registerWithRouter({
      use: (_p: string, r: Router) => (router = r),
    } as never);
    const get = (url: string) => call(router, "GET", url);
    const served = async (): Promise<string[]> => {
      let res = await get("/databases");
      for (let i = 0; i < 400 && res.status !== 200; i++) {
        await wait(10);
        res = await get("/databases");
      }
      return res.body.databases.map((d: { filename: string }) => d.filename);
    };
    const listed = async (): Promise<number> =>
      (await get("/databases/updates")).body.updates.length;
    return { plugin, router: () => router, get, served, listed };
  }

  /** Two data directories, `a` installed only in the first. */
  function twoDirectories() {
    const first = tmpDir();
    const second = tmpDir();
    buildRegion(path.join(first, "a.sqlite"), OLD);
    buildRegion(path.join(second, "other.sqlite"), OLD);
    return { first, second };
  }

  it("lists nothing from the previous data directory", async () => {
    const { first, second } = twoDirectories();
    const url = serveCatalog([region("a", NEW)]);
    const { plugin, router, served, listed } = runningPlugin();
    plugin.start({ routingDataDir: first, catalogUrl: url });
    await served();
    const checked = await call(router(), "POST", "/databases/updates/check");
    assert.equal(checked.body.updates.length, 1);
    await plugin.stop();
    plugin.start({ routingDataDir: second, catalogUrl: url });
    assert.deepStrictEqual(await served(), ["other.sqlite"]);
    assert.equal(await listed(), 0);

    // And back: listed again once loaded, with no new check.
    await plugin.stop();
    plugin.start({ routingDataDir: first, catalogUrl: url });
    await served();
    for (let i = 0; i < 400 && !(await listed()); i++) await wait(10);
    assert.equal(await listed(), 1);
    await plugin.stop();
  });

  /** Start a download whose end is held back until `finish`. */
  async function heldDownload(router: Router, dir: string) {
    const bytes = regionBytes(NEW);
    let finish: (() => void) | undefined;
    routes.set("/a.sqlite", (res) => {
      res.writeHead(200).write(bytes.subarray(0, 100));
      finish = () => res.end(bytes.subarray(100));
    });
    const answer = call(router, "POST", "/databases/download", {
      url: base + "a.sqlite",
      filename: "a.sqlite",
    });
    await until(
      () => !!finish && fs.existsSync(path.join(dir, "a.sqlite.tmp")),
    );
    return { answer, finish: () => finish!(), bytes };
  }

  it("does not load the old directory when a download outlives a change of it", async () => {
    const { first, second } = twoDirectories();
    const url = serveCatalog([]);
    const { plugin, router, served } = runningPlugin();
    plugin.start({ routingDataDir: first, catalogUrl: url });
    await served();
    const download = await heldDownload(router(), first);
    await plugin.stop();
    plugin.start({ routingDataDir: second, catalogUrl: url });
    assert.deepStrictEqual(await served(), ["other.sqlite"]);
    download.finish();
    const res = await download.answer;
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.match(res.body.notLoaded, /directory was changed/);
    assert.match(res.body.message, /not loaded/);
    assert.deepStrictEqual(
      fs.readFileSync(path.join(first, "a.sqlite")),
      download.bytes,
    );
    assert.deepStrictEqual(await served(), ["other.sqlite"]);
    await plugin.stop();
  });

  it("stays stopped when a download finishes afterwards", async () => {
    const { first } = twoDirectories();
    const url = serveCatalog([]);
    const { plugin, router, get, served } = runningPlugin();
    plugin.start({ routingDataDir: first, catalogUrl: url });
    await served();
    const download = await heldDownload(router(), first);
    await plugin.stop();
    download.finish();
    const res = await download.answer;
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.match(res.body.notLoaded, /stopped/);
    assert.equal((await get("/databases")).status, 503);
  });
});
