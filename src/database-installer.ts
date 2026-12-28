/**
 * Download a routing database and install it in the data directory. Callable
 * without an HTTP request; failures are `DatabaseInstallError`s carrying the
 * status and message the API answers with.
 */

import crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Readable, Transform, type TransformCallback } from "node:stream";
import type { RoutingDatabase } from "routeiq-core";
import {
  catalogBaseUrl,
  isTrustedDownloadUrl,
  trustedDownloadBases,
} from "./catalog.js";
import { DISABLED_SUFFIX } from "./data-dir.js";
import { peekDatabaseFiles } from "./database-files.js";

/** Give up on a download when no data has arrived for this long. There is no
 *  limit on the total time, so a slow link can finish. */
export const DOWNLOAD_STALL_TIMEOUT_MS = 60000;

export type InstallErrorCode =
  | "INVALID_REQUEST"
  | "UNTRUSTED_URL"
  | "BUSY"
  | "DOWNLOAD_FAILED"
  | "STALLED"
  | "CHECKSUM_MISMATCH"
  | "UNREADABLE"
  | "RELOAD_FAILED"
  | "LOAD_FAILED"
  | "NOT_ENABLED";

/** The replaced file of a background install, until the new one has loaded.
 *  Not a routing database name, so nothing scans it. */
export const PREVIOUS_SUFFIX = ".previous";

export class DatabaseInstallError extends Error {
  constructor(
    readonly code: InstallErrorCode,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "DatabaseInstallError";
  }
}

export interface InstallRequest {
  url?: unknown;
  filename?: unknown;
  sha256?: unknown;
  /** `true`: refuse when the database is disabled or no longer installed. */
  onlyIfEnabled?: unknown;
}

export interface InstallResult {
  filename: string;
  sizeBytes: number;
  removedPrevious: string[];
  /** Why the engine was not reloaded with the new file, when it was not. */
  notLoaded?: string;
}

/** Rebuild the engine on `dataDir`. Resolves with a reason when this reload was
 *  given up for a stop or restart; rejects when the files could not be
 *  loaded. */
export type ReloadHook = (
  dataDir: string,
  /** Also load this database now, and reject when it does not load. */
  verify?: string,
) => Promise<void | string>;

/** For a download nobody is waiting for. */
export interface InstallOptions {
  /** Gives the install up, unless the replacement has begun. */
  signal?: AbortSignal;
  /** The caller logs failures. */
  background?: boolean;
  /** Awaited between verification and replacement; the returned function is
   *  called once the new file is in place and reloaded, or has failed. */
  beforeReplace?: (signal?: AbortSignal) => Promise<() => void>;
  /** The catalog date of this download, noted in case it has to be undone. */
  offeredDate?: string | null;
}

export interface InstallHost {
  dataDir: string | undefined;
  catalogUrl: string | undefined;
  stallTimeoutMs: number;
  /** Databases another download, delete or switch is working on, by their full
   *  path: a download may outlive a change of the data directory. */
  busyFiles: Set<string>;
  /** Wait for any other change of the files to be made and loaded; the returned
   *  function ends the turn. Whatever then does not load is this one's doing. */
  takeTurn(): Promise<() => void>;
  /** The open database, if any. */
  database(): RoutingDatabase | null;
  /** Stop serving requests from the open database, before it is closed. */
  unpublish(): void;
  /** Rebuild the engine on the data directory. */
  reload: ReloadHook | null;
  /** Make a background install of this file give up, before one the user asked
   *  for claims it. */
  preempt?: (filename: string) => Promise<void>;
}

export function busyMessage(filename: string): string {
  return `${filename} is busy with another download, delete or switch — try again when it has finished`;
}

/**
 * Forwards every chunk unchanged while hashing it -- unlike a bare
 * crypto.createHash(), which is writable-only-then-drain: piping it
 * downstream yields just the final digest, not the bytes written to it.
 */
class HashingPassThrough extends Transform {
  private readonly hash = crypto.createHash("sha256");

  constructor(
    private readonly onChunk: () => void,
    private readonly onEnd: () => void,
  ) {
    super();
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    this.onChunk();
    this.hash.update(chunk);
    this.push(chunk);
    callback();
  }

