import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chmodSync, mkdirSync } from 'node:fs';
import { tmp, put, g, mkbank, mkrepo, note } from '../../testkit.ts';
import { runBank } from '../../testkit/cli.ts';
import { ROOT } from '../../infra/roots.ts';
import { check, checkData, formatCheck, protocolProblems } from './check.ts';

const envOf = (home: string | undefined, bank: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ ...process.env, HOME: home, MEMORY_BANK: bank, ...extra });

function checkRun(bank: string, { cwd = process.cwd(), home = process.env.HOME, env = {} }: { cwd?: string; home?: string; env?: Record<string, string> } = {}) {
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  const prevOut = process.stdout.write;
  const prevErr = process.stderr.write;
  const out: string[] = [];
  const err: string[] = [];
  const capture = (buf: string[]): typeof process.stdout.write => ((chunk: string | Uint8Array, enc?: BufferEncoding | ((e?: Error | null) => void), cb?: (e?: Error | null) => void) => {
    buf.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(typeof enc === 'string' ? enc : 'utf8'));
    const done = typeof enc === 'function' ? enc : cb;
    if (typeof done === 'function') done(null);
    return true;
  }) as typeof process.stdout.write;
  try {
    const nextEnv = envOf(home, bank, env);
    for (const key of Object.keys(process.env)) delete process.env[key];
    for (const [key, val] of Object.entries(nextEnv)) if (val !== undefined) process.env[key] = val;
    process.chdir(cwd);
    process.stdout.write = capture(out);
    process.stderr.write = capture(err);
    const status = check();
    return { status, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = prevOut;
    process.stderr.write = prevErr;
    try { process.chdir(prevCwd); } catch {}
    for (const key of Object.keys(process.env)) delete process.env[key];
    for (const [key, val] of Object.entries(prevEnv)) if (val !== undefined) process.env[key] = val;
  }
}

/** @param {{ source?: string, created?: string, summary?: string, extra?: string, body?: string }} [o] */
function noteText({ source = 'src/a.ts', created = '2026-01-01', summary = 'ok', extra = '', body = 'body\n' } = {}) {
  const lines = ['---'];
  if (source) lines.push(`source: ${source}`);
  if (created) lines.push(`created: ${created}`);
  if (summary) lines.push(`summary: ${summary}`);
  if (extra) lines.push(extra);
  lines.push('---', body.replace(/\n$/, ''));
  return lines.join('\n') + '\n';
}

test('check: clean bank prints ok and SIZE table, exit 0', async () => {
  const bank = tmp('chk-clean-');
  put(bank, 'knowledge/p/x.md', note('ok'));
  put(bank, 'knowledge/p/overview.md', note('ok'));
  const r = await runBank(['check'], { env: envOf(tmp('chk-home-'), bank) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /^bank check: ok\n/);
  assert.match(r.stdout, /SIZE \(chars\)\n {2}group {2}session \/ limit\n$/);
});

test('check: missing bank prints NO_BANK and exits 1', async () => {
  const bank = join(tmp('chk-nobank-'), 'missing-bank');
  const r = await runBank(['check'], { env: envOf(tmp('chk-home-'), bank) });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /bank: no bank at .*missing-bank/);
});

test('check: note without frontmatter or with a missing required field errors; complete note passes', () => {
  const bank = tmp('chk-notes-');
  put(bank, 'knowledge/p/bad.md', 'no frontmatter here\n');
  let r = checkRun(bank);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /knowledge\/p\/bad\.md: missing frontmatter/);
  put(bank, 'knowledge/p/bad.md', note('ok'));
  r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
  const cases = ([
    ['source', noteText({ source: '', body: '- fact with no source\n' }), "missing frontmatter field 'source'"],
    ['created', noteText({ created: '' }), "missing frontmatter field 'created'"],
    ['summary', noteText({ summary: '' }), "missing frontmatter field 'summary'"],
  ] as Array<[string, ReturnType<typeof noteText>, string]>);
  for (const [name, text, msg] of cases) {
    put(bank, 'knowledge/p/bad.md', text);
    r = checkRun(bank);
    assert.equal(r.status, 1, name);
    assert.ok(r.stdout.includes(`knowledge/p/bad.md: ${msg}`), `${name}: ${r.stdout}`);
  }
  put(bank, 'knowledge/p/bad.md', noteText({ source: '', body: '- fact (source: src/a.ts)\n' }));
  r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
});

