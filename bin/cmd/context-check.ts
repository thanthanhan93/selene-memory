// Command descriptor for `bank context-check`: reads a hook event on stdin.
import { contextCheck } from '../feature/session/context-check.ts';
import { usageError, type CommandEntry } from '../infra/help.ts';

const command: CommandEntry = {
  needsBank: false,
  stdin: true,
  run(args, { rawStdin }) {
    if (args.length) { console.error(usageError('context-check', 'bank: context-check takes no arguments')); return 2; }
    try {
      contextCheck(rawStdin ?? '');
    } catch (e) {
      console.error(`bank: context-check: ${(e as Error).message}`);
    }
    return 0;
  },
};

export default command;
