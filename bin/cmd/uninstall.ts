// Command descriptor for `bank uninstall`.
import { uninstall } from '../feature/setup/uninstall.ts';
import type { CommandEntry } from '../infra/help.ts';

const command: CommandEntry = {
  needsBank: false,
  stdin: false,
  async run(args) {
    return uninstall(args);
  },
};

export default command;