  override _flush(callback: TransformCallback): void {
    this.onEnd();
    callback();
  }

  digestHex(): string {
    return this.hash.digest("hex");
  }
}

const invalid = (message: string): DatabaseInstallError =>
  new DatabaseInstallError("INVALID_REQUEST", 400, message);

interface Target {
  url: string;
  filename: string;
  sha256: string | undefined;
  dataDir: string;
  saveFilename: string;
  isGzip: boolean;
  destPath: string;
}

/** Check a request before anything is fetched or written. */
function validate(host: InstallHost, request: InstallRequest): Target {
  const { url, filename, sha256 } = request;
  if (!url || !filename) {
    throw invalid("Missing required fields: url, filename");
  }
  if (
    sha256 !== undefined &&
    (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(sha256))
  ) {
    // typeof check first: RegExp#test() coerces its argument via
    // ToString, and a single-element array stringifies to just that
    // element (no brackets/commas) -- ["<64 hex chars>"] would otherwise
    // pass the regex, then crash on sha256.toLowerCase() below (arrays
    // have no such method) only after the download already ran.
    throw invalid("sha256 must be a 64-character hex string");
  }

  if (
    request.onlyIfEnabled !== undefined &&
    typeof request.onlyIfEnabled !== "boolean"
  ) {
    throw invalid("onlyIfEnabled must be true or false");
  }

  const { dataDir, catalogUrl } = host;
  if (!dataDir) throw invalid("routingDataDir is not configured");

  // Only accept URLs under the catalog's own directory — the exact set
  // GET /databases/available advertises. An origin-only check is not
  // enough on a shared host: the default catalog lives on
  // raw.githubusercontent.com, whose origin every GitHub user's repo
  // shares, so any of them would have passed.
  if (!catalogUrl) {
    throw invalid("No catalog URL configured; cannot validate download origin");
  }
  if (!catalogBaseUrl(catalogUrl)) {
    throw invalid("Configured catalog URL is not a valid URL");
  }
  // Release assets of the catalog's own repository are equally trusted —
  // that is where the large routing databases actually live.
  if (!URL.canParse(url as string)) {
    throw new DatabaseInstallError(
      "UNTRUSTED_URL",
      400,
      "Invalid download URL",
    );
  }
  if (!isTrustedDownloadUrl(url as string, catalogUrl)) {
    throw new DatabaseInstallError(
      "UNTRUSTED_URL",
      400,
      `Download URL must be under the configured catalog path (${trustedDownloadBases(catalogUrl).join(" or ")})`,
    );
  }

  // Compute the on-disk filename (strip .gz for compressed downloads)
  // and validate it BEFORE touching the filesystem or the response body
  // — never open a write stream to an unvalidated path.
  const badName = invalid(
    "Invalid filename: must be a plain .sqlite filename with no path components",
  );
  if (typeof filename !== "string") throw badName;
  const isGzip = filename.endsWith(".sqlite.gz");
  const saveFilename = isGzip ? filename.slice(0, -3) : filename;
  // Reject filenames that could escape the data directory (path traversal)
  if (!/^[\w\-.]+\.sqlite$/.test(saveFilename) || saveFilename.includes("..")) {
    throw badName;
  }
  const destPath = path.resolve(dataDir, saveFilename);
  const resolvedDataDir = path.resolve(dataDir);
  if (
    !destPath.startsWith(resolvedDataDir + path.sep) &&
    destPath !== resolvedDataDir
  ) {
    throw invalid("Invalid filename: path escapes data directory");
  }
  return {
    url: url as string,
    filename,
    sha256: sha256 as string | undefined,
    dataDir,
    saveFilename,
    isGzip,
    destPath,
  };
}

/**
 * Throw when the downloaded file is not a routing database this version can
 * read, so it never takes the place of one.
 */
async function assertReadable(tmpPath: string, target: Target): Promise<void> {
  const [peeked] = await peekDatabaseFiles([tmpPath]);
  if (peeked && !peeked.formatError) return;
  const replaces =
    fs.existsSync(target.destPath) ||
    fs.existsSync(target.destPath + DISABLED_SUFFIX);
  const reason = peeked
    ? `this version cannot read it: ${peeked.formatError}`
    : "the download is not a routing database (the server may have sent an error page).";
  throw new DatabaseInstallError(
    "UNREADABLE",
    422,
    `${target.saveFilename} was not installed, ${reason}` +
      (replaces ? " The installed copy was kept." : ""),
  );
}

