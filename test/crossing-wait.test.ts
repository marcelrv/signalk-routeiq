/**
 * Waiting time at locks and opening bridges.
 *
 * The rule worth pinning is which crossings cost time and which do not: a lock
 * always does, an opening span does, and a fixed span never does — you either
 * fit under it or the route should not be crossing it. And that a per-crossing
 * figure from the database beats the configured default, since that is the
 * extension point the pipeline is expected to use.
 */
import assert from 'node:assert';
import { describe, it } from 'node:test';
import { RoutingEngine, passesClosedSpan } from 'routeiq-core';
import { DEFAULT_CONFIG } from '../dist-tsc/types.js';
import type { EngineOptions } from 'routeiq-core';
import { inputsFor, testOptions } from './engine-helper.js';

describe('crossing wait time', () => {
  /**
   * Reach the wait calculation without standing up a database. `config` is a
   * getter over `_config`, so the backing field is what has to be set.
   */
  const schedule = (crossings: unknown[], config = {}, segments?: unknown[]) => {
    const engine = Object.create(RoutingEngine.prototype) as {
      _options: unknown;
      crossingWaitSchedule: (
        coords: unknown[],
        s: unknown[],
        c?: unknown[],
        inputs?: unknown,
      ) => Array<{ atMetres: number; seconds: number }>;
    };
    engine._options = testOptions({ ...DEFAULT_CONFIG, ...config });
    const segs = (segments ?? []) as Array<{ distance?: number }>;
    // One coordinate per segment boundary; the helper only needs them to place
    // crossings that arrive without a chainage of their own.
    const coords = segs.map((_, i) => [4 + i * 0.001, 51] as [number, number]);
    coords.push([4 + segs.length * 0.001, 51]);
    return engine.crossingWaitSchedule(coords, segs, crossings, inputsFor(engine._options as EngineOptions));
  };
  const waitSeconds = (crossings: unknown[], config = {}, segments?: unknown[]) =>
    schedule(crossings, config, segments).reduce((t, w) => t + w.seconds, 0);

  const pos = { latitude: 51, longitude: 4 };
  const lock = (extra = {}) => ({ type: 'lock', name: 'A lock', position: pos, ...extra });
  const opening = (extra = {}) => ({ type: 'bridge', subtype: 'opening', name: 'A span', position: pos, ...extra });
  const fixed = (extra = {}) => ({ type: 'bridge', subtype: 'fixed', name: 'A span', height: 12, position: pos, ...extra });

  /** Spread crossings a mile apart so each is its own obstacle. */
  const apart = (...cs: Array<(e?: object) => object>) =>
    cs.map((make, i) => make({ distanceFromStart: i * 1852 }));

  it('defaults to an hour per lock and a quarter of an hour per opening bridge', () => {
    assert.strictEqual(DEFAULT_CONFIG.lockWaitMinutes, 60);
    assert.strictEqual(DEFAULT_CONFIG.bridgeWaitMinutes, 15);
    assert.strictEqual(waitSeconds([lock()]), 3600);
    assert.strictEqual(waitSeconds([opening()]), 900);
  });

  it('charges nothing for a fixed span', () => {
    assert.strictEqual(waitSeconds([fixed()]), 0);
    // and a fixed span alongside real waits does not inflate them
    assert.strictEqual(waitSeconds(apart(fixed, lock, fixed)), 3600);
  });

  it('adds up over a route', () => {
    // Two locks and three opening spans: 2h + 45 min.
    const route = apart(lock, opening, fixed, opening, lock, opening);
    assert.strictEqual(waitSeconds(route), 2 * 3600 + 3 * 900);
  });

  it('charges whole seconds, so the waits add up to the rounded total (#50)', () => {
    const route = apart(lock, lock);
    const waits = schedule(route, { lockWaitMinutes: 1.001 });
    assert.deepStrictEqual(waits.map((w) => w.seconds), [60, 60]);
    assert.deepStrictEqual(route.map((c) => (c as { waitSeconds?: number }).waitSeconds), [60, 60]);
  });

  it('follows the configured values', () => {
    assert.strictEqual(waitSeconds([lock()], { lockWaitMinutes: 20 }), 1200);
    assert.strictEqual(waitSeconds([opening()], { bridgeWaitMinutes: 5 }), 300);
    // zero is a legitimate setting — a canal with permanently open spans
    assert.strictEqual(waitSeconds(apart(lock, opening), { lockWaitMinutes: 0, bridgeWaitMinutes: 0 }), 0);
  });

  it('lets a per-crossing figure from the database win', () => {
    assert.strictEqual(waitSeconds([lock({ waitMinutes: 15 })]), 900);
    assert.strictEqual(waitSeconds([opening({ waitMinutes: 90 })]), 5400);
    // mixed: one known lock at 15 min, one unknown falling back to the default
    assert.strictEqual(waitSeconds([lock({ waitMinutes: 15, distanceFromStart: 0 }), lock({ distanceFromStart: 1852 })]), 900 + 3600);
    // a fixed span stays free even if the database puts a figure on it
    assert.strictEqual(waitSeconds([fixed({ waitMinutes: 45 })]), 0);
  });

  it('counts a lock complex once, not once per chamber', () => {
    // Krammersluizen is four chambers side by side; the POI index has one entry
    // each and the route passes through exactly one of them.
    const chambers = [0, 40, 80, 120].map((m) => lock({ distanceFromStart: m }));
    assert.strictEqual(waitSeconds(chambers), 3600);
  });

  it('counts an opening and a fixed span over the same cut once', () => {
    // Middelburg: Stationsbrug exists as both, carrying different roads.
    const pair = [
      opening({ distanceFromStart: 1000 }),
      fixed({ distanceFromStart: 1030 }),
    ];
    assert.strictEqual(waitSeconds(pair), 900);
    // and the other way round, so ordering cannot change the answer
    assert.strictEqual(waitSeconds([...pair].reverse()), 900);
  });

  it('lets a lock absorb the span over its own head', () => {
    // Zandkreeksluis: the lock, the bridge over its outer head, and the next
    // span, all within a couple of hundred metres.
    const complex = [
      opening({ distanceFromStart: 0 }),
      lock({ distanceFromStart: 80 }),
      opening({ distanceFromStart: 190 }),
    ];
    assert.strictEqual(waitSeconds(complex), 3600);
  });

  it('keeps genuinely separate crossings separate', () => {
    // Two locks a mile apart are two lockings.
    assert.strictEqual(
      waitSeconds([lock({ distanceFromStart: 0 }), lock({ distanceFromStart: 1852 })]),
      2 * 3600,
    );
    // Just beyond the grouping distance stays separate.
    assert.strictEqual(
      waitSeconds([opening({ distanceFromStart: 0 }), opening({ distanceFromStart: 251 })]),
      2 * 900,
    );
  });

  it('charges each passage under one opening bridge when the route turns back under it', () => {
    // Two passes of one structure (detection numbers them), however close:
    // out under it at 300 m, back under it at 500 m.
    const twice = [
      opening({ structure: '300', passage: 0, distanceFromStart: 300 }),
      opening({ structure: '300', passage: 1, distanceFromStart: 500 }),
    ];
    assert.strictEqual(waitSeconds(twice), 2 * 900);
    // A lock and the bridge over its head share the lock's id: still one obstacle.
    const lockAndHead = [
      lock({ structure: '100', passage: 0, distanceFromStart: 0 }),
      opening({ structure: '100', passage: 0, distanceFromStart: 60 }),
    ];
    assert.strictEqual(waitSeconds(lockAndHead), 3600);
  });

  it('lets a long lock absorb the bridges over both its heads, though they share its id', () => {
    // A 400 m lock whose two heads each carry an opening span parented to the
    // lock: detection lists the lock's bridge twice, once per head, more than
    // its 300 m merge distance apart, as one pass. Both open with the locking.
    const crossings = [
      opening({ structure: '7', passage: 0, distanceFromStart: 0 }),
      lock({ structure: '7', passage: 0, distanceFromStart: 200 }),
      opening({ structure: '7', passage: 0, distanceFromStart: 400 }),
    ];
    assert.strictEqual(waitSeconds(crossings, {}, [{ distance: 400, lockIds: [7] }]), 3600);
  });

  it('gives each passage through a lock its own span when the route turns back far beyond it', () => {
    // Through lock 7 (0..100 m), on 3 km to an opening bridge, back 3 km and
    // through lock 7 again (6100..6200 m). One span over both passages would
    // swallow the bridge between them into the lock's group.
    const crossings: Array<Record<string, unknown>> = [
      lock({ structure: '7', passage: 0, distanceFromStart: 50 }),
      opening({ distanceFromStart: 3100 }),
      lock({ structure: '7', passage: 1, distanceFromStart: 6150 }),
    ];
    const segments = [
      { distance: 100, lockIds: [7] },
      { distance: 3000 },
      { distance: 3000 },
      { distance: 100, lockIds: [7] },
    ];
    assert.strictEqual(waitSeconds(crossings, {}, segments), 2 * 3600 + 900);
    assert.deepStrictEqual(
      crossings.filter((c) => c.type === 'lock').map((c) => c.lockSpan),
      [[0, 100], [6100, 6200]],
      'each passage claims its own POI with its own span',
    );
  });

  it('groups a run of fixed spans into no wait at all', () => {
    const stack = [0, 0, 0].map((m) => fixed({ distanceFromStart: m }));
    assert.strictEqual(waitSeconds(stack), 0);
  });

  it('uses the locks the route actually traversed when the database says', () => {
    // Three POIs for parallel chambers, but the edges name one lock: one
    // locking, not three, and not the grouped guess either.
    const chambers = [0, 40, 80].map((m) => lock({ distanceFromStart: m }));
    const segments = [{ distance: 0, lockIds: [7] }, { distance: 40 }, { distance: 40, lockIds: [7] }];
    assert.strictEqual(waitSeconds(chambers, {}, segments), 3600);
  });

  it('counts distinct traversed locks, not lock edges', () => {
    // A lock spans a dozen edges; that is still one locking.
    // The gap has to sit on the segment *before* lock 9 starts: a marker is
    // placed at the chainage where its first edge begins.
    const segments = [{ distance: 100, lockIds: [5] }, { distance: 5000, lockIds: [5] },
                      { distance: 100, lockIds: [9] }, { distance: 100, lockIds: [9] }];
    assert.strictEqual(waitSeconds([], {}, segments), 2 * 3600);
  });

  it('absorbs the bridge over a lock head from either direction', () => {
    // Krammersluizen: the N-257 span sits over the far head. Entering from one
    // side it is ~100 m from where the lock edges start, from the other ~320 m
    // — so grouping from the lock's entry point charged the bridge on top of
    // the lock depending only on which way you were going.
    const segments = [{ distance: 200, lockIds: [7] }, { distance: 120, lockIds: [7] }];
    // Northbound: the lock spans 0..320 m, the bridge is 40 m past its far end.
    assert.strictEqual(
      waitSeconds([opening({ distanceFromStart: 360 })], {}, segments),
      3600,
    );
    // Southbound: the same passage entered from the other side, so the bridge
    // is met first and sits ~100 m before the lock edges begin.
    assert.strictEqual(
      waitSeconds(
        [opening({ distanceFromStart: 100 })],
        {},
        [{ distance: 200 }, { distance: 200, lockIds: [7] }, { distance: 120, lockIds: [7] }],
      ),
      3600,
    );
  });

  it('keeps a staircase lock counted as two lockings', () => {
    // Distinct lock ids sharing a head: the spans abut, but the edge data has
    // already said these are two lockings, so a span must not swallow a lock.
    const segments = [{ distance: 300, lockIds: [1] }, { distance: 300, lockIds: [2] }];
    assert.strictEqual(waitSeconds([], {}, segments), 2 * 3600);
  });

  it('still charges opening bridges when the locks are known', () => {
    // Edge data covers locks only; no schema marks an opening span, so those
    // stay proximity-based even on a database that knows its locks.
    const crossings = [lock({ distanceFromStart: 0 }), opening({ distanceFromStart: 5000 })];
    assert.strictEqual(waitSeconds(crossings, {}, [{ distance: 0, lockIds: [3] }]), 3600 + 900);
  });

  it('falls back to the crossing list when the database has no lock data', () => {
    // A route whose edges no file knows (overlay edits, connectors): segments carry no lock ids.
    const crossings = [lock({ distanceFromStart: 0 })];
    assert.strictEqual(waitSeconds(crossings, {}, [{}, {}]), 3600);
    assert.strictEqual(waitSeconds(crossings, {}, undefined), 3600);
  });

  it('lets a lock swallow the bridge over it, however the lock was found', () => {
    // At most locks a span or two carries a road over the chamber, and it opens
    // with the lock — no extra wait. This is the case where the lock is known
    // only from the edges and the bridge only from the points of interest, so
    // they must still land in the same group.
    const crossings = [opening({ distanceFromStart: 60, name: 'bridge over the lock' })];
    const segments = [{ distance: 50, lockIds: [9] }, { distance: 500 }];
    assert.strictEqual(waitSeconds(crossings, {}, segments), 3600);
  });

  it('does not charge a lock twice when both the edges and a POI name it', () => {
    // Zandkreeksluis: the edges' edge_pois rows name the lock and the POI index carries the
    // same lock under its own name. Left unreconciled, the edge-derived span
    // always sorts first in groupCrossings — its start is the earliest point
    // in the group — so it always wins the "who owns the wait" contest,
    // leaving "A lock" empty in the itinerary and a bare synthetic "Lock"
    // carrying the hour instead. The total was always right; it was the LIST
    // that was wrong, so this asserts its shape too, not just the sum.
    const crossings: Array<Record<string, unknown>> = [lock({ distanceFromStart: 30 })];
    const segments = [{ distance: 20, lockIds: [9] }, { distance: 900 }];
    const sched = schedule(crossings, {}, segments);
    assert.strictEqual(sched.reduce((t, w) => t + w.seconds, 0), 3600);
    assert.strictEqual(crossings.length, 1, 'no synthetic "Lock" was added alongside the named POI');
    assert.strictEqual(crossings[0].name, 'A lock');
    assert.deepStrictEqual(crossings[0].lockSpan, [0, 20], 'the POI carries the span the edges found');
    assert.strictEqual(crossings[0].waitSeconds, 3600, 'the POI carries the wait, not a duplicate');
    // And the hour is spent at the lock's gate — where the edges say the lock
    // begins — not at the POI 30 m inside it. annotateSegmentTimes spends a
    // wait at the first segment boundary at or past this figure, so a position
    // taken from the POI would push it beyond the 20 m segment and, with only
    // these two coarse segments, charge the lock at the end of the route.
    assert.deepStrictEqual(sched, [{ atMetres: 0, seconds: 3600 }]);
  });

  it('attaches a span to one POI chamber of a parallel lock, leaving the other with no wait', () => {
    // Hansweert: Oostsluis and Westsluis are two POIs at the same chainage,
    // both sitting inside the one span the edges found — the vessel only
    // locks through one chamber. The span attaches to one of the two; the
    // other groups alongside it exactly as it always has, carrying no wait
    // and no synthetic duplicate on top of two already-real entries.
    const crossings: Array<Record<string, unknown>> = [
      lock({ name: 'Oostsluis', distanceFromStart: 30 }),
      lock({ name: 'Westsluis', distanceFromStart: 30 }),
    ];
    const segments = [{ distance: 20, lockIds: [9] }, { distance: 900 }];
    assert.strictEqual(waitSeconds(crossings, {}, segments), 3600);
    assert.strictEqual(crossings.length, 2, 'both charted chambers stay in the list');
    assert.strictEqual(
      crossings.filter((c) => c.name === 'Lock').length,
      0,
      'no synthetic duplicate is added alongside the real chambers',
    );
    assert.strictEqual(
      crossings.filter((c) => c.waitSeconds === 3600).length,
      1,
      'exactly one chamber carries the wait',
    );
  });

  it('leaves a staircase lock\'s unclaimed span to add its own synthetic entry', () => {
    // Two distinct lock ids sharing a head — the edge data has already said
    // these are two lockings — and only one POI is anywhere near them. A POI
    // can satisfy at most one span, the same way a span can claim at most one
    // POI, so the other locking still needs its bare "Lock" placeholder and
    // still costs its own hour.
    const crossings: Array<Record<string, unknown>> = [lock({ distanceFromStart: 30 })];
    const segments = [{ distance: 300, lockIds: [1] }, { distance: 300, lockIds: [2] }];
    assert.strictEqual(waitSeconds(crossings, {}, segments), 2 * 3600);
    const lockCrossings = crossings.filter((c) => c.type === 'lock');
    assert.strictEqual(lockCrossings.length, 2, 'the POI plus the synthetic entry for the unclaimed span');
    assert.strictEqual(
      crossings.filter((c) => c.name === 'Lock').length,
      1,
      'exactly one span went unclaimed and needed the placeholder',
    );
    assert.deepStrictEqual(crossings[0].lockSpan, [0, 300], 'the POI took the span it sits inside');
  });

  it('charges the bridges around a lock that stands open, once for the group', () => {
    // Westerkanaal, Amsterdam: the lock stands open (0 in the database) in the
    // middle of four opening bridges, and its 0 used to cancel their wait.
    const group = [
      opening({ name: 'Willemsbrug', distanceFromStart: 3150 }),
      opening({ name: 'Singelgrachtspoorbruggen', distanceFromStart: 3280 }),
      lock({ name: 'Westerkanaalschutsluis', waitMinutes: 0, distanceFromStart: 3400 }),
      opening({ name: 'IJszeebrug', distanceFromStart: 3560 }),
      opening({ name: 'Zoutkeetsbrug', distanceFromStart: 3650 }),
    ] as Array<{ waitSeconds?: number; sharesWaitWith?: string }>;
    assert.deepStrictEqual(schedule(group), [{ atMetres: 3150, seconds: 900 }]);
    assert.deepStrictEqual(group.map((c) => c.waitSeconds), [900, undefined, undefined, undefined, undefined]);
    assert.deepStrictEqual(
      group.map((c) => c.sharesWaitWith),
      [undefined, 'Willemsbrug', undefined, 'Willemsbrug', 'Willemsbrug'],
    );
  });

  it('charges nothing at a lock that stands open without a bridge that has to open', () => {
    assert.strictEqual(waitSeconds([lock({ waitMinutes: 0 })]), 0);
    assert.strictEqual(waitSeconds([lock({ waitMinutes: 0 }), fixed()]), 0);
    // A bridge with a known wait of 0 costs nothing either, and hides no other.
    assert.strictEqual(waitSeconds([lock({ waitMinutes: 0 }), opening({ waitMinutes: 0 })]), 0);
    assert.strictEqual(waitSeconds([opening({ waitMinutes: 0 }), opening()]), 900);
  });

  it('with a default bridge wait of 0, waits at the bridge that has a wait of its own', () => {
    const group = [opening(), opening({ name: 'Slow', waitMinutes: 4 })] as Array<{ waitSeconds?: number; sharesWaitWith?: string }>;
    assert.strictEqual(waitSeconds(group, { bridgeWaitMinutes: 0 }), 240);
    assert.deepStrictEqual(group.map((c) => c.waitSeconds), [undefined, 240]);
    assert.strictEqual(group[0].sharesWaitWith, 'Slow');
  });

  it('lets an operated lock take the wait of a group with one that stands open', () => {
    const crossings = [lock({ waitMinutes: 0 }), opening({ waitMinutes: 0 }), lock({ name: 'Operated' })];
    assert.strictEqual(waitSeconds(crossings), 3600);
    assert.deepStrictEqual(
      crossings.map((c) => (c as { sharesWaitWith?: string }).sharesWaitWith),
      [undefined, 'Operated', undefined],
    );
  });

  it('keeps a configured lock wait of 0 for the bridges over the lock', () => {
    // The setting says a locking takes no time, not that the lock stands open.
    assert.strictEqual(waitSeconds([lock(), opening()], { lockWaitMinutes: 0 }), 0);
  });

  it('names nobody to share with when there is nothing to wait for', () => {
    const crossings = [fixed(), opening()] as Array<{ sharesWaitWith?: string }>;
    schedule(crossings);
    assert.deepStrictEqual(crossings.map((c) => c.sharesWaitWith), [undefined, undefined]);
    const free = [opening(), opening()] as Array<{ sharesWaitWith?: string }>;
    schedule(free, { bridgeWaitMinutes: 0 });
    assert.deepStrictEqual(free.map((c) => c.sharesWaitWith), [undefined, undefined]);
  });

  it('still charges a bridge that is nowhere near the lock', () => {
    const crossings = [opening({ distanceFromStart: 4000 })];
    const segments = [{ distance: 0, lockIds: [9] }, { distance: 8000 }];
    assert.strictEqual(waitSeconds(crossings, {}, segments), 3600 + 900);
  });

  it('records the charged wait on the crossing that owns the group', () => {
    // The itinerary reads this to show where the time goes, so exactly one
    // crossing per group carries it — otherwise an expanded route double-counts.
    const bridge = opening({ distanceFromStart: 1000 });
    const span = fixed({ distanceFromStart: 1020 });
    const cs = [bridge, span];
    schedule(cs);
    assert.strictEqual((bridge as { waitSeconds?: number }).waitSeconds, 900);
    assert.strictEqual((span as { waitSeconds?: number }).waitSeconds, undefined);
  });

  it('gives the wait to the lock, not to the bridge it absorbs', () => {
    const theLock = lock({ distanceFromStart: 1000 });
    const itsBridge = opening({ distanceFromStart: 1060 });
    schedule([theLock, itsBridge]);
    assert.strictEqual((theLock as { waitSeconds?: number }).waitSeconds, 3600);
    assert.strictEqual((itsBridge as { waitSeconds?: number }).waitSeconds, undefined);
  });

  it('adds a lock the edges knew about to the crossing list', () => {
    // Otherwise an hour appears in the total with nothing in the itinerary to
    // explain it.
    const cs: Array<Record<string, unknown>> = [];
    schedule(cs, {}, [{ distance: 500, lockIds: [4] }, { distance: 500 }]);
    assert.strictEqual(cs.length, 1, 'the lock was added');
    assert.strictEqual(cs[0].type, 'lock');
    assert.strictEqual(cs[0].waitSeconds, 3600);
  });

  it('is unbothered by nothing to wait for', () => {
    assert.strictEqual(waitSeconds([]), 0);
    // a bridge with no subtype is not known to open, so it costs nothing
    assert.strictEqual(
      waitSeconds([{ type: 'bridge', name: 'unclassified', position: pos }]),
      0,
    );
  });
});

