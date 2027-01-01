/**
 * Notes from the chart ("3 chart notes"), in the real web app and the real
 * Freeboard panel: one line per section, the texts in a popup on mouse-over,
 * tap and keyboard focus. No Signal K needed: the API is mocked, as in
 * crossing-times.mjs.
 *
 * Run (see README.md for the container invocation):
 *   node chart-notes.mjs
 */
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = (p) => fileURLToPath(new URL('../../' + p, import.meta.url));
const PUBLIC_DIR = process.env.PUBLIC_DIR || repo('public');
const PANEL_DIR = process.env.PLOTTEREXT_DIR || repo('plotterext');
const BUS_DIR = process.env.BUS_DIR || repo('node_modules/signalk-plotterext-bus/dist');
const SHOTS = process.env.SHOTS || '/shots';
const TYPES = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

// The fake chartplotter: one visible route, and the panel in an iframe.
const HOST_PAGE = `<!doctype html><meta charset="utf-8">
<style>body{margin:0}iframe{border:0;width:min(360px,100vw);height:100vh;display:block}</style>
<script type="module">
import { HostConnection, windowPort } from "./bus/host.js";
const frame = document.createElement("iframe");
frame.src = "panel.html";
document.body.appendChild(frame);
let points = [{ position: [5.0, 52.0], name: "Start" }, { position: [5.3, 52.0], name: "Destination" }];
new HostConnection({
  port: windowPort(frame.contentWindow),
  hostInfo: { host: "fake", hostVersion: "1", apiVersion: "1", capabilities: ["routes", "map", "overlays.data"] },
  context: { id: "routeiq-panel", kind: "panel" },
  methods: {
    "route.list": () => ({ routes: [{ routeId: "r1", name: "Test", pointCount: points.length, rev: 1 }] }),
    "route.get": () => ({ routeId: "r1", points, rev: 1 }),
    "route.replace": (p) => { points = p.points; return { rev: 2 }; },
    "map.center": () => ({}),
    "overlay.setData": (p) => { window.drawn = p.data.features.map((f) => f.geometry.coordinates); return {}; },
    "map.fitBounds": (p) => { window.fitted = p.bounds; return {}; },
  },
});
</script>`;

