import { strava } from './strava.js';
import { parseGPX, fromStreams, sampleAt, avgGradeBetween, gradeColor } from './route.js';
import { SmartTrainer, HeartRateMonitor, SimulatedTrainer, bluetoothAvailable } from './trainer.js';
import { RiderPhysics } from './physics.js';
import { Recorder } from './recorder.js';
import { ElevationProfile } from './profile.js';
import { makeGhost, ghostDistAt, ghostTimeAt, loadSegmentPRGhost } from './ghost.js';

// ---------- helpers ----------
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]));
const km = (m) => `${(m / 1000).toFixed(m < 10000 ? 2 : 1)} km`;
const pct = (g) => `${(g * 100).toFixed(1)}%`;
const clock = (s) => {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`;
};
const readJSON = (k) => { try { return JSON.parse(localStorage.getItem(k)) || {}; } catch { return {}; } };
const writeJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } };

let toastTimer;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `show${isError ? ' err' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = ''; }, isError ? 6000 : 3000);
}

// ---------- state ----------
const SETTINGS_KEY = 'rr.settings';
const settings = Object.assign({ riderKg: 75, bikeKg: 9, difficulty: 50, descents: true, tab: 'segments', ghost: true }, readJSON(SETTINGS_KEY));
const signedClock = (s) => `${s < 0 ? '−' : '+'}${clock(Math.abs(s))}`;
const fmtDate = (d) => { const x = new Date(d); return Number.isNaN(x.getTime()) ? '' : x.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }); };
const saveSettings = () => writeJSON(SETTINGS_KEY, settings);

const state = {
  route: null,
  selectedKey: null,
  trainer: new SmartTrainer(),
  hr: new HeartRateMonitor(),
  sim: new SimulatedTrainer(),
  ride: null,
  wakeLock: null,
  ghost: null,         // ghost rider data for the current route
  ghostStatus: 'none', // 'none' | 'loading' | 'ready' | 'missing'
};

const ghostActive = () => !!(state.ghost && settings.ghost);

const source = () => (state.sim.connected ? state.sim : state.trainer.connected ? state.trainer : null);

// ---------- map ----------
const map = L.map('map', { zoomControl: true, attributionControl: true }).setView([47.5, 9], 5);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 18,
  attribution: '&copy; OpenStreetMap contributors',
}).addTo(map);
let routeLayer = null;
const riderMarker = L.circleMarker([0, 0], { radius: 8, color: '#fff', weight: 2, fillColor: '#ff7a1a', fillOpacity: 1 });
const ghostMarker = L.circleMarker([0, 0], { radius: 7, color: '#fff', weight: 1.5, fillColor: '#b388ff', fillOpacity: 0.9 }).bindTooltip('Ghost');

function placeGhost(d) {
  if (!state.route || !ghostActive()) {
    ghostMarker.remove();
    profile.setGhost(null);
    return;
  }
  const s = sampleAt(state.route, d);
  ghostMarker.setLatLng([s.lat, s.lon]);
  if (routeLayer && !routeLayer.hasLayer(ghostMarker)) ghostMarker.addTo(routeLayer);
  riderMarker.bringToFront();
  profile.setGhost(d);
}

function drawRouteOnMap(route) {
  if (routeLayer) routeLayer.remove();
  routeLayer = L.layerGroup().addTo(map);
  const all = route.lat.map((la, i) => [la, route.lon[i]]);
  L.polyline(all, { color: '#000', weight: 7, opacity: 0.5 }).addTo(routeLayer);
  // colour runs of similar gradient
  let start = 0;
  for (let i = 1; i <= all.length; i++) {
    const c = gradeColor(route.grade[start]);
    if (i === all.length || gradeColor(route.grade[i]) !== c) {
      L.polyline(all.slice(start, i + 1), { color: c, weight: 4, opacity: 1 }).addTo(routeLayer);
      start = i;
    }
  }
  L.circleMarker(all[0], { radius: 5, color: '#fff', weight: 2, fillColor: '#3ecf8e', fillOpacity: 1 }).bindTooltip('Start').addTo(routeLayer);
  L.circleMarker(all[all.length - 1], { radius: 5, color: '#fff', weight: 2, fillColor: '#e8336b', fillOpacity: 1 }).bindTooltip('Finish').addTo(routeLayer);
  riderMarker.setLatLng(all[0]).addTo(routeLayer);
  map.invalidateSize();
  map.fitBounds(L.latLngBounds(all), { padding: [20, 20] });
}

