/**
 * The plugin reloading after an install: during its own initialization, and
 * when the new file does not load.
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
import { RoutingDatabase } from "routeiq-core";
import { upgradeToPoiModel } from "./poi-model-fixture.js";

const OLD = "2026-07-24T00:00:00Z";
const NEW = "2026-12-09T22:20:40Z";

const tmpDirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "routeiq-reload-"));
  tmpDirs.push(d);
  return d;
}

/** `failsToLoad`: passes every check of the file, and cannot be loaded. */
function buildRegion(
  file: string,
  updated: string,
  { nodes = 2, failsToLoad = false, lat = 51 } = {},
): void {
  const raw = new DatabaseSync(file);
  raw.exec(`CREATE TABLE metadata (
    id INTEGER PRIMARY KEY, country TEXT, name TEXT, description TEXT,
    last_update_date TEXT, bounding_box TEXT)`);
  raw
    .prepare(`INSERT INTO metadata VALUES (1, 'NL', 'Netherlands', '', ?, ?)`)
    .run(
      updated,
      JSON.stringify({
        min_lat: lat,
        min_lon: 3,
        max_lat: lat + 1,
        max_lon: 4,
      }),
    );
  raw.exec(
    `CREATE TABLE nodes (id INTEGER PRIMARY KEY, lat REAL, lon REAL, resolution REAL, node_depth REAL, region_id INTEGER)`,
  );
  const insert = raw.prepare("INSERT INTO nodes VALUES (?, ?, 3.5, 0, 5, 1)");
  raw.exec("BEGIN");
  for (let i = 1; i <= nodes; i++) insert.run(i, 51 + i * 1e-6);
  raw.exec("COMMIT");
  raw.exec(`CREATE TABLE edges (
    source INTEGER, target INTEGER, distance REAL, min_depth REAL,
    max_air_draft REAL, min_width REAL, cost_factor REAL,
    distance_to_land REAL, edge_type_id INTEGER, traffic_mode INTEGER, edge_kind_id INTEGER)`);
  raw.exec("INSERT INTO edges VALUES (1, 2, 10, 5, 99, 99, 1, 9999, 0, 0, 0)");
  raw.exec(
    `CREATE TABLE pois (id INTEGER PRIMARY KEY, name TEXT, type_id INTEGER, properties TEXT, lat REAL, lon REAL)`,
  );
  upgradeToPoiModel(raw, { formatGeneration: 0 });
  if (failsToLoad) {
    // Integer overflow, which SQLite reports only when the row is read.
    raw.exec(`ALTER TABLE edges RENAME TO edge_rows;
      CREATE VIEW edges AS SELECT source, target,
        abs(-9223372036854775807 - 1) AS distance, min_depth, max_air_draft,
        min_width, cost_factor, distance_to_land, edge_type_id, traffic_mode,
        edge_kind_id FROM edge_rows`);
  }
  raw.close();
}

let server: http.Server;
let base = "";
let download: Buffer = Buffer.alloc(0);
let onDownload: () => unknown = () => {};
/** The date the catalog gives the download. */
let offered = NEW;
let downloads = 0;

