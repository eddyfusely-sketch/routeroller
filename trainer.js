// Smart trainer control over Bluetooth FTMS (Fitness Machine Service),
// a heart-rate strap, and a keyboard-driven simulator for testing.

const FTMS = 0x1826;
const INDOOR_BIKE_DATA = 0x2ad2;
const CONTROL_POINT = 0x2ad9;
const HR_SERVICE = 0x180d;
const HR_MEASUREMENT = 0x2a37;

// Simulation parameters sent alongside the grade
const CRR = 40; // rolling resistance 0.0040 (resolution 0.0001)
const CW = 51;  // wind resistance coefficient 0.51 kg/m (resolution 0.01)

const OP = { REQUEST_CONTROL: 0x00, RESET: 0x01, START: 0x07, SIM_PARAMS: 0x11, RESPONSE: 0x80 };
const RESULT_TEXT = { 2: 'not supported', 3: 'invalid parameter', 4: 'operation failed', 5: 'control not permitted' };

export const bluetoothAvailable = () => typeof navigator !== 'undefined' && !!navigator.bluetooth;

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
    this._lastSendAt = 0;
    this._sending = false;
    this._pumpTimer = null;
  }

  async connect() {
    this.device = await navigator.bluetooth.requestDevice({ filters: [{ services: [FTMS] }] });
    this.name = this.device.name || 'Smart trainer';
    this._manualDisconnect = false;
    this.device.addEventListener('gattserverdisconnected', () => this._onDisconnect());
    await this._setup();
  }

  async _setup() {
    this._emit('status', 'connecting…');
    const server = await this.device.gatt.connect();
    const svc = await server.getPrimaryService(FTMS);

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
    this._wantedGrade = pct;
    this._pump();
  }

  async _pump() {
    if (this._sending || !this.connected || this._wantedGrade == null) return;
    const g = Math.max(-32768, Math.min(32767, Math.round(this._wantedGrade * 100)));
    if (g === this._sentGrade && this.hasControl) return;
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
      await this._command([OP.SIM_PARAMS, 0, 0, g & 0xff, (g >> 8) & 0xff, CRR, CW], 'set grade');
      this._sentGrade = g;
      this._emit('grade', g / 100);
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
    if (this.connected) {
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
  setGrade(pct) { this.grade = Math.round(pct * 100) / 100; }
}
