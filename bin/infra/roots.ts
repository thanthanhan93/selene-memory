// Roots infra: owns homeDir, cfgDir, ROOT, bankDir, noBankMsg and in-root path checks.
import { realpathSync, statSync } from 'node:fs';
import { join, dirname, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { cfg } from './config.ts';

export const homeDir = (): string => homedir();
export const cfgDir = (): string => join(homeDir(), '.config', 'luna-bank');
export const ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'));
const cfgBank = (): string => { try { return realpathSync(join(cfgDir(), 'bank')); } catch { return ''; } };
export const bankDir = (): string => cfg('paths.memory_bank') || cfgBank() || join(homeDir(), 'bank');
export const noBankMsg = (): string => `bank: no bank at ${bankDir()}; clone selene-bank there or set MEMORY_BANK`;
export const inRoot = (root: string, f: string): boolean => { try { const rp = realpathSync(f); return statSync(rp).isFile() && rp.startsWith(realpathSync(root) + sep); } catch { return false; } };
