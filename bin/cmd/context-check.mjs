// Command descriptor for `bank context-check`: reads a hook event on stdin.
import { contextCheck } from '../feature/session/context-check.mjs';
import { usageError } from '../infra/help.mjs';

export default {
  needsBank: false,
  stdin: true,
  run(args, { rawStdin }) {
    if (args.length) { console.error(usageError('context-check', 'bank: context-check takes no arguments')); return 2; }
    try {
      contextCheck(rawStdin ?? '');
    } catch (e) {
      console.error(`bank: context-check: ${/** @type {Error} */ (e).message}`);
    }
    return 0;
  },
};
