// Minimal FIT activity encoder. FIT lets us mark the ride as a *virtual ride*
// (sport = cycling, sub_sport = virtual_activity) inside the file itself, so
// Strava imports it as a Virtual Ride with its map, like Zwift rides.

const FIT_EPOCH = 631065600; // 1989-12-31T00:00:00Z in Unix seconds
const SEMICIRCLES = 2 ** 31 / 180;

// base types
const ENUM = 0x00, UINT8 = 0x02, SINT16 = 0x83, UINT16 = 0x84, SINT32 = 0x85, UINT32 = 0x86, UINT32Z = 0x8c;
const SIZE = { [ENUM]: 1, [UINT8]: 1, [SINT16]: 2, [UINT16]: 2, [SINT32]: 4, [UINT32]: 4, [UINT32Z]: 4 };
const INVALID = { [ENUM]: 0xff, [UINT8]: 0xff, [SINT16]: 0x7fff, [UINT16]: 0xffff, [SINT32]: 0x7fffffff, [UINT32]: 0xffffffff, [UINT32Z]: 0 };

const SPORT_CYCLING = 2;
const SUB_SPORT_VIRTUAL = 58;

const CRC_TABLE = [0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401, 0xa001, 0x6c00, 0x7800, 0xb401, 0x5000, 0x9c01, 0x8801, 0x4400];
export function fitCrc(bytes, start = 0, end = bytes.length, crc = 0) {
  for (let i = start; i < end; i++) {
    const b = bytes[i];
    let tmp = CRC_TABLE[crc & 0xf];
    crc = ((crc >> 4) & 0x0fff) ^ tmp ^ CRC_TABLE[b & 0xf];
    tmp = CRC_TABLE[crc & 0xf];
    crc = ((crc >> 4) & 0x0fff) ^ tmp ^ CRC_TABLE[(b >> 4) & 0xf];
  }
  return crc;
}

// Message layouts: [fieldNumber, baseType, name]
const MESSAGES = {
  file_id: { num: 0, local: 0, fields: [[0, ENUM, 'type'], [1, UINT16, 'manufacturer'], [2, UINT16, 'product'], [3, UINT32Z, 'serial'], [4, UINT32, 'time_created']] },
  sport: { num: 12, local: 1, fields: [[0, ENUM, 'sport'], [1, ENUM, 'sub_sport']] },
  event: { num: 21, local: 2, fields: [[253, UINT32, 'timestamp'], [0, ENUM, 'event'], [1, ENUM, 'event_type']] },
  record: {
    num: 20, local: 3,
    fields: [[253, UINT32, 'timestamp'], [0, SINT32, 'lat'], [1, SINT32, 'lon'], [2, UINT16, 'altitude'], [3, UINT8, 'heart_rate'],
      [4, UINT8, 'cadence'], [5, UINT32, 'distance'], [6, UINT16, 'speed'], [7, UINT16, 'power']],
  },
  lap: {
    num: 19, local: 4,
    fields: [[253, UINT32, 'timestamp'], [0, ENUM, 'event'], [1, ENUM, 'event_type'], [2, UINT32, 'start_time'], [7, UINT32, 'elapsed'],
      [8, UINT32, 'timer'], [9, UINT32, 'distance'], [19, UINT16, 'avg_power'], [20, UINT16, 'max_power'], [25, ENUM, 'sport'], [39, ENUM, 'sub_sport']],
  },
  session: {
    num: 18, local: 5,
    fields: [[253, UINT32, 'timestamp'], [0, ENUM, 'event'], [1, ENUM, 'event_type'], [2, UINT32, 'start_time'], [5, ENUM, 'sport'], [6, ENUM, 'sub_sport'],
      [7, UINT32, 'elapsed'], [8, UINT32, 'timer'], [9, UINT32, 'distance'], [20, UINT16, 'avg_power'], [21, UINT16, 'max_power'],
      [25, UINT16, 'first_lap_index'], [26, UINT16, 'num_laps']],
  },
  activity: {
    num: 34, local: 6,
    fields: [[253, UINT32, 'timestamp'], [0, UINT32, 'timer'], [1, UINT16, 'num_sessions'], [2, ENUM, 'type'], [3, ENUM, 'event'], [4, ENUM, 'event_type'], [5, UINT32, 'local_timestamp']],
  },
};

