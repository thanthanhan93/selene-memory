// Config infra: loads config/defaults.json defaults and resolves keys with env overrides.
import { readFileSync } from 'node:fs';

export const DAY_MS = 864e5;

interface ConfigEntry {
  default: string | number;
  env?: string;
}

type ConfigFile = Record<string, Record<string, ConfigEntry>>;

let FILE: ConfigFile | undefined;

const oneLine = (s: unknown) => String(s).replace(/\s*[\r\n]+\s*/g, ' ');

function load(): ConfigFile {
  if (FILE) return FILE;
  try {
    FILE = JSON.parse(readFileSync(new URL('../../config/defaults.json', import.meta.url), 'utf8'));
  } catch (e) {
    const err = e as { message?: string };
    throw new Error(`bank: config/defaults.json missing or unparsable: ${oneLine(err?.message ?? err)}`);
  }
  return FILE;
}

function entry(key: string): ConfigEntry {
  const file = load();
  const [group, name, ...rest] = String(key).split('.');
  const leaf = rest.length === 0 && Object.hasOwn(file, group) && Object.hasOwn(file[group], name) ? file[group][name] : undefined;
  if (!leaf || typeof leaf !== 'object' || !Object.hasOwn(leaf, 'default')) {
    throw new Error(`bank: config: unknown key ${oneLine(key)}`);
  }
  return leaf;
}

export function cfg(key: string, env: NodeJS.ProcessEnv = process.env): any {
  const { default: dflt, env: name } = entry(key);
  const raw = env[name];
  if (typeof dflt === 'number') {
    const n = Number(raw);
    const valid = Number.isInteger(dflt) ? Number.isInteger(n) : Number.isFinite(n);
    return valid && n > 0 ? n : dflt;
  }
  return typeof raw === 'string' && raw !== '' ? raw : dflt;
}

export function cfgDefault(key: string): any {
  return entry(key).default;
}
