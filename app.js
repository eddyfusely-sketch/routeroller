import { strava } from './strava.js';
import { parseGPX, fromStreams, sampleAt, avgGradeBetween, gradeColor, findClimbs, buildRoute } from './route.js';
import { SmartTrainer, HeartRateMonitor, SimulatedTrainer, bluetoothAvailable } from './trainer.js';
import { RiderPhysics } from './physics.js';
import { Recorder } from './recorder.js';
import { buildFIT } from './fit.js';
import * as U from './units.js';

const { dist, shortDist, elev } = U;
import { ElevationProfile } from './profile.js';
import { RoadView } from './road.js';
import { Road3DView } from './road3d.js';
import { celebrate } from './celebration.js';
import { powerZone, hrZone } from './zones.js';
import { FtpTest } from './ftptest.js';
import { makeGhost, ghostDistAt, ghostTimeAt, loadSegmentPRGhost, paceGhost, parseDuration } from './ghost.js';

// ---------- helpers ----------
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]));
const km = (m) => dist(m); // km or miles, per the Units setting
const pct = (g) => `${(g * 100).toFixed(1)}%`;
const clock = (s) => {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`;
};
const readJSON = (k) => { try { return JSON.parse(localStorage.getItem(k)) || {}; } catch { return {}; } };
const writeJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } };

let toastTimer;
function toast(msg, isError = false, ms = isError ? 6000 : 3000) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `show${isError ? ' err' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = ''; }, ms);
}

// ---------- state ----------
const SETTINGS_KEY = 'rr.settings';
const settings = Object.assign({ riderKg: 75, bikeKg: 9, difficulty: 50, descents: true, tab: 'segments' }, readJSON(SETTINGS_KEY));
// Existing riders keep what they've been using (km); brand-new ones get a locale-based default.
if (!settings.units) settings.units = Object.keys(readJSON(SETTINGS_KEY)).length ? 'metric' : U.defaultUnits();
if (!settings.ghostOn) settings.ghostOn ={ pr: settings.ghost !== false, ride: settings.ghost !== false, kom: true };
const KOM_KEY = 'rr.komTimes'; // KOM times you typed in, per segment id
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
  // Ghost riders for the current route: [{ id: 'pr'|'kom'|'ride', status: 'loading'|'ready'|'missing', ghost }]
  slots: [],
};

const GHOST_STYLE = {
  pr: { color: '#b388ff', name: 'your PR', tile: 'vs. your PR', short: 'PR' },
  ride: { color: '#b388ff', name: 'the ghost', tile: 'vs. ghost', short: 'Ghost' },
  kom: { color: '#ffc83d', name: 'the KOM', tile: 'vs. KOM', short: 'KOM' },
  qom: { color: '#4fd1c5', name: 'the QOM', tile: 'vs. QOM', short: 'QOM' },
};
const slot = (id) => state.slots.find((s) => s.id === id);
const activeGhosts = () => state.slots.filter((s) => s.status === 'ready' && s.ghost && settings.ghostOn[s.id] !== false);

const source = () => (state.sim.connected ? state.sim : state.trainer.connected ? state.trainer : null);

// ---------- map ----------
const map = L.map('map', { zoomControl: true, attributionControl: true }).setView([47.5, 9], 5);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 18,
  attribution: '&copy; OpenStreetMap contributors',
}).addTo(map);
let routeLayer = null;
const riderMarker = L.circleMarker([0, 0], { radius: 8, color: '#fff', weight: 2, fillColor: '#ff7a1a', fillOpacity: 1 });
const ghostMarkers = {};

/** Ghosts for the animated profile: position, speed (for smooth motion) and a gap label. */
const ghostProfileList = (elapsed) => activeGhosts().map((s) => {
  const g = s.ghost, st = GHOST_STYLE[s.id];
  const d = ghostDistAt(g, elapsed);
  const v = elapsed < g.total ? Math.max(0, ghostDistAt(g, elapsed + 1) - d) : 0;
  let label = st.short;
  const ride = state.ride;
  if (ride && ride.status !== 'ready' && ride.dist > 5) label = `${st.short} ${signedClock(ride.elapsed - ghostTimeAt(g, ride.dist))}`;
  return { d, v, color: st.color, label };
});

