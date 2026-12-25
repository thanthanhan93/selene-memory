#!/usr/bin/env node
// Tool: compare new bank context output with the PoC on one shared temp bank. Run: node tools/compare-poc-context.mjs --poc <dir>. Used by: owner.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const NEW_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));

const FIX = {
  meReply: 'Reply line one for the owner.',
  meReply2: 'Reply line two.',
  meDecision: 'Decision line one.',
  meBefore: 'Check the work context first.',
  meEvidence: 'Read the source before citing it.',
  guideCds: 'Use small commits.',
  guideCds2: 'Run the tests before reporting.',
  guideOps: 'Check the queue before a deploy.',
  inboxCds: 'Owner wants short replies first.',
  inboxCds2: 'Always show the command that proved a fact.',
  inboxOps: 'Ops inbox line.',
};
const ME = '# How I work (me.md)';
const GROUPS = '# Groups';
const SAID = '## Said today';
const PROTOCOL = '# Group memory protocol';
const GUIDE_CDS = '# Group cds guide';
const GUIDE_OPS = '# Group ops guide';

function parseArgs(argv) {
  let poc = '', out = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--poc') {
      if (!argv[i + 1]) {
        console.error('compare-poc-context: --poc needs a directory');
        process.exit(2);
      }
      poc = argv[++i];
    } else if (argv[i] === '--out') {
      if (!argv[i + 1]) {
        console.error('compare-poc-context: --out needs a file');
        process.exit(2);
      }
      out = argv[++i];
    } else {
      console.error(`compare-poc-context: unknown arg: ${argv[i]}`);
      process.exit(2);
    }
  }
  if (!poc) {
    console.error('compare-poc-context: missing --poc <dir>');
    process.exit(2);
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
    `- ${FIX.meReply}`,
    `- ${FIX.meReply2}`,
    '',
    '## Decisions',
    `- ${FIX.meDecision}`,
    '',
    '## Before acting',
    `- ${FIX.meBefore}`,
    '',
    '## Evidence',
    `- ${FIX.meEvidence}`,
    '',
  ].join('\n'));
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repoInCds], bots: [oneBot, orcafy] }));
  put(bank, 'groups/cds/guide.md', `# Guide\n\n- ${FIX.guideCds}\n- ${FIX.guideCds2}\n`);
  put(bank, 'groups/cds/howto/deploy.md', '# Deploy\n\n- Run the deploy script.\n');
  put(bank, 'groups/cds/inbox.jsonl', [
    JSON.stringify({ at: '2026-12-23T09:00:00.000Z', text: FIX.inboxCds }),
    JSON.stringify({ at: '2026-12-23T10:00:00.000Z', text: FIX.inboxCds2 }),
  ].join('\n') + '\n');
  put(bank, 'groups/ops/group.json', JSON.stringify({ repos: [], bots: [orcafy] }));
  put(bank, 'groups/ops/guide.md', `# Guide\n\n- ${FIX.guideOps}\n`);
  put(bank, 'groups/ops/inbox.jsonl', JSON.stringify({ at: '2026-12-23T11:00:00.000Z', text: FIX.inboxOps }) + '\n');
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

/** @param {string[]} [includes] @param {string[]} [excludes] */
const check = (includes = [], excludes = []) => ({ includes, excludes });
const EMPTY = { empty: true };