test('check: nested knowledge notes get the same note checks; a valid nested note passes', () => {
  const bank = tmp('chk-nested-');
  put(bank, 'knowledge/p/overview.md', noteText());
  put(bank, 'knowledge/p/sub/bad.md', 'no frontmatter here\n');
  let r = checkRun(bank);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /^knowledge\/p\/sub\/bad\.md: missing frontmatter$/m);
  put(bank, 'knowledge/p/sub/bad.md', noteText({ created: '' }));
  r = checkRun(bank);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /^knowledge\/p\/sub\/bad\.md: missing frontmatter field 'created'$/m);
  put(bank, 'knowledge/p/sub/bad.md', noteText({ summary: 'x'.repeat(81), body: `- see src/a.ts:42 ${'x'.repeat(120)}\n` }));
  r = checkRun(bank, { env: { BANK_NOTE_WARN_CHARS: '100' } });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /warn: knowledge\/p\/sub\/bad\.md: summary 81 chars/);
  assert.match(r.stdout, /warn: knowledge\/p\/sub\/bad\.md: \d+ chars, warn at 100/);
  assert.match(r.stdout, /warn: knowledge\/p\/sub\/bad\.md:6: src\/a\.ts:42 \(line ref/);
  put(bank, 'knowledge/p/sub/bad.md', noteText());
  put(bank, 'knowledge/p/sub/overview.md', noteText({ body: 'x'.repeat(120) + '\n' }));
  r = checkRun(bank, { env: { BANK_NOTE_WARN_CHARS: '100' } });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^bank check: ok$/m);
});

test('check: unreadable markdown errors once with its path; the same file readable passes', () => {
  const bank = tmp('chk-unreadable-');
  put(bank, 'me.md', 'plain text\n');
  put(bank, 'knowledge/p/overview.md', noteText());
  put(bank, 'knowledge/p/x.md', noteText());
  const files = ['me.md', 'knowledge/p/x.md'].map(rel => join(bank, rel));
  let r;
  try {
    for (const f of files) chmodSync(f, 0o000);
    r = checkRun(bank);
  } finally {
    for (const f of files) chmodSync(f, 0o644);
  }
  assert.equal(r.status, 1, r.stdout);
  assert.deepEqual(r.stdout.split('\n').filter(l => l.endsWith(': unreadable')).sort(), ['knowledge/p/x.md: unreadable', 'me.md: unreadable']);
  r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^bank check: ok$/m);
});

test('check: secret in me.md, group guide and howto errors without printing the value; clean variants pass', () => {
  const secret = 'AKIA' + 'ABCDEFGHIJKLMNOP';
  const cases: Array<[string, (b: string) => void, string]> = [
    ['me', b => { put(b, 'me.md', `token ${secret}\n`); }, 'me.md:1'],
    ['guide', b => {
      put(b, 'groups/g/group.json', '{"repos":[],"bots":[]}');
      put(b, 'groups/g/guide.md', `Notes ${secret}\n`);
    }, 'groups/g/guide.md:1'],
    ['howto', b => {
      put(b, 'groups/g/group.json', '{"repos":[],"bots":[]}');
      put(b, 'groups/g/guide.md', 'Read `howto/ops.md`\n');
      put(b, 'groups/g/howto/ops.md', `token ${secret}\n`);
    }, 'groups/g/howto/ops.md:1'],
  ];
  for (const [name, setup, loc] of cases) {
    const bank = tmp(`chk-secret-${name}-`);
    setup(bank);
    const r = checkRun(bank);
    assert.equal(r.status, 1, name);
    assert.ok(r.stdout.includes(`${loc}: possible secret (aws key); remove or rotate`), `${name}: ${r.stdout}`);
    assert.ok(!r.stdout.includes(secret), name);
    assert.ok(!r.stderr.includes(secret), name);
  }
  const bank = tmp('chk-secret-ok-');
  put(bank, 'me.md', 'plain text\n');
  put(bank, 'groups/g/group.json', '{"repos":[],"bots":[]}');
  put(bank, 'groups/g/guide.md', 'Read `howto/ops.md`\n');
  put(bank, 'groups/g/howto/ops.md', 'plain text\n');
  const r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, /possible secret/);
});

