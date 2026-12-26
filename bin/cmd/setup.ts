// Command descriptor for `bank setup`.
import { setup } from '../feature/setup/setup.ts';
import type { CommandEntry } from '../infra/help.ts';

const command: CommandEntry = {
  needsBank: false,
  stdin: false,
  async run(args) {
    return setup(args);
  },
};

export default command;
