/**
 * Installs listed database updates in the background, one at a time, when the
 * setting is "auto". DatabaseUpdateChecker owns it and says when to run.
 */

import type { DatabaseUpdate } from "./database-updates.js";
import {
  DatabaseInstallError,
  type InstallOptions,
  type InstallResult,
} from "./database-installer.js";

export type AutoPhase = "downloading" | "waiting-for-routes" | "installing";

/** Why an update is not installed automatically. */
export type AutoBlocked =
  | "setting"
  | "disabled"
  | "no-checksum"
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
  timings: () => { retryMs: number; routeWaitMs: number };
  installed: (update: DatabaseUpdate) => void;
  /** What needs the user may have changed. */
  changed: () => void;
}

const key = (u: DatabaseUpdate) => `${u.filename}|${u.availableDate}`;

/** A file the installer refused stays refused. */
const PERMANENT = new Set(["UNREADABLE", "INVALID_REQUEST", "UNTRUSTED_URL"]);

interface Failure {
  permanent: boolean;
  /** The retry time has passed. */
  due: boolean;
}

export class AutoUpdater {
  private session = new AbortController();
  /** Runs follow one another, also across a restart of the plugin. */
  private tail: Promise<void> = Promise.resolve();
  private queued = false;
  private inRun: AbortSignal | null = null;
  private current: AutoStatus["current"] = null;
  private results: Record<string, AutoResult> = {};
  private readonly failures = new Map<string, Failure>();
  /** Installed, yet the file still reads older than the catalog says. */
  private readonly stale = new Set<string>();
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(private readonly host: AutoUpdaterHost) {}

  /** Abort the run and forget everything; for start and stop. */
  reset(): void {
    this.session.abort();
    this.session = new AbortController();
    this.queued = false;
    this.current = null;
    this.results = {};
    this.failures.clear();
    this.stale.clear();
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  status(): AutoStatus {
    return {
      running: this.queued || this.inRun === this.session.signal,
      current: this.current,
      results: { ...this.results },
    };
  }

  blocked(update: DatabaseUpdate): AutoBlocked | null {
    if (!this.host.deps || !this.host.active()) return "setting";
    if (update.disabled) return "disabled";
    if (!/^[0-9a-f]{64}$/i.test(update.sha256 ?? "")) return "no-checksum";
    if (this.stale.has(key(update))) return "already-installed";
    if (this.failures.has(key(update))) return "failed";
    return null;
  }

  /** Install what can be installed, after the run now under way. */
  kick(): void {
    if (!this.host.deps || !this.host.active() || this.queued) return;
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
    return reason === "failed" && !!failure?.due && !failure.permanent;
  }

  private async run(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    this.queued = false;
    this.inRun = signal;
    const tried = new Set<string>();
    try {
      while (!signal.aborted && this.host.active()) {
        const list = await this.host.freshList();
        if (signal.aborted) return;
        const next = list.find((u) => !tried.has(key(u)) && this.eligible(u));
        if (!next) return;
        tried.add(key(next));
        if (this.host.deps!.busy(next.filename)) this.later(() => {});
        else await this.install(next, signal);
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
        beforeReplace: async () => {
          phase("waiting-for-routes");
          const release = await deps.waitForRoutes(
            signal,
            this.host.timings().routeWaitMs,
          );
          phase("installing");
          return release;
        },
      });
      // After a stop or restart nothing is reported.
      if (signal.aborted) return;
      this.failures.delete(key(update));
      this.results[update.filename] = result(update, null);
      const list = await this.host.freshList();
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
    if (code === "BUSY") return this.later(() => {});
    const message = describe(error);
    const failure = { permanent: PERMANENT.has(code ?? ""), due: false };
    this.failures.set(key(update), failure);
    this.results[update.filename] = result(update, message);
    console.warn(
      `[routeiq] Automatic update of ${update.filename} failed: ${message}`,
    );
    if (!failure.permanent) this.later(() => (failure.due = true));
    this.host.changed();
  }

  /** Run again after the retry delay. */
  private later(before: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      before();
      this.kick();
    }, this.host.timings().retryMs);
    timer.unref?.();
    this.timers.add(timer);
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
