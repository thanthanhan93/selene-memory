// Command descriptor for `bank git-guard`: reads a hook event on stdin.
import { gitGuard } from '../feature/guard/git-guard.mjs';
import { usageError } from '../infra/help.mjs';

export default {
  needsBank: false,
  stdin: true,
  run(args, { rawStdin }) {
    if (args.length) { console.error(usageError('git-guard', 'bank: git-guard takes no arguments')); return 2; }
    try { gitGuard(rawStdin); } catch (e) { console.error(`bank: git-guard: ${e.message}`); }
    return 0;
  },
};
