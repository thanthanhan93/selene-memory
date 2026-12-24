/** @param {number} n */
const z = n => String(n).padStart(2, '0');

/** @param {Date} [d] */
export function today(d = new Date()) {
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
}
