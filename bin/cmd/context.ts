// Command descriptor for `bank context`.
import { contextMain } from '../feature/session/context.ts';

export default {
  needsBank: false,
  stdin: false,
  run(/** @type {string[]} */ args) {
    return contextMain(args);
  },
};
