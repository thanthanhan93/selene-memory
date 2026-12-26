// Command descriptor for `bank git-guard`: reads a hook event on stdin.
import { gitGuard } from '../feature/guard/git-guard.ts';
import { usageError, type CommandEntry } from '../infra/help.ts';

const command: CommandEntry = {
  needsBank: false,
  stdin: true,
  run(args, { rawStdin }) {
    if (args.length) { console.error(usageError('git-guard', 'bank: git-guard takes no arguments')); return 2; }
    try { gitGuard(rawStdin); } catch (e) { console.error(`bank: git-guard: ${(e as Error).message}`); }
    return 0;
  },
};

export default command;