// ---------- profile ----------
const profile = new ElevationProfile($('#profile'), $('#profileTip'));
$('#profileMode').addEventListener('click', () => {
  $('#profileMode').textContent = profile.toggleMode() === 'full' ? 'Full route' : 'Next 2 km';
});

// ---------- Strava card ----------
function renderStrava() {
  const body = $('#stravaBody');
  if (!strava.hasCredentials()) {
    body.innerHTML = `
      <p class="hint" style="margin-top:0">One-time setup: create a free Strava API app at
      <a href="https://www.strava.com/settings/api" target="_blank" rel="noopener">strava.com/settings/api</a>.
      Set <b>Authorization Callback Domain</b> to <code>${esc(location.hostname)}</code>, then paste its keys here.</p>
      <form id="credForm">
        <label>Client ID<input id="cid" inputmode="numeric" required></label>
        <label>Client Secret<input id="csec" type="password" required></label>
        <div class="row"><small>Stored only in this browser.</small><button class="primary" type="submit">Save</button></div>
      </form>
      <p class="hint">No Strava? Use the <b>GPX file</b> tab instead.</p>`;
    $('#credForm').addEventListener('submit', (e) => {
      e.preventDefault();
      strava.setCredentials($('#cid').value, $('#csec').value);
      renderStrava();
    });
  } else if (!strava.isConnected()) {
    body.innerHTML = `
      <button class="strava" id="btnConnect">Connect with Strava</button>
      <div class="row"><small>Client ID ${esc(strava.state.clientId)}</small><button class="linkish" id="btnForget">Change API keys</button></div>`;
    $('#btnConnect').addEventListener('click', () => strava.authorize());
    $('#btnForget').addEventListener('click', () => { strava.forgetCredentials(); renderStrava(); });
  } else {
    const a = strava.athlete();
    body.innerHTML = `
      <div class="row" style="margin-top:0"><div><b>Connected${a ? ` as ${esc(a.firstname)} ${esc(a.lastname)}` : ''}</b>
      <small style="display:block">${strava.canUpload() ? 'Can read routes and upload rides' : 'Read-only — reconnect and allow uploads to save rides'}</small></div>
      <button class="ghost" id="btnDisconnect">Disconnect</button></div>`;
    $('#btnDisconnect').addEventListener('click', async () => { await strava.disconnect(); renderStrava(); renderPicker(); });
  }
}

// ---------- picker ----------
const listCache = {};

function setTab(tab) {
  settings.tab = tab;
  saveSettings();
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  renderPicker();
}
document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));

function itemHTML(key, title, sub) {
  return `<button class="item${state.selectedKey === key ? ' selected' : ''}" data-key="${esc(key)}"><b>${esc(title)}</b><small>${sub}</small></button>`;
}

