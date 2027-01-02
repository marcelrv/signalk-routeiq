# Changelog

## Unreleased

### Added

- The route API accepts `outOfService` and `blockedStructures`: bridges and
  locks a route may not use as usual, or not at all.
- Each bridge and lock on a route has a clock time: `arriveSeconds` and
  `departSeconds`, in seconds from departure, with the sailing time (tide
  included) and the waits before it.
- The web app and the Freeboard panel show these times at every bridge and
  lock: arrival, wait and departure where there is a wait, else the passing
  time. A plan made with tides shows clock times; other plans show the time
  after departure.
- A bridge or lock that is counted as one stop with another shows whose wait it
  shares, in the web app and the Freeboard panel.
- A saved route (passage profile) and the GPX export store the times of every
  bridge and lock.
- A route request can mark its start, destination or a via with
  `snap: "usable"`: when the boat cannot leave the nearest water, the point may
  move to water it can use. A request without a marked point is unchanged.
- A newer version of an installed routing database is reported: in the web app
  (banner, badge, Update and Update all, Check now), the Freeboard panel and as
  a silent Signal K notification. The new setting "Routing database updates"
  (Off or Notify, default Notify) controls the daily check.
- "Download automatically" as a third value of that setting: newer versions of
  installed, enabled databases are installed in the background, between route
  calculations. A new file that does not load, or that was not yet loaded when
  the server crashed or lost power, is replaced by the previous one.
