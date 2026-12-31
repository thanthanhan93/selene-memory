import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { bankDir, ROOT } from '../../bin/infra/roots.ts';
import { cfg } from '../../bin/infra/config.ts';
import { load2 } from '../../bin/infra/fs.ts';
import { parse } from '../../bin/infra/frontmatter.ts';
import { STATUSES, itemPath, okId } from '../../bin/entity/backlog.ts';
import { isProjectName } from '../../bin/entity/project.ts';
import { invalid } from './clip.ts';
import { backlogProjects } from './tickets.ts';
import type { MoveResponse } from '../protocol.ts';

const BANK_CLI = join(ROOT, 'bin', 'bank.ts');
const MAX_OUTPUT = 64 * 1024;
const DONE_REFUSAL = 'Không kéo ticket vào hoặc ra khỏi Done: đóng ticket cần PR đã merge hoặc bằng chứng, dùng bank backlog done.';

function moveArgs(input: unknown): { project: string; id: string; status: string } {
  const a = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const { project, id, status } = a;
  if (typeof project !== 'string' || !isProjectName(project) || !backlogProjects().includes(project)) throw invalid('move: unknown project');
  if (typeof id !== 'string' || !okId(id)) throw invalid('move: bad id');
  if (typeof status !== 'string' || !STATUSES.includes(status)) throw invalid('move: bad status');
  if (status === 'done') throw invalid(DONE_REFUSAL);
  if (!existsSync(itemPath(project, id))) throw invalid(`move: no open ticket ${id} in ${project}. ${DONE_REFUSAL}`);
  if (parse(load2(itemPath(project, id))).fm?.status === 'done') throw invalid(DONE_REFUSAL);
  return { project, id, status };
}

function commandEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ORCA_TERMINAL_HANDLE;
  return { ...env, MEMORY_BANK: bankDir(), ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
}

function runBank(args: string[]): Promise<MoveResponse> {
  return new Promise(resolve => {
    execFile(process.execPath, [BANK_CLI, ...args], { env: commandEnv(), cwd: ROOT, timeout: cfg('plugin.move_timeout_ms'), maxBuffer: MAX_OUTPUT }, (err, stdout, stderr) => {
      const said = String(stderr || stdout || '').trim();
      if (!err) return resolve({ ok: true, message: String(stdout).trim() });
      const timedOut = (err as { killed?: boolean }).killed;
      resolve({ ok: false, message: timedOut ? 'bank backlog status chạy quá lâu, đã dừng.' : said || err.message });
    });
  });
}

export function move(input: unknown): Promise<MoveResponse> {
  const { project, id, status } = moveArgs(input);
  return runBank(['backlog', 'status', id, status, '--project', project]);
}
