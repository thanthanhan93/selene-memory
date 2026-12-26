// Command descriptor for `bank agent-isolation`: reads a hook event on stdin and strips isolation from worker Agent calls.
import { agentIsolation } from '../feature/guard/agent-isolation.ts';
import { usageError, type CommandEntry } from '../infra/help.ts';

const command: CommandEntry = {
  needsBank: false,
  stdin: true,
  run(args, { rawStdin }) {
    if (args.length) { console.error(usageError('agent-isolation', 'bank: agent-isolation takes no arguments')); return 2; }
    try { agentIsolation(rawStdin); } catch (e) { console.error(`bank: agent-isolation: ${(e as Error).message }`); }
    return 0;
  },
};

export default command;
