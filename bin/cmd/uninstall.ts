// Command descriptor for `bank uninstall`.
import { uninstall } from '../feature/setup/uninstall.ts';

export default {
  needsBank: false,
  stdin: false,
  async run(/** @type {string[]} */ args) {
    return uninstall(args);
  },
};
