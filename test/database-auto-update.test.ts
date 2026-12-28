/**
 * "Download automatically": what is installed and what never is, how it stays
 * out of the way of route calculations, stop and retry, and what is reported.
 * The catalog and the downloads come from a local HTTP server.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "node:http";
import * as os from "os";
import * as path from "path";
import assert from "node:assert";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Router } from "express";
import { ServerAPI } from "@signalk/server-api";
import { ApiHandler } from "../dist-tsc/api.js";
import { pluginConstructor } from "../dist-tsc/index.js";
import { DEFAULT_CONFIG } from "../dist-tsc/types.js";
import {
  INSTALLED_NOTIFICATION_PATH,
  NOTIFICATION_PATH,
  databaseUpdatesMode,
  type DatabaseUpdatesMode,
} from "../dist-tsc/database-updates.js";
import { RouteGate, RoutesBusyError } from "../dist-tsc/route-gate.js";
import { peekDatabaseFiles } from "../dist-tsc/database-files.js";
import { upgradeToPoiModel } from "./poi-model-fixture.js";

const OLD = "2026-07-24T00:00:00Z";
const NEW = "2026-12-09T22:20:40Z";
const NEWER = "2026-12-20T00:00:00Z";

const tmpDirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "routeiq-auto-"));
  tmpDirs.push(d);
  return d;
}

function buildRegion(file: string, updated: string): void {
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
  upgradeToPoiModel(raw, { formatGeneration: 0 });
  raw.close();
}

function regionBytes(updated: string): Buffer {
  const file = path.join(tmpDir(), "build.sqlite");
  buildRegion(file, updated);
  return fs.readFileSync(file);
}

const sha = (bytes: Buffer) =>
  crypto.createHash("sha256").update(bytes).digest("hex");

// --- the catalog and download server ----------------------------------------

let server: http.Server;
let base = "";
let catalog: object[] = [];
/** Download requests, by file name, in the order they arrived. */
let requests: string[] = [];
/** What each file answers; `held` answers wait for `release`. */
const files = new Map<string, { status?: number; body: Buffer }>();
let held = false;
let pending: Array<() => void> = [];
let openDownloads = 0;
let mostOpen = 0;

