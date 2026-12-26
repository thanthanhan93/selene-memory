// Command descriptor for `bank context`.
import { contextMain } from '../feature/session/context.ts';
import type { CommandEntry } from '../infra/help.ts';

const command: CommandEntry = {
  needsBank: false,
  stdin: false,
  run(args) {
    return contextMain(args);
  },
};

export default command;