describe('opening span low enough to pass closed', () => {
  /** As in the suite above, with a request (overrides) and vessel air draft. */
  const schedule = (
    crossings: unknown[],
    { overrides, vesselAirDraft, config }: { overrides?: object; vesselAirDraft?: number; config?: object } = {},
  ) => {
    const engine = Object.create(RoutingEngine.prototype) as {
      _options: unknown;
      crossingWaitSchedule: (c: unknown[], s: unknown[], x: unknown[], o: object) => Array<{ seconds: number }>;
    };
    engine._options = testOptions({ ...DEFAULT_CONFIG, ...config }, { draft: 1.5, beam: 3, airDraft: vesselAirDraft ?? 0 });
    return engine
      .crossingWaitSchedule([[4, 51], [4.001, 51]], [], crossings, inputsFor(engine._options as EngineOptions, overrides))
      .reduce((t, w) => t + w.seconds, 0);
  };
  const pos = { latitude: 51, longitude: 4 };
  type C = Record<string, unknown>;
  /** An opening-span crossing at the start of the route; `extra` overrides fields. */
  const opening = (extra = {}): C => ({ type: 'bridge', subtype: 'opening', name: 'Span', position: pos, distanceFromStart: 0, ...extra });
  /** A lock crossing at the start of the route; `extra` overrides fields. */
  const lock = (extra = {}): C => ({ type: 'lock', name: 'Lock', position: pos, distanceFromStart: 0, ...extra });
  const margin = DEFAULT_CONFIG.safetyMarginAirDraft; // 1.5

  it('skips the wait when air draft + margin is below the closed clearance', () => {
    const c = opening({ closedHeight: 6.6 });
    assert.strictEqual(schedule([c], { overrides: { airDraft: 5 } }), 0);
    assert.strictEqual(c.passesClosed, true);
    assert.strictEqual(c.waitSeconds, undefined);
    assert.strictEqual(c.note, 'passes closed (air draft 5.0 m + 1.5 m margin < closed 6.6 m), no wait');
  });

  it('waits when air draft + margin is above or equal to it', () => {
    const above = opening({ closedHeight: 6.6 });
    assert.strictEqual(schedule([above], { overrides: { airDraft: 5.5 } }), 900);
    assert.strictEqual(above.passesClosed, undefined);
    assert.strictEqual(above.note, undefined);
    // 5.1 + 1.5 == 6.6: equal is not below, so it waits
    assert.strictEqual(schedule([opening({ closedHeight: 6.6 })], { overrides: { airDraft: 5.1 } }), 900);
  });

  it('waits without a closed clearance or a known air draft', () => {
    assert.strictEqual(schedule([opening()], { overrides: { airDraft: 2 } }), 900);
    assert.strictEqual(schedule([opening({ closedHeight: 6.6 })]), 900, 'no air draft anywhere');
    assert.strictEqual(schedule([opening({ closedHeight: 6.6 })], { overrides: { airDraft: 0 } }), 900, '0 is unknown');
  });

  it('applies the configured margin', () => {
    // 5 + 1.5 < 6.6 passes; with a 2 m margin it does not
    assert.strictEqual(schedule([opening({ closedHeight: 6.6 })], { overrides: { airDraft: 5 }, config: { safetyMarginAirDraft: 2 } }), 900);
    assert.strictEqual(schedule([opening({ closedHeight: 6.6 })], { overrides: { airDraft: 5.9 }, config: { safetyMarginAirDraft: 0.5 } }), 0);
  });

  it('falls back to the vessel air draft, and the request wins over it', () => {
    assert.strictEqual(schedule([opening({ closedHeight: 6.6 })], { vesselAirDraft: 5 }), 0);
    assert.strictEqual(schedule([opening({ closedHeight: 6.6 })], { vesselAirDraft: 5, overrides: { airDraft: 8 } }), 900);
  });

  it('leaves the wait to a lock in the same group', () => {
    const span = opening({ closedHeight: 6.6, distanceFromStart: 60 });
    const theLock = lock();
    assert.strictEqual(schedule([theLock, span], { overrides: { airDraft: 5 } }), 3600);
    assert.strictEqual(theLock.waitSeconds, 3600);
    assert.strictEqual(span.waitSeconds, undefined);
    // the span still passes closed, but the group does wait — no "no wait"
    assert.strictEqual(span.note, 'passes closed (air draft 5.0 m + 1.5 m margin < closed 6.6 m)');
  });

  it('lets a non-passing opening span in the group own the wait', () => {
    const low = opening({ closedHeight: 6.6, distanceFromStart: 0 });
    const high = opening({ closedHeight: 3, distanceFromStart: 40 });
    const unknown = opening({ distanceFromStart: 80 });
    assert.strictEqual(schedule([low, high], { overrides: { airDraft: 5 } }), 900);
    assert.strictEqual(low.waitSeconds, undefined, 'a passing span never owns the wait');
    assert.strictEqual(high.waitSeconds, 900);
    const pair = [opening({ closedHeight: 6.6, distanceFromStart: 0 }), unknown];
    assert.strictEqual(schedule(pair, { overrides: { airDraft: 5 } }), 900);
    assert.strictEqual(unknown.waitSeconds, 900);
  });

  it('is recomputed per request', () => {
    const c = opening({ closedHeight: 6.6 });
    schedule([c], { overrides: { airDraft: 5 } });
    assert.strictEqual(c.passesClosed, true);
    schedule([c], { overrides: { airDraft: 9 } });
    assert.strictEqual(c.passesClosed, undefined);
    assert.strictEqual(c.note, undefined);
  });

  it('passesClosedSpan only accepts opening bridges', () => {
    assert.strictEqual(passesClosedSpan({ type: 'bridge', subtype: 'opening', closedHeight: 6.6 }, 5, margin), true);
    assert.strictEqual(passesClosedSpan({ type: 'bridge', subtype: 'fixed', closedHeight: 6.6 }, 5, margin), false);
    assert.strictEqual(passesClosedSpan({ type: 'bridge', closedHeight: 6.6 }, 5, margin), false);
    assert.strictEqual(passesClosedSpan({ type: 'lock', closedHeight: 6.6 }, 5, margin), false);
    assert.strictEqual(passesClosedSpan({ type: 'bridge', subtype: 'opening' }, 5, margin), false);
    assert.strictEqual(passesClosedSpan({ type: 'bridge', subtype: 'opening', closedHeight: 6.6 }, undefined, margin), false);
    assert.strictEqual(passesClosedSpan({ type: 'bridge', subtype: 'opening', closedHeight: 6.6 }, 0, margin), false);
    assert.strictEqual(passesClosedSpan({ type: 'bridge', subtype: 'opening', closedHeight: 6.6 }, 5.1, margin), false);
  });

  it('labels the three span kinds', () => {
    assert.strictEqual(RoutingEngine.formatSpanSuffix('opening', undefined, 6.6), ' (opening, closed 6.6m)');
    assert.strictEqual(RoutingEngine.formatSpanSuffix('opening', undefined), ' (opening span)');
    assert.strictEqual(RoutingEngine.formatSpanSuffix('fixed', 7.2), ' (fixed, 7.2m)');
  });

  it('names a structure that is not a bridge by its kind, and marks an estimated height', () => {
    const f = RoutingEngine.formatSpanSuffix;
    assert.strictEqual(f('fixed', 38.8, undefined, { kind: 'cable' }), ' (power line, 38.8m)');
    assert.strictEqual(f('fixed', 25.5, undefined, { kind: 'cable', heightUnknown: true }), ' (power line, ~25.5m)');
    assert.strictEqual(f('fixed', undefined, undefined, { kind: 'cable', heightUnknown: true }), ' (power line, height unknown)');
    assert.strictEqual(f('fixed', undefined, undefined, { kind: 'cable' }), ' (power line)');
    assert.strictEqual(f('opening', undefined, undefined, { kind: 'flood_barrier' }), ' (flood barrier, opening span)');
    assert.strictEqual(f(undefined, 4, undefined, { kind: 'weir' }), ' (weir, 4.0m)');
    // a bridge, said or not, reads as before
    assert.strictEqual(f('fixed', 7.2, undefined, { kind: 'bridge' }), ' (fixed, 7.2m)');
    assert.strictEqual(f('fixed', 7.2, undefined, {}), ' (fixed, 7.2m)');
    assert.strictEqual(f('fixed', undefined, undefined, { kind: 'bridge', heightUnknown: true }), ' (fixed, height unknown)');
    assert.strictEqual(f(undefined, 7.2, undefined, { kind: 'bridge' }), '');
  });
});

