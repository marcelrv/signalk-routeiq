# Changelog

Versions follow semver; see "Versioning" in the README for what counts as a
breaking change.

## 1.3.0 - 2027-01-02

### Added

- Charted notices that a database selects (`notices.show_on_route = 1`) are reported like `NAVLINE` ones, as `notice` warnings with `chartNote: true`, while they are active on the day of departure. On edges the file's links decide; in a navmesh region and over a macro edge, where there are none, the notice's geometry does. `at` then covers only the part inside it: `distanceFromStart`, `distance` and `bounds` can start and end between two vertices, and `ends` (`RouteLocation.ends`) says where. New: `DescribePair.line` and `byLine`, the `day` argument of `RoutingStore.describeRoute`, `DescribedPair.noticeParts`. A store that ignores them works as before. On an edge the severity is that of its link (`edge_notices.severity`, passed on as `DescribedPair.severities`): a reviewed channel through a prohibited area can be a caution.

### Fixed

- A route with a via between two points of the same navmesh region stays in the region. Each such leg was searched through the nodes attached to the region, so the route left it and came back (51 km became 251 km). It now goes straight through, as a route without a via already did; only when that line passes a structure that is out of service is a way around searched first. Such a route needs no graph node near its ends (`NO_NODE_NEAR_POINT`) as long as it stays in the region.

- Where the smoothing joins a curved passage through a navmesh region with the edges next to it, waters and notices of those edges are no longer spread over the whole passage.

- A destination or via inside a navmesh region is reached through the region. The search used to accept the graph node nearest to it as the end of the route, at no cost for the water still to sail, and joined the two with a straight line that could leave the region. That node, and the nodes one edge from it, now count with their real distance through the region, and not at all when they lie outside it. Only when the whole graph has no way into the region does the route still end in a straight line, reported as before (`CONNECTOR_END` / `COVERAGE_GAP_END`).
- `totalCost` of a route that ends inside a navmesh region includes the last stretch through the region, as `totalDistance` does. It was left out, also when two search attempts were compared on cost.
- The stretch from the network to a point inside a navmesh region, and from one, has the depth of the region (`minDepth`, `minDepthKnown`), as a route that stays in it already had. It read as unknown, so a draft too deep for the region got no warning there.
- A start or destination inside a navmesh region is accepted however far the nearest graph node is, with or without vias. It was refused beyond 50 km (`NO_NODE_NEAR_POINT`), although the search already reaches the point through the region. When the graph has no way to or from the region the request fails with `NO_PATH`. A via there that only the whole graph leads to is now reached too; one that nothing leads to is still skipped (`VIA_SKIPPED`).

## 1.2.0 - 2026-12-29

### Added

