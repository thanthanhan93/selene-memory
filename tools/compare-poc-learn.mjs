// Tool: compare bank group learn report and file changes between this repo and the PoC on temp banks. Run: node tools/compare-poc-learn.mjs --poc <dir>. Used by: owner.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const NEW_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const NOW = '2026-12-23T20:00:00.000Z';
const SINCE = '2026-12-23T18:00:00.000Z';
const OWNER_MS = '2026-12-23T19:00:00.000Z';
const BEFORE_MS = '2026-12-23T18:59:00.000Z';
const GROUP = 'g';
const OWNER_WORDS = 'Always run the smoke test before opening a PR.';
const GUIDE = '# Group g guide\n\n- Run the smoke test before opening a PR.\n';
const HOWTO = '# Ops\n\n- Check the queue before a deploy.\n';
const ME = '# How I work (me.md)\n\n- Keep replies short.\n';
const GUIDE_LESSON = 'Run the smoke test first.';
const HOWTO_LESSON = 'Do the smoke test before opening a PR.';
const DROPPED_LESSON = 'Old dropped lesson.';
const SEEDED_CASES = [
  JSON.stringify({
    at: '2026-12-20T00:00:00.000Z', text: 'Old words.', lesson: DROPPED_LESSON, count: 1, status: 'dropped', droppedAt: '2026-12-20T00:00:00.000Z',
  }),
].join('\n') + '\n';
const TAIL_CHARS = 2000;
/** @type {Scenario[]} */
const SCENARIOS = [
  { name: 'apply', runs: 3, applies: true },
  { name: 'propose', runs: 2, applies: false },
];

/**
 * @typedef {{ base: string, home: string, bank: string, repo: string, stubs: string }} Side
 * @typedef {{ code: number | null, out: string, err: string }} RunResult
 * @typedef {{ passed: number, total: number }} Tally
 * @typedef {{ name: string, runs: number, applies: boolean }} Scenario
 * @typedef {{ name: string, ok: boolean, detail: string }} Check
 */

/** @param {string[]} argv */
function parseArgs(argv) {
  let poc = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--poc') {
      if (!argv[i + 1]) {
        console.error('compare-poc-learn: --poc needs a directory');
        process.exit(2);
      }
      poc = argv[++i];
    } else {
      console.error(`compare-poc-learn: unknown arg: ${argv[i]}`);
      process.exit(2);
    }
  }
  if (!poc) {
    console.error('compare-poc-learn: missing --poc <dir>');
    process.exit(2);
  }
  return { poc };
}

/** @param {string} root @param {string} rel @param {string} s */
function put(root, rel, s) {
  const f = join(root, rel);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, s);
}

