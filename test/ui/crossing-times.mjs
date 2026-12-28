/**
 * The times at bridges and locks, in the real web app and the real Freeboard
 * panel. No Signal K needed: the API is mocked, and the panel runs inside a
 * small host page built on the plotter bus's own host side.
 *
 * Checks a dated plan crossing midnight, an undated plan and a result without
 * times (an older server), at a plotter and at a phone size.
 *
 * Run (see README.md for the container invocation):
 *   node crossing-times.mjs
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
  hostInfo: { host: "fake", hostVersion: "1", apiVersion: "1", capabilities: ["routes", "map"] },
  context: { id: "routeiq-panel", kind: "panel" },
  methods: {
    "route.list": () => ({ routes: [{ routeId: "r1", name: "Test", pointCount: points.length, rev: 1 }] }),
    "route.get": () => ({ routeId: "r1", points, rev: 1 }),
    "route.replace": (p) => { points = p.points; return { rev: 2 }; },
    "map.center": () => ({}),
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

const LONG_NAME =
  'Koningin Wilhelminabrug over the Amsterdam-Rijnkanaal near Nieuwegein-Zuid (opening span)';
const at = (lon) => ({ latitude: 52.0, longitude: lon });

/** A bridge or lock as the server lists it. */
const crossing = (type, name, structure, lon, dist, arrive, wait, more = {}) => ({
  type,
  name,
  structure,
  passage: 0,
  position: at(lon),
  distanceFromStart: dist,
  arriveSeconds: arrive,
  departSeconds: arrive + wait,
  ...(wait ? { waitSeconds: wait } : {}),
  ...more,
});

/** Sailing 6000 s at 6 kn plus a 60 and a 15 minute wait. */
function mockRoute(variant) {
  const crossings = [
    crossing('bridge', 'Spoorbrug (fixed, 12.0m)', '1', 5.05, 3700, 1200, 0, { subtype: 'fixed' }),
    crossing('lock', 'Prinses Beatrixsluis', '2', 5.1, 7400, 2400, 3600),
    crossing('bridge', 'Sluisbrug (opening span)', '3', 5.1, 7450, 6030, 0, { subtype: 'opening' }),
    crossing('bridge', LONG_NAME, '4', 5.2, 13900, 8100, 900, { subtype: 'opening' }),
  ];
  if (variant === 'old') {
    for (const c of crossings) {
      delete c.arriveSeconds;
      delete c.departSeconds;
    }
  }
  const lons = [5.0, 5.05, 5.1, 5.2, 5.3];
  const departure = '2026-11-15T21:30:00.000Z'; // 22:30 in Amsterdam
  const dated =
    variant === 'dated'
      ? {
          departureTime: departure,
          arrivalTime: new Date(Date.parse(departure) + 10500e3).toISOString(),
          tide: { enabled: true, estimated: true, source: 'heights', stations: [] },
          totalSecondsNoTide: 10500,
        }
      : {};
  return {
    type: 'FeatureCollection',
    features: lons.slice(1).map((lon, i) => ({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: [[lons[i], 52.0], [lon, 52.0]] },
      properties: { distance: 5140, minDepth: 4, maxAirDraft: 20, isFairway: true },
    })),
    totalDistance: 20560,
    totalSeconds: 10500,
    totalWaitSeconds: 4500,
    ...dated,
    waypoints: lons.map((lon) => at(lon)),
    crossings,
    warnings: [],
    itinerary: [
      {
        ...at(5.0),
        kind: 'start',
        coordIndex: 0,
        distanceFromStart: 0,
        leg: { distance: 20560, seconds: 10500, waitSeconds: 4500, minDepth: 4, crossings },
      },
      { ...at(5.3), kind: 'end', coordIndex: 4, distanceFromStart: 20560 },
    ],
  };
}

/** Answer every Signal K call a page can make. */
async function mockApi(page, variant) {
  await page.route('**/signalk/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (body, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (path.endsWith('/router/route')) return json(mockRoute(variant));
    if (path.endsWith('/databases/status'))
      return json({ loaded: true, filenames: ['mock.sqlite'], available: 1 });
    if (path.endsWith('/router/config'))
      return json({ averageSpeedKnots: 6, lockWaitMinutes: 60, bridgeWaitMinutes: 15 });
    if (path.endsWith('/tides/status')) return json({ available: false });
    return json({}, 404);
  });
  // Map tiles are the one thing that needs the network; leave them out.
  await page.route(/openstreetmap|openseamap/, (route) => route.abort());
}

