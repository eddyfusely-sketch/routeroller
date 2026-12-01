// Elevation profile canvas, coloured by gradient, with rider position.
import { sampleAt, gradeColor } from './route.js';

export class ElevationProfile {
  constructor(canvas, tip) {
    this.canvas = canvas;
    this.tip = tip;
    this.ctx = canvas.getContext('2d');
    this.route = null;
    this.pos = 0;
    this.ghosts = []; // [{ d, color }] ghost riders to draw
    this.mode = 'full'; // 'full' | 'ahead'
    this.hoverX = null;
    new ResizeObserver(() => this.draw()).observe(canvas);
    canvas.addEventListener('mousemove', (e) => { this.hoverX = e.offsetX; this.draw(); });
    canvas.addEventListener('mouseleave', () => { this.hoverX = null; this.tip.hidden = true; this.draw(); });
  }

  setRoute(route) { this.route = route; this.pos = 0; this.ghosts = []; this.draw(); }
  setGhosts(list) { this.ghosts = list; }
  setPosition(d) { this.pos = d; this.draw(); }
  toggleMode() { this.mode = this.mode === 'full' ? 'ahead' : 'full'; this.draw(); return this.mode; }

  range() {
    const r = this.route;
    if (this.mode === 'full' || r.total < 2500) return [0, r.total];
    let a = Math.max(0, this.pos - 250);
    let b = a + 2250;
    if (b > r.total) { b = r.total; a = Math.max(0, b - 2250); }
    return [a, b];
  }

  draw() {
    const { canvas, ctx } = this;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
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
      return;
    }

    const r = this.route;
    const [d0, d1] = this.range();
    const padL = 44, padR = 10, padT = 10, padB = 20;
    const pw = w - padL - padR, ph = h - padT - padB;

    // elevation range for the visible window
    let lo = Infinity, hi = -Infinity;
    for (let x = 0; x <= pw; x += 2) {
      const e = sampleAt(r, d0 + (x / pw) * (d1 - d0)).ele;
      lo = Math.min(lo, e); hi = Math.max(hi, e);
    }
    const span = Math.max(20, hi - lo);
    lo -= span * 0.08; hi = lo + span * 1.2;
    const X = (d) => padL + ((d - d0) / (d1 - d0)) * pw;
    const Y = (e) => padT + ph - ((e - lo) / (hi - lo)) * ph;

    // grid + labels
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
      ctx.fillText(`${Math.round(e)} m`, padL - 6, y);
    }
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const kmSpan = (d1 - d0) / 1000;
    const tick = [0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 50].find((t) => kmSpan / t <= 8) || 100;
    for (let k = Math.ceil(d0 / 1000 / tick) * tick; k <= d1 / 1000 + 1e-9; k += tick) {
      ctx.fillText(`${+k.toFixed(2)} km`, X(k * 1000), h - padB + 5);
    }

    // coloured area, one column per pixel
    for (let x = 0; x < pw; x++) {
      const d = d0 + ((x + 0.5) / pw) * (d1 - d0);
      const s = sampleAt(r, d);
      ctx.fillStyle = gradeColor(s.grade);
      ctx.globalAlpha = d < this.pos ? 0.35 : 0.9;
      const y = Y(s.ele);
      ctx.fillRect(padL + x, y, 1.05, padT + ph - y);
    }
    ctx.globalAlpha = 1;

    // outline
    ctx.beginPath();
    for (let x = 0; x <= pw; x++) {
      const s = sampleAt(r, d0 + (x / pw) * (d1 - d0));
      x === 0 ? ctx.moveTo(padL + x, Y(s.ele)) : ctx.lineTo(padL + x, Y(s.ele));
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // ghost markers
    for (const g of this.ghosts) {
      if (g.d < d0 || g.d > d1) continue;
      const s = sampleAt(r, g.d);
      ctx.globalAlpha = 0.92;
      ctx.fillStyle = g.color;
      ctx.beginPath(); ctx.arc(X(g.d), Y(s.ele), 6, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = 'rgba(255,255,255,0.75)'; ctx.lineWidth = 1.5; ctx.stroke();
    }

    // rider marker
    if (this.pos >= d0 && this.pos <= d1) {
      const s = sampleAt(r, this.pos);
      const x = X(this.pos), y = Y(s.ele);
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + ph); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#ff7a1a';
      ctx.beginPath(); ctx.arc(x, y, 6, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
    }

    // hover readout
    if (this.hoverX != null && this.hoverX >= padL && this.hoverX <= w - padR) {
      const d = d0 + ((this.hoverX - padL) / pw) * (d1 - d0);
      const s = sampleAt(r, d);
      ctx.strokeStyle = 'rgba(255,255,255,0.4)';
      ctx.beginPath(); ctx.moveTo(this.hoverX, padT); ctx.lineTo(this.hoverX, padT + ph); ctx.stroke();
      this.tip.hidden = false;
      this.tip.textContent = `${(d / 1000).toFixed(2)} km · ${Math.round(s.ele)} m · ${(s.grade * 100).toFixed(1)}%`;
      const left = Math.min(w - this.tip.offsetWidth - 4, Math.max(4, this.hoverX - this.tip.offsetWidth / 2));
      this.tip.style.left = `${left}px`;
    }
  }
}
