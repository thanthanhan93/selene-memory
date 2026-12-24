import { realpathSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { cfg } from './config.mjs';

export const HOME = homedir(), CFG = join(HOME, '.config', 'luna-bank');
export const ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'));
const cfgBank = () => { try { return realpathSync(join(CFG, 'bank')); } catch { return ''; } };
export const BANK = cfg('paths.memory_bank') || cfgBank() || join(HOME, 'bank');
export const NO_BANK = `bank: no bank at ${BANK}; clone luna-knowledge-bank there or set MEMORY_BANK; run: node ${resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')}/bin/bank.mjs setup`;
