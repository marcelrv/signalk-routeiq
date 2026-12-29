/**
 * The times shown at bridges and locks by the web app and the Freeboard panel.
 *
 * Both are browser scripts without exports, so their pure helpers are cut out
 * of the source by name and run in a VM: what is tested is what ships.
 */
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import vm from 'node:vm';

// Clock times are local; this zone has a DST change to count days across.
process.env.TZ = 'Europe/Amsterdam';

const espree = createRequire(import.meta.url)('espree');

/** The named function declarations of a script, evaluated on their own. */
function load(file: string, names: string[], globals: object = {}): any {
  const src = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const found = new Map<string, string>();
  const walk = (node: any) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'FunctionDeclaration' && names.includes(node.id.name)) {
      found.set(node.id.name, src.slice(node.start, node.end));
    }
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) v.forEach(walk);
      else walk(v);
    }
  };
  walk(espree.parse(src, { ecmaVersion: 'latest', sourceType: 'module' }));
  assert.deepStrictEqual(names.filter((n) => !found.has(n)), [], `missing in ${file}`);
  const context = vm.createContext({ ...globals });
  return vm.runInContext(`${[...found.values()].join('\n')};({${names.join(',')}})`, context);
}

const shared = [
  'planDeparture',
  'clockTime',
  'crossingTime',
  'groupTimeEntries',
  'crossingTimeParts',
  'crossingTimesNote',
];
const web = load('public/app.js', [...shared, 'formatTime', 'depArrival']);
const panel = load(
  'plotterext/panel.js',
  [...shared, 'fmtDurationSec', 'fmtDuration', 'fmtDistance', 'summaryLine'],
  { cfg: { averageSpeedKnots: 6 }, units: {} },
);

/** Local time in Amsterdam, as epoch milliseconds. */
const local = (iso: string) => new Date(iso).getTime();
const entry = (arriveSeconds: number, departSeconds: number, more: object = {}) => ({
  arriveSeconds,
  departSeconds,
  ...more,
});
const texts = (parts: Array<{ text: string }> | null) =>
  parts === null ? null : Array.from(parts, (p) => p.text);
const titles = (parts: Array<{ title: string }>) => Array.from(parts, (p) => p.title);

