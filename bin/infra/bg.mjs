// Background bank spawn: spawns bank.mjs detached through the detach module.
import { spawn } from 'node:child_process';
import { detachBg } from './detach.mjs';
import { fileURLToPath } from 'node:url';
import { cfg } from './config.mjs';

const BANK_MJS = fileURLToPath(new URL('../bank.mjs', import.meta.url));

/** @param {string[]} args @param {{ label?: string, wait?: boolean, spawnFn?: typeof spawn }} [opts] */
export async function spawnBankBg(args, { label, wait = false, spawnFn = spawn } = {}) {
  detachBg(process.execPath, [BANK_MJS, ...args], { spawnFn, onError: e => console.error(`${label}: ${e.message}`) });
  if (wait) await new Promise(r => setTimeout(r, cfg('timeouts.bg_settle_ms')));
}
