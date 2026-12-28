/**
 * Tells the user when the catalog has a newer version of an installed routing
 * database and, in "auto", has it installed (database-auto-update.ts).
 */

import {
  isTrustedDownloadUrl,
  type Catalog,
  type CatalogRegion,
} from "./catalog.js";
import {
  AutoUpdater,
  type AutoBlocked,
  type AutoInstallDeps,
  type AutoStatus,
} from "./database-auto-update.js";
import type { RecoveredDatabase } from "./database-installer.js";

export type DatabaseUpdatesMode = "off" | "notify" | "auto";

/** An unknown saved value reads as the default. */
export function databaseUpdatesMode(value: unknown): DatabaseUpdatesMode {
  return value === "off" || value === "auto" ? value : "notify";
}

export const NOTIFICATION_PATH =
  "notifications.plugins.signalk-routeiq.databaseUpdate";

/** Says what was installed automatically; apart from the alert above, which
 *  may stay up for another database. */
export const INSTALLED_NOTIFICATION_PATH =
  "notifications.plugins.signalk-routeiq.databaseUpdated";

export interface UpdateCheckTimings {
  /** Start to first check. */
  firstDelayMs: number;
  /** Between successful checks. */
  intervalMs: number;
  /** After a failed check. */
  retryMs: number;
  /** How long an automatic install waits for route calculations to end. */
  routeWaitMs: number;
}

export const UPDATE_CHECK_TIMINGS: UpdateCheckTimings = {
  firstDelayMs: 60 * 1000,
  intervalMs: 24 * 60 * 60 * 1000,
  retryMs: 60 * 60 * 1000,
  routeWaitMs: 60 * 60 * 1000,
};

export interface InstalledDatabase {
  filename: string;
  name: string | null;
  lastUpdateDate: string | null;
  /** This version cannot read the file. */
  unsupported: boolean;
  disabled: boolean;
}

export interface DatabaseUpdate {
  filename: string;
  name: string;
  installedDate: string | null;
  availableDate: string | null;
  sizeBytes: number | null;
  downloadUrl: string;
  downloadFilename: string;
  sha256: string | null;
  disabled: boolean;
}

export interface DatabaseUpdateStatus {
  mode: DatabaseUpdatesMode;
  lastCheck: string | null;
  lastError: string | null;
  updates: Array<
    DatabaseUpdate & {
      autoInstall: boolean;
      autoBlocked: AutoBlocked | null;
    }
  >;
  automatic: AutoStatus;
}

function time(date: unknown): number {
  return typeof date === "string" ? Date.parse(date) : NaN;
}

/** " to 2026-12-09" for a message; nothing when the date is unknown. */
function toDay(date: string | null): string {
  const day = /^\d{4}-\d{2}-\d{2}/.exec(date ?? "");
  return day ? ` to ${day[0]}` : "";
}

const text = (v: unknown): string | null =>
  typeof v === "string" && v ? v : null;

/** The file name a region is downloaded as; installed it loses any `.gz`. */
function downloadName(region: CatalogRegion): string | null {
  return (
    text(region.filename) ??
    (text(region.file) ? region.file!.split("/").pop()! : null)
  );
}

/** For picking between two entries: an invalid date is the oldest. */
function age(region: CatalogRegion): number {
  const t = time(region.last_update);
  return Number.isNaN(t) ? -Infinity : t;
}

/** The installed databases the catalog has a newer version of. Only downloads
 *  the installer would accept are offered. */
export function computeUpdates(
  installed: InstalledDatabase[],
  catalog: Catalog,
  catalogUrl: string,
): DatabaseUpdate[] {
  const regions = new Map<string, CatalogRegion>();
  for (const region of Array.isArray(catalog.regions) ? catalog.regions : []) {
    const url = region && text(region.downloadUrl);
    if (!url || !isTrustedDownloadUrl(url, catalogUrl)) continue;
    const name = downloadName(region)?.replace(/\.gz$/, "");
    if (!name) continue;
    const other = regions.get(name);
    if (!other || age(region) > age(other)) {
      regions.set(name, region);
    }
  }

  const updates: DatabaseUpdate[] = [];
  for (const db of installed) {
    const region = regions.get(db.filename);
    if (!region) continue;
    const installedTime = time(db.lastUpdateDate);
    // Comparisons with NaN are false: a missing or invalid date is not newer.
    const newer = time(region.last_update) > installedTime;
    if (!newer && !(db.unsupported && Number.isNaN(installedTime))) continue;
    updates.push({
      filename: db.filename,
      name: text(region.name) ?? db.name ?? db.filename,
      installedDate: db.lastUpdateDate,
      availableDate: text(region.last_update),
      sizeBytes:
        typeof region.size_bytes === "number" ? region.size_bytes : null,
      downloadUrl: region.downloadUrl!,
      downloadFilename: downloadName(region)!,
      sha256: text(region.sha256),
      disabled: db.disabled,
    });
  }
  return updates;
}

