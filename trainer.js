// Smart trainer control over Bluetooth: FTMS (Fitness Machine Service), or
// Tacx "FE-C over Bluetooth" for Tacx trainers without FTMS. Plus a heart-rate
// strap and a keyboard-driven simulator for testing.

// Full 128-bit UUID strings: Bluefy (iPad) can't parse the short numeric form in some places.
const uuid16 = (n) => `0000${n.toString(16).padStart(4, '0')}-0000-1000-8000-00805f9b34fb`;
const FTMS = uuid16(0x1826);
const INDOOR_BIKE_DATA = uuid16(0x2ad2);
const CONTROL_POINT = uuid16(0x2ad9);
const HR_SERVICE = 0x180d;
const HR_MEASUREMENT = 0x2a37;

// Simulation parameters sent alongside the grade
const CRR = 40; // rolling resistance 0.0040 (resolution 0.0001)
const CW = 51;  // wind resistance coefficient 0.51 kg/m (resolution 0.01)

const OP = { REQUEST_CONTROL: 0x00, RESET: 0x01, TARGET_POWER: 0x05, START: 0x07, SIM_PARAMS: 0x11, RESPONSE: 0x80 };
const RESULT_TEXT = { 2: 'not supported', 3: 'invalid parameter', 4: 'operation failed', 5: 'control not permitted' };

export const bluetoothAvailable = () => typeof navigator !== 'undefined' && !!navigator.bluetooth;

// ---- Tacx FE-C over Bluetooth: ANT+ FE-C data pages wrapped in ANT messages ----
const TACX_FEC = '6e40fec1-b5a3-f393-e0a9-e50e24dcca9e';
const TACX_FEC_READ = '6e40fec2-b5a3-f393-e0a9-e50e24dcca9e';
const TACX_FEC_WRITE = '6e40fec3-b5a3-f393-e0a9-e50e24dcca9e';
const FEC_CRR = 80; // rolling resistance 0.004 (resolution 0.00005)
const FEC_CW = 51;  // wind resistance coefficient 0.51 kg/m (resolution 0.01)

/** Wrap an 8-byte FE-C page as an ANT "acknowledged data" message on channel 5, with XOR checksum. */
export function fecFrame(page) {
  const msg = [0xa4, 0x09, 0x4f, 0x05, ...page];
  msg.push(msg.reduce((a, b) => a ^ b, 0));
  return new Uint8Array(msg);
}

/** FE-C page 51 "Track resistance": grade in 0.01 % with a −200 % offset, plus rolling resistance. */
export function fecTrackResistance(gradePct) {
  const raw = Math.max(0, Math.min(40000, Math.round((gradePct + 200) * 100)));
  return [0x33, 0xff, 0xff, 0xff, 0xff, raw & 0xff, (raw >> 8) & 0xff, FEC_CRR];
}

/** FE-C page 49 "Target power" (ERG): watts in 0.25 W units. */
export function fecTargetPower(watts) {
  const raw = Math.max(0, Math.min(16000, Math.round(watts * 4)));
  return [0x31, 0xff, 0xff, 0xff, 0xff, 0xff, raw & 0xff, (raw >> 8) & 0xff];
}

/** FE-C page 50 "Wind resistance": air drag coefficient, no wind, no drafting. */
export const fecWindResistance = () => [0x32, 0xff, 0xff, 0xff, 0xff, FEC_CW, 127, 100];

/** Read an incoming FE-C message (page 16 general data or page 25 trainer data). */
export function parseFecMessage(dv) {
  let o;
  if (dv.byteLength >= 12 && dv.getUint8(0) === 0xa4) {
    if (![0x4e, 0x4f].includes(dv.getUint8(2))) return null;
    o = 4;
  } else if (dv.byteLength === 8) {
    o = 0;
  } else {
    return null;
  }
  const b = (i) => dv.getUint8(o + i);
  const r = {};
  if (b(0) === 0x10) {                         // page 16: general FE data
    const speed = b(4) | (b(5) << 8);           // 0.001 m/s
    if (speed !== 0xffff) r.speed = speed * 0.0036; // km/h
    if (b(6) !== 0xff && b(6) > 0) r.hr = b(6);
  } else if (b(0) === 0x19) {                  // page 25: specific trainer data
    if (b(2) !== 0xff) r.cadence = b(2);
    const power = b(5) | ((b(6) & 0x0f) << 8); // 12-bit instantaneous power
    if (power !== 0xfff) r.power = power;
  } else {
    return null;
  }
  return r;
}