describe('a wait moves the tide clock, not just the total', () => {
  /**
   * The point of placing waits rather than summing them: an hour in a lock puts
   * every later leg an hour further into the tide. A flow field that reverses
   * on a known schedule makes that visible — sample it too early and the legs
   * after the lock get the wrong current, and the arrival time is wrong by more
   * than the wait itself.
   */
  const annotate = (waits: Array<{ atMetres: number; seconds: number }>) => {
    const engine = Object.create(RoutingEngine.prototype) as {
      _options: unknown;
      annotateSegmentTimes: (
        coords: unknown[], segs: unknown[], env: unknown, inputs: unknown, off: number,
        w?: Array<{ atMetres: number; seconds: number }>,
      ) => number;
      toRadians: (d: number) => number;
    };
    engine._options = testOptions({ ...DEFAULT_CONFIG });
    engine.toRadians = (d: number) => (d * Math.PI) / 180;

    const sampledAt: number[] = [];
    const departureMs = Date.parse('2026-08-03T00:00:00Z');
    const env = {
      departureMs,
      speedMs: 3,           // ~5.8 kn
      flow: {
        estimated: true, source: 'test', stations: [],
        sample: (_lat: number, _lon: number, atMs: number) => {
          sampledAt.push((atMs - departureMs) / 3_600_000); // ms -> hours
          return { u: 0, v: 0 };   // no push either way; we only watch the clock
        },
      },
    };
    // Three legs of 3 km each, due east.
    const coords = [[4.0, 51.0], [4.043, 51.0], [4.086, 51.0], [4.129, 51.0]];
    const segs = [{ distance: 3000 }, { distance: 3000 }, { distance: 3000 }];
    const total = engine.annotateSegmentTimes(coords, segs, env, inputsFor(engine._options as EngineOptions), 0, waits);
    return { total, sampledAt };
  };

  it('samples later legs after the wait has been spent', () => {
    const none = annotate([]);
    // A one-hour lock 3 km along: met after leg 1, before leg 2.
    const withLock = annotate([{ atMetres: 3000, seconds: 3600 }]);

    assert.strictEqual(none.sampledAt.length, 3);
    assert.strictEqual(withLock.sampledAt.length, 3);
    // Leg 1 is before the lock — unchanged.
    assert.ok(Math.abs(withLock.sampledAt[0] - none.sampledAt[0]) < 1e-9,
      'the leg before the lock samples at the same time');
    // Legs 2 and 3 are after it — each an hour later than before.
    for (const i of [1, 2]) {
      const shift = withLock.sampledAt[i] - none.sampledAt[i];
      assert.ok(Math.abs(shift - 1) < 1e-6,
        `leg ${i + 1} samples an hour later (shifted ${shift.toFixed(4)} h)`);
    }
    // And the wait is in the total exactly once.
    assert.ok(Math.abs((withLock.total - none.total) - 3600) < 1e-6);
  });

  it('spends a wait at the destination without sampling past it', () => {
    const end = annotate([{ atMetres: 999999, seconds: 1800 }]);
    const none = annotate([]);
    assert.deepStrictEqual(end.sampledAt, none.sampledAt,
      'a wait after the last leg shifts no sample');
    assert.ok(Math.abs((end.total - none.total) - 1800) < 1e-6);
  });
});

