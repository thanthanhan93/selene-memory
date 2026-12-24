#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const NEW_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const DEFAULT_POC = '/Users/than.an/workspace/luna-bank-framework/.worktrees/lbf-363-group-memory-poc';

function parseArgs(argv) {
  let poc = DEFAULT_POC, out = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--poc' && argv[i + 1]) poc = argv[++i];
    else if (argv[i] === '--out' && argv[i + 1]) out = argv[++i];
    else {
      console.error(`compare-poc-context: unknown arg: ${argv[i]}`);
      process.exit(2);
    }
  }
  return { poc, out };
}

/** @param {string} root @param {string} rel @param {string} s */
function put(root, rel, s) {
  const f = join(root, rel);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, s);
}

function gitInit(dir) {
  mkdirSync(dir, { recursive: true });
  const base = ['-c', 'user.name=compare', '-c', 'user.email=compare@test', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];
  execFileSync('git', [...base, 'init', '-q'], { cwd: dir, encoding: 'utf8' });
  execFileSync('git', [...base, 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir, encoding: 'utf8' });
}

function buildFixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'selene-compare-')));
  const home = join(base, 'home');
  const bank = join(base, 'bank');
  const repoInCds = join(base, 'work', 'repo-in-cds');
  const repoOutside = join(base, 'work', 'repo-outside');
  const oneBot = join(home, '.orca', 'bots', 'OneBot');
  const orcafy = join(home, '.orca', 'bots', 'Orcafy');
  const fakeBin = join(base, 'bin');
  mkdirSync(join(home, '.config/luna-bank/group-memory'), { recursive: true });
  writeFileSync(join(home, '.config/luna-bank/group-memory/state.json'), JSON.stringify({ on: true }) + '\n');
  gitInit(repoInCds);
  gitInit(repoOutside);
  put(bank, 'me.md', [
    '## Replies',
    '- Reply line one for the owner.',
    '- Reply line two.',
    '',
    '## Decisions',
    '- Decision line one.',
    '',
    '## Before acting',
    '- Check the work context first.',
    '',
    '## Evidence',
    '- Read the source before citing it.',
    '',
  ].join('\n'));
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repoInCds], bots: [oneBot, orcafy] }));
  put(bank, 'groups/cds/guide.md', '# Guide\n\n- Use small commits.\n- Run the tests before reporting.\n');
  put(bank, 'groups/cds/howto/deploy.md', '# Deploy\n\n- Run the deploy script.\n');
  put(bank, 'groups/cds/inbox.jsonl', [
    JSON.stringify({ at: '2026-12-23T09:00:00.000Z', text: 'Owner wants short replies first.' }),
    JSON.stringify({ at: '2026-12-23T10:00:00.000Z', text: 'Always show the command that proved a fact.' }),
  ].join('\n') + '\n');
  put(bank, 'groups/ops/group.json', JSON.stringify({ repos: [], bots: [orcafy] }));
  put(bank, 'groups/ops/guide.md', '# Guide\n\n- Check the queue before a deploy.\n');
  put(bank, 'groups/ops/inbox.jsonl', JSON.stringify({ at: '2026-12-23T11:00:00.000Z', text: 'Ops inbox line.' }) + '\n');
  put(home, '.orca/bots/OneBot/bank-bot.json', JSON.stringify({ name: 'OneBot', repos: [repoInCds], preset: 'cheap' }));
  put(home, '.orca/bots/Orcafy/bank-bot.json', JSON.stringify({ name: 'Orcafy', repos: [repoInCds], preset: 'cheap' }));
  mkdirSync(fakeBin, { recursive: true });
  const fakeOrca = join(fakeBin, 'orca');
  writeFileSync(fakeOrca, `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify({
    ok: true,
    result: {
      workers: [
        { agentTerminalHandle: 'term_worker', dispatchStatus: 'dispatched' },
        { agentTerminalHandle: 'term_lead', dispatchStatus: 'dispatched' },
      ],
    },
  })}\nEOF\n`);
  chmodSync(fakeOrca, 0o755);
  const baseEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('BANK_') || k.startsWith('ORCA_') || k === 'NODE_TEST_CONTEXT') continue;
    if (typeof v === 'string') baseEnv[k] = v;
  }
  const env = { ...baseEnv, HOME: home, MEMORY_BANK: bank, PATH: `${fakeBin}:${baseEnv.PATH || ''}` };
  return { base, home, bank, repoInCds, repoOutside, oneBot, orcafy, env };
}