export function parseIndoorBikeData(dv) {
  const flags = dv.getUint16(0, true);
  let o = 2;
  const r = {};
  if (!(flags & 0x0001)) { r.speed = dv.getUint16(o, true) / 100; o += 2; } // km/h
  if (flags & 0x0002) o += 2;                                                // avg speed
  if (flags & 0x0004) { r.cadence = dv.getUint16(o, true) / 2; o += 2; }     // rpm
  if (flags & 0x0008) o += 2;                                                // avg cadence
  if (flags & 0x0010) o += 3;                                                // total distance
  if (flags & 0x0020) o += 2;                                                // resistance level
  if (flags & 0x0040) { r.power = dv.getInt16(o, true); o += 2; }            // W
  if (flags & 0x0080) o += 2;                                                // avg power
  if (flags & 0x0100) o += 5;                                                // energy
  if (flags & 0x0200) { r.hr = dv.getUint8(o); o += 1; }                     // bpm
  return r;
}

class BleDevice extends EventTarget {
  constructor() {
    super();
    this.device = null;
    this.connected = false;
    this.name = '';
    this.lastDataAt = 0;
    this._manualDisconnect = false;
  }

  get fresh() { return this.connected && performance.now() - this.lastDataAt < 3000; }

  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  async _onDisconnect() {
    this.connected = false;
    this._emit('status', 'disconnected');
    if (this._manualDisconnect) return;
    for (let attempt = 1; attempt <= 5; attempt++) {
      this._emit('status', `reconnecting (${attempt}/5)…`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
      try {
        await this._setup();
        return;
      } catch { /* try again */ }
    }
    this._emit('status', 'lost connection');
  }

  async disconnect() {
    this._manualDisconnect = true;
    try { this.device?.gatt?.disconnect(); } catch { /* ignore */ }
    this.connected = false;
    this._emit('status', 'disconnected');
  }
}

export class SmartTrainer extends BleDevice {
  constructor() {
    super();
    this.data = {};
    this.cp = null;
    this._queue = Promise.resolve();
    this._pending = null;
    this._wantedGrade = null;
    this._sentGrade = null;
    this._sentKey = null;
    this._lastSendAt = 0;
    this._sending = false;
    this._pumpTimer = null;
  }

  /** mode: 'auto' (FTMS, else Tacx FE-C), 'ftms' or 'fec'. */
  async connect(mode = 'auto') {
    this.mode = mode;
    // Some browsers (e.g. Bluefy on iPad) reject certain search options before showing the
    // device list. Try the richest search first, then simpler ones, ending with the plain
    // FTMS search that works everywhere.
    const all = { acceptAllDevices: true, optionalServices: [FTMS, TACX_FEC] };
    const searches = {
      auto: [
        { filters: [{ services: [FTMS] }, { services: [TACX_FEC] }], optionalServices: [FTMS, TACX_FEC] },
        all, // if the browser won't take the search above, list everything nearby instead
        { filters: [{ services: [0x1826] }] }, // last resort: the original, simplest search
      ],
      ftms: [
        { filters: [{ services: [FTMS] }] },
        { filters: [{ services: [0x1826] }] },
      ],
      fec: [
        { filters: [{ services: [TACX_FEC] }], optionalServices: [FTMS] },
        { filters: [{ namePrefix: 'Tacx' }], optionalServices: [TACX_FEC, FTMS] },
        all,
      ],
      all: [all],
    }[mode] || [{ filters: [{ services: [FTMS] }] }];
    let lastErr;
    this.device = null;
    for (const options of searches) {
      try {
        this.device = await navigator.bluetooth.requestDevice(options);
        break;
      } catch (e) {
        // NotFoundError = the list was shown and you cancelled / nothing found: stop here.
        if (e.name === 'NotFoundError') throw e;
        lastErr = e; // the browser refused this search itself: try the next, simpler one
      }
    }
    if (!this.device) {
      const err = new Error(`the browser couldn't open the device list (${lastErr?.name || 'Error'}: ${lastErr?.message || 'unknown'})`);
      err.name = 'SearchError';
      throw err;
    }
    this.name = this.device.name || 'Smart trainer';
    this._manualDisconnect = false;
    this.device.addEventListener('gattserverdisconnected', () => this._onDisconnect());
    await this._setup();
  }

