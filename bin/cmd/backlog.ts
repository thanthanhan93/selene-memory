// Command descriptor for `bank backlog`.
import { backlogMain } from '../feature/work/backlog.ts';
import type { CommandEntry } from '../infra/help.ts';

const command: CommandEntry = {
  needsBank: false,
  stdin: false,
  run(args) {
    return backlogMain(args);
  },
};

export default command;
