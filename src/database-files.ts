/**
 * Reading routing database files without a `RoutingDatabase`: the installer
 * checks a download with it, and the update checker lists what is installed
 * when no database is open. It goes through the store's own `peekMetadata`, so
 * whether this version can read a file is decided in one place
 * (`formatRefusal` in routeiq-core).
 */

import { SqliteWorkerStore, type PeekedFile } from "routeiq-core";

/** Peek `paths` on a short-lived worker. A file that is no routing database at
 *  all is left out of the answer. */
export async function peekDatabaseFiles(
  paths: string[],
): Promise<PeekedFile[]> {
  if (paths.length === 0) return [];
  const store = new SqliteWorkerStore();
  try {
    return await store.peekMetadata(paths);
  } finally {
    await store.close();
  }
}