export interface UpdateCheckerDeps {
  mode: () => DatabaseUpdatesMode;
  catalogUrl: () => string | undefined;
  fetchCatalog: (url: string) => Promise<Catalog>;
  installed: () => Promise<InstalledDatabase[]>;
  /** Send a Signal K delta; absent on servers without `handleMessage`. */
  sendDelta?: (delta: unknown) => void;
  debug?: (message: string) => void;
  /** Needed to install in "auto". */
  auto?: AutoInstallDeps;
}

export class DatabaseUpdateChecker {
  /** Writable so tests need not wait a day. */
  timings: UpdateCheckTimings = { ...UPDATE_CHECK_TIMINGS };
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  /** Bumped by start() and stop(): work from before is discarded. */
  private generation = 0;
  private inFlight: { generation: number; done: Promise<void> } | null = null;
  private applying: Promise<void> = Promise.resolve();
  private catalog: { url: string; value: Catalog } | null = null;
  private lastCheck: string | null = null;
  private lastError: string | null = null;
  private updates: DatabaseUpdate[] = [];
  private failureLogged = false;
  /** Catalog fetches, numbered as they start; the answers may arrive in any
   *  order, and an older one never replaces a newer one. */
  private fetches = 0;
  /** The fetch the catalog held is from, and the one lastCheck is about. */
  private catalogFetch = 0;
  private statusFetch = 0;
  /** What the notification last said; null while no alert is up. */
  private announced: string | null = null;
  private readonly auto: AutoUpdater;

  constructor(private readonly deps: UpdateCheckerDeps) {
    this.auto = new AutoUpdater({
      deps: deps.auto,
      active: () => this.running && deps.mode() === "auto",
      freshList: async () => {
        await this.compare();
        return this.updates;
      },
      recheck: () => void this.check(),
      timings: () => this.timings,
      installed: (update) =>
        this.send(INSTALLED_NOTIFICATION_PATH, {
          state: "normal",
          method: [],
          message: `Routing data updated: ${update.name}${toDay(update.availableDate)}.`,
        }),
      changed: () => this.notify(),
    });
  }

  /**
   * (Re)start the schedule; with mode "off" nothing is scheduled. The list is
   * dropped, as the data directory may have changed: call `refresh()` once the
   * databases are loaded.
   */
  start(): void {
    this.clearTimer();
    this.generation++;
    this.auto.reset();
    this.running = true;
    this.stopped = false;
    this.updates = [];
    const off = this.deps.mode() === "off";
    const otherCatalog =
      this.catalog !== null && this.catalog.url !== this.deps.catalogUrl();
    // Off also forgets the catalog, so nothing fills the list by itself.
    if (off || otherCatalog) {
      this.catalog = null;
      this.lastCheck = null;
      this.lastError = null;
      this.notify();
    }
    if (!off) this.schedule(this.timings.firstDelayMs);
  }

  stop(): void {
    this.clearTimer();
    this.generation++;
    this.running = false;
    this.stopped = true;
    this.auto.reset();
  }

  /** Whether a check is scheduled. */
  get scheduled(): boolean {
    return this.timer !== null;
  }

  status(): DatabaseUpdateStatus {
    return {
      mode: this.deps.mode(),
      lastCheck: this.lastCheck,
      lastError: this.lastError,
      updates: this.updates.map((u) => {
        const autoBlocked = this.auto.blocked(u);
        return { ...u, autoInstall: autoBlocked === null, autoBlocked };
      }),
      automatic: this.auto.status(),
    };
  }

  /** Fetch the catalog now. Calls made while a check runs share it. */
  check(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const generation = this.generation;
    if (this.inFlight?.generation === generation) return this.inFlight.done;
    const done = this.runCheck(generation).finally(() => {
      if (this.inFlight?.done === done) this.inFlight = null;
    });
    this.inFlight = { generation, done };
    return done;
  }

  /** A check the user asked for: what failed before is tried again too. */
  checkNow(): Promise<void> {
    this.auto.retryNow();
    return this.check();
  }

  /** Updates that were undone at start; see `AutoUpdater.recovered`. */
  recovered(databases: RecoveredDatabase[]): void {
    this.auto.recovered(databases);
  }

  /** No automatic install until `ready()`: the plugin is initializing. */
  hold(): void {
    this.auto.hold();
  }

  ready(): void {
    this.auto.release();
  }

  /** The user changed the installed files or switched one on or off. */
  changedByUser(): Promise<void> {
    return this.refresh().then(() => this.auto.kick());
  }

  /** Number a fetch before it starts, to hand to `adopt()`. */
  beginFetch(): number {
    return ++this.fetches;
  }

