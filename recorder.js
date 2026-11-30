// Records 1 Hz samples and writes a TCX file (Strava/Garmin compatible).

const esc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

export class Recorder {
  constructor() { this.samples = []; }

  add(s) { this.samples.push(s); }

  get empty() { return this.samples.length < 2; }

  summary() {
    const s = this.samples;
    if (!s.length) return { seconds: 0, distance: 0, avgPower: 0, maxPower: 0 };
    const powers = s.map((x) => x.power || 0);
    return {
      seconds: Math.round((s[s.length - 1].t - s[0].t) / 1000),
      distance: s[s.length - 1].dist,
      avgPower: Math.round(powers.reduce((a, b) => a + b, 0) / powers.length),
      maxPower: Math.max(...powers),
    };
  }

  toTCX({ includeGps = true } = {}) {
    const s = this.samples;
    const start = new Date(s[0].t).toISOString();
    const sum = this.summary();
    const maxSpeed = Math.max(...s.map((x) => x.speed || 0));
    const points = s.map((p) => {
      const parts = [`<Time>${new Date(p.t).toISOString()}</Time>`];
      if (includeGps) parts.push(`<Position><LatitudeDegrees>${p.lat.toFixed(7)}</LatitudeDegrees><LongitudeDegrees>${p.lon.toFixed(7)}</LongitudeDegrees></Position>`);
      parts.push(`<AltitudeMeters>${p.ele.toFixed(1)}</AltitudeMeters>`);
      parts.push(`<DistanceMeters>${p.dist.toFixed(1)}</DistanceMeters>`);
      if (p.hr) parts.push(`<HeartRateBpm><Value>${Math.round(p.hr)}</Value></HeartRateBpm>`);
      if (p.cadence != null) parts.push(`<Cadence>${Math.min(254, Math.max(0, Math.round(p.cadence)))}</Cadence>`);
      parts.push(`<Extensions><ns3:TPX><ns3:Speed>${(p.speed || 0).toFixed(2)}</ns3:Speed><ns3:Watts>${Math.max(0, Math.round(p.power || 0))}</ns3:Watts></ns3:TPX></Extensions>`);
      return `<Trackpoint>${parts.join('')}</Trackpoint>`;
    });
    return `<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2" xmlns:ns3="http://www.garmin.com/xmlschemas/ActivityExtension/v2">
<Activities><Activity Sport="Biking"><Id>${start}</Id>
<Lap StartTime="${start}"><TotalTimeSeconds>${sum.seconds}</TotalTimeSeconds><DistanceMeters>${sum.distance.toFixed(1)}</DistanceMeters><MaximumSpeed>${maxSpeed.toFixed(2)}</MaximumSpeed><Calories>0</Calories><Intensity>Active</Intensity><TriggerMethod>Manual</TriggerMethod>
<Track>
${points.join('\n')}
</Track></Lap>
<Creator xsi:type="Device_t" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><Name>${esc('RouteRoller')}</Name><UnitId>0</UnitId><ProductID>0</ProductID></Creator>
</Activity></Activities></TrainingCenterDatabase>
`;
  }
}
