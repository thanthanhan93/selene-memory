// Git guard hook: denies or reminds on git commands that break bank rules.
import { commandsIn } from '../../infra/shell-line.ts';
import { prsByHead } from '../../infra/gh.ts';
import { git, project } from '../../infra/git.ts';
import { say } from '../../infra/hook.ts';
import { claimedBy, KINDS } from '../../entity/backlog.ts';
import { isRecord } from '../../infra/util.ts';

interface GitCall { verb: string; args: string[]; dir: string; source?: string }

const ARG = String.raw`(?:"[^"]*"|'[^']*'|\S+)`;
const GIT_TEXT = new RegExp(String.raw`\bgit(?:\s+(?:-[Cc]\s+${ARG}|--(?:git-dir|work-tree|namespace|config-env)(?:=\S+|\s+${ARG})|--?[A-Za-z][\w-]*(?:=\S+)?))*\s+(checkout|switch|push|worktree(?=\s+add\b))\b(?=([^;&\n\r|]*))`, 'g');
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);

function maskQuotes(line: string, open: string[]) {
  const stack = [...open];
  let masked = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i], top = stack[stack.length - 1];
    if (top === "'") {
      if (c === "'") stack.pop();
      masked += '_';
    } else if (c === '\\') {
      masked += '__'; i++;
    } else if (c === '$' && line[i + 1] === '(') {
      stack.push('$('); masked += '$('; i++;
    } else if (c === '`') {
      if (top === '`') stack.pop(); else stack.push('`');
      masked += c;
    } else if (top === '"') {
      if (c === '"') stack.pop();
      masked += '_';
    } else if (c === '"' || c === "'") {
      stack.push(c); masked += '_';
    } else {
      if (c === '(' && (top === '$(' || top === '(')) stack.push('(');
      else if (c === ')' && (top === '$(' || top === '(')) stack.pop();
      masked += c;
    }
  }
  return { masked: masked.slice(0, line.length), open: stack };
}

function feedsShell(masked: string, at: number) {
  const head = masked.slice(0, at).split(/;|&&|\|\||&/).pop() || '';
  const tail = masked.slice(at).split(/;|&&|\|\||&/)[0];
  return (head + tail).split('|').some(stage => {
    const word = stage.trim().split(/\s+/).find(w => !/^\w+=/.test(w)) || '';
    return SHELLS.has(word.slice(word.lastIndexOf('/') + 1));
  });
}

function stripHeredocs(cmd: string) {
  const out: string[] = []; let end = '', dash = false, open: string[] = [];
  for (const line of cmd.split('\n')) {
    if (end) {
      if ((dash ? line.replace(/^\t+/, '') : line).trimEnd() === end) end = '';
      continue;
    }
    out.push(line);
    const m = maskQuotes(line, open);
    open = m.open;
    const at = m.masked.search(/(?<!<)<<(?!<)/);
    if (at < 0 || feedsShell(m.masked, at)) continue;
    const hm = line.slice(at).match(/^<<(-?)\s*(?:"([^"]+)"|'([^']+)'|\\?([\w.-]+))/);
    if (hm) { dash = hm[1] === '-'; end = hm[2] || hm[3] || hm[4]; }
  }
  return out.join('\n');
}

