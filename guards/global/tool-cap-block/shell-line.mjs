// Owner of how a guard reads a command line: which commands it runs, in which directory, and which of its text is only data. Used by git-guard, pull-main, host-load-block and the read rule in caps.mjs.
// Imports node: builtins only.
import { statSync } from 'node:fs';
import { basename, resolve } from 'node:path';

/** @typedef {{ items: Item[], fed: boolean }} Sub a `$(...)`, backtick or process substitution; `fed` when its stdin is what the outer command writes */
/** @typedef {{ text: string, raw: string, start: number, vars: boolean, subs: Sub[] }} Word `text` has the quotes removed; `vars` when the value depends on a variable */
/** @typedef {{ op: string, target: Word, body: string, vars: boolean, subs: Sub[] }} Redirect */
/** @typedef {{ kind: string, raw: string, src: string, end: number, words: Word[], assigns: Word[], redirs: Redirect[], lists: Item[][] }} Node */
/** @typedef {{ op: string, stages: Node[], background: boolean }} Item */
/** @typedef {{ kind: '' | 'pipe' | 'file' | 'text' | 'args', from: Node[], file?: Word, texts: string[] }} Stdin */
/** @typedef {{ dir: string | null, stdin: Stdin, depth: number }} At */
/** @typedef {{ words: Word[], node: Node, at: At, base: Omit<Command, 'verb' | 'inert' | 'scripts'>, fed: boolean, dynamic: boolean }} Call `fed` when its stdin or arguments come from a pipe; `dynamic` when an argument is computed */
/**
 * One command a line runs, or text of the line that a caller must match as text.
 * `head`: program name, '' for text; `verb`, `args`: of git, the subcommand and its arguments; `raw`, `here`: source text and heredoc text;
 * `dir`: where it runs, null when that cannot be told; `inert`: nothing executes its text; `scripts`: files it executes.
 * @typedef {{ head: string, verb: string, args: string[], raw: string, here: string, dir: string | null, inert: boolean, stdin: Stdin['kind'], scripts: string[] }} Command
 */

