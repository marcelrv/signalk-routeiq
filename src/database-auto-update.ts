/**
 * Installs listed database updates in the background, one at a time, when the
 * setting is "auto". DatabaseUpdateChecker owns it and says when to run.
 */

import type { DatabaseUpdate } from "./database-updates.js";
import {
  DatabaseInstallError,
  type InstallOptions,
  type InstallResult,
  type RecoveredDatabase,
} from "./database-installer.js";

export type AutoPhase = "downloading" | "waiting-for-routes" | "installing";

/** Why an update is not installed automatically. */
export type AutoBlocked =
  | "setting"
  | "disabled"
  | "no-checksum"
  | "recovered"
  | "failed"
  | "already-installed";

export interface AutoResult {
  time: string;
  /** The catalog date that was installed, or was to be. */
  date: string | null;
  ok: boolean;
  error?: string;
}

export interface AutoStatus {
  /** A background run is under way. */
  running: boolean;
  current: { filename: string; phase: AutoPhase } | null;
  /** By database filename; since the plugin started. */
  results: Record<string, AutoResult>;
}

/** What the plugin provides. */
export interface AutoInstallDeps {
  install: (
    update: DatabaseUpdate,
    options: InstallOptions,
  ) => Promise<InstallResult>;
  /** Resolves, with the release, once no route calculation is running. */
  waitForRoutes: (
    signal: AbortSignal,
    maxWaitMs: number,
  ) => Promise<() => void>;
  busy: (filename: string) => boolean;
}

/** What the checker provides. */
export interface AutoUpdaterHost {
  deps: AutoInstallDeps | undefined;
  /** The setting is "auto" and the plugin runs. */
  active: () => boolean;
  /** The list, compared again with the installed files. */
  freshList: () => Promise<DatabaseUpdate[]>;
  timings: () => {
    retryMs: number;
    intervalMs: number;
    routeWaitMs: number;
  };
  /** Fetch the catalog again, which runs this when it succeeds. */
  recheck: () => void;
  installed: (update: DatabaseUpdate) => void;
  /** What needs the user may have changed. */
  changed: () => void;
}

const key = (u: DatabaseUpdate) => `${u.filename}|${u.availableDate}`;

/** A file the installer refused, or that would not load, stays refused. */
const PERMANENT = new Set([
  "UNREADABLE",
  "LOAD_FAILED",
  "INVALID_REQUEST",
  "UNTRUSTED_URL",
]);

interface Failure {
  permanent: boolean;
  /** To be tried again at the next run. */
  due: boolean;
  /** Failures in a row; the delay grows with it. */
  count: number;
  /** After a checksum mismatch: what was fetched, and how often. */
  mismatch: { sha256: string | null; url: string; count: number } | null;
}

/** One plain retry after a mismatch; after that only another download will do. */
const givenUp = (f: Failure) =>
  f.permanent || (f.mismatch !== null && f.mismatch.count > 1);

const sameDownload = (f: Failure, u: DatabaseUpdate) =>
  f.mismatch?.sha256 === u.sha256 && f.mismatch?.url === u.downloadUrl;

