// "Road ahead" view: the next few hundred metres of the real route drawn in
// perspective from behind your rider. Bends come from the GPS track (smoothed,
// but keeping real corners sharp), hills from the elevation profile (optionally
// exaggerated so they look as steep as they feel). Climb furniture (km boards,
// numbered hairpins, summit signs), scenery by altitude, time-of-day light and
// optional real weather. Same interface as ElevationProfile, so the app can
// drive both: setRoute, setPosition, setGhosts, setAnimating, draw.
import { sampleAt, gradeColor, STEP } from './route.js';
import * as U from './units.js';

const ROAD_HALF = 3.45;   // metres: asphalt half-width
const SEG = 3;            // metres per drawn road slice
const RIDER_JERSEY = '#ff7a1a';
const CAMERAS = {         // distance behind you, height above the road
  low: { back: 5, h: 1.5 },
  standard: { back: 6.5, h: 2.3 },
  high: { back: 10, h: 4.6 },
};

// ---- light: sky colours, sun, haze colour, and a tint laid over the scene ----
const PALETTES = {
  dawn: { sky: ['#4b5d8c', '#d99aa5', '#f3c9a4'], sun: '#ffe1b0', sunY: 0.78, sunR: 18, fog: [232, 208, 200], tint: 'rgba(255,150,120,0.10)' },
  day: { sky: ['#5f9fd6', '#a9cdea', '#d6e4ef'], sun: '#fffbea', sunY: 0.32, sunR: 15, fog: [214, 228, 239], tint: null },
  evening: { sky: ['#3d4f86', '#e98a56', '#f6c27a'], sun: '#ffd27a', sunY: 0.82, sunR: 22, fog: [232, 196, 165], tint: 'rgba(255,110,40,0.13)' },
  night: { sky: ['#060b1a', '#13234a', '#2a3d66'], moon: true, fog: [44, 56, 86], tint: 'rgba(8,14,35,0.55)', stars: true },
};
const OVERCAST = [154, 164, 173];

// ---- scenery by altitude (metres above sea level) ----
const ZONES = {
  low: { ground: ['#76a653', '#6c9c4a'], density: 0.30, kinds: [['oak', 0.55], ['pine', 1]] },
  forest: { ground: ['#5f8f45', '#57863f'], density: 0.48, kinds: [['pine', 0.92], ['oak', 1]] },
  alpine: { ground: ['#93a15e', '#889657'], density: 0.22, kinds: [['pine', 0.35], ['rock', 1]] },
  high: { ground: ['#9a9d8e', '#8f9284'], density: 0.25, kinds: [['rock', 0.6], ['snow', 1]] },
};
const zoneFor = (e) => (e < 1200 ? 'low' : e < 1900 ? 'forest' : e < 2400 ? 'alpine' : 'high');