const CHECKS = {
  'one-group bot': {
    'glossary': check([ME, FIX.meReply, FIX.meDecision, FIX.meBefore], [SAID, FIX.inboxCds, GUIDE_CDS, FIX.guideCds, GROUPS]),
    'glossary --inbox --group': check([SAID, FIX.inboxCds], [ME, FIX.meReply, GUIDE_CDS]),
    'glossary --inbox': check([SAID, FIX.inboxCds], [ME, FIX.meReply, GUIDE_CDS]),
    'protocol': check([PROTOCOL, GUIDE_CDS, FIX.guideCds], [FIX.meReply, SAID]),
    'protocol --part 1': check([PROTOCOL], [GUIDE_CDS, FIX.guideCds]),
    'protocol --part 2': check([GUIDE_CDS, FIX.guideCds], [PROTOCOL, ME]),
    'rules': EMPTY,
    'rules --global': EMPTY,
    'group cds': check([GUIDE_CDS, FIX.guideCds, SAID, FIX.inboxCds]),
    'group ops': check([GUIDE_OPS, FIX.guideOps, SAID, FIX.inboxOps]),
    'role': check(['"role":"bot"']),
  },
  'multi-group bot': {
    'glossary': check([ME, FIX.meReply, GROUPS, '- cds:', '- ops:'], [SAID, FIX.inboxCds, FIX.inboxOps, GUIDE_CDS, GUIDE_OPS, FIX.guideCds, FIX.guideOps]),
    'glossary --inbox --group': EMPTY,
    'glossary --inbox': EMPTY,
    'protocol': check([PROTOCOL], [GUIDE_CDS, GUIDE_OPS, FIX.guideCds, FIX.guideOps]),
    'protocol --part 1': check([PROTOCOL]),
    'protocol --part 2': EMPTY,
    'rules': EMPTY,
    'rules --global': EMPTY,
    'group cds': check([GUIDE_CDS, FIX.guideCds, SAID, FIX.inboxCds]),
    'group ops': check([GUIDE_OPS, FIX.guideOps, SAID, FIX.inboxOps]),
    'role': check(['"role":"bot"']),
  },
  'ordinary session in a repo': {
    'glossary': check([ME, FIX.meReply, FIX.meDecision, FIX.meBefore], [SAID, GUIDE_CDS, FIX.guideCds, GROUPS]),
    'glossary --inbox --group': check([SAID, FIX.inboxCds], [ME, GUIDE_CDS]),
    'glossary --inbox': check([SAID, FIX.inboxCds], [ME, GUIDE_CDS]),
    'protocol': check([PROTOCOL, GUIDE_CDS, FIX.guideCds], [FIX.meReply, SAID]),
    'protocol --part 1': check([PROTOCOL], [GUIDE_CDS, FIX.guideCds]),
    'protocol --part 2': check([GUIDE_CDS, FIX.guideCds], [PROTOCOL, ME]),
    'rules': EMPTY,
    'rules --global': EMPTY,
    'group cds': check([GUIDE_CDS, FIX.guideCds, SAID, FIX.inboxCds]),
    'group ops': check([GUIDE_OPS, FIX.guideOps, SAID, FIX.inboxOps]),
    'role': check(['"hit":false']),
  },
  'repo outside every group': {
    'glossary': check([ME, FIX.meReply], [SAID, GROUPS, GUIDE_CDS, FIX.guideCds]),
    'glossary --inbox --group': EMPTY,
    'glossary --inbox': EMPTY,
    'protocol': check([PROTOCOL], [GUIDE_CDS, GUIDE_OPS, FIX.guideCds, FIX.guideOps]),
    'protocol --part 1': check([PROTOCOL], [GUIDE_CDS, FIX.guideCds]),
    'protocol --part 2': EMPTY,
    'rules': EMPTY,
    'rules --global': EMPTY,
    'group cds': check([GUIDE_CDS, FIX.guideCds, SAID, FIX.inboxCds]),
    'group ops': check([GUIDE_OPS, FIX.guideOps, SAID, FIX.inboxOps]),
    'role': check(['"hit":false']),
  },
  'Orca worker': {
    'glossary': EMPTY,
    'glossary --inbox --group': EMPTY,
    'glossary --inbox': EMPTY,
    'protocol': check([GUIDE_CDS, FIX.guideCds], [PROTOCOL, ME, FIX.meReply, SAID]),
    'protocol --part 1': EMPTY,
    'protocol --part 2': check([GUIDE_CDS, FIX.guideCds], [PROTOCOL, ME]),
    'rules': check([ME, FIX.meBefore], [FIX.meReply, FIX.meDecision, GUIDE_CDS, SAID]),
    'rules --global': check([ME, FIX.meBefore], [FIX.meReply, FIX.meDecision]),
    'group cds': check([GUIDE_CDS, FIX.guideCds, SAID, FIX.inboxCds]),
    'group ops': check([GUIDE_OPS, FIX.guideOps, SAID, FIX.inboxOps]),
    'role': check(['"mode":"worker"']),
    'protocol --part 1 --group': EMPTY,
    'protocol --part 2 --group': check([GUIDE_CDS, FIX.guideCds], [PROTOCOL, ME]),
    'subagent --cli opencode --worker': check([ME, FIX.meBefore, GUIDE_CDS, FIX.guideCds], [FIX.meReply, FIX.meDecision, PROTOCOL]),
    'subagent --cli claude --worker': check([ME, FIX.meBefore, GUIDE_CDS, FIX.guideCds], [FIX.meReply, FIX.meDecision, PROTOCOL]),
  },
  'subagent': {
    'subagent --cli claude': check([ME, FIX.meBefore, GUIDE_CDS, FIX.guideCds], [FIX.meReply, FIX.meDecision, '## Replies', '## Decisions', PROTOCOL]),
    'subagent --cli opencode': check([ME, FIX.meBefore, GUIDE_CDS, FIX.guideCds], [FIX.meReply, FIX.meDecision, '## Replies', '## Decisions', PROTOCOL]),
    'subagent --cli agy': check([ME, FIX.meBefore, GUIDE_CDS, FIX.guideCds], [FIX.meReply, FIX.meDecision, '## Replies', '## Decisions', PROTOCOL]),
    'subagent --cli opencode --worker': check([ME, FIX.meBefore, GUIDE_CDS, FIX.guideCds], [FIX.meReply, FIX.meDecision, '## Replies', '## Decisions', PROTOCOL]),
  },
  'lead': {
    'lead': check([PROTOCOL, '## Replies', FIX.meReply, '## Decisions', FIX.meDecision, SAID, FIX.inboxCds, FIX.inboxCds2], [FIX.meBefore, FIX.meEvidence, GUIDE_CDS, FIX.guideCds]),
    'role': check(['"role":"lead"']),
    'glossary': check([ME, FIX.meReply, FIX.meDecision, FIX.meBefore], [SAID, GUIDE_CDS]),
    'glossary --inbox --group': check([SAID, FIX.inboxCds], [ME, GUIDE_CDS]),
    'glossary --inbox': check([SAID, FIX.inboxCds], [ME, GUIDE_CDS]),
    'protocol': check([PROTOCOL, GUIDE_CDS, FIX.guideCds], [FIX.meReply]),
    'protocol --part 1': check([PROTOCOL], [GUIDE_CDS]),
    'protocol --part 2': check([GUIDE_CDS, FIX.guideCds], [PROTOCOL]),
    'rules': EMPTY,
    'rules --global': EMPTY,
    'group cds': check([GUIDE_CDS, FIX.guideCds]),
    'group ops': check([GUIDE_OPS, FIX.guideOps]),
  },
};