/** Written next to `.previous`: what was being installed, and whether it has
 *  since been confirmed. */
const STATE_SUFFIX = ".state";
const stateFile = (destPath: string) =>
  destPath + PREVIOUS_SUFFIX + STATE_SUFFIX;

interface InstallState {
  date?: string | null;
  sha256?: string | null;
  /** The new file loaded; `.previous` only still has to go. */
  confirmed?: boolean;
}

/** What a file system without fsync answers. */
const NO_FSYNC = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/** Make a file's contents reach the disk, where the file system can. */
async function syncFile(file: string): Promise<void> {
  const handle = await fs.promises.open(file, "r+");
  try {
    await handle.sync().catch((e) => {
      if (!NO_FSYNC.has(e?.code)) throw e;
    });
  } finally {
    await handle.close();
  }
}

/** Make renames in `dir` reach the disk. Windows cannot open a directory, and
 *  some file systems refuse; neither fails an install. */
async function syncDir(dir: string): Promise<void> {
  try {
    const handle = await fs.promises.open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    /* not supported here */
  }
}

async function writeState(
  destPath: string,
  state: InstallState,
): Promise<void> {
  await fs.promises.writeFile(stateFile(destPath), JSON.stringify(state));
  await syncFile(stateFile(destPath));
}

async function readState(destPath: string): Promise<InstallState> {
  try {
    const text = await fs.promises.readFile(stateFile(destPath), "utf8");
    return (JSON.parse(text) as InstallState | null) ?? {};
  } catch {
    return {};
  }
}

async function removeState(destPath: string): Promise<void> {
  await fs.promises.rm(stateFile(destPath), { force: true }).catch((e) => {
    console.warn(
      `[routeiq] Could not remove ${path.basename(stateFile(destPath))}: ${e}`,
    );
  });
}

/** Drop the old file once the new one is accepted. Never fails the install. */
async function discardPrevious(
  destPath: string,
  previous: string,
): Promise<void> {
  // Noted first: should the removal fail, the next start must not roll back.
  await writeState(destPath, { confirmed: true }).catch((e) => {
    console.warn(
      `[routeiq] Could not note that ${path.basename(destPath)} is complete: ${e}`,
    );
  });
  try {
    await fs.promises.rm(previous, { force: true });
  } catch (e) {
    console.warn(
      `[routeiq] Could not remove ${path.basename(previous)}, it goes at a later start: ${e}`,
    );
    return;
  }
  await removeState(destPath);
}

/**
 * Forget what an interrupted update of this database left behind: the user has
 * since replaced or deleted it. Returns whether there was an old file.
 */
export async function discardLeftover(destPath: string): Promise<boolean> {
  const previous = destPath + PREVIOUS_SUFFIX;
  if (fs.existsSync(previous)) {
    await discardPrevious(destPath, previous);
    return true;
  }
  await removeState(destPath);
  return false;
}

/** Put the old file back. `replaced`: the new one took its place. Returns
 *  whether it worked; if not, `.previous` stays for the next start. */
async function restorePrevious(
  destPath: string,
  previous: string,
  replaced: boolean,
): Promise<boolean> {
  try {
    // Renaming one name of a file onto another does nothing.
    if (!replaced && fs.existsSync(destPath)) await fs.promises.rm(previous);
    else await fs.promises.rename(previous, destPath);
    await syncDir(path.dirname(destPath));
    await removeState(destPath);
    return true;
  } catch (e) {
    console.error(
      `[routeiq] Could not restore ${path.basename(destPath)} from ${path.basename(previous)}: ${e}`,
    );
    return false;
  }
}

/** A database whose unconfirmed update was undone at start. */
export interface RecoveredDatabase {
  filename: string;
  /** The catalog date and checksum of what was undone, where known. */
  date: string | null;
  sha256: string | null;
}