export class AutoUpdater {
  private session = new AbortController();
  /** Runs follow one another, also across a restart of the plugin. */
  private tail: Promise<void> = Promise.resolve();
  private queued = false;
  /** Initialization is under way; `wanted` is what was asked meanwhile. */
  private held = false;
  private wanted = false;
  private inRun: AbortSignal | null = null;
  private current: AutoStatus["current"] = null;
  private results: Record<string, AutoResult> = {};
  private readonly failures = new Map<string, Failure>();
  /** Installed, yet the file still reads older than the catalog says. */
  private readonly stale = new Set<string>();
  /** By filename: undone at start, so what was undone is not installed. */
  private readonly undone = new Map<string, RecoveredDatabase>();
  /** By what they wait for; a newer one replaces the one before. */
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly host: AutoUpdaterHost) {}

  /** Abort the run and forget everything; for start and stop. */
  reset(): void {
    this.session.abort();
    this.session = new AbortController();
    this.queued = false;
    this.held = false;
    this.wanted = false;
    this.current = null;
    this.results = {};
    this.failures.clear();
    this.stale.clear();
    this.undone.clear();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  status(): AutoStatus {
    return {
      // A run held back until initialization ends counts too.
      running: this.queued || this.wanted || this.inRun === this.session.signal,
      current: this.current,
      results: { ...this.results },
    };
  }

  blocked(update: DatabaseUpdate): AutoBlocked | null {
    if (!this.host.deps || !this.host.active()) return "setting";
    if (update.disabled) return "disabled";
    if (!/^[0-9a-f]{64}$/i.test(update.sha256 ?? "")) return "no-checksum";
    if (this.wasUndone(update)) return "recovered";
    if (this.stale.has(key(update))) return "already-installed";
    if (this.failures.has(key(update))) return "failed";
    return null;
  }

  /** Do not install again what had to be undone at start: it may be what
   *  brought the server down. */
  recovered(databases: RecoveredDatabase[]): void {
    for (const database of databases) {
      this.undone.set(database.filename, database);
    }
  }

  private wasUndone(update: DatabaseUpdate): boolean {
    const undone = this.undone.get(update.filename);
    if (!undone) return false;
    // Where it is not known what was undone, nothing is taken to differ.
    if (undone.sha256 === null) return true;
    return (
      undone.date === update.availableDate && undone.sha256 === update.sha256
    );
  }

  /** Start no run until `release()`. */
  hold(): void {
    this.held = true;
  }

  release(): void {
    this.held = false;
    if (this.wanted) this.kick();
    this.wanted = false;
  }

  /** Let the next run try again what failed, unless it was given up. */
  retryNow(): void {
    for (const failure of this.failures.values()) {
      if (!givenUp(failure)) failure.due = true;
    }
  }

  /** Install what can be installed, after the run now under way. */
  kick(): void {
    if (!this.host.deps || !this.host.active()) return;
    if (this.held) {
      this.wanted = true;
      return;
    }
    if (this.queued) return;
    this.queued = true;
    const signal = this.session.signal;
    this.tail = this.tail
      .then(() => this.run(signal))
      .catch((error) => {
        console.warn(`[routeiq] Automatic database update: ${error}`);
      });
  }

  private eligible(update: DatabaseUpdate): boolean {
    const reason = this.blocked(update);
    if (reason === null) return true;
    const failure = this.failures.get(key(update));
    if (reason !== "failed" || !failure || failure.permanent) return false;
    // The catalog now offers something else than what did not match.
    if (failure.mismatch && !sameDownload(failure, update)) return true;
    return failure.due && !givenUp(failure);
  }

  private async run(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    this.queued = false;
    this.inRun = signal;
    const tried = new Set<string>();
    try {
      while (!signal.aborted && this.host.active()) {
        let list: DatabaseUpdate[];
        try {
          list = await this.host.freshList();
        } catch (error) {
          // An old list may name what is since disabled or deleted.
          if (!signal.aborted) {
            console.warn(
              `[routeiq] Automatic database updates stopped, the installed databases could not be compared: ${describe(error)}`,
            );
            this.later("list");
          }
          return;
        }
        if (signal.aborted) return;
        const next = list.find((u) => !tried.has(key(u)) && this.eligible(u));
        if (!next) return;
        tried.add(key(next));
        if (this.host.deps!.busy(next.filename)) {
          this.later(`busy:${next.filename}`);
        } else await this.install(next, signal);
      }
    } finally {
      if (this.inRun === signal) this.inRun = null;
    }
  }

  private async install(
    update: DatabaseUpdate,
    signal: AbortSignal,
  ): Promise<void> {
    const deps = this.host.deps!;
    const phase = (p: AutoPhase) => {
      if (!signal.aborted) {
        this.current = { filename: update.filename, phase: p };
      }
    };
    phase("downloading");
    try {
      await deps.install(update, {
        signal,
        background: true,
        offeredDate: update.availableDate,
        beforeReplace: async (installSignal) => {
          phase("waiting-for-routes");
          const release = await deps.waitForRoutes(
            installSignal ?? signal,
            this.host.timings().routeWaitMs,
          );
          phase("installing");
          return release;
        },
      });
      // After a stop or restart nothing is reported.
      if (signal.aborted) return;
      this.failures.delete(key(update));
      this.cancel(update.filename);
      this.results[update.filename] = result(update, null);
      // A comparison that fails here only leaves this check out.
      const list = await this.host.freshList().catch(() => []);
      if (signal.aborted) return;
      if (list.some((u) => key(u) === key(update))) {
        this.stale.add(key(update));
      }
      this.current = null;
      this.host.installed(update);
      this.host.changed();
    } catch (error) {
      if (signal.aborted) return;
      this.current = null;
      this.failed(update, error);
    }
  }

  private failed(update: DatabaseUpdate, error: unknown): void {
    const code = error instanceof DatabaseInstallError ? error.code : undefined;
    // Taken by another download or switch: not a failure, look again later.
    if (code === "BUSY") return this.later(`busy:${update.filename}`);
    // Disabled or deleted meanwhile: the next list says so.
    if (code === "NOT_ENABLED") return;
    const message = describe(error);
    const before = this.failures.get(key(update));
    // Of this very download; a failure of another kind in between keeps it.
    const mismatched =
      before && sameDownload(before, update) ? before.mismatch : null;
    const failure: Failure = {
      permanent: PERMANENT.has(code ?? ""),
      due: false,
      count: (before?.count ?? 0) + 1,
      mismatch:
        code === "CHECKSUM_MISMATCH"
          ? {
              sha256: update.sha256,
              url: update.downloadUrl,
              count: (mismatched?.count ?? 0) + 1,
            }
          : mismatched,
    };
    this.failures.set(key(update), failure);
    this.results[update.filename] = result(update, message);
    console.warn(
      `[routeiq] Automatic update of ${update.filename} failed: ${message}`,
    );
    // The retry of an earlier failure no longer applies.
    this.cancel(update.filename);
    if (!givenUp(failure)) {
      this.later(update.filename, failure.count, () => (failure.due = true));
    }
    this.host.changed();
  }

  /** Fetch the catalog again after the retry delay, doubled for each failure in
   *  a row up to the check interval. */
  private later(what: string, failures = 1, before?: () => void): void {
    const { retryMs, intervalMs } = this.host.timings();
    const delay = Math.min(
      retryMs * 2 ** (failures - 1),
      Math.max(retryMs, intervalMs),
    );
    this.cancel(what);
    const timer = setTimeout(() => {
      this.timers.delete(what);
      before?.();
      this.host.recheck();
    }, delay);
    timer.unref?.();
    this.timers.set(what, timer);
  }

  private cancel(what: string): void {
    clearTimeout(this.timers.get(what));
    this.timers.delete(what);
  }
}

function result(update: DatabaseUpdate, error: string | null): AutoResult {
  return {
    time: new Date().toISOString(),
    date: update.availableDate,
    ok: error === null,
    ...(error === null ? {} : { error }),
  };
}

/** One line, with the reason `fetch` hides in `cause`. */
function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? `: ${error.cause.message}` : "";
  return `${error.message}${cause}`.replace(/\s+/g, " ");
}
