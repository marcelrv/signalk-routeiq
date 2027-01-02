![RouteIQ icon](https://raw.githubusercontent.com/marcelrv/signalk-routeiq/main/public/icon.svg)

# SignalK RouteIQ Nautical Route Planner

> ⚠️ **Not for navigation.** Routing data currently covers the Netherlands (inland and
> coastal); more regions will follow. Routes are computed from chart data that can be
> incomplete or out of date: always verify them against official charts and notices.

An offline-first, vessel-aware nautical route planner designed to run natively as a webapp and plugin within the Signal K ecosystem. Optimized for inland waterways and coastal navigation, it dynamically calculates safe routes based on a vessel's physical dimensions (draft, beam, air draft) and user safety preferences.

![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)
![Node](https://img.shields.io/badge/node-%3E%3D22.5.0-brightgreen.svg)

## Features

- **Offline-First Routing**: Pre-computed routing graph enables instant route calculation without internet connectivity
- **Vessel-Aware**: Considers draft, beam, and air draft (with configurable safety margins) to ensure safe navigation
- **Tide-Aware (optional)**: Can factor in tidal currents — needs a tide data plugin installed and running: [`signalk-tidal-currents`](https://github.com/marcelrv/signalk-tidal-currents) for real harmonic current stations (preferred), and/or [`signalk-tides`](https://github.com/openwatersio/signalk-tides) for tide heights, which give the depth under the keel at the time of passage. Without either, routes fall back to plain distance
- **Interactive Web UI**: Leaflet-based map interface with click-and-drag route planning
- **Freeboard-SK Integration**: Runs as a [Freeboard-SK](https://github.com/SignalK/freeboard-sk) Plotter Extension panel, so you can plan routes without leaving Freeboard-SK's own charting UI
- **GPX Export**: Export routes for use in OpenCPN, WilhelmSK, and other navigation software
- **POI Search**: Offline search for ports, marinas, locks, and other points of interest
- **Chart Selection**: Nautical charts via Signal K's `resources/charts` API (raster and S-57 vector), plus built-in OpenStreetMap / OpenSeaMap
- **Downloadable Routing Data**: Fetch pre-compiled regional routing databases on demand from within the app — no manual data prep required

## Screenshots

| | |
|---|---|
| ![Route planning in the RouteIQ web app](https://raw.githubusercontent.com/marcelrv/signalk-routeiq/main/img/webapp-route.jpg) | ![RouteIQ panel inside Freeboard-SK](https://raw.githubusercontent.com/marcelrv/signalk-routeiq/main/img/freeboard-plugin.jpg) |
| *Planning a route through the Zeeland delta* | *Running as a Freeboard-SK plotter extension* |
| ![Tide-aware planning with a departure scan](https://raw.githubusercontent.com/marcelrv/signalk-routeiq/main/img/freeboard-tides.jpg) | ![Routing Data Manager](https://raw.githubusercontent.com/marcelrv/signalk-routeiq/main/img/download-manager.jpg) |
| *Tide-aware routing with a 24 h departure scan* | *Downloading and managing regional routing data* |
| ![The departure planner filling in as it scans](https://raw.githubusercontent.com/marcelrv/signalk-routeiq/main/img/webapp-departures.jpg) |  |
| *The departure planner mid-scan — every hour of the window is listed at once and fills in coarse to fine, so the best departure shows up long before the scan ends* |  |

## How It Works

RouteIQ is made up of three pieces:

1. **A cloud data pipeline** (separate repo, [signalk-router-pipeline](https://github.com/marcelrv/signalk-router-pipeline)) that processes nautical charts into compiled routing databases.
2. **This Signal K plugin**, which runs on your Signal K server, loads one or more of those databases, and calculates routes. The routing engine is an internal package (`routeiq-core`) that is bundled into the plugin.
3. **A web app**, served by the plugin, for planning routes on a chart and exporting them.

Compiled routing databases are published to [signalk-router-data](https://github.com/marcelrv/signalk-router-data) and can be downloaded directly from the plugin's "Manage Routing Data" screen — you don't need to run the pipeline yourself.

RouteIQ can be used two ways: as its own standalone web app (served by the plugin), or embedded directly inside [Freeboard-SK](https://github.com/SignalK/freeboard-sk) as a Plotter Extension panel, so you can plan routes on top of the chart you're already viewing there.

## Installation

1. Install **RouteIQ** from the Signal K App Store (Server → Appstore, in your Signal K server's admin UI), or manually by placing this plugin in your Signal K server's `node_modules`.
2. Restart your Signal K server and enable the plugin under Server → Plugin Config.
3. Open the RouteIQ web app (linked from the Signal K webapps list), or open it as a panel inside Freeboard-SK if you use that.
4. Click the ☰ menu icon in the top-right corner of the screen to open the Routing / Charts / View settings, and use **Manage Routing Data** there to download a routing database for your area.
5. Set your vessel dimensions (or let RouteIQ auto-detect them from `design.draft` etc. if your Signal K server provides them) and start planning routes.

Want tide-aware routing? Install and enable a tide data plugin first — [`signalk-tidal-currents`](https://github.com/marcelrv/signalk-tidal-currents) for real harmonic current stations, and/or [`signalk-tides`](https://github.com/openwatersio/signalk-tides) for tide heights — then turn on "Consider Tides" in RouteIQ's settings (☰ menu → Routing) or per request. Currents come only from the current stations: away from them RouteIQ assumes no current, rather than guessing one. Tide heights, where available, set the depth at the time of passage. RouteIQ finds both plugins on its own server without any setting: it calls `signalk-tidal-currents` directly in-process when that version offers it, and otherwise reaches them through the server's own address (HTTP or HTTPS, taken from the server settings) using the login of whoever asked for the route. With security on, that user needs read access to the tide data.

## Configuration

These settings are available under Server → Plugin Config → RouteIQ:

| Setting | Default | Description |
|---|---|---|
| Routing Data Directory | the plugin's data directory | Directory containing the `.sqlite` routing graph files RouteIQ loads. Empty means `<Signal K config>/plugin-config-data/signalk-routeiq/routing-data`, which survives plugin updates; a relative path is resolved against the plugin install directory |
| Draft Safety Margin (m) | 0.3 | Under-keel clearance added to the vessel's design draft |
| Air Draft Safety Margin (m) | 1.5 | Mast clearance added to the vessel's design air draft |
| Beam Safety Margin (m) | 2.0 | Width clearance added to the vessel's design beam |
| Average Speed (kn) | 5.0 | Cruising speed used to estimate route duration / ETA |
| Typical Lock Wait (min) | 60 | Time allowed for each lock on the route, counted towards duration and ETA. Adjustable per route under ☰ → Routing |
| Typical Opening Bridge Wait (min) | 15 | Time allowed for each opening bridge. Fixed spans cost nothing; a bridge with its own wait in the routing data uses that |
| Consider Tides by Default | off | Factor in tidal currents when calculating routes (needs `signalk-tidal-currents` and/or `signalk-tides`); can be overridden per request |
| Database Catalog URL | signalk-router-data catalog | Where to look for downloadable routing databases |
| Routing database updates | Notify | Notify contacts the catalog server once a day (first about a minute after start) and says when an installed database has a newer version. Download automatically does the same and installs it. Off checks only when you press Check now or open the Routing Data Manager (☰ → Manage Routing Data or the banner's View button, on either tab), which fetches the catalog |
| Dynamic Database Loading | on | Load each region into memory only when a route actually needs it, instead of loading everything at startup. Recommended when you have multiple regional databases installed |
| Max Loaded Graph Edges | from available memory | With dynamic loading on, caps how much routing graph stays in memory; the least-recently-used regions are unloaded between routes to stay under it |

A newer version shows as a banner and a badge in the web app, a "Newer" mark with an Update button on the Installed tab of the Routing Data Manager (and "Update all", which leaves disabled databases alone), a line in the Freeboard panel, and a silent Signal K notification at `notifications.plugins.signalk-routeiq.databaseUpdate`. With "Notify" and "Off" nothing is downloaded until you ask. Updating a disabled database switches it on again. A download that is not a routing database, or that this version cannot read, is refused and the installed file is kept. A download that finishes after the plugin was stopped or its data directory changed is saved but not loaded.

With "Download automatically", newer versions found by the daily check, by "Check now", when the Available tab fetches the catalog, or after you switch a database on are installed in the background, one at a time. Nothing is installed while the plugin is still starting. Route calculations are not interrupted: the new file is put in place only when none is running, and a route asked for during those moments waits. If routes keep running for an hour, the download is discarded and tried again later. Your own download, delete or disable of a database stops its background download; only while the file is being replaced are you asked to wait. These are never installed automatically:

- a database you have not installed;
- a disabled database;
- a catalog entry without a SHA-256 checksum.

The last two still give the notice. So does a failed download, which keeps the installed file. A network error is retried after about an hour, then at longer intervals up to a day, and at once by "Check now"; the catalog is read again first. A checksum mismatch is retried once; after that the file is fetched again only when the catalog offers another one. A file that cannot be read is not fetched again until the plugin restarts or the catalog has a newer one. The same holds for a new file that turns out not to load: the previous version is put back. (A download you start yourself keeps the new file and tells you that loading failed.) While a file is being replaced the old one is kept next to it as `<name>.sqlite.previous`. If the server crashes or loses power before the new file has loaded, the old one is put back at the next start, and that database is not installed automatically again until the plugin is restarted once more or the catalog offers another file; you can still update it yourself. Downloading or deleting the database yourself removes the `.previous` file; switching it off or on does not. In this mode the banner, the panel line and the Signal K alert show only what needs you; a successful install is reported once as a normal notification at `notifications.plugins.signalk-routeiq.databaseUpdated`.

A database is matched with the catalog by file name. A database you built yourself that has the same file name as a catalog one and an older date is therefore replaced; give it another name to keep it. Edits made with the graph editor are not in the database files but in `user-edits.sqlite` in the same directory, which updates leave alone.

With dynamic loading on, RouteIQ also loads the region under the vessel as soon as it has a position, so it is ready to route.

Settings that used to be here and are gone: Default Min Coast Distance (a no-op on current routing databases, which carry no distance to land; a client can still send `minCoastDistance` per request), Max Tidal Current (it scaled a current guessed from tide heights, which is no longer made), Tides API Base URL (the tide plugins are now found automatically, see above), Wrong Way Penalty and Line-of-Sight Sample Interval (nothing read them), and Waypoint Simplification Tolerance, Line-of-Sight Search Radius, Eager-load Region, Proactive Load Radius and Max Loaded Regions (now fixed internal defaults). A value saved for any of them is ignored.

## Safety Constraints & Routing

Routes avoid edges where:
- Water depth is insufficient for the vessel's draft (plus safety margin)
- Vertical clearance is insufficient for the vessel's air draft (plus safety margin)
- Channel width is insufficient for the vessel's beam (plus safety margin)
- Distance to land is below the `minCoastDistance` a request asks for (none by default)

Routing prefers marked fairways over open water and penalizes travel against marked traffic flow.

## Route API: naming the waters

`POST /signalk/v1/api/router/route` takes an optional `lang` (BCP-47, for
example `"nl"` or `"de-CH"`; the built-in UIs send the browser language). When
a loaded routing database carries water bodies (the `edge_sequences` and
`water_bodies` tables), the result also has:

- `description`: where the route runs, by water, in route order. Each entry has
  `distanceFromStart` and `distance` (m), `name` and `kind` (canal, river, lake,
  channel, sea_area, harbour, estuary, other) and `warnings`. A name follows
  `lang`, then its base language (`de-CH` falls back to `de`), then the
  database's default name. Neighbouring stretches of one water are merged.
- `itinerary[].leg.waters`: the part of each itinerary leg inside each named
  water, with its warnings, so a client can show "23 km Prinses Margrietkanaal,
  then 4 km Pikmeer" without working out the overlap itself.

Warnings are `depth_quality` (the depth is not as trusted as a charted one),
`origin` (an imported or community line) and `notice` (a line notice from the
database, or a charted note it selected to be shown, such as "numerous
uncharted wells"; the latter has `chartNote: true`, and is
shown only on the dates the chart gives for it, by the UTC day of departure). Each has an English `message` and structured fields. They are
information only: depth quality and water kind never change the route. Older
databases without the tables simply give no `description`. If two loaded
databases use the same sequence or water body id for different things, both
still route, but the later file's description is switched off and
`GET /databases` reports why in `descriptionError`.

## Route API: warning levels

Every warning on a leg carries a `level`: `danger`, `caution` or `info`. The
server decides it, so every client shows the same; a client renders it as
sent.

- `itinerary[].leg.warnings`: where the leg is too tight for the vessel the
  route was planned for (the request's draft/beam, else the configured ones),
  worst first. `shallow` when the charted `minDepth` is under `requiredDepth`
  (draft + `safetyMarginDraft`): a `danger`, or a `caution` when the tide at
  the time of passage brings `minDepthAtPassage` up to `requiredDepth` or
  more. `narrow` when `minWidth` is under `requiredWidth` (beam +
  `safetyMarginBeam`): a `danger` under the beam itself, else a `caution`.
- `leg.waters[].warnings[].level`: a `notice` is `info` at `severity` 0,
  `caution` at 1 and `danger` at 2 (depth) and 3 (prohibited). A chart note has
  the severity of the stretch where the database rates it there, such as a
  reviewed channel through a restricted area, else (also in a free-routing area)
  its own; `depth_quality`
  is `info`, or `caution` when the depth is unknown; `origin` is a `caution`.

### Where a warning applies: `at`

Any of these warnings may also carry `at`, a list of route locations in
route order, so a client can show it on the map without working anything out
from the geometry:

```json
{ "coordIndex": 12, "toCoordIndex": 15, "distanceFromStart": 8420,
  "distance": 610, "bounds": [5.71, 51.84, 5.72, 51.85] }
```

`coordIndex`..`toCoordIndex` are route vertices, numbered like the itinerary's
`coordIndex` (feature k runs from vertex k to k+1); `bounds` is
`[west, south, east, north]`. A point, such as a bridge, has
`coordIndex === toCoordIndex` and a `position`. A shallow or narrow warning
lists each run of the leg that is too shallow or too narrow; a water warning
lists the part of the leg its sequence or notice covers. A chart note can
start and end between two vertices, for example in a free-routing area:
`distanceFromStart`, `distance` and `bounds` are then those of the part inside
it, the two vertices are the ones around it, and `ends` has the two positions,
`[lon, lat]`, where it starts and ends. Both bundled UIs make
any warning with `at` clickable, whatever its `type`.

## Saved routes: passage profile

When a calculated route is saved to Signal K, whether with **Save to Signal K**
in the webapp or from the Freeboard-SK panel, the route resource also gets
`feature.properties.passageProfile`. It holds the total passage time with the
waits at locks and bridges included, departure and arrival when the plan is
dated, the speed and wait assumptions, the waits per structure, the arrival,
wait and departure time at every bridge and lock (in seconds from departure) and
the route's warnings. Other applications can read these times back without routing again.
The profile records a hash of the geometry it was calculated for, so a reader
can tell when the route has been edited since and the times no longer apply.
The GPX export carries the same numbers as RouteIQ GPX extensions, and gives
the duration in the route description for plotters that ignore extensions.
See [docs/passage-profile.md](docs/passage-profile.md) for the format.

## License

Apache License 2.0 - see LICENSE file for details

## Contributing

Bug reports, feedback and region requests are very welcome — please open an issue or pull request on GitHub.

## Acknowledgments

- Signal K team for the plugin framework
- Dutch Hydrographic Office and Rijkswaterstaat for reference data
- OpenStreetMap and OpenSeaMap contributors for map tiles
- [Freeboard-SK](https://github.com/SignalK/freeboard-sk) (Apache-2.0) — the webapp's chart-source handling (Signal K `resources/charts` normalisation, built-in OSM/OpenSeaMap sources) and its simplified S-52 chart styling are adapted from Freeboard-SK, which in turn derives its S-52 symbology rules from [OpenCPN](https://github.com/OpenCPN/OpenCPN)'s s52plib
