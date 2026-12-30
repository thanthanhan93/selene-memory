// Command descriptor for `bank ledger-hook`.
import { ledgerHookMain } from '../feature/work/ledger-hook.ts';
import type { CommandEntry } from '../infra/help.ts';

const command: CommandEntry = {
  needsBank: false,
  stdin: false,
  run(args, ctx) {
    return ledgerHookMain(args, { readInput: ctx?.rawStdin !== undefined ? () => ctx.rawStdin! : undefined });
  },
};

export default command;
