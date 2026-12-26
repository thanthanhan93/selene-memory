// Command descriptor for `bank ledger`.
import { ledgerMain } from '../feature/work/ledger.ts';

export default {
  needsBank: false,
  stdin: false,
  run(args) {
    return ledgerMain(args);
  },
};