test('check: secret in hidden markdown paths errors with location and no value; clean hidden markdown passes', () => {
  const secret = 'AKIA' + 'ABCDEFGHIJKLMNOP';
  for (const rel of ['.private/secret.md', 'docs/.hidden/secret.md']) {
    const bank = tmp('chk-hidden-secret-');
    put(bank, rel, `token ${secret}\n`);
    const r = checkRun(bank);
    assert.equal(r.status, 1, rel);
    assert.ok(r.stdout.includes(`${rel}:1: possible secret (aws key); remove or rotate`), `${rel}: ${r.stdout}`);
    assert.ok(!r.stdout.includes(secret), rel);
    assert.ok(!r.stderr.includes(secret), rel);
  }
  const clean = tmp('chk-hidden-ok-');
  put(clean, '.private/clean.md', 'plain text\n');
  put(clean, 'docs/.hidden/clean.md', 'plain text\n');
  const r = checkRun(clean);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, /possible secret/);
});

test('check: per-fact source passes; overview and unsourced notes fail', () => {
  const bank = tmp('chk-source-');
  put(bank, 'knowledge/p/overview.md', noteText({ source: '', body: '- Overview line (source: src/a.ts)\n' }));
  let r = checkRun(bank);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /knowledge\/p\/overview\.md: missing frontmatter field 'source'/);
  put(bank, 'knowledge/p/overview.md', noteText({ source: 'src/a.ts', body: '- Overview line\n' }));
  r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
  put(bank, 'knowledge/p/live.md', noteText({ source: '', body: '# Now\n\n- Live fact\n- Old fact (invalid_at: 2026-11-22)\n' }));
  r = checkRun(bank);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /knowledge\/p\/live\.md: missing frontmatter field 'source'/);
  put(bank, 'knowledge/p/live.md', noteText({ source: '', body: '- Live fact (source: src/a.ts)\n' }));
  r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
  put(bank, 'knowledge/p/dead.md', noteText({ source: '', body: '- Old fact (source: src/a.ts; invalid_at: 2026-11-22)\n' }));
  r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
});

test('check: group.json missing or invalid errors; valid passes', () => {
  const bank = tmp('chk-group-');
  put(bank, 'groups/g/guide.md', '# Guide\n');
  let r = checkRun(bank);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /groups\/g\/group\.json: missing/);
  for (const bad of ['not json', '{"repos":"x","bots":[]}', '{"repos":[1],"bots":[]}', '{"repos":[],"bots":["/b",null]}', '[]']) {
    put(bank, 'groups/g/group.json', bad);
    r = checkRun(bank);
    assert.equal(r.status, 1, bad);
    assert.match(r.stdout, /groups\/g\/group\.json: invalid group\.json/, bad);
  }
  put(bank, 'groups/g/group.json', '{"repos":[],"bots":[]}');
  r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
});

test('check: group guide.md missing errors; present passes', () => {
  const bank = tmp('chk-guide-');
  put(bank, 'groups/g/group.json', '{"repos":[],"bots":[]}');
  let r = checkRun(bank);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /groups\/g\/guide\.md: missing/);
  put(bank, 'groups/g/guide.md', '# Guide\n');
  r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
});

test('check: guide naming a missing howto page errors; creating it passes; non-howto md names are ignored', () => {
  const bank = tmp('chk-howto-missing-');
  put(bank, 'groups/g/group.json', '{"repos":[],"bots":[]}');
  put(bank, 'groups/g/guide.md', '# Guide\nRead `CLAUDE.md` first.\nSee `dbt/AGENTS.md` and `plan.md`.\n');
  let r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
  put(bank, 'groups/g/guide.md', '# Guide\nRead `runbook.md` first.\n');
  r = checkRun(bank);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /groups\/g\/guide\.md: names missing howto page runbook\.md/);
  put(bank, 'groups/g/howto/runbook.md', '# Runbook\n');
  r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
  put(bank, 'groups/g/guide.md', '# Guide\nSee `howto/missing.md`.\n');
  r = checkRun(bank);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /groups\/g\/guide\.md: names missing howto page missing\.md/);
});