const MAX_DEPTH = 6;
const OPENERS = /(?:if|while|until|for|select|case|function|coproc|time|!|\{|\[\[)(?=\s|$)/y;
const CLOSERS = new Set(['then', 'elif', 'else', 'fi', 'do', 'done', 'esac', '}']);
const REDIRECT = /\d*(?:&>>|&>|<<<|<<-|<<|<>|<&|>&|>>|>\||<(?!\()|>(?!\())/y;

/** Parses shell text into and-or lists of pipelines; throws when it cannot be sure of the split.
 * @param {string} src @param {number} depth */
function scanner(src, depth) {
  let i = 0, vars = 0;
  /** @type {{ redirect: Redirect, end: string, dash: boolean, quoted: boolean }[]} */
  const pending = [];
  /** @returns {never} */
  const fail = () => { throw new Error('cannot split the line'); };
  if (depth > MAX_DEPTH) fail();
  /** @param {RegExp} re */
  const eat = re => {
    re.lastIndex = i;
    const m = re.exec(src);
    if (m) i += m[0].length;
    return m;
  };

  const newline = () => {
    i++;
    for (const { redirect, end, dash, quoted } of pending.splice(0)) {
      const lines = [];
      while (i < src.length) {
        const at = src.indexOf('\n', i), stop = at < 0 ? src.length : at;
        const line = dash ? src.slice(i, stop).replace(/^\t+/, '') : src.slice(i, stop);
        i = at < 0 ? src.length : at + 1;
        if (line === end) break;
        if (line.startsWith(`${end})`)) fail();
        lines.push(line);
      }
      redirect.body = lines.join('\n');
      if (!quoted) Object.assign(redirect, scanner(redirect.body, depth + 1).expansions());
    }
  };
  const blank = () => {
    for (;;) {
      eat(/(?:[ \t\r]|\\\n)+/y);
      if (src[i] !== '#') return;
      eat(/[^\n]*/y);
    }
  };
  const blankLines = () => { blank(); while (src[i] === '\n') { newline(); blank(); } };

  /** @param {Word} word @param {boolean} fed */
  const substitution = (word, fed) => {
    const from = i, waiting = pending.length;
    i += 2;
    const items = list([')']);
    i++;
    if (pending.length !== waiting) fail();
    word.subs.push({ items, fed });
    word.text += src.slice(from, i);
  };
  /** Reads `((...))`; two words side by side make it a nested subshell, not arithmetic. */
  const arithmetic = () => {
    const m = eat(/\(\([^'"`;]*?\)\)/y);
    return m && !/\w\s+[\w$]/.test(m[0]) ? m[0] : fail();
  };
  /** Reads what starts at `$` or a backtick. @param {Word} word */
  const expand = word => {
    if (src[i] === '`') {
      const m = eat(/`((?:[^\\`]|\\[\s\S])*)`/y) || fail();
      const inner = scanner(m[1].replace(/\\([`\\$])/g, '$1'), depth + 1).all();
      vars += inner.vars;
      word.subs.push({ items: inner.items, fed: false });
      word.text += m[0];
      return;
    }
    if (src.startsWith('$((', i)) { i++; word.text += '$' + arithmetic(); }
    else if (src[i + 1] === '(') substitution(word, false);
    else {
      const m = eat(/\$\{[^`'"\\{}()]*\}|\$(?:\w+|[@*])/y);
      if (m) vars++; else if (src[i + 1] === '{') fail();
      word.text += m ? m[0] : src[i++];
    }
  };
  /** @param {Word} word @param {string} close */
  const quoted = (word, close) => {
    while (i < src.length) {
      const c = src[i];
      if (c === close) { i++; return; }
      if (c === '\\') {
        const next = src[i + 1] ?? fail();
        if (next !== '\n') word.text += '$`"\\'.includes(next) ? next : c + next;
        i += 2;
      } else if (c === '$' || c === '`') expand(word);
      else {
        if (c === '\n' && pending.length) fail();
        word.text += c; i++;
      }
    }
    if (close) fail();
  };
  /** @returns {Word} */
  const readWord = () => {
    const start = i, before = vars;
    /** @type {Word} */
    const word = { text: '', raw: '', start, vars: false, subs: [] };
    while (i < src.length) {
      const c = src[i];
      if (c === '\\') {
        const next = src[i + 1] ?? fail();
        if (next !== '\n') word.text += next;
        i += 2;
      } else if (c === "'") {
        const m = eat(/'([^']*)'/y) || fail();
        if (pending.length && m[1].includes('\n')) fail();
        word.text += m[1];
      } else if (c === '"') { i++; quoted(word, '"'); }
      else if (src.startsWith("$'", i)) {
        const m = eat(/\$'((?:[^\\']|\\[\s\S])*)'/y) || fail();
        if (/\\[^nrt'"\\]/.test(m[1])) vars++;
        word.text += m[1].replace(/\\([nrt'"\\])/g, (_, e) => ({ n: '\n', r: '\r', t: '\t' })[e] ?? e);
      } else if (src.startsWith('$"', i)) i++;
      else if (c === '$' || c === '`') expand(word);
      else if ((c === '<' || c === '>') && src[i + 1] === '(') substitution(word, c === '>');
      else if (/[\s;&|<>()]/.test(c)) break;
      else { word.text += c; i++; }
    }
    if (i === start) fail();
    word.raw = src.slice(start, i);
    word.vars = vars > before;
    return word;
  };
  /** @returns {Redirect | null} */
  const readRedirect = () => {
    const op = eat(REDIRECT)?.[0].replace(/^\d+/, '');
    if (!op) return null;
    blank();
    const target = readWord();
    /** @type {Redirect} */
    const redirect = { op, target, body: op === '<<<' ? target.text : '', vars: target.vars, subs: [] };
    if (op === '<<' || op === '<<-') pending.push({ redirect, end: target.text, dash: op === '<<-', quoted: target.raw !== target.text });
    return redirect;
  };

  /** @param {string} kind @param {number} start @param {Item[][]} lists @param {Word[]} [words] @returns {Node} */
  const compound = (kind, start, lists, words = []) => {
    const node = { kind, raw: src.slice(start, i), src, end: i, words, assigns: [], redirs: [], lists };
    for (;;) {
      blank();
      const r = readRedirect();
      if (!r) return node;
      node.redirs.push(r);
    }
  };
  /** @param {number} start @param {Word} name */
  const definition = (start, name) => {
    blankLines();
    return compound('function', start, [[{ op: '', stages: [command()], background: false }]], [name]);
  };
  /** @param {string} word */
  const expect = word => { if (!src.startsWith(word, i)) fail(); i += word.length; };

  /** @returns {Node} */
  const command = () => {
    blank();
    const start = i;
    if (src.startsWith('((', i)) { arithmetic(); return compound('test', start, []); }
    if (src[i] === '(') { i++; const body = list([')']); i++; return compound('subshell', start, [body]); }
    const opener = eat(OPENERS)?.[0];
    if (!opener) return simple(start);
    if (opener === '!') return command();
    if (opener === 'time') { eat(/\s+-p(?=\s)/y); return command(); }
    if (opener === '{') { const body = list(['}']); i++; return compound('brace', start, [body]); }
    if (opener === 'if') {
      const lists = [];
      for (let end = ''; end !== 'fi';) {
        if (end !== 'else') { lists.push(list(['then'])); expect('then'); }
        lists.push(list(end === 'else' ? ['fi'] : ['elif', 'else', 'fi']));
        end = (eat(/elif|else|fi/y) || fail())[0];
      }
      return compound('if', start, lists);
    }
    if (opener === 'while' || opener === 'until') {
      const test = list(['do']); expect('do');
      const body = list(['done']); expect('done');
      return compound(opener, start, [test, body]);
    }
    if (opener === 'for' || opener === 'select') {
      const words = [];
      blank();
      if (!eat(/\(\([^\n'"`]*?\)\)/y)) {
        readWord(); blankLines();
        if (eat(/in(?=\s)/y)) for (blank(); i < src.length && !/[;\n]/.test(src[i]); blank()) words.push(readWord());
      }
      blank(); eat(/;/y); blankLines(); expect('do');
      const body = list(['done']); expect('done');
      return compound('for', start, [body], words);
    }
    if (opener === 'function') { blank(); const name = readWord(); blank(); eat(/\(\s*\)/y); return definition(start, name); }
    if (opener === '[[') {
      const words = [];
      for (;;) {
        blankLines();
        if (/^[<>]\(/.test(src.slice(i, i + 2))) fail();
        if (/[()<>&|!]/.test(src[i])) { i++; continue; }
        const word = readWord();
        if (word.raw === ']]') return compound('test', start, [], words);
        words.push(word);
      }
    }
    return fail();
  };
  /** @param {number} start @returns {Node} */
  const simple = start => {
    /** @type {Node} */
    const node = { kind: 'simple', raw: '', src, end: i, words: [], assigns: [], redirs: [], lists: [] };
    for (;;) {
      blank();
      const r = readRedirect();
      if (r) { node.redirs.push(r); node.end = i; continue; }
      if (i >= src.length || /[\n;&|)]/.test(src[i])) break;
      if (src[i] === '(') {
        if (node.words.length !== 1 || node.assigns.length || !eat(/\(\s*\)/y)) fail();
        return definition(start, node.words[0]);
      }
      const word = readWord();
      if (!node.words.length && /^\w+\+?=/.test(word.raw)) node.assigns.push(word); else node.words.push(word);
      node.end = i;
    }
    if (node.end === start || CLOSERS.has(node.words[0]?.raw)) fail();
    node.raw = src.slice(start, node.end);
    return node;
  };
  /** @param {string[]} closers @returns {Item[]} */
  const list = closers => {
    /** @type {Item[]} */
    const items = [];
    const closed = () => closers.some(c => src.startsWith(c, i) && (c === ')' || !/[^\s;&|()<>]/.test(src[i + c.length] ?? ' ')));
    for (let op = ';', separated = true; ;) {
      blankLines();
      if (i >= src.length ? !closers.length : closed()) { if (op !== ';') fail(); return items; }
      if (i >= src.length || !separated) fail();
      const stages = [command()];
      for (blank(); eat(/\|&?(?!\|)/y); blank()) { blankLines(); stages.push(command()); }
      const item = { op, stages, background: false };
      items.push(item);
      const sep = eat(/&&|\|\||;(?!;)|&/y)?.[0];
      op = sep === '&&' || sep === '||' ? sep : ';';
      item.background = sep === '&';
      separated = !!sep || src[i] === '\n';
    }
  };
  return {
    all: () => { const items = list([]); if (pending.length) fail(); return { items, vars }; },
    expansions: () => { const word = { text: '', raw: '', start: 0, vars: false, subs: [] }; quoted(word, ''); return { subs: word.subs, vars: vars > 0 }; },
  };
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const INTERPRETER = /^(?:node|nodejs|deno|bun|tsx|ts-node|python[\d.]*|ruby|perl|php|osascript)$/;
const INLINE_CODE = /^(?:-\w*[cep]|--eval|--print)$/;
const RUNS_PROGRAMS = /exec|spawn|system|popen|subprocess|eval|Function|\bvm\b|`/i;
/** Commands that run their arguments as a command: their options that take a value, and how many operands come before the command. */
const WRAPPERS = new Map(Object.entries({
  timeout: { values: ['-k', '--kill-after', '-s', '--signal'], operands: 1 }, gtimeout: { values: ['-k', '--kill-after', '-s', '--signal'], operands: 1 },
  nice: { values: ['-n', '--adjustment'] }, ionice: { values: ['-c', '-n'] }, stdbuf: { values: ['-i', '-o', '-e'] }, caffeinate: { values: ['-t', '-w'] },
  env: { values: ['-u', '--unset'] }, sudo: { values: ['-u', '--user', '-g', '--group', '-h', '-p', '-C', '-T'] }, doas: { values: ['-u'] },
  xargs: { values: ['-I', '-n', '-P', '-L', '-d', '-E', '-s', '-a', '-R', '-J'] }, time: { values: ['-o', '-f'] }, exec: { values: ['-a'] },
  nohup: {}, setsid: {}, command: {}, builtin: {}, noglob: {}, nocorrect: {},
}));
/** Commands that never execute their arguments or stdin. */
const INERT = new Set(('echo printf cat tac nl head tail wc cut tr uniq sort grep egrep fgrep rg sed awk gawk mawk jq diff cmp comm rev column paste ls find tree stat file du df '
  + 'rm rmdir mkdir touch chmod chown cp mv ln install tee mktemp basename dirname realpath readlink pwd date sleep seq true false : test [ read wait kill exit return break continue shift '
  + 'md5 shasum sha256sum base64 xxd od which type ps id whoami uname hostname pbcopy bank').split(' '));
/** Arguments that make one of those commands execute something. */
const EXECUTING_ARG = new Map(Object.entries({
  find: /^-(?:exec|ok)/, rg: /^--pre(?:=|$)/, sort: /^--compress-program/,
  sed: /(?:^|[;{}\n\d$/])\s*e(?:\s|$)|([^\w\s])[gpiIm\d]*e[gpiIm\d]*(?:$|[;}\n])/, awk: /system\s*\(|(?<!\|)\|(?!\|)|^-[fi]/, gawk: /system\s*\(|(?<!\|)\|(?!\|)|^-[fi]/, mawk: /system\s*\(|(?<!\|)\|(?!\|)|^-[fi]/,
}));
const GH_DATA = new Set(['pr', 'issue', 'api', 'release', 'run', 'workflow', 'repo', 'search', 'label', 'auth', 'status']);
const WRITERS = new Set(['tee', 'cp', 'mv', 'ln', 'install', 'sed']);
/** Files that git or a new shell runs without being named in the line. */
const RUN_LATER = /(?:^|\/)hooks\/|(?:^|\/)\.\w*(?:rc|profile|env|login)$/;
const GIT_DATA = new Set(('add am apply blame branch cat-file check-ignore checkout cherry-pick clean clone commit describe diff fetch for-each-ref format-patch grep init log ls-files ls-remote ls-tree merge merge-base mv '
  + 'notes pull push range-diff reflog remote reset restore rev-list rev-parse revert rm shortlog show show-ref stash status switch symbolic-ref tag update-ref worktree').split(' '));
/** Subcommands whose arguments are refs and paths, never free text. */
const GIT_REFS = new Set(['checkout', 'push', 'switch', 'worktree']);
const GIT_EXECUTING_ARG = /^-O|^--(?:upload-pack|receive-pack|exec|open-files-in-pager)/;
const GIT_DATA_CONFIG = /^(?:user|author|committer|commit|tag|color|init|advice|push|fetch|pull|branch|safe)\./i;
const GIT_VALUE_OPTIONS = new Set(['--git-dir', '--work-tree', '--namespace', '--config-env']);

/** @type {Stdin} */
const TERMINAL = { kind: '', from: [], texts: [] };

/** The directory `path` names from `base`, null when it is not an existing one or cannot be told. @param {string | null} base @param {string} path */
function directory(base, path) {
  const home = path.match(/^~(?=\/|$)/) ? process.env.HOME + path.slice(1) : path;
  if (base === null && !home.startsWith('/')) return null;
  const dir = resolve(base ?? '/', home);
  try { return statSync(dir).isDirectory() ? dir : null; } catch { return null; }
}

/** @param {string[]} args @param {string | null} dir */
function gitCall(args, dir) {
  let k = 0, data = true;
  for (; k < args.length && args[k].startsWith('-'); k++) {
    if (args[k] === '-C') dir = directory(dir, args[++k] ?? '');
    else if (args[k] === '-c') data = GIT_DATA_CONFIG.test(args[++k] ?? '') && data;
    else if (args[k].startsWith('--config-env')) data = false;
    if (GIT_VALUE_OPTIONS.has(args[k])) k++;
  }
  const verb = args[k] ?? '', rest = args.slice(k + 1);
  return { verb, args: rest, dir, inert: data && (!verb || GIT_DATA.has(verb)) && !rest.some(a => GIT_EXECUTING_ARG.test(a)) };
}

/** True when nothing executes the command's arguments or stdin. @param {string} head @param {string[]} args */
const isInert = (head, args) => (head === 'gh' || head === 'gh-axi' ? GH_DATA.has(args[0]) : INERT.has(head) && !args.some(a => EXECUTING_ARG.get(head)?.test(a)));

/** Every heredoc and here-string text under a parsed value. @param {unknown} x @returns {string[]} */
const texts = x => {
  if (Array.isArray(x)) return x.flatMap(texts);
  if (!x || typeof x !== 'object') return [];
  const body = /** @type {{ body?: string }} */ (x).body;
  return [...(body ? [body] : []), ...Object.values(x).flatMap(texts)];
};

/** The commands `line` runs when started in `cwd`, including those inside substitutions, loops, wrappers and text fed to a shell.
 * A line that cannot be split for certain comes back as one command with no `head` that holds the whole line, so callers match it as text.
 * @param {string} line @param {string} cwd @returns {Command[]} */
export function commandsIn(line, cwd) {
  /** @type {Command[]} */
  const found = [];
  /** @type {{ name: string, docs: string[] }[]} */
  const written = [];
  /** `at` is set when a shell executes the file. @type {{ name: string, at: At | null }[]} */
  const ran = [];
  let traced = true;

  /** @param {Partial<Command>} c */
  const emit = c => { found.push({ head: '', verb: '', args: [], raw: '', here: '', dir: null, inert: false, stdin: '', scripts: [], ...c }); };
  /** @param {string} raw @param {string | null} dir */
  const keep = (raw, dir) => emit({ raw, dir, inert: true });
  /** @param {Node[]} from @returns {Stdin} */
  const pipe = from => ({ kind: 'pipe', from, texts: [] });

  /** Reads text a shell executes; returns the directory it ends in. @param {string} text @param {At} at */
  const shellText = (text, at) => {
    let items;
    try { items = scanner(text, at.depth + 1).all().items; } catch {
      traced = false;
      emit({ raw: text, dir: at.dir });
      emit({ raw: line });
      return null;
    }
    return walk(items, { ...at, depth: at.depth + 1 });
  };
  /** @param {Item[]} items @param {At} at */
  const walk = (items, at) => {
    let dir = at.dir, before = dir, moved = false, unsure = false, onlyMoves = true;
    for (const [n, item] of items.entries()) {
      if (item.op === ';') { before = dir; moved = false; unsure = false; onlyMoves = true; }
      else if (item.op === '||') { if (moved && unsure) dir = null; onlyMoves = false; }
      let after = dir;
      if (item.stages.length === 1) after = visit(item.stages[0], { ...at, dir });
      else item.stages.forEach((stage, k) => visit(stage, { ...at, dir, stdin: k ? pipe(item.stages.slice(0, k)) : at.stdin }));
      if (after !== dir) { moved = true; unsure ||= !onlyMoves; } else onlyMoves = false;
      dir = item.op === '||' && after !== dir ? null : after;
      const next = items[n + 1]?.op ?? ';';
      if (next === ';') dir = item.background ? before : moved && unsure ? null : dir;
    }
    return dir;
  };
  /** @param {{ subs: Sub[] }[]} holders @param {Node} node @param {At} at */
  const substitutions = (holders, node, at) => {
    for (const { items, fed } of holders.flatMap(h => h.subs)) walk(items, fed ? { ...at, stdin: pipe([...at.stdin.from, node]) } : at);
  };
  /** @param {Node} node @param {At} at @returns {Stdin} */
  const stdinOf = (node, at) => {
    const last = node.redirs.filter(r => r.op.startsWith('<') && r.op !== '<&').at(-1);
    if (!last) return at.stdin;
    return last.op.startsWith('<<') ? { kind: 'text', from: [], texts: [last.body] } : { kind: 'file', from: [], file: last.target, texts: [] };
  };
  /** @param {string} path @param {Node} node @param {At} at */
  const writes = (path, node, at) => {
    if (RUN_LATER.test(path)) traced = false;
    written.push({ name: basename(path), docs: texts([node.redirs, at.stdin.from]) });
  };

  /** Records what a node does and returns the directory after it. @param {Node} node @param {At} at @returns {string | null} */
  const visit = (node, at) => {
    substitutions([...node.assigns, ...node.words, ...node.redirs.map(r => r.target), ...node.redirs], node, at);
    for (const { op, target } of node.redirs) if (op.includes('>') && !(op === '>&' && /^(?:\d+|-)$/.test(target.text))) writes(target.text, node, at);
    const inner = { ...at, stdin: stdinOf(node, at) };
    if (node.kind === 'simple') {
      for (const a of node.assigns) emit({ raw: a.raw, dir: at.dir, inert: !node.words.length });
      return run(node.words, node, inner);
    }
    if (inner.stdin.kind === 'text') emit({ here: inner.stdin.texts[0], dir: at.dir });
    if (node.words.length) keep(node.words.map(w => w.raw).join(' '), at.dir);
    if (node.kind === 'function' && (INERT.has(node.words[0].text) || node.words[0].text === 'git')) traced = false;
    if (node.kind === 'while' && node.lists.flat().every(idle)) emit({ head: 'while', raw: node.raw, dir: at.dir });
    let dir = at.dir, moved = false;
    for (const [n, items] of node.lists.entries()) {
      const start = n > 1 && moved ? null : dir;
      dir = walk(items, { ...inner, dir: start });
      moved ||= dir !== start;
    }
    if (node.kind === 'subshell') return at.dir;
    return node.kind === 'brace' || !moved ? dir : null;
  };
  /** @param {Item} item */
  const idle = item => item.stages.length === 1 && item.stages[0].words.length === 1 && ['true', ':'].includes(item.stages[0].words[0].raw);

  /** Records a program that executes `scripts`; `shell` when it reads them as shell text. @param {Call} call @param {string[]} scripts @param {boolean} shell */
  const executes = ({ base, at }, scripts, shell) => {
    emit({ ...base, scripts });
    for (const s of new Set([...scripts, ...base.args])) ran.push({ name: basename(s), at: shell && scripts.includes(s) ? at : null });
    return at.dir;
  };
  /** @param {Call} call @param {{ values?: string[], operands?: number }} options */
  const runWrapped = ({ words, node, at, base }, { values = [], operands = 0 }) => {
    let k = 1;
    for (let left = operands; k < words.length; k++) {
      const { text } = words[k];
      if (/^-./.test(text)) { if (values.includes(text)) k++; } else if (!/^\w+=/.test(text) && left-- <= 0) break;
    }
    emit({ raw: node.src.slice(words[0].start, words[k]?.start ?? node.end), dir: at.dir });
    const after = run(words.slice(k), node, base.head === 'xargs' ? { ...at, stdin: { ...at.stdin, kind: 'args' } } : at);
    return ['command', 'builtin'].includes(base.head) ? after : at.dir;
  };
  /** @param {Call} call */
  const runShell = call => {
    const { words, node, at, base, fed, dynamic } = call, { args } = base, { stdin } = at, rest = words.slice(1);
    let k = 0, code = false, reads = false;
    for (; k < args.length && /^[-+]./.test(args[k]); k++) {
      if (args[k].startsWith('--')) { if (/^--(?:rcfile|init-file)$/.test(args[k])) k++; continue; }
      code ||= args[k].includes('c');
      reads ||= args[k].includes('s');
      if (args[k].endsWith('o')) k++;
    }
    const operand = rest[k];
    texts([stdin.from, rest]).concat(stdin.texts).forEach(t => shellText(t, { ...at, stdin: TERMINAL }));
    if (code && operand) {
      if (stdin.kind === 'args') traced = false;
      if (rest[k + 1]) keep(node.src.slice(rest[k + 1].start, node.end), at.dir);
      shellText(operand.text, at);
      return at.dir;
    }
    if (fed || dynamic) traced = false;
    if (operand && !reads && operand.text !== '-') return executes(call, [operand.text], true);
    return executes(call, stdin.file ? [stdin.file.text] : [], true);
  };
  /** Records an interpreter or a program this module does not know. @param {Call} call */
  const runProgram = call => {
    const { words, node, at, base, fed, dynamic } = call, { head, args, raw } = base, { stdin } = at;
    const interpreter = INTERPRETER.test(head), inline = interpreter && args.some(a => INLINE_CODE.test(a));
    if (dynamic || node.redirs.some(r => r.op.startsWith('<') && r.vars)) traced = false;
    if (stdin.kind === 'args' || (fed && (!inline || RUNS_PROGRAMS.test(raw)))) traced = false;
    if (!interpreter) return executes(call, words[0].text.includes('/') ? [words[0].text] : [], true);
    const operand = args.findIndex((a, k) => !a.startsWith('-') && !args[k - 1]?.startsWith('-'));
    const files = operand < 0 || args.includes('--test') ? args : args.slice(0, operand + 1);
    return executes(call, [...files.filter(a => !a.startsWith('-')), ...(stdin.file ? [stdin.file.text] : [])], false);
  };
  /** Classifies one command by its first word and returns the directory after it. @param {Word[]} words @param {Node} node @param {At} at @returns {string | null} */
  const run = (words, node, at) => {
    if (!words.length) return at.dir;
    const { dir, stdin } = at, head = basename(words[0].text), rest = words.slice(1), args = rest.map(w => w.text);
    const base = { head, args, raw: node.src.slice(words[0].start, node.end), here: stdin.texts.join('\n'), dir, stdin: stdin.kind };
    const call = { words, node, at, base, fed: stdin.kind === 'pipe' || stdin.kind === 'args', dynamic: rest.some(w => w.vars || w.subs.length > 0) };
    if (words[0].vars || words[0].subs.length) {
      traced = false;
      texts(words[0]).forEach(t => shellText(t, at));
      emit({ ...base, head: '' });
      return dir;
    }
    if (WRAPPERS.has(head)) return runWrapped(call, WRAPPERS.get(head));
    if (head === 'cd' || head === 'pushd') {
      const target = args.find(a => !/^-./.test(a));
      return target === '-' || (head === 'pushd' && !target) ? null : directory(dir, target ?? '~');
    }
    if (head === 'popd') return null;
    if (head === 'eval') return shellText(args.join(' '), at);
    if (head === 'source' || head === '.') {
      if (call.dynamic) traced = false;
      texts(rest).forEach(t => shellText(t, at));
      return executes(call, args.slice(0, 1), true);
    }
    if (SHELLS.has(head)) return runShell(call);
    if (head === 'git') { emit({ ...base, ...gitCall(args, dir) }); return dir; }
    if (!isInert(head, args)) return runProgram(call);
    if (WRITERS.has(head)) args.forEach(a => writes(a, node, at));
    emit({ ...base, inert: true });
    return dir;
  };

  try {
    walk(scanner(line, 0).all().items, { dir: cwd, stdin: TERMINAL, depth: 0 });
  } catch {
    found.length = 0;
    emit({ raw: line });
    return found;
  }
  const followed = new Set();
  for (const { name, at } of ran) {
    for (const file of written.filter(w => w.name === name)) {
      traced = false;
      if (!at) continue;
      for (const doc of file.docs) {
        const key = `${at.dir}\n${doc}`;
        if (!followed.has(key)) { followed.add(key); shellText(doc, at); }
      }
    }
  }
  return traced ? found : found.map(c => ({ ...c, inert: c.inert && c.head === 'git' && GIT_REFS.has(c.verb) }));
}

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
export function stripHeredocs(cmd) {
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
