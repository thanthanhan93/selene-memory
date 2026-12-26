#!/usr/bin/env node
// CLI entry point: resolves the command, loads its module and runs it.
import { existsSync } from 'node:fs';
import { COMMANDS } from './registry.mjs';
import { formatMainHelp, formatCommandHelp, usageError } from './infra/help.mjs';
import { readStdin, stdinIsTerminal } from './infra/stdin.mjs';

const rawArgs = process.argv.slice(2);
if (rawArgs[0] === '--help' || rawArgs[0] === '-h') {
  console.log(formatMainHelp(COMMANDS, { all: rawArgs.includes('--all') }));
  process.exit(0);
}
const [cmd, ...args] = rawArgs;
const listed = COMMANDS.find(c => c.name === cmd);
if (!listed) {
  console.error(cmd ? `bank: unknown command ${cmd}; run "bank --help"` : 'bank: missing command; run "bank --help"');
  process.exit(2);
}
if (args.includes('--help') || args.includes('-h')) {
  console.log(formatCommandHelp(listed));
  process.exit(0);
}
const mod = await listed.load();
const entry = /** @type {{ needsBank?: boolean | number, stdin?: boolean, run: (args: string[], ctx: { rawStdin?: string }) => unknown }} */ (mod.default);
if (entry.needsBank) {
  const { BANK, NO_BANK } = await import('./infra/roots.mjs');
  if (!existsSync(BANK)) {
    console.error(NO_BANK);
    process.exit(typeof entry.needsBank === 'number' ? entry.needsBank : 2);
  }
}
/** @type {{ rawStdin?: string }} */
const ctx = {};
if (entry.stdin) {
  if (stdinIsTerminal()) {
    console.error(usageError(listed.name, `usage: bank ${listed.name} (reads JSON from stdin)`));
    process.exit(2);
  }
  ctx.rawStdin = readStdin();
}
const code = await entry.run(args, ctx);
if (code !== undefined) process.exit(/** @type {number} */ (code));