describe('one crossing per whole (parent_id grouping)', () => {
  // Woubrugsebrug in the Dutch database: one bridge whole with an opening span
  // and a fixed span ~15 m east. The spans' own names differ; the whole's name
  // is the bridge's.
  const LAT = 52.1667;
  const OPEN_LON = 4.639;
  const FIXED_LON = 4.63922; // ~15 m east
  const BRIDGE = 'Woubrugsebrug';

  type Part = {
    id: number; name: string | null; lat: number; lon: number; typeId: number; parentId: number | null;
    properties: Record<string, unknown>; info: Record<string, unknown>;
  };
  type Whole = { id: number; type_id: number; name: string | null; properties: string | null; parent_id: null };

  const bridgeWhole = (id: number, props: Record<string, unknown> = {}, name: string | null = BRIDGE): Whole =>
    ({ id, type_id: 2, name, properties: JSON.stringify(props), parent_id: null });
  const lockWhole = (id: number, props: Record<string, unknown> = {}, name: string | null = 'Test lock'): Whole =>
    ({ id, type_id: 1, name, properties: JSON.stringify(props), parent_id: null });

  /** The opening span, a bridge_span (type 6) of whole `parentId`. */
  const openSpan = (parentId: number | null, props: Record<string, unknown> = {}, name: string | null = 'Doorvaartopening 2'): Part => ({
    id: 11, name, lat: LAT, lon: OPEN_LON, typeId: 6, parentId, properties: { subtype: 'opening', ...props }, info: {},
  });
  /** The fixed span, 2.61 m (an `info` key, not a routing property). */
  const fixedSpan = (parentId: number | null, name: string | null = 'Doorvaartopening 1'): Part => ({
    id: 12, name, lat: LAT, lon: FIXED_LON, typeId: 6, parentId, properties: { subtype: 'fixed' }, info: { height: 2.61 },
  });
  const chamber = (id: number, parentId: number | null, props: Record<string, unknown> = {}, lon = OPEN_LON): Part => ({
    id, name: null, lat: LAT, lon, typeId: 5, parentId, properties: props, info: {},
  });

  /** A north-south route along `lon` through the structure, a point every ~22 m. */
  const routeAlong = (lon: number): [number, number][] => {
    const coords: [number, number][] = [];
    for (let i = -30; i <= 30; i++) coords.push([lon, LAT + i * 0.0002]);
    return coords;
  };

  /** One segment per coordinate pair, from node i to i + 1 (no edge in any file). */
  const chain = (coords: [number, number][]) => coords.slice(1).map((_c, i) => ({ from: i, to: i + 1 }));

  type Found = {
    name: string; type: string; subtype?: string; structure?: string; partId?: number;
    waitMinutes?: number; height?: number;
  };
  /** Run detectRouteStructures (an unknown stretch: the geometric fallback) for a route along `lon`, with `parts` and `wholes` as the database holds them. */
  const detect = async (parts: Part[], wholes: Whole[], lon: number) => {
    const engine = Object.create(RoutingEngine.prototype) as StubEngine;
    engine._options = testOptions({ ...DEFAULT_CONFIG });
    engine.toRadians = (d: number) => (d * Math.PI) / 180;
    engine.db = {
      getRoutePois: async (pairs: unknown[]) => pairs.map(() => ({ poiIds: [], known: false })),
      // Route building asks for parts without info (includeInfo false)...
      getPoisInBBox: async () => parts.map((p) => ({ ...p, info: {} })),
      // ...and reads it only for the spans it lists.
      getPoiInfo: async (ids: number[]) =>
        Object.fromEntries(parts.filter((p) => ids.includes(p.id) && Object.keys(p.info).length > 0).map((p) => [String(p.id), p.info])),
      getPoiParent: (row: { parent_id: number | null }) => wholes.find((w) => w.id === row.parent_id),
      withSpanKindSources: (ids: number[]) => ids,
      spanKind: () => undefined,
      spanHeightUnknown: () => false,
    };
    const coords = routeAlong(lon);
    return (await engine.detectRouteStructures(coords, chain(coords))) as Found[];
  };

  it('lists only the opening span when the route goes through it', async () => {
    const c = await detect([openSpan(1), fixedSpan(1)], [bridgeWhole(1)], OPEN_LON);
    assert.deepStrictEqual(c.map((x) => x.name), [`${BRIDGE} (opening span)`]);
    assert.strictEqual(c[0].subtype, 'opening');
    assert.strictEqual(c[0].partId, 11);
  });

  it('lists only the fixed span, with its info.height, when the route goes through it', async () => {
    const c = await detect([openSpan(1), fixedSpan(1)], [bridgeWhole(1)], FIXED_LON);
    assert.deepStrictEqual(c.map((x) => x.name), [`${BRIDGE} (fixed, 2.6m)`]);
    assert.strictEqual(c[0].height, 2.61);
  });

  it('keeps two wholes apart, each listed', async () => {
    const c = await detect([openSpan(1), fixedSpan(2)], [bridgeWhole(1), bridgeWhole(2)], OPEN_LON);
    assert.strictEqual(c.length, 2);
  });

  it('passes the whole\'s id on as the crossing\'s structure string', async () => {
    const c = await detect([openSpan(1), fixedSpan(2)], [bridgeWhole(1), bridgeWhole(2)], OPEN_LON);
    assert.deepStrictEqual(c.map((x) => x.structure).sort(), ['1', '2']);
  });

  it('treats a span whose whole is not loaded as a whole of its own', async () => {
    // Both spans point at whole 99, which is in no loaded file: each stands alone
    // under its own id, so the two are not merged, and the name is the span's.
    const c = await detect([openSpan(99), fixedSpan(99)], [], OPEN_LON);
    assert.deepStrictEqual(c.map((x) => x.structure).sort(), ['11', '12']);
    assert.ok(c.some((x) => x.name === 'Doorvaartopening 2 (opening span)'));
  });

  it('names a span over a lock head after the span, since it carries the bridge\'s own name', async () => {
    const c = await detect([openSpan(5, {}, 'Brug over de sluis')], [lockWhole(5)], OPEN_LON);
    assert.deepStrictEqual(c.map((x) => x.name), ['Brug over de sluis (opening span)']);
    assert.strictEqual(c[0].type, 'bridge');
    assert.strictEqual(c[0].structure, '5', 'it belongs to the lock whole it is carried over');
  });

  it('names a lock crossing after the lock and reports the chamber used', async () => {
    const c = await detect([chamber(21, 5), chamber(22, 5, {}, OPEN_LON + 0.0003)], [lockWhole(5)], OPEN_LON);
    assert.strictEqual(c.length, 1, 'two chambers of one lock are one crossing');
    assert.strictEqual(c[0].type, 'lock');
    assert.strictEqual(c[0].name, 'Test lock');
    assert.strictEqual(c[0].partId, 21);
  });

  it('reads the lock\'s wait for a chamber without its own, and the chamber\'s own value (0 included) otherwise', async () => {
    const whole = lockWhole(5, { typical_wait_minutes: 20 });
    const inherits = await detect([chamber(21, 5)], [whole], OPEN_LON);
    assert.strictEqual(inherits[0].waitMinutes, 20);
    const overrides = await detect([chamber(21, 5, { typical_wait_minutes: 0 })], [whole], OPEN_LON);
    assert.strictEqual(overrides[0].waitMinutes, 0, 'a chamber that stands open overrides the lock with 0');
    const other = await detect([chamber(21, 5, { typical_wait_minutes: 7 })], [whole], OPEN_LON);
    assert.strictEqual(other[0].waitMinutes, 7);
  });

  it('reads a span over a lock head\'s own wait, never the lock\'s; a span under a bridge whole ignores a stray own value', async () => {
    const lock = lockWhole(5, { typical_wait_minutes: 20 });
    const own = await detect([openSpan(5, { typical_wait_minutes: 4 })], [lock], OPEN_LON);
    assert.strictEqual(own[0].waitMinutes, 4);
    const inherited = await detect([openSpan(5)], [lock], OPEN_LON);
    assert.strictEqual(inherited[0].waitMinutes, undefined);
    const overOpenLock = await detect([openSpan(5)], [lockWhole(5, { typical_wait_minutes: 0 })], OPEN_LON);
    assert.strictEqual(overOpenLock[0].waitMinutes, undefined, 'the lock stands open, the bridge does not');
    const bridge = bridgeWhole(1, { typical_wait_minutes: 15 });
    const underBridge = await detect([openSpan(1, { typical_wait_minutes: 4 })], [bridge], OPEN_LON);
    assert.strictEqual(underBridge[0].waitMinutes, 15, 'only a span under a lock carries its own value');
  });

  it('lists the span the route line goes through, not the one nearest a graph node', async () => {
    // The real NL graph: one 131 m edge passes the bridge through the opening
    // span, but its node south of the bridge is 31.4 m from the fixed span and
    // 33.1 m from the opening. The line itself is 6.7 m from the opening.
    const parts: Part[] = [
      { id: 1, name: 'opening', lat: 52.16674, lon: 4.63913, typeId: 6, parentId: 7, properties: { subtype: 'opening' }, info: {} },
      { id: 2, name: 'fixed', lat: 52.16678, lon: 4.63934, typeId: 6, parentId: 7, properties: { subtype: 'fixed' }, info: { height: 2.61 } },
    ];
    const engine = Object.create(RoutingEngine.prototype) as StubEngine;
    engine._options = testOptions({ ...DEFAULT_CONFIG });
    engine.toRadians = (d: number) => (d * Math.PI) / 180;
    engine.db = {
      getRoutePois: async (pairs: unknown[]) => pairs.map(() => ({ poiIds: [], known: false })),
      getPoisInBBox: async () => parts.map((p) => ({ ...p, info: {} })),
      getPoiInfo: async () => ({}),
      getPoiParent: () => bridgeWhole(7),
      withSpanKindSources: (ids: number[]) => ids,
      spanKind: () => undefined,
      spanHeightUnknown: () => false,
    };
    const line: [number, number][] = [[4.63942, 52.1665], [4.63861, 52.16757]];
    const c = await engine.detectRouteStructures(line, chain(line));
    assert.deepStrictEqual(c.map((x: { name: string }) => x.name), [`${BRIDGE} (opening span)`]);
  });
});