/**
 * @typedef {{ exact: string, trimmed: string }} ProtocolTexts
 * @typedef {{ root: string, raw?: string }} RootEntry
 */

/**
 * @param {string} raw
 * @param {{ bank: string, bankBin: string, bankRef: string }} vars
 */
export function resolveProtocolText(raw, { bank, bankBin, bankRef }) {
  return raw
    .replaceAll('${MEMORY_BANK:-$HOME/bank}', bank)
    .replaceAll('${BANK_BIN}', bankBin)
    .replaceAll('${BANK_REF}', bankRef);
}

/**
 * @param {string} root
 * @param {string} bank
 * @returns {ProtocolTexts}
 */
export function loadProtocol(root, bank) {
  const raw = readFileSync(join(root, 'prompts', 'group-protocol.md'), 'utf8');
  const exact = resolveProtocolText(raw, {
    bank,
    bankBin: join(root, 'bin', 'bank.mjs'),
    bankRef: join(root, 'prompts', 'protocol'),
  });
  return { exact, trimmed: exact.trim() };
}

/**
 * @param {string} text
 * @param {string} needle
 */
export function countOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0, at = 0;
  for (;;) {
    const i = text.indexOf(needle, at);
    if (i < 0) return count;
    count++;
    at = i + needle.length;
  }
}

