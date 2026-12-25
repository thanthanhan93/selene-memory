import { describePath } from './bank-list.mjs';
import { openReader } from './open-board.mjs';

let lastPath = '';
let lastId = '';
let reqSeq = 0;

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
  const opened = await openReader(host);
  if (typeof panels?.post === 'function') panels.post('bank.open', { path: info.path, id: lastId });
  return { ok: true, path: info.path, id: lastId, opened: opened.ok, message: opened.ok ? '' : opened.message };
}

export function currentFile() {
  return { path: lastPath, id: lastId };
}

export function resetReader() {
  lastPath = '';
  lastId = '';
  reqSeq = 0;
}
