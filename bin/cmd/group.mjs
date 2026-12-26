// Command descriptor for `bank group`.
import { groupMain } from '../feature/group/group.mjs';

export default {
  needsBank: false,
  stdin: false,
  run(/** @type {string[]} */ args) {
    return groupMain(args);
  },
};
