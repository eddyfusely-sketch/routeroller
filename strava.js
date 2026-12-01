// Strava OAuth + API, called directly from the browser (Strava allows CORS).
// Credentials and tokens live in this browser's localStorage only.

const AUTH_URL = 'https://www.strava.com/oauth/authorize';
const TOKEN_URL = 'https://www.strava.com/oauth/token';
const API = 'https://www.strava.com/api/v3';
const LS_KEY = 'rr.strava';
const SCOPES = 'read,read_all,activity:read_all,activity:write';

function load() {
  try { return JSON.parse(localStorage.getItem(LS_KEY)) || {}; } catch { return {}; }
}
function save(s) {
  try { localStorage.setItem(LS_KEY, JSON.stringify(s)); } catch { /* storage blocked */ }
}

function normalizeStreams(res) {
  const out = {};
  if (Array.isArray(res)) res.forEach((s) => { out[s.type] = s.data; });
  else for (const k of Object.keys(res || {})) out[k] = res[k].data;
  return out;
}

let refreshing = null;

export const strava = {
  get state() { return load(); },
  hasCredentials() { const s = load(); return !!(s.clientId && s.clientSecret); },
  isConnected() { return !!load().refreshToken; },
  canUpload() { return (load().scope || '').includes('activity:write'); },
  athlete() { return load().athlete || null; },
  redirectUri() { return location.origin + location.pathname; },

  setCredentials(clientId, clientSecret) {
    const s = load();
    s.clientId = String(clientId).trim();
    s.clientSecret = String(clientSecret).trim();
    save(s);
  },

  forgetCredentials() { save({}); },

  authorize() {
    const s = load();
    const nonce = Math.random().toString(36).slice(2);
    try { sessionStorage.setItem('rr.oauthState', nonce); } catch { /* ignore */ }
    const q = new URLSearchParams({
      client_id: s.clientId,
      redirect_uri: this.redirectUri(),
      response_type: 'code',
      approval_prompt: 'auto',
      scope: SCOPES,
      state: nonce,
    });
    location.href = `${AUTH_URL}?${q}`;
  },

  /** Call on page load. Returns true if we just finished an OAuth redirect. */
  async handleRedirect() {
    const p = new URLSearchParams(location.search);
    if (!p.has('code') && !p.has('error')) return false;
    history.replaceState(null, '', location.pathname);
    if (p.get('error')) throw new Error(`Strava authorization was cancelled (${p.get('error')}).`);
    let expected = null;
    try { expected = sessionStorage.getItem('rr.oauthState'); } catch { /* ignore */ }
    if (expected && p.get('state') !== expected) throw new Error('Strava login state mismatch — please try again.');
    const s = load();
    const tok = await this._tokenRequest({
      client_id: s.clientId,
      client_secret: s.clientSecret,
      code: p.get('code'),
      grant_type: 'authorization_code',
    });
    Object.assign(s, {
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      expiresAt: tok.expires_at,
      athlete: tok.athlete ? { id: tok.athlete.id, firstname: tok.athlete.firstname, lastname: tok.athlete.lastname } : null,
      scope: p.get('scope') || '',
    });
    save(s);
    return true;
  },

  async _tokenRequest(params) {
    const res = await fetch(TOKEN_URL, { method: 'POST', body: new URLSearchParams(params) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = body.message || res.statusText;
      throw new Error(`Strava token request failed: ${detail}. Check your Client ID and Secret.`);
    }
    return body;
  },

  async token() {
    const s = load();
    if (!s.refreshToken) throw new Error('Not connected to Strava.');
    if (s.accessToken && s.expiresAt - 120 > Date.now() / 1000) return s.accessToken;
    if (!refreshing) {
      refreshing = this._tokenRequest({
        client_id: s.clientId,
        client_secret: s.clientSecret,
        refresh_token: s.refreshToken,
        grant_type: 'refresh_token',
      }).then((tok) => {
        const cur = load();
        Object.assign(cur, { accessToken: tok.access_token, refreshToken: tok.refresh_token, expiresAt: tok.expires_at });
        save(cur);
        return tok.access_token;
      }).finally(() => { refreshing = null; });
    }
    return refreshing;
  },

  async api(path, opts = {}) {
    const token = await this.token();
    const res = await fetch(API + path, {
      ...opts,
      headers: { Authorization: `Bearer ${token}`, ...(opts.headers || {}) },
    });
    if (res.status === 429) throw new Error('Strava rate limit reached — wait 15 minutes and try again.');
    if (res.status === 401) throw new Error('Strava refused access (401). Try disconnecting and connecting again.');
    if (res.status === 404) throw new Error('Not found on Strava (or not visible to your account).');
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`Strava API error ${res.status}: ${body?.message || res.statusText}`);
    return body;
  },

  async disconnect() {
    const s = load();
    try {
      if (s.accessToken) await fetch('https://www.strava.com/oauth/deauthorize', { method: 'POST', body: new URLSearchParams({ access_token: s.accessToken }) });
    } catch { /* best effort */ }
    save({ clientId: s.clientId, clientSecret: s.clientSecret });
  },

  // ---- lists ----
  starredSegments() { return this.api('/segments/starred?per_page=100'); },
  routes() { return this.api(`/athletes/${load().athlete?.id}/routes?per_page=100`); },
  activities() { return this.api('/athlete/activities?per_page=60'); },

  // ---- details + streams ----
  segment(id) { return this.api(`/segments/${id}`); },
  route(id) { return this.api(`/routes/${id}`); },
  activity(id) { return this.api(`/activities/${id}`); },
  async segmentStreams(id) {
    return normalizeStreams(await this.api(`/segments/${id}/streams?keys=latlng,distance,altitude&key_by_type=true`));
  },
  async routeStreams(id) {
    return normalizeStreams(await this.api(`/routes/${id}/streams`));
  },
  async activityStreams(id) {
    return normalizeStreams(await this.api(`/activities/${id}/streams?keys=latlng,distance,altitude,time&key_by_type=true`));
  },

  // ---- ghost rider data ----
  activityWithEfforts(id) { return this.api(`/activities/${id}?include_all_efforts=true`); },
  segmentEfforts(segmentId) { return this.api(`/segment_efforts?segment_id=${segmentId}&per_page=200`); },
  async timeDistanceStreams(activityId) {
    return normalizeStreams(await this.api(`/activities/${activityId}/streams?keys=time,distance&key_by_type=true`));
  },

  // ---- upload ----
  /** Upload a ride file. dataType 'fit' (binary Uint8Array) or 'tcx' (string). */
  async upload(fileData, { name, description, dataType = 'tcx', trainer = true }, onStatus = () => {}) {
    const fd = new FormData();
    const mime = dataType === 'fit' ? 'application/octet-stream' : 'application/xml';
    fd.append('file', new Blob([fileData], { type: mime }), `ride.${dataType}`);
    fd.append('data_type', dataType);
    fd.append('name', name);
    fd.append('description', description || '');
    if (trainer) fd.append('trainer', '1');
    fd.append('external_id', `routeroller-${Date.now()}.${dataType}`);
    onStatus('Uploading…');
    let up = await this.api('/uploads', { method: 'POST', body: fd });
    const id = up.id_str || up.id;
    for (let i = 0; i < 40 && !up.activity_id && !up.error; i++) {
      onStatus(up.status || 'Processing…');
      await new Promise((r) => setTimeout(r, 2000));
      up = await this.api(`/uploads/${id}`);
    }
    if (up.error) throw new Error(`Strava rejected the upload: ${up.error}`);
    if (!up.activity_id) throw new Error('Strava is still processing the upload — check your Strava feed in a minute.');
    return up.activity_id;
  },

  updateActivity(id, fields) {
    return this.api(`/activities/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(fields),
    });
  },
};