const MAIN_COMMANDS = [
  ['context', 'glossary'],
  ['context', 'glossary', '--inbox', '--group'],
  ['context', 'glossary', '--inbox'],
  ['context', 'protocol'],
  ['context', 'protocol', '--part', '1'],
  ['context', 'protocol', '--part', '2'],
  ['context', 'rules'],
  ['context', 'rules', '--global'],
  ['context', 'skills'],
  ['context', 'group', 'cds'],
  ['context', 'group', 'ops'],
  ['context', 'role'],
];
const WORKER_COMMANDS = [
  ...MAIN_COMMANDS,
  ['context', 'protocol', '--part', '1', '--group'],
  ['context', 'protocol', '--part', '2', '--group'],
  ['context', 'subagent', '--cli', 'opencode', '--worker'],
  ['context', 'subagent', '--cli', 'claude', '--worker'],
];
const SUBAGENT_COMMANDS = [
  ['context', 'subagent', '--cli', 'claude'],
  ['context', 'subagent', '--cli', 'opencode'],
  ['context', 'subagent', '--cli', 'agy'],
  ['context', 'subagent', '--cli', 'opencode', '--worker'],
];
const LEAD_COMMANDS = [
  ['context', 'lead'],
  ['context', 'role'],
  ...MAIN_COMMANDS.filter(c => !(c[0] === 'context' && c[1] === 'role')),
];

function kinds(fx) {
  return [
    { name: 'one-group bot', cwd: fx.oneBot, env: {}, commands: MAIN_COMMANDS },
    { name: 'multi-group bot', cwd: fx.orcafy, env: {}, commands: MAIN_COMMANDS },
    { name: 'ordinary session in a repo', cwd: fx.repoInCds, env: {}, commands: MAIN_COMMANDS },
    { name: 'repo outside every group', cwd: fx.repoOutside, env: {}, commands: MAIN_COMMANDS },
    { name: 'Orca worker', cwd: fx.repoInCds, env: { ORCA_TERMINAL_HANDLE: 'term_worker' }, commands: WORKER_COMMANDS },
    { name: 'subagent', cwd: fx.repoInCds, env: {}, commands: SUBAGENT_COMMANDS },
    { name: 'lead', cwd: fx.repoInCds, env: { ORCA_TERMINAL_HANDLE: 'term_lead' }, commands: LEAD_COMMANDS },
  ];
}

function runFramework(root, fx, list) {
  const out = new Map();
  for (const kind of list) {
    rmSync(join(fx.bank, '.cache'), { recursive: true, force: true });
    const results = kind.commands.map(args => {
      const r = spawnSync(process.execPath, [join(root, 'bin', 'bank.mjs'), ...args], {
        cwd: kind.cwd,
        env: { ...fx.env, ...kind.env },
        encoding: 'utf8',
      });
      return { args, status: r.status, signal: r.signal, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    });
    out.set(kind.name, results);
  }
  return out;
}

function normalize(text, roots) {
  let s = text;
  for (const { root, raw } of roots) {
    for (const p of new Set([root, raw].filter(Boolean))) {
      if (p) s = s.replaceAll(p, '<FRAMEWORK>');
    }
  }
  return s;
}

function lcsOps(a, b) {
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push([' ', a[i]]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push(['-', a[i]]); i++; }
    else { ops.push(['+', b[j]]); j++; }
  }
  while (i < n) ops.push(['-', a[i++]]);
  while (j < m) ops.push(['+', b[j++]]);
  return ops;
}

