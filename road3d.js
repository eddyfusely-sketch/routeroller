// 3D road view: the real mountains around your route, built from free elevation
// tiles (AWS Terrain Tiles: EU-DEM / SRTM / …), with the road cut into the slope,
// hairpin and distance signs, forests, chalets, rocks, sky, sun and shadows,
// weather, your rider and the ghost riders.
//
// Same interface as the other views (setRoute, setPosition, setGhosts, setAnimating,
// setOptions, setWeather, draw) plus setActive(): nothing is downloaded or built
// until the 3D view is actually switched on.
//
// Built to run on older iPads too: three.js r162 (the last version that still
// supports WebGL 1), no import maps, three detail levels picked automatically,
// and the detail is lowered on the fly if the frame rate drops.
import { sampleAt, avgGradeBetween } from './route.js';
import * as U from './units.js';

const THREE_URL = 'https://cdn.jsdelivr.net/npm/three@0.162.0/build/three.module.min.js';
const TILE_URL = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
let THREE = null, threeLoading = null;
const loadThree = () => (threeLoading ||= import(THREE_URL).then((m) => (THREE = m)));

// Detail levels. "fine" = ground spacing right next to the road; "coarse" = vertex budget for the rest.
const QUALITY = {
  low:    { coarse: 110000, fine: 5,   zone: 18, fineBudget: 60000,  farSp: 260, farR: 16000, farTiles: 16, detailTiles: 20, trees: 3500,  rocks: 400,  houses: 90,  shadows: 0,    pr: 1,    treeDist: 1400, fogFar: 14000, weatherN: 500,  roadStep: 4 },
  medium: { coarse: 260000, fine: 3.5, zone: 22, fineBudget: 140000, farSp: 170, farR: 22000, farTiles: 25, detailTiles: 36, trees: 9000,  rocks: 1200, houses: 160, shadows: 1024, pr: 1,    treeDist: 2200, fogFar: 22000, weatherN: 1000, roadStep: 3 },
  high:   { coarse: 600000, fine: 2.5, zone: 26, fineBudget: 300000, farSp: 110, farR: 26000, farTiles: 36, detailTiles: 49, trees: 22000, rocks: 3000, houses: 260, shadows: 2048, pr: 1.25, treeDist: 3200, fogFar: 32000, weatherN: 1600, roadStep: 2 },
};
const LEVELS = ['low', 'medium', 'high'];
const CAM_ORDER = [['standard', 'Chase'], ['low', 'Low'], ['high', 'High'], ['drone', 'Drone']];
const AUTO_KEY = 'rr.3dAutoLevel';

const CAMS = {
  low: { back: 3.6, up: 1.1, look: 12 },
  standard: { back: 6.5, up: 2.4, look: 9 },
  high: { back: 16, up: 8, look: 8 },
  drone: { back: 34, up: 20, look: 6 },
};
// light: sun height/direction, colours, and how the sky looks
const LIGHTS = {
  dawn:    { elev: 12, az: 95,  sun: 0xffd9b0, sunI: 2.6, hemiI: 0.85, top: 0x5b7fb8, hor: 0xf0c6a6, fog: 0xd9c9c0, exp: 1.0 },
  day:     { elev: 52, az: 175, sun: 0xffffff, sunI: 3.0, hemiI: 1.0,  top: 0x4f8fd6, hor: 0xc9dcec, fog: 0xc4d4e2, exp: 0.95 },
  evening: { elev: 7,  az: 255, sun: 0xffa865, sunI: 2.4, hemiI: 0.65, top: 0x40568f, hor: 0xf1b27c, fog: 0xd8b39a, exp: 1.05 },
  night:   { elev: 35, az: 200, sun: 0x9db4ff, sunI: 0.35, hemiI: 0.22, top: 0x050a18, hor: 0x1d2b4c, fog: 0x18223a, exp: 1.2 },
};
const OVERCAST = 0x9aa4ad;
const HALF = 3.0;                 // asphalt half-width (m)
const FOOT = HALF + 1.6;          // asphalt + shoulder
const REACH = 34;                 // the road bench blends back into the hillside over this distance
const GHOST_LANES = [-0.9, 0.9, -2.1];
const JERSEY = 0xfc6a2a;

const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const angleDiff = (a, b) => { let d = b - a; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return d; };
const frame = () => new Promise((r) => requestAnimationFrame(() => r()));

// ---- noise for natural colour variation and forests ----
function hash(x, y) {
  let h = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}
