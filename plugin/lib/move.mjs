import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { BANK, ROOT } from '../../bin/infra/roots.mjs';
import { cfg } from '../../bin/infra/config.mjs';
import { load2 } from '../../bin/infra/fs.mjs';
import { parse } from '../../bin/infra/frontmatter.mjs';
import { STATUSES, itemPath, okId } from '../../bin/entity/backlog.mjs';
import { isProjectName } from '../../bin/entity/project.mjs';
import { invalid } from './clip.mjs';
import { backlogProjects } from './tickets.mjs';

const BANK_CLI = join(ROOT, 'bin', 'bank.mjs');
const MAX_OUTPUT = 64 * 1024;
const DONE_REFUSAL = 'Không kéo ticket vào hoặc ra khỏi Done: đóng ticket cần PR đã merge hoặc bằng chứng, dùng bank backlog done.';

/** @param {unknown} input @returns {{ project: string, id: string, status: string }} */
function moveArgs(input) {
  const a = /** @type {Record<string, unknown>} */ (input && typeof input === 'object' ? input : {});
  const { project, id, status } = a;
  if (typeof project !== 'string' || !isProjectName(project) || !backlogProjects().includes(project)) throw invalid('move: unknown project');
  if (typeof id !== 'string' || !okId(id)) throw invalid('move: bad id');
  if (typeof status !== 'string' || !STATUSES.includes(status)) throw invalid('move: bad status');
  if (status === 'done') throw invalid(DONE_REFUSAL);
  if (!existsSync(itemPath(project, id))) throw invalid(`move: no open ticket ${id} in ${project}. ${DONE_REFUSAL}`);
  if (parse(load2(itemPath(project, id))).fm?.status === 'done') throw invalid(DONE_REFUSAL);
  return { project, id, status };
}

function commandEnv() {
  const env = { ...process.env };
  delete env.ORCA_TERMINAL_HANDLE;
  return { ...env, MEMORY_BANK: BANK, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
}

/** @param {string[]} args @returns {Promise<{ ok: boolean, message: string }>} */
function runBank(args) {
  return new Promise(resolve => {
    execFile(process.execPath, [BANK_CLI, ...args], { env: commandEnv(), cwd: ROOT, timeout: cfg('plugin.move_timeout_ms'), maxBuffer: MAX_OUTPUT }, (err, stdout, stderr) => {
      const said = String(stderr || stdout || '').trim();
      if (!err) return resolve({ ok: true, message: String(stdout).trim() });
      const timedOut = /** @type {{ killed?: boolean }} */ (err).killed;
      resolve({ ok: false, message: timedOut ? 'bank backlog status chạy quá lâu, đã dừng.' : said || err.message });
    });
  });
}

/** Changes the status of one open ticket with `bank backlog status`; a refusal comes back as `{ ok: false, message }`. */
export function move(/** @type {unknown} */ input) {
  const { project, id, status } = moveArgs(input);
  return runBank(['backlog', 'status', id, status, '--project', project]);
}
