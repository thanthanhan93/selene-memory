// Fires when a Bash command starts synthetic CPU load: a busy loop inline, a stress tool, or a script file
// Imports node: builtins only.
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

const BURNERS = [
  /for\s*\(\s*;\s*;\s*\)\s*\{\s*(?:if\s*\(\s*Date\.now\(\)[^)]*\)\s*break;?\s*)?\}/,
  /for\s*\(\s*;\s*;\s*\)\s*;/,
  /while\s*\(\s*(?:true|1)\s*\)\s*(?:\{\s*\}|;)/,
  /while\s+(?:true|:)\s*;\s*do\s*:?\s*;?\s*done/,
  /(?:^|[\s;&|(])stress(?:-ng)?\s+-/,
  /(?:^|[\s;&|(])yes\s*>\s*\/dev\/null/,
];
const SCRIPT = /(?:^|[\s'"=])((?:~|\.{0,2}\/|[\w.-]+\/)[\w./~-]*\.(?:mjs|cjs|js|sh|py))(?=$|[\s'";&|)])/g;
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
    if (burns(cmd)) return { fire: true, detail: 'busy loop in the command' };
    const cwd = String(event.cwd || process.cwd());
    for (const p of paths(cmd)) {
      const body = read(p, cwd);
      if (!body) continue;
      if (burns(body)) return { fire: true, detail: 'busy loop in a script the command runs' };
      for (const q of paths(body)) if (burns(read(q, cwd))) return { fire: true, detail: 'busy loop in a script the command runs' };
    }
    return { fire: false };
  } catch {
    return { fire: false };
  }
};