async function renderPicker() {
  const list = $('#pickList');
  const tab = settings.tab;

  if (tab === 'gpx') {
    list.innerHTML = `
      <label class="drop" id="drop">
        <input type="file" id="gpxFile" accept=".gpx,application/gpx+xml" hidden>
        Drop a <b>.gpx</b> file here or click to choose.<br>
        <small>On Strava: open a route or activity → ⋯ → Export GPX.</small>
      </label>`;
    const drop = $('#drop');
    const handle = async (file) => {
      if (!file) return;
      try {
        const route = parseGPX(await file.text(), file.name.replace(/\.gpx$/i, ''));
        state.selectedKey = null;
        loadRoute(route);
      } catch (e) { toast(e.message, true); }
    };
    $('#gpxFile').addEventListener('change', (e) => handle(e.target.files[0]));
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); handle(e.dataTransfer.files[0]); });
    return;
  }

  if (!strava.isConnected()) {
    list.innerHTML = '<div class="empty">Connect Strava above to see your segments, routes and activities — or use the GPX file tab.</div>';
    return;
  }

  if (!listCache[tab]) {
    list.innerHTML = '<div class="empty">Loading…</div>';
    try {
      if (tab === 'segments') listCache[tab] = await strava.starredSegments();
      if (tab === 'routes') listCache[tab] = await strava.routes();
      if (tab === 'activities') listCache[tab] = (await strava.activities()).filter((a) => a.map?.summary_polyline && a.distance > 0);
    } catch (e) {
      list.innerHTML = `<div class="note err">${esc(e.message)}</div>`;
      return;
    }
  }
  if (settings.tab !== tab) return; // user switched tabs while loading

  const items = listCache[tab];
  if (!items.length) {
    const why = { segments: 'No starred segments yet — star some on Strava, or paste a segment link above.', routes: 'No saved routes on your Strava account.', activities: 'No recent activities with a GPS track.' };
    list.innerHTML = `<div class="empty">${why[tab]}</div>`;
    return;
  }

  if (tab === 'segments') {
    list.innerHTML = items.map((s) => itemHTML(`segment:${s.id}`, s.name,
      `${km(s.distance)} · ${pct((s.average_grade || 0) / 100)} avg · ${Math.round(Math.max(0, (s.elevation_high || 0) - (s.elevation_low || 0)))} m${s.city ? ` · ${esc(s.city)}` : ''}`)).join('');
  } else if (tab === 'routes') {
    list.innerHTML = items.map((r) => itemHTML(`route:${r.id_str || r.id}`, r.name,
      `${km(r.distance)} · ${Math.round(r.elevation_gain || 0)} m ↑${r.type === 2 ? ' · run route' : ''}`)).join('');
  } else {
    list.innerHTML = items.map((a) => itemHTML(`activity:${a.id}`, a.name,
      `${new Date(a.start_date).toLocaleDateString()} · ${km(a.distance)} · ${Math.round(a.total_elevation_gain || 0)} m ↑ · ${esc(a.sport_type || a.type)}`)).join('');
  }
  list.querySelectorAll('.item').forEach((b) => b.addEventListener('click', () => loadFromStrava(b.dataset.key)));
}

async function loadFromStrava(key) {
  if (!confirmLeaveRide()) return;
  const [kind, id] = key.split(':');
  const list = $('#pickList');
  list.querySelectorAll('.item').forEach((b) => b.classList.toggle('selected', b.dataset.key === key));
  toast('Loading from Strava…');
  try {
    let info, streams;
    if (kind === 'segment') [info, streams] = await Promise.all([strava.segment(id), strava.segmentStreams(id)]);
    else if (kind === 'route') [info, streams] = await Promise.all([strava.route(id), strava.routeStreams(id)]);
    else [info, streams] = await Promise.all([strava.activity(id), strava.activityStreams(id)]);
    state.selectedKey = key;
    const route = fromStreams(info.name, streams, { kind, id });
    if (kind === 'activity' && streams.time) {
      route.timeTrack = { time: streams.time, distance: streams.distance, date: info.start_date_local || info.start_date, label: 'Your original ride' };
    }
    loadRoute(route, true);
    if (kind === 'segment') loadGhostFor(route, () => loadSegmentPRGhost(info, route.total));
  } catch (e) {
    toast(e.message, true);
  }
}

$('#linkForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = $('#linkInput').value.trim();
  const m = v.match(/(segments|routes|activities)\/(\d+)/);
  if (!m) { toast('Paste a link like strava.com/segments/123456', true); return; }
  if (!strava.isConnected()) { toast('Connect Strava first.', true); return; }
  const kind = { segments: 'segment', routes: 'route', activities: 'activity' }[m[1]];
  loadFromStrava(`${kind}:${m[2]}`);
});

// ---------- route ----------
function confirmLeaveRide() {
  const r = state.ride;
  if (r && (r.status === 'riding' || r.status === 'paused')) {
    return confirm('A ride is in progress. Abandon it and load a new route?');
  }
  return true;
}

