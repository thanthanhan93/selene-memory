// Owner of how a guard splits a command line into the commands it runs. Used by git-guard, pull-main, host-load-block and the read rule in caps.mjs.
// Imports node: builtins only.
import { statSync } from 'node:fs';
import { basename, resolve } from 'node:path';

/**
 * `words`: the command without quotes, redirects and git options before the subcommand; empty when only `text` is known;
 * `text`: its source with its heredocs; `inert`: that text is only data, else the caller matches it with a text rule;
 * `dir`: where it runs, the starting directory when that cannot be told; `stdin`: what feeds it.
 * @typedef {{ words: string[], text: string, dir: string, inert: boolean, stdin: '' | 'data' | 'file' }} Command
 */

/** Commands that never execute their arguments or stdin, unless EXECUTES matches them. */
const INERT = new Set(('echo printf cat head tail wc cut tr uniq sort grep rg sed awk jq diff ls rm mkdir touch cd pwd date sleep true false : test [ [[ exit gh gh-axi bank '
  + 'git-add git-branch git-checkout git-commit git-diff git-fetch git-grep git-log git-ls-files git-merge git-pull git-push git-reset git-restore git-rev-parse git-rm git-show git-stash git-status git-switch git-tag git-worktree').split(' '));
const EXECUTES = new RegExp([
  String.raw`^awk\b[^]*(?:system|\b(?:while|for)\b|>\s*"|[^|]\|[^|]|-f)`,
  String.raw`^sed\b[^]*(?:\s-\w*i|[^\w\s](?=\w*e)\w+(?:[\s;}]|$)|\se\s)`,
  String.raw`^gh alias\b|^printf -v|\$\{\w+:?=`,
  String.raw`^(?:git|rg|sort)\b[^]*\s(?:-O|--(?:pre|compress-program|exec|upload-pack|receive-pack|open-files-in-pager)(?=[\s=]))`,
].join('|'));
const KEYWORD = /(?:if|then|elif|else|fi|while(?!\s+(?:true|:)\s*;)|until|do|done|time|!|\{|\})(?=[\s;&|)]|$)|[\w-]+ ?\(\)(?=\s*\{)/y;
const REDIRECT = /\d*(&>>?|<<<|<<-?|<>|[<>]&|>>|>\||[<>])(?!\()[ \t]*/y;

/** The line as one text, for the caller's text rule. @param {string} text @param {string} dir @returns {Command} */
const whole = (text, dir) => ({ words: [], text, dir, inert: false, stdin: '' });

/** @param {string} line @param {string} cwd @returns {Command[]} throws on syntax it does not know */
function split(line, cwd) {
  /** @type {Command[]} */
  const found = [];
  /** @type {{ command: Command, end: string, tabs: string, quoted: boolean }[]} */
  const heredocs = [];
  let i = 0, writes = false, runs = false, piped = false;
  /** @returns {never} */
  const fail = () => { throw new Error('unknown shell syntax'); };
  /** @param {RegExp} re */
  const eat = re => {
    re.lastIndex = i;
    const m = re.exec(line);
    if (m) i = re.lastIndex;
    return m;
  };
  const blank = () => { eat(/(?:[ \t]|\\\n)*(?:#[^\n]*)?/y); };

  /** @param {string | null} dir where a `$(...)` in the word runs */
  const word = dir => {
    const start = i;
    let text = '', quoted = false;
    for (;;) {
      const c = line[i] ?? '';
      if (c === '`' || (c === '' && quoted)) fail();
      if (!quoted && /^$|[\s;&|<>()]/.test(c)) return i > start && !(heredocs.length && line.slice(start, i).includes('\n')) ? text : fail();
      if (c === '$' && line[i + 1] === '(') { if (heredocs.length) fail(); i += 2; list(dir, ')'); text += '$()'; }
      else if (c === '$' && line[i + 1] === '{') text += (eat(/\$\{[^{}'"`\\(]*\}/y) ?? fail())[0];
      else if (c === '$' && line[i + 1] === "'" && !quoted) fail();
      else if (c === "'" && !quoted) text += (eat(/'([^']*)'/y) ?? fail())[1];
      else if (c === '\\') { text += line.slice(i + 1, i + 2).replace('\n', ''); i += 2; }
      else { if (c === '"') quoted = !quoted; else text += c; i++; }
    }
  };

  const readHeredocs = () => {
    for (const { command, end, tabs, quoted } of heredocs.splice(0)) {
      const body = (eat(new RegExp(`(?:(?!${end}\\)).*\\n)*?${tabs}${end}(?=\\n|$)`, 'y')) ?? fail())[0];
      if (!quoted && /\$\(|`/.test(body)) fail();
      command.text += '\n' + body;
      if (line[i] === '\n') i++;
    }
  };

  /** Reads commands up to `close`. @param {string | null} dir null when it cannot be told @param {string} close */
  const list = (dir, close) => {
    // `before`: separator before this command; `block`: a compound command was opened, so a later `cd` may not run; `unsure`: a `cd` ran only if the command before it passed.
    let before = ';', block = false, unsure = false;
    for (;;) {
      blank();
      const begin = i;
      let opened = false;
      for (let keyword; (keyword = eat(KEYWORD)); blank()) {
        block = opened = true;
        if (keyword[0].endsWith(')')) dir = null;
      }
      const group = !!eat(/\(/y);
      piped ||= before === '|' && (opened || group);
      if (group) { list(dir, ')'); blank(); }
      /** @type {Command} */
      const command = { words: [], text: '', dir: dir ?? cwd, inert: false, stdin: before === '|' ? 'data' : '' };
      let start = i, write = false;
      for (; !/^(?:$|[\n;|)]|&(?!>))/.test(line.slice(i, i + 2)); blank()) {
        const redirect = eat(REDIRECT);
        if (!redirect) {
          const at = i, text = word(dir);
          if (group) fail();
          if (command.words.length || !/^\w+\+?=/.test(line.slice(at, i))) command.words.push(text);
          else { found.push({ ...command, words: [], text: line.slice(at, i) }); blank(); start = i; }
          continue;
        }
        const op = redirect[1], raw = i, target = word(dir);
        if (target === '/dev/null' || (/^[<>]&$/.test(op) && /^[\d-]+$/.test(target))) continue;
        if (op.startsWith('<<')) {
          command.stdin = 'data';
          if (op !== '<<<') heredocs.push({ command, end: /^\w+$/.test(target) ? target : fail(), tabs: op === '<<-' ? '\\t*' : '', quoted: line.slice(raw, i) !== target });
        } else if (op === '<') command.stdin = 'file';
        else { write = true; if (/hooks\//.test(target)) fail(); }
      }
      if (i > begin) {
        const { words } = command, used = before;
        command.text = line.slice(start, i).trimEnd();
        if (/^(?:command|env|nohup|timeout)$/.test(words[0])) words.splice(0, words.findIndex((w, k) => k > 0 && !/^-\w+$|^\w+=\S*$|^\d+[smh]?$/.test(w)));
        if (words[0]?.startsWith('/')) words[0] = basename(words[0]);
        if (/^(?:case|while)$/.test(words[0]) || (write && words[0] === 'exec') || /^env\b[^]*\sNODE_OPTIONS=/.test(command.text)) fail();
        if (![-1, words.length - 1].includes(words.indexOf(']]'))) fail();
        before = eat(/&&|\|\||\||[;&\n]/y)?.[0] ?? ';';
        if (before === '|') eat(/&/y);
        let at = dir;
        while (words[0] === 'git' && (words[1] === '-C' || (words[1] === '-c' && /^user\./.test(words[2])))) {
          const [option, value] = words.splice(1, 2);
          if (option === '-C') at = directory(at, value);
        }
        command.dir = at ?? cwd;
        command.inert = INERT.has(words[0] === 'git' ? `git-${words[1]}` : words[0]) && !EXECUTES.test(words.join(' '));
        if (command.text) found.push(command);
        if (words.length && !command.inert) { runs = true; piped ||= used === '|'; } else writes ||= write;
        if (/^(?:cd|pushd|popd)$/.test(words[0]) && used !== '|' && before !== '|') {
          unsure = used === '&&';
          dir = block || used === '||' ? null : directory(dir, words[1]);
        }
        if (before === '&' || (unsure && before !== '&&')) { dir = null; unsure = false; }
      } else if (!eat(/[\n;]/y)) {
        if ((line[i] ?? '') !== close || heredocs.length) fail();
        i++;
        return;
      }
      if (line[i - 1] === '\n') readHeredocs();
    }
  };

  list(cwd, '');
  const dataMayRun = piped || (writes && runs);
  return dataMayRun ? [...found, whole(line, cwd)] : found;
}

/** The existing directory `path` names, null when that cannot be told. @param {string | null} from @param {string} path */
function directory(from, path) {
  const to = (path ?? '').replace(/^~(?=\/|$)/, process.env.HOME ?? '~'), dir = resolve(from ?? '/', to);
  try { return path && (from || to.startsWith('/')) && statSync(dir).isDirectory() ? dir : null; } catch { return null; }
}

/** The commands `line` runs when started in `cwd`. The whole line comes back as text too when data in it may run (piped into a program, or written to a file next to one),
 * and alone when it holds syntax `split` does not know.
 * @param {string} line @param {string} cwd @returns {Command[]} */
export function commandsIn(line, cwd) {
  try { return split(line, cwd); } catch { return [whole(line, cwd)]; }
}
