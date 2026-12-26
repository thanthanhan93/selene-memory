// Command descriptor for `bank recent`.
import { recentMain } from '../feature/session/recent.ts';
import type { CommandEntry } from '../infra/help.ts';

const command: CommandEntry = {
  needsBank: false,
  stdin: false,
  run(args) {
    return recentMain(args);
  },
};

export default command;
