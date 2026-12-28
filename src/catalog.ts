/**
 * The routing database catalog (`routing-index.json`): fetching it, and which
 * download URLs it may name. Shared by GET /databases/available, the installer
 * and the update checker, so all three read it the same way.
 */

export const CATALOG_TIMEOUT_MS = 15000;

/** A catalog region as published, plus the `downloadUrl` added here. */
export interface CatalogRegion {
  id?: string;
  name?: string;
  filename?: string;
  file?: string;
  download_url?: string;
  downloadUrl?: string;
  last_update?: string;
  size_bytes?: number;
  sha256?: string;
  [key: string]: unknown;
}

export interface Catalog {
  regions?: CatalogRegion[];
  [key: string]: unknown;
}

/** The catalog server answered with an error status. */
export class CatalogStatusError extends Error {
  constructor(readonly status: number) {
    super(`Catalog server returned ${status}`);
  }
}

/**
 * Directory the configured catalog file lives in, normalized and with a
 * trailing slash (e.g. https://host/owner/repo/main/) — the single source
 * of truth for both the download URLs this server advertises and the ones
 * the installer will accept. Null if catalogUrl is unset or unparseable.
 */
export function catalogBaseUrl(catalogUrl: string | undefined): string | null {
  if (!catalogUrl) return null;
  try {
    return new URL(".", catalogUrl).href;
  } catch {
    return null;
  }
}

/**
 * Release-asset download prefix for the same GitHub repository the catalog
 * is served from, e.g.
 *   https://raw.githubusercontent.com/owner/repo/main/routing-index.json
 *   -> https://github.com/owner/repo/releases/download/
 *
 * Large routing databases are published as rolling release assets rather
 * than committed to the repo, so their URLs sit outside catalogBaseUrl()
 * and need their own trusted prefix. It is still pinned to the catalog's
 * own owner/repo: any other repo's releases stay untrusted, which is the
 * same property the catalog-directory check gives us.
 *
 * Null when the catalog is not served from a recognised GitHub raw URL —
 * in that case release-hosted downloads are simply not accepted.
 */
export function releaseDownloadBase(
  catalogUrl: string | undefined,
): string | null {
  if (!catalogUrl) return null;
  try {
    const u = new URL(catalogUrl);
    const parts = u.pathname.split("/").filter(Boolean);
    let owner: string | undefined;
    let repo: string | undefined;
    if (u.hostname === "raw.githubusercontent.com") {
      // /owner/repo/ref/path...
      [owner, repo] = parts;
    } else if (u.hostname === "github.com" && parts[2] === "raw") {
      // /owner/repo/raw/ref/path...
      [owner, repo] = parts;
    }
    if (!owner || !repo) return null;
    return `https://github.com/${owner}/${repo}/releases/download/`;
  } catch {
    return null;
  }
}

/** Whether `url` may be downloaded with this catalog: under the catalog's own
 *  directory or the release assets of its repository. Compares the *parsed*
 *  href, not the raw string: dot segments and percent-encoding are normalized
 *  away first, so a URL that merely starts with a trusted prefix but resolves
 *  elsewhere (…/main/../../other/evil.sqlite) is rejected. */
export function isTrustedDownloadUrl(
  url: string,
  catalogUrl: string | undefined,
): boolean {
  let normalized: string;
  try {
    normalized = new URL(url).href;
  } catch {
    return false;
  }
  return trustedDownloadBases(catalogUrl).some((b) => normalized.startsWith(b));
}

/** The URL prefixes a download may come from. */
export function trustedDownloadBases(catalogUrl: string | undefined): string[] {
  return [catalogBaseUrl(catalogUrl), releaseDownloadBase(catalogUrl)].filter(
    (b): b is string => b !== null,
  );
}

/** Fetch the catalog and give every region the `downloadUrl` to use. */
export async function fetchCatalog(catalogUrl: string): Promise<Catalog> {
  const response = await fetch(catalogUrl, {
    signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
  });
  if (!response.ok) {
    // Unread, the body would keep the connection open.
    await response.body?.cancel().catch(() => {});
    throw new CatalogStatusError(response.status);
  }
  const catalog = (await response.json()) as Catalog;
  // Derive the base URL from the catalog URL for constructing download links
  const baseUrl = catalogBaseUrl(catalogUrl);
  if (catalog.regions && Array.isArray(catalog.regions)) {
    // One broken entry must not take the others with it.
    catalog.regions = catalog.regions.filter(
      (r) => typeof r === "object" && r !== null && !Array.isArray(r),
    );
    for (const region of catalog.regions) {
      // catalog_schema_version >= 1.1.0 carries an absolute download_url
      // for release-hosted databases; `file` (repo-relative, resolved
      // against the catalog's directory) remains for regions still
      // served straight out of the repository.
      if (region.download_url) {
        region.downloadUrl = region.download_url;
      } else if (baseUrl && region.file) {
        region.downloadUrl = baseUrl + region.file;
      }
    }
  }
  return catalog;
}