/** The private parts of RoutingEngine these tests reach into, on an engine built without a constructor. */
interface StubEngine {
  _options: unknown;
  toRadians: (d: number) => number;
  db: unknown;
  detectRouteStructures: (coords: unknown[], segs: unknown[]) => Promise<Array<{ name: string }>>;
  crossingWaitSchedule: (coords: unknown[], segs: unknown[], crossings: unknown[], inputs: unknown) => Array<{ seconds: number }>;
}

describe('synthetic lock entry from the edges', () => {
  const run = (db: unknown) => {
    const engine = Object.create(RoutingEngine.prototype) as StubEngine;
    engine._options = testOptions({ ...DEFAULT_CONFIG });
    engine.db = db;
    const crossings: Array<{ name: string; waitMinutes?: number }> = [];
    const segs = [{ distance: 100, lockIds: [100] }, { distance: 100 }];
    const sched = engine.crossingWaitSchedule([[4, 51], [4.001, 51], [4.002, 51]], segs, crossings, inputsFor(engine._options as EngineOptions));
    return { crossings, sched };
  };

  it('takes the whole\'s name and typical_wait_minutes', () => {
    const whole = { id: 100, type_id: 1, parent_id: null, name: 'Big Lock', properties: '{"typical_wait_minutes":10}' };
    const { crossings, sched } = run({ getPoiRow: () => whole, poiDisplayName: (r: { name: string }) => r.name });
    assert.strictEqual(crossings.length, 1);
    assert.strictEqual(crossings[0].name, 'Big Lock');
    assert.strictEqual(crossings[0].waitMinutes, 10);
    assert.strictEqual(sched.reduce((t: number, w: { seconds: number }) => t + w.seconds, 0), 600);
  });

  it('keeps "Lock" and the configured default when the whole is unknown or gives no wait', () => {
    const a = run({ getPoiRow: () => undefined, poiDisplayName: () => '' });
    assert.strictEqual(a.crossings[0].name, 'Lock');
    assert.strictEqual(a.crossings[0].waitMinutes, undefined);
    const whole = { id: 100, type_id: 1, parent_id: null, name: '', properties: '{}' };
    const b = run({ getPoiRow: () => whole, poiDisplayName: (r: { name: string }) => r.name });
    assert.strictEqual(b.crossings[0].name, 'Lock');
    assert.strictEqual(b.sched.reduce((t: number, w: { seconds: number }) => t + w.seconds, 0), 3600);
  });
});

