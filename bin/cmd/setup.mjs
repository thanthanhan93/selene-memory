// Command descriptor for `bank setup`.
import { setup } from '../feature/setup/setup.mjs';

export default {
  needsBank: false,
  stdin: false,
  async run(/** @type {string[]} */ args) {
    return setup(args);
  },
};