  /** Take a catalog that was just fetched for another purpose. */
  adopt(url: string, value: Catalog, fetch = this.beginFetch()): Promise<void> {
    // A slow answer may be from a URL that is no longer configured.
    if (
      this.stopped ||
      url !== this.deps.catalogUrl() ||
      !Array.isArray(value?.regions)
    ) {
      return Promise.resolve();
    }
    if (!this.takeCatalog(url, value, fetch)) return this.applying;
    const generation = this.generation;
    const checked = (failure: string | null) => {
      if (generation !== this.generation || fetch < this.statusFetch) {
        return false;
      }
      this.statusFetch = fetch;
      this.lastCheck = new Date().toISOString();
      this.lastError = failure;
      return true;
    };
    return this.compare().then(
      () => {
        if (checked(null)) this.auto.kick();
      },
      (error) => {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(
          `[routeiq] Could not compare installed databases with the catalog: ${message}`,
        );
        checked(message);
      },
    );
  }

  /** Keep this catalog, unless one from a later fetch is already held. */
  private takeCatalog(url: string, value: Catalog, fetch: number): boolean {
    if (fetch < this.catalogFetch) return false;
    this.catalogFetch = fetch;
    this.catalog = { url, value };
    return true;
  }

  /** Recompute from the last catalog, after the installed files changed. A
   *  failure keeps the list as it was. */
  refresh(): Promise<void> {
    return this.compare().catch((error) => {
      console.warn(
        `[routeiq] Could not compare installed databases with the catalog: ${error instanceof Error ? error.message : error}`,
      );
    });
  }

  /** One comparison at a time, in the order asked for. */
  private compare(): Promise<void> {
    const generation = this.generation;
    const run = this.applying.then(async () => {
      if (!this.catalog || this.stopped) return;
      const installed = await this.deps.installed();
      if (generation !== this.generation || !this.catalog) return;
      this.updates = computeUpdates(
        installed,
        this.catalog.value,
        this.catalog.url,
      );
      this.notify();
    });
    this.applying = run.catch(() => undefined);
    return run;
  }

  private async runCheck(generation: number): Promise<void> {
    this.clearTimer();
    const fetch = this.beginFetch();
    let failure: string | null = null;
    try {
      const url = this.deps.catalogUrl();
      if (!url) throw new Error("No catalog URL configured");
      const value = await this.deps.fetchCatalog(url);
      if (generation !== this.generation) return;
      if (!value || !Array.isArray(value.regions)) {
        throw new Error("The catalog lists no regions");
      }
      if (this.takeCatalog(url, value, fetch)) await this.compare();
      else await this.applying;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (generation !== this.generation) return;
    if (fetch >= this.statusFetch) {
      this.statusFetch = fetch;
      this.record(failure);
    }
    if (this.running && this.deps.mode() !== "off") {
      this.schedule(
        this.lastError === null
          ? this.timings.intervalMs
          : this.timings.retryMs,
      );
    }
  }

  /** Note how a check of its own went. */
  private record(failure: string | null): void {
    this.lastCheck = new Date().toISOString();
    this.lastError = failure;
    if (failure === null) {
      this.auto.kick();
      this.failureLogged = false;
    } else if (!this.failureLogged) {
      // Offline is normal on a boat: say it once, not on every retry.
      this.failureLogged = true;
      console.log(
        `[routeiq] Could not check for routing database updates (${failure}); will try again`,
      );
    } else {
      this.deps.debug?.(`[routeiq] Database update check failed: ${failure}`);
    }
  }

  private schedule(delayMs: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.check();
    }, delayMs);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Keep the notification in step with what needs the user: up while there
   *  is such an update, its text current, back to normal once there is none.
   *  It is sent only when that changes. */
  private notify(): void {
    const wanted =
      this.deps.mode() === "off"
        ? []
        : this.updates.filter((u) => this.auto.blocked(u) !== null);
    const signature = wanted.length
      ? wanted
          .map((u) => `${u.filename}|${u.availableDate}`)
          .sort()
          .join(",")
      : null;
    if (signature === this.announced) return;
    const sent = this.send(NOTIFICATION_PATH, {
      state: signature ? "alert" : "normal",
      method: [],
      message: signature
        ? `Newer routing data is available for ${wanted.map((u) => u.name).join(", ")}. Open RouteIQ to update.`
        : "Routing databases: no update outstanding",
    });
    if (sent) this.announced = signature;
  }

  private send(path: string, value: unknown): boolean {
    if (!this.deps.sendDelta) return false;
    try {
      this.deps.sendDelta({ updates: [{ values: [{ path, value }] }] });
      return true;
    } catch (error) {
      console.warn(
        `[routeiq] Could not send the update notification: ${error}`,
      );
      return false;
    }
  }
}
