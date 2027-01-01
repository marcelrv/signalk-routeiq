(function () {
  "use strict";

  // ---- config ----
  const STORAGE_KEY = "sandbox_recent_urls";
  const DEFAULT_URL = "";

  // auto-detect plugin path from URL like /plugins/signalk-routeiq/
  const PLUGIN_PATH = (() => {
    const m = window.location.pathname.match(/^(\/plugins\/[^\/]+)\//);
    return m ? m[1] : "";
  })();

  function isDebug() {
    return document.getElementById("debug-cb").checked;
  }

  function logDebug(type, url, payload, response) {
    if (!isDebug()) return;
    const ts = new Date().toISOString().slice(11, 23);
    console.groupCollapsed(`[${ts}] ${type}`);
    console.log("URL:", url);
    if (payload !== undefined)
      console.log("Payload:", JSON.parse(JSON.stringify(payload)));
    if (response !== undefined) {
      if (response instanceof Response) {
        console.log("Status:", response.status, response.statusText);
        console.log("Headers:", [...response.headers.entries()]);
      } else {
        console.log("Response:", response);
      }
    }
    console.groupEnd();
  }

  function getApiBase() {
    const v = document.getElementById("api-url").value.replace(/\/+$/, "");
    if (v) return v;
    return PLUGIN_PATH || DEFAULT_URL;
  }
  function routeUrl() {
    return getApiBase() + "/signalk/v1/api/router/route";
  }
  function searchUrl() {
    return getApiBase() + "/signalk/v1/api/router/search";
  }
  function gpxUrl() {
    return getApiBase() + "/signalk/v1/api/router/export/gpx";
  }
  function pushUrl() {
    return getApiBase() + "/signalk/v1/api/router/push";
  }
  function tidesStatusUrl() {
    return getApiBase() + "/signalk/v1/api/router/tides/status";
  }
  function departuresUrl() {
    return getApiBase() + "/signalk/v1/api/router/route/departures";
  }

  // ---- recent URLs (localStorage, max 3) ----
  function loadRecentUrls() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY)) || [];
    } catch {
      return [];
    }
  }
  function saveRecentUrl(url) {
    let list = loadRecentUrls().filter((u) => u !== url);
    list.unshift(url);
    if (list.length > 3) list = list.slice(0, 3);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    } catch {}
    return list;
  }

  // ---- defaults from plugin settings ----
  // Average speed and min coast distance are plugin configuration; the inputs
  // always start from the configured values (edits are session-only overrides).
  function loadConfigDefaults() {
    fetch(getApiBase() + "/signalk/v1/api/router/config")
      .then((r) => (r.ok ? r.json() : null))
      .then((c) => {
        if (!c) return;
        if (c.averageSpeedKnots)
          document.getElementById("avg-speed").value = c.averageSpeedKnots;
        if (c.lockWaitMinutes != null)
          document.getElementById("lock-wait").value = c.lockWaitMinutes;
        if (c.bridgeWaitMinutes != null)
          document.getElementById("bridge-wait").value = c.bridgeWaitMinutes;
        // Refresh a route pane that rendered before the config arrived
        if (state.lastGeoJson) renderRoutePane(state.lastGeoJson);
      })
      .catch(() => {});
  }
  loadConfigDefaults();
  // Recompute the itinerary times when the session speed override changes
  document.getElementById("avg-speed").addEventListener("change", function () {
    if (state.lastGeoJson) renderRoutePane(state.lastGeoJson);
  });

  // ---- tide controls ----
  // Shown only when the signalk-tides plugin knows stations near the map.
  let tidesAvailable = false;
  function tideEnabled() {
    return tidesAvailable && document.getElementById("tide-cb").checked;
  }
  function departureIso() {
    const v = document.getElementById("departure-time").value;
    const d = v ? new Date(v) : null;
    return d && !isNaN(d) ? d.toISOString() : undefined;
  }
  function setDepartureInput(date) {
    const p = (n) => String(n).padStart(2, "0");
    document.getElementById("departure-time").value =
      date.getFullYear() +
      "-" +
      p(date.getMonth() + 1) +
      "-" +
      p(date.getDate()) +
      "T" +
      p(date.getHours()) +
      ":" +
      p(date.getMinutes());
  }
  // The field only holds a *chosen* departure once the user has actually chosen
  // one — by editing it, or by picking a row in the departure planner. Until
  // then it tracks "now", and is re-read at every point that acts on it. The
  // guard used to be "is the field empty", which meant the value written when
  // the tide panel first appeared (page load) stayed put: enabling tides an hour
  // later, or scanning departures, silently planned from a departure time an
  // hour in the past.
  let departureEdited = false;
  function syncDepartureToNow() {
    if (!departureEdited) setDepartureInput(new Date());
  }
  // Several places trigger a status check independently (connect-time
  // placeholder, first vessel fix, every reroute) and their fetches can
  // resolve out of order. lastTideCheckLatLng/tideCheckSeq are updated here,
  // in the one place all of them funnel through, so (a) a stale response
  // can never clobber a newer one, and (b) the distance throttle below
  // always compares against the location that's actually on screen.
  let lastTideCheckLatLng = null;
  let tideCheckSeq = 0;
  function checkTidesStatus(lat, lon) {
    lastTideCheckLatLng = { lat, lon };
    const seq = ++tideCheckSeq;
    fetch(
      tidesStatusUrl() +
        "?latitude=" +
        lat.toFixed(3) +
        "&longitude=" +
        lon.toFixed(3),
    )
      .then((r) => (r.ok ? r.json() : null))
      .then((st) => {
        if (seq !== tideCheckSeq) return; // superseded by a newer check
        tidesAvailable = !!(st && st.available);
        document.getElementById("tide-controls").style.display = tidesAvailable
          ? ""
          : "none";
        if (!tidesAvailable) return;
        const saved = localStorage.getItem("routeiq-use-tides");
        const cb = document.getElementById("tide-cb");
        cb.checked = saved !== null ? saved === "1" : !!st.considerTidesDefault;
        document.getElementById("tide-depart-row").style.display = cb.checked
          ? ""
          : "none";
        syncDepartureToNow();
      })
      .catch(() => {});
  }

  // The planned route doesn't necessarily pass anywhere near the boat — the
  // tide/departure-planner panel should reflect whatever area is currently
  // being routed, not just the vessel's position. MarineRouter.route() calls
  // this with the route's midpoint on every (re)route; the distance guard
  // just avoids re-querying on trivial edits (a dragged waypoint a few meters,
  // a via point added without moving start/end) that land on the same area.
  function maybeCheckTidesForRoute(lat, lon) {
    if (lastTideCheckLatLng) {
      const dLat = (lat - lastTideCheckLatLng.lat) * 60;
      const dLon =
        (lon - lastTideCheckLatLng.lon) * 60 * Math.cos((lat * Math.PI) / 180);
      if (Math.sqrt(dLat * dLat + dLon * dLon) < 5) return; // < 5 nm moved
    }
    checkTidesStatus(lat, lon);
  }
  document.getElementById("tide-cb").addEventListener("change", function () {
    try {
      localStorage.setItem("routeiq-use-tides", this.checked ? "1" : "0");
    } catch {}
    document.getElementById("tide-depart-row").style.display = this.checked
      ? ""
      : "none";
    syncDepartureToNow();
    if (state.startLatLng && state.destLatLng) routingControl.route();
  });
  document
    .getElementById("departure-time")
    .addEventListener("change", function () {
      // Only a real edit counts — setDepartureInput() does not fire this.
      departureEdited = true;
      if (tideEnabled() && state.startLatLng && state.destLatLng)
        routingControl.route();
    });

  // ---- departure planner (24h scan, color-coded) ----
  function fmtDurHM(sec) {
    const m = Math.round(sec / 60);
    return Math.floor(m / 60) + ":" + String(m % 60).padStart(2, "0");
  }
  // A scan is one full route calculation per hour of the window, so it can run
  // for minutes on a long route. The server streams each step as it finishes
  // (NDJSON, one object per line) and the list is drawn from whatever has
  // arrived — so the window is useful immediately instead of after the last
  // step. Steps arrive coarse-to-fine, not in clock order, which is why every
  // result carries its index and the rows are laid out from the `meta` line
  // before any of them have a time in them.
  // Deadline for a route request that is waiting on a region being read into
  // the graph, rather than the ordinary 30s. A full-country region took ~76s
  // to load before the pipeline started tiling them, so the ordinary deadline
  // would abort a request the server was still working on — the one case where
  // giving up is certainly wrong.
  const LOAD_TIMEOUT_MS = 180000;

  const DEP_SCAN_HOURS = 24;
  const DEP_STEP_MINUTES = 60;
  const DEP_STEPS = (DEP_SCAN_HOURS * 60) / DEP_STEP_MINUTES + 1; // ends included
  let depWindowStart = null; // Date — first departure of the window on screen
  let depAbort = null; // AbortController of the scan in flight, if any
  let depSteps = []; // one slot per step: { departureTime, result }
  let depWarnings = [];
  // Paging by 12 h moves a 24 h window half its own width, so half of the new
  // window has already been calculated — same route, same constraints, the same
  // departure times to the millisecond. Keeping those means a page costs the
  // 12 hours that are actually new instead of re-running the whole 24.
  // Keyed by departure time; dropped whenever anything that would change a
  // result changes, which is what depSignature covers.
  let depCache = new Map();
  let depCacheKey = null;

  function depEl(id) {
    return document.getElementById(id);
  }

  function openDeparturePlanner() {
    if (!state.startLatLng || !state.destLatLng) {
      showToast("Set start and destination first", "error");
      return;
    }
    // Scan forward from now unless a departure was actually chosen.
    syncDepartureToNow();
    depEl("departure-modal").style.display = "";
    depWindowStart = new Date(departureIso() || Date.now());
    runDepartureScan();
  }

  // Page the window without leaving the planner. The scan in flight is dropped;
  // aborting the request is what tells the server to stop calculating too.
  function shiftDepartureWindow(hours) {
    if (!depWindowStart) return;
    depWindowStart = new Date(depWindowStart.getTime() + hours * 3600000);
    runDepartureScan();
  }

  function cancelDepartureScan() {
    if (depAbort) depAbort.abort();
  }

  function setDepScanning(on, note) {
    depEl("dep-cancel").style.display = on ? "" : "none";
    const done = depSteps.filter((s) => s.result).length;
    depEl("dep-progress").innerHTML = on
      ? '<div style="width:11px;height:11px;border:2px solid rgba(59,143,212,0.3);border-top-color:#3b8fd4;border-radius:50%;animation:dm-spin 0.8s linear infinite"></div>' +
        escapeHtml(done + " / " + (depSteps.length || "…"))
      : note
        ? escapeHtml(note)
        : depSteps.length
          ? escapeHtml(done + " / " + depSteps.length)
          : "";
  }

  // The rows of the planner are 24 h clock times, built by hand from
  // getHours(). Anything else in the same dialog has to match: left to the
  // locale's own preference, en-US renders "08:50 PM" directly above a column
  // reading "20:50". hourCycle says what is wanted rather than relying on
  // hour12:false, which is allowed to produce a 24:00 for midnight.
  const DEP_STAMP = {
    weekday: "short",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  };
  function fmtDepStamp(dt) {
    return dt.toLocaleString([], DEP_STAMP);
  }

  // Travel time answers "how long", arrival answers "when do I get in" — which
  // one matters depends on whether you are working around a lock closing or a
  // tide gate at the far end, so the column switches rather than picking one.
  let depShowArrival = false;
  try {
    depShowArrival = localStorage.getItem("routeiq-dep-arrival") === "1";
  } catch {}

  /** Arrival as HH:MM, with a day marker when it is not the departure's day. */
  function depArrival(step) {
    const r = step.result;
    if (!r) return "";
    // Prefer the server's arrival, fall back to departure + duration, and show
    // nothing at all rather than something wrong. The fallback is guarded
    // rather than defaulted: `(totalSeconds || 0)` would turn a NaN duration
    // into zero and render the departure time as the arrival — which reads as a
    // real answer. NaN gets that far because `typeof NaN === 'number'` passes
    // the caller's own check.
    const departed = Date.parse(step.departureTime);
    let sec = (Date.parse(r.arrivalTime) - departed) / 1000;
    if (!Number.isFinite(sec)) sec = r.totalSeconds;
    if (!Number.isFinite(departed) || !Number.isFinite(sec)) return "";
    return clockTime(departed, sec).text;
  }

  // ---- times at bridges and locks ----
  /**
   * The departure of a dated plan, from the result itself: never the departure
   * field, which can be edited without recalculating.
   * @param {object} result The route result.
   * @returns {number|null} Milliseconds, or null for an undated plan.
   */
  function planDeparture(result) {
    const ms = Date.parse(result.departureTime);
    return Number.isFinite(ms) ? ms : null;
  }

  /**
   * The local clock time some seconds after departure, to the nearest minute.
   * A later day gets "+N": a bare clock time would read as before departure.
   * @param {number} departureMs Departure.
   * @param {number} sec Seconds after departure.
   * @returns {{ms: number, days: number, text: string}} The rounded instant,
   *   calendar days after the departure day, and "HH:MM" or "HH:MM+N".
   */
  function clockTime(departureMs, sec) {
    const ms =
      Math.round((departureMs + Math.round(sec) * 1000) / 60000) * 60000;
    const a = new Date(ms);
    const d = new Date(departureMs);
    // Counted on the calendar dates, so a 23 or 25 hour day is still one day.
    const days = Math.round(
      (Date.UTC(a.getFullYear(), a.getMonth(), a.getDate()) -
        Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())) /
        86400000,
    );
    const hhmm =
      String(a.getHours()).padStart(2, "0") +
      ":" +
      String(a.getMinutes()).padStart(2, "0");
    return { ms: ms, days: days, text: days > 0 ? hhmm + "+" + days : hhmm };
  }

  /**
   * One time at a crossing: a clock time on a dated plan, else the time after
   * departure.
   * @param {number|null} departureMs Departure, null for an undated plan.
   * @param {number} sec Seconds after departure.
   * @returns {{at: number, text: string, title: string}} `at` is the shown
   *   (rounded) time in seconds, `title` what the text leaves unsaid.
   */
  function crossingTime(departureMs, sec) {
    if (departureMs === null) {
      const at = Math.round(sec / 60) * 60;
      return {
        at: at,
        text: "+" + (formatTime(at / 3600) || "0m"),
        title: "time after departure",
      };
    }
    const c = clockTime(departureMs, sec);
    return {
      at: c.ms / 1000,
      text: c.text,
      title:
        c.days > 1
          ? c.days + " days after departure"
          : c.days === 1
            ? "the day after departure"
            : "",
    };
  }

  /**
   * The entries of a crossing group whose times the row shows: each one the
   * server charged a wait to, else the one the row is named after. Usually one;
   * the bridges over both heads of a long lock can each have a wait of their own.
   * @param {object[]} entries Crossings of one group.
   * @param {object} main The named entry.
   * @returns {object[]} The entries, in route order.
   */
  function groupTimeEntries(entries, main) {
    const waiting = entries.filter((e) => e.waitSeconds > 0);
    if (waiting.length > 0) return waiting;
    return [entries.find((e) => e.sharesWaitWith) || main];
  }

  /**
   * "arr · ⏳ · dep", or "pass" without a wait. "pass · ⏳ shared with X"
   * when the wait is counted at a crossing close by. The wait is the difference of
   * the two shown times, so a row always adds up.
   * @param {number|null} departureMs Departure, null for an undated plan.
   * @param {object} entry A crossing with arriveSeconds and departSeconds.
   * @returns {Array<{text: string, title: string}>|null} The parts, or null
   *   when the result carries no times (an older server).
   */
  function crossingTimeParts(departureMs, entry) {
    if (
      !Number.isFinite(entry.arriveSeconds) ||
      !Number.isFinite(entry.departSeconds)
    )
      return null;
    const arr = crossingTime(departureMs, entry.arriveSeconds);
    const dep = crossingTime(departureMs, entry.departSeconds);
    const wait = dep.at - arr.at;
    if (wait <= 0) {
      const parts = [{ text: "pass " + arr.text, title: arr.title }];
      if (entry.sharesWaitWith) {
        // Without the span info the server puts behind the name.
        const owner = entry.sharesWaitWith.replace(
          /\s*\((?:opening|fixed)[^()]*\)$/,
          "",
        );
        parts.push({
          text: "\u23f3 shared with " + owner,
          title: "One wait is counted for bridges and locks close together",
        });
      }
      return parts;
    }
    return [
      { text: "arr " + arr.text, title: arr.title },
      { text: "\u23f3 " + formatTime(wait / 3600), title: "" },
      { text: "dep " + dep.text, title: dep.title },
    ];
  }

  /**
   * The parts as HTML, each part unbreakable.
   * @param {Array<{text: string, title: string}>} parts From crossingTimeParts.
   * @returns {string} HTML.
   */
  function crossingTimesHtml(parts) {
    return parts
      .map(
        (p) =>
          '<span class="crossing-time"' +
          (p.title ? ' title="' + p.title + '"' : "") +
          ">" +
          escapeHtml(p.text) +
          "</span>",
      )
      .join(" \u00b7 ");
  }

  /**
   * The note under the summary of a route that shows times at crossings.
   * @param {number|null} departureMs Departure, null for an undated plan.
   * @returns {string} The note.
   */
  function crossingTimesNote(departureMs) {
    return (
      (departureMs === null ? "+ is time after departure. " : "") +
      "Times at bridges and locks are estimates. Opening hours are not taken into account."
    );
  }

  function updateDepModeLabel() {
    depEl("dep-mode-label").textContent = depShowArrival ? "Arrive" : "Travel";
    depEl("dep-mode").title = depShowArrival
      ? "Show travel time instead of arrival time"
      : "Show arrival time instead of travel time";
  }

  function updateDepWindowLabel() {
    if (!depWindowStart) {
      depEl("dep-window").textContent = "";
      return;
    }
    const end = new Date(depWindowStart.getTime() + DEP_SCAN_HOURS * 3600000);
    depEl("dep-window").textContent =
      fmtDepStamp(depWindowStart) + "  →  " + fmtDepStamp(end);
  }

  // Shown above the list, never in place of it. A scan that fails partway has
  // still produced real departures, and the whole point of streaming them is
  // that they stay usable — replacing the list with the message would throw
  // away exactly what was worth keeping.
  let depError = "";
  function showDepError(message) {
    depError = message;
    renderDepartureList();
  }

  // Everything a departure's travel time depends on, except when it leaves.
  function departureScanConstraints() {
    const toPos = (ll) => ({ latitude: ll.lat, longitude: ll.lng });
    return {
      start: toPos(state.startLatLng),
      end: toPos(state.destLatLng),
      via: (state.viaPoints || []).map((ll, i) => ({
        latitude: ll.lat,
        longitude: ll.lng,
        mode: state.viaModes[i] || "auto",
      })),
      endMode: state.destMode || "auto",
      ...vesselOverrides(),
      ...waitOverrides(),
    };
  }
  function depSignature() {
    return JSON.stringify(departureScanConstraints());
  }

  // The times this window covers, computed here rather than taken from the
  // server's `meta`: a request that only covers the part of the window still
  // missing describes only that part, and the slots have to line up with the
  // whole window regardless. Both sides derive from the same millisecond
  // arithmetic on the same base, so the strings match exactly.
  function departureWindowTimes() {
    const t0 = depWindowStart.getTime();
    return Array.from({ length: DEP_STEPS }, (_, i) =>
      new Date(t0 + i * DEP_STEP_MINUTES * 60000).toISOString(),
    );
  }

  // Kept in step with the copy in plotterext/panel.js. Not shared: this is an
  // inline script in a page the plugin serves, the panel is an ES module
  // Freeboard loads, and there is no bundler between them.
  async function readNdjson(resp, onEvent) {
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) onEvent(JSON.parse(line));
      }
    }
    const tail = buffer.trim();
    if (tail) onEvent(JSON.parse(tail));
  }

  async function runDepartureScan() {
    if (depAbort) depAbort.abort(); // supersede whatever is running
    const ctrl = new AbortController();
    depAbort = ctrl;
    depWarnings = [];
    depError = "";

    // Anything that changes a travel time invalidates every kept result.
    const signature = depSignature();
    if (signature !== depCacheKey) {
      depCache.clear();
      depCacheKey = signature;
    }

    // Lay the window out first and fill in what is already known, so a page
    // lands with half of it already drawn.
    const times = departureWindowTimes();
    depSteps = times.map((t) => ({
      departureTime: t,
      result: depCache.get(t) || null,
    }));
    const slotByTime = new Map(times.map((t, i) => [t, i]));
    updateDepWindowLabel();
    renderDepartureList();
    setDepScanning(true);

    // The gap is contiguous — a window only ever moves as a block — so one
    // request covers it. scanHours counts intervals, not steps.
    const missing = depSteps
      .map((s, i) => (s.result ? -1 : i))
      .filter((i) => i >= 0);
    if (!missing.length) {
      depAbort = null;
      setDepScanning(false);
      return;
    }
    const from = missing[0];
    const span = missing[missing.length - 1] - from;
    const payload = {
      ...departureScanConstraints(),
      departureTime: times[from],
      scanHours: Math.max(1, (span * DEP_STEP_MINUTES) / 60),
      stepMinutes: DEP_STEP_MINUTES,
    };
    logDebug(
      "DEPARTURES",
      departuresUrl(),
      payload,
      `${missing.length}/${DEP_STEPS} steps to calculate, ${DEP_STEPS - missing.length} reused`,
    );

    try {
      const resp = await fetch(departuresUrl(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/x-ndjson",
        },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      if (!resp.ok) {
        const b = await resp.json().catch(() => null);
        throw new Error(b && b.error ? b.error : "Error " + resp.status);
      }
      // A server that answered with the single JSON document instead — an older
      // plugin behind the same webapp — still renders, just all at once.
      const streamed =
        (resp.headers.get("content-type") || "").indexOf("x-ndjson") >= 0;
      if (!streamed || !resp.body) {
        const data = await resp.json();
        depWarnings = data.warnings || [];
        for (const d of data.departures || []) onDepartureResult(d, slotByTime);
        renderDepartureList();
      } else {
        await readNdjson(resp, (ev) => onDepartureEvent(ev, slotByTime));
      }
    } catch (err) {
      // An abort is either the Cancel button or a window shift; both keep
      // whatever arrived, and neither is an error worth showing.
      if (err.name !== "AbortError") showDepError(err.message);
    } finally {
      if (depAbort === ctrl) {
        depAbort = null;
        setDepScanning(false, ctrl.signal.aborted ? "stopped" : undefined);
      }
    }
  }

  // Placed by departure time rather than by the index in the response: that
  // index is relative to whatever slice was requested, which is not the window.
  function onDepartureResult(d, slotByTime) {
    const slot = slotByTime.get(d.departureTime);
    if (slot === undefined) return;
    depSteps[slot].result = d;
    depCache.set(d.departureTime, d);
  }

  function onDepartureEvent(ev, slotByTime) {
    if (ev.type === "meta") {
      depWarnings = ev.warnings || [];
    } else if (ev.type === "departure") {
      onDepartureResult(ev, slotByTime);
    } else if (ev.type === "error") {
      showDepError(ev.error);
      return;
    }
    renderDepartureList();
    setDepScanning(!!depAbort);
  }

  function renderDepartureList() {
    const listEl = depEl("dep-list");
    // Every departure in the scan was planned against the same constraints, so
    // a dropped vessel dimension applies to the whole list — show it above.
    const warnHtml =
      (depError
        ? '<div style="color:#f2938c;font-size:12px;padding:6px 0">' +
          escapeHtml(depError) +
          "</div>"
        : "") +
      (depWarnings || [])
        .map(
          (w) =>
            '<div style="color:#e8b44a;font-size:11px;padding:4px 0">' +
            escapeHtml(w.message) +
            "</div>",
        )
        .join("");
    if (!depSteps.length) {
      listEl.innerHTML = warnHtml;
      return;
    }
    // The ramp is normalised over what has been computed so far, so colours and
    // the ★ shift as the window fills in. That is the point — the best-so-far is
    // visible from the first few results rather than only at the end.
    const ok = depSteps.filter(
      (s) => s.result && typeof s.result.totalSeconds === "number",
    );
    const minS = ok.length
      ? Math.min(...ok.map((s) => s.result.totalSeconds))
      : 0;
    const maxS = ok.length
      ? Math.max(...ok.map((s) => s.result.totalSeconds))
      : 0;
    if (!ok.length && !depAbort) {
      listEl.innerHTML =
        warnHtml +
        '<div style="color:#9bb8da;font-size:12px;padding:6px 0">No departures could be evaluated.</div>';
      return;
    }
    listEl.innerHTML = warnHtml;
    for (const step of depSteps) {
      const dep = new Date(step.departureTime);
      const hhmm =
        String(dep.getHours()).padStart(2, "0") +
        ":" +
        String(dep.getMinutes()).padStart(2, "0");
      const row = document.createElement("div");

      if (!step.result) {
        row.dataset.state = "pending";
        row.style.cssText =
          "display:flex;align-items:center;gap:8px;padding:3px 4px;font-size:12px;color:#3f5a78";
        row.innerHTML =
          '<span style="width:56px;font-family:monospace">' +
          hhmm +
          "</span>" +
          '<span style="flex:1;height:10px;border-radius:5px;background:rgba(79,148,212,0.08);border:1px solid rgba(79,148,212,0.12)"></span>' +
          '<span style="width:60px;text-align:right;font-family:monospace">·&nbsp;·</span>' +
          '<span style="width:62px;text-align:right;font-family:monospace">·&nbsp;·</span>' +
          '<span style="width:14px"></span>';
        listEl.appendChild(row);
        continue;
      }
      if (typeof step.result.totalSeconds !== "number") {
        row.dataset.state = "noroute";
        row.style.cssText =
          "display:flex;gap:8px;padding:3px 4px;font-size:11px;color:#5f7a9a";
        row.textContent = hhmm + "  — no route";
        listEl.appendChild(row);
        continue;
      }
      // Green (fastest) → red (slowest), same ramp as the plotter panel.
      const secs = step.result.totalSeconds;
      const norm = maxS > minS ? (secs - minS) / (maxS - minS) : 0;
      const color = "hsl(" + Math.round(120 * (1 - norm)) + ",65%,42%)";
      const best = secs === minS;
      // Read by scripts/screenshots.mjs to catch the scan mid-flight; the
      // alternative was matching the placeholder glyph, which would quietly
      // report every row as filled the day that markup changes.
      row.dataset.state = "scored";
      row.style.cssText =
        "display:flex;align-items:center;gap:8px;padding:3px 4px;border-radius:5px;cursor:pointer;font-size:12px;color:#dce8f5";
      row.onmouseenter = () => {
        row.style.background = "rgba(59,143,212,0.15)";
      };
      row.onmouseleave = () => {
        row.style.background = "";
      };
      const barW = Math.round(30 + 55 * norm);
      // Distance is per departure, not per route: a tide-aware scan can pick a
      // different path at different times, and without this column a row that
      // is slower because it is 8 nm longer looks identical to one that is
      // slower because the tide is against it.
      const dist = fmtDist(step.result.totalDistance);
      const arrive = depArrival(step);
      row.innerHTML =
        '<span style="width:56px;color:#9bb8da;font-family:monospace">' +
        hhmm +
        "</span>" +
        '<span style="flex:1;height:10px;border-radius:5px;background:linear-gradient(90deg,' +
        color +
        "," +
        color +
        ") no-repeat;background-size:" +
        barW +
        '% 100%;border:1px solid rgba(79,148,212,0.15)"></span>' +
        '<span style="width:60px;text-align:right;font-family:monospace;color:#9bb8da">' +
        escapeHtml(dist) +
        "</span>" +
        '<span style="width:62px;text-align:right;font-family:monospace;color:' +
        color +
        '">' +
        (depShowArrival ? escapeHtml(arrive || "—") : fmtDurHM(secs)) +
        "</span>" +
        '<span style="width:14px;text-align:center;color:#f5d90a">' +
        (best ? "★" : "") +
        "</span>";
      row.title =
        "Depart " +
        fmtDepStamp(dep) +
        " — travel time " +
        fmtDurHM(secs) +
        (arrive ? ", arriving " + arrive : "") +
        (dist ? ", " + dist : "") +
        ". Click to use this departure.";
      row.addEventListener("click", () => {
        // Picking a row is a deliberate choice, so it stops tracking "now".
        setDepartureInput(dep);
        departureEdited = true;
        const cb = document.getElementById("tide-cb");
        if (!cb.checked) {
          cb.checked = true;
          try {
            localStorage.setItem("routeiq-use-tides", "1");
          } catch {}
        }
        document.getElementById("tide-depart-row").style.display = "";
        closeDeparturePlanner();
        routingControl.route();
      });
      listEl.appendChild(row);
    }
  }

  // Leaving the planner stops the scan; the server drops it when the request
  // closes, so an abandoned window costs nothing to finish.
  function closeDeparturePlanner() {
    cancelDepartureScan();
    depEl("departure-modal").style.display = "none";
  }

  depEl("best-departure-btn").addEventListener("click", openDeparturePlanner);
  depEl("dep-prev").addEventListener("click", () => shiftDepartureWindow(-12));
  depEl("dep-next").addEventListener("click", () => shiftDepartureWindow(12));
  depEl("dep-cancel").addEventListener("click", cancelDepartureScan);
  depEl("dep-mode").addEventListener("click", () => {
    depShowArrival = !depShowArrival;
    try {
      localStorage.setItem("routeiq-dep-arrival", depShowArrival ? "1" : "0");
    } catch {}
    updateDepModeLabel();
    renderDepartureList(); // redraw in place; no rescan, the data is the same
  });
  updateDepModeLabel();
  depEl("dep-close").addEventListener("click", closeDeparturePlanner);
  depEl("dep-backdrop").addEventListener("click", closeDeparturePlanner);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && depEl("departure-modal").style.display !== "none")
      closeDeparturePlanner();
  });

  // ---- state ----
  const unitsConfig = {
    distance: {},
    depth: {},
    length: {},
    speed: {},
    temperature: {},
  };

  function evalFormula(formula, value) {
    if (!formula) return value;
    // Unit formulas from SK are always "value", or "value OP number" (e.g. "value * 1.94384").
    // Reject anything that doesn't match that shape before evaluating, so a compromised
    // API response can't run arbitrary JS via the Function constructor.
    if (!/^value(\s*[+\-*/]\s*[\d.e+\-]+)?\s*$/.test(formula.trim()))
      return value;
    try {
      // Pass value as a parameter — never interpolate it into the formula string.
      return new Function("value", '"use strict"; return (' + formula + ");")(
        value,
      );
    } catch {
      return value;
    }
  }

  function fetchUnits() {
    fetch(getApiBase() + "/signalk/v1/unitpreferences/active")
      .then((r) => (r.ok ? r.json() : null))
      .then((config) => {
        if (config && config.categories) {
          const cats = config.categories;
          if (cats.distance) unitsConfig.distance = cats.distance;
          if (cats.depth) unitsConfig.depth = cats.depth;
          if (cats.length) unitsConfig.length = cats.length;
          if (cats.speed) unitsConfig.speed = cats.speed;
          if (cats.temperature) unitsConfig.temperature = cats.temperature;
        }
      })
      .catch(() => {});
  }

  const state = {
    startLatLng: null,
    destLatLng: null,
    waypointNext: "start", // 'start' | 'dest'
    routing: false,
    latestRoute: null, // stored from LRM 'routesfound' event
    startMarker: null,
    destMarker: null,
    viaMarkers: [],
    routeLayers: null,
    lastGeoJson: null,
    viaPoints: [],
    viaModes: [], // parallel to viaPoints: 'auto' | 'manual' (mode of the leg ARRIVING at the via)
    destMode: "auto", // mode of the final leg into the destination
    manualMode: false, // toolbar toggle: new points connect with straight lines
    routeSegments: [], // { polyline, startIdx, endIdx, isWarning, originalStyle }
    selectedRange: null, // { fromIdx, toIdx } of the pane section picked by clicking the route line, plus `ranges` to emphasise when a warning was picked
    warnLocations: [], // per rendered warning link (data-warn): its server `at` locations
    junctionMarkers: null, // L.layerGroup for hover junction markers
    startPoiName: "", // POI name when start was set via search
    destPoiName: "", // POI name when destination was set via search
    // Nearest POI looked up for each end ({lat, lng, name}), kept apart from
    // the picked names above: only used while that end is still there, and
    // only when the route result gives no name for it (see endName).
    nearPoi: { start: null, dest: null },
    routeName: "", // computed route name for display/export
    // Graph editor state
    editMode: false,
    selectedItem: null, // { type: 'node'|'edge', data: ... }
    selectedLayer: null, // Leaflet layer for highlight
    editAddMode: null, // 'node' | 'edge' | null
    editAddSource: null, // source node id when adding edge
    deleteConfirmPending: false,
    deleteConfirmTimer: null,
  };

  const map = L.map("map", {
    center: [45.5, -1.0],
    zoom: 10,
    maxZoom: 18,
    zoomControl: true,
  });

  L.control.scale({ position: "bottomleft", imperial: false }).addTo(map);

  // ==================== chart sources ====================
  // Base map / nautical chart selection backed by the Signal K
  // `resources/charts` API, so the planner can draw the same charts the
  // server provides to chartplotters. The chart-entry normalisation
  // (v1 `tilemapUrl`/`chartLayers` vs v2 `url`/`layers`), the built-in
  // OSM/OpenSeaMap sources and the simplified S-52 day-palette styling below
  // are adapted from Freeboard-SK (https://github.com/SignalK/freeboard-sk,
  // Apache-2.0), which in turn derives its S-52 conditional-symbology rules
  // from OpenCPN's s52plib. This is deliberately a *simplified* rendering
  // (no symbol sprites, no soundings text) — enough to plan a route over,
  // not a navigation display.
  const CHART_STORE_KEY = "routeiq-charts";

  // Every chart layer (base maps, server charts, seamark overlay) shares this
  // one pane so the user-defined stacking order (chartOrder, below) is the
  // sole authority on what's on top — Leaflet panes outrank in-pane zIndex,
  // so splitting layers across panes would defeat per-layer reordering.
  map.createPane("charts").style.zIndex = 210; // above Leaflet's own tilePane (200)

  // S-52 DAY_BRIGHT palette (subset) from Freeboard-SK's chartsymbols.xml
  const S52 = {
    CHBLK: "rgb(7,7,7)",
    CHGRD: "rgb(125,137,140)",
    CHYLW: "rgb(244,218,72)",
    CHMGD: "rgb(197,69,195)",
    CHMGF: "rgb(211,166,233)",
    CHBRN: "rgb(177,145,57)",
    LANDA: "rgb(201,185,122)",
    CSTLN: "rgb(82,90,92)",
    DEPCN: "rgb(125,137,140)",
    DEPDW: "rgb(212,234,238)",
    DEPMD: "rgb(186,213,225)",
    DEPMS: "rgb(152,197,242)",
    DEPVS: "rgb(115,182,239)",
    DEPIT: "rgb(131,178,149)",
  };
  // Depth bands (m), matching Freeboard-SK defaults
  const DEPTH_BANDS = { shallow: 2, safety: 3, deep: 6 };

  // Seabed colour by depth range — port of OpenCPN GetSeabed01 (via Freeboard-SK)
  function depareFill(p) {
    let d1 = parseFloat(p.DRVAL1);
    if (isNaN(d1)) d1 = -1;
    let d2 = parseFloat(p.DRVAL2);
    if (isNaN(d2)) d2 = d1 + 0.01;
    let c = S52.DEPIT;
    if (d1 >= 0 && d2 > 0) c = S52.DEPVS;
    if (d1 >= DEPTH_BANDS.shallow && d2 > DEPTH_BANDS.shallow) c = S52.DEPMS;
    if (d1 >= DEPTH_BANDS.safety && d2 > DEPTH_BANDS.safety) c = S52.DEPMD;
    if (d1 >= DEPTH_BANDS.deep && d2 > DEPTH_BANDS.deep) c = S52.DEPDW;
    return c;
  }

  // S-57 COLOUR attribute codes → display colours (buoys/beacons)
  const S57_COLOUR = {
    1: "#ffffff",
    2: "#070707",
    3: "#d5382d",
    4: "#289b38",
    5: "#2a5dd8",
    6: "#f4da48",
    7: "#808285",
    8: "#b19139",
    9: "#e0a445",
    10: "#7d4fbe",
    11: "#e88a2d",
    12: "#c545c3",
    13: "#eda9c0",
  };
  function buoyFill(p) {
    const first = String(p.COLOUR || "").split(",")[0];
    return S57_COLOUR[parseInt(first, 10)] || S52.CHYLW;
  }

  function areaStyle(color, extra) {
    return Object.assign(
      { fill: true, fillColor: color, fillOpacity: 1, stroke: false },
      extra,
    );
  }
  function lineStyle(color, weight, dash) {
    return {
      fill: false,
      stroke: true,
      color: color,
      weight: weight,
      dashArray: dash || null,
    };
  }
  function pointStyle(fillColor, radius) {
    return {
      radius: radius || 4,
      fill: true,
      fillColor: fillColor,
      fillOpacity: 1,
      stroke: true,
      color: S52.CHBLK,
      weight: 1,
    };
  }

  // Approximate IALA symbol shapes for buoys/beacons — a plain colour-coded
  // circle (the old pointStyle) reads as clutter next to Freeboard-SK's real
  // triangle/square/diamond marks, so pick a shape from the object class and
  // (for lateral marks, where colour alone doesn't say which side) CATLAM.
  function s57NavaidShape(layerKey, p) {
    if (layerKey === "BOYCAR" || layerKey === "BCNCAR") return "diamond";
    if (layerKey === "BOYSPP" || layerKey === "BCNSPP") return "diamond";
    if (layerKey === "BOYSAW" || layerKey === "BCNSAW") return "circle";
    if (layerKey === "BOYISD" || layerKey === "BCNISD") return "circle";
    if (layerKey === "BOYINB") return "circle";
    const catlam = Number(p.CATLAM);
    if (catlam === 2) return "triangle"; // starboard hand (conical/nun)
    if (catlam === 1) return "square"; // port hand (can)
    return "circle";
  }

  // L.Canvas.Tile's PointSymbolizer draws a style's `icon` (an L.Icon) via
  // drawImage instead of a plain CircleMarker circle, and caches the drawn
  // image by iconUrl — so a small in-memory data-URI SVG cache here is all
  // that's needed to get real symbol shapes onto the chart.
  const S57_NAVAID_ICON_CACHE = {};
  function s57NavaidIcon(shape, color) {
    const key = shape + ":" + color;
    let icon = S57_NAVAID_ICON_CACHE[key];
    if (icon) return icon;
    let inner;
    switch (shape) {
      case "triangle":
        inner = '<polygon points="8,1 15,15 1,15"/>';
        break;
      case "square":
        inner = '<rect x="2" y="2" width="12" height="12"/>';
        break;
      case "diamond":
        inner = '<polygon points="8,1 15,8 8,15 1,8"/>';
        break;
      default:
        inner = '<circle cx="8" cy="8" r="6"/>';
    }
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">' +
      '<g fill="' +
      color +
      '" stroke="' +
      S52.CHBLK +
      '" stroke-width="1">' +
      inner +
      "</g></svg>";
    icon = L.icon({
      iconUrl: "data:image/svg+xml;base64," + btoa(svg),
      iconSize: [16, 16],
      iconAnchor: [8, 8],
    });
    S57_NAVAID_ICON_CACHE[key] = icon;
    return icon;
  }

  // Style for one S-57 vector-tile layer (uppercase = coastal ENC,
  // lowercase = inland ENC — same object classes, so match case-insensitively).
  // Returns a (properties, zoom) => style function, or null to hide the layer.
  function s57LayerStyle(name) {
    switch (name.toUpperCase()) {
      case "DEPARE":
      case "DRGARE":
        return function (p) {
          return areaStyle(depareFill(p));
        };
      case "LNDARE":
        return function () {
          return areaStyle(S52.LANDA, {
            stroke: true,
            color: S52.CSTLN,
            weight: 1,
          });
        };
      case "BUAARE":
        return function () {
          return areaStyle(S52.CHBRN, { fillOpacity: 0.5 });
        };
      case "LAKARE":
      case "RIVERS":
      case "CANALS":
      case "LOKBSN":
      case "HRBBSN":
      case "TRNBSN":
      case "LKBSPT":
        return function () {
          return areaStyle(S52.DEPVS, {
            stroke: true,
            color: S52.CSTLN,
            weight: 1,
          });
        };
      case "PONTON":
      case "HULKES":
      case "FLODOC":
      case "DRYDOC":
        return function () {
          return areaStyle(S52.CHBRN, {
            stroke: true,
            color: S52.CSTLN,
            weight: 1,
          });
        };
      case "COALNE":
      case "SLCONS":
      case "GATCON":
      case "DAMCON":
      case "DYKCON":
      case "MORFAC":
      case "TERMNL":
      case "BERTHS":
        return function () {
          return lineStyle(S52.CSTLN, 1.2);
        };
      case "BRIDGE":
        return function () {
          return lineStyle(S52.CHGRD, 3);
        };
      case "DEPCNT":
        return function (p, z) {
          return z >= 11 ? lineStyle(S52.DEPCN, 0.8) : [];
        };
      case "FAIRWY":
        return function (p, z) {
          return z >= 10 ? lineStyle(S52.CHGRD, 1, "4,4") : [];
        };
      case "WTWAXS":
        return function (p, z) {
          return z >= 10 ? lineStyle(S52.CHGRD, 1, "6,4") : [];
        };
      case "FERYRT":
        return function (p, z) {
          return z >= 12 ? lineStyle(S52.CHMGF, 1, "4,4") : [];
        };
      case "RECTRC":
      case "NAVLNE":
        return function (p, z) {
          return z >= 12 ? lineStyle(S52.CHBLK, 0.8, "6,4") : [];
        };
      case "RESARE":
      case "CTNARE":
      case "ACHARE":
      case "ACHBRT":
      case "MIPARE":
      case "DMPGRD":
      case "TSEZNE":
      case "COMARE":
        return function (p, z) {
          return z >= 11 ? lineStyle(S52.CHMGD, 1.2, "3,4") : [];
        };
      case "CBLSUB":
      case "CBLARE":
      case "CBLOHD":
      case "PIPSOL":
      case "PIPARE":
      case "CONVYR":
        return function (p, z) {
          return z >= 13 ? lineStyle(S52.CHMGF, 1, "2,4") : [];
        };
      case "BOYLAT":
      case "BOYCAR":
      case "BOYSAW":
      case "BOYSPP":
      case "BOYISD":
      case "BOYINB":
      case "BCNLAT":
      case "BCNCAR":
      case "BCNSAW":
      case "BCNSPP":
      case "BCNISD": {
        const layerKey = name.toUpperCase();
        return function (p, z) {
          if (z < 11) return [];
          const shape = s57NavaidShape(layerKey, p);
          return { icon: s57NavaidIcon(shape, buoyFill(p)) };
        };
      }
      case "LIGHTS":
        return function (p, z) {
          return z >= 12 ? pointStyle(S52.CHYLW, 3) : [];
        };
      case "WRECKS":
      case "OBSTRN":
      case "UWTROC":
        return function (p, z) {
          return z >= 11
            ? {
                radius: 4,
                fill: true,
                fillColor: S52.CHMGF,
                fillOpacity: 0.5,
                stroke: true,
                color: S52.CHBLK,
                weight: 1,
                dashArray: "2,2",
              }
            : [];
        };
      default:
        return null; // metadata layers, soundings, symbols we can't draw — OBJNAM
      // text for BUAARE/SEAARE is instead handled by the label layer below.
    }
  }

  // ---- S-57 place / water-body name labels ----
  //
  // Leaflet.VectorGrid's style callback can only return path styles (fill,
  // stroke…), not text, so town and sea-area names (OBJNAM on BUAARE /
  // SEAARE) can't be drawn through s57LayerStyle. Leaflet.VectorGrid.Protobuf
  // does decode each tile with the vector-tile-js classes internally, and —
  // because its bundle isn't wrapped in a module scope — those classes leak
  // onto window as VectorTile/Pbf. We reuse them to decode the same tiles a
  // second time, independently of VectorGrid's own canvas rendering, purely
  // to pull out named-feature centroids for a text-label overlay.
  const S57_LABEL_LAYERS = {
    BUAARE: "place", // built-up area (town/city)
    ADMARE: "place", // administrative area (state/country) — usually one
    // fixed label point somewhere in the region, easy to miss unless it's
    // literally in view; the state/country name is also commonly carried by
    // LNDARE below, which is what actually shows up at normal chart zooms.
    LNDRGN: "place", // land region (named natural feature, park…)
    LNDARE: "place", // land area — coastal/state charts often tag the plain
    // land polygon itself with the enclosing state/country name (this is
    // where "Maryland" on a Potomac harbor chart actually comes from)
    SEAARE: "water", // named sea/bay/river/channel
    BOYLAT: "navaid",
    BOYCAR: "navaid",
    BOYSAW: "navaid",
    BOYSPP: "navaid",
    BOYISD: "navaid",
    BOYINB: "navaid",
    BCNLAT: "navaid",
    BCNCAR: "navaid",
    BCNSAW: "navaid",
    BCNSPP: "navaid",
    BCNISD: "navaid",
    LIGHTS: "navaid",
  };

  // Insertion-order cap on S57LabelLayer's per-tile decode cache — long
  // chart-plotter sessions can pan across far more tiles than fit in one
  // view, and nothing else ever evicts an entry.
  const S57_LABEL_TILE_CACHE_LIMIT = 500;

  function s57LabelMinZoom(kind) {
    if (kind === "navaid") return 12; // icons already show from z11; names one step later
    if (kind === "place") return 10;
    return 9; // water — useful even zoomed out for route overview
  }

  // Represent a (possibly multi-part, tile-clipped) polygon fragment by the
  // center of its largest ring's bounding box — good enough to place a label
  // roughly in the middle of a bay or town without a full centroid/pole-of-
  // inaccessibility computation.
  function s57LabelAnchor(geom) {
    if (geom.type === "Point") {
      const lat = geom.coordinates[1];
      const lng = geom.coordinates[0];
      return {
        lat: lat,
        lng: lng,
        weight: 1,
        bbox: { minX: lng, maxX: lng, minY: lat, maxY: lat },
      };
    }
    let rings;
    if (geom.type === "Polygon") rings = [geom.coordinates[0]];
    else if (geom.type === "MultiPolygon")
      rings = geom.coordinates.map(function (p) {
        return p[0];
      });
    else return null;
    let best = null;
    let bestArea = -1;
    rings.forEach(function (ring) {
      let minX = Infinity,
        minY = Infinity,
        maxX = -Infinity,
        maxY = -Infinity;
      ring.forEach(function (c) {
        if (c[0] < minX) minX = c[0];
        if (c[0] > maxX) maxX = c[0];
        if (c[1] < minY) minY = c[1];
        if (c[1] > maxY) maxY = c[1];
      });
      const area = (maxX - minX) * (maxY - minY);
      if (area > bestArea) {
        bestArea = area;
        best = {
          lat: (minY + maxY) / 2,
          lng: (minX + maxX) / 2,
          bbox: { minX: minX, maxX: maxX, minY: minY, maxY: maxY },
        };
      }
    });
    return best
      ? { lat: best.lat, lng: best.lng, weight: bestArea, bbox: best.bbox }
      : null;
  }

  function s57BboxIntersectsView(bbox, viewBounds) {
    return (
      bbox.maxX >= viewBounds.getWest() &&
      bbox.minX <= viewBounds.getEast() &&
      bbox.maxY >= viewBounds.getSouth() &&
      bbox.minY <= viewBounds.getNorth()
    );
  }

  function s57LabelIcon(text, kind) {
    // Place/water names center on their (polygon) anchor point. Navaid names
    // anchor on the buoy/beacon's exact position, so centering text on top of
    // it would sit right on the symbol — offset right and vertically center
    // on the icon instead, the way Freeboard-SK lays buoy names out.
    const style =
      kind === "water"
        ? "transform:translate(-50%,-50%);font-style:italic;font-weight:500;"
        : kind === "navaid"
          ? "transform:translate(9px,-50%);font-style:normal;font-weight:400;font-size:10px;"
          : "transform:translate(-50%,-50%);font-style:normal;font-weight:700;";
    return L.divIcon({
      className: "",
      html:
        '<div style="display:inline-block;white-space:nowrap;pointer-events:none;' +
        "font-size:11px;color:#1a1a1a;" +
        style +
        'text-shadow:-1px -1px 0 #fff,1px -1px 0 #fff,-1px 1px 0 #fff,1px 1px 0 #fff">' +
        escapeHtml(text) +
        "</div>",
      iconSize: [0, 0],
      iconAnchor: [0, 0],
    });
  }

  function tileRangeForBounds(bounds, zoom) {
    const nw = L.CRS.EPSG3857.latLngToPoint(bounds.getNorthWest(), zoom)
      .divideBy(256)
      .floor();
    const se = L.CRS.EPSG3857.latLngToPoint(bounds.getSouthEast(), zoom)
      .divideBy(256)
      .floor();
    return { minX: nw.x, maxX: se.x, minY: nw.y, maxY: se.y };
  }

  // A LayerGroup that lazily decodes the same MVT tiles a sibling
  // VectorGrid layer is already drawing, extracts OBJNAM from BUAARE/SEAARE,
  // and shows one label per unique name in view (keeping the largest
  // tile-clipped fragment, so a bay split across tiles doesn't repeat).
  const S57LabelLayer = L.LayerGroup.extend({
    initialize: function (urlTemplate, chartOpts) {
      L.LayerGroup.prototype.initialize.call(this, []);
      this._urlTemplate = urlTemplate;
      this._minZoom = chartOpts.minZoom;
      this._maxNativeZoom = chartOpts.maxNativeZoom;
      this._opacity = chartOpts.opacity != null ? chartOpts.opacity : 1;
      this._zIndex = 0;
      this._tileCache = new Map(); // "z:x:y" -> records[] (or a Promise while loading)
      this._refreshSeq = 0;
    },
    onAdd: function (map) {
      this._map = map;
      this._onMove = this._refresh.bind(this);
      map.on("moveend zoomend", this._onMove);
      this._refresh();
    },
    onRemove: function (map) {
      map.off("moveend zoomend", this._onMove);
      this._refreshSeq++; // invalidate any refresh still in flight
      this.clearLayers();
    },
    // L.LayerGroup has no native opacity; each label is its own marker, so
    // apply to markers already on the map and remember the value for the
    // ones _refresh() creates next (it rebuilds all of them from scratch).
    setOpacity: function (opacity) {
      this._opacity = opacity;
      this.eachLayer(function (l) {
        if (l.setOpacity) l.setOpacity(opacity);
      });
      return this;
    },
    // Labels are individual markers, each z-ordered by Leaflet itself using
    // its own screen position (see Marker._updateZIndex) — left alone, that
    // position-based value would ignore chartOrder entirely. applyChartOrder
    // spaces chart zIndex values 1e6 apart precisely so this offset (the raw
    // chart zIndex) dominates a marker's on-screen position term, which is
    // always far smaller, keeping every label within its own chart's band
    // and never leaking into a neighboring chart's.
    setZIndex: function (zIndex) {
      this._zIndex = zIndex;
      this.eachLayer(function (l) {
        if (l.setZIndexOffset) l.setZIndexOffset(zIndex);
      });
      return this;
    },
    _fetchTile: function (x, y, z) {
      const key = z + ":" + x + ":" + y;
      let entry = this._tileCache.get(key);
      if (entry) return entry;
      if (this._tileCache.size >= S57_LABEL_TILE_CACHE_LIMIT) {
        this._tileCache.delete(this._tileCache.keys().next().value);
      }
      const url = resolveChartUrl(
        L.Util.template(this._urlTemplate, { z: z, x: x, y: y, s: "a" }),
      );
      entry = fetch(url)
        .then(function (r) {
          return r.ok ? r.arrayBuffer() : null;
        })
        .then(
          function (buf) {
            const records = [];
            if (buf && window.VectorTile && window.Pbf) {
              const tile = new window.VectorTile(new window.Pbf(buf));
              Object.keys(S57_LABEL_LAYERS).forEach(function (lname) {
                const l = tile.layers[lname];
                if (!l) return;
                const kind = S57_LABEL_LAYERS[lname];
                for (let i = 0; i < l.length; i++) {
                  const f = l.feature(i);
                  const name = f.properties && f.properties.OBJNAM;
                  if (!name) continue;
                  const g = f.toGeoJSON(x, y, z);
                  const anchor = s57LabelAnchor(g.geometry);
                  if (anchor)
                    records.push({
                      name: name,
                      kind: kind,
                      z: z,
                      lat: anchor.lat,
                      lng: anchor.lng,
                      weight: anchor.weight,
                      bbox: anchor.bbox,
                    });
                }
              });
            }
            // Only replace the cache entry if it's still ours — the cap
            // above can have evicted it (and a fresh fetch for the same
            // key started) while this one was in flight, and this
            // resolving late shouldn't overwrite that newer entry.
            if (this._tileCache.get(key) === entry) {
              this._tileCache.set(key, records);
            }
            return records;
          }.bind(this),
        )
        .catch(
          function () {
            // Delete rather than cache an empty result — a transient
            // network hiccup shouldn't permanently blank a tile's labels
            // for the rest of the session; let a later refresh retry it.
            if (this._tileCache.get(key) === entry) {
              this._tileCache.delete(key);
            }
            return [];
          }.bind(this),
        );
      this._tileCache.set(key, entry);
      return entry;
    },
    _tilesFor: function (bounds, zoom, pending) {
      const range = tileRangeForBounds(bounds, zoom);
      const dx = range.maxX - range.minX;
      const dy = range.maxY - range.minY;
      // Bounded so an extreme viewport/zoom mismatch can't fire off an
      // unbounded burst of fetches — generous enough for a large desktop
      // monitor at a normal zoom (a 4K-wide view is ~16 tiles across).
      if (dx < 0 || dy < 0 || (dx + 1) * (dy + 1) > 256) return; // too many tiles — skip this band
      for (let x = range.minX; x <= range.maxX; x++) {
        for (let y = range.minY; y <= range.maxY; y++) {
          pending.push(this._fetchTile(x, y, zoom));
        }
      }
    },
    _refresh: function () {
      const map = this._map;
      if (!map) return;
      const zoom = map.getZoom();
      if (zoom < this._minZoom) {
        this._refreshSeq++;
        this.clearLayers();
        return;
      }
      // A monotonic token, not just a zoom/map check — a pan at the same
      // zoom starts a new refresh too, and without this an older one that
      // happens to resolve later would overwrite the newer one's labels
      // with stale positions.
      const seq = ++this._refreshSeq;
      const fetchZoom = Math.min(Math.floor(zoom), this._maxNativeZoom);
      const pending = [];
      this._tilesFor(map.getBounds(), fetchZoom, pending);
      // A name spanning a huge extent (a whole named region, a state) is
      // usually only carried by the chart's coarsest zoom band — a detail
      // tile only covers a sliver of that extent, so tile generation drops
      // it there. Always also pull the chart's minimum-zoom tile(s) so
      // those don't disappear once the user zooms in past them.
      if (fetchZoom !== this._minZoom) {
        this._tilesFor(map.getBounds(), this._minZoom, pending);
      }
      if (!pending.length) {
        // Both bands were skipped as too-large (or this._minZoom coincided
        // with fetchZoom and that alone tripped the cap) — nothing new is
        // coming, so don't leave labels from wherever the map used to be
        // sitting on screen.
        this.clearLayers();
        return;
      }
      Promise.all(pending).then(
        function (tileResults) {
          if (seq !== this._refreshSeq) return; // superseded by a later refresh
          const viewBounds = map.getBounds();
          const best = new Map(); // "kind:name[:lat:lng]" -> {rec, score, inView}
          tileResults.forEach(function (records) {
            (records || []).forEach(function (rec) {
              if (zoom < s57LabelMinZoom(rec.kind)) return;
              // Navaids are always point features, so unlike a place/water
              // polygon they gain nothing from the overview band — and if
              // the same buoy is present in both, decoding it against two
              // different tile extents rounds to two very slightly
              // different coordinates, which the lat/lng-keyed dedup below
              // would then treat as two distinct buoys.
              if (rec.kind === "navaid" && rec.z !== fetchZoom) return;
              // The overview zoom band's tile covers a much larger area than
              // the current view — most of what it contains is nowhere near
              // here. Drop anything whose extent doesn't even touch the
              // current view before it can compete for a label at all.
              if (!s57BboxIntersectsView(rec.bbox, viewBounds)) return;
              // Place/water names dedupe by name alone — the same bay or
              // town is typically split into several tile-clipped polygon
              // fragments (now possibly from two different zoom bands too),
              // and we want one label for all of them. Navaids are
              // individual points: two real buoys can share a generic name
              // ("Daybeacon 3" in two different channels), so fold the
              // position into the key too.
              const key =
                rec.kind === "navaid"
                  ? rec.kind +
                    ":" +
                    rec.name +
                    ":" +
                    rec.lat.toFixed(4) +
                    ":" +
                    rec.lng.toFixed(4)
                  : rec.kind + ":" + rec.name;
              // A coarse overview-band fragment can dwarf a detail-band one
              // in raw bbox area despite being far less relevant here — so
              // any fragment whose natural anchor already falls inside the
              // current view always wins over one that doesn't, and area is
              // only a tiebreaker within the same in-view/out-of-view group.
              const inView = viewBounds.contains([rec.lat, rec.lng]);
              const score = (inView ? 1e15 : 0) + rec.weight;
              const prev = best.get(key);
              if (!prev || score > prev.score)
                best.set(key, { rec: rec, score: score, inView: inView });
            });
          });
          this.clearLayers();
          best.forEach(
            function (entry) {
              const rec = entry.rec;
              // Clamp an off-screen anchor (the whole named region extends
              // well past this view) onto the visible edge nearest it,
              // rather than not showing the name at all.
              const lat = entry.inView
                ? rec.lat
                : Math.min(
                    Math.max(rec.lat, viewBounds.getSouth()),
                    viewBounds.getNorth(),
                  );
              const lng = entry.inView
                ? rec.lng
                : Math.min(
                    Math.max(rec.lng, viewBounds.getWest()),
                    viewBounds.getEast(),
                  );
              this.addLayer(
                L.marker([lat, lng], {
                  icon: s57LabelIcon(rec.name, rec.kind),
                  interactive: false,
                  keyboard: false,
                  opacity: this._opacity,
                  pane: "charts",
                  zIndexOffset: this._zIndex,
                }),
              );
            }.bind(this),
          );
        }.bind(this),
      );
    },
  });

  function makeS57LabelLayer(c) {
    const hasLabels = c.layers.some(function (name) {
      return Object.prototype.hasOwnProperty.call(
        S57_LABEL_LAYERS,
        name.toUpperCase(),
      );
    });
    if (!hasLabels) return null;
    return new S57LabelLayer(c.url, {
      minZoom: c.minZoom,
      maxNativeZoom: c.maxZoom,
    });
  }

  // Chart tiles are served from the SK server root, not the plugin router mount
  function chartServerBase() {
    return getApiBase().replace(/\/plugins\/[^/]+$/, "");
  }
  function resolveChartUrl(url) {
    return /^https?:\/\//i.test(url) ? url : chartServerBase() + url;
  }

  // Normalise a chart entry across resource API versions (after Freeboard-SK's SKChart)
  function normalizeChart(id, c) {
    return {
      id: id,
      name: c.name || id,
      description: c.description || "",
      url: c.url || c.tilemapUrl || "",
      layers: c.layers || c.chartLayers || [],
      bounds:
        Array.isArray(c.bounds) && c.bounds.length === 4 ? c.bounds : null,
      minZoom: c.minzoom != null ? c.minzoom : 0,
      maxZoom: c.maxzoom != null ? c.maxzoom : 18,
      format: c.format || "png",
      type: c.type || "tilelayer",
      scale: typeof c.scale === "number" ? c.scale : 250000,
    };
  }
  function isVectorChart(c) {
    return c.format === "pbf" || c.type === "S-57";
  }
  function isRasterChart(c) {
    return (
      /^(tilelayer|tilejson)$/i.test(c.type) &&
      /^(png|jpe?g|webp)$/i.test(c.format)
    );
  }
  // There were two of these, and the later declaration silently won for every
  // caller through hoisting. The one that won guarded with `if (!str) return ''`,
  // so a genuine zero — a zero distance, nothing left to go — rendered as an
  // empty cell rather than "0". Guard on null/undefined only.
  //
  // Quotes are escaped too. No call site interpolates into an attribute value
  // today, and neither previous version was safe if one ever did.
  function escapeHtml(s) {
    if (s == null) return "";
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function makeChartLayer(c) {
    if (!c.url) return null;
    const opts = {
      pane: "charts",
      minZoom: c.minZoom,
      maxNativeZoom: c.maxZoom,
      maxZoom: 18,
      attribution: escapeHtml(c.name),
    };
    if (c.bounds) {
      opts.bounds = L.latLngBounds(
        [c.bounds[1], c.bounds[0]],
        [c.bounds[3], c.bounds[2]],
      );
    }
    if (isRasterChart(c)) {
      return L.tileLayer(resolveChartUrl(c.url), opts);
    }
    if (isVectorChart(c) && L.vectorGrid) {
      const styles = {};
      let matched = 0;
      c.layers.forEach(function (name) {
        const fn = s57LayerStyle(name);
        if (fn) matched++;
        styles[name] = fn || [];
      });
      // Vector charts whose layers aren't S-57 classes (e.g. converted
      // OSM/GSHHG basemaps) would otherwise render blank — draw everything
      // in a neutral land style instead.
      if (!matched) {
        c.layers.forEach(function (name) {
          styles[name] = {
            fill: true,
            fillColor: S52.LANDA,
            fillOpacity: 0.6,
            stroke: true,
            color: S52.CSTLN,
            weight: 1,
          };
        });
      }
      opts.rendererFactory = L.canvas.tile;
      opts.vectorTileLayerStyles = styles;
      opts.interactive = false;
      const tileLayer = L.vectorGrid.protobuf(resolveChartUrl(c.url), opts);
      const labelLayer = makeS57LabelLayer(c);
      if (!labelLayer) return tileLayer;
      const group = L.layerGroup([tileLayer, labelLayer]);
      // Preserve the stacking/opacity setChartEnabled applies to plain tile
      // layers — a LayerGroup has neither setZIndex nor setOpacity of its own.
      group.setZIndex = function (z) {
        if (tileLayer.setZIndex) tileLayer.setZIndex(z);
        if (labelLayer.setZIndex) labelLayer.setZIndex(z);
        return group;
      };
      group.setOpacity = function (o) {
        tileLayer.setOpacity(o);
        if (labelLayer.setOpacity) labelLayer.setOpacity(o);
        return group;
      };
      return group;
    }
    return null;
  }

  // sources: id -> { id, name, description, builtin, supported, enabled, opacity, zIndex, layer, make }
  const chartSources = new Map();
  // User-defined stacking order: index 0 = top of the list = top of the map
  // stack (highest zIndex), last = bottom. Seeded from whatever was saved,
  // so a returning user's arrangement carries over; ids never seen before
  // (a chart new to the server, or the very first run) are unshifted to the
  // top as they're registered, below.
  let chartOrder = loadChartSettings().map(function (s) {
    return s.id;
  });

  function loadChartSettings() {
    try {
      const v = JSON.parse(localStorage.getItem(CHART_STORE_KEY));
      if (Array.isArray(v)) {
        // Migrate the old format: a flat array of enabled chart ids, in no
        // particular order.
        if (
          v.every(function (e) {
            return typeof e === "string";
          })
        ) {
          return v.map(function (id) {
            return { id: id, enabled: true, opacity: 1 };
          });
        }
        return v;
      }
    } catch {}
    return [{ id: "openstreetmap", enabled: true, opacity: 1 }]; // default = previous hardcoded base map
  }
  function saveChartSettings() {
    // chartOrder can include server-chart ids seeded from a previous saved
    // order before refreshChartList() has registered them into chartSources
    // (e.g. the user toggles a built-in while the chart list is still
    // loading) — fall back to their last-saved record instead of defaults,
    // so saving one source's change doesn't wipe another's not-yet-loaded one.
    const savedById = new Map(
      loadChartSettings().map(function (s) {
        return [s.id, s];
      }),
    );
    const settings = chartOrder.map(function (id) {
      const s = chartSources.get(id);
      if (!s)
        return savedById.get(id) || { id: id, enabled: false, opacity: 1 };
      return { id: id, enabled: !!s.enabled, opacity: s.opacity };
    });
    try {
      localStorage.setItem(CHART_STORE_KEY, JSON.stringify(settings));
    } catch {}
  }

  // Re-applies chartOrder's positions as zIndex to every source with a live
  // layer. Call after any reorder (drag, keyboard, or a fresh registration).
  //
  // Bands are spaced 1e6 apart, not 1 apart: a vector chart's S-57 labels are
  // plain Leaflet markers, which Leaflet itself z-orders by on-screen pixel
  // position (Marker._updateZIndex) on top of whatever offset we give them.
  // That position term is always far smaller than 1e6, so spacing bands this
  // wide guarantees a chart's labels stay within its own band — above its
  // own tiles, but never above a chart placed higher in chartOrder.
  const CHART_ZINDEX_BAND = 1e6;
  function applyChartOrder() {
    const n = chartOrder.length;
    chartOrder.forEach(function (id, i) {
      const src = chartSources.get(id);
      if (!src) return;
      src.zIndex = (n - i) * CHART_ZINDEX_BAND;
      if (src.layer && src.layer.setZIndex) src.layer.setZIndex(src.zIndex);
    });
  }

  function setChartEnabled(src, on) {
    src.enabled = on;
    if (on) {
      if (!src.layer) src.layer = src.make();
      if (!src.layer) {
        src.enabled = false;
        return;
      }
      src.layer.addTo(map);
      if (src.zIndex && src.layer.setZIndex) src.layer.setZIndex(src.zIndex);
      if (src.layer.setOpacity) src.layer.setOpacity(src.opacity);
    } else if (src.layer) {
      map.removeLayer(src.layer);
    }
  }

  // Creates or updates a chartSources entry from freshly-fetched chart data
  // (builtin or server), applying saved enabled/opacity settings the first
  // time an id is seen, and placing genuinely new ids at the top of the
  // stacking order. Existing entries keep whatever the user has toggled or
  // dragged this session — only their descriptive fields are refreshed.
  function registerSource(id, fields, savedSettings) {
    let src = chartSources.get(id);
    const isNew = !src;
    if (isNew) {
      src = { id: id, layer: null, enabled: false, opacity: 1 };
      chartSources.set(id, src);
    }
    Object.assign(src, fields);
    if (isNew) {
      const saved = savedSettings.find(function (s) {
        return s.id === id;
      });
      if (saved) {
        src.enabled = !!saved.enabled;
        src.opacity = typeof saved.opacity === "number" ? saved.opacity : 1;
      }
      if (!chartOrder.includes(id)) chartOrder.unshift(id);
    }
    return src;
  }

  function renderChartList() {
    const box = document.getElementById("chart-list");
    box.innerHTML = "";
    chartOrder.forEach(function (id) {
      const src = chartSources.get(id);
      if (!src) return;

      const row = document.createElement("div");
      row.className = "chart-row";
      row.dataset.chartId = id;
      if (!src.enabled) row.classList.add("chart-disabled");
      if (!src.supported) row.classList.add("chart-unsupported");
      if (src.description) row.title = src.description;

      const handle = document.createElement("span");
      handle.className = "chart-drag-handle";
      handle.tabIndex = 0;
      handle.setAttribute("role", "button");
      handle.setAttribute("aria-label", "Reorder " + src.name);
      row.appendChild(handle);

      const body = document.createElement("div");
      body.className = "chart-row-body";

      // A plain div, not a <label>: it holds both the opacity range input
      // and the checkbox, and a <label> only has a well-defined implicit
      // association with a single labelable descendant (it would otherwise
      // bind to the range input, not the checkbox). The checkbox gets its
      // own aria-label instead.
      const label = document.createElement("div");
      label.className = "switch-row";
      const span = document.createElement("span");
      span.className = "switch-label";
      span.textContent = src.supported ? src.name : src.name + " (unsupported)";
      label.appendChild(span);

      // Opacity slider sits between the name and the toggle, so the toggle
      // stays flush against the row's right edge (label's flex row: name
      // grows, opacity and toggle keep their natural fixed widths).
      const opacityInput = document.createElement("input");
      opacityInput.type = "range";
      opacityInput.className = "chart-opacity";
      opacityInput.min = "0";
      opacityInput.max = "100";
      opacityInput.value = String(
        Math.round((src.opacity != null ? src.opacity : 1) * 100),
      );
      opacityInput.setAttribute("aria-label", src.name + " opacity");
      opacityInput.addEventListener("input", function () {
        src.opacity = Number(this.value) / 100;
        if (src.layer && src.layer.setOpacity)
          src.layer.setOpacity(src.opacity);
      });
      opacityInput.addEventListener("change", function () {
        saveChartSettings();
      });
      label.appendChild(opacityInput);

      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = !!src.enabled;
      cb.setAttribute("aria-label", "Enable " + src.name);
      if (!src.supported) cb.disabled = true;
      cb.addEventListener("change", function () {
        setChartEnabled(src, this.checked);
        row.classList.toggle("chart-disabled", !this.checked);
        saveChartSettings();
      });
      label.appendChild(cb);
      body.appendChild(label);

      row.appendChild(body);
      box.appendChild(row);

      // Drag-to-reorder: Pointer Events unify mouse/touch/pen and
      // setPointerCapture keeps tracking even if the pointer leaves the
      // handle, mirroring the time-scrubber's drag pattern elsewhere in
      // this file. Crucially, the row is never moved in the DOM while
      // dragging - only translateY'd visually - because moving the element
      // that holds pointer capture can make the browser silently release
      // capture mid-gesture, which both stops delivering further move/up
      // events (drag "sticks" after one hop) and leaves the .dragging
      // highlight stuck forever (endDrag never runs). The real DOM move
      // (a single insertBefore, via the splice-by-index idiom) happens once
      // at drop.
      let dragging = false;
      let dragStartY = 0;
      let dragStartIndex = 0;
      let dragCurrentIndex = 0;
      let dragRowHeight = 0;
      let dragSiblings = [];
      handle.addEventListener("pointerdown", function (e) {
        dragging = true;
        handle.setPointerCapture(e.pointerId);
        row.classList.add("dragging");
        dragStartY = e.clientY;
        dragSiblings = Array.prototype.slice.call(
          box.querySelectorAll(".chart-row"),
        );
        dragStartIndex = dragSiblings.indexOf(row);
        dragCurrentIndex = dragStartIndex;
        dragRowHeight = row.getBoundingClientRect().height;
        e.preventDefault();
      });
      handle.addEventListener("pointermove", function (e) {
        if (!dragging) return;
        const deltaY = e.clientY - dragStartY;
        row.style.transform = "translateY(" + deltaY + "px)";
        const raw = dragStartIndex + Math.round(deltaY / dragRowHeight);
        dragCurrentIndex = Math.max(0, Math.min(dragSiblings.length - 1, raw));
        dragSiblings.forEach(function (sib, i) {
          if (sib === row) return;
          let shift = 0;
          if (i > dragStartIndex && i <= dragCurrentIndex)
            shift = -dragRowHeight;
          else if (i < dragStartIndex && i >= dragCurrentIndex)
            shift = dragRowHeight;
          sib.style.transform = shift ? "translateY(" + shift + "px)" : "";
        });
      });
      function endDrag() {
        if (!dragging) return;
        dragging = false;
        row.classList.remove("dragging");
        row.style.transform = "";
        dragSiblings.forEach(function (sib) {
          if (sib !== row) sib.style.transform = "";
        });
        if (dragCurrentIndex !== dragStartIndex) {
          const remaining = dragSiblings.filter(function (s) {
            return s !== row;
          });
          box.insertBefore(row, remaining[dragCurrentIndex] || null);
        }
        commitChartOrderFromDom();
      }
      handle.addEventListener("pointerup", endDrag);
      handle.addEventListener("pointercancel", endDrag);
      handle.addEventListener("lostpointercapture", endDrag);

      // Keyboard fallback so reordering isn't drag-only.
      handle.addEventListener("keydown", function (e) {
        if (e.key === "ArrowUp") {
          e.preventDefault();
          moveChartRow(row, -1);
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          moveChartRow(row, 1);
        }
      });
    });
  }

  function commitChartOrderFromDom() {
    const box = document.getElementById("chart-list");
    chartOrder = Array.prototype.map.call(
      box.querySelectorAll(".chart-row"),
      function (el) {
        return el.dataset.chartId;
      },
    );
    applyChartOrder();
    saveChartSettings();
  }

  function moveChartRow(row, dir) {
    const sib = dir < 0 ? row.previousElementSibling : row.nextElementSibling;
    if (!sib) return;
    if (dir < 0) row.parentNode.insertBefore(row, sib);
    else row.parentNode.insertBefore(sib, row);
    commitChartOrderFromDom();
  }

  // Fetch the chart list from the server; called on (re)connect
  function refreshChartList() {
    const url = chartServerBase() + "/signalk/v1/api/resources/charts";
    logDebug("CHARTS", url);
    fetch(url, { signal: AbortSignal.timeout(8000) })
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (res) {
        if (!res || typeof res !== "object") return;
        const savedSettings = loadChartSettings();
        // drop server charts that disappeared
        chartSources.forEach(function (src, id) {
          if (!src.builtin && !res[id]) {
            if (src.layer && src.enabled) map.removeLayer(src.layer);
            chartSources.delete(id);
            const i = chartOrder.indexOf(id);
            if (i !== -1) chartOrder.splice(i, 1);
          }
        });
        // Registration order below only matters for brand-new ids (each
        // gets unshifted to the top as it's first seen) — smaller scale
        // number = more detail, so processing least-detailed first leaves
        // the most-detailed chart nearest the top by default.
        const ids = Object.keys(res).sort(function (a, b) {
          return (
            (res[b].scale || 0) - (res[a].scale || 0) || a.localeCompare(b)
          );
        });
        ids.forEach(function (id) {
          const c = normalizeChart(id, res[id]);
          const src = registerSource(
            id,
            {
              builtin: false,
              name: c.name,
              description: c.description,
              supported:
                isRasterChart(c) || (isVectorChart(c) && !!L.vectorGrid),
              make: function () {
                return makeChartLayer(c);
              },
            },
            savedSettings,
          );
          if (src.enabled && src.supported && !src.layer)
            setChartEnabled(src, true);
        });
        applyChartOrder();
        renderChartList();
      })
      .catch(function () {});
  }

  // Built-in sources (always listed, no server needed)
  [
    {
      id: "openstreetmap",
      name: "OpenStreetMap",
      description: "World base map",
      make: function () {
        return L.tileLayer(
          "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
          {
            pane: "charts",
            maxZoom: 18,
            attribution:
              '&copy; <a href="https://openstreetmap.org/copyright">OpenStreetMap</a>',
          },
        );
      },
    },
    {
      id: "openseamap",
      name: "OpenSeaMap seamarks",
      description: "Seamark overlay (buoys, lights…)",
      make: function () {
        return L.tileLayer(
          "https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png",
          {
            pane: "charts",
            maxZoom: 18,
            attribution:
              '&copy; <a href="https://www.openseamap.org">OpenSeaMap</a>',
          },
        );
      },
    },
  ].forEach(function (b) {
    const src = registerSource(
      b.id,
      {
        builtin: true,
        name: b.name,
        description: b.description,
        supported: true,
        make: b.make,
      },
      loadChartSettings(),
    );
    if (src.enabled) setChartEnabled(src, true);
  });
  applyChartOrder();
  renderChartList();

  // Standard map conventions: left-drag pans (Leaflet default), left-click
  // places waypoints (Leaflet suppresses 'click' after a drag), right-click
  // opens the context menu. The menu itself is wired up further below.
  map.on("contextmenu", function (e) {
    L.DomEvent.preventDefault(e.originalEvent);
    openContextMenu(e.latlng, e.originalEvent.clientX, e.originalEvent.clientY);
  });

  // ==================== undo / redo history ====================
  // Every user mutation of the planned route (add/move/remove/clear) pushes a
  // full snapshot, so any accidental change is one Ctrl+Z away.
  const history = { stack: [], idx: -1, max: 60 };

  function snapshotRoute() {
    return {
      start: state.startLatLng
        ? { lat: state.startLatLng.lat, lng: state.startLatLng.lng }
        : null,
      dest: state.destLatLng
        ? { lat: state.destLatLng.lat, lng: state.destLatLng.lng }
        : null,
      vias: state.viaPoints.map(function (ll, i) {
        return { lat: ll.lat, lng: ll.lng, mode: state.viaModes[i] || "auto" };
      }),
      destMode: state.destMode,
      startPoiName: state.startPoiName,
      destPoiName: state.destPoiName,
      waypointNext: state.waypointNext,
    };
  }

  function pushHistory() {
    history.stack.length = history.idx + 1; // drop any redo tail
    history.stack.push(snapshotRoute());
    if (history.stack.length > history.max) history.stack.shift();
    history.idx = history.stack.length - 1;
    updateHistoryButtons();
  }

  function restoreSnapshot(s) {
    state.startLatLng = s.start ? L.latLng(s.start.lat, s.start.lng) : null;
    state.destLatLng = s.dest ? L.latLng(s.dest.lat, s.dest.lng) : null;
    state.viaPoints = s.vias.map(function (v) {
      return L.latLng(v.lat, v.lng);
    });
    state.viaModes = s.vias.map(function (v) {
      return v.mode;
    });
    state.destMode = s.destMode || "auto";
    state.startPoiName = s.startPoiName || "";
    state.destPoiName = s.destPoiName || "";
    state.waypointNext = s.waypointNext || "start";
    applyWaypoints(); // clears the drawn route itself when < 2 points remain
  }

  function undoRoute() {
    if (history.idx <= 0) return;
    history.idx--;
    restoreSnapshot(history.stack[history.idx]);
    updateHistoryButtons();
    showToast("Undone", "");
  }

  function redoRoute() {
    if (history.idx >= history.stack.length - 1) return;
    history.idx++;
    restoreSnapshot(history.stack[history.idx]);
    updateHistoryButtons();
    showToast("Redone", "");
  }

  function updateHistoryButtons() {
    document.getElementById("undo-btn").disabled = history.idx <= 0;
    document.getElementById("redo-btn").disabled =
      history.idx >= history.stack.length - 1;
  }

  document.getElementById("undo-btn").addEventListener("click", undoRoute);
  document.getElementById("redo-btn").addEventListener("click", redoRoute);
  document.addEventListener("keydown", function (e) {
    const tag = document.activeElement ? document.activeElement.tagName : "";
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
    if (
      (e.ctrlKey || e.metaKey) &&
      !e.shiftKey &&
      e.key.toLowerCase() === "z"
    ) {
      e.preventDefault();
      undoRoute();
    } else if (
      ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "z") ||
      ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y")
    ) {
      e.preventDefault();
      redoRoute();
    }
  });

  // ==================== confirm dialog ====================
  function confirmDialog(title, msg, yesLabel) {
    return new Promise(function (resolve) {
      const modal = document.getElementById("confirm-modal");
      modal.querySelector(".confirm-title").textContent = title;
      modal.querySelector(".confirm-msg").textContent = msg;
      const yesBtn = modal.querySelector(".confirm-yes");
      const noBtn = modal.querySelector(".confirm-no");
      yesBtn.textContent = yesLabel || "Confirm";
      modal.classList.add("visible");
      function done(answer) {
        modal.classList.remove("visible");
        yesBtn.removeEventListener("click", onYes);
        noBtn.removeEventListener("click", onNo);
        modal
          .querySelector(".confirm-backdrop")
          .removeEventListener("click", onNo);
        document.removeEventListener("keydown", onKey);
        resolve(answer);
      }
      function onYes() {
        done(true);
      }
      function onNo() {
        done(false);
      }
      function onKey(e) {
        if (e.key === "Escape") {
          e.stopPropagation();
          done(false);
        }
        if (e.key === "Enter") done(true);
      }
      yesBtn.addEventListener("click", onYes);
      noBtn.addEventListener("click", onNo);
      modal.querySelector(".confirm-backdrop").addEventListener("click", onNo);
      document.addEventListener("keydown", onKey);
      yesBtn.focus();
    });
  }

  // ==================== manual (draw) mode toggle ====================
  function setManualMode(on) {
    state.manualMode = !!on;
    const btn = document.getElementById("manual-btn");
    btn.classList.toggle("active", state.manualMode);
    btn.setAttribute("aria-pressed", state.manualMode ? "true" : "false");
    document
      .getElementById("manual-banner")
      .classList.toggle("visible", state.manualMode);
    map.getContainer().classList.toggle("manual-cursor", state.manualMode);
    document.getElementById("hint-action").textContent = state.manualMode
      ? "Manual mode: taps add straight-line points"
      : "Tap map: 1st=Start, 2nd=Dest, 3rd+=Via · Shift+tap=straight leg · right-click for menu";
  }
  document.getElementById("manual-btn").addEventListener("click", function () {
    setManualMode(!state.manualMode);
  });
  function currentLegMode() {
    return state.manualMode ? "manual" : "auto";
  }

  // ==================== map context menu ====================
  const ctxMenuEl = document.getElementById("map-context-menu");

  function closeContextMenu() {
    ctxMenuEl.classList.remove("visible");
    clearBothHighlights();
  }

  // hoverRange: optional {fromIdx, toIdx} — while the pointer is over this
  // item, highlight that stretch of the route on the map/itinerary pane so
  // it's obvious which leg an item like "Make this leg auto-routed" affects.
  function ctxItem(icon, label, danger, onClick, hoverRange) {
    const div = document.createElement("div");
    div.className = "ctx-item" + (danger ? " ctx-danger" : "");
    div.innerHTML =
      '<span class="ctx-icon">' + icon + "</span><span>" + label + "</span>";
    div.addEventListener("click", function (e) {
      e.stopPropagation();
      closeContextMenu();
      onClick();
    });
    if (hoverRange) {
      div.addEventListener("mouseenter", function () {
        highlightMapByCoordRange(hoverRange.fromIdx, hoverRange.toIdx);
        highlightPaneByCoordRange(hoverRange.fromIdx, hoverRange.toIdx);
      });
      div.addEventListener("mouseleave", clearBothHighlights);
    }
    return div;
  }

  // opts.removeTarget: {kind:'start'|'dest'|'via', viaIdx?} — set when the
  // menu was opened on a waypoint marker instead of empty map.
  // opts.legTarget: {legIdx, fromIdx, toIdx} — set when the menu was opened
  // on a rendered route segment (see attachSegmentContextMenu).
  function openContextMenu(latlng, clientX, clientY, opts) {
    opts = opts || {};
    ctxMenuEl.innerHTML = "";

    if (opts.legTarget) {
      const lt = opts.legTarget;
      const range = { fromIdx: lt.fromIdx, toIdx: lt.toIdx };
      const isManualLeg = legMode(lt.legIdx) === "manual";
      ctxMenuEl.appendChild(
        ctxItem(
          isManualLeg ? "🧭" : "✏",
          isManualLeg
            ? "Make this leg auto-routed"
            : "Make this leg straight (manual)",
          false,
          function () {
            setLegMode(lt.legIdx, isManualLeg ? "auto" : "manual");
            pushHistory();
            applyWaypoints();
          },
          range,
        ),
      );
      ctxMenuEl.appendChild(
        ctxItem(
          "🟣",
          "Insert via point here",
          false,
          function () {
            insertViaIntoLeg(lt.legIdx, latlng);
            pushHistory();
            applyWaypoints();
          },
          range,
        ),
      );
      ctxMenuEl.appendChild(document.createElement("div")).className =
        "ctx-sep";
    }

    if (opts.removeTarget) {
      const t = opts.removeTarget;
      const label =
        t.kind === "start"
          ? "Remove start"
          : t.kind === "dest"
            ? "Remove destination"
            : "Remove via point";
      ctxMenuEl.appendChild(
        ctxItem("🗑", label, true, function () {
          if (t.kind === "start") {
            state.startLatLng = null;
            state.startPoiName = "";
          } else if (t.kind === "dest") {
            state.destLatLng = null;
            state.destPoiName = "";
            state.destMode = "auto";
          } else if (t.viaIdx != null && t.viaIdx >= 0) {
            state.viaPoints.splice(t.viaIdx, 1);
            state.viaModes.splice(t.viaIdx, 1);
          }
          pushHistory();
          applyWaypoints();
        }),
      );
      if (t.kind === "via") {
        const isManual = state.viaModes[t.viaIdx] === "manual";
        ctxMenuEl.appendChild(
          ctxItem(
            isManual ? "🧭" : "✏",
            isManual ? "Make leg auto-routed" : "Make leg manual (straight)",
            false,
            function () {
              state.viaModes[t.viaIdx] = isManual ? "auto" : "manual";
              pushHistory();
              applyWaypoints();
            },
            legCoordRange(t.viaIdx),
          ),
        );
      } else if (t.kind === "dest" && state.lastGeoJson) {
        const finalLegIdx = state.viaPoints.length;
        const isManualFinal = state.destMode === "manual";
        ctxMenuEl.appendChild(
          ctxItem(
            isManualFinal ? "🧭" : "✏",
            isManualFinal
              ? "Make final leg auto-routed"
              : "Make final leg straight (manual)",
            false,
            function () {
              state.destMode = isManualFinal ? "auto" : "manual";
              pushHistory();
              applyWaypoints();
            },
            legCoordRange(finalLegIdx),
          ),
        );
      }
      ctxMenuEl.appendChild(document.createElement("div")).className =
        "ctx-sep";
    }

    ctxMenuEl.appendChild(
      ctxItem("🟢", "Set start here", false, function () {
        state.startLatLng = latlng;
        state.startPoiName = "";
        state.waypointNext = "dest";
        lookupNearestPoi(latlng.lat, latlng.lng, "start");
        pushHistory();
        applyWaypoints();
      }),
    );
    ctxMenuEl.appendChild(
      ctxItem("🔴", "Set destination here", false, function () {
        state.destLatLng = latlng;
        state.destPoiName = "";
        state.destMode = currentLegMode();
        state.waypointNext = "start";
        lookupNearestPoi(latlng.lat, latlng.lng, "dest");
        pushHistory();
        applyWaypoints();
      }),
    );
    if (state.startLatLng && state.destLatLng) {
      ctxMenuEl.appendChild(
        ctxItem("🟣", "Add via point", false, function () {
          addViaPoint(latlng, "auto");
        }),
      );
      ctxMenuEl.appendChild(
        ctxItem("✏", "Add manual point (straight leg)", false, function () {
          addViaPoint(latlng, "manual");
        }),
      );
    }

    const hasRoute =
      state.startLatLng || state.destLatLng || state.viaPoints.length > 0;
    if (hasRoute) {
      ctxMenuEl.appendChild(document.createElement("div")).className =
        "ctx-sep";
      if (history.idx > 0) {
        ctxMenuEl.appendChild(ctxItem("↶", "Undo", false, undoRoute));
      }
      ctxMenuEl.appendChild(
        ctxItem("✕", "Clear route…", true, requestClearRoute),
      );
    }

    const coordsDiv = document.createElement("div");
    coordsDiv.className = "ctx-coords";
    coordsDiv.textContent = fmtCoord(latlng.lat, latlng.lng);
    ctxMenuEl.appendChild(coordsDiv);

    // Position, clamped to the viewport
    ctxMenuEl.classList.add("visible");
    const rect = ctxMenuEl.getBoundingClientRect();
    const x = Math.min(clientX, window.innerWidth - rect.width - 8);
    const y = Math.min(clientY, window.innerHeight - rect.height - 8);
    ctxMenuEl.style.left = Math.max(8, x) + "px";
    ctxMenuEl.style.top = Math.max(8, y) + "px";
  }

  document.addEventListener("click", function () {
    closeContextMenu();
  });
  map.on("movestart zoomstart", closeContextMenu);
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") closeContextMenu();
  });

  function addViaPoint(latlng, mode) {
    state.viaPoints.push(latlng);
    state.viaModes.push(mode || "auto");
    sortViasWithModes();
    pushHistory();
    applyWaypoints();
  }

  // Keep via modes attached to their points when sorting along the route
  function sortViasWithModes() {
    if (state.viaPoints.length < 2) return;
    const coords = getRouteCoords(state.lastGeoJson);
    if (!coords || coords.length < 2) return;
    const paired = state.viaPoints.map(function (vp, i) {
      return {
        vp: vp,
        mode: state.viaModes[i] || "auto",
        idx: closestCoordIndex(coords, vp.lat, vp.lng),
      };
    });
    paired.sort(function (a, b) {
      return a.idx - b.idx;
    });
    state.viaPoints = paired.map(function (p) {
      return p.vp;
    });
    state.viaModes = paired.map(function (p) {
      return p.mode;
    });
  }

  // ==================== clear route (with confirmation) ====================
  function doClearRoute() {
    state.startLatLng = null;
    state.destLatLng = null;
    state.startPoiName = "";
    state.destPoiName = "";
    state.routeName = "";
    state.viaPoints = [];
    state.viaModes = [];
    state.destMode = "auto";
    state.waypointNext = "start";
    if (state.startMarker) {
      map.removeLayer(state.startMarker);
      state.startMarker = null;
    }
    if (state.destMarker) {
      map.removeLayer(state.destMarker);
      state.destMarker = null;
    }
    for (const m of state.viaMarkers) map.removeLayer(m);
    state.viaMarkers = [];
    state.routeLayers.clearLayers();
    state.lastGeoJson = null;
    routingControl.setWaypoints([]);
    updateInfo();
    clearRoutePane();
    pushHistory();
  }

  function requestClearRoute() {
    const hasAnything =
      state.startLatLng || state.destLatLng || state.viaPoints.length > 0;
    if (!hasAnything) return;
    confirmDialog(
      "Clear route?",
      "This removes the start, destination and all via points. You can undo afterwards.",
      "Clear route",
    ).then(function (yes) {
      if (yes) doClearRoute();
    });
  }

  // ==================== settings hamburger menu ====================
  (function () {
    const hamburgerBtn = document.getElementById("settings-hamburger-btn");
    const hamburgerMenu = document.getElementById("settings-hamburger-menu");
    const settingsPanel = document.getElementById("settings-panel");
    const settingsTitle = document.getElementById("settings-panel-title");
    const tabLabels = {
      routing: "Routing",
      charts: "Charts",
      view: "View",
      advanced: "Advanced",
    };

    function closeMenu() {
      hamburgerMenu.classList.remove("visible");
      hamburgerBtn.setAttribute("aria-expanded", "false");
    }

    hamburgerBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      if (!settingsPanel.classList.contains("collapsed")) {
        // panel already open: close it instead of showing the menu again
        settingsPanel.classList.add("collapsed");
        closeMenu();
        return;
      }
      const willShow = !hamburgerMenu.classList.contains("visible");
      hamburgerMenu.classList.toggle("visible", willShow);
      hamburgerBtn.setAttribute("aria-expanded", willShow ? "true" : "false");
    });

    document
      .querySelectorAll("#settings-hamburger-menu .hamburger-item[data-tab]")
      .forEach(function (btn) {
        btn.addEventListener("click", function () {
          const tab = btn.dataset.tab;
          document
            .querySelectorAll(
              "#settings-hamburger-menu .hamburger-item[data-tab]",
            )
            .forEach(function (b) {
              b.classList.toggle("active-tab", b === btn);
            });
          document.getElementById("settings-tab-routing").style.display =
            tab === "routing" ? "" : "none";
          document.getElementById("settings-tab-charts").style.display =
            tab === "charts" ? "" : "none";
          document.getElementById("settings-tab-view").style.display =
            tab === "view" ? "" : "none";
          document.getElementById("settings-tab-advanced").style.display =
            tab === "advanced" ? "" : "none";
          settingsTitle.textContent = tabLabels[tab] || "";
          settingsPanel.classList.remove("collapsed");
          closeMenu();
        });
      });

    // "Manage Routing Data" opens the download modal directly (handled elsewhere); just close the menu.
    document
      .getElementById("manage-data-btn")
      .addEventListener("click", closeMenu);

    document
      .getElementById("settings-close-btn")
      .addEventListener("click", function () {
        settingsPanel.classList.add("collapsed");
      });

    document.addEventListener("click", function (e) {
      if (!hamburgerMenu.classList.contains("visible")) return;
      if (
        e.target.closest("#settings-hamburger-menu") ||
        e.target.closest("#settings-hamburger-btn")
      )
        return;
      closeMenu();
    });
  })();

  // ---- overlay layers for debug / visualization ----
  const waterwaysLayer = L.featureGroup().addTo(map);
  const graphLayer = L.featureGroup().addTo(map);
  const edgesLayer = L.featureGroup().addTo(map);
  const poiLayer = L.featureGroup().addTo(map);
  const stationsLayer = L.featureGroup().addTo(map);
  const coverageLayer = L.featureGroup().addTo(map);
  const currentGridLayer = L.featureGroup().addTo(map);
  let waterwaysVisible = false;
  let graphVisible = false;
  let edgesVisible = false;
  let poiVisible = false;
  let stationsVisible = false;
  let coverageVisible = false;
  let stationsWindowStart = 0; // ms, start of the fetched 24h current timelines
  const currentStationMarkers = {}; // station id -> { marker, timeline }

  // ---- custom markers layer ----
  const routeLayers = L.featureGroup().addTo(map);
  state.routeLayers = routeLayers;

  function getBboxStr() {
    const b = map.getBounds();
    return (
      b.getWest().toFixed(4) +
      "," +
      b.getSouth().toFixed(4) +
      "," +
      b.getEast().toFixed(4) +
      "," +
      b.getNorth().toFixed(4)
    );
  }

  function graphNodesUrl() {
    return (
      getApiBase() +
      "/signalk/v1/api/router/graph/nodes?bbox=" +
      getBboxStr() +
      "&limit=8000"
    );
  }
  function graphEdgesUrl() {
    return (
      getApiBase() +
      "/signalk/v1/api/router/graph/edges?bbox=" +
      getBboxStr() +
      "&limit=5000"
    );
  }
  function poisUrl() {
    return (
      getApiBase() +
      "/signalk/v1/api/router/pois?bbox=" +
      getBboxStr() +
      "&limit=500"
    );
  }
  function waterwaysUrl() {
    return (
      getApiBase() + "/signalk/v1/api/router/waterways?bbox=" + getBboxStr()
    );
  }
  function databasesUrl() {
    return getApiBase() + "/signalk/v1/api/router/databases";
  }

  // Tide/current stations come straight from their own plugins on this same
  // Signal K server (signalk-tides, signalk-tidal-currents) — not proxied
  // through the routeiq backend.
  function tideStationsUrl(lat, lon) {
    return (
      "/signalk/v2/api/tides/stations?latitude=" +
      lat.toFixed(4) +
      "&longitude=" +
      lon.toFixed(4)
    );
  }
  // bbox (not a nearest-N point) so every station in the current viewport is
  // returned, not just the closest handful to the map center.
  function currentStationsUrl() {
    return (
      "/signalk/v2/api/currents/stations?bbox=" + getBboxStr() + "&limit=500"
    );
  }
  function currentTimelineUrl(id, startMs, endMs) {
    return (
      "/signalk/v2/api/currents/stations/" +
      encodeURIComponent(id) +
      "/timeline" +
      "?start=" +
      new Date(startMs).toISOString() +
      "&end=" +
      new Date(endMs).toISOString() +
      "&step=15"
    );
  }
  // Gridded GRIB current field over the viewport — fills in coverage away
  // from harmonic station locations, where the plugin has GRIB data loaded.
  function currentGridUrl(timeMs) {
    return (
      "/signalk/v2/api/currents/grid?bbox=" +
      getBboxStr() +
      "&time=" +
      new Date(timeMs).toISOString() +
      "&maxPoints=300"
    );
  }

  function nodeTooltipHtml(n, depthKnown) {
    var depthStr =
      depthKnown && n.min_depth != null
        ? n.min_depth.toFixed(1) + " m"
        : "unknown";
    var latStr = Math.abs(n.lat).toFixed(4) + "°" + (n.lat >= 0 ? "N" : "S");
    var lonStr = Math.abs(n.lon).toFixed(4) + "°" + (n.lon >= 0 ? "E" : "W");
    return (
      "Node #" +
      n.id +
      "<br>" +
      latStr +
      " · " +
      lonStr +
      "<br>Depth: " +
      depthStr +
      (n.region_id === 0 ? "<br>Manual node" : "")
    );
  }

  function edgeTooltipHtml(e) {
    var dist = e.distance != null ? Math.round(e.distance) + " m" : "unknown";
    var depthKnown =
      e.min_depth_known != null ? e.min_depth_known : e.min_depth >= 0;
    var depthStr =
      depthKnown && e.min_depth != null
        ? e.min_depth.toFixed(1) + " m"
        : "unknown";
    var dir = e.traffic_mode === 1 ? "→" : e.traffic_mode === 2 ? "←" : "↔";
    var extras = "";
    if (e.max_air_draft != null && e.max_air_draft >= 0)
      extras += "<br>Air draft: " + e.max_air_draft.toFixed(1) + " m";
    if (e.min_width != null && e.min_width >= 0)
      extras += "<br>Width: " + e.min_width.toFixed(1) + " m";
    return (
      "Edge " +
      e.source +
      " – " +
      e.target +
      " " +
      dir +
      "<br>Distance: " +
      dist +
      "<br>Depth: " +
      depthStr +
      extras +
      "<br>Preference: " +
      costPresetLabel(e.cost_factor)
    );
  }

  function fetchGraphNodes() {
    if (!graphVisible) return;
    graphLayer.clearLayers();
    logDebug("GRAPH", graphNodesUrl());
    fetch(graphNodesUrl())
      .then((r) => {
        logDebug("GRAPH", graphNodesUrl(), undefined, r);
        return r.ok ? r.json() : null;
      })
      .then((data) => {
        if (!data || !data.nodes) return;
        for (const n of data.nodes) {
          const isOverlay = n.region_id === 0 && state.editMode;
          // min_depth_known separates a real reading from "no data". It
          // matters for negatives: on schema_version >= 2 data a negative
          // depth is a charted drying height, and grey would read as "the
          // survey is silent here" when the survey is in fact saying the
          // bank dries. Grey is kept for genuinely unknown depths, and a
          // known drying height takes the shallowest colour there is.
          const depthKnown =
            n.min_depth_known != null ? n.min_depth_known : n.min_depth >= 0;
          const color = isOverlay
            ? "#8b5cf6"
            : !depthKnown
              ? "#888888"
              : n.min_depth > 2
                ? "#3b8fd4"
                : n.min_depth >= 1.2
                  ? "#eab308"
                  : "#ef4444";
          const radius =
            n.resolution > 0
              ? Math.max(3, Math.min(8, n.resolution * 1000))
              : 5;
          const marker = isOverlay
            ? L.marker([n.lat, n.lon], {
                icon: L.divIcon({
                  className: "",
                  html: '<div style="width:18px;height:18px;background:#8b5cf6;border:2px solid #fff;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:9px;font-weight:700;color:#fff;box-shadow:0 1px 4px rgba(0,0,0,.5)">O</div>',
                  iconSize: [18, 18],
                  iconAnchor: [9, 9],
                }),
              })
            : L.circleMarker([n.lat, n.lon], {
                radius,
                color,
                fillColor: color,
                fillOpacity: 0.6,
                weight: 1.5,
                opacity: 0.8,
              });
          marker.bindTooltip(nodeTooltipHtml(n, depthKnown), {
            direction: "top",
            offset: [0, -(radius + 4)],
          });
          if (state.editMode) {
            marker._nodeData = n;
            marker.on("click", function (e) {
              L.DomEvent.stopPropagation(e);
              if (state.editAddMode === "edge") {
                handleAddEdgeClick(n, marker);
              } else {
                selectNode(n, this);
              }
            });
          }
          marker.addTo(graphLayer);
        }
      })
      .catch(() => {});
  }

  function fetchEdges() {
    if (!edgesVisible) return;
    edgesLayer.clearLayers();
    logDebug("EDGES", graphEdgesUrl());
    fetch(graphEdgesUrl())
      .then((r) => {
        logDebug("EDGES", graphEdgesUrl(), undefined, r);
        return r.ok ? r.json() : null;
      })
      .then((data) => {
        if (!data || !data.edges) return;
        // Three independent visual channels, always on (no mode toggle):
        //  - color:   edge_kind_id (centerline/navmesh_boundary/lane/macro)
        //  - dash:    edge_type_id (coastal long-dot-long vs. inland solid)
        //  - opacity: traffic_mode (one-way edges more prominent)
        const KIND_COLORS = ["#22c55e", "#f59e0b", "#8b5cf6", "#ec4899"];
        // Long,dot,long — tuned to actually read at debug-overlay opacity;
        // the original 10,3,2,3 was invisible at 0.35 opacity/weight 3 (short
        // segments blur out at low alpha, verified with pixel-level checks
        // against a live render, not just eyeballing).
        const COASTAL_DASH = "16,6,4,6";
        for (const e of data.edges) {
          const color = KIND_COLORS[e.edge_kind_id] || "#6d96c0";
          const dash = e.edge_type_id === 0 ? COASTAL_DASH : null;
          const opacity = e.traffic_mode !== 0 ? 0.85 : 0.6;
          const opts = { color, weight: 3, opacity, dashArray: dash };
          // Draw through the real curved geometry when the server sent one
          // (funnel-upgraded navmesh-boundary edges / anchor shortcuts) —
          // otherwise fall back to the straight source-target chord, same as
          // before. path_points is [lat,lon] source->target order, matching
          // Leaflet's own coordinate order, so no reordering is needed.
          const latlngs = [[e.source_lat, e.source_lon]];
          if (e.path_points && e.path_points.length)
            latlngs.push(...e.path_points);
          latlngs.push([e.target_lat, e.target_lon]);
          const line = L.polyline(latlngs, opts);
          line.bindTooltip(edgeTooltipHtml(e), { sticky: true });
          if (state.editMode) {
            line._edgeData = e;
            line.on("click", function (e) {
              L.DomEvent.stopPropagation(e);
              selectEdge(this._edgeData, this);
            });
          }
          line.addTo(edgesLayer);
        }
      })
      .catch(() => {});
  }

  // The routing database's POI model: 0 harbour, 1 lock, 2 bridge (wholes),
  // 5 lock_chamber and 6 bridge_span (parts, drawn with the lock / bridge
  // icon). Any other type is not drawn: it is skipped, never shown as a
  // harbour.
  const POI_TYPE_NAMES = {
    0: "harbour",
    1: "lock",
    2: "bridge",
    5: "lock",
    6: "bridge",
  };
  function poiTypeName(poi) {
    return POI_TYPE_NAMES[poi.typeId] || null;
  }

  /** Marker colour of an overhead power line (bridge POI of kind "cable"). */
  const CABLE_COLOR = "#64748b";

  /** Words for a structure kind that is not a bridge: "cable" is a power line,
   *  others are shown as the producer names them ("flood_barrier" → "flood
   *  barrier"). */
  function kindLabel(kind) {
    return kind === "cable" ? "power line" : String(kind).replace(/_/g, " ");
  }

  function poiIcon(type, props, size) {
    size = size || 22;
    if (type === "bridge") {
      // An overhead power line (`kind` "cable", sent by the server; absent
      // means a bridge) gets a pylon, whatever its subtype.
      if (props.kind === "cable") {
        return (
          '<svg width="' +
          size +
          '" height="' +
          size +
          '" viewBox="0 0 22 22"><polyline points="7,19 11,3 15,19" stroke="white" stroke-width="2" fill="none" stroke-linejoin="round" stroke-linecap="round"/><line x1="5" y1="7" x2="17" y2="7" stroke="white" stroke-width="2" stroke-linecap="round"/><line x1="8.7" y1="12.5" x2="13.3" y2="12.5" stroke="white" stroke-width="1.5" stroke-linecap="round"/><path d="M5 7 Q3 11 1 11 M17 7 Q19 11 21 11" stroke="white" stroke-width="1.2" fill="none" stroke-linecap="round"/></svg>'
        );
      }
      if (props.subtype === "opening") {
        return (
          '<svg width="' +
          size +
          '" height="' +
          size +
          '" viewBox="0 0 22 22"><line x1="3" y1="11" x2="7" y2="11" stroke="white" stroke-width="2" stroke-linecap="round"/><line x1="7" y1="11" x2="9.7" y2="3.5" stroke="white" stroke-width="2" stroke-linecap="round"/><line x1="15" y1="11" x2="19" y2="11" stroke="white" stroke-width="2" stroke-linecap="round"/><line x1="7" y1="11" x2="7" y2="18" stroke="white" stroke-width="2" stroke-linecap="round"/><line x1="15" y1="11" x2="15" y2="18" stroke="white" stroke-width="2" stroke-linecap="round"/></svg>'
        );
      }
      return (
        '<svg width="' +
        size +
        '" height="' +
        size +
        '" viewBox="0 0 22 22"><line x1="3" y1="11" x2="19" y2="11" stroke="white" stroke-width="2" stroke-linecap="round"/><line x1="7" y1="11" x2="7" y2="18" stroke="white" stroke-width="2" stroke-linecap="round"/><line x1="15" y1="11" x2="15" y2="18" stroke="white" stroke-width="2" stroke-linecap="round"/></svg>'
      );
    }
    if (type === "lock") {
      return (
        '<svg width="' +
        size +
        '" height="' +
        size +
        '" viewBox="0 0 22 22"><line x1="3" y1="8" x2="3" y2="18" stroke="white" stroke-width="2" stroke-linecap="round"/><line x1="3" y1="18" x2="19" y2="18" stroke="white" stroke-width="2" stroke-linecap="round"/><line x1="19" y1="8" x2="19" y2="18" stroke="white" stroke-width="2" stroke-linecap="round"/><polyline points="8,14 11,16 14,14" stroke="white" stroke-width="1.5" fill="none" stroke-linejoin="round"/><line x1="11" y1="14" x2="11" y2="10" stroke="white" stroke-width="1.5" stroke-linecap="round"/></svg>'
      );
    }
    return { harbour: "⚓", fairway: "⛵", waterway: "💧" }[type] || "📍";
  }

  /**
   * Reload the POI markers for the current map view, when the POI layer is on.
   * Bridges are coloured and labelled by span: a fixed span with its clearance,
   * an opening span with its closed clearance when the database gives one.
   */
  function fetchPois() {
    if (!poiVisible) return;
    poiLayer.clearLayers();
    logDebug("POIS", poisUrl());
    fetch(poisUrl())
      .then((r) => {
        logDebug("POIS", poisUrl(), undefined, r);
        return r.ok ? r.json() : null;
      })
      .then((data) => {
        if (!data || !data.pois) return;
        const subtypeColor = {
          bridge: { opening: "#22c55e", fixed: "#ef4444" },
        };
        const typeColor = {
          harbour: "#3b8fd4",
          lock: "#f59e0b",
          bridge: "#ef4444",
          fairway: "#8b5cf6",
          waterway: "#14b8a6",
        };
        for (const p of data.pois) {
          const props = p.properties || {};
          // Display facts (height, kind, ...) come as `info`, never from
          // `properties`.
          const info = p.info || {};
          const t = poiTypeName(p);
          if (!t) continue;
          // The structure kind of a span (server-resolved, whole's if the
          // span has none); absent means a bridge.
          const kind = p.kind;
          const subtypeColors = subtypeColor[t];
          let color =
            t === "bridge" && kind === "cable"
              ? CABLE_COLOR
              : subtypeColors && props.subtype
                ? subtypeColors[props.subtype]
                : typeColor[t] || "#6d96c0";
          const iconHtml = poiIcon(t, { subtype: props.subtype, kind: kind });
          let label = p.displayName || p.name || "POI";
          if (t === "bridge") {
            if (kind && kind !== "bridge")
              label += " (" + kindLabel(kind) + ")";
            if (props.subtype === "fixed") {
              const hasHeight =
                typeof info.height === "number" && info.height < 999;
              // heightUnknown (server-resolved, the whole's if the span has
              // no flag): any height given is only an estimate.
              if (p.heightUnknown === true)
                label += hasHeight
                  ? " — ~" + info.height + "m"
                  : " — height unknown";
              else if (hasHeight) label += " — " + info.height + "m";
            } else if (props.subtype === "opening") {
              // Closed clearance: below it you need not wait for an opening.
              const ch = props.closed_height;
              label +=
                typeof ch === "number" && ch > 0 && ch < 999
                  ? " (opening, closed " + ch + "m)"
                  : " (opening)";
            }
          }
          const m = L.marker([p.lat, p.lon], {
            icon: L.divIcon({
              className: "",
              html:
                '<div style="font-size:14px;line-height:18px;text-align:center;background:' +
                color +
                ';color:#fff;width:22px;height:22px;border-radius:11px;display:flex;align-items:center;justify-content:center;border:2px solid #fff;box-shadow:0 1px 3px rgba(0,0,0,0.3)">' +
                iconHtml +
                "</div>",
              iconSize: [22, 22],
              iconAnchor: [11, 11],
            }),
          });
          // A string tooltip is HTML; the label is database text.
          m.bindTooltip(escapeHtml(label), {
            direction: "top",
            offset: [0, -12],
          });
          m.on("click", function (e) {
            // Without this, the click also bubbles to the map's own click
            // handler (map.on('click', ...)), which treats it as "place a
            // waypoint here" — running a route calculation while this
            // popup is also open.
            L.DomEvent.stopPropagation(e);
            // The bound tooltip (below) shows on hover and only hides on
            // mouseout — clicking without moving the cursor away (the
            // normal way to click something you're already hovering)
            // leaves it showing right on top of the popup this opens,
            // seen as two overlapping dialogs from one click.
            m.closeTooltip();
            const name = p.displayName || p.name || "POI";
            const lat = p.lat,
              lng = p.lon;
            const html =
              '<div style="font-size:12px;color:#ccc;padding:0 0 6px;border-bottom:1px solid rgba(79,148,212,0.2);margin-bottom:6px;text-align:center">' +
              name +
              "</div>" +
              '<div style="display:flex;gap:6px;justify-content:center">' +
              '<button class="poi-route-btn" data-action="from" style="font-size:11px;padding:3px 10px;background:#3b8fd4;color:#fff;border:none;border-radius:4px;cursor:pointer">Route from</button>' +
              '<button class="poi-route-btn" data-action="to" style="font-size:11px;padding:3px 10px;background:#22c55e;color:#fff;border:none;border-radius:4px;cursor:pointer">Route to</button>' +
              "</div>";
            const popup = L.popup({
              closeButton: true,
              className: "poi-popup",
              offset: [0, -10],
            })
              .setLatLng([lat, lng])
              .setContent(html)
              .openOn(map);
            // Delegate click on buttons
            L.DomEvent.on(popup.getElement(), "click", function (e) {
              const btn = e.target.closest(".poi-route-btn");
              if (!btn) return;
              const action = btn.getAttribute("data-action");
              const ll = L.latLng(lat, lng);
              if (action === "from") {
                state.startLatLng = ll;
                state.startPoiName = name;
                state.waypointNext = "dest";
              } else {
                state.destLatLng = ll;
                state.destPoiName = name;
                state.destMode = currentLegMode();
                state.waypointNext = "start";
              }
              pushHistory();
              applyWaypoints();
              map.closePopup();
            });
          });
          m.addTo(poiLayer);
        }
      })
      .catch(() => {});
  }

  function fetchWaterways() {
    if (!waterwaysVisible) return;
    waterwaysLayer.clearLayers();
    fetch(waterwaysUrl())
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data || !data.features) return;
        L.geoJSON(data, {
          style: { color: "#f97316", weight: 2, opacity: 0.7 },
        }).addTo(waterwaysLayer);
      })
      .catch(() => {});
  }

  // Outline of each installed routing database's coverage — boundaryGeometry
  // when the DB has one (real coastline-hugging shape), else its bounding
  // box. Static per install (doesn't depend on the viewport), so fetched
  // once per toggle-on rather than on every pan/zoom like the other layers.
  function fetchCoverage() {
    if (!coverageVisible) return;
    coverageLayer.clearLayers();
    // Draw EVERY installed database's coverage, loaded or not, colouring by
    // load state so the operator can see what's available around them, not
    // only what happens to be in memory. /databases now returns one record
    // per installed DB carrying both its state and its rich metadata
    // (precise boundaryGeometry, name, country), so a single fetch is enough.
    fetch(databasesUrl())
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .catch(function () {
        return null;
      })
      .then(function (res) {
        const list = (res && res.databases) || [];
        list.forEach(function (db) {
          // A disabled database is never going to load, so showing its
          // coverage here would promise routing the engine cannot deliver.
          // The Data Manager is where switched-off regions belong.
          if (db.state === "disabled" || db.state === "unsupported") return;
          const loaded = db.state === "loaded";
          const style = loaded
            ? {
                color: "#22c55e",
                weight: 2,
                opacity: 0.9,
                fillColor: "#22c55e",
                fillOpacity: 0.1,
              }
            : {
                color: "#94a3b8",
                weight: 1.5,
                opacity: 0.75,
                fillColor: "#94a3b8",
                fillOpacity: 0.04,
                dashArray: "6,5",
              };
          let layer = null;
          if (db.boundaryGeometry) {
            layer = L.geoJSON(db.boundaryGeometry, { style: style });
          } else {
            const bb = db.coverage || db.boundingBox;
            if (bb)
              layer = L.rectangle(
                [
                  [bb.min_lat, bb.min_lon],
                  [bb.max_lat, bb.max_lon],
                ],
                style,
              );
          }
          if (!layer) return;
          const nm = db.name || db.filename || "Unknown";
          const label = escapeHtml(
            nm +
              (db.country ? " (" + db.country + ")" : "") +
              " — " +
              (loaded ? "loaded" : "not loaded"),
          );
          layer.bindTooltip(label, { sticky: true });
          layer.addTo(coverageLayer);
        });
      })
      .catch(() => {});
  }

  function tideStationIcon() {
    return L.divIcon({
      className: "",
      html: '<div style="font-size:12px;line-height:18px;text-align:center;background:#3b8fd4;color:#fff;width:18px;height:18px;border-radius:9px;display:flex;align-items:center;justify-content:center;border:2px solid #fff;box-shadow:0 1px 3px rgba(0,0,0,0.3)">〜</div>',
      iconSize: [18, 18],
      iconAnchor: [9, 9],
    });
  }

  // direction: degrees true (0 = north), speedKn: signed (+ = flood, − = ebb)
  // for station samples, an unsigned magnitude for GRIB grid samples (no
  // flood/ebb axis in gridded data — pass variant 'grid' for a neutral
  // color instead of the flood/ebb green/orange). The arrow rotates with
  // the flow direction; the speed label below it does not rotate. A white
  // outline keeps it readable on blue water.
  function currentArrowIcon(direction, speedKn, variant) {
    const len = Math.max(16, Math.min(36, 12 + Math.abs(speedKn) * 9));
    const color =
      variant === "grid"
        ? "#2563eb"
        : speedKn >= 0.05
          ? "#16a34a"
          : speedKn <= -0.05
            ? "#d97706"
            : "#64748b";
    return L.divIcon({
      className: "",
      html:
        '<div style="position:relative;width:' +
        len +
        "px;height:" +
        len +
        'px">' +
        '<div style="width:100%;height:100%;transform:rotate(' +
        direction +
        'deg)">' +
        '<svg width="100%" height="100%" viewBox="0 0 24 24">' +
        '<line x1="12" y1="22" x2="12" y2="6" stroke="#fff" stroke-width="5.5" stroke-linecap="round"/>' +
        '<polygon points="12,1 5.2,11.5 18.8,11.5" fill="#fff"/>' +
        '<line x1="12" y1="21" x2="12" y2="6" stroke="' +
        color +
        '" stroke-width="3" stroke-linecap="round"/>' +
        '<polygon points="12,2 6,11 18,11" fill="' +
        color +
        '"/>' +
        "</svg></div>" +
        '<div style="position:absolute;top:100%;left:50%;transform:translateX(-50%);font-size:10px;font-weight:600;color:' +
        color +
        ';text-shadow:0 1px 2px #fff,0 -1px 2px #fff,1px 0 2px #fff,-1px 0 2px #fff;white-space:nowrap">' +
        Math.abs(speedKn).toFixed(1) +
        " kn</div>" +
        "</div>",
      iconSize: [len, len],
      iconAnchor: [len / 2, len / 2],
    });
  }

  const p2 = (n) => String(n).padStart(2, "0");

  function clockStr(ms) {
    const d = new Date(ms);
    return p2(d.getHours()) + ":" + p2(d.getMinutes());
  }

  // '+2h15' / 'now' relative to the window start (the moment the 24h
  // timeline was fetched, i.e. when "Show tide/current stations" was
  // last (re-)enabled).
  function scrubOffsetStr(ms) {
    const deltaMin = Math.round((ms - stationsWindowStart) / 60000);
    return deltaMin === 0
      ? "now"
      : "+" + Math.floor(deltaMin / 60) + "h" + p2(deltaMin % 60);
  }

  // The scrubber window is at most 24h, so the scrubbed time is either the
  // same calendar day as "now" or the next one — never further out.
  function scrubDayLabel(ms) {
    const d = new Date(ms);
    const start = new Date(stationsWindowStart);
    const sameDay =
      d.getFullYear() === start.getFullYear() &&
      d.getMonth() === start.getMonth() &&
      d.getDate() === start.getDate();
    return sameDay ? "Today" : "Tomorrow";
  }

  // Builds the 24h ruler: one segment per real clock hour (the edge
  // segments are partial when stationsWindowStart isn't itself on the
  // hour), alternating shading for readability, every hour labeled (a
  // partial edge segment too narrow to hold text is skipped), a
  // highlighted divider where the window crosses midnight into the next
  // calendar day, and — right below that divider — a small date caption
  // (e.g. "Fri 4") so the day change is legible on the ruler itself, not
  // just in the pill.
  function buildHourTrack() {
    const track = document.getElementById("time-scrubber-hourbar");
    track.innerHTML = "";
    const totalMs = 24 * 3600000;
    const start = stationsWindowStart;
    const end = start + totalMs;

    const boundaries = [start];
    let t = new Date(start);
    t.setMinutes(0, 0, 0);
    t = t.getTime() + 3600000;
    while (t < end) {
      boundaries.push(t);
      t += 3600000;
    }
    boundaries.push(end);

    const dayLabelEl = document.getElementById("time-scrubber-daylabel");
    dayLabelEl.style.display = "none";

    for (let i = 0; i < boundaries.length - 1; i++) {
      const segStart = boundaries[i];
      const segEnd = boundaries[i + 1];
      const widthPct = ((segEnd - segStart) / totalMs) * 100;
      const hour = new Date(segStart).getHours();
      const isDayStart = i > 0 && hour === 0;
      const seg = document.createElement("div");
      // day-start gets a highlighted left edge (the one midnight crossing
      // possible in a 24h window) — the caption below spells out which day.
      seg.className =
        "ts-hour-seg" +
        (hour % 2 === 1 ? " odd" : "") +
        (isDayStart ? " day-start" : "");
      seg.style.width = widthPct + "%";
      if (widthPct > 2) {
        seg.textContent = p2(hour);
      }
      track.appendChild(seg);

      if (isDayStart) {
        dayLabelEl.style.display = "";
        dayLabelEl.style.left = ((segStart - start) / totalMs) * 100 + "%";
        dayLabelEl.textContent = new Date(segStart).toLocaleDateString(
          undefined,
          { weekday: "short", day: "numeric" },
        );
      }
    }
  }

  // Position the marker (thin line, free to touch the edges) and the pill
  // (wider — clamped in pixels so it can't spill past the ruler's own
  // bounds and overlap the play button when scrubbed all the way to "now").
  // Pill and marker both track the exact scrub position (center of the pill
  // = the marker's line, always — no edge-clamping). Clamping the pill to
  // stay fully inside the ruler made it "stick" with its edge pinned to the
  // start for the whole first stretch of the range instead of moving with
  // the drag. Overlapping the play button isn't a risk here: the button
  // sits in the ruler's own vertical band (margin-top:24px), while the pill
  // lives above it (top:0) — different rows, so the pill spilling slightly
  // past track-wrap's horizontal edge at the extremes doesn't reach it.
  function updateScrubberPosition(minutes) {
    const pct = (minutes / 1440) * 100;
    document.getElementById("time-scrubber-marker").style.left = pct + "%";
    document.getElementById("time-scrubber-pill").style.left = pct + "%";
  }

  // Hover card for tide-height stations: the next high/low waters.
  function tideTooltipHtml(name, extremes) {
    let html =
      '<div style="font-weight:600;margin-bottom:2px">' + name + "</div>";
    if (!extremes)
      return html + '<span style="color:#5f7a9a">Loading tide times…</span>';
    const now = Date.now();
    const next = extremes
      .filter((e) => new Date(e.time).getTime() > now)
      .slice(0, 4);
    if (next.length === 0)
      return html + '<span style="color:#5f7a9a">No tide data</span>';
    html += '<table style="border-collapse:collapse;font-size:11px">';
    for (const e of next) {
      const d = new Date(e.time);
      const relMin = Math.round((d.getTime() - now) / 60000);
      const sym = e.high ? "▲" : "▼";
      const col = e.high ? "#3b8fd4" : "#d97706";
      html +=
        "<tr>" +
        '<td style="color:' +
        col +
        ';font-weight:700;padding:0 4px 0 0">' +
        sym +
        "</td>" +
        '<td style="padding:0 8px 0 0">' +
        (e.high ? "High" : "Low") +
        "</td>" +
        '<td style="padding:0 8px 0 0">' +
        p2(d.getHours()) +
        ":" +
        p2(d.getMinutes()) +
        "</td>" +
        '<td style="padding:0 8px 0 0;text-align:right">' +
        e.level.toFixed(2) +
        " m</td>" +
        '<td style="color:#5f7a9a">in ' +
        Math.floor(relMin / 60) +
        "h" +
        p2(relMin % 60) +
        "</td>" +
        "</tr>";
    }
    html += "</table>";
    return html;
  }

  const COMPASS_16 =
    "N NNE NE ENE E ESE SE SSE S SSW SW WSW W WNW NW NNW".split(" ");

  /**
   * Shared hover card for current markers (UTCEF/harmonic stations and GRIB
   * grid points): a two-line card, title + time offset, then speed · set.
   * Pure formatting, no derivation.
   * @param {object} opts
   * @param {string} opts.title Station name or point label; a trailing
   *   "lat,lon" pair is dropped.
   * @param {number} opts.speedKn Shown as the server sends it: signed along
   *   the flood/ebb axis for harmonic stations (negative = ebb), a plain
   *   magnitude for UTCEF/GRIB.
   * @param {number|null} opts.direction The SET: degrees true the water flows
   *   TOWARDS (same as the arrow); null = slack / unknown.
   * @param {number} opts.timeMs Sample time, shown as an offset from now.
   * @returns {string} Tooltip HTML.
   */
  function currentTooltipHtml(opts) {
    const muted = "color:#5f7a9a";
    // Station names may carry a trailing "lat,lon" pair; drop it.
    let title = String(opts.title);
    const stripped = title.replace(
      /\s+-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?\s*$/,
      "",
    );
    if (stripped) title = stripped;
    let dirHtml;
    if (typeof opts.direction === "number") {
      const deg = Math.round(opts.direction) % 360;
      dirHtml =
        '<span style="display:inline-block;color:#2563eb;transform:rotate(' +
        deg +
        'deg)">▲</span> ' +
        deg +
        "° " +
        COMPASS_16[Math.round(deg / 22.5) % 16];
    } else {
      // No direction but still moving: the set is unknown, not slack.
      dirHtml =
        '<span style="' +
        muted +
        '">' +
        (Math.abs(opts.speedKn) >= 0.05 ? "direction unknown" : "slack") +
        "</span>";
    }
    // Inline SVG wave rather than a glyph: old plotter fonts may lack 〰.
    const waveIcon =
      '<svg width="14" height="8" viewBox="0 0 14 8" style="vertical-align:middle;margin-right:3px">' +
      '<path d="M1 4 Q4 0 7 4 T13 4" fill="none" stroke="#2563eb" stroke-width="1.6" stroke-linecap="round"/></svg>';
    const speedHtml =
      waveIcon +
      opts.speedKn.toFixed(1) +
      " kn" +
      (opts.speedKn < 0 ? ' <span style="' + muted + '">(ebb)</span>' : "");
    return (
      '<div style="font-weight:600">' +
      escapeHtml(title) +
      '<span style="font-weight:normal;margin-left:6px;' +
      muted +
      '">' +
      scrubOffsetStr(opts.timeMs) +
      "</span></div>" +
      '<div style="white-space:nowrap">' +
      speedHtml +
      '<span style="' +
      muted +
      '"> · </span>' +
      dirHtml +
      "</div>"
    );
  }

  /**
   * Move the station current arrows and their hover boxes to a scrubber
   * position, from each station's already-fetched 15-minute timeline.
   * @param {number} minutes Offset into the 24h window (scrubber value).
   */
  function updateStationMarkers(minutes) {
    const t = stationsWindowStart + minutes * 60000;
    document.getElementById("time-scrubber-pill").textContent =
      scrubDayLabel(t) + " · " + clockStr(t);
    updateScrubberPosition(minutes);
    const idx = Math.round(minutes / 15);
    for (const id in currentStationMarkers) {
      const entry = currentStationMarkers[id];
      const sample =
        entry.timeline[Math.max(0, Math.min(entry.timeline.length - 1, idx))];
      if (!sample) continue;
      // no direction (slack / unknown axis): neutral zero-speed arrow
      // rather than leaving the previous time step's icon in place.
      entry.marker.setIcon(
        sample.direction === null
          ? currentArrowIcon(0, 0)
          : currentArrowIcon(sample.direction, sample.speedKn),
      );
      entry.marker.setTooltipContent(
        currentTooltipHtml({
          title: entry.name,
          speedKn: sample.speedKn,
          direction: sample.direction,
          timeMs: new Date(sample.time).getTime(),
        }),
      );
    }
  }

  function fetchStations() {
    if (!stationsVisible) return;
    stationsLayer.clearLayers();
    for (const id in currentStationMarkers) delete currentStationMarkers[id];
    const center = map.getCenter();
    stationsWindowStart = Date.now();
    const windowEnd = stationsWindowStart + 24 * 3600000;
    buildHourTrack();
    updateScrubberPosition(
      Number(document.getElementById("time-scrubber").value),
    );

    fetch(tideStationsUrl(center.lat, center.lng))
      .then((r) => (r.ok ? r.json() : []))
      .then((stations) => {
        for (const s of stations || []) {
          if (typeof s.latitude !== "number" || typeof s.longitude !== "number")
            continue;
          const name = s.name || "Tide station";
          const m = L.marker([s.latitude, s.longitude], {
            icon: tideStationIcon(),
          })
            .bindTooltip(tideTooltipHtml(name, null), {
              direction: "top",
              offset: [0, -10],
            })
            .addTo(stationsLayer);
          let extremesRequested = false;
          m.on("mouseover", function () {
            if (extremesRequested) return;
            extremesRequested = true;
            // Note: signalk-tides ids contain a literal '/' (e.g. "ticon/…")
            // and its route only matches the raw, unencoded form.
            fetch("/signalk/v2/api/tides/stations/" + s.id + "/extremes")
              .then((r) => (r.ok ? r.json() : null))
              .then((d) => {
                if (d && d.extremes)
                  m.setTooltipContent(tideTooltipHtml(name, d.extremes));
                else extremesRequested = false;
              })
              .catch(() => {
                extremesRequested = false;
              });
          });
        }
      })
      .catch(() => {});

    fetch(currentStationsUrl())
      .then((r) => (r.ok ? r.json() : []))
      .then((stations) => {
        const vectorCapable = (stations || []).filter((s) => s.vectorCapable);
        vectorCapable.forEach((s) => {
          const marker = L.marker([s.latitude, s.longitude], {
            icon: currentArrowIcon(0, 0),
          })
            .bindTooltip(s.name, { direction: "top", offset: [0, -10] })
            .addTo(stationsLayer);
          currentStationMarkers[s.id] = { marker, name: s.name, timeline: [] };
          fetch(currentTimelineUrl(s.id, stationsWindowStart, windowEnd))
            .then((r) => (r.ok ? r.json() : null))
            .then((data) => {
              const entry = currentStationMarkers[s.id];
              if (!entry || !data || !data.timeline) return; // marker replaced by a newer fetch
              entry.timeline = data.timeline;
              updateStationMarkers(
                Number(document.getElementById("time-scrubber").value),
              );
            })
            .catch(() => {});
        });
      })
      .catch(() => {});

    fetchCurrentGrid();
  }

  // gridFetchToken guards against an in-flight request resolving out of
  // order (e.g. during playback) and drawing stale points over a newer
  // frame; hiding the overlay bumps it too.
  let gridFetchToken = 0;
  /**
   * Fetch the gridded current field (GRIB lattice plus stations, if the
   * currents plugin has them) over the viewport at the currently-scrubbed
   * time and redraw the grid arrows. Unlike station markers this has no
   * per-point timeline to interpolate locally — it's refetched on viewport
   * change, while dragging the scrubber (throttled, see scheduleGridFetch),
   * on scrubber release, and on every tick while playing. The previous
   * arrows stay up until the new frame arrives so the layer doesn't blink
   * while scrubbing.
   */
  function fetchCurrentGrid() {
    if (!stationsVisible) {
      currentGridLayer.clearLayers();
      return;
    }
    const minutes = Number(document.getElementById("time-scrubber").value);
    const t = (stationsWindowStart || Date.now()) + minutes * 60000;
    const token = ++gridFetchToken;
    fetch(currentGridUrl(t))
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (token !== gridFetchToken) return; // superseded by a newer request
        // no GRIB source configured, or 503/404: nothing to show
        if (!data || !data.points) {
          currentGridLayer.clearLayers();
          return;
        }
        currentGridLayer.clearLayers();
        for (const p of data.points) {
          L.marker([p.latitude, p.longitude], {
            icon: currentArrowIcon(p.direction, p.speedKn, "grid"),
          })
            .bindTooltip(
              currentTooltipHtml({
                // /grid mixes GRIB lattice points with stations
                title:
                  p.source === "grib"
                    ? "GRIB current"
                    : p.source === "utcef" || p.source === "station"
                      ? "Current station"
                      : "Current",
                speedKn: p.speedKn,
                direction: p.direction,
                timeMs: t,
              }),
              { direction: "top", offset: [0, -10] },
            )
            .addTo(currentGridLayer);
        }
      })
      .catch(() => {
        // Don't leave the previous time's arrows up as if they were current.
        if (token === gridFetchToken) currentGridLayer.clearLayers();
      });
  }

  const GRID_THROTTLE_MS = 250;
  let gridThrottleTimer = null;
  let gridLastFetch = 0;
  /**
   * Trailing throttle for fetchCurrentGrid while the scrubber is dragged:
   * at most one request per GRID_THROTTLE_MS, and the last position always
   * gets fetched (the trailing call), so the grid follows the slider live.
   */
  function scheduleGridFetch() {
    if (gridThrottleTimer) return; // a trailing call is already pending
    const wait = Math.max(0, gridLastFetch + GRID_THROTTLE_MS - Date.now());
    gridThrottleTimer = setTimeout(function () {
      gridThrottleTimer = null;
      gridLastFetch = Date.now();
      fetchCurrentGrid();
    }, wait);
  }
  /** Drop a pending throttled grid fetch; on release the caller fetches now. */
  function cancelScheduledGridFetch() {
    clearTimeout(gridThrottleTimer);
    gridThrottleTimer = null;
  }

  // Play/pause: steps the scrubber forward on a timer so set/drift can be
  // watched evolve over the 24h window instead of dragging by hand.
  const PLAY_STEP_MS = 600;
  let playTimer = null;
  function stopPlay() {
    if (!playTimer) return;
    clearInterval(playTimer);
    playTimer = null;
    const btn = document.getElementById("play-btn");
    btn.textContent = "▶";
    btn.title = "Play";
  }
  function togglePlay() {
    if (playTimer) {
      stopPlay();
      return;
    }
    const btn = document.getElementById("play-btn");
    btn.textContent = "⏸";
    btn.title = "Pause";
    const slider = document.getElementById("time-scrubber");
    playTimer = setInterval(function () {
      const step = Number(slider.step) || 15;
      const max = Number(slider.max);
      let v = Number(slider.value) + step;
      if (v > max) v = 0;
      slider.value = v;
      updateStationMarkers(v);
      fetchCurrentGrid();
    }, PLAY_STEP_MS);
  }
  document.getElementById("play-btn").addEventListener("click", togglePlay);

  document
    .getElementById("stations-cb")
    .addEventListener("change", function () {
      stationsVisible = this.checked;
      document.getElementById("time-scrubber-bar").style.display =
        stationsVisible ? "flex" : "none";
      if (stationsVisible) {
        document.getElementById("time-scrubber").value = 0;
        fetchStations();
      } else {
        stopPlay();
        stationsLayer.clearLayers();
        gridFetchToken++; // a grid reply still in flight must not redraw
        currentGridLayer.clearLayers();
        for (const id in currentStationMarkers)
          delete currentStationMarkers[id];
      }
    });

  // Keyboard path: the native input stays focusable (Tab + arrow keys)
  // and dispatches real input/change events when the browser itself
  // changes its value.
  document
    .getElementById("time-scrubber")
    .addEventListener("input", function () {
      stopPlay();
      updateStationMarkers(Number(this.value));
      scheduleGridFetch();
    });
  document
    .getElementById("time-scrubber")
    .addEventListener("change", function () {
      cancelScheduledGridFetch();
      fetchCurrentGrid();
    });

  // Keyboard-focus ring: the native input is visually hidden (opacity:0)
  // and its own focus outline doesn't line up with our custom ruler, so
  // draw a ring around the ruler itself instead when the input has focus.
  (function () {
    const input = document.getElementById("time-scrubber");
    const wrap = document.getElementById("time-scrubber-track-wrap");
    input.addEventListener("focus", function () {
      wrap.classList.add("focused");
    });
    input.addEventListener("blur", function () {
      wrap.classList.remove("focused");
    });
  })();

  // Pointer path: click-or-drag anywhere on the ruler to jump straight to
  // that time. The native input has pointer-events:none (see CSS) so this
  // is the only mouse/touch entry point — Pointer Events unify mouse,
  // touch and pen, and setPointerCapture keeps the drag tracking correctly
  // even if the pointer leaves the bar while held down.
  (function () {
    const hourbar = document.getElementById("time-scrubber-hourbar");
    const input = document.getElementById("time-scrubber");
    let dragging = false;

    function minutesFromClientX(clientX) {
      const rect = hourbar.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const step = Number(input.step) || 15;
      const max = Number(input.max);
      return Math.min(max, Math.round((frac * max) / step) * step);
    }

    /**
     * Set the scrubber from the hour bar: station arrows follow at once, the
     * grid through the throttle.
     * @param {number} minutes Offset into the 24h window.
     */
    function scrubTo(minutes) {
      input.value = minutes;
      updateStationMarkers(minutes);
      scheduleGridFetch();
    }

    hourbar.addEventListener("pointerdown", function (e) {
      e.preventDefault(); // stop the browser's default drag-to-select-text behavior
      dragging = true;
      stopPlay();
      input.focus();
      hourbar.setPointerCapture(e.pointerId);
      scrubTo(minutesFromClientX(e.clientX));
    });
    hourbar.addEventListener("pointermove", function (e) {
      if (!dragging) return;
      scrubTo(minutesFromClientX(e.clientX));
    });
    hourbar.addEventListener("pointerup", function (e) {
      if (!dragging) return;
      dragging = false;
      scrubTo(minutesFromClientX(e.clientX));
      cancelScheduledGridFetch();
      fetchCurrentGrid(); // commit, same as releasing the native slider
    });
  })();

  let moveTimer = null;
  map.on("moveend", function () {
    clearTimeout(moveTimer);
    moveTimer = setTimeout(function () {
      if (waterwaysVisible) fetchWaterways();
      if (graphVisible) fetchGraphNodes();
      if (edgesVisible) fetchEdges();
      if (poiVisible) fetchPois();
      if (stationsVisible) fetchStations();
    }, 400);
  });

  document.getElementById("graph-cb").addEventListener("change", function () {
    graphVisible = this.checked;
    if (graphVisible) fetchGraphNodes();
    else graphLayer.clearLayers();
  });
  document.getElementById("edges-cb").addEventListener("change", function () {
    edgesVisible = this.checked;
    if (edgesVisible) fetchEdges();
    else edgesLayer.clearLayers();
  });
  document.getElementById("poi-cb").addEventListener("change", function () {
    poiVisible = this.checked;
    if (poiVisible) fetchPois();
    else poiLayer.clearLayers();
  });
  document
    .getElementById("waterways-cb")
    .addEventListener("change", function () {
      waterwaysVisible = this.checked;
      if (waterwaysVisible) fetchWaterways();
      else waterwaysLayer.clearLayers();
    });
  document
    .getElementById("coverage-cb")
    .addEventListener("change", function () {
      coverageVisible = this.checked;
      if (coverageVisible) fetchCoverage();
      else coverageLayer.clearLayers();
    });

  document.getElementById("edit-cb").addEventListener("change", function () {
    state.editMode = this.checked;
    toggleEditMode(state.editMode);
  });

  // ---- Debug coordinate readout ----
  // Only relevant while "Debug logging" is on: a live cursor position + the
  // last-clicked position, in a corner overlay, so bug reports can quote
  // exact lat/lon for a problem spot.
  (function () {
    var overlay = document.getElementById("debug-coords-overlay");
    var curEl = document.getElementById("debug-coords-cur");
    var clickEl = document.getElementById("debug-coords-click");
    var copyBtn = document.getElementById("debug-coords-copy");
    var lastClicked = null; // {lat, lng} of the last map click while debug logging was on

    function fmt(latlng) {
      return latlng.lat.toFixed(5) + ", " + latlng.lng.toFixed(5);
    }

    function updateDebugCoordsVisibility() {
      overlay.classList.toggle("visible", isDebug());
    }

    // Passive listeners: never stopPropagation/preventDefault, so existing
    // map click handlers (start/dest/via, editor add-node, etc.) are unaffected.
    map.on("mousemove", function (e) {
      if (!isDebug()) return;
      curEl.textContent = "cur: " + fmt(e.latlng);
    });
    map.on("click", function (e) {
      if (!isDebug()) return;
      lastClicked = e.latlng;
      clickEl.textContent = "click: " + fmt(e.latlng);
    });

    copyBtn.addEventListener("click", function () {
      if (!lastClicked) return;
      var text = lastClicked.lat.toFixed(5) + ", " + lastClicked.lng.toFixed(5);
      var showCopied = function () {
        copyBtn.textContent = "✓";
        copyBtn.classList.add("copied");
        setTimeout(function () {
          copyBtn.textContent = "📋";
          copyBtn.classList.remove("copied");
        }, 1000);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(showCopied, function () {
          /* clipboard denied — no-op */
        });
      }
    });

    document
      .getElementById("debug-cb")
      .addEventListener("change", updateDebugCoordsVisibility);
    updateDebugCoordsVisibility();
  })();

  // ---- Graph Editor functions ----

  function toggleEditMode(enabled) {
    var panel = document.getElementById("editor-panel");
    if (enabled) {
      panel.style.display = "";
      document.getElementById("graph-cb").checked = true;
      graphVisible = true;
      document.getElementById("edges-cb").checked = true;
      edgesVisible = true;
      fetchOverlayStats();
      fetchGraphNodes();
      fetchEdges();
    } else {
      panel.style.display = "none";
      clearEditorSelection();
      if (state.editAddMode) {
        document.getElementById("editor-cancel-btn").style.display = "none";
        map.getContainer().style.cursor = "";
      }
      state.editAddMode = null;
      state.editAddSource = null;
      fetchGraphNodes();
      fetchEdges();
    }
  }

  function fetchOverlayStats() {
    fetch(getApiBase() + "/signalk/v1/api/router/graph/overlay/stats")
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (data) {
        if (!data) return;
        var parts = [];
        if (data.nodes > 0)
          parts.push(data.nodes + " node" + (data.nodes !== 1 ? "s" : ""));
        if (data.edges > 0)
          parts.push(data.edges + " edge" + (data.edges !== 1 ? "s" : ""));
        if (data.deletedNodes > 0)
          parts.push(
            data.deletedNodes +
              " deletion" +
              (data.deletedNodes !== 1 ? "s" : ""),
          );
        if (data.deletedEdges > 0)
          parts.push(
            data.deletedEdges +
              " hidden edge" +
              (data.deletedEdges !== 1 ? "s" : ""),
          );
        var el = document.getElementById("editor-overlay-stats");
        el.textContent =
          parts.length > 0 ? "· " + parts.join(" · ") : "· no edits yet";
        // Show repair button if hidden edges exist
        var repairEl = document.getElementById("editor-repair-btn");
        if (!repairEl) {
          repairEl = document.createElement("button");
          repairEl.id = "editor-repair-btn";
          repairEl.title =
            "Restore hidden edges so routing can use all your drawn edges";
          repairEl.style.cssText =
            "margin-top:6px;width:100%;padding:5px;background:rgba(239,68,68,0.15);border:1px solid rgba(239,68,68,0.4);border-radius:4px;color:#fca5a5;cursor:pointer;font-size:11px;display:none";
          document.getElementById("editor-overlay-info").after(repairEl);
          repairEl.addEventListener("click", function () {
            repairEl.disabled = true;
            repairEl.textContent = "Restoring…";
            fetch(
              getApiBase() + "/signalk/v1/api/router/graph/overlay/repair",
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: "{}",
              },
            )
              .then(function (r) {
                return r.ok ? r.json() : Promise.reject(r);
              })
              .then(function (d) {
                repairEl.textContent =
                  "✓ Restored " + (d.restored || 0) + " edge(s)";
                repairEl.style.color = "#4ade80";
                fetchEdges();
                fetchOverlayStats();
              })
              .catch(function () {
                repairEl.textContent = "✗ Repair failed";
                repairEl.disabled = false;
              });
          });
        }
        repairEl.style.display = data.deletedEdges > 0 ? "" : "none";
        repairEl.textContent =
          "⚠ " +
          data.deletedEdges +
          " hidden edge" +
          (data.deletedEdges !== 1 ? "s" : "") +
          " — click to restore for routing";
        repairEl.disabled = false;
      })
      .catch(function () {});
  }

  function clearEditorSelection() {
    if (state.selectedLayer) {
      if (state.selectedLayer.setStyle && state.selectedLayer._editOrigStyle) {
        state.selectedLayer.setStyle(state.selectedLayer._editOrigStyle);
      } else if (
        state.selectedLayer.setIcon &&
        state.selectedLayer._editOrigIcon
      ) {
        state.selectedLayer.setIcon(state.selectedLayer._editOrigIcon);
      }
    }
    state.selectedLayer = null;
    state.selectedItem = null;
    // Reset any pending delete confirm
    state.deleteConfirmPending = false;
    clearTimeout(state.deleteConfirmTimer);
    var tb = document.getElementById("editor-trash-btn");
    if (tb) {
      tb.classList.remove("confirm");
      tb.title = "Delete (click twice to confirm)";
    }
    document.getElementById("editor-props").style.display = "none";
    setEditorStatus("");
  }

  function setEditorStatus(msg, flash) {
    var el = document.getElementById("editor-status");
    el.className = flash ? "editor-saved" : "";
    el.textContent = msg || "\u2014";
    if (flash) {
      setTimeout(function () {
        if (el) {
          el.className = "";
          el.textContent = "\u2014";
        }
      }, 1500);
    }
  }

  // Map a cost_factor number to the nearest named preset value
  var COST_PRESETS = [
    { value: 0.8, label: "\u2605 Preferred (fairway)" },
    { value: 1.2, label: "\u25cb Normal water" },
    { value: 5.0, label: "\u26a0 Avoid if possible" },
    { value: 999, label: "\u26d4 Block (impassable)" },
  ];
  function costPresetOptions(current) {
    var val = current != null ? current : 1.2;
    var matched = COST_PRESETS.some(function (p) {
      return Math.abs(p.value - val) < 0.01;
    });
    var html = COST_PRESETS.map(function (p) {
      var sel = Math.abs(p.value - val) < 0.01 ? " selected" : "";
      return (
        '<option value="' + p.value + '"' + sel + ">" + p.label + "</option>"
      );
    }).join("");
    if (!matched) {
      html =
        '<option value="' +
        val +
        '" selected>Custom (' +
        val +
        ")</option>" +
        html;
    }
    return html;
  }

  // Same nearest-preset lookup as costPresetOptions, but for a plain label
  // (used in the edge hover tooltip, where a <select> would be wrong).
  function costPresetLabel(current) {
    var val = current != null ? current : 1.2;
    var preset = COST_PRESETS.find(function (p) {
      return Math.abs(p.value - val) < 0.01;
    });
    return preset ? preset.label : "Custom (" + val + ")";
  }

  function attachAutoSave(form) {
    form
      .querySelectorAll("input:not([readonly]), select")
      .forEach(function (el) {
        el.addEventListener("change", saveEditedItem);
      });
  }

  function selectNode(nodeData, layer) {
    clearEditorSelection();
    state.selectedItem = { type: "node", data: nodeData };
    state.selectedLayer = layer;
    if (layer && layer.setStyle) {
      layer._editOrigStyle = {
        color: layer.options.color,
        fillColor: layer.options.fillColor,
        weight: layer.options.weight,
        radius: layer.options.radius,
      };
      layer.setStyle({
        color: "#f59e0b",
        fillColor: "#f59e0b",
        weight: 2,
        radius: layer.options.radius + 2,
      });
    } else if (layer && layer.setIcon) {
      layer._editOrigIcon = layer.options.icon;
      layer.setIcon(
        L.divIcon({
          className: "",
          html: '<div style="width:18px;height:18px;background:#f59e0b;border:2px solid #fff;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:9px;font-weight:700;color:#fff;box-shadow:0 1px 4px rgba(0,0,0,.5)">O</div>',
          iconSize: [18, 18],
          iconAnchor: [9, 9],
        }),
      );
    }
    // Human-readable header: coordinates not internal ID
    var lat = nodeData.lat,
      lon = nodeData.lon || nodeData.lng;
    document.getElementById("editor-props-title").textContent =
      "\ud83d\udccd " +
      Math.abs(lat).toFixed(4) +
      "\u00b0" +
      (lat >= 0 ? "N" : "S") +
      " \u00b7 " +
      Math.abs(lon).toFixed(4) +
      "\u00b0" +
      (lon >= 0 ? "E" : "W");
    var form = document.getElementById("editor-props-form");
    var isOverlayNode = nodeData.region_id === 0;
    // #6: no Resolution field; #5: coords as read-only info line
    // Blank means genuinely unknown, so it has to be decided by the flag and
    // not by the sign: a known drying height is negative and must show its
    // value, or opening this form and saving would quietly overwrite a real
    // charted depth with nothing.
    var nodeDepthKnown =
      nodeData.min_depth_known != null
        ? nodeData.min_depth_known
        : nodeData.min_depth != null && nodeData.min_depth >= 0;
    form.innerHTML =
      "<label>Water depth (m)</label>" +
      '<input id="edit-node-depth" type="number" step="0.1" value="' +
      (nodeDepthKnown && nodeData.min_depth != null ? nodeData.min_depth : "") +
      '" placeholder="unknown" />' +
      '<div style="display:flex;gap:8px;margin-top:6px">' +
      '<div style="flex:1"><label style="color:#4a6a8a">Latitude</label><input type="text" value="' +
      lat.toFixed(5) +
      '" readonly /></div>' +
      '<div style="flex:1"><label style="color:#4a6a8a">Longitude</label><input type="text" value="' +
      lon.toFixed(5) +
      '" readonly /></div>' +
      "</div>" +
      (isOverlayNode
        ? '<button id="editor-connect-btn" style="margin-top:8px;width:100%;padding:5px;background:rgba(139,92,246,0.15);border:1px solid rgba(139,92,246,0.4);border-radius:4px;color:#c4b5fd;cursor:pointer;font-size:11px">⚡ Connect to nearest graph nodes</button>'
        : "");
    document.getElementById("editor-props").style.display = "";
    attachAutoSave(form);
    if (isOverlayNode) {
      document
        .getElementById("editor-connect-btn")
        .addEventListener("click", function () {
          var btn = this;
          btn.disabled = true;
          btn.textContent = "Connecting…";
          // Re-POST the node to trigger auto-connect logic on the backend
          fetch(
            getApiBase() + "/signalk/v1/api/router/graph/nodes/" + nodeData.id,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                dbIndex: 0,
                lat: lat,
                lon: lon,
                node_depth:
                  nodeData.node_depth != null ? nodeData.node_depth : -1,
                resolution:
                  nodeData.resolution != null ? nodeData.resolution : 0,
              }),
            },
          )
            .then(function (r) {
              return r.ok ? r.json() : Promise.reject(r);
            })
            .then(function (data) {
              var n = data && data.autoConnected ? data.autoConnected : 0;
              var sk =
                data && data.autoConnectSkipped ? data.autoConnectSkipped : 0;
              btn.textContent =
                n > 0
                  ? "✓ Connected to " +
                    n +
                    " nodes" +
                    (sk ? " (" + sk + " skipped: land in the way)" : "")
                  : sk
                    ? "⚠ " +
                      sk +
                      " candidate(s) cross land — add edges manually"
                    : "⚠ No nearby graph nodes found";
              btn.style.color = n > 0 ? "#4ade80" : "#fbbf24";
              fetchEdges();
              fetchOverlayStats();
            })
            .catch(function () {
              btn.textContent = "✗ Connection failed";
              btn.style.color = "#ef4444";
              btn.disabled = false;
            });
        });
    }
    setEditorStatus("");
  }

  function selectEdge(edgeData, layer) {
    clearEditorSelection();
    state.selectedItem = { type: "edge", data: edgeData };
    state.selectedLayer = layer;
    if (layer && layer.setStyle) {
      layer._editOrigStyle = {
        color: layer.options.color,
        weight: layer.options.weight,
        opacity: layer.options.opacity,
        dashArray: layer.options.dashArray,
      };
      layer.setStyle({
        color: "#f59e0b",
        weight: 3,
        opacity: 0.9,
        dashArray: null,
      });
    }
    // #5: human header \u2014 distance + direction symbol
    var dist =
      edgeData.distance != null
        ? Math.round(edgeData.distance) + "\u202fm"
        : "?m";
    var dirSymbol =
      edgeData.traffic_mode === 1
        ? "\u2192"
        : edgeData.traffic_mode === 2
          ? "\u2190"
          : "\u2194";
    document.getElementById("editor-props-title").textContent =
      "\u2015 Edge \u00b7 " + dist + " " + dirSymbol;
    var form = document.getElementById("editor-props-form");
    // #7: distance read-only; #12: arrow labels; #8: cost presets; two-column rows
    form.innerHTML =
      // Distance \u2014 informational only (#7)
      '<label style="color:#4a6a8a">Distance (computed)</label>' +
      '<input type="text" value="' +
      (edgeData.distance != null
        ? Math.round(edgeData.distance) + " m"
        : "unknown") +
      '" readonly />' +
      // Depth + Air Draft on one row (#9)
      '<div class="editor-form-row" style="margin-top:4px">' +
      '<div><label>Min Depth (m)</label><input id="edit-edge-depth" type="number" step="0.1" value="' +
      (edgeData.min_depth != null ? edgeData.min_depth : "") +
      '" placeholder="-1" /></div>' +
      '<div><label>Max Air Draft (m)</label><input id="edit-edge-air" type="number" step="0.1" value="' +
      (edgeData.max_air_draft != null ? edgeData.max_air_draft : "") +
      '" placeholder="-1" /></div>' +
      "</div>" +
      // Width + Traffic on one row (#9, #12)
      '<div class="editor-form-row" style="margin-top:4px">' +
      '<div><label>Min Width (m)</label><input id="edit-edge-width" type="number" step="0.1" value="' +
      (edgeData.min_width != null ? edgeData.min_width : "") +
      '" placeholder="-1" /></div>' +
      "<div><label>Direction</label>" +
      '<select id="edit-edge-traffic">' +
      '<option value="0"' +
      (edgeData.traffic_mode === 0 ? " selected" : "") +
      ">\u2194 Two-way</option>" +
      '<option value="1"' +
      (edgeData.traffic_mode === 1 ? " selected" : "") +
      ">\u2192 One direction</option>" +
      '<option value="2"' +
      (edgeData.traffic_mode === 2 ? " selected" : "") +
      ">\u2190 Reverse only</option>" +
      "</select>" +
      "</div>" +
      "</div>" +
      // Cost preset (#8)
      '<label style="margin-top:4px">Routing preference</label>' +
      '<select id="edit-edge-cost">' +
      costPresetOptions(edgeData.cost_factor) +
      "</select>";
    document.getElementById("editor-props").style.display = "";
    attachAutoSave(form);
    setEditorStatus("");
  }

  function editorFetchError(r, label) {
    if (r && r.status === 401) {
      setEditorStatus("Login required — please log into the Signal K admin UI");
    } else {
      setEditorStatus(label + " failed");
    }
  }

  function saveEditedItem() {
    var item = state.selectedItem;
    if (!item) return;
    if (item.type === "node") {
      var depthEl = document.getElementById("edit-node-depth");
      if (!depthEl) return;
      var depth = parseFloat(depthEl.value);
      fetch(
        getApiBase() + "/signalk/v1/api/router/graph/nodes/" + item.data.id,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            dbIndex: 0,
            node_depth: isNaN(depth) ? -1 : depth,
            resolution: item.data.resolution || 0,
          }),
        },
      )
        .then(function (r) {
          return r.ok ? r.json() : Promise.reject(r);
        })
        .then(function () {
          item.data.min_depth = isNaN(depth) ? -1 : depth;
          setEditorStatus("✓ Saved", true);
          fetchGraphNodes();
        })
        .catch(function (r) {
          editorFetchError(r, "Save");
        });
    } else if (item.type === "edge") {
      var depthE = parseFloat(document.getElementById("edit-edge-depth").value);
      var airE = parseFloat(document.getElementById("edit-edge-air").value);
      var widthE = parseFloat(document.getElementById("edit-edge-width").value);
      var body = {
        dbIndex: 0,
        distance: item.data.distance || 0, // keep original computed distance
        min_depth: isNaN(depthE) ? -1 : depthE,
        max_air_draft: isNaN(airE) ? -1 : airE,
        min_width: isNaN(widthE) ? -1 : widthE,
        traffic_mode: parseInt(
          document.getElementById("edit-edge-traffic").value,
          10,
        ),
        cost_factor: parseFloat(
          document.getElementById("edit-edge-cost").value,
        ),
      };
      fetch(
        getApiBase() +
          "/signalk/v1/api/router/graph/edges/" +
          item.data.source +
          "/" +
          item.data.target,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      )
        .then(function (r) {
          return r.ok ? r.json() : Promise.reject(r);
        })
        .then(function () {
          Object.assign(item.data, body);
          // Update header direction symbol live
          var dirSymbol =
            body.traffic_mode === 1 ? "→" : body.traffic_mode === 2 ? "←" : "↔";
          var dist =
            item.data.distance != null
              ? Math.round(item.data.distance) + " m"
              : "?m";
          var titleEl = document.getElementById("editor-props-title");
          if (titleEl)
            titleEl.textContent = "― Edge · " + dist + " " + dirSymbol;
          setEditorStatus("✓ Saved", true);
          fetchEdges();
        })
        .catch(function (r) {
          editorFetchError(r, "Save");
        });
    }
  }

  function deleteEditedItem() {
    var item = state.selectedItem;
    if (!item) return;
    if (item.type === "node") {
      fetch(
        getApiBase() +
          "/signalk/v1/api/router/graph/nodes/" +
          item.data.id +
          "/delete",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ dbIndex: 0 }),
        },
      )
        .then(function (r) {
          return r.ok ? r.json() : Promise.reject(r);
        })
        .then(function () {
          clearEditorSelection();
          setEditorStatus("Node deleted");
          fetchGraphNodes();
          fetchEdges();
          fetchOverlayStats();
        })
        .catch(function (r) {
          editorFetchError(r, "Delete");
        });
    } else if (item.type === "edge") {
      fetch(
        getApiBase() +
          "/signalk/v1/api/router/graph/edges/" +
          item.data.source +
          "/" +
          item.data.target +
          "/delete",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ dbIndex: 0 }),
        },
      )
        .then(function (r) {
          return r.ok ? r.json() : Promise.reject(r);
        })
        .then(function () {
          clearEditorSelection();
          setEditorStatus("Edge deleted");
          fetchEdges();
          fetchOverlayStats();
        })
        .catch(function (r) {
          editorFetchError(r, "Delete");
        });
    }
  }

  function startAddNode() {
    clearEditorSelection();
    state.editAddMode = "node";
    document.getElementById("editor-cancel-btn").style.display = "";
    map.getContainer().classList.add("editor-cursor-place");
    setEditorStatus("Click map to place node — Cancel or Esc to stop");
  }

  function startAddEdge() {
    clearEditorSelection();
    state.editAddMode = "edge";
    state.editAddSource = null;
    document.getElementById("editor-cancel-btn").style.display = "";
    map.getContainer().classList.add("editor-cursor-place");
    setEditorStatus("Click a source node on the map");
  }

  function cancelAddMode() {
    state.editAddMode = null;
    state.editAddSource = null;
    document.getElementById("editor-cancel-btn").style.display = "none";
    map
      .getContainer()
      .classList.remove("editor-cursor-place", "editor-cursor-target");
    setEditorStatus("");
  }

  function handleAddEdgeClick(nodeData, layer) {
    if (!state.editAddSource) {
      state.editAddSource = nodeData.id;
      var srcLat = nodeData.lat.toFixed(3),
        srcLon = (nodeData.lon || nodeData.lng).toFixed(3);
      setEditorStatus(
        "From (" + srcLat + ", " + srcLon + ") — now click target node",
      );
      map.getContainer().classList.remove("editor-cursor-place");
      map.getContainer().classList.add("editor-cursor-target");
      if (layer && layer.setStyle) {
        layer._editOrigStyle = {
          color: layer.options.color,
          fillColor: layer.options.fillColor,
          weight: layer.options.weight,
          radius: layer.options.radius,
        };
        layer.setStyle({
          color: "#f59e0b",
          fillColor: "#f59e0b",
          weight: 2,
          radius: layer.options.radius + 2,
        });
        state.selectedLayer = layer;
      }
    } else {
      var sourceId = state.editAddSource;
      var targetId = nodeData.id;
      if (sourceId === targetId) {
        setEditorStatus("Source and target must be different");
        return;
      }
      if (
        state.selectedLayer &&
        state.selectedLayer.setStyle &&
        state.selectedLayer._editOrigStyle
      ) {
        state.selectedLayer.setStyle(state.selectedLayer._editOrigStyle);
        state.selectedLayer = null;
      }
      fetch(
        getApiBase() +
          "/signalk/v1/api/router/graph/edges/" +
          sourceId +
          "/" +
          targetId,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            dbIndex: 0,
            distance: 0,
            min_depth: -1,
            max_air_draft: -1,
            min_width: -1,
            cost_factor: 1.2,
            distance_to_land: 0,
            edge_type_id: 0,
            traffic_mode: 0,
          }),
        },
      )
        .then(function (r) {
          return r.ok ? r.json() : Promise.reject(r);
        })
        .then(function () {
          setEditorStatus("Edge added \u2014 click next source node");
          state.editAddSource = null;
          map.getContainer().classList.remove("editor-cursor-target");
          map.getContainer().classList.add("editor-cursor-place");
          fetchEdges();
          fetchOverlayStats();
        })
        .catch(function (r) {
          editorFetchError(r, "Add edge");
        });
    }
  }

  // Map click: add-node mode or set start/dest
  map.on("click", function (e) {
    if (state.editAddMode === "node") {
      clearPaneSelection();
      var lat = e.latlng.lat;
      var lon = e.latlng.lng;
      var latInt = Math.round(
        (Math.round(lat * 100000) / 100000 + 90) * 100000,
      );
      var lonInt = Math.round(
        (Math.round(lon * 100000) / 100000 + 180) * 100000,
      );
      var nodeId = 0 + latInt * 36000000 + lonInt;
      fetch(getApiBase() + "/signalk/v1/api/router/graph/nodes/" + nodeId, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          dbIndex: 0,
          lat: lat,
          lon: lon,
          node_depth: -1,
          resolution: 0,
        }),
      })
        .then(function (r) {
          return r.ok ? r.json() : Promise.reject(r);
        })
        .then(function (data) {
          var n = data && data.autoConnected ? data.autoConnected : 0;
          var sk =
            data && data.autoConnectSkipped ? data.autoConnectSkipped : 0;
          var conn =
            n > 0
              ? " (connected to " +
                n +
                " nearby nodes" +
                (sk ? ", " + sk + " skipped over land" : "") +
                ")"
              : sk
                ? " (" +
                  sk +
                  " nearby candidate(s) cross land — add edges manually)"
                : " (no nearby nodes to connect — add edges manually)";
          setEditorStatus("Node placed" + conn + " — click to place another");
          fetchGraphNodes();
          fetchOverlayStats();
        })
        .catch(function (r) {
          editorFetchError(r, "Add node");
        });
    } else {
      // A segment drag (item 1) or its trailing no-op click already handled
      // this gesture — don't also place a waypoint from the same click.
      if (suppressRouteClick) return;
      clearPaneSelection();
      var ll = e.latlng;
      // Shift+tap always adds a straight-line ("manual") leg, regardless of
      // the manual-mode toolbar toggle — a quick one-off without switching
      // modes and back.
      var mode =
        e.originalEvent && e.originalEvent.shiftKey
          ? "manual"
          : currentLegMode();
      if (!state.startLatLng) {
        state.startLatLng = ll;
        state.startPoiName = "";
        state.waypointNext = "dest";
        lookupNearestPoi(ll.lat, ll.lng, "start");
      } else if (!state.destLatLng) {
        state.destLatLng = ll;
        state.destPoiName = "";
        state.destMode = mode;
        state.waypointNext = "start";
        lookupNearestPoi(ll.lat, ll.lng, "dest");
      } else {
        state.viaPoints.push(ll);
        state.viaModes.push(mode);
        sortViasWithModes();
      }
      pushHistory();
      applyWaypoints();
    }
  });

  // Editor toolbar buttons
  document
    .getElementById("editor-add-node-btn")
    .addEventListener("click", startAddNode);
  document
    .getElementById("editor-add-edge-btn")
    .addEventListener("click", startAddEdge);
  document
    .getElementById("editor-cancel-btn")
    .addEventListener("click", cancelAddMode);

  // Trash icon: two-click confirm (#4)
  document
    .getElementById("editor-trash-btn")
    .addEventListener("click", function () {
      if (!state.selectedItem) return;
      if (state.deleteConfirmPending) {
        clearTimeout(state.deleteConfirmTimer);
        state.deleteConfirmPending = false;
        this.classList.remove("confirm");
        this.title = "Delete (click twice to confirm)";
        deleteEditedItem();
      } else {
        state.deleteConfirmPending = true;
        this.classList.add("confirm");
        this.title = "Click again to confirm delete";
        setEditorStatus("Click 🗑 again to confirm delete");
        var btn = this;
        state.deleteConfirmTimer = setTimeout(function () {
          state.deleteConfirmPending = false;
          btn.classList.remove("confirm");
          btn.title = "Delete (click twice to confirm)";
          setEditorStatus("");
        }, 2500);
      }
    });

  // Close icon: same deselect as Escape / a click on empty map, but visible —
  // and reachable on a touch screen, where neither of those is obvious.
  document
    .getElementById("editor-close-btn")
    .addEventListener("click", function () {
      clearEditorSelection();
    });

  // Map click: deselect when in edit mode and nothing else active (#2)
  map.on("click", function () {
    if (state.editMode && !state.editAddMode && state.selectedItem) {
      clearEditorSelection();
    }
  });

  // Keyboard shortcuts (#11)
  document.addEventListener("keydown", function (e) {
    var tag = document.activeElement ? document.activeElement.tagName : "";
    var inInput = tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA";
    if (e.key === "Escape") {
      if (state.editAddMode) {
        cancelAddMode();
      } else if (state.editMode && state.selectedItem) {
        clearEditorSelection();
      }
      if (state.selectedRange) clearPaneSelection();
    }
    if (
      (e.key === "Delete" || e.key === "Backspace") &&
      !inInput &&
      state.editMode &&
      state.selectedItem
    ) {
      e.preventDefault();
      document.getElementById("editor-trash-btn").click();
    }
    if (e.key === "Enter" && inInput && state.editMode && state.selectedItem) {
      document.activeElement.blur(); // blur triggers change → auto-save
    }
  });

  // Click on the drawn route inserts a via point at that spot (it sorts into
  // its position along the route). Suppressed right after a segment
  // mousedown/mouseup cycle on the grab line (drag inserts a via, a plain
  // press-release picks the section in the route pane) so the same gesture
  // isn't handled twice.
  routeLayers.on("click", function (e) {
    L.DomEvent.stopPropagation(e);
    if (suppressRouteClick) return;
    if (state.startLatLng && state.destLatLng) {
      addViaPoint(e.latlng, currentLegMode());
    }
  });

  const startIcon = L.divIcon({
    className: "",
    html: '<div style="width:32px;height:32px;background:#22c55e;border:3px solid #fff;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:14px;color:#fff;box-shadow:0 2px 6px rgba(0,0,0,.4)">S</div>',
    iconSize: [32, 32],
    iconAnchor: [16, 16],
  });
  const destIcon = L.divIcon({
    className: "",
    html: '<div style="width:32px;height:32px;background:#ef4444;border:3px solid #fff;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:14px;color:#fff;box-shadow:0 2px 6px rgba(0,0,0,.4)">E</div>',
    iconSize: [32, 32],
    iconAnchor: [16, 16],
  });
  // Via markers: purple circle for auto-routed legs, magenta diamond for
  // manual (hand-drawn straight) legs so the two are distinguishable at a glance.
  function makeViaIcon(n, isManual) {
    if (isManual) {
      return L.divIcon({
        className: "",
        html:
          '<div style="width:26px;height:26px;background:#d946ef;border:3px solid #fff;transform:rotate(45deg);border-radius:6px;display:flex;align-items:center;justify-content:center;box-shadow:0 2px 6px rgba(0,0,0,.4)">' +
          '<span style="transform:rotate(-45deg);font-weight:700;font-size:12px;color:#fff">' +
          n +
          "</span></div>",
        iconSize: [28, 28],
        iconAnchor: [14, 14],
      });
    }
    return L.divIcon({
      className: "",
      html:
        '<div style="width:28px;height:28px;background:#8b5cf6;border:3px solid #fff;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:12px;color:#fff;box-shadow:0 2px 6px rgba(0,0,0,.4)">' +
        n +
        "</div>",
      iconSize: [28, 28],
      iconAnchor: [14, 14],
    });
  }

  // ---- URL history dropdown ----
  const urlInput = document.getElementById("api-url");
  const urlHistoryEl = document.getElementById("url-history-list");

  function renderUrlHistory(filter) {
    const list = loadRecentUrls();
    const filtered = filter
      ? list.filter(
          (u) =>
            u !== urlInput.value &&
            u.toLowerCase().includes(filter.toLowerCase()),
        )
      : list.filter((u) => u !== urlInput.value);
    // Both positions need escaping, not just the attribute: a stored URL
    // containing < renders as markup in the element body. Now that escapeHtml
    // covers quotes it serves for both.
    urlHistoryEl.innerHTML = filtered
      .map(
        (u) =>
          `<div class="url-history-item" data-url="${escapeHtml(u)}">${escapeHtml(u)}</div>`,
      )
      .join("");
    if (filtered.length > 0) urlHistoryEl.classList.add("visible");
    else urlHistoryEl.classList.remove("visible");
  }

  function handleUrlChange() {
    const val = urlInput.value.trim();
    if (val) {
      saveRecentUrl(val);
    }
  }

  const initialUrls = loadRecentUrls();
  if (initialUrls.length > 0) {
    urlInput.value = initialUrls[0];
  } else if (PLUGIN_PATH) {
    urlInput.value = PLUGIN_PATH;
  }

  urlInput.addEventListener("focus", function () {
    const list = loadRecentUrls().filter((u) => u !== urlInput.value);
    if (list.length > 0) renderUrlHistory("");
  });
  urlInput.addEventListener("input", function () {
    if (this.value.trim()) renderUrlHistory(this.value);
    else urlHistoryEl.classList.remove("visible");
  });
  urlInput.addEventListener("blur", function () {
    setTimeout(() => urlHistoryEl.classList.remove("visible"), 180);
  });
  urlInput.addEventListener("change", handleUrlChange);
  urlInput.addEventListener("keydown", function (e) {
    if (e.key === "Enter") {
      handleUrlChange();
      this.blur();
    }
  });
  urlHistoryEl.addEventListener("click", function (e) {
    const item = e.target.closest(".url-history-item");
    if (item) {
      urlInput.value = item.dataset.url;
      urlHistoryEl.classList.remove("visible");
      handleUrlChange();
    }
  });

  // ---- connection + boat data ----
  const connDot = document.getElementById("conn-dot");
  const connBtn = document.getElementById("conn-btn");
  const boatInfo = document.getElementById("boat-info");
  let connected = false;

  function setConnected(yes) {
    connected = yes;
    connDot.className = "conn-dot " + (yes ? "conn-online" : "conn-offline");
    connBtn.textContent = yes ? "Connected" : "Connect";
    if (!yes) boatInfo.style.display = "none";
  }

  // URL + "/router/vessel"
  function vesselUrl() {
    return getApiBase() + "/signalk/v1/api/router/vessel";
  }
  // URL + "/signalk/v1/api/vessels/self"
  function skSelfUrl() {
    return getApiBase() + "/signalk/v1/api/vessels/self";
  }

  // Signal K's design.* paths are not scalars: design.draft's value is an
  // object ({maximum, minimum, current}), and a draft that was typed into a
  // settings form can arrive as the string "2". Forwarding either verbatim as
  // a routing override got the whole request rejected, so normalise here —
  // this is the one place the raw SK tree is read.
  function skMeters(v, depth = 0) {
    if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
    if (typeof v === "string") {
      const n = Number(v.trim());
      return v.trim() !== "" && Number.isFinite(n) ? n : undefined;
    }
    // Capped to match coerceVesselDimension's server-side limit (src/api.ts) —
    // SK deltas are JSON and can nest arbitrarily deep on the wire.
    if (v && typeof v === "object" && depth < 4) {
      // Early returns rather than ??, which needs Chrome 80. Same short-circuit:
      // v.maximum is only recursed into when v.value yielded nothing.
      const byValue = skMeters(v.value, depth + 1);
      if (byValue != null) return byValue;
      const byMax = skMeters(v.maximum, depth + 1);
      if (byMax != null) return byMax;
      return skMeters(v.current, depth + 1);
    }
    return undefined;
  }

  // Vessel-dimension overrides for a routing request. A dimension we don't
  // have as a number is left out entirely rather than sent as 0, so the server
  // routes against its own configured dimensions instead of against a boat
  // with no draft. The server warns instead of failing when an override is
  // unusable, but the warning belongs to genuinely broken clients, not to us.
  /**
   * Waiting times for this request. Sent every time rather than only when
   * edited: the server default and the value on screen would otherwise drift
   * apart the moment the plugin config changes under a page that is already
   * open, and the route would not match the number the user is looking at.
   * Until the config has loaded the fields are empty and nothing is sent, so
   * the server uses its own setting.
   */
  function waitOverrides() {
    const out = {};
    for (const [key, id] of [
      ["lockWaitMinutes", "lock-wait"],
      ["bridgeWaitMinutes", "bridge-wait"],
    ]) {
      const el = document.getElementById(id);
      const v = el ? parseFloat(el.value) : NaN;
      // 0 is a real answer ("never waits"), so test for a number, not truth.
      if (isFinite(v) && v >= 0) out[key] = v;
    }
    return out;
  }

  function vesselOverrides() {
    const out = {};
    for (const key of ["draft", "beam", "airDraft"]) {
      const v = skMeters(lastBoat ? lastBoat[key] : undefined);
      if (v !== undefined) out[key] = v;
    }
    return out;
  }

  function fetchBoatData(retryMs) {
    let draft, beam, airDraft;
    let lat, lng, sog, cog;

    const vUrl = vesselUrl(),
      sUrl = skSelfUrl();
    logDebug("BOAT", vUrl);
    logDebug("BOAT", sUrl);
    // Promise.allSettled is Chrome 76 and this was the only use, so reflecting
    // each promise by hand keeps the floor at 66. Same shape of result.
    const settle = (p) =>
      p.then(
        (value) => ({ status: "fulfilled", value: value }),
        (reason) => ({ status: "rejected", reason: reason }),
      );
    return Promise.all([
      settle(
        fetch(vUrl).then((r) => {
          logDebug("BOAT", vUrl, undefined, r);
          return r.ok ? r.json() : Promise.reject();
        }),
      ),
      settle(
        fetch(sUrl).then((r) => {
          logDebug("BOAT", sUrl, undefined, r);
          return r.ok ? r.json() : Promise.reject();
        }),
      ),
    ]).then(([vr, sr]) => {
      if (vr.status === "fulfilled") {
        draft = skMeters(vr.value.draft);
        beam = skMeters(vr.value.beam);
        airDraft = skMeters(vr.value.airDraft);
        var effectiveDraft = skMeters(vr.value.effectiveDraft);
        var effectiveBeam = skMeters(vr.value.effectiveBeam);
        var effectiveAirDraft = skMeters(vr.value.effectiveAirDraft);
      }
      if (sr.status === "fulfilled") {
        // Written out rather than with ?., which needs Chrome 80 — the floor
        // is browserslist in package.json. `!= null` is exactly what ?. tests.
        const sv = sr.value;
        const nav = sv != null ? sv.navigation : undefined;
        const design = sv != null ? sv.design : undefined;
        const pos = nav != null ? nav.position : undefined;
        if (pos && pos.value) {
          lat = pos.value.latitude;
          lng = pos.value.longitude;
        }
        if (!sog)
          sog =
            nav != null && nav.speedOverGround != null
              ? nav.speedOverGround.value
              : undefined;
        if (!cog)
          cog =
            nav != null && nav.courseOverGroundTrue != null
              ? nav.courseOverGroundTrue.value
              : undefined;
        // `||`, not `??`: the plugin reports 0 for a dimension it never got
        // from Signal K, and a 0 draft is not a dimension worth routing on.
        draft =
          draft ||
          skMeters(design != null ? design.draft : undefined) ||
          skMeters(nav != null ? nav.draft : undefined);
        beam = beam || skMeters(design != null ? design.beam : undefined);
        airDraft =
          airDraft || skMeters(design != null ? design.airHeight : undefined);
      }
      showBoatData(
        lat,
        lng,
        sog,
        cog,
        draft,
        beam,
        airDraft,
        effectiveDraft,
        effectiveBeam,
        effectiveAirDraft,
      );
      // Retry if vessel endpoint failed (engine not ready yet)
      if (vr.status === "rejected") {
        setTimeout(fetchBoatData, retryMs || 3000, 5000);
      }
    });
  }

  let lastBoat = {};
  let boatStartSet = false;
  function showBoatData(
    lat,
    lng,
    sog,
    cog,
    draft,
    beam,
    airDraft,
    effectiveDraft,
    effectiveBeam,
    effectiveAirDraft,
  ) {
    lastBoat = {
      lat,
      lng,
      sog,
      cog,
      draft,
      beam,
      airDraft,
      effectiveDraft,
      effectiveBeam,
      effectiveAirDraft,
    };
    // auto-set start from boat position on first successful fetch
    if (!boatStartSet && lat != null && lng != null) {
      boatStartSet = true;
      state.startLatLng = L.latLng(lat, lng);
      state.waypointNext = "dest";
      map.setView([lat, lng], map.getZoom());
      lookupNearestPoi(lat, lng, "start");
      pushHistory();
      applyWaypoints();
      showToast("Start set to vessel position", "success");
      // Re-check tide/departure-planner availability against the vessel's
      // real position: the connect-time check (doConnect()) fires before this
      // fetch resolves, so it runs against the map's placeholder default
      // center instead — hiding the whole tide panel whenever that
      // unrelated location happens to have no tide coverage.
      checkTidesStatus(lat, lng);
    }
    const fmt = (v, u) => (v != null ? v + (u ? " " + u : "") : "—");
    document.getElementById("boat-pos").querySelector(".value").textContent =
      lat != null && lng != null ? lat.toFixed(4) + ", " + lng.toFixed(4) : "—";
    document.getElementById("boat-draft").querySelector(".value").textContent =
      fmt(effectiveDraft != null ? effectiveDraft : draft, "m");
    document.getElementById("boat-beam").querySelector(".value").textContent =
      fmt(effectiveBeam != null ? effectiveBeam : beam, "m");
    document
      .getElementById("boat-airdraft")
      .querySelector(".value").textContent = fmt(
      effectiveAirDraft != null ? effectiveAirDraft : airDraft,
      "m",
    );
    boatInfo.style.display = "block";
  }

  function doConnect() {
    setConnected(false);

    // Probe /databases/status, NOT /stats. /stats answers 503 until a routing
    // graph is loaded, so on a fresh install with no database installed it can
    // never succeed: the retry loop below spun forever on "Waiting for
    // server...", checkDbStatus() was never reached, and the user was never
    // offered the Data Manager they needed in order to download anything.
    // /databases/status is deliberately built to always answer 200 with an
    // initError field (see handleDatabasesStatus) for exactly this purpose.
    const connectUrl = getApiBase() + "/signalk/v1/api/router/databases/status";
    var retryEl = document.getElementById("loading-retry");
    var subtitleEl = document.getElementById("loading-subtitle");
    var dotsEl = document.getElementById("loading-dots");
    var connRetry = 0;
    var connectOk = false;

    function tryConnect() {
      logDebug("CONNECT", connectUrl);
      fetch(connectUrl, { signal: AbortSignal.timeout(5000) })
        .then((r) => {
          logDebug("CONNECT", connectUrl, undefined, r);
          if (!r.ok) throw new Error("status " + r.status);
          connectOk = true;
          setConnected(true);
          showToast("Connected", "success");
          if (dotsEl) {
            dotsEl.className = "";
            dotsEl.textContent = "⏳";
          }
          if (retryEl) retryEl.classList.remove("visible");
          subtitleEl.textContent = "Checking routing data...";
          checkDbStatus();
          dbFetchUpdates();
          fetchBoatData();
          refreshChartList();
          const c = map.getCenter();
          checkTidesStatus(c.lat, c.lng);
        })
        .catch((err) => {
          if (connectOk) return; // Already connected, ignore late errors
          connRetry++;
          var delay = Math.min(1000 * connRetry, 4000);
          if (retryEl) {
            retryEl.textContent = "Connecting... (" + connRetry + ")";
            retryEl.classList.add("visible");
          }
          if (dotsEl) {
            dotsEl.className = "pulse";
            dotsEl.textContent = "⟳";
          }
          if (subtitleEl) subtitleEl.textContent = "Waiting for server...";
          setTimeout(tryConnect, delay);
        });
    }
    tryConnect();
  }

  function checkDbStatus() {
    var overlay = document.getElementById("loading-overlay");
    var dbsEl = document.getElementById("loading-dbs");
    var subtitleEl = document.getElementById("loading-subtitle");
    var retryEl = document.getElementById("loading-retry");
    var dotsEl = document.getElementById("loading-dots");
    var spinnerEl = document.getElementById("loading-spinner");
    var titleEl = document.getElementById("loading-title");
    var errorDetailEl = document.getElementById("loading-error-detail");
    var dismissBtn = document.getElementById("loading-dismiss");
    var retryCount = 0;
    var stopped = false;

    function stop() {
      stopped = true;
      overlay = null;
      dbsEl = null;
      subtitleEl = null;
      retryEl = null;
      dotsEl = null;
      spinnerEl = null;
      titleEl = null;
      errorDetailEl = null;
      dismissBtn = null;
    }

    function dismissOverlay() {
      var ov = document.getElementById("loading-overlay");
      if (ov) {
        ov.classList.add("hidden");
        setTimeout(function () {
          ov.style.display = "none";
        }, 500);
      }
      stop();
    }

    function showError(msg) {
      if (spinnerEl) spinnerEl.style.display = "none";
      if (dotsEl) {
        dotsEl.className = "";
        dotsEl.textContent = "";
      }
      if (titleEl) {
        titleEl.textContent = "Routing Data Error";
        titleEl.style.color = "#ef4444";
      }
      if (subtitleEl)
        subtitleEl.textContent =
          "The routing database failed to load. The map is still available.";
      if (dbsEl) dbsEl.textContent = "";
      if (retryEl) retryEl.classList.remove("visible");
      if (errorDetailEl && msg) {
        errorDetailEl.textContent = msg;
        errorDetailEl.style.display = "";
      }
      if (dismissBtn) {
        dismissBtn.textContent = "Continue without routing";
        dismissBtn.style.display = "";
        dismissBtn.onclick = dismissOverlay;
      }
      stopped = true; // stop polling
    }

    /**
     * Nothing installed yet — the only useful next action is downloading a
     * region, so go straight there rather than parking the user on an overlay
     * with a button they have to find first. This is the first-run path.
     */
    function jumpToDownloadManager() {
      stopped = true; // stop polling before the elements are released
      dismissOverlay();
      showToast(
        "No routing data installed yet — choose a region to download",
        "info",
      );
      // dmOpen is a hoisted declaration further down this same scope, and this
      // only runs once a fetch has resolved, so it is defined by now.
      dmOpen("available");
    }

    function poll() {
      if (stopped) return;
      fetch(getApiBase() + "/signalk/v1/api/router/databases/status", {
        signal: AbortSignal.timeout(5000),
      })
        .then(function (r) {
          return r.ok ? r.json() : null;
        })
        .then(function (status) {
          if (stopped) return;
          retryCount = 0;
          if (retryEl) retryEl.classList.remove("visible");
          if (dotsEl) {
            dotsEl.className = "";
            dotsEl.textContent = "⏳";
          }
          if (!status) {
            if (subtitleEl) subtitleEl.textContent = "Waiting for server...";
            retryAfter(1500);
            return;
          }
          // Init failed with a known error
          if (status.initError) {
            // "No .sqlite files found in routing data directory: ..." (and the
            // unreadable-directory variant) mean nothing is installed yet, which
            // is the normal first-run state rather than a failure.
            var err = status.initError.toLowerCase();
            var noDatabases =
              status.filenames &&
              status.filenames.length === 0 &&
              (err.includes("no .sqlite") ||
                err.includes("no routing") ||
                err.includes("cannot read routing data directory"));
            if (noDatabases) {
              jumpToDownloadManager();
              return;
            }
            showError(status.initError);
            return;
          }
          var loadedCount = (status.filenames && status.filenames.length) || 0;
          var availableCount = status.available || 0;
          // Everything installed but switched off is a state the user chose,
          // not an empty install — say so, or the only hint is a bare
          // "No databases found" that reads like the data went missing.
          var disabledCount = status.disabled || 0;
          var unsupportedCount = status.unsupported || 0;
          var allDisabled = availableCount === 0 && disabledCount > 0;
          if (dbsEl) {
            dbsEl.textContent =
              loadedCount > 0
                ? status.filenames.join(", ")
                : availableCount > 0
                  ? availableCount +
                    " region(s) available — none loaded yet (dynamic loading)"
                  : unsupportedCount > 0 && availableCount === 0
                    ? unsupportedCount +
                      " region(s) installed in an unsupported format — see Manage Routing Data"
                    : allDisabled
                      ? disabledCount +
                        " region(s) installed, all disabled — enable one in Manage Routing Data"
                      : "No databases found";
          }
          if (status.loaded) {
            if (subtitleEl)
              subtitleEl.textContent =
                loadedCount > 0
                  ? "Loaded " + loadedCount + " database(s)"
                  : availableCount > 0
                    ? availableCount +
                      " region(s) available — loading on demand"
                    : allDisabled
                      ? "All installed regions are disabled"
                      : "No databases installed";
            setTimeout(function () {
              if (overlay) overlay.classList.add("hidden");
              stop();
              setTimeout(function () {
                var ov = document.getElementById("loading-overlay");
                if (ov) ov.style.display = "none";
              }, 500);
            }, 800);
          } else if (
            !status.loaded &&
            loadedCount === 0 &&
            availableCount === 0 &&
            !allDisabled &&
            unsupportedCount === 0
          ) {
            // No databases at all — not an error, just an empty install.
            // An install whose regions are merely switched off is not empty,
            // and must not be sent off to download data it already has.
            jumpToDownloadManager();
          } else if (
            !status.loaded &&
            loadedCount === 0 &&
            availableCount === 0 &&
            unsupportedCount > 0
          ) {
            // Installed but in a format this version cannot read: not a fresh
            // install, and nothing will load. The Data Manager says why.
            if (subtitleEl)
              subtitleEl.textContent =
                unsupportedCount +
                " installed database(s) are in an unsupported format — see Manage Routing Data";
          } else {
            if (subtitleEl) subtitleEl.textContent = "Loading routing graph...";
            setTimeout(poll, 1000);
          }
        })
        .catch(function () {
          if (stopped) return;
          retryCount++;
          if (retryEl) {
            retryEl.textContent = "Retrying... (" + retryCount + ")";
            retryEl.classList.add("visible");
          }
          if (dotsEl) {
            dotsEl.className = "pulse";
            dotsEl.textContent = "⟳";
          }
          if (subtitleEl) subtitleEl.textContent = "Waiting for server...";
          retryAfter(1500);
        });
    }
    function retryAfter(ms) {
      if (stopped) return;
      var elapsed = 0;
      function tick() {
        if (stopped) return;
        if (elapsed >= ms) {
          poll();
          return;
        }
        elapsed += 250;
        if (dotsEl)
          dotsEl.textContent =
            "⟳ " + Math.ceil((ms - elapsed) / 100) / 10 + "s";
        setTimeout(tick, 250);
      }
      tick();
    }
    poll();
  }

  connBtn.addEventListener("click", doConnect);
  // re-connect when URL changes (Enter or blur)
  urlInput.addEventListener("change", function () {
    if (connected) doConnect();
  });

  // auto-connect on load
  setTimeout(doConnect, 500);
  fetchUnits();

  // ---- toast helper ----
  let toastTimer = null;
  function showToast(msg, type) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.className = "visible" + (type ? " " + type : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.className = "";
    }, 3500);
  }

  // ---- region-load watch ----
  //
  // A route request can trigger a region to be read into the graph before it
  // can be answered, and that read is inline: the request simply takes tens of
  // seconds with nothing to show for it. This watches for that and says which
  // region is being loaded, so the wait reads as work rather than as a hang.
  //
  // Poll timings come from measuring a real 56 MB region load: the server's
  // event loop is free for the first couple of seconds (a 100 ms poll is
  // answered on time) and then blocked solid for the last ~3.8s while the rows
  // are merged into the graph. So the first poll lands and tells us the region;
  // later ones may not be answered at all until the load finishes. The message
  // is therefore written to stay true while stale, and the spinner that carries
  // it animates in the browser, where nothing is blocked.
  /** Re-assert the toast periodically: showToast self-dismisses after 3.5s and
   *  a load outlasts that several times over. */
  function holdLoadToast(name) {
    showToast("Loading " + name + " — this can take a while", "");
  }

  function pollLoadStatus(onLoading) {
    fetch(getApiBase() + "/signalk/v1/api/router/databases/status", {
      headers: { Accept: "application/json" },
    })
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (status) {
        if (status && status.loading && status.loading.length > 0) {
          onLoading(status.loading[0].name);
        }
      })
      .catch(function () {
        // A poll that cannot be answered tells us nothing new — the route
        // request is still outstanding, and its own failure path reports it.
      });
  }

  /** Start watching after a grace period, so a route that answers promptly —
   *  every route into an already-loaded region — shows nothing extra.
   *
   *  Each call owns its own timers and returns the function that stops them.
   *  Nothing stops route requests overlapping (`state.routing` is set but
   *  never read as a guard, and dragging a waypoint re-routes), and with a
   *  single shared watcher a second request would silence the first one's
   *  timers, then have its own silenced when the first request returned —
   *  losing both the message and the extended deadline for the request that
   *  was still running. */
  function startLoadWatch(onLoadDetected) {
    let name = null;
    let stopped = false;
    const seen = function (n) {
      if (stopped) return;
      const first = name === null;
      name = n;
      holdLoadToast(n);
      if (first && onLoadDetected) onLoadDetected();
    };
    let pollTimer = null;
    const graceTimer = setTimeout(function () {
      pollLoadStatus(seen);
      pollTimer = setInterval(function () {
        if (name) holdLoadToast(name);
        pollLoadStatus(seen);
      }, 3000);
    }, 1200);

    return function stop() {
      // `stopped` as well as the clears: a poll already in flight resolves
      // after this and must not reinstate the message for a finished request.
      stopped = true;
      clearTimeout(graceTimer);
      if (pollTimer) clearInterval(pollTimer);
    };
  }

  // ---- custom router ----
  const MarineRouter = L.Class.extend({
    options: {
      timeout: 30000,
    },

    initialize: function (options) {
      L.Util.setOptions(this, options);
    },

    route: function (waypoints, callback, context) {
      if (waypoints.length < 2) {
        callback.call(context, {
          status: -1,
          message: "Need at least 2 waypoints",
        });
        return;
      }

      const wpts = waypoints.map((w) => w.latLng);
      console.log(
        "[MarineRouter] waypoints count:",
        waypoints.length,
        "via count:",
        waypoints.length > 2 ? waypoints.length - 2 : 0,
      );
      const toPos = (ll) => ({ latitude: ll.lat, longitude: ll.lng });
      const start = toPos(wpts[0]);
      const end = toPos(wpts[wpts.length - 1]);
      maybeCheckTidesForRoute(
        (start.latitude + end.latitude) / 2,
        (start.longitude + end.longitude) / 2,
      );
      // Waypoints arrive in applyWaypoints() order (start, vias..., dest), so
      // the leg modes can be attached to the vias by index.
      const via = wpts.slice(1, -1).map((ll, i) => ({
        latitude: ll.lat,
        longitude: ll.lng,
        mode: state.viaModes[i] || "auto",
      }));

      const payload = {
        start: start,
        end: end,
        via: via,
        endMode: state.destMode || "auto",
        ...vesselOverrides(),
        ...waitOverrides(),
        useTides: tideEnabled(),
      };
      // Language for water names in the route description.
      if (navigator.language) payload.lang = navigator.language;
      // An untouched field means "leave now", not "leave whenever this page was
      // opened", so re-read it against the clock before the route is planned.
      if (tideEnabled()) syncDepartureToNow();
      if (tideEnabled() && departureIso())
        payload.departureTime = departureIso();

      console.log("[MarineRouter] via payload:", JSON.stringify(via));
      state.routing = true;
      showToast("Routing…", "");
      logDebug("ROUTE", routeUrl(), payload);
      // A manual controller rather than AbortSignal.timeout, for two reasons:
      // the deadline has to be extendable — a request waiting on a region load
      // is not a stuck request, and giving up on it at 30s is exactly wrong
      // when the server is demonstrably working — and AbortSignal.timeout
      // needs a far newer browser than the chart plotters this runs on
      // (browserslist in package.json), which AbortController does not.
      const controller = new AbortController();
      let abortTimer = setTimeout(function () {
        controller.abort();
      }, this.options.timeout);
      const extendForLoad = function () {
        clearTimeout(abortTimer);
        abortTimer = setTimeout(function () {
          controller.abort();
        }, LOAD_TIMEOUT_MS);
      };
      const clearAbort = function () {
        clearTimeout(abortTimer);
      };
      const stopLoadWatch = startLoadWatch(extendForLoad);

      fetch(routeUrl(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
        .then((r) => {
          logDebug("ROUTE", routeUrl(), payload, r);
          if (!r.ok) {
            return r.json().then(
              (body) => {
                throw new Error(
                  body && body.error ? body.error : "Server error " + r.status,
                );
              },
              () => {
                throw new Error("Server error " + r.status);
              },
            );
          }
          return r.json();
        })
        .then((geoJson) => {
          stopLoadWatch();
          clearAbort();
          if (isDebug())
            console.log(
              "[routeiq] Route response:",
              JSON.stringify(geoJson, null, 2),
            );
          state.lastGeoJson = geoJson;
          state.routing = false;
          const result = geoJsonToLRM(geoJson, waypoints);
          if (!result) {
            callback.call(context, {
              status: -1,
              message: "Empty route returned",
            });
            showToast("Route returned no data", "error");
            return;
          }
          try {
            callback.call(context, null, [result]);
          } catch (_e) {
            console.warn("[MarineRouter] LRM callback error:", _e);
          }
          renderCustomRoute(state.lastGeoJson);
          renderRoutePane(state.lastGeoJson);
          // A dropped vessel dimension means the route was planned against
          // something other than this boat — too important to leave to the
          // warnings list in the route pane, which may be scrolled away.
          const dimWarn = (geoJson.warnings || []).find(
            (w) => w.type === "vessel_dimension_ignored",
          );
          // Lead clause only — the toast is gone in 3.5s; the route pane keeps
          // the full explanation.
          showToast(
            dimWarn ? dimWarn.message.split(" — ")[0] : "Route updated",
            dimWarn ? "error" : "success",
          );
        })
        .catch((err) => {
          stopLoadWatch();
          clearAbort();
          state.routing = false;
          // One text for both: a routing control that renders the callback's
          // message would otherwise show the browser's bare "aborted" string
          // for the one failure that has a real explanation.
          const detail =
            err.name === "AbortError"
              ? "Routing timed out — the server may still be loading routing data"
              : "Routing failed: " + err.message;
          showToast(detail, "error");
          callback.call(context, { status: -1, message: detail });
        });
    },
  });

  function geoJsonToLRM(geojson, originalWpts) {
    if (!geojson) return null;

    const coords = getAllCoords(geojson);
    if (coords.length < 2) return null;

    const latLngs = coords.map((c) => L.latLng(c[1], c[0]));

    const waypoints = latLngs.map((p) => ({ latLng: p }));
    const instructions = makeSimpleInstructions(latLngs, originalWpts);

    let totalDist = 0;
    for (let i = 1; i < latLngs.length; i++) {
      totalDist += latLngs[i - 1].distanceTo(latLngs[i]);
    }

    return {
      name: "",
      coordinates: latLngs,
      inputWaypoints: originalWpts,
      waypoints: waypoints,
      instructions: instructions,
      summary: { totalDistance: totalDist, totalTime: totalDist / 5 },
    };
  }

  function extractCoords(geom) {
    if (!geom) return [];
    if (geom.type === "LineString") return geom.coordinates || [];
    if (geom.type === "MultiLineString") {
      const out = [];
      for (const seg of geom.coordinates || []) {
        out.push(...seg);
      }
      return out;
    }
    return [];
  }

  // Consecutive coordinates that are numerically identical collapse to one.
  // The server emits one 2-point LineString feature per route segment
  // (splitToSegmentFeatures in src/routing.ts), and consecutive features
  // share their seam coordinate (feature i's toCoord and feature i+1's
  // fromCoord are literally the same array element from the original path).
  // Concatenating those features' coordinates without dedup therefore
  // produces every interior seam point TWICE in a row. All downstream
  // index-based consumers (renderCustomRoute's warning-mapping cursor,
  // mapSegmentsToCoordRanges, extractMajorNodes, closestCoordIndex, and the
  // map<->route-pane hover-highlight index ranges) assume one coordinate per
  // path vertex, so we normalize to that representation once, here, rather
  // than duplicating dedup logic (or duplicated-index math) in every caller.
  function dedupeConsecutiveCoords(coords) {
    if (coords.length < 2) return coords;
    const EPS = 1e-9;
    const out = [coords[0]];
    for (let i = 1; i < coords.length; i++) {
      const prev = out[out.length - 1];
      const c = coords[i];
      if (Math.abs(c[0] - prev[0]) > EPS || Math.abs(c[1] - prev[1]) > EPS)
        out.push(c);
    }
    return out;
  }

  // Flatten any RouteResult GeoJSON shape into a single coordinate array.
  // Handles FeatureCollection, Feature, LineString, and MultiLineString.
  function getAllCoords(geoJson) {
    if (!geoJson) return [];
    if (
      geoJson.type === "FeatureCollection" &&
      Array.isArray(geoJson.features)
    ) {
      let out = [];
      for (const f of geoJson.features)
        out = out.concat(extractCoords(f.geometry));
      return dedupeConsecutiveCoords(out);
    }
    if (geoJson.type === "Feature")
      return dedupeConsecutiveCoords(extractCoords(geoJson.geometry));
    return dedupeConsecutiveCoords(extractCoords(geoJson));
  }

  function closestCoordIndex(coords, lat, lng) {
    // Apply a cosine-latitude correction so that 1° of longitude is weighted
    // correctly relative to 1° of latitude (especially important above ~50°N/S).
    const cosLat = Math.cos((lat * Math.PI) / 180);
    let minD = Infinity,
      minI = 0;
    for (let i = 0; i < coords.length; i++) {
      const dlat = coords[i][1] - lat;
      const dlng = (coords[i][0] - lng) * cosLat;
      const d = dlat * dlat + dlng * dlng;
      if (d < minD) {
        minD = d;
        minI = i;
      }
    }
    return minI;
  }

  /**
   * Index into getAllCoords(geoJson) of each server route vertex (feature k
   * running from vertex k to k+1). Follows getAllCoords' de-duplication, so
   * a zero-length segment cannot shift the indices.
   * @param {object} geoJson The route FeatureCollection from the server.
   * @returns {number[]|null} Coord index per server vertex, or null when the
   *   features do not join up.
   */
  function serverVertexIndex(geoJson) {
    const features =
      geoJson.type === "FeatureCollection" && Array.isArray(geoJson.features)
        ? geoJson.features
        : [];
    // Server vertex k -> index after de-duplication, the same way
    // dedupeConsecutiveCoords keeps a coordinate.
    const EPS = 1e-9;
    const vertexIdx = [];
    let kept = -1;
    let prev = null;
    /**
     * Record the de-duplicated index of the next server vertex.
     * @param {number[]} c The vertex as [lng, lat].
     */
    const add = function (c) {
      if (
        !prev ||
        Math.abs(c[0] - prev[0]) > EPS ||
        Math.abs(c[1] - prev[1]) > EPS
      ) {
        kept++;
        prev = c;
      }
      vertexIdx.push(kept);
    };
    for (let f = 0; f < features.length; f++) {
      const fc = extractCoords(features[f] && features[f].geometry);
      if (fc.length < 2) return null;
      // Each feature starts where the previous one ended.
      if (f === 0) add(fc[0]);
      else if (
        Math.abs(fc[0][0] - prev[0]) > EPS ||
        Math.abs(fc[0][1] - prev[1]) > EPS
      )
        return null;
      for (let j = 1; j < fc.length; j++) add(fc[j]);
    }
    return vertexIdx;
  }

  /**
   * Index into getAllCoords(geoJson) of each server itinerary point, from
   * its vertex (`coordIndex`).
   * @param {object} geoJson The route FeatureCollection from the server.
   * @returns {number[]|null} One coord index per itinerary point, or null
   *   when the route has no usable itinerary (older server).
   */
  function itineraryCoordIndices(geoJson) {
    const itinerary =
      geoJson && Array.isArray(geoJson.itinerary) ? geoJson.itinerary : null;
    if (!itinerary || itinerary.length < 2) return null;
    const vertexIdx = serverVertexIndex(geoJson);
    if (!vertexIdx) return null;
    const out = [];
    for (const p of itinerary) {
      const idx = vertexIdx[p.coordIndex];
      if (typeof p.coordIndex !== "number" || idx === undefined) return null;
      out.push(idx);
    }
    return out;
  }

  function getRouteCoords(geoJson) {
    const coords = getAllCoords(geoJson);
    return coords.length >= 2 ? coords : null;
  }

  // ==================== leg <-> route-coordinate mapping ====================
  // Waypoint anchors along the rendered route: start (coord 0), each via
  // point (nearest route coord to it), then destination (last coord). Leg k
  // runs from anchor k to anchor k+1, and its mode is state.viaModes[k] when
  // k < viaPoints.length, else state.destMode (the final leg) — same
  // convention as sortViasWithModes() above.
  function legAnchors(coords) {
    const anchors = [0];
    for (const vp of state.viaPoints)
      anchors.push(closestCoordIndex(coords, vp.lat, vp.lng));
    anchors.push(coords.length - 1);
    for (let i = 1; i < anchors.length; i++) {
      if (anchors[i] < anchors[i - 1]) anchors[i] = anchors[i - 1]; // force monotonic
    }
    return anchors;
  }

  // Coordinate range [fromIdx, toIdx] spanned by a leg, for highlighting.
  function legCoordRange(legIdx) {
    const coords = getRouteCoords(state.lastGeoJson);
    if (!coords) return { fromIdx: 0, toIdx: 0 };
    const anchors = legAnchors(coords);
    const k = Math.max(0, Math.min(legIdx, anchors.length - 2));
    return { fromIdx: anchors[k], toIdx: anchors[k + 1] };
  }

  // Nearest route *edge* (segment coords[i] -> coords[i+1]) to `latlng`,
  // restricted to edges [fromIdx, toIdx-1] — used to pin a mousedown /
  // right-click on a rendered segment to the exact leg it landed on (a
  // single rendered segment can span more than one leg when there's no
  // style change at the via point). Must be edge-based, not nearest-coord:
  // a straight manual leg has no interior coords, so the coord nearest to a
  // click in its middle is a waypoint shared by TWO legs — the edge under
  // the click belongs to exactly one.
  function nearestEdgeIdxInRange(latlng, fromIdx, toIdx) {
    const coords = getRouteCoords(state.lastGeoJson);
    if (!coords) return fromIdx;
    const lngScale = Math.cos((latlng.lat * Math.PI) / 180);
    const px = latlng.lng * lngScale,
      py = latlng.lat;
    let minD = Infinity,
      best = Math.max(0, fromIdx);
    const last = Math.min(toIdx - 1, coords.length - 2);
    for (let i = Math.max(0, fromIdx); i <= last; i++) {
      const ax = coords[i][0] * lngScale,
        ay = coords[i][1];
      const bx = coords[i + 1][0] * lngScale,
        by = coords[i + 1][1];
      const dx = bx - ax,
        dy = by - ay;
      const len2 = dx * dx + dy * dy;
      let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const ex = ax + t * dx - px,
        ey = ay + t * dy - py;
      const d = ex * ex + ey * ey;
      if (d < minD) {
        minD = d;
        best = i;
      }
    }
    return best;
  }

  // Which leg owns route edge `edgeIdx`: the k with anchors[k] <= edgeIdx
  // < anchors[k+1]. The strict upper bound is what keeps a waypoint coord
  // (shared endpoint of two legs) from resolving to the earlier leg.
  function legIndexForEdgeIdx(edgeIdx) {
    const coords = getRouteCoords(state.lastGeoJson);
    if (!coords) return 0;
    const anchors = legAnchors(coords);
    for (let k = 0; k < anchors.length - 1; k++) {
      if (edgeIdx < anchors[k + 1]) return k;
    }
    return anchors.length - 2;
  }

  function legMode(legIdx) {
    return legIdx < state.viaModes.length
      ? state.viaModes[legIdx] || "auto"
      : state.destMode || "auto";
  }

  function setLegMode(legIdx, mode) {
    if (legIdx < state.viaModes.length) state.viaModes[legIdx] = mode;
    else state.destMode = mode;
  }

  // Insert a via point into leg `legIdx`, splitting it into two legs that
  // both keep that leg's current mode. Unlike addViaPoint(), this does NOT
  // sort — the caller (drag-to-insert / leg context menu) already knows
  // exactly which leg the point belongs to, so re-sorting by nearest-coord
  // could put it in the wrong place for a leg that loops back on itself.
  function insertViaIntoLeg(legIdx, latlng) {
    const mode = legMode(legIdx);
    state.viaPoints.splice(legIdx, 0, latlng);
    state.viaModes.splice(legIdx, 0, mode);
  }

  function highlightMapByCoordRange(fromIdx, toIdx) {
    clearMapHighlight();
    for (const seg of state.routeSegments) {
      if (seg.startIdx >= fromIdx && seg.endIdx <= toIdx) {
        seg.polyline.setStyle({ weight: 7, opacity: 1.0 });
      }
    }
  }

  // Picked stretches that start or end partway a route segment.
  let pickedLines = [];

  /**
   * Restore every route segment's normal style, keeping the section the user
   * picked on the route line (state.selectedRange) emphasised.
   */
  function clearMapHighlight() {
    pickedLines.forEach(function (line) {
      map.removeLayer(line);
    });
    pickedLines = [];
    for (const seg of state.routeSegments) {
      seg.polyline.setStyle(seg.originalStyle);
    }
    // The clicked section (or the stretches of a picked warning) stays
    // emphasised once hover moves away.
    const sel = state.selectedRange;
    if (sel) {
      for (const r of sel.ranges || [sel]) {
        for (const seg of state.routeSegments) {
          if (seg.startIdx >= r.fromIdx && seg.endIdx <= r.toIdx) {
            seg.polyline.setStyle({ weight: 7, opacity: 1.0 });
          }
        }
      }
      pickedLines = (sel.lines || []).map(function (line) {
        return L.polyline(line, {
          color: "#2f8fdd",
          weight: 7,
          opacity: 1.0,
          interactive: false,
        }).addTo(map);
      });
    }
  }

  /**
   * Every warning location (`at`) on the route's itinerary legs, as sent by
   * the server: leg warnings and the warnings on each water.
   * @param {object} geoJson The route FeatureCollection from the server.
   * @returns {object[]} The locations, in no particular order.
   */
  function allWarningLocations(geoJson) {
    const out = [];
    const itinerary =
      geoJson && Array.isArray(geoJson.itinerary) ? geoJson.itinerary : [];
    /**
     * Collect the locations of a list of warnings.
     * @param {object[]|undefined} warnings Server warnings.
     */
    const addAll = function (warnings) {
      for (const w of warnings || []) for (const l of w.at || []) out.push(l);
    };
    for (const p of itinerary) {
      if (!p.leg) continue;
      addAll(p.leg.warnings);
      for (const water of p.leg.waters || []) addAll(water.warnings);
    }
    return out;
  }

  /**
   * Forget the picked route section: drop its pane highlight and its map
   * emphasis.
   */
  function clearPaneSelection() {
    state.selectedRange = null;
    document.querySelectorAll("#route-nodes .selected").forEach(function (el) {
      el.classList.remove("selected");
    });
    clearMapHighlight();
  }

  /**
   * The route-pane leg element containing a route edge: the leg whose coord
   * range holds it, else the last leg starting before it.
   * @param {number} edgeIdx Index of the edge's first coordinate.
   * @returns {HTMLElement|null} null when the pane has no legs.
   */
  function paneLegAtEdge(edgeIdx) {
    let leg = null;
    let last = null;
    document.querySelectorAll("#route-nodes .route-leg").forEach(function (el) {
      const f = parseInt(el.dataset.coordFrom, 10);
      const t = parseInt(el.dataset.coordTo, 10);
      if (isNaN(f) || isNaN(t)) return;
      if (f <= edgeIdx) last = el;
      if (!leg && f <= edgeIdx && edgeIdx < t) leg = el;
    });
    return leg || last;
  }

  /**
   * Click on the route line: pick the pane leg containing that route edge,
   * open the pane and the leg, and keep the section emphasised on the map.
   * @param {number} edgeIdx Index of the clicked edge's first coordinate.
   */
  function selectPaneSectionAtEdge(edgeIdx) {
    const leg = paneLegAtEdge(edgeIdx);
    if (!leg) return;
    const pane = document.getElementById("route-pane");
    if (pane.classList.contains("collapsed")) {
      pane.classList.remove("collapsed");
      document.getElementById("route-pane-tab").textContent = "\u25c0";
    }
    document.querySelectorAll("#route-nodes .selected").forEach(function (el) {
      el.classList.remove("selected");
    });
    leg.classList.add("expanded", "selected");
    const prev = leg.previousElementSibling;
    if (prev && prev.classList.contains("route-node"))
      prev.classList.add("selected");
    leg.scrollIntoView({ block: "nearest" });
    state.selectedRange = {
      fromIdx: parseInt(leg.dataset.coordFrom, 10),
      toIdx: parseInt(leg.dataset.coordTo, 10),
    };
    clearMapHighlight();
  }

  function highlightPaneByCoordRange(fromIdx, toIdx) {
    clearPaneHighlight();
    document.querySelectorAll("#route-nodes .route-leg").forEach(function (el) {
      const f = parseInt(el.dataset.coordFrom, 10);
      const t = parseInt(el.dataset.coordTo, 10);
      if (f >= fromIdx && t <= toIdx) {
        el.classList.add("highlighted");
        const prev = el.previousElementSibling;
        if (prev && prev.classList.contains("route-node"))
          prev.classList.add("highlighted");
        const next = el.nextElementSibling;
        if (next && next.classList.contains("route-node"))
          next.classList.add("highlighted");
      }
    });
  }

  function clearPaneHighlight() {
    document
      .querySelectorAll("#route-nodes .route-leg.highlighted")
      .forEach(function (el) {
        el.classList.remove("highlighted");
      });
    document
      .querySelectorAll("#route-nodes .route-node.highlighted")
      .forEach(function (el) {
        el.classList.remove("highlighted");
      });
  }

  function clearBothHighlights() {
    clearMapHighlight();
    clearPaneHighlight();
    clearJunctionMarkers();
  }

  function clearJunctionMarkers() {
    if (state.junctionMarkers) state.junctionMarkers.clearLayers();
  }

  function showJunctionMarker(latlng, label) {
    clearJunctionMarkers();
    const icon = L.divIcon({
      className: "",
      html:
        '<div style="font-size:11px;line-height:18px;text-align:center;color:#fff;background:#3b8fd4;width:20px;height:20px;border-radius:10px;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,0.4);font-weight:600;font-family:sans-serif">' +
        label +
        "</div>",
      iconSize: [20, 20],
      iconAnchor: [10, 10],
    });
    L.marker(latlng, { icon }).addTo(state.junctionMarkers);
  }

  // ==================== drag-the-route-line to insert a via ====================
  // Google-Maps-style rubber-banding: press on the route, drag, release to
  // drop a new via point into whichever leg was grabbed. A plain press-
  // release with no real movement picks that section in the route pane
  // instead; suppressRouteClick keeps the click-to-add-via handler on
  // routeLayers out of it, and a ctrl press-release is left to the leg
  // context menu it opens on macOS.
  let segmentDrag = null; // { legIdx, ghost, startPoint, moved }

  // Briefly true right after a segment mousedown/mouseup cycle, so the
  // pre-existing routeLayers 'click' (click-to-add-via) and the map's own
  // click-to-place-waypoint handler don't ALSO react to the same gesture —
  // the drag handlers below are the single source of truth for left-click
  // interaction with the rendered route line.
  let suppressRouteClick = false;

  function onSegmentDragMove(domEvt) {
    if (!segmentDrag) return;
    const latlng = map.mouseEventToLatLng(domEvt);
    segmentDrag.ghost.setLatLng(latlng);
    const p = map.latLngToContainerPoint(latlng);
    if (p.distanceTo(segmentDrag.startPoint) > 5) segmentDrag.moved = true;
  }

  /**
   * End a press on the route line: a drag inserts a via at the drop point
   * and reroutes, a plain press-release selects that section in the pane.
   * @param {MouseEvent} domEvt The mouseup event.
   */
  function onSegmentDragUp(domEvt) {
    document.removeEventListener("mousemove", onSegmentDragMove);
    document.removeEventListener("mouseup", onSegmentDragUp);
    map.dragging.enable();
    if (!segmentDrag) return;
    const drag = segmentDrag;
    segmentDrag = null;
    map.removeLayer(drag.ghost);
    if (drag.moved) {
      const latlng = map.mouseEventToLatLng(domEvt);
      insertViaIntoLeg(drag.legIdx, latlng);
      pushHistory();
      applyWaypoints();
    } else if (!domEvt.ctrlKey) {
      // Plain press-release on the line: select that section in the pane.
      // Not with ctrl: on macOS ctrl+click is a right-click, and the leg
      // context menu it opens must not get the pane jumping behind it.
      selectPaneSectionAtEdge(
        nearestEdgeIdxInRange(
          map.mouseEventToLatLng(domEvt),
          drag.segStartIdx,
          drag.segEndIdx,
        ),
      );
    }
    // Let the browser's own 'click' (which follows this mouseup) see the
    // flag as true so nothing else reacts to it, then clear on the next tick.
    setTimeout(function () {
      suppressRouteClick = false;
    }, 0);
  }

  // Desktop-only (mouse events): a touch/pointer-event variant was left out
  // to keep this change focused — touch users still have the leg context
  // menu (long-press → contextmenu on most mobile browsers) and the plain
  // "add via" via marker toggle.
  // The leg currently highlighted under the pointer. Drag and the leg
  // context menu act on THIS leg — the highlight is the user's indication
  // of what they're about to edit, so it must also be the source of truth.
  // The per-event edge search is only the fallback when no hover fired
  // (e.g. touch, or a contextmenu without preceding mouseover).
  let hoveredLegIdx = null;

  function legIdxForEventOnSegment(latlng, segStartIdx, segEndIdx) {
    if (hoveredLegIdx != null) return hoveredLegIdx;
    return legIndexForEdgeIdx(
      nearestEdgeIdxInRange(latlng, segStartIdx, segEndIdx),
    );
  }

  // "from:to" of the range the grab-line hover last highlighted, so a
  // mousemove within it does not redo the highlight.
  let hoveredRangeKey = null;

  /**
   * Grab-line hover: highlight the route-pane section under the cursor (the
   * one a click picks), and remember the via-to-via leg it lies in for drag
   * and the context menu. Pane sections never cross a via, so that leg is
   * unambiguous. mousemove too, because one grab line can span more than one
   * section and mouseover only fires on entry.
   * @param {L.Polyline} grabLine The wide invisible line over the segment.
   * @param {number} segStartIdx First route coord index of the segment.
   * @param {number} segEndIdx Last route coord index of the segment.
   */
  function attachLegHoverHandlers(grabLine, segStartIdx, segEndIdx) {
    /**
     * Highlight the pane section under the pointer, unless it already is.
     * @param {L.LeafletMouseEvent} e The mouseover/mousemove event.
     */
    function update(e) {
      if (segmentDrag) return; // don't re-highlight mid-drag
      const edgeIdx = nearestEdgeIdxInRange(e.latlng, segStartIdx, segEndIdx);
      hoveredLegIdx = legIndexForEdgeIdx(edgeIdx);
      const paneLeg = paneLegAtEdge(edgeIdx);
      const range = paneLeg
        ? {
            fromIdx: parseInt(paneLeg.dataset.coordFrom, 10),
            toIdx: parseInt(paneLeg.dataset.coordTo, 10),
          }
        : legCoordRange(hoveredLegIdx);
      const key = range.fromIdx + ":" + range.toIdx;
      if (key === hoveredRangeKey) return;
      hoveredRangeKey = key;
      highlightMapByCoordRange(range.fromIdx, range.toIdx);
      highlightPaneByCoordRange(range.fromIdx, range.toIdx);
    }
    grabLine.on("mouseover", update);
    grabLine.on("mousemove", update);
    grabLine.on("mouseout", function () {
      hoveredLegIdx = null;
      hoveredRangeKey = null;
      if (!segmentDrag) clearBothHighlights();
    });
  }

  /**
   * Let a press on a segment's grab line start a drag (to add a via) or a
   * section pick; which one is decided on release by onSegmentDragUp.
   * @param {L.Polyline} grabLine The wide invisible line over the segment.
   * @param {number} segStartIdx First route coord index of the segment.
   * @param {number} segEndIdx Last route coord index of the segment.
   */
  function attachSegmentDragHandlers(grabLine, segStartIdx, segEndIdx) {
    grabLine.on("mousedown", function (e) {
      if (state.editMode) return;
      if (e.originalEvent.button !== 0) return; // left button only
      L.DomEvent.stopPropagation(e);
      L.DomEvent.preventDefault(e.originalEvent);

      const legIdx = legIdxForEventOnSegment(e.latlng, segStartIdx, segEndIdx);

      suppressRouteClick = true;
      map.dragging.disable();
      const ghost = L.marker(e.latlng, {
        icon: makeViaIcon("+", false),
        opacity: 0.75,
        interactive: false,
      }).addTo(map);
      segmentDrag = {
        legIdx: legIdx,
        ghost: ghost,
        startPoint: map.latLngToContainerPoint(e.latlng),
        segStartIdx: segStartIdx,
        segEndIdx: segEndIdx,
        moved: false,
      };

      document.addEventListener("mousemove", onSegmentDragMove);
      document.addEventListener("mouseup", onSegmentDragUp);
    });
  }

  /**
   * Right-click on a segment's grab line: highlight the whole via-to-via leg
   * under the pointer and open the leg context menu for it.
   * @param {L.Polyline} grabLine The wide invisible line over the segment.
   * @param {number} segStartIdx First route coord index of the segment.
   * @param {number} segEndIdx Last route coord index of the segment.
   */
  function attachSegmentContextMenu(grabLine, segStartIdx, segEndIdx) {
    grabLine.on("contextmenu", function (e) {
      if (state.editMode) return;
      L.DomEvent.stopPropagation(e);
      L.DomEvent.preventDefault(e.originalEvent);
      const legIdx = legIdxForEventOnSegment(e.latlng, segStartIdx, segEndIdx);
      const range = legCoordRange(legIdx);
      // Hover shows a pane section; the menu acts on the whole leg, so show
      // that. The next hover move re-highlights the section.
      hoveredRangeKey = null;
      highlightMapByCoordRange(range.fromIdx, range.toIdx);
      highlightPaneByCoordRange(range.fromIdx, range.toIdx);
      openContextMenu(
        e.latlng,
        e.originalEvent.clientX,
        e.originalEvent.clientY,
        {
          legTarget: {
            legIdx: legIdx,
            fromIdx: range.fromIdx,
            toIdx: range.toIdx,
          },
        },
      );
    });
  }

  function addPolylineHoverHandlers(polyline, fromIdx, toIdx) {
    polyline.on("mouseover", function () {
      highlightMapByCoordRange(fromIdx, toIdx);
      highlightPaneByCoordRange(fromIdx, toIdx);
    });
    polyline.on("mouseout", clearBothHighlights);
  }

  /**
   * Draw the calculated route on the map, one styled polyline per segment
   * with its hover and drag handlers. A new route clears the picked section.
   * @param {object} geoJson The route FeatureCollection from the server.
   */
  function renderCustomRoute(geoJson) {
    clearPaneSelection();
    state.routeLayers.clearLayers();
    state.routeSegments = [];
    // The old grab lines are gone, so their mouseout will never fire.
    hoveredLegIdx = null;
    hoveredRangeKey = null;
    state.junctionMarkers = L.layerGroup().addTo(state.routeLayers);
    if (!geoJson) return;

    const features =
      geoJson.type === "FeatureCollection" && Array.isArray(geoJson.features)
        ? geoJson.features
        : geoJson.type === "Feature"
          ? [geoJson]
          : [];

    const coords = getAllCoords(geoJson);
    if (coords.length < 2) return;

    const latLngs = coords.map((c) => L.latLng(c[1], c[0]));

    // Resolve vessel thresholds (with sensible fallbacks)
    // Use raw design values from lastBoat so we can apply the correct margin
    // exactly once. Reading effectiveDraft from the DOM would double-count the
    // safety margin that the server already added.
    const vesselDraft =
      lastBoat && lastBoat.draft != null ? lastBoat.draft : 2.0;
    const vesselAirDraft =
      lastBoat && lastBoat.airDraft != null ? lastBoat.airDraft : 10.0;
    const SAFETY_MARGIN_DRAFT =
      lastBoat && lastBoat.effectiveDraft != null && lastBoat.draft != null
        ? lastBoat.effectiveDraft - lastBoat.draft
        : 0.3;
    const SAFETY_MARGIN_AIRDRAFT =
      lastBoat &&
      lastBoat.effectiveAirDraft != null &&
      lastBoat.airDraft != null
        ? lastBoat.effectiveAirDraft - lastBoat.airDraft
        : 1.5;
    const shallowThreshold = vesselDraft + SAFETY_MARGIN_DRAFT;
    const airDraftThreshold = vesselAirDraft + SAFETY_MARGIN_AIRDRAFT;

    const isSegmentWarning = (props) => {
      if (!props) return false;
      if (props.edgeType === "overland") return true;
      // minDepthKnown (set by the server on schema_version >= 2 data) tells
      // a real charted drying height (negative minDepth) apart from "no
      // data". Fall back to the legacy sign convention when it's absent
      // (older server). Without this, a drying bank shallower than the
      // vessel's draft would silently not be flagged as a warning.
      const depthKnown =
        props.minDepthKnown != null ? props.minDepthKnown : props.minDepth >= 0;
      if (
        typeof props.minDepth === "number" &&
        depthKnown &&
        props.minDepth < shallowThreshold
      )
        return true;
      if (
        typeof props.maxAirDraft === "number" &&
        props.maxAirDraft >= 0 &&
        props.maxAirDraft < airDraftThreshold
      )
        return true;
      return false;
    };

    // Build a per-transition warning array from the per-feature segment data.
    // Each feature is a 2-coord LineString (one segment) after splitToSegmentFeatures;
    // after concatenation features share endpoint coords, so feature k owns the
    // segment from coord[2k] → coord[2k+1].
    const coordWarn = new Array(Math.max(0, coords.length - 1)).fill(false);
    const coordManual = new Array(Math.max(0, coords.length - 1)).fill(false);
    let coordCursor = 0;
    for (const f of features) {
      if (!f || !f.geometry) continue;
      const fc = extractCoords(f.geometry);
      if (fc.length < 2) continue;
      const w = isSegmentWarning(f.properties || {});
      const m = (f.properties || {}).mode === "manual";
      for (let j = 0; j < fc.length - 1; j++) {
        if (coordCursor + j < coordWarn.length) {
          coordWarn[coordCursor + j] = w;
          coordManual[coordCursor + j] = m;
        }
      }
      coordCursor += fc.length - 1; // features share endpoint coords; don't double-count
    }

    // A coord is "in a warning" if either adjacent segment is a warning.
    const warnIdx = new Set();
    for (let i = 0; i < coordWarn.length; i++) {
      if (coordWarn[i]) {
        warnIdx.add(i);
        warnIdx.add(i + 1);
      }
    }

    // Split at the route pane's leg boundaries (the server itinerary, else
    // the legacy major nodes), warn/no-warn transitions AND manual/auto
    // transitions, so each polyline has one uniform style and a pane leg is
    // always made of whole polylines.
    const nodeIdx =
      itineraryCoordIndices(geoJson) ||
      extractMajorNodes(coords).map((n) => n.index);
    const splitSet = new Set([0]);
    for (const idx of nodeIdx) splitSet.add(idx);
    // And at both ends of every warning stretch, so picking a warning in the
    // pane emphasises exactly that stretch with the same whole-polyline
    // highlight.
    const vertexIdx = serverVertexIndex(geoJson);
    if (vertexIdx) {
      for (const l of allWarningLocations(geoJson)) {
        const a = vertexIdx[l.coordIndex];
        const b = vertexIdx[l.toCoordIndex];
        if (a !== undefined) splitSet.add(a);
        if (b !== undefined) splitSet.add(b);
      }
    }
    let prevWarn = warnIdx.has(0);
    for (let i = 1; i < coords.length; i++) {
      const curWarn = warnIdx.has(i);
      if (curWarn !== prevWarn) {
        splitSet.add(i);
        prevWarn = curWarn;
      }
    }
    for (let i = 1; i < coordManual.length; i++) {
      if (coordManual[i] !== coordManual[i - 1]) splitSet.add(i);
    }
    // Also split at every waypoint anchor so no rendered polyline spans a
    // leg boundary — leg hover-highlighting selects whole polylines.
    for (const a of legAnchors(coords)) splitSet.add(a);
    splitSet.add(coords.length - 1);

    const splitPoints = [...splitSet].sort((a, b) => a - b);
    for (let i = 0; i < splitPoints.length - 1; i++) {
      const s = splitPoints[i];
      const e = splitPoints[i + 1];
      if (e - s < 1) continue;
      const seg = latLngs.slice(s, e + 1);
      if (seg.length < 2) continue;
      const isManual = !!coordManual[s];
      const isWarn = !isManual && warnIdx.has(s);
      // Manual (hand-drawn) legs: dashed magenta. Auto legs: solid blue,
      // or dashed amber when a constraint warning applies.
      const style = isManual
        ? { color: "#d946ef", opacity: 0.95, weight: 4, dashArray: "10, 8" }
        : isWarn
          ? { color: "#f59e0b", opacity: 0.9, weight: 4, dashArray: "8, 6" }
          : { color: "#3b8fd4", opacity: 0.9, weight: 4 };
      const polyline = L.polyline(seg, style).addTo(state.routeLayers);
      state.routeSegments.push({
        polyline,
        startIdx: s,
        endIdx: e,
        isWarning: isWarn,
        isManual: isManual,
        originalStyle: style,
      });
      addPolylineHoverHandlers(polyline, s, e);

      // Wide, invisible line on top of the visible one: a much easier target
      // to grab for dragging out a new via point (Google-Maps style) and for
      // right-clicking the leg context menu — the 4px visible line is too
      // thin to reliably hit.
      const grabLine = L.polyline(seg, {
        weight: 18,
        opacity: 0,
        color: "#000",
      }).addTo(state.routeLayers);
      attachLegHoverHandlers(grabLine, s, e);
      attachSegmentDragHandlers(grabLine, s, e);
      attachSegmentContextMenu(grabLine, s, e);
    }
    state.routeLayers.bringToFront();
    // In edit mode the graph itself is what's being worked on: keep edges/nodes
    // clickable (and visible) above the route line instead of the route
    // permanently occluding whatever it overlaps after every redraw.
    if (state.editMode) {
      edgesLayer.bringToFront();
      graphLayer.bringToFront();
    }
  }

  function makeSimpleInstructions(latLngs, originalWpts) {
    const inst = [];
    if (latLngs.length > 1) {
      inst.push({
        type: "Straight",
        text: "Start",
        distance: 0,
        time: 0,
        index: 0,
      });
      inst.push({
        type: "Straight",
        text: "Destination",
        distance: 0,
        time: 0,
        index: latLngs.length - 1,
      });
    } else if (latLngs.length > 0) {
      inst.push({
        type: "Straight",
        text: "Start",
        distance: 0,
        time: 0,
        index: 0,
      });
    }
    return inst;
  }

  // ---- LRM control ----
  const router = new MarineRouter();
  const routingControl = L.Routing.control({
    router: router,
    routeWhileDragging: false,
    waypoints: [],
    show: false,
    addWaypoints: false,
    draggableWaypoints: false,
    // Never let LRM auto-fit: with interactive editing every drag/insert/mode
    // toggle recalculates the route, and a zoom jump on each edit is jarring.
    // We fit once per fresh route in the routesfound handler instead.
    fitSelectedRoutes: false,
    lineOptions: { styles: [{ color: "transparent", weight: 0 }] },
    createMarker: function () {
      return null;
    },
    plan: L.Routing.plan([], {
      createMarker: function () {
        return null;
      },
      draggableWaypoints: false,
      addWaypoints: false,
    }),
  }).addTo(map);

  // Fit the map only when a route first appears (or after a clear), not on
  // every edit — replaces LRM's fitSelectedRoutes, which refit on each recalc.
  let routeAutoFitted = false;

  // capture the latest route result for export / push
  routingControl.on("routesfound", function (e) {
    if (e.routes && e.routes.length > 0) {
      state.latestRoute = e.routes[0];
      if (
        !routeAutoFitted &&
        e.routes[0].coordinates &&
        e.routes[0].coordinates.length > 1
      ) {
        routeAutoFitted = true;
        map.fitBounds(L.latLngBounds(e.routes[0].coordinates), {
          padding: [40, 40],
        });
      }
    }
    try {
      renderCustomRoute(state.lastGeoJson);
    } catch (_r) {
      /* ignore rendering errors */
    }
    renderRoutePane(state.lastGeoJson);
    updateInfo();
  });

  // ---- update info panel ----
  function updateInfo() {
    const sn = endName("start");
    const dn = endName("dest");
    const fmtStart = state.startLatLng
      ? (sn ? sn + "  ·  " : "") + fmtLatLng(state.startLatLng)
      : "—";
    const fmtDest = state.destLatLng
      ? (dn ? dn + "  ·  " : "") + fmtLatLng(state.destLatLng)
      : "—";
    document.getElementById("start-info").querySelector(".coords").textContent =
      fmtStart;
    document.getElementById("dest-info").querySelector(".coords").textContent =
      fmtDest;
    document.getElementById("via-info").querySelector(".coords").textContent =
      state.viaPoints.length
        ? state.viaPoints.map((v) => fmtLatLng(v)).join("  |  ")
        : "—";
  }

  function fmtLatLng(ll) {
    return ll.lat.toFixed(4) + ", " + ll.lng.toFixed(4);
  }

  // ---- set waypoints on LRM ----
  function updateMarkers() {
    if (state.startMarker) {
      map.removeLayer(state.startMarker);
      state.startMarker = null;
    }
    if (state.destMarker) {
      map.removeLayer(state.destMarker);
      state.destMarker = null;
    }
    for (const m of state.viaMarkers) map.removeLayer(m);
    state.viaMarkers = [];

    function markerMenu(marker, target) {
      marker.on("contextmenu", function (e) {
        L.DomEvent.stopPropagation(e);
        L.DomEvent.preventDefault(e.originalEvent);
        openContextMenu(
          this.getLatLng(),
          e.originalEvent.clientX,
          e.originalEvent.clientY,
          {
            removeTarget: typeof target === "function" ? target(this) : target,
          },
        );
      });
    }

    if (state.startLatLng) {
      state.startMarker = L.marker(state.startLatLng, {
        icon: startIcon,
        draggable: true,
      }).addTo(map);
      state.startMarker.on("dragend", function () {
        state.startLatLng = this.getLatLng();
        state.startPoiName = "";
        pushHistory();
        applyWaypoints();
        lookupNearestPoi(state.startLatLng.lat, state.startLatLng.lng, "start");
      });
      markerMenu(state.startMarker, { kind: "start" });
    }
    if (state.destLatLng) {
      state.destMarker = L.marker(state.destLatLng, {
        icon: destIcon,
        draggable: true,
      }).addTo(map);
      state.destMarker.on("dragend", function () {
        state.destLatLng = this.getLatLng();
        state.destPoiName = "";
        pushHistory();
        applyWaypoints();
        lookupNearestPoi(state.destLatLng.lat, state.destLatLng.lng, "dest");
      });
      markerMenu(state.destMarker, { kind: "dest" });
    }
    state.viaPoints.forEach(function (ll, i) {
      const isManual = state.viaModes[i] === "manual";
      const m = L.marker(ll, {
        icon: makeViaIcon(i + 1, isManual),
        draggable: true,
      }).addTo(map);
      m.on("dragend", function () {
        state.viaPoints[state.viaMarkers.indexOf(this)] = this.getLatLng();
        pushHistory();
        applyWaypoints();
      });
      markerMenu(m, function (marker) {
        return { kind: "via", viaIdx: state.viaMarkers.indexOf(marker) };
      });
      state.viaMarkers.push(m);
    });
  }

  function applyWaypoints() {
    const pts = [];
    if (state.startLatLng) pts.push(state.startLatLng);
    for (const v of state.viaPoints) pts.push(v);
    if (state.destLatLng) pts.push(state.destLatLng);
    if (pts.length >= 2) {
      routingControl.setWaypoints(pts);
    } else {
      // No complete route any more (e.g. destination removed / undone):
      // drop the drawn line and itinerary as well.
      routingControl.setWaypoints([]);
      state.routeLayers.clearLayers();
      state.lastGeoJson = null;
      clearRoutePane();
      routeAutoFitted = false;
    }
    updateMarkers();
    updateInfo();
  }

  // ---- look up nearest POI for naming ----
  function lookupNearestPoi(lat, lng, endpoint) {
    const url =
      getApiBase() +
      "/signalk/v1/api/router/poi/nearest?lat=" +
      lat.toFixed(6) +
      "&lon=" +
      lng.toFixed(6) +
      "&radius=250";
    fetch(url)
      .then(function (r) {
        if (r.status === 404) console.warn("[POI] endpoint not found");
        return r.ok ? r.json() : null;
      })
      .then(function (data) {
        if (data && data.poi) {
          // Not a picked name: it ranks below the server's name for the end
          // (endName), which reads a bridge span or chamber as its whole.
          state.nearPoi[endpoint] = { lat: lat, lng: lng, name: data.poi.name };
          updateRouteTitle();
          updateInfo();
        }
      })
      .catch(function (err) {
        console.warn("[POI] lookup error:", err);
      });
  }

  // Right-click: no longer sets start/dest (left-click does that).
  // The contextmenu preventDefault is handled in the panning setup above.

  // ---- clear route (confirmation + undo-able via history) ----
  document
    .getElementById("clear-btn")
    .addEventListener("click", requestClearRoute);

  // ---- synchronise state when LRM waypoints change externally ----
  routingControl.on("waypointschanged", function () {
    const wpts = routingControl.getWaypoints();
    if (wpts.length === 0) {
      state.startLatLng = null;
      state.destLatLng = null;
      state.viaPoints = [];
      state.viaModes = [];
      state.destMode = "auto";
      state.waypointNext = "start";
      state.routeLayers.clearLayers();
      state.lastGeoJson = null;
      clearRoutePane();
      routeAutoFitted = false;
    } else {
      if (wpts[0] && wpts[0].latLng) state.startLatLng = wpts[0].latLng;
      if (wpts.length > 1 && wpts[wpts.length - 1].latLng)
        state.destLatLng = wpts[wpts.length - 1].latLng;
    }
    updateMarkers();
    updateInfo();
  });

  // ---- search (real-time, with icons, keyboard nav) ----
  const SEARCH_TYPE_COLORS = {
    harbour: "#3b8fd4",
    lock: "#f59e0b",
    bridge: "#ef4444",
    fairway: "#8b5cf6",
    waterway: "#14b8a6",
  };
  const SEARCH_SUBTYPE_COLORS = {
    bridge: { opening: "#22c55e", fixed: "#ef4444" },
  };

  let searchDebounceTimer = null;
  let searchActiveIdx = -1;
  let searchItems = [];

  const searchInput = document.getElementById("search-input");
  const searchResults = document.getElementById("search-results");

  function getSearchColor(type, props) {
    const sub = SEARCH_SUBTYPE_COLORS[type];
    if (sub && props && props.subtype && sub[props.subtype])
      return sub[props.subtype];
    return SEARCH_TYPE_COLORS[type] || "#6d96c0";
  }

  function highlightText(text, query) {
    if (!query) return escapeHtml(text);
    // Match against the escaped form of the query, since that is what the
    // escaped text contains: a query with & < > or " never highlighted,
    // because the haystack held &amp; while the needle still held &.
    const re = new RegExp(
      "(" + escapeHtml(query).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")",
      "gi",
    );
    return escapeHtml(text).replace(re, "<mark>$1</mark>");
  }

  searchInput.addEventListener("input", function () {
    const q = this.value.trim();
    clearTimeout(searchDebounceTimer);
    if (q.length < 2) {
      searchResults.style.display = "none";
      searchResults.innerHTML = "";
      searchItems = [];
      return;
    }
    searchDebounceTimer = setTimeout(function () {
      doSearch(q);
    }, 250);
  });

  searchInput.addEventListener("keydown", function (e) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (searchItems.length === 0) return;
      searchActiveIdx = Math.min(searchActiveIdx + 1, searchItems.length - 1);
      highlightActive();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (searchItems.length === 0) return;
      searchActiveIdx = Math.max(searchActiveIdx - 1, 0);
      highlightActive();
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (searchActiveIdx >= 0 && searchActiveIdx < searchItems.length) {
        selectSearchItem(searchItems[searchActiveIdx]);
      } else {
        doSearch(searchInput.value.trim());
      }
    } else if (e.key === "Escape") {
      searchResults.style.display = "none";
      searchInput.blur();
    }
  });

  searchInput.addEventListener("focus", function () {
    if (searchItems.length > 0 && searchInput.value.trim().length >= 2) {
      searchResults.style.display = "block";
    }
  });

  function highlightActive() {
    const items = searchResults.querySelectorAll(".search-result-item");
    items.forEach(function (el, i) {
      el.classList.toggle("active", i === searchActiveIdx);
    });
    if (searchActiveIdx >= 0) {
      const active = items[searchActiveIdx];
      if (active) active.scrollIntoView({ block: "nearest" });
    }
  }

  function selectSearchItem(item) {
    const pos = { lat: item.latitude, lng: item.longitude };
    if (pos && pos.lat != null && pos.lng != null) {
      map.setView([pos.lat, pos.lng], 12);
      const ll = L.latLng(pos.lat, pos.lng);
      const name = item.name || "POI";
      if (state.waypointNext === "start") {
        state.startLatLng = ll;
        state.startPoiName = name;
        state.waypointNext = "dest";
      } else {
        state.destLatLng = ll;
        state.destPoiName = name;
        state.destMode = currentLegMode();
        state.waypointNext = "start";
      }
      pushHistory();
      applyWaypoints();
    }
    searchResults.style.display = "none";
    searchInput.blur();
  }

  function doSearch(q) {
    if (!q || q.length < 2) return;
    searchActiveIdx = -1;
    searchResults.style.display = "none";
    searchResults.innerHTML = '<div class="search-empty">Searching...</div>';
    searchResults.style.display = "block";

    const searchQ = searchUrl() + "?q=" + encodeURIComponent(q);
    logDebug("SEARCH", searchQ);
    fetch(searchQ)
      .then(function (r) {
        logDebug("SEARCH", searchQ, undefined, r);
        if (!r.ok) throw new Error("Search error " + r.status);
        return r.json();
      })
      .then(function (data) {
        const items = (Array.isArray(data) ? data : data.results || []).filter(
          function (it) {
            return !!poiTypeName(it);
          },
        );
        searchItems = items;
        const qLower = q.toLowerCase();

        if (items.length === 0) {
          searchResults.innerHTML =
            '<div class="search-empty">No results found for "' +
            escapeHtml(q) +
            '"</div>';
          return;
        }

        var html = "";
        for (var i = 0; i < items.length; i++) {
          var item = items[i];
          var name = item.name || "POI";
          var t = poiTypeName(item);
          var props = item.properties || {};
          if (typeof props === "string") {
            try {
              props = JSON.parse(props);
            } catch (e) {
              props = {};
            }
          }
          // Search returns wholes, which carry their kind in `info`.
          var kind = item.info && item.info.kind;
          var color =
            t === "bridge" && kind === "cable"
              ? CABLE_COLOR
              : getSearchColor(t, props);
          var iconHtml = poiIcon(t, { subtype: props.subtype, kind: kind }, 16);
          var typeName =
            t === "bridge" && kind && kind !== "bridge" ? kindLabel(kind) : t;
          var typeLabel = typeName.charAt(0).toUpperCase() + typeName.slice(1);
          html +=
            '<div class="search-result-item" data-idx="' +
            i +
            '">' +
            '<span class="search-result-icon" style="background:' +
            color +
            ';font-size:14px;line-height:1">' +
            iconHtml +
            "</span>" +
            '<span class="search-result-name">' +
            highlightText(name, qLower) +
            "</span>" +
            (typeLabel
              ? '<span class="search-result-type">' +
                escapeHtml(typeLabel) +
                "</span>"
              : "") +
            "</div>";
        }
        if (items.length > 0) {
          html +=
            '<div class="search-status">' +
            items.length +
            " result" +
            (items.length > 1 ? "s" : "") +
            "</div>";
        }
        searchResults.innerHTML = html;
        searchResults.style.display = "block";
        searchActiveIdx = -1;

        // Click handlers on result items
        Array.prototype.forEach.call(
          searchResults.querySelectorAll(".search-result-item"),
          function (el) {
            el.addEventListener("click", function () {
              var idx = parseInt(this.dataset.idx, 10);
              if (!isNaN(idx) && idx >= 0 && idx < searchItems.length) {
                selectSearchItem(searchItems[idx]);
              }
            });
            el.addEventListener("mouseenter", function () {
              var idx = parseInt(this.dataset.idx, 10);
              if (!isNaN(idx)) {
                searchActiveIdx = idx;
                highlightActive();
              }
            });
          },
        );
      })
      .catch(function (err) {
        searchResults.innerHTML =
          '<div class="search-empty">Search failed: ' +
          escapeHtml(err.message) +
          "</div>";
      });
  }

  // Close results on click outside
  document.addEventListener("click", function (e) {
    if (!e.target.closest("#search-panel")) {
      searchResults.style.display = "none";
    }
  });

  // ---- export GPX ----
  document.getElementById("gpx-btn").addEventListener("click", function () {
    if (!state.lastGeoJson) {
      showToast("No route to export — calculate a route first", "error");
      return;
    }
    const routeName = state.routeName || "RouteIQ";
    showToast("Downloading GPX…", "");
    const body = { route: state.lastGeoJson, name: routeName };
    logDebug("GPX", gpxUrl(), body);
    fetch(gpxUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
      .then((r) => {
        logDebug("GPX", gpxUrl(), body, r);
        if (!r.ok) throw new Error("GPX export error " + r.status);
        return r.text();
      })
      .then((gpx) => {
        const blob = new Blob([gpx], { type: "application/gpx+xml" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = routeName.replace(/[^a-z0-9\-_ ]/gi, "_") + ".gpx";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        showToast("GPX downloaded", "success");
      })
      .catch((err) => {
        showToast("GPX failed: " + err.message, "error");
      });
  });

  // ---- push to Signal K ----
  document.getElementById("push-btn").addEventListener("click", function () {
    if (!state.lastGeoJson) {
      showToast("No route to save — calculate a route first", "error");
      return;
    }
    const routeName = state.routeName || "RouteIQ Route";
    showToast("Saving route to Signal K…", "");
    const body = { route: state.lastGeoJson, name: routeName };
    logDebug("PUSH", pushUrl(), body);
    fetch(pushUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
      .then((r) => {
        logDebug("PUSH", pushUrl(), body, r);
        if (!r.ok) throw new Error("Push error " + r.status);
        return r.json();
      })
      .then((data) => {
        showToast(
          "Route saved to Signal K" +
            (data.routeId ? " (" + data.routeId + ")" : ""),
          "success",
        );
      })
      .catch((err) => {
        showToast("Push failed: " + err.message, "error");
      });
  });

  // ---- route pane (right sidebar) ----
  function bearing(lat1, lng1, lat2, lng2) {
    const dLng = ((lng2 - lng1) * Math.PI) / 180;
    const lat1r = (lat1 * Math.PI) / 180;
    const lat2r = (lat2 * Math.PI) / 180;
    const y = Math.sin(dLng) * Math.cos(lat2r);
    const x =
      Math.cos(lat1r) * Math.sin(lat2r) -
      Math.sin(lat1r) * Math.cos(lat2r) * Math.cos(dLng);
    return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  }

  function fmtCoord(lat, lng) {
    const ns = lat >= 0 ? "N" : "S";
    const ew = lng >= 0 ? "E" : "W";
    return (
      Math.abs(lat).toFixed(4) +
      "\u00b0" +
      ns +
      ", " +
      Math.abs(lng).toFixed(4) +
      "\u00b0" +
      ew
    );
  }

  function computeCumulativeDistances(coords) {
    const dists = [0];
    for (let i = 1; i < coords.length; i++) {
      const p1 = coords[i - 1],
        p2 = coords[i];
      dists.push(dists[i - 1] + haversineDist(p1[1], p1[0], p2[1], p2[0]));
    }
    return dists;
  }

  function extractMajorNodes(coords) {
    const cumDist = computeCumulativeDistances(coords);
    const totalDistKm = cumDist[cumDist.length - 1] / 1000;
    const threshold = Math.max(15, Math.min(50, 20 + totalDistKm * 0.5));

    if (coords.length < 3) {
      return coords.map((c, i) => ({
        index: i,
        lat: c[1],
        lng: c[0],
        cumDistKm: cumDist[i] / 1000,
        heading: 0,
        bearingChange: 0,
        signedChange: 0,
        isStart: i === 0,
        isEnd: i === coords.length - 1,
      }));
    }

    // Compute bearing + signed change at each inner point
    const candidates = [];
    for (let i = 1; i < coords.length - 1; i++) {
      const prev = coords[i - 1],
        curr = coords[i],
        next = coords[i + 1];
      const b1 = bearing(prev[1], prev[0], curr[1], curr[0]);
      const b2 = bearing(curr[1], curr[0], next[1], next[0]);
      let signed = b2 - b1;
      if (signed > 180) signed -= 360;
      if (signed <= -180) signed += 360;
      candidates.push({
        index: i,
        bearingChange: Math.abs(signed),
        signedChange: signed,
        lat: curr[1],
        lng: curr[0],
      });
    }

    // Keep nodes with bearing change above threshold
    const keptIdx = [0];
    for (const c of candidates) {
      if (c.bearingChange > threshold) keptIdx.push(c.index);
    }
    keptIdx.push(coords.length - 1);

    // Enforce max 15 nodes by removing weakest turns (protect start/end)
    const MAX_NODES = 15;
    if (keptIdx.length > MAX_NODES) {
      const removable = keptIdx.slice(1, -1).map((idx) => {
        const c = candidates.find((c) => c.index === idx);
        return { index: idx, score: c ? c.bearingChange : 0 };
      });
      removable.sort((a, b) => a.score - b.score);
      const toRemove = new Set(
        removable.slice(0, keptIdx.length - MAX_NODES).map((r) => r.index),
      );
      const filtered = [0];
      for (let i = 1; i < keptIdx.length - 1; i++) {
        if (!toRemove.has(keptIdx[i])) filtered.push(keptIdx[i]);
      }
      filtered.push(coords.length - 1);
      keptIdx.length = 0;
      keptIdx.push(...filtered);
    }

    // Build result
    return keptIdx.map((idx, i) => {
      const prevIdx = i > 0 ? keptIdx[i - 1] : null;
      let hdg = 0;
      if (prevIdx !== null) {
        hdg = bearing(
          coords[prevIdx][1],
          coords[prevIdx][0],
          coords[idx][1],
          coords[idx][0],
        );
      }
      const c = candidates.find((c) => c.index === idx);
      return {
        index: idx,
        lat: coords[idx][1],
        lng: coords[idx][0],
        cumDistKm: cumDist[idx] / 1000,
        heading: hdg,
        bearingChange: c ? c.bearingChange : 0,
        signedChange: c ? c.signedChange : 0,
        isStart: idx === 0,
        isEnd: idx === coords.length - 1,
      };
    });
  }

  function mapSegmentsToCoordRanges(segments, features) {
    // FORMAT 1 (segments embedded in first feature's properties):
    //   Each segment is one graph edge; the LineString shares endpoints between
    //   consecutive edges, so segment[i] covers coords[i] → coords[i+1].
    //
    // FORMAT 2 (one Feature per segment):
    //   Each feature has its own geometry of arbitrary length. Features share
    //   endpoint coords (end of feature[i] == start of feature[i+1]), so we
    //   advance the cursor by fc.length-1 per feature (same logic as renderCustomRoute).
    const ranges = [];
    if (features && features.length > 1) {
      let cursor = 0;
      for (let i = 0; i < segments.length && i < features.length; i++) {
        const fc = extractCoords(features[i].geometry);
        const span = Math.max(1, fc.length - 1);
        ranges.push({
          startIdx: cursor,
          endIdx: cursor + span,
          ...segments[i],
        });
        cursor += span;
      }
    } else {
      for (let i = 0; i < segments.length; i++) {
        ranges.push({ startIdx: i, endIdx: i + 1, ...segments[i] });
      }
    }
    return ranges;
  }

  function getSegmentsForLeg(segRanges, fromIdx, toIdx) {
    return segRanges.filter(
      (sr) => sr.startIdx <= toIdx && sr.endIdx >= fromIdx,
    );
  }

  function mapCrossingsToLegs(crossings, coords, nodes) {
    const result = {};
    if (!crossings || !coords || !nodes) return result;
    for (const c of crossings) {
      const cLat = c.position.latitude;
      const cLon = c.position.longitude;
      let bestLeg = -1;
      let bestDist = Infinity;
      for (let i = 0; i < nodes.length - 1; i++) {
        const fromIdx = nodes[i].index;
        const toIdx = nodes[i + 1].index;
        for (let ci = fromIdx; ci <= toIdx && ci < coords.length; ci++) {
          const d = haversineDist(cLat, cLon, coords[ci][1], coords[ci][0]);
          if (d < bestDist) {
            bestDist = d;
            bestLeg = i;
          }
        }
      }
      if (bestLeg >= 0 && bestDist < 500) {
        if (!result[bestLeg]) result[bestLeg] = [];
        result[bestLeg].push(c);
      }
    }
    return result;
  }

  function formatTime(totalHours) {
    if (totalHours <= 0 || !isFinite(totalHours)) return "";
    // Whole minutes first, or 1:59:40 reads as "1h 60m".
    const total = Math.round(Math.round(totalHours * 3600) / 60);
    const hours = Math.floor(total / 60);
    const mins = total % 60;
    if (hours > 0) return hours + "h " + mins + "m";
    return mins + "m";
  }

  function fmtDist(meters) {
    if (meters == null || !isFinite(meters)) return "";
    const cat = unitsConfig.distance;
    const formula = cat && cat.formula;
    const symbol = cat && cat.symbol ? cat.symbol : "NM";
    const v = formula ? evalFormula(formula, meters) : meters / 1852;
    return v.toFixed(1) + " " + symbol;
  }

  function fmtDepth(m) {
    if (m == null || !isFinite(m)) return "";
    const cat = unitsConfig.depth;
    if (cat && cat.formula) {
      const v = evalFormula(cat.formula, m);
      const sym = cat.symbol || cat.targetUnit || "m";
      return v.toFixed(1) + " " + sym;
    }
    return m.toFixed(1) + " m";
  }

  function fmtHeight(m) {
    if (m == null || !isFinite(m)) return "";
    const cat = unitsConfig.length;
    if (cat && cat.formula) {
      const v = evalFormula(cat.formula, m);
      const sym = cat.symbol || cat.targetUnit || "m";
      return v.toFixed(1) + " " + sym;
    }
    return m.toFixed(1) + " m";
  }

  /**
   * Fill the route pane from a route result: warnings, then each route point
   * with the leg after it (distance, time, the bridges and locks on that leg
   * with their waits, and the waters it runs through). Clears the pane when
   * there is no route. Also runs again on a speed change or late config;
   * the section picked on the route line is restored afterwards.
   *
   * @param {object|null} geoJson - The route result as returned by the server.
   */
  function renderRoutePane(geoJson) {
    const pane = document.getElementById("route-pane");
    const emptyEl = document.getElementById("route-pane-empty");
    const warningsEl = document.getElementById("route-warnings");
    const nodesEl = document.getElementById("route-nodes");

    if (!geoJson) {
      clearRoutePane();
      return;
    }

    const coords = getAllCoords(geoJson);
    if (coords.length < 2) {
      clearRoutePane();
      return;
    }
    state.warnLocations = [];

    const totalDistM =
      geoJson.totalDistance ||
      (geoJson.features &&
        geoJson.features[0] &&
        geoJson.features[0].properties &&
        geoJson.features[0].properties.totalDistance) ||
      0;

    let segments = [];
    const firstFeature = geoJson.features && geoJson.features[0];
    const firstProps = firstFeature && firstFeature.properties;
    if (firstProps && firstProps.segments && firstProps.segments.length > 0) {
      segments = firstProps.segments;
    } else if (geoJson.features && geoJson.features.length > 1) {
      for (const f of geoJson.features) {
        segments.push({
          distance: f.properties.distance != null ? f.properties.distance : 0,
          minDepth: f.properties.minDepth != null ? f.properties.minDepth : -1,
          minDepthKnown: f.properties.minDepthKnown,
          maxAirDraft:
            f.properties.maxAirDraft != null ? f.properties.maxAirDraft : -1,
          isFairway:
            f.properties.isFairway != null ? f.properties.isFairway : false,
          // Carried through, or the passage depth never reaches the leg
          // aggregation below — and this is the branch that actually runs,
          // since the server splits the route into one feature per segment.
          minDepthAtPassage: f.properties.minDepthAtPassage,
          tideRiseM: f.properties.tideRiseM,
        });
      }
    }
    // Prefer the server-computed itinerary (single source of truth: via/turn
    // classification, chainage, per-leg aggregates and crossings all come from
    // the exact graph edges). Client-side extraction remains only as a
    // fallback for older servers reached via the API-URL override.
    // Local coord index for hover/highlight, from the server's own vertex
    // index; an itinerary without one is treated as absent.
    const itinIdx = itineraryCoordIndices(geoJson);
    const itinerary = itinIdx ? geoJson.itinerary : null;
    const nodes = itinerary
      ? itinerary.map((p, k) => ({
          index: itinIdx[k],
          lat: p.latitude,
          lng: p.longitude,
          cumDistKm: p.distanceFromStart / 1000,
          heading: p.courseToNext || 0,
          bearingChange: Math.abs(p.turn || 0),
          signedChange: p.turn || 0,
          isStart: p.kind === "start",
          isEnd: p.kind === "end",
          _viaIdx: p.kind === "via" ? p.viaIndex || 0 : undefined,
          leg: p.leg || null,
        }))
      : extractMajorNodes(coords);
    // Cumulative time straight from the server's legs. Without this the
    // collapsed row shows distance/speed while the expanded leg shows the
    // tide- and wait-corrected time, and the two disagree.
    if (itinerary) {
      let cum = 0;
      let exact = true;
      for (const n of nodes) {
        n.cumSeconds = exact ? cum : null;
        if (n.leg && typeof n.leg.seconds === "number") cum += n.leg.seconds;
        else if (n.leg) exact = false;
      }
    }
    // Pass features only in the multi-feature (format 2) case so the function
    // can walk actual geometry lengths instead of assuming 1 coord per segment.
    const segFeatures =
      geoJson.features && geoJson.features.length > 1 ? geoJson.features : null;
    const segRanges = itinerary
      ? null
      : mapSegmentsToCoordRanges(segments, segFeatures);

    // Overall warnings
    warningsEl.innerHTML = "";
    const overallWarnings = geoJson.warnings || [];
    for (const w of overallWarnings) {
      if (w.type === "start_connecting" || w.type === "end_connecting") {
        continue;
      } else if (w.type === "via_constrained" && !w.distanceMeters) {
        continue;
      } else {
        const div = document.createElement("div");
        div.className = "route-overall-warn";
        // Escaped: a warning message can quote a value straight out of the
        // request body (an ignored vessel dimension), so it is not trusted HTML.
        div.innerHTML =
          '<div class="warn-title">' +
          escapeHtml(w.type.replace(/_/g, " ")) +
          "</div>" +
          escapeHtml(w.message);
        warningsEl.appendChild(div);
      }
    }

    // Total distance summary
    const summaryEl = document.getElementById("route-summary");
    if (summaryEl && totalDistM > 0) {
      const totalKm = totalDistM / 1000;
      const totalNm = totalKm / 1.852;
      const speedKn =
        parseFloat(document.getElementById("avg-speed").value) || 5;
      // Tide-corrected total time from the server when available
      const tideActive =
        geoJson.tide &&
        geoJson.tide.enabled &&
        typeof geoJson.totalSeconds === "number";
      // Use the server's total whenever it has one, tide or not: it is the only
      // figure that counts waiting at locks, and so the only one that agrees
      // with the leg times in the route list.
      const timeH =
        typeof geoJson.totalSeconds === "number"
          ? geoJson.totalSeconds / 3600
          : speedKn > 0
            ? totalNm / speedKn
            : 0;
      const timeStr = formatTime(timeH) || "0m";

      let tideStr = "";
      if (tideActive && typeof geoJson.totalSecondsNoTide === "number") {
        const deltaMin = Math.round(
          (geoJson.totalSeconds - geoJson.totalSecondsNoTide) / 60,
        );
        // Only current stations give a current. With tide heights alone
        // (source "heights") no current was applied, so there is no time
        // difference to show — just the arrival time.
        if (geoJson.tide.source === "stations" && deltaMin !== 0) {
          const sign = deltaMin > 0 ? "+" : "\u2212";
          const col = deltaMin > 0 ? "#f59e0b" : "#22c55e";
          tideStr =
            '  \u00b7  <span style="color:' +
            col +
            '" title="Time the estimated tidal current costs or saves versus still water — minutes, not metres of tide">tide ' +
            sign +
            Math.abs(deltaMin) +
            " min</span>";
        }
        const arrival = Date.parse(geoJson.arrivalTime);
        if (Number.isFinite(arrival)) {
          const departed = planDeparture(geoJson);
          const from = departed === null ? arrival : departed;
          tideStr +=
            "  \u00b7  arr " + clockTime(from, (arrival - from) / 1000).text;
        }
      }

      summaryEl.style.display = "block";
      const waitStr =
        geoJson.totalWaitSeconds > 0
          ? '  \u00b7  <span style="color:#9bb8da" title="Included above: time held at locks and opening bridges">\u23f3 ' +
            formatTime(geoJson.totalWaitSeconds / 3600) +
            " waiting</span>"
          : "";
      summaryEl.innerHTML =
        "\u23f1 " +
        fmtDist(totalDistM) +
        "  \u00b7  " +
        timeStr +
        "  \u00b7  " +
        speedKn.toFixed(1) +
        " kn" +
        waitStr +
        tideStr;
    } else if (summaryEl) {
      summaryEl.style.display = "none";
    }

    // Via points for labeling
    const viaPoints = state.viaPoints || [];

    // Merge via points into nodes as explicit section boundaries (before crossing
    // leg mapping) — legacy path only; the server itinerary already marks vias.
    if (!itinerary && viaPoints.length > 0 && coords.length >= 2) {
      const cumDist = computeCumulativeDistances(coords);
      for (let vi = 0; vi < viaPoints.length; vi++) {
        const vp = viaPoints[vi];
        const idx = closestCoordIndex(coords, vp.lat, vp.lng);
        const existing = nodes.find((n) => Math.abs(n.index - idx) <= 1);
        if (existing) {
          existing._viaIdx = vi;
        } else {
          let hdg = 0;
          if (idx > 0) {
            hdg = bearing(
              coords[idx - 1][1],
              coords[idx - 1][0],
              coords[idx][1],
              coords[idx][0],
            );
          }
          nodes.push({
            index: idx,
            lat: coords[idx][1],
            lng: coords[idx][0],
            cumDistKm: cumDist[idx] / 1000,
            heading: hdg,
            bearingChange: 0,
            signedChange: 0,
            isStart: false,
            isEnd: false,
            _viaIdx: vi,
          });
        }
      }
      nodes.sort((a, b) => a.index - b.index);
    }

    // Crossings mapped to legs (used in both collapsed node icons and expanded
    // leg details). With a server itinerary each node carries its own
    // leg.crossings; otherwise approximate the mapping client-side.
    const crossings = geoJson.crossings || [];
    const crossingLegMap = itinerary
      ? null
      : mapCrossingsToLegs(crossings, coords, nodes);
    const legCrossingsFor = (i) =>
      itinerary
        ? (nodes[i].leg && nodes[i].leg.crossings) || []
        : crossingLegMap[i] || [];

    // Set by the first crossing that shows its times; drives the note.
    const departureMs = planDeparture(geoJson);
    let timesShown = false;

    // Nodes + legs
    nodesEl.innerHTML = "";
    if (emptyEl) emptyEl.style.display = "none";

    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const isLast = i === nodes.length - 1;

      const nodeDiv = document.createElement("div");
      nodeDiv.className = "route-node";
      if (node.isStart) nodeDiv.classList.add("start");
      if (node.isEnd) nodeDiv.classList.add("dest");

      let label = "";
      if (node.isStart) label = "Start";
      else if (node.isEnd) label = "Destination";
      else if (node._viaIdx !== undefined) label = "Via " + (node._viaIdx + 1);
      else label = "Turn " + i;

      const speedKn =
        parseFloat(document.getElementById("avg-speed").value) || 5;
      const cumDistNm = node.cumDistKm / 1.852;
      const cumTimeH =
        typeof node.cumSeconds === "number"
          ? node.cumSeconds / 3600
          : speedKn > 0
            ? cumDistNm / speedKn
            : 0;
      const cumTimeStr = formatTime(cumTimeH);

      // Build collapsed crossing icons for the following leg
      let crossingHtml = "";
      if (!isLast) {
        const legCrossings = legCrossingsFor(i);
        if (legCrossings.length > 0) {
          // Merge crossings of one structure (fixed + opening)
          const grouped = groupCrossingsByStructure(legCrossings);
          const icons = [];
          for (const [, entries] of grouped) {
            const { main, color, bridges, cable } = crossingGroupStyle(entries);
            icons.push(
              '<span class="node-crossing-icon' +
                crossingLinkClass(main) +
                '"' +
                crossingLinkAttrs(main) +
                ' style="background:' +
                color +
                '">' +
                poiIcon(
                  main.type,
                  { subtype: main.subtype, kind: main.kind },
                  14,
                ) +
                "</span>",
            );
            // If both fixed and opening exist, show the opening icon too
            const opening = bridges.find((e) => e.subtype === "opening");
            if (opening && bridges.some((e) => e.subtype === "fixed")) {
              icons.push(
                '<span class="node-crossing-icon' +
                  crossingLinkClass(opening) +
                  '"' +
                  crossingLinkAttrs(opening) +
                  ' style="background:#22c55e">' +
                  poiIcon("bridge", { subtype: "opening" }, 14) +
                  "</span>",
              );
            }
            // A power-line span of a bridge gets its own pylon
            if (cable) {
              icons.push(
                '<span class="node-crossing-icon' +
                  crossingLinkClass(cable) +
                  '"' +
                  crossingLinkAttrs(cable) +
                  ' style="background:' +
                  CABLE_COLOR +
                  '">' +
                  poiIcon("bridge", { kind: "cable" }, 14) +
                  "</span>",
              );
            }
          }
          crossingHtml =
            '<div class="node-crossings">' + icons.join("") + "</div>";
        }
      }

      nodeDiv.innerHTML =
        '<div class="node-label-row">' +
        '<span class="node-label">' +
        label +
        "</span>" +
        '<span class="node-coords">' +
        fmtCoord(node.lat, node.lng) +
        "</span>" +
        "</div>" +
        '<div class="node-dist">\u25b8 ' +
        fmtDist(node.cumDistKm * 1000) +
        (cumTimeStr ? " \u23f1 " + cumTimeStr : "") +
        (node.heading ? " \u2192 " + Math.round(node.heading) + "\u00b0" : "") +
        "</div>" +
        crossingHtml;

      // For hover highlighting: store the coord range of the following leg
      if (!isLast) {
        const nextNode = nodes[i + 1];
        nodeDiv.dataset.coordFrom = node.index;
        nodeDiv.dataset.coordTo = nextNode.index;
      }
      nodeDiv.dataset.lat = node.lat;
      nodeDiv.dataset.lng = node.lng;

      nodesEl.appendChild(nodeDiv);

      // Leg between this node and next
      if (!isLast) {
        const nextNode = nodes[i + 1];
        const legDiv = document.createElement("div");
        legDiv.className = "route-leg";
        legDiv.dataset.coordFrom = node.index;
        legDiv.dataset.coordTo = nextNode.index;

        const legWarnings = [];
        const chartNotes = [];
        let legWorst = null;
        let legWarnCount = 0;

        // Aggregate leg attributes: from the server itinerary when present,
        // else from the client-side segment→coord-range mapping (legacy).
        let minDepth = Infinity,
          minDepthAtPassage = Infinity,
          minWidth = Infinity,
          maxAirDraft = Infinity;
        let legDist = 0,
          hasLegData = false;
        if (itinerary) {
          if (node.leg) {
            hasLegData = true;
            legDist = node.leg.distance || 0;
            if (node.leg.minDepth != null) minDepth = node.leg.minDepth;
            if (node.leg.minDepthAtPassage != null)
              minDepthAtPassage = node.leg.minDepthAtPassage;
            if (node.leg.minWidth != null) minWidth = node.leg.minWidth;
            if (node.leg.maxAirDraft != null)
              maxAirDraft = node.leg.maxAirDraft;
          }
        } else {
          const legSegs = getSegmentsForLeg(
            segRanges,
            node.index,
            nextNode.index,
          );
          hasLegData = legSegs.length > 0;
          for (const s of legSegs) {
            // minDepthKnown (schema_version >= 2) tells known apart from
            // unknown; older rows/servers don't send it, so fall back to the
            // legacy sign convention. Without this, a real charted drying
            // height (a negative minDepth) gets treated as "no data" and
            // dropped from the leg minimum, understating how shallow the leg
            // really is.
            const sDepthKnown =
              s.minDepthKnown != null ? s.minDepthKnown : s.minDepth >= 0;
            if (s.minDepth !== null && s.minDepth !== undefined && sDepthKnown)
              minDepth = Math.min(minDepth, s.minDepth);
            if (
              s.minDepthAtPassage !== null &&
              s.minDepthAtPassage !== undefined
            )
              minDepthAtPassage = Math.min(
                minDepthAtPassage,
                s.minDepthAtPassage,
              );
            if (
              s.minWidth !== null &&
              s.minWidth !== undefined &&
              s.minWidth >= 0
            )
              minWidth = Math.min(minWidth, s.minWidth);
            if (
              s.maxAirDraft !== null &&
              s.maxAirDraft !== undefined &&
              s.maxAirDraft >= 0
            )
              maxAirDraft = Math.min(maxAirDraft, s.maxAirDraft);
            legDist += s.distance;
          }
        }

        if (hasLegData) {
          // Shallow / narrow for this vessel, level and text decided by the
          // server against the dimensions the route was planned for.
          if (node.leg && node.leg.warnings)
            for (const lw of node.leg.warnings)
              legWarnings.push({
                level: lw.level,
                html: escapeHtml(lw.message),
                at: lw.at || [],
              });

          const legKm = legDist / 1000;
          const legNm = legKm / 1.852;
          // Prefer the server's tide-corrected leg time over the speed estimate
          const legSeconds =
            itinerary && node.leg && typeof node.leg.seconds === "number"
              ? node.leg.seconds
              : null;
          const legCurrentKn =
            itinerary && node.leg && typeof node.leg.currentKn === "number"
              ? node.leg.currentKn
              : null;
          const legTimeH =
            legSeconds !== null
              ? legSeconds / 3600
              : speedKn > 0
                ? legNm / speedKn
                : 0;
          const legTimeStr = formatTime(legTimeH);

          let html =
            '<div class="leg-stat"><span>Distance</span><span class="leg-val">' +
            fmtDist(legDist) +
            "</span></div>";
          if (legTimeStr)
            html +=
              '<div class="leg-stat"><span>Time</span><span class="leg-val">' +
              legTimeStr +
              "</span></div>";
          // Part of the leg time above, called out so an hour spent at a lock
          // does not look like slow sailing.
          const legWaitSeconds =
            itinerary && node.leg && typeof node.leg.waitSeconds === "number"
              ? node.leg.waitSeconds
              : 0;
          if (legWaitSeconds > 0) {
            html +=
              '<div class="leg-stat"><span>Waiting</span><span class="leg-val" style="color:#9bb8da">' +
              formatTime(legWaitSeconds / 3600) +
              "</span></div>";
          }
          if (legCurrentKn !== null) {
            const cCol =
              legCurrentKn >= 0.05
                ? "#22c55e"
                : legCurrentKn <= -0.05
                  ? "#f59e0b"
                  : "#9bb8da";
            html +=
              '<div class="leg-stat"><span>Current (est)</span><span class="leg-val" style="color:' +
              cCol +
              '">' +
              (legCurrentKn > 0 ? "+" : "") +
              legCurrentKn.toFixed(1) +
              " kn</span></div>";
          }
          if (minDepth !== Infinity)
            html +=
              '<div class="leg-stat"><span>Min Depth</span><span class="leg-val">' +
              fmtDepth(minDepth) +
              "</span></div>";
          if (minDepthAtPassage !== Infinity && minDepthAtPassage > minDepth) {
            const rise = minDepthAtPassage - minDepth;
            html +=
              '<div class="leg-stat"><span title="Charted depth plus the tide risen by the time you are here">Depth at passage</span><span class="leg-val" style="color:#22c55e">' +
              fmtDepth(minDepthAtPassage) +
              " (tide +" +
              fmtDepth(rise) +
              ")</span></div>";
          }
          // 999 m is the graph's "no width limit", not a real width.
          if (minWidth !== Infinity && minWidth < 999)
            html +=
              '<div class="leg-stat"><span>Min Width</span><span class="leg-val">' +
              minWidth.toFixed(1) +
              " m</span></div>";
          // 999 m is the graph's "no air draft limit", like width above.
          if (maxAirDraft !== Infinity && maxAirDraft < 999)
            html +=
              '<div class="leg-stat"><span>Max Air Draft</span><span class="leg-val">' +
              fmtHeight(maxAirDraft) +
              "</span></div>";

          // Crossings on this leg (grouped by structure)
          const legCrossings = legCrossingsFor(i);
          if (legCrossings.length > 0) {
            const grouped = groupCrossingsByStructure(legCrossings);
            for (const [, entries] of grouped) {
              // Color: fixed bridge = red, lock = yellow, opening = green,
              // power line = slate
              const { main, color, bridges, cable } =
                crossingGroupStyle(entries);
              // Span info (subtype/height) is baked into c.name by the server
              // when known (e.g. "... (opening span)", "... (opening, closed
              // 6.6m)" / "... (fixed, 18.4m)").
              // Only synthesize a separate badge for older/raw data that lacks it.
              let info = "";
              // A crossing with a non-bridge `kind` always has its suffix
              // ("(power line, 38.8m)") from the server.
              if (
                main.type === "bridge" &&
                !(main.kind && main.kind !== "bridge") &&
                !/\((?:opening(?: span|,[^)]*)|fixed(?:,[^)]*)?)\)/.test(
                  main.name,
                )
              ) {
                const fixedEntry = bridges.find((e) => e.subtype === "fixed");
                const hasOpening = bridges.some((e) => e.subtype === "opening");
                if (fixedEntry && fixedEntry.height) {
                  info = fmtHeight(fixedEntry.height);
                  if (hasOpening) info += " / opening";
                } else if (hasOpening) {
                  info = "opening";
                }
              }
              // Every wait is charged to exactly one crossing, so summing the
              // group is safe and names the thing you wait for.
              const waitS = entries.reduce(
                (t, e) => t + (e.waitSeconds || 0),
                0,
              );
              const times = groupTimeEntries(entries, main)
                .map((e) => crossingTimeParts(departureMs, e))
                .filter(Boolean);
              if (times.length > 0) timesShown = true;
              // "pass …" sits where the wait did; "arr · ⏳ · dep" is too long
              // for the row and gets a line of its own.
              const inRow = times.length === 1 && times[0].length === 1;
              let atRight = "";
              if (inRow) atRight = crossingTimesHtml(times[0]);
              else if (times.length === 0 && waitS > 0)
                atRight = "\u23f3 " + formatTime(waitS / 3600);
              html +=
                '<div class="leg-crossing' +
                crossingLinkClass(main) +
                '"' +
                crossingLinkAttrs(main) +
                ">" +
                '<span class="leg-crossing-icon" style="background:' +
                color +
                '">' +
                poiIcon(
                  main.type,
                  { subtype: main.subtype, kind: main.kind },
                  16,
                ) +
                "</span>" +
                (cable
                  ? '<span class="leg-crossing-icon" style="background:' +
                    CABLE_COLOR +
                    '">' +
                    poiIcon("bridge", { kind: "cable" }, 16) +
                    "</span>"
                  : "") +
                escapeHtml(main.name) +
                (info
                  ? '<span class="crossing-type"> ' + info + "</span>"
                  : "") +
                (atRight
                  ? '<span class="crossing-wait">' + atRight + "</span>"
                  : "") +
                "</div>";
              for (const parts of inRow ? [] : times)
                html +=
                  '<div class="leg-crossing-note leg-crossing-times">' +
                  crossingTimesHtml(parts) +
                  "</div>";
              // A span low enough to pass closed charges no wait; the server
              // says why, so the skipped wait stays visible.
              for (const e of entries) {
                if (e.note)
                  html +=
                    '<div class="leg-crossing-note">' +
                    escapeHtml(e.note) +
                    "</div>";
              }
            }
          }

          // Which waters the leg runs through, and what the database says
          // about them (rendered as sent: the server decides, not us).
          const waters = itinerary && node.leg && node.leg.waters;
          if (waters && waters.length > 0) {
            if (
              waters.some(function (w) {
                return w.name || !(w.warnings || []).every(isChartNote);
              })
            )
              html +=
                '<div class="leg-stat"><span>Waters</span><span class="leg-val">' +
                waters
                  .map(function (w) {
                    return (
                      fmtDist(w.distance) +
                      (w.name ? " " + escapeHtml(w.name) : "")
                    );
                  })
                  .join(", then ") +
                "</span></div>";
            for (const w of waters)
              for (const ww of w.warnings || [])
                if (isChartNote(ww)) addChartNote(chartNotes, ww);
                else
                  legWarnings.push({
                    level: ww.level,
                    html: escapeHtml(
                      (w.name ? w.name + ": " : "") + (ww.message || ww.type),
                    ),
                    at: ww.at || [],
                  });
          }

          // Worst first, then dedupe by text so a repeat keeps its worst level.
          legWarnings.forEach(function (w, i) {
            w.i = i;
          });
          // Index tiebreak: Chrome 66's sort is unstable past 10 items.
          legWarnings.sort(function (a, b) {
            return (
              WARN_SEV_ORDER[a.level] - WARN_SEV_ORDER[b.level] || a.i - b.i
            );
          });
          const seenWarn = new Map();
          /**
           * Keep the first of each text; a repeat's locations go to it.
           * @param {object} w A leg warning entry.
           * @returns {boolean} Whether to keep it.
           */
          const uniqueWarn = legWarnings.filter(function (w) {
            const kept = seenWarn.get(w.html);
            if (kept) {
              kept.at = kept.at.concat(w.at);
              return false;
            }
            seenWarn.set(w.html, w);
            return true;
          });
          for (const w of uniqueWarn)
            html +=
              '<div class="leg-warn lvl-' +
              w.level +
              warnLinkAttrs(w.at) +
              '">' +
              sevBadge(w.level) +
              '<span class="leg-warn-text">' +
              w.html +
              "</span></div>";
          legWorst = uniqueWarn.length > 0 ? uniqueWarn[0].level : null;
          legWarnCount = uniqueWarn.length;

          legDiv.innerHTML = html;
        } else {
          legDiv.innerHTML =
            '<div class="leg-stat" style="color:#6d96c0">— no segment data —</div>';
        }
        nodesEl.appendChild(legDiv);

        if (chartNotes.length > 0) {
          nodeDiv.insertAdjacentHTML("beforeend", chartNotesHtml(chartNotes));
          wireChartNotes(nodeDiv.lastElementChild);
        }

        if (legWorst) {
          const row = nodeDiv.querySelector(".node-label-row");
          if (row)
            row.insertAdjacentHTML(
              "beforeend",
              sevBadge(
                legWorst,
                "node-warn",
                legWarnCount + (legWarnCount === 1 ? " warning" : " warnings"),
              ),
            );
          // Info-only legs stay collapsed: only danger/caution auto-expand.
          if (legWorst !== "info") nodeDiv.classList.add("has-warn");
        }
      }
    }

    const noteEl = document.getElementById("route-time-note");
    noteEl.textContent = crossingTimesNote(departureMs);
    noteEl.style.display = timesShown && totalDistM > 0 ? "block" : "none";

    // Expand pane + auto-expand first warned leg
    pane.classList.remove("collapsed");
    document.getElementById("route-pane-tab").textContent = "\u25c0";
    const firstWarnLeg = nodesEl.querySelector(
      ".route-node.has-warn + .route-leg",
    );
    if (firstWarnLeg) firstWarnLeg.classList.add("expanded");

    // A rebuild (speed change, late config) keeps the section picked on the
    // route line; a new route clears it before rendering.
    const sel = state.selectedRange;
    if (sel) {
      nodesEl.querySelectorAll(".route-leg").forEach(function (el) {
        if (
          parseInt(el.dataset.coordFrom, 10) === sel.fromIdx &&
          parseInt(el.dataset.coordTo, 10) === sel.toIdx
        ) {
          el.classList.add("expanded", "selected");
          const prev = el.previousElementSibling;
          if (prev && prev.classList.contains("route-node"))
            prev.classList.add("selected");
        }
      });
    }

    enrichRoutePaneWithPoiNames(nodes, nodesEl);
    updateRouteTitle();
  }

  // Display order of the server's warning levels, worst first.
  const WARN_SEV_ORDER = { danger: 0, caution: 1, info: 2 };

  /**
   * CSS-drawn severity badge (glyph comes from ::before, no emoji). Danger
   * and caution share the "!" glyph, so the badge names its level for
   * screen readers and in its tooltip.
   * @param {string} level The server's level: "danger", "caution" or "info".
   * @param {string} [extraClass] Extra class names.
   * @param {string} [title] What else the badge stands for, after the level.
   * @returns {string} The badge HTML.
   */
  function sevBadge(level, extraClass, title) {
    const label = escapeHtml(title ? level + ", " + title : level);
    return (
      '<span class="sev-badge lvl-' +
      level +
      (extraClass ? " " + extraClass : "") +
      '" role="img" aria-label="' +
      label +
      '" title="' +
      label +
      '"></span>'
    );
  }

  /**
   * Whether a warning is a general note from the chart. Those share one line
   * per section, with the texts in a popup. One the server calls a danger is
   * listed like any other warning.
   * @param {object} w A warning of a water part.
   * @returns {boolean}
   */
  function isChartNote(w) {
    return w.chartNote === true && w.level !== "danger";
  }

  /**
   * Add a chart note to a section's list; a repeat only adds its locations.
   * @param {object[]} notes The list so far: { level, text, at }.
   * @param {object} w The warning.
   */
  function addChartNote(notes, w) {
    const text = w.message || w.type;
    const have = notes.find(function (n) {
      return n.text === text;
    });
    if (have) {
      have.at = have.at.concat(w.at || []);
      if (w.level === "caution") have.level = w.level;
    } else notes.push({ level: w.level, text: text, at: w.at || [] });
  }

  /**
   * One line with the number of chart notes, and the popup with their texts.
   * @param {object[]} notes From addChartNote, at least one.
   * @returns {string} The HTML; give the element to wireChartNotes.
   */
  function chartNotesHtml(notes) {
    const worst = notes.some(function (n) {
      return n.level === "caution";
    })
      ? "caution"
      : "info";
    return (
      '<div class="chart-notes"><div class="chart-notes-line lvl-' +
      worst +
      '" tabindex="0" role="button" aria-expanded="false">' +
      sevBadge(worst) +
      "<span>" +
      notes.length +
      (notes.length === 1 ? " chart note" : " chart notes") +
      '</span></div><div class="chart-notes-popup" tabindex="-1">' +
      notes
        .map(function (n) {
          return (
            '<div class="chart-note' +
            warnLinkAttrs(n.at) +
            '">' +
            escapeHtml(n.text) +
            "</div>"
          );
        })
        .join("") +
      "</div></div>"
    );
  }

  /**
   * Open the popup of a chart notes line by tap, click or keyboard focus, and
   * close it on a second tap, on Escape or when the focus goes elsewhere.
   * Mouse-over is done in CSS.
   * @param {HTMLElement} box The element chartNotesHtml made.
   */
  function wireChartNotes(box) {
    const line = box.firstElementChild;
    // A press also moves the focus here, which opens the popup before the
    // click: remember how it was.
    let wasOpen = null;
    const isOpen = function () {
      return box.classList.contains("open");
    };
    // "shut" keeps it closed until the mouse comes back to it.
    const set = function (on) {
      box.classList.toggle("open", on);
      box.classList.toggle("shut", !on);
      line.setAttribute("aria-expanded", String(on));
    };
    line.addEventListener("mousedown", function () {
      wasOpen = isOpen();
    });
    box.addEventListener("mouseenter", function () {
      box.classList.remove("shut");
    });
    box.addEventListener("focusin", function () {
      set(true);
    });
    box.addEventListener("focusout", function (e) {
      if (!box.contains(e.relatedTarget)) set(false);
    });
    line.addEventListener("click", function () {
      set(wasOpen === null ? !isOpen() : !wasOpen);
      wasOpen = null;
    });
    box.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        line.focus(); // it would be lost with a text that had it
        set(false);
      } else if (e.target === line && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        set(!isOpen());
      }
    });
  }

  /**
   * What to call one end of the route: a name the user picked (search, a POI
   * on the map) wins; else the server's name for that end of the route (a
   * nearby POI or the water it is in); else the nearest POI looked up for
   * the end where it is now.
   *
   * @param {"start"|"dest"} which - The end.
   * @returns {string} The name, or "" when there is none.
   */
  function endName(which) {
    const picked = which === "start" ? state.startPoiName : state.destPoiName;
    if (picked) return picked;
    const itin = (state.lastGeoJson && state.lastGeoJson.itinerary) || [];
    if (itin.length > 1) {
      const p = which === "start" ? itin[0] : itin[itin.length - 1];
      if (p.name) return p.name;
    }
    const near = state.nearPoi[which];
    const at = which === "start" ? state.startLatLng : state.destLatLng;
    if (near && near.name && at && near.lat === at.lat && near.lng === at.lng)
      return near.name;
    return "";
  }

  function updateRouteTitle() {
    const titleEl = document.querySelector("#route-pane-inner .panel-title");
    if (!titleEl) return;
    const sn = endName("start");
    const dn = endName("dest");
    if (sn && dn) {
      state.routeName = sn + " → " + dn;
      titleEl.textContent = sn + " → " + dn;
    } else if (dn) {
      state.routeName = "Route to " + dn;
      titleEl.textContent = "Route to " + dn;
    } else if (sn) {
      state.routeName = "From " + sn;
      titleEl.textContent = "From " + sn;
    } else {
      state.routeName = "";
      titleEl.textContent = "Route";
    }
  }

  function haversineDist(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLng = ((lng2 - lng1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos((lat1 * Math.PI) / 180) *
        Math.cos((lat2 * Math.PI) / 180) *
        Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function enrichRoutePaneWithPoiNames(nodes, nodesEl) {
    if (!nodes || nodes.length < 2 || !nodesEl) return;
    let minLat = Infinity,
      maxLat = -Infinity,
      minLon = Infinity,
      maxLon = -Infinity;
    for (const n of nodes) {
      if (n.lat < minLat) minLat = n.lat;
      if (n.lat > maxLat) maxLat = n.lat;
      if (n.lng < minLon) minLon = n.lng;
      if (n.lng > maxLon) maxLon = n.lng;
    }
    const buf = 0.02;
    const bboxStr =
      (minLon - buf).toFixed(4) +
      "," +
      (minLat - buf).toFixed(4) +
      "," +
      (maxLon + buf).toFixed(4) +
      "," +
      (maxLat + buf).toFixed(4);
    fetch(
      getApiBase() +
        "/signalk/v1/api/router/pois?bbox=" +
        bboxStr +
        "&limit=500",
    )
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (data) {
        if (!data || !data.pois) return;
        var pois = data.pois;
        var nodeEls = nodesEl.querySelectorAll(".route-node");
        for (var i = 0; i < nodeEls.length; i++) {
          var el = nodeEls[i];
          var existing = el.querySelectorAll(".node-poi");
          for (var k = 0; k < existing.length; k++) existing[k].remove();
          if (i >= nodes.length) continue;
          var node = nodes[i];
          var bestDist = Infinity,
            bestPoi = null;
          for (var j = 0; j < pois.length; j++) {
            var p = pois[j];
            var d = haversineDist(node.lat, node.lng, p.lat, p.lon);
            if (d < bestDist && d <= 250) {
              bestDist = d;
              bestPoi = p;
            }
          }
          if (bestPoi) {
            var poiLine = document.createElement("div");
            poiLine.className = "node-poi";
            poiLine.textContent =
              "near " + (bestPoi.displayName || bestPoi.name);
            el.appendChild(poiLine);
          }
        }
      })
      .catch(function () {});
  }

  /**
   * The grouping key of a crossing: type + the server's `structure` id + its
   * `passage` (which pass through the structure; absent from an older server,
   * read as one pass). Without a structure id the entry is its own key.
   */
  function crossingGroupKey(c) {
    if (!c.structure) return c;
    return (
      c.type + ":" + c.structure + ":" + (c.passage == null ? "" : c.passage)
    );
  }

  /**
   * Groups crossings by type, the server's `structure` id and `passage` (the
   * pass through it): entries sharing all three are spans of one structure
   * passed once. The type is part of the key because a span carried over a
   * lock head has the lock as its whole, so the lock and that bridge share
   * one id: keyed by id alone the lock was merged into the bridge's row and
   * never shown. Entries without an id each
   * stay on their own, never merged by name (many bridges and locks share a
   * name).
   * @param {object[]} crossings Itinerary crossings, in route order.
   * @returns {Map<*, object[]>} Groups in first-seen order.
   */
  function groupCrossingsByStructure(crossings) {
    const grouped = new Map();
    for (const c of crossings) {
      const key = crossingGroupKey(c);
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(c);
    }
    return grouped;
  }

  /**
   * How one structure group is drawn. A span's own `kind` wins over its
   * whole's, so a bridge can have a power-line span: the group then shows the
   * bridge (from its non-cable spans) plus a pylon badge, whatever the order.
   * @param {object[]} entries Crossings of one structure.
   * @returns {{main: object, color: string, bridges: object[],
   *   cable: object|undefined}} `main` is the entry named and linked,
   *   `bridges` the entries the bridge badge and height come from, `cable` the
   *   power-line entry to badge separately (undefined when `main` is one).
   */
  function crossingGroupStyle(entries) {
    const e0 = entries[0];
    if (e0.type === "lock")
      return { main: e0, color: "#f59e0b", bridges: entries, cable: undefined };
    const nonCable = entries.filter((e) => e.kind !== "cable");
    if (nonCable.length === 0)
      return { main: e0, color: CABLE_COLOR, bridges: [], cable: undefined };
    return {
      main: nonCable[0],
      color: nonCable.some((e) => e.subtype === "fixed")
        ? "#ef4444"
        : "#22c55e",
      bridges: nonCable,
      cable: entries.find((e) => e.kind === "cable"),
    };
  }
  /**
   * Crossings with a position can be clicked to pan the map to them.
   * @param {object} c An itinerary crossing.
   * @returns {{latitude: number, longitude: number}|null} Its position, or
   *   null when it has no usable one (missing, or outside ±90/±180, which
   *   Leaflet would clamp to somewhere else).
   */
  function crossingLatLng(c) {
    const p = c && c.position;
    if (
      p &&
      typeof p.latitude === "number" &&
      typeof p.longitude === "number" &&
      Math.abs(p.latitude) <= 90 &&
      Math.abs(p.longitude) <= 180
    )
      return p;
    return null;
  }
  /**
   * Extra class for a crossing element: " crossing-link" when it has a
   * position, else "".
   * @param {object} c An itinerary crossing.
   * @returns {string}
   */
  function crossingLinkClass(c) {
    return crossingLatLng(c) ? " crossing-link" : "";
  }
  /**
   * Data and accessibility attributes that make a crossing element a map
   * link; "" when it has no position.
   * @param {object} c An itinerary crossing.
   * @returns {string} Attribute HTML, starting with a space.
   */
  function crossingLinkAttrs(c) {
    const p = crossingLatLng(c);
    return p
      ? ' data-lat="' +
          p.latitude +
          '" data-lng="' +
          p.longitude +
          '" title="Show on map" tabindex="0" role="button"'
      : "";
  }

  /**
   * Closes a leg warning's class attribute: with locations from the server it
   * becomes a map link (" warn-link"), remembered in state.warnLocations.
   * Only the locations decide this, never the warning's type, so a new kind
   * of server warning links up without a change here.
   * @param {object[]} at The warning's `at` locations (may be empty).
   * @returns {string} Class suffix and attributes, ending inside the open
   *   class attribute's quote.
   */
  function warnLinkAttrs(at) {
    if (!at || at.length === 0) return "";
    state.warnLocations.push(at);
    return (
      ' warn-link" data-warn="' +
      (state.warnLocations.length - 1) +
      '" title="Show on map" tabindex="0" role="button'
    );
  }

  /**
   * On the bottom-sheet layout the pane covers the map: lower it after
   * jumping to something on the map.
   */
  function lowerPaneOnSmallScreens() {
    if (
      window.matchMedia &&
      window.matchMedia("(max-width: 700px), (max-height: 500px)").matches
    ) {
      document.getElementById("route-pane").classList.add("collapsed");
      document.getElementById("route-pane-tab").textContent = "\u25b6";
    }
  }

  /**
   * Show a leg warning's server locations on the map: fit the map to them,
   * keep the stretches emphasised as a picked section, ring the points.
   * @param {object[]} at The warning's `at` locations.
   * @param {HTMLElement} legEl The pane leg the warning is listed under.
   */
  function showWarningOnMap(at, legEl) {
    const vertexIdx = serverVertexIndex(state.lastGeoJson);
    let bounds = null;
    const ranges = [];
    const lines = [];
    const points = [];
    for (const l of at) {
      const b = l.bounds;
      if (!b || b.length !== 4) continue;
      const lb = L.latLngBounds([b[1], b[0]], [b[3], b[2]]);
      bounds = bounds ? bounds.extend(lb) : lb;
      if (l.position)
        points.push(L.latLng(l.position.latitude, l.position.longitude));
      else if (l.ends) {
        // Feature k starts at route vertex k.
        const between = state.lastGeoJson.features
          .slice(l.coordIndex + 1, l.toCoordIndex)
          .map(function (f) {
            return f.geometry.coordinates[0];
          });
        lines.push(
          [l.ends[0]].concat(between, [l.ends[1]]).map(function (c) {
            return [c[1], c[0]];
          }),
        );
      } else if (vertexIdx) {
        const f = vertexIdx[l.coordIndex];
        const t = vertexIdx[l.toCoordIndex];
        if (f !== undefined && t !== undefined && t > f)
          ranges.push({ fromIdx: f, toIdx: t });
      }
    }
    if (!bounds) return;
    if (ranges.length === 0 && lines.length === 0 && points.length === 1)
      map.setView(points[0], Math.max(map.getZoom(), 15));
    else map.fitBounds(bounds, { padding: [40, 40], maxZoom: 16 });
    points.forEach(flashCrossing);

    // Picked like a section of the leg, so a rebuild keeps the leg open.
    document.querySelectorAll("#route-nodes .selected").forEach(function (el) {
      el.classList.remove("selected");
    });
    legEl.classList.add("selected");
    const prev = legEl.previousElementSibling;
    if (prev && prev.classList.contains("route-node"))
      prev.classList.add("selected");
    state.selectedRange = {
      fromIdx: parseInt(legEl.dataset.coordFrom, 10),
      toIdx: parseInt(legEl.dataset.coordTo, 10),
      ranges: ranges,
      lines: lines,
    };
    clearMapHighlight();
    lowerPaneOnSmallScreens();
  }

  let crossingFlash = null;
  /**
   * Briefly ring a crossing on the map after jumping to it, replacing any
   * ring still showing.
   * @param {L.LatLng} latlng
   */
  function flashCrossing(latlng) {
    if (crossingFlash) map.removeLayer(crossingFlash);
    const ring = L.circleMarker(latlng, {
      radius: 18,
      color: "#facc15",
      weight: 4,
      fill: false,
      interactive: false,
    }).addTo(map);
    crossingFlash = ring;
    setTimeout(function () {
      if (crossingFlash === ring) crossingFlash = null;
      map.removeLayer(ring);
    }, 2000);
  }

  /**
   * Empty the route pane and drop the picked section, when the route is
   * cleared or no longer complete.
   */
  function clearRoutePane() {
    clearPaneSelection();
    document.getElementById("route-warnings").innerHTML = "";
    document.getElementById("route-nodes").innerHTML = "";
    const summaryEl = document.getElementById("route-summary");
    if (summaryEl) {
      summaryEl.innerHTML = "";
      summaryEl.style.display = "none";
    }
    document.getElementById("route-time-note").style.display = "none";
    const emptyEl = document.getElementById("route-pane-empty");
    if (emptyEl) emptyEl.style.display = "";
    state.routeSegments = [];
    updateRouteTitle();
  }

  // ---- click node to expand/collapse leg details ----
  const routeNodesEl = document.getElementById("route-nodes");
  /**
   * Route pane clicks: a crossing or warning link moves the map to it; a
   * point header folds or unfolds the leg after it.
   * @param {MouseEvent} e
   */
  routeNodesEl.addEventListener("click", function (e) {
    const link = e.target.closest(".crossing-link");
    if (link) {
      const lat = parseFloat(link.dataset.lat);
      const lng = parseFloat(link.dataset.lng);
      if (!isNaN(lat) && !isNaN(lng)) {
        const ll = L.latLng(lat, lng);
        map.setView(ll, Math.max(map.getZoom(), 15));
        flashCrossing(ll);
        lowerPaneOnSmallScreens();
        return;
      }
    }
    const warnLink = e.target.closest(".warn-link");
    if (warnLink) {
      const at = state.warnLocations[parseInt(warnLink.dataset.warn, 10)];
      const inNode = warnLink.closest(".route-node"); // a chart note
      const legEl = inNode
        ? inNode.nextElementSibling
        : warnLink.closest(".route-leg");
      if (at && legEl) showWarningOnMap(at, legEl);
      return;
    }
    if (e.target.closest(".chart-notes")) return;
    const nodeEl = e.target.closest(".route-node");
    if (!nodeEl) return;
    const nextEl = nodeEl.nextElementSibling;
    if (nextEl && nextEl.classList.contains("route-leg")) {
      nextEl.classList.toggle("expanded");
    }
  });
  /**
   * Keyboard: Enter/Space on a focused crossing or warning link acts like a
   * click.
   * @param {KeyboardEvent} e
   */
  routeNodesEl.addEventListener("keydown", function (e) {
    if (e.key !== "Enter" && e.key !== " ") return;
    const link = e.target.closest(".crossing-link, .warn-link");
    if (!link) return;
    e.preventDefault();
    link.click();
  });

  // ---- hover: route pane node/leg ↔ map segments ----
  routeNodesEl.addEventListener(
    "mouseenter",
    function (e) {
      const target = e.target.closest(".route-node, .route-leg");
      if (!target) return;
      const fromIdx = parseInt(target.dataset.coordFrom, 10);
      const toIdx = parseInt(target.dataset.coordTo, 10);
      if (isNaN(fromIdx) || isNaN(toIdx)) return;
      highlightMapByCoordRange(fromIdx, toIdx);
      highlightPaneByCoordRange(fromIdx, toIdx);

      // Show junction marker at the hovered node (or start node of the leg)
      const nodeEl = target.classList.contains("route-node")
        ? target
        : target.previousElementSibling;
      if (nodeEl && nodeEl.classList.contains("route-node")) {
        const labelEl = nodeEl.querySelector(".node-label");
        const raw = labelEl ? labelEl.textContent.trim() : "";
        // Just the number; keep "Start"/"Destination" as-is
        const label =
          raw === "Start" || raw === "Destination"
            ? raw
            : raw.replace(/^Turn\s*/, "");
        const lat = parseFloat(nodeEl.dataset.lat);
        const lng = parseFloat(nodeEl.dataset.lng);
        if (!isNaN(lat) && !isNaN(lng) && label) {
          showJunctionMarker(L.latLng(lat, lng), label);
        }
      }
    },
    true,
  );

  routeNodesEl.addEventListener(
    "mouseleave",
    function (e) {
      const target = e.target.closest(".route-node, .route-leg");
      if (!target) return;
      clearBothHighlights();
    },
    true,
  );

  // ---- collapse toggle (route pane) ----
  document
    .getElementById("route-pane-tab")
    .addEventListener("click", function () {
      const pane = document.getElementById("route-pane");
      pane.classList.toggle("collapsed");
      this.textContent = pane.classList.contains("collapsed")
        ? "\u25b6"
        : "\u25c0";
    });

  // ---- Data Manager (download dialog) ----
  var dmList = document.getElementById("dm-list");
  var dmInstalledList = document.getElementById("dm-installed-list");
  var dmLoading = document.getElementById("dm-loading");
  var dmInstalledLoading = document.getElementById("dm-installed-loading");
  var dmError = document.getElementById("dm-error");
  var dmFilter = document.getElementById("dm-filter");
  var dmAvailableRegions = []; // cached catalog regions
  var dmInstalledRegions = []; // cached installed databases
  var dmNearYouKeys = {}; // country|name -> true, for regions containing the vessel position

  // Bundled world-countries backdrop (drawn behind region polygons in the minimap).
  // Loaded once from the plugin's own public dir, so it works fully offline.
  var dmCoastline = null; // parsed GeoJSON FeatureCollection, or null until loaded
  var dmCoastlineLoading = false;
  function dmLoadCoastline() {
    if (dmCoastline || dmCoastlineLoading) return;
    dmCoastlineLoading = true;
    var url = (PLUGIN_PATH || ".") + "/world-countries.json";
    fetch(url, { signal: AbortSignal.timeout(15000) })
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (geo) {
        dmCoastlineLoading = false;
        if (!geo || !geo.features) return;
        dmCoastline = geo;
        // Re-render the shared map, now with the backdrop
        if (dmAvailableRegions.length > 0) dmRenderMap();
      })
      .catch(function () {
        dmCoastlineLoading = false;
      }); // backdrop is optional; ignore failures
  }

  function getCatalogUrl() {
    return getApiBase() + "/signalk/v1/api/router/databases/available";
  }

  function getInstalledUrl() {
    return getApiBase() + "/signalk/v1/api/router/databases";
  }

  var DM_COLORS = [
    "#3b8fd4",
    "#22c55e",
    "#f59e0b",
    "#ef4444",
    "#8b5cf6",
    "#14b8a6",
    "#ec4899",
    "#f97316",
    "#06b6d4",
    "#a855f7",
  ];

  // Normalize a region/db record to a common { bbox, geom } shape.
  // Catalog (Available) uses snake_case (bounding_box / boundary_geometry);
  // installed DBs use camelCase (boundingBox / boundaryGeometry).
  function dmRegionGeo(r) {
    return {
      // r.coverage is the DatabaseCoverageEntry['bbox'] shape /databases
      // always carries for every installed record; r.boundingBox is the
      // same bbox re-exposed under the rich-metadata field name (null when
      // the file has no metadata table at all) -- kept as a fallback so
      // this stays tolerant of either key being present.
      bbox: r.bounding_box || r.boundingBox || r.coverage || null,
      geom: r.boundary_geometry || r.boundaryGeometry || null,
    };
  }

  // ---- Point-in-region geometry helpers ----
  // Ported from signalk-tidal-currents' webapp/src/lib/geo.ts (ray-casting
  // point-in-polygon, antimeridian-aware). Outer ring only — holes not
  // considered, same tradeoff as the source: fine for a coverage/inspector
  // click-test, not a precision containment check.
  function dmUnwrapRingLon(ring) {
    var out = [ring[0]];
    for (var i = 1; i < ring.length; i++) {
      var prevLon = out[i - 1][0];
      var lon = ring[i][0];
      while (lon - prevLon > 180) lon -= 360;
      while (lon - prevLon < -180) lon += 360;
      out.push([lon, ring[i][1]]);
    }
    return out;
  }
  function dmPointInRing(ring, lat, lon) {
    if (!ring || ring.length === 0) return false;
    var minLon = Infinity,
      maxLon = -Infinity;
    for (var i = 0; i < ring.length; i++) {
      var l = ring[i][0];
      if (l < minLon) minLon = l;
      if (l > maxLon) maxLon = l;
    }
    if (maxLon - minLon >= 360) return true; // full-globe ring contains everything
    var unwrapped = dmUnwrapRingLon(ring);
    var ref = unwrapped[0][0];
    var queryLon = lon;
    while (queryLon - ref > 180) queryLon -= 360;
    while (queryLon - ref < -180) queryLon += 360;
    var inside = false;
    for (
      var i2 = 0, j = unwrapped.length - 1;
      i2 < unwrapped.length;
      j = i2++
    ) {
      var xi = unwrapped[i2][0],
        yi = unwrapped[i2][1];
      var xj = unwrapped[j][0],
        yj = unwrapped[j][1];
      var intersect =
        yi > lat !== yj > lat &&
        queryLon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }
  function dmPointInGeometry(geom, lat, lon) {
    if (!geom) return false;
    if (geom.type === "Polygon") {
      var rings = geom.coordinates;
      return rings.length > 0 && dmPointInRing(rings[0], lat, lon);
    }
    if (geom.type === "MultiPolygon") {
      for (var i = 0; i < geom.coordinates.length; i++) {
        var rings2 = geom.coordinates[i];
        if (rings2.length > 0 && dmPointInRing(rings2[0], lat, lon))
          return true;
      }
      return false;
    }
    return false;
  }
  // Antimeridian-aware bbox containment (catalog convention: min_lon > max_lon means "wraps through ±180").
  function dmBboxContains(bbox, lat, lon) {
    if (!bbox) return false;
    if (lat < bbox.min_lat || lat > bbox.max_lat) return false;
    if (bbox.min_lon <= bbox.max_lon)
      return lon >= bbox.min_lon && lon <= bbox.max_lon;
    return lon >= bbox.min_lon || lon <= bbox.max_lon;
  }
  // Best-available containment test for a region record: polygon if present, else bbox.
  function dmRegionContains(r, lat, lon) {
    var rg = dmRegionGeo(r);
    if (rg.geom) return dmPointInGeometry(rg.geom, lat, lon);
    if (rg.bbox) return dmBboxContains(rg.bbox, lat, lon);
    return false;
  }

  // ---- Interactive Data Manager map (shared by both tabs) ----
  // Reuses the Leaflet instance already loaded for the main chart map (see
  // <script src=".../leaflet.js"> near the top of this file) — no new
  // dependency. Lives outside both dm-tab-* panes so switching tabs never
  // resizes/re-renders it; region styling (solid=installed vs dashed=not)
  // reflects installed state regardless of which tab is active. Renders the
  // bundled world-countries.json backdrop and catalog region polygons/bboxes
  // as real interactive layers, and hand-rolls click hit-testing
  // (dmRegionContains, above) so overlapping regions are all matched rather
  // than relying on Leaflet's topmost-layer click semantics.
  var dmMap = null;
  var dmMapRegionLayers = []; // Leaflet layers for the current region set, so they can be cleared/redrawn
  var dmMapCoastlineLayer = null;
  var dmMapVesselMarker = null;
  // Which tab's data the shared map currently draws -- 'available' (full
  // catalog, browse-to-download) or 'installed' (only what's actually on
  // disk, loaded or not). Without this the map always showed the catalog
  // regardless of the active tab, so switching to Installed never changed
  // what was drawn.
  var dmActiveTab = "available";

  function dmInitMap() {
    if (dmMap || typeof L === "undefined") return;
    var el = document.getElementById("dm-map");
    if (!el) return;
    dmMap = L.map(el, {
      center: [20, 0],
      zoom: 2,
      minZoom: 1,
      worldCopyJump: true,
      attributionControl: false,
    });
    dmMap.on("click", dmHandleMapClick);
  }

  function dmBuildTooltip(r, installed) {
    var sizeMb = (r.size_bytes / 1048576).toFixed(1);
    var statusText = installed
      ? installed.loadState === "not_loaded"
        ? "installed, not loaded"
        : installed.loadState === "disabled"
          ? "installed, disabled"
          : "installed"
      : "";
    return (
      '<div style="font-weight:600">' +
      (r.name || r.id) +
      "</div>" +
      '<div style="color:#9bb8da">' +
      (r.country || "") +
      " &middot; " +
      sizeMb +
      " MB" +
      (statusText ? " &middot; " + statusText : "") +
      "</div>"
    );
  }

  // Tooltip for the Installed tab's map, built from an installed record
  // directly (no catalog entry required -- name/country may be missing for
  // a not-yet-loaded database, see dmFetchInstalled, hence the fallbacks).
  function dmBuildInstalledTooltip(ir) {
    var displayName =
      ir.name || (ir.filename || "").replace(".sqlite", "") || "Unknown";
    var stateLabel =
      ir.loadState === "not_loaded"
        ? "not loaded"
        : ir.loadState === "loading"
          ? "loading&hellip;"
          : ir.loadState === "disabled"
            ? "disabled"
            : ir.loadState === "unsupported"
              ? "unusable (old format)"
              : "loaded";
    return (
      '<div style="font-weight:600">' +
      displayName +
      "</div>" +
      '<div style="color:#9bb8da">' +
      (ir.country ? ir.country + " &middot; " : "") +
      stateLabel +
      "</div>"
    );
  }

  // (Re)draw the backdrop + region overlays on the Data Manager map, styled
  // by install status: installed = solid/opaque, not-installed = faint/dashed.
  function dmRenderMap() {
    if (!dmMap) return;

    dmMapRegionLayers.forEach(function (layer) {
      dmMap.removeLayer(layer);
    });
    dmMapRegionLayers = [];

    if (!dmMapCoastlineLayer && dmCoastline && dmCoastline.features) {
      dmMapCoastlineLayer = L.geoJSON(dmCoastline, {
        interactive: false,
        style: {
          color: "rgba(120,170,210,0.35)",
          weight: 0.5,
          fillColor: "#1c3047",
          fillOpacity: 1,
        },
      }).addTo(dmMap);
      dmMapCoastlineLayer.bringToBack();
    }

    var bounds = [];
    var frameBounds = [];
    var hasNearYou = false;

    if (dmActiveTab === "installed") {
      // Installed tab: draw exactly what's on disk (loaded + not-loaded),
      // from each database's own coverage/boundary data -- independent of
      // whether it still has a matching catalog entry -- styled by load
      // state (solid green = loaded, dashed grey = not loaded), the same
      // convention the main chart's coverage overlay already uses.
      for (var j = 0; j < dmInstalledRegions.length; j++) {
        var ir = dmInstalledRegions[j];
        var irg = dmRegionGeo(ir);
        if (!irg.geom && !irg.bbox) continue;
        var irStyle =
          ir.loadState === "disabled"
            ? {
                // Switched off: same dashed treatment as not-loaded but in the
                // delete/warning red, so "won't load" reads differently from
                // "hasn't loaded yet".
                color: "#e07070",
                weight: 1.5,
                opacity: 0.6,
                fillColor: "#e07070",
                fillOpacity: 0.05,
                dashArray: "3,6",
              }
            : ir.loadState === "not_loaded"
              ? {
                  color: "#94a3b8",
                  weight: 1.5,
                  opacity: 0.75,
                  fillColor: "#94a3b8",
                  fillOpacity: 0.06,
                  dashArray: "6,5",
                }
              : {
                  color: "#22c55e",
                  weight: 2,
                  opacity: 0.9,
                  fillColor: "#22c55e",
                  fillOpacity: 0.14,
                };
        var irLayer = irg.geom
          ? L.geoJSON(irg.geom, { style: irStyle })
          : L.rectangle(
              [
                [irg.bbox.min_lat, irg.bbox.min_lon],
                [irg.bbox.max_lat, irg.bbox.max_lon],
              ],
              irStyle,
            );
        irLayer.bindTooltip(dmBuildInstalledTooltip(ir), {
          sticky: true,
          direction: "top",
          className: "dm-tooltip",
        });
        irLayer.addTo(dmMap);
        dmMapRegionLayers.push(irLayer);
        var ib = irLayer.getBounds ? irLayer.getBounds() : null;
        if (ib && ib.isValid()) bounds.push(ib);
      }
      frameBounds = bounds.slice();
    } else {
      // Available tab: full catalog, styled by install/load state so a
      // download-ready region, an already-installed-but-not-loaded region,
      // and a fully loaded one read differently at a glance.
      var installedLookup = dmInstalledLookup();
      for (var i = 0; i < dmAvailableRegions.length; i++) {
        var r = dmAvailableRegions[i];
        var rg = dmRegionGeo(r);
        if (!rg.geom && !rg.bbox) continue;
        var color = dmRegionColor(r);
        var installed = installedLookup[dmInstalledFilename(r)];
        var style = !installed
          ? {
              color: color,
              weight: 1.5,
              opacity: 0.65,
              fillColor: color,
              fillOpacity: 0.12,
              dashArray: "4,4",
            }
          : installed.loadState === "not_loaded" ||
              installed.loadState === "disabled"
            ? {
                color: color,
                weight: 2,
                opacity: 0.85,
                fillColor: color,
                fillOpacity: 0.22,
                dashArray: installed.loadState === "disabled" ? "3,6" : "8,4",
              }
            : {
                color: color,
                weight: 2,
                opacity: 0.9,
                fillColor: color,
                fillOpacity: 0.35,
              };

        var layer = rg.geom
          ? L.geoJSON(rg.geom, { style: style })
          : L.rectangle(
              [
                [rg.bbox.min_lat, rg.bbox.min_lon],
                [rg.bbox.max_lat, rg.bbox.max_lon],
              ],
              style,
            );
        layer.bindTooltip(dmBuildTooltip(r, installed), {
          sticky: true,
          direction: "top",
          className: "dm-tooltip",
        });
        layer.addTo(dmMap);
        dmMapRegionLayers.push(layer);

        var b = layer.getBounds ? layer.getBounds() : null;
        if (b && b.isValid()) bounds.push(b);
      }

      // Frame near-you regions if any (zoomed in), else all regions, else world.
      frameBounds = bounds.slice();
      hasNearYou = Object.keys(dmNearYouKeys).length > 0;
      if (hasNearYou) {
        frameBounds = [];
        for (var k = 0; k < dmAvailableRegions.length; k++) {
          var rk = dmAvailableRegions[k];
          if (!dmNearYouKeys[rk.country + "|" + rk.name]) continue;
          var rgk = dmRegionGeo(rk);
          if (rgk.bbox)
            frameBounds.push(
              L.latLngBounds(
                [rgk.bbox.min_lat, rgk.bbox.min_lon],
                [rgk.bbox.max_lat, rgk.bbox.max_lon],
              ),
            );
        }
      }
    }

    if (lastBoat && lastBoat.lat != null && lastBoat.lng != null) {
      if (dmMapVesselMarker) dmMap.removeLayer(dmMapVesselMarker);
      dmMapVesselMarker = L.circleMarker([lastBoat.lat, lastBoat.lng], {
        radius: 6,
        color: "#fff",
        weight: 2,
        fillColor: "#3b8fd4",
        fillOpacity: 1,
      }).bindTooltip("Vessel position", { direction: "top" });
      dmMapVesselMarker.addTo(dmMap);
    }
    if (dmMapVesselMarker)
      frameBounds.push(
        L.latLngBounds(
          dmMapVesselMarker.getLatLng(),
          dmMapVesselMarker.getLatLng(),
        ),
      );

    if (frameBounds.length > 0) {
      var combined = frameBounds[0];
      for (var m = 1; m < frameBounds.length; m++)
        combined.extend(frameBounds[m]);
      dmMap.fitBounds(combined, {
        padding: [20, 20],
        maxZoom: hasNearYou ? 8 : 5,
      });
    } else if (bounds.length > 0) {
      var combinedAll = bounds[0];
      for (var n = 1; n < bounds.length; n++) combinedAll.extend(bounds[n]);
      dmMap.fitBounds(combinedAll, { padding: [20, 20] });
    }
  }

  // Compute which catalog regions contain the vessel's last known position
  // (reuses the webapp's existing one-shot fetchBoatData()/lastBoat position —
  // deliberately not a second independent position-fetch mechanism).
  function dmComputeNearYou() {
    dmNearYouKeys = {};
    if (!lastBoat || lastBoat.lat == null || lastBoat.lng == null) return;
    for (var i = 0; i < dmAvailableRegions.length; i++) {
      var r = dmAvailableRegions[i];
      if (dmRegionContains(r, lastBoat.lat, lastBoat.lng)) {
        dmNearYouKeys[r.country + "|" + r.name] = true;
      }
    }
  }

  function dmHandleMapClick(e) {
    // Installed-tab regions aren't wired to the download inspector (they're
    // already installed) -- only the catalog map is clickable for now.
    if (dmActiveTab !== "available") return;
    var matches = [];
    for (var i = 0; i < dmAvailableRegions.length; i++) {
      if (dmRegionContains(dmAvailableRegions[i], e.latlng.lat, e.latlng.lng)) {
        matches.push(dmAvailableRegions[i]);
      }
    }
    if (matches.length === 0) return;
    dmOpenInspector(matches, e.latlng);
  }

  function dmOpenInspector(matches, latlng) {
    var listEl = document.getElementById("dm-inspector-list");
    var subtitleEl = document.getElementById("dm-inspector-subtitle");
    listEl.innerHTML = "";
    var installedLookup = dmInstalledLookup();
    for (var i = 0; i < matches.length; i++) {
      listEl.appendChild(dmBuildRegionCard(matches[i], installedLookup));
    }
    subtitleEl.textContent =
      matches.length +
      " database" +
      (matches.length === 1 ? "" : "s") +
      " cover" +
      (matches.length === 1 ? "s" : "") +
      " " +
      latlng.lat.toFixed(2) +
      ", " +
      latlng.lng.toFixed(2);
    document.getElementById("dm-inspector-modal").style.display = "";
  }

  function dmCloseInspector() {
    document.getElementById("dm-inspector-modal").style.display = "none";
  }

  // Basename of a catalog region's download filename -- passed as-is to the
  // download endpoint, .gz suffix and all, since the server (api.ts
  // handleDownloadDatabase) uses that suffix to decide whether to gunzip.
  function dmCatalogFilename(r) {
    // catalog_schema_version >= 1.1.0 names the asset directly; older
    // catalogs only carry the repo-relative `file` path.
    if (r.filename) return r.filename;
    return r.file ? r.file.split("/").pop() : null;
  }

  // Filename as it will actually exist on disk once downloaded -- the
  // server always saves a decompressed .sqlite (strips .sqlite.gz -> .sqlite),
  // so installed records never carry a .gz suffix. This, not
  // dmCatalogFilename(), is the correct join key against installed records
  // (name/country text isn't always present for an installed-but-not-loaded
  // database either, see dmFetchInstalled -- filename is the one field
  // guaranteed on both sides).
  function dmInstalledFilename(r) {
    var f = dmCatalogFilename(r);
    return f && f.slice(-3) === ".gz" ? f.slice(0, -3) : f;
  }

  // Build a lookup of installed regions for update detection: filename -> installed record.
  function dmInstalledLookup() {
    var m = {};
    for (var i = 0; i < dmInstalledRegions.length; i++) {
      var ir = dmInstalledRegions[i];
      if (ir.filename) m[ir.filename] = ir;
    }
    return m;
  }

  // Inverse of dmInstalledLookup: catalog regions keyed by filename. An
  // installed-but-not-loaded database only has {filename, state, coverage,
  // stats} of its own (see dmFetchInstalled) -- no description/tags/name --
  // so the Installed tab's cards borrow that subtext from the matching
  // catalog entry, same "available" data the Available tab already shows
  // for the identical region, when one exists.
  function dmCatalogLookup() {
    var m = {};
    for (var i = 0; i < dmAvailableRegions.length; i++) {
      var cr = dmAvailableRegions[i];
      var fn = dmInstalledFilename(cr);
      if (fn) m[fn] = cr;
    }
    return m;
  }

  // Stable per-region color keyed by position in the full (unfiltered) catalog,
  // so the same region always gets the same color on both the map and the list.
  function dmRegionColor(r) {
    var idx = dmAvailableRegions.indexOf(r);
    if (idx < 0) idx = 0;
    return DM_COLORS[idx % DM_COLORS.length];
  }

  // ---- newer versions of installed databases ----
  // The server's list (GET /databases/updates) alone says what is an update.

  var dbUpdates = {
    mode: "notify",
    lastCheck: null,
    lastError: null,
    updates: [],
  };
  var dmBusy = {}; // installed filename -> true while it downloads
  var dmUpdatingAll = false;
  var DB_UPDATE_DISMISSED_KEY = "routeiq-update-dismissed";
  var DB_UPDATE_POLL_MS = 30 * 60 * 1000;
  var DM_REENABLE_NOTE = "Updating re-enables this database.";
  // While the server installs by itself and the Data Manager is open.
  var DB_AUTO_POLL_MS = 2000;
  var dbAutoTimer = null;
  var dbAutoMisses = 0; // reads in a row the server did not answer
  var dbAutoSeen = null; // the automatic results last shown
  var dbShown = ""; // the answer last drawn
  var DM_AUTO_PHASES = {
    downloading: "Downloading",
    "waiting-for-routes": "Waiting for route calculations to finish to install",
    installing: "Installing",
  };
  var DM_AUTO_BLOCKED = {
    disabled: "Not installed automatically: it is switched off.",
    "no-checksum": "Not installed automatically: the catalog has no checksum.",
    failed: "Not installed automatically: the last attempt failed.",
    recovered:
      "Not installed automatically: an update was interrupted and the previous version was put back. You can still update it yourself.",
    "already-installed":
      "Not installed automatically: the installed file still reads older than the catalog.",
  };

  function getUpdatesUrl() {
    return getApiBase() + "/signalk/v1/api/router/databases/updates";
  }

  function dbUpdateFor(filename) {
    for (var i = 0; i < dbUpdates.updates.length; i++) {
      if (dbUpdates.updates[i].filename === filename)
        return dbUpdates.updates[i];
    }
    return null;
  }

  function dbAuto() {
    return (
      dbUpdates.automatic || { running: false, current: null, results: {} }
    );
  }

  // The file the server is installing by itself, if any.
  function dbInstalling(filename) {
    var current = dbAuto().current;
    return !!current && current.filename === filename;
  }

  // What the banner is for: with automatic downloads, only the updates that
  // need the user.
  function dbNotable() {
    return dbUpdates.updates.filter(function (u) {
      return dbUpdates.mode !== "auto" || !u.autoInstall;
    });
  }

  function dbUpdateKey(u) {
    return u.filename + "|" + u.availableDate;
  }

  function dbDismissedKeys() {
    try {
      var list = JSON.parse(localStorage.getItem(DB_UPDATE_DISMISSED_KEY));
      return Array.isArray(list) ? list : [];
    } catch (e) {
      return [];
    }
  }

  function dbRenderNotices() {
    var list = dbNotable();
    var badge = document.getElementById("db-update-badge");
    badge.textContent = String(list.length);
    badge.style.display = list.length ? "" : "none";

    var dismissed = dbDismissedKeys();
    var unseen = list.some(function (u) {
      return dismissed.indexOf(dbUpdateKey(u)) === -1;
    });
    document.getElementById("db-update-banner").style.display = unseen
      ? ""
      : "none";
    if (unseen) {
      document.getElementById("db-update-banner-text").textContent =
        "Newer routing data is available for " +
        list
          .map(function (u) {
            return u.name;
          })
          .join(", ");
    }
  }

  // "Update all" leaves switched-off databases alone: updating one switches it
  // back on, which the user has to choose per database.
  function dbUpdatableAll() {
    return dbUpdates.updates.filter(function (u) {
      return !u.disabled;
    });
  }

  function dmRenderUpdateBar() {
    var text = dbUpdates.lastCheck
      ? "Last checked " + new Date(dbUpdates.lastCheck).toLocaleString()
      : "Not checked for updates yet";
    if (dbUpdates.lastError) text += " (failed: " + dbUpdates.lastError + ")";
    document.getElementById("dm-update-status").textContent = text;
    var current = dbAuto().current;
    var activity = document.getElementById("dm-auto-status");
    activity.style.display = current ? "" : "none";
    activity.textContent = current
      ? DM_AUTO_PHASES[current.phase] + " " + current.filename + "\u2026"
      : "";
    var all = dbUpdatableAll();
    var btn = document.getElementById("dm-update-all");
    btn.style.display = all.length ? "" : "none";
    // Not while a single download runs: it may be one of these.
    btn.disabled = dmUpdatingAll || Object.keys(dmBusy).length > 0 || !!current;
    btn.textContent = "Update all (" + all.length + ")";
  }

  function dbApplyUpdates(data) {
    if (!data || !Array.isArray(data.updates)) return;
    dbUpdates = data;
    var results = JSON.stringify(dbAuto().results);
    var installed = dbAutoSeen !== null && results !== dbAutoSeen;
    dbAutoSeen = results;
    var answer = JSON.stringify(data);
    if (answer !== dbShown) {
      dbShown = answer;
      dbRenderNotices();
      dmRenderUpdateBar();
      dmRenderLists();
    }
    // An automatic install changed what is on disk.
    if (installed && dmIsOpen()) dmFetchInstalled();
    dbScheduleAutoPoll();
  }

  function dmIsOpen() {
    return (
      document.getElementById("data-manager-modal").style.display !== "none"
    );
  }

  function dbScheduleAutoPoll() {
    clearTimeout(dbAutoTimer);
    if (dbAuto().running && dmIsOpen()) {
      dbAutoTimer = setTimeout(
        dbFetchUpdates,
        Math.min(DB_AUTO_POLL_MS * Math.pow(2, dbAutoMisses), 30000),
      );
    }
  }

  // Redraw the cards, their buttons as the downloads now stand.
  function dmRenderLists() {
    if (dmInstalledRegions.length > 0) dmRenderInstalled();
    if (dmAvailableRegions.length > 0) dmRenderAvailable(dmFilter.value);
  }

  var dbFetchSeq = 0;

  // The server's list as it is now, shown unless a later read was started
  // meanwhile; `latest` says whether one was.
  function dbReadUpdates() {
    var seq = ++dbFetchSeq;
    return fetch(getUpdatesUrl(), { signal: AbortSignal.timeout(10000) })
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (data) {
        // Only the latest answer: an older one may arrive after it.
        var latest = seq === dbFetchSeq;
        if (latest) {
          // Not ready or unavailable: keep following a run, less often.
          if (data) {
            dbAutoMisses = 0;
            dbApplyUpdates(data);
          } else {
            dbAutoMisses++;
            dbScheduleAutoPoll();
          }
        }
        return { data: data, latest: latest };
      });
  }

  // For a decision, not for display: an overtaken answer is read again.
  function dbReadLatestUpdates(tries) {
    return dbReadUpdates().then(function (read) {
      if (read.latest) return read.data;
      if (tries <= 1) throw new Error("The update list keeps changing");
      return dbReadLatestUpdates(tries - 1);
    });
  }

  function dbFetchUpdates() {
    return dbReadUpdates().catch(function () {
      // An older server or no connection: there is nothing to tell.
      dbAutoMisses++;
      dbScheduleAutoPoll();
    });
  }

  function dbCheckNow() {
    var btn = document.getElementById("dm-check-now");
    btn.disabled = true;
    btn.textContent = "Checking\u2026";
    fetch(getUpdatesUrl() + "/check", {
      method: "POST",
      signal: AbortSignal.timeout(30000),
    })
      .then(function (r) {
        return r.json().then(function (data) {
          if (!r.ok)
            throw new Error(
              (data && data.error) || "Server returned " + r.status,
            );
          return data;
        });
      })
      .then(function (data) {
        // Show it, then read the list once more: that outdates every read
        // still on its way, and catches a download that finished while this
        // answer was travelling.
        dbApplyUpdates(data);
        dbFetchUpdates();
        if (data.lastError)
          showToast("Update check failed: " + data.lastError, "error");
        else if (data.updates.length === 0)
          showToast("Routing data is up to date", "success");
      })
      .catch(function (err) {
        showToast("Update check failed: " + err.message, "error");
      })
      .then(function () {
        btn.disabled = false;
        btn.textContent = "Check now";
      });
  }

  // One after another; the first failure stops the run and is named.
  function dbUpdateAll() {
    var queue = dbUpdatableAll();
    if (dmUpdatingAll || Object.keys(dmBusy).length > 0) return;
    if (queue.length === 0) return;
    dmUpdatingAll = true;
    dmRenderUpdateBar();
    dmRenderLists();
    var done = 0;
    var skipped = [];
    var notLoaded = [];
    var current = null;
    var chain = Promise.resolve();
    queue.forEach(function (queued, i) {
      chain = chain.then(function () {
        current = queued;
        // Ask again: it may have been switched off (updating would switch it
        // back on), deleted or updated since the run started.
        return dbReadLatestUpdates(5).then(function (data) {
          if (!data) throw new Error("The update list is not available");
          var u = data.updates.filter(function (x) {
            return x.filename === queued.filename;
          })[0];
          if (!u || u.disabled) {
            skipped.push(queued.name);
            return;
          }
          dmShowProgress(
            true,
            "Updating " + (i + 1) + " of " + queue.length + ": " + u.name,
            Math.round((i / queue.length) * 100) + 5,
          );
          return dmDownload(
            u.downloadUrl,
            u.downloadFilename,
            u.sha256 || undefined,
            true,
          ).then(
            function (result) {
              done++;
              if (result.notLoaded)
                notLoaded.push(u.name + " (" + result.notLoaded + ")");
            },
            function (err) {
              // Switched off or deleted since the list was read.
              if (err.code !== "NOT_ENABLED") throw err;
              skipped.push(u.name);
            },
          );
        });
      });
    });
    function notes() {
      return (
        (skipped.length
          ? ". Skipped, disabled or no longer outdated: " + skipped.join(", ")
          : "") +
        (notLoaded.length
          ? ". Saved but not loaded: " + notLoaded.join(", ")
          : "")
      );
    }
    chain
      .then(function () {
        dmShowProgress(false);
        showToast(
          "Updated " + done + " routing database(s)" + notes(),
          "success",
        );
      })
      .catch(function (err) {
        var msg =
          "Update of " +
          current.name +
          " failed: " +
          err.message +
          " (" +
          done +
          " of " +
          queue.length +
          " updated)" +
          notes();
        dmShowDownloadError(msg);
        showToast(msg, "error");
      })
      .then(function () {
        dmUpdatingAll = false;
        dmRenderUpdateBar();
        dmAfterDownload();
      });
  }

  document.getElementById("dm-check-now").addEventListener("click", dbCheckNow);
  document
    .getElementById("dm-update-all")
    .addEventListener("click", dbUpdateAll);
  document
    .getElementById("db-update-view")
    .addEventListener("click", function () {
      dmOpen("installed");
    });
  document
    .getElementById("db-update-dismiss")
    .addEventListener("click", function () {
      try {
        localStorage.setItem(
          DB_UPDATE_DISMISSED_KEY,
          JSON.stringify(dbNotable().map(dbUpdateKey)),
        );
      } catch (e) {}
      document.getElementById("db-update-banner").style.display = "none";
    });
  // The server checks daily; look at what it found now and then.
  setInterval(dbFetchUpdates, DB_UPDATE_POLL_MS);

  // Build one region download card. Shared by the Available list and the
  // map's region-inspector modal so both stay in sync with a single
  // download-button implementation.
  function dmBuildRegionCard(r, installedLookup) {
    var color = dmRegionColor(r);
    var dlFilename = dmCatalogFilename(r);
    var installed = installedLookup[dmInstalledFilename(r)];
    var update = installed && dbUpdateFor(dmInstalledFilename(r));
    var needsUpdate = !!update;
    var busy =
      !!dmBusy[dmInstalledFilename(r)] ||
      dmUpdatingAll ||
      dbInstalling(dmInstalledFilename(r));
    var isSame = installed && !needsUpdate;
    var sizeMb = (r.size_bytes / 1048576).toFixed(1);
    var tags = (r.tags || [])
      .map(function (t) {
        return '<span class="dm-region-tag">' + escapeHtml(t) + "</span>";
      })
      .join("");
    var nearYou = dmNearYouKeys[r.country + "|" + r.name];

    // A new install takes the catalog entry. An update takes the server's
    // record: the catalog shown here may be an older one.
    var dlUrl = update ? update.downloadUrl : r.downloadUrl || r.file;
    var dlName = update ? update.downloadFilename : dlFilename;
    var dlSha256 = update ? update.sha256 || undefined : r.sha256;

    var card = document.createElement("div");
    card.className = "dm-region-card";
    card.innerHTML =
      '<div class="dm-region-color" style="background:' +
      color +
      '"></div>' +
      '<div class="dm-region-body">' +
      '<div><span class="dm-region-name">' +
      escapeHtml(r.name || r.id) +
      '</span><span class="dm-region-country">' +
      escapeHtml(r.country || "") +
      "</span>" +
      (nearYou
        ? ' <span class="dm-near-you-badge">&#128205; Near you</span>'
        : "") +
      "</div>" +
      '<div class="dm-region-desc">' +
      escapeHtml(r.description || "") +
      "</div>" +
      (update && update.disabled
        ? '<div class="dm-region-desc">' + DM_REENABLE_NOTE + "</div>"
        : "") +
      '<div class="dm-region-meta">' +
      "<span>Updated: " +
      (r.last_update
        ? escapeHtml(String(r.last_update).slice(0, 10))
        : "unknown") +
      "</span>" +
      '<span class="dm-size">' +
      sizeMb +
      " MB" +
      (r.compression === "gzip" ? " (gz)" : "") +
      "</span>" +
      (r.stats
        ? "<span>" +
          escapeHtml((r.stats.nodes || 0).toLocaleString()) +
          " nodes</span>"
        : "") +
      "</div>" +
      '<div style="margin-top:4px">' +
      tags +
      "</div>" +
      "</div>" +
      '<div class="dm-region-actions">' +
      (needsUpdate
        ? '<button class="dm-btn-update">Update</button><span class="dm-update-badge">Newer</span>'
        : isSame
          ? '<button class="dm-btn-dl" disabled>Installed</button>'
          : '<button class="dm-btn-dl">Download</button>') +
      "</div>";

    var btn = card.querySelector(".dm-btn-dl:not([disabled]), .dm-btn-update");
    if (btn && busy) btn.disabled = true;
    if (btn) {
      btn.addEventListener("click", function () {
        dmStartDownload(dlUrl, dlName, btn, dlSha256);
      });
    }
    return card;
  }

  function dmRenderAvailable(filterText) {
    var regions = dmAvailableRegions;
    if (!regions || regions.length === 0) {
      dmLoading.textContent = "No databases available in the catalog.";
      dmLoading.style.display = "";
      dmList.style.display = "none";
      return;
    }

    var filtered = regions;
    if (filterText) {
      var ft = filterText.toLowerCase();
      filtered = regions.filter(function (r) {
        return (
          (r.country || "").toLowerCase().indexOf(ft) !== -1 ||
          (r.name || "").toLowerCase().indexOf(ft) !== -1 ||
          (r.tags || []).some(function (t) {
            return t.toLowerCase().indexOf(ft) !== -1;
          }) ||
          (r.description || "").toLowerCase().indexOf(ft) !== -1
        );
      });
    }

    dmLoading.style.display = "none";
    dmList.style.display = "";
    dmList.innerHTML = "";

    if (filtered.length === 0) {
      dmList.innerHTML =
        '<div style="color:#6d96c0;font-size:13px;padding:12px 0;text-align:center">No regions match your filter.</div>';
      return;
    }

    // Regions containing the vessel position (if known) sort first — mirrors
    // signalk-tidal-currents' "near you" auto-surfacing, applied to sort order
    // here since this list isn't grouped by provider the way that one is.
    filtered = filtered.slice().sort(function (a, b) {
      var an = dmNearYouKeys[a.country + "|" + a.name] ? 0 : 1;
      var bn = dmNearYouKeys[b.country + "|" + b.name] ? 0 : 1;
      return an - bn;
    });

    var installedLookup = dmInstalledLookup();
    for (var i = 0; i < filtered.length; i++) {
      dmList.appendChild(dmBuildRegionCard(filtered[i], installedLookup));
    }
  }

  var dmInstalledNote = document.getElementById("dm-installed-note");

  // What the server does, and last did, with this database by itself.
  function dmAutoNotes(filename, update) {
    var notes = [];
    var result = dbAuto().results[filename];
    if (update && dbUpdates.mode === "auto") {
      if (update.autoInstall) notes.push("Will be installed automatically.");
      else if (DM_AUTO_BLOCKED[update.autoBlocked])
        notes.push(DM_AUTO_BLOCKED[update.autoBlocked]);
    }
    if (result) {
      var when = new Date(result.time).toLocaleString();
      notes.push(
        result.ok
          ? "Updated automatically on " + when + "."
          : "Automatic update failed on " + when + ": " + result.error,
      );
    }
    return notes
      .map(function (note) {
        return (
          '<div class="dm-region-desc dm-auto-note">' +
          escapeHtml(note) +
          "</div>"
        );
      })
      .join("");
  }

  function dmRenderInstalled() {
    var list = dmInstalledRegions;
    dmInstalledLoading.style.display = "none";
    dmInstalledList.style.display = "";

    if (!list || list.length === 0) {
      dmInstalledList.innerHTML =
        '<div style="color:#6d96c0;font-size:13px;padding:12px 0;text-align:center">No routing databases are currently installed.</div>';
      dmInstalledNote.style.display = "none";
      return;
    }

    dmInstalledNote.style.display = "";
    dmInstalledList.innerHTML = "";
    var catalogLookup = dmCatalogLookup();
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      var filename = r.filename || "";
      // A not-yet-loaded database only carries {filename, state, coverage,
      // stats} of its own (see dmFetchInstalled) -- borrow name/country/
      // description/tags from the matching catalog entry when present, so
      // these cards aren't missing the subtext the Available tab shows for
      // the identical region.
      var catalogMatch = catalogLookup[filename] || null;
      var displayName =
        r.name ||
        (catalogMatch && catalogMatch.name) ||
        filename.replace(".sqlite", "") ||
        "Unknown";
      var country = r.country || (catalogMatch && catalogMatch.country) || "";
      var description =
        r.description || (catalogMatch && catalogMatch.description) || "";
      var tagList =
        (r.tags && r.tags.length
          ? r.tags
          : catalogMatch && catalogMatch.tags) || [];
      var tags = tagList
        .map(function (t) {
          return '<span class="dm-region-tag">' + escapeHtml(t) + "</span>";
        })
        .join("");
      var update = dbUpdateFor(filename);
      var isDisabled = r.loadState === "disabled";
      var loadBadge =
        r.loadState === "not_loaded"
          ? '<span class="dm-loadstate-badge">Not loaded</span>'
          : r.loadState === "loading"
            ? '<span class="dm-loadstate-badge dm-loadstate-loading">Loading&hellip;</span>'
            : isDisabled
              ? '<span class="dm-loadstate-badge dm-loadstate-disabled">Disabled</span>'
              : "";
      var card = document.createElement("div");
      card.className =
        "dm-installed-card" + (isDisabled ? " dm-card-disabled" : "");
      card.innerHTML =
        '<div style="display:flex;align-items:flex-start;justify-content:space-between">' +
        '<div style="flex:1;min-width:0">' +
        '<div><span class="dm-region-name">' +
        escapeHtml(displayName) +
        '</span><span class="dm-region-country">' +
        escapeHtml(country) +
        "</span>" +
        (loadBadge ? " " + loadBadge : "") +
        (update ? ' <span class="dm-update-badge">Newer</span>' : "") +
        "</div>" +
        (description
          ? '<div class="dm-region-desc">' + escapeHtml(description) + "</div>"
          : "") +
        (update
          ? '<div class="dm-region-desc">Newer version: ' +
            escapeHtml(String(update.availableDate || "unknown").slice(0, 10)) +
            (update.disabled ? ". " + DM_REENABLE_NOTE : "") +
            "</div>"
          : "") +
        dmAutoNotes(filename, update) +
        (r.formatError
          ? '<div class="dm-region-desc" style="color:#ef4444">Not usable: ' +
            escapeHtml(r.formatError) +
            "</div>"
          : "") +
        (r.descriptionError
          ? '<div class="dm-region-desc" style="color:#ef4444">Route description off: ' +
            escapeHtml(r.descriptionError) +
            "</div>"
          : "") +
        '<div class="dm-region-meta">' +
        '<span title="Database file">' +
        escapeHtml(filename) +
        "</span>" +
        "<span>Updated: " +
        (r.lastUpdateDate
          ? escapeHtml(r.lastUpdateDate.slice(0, 10))
          : "unknown") +
        "</span>" +
        (r.stats && r.stats.nodes
          ? "<span>" +
            escapeHtml(r.stats.nodes.toLocaleString()) +
            " nodes</span>"
          : "") +
        (r.stats && r.stats.edges
          ? "<span>" +
            escapeHtml(r.stats.edges.toLocaleString()) +
            " edges</span>"
          : "") +
        (r.stats && r.stats.pois
          ? "<span>" +
            escapeHtml(r.stats.pois.toLocaleString()) +
            " POIs</span>"
          : "") +
        "</div>" +
        '<div style="margin-top:4px">' +
        tags +
        "</div>" +
        "</div>" +
        '<div class="dm-region-actions">' +
        (update ? '<button class="dm-btn-update">Update</button>' : "") +
        '<button class="dm-btn-toggle" title="' +
        escapeHtml(
          isDisabled
            ? "Enable " + displayName + " for automatic loading"
            : "Disable " + displayName + " — keeps the file, stops loading it",
        ) +
        '">' +
        (isDisabled ? "Enable" : "Disable") +
        "</button>" +
        '<button class="dm-btn-delete" title="Delete ' +
        escapeHtml(displayName) +
        '" aria-label="Delete ' +
        escapeHtml(displayName) +
        '">&#128465;</button>' +
        "</div>" +
        "</div>";
      (function (fn, name, match, disabledNow, loadState) {
        var delBtn = card.querySelector(".dm-btn-delete");
        delBtn.addEventListener("click", function () {
          dmDeleteInstalled(fn, name, match, delBtn);
        });
        var toggleBtn = card.querySelector(".dm-btn-toggle");
        toggleBtn.addEventListener("click", function () {
          dmSetEnabled(
            fn,
            name,
            disabledNow,
            loadState === "loaded",
            toggleBtn,
          );
        });
      })(filename, displayName, catalogMatch, isDisabled, r.loadState);
      if (update) {
        (function (u) {
          var updateBtn = card.querySelector(".dm-btn-update");
          updateBtn.disabled =
            !!dmBusy[u.filename] || dmUpdatingAll || dbInstalling(u.filename);
          updateBtn.addEventListener("click", function () {
            dmStartDownload(
              u.downloadUrl,
              u.downloadFilename,
              updateBtn,
              u.sha256 || undefined,
            );
          });
        })(update);
      }
      dmInstalledList.appendChild(card);
    }
  }

  // Confirm-then-delete an installed database. Reuses the app's existing
  // confirmDialog() (same promise-based confirm modal the "Clear route?"
  // action uses) rather than a bespoke dialog, and the app's showToast()
  // for the result, matching every other destructive action here.
  function dmDeleteInstalled(filename, displayName, catalogMatch, btn) {
    var sizeText =
      catalogMatch && catalogMatch.size_bytes
        ? " Frees " + (catalogMatch.size_bytes / 1048576).toFixed(1) + " MB."
        : "";
    var lastOne =
      dmInstalledRegions.length <= 1
        ? " This is your only installed routing database — routing will be unavailable until you download another."
        : "";
    confirmDialog(
      "Delete database",
      'Remove "' +
        displayName +
        '" from this device?' +
        sizeText +
        " You can download it again from the catalog at any time." +
        lastOne,
      "Delete",
    ).then(function (confirmed) {
      if (!confirmed) return;
      btn.disabled = true;
      var originalHtml = btn.innerHTML;
      btn.innerHTML = "&hellip;";
      fetch(getApiBase() + "/signalk/v1/api/router/databases/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: filename }),
      })
        .then(function (r) {
          return r.json().then(function (data) {
            if (!r.ok)
              throw new Error(
                (data && data.error) || "Server returned " + r.status,
              );
            return data;
          });
        })
        .then(function (data) {
          // After the last database there is nothing left to load.
          var broken =
            data.loadError && data.loadError.indexOf("No .sqlite files") < 0;
          showToast(
            "Deleted " +
              displayName +
              (broken
                ? ", but the routing data does not load: " + data.loadError
                : ""),
            broken ? "error" : "",
          );
          dmFetchInstalled();
        })
        .catch(function (err) {
          showToast("Delete failed: " + err.message, "error");
          btn.disabled = false;
          btn.innerHTML = originalHtml;
        });
    });
  }

  // Switch an installed database between autoload and disabled. The file stays
  // on disk either way, so this is not destructive and only confirms when it
  // would pull a region out of the live graph. Same POST-then-refresh shape as
  // dmDeleteInstalled above.
  function dmSetEnabled(filename, displayName, isDisabled, isLoaded, btn) {
    var enable = isDisabled;
    var confirmFirst = !enable && isLoaded;
    var ask = confirmFirst
      ? confirmDialog(
          "Disable database",
          'Stop loading "' +
            displayName +
            '"? It is currently loaded and will be dropped from the routing graph. The file stays on this device and you can switch it back on at any time.',
          "Disable",
        )
      : Promise.resolve(true);

    ask.then(function (confirmed) {
      if (!confirmed) return;
      btn.disabled = true;
      var originalHtml = btn.innerHTML;
      btn.innerHTML = "&hellip;";
      fetch(getApiBase() + "/signalk/v1/api/router/databases/enabled", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: filename, enabled: enable }),
      })
        .then(function (r) {
          return r.json().then(function (data) {
            if (!r.ok)
              throw new Error(
                (data && data.error) || "Server returned " + r.status,
              );
            return data;
          });
        })
        .then(function (data) {
          showToast(
            (enable ? "Enabled " : "Disabled ") +
              displayName +
              (data.loadError
                ? ", but the routing data does not load: " + data.loadError
                : ""),
            data.loadError ? "error" : "",
          );
          dmFetchInstalled();
        })
        .catch(function (err) {
          showToast(
            (enable ? "Enable" : "Disable") + " failed: " + err.message,
            "error",
          );
          btn.disabled = false;
          btn.innerHTML = originalHtml;
        });
    });
  }

  var dmProgress = document.getElementById("dm-progress");
  var dmProgressText = document.getElementById("dm-progress-text");
  var dmProgressBar = document.getElementById("dm-progress-bar");
  var dmProgressSpinner = document.getElementById("dm-progress-spinner");

  function dmShowProgress(show, text, pct) {
    dmProgress.style.display = show ? "" : "none";
    if (text !== undefined) dmProgressText.textContent = text;
    if (pct !== undefined) dmProgressBar.style.width = pct + "%";
  }

  function dmShowDownloadSuccess(filename, sizeMb) {
    // Animate progress to 100% and show success
    dmProgressBar.style.width = "100%";
    dmProgressSpinner.style.borderTopColor = "#22c55e";
    dmProgressSpinner.style.borderColor = "rgba(34,197,94,0.3)";
    dmProgressText.innerHTML =
      '<span style="color:#22c55e">&#10003;</span> Downloaded ' +
      escapeHtml(filename) +
      " (" +
      sizeMb +
      " MB)";
    dmProgressText.style.color = "#22c55e";
    setTimeout(function () {
      dmShowProgress(false);
      dmProgressText.style.color = "#e0edf5";
      dmProgressSpinner.style.borderTopColor = "#3b8fd4";
      dmProgressSpinner.style.borderColor = "rgba(59,143,212,0.3)";
    }, 4000);
  }

  function dmShowDownloadError(msg) {
    dmProgressSpinner.style.borderTopColor = "#ef4444";
    dmProgressSpinner.style.borderColor = "rgba(239,68,68,0.3)";
    dmProgressBar.style.background = "linear-gradient(90deg,#ef4444,#e07070)";
    dmProgressText.innerHTML =
      '<span style="color:#ef4444">&#10007;</span> ' + escapeHtml(msg);
    dmProgressText.style.color = "#ef4444";
    setTimeout(function () {
      dmShowProgress(false);
      dmProgressText.style.color = "#e0edf5";
      dmProgressSpinner.style.borderTopColor = "#3b8fd4";
      dmProgressSpinner.style.borderColor = "rgba(59,143,212,0.3)";
      dmProgressBar.style.background = "linear-gradient(90deg,#3b8fd4,#22c55e)";
    }, 5000);
  }

  // Resolves with the server's answer; rejects with its error.
  function dmDownload(url, filename, sha256, onlyIfEnabled) {
    var installedName = filename.replace(/\.gz$/, "");
    dmBusy[installedName] = true;
    dmRenderUpdateBar();
    function idle() {
      delete dmBusy[installedName];
      dmRenderUpdateBar();
    }
    return fetch(getApiBase() + "/signalk/v1/api/router/databases/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // sha256 comes straight from the catalog -- the server hashes the
      // downloaded bytes and rejects the install on a mismatch (corruption
      // or an interrupted transfer).
      body: JSON.stringify({
        url: url,
        filename: filename,
        sha256: sha256,
        onlyIfEnabled: onlyIfEnabled,
      }),
    })
      .then(function (r) {
        return r.json().then(function (data) {
          // If the HTTP response was not OK but body parsed as JSON with error field
          if (!r.ok) {
            // trust the error in the JSON body; if not present, synthesize
            if (!data || !data.error) {
              throw new Error("Server returned " + r.status);
            }
            var failure = new Error(data.error);
            failure.code = data.code;
            throw failure;
          }
          if (!data.success) throw new Error(data.error || "Unknown error");
          return data;
        });
      })
      .then(
        function (data) {
          idle();
          return data;
        },
        function (err) {
          idle();
          throw err;
        },
      );
  }

  function dmAfterDownload() {
    // Refresh the installed list (and with it what is still outdated)
    dmFetchInstalled();
    if (coverageVisible) fetchCoverage();
    // The server hot-reloads the engine during the download request, so
    // endpoints that answer 503 until it is ready work from now on. On a
    // first run they were all rejected at connect time, leaving the boat panel
    // empty with nothing to refill it short of a page reload.
    fetchBoatData();
  }

  function dmStartDownload(url, filename, btn, sha256) {
    if (!url || !filename) return;
    var label = btn.textContent;
    btn.textContent = "Downloading...";
    btn.disabled = true;

    dmShowProgress(true, "Downloading " + filename + "...", 5);
    showToast("Downloading " + filename + "...", "");

    // Animate progress while waiting (indeterminate → gradual fill)
    var progressInterval = setInterval(function () {
      var cur = parseFloat(dmProgressBar.style.width) || 5;
      if (cur < 80) {
        dmProgressBar.style.width = Math.min(cur + (80 - cur) * 0.08, 80) + "%";
      }
    }, 500);

    dmDownload(url, filename, sha256)
      .then(function (data) {
        clearInterval(progressInterval);
        btn.textContent = "Installed";
        btn.disabled = true;
        var sizeMb = (data.sizeBytes / 1048576).toFixed(1);
        dmShowDownloadSuccess(filename, sizeMb);
        showToast(
          "Downloaded " +
            filename +
            " (" +
            sizeMb +
            " MB). " +
            (data.notLoaded
              ? "Not loaded: " + data.notLoaded + "."
              : "Ready for routing!"),
          "success",
        );
        // Refresh installed list and switch to Installed tab
        dmAfterDownload();
        document.querySelector('.dm-tab[data-tab="installed"]').click();
      })
      .catch(function (err) {
        clearInterval(progressInterval);
        btn.textContent = label;
        btn.disabled = false;
        // The lists may have been redrawn meanwhile, with other buttons.
        dmRenderLists();
        dmShowDownloadError(err.message);
        showToast("Download failed: " + err.message, "error");
      });
  }

  function dmFetchAvailable() {
    dmLoading.style.display = "";
    dmList.style.display = "none";
    dmError.style.display = "none";

    fetch(getCatalogUrl(), { signal: AbortSignal.timeout(15000) })
      .then(function (r) {
        if (!r.ok) throw new Error("Server returned " + r.status);
        return r.json();
      })
      .then(function (catalog) {
        dmAvailableRegions = catalog.regions || [];
        dmComputeNearYou();
        dmRenderMap();
        dmRenderAvailable(dmFilter.value);
        // The server compared this catalog with what is installed.
        dbFetchUpdates();
        // If the Installed tab already rendered before the catalog arrived,
        // redraw it now too -- its cards borrow subtext (name/country/
        // description/tags) from a catalog match, see dmRenderInstalled.
        if (dmInstalledRegions.length > 0) dmRenderInstalled();
      })
      .catch(function (err) {
        dmLoading.style.display = "none";
        dmError.style.display = "";
        dmError.textContent =
          "Failed to fetch database catalog: " + err.message;
      });
  }

  function dmFetchInstalled() {
    dbFetchUpdates();
    dmInstalledLoading.style.display = "";
    dmInstalledList.style.display = "none";

    // /databases returns one record per installed database, carrying both
    // its load state (loaded/loading/not_loaded) and its rich metadata
    // (name/country/description/tags/stats) in a single fetch -- no merge
    // needed.
    fetch(getInstalledUrl(), { signal: AbortSignal.timeout(10000) })
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .catch(function () {
        return null;
      })
      .then(function (res) {
        var list = (res && res.databases) || [];
        dmInstalledRegions = list.map(function (d) {
          return Object.assign({}, d, {
            loadState: d.state,
            coverage: d.coverage,
            stats: d.stats,
          });
        });

        dmRenderInstalled();
        // Re-render the available list with install-status info, now that it's
        // known -- but only once the catalog itself has actually arrived, so
        // this doesn't flash "No databases available" before dmFetchAvailable
        // resolves.
        if (dmAvailableRegions.length > 0) {
          dmRenderAvailable(dmFilter.value);
        }
        // The map always has something to (re-)draw: on the Installed tab it
        // only needs dmInstalledRegions (ready right now, catalog or not); on
        // the Available tab an empty catalog just draws nothing yet, which is
        // fine -- dmFetchAvailable's own dmRenderMap() call fills it in.
        dmRenderMap();
      })
      .catch(function () {
        dmInstalledLoading.style.display = "none";
        dmInstalledList.style.display = "";
        dmInstalledNote.style.display = "none";
        dmInstalledList.innerHTML =
          '<div style="color:#e07070;font-size:13px;padding:12px;background:rgba(200,70,70,0.1);border-radius:6px">Failed to load installed databases.</div>';
      });
  }

  // Modal open/close
  // Named (and hoisted) so the first-run path in checkDbStatus() can open the
  // Data Manager directly instead of synthesising a click on the menu button.
  function dmOpen(tab) {
    document.getElementById("data-manager-modal").style.display = "";
    if (tab) {
      // Reuse the tab button's own handler so the active-tab styling, the
      // dmActiveTab bookkeeping and the map re-render all stay in one place.
      var tabBtn = document.querySelector('.dm-tab[data-tab="' + tab + '"]');
      if (tabBtn) tabBtn.click();
    }
    dmLoadCoastline();
    dmFetchAvailable();
    dmFetchInstalled();
    // Leaflet needs a visible, sized container to init correctly — the modal
    // was just made visible above, so init/size the map on the next tick.
    setTimeout(function () {
      dmInitMap();
      if (dmMap) dmMap.invalidateSize();
    }, 0);
  }

  document
    .getElementById("manage-data-btn")
    .addEventListener("click", function () {
      dmOpen();
    });

  function dmClose() {
    document.getElementById("data-manager-modal").style.display = "none";
    clearTimeout(dbAutoTimer);
  }
  document.getElementById("dm-close").addEventListener("click", dmClose);
  document.getElementById("dm-backdrop").addEventListener("click", dmClose);

  document
    .getElementById("dm-inspector-close")
    .addEventListener("click", dmCloseInspector);
  document
    .getElementById("dm-inspector-backdrop")
    .addEventListener("click", dmCloseInspector);

  // Tab switching
  document.querySelectorAll(".dm-tab").forEach(function (tab) {
    tab.addEventListener("click", function () {
      document.querySelectorAll(".dm-tab").forEach(function (t) {
        t.className = "dm-tab";
        t.style.borderBottomColor = "transparent";
        t.style.color = "#6d96c0";
        t.style.fontWeight = "500";
      });
      this.className = "dm-tab dm-tab-active";
      this.style.borderBottomColor = "#3b8fd4";
      this.style.color = "#e0edf5";
      this.style.fontWeight = "600";

      var tabName = this.dataset.tab;
      document.getElementById("dm-tab-available").style.display =
        tabName === "available" ? "" : "none";
      document.getElementById("dm-tab-installed").style.display =
        tabName === "installed" ? "" : "none";
      // The map itself (#dm-minimap) is a shared sibling of both dm-tab-*
      // panes, not nested inside either, so it's never hidden/resized by
      // this switch -- but what it DRAWS depends on which tab is active
      // (see dmRenderMap), so re-render it now.
      dmActiveTab = tabName;
      dmRenderMap();
    });
  });

  // The map's height is viewport-relative (clamp(...vh...)), so a window
  // resize/orientation change can change its pixel size without Leaflet
  // noticing on its own; nudge it after the browser settles.
  var dmResizeTimer = null;
  window.addEventListener("resize", function () {
    if (!dmMap) return;
    clearTimeout(dmResizeTimer);
    dmResizeTimer = setTimeout(function () {
      dmMap.invalidateSize();
    }, 150);
  });

  // Filter
  dmFilter.addEventListener("input", function () {
    dmRenderAvailable(this.value);
  });

  // Keyboard: Escape to close
  document.addEventListener("keydown", function (e) {
    if (
      e.key === "Escape" &&
      document.getElementById("dm-inspector-modal").style.display !== "none"
    ) {
      dmCloseInspector();
    } else if (
      e.key === "Escape" &&
      document.getElementById("data-manager-modal").style.display !== "none"
    ) {
      dmClose();
    }
  });

  // ---- initial (empty) history snapshot so the first action is undoable ----
  pushHistory();

  // ---- expose state for debugging / automated UI tests ----
  window.__marine = {
    map,
    routingControl,
    state,
    router,
    history,
    undoRoute,
    redoRoute,
    setManualMode,
    poiLayer,
  };
})();
