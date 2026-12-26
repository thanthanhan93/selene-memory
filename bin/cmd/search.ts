// Command descriptor for `bank search`: loads the search feature on first use.
import type { CommandEntry } from '../infra/help.ts';

const command: CommandEntry = {
  needsBank: false,
  stdin: false,
  async run(args) {
    try {
      const { searchMain } = await import('../feature/bank/search.ts');
      return await searchMain(args);
    } catch (e) { console.error(`bank: search: ${(e as Error).message}`); return 2; }
  },
};

export default command;
