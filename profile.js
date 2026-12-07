// Animated elevation profile: gradient-coloured terrain, a pedalling cyclist
// that tilts with the slope, ghost riders with gap labels, climb markers,
// pulsing steep sections and a smooth follow camera. Runs at display refresh
// rate while riding, and redraws on demand otherwise.
import { sampleAt, gradeColor } from './route.js';
import { dist, shortDist, elev, unitLength, distUnit } from './units.js';

const RIDER_COLOR = '#ff7a1a';

export class ElevationProfile {
  constructor(canvas, tip) {
    this.canvas = canvas;
    this.tip = tip;
    this.ctx = canvas.getContext('2d');
    this.route = null;
    this.mode = 'full'; // 'full' | 'ahead' (follow camera)
    this.marker = 'bike'; // 'bike' | 'dot'
    this.hoverX = null;
    this.live = { d: 0, v: 0, cadence: 0, at: performance.now() };
    this.ghosts = []; // [{ d, v, color, label }]
    this.crank = 0;
    this.cam = null; // eased camera { a, b, lo, hi }
    this.animating = false;
    this.raf = null;
    this.lastFrame = performance.now();
    new ResizeObserver(() => this.requestDraw()).observe(canvas);
    canvas.addEventListener('mousemove', (e) => { this.hoverX = e.offsetX; this.requestDraw(); });
    canvas.addEventListener('mouseleave', () => { this.hoverX = null; this.tip.hidden = true; this.requestDraw(); });
  }

  setRoute(route) {
    this.route = route;
    this.live = { d: 0, v: 0, cadence: 0, at: performance.now() };
    this.ghosts = [];
    this.cam = null;
    this.requestDraw();
  }

  /** Rider state from the ride loop (a few times per second); frames in between are extrapolated. */
  setPosition(d, v = 0, cadence = 0) {
    this.live = { d, v, cadence, at: performance.now() };
    this.requestDraw();
  }

  setGhosts(list) { this.ghosts = list; this.requestDraw(); }

  setAnimating(on) {
    this.animating = on;
    this.lastFrame = performance.now();
    this.requestDraw();
  }

  toggleMode() { this.mode = this.mode === 'full' ? 'ahead' : 'full'; this.requestDraw(); return this.mode; }

  // kept for callers that want an immediate repaint
  draw() { this.requestDraw(); }

  requestDraw() {
    if (this.raf) return;
    this.raf = requestAnimationFrame((t) => { this.raf = null; this.frame(t); });
  }

  /** Where everyone is right now, extrapolated since the last update. */
  positions(now) {
    const r = this.route;
    const lag = this.animating ? Math.min(0.6, (now - this.live.at) / 1000) : 0;
    const clamp = (d) => Math.max(0, Math.min(r.total, d));
    return {
      rider: clamp(this.live.d + this.live.v * lag),
      ghosts: this.ghosts.map((g) => ({ ...g, d: clamp(g.d + (g.v || 0) * lag) })),
    };
  }

  targetRange(pos) {
    const r = this.route;
    if (this.mode === 'full' || r.total < 2500) return [0, r.total];
    let a = Math.max(0, pos - 250);
    let b = a + 2250;
    if (b > r.total) { b = r.total; a = Math.max(0, b - 2250); }
    return [a, b];
  }

  frame(now) {
    const dt = Math.min(0.1, (now - this.lastFrame) / 1000);
    this.lastFrame = now;
    const moving = this.render(now, dt);
    if (this.animating || moving) this.requestDraw();
  }

  /** Draws one frame. Returns true while the camera is still easing. */
  render(now, dt) {
    const { canvas, ctx } = this;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return false;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const css = getComputedStyle(document.documentElement);
    const muted = css.getPropertyValue('--muted').trim() || '#889';
    const grid = css.getPropertyValue('--line').trim() || '#333';

    if (!this.route) {
      ctx.fillStyle = muted;
      ctx.font = '13px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Elevation profile appears here once you pick a route', w / 2, h / 2);
      return false;
    }

    const r = this.route;
    const pos = this.positions(now);
    this.crank += ((this.live.cadence || 0) / 60) * Math.PI * 2 * dt;

