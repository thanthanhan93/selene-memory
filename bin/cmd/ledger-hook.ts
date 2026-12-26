// Command descriptor for `bank ledger-hook`.
import { ledgerHookMain } from '../feature/work/ledger-hook.ts';

export default {
  needsBank: false,
  stdin: false,
  run(args) {
    return ledgerHookMain(args);
  },
};
