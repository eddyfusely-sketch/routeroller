// Route model: turns GPX or Strava streams into an evenly-resampled,
// smoothed elevation profile with per-point gradient.

export const STEP = 10; // metres between resampled points
const MAX_GRADE = 0.25;

export function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function parseGPX(text, fallbackName = 'GPX route') {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('That file is not valid GPX.');
  let nodes = [...doc.getElementsByTagName('trkpt')];
  if (nodes.length < 2) nodes = [...doc.getElementsByTagName('rtept')];
  if (nodes.length < 2) throw new Error('No track points found in the GPX file.');
  const pts = nodes.map((n) => ({
    lat: parseFloat(n.getAttribute('lat')),
    lon: parseFloat(n.getAttribute('lon')),
    ele: parseFloat(n.getElementsByTagName('ele')[0]?.textContent),
  }));
  const name = doc.getElementsByTagName('name')[0]?.textContent?.trim() || fallbackName;
  const route = buildRoute(name, pts, { source: 'gpx' });

  // Recorded rides carry timestamps → keep time-vs-distance for a ghost rider.
  const times = nodes.map((n) => Date.parse(n.getElementsByTagName('time')[0]?.textContent));
  if (times.every(Number.isFinite) && times[times.length - 1] > times[0]) {
    const time = [], distance = [];
    let d = 0;
    pts.forEach((p, i) => {
      if (i > 0) d += haversine(pts[i - 1].lat, pts[i - 1].lon, p.lat, p.lon) || 0;
      time.push((times[i] - times[0]) / 1000);
      distance.push(d);
    });
    route.timeTrack = { time, distance, date: new Date(times[0]).toISOString() };
  }
  return route;
}

export function fromStreams(name, streams, meta = {}) {
  const ll = streams.latlng;
  if (!ll || ll.length < 2) throw new Error('Strava returned no GPS data for this item.');
  const pts = ll.map((p, i) => ({
    lat: p[0],
    lon: p[1],
    ele: streams.altitude ? streams.altitude[i] : NaN,
    dist: streams.distance ? streams.distance[i] : undefined,
  }));
  return buildRoute(name, pts, meta);
}

export function buildRoute(name, rawPts, meta = {}) {
  // 1. cumulative distance, dropping zero-length steps
  const pts = [];
  let d = 0;
  const useStreamDist = rawPts.every((p) => Number.isFinite(p.dist));
  rawPts.forEach((p, i) => {
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon)) return;
    if (i > 0 && pts.length) {
      const prev = pts[pts.length - 1];
      d = useStreamDist ? p.dist - rawPts[0].dist : prev.dist + haversine(prev.lat, prev.lon, p.lat, p.lon);
      if (d <= prev.dist) return;
    } else {
      d = 0;
    }
    pts.push({ lat: p.lat, lon: p.lon, ele: p.ele, dist: d });
  });
  if (pts.length < 2) throw new Error('Route is too short to ride.');

  // 2. fill missing elevation from nearest known value
  const known = pts.filter((p) => Number.isFinite(p.ele));
  const hasElevation = known.length > 0;
  if (!hasElevation) pts.forEach((p) => { p.ele = 0; });
  else {
    let last = known[0].ele;
    pts.forEach((p) => { if (Number.isFinite(p.ele)) last = p.ele; else p.ele = last; });
  }

  // 3. resample every STEP metres
  const total = pts[pts.length - 1].dist;
  const n = Math.floor(total / STEP) + 1;
  const dist = [], ele = [], lat = [], lon = [];
  let j = 0;
  const pushAt = (x) => {
    while (j < pts.length - 2 && pts[j + 1].dist < x) j++;
    const a = pts[j], b = pts[j + 1];
    const f = Math.min(1, Math.max(0, (x - a.dist) / (b.dist - a.dist)));
    dist.push(x);
    ele.push(a.ele + (b.ele - a.ele) * f);
    lat.push(a.lat + (b.lat - a.lat) * f);
    lon.push(a.lon + (b.lon - a.lon) * f);
  };
  for (let i = 0; i < n; i++) pushAt(i * STEP);
  if (dist[dist.length - 1] < total - 0.5) pushAt(total);

  // 4. smooth elevation (two passes of a ±30 m moving average)
  let sm = ele;
  for (let pass = 0; pass < 2; pass++) {
    const out = new Array(sm.length);
    for (let i = 0; i < sm.length; i++) {
      let sum = 0, c = 0;
      for (let k = Math.max(0, i - 3); k <= Math.min(sm.length - 1, i + 3); k++) { sum += sm[k]; c++; }
      out[i] = sum / c;
    }
    sm = out;
  }

  // 5. gradient over ±20 m
  const grade = sm.map((_, i) => {
    const a = Math.max(0, i - 2), b = Math.min(sm.length - 1, i + 2);
    const g = (sm[b] - sm[a]) / Math.max(1, dist[b] - dist[a]);
    return Math.max(-MAX_GRADE, Math.min(MAX_GRADE, g));
  });

  let gain = 0, loss = 0;
  for (let i = 1; i < sm.length; i++) {
    const dz = sm[i] - sm[i - 1];
    if (dz > 0) gain += dz; else loss -= dz;
  }

  return {
    name,
    meta,
    hasElevation,
    dist, ele: sm, grade, lat, lon,
    total,
    gain, loss,
    maxGrade: Math.max(...grade),
    avgGrade: (sm[sm.length - 1] - sm[0]) / total,
  };
}

