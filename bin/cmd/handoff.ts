// Command descriptor for `bank handoff`: validates a handoff log, records code state and posts HANDOFF.
import { handoffMain } from '../feature/work/handoff.ts';
import type { CommandEntry } from '../infra/help.ts';

const command: CommandEntry = {
  needsBank: true,
  stdin: false,
  run: args => handoffMain(args),
};

export default command;