/* ---------- expectations ---------- */

// One entry per crossing: the text at the end of the row, and the line under it.
const EXPECT = {
  web: {
    dated: {
      rows: ['pass 22:50', '', 'pass 00:11+1', ''],
      lines: ['arr 23:10 · ⏳ 1h 0m · dep 00:10+1', 'arr 00:45+1 · ⏳ 15m · dep 01:00+1'],
      summary: ['2h 55m', '1h 15m waiting', 'arr 01:25+1'],
    },
    undated: {
      rows: ['pass +20m', '', 'pass +1h 41m', ''],
      lines: ['arr +40m · ⏳ 1h 0m · dep +1h 40m', 'arr +2h 15m · ⏳ 15m · dep +2h 30m'],
      summary: ['2h 55m', '1h 15m waiting'],
    },
    old: {
      rows: ['', '⏳ 1h 0m', '', '⏳ 15m'],
      lines: [],
      summary: ['2h 55m', '1h 15m waiting'],
    },
  },
  panel: {
    dated: {
      rows: ['· pass 22:50', '', '· pass 00:11+1', ''],
      lines: ['arr 23:10 · ⏳ 1:00 · dep 00:10+1', 'arr 00:45+1 · ⏳ 0:15 · dep 01:00+1'],
      summary: ['2:55', '1:15 waiting', 'arr 01:25+1'],
    },
    undated: {
      rows: ['· pass +0:20', '', '· pass +1:41', ''],
      lines: ['arr +0:40 · ⏳ 1:00 · dep +1:40', 'arr +2:15 · ⏳ 0:15 · dep +2:30'],
      summary: ['2:55', '1:15 waiting'],
    },
    old: {
      rows: ['', '· ⏳ 1:00', '', '· ⏳ 0:15'],
      lines: [],
      summary: ['2:55', '1:15 waiting'],
    },
  },
};

const NOTE = {
  dated: 'Times at bridges and locks are estimates. Opening hours are not taken into account.',
  undated:
    '+ is time after departure. Times at bridges and locks are estimates. Opening hours are not taken into account.',
  old: '',
};

function equal(what, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}

function checkSummary(text, want, variant) {
  for (const part of want.summary) {
    if (!text.includes(part)) throw new Error(`summary lacks "${part}": ${text}`);
  }
  if (variant !== 'dated' && /\barr\b/.test(text)) throw new Error(`clock arrival: ${text}`);
}

/** Elements under `root` that stick out to the right of it, or scroll. */
const overflow = (root) => {
  const limit = root.getBoundingClientRect().right + 0.5;
  const out = [...root.querySelectorAll('*')]
    .filter((el) => el.getBoundingClientRect().width > 0)
    .filter((el) => el.getBoundingClientRect().right > limit)
    .map((el) => el.className || el.id || el.tagName);
  if (root.scrollWidth > root.clientWidth + 1) out.push('scrolls sideways');
  return out;
};

/* ---------- the two screens ---------- */

async function web(page, variant, size) {
  await page.goto(BASE);
  await page.waitForSelector('#loading-overlay', { state: 'hidden', timeout: 20000 });
  // Two taps on the map: start, then destination.
  const box = await page.locator('#map').boundingBox();
  await page.mouse.click(box.x + box.width * 0.45, box.y + box.height * 0.35);
  await page.waitForTimeout(500);
  await page.mouse.click(box.x + box.width * 0.6, box.y + box.height * 0.45);
  await page.waitForSelector('.route-node', { state: 'attached', timeout: 10000 });
  if (!(await page.locator('.route-leg.expanded').count())) {
    await page.locator('.route-node .node-label-row').first().click();
  }
  await page.waitForTimeout(600); // pane slide-in

  const want = EXPECT.web[variant];
  const got = await page.evaluate(() => {
    const d = globalThis.document;
    const all = (s) => [...d.querySelectorAll(s)];
    const note = d.getElementById('route-time-note');
    return {
      rows: all('.leg-crossing').map((r) => r.querySelector('.crossing-wait')?.textContent || ''),
      lines: all('.leg-crossing-times').map((e) => e.textContent),
      summary: d.getElementById('route-summary').textContent,
      note: note.style.display === 'none' ? '' : note.textContent,
      titles: all('.crossing-time[title]').map((e) => e.title),
    };
  });
  equal('rows', got.rows, want.rows);
  equal('lines', got.lines, want.lines);
  equal('note', got.note, NOTE[variant]);
  checkSummary(got.summary, want, variant);
  checkTitles(got.titles, variant);
  equal('overflow', await page.locator('#route-nodes').evaluate(overflow), []);
  equal(
    'page overflow',
    await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth),
    true,
  );
  await page.screenshot({ path: join(SHOTS, `web-${variant}-${size}.png`) });
  // The pane scrolls: a second shot with the last crossing on screen.
  await page.locator('.leg-crossing').last().evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await page.screenshot({ path: join(SHOTS, `web-${variant}-${size}-rows.png`) });
}