function unifiedDiff(aText, bText, labelA, labelB) {
  const a = aText.split('\n'), b = bText.split('\n');
  const ops = lcsOps(a, b);
  const changed = [];
  for (let i = 0; i < ops.length; i++) if (ops[i][0] !== ' ') changed.push(i);
  if (!changed.length) return '';
  const ranges = [];
  for (const idx of changed) {
    const s = Math.max(0, idx - 3), e = Math.min(ops.length - 1, idx + 3);
    const last = ranges[ranges.length - 1];
    if (last && s <= last.e + 1) last.e = Math.max(last.e, e);
    else ranges.push({ s, e });
  }
  let oldNo = 1, newNo = 1;
  const oldAt = [], newAt = [];
  for (const [op] of ops) {
    oldAt.push(oldNo);
    newAt.push(newNo);
    if (op !== '+') oldNo++;
    if (op !== '-') newNo++;
  }
  let out = `--- ${labelA}\n+++ ${labelB}\n`;
  for (const { s, e } of ranges) {
    let oc = 0, nc = 0;
    for (let k = s; k <= e; k++) {
      if (ops[k][0] !== '+') oc++;
      if (ops[k][0] !== '-') nc++;
    }
    const oldStart = oc ? oldAt[s] : Math.max(1, oldAt[s] - 1);
    const newStart = nc ? newAt[s] : Math.max(1, newAt[s] - 1);
    out += `@@ -${oldStart},${oc} +${newStart},${nc} @@\n`;
    for (let k = s; k <= e; k++) out += `${ops[k][0]}${ops[k][1]}\n`;
  }
  return out;
}

function main() {
  const { poc, out } = parseArgs(process.argv.slice(2));
  if (!existsSync(join(poc, 'bin', 'bank.mjs'))) {
    console.error(`compare-poc-context: PoC bank.mjs not found under ${poc}`);
    return 2;
  }
  const pocRoot = realpathSync(poc);
  const fx = buildFixture();
  const list = kinds(fx);
  try {
    const roots = [
      { root: pocRoot, raw: poc },
      { root: NEW_ROOT, raw: NEW_ROOT },
    ];
    const report = [];
    report.push(`PoC: ${pocRoot}`);
    report.push(`New: ${NEW_ROOT}`);
    report.push(`Kinds: ${list.length}`);
    let compared = 0, mismatches = 0;
    for (const kind of list) {
      rmSync(join(fx.bank, '.cache'), { recursive: true, force: true });
      const pocResults = runFramework(pocRoot, fx, [kind]).get(kind.name);
      rmSync(join(fx.bank, '.cache'), { recursive: true, force: true });
      const newResults = runFramework(NEW_ROOT, fx, [kind]).get(kind.name);
      report.push('', `## ${kind.name}`);
      for (let i = 0; i < kind.commands.length; i++) {
        compared++;
        const p = pocResults[i], n = newResults[i];
        const label = `bank ${kind.commands[i].join(' ')}`;
        const pStdout = normalize(p.stdout, roots), nStdout = normalize(n.stdout, roots);
        const pStderr = normalize(p.stderr, roots), nStderr = normalize(n.stderr, roots);
        const same = p.status === n.status && pStdout === nStdout && pStderr === nStderr;
        if (same) {
          report.push(`PASS ${label}`);
          continue;
        }
        mismatches++;
        report.push(`FAIL ${label}`);
        if (p.status !== n.status) report.push(`exit: poc=${p.status} new=${n.status}`);
        if (pStdout !== nStdout) report.push(unifiedDiff(pStdout, nStdout, `poc ${label} stdout`, `new ${label} stdout`).trimEnd());
        if (pStderr !== nStderr) report.push(unifiedDiff(pStderr, nStderr, `poc ${label} stderr`, `new ${label} stderr`).trimEnd());
      }
    }
    report.push('', `RESULT: ${mismatches === 0 ? 'PASS' : 'FAIL'} (${compared - mismatches}/${compared} commands matched, ${mismatches} mismatch(es))`);
    const text = report.join('\n') + '\n';
    process.stdout.write(text);
    if (out) {
      mkdirSync(dirname(resolve(out)), { recursive: true });
      writeFileSync(resolve(out), text);
    }
    return mismatches === 0 ? 0 : 1;
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exit(main());
}
