// Guided FTP tests.
//  • Ramp test: ERG warm-up, then +X W every minute until you can't hold it.
//    FTP = 75 % of your best 1-minute power.
//  • 20-minute test: warm-up, three short efforts, recovery, then 20 minutes
//    as hard as you can sustain, then cool-down. FTP = 95 % of the 20-minute average.

const r5 = (w) => Math.round(w / 5) * 5;

export class FtpTest {
  constructor(type, { ftpGuess } = {}) {
    this.type = type;
    this.samples = []; // { t, power, cadence } once per second
    this.lastStepIdx = -1;
    this.lowSince = null;
    this.done = false;
    if (type === 'ramp') {
      // Start and step size scale with your FTP if we know it, otherwise 100 W +20 W/min.
      this.start = ftpGuess ? Math.max(80, r5(ftpGuess * 0.4)) : 100;
      this.inc = ftpGuess ? Math.max(10, r5(ftpGuess * 0.06)) : 20;
      this.steps = [{ name: 'Warm-up', dur: 300, kind: 'erg', target: Math.max(60, this.start - 2 * this.inc), note: 'Easy spin. The trainer sets the power — just pedal at a comfortable cadence.' }];
      for (let i = 0; i < 60; i++) {
        this.steps.push({ name: `Step ${i + 1}`, dur: 60, kind: 'erg', ramp: true, target: this.start + i * this.inc,
          note: 'Hold your cadence (85–95 rpm). Keep going until you really can\'t — then press Finish.' });
      }
    } else {
      this.steps = [
        { name: 'Warm-up', dur: 600, kind: 'free', note: 'Easy to moderate spinning. Shift up gradually.' },
        { name: 'Opener 1', dur: 60, kind: 'free', note: 'One hard minute to wake the legs up.' },
        { name: 'Easy', dur: 60, kind: 'free', note: 'Spin easy.' },
        { name: 'Opener 2', dur: 60, kind: 'free', note: 'Another hard minute.' },
        { name: 'Easy', dur: 60, kind: 'free', note: 'Spin easy.' },
        { name: 'Opener 3', dur: 60, kind: 'free', note: 'Last hard minute.' },
        { name: 'Recover', dur: 300, kind: 'free', note: 'Easy spinning. Get ready: the 20-minute effort comes next.' },
        { name: '20-minute effort', dur: 1200, kind: 'free', test: true, note: 'Your best steady effort for 20 minutes. Start controlled, finish empty.' },
        { name: 'Cool-down', dur: 300, kind: 'free', note: 'Done with the hard part! Spin easy.' },
      ];
    }
    let t = 0;
    for (const s of this.steps) { s.from = t; t += s.dur; }
    this.totalPlanned = this.type === 'ramp' ? null : t;
  }

  get title() { return this.type === 'ramp' ? 'FTP ramp test' : 'FTP 20-minute test'; }

  stepAt(elapsed) {
    let i = this.steps.findIndex((s) => elapsed < s.from + s.dur);
    if (i < 0) i = this.steps.length - 1;
    return { step: this.steps[i], idx: i };
  }

  /** Called every tick while riding. Returns what to show and what the trainer should do. */
  update(elapsed, power, cadence) {
    const { step, idx } = this.stepAt(elapsed);
    const changed = idx !== this.lastStepIdx;
    this.lastStepIdx = idx;
    const sec = Math.floor(elapsed);
    if (!this.samples.length || this.samples[this.samples.length - 1].t !== sec) this.samples.push({ t: sec, power: power || 0, cadence });

    // Ramp: you're done when you can't keep the pedals turning against the target.
    if (step.ramp) {
      const failing = (cadence != null && cadence < 45) || (power || 0) < step.target * 0.5;
      if (failing) { this.lowSince ??= elapsed; if (elapsed - this.lowSince > 6) this.done = true; } else this.lowSince = null;
    }
    if (this.totalPlanned != null && elapsed >= this.totalPlanned) this.done = true;

    const stepLeft = step.from + step.dur - elapsed;
    return { step, idx, changed, stepLeft, done: this.done, live: this.liveEstimate() };
  }

  /** Best rolling average over `secs` seconds within [from, to). */
  bestAvg(secs, from = 0, to = Infinity) {
    const pts = this.samples.filter((s) => s.t >= from && s.t < to);
    let best = 0, sum = 0;
    for (let i = 0; i < pts.length; i++) {
      sum += pts[i].power;
      if (i >= secs) sum -= pts[i - secs].power;
      if (i >= secs - 1) best = Math.max(best, sum / secs);
    }
    return best;
  }

  liveEstimate() {
    if (this.type === 'ramp') {
      const warm = this.steps[0].dur;
      const best = this.bestAvg(60, warm);
      return best ? { label: 'Best minute', value: Math.round(best), ftp: Math.round(best * 0.75) } : null;
    }
    const t = this.steps.find((s) => s.test);
    const pts = this.samples.filter((s) => s.t >= t.from && s.t < t.from + t.dur);
    if (pts.length < 10) return null;
    const avg = pts.reduce((a, b) => a + b.power, 0) / pts.length;
    return { label: '20-min average so far', value: Math.round(avg), ftp: Math.round(avg * 0.95) };
  }

  /** Final result, or null if the test didn't get far enough to tell. */
  result() {
    if (this.type === 'ramp') {
      const warm = this.steps[0].dur;
      const rampSecs = this.samples.filter((s) => s.t >= warm).length;
      if (rampSecs < 120) return null; // at least two ramp steps
      const best = this.bestAvg(60, warm);
      return { ftp: Math.round(best * 0.75), basis: `best minute ${Math.round(best)} W × 75%` };
    }
    const t = this.steps.find((s) => s.test);
    const pts = this.samples.filter((s) => s.t >= t.from && s.t < t.from + t.dur);
    if (pts.length < t.dur * 0.9) return null; // the 20 minutes weren't (nearly) completed
    const avg = pts.reduce((a, b) => a + b.power, 0) / pts.length;
    return { ftp: Math.round(avg * 0.95), basis: `20-min average ${Math.round(avg)} W × 95%` };
  }
}
