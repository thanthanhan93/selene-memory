// Router for `bank guard`: `run` is the hook hot path (silent, exit 0), the other subs load their feature lazily. Used by: bin/bank.mjs via bin/registry.mjs.
import { readFileSync } from 'node:fs';
import { BANK, ROOT } from '../infra/roots.mjs';
import { usageError } from '../infra/help.mjs';

const SUBS = {
  list: () => import('../feature/guard/guard-list.mjs'),
  show: () => import('../feature/guard/guard-show.mjs'),
};

const USAGE = 'usage: bank guard <run|list|show> ...';

const readHookJson = () => {
  try { return process.stdin.isTTY ? '' : readFileSync(0, 'utf8'); } catch { return ''; }
};

/** @param {string[]} args */
function parseRun(args) {
  const i = args.indexOf('--cli'), skip = i >= 0 ? i + 1 : -1;
  const cli = i >= 0 ? args[i + 1] : undefined;
  const moment = args.find((a, j) => !a.startsWith('--') && j !== skip);
  return { moment, cli };
}

/** @param {string[]} args */
async function guardRun(args) {
  try {
    const { moment, cli } = parseRun(args);
    if (!moment || !cli || cli.startsWith('--')) return 0;
    const event = JSON.parse(readHookJson());
    if (event === null || typeof event !== 'object' || Array.isArray(event)) return 0;
    const { dispatch } = /** @type {{ dispatch: (opts: { moment: string, cli: string, event: object }) => Promise<{ reply: unknown, sent: () => void }> }} */ (/** @type {unknown} */ (await import('../feature/guard/guard-dispatch.mjs')));
    const { reply, sent } = await dispatch({ moment, cli, event });
    if (reply && await new Promise(ok => process.stdout.write(JSON.stringify(reply) + '\n', e => ok(!e)))) sent();
  } catch {}
  return 0;
}

export default {
  needsBank: false,
  stdin: false,
  /** @param {string[]} args */
  async run(args) {
    const [sub, ...rest] = args;
    if (sub === 'run') return guardRun(rest);
    if (!Object.hasOwn(SUBS, sub ?? '')) {
      console.error(usageError('guard', USAGE));
      return 2;
    }
    try {
      return await (await SUBS[sub]()).main(rest, { bank: BANK, root: ROOT });
    } catch (e) {
      console.error(`bank: guard ${sub}: ${/** @type {Error} */ (e).message}`);
      return 1;
    }
  },
};
