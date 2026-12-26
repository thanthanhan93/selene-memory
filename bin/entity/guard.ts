// Guard entity: the one owner of GUARD.md declarations, the cell map (routed moment and effect pairs) and the effect names.
import { join } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ROOT } from '../infra/roots.ts';
import { dirs } from '../infra/fs.ts';
import { parse } from '../infra/frontmatter.ts';

export const GUARD_FILE = 'GUARD.md';
export const CELLS = { 'prompt-submit': ['block', 'inject'], 'before-tool': ['block'], 'after-tool': ['inject'], 'pre-compact': ['block'], 'subagent-start': ['inject'] };
export const UNROUTED = [{ cli: 'opencode', moment: 'pre-compact', effect: 'block' }, { cli: 'agy', moment: 'pre-compact', effect: 'block' }];
export const MOMENT_OF = { UserPromptSubmit: 'prompt-submit', PreToolUse: 'before-tool', PostToolUse: 'after-tool', PreCompact: 'pre-compact', SubagentStart: 'subagent-start' };
export const EVENTS = Object.keys(CELLS);
export const CLIS = ['claude', 'opencode', 'agy'];
export const CHECK_FILE = 'check.ts';
const LEGACY_CHECK_FILE = 'check.mjs';
export const GUARD_ID_MAX = 60;
export const GUARD_ID_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
export const FIXTURE_NAME_RE = /^[a-z][a-z0-9-]*$/;
export const MATCH_KEYS = ['match-tool', 'match-path', 'match-command', 'match-content'];
export const EFFECTS = ['block', 'inject'];
export const GUARD_BODY_MAX = 2000;
export const guardsDir = (root: string = ROOT) => join(root, 'guards');
export const checkFile = (dir: string): string | null => {
  const file = join(dir, CHECK_FILE);
  return existsSync(file) ? file : null;
};
export const legacyCheckFile = (dir: string): string | null => {
  const file = join(dir, LEGACY_CHECK_FILE);
  return existsSync(file) ? file : null;
};
export const declVersion = (raw: unknown) => createHash('sha256').update(String(raw).replace(/\r\n/g, '\n')).digest('hex').slice(0, 8);

const visible = (n: string) => !n.startsWith('.');
function* guardFolders(root: string = ROOT) {
  const base = guardsDir(root);
  for (const scope of dirs(base).filter(visible).sort()) {
    const sdir = join(base, scope);
    for (const id of dirs(sdir).filter(visible).sort()) yield { id, scope, dir: join(sdir, id) };
  }
}

export interface Guard {
  id: string;
  scope: string;
  dir: string;
  fm: Record<string, any> | null;
  body: string;
  version: string;
  hasCheck: boolean;
  legacyCheck: boolean;
  error?: string;
}

export const guardFoldersWithoutDecl = (root: string = ROOT) => [...guardFolders(root)].filter(f => !existsSync(join(f.dir, GUARD_FILE)));

export function readGuards(root: string = ROOT): Guard[] {
  const out: Guard[] = [];
  for (const { id, scope, dir } of guardFolders(root)) {
    const file = join(dir, GUARD_FILE);
    if (!existsSync(file)) continue;
    let raw;
    try { raw = readFileSync(file, 'utf8'); }
    catch { out.push({ id, scope, dir, fm: null, body: '', version: '', hasCheck: false, legacyCheck: false, error: 'unreadable' }); continue; }
    const { fm, body } = parse(raw);
    out.push({ id, scope, dir, fm, body, version: declVersion(raw), hasCheck: checkFile(dir) !== null, legacyCheck: legacyCheckFile(dir) !== null });
  }
  return out;
}
