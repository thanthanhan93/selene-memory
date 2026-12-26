// Command descriptor for `bank recent`.
import { recentMain } from '../feature/session/recent.ts';

export default {
  needsBank: false,
  stdin: false,
  run(/** @type {string[]} */ args) {
    return recentMain(args);
  },
};