/**
 * @param {string} text
 * @param {ProtocolTexts} protocol
 */
export function stripProtocol(text, protocol) {
  const escape = '~';
  const marker = `${escape}PROTOCOL${escape}`;
  const needles = [protocol.exact, protocol.trimmed].filter(Boolean).sort((a, b) => b.length - a.length);
  let out = '';
  let at = 0;
  while (at < text.length) {
    const needle = needles.find(n => text.startsWith(n, at));
    if (needle) {
      out += marker;
      at += needle.length;
    } else {
      const ch = text[at];
      out += ch === escape ? escape + escape : ch;
      at++;
    }
  }
  return out;
}

/**
 * @param {string} pocStdout
 * @param {string} newStdout
 */
function stripPocRoleSkills(pocStdout, newStdout) {
  try {
    const p = JSON.parse(pocStdout);
    const n = JSON.parse(newStdout);
    if (Array.isArray(p?.context) && Array.isArray(n?.context) && p.context.includes('skills') && !n.context.includes('skills')) {
      p.context = p.context.filter(x => x !== 'skills');
      return JSON.stringify(p) + (pocStdout.endsWith('\n') ? '\n' : '');
    }
  } catch {
    return pocStdout;
  }
  return pocStdout;
}

/**
 * @param {{ status: number | null, stdout: string, stderr: string }} pocRun
 * @param {{ status: number | null, stdout: string, stderr: string }} newRun
 * @param {{ kind: { name: string }, cmdKey: string }} meta
 * @param {{ roots: RootEntry[], pocProtocol: ProtocolTexts, newProtocol: ProtocolTexts }} ctx
 */
export function compareRun(pocRun, newRun, meta, ctx) {
  const protocol = [];
  for (const stream of /** @type {const} */ (['stdout', 'stderr'])) {
    const pc = countOccurrences(pocRun[stream], ctx.pocProtocol.trimmed);
    const nc = countOccurrences(newRun[stream], ctx.newProtocol.trimmed);
    if (pc !== nc) protocol.push(`protocol occurrences in ${stream}: poc=${pc} new=${nc}`);
  }
  const expectProblems = problemsFor(meta.kind, meta.cmdKey, normalize(pocRun.stdout, ctx.roots));
  const rawPStdout = normalize(stripProtocol(pocRun.stdout, ctx.pocProtocol), ctx.roots);
  const nStdout = normalize(stripProtocol(newRun.stdout, ctx.newProtocol), ctx.roots);
  const pStdout = meta.cmdKey === 'role' ? stripPocRoleSkills(rawPStdout, nStdout) : rawPStdout;
  const pStderr = normalize(stripProtocol(pocRun.stderr, ctx.pocProtocol), ctx.roots);
  const nStderr = normalize(stripProtocol(newRun.stderr, ctx.newProtocol), ctx.roots);
  const statusDiff = pocRun.status !== newRun.status;
  const same = protocol.length === 0 && expectProblems.length === 0 && !statusDiff && pStdout === nStdout && pStderr === nStderr;
  return { same, protocol, expectProblems, statusDiff, pStdout, nStdout, pStderr, nStderr };
}