const server = createServer(async (req, res) => {
  const url = normalize(decodeURI(req.url.split('?')[0])).replace(/^(\.\.[/\\])+/, '');
  let file;
  if (url === '/ext/host.html') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(HOST_PAGE);
  }
  if (url.startsWith('/ext/bus/')) file = join(BUS_DIR, url.slice('/ext/bus/'.length));
  else if (url.startsWith('/ext/')) file = join(PANEL_DIR, url.slice('/ext/'.length));
  else file = join(PUBLIC_DIR, url === '/' ? 'index.html' : url);
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}/`;

/* ---------- the mocked route ---------- */

const at = (lon) => ({ latitude: 52.0, longitude: lon });
const LONG =
  'Gas and oil well structures. Numerous uncharted gas and oil well structures, pipes, piles and stakes, ' +
  'some submerged, may exist within the limits of this chart. Mariners are advised to use caution. ' +
  'https://example.invalid/averyveryverylongaddresswithoutanyspaceinitatallthatmustwrapsomewhere';

const stretch = (from, to, start, distance) => ({
  coordIndex: from,
  toCoordIndex: to,
  distanceFromStart: start,
  distance,
  bounds: [5.02, 51.99, 5.04, 52.01],
});
// Partway a segment: only this part may be highlighted.
const PART = { ...stretch(0, 1, 1400, 1300), ends: [[5.02, 52.0], [5.04, 52.0]] };
const note = (text, where, more = {}) => ({
  type: 'notice',
  level: 'caution',
  severity: 1,
  text,
  chartNote: true,
  code: 'NOTICE',
  params: {},
  message: text,
  at: [where],
  ...more,
});
const shallow = {
  type: 'shallow',
  level: 'danger',
  message: 'Too shallow: 1.0 m',
  code: 'SHALLOW',
  params: {},
  at: [stretch(2, 3, 7000, 3400)],
};

/** Leg 1: only chart notes. Leg 2: one chart note, and too shallow. Leg 3: a
 *  chart note the server calls a danger, and a line notice. */
function mockRoute() {
  const lons = [5.0, 5.1, 5.2, 5.3];
  const waters = (...warnings) => [{ distance: 6850, warnings }];
  const point = (i, kind, leg) => ({
    ...at(lons[i]),
    kind,
    coordIndex: i,
    distanceFromStart: i * 6850,
    ...(leg ? { courseToNext: 90, leg: { distance: 6850, seconds: 2200, ...leg } } : {}),
  });
  return {
    type: 'FeatureCollection',
    features: lons.slice(1).map((lon, i) => ({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: [[lons[i], 52.0], [lon, 52.0]] },
      properties: { distance: 6850, minDepth: 4, maxAirDraft: 20 },
    })),
    totalDistance: 20550,
    totalSeconds: 6600,
    waypoints: lons.map(at),
    crossings: [],
    warnings: [],
    itinerary: [
      point(0, 'start', {
        minDepth: 4,
        waters: waters(
          note(LONG, PART),
          note('Shoal reported.', stretch(0, 1, 3000, 50)),
          note(LONG, { ...PART, distanceFromStart: 5000, ends: [[5.07, 52.0], [5.08, 52.0]] }),
        ),
      }),
      point(1, 'turn', {
        minDepth: 1,
        warnings: [shallow],
        waters: waters(note('Shoal reported.', stretch(1, 2, 8000, 50))),
      }),
      point(2, 'turn', {
        minDepth: 4,
        waters: waters(
          note('Dangerous wreck', stretch(2, 3, 15000, 50), { level: 'danger', severity: 2 }),
          note('Line not surveyed', stretch(2, 3, 15000, 50), { chartNote: undefined }),
        ),
      }),
      point(3, 'end'),
    ],
  };
}

async function mockApi(page) {
  await page.route('**/signalk/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (body, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (path.endsWith('/router/route')) return json(mockRoute());
    if (path.endsWith('/databases/status'))
      return json({ loaded: true, filenames: ['mock.sqlite'], available: 1 });
    if (path.endsWith('/router/config')) return json({ averageSpeedKnots: 6 });
    if (path.endsWith('/tides/status')) return json({ available: false });
    return json({}, 404);
  });
  await page.route(/openstreetmap|openseamap/, (route) => route.abort());
}

/* ---------- checks ---------- */

function equal(what, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}

/**
 * The same for both screens.
 * @param ui.root     locator of the list
 * @param ui.warnings selector of the ordinary warnings
 * @param ui.unfolded gives, per section, whether its details are open
 */
async function check(page, ui, touch, shot) {
  const { root } = ui;
  const lines = root.locator('.chart-notes-line');
  const popup = root.locator('.chart-notes-popup').first();
  const line = lines.first();
  const shown = async (what, want) => {
    await popup.waitFor({ state: want ? 'visible' : 'hidden', timeout: 2000 }).catch(() => {
      throw new Error(`${what}: popup should be ${want ? 'open' : 'closed'}`);
    });
  };

  equal('lines', await lines.allTextContents(), ['2 chart notes', '1 chart note']);
  equal('line visible', [await lines.nth(0).isVisible(), await lines.nth(1).isVisible()], [true, true]);
  equal('ordinary warnings', await root.locator(ui.warnings).allTextContents(), [
    'Too shallow: 1.0 m',
    'Dangerous wreck',
    'Line not surveyed',
  ]);
  const unfolded = await ui.unfolded();
  equal('a section with only chart notes stays folded', unfolded[0], false);
  await shown('at first', false);

  if (touch) {
    await line.tap();
    await shown('tap', true);
    await page.screenshot({ path: join(SHOTS, shot + '.png') });
    await line.tap();
    await shown('second tap', false);
    await line.tap();
    await shown('third tap', true);
  } else {
    await line.hover();
    await shown('mouse-over', true);
    await page.screenshot({ path: join(SHOTS, shot + '.png') });
    // Down into the popup: it must not close on the way.
    await popup.locator('.chart-note').nth(1).hover();
    await shown('mouse in the popup', true);
    await root.locator(ui.header).last().hover();
    await shown('mouse gone', false);
    await line.click();
    await root.locator(ui.header).last().hover();
    await shown('clicked open', true);
    await line.press('Escape');
    await shown('Escape', false);
    // Also with the mouse on it, and from a text in the popup.
    await line.hover();
    await shown('mouse back', true);
    await line.click();
    await shown('clicked open again', true);
    await line.press('Escape');
    await shown('Escape under the mouse', false);
    await root.locator(ui.header).last().hover();
    await line.press('Enter');
    await popup.locator('.chart-note').first().press('Escape');
    await shown('Escape in the popup', false);
    equal('focus after Escape', await line.evaluate((e) => e === e.ownerDocument.activeElement), true);
    await line.press('Enter');
    await shown('Enter', true);
    await line.press('Enter');
    await shown('Enter again', false);
    // Tab away and back.
    await line.evaluate((el) => el.blur());
    await line.focus();
    await shown('focus', true);
  }
  equal('folded still', (await ui.unfolded())[0], false);

  // The popup fits between the edges of its list.
  const over = await popup.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return [r.left >= 0, r.right <= el.ownerDocument.documentElement.clientWidth, el.scrollWidth <= el.clientWidth];
  });
  equal('popup fits', over, [true, true, true]);

  const first = popup.locator('.chart-note').first();
  await (touch ? first.tap() : first.click());
  await ui.moved();
}

async function web(page, touch, size) {
  await page.goto(BASE);
  await page.waitForSelector('#loading-overlay', { state: 'hidden', timeout: 20000 });
  const box = await page.locator('#map').boundingBox();
  await page.mouse.click(box.x + box.width * 0.45, box.y + box.height * 0.35);
  await page.waitForTimeout(500);
  await page.mouse.click(box.x + box.width * 0.6, box.y + box.height * 0.45);
  await page.waitForSelector('.route-node', { state: 'attached', timeout: 10000 });
  await page.waitForTimeout(600); // pane slide-in
  await check(
    page,
    {
      root: page.locator('#route-nodes'),
      header: '.node-label',
      warnings: '.leg-warn-text',
      unfolded: () =>
        page.locator('.route-leg').evaluateAll((l) => l.map((e) => e.classList.contains('expanded'))),
      moved: async () => {
        await page.waitForFunction(
          () => globalThis.document.querySelector('.route-leg')?.classList.contains('selected'),
          null,
          { timeout: 3000 },
        );
        // Thick lines: the two parts; no whole segment once the mouse is gone.
        const box = await page.locator('#map').boundingBox();
        if (!touch) await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.8);
        const thick = () => page.locator('#map path[stroke-width="7"][stroke-opacity="1"]').count();
        for (let i = 0; i < 20 && (await thick()) !== 2; i++) await page.waitForTimeout(100);
        equal('highlighted parts', await thick(), 2);
        await page.screenshot({ path: join(SHOTS, `web-picked-${size}.png`) });
      },
    },
    touch,
    `web-notes-${size}`,
  );
}

async function panel(page, touch, size) {
  await page.goto(BASE + 'ext/host.html');
  const frame = page.frameLocator('iframe');
  await frame.locator('#btn-calc:not([disabled])').click({ timeout: 15000 });
  await frame.locator('.chart-notes').first().waitFor({ state: 'attached', timeout: 10000 });
  const root = frame.locator('#itinerary');
  await root.scrollIntoViewIfNeeded();
  await check(
    page,
    {
      root,
      header: '.it-label',
      warnings: '.it-warn > span:last-child',
      // A leg with nothing else to show has no fold at all.
      unfolded: () =>
        root.locator('.it-leg').evaluateAll((l) =>
          l.map((e) => !!e.querySelector('.it-details') && !e.classList.contains('collapsed')),
        ),
      moved: async () => {
        await page.waitForFunction(() => globalThis.fitted?.[0] === 5.02, null, { timeout: 3000 });
        equal('drawn', await page.evaluate(() => globalThis.drawn), [
          [[5.02, 52], [5.04, 52]],
          [[5.07, 52], [5.08, 52]],
        ]);
      },
    },
    touch,
    `panel-notes-${size}`,
  );
}

await mkdir(SHOTS, { recursive: true });
const browser = await chromium.launch();
let failed = 0;
for (const [size, viewport, touch] of [
  ['desktop', { width: 1366, height: 768 }, false],
  ['tablet', { width: 820, height: 1180 }, true],
  ['phone', { width: 360, height: 740 }, true],
]) {
  for (const [name, run] of [['web', web], ['panel', panel]]) {
    const context = await browser.newContext({
      viewport,
      hasTouch: touch,
      isMobile: touch,
      locale: 'en-GB',
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    try {
      await mockApi(page);
      await run(page, touch, size);
      equal('page errors', errors, []);
      console.log(`ok   ${name} ${size}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${name} ${size}: ${e.message}`);
      await page.screenshot({ path: join(SHOTS, `fail-${name}-${size}.png`) }).catch(() => {});
    }
    await context.close();
  }
}
await browser.close();
server.close();
process.exit(failed ? 1 : 0);