  get protocolLabel() { return this.protocol === 'fec' ? 'FE-C' : this.protocol === 'ftms' ? 'FTMS' : ''; }

  /** Open the Bluetooth link, retrying: trainers often refuse the first attempt right after waking up. */
  async _gattConnect(attempts = 3) {
    let lastErr;
    for (let i = 1; i <= attempts; i++) {
      try {
        return await this.device.gatt.connect();
      } catch (e) {
        lastErr = e;
        if (i < attempts) {
          this._emit('status', `connecting… (try ${i + 1}/${attempts})`);
          try { this.device.gatt.disconnect(); } catch { /* ignore */ }
          await new Promise((r) => setTimeout(r, 1500 * i));
        }
      }
    }
    throw lastErr;
  }

  async _setup() {
    this._emit('status', 'connecting…');
    const server = await this._gattConnect();
    let ftms = null;
    if (this.mode !== 'fec') {
      try { ftms = await server.getPrimaryService(FTMS); } catch { /* not offered */ }
    }
    if (ftms) return this._setupFtms(ftms);
    if (this.mode === 'ftms') throw new Error("this trainer doesn't offer FTMS. Try Auto or Tacx FE-C under Trainer protocol");
    let fec;
    try { fec = await server.getPrimaryService(TACX_FEC); } catch {
      throw new Error(this.mode === 'fec'
        ? "this trainer doesn't offer Tacx FE-C over Bluetooth. Try Auto or FTMS under Trainer protocol"
        : 'this trainer supports neither FTMS nor Tacx FE-C over Bluetooth. A firmware update may help');
    }
    return this._setupFec(fec);
  }

  async _setupFec(svc) {
    this.protocol = 'fec';
    const rd = await svc.getCharacteristic(TACX_FEC_READ);
    rd.addEventListener('characteristicvaluechanged', (e) => {
      const r = parseFecMessage(e.target.value);
      if (!r) return;
      Object.assign(this.data, r);
      this.lastDataAt = performance.now();
      this._emit('data', this.data);
    });
    await rd.startNotifications();
    this.fecWrite = await svc.getCharacteristic(TACX_FEC_WRITE);
    // FE-C has no "request control" step: the trainer follows whoever sends pages.
    this.connected = true;
    this._sentGrade = null;
    this._sentKey = null;
    this.hasControl = true;
    try { await this._fecSend(fecWindResistance()); } catch { /* optional */ }
    this._emit('status', 'connected');
    if (this._wantedGrade != null) this._pump();
  }

  /** Send one FE-C page, serialized with other writes. */
  _fecSend(page) {
    const buf = fecFrame(page), ch = this.fecWrite;
    const run = () => (ch.writeValue ? ch.writeValue(buf) : ch.writeValueWithResponse(buf));
    const p = this._queue.then(run, run);
    this._queue = p.catch(() => {});
    return p;
  }