let FOG = [214, 228, 239];
const hex = (c) => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
const mixCache = new Map();
function setFog(rgb) {
  if (rgb.join() === FOG.join()) return;
  FOG = rgb;
  mixCache.clear();
}
function mix(c, f) {
  const q = Math.round(Math.max(0, Math.min(1, f)) * 40);
  const key = c + q;
  let v = mixCache.get(key);
  if (!v) {
    const a = hex(c), t = q / 40;
    v = `rgb(${Math.round(a[0] + (FOG[0] - a[0]) * t)},${Math.round(a[1] + (FOG[1] - a[1]) * t)},${Math.round(a[2] + (FOG[2] - a[2]) * t)})`;
    mixCache.set(key, v);
  }
  return v;
}
const blend = (a, b, t) => a.map((x, i) => Math.round(x + (b[i] - x) * t));
const rgb = (a) => `rgb(${a[0]},${a[1]},${a[2]})`;
const rnd = (i) => { const x = Math.sin(i * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
const ridge = (x, seed, amp) => amp * (0.55 * Math.sin(x / 140 + seed) + 0.3 * Math.sin(x / 61 + seed * 2.1) + 0.15 * Math.sin(x / 23 + seed * 3.7));
const angleDiff = (a, b) => Math.atan2(Math.sin(b - a), Math.cos(b - a));

export class RoadView {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.route = null;
    this.live = { d: 0, v: 0, cadence: 0, at: performance.now() };
    this.ghosts = [];
    this.crank = 0;
    this.heading = null;
    this.roll = 0;
    this.extraBack = 0;
    this.animating = false;
    this.raf = null;
    this.lastFrame = performance.now();
    this.clock = 0;
    this.opts = { exaggeration: 1.4, camera: 'standard', light: 'auto' };
    this.weather = null; // { cloud 0..1, rain, snow, fog } or null
    this.renderMs = 6;   // running average, for automatic detail
    this.lowDetail = false;
    this.goodSince = 0;
    new ResizeObserver(() => this.requestDraw()).observe(canvas);
  }

  setRoute(route) {
    this.route = route;
    this.live = { d: 0, v: 0, cadence: 0, at: performance.now() };
    this.ghosts = [];
    this.heading = null;
    this.buildGeometry();
    this.requestDraw();
  }
  setPosition(d, v = 0, cadence = 0) { this.live = { d, v, cadence, at: performance.now() }; this.requestDraw(); }
  setGhosts(list) { this.ghosts = list; this.requestDraw(); }
  setAnimating(on) { this.animating = on; this.lastFrame = performance.now(); this.requestDraw(); }
  setOptions(o) { Object.assign(this.opts, o); this.requestDraw(); }
  setWeather(w) { this.weather = w; this.requestDraw(); }
  draw() { this.requestDraw(); }

  requestDraw() {
    if (this.raf) return;
    this.raf = requestAnimationFrame((t) => {
      this.raf = null;
      const dt = Math.min(0.1, (t - this.lastFrame) / 1000);
      this.lastFrame = t;
      if (this.canvas.clientWidth) {
        const t0 = performance.now();
        this.render(t, dt);
        this.trackPerformance(performance.now() - t0, t);
      }
      const weatherMoves = this.weather && (this.weather.rain || this.weather.snow);
      if ((this.animating || weatherMoves) && this.canvas.clientWidth) this.requestDraw();
    });
  }

  /** Lower the detail on slow devices (older iPads), raise it again when there's headroom. */
  trackPerformance(ms, now) {
    this.renderMs = this.renderMs * 0.95 + ms * 0.05;
    if (!this.lowDetail && this.renderMs > 14) { this.lowDetail = true; this.goodSince = 0; }
    if (this.lowDetail) {
      if (this.renderMs < 6) { this.goodSince ||= now; if (now - this.goodSince > 4000) this.lowDetail = false; } else this.goodSince = 0;
    }
  }

  // ================= geometry =================

  /**
   * Local metric coordinates of the GPS track. Straights are smoothed strongly to
   * remove GPS jitter; real corners (hairpins, sharp bends) are kept sharp.
   */
  buildGeometry() {
    const r = this.route;
    const R = 6371000, toRad = Math.PI / 180;
    const lat0 = r.lat[0], lon0 = r.lon[0], k = Math.cos(lat0 * toRad);
    const rawX = r.lon.map((lo) => (lo - lon0) * toRad * R * k);
    const rawY = r.lat.map((la) => (la - lat0) * toRad * R);
    const n = rawX.length;
    const smooth = (a, w) => a.map((_, i) => {
      let s = 0, c = 0;
      for (let j = Math.max(0, i - w); j <= Math.min(n - 1, i + w); j++) { s += a[j]; c++; }
      return s / c;
    });
    const heavyX = smooth(smooth(rawX, 3), 3), heavyY = smooth(smooth(rawY, 3), 3);
    const lightX = smooth(rawX, 1), lightY = smooth(rawY, 1);
    const dirAt = (xs, ys, i, j) => Math.atan2(ys[Math.min(n - 1, Math.max(0, j))] - ys[Math.min(n - 1, Math.max(0, i))], xs[Math.min(n - 1, Math.max(0, j))] - xs[Math.min(n - 1, Math.max(0, i))]);
    // how sharply the road turns around each point (radians over ±30 m)
    const turn = lightX.map((_, i) => Math.abs(angleDiff(dirAt(lightX, lightY, i - 3, i), dirAt(lightX, lightY, i, i + 3))));
    let xs = rawX.map((_, i) => { const w = Math.max(0, Math.min(1, (turn[i] - 0.5) / 0.7)); return heavyX[i] * (1 - w) + lightX[i] * w; });
    let ys = rawY.map((_, i) => { const w = Math.max(0, Math.min(1, (turn[i] - 0.5) / 0.7)); return heavyY[i] * (1 - w) + lightY[i] * w; });
    xs = smooth(xs, 1); ys = smooth(ys, 1);
    this.xs = xs; this.ys = ys;
    const dir = (i, j) => { const dx = xs[j] - xs[i], dy = ys[j] - ys[i], l = Math.hypot(dx, dy) || 1; return [dx / l, dy / l]; };
    this.dirStart = dir(0, Math.min(n - 1, 3));
    this.dirEnd = dir(Math.max(0, n - 4), n - 1);
    this.buildFurniture(turn);
    this.buildProps();
  }

  /** Hairpins, km boards to each summit, summit signs. */
  buildFurniture(turn) {
    const r = this.route, n = this.xs.length;
    this.signs = [];
    // hairpins: the road turns more than ~110° within ±40 m
    const bendAt = (i) => {
      const h = (a, b) => Math.atan2(this.ys[Math.min(n - 1, b)] - this.ys[Math.max(0, a)], this.xs[Math.min(n - 1, b)] - this.xs[Math.max(0, a)]);
      return angleDiff(h(i - 4, i), h(i, i + 4));
    };
    const pins = [];
    for (let i = 4; i < n - 4; i++) {
      const b = bendAt(i);
      if (Math.abs(b) < 1.9) continue;
      const last = pins[pins.length - 1];
      if (last && r.dist[i] - last.d < 80) { if (Math.abs(b) > Math.abs(last.b)) Object.assign(last, { d: r.dist[i], b }); continue; }
      pins.push({ d: r.dist[i], b });
    }
    pins.forEach((p, idx) => this.signs.push({
      d: p.d, kind: 'hairpin', side: p.b > 0 ? -1 : 1, off: 6.5, // outside of the bend
      num: pins.length - idx, alt: sampleAt(r, p.d).ele,
    }));
    // climbs: kilometre (or mile) boards counting down to the summit, and a summit sign
    const unit = U.unitLength();
    for (const c of r.climbs || []) {
      if (c.length >= unit * 0.9) {
        for (let k = Math.floor(c.length / unit); k >= 1; k--) {
          const d = c.end - k * unit;
          if (d < c.start - 30) continue;
          const g = (sampleAt(r, Math.min(c.end, d + unit)).ele - sampleAt(r, d).ele) / Math.min(unit, c.end - d);
          this.signs.push({ d, kind: 'km', side: 1, off: 4.6, left: k, grade: g });
        }
      } else {
        this.signs.push({ d: c.start, kind: 'km', side: 1, off: 4.6, left: c.length / unit, grade: c.avg, short: true });
      }
      const atFinish = Math.abs(c.end - r.total) < 60;
      this.signs.push({ d: Math.min(c.end, r.total - 8), kind: 'summit', side: 1, off: 6, alt: sampleAt(r, c.end).ele, name: atFinish && ['segment', 'climb'].includes(r.meta?.kind) ? r.name : '' });
    }
    // plain "distance to go" posts where nothing else stands
    const every = unit * (r.total > 6 * unit ? 0.5 : 0.1);
    for (let m = every; m < r.total - 30; m += every) {
      if (!this.signs.some((s) => Math.abs(s.d - m) < 60)) this.signs.push({ d: m, kind: 'post', side: 1, off: 4.4 });
    }
    this.signs.sort((a, b) => a.d - b.d);
  }

  /** Trees, rocks and snow patches, chosen by altitude. */
  buildProps() {
    const r = this.route;
    this.props = [];
    for (let i = 0; i < (r.total + 700) / SEG; i++) {
      const d = i * SEG;
      const z = ZONES[zoneFor(sampleAt(r, Math.min(r.total, d)).ele)];
      if (rnd(i) >= z.density) continue;
      const pick = rnd(i + 9);
      const kind = z.kinds.find(([, upTo]) => pick <= upTo)[0];
      this.props.push({ d, kind, side: rnd(i + 7) < 0.5 ? -1 : 1, off: 5.5 + rnd(i + 3) * 11, h: 7 + rnd(i + 5) * 7, r: rnd(i + 11) });
    }
  }

  /** Position on the route in local metres; extends straight past the start and the finish. */
  pos(d) {
    const r = this.route, { xs, ys } = this, n = xs.length;
    if (d <= 0) return [xs[0] + this.dirStart[0] * d, ys[0] + this.dirStart[1] * d];
    if (d >= r.total) { const e = d - r.total; return [xs[n - 1] + this.dirEnd[0] * e, ys[n - 1] + this.dirEnd[1] * e]; }
    let i = Math.min(Math.floor(d / STEP), n - 2);
    while (i < n - 2 && r.dist[i + 1] < d) i++;
    const f = (d - r.dist[i]) / ((r.dist[i + 1] - r.dist[i]) || 1);
    return [xs[i] + (xs[i + 1] - xs[i]) * f, ys[i] + (ys[i + 1] - ys[i]) * f];
  }
  normal(d) {
    const a = this.pos(d - 8), b = this.pos(d + 8);
    const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1;
    return [dy / l, -dx / l]; // points to the right of travel
  }
  ele(d) { return sampleAt(this.route, Math.max(0, Math.min(this.route.total, d))).ele; }
  grade(d) { return d < 0 || d > this.route.total ? 0 : sampleAt(this.route, d).grade; }

  // ================= light & weather =================

  palette() {
    let key = this.opts.light;
    if (!key || key === 'auto') {
      const h = new Date().getHours() + new Date().getMinutes() / 60;
      key = h >= 6 && h < 8 ? 'dawn' : h >= 8 && h < 17.5 ? 'day' : h >= 17.5 && h < 20.5 ? 'evening' : 'night';
    }
    const p = { ...PALETTES[key], key };
    const w = this.weather;
    if (w && w.cloud > 0.65 && key !== 'night') {
      const t = Math.min(0.75, (w.cloud - 0.5) * 1.3);
      p.sky = p.sky.map((c) => rgb(blend(hex(c), OVERCAST, t)));
      p.fog = blend(p.fog, OVERCAST, t * 0.6);
      p.hideSun = w.cloud > 0.85;
    }
    if (w?.fog) p.fog = blend(p.fog, [205, 208, 212], 0.6);
    return p;
  }

  // ================= frame =================

  render(now, dt) {
    const { canvas, ctx } = this;
    const dpr = window.devicePixelRatio || 1;
    const W = canvas.clientWidth, H = canvas.clientHeight;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.clock += dt;
    if (!this.route) {
      ctx.fillStyle = '#1b1f25'; ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#8b95a3'; ctx.font = '13px system-ui, sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('The road appears here once you pick a route', W / 2, H / 2);
      return;
    }
    const r = this.route;
    const pal = this.palette();
    setFog(pal.fog);
    const fogDist = this.weather?.fog ? 90 : 260;
    const segments = this.lowDetail ? 120 : 170;
    const lag = this.animating ? Math.min(0.6, (now - this.live.at) / 1000) : 0;
    const me = Math.max(0, Math.min(r.total, this.live.d + this.live.v * lag));
    this.crank += ((this.live.cadence || 0) / 60) * Math.PI * 2 * dt;
    const ease = (rate) => Math.min(1, dt * rate + (this.animating ? 0 : 1));

    // ----- view elevation: real hills, optionally exaggerated around where you are -----
    const ex = Math.max(1, Math.min(2.5, this.opts.exaggeration || 1));
    const base = this.ele(me);
    const ve = (d) => base + (this.ele(d) - base) * ex;

    // ----- chase camera: preset distance/height, pulls back a little at speed -----
    const camPreset = CAMERAS[this.opts.camera] || CAMERAS.standard;
    const wantBack = Math.max(0, Math.min(4, (this.live.v - 11) * 0.35));
    this.extraBack += (wantBack - this.extraBack) * ease(1.5);
    const CAM_BACK = camPreset.back + this.extraBack, CAM_H = camPreset.h;
    const mePos = this.pos(me), look = this.pos(me + 25);
    const target = Math.atan2(look[1] - mePos[1], look[0] - mePos[0]);
    if (this.heading == null) this.heading = target;
    this.heading += angleDiff(this.heading, target) * ease(4);
    const fx = Math.cos(this.heading), fy = Math.sin(this.heading);
    const rx = fy, ry = -fx; // right-hand side
    const cam = [mePos[0] - fx * CAM_BACK, mePos[1] - fy * CAM_BACK];
    const camY = ve(me - CAM_BACK) + CAM_H;
    const F = Math.min(W * 0.82, ((H * 0.56 - 12) * CAM_BACK) / CAM_H);
    const slope = (ve(me + 40) - ve(me)) / 40;
    const riderDrop = ((CAM_H - (ve(me) - ve(me - CAM_BACK))) * F) / CAM_BACK;
    const hy = Math.min(H * 0.44 + slope * F * 0.55, H - 10 - riderDrop);
    const toCam = (p, wy) => {
      const dx = p[0] - cam[0], dy = p[1] - cam[1];
      const z = dx * fx + dy * fy, lat = dx * rx + dy * ry;
      const s = F / Math.max(0.05, z);
      return { x: W / 2 + lat * s, y: hy - (wy - camY) * s, s, z };
    };

    // ----- lean gently into bends -----
    const bend = angleDiff(Math.atan2(this.pos(me + 2)[1] - mePos[1], this.pos(me + 2)[0] - mePos[0]), Math.atan2(this.pos(me + 30)[1] - this.pos(me + 10)[1], this.pos(me + 30)[0] - this.pos(me + 10)[0]));
    const wantRoll = Math.max(-0.07, Math.min(0.07, -bend * 0.12 * Math.min(1, this.live.v / 6)));
    this.roll += (wantRoll - this.roll) * ease(2);
    ctx.save();
    ctx.translate(W / 2, H * 0.85); ctx.rotate(this.roll); ctx.translate(-W / 2, -H * 0.85);

    this.drawSky(W, H, hy, pal);
    const zoneHere = ZONES[zoneFor(base)];
    // open ground beyond the verges: haze only towards the horizon, not right in front of you
    const groundFill = ctx.createLinearGradient(0, hy, 0, H);
    groundFill.addColorStop(0, mix(zoneHere.ground[0], 0.6));
    groundFill.addColorStop(0.35, mix(zoneHere.ground[1], 0.2));
    groundFill.addColorStop(1, mix(zoneHere.ground[1], 0.05));
    ctx.fillStyle = groundFill; ctx.fillRect(-W, hy, W * 3, H * 2);

    // ----- everything on the ground, painted far → near by depth (works through hairpins) -----
    const items = [];
    const start = Math.ceil((me - CAM_BACK + 0.5) / SEG) * SEG;
    const reach = start + segments * SEG;
    for (let k = 0; k < segments; k++) {
      const dA = start + k * SEG;
      const z = toCam(this.pos(dA + SEG / 2), ve(dA + SEG / 2)).z;
      if (z < 0.3) continue;
      items.push({ z, slice: dA });
    }
    const addSprite = (d, sp, lateral = 0) => {
      const b = this.pos(d), nrm = this.normal(d);
      const p = toCam([b[0] + nrm[0] * lateral, b[1] + nrm[1] * lateral], ve(d));
      if (p.z < 1.5 || p.z > 650) return;
      items.push({ z: p.z - 0.01, sprite: { d, ...sp }, p });
    };
    const keepProp = (p) => !this.lowDetail || p.r < 0.5;
    for (const p of this.props) if (p.d > me - CAM_BACK && p.d < reach && keepProp(p)) addSprite(p.d, { p }, p.side * p.off);
    for (const s of this.signs) if (s.d > me - CAM_BACK && s.d < reach) addSprite(s.d, { sign: s }, s.side * s.off);
    const labels = [];
    this.ghosts.forEach((g, i) => {
      const gd = Math.max(0, Math.min(r.total, g.d + (g.v || 0) * lag));
      const lane = [-0.9, 0.9, -2.1][i % 3]; // own lane per ghost (PR, KOM, QOM)
      if (gd > me + 1 && gd < reach) addSprite(gd, { ghost: g, lane, labels }, lane);
    });
    if (r.total > me && r.total < reach) addSprite(r.total, { finish: true });
    items.sort((a, b) => b.z - a.z);
    const edge = (p, nrm, off, wy) => toCam([p[0] + nrm[0] * off, p[1] + nrm[1] * off], wy);
    for (const it of items) {
      if (it.sprite) { this.drawSprite(it.sprite, it.p, toCam, ve, me, fogDist); continue; }
      const dA = it.slice, dB = dA + SEG;
      const pA = this.pos(dA), pB = this.pos(dB), eA = ve(dA), eB = ve(dB);
      const nA = this.normal(dA), nB = this.normal(dB);
      const fog = 1 - Math.exp(-it.z / fogDist);
      const band = ((Math.floor(dA / (SEG * 3)) % 2) + 2) % 2; // 0 or 1, also before the start line
      const quad = (o1, o2, colr) => {
        const a1 = edge(pA, nA, o1, eA), a2 = edge(pA, nA, o2, eA), b2 = edge(pB, nB, o2, eB), b1 = edge(pB, nB, o1, eB);
        if (a1.z < 0.3 || a2.z < 0.3 || b1.z < 0.3 || b2.z < 0.3) return; // behind the camera
        // Ground seen from underneath (the next switchback's verge reaching over the camera)
        // can't happen on a real hillside, so skip it instead of painting a green ceiling.
        const area = (a2.x - a1.x) * (b2.y - a1.y) - (b2.x - a1.x) * (a2.y - a1.y) + (b2.x - a1.x) * (b1.y - a1.y) - (b1.x - a1.x) * (b2.y - a1.y);
        if (area > 0.5) return;
        ctx.fillStyle = colr; ctx.beginPath(); ctx.moveTo(a1.x, a1.y); ctx.lineTo(a2.x, a2.y); ctx.lineTo(b2.x, b2.y); ctx.lineTo(b1.x, b1.y); ctx.closePath(); ctx.fill();
      };
      const zone = ZONES[zoneFor(this.ele(dA))];
      // Road above you (e.g. the next switchback): draw the mountainside under it, so it
      // sits on a slope instead of floating in the sky.
      const raised = Math.max(eA, eB) > base + 1.5;
      const bank = ROAD_HALF + 3; // a raised road sits on a slope that starts just beyond the asphalt
      if (raised) {
        const foot = base - 3;
        const wall = (pts, colr) => {
          const q = pts.map(([p, nrm, off, wy]) => edge(p, nrm, off, wy));
          // A bank right next to the camera would fill the screen: fade it out as it gets close.
          const alpha = Math.min(1, (Math.min(...q.map((v) => v.z)) - 8) / 35);
          if (alpha <= 0.04) return;
          ctx.globalAlpha = alpha;
          ctx.fillStyle = colr; ctx.beginPath(); ctx.moveTo(q[0].x, q[0].y);
          for (let i = 1; i < q.length; i++) ctx.lineTo(q[i].x, q[i].y);
          ctx.closePath(); ctx.fill();
          ctx.globalAlpha = 1;
        };
        const hill = mix('#4f6f3a', Math.min(1, fog + 0.08));
        wall([[pA, nA, -bank, eA], [pA, nA, bank, eA], [pA, nA, bank, foot], [pA, nA, -bank, foot]], hill);                     // facing you
        wall([[pA, nA, -bank, eA], [pB, nB, -bank, eB], [pB, nB, -bank, foot], [pA, nA, -bank, foot]], mix('#46653a', fog));  // left flank
        wall([[pA, nA, bank, eA], [pB, nB, bank, eB], [pB, nB, bank, foot], [pA, nA, bank, foot]], mix('#46653a', fog));      // right flank
      }
      const verge = raised ? bank : 20;
      quad(-verge, verge, mix(zone.ground[band], fog)); // verge on both sides (narrow on a raised road, so no shelf hangs in the air)
      quad(-ROAD_HALF - 1, ROAD_HALF + 1, mix(band ? '#a38c66' : '#9a8460', fog));
      const g = this.grade(dA);
      const kerb = Math.floor(dA / (SEG * 2)) % 2 ? gradeColor(g) : '#f1f1f1';
      quad(-ROAD_HALF - 0.45, -ROAD_HALF + 0.02, mix(kerb, fog)); quad(ROAD_HALF - 0.02, ROAD_HALF + 0.45, mix(kerb, fog));
      const up = Math.max(-0.05, Math.min(0.12, g));
      quad(-ROAD_HALF, ROAD_HALF, mix(band ? '#5d6168' : '#575b62', Math.max(0, fog - up * 0.8)));
      quad(-ROAD_HALF + 0.2, -ROAD_HALF + 0.28, mix('#e8e8e8', fog)); quad(ROAD_HALF - 0.28, ROAD_HALF - 0.2, mix('#e8e8e8', fog));
      if (Math.floor(dA / (SEG * 2)) % 2 === 0) quad(-0.06, 0.06, mix('#f4f4f4', fog));
    }

    // ----- you -----
    const meP = toCam(mePos, ve(me));
    this.cyclist(meP.x, meP.y, meP.s, RIDER_JERSEY, 1, this.crank, 0);
    if (pal.key === 'night') { // a little red tail light
      ctx.fillStyle = '#ff3b3b'; ctx.beginPath(); ctx.arc(meP.x, meP.y - 0.78 * meP.s, Math.max(1.5, 0.035 * meP.s), 0, Math.PI * 2); ctx.fill();
    }

    // ----- light tint, weather, then ghost labels on top -----
    if (pal.tint) { ctx.fillStyle = pal.tint; ctx.fillRect(-W, -H, W * 3, H * 3); }
    if (pal.key === 'night') this.drawStars(W, hy);
    this.drawWeather(W, H, dt);
    for (const l of labels) this.label(l.x, l.y, l.text, l.color);
    ctx.restore();
    this.drawHud(W, me);
  }

  drawSky(W, H, hy, pal) {
    const { ctx } = this;
    const sky = ctx.createLinearGradient(0, 0, 0, Math.max(1, hy));
    sky.addColorStop(0, pal.sky[0]); sky.addColorStop(0.7, pal.sky[1]); sky.addColorStop(1, pal.sky[2]);
    ctx.fillStyle = sky; ctx.fillRect(-W, -H, W * 3, hy + H + 2);
    const pan = (this.heading / (Math.PI * 2)) * W * 3;
    const sx = ((W * 0.75 + pan) % (W * 3) + W * 3) % (W * 3) - W;
    if (pal.moon) {
      const my = Math.max(24, hy * 0.28);
      ctx.fillStyle = '#f1f3f8'; ctx.beginPath(); ctx.arc(sx, my, 13, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = pal.sky[0]; ctx.beginPath(); ctx.arc(sx + 6, my - 3, 11, 0, Math.PI * 2); ctx.fill();
    } else if (!pal.hideSun && sx > -100 && sx < W + 100) {
      const sy = Math.max(20, hy * pal.sunY);
      const glow = ctx.createRadialGradient(sx, sy, 2, sx, sy, 95);
      glow.addColorStop(0, 'rgba(255,250,225,0.95)'); glow.addColorStop(0.2, 'rgba(255,240,200,0.5)'); glow.addColorStop(1, 'rgba(255,240,200,0)');
      ctx.fillStyle = glow; ctx.fillRect(sx - 95, sy - 95, 190, 190);
      ctx.fillStyle = pal.sun; ctx.beginPath(); ctx.arc(sx, sy, pal.sunR, 0, Math.PI * 2); ctx.fill();
    }
    // clouds: more of them, and greyer, under real cloud cover
    const cover = this.weather ? this.weather.cloud : 0.35;
    const count = Math.round((this.lowDetail ? 3 : 4) + cover * (this.lowDetail ? 3 : 8));
    const grey = Math.round(255 - Math.max(0, cover - 0.5) * 120);
    ctx.fillStyle = pal.key === 'night' ? 'rgba(90,100,130,0.35)' : `rgba(${grey},${grey},${Math.min(255, grey + 4)},0.82)`;
    for (let k = 0; k < count; k++) {
      const span = W + 300;
      const cx0 = ((k * 197 + this.clock * 5 + pan * 0.8) % span + span) % span - 150;
      const cy0 = Math.max(14, hy * (0.12 + 0.11 * (k % 4)));
      const sc = 0.8 + (k % 3) * 0.25;
      for (const [ox, oy, rx, ry] of [[0, 0, 34, 12], [-26, 4, 24, 9], [28, 5, 26, 10], [8, -9, 22, 11]]) {
        ctx.beginPath(); ctx.ellipse(cx0 + ox * sc, cy0 + oy * sc, rx * sc, ry * sc, 0, 0, Math.PI * 2); ctx.fill();
      }
    }
    // mountains: snowier when you're high up
    const high = Math.max(0, Math.min(1, (this.ele(this.live.d) - 1200) / 1200));
    for (const [par, colr, amp, seed, snowy] of [[pan * 0.5, '#8fa8bf', 62, 2.3, true], [pan * 0.9, '#6f8f84', 34, 5.1, high > 0.5]]) {
      ctx.fillStyle = mix(colr, 0.15); ctx.beginPath(); ctx.moveTo(-W, hy + 2);
      for (let x = -W; x <= W * 2; x += 6) ctx.lineTo(x, hy - amp - ridge(x + par, seed, amp));
      ctx.lineTo(W * 2, hy + 2); ctx.closePath(); ctx.fill();
      if (snowy) {
        const line = 1.45 - high * 0.5;
        ctx.fillStyle = 'rgba(255,255,255,0.6)'; ctx.beginPath();
        for (let x = -W; x <= W * 2; x += 6) { const y = hy - amp - ridge(x + par, seed, amp); if (y < hy - amp * line) { ctx.moveTo(x - 3, y + 6); ctx.lineTo(x, y); ctx.lineTo(x + 3, y + 6); } }
        ctx.fill();
      }
    }
  }

  drawStars(W, hy) {
    const { ctx } = this;
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    for (let i = 0; i < 70; i++) {
      const x = rnd(i * 3) * W, y = rnd(i * 3 + 1) * hy * 0.85;
      const tw = 0.6 + 0.4 * Math.sin(this.clock * 2 + i);
      ctx.globalAlpha = tw; ctx.fillRect(x, y, 1.4, 1.4);
    }
    ctx.globalAlpha = 1;
  }

  drawWeather(W, H, dt) {
    const w = this.weather;
    if (!w || (!w.rain && !w.snow)) return;
    const { ctx } = this;
    const n = this.lowDetail ? 50 : 110;
    if (w.snow) {
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      for (let i = 0; i < n; i++) {
        const x = (rnd(i) * W + Math.sin(this.clock + i) * 12 + W) % W;
        const y = (rnd(i + 50) * H + this.clock * (25 + rnd(i + 9) * 20)) % H;
        ctx.beginPath(); ctx.arc(x, y, 1.2 + rnd(i + 3) * 1.4, 0, Math.PI * 2); ctx.fill();
      }
    } else {
      ctx.strokeStyle = 'rgba(200,215,235,0.55)'; ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const x = (rnd(i) * W * 1.2 + this.clock * 60) % (W * 1.2) - W * 0.1;
        const y = (rnd(i + 50) * H + this.clock * (500 + rnd(i + 9) * 200)) % H;
        ctx.moveTo(x, y); ctx.lineTo(x - 3, y + 14);
      }
      ctx.stroke();
    }
  }

  drawSprite(sp, pr, toCam, ve, me, fogDist) {
    const fog = 1 - Math.exp(-pr.z / fogDist);
    if (sp.p) {
      const p = sp.p;
      if (p.kind === 'pine') this.pine(pr.x, pr.y, pr.s, p.h, fog);
      else if (p.kind === 'oak') this.oak(pr.x, pr.y, pr.s, p.h * 0.8, fog);
      else if (p.kind === 'rock') this.rock(pr.x, pr.y, pr.s, 1 + p.r * 2.5, fog);
      else if (p.kind === 'snow') this.snowPatch(pr.x, pr.y, pr.s, 3 + p.r * 5, fog);
    } else if (sp.sign) {
      this.sign(sp.sign, pr, fog);
    } else if (sp.finish) {
      const b = this.pos(sp.d);
      this.arch(pr, this.normal(sp.d), b, ve(sp.d), toCam);
    } else {
      const g = sp.ghost;
      this.cyclist(pr.x, pr.y, pr.s, g.color, 0.62, this.crank + 1.2 + sp.lane, fog * 0.6);
      if (g.label) sp.labels.push({ x: pr.x, y: pr.y - 1.85 * pr.s - 10, text: g.label, color: g.color });
    }
  }

  drawHud(Wpx, me) {
    const { ctx } = this, r = this.route;
    // shrink the boxes on narrow screens (phones) so both fit side by side
    const k = Math.min(1, Wpx / 470);
    ctx.save();
    ctx.scale(k, k);
    const W = Wpx / k;
    this.hudBoxes(W, me, r);
    ctx.restore();
  }

  hudBoxes(W, me, r) {
    const { ctx } = this;
    const gNow = this.grade(me);
    const ahead = U.aheadDistance();
    const gNext = (this.ele(me + ahead) - this.ele(me)) / ahead;
    ctx.fillStyle = 'rgba(15,18,22,0.72)'; this.rrect(12, 12, 160, 60, 10); ctx.fill();
    ctx.fillStyle = gradeColor(gNow); ctx.fillRect(12, 12, 5, 60);
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#fff'; ctx.font = '700 26px system-ui, sans-serif'; ctx.fillText(`${(gNow * 100).toFixed(1)}%`, 26, 44);
    ctx.fillStyle = '#c9d1db'; ctx.font = '12px system-ui, sans-serif'; ctx.fillText(`${U.aheadLabel()} ${(gNext * 100).toFixed(1)}%`, 26, 62);
    ctx.fillStyle = 'rgba(15,18,22,0.72)'; this.rrect(W - 146, 12, 134, 60, 10); ctx.fill();
    ctx.textAlign = 'right';
    ctx.fillStyle = '#fff'; ctx.font = '700 20px system-ui, sans-serif'; ctx.fillText(`${U.speedValue(this.live.v).toFixed(1)} ${U.speedUnit()}`, W - 22, 41);
    ctx.fillStyle = '#c9d1db'; ctx.font = '12px system-ui, sans-serif'; ctx.fillText(`${U.dist(r.total - me)} to go`, W - 22, 62);
  }

  // ================= drawing helpers =================

  rrect(x, y, w, h, rad) {
    const { ctx } = this;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, h, rad); else ctx.rect(x, y, w, h);
  }

  label(x, y, text, color) {
    const { ctx } = this;
    ctx.font = '600 11px system-ui, sans-serif';
    const w = ctx.measureText(text).width + 12;
    ctx.globalAlpha = 0.95; ctx.fillStyle = color; this.rrect(x - w / 2, y - 9, w, 18, 4); ctx.fill();
    ctx.globalAlpha = 1; ctx.fillStyle = '#1a1206'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(text, x, y);
    ctx.textBaseline = 'alphabetic';
  }

  /** Roadside signs: km-to-summit boards, numbered hairpins, summit sign, distance posts. */
  sign(s, pr, fog) {
    const { ctx } = this, { x, y } = pr, sc = pr.s;
    const text = (t, px, ty, color, weight = 700) => {
      if (sc < 7) return;
      ctx.fillStyle = mix(color, fog); ctx.font = `${weight} ${Math.max(8, px * sc)}px system-ui, sans-serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(t, x, ty); ctx.textBaseline = 'alphabetic';
    };
    if (s.kind === 'km') {
      // classic climb board: white plate, coloured band with the next km's gradient
      ctx.fillStyle = mix('#d9dde2', fog); ctx.fillRect(x - 0.06 * sc, y - 1.4 * sc, 0.12 * sc, 1.4 * sc);
      ctx.fillStyle = mix('#ffffff', fog); ctx.fillRect(x - 0.55 * sc, y - 2.35 * sc, 1.1 * sc, 1.0 * sc);
      ctx.fillStyle = mix(gradeColor(s.grade), fog); ctx.fillRect(x - 0.55 * sc, y - 1.65 * sc, 1.1 * sc, 0.3 * sc);
      ctx.strokeStyle = mix('#2b2f36', fog); ctx.lineWidth = Math.max(1, 0.03 * sc); ctx.strokeRect(x - 0.55 * sc, y - 2.35 * sc, 1.1 * sc, 1.0 * sc);
      const left = s.short ? U.dist(s.left * U.unitLength()) : `${s.left} ${U.distUnit()}`;
      text(left, 0.26, y - 2.08 * sc, '#1b1f25');
      text(s.short ? 'climb' : 'to summit', 0.12, y - 1.82 * sc, '#4a525e', 600);
      text(`${(s.grade * 100).toFixed(1)}%`, 0.17, y - 1.5 * sc, '#111', 800);
    } else if (s.kind === 'hairpin') {
      ctx.fillStyle = mix('#d9dde2', fog); ctx.fillRect(x - 0.05 * sc, y - 1.3 * sc, 0.1 * sc, 1.3 * sc);
      ctx.fillStyle = mix('#1f4e8c', fog); this.rrect(x - 0.75 * sc, y - 2.2 * sc, 1.5 * sc, 0.9 * sc, 0.08 * sc); ctx.fill();
      text(`Hairpin ${s.num}`, 0.17, y - 1.95 * sc, '#ffffff');
      text(U.elev(s.alt), 0.15, y - 1.62 * sc, '#cfe0f5', 600);
    } else if (s.kind === 'summit') {
      // wooden summit sign on two posts
      ctx.fillStyle = mix('#6b4a2b', fog);
      ctx.fillRect(x - 0.75 * sc, y - 1.6 * sc, 0.12 * sc, 1.6 * sc); ctx.fillRect(x + 0.63 * sc, y - 1.6 * sc, 0.12 * sc, 1.6 * sc);
      ctx.fillStyle = mix('#8a5f35', fog); this.rrect(x - 0.95 * sc, y - 2.55 * sc, 1.9 * sc, s.name ? 1.15 * sc : 0.95 * sc, 0.1 * sc); ctx.fill();
      text('▲ SUMMIT', 0.2, y - 2.3 * sc, '#fff3dc', 800);
      text(U.elev(s.alt), 0.19, y - 2.03 * sc, '#ffe7bd');
      if (s.name) text(s.name.length > 22 ? `${s.name.slice(0, 21)}…` : s.name, 0.13, y - 1.78 * sc, '#ffe7bd', 600);
    } else {
      ctx.fillStyle = mix('#e9ecef', fog); ctx.fillRect(x - 0.05 * sc, y - 1.3 * sc, 0.1 * sc, 1.3 * sc);
      ctx.fillStyle = mix('#1f6f3f', fog); ctx.fillRect(x - 0.5 * sc, y - 1.75 * sc, 1.0 * sc, 0.5 * sc);
      text(U.dist(this.route.total - s.d), 0.26, y - 1.5 * sc, '#ffffff', 600);
    }
  }

  cyclist(x, y, s, jersey, alpha, crank, fog) {
    const { ctx } = this;
    const c = (col) => (fog ? mix(col, fog) : col);
    ctx.save(); ctx.globalAlpha = alpha; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.fillStyle = 'rgba(0,0,0,0.28)'; ctx.beginPath(); ctx.ellipse(x + 0.12 * s, y, 0.42 * s, 0.07 * s, 0, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = c('#1b1d21'); this.rrect(x - 0.03 * s, y - 0.68 * s, 0.06 * s, 0.68 * s, 0.03 * s); ctx.fill();
    ctx.fillStyle = c('#3a3d42'); ctx.fillRect(x - 0.012 * s, y - 0.62 * s, 0.024 * s, 0.56 * s);
    ctx.fillStyle = c('#2a2c30'); ctx.fillRect(x - 0.05 * s, y - 0.98 * s, 0.1 * s, 0.05 * s);
    for (const [side, a] of [[-1, crank], [1, crank + Math.PI]]) {
      const footY = y - 0.32 * s + Math.sin(a) * 0.16 * s;
      const hipX = x + side * 0.09 * s, hipY = y - 0.98 * s;
      const kneeX = x + side * 0.13 * s, kneeY = (hipY + footY) / 2 - 0.05 * s + Math.sin(a) * 0.05 * s;
      ctx.strokeStyle = c('#15171a'); ctx.lineWidth = 0.13 * s; ctx.beginPath(); ctx.moveTo(hipX, hipY); ctx.lineTo(kneeX, kneeY); ctx.stroke();
      ctx.strokeStyle = c('#d49a6a'); ctx.lineWidth = 0.09 * s; ctx.beginPath(); ctx.moveTo(kneeX, kneeY); ctx.lineTo(x + side * 0.08 * s, footY); ctx.stroke();
      ctx.fillStyle = c('#f2f2f2'); ctx.beginPath(); ctx.ellipse(x + side * 0.08 * s, footY + 0.03 * s, 0.05 * s, 0.035 * s, 0, 0, Math.PI * 2); ctx.fill();
    }
    ctx.fillStyle = c('#15171a'); ctx.beginPath(); ctx.ellipse(x, y - 1.0 * s, 0.17 * s, 0.09 * s, 0, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = c(jersey);
    ctx.beginPath(); ctx.moveTo(x - 0.17 * s, y - 1.02 * s); ctx.lineTo(x + 0.17 * s, y - 1.02 * s); ctx.lineTo(x + 0.23 * s, y - 1.42 * s);
    ctx.quadraticCurveTo(x, y - 1.5 * s, x - 0.23 * s, y - 1.42 * s); ctx.closePath(); ctx.fill();
    ctx.fillStyle = 'rgba(0,0,0,0.18)'; ctx.beginPath(); ctx.moveTo(x + 0.04 * s, y - 1.02 * s); ctx.lineTo(x + 0.17 * s, y - 1.02 * s); ctx.lineTo(x + 0.23 * s, y - 1.42 * s); ctx.lineTo(x + 0.08 * s, y - 1.46 * s); ctx.closePath(); ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.55)'; ctx.fillRect(x - 0.2 * s, y - 1.3 * s, 0.4 * s, 0.035 * s);
    for (const side of [-1, 1]) {
      ctx.strokeStyle = c(jersey); ctx.lineWidth = 0.085 * s; ctx.beginPath(); ctx.moveTo(x + side * 0.21 * s, y - 1.4 * s); ctx.lineTo(x + side * 0.25 * s, y - 1.27 * s); ctx.stroke();
      ctx.strokeStyle = c('#d49a6a'); ctx.lineWidth = 0.065 * s; ctx.beginPath(); ctx.moveTo(x + side * 0.25 * s, y - 1.27 * s); ctx.lineTo(x + side * 0.22 * s, y - 1.12 * s); ctx.stroke();
    }
    ctx.strokeStyle = c('#2a2c30'); ctx.lineWidth = 0.035 * s; ctx.beginPath(); ctx.moveTo(x - 0.24 * s, y - 1.1 * s); ctx.lineTo(x + 0.24 * s, y - 1.1 * s); ctx.stroke();
    ctx.fillStyle = c('#d49a6a'); ctx.fillRect(x - 0.035 * s, y - 1.52 * s, 0.07 * s, 0.06 * s);
    ctx.fillStyle = c('#f4f5f7'); ctx.beginPath(); ctx.ellipse(x, y - 1.58 * s, 0.12 * s, 0.085 * s, 0, Math.PI, 0);
    ctx.lineTo(x + 0.12 * s, y - 1.55 * s); ctx.lineTo(x - 0.12 * s, y - 1.55 * s); ctx.closePath(); ctx.fill();
    ctx.fillStyle = c('#2a2c30'); for (const o of [-0.06, 0, 0.06]) ctx.fillRect(x + o * s - 0.008 * s, y - 1.64 * s, 0.016 * s, 0.05 * s);
    ctx.restore();
  }

  pine(x, y, s, h, fog) {
    const { ctx } = this;
    ctx.fillStyle = mix('#5b3d26', fog); ctx.fillRect(x - 0.18 * s, y - 1.4 * s, 0.36 * s, 1.4 * s);
    for (let k = 0; k < 3; k++) {
      const b = y - (1.0 + k * h * 0.24) * s, t = b - h * 0.42 * s, w = (2.2 - k * 0.55) * s;
      ctx.fillStyle = mix('#2f5d34', fog); ctx.beginPath(); ctx.moveTo(x - w, b); ctx.lineTo(x, t); ctx.lineTo(x + w, b); ctx.closePath(); ctx.fill();
      ctx.fillStyle = mix('#3f7a44', fog); ctx.beginPath(); ctx.moveTo(x - w, b); ctx.lineTo(x, t); ctx.lineTo(x - w * 0.15, b); ctx.closePath(); ctx.fill();
    }
  }

  oak(x, y, s, h, fog) {
    const { ctx } = this;
    ctx.fillStyle = mix('#5e4128', fog); ctx.fillRect(x - 0.22 * s, y - h * 0.45 * s, 0.44 * s, h * 0.45 * s);
    [[0, 0.62, 0.32], [-0.22, 0.52, 0.24], [0.24, 0.5, 0.25], [0.05, 0.78, 0.22]].forEach(([ox, oy, rad], k) => {
      ctx.fillStyle = mix(k % 2 ? '#4f8a3a' : '#437c33', fog); ctx.beginPath(); ctx.arc(x + ox * h * s, y - oy * h * s, rad * h * s, 0, Math.PI * 2); ctx.fill();
    });
    ctx.fillStyle = mix('#6aa34c', fog); ctx.beginPath(); ctx.arc(x - 0.12 * h * s, y - 0.7 * h * s, 0.12 * h * s, 0, Math.PI * 2); ctx.fill();
  }

  rock(x, y, s, size, fog) {
    const { ctx } = this, w = size * s, h = size * 0.7 * s;
    ctx.fillStyle = mix('#7d8187', fog);
    ctx.beginPath(); ctx.moveTo(x - w, y); ctx.lineTo(x - w * 0.7, y - h * 0.8); ctx.lineTo(x - w * 0.1, y - h); ctx.lineTo(x + w * 0.6, y - h * 0.7); ctx.lineTo(x + w, y); ctx.closePath(); ctx.fill();
    ctx.fillStyle = mix('#9a9ea4', fog);
    ctx.beginPath(); ctx.moveTo(x - w * 0.7, y - h * 0.8); ctx.lineTo(x - w * 0.1, y - h); ctx.lineTo(x, y - h * 0.3); ctx.lineTo(x - w * 0.6, y - h * 0.2); ctx.closePath(); ctx.fill();
  }

  snowPatch(x, y, s, size, fog) {
    const { ctx } = this;
    ctx.fillStyle = mix('#f4f7fb', fog);
    ctx.beginPath(); ctx.ellipse(x, y, size * s, size * 0.18 * s, 0, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.ellipse(x + size * 0.5 * s, y - size * 0.05 * s, size * 0.5 * s, size * 0.12 * s, 0, 0, Math.PI * 2); ctx.fill();
  }

  /** Finish gantry with a checkered band and the route's name. */
  arch(centre, nrm, base, e, toCam) {
    const { ctx } = this;
    const l = toCam([base[0] - nrm[0] * 4.6, base[1] - nrm[1] * 4.6], e), r = toCam([base[0] + nrm[0] * 4.6, base[1] + nrm[1] * 4.6], e);
    const s = centre.s, top = centre.y - 4.2 * s;
    ctx.fillStyle = '#2b2f36';
    ctx.fillRect(l.x, l.y - 4.2 * s, 0.25 * s, 4.2 * s);
    ctx.fillRect(r.x - 0.25 * s, r.y - 4.2 * s, 0.25 * s, 4.2 * s);
    const w = r.x - l.x;
    ctx.fillStyle = '#1f4e8c'; ctx.fillRect(l.x, top - 0.9 * s, w, 0.9 * s);
    if (s > 6) {
      const name = this.route.name || 'Finish';
      ctx.fillStyle = '#fff'; ctx.font = `800 ${Math.max(9, 0.45 * s)}px system-ui, sans-serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(name.length > 28 ? `${name.slice(0, 27)}…` : name, l.x + w / 2, top - 0.45 * s, w * 0.95);
      ctx.textBaseline = 'alphabetic';
    }
    for (let c = 0; c < 16; c++) for (let row = 0; row < 2; row++) {
      ctx.fillStyle = (c + row) % 2 ? '#111' : '#fafafa';
      ctx.fillRect(l.x + (c * w) / 16, top + row * 0.35 * s, w / 16 + 0.5, 0.35 * s);
    }
  }
}
