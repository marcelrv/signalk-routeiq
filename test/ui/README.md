# UI end-to-end tests (Playwright)

Validates the webapp against a **live SignalK server** with routing data loaded
(default `http://localhost:3000/signalk-routeiq/`, override with `BASE_URL`).

Covers: page load, settings Routing/View tabs + switch toggles, left-click
waypoint placement, drag-on-route via insertion, undo/redo (buttons and
Ctrl+Z/Y), right-click context menu, manual draw mode (dashed-orange straight
legs), clear-route confirmation, and the mobile bottom-sheet/slide-over layout
with >=44 px tap targets. Screenshots land in `/shots`.

Run via Docker (no local node/browsers needed):

```bash
mkdir -p /tmp/ui-shots
docker run --rm --network host -e PLAYWRIGHT_BROWSERS_PATH=/ms-playwright -e HOME=/tmp \
  -v "$PWD/test/ui:/tests" -v /tmp/ui-shots:/shots -w /tests \
  mcr.microsoft.com/playwright:v1.54.0-noble \
  sh -c "npm init -y >/dev/null && npm i playwright@1.54.0 --no-audit --no-fund >/dev/null && node ui-e2e.mjs"
```

## boot-guard.mjs

Separate, and needs **no SignalK server** — it serves `public/` statically and
checks the three ways startup fails on an old or offline device: a browser
without `AbortSignal.timeout`, an uncaught exception during startup, and the
unpkg.com map libraries being unreachable. In each case the loading overlay must
say what went wrong instead of spinning forever.

```bash
docker run --rm -e PLAYWRIGHT_BROWSERS_PATH=/ms-playwright -e HOME=/tmp \
  -v "$PWD/test/ui:/tests" -v "$PWD/public:/public:ro" -w /tests \
  mcr.microsoft.com/playwright:v1.54.0-noble \
  sh -c "npm init -y >/dev/null && npm i playwright@1.54.0 --no-audit --no-fund >/dev/null && node boot-guard.mjs"
```

Point `PUBLIC_DIR` elsewhere to test a different build of the page. Note that
npm writes `package.json` and `node_modules` into `test/ui` as root; delete them
afterwards if you care about a clean tree.

## crossing-times.mjs

Needs **no SignalK server** either: it serves `public/`, `plotterext/` and the
plotter bus client, mocks the API, and runs the Freeboard panel inside a small
fake host page. It checks the arrival, wait and departure times at bridges and
locks in the web app and the panel, for a dated plan that crosses midnight, an
undated plan and a result without times, at 1366x768 and 360x740, including
that nothing overflows. Screenshots land in `SHOTS` (default `/shots`).

Run from the repo root, after `npm ci`:

```bash
mkdir -p /tmp/ui-shots /tmp/ui-run && cp test/ui/crossing-times.mjs /tmp/ui-run/
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -e PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
  -v "$PWD:/repo:ro" -v /tmp/ui-run:/tests -v /tmp/ui-shots:/shots -w /tests \
  -e PUBLIC_DIR=/repo/public -e PLOTTEREXT_DIR=/repo/plotterext \
  -e BUS_DIR=/repo/node_modules/signalk-plotterext-bus/dist \
  mcr.microsoft.com/playwright:v1.57.0-noble \
  sh -c "npm init -y >/dev/null && npm i playwright@1.57.0 --no-audit --no-fund >/dev/null && node crossing-times.mjs"
```

With `playwright` and its Chromium installed where Node finds them,
`SHOTS=/tmp/ui-shots node test/ui/crossing-times.mjs` works without the other
variables.

## chart-notes.mjs

Runs like `crossing-times.mjs` (same variables, same container command with the
other file name). It checks the "3 chart notes" line and its popup in the web
app and the panel: mouse-over, tap, keyboard, and a click on a text, at desktop,
tablet and phone size.
