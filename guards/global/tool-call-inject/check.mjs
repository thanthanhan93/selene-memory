// Owner of the budget text for tool-call-inject: names the subagent's read-call cap at spawn, as tool-cap-block counts and blocks it.
import { capFor } from '../tool-cap-block/caps.mjs';

export default (event) => {
  try {
    if (!String(event.agent_id || '')) return { fire: false };
    const cap = capFor(event.agent_type);
    return { fire: true, detail: 'Budget: ' + cap + ' read calls (Read, Grep, Bash cat/grep/rg) for subagent type ' + (event.agent_type || 'unknown') + '; other tools do not count.' };
  } catch {
    return { fire: false };
  }
};
