// Router for `bank guard`: `run` is the hook hot path (silent, exit 0), the other subs load their feature lazily.
import { bankDir, ROOT } from '../infra/roots.ts';
import { usageError, type CommandEntry } from '../infra/help.ts';
import { readStdin } from '../infra/stdin.ts';

const SUBS = {
  list: () => import('../feature/guard/guard-list.ts'),
  show: () => import('../feature/guard/guard-show.ts'),
};

const USAGE = 'usage: bank guard <run|list|show> ...';

function parseRun(args: string[]) {
  const i = args.indexOf('--cli'), skip = i >= 0 ? i + 1 : -1;
  const cli = i >= 0 ? args[i + 1] : undefined;
  const moment = args.find((a, j) => !a.startsWith('--') && j !== skip);
  return { moment, cli };
}

async function guardRun(args: string[], rawStdin?: string) {
  try {
    const { moment, cli } = parseRun(args);
    if (!moment || !cli || cli.startsWith('--')) return 0;
    const event = JSON.parse(rawStdin !== undefined ? rawStdin : readStdin());
    if (event === null || typeof event !== 'object' || Array.isArray(event)) return 0;
    const { dispatch } = await import('../feature/guard/guard-dispatch.ts');
    const { reply, sent } = await dispatch({ moment, cli, event });
    if (reply && await new Promise(ok => process.stdout.write(JSON.stringify(reply) + '\n', e => ok(!e)))) sent();
  } catch {}
  return 0;
}

const command: CommandEntry = {
  needsBank: false,
  stdin: false,
  async run(args, ctx) {
    const [sub, ...rest] = args;
    if (sub === 'run') return guardRun(rest, ctx?.rawStdin);
    if (!Object.hasOwn(SUBS, sub ?? '')) {
      console.error(usageError('guard', USAGE));
      return 2;
    }
    const subName = sub as 'list' | 'show';
    try {
      return await (await SUBS[subName]()).main(rest, { bank: bankDir(), root: ROOT });
    } catch (e) {
      console.error(`bank: guard ${subName}: ${(e as Error).message}`);
      return 1;
    }
  },
};

export default command;
