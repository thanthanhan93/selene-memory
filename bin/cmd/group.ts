// Command descriptor for `bank group`.
import { groupMain } from '../feature/group/group.ts';
import type { CommandEntry } from '../infra/help.ts';

const command: CommandEntry = {
  needsBank: false,
  stdin: false,
  run(args) {
    return groupMain(args);
  },
};

export default command;