function loadRoute(route, alreadyConfirmed = false) {
  if (!alreadyConfirmed && !confirmLeaveRide()) return;
  stopTicker();
  state.route = route;
  state.ride = null;
  $('#routeName').textContent = route.name;
  const kindLabel = { segment: 'Strava segment', route: 'Strava route', activity: 'Strava activity', undefined: 'GPX' }[route.meta?.kind];
  $('#routeMeta').textContent = `${kindLabel} · ${km(route.total)} · ${Math.round(route.gain)} m climbing · avg ${pct(route.avgGrade)} · max ${pct(route.maxGrade)}${route.hasElevation ? '' : ' · ⚠ no elevation data (flat ride)'}`;
  drawRouteOnMap(route);
  profile.setRoute(route);

  // Ghost from a recorded ride (Strava activity or timestamped GPX)
  state.ghost = null;
  state.ghostStatus = 'none';
  const tt = route.timeTrack;
  if (tt) {
    state.ghost = makeGhost(tt.time, tt.distance, 0, tt.time.length - 1, route.total, { label: tt.label || 'Your recorded ride', date: tt.date });
    if (state.ghost) state.ghostStatus = 'ready';
  }
  renderGhostInfo();

  resetRide();
  toast(`Loaded “${route.name}”`);
  renderPicker();
}

// ---------- ghost ----------
async function loadGhostFor(route, loader) {
  state.ghostStatus = 'loading';
  renderGhostInfo();
  let ghost = null;
  try { ghost = await loader(); } catch { /* treated as missing */ }
  if (state.route !== route) return; // user picked something else meanwhile
  state.ghost = ghost;
  state.ghostStatus = ghost ? 'ready' : 'missing';
  renderGhostInfo();
  placeGhost(state.ride ? ghostDistAt(ghost || { total: 0, routeTotal: 0 }, state.ride.elapsed) : 0);
  if (state.ride) renderDash(readInputs(), sampleAt(route, state.ride.dist));
}

function renderGhostInfo() {
  const s = state.ghostStatus;
  const text = $('#ghostText');
  $('#ghostInfo').hidden = s === 'none';
  $('#ghostOn').closest('label').hidden = s !== 'ready';
  $('#ghostOn').checked = settings.ghost;
  if (s === 'loading') text.textContent = 'Looking for your PR on this segment…';
  else if (s === 'missing') text.textContent = 'No PR of yours on this segment yet — this ride will set one!';
  else if (s === 'ready') {
    const g = state.ghost;
    const date = g.date ? ` · ${esc(fmtDate(g.date))}` : '';
    const even = g.even ? ' · <small>even pace (detailed timing unavailable)</small>' : '';
    text.innerHTML = `<b>Ghost: ${esc(g.label)}</b> · ${clock(g.total)}${date}${even}`;
  }
  $('#ghostTile').hidden = !ghostActive();
}

$('#ghostOn').addEventListener('change', (e) => {
  settings.ghost = e.target.checked;
  saveSettings();
  renderGhostInfo();
  placeGhost(state.ride && state.ghost ? ghostDistAt(state.ghost, state.ride.elapsed) : 0);
  if (state.ride) renderDash(readInputs(), sampleAt(state.route, state.ride.dist));
});

// ---------- devices ----------
function bindDevice(dev, el, label) {
  const status = el.querySelector('.devStatus');
  const btn = el.querySelector('button');
  dev.addEventListener('status', (e) => {
    const s = e.detail;
    const isConnected = s.startsWith('connected');
    el.classList.toggle('on', s === 'connected');
    el.classList.toggle('busy', /connecting|no resistance/.test(s));
    status.textContent = isConnected ? `${dev.name} · ${s}` : s;
    btn.textContent = dev.connected ? 'Disconnect' : label;
    if (s === 'lost connection') toast(`${dev.name} connection lost.`, true);
    updateStartButton();
  });
  dev.addEventListener('warning', (e) => toast(e.detail, true));
}

bindDevice(state.trainer, $('#devTrainer'), 'Connect');
bindDevice(state.hr, $('#devHr'), 'Connect');
bindDevice(state.sim, $('#devSim'), 'Use');

