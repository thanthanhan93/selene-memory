#!/usr/bin/env node
import { readFileSync, existsSync } from 'node:fs';
import { COMMANDS, ALIASES } from './registry.mjs';

const usage = () => ['usage: bank <command> [args]', '', ...COMMANDS.map(c => `  ${c.name.padEnd(10)}${c.summary}`)].join('\n');

const rawArgs = process.argv.slice(2);
if (rawArgs[0] === '--help' || rawArgs[0] === '-h') {
  console.log(usage());
  process.exit(0);
}
const [cmd, ...args] = rawArgs;
const listed = COMMANDS.find(c => c.name === (ALIASES[cmd] ?? cmd));
if (!listed) {
  console.error(usage());
  process.exit(2);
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
  if (process.stdin.isTTY) {
    console.error(`usage: bank ${listed.name} (reads JSON from stdin)`);
    process.exit(2);
  }
  ctx.rawStdin = readFileSync(0, 'utf8');
}
const code = await entry.run(args, ctx);
if (code !== undefined) process.exit(/** @type {number} */ (code));
