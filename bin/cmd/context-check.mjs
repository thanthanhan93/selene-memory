import { contextCheck } from '../feature/session/context-check.mjs';

export default {
  needsBank: false,
  stdin: true,
  run(_args, { rawStdin }) {
    try {
      contextCheck(rawStdin ?? '');
    } catch (e) {
      console.error(`bank: context-check: ${/** @type {Error} */ (e).message}`);
    }
    return 0;
  },
};