/** Move every ghost (map + profile) to where it is after `elapsed` seconds. */
function placeGhosts(elapsed) {
  const active = new Set(activeGhosts().map((s) => s.id));
  for (const id of Object.keys(ghostMarkers)) if (!active.has(id)) ghostMarkers[id].remove();
  if (state.route) {
    for (const s of activeGhosts()) {
      const st = GHOST_STYLE[s.id];
      const m = ghostMarkers[s.id] ||= L.circleMarker([0, 0], { radius: 7, color: '#fff', weight: 1.5, fillColor: st.color, fillOpacity: 0.92 })
        .bindTooltip(st.name.replace(/^./, (c) => c.toUpperCase()));
      const p = sampleAt(state.route, ghostDistAt(s.ghost, elapsed));
      m.setLatLng([p.lat, p.lon]);
      if (routeLayer && !routeLayer.hasLayer(m)) m.addTo(routeLayer);
    }
    if (routeLayer?.hasLayer(riderMarker)) riderMarker.bringToFront();
  }
  profile.setGhosts(ghostProfileList(elapsed));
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
// Two views share the same data: the elevation profile (full route / follow) and the road-ahead view.
const elevation = new ElevationProfile($('#profile'), $('#profileTip'));
const road = new RoadView($('#road'));
// Real-terrain 3D view: only downloads and builds anything once you switch to it.
const road3d = new Road3DView($('#road3d'));
// the camera button inside the 3D view changes the same Camera setting as panel 4
road3d.onCamera = (cam) => {
  settings.road = { ...roadSettings(), cam };
  saveSettings();
  $('#setCam').value = cam;
  applyRoadOptions();
};
road3d.onUnavailable = (msg) => {
  toast(msg, true);
  settings.view = 'road';
  saveSettings();
  applyView();
};

// ---------- road view options + real weather ----------
const roadSettings = () => Object.assign({ ex: 1.4, cam: 'standard', light: 'auto', weather: false, d3: 'auto' }, settings.road || {});
const setRoadWeather = (w) => { road.setWeather?.(w); road3d.setWeather(w); };
const weatherCache = new Map();

/** Current weather at the route (open-meteo.com, no key needed), only if you switched it on. */
async function refreshWeather() {
  const rs = roadSettings(), route = state.route;
  if (!rs.weather || !route) { setRoadWeather(null); return; }
  const mid = Math.floor(route.lat.length / 2);
  const lat = route.lat[mid].toFixed(2), lon = route.lon[mid].toFixed(2); // ~1 km precision is plenty
  const key = `${lat},${lon}`;
  const cached = weatherCache.get(key);
  if (cached && Date.now() - cached.at < 30 * 60 * 1000) { setRoadWeather(cached.w); return; }
  try {
    const res = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=cloud_cover,precipitation,weather_code,visibility`);
    const c = (await res.json()).current;
    const code = c.weather_code;
    const snow = (code >= 71 && code <= 77) || code === 85 || code === 86;
    const rain = !snow && (c.precipitation > 0.05 || (code >= 51 && code <= 67) || (code >= 80 && code <= 82) || code >= 95);
    const w = { cloud: (c.cloud_cover ?? 30) / 100, rain, snow, fog: code === 45 || code === 48 || (c.visibility ?? 99999) < 1500, code };
    weatherCache.set(key, { at: Date.now(), w });
    if (state.route === route) setRoadWeather(w);
  } catch {
    setRoadWeather(null);
    toast("Couldn't fetch the weather right now — showing a clear day instead.", true);
  }
}

function applyRoadOptions() {
  const rs = roadSettings();
  road.setOptions?.({ exaggeration: rs.ex, camera: rs.cam, light: rs.light }); // ?. = tolerate an older cached road.js
  road3d.setOptions({ camera: rs.cam, light: rs.light, detail: rs.d3 });
  $('#exOut').textContent = `${rs.ex.toFixed(1)}×`;
}
const views = [elevation, road, road3d];
// When the profile panel is narrow (iPad with the setup panel open), the climb banner moves below the view buttons.
new ResizeObserver(([e]) => document.querySelector('.profileWrap').classList.toggle('narrow', e.contentRect.width < 560))
  .observe(document.querySelector('.profileWrap'));
const profile = {
  setRoute: (r) => views.forEach((v) => v.setRoute(r)),
  setPosition: (d, v, c) => views.forEach((x) => x.setPosition(d, v, c)),
  setGhosts: (list) => views.forEach((x) => x.setGhosts(list)),
  setAnimating: (on) => views.forEach((x) => x.setAnimating(on)),
  draw: () => views.forEach((x) => x.draw()),
};

function applyView() {
  const view = ['full', 'follow', 'road', '3d'].includes(settings.view) ? settings.view : 'full';
  document.querySelectorAll('.viewSwitch button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.view === view)));
  $('#profile').hidden = view === 'road' || view === '3d';
  $('#road').hidden = view !== 'road';
  $('#road3d').hidden = view !== '3d';
  road3d.setActive(view === '3d');
  $('#profileTip').hidden = true;
  elevation.mode = view === 'follow' ? 'ahead' : 'full';
  // dot or cyclist on the profile (the road view always shows the rider)
  const marker = settings.marker === 'dot' ? 'dot' : 'bike';
  elevation.marker = marker;
  document.querySelectorAll('.markerSwitch button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.marker === marker)));
  document.querySelector('.markerSwitch').hidden = view === 'road' || view === '3d';
  profile.draw();
}
document.querySelectorAll('.markerSwitch button').forEach((b) => b.addEventListener('click', () => {
  settings.marker = b.dataset.marker;
  saveSettings();
  applyView();
}));
document.querySelectorAll('.viewSwitch button').forEach((b) => b.addEventListener('click', () => {
  settings.view = b.dataset.view;
  saveSettings();
  applyView();
}));

// ---------- Strava card ----------
function renderStrava() {
  const body = $('#stravaBody');
  if (!strava.hasCredentials()) {
    body.innerHTML = `
      <p class="hint" style="margin-top:0">One-time setup: create a free Strava API app at
      <a href="https://www.strava.com/settings/api" target="_blank" rel="noopener">strava.com/settings/api</a>.
      Set <b>Authorization Callback Domain</b> to <code>${esc(location.hostname)}</code>, then paste its keys here.
      <a href="help.html#strava" target="_blank" rel="noopener">Step-by-step guide</a></p>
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

  if (tab === 'tests') {
    list.innerHTML = `
      ${itemHTML('test:ramp', 'Ramp test · about 20 min', 'The trainer sets the power (ERG) and adds a little every minute until you can\'t hold it. FTP = 75% of your best minute. Needs a smart trainer.')}
      ${itemHTML('test:twenty', '20-minute test · about 45 min', 'Warm-up and short openers, then 20 minutes as hard as you can sustain. FTP = 95% of that average. You control the effort with your gears.')}
      <small class="attrib">Tip: well rested, well fuelled, fan on. ${settings.ftp ? `Current FTP: ${settings.ftp} W.` : ''}</small>`;
    list.querySelectorAll('.item').forEach((b) => b.addEventListener('click', () => startTest(b.dataset.key.split(':')[1])));
    return;
  }

  if (tab === 'climbs') {
    // Famous climbs ship with the app: no Strava needed, works offline.
    if (!listCache.climbs) {
      list.innerHTML = '<div class="empty">Loading…</div>';
      try { listCache.climbs = await (await fetch('climbs.json')).json(); } catch { list.innerHTML = '<div class="note err">Couldn\'t load the climbs list.</div>'; return; }
    }
    if (settings.tab !== 'climbs') return;
    list.innerHTML = listCache.climbs.map((c) => itemHTML(`climb:${c.id}`, c.name,
      `${esc(c.where)} · ${km(c.km * 1000)} · ${elev(c.gain)} ↑ · ${c.avg.toFixed(1)}%<br>${esc(c.note)}`)).join('')
      + '<small class="attrib">Routes © OpenStreetMap contributors (ODbL), routed with BRouter · elevation: SRTM</small>';
    list.querySelectorAll('.item').forEach((b) => b.addEventListener('click', () => loadClimb(b.dataset.key.split(':')[1])));
    return;
  }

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
      `${km(s.distance)} · ${pct((s.average_grade || 0) / 100)} avg · ${elev(Math.max(0, (s.elevation_high || 0) - (s.elevation_low || 0)))}${s.city ? ` · ${esc(s.city)}` : ''}`)).join('');
  } else if (tab === 'routes') {
    list.innerHTML = items.map((r) => itemHTML(`route:${r.id_str || r.id}`, r.name,
      `${km(r.distance)} · ${elev(r.elevation_gain || 0)} ↑${r.type === 2 ? ' · run route' : ''}`)).join('');
  } else {
    list.innerHTML = items.map((a) => itemHTML(`activity:${a.id}`, a.name,
      `${new Date(a.start_date).toLocaleDateString()} · ${km(a.distance)} · ${elev(a.total_elevation_gain || 0)} ↑ · ${esc(a.sport_type || a.type)}`)).join('');
  }
  list.querySelectorAll('.item').forEach((b) => b.addEventListener('click', () => loadFromStrava(b.dataset.key)));
}

