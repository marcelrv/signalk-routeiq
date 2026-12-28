/**
 * Clock time per crossing: `arriveSeconds` and `departSeconds`.
 *
 * Runs the real finalizeRoute over a straight route with its crossings given,
 * at 3.6 kn (1852 m takes 1000 s), and checks the four rules every route has to
 * satisfy, also over the recorded golden routes.
 */
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { RoutingEngine } from 'routeiq-core';
import type { RouteCrossing, RouteResult } from 'routeiq-core';
import { setCrossingTimes } from '../packages/routeiq-core/dist/crossing-times.js';
import { DEFAULT_CONFIG } from '../dist-tsc/types.js';
import { inputsFor, testOptions } from './engine-helper.js';

const NM = 1852;
const HOUR = 3600;
const HALF = 1800;

const position = { latitude: 52, longitude: 5 };
const at = (distanceFromStart: number, more: Partial<RouteCrossing> & Pick<RouteCrossing, 'type'>) =>
  ({ name: more.type, position, distanceFromStart, ...more }) as RouteCrossing;
const lock = (d: number, more: Partial<RouteCrossing> = {}) => at(d, { type: 'lock', ...more });
const opening = (d: number, more: Partial<RouteCrossing> = {}) =>
  at(d, { type: 'bridge', subtype: 'opening', ...more });
const fixed = (d: number) => at(d, { type: 'bridge', subtype: 'fixed', height: 30 });

/** The four rules, on a finished route. */
function checkRules(route: RouteResult, label = ''): void {
  const crossings = route.crossings ?? [];
  const ordered = [...crossings].sort(
    (a, b) => a.distanceFromStart! - b.distanceFromStart! || Number(!!a.waitSeconds) - Number(!!b.waitSeconds),
  );
  let previous = 0;
  for (const c of ordered) {
    assert.ok(Number.isInteger(c.arriveSeconds) && Number.isInteger(c.departSeconds), `${label} whole seconds`);
    assert.ok(c.arriveSeconds! >= previous, `${label} times never decrease`);
    assert.strictEqual(c.departSeconds! - c.arriveSeconds!, c.waitSeconds ?? 0, `${label} departure - arrival`);
    previous = c.departSeconds!;
  }
  assert.ok(previous <= route.totalSeconds!, `${label} last departure within the total`);
  const sailing = route.features.reduce((t, f) => t + ((f.properties as { seconds?: number }).seconds ?? 0), 0);
  const waits = crossings.reduce((t, c) => t + (c.waitSeconds ?? 0), 0);
  // The segment seconds are rounded to 0.1 s each; the total to 1 s.
  assert.ok(
    Math.abs(sailing + waits - route.totalSeconds!) <= 1 + 0.05 * route.features.length,
    `${label} sailing ${sailing} + waits ${waits} = total ${route.totalSeconds}`,
  );
}

async function finalize(
  crossings: RouteCrossing[],
  opts: { segments?: number[]; env?: unknown; via?: number } = {},
): Promise<RouteResult> {
  const engine = Object.create(RoutingEngine.prototype) as {
    _options: unknown;
    db: unknown;
    toRadians: (d: number) => number;
    finalizeRoute: (...args: unknown[]) => Promise<void>;
  };
  const options = testOptions({ ...DEFAULT_CONFIG, averageSpeedKnots: 3.6, lockWaitMinutes: 60, bridgeWaitMinutes: 30 });
  engine._options = options;
  engine.db = { getDataVersion: () => [], getPoiRow: () => undefined };
  engine.toRadians = (d: number) => (d * Math.PI) / 180;

  const distances = opts.segments ?? Array(10).fill(NM);
  const coordinates: Array<[number, number]> = [[5, 52]];
  let metres = 0;
  for (const d of distances) {
    metres += d;
    coordinates.push([5 + metres / 68_500, 52]);
  }
  const route = {
    type: 'FeatureCollection',
    crossings,
    features: [{
      type: 'Feature',
      geometry: { type: 'LineString', coordinates },
      properties: { totalDistance: metres, totalCost: metres, segments: distances.map((distance) => ({ distance, minDepth: 10, maxAirDraft: -1 })) },
    }],
  } as unknown as RouteResult;
  const via = opts.via === undefined ? [] : [{ latitude: 52, longitude: coordinates[opts.via][0] }];
  await engine.finalizeRoute(
    route,
    inputsFor(options, { describe: false }),
    via,
    opts.env,
    opts.via === undefined ? undefined : new Map([[opts.via, 0]]),
  );
  return route;
}