/** @param {{ name: string } | string} kind @param {string} label */
export function problemsFor(kind, label, stdout) {
  const name = typeof kind === 'string' ? kind : kind.name;
  const spec = CHECKS[name]?.[label];
  if (!spec) return [`no expected-content check defined for ${name} / ${label}`];
  const out = [];
  if (spec.empty) {
    if (stdout !== '') out.push(`expected empty stdout, got ${stdout.length} chars`);
    return out;
  }
  for (const s of spec.includes || []) if (!stdout.includes(s)) out.push(`PoC stdout missing ${JSON.stringify(s)}`);
  for (const s of spec.excludes || []) if (stdout.includes(s)) out.push(`PoC stdout unexpectedly contains ${JSON.stringify(s)}`);
  return out;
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
  if (!existsSync(join(NEW_ROOT, 'bin', 'bank.mjs'))) {
    console.error(`compare-poc-context: new repo root lacks bin/bank.mjs: ${NEW_ROOT}`);
    return 2;
  }
  let pocRoot = '';
  try { pocRoot = realpathSync(poc); } catch { pocRoot = ''; }
  if (!pocRoot || !existsSync(join(pocRoot, 'bin', 'bank.mjs'))) {
    console.error(`compare-poc-context: PoC bank.mjs not found under ${poc}`);
    return 2;
  }
  if (pocRoot === NEW_ROOT) {
    console.error(`compare-poc-context: --poc resolves to the new repo root (${pocRoot}); pass an independent PoC checkout`);
    return 2;
  }
  const fx = buildFixture();
  const list = kinds(fx);
  try {
    const roots = [
      { root: pocRoot, raw: poc },
      { root: NEW_ROOT, raw: NEW_ROOT },
    ];
    const ctx = {
      roots,
      pocProtocol: loadProtocol(pocRoot, fx.bank),
      newProtocol: loadProtocol(NEW_ROOT, fx.bank),
    };
    const report = [];
    report.push(`PoC: ${pocRoot}`);
    report.push(`New: ${NEW_ROOT}`);
    report.push('Protocol: each side\'s own resolved protocol text is stripped from stdout/stderr before diffing; protocol occurrence counts are compared first');
    report.push(`Kinds: ${list.length}`);
    let compared = 0, mismatches = 0;
    for (const kind of list) {
      rmSync(join(fx.bank, '.cache'), { recursive: true, force: true });
      const pocResults = runFramework(pocRoot, fx, [kind]).get(kind.name);
      rmSync(join(fx.bank, '.cache'), { recursive: true, force: true });
      const newResults = runFramework(NEW_ROOT, fx, [kind]).get(kind.name);
      report.push('', `## ${kind.name}`);
      let pocNonEmpty = false;
      for (let i = 0; i < kind.commands.length; i++) {
        compared++;
        const p = pocResults[i], n = newResults[i];
        if (p.stdout.trim() !== '') pocNonEmpty = true;
        const label = `bank ${kind.commands[i].join(' ')}`;
        const cmdKey = kind.commands[i].slice(1).join(' ');
        const r = compareRun(p, n, { kind, cmdKey }, ctx);
        if (r.same) {
          report.push(`PASS ${label}`);
          continue;
        }
        mismatches++;
        report.push(`FAIL ${label}`);
        for (const msg of r.protocol) report.push(`protocol: ${msg}`);
        for (const msg of r.expectProblems) report.push(`expect: ${msg}`);
        if (r.statusDiff) report.push(`exit: poc=${p.status} new=${n.status}`);
        if (r.pStdout !== r.nStdout) report.push(unifiedDiff(r.pStdout, r.nStdout, `poc ${label} stdout`, `new ${label} stdout`).trimEnd());
        if (r.pStderr !== r.nStderr) report.push(unifiedDiff(r.pStderr, r.nStderr, `poc ${label} stderr`, `new ${label} stderr`).trimEnd());
      }
      if (!pocNonEmpty) {
        mismatches++;
        report.push(`FAIL ${kind.name}: PoC produced no non-empty output`);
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