// ---------- guided FTP tests ----------
/** Tests run on a long, perfectly flat virtual road; the test panel replaces the route view. */
function startTest(type) {
  if (!confirmLeaveRide()) return;
  const pts = [];
  for (let i = 0; i <= 600; i++) pts.push({ lat: 0, lon: (i * 100) / 111320, ele: 100 });
  const route = buildRoute('', pts);
  const test = new FtpTest(type, { ftpGuess: settings.ftp });
  route.name = test.title.replace(/^FTP/, 'FTP');
  route.meta = { kind: 'test', type };
  state.selectedKey = `test:${type}`;
  loadRoute(route, true);
  state.test = test;
  document.body.classList.add('testMode');
  $('#testPanel').hidden = false;
  renderTestPanel(test.update(0, 0, null));
  document.querySelectorAll('#pickList .item').forEach((b) => b.classList.toggle('selected', b.dataset.key === `test:${type}`));
  toast(type === 'ramp' ? 'Ramp test ready. Connect your trainer and press Start ride.' : '20-minute test ready. Press Start ride when you are.');
}

function runTestStep(src, input) {
  const t = state.test, ride = state.ride;
  const info = t.update(ride.elapsed, input.power, input.cadence);
  if (src) {
    if (info.step.kind === 'erg') src.setTargetPower?.(info.step.target);
    else src.setGrade(0);
  }
  if (info.changed && ride.elapsed > 1) beep(880, 160);
  renderTestPanel(info);
  if (info.done) finishRide(true);
}

function renderTestPanel(info) {
  const t = state.test;
  if (!t || !info) return;
  $('#tpTitle').textContent = t.title;
  $('#tpStep').textContent = info.step.ramp ? `${info.step.name} · +${t.inc} W per minute` : `${info.step.name} (${info.idx + 1}/${t.steps.length})`;
  $('#tpTargetLabel').textContent = info.step.kind === 'erg' ? 'Target power' : 'Your power';
  $('#tpTarget').textContent = info.step.kind === 'erg' ? `${info.step.target} W` : `${Math.round(readInputs().power)} W`;
  $('#tpLeft').textContent = clock(Math.max(0, info.stepLeft));
  $('#tpNote').textContent = info.step.note;
  const progress = t.totalPlanned ? state.ride.elapsed / t.totalPlanned : (info.idx - 1) / 25; // ramp: ~25 steps is a strong rider
  $('#tpBarFill').style.width = `${Math.round(Math.max(0, Math.min(1, progress)) * 100)}%`;
  $('#tpLive').innerHTML = info.live ? `${info.live.label}: <b>${info.live.value} W</b> → FTP ≈ <b>${info.live.ftp} W</b>` : '';
}

async function loadClimb(id) {
  if (!confirmLeaveRide()) return;
  const c = (listCache.climbs || []).find((x) => x.id === id);
  if (!c) return;
  document.querySelectorAll('#pickList .item').forEach((b) => b.classList.toggle('selected', b.dataset.key === `climb:${id}`));
  try {
    const route = parseGPX(await (await fetch(c.file)).text(), c.name);
    route.name = c.name;
    route.meta = { kind: 'climb', id };
    state.selectedKey = `climb:${id}`;
    loadRoute(route, true);
  } catch (e) {
    toast(`Couldn't load ${c.name}: ${e.message}`, true);
  }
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
    if (kind === 'segment') {
      state.slots = [
        { id: 'pr', status: 'loading' },
        { id: 'kom', status: 'missing', segId: String(id) },
        { id: 'qom', status: 'missing', segId: String(id) },
      ];
      setCrown('kom', readJSON(CROWN_KEYS.kom)[String(id)] || parseDuration(info.xoms?.kom ?? info.xoms?.overall));
      setCrown('qom', readJSON(CROWN_KEYS.qom)[String(id)] || parseDuration(info.xoms?.qom));
      renderGhostInfo();
      placeGhosts(0);
      loadPRGhost(route, () => loadSegmentPRGhost(info, route.total));
    }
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
  if (r?.status === 'countdown') cancelCountdown();
  return true;
}

function loadRoute(route, alreadyConfirmed = false) {
  if (!alreadyConfirmed && !confirmLeaveRide()) return;
  stopTicker();
  if (route.meta?.kind !== 'test') { state.test = null; document.body.classList.remove('testMode'); $('#testPanel').hidden = true; }
  profile.setAnimating(false);
  route.climbs = findClimbs(route);
  document.querySelector('.profileWrap').classList.toggle('withClimbs', route.climbs.length > 0);
  state.route = route;
  state.ride = null;
  $('#routeName').textContent = route.name;
  renderRouteMeta();
  drawRouteOnMap(route);
  profile.setRoute(route);
  refreshWeather();

  // Ghost from a recorded ride (Strava activity or timestamped GPX)
  state.slots = [];
  const tt = route.timeTrack;
  if (tt) {
    const ghost = makeGhost(tt.time, tt.distance, 0, tt.time.length - 1, route.total, { label: tt.label || 'Your recorded ride', date: tt.date });
    if (ghost) state.slots.push({ id: 'ride', status: 'ready', ghost });
  }
  renderGhostInfo();

  resetRide();
  toast(`Loaded “${route.name}”`);
  renderPicker();
}

function renderRouteMeta() {
  const route = state.route;
  if (!route) return;
  const kindLabel = { segment: 'Strava segment', route: 'Strava route', activity: 'Strava activity', climb: 'Famous climb', test: 'FTP test', undefined: 'GPX' }[route.meta?.kind];
  $('#routeMeta').textContent = `${kindLabel} · ${km(route.total)} · ${elev(route.gain)} climbing · avg ${pct(route.avgGrade)} · max ${pct(route.maxGrade)}${route.hasElevation ? '' : ' · ⚠ no elevation data (flat ride)'}`;
}

// ---------- ghosts ----------
function refreshGhosts() {
  placeGhosts(state.ride ? state.ride.elapsed : 0);
  if (state.ride) renderDash(readInputs(), sampleAt(state.route, state.ride.dist));
}

