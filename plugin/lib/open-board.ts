import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { git } from '../../bin/infra/git.ts';

export interface Host {
  call: (method: string, params?: unknown) => Promise<any>;
}

export const BOARD_FILE = 'Bank.bankboard';
export const READER_FILE = 'Bank.bankread';
const PLACEHOLDER = 'Tab Bank của Orca. Xóa file này lúc nào cũng được.\n';

async function keepOutOfGit(dir: string, name: string): Promise<void> {
  const found = git('rev-parse', '--path-format=absolute', '--git-path', 'info/exclude', { cwd: dir });
  if (!found) return;
  const exclude = resolve(dir, found);
  const current = await readFile(exclude, 'utf8').catch((e: { code?: string }) => { if (e.code === 'ENOENT') return ''; throw e; });
  if (current.split('\n').includes(name)) return;
  await mkdir(dirname(exclude), { recursive: true });
  await appendFile(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}${name}\n`);
}

async function ensureWorkspaceFile(dir: string, name: string): Promise<string> {
  await keepOutOfGit(dir, name);
  const file = resolve(dir, name);
  await writeFile(file, PLACEHOLDER, { flag: 'wx' }).catch((e: { code?: string }) => { if (e.code !== 'EEXIST') throw e; });
  return file;
}

export const boardFileIn = (dir: string): Promise<string> => ensureWorkspaceFile(dir, BOARD_FILE);

export const readerFileIn = (dir: string): Promise<string> => ensureWorkspaceFile(dir, READER_FILE);

export async function focusedLocalWorkspace(host: Host): Promise<{ id: string; dir: string } | null> {
  const now = await host.call('workspace.readContext');
  if (!now?.workspaceId) return null;
  const { workspaces } = await host.call('workspace.list');
  const w = workspaces.find((x: { id: string }) => x.id === now.workspaceId);
  if (!w || (w.hostId && w.hostId !== 'local')) return null;
  const isDir = (await stat(w.path).catch(() => null))?.isDirectory();
  return isDir ? { id: w.id as string, dir: w.path as string } : null;
}

async function openFile(host: Host, workspaceId: string, dir: string, file: string): Promise<any> {
  try { return await host.call('editor.open', { workspaceId, path: file }); }
  catch (e) {
    if ((e as { code?: string })?.code !== 'invalid_params') throw e;
    return host.call('editor.open', { workspaceId, path: relative(dir, file) });
  }
}

async function openNamedFile(host: Host, name: string): Promise<{ ok: boolean; message: string }> {
  const w = await focusedLocalWorkspace(host);
  if (!w) return { ok: false, message: 'Mở một workspace trên máy này rồi bấm Bank lại.' };
  const file = await ensureWorkspaceFile(w.dir, name);
  if (!isAbsolute(file)) throw new Error('plugin file path is not absolute');
  await openFile(host, w.id, w.dir, file);
  return { ok: true, message: 'Đã mở Bank' };
}

export async function openBoard(host: Host): Promise<string> {
  return (await openNamedFile(host, BOARD_FILE)).message;
}

export async function openReader(host: Host): Promise<{ ok: boolean; message: string }> {
  return openNamedFile(host, READER_FILE);
}
