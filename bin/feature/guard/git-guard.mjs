// Git guard hook: denies or reminds on git commands that break bank rules.
import { commandsIn } from '../../../guards/global/tool-cap-block/shell-line.mjs';
import { prsByHead } from '../../infra/gh.mjs';
import { git, project } from '../../infra/git.mjs';
import { say } from '../../infra/hook.mjs';
import { claimedBy, KINDS } from '../../entity/backlog.mjs';

/** @typedef {{ verb: string, args: string[], dir: string, source?: string }} GitCall one git command and the directory it runs in; `source`: its arguments as written, when it was found by matching text */

const ARG = String.raw`(?:"[^"]*"|'[^']*'|\S+)`;
const GIT_TEXT = new RegExp(String.raw`\bgit(?:\s+(?:-[Cc]\s+${ARG}|--(?:git-dir|work-tree|namespace|config-env)(?:=\S+|\s+${ARG})|--?[A-Za-z][\w-]*(?:=\S+)?))*\s+(checkout|switch|push|worktree(?=\s+add\b))\b(?=([^;&\n\r|]*))`, 'g');
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);

/** Replaces quoted characters with `_`; `$(...)` and backticks inside double quotes stay unquoted.
 * @param {string} line @param {string[]} open contexts open at line start (`'`, `"`, `$(`, `(`, backtick) */
function maskQuotes(line, open) {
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

/** True when the pipeline stage holding the heredoc, or a later stage, runs a shell.
 * @param {string} masked @param {number} at index of `<<` */
function feedsShell(masked, at) {
  const head = masked.slice(0, at).split(/;|&&|\|\||&/).pop() || '';
  const tail = masked.slice(at).split(/;|&&|\|\||&/)[0];
  return (head + tail).split('|').some(stage => {
    const word = stage.trim().split(/\s+/).find(w => !/^\w+=/.test(w)) || '';
    return SHELLS.has(word.slice(word.lastIndexOf('/') + 1));
  });
}

/** Drops heredoc bodies so text inside them is never matched as a command; a body fed to a shell is kept.
 * @param {string} cmd */
function stripHeredocs(cmd) {
  const out = []; let end = '', dash = false, open = /** @type {string[]} */ ([]);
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

/** The git commands a line runs; text that may run is matched as text and judged in `cwd`.
 * @param {string} line @param {string} cwd @returns {GitCall[]} */
const gitCalls = (line, cwd) => commandsIn(line, cwd).flatMap(({ words, text, dir, inert }) => {
  if (words[0] === 'git' && /^(?:checkout|switch|push|worktree)$/.test(words[1])) return [{ verb: words[1], args: words.slice(2), dir }];
  if (inert) return [];
  const switches = m => /checkout|switch/.test(m[1]);
  return [...stripHeredocs(text).matchAll(GIT_TEXT)].filter((m, _, all) => !switches(m) || m === all.find(switches)).map(m => ({ source: m[2], verb: m[1], args: m[2].trim().split(/\s+/).filter(Boolean).map(a => a.replace(/^["']|["']$/g, '')), dir: cwd }));
});

/** The repo's default branch, from local refs only. @param {string} cwd */
function defaultBranch(cwd) {
  /** @param {string} ref */
  const exists = ref => git('rev-parse', '--verify', '-q', ref, { cwd });
  const named = git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD', { cwd }).replace(/^origin\//, '');
  if (named && exists(`refs/remotes/origin/${named}`)) return named;
  return ['main', 'master'].find(b => exists(`refs/heads/${b}`)) || named || 'main';
}

/** @param {GitCall} call @returns {string} why the switch is denied, '' when it is allowed */
function switchDenial({ verb, args, dir }) {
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

/** @param {string[]} args */
function deletesOnly(args) {
  const refspecs = args.filter(a => !a.startsWith('-')).slice(1);
  return args.includes('--delete') || args.includes('-d') || (refspecs.length > 0 && refspecs.every(r => /^:./.test(r)));
}

/** @param {GitCall} call @param {Set<string>} allowed directory and branch pairs already allowed in this line @returns {string} why the push is denied, '' when it is allowed */
function pushDenial({ args, dir, source = '' }, allowed) {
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

/** @param {GitCall} call @returns {string} the reminder for a new worktree whose branch no item claims, else '' */
function worktreeReminder({ args, dir }) {
  const flag = args[0] === 'add' ? args.findIndex(a => /^-[bB]$/.test(a)) : -1;
  const branch = flag >= 0 ? args[flag + 1] : '';
  const proj = branch && project(dir);
  if (!proj || claimedBy(proj, branch)) return '';
  return `bank: worktree ${branch} has no linked item. If its PR will not merge in this session, run "bank backlog add \\"<title>\\" --kind <${KINDS.join('|')}> --intent \\"<finish line>\\"" then "bank backlog claim <id>" from inside it.`;
}

/** @param {string} input */
function gitGuard(input) {
  let h; try { h = JSON.parse(input); } catch { return; }
  if (!h || h.tool_name !== 'Bash' || !h.tool_input?.command) return;
  const line = String(h.tool_input.command);
  const calls = gitCalls(line, h.cwd || process.cwd());
  const allowed = new Set();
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
