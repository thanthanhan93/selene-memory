import { contextMain } from '../feature/session/context.mjs';

export default {
  needsBank: false,
  stdin: false,
  run(/** @type {string[]} */ args) {
    return contextMain(args);
  },
};
