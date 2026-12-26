// Roots infra: owns HOME, ROOT, BANK, NO_BANK and in-root path checks.
import { realpathSync, statSync } from 'node:fs';
import { join, dirname, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { cfg } from './config.ts';

export const HOME = homedir(), CFG = join(HOME, '.config', 'luna-bank');
export const ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'));
const cfgBank = (): string => { try { return realpathSync(join(CFG, 'bank')); } catch { return ''; } };
export const BANK: string = cfg('paths.memory_bank') || cfgBank() || join(HOME, 'bank');
export const NO_BANK = `bank: no bank at ${BANK}; clone selene-bank there or set MEMORY_BANK`;
export const inRoot = (root: string, f: string): boolean => { try { const rp = realpathSync(f); return statSync(rp).isFile() && rp.startsWith(realpathSync(root) + sep); } catch { return false; } };
