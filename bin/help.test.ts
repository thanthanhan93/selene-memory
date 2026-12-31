import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMANDS } from './registry.ts';
import { formatCommandHelp } from './infra/help.ts';
import { spawnBank, tmp, mkbank, mkrepo, snapshotTree } from './testkit.ts';
import { runBank } from './testkit/cli.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const AGENT_HOOK_COMMANDS = ['context', 'group', 'guard', 'ledger', 'role-register', 'log-close', 'handoff', 'ledger-hook', 'context-check', 'git-guard', 'agent-isolation'];
const DEFAULT_COMMANDS = ['search', 'backlog', 'recent', 'check', 'sync', 'setup', 'uninstall'];

const envFor = (home: string, bank: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ ...process.env, HOME: home, MEMORY_BANK: bank, ...extra });
const missingBankEnv = () => envFor(tmp('help-home-'), join(tmp('help-nobank-'), 'bank'));
const flagName = (form: string): string => form.split(/\s|=/)[0];

const ACCEPTED_FLAGS: Record<string, string[]> = {
  search: ['--k', '--fts-only', '--sem-only', '--json', '--index'],
  backlog: ['--project', '--kind', '--parent', '--id', '--source', '--intent', '--assignee', '--waits-on', '--cause', '--catchable', '--evidence', '--dispatch', '--comment', '--reason', '--by', '--add', '--done', '--replace', '--branch', '--checkout', '--force', '--bg'],
  recent: ['--days', '--project'],
  check: [],
  sync: ['--msg', '--bg'],
  setup: ['--dry'],
  uninstall: ['--dry'],
  context: ['--inbox', '--part', '--session', '--cli', '--worker'],
  group: ['--group', '--dry', '--since', '--now', '--day', '--file', '--status', '--numbers', '--reason', '--at', '--days', '--json', '--bot', '--time', '--timezone', '--model', '--agent', '--report-dir', '--remove'],
  guard: ['--cli', '--scope', '--json'],
  ledger: ['--action', '--item', '--detail', '--branch', '--cli', '--session', '--project', '--actor', '--role', '--since'],
  'role-register': ['--terminal', '--role', '--item'],
  'log-close': [],
  handoff: ['--project', '--by'],
  'ledger-hook': ['--cli'],
  'context-check': [],
  'git-guard': [],
  'agent-isolation': [],
};

test('every command answers --help and -h with help on stdout, exit 0, without a bank', async () => {
  for (const cmd of COMMANDS) {
    for (const flag of ['--help', '-h']) {
      const home = tmp('help-home-');
      const bank = join(tmp('help-nobank-'), 'bank');
      const r = await runBank([cmd.name, flag], { cwd: ROOT, env: envFor(home, bank) });
      assert.equal(r.status, 0, `${cmd.name} ${flag}: ${r.stderr}`);
      assert.equal(r.stderr, '', `${cmd.name} ${flag}`);
      assert.match(r.stdout, new RegExp(`^bank ${cmd.name} - `), `${cmd.name} ${flag}`);
      assert.ok(r.stdout.includes(cmd.description), `${cmd.name} description`);
      assert.ok(r.stdout.includes('Examples:'), `${cmd.name} examples heading`);
      for (const ex of cmd.examples) assert.ok(r.stdout.includes(ex), `${cmd.name}: ${ex}`);
      if (cmd.subcommands?.length) {
        assert.ok(r.stdout.includes('Subcommands:'), `${cmd.name} subcommands heading`);
        for (const s of cmd.subcommands) assert.ok(r.stdout.includes(s.usage), `${cmd.name}: ${s.usage}`);
      }
      if (cmd.flags?.length) {
        assert.ok(r.stdout.includes('Flags:'), `${cmd.name} flags heading`);
        for (const f of cmd.flags) assert.ok(r.stdout.includes(f.flag), `${cmd.name}: ${f.flag}`);
      }
      assert.equal(existsSync(bank), false, `${cmd.name} created a bank`);
      assert.deepEqual(snapshotTree(home), {}, `${cmd.name} wrote to HOME`);
    }
  }
});

