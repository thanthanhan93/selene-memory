import { bankDir } from '../../bin/infra/roots.ts';
import { DATE_RE } from '../../bin/infra/time.ts';
import { validateWriteTarget } from '../../bin/entity/learn-decisions.ts';
import { describePath } from './bank-list.ts';
import { openReader } from './open-board.ts';
import type { Host } from './open-board.ts';
import type { CurrentFileResponse, CurrentViewResponse, FileView, LearnMode, LearnView, OpenFileResponse, OpenLearnResponse } from '../protocol.ts';

let lastPath = '';
let lastId = '';
let reqSeq = 0;
let lastView: FileView | LearnView | null = null;

const invalid = (message: string): Error & { code: string } => Object.assign(new Error(message), { code: 'invalid_params' });

export async function openFile(input: unknown, host: Host, panels?: { post?: (event: string, payload: unknown) => void }): Promise<OpenFileResponse> {
  const a = input as { path?: unknown; notifyOnly?: unknown } | null;
  const p = a?.path;
  const notifyOnly = a?.notifyOnly === true;
  const info = describePath(p);
  if (!info) throw invalid('Đường dẫn không hợp lệ');
  lastPath = info.path;
  lastId = `${Date.now()}-${++reqSeq}`;
  lastView = { kind: 'file', path: info.path, id: lastId };
  const opened = notifyOnly ? { ok: true, message: '' } : await openReader(host);
  if (typeof panels?.post === 'function') panels.post('bank.open', { path: info.path, id: lastId });
  return { ok: true, path: info.path, id: lastId, opened: opened.ok, message: opened.ok ? '' : opened.message };
}

export async function openLearn(input: unknown, host: Host, panels?: { post?: (event: string, payload: unknown) => void }): Promise<OpenLearnResponse> {
  const a = input as { mode?: unknown; key?: unknown; number?: unknown; notifyOnly?: unknown } | null;
  const mode = a?.mode;
  const key = a?.key;
  const notifyOnly = a?.notifyOnly === true;
  const num = typeof a?.number === 'number' && Number.isInteger(a.number) && a.number > 0 ? a.number : undefined;
  if (mode === 'day') {
    if (typeof key !== 'string' || !DATE_RE.test(key)) throw invalid('Ngày không hợp lệ');
  } else if (mode === 'file') {
    try {
      validateWriteTarget(key as string, bankDir());
    } catch {
      throw invalid('Đường dẫn không hợp lệ');
    }
  } else {
    throw invalid('Chế độ không hợp lệ');
  }
  const id = `${Date.now()}-${++reqSeq}`;
  const numField = num !== undefined ? { number: num } : {};
  lastView = { kind: 'learn', mode, key: key as string, id, ...numField };
  const opened = notifyOnly ? { ok: true, message: '' } : await openReader(host);
  const notifyField = notifyOnly ? { notifyOnly: true } : {};
  if (typeof panels?.post === 'function') panels.post('bank.learn', { mode, key, id, ...numField, ...notifyField });
  return { ok: true, mode, key: key as string, id, opened: opened.ok, message: opened.ok ? '' : opened.message, ...numField };
}

export function currentFile(): CurrentFileResponse {
  return { path: lastPath, id: lastId };
}

export function currentView(): CurrentViewResponse {
  return lastView;
}

export function resetReader(): void {
  lastPath = '';
  lastId = '';
  reqSeq = 0;
  lastView = null;
}
