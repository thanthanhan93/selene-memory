// Config infra: loads config/defaults.json defaults and resolves keys with env overrides.
import { readFileSync } from 'node:fs';

export const DAY_MS = 864e5;

/** @type {Record<string, any>} */
let FILE;

/** @param {unknown} s */
const oneLine = (s) => String(s).replace(/\s*[\r\n]+\s*/g, ' ');

function load() {
  if (FILE) return FILE;
  try {
    FILE = JSON.parse(readFileSync(new URL('../../config/defaults.json', import.meta.url), 'utf8'));
  } catch (e) {
    const err = /** @type {{ message?: string }} */ (e);
    throw new Error(`bank: config/defaults.json missing or unparsable: ${oneLine(err?.message ?? err)}`);
  }
  return FILE;
}

/** @param {string} key */
function entry(key) {
  const file = load();
  const [group, name, ...rest] = String(key).split('.');
  const leaf = rest.length === 0 && Object.hasOwn(file, group) && Object.hasOwn(file[group], name) ? file[group][name] : undefined;
  if (!leaf || typeof leaf !== 'object' || !Object.hasOwn(leaf, 'default')) {
    throw new Error(`bank: config: unknown key ${oneLine(key)}`);
  }
  return leaf;
}

/** @param {string} key @param {NodeJS.ProcessEnv} [env] */
export function cfg(key, env = process.env) {
  const { default: dflt, env: name } = entry(key);
  const raw = env[name];
  if (typeof dflt === 'number') {
    const n = Number(raw);
    const valid = Number.isInteger(dflt) ? Number.isInteger(n) : Number.isFinite(n);
    return valid && n > 0 ? n : dflt;
  }
  return typeof raw === 'string' && raw !== '' ? raw : dflt;
}

/** @param {string} key */
export function cfgDefault(key) {
  return entry(key).default;
}
