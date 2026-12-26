// Command descriptor for `bank sync`: parses --msg and --bg and runs the bank sync.
import { usageError, type CommandEntry } from '../infra/help.ts';

const command: CommandEntry = {
  needsBank: false,
  stdin: false,
  async run(args) {
    let msgFile = '', bg = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--bg') bg = true;
      else if (a === '--msg') {
        const v = args[i + 1];
        if (v === undefined || v.startsWith('--')) {
          console.error(usageError('sync', 'bank sync: cannot read --msg file: missing path'));
          return 1;
        }
        msgFile = v;
        i++;
      } else {
        console.error(usageError('sync', `bank sync: unknown argument ${a}`));
        return 2;
      }
    }
    const { syncBank, syncInBackground } = await import('../feature/bank/sync.ts');
    if (bg) {
      await syncInBackground(msgFile);
      return 0;
    }
    return (await syncBank(msgFile)).code;
  },
};

export default command;