class Writer {
  constructor() { this.bytes = []; this.defined = new Set(); }
  u8(v) { this.bytes.push(v & 0xff); }
  u16(v) { this.u8(v); this.u8(v >> 8); }
  u32(v) { this.u16(v & 0xffff); this.u16((v >>> 16) & 0xffff); }
  value(type, v) {
    const val = v == null || !Number.isFinite(v) ? INVALID[type] : Math.round(v);
    const size = SIZE[type];
    if (size === 1) this.u8(val);
    else if (size === 2) this.u16(val);
    else this.u32(val >>> 0);
  }
  write(name, data) {
    const m = MESSAGES[name];
    if (!this.defined.has(name)) {
      this.u8(0x40 | m.local); // definition message header
      this.u8(0); this.u8(0); // reserved, little-endian
      this.u16(m.num);
      this.u8(m.fields.length);
      for (const [num, type] of m.fields) { this.u8(num); this.u8(SIZE[type]); this.u8(type); }
      this.defined.add(name);
    }
    this.u8(m.local); // data message header
    for (const [, type, key] of m.fields) this.value(type, data[key]);
  }
}

const fitTime = (ms) => Math.round(ms / 1000) - FIT_EPOCH;
const clamp = (v, lo, hi) => (v == null || !Number.isFinite(v) ? null : Math.max(lo, Math.min(hi, v)));

/** samples: [{ t (ms), lat, lon, ele, dist, power, cadence, hr, speed }] */
export function buildFIT(samples, { includeGps = true } = {}) {
  if (samples.length < 2) throw new Error('Ride too short to save.');
  const w = new Writer();
  const first = samples[0], last = samples[samples.length - 1];
  const start = fitTime(first.t), end = fitTime(last.t);
  const seconds = Math.max(1, end - start);
  const powers = samples.map((s) => s.power || 0);
  const avgPower = Math.round(powers.reduce((a, b) => a + b, 0) / powers.length);
  const maxPower = Math.max(...powers);
  const sport = { sport: SPORT_CYCLING, sub_sport: SUB_SPORT_VIRTUAL };

  w.write('file_id', { type: 4, manufacturer: 255, product: 1, serial: 20261130, time_created: start });
  w.write('sport', sport);
  w.write('event', { timestamp: start, event: 0, event_type: 0 }); // timer start
  for (const s of samples) {
    w.write('record', {
      timestamp: fitTime(s.t),
      lat: includeGps ? s.lat * SEMICIRCLES : null,
      lon: includeGps ? s.lon * SEMICIRCLES : null,
      altitude: clamp((s.ele + 500) * 5, 0, 65534),
      heart_rate: clamp(s.hr, 0, 254),
      cadence: clamp(s.cadence, 0, 254),
      distance: s.dist * 100,
      speed: clamp((s.speed || 0) * 1000, 0, 65534),
      power: clamp(s.power || 0, 0, 65534),
    });
  }
  w.write('event', { timestamp: end, event: 0, event_type: 4 }); // timer stop all
  const totals = { start_time: start, elapsed: seconds * 1000, timer: seconds * 1000, distance: last.dist * 100, avg_power: avgPower, max_power: maxPower };
  w.write('lap', { timestamp: end, event: 9, event_type: 1, ...totals, ...sport });
  w.write('session', { timestamp: end, event: 8, event_type: 1, ...totals, ...sport, first_lap_index: 0, num_laps: 1 });
  const tzOffset = -new Date(last.t).getTimezoneOffset() * 60;
  w.write('activity', { timestamp: end, timer: seconds * 1000, num_sessions: 1, type: 0, event: 26, event_type: 1, local_timestamp: end + tzOffset });

  // 14-byte header + data + CRC
  const data = w.bytes;
  const out = new Uint8Array(14 + data.length + 2);
  const dv = new DataView(out.buffer);
  out[0] = 14;
  out[1] = 0x20; // protocol 2.0
  dv.setUint16(2, 2132, true); // profile version 21.32
  dv.setUint32(4, data.length, true);
  out.set([0x2e, 0x46, 0x49, 0x54], 8); // ".FIT"
  dv.setUint16(12, fitCrc(out, 0, 12), true);
  out.set(data, 14);
  dv.setUint16(14 + data.length, fitCrc(out, 0, 14 + data.length), true);
  return out;
}
