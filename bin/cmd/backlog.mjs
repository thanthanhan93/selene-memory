import { backlogMain } from '../feature/work/backlog.mjs';

export default {
  needsBank: false,
  stdin: false,
  run(args) {
    return backlogMain(args);
  },
};
