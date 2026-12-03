import assert from 'node:assert';
import { describe, it } from 'node:test';
import {
  KNOTS_TO_MS,
  MAX_TIMELINE_SAMPLES,
  noCurrentField,
  prepareStationFlowField,
  prepareTideHeights,
  resampleTimeline,
  type CurrentProvider,
  type TideHeightProvider,
  type TideStationInfo,
} from '../dist/index.js';

// In-memory providers: the field math needs nothing from Signal K.

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);

const heightStations: TideStationInfo[] = [
  { id: 'a', name: 'A', latitude: 52.0, longitude: 5.0 },
  { id: 'b', name: 'B', latitude: 52.1, longitude: 5.0 },
  { id: 'c', name: 'C', latitude: 52.0, longitude: 5.1 },
];

function heights(): TideHeightProvider {
  return {
    findStations: async () => heightStations,
    fetchTimeline: async (_id, startMs, endMs) => {
      const s = Math.floor(startMs / HOUR) * HOUR;
      const e = Math.ceil(endMs / HOUR) * HOUR;
      const timeline = [];
      for (let t = s; t <= e; t += 600_000) {
        // 0.5 m datum offset, 1 m amplitude, 12 h period
        const level = 0.5 + Math.sin((2 * Math.PI * (t - T0)) / (12 * HOUR));
        timeline.push({ time: new Date(t).toISOString(), level });
      }
      return { timeline };
    },
    probe: async () => ({ available: true, stations: heightStations }),
  };
}

function currents(): CurrentProvider {
  const st = { id: 'x', name: 'X', latitude: 52.0, longitude: 5.0, vectorCapable: true };
  return {
    findStations: async () => [st],
    fetchTimeline: async (_id, startMs, endMs) => {
      const timeline = [];
      for (let t = startMs; t <= endMs; t += 600_000) {
        timeline.push({ time: new Date(t).toISOString(), u: 1, v: 0 });
      }
      return { timeline };
    },
    probe: async () => true,
  };
}

describe('tide fields with in-memory providers', () => {
  const pts = [{ latitude: 52.02, longitude: 5.02 }];

  it('prepareTideHeights gives a rise above low water', async () => {
    const field = await prepareTideHeights(heights(), pts, T0, T0 + 10 * HOUR);
    assert.ok(field);
    assert.strictEqual(field.stations.length, 3);
    const high = field.riseAt(52.02, 5.02, T0 + 3 * HOUR);
    const low = field.riseAt(52.02, 5.02, T0 + 9 * HOUR);
    assert.ok(high !== null && high > 1.5);
    assert.ok(low !== null && low >= 0 && low < 0.5);
    assert.ok(field.maxRiseM <= 2.0 + 1e-9);
  });

  it('prepareTideHeights returns null with no stations or a failing provider', async () => {
    const none: TideHeightProvider = { ...heights(), findStations: async () => [] };
    assert.strictEqual(await prepareTideHeights(none, pts, T0, T0 + HOUR), null);
    const broken: TideHeightProvider = {
      ...heights(),
      findStations: async () => {
        throw new Error('down');
      },
    };
    assert.strictEqual(await prepareTideHeights(broken, pts, T0, T0 + HOUR), null);
  });

  it('a failing provider logs no error text above debug', async () => {
    const lines: Array<[string, string]> = [];
    const logger = {
      debug: (m: string) => lines.push(['debug', m]),
      info: (m: string) => lines.push(['info', m]),
      warn: (m: string) => lines.push(['warn', m]),
      error: (m: string) => lines.push(['error', m]),
    };
    const secret = 'at 52.123,5.456';
    const boom = async () => {
      throw new Error(secret);
    };
    await prepareTideHeights({ ...heights(), findStations: boom }, pts, T0, T0 + HOUR, logger);
    await prepareStationFlowField({ ...currents(), findStations: boom }, pts, T0, T0 + HOUR, logger);
    assert.ok(lines.some(([l]) => l === 'warn'));
    for (const [level, message] of lines) {
      if (level !== 'debug') assert.ok(!message.includes(secret), `${level}: ${message}`);
    }
    assert.ok(lines.some(([l, m]) => l === 'debug' && m.includes(secret)));
  });

  it('prepareStationFlowField samples station vectors, zero out of range', async () => {
    const field = await prepareStationFlowField(currents(), pts, T0, T0 + 2 * HOUR);
    assert.ok(field);
    assert.strictEqual(field.source, 'stations');
    const near = field.sample(52.0, 5.0, T0 + HOUR);
    assert.ok(Math.abs(near.u - 1) < 1e-9);
    assert.deepStrictEqual(field.sample(53.0, 6.0, T0 + HOUR), { u: 0, v: 0 });
    assert.ok(field.maxSpeedMs >= 1);
  });

  it('noCurrentField is zero everywhere', () => {
    const f = noCurrentField(heightStations);
    assert.strictEqual(f.source, 'heights');
    assert.deepStrictEqual(f.sample(52, 5, T0), { u: 0, v: 0 });
    assert.strictEqual(typeof KNOTS_TO_MS, 'number');
  });
});