test('check: howto page not named in guide errors; naming it passes', () => {
  const bank = tmp('chk-howto-unnamed-');
  put(bank, 'groups/g/group.json', '{"repos":[],"bots":[]}');
  put(bank, 'groups/g/guide.md', '# Guide\n');
  put(bank, 'groups/g/howto/ops.md', '# Ops\n');
  let r = checkRun(bank);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /groups\/g\/howto\/ops\.md: not named in groups\/g\/guide\.md/);
  put(bank, 'groups/g/guide.md', '# Guide\nUse `ops.md` when on call.\n');
  r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
});

test('check: malformed inbox.jsonl and cases.jsonl lines error; valid files pass', () => {
  const bank = tmp('chk-jsonl-');
  put(bank, 'groups/g/group.json', '{"repos":[],"bots":[]}');
  put(bank, 'groups/g/guide.md', '# Guide\n');
  put(bank, 'groups/g/inbox.jsonl', '{"text":"ok"}\nnot json\n{"at":"x"}\n\n');
  let r = checkRun(bank);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /groups\/g\/inbox\.jsonl:2: malformed line \(invalid JSON\)/);
  assert.match(r.stdout, /groups\/g\/inbox\.jsonl:3: malformed line \(needs string text\)/);
  put(bank, 'groups/g/inbox.jsonl', '{"text":"ok"}\n');
  r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
  put(bank, 'groups/g/cases.jsonl', '{"text":"a"}\nnot json\n{"rule":"a","date":"2026-01-01T00:00:00.000Z","ownerWords":"secret"}\n');
  r = checkRun(bank);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /groups\/g\/cases\.jsonl:1: malformed line \(needs string rule and date\)/);
  assert.match(r.stdout, /groups\/g\/cases\.jsonl:2: malformed line \(invalid JSON\)/);
  assert.match(r.stdout, /groups\/g\/cases\.jsonl:3: malformed line \(needs string rule and date\)/);
  put(bank, 'groups/g/cases.jsonl', '{"rule":"a","date":"2026-01-01T00:00:00.000Z"}\n');
  r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
});

test('protocolProblems: missing/empty protocol, missing ref and unnamed file error; complete protocol passes', () => {
  const root = tmp('chk-proto-');
  assert.deepEqual(protocolProblems(root), ['prompts/group-protocol.md: missing or empty']);
  put(root, 'prompts/group-protocol.md', '   \n');
  assert.deepEqual(protocolProblems(root), ['prompts/group-protocol.md: missing or empty']);
  put(root, 'prompts/group-protocol.md', 'Read ${BANK_REF}/knowledge.md\n');
  assert.deepEqual(protocolProblems(root), ['prompts/group-protocol.md: ref ${BANK_REF}/knowledge.md missing']);
  put(root, 'prompts/protocol/knowledge.md', '# K\n');
  assert.deepEqual(protocolProblems(root), []);
  put(root, 'prompts/protocol/extra.md', '# E\n');
  assert.deepEqual(protocolProblems(root), ['prompts/protocol/extra.md: not named in prompts/group-protocol.md']);
  put(root, 'CLAUDE.md', '- Before changing or adding a guard: Read `prompts/protocol/extra.md`.\n');
  assert.deepEqual(protocolProblems(root), []);
  put(root, 'prompts/protocol/other.md', '# O\n');
  assert.deepEqual(protocolProblems(root), ['prompts/protocol/other.md: not named in prompts/group-protocol.md']);
  put(root, 'CLAUDE.md', '- Read `prompts/protocol/extra.md`, `prompts/protocol/other.md` and `prompts/protocol/missing.md`.\n');
  assert.deepEqual(protocolProblems(root), ['CLAUDE.md: ref prompts/protocol/missing.md missing']);
});