async function panel(page, variant, size) {
  await page.goto(BASE + 'ext/host.html');
  const frame = page.frameLocator('iframe');
  await frame.locator('#btn-calc:not([disabled])').click({ timeout: 15000 });
  await frame.locator('.crossing').first().waitFor({ state: 'attached', timeout: 10000 });
  if (await frame.locator('.it-leg.collapsed').count()) {
    await frame.locator('.it-point').first().click();
  }

  const want = EXPECT.panel[variant];
  const got = await frame.locator('body').evaluate((body) => {
    const all = (s) => [...body.querySelectorAll(s)];
    const note = body.querySelector('#sum-note');
    return {
      // The distance leads every row; compare what follows it.
      rows: all('.crossing .cdist').map((e) => e.textContent.replace(/^[\d.]+ NM ?/, '')),
      lines: all('.cnote').map((e) => e.textContent),
      summary: body.querySelector('#sum-line').textContent,
      note: note.style.display === 'none' ? '' : note.textContent,
      titles: all('.ctime[title]').map((e) => e.title),
      names: all('.crossing .cname').map((e) => e.getBoundingClientRect().width),
    };
  });
  equal('rows', got.rows, want.rows);
  equal('lines', got.lines, want.lines);
  equal('note', got.note, NOTE[variant]);
  checkSummary(got.summary, want, variant);
  checkTitles(got.titles, variant);
  if (got.names.some((w) => w < 100)) throw new Error(`a name is squeezed: ${got.names}`);
  equal('overflow', await frame.locator('#itinerary').evaluate(overflow), []);
  equal(
    'panel overflow',
    await frame.locator('body').evaluate((b) => {
      const root = b.ownerDocument.documentElement;
      return root.scrollWidth <= root.clientWidth;
    }),
    true,
  );
  await frame.locator('#summary').scrollIntoViewIfNeeded();
  await frame.locator('#sum-line').evaluate((el) => el.scrollIntoView());
  await page.screenshot({ path: join(SHOTS, `panel-${variant}-${size}.png`) });
}

function checkTitles(titles, variant) {
  if (variant === 'dated' && !titles.includes('the day after departure'))
    throw new Error(`no next-day title: ${titles}`);
  if (variant === 'undated' && !titles.every((t) => t === 'time after departure'))
    throw new Error(`undated titles: ${titles}`);
  if (variant === 'undated' && !titles.length) throw new Error('no titles');
}

/* ---------- run ---------- */

await mkdir(SHOTS, { recursive: true });
const browser = await chromium.launch();
let failures = 0;
const SIZES = { plotter: { width: 1366, height: 768 }, phone: { width: 360, height: 740 } };

for (const [screen, run] of Object.entries({ web, panel })) {
  for (const variant of ['dated', 'undated', 'old']) {
    for (const [size, viewport] of Object.entries(SIZES)) {
      const name = `${screen}: ${variant} plan, ${size}`;
      const ctx = await browser.newContext({ viewport, timezoneId: 'Europe/Amsterdam' });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      try {
        await mockApi(page, variant);
        await run(page, variant, size);
        equal('page errors', errors, []);
        console.log(`PASS  ${name}`);
      } catch (e) {
        failures++;
        console.log(`FAIL  ${name}\n      ${e.message}`);
        await page.screenshot({ path: join(SHOTS, `fail-${screen}-${variant}-${size}.png`) });
      }
      await ctx.close();
    }
  }
}

await browser.close();
server.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