const gitCalls = (line: string, cwd: string): GitCall[] => commandsIn(line, cwd).flatMap(({ words, text, dir, inert }) => {
  if (words[0] === 'git' && /^(?:checkout|switch|push|worktree)$/.test(words[1])) return [{ verb: words[1], args: words.slice(2), dir }];
  if (inert) return [];
  const switches = (m: RegExpExecArray) => /checkout|switch/.test(m[1]);
  return [...stripHeredocs(text).matchAll(GIT_TEXT)].filter((m, _, all) => !switches(m) || m === all.find(switches)).map(m => ({ source: m[2], verb: m[1], args: m[2].trim().split(/\s+/).filter(Boolean).map(a => a.replace(/^["']|["']$/g, '')), dir: cwd }));
});

function defaultBranch(cwd: string) {
  const exists = (ref: string) => git('rev-parse', '--verify', '-q', ref, { cwd });
  const named = git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD', { cwd }).replace(/^origin\//, '');
  if (named && exists(`refs/remotes/origin/${named}`)) return named;
  return ['main', 'master'].find(b => exists(`refs/heads/${b}`)) || named || 'main';
}

function switchDenial({ verb, args, dir }: GitCall): string {
  const [gitDir, commonDir] = git('rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', { cwd: dir }).split(/\r?\n/);
  if (!gitDir || gitDir !== commonDir || args.includes('--')) return '';
  const cur = git('rev-parse', '--abbrev-ref', 'HEAD', { cwd: dir });
  if (!cur) return '';
  const def = defaultBranch(dir);
  const hasCreate = args.some(a => /^-[bBcC]/.test(a) || /^--(create|force-create)\b/.test(a));
  const target = args.find(a => !a.startsWith('-'));
  const allowedTarget = !hasCreate && (target === cur || target === def);
  const restore = verb === 'checkout' && !target && !hasCreate && !args.includes('-');
  if (allowedTarget || restore) return '';
  const worktree = 'Use a worktree: git worktree add .worktrees/<b> -b <b>; restore files with git restore or checkout -- <file>.';
  return cur === def
    ? `git-guard: main checkout stays on ${cur} (parallel sessions share it). ${worktree}`
    : `git-guard: main checkout is on ${cur}; switch back to ${def} first (git switch ${def}). ${worktree}`;
}

function deletesOnly(args: string[]): boolean {
  const refspecs = args.filter(a => !a.startsWith('-')).slice(1);
  return args.includes('--delete') || args.includes('-d') || (refspecs.length > 0 && refspecs.every(r => /^:./.test(r)));
}

function pushDenial({ args, dir, source = '' }: GitCall, allowed: Set<string>): string {
  if (!/["'`#(\\]/.test(source) && deletesOnly(args)) return '';
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD', { cwd: dir });
  if (!branch || ['main', 'master', 'HEAD'].includes(branch)) return '';
  const def = defaultBranch(dir);
  const pair = `${dir}\n${branch}`;
  if (branch === def || allowed.has(pair)) return '';
  allowed.add(pair);
  const { ok, prs } = prsByHead(dir, branch);
  if (!ok || !prs.some(p => p.state === 'MERGED') || prs.some(p => p.state === 'OPEN')) return '';
  return `git-guard: PR for ${branch} is merged; branch a new one from updated ${def} (git fetch && git worktree add .worktrees/<new> -b <new> origin/${def}).`;
}

function worktreeReminder({ args, dir }: GitCall): string {
  const flag = args[0] === 'add' ? args.findIndex(a => /^-[bB]$/.test(a)) : -1;
  const branch = flag >= 0 ? args[flag + 1] : '';
  const proj = branch && project(dir);
  if (!proj || claimedBy(proj, branch)) return '';
  return `bank: worktree ${branch} has no linked item. If its PR will not merge in this session, run "bank backlog add \\"<title>\\" --kind <${KINDS.join('|')}> --intent \\"<finish line>\\"" then "bank backlog claim <id>" from inside it.`;
}

function gitGuard(input: string | undefined) {
  let parsed: unknown;
  try { parsed = JSON.parse(input ?? ''); } catch { return; }
  if (!isRecord(parsed) || parsed.tool_name !== 'Bash') return;
  const toolInput = parsed.tool_input;
  if (!isRecord(toolInput) || !toolInput.command) return;
  const line = String(toolInput.command);
  const calls = gitCalls(line, typeof parsed.cwd === 'string' && parsed.cwd ? parsed.cwd : process.cwd());
  const allowed = new Set<string>();
  for (const call of calls) {
    const reason = ['checkout', 'switch'].includes(call.verb) ? switchDenial(call) : call.verb === 'push' ? pushDenial(call, allowed) : '';
    if (!reason) continue;
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason }
    }));
    return;
  }
  const reminder = calls.filter(c => c.verb === 'worktree').map(worktreeReminder).find(Boolean);
  if (reminder) say('PreToolUse', reminder);
}

export { gitGuard };
