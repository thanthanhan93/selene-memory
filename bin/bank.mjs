#!/usr/bin/env node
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
const entry = mod.default;
const code = await entry.run(args);
if (code !== undefined) process.exit(code);