async function loadPRGhost(route, loader) {
  let ghost = null;
  try { ghost = await loader(); } catch { /* treated as missing */ }
  if (state.route !== route) return; // user picked something else meanwhile
  const s = slot('pr');
  if (!s) return;
  s.ghost = ghost;
  s.status = ghost ? 'ready' : 'missing';
  renderGhostInfo();
  refreshGhosts();
}

/**
 * KOM / QOM ghosts ("crowns"): Strava only gives the record time, so pacing is
 * simulated (steady power at your weight).
 */
const CROWN_KEYS = { kom: KOM_KEY, qom: 'rr.qomTimes' }; // times you typed in, per segment id
const isCrown = (id) => id === 'kom' || id === 'qom';

function setCrown(id, seconds) {
  const s = slot(id);
  if (!s) return;
  s.seconds = seconds || null;
  s.ghost = seconds ? paceGhost(state.route, seconds, settings.riderKg + settings.bikeKg, { label: id.toUpperCase() }) : null;
  s.status = s.ghost ? 'ready' : 'missing';
}

function saveTypedCrown(id, seconds) {
  const s = slot(id);
  const all = readJSON(CROWN_KEYS[id]);
  all[s.segId] = seconds;
  writeJSON(CROWN_KEYS[id], all);
  setCrown(id, seconds);
  renderGhostInfo();
  refreshGhosts();
}

function renderGhostInfo() {
  const box = $('#ghostInfo');
  box.hidden = !state.slots.length;
  const row = (html) => `<div class="ghostRow">${html}</div>`;
  const pr = slot('pr');
  box.innerHTML = state.slots.map((s) => {
    const st = GHOST_STYLE[s.id];
    const dot = `<span class="ghostDot" style="--gc:${st.color}"></span>`;
    const toggle = `<label class="check ghostToggle"><input type="checkbox" data-ghost="${s.id}"${settings.ghostOn[s.id] !== false ? ' checked' : ''}> Race</label>`;
    if (s.status === 'loading') return row(`${dot}Looking for your PR on this segment…`);
    if (s.id === 'pr' && s.status === 'missing') return row(`${dot}No PR of yours on this segment yet — this ride will set one!`);
    const crown = s.id.toUpperCase();
    if (isCrown(s.id) && s.status === 'missing') {
      return row(`${dot}<b>${crown}</b> · Strava didn't send the time. Type it from the segment page:
        <input class="komTime" data-crownin="${s.id}" placeholder="m:ss" inputmode="numeric"> <button type="button" data-crownset="${s.id}">Set</button>`);
    }
    const g = s.ghost;
    if (isCrown(s.id)) {
      const w = g.watts ? ` · ≈ ${g.watts} W (${(g.watts / settings.riderKg).toFixed(1)} W/kg) at your weight` : '';
      const you = pr?.ghost && Math.abs(pr.ghost.total - g.total) <= 1 ? ' · 👑 that’s you!' : '';
      return row(`${dot}<b>${crown}</b> · ${clock(g.total)}${w}${you}${toggle}<button type="button" class="linkish" data-crownedit="${s.id}">edit time</button>`);
    }
    const date = g.date ? ` · ${esc(fmtDate(g.date))}` : '';
    const even = g.even ? ' · <small>even pace (detailed timing unavailable)</small>' : '';
    return row(`${dot}<b>${esc(g.label)}</b> · ${clock(g.total)}${date}${even}${toggle}`);
  }).join('');

  $('#ghostTiles').innerHTML = activeGhosts().map((s) => `
    <div class="tile ghostTile" data-gtile="${s.id}" style="--gc:${GHOST_STYLE[s.id].color}">
      <span>${GHOST_STYLE[s.id].tile}</span><b>–</b><small>–</small>
    </div>`).join('');
  renderGhostTiles();
}

