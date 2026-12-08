// Training zones. Power: the classic 7 zones as a share of FTP.
// Heart rate: 5 zones as a share of your maximum heart rate.

export const POWER_ZONES = [
  { z: 1, name: 'Recovery', upTo: 0.55, color: '#8b95a3' },
  { z: 2, name: 'Endurance', upTo: 0.75, color: '#4da3ff' },
  { z: 3, name: 'Tempo', upTo: 0.90, color: '#3ecf8e' },
  { z: 4, name: 'Threshold', upTo: 1.05, color: '#ffd23d' },
  { z: 5, name: 'VO2 max', upTo: 1.20, color: '#ff9f2e' },
  { z: 6, name: 'Anaerobic', upTo: 1.50, color: '#ff5a3d' },
  { z: 7, name: 'Neuromuscular', upTo: Infinity, color: '#d061ff' },
];

export const HR_ZONES = [
  { z: 1, name: 'Recovery', upTo: 0.60, color: '#8b95a3' },
  { z: 2, name: 'Endurance', upTo: 0.70, color: '#4da3ff' },
  { z: 3, name: 'Tempo', upTo: 0.80, color: '#3ecf8e' },
  { z: 4, name: 'Threshold', upTo: 0.90, color: '#ffb02e' },
  { z: 5, name: 'Maximum', upTo: Infinity, color: '#ff5468' },
];

const pick = (zones, ratio) => zones.find((z) => ratio <= z.upTo) || zones[zones.length - 1];

/** Zone for a power in watts, or null without an FTP. */
export function powerZone(watts, ftp) {
  if (!ftp || watts == null) return null;
  return pick(POWER_ZONES, watts / ftp);
}

/** Zone for a heart rate, or null without a max heart rate. */
export function hrZone(bpm, maxHr) {
  if (!maxHr || !bpm) return null;
  return pick(HR_ZONES, bpm / maxHr);
}
