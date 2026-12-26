// Help infra: formats main and command help and usage errors.
const MAX_SUBCOMMAND_USAGE = 32;
const SECTION_ORDER = ['everyday', 'maintenance', 'agent', 'hooks'];
const SECTION_TITLES = {
  everyday: 'Everyday',
  maintenance: 'Maintenance',
  agent: 'Agent',
  hooks: 'Hooks',
};

/** @typedef {{ usage: string, description: string }} SubcommandHelp */
/** @typedef {{ flag: string, description: string }} FlagHelp */
/**
 * @typedef {{
 *   name: string,
 *   section: string,
 *   summary: string,
 *   description: string,
 *   subcommands?: SubcommandHelp[],
 *   flags?: FlagHelp[],
 *   examples: string[],
 *   load: () => Promise<{ default?: unknown }>,
 * }} CommandHelp
 */

/** @param {string} name */
const helpHint = name => `; run "bank ${name} --help"`;

/** @param {string} name @param {string} message */
export const usageError = (name, message) => `${message}${helpHint(name)}`;

/** @param {CommandHelp[]} commands @param {{ all?: boolean }} [opts] */
export function formatMainHelp(commands, { all = false } = {}) {
  const visible = all ? commands : commands.filter(c => c.section === 'everyday' || c.section === 'maintenance');
  const width = Math.max(...visible.map(c => c.name.length)) + 3;
  const lines = ['bank - memory and kanban for agents', ''];
  for (const section of SECTION_ORDER) {
    const group = visible.filter(c => c.section === section);
    if (!group.length) continue;
    lines.push(SECTION_TITLES[/** @type {'everyday' | 'maintenance' | 'agent' | 'hooks'} */ (section)]);
    for (const c of group) lines.push(`  ${c.name.padEnd(width)}${c.summary}`);
    lines.push('');
  }
  lines.push('Examples', '  bank search "opencode quota"', '  bank backlog list', '');
  lines.push('Details: bank <command> --help');
  if (!all) lines.push('Agent and hook commands: bank --help --all');
  return lines.join('\n');
}

/** @param {CommandHelp} cmd */
export function formatCommandHelp(cmd) {
  const lines = [`bank ${cmd.name} - ${cmd.description}`];
  if (cmd.subcommands?.length) {
    const fitting = cmd.subcommands.filter(s => s.usage.length <= MAX_SUBCOMMAND_USAGE);
    const maxUsage = fitting.length ? Math.max(...fitting.map(s => s.usage.length)) : 0;
    const width = maxUsage + 3;
    const continuation = ' '.repeat(2 + width);
    lines.push('', 'Subcommands:', ...cmd.subcommands.flatMap(s => (
      s.usage.length <= maxUsage
        ? [`  ${s.usage.padEnd(width)}${s.description}`]
        : [`  ${s.usage}`, `${continuation}${s.description}`]
    )));
  }
  if (cmd.flags?.length) {
    const width = Math.max(...cmd.flags.map(f => f.flag.length)) + 3;
    lines.push('', 'Flags:', ...cmd.flags.map(f => `  ${f.flag.padEnd(width)}${f.description}`));
  }
  lines.push('', 'Examples:', ...cmd.examples.map(e => `  ${e}`));
  return lines.join('\n');
}