async function toggleDevice(dev, el) {
  const btn = el.querySelector('button');
  if (dev.connected) { await dev.disconnect(); return; }
  btn.disabled = true;
  try {
    await dev.connect();
  } catch (e) {
    const cancelled = e.name === 'NotFoundError' && /cancel/i.test(e.message);
    if (!cancelled) {
      const hint = /adapter|permission|blocked|globally disabled/i.test(e.message)
        ? ' — check that Bluetooth is on and that Chrome is allowed under System Settings → Privacy & Security → Bluetooth.'
        : '';
      toast(`Couldn't connect: ${e.message}${hint}`, true);
    }
    el.classList.remove('busy');
    el.querySelector('.devStatus').textContent = 'not connected';
  } finally {
    btn.disabled = false;
  }
}

document.querySelector('#devTrainer button').addEventListener('click', async () => {
  if (state.sim.connected) await state.sim.disconnect();
  toggleDevice(state.trainer, $('#devTrainer'));
});
document.querySelector('#devHr button').addEventListener('click', () => toggleDevice(state.hr, $('#devHr')));
document.querySelector('#devSim button').addEventListener('click', async () => {
  if (!state.sim.connected && state.trainer.connected) await state.trainer.disconnect();
  await toggleDevice(state.sim, $('#devSim'));
  $('#simControls').hidden = !state.sim.connected;
});

$('#simPower').addEventListener('input', (e) => { state.sim.power = +e.target.value; $('#simOut').textContent = `${state.sim.power} W`; });

if (!bluetoothAvailable()) {
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  $('#btWarning').innerHTML = isIOS
    ? `Safari and Chrome on iPad can't use Bluetooth from web pages. Install the free <b>Bluefy</b> browser from the App Store and open<br><code>${esc(location.href.split(/[?#]/)[0])}</code><br>there. The simulator still works here.`
    : 'Bluetooth isn\'t available in this browser. Open RouteRoller in <b>Google Chrome</b> or <b>Microsoft Edge</b> to connect a trainer. The simulator still works.';
  $('#btWarning').hidden = false;
  document.querySelector('#devTrainer button').disabled = true;
  document.querySelector('#devHr button').disabled = true;
}

// ---------- settings ----------
function bindSettings() {
  const rider = $('#setRider'), bike = $('#setBike'), diff = $('#setDiff'), desc = $('#setDescents');
  rider.value = settings.riderKg; bike.value = settings.bikeKg; diff.value = settings.difficulty; desc.checked = settings.descents;
  $('#diffOut').textContent = `${settings.difficulty}%`;
  rider.addEventListener('change', () => { settings.riderKg = +rider.value || 75; saveSettings(); if (state.ride) state.ride.physics.totalMass = settings.riderKg + settings.bikeKg; });
  bike.addEventListener('change', () => { settings.bikeKg = +bike.value || 9; saveSettings(); if (state.ride) state.ride.physics.totalMass = settings.riderKg + settings.bikeKg; });
  diff.addEventListener('input', () => { settings.difficulty = +diff.value; $('#diffOut').textContent = `${settings.difficulty}%`; saveSettings(); });
  desc.addEventListener('change', () => { settings.descents = desc.checked; saveSettings(); });
}

// ---------- ride ----------
let ticker = null;

function resetRide() {
  state.ride = {
    status: 'ready',
    dist: 0,
    elapsed: 0, // seconds while riding (pauses excluded) — what the ghost races against
    moving: 0,
    climbed: 0,
    powerSum: 0,
    powerCount: 0,
    lastTick: performance.now(),
    lastRecord: 0,
    physics: new RiderPhysics({ totalMass: settings.riderKg + settings.bikeKg }),
    recorder: new Recorder(),
  };
  placeGhost(0);
  profile.setPosition(0);
  updateControls();
  renderDash(readInputs(), sampleAt(state.route, 0));
}

function readInputs() {
  const src = source();
  const out = { power: 0, cadence: null, hr: null };
  if (src && src.fresh) {
    const d = src.data;
    out.power = Math.max(0, d.power ?? 0);
    out.cadence = d.cadence ?? null;
    out.hr = d.hr ?? null;
  }
  if (state.hr.fresh) out.hr = state.hr.bpm;
  return out;
}

function trainerGradeFor(grade) {
  let g = grade * 100 * (settings.difficulty / 100);
  if (!settings.descents && g < 0) g = 0;
  return g;
}

