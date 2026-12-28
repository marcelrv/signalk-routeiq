import type { RouteCrossing } from "./types.js";

/**
 * Set `arriveSeconds` and `departSeconds` on every crossing that has a
 * chainage, in whole seconds from departure. Arrival is the sailing time to the
 * crossing plus the waits of the crossings earlier on the route; departure adds
 * the crossing's own wait. At the same chainage a crossing without a wait comes
 * before the one that owns it. Crossings sharing a wait count it once, as only
 * its owner has `waitSeconds`. The list itself is not reordered.
 *
 * @param crossings - The route's crossings (mutated).
 * @param cum - Chainage of each route vertex, m (`cumulativeDistances`).
 * @param seconds - Unrounded sailing seconds of each segment, waits excluded;
 *                  segment i runs from vertex i to vertex i + 1.
 */
export function setCrossingTimes(
  crossings: RouteCrossing[],
  cum: number[],
  seconds: number[],
): void {
  const placed: Array<{ crossing: RouteCrossing; at: number }> = [];
  for (const crossing of crossings) {
    delete crossing.arriveSeconds;
    delete crossing.departSeconds;
    if (typeof crossing.distanceFromStart === "number")
      placed.push({ crossing, at: crossing.distanceFromStart });
  }
  placed.sort(
    (a, b) =>
      a.at - b.at ||
      Number(!!a.crossing.waitSeconds) - Number(!!b.crossing.waitSeconds),
  );

  let segment = 0;
  let sailed = 0; // sailing seconds to the start of `segment`
  let waited = 0;
  for (const { crossing, at } of placed) {
    while (segment < seconds.length - 1 && cum[segment + 1] < at) {
      sailed += seconds[segment];
      segment++;
    }
    // A detector's chainage is rounded, so it can lie just past the end.
    const length = (cum[segment + 1] ?? 0) - (cum[segment] ?? 0);
    const part =
      length > 0 ? Math.min(1, Math.max(0, (at - cum[segment]) / length)) : 0;
    const wait = crossing.waitSeconds ?? 0;
    crossing.arriveSeconds = Math.round(
      sailed + part * (seconds[segment] ?? 0) + waited,
    );
    crossing.departSeconds = crossing.arriveSeconds + wait;
    waited += wait;
  }
}
