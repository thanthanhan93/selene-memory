// Config infra: loads config/defaults.json defaults and resolves keys with env overrides.
import { readFileSync } from 'node:fs';

export const DAY_MS = 864e5;

interface ConfigEntry {
  default: string | number;
  env?: string;
}

type ConfigFile = Record<string, Record<string, ConfigEntry>>;
type StringKey =
  | 'paths.memory_bank'
  | 'paths.claude_config_dir'
  | 'paths.opencode_db'
  | 'paths.agy_dir'
  | 'paths.orca_bots_dir'
  | 'external.ollama_host'
  | 'external.embed_model'
  | 'group_memory.learn_scan_model'
  | 'group_memory.learn_sort_model'
  | 'group_memory.learn_schedule_timezone'
  | 'group_memory.learn_schedule_model'
  | 'group_memory.learn_schedule_agent'
  | 'group_memory.learn_schedule_report_dir';

let FILE: ConfigFile | undefined;

const oneLine = (s: unknown) => String(s).replace(/\s*[\r\n]+\s*/g, ' ');
const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function parseConfig(text: string): ConfigFile {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw)) throw new Error('config root must be an object');
  const file: ConfigFile = {};
  for (const [group, value] of Object.entries(raw)) {
    if (!isRecord(value)) throw new Error(`config group ${group} must be an object`);
    const entries: Record<string, ConfigEntry> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (!isRecord(entry)) throw new Error(`config entry ${group}.${key} must be an object`);
      const { default: dflt, env } = entry;
      if (typeof dflt !== 'string' && typeof dflt !== 'number') throw new Error(`config entry ${group}.${key} must have a string or number default`);
      if (env !== undefined && typeof env !== 'string') throw new Error(`config entry ${group}.${key} env must be a string`);
      const parsed: ConfigEntry = { default: dflt };
      if (typeof env === 'string') parsed.env = env;
      entries[key] = parsed;
    }
    file[group] = entries;
  }
  return file;
}

function load(): ConfigFile {
  if (FILE) return FILE;
  try {
    FILE = parseConfig(readFileSync(new URL('../../config/defaults.json', import.meta.url), 'utf8'));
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

export function cfgOverride(key: string, env: NodeJS.ProcessEnv = process.env): number | undefined {
  const { default: dflt, env: name } = entry(key);
  if (typeof dflt !== 'number' || !name) return undefined;
  const raw = env[name];
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  const valid = Number.isInteger(dflt) ? Number.isInteger(n) : Number.isFinite(n);
  return valid && n > 0 ? n : undefined;
}

export function cfg(key: StringKey, env?: NodeJS.ProcessEnv): string;
export function cfg(key: string, env?: NodeJS.ProcessEnv): number;
export function cfg(key: string, env: NodeJS.ProcessEnv = process.env): string | number {
  const { default: dflt, env: name } = entry(key);
  if (typeof dflt === 'number') return cfgOverride(key, env) ?? dflt;
  const raw = name ? env[name] : undefined;
  return typeof raw === 'string' && raw !== '' ? raw : dflt;
}

export function cfgDefault(key: StringKey): string;
export function cfgDefault(key: string): number;
export function cfgDefault(key: string): string | number {
  return entry(key).default;
}
