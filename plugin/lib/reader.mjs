import { BANK } from '../../bin/infra/roots.mjs';
import { DATE_RE } from '../../bin/infra/time.mjs';
import { validateWriteTarget } from '../../bin/entity/learn-decisions.mjs';
import { describePath } from './bank-list.mjs';
import { openReader } from './open-board.mjs';

let lastPath = '';
let lastId = '';
let reqSeq = 0;
/** @type {null | { kind: 'file', path: string, id: string } | { kind: 'learn', mode: 'day'|'file', key: string, id: string }} */
let lastView = null;

/** @param {string} message */
const invalid = message => Object.assign(new Error(message), { code: 'invalid_params' });

/**
 * Validates a bank file path, ensures the single reader tab is open, and notifies it.
 * @param {unknown} input
 * @param {{ call: (method: string, params?: unknown) => Promise<any> }} host
 * @param {{ post?: (event: string, payload: unknown) => void }} [panels]
 */
export async function openFile(input, host, panels) {
  const p = /** @type {{ path?: unknown } | null} */ (input)?.path;
  const info = describePath(p);
  if (!info) throw invalid('Đường dẫn không hợp lệ');
  lastPath = info.path;
  lastId = `${Date.now()}-${++reqSeq}`;
  lastView = { kind: 'file', path: info.path, id: lastId };
  const opened = await openReader(host);
  if (typeof panels?.post === 'function') panels.post('bank.open', { path: info.path, id: lastId });
  return { ok: true, path: info.path, id: lastId, opened: opened.ok, message: opened.ok ? '' : opened.message };
}

/**
 * Validates a learn day or target file, ensures the single reader tab is open, and notifies it.
 * @param {unknown} input
 * @param {{ call: (method: string, params?: unknown) => Promise<any> }} host
 * @param {{ post?: (event: string, payload: unknown) => void }} [panels]
 */
export async function openLearn(input, host, panels) {
  const a = /** @type {{ mode?: unknown, key?: unknown } | null} */ (input);
  const mode = a?.mode;
  const key = a?.key;
  if (mode === 'day') {
    if (typeof key !== 'string' || !DATE_RE.test(key)) throw invalid('Ngày không hợp lệ');
  } else if (mode === 'file') {
    try {
      validateWriteTarget(/** @type {string} */ (key), BANK);
    } catch {
      throw invalid('Đường dẫn không hợp lệ');
    }
  } else {
    throw invalid('Chế độ không hợp lệ');
  }
  const id = `${Date.now()}-${++reqSeq}`;
  lastView = { kind: 'learn', mode, key: /** @type {string} */ (key), id };
  const opened = await openReader(host);
  if (typeof panels?.post === 'function') panels.post('bank.learn', { mode, key, id });
  return { ok: true, mode, key, id, opened: opened.ok, message: opened.ok ? '' : opened.message };
}

export function currentFile() {
  return { path: lastPath, id: lastId };
}

export function currentView() {
  return lastView;
}

export function resetReader() {
  lastPath = '';
  lastId = '';
  reqSeq = 0;
  lastView = null;
}