/** @param {string} work @param {string} label @param {boolean} [applies] @param {'new' | 'poc'} [mode] @returns {Side} */
function buildSide(work, label, applies = false, mode = 'poc') {
  const base = join(work, label);
  const home = join(base, 'home');
  const bank = join(base, 'bank');
  const repo = join(base, 'repo');
  const stubs = join(base, 'stubs');
  for (const d of [home, bank, repo, stubs]) mkdirSync(d, { recursive: true });
  const group = applies ? { repos: [repo], bots: [], autoApply: true } : { repos: [repo], bots: [] };
  put(bank, 'groups/g/group.json', JSON.stringify(group) + '\n');
  put(bank, 'groups/g/guide.md', GUIDE);
  put(bank, 'groups/g/howto/ops.md', HOWTO);
  put(bank, 'groups/g/cases.jsonl', SEEDED_CASES);
  put(bank, 'groups/g/inbox.jsonl', [
    JSON.stringify({ at: '2026-12-23T19:05:00.000Z', text: 'Check the queue before a deploy.' }),
    JSON.stringify({ at: '2026-12-23T19:10:00.000Z', text: 'Keep replies short.' }),
  ].join('\n') + '\n');
  put(bank, 'me.md', ME);
  put(home, '.claude/projects/p/s.jsonl', [
    { type: 'assistant', timestamp: BEFORE_MS, cwd: repo, message: { content: 'assistant reply before the owner message' } },
    { type: 'user', timestamp: OWNER_MS, cwd: repo, promptSource: 'typed', turnOrigin: 'human', entrypoint: 'cli', message: { content: OWNER_WORDS } },
  ].map(r => JSON.stringify(r)).join('\n') + '\n');
  const claude = join(stubs, 'claude');
  if (mode === 'new') {
    writeFileSync(claude, `#!/usr/bin/env node
const fs = require('node:fs');
const input = fs.readFileSync(0, 'utf8');
const args = process.argv.slice(2);
const isSort = args.includes('opus');
if (!isSort) {
  const rows = input.split('\\n').filter(Boolean).map(l => JSON.parse(l));
  const out = rows.map(r => JSON.stringify({ id: r.id, result: 'keep', reason: ${JSON.stringify(GUIDE_LESSON)} })).join('\\n');
  process.stdout.write(JSON.stringify({ result: out, total_cost_usd: 0.25 }));
  process.exit(0);
}
const marker = '# events\\n';
const start = input.indexOf(marker);
const events = start >= 0
  ? input.slice(start + marker.length).split('\\n').filter(Boolean).map(l => JSON.parse(l))
  : [];
const byId = new Map(events.map(e => [e.id, e]));
const ref = id => byId.get(id)?.evidenceId;
const resp = {
  events: [
    { id: '1', pointIds: ['p1'] },
    { id: 'i1', pointIds: ['p2'] },
    { id: 'i2', pointIds: ['p3'] },
  ],
  points: [
    {
      id: 'p1', kind: 'proposal', evidenceIds: [ref('1')],
      reason: 'Them quy tac vao guide.', op: 'add', target: 'guide', before: '',
      text: ${JSON.stringify(GUIDE_LESSON)},
      answers: ['yes', 'yes', 'yes', 'yes'],
      title: 'Smoke test', situation: 'Mo PR', rule: 'Chay smoke test', recommendation: 'accept',
    },
    {
      id: 'p2', kind: 'proposal', evidenceIds: [ref('i1')],
      reason: 'Them quy tac vao howto.', op: 'add', target: 'howto:ops.md', before: '',
      text: ${JSON.stringify(HOWTO_LESSON)},
      answers: ['yes', 'yes', 'yes', 'yes'],
      title: 'Ops smoke test', situation: 'Mo PR', rule: 'Chay smoke test', recommendation: 'accept',
    },
    {
      id: 'p3', kind: 'proposal', evidenceIds: [ref('i2')],
      reason: 'Them quy tac vao me.md.', op: 'add', target: 'me', before: '',
      text: 'Keep replies short.',
      answers: ['yes', 'yes', 'yes', 'yes'],
      title: 'Tra loi ngan', situation: 'Moi repo', rule: 'Tra loi ngan gon', recommendation: 'accept',
    },
  ],
  requests: [],
};
process.stdout.write(JSON.stringify({ result: JSON.stringify(resp), total_cost_usd: 0.25 }));
`);
  } else {
    writeFileSync(claude, [
      '#!/bin/sh',
      'cat >/dev/null',
      'case "$*" in',
      '  *"--model opus"*) printf \'%s\' \'{"result":"1 | ADD | guide | Run the smoke test first.\\ni1 | ADD | howto:ops.md | Do the smoke test before opening a PR.\\ni2 | ME | Keep replies short.","total_cost_usd":0.25}\' ;;',
      '  *) printf \'%s\' \'{"result":"1 | always run the smoke test | Run the smoke test first.","total_cost_usd":0.25}\' ;;',
      'esac',
    ].join('\n'));
  }
  chmodSync(claude, 0o755);
  return { base, home, bank, repo, stubs };
}

/** @param {string} bank @param {number} runs */
function seedCursor(bank, runs) {
  put(bank, '.cache/group-learn/g.json', JSON.stringify({ lastRunAt: SINCE, cost: 0, runs, pending: [] }) + '\n');
}

/** @param {Side} side @returns {Record<string, string>} */
function makeEnv(side) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('BANK_') || k.startsWith('ORCA_') || k.startsWith('CLAUDE') || k === 'XDG_DATA_HOME' || k === 'NODE_TEST_CONTEXT') continue;
    if (typeof v === 'string') env[k] = v;
  }
  env.HOME = side.home;
  env.MEMORY_BANK = side.bank;
  env.PATH = `${side.stubs}:${env.PATH || ''}`;
  env.BANK_GROUP_LEARN_SCAN_MODEL = 'sonnet';
  env.BANK_GROUP_LEARN_SORT_MODEL = 'opus';
  return env;
}