    // ----- camera (eased so zooming and following glide) -----
    const [ta, tb] = this.targetRange(pos.rider);
    let tlo = Infinity, thi = -Infinity;
    for (let k = 0; k <= 80; k++) {
      const e = sampleAt(r, ta + ((tb - ta) * k) / 80).ele;
      tlo = Math.min(tlo, e); thi = Math.max(thi, e);
    }
    const tspan = Math.max(20, thi - tlo);
    tlo -= tspan * 0.08;
    const thiPadded = tlo + tspan * 1.45; // headroom for riders and labels
    if (!this.cam) this.cam = { a: ta, b: tb, lo: tlo, hi: thiPadded };
    const ease = Math.min(1, dt * 5);
    const c = this.cam;
    c.a += (ta - c.a) * ease; c.b += (tb - c.b) * ease;
    c.lo += (tlo - c.lo) * ease; c.hi += (thiPadded - c.hi) * ease;
    const camMoving = Math.abs(ta - c.a) + Math.abs(tb - c.b) > 1 || Math.abs(tlo - c.lo) + Math.abs(thiPadded - c.hi) > 0.2;
    const d0 = c.a, d1 = c.b, lo = c.lo, hi = c.hi;

    ctx.font = '11px system-ui, sans-serif';
    const padL = Math.max(44, Math.ceil(Math.max(ctx.measureText(elev(lo)).width, ctx.measureText(elev(hi)).width)) + 12);
    const padR = 10, padT = 10, padB = 20;
    const pw = w - padL - padR, ph = h - padT - padB;
    const X = (d) => padL + ((d - d0) / (d1 - d0)) * pw;
    const Y = (e) => padT + ph - ((e - lo) / (hi - lo)) * ph;