async function isReadable(file: string): Promise<boolean> {
  const [peeked] = await peekDatabaseFiles([file]);
  return !!peeked && !peeked.formatError;
}

async function sameFile(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all(
    [a, b].map((f) => fs.promises.stat(f, { bigint: true })),
  );
  return x!.ino === y!.ino && x!.dev === y!.dev;
}

/**
 * Deal with what a crash or power cut during a background install left behind.
 * A `.previous` that is still there means the new file was never confirmed, so
 * the old one is put back, unless it cannot be read and the new one can. Each
 * database is reserved in `busy` while it is dealt with. Returns the databases
 * that were put back.
 */
export async function recoverPrevious(
  dataDir: string,
  busy: Set<string>,
): Promise<RecoveredDatabase[]> {
  const names = await fs.promises.readdir(dataDir).catch(() => []);
  const recovered: RecoveredDatabase[] = [];
  const leftovers = new Set<string>();
  for (const name of names) {
    const match = /^(.+\.sqlite)\.previous(\.state)?$/.exec(name);
    if (match) leftovers.add(match[1]!);
  }
  for (const filename of leftovers) {
    // An install, delete or switch under way owns its own. Checked and
    // reserved in one step, so none can start in between.
    const claim = path.resolve(dataDir, filename);
    if (busy.has(claim)) continue;
    busy.add(claim);
    try {
      const undone = await recoverOne(dataDir, filename);
      if (undone) recovered.push(undone);
    } catch (e) {
      console.warn(
        `[routeiq] Could not clean up after an update of ${filename}: ${e}`,
      );
    } finally {
      busy.delete(claim);
    }
  }
  return recovered;
}

async function recoverOne(
  dataDir: string,
  filename: string,
): Promise<RecoveredDatabase | null> {
  const destPath = path.join(dataDir, filename);
  const previous = destPath + PREVIOUS_SUFFIX;
  // A state file on its own, or a request got here first.
  if (!fs.existsSync(previous)) {
    await removeState(destPath);
    return null;
  }
  // A database switched off meanwhile stays switched off.
  const target =
    !fs.existsSync(destPath) && fs.existsSync(destPath + DISABLED_SUFFIX)
      ? destPath + DISABLED_SUFFIX
      : destPath;
  const state = await readState(destPath);
  const there = fs.existsSync(target);
  let undone: RecoveredDatabase | null = null;
  if (
    state.confirmed ||
    // Stopped between giving the old file its second name and replacing it.
    (there && (await sameFile(previous, target)))
  ) {
    await fs.promises.rm(previous);
  } else if (
    there &&
    !(await isReadable(previous)) &&
    (await isReadable(target))
  ) {
    console.warn(
      `[routeiq] ${path.basename(previous)} cannot be read, keeping ${filename}`,
    );
    await fs.promises.rm(previous);
  } else {
    await fs.promises.rename(previous, target);
    await syncDir(dataDir);
    console.warn(
      `[routeiq] Put ${filename} back as it was before an unfinished update`,
    );
    undone = {
      filename,
      date: state.date ?? null,
      sha256: state.sha256 ?? null,
    };
  }
  await removeState(destPath);
  return undone;
}

