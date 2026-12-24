import { agentIsolation } from '../feature/guard/agent-isolation.mjs';
import { usageError } from '../infra/help.mjs';

export default {
  needsBank: false,
  stdin: true,
  run(args, { rawStdin }) {
    if (args.length) { console.error(usageError('agent-isolation', 'bank: agent-isolation takes no arguments')); return 2; }
    try { agentIsolation(rawStdin); } catch (e) { console.error(`bank: agent-isolation: ${e.message}`); }
    return 0;
  },
};