- Notes from the chart that a routing database selects (such as "numerous
  uncharted wells") are shown on a route that passes them, also inside a
  free-routing area. The web app and the Freeboard panel show one line per
  section, e.g. "3 chart notes"; the texts pop up on mouse-over or tap, and a
  click on a text shows the stretch on the map.
- `POST /databases/download` takes `onlyIfEnabled: true`, which refuses with 409
  when the database is disabled or no longer installed. "Update all" uses it.

### Changed

- The default wait at an opening bridge is 15 minutes instead of 30. A value
  saved in the settings stays as it is, and a bridge with its own wait in the
  routing data keeps that.
- A download that is not a routing database, or that this version cannot read,
  is refused and the installed database is kept.
- A download that finishes after the plugin was stopped, or after the routing
  data directory was changed, is saved but no longer loaded.
- A database download whose file cannot be loaded now answers with an error.
- `POST /databases/delete` and `/databases/enabled` still answer with success
  when the change was made but the routing data does not load after it; the
  reason is in `loadError`.
- A database download is given up only when no data arrives for 60 seconds,
  no longer after two minutes in total.

### Fixed

- A via point inside an open-water area no longer makes the route leave the area
  and come back.
- Opening bridges near a lock that stands open (such as Zoutkeetsbrug at the
  Westerkanaalschutsluis in Amsterdam) were counted without a wait, so the trip
  time was too short.
- A duration could read as "1h 60m".
- The arrival time now says when it is on a later day ("01:20+1"), and is
  rounded to the nearest minute.
- A database installed while the plugin was starting no longer leaves the vessel
  dimensions and position unread until a restart.

## 0.2.0 — 2026-12-08

Bundles routeiq-core 1.1.0.

### Added

- Warnings and failures carry a stable `code` and `params`.
- Route results include the `inputs` they were calculated with.

### Changed

- The routing engine is now a bundled internal package, `routeiq-core`.
- Invalid requests are rejected with 400.

### Fixed

- Routes from harbours no longer cross land to reach other water.
- Via points are reached directly, without running past them and back.
- Starts and destinations join the nearest waterway, and any line drawn to
  reach them is checked for depth.
- Lock waits and bridge crossings are counted correctly.
- Tide timelines that have gaps no longer drift out of step.
- Turning regions on or off and making graph edits keep the map in step with
  the data.

## 0.1.1 — 2026-11-26

### Added

- Listed in the App Store's "Plotter Extensions" category (#81).

### Fixed

- Clearing the route in the webapp also clears the distance, time and
  waiting line under it.
- The README shows cleanly in the App Store: no HTML comment or `<br>`
  tags printed as text.

## 0.1.0 — 2026-11-16

First stable release.

### Upgrade notes

- **Download your routing database again.** Databases built before this
  release are marked "unsupported" and not loaded.
- **Tides API Base URL is gone.** The tide plugins are found on this server
  automatically. With security on, the user asking for a route needs read
  access to tide data.
- Saved values of removed settings (see Removed) are ignored.

### Added

- Routes saved to Signal K and GPX exports keep their passage timing:
  duration, waits, departure and arrival (#50).
- Leg warnings are marked danger, caution or info; click one to show where
  it applies on the map (#59).
- A bridge clearance below the air draft is a danger warning.
- Click a bridge or lock in the route list to centre the map on it; click
  the route line to open that section in the route list.
- Overhead power lines get their own icon instead of showing as bridges.
- Unnamed route ends are named after a nearby harbour, lock, bridge or
  their water.
- `signalk-tidal-currents` is called in-process when it supports it; an
  unresponsive tide plugin is skipped for a minute.
- **API:** crossings carry `structure` and `passage`; itinerary points carry
  `coordIndex`; leg warnings carry `level` and `at`; route ends carry `name`
  and `nameSource`.

### Fixed

- Only bridges and locks the route actually passes are listed and charged
  a wait (#57).
- Freeboard keeps a route's vias through save and Optimise.
- Passing the same bridge or lock twice shows two rows, each with its own
  wait (#60).
- A lock with a bridge over its head is listed with its wait.
- Bridges or locks sharing a name are no longer merged.
- Routes from a harbour with a shallow exit no longer fail to find a path.
- Routes crossing between regions are checked against both regions' limits.
- Depth, width and air-draft limits compare to the centimetre.
- Selecting or hovering the route line highlights exactly one route-list
  section.
- Crossings with an invalid position get no map link (#62).
- Tides no longer read as "not installed" with SSL, another port or
  security on.

### Changed

- Tidal current comes only from `signalk-tidal-currents` stations;
  `signalk-tides` supplies heights only.
- **API:** `tide.source` is `"stations"` or `"heights"` (was
  `"height-estimate"`); `tide.stations` also lists height stations.
- The tide time difference shows only when a current was applied.
- Default average speed is 5 kn (was 6).

### Removed

- Settings: Tides API Base URL, Default Min Coast Distance, Max Tidal
  Current, Wrong Way Penalty, Line-of-Sight Sample Interval. Waypoint
  Simplification Tolerance, Line-of-Sight Search Radius, Eager-load Region,
  Proactive Load Radius and Max Loaded Regions are now fixed.
- `defaultCoastDistance` and `maxTidalCurrentKnots` from
  `GET /router/config`.
- Support for routing databases in the old POI format.

## 0.1.0-alpha.10 — 2026-11-09

### Added

- A vessel that fits under a closed opening span no longer waits for it to
  open. The check is air draft plus the air-draft safety margin against the
  span's closed height, which needs routing data that carries it. The
  crossing then reads "passes closed, no wait".
- Opening spans show their closed clearance in the crossing list and on the
  map, e.g. "(opening, closed 6.6m)".

### Changed

- Station and GRIB current markers share one hover box with speed, set
  (direction) and time.

### Fixed

- A bridge is listed once, with the span the route actually goes through,
  instead of once for every span. This needs routing data that marks which
  spans belong to one bridge; without it, spans are grouped by name as
  before, but the span shown is now the one the route line passes.
- GRIB current arrows now follow the tide slider while you drag it, instead
  of jumping only on release, and no longer blink while loading.
- The route pane no longer shows the 999 m "no limit" air draft.

## 0.1.0-alpha.9 — 2026-10-31

### Added

- Plan routes straight from the chart in Freeboard-SK 3.4+. Right-click
  to set start, destination and vias in any order, or tap a route to optimise
  it or find the best departure time. The panel gets 📍 buttons for the same.
- The itinerary names the waters each leg runs through ("3.1 km Waal,
  then 13.4 km Maas-Waalkanaal"), with warnings for uncharted depths and route
  notices. Needs routing data with water names; the published regions don't
  have them yet.

### Changed

- A 999 m ("no limit") width, and in Freeboard air draft, is no
  longer shown.

### Fixed

- Freeboard tide controls no longer need a vessel position.
- Best departure time works with tidal current stations alone.
- A route reshaped in Freeboard keeps its start and end waypoints.
- A long itinerary leg now scrolls instead of being cut off.

## 0.1.0-alpha.8 — 2026-09-23

### Added

- Hovering over a graph node or edge (with Show Nodes / Show Edges
  enabled) now shows a tooltip with its key info — for a node, depth and
  position; for an edge, distance, depth, traffic direction, air draft,
  width, and routing preference.
- S-57 vector chart layers now show place, water, and navaid names —
  towns, seas, regions, and buoy/beacon names — instead of leaving them
  unlabeled, and buoys/beacons render with real IALA-ish shapes (triangle,
  square, diamond, circle) by mark type instead of every mark being an
  identical colored dot.
- Chart layers in Settings > Charts can now be dragged to reorder,
  with a keyboard fallback, and each layer has its own opacity slider. Order,
  enabled state, and opacity are saved together and restored on reload.
  Stacking order across every chart layer, built-in and server-provided
  alike, is now controlled solely by this order instead of being fixed by
  chart scale or hard-coded panes.

## 0.1.0-alpha.7 — 2026-08-19

### Added

- Routes can now use water that is only deep enough for part of the day.
  Charted depths are referenced to the lowest astronomical tide, so the planner
  was treating every hour as low water and refusing channels that carry plenty
  under the keel an hour either side of high water. With tides switched on and a
  departure time set, each stretch is judged on the depth there when you would
  actually reach it, and the route pane shows both figures — the charted depth
  and the depth at passage — so a number that differs from the chart explains
  itself. Nothing changes with tides off.
  The tide counted is deliberately cautious. It is measured as a rise above the
  lowest water in the forecast window rather than trusting the height data to
  share the charts' reference level, which cannot be checked from here and would
  overstate the depth everywhere if it were wrong; and no tide is counted at all
  unless at least three stations within range agree. So the planner will
  sometimes decline water that is genuinely deep enough. It should not do the
  reverse — but this is estimated tidal data over charted soundings, not a
  survey, and the usual rule stands: verify against the chart before you rely
  on it.
- When a route has to wait for a region's routing data to be read in
  first, the planner now says which region it is waiting on instead of looking
  frozen. With dynamic loading, the first route into an area loads that area's
  data before it can answer, which takes seconds to the best part of a minute
  on a large region — until now with nothing on screen to say why.
- A route whose start or destination sits far from any charted waterway
  now says so. The planner joins such a point to the nearest waterway with a
  straight line, which is fine for the last few meters to a quay but is not a
  navigable answer over kilometers — and that leg is not depth-checked, because
  there is no charted water under it to check. Beyond 1.5 km it is reported as
  a coverage gap, usually meaning the routing data does not cover that stretch.
  Shorter connections are unchanged and stay out of the way. Previously both
  were reported the same way and the web app hid them entirely, so a route
  could quietly cross four kilometers of water nobody had charted.
- An autoload/disabled switch for each installed routing database, in
  Manage Routing Data. Disabling keeps the file on the device but stops the
  plugin loading it, so you can swap which regions are in play without
  deleting and re-downloading hundreds of megabytes. Switching takes effect
  immediately — no server restart — and a disabled region is dropped from the
  routing graph straight away rather than lingering until the next reboot.
  Databases you had already disabled by hand, by renaming them to
  `<name>.sqlite.disabled`, now show up in the list with a Disabled badge
  instead of vanishing from it.
- A downloaded routing database now has its checksum verified against
  the catalog before it's installed, so a corrupted or interrupted download
  is rejected instead of silently accepted. The catalog also gained support
  for databases hosted as GitHub Release assets rather than committed to the
  data repository, letting the data project host larger regions without
  bloating its own history — installing and updating look the same either
  way.

### Fixed

- The first route into a new area loaded far more routing data than the
  route needed, which is why it took so long and why the "loading" message
  named regions nowhere near where you were going. A route reserved the widest
  search area it might ever have to fall back on — about 1100 km around the
  straight line from start to destination — and read in every installed region
  touching it before searching. On a coast installed as separate regions that
  meant a route across a bay loading half the coastline; and since only a
  limited number of regions are kept in memory at once, the ones it had just
  loaded were dropped again and reloaded on the next route, over and over. A
  route now loads only the regions it is actually searching, and widens only if
  the search itself has to. Regions crossed on the way, without a waypoint in
  them, still load as before.
- A departure-time scan reloaded the same regions between every step it
  scanned, since each step counted as a finished route and released the data
  the next step immediately wanted back. The scan now holds its regions until
  it is done.
- Such a route could also be given up on as failed while the server was
  still working. The planner waited 30 seconds regardless; a full-country
  region can take longer than that to load. It now allows a request that is
  demonstrably waiting on routing data considerably longer, and if it does
  time out, says so in those terms rather than as a routing failure.
- A correction you made to an edge in the graph editor was lost the next
  time the routing data loaded. Changing a depth, width, headroom, cost or
  direction was saved to disk and applied straight away, but the region file's
  own figures came back on top of it at the next restart. Corrections now
  stick, including ones that make an edge *less* restrictive than the chart
  says — the case you would be correcting for after sounding a channel
  yourself. Only the fields you actually changed are held; everything else on
  that edge still follows the routing data, so re-downloading a region still
  brings you its updated figures for the rest. Corrections saved before this
  version are kept but stay cautious: nothing recorded which of their values
  you had set, so they are only applied where they are stricter than the
  region file. Edits to a node's depth were never affected, and added and
  deleted edges were always kept correctly.
- Where two neighboring routing databases overlap, every waterway they
  both describe was held twice in memory — 24,506 duplicated connections on the
  Connecticut/Rhode Island pair alone, concentrated on exactly the crossings a
  route between the two regions has to use. They are now merged into one, and
  where the two disagree about depth, headroom or width, the more cautious
  figure is kept. Nothing about which route you get changes; the planner just
  stops doing the same work twice at every regional boundary, and loading a
  second overlapping region is slightly faster than before.
- A route with a long open-water leg — the ocean-tiled US East Coast
  data has some that take three to four hours at cruising speed — could run
  noticeably longer than its ETA if the tide changed partway across. The
  current was sampled once, at the moment the leg began, and held for the
  whole crossing; it's now resampled every 30 minutes of actual transit, so
  a current that turns foul partway through is caught instead of assumed
  away for hours. Short legs, the great majority, already took only one
  sample and are unaffected.
- A route whose search had to reach unusually far — a long offshore
  leg, or a via point a long way from the rest — could load enough routing
  data into memory at once to crash the server, taking every other route
  request down with it until it restarted. The amount of data a single
  search is allowed to pull in now has a memory-aware ceiling, sized to the
  device it's running on rather than a fixed number, so a Raspberry Pi and a
  full server each get a sensible limit. A search that would exceed it stays
  narrower instead — the same graceful fallback already used whenever a
  search comes up short for any other reason — rather than the server
  going down.
- Clicking a point of interest could show two overlapping popups —
  the usual "Route from / Route to" one, plus a leftover hover label stuck
  on top of it, or occasionally a route silently starting from the clicked
  point underneath. Clicking a POI now cleanly shows just the one popup.

## 0.1.0-alpha.6 — 2026-08-07

### Added

- If something goes wrong during startup — an incompatible browser, a
  missing file — the loading screen now says what happened, with a button to
  dismiss it and carry on, instead of sitting on a spinner with no explanation.

### Changed

- A route result's `totalSeconds` now includes time spent waiting at
  locks and opening bridges, not just time spent moving — so a client reading
  it as pure travel time will be off by roughly an hour for each lock or bridge
  crossed. `totalSecondsNoTide` includes the same waits, deliberately, so
  comparing the two isn't skewed into looking like a tide saving. The waiting
  time is also broken out on its own, per leg as `leg.waitSeconds` and for the
  whole route as `totalWaitSeconds`.

### Fixed

- A lock could appear twice in the itinerary — once under its own name
  with no waiting time against it, and once as a nameless "Lock" carrying the
  hour. The name and the wait now sit on the same entry. The route's estimated
  duration was always right; it was the list that did not add up on screen.
- The planner could hang on "Loading Routing Data" forever on older
  tablets and chart plotters, without ever showing a connection retry. It now
  connects and retries normally on those devices too.
- The planner needed internet just to start, because the map library it
  draws on was loaded from the web. It's now bundled with the plugin, so the
  app starts offline. Base map tiles still need a network; for offline charts,
  use a Signal K chart provider.

## 0.1.0-alpha.5 — 2026-08-03

### Added

- Routes now allow time for locks and opening bridges. A route through
  the Zeeland delta crosses four locks and eight opening spans, and was reported
  as if every one of them were standing open. Defaults of 60 and 30 minutes,
  set under Plugin Config and adjustable per route under ☰ → Routing, are
  counted once per crossing towards the estimated duration and arrival time.
  Fixed spans cost nothing: you either fit under one or the route should not be
  crossing it. The wait is deliberately kept out of the routing cost, so it
  changes what a route is expected to take but never which way it goes. A
  routing database that carries a figure for a specific lock or bridge overrides
  both, though nothing emits that yet.
  A wait is spent where it happens, not added to the end: an hour in a lock puts
  every later leg an hour further into the tide, and sampling the flow field
  without that was the wrong-clock-time problem these waits exist to remove.
  Crossings close together along the route count as one obstacle, because the
  list is built from nearby points of interest and cannot tell which of several
  parallel structures a vessel actually uses: two lock chambers side by side are
  one locking, and a footbridge beside its road bridge is one opening. A lock
  absorbs the spans over its own heads — they open with it. Where the routing
  data records which lock a route went through, the lock's whole extent is used
  rather than a radius around its entry: the bridge over the Krammersluizen's
  far head is 316 m from the entry going north and 113 m going south, so a fixed
  radius charged an extra half hour in one direction only. Two locks never merge
  into one, however tightly they abut.
- The waiting time is shown where the travel time is. It appears in the
  route summary, on each leg that has one, and against the lock or bridge that
  causes it. The summary, the turn list and the expanded leg detail now all take
  their times from the same source, so they agree with each other and with the
  total — previously the collapsed turn list was distance over average speed, so
  expanding a turn showed a different figure from the one above it.
- The departure planner shows the distance of each departure. A
  tide-aware scan can pick a different route at different times, so a row that
  is slower because its route is several miles longer used to look identical to
  one that is slower because the tide is against it.
- The travel-time column switches to arrival time, from the control above
  it. Arrivals that land on a later day are marked (`06:41+1`) rather than
  showing a bare clock time that reads as arriving before departure. The choice
  is remembered.

### Changed

- The settings panel's tab body scrolls on every screen size, and its
  close button no longer scrolls out of reach on narrow ones. Which tab
  scrolled previously depended on how tall its content happened to be.
- "Backend URL" moves out of the Routing settings into its own
  "Advanced" section — it decides which server answers, not what is asked of it.

### Fixed

- A routing-data directory holding databases built by different pipeline
  versions could fail to load. Column availability was merged across every
  loaded database and then applied to all of them, so a query naming a column
  that only some of them have failed for the rest. Each database is now read
  with its own columns.

## 0.1.0-alpha.4 — 2026-08-01

### Added

- A fifth App Store screenshot, `img/webapp-departures.jpg` — the
  departure planner mid-scan. Regenerate it with
  `./scripts/screenshots.sh webapp-departures`.
- The departure planner can be cancelled while it is still scanning,
  keeping the departures found so far, and can page the window backwards and
  forwards 12 hours at a time. Cancelling, paging, or closing the planner drops
  the request, which is what stops the server calculating a window nobody is
  looking at any more.

### Changed

- The departure planner now fills in as it scans instead of showing a
  spinner until every departure has been calculated. A scan is one full route
  calculation per hour of the window and can run for minutes on a long passage;
  `POST /route/departures` now streams each result as newline-delimited JSON to
  a client that asks for it (`Accept: application/x-ndjson`), and answers with
  the same single JSON document as before to one that does not.
- The scan works coarse to fine — both ends of the window first, then
  the midpoint of each interval, and so on — rather than hour by hour from the
  start. The shape of the day is legible after a handful of results, which is
  usually enough to see where the good departures are long before the scan ends.
  The colour ramp and the ★ re-scale as results land.
- A route saved from the webapp now carries the same numbered waypoints
  as one saved from the plotter panel. The two save by different routes — the
  webapp posts to the plugin, which writes the resource itself, while the panel
  hands its points to Freeboard-SK, which writes its own — and the webapp's
  omitted waypoint names altogether. The same route saved from the two windows
  produced two different waypoint lists.
- The Freeboard-SK plotter panel's departure list streams too, laying
  the whole window out at once and filling it in coarse to fine as results
  arrive, instead of showing "Scanning departures…" until the last one lands.
  Hiding the list drops the request, which stops the server calculating the rest.
- Paging the departure window by 12 hours no longer recalculates the
  half it already has. A 24 h window moved half its own width overlaps itself by
  13 of its 25 steps — same route, same constraints, the same departure times to
  the millisecond — so only the 12 that are genuinely new are requested, and
  paging back to a window already seen calculates nothing at all. Kept results
  are discarded as soon as anything that would change a travel time changes.
- A draft, beam or air draft that still cannot be read no longer fails
  the request. It is dropped and the route is planned against the dimensions
  configured on the server, with a `vessel_dimension_ignored` warning in the
  route result — shown in the planner's warnings and as a toast, and logged.
  Dropping rather than zeroing is deliberate: the engine's fallbacks (2.0 m
  draft, 4.0 m beam) keep the depth and air-draft constraints doing their job.
  `PUT /vessel`, where an admin writes the server-wide defaults by hand, still
  answers 400 — as does an unusable `minCoastDistance`.
- A release now chooses its npm dist-tag based on what is already
  published. While no stable version exists, a pre-release publishes as `latest`,
  so `npm install signalk-routeiq` and the Signal K App Store resolve to the
  current build rather than to whichever version happened to be tagged first.
  Once a stable version ships, pre-releases publish under their own channel
  (`alpha`) and leave `latest` on the stable build. The `alpha` tag stops
  advancing while `latest` is carrying pre-releases, because a publish can set
  only one tag and npm's trusted publishing cannot authenticate a tag change
  afterwards. For the same reason, a release whose registry check cannot be
  answered — an outage, a 5xx, a response that isn't a package document — now
  fails without publishing instead of guessing a tag it would be unable to move.
  Applies from the next release; `latest` for 0.1.0-alpha.3 was set by hand.

### Fixed

- The settings panel could run off the bottom of the window with no way
  to scroll it. The Charts tab is as long as the server has charts — with 18 of
  them the panel ended 126 px below the viewport, and everything past that was
  unreachable. It is now bounded to the window and the tab body scrolls, with
  the header and its close button staying put. Narrow and short screens already
  turned the panel into a scrolling side sheet; this is the same idea for a
  desktop window.
- The App Store listing showed the raw `<img src="public/icon.svg" …>`
  tag as text instead of the icon. Its README renderer does not allow inline
  HTML; the icon is now a Markdown image, with an absolute raw URL so it also
  resolves on npmjs.com where a relative path does not.
- The web app showed Signal K's own favicon in the browser tab, because
  it declared none of its own and the browser fell back to the server root. It
  now uses the RouteIQ icon. The title leads with the name too — a tab truncated
  "SignalK RouteIQ Nautical Route Planner" down to "SignalK RouteIQ Nau…", so
  the app looked like the server it runs on.
- The departure time used for tide-aware routing was the moment the page
  was opened, not the current time. The field was filled in once, when the tide
  panel first appeared, and then only ever refilled if it was empty — so ticking
  "Consider tide" an hour later, planning a route, or scanning for the best
  departure all worked from an hour in the past, silently. It now tracks the
  clock until a departure is actually chosen, either by editing the field or by
  picking a row in the departure planner. Affected the webapp and the
  Freeboard-SK plotter panel alike.
- The departure planner mixed clock formats in one dialog — its rows are
  24 h, but the window it covers was rendered in whatever the locale preferred,
  so an en-US browser put "08:50 PM" directly above a column reading "20:50".
  The window heading and the row tooltips are now 24 h too, in the webapp and in
  the plotter panel.
- Saving a reshaped route from the Freeboard-SK plotter panel failed with
  "Operation could not be completed" and a wall of schema errors. Signal K's
  route schema requires every `coordinatesMeta` entry to carry a name or an
  href, and the host builds one entry per waypoint from that waypoint's name —
  so the unnamed points RouteIQ generated between start and destination became
  empty objects the server rejected. Reshaping a route into dozens of graph
  nodes made this certain rather than occasional. Generated waypoints are now
  numbered `WP1` upwards, except that the start and destination keep whatever
  the route already called them if they were named at all.
- Routing failed outright with "Invalid draft — expected a number in
  meters" on a server whose vessel draft was set. Signal K's `design.draft` is
  not a plain number — its value is an object (`{maximum, minimum, current}`) —
  and the webapp forwarded it verbatim as a routing override whenever the plugin
  had no draft of its own. A dimension is now read from that shape (and from a
  draft stored as text, `"2"`), both in the plugin and in the webapp.
- The "Consider tide" panel — including the "Best…" departure-planner
  button — could be missing from the webapp entirely, while working fine in the
  Freeboard-SK plotter extension for the same boat. The webapp checked tide
  availability against the map's hardcoded placeholder center (`[45.5, -1.0]`)
  at connect time, racing the vessel's actual position, which only arrives once
  `fetchBoatData()`'s request resolves and re-centers the map moments later. If
  the placeholder location happened to have no tide coverage, the whole panel
  stayed hidden and was never re-checked. It now re-checks against the vessel's
  real position as soon as that arrives. The plotter extension was unaffected —
  it awaits the real position before its first check.
- A route being planned somewhere the boat isn't (a different cruising
  ground entirely) kept the tide panel keyed to the vessel's position even
  after routing elsewhere, so a route with tide coverage along it could still
  show the panel hidden. Every (re)route now also re-checks tide availability
  against the route's own midpoint, throttled to at most once per 5 nm of
  movement so dragging a waypoint doesn't spam the check.

## 0.1.0-alpha.3 — 2026-07-27

### Fixed

- A first-time install could never reach the Data Manager, so there was
  no way to download the first routing database. With none installed the app sat
  on "Loading Routing Data — Waiting for server..." indefinitely: it waited for
  an endpoint that only answers once a routing graph is loaded, which cannot
  happen before the first download. It now recognises the empty install and opens
  the Data Manager on the Available tab, one click from the first download.
- Vessel dimensions stayed blank after that first download until the page
  was reloaded, because they had been requested once at startup while the
  routing engine was still unavailable.
- `./scripts/screenshots.sh` could produce a passing screenshot of a
  failed route — the waits for the route summary and the departure scan swallowed
  their own timeouts. They now fail the shot, which captures a `*.FAILED` image
  for diagnosis instead of publishing a misleading one.

## 0.1.0-alpha.2 — 2026-07-26

### Added

- `signalk.recommends` lists `signalk-tidal-currents`, `signalk-tides`
  and `@signalk/freeboard-sk` so the App Store links the optional companions.
- Four App Store screenshots under `img/`, declared in
  `signalk.screenshots` and shipped via `files`. Regenerate them with
  `./scripts/screenshots.sh`.
- `repository`, `bugs`, `homepage` and `author` to `package.json`. The
  App Store derives its GitHub and Issues links from these, and the registry
  clones the repository to run the test suite — without them a plugin scores
  zero for tests however many it actually has.

### Changed

- Stopping or disabling the plugin now finishes closing its routing
  database before Signal K moves on, so a stop immediately followed by a start
  can no longer trip over itself, and a database left over from an earlier start
  is always closed rather than abandoned.
- Routes to a destination that sits away from the routing network skip
  a redundant nearest-waterway search, and opening a user-edits overlay now
  prepares its queries once instead of once per edge. Both are faster, with
  identical results.
- Routing databases now default to the plugin's own Signal K data
  directory (`<config>/plugin-config-data/signalk-routeiq/routing-data`) instead of
  `./data/` inside `node_modules`, where npm discarded them on every plugin
  update. Existing configurations keep the directory they have.
- CI now calls the shared `SignalK/signalk-server` plugin-CI reusable
  workflow (with a separate lint job), which is what the App Store registry
  credits. armv7 is disabled there: it runs Node 20, which has no `node:sqlite`
  and rejects `--experimental-sqlite` outright.
- `--experimental-sqlite` moved from CI's `NODE_OPTIONS` into the
  `test` script, so tests run identically on Windows and macOS runners.

### Removed

- The plugin router no longer serves the web UI under
  `/plugins/signalk-routeiq/`. The server gates all of `/plugins` behind admin
  auth, so that copy was invisible to read-only users — and broken for admins
  too, because the page derives its API base from its own URL and so requested
  `/plugins/signalk-routeiq/signalk/v1/api/router/...`, which is not where the
  API is mounted (404). The webapp is unaffected: it is published at
  `/signalk-routeiq/` by the `signalk-webapp` keyword and calls the public
  `/signalk/v1/api/router/...` endpoints. The admin-only API under
  `/plugins/signalk-routeiq/router/` is unchanged.

### Fixed

- Saving the plugin configuration on a fresh install failed with a 404.
  The API handler was only created in `start()`, so on an install that was not
  yet enabled `registerWithRouter()` threw and Signal K never mounted the plugin
  router — taking its own `POST /plugins/signalk-routeiq/config` route with it.
- Saving the plugin configuration could leave routing unavailable until
  the Signal K server was restarted, with every route request answering
  "Routing engine not ready, still initializing". Signal K stops and restarts the
  plugin on each save, and the two halves could overlap — the shutdown
  discarding the routing database the restart had just finished loading.
- Downloading or deleting a routing database while the plugin was still
  starting up, or while another download was completing, could leave routing
  unavailable the same way, and left the abandoned database's worker thread
  running — one per occurrence — for as long as the server stayed up.
- Route requests arriving while a routing database was being swapped in
  (after a download or delete) could reach that database as it was closing,
  instead of getting a plain "not ready" answer for the moment the swap takes.
- On Windows, re-downloading a routing database after a failed startup
  reported an internal error instead of retrying the file replacement. The retry
  path assumed a database was already open, which is exactly what is not true
  when the download is meant to repair a broken one.
- The Freeboard-SK plotter extension assets (`plotterext/`) were missing
  from the published package, so the RouteIQ panel failed to load in Freeboard-SK
  on an npm install.
- The App Store icon did not render. `public/icon.svg` declared only a
  `viewBox`, so it had no intrinsic size; it now sets `width`/`height` as well.
- `signalK.url` pointed at the wrong GitHub owner.

### Documentation

- The tide settings and README no longer describe `signalk-tides` as
  required. Both tide sources are optional and independent — with neither
  installed, routes fall back to plain distance.

## 0.1.0-alpha.1 — 2026-07-25

First alpha release. Offline-first, vessel-aware nautical route planning
for a small set of test regions (parts of the Netherlands and the US East
Coast). Not yet suitable for real-world passage planning — see the README
for details and current coverage.
