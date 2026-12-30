#!/usr/bin/env node
// CLI entry point: resolves the command, loads its module and runs it.
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { COMMANDS } from './registry.ts';
import { formatMainHelp, formatCommandHelp, usageError } from './infra/help.ts';
import { readStdin, stdinIsTerminal } from './infra/stdin.ts';

export async function runCli(
  rawArgs: string[],
  opts: { rawStdin?: string; stdinIsTerminal?: boolean } = {},
): Promise<number> {
  if (rawArgs[0] === '--help' || rawArgs[0] === '-h') {
    console.log(formatMainHelp(COMMANDS, { all: rawArgs.includes('--all') }));
    return 0;
  }
  const [cmd, ...args] = rawArgs;
  const listed = COMMANDS.find(c => c.name === cmd);
  if (!listed) {
    console.error(cmd ? `bank: unknown command ${cmd}; run "bank --help"` : 'bank: missing command; run "bank --help"');
    return 2;
  }
  if (args.includes('--help') || args.includes('-h')) {
    console.log(formatCommandHelp(listed));
    return 0;
  }
  const mod = await listed.load();
  const entry = mod.default;
  if (entry.needsBank) {
    const { bankDir, noBankMsg } = await import('./infra/roots.ts');
    if (!existsSync(bankDir())) {
      console.error(noBankMsg());
      return typeof entry.needsBank === 'number' ? entry.needsBank : 2;
    }
  }
  const ctx: { rawStdin?: string } = {};
  if (entry.stdin) {
    if (opts.stdinIsTerminal ?? stdinIsTerminal()) {
      console.error(usageError(listed.name, `usage: bank ${listed.name} (reads JSON from stdin)`));
      return 2;
    }
    ctx.rawStdin = opts.rawStdin ?? readStdin();
  } else if (opts.rawStdin !== undefined) {
    ctx.rawStdin = opts.rawStdin;
  }
  const code = await entry.run(args, ctx);
  return code === undefined ? 0 : (code as number);
}

function isMain(): boolean {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (isMain()) {
  process.exit(await runCli(process.argv.slice(2)));
}