$('#ghostInfo').addEventListener('change', (e) => {
  const id = e.target.dataset.ghost;
  if (!id) return;
  settings.ghostOn[id] = e.target.checked;
  saveSettings();
  renderGhostInfo();
  refreshGhosts();
});
$('#ghostInfo').addEventListener('click', (e) => {
  const setId = e.target.dataset.crownset, editId = e.target.dataset.crownedit;
  if (setId) {
    const sec = parseDuration($(`#ghostInfo [data-crownin="${setId}"]`).value);
    if (!sec) { toast(`Type the ${setId.toUpperCase()} time like 3:39 (or 1:02:03).`, true); return; }
    saveTypedCrown(setId, sec);
  } else if (editId) {
    const v = prompt(`${editId.toUpperCase()} time from the Strava segment page (m:ss):`, clock(slot(editId).seconds));
    if (v == null) return;
    const sec = parseDuration(v);
    if (!sec) { toast(`Type the ${editId.toUpperCase()} time like 3:39 (or 1:02:03).`, true); return; }
    saveTypedCrown(editId, sec);
  }
});
$('#ghostInfo').addEventListener('keydown', (e) => {
  const id = e.target.dataset?.crownin;
  if (e.key === 'Enter' && id) { e.preventDefault(); $(`#ghostInfo [data-crownset="${id}"]`).click(); }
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
    status.textContent = isConnected ? `${dev.name} · ${s}${dev.protocolLabel ? ` · ${dev.protocolLabel}` : ''}` : s;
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
    await dev.connect(dev === state.trainer ? settings.trainerProtocol || 'auto' : undefined);
  } catch (e) {
    const cancelled = e.name === 'NotFoundError' && /cancel/i.test(e.message);
    if (!cancelled) {
      const linkFailed = e.name === 'NetworkError' || /unknown reason|unknown error|connection failed|gatt/i.test(e.message);
      if (e.name === 'SearchError') {
        toast(`Couldn't show the device list: ${e.message}. Set Trainer protocol to Auto, update the browser (Chrome or Bluefy), and try again. If it keeps happening, send this message to whoever set up RouteRoller.`, true, 20000);
      } else if (linkFailed && dev === state.trainer) {
        toast("Couldn't open a Bluetooth link to the trainer. It's probably still connected elsewhere: close Zwift, Zwift Companion, Tacx Training and Garmin apps (also on your phone), "
          + 'remove the trainer from the system Bluetooth settings if it\'s listed there, unplug the trainer for 10 seconds, then press Connect again.', true, 15000);
      } else {
        const hint = /adapter|permission|blocked|globally disabled/i.test(e.message)
          ? ' — check that Bluetooth is on and that Chrome is allowed under System Settings → Privacy & Security → Bluetooth.'
          : '';
        toast(`Couldn't connect: ${e.message}${hint}`, true);
      }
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
/** Switch km ↔ miles: update every label and redraw what's on screen. */
function applyUnits() {
  U.setUnits(settings.units);
  document.querySelectorAll('.units button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.units === settings.units)));
  document.querySelectorAll('.wUnit').forEach((s) => { s.textContent = U.weightUnit(); });
  $('#setRider').value = U.kgToShown(settings.riderKg);
  $('#setBike').value = U.kgToShown(settings.bikeKg);
  $('#setRider').step = U.isImperial() ? '1' : '0.5';
  $('#setBike').step = U.isImperial() ? '1' : '0.5';
  $('#mSpeedUnit').textContent = U.speedUnit();
  $('#mAheadLabel').textContent = U.aheadLabel();
  renderRouteMeta();
  renderPicker();
  renderGhostInfo();
  if (state.route) road.buildGeometry(); // distance boards switch between km and mi
  if (state.route && road3d.level) road3d.setRoute(state.route); // rebuild 3D signs in the new unit
  profile.draw();
  if (state.ride) renderDash(readInputs(), sampleAt(state.route, state.ride.dist));
}

function bindSettings() {
  const rider = $('#setRider'), bike = $('#setBike'), diff = $('#setDiff'), desc = $('#setDescents');
  diff.value = settings.difficulty; desc.checked = settings.descents;
  $('#diffOut').textContent = `${settings.difficulty}%`;
  applyUnits();
  document.querySelectorAll('.units button').forEach((b) => b.addEventListener('click', () => {
    if (settings.units === b.dataset.units) return;
    settings.units = b.dataset.units;
    saveSettings();
    applyUnits();
  }));
  const massChanged = () => {
    saveSettings();
    if (state.ride) state.ride.physics.totalMass = settings.riderKg + settings.bikeKg;
    // KOM pacing depends on your weight — recompute it while not racing
    const crowns = ['kom', 'qom'].map(slot).filter((s) => s?.seconds);
    if (crowns.length && state.ride?.status !== 'riding' && state.ride?.status !== 'paused') {
      crowns.forEach((s) => setCrown(s.id, s.seconds));
      renderGhostInfo();
      refreshGhosts();
    }
  };
  // Road view settings
  const rs = roadSettings();
  const saveRoad = (patch) => { settings.road = { ...roadSettings(), ...patch }; saveSettings(); applyRoadOptions(); };
  $('#setEx').value = rs.ex;
  $('#setCam').value = rs.cam;
  $('#setLight').value = rs.light;
  $('#setWeather').checked = rs.weather;
  $('#set3d').value = rs.d3;
  $('#setEx').addEventListener('input', (e) => saveRoad({ ex: +e.target.value }));
  $('#setCam').addEventListener('change', (e) => saveRoad({ cam: e.target.value }));
  $('#setLight').addEventListener('change', (e) => saveRoad({ light: e.target.value }));
  $('#setWeather').addEventListener('change', (e) => { saveRoad({ weather: e.target.checked }); refreshWeather(); });
  $('#set3d').addEventListener('change', (e) => { if (e.target.value === 'auto') localStorage.removeItem('rr.3dAutoLevel'); saveRoad({ d3: e.target.value }); });
  applyRoadOptions();

  const proto = $('#setProto');
  proto.value = settings.trainerProtocol || 'auto';
  proto.addEventListener('change', () => {
    settings.trainerProtocol = proto.value;
    saveSettings();
    if (state.trainer.connected) toast('Disconnect and connect the trainer again to use the new protocol.');
  });
  const ftpIn = $('#setFtp');
  ftpIn.value = settings.ftp || '';
  ftpIn.addEventListener('change', () => {
    const v = Math.round(+ftpIn.value);
    settings.ftp = v >= 50 && v <= 600 ? v : null;
    ftpIn.value = settings.ftp || '';
    saveSettings();
  });
  const maxHr = $('#setMaxHr');
  maxHr.value = settings.maxHr || '';
  maxHr.addEventListener('change', () => {
    const v = Math.round(+maxHr.value);
    settings.maxHr = v >= 100 && v <= 230 ? v : null;
    maxHr.value = settings.maxHr || '';
    if (maxHr.value === '' && +v) toast('Enter a max heart rate between 100 and 230 bpm, or leave it empty.', true);
    saveSettings();
    renderHrAlert(readInputs().hr);
  });
  rider.addEventListener('change', () => { settings.riderKg = U.shownToKg(+rider.value) || 75; massChanged(); });
  bike.addEventListener('change', () => { settings.bikeKg = U.shownToKg(+bike.value) || 9; massChanged(); });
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
  placeGhosts(0);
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
    if (state.test) runTestStep(src, input);
    else if (src) src.setGrade(trainerGradeFor(here.grade));

    const wall = Date.now();
    if (wall - ride.lastRecord >= 1000) {
      ride.lastRecord = wall;
      ride.powerSum += input.power;
      ride.powerCount++;
      ride.recorder.add({ t: wall, lat: here.lat, lon: here.lon, ele: here.ele, dist: ride.dist, power: input.power, cadence: input.cadence, hr: input.hr, speed: v });
      riderMarker.setLatLng([here.lat, here.lon]);
      placeGhosts(ride.elapsed);
      if (!map.getBounds().pad(-0.15).contains(riderMarker.getLatLng())) map.panTo(riderMarker.getLatLng());
    }
    profile.setGhosts(ghostProfileList(ride.elapsed));
    profile.setPosition(ride.dist, ride.dist >= route.total ? 0 : v, input.cadence ?? 0);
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
  $('#mSpeed').textContent = U.speedValue(v).toFixed(1);
  $('#mCad').textContent = input.cadence != null ? Math.round(input.cadence) : '–';
  $('#mHr').textContent = input.hr ?? '–';
  renderZones(src ? input.power : null, input.hr);
  renderHrAlert(input.hr);
  if (route) {
    const g = $('#mGrade');
    g.textContent = pct(here.grade);
    g.style.color = gradeColor(here.grade);
    const tg = src?.sentGrade;
    $('#mTrainerGrade').textContent = tg != null ? `${tg.toFixed(1)}%` : '–';
    $('#mAhead').textContent = pct(avgGradeBetween(route, ride.dist, ride.dist + U.aheadDistance()));
    $('#mDist').textContent = km(ride.dist);
    $('#mRemain').textContent = `${km(route.total - ride.dist)} to go`;
    $('#mClimb').textContent = elev(ride.climbed);
    $('#mClimbOf').textContent = `of ${elev(route.gain)}`;
    $('#mTime').textContent = clock(ride.moving);
    const avgV = ride.moving > 5 ? ride.dist / ride.moving : 0;
    $('#mEta').textContent = avgV > 0.5 ? `≈ ${clock((route.total - ride.dist) / avgV)} left` : 'moving time';
    $('#progressBar').style.width = `${(ride.dist / route.total) * 100}%`;
    renderGhostTiles();
    renderClimbBanner();
  }
}

// ---------- training zones on the power and heart-rate tiles ----------
function paintZone(tile, tag, zone) {
  tile.classList.toggle('zoned', !!zone);
  if (zone) { tile.style.setProperty('--zc', zone.color); tag.style.setProperty('--zc', zone.color); tag.textContent = `Z${zone.z} ${zone.name}`; }
  else tag.textContent = '';
}
function renderZones(power, hr) {
  paintZone($('#tPower'), $('#mPowerZone'), power != null ? powerZone(power, settings.ftp) : null);
  paintZone($('#tHr'), $('#mHrZone'), hrZone(hr, settings.maxHr));
}

// ---------- max heart-rate warning ----------
let hrAlertOn = false;

/** Pulsing heart while you ride above your max HR; it goes away once you're back below. */
function renderHrAlert(hr) {
  const max = settings.maxHr;
  const riding = ['countdown', 'riding', 'paused'].includes(state.ride?.status);
  if (!max || !riding || !hr) hrAlertOn = false;
  else if (hr > max) hrAlertOn = true;
  else if (hr < max) hrAlertOn = false; // exactly at max: keep the current state (no flicker)
  const el = $('#hrAlert');
  if (el.hidden === hrAlertOn) el.hidden = !hrAlertOn; // only touch the DOM on change, so the pop-in plays once
  $('#mHr').classList.toggle('over', hrAlertOn);
  if (!hrAlertOn) return;
  $('#hrNow').textContent = Math.round(hr);
  $('#hrMax').textContent = max;
  el.style.setProperty('--beat', `${(60 / Math.max(40, hr)).toFixed(3)}s`); // beats in time with you
}

// ---------- next-climb banner ----------
const LOOKAHEAD = 1500; // announce a climb this far ahead

function renderClimbBanner() {
  const el = $('#climbBanner');
  const ride = state.ride, route = state.route;
  const climbs = route?.climbs || [];
  if (!ride || !climbs.length) { el.hidden = true; return; }
  const d = ride.dist, now = performance.now();
  let icon = '⛰', title = '', sub = '', progress = 0, kind = '';

  const current = climbs.find((c) => d >= c.start && d < c.end);
  if (ride.onClimb && !current && d >= ride.onClimb.end) {
    ride.summit = { climb: ride.onClimb, until: now + 5000 }; // just crested
  }
  ride.onClimb = current || null;

  if (ride.summit && now < ride.summit.until) {
    const c = ride.summit.climb;
    icon = '🏁'; kind = 'summit';
    title = 'Summit!';
    sub = `${shortDist(c.length)} at ${pct(c.avg)} · +${elev(c.gain)} done`;
    progress = 1;
  } else if (current) {
    const toTop = current.end - d;
    const remain = (sampleAt(route, current.end).ele - sampleAt(route, d).ele) / Math.max(1, toTop);
    kind = 'on';
    title = `${shortDist(toTop)} to the top`;
    sub = `${pct(remain)} average to go · max ${pct(current.max)}`;
    progress = (d - current.start) / current.length;
  } else {
    const next = climbs.find((c) => c.start > d);
    if (!next) {
      kind = 'none';
      title = 'No more climbs';
      sub = 'Enjoy the run to the finish';
    } else if (next.start - d > LOOKAHEAD) {
      kind = 'far';
      title = `Next climb in ${shortDist(next.start - d)}`;
      sub = `${shortDist(next.length)} at ${pct(next.avg)} · +${elev(next.gain)}`;
    } else {
      kind = 'ahead';
      title = `Climb in ${shortDist(next.start - d)}`;
      sub = `${shortDist(next.length)} at ${pct(next.avg)} · max ${pct(next.max)} · +${elev(next.gain)}`;
      progress = 1 - (next.start - d) / LOOKAHEAD;
    }
  }
  el.hidden = false;
  el.dataset.kind = kind;
  $('#cbIcon').textContent = icon;
  $('#cbTitle').textContent = title;
  $('#cbSub').textContent = sub;
  $('#cbFill').style.width = `${Math.round(Math.max(0, Math.min(1, progress)) * 100)}%`;
}

function renderGhostTiles() {
  const ride = state.ride;
  if (!ride || !state.route) return;
  for (const s of activeGhosts()) {
    const tile = document.querySelector(`[data-gtile="${s.id}"]`);
    if (!tile) continue;
    const g = s.ghost, b = tile.querySelector('b'), sub = tile.querySelector('small');
    if (ride.status === 'ready') {
      b.textContent = '0:00';
      b.className = '';
      sub.textContent = `finishes in ${clock(g.total)}`;
      continue;
    }
    const gap = ride.elapsed - ghostTimeAt(g, ride.dist); // + = you are behind
    const apart = shortDist(Math.abs(ghostDistAt(g, ride.elapsed) - ride.dist));
    b.textContent = signedClock(gap);
    b.className = gap <= 0 ? 'ahead' : 'behind';
    const ghostDone = ride.elapsed >= g.total && ride.dist < state.route.total;
    sub.textContent = ghostDone ? `finished · ${shortDist(state.route.total - ride.dist)} to go` : `${gap <= 0 ? 'ahead' : 'behind'} by ${apart}`;
  }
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
  $('#btnStart').textContent = s === 'done' ? 'Ride again' : s === 'countdown' ? 'Cancel' : 'Start ride';
  updateStartButton();
  if (s === 'countdown') $('#btnStart').classList.remove('primary');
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
  if (state.ride.status === 'countdown') { cancelCountdown(); return; }
  if (state.ride.status === 'done') resetRide();
  startCountdown();
});

// ---------- 10-second countdown before the clock starts ----------
const COUNTDOWN_SECONDS = 10;
let countdownTimer = null;
let audioCtx = null;

/** Short beep for the last seconds (works because Start was a click). */
function beep(freq, ms) {
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = 'sine'; o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.25, audioCtx.currentTime + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + ms / 1000);
    o.connect(g).connect(audioCtx.destination);
    o.start(); o.stop(audioCtx.currentTime + ms / 1000 + 0.02);
  } catch { /* sound is optional */ }
}

/** Victory jingles: a rising arpeggio for a PR, a fanfare ending on a chord for the KOM. */
function jingle(kind) {
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    const t0 = audioCtx.currentTime + 0.05;
    const note = (freq, start, len, vol = 0.18) => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = 'triangle'; o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, t0 + start);
      g.gain.exponentialRampToValueAtTime(vol, t0 + start + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + start + len);
      o.connect(g).connect(audioCtx.destination);
      o.start(t0 + start); o.stop(t0 + start + len + 0.05);
    };
    if (kind === 'kom') {
      [[392, 0, 0.16], [523.25, 0.14, 0.16], [659.25, 0.28, 0.16], [783.99, 0.42, 0.26], [659.25, 0.68, 0.13], [783.99, 0.8, 0.13]]
        .forEach(([f, s, l]) => note(f, s, l));
      [1046.5, 1318.5, 1568].forEach((f) => note(f, 0.96, 1.1, 0.12)); // final chord
    } else {
      [[523.25, 0, 0.14], [659.25, 0.12, 0.14], [783.99, 0.24, 0.14], [1046.5, 0.36, 0.55]].forEach(([f, s, l]) => note(f, s, l));
    }
  } catch { /* sound is optional */ }
}

