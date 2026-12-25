import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { git } from '../../bin/infra/git.mjs';

export const BOARD_FILE = 'Bank.bankboard';
export const READER_FILE = 'Bank.bankread';
const PLACEHOLDER = 'Tab Bank của Orca. Xóa file này lúc nào cũng được.\n';

/** @param {string} dir @param {string} name */
async function keepOutOfGit(dir, name) {
  const found = git('rev-parse', '--path-format=absolute', '--git-path', 'info/exclude', { cwd: dir });
  if (!found) return;
  const exclude = resolve(dir, found);
  const current = await readFile(exclude, 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
  if (current.split('\n').includes(name)) return;
  await mkdir(dirname(exclude), { recursive: true });
  await appendFile(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}${name}\n`);
}

/** Orca opens only a file that lives in a workspace. @param {string} dir @param {string} name */
async function ensureWorkspaceFile(dir, name) {
  await keepOutOfGit(dir, name);
  const file = resolve(dir, name);
  await writeFile(file, PLACEHOLDER, { flag: 'wx' }).catch(e => { if (e.code !== 'EEXIST') throw e; });
  return file;
}

/** @param {string} dir */
export const boardFileIn = dir => ensureWorkspaceFile(dir, BOARD_FILE);

/** @param {string} dir */
export const readerFileIn = dir => ensureWorkspaceFile(dir, READER_FILE);

/** @param {{ call: (method: string, params?: unknown) => Promise<any> }} host */
export async function focusedLocalWorkspace(host) {
  const now = await host.call('workspace.readContext');
  if (!now?.workspaceId) return null;
  const { workspaces } = await host.call('workspace.list');
  const w = workspaces.find((/** @type {{ id: string }} */ x) => x.id === now.workspaceId);
  if (!w || (w.hostId && w.hostId !== 'local')) return null;
  const isDir = (await stat(w.path).catch(() => null))?.isDirectory();
  return isDir ? { id: /** @type {string} */ (w.id), dir: /** @type {string} */ (w.path) } : null;
}

/** @param {{ call: (method: string, params?: unknown) => Promise<any> }} host @param {string} workspaceId @param {string} dir @param {string} file */
async function openFile(host, workspaceId, dir, file) {
  try { return await host.call('editor.open', { workspaceId, path: file }); }
  catch (e) {
    if (/** @type {{ code?: string }} */ (e)?.code !== 'invalid_params') throw e;
    return host.call('editor.open', { workspaceId, path: relative(dir, file) });
  }
}

/** @param {{ call: (method: string, params?: unknown) => Promise<any> }} host @param {string} name */
async function openNamedFile(host, name) {
  const w = await focusedLocalWorkspace(host);
  if (!w) return { ok: false, message: 'Mở một workspace trên máy này rồi bấm Bank lại.' };
  const file = await ensureWorkspaceFile(w.dir, name);
  if (!isAbsolute(file)) throw new Error('plugin file path is not absolute');
  await openFile(host, w.id, w.dir, file);
  return { ok: true, message: 'Đã mở Bank' };
}

/** @param {{ call: (method: string, params?: unknown) => Promise<any> }} host */
export async function openBoard(host) {
  return (await openNamedFile(host, BOARD_FILE)).message;
}

/** @param {{ call: (method: string, params?: unknown) => Promise<any> }} host */
export async function openReader(host) {
  return openNamedFile(host, READER_FILE);
}
