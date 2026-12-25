// Fires when a Bash command starts synthetic CPU load: a busy loop inline, a stress tool, or a script file it runs.
// Imports node: builtins only.
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { commandsIn } from '../tool-cap-block/shell-line.mjs';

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
const PARSES_ONLY = /^(?:node (?:--check|-c)|(?:ba|z)?sh -n|python3? -m json\.tool) [\w./~][\w./~-]*$/;
const MAX_BYTES = 512 * 1024;

const burns = text => BURNERS.some(re => re.test(text));
const read = (p, cwd) => {
  try {
    const abs = p.startsWith('~/') ? resolve(process.env.HOME || '', p.slice(2)) : isAbsolute(p) ? p : resolve(cwd, p);
    const st = statSync(abs);
    return st.isFile() && st.size <= MAX_BYTES ? readFileSync(abs, 'utf8') : '';
  } catch { return ''; }
};
const paths = text => [...text.matchAll(SCRIPT)].map(m => m[1]);

export default event => {
  try {
    const cmd = String(event?.tool_input?.command || '');
    if (!cmd) return { fire: false };
    const cwd = String(event.cwd || process.cwd());
    const running = commandsIn(cmd, cwd).filter(c => !c.inert && !PARSES_ONLY.test([c.head, ...c.args].join(' ')));
    if (running.some(c => c.head === 'while' || burns(c.raw) || burns(c.here))) return { fire: true, detail: 'busy loop in the command' };
    for (const c of running) {
      const dir = c.dir ?? cwd;
      for (const p of [...c.scripts, ...paths(c.raw), ...paths(c.here)]) {
        const body = read(p, dir);
        if (!body) continue;
        if (burns(body)) return { fire: true, detail: 'busy loop in a script the command runs' };
        for (const q of paths(body)) if (burns(read(q, dir))) return { fire: true, detail: 'busy loop in a script the command runs' };
      }
    }
    return { fire: false };
  } catch {
    return { fire: false };
  }
};