describe('provider timelines with gaps', () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  const STEP = 600_000;

  it('keeps the samples after a gap at their own times, filling the gap by time', () => {
    // u = minutes since T0 / 10; the sample at +20 min is missing (null).
    const entries = [0, 1, 2, 3, 4].map((k) => ({
      time: iso(T0 + k * STEP),
      values: k === 2 ? null : [k],
    }));
    const grid = resampleTimeline(entries)!;
    assert.strictEqual(grid.startMs, T0);
    assert.strictEqual(grid.stepMs, STEP);
    assert.deepStrictEqual(grid.series.map((x) => x[0]), [0, 1, 2, 3, 4]);
  });

  it('cuts leading and trailing gaps, leaves a regular timeline as it is', () => {
    const entries = [0, 1, 2, 3, 4, 5].map((k) => ({
      time: iso(T0 + k * STEP),
      values: k === 0 || k === 5 ? null : [k * 2, -k],
    }));
    const grid = resampleTimeline(entries)!;
    assert.strictEqual(grid.startMs, T0 + STEP);
    assert.deepStrictEqual(grid.series, [[2, -1], [4, -2], [6, -3], [8, -4]]);
    assert.strictEqual(resampleTimeline(entries.slice(0, 3)), undefined, 'fewer than three samples with a value');
  });

  it('refuses samples that all share one time, and ends the grid on the last sample', () => {
    const same = [0, 0, 0].map(() => ({ time: iso(T0), values: [1] }));
    assert.strictEqual(resampleTimeline([...same, { time: iso(T0 + STEP), values: null }]), undefined);
    const uneven = [0, 10, 25].map((m) => ({ time: iso(T0 + m * 60_000), values: [m] }));
    const grid = resampleTimeline(uneven)!;
    assert.strictEqual(grid.stepMs, 5 * 60_000);
    assert.deepStrictEqual(grid.series.map((x) => x[0]), [0, 5, 10, 15, 20, 25], 'every sample on the grid, none past 25 minutes');
  });

  it('keeps every sample of an uneven timeline as a grid point', () => {
    // Low water at minute 20 must stay exactly zero.
    const entries = [[0, 0], [10, 2], [20, 0], [27, 2]].map(([m, v]) => ({ time: iso(T0 + m * 60_000), values: [v] }));
    const grid = resampleTimeline(entries)!;
    assert.strictEqual(grid.stepMs, 60_000);
    assert.strictEqual(grid.series[20][0], 0, 'the low water at minute 20');
    assert.strictEqual(grid.series[27][0], 2, 'the last sample');
    assert.strictEqual(grid.series.length, 28);
  });

  it('refuses a timeline whose samples share no step a grid could hold', () => {
    // 1 ms is the only step that keeps all three: six billion points.
    const entries = [0, 2_000_000_000, 5_999_999_999].map((ms) => ({ time: iso(T0 + ms), values: [ms] }));
    assert.strictEqual(resampleTimeline(entries), undefined);
  });

  it('refuses a timeline whose samples have different numbers of values', () => {
    const entries = [[0], [1, 10], [2]].map((values, i) => ({ time: iso(T0 + i * 600_000), values }));
    assert.strictEqual(resampleTimeline(entries), undefined);
  });

  it('refuses, and returns at once, a grid over the whole range of dates', () => {
    const entries = [-8_640_000_000_000_000, -8_639_999_999_999_999, 8_640_000_000_000_000].map((ms) => ({
      time: new Date(ms).toISOString(),
      values: [1],
    }));
    assert.strictEqual(resampleTimeline(entries), undefined);
  });

  it('refuses a timeline whose smallest gap would make the grid too long', () => {
    // A pair 1 ms apart in a day of data: a 1 ms step, 86.4 million samples.
    const entries = [0, 1, 86_400_000].map((ms) => ({ time: iso(T0 + ms), values: [1] }));
    assert.strictEqual(resampleTimeline(entries), undefined);
    const day = Array.from({ length: 145 }, (_, k) => ({ time: iso(T0 + k * STEP), values: [k] }));
    assert.strictEqual(resampleTimeline(day)?.series.length, 145, 'a day at 10 minutes is kept');
    assert.ok(MAX_TIMELINE_SAMPLES >= 7 * 24 * 6, 'a week at 10 minutes fits');
  });

  it('takes the step from the samples with a value, not from cut-off nulls', () => {
    const lead = [{ time: iso(T0 - 2), values: null }, { time: iso(T0 - 1), values: null }];
    const data = [0, 1, 2].map((k) => ({ time: iso(T0 + k * STEP), values: [k] }));
    const grid = resampleTimeline([...lead, ...data, { time: iso(T0 + 2 * STEP + 1), values: null }])!;
    assert.strictEqual(grid.stepMs, STEP);
    assert.deepStrictEqual(grid.series.map((x) => x[0]), [0, 1, 2]);
  });

  it('a tide station with a missing level reads the right rise later on', async () => {
    const base = heights();
    const gapped: TideHeightProvider = {
      ...base,
      fetchTimeline: async (id, startMs, endMs) => {
        const data = await base.fetchTimeline(id, startMs, endMs);
        const timeline = (data.timeline ?? []).map((e: any) =>
          id === 'a' && Date.parse(e.time) === T0 + HOUR ? { ...e, level: null } : e,
        );
        return { ...data, timeline };
      },
    };
    const pts = [{ latitude: 52.02, longitude: 5.02 }];
    const whole = (await prepareTideHeights(heights(), pts, T0, T0 + 10 * HOUR))!;
    const holed = (await prepareTideHeights(gapped, pts, T0, T0 + 10 * HOUR))!;
    const at = T0 + 4 * HOUR;
    const want = whole.riseAt(52.02, 5.02, at);
    assert.ok(want !== null);
    assert.ok(Math.abs(holed.riseAt(52.02, 5.02, at)! - want) < 1e-9, 'the later rise is read at its own time');
  });

  it('a current station with a null sample reads the right flow later on', async () => {
    const provider: CurrentProvider = {
      findStations: async () => [{ id: 's', name: 'S', latitude: 52, longitude: 5, vectorCapable: true }],
      probe: async () => true,
      fetchTimeline: async (_id, startMs, endMs) => {
        const timeline = [];
        for (let t = Math.floor(startMs / HOUR) * HOUR; t <= endMs; t += STEP) {
          const missing = t === T0;
          // u grows by 0.1 m/s every 10 minutes from T0 - 1h.
          const u = Math.round((t - (T0 - HOUR)) / STEP) / 10;
          timeline.push({ time: iso(t), u: missing ? null : u, v: missing ? null : 0 });
        }
        return { timeline };
      },
    };
    const field = (await prepareStationFlowField(provider, [{ latitude: 52, longitude: 5 }], T0, T0 + 2 * HOUR))!;
    assert.ok(field);
    // At T0 + 1h: 12 steps after T0 - 1h. Dropping the null without fixing
    // the times read it one step late (1.3).
    assert.ok(Math.abs(field.sample(52, 5, T0 + HOUR).u - 1.2) < 1e-9);
  });
});