- A request can list bridges and locks that are out of service: `outOfService`, ids as in `RouteCrossing.structure`. A listed bridge does not open (spans not said to be fixed count at their closed height; unknown height: not passable), a listed lock cannot be passed, and a way around is taken however long. With no way around, the route through it is constrained: warning `OUT_OF_SERVICE_NOT_PASSABLE` and `blocking` on the warnings. New: `RouteCrossing.outOfService`, the crossing notes `CROSSING_OUT_OF_SERVICE_*`, `RouteResult.outOfService.unknown`, `RouteWarning.blocking`, `BlockingCause.type` and `closedHeight`, the optional `RoutingStore.poiEdges`, and the validator's message key `INVALID_OUT_OF_SERVICE`. `RouteResult.outOfService.passable` and `unplaced`, `DepartureScanStep.passable`, and the codes `OUT_OF_SERVICE_ON_CONNECTOR` and `CROSSING_OUT_OF_SERVICE_AT_END` say what was passed and what could not be checked. A request without the field, or with an empty list, is unchanged.
- The plugin's route API accepts `outOfService`.
- A request can also list `blockedStructures`: bridges and locks nothing passes, fixed spans included, whatever the boat. Same form and handling as `outOfService`; on both lists, blocked wins. New: `RouteCrossing.blocked`, the codes `BLOCKED_NOT_PASSABLE`, `BLOCKED_ON_CONNECTOR`, `CROSSING_BLOCKED` and `CROSSING_BLOCKED_AT_END`, and the validator's message key `INVALID_BLOCKED_STRUCTURES`. The plugin's route API accepts it too.
- `RouteCrossing.sharesWaitWith`: the `name` of the crossing whose wait this one shares. Set on a lock or a bridge that has to open and is counted as one stop with that crossing; it has no `waitSeconds` of its own.
- The passage profile has `crossings`: every bridge and lock with `arriveSeconds`, `waitSeconds` and `departSeconds`, in route order (absent when there is none). GPX carries the same as `<ar:crossing>`.
- `RouteCrossing.arriveSeconds` and `departSeconds`: whole seconds from departure. Arrival is the sailing time to `distanceFromStart` (from the final clock, so tide-corrected, interpolated within a segment) plus the `waitSeconds` of the crossings before it; departure adds the crossing's own wait. At the same chainage a crossing without a wait counts first.
- A request can let a point move to water this boat can use: the optional field `snap: "usable"` on `start`, `end` and each `via`. When a route violates depth, width or air draft, or there is none, a marked point moves to the nearest usable water (within `usableSnapRadiusM`) of a part of the network that reaches all the points. The result is used only when its whole line has no violation, it sails no edge against its direction, it is within `maxPenaltyDetourRatio` of the shortest route found before, on every leg with a moved end the lines from the points to the water are together shorter than the straight line between the points, and they are at most half of that leg as drawn; it keeps its `CONNECTOR_*` / `COVERAGE_GAP_*` warning, and the line to a moved point lists no bridge or lock and adds no wait. A request without a marked point is unchanged. A marked request that had no path (a fallback route over disconnected networks) can get a different, connected route. The second search spends the same request budget, so a tight `budget` can be exceeded (`BUDGET_EXCEEDED`). The validator refuses any other value of `snap` (`INVALID_REQUEST`, a new `RequestErrorCode`).
- `EngineOptions.usableSnapRadiusM` (default 3000, 0 = off).

### Changed

- `DEFAULT_ENGINE_OPTIONS.defaultBridgeWaitMinutes` is 15 instead of 30. A request's `bridgeWaitMinutes` and a structure's own `typical_wait_minutes` still win.
- A lock that stands open (`typical_wait_minutes` 0) no longer cancels the wait of the opening bridges within reach of it: the group waits once, at an operated lock when it has one, else at the first bridge that has to open and has a wait. A bridge over the head of a lock no longer takes the lock's `typical_wait_minutes` as its own (routing database specification, 2.10). Routes past such locks take longer.
- A file whose node or edge columns the loader cannot read is reported as `unsupported` with a `formatError` when it is peeked or opened, instead of failing when it is loaded.

## 1.1.0 - 2026-12-08

### Added

- Warning type `via_connecting`, code `CONNECTOR_VIA`, and code `COVERAGE_GAP_VIA` (type `coverage_gap`), params `distance`, `via`: a via reached by a straight line out and back, reported once per via. `CONNECTOR_VIA` is for a via at least 50 m off the charted water; its distance is the shorter of the via's two connectors. `COVERAGE_GAP_VIA` is reported instead when either connector is longer than `coverageGapM` (a gap in the data), at any length, with that connector's distance.
- A part the data links to a route edge is placed at that edge, even where a connector also passes it (a via beside a lock): the lock span then finds its crossing, and the chamber's own wait applies instead of a second, synthetic entry.
- A segment cut from its edge at a start, via or destination lists only the linked locks and bridges within reach of the part that is left, and takes its lock spans from those: a lock beyond the cut is no longer listed or waited for.
- A leg into a via that cannot be trimmed at the via goes straight to it from its last node, instead of snapping onto the nearest edge anywhere (which could be another waterway). This holds for a leg found by the disconnected-network fallback too.
- A start, via or destination that lies along an edge at the route's first or last node, past where the search started or stopped, is joined along that edge, with its depth, clearance and links, and then by a connector only for the distance off the line. It used to be a straight connector to the node, with no depth (a via on the canal left the stretch after it unchecked).
- A point on the line (within 1 m) gets no connector: the zero-length route piece at an on-water via or an endpoint on the edge is gone.
- A destination whose nearest edge does not touch the route's last node is reached by the straight, checked connector from that node. It used to draw a line to a snap point on that other edge and give the line the edge's depth, with only the last bit reported as a connector. An edge with a polyline is no longer used to join a point along it.
- `resampleTimeline`: a provider timeline on a regular grid, gaps filled by time; the step puts every sample with a value on the grid (an uneven timeline keeps each sample), and the grid runs from the first to the last of them; `undefined` for a timeline whose grid would exceed `MAX_TIMELINE_SAMPLES`, whose samples all share one time, or whose samples have different numbers of values.