/** @param {string} root @param {Side} side @returns {RunResult} */
function runLearn(root, side) {
  const script = join(root, 'bin', 'bank.mjs');
  const r = spawnSync(process.execPath, [script, 'group', 'learn', '--group', GROUP, '--now', NOW, '--since', SINCE], {
    cwd: side.repo,
    env: makeEnv(side),
    encoding: 'utf8',
  });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr || r.error?.message || '' };
}

/** @param {Side} side @returns {string} */
function howtoSnapshot(side) {
  const dir = join(side.bank, 'groups', GROUP, 'howto');
  if (!existsSync(dir)) return '';
  return readdirSync(dir).filter(n => n.endsWith('.md')).sort().map(n => `--- ${n}\n${readFileSync(join(dir, n), 'utf8')}`).join('');
}

/** @param {Side} side @returns {Record<string, string>} */
function collectFiles(side) {
  const groupDir = join(side.bank, 'groups', GROUP);
  const read = f => (existsSync(f) ? readFileSync(f, 'utf8') : '(missing)');
  return {
    'guide.md': read(join(groupDir, 'guide.md')),
    howto: howtoSnapshot(side),
    'cases.jsonl': read(join(groupDir, 'cases.jsonl')),
    'inbox.jsonl': read(join(groupDir, 'inbox.jsonl')),
    'me.md': read(join(side.bank, 'me.md')),
    'cursor': read(join(side.bank, '.cache', 'group-learn', `${GROUP}.json`)),
  };
}

/** @param {string} text @returns {Record<string, unknown>[]} */
function parseJsonl(text) {
  try {
    return text.split('\n').filter(Boolean).map(line => JSON.parse(line));
  } catch {
    return [];
  }
}

/** @param {string} label @param {RunResult} run @returns {string} */
function describeRun(label, run) {
  return `${label} exit code: ${run.code}\n--- ${label} stdout tail ---\n${run.out.slice(-TAIL_CHARS)}\n--- ${label} stderr tail ---\n${run.err.slice(-TAIL_CHARS)}`;
}

/** @param {string} out @param {Scenario} scenario @returns {Check[]} */
function stdoutChecks(out, scenario) {
  const expected = ['# Group g', 'Learning report g', 'Cost: $', `owner words: "${OWNER_WORDS}"`];
  if (!scenario.applies) expected.push('(proposed, not applied)');
  return expected.map(text => ({ name: `stdout has ${text}`, ok: out.includes(text), detail: out }));
}

/** @param {Record<string, string>} files @param {Scenario} scenario @param {boolean} [requireSeen] @returns {Check[]} */
function fileChecks(files, scenario, requireSeen = true) {
  const guide = files['guide.md'];
  const howto = files.howto;
  const cases = parseJsonl(files['cases.jsonl']);
  const cursor = parseJsonl(files.cursor)[0];
  const hasCase = (/** @type {string} */ lesson, /** @type {string} */ status) => cases.some(c => c.lesson === lesson && c.status === status);
  const checks = [
    { name: 'me.md unchanged', ok: files['me.md'] === ME, detail: files['me.md'] },
    { name: 'inbox.jsonl emptied', ok: files['inbox.jsonl'] === '', detail: files['inbox.jsonl'] },
    { name: `cursor runs ${scenario.runs + 1}`, ok: cursor?.runs === scenario.runs + 1, detail: files.cursor },
    { name: 'cursor lastRunAt', ok: cursor?.lastRunAt === NOW, detail: files.cursor },
    ...(requireSeen ? [{ name: 'cursor seen hashes', ok: Array.isArray(cursor?.seen) && cursor.seen.every(h => typeof h === 'string' && /^[0-9a-f]{16}$/.test(h)), detail: files.cursor }] : []),
  ];
  if (!scenario.applies) {
    return [
      ...checks,
      { name: 'guide.md unchanged', ok: guide === GUIDE, detail: guide },
      { name: 'howto unchanged', ok: howto === `--- ops.md\n${HOWTO}`, detail: howto },
    ];
  }
  return [
    ...checks,
    { name: 'guide.md has lesson', ok: guide.includes(`- ${GUIDE_LESSON}`), detail: guide },
    { name: 'howto has lesson', ok: howto.includes(`- ${HOWTO_LESSON}`), detail: howto },
    { name: 'guide case active', ok: hasCase(GUIDE_LESSON, 'active'), detail: files['cases.jsonl'] },
    { name: 'howto case active', ok: hasCase(HOWTO_LESSON, 'active'), detail: files['cases.jsonl'] },
    { name: 'dropped case kept', ok: hasCase(DROPPED_LESSON, 'dropped'), detail: files['cases.jsonl'] },
  ];
}

