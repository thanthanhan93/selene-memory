import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { git } from '../../bin/infra/git.mjs';

export const BOARD_FILE = 'Bank.bankboard';
const PLACEHOLDER = 'Tab Bank của Orca. Xóa file này lúc nào cũng được.\n';

/** @param {string} dir */
async function keepOutOfGit(dir) {
  const found = git('rev-parse', '--path-format=absolute', '--git-path', 'info/exclude', { cwd: dir });
  if (!found) return;
  const exclude = resolve(dir, found);
  const current = await readFile(exclude, 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
  if (current.split('\n').includes(BOARD_FILE)) return;
  await mkdir(dirname(exclude), { recursive: true });
  await appendFile(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}${BOARD_FILE}\n`);
}

/** Orca opens only a file that lives in a workspace, so put one there and keep it out of git on this machine. */
export async function boardFileIn(dir) {
  await keepOutOfGit(dir);
  const file = resolve(dir, BOARD_FILE);
  await writeFile(file, PLACEHOLDER, { flag: 'wx' }).catch(e => { if (e.code !== 'EEXIST') throw e; });
  return file;
}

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

/** @param {{ call: (method: string, params?: unknown) => Promise<any> }} host */
export async function openBoard(host) {
  const w = await focusedLocalWorkspace(host);
  if (!w) return 'Mở một workspace trên máy này rồi bấm Bank lại.';
  const file = await boardFileIn(w.dir);
  if (!isAbsolute(file)) throw new Error('board file path is not absolute');
  await openFile(host, w.id, w.dir, file);
  return 'Đã mở Bank';
}
