import { readFileSync } from 'node:fs';
import { contextCheck } from '../feature/session/context-check.mjs';

export default {
  needsBank: false,
  stdin: true,
  run() {
    let raw = '';
    if (!process.stdin.isTTY) {
      try { raw = readFileSync(0, 'utf8'); } catch {}
    }
    try {
      contextCheck(raw);
    } catch (e) {
      console.error(`bank: context-check: ${/** @type {Error} */ (e).message}`);
    }
    return 0;
  },
};