test('--help for setup, sync and uninstall leaves temp HOME and bank unchanged', async () => {
  for (const cmd of ['setup', 'sync', 'uninstall']) {
    for (const flag of ['--help', '-h']) {
      const home = tmp('help-home-');
      const bank = mkbank();
      mkdirSync(join(home, '.local/bin'), { recursive: true });
      writeFileSync(join(home, '.local/bin/bank'), 'keep');
      writeFileSync(join(bank, 'sentinel.txt'), 'keep');
      const beforeHome = snapshotTree(home), beforeBank = snapshotTree(bank);
      const r = await runBank([cmd, flag], { cwd: ROOT, env: envFor(home, bank) });
      assert.equal(r.status, 0, `${cmd} ${flag}: ${r.stderr}`);
      assert.deepEqual(snapshotTree(home), beforeHome, `${cmd} ${flag} changed HOME`);
      assert.deepEqual(snapshotTree(bank), beforeBank, `${cmd} ${flag} changed bank`);
    }
  }
});

test('hook help never reads or processes stdin', async () => {
  const home = tmp('help-home-');
  const bank = mkbank();
  const repo = mkrepo('help-hook-proj', 'main');
  const env = envFor(home, bank);
  const before = snapshotTree(bank);
  const ledgerEvent = {
    hook_event_name: 'PreToolUse',
    session_id: 'help-sess',
    cwd: repo,
    tool_name: 'Bash',
    tool_input: { command: `orca orchestration worker-start --agent claude --worktree path:${repo} --spec "x" --json` },
  };
  const ledger = await runBank(['ledger-hook', '--cli', 'claude', '--help'], { cwd: repo, env, input: JSON.stringify(ledgerEvent), stdinIsTerminal: false });
  assert.equal(ledger.status, 0, ledger.stderr);
  assert.match(ledger.stdout, /^bank ledger-hook - /);
  assert.equal(ledger.stderr, '');
  const agentEvent = { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'explore', isolation: 'worktree', prompt: 'x' } };
  const isolation = await runBank(['agent-isolation', '--help'], { cwd: repo, env, input: JSON.stringify(agentEvent), stdinIsTerminal: false });
  assert.equal(isolation.status, 0, isolation.stderr);
  assert.match(isolation.stdout, /^bank agent-isolation - /);
  assert.equal(isolation.stderr, '');
  const context = await runBank(['context-check', '--help'], { cwd: repo, env, input: JSON.stringify({ tokens: 999999 }), stdinIsTerminal: false });
  assert.equal(context.status, 0, context.stderr);
  assert.match(context.stdout, /^bank context-check - /);
  assert.equal(context.stderr, '');
  const git = await runBank(['git-guard', '--help'], { cwd: repo, env, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git checkout -b x' } }), stdinIsTerminal: false });
  assert.equal(git.status, 0, git.stderr);
  assert.match(git.stdout, /^bank git-guard - /);
  assert.equal(git.stderr, '');
  assert.deepEqual(snapshotTree(bank), before);
});

test('command help aligns subcommand descriptions and wraps a long usage', () => {
  const out = formatCommandHelp({
    name: 'demo',
    section: 'agent',
    summary: 'demo command',
    description: 'Demo command.',
    subcommands: [
      { usage: 'short', description: 'short description' },
      { usage: 'a-very-long-usage-that-must-wrap-its-description', description: 'long description' },
      { usage: 'mid <id>', description: 'middle description' },
    ],
    examples: ['bank demo'],
    load: async () => ({ default: { needsBank: false, stdin: false, run: () => 0 } }),
  });
  const lines = out.split('\n');
  const shortLine = lines.find(l => l.trimStart().startsWith('short '));
  const midLine = lines.find(l => l.trimStart().startsWith('mid '));
  const longLine = lines.find(l => l.trimStart().startsWith('a-very-long-usage'));
  assert.ok(shortLine && midLine && longLine, out);
  const column = shortLine.indexOf('short description');
  assert.ok(column > 2, out);
  assert.equal(midLine.indexOf('middle description'), column, out);
  assert.equal(longLine.includes('long description'), false, out);
  assert.equal(lines[lines.indexOf(longLine) + 1].indexOf('long description'), column, out);
  for (const cmd of COMMANDS.filter(c => c.subcommands?.length)) {
    const help = formatCommandHelp(cmd).split('\n');
    const cols = new Set<number>();
    for (const s of cmd.subcommands ?? []) {
      const at = help.findIndex(l => l === `  ${s.usage}` || l.startsWith(`  ${s.usage} `));
      assert.ok(at >= 0, `${cmd.name}: ${s.usage}`);
      const inline = help[at].indexOf(s.description);
      if (inline >= 0) cols.add(inline);
      else {
        assert.equal(help[at + 1].trim(), s.description, `${cmd.name}: ${s.usage}`);
        cols.add(help[at + 1].indexOf(s.description));
      }
    }
    assert.equal(cols.size, 1, `${cmd.name}: ${[...cols].join(',')}`);
  }
});

test('help after a subcommand prints the command help', async () => {
  for (const args of [['backlog', 'show', '--help'], ['backlog', 'add', '-h'], ['guard', 'run', '--help'], ['guard', 'show', '-h'], ['group', 'learn', '--help'], ['ledger', 'add', '--help'], ['context', 'subagent', '--help']]) {
    const r = await runBank(args, { cwd: ROOT, env: missingBankEnv() });
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stdout, new RegExp(`^bank ${args[0]} - `), args.join(' '));
    assert.equal(r.stderr, '', args.join(' '));
  }
});