test('check: registry checks pass on the repo and report an unknown role, CLI and model cell', () => {
  const clean = tmp('chk-registry-ok-');
  put(clean, 'prompts/group-protocol.md', 'Read ${BANK_REF}/knowledge.md and ${BANK_REF}/dispatch.md\n');
  put(clean, 'prompts/protocol/knowledge.md', '# Knowledge\n');
  put(clean, 'prompts/protocol/dispatch.md', [
    '## Roles',
    '| role | file |',
    '| --- | --- |',
    '| implementer | prompts/agents/implementer.md |',
    '## Presets',
    '| preset | implementer | lead |',
    '| --- | --- | --- |',
    '| cheap (default) | claude | claude |',
    '',
  ].join('\n'));
  put(clean, 'prompts/agents/implementer.md', '# implementer\n');
  put(clean, 'prompts/pstack/models.md', [
    '## Models',
    '| pstack role | claude | opencode | agy |',
    '| --- | --- | --- | --- |',
    '| feature | sonnet | m-o | m-a |',
    '| lead | role-lead | - | - |',
    '| implementer | role-implementer | - | - |',
    '| session hook | on | on | on |',
    '## Effort levels',
    '| cli | carry | levels |',
    '| --- | --- | --- |',
    '| claude | `@level` | low, high |',
    '| opencode | `#variant` | low, high |',
    '| agy | `-<level>` id suffix | low, high |',
    '',
  ].join('\n'));
  put(clean, 'prompts/pstack/version', '1.0.0\n');
  assert.deepEqual(checkData({ root: clean }).bad, []);
  assert.deepEqual(checkData({ root: ROOT }).bad, []);

  const bad = tmp('chk-registry-bad-');
  put(bad, 'prompts/group-protocol.md', 'Read ${BANK_REF}/knowledge.md and ${BANK_REF}/dispatch.md\n');
  put(bad, 'prompts/protocol/knowledge.md', '# Knowledge\n');
  put(bad, 'prompts/protocol/dispatch.md', [
    '## Roles',
    '| role | file |',
    '| --- | --- |',
    '| implementer | prompts/agents/implementer.md |',
    '## Presets',
    '| preset | implementer | ghost |',
    '| --- | --- | --- |',
    '| bad | unknowncli | agy |',
    '',
  ].join('\n'));
  put(bad, 'prompts/agents/implementer.md', '# implementer\n');
  put(bad, 'prompts/pstack/models.md', [
    '## Models',
    '| pstack role | claude | opencode | agy |',
    '| --- | --- | --- | --- |',
    '| feature | sonnet |  | - |',
    '## Effort levels',
    '| cli | carry | levels |',
    '| --- | --- | --- |',
    '| claude | `@level` | low, high |',
    '| opencode | `#variant` | low, high |',
    '| agy | `-<level>` id suffix | low, high |',
    '',
  ].join('\n'));
  put(bad, 'prompts/pstack/version', '1.0.0\n');
  const probs = checkData({ root: bad }).bad;
  assert.ok(probs.includes('prompts/protocol/dispatch.md: preset "bad" names unknown role "ghost"'), probs.join('\n'));
  assert.ok(probs.includes('prompts/protocol/dispatch.md: preset "bad" role "implementer" names unknown CLI "unknowncli"'), probs.join('\n'));
  assert.ok(probs.includes('prompts/pstack/models.md: Models row "feature" has empty opencode cell (use "-" to omit)'), probs.join('\n'));
});

test('formatCheck groups warnings under headers and puts unmatched under Other; no groups keeps header only', () => {
  const out = formatCheck({
    bad: ['b1'],
    warn: [
      'warn: knowledge/p/x.md: summary 81 chars, over 80 (one line)',
      'warn: knowledge/p/x.md: 120 chars, warn at 100 (split into sub-subjects if multi-topic)',
      'warn: knowledge/p/x.md:6: src/a.ts:42 (line ref; ref the file only)',
      'warn: groups/cds: session load 999 chars, warn at 200',
      'warn: something else',
    ],
    sizes: [{ group: 'cds', session: 999 }],
    limit: 200,
  });
  assert.match(out, /^bank check: 1 error, 5 warn\n/);
  assert.match(out, /\nERROR\nb1\n/);
  assert.deepEqual(
    [...out.matchAll(/^\[(\w[\w ]*)\] (\d+)$/gm)].map(m => [m[1], m[2]]),
    [['Summaries', '1'], ['Notes', '1'], ['Refs', '1'], ['Session size', '1'], ['Other', '1']],
  );
  assert.match(out, /\nSIZE \(chars\)\n {2}group {2}session \/ limit\n {2}cds {4}999 \/ 200$/);
  const empty = formatCheck({ bad: [], warn: [], sizes: [], limit: 60000 });
  assert.equal(empty, 'bank check: ok\n\nSIZE (chars)\n  group  session / limit');
});

