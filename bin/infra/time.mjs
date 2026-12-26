// Time infra: owns local date and clock formatting and age text.
export const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** @param {number} n */
const z = n => String(n).padStart(2, '0');

/** @param {Date} [d] */
export function today(d = new Date()) {
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
}
/** @param {Date} d */
export const day = d => `${z(d.getMonth() + 1)}-${z(d.getDate())}`;
/** @param {Date} d */
export const clock = d => `${z(d.getHours())}:${z(d.getMinutes())}`;
/** @param {number} ms */
export const ageText = ms => { const m = Math.max(0, Math.round(ms / 6e4)); return m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h${z(m % 60)}` : `${Math.floor(m / 1440)}d`; };