function startTicker() {
  if (ticker) return;
  state.ride.lastTick = performance.now();
  ticker = setInterval(tick, 250);
}
function stopTicker() { clearInterval(ticker); ticker = null; }

function tick() {
  const ride = state.ride, route = state.route;
  if (!ride || !route) return;
  const now = performance.now();
  const dt = Math.min(1, (now - ride.lastTick) / 1000);
  ride.lastTick = now;
  const input = readInputs();

  if (ride.status === 'riding') {
    const before = sampleAt(route, ride.dist);
    const v = ride.physics.step(input.power, before.grade, dt);
    const step = v * dt;
    if (ride.dist + step >= route.total && step > 0) {
      ride.elapsed += dt * ((route.total - ride.dist) / step); // exact finish time
      ride.dist = route.total;
    } else {
      ride.elapsed += dt;
      ride.dist += step;
    }
    if (v > 0.1) ride.moving += dt;
    const here = sampleAt(route, ride.dist);
    if (here.ele > before.ele) ride.climbed += here.ele - before.ele;

    const src = source();
    if (src) src.setGrade(trainerGradeFor(here.grade));

    const wall = Date.now();
    if (wall - ride.lastRecord >= 1000) {
      ride.lastRecord = wall;
      ride.powerSum += input.power;
      ride.powerCount++;
      ride.recorder.add({ t: wall, lat: here.lat, lon: here.lon, ele: here.ele, dist: ride.dist, power: input.power, cadence: input.cadence, hr: input.hr, speed: v });
      riderMarker.setLatLng([here.lat, here.lon]);
      if (ghostActive()) placeGhost(ghostDistAt(state.ghost, ride.elapsed));
      if (!map.getBounds().pad(-0.15).contains(riderMarker.getLatLng())) map.panTo(riderMarker.getLatLng());
    }
    if (ghostActive()) profile.setGhost(ghostDistAt(state.ghost, ride.elapsed));
    profile.setPosition(ride.dist);
    renderDash(input, here);
    if (ride.dist >= route.total) finishRide(true);
  } else {
    renderDash(input, sampleAt(route, ride.dist));
  }
}

function renderDash(input, here) {
  const ride = state.ride, route = state.route;
  const v = ride ? ride.physics.v : 0;
  const src = source();
  $('#mPower').textContent = src ? Math.round(input.power) : '–';
  $('#mAvgPower').textContent = ride?.powerCount ? Math.round(ride.powerSum / ride.powerCount) : '–';
  $('#mSpeed').textContent = (v * 3.6).toFixed(1);
  $('#mCad').textContent = input.cadence != null ? Math.round(input.cadence) : '–';
  $('#mHr').textContent = input.hr ?? '–';
  if (route) {
    const g = $('#mGrade');
    g.textContent = pct(here.grade);
    g.style.color = gradeColor(here.grade);
    const tg = src?.sentGrade;
    $('#mTrainerGrade').textContent = tg != null ? `${tg.toFixed(1)}%` : '–';
    $('#mAhead').textContent = pct(avgGradeBetween(route, ride.dist, ride.dist + 500));
    $('#mDist').textContent = km(ride.dist);
    $('#mRemain').textContent = `${km(route.total - ride.dist)} to go`;
    $('#mClimb').textContent = `${Math.round(ride.climbed)} m`;
    $('#mClimbOf').textContent = `of ${Math.round(route.gain)} m`;
    $('#mTime').textContent = clock(ride.moving);
    const avgV = ride.moving > 5 ? ride.dist / ride.moving : 0;
    $('#mEta').textContent = avgV > 0.5 ? `≈ ${clock((route.total - ride.dist) / avgV)} left` : 'moving time';
    $('#progressBar').style.width = `${(ride.dist / route.total) * 100}%`;
    renderGhostTile();
  }
}