  async _setupFtms(svc) {
    this.protocol = 'ftms';
    const ibd = await svc.getCharacteristic(INDOOR_BIKE_DATA);
    ibd.addEventListener('characteristicvaluechanged', (e) => {
      Object.assign(this.data, parseIndoorBikeData(e.target.value));
      this.lastDataAt = performance.now();
      this._emit('data', this.data);
    });
    await ibd.startNotifications();

    this.cp = await svc.getCharacteristic(CONTROL_POINT);
    this.cp.addEventListener('characteristicvaluechanged', (e) => this._onControlResponse(e.target.value));
    await this.cp.startNotifications();

    // Power/cadence are flowing now, so count as connected even if control fails.
    this.connected = true;
    this._sentGrade = null;
    this._sentKey = null;
    this.hasControl = false;
    try {
      await this._takeControl();
      this._emit('status', 'connected');
    } catch (e) {
      this._emit('status', 'connected · no resistance control yet');
      this._warn(`${this.name} is connected, but didn't hand over resistance control (${e.message}). Make sure Zwift and other trainer apps are closed. RouteRoller will keep retrying.`);
    }
    if (this._wantedGrade != null) this._pump();
  }

  async _takeControl() {
    this._lastControlTry = performance.now();
    await this._command([OP.REQUEST_CONTROL], 'request control');
    this.hasControl = true;
    try { await this._command([OP.START], 'start'); } catch { /* some trainers don't need it */ }
  }

  /** Show a warning, but not the same one more than every 20 s. */
  _warn(msg) {
    const now = performance.now();
    if (msg === this._lastWarn && now - this._lastWarnAt < 20000) return;
    this._lastWarn = msg;
    this._lastWarnAt = now;
    this._emit('warning', msg);
  }

  _onControlResponse(dv) {
    if (dv.byteLength < 3 || dv.getUint8(0) !== OP.RESPONSE) return;
    const op = dv.getUint8(1), code = dv.getUint8(2);
    if (this._pending && this._pending.opcode === op) this._pending.done(code);
  }

  /** Write one control-point command and wait for the trainer's indication. Serialized. */
  _command(bytes, label) {
    const run = () => new Promise((resolve, reject) => {
      const opcode = bytes[0];
      const timer = setTimeout(() => { this._pending = null; reject(new Error(`Trainer did not answer "${label}"`)); }, 3000);
      this._pending = {
        opcode,
        done: (code) => {
          clearTimeout(timer);
          this._pending = null;
          if (code === 1) resolve();
          else reject(new Error(`Trainer refused "${label}" (${RESULT_TEXT[code] || `code ${code}`})`));
        },
      };
      const buf = new Uint8Array(bytes);
      const write = this.cp.writeValueWithResponse ? this.cp.writeValueWithResponse(buf) : this.cp.writeValue(buf);
      write.catch((err) => { clearTimeout(timer); this._pending = null; reject(err); });
    });
    const p = this._queue.then(run, run);
    this._queue = p.catch(() => {});
    return p;
  }

  /** Set simulated gradient in percent (e.g. 6.5 for 6.5 %). Throttled to ~1 Hz. */
  setGrade(pct) {
    this._ergWatts = null; // back to simulation (gradient) mode
    this._wantedGrade = pct;
    this._pump();
  }

  /** ERG mode: the trainer holds this power whatever your cadence (used by the FTP ramp test). */
  setTargetPower(watts) {
    this._ergWatts = Math.max(0, Math.min(2000, Math.round(watts)));
    this._pump();
  }

