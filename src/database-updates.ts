/**
 * Tells the user when the catalog has a newer version of an installed routing
 * database. Nothing is downloaded here.
 */

import type { Catalog, CatalogRegion } from "./catalog.js";

export type DatabaseUpdatesMode = "off" | "notify";

/** An unknown saved value reads as the default. */
export function databaseUpdatesMode(value: unknown): DatabaseUpdatesMode {
  return value === "off" ? "off" : "notify";
}

export const NOTIFICATION_PATH =
  "notifications.plugins.signalk-routeiq.databaseUpdate";

export interface UpdateCheckTimings {
  /** Start to first check. */
  firstDelayMs: number;
  /** Between successful checks. */
  intervalMs: number;
  /** After a failed check. */
  retryMs: number;
}

export const UPDATE_CHECK_TIMINGS: UpdateCheckTimings = {
  firstDelayMs: 60 * 1000,
  intervalMs: 24 * 60 * 60 * 1000,
  retryMs: 60 * 60 * 1000,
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
  updates: DatabaseUpdate[];
}

function time(date: unknown): number {
  return typeof date === "string" ? Date.parse(date) : NaN;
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

/** The installed databases the catalog has a newer version of. */
export function computeUpdates(
  installed: InstalledDatabase[],
  catalog: Catalog,
): DatabaseUpdate[] {
  const regions = new Map<string, CatalogRegion>();
  for (const region of Array.isArray(catalog.regions) ? catalog.regions : []) {
    if (!region || !text(region.downloadUrl)) continue;
    const name = downloadName(region)?.replace(/\.gz$/, "");
    if (!name) continue;
    const other = regions.get(name);
    if (!other || time(region.last_update) > time(other.last_update)) {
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
  private alertRaised = false;
  private notified = new Set<string>();

  constructor(private readonly deps: UpdateCheckerDeps) {}

  /** (Re)start the schedule; with mode "off" nothing is scheduled. */
  start(): void {
    this.clearTimer();
    this.generation++;
    this.running = true;
    this.stopped = false;
    if (this.catalog && this.catalog.url !== this.deps.catalogUrl()) {
      this.catalog = null;
      this.updates = [];
      this.lastCheck = null;
      this.lastError = null;
    }
    if (this.deps.mode() === "off") {
      this.notify();
      return;
    }
    this.schedule(this.timings.firstDelayMs);
  }

  stop(): void {
    this.clearTimer();
    this.generation++;
    this.running = false;
    this.stopped = true;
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
      updates: this.updates,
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

  /** Recompute from the last catalog, after the installed files changed. */
  refresh(): Promise<void> {
    const generation = this.generation;
    const run = this.applying.then(async () => {
      if (!this.catalog || this.stopped) return;
      try {
        const installed = await this.deps.installed();
        if (generation !== this.generation) return;
        this.updates = computeUpdates(installed, this.catalog.value);
        this.notify();
      } catch (error) {
        console.warn(
          `[routeiq] Could not compare installed databases with the catalog: ${error instanceof Error ? error.message : error}`,
        );
      }
    });
    this.applying = run;
    return run;
  }

  private async runCheck(generation: number): Promise<void> {
    this.clearTimer();
    let failure: string | null = null;
    try {
      const url = this.deps.catalogUrl();
      if (!url) throw new Error("No catalog URL configured");
      const value = await this.deps.fetchCatalog(url);
      if (generation !== this.generation) return;
      if (!value || !Array.isArray(value.regions)) {
        throw new Error("The catalog lists no regions");
      }
      this.catalog = { url, value };
      await this.refresh();
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (generation !== this.generation) return;
    this.lastCheck = new Date().toISOString();
    this.lastError = failure;
    if (failure === null) {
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
    if (this.running && this.deps.mode() !== "off") {
      this.schedule(
        failure === null ? this.timings.intervalMs : this.timings.retryMs,
      );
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

  /** Raise the notification for a version not announced before; set it back
   *  to normal once nothing is outstanding. */
  private notify(): void {
    if (!this.deps.sendDelta) return;
    const wanted = this.deps.mode() === "off" ? [] : this.updates;
    const keys = wanted.map((u) => `${u.filename}|${u.availableDate}`);
    let value: { state: string; method: string[]; message: string };
    if (wanted.length === 0) {
      if (!this.alertRaised) return;
      value = {
        state: "normal",
        method: [],
        message: "Routing databases: no update outstanding",
      };
    } else {
      if (this.alertRaised && keys.every((k) => this.notified.has(k))) return;
      value = {
        state: "alert",
        method: [],
        message: `Newer routing data is available for ${wanted.map((u) => u.name).join(", ")}. Open RouteIQ to update.`,
      };
    }
    try {
      this.deps.sendDelta({
        updates: [{ values: [{ path: NOTIFICATION_PATH, value }] }],
      });
    } catch (error) {
      console.warn(
        `[routeiq] Could not send the update notification: ${error}`,
      );
      return;
    }
    this.alertRaised = wanted.length > 0;
    for (const k of keys) this.notified.add(k);
  }
}
