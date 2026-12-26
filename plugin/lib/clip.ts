import { cfg } from '../../bin/infra/config.ts';
import { mask } from './mask.ts';

export function maskedClip(text: unknown, budget: number = cfg('plugin.text_max_bytes')): { text: string; truncated: boolean } {
  const whole = mask(text);
  if (Buffer.byteLength(whole) <= budget) return { text: whole, truncated: false };
  let cut = whole.slice(0, budget);
  while (Buffer.byteLength(cut) > budget) cut = cut.slice(0, -1);
  return { text: cut, truncated: true };
}

export const invalid = (message: string): Error & { code: string } => Object.assign(new Error(message), { code: 'invalid_params' });
