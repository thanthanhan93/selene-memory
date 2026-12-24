import { uninstall } from '../feature/setup/uninstall.mjs';

export default {
  needsBank: false,
  stdin: false,
  async run(/** @type {string[]} */ args) {
    return uninstall(args);
  },
};