test('check: summary over 80 chars warns; 80 chars passes', () => {
  const bank = tmp('chk-summary-');
  put(bank, 'knowledge/p/overview.md', noteText());
  put(bank, 'knowledge/p/x.md', note('x'.repeat(81)));
  let r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^bank check: 0 error, 1 warn/m);
  assert.match(r.stdout, /\[Summaries\] 1/);
  assert.match(r.stdout, /warn: knowledge\/p\/x\.md: summary 81 chars, over 80 \(one line\)/);
  put(bank, 'knowledge/p/x.md', note('x'.repeat(80)));
  r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /bank check: ok/);
});

test('check: note over note_warn_chars warns; short note and overview pass', () => {
  const bank = tmp('chk-longnote-');
  const env = { BANK_NOTE_WARN_CHARS: '100' };
  const long = noteText({ body: 'x'.repeat(120) + '\n' });
  put(bank, 'knowledge/p/long.md', long);
  let r = checkRun(bank, { env });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /\[Notes\] 1/);
  assert.ok(r.stdout.includes(`warn: knowledge/p/long.md: ${long.length} chars, warn at 100 (split into sub-subjects if multi-topic)`), r.stdout);
  put(bank, 'knowledge/p/long.md', noteText());
  put(bank, 'knowledge/p/overview.md', noteText({ summary: 'overview ok', body: 'x'.repeat(120) + '\n' }));
  r = checkRun(bank, { env });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /bank check: ok/);
});

test('check: a repo in the bank with notes but no overview.md warns and names the repo; adding one passes', () => {
  const bank = tmp('chk-overview-');
  put(bank, 'knowledge/p/x.md', note('ok'));
  let r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^bank check: 0 error, 1 warn/m);
  assert.match(r.stdout, /\[Overviews\] 1/);
  assert.match(r.stdout, /warn: knowledge\/p: no overview\.md/);
  put(bank, 'knowledge/p/overview.md', note('ok'));
  r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^bank check: ok/m);
});

test('check: a repo that only has work/ gets the missing-overview warning; adding overview.md passes', () => {
  const bank = tmp('chk-work-overview-');
  put(bank, 'work/p/backlog/item.md', '---\nkind: fix\nstatus: ready\n---\n# Item\n');
  let r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^bank check: 0 error, 1 warn/m);
  assert.match(r.stdout, /\[Overviews\] 1/);
  assert.match(r.stdout, /warn: knowledge\/p: no overview\.md/);
  put(bank, 'knowledge/p/overview.md', note('ok'));
  r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^bank check: ok/m);
});

test('check: knowledge/global never gets the missing-overview warning', () => {
  const bank = tmp('chk-global-overview-');
  put(bank, 'knowledge/global/facts.md', note('ok'));
  const r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.includes('no overview.md'), false, r.stdout);
  assert.match(r.stdout, /^bank check: ok/m);
});

test('check: stale line ref warns; file-only ref passes', () => {
  const bank = tmp('chk-lineref-');
  put(bank, 'knowledge/p/overview.md', noteText());
  put(bank, 'knowledge/p/x.md', noteText({ body: '- see src/a.ts:42 for the rule\n' }));
  let r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /\[Refs\] 1/);
  assert.match(r.stdout, /warn: knowledge\/p\/x\.md:6: src\/a\.ts:42 \(line ref; ref the file only\)/);
  put(bank, 'knowledge/p/x.md', noteText({ body: '- see src/a.ts for the rule\n' }));
  r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.stdout.includes('warn:'), false);
});

test('check: missing ~/ source path warns; existing path passes', () => {
  const base = tmp('chk-homepath-');
  const home = join(base, 'home');
  mkdirSync(home, { recursive: true });
  const bank = join(base, 'bank');
  put(bank, 'knowledge/p/overview.md', noteText());
  put(bank, 'knowledge/p/x.md', noteText({ source: '~/missing-ref.md' }));
  let r = checkRun(bank, { home });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /\[Refs\] 1/);
  assert.match(r.stdout, /warn: knowledge\/p\/x\.md:2: ~\/missing-ref\.md \(missing path\)/);
  put(home, 'exists-ref.md', 'x\n');
  put(bank, 'knowledge/p/x.md', noteText({ source: '~/exists-ref.md' }));
  r = checkRun(bank, { home });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.stdout.includes('warn:'), false);
});