test('quoted text containing --help reaches the command', async () => {
  const bank = mkbank();
  const repo = mkrepo('help-text-proj', 'main');
  const env = envFor(tmp('help-home-'), bank);
  const add = await runBank(['backlog', 'add', 'Text item', '--kind', 'feat', '--id', 'text-item', '--intent', 'track text'], { cwd: repo, env });
  assert.equal(add.status, 0, add.stderr);
  const comment = await runBank(['backlog', 'comment', 'text-item', 'fix --help'], { cwd: repo, env });
  assert.equal(comment.status, 0, comment.stderr);
  const show = await runBank(['backlog', 'show', 'text-item'], { cwd: repo, env });
  assert.equal(show.status, 0, show.stderr);
  assert.match(show.stdout, /fix --help/);
});

test('main help shows everyday commands first with aligned columns', () => {
  const r = spawnBank(['--help'], { cwd: ROOT, env: missingBankEnv() });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  const lines = r.stdout.split('\n');
  const everyday = lines.indexOf('Everyday');
  const maintenance = lines.indexOf('Maintenance');
  const examples = lines.indexOf('Examples');
  assert.ok(everyday > 0 && maintenance > everyday && examples > maintenance, r.stdout);
  const rows = lines.filter(l => l.startsWith('  ') && !l.trim().startsWith('bank '));
  const cols = new Set(rows.map(row => row.indexOf(row.trim().split(/ {2,}/)[1])));
  assert.equal(cols.size, 1, rows.join('\n'));
  for (const name of DEFAULT_COMMANDS) assert.ok(lines.some(l => l.startsWith(`  ${name} `)), name);
  for (const name of AGENT_HOOK_COMMANDS) assert.ok(!lines.some(l => l.startsWith(`  ${name} `)), name);
  assert.ok(!lines.includes('Agent'));
  assert.ok(!lines.includes('Hooks'));
});

test('main help --all includes every command with aligned columns', async () => {
  const r = await runBank(['--help', '--all'], { cwd: ROOT, env: missingBankEnv() });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout.split('\n')[0], 'bank - memory and kanban for agents');
  const lines = r.stdout.split('\n');
  assert.ok(lines.includes('Agent'));
  assert.ok(lines.includes('Hooks'));
  assert.ok(!r.stdout.includes('Agent and hook commands:'));
  const width = Math.max(...COMMANDS.map(c => c.name.length)) + 3;
  assert.equal(width, 'agent-isolation'.length + 3);
  for (const cmd of COMMANDS) {
    const row = lines.find(l => l.startsWith(`  ${cmd.name} `));
    assert.ok(row, cmd.name);
    assert.ok(row.endsWith(cmd.summary), cmd.name);
    assert.equal(row.indexOf(cmd.summary), 2 + width, cmd.name);
  }
});

test('every command has a description, 1-2 examples and only accepted flags', () => {
  assert.deepEqual(new Set(COMMANDS.map(c => c.name)), new Set(Object.keys(ACCEPTED_FLAGS)));
  for (const cmd of COMMANDS) {
    assert.ok(cmd.summary.trim().length > 0, cmd.name);
    assert.ok(cmd.description.trim().length > 0, cmd.name);
    assert.ok(Array.isArray(cmd.examples) && cmd.examples.length >= 1 && cmd.examples.length <= 2, cmd.name);
    for (const f of cmd.flags ?? []) {
      assert.ok(ACCEPTED_FLAGS[cmd.name].includes(flagName(f.flag)), `${cmd.name} documents ${f.flag}`);
      assert.ok(f.description.trim().length > 0, `${cmd.name} ${f.flag}`);
    }
    for (const s of cmd.subcommands ?? []) assert.ok(s.description.trim().length > 0, `${cmd.name} ${s.usage}`);
  }
  const backlog = COMMANDS.find(c => c.name === 'backlog');
  assert.ok(backlog);
  const backlogSubcommands = backlog.subcommands ?? [];
  assert.ok(backlogSubcommands.length);
  for (const verb of ['list', 'show', 'add', 'tag', 'status', 'assign', 'comment', 'todo', 'claim', 'start', 'done', 'release', 'drop', 'sync']) {
    assert.ok(backlogSubcommands.some(s => s.usage === verb || s.usage.startsWith(`${verb} `)), verb);
  }
});

