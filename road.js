// "Road ahead" view: the next few hundred metres of the real route drawn in
// perspective from behind your rider. Bends come from the (smoothed) GPS track,
// hills from the elevation profile. Same interface as ElevationProfile, so the
// app can drive both: setRoute, setPosition, setGhosts, setAnimating, draw.
import { sampleAt, gradeColor, STEP } from './route.js';
import * as U from './units.js';

const ROAD_HALF = 3.45;   // metres: asphalt half-width
const SEG = 3;            // metres per drawn road slice
const SEGMENTS = 170;     // ≈ 500 m of road ahead
const CAM_BACK = 6.5;     // camera distance behind your rider
const CAM_H = 2.3;        // camera height above the road
const FOG_DIST = 260;
const FOG = [214, 228, 239];
const RIDER_JERSEY = '#ff7a1a';

const hex = (c) => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
const mixCache = new Map();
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
const rnd = (i) => { const x = Math.sin(i * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
const ridge = (x, seed, amp) => amp * (0.55 * Math.sin(x / 140 + seed) + 0.3 * Math.sin(x / 61 + seed * 2.1) + 0.15 * Math.sin(x / 23 + seed * 3.7));

export class RoadView {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.route = null;
    this.live = { d: 0, v: 0, cadence: 0, at: performance.now() };
    this.ghosts = [];
    this.crank = 0;
    this.heading = null;
    this.animating = false;
    this.raf = null;
    this.lastFrame = performance.now();
    this.clock = 0;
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
  draw() { this.requestDraw(); }

  requestDraw() {
    if (this.raf) return;
    this.raf = requestAnimationFrame((t) => {
      this.raf = null;
      const dt = Math.min(0.1, (t - this.lastFrame) / 1000);
      this.lastFrame = t;
      if (this.canvas.clientWidth) this.render(t, dt);
      if (this.animating && this.canvas.clientWidth) this.requestDraw();
    });
  }

  /** Local metric coordinates of the GPS track, smoothed to remove GPS jitter; plus roadside props. */
  buildGeometry() {
    const r = this.route;
    const R = 6371000, toRad = Math.PI / 180;
    const lat0 = r.lat[0], lon0 = r.lon[0], k = Math.cos(lat0 * toRad);
    let xs = r.lon.map((lo) => (lo - lon0) * toRad * R * k);
    let ys = r.lat.map((la) => (la - lat0) * toRad * R);
    const smooth = (a) => a.map((_, i) => {
      let s = 0, c = 0;
      for (let j = Math.max(0, i - 3); j <= Math.min(a.length - 1, i + 3); j++) { s += a[j]; c++; }
      return s / c;
    });
    for (let p = 0; p < 2; p++) { xs = smooth(xs); ys = smooth(ys); }
    this.xs = xs; this.ys = ys;
    const dir = (i, j) => { const dx = xs[j] - xs[i], dy = ys[j] - ys[i], l = Math.hypot(dx, dy) || 1; return [dx / l, dy / l]; };
    const n = xs.length;
    this.dirStart = dir(0, Math.min(n - 1, 3));
    this.dirEnd = dir(Math.max(0, n - 4), n - 1);

    // trees and distance boards, placed deterministically along the route
    this.props = [];
    for (let i = 0; i < (r.total + 600) / SEG; i++) {
      if (rnd(i) < 0.3) {
        this.props.push({ d: i * SEG, side: rnd(i + 7) < 0.5 ? -1 : 1, off: 5.5 + rnd(i + 3) * 11, h: 7 + rnd(i + 5) * 7, kind: rnd(i + 9) < 0.62 ? 'pine' : 'oak' });
      }
    }
    const every = U.unitLength() * (r.total > 6 * U.unitLength() ? 0.5 : 0.1);
    for (let m = every; m < r.total; m += every) this.props.push({ d: m, side: 1, off: 4.4, kind: 'post' });
    this.props.sort((a, b) => a.d - b.d);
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
    const lag = this.animating ? Math.min(0.6, (now - this.live.at) / 1000) : 0;
    const me = Math.max(0, Math.min(r.total, this.live.d + this.live.v * lag));
    this.crank += ((this.live.cadence || 0) / 60) * Math.PI * 2 * dt;

    // ----- chase camera: always CAM_BACK metres straight behind you, heading eased -----
    const camD = me - CAM_BACK; // only used for elevation and for what counts as "ahead"
    const mePos = this.pos(me), look = this.pos(me + 25);
    let target = Math.atan2(look[1] - mePos[1], look[0] - mePos[0]);
    if (this.heading == null) this.heading = target;
    let diff = target - this.heading;
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    this.heading += diff * Math.min(1, dt * 4 + (this.animating ? 0 : 1));
    const fx = Math.cos(this.heading), fy = Math.sin(this.heading);
    const rx = fy, ry = -fx; // right-hand side
    const cam = [mePos[0] - fx * CAM_BACK, mePos[1] - fy * CAM_BACK];
    const camY = this.ele(camD) + CAM_H;
    // Zoom adapts to the panel so your whole rider (≈1.7 m tall) always fits below the horizon.
    const F = Math.min(W * 0.82, ((H * 0.56 - 12) * CAM_BACK) / CAM_H);
    const slope = (this.ele(me + 40) - this.ele(me)) / 40;
    const riderDrop = ((CAM_H - (this.ele(me) - this.ele(camD))) * F) / CAM_BACK; // horizon → your wheels
    const hy = Math.min(H * 0.44 + slope * F * 0.55, H - 10 - riderDrop);
    const toCam = (p, wy) => {
      const dx = p[0] - cam[0], dy = p[1] - cam[1];
      const z = dx * fx + dy * fy, lat = dx * rx + dy * ry;
      const s = F / Math.max(0.05, z);
      return { x: W / 2 + lat * s, y: hy - (wy - camY) * s, s, z };
    };

    // ----- sky, sun, clouds, mountains (pan with your heading) -----
    const pan = (this.heading / (Math.PI * 2)) * W * 3;
    const sky = ctx.createLinearGradient(0, 0, 0, Math.max(1, hy));
    sky.addColorStop(0, '#5f9fd6'); sky.addColorStop(0.7, '#a9cdea'); sky.addColorStop(1, '#d6e4ef');
    ctx.fillStyle = sky; ctx.fillRect(0, 0, W, H);
    const sunX = ((W * 0.75 + pan) % (W * 3) + W * 3) % (W * 3) - W, sunY = Math.max(20, hy * 0.32);
    if (sunX > -100 && sunX < W + 100) {
      const glow = ctx.createRadialGradient(sunX, sunY, 2, sunX, sunY, 90);
      glow.addColorStop(0, 'rgba(255,250,225,0.95)'); glow.addColorStop(0.2, 'rgba(255,245,200,0.5)'); glow.addColorStop(1, 'rgba(255,245,200,0)');
      ctx.fillStyle = glow; ctx.fillRect(sunX - 90, sunY - 90, 180, 180);
      ctx.fillStyle = '#fffbea'; ctx.beginPath(); ctx.arc(sunX, sunY, 15, 0, Math.PI * 2); ctx.fill();
    }
    ctx.fillStyle = 'rgba(255,255,255,0.82)';
    for (let k = 0; k < 6; k++) {
      const span = W + 300;
      const cx0 = ((k * 260 + this.clock * 5 + pan * 0.8) % span + span) % span - 150;
      const cy0 = Math.max(14, hy * (0.16 + 0.12 * (k % 3)));
      for (const [ox, oy, ex, ey] of [[0, 0, 34, 12], [-26, 4, 24, 9], [28, 5, 26, 10], [8, -9, 22, 11]]) {
        ctx.beginPath(); ctx.ellipse(cx0 + ox, cy0 + oy, ex, ey, 0, 0, Math.PI * 2); ctx.fill();
      }
    }
    for (const [par, colr, amp, seed, snow] of [[pan * 0.5, '#8fa8bf', 62, 2.3, true], [pan * 0.9, '#6f8f84', 34, 5.1, false]]) {
      ctx.fillStyle = colr; ctx.beginPath(); ctx.moveTo(0, hy + 2);
      for (let x = 0; x <= W; x += 6) ctx.lineTo(x, hy - amp - ridge(x + par, seed, amp));
      ctx.lineTo(W, hy + 2); ctx.closePath(); ctx.fill();
      if (snow) {
        ctx.fillStyle = 'rgba(255,255,255,0.55)'; ctx.beginPath();
        for (let x = 0; x <= W; x += 6) { const y = hy - amp - ridge(x + par, seed, amp); if (y < hy - amp * 1.45) { ctx.moveTo(x - 3, y + 6); ctx.lineTo(x, y); ctx.lineTo(x + 3, y + 6); } }
        ctx.fill();
      }
    }
    ctx.fillStyle = mix('#7fa55e', 0.6); ctx.fillRect(0, hy, W, H - hy);

    // ----- which slices of road are ahead (stop where a hairpin turns back towards us) -----
    const slices = [];
    let lastZ = 0;
    const start = Math.ceil((me - CAM_BACK + 0.5) / SEG) * SEG; // from under the camera
    for (let n = 0; n < SEGMENTS; n++) {
      const dA = start + n * SEG;
      const z = toCam(this.pos(dA + SEG), this.ele(dA + SEG)).z;
      if (z <= lastZ - 0.5 && lastZ > 2) break; // a hairpin turning back towards us
      lastZ = Math.max(lastZ, z);
      slices.push(dA);
    }
    const reach = start + slices.length * SEG;

    // ----- sprites (trees, boards, ghosts, finish) grouped by slice -----
    const bySlice = new Map();
    const addSprite = (d, sp) => {
      const k = Math.floor((d - start) / SEG);
      if (k < 0 || k >= slices.length) return;
      if (!bySlice.has(k)) bySlice.set(k, []);
      bySlice.get(k).push({ d, ...sp });
    };
    for (const p of this.props) if (p.d > me - 3 && p.d < reach) addSprite(p.d, { p });
    this.ghosts.forEach((g, i) => {
      const gd = Math.max(0, Math.min(r.total, g.d + (g.v || 0) * lag));
      if (gd > me + 1 && gd < reach) addSprite(gd, { ghost: g, lane: i % 2 ? 0.8 : -0.8 });
    });
    if (r.total > me && r.total < reach) addSprite(r.total, { finish: true });

    // ----- paint far → near: nearer ground naturally hides what's behind a crest -----
    const edge = (p, nrm, off, wy) => toCam([p[0] + nrm[0] * off, p[1] + nrm[1] * off], wy);
    for (let k = slices.length - 1; k >= 0; k--) {
      const dA = slices[k], dB = dA + SEG;
      const pA = this.pos(dA), pB = this.pos(dB), eA = this.ele(dA), eB = this.ele(dB);
      const nA = this.normal(dA), nB = this.normal(dB);
      const zA = toCam(pA, eA).z;
      const fog = 1 - Math.exp(-zA / FOG_DIST);
      const band = Math.floor(dA / (SEG * 3)) % 2;
      const quad = (o1, o2, colr) => {
        const a1 = edge(pA, nA, o1, eA), a2 = edge(pA, nA, o2, eA), b2 = edge(pB, nB, o2, eB), b1 = edge(pB, nB, o1, eB);
        if (a1.z < 0.3 || a2.z < 0.3 || b1.z < 0.3 || b2.z < 0.3) return; // behind the camera
        ctx.fillStyle = colr; ctx.beginPath(); ctx.moveTo(a1.x, a1.y); ctx.lineTo(a2.x, a2.y); ctx.lineTo(b2.x, b2.y); ctx.lineTo(b1.x, b1.y); ctx.closePath(); ctx.fill();
      };
      quad(-70, 70, mix(band ? '#76a653' : '#6c9c4a', fog)); // meadow on both sides
      quad(-ROAD_HALF - 1, ROAD_HALF + 1, mix(band ? '#a38c66' : '#9a8460', fog));
      const g = this.grade(dA);
      const kerb = Math.floor(dA / (SEG * 2)) % 2 ? gradeColor(g) : '#f1f1f1';
      quad(-ROAD_HALF - 0.45, -ROAD_HALF + 0.02, mix(kerb, fog)); quad(ROAD_HALF - 0.02, ROAD_HALF + 0.45, mix(kerb, fog));
      const up = Math.max(-0.05, Math.min(0.12, g));
      quad(-ROAD_HALF, ROAD_HALF, mix(band ? '#5d6168' : '#575b62', Math.max(0, fog - up * 0.8)));
      quad(-ROAD_HALF + 0.2, -ROAD_HALF + 0.28, mix('#e8e8e8', fog)); quad(ROAD_HALF - 0.28, ROAD_HALF - 0.2, mix('#e8e8e8', fog));
      if (Math.floor(dA / (SEG * 2)) % 2 === 0) quad(-0.06, 0.06, mix('#f4f4f4', fog));
      const list = bySlice.get(k);
      if (list) list.sort((a, b) => b.d - a.d).forEach((sp) => this.drawSprite(sp, toCam, me, lag));
    }

    // ----- you -----
    const meP = toCam(mePos, this.ele(me));
    this.cyclist(meP.x, meP.y, meP.s, RIDER_JERSEY, 1, this.crank, 0);
    this.drawHud(W, me);
  }

  drawSprite(sp, toCam, me) {
    const { ctx } = this, r = this.route;
    const base = this.pos(sp.d), nrm = this.normal(sp.d), e = this.ele(sp.d);
    const fog = 1 - Math.exp(-(sp.d - me + CAM_BACK) / FOG_DIST);
    if (sp.p) {
      const p = sp.p, pr = toCam([base[0] + nrm[0] * p.side * p.off, base[1] + nrm[1] * p.side * p.off], e);
      if (pr.z < 1.5) return;
      if (p.kind === 'pine') this.pine(pr.x, pr.y, pr.s, p.h, fog);
      else if (p.kind === 'oak') this.oak(pr.x, pr.y, pr.s, p.h * 0.8, fog);
      else this.post(pr.x, pr.y, pr.s, U.dist(r.total - p.d), fog);
    } else if (sp.finish) {
      this.arch(toCam(base, e), nrm, base, e, toCam);
    } else {
      const g = sp.ghost, pr = toCam([base[0] + nrm[0] * sp.lane, base[1] + nrm[1] * sp.lane], e);
      if (pr.z < 1.5) return;
      this.cyclist(pr.x, pr.y, pr.s, g.color, 0.62, this.crank + 1.2 + sp.lane, fog * 0.6);
      if (g.label) this.label(pr.x, pr.y - 1.85 * pr.s - 10, g.label, g.color);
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

  post(x, y, s, text, fog) {
    const { ctx } = this;
    ctx.fillStyle = mix('#e9ecef', fog); ctx.fillRect(x - 0.05 * s, y - 1.3 * s, 0.1 * s, 1.3 * s);
    ctx.fillStyle = mix('#1f6f3f', fog); ctx.fillRect(x - 0.5 * s, y - 1.75 * s, 1.0 * s, 0.5 * s);
    if (s > 9) {
      ctx.fillStyle = mix('#ffffff', fog); ctx.font = `600 ${Math.max(9, 0.26 * s)}px system-ui, sans-serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(text, x, y - 1.5 * s); ctx.textBaseline = 'alphabetic';
    }
  }

  arch(centre, nrm, base, e, toCam) {
    const { ctx } = this;
    const l = toCam([base[0] - nrm[0] * 4.6, base[1] - nrm[1] * 4.6], e), r = toCam([base[0] + nrm[0] * 4.6, base[1] + nrm[1] * 4.6], e);
    const s = centre.s, top = centre.y - 4.2 * s;
    ctx.fillStyle = '#2b2f36';
    ctx.fillRect(l.x, l.y - 4.2 * s, 0.25 * s, 4.2 * s);
    ctx.fillRect(r.x - 0.25 * s, r.y - 4.2 * s, 0.25 * s, 4.2 * s);
    const w = r.x - l.x;
    for (let c = 0; c < 16; c++) for (let row = 0; row < 2; row++) {
      ctx.fillStyle = (c + row) % 2 ? '#111' : '#fafafa';
      ctx.fillRect(l.x + (c * w) / 16, top + row * 0.35 * s, w / 16 + 0.5, 0.35 * s);
    }
  }
}
