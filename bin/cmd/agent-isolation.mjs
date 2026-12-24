import { agentIsolation } from '../feature/guard/agent-isolation.mjs';

export default {
  needsBank: false,
  stdin: true,
  run(_args, { rawStdin }) {
    try { agentIsolation(rawStdin); } catch (e) { console.error(`bank: agent-isolation: ${e.message}`); }
    return 0;
  },
};
