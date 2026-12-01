// Ghost rider: replays a previous effort (your segment PR, or the original
// activity) as time-vs-distance, so you can race it on the trainer.
import { strava } from './strava.js';
import { sampleAt } from './route.js';
import { RiderPhysics } from './physics.js';

/** "3:39", "1:02:03", "39s" or a number of seconds → seconds (or null). */
export function parseDuration(s) {
  if (s == null || s === '') return null;
  if (typeof s === 'number') return s > 0 ? s : null;
  const str = String(s).trim();
  const sec = str.match(/^(\d+(?:\.\d+)?)\s*s$/i);
  if (sec) return +sec[1];
  const parts = str.split(':').map((p) => Number(p.trim()));
  if (!parts.length || parts.length > 3 || parts.some((p) => !Number.isFinite(p) || p < 0)) return null;
  const total = parts.reduce((a, b) => a * 60 + b, 0);
  return total > 0 ? total : null;
}

/**
 * Terrain-aware ghost for a known finish time (e.g. the KOM): finds the steady
 * power that rides this route in `seconds` at `totalMass`, and replays that ride.
 * So the ghost slows on steep ramps and speeds up on flatter parts.
 */
export function paceGhost(route, seconds, totalMass, info = {}) {
  const dt = 0.5;
  const simulate = (watts) => {
    const ph = new RiderPhysics({ totalMass });
    const t = [0], d = [0];
    let dist = 0, time = 0;
    const limit = seconds * 4 + 600;
    while (dist < route.total && time < limit) {
      const v = ph.step(watts, sampleAt(route, dist).grade, dt);
      dist = Math.min(route.total, dist + v * dt);
      time += dt;
      t.push(time); d.push(dist);
    }
    return { t, d, finished: dist >= route.total, T: time };
  };
  let lo = 10, hi = 2500, best = null, bestW = null;
  for (let i = 0; i < 40; i++) {
    const w = (lo + hi) / 2;
    const r = simulate(w);
    const T = r.finished ? r.T : Infinity;
    if (r.finished) { best = r; bestW = w; }
    if (Math.abs(T - seconds) < 0.25) break;
    if (T > seconds) lo = w; else hi = w;
  }
  if (!best) return evenGhost(seconds, route.total, info);
  const k = seconds / best.T; // stretch so it finishes exactly on time
  const plausible = bestW > 11 && bestW < 2490;
  return {
    ...info,
    t: best.t.map((x) => x * k),
    d: best.d,
    total: seconds,
    routeTotal: route.total,
    even: false,
    watts: plausible ? Math.round(bestW) : null,
  };
}

/**
 * Build a ghost from time + distance streams between two indices.
 * Distances are rescaled so the ghost finishes exactly at routeTotal.
 */
export function makeGhost(time, distance, i0, i1, routeTotal, info = {}) {
  if (!time || !distance || i1 - i0 < 2) return null;
  const t0 = time[i0], d0 = distance[i0];
  const span = distance[i1] - d0;
  if (!(span > 0)) return null;
  const scale = routeTotal / span;
  const t = [], d = [];
  for (let i = i0; i <= i1; i++) {
    const ti = time[i] - t0;
    const di = Math.max(d.length ? d[d.length - 1] : 0, (distance[i] - d0) * scale);
    if (t.length && ti <= t[t.length - 1]) continue;
    t.push(ti);
    d.push(Math.min(routeTotal, di));
  }
  if (t.length < 2) return null;
  d[d.length - 1] = routeTotal;
  return { ...info, t, d, total: t[t.length - 1], routeTotal, even: false };
}

/** Fallback when only a finish time is known: even pace. */
export function evenGhost(seconds, routeTotal, info = {}) {
  return { ...info, t: [0, seconds], d: [0, routeTotal], total: seconds, routeTotal, even: true };
}

function search(arr, x) {
  let lo = 0, hi = arr.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid; else hi = mid;
  }
  return lo;
}

/** Ghost's distance after s seconds. */
export function ghostDistAt(g, s) {
  if (s <= 0) return 0;
  if (s >= g.total) return g.routeTotal;
  const i = search(g.t, s);
  const f = (s - g.t[i]) / (g.t[i + 1] - g.t[i]);
  return g.d[i] + (g.d[i + 1] - g.d[i]) * f;
}

/** Seconds the ghost needed to reach distance m. */
export function ghostTimeAt(g, m) {
  if (m <= 0) return 0;
  if (m >= g.routeTotal) return g.total;
  const i = search(g.d, m);
  const span = g.d[i + 1] - g.d[i];
  const f = span > 0 ? (m - g.d[i]) / span : 0;
  return g.t[i] + (g.t[i + 1] - g.t[i]) * f;
}

const fastest = (efforts) => efforts.reduce((a, b) => (b.elapsed_time < a.elapsed_time ? b : a));

/** Find your PR on a Strava segment and turn it into a ghost. Returns null if you have none. */
export async function loadSegmentPRGhost(segment, routeTotal) {
  const segId = String(segment.id);
  const pr = segment.athlete_pr_effort || {};
  const stats = segment.athlete_segment_stats || {};
  let activityId = pr.pr_activity_id ?? pr.activity_id ?? null;
  let prTime = pr.pr_elapsed_time ?? pr.elapsed_time ?? stats.pr_elapsed_time ?? null;
  let prDate = pr.pr_date ?? pr.start_date_local ?? pr.start_date ?? stats.pr_date ?? null;
  let effort = null;

  // Fallback: list your efforts on the segment (may need a Strava subscription).
  if (!activityId) {
    try {
      const efforts = await strava.segmentEfforts(segId);
      if (efforts?.length) {
        effort = fastest(efforts);
        activityId = effort.activity?.id ?? null;
        prTime = effort.elapsed_time;
        prDate = effort.start_date_local || effort.start_date;
      }
    } catch { /* not available — fall through */ }
  }

  const info = { label: 'Your PR', date: prDate, elapsed: prTime, activityId };
  if (!activityId) return prTime ? evenGhost(prTime, routeTotal, info) : null;

  try {
    if (!effort || effort.start_index == null) {
      const act = await strava.activityWithEfforts(activityId);
      const matches = (act.segment_efforts || []).filter((e) => String(e.segment?.id) === segId);
      if (!matches.length) return prTime ? evenGhost(prTime, routeTotal, info) : null;
      effort = matches.find((e) => e.elapsed_time === prTime) || fastest(matches);
    }
    info.elapsed = effort.elapsed_time;
    info.date = effort.start_date_local || effort.start_date || info.date;
    const s = await strava.timeDistanceStreams(activityId);
    const ghost = makeGhost(s.time, s.distance, effort.start_index, effort.end_index, routeTotal, info);
    return ghost || (info.elapsed ? evenGhost(info.elapsed, routeTotal, info) : null);
  } catch {
    return prTime ? evenGhost(prTime, routeTotal, info) : null;
  }
}
