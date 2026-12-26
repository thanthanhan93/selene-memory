// Command descriptor for `bank role-register`.
import { roleRegisterMain } from '../feature/session/role-register.ts';
import type { CommandEntry } from '../infra/help.ts';

const command: CommandEntry = {
  needsBank: 2,
  stdin: false,
  run(args) {
    return roleRegisterMain(args);
  },
};

export default command;
