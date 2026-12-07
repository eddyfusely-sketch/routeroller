// Unit formatting for the whole app: metric (km, m, km/h, kg) or imperial (mi, ft, mph, lb).
// Internally everything stays in metres, m/s and kg; only what's shown changes.

const MI = 1609.344, FT = 0.3048, LB = 0.45359237;
let imperial = false;

/** Sensible first-run default: miles for US (and a few other) English locales. */
export function defaultUnits() {
  const lang = (navigator.language || '').toLowerCase();
  return /^en-(us|lr|mm)$/.test(lang) || lang === 'my' ? 'imperial' : 'metric';
}

export function setUnits(u) { imperial = u === 'imperial'; }
export const isImperial = () => imperial;

/** Main distance unit, for axis ticks: metres per km or per mile. */
export const unitLength = () => (imperial ? MI : 1000);
export const distUnit = () => (imperial ? 'mi' : 'km');

/** "12.3 km" / "7.6 mi" (2 decimals below 10). */
export function dist(m) {
  const v = m / unitLength();
  return `${v.toFixed(v < 10 ? 2 : 1)} ${distUnit()}`;
}

/** Short distances: "350 m" / "1,150 ft", switching to km / mi when longer. */
export function shortDist(m) {
  if (imperial) {
    if (m >= 0.25 * MI) return dist(m);
    return `${Math.max(10, Math.round(m / FT / 10) * 10).toLocaleString()} ft`;
  }
  if (m >= 1000) return dist(m);
  return `${Math.max(10, Math.round(m / 10) * 10)} m`;
}

/** Elevation: "452 m" / "1,483 ft". */
export function elev(m) {
  return imperial ? `${Math.round(m / FT).toLocaleString()} ft` : `${Math.round(m)} m`;
}
export const elevValue = (m) => (imperial ? m / FT : m);
export const elevUnit = () => (imperial ? 'ft' : 'm');

/** Speed number in km/h or mph, plus its unit. */
export const speedValue = (ms) => (imperial ? ms * 3600 / MI : ms * 3.6);
export const speedUnit = () => (imperial ? 'mph' : 'km/h');

/** Weight inputs: shown in kg or lb, stored in kg. */
export const weightUnit = () => (imperial ? 'lb' : 'kg');
export const kgToShown = (kg) => (imperial ? Math.round(kg / LB) : Math.round(kg * 2) / 2);
export const shownToKg = (v) => (imperial ? v * LB : v);

/** Look-ahead window for the "next …" gradient: 500 m or 0.3 mi. */
export const aheadDistance = () => (imperial ? 0.3 * MI : 500);
export const aheadLabel = () => (imperial ? 'next 0.3 mi' : 'next 500 m');