/** @param {string} newRaw @param {string} seededRaw @returns {{ ok: boolean, reason: string }} */
export function checkCasesPreservation(newRaw, seededRaw) {
  const parseStrict = (/** @type {string} */ raw) => {
    const lines = String(raw ?? '').split('\n').filter(Boolean);
    const rows = [];
    for (const line of lines) {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('non-object JSONL entry');
      }
      rows.push(parsed);
    }
    return rows;
  };
  let newRows;
  let seededRows;
  try {
    newRows = parseStrict(newRaw);
    seededRows = parseStrict(seededRaw);
  } catch (e) {
    return { ok: false, reason: `invalid cases.jsonl: ${/** @type {Error} */ (e).message}` };
  }
  if (newRows.length < seededRows.length) {
    return { ok: false, reason: 'historical cases.jsonl row lost' };
  }
  for (let i = 0; i < seededRows.length; i++) {
    if (JSON.stringify(newRows[i]) !== JSON.stringify(seededRows[i])) {
      return { ok: false, reason: `historical cases.jsonl row ${i + 1} changed or lost` };
    }
  }
  const extra = newRows.slice(seededRows.length);
  if (extra.some(r => r.status === 'active')) {
    return { ok: false, reason: 'new raw active row leaked into cases.jsonl' };
  }
  if (extra.length > 0) {
    return { ok: false, reason: 'unexpected new row leaked into cases.jsonl' };
  }
  return { ok: true, reason: '' };
}

/** @param {string} newRaw @param {string} pocRaw @returns {boolean} */
function sameCursor(newRaw, pocRaw) {
  const newCur = parseJsonl(newRaw)[0];
  const pocCur = parseJsonl(pocRaw)[0];
  if (!newCur || !pocCur) return false;
  const { seen, ...newRest } = newCur;
  const { seen: pocSeen, ...pocRest } = pocCur;
  const isSeenHashes = (/** @type {unknown} */ v) => Array.isArray(v) && v.every(h => typeof h === 'string' && /^[0-9a-f]{16}$/.test(h));
  if (!isSeenHashes(seen)) return false;
  if (pocSeen !== undefined && !isSeenHashes(pocSeen)) return false;
  return JSON.stringify(newRest) === JSON.stringify(pocRest);
}

/**
 * @param {string} pocRoot
 * @param {Side} newSide
 * @param {Side} pocSide
 * @param {Scenario} scenario
 * @param {Tally} tally
 * @returns {boolean}
 */
