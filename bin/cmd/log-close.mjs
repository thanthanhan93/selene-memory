// Command descriptor for `bank log-close`: validates the file argument and stamps the log closed.
import { closeLogFile } from '../feature/session/log-close.mjs';
import { usageError } from '../infra/help.mjs';

export default {
  needsBank: false,
  stdin: false,
  run(/** @type {string[]} */ args) {
    const [file] = args;
    if (args.length !== 1 || !file) {
      console.error(usageError('log-close', 'usage: bank log-close <file>'));
      return 2;
    }
    try {
      closeLogFile(file);
    } catch (e) {
      console.error(usageError('log-close', `bank: log-close: ${/** @type {Error} */ (e).message}`));
      return 2;
    }
    return 0;
  },
};