  async _pump() {
    const erg = this._ergWatts != null;
    if (this._sending || !this.connected || (!erg && this._wantedGrade == null)) return;
    const g = erg ? 0 : Math.max(-32768, Math.min(32767, Math.round(this._wantedGrade * 100)));
    const key = erg ? `P${this._ergWatts}` : `G${g}`;
    if (key === this._sentKey && this.hasControl) return;
    const now = performance.now();
    const wait = Math.max(
      1000 - (now - this._lastSendAt),
      this.hasControl ? 0 : 5000 - (now - (this._lastControlTry || 0)), // retry control every 5 s
    );
    if (wait > 0) {
      clearTimeout(this._pumpTimer);
      this._pumpTimer = setTimeout(() => this._pump(), wait);
      return;
    }
    this._sending = true;
    this._lastSendAt = now;
    try {
      if (!this.hasControl) {
        await this._takeControl();
        this._emit('status', 'connected');
      }
      if (erg) {
        const w = this._ergWatts;
        if (this.protocol === 'fec') await this._fecSend(fecTargetPower(w));
        else await this._command([OP.TARGET_POWER, w & 0xff, (w >> 8) & 0xff], 'set target power');
        this._sentKey = key;
        this._sentGrade = null;
        this._emit('power-target', w);
      } else {
        if (this.protocol === 'fec') await this._fecSend(fecTrackResistance(g / 100));
        else await this._command([OP.SIM_PARAMS, 0, 0, g & 0xff, (g >> 8) & 0xff, CRR, CW], 'set grade');
        this._sentKey = key;
        this._sentGrade = g;
        this._emit('grade', g / 100);
      }
    } catch (e) {
      if (this.hasControl) this._warn(e.message);
    } finally {
      this._sending = false;
    }
    if (this.connected) this._pump();
  }

  get sentGrade() { return this._sentGrade == null ? null : this._sentGrade / 100; }

  async disconnect() {
    this._manualDisconnect = true;
    clearTimeout(this._pumpTimer);
    if (this.connected && this.protocol === 'ftms') {
      try { await this._command([OP.RESET], 'release control'); } catch { /* ignore */ }
    }
    await super.disconnect();
  }
}

export class HeartRateMonitor extends BleDevice {
  constructor() { super(); this.bpm = null; }

  async connect() {
    this.device = await navigator.bluetooth.requestDevice({ filters: [{ services: [HR_SERVICE] }] });
    this.name = this.device.name || 'Heart-rate monitor';
    this._manualDisconnect = false;
    this.device.addEventListener('gattserverdisconnected', () => this._onDisconnect());
    await this._setup();
  }

  async _setup() {
    this._emit('status', 'connecting…');
    const server = await this.device.gatt.connect();
    const svc = await server.getPrimaryService(HR_SERVICE);
    const ch = await svc.getCharacteristic(HR_MEASUREMENT);
    ch.addEventListener('characteristicvaluechanged', (e) => {
      const dv = e.target.value;
      const flags = dv.getUint8(0);
      this.bpm = flags & 1 ? dv.getUint16(1, true) : dv.getUint8(1);
      this.lastDataAt = performance.now();
      this._emit('data', this.bpm);
    });
    await ch.startNotifications();
    this.connected = true;
    this._emit('status', 'connected');
  }
}

/** Stand-in trainer for testing without hardware: arrow keys / slider set power. */
export class SimulatedTrainer extends EventTarget {
  constructor() {
    super();
    this.name = 'Simulator';
    this.connected = false;
    this.power = 180;
    this.grade = 0;
  }
  get fresh() { return this.connected; }
  get lastDataAt() { return performance.now(); }
  get data() {
    const pedaling = this.power > 0;
    return {
      power: this.power,
      cadence: pedaling ? Math.round(88 - this.grade * 1.5 + (Math.random() * 4 - 2)) : 0,
      hr: pedaling ? Math.round(95 + this.power * 0.28) : null,
    };
  }
  get sentGrade() { return this.connected ? this.grade : null; }
  async connect() { this.connected = true; this.dispatchEvent(new CustomEvent('status', { detail: 'connected' })); }
  async disconnect() { this.connected = false; this.dispatchEvent(new CustomEvent('status', { detail: 'disconnected' })); }
  setGrade(pct) { this.grade = Math.round(pct * 100) / 100; this.ergWatts = null; }
  /** ERG: the simulated rider simply holds the target (use Finish to end a ramp test). */
  setTargetPower(watts) {
    this.ergWatts = Math.round(watts);
    this.power = this.ergWatts;
    this.grade = 0;
    this.dispatchEvent(new CustomEvent('erg', { detail: this.ergWatts }));
  }
}