function compareScenario(pocRoot, newSide, pocSide, scenario, tally) {
  const newRun = runLearn(NEW_ROOT, newSide);
  const pocRun = runLearn(pocRoot, pocSide);
  const fail = (/** @type {string} */ check, /** @type {string} */ detail) => {
    tally.total++;
    console.log(`FAIL ${scenario.name} ${check}`);
    console.log(detail);
    console.log(`RESULT: FAIL (${tally.passed}/${tally.total})`);
    return false;
  };
  if (newRun.code !== 0 || pocRun.code !== 0) {
    return fail('exit code', `${describeRun('new', newRun)}\n${describeRun('poc', pocRun)}`);
  }
  tally.total++; tally.passed++;
  const replyLines = newRun.out.split('\n').filter(line => line.includes('agent reply:'));
  const expectedReplies = [
    '    agent reply: "assistant reply before the owner message"',
    '    agent reply: none',
    '  - agent reply: none',
  ];
  if (JSON.stringify(replyLines) !== JSON.stringify(expectedReplies)) return fail('agent replies', replyLines.join('\n'));
  const hasReceipt = newRun.out.split('\n').some(line => line.startsWith('Receipt: '));
  if (!hasReceipt) return fail('receipt line missing', newRun.out);
  tally.total++; tally.passed++;
  const newProposeOnly = { ...scenario, applies: false };
  const newOutLines = newRun.out.split('\n').filter(line => !line.includes('agent reply:') && !line.startsWith('Receipt: '));
  const pocOutLines = pocRun.out.split('\n');
  if (scenario.applies) {
    const newFiles = collectFiles(newSide);
    for (const check of [...stdoutChecks(newRun.out, newProposeOnly), ...fileChecks(newFiles, newProposeOnly)]) {
      if (!check.ok) return fail(check.name, check.detail);
      tally.total++; tally.passed++;
    }
    const pocFiles = collectFiles(pocSide);
    for (const check of [...stdoutChecks(pocRun.out, scenario), ...fileChecks(pocFiles, scenario, false)]) {
      if (!check.ok) return fail(`poc ${check.name}`, check.detail);
      tally.total++; tally.passed++;
    }
    const newCases = parseJsonl(newFiles['cases.jsonl']);
    const hasDropped = newCases.some(c => c.lesson === DROPPED_LESSON && c.status === 'dropped');
    const leakedInboxQuote = newCases.some(c => typeof c.text === 'string' && c.text.includes('Check the queue before a deploy.'));
    if (!hasDropped) return fail('dropped case kept', newFiles['cases.jsonl']);
    if (leakedInboxQuote) return fail('raw inbox quote leaked into cases.jsonl', newFiles['cases.jsonl']);
    tally.total++; tally.passed++;
    return true;
  }
  const comparableOut = newOutLines.join('\n');
  if (comparableOut !== pocOutLines.join('\n')) {
    return fail('stdout', `--- new stdout ---\n${newRun.out}--- poc stdout ---\n${pocRun.out}--- new stderr ---\n${newRun.err}--- poc stderr ---\n${pocRun.err}`);
  }
  tally.total++; tally.passed++;
  const newFiles = collectFiles(newSide);
  const pocFiles = collectFiles(pocSide);
  for (const key of Object.keys(newFiles)) {
    if (key === 'cases.jsonl') {
      const check = checkCasesPreservation(newFiles[key], SEEDED_CASES);
      if (!check.ok) {
        return fail(`${key} (${check.reason})`, `--- new ${key} ---\n${newFiles[key]}\n--- seeded ${key} ---\n${SEEDED_CASES}\n--- poc ${key} ---\n${pocFiles[key]}`);
      }
      tally.total++; tally.passed++;
      continue;
    }
    const ok = key === 'cursor'
      ? sameCursor(newFiles[key], pocFiles[key])
      : newFiles[key] === pocFiles[key];
    if (!ok) {
      return fail(key, `--- new ${key} ---\n${newFiles[key]}\n--- poc ${key} ---\n${pocFiles[key]}`);
    }
    tally.total++; tally.passed++;
  }
  for (const check of [...stdoutChecks(newRun.out, newProposeOnly), ...fileChecks(newFiles, newProposeOnly)]) {
    if (!check.ok) return fail(check.name, check.detail);
    tally.total++; tally.passed++;
  }
  return true;
}

function main() {
  const { poc } = parseArgs(process.argv.slice(2));
  if (!existsSync(join(NEW_ROOT, 'bin', 'bank.mjs'))) {
    console.error(`compare-poc-learn: new repo root lacks bin/bank.mjs: ${NEW_ROOT}`);
    return 2;
  }
  let pocRoot = '';
  try { pocRoot = realpathSync(poc); } catch { pocRoot = ''; }
  if (!pocRoot || !existsSync(join(pocRoot, 'bin', 'bank.mjs'))) {
    console.error(`compare-poc-learn: PoC bank.mjs not found under ${poc}`);
    return 2;
  }
  if (pocRoot === NEW_ROOT) {
    console.error(`compare-poc-learn: --poc resolves to the new repo root (${pocRoot}); pass an independent PoC checkout`);
    return 2;
  }
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'selene-compare-learn-')));
  const tally = { passed: 0, total: 0 };
  try {
    for (const s of SCENARIOS) {
      const newSide = buildSide(work, `${s.name}-new`, s.applies, 'new');
      const pocSide = buildSide(work, `${s.name}-poc`, s.applies, 'poc');
      seedCursor(newSide.bank, s.runs);
      seedCursor(pocSide.bank, s.runs);
      if (!compareScenario(pocRoot, newSide, pocSide, s, tally)) return 1;
    }
    console.log(`PASS ${tally.passed}/${tally.total}`);
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exit(main());
}