function showCountdown(text, sub, kind = '') {
  const el = $('#countdown');
  el.hidden = !text;
  if (!text) return;
  $('#cdNum').textContent = text;
  $('#cdSub').textContent = sub;
  el.dataset.kind = kind;
  // restart the pop animation for every new number
  const num = $('#cdNum');
  num.classList.remove('pop'); void num.offsetWidth; num.classList.add('pop');
}

function startCountdown() {
  const ride = state.ride;
  ride.status = 'countdown';
  try { audioCtx ||= new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch { /* optional */ }
  document.body.classList.add('hideSidebar');
  map.invalidateSize();
  keepAwake(true);
  updateControls();
  // let you spin up against the real starting gradient while waiting
  source()?.setGrade(trainerGradeFor(sampleAt(state.route, 0).grade));
  const end = performance.now() + COUNTDOWN_SECONDS * 1000;
  let shown = null;
  clearInterval(countdownTimer);
  const step = () => {
    if (state.ride !== ride || ride.status !== 'countdown') { clearInterval(countdownTimer); return; }
    const left = Math.ceil((end - performance.now()) / 1000);
    if (left > 0) {
      if (left !== shown) {
        shown = left;
        showCountdown(String(left), left > 3 ? 'Get ready · start pedalling' : 'Here we go…', left <= 3 ? 'final' : '');
        if (left <= 3) beep(660, 160);
      }
      return;
    }
    clearInterval(countdownTimer);
    beep(990, 420);
    showCountdown('GO!', '', 'go');
    setTimeout(() => { if (state.ride === ride && ride.status === 'riding') showCountdown(null); }, 900);
    beginRide();
  };
  step();
  countdownTimer = setInterval(step, 100);
}

function cancelCountdown() {
  clearInterval(countdownTimer);
  countdownTimer = null;
  showCountdown(null);
  if (state.ride?.status === 'countdown') state.ride.status = 'ready';
  source()?.setGrade(0);
  keepAwake(false);
  document.body.classList.remove('hideSidebar');
  updateControls();
}

function beginRide() {
  state.ride.status = 'riding';
  profile.setAnimating(true);
  startTicker();
  updateControls();
}

$('#btnPause').addEventListener('click', () => {
  const r = state.ride;
  r.status = r.status === 'paused' ? 'riding' : 'paused';
  profile.setAnimating(r.status === 'riding');
  if (r.status === 'paused') profile.setPosition(r.dist, 0, 0);
  if (r.status === 'paused') source()?.setGrade(0);
  updateControls();
});

$('#btnFinish').addEventListener('click', () => {
  if (confirm('Finish the ride now?')) finishRide(false);
});

function finishRide(completed) {
  const r = state.ride;
  r.status = 'done';
  profile.setAnimating(false);
  profile.setPosition(r.dist, 0, 0);
  r.completed = completed;
  source()?.setGrade(0);
  keepAwake(false);
  updateControls();
  const afterCelebration = () => {
    document.body.classList.remove('hideSidebar');
    map.invalidateSize();
    if (r.recorder.empty) { toast('Ride too short to save.'); return; }
    openSaveDialog();
  };
  if (state.test) {
    // FTP test: work out the result and celebrate it (pressing Finish is the normal end of a ramp test)
    r.ftpResult = state.test.result();
    if (!r.ftpResult) { toast('The test ended too early to work out an FTP. Give it another go when you\'re fresh!', true, 8000); afterCelebration(); return; }
    const wkg = (r.ftpResult.ftp / settings.riderKg).toFixed(1);
    const delta = settings.ftp ? r.ftpResult.ftp - settings.ftp : null;
    jingle(delta != null && delta <= 0 ? 'pr' : 'kom');
    celebrate($('.profileWrap'), {
      kind: 'pr', title: `Your FTP: ${r.ftpResult.ftp} W`,
      pills: [{ kind: 'pr', text: `${wkg} W/kg` }, ...(delta ? [{ kind: delta > 0 ? 'qom' : 'kom', text: `${delta > 0 ? '+' : ''}${delta} W vs. your current ${settings.ftp} W` }] : [])],
      sub: r.ftpResult.basis,
    }).then(afterCelebration);
    return;
  }
  const show = completed && celebrationFor(r);
  if (!show) { afterCelebration(); return; }
  jingle(show.kind);
  celebrate($('.profileWrap'), show).then(afterCelebration);
}

/** Celebration content when you beat your PR and/or the KOM / QOM ghosts, else null. */
function celebrationFor(r) {
  const won = {};
  for (const s of activeGhosts()) {
    if (s.id !== 'pr' && !isCrown(s.id)) continue;
    const gain = s.ghost.total - r.elapsed;
    if (gain > 0) won[s.id] = { gain, total: s.ghost.total };
  }
  const crowns = ['kom', 'qom'].filter((id) => won[id]);
  if (crowns.length) {
    const pills = crowns.map((id) => ({ kind: id, text: `${clock(won[id].gain)} faster than the ${id.toUpperCase()}` }));
    if (won.pr) pills.push({ kind: 'pr', text: `and a new PR by ${clock(won.pr.gain)}` });
    const title = crowns.length === 2 ? 'KOM & QOM times beaten!' : `${crowns[0].toUpperCase()} time beaten!`;
    const ref = crowns.map((id) => `${id.toUpperCase()} ${clock(won[id].total)}`).join(' · ');
    return { kind: 'kom', title, pills, sub: `${clock(r.elapsed)} · ${ref} · indoor ride` };
  }
  if (won.pr) {
    return { kind: 'pr', title: 'New PR!', pills: [{ kind: 'pr', text: `${clock(won.pr.gain)} faster than your best` }], sub: `${clock(r.elapsed)} · previous ${clock(won.pr.total)}` };
  }
  return null;
}

// ---------- save / upload ----------
function openSaveDialog() {
  const r = state.ride, route = state.route;
  const sum = r.recorder.summary();
  const summary = `${km(sum.distance)} in ${clock(sum.seconds)} · avg ${sum.avgPower} W · ${elev(r.climbed)} climbed${r.completed ? '' : ' (finished early)'}`;
  let resultHTML = '';
  let resultText = '';
  const raced = r.completed ? activeGhosts() : [];
  if (raced.length) {
    const lines = [], parts = [];
    for (const s of raced) {
      const g = s.ghost, who = GHOST_STYLE[s.id].name;
      const diff = r.elapsed - g.total; // negative = faster than the ghost
      const trophy = isCrown(s.id) ? '👑' : '🏆';
      lines.push(diff < 0
        ? `<span class="result ahead">${trophy} Faster than ${who} by ${clock(-diff)}!</span>`
        : `<span class="result behind">${clock(diff)} slower than ${who}</span>`);
      parts.push(`${who} ${clock(g.total)} (${diff < 0 ? `${clock(-diff)} faster` : `${clock(diff)} slower`})`);
    }
    resultHTML = `${lines.join('<br>')}<br><small>Your time: ${clock(r.elapsed)}</small><br>`;
    resultText = ` Ghost race: ${clock(r.elapsed)} vs. ${parts.join(', ')}.`;
  }
  $('#saveSummary').innerHTML = resultHTML + esc(summary);
  $('#saveName').value = `${route.name} — indoor`;
  // FTP test: offer to save the new FTP; no map (the "road" is virtual)
  const fr = route.meta?.kind === 'test' ? r.ftpResult : null;
  $('#ftpResult').hidden = !fr;
  $('#saveGps').checked = route.meta?.kind !== 'test';
  $('#saveGps').disabled = route.meta?.kind === 'test';
  if (fr) {
    $('#ftpResultText').textContent = `FTP ${fr.ftp} W (${(fr.ftp / settings.riderKg).toFixed(1)} W/kg) · ${fr.basis}`;
    $('#btnUseFtp').disabled = false;
    $('#btnUseFtp').textContent = settings.ftp === fr.ftp ? 'Saved as your FTP' : 'Use as my FTP';
    resultText = ` FTP test result: ${fr.ftp} W (${fr.basis}).`;
    $('#saveName').value = `${route.name} — ${fr.ftp} W`;
  }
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
$('#btnUseFtp').addEventListener('click', () => {
  const fr = state.ride?.ftpResult;
  if (!fr) return;
  settings.ftp = fr.ftp;
  saveSettings();
  $('#setFtp').value = fr.ftp;
  $('#btnUseFtp').textContent = 'Saved as your FTP';
  toast(`FTP set to ${fr.ftp} W — power zones updated.`);
});
$('#btnDiscard').addEventListener('click', () => {
  if (confirm('Discard this ride? It will not be saved anywhere.')) { $('#saveDialog').close(); resetRide(); }
});
$('#btnDownload').addEventListener('click', () => {
  const fit = buildFIT(state.ride.recorder.samples, { includeGps: $('#saveGps').checked });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([fit], { type: 'application/octet-stream' }));
  a.download = `${$('#saveName').value.replace(/[^\w\- ]+/g, '').replace(/\s+/g, ' ').trim() || 'ride'}.fit`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});
$('#btnUpload').addEventListener('click', async () => {
  const btn = $('#btnUpload');
  btn.disabled = true;
  const meta = { name: $('#saveName').value, description: $('#saveDesc').value };
  const withMap = $('#saveGps').checked;
  const status = (s) => saveStatus(esc(s));
  try {
    let id, mapShown = false;
    try {
      // FIT marks the ride as a virtual ride inside the file → Strava shows the map
      // and never treats it as an outdoor ride. No "indoor" flag, which would hide the map.
      const fit = buildFIT(state.ride.recorder.samples, { includeGps: withMap });
      id = await strava.upload(fit, { ...meta, dataType: 'fit', trainer: !withMap }, status);
      mapShown = withMap;
    } catch (fitErr) {
      if (/rate limit|refused access|duplicate/i.test(fitErr.message)) throw fitErr;
      // Backup: the previous method (TCX, marked indoor → saved, but without map)
      status('Trying the backup upload format (without map)…');
      const tcx = state.ride.recorder.toTCX({ includeGps: withMap });
      id = await strava.upload(tcx, { ...meta, dataType: 'tcx', trainer: true }, status);
    }
    saveStatus('Marking as virtual ride…');
    try {
      await strava.updateActivity(id, { sport_type: 'VirtualRide', hide_from_home: $('#saveHide').checked, ...(mapShown ? {} : { trainer: true }) });
    } catch { /* upload still succeeded */ }
    saveStatus(`Uploaded${mapShown ? ' with map' : ''}! <a href="https://www.strava.com/activities/${encodeURIComponent(id)}" target="_blank" rel="noopener">Open on Strava ↗</a>`, 'ok');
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
  if (e.target.matches?.('input, textarea')) return;
  if (state.sim.connected && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    state.sim.power = Math.max(0, Math.min(1500, state.sim.power + (e.key === 'ArrowUp' ? 10 : -10)));
    $('#simPower').value = state.sim.power;
    $('#simOut').textContent = `${state.sim.power} W`;
  }
  if (e.key === 'Escape' && state.ride?.status === 'countdown') { cancelCountdown(); return; }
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
  applyView();
  // tick even when not riding, so live power/HR show before the start
  setInterval(() => { if (!ticker && state.ride) renderDash(readInputs(), sampleAt(state.route, state.ride.dist)); }, 500);
})();
