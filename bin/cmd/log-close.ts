// Command descriptor for `bank log-close`: validates the file argument and stamps the log closed.
import { closeLogFile } from '../feature/session/log-close.ts';
import { usageError, type CommandEntry } from '../infra/help.ts';

const command: CommandEntry = {
  needsBank: false,
  stdin: false,
  run(args) {
    const [file] = args;
    if (args.length !== 1 || !file) {
      console.error(usageError('log-close', 'usage: bank log-close <file>'));
      return 2;
    }
    try {
      closeLogFile(file);
    } catch (e) {
      console.error(usageError('log-close', `bank: log-close: ${(e as Error).message}`));
      return 2;
    }
    return 0;
  },
};

export default command;