### Fixed

- On a route with vias, the start connector's warning (`CONNECTOR_START` / `COVERAGE_GAP_START`) is reported, as on a route without vias. It was dropped with the first leg's own warnings.
- Two locks whose stretches abut (the reverse of a lock followed closely by another) are two lockings again, each with its own wait. They were grouped as one, and a lock with no wait of its own could cancel the other's.
- A via on the edge the leg arrives by is reached along that edge. The leg used to run on to the node past it and come back along a line of length zero that still counted the distance, which also shifted every later chainage (a lock past the via could be listed twice).
- `totalDistance` is the sum of the route's segment distances, so it equals the itinerary chainage at the destination. It used to add up the edges' stored distance, a part of the last edge was counted on top for an end point snapped onto an edge, and splitting the first edge at a start point did not take the part before it off.
- An end point near the last edge trims that edge even when the segment no longer names graph nodes (merged runs, joined legs), instead of running past and coming back.
- On an edge with no structure links, a bridge whose spans give it a line is passed only when the edge crosses that line. A route running alongside a long bridge no longer lists the span it runs beside.
- On a route with vias, a disconnected leg (`VIA_LEG_DISCONNECTED` / `END_LEG_DISCONNECTED`) is checked for depth, clearance and width like a searched leg, and so is the fallback route of a request without vias; the destination is joined on before the last leg's check, so a shallow piece joined on there is reported. A via off the water by more than `coverageGapM` is reported as a gap at any length, not only from 50 m.
- A destination is joined along an edge at the route's last node only when that edge is sailable from the node (not across land or an obstacle, not against a one-way edge); otherwise it gets the straight connector. A bridge span a few metres off the bridge's line is passed when the edge crosses the line parallel to it through that span. With tides, a leg is checked again whenever a piece is joined on, since a lock on it moves the passage times.
- A start on a one-way edge into the route's first node (one stored with no row back) is joined along that edge, with its limits. The piece of an edge a destination is snapped onto keeps that edge's width.
- `RoutingDatabase.reloadMetadata` during a region load no longer leaves that region's catalogue entry saying `loading` after the load finished: the entry is updated in place. Of two overlapping reloads, only the later one is merged, with its own file list's enabled flags. A load records the data version of the metadata it started from. A region the reload finds switched off while it loads is not merged: the load rejects and the entry stays `disabled`.
- `unloadDatabaseGraph` marks the entry unloaded together with the graph, before closing the file: a second unload meanwhile is refused instead of counting shared nodes down twice, and a failed close is logged rather than leaving the entry `loaded` with no graph. Its eviction recency goes with the graph, so a region loaded again while the file closes keeps its new recency.
- `deleteNode` and `deleteEdge` change the graph only after the overlay has stored the deletion, as `addNode` and `updateEdge` already did, so a failed write leaves the graph as it was, including a region that loaded while the write was pending. A re-add (`addNode`, `addEdge`) clears the tombstones of a deletion only once its own insert is stored, so a deletion that resolved meanwhile cannot drop the re-added node from a region load. A node or edge re-added while a region load is in flight is kept, even when that load read the deletion before the re-add, and a node added meanwhile keeps the position and depth it was given rather than the file's row; an edge re-added meanwhile keeps its live values, including a later edit, over the overlay row the load read. An `addEdge` whose end node is deleted while the edge is being stored is refused and leaves no edge to the deleted node in the graph. While a deletion is being written, `updateNode`, `updateEdge` and `addEdge` refuse that node or edge (`not found`) instead of storing an edit after the deletion. A load that fails after a metadata reload switched its region off or refused it keeps the state the reload set.
- A tide-height or current timeline with a missing value (a null `u`/`v`, a gap) no longer shifts every later sample one step earlier: timelines are put on a regular grid by time, and gaps are filled from the samples either side.
- The start point is moved to "better depth" only when its way toward the destination is shallow, not when its only edges are deep but point away from it. A replacement whose straight line from the start crosses deep water the start already reaches nearby is skipped too: the vessel gets there through its own exit. For the destination, that water includes a deep edge (one-way too) that comes into the nearby approach from outside it.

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