describe('two lockings whose spans abut', () => {
  // The reverse of the POI-model fixture: Lock B's span ends where Test
  // Lock's starts, and Lock B's point sits at the end of its own span.
  const pos = { latitude: 51, longitude: 4 };
  const lockB = { type: 'lock', name: 'Lock B', structure: '200', passage: 0, waitMinutes: 0, position: pos, distanceFromStart: 1370, lockSpan: [685, 1370] };
  const testLock = { type: 'lock', name: 'Test Lock', structure: '100', passage: 0, waitMinutes: 20, position: pos, distanceFromStart: 2740, lockSpan: [1370, 2740] };
  const span = { type: 'bridge', subtype: 'opening', name: 'Road bridge', structure: '100', passage: 0, waitMinutes: 3, position: pos, distanceFromStart: 2055 };

  it('are two groups, each with its own wait', () => {
    const groups = RoutingEngine.groupCrossings([lockB, testLock, span] as never);
    assert.deepStrictEqual(
      groups.map((g) => g.map((c) => c.name)),
      [['Lock B'], ['Test Lock', 'Road bridge']],
    );
  });

  it('a lock without a span of its own still groups with a locking beside it', () => {
    // Hansweert: two locks at one chainage, only one of them holding the span.
    const west = { ...testLock, name: 'Westsluis', structure: '300', lockSpan: undefined, distanceFromStart: 2000 };
    const groups = RoutingEngine.groupCrossings([testLock, west] as never);
    assert.strictEqual(groups.length, 1);
  });
});

