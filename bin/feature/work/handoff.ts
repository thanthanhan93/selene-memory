// Handoff command: validates a session log handoff, records git code state and posts HANDOFF on the ticket.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { bankDir, noBankMsg } from '../../infra/roots.ts';
import { branch, git, gitChecked, project, repoRoot } from '../../infra/git.ts';
import { parse } from '../../infra/frontmatter.ts';
import { writeAtomic } from '../../infra/fs.ts';
import { usageError } from '../../infra/help.ts';
import { isProjectName } from '../../entity/project.ts';
import { brokenHandoffLinks, handoffBounds, missingHandoffGroups, upsertCodeState, type CodeState } from '../../entity/log.ts';
import { appendComment, formatComment, mutateItem, resolveItemId } from '../../entity/backlog.ts';
import { orcaTerminalHandle, readRoleEntry } from '../../entity/role-map.ts';

const USAGE = 'usage: bank handoff <ticket> <log> [--project <name>] [--by <author>]';

function parseArgs(args: string[]): { ok: true; ticket: string; logArg: string; projFlag: string; byFlag: string } | { ok: false } {
  const pos: string[] = [];
  let projFlag = '';
  let byFlag = '';
  let seenProj = false;
  let seenBy = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--project') {
      if (seenProj || i + 1 >= args.length || !args[i + 1] || args[i + 1].startsWith('--')) return { ok: false };
      seenProj = true;
      projFlag = args[++i];
    } else if (a === '--by') {
      if (seenBy || i + 1 >= args.length || !args[i + 1].trim() || args[i + 1].startsWith('--')) return { ok: false };
      seenBy = true;
      byFlag = args[++i].trim();
    } else if (a.startsWith('-')) {
      return { ok: false };
    } else {
      pos.push(a);
    }
  }
  if (pos.length !== 2 || !pos[0] || !pos[1]) return { ok: false };
  return { ok: true, ticket: pos[0], logArg: pos[1], projFlag, byFlag };
}

function resolveLogFile(logArg: string): string {
  if (isAbsolute(logArg)) return logArg;
  const inBank = join(bankDir(), logArg);
  if (existsSync(inBank)) return inBank;
  return resolve(logArg);
}

function commentPathFor(logFile: string, logArg: string): string {
  try {
    const rel = relative(realpathSync(bankDir()), realpathSync(logFile));
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel.split(sep).join('/');
  } catch {}
  return logArg;
}

function collectCodeState(cwd: string = process.cwd()): CodeState {
  const br = branch(cwd) || '(detached HEAD)';
  const commit = git('rev-parse', '--short', 'HEAD', { cwd }) || '(no commits)';
  const worktree = git('rev-parse', '--show-toplevel', { cwd }) || cwd;
  const statusRes = gitChecked('status', '--porcelain', { cwd });
  const uncommitted = statusRes.ok && statusRes.out
    ? statusRes.out.split(/\r?\n/).map(l => l.trimStart().replace(/^[MADRCU?!]{1,2}\s+/, '').trim()).filter(Boolean)
    : [];
  const remotes = git('remote', { cwd });
  let unpushed = 'no remote';
  if (remotes) {
    const up = gitChecked('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}', { cwd });
    if (!up.ok || !up.out) {
      unpushed = 'no upstream';
    } else {
      const ahead = gitChecked('rev-list', '--count', '@{u}..HEAD', { cwd });
      const count = ahead.ok ? Number(ahead.out) : NaN;
      unpushed = Number.isFinite(count) && count > 0
        ? `${count} commit${count === 1 ? '' : 's'} ahead of ${up.out}`
        : 'no';
    }
  }
  return { branch: br, commit, worktree, uncommitted, unpushed };
}

export function handoffMain(args: string[]): number {
  const parsedArgs = parseArgs(args);
  if (!parsedArgs.ok) {
    console.error(usageError('handoff', USAGE));
    return 2;
  }
  if (!existsSync(bankDir())) {
    console.error(noBankMsg());
    return 2;
  }
  const proj = parsedArgs.projFlag || project();
  if (!proj || !isProjectName(proj)) {
    console.error(usageError('handoff', `bank: handoff: invalid or unknown project '${proj}'`));
    return 2;
  }
  const id = resolveItemId(proj, parsedArgs.ticket);
  if (!id) {
    console.error(usageError('handoff', `bank: handoff: unknown item '${parsedArgs.ticket}' in ${proj}`));
    return 2;
  }
  const logFile = resolveLogFile(parsedArgs.logArg);
  if (!existsSync(logFile)) {
    console.error(`bank: handoff: log file not found: ${parsedArgs.logArg}`);
    return 2;
  }
  let raw = '';
  try {
    if (!statSync(logFile).isFile()) {
      console.error(`bank: handoff: log path is not a file: ${parsedArgs.logArg}`);
      return 2;
    }
    raw = readFileSync(logFile, 'utf8');
  } catch (e) {
    console.error(`bank: handoff: cannot read log file: ${(e as Error).message}`);
    return 2;
  }

  const { body } = parse(raw);
  const lines = body.split(/\r?\n/);
  const bounds = handoffBounds(lines);
  if (!bounds) {
    console.error(`bank: handoff: missing Handoff: section in ${parsedArgs.logArg}`);
    return 2;
  }
  const sectionLines = lines.slice(bounds.start + 1, bounds.end);
  const errors: string[] = [];
  const missing = missingHandoffGroups(sectionLines);
  if (missing.length) errors.push(`missing required Handoff group(s): ${missing.join(', ')}`);
  const worktreeRoot = git('rev-parse', '--show-toplevel') || repoRoot() || process.cwd();
  const broken = brokenHandoffLinks(sectionLines, {
    logFile,
    bankRoot: bankDir(),
    repoRoot: worktreeRoot,
  });
  for (const link of broken) errors.push(`broken local link in Handoff: ${link}`);
  if (errors.length) {
    for (const err of errors) console.error(`bank: handoff: ${err}`);
    return 2;
  }

  const state = collectCodeState();
  if (state.uncommitted.length) {
    console.error(`warn: handoff has uncommitted changes: ${state.uncommitted.join(', ')}`);
  }
  if (state.unpushed !== 'no' && state.unpushed !== 'no remote') {
    console.error(`warn: handoff has unpushed commits: ${state.unpushed}`);
  }

  writeAtomic(logFile, upsertCodeState(raw, state));

  const commentLogPath = commentPathFor(logFile, parsedArgs.logArg);
  const author = parsedArgs.byFlag || readRoleEntry(orcaTerminalHandle())?.role || 'user';
  const commentText = `HANDOFF: ${commentLogPath}`;
  const res = mutateItem(proj, id, content => ({
    ok: true,
    content: appendComment(content, formatComment(author, commentText)),
  }));
  if (!res.ok) {
    console.error(`bank: handoff: ${res.error}`);
    return res.code || 2;
  }
  console.log(commentText);
  return 0;
}