test('unknown and missing commands print a short error naming bank --help and exit 2', () => {
  for (const args of [['bogus'], []]) {
    const r = spawnBank(args, { cwd: ROOT, env: missingBankEnv() });
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /bank --help/);
    assert.equal(r.stderr.trim().split('\n').length, 1, r.stderr);
  }
});

test('wrong arguments print a short error naming the command help and exit non-zero', async () => {
  const repo = mkrepo('help-err-proj', 'main');
  const cases = [
    { args: ['backlog', 'bogus'], code: 2 },
    { args: ['backlog', 'show'], code: 2 },
    { args: ['backlog', 'add', 'No kind'], code: 2 },
    { args: ['group', 'bogus'], code: 2 },
    { args: ['group', 'inbox'], code: 2 },
    { args: ['group', 'learn', '--bogus'], code: 2 },
    { args: ['ledger', '--bogus', 'x'], code: 2 },
    { args: ['ledger', 'add', '--bogus', 'x'], code: 2 },
    { args: ['ledger', 'add', '--item', 'x'], code: 2 },
    { args: ['guard', 'list', '--bogus'], code: 2 },
    { args: ['guard', 'show'], code: 2 },
    { args: ['guard', 'show', 'nope'], code: 2 },
    { args: ['guard', 'bogus'], code: 2 },
    { args: ['recent', '--days', '0'], code: 2 },
    { args: ['recent', '--project', '../bad'], code: 2 },
    { args: ['handoff'], code: 2 },
    { args: ['handoff', 'only-one'], code: 2 },
    { args: ['role-register'], code: 2 },
    { args: ['search'], code: 2 },
    { args: ['search', 'topic', '--bogus'], code: 2 },
    { args: ['log-close'], code: 2 },
    { args: ['log-close', join(tmp(), 'missing-log.md')], code: 2 },
    { args: ['log-close', join(tmp(), 'a.md'), join(tmp(), 'b.md')], code: 2 },
    { args: ['check', '--extra'], code: 2 },
    { args: ['sync', '--bogus'], code: 2 },
    { args: ['sync', '--msg'], code: 1 },
    { args: ['sync', '--msg', join(tmp(), 'missing-msg.txt')], code: 1 },
    { args: ['git-guard', '--bogus'], code: 2 },
    { args: ['agent-isolation', '--bogus'], code: 2 },
    { args: ['context-check', '--bogus'], code: 2 },
    { args: ['ledger-hook', '--bogus'], code: 2 },
  ];
  for (const c of cases) {
    const bank = tmp('help-err-bank-');
    const r = await runBank(c.args, { cwd: repo, env: envFor(tmp('help-home-'), bank), input: '', stdinIsTerminal: false });
    const name = c.args[0];
    assert.equal(r.status, c.code, `${c.args.join(' ')}: ${r.stderr}`);
    assert.equal(r.stdout, '', c.args.join(' '));
    assert.ok(r.stderr.includes(`bank ${name} --help`), `${c.args.join(' ')}: ${r.stderr}`);
  }
});

test('state and duplicate errors from backlog name the command help and exit 2', async () => {
  const bank = mkbank();
  const repo = mkrepo('help-state-proj', 'main');
  const env = envFor(tmp('help-home-'), bank);
  const run = (...args: string[]) => runBank(['backlog', ...args], { cwd: repo, env });
  assert.equal((await run('add', 'State item', '--kind', 'feat', '--id', 'state-item', '--intent', 'state checks pass')).status, 0);
  assert.equal((await run('todo', 'state-item', '--add', 'one step')).status, 0);
  const cases = [
    ['status', 'state-item', 'blocked'],
    ['todo', 'state-item', '--done', '5'],
    ['add', 'State item', '--kind', 'feat', '--id', 'state-item', '--intent', 'duplicate id'],
  ];
  for (const args of cases) {
    const r = await run(...args);
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stdout, '', args.join(' '));
    assert.ok(r.stderr.includes('bank backlog --help'), `${args.join(' ')}: ${r.stderr}`);
  }
  const noProject = await runBank(['backlog', 'list'], { cwd: tmp(), env });
  assert.equal(noProject.status, 2);
  assert.equal(noProject.stdout, '');
  assert.ok(noProject.stderr.includes('bank backlog --help'), noProject.stderr);
});