/** Download `request.url` and install it as a region database. */
export async function installDatabase(
  host: InstallHost,
  request: InstallRequest,
  options: InstallOptions = {},
): Promise<InstallResult> {
  const target = validate(host, request);
  if (!options.background) await host.preempt?.(target.saveFilename);
  if (host.busyFiles.has(target.destPath)) {
    throw new DatabaseInstallError(
      "BUSY",
      409,
      busyMessage(target.saveFilename),
    );
  }
  options.signal?.throwIfAborted();
  host.busyFiles.add(target.destPath);
  const stall = new AbortController();
  let stallTimer: NodeJS.Timeout | undefined;
  const disarm = () => clearTimeout(stallTimer);
  const arm = () => {
    disarm();
    stallTimer = setTimeout(() => stall.abort(), host.stallTimeoutMs);
  };
  const signal = options.signal
    ? AbortSignal.any([stall.signal, options.signal])
    : stall.signal;
  let release: (() => void) | undefined;
  let endTurn: (() => void) | undefined;
  const assertEnabled = () => {
    if (request.onlyIfEnabled === true && !fs.existsSync(target.destPath)) {
      throw new DatabaseInstallError(
        "NOT_ENABLED",
        409,
        `${target.saveFilename} is disabled or no longer installed, so it was not updated`,
      );
    }
  };
  const beforeReplace = async () => {
    release = await options.beforeReplace?.(options.signal);
    endTurn = await host.takeTurn();
    // The last moment to give up: nothing is awaited up to the first rename.
    options.signal?.throwIfAborted();
    assertEnabled();
  };
  try {
    assertEnabled();
    return await downloadAndInstall(host, target, {
      signal,
      arm,
      disarm,
      beforeReplace,
      background: options.background ?? false,
      offeredDate: options.offeredDate ?? null,
    });
  } catch (error) {
    if (stall.signal.aborted && !(error instanceof DatabaseInstallError)) {
      throw new DatabaseInstallError(
        "STALLED",
        500,
        `Download failed: no data received for ${host.stallTimeoutMs / 1000} s`,
      );
    }
    throw error;
  } finally {
    disarm();
    host.busyFiles.delete(target.destPath);
    endTurn?.();
    release?.();
  }
}

