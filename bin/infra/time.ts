// Time infra: owns local date and clock formatting and age text.
export const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const z = (n: number) => String(n).padStart(2, '0');

export function today(d: Date = new Date()) {
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
}
export const day = (d: Date) => `${z(d.getMonth() + 1)}-${z(d.getDate())}`;
export const clock = (d: Date) => `${z(d.getHours())}:${z(d.getMinutes())}`;
export const ageText = (ms: number) => { const m = Math.max(0, Math.round(ms / 6e4)); return m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h${z(m % 60)}` : `${Math.floor(m / 1440)}d`; };
