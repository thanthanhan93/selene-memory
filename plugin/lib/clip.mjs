import { cfg } from '../../bin/infra/config.mjs';
import { mask } from './mask.mjs';

/** Masks `text` and cuts it to the byte budget of one answer part; `truncated` says it was cut. */
export function maskedClip(/** @type {unknown} */ text, /** @type {number} */ budget = cfg('plugin.text_max_bytes')) {
  const whole = mask(text);
  if (Buffer.byteLength(whole) <= budget) return { text: whole, truncated: false };
  let cut = whole.slice(0, budget);
  while (Buffer.byteLength(cut) > budget) cut = cut.slice(0, -1);
  return { text: cut, truncated: true };
}

/** @param {string} message */
export const invalid = message => Object.assign(new Error(message), { code: 'invalid_params' });