async function downloadAndInstall(
  host: InstallHost,
  target: Target,
  run: {
    signal: AbortSignal;
    arm: () => void;
    disarm: () => void;
    beforeReplace: () => Promise<void>;
    background: boolean;
    offeredDate: string | null;
  },
): Promise<InstallResult> {
  const { signal, arm, disarm } = run;
  const { url, filename, sha256, dataDir, saveFilename, isGzip, destPath } =
    target;

  // Ensure data directory exists
  try {
    await fs.promises.mkdir(dataDir, { recursive: true });
  } catch {
    /* ignore */
  }

  console.log(`[routeiq] Downloading database: ${url}`);
  arm();
  const response = await fetch(url, { signal });
  if (!response.ok) {
    // Unread, the body would keep the connection open.
    await response.body?.cancel().catch(() => {});
    throw new DatabaseInstallError(
      "DOWNLOAD_FAILED",
      502,
      `Download failed: server returned ${response.status}`,
    );
  }
  if (!response.body) {
    throw new DatabaseInstallError(
      "DOWNLOAD_FAILED",
      502,
      "Download failed: empty response body",
    );
  }
  arm();

  // Stream the response body straight to disk instead of buffering the
  // whole file in RAM — regional DBs can be hundreds of MB, which OOMs
  // low-memory devices (Raspberry Pi). Write to a temp file first and
  // rename on success, so a failed/partial download never leaves a
  // corrupt .sqlite in place.
  //
  // Multi-region dynamic loading keeps every installed database around;
  // renaming to destPath below overwrites a same-named file in place, so
  // re-downloading a region updates it without touching other regions.
  const tmpPath = destPath + ".tmp";
  let closedForRename = false;
  // Hashes the bytes exactly as downloaded -- i.e. still gzip-compressed
  // for a .sqlite.gz -- because that is what generate_index.py and
  // deploy_to_data_repo.py hash when they compute the catalog's sha256.
  // Spliced into the pipeline before decompression, so it observes every
  // byte without buffering the file. NOT crypto.createHash() directly:
  // that Hash object is only writable-then-drain -- piped downstream it
  // emits just the final digest, not the data written to it, silently
  // truncating the file to 32 bytes. This wrapper forwards each chunk
  // unchanged in addition to hashing it.
  const hasher = new HashingPassThrough(arm, disarm);
  const removedPrevious: string[] = [];
  const disabledPath = destPath + DISABLED_SUFFIX;
  // Not a routing database name (it does not end in .sqlite or
  // .sqlite.disabled), so nothing scans or loads it; unique per request,
  // so overlapping downloads of one file never touch each other's backup.
  const backupPath = `${disabledPath}.replaced-${crypto.randomUUID()}`;
  let movedAside = false;
  let previous: string | null = null;
  // `previous` is from an earlier update and outlives a failure of this one.
  let inherited = false;
  /** Whether routing data was being served before this replacement. */
  let served = false;
  try {
    const src = Readable.fromWeb(response.body as any);
    if (isGzip) {
      await pipeline(
        src,
        hasher,
        zlib.createGunzip(),
        fs.createWriteStream(tmpPath),
        { signal },
      );
      console.log(`[routeiq] Decompressed ${filename} -> ${saveFilename}`);
    } else {
      await pipeline(src, hasher, fs.createWriteStream(tmpPath), { signal });
    }
    if (sha256) {
      const actual = hasher.digestHex();
      if (actual.toLowerCase() !== sha256.toLowerCase()) {
        if (!run.background) {
          console.error(
            `[routeiq] SHA-256 mismatch for ${filename}: expected ${sha256}, got ${actual}`,
          );
        }
        throw new DatabaseInstallError(
          "CHECKSUM_MISMATCH",
          502,
          "Downloaded file failed integrity check (SHA-256 mismatch) -- the transfer may have been corrupted or interrupted. Try again.",
        );
      }
      console.log(`[routeiq] SHA-256 verified for ${filename}`);
    }
    await assertReadable(tmpPath, target);
    // On disk before it takes the place of anything.
    await syncFile(tmpPath);
    await run.beforeReplace();
    served = host.database() !== null;
    // The previous version of this very file, switched off by the user,
    // is now stale: it goes, so the new version is the only copy on disk
    // and the autoload switch no longer sees two forms of one database.
    // It is moved aside (to a name the data directory ignores) before the
    // install and deleted only once the install succeeded, so a failed
    // install puts it back, and a disable racing the install can only
    // ever move the old file, never the new one into the backup's name.
    try {
      await fs.promises.rename(disabledPath, backupPath);
      movedAside = true;
    } catch (e: any) {
      if (e?.code !== "ENOENT")
        console.warn(
          `[routeiq] Could not move previous copy ${saveFilename}${DISABLED_SUFFIX} aside: ${e}`,
        );
    }
    // Nobody is there to notice a file that does not load, so a background
    // install keeps the old one until the new one has.
    if (run.background && fs.existsSync(destPath)) {
      const kept = destPath + PREVIOUS_SUFFIX;
      // An old file that could not be put back is the last one known to load,
      // which the file now in place is not.
      inherited =
        fs.existsSync(kept) &&
        !(await readState(destPath)).confirmed &&
        !(await sameFile(kept, destPath)) &&
        (await isReadable(kept));
      if (!inherited) await fs.promises.rm(kept, { force: true });
      await writeState(destPath, {
        date: run.offeredDate,
        sha256: sha256 ?? null,
      });
      // A second name for the same file, so the database never goes missing;
      // a file system without hard links gets a rename.
      if (!inherited) {
        await fs.promises
          .link(destPath, kept)
          .catch(() => fs.promises.rename(destPath, kept));
      }
      // Only now is there anything to put back.
      previous = kept;
    }
    try {
      await fs.promises.rename(tmpPath, destPath);
    } catch (e: any) {
      // Re-downloading an already-installed region renames over a file the
      // db-worker may still hold open. POSIX allows that (the old inode
      // stays alive for the open handle until the hot-reload below swaps
      // it out), but Windows refuses with EPERM/EBUSY. Drop the handles
      // and retry — the hot-reload rebuilds the database either way.
      const code = e?.code;
      if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") throw e;
      console.warn(
        `[routeiq] Rename blocked (${code}); closing database handles and retrying`,
      );
      // No database when a previous init failed — exactly the case where
      // the user re-downloads to repair it, so there are no handles to drop
      // and closing must not throw over the retry.
      const closing = host.database();
      if (closing) {
        // Unpublish first: requests must not reach a closed database while
        // the rename and the hot-reload below run.
        host.unpublish();
        closedForRename = true;
        await closing.close();
      }
      await fs.promises.rename(tmpPath, destPath);
    }
    await syncDir(dataDir);
  } catch (e) {
    try {
      await fs.promises.unlink(tmpPath);
    } catch {
      /* ignore missing tmp file */
    }
    if (previous && !inherited) {
      await restorePrevious(destPath, previous, false);
    }
    if (movedAside) {
      try {
        await fs.promises.rename(backupPath, disabledPath);
      } catch (restoreError) {
        console.error(
          `[routeiq] Could not restore ${saveFilename}${DISABLED_SUFFIX} from ${path.basename(backupPath)}: ${restoreError}`,
        );
      }
      // A metadata refresh run by another request while the copy was
      // aside dropped it from the catalogue; list it again.
      try {
        await host.database()?.reloadMetadata();
      } catch (refreshError) {
        console.warn(
          `[routeiq] Metadata refresh failed after restore: ${refreshError}`,
        );
      }
    }
    if (closedForRename) {
      // Routing goes on with the files as they were.
      await host.reload?.(dataDir).catch((again) => {
        console.error(
          `[routeiq] Hot-reload failed after ${saveFilename} could not be replaced: ${again}`,
        );
      });
    }
    throw e;
  }

  if (movedAside) {
    try {
      await fs.promises.unlink(backupPath);
      removedPrevious.push(saveFilename + DISABLED_SUFFIX);
      console.log(
        `[routeiq] Removed previous disabled copy ${saveFilename}${DISABLED_SUFFIX}`,
      );
    } catch (e) {
      console.warn(
        `[routeiq] Could not remove ${path.basename(backupPath)}: ${e}`,
      );
    }
  }

  // What the user installs is the truth: a later start must not undo it.
  if (!run.background) await discardLeftover(destPath);

  const sizeBytes = (await fs.promises.stat(destPath)).size;
  console.log(`[routeiq] Database saved: ${saveFilename} (${sizeBytes} bytes)`);

  // Refresh metadata cache so the new DB shows in the installed list.
  // Skipped when the rename had to close the database first — there is no
  // worker left to ask, and the hot-reload below re-reads everything.
  try {
    if (!closedForRename) await host.database()?.reloadMetadata();
    console.log(`[routeiq] Metadata cache refreshed after download`);
  } catch (e) {
    console.warn(`[routeiq] Metadata refresh failed: ${e}`);
  }

  // Hot-reload the database and routing engine so the new DB is used immediately
  let notLoaded: string | undefined;
  if (host.reload) {
    try {
      // A replaced file is also loaded, as loading on demand would otherwise
      // find out about a bad one only after the old file is gone.
      notLoaded =
        (await host.reload(dataDir, previous ? saveFilename : undefined)) ||
        undefined;
      console.log(
        notLoaded
          ? `[routeiq] ${saveFilename} installed but not loaded: ${notLoaded}`
          : `[routeiq] Routing engine hot-reloaded`,
      );
    } catch (e) {
      if (previous) {
        // Nothing loaded before and nothing loads now: some other file may be
        // the cause, so this one is not refused for good.
        const ownFault = served || host.database() !== null;
        const restored = await restorePrevious(destPath, previous, true);
        await host.reload(dataDir).catch((again) => {
          console.error(
            `[routeiq] Hot-reload failed after putting ${saveFilename} back: ${again}`,
          );
        });
        throw new DatabaseInstallError(
          ownFault ? "LOAD_FAILED" : "RELOAD_FAILED",
          500,
          `the new ${saveFilename} could not be loaded, ` +
            (restored
              ? "the previous version was put back"
              : "and the previous version could not be put back: the new file is still in place until the next start") +
            `: ${e instanceof Error ? e.message : e}`,
        );
      }
      if (!run.background) console.error(`[routeiq] Hot-reload failed: ${e}`);
      throw new DatabaseInstallError(
        "RELOAD_FAILED",
        500,
        `Database saved but hot-reload failed: ${e}`,
      );
    }
  } else if (closedForRename) {
    // Nothing will reopen what the rename fallback had to close.
    console.error(
      "[routeiq] Database closed for rename but no reload hook is registered",
    );
    throw new DatabaseInstallError(
      "RELOAD_FAILED",
      500,
      `${saveFilename} was installed, but the routing database is now closed — restart the plugin to use it`,
    );
  }

  // Also when the reload was skipped because the plugin stopped: keeping the
  // old file would undo a good update after an ordinary stop.
  if (previous) await discardPrevious(destPath, previous);

  return {
    filename: saveFilename,
    sizeBytes,
    removedPrevious,
    ...(notLoaded ? { notLoaded } : {}),
  };
}