test('setup, uninstall and sync reject bad args without touching HOME or bank', async () => {
  for (const cmd of ['setup', 'uninstall', 'sync']) {
    const home = tmp('help-home-');
    const bank = mkbank();
    mkdirSync(join(home, '.local/bin'), { recursive: true });
    writeFileSync(join(home, '.local/bin/bank'), 'keep');
    writeFileSync(join(bank, 'sentinel.txt'), 'keep');
    const beforeHome = snapshotTree(home), beforeBank = snapshotTree(bank);
    const r = await runBank([cmd, '--bogus'], { cwd: ROOT, env: envFor(home, bank) });
    assert.equal(r.status, 2, `${cmd}: ${r.stderr}`);
    assert.ok(r.stderr.includes(`bank ${cmd} --help`), `${cmd}: ${r.stderr}`);
    assert.deepEqual(snapshotTree(home), beforeHome, `${cmd} changed HOME`);
    assert.deepEqual(snapshotTree(bank), beforeBank, `${cmd} changed bank`);
  }
});

test('hook exit codes stay 0 and context usage errors stay exit 0', async () => {
  const home = tmp('help-home-');
  const bank = mkbank();
  const repo = mkrepo('help-hook-exit-proj', 'main');
  const env = envFor(home, bank);
  const silentZero = async (args: string[], input?: string) => {
    const r = await runBank(args, { cwd: repo, env, input, stdinIsTerminal: false });
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    assert.equal(r.stdout, '', args.join(' '));
    assert.equal(r.stderr, '', args.join(' '));
  };
  await silentZero(['guard', 'run', 'before-tool', '--cli', 'claude'], 'not json');
  await silentZero(['guard', 'run', 'before-tool', '--cli', 'claude'], '[]');
  await silentZero(['guard', 'run', 'before-tool'], '');
  await silentZero(['guard', 'run', 'bogus', '--cli', 'claude'], JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', cwd: repo, tool_name: 'Bash', tool_input: { command: 'echo ok' } }));
  for (const args of [['ledger-hook', '--cli', 'claude'], ['git-guard'], ['agent-isolation'], ['context-check']]) {
    await silentZero(args, '');
    await silentZero(args, 'not json');
    await silentZero(args, '[]');
  }
  const usage = await runBank(['context', 'bogus'], { cwd: repo, env });
  assert.equal(usage.status, 0);
  assert.match(usage.stderr, /^usage: bank context </);
  assert.ok(usage.stderr.includes('bank context --help'));
  const noBank = await runBank(['context', 'rules'], { cwd: repo, env: envFor(home, join(tmp(), 'no-bank')) });
  assert.equal(noBank.status, 0);
  assert.match(noBank.stderr, /^bank: no bank at /);
  const bgBacklog = await runBank(['backlog', 'sync', '--bg'], { cwd: repo, env: envFor(home, join(tmp(), 'no-bank')) });
  assert.equal(bgBacklog.status, 0);
  const bgSync = await runBank(['sync', '--bg'], { cwd: repo, env: envFor(home, join(tmp(), 'no-bank')) });
  assert.equal(bgSync.status, 0);
});

test('context, search and log-close --help document their flags, positional args and output columns', async () => {
  const ctx = await runBank(['context', '--help'], { cwd: ROOT, env: missingBankEnv() });
  assert.equal(ctx.status, 0, ctx.stderr);
  assert.ok(ctx.stdout.includes('--inbox'), ctx.stdout);
  assert.ok(ctx.stdout.includes('--part'), ctx.stdout);
  assert.ok(!ctx.stdout.includes('--group'), ctx.stdout);
  assert.ok(!ctx.stdout.includes('--global'), ctx.stdout);

  const search = await runBank(['search', '--help'], { cwd: ROOT, env: missingBankEnv() });
  assert.equal(search.status, 0, search.stderr);
  assert.ok(search.stdout.includes('<terms...>'), search.stdout);
  for (const col of ['path', 'via', 'cos=<n>|bm25=<n>', 'summary', '  > <snippet>']) {
    assert.ok(search.stdout.includes(col), `${col} missing from:\n${search.stdout}`);
  }

  const logClose = await runBank(['log-close', '--help'], { cwd: ROOT, env: missingBankEnv() });
  assert.equal(logClose.status, 0, logClose.stderr);
  assert.ok(logClose.stdout.includes('<file>'), logClose.stdout);
});
