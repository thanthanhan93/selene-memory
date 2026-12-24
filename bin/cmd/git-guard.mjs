import { gitGuard } from '../feature/guard/git-guard.mjs';

export default {
  needsBank: false,
  stdin: true,
  run(_args, { rawStdin }) {
    try { gitGuard(rawStdin); } catch (e) { console.error(`bank: git-guard: ${e.message}`); }
    return 0;
  },
};
