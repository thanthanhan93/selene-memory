// Command descriptor for `bank check`.
import { checkWithFixtures } from '../feature/bank/check.mjs';
import { usageError } from '../infra/help.mjs';

export default {
  needsBank: 1,
  stdin: false,
  async run(/** @type {string[]} */ args) {
    if (args.length) { console.error(usageError('check', 'bank: check takes no arguments')); return 2; }
    return checkWithFixtures();
  },
};