for (const [name, ui] of [['web app', web], ['panel', panel]] as const) {
  const dur = (webText: string, panelText: string) => (name === 'web app' ? webText : panelText);

  describe(`crossing times in the ${name}`, () => {
    const departed = local('2026-11-15T10:00:00');

    it('dated, with and without a wait', () => {
      assert.deepStrictEqual(texts(ui.crossingTimeParts(departed, entry(1200, 2100))), [
        'arr 10:20',
        '⏳ ' + dur('15m', '0:15'),
        'dep 10:35',
      ]);
      const pass = ui.crossingTimeParts(departed, entry(1200, 1200));
      assert.deepStrictEqual(texts(pass), ['pass 10:20']);
      assert.deepStrictEqual(titles(pass), ['']);
    });

    it('undated: time after departure', () => {
      const parts = ui.crossingTimeParts(null, entry(4800, 8400));
      assert.deepStrictEqual(texts(parts), [
        'arr ' + dur('+1h 20m', '+1:20'),
        '⏳ ' + dur('1h 0m', '1:00'),
        'dep ' + dur('+2h 20m', '+2:20'),
      ]);
      assert.deepStrictEqual(titles(parts), ['time after departure', '', 'time after departure']);
      assert.deepStrictEqual(texts(ui.crossingTimeParts(null, entry(0, 0))), [
        'pass ' + dur('+0m', '+0:00'),
      ]);
    });

    it('marks a later day, across a month and a year', () => {
      const late = local('2026-12-31T23:30:00');
      const parts = ui.crossingTimeParts(late, entry(1200, 3000));
      assert.deepStrictEqual(texts(parts), [
        'arr 23:50',
        '⏳ ' + dur('30m', '0:30'),
        'dep 00:20+1',
      ]);
      assert.deepStrictEqual(titles(parts), ['', '', 'the day after departure']);
      assert.strictEqual(ui.clockTime(late, 49 * 3600).text, '00:30+3');
      assert.strictEqual(ui.crossingTime(late, 49 * 3600).title, '3 days after departure');
      assert.strictEqual(ui.clockTime(local('2027-01-31T23:00:00'), 7200).text, '01:00+1');
    });

    it('counts calendar days over a DST change', () => {
      // 28 March 2027 has 23 hours, 31 October 2027 has 25.
      assert.strictEqual(ui.clockTime(local('2027-03-27T23:30:00'), 24 * 3600).text, '00:30+2');
      assert.strictEqual(ui.clockTime(local('2027-03-28T00:30:00'), 22.5 * 3600).text, '00:00+1');
      assert.strictEqual(ui.clockTime(local('2027-10-31T00:30:00'), 24 * 3600).text, '23:30');
    });

    it('rounds to the minute so that a row adds up', () => {
      // 59.6 min to a 14.8 min wait: 11:00 + 0:14 = 11:14, not 0:15.
      const e = entry(3576, 3576 + 888);
      assert.deepStrictEqual(texts(ui.crossingTimeParts(departed, e)), [
        'arr 11:00',
        '⏳ ' + dur('14m', '0:14'),
        'dep 11:14',
      ]);
      // A wait that rounds away is a pass.
      assert.deepStrictEqual(texts(ui.crossingTimeParts(departed, entry(600, 620))), ['pass 10:10']);
      // A departure with seconds is rounded with the instant, not before it.
      assert.strictEqual(ui.clockTime(departed + 40_000, 30).text, '10:01');
    });

    it('shows no times for a result without them', () => {
      assert.strictEqual(ui.crossingTimeParts(departed, { waitSeconds: 900 }), null);
      assert.strictEqual(ui.crossingTimeParts(null, { arriveSeconds: 60 }), null);
      assert.strictEqual(ui.crossingTimeParts(null, entry(NaN, NaN)), null);
      assert.strictEqual(ui.planDeparture({}), null);
      assert.strictEqual(ui.planDeparture({ departureTime: 'soon' }), null);
      assert.strictEqual(ui.planDeparture({ departureTime: '2026-11-15T09:00:00.000Z' }), departed);
    });

    it('takes a group\'s times from each crossing that owns a wait', () => {
      const entries = (list: object[], main: object) => Array.from(ui.groupTimeEntries(list, main));
      const span = entry(1000, 1000);
      const owner = entry(1010, 1910, { waitSeconds: 900 });
      assert.deepStrictEqual(entries([span, owner], span), [owner]);
      assert.deepStrictEqual(entries([owner, span], span), [owner]);
      // The bridges over both heads of a long lock, each with its own wait.
      const second = entry(5161, 6061, { waitSeconds: 900 });
      assert.deepStrictEqual(entries([owner, span, second], span), [owner, second]);
      const other = entry(1005, 1005);
      assert.deepStrictEqual(entries([span, other], other), [other]);
    });

    it('says whose wait a crossing shares', () => {
      const shared = entry(1200, 1200, { sharesWaitWith: 'Han Lammersbrug (Brug 2202) (opening, closed 2.7m)' });
      assert.deepStrictEqual(texts(ui.crossingTimeParts(departed, shared)), [
        'pass 10:20',
        '⏳ shared with Han Lammersbrug (Brug 2202)',
      ]);
      const main = entry(1200, 1200);
      assert.deepStrictEqual(Array.from(ui.groupTimeEntries([main, shared], main)), [shared]);
      // Its own wait comes first.
      const own = entry(1200, 2100, { waitSeconds: 900 });
      assert.deepStrictEqual(Array.from(ui.groupTimeEntries([shared, own], shared)), [own]);
    });

    it('shows one wait for a lock and the bridge it covers', () => {
      const lock = entry(1200, 4800, { waitSeconds: 3600 });
      const bridge = entry(4830, 4830);
      assert.deepStrictEqual(texts(ui.crossingTimeParts(departed, lock)), [
        'arr 10:20',
        '⏳ ' + dur('1h 0m', '1:00'),
        'dep 11:20',
      ]);
      assert.deepStrictEqual(texts(ui.crossingTimeParts(departed, bridge)), ['pass 11:21']);
    });

    it('says what a leading plus means only for an undated plan', () => {
      assert.match(ui.crossingTimesNote(null), /^\+ is time after departure\. Times at bridges and locks are estimates\./);
      assert.match(ui.crossingTimesNote(departed), /^Times at bridges and locks are estimates\. Opening hours are not taken into account\.$/);
    });
  });
}

describe('crossing times against the summary', () => {
  const departureTime = '2026-12-31T21:00:00.000Z'; // 22:00 local
  const total = 7599; // ends 00:06:39 the next day
  const result = {
    departureTime,
    arrivalTime: new Date(Date.parse(departureTime) + total * 1000).toISOString(),
    totalSeconds: total,
    totalSecondsNoTide: total,
    totalDistance: 20000,
    tide: { enabled: true, source: 'heights' },
  };
  const last = entry(total, total);

  it('the crossing at the destination equals "arr" and the total', () => {
    assert.match(panel.summaryLine(result), / {2}2:07 {2}.* arr 00:07\+1$/);
    assert.deepStrictEqual(texts(panel.crossingTimeParts(panel.planDeparture(result), last)), ['pass 00:07+1']);
    assert.deepStrictEqual(texts(panel.crossingTimeParts(null, last)), ['pass +2:07']);

    assert.deepStrictEqual(texts(web.crossingTimeParts(web.planDeparture(result), last)), ['pass 00:07+1']);
    assert.strictEqual(web.depArrival({ departureTime, result }), '00:07+1');
    assert.strictEqual(web.formatTime(total / 3600), '2h 7m');
    assert.deepStrictEqual(texts(web.crossingTimeParts(null, last)), ['pass +2h 7m']);
  });

  it('never prints 60 minutes', () => {
    assert.strictEqual(web.formatTime(7199 / 3600), '2h 0m');
    assert.strictEqual(web.formatTime(5430 / 3600), '1h 31m');
    assert.strictEqual(web.formatTime(0), '');
    assert.strictEqual(web.formatTime(-1), '');
    assert.strictEqual(web.formatTime(NaN), '');
  });

  it('keeps the departure list\'s arrival rules', () => {
    assert.strictEqual(web.depArrival({ departureTime, result: { totalSeconds: 600 } }), '22:10');
    assert.strictEqual(web.depArrival({ departureTime, result: { totalSeconds: NaN } }), '');
    assert.strictEqual(web.depArrival({ departureTime, result: null }), '');
  });
});
