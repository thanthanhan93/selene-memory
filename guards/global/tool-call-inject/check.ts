import { capFor } from '../tool-cap-block/caps.ts';
import type { CheckResult, HookEvent } from '../tool-cap-block/caps.ts';

export default (event: HookEvent): CheckResult => {
  try {
    if (!String(event.agent_id || '')) return { fire: false };
    const cap = capFor(event.agent_type);
    return { fire: true, detail: 'Budget: ' + cap + ' read calls (Read, Grep, Bash cat/grep/rg) for subagent type ' + (event.agent_type || 'unknown') + '; other tools do not count.' };
  } catch {
    return { fire: false };
  }
};
