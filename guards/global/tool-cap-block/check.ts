import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { capFor, isRead } from './caps.ts';
import type { CheckResult, GuardCtx, HookEvent } from './caps.ts';

export default (event: HookEvent, ctx?: GuardCtx): CheckResult => {
  try {
    const id = String(event.agent_id || '').replace(/[^A-Za-z0-9_-]/g, '');
    const dir = ctx?.state?.dir;
    if (!id || !dir || !isRead(event)) return { fire: false };
    const file = join(dir, 'read-count-' + id);
    appendFileSync(file, '.');
    let count = 0;
    try { count = readFileSync(file).length; } catch {}
    const cap = capFor(event.agent_type);
    return count >= cap ? { fire: true, detail: 'attempt ' + count + ' of ' + cap } : { fire: false };
  } catch {
    return { fire: false };
  }
};