function renderGhostTile() {
  const ride = state.ride, g = state.ghost;
  if (!ghostActive() || !ride) return;
  const b = $('#mGap'), sub = $('#mGapSub');
  if (ride.status === 'ready') {
    b.textContent = '0:00';
    b.className = '';
    sub.textContent = `ghost finishes in ${clock(g.total)}`;
    return;
  }
  const gap = ride.elapsed - ghostTimeAt(g, ride.dist); // + = you are behind
  const meters = Math.round(Math.abs(ghostDistAt(g, ride.elapsed) - ride.dist));
  b.textContent = signedClock(gap);
  b.className = gap <= 0 ? 'ahead' : 'behind';
  const ghostDone = ride.elapsed >= g.total && ride.dist < state.route.total;
  sub.textContent = ghostDone ? `ghost finished · ${meters} m to go` : `${gap <= 0 ? 'ahead' : 'behind'} by ${meters} m`;
}

function updateStartButton() {
  const ready = !!state.route && !!source();
  const btn = $('#btnStart');
  // Stay clickable so a click can explain what's missing.
  btn.disabled = false;
  btn.classList.toggle('primary', ready);
  btn.title = !state.route ? 'Pick a route first' : !source() ? 'Connect a trainer or use the simulator' : '';
}

function updateControls() {
  const s = state.ride?.status;
  $('#btnStart').hidden = s === 'riding' || s === 'paused';
  $('#btnPause').hidden = !(s === 'riding' || s === 'paused');
  $('#btnPause').textContent = s === 'paused' ? 'Resume' : 'Pause';
  $('#btnPause').className = s === 'paused' ? 'primary' : '';
  $('#btnFinish').hidden = !(s === 'riding' || s === 'paused');
  $('#btnStart').textContent = s === 'done' ? 'Ride again' : 'Start ride';
  updateStartButton();
}

async function keepAwake(on) {
  try {
    if (on && 'wakeLock' in navigator) state.wakeLock = await navigator.wakeLock.request('screen');
    else if (!on && state.wakeLock) { await state.wakeLock.release(); state.wakeLock = null; }
  } catch { /* not critical */ }
}

$('#btnStart').addEventListener('click', () => {
  if (!state.route) { toast('Pick a segment, route, activity or GPX file first (panel 2).', true); return; }
  if (!source()) {
    const t = state.trainer.device && !state.trainer.connected;
    toast(t ? 'The trainer is paired but not connected yet. Click Disconnect/Connect next to Smart trainer and pick it again.' : 'Connect your smart trainer (or the simulator) first (panel 3).', true);
    document.body.classList.remove('hideSidebar');
    return;
  }
  if (state.ride.status === 'done') resetRide();
  state.ride.status = 'riding';
  document.body.classList.add('hideSidebar');
  map.invalidateSize();
  keepAwake(true);
  startTicker();
  updateControls();
});

$('#btnPause').addEventListener('click', () => {
  const r = state.ride;
  r.status = r.status === 'paused' ? 'riding' : 'paused';
  if (r.status === 'paused') source()?.setGrade(0);
  updateControls();
});

$('#btnFinish').addEventListener('click', () => {
  if (confirm('Finish the ride now?')) finishRide(false);
});

function finishRide(completed) {
  const r = state.ride;
  r.status = 'done';
  r.completed = completed;
  source()?.setGrade(0);
  keepAwake(false);
  updateControls();
  document.body.classList.remove('hideSidebar');
  if (r.recorder.empty) { toast('Ride too short to save.'); return; }
  openSaveDialog();
}

// ---------- save / upload ----------
function openSaveDialog() {
  const r = state.ride, route = state.route;
  const sum = r.recorder.summary();
  const summary = `${km(sum.distance)} in ${clock(sum.seconds)} · avg ${sum.avgPower} W · ${Math.round(r.climbed)} m climbed${r.completed ? '' : ' (finished early)'}`;
  let resultHTML = '';
  let resultText = '';
  if (ghostActive() && r.completed) {
    const g = state.ghost;
    const diff = r.elapsed - g.total; // negative = faster than the ghost
    const isPR = /PR/.test(g.label);
    if (diff < 0) {
      resultHTML = `<span class="result ahead">${isPR ? '🏆 Faster than your PR' : '🏆 You beat the ghost'} by ${clock(-diff)}!</span>`;
    } else {
      resultHTML = `<span class="result behind">${clock(diff)} slower than ${isPR ? 'your PR' : 'the ghost'}.</span>`;
    }
    resultHTML += `<br><small>You: ${clock(r.elapsed)} · ${esc(g.label)}: ${clock(g.total)}</small><br>`;
    resultText = ` Ghost race vs. ${g.label} (${clock(g.total)}): ${clock(r.elapsed)}, ${diff < 0 ? `${clock(-diff)} faster` : `${clock(diff)} slower`}.`;
  }
  $('#saveSummary').innerHTML = resultHTML + esc(summary);
  $('#saveName').value = `${route.name} — indoor`;
  $('#saveDesc').value = `Ridden indoors on a smart trainer with RouteRoller (difficulty ${settings.difficulty}%).${resultText}`;
  $('#saveStatus').hidden = true;
  const canUp = strava.isConnected() && strava.canUpload();
  $('#btnUpload').disabled = !canUp;
  $('#btnUpload').title = canUp ? '' : 'Connect Strava with upload permission to enable';
  $('#saveDialog').showModal();
}

