// Owner of the cap logic for tool-cap-warn: counts successful read calls per subagent (agent_id), warns once at 80 percent of the cap.
import { appendFileSync, closeSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { capFor, isRead } from '../tool-cap-block/caps.mjs';

const WARN_FRACTION = 0.8;

export default (event, ctx) => {
  try {
    const id = String(event.agent_id || '').replace(/[^A-Za-z0-9_-]/g, '');
    const dir = ctx?.state?.dir;
    if (!id || !dir || !isRead(event)) return { fire: false };
    const file = join(dir, 'read-count-' + id);
    appendFileSync(file, '.');
    const count = readFileSync(file).length, cap = capFor(event.agent_type);
    if (count < Math.ceil(WARN_FRACTION * cap)) return { fire: false };
    try {
      closeSync(openSync(join(dir, 'warned-' + id), 'wx'));
    } catch {
      return { fire: false };
    }
    return { fire: true, detail: 'read call ' + count + '/' + cap + ' for subagent (' + (event.agent_type || 'unknown') + ')' };
  } catch {
    return { fire: false };
  }
};
