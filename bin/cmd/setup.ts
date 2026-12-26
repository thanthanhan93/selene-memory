// Command descriptor for `bank setup`.
import { setup } from '../feature/setup/setup.ts';

export default {
  needsBank: false,
  stdin: false,
  async run(/** @type {string[]} */ args) {
    return setup(args);
  },
};
