// Finish-line celebrations: a purple one for a new PR, a golden one (crowned
// trophy, light rays, sparkles) for beating the KOM. Plays over the profile /
// road panel for ~5 s; a click skips it. Resolves when it's over.

let uid = 0;

function trophySVG(kind) {
  const id = `cup${++uid}`;
  const g1 = '#ffd76a', g2 = '#e8a817', g3 = '#b67d0c';
  const ribbon = kind === 'kom' ? g1 : '#8b6cf0';
  const crown = kind === 'kom'
    ? `<path d="M34 14 l6 8 l8 -10 l8 10 l6 -8 l-3 14 h-22z" fill="${g1}" stroke="${g3}" stroke-width="1.5" stroke-linejoin="round"/>
       <circle cx="34" cy="13" r="2.5" fill="#fff6d8"/><circle cx="48" cy="10" r="2.5" fill="#fff6d8"/><circle cx="62" cy="13" r="2.5" fill="#fff6d8"/>`
    : `<path d="M40 30 l-6 -9 h8 l4 6z M56 30 l6 -9 h-8 l-4 6z" fill="${ribbon}"/>`;
  return `<svg class="celTrophy" viewBox="0 0 96 96" aria-hidden="true">
    <defs><clipPath id="${id}"><path d="M28 30 h40 v14 a20 20 0 0 1 -40 0z"/></clipPath></defs>
    ${crown}
    <path d="M28 33 h-8 a8 8 0 0 0 8 14" fill="none" stroke="${g2}" stroke-width="5" stroke-linecap="round"/>
    <path d="M68 33 h8 a8 8 0 0 1 -8 14" fill="none" stroke="${g2}" stroke-width="5" stroke-linecap="round"/>
    <path d="M28 30 h40 v14 a20 20 0 0 1 -40 0z" fill="${g2}"/>
    <path d="M33 30 h14 v14 a15 15 0 0 1 -9 13 a20 20 0 0 1 -5 -13z" fill="${g1}"/>
    <g clip-path="url(#${id})"><rect class="celShine" x="20" y="24" width="10" height="44" fill="rgba(255,255,255,.55)" transform="skewX(-20)"/></g>
    <rect x="44" y="63" width="8" height="10" fill="${g3}"/>
    <rect x="34" y="72" width="28" height="7" rx="2" fill="${g2}"/>
    <rect x="30" y="79" width="36" height="8" rx="2" fill="#3a3f47"/>
    <rect x="36" y="81.5" width="24" height="3" rx="1.5" fill="${ribbon}"/>
  </svg>`;
}

const esc = (s) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * @param host  element to cover (position: relative)
 * @param data  { kind: 'pr'|'kom', title, pills: [{ text, kind }], sub }
 */
export function celebrate(host, data, { duration = 5200 } = {}) {
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const kom = data.kind === 'kom';
  const el = document.createElement('div');
  el.className = `celebration ${kom ? 'kom' : 'pr'}`;
  el.innerHTML = `
    ${kom ? '<div class="celRays"></div>' : ''}
    <canvas class="celFx"></canvas>
    <div class="celCard" role="status" aria-live="assertive">
      ${trophySVG(data.kind)}
      <div class="celTitle">${esc(data.title)}</div>
      ${(data.pills || []).map((p) => `<div class="celPill ${p.kind}">${esc(p.text)}</div>`).join('')}
      ${data.sub ? `<div class="celSub">${esc(data.sub)}</div>` : ''}
      <div class="celSkip">Tap to continue</div>
    </div>`;
  host.appendChild(el);

  const cv = el.querySelector('canvas'), ctx = cv.getContext('2d');
  const rect = () => el.getBoundingClientRect();
  const fit = () => {
    const r = rect(), d = window.devicePixelRatio || 1;
    cv.width = Math.round(r.width * d); cv.height = Math.round(r.height * d);
    ctx.setTransform(d, 0, 0, d, 0, 0);
  };
  fit();

  let parts = [];
  const scale = reduced ? 0.25 : 1;
  const confetti = (colors, n) => {
    const r = rect();
    for (let i = 0; i < n * scale; i++) {
      parts.push({ t: 'c', x: Math.random() * r.width, y: -20 - Math.random() * r.height * 0.6, vx: (Math.random() - 0.5) * 60, vy: 60 + Math.random() * 90,
        rot: Math.random() * 6, vr: (Math.random() - 0.5) * 8, w: 6 + Math.random() * 6, h: 3 + Math.random() * 4, c: colors[i % colors.length], life: 4 + Math.random() * 1.5 });
    }
  };
  const burst = (n) => {
    const r = rect(), cx = r.width / 2, cy = r.height / 2 - 30;
    for (let i = 0; i < n * scale; i++) {
      const a = Math.random() * Math.PI * 2, s = 120 + Math.random() * 260;
      parts.push({ t: 's', x: cx, y: cy, vx: Math.cos(a) * s, vy: Math.sin(a) * s, r: 1.5 + Math.random() * 2.5, c: Math.random() < 0.7 ? '#ffd76a' : '#fff6d8', life: 1.2 + Math.random() * 1.2 });
    }
  };
  if (kom) { confetti(['#ffd76a', '#e8a817', '#fff6d8', '#ffffff'], 110); burst(90); setTimeout(() => burst(70), 650); }
  else confetti(['#8b6cf0', '#b388ff', '#cecbf6', '#ffffff', '#ff7a1a'], 140);

  let last = performance.now(), raf = null, alive = true;
  const tick = (now) => {
    if (!alive) return;
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    const r = rect();
    ctx.clearRect(0, 0, r.width, r.height);
    parts = parts.filter((p) => (p.life -= dt) > 0);
    for (const p of parts) {
      if (p.t === 'c') {
        p.vy += 30 * dt; p.x += (p.vx + Math.sin(now / 300 + p.rot) * 25) * dt; p.y += p.vy * dt; p.rot += p.vr * dt;
        const flip = Math.abs(Math.cos(p.rot * 2));
        ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot); ctx.globalAlpha = Math.min(1, p.life); ctx.fillStyle = p.c;
        ctx.fillRect(-p.w / 2, (-p.h / 2) * flip, p.w, p.h * flip + 0.5); ctx.restore();
      } else {
        p.vx *= 0.96; p.vy = p.vy * 0.96 + 40 * dt; p.x += p.vx * dt; p.y += p.vy * dt;
        ctx.globalAlpha = Math.min(1, p.life * 1.5) * (0.6 + 0.4 * Math.sin(now / 60 + p.x)); ctx.fillStyle = p.c;
        ctx.beginPath(); ctx.moveTo(p.x, p.y - p.r * 2); ctx.lineTo(p.x + p.r * 0.6, p.y); ctx.lineTo(p.x, p.y + p.r * 2); ctx.lineTo(p.x - p.r * 0.6, p.y); ctx.closePath(); ctx.fill();
        ctx.beginPath(); ctx.moveTo(p.x - p.r * 2, p.y); ctx.lineTo(p.x, p.y + p.r * 0.6); ctx.lineTo(p.x + p.r * 2, p.y); ctx.lineTo(p.x, p.y - p.r * 0.6); ctx.closePath(); ctx.fill();
        ctx.globalAlpha = 1;
      }
    }
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  requestAnimationFrame(() => el.classList.add('in'));

  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      el.classList.add('out');
      setTimeout(() => { alive = false; cancelAnimationFrame(raf); el.remove(); resolve(); }, 450);
    };
    const timer = setTimeout(finish, duration);
    el.addEventListener('click', () => { clearTimeout(timer); finish(); });
  });
}