function vnoise(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const a = hash(xi, yi), b = hash(xi + 1, yi), c = hash(xi, yi + 1), d = hash(xi + 1, yi + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
const fbm = (x, y) => 0.55 * vnoise(x, y) + 0.3 * vnoise(x * 2.1 + 17, y * 2.1 + 5) + 0.15 * vnoise(x * 4.3 + 3, y * 4.3 + 41);

// ---- map projection (Web Mercator → local metres) ----
const TILE = 256;
const worldX = (lon) => ((lon + 180) / 360) * TILE;
const worldY = (lat) => { const s = Math.sin((lat * Math.PI) / 180); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * TILE; };

/** Is 3D possible here at all? (WebGL of any version) */
export function webglAvailable() {
  try { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); } catch { return false; }
}

export class Road3DView {
  /** @param {HTMLElement} wrap  container holding a <canvas>; overlays are added inside it */
  constructor(wrap) {
    this.wrap = wrap;
    this.canvas = wrap.querySelector('canvas');
    this.route = null;
    this.live = { d: 0, v: 0, cadence: 0, at: performance.now() };
    this.ghosts = [];
    this.animating = false;
    this.active = false;
    this.opts = { camera: 'standard', light: 'auto', detail: 'auto' };
    this.weather = null;
    this.onUnavailable = null; // callback(message) when 3D can't run on this device
    this.onCamera = null;      // callback(camera) when the on-screen camera button is used
    this.world = null;         // everything built for the current route
    this.buildId = 0;
    this.renderer = null;
    this.raf = null;
    this.busyUntil = 0;
    this.crank = 0;
    this.camState = null;
    this.perf = { avg: 1 / 60, slowFor: 0, fastFor: 0, step: 0 };
    this.makeOverlays();
    new ResizeObserver(() => { this.resize(); this.requestRender(); }).observe(wrap);
  }

  // ================= public interface =================
  setActive(on) {
    if (this.active === on) return;
    this.active = on;
    if (on) { this.ensureBuilt(); this.requestRender(); }
    else { cancelAnimationFrame(this.raf); this.raf = null; }
  }
  setRoute(route) {
    this.route = route;
    this.live = { d: 0, v: 0, cadence: 0, at: performance.now() };
    this.ghosts = [];
    this.camState = null;
    this.disposeWorld();
    if (this.active) this.ensureBuilt();
    this.requestRender();
  }
  setPosition(d, v = 0, cadence = 0) { this.live = { d, v, cadence, at: performance.now() }; this.requestRender(); }
  setGhosts(list) { this.ghosts = list || []; this.requestRender(); }
  setAnimating(on) { this.animating = on; this.requestRender(); }
  updateCamBtn() {
    const name = (CAM_ORDER.find(([k]) => k === this.opts.camera) || CAM_ORDER[0])[1];
    this.camBtn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="2" y="7" width="14" height="11" rx="2"/><path d="M16 11l6-3v9l-6-3z"/></svg> ${name}`;
  }
  setOptions(o) {
    const detailBefore = this.opts.detail;
    Object.assign(this.opts, o);
    this.updateCamBtn();
    if (o.detail && o.detail !== detailBefore && this.world) { this.disposeWorld(); if (this.active) this.ensureBuilt(); }
    if (this.world) this.applyLight();
    this.requestRender();
  }
  setWeather(w) { this.weather = w; if (this.world) { this.applyLight(); this.buildPrecip(); } this.requestRender(); }
  draw() { this.requestRender(); }
  /** Detail level actually in use ('low' | 'medium' | 'high'), for the settings hint. */
  get level() { return this.world?.level || null; }

  // ================= overlays (HUD, messages, ghost labels) =================
  makeOverlays() {
    const el = (cls, html = '') => { const d = document.createElement('div'); d.className = cls; d.innerHTML = html; this.wrap.appendChild(d); return d; };
    this.hudL = el('r3dHud r3dLeft', '<b>–</b><small>–</small>');
    this.hudR = el('r3dHud r3dRight', '<b>–</b><small>–</small>');
    // on-screen camera button: Chase → Low → High → Drone
    this.camBtn = document.createElement('button');
    this.camBtn.type = 'button'; this.camBtn.className = 'r3dCam';
    this.camBtn.title = 'Change the camera';
    this.camBtn.addEventListener('click', () => {
      const i = CAM_ORDER.findIndex(([k]) => k === (this.opts.camera in CAMS ? this.opts.camera : 'standard'));
      const next = CAM_ORDER[(i + 1) % CAM_ORDER.length][0];
      this.setOptions({ camera: next });
      this.onCamera?.(next);
    });
    this.wrap.appendChild(this.camBtn);
    this.updateCamBtn();
    this.msg = el('r3dMsg', '<span></span><div class="r3dBar"><i></i></div>');
    this.msg.hidden = true;
    this.labelEls = [];
  }
  showMsg(text, frac = null) {
    this.msg.hidden = !text;
    if (!text) return;
    this.msg.querySelector('span').textContent = text;
    const bar = this.msg.querySelector('.r3dBar');
    bar.hidden = frac == null;
    if (frac != null) bar.firstChild.style.width = `${Math.round(clamp(frac) * 100)}%`;
  }

  // ================= building the world =================
  pickLevel() {
    if (LEVELS.includes(this.opts.detail)) return this.opts.detail;
    const remembered = localStorage.getItem(AUTO_KEY);
    if (LEVELS.includes(remembered)) return remembered;
    const webgl2 = this.renderer?.capabilities.isWebGL2;
    const touch = navigator.maxTouchPoints > 1;
    if (!webgl2) return 'low';
    return touch ? 'medium' : 'high';
  }

  async ensureBuilt() {
    if (!this.route || this.world || this.building) return;
    const id = ++this.buildId;
    this.building = true;
    try {
      this.showMsg('Loading 3D…', 0.02);
      await loadThree();
      if (id !== this.buildId) return;
      if (!this.renderer) this.createRenderer();
      const world = await this.build(this.route, this.pickLevel(), id);
      if (id !== this.buildId || !world) { world && this.disposeWorldObj(world); return; }
      this.world = world;
      this.perf = { avg: 1 / 60, slowFor: 0, fastFor: 0, step: 0 };
      this.applyStep();
      this.applyLight();
      this.buildPrecip();
      this.showMsg(null);
      this.resize();
      this.requestRender();
    } catch (err) {
      console.error(err);
      this.showMsg(null);
      const offline = !navigator.onLine || /fetch|network|load/i.test(String(err?.message));
      this.onUnavailable?.(offline
        ? "The 3D view needs an internet connection to load the mountains — showing the Road view instead."
        : "3D isn't available on this device — showing the Road view instead.");
    } finally {
      if (id === this.buildId) this.building = false;
    }
  }

  createRenderer() {
    const r = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true, powerPreference: 'high-performance' });
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer = r;
  }

  disposeWorld() {
    this.buildId++;
    this.building = false;
    if (this.world) this.disposeWorldObj(this.world);
    this.world = null;
    this.labelEls.forEach((e) => e.remove());
    this.labelEls = [];
  }
  disposeWorldObj(w) {
    w.scene.traverse((o) => {
      o.geometry?.dispose();
      const mats = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
      mats.forEach((m) => { m.map?.dispose(); m.dispose(); });
    });
    this.renderer?.renderLists.dispose();
  }

  async build(route, level, id) {
    const Q = QUALITY[level];
    const T = THREE;
    const alive = () => id === this.buildId;
    const W = { level, Q, scene: new T.Scene() };
    const scene = W.scene;

    // ---- route in local metres ----
    const latMin = Math.min(...route.lat), latMax = Math.max(...route.lat), lonMin = Math.min(...route.lon), lonMax = Math.max(...route.lon);
    const lat0 = (latMin + latMax) / 2, lon0 = (lonMin + lonMax) / 2;
    const cx = worldX(lon0), cy = worldY(lat0);
    const S = 156543.03392 * Math.cos((lat0 * Math.PI) / 180);
    const N = route.dist.length;
    let RX = new Float64Array(N), RZ = new Float64Array(N);
    for (let i = 0; i < N; i++) { RX[i] = (worldX(route.lon[i]) - cx) * S; RZ[i] = (worldY(route.lat[i]) - cy) * S; }
    for (let pass = 0; pass < 3; pass++) {
      const nx = RX.slice(), nz = RZ.slice();
      for (let i = 1; i < N - 1; i++) { nx[i] = (RX[i - 1] + 2 * RX[i] + RX[i + 1]) / 4; nz[i] = (RZ[i - 1] + 2 * RZ[i] + RZ[i + 1]) / 4; }
      RX = nx; RZ = nz;
    }
    let xMin = Infinity, xMax = -Infinity, zMin = Infinity, zMax = -Infinity;
    for (let i = 0; i < N; i++) { xMin = Math.min(xMin, RX[i]); xMax = Math.max(xMax, RX[i]); zMin = Math.min(zMin, RZ[i]); zMax = Math.max(zMax, RZ[i]); }
    const M = level === 'low' ? 900 : 1400;
    const DX0 = xMin - M, DX1 = xMax + M, DZ0 = zMin - M, DZ1 = zMax + M;

    // ---- elevation tiles ----
    let done = 0, total = 0;
    const progress = (f) => alive() && this.showMsg('Loading the mountains…', f);
    const pickZoom = (x0, z0, x1, z1, maxZ, maxTiles) => {
      for (let Z = maxZ; Z > 6; Z--) {
        const n = 2 ** Z, tx = (x) => Math.floor(((cx + x / S) * n) / TILE), ty = (z) => Math.floor(((cy + z / S) * n) / TILE);
        if ((tx(x1) - tx(x0) + 1) * (ty(z1) - ty(z0) + 1) <= maxTiles) return Z;
      }
      return 6;
    };
    const loadHeights = async (Z, x0, z0, x1, z1) => {
      const n = 2 ** Z, px = (x) => (cx + x / S) * n, py = (z) => (cy + z / S) * n;
      const tx0 = Math.floor(px(x0) / TILE), tx1 = Math.floor(px(x1) / TILE), ty0 = Math.floor(py(z0) / TILE), ty1 = Math.floor(py(z1) / TILE);
      const cols = tx1 - tx0 + 1, rows = ty1 - ty0 + 1, Wd = cols * TILE, Hd = rows * TILE;
      const heights = new Float32Array(Wd * Hd);
      total += cols * rows;
      const cv = document.createElement('canvas'); cv.width = TILE; cv.height = TILE;
      const c2 = cv.getContext('2d', { willReadFrequently: true });
      const jobs = [];
      for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
        jobs.push((async () => {
          const res = await fetch(TILE_URL(Z, tx, ty));
          if (!res.ok) throw new Error('Elevation tile failed to load');
          const blob = await res.blob();
          let img;
          if (window.createImageBitmap) {
            try { img = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' }); } catch { img = null; }
          }
          if (!img) { // older Safari: no ImageBitmap options
            img = new Image(); img.src = URL.createObjectURL(blob);
            await new Promise((ok, bad) => { img.onload = ok; img.onerror = bad; });
            URL.revokeObjectURL(img.src);
          }
          c2.clearRect(0, 0, TILE, TILE); c2.drawImage(img, 0, 0);
          const d = c2.getImageData(0, 0, TILE, TILE).data;
          const ox = (tx - tx0) * TILE, oy = (ty - ty0) * TILE;
          for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) {
            const i = (y * TILE + x) * 4;
            heights[(oy + y) * Wd + ox + x] = d[i] * 256 + d[i + 1] + d[i + 2] / 256 - 32768;
          }
          done++; progress(0.05 + 0.55 * done / total);
        })());
      }
      await Promise.all(jobs);
      const ox = tx0 * TILE, oy = ty0 * TILE;
      return (x, z) => {
        const fx = clamp(px(x) - ox - 0.5, 0, Wd - 1.001), fy = clamp(py(z) - oy - 0.5, 0, Hd - 1.001);
        const ix = Math.floor(fx), iy = Math.floor(fy), u = fx - ix, v = fy - iy, i = iy * Wd + ix;
        return heights[i] * (1 - u) * (1 - v) + heights[i + 1] * u * (1 - v) + heights[i + Wd] * (1 - u) * v + heights[i + Wd + 1] * u * v;
      };
    };
    const FR = Q.farR;
    const FX0 = Math.min(DX0, -FR) - FR * 0.2, FX1 = Math.max(DX1, FR) + FR * 0.2, FZ0 = Math.min(DZ0, -FR) - FR * 0.2, FZ1 = Math.max(DZ1, FR) + FR * 0.2;
    const [hDetailRaw, hFarRaw] = await Promise.all([
      loadHeights(pickZoom(DX0, DZ0, DX1, DZ1, 13, Q.detailTiles), DX0, DZ0, DX1, DZ1),
      loadHeights(pickZoom(FX0, FZ0, FX1, FZ1, level === 'high' ? 10 : 9, Q.farTiles), FX0, FZ0, FX1, FZ1),
    ]);
    if (!alive()) return null;
    const hDetail = (x, z) => Math.max(-2, hDetailRaw(x, z)); // sea level and below: flat water
    const hFar = (x, z) => Math.max(-2, hFarRaw(x, z));

    // ---- road heights from the terrain, smoothed ----
    let RH = new Float64Array(N);
    for (let i = 0; i < N; i++) RH[i] = hDetail(RX[i], RZ[i]);
    for (let pass = 0; pass < 3; pass++) {
      const o = RH.slice();
      for (let i = 0; i < N; i++) { let s = 0, c = 0; for (let k = Math.max(0, i - 4); k <= Math.min(N - 1, i + 4); k++) { s += RH[k]; c++; } o[i] = s / c; }
      RH = o;
    }
    const at = (d) => {
      if (d < 0 || d > route.total) { // the road carries on a little before the start and after the finish
        const e = d < 0 ? 0 : route.total, a = at(e), b = at(e + (d < 0 ? 10 : -10));
        const k = (d < 0 ? -d : d - route.total) / (Math.hypot(a.x - b.x, a.z - b.z) || 1);
        return { x: a.x + (a.x - b.x) * k, z: a.z + (a.z - b.z) * k, y: a.y };
      }
      const x = d;
      let i = Math.min(N - 2, Math.floor(x / 10));
      while (i > 0 && route.dist[i] > x) i--;
      while (i < N - 2 && route.dist[i + 1] < x) i++;
      const f = clamp((x - route.dist[i]) / (route.dist[i + 1] - route.dist[i] || 1));
      return { x: RX[i] + (RX[i + 1] - RX[i]) * f, z: RZ[i] + (RZ[i + 1] - RZ[i]) * f, y: RH[i] + (RH[i + 1] - RH[i]) * f };
    };
    const headingAt = (d) => { const a = at(d - 9), b = at(d + 9); return Math.atan2(b.z - a.z, b.x - a.x); };
    W.at = at; W.headingAt = headingAt;

    // ---- road samples bucketed for "what road is near here" ----
    const RB = 16, buckets = new Map();
    const bkey = (bx, bz) => (bx + 50000) * 100000 + (bz + 50000);
    for (let d = -40; d <= route.total + 40.01; d += 2) {
      const dd = d, p = at(dd); p.d = dd;
      const k = bkey(Math.floor(p.x / RB), Math.floor(p.z / RB));
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(p);
    }
    const nearbyRoad = (x, z, R, fn) => {
      const bx0 = Math.floor((x - R) / RB), bx1 = Math.floor((x + R) / RB), bz0 = Math.floor((z - R) / RB), bz1 = Math.floor((z + R) / RB);
      for (let bx = bx0; bx <= bx1; bx++) for (let bz = bz0; bz <= bz1; bz++) {
        const list = buckets.get(bkey(bx, bz));
        if (list) for (const s of list) { const dd = Math.hypot(s.x - x, s.z - z); if (dd < R) fn(s, dd); }
      }
    };
    const nearRoadAt = (x, z) => { let nd = 1e9; nearbyRoad(x, z, REACH, (s, dd) => { if (dd < nd) nd = dd; }); return nd; };

    // ---- terrain: coarse grid, fine lattice next to the road ----
    this.showMsg('Shaping the mountainside…', 0.62);
    await frame();
    const area = (DX1 - DX0) * (DZ1 - DZ0);
    const SP = Math.max(7, Math.sqrt(area / Q.coarse));
    const dnx = Math.ceil((DX1 - DX0) / SP) + 1, dnz = Math.ceil((DZ1 - DZ0) / SP) + 1;
    const fineWanted = Math.max(Q.fine, Math.sqrt((route.total * 2 * Q.zone) / Q.fineBudget));
    const F = Math.max(1, Math.round(SP / fineWanted)), FINE = SP / F;
    const benchW = (dist) => 1 - smooth(11, REACH, dist);
    const CAP_R = FOOT + FINE * 1.5;
    const shape = (x, z) => {
      let nd = 1e9, ny = 0, ndd = 0;
      nearbyRoad(x, z, REACH, (s, dd) => { if (dd < nd) { nd = dd; ny = s.y; ndd = s.d; } });
      const n = hDetail(x, z);
      if (nd >= REACH) return [n, nd];
      let h = n + (ny - 0.05 - n) * benchW(nd) - 0.7 * (1 - smooth(5, 10, nd));
      // never higher than any road it lies under, nor than another leg passing close by (hairpins)
      nearbyRoad(x, z, CAP_R, (s, dd) => { if (dd < FOOT || Math.abs(s.d - ndd) > 30) h = Math.min(h, s.y - 0.35); });
      return [h, nd];
    };
    const P = [], NEAR = [], vmap = new Map();
    const vert = (I, J) => {
      const key = I * 1048576 + J;
      let v = vmap.get(key);
      if (v === undefined) {
        const x = DX0 + I * FINE, z = DZ0 + J * FINE, [h, nd] = shape(x, z);
        v = P.length / 3; P.push(x, h, z); NEAR.push(nd); vmap.set(key, v);
      }
      return v;
    };
    const freeVert = (x, z) => { const [h, nd] = shape(x, z); P.push(x, h, z); NEAR.push(nd); return P.length / 3 - 1; };
    const cells = (dnx - 1) * (dnz - 1), isFine = new Uint8Array(cells);
    if (F > 1) for (let j = 0; j < dnz - 1; j++) for (let i = 0; i < dnx - 1; i++) {
      let near = false;
      nearbyRoad(DX0 + (i + 0.5) * SP, DZ0 + (j + 0.5) * SP, Q.zone + SP * 0.71, () => { near = true; });
      isFine[j * (dnx - 1) + i] = near ? 1 : 0;
    }
    const fineAt = (i, j) => i >= 0 && j >= 0 && i < dnx - 1 && j < dnz - 1 && isFine[j * (dnx - 1) + i] === 1;
    const IDX = [], cellStart = new Int32Array(cells + 1);
    const tri = (a, b, c) => {
      const ax = P[a * 3], az = P[a * 3 + 2];
      const cr = (P[b * 3 + 2] - az) * (P[c * 3] - ax) - (P[b * 3] - ax) * (P[c * 3 + 2] - az);
      if (cr > 0) IDX.push(a, b, c); else IDX.push(a, c, b);
    };
    let tick = performance.now();
    for (let j = 0; j < dnz - 1; j++) {
      for (let i = 0; i < dnx - 1; i++) {
        const c = j * (dnx - 1) + i, I0 = i * F, J0 = j * F;
        cellStart[c] = IDX.length / 3;
        if (isFine[c]) {
          for (let b = 0; b < F; b++) for (let a = 0; a < F; a++) {
            const v00 = vert(I0 + a, J0 + b), v10 = vert(I0 + a + 1, J0 + b), v01 = vert(I0 + a, J0 + b + 1), v11 = vert(I0 + a + 1, J0 + b + 1);
            tri(v00, v01, v10); tri(v10, v01, v11);
          }
          continue;
        }
        const up = fineAt(i, j - 1), right = fineAt(i + 1, j), down = fineAt(i, j + 1), left = fineAt(i - 1, j);
        if (!up && !right && !down && !left) {
          const a = vert(I0, J0), b = vert(I0 + F, J0), cc = vert(I0, J0 + F), d = vert(I0 + F, J0 + F);
          tri(a, cc, b); tri(b, cc, d);
          continue;
        }
        const ring = []; // border next to fine cells: fan from the centre, no cracks
        for (let t = 0; t < F; t++) if (t === 0 || up) ring.push(vert(I0 + t, J0));
        for (let t = 0; t < F; t++) if (t === 0 || right) ring.push(vert(I0 + F, J0 + t));
        for (let t = 0; t < F; t++) if (t === 0 || down) ring.push(vert(I0 + F - t, J0 + F));
        for (let t = 0; t < F; t++) if (t === 0 || left) ring.push(vert(I0, J0 + F - t));
        const mid = freeVert(DX0 + (i + 0.5) * SP, DZ0 + (j + 0.5) * SP);
        for (let t = 0; t < ring.length; t++) tri(mid, ring[t], ring[(t + 1) % ring.length]);
      }
      if (performance.now() - tick > 40) {
        await frame(); tick = performance.now();
        if (!alive()) return null;
        this.showMsg('Shaping the mountainside…', 0.62 + 0.18 * (j / dnz));
      }
    }
    cellStart[cells] = IDX.length / 3;
    const POS = new Float32Array(P);
    const terrainY = (x, z) => {
      const i = Math.floor((x - DX0) / SP), j = Math.floor((z - DZ0) / SP);
      if (i < 0 || j < 0 || i >= dnx - 1 || j >= dnz - 1) return hFar(x, z);
      const c = j * (dnx - 1) + i;
      for (let t = cellStart[c]; t < cellStart[c + 1]; t++) {
        const a = IDX[t * 3], b = IDX[t * 3 + 1], e = IDX[t * 3 + 2];
        const x0 = POS[a * 3], z0 = POS[a * 3 + 2], x1 = POS[b * 3], z1 = POS[b * 3 + 2], x2 = POS[e * 3], z2 = POS[e * 3 + 2];
        const den = (z1 - z2) * (x0 - x2) + (x2 - x1) * (z0 - z2);
        const w0 = ((z1 - z2) * (x - x2) + (x2 - x1) * (z - z2)) / den, w1 = ((z2 - z0) * (x - x2) + (x0 - x2) * (z - z2)) / den, w2 = 1 - w0 - w1;
        if (w0 >= -1e-6 && w1 >= -1e-6 && w2 >= -1e-6) return w0 * POS[a * 3 + 1] + w1 * POS[b * 3 + 1] + w2 * POS[e * 3 + 1];
      }
      return shape(x, z)[0];
    };
    W.terrainY = terrainY;
    const surfaceY = (x, z, baseY, dy) => Math.max(baseY + dy, terrainY(x, z) + dy);
    W.surfaceY = surfaceY;

    // colours
    const C = (h) => new T.Color(h);
    const PAL = { low: C(0x6b9444), high: C(0x93a05a), forest: C(0x2c4a25), rock: C(0x88827a), rockDark: C(0x6c665f), snow: C(0xf3f6f9), verge: C(0x7fa64f), water: C(0x3d6f96) };
    const tmp = new T.Color();
    const forestAt = (x, z, h) => { const f = fbm(x / 380, z / 380) + 0.06; return h < 1880 + 160 * vnoise(x / 900, z / 900) ? f : 0; };
    const terrainColor = (x, z, h, ny, nearRoad, out) => {
      if (h <= -1.5) return out.copy(PAL.water);
      out.copy(PAL.low).lerp(PAL.high, clamp((h - 1000) / 1300 + (fbm(x / 160, z / 160) - 0.5) * 0.9));
      const f = forestAt(x, z, h);
      if (f > 0.5 && nearRoad < 0.3) out.lerp(PAL.forest, clamp((f - 0.5) * 7));
      out.lerp(PAL.rock, clamp((h - 2350) / 350) * 0.85);
      out.lerp(vnoise(x / 70, z / 70) > 0.5 ? PAL.rock : PAL.rockDark, smooth(0.84, 0.64, ny));
      const snowLine = 2700 + 260 * fbm(x / 600, z / 600);
      out.lerp(PAL.snow, smooth(snowLine, snowLine + 180, h) * smooth(0.5, 0.72, ny));
      if (nearRoad > 0) out.lerp(PAL.verge, nearRoad * 0.8);
      out.multiplyScalar(0.78 + 0.22 * fbm(x / 45, z / 45) + 0.18 * vnoise(x / 9, z / 9));
      return out;
    };
    const lambert = (o) => new T.MeshLambertMaterial(o);
    {
      const g = new T.BufferGeometry();
      g.setAttribute('position', new T.BufferAttribute(POS, 3));
      g.setIndex(new T.BufferAttribute(new Uint32Array(IDX), 1));
      g.computeVertexNormals();
      const nrm = g.attributes.normal.array, col = new Float32Array(POS.length);
      for (let k = 0; k < POS.length / 3; k++) {
        const nd = NEAR[k];
        terrainColor(POS[k * 3], POS[k * 3 + 2], POS[k * 3 + 1], nrm[k * 3 + 1], benchW(nd) * (nd < 20 ? 1 : 0.5), tmp);
        col[k * 3] = tmp.r; col[k * 3 + 1] = tmp.g; col[k * 3 + 2] = tmp.b;
      }
      g.setAttribute('color', new T.BufferAttribute(col, 3));
      const mesh = new T.Mesh(g, lambert({ vertexColors: true }));
      mesh.receiveShadow = true;
      scene.add(mesh);
    }
    if (!alive()) return null;

    // ---- background mountains ----
    this.showMsg('Building the valley…', 0.82);
    await frame();
    {
      const sp = Q.farSp, inset = 250;
      const nx = Math.ceil((FX1 - FX0) / sp) + 1, nz = Math.ceil((FZ1 - FZ0) / sp) + 1;
      const pos = new Float32Array(nx * nz * 3);
      for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
        const k = j * nx + i, x = FX0 + i * sp, z = FZ0 + j * sp;
        const inside = x > DX0 + inset && x < DX1 - inset && z > DZ0 + inset && z < DZ1 - inset;
        pos[k * 3] = x; pos[k * 3 + 1] = hFar(x, z) - (inside ? 80 : 6); pos[k * 3 + 2] = z;
      }
      const idx = new Uint32Array((nx - 1) * (nz - 1) * 6);
      let q = 0;
      for (let j = 0; j < nz - 1; j++) for (let i = 0; i < nx - 1; i++) {
        const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
        idx[q++] = a; idx[q++] = c; idx[q++] = b; idx[q++] = b; idx[q++] = c; idx[q++] = d;
      }
      const g = new T.BufferGeometry();
      g.setAttribute('position', new T.BufferAttribute(pos, 3));
      g.setIndex(new T.BufferAttribute(idx, 1));
      g.computeVertexNormals();
      const nrm = g.attributes.normal.array, col = new Float32Array(nx * nz * 3);
      for (let k = 0; k < nx * nz; k++) {
        terrainColor(pos[k * 3], pos[k * 3 + 2], pos[k * 3 + 1] + 6, nrm[k * 3 + 1], 0, tmp);
        col[k * 3] = tmp.r; col[k * 3 + 1] = tmp.g; col[k * 3 + 2] = tmp.b;
      }
      g.setAttribute('color', new T.BufferAttribute(col, 3));
      W.far = new T.Mesh(g, lambert({ vertexColors: true, polygonOffset: true, polygonOffsetFactor: 4, polygonOffsetUnits: 4 }));
      scene.add(W.far);
    }

    // ---- the road ----
    this.showMsg('Laying the road…', 0.86);
    await frame();
    const anis = this.renderer.capabilities.getMaxAnisotropy();
    const canvasTex = (w, h, paint, repeat) => {
      const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
      paint(cv.getContext('2d'));
      const t = new T.CanvasTexture(cv);
      t.colorSpace = T.SRGBColorSpace; t.wrapS = t.wrapT = T.RepeatWrapping; t.anisotropy = anis;
      if (repeat) t.repeat.set(...repeat);
      return t;
    };
    const roadTex = canvasTex(128, 512, (g) => {
      g.fillStyle = '#4b4e54'; g.fillRect(0, 0, 128, 512);
      for (let i = 0; i < 2600; i++) { const v = 62 + Math.random() * 34; g.fillStyle = `rgb(${v},${v},${v + 3})`; g.fillRect(Math.random() * 128, Math.random() * 512, 1.5, 1.5); }
      g.fillStyle = 'rgba(255,255,255,.04)'; g.fillRect(30, 0, 16, 512); g.fillRect(82, 0, 16, 512);
      g.fillStyle = '#e9e9e4'; g.fillRect(5, 0, 5, 512); g.fillRect(118, 0, 5, 512); g.fillRect(62, 0, 4, 190);
    });
    const step = Math.max(Q.roadStep, route.total / 30000);
    const ribbon = (offsets, ys, uv) => {
      const ds = [];
      for (let d = -30; d <= route.total + 30.01; d += step) ds.push(d);
      const L = offsets.length, pos = new Float32Array(ds.length * L * 3), uvs = new Float32Array(ds.length * L * 2);
      ds.forEach((d, s) => {
        const p = at(d), h = headingAt(d), nx = -Math.sin(h), nz = Math.cos(h);
        offsets.forEach((o, l) => {
          const k = s * L + l, x = p.x + nx * o, z = p.z + nz * o;
          pos[k * 3] = x; pos[k * 3 + 1] = ys[l] >= 0 ? surfaceY(x, z, p.y, ys[l]) : p.y + ys[l]; pos[k * 3 + 2] = z;
          uvs[k * 2] = uv ? l / (L - 1) : 0; uvs[k * 2 + 1] = d / 16;
        });
      });
      const idx = [];
      for (let s = 0; s < ds.length - 1; s++) for (let l = 0; l < L - 1; l++) { const a = s * L + l, b = a + 1, c = a + L, e = c + 1; idx.push(a, b, c, b, e, c); }
      const g = new T.BufferGeometry();
      g.setAttribute('position', new T.BufferAttribute(pos, 3));
      g.setAttribute('uv', new T.BufferAttribute(uvs, 2));
      g.setIndex(idx); g.computeVertexNormals();
      return g;
    };
    const asphalt = new T.Mesh(ribbon([HALF, HALF / 2, 0, -HALF / 2, -HALF], [0.12, 0.12, 0.12, 0.12, 0.12], true),
      lambert({ map: roadTex, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, side: T.DoubleSide }));
    asphalt.receiveShadow = true;
    const shoulders = new T.Mesh(ribbon([HALF + 1.4, HALF + 0.9, HALF, -HALF, -HALF - 0.9, -HALF - 1.4], [-0.6, 0.06, 0.08, 0.08, 0.06, -0.6], false),
      lambert({ color: 0x9a8c72, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1, side: T.DoubleSide }));
    shoulders.receiveShadow = true;
    scene.add(asphalt, shoulders);
    // stone retaining walls, only where the ground drops away below the road edge
    {
      const stone = canvasTex(256, 256, (g) => {
        g.fillStyle = '#5f594f'; g.fillRect(0, 0, 256, 256);
        for (let row = 0; row < 8; row++) for (let col = -1; col < 6; col++) {
          const w = 44 + Math.random() * 16, x = col * 52 + (row % 2) * 26 + Math.random() * 4, y = row * 32 + 2;
          const v = 150 + Math.random() * 50; g.fillStyle = `rgb(${v},${v - 6},${v - 16})`;
          g.fillRect(x, y, w, 28);
        }
      });
      const pos = [], uvs = [], idx = [];
      for (const side of [1, -1]) {
        let prev = null;
        for (let d = -30; d <= route.total + 30.01; d += step) {
          const dd = d, p = at(dd), h = headingAt(dd), o = side * (HALF + 1.4);
          const x = p.x - Math.sin(h) * o, z = p.z + Math.cos(h) * o;
          const top = p.y - 0.55, bot = Math.min(top, terrainY(x, z) - 0.5);
          const cur = { x, z, top, bot, dd };
          if (prev && (prev.top - prev.bot > 0.05 || top - bot > 0.05)) {
            const k = pos.length / 3;
            pos.push(prev.x, prev.top, prev.z, prev.x, prev.bot, prev.z, x, top, z, x, bot, z);
            uvs.push(prev.dd / 6, 0, prev.dd / 6, (prev.top - prev.bot) / 3, dd / 6, 0, dd / 6, (top - bot) / 3);
            idx.push(k, k + 1, k + 2, k + 1, k + 3, k + 2);
          }
          prev = cur;
        }
      }
      if (pos.length) {
        const g = new T.BufferGeometry();
        g.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
        g.setAttribute('uv', new T.Float32BufferAttribute(uvs, 2));
        g.setIndex(idx); g.computeVertexNormals();
        const walls = new T.Mesh(g, lambert({ map: stone, side: T.DoubleSide }));
        walls.receiveShadow = true;
        scene.add(walls);
      }
    }

    // ---- signs: numbered hairpins on climbs, distance boards to the top, finish arch ----
    const postMat = lambert({ color: 0xdedede });
    const signTex = (big, small, bg) => canvasTex(256, 160, (g) => {
      g.fillStyle = '#fff'; g.fillRect(0, 0, 256, 160);
      g.fillStyle = bg; g.fillRect(8, 8, 240, 144);
      g.fillStyle = '#fff'; g.textAlign = 'center';
      g.font = 'bold 60px system-ui, -apple-system, sans-serif'; g.fillText(big, 128, 80);
      g.font = '600 26px system-ui, -apple-system, sans-serif'; if (small) g.fillText(small, 128, 128);
    });
    const plateGeo = new T.PlaneGeometry(1.4, 0.875), postGeo = new T.CylinderGeometry(0.05, 0.05, 2.2, 6);
    const sign = (d, side, big, small, bg = '#1d4f9c') => {
      const p = at(d), h = headingAt(d), nx = -Math.sin(h), nz = Math.cos(h), off = side * (HALF + 2.2);
      const x = p.x + nx * off, z = p.z + nz * off, y = terrainY(x, z);
      const post = new T.Mesh(postGeo, postMat); post.position.set(x, y + 1.1, z);
      const plate = new T.Mesh(plateGeo, lambert({ map: signTex(big, small, bg), side: T.DoubleSide }));
      plate.position.set(x, y + 2.4, z);
      const back = at(d - 30); plate.lookAt(back.x, y + 2.4, back.z);
      scene.add(post, plate);
    };
    const hairpins = [];
    {
      let best = null;
      for (let d = 40; d < route.total - 40; d += 5) {
        const turn = angleDiff(headingAt(d - 35), headingAt(d + 35));
        const climbing = Math.abs(avgGradeBetween(route, Math.max(0, d - 60), d + 60)) > 0.03;
        if (Math.abs(turn) > 1.9 && climbing) { if (!best || Math.abs(turn) > Math.abs(best.turn)) best = { d, turn }; }
        else if (best) { hairpins.push(best); best = null; }
      }
      if (best) hairpins.push(best);
      hairpins.forEach((hp, i) => {
        hp.num = hairpins.length - i;
        sign(Math.max(5, hp.d - 45), hp.turn > 0 ? -1 : 1, String(hp.num), U.elev(sampleAt(route, hp.d).ele));
      });
    }
    W.hairpins = hairpins;
    for (const c of route.climbs || []) {
      const unit = U.unitLength();
      if (c.end - c.start < 1.5 * unit) continue;
      for (let n = Math.floor((c.end - c.start) / unit); n >= 1; n--) {
        const d = c.end - n * unit;
        if (d > c.start + 50) sign(d, 1, `${n} ${U.distUnit()}`, 'to the top', '#2f6b3a');
      }
    }
    { // finish arch
      const d = route.total - 4, p = at(d), h = headingAt(d), nx = -Math.sin(h), nz = Math.cos(h);
      const named = ['segment', 'climb'].includes(route.meta?.kind) && route.name;
      const text = (named ? `${route.name}` : 'FINISH').toUpperCase().slice(0, 34);
      const t = canvasTex(1024, 128, (g) => {
        for (let i = 0; i < 32; i++) for (let r = 0; r < 2; r++) { g.fillStyle = (i + r) % 2 ? '#111' : '#fff'; g.fillRect(i * 32, 96 + r * 16, 32, 16); }
        g.fillStyle = '#123e7c'; g.fillRect(0, 0, 1024, 96); g.fillStyle = '#fff'; g.textAlign = 'center';
        g.font = 'bold 54px system-ui, -apple-system, sans-serif'; g.fillText(text, 512, 66);
      });
      const banner = new T.Mesh(new T.PlaneGeometry(9, 1.15), lambert({ map: t, side: T.DoubleSide }));
      banner.position.set(p.x, p.y + 4.4, p.z);
      const back = at(d - 30); banner.lookAt(back.x, p.y + 4.4, back.z);
      scene.add(banner);
      for (const s of [-1, 1]) {
        const post = new T.Mesh(new T.CylinderGeometry(0.12, 0.12, 5, 8), postMat);
        post.position.set(p.x + nx * 4.6 * s, p.y + 2.5, p.z + nz * 4.6 * s);
        scene.add(post);
      }
    }

    // ---- forests, chalets, rocks (forest in 400 m blocks so far blocks can be skipped) ----
    this.showMsg('Planting trees…', 0.9);
    await frame();
    const paint = (geo, color) => {
      geo = geo.index ? geo.toNonIndexed() : geo;
      const n = geo.attributes.position.count, c = new Float32Array(n * 3), col = new T.Color(color);
      for (let i = 0; i < n; i++) { c[i * 3] = col.r; c[i * 3 + 1] = col.g; c[i * 3 + 2] = col.b; }
      geo.setAttribute('color', new T.BufferAttribute(c, 3));
      geo.deleteAttribute('uv');
      return geo;
    };
    const merge = (geos) => {
      let n = 0; geos.forEach((g) => (n += g.attributes.position.count));
      const pos = new Float32Array(n * 3), nrm = new Float32Array(n * 3), col = new Float32Array(n * 3);
      let o = 0;
      for (const g of geos) {
        pos.set(g.attributes.position.array, o * 3); nrm.set(g.attributes.normal.array, o * 3); col.set(g.attributes.color.array, o * 3);
        o += g.attributes.position.count;
      }
      const m = new T.BufferGeometry();
      m.setAttribute('position', new T.BufferAttribute(pos, 3)); m.setAttribute('normal', new T.BufferAttribute(nrm, 3)); m.setAttribute('color', new T.BufferAttribute(col, 3));
      return m;
    };
    const flatMat = lambert({ vertexColors: true, flatShading: true });
    const trunk = paint(new T.CylinderGeometry(0.18, 0.26, 2.4, 4, 1, true).translate(0, 1.2, 0), 0x5a4030);
    const pine = merge([trunk, paint(new T.ConeGeometry(2.3, 5.2, 6).translate(0, 4.2, 0), 0x2f5a2c), paint(new T.ConeGeometry(1.7, 4.2, 5).translate(0, 6.9, 0), 0x356432)]);
    const broad = merge([trunk, paint(new T.IcosahedronGeometry(2.6, 0).translate(0, 4.6, 0), 0x4c7a32)]);
    const m4 = new T.Matrix4(), q = new T.Quaternion(), sc = new T.Vector3(), ps = new T.Vector3(), upV = new T.Vector3(0, 1, 0);
    const pinesM = [], broadM = [];
    let tries = 0;
    tick = performance.now();
    while (pinesM.length + broadM.length < Q.trees && tries++ < Q.trees * 20) {
      let x, z;
      if (Math.random() < 0.7) { const p = at(Math.random() * route.total), r = 14 + Math.pow(Math.random(), 1.6) * 600, a = Math.random() * Math.PI * 2; x = p.x + Math.cos(a) * r; z = p.z + Math.sin(a) * r; }
      else { x = DX0 + Math.random() * (DX1 - DX0); z = DZ0 + Math.random() * (DZ1 - DZ0); }
      if (x < DX0 || x > DX1 || z < DZ0 || z > DZ1 || nearRoadAt(x, z) < 13) continue;
      const y = terrainY(x, z);
      if (y < 0.5) continue;
      const f = forestAt(x, z, y), lone = Math.random() < 0.06 && y < 2150;
      if (!(f > 0.5 && Math.random() < clamp((f - 0.48) * 6)) && !lone) continue;
      const slope = Math.abs(terrainY(x + 3, z) - terrainY(x - 3, z)) / 6 + Math.abs(terrainY(x, z + 3) - terrainY(x, z - 3)) / 6;
      if (slope > 1.1) continue;
      const s = 0.7 + Math.random() * 0.7;
      q.setFromAxisAngle(upV, Math.random() * Math.PI * 2);
      sc.set(s, s * (0.85 + Math.random() * 0.4), s);
      m4.compose(ps.set(x, y - 0.3, z), q, sc);
      (y < 1250 && Math.random() < 0.55 ? broadM : pinesM).push(m4.clone());
      if (performance.now() - tick > 40) { await frame(); tick = performance.now(); if (!alive()) return null; }
    }
    W.treeBlocks = [];
    const BLOCK = 400, col = new T.Color(), pv = new T.Vector3();
    for (const [geo, list] of [[pine, pinesM], [broad, broadM]]) {
      const groups = new Map();
      for (const m of list) { pv.setFromMatrixPosition(m); const key = `${Math.floor(pv.x / BLOCK)},${Math.floor(pv.z / BLOCK)}`; if (!groups.has(key)) groups.set(key, []); groups.get(key).push(m); }
      for (const [key, ms] of groups) {
        const im = new T.InstancedMesh(geo, flatMat, ms.length);
        ms.forEach((m, i) => { im.setMatrixAt(i, m); im.setColorAt(i, col.setHSL(0, 0, 0.75 + Math.random() * 0.4)); });
        im.receiveShadow = true; im.computeBoundingSphere();
        const [bx, bz] = key.split(',').map(Number);
        W.treeBlocks.push({ im, x: (bx + 0.5) * BLOCK, z: (bz + 0.5) * BLOCK });
        scene.add(im);
      }
    }
    {
      const roofShape = new T.Shape([new T.Vector2(-4.6, 0), new T.Vector2(4.6, 0), new T.Vector2(0, 3.2)]);
      const roof = new T.ExtrudeGeometry(roofShape, { depth: 11, bevelEnabled: false }).translate(0, 5.4, -5.5);
      const chalet = merge([paint(new T.BoxGeometry(8, 5.6, 10).translate(0, 2.8, 0), 0xe8ddc8), paint(new T.BoxGeometry(8.6, 0.25, 1.3).translate(0, 3, 5.6), 0x6b4a2e), paint(roof, 0x5b4a40)]);
      const rock = paint(new T.DodecahedronGeometry(1.4, 0), 0x8f8a83);
      const climbTop = route.total > 2000 && (route.climbs || []).some((c) => c.end > route.total - 200);
      const houses = [], rocks = [];
      for (let t = 0; t < Q.houses * 25 && houses.length < Q.houses; t++) {
        const nearTop = climbTop && Math.random() < 0.45;
        const d = nearTop ? route.total - Math.random() * 1600 : Math.random() * route.total;
        const p = at(d), h = headingAt(d), side = Math.random() < 0.5 ? -1 : 1, off = 16 + Math.random() * 70;
        const x = p.x - Math.sin(h) * off * side, z = p.z + Math.cos(h) * off * side;
        if (nearRoadAt(x, z) < 14 || hash(Math.round(x / 40), Math.round(z / 40)) > (nearTop ? 0.5 : 0.06)) continue;
        const y = terrainY(x, z);
        if (y < 0.5 || Math.abs(terrainY(x + 5, z) - terrainY(x - 5, z)) > 4 || Math.abs(terrainY(x, z + 5) - terrainY(x, z - 5)) > 4) continue;
        if (houses.some((o) => Math.hypot(o.x - x, o.z - z) < 16)) continue;
        q.setFromAxisAngle(upV, -h + (Math.random() < 0.5 ? 0 : Math.PI / 2));
        const s = 0.8 + Math.random() * 0.5; sc.set(s, s * (nearTop ? 1 + Math.random() * 1.2 : 1), s);
        houses.push({ x, z, m: m4.compose(ps.set(x, y - 0.8, z), q, sc).clone() });
      }
      for (let t = 0; t < Q.rocks * 20 && rocks.length < Q.rocks; t++) {
        const p = at(Math.random() * route.total), r = 12 + Math.random() * 700, a = Math.random() * Math.PI * 2;
        const x = p.x + Math.cos(a) * r, z = p.z + Math.sin(a) * r, y = terrainY(x, z);
        const steep = Math.abs(terrainY(x + 4, z) - terrainY(x - 4, z)) / 8 + Math.abs(terrainY(x, z + 4) - terrainY(x, z - 4)) / 8;
        if (nearRoadAt(x, z) < 10 || (y < 1900 && steep < 0.8) || Math.random() > 0.5) continue;
        q.setFromEuler(new T.Euler(Math.random() * 3, Math.random() * 3, Math.random() * 3));
        const s = 0.3 + Math.pow(Math.random(), 2) * 1.8; sc.set(s * 1.3, s * 0.8, s);
        rocks.push(m4.compose(ps.set(x, y - 0.2 * s, z), q, sc).clone());
      }
      for (const [geo, list] of [[chalet, houses.map((o) => o.m)], [rock, rocks]]) {
        if (!list.length) continue;
        const im = new T.InstancedMesh(geo, flatMat, list.length);
        list.forEach((m, i) => im.setMatrixAt(i, m));
        im.castShadow = Q.shadows > 0; im.receiveShadow = true; im.computeBoundingSphere();
        scene.add(im);
      }
    }

    // ---- sky, light, fog ----
    W.sky = new T.Mesh(new T.SphereGeometry(1000, 24, 12), new T.ShaderMaterial({
      side: T.BackSide, depthWrite: false, fog: false,
      uniforms: { top: { value: new T.Color() }, hor: { value: new T.Color() }, ground: { value: new T.Color() }, sunDir: { value: new T.Vector3(0, 1, 0) }, sunCol: { value: new T.Color() }, sunAmt: { value: 1 } },
      vertexShader: 'varying vec3 vDir; void main(){ vDir = normalize(position); vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0); gl_Position = p.xyww; }',
      fragmentShader: `uniform vec3 top; uniform vec3 hor; uniform vec3 ground; uniform vec3 sunDir; uniform vec3 sunCol; uniform float sunAmt; varying vec3 vDir;
        void main(){ vec3 d = normalize(vDir); float h = d.y;
          vec3 c = h > 0.0 ? mix(hor, top, pow(clamp(h, 0.0, 1.0), 0.55)) : mix(hor, ground, clamp(-h * 6.0, 0.0, 1.0));
          float s = max(dot(d, normalize(sunDir)), 0.0);
          c += sunCol * sunAmt * (pow(s, 900.0) * 6.0 + pow(s, 14.0) * 0.25);
          gl_FragColor = vec4(c, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
    }));
    W.sky.renderOrder = -1;
    W.sky.frustumCulled = false;
    scene.add(W.sky);
    W.sun = new T.DirectionalLight(0xffffff, 3);
    W.sun.castShadow = Q.shadows > 0;
    if (Q.shadows) {
      W.sun.shadow.mapSize.set(Q.shadows, Q.shadows);
      Object.assign(W.sun.shadow.camera, { left: -60, right: 60, top: 60, bottom: -60, near: 1, far: 600 });
      W.sun.shadow.bias = -0.0004; W.sun.shadow.normalBias = 0.4;
    }
    W.hemi = new T.HemisphereLight(0xbcd4ff, 0x4a5a32, 1);
    scene.add(W.sun, W.sun.target, W.hemi);
    scene.fog = new T.Fog(0xbfcfdf, 2500, Q.fogFar);
    W.camera = new T.PerspectiveCamera(60, 1, 0.5, 70000);

    // ---- riders ----
    W.rider = this.makeRider(JERSEY, 1);
    scene.add(W.rider);
    W.tail = new T.Mesh(new T.SphereGeometry(0.05, 8, 6), new T.MeshBasicMaterial({ color: 0xff2a2a }));
    W.tail.position.set(0, 0.95, -0.55);
    W.rider.add(W.tail);
    W.ghostRiders = [];
    W.ghostLanes = GHOST_LANES;
    W.hDetail = hDetail;
    return W;
  }

  makeRider(color, opacity) {
    const T = THREE;
    const g = new T.Group();
    const ghost = opacity < 1;
    const mat = (c) => new T.MeshLambertMaterial({ color: c, transparent: ghost, opacity, depthWrite: !ghost });
    const jersey = mat(color), shorts = mat(ghost ? color : 0x15171b), skin = mat(ghost ? color : 0xd9a07a), black = mat(ghost ? color : 0x111111), frameM = mat(ghost ? color : 0xe8e8e8);
    const unit = new T.CylinderGeometry(1, 1, 1, 6);
    const yAxis = new T.Vector3(0, 1, 0), tv = new T.Vector3();
    const limb = (r, m) => { const o = new T.Mesh(unit, m); o.userData.r = r; o.castShadow = !ghost; g.add(o); return o; };
    const place = (o, a, b) => {
      tv.subVectors(b, a); const len = tv.length();
      o.position.copy(a).addScaledVector(tv, 0.5);
      o.quaternion.setFromUnitVectors(yAxis, tv.normalize());
      o.scale.set(o.userData.r, len, o.userData.r);
    };
    const V = (x, y, z) => new T.Vector3(x, y, z);
    for (const z of [-0.52, 0.5]) {
      const w = new T.Mesh(new T.TorusGeometry(0.34, 0.025, 6, 28), black); w.position.set(0, 0.34, z); w.rotation.y = Math.PI / 2; w.castShadow = !ghost; g.add(w);
    }
    const BB = V(0, 0.3, 0), rear = V(0, 0.34, -0.52), front = V(0, 0.34, 0.5), seat = V(0, 0.82, -0.17), head = V(0, 0.8, 0.38), bars = V(0, 0.9, 0.44);
    for (const [a, b] of [[rear, BB], [BB, seat], [seat, rear], [BB, head], [seat, head], [head, front], [head, bars]]) place(limb(0.018, frameM), a, b);
    place(limb(0.15, jersey), V(0, 0.93, -0.2), V(0, 1.3, 0.22));
    const helmet = new T.Mesh(new T.SphereGeometry(0.125, 12, 8, 0, Math.PI * 2, 0, Math.PI / 2), ghost ? jersey : mat(0xffffff));
    helmet.position.set(0, 1.44, 0.34); helmet.rotation.x = 0.5; g.add(helmet);
    const face = new T.Mesh(new T.SphereGeometry(0.105, 10, 8), skin); face.position.set(0, 1.42, 0.35); g.add(face);
    for (const s of [-1, 1]) {
      const sh = V(0.17 * s, 1.28, 0.2), hand = V(0.19 * s, 0.92, 0.44), elbow = V(0.2 * s, 1.08, 0.36);
      place(limb(0.045, jersey), sh, elbow); place(limb(0.038, skin), elbow, hand);
    }
    const legs = [-1, 1].map((s) => ({ s, thigh: limb(0.07, shorts), shin: limb(0.05, skin), shoe: limb(0.045, black) }));
    const hip = V(0, 0, 0), pedal = V(0, 0, 0), knee = V(0, 0, 0), mid = V(0, 0, 0), dir = V(0, 0, 0), perp = V(0, 0, 0), s1 = V(0, 0, 0), s2 = V(0, 0, 0);
    g.userData.pedal = (crank) => {
      for (const L of legs) {
        const a = crank + (L.s > 0 ? Math.PI : 0);
        hip.set(0.1 * L.s, 0.9, -0.19);
        pedal.set(0.13 * L.s, 0.3 - 0.17 * Math.cos(a), 0.17 * Math.sin(a));
        const TL = 0.47, SL = 0.46, dist = Math.min(hip.distanceTo(pedal), TL + SL - 0.01);
        dir.subVectors(pedal, hip).normalize();
        const along = (TL * TL - SL * SL + dist * dist) / (2 * dist), upAmt = Math.sqrt(Math.max(0, TL * TL - along * along));
        perp.set(0, dir.z, -dir.y).normalize(); if (perp.z < 0) perp.negate();
        knee.copy(hip).addScaledVector(dir, along).addScaledVector(perp, upAmt);
        mid.copy(hip).addScaledVector(dir, dist);
        place(L.thigh, hip, knee); place(L.shin, knee, mid);
        place(L.shoe, s1.copy(mid).add(V(0, 0, -0.06)), s2.copy(mid).add(V(0, -0.02, 0.12)));
      }
    };
    return g;
  }

  // ================= light & weather =================
  applyLight() {
    const W = this.world; if (!W) return;
    const T = THREE;
    let key = this.opts.light;
    if (!key || key === 'auto') {
      const h = new Date().getHours() + new Date().getMinutes() / 60;
      key = h >= 6 && h < 8 ? 'dawn' : h >= 8 && h < 17.5 ? 'day' : h >= 17.5 && h < 20.5 ? 'evening' : 'night';
    }
    const L = LIGHTS[key] || LIGHTS.day;
    const w = this.weather;
    const cloud = w ? clamp(((w.cloud ?? 0) - 0.5) * 1.6, 0, 0.85) : 0;
    const wet = w && (w.rain || w.snow) ? 0.25 : 0;
    const dull = key === 'night' ? 0 : Math.min(0.9, cloud + wet);
    const top = new T.Color(L.top).lerp(new T.Color(OVERCAST), dull);
    const hor = new T.Color(L.hor).lerp(new T.Color(OVERCAST).offsetHSL(0, 0, 0.08), dull);
    let fog = new T.Color(L.fog).lerp(new T.Color(OVERCAST), dull * 0.8);
    if (w?.fog) fog = fog.lerp(new T.Color(0xcfd3d8), key === 'night' ? 0.2 : 0.7);
    const u = W.sky.material.uniforms;
    u.top.value.copy(top); u.hor.value.copy(w?.fog ? fog : hor); u.ground.value.copy(fog);
    const dirV = new T.Vector3().setFromSphericalCoords(1, THREE.MathUtils.degToRad(90 - L.elev), THREE.MathUtils.degToRad(L.az));
    W.sunDir = dirV;
    u.sunDir.value.copy(dirV); u.sunCol.value.set(L.sun); u.sunAmt.value = key === 'night' ? 0.25 : 1 - dull;
    W.sun.color.set(L.sun); W.sun.intensity = L.sunI * (1 - dull * 0.75);
    W.hemi.intensity = L.hemiI * (1 + dull * 0.3);
    this.world.scene.fog.color.copy(fog);
    this.world.scene.fog.near = w?.fog ? 20 : 2500;
    this.world.scene.fog.far = w?.fog ? 650 : W.Q.fogFar * (1 - dull * 0.35);
    this.renderer.toneMappingExposure = L.exp;
    W.tail.visible = key === 'night' || key === 'evening' || !!w?.fog;
  }

  buildPrecip() {
    const W = this.world; if (!W) return;
    const T = THREE;
    if (W.precip) { W.scene.remove(W.precip); W.precip.geometry.dispose(); W.precip.material.dispose(); W.precip = null; }
    const w = this.weather;
    if (!w || !(w.rain || w.snow)) return;
    const n = W.Q.weatherN, box = 40;
    const pos = new Float32Array(n * (w.rain ? 6 : 3));
    const seeds = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { seeds[i * 3] = (Math.random() - 0.5) * box * 2; seeds[i * 3 + 1] = Math.random() * 24; seeds[i * 3 + 2] = (Math.random() - 0.5) * box * 2; }
    const g = new T.BufferGeometry();
    g.setAttribute('position', new T.BufferAttribute(pos, 3));
    W.precip = w.rain
      ? new T.LineSegments(g, new T.LineBasicMaterial({ color: 0xb9c6d4, transparent: true, opacity: 0.55, fog: false }))
      : new T.Points(g, new T.PointsMaterial({ color: 0xffffff, size: 0.13, transparent: true, opacity: 0.9, fog: false }));
    W.precip.frustumCulled = false;
    W.precip.userData = { seeds, rain: !!w.rain, box, t: 0 };
    W.scene.add(W.precip);
  }

  updatePrecip(dt, center) {
    const P = this.world?.precip; if (!P) return;
    const { seeds, rain, box } = P.userData;
    P.userData.t += dt;
    const fall = rain ? 14 : 1.2, pos = P.geometry.attributes.position.array, n = seeds.length / 3;
    for (let i = 0; i < n; i++) {
      let y = seeds[i * 3 + 1] - fall * dt;
      if (y < -3) y += 27;
      seeds[i * 3 + 1] = y;
      const drift = rain ? 0 : Math.sin(P.userData.t * 0.8 + i) * 0.6;
      const x = center.x + ((seeds[i * 3] + drift + box) % (box * 2) + box * 2) % (box * 2) - box;
      const z = center.z + ((seeds[i * 3 + 2] + box) % (box * 2) + box * 2) % (box * 2) - box;
      if (rain) { pos.set([x, center.y + y, z, x + 0.05, center.y + y + 0.7, z], i * 6); }
      else pos.set([x, center.y + y, z], i * 3);
    }
    P.geometry.attributes.position.needsUpdate = true;
  }

  // ================= frame loop =================
  requestRender() {
    if (!this.active) return;
    this.busyUntil = Math.max(this.busyUntil, performance.now() + 1500); // let the camera settle
    if (this.raf) return;
    this.lastT = performance.now();
    const loop = (t) => {
      this.raf = null;
      if (!this.active) return;
      const dt = Math.min(0.1, (t - this.lastT) / 1000); this.lastT = t;
      if (this.world && this.wrap.clientWidth) this.renderFrame(dt);
      const moving = this.animating || this.world?.precip || performance.now() < this.busyUntil || this.building;
      if (moving) this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  resize() {
    if (!this.renderer || !this.world) return;
    const w = this.wrap.clientWidth, h = this.wrap.clientHeight - (this.canvas.offsetTop || 0);
    if (!w || !h) return;
    const pr = Math.min(this.world.Q.pr, window.devicePixelRatio || 1) * (this.perf.step >= 2 ? 0.75 : 1) * (this.perf.step >= 3 ? 0.8 : 1);
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(this.canvas.clientWidth || w, this.canvas.clientHeight || h, false);
    this.world.camera.aspect = (this.canvas.clientWidth || w) / (this.canvas.clientHeight || h);
    this.world.camera.updateProjectionMatrix();
  }

  /** Lower the detail if frames are slow (older iPads); remember what worked for next time. */
  trackPerformance(dt) {
    if (!this.animating || dt <= 0) return;
    const P = this.perf;
    P.avg = P.avg * 0.95 + dt * 0.05;
    if (P.avg > 1 / 24) { P.slowFor += dt; P.fastFor = 0; } else if (P.avg < 1 / 50) { P.fastFor += dt; P.slowFor = 0; } else { P.slowFor = 0; P.fastFor = 0; }
    if (P.slowFor > 3 && P.step < 3) {
      P.step++; P.slowFor = 0; this.applyStep();
      if (this.opts.detail === 'auto' && P.step >= 3) {
        const lower = LEVELS[Math.max(0, LEVELS.indexOf(this.world.level) - 1)];
        localStorage.setItem(AUTO_KEY, lower); // next time start one level lower
      }
    } else if (P.fastFor > 12 && P.step > 0) { P.step--; P.fastFor = 0; this.applyStep(); }
  }
  applyStep() {
    const W = this.world; if (!W) return;
    const s = this.perf.step;
    W.sun.castShadow = W.Q.shadows > 0 && s < 1;
    this.renderer.shadowMap.enabled = W.sun.castShadow;
    W.treeDist = W.Q.treeDist * (s >= 2 ? 0.6 : 1) * (s >= 3 ? 0.6 : 1);
    W.treeTimer = 0;
    this.resize();
  }

  renderFrame(dt) {
    const W = this.world, r = this.route;
    this.trackPerformance(dt);
    const lag = this.animating ? Math.min(0.6, (performance.now() - this.live.at) / 1000) : 0;
    const me = clamp(this.live.d + this.live.v * lag, 0, r.total);
    if (this.animating) this.crank += ((this.live.cadence || 0) / 60) * Math.PI * 2 * dt;

    // you
    const p = W.at(me), ahead = W.at(me + 2);
    W.rider.position.set(p.x, W.surfaceY(p.x, p.z, p.y, 0.12), p.z);
    W.rider.lookAt(ahead.x, W.surfaceY(ahead.x, ahead.z, ahead.y, 0.12), ahead.z);
    W.rider.userData.pedal(this.crank);

    // ghosts
    while (W.ghostRiders.length < this.ghosts.length) {
      const i = W.ghostRiders.length;
      const g = this.makeRider(new THREE.Color(this.ghosts[i].color || '#b388ff').getHex(), 0.78);
      W.scene.add(g); W.ghostRiders.push(g);
      const lab = document.createElement('div'); lab.className = 'r3dLabel'; this.wrap.appendChild(lab); this.labelEls.push(lab);
    }
    W.ghostRiders.forEach((g, i) => {
      const gh = this.ghosts[i];
      const lab = this.labelEls[i];
      if (!gh) { g.visible = false; lab.hidden = true; return; }
      const gd = clamp(gh.d + (gh.v || 0) * lag, 0, r.total);
      const gp = W.at(gd), h = W.headingAt(gd), lane = GHOST_LANES[i % 3];
      const x = gp.x - Math.sin(h) * lane, z = gp.z + Math.cos(h) * lane;
      g.visible = true;
      g.position.set(x, W.surfaceY(x, z, gp.y, 0.12), z);
      const ga = W.at(gd + 2); g.lookAt(ga.x - Math.sin(h) * lane, g.position.y + (ga.y - gp.y), ga.z + Math.cos(h) * lane);
      g.userData.pedal(this.crank * 0.97 + i);
      const scr = g.position.clone().add(new THREE.Vector3(0, 2.1, 0)).project(W.camera);
      const visible = scr.z < 1 && Math.abs(scr.x) < 1.1 && Math.abs(scr.y) < 1.1 && g.position.distanceTo(W.camera.position) < 400;
      lab.hidden = !visible;
      if (visible) {
        lab.textContent = gh.label || '';
        lab.style.borderColor = gh.color;
        lab.style.left = `${((scr.x + 1) / 2) * this.canvas.clientWidth}px`;
        lab.style.top = `${this.canvas.offsetTop + ((1 - scr.y) / 2) * this.canvas.clientHeight}px`;
      }
    });

    // camera: chase behind, easing round bends
    const cam = CAMS[this.opts.camera] || CAMS.standard;
    const look = W.at(me + 18);
    const target = Math.atan2(look.z - p.z, look.x - p.x);
    if (!this.camState) this.camState = { heading: target, pos: null, look: null };
    const C = this.camState;
    C.heading += angleDiff(C.heading, target) * (1 - Math.exp(-dt * 2.2));
    const fx = Math.cos(C.heading), fz = Math.sin(C.heading);
    const want = new THREE.Vector3(p.x - fx * cam.back, p.y + cam.up, p.z - fz * cam.back);
    want.y = Math.max(want.y, W.terrainY(want.x, want.z) + 1.2);
    const lk = new THREE.Vector3(p.x + fx * cam.look, p.y + 1.1 + (W.at(me + cam.look).y - p.y) * 0.6, p.z + fz * cam.look);
    if (!C.pos) { C.pos = want.clone(); C.look = lk.clone(); }
    const k = 1 - Math.exp(-dt * 4);
    C.pos.lerp(want, k); C.look.lerp(lk, k);
    W.camera.position.copy(C.pos); W.camera.lookAt(C.look);
    W.sky.position.copy(W.camera.position);
    if (W.sunDir) { W.sun.position.copy(W.rider.position).addScaledVector(W.sunDir, 250); W.sun.target.position.copy(W.rider.position); }

    // far tree blocks off; shadows only from trees close by
    if ((W.treeTimer = (W.treeTimer || 0) - dt) <= 0) {
      W.treeTimer = 0.5;
      for (const b of W.treeBlocks) {
        const dist = Math.hypot(b.x - p.x, b.z - p.z);
        b.im.visible = dist < (W.treeDist || W.Q.treeDist);
        b.im.castShadow = W.sun.castShadow && dist < 450;
      }
    }
    this.updatePrecip(dt, W.camera.position);
    this.renderer.render(W.scene, W.camera);

    // HUD
    const g = sampleAt(r, me).grade;
    const gNext = avgGradeBetween(r, me, me + U.aheadDistance());
    this.hudL.firstChild.textContent = `${(g * 100).toFixed(1)}%`;
    this.hudL.style.borderLeftColor = g > 0.08 ? '#e8336b' : g > 0.05 ? '#ff8a3d' : g > 0.02 ? '#ffc83d' : '#3ecf8e';
    const nextHp = W.hairpins.find((h) => h.d > me + 5 && h.d < me + 1500);
    this.hudL.lastChild.textContent = nextHp ? `Hairpin ${nextHp.num} in ${U.shortDist(nextHp.d - me)}` : `${U.aheadLabel()} ${(gNext * 100).toFixed(1)}%`;
    this.hudR.firstChild.textContent = `${U.speedValue(this.live.v).toFixed(1)} ${U.speedUnit()}`;
    this.hudR.lastChild.textContent = `${U.dist(r.total - me)} to go · ${U.elev(sampleAt(r, me).ele)}`;
  }
}