    // ----- grid + labels -----
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillStyle = muted;
    ctx.strokeStyle = grid;
    ctx.lineWidth = 1;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 3; i++) {
      const e = lo + ((hi - lo) * i) / 3;
      const y = Y(e);
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillText(elev(e), padL - 6, y);
    }
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const U = unitLength();
    const span = (d1 - d0) / U;
    const tick = [0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 50].find((t) => span / t <= 8) || 100;
    for (let k = Math.ceil(d0 / U / tick) * tick; k <= d1 / U + 1e-9; k += tick) {
      ctx.fillText(`${+k.toFixed(2)} ${distUnit()}`, X(k * U), h - padB + 5);
    }

    // ----- terrain, one column per pixel; steep parts (≥ 10%) pulse while riding -----
    const pulse = this.animating ? 0.7 + 0.3 * Math.sin(now / 160) : 1;
    for (let x = 0; x < pw; x++) {
      const d = d0 + ((x + 0.5) / pw) * (d1 - d0);
      const s = sampleAt(r, d);
      ctx.fillStyle = gradeColor(s.grade);
      let a = d < pos.rider ? 0.35 : 0.9;
      if (s.grade >= 0.1 && d >= pos.rider) a *= pulse;
      ctx.globalAlpha = a;
      const y = Y(s.ele);
      ctx.fillRect(padL + x, y, 1.05, padT + ph - y);
    }
    ctx.globalAlpha = 1;

    ctx.beginPath();
    for (let x = 0; x <= pw; x++) {
      const e = sampleAt(r, d0 + (x / pw) * (d1 - d0)).ele;
      x === 0 ? ctx.moveTo(padL, Y(e)) : ctx.lineTo(padL + x, Y(e));
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // ----- climb brackets (the next one highlighted) -----
    const climbs = r.climbs || [];
    const next = climbs.find((cl) => cl.end > pos.rider);
    ctx.font = '600 11px system-ui, sans-serif';
    for (const cl of climbs) {
      const xa = X(cl.start), xb = X(cl.end);
      if (xb < padL || xa > w - padR) continue;
      const top = Math.min(Y(sampleAt(r, cl.end).ele), Y(sampleAt(r, cl.start).ele)) - 34;
      const y = Math.max(padT + 12, top);
      const isNext = cl === next;
      ctx.strokeStyle = isNext ? 'rgba(255,255,255,0.9)' : 'rgba(255,255,255,0.3)';
      ctx.fillStyle = ctx.strokeStyle;
      ctx.lineWidth = isNext ? 1.5 : 1;
      const ca = Math.max(padL, xa), cb = Math.min(w - padR, xb);
      ctx.beginPath();
      ctx.moveTo(ca, y + 5); ctx.lineTo(ca, y); ctx.lineTo(cb, y); ctx.lineTo(cb, y + 5);
      ctx.stroke();
      if (cb - ca > 90) {
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText(`⛰ ${shortDist(cl.length)} · ${(cl.avg * 100).toFixed(1)}%`, (ca + cb) / 2, y - 3);
      }
    }

    // ----- finish flag -----
    const fx = X(r.total);
    if (fx <= w - padR + 2 && fx >= padL) {
      const fy = Y(sampleAt(r, r.total).ele);
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(fx - 1, fy); ctx.lineTo(fx - 1, fy - 30); ctx.stroke();
      for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 4; col++) {
          ctx.fillStyle = (row + col) % 2 ? '#fff' : '#111';
          ctx.fillRect(fx - 17 + col * 4, fy - 30 + row * 4, 4, 4);
        }
      }
    }

    // ----- riders: ghosts first, you on top -----
    const scale = Math.max(0.9, Math.min(1.7, ph / 150)) * (this.mode === 'ahead' ? 1.15 : 1);
    const slopeAngle = (d) => {
      const a = Math.max(0, d - 15), b = Math.min(r.total, d + 15);
      const dy = Y(sampleAt(r, b).ele) - Y(sampleAt(r, a).ele);
      const dx = X(b) - X(a);
      return Math.atan2(-dy, Math.max(0.5, dx));
    };
    const labels = [];
    pos.ghosts.forEach((g, i) => {
      const x = X(g.d);
      if (x < padL - 30 || x > w + 30) return;
      const y = Y(sampleAt(r, g.d).ele);
      if (this.marker === 'dot') {
        this.drawDot(x, y, g.color, 0.92, 6);
        if (g.label) labels.push({ x, y: y - 20, text: g.label, color: g.color });
      } else {
        this.drawBike(x, y, slopeAngle(g.d), g.color, 0.62, this.crank * 0.97 + 1.3 + i, scale);
        if (g.label) labels.push({ x, y: y - 44 * scale, text: g.label, color: g.color });
      }
    });
    let riderTop = null;
    if (pos.rider >= d0 - 30 && pos.rider <= d1 + 30) {
      const x = X(pos.rider), y = Y(sampleAt(r, pos.rider).ele);
      ctx.strokeStyle = 'rgba(255,255,255,0.35)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + ph); ctx.stroke();
      ctx.setLineDash([]);
      if (this.marker === 'dot') {
        this.drawDot(x, y, RIDER_COLOR, 1, 7);
        riderTop = { x, y: y - 12 };
      } else {
        this.drawBike(x, y, slopeAngle(pos.rider), RIDER_COLOR, 1, this.crank, scale);
        riderTop = { x, y: y - 40 * scale };
      }
    }
    // Labels last, so riders never cover them; nudge up when they'd collide
    // with each other or sit on top of your own cyclist.
    ctx.font = '600 11px system-ui, sans-serif';
    const placed = [];
    labels.sort((a, b) => a.x - b.x).forEach((l) => {
      const half = (ctx.measureText(l.text).width + 12) / 2;
      let y = l.y;
      if (riderTop && Math.abs(l.x - riderTop.x) < half + 14) y = Math.min(y, riderTop.y - 14);
      for (const p of placed) if (Math.abs(p.x - l.x) < p.half + half + 4 && Math.abs(p.y - y) < 20) y = p.y - 21;
      y = Math.max(padT + 9, y);
      this.drawLabel(l.x, y, l.text, l.color);
      placed.push({ x: l.x, y, half });
    });

    // ----- hover readout -----
    if (this.hoverX != null && this.hoverX >= padL && this.hoverX <= w - padR) {
      const d = d0 + ((this.hoverX - padL) / pw) * (d1 - d0);
      const s = sampleAt(r, d);
      ctx.strokeStyle = 'rgba(255,255,255,0.4)';
      ctx.beginPath(); ctx.moveTo(this.hoverX, padT); ctx.lineTo(this.hoverX, padT + ph); ctx.stroke();
      this.tip.hidden = false;
      this.tip.textContent = `${dist(d)} · ${elev(s.ele)} · ${(s.grade * 100).toFixed(1)}%`;
      const left = Math.min(w - this.tip.offsetWidth - 4, Math.max(4, this.hoverX - this.tip.offsetWidth / 2));
      this.tip.style.left = `${left}px`;
    }
    return camMoving;
  }

  /** A small cyclist: wheels sit on the road, body tilts with the slope, legs follow the crank. */
  drawBike(x, y, angle, color, alpha, crank, s) {
    const { ctx } = this;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(-angle);
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const wr = 7 * s;
    const rear = [-11 * s, -wr], front = [11 * s, -wr], bb = [-1 * s, -wr];
    const seat = [-5 * s, -wr - 12 * s], head = [8 * s, -wr - 11 * s];
    ctx.lineWidth = 1.6 * s;
    for (const c of [rear, front]) { ctx.beginPath(); ctx.arc(c[0], c[1], wr, 0, Math.PI * 2); ctx.stroke(); }
    ctx.beginPath();
    ctx.moveTo(rear[0], rear[1]); ctx.lineTo(bb[0], bb[1]); ctx.lineTo(seat[0], seat[1]); ctx.lineTo(rear[0], rear[1]);
    ctx.moveTo(bb[0], bb[1]); ctx.lineTo(head[0], head[1]); ctx.lineTo(front[0], front[1]);
    ctx.moveTo(seat[0], seat[1]); ctx.lineTo(head[0], head[1]);
    ctx.stroke();
    const hip = [seat[0] + 0.5 * s, seat[1] - 2 * s], shoulder = [5 * s, -wr - 22 * s], hand = [head[0] + 1 * s, head[1] - 1 * s];
    [crank, crank + Math.PI].forEach((a, i) => {
      const pedal = [bb[0] + Math.cos(a) * 4 * s, bb[1] + Math.sin(a) * 4 * s];
      const dx = pedal[0] - hip[0], dy = pedal[1] - hip[1], dist = Math.hypot(dx, dy), L = 9 * s;
      const k = Math.sqrt(Math.max(0, L * L - (dist / 2) ** 2));
      const mx = hip[0] + dx / 2, my = hip[1] + dy / 2, nx = -dy / dist, ny = dx / dist;
      const knee = [mx - nx * k, my - ny * k];
      ctx.globalAlpha = alpha * (i === 0 ? 1 : 0.55);
      ctx.lineWidth = 2.2 * s;
      ctx.beginPath(); ctx.moveTo(hip[0], hip[1]); ctx.lineTo(knee[0], knee[1]); ctx.lineTo(pedal[0], pedal[1]); ctx.stroke();
    });
    ctx.globalAlpha = alpha;
    ctx.lineWidth = 2.6 * s;
    ctx.beginPath(); ctx.moveTo(hip[0], hip[1]); ctx.lineTo(shoulder[0], shoulder[1]); ctx.stroke();
    ctx.lineWidth = 1.8 * s;
    ctx.beginPath(); ctx.moveTo(shoulder[0], shoulder[1]); ctx.lineTo(hand[0], hand[1]); ctx.stroke();
    ctx.beginPath(); ctx.arc(shoulder[0] + 3 * s, shoulder[1] - 4 * s, 3.2 * s, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }

  /** The classic marker: a filled dot with a white ring, sitting on the profile line. */
  drawDot(x, y, color, alpha, radius) {
    const { ctx } = this;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.arc(x, y, radius, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
    ctx.restore();
  }

  drawLabel(x, y, text, color) {
    const { ctx } = this;
    ctx.font = '600 11px system-ui, sans-serif';
    const w = ctx.measureText(text).width + 12;
    ctx.globalAlpha = 0.95;
    ctx.fillStyle = color;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x - w / 2, y - 9, w, 18, 4); else ctx.rect(x - w / 2, y - 9, w, 18);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#1a1206';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x, y);
  }
}