const times = (route: RouteResult) => route.crossings!.map((c) => [c.arriveSeconds, c.departSeconds]);
const legCrossings = (route: RouteResult) => route.itinerary!.flatMap((p) => p.leg?.crossings ?? []);

async function check(crossings: RouteCrossing[], expected: number[][], opts: Parameters<typeof finalize>[1] = {}): Promise<void> {
  const route = await finalize(crossings, opts);
  assert.deepStrictEqual(times(route), expected);
  assert.deepStrictEqual(legCrossings(route), route.crossings);
  checkRules(route);
}

describe('clock time per crossing', () => {
  it('a single lock', () => check([lock(2 * NM)], [[2000, 2000 + HOUR]]));

  it('a single opening bridge', () => check([opening(3 * NM)], [[3000, 3000 + HALF]]));

  it('a fixed bridge is passed, not waited at', () => check([fixed(3 * NM)], [[3000, 3000]]));

  it('a lock with a bridge over each head shares one wait, counted once', () =>
    check(
      [opening(2 * NM - 100), lock(2 * NM), opening(2 * NM + 100), fixed(5 * NM)],
      [[1946, 1946], [2000, 2000 + HOUR], [2054 + HOUR, 2054 + HOUR], [5000 + HOUR, 5000 + HOUR]],
    ));

  it('at the same chainage the crossing without the wait comes first', () =>
    check([lock(2 * NM), opening(2 * NM)], [[2000, 2000 + HOUR], [2000, 2000]]));

  it('two locks close together each cost their wait', () =>
    check([lock(2 * NM), lock(2 * NM + 463)], [[2000, 2000 + HOUR], [2250 + HOUR, 2250 + 2 * HOUR]]));

  it('the same lock passed twice', () =>
    check(
      [lock(2 * NM, { structure: '1', passage: 0 }), lock(6 * NM, { structure: '1', passage: 1 })],
      [[2000, 2000 + HOUR], [6000 + HOUR, 6000 + 2 * HOUR]],
    ));

  it('a lock in reverse: the bridge that was before it is after it', async () => {
    await check([opening(3 * NM - 100), lock(3 * NM)], [[2946, 2946], [3000, 3000 + HOUR]]);
    await check([lock(7 * NM), opening(7 * NM + 100)], [[7000, 7000 + HOUR], [7054 + HOUR, 7054 + HOUR]]);
  });

  it('a via between two structures splits the legs, not the clock', async () => {
    const route = await finalize([lock(2 * NM), opening(8 * NM)], { via: 5 });
    assert.deepStrictEqual(times(route), [[2000, 2000 + HOUR], [8000 + HOUR, 8000 + HOUR + HALF]]);
    assert.deepStrictEqual(legCrossings(route), route.crossings);
    checkRules(route);
    assert.strictEqual(route.itinerary!.filter((p) => p.leg?.crossings).length, 2);
  });

  it('crossings at the start and at the destination', async () => {
    const route = await finalize([lock(0), opening(10 * NM)]);
    assert.deepStrictEqual(times(route), [[0, HOUR], [10000 + HOUR, 10000 + HOUR + HALF]]);
    checkRules(route);
    assert.strictEqual(route.crossings![1].departSeconds, route.totalSeconds);
  });

  it('a crossing in the middle of a long segment, and zero-length segments', () =>
    check([lock(5 * NM)], [[5000, 5000 + HOUR]], { segments: [0, 10 * NM, 0] }));

  it('a chainage rounded past the route end does not arrive after the total', async () => {
    // The route takes 100.4 s; 0.5 m further would round up to 101 s.
    const length = 100.4 * 3.6 * (1852 / 3600);
    const route = await finalize([fixed(length + 0.5)], { segments: [length] });
    assert.strictEqual(route.totalSeconds, 100);
    assert.deepStrictEqual(times(route), [[100, 100]]);
  });

  it('takes the sailing time from the clock with the current', async () => {
    // Slack until the lock is left, then a fair current of half the speed.
    const departureMs = Date.parse('2026-08-03T00:00:00Z');
    const speedMs = 3.6 * (1852 / 3600);
    const env = {
      departureMs,
      speedMs,
      flow: {
        estimated: true, source: 'stations', stations: [],
        sample: (_lat: number, _lon: number, atMs: number) => ({
          u: atMs - departureMs >= (2000 + HOUR) * 1000 - 1 ? speedMs / 2 : 0,
          v: 0,
        }),
      },
    };
    const route = await finalize([lock(2 * NM), opening(5 * NM)], { env });
    const [, bridge] = route.crossings!;
    assert.deepStrictEqual([route.crossings![0].arriveSeconds, route.crossings![0].departSeconds], [2000, 2000 + HOUR]);
    assert.ok(Math.abs(bridge.arriveSeconds! - (4000 + HOUR)) <= 2, `3 nm at 1.5x speed: ${bridge.arriveSeconds}`);
    checkRules(route);
  });

  it('follows a current that changes halfway a long segment', async () => {
    // Slack for the first half hour, then a fair current of half the speed.
    const departureMs = Date.parse('2026-08-03T00:00:00Z');
    const speedMs = 3.6 * (1852 / 3600);
    const env = {
      departureMs,
      speedMs,
      flow: {
        estimated: true, source: 'stations', stations: [],
        sample: (_lat: number, _lon: number, atMs: number) => ({ u: atMs - departureMs >= 1800 * 1000 - 1 ? speedMs / 2 : 0, v: 0 }),
      },
    };
    const route = await finalize([fixed(1 * NM), fixed(5 * NM), fixed(10 * NM)], { env, segments: [10 * NM] });
    // 1.8 nm in the first 1800 s, the rest at 1.5 times the speed.
    const expected = [1000, 1800 + 3200 / 1.5, 1800 + 8200 / 1.5];
    route.crossings!.forEach((c, i) => assert.ok(Math.abs(c.arriveSeconds! - expected[i]) <= 1, `${c.arriveSeconds} vs ${expected[i]}`));
    checkRules(route);
  });

  it('leaves a crossing without chainage untimed', () => {
    const crossing = { type: 'lock', name: 'x', position, arriveSeconds: 1, departSeconds: 2 } as RouteCrossing;
    setCrossingTimes([crossing], [0, 0], [{ seconds: 0 }]);
    assert.deepStrictEqual(Object.keys(crossing), ['type', 'name', 'position']);
  });

  it('gives no NaN on a route of zero length', () => {
    const crossing = lock(0, { waitSeconds: 60 });
    setCrossingTimes([crossing], [0, 0], [{ seconds: 0 }]);
    assert.deepStrictEqual([crossing.arriveSeconds, crossing.departSeconds], [0, 60]);
  });

  it('holds the rules on every golden route', () => {
    const dir = path.join('test', 'golden');
    let routes = 0;
    let seen = 0;
    const walk = (value: unknown, label: string): void => {
      if (!value || typeof value !== 'object') return;
      const route = value as RouteResult;
      if (route.type === 'FeatureCollection') {
        if (route.crossings?.length) {
          routes++;
          seen += route.crossings.length;
          checkRules(route, label);
          assert.deepStrictEqual(legCrossings(route), route.crossings, label);
        }
        return;
      }
      for (const v of Object.values(value)) walk(v, label);
    };
    for (const file of fs.readdirSync(dir)) walk(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')), file);
    assert.ok(routes > 0 && seen > 0, 'the goldens have routes with crossings');
  });
});
