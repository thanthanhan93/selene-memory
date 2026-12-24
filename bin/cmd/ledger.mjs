import { ledgerMain } from '../feature/work/ledger.mjs';

export default {
  needsBank: false,
  stdin: false,
  run(args) {
    return ledgerMain(args);
  },
};
