// Command descriptor for `bank check`.
import { checkWithFixtures } from '../feature/bank/check.ts';
import { usageError, type CommandEntry } from '../infra/help.ts';

const command: CommandEntry = {
  needsBank: 1,
  stdin: false,
  async run(args) {
    if (args.length) { console.error(usageError('check', 'bank: check takes no arguments')); return 2; }
    return checkWithFixtures();
  },
};

export default command;
