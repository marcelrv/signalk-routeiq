# Changelog

Versions follow semver; see "Versioning" in the README for what counts as a
breaking change.

## Unreleased

### Fixed

- `RoutingDatabase.reloadMetadata` during a region load no longer leaves that region's catalogue entry saying `loading` after the load finished: the entry is updated in place. Of two overlapping reloads, only the later one is merged, with its own file list's enabled flags. A load records the data version of the metadata it started from.
- `unloadDatabaseGraph` marks the entry unloaded together with the graph, before closing the file: a second unload meanwhile is refused instead of counting shared nodes down twice, and a failed close is logged rather than leaving the entry `loaded` with no graph.
- `deleteNode` and `deleteEdge` change the graph only after the overlay has stored the deletion, as `addNode` and `updateEdge` already did, so a failed write leaves the graph as it was, including a region that loaded while the write was pending. A re-add (`addNode`, `addEdge`) clears the tombstones of a deletion only once its own insert is stored, so a deletion that resolved meanwhile cannot drop the re-added node from a region load. A node or edge re-added while a region load is in flight is kept, even when that load read the deletion before the re-add, and a node added meanwhile keeps the position and depth it was given rather than the file's row; an edge re-added meanwhile keeps its live values, including a later edit, over the overlay row the load read. An `addEdge` whose end node is deleted while the edge is being stored is refused and leaves no edge to the deleted node in the graph.

## 1.0.0 - 2026-11-26

First release as a standalone package: the routing engine of `signalk-routeiq`,
usable outside Signal K. Distributed as a tarball attached to the GitHub release
`core-v1.0.0`.

### Added

- Package entry point `routeiq-core` with the engine, the database, route description, itinerary, passage profile, GPX / Signal K route export, tides and `CORE_VERSION`. Only `node:*` modules are imported.
- `EngineOptions` and `resolveRouteInputs`: the engine keeps no vessel or user state; each request carries its draft, beam, air draft, speed, margins, waits and tide choice, and the options only supply defaults. `RoutingRequest` gains `speedKnots` and `safetyMarginDraft`/`Beam`/`AirDraft`.
- `RouteResult.inputs` (`RouteInputs`): the effective values a route was calculated with, the core version and `inputs.data`, a provenance hint (file name, `lastUpdateDate`, build id) per loaded routing file.
- Strict mode (`requireVesselInRequest`): a request without draft, beam, air draft and speed is refused with `RouteRequestError` (`VESSEL_INCOMPLETE`).
- `validateRouteRequest` and `RequestLimits`: the shared validator for untrusted request bodies (coordinate ranges, vias, speed, margins, waits, flags, language, straight-line length). A `RequestValidationError` carries `code`, `field`, `message`, `params` and `messageKey` (the catalogue key, which tells apart errors that share a `code`).
- `RouteFailure` (`failure.ts`) with `code`, `params`, optional `blocking` and a translated `message` free of file paths, SQL and internal ids: `NO_PATH`, `OUTSIDE_COVERAGE`, `NO_NODE_NEAR_POINT`, `BUDGET_EXCEEDED`, `ABORTED`, `VESSEL_INCOMPLETE`, `REGION_UNAVAILABLE`, `INVALID_REQUEST`. `RouteSearchError` and `RouteRequestError` are subclasses.
- Stable `code` and `params` on every warning, leg warning, route-description warning, crossing note (`noteCode`/`noteParams`), departure scan error and passage-profile warning (`codes.ts`).
- Message catalogue (`messages.ts`) in English and Dutch: `format`, `formatFailure`, `resolveMessageLanguage`; `EngineOptions.messageLanguage` and `RequestLimits.messageLanguage`.
- Request budget and abort (`request-control.ts`): `EngineOptions.budget` (`maxIterations`, `maxWallMs`) is spent over a whole request; `calculateRoute`, `streamDepartures` and `scanDepartures` take `{ budget, signal }`. `EngineOptions.maxSearchIterations` is the per-search cap.
- Injected `Logger` on the engine, the database and the store; silent by default, no coordinates above `debug`. The core never uses the console.
- `RoutingEngine.getCounters()`: routes, failures by code, budget hits, search iterations and time, regions loaded with an estimated size.
- Worker host (`worker-host.ts`) and `EngineClient`: the database and engine in a `worker_thread` behind a versioned protocol (`PROTOCOL_VERSION = 1`); jobs `route`, `departures`, `status`, `pois`, `search`, `nearestPoi`, `coverage`, `gpx`, `abort`, `shutdown`; one job at a time with a queue; abort by job id or signal; hard stop and restart of a hung worker (`WORKER_RESTARTED`), `WORKER_EXITED`, `ready`/`onReady`.
- Host `init.providers`: tide-height and current provider modules loaded inside the worker.
- Route result ids (`resultId`, a string carrying the worker's generation); GPX from the host only for a result it still holds (the last 32).
- `RoutingDatabaseOptions.readOnly` (every read-only connection is checked to refuse writes, without writing anything; a runtime whose `node:sqlite` ignores `readOnly` is refused), `policy`, an explicit file list, and `limits` (`PoiLimits`) for POI results, search results, the nearest-POI radius and search text length.
- Pack contents check and release workflow for the tarball.
- `validateEngineOptions`: `RoutingEngine` refuses invalid options at construction (for example a bounding-box margin of 0).
- Store handles (`dbIndex`) carry a generation; a handle from before `close()` or a re-initialisation is refused (`Stale database handle`).

### Changed

- GPX/XML output escapes every text and removes characters XML 1.0 forbids (`escapeXmlText`, `escapeXmlAttribute`).
- `RequestLimits.ignoredDimensionHint` (a callback) is replaced by `ignoredDimensionFallback: "default" | "configured"`, so the text comes from the catalogue.
- `RoutingEngine.calculateRoute` refuses a start, end or via that is not a latitude/longitude pair with `INVALID_REQUEST`.
- `streamDepartures` takes `RouteCallOptions` (was `{ aborted: boolean }`) and throws `ABORTED`/`BUDGET_EXCEEDED` out of the stream; a consumer that stops reading still ends the scan cleanly.
- `SqliteWorkerStore`: when its worker dies on its own, waiting calls are rejected and further calls are refused until `openAll` (or `close`).
- POI search and box limits are normalised to whole non-negative counts; search text has control characters removed.