test('check: relative source path warns only in a matching project scope with a git root; existing file passes', () => {
  const bank = tmp('chk-relpath-');
  const repo = mkrepo('relproj');
  put(bank, 'knowledge/relproj/overview.md', noteText({ source: 'harness' }));
  put(bank, 'knowledge/relproj/x.md', noteText({ source: 'src/missing.ts' }));
  let r = checkRun(bank, { cwd: tmp('chk-nogit-') });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.stdout.includes('warn:'), false);
  r = checkRun(bank, { cwd: repo });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /warn: knowledge\/relproj\/x\.md:2: src\/missing\.ts \(missing path\)/);
  put(repo, 'src/missing.ts', 'x\n');
  r = checkRun(bank, { cwd: repo });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.stdout.includes('warn:'), false);
});

test('check: unknown commit ref warns; known commit and fenced code pass', () => {
  const bank = mkbank();
  const sha = g(bank, 'rev-parse', 'HEAD').trim();
  const unknown = 'cafebabecafebabecafebabecafebabecafebabe';
  put(bank, 'knowledge/p/overview.md', noteText());
  put(bank, 'knowledge/p/x.md', noteText({ body: `- see commit ${unknown}\n` }));
  let r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /\[Refs\] 1/);
  assert.match(r.stdout, new RegExp(`warn: knowledge/p/x\\.md:6: ${unknown} \\(unknown commit\\)`));
  put(bank, 'knowledge/p/x.md', noteText({ body: `- see commit ${sha}\n` }));
  r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.stdout.includes('warn:'), false);
  put(bank, 'knowledge/p/x.md', noteText({ body: '```\n- see commit ' + unknown + '\n```\n' }));
  r = checkRun(bank);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.stdout.includes('warn:'), false);
});

test('check: session load over total_warn_chars warns; short guide under the limit passes', () => {
  const failing = tmp('chk-size-over-');
  put(failing, 'groups/g/group.json', '{"repos":[],"bots":[]}');
  const guide = '# Guide\n' + Array.from({ length: 30 }, (_, i) => `- lesson line ${i} ${'x'.repeat(20)}`).join('\n') + '\n';
  put(failing, 'groups/g/guide.md', guide);
  let r = checkRun(failing, { env: { BANK_CTX_TOTAL_WARN_CHARS: '200' } });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /\[Session size\] 1/);
  const m = r.stdout.match(/warn: groups\/g: session load (\d+) chars, warn at 200/);
  assert.ok(m, r.stdout);
  assert.ok(Number(m[1]) > 200);
  assert.match(r.stdout, new RegExp(`  g\\s+${m[1]} / 200`));
  const passing = tmp('chk-size-ok-');
  put(passing, 'groups/g/group.json', '{"repos":[],"bots":[]}');
  put(passing, 'groups/g/guide.md', '# Guide\n');
  r = checkRun(passing);
  assert.equal(r.status, 0, r.stdout);
  assert.doesNotMatch(r.stdout, /session load/);
  assert.match(r.stdout, / {2}g\s+\d+ \/ 60000/);
});

test('check: inbox entries count toward session load and can trip total_warn_chars', () => {
  const over = tmp('chk-inbox-over-');
  put(over, 'groups/g/group.json', '{"repos":[],"bots":[]}');
  put(over, 'groups/g/guide.md', '# Guide\n');
  const inbox = Array.from({ length: 5 }, (_, i) => JSON.stringify({ at: '2026-01-01T00:00:00.000Z', text: `inbox entry ${i} ${'x'.repeat(40)}` })).join('\n') + '\n';
  put(over, 'groups/g/inbox.jsonl', inbox);
  let r = checkRun(over, { env: { BANK_CTX_TOTAL_WARN_CHARS: '200' } });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /\[Session size\] 1/);
  const m = r.stdout.match(/warn: groups\/g: session load (\d+) chars, warn at 200/);
  assert.ok(m, r.stdout);
  assert.ok(Number(m[1]) > 200);
  assert.match(r.stdout, new RegExp(`  g\\s+${m[1]} / 200`));
  const under = tmp('chk-inbox-ok-');
  put(under, 'groups/g/group.json', '{"repos":[],"bots":[]}');
  put(under, 'groups/g/guide.md', '# Guide\n');
  put(under, 'groups/g/inbox.jsonl', '{"text":"short"}\n');
  r = checkRun(under);
  assert.equal(r.status, 0, r.stdout);
  assert.doesNotMatch(r.stdout, /session load/);
});