/** Interpolated position/elevation/grade at distance d (metres). */
export function sampleAt(route, d) {
  const { dist } = route;
  const x = Math.max(0, Math.min(route.total, d));
  let i = Math.min(Math.floor(x / STEP), dist.length - 2);
  while (i > 0 && dist[i] > x) i--;
  while (i < dist.length - 2 && dist[i + 1] < x) i++;
  const f = Math.max(0, Math.min(1, (x - dist[i]) / (dist[i + 1] - dist[i] || 1)));
  const lerp = (arr) => arr[i] + (arr[i + 1] - arr[i]) * f;
  return { dist: x, ele: lerp(route.ele), grade: lerp(route.grade), lat: lerp(route.lat), lon: lerp(route.lon) };
}

/**
 * Find the climbs on a route: stretches averaging ≥ 3% (over 100 m windows),
 * at least 250 m long and 15 m of gain. Short dips (≤ 150 m) are merged in.
 */
export function findClimbs(route, { minGrade = 0.03, minLength = 250, minGain = 15, mergeGap = 150 } = {}) {
  const { dist, ele, grade } = route;
  const n = dist.length;
  if (n < 3) return [];
  const W = 5; // ±50 m
  const on = [];
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - W), b = Math.min(n - 1, i + W);
    on.push((ele[b] - ele[a]) / Math.max(1, dist[b] - dist[a]) >= minGrade);
  }
  const runs = [];
  let s = -1;
  for (let i = 0; i <= n; i++) {
    if (i < n && on[i]) { if (s < 0) s = i; } else if (s >= 0) { runs.push([s, i - 1]); s = -1; }
  }
  const merged = [];
  for (const r of runs) {
    const prev = merged[merged.length - 1];
    if (prev && dist[r[0]] - dist[prev[1]] <= mergeGap && ele[r[0]] >= ele[prev[1]] - 5) prev[1] = r[1];
    else merged.push([...r]);
  }
  return merged.map(([a, b]) => {
    let top = a;
    for (let i = a; i <= b; i++) if (ele[i] >= ele[top]) top = i;
    let max = 0;
    for (let i = a; i < top; i++) max = Math.max(max, grade[i]);
    const length = dist[top] - dist[a], gain = ele[top] - ele[a];
    return { start: dist[a], end: dist[top], length, gain, avg: gain / Math.max(1, length), max };
  }).filter((c) => c.length >= minLength && c.gain >= minGain);
}

/** Average gradient between two distances. */
export function avgGradeBetween(route, from, to) {
  const b = Math.min(route.total, to);
  if (b - from < 5) return sampleAt(route, from).grade;
  return (sampleAt(route, b).ele - sampleAt(route, from).ele) / (b - from);
}

export function gradeColor(g) {
  const p = g * 100;
  if (p < -2) return '#4da3ff';
  if (p < 2) return '#3ecf8e';
  if (p < 5) return '#c6dd4a';
  if (p < 8) return '#ffb02e';
  if (p < 11) return '#ff6b3d';
  return '#e8336b';
}