before(async () => {
  server = http.createServer(async (req, res) => {
    if (req.url === "/routing-index.json") {
      res.end(
        JSON.stringify({
          regions: [
            {
              id: "a",
              name: "a",
              filename: "a.sqlite",
              last_update: offered,
              sha256: crypto
                .createHash("sha256")
                .update(download)
                .digest("hex"),
              downloadUrl: base + "a.sqlite",
            },
          ],
        }),
      );
      return;
    }
    downloads++;
    await onDownload();
    res.end(download);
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

// The handler is private to the plugin module; take it as start() hands it the
// configuration.
let handler: ApiHandler;
const updateConfig = ApiHandler.prototype.updateConfig;
ApiHandler.prototype.updateConfig = function (this: ApiHandler, config) {
  // eslint-disable-next-line @typescript-eslint/no-this-alias
  handler = this;
  updateConfig.call(this, config);
};

const originals = {
  log: console.log,
  warn: console.warn,
  error: console.error,
};
let running: ReturnType<typeof pluginConstructor> | null = null;
beforeEach(() => {
  console.log = console.warn = console.error = () => {};
  download = Buffer.alloc(0);
  onDownload = () => {};
  offered = NEW;
  downloads = 0;
});
afterEach(async () => {
  await running?.stop();
  running = null;
  Object.assign(console, originals);
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 600 && !(await done()); i++) await wait(10);
  assert.ok(await done(), "timed out");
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

let drafts = 1;
function plugin({
  subscriptions = true,
  position = undefined as { latitude: number; longitude: number } | undefined,
} = {}) {
  // Its own draft, as the vessel is remembered from one test to the next.
  const draft = ++drafts / 10;
  const subscribed: string[] = [];
  const instance = pluginConstructor({
    use: () => undefined,
    registerResourceProvider: () => undefined,
    getDataDirPath: tmpDir,
    getSelfPath: (p: string) =>
      p === "design.draft"
        ? { value: { maximum: draft } }
        : p === "navigation.position" && position
          ? { value: position }
          : undefined,
    subscriptionmanager: subscriptions && {
      subscribe: (command: any, unsubscribes: Array<() => void>) => {
        const at = command.subscribe[0].path;
        subscribed.push(at);
        unsubscribes.push(() => subscribed.splice(subscribed.indexOf(at), 1));
      },
    },
  } as unknown as ServerAPI);
  let router!: Router;
  instance.registerWithRouter({
    use: (_p: string, r: Router) => (router = r),
  } as never);
  running = instance;
  const get = (url: string) => call(router, "GET", url);
  return {
    instance,
    get,
    draft,
    put: (url: string, body: unknown) => call(router, "PUT", url, body),
    post: (url: string, body?: unknown) => call(router, "POST", url, body),
    ready: () => until(async () => (await get("/databases")).status === 200),
    vesselFollowed: async (dynamic: boolean) => {
      await until(
        () =>
          subscribed.includes("design.draft") &&
          (!dynamic || subscribed.includes("navigation.position")),
      );
      assert.equal((await get("/vessel")).body.draft, draft);
      assert.equal(
        subscribed.filter((p) => p === "design.draft").length,
        1,
        "followed once",
      );
    },
  };
}

const config = (dir: string, extra: object = {}) => ({
  routingDataDir: dir,
  catalogUrl: base + "routing-index.json",
  databaseUpdates: "notify",
  ...extra,
});

function installed(extra?: { nodes?: number; failsToLoad?: boolean }): string {
  const dir = tmpDir();
  buildRegion(path.join(dir, "a.sqlite"), OLD, extra);
  return dir;
}

function offer(extra?: { failsToLoad?: boolean }): void {
  const file = path.join(tmpDir(), "new.sqlite");
  buildRegion(file, NEW, extra);
  download = fs.readFileSync(file);
}

/** Without the overlay the plugin creates there. */
const listing = (dir: string) =>
  fs.readdirSync(dir).filter((f) => f !== "user-edits.sqlite");

const manual = () => ({ url: base + "a.sqlite", filename: "a.sqlite" });

describe("a reload during initialization", () => {
  for (const dynamicLoading of [true, false]) {
    const how = `dynamic loading ${dynamicLoading ? "on" : "off"}`;

    it(`still reads and follows the vessel, ${how}`, async () => {
      const dir = installed({ nodes: 20000 });
      const p = plugin();
      p.instance.start(config(dir, { dynamicLoading }));
      // Queued while the initialization runs, which it therefore supersedes.
      assert.equal(await handler.onReloadRequested!(dir), undefined);
      await p.ready();
      await p.vesselFollowed(dynamicLoading);
    });

    it(`does so after a manual download, ${how}`, async () => {
      const dir = installed({ nodes: 20000 });
      offer();
      const p = plugin();
      p.instance.start(config(dir, { dynamicLoading }));
      const res = await p.post("/databases/download", manual());
      assert.equal(res.status, 200, JSON.stringify(res.body));
      await p.ready();
      await p.vesselFollowed(dynamicLoading);
    });

    it(`does so across a config save, ${how}`, async () => {
      const dir = installed();
      const p = plugin();
      p.instance.start(config(dir, { dynamicLoading }));
      await p.ready();
      await p.vesselFollowed(dynamicLoading);
      const stopped = p.instance.stop();
      p.instance.start(config(dir, { dynamicLoading }));
      await handler.onReloadRequested!(dir);
      await stopped;
      await p.ready();
      await p.vesselFollowed(dynamicLoading);
    });
  }

  it("says why nothing was loaded after a stop", async () => {
    const dir = installed();
    const p = plugin();
    p.instance.start(config(dir));
    await p.instance.stop();
    assert.equal(
      await handler.onReloadRequested!(dir),
      "the plugin is stopped",
    );
  });
});

describe("automatic installs and initialization", () => {
  it("start only when it has ended", async () => {
    const dir = installed({ nodes: 200000 });
    offer();
    let ready: boolean | undefined;
    onDownload = () => (ready = handler.isReady());
    const p = plugin();
    p.instance.start(
      config(dir, { databaseUpdates: "auto", dynamicLoading: false }),
    );
    await p.post("/databases/updates/check");
    await until(() => ready !== undefined);
    assert.equal(ready, true);
  });

  it("also start when it failed", async () => {
    const dir = installed({ failsToLoad: true });
    offer();
    const p = plugin();
    p.instance.start(
      config(dir, { databaseUpdates: "auto", dynamicLoading: false }),
    );
    await p.post("/databases/updates/check");
    await p.ready();
    await until(() => !handler.updates.status().updates.length);
  });
});

describe("a new file that does not load", () => {
  for (const dynamicLoading of [true, false]) {
    const how = `dynamic loading ${dynamicLoading ? "on" : "off"}`;

    it(`is reported and the old one put back, ${how}`, async () => {
      const dir = installed();
      const file = path.join(dir, "a.sqlite");
      const old = fs.readFileSync(file);
      offer({ failsToLoad: true });
      const p = plugin();
      p.instance.start(
        config(dir, { databaseUpdates: "auto", dynamicLoading }),
      );
      await p.ready();
      await p.post("/databases/updates/check");
      await until(
        () => !!handler.updates.status().automatic.results["a.sqlite"],
      );
      const result = handler.updates.status().automatic.results["a.sqlite"];
      assert.match(result.error ?? "", /previous version was put back/);
      assert.deepStrictEqual(fs.readFileSync(file), old);
      assert.deepStrictEqual(listing(dir), ["a.sqlite"]);
      await p.ready();
    });
  }

  it("is kept after a manual download", async () => {
    const dir = installed();
    const file = path.join(dir, "a.sqlite");
    offer({ failsToLoad: true });
    const p = plugin();
    p.instance.start(config(dir, { dynamicLoading: false }));
    await p.ready();
    const res = await p.post("/databases/download", manual());
    assert.equal(res.status, 500);
    assert.match(res.body.error, /hot-reload failed/);
    assert.deepStrictEqual(fs.readFileSync(file), download);
    assert.equal((await p.get("/databases")).status, 503);
    assert.ok(!fs.existsSync(file + ".previous"));
  });
});

describe("what the user did is reported as done", () => {
  it("when the last database is deleted", async () => {
    const dir = installed();
    const p = plugin();
    p.instance.start(config(dir));
    await p.ready();
    const res = await p.post("/databases/delete", { filename: "a.sqlite" });
    assert.equal(res.status, 200, res.body.error);
    assert.equal(res.body.success, true);
    assert.match(res.body.loadError, /No .sqlite files found/);
    assert.deepStrictEqual(listing(dir), []);
    // What the web app tells an empty install by.
    assert.match(
      (await p.get("/databases/status")).body.initError,
      /No .sqlite files found/,
    );
  });

  it("when a database switched on does not load", async () => {
    const dir = installed();
    buildRegion(path.join(dir, "b.sqlite.disabled"), OLD, {
      failsToLoad: true,
      lat: 60,
    });
    const p = plugin();
    p.instance.start(config(dir, { dynamicLoading: false }));
    await p.ready();
    const res = await p.post("/databases/enabled", {
      filename: "b.sqlite",
      enabled: true,
    });
    assert.equal(res.status, 200, res.body.error);
    assert.ok(res.body.loadError);
    assert.deepStrictEqual(listing(dir).sort(), ["a.sqlite", "b.sqlite"]);
  });
});

describe("a file that cannot be replaced", () => {
  for (const auto of [true, false]) {
    it(`leaves routing on the old one, ${auto ? "automatic" : "manual"}`, async () => {
      const dir = installed();
      const file = path.join(dir, "a.sqlite");
      const old = fs.readFileSync(file);
      offer();
      const p = await started(dir, { databaseUpdates: auto ? "auto" : "off" });
      const { rename } = fs.promises;
      let refused = 0;
      fs.promises.rename = async (from, to) => {
        if (String(from).endsWith(".tmp")) {
          refused++;
          throw Object.assign(new Error("busy"), { code: "EBUSY" });
        }
        return rename(from, to);
      };
      try {
        if (auto) {
          await p.post("/databases/updates/check");
          await until(
            () => !!handler.updates.status().automatic.results["a.sqlite"],
          );
        } else {
          const res = await p.post("/databases/download", manual());
          assert.equal(res.status, 500);
        }
      } finally {
        fs.promises.rename = rename;
      }
      assert.equal(refused, 2);
      assert.equal((await p.get("/databases")).status, 200);
      assert.deepStrictEqual(fs.readFileSync(file), old);
      assert.deepStrictEqual(listing(dir), ["a.sqlite"]);
    });
  }
});

describe("another file that does not load", () => {
  const broken = (dir: string, name: string) =>
    buildRegion(path.join(dir, name), OLD, { failsToLoad: true, lat: 60 });
  const result = () => handler.updates.status().automatic.results["a.sqlite"];

  it("does not get this update refused for good", async () => {
    const dir = installed();
    broken(dir, "b.sqlite");
    offer();
    const p = plugin();
    p.instance.start(
      config(dir, { databaseUpdates: "auto", dynamicLoading: false }),
    );
    await until(
      async () => !!(await p.get("/databases/status")).body.initError,
    );
    await p.post("/databases/updates/check");
    await until(() => !!result());
    assert.equal(result()!.ok, false);
    await p.post("/databases/delete", { filename: "b.sqlite" });
    await p.post("/databases/updates/check");
    await until(() => result()!.ok);
    assert.deepStrictEqual(
      fs.readFileSync(path.join(dir, "a.sqlite")),
      download,
    );
  });

  it("waits its turn when switched on during a replacement", async () => {
    const dir = installed();
    broken(dir, "b.sqlite.disabled");
    offer();
    const p = await started(dir, {
      databaseUpdates: "auto",
      dynamicLoading: false,
    });
    const { rename } = fs.promises;
    let switched: ReturnType<typeof p.post> | undefined;
    fs.promises.rename = async (from, to) => {
      if (String(from).endsWith(".tmp")) {
        switched = p.post("/databases/enabled", {
          filename: "b.sqlite",
          enabled: true,
        });
        await wait(150);
      }
      return rename(from, to);
    };
    try {
      await p.post("/databases/updates/check");
      await until(() => !!result());
    } finally {
      fs.promises.rename = rename;
    }
    assert.equal(result()!.ok, true, result()!.error);
    assert.ok((await switched!).body.loadError);
  });
});

const loaded = async (p: ReturnType<typeof plugin>): Promise<string[]> =>
  (await p.get("/databases")).body.databases
    .filter((d: any) => d.state === "loaded")
    .map((d: any) => d.filename);

describe("the load check of a new file", () => {
  for (const cap of [1, undefined]) {
    it(`leaves the region under the boat loaded, and no other, ${cap ? "at the cap" : "below it"}`, async () => {
      const dir = installed();
      buildRegion(path.join(dir, "b.sqlite"), OLD, { lat: 61 });
      const p = plugin({ position: { latitude: 51.5, longitude: 3.5 } });
      p.instance.start(
        config(dir, cap ? { maxLoadedRegionEdges: cap } : undefined),
      );
      await p.ready();
      for (const name of ["b.sqlite", "a.sqlite"]) {
        assert.equal(await handler.onReloadRequested!(dir, name), undefined);
        // Eviction runs on by itself.
        await wait(50);
        assert.deepStrictEqual(await loaded(p), ["a.sqlite"]);
      }
    });
  }

  it("keeps what is under the boat", async () => {
    const dir = installed();
    buildRegion(path.join(dir, "b.sqlite"), OLD);
    const p = plugin({ position: { latitude: 51.5, longitude: 3.5 } });
    p.instance.start(config(dir));
    await p.ready();
    await handler.onReloadRequested!(dir, "a.sqlite");
    assert.deepStrictEqual((await loaded(p)).sort(), ["a.sqlite", "b.sqlite"]);
  });

  it("keeps what it loaded where nothing else is", async () => {
    const dir = installed();
    buildRegion(path.join(dir, "b.sqlite"), OLD);
    const p = plugin();
    p.instance.start(config(dir));
    await p.ready();
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => void warnings.push(args.join(" "));
    await handler.onReloadRequested!(dir, "b.sqlite");
    assert.deepStrictEqual(await loaded(p), ["b.sqlite"]);
    assert.ok(!warnings.some((w) => w.includes("Could not unload")));
  });

  it("is also made by the reload that takes over", async () => {
    const dir = installed({ failsToLoad: true });
    buildRegion(path.join(dir, "b.sqlite"), OLD);
    const p = plugin();
    p.instance.start(config(dir));
    await p.ready();
    const first = handler.onReloadRequested!(dir, "a.sqlite");
    const second = handler.onReloadRequested!(dir);
    await assert.rejects(first, /overflow/);
    await second;
  });

  it("is no failure once the database was closed", async () => {
    const dir = installed();
    buildRegion(path.join(dir, "b.sqlite"), OLD);
    const p = plugin();
    p.instance.start(config(dir));
    await p.ready();
    const load = RoutingDatabase.prototype.loadDatabaseGraph;
    let tried = false;
    RoutingDatabase.prototype.loadDatabaseGraph = async () => {
      tried = true;
      handler.clearComponents();
      throw new Error("closed");
    };
    try {
      await handler.onReloadRequested!(dir, "a.sqlite");
      assert.ok(tried);
    } finally {
      RoutingDatabase.prototype.loadDatabaseGraph = load;
    }
  });

  it("is no failure when the plugin stops meanwhile", async () => {
    const dir = installed();
    buildRegion(path.join(dir, "b.sqlite"), OLD);
    const p = plugin();
    p.instance.start(config(dir));
    await p.ready();
    const load = RoutingDatabase.prototype.loadDatabaseGraph;
    let stopped: Promise<void> | undefined;
    RoutingDatabase.prototype.loadDatabaseGraph = async () => {
      stopped = p.instance.stop();
      throw new Error("closed");
    };
    try {
      await handler.onReloadRequested!(dir, "a.sqlite");
      await stopped;
      assert.ok(stopped, "the load was attempted");
    } finally {
      RoutingDatabase.prototype.loadDatabaseGraph = load;
    }
  });
});

describe("a reload", () => {
  for (const subscriptions of [true, false]) {
    const how = `${subscriptions ? "with" : "without"} a subscription API`;

    it(`keeps the vessel set with PUT /vessel, ${how}`, async () => {
      const dir = installed();
      const p = plugin({ subscriptions });
      p.instance.start(config(dir));
      await p.ready();
      await until(async () => (await p.get("/vessel")).body.draft === p.draft);
      assert.equal((await p.put("/vessel", { draft: 3.5 })).status, 200);
      await handler.onReloadRequested!(dir);
      await p.ready();
      assert.equal((await p.get("/vessel")).body.draft, 3.5);
    });

    it(`during initialization still reads the vessel, ${how}`, async () => {
      const dir = installed({ nodes: 20000 });
      const p = plugin({ subscriptions });
      p.instance.start(config(dir));
      await handler.onReloadRequested!(dir);
      await p.ready();
      await until(async () => (await p.get("/vessel")).body.draft === p.draft);
    });
  }

  it("loads the region under a boat lying still again", async () => {
    const dir = installed();
    buildRegion(path.join(dir, "b.sqlite"), OLD);
    const p = plugin({ position: { latitude: 51.5, longitude: 3.5 } });
    p.instance.start(config(dir));
    await p.ready();
    await until(async () => (await loaded(p)).length === 2);
    await handler.onReloadRequested!(dir);
    await until(async () => (await loaded(p)).length === 2);
  });
});

/** What the installer writes down before it replaces `file`. */
const noted = (file: string, sha256: string) =>
  fs.writeFileSync(
    file + ".previous.state",
    JSON.stringify({ date: NEW, sha256 }),
  );

/** `dir` as a crash leaves it: the new file in place, the old one beside it. */
function interrupted(newFile?: (file: string) => void) {
  const dir = installed();
  const file = path.join(dir, "a.sqlite");
  const old = fs.readFileSync(file);
  fs.renameSync(file, file + ".previous");
  offer();
  if (newFile) newFile(file);
  else fs.writeFileSync(file, download);
  noted(file, crypto.createHash("sha256").update(download).digest("hex"));
  return { dir, file, old };
}

async function started(dir: string, extra: object = {}) {
  const p = plugin();
  p.instance.start(config(dir, extra));
  await p.ready();
  return p;
}

describe("what an interrupted update left behind", () => {
  it("is put back where the database is missing", async () => {
    const dir = installed();
    const file = path.join(dir, "a.sqlite");
    fs.renameSync(file, file + ".previous");
    const p = await started(dir);
    assert.deepStrictEqual(
      (await p.get("/databases")).body.databases.map((d: any) => d.filename),
      ["a.sqlite"],
    );
    assert.deepStrictEqual(listing(dir), ["a.sqlite"]);
  });

  it("replaces a new file that was never confirmed", async () => {
    const { dir, file, old } = interrupted();
    await started(dir);
    assert.deepStrictEqual(fs.readFileSync(file), old);
    assert.deepStrictEqual(listing(dir), ["a.sqlite"]);
  });

  it("replaces a truncated new file", async () => {
    const { dir, file, old } = interrupted((f) =>
      fs.writeFileSync(f, download.subarray(0, 1000)),
    );
    await started(dir);
    assert.deepStrictEqual(fs.readFileSync(file), old);
  });

  it("is only an extra name of the database", async () => {
    const dir = installed();
    const file = path.join(dir, "a.sqlite");
    const old = fs.readFileSync(file);
    fs.linkSync(file, file + ".previous");
    offer();
    const p = await started(dir, { databaseUpdates: "auto" });
    assert.ok(!fs.existsSync(file + ".previous"));
    // Nothing was undone, so the update is installed.
    await p.post("/databases/updates/check");
    await until(
      () => !!handler.updates.status().automatic.results["a.sqlite"]?.ok,
    );
    assert.notDeepStrictEqual(fs.readFileSync(file), old);
  });

  it("is dropped where only the new file can be read", async () => {
    const dir = installed();
    const file = path.join(dir, "a.sqlite");
    const current = fs.readFileSync(file);
    fs.writeFileSync(file + ".previous", "not a database");
    await started(dir);
    assert.deepStrictEqual(fs.readFileSync(file), current);
    assert.deepStrictEqual(listing(dir), ["a.sqlite"]);
  });

  it("is dropped once the new file was confirmed", async () => {
    const { dir, file } = interrupted();
    fs.writeFileSync(file + ".previous.state", '{"confirmed":true}');
    await started(dir);
    assert.deepStrictEqual(fs.readFileSync(file), download);
    assert.deepStrictEqual(listing(dir), ["a.sqlite"]);
  });

  it("leaves a database switched off meanwhile switched off", async () => {
    const { dir, file, old } = interrupted((f) =>
      fs.writeFileSync(f + ".disabled", download),
    );
    await started(dir);
    assert.deepStrictEqual(fs.readFileSync(file + ".disabled"), old);
    assert.deepStrictEqual(listing(dir), ["a.sqlite.disabled"]);
  });
});

describe("after an update was undone at start", () => {
  const update = () => handler.updates.status().updates[0]!;

  for (const dynamicLoading of [true, false]) {
    const how = `dynamic loading ${dynamicLoading ? "on" : "off"}`;
    const auto = { databaseUpdates: "auto", dynamicLoading };

    it(`it is not installed again until the next start, ${how}`, async () => {
      const { dir, file, old } = interrupted();
      const p = await started(dir, auto);
      await p.post("/databases/updates/check");
      await until(() => !handler.updates.status().automatic.running);
      await wait(50);
      assert.equal(update().autoBlocked, "recovered");
      assert.equal(downloads, 0);
      assert.deepStrictEqual(fs.readFileSync(file), old);

      await p.instance.stop();
      p.instance.start(config(dir, auto));
      await p.ready();
      await p.post("/databases/updates/check");
      await until(
        () => !!handler.updates.status().automatic.results["a.sqlite"]?.ok,
      );
      assert.deepStrictEqual(fs.readFileSync(file), download);
    });

    it(`another offer is installed, ${how}`, async () => {
      const { dir, file } = interrupted();
      const p = await started(dir, auto);
      await p.post("/databases/updates/check");
      await until(() => !handler.updates.status().automatic.running);
      assert.equal(update().autoBlocked, "recovered");
      offered = "2026-12-20T00:00:00Z";
      await p.post("/databases/updates/check");
      await until(
        () => !!handler.updates.status().automatic.results["a.sqlite"]?.ok,
      );
      assert.deepStrictEqual(fs.readFileSync(file), download);
    });
  }

  it("a file fixed in the catalog before the restart is installed", async () => {
    const { dir, file } = interrupted();
    noted(file, "0".repeat(64));
    const p = await started(dir, { databaseUpdates: "auto" });
    await p.post("/databases/updates/check");
    await until(
      () => !!handler.updates.status().automatic.results["a.sqlite"]?.ok,
    );
  });

  it("nothing is installed where it was not noted what was undone", async () => {
    const { dir, file, old } = interrupted();
    fs.rmSync(file + ".previous.state");
    const p = await started(dir, { databaseUpdates: "auto" });
    offered = "2026-12-20T00:00:00Z";
    await p.post("/databases/updates/check");
    await until(() => !handler.updates.status().automatic.running);
    await wait(50);
    assert.equal(update().autoBlocked, "recovered");
    assert.deepStrictEqual(fs.readFileSync(file), old);
  });

  it("can still be updated by hand", async () => {
    const { dir, file } = interrupted();
    const p = await started(dir);
    const res = await p.post("/databases/download", manual());
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(fs.readFileSync(file), download);
  });
});

const NEWER = "2026-12-20T00:00:00Z";
const MANUAL = "2026-12-24T00:00:00Z";

function region(date: string, extra?: { failsToLoad?: boolean }): Buffer {
  const file = path.join(tmpDir(), "r.sqlite");
  buildRegion(file, date, extra);
  return fs.readFileSync(file);
}

/** What an update can leave next to `file`, which holds the old version. */
const leftovers = {
  none: (file: string, next: Buffer) => fs.writeFileSync(file, next),
  unconfirmed: (file: string, next: Buffer) => {
    fs.renameSync(file, file + ".previous");
    fs.writeFileSync(file, next);
    noted(file, "1".repeat(64));
  },
  confirmed: (file: string, next: Buffer) => {
    leftovers.unconfirmed(file, next);
    fs.writeFileSync(file + ".previous.state", '{"confirmed":true}');
  },
  "damaged state": (file: string, next: Buffer) => {
    leftovers.unconfirmed(file, next);
    fs.writeFileSync(file + ".previous.state", '{"confir');
  },
  "same file": (file: string) => {
    fs.linkSync(file, file + ".previous");
    noted(file, "1".repeat(64));
  },
  truncated: (file: string, next: Buffer) =>
    leftovers.unconfirmed(file, next.subarray(0, 1000)),
  "new file missing": (file: string) => {
    fs.renameSync(file, file + ".previous");
    noted(file, "1".repeat(64));
  },
};

type Version = "old" | "new" | "manual" | "automatic" | "none";
type Leftover = keyof typeof leftovers;

/** The version in use after each next step, then a restart. */
const expected: Record<Leftover, Record<string, Version>> = Object.fromEntries(
  (
    [
      ["none", "new"],
      ["unconfirmed", "old"],
      ["confirmed", "new"],
      ["damaged state", "old"],
      ["same file", "old"],
      ["truncated", "old"],
      ["new file missing", "old"],
    ] as const
  ).map(([leftover, kept]) => [
    leftover,
    {
      restart: kept,
      "a manual download": "manual",
      "a failed manual download": kept,
      delete: "none",
      "switching off": kept,
      // Not installed where the file is missing.
      "an automatic update":
        leftover === "new file missing" ? "old" : "automatic",
    },
  ]),
) as never;

describe("a leftover of an update, then", () => {
  for (const [leftover, steps] of Object.entries(expected)) {
    for (const [step, version] of Object.entries(steps)) {
      it(`${leftover}: ${step}`, async () => {
        const dir = installed();
        const file = path.join(dir, "a.sqlite");
        buildRegion(path.join(dir, "b.sqlite"), OLD);
        const versions = {
          old: fs.readFileSync(file),
          new: region(NEW),
          manual: region(MANUAL),
          automatic: region(NEWER),
        };
        const auto = step === "an automatic update";
        const p = await started(
          dir,
          auto ? { databaseUpdates: "auto" } : undefined,
        );
        leftovers[leftover as Leftover](file, versions.new);
        const missing = leftover === "new file missing";

        if (step.endsWith("manual download")) {
          download = versions.manual;
          const failed = step.startsWith("a failed");
          const res = await p.post("/databases/download", {
            ...manual(),
            ...(failed ? { sha256: "0".repeat(64) } : {}),
          });
          assert.equal(res.status, failed ? 502 : 200, res.body.error);
        } else if (step === "delete") {
          const res = await p.post("/databases/delete", {
            filename: "a.sqlite",
          });
          // Without a leftover or a file there is nothing to delete.
          assert.equal(res.status, 200, res.body.error);
        } else if (step === "switching off") {
          const res = await p.post("/databases/enabled", {
            filename: "a.sqlite",
            enabled: false,
          });
          assert.equal(res.status, missing ? 404 : 200, res.body.error);
        } else if (auto) {
          download = versions.automatic;
          offered = NEWER;
          await p.post("/databases/updates/check");
          await until(() => !handler.updates.status().automatic.running);
        }
        await p.instance.stop();
        p.instance.start(config(dir));
        await p.ready();

        const off = step === "switching off" && !missing;
        const name = off ? "a.sqlite.disabled" : "a.sqlite";
        assert.deepStrictEqual(
          listing(dir).sort(),
          version === "none" ? ["b.sqlite"] : [name, "b.sqlite"],
        );
        if (version !== "none") {
          const actual = fs.readFileSync(path.join(dir, name));
          const is = Object.entries(versions).find(([, v]) => v.equals(actual));
          assert.equal(is?.[0] ?? "something else", version);
        }
      });
    }
  }
});

describe("recovery and what else happens", () => {
  it("reserves the database while it deals with it", async () => {
    const { dir, file, old } = interrupted();
    buildRegion(path.join(dir, "b.sqlite"), OLD);
    const { readFile } = fs.promises;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let reading = false;
    fs.promises.readFile = (async (...args: Parameters<typeof readFile>) => {
      if (String(args[0]).endsWith(".previous.state")) {
        reading = true;
        await held;
      }
      return readFile(...args);
    }) as typeof readFile;
    const p = plugin();
    try {
      p.instance.start(config(dir));
      await until(() => reading);
      const body = { filename: "a.sqlite" };
      assert.equal((await p.post("/databases/delete", body)).status, 409);
      assert.equal((await p.post("/databases/download", manual())).status, 409);
    } finally {
      release();
      fs.promises.readFile = readFile;
    }
    await p.ready();
    assert.deepStrictEqual(fs.readFileSync(file), old);
    const res = await p.post("/databases/delete", { filename: "a.sqlite" });
    assert.equal(res.status, 200, "released again");
    assert.deepStrictEqual(listing(dir), ["b.sqlite"]);
  });

  it("is not held up by a download into the directory of before", async () => {
    const before = installed();
    const { dir, file, old } = interrupted();
    offer();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    onDownload = () => held;
    const p = await started(before);
    const answer = p.post("/databases/download", manual());
    await until(() => downloads === 1);
    try {
      await p.instance.stop();
      p.instance.start(config(dir));
      await p.ready();
      assert.deepStrictEqual(fs.readFileSync(file), old);
      assert.deepStrictEqual(listing(dir), ["a.sqlite"]);
    } finally {
      release();
    }
    assert.ok((await answer).body.notLoaded);
  });

  it("removes a state file on its own", async () => {
    const dir = installed();
    noted(path.join(dir, "a.sqlite"), "1".repeat(64));
    await started(dir);
    assert.deepStrictEqual(listing(dir), ["a.sqlite"]);
  });

  it("says so where the old file cannot be put back, and does at the next start", async () => {
    const dir = installed();
    const file = path.join(dir, "a.sqlite");
    const old = fs.readFileSync(file);
    offer({ failsToLoad: true });
    const p = await started(dir, { databaseUpdates: "auto" });
    const { rename } = fs.promises;
    fs.promises.rename = async (from, to) => {
      if (String(from).endsWith(".previous")) throw new Error("EPERM");
      return rename(from, to);
    };
    try {
      await p.post("/databases/updates/check");
      await until(
        () => !!handler.updates.status().automatic.results["a.sqlite"],
      );
    } finally {
      fs.promises.rename = rename;
    }
    const { error } = handler.updates.status().automatic.results["a.sqlite"]!;
    assert.match(error!, /could not be put back: the new file is still in/);
    assert.deepStrictEqual(fs.readFileSync(file), download);

    await p.instance.stop();
    p.instance.start(config(dir));
    await p.ready();
    assert.deepStrictEqual(fs.readFileSync(file), old);
    assert.deepStrictEqual(listing(dir), ["a.sqlite"]);
  });

  for (const how of ["does not load", "cannot be put in place"]) {
    it(`keeps the old file of a leftover when the next update ${how}`, async () => {
      const dir = installed();
      const file = path.join(dir, "a.sqlite");
      const old = fs.readFileSync(file);
      const p = await started(dir, { databaseUpdates: "auto" });
      leftovers.unconfirmed(file, region(NEW));
      download = region(NEWER, { failsToLoad: how === "does not load" });
      offered = NEWER;
      const { rename } = fs.promises;
      if (how !== "does not load") {
        fs.promises.rename = async (from, to) => {
          if (String(from).endsWith(".tmp")) throw new Error("EIO");
          return rename(from, to);
        };
      }
      try {
        await p.post("/databases/updates/check");
        await until(
          () => !!handler.updates.status().automatic.results["a.sqlite"],
        );
      } finally {
        fs.promises.rename = rename;
      }
      const kept = how === "does not load" ? file : file + ".previous";
      assert.deepStrictEqual(fs.readFileSync(kept), old);
    });
  }
});
