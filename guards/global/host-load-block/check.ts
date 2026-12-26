import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { commandsIn } from '../../../bin/infra/shell-line.ts';
import type { Command } from '../../../bin/infra/shell-line.ts';
import type { CheckResult, HookEvent } from '../tool-cap-block/caps.ts';

const BURNERS = [
  /for\s*\(\s*;\s*;\s*\)\s*\{\s*(?:if\s*\(\s*Date\.now\(\)[^)]*\)\s*break;?\s*)?\}/,
  /for\s*\(\s*;\s*;\s*\)\s*;/,
  /while\s*\(\s*(?:true|1)\s*\)\s*(?:\{\s*\}|;)/,
  /while\s+(?:true|:)\s*;\s*do\s*:?\s*;?\s*done/,
  /while\s+(?:True|1)\s*:\s*(?:pass|continue)\b/,
  /(?:^|[\s;&|(])stress(?:-ng)?\s+-/,
  /(?:^|[\s;&|(])yes\s*>\s*\/dev\/null/,
];
const SCRIPT = /(?:^|[\s'"=])((?:~|\.{0,2}\/|[\w.-]+\/)[\w./~-]*\.(?:mjs|cjs|js|sh|py))(?=$|[\s'";&|)])/g;
const RUNS_SCRIPT = /^(?:node|python3?|(?:ba|z)?sh|source|\.)$/;
const PARSES_ONLY = /^(?:node (?:--check|-c)|(?:ba|z)?sh -n|python3? -m json\.tool) [\w./~][\w./~-]*$/;
const MAX_BYTES = 512 * 1024;

const burns = (text: string): boolean => BURNERS.some(re => re.test(text));
const read = (p: string, cwd: string): string => {
  try {
    const abs = p.startsWith('~/') ? resolve(process.env.HOME || '', p.slice(2)) : isAbsolute(p) ? p : resolve(cwd, p);
    const st = statSync(abs);
    return st.isFile() && st.size <= MAX_BYTES ? readFileSync(abs, 'utf8') : '';
  } catch { return ''; }
};
const paths = (text: string): string[] => [...text.matchAll(SCRIPT)].map(m => m[1]);
const scripts = ({ words: [head, ...args], text }: Command): string[] => [...paths(text), ...(RUNS_SCRIPT.test(head) ? args.filter(a => !a.startsWith('-')).slice(0, 1) : [])];

export default (event: HookEvent): CheckResult => {
  try {
    const cmd = String(event?.tool_input?.command || '');
    if (!cmd) return { fire: false };
    const start = String(event.cwd || process.cwd());
    const live = (text: string, dir: string): Command[] => commandsIn(text, dir).filter(c => !c.inert && !PARSES_ONLY.test(c.words.join(' ')));
    const opened = new Set<Command>();
    const running = live(cmd, start).flatMap(function open(c: Command): Command[] {
      const [head, ...args] = c.words, at = args.indexOf('-c');
      return /^(?:ba|z)?sh$/.test(head) && at >= 0 && args[at + 1] !== undefined ? (opened.add(c), [c, ...live(args[at + 1], c.dir).flatMap(open)]) : [c];
    });
    if (running.some(c => burns(c.text))) return { fire: true, detail: 'busy loop in the command' };
    for (const c of running) if (!opened.has(c)) for (const p of scripts(c)) {
      const body = read(p, c.dir) || read(p, start);
      if (!body) continue;
      if (burns(body)) return { fire: true, detail: 'busy loop in a script the command runs' };
      for (const q of paths(body)) if (burns(read(q, c.dir) || read(q, start))) return { fire: true, detail: 'busy loop in a script the command runs' };
    }
    return { fire: false };
  } catch {
    return { fire: false };
  }
};