describe('bridge line for the geometry fallback', () => {
  const span = (lat: number, lon: number) => ({ lat, lon, typeId: 6 });
  const bridge = { type_id: 2 };
  // Two spans about 360 m apart along a line running north-east.
  const spans = [span(51.62582, 3.9097), span(51.62829, 3.91305)];

  it('counts an edge that crosses the line, not one running beside it', () => {
    const axis = RoutingEngine.bridgeAxis(spans, bridge)!;
    assert.ok(axis);
    // Across, from south-east to north-west of the line.
    assert.strictEqual(axis.meets([3.9112, 51.6262], [3.9095, 51.6272]), true);
    // Alongside, a few metres south-east of it the whole way.
    assert.strictEqual(axis.meets([3.9086, 51.62512], [3.91185, 51.62833]), false);
  });

  it('gives no line for a lock, a single span, or spans side by side', () => {
    assert.strictEqual(RoutingEngine.bridgeAxis(spans, { type_id: 1 }), undefined);
    assert.strictEqual(RoutingEngine.bridgeAxis([spans[0]], bridge), undefined);
    assert.strictEqual(RoutingEngine.bridgeAxis([span(51.6258, 3.9097), span(51.62581, 3.90971)], bridge), undefined);
    assert.strictEqual(RoutingEngine.bridgeAxis(spans, undefined), undefined);
  });

  it('counts an edge whose ends both lie on the line', () => {
    const axis = RoutingEngine.bridgeAxis(spans, bridge)!;
    assert.strictEqual(axis.meets([spans[0].lon, spans[0].lat], [spans[1].lon, spans[1].lat]), true);
  });

  it('counts an edge that crosses the line through a span a few metres off it', () => {
    // Spans at (0,0), (100,0) and (50,10) in metres east/north of the first.
    const lat0 = 52.0;
    const lon0 = 5.0;
    const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
    const ky = 110540;
    const at = (x: number, y: number): [number, number] => [lon0 + x / kx, lat0 + y / ky];
    const row = [at(0, 0), at(100, 0), at(50, 10)].map(([lon, lat]) => span(lat, lon));
    const axis = RoutingEngine.bridgeAxis(row, bridge)!;
    assert.ok(axis);
    const middle: [number, number] = [row[2].lon, row[2].lat];
    // Through the middle span, on the north side of the line through the outer two.
    assert.strictEqual(axis.meets(at(50, 5), at(50, 15), middle), true);
    // Alongside, between that line and the middle span.
    assert.strictEqual(axis.meets(at(0, 5), at(100, 5), middle), false);
  });

  it('gives no line for spans that are not in a row', () => {
    // A third span about 110 m off the line through the other two.
    const off = [...spans, span(51.6262, 3.9125)];
    assert.strictEqual(RoutingEngine.bridgeAxis(off, bridge), undefined);
    // One a metre or so off the line still gives it.
    assert.ok(RoutingEngine.bridgeAxis([...spans, span(51.627055, 3.911375)], bridge));
  });
});
