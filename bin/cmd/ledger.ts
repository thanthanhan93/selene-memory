// Command descriptor for `bank ledger`.
import { ledgerMain } from '../feature/work/ledger.ts';
import type { CommandEntry } from '../infra/help.ts';

const command: CommandEntry = {
  needsBank: false,
  stdin: false,
  run(args) {
    return ledgerMain(args);
  },
};

export default command;
