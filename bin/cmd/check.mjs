import { checkWithFixtures } from '../feature/bank/check.mjs';

export default {
  needsBank: 1,
  stdin: false,
  async run() {
    return checkWithFixtures();
  },
};
