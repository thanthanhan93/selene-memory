// Command descriptor for `bank backlog`.
import { backlogMain } from '../feature/work/backlog.ts';

export default {
  needsBank: false,
  stdin: false,
  run(args) {
    return backlogMain(args);
  },
};
