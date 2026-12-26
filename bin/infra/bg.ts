// Background bank spawn: spawns bank.ts detached through the detach module.
import { spawn } from 'node:child_process';
import { detachBg } from './detach.ts';
import { fileURLToPath } from 'node:url';
import { cfg } from './config.ts';

const BANK_ENTRY = fileURLToPath(new URL('../bank.ts', import.meta.url));

export async function spawnBankBg(args: string[], { label, wait = false, spawnFn = spawn }: { label?: string; wait?: boolean; spawnFn?: typeof spawn } = {}) {
  detachBg(process.execPath, [BANK_ENTRY, ...args], { spawnFn, onError: e => console.error(`${label}: ${e.message}`) });
  if (wait) await new Promise(r => setTimeout(r, cfg('timeouts.bg_settle_ms')));
}
