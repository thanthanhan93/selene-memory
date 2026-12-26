// Command descriptor for `bank role-register`.
import { roleRegisterMain } from '../feature/session/role-register.mjs';

export default {
  needsBank: 2,
  stdin: false,
  run(args) {
    return roleRegisterMain(args);
  },
};
