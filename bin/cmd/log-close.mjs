import { closeLogFile } from '../feature/session/log-close.mjs';

export default {
  needsBank: false,
  stdin: false,
  run(/** @type {string[]} */ args) {
    const [file] = args;
    if (!file) {
      console.error('usage: bank log-close <file>');
      return 0;
    }
    try {
      closeLogFile(file);
    } catch (e) {
      console.error(`bank: log-close: ${/** @type {Error} */ (e).message}`);
    }
    return 0;
  },
};
