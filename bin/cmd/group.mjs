import { groupMain } from '../feature/setup/group.mjs';

export default {
  needsBank: false,
  stdin: false,
  run(/** @type {string[]} */ args) {
    return groupMain(args);
  },
};