before(async () => {
  server = http.createServer((req, res) => {
    const name = (req.url ?? "").slice(1);
    if (name === "routing-index.json") {
      res.writeHead(200).end(JSON.stringify({ regions: catalog }));
      return;
    }
    requests.push(name);
    const file = files.get(name);
    if (!file) return void res.writeHead(404).end();
    openDownloads++;
    mostOpen = Math.max(mostOpen, openDownloads);
    res.on("close", () => openDownloads--);
    res.writeHead(file.status ?? 200);
    if (!held) return void res.end(file.body);
    res.write(file.body.subarray(0, 100));
    pending.push(() => res.end(file.body.subarray(100)));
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

function release(): void {
  held = false;
  for (const go of pending.splice(0)) go();
}

/** Publish `name` in the catalog with a newer file behind it. */
function publish(
  name: string,
  updated = NEW,
  extra: { sha256?: string | null; bytes?: Buffer; status?: number } = {},
): object {
  const bytes = extra.bytes ?? regionBytes(updated);
  files.set(`${name}.sqlite`, { body: bytes, status: extra.status });
  const entry = {
    id: name,
    name,
    filename: `${name}.sqlite`,
    last_update: updated,
    sha256: extra.sha256 === undefined ? sha(bytes) : extra.sha256,
    downloadUrl: `${base}${name}.sqlite`,
  };
  catalog = [...catalog.filter((r: any) => r.id !== name), entry];
  return entry;
}

// --- the handler under test -------------------------------------------------

interface Delta {
  path: string;
  state: string;
  message: string;
}

const handlers: ApiHandler[] = [];
let lines: string[] = [];
const originals = {
  log: console.log,
  warn: console.warn,
  error: console.error,
};

beforeEach(() => {
  catalog = [];
  requests = [];
  files.clear();
  held = false;
  pending = [];
  mostOpen = 0;
  lines = [];
  for (const level of ["log", "warn", "error"] as const) {
    console[level] = (...args: unknown[]) => void lines.push(args.join(" "));
  }
});
afterEach(() => {
  for (const h of handlers.splice(0)) h.updates.stop();
  release();
  Object.assign(console, originals);
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(done: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error("timed out: " + lines.join("\n"));
    await wait(5);
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function setup(
  installed: string[],
  mode: DatabaseUpdatesMode = "auto",
  timings: { retryMs?: number; routeWaitMs?: number } = {},
) {
  const dir = tmpDir();
  for (const name of installed) {
    buildRegion(path.join(dir, name), OLD);
  }
  const deltas: Delta[] = [];
  const app = {
    debug: () => {},
    error: () => {},
    setPluginStatus: () => {},
    setPluginError: () => {},
    getDataDirPath: () => tmpDir(),
    handleMessage: (_id: string, delta: any) => {
      const { path: p, value } = delta.updates[0].values[0];
      deltas.push({ path: p, state: value.state, message: value.message });
    },
  } as unknown as ServerAPI;
  const config = {
    ...DEFAULT_CONFIG,
    routingDataDir: dir,
    catalogUrl: base + "routing-index.json",
    databaseUpdates: mode,
  };
  const handler = new ApiHandler(config, app);
  handlers.push(handler);
  let reloads = 0;
  const state = {
    reload: Promise.resolve() as Promise<void>,
    /** Reloads that fail, from the next one on. */
    failReloads: 0,
    /** The installed files cannot be listed. */
    broken: false,
  };
  handler.onReloadRequested = async () => {
    reloads++;
    await state.reload;
    if (state.failReloads-- > 0) throw new Error("boom");
  };
  // Stand-ins for the database and engine, so that route requests run.
  const routes: Array<{ finish: () => void }> = [];
  const calculate = async () => {
    const route = deferred();
    routes.push({ finish: () => route.resolve() });
    await route.promise;
    return { features: [] };
  };
  const db = {
    reloadMetadata: async () => {},
    close: async () => {},
    getCoverageStatus: () => [],
    isDynamicLoadingEnabled: () => true,
    getDatabaseCatalog: async () => {
      if (state.broken) throw new Error("cannot list");
      const names = fs
        .readdirSync(dir)
        .filter((f) => /\.sqlite(\.disabled)?$/.test(f));
      // Read in one synchronous step: a peek opening a file that was just
      // deleted would create it again.
      return names.map((f) => {
        const raw = new DatabaseSync(path.join(dir, f), { readOnly: true });
        const meta = raw
          .prepare("SELECT name, last_update_date FROM metadata")
          .get() as { name: string; last_update_date: string | null };
        raw.close();
        return {
          filename: f.replace(/\.disabled$/, ""),
          name: meta.name,
          lastUpdateDate: meta.last_update_date,
          state: f.endsWith(".disabled") ? "disabled" : "loaded",
        };
      });
    },
  };
  handler.setComponents(
    db as never,
    {
      calculateRoute: calculate,
      scanDepartures: calculate,
      tidesClient: {},
    } as never,
  );
  handler.updates.timings = {
    firstDelayMs: 600000,
    intervalMs: 600000,
    retryMs: 600000,
    routeWaitMs: 600000,
    ...timings,
  };
  handler.updates.start();
  const router = handler.getRouter();
  const point = { latitude: 51.5, longitude: 3.5 };
  return {
    dir,
    deltas,
    handler,
    router,
    routes,
    state,
    reloads: () => reloads,
    check: () => handler.updates.check(),
    status: () => handler.updates.status(),
    idle: () => until(() => !handler.updates.status().automatic.running),
    listing: () => fs.readdirSync(dir).sort(),
    route: () => call(router, "POST", "/route", { start: point, end: point }),
    scan: () =>
      call(router, "POST", "/route/departures", { start: point, end: point }),
    download: (name: string) => {
      const entry = catalog.find((r: any) => r.id === name) as any;
      return call(router, "POST", "/databases/download", {
        url: entry.downloadUrl,
        filename: entry.filename,
        sha256: entry.sha256 ?? undefined,
      });
    },
    alerts: () => deltas.filter((d) => d.path === NOTIFICATION_PATH),
    successes: () =>
      deltas.filter((d) => d.path === INSTALLED_NOTIFICATION_PATH),
    date: async (name: string) => {
      const [p] = await peekDatabaseFiles([path.join(dir, name)]);
      return p.meta!.lastUpdateDate;
    },
  };
}

function call(
  router: Router,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = {
      method,
      url,
      path: url,
      originalUrl: "/router" + url,
      headers: {},
      query: {},
      body,
      skIsAuthenticated: true,
      skPrincipal: { permissions: "admin" },
    };
    const done = (b?: unknown) => resolve({ status: res.statusCode, body: b });
    const res = {
      statusCode: 200,
      headersSent: false,
      header: () => res,
      setHeader: () => res,
      status: (code: number) => {
        res.statusCode = code;
        return res;
      },
      json: done,
      send: done,
      end: done,
    };
    (router as unknown as (...a: unknown[]) => void)(req, res, reject);
  });
}

const failures = () =>
  lines.filter((l) => l.includes("Automatic update of")).length;

describe("what is installed automatically", () => {
  it("is an option, and the default stays notify", () => {
    assert.equal(databaseUpdatesMode("auto"), "auto");
    assert.equal(databaseUpdatesMode("bogus"), "notify");
    assert.equal(DEFAULT_CONFIG.databaseUpdates, "notify");
    const plugin = pluginConstructor({ debug: () => {} } as never) as any;
    const setting = plugin.schema().properties.databaseUpdates;
    assert.deepStrictEqual(setting.enum, ["off", "notify", "auto"]);
    assert.equal(setting.enumNames[2], "Download automatically");
  });

  for (const mode of ["notify", "off"] as const) {
    it(`installs nothing with "${mode}"`, async () => {
      publish("a");
      const t = setup(["a.sqlite"], mode);
      await t.check();
      await wait(50);
      assert.deepStrictEqual(requests, []);
      assert.equal(await t.date("a.sqlite"), OLD);
      assert.equal(t.status().updates[0].autoInstall, false);
      assert.equal(t.status().updates[0].autoBlocked, "setting");
    });
  }

  it("installs an update, without an alert, and says so once", async () => {
    publish("a");
    const t = setup(["a.sqlite"]);
    await t.check();
    assert.equal(t.status().automatic.running, true);
    await t.idle();
    assert.equal(await t.date("a.sqlite"), NEW);
    assert.deepStrictEqual(t.listing(), ["a.sqlite"]);
    assert.equal(t.reloads(), 1);
    assert.deepStrictEqual(t.alerts(), []);
    assert.equal(t.successes().length, 1);
    assert.equal(t.successes()[0].state, "normal");
    assert.equal(
      t.successes()[0].message,
      "Routing data updated: a to 2026-12-09.",
    );
    const result = t.status().automatic.results["a.sqlite"];
    assert.equal(result.ok, true);
    assert.equal(result.date, NEW);
    assert.ok(Date.parse(result.time));
  });

  it("also installs from a catalog the Available tab fetched", async () => {
    publish("a");
    const t = setup(["a.sqlite"]);
    await call(t.router, "GET", "/databases/available");
    await t.idle();
    assert.equal(await t.date("a.sqlite"), NEW);
  });

  it("leaves disabled, not installed and unverifiable ones alone", async () => {
    publish("off");
    publish("nosha", NEW, { sha256: null });
    publish("badsha", NEW, { sha256: "abc" });
    publish("absent");
    const t = setup(["nosha.sqlite", "badsha.sqlite"]);
    buildRegion(path.join(t.dir, "off.sqlite.disabled"), OLD);
    await t.check();
    await t.idle();
    await wait(30);
    assert.deepStrictEqual(requests, []);
    assert.deepStrictEqual(
      t
        .status()
        .updates.map((u) => [u.filename, u.autoInstall, u.autoBlocked])
        .sort(),
      [
        ["badsha.sqlite", false, "no-checksum"],
        ["nosha.sqlite", false, "no-checksum"],
        ["off.sqlite", false, "disabled"],
      ],
    );
    const [alert] = t.alerts();
    assert.equal(alert.state, "alert");
    assert.match(alert.message, /off/);
    assert.match(alert.message, /nosha/);
    assert.doesNotMatch(alert.message, /absent/);
  });

  it("does not repeat an install the file's date does not confirm", async () => {
    publish("a", NEW, { bytes: regionBytes(OLD) });
    const t = setup(["a.sqlite"], "auto", { retryMs: 10 });
    await t.check();
    await t.idle();
    await t.check();
    await t.idle();
    await wait(40);
    assert.deepStrictEqual(requests, ["a.sqlite"]);
    assert.equal(t.status().updates[0].autoBlocked, "already-installed");
    assert.equal(t.alerts().at(-1)!.state, "alert");
  });
});

describe("one at a time", () => {
  it("installs in order, never two at once", async () => {
    for (const n of ["a", "b", "c"]) publish(n);
    const t = setup(["a.sqlite", "b.sqlite", "c.sqlite"]);
    held = true;
    await t.check();
    for (let i = 1; i <= 3; i++) {
      await until(() => pending.length === 1);
      await t.check();
      await call(t.router, "GET", "/databases/available");
      await wait(20);
      assert.equal(requests.length, i);
      pending.shift()!();
    }
    await t.idle();
    const order = t.status().updates;
    assert.deepStrictEqual(order, []);
    assert.deepStrictEqual(requests, ["a.sqlite", "b.sqlite", "c.sqlite"]);
    assert.equal(mostOpen, 1);
  });

  it("takes the list again before each one", async () => {
    for (const n of ["a", "b", "c"]) publish(n);
    const t = setup(["a.sqlite", "b.sqlite", "c.sqlite"]);
    held = true;
    await t.check();
    await until(() => pending.length === 1);
    // Behind the back of the check: one switched off, one removed.
    fs.renameSync(
      path.join(t.dir, "b.sqlite"),
      path.join(t.dir, "b.sqlite.disabled"),
    );
    fs.rmSync(path.join(t.dir, "c.sqlite"));
    release();
    await t.idle();
    assert.deepStrictEqual(requests, ["a.sqlite"]);
    assert.deepStrictEqual(t.listing(), ["a.sqlite", "b.sqlite.disabled"]);
  });

  it("gives way to a manual download of the same file", async () => {
    publish("a");
    const t = setup(["a.sqlite"], "auto", { retryMs: 10 });
    held = true;
    await t.check();
    await until(() => pending.length === 1);
    assert.equal(t.status().automatic.current!.phase, "downloading");
    const manual = t.download("a");
    await until(() => requests.length === 2);
    release();
    assert.equal((await manual).status, 200);
    await t.idle();
    await wait(40);
    assert.deepStrictEqual(requests, ["a.sqlite", "a.sqlite"]);
    assert.equal(await t.date("a.sqlite"), NEW);
    assert.equal(failures(), 0);
    assert.deepStrictEqual(t.status().automatic.results, {});
    assert.deepStrictEqual(t.listing(), ["a.sqlite"]);
  });

  for (const [what, url, body] of [
    ["delete", "/databases/delete", { filename: "a.sqlite" }],
    [
      "switch off",
      "/databases/enabled",
      { filename: "a.sqlite", enabled: false },
    ],
  ] as const) {
    it(`gives way to a ${what} while waiting for routes`, async () => {
      publish("a");
      const t = setup(["a.sqlite"]);
      const running = t.route();
      await until(() => t.routes.length === 1);
      await t.check();
      await until(
        () => t.status().automatic.current?.phase === "waiting-for-routes",
      );
      const res = await call(t.router, "POST", url, body);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      t.routes[0].finish();
      await running;
      await t.idle();
      assert.deepStrictEqual(
        t.listing(),
        what === "delete" ? [] : ["a.sqlite.disabled"],
      );
      assert.equal(failures(), 0);
    });
  }

  it("answers 409 while the file is being replaced", async () => {
    publish("a");
    const t = setup(["a.sqlite"]);
    const reload = deferred();
    t.state.reload = reload.promise;
    await t.check();
    await until(() => t.reloads() === 1);
    const res = await call(t.router, "POST", "/databases/delete", {
      filename: "a.sqlite",
    });
    assert.equal(res.status, 409);
    assert.equal((await t.download("a")).status, 409);
    reload.resolve();
    await t.idle();
    assert.equal(await t.date("a.sqlite"), NEW);
  });

  it("steps aside for a manual download already running", async () => {
    publish("a");
    const t = setup(["a.sqlite"], "auto", { retryMs: 20 });
    held = true;
    const manual = t.download("a");
    await until(() => pending.length === 1);
    await t.check();
    await wait(50);
    assert.deepStrictEqual(requests, ["a.sqlite"]);
    assert.equal(failures(), 0);
    assert.deepStrictEqual(t.status().automatic.results, {});
    release();
    assert.equal((await manual).status, 200);
    await wait(50);
    assert.deepStrictEqual(requests, ["a.sqlite"]);
  });
});

describe("route calculations", () => {
  for (const kind of ["route", "scan"] as const) {
    it(`replaces the file only after a running ${kind}`, async () => {
      publish("a");
      const t = setup(["a.sqlite"]);
      const running = t[kind]();
      await until(() => t.routes.length === 1);
      await t.check();
      await until(
        () => t.status().automatic.current?.phase === "waiting-for-routes",
      );
      await wait(30);
      assert.equal(await t.date("a.sqlite"), OLD);
      assert.equal(t.reloads(), 0);
      t.routes[0].finish();
      assert.equal((await running).status, 200);
      await t.idle();
      assert.equal(await t.date("a.sqlite"), NEW);
    });
  }

  it("holds a route asked for during the replacement", async () => {
    publish("a");
    const t = setup(["a.sqlite"]);
    const reload = deferred();
    t.state.reload = reload.promise;
    await t.check();
    await until(() => t.reloads() === 1);
    assert.equal(t.status().automatic.current!.phase, "installing");
    const late = t.route();
    const lateScan = t.scan();
    await wait(30);
    assert.equal(t.routes.length, 0);
    reload.resolve();
    await until(() => t.routes.length === 2);
    t.routes.forEach((r) => r.finish());
    assert.equal((await late).status, 200);
    assert.equal((await lateScan).status, 200);
  });

  it("closes the gate in the same step as the last route ends", async () => {
    const gate = new RouteGate();
    const first = await gate.enter();
    let open: (() => void) | undefined;
    const replacing = gate
      .replace(new AbortController().signal, 60000)
      .then((r) => (open = r));
    first();
    let entered = false;
    const next = gate.enter().then((r) => {
      entered = true;
      return r;
    });
    await replacing;
    await wait(10);
    assert.equal(entered, false);
    open!();
    (await next)();
  });

  it("gives up a wait that lasts too long", async () => {
    const gate = new RouteGate();
    await gate.enter();
    await assert.rejects(
      gate.replace(new AbortController().signal, 10),
      RoutesBusyError,
    );
  });

  it("removes the download after that and tries again later", async () => {
    publish("a");
    const t = setup(["a.sqlite"], "auto", { routeWaitMs: 30, retryMs: 100 });
    const running = t.route();
    await until(() => t.routes.length === 1);
    await t.check();
    await t.idle();
    assert.deepStrictEqual(t.listing(), ["a.sqlite"]);
    assert.equal(await t.date("a.sqlite"), OLD);
    assert.match(
      t.status().automatic.results["a.sqlite"].error!,
      /route calculations kept running/,
    );
    assert.equal(t.status().updates[0].autoBlocked, "failed");
    assert.equal(failures(), 1);
    t.routes[0].finish();
    await running;
    await until(() => t.status().updates.length === 0);
    assert.equal(await t.date("a.sqlite"), NEW);
  });

  it("does not make a manual download wait", async () => {
    publish("a");
    const t = setup(["a.sqlite"], "notify");
    const running = t.route();
    await until(() => t.routes.length === 1);
    assert.equal((await t.download("a")).status, 200);
    t.routes[0].finish();
    await running;
  });
});

describe("stop and restart", () => {
  async function assertQuiet(t: ReturnType<typeof setup>): Promise<void> {
    const before = { deltas: t.deltas.length, requests: requests.length };
    const logged = failures();
    await wait(80);
    assert.equal(t.deltas.length, before.deltas);
    assert.equal(requests.length, before.requests);
    assert.equal(failures(), logged);
    assert.equal(t.status().automatic.current, null);
    assert.deepStrictEqual(t.status().automatic.results, {});
  }

  it("aborts a download", async () => {
    publish("a");
    const t = setup(["a.sqlite"], "auto", { retryMs: 10 });
    held = true;
    await t.check();
    await until(() => t.listing().includes("a.sqlite.tmp"));
    t.handler.updates.stop();
    await until(() => t.listing().length === 1);
    assert.equal(await t.date("a.sqlite"), OLD);
    await assertQuiet(t);
    // The claim is free again.
    release();
    assert.equal((await t.download("a")).status, 200);
  });

  it("aborts the wait for routes", async () => {
    publish("a");
    const t = setup(["a.sqlite"], "auto", { retryMs: 10 });
    const running = t.route();
    await until(() => t.routes.length === 1);
    await t.check();
    await until(
      () => t.status().automatic.current?.phase === "waiting-for-routes",
    );
    t.handler.updates.stop();
    await until(() => t.listing().length === 1);
    await assertQuiet(t);
    assert.equal(t.reloads(), 0);
    t.routes[0].finish();
    await running;
    assert.equal(await t.date("a.sqlite"), OLD);
    assert.equal((await t.download("a")).status, 200);
  });

  it("aborts on a restart with other settings", async () => {
    publish("a");
    const t = setup(["a.sqlite"]);
    held = true;
    await t.check();
    await until(() => t.listing().includes("a.sqlite.tmp"));
    t.handler.updates.start();
    await until(() => t.listing().length === 1);
    await assertQuiet(t);
  });

  it("lets a replacement under way finish", async () => {
    publish("a");
    publish("b");
    const t = setup(["a.sqlite", "b.sqlite"], "auto", { retryMs: 10 });
    const reload = deferred();
    t.state.reload = reload.promise;
    await t.check();
    await until(() => t.reloads() === 1);
    t.handler.updates.stop();
    reload.resolve();
    await until(() => lines.some((l) => l.includes("hot-reloaded")));
    await assertQuiet(t);
    assert.equal(await t.date("a.sqlite"), NEW);
    assert.equal(await t.date("b.sqlite"), OLD);
    assert.deepStrictEqual(t.listing(), ["a.sqlite", "b.sqlite"]);
    assert.deepStrictEqual(t.successes(), []);
    // Routes are not left waiting.
    const running = t.route();
    await until(() => t.routes.length === 1);
    t.routes[0].finish();
    await running;
  });
});

describe("failures", () => {
  it("goes on to the next database and logs one line", async () => {
    publish("a", NEW, { status: 500 });
    publish("b");
    const t = setup(["a.sqlite", "b.sqlite"]);
    await t.check();
    await t.idle();
    assert.equal(await t.date("a.sqlite"), OLD);
    assert.equal(await t.date("b.sqlite"), NEW);
    assert.equal(failures(), 1);
    assert.ok(!lines.some((l) => l.includes("\n    at ")));
    const { results } = t.status().automatic;
    assert.equal(results["a.sqlite"].ok, false);
    assert.match(results["a.sqlite"].error!, /500/);
    assert.equal(results["b.sqlite"].ok, true);
    assert.equal(t.alerts().at(-1)!.state, "alert");
    assert.match(t.alerts().at(-1)!.message, /for a\./);
  });

  for (const [what, extra] of [
    ["a network error", { status: 503 }],
    ["a checksum mismatch", { sha256: "b".repeat(64) }],
  ] as const) {
    it(`retries after ${what}, then succeeds`, async () => {
      publish("a", NEW, extra);
      const t = setup(["a.sqlite"], "auto", { retryMs: 40 });
      await t.check();
      await until(() => requests.length >= 2);
      assert.equal(
        lines.filter((l) => l.includes("SHA-256 mismatch for")).length,
        0,
      );
      assert.equal(t.alerts().length, 1, "the alert is not raised again");
      publish("a");
      await t.check();
      await until(() => t.status().updates.length === 0);
      assert.equal(await t.date("a.sqlite"), NEW);
      assert.equal(t.alerts().at(-1)!.state, "normal");
    });
  }

  it("does not retry before the delay, also not on Check now", async () => {
    publish("a", NEW, { status: 500 });
    const t = setup(["a.sqlite"]);
    await t.check();
    await t.idle();
    await t.check();
    await t.idle();
    assert.deepStrictEqual(requests, ["a.sqlite"]);
  });

  for (const [what, bytes] of [
    ["no database", Buffer.from("<html>not a database</html>")],
    ["unreadable", null],
  ] as const) {
    it(`does not fetch a ${what} file again, until a new date`, async () => {
      let body = bytes;
      if (!body) {
        const file = path.join(tmpDir(), "old-format.sqlite");
        buildRegion(file, NEW);
        const raw = new DatabaseSync(file);
        raw.exec("DROP TABLE edge_pois");
        raw.close();
        body = fs.readFileSync(file);
      }
      publish("a", NEW, { bytes: body });
      const t = setup(["a.sqlite"], "auto", { retryMs: 10 });
      await t.check();
      await t.idle();
      await wait(50);
      await t.check();
      await t.idle();
      assert.deepStrictEqual(requests, ["a.sqlite"]);
      assert.equal(failures(), 1);
      assert.equal(t.status().updates[0].autoBlocked, "failed");
      publish("a", NEWER);
      await t.check();
      await t.idle();
      assert.equal(await t.date("a.sqlite"), NEWER);
    });
  }
});

describe("notifications", () => {
  it("alerts only for what needs the user", async () => {
    publish("a");
    publish("b", NEW, { status: 500 });
    publish("c");
    const t = setup(["a.sqlite", "b.sqlite"]);
    buildRegion(path.join(t.dir, "c.sqlite.disabled"), OLD);
    await t.check();
    await t.idle();
    assert.deepStrictEqual(
      t.deltas.map((d) => [d.path.split(".").at(-1), d.state, d.message]),
      [
        [
          "databaseUpdate",
          "alert",
          "Newer routing data is available for c. Open RouteIQ to update.",
        ],
        ["databaseUpdated", "normal", "Routing data updated: a to 2026-12-09."],
        [
          "databaseUpdate",
          "alert",
          "Newer routing data is available for b, c. Open RouteIQ to update.",
        ],
      ],
    );
  });
});

describe("a file that does not load", () => {
  it("is taken out again, and not fetched again", async () => {
    publish("a");
    const t = setup(["a.sqlite"], "auto", { retryMs: 10 });
    const before = fs.readFileSync(path.join(t.dir, "a.sqlite"));
    t.state.failReloads = 1;
    await t.check();
    await t.idle();
    await wait(40);
    await call(t.router, "POST", "/databases/updates/check");
    await t.idle();
    assert.deepStrictEqual(requests, ["a.sqlite"]);
    assert.deepStrictEqual(t.listing(), ["a.sqlite"]);
    assert.deepStrictEqual(
      fs.readFileSync(path.join(t.dir, "a.sqlite")),
      before,
    );
    assert.equal(t.reloads(), 2, "loaded again with the old file");
    assert.match(
      t.status().automatic.results["a.sqlite"].error!,
      /previous version was put back: boom/,
    );
    assert.equal(t.alerts().at(-1)!.state, "alert");
    assert.deepStrictEqual(t.successes(), []);
  });

  it("stays after a manual download, which says so", async () => {
    publish("a");
    const t = setup(["a.sqlite"], "notify");
    t.state.failReloads = 1;
    const res = await t.download("a");
    assert.equal(res.status, 500);
    assert.match(res.body.error, /hot-reload failed: Error: boom/);
    assert.equal(await t.date("a.sqlite"), NEW);
    assert.deepStrictEqual(t.listing(), ["a.sqlite"]);
  });
});

describe("a comparison that fails", () => {
  it("stops the automatic installs", async () => {
    publish("a");
    publish("b");
    const t = setup(["a.sqlite", "b.sqlite"]);
    held = true;
    await t.check();
    await until(() => pending.length === 1);
    t.state.broken = true;
    release();
    await t.idle();
    assert.deepStrictEqual(requests, ["a.sqlite"]);
    assert.equal(t.status().updates.length, 2, "kept for display");
    assert.ok(lines.some((l) => l.includes("could not be compared")));
  });
});

describe("retries", () => {
  let catalogFetches = 0;
  const count = (req: http.IncomingMessage) => {
    if (req.url === "/routing-index.json") catalogFetches++;
  };
  beforeEach(() => {
    catalogFetches = 0;
    server.on("request", count);
  });
  afterEach(() => void server.off("request", count));

  it("fetches a mismatching download once more, then waits for another", async () => {
    publish("a", NEW, { sha256: "b".repeat(64) });
    const t = setup(["a.sqlite"], "auto", { retryMs: 20 });
    await t.check();
    await until(() => requests.length === 2);
    assert.ok(catalogFetches >= 2, "the catalog is fetched before the retry");
    await wait(120);
    await call(t.router, "POST", "/databases/updates/check");
    await t.idle();
    assert.equal(requests.length, 2);
    assert.equal(t.status().updates[0].autoBlocked, "failed");
    publish("a");
    await t.check();
    await t.idle();
    assert.equal(await t.date("a.sqlite"), NEW);
  });

  it("counts mismatches across a network failure in between", async () => {
    const wrong = { sha256: "b".repeat(64) };
    publish("a", NEW, wrong);
    const t = setup(["a.sqlite"], "auto", { retryMs: 60 });
    await t.check();
    await t.idle();
    publish("a", NEW, { ...wrong, status: 503 });
    await until(() => requests.length === 2);
    await t.idle();
    publish("a", NEW, wrong);
    await until(() => requests.length === 3);
    await t.idle();
    await call(t.router, "POST", "/databases/updates/check");
    await t.idle();
    assert.equal(requests.length, 3);
  });

  it("takes a corrected catalog at the retry", async () => {
    publish("a", NEW, { sha256: "b".repeat(64) });
    const t = setup(["a.sqlite"], "auto", { retryMs: 30 });
    await t.check();
    await t.idle();
    publish("a");
    await until(() => t.status().updates.length === 0);
  });

  it("waits longer after each failure", async () => {
    publish("a", NEW, { status: 503 });
    const t = setup(["a.sqlite"], "auto", { retryMs: 60 });
    const at: number[] = [];
    const note = (req: http.IncomingMessage) => {
      if (req.url === "/a.sqlite") at.push(Date.now());
    };
    server.on("request", note);
    await t.check();
    await until(() => at.length === 4);
    server.off("request", note);
    assert.ok(at[2] - at[1] >= 110, `second delay ${at[2] - at[1]}`);
    assert.ok(at[3] - at[2] >= 230, `third delay ${at[3] - at[2]}`);
  });

  it("tries again at once on Check now, not on a scheduled check", async () => {
    publish("a", NEW, { status: 500 });
    const t = setup(["a.sqlite"]);
    await t.check();
    await t.idle();
    await t.check();
    await t.idle();
    assert.equal(requests.length, 1);
    await call(t.router, "POST", "/databases/updates/check");
    await t.idle();
    assert.equal(requests.length, 2);
  });
});

describe("after a user action", () => {
  it("installs a database as soon as it is switched on", async () => {
    publish("a");
    const t = setup([]);
    buildRegion(path.join(t.dir, "a.sqlite.disabled"), OLD);
    await t.check();
    await t.idle();
    assert.deepStrictEqual(requests, []);
    const res = await call(t.router, "POST", "/databases/enabled", {
      filename: "a.sqlite",
      enabled: true,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    await until(() => t.status().updates.length === 0);
    assert.equal(await t.date("a.sqlite"), NEW);
  });
});

describe("only if enabled", () => {
  const download = (t: ReturnType<typeof setup>, onlyIfEnabled?: boolean) => {
    const entry = catalog[0] as { downloadUrl: string; filename: string };
    return call(t.router, "POST", "/databases/download", {
      url: entry.downloadUrl,
      filename: entry.filename,
      onlyIfEnabled,
    });
  };

  it("refuses a disabled or deleted database", async () => {
    publish("a");
    const t = setup([], "notify");
    const disabled = path.join(t.dir, "a.sqlite.disabled");
    for (const prepare of [
      () => buildRegion(disabled, OLD),
      () => fs.rmSync(disabled),
    ]) {
      prepare();
      const res = await download(t, true);
      assert.equal(res.status, 409);
      assert.equal(res.body.code, "NOT_ENABLED");
      assert.match(res.body.error, /disabled or no longer installed/);
    }
    assert.deepStrictEqual(requests, []);
    buildRegion(disabled, OLD);
    assert.equal((await download(t)).status, 200);
    assert.deepStrictEqual(t.listing(), ["a.sqlite"]);
  });

  it("also holds for a database switched off during an automatic install", async () => {
    publish("a");
    const t = setup(["a.sqlite"]);
    held = true;
    await t.check();
    await until(() => pending.length === 1);
    fs.renameSync(
      path.join(t.dir, "a.sqlite"),
      path.join(t.dir, "a.sqlite.disabled"),
    );
    release();
    await t.idle();
    assert.deepStrictEqual(t.listing(), ["a.sqlite.disabled"]);
    assert.equal(failures(), 0);
  });
});

describe("loose ends", () => {
  const request = {
    method: "POST",
    url: "/route",
    path: "/route",
    headers: {},
  };
  const send = (router: Router, ...args: unknown[]) =>
    (router as unknown as (...a: unknown[]) => void)(...args);

  it("leaves no replacement waiting when it is aborted", async () => {
    const gate = new RouteGate();
    const route = await gate.enter();
    const abort = new AbortController();
    const replacing = gate.replace(abort.signal, 600000);
    abort.abort();
    await assert.rejects(replacing, { name: "AbortError" });
    route();
    (await gate.enter())();
  });

  it("does not calculate for a client that left while waiting", async () => {
    publish("a");
    const t = setup(["a.sqlite"]);
    const reload = deferred();
    t.state.reload = reload.promise;
    await t.check();
    await until(() => t.reloads() === 1);
    let gone = false;
    const res = {
      get destroyed() {
        return gone;
      },
      status: () => res,
      json: () => {},
      header: () => res,
      setHeader: () => res,
    };
    const point = { latitude: 51.5, longitude: 3.5 };
    send(
      t.router,
      { ...request, body: { start: point, end: point } },
      res,
      () => {},
    );
    gone = true;
    reload.resolve();
    await t.idle();
    await wait(20);
    assert.equal(t.routes.length, 0);
  });

  it("opens the gate again when a route handler throws", async () => {
    publish("a");
    const t = setup(["a.sqlite"]);
    const res = {
      status: () => res,
      json: () => {
        throw new Error("socket");
      },
      header: () => res,
      setHeader: () => res,
    };
    // The handler rejects and, as with Express 4, nobody takes it.
    const others = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    try {
      await new Promise((resolve) => {
        process.once("unhandledRejection", resolve);
        send(t.router, { ...request, body: {} }, res, resolve);
      });
    } finally {
      for (const l of others) process.on("unhandledRejection", l);
    }
    await t.check();
    await until(() => t.status().updates.length === 0);
  });

  it("reports a run that waits for the initialization", async () => {
    publish("a");
    const t = setup(["a.sqlite"]);
    t.handler.updates.hold();
    await t.check();
    assert.equal(t.status().automatic.running, true);
    assert.deepStrictEqual(requests, []);
    t.handler.updates.ready();
    await t.idle();
    assert.deepStrictEqual(requests, ["a.sqlite"]);
  });

  it("starts no run for a catalog adopted before a restart", async () => {
    publish("a");
    const t = setup(["a.sqlite"]);
    const adopted = t.handler.updates.adopt(base + "routing-index.json", {
      regions: catalog as never,
    });
    t.handler.updates.start();
    await adopted;
    await wait(50);
    assert.deepStrictEqual(requests, []);
  });
});

describe("the old file while a new one is put in place", () => {
  it("is noted with what replaces it, and the new one reaches the disk", async () => {
    publish("a");
    const t = setup(["a.sqlite"]);
    const events: string[] = [];
    const { open, rename } = fs.promises;
    fs.promises.open = async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = () => {
        events.push(`sync ${path.basename(String(args[0]))}`);
        return sync();
      };
      return handle;
    };
    fs.promises.rename = async (from, to) => {
      events.push(`rename ${path.basename(String(from))}`);
      return rename(from, to);
    };
    let noted: unknown;
    t.handler.onReloadRequested = async (_dir, verify) => {
      assert.equal(verify, "a.sqlite");
      noted = JSON.parse(
        fs.readFileSync(path.join(t.dir, "a.sqlite.previous.state"), "utf8"),
      );
    };
    try {
      await t.check();
      await t.idle();
    } finally {
      Object.assign(fs.promises, { open, rename });
    }
    assert.deepStrictEqual(noted, {
      date: NEW,
      sha256: (catalog[0] as { sha256: string }).sha256,
    });
    const replaced = events.indexOf("rename a.sqlite.tmp");
    assert.ok(events.indexOf("sync a.sqlite.tmp") >= 0);
    assert.ok(events.indexOf("sync a.sqlite.tmp") < replaced);
    assert.ok(
      events.indexOf(`sync ${path.basename(t.dir)}`, replaced) > replaced,
      events.join(", "),
    );
    assert.deepStrictEqual(t.listing(), ["a.sqlite"]);
  });

  it("failing to remove it is not a failed update, nor undone later", async () => {
    publish("a");
    const t = setup(["a.sqlite"]);
    const { rm } = fs.promises;
    fs.promises.rm = async (file, options) => {
      if (String(file).endsWith(".previous") && fs.existsSync(file)) {
        throw new Error("EPERM");
      }
      return rm(file, options);
    };
    try {
      await t.check();
      await t.idle();
    } finally {
      fs.promises.rm = rm;
    }
    assert.equal(t.status().automatic.results["a.sqlite"].ok, true);
    assert.ok(t.listing().includes("a.sqlite.previous"));
    await t.handler.recoverDatabases();
    assert.equal(await t.date("a.sqlite"), NEW);
    assert.deepStrictEqual(t.listing(), ["a.sqlite"]);
  });
});

describe("round three details", () => {
  it("a newer failure replaces the earlier retry", async () => {
    publish("a", NEW, { sha256: "0".repeat(64) });
    const t = setup(["a.sqlite"], "auto", { retryMs: 300 });
    await t.check();
    await t.idle();
    // Refused for good, so nothing is left to retry.
    publish("a", NEWER, { bytes: Buffer.from("not a database") });
    await t.check();
    await t.idle();
    assert.equal(failures(), 2);
    const { check } = t.handler.updates;
    let rechecks = 0;
    t.handler.updates.check = function () {
      rechecks++;
      return check.call(this);
    };
    await wait(500);
    assert.equal(rechecks, 0);
  });

  it('does not report "running" while held with "notify"', async () => {
    publish("a");
    const t = setup(["a.sqlite"], "notify");
    t.handler.updates.hold();
    await t.check();
    assert.equal(t.status().automatic.running, false);
  });

  it("refuses an onlyIfEnabled that is not a boolean", async () => {
    publish("a");
    const t = setup(["a.sqlite"], "notify");
    const entry = catalog[0] as { downloadUrl: string };
    const res = await call(t.router, "POST", "/databases/download", {
      url: entry.downloadUrl,
      filename: "a.sqlite",
      onlyIfEnabled: "true",
    });
    assert.equal(res.status, 400);
    assert.deepStrictEqual(requests, []);
  });
});

describe("a file system that cannot fsync", () => {
  for (const [code, ok] of [
    ["EINVAL", true],
    ["ENOTSUP", true],
    ["EOPNOTSUPP", true],
    ["ENOSYS", true],
    ["EIO", false],
    ["ENOSPC", false],
  ] as const) {
    it(`${ok ? "installs" : "fails"} on ${code}`, async () => {
      publish("a");
      const t = setup(["a.sqlite"]);
      const { open } = fs.promises;
      fs.promises.open = async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        handle.sync = async () => {
          throw Object.assign(new Error(code), { code });
        };
        return handle;
      };
      try {
        await t.check();
        await t.idle();
      } finally {
        fs.promises.open = open;
      }
      assert.equal(t.status().automatic.results["a.sqlite"].ok, ok);
      assert.equal(await t.date("a.sqlite"), ok ? NEW : OLD);
    });
  }
});