function saveStatus(msg, kind = '') {
  const el = $('#saveStatus');
  el.hidden = false;
  el.className = `note ${kind}`;
  el.innerHTML = msg;
}

$('#btnCloseSave').addEventListener('click', () => $('#saveDialog').close());
$('#btnDiscard').addEventListener('click', () => {
  if (confirm('Discard this ride? It will not be saved anywhere.')) { $('#saveDialog').close(); resetRide(); }
});
$('#btnDownload').addEventListener('click', () => {
  const tcx = state.ride.recorder.toTCX({ includeGps: $('#saveGps').checked });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([tcx], { type: 'application/vnd.garmin.tcx+xml' }));
  a.download = `${$('#saveName').value.replace(/[^\w\- ]+/g, '').replace(/\s+/g, ' ').trim() || 'ride'}.tcx`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});
$('#btnUpload').addEventListener('click', async () => {
  const btn = $('#btnUpload');
  btn.disabled = true;
  try {
    const tcx = state.ride.recorder.toTCX({ includeGps: $('#saveGps').checked });
    const id = await strava.upload(tcx, { name: $('#saveName').value, description: $('#saveDesc').value }, (s) => saveStatus(esc(s)));
    saveStatus('Marking as virtual ride…');
    try {
      await strava.updateActivity(id, { sport_type: 'VirtualRide', trainer: true, hide_from_home: $('#saveHide').checked });
    } catch { /* upload still succeeded */ }
    saveStatus(`Uploaded! <a href="https://www.strava.com/activities/${encodeURIComponent(id)}" target="_blank" rel="noopener">Open on Strava ↗</a>`, 'ok');
  } catch (e) {
    saveStatus(esc(e.message), 'err');
    btn.disabled = false;
  }
});

// ---------- misc UI ----------
$('#toggleSidebar').addEventListener('click', () => {
  document.body.classList.toggle('hideSidebar');
  setTimeout(() => map.invalidateSize(), 50);
});

document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea')) return;
  if (state.sim.connected && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    state.sim.power = Math.max(0, Math.min(1500, state.sim.power + (e.key === 'ArrowUp' ? 10 : -10)));
    $('#simPower').value = state.sim.power;
    $('#simOut').textContent = `${state.sim.power} W`;
  }
  if (e.key === ' ' && state.ride && (state.ride.status === 'riding' || state.ride.status === 'paused')) {
    e.preventDefault();
    $('#btnPause').click();
  }
});

window.addEventListener('beforeunload', (e) => {
  const s = state.ride?.status;
  if (s === 'riding' || s === 'paused' || (s === 'done' && !state.ride.recorder.empty)) { e.preventDefault(); e.returnValue = ''; }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.ride?.status === 'riding') keepAwake(true);
});

// ---------- boot ----------
(async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => { /* offline support is optional */ });
  bindSettings();
  try {
    if (await strava.handleRedirect()) toast('Connected to Strava!');
  } catch (e) {
    toast(e.message, true);
  }
  renderStrava();
  setTab(settings.tab);
  updateControls();
  profile.draw();
  // tick even when not riding, so live power/HR show before the start
  setInterval(() => { if (!ticker && state.ride) renderDash(readInputs(), sampleAt(state.route, state.ride.dist)); }, 500);
})();
