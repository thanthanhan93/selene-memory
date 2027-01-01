import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SCRIPT, g, mkrepo, put, spawnBank, tmp } from '../../testkit.ts';
import { runBank } from '../../testkit/cli.ts';
import { spawnProc } from '../../testkit/proc.ts';
import { writeRoleEntry } from '../../entity/role-map.ts';
import { groupListText, mePath } from '../../entity/group-memory.ts';

const STUB_BIN = tmp('ctx-stub-');
const STUB_LOG = join(STUB_BIN, 'stub.log');
writeFileSync(join(STUB_BIN, 'gh'), `#!/bin/sh\nprintf 'gh %s\\n' "$*" >> "${STUB_LOG}"\nexit 1\n`, { mode: 0o755 });
writeFileSync(join(STUB_BIN, 'orca'), `#!/bin/sh\nprintf 'orca %s\\n' "$*" >> "${STUB_LOG}"\nexit 1\n`, { mode: 0o755 });
process.env.PATH = `${STUB_BIN}:${process.env.PATH}`;

const envOf = (home: string, bank: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({ ...process.env, HOME: home, MEMORY_BANK: bank, BANK_ORCA_TIMEOUT_MS: '30000', ...extra });
const markSpawning = (bank: string) => put(bank, '.cache/role-map-spawning', `${new Date().toISOString()}\n`);
const section = (heading: string, marker: string, n: number, width: number) => `${heading}\n` + Array.from({ length: n }, (_, i) => `- ${marker} line ${i} ${'x'.repeat(width)}`).join('\n') + '\n';

function fixture(prefix: string) {
  const base = tmp(prefix);
  const home = join(base, 'home');
  const bank = join(base, 'bank');
  mkdirSync(home, { recursive: true });
  const repo = mkrepo(prefix + 'repo');
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  return { base, home, bank, repo };
}

function fakeOrca(dir: string, workers: unknown) {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, 'orca'), log = join(dir, 'orca.log');
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\ncat <<'EOF'\n${JSON.stringify({ ok: true, result: { workers } })}\nEOF\n`);
  chmodSync(bin, 0o755);
  return dir;
}

test('context subagent --cli claude fits group blocks under 10000 and drops me.md Replies/Decisions; opencode and agy stay compact', async () => {
  const { home, bank, repo } = fixture('ctx-sub-');
  const meText = [
    section('## Replies', 'ME_REPLIES', 20, 70),
    section('## Decisions', 'ME_DECISIONS', 20, 70),
    section('## Before acting', 'ME_BEFORE', 12, 70),
    section('## Evidence', 'ME_EVIDENCE', 10, 70),
    section('## Delivery', 'ME_DELIVERY', 5, 70),
  ].join('\n');
  const guideText = section('## Guide', 'GUIDE_LINE', 75, 60);
  put(bank, 'me.md', meText);
  put(bank, 'groups/cds/guide.md', guideText);
  const env = envOf(home, bank);
  const r = spawnBank(['context', 'subagent', '--cli', 'claude'], { env, cwd: repo });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.length <= 10000, `stdout ${r.stdout.length}`);
  assert.equal(r.stderr, '');
  const text = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(text, /# How I work \(me\.md\)/);
  assert.match(text, /# Group cds guide/);
  assert.match(text, /GUIDE_LINE line 0 /);
  assert.match(text, /GUIDE_LINE line 74 /);
  assert.match(text, /## Before acting/);
  assert.match(text, /ME_BEFORE line 11 /);
  assert.match(text, /ME_DELIVERY line 4 /);
  assert.doesNotMatch(text, /## Replies|ME_REPLIES/);
  assert.doesNotMatch(text, /## Decisions|ME_DECISIONS/);
  for (const cli of ['opencode', 'agy']) {
    for (const extra of [[], ['--worker']]) {
      const s = await runBank(['context', 'subagent', '--cli', cli, ...extra], { env, cwd: repo });
      assert.equal(s.status, 0, s.stderr);
      assert.match(s.stdout, /# How I work \(me\.md\)/);
      assert.match(s.stdout, /# Group cds guide/);
      assert.match(s.stdout, /GUIDE_LINE line 74 /);
      assert.doesNotMatch(s.stdout, /## Replies|ME_REPLIES|## Decisions|ME_DECISIONS|# Group memory protocol/);
    }
  }
});

test('context subagent --cli claude names cut pages on stderr when the compact blocks still exceed 10000', async () => {
  const { home, bank, repo } = fixture('ctx-cut-');
  const lines = (marker: string, n: number, width: number) => Array.from({ length: n }, (_, i) => `- ${marker} line ${i} ${'x'.repeat(width)}`).join('\n') + '\n';
  put(bank, 'me.md', '## Replies\n- replies go here\n\n## Evidence\n' + lines('BIG_ME', 120, 70));
  put(bank, 'groups/cds/guide.md', '## Guide\n' + lines('BIG_GUIDE', 95, 70));
  const r = await runBank(['context', 'subagent', '--cli', 'claude'], { env: envOf(home, bank), cwd: repo });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.length <= 10000, `stdout ${r.stdout.length}`);
  const text = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(text, /\[truncated to fit hook output limit\]/);
  assert.match(r.stderr, /truncated/);
  assert.match(r.stderr, /\d+ chars from me\.md/);
  assert.match(r.stderr, /\d+ chars from guide\.md/);
});

test('Claude worker split: rules compact me, protocol part1 empty, part2 guide, glossary and inbox empty; main gets full me, inbox, protocol and guide', async () => {
  const { home, bank, repo } = fixture('ctx-split-');
  const meText = [
    section('## Replies', 'ME_REPLIES', 20, 70),
    section('## Decisions', 'ME_DECISIONS', 20, 70),
    section('## Before acting', 'ME_BEFORE', 12, 70),
    section('## Evidence', 'ME_EVIDENCE', 10, 70),
    section('## Delivery', 'ME_DELIVERY', 5, 70),
  ].join('\n');
  const guideText = section('## Guide', 'GUIDE_LINE', 75, 60);
  put(bank, 'me.md', meText);
  put(bank, 'groups/cds/guide.md', guideText);
  writeFileSync(join(bank, 'groups/cds/inbox.jsonl'), JSON.stringify({ at: '2026-12-23T00:00:00.000Z', text: 'INBOX_OWNER_WORD' }) + '\n');
  const env = envOf(home, bank);
  const workerEnv = envOf(home, bank, { ORCA_TERMINAL_HANDLE: 'term_w' });
  writeRoleEntry('term_w', 'implementer', { bank });
  const hook = (args: string[], e: NodeJS.ProcessEnv = env) => runBank(args, { env: e, cwd: repo });

  const rules = await hook(['context', 'rules'], workerEnv);
  assert.equal(rules.status, 0, rules.stderr);
  assert.ok(rules.stdout.length <= 10000, `rules stdout ${rules.stdout.length}`);
  assert.match(rules.stdout, /# How I work \(me\.md\)/);
  assert.doesNotMatch(rules.stdout, /## Replies|ME_REPLIES|## Decisions|ME_DECISIONS/);
  assert.match(rules.stdout, /ME_BEFORE line 0 /);
  assert.match(rules.stdout, /ME_DELIVERY line 4 /);
  assert.doesNotMatch(rules.stdout, /# Group cds guide|GUIDE_LINE|INBOX_OWNER_WORD/);
  const p1 = await hook(['context', 'protocol', '--part', '1'], workerEnv);
  assert.equal(p1.status, 0, p1.stderr);
  assert.equal(p1.stdout, '');
  const p2 = await hook(['context', 'protocol', '--part', '2'], workerEnv);
  assert.equal(p2.status, 0, p2.stderr);
  assert.ok(p2.stdout.length <= 10000, `part2 stdout ${p2.stdout.length}`);
  assert.match(p2.stdout, /# Group cds guide/);
  assert.match(p2.stdout, /GUIDE_LINE line 0 /);
  assert.match(p2.stdout, /GUIDE_LINE line 74 /);
  assert.doesNotMatch(p2.stdout, /# How I work|## Replies|INBOX_OWNER_WORD/);
  assert.equal((await hook(['context', 'glossary'], workerEnv)).stdout, '');
  assert.equal((await hook(['context', 'glossary', '--inbox'], workerEnv)).stdout, '');
  const skillsWorker = await hook(['context', 'skills'], workerEnv);
  assert.equal(skillsWorker.status, 0);
  assert.equal(skillsWorker.stdout, '');
  assert.match(skillsWorker.stderr, /^usage: bank context </);
  for (const args of [['context', 'glossary'], ['context', 'glossary', '--inbox'], ['context', 'protocol', '--part', '1'], ['context', 'protocol', '--part', '2'], ['context', 'rules']]) {
    const r = await hook(args, workerEnv);
    assert.equal(r.status, 0, args.join(' '));
    assert.ok(r.stdout.length <= 10000, `${args.join(' ')} worker stdout ${r.stdout.length}`);
  }

  const mainGloss = await hook(['context', 'glossary']);
  assert.equal(mainGloss.status, 0, mainGloss.stderr);
  assert.match(mainGloss.stdout, /# How I work \(me\.md\)/);
  assert.match(mainGloss.stdout, /## Replies/);
  assert.match(mainGloss.stdout, /ME_REPLIES line 0 /);
  assert.match(mainGloss.stdout, /## Decisions/);
  assert.match(mainGloss.stdout, /ME_DELIVERY line 4 /);
  assert.doesNotMatch(mainGloss.stdout, /INBOX_OWNER_WORD|# Group cds guide|GUIDE_LINE/);
  const mainInbox = await hook(['context', 'glossary', '--inbox']);
  assert.equal(mainInbox.status, 0, mainInbox.stderr);
  assert.match(mainInbox.stdout, /## Said today[\s\S]*INBOX_OWNER_WORD/);
  assert.doesNotMatch(mainInbox.stdout, /# How I work|ME_REPLIES|# Group cds guide|GUIDE_LINE/);
  assert.match((await hook(['context', 'protocol', '--part', '1'])).stdout, /# Group memory protocol/);
  const mainP2 = await hook(['context', 'protocol', '--part', '2']);
  assert.match(mainP2.stdout, /# Group cds guide/);
  assert.match(mainP2.stdout, /GUIDE_LINE line 74 /);
  assert.doesNotMatch(mainP2.stdout, /# How I work|INBOX_OWNER_WORD/);
  assert.equal((await hook(['context', 'rules'])).stdout, '');
  const skillsMain = await hook(['context', 'skills']);
  assert.equal(skillsMain.status, 0);
  assert.equal(skillsMain.stdout, '');
  assert.match(skillsMain.stderr, /^usage: bank context </);
  for (const [legacy, current] of [
    [['context', 'glossary', '--group'], ['context', 'glossary']],
    [['context', 'glossary', '--inbox', '--group'], ['context', 'glossary', '--inbox']],
    [['context', 'protocol', '--part', '1', '--group'], ['context', 'protocol', '--part', '1']],
    [['context', 'protocol', '--part', '2', '--group'], ['context', 'protocol', '--part', '2']],
    [['context', 'rules', '--global'], ['context', 'rules']],
  ]) {
    const oldR = await hook(legacy);
    assert.equal(oldR.status, 0, legacy.join(' '));
    assert.equal(oldR.stdout, (await hook(current)).stdout, legacy.join(' '));
  }
  for (const args of [['context', 'glossary'], ['context', 'glossary', '--inbox'], ['context', 'protocol', '--part', '1'], ['context', 'protocol', '--part', '2'], ['context', 'rules']]) {
    const r = await hook(args);
    assert.equal(r.status, 0, args.join(' '));
    assert.ok(r.stdout.length <= 10000, `${args.join(' ')} main stdout ${r.stdout.length}`);
  }
});

test('multi-group main gets me.md and the group list, inbox stays empty, and oversized me.md names the cut', async () => {
  const { home, bank, repo } = fixture('ctx-multi-');
  put(bank, 'me.md', '## Replies\n- ME_MULTI_MARK\n');
  put(bank, 'groups/cds/guide.md', '## Guide\n- GUIDE_CDS\n');
  put(bank, 'groups/ops/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  put(bank, 'groups/ops/guide.md', '## Guide\n- GUIDE_OPS\n');
  writeFileSync(join(bank, 'groups/cds/inbox.jsonl'), JSON.stringify({ at: '2026-12-23T00:00:00.000Z', text: 'INBOX_SHOULD_NOT_SHOW' }) + '\n');
  const env = envOf(home, bank);
  const main = await runBank(['context', 'glossary'], { env, cwd: repo });
  assert.equal(main.status, 0, main.stderr);
  assert.ok(main.stdout.length <= 10000, `main stdout ${main.stdout.length}`);
  assert.match(main.stdout, /# How I work \(me\.md\)/);
  assert.match(main.stdout, /ME_MULTI_MARK/);
  assert.match(main.stdout, /# Groups/);
  assert.match(main.stdout, /bank context group <name>/);
  assert.match(main.stdout, /- cds:/);
  assert.match(main.stdout, /- ops:/);
  assert.doesNotMatch(main.stdout, /INBOX_SHOULD_NOT_SHOW|GUIDE_CDS|GUIDE_OPS/);
  for (const args of [['context', 'glossary', '--inbox']]) {
    const r = await runBank(args, { env, cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '', args.join(' '));
  }
  writeRoleEntry('term_multi_w', 'implementer', { bank });
  const workerEnv = envOf(home, bank, { ORCA_TERMINAL_HANDLE: 'term_multi_w' });
  for (const args of [['context', 'glossary'], ['context', 'glossary', '--inbox']]) {
    const r = await runBank(args, { env: workerEnv, cwd: repo });
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    assert.equal(r.stdout, '', args.join(' '));
  }
  const huge = '## Replies\n' + Array.from({ length: 140 }, (_, i) => `- BIG_MULTI_${i} ${'x'.repeat(70)}`).join('\n') + '\n';
  put(bank, 'me.md', huge);
  const capped = await runBank(['context', 'glossary'], { env, cwd: repo });
  assert.equal(capped.status, 0, capped.stderr);
  assert.ok(capped.stdout.length <= 10000, `capped ${capped.stdout.length}`);
  assert.match(capped.stderr, /bank: context glossary over 10000 chars; cut \d+ chars from me\.md and group list/);
});

test('a long me.md is cut before the group list and names the me.md path, so a shared bot keeps its groups', async () => {
  const { home, bank, repo } = fixture('ctx-keep-list-');
  put(bank, 'me.md', '## Replies\n' + Array.from({ length: 140 }, (_, i) => `- KEEP_ME_${i} ${'x'.repeat(70)}`).join('\n') + '\n');
  put(bank, 'groups/ops/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  put(bank, 'groups/ops/guide.md', '## Guide\n- GUIDE_OPS\n');
  const env = envOf(home, bank);
  const r = await runBank(['context', 'glossary'], { env, cwd: repo });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.length <= 10000, `stdout ${r.stdout.length}`);
  assert.match(r.stdout, /# Groups/);
  assert.match(r.stdout, /- cds:/);
  assert.match(r.stdout, /- ops:/);
  assert.match(r.stdout, /bank context group <name>/);
  assert.ok(r.stdout.includes(mePath(bank)), 'names the me.md path to read the rest');
  assert.match(r.stdout, /\[truncated to output cap; read the rest at /);
  assert.match(r.stderr, /bank: context glossary over 10000 chars; cut \d+ chars from me\.md and group list/);
});

test('claude subagent in a multi-group folder keeps the group list whole and names the me.md path when me.md is cut', async () => {
  const { home, bank, repo } = fixture('ctx-sub-list-');
  put(bank, 'me.md', '## Before acting\n' + Array.from({ length: 140 }, (_, i) => `- SUB_ME_${i} ${'x'.repeat(70)}`).join('\n') + '\n');
  put(bank, 'groups/ops/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  put(bank, 'groups/ops/guide.md', '## Guide\n- GUIDE_OPS\n');
  const r = spawnBank(['context', 'subagent', '--cli', 'claude'], { env: envOf(home, bank), cwd: repo });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.length <= 10000, `stdout ${r.stdout.length}`);
  const text = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(text, /# Groups/);
  assert.match(text, /- cds:/);
  assert.match(text, /- ops:/);
  assert.match(text, /bank context group <name>/);
  assert.ok(text.includes(mePath(bank)), 'names the me.md path to read the rest');
  assert.match(text, /\[truncated to output cap; read the rest at /);
  assert.match(r.stderr, /bank: subagent context over 10000 chars; truncated \d+ chars from me\.md/);
});

test('glossary in a multi-group folder keeps or cuts the group list within a small slice limit instead of dropping it', async () => {
  const { home, bank, repo } = fixture('ctx-small-');
  put(bank, 'me.md', '## Replies\n' + Array.from({ length: 140 }, (_, i) => `- SMALL_ME_${i} ${'x'.repeat(70)}`).join('\n') + '\n');
  put(bank, 'groups/ops/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  put(bank, 'groups/ops/guide.md', '## Guide\n- GUIDE_OPS\n');
  const meFile = mePath(bank);
  const fullNote = `[truncated to output cap; read the rest at ${meFile}]`;
  const shortNote = `[truncated; read ${meFile}]`;
  const tinyLimit = shortNote.length + 2 + '# Groups'.length + 4;
  for (let i = 0; groupListText(repo, bank).length + 2 + '[truncated to output cap]'.length + 1 <= tinyLimit; i++) {
    put(bank, `groups/extra-${i}/group.json`, JSON.stringify({ repos: [repo], bots: [] }));
    put(bank, `groups/extra-${i}/guide.md`, `## Guide\n- GUIDE_EXTRA_${i}\n`);
  }
  const listLen = groupListText(repo, bank).length;
  const run = (limit: number) => runBank(['context', 'glossary'], { env: envOf(home, bank, { BANK_CTX_SLICE_MAX_CHARS: String(limit) }), cwd: repo });

  const roomyLimit = listLen + 2 + fullNote.length + 40;
  const roomy = await run(roomyLimit);
  assert.equal(roomy.status, 0, roomy.stderr);
  assert.ok(roomy.stdout.length <= roomyLimit, `roomy stdout ${roomy.stdout.length} > ${roomyLimit}`);
  assert.match(roomy.stdout, /# Groups/);
  assert.match(roomy.stdout, /- cds:/);
  assert.match(roomy.stdout, /- ops:/);
  assert.ok(roomy.stdout.includes(meFile), 'names the me.md path to read the rest');
  assert.match(roomy.stdout, /\[truncated to output cap; read the rest at /);
  assert.match(roomy.stderr, new RegExp(`bank: context glossary over ${roomyLimit} chars; cut \\d+ chars from me\\.md and group list`));

  const mediumLimit = listLen + 2 + shortNote.length + 10;
  assert.ok(mediumLimit < listLen + 2 + fullNote.length, 'medium limit excludes the full note with the group list');
  const medium = await run(mediumLimit);
  assert.equal(medium.status, 0, medium.stderr);
  assert.ok(medium.stdout.length <= mediumLimit, `medium stdout ${medium.stdout.length} > ${mediumLimit}`);
  assert.match(medium.stdout, /# Groups/);
  assert.match(medium.stdout, /- cds:/);
  assert.match(medium.stdout, /- ops:/);
  assert.ok(medium.stdout.includes(meFile), 'names the me.md path in the short note');
  assert.match(medium.stdout, /\[truncated; read /);
  assert.match(medium.stderr, new RegExp(`bank: context glossary over ${mediumLimit} chars; cut \\d+ chars from me\\.md and group list`));

  assert.ok(tinyLimit < listLen + 2 + '[truncated to output cap]'.length + 1, 'tiny limit excludes even CUT_MARK with the whole group list');
  const tiny = await run(tinyLimit);
  assert.equal(tiny.status, 0, tiny.stderr);
  assert.ok(tiny.stdout.length <= tinyLimit, `tiny stdout ${tiny.stdout.length} > ${tinyLimit}`);
  assert.match(tiny.stdout, /^\[truncated; read /);
  assert.match(tiny.stdout, /# Groups/);
  assert.ok(tiny.stdout.includes(meFile), 'names the me.md path when the short note fits');
  assert.match(tiny.stderr, new RegExp(`bank: context glossary over ${tinyLimit} chars; cut \\d+ chars from me\\.md and group list`));
});

test('glossary preserves the me.md path in a short note when the full note and group list do not fit', async () => {
  const { home, bank, repo } = fixture('ctx-short-note-');
  put(bank, 'me.md', '## Replies\n' + Array.from({ length: 140 }, (_, i) => `- SHORT_ME_${i} ${'x'.repeat(70)}`).join('\n') + '\n');
  put(bank, 'groups/ops/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  put(bank, 'groups/ops/guide.md', '## Guide\n- GUIDE_OPS\n');
  const meFile = mePath(bank);
  const env = envOf(home, bank);
  const fullNote = `[truncated to output cap; read the rest at ${meFile}]`;
  const shortNote = `[truncated; read ${meFile}]`;
  const listLen = groupListText(repo, bank).length;
  const limit = listLen + 2 + shortNote.length + 1;
  assert.ok(limit < listLen + 2 + fullNote.length, 'limit excludes the full note with the group list');
  const r = await runBank(['context', 'glossary'], { env: { ...env, BANK_CTX_SLICE_MAX_CHARS: String(limit) }, cwd: repo });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.length <= limit, `stdout ${r.stdout.length} > ${limit}`);
  assert.match(r.stdout, /# Groups/);
  assert.match(r.stdout, /- cds:/);
  assert.match(r.stdout, /- ops:/);
  assert.ok(r.stdout.includes(meFile), 'keeps me.md path via short note');
});

test('glossary never silently drops me.md without a marker when limit fits list alone', async () => {
  const { home, bank, repo } = fixture('ctx-no-silent-drop-');
  put(bank, 'me.md', '## Replies\n' + Array.from({ length: 140 }, (_, i) => `- DROP_ME_${i} ${'x'.repeat(70)}`).join('\n') + '\n');
  put(bank, 'groups/ops/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  put(bank, 'groups/ops/guide.md', '## Guide\n- GUIDE_OPS\n');
  const listLen = groupListText(repo, bank).length;
  const limit = listLen + 10;
  const r = await runBank(['context', 'glossary'], { env: envOf(home, bank, { BANK_CTX_SLICE_MAX_CHARS: String(limit) }), cwd: repo });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.length <= limit, `stdout ${r.stdout.length} > ${limit}`);
  assert.match(r.stdout, /\[truncated/, 'must include a truncation marker when me.md is dropped');
});

test('oversized pages cap at 10000 and name the cut source on stderr', async () => {
  const { home, bank, repo } = fixture('ctx-cap-');
  const meText = [
    section('## Replies', 'ME_REPLIES', 20, 70),
    section('## Decisions', 'ME_DECISIONS', 20, 70),
    section('## Before acting', 'ME_BEFORE', 12, 70),
    section('## Evidence', 'ME_EVIDENCE', 10, 70),
    section('## Delivery', 'ME_DELIVERY', 5, 70),
  ].join('\n');
  const guideText = section('## Guide', 'GUIDE_LINE', 75, 60);
  put(bank, 'me.md', meText);
  put(bank, 'groups/cds/guide.md', guideText);
  const inboxLines = Array.from({ length: 90 }, (_, i) => JSON.stringify({ at: '2026-12-23T00:00:00.000Z', text: `INBOX_LINE_${i} ${'y'.repeat(55)}` }));
  writeFileSync(join(bank, 'groups/cds/inbox.jsonl'), inboxLines.join('\n') + '\n');
  const env = envOf(home, bank);
  const workerEnv = envOf(home, bank, { ORCA_TERMINAL_HANDLE: 'term_w' });
  writeRoleEntry('term_w', 'implementer', { bank });
  const hook = (args: string[], e: NodeJS.ProcessEnv = env) => runBank(args, { env: e, cwd: repo });

  const mainGloss = await hook(['context', 'glossary']);
  assert.ok(mainGloss.stdout.length <= 10000, `glossary ${mainGloss.stdout.length}`);
  assert.match(mainGloss.stdout, /ME_REPLIES line 0 /);
  assert.match(mainGloss.stdout, /ME_DELIVERY line 4 /);
  assert.doesNotMatch(mainGloss.stdout, /INBOX_LINE_|GUIDE_LINE/);
  const mainInbox = await hook(['context', 'glossary', '--inbox']);
  assert.ok(mainInbox.stdout.length <= 10000, `inbox ${mainInbox.stdout.length}`);
  assert.match(mainInbox.stdout, /## Said today/);
  assert.match(mainInbox.stdout, /INBOX_LINE_0 /);
  assert.match(mainInbox.stdout, /INBOX_LINE_89 /);
  assert.doesNotMatch(mainInbox.stdout, /# How I work|ME_REPLIES|GUIDE_LINE/);
  assert.match((await hook(['context', 'protocol', '--part', '2'])).stdout, /GUIDE_LINE line 74 /);
  const workerRules = await hook(['context', 'rules'], workerEnv);
  assert.match(workerRules.stdout, /ME_BEFORE line 0 /);
  assert.doesNotMatch(workerRules.stdout, /## Replies|ME_REPLIES/);
  assert.equal((await hook(['context', 'glossary', '--inbox'], workerEnv)).stdout, '');

  const hugeInbox = Array.from({ length: 140 }, (_, i) => JSON.stringify({ at: '2026-12-23T00:00:00.000Z', text: `HUGE_INBOX_${i} ${'z'.repeat(75)}` }));
  writeFileSync(join(bank, 'groups/cds/inbox.jsonl'), hugeInbox.join('\n') + '\n');
  const cappedInbox = await hook(['context', 'glossary', '--inbox']);
  assert.equal(cappedInbox.status, 0, cappedInbox.stderr);
  assert.ok(cappedInbox.stdout.length <= 10000, `capped inbox ${cappedInbox.stdout.length}`);
  assert.match(cappedInbox.stdout, /HUGE_INBOX_0 /);
  assert.match(cappedInbox.stdout, /\[truncated to output cap\]/);
  assert.match(cappedInbox.stderr, /bank: context glossary --inbox over 10000 chars; cut \d+ chars from inbox/);
  put(bank, 'me.md', '## Before acting\n' + Array.from({ length: 130 }, (_, i) => `- BIG_ME_${i} ${'m'.repeat(70)}`).join('\n'));
  put(bank, 'groups/cds/guide.md', '## Guide\n' + Array.from({ length: 130 }, (_, i) => `- BIG_GUIDE_${i} ${'g'.repeat(70)}`).join('\n'));
  const capCases: Array<[string[], any, RegExp]> = [
    [['context', 'glossary'], env, /me\.md/],
    [['context', 'protocol', '--part', '2'], env, /guide\.md/],
    [['context', 'protocol'], env, /group protocol and guide/],
    [['context', 'rules'], workerEnv, /me\.md/],
    [['context', 'protocol', '--part', '2'], workerEnv, /guide\.md/],
  ];
  for (const [args, e, from] of capCases) {
    const r = await hook(args, e);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    assert.ok(r.stdout.length <= 10000, `${args.join(' ')} stdout ${r.stdout.length}`);
    assert.match(r.stderr, new RegExp(`bank: context ${args[1]} over 10000 chars; cut \\d+ chars from ${from.source}`));
  }
});

test('missing bank prints nothing exit 0; usage and errors keep exact exit codes; context group prints notebooks', async () => {
  const missing = join(tmp('ctx-nobank-'), 'nobank');
  const repo = mkrepo('ctx-mb');
  for (const args of [['glossary'], ['protocol'], ['rules']]) {
    const r = await runBank(['context', ...args], { env: envOf(tmp('ctx-mb-home-'), missing), cwd: repo });
    assert.equal(r.status, 0, args.join(' '));
    assert.equal(r.stdout, '', args.join(' '));
  }
  for (const cli of ['claude', 'opencode', 'agy']) {
    const r = await runBank(['context', 'subagent', '--cli', cli], { env: envOf(tmp('ctx-mb-home-'), missing), cwd: repo });
    assert.equal(r.status, 0, cli);
    assert.equal(r.stdout, '', cli);
    assert.equal(r.stderr, '', cli);
  }
  const { home, bank, repo: repo2 } = fixture('ctx-usage-');
  const env = envOf(home, bank);
  for (const args of [[], ['bogus']]) {
    const r = await runBank(['context', ...args], { env, cwd: repo2 });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^usage: bank context </);
    assert.doesNotMatch(r.stderr, /off\|on|agent <role>|\bindex\b|\bstatus\b/);
  }
  const badPart = await runBank(['context', 'protocol', '--part', '3'], { env, cwd: repo2 });
  assert.equal(badPart.status, 0);
  assert.equal(badPart.stdout, '');
  assert.match(badPart.stderr, /usage: bank context protocol \[--part 1\|2\]/);
  for (const args of [['context', 'subagent'], ['context', 'subagent', '--cli', 'vim']]) {
    const r = await runBank(args, { env, cwd: repo2 });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /usage: bank context subagent --cli <claude\|opencode\|agy>/);
  }
  const noName = await runBank(['context', 'group'], { env, cwd: repo2 });
  assert.equal(noName.status, 0);
  assert.match(noName.stderr, /usage: bank context group <name>/);
  const unknown = await runBank(['context', 'group', 'nope'], { env, cwd: repo2 });
  assert.equal(unknown.status, 0);
  assert.equal(unknown.stdout, '');
  assert.match(unknown.stderr, /bank: context group: unknown group nope/);
  put(bank, 'groups/cds/guide.md', '## Guide\n- GUIDE_NOTEBOOK\n');
  writeFileSync(join(bank, 'groups/cds/inbox.jsonl'), JSON.stringify({ at: '2026-12-23T00:00:00.000Z', text: 'INBOX_NOTEBOOK' }) + '\n');
  const known = await runBank(['context', 'group', 'cds'], { env, cwd: repo2 });
  assert.equal(known.status, 0, known.stderr);
  assert.match(known.stdout, /# Group cds guide[\s\S]*GUIDE_NOTEBOOK[\s\S]*## Said today[\s\S]*INBOX_NOTEBOOK/);

  const badBank = tmp('ctx-exc-');
  put(badBank, 'me.md', '## Replies\n- x\n');
  writeFileSync(join(badBank, 'groups'), 'not a directory\n');
  const exc = await runBank(['context', 'glossary'], { env: envOf(tmp('ctx-exc-home-'), badBank), cwd: repo2 });
  assert.equal(exc.status, 0);
  assert.equal(exc.stderr, '');
  assert.match(exc.stdout, /^bank: context glossary failed: /);
});

test('role resolution: lead and worker handles, fail-open miss logging, session-handle map, and delayed registration poll', async t => {
  writeFileSync(STUB_LOG, '');
  const { home, bank, repo } = fixture('ctx-roles-');
  put(bank, 'me.md', '## Replies\n- ME_REPLY\n\n## Before acting\n- ME_WORK\n');
  put(bank, 'groups/cds/guide.md', '## Guide\n- GUIDE_LINE\n');
  const env = envOf(home, bank);
  const runWith = (extraEnv: Record<string, string | undefined> = {}) => envOf(home, bank, extraEnv);
  const json = (r: { stdout: string }) => JSON.parse(r.stdout);

  writeRoleEntry('term_lead1', 'lead', { bank });
  const leadRole = await runBank(['context', 'role'], { env: runWith({ ORCA_TERMINAL_HANDLE: 'term_lead1' }), cwd: repo });
  assert.equal(leadRole.status, 0, leadRole.stderr);
  assert.deepEqual(json(leadRole), { hit: true, role: 'lead', mode: 'main' });
  const leadGloss = await runBank(['context', 'glossary'], { env: runWith({ ORCA_TERMINAL_HANDLE: 'term_lead1' }), cwd: repo });
  assert.match(leadGloss.stdout, /# How I work \(me\.md\)[\s\S]*ME_REPLY/);
  assert.match((await runBank(['context', 'protocol', '--part', '1'], { env: runWith({ ORCA_TERMINAL_HANDLE: 'term_lead1' }), cwd: repo })).stdout, /# Group memory protocol/);

  for (const role of ['reviewer', 'implementer', 'researcher']) {
    const handle = `term_${role}`;
    writeRoleEntry(handle, role, { bank });
    const wEnv = runWith({ ORCA_TERMINAL_HANDLE: handle });
    assert.deepEqual(json(await runBank(['context', 'role'], { env: wEnv, cwd: repo })), { hit: true, role, mode: 'worker' });
    assert.equal((await runBank(['context', 'glossary'], { env: wEnv, cwd: repo })).stdout, '');
    assert.equal((await runBank(['context', 'protocol', '--part', '1'], { env: wEnv, cwd: repo })).stdout, '');
    assert.match((await runBank(['context', 'protocol', '--part', '2'], { env: wEnv, cwd: repo })).stdout, /# Group cds guide/);
    const rules = (await runBank(['context', 'rules'], { env: wEnv, cwd: repo })).stdout;
    assert.match(rules, /# How I work \(me\.md\)/);
    assert.doesNotMatch(rules, /## Replies|ME_REPLY/);
    assert.equal((await runBank(['context', 'glossary', '--inbox'], { env: wEnv, cwd: repo })).stdout, '');
  }

  const interactive = await runBank(['context', 'glossary'], { env: runWith({ ORCA_TERMINAL_HANDLE: 'term_interactive', BANK_ROLE_MAP_WAIT_MS: '5000' }), cwd: repo });
  assert.equal(interactive.status, 0, interactive.stderr);
  assert.match(interactive.stdout, /ME_REPLY/);
  assert.equal(interactive.stderr, '');
  assert.equal(existsSync(join(bank, '.cache/role-map-misses.jsonl')), false);

  markSpawning(bank);
  const miss = await runBank(['context', 'glossary'], {
    env: runWith({ ORCA_TERMINAL_HANDLE: 'term_unregistered', ORCA_AGENT_LAUNCH: 'launch-1', BANK_ROLE_MAP_WAIT_MS: '60', BANK_ROLE_MAP_POLL_MS: '15' }),
    cwd: repo,
  });
  assert.equal(miss.status, 0, miss.stderr);
  assert.match(miss.stdout, /ME_REPLY/);
  assert.match(miss.stderr, /role-map: miss for term_unregistered/);
  assert.match(readFileSync(join(bank, '.cache/role-map-misses.jsonl'), 'utf8'), /term_unregistered/);

  writeRoleEntry('term_env_lead', 'lead', { bank });
  writeRoleEntry('term_map_rev', 'reviewer', { bank });
  put(bank, '.cache/opencode-session-handles/ses_map_wins.json', JSON.stringify({ sessionId: 'ses_map_wins', handle: 'term_map_rev', writtenAt: new Date().toISOString() }));
  const mapped = await runBank(['context', 'role', '--session', 'ses_map_wins'], { env: runWith({ ORCA_TERMINAL_HANDLE: 'term_env_lead' }), cwd: repo });
  assert.equal(mapped.status, 0, mapped.stderr);
  assert.deepEqual(json(mapped), { hit: true, role: 'reviewer', mode: 'worker' });
  const unmapped = await runBank(['context', 'role', '--session', 'ses_no_map'], { env: runWith({ ORCA_TERMINAL_HANDLE: 'term_env_lead' }), cwd: repo });
  assert.equal(unmapped.status, 0, unmapped.stderr);
  assert.deepEqual(json(unmapped), { hit: true, role: 'lead', mode: 'main' });

  markSpawning(bank);
  const delayed = spawnProc(process.execPath, [SCRIPT, 'context', 'role', '--session', 'ses_late1'], {
    env: runWith({ ORCA_TERMINAL_HANDLE: 'term_late', ORCA_AGENT_LAUNCH: 'launch-1', BANK_ROLE_MAP_WAIT_MS: '15000', BANK_ROLE_MAP_POLL_MS: '15' }),
    cwd: repo, t,
  });
  setTimeout(() => writeRoleEntry('term_late', 'implementer', { bank }), 60);
  const delayedRes = await delayed.done;
  assert.equal(delayedRes.code, 0, delayedRes.err);
  assert.deepEqual(JSON.parse(delayedRes.out), { hit: true, role: 'implementer', mode: 'worker' });
  assert.match(readFileSync(join(bank, '.cache/role-map-worker-sessions'), 'utf8'), /^ses_late1\timplementer$/m);

  writeRoleEntry('term_lead_ctx', 'lead', { bank });
  const leadSession = await runBank(['context', 'role', '--session', 'ses_lead1'], { env: runWith({ ORCA_TERMINAL_HANDLE: 'term_lead_ctx', ORCA_AGENT_LAUNCH: 'launch-1', BANK_ROLE_MAP_WAIT_MS: '500', BANK_ROLE_MAP_POLL_MS: '15' }), cwd: repo });
  assert.equal(leadSession.status, 0, leadSession.stderr);
  assert.deepEqual(json(leadSession), { hit: true, role: 'lead', mode: 'main' });
  assert.match(readFileSync(join(bank, '.cache/role-map-worker-sessions'), 'utf8'), /^ses_lead1\tlead$/m);

  const roleMiss = await runBank(['context', 'role'], { env: runWith({ ORCA_TERMINAL_HANDLE: 'term_none', ORCA_AGENT_LAUNCH: 'launch-1', BANK_ROLE_MAP_WAIT_MS: '40', BANK_ROLE_MAP_POLL_MS: '10' }), cwd: repo });
  assert.equal(roleMiss.status, 0);
  assert.deepEqual(json(roleMiss), { hit: false, role: null, mode: 'main' });
  assert.equal(env.MEMORY_BANK, bank);
  assert.match(readFileSync(STUB_LOG, 'utf8'), /^orca orchestration worker-list --limit 100 --full --json$/m);
});

test('Orca dispatched and pending workers default to worker context; unmatched pending, bots and owners stay main', async () => {
  const { base, home, bank, repo } = fixture('ctx-orca-');
  const binDir = join(base, 'bin');
  const botCwd = join(home, '.orca/bots/Orcafy');
  mkdirSync(botCwd, { recursive: true });
  writeFileSync(join(botCwd, 'bank-bot.json'), JSON.stringify({ name: 'Orcafy', repos: [repo], preset: 'cheap' }));
  fakeOrca(binDir, [
    { agentTerminalHandle: 'term_no_role', dispatchStatus: 'dispatched' },
    { agentTerminalHandle: 'structworker_abc', dispatchStatus: 'dispatched', resource: { endpointIncarnation: 'structured:abc-123' } },
    { agentTerminalHandle: 'term_pending', dispatchStatus: 'pending' },
    { agentTerminalHandle: 'structworker_pending', dispatchStatus: 'pending', resource: { endpointIncarnation: 'structured:pending-123' } },
    { agentTerminalHandle: 'term_other_pending', dispatchStatus: 'pending', resource: { endpointIncarnation: 'structured:other-999' } },
  ]);
  put(bank, 'me.md', '## Replies\n- ME_REPLY_MARK\n\n## Decisions\n- ME_DECISION_MARK\n\n## Before acting\n- ME_WORK_MARK\n');
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repo], bots: [botCwd] }));
  put(bank, 'groups/cds/guide.md', '## Guide\n- GUIDE_MARK\n');
  writeFileSync(join(bank, 'groups/cds/inbox.jsonl'), JSON.stringify({ at: '2026-12-23T00:00:00.000Z', text: 'INBOX_MARK' }) + '\n');
  const env = envOf(home, bank, { PATH: `${binDir}:${process.env.PATH}` });
  const run = (args: string[], extra: Record<string, string | undefined>, cwd: string = repo) => runBank(args, { env: { ...env, ...extra }, cwd });

  const workerCases = [
    { ORCA_TERMINAL_HANDLE: 'term_no_role', ORCA_AGENT_LAUNCH: 'launch-no-role' },
    { ORCA_STRUCTURED_SESSION: '1', ORCA_AGENT_SESSION_ID: 'abc-123' },
    { ORCA_TERMINAL_HANDLE: 'term_pending', ORCA_AGENT_LAUNCH: 'launch-pending' },
    { ORCA_STRUCTURED_SESSION: '1', ORCA_AGENT_SESSION_ID: 'pending-123' },
  ];
  for (const extra of workerCases) {
    const r = await run(['context', 'role'], extra);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).mode, 'worker', JSON.stringify(extra));
    const rules = (await run(['context', 'rules'], extra)).stdout;
    assert.match(rules, /ME_WORK_MARK/);
    assert.doesNotMatch(rules, /ME_REPLY_MARK|ME_DECISION_MARK/);
    const proto = (await run(['context', 'protocol'], extra)).stdout;
    assert.match(proto, /GUIDE_MARK/);
    assert.doesNotMatch(proto, /# Group memory protocol/);
    assert.equal((await run(['context', 'protocol', '--part', '1'], extra)).stdout, '');
    assert.equal((await run(['context', 'glossary'], extra)).stdout, '');
    assert.equal((await run(['context', 'glossary', '--inbox'], extra)).stdout, '');
  }

  const mainCases = [
    { ORCA_TERMINAL_HANDLE: 'term_unmatched_pending', ORCA_AGENT_LAUNCH: 'launch-unmatched' },
    { ORCA_STRUCTURED_SESSION: '1', ORCA_AGENT_SESSION_ID: 'unmatched-999' },
    { ORCA_TERMINAL_HANDLE: 'term_owner', ORCA_AGENT_LAUNCH: 'launch-owner' },
    {},
  ];
  for (const extra of mainCases) {
    const r = await run(['context', 'role'], extra);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).mode, 'main', JSON.stringify(extra));
    assert.match((await run(['context', 'glossary'], extra)).stdout, /ME_REPLY_MARK/);
    assert.match((await run(['context', 'protocol', '--part', '1'], extra)).stdout, /# Group memory protocol/);
    assert.match((await run(['context', 'glossary', '--inbox'], extra)).stdout, /INBOX_MARK/);
  }

  writeRoleEntry('term_with_role', 'implementer', { bank });
  const named = { ORCA_TERMINAL_HANDLE: 'term_with_role', ORCA_AGENT_LAUNCH: 'launch-role' };
  assert.match((await run(['context', 'rules'], named)).stdout, /ME_WORK_MARK/);
  assert.doesNotMatch((await run(['context', 'protocol'], named)).stdout, /# Group memory protocol/);
  assert.equal((await run(['context', 'glossary', '--inbox'], named)).stdout, '');

  const botEnv = { ORCA_TERMINAL_HANDLE: 'term_bot', ORCA_AGENT_LAUNCH: 'launch-bot' };
  assert.equal(JSON.parse((await run(['context', 'role'], botEnv, botCwd)).stdout).mode, 'main');
  assert.match((await run(['context', 'glossary'], botEnv, botCwd)).stdout, /ME_REPLY_MARK/);
  assert.match((await run(['context', 'protocol', '--part', '1'], botEnv, botCwd)).stdout, /# Group memory protocol/);
  assert.match((await run(['context', 'glossary', '--inbox'], botEnv, botCwd)).stdout, /INBOX_MARK/);
  const orcaLog = join(binDir, 'orca.log');
  assert.ok(existsSync(orcaLog), 'orca calls recorded by fake stub');
  assert.match(readFileSync(orcaLog, 'utf8'), /^orchestration worker-list --limit 100 --full --json$/m);
});

test('bots: OneBot one group, Orcafy multi group, static Reviewer worker mode, and repo outside every group', async () => {
  const base = tmp('ctx-bots-');
  const home = join(base, 'home'), bank = join(base, 'bank'), repo = mkrepo('ctx-bots-repo'), outside = mkrepo('ctx-bots-out');
  mkdirSync(home, { recursive: true });
  const oneBot = join(home, '.orca/bots/OneBot'), orcafy = join(home, '.orca/bots/Orcafy'), reviewer = join(home, '.orca/bots/Reviewer');
  for (const d of [oneBot, orcafy, reviewer]) mkdirSync(d, { recursive: true });
  writeFileSync(join(oneBot, 'bank-bot.json'), JSON.stringify({ name: 'OneBot', repos: [repo], preset: 'cheap' }));
  writeFileSync(join(orcafy, 'bank-bot.json'), JSON.stringify({ name: 'Orcafy', repos: [repo], preset: 'cheap' }));
  put(bank, 'me.md', '## Replies\n- ME_REPLY_BOT\n\n## Before acting\n- ME_WORK_BOT\n');
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repo], bots: [oneBot, reviewer, orcafy] }));
  put(bank, 'groups/cds/guide.md', '## Guide\n- GUIDE_CDS\n');
  put(bank, 'groups/ops/group.json', JSON.stringify({ repos: [], bots: [orcafy] }));
  put(bank, 'groups/ops/guide.md', '## Guide\n- GUIDE_OPS\n');
  writeFileSync(join(bank, 'groups/cds/inbox.jsonl'), JSON.stringify({ at: '2026-12-23T00:00:00.000Z', text: 'INBOX_CDS' }) + '\n');
  const env = envOf(home, bank, { ORCA_TERMINAL_HANDLE: '', ORCA_AGENT_SESSION_ID: '' });
  const runAt = (args: string[], cwd: string) => runBank(args, { env, cwd });

  const oneRole = await runAt(['context', 'role'], oneBot);
  assert.equal(oneRole.status, 0, oneRole.stderr);
  assert.deepEqual(JSON.parse(oneRole.stdout), { hit: true, role: 'bot', mode: 'main', context: ['rules', 'protocol', 'glossary'] });
  assert.match((await runAt(['context', 'glossary'], oneBot)).stdout, /# How I work \(me\.md\)[\s\S]*ME_REPLY_BOT/);
  assert.match((await runAt(['context', 'glossary', '--inbox'], oneBot)).stdout, /## Said today[\s\S]*INBOX_CDS/);
  assert.match((await runAt(['context', 'protocol', '--part', '1'], oneBot)).stdout, /# Group memory protocol/);
  assert.match((await runAt(['context', 'protocol', '--part', '2'], oneBot)).stdout, /# Group cds guide[\s\S]*GUIDE_CDS/);
  assert.equal((await runAt(['context', 'rules'], oneBot)).stdout, '');

  const multiRole = await runAt(['context', 'role'], orcafy);
  assert.equal(multiRole.status, 0, multiRole.stderr);
  assert.deepEqual(JSON.parse(multiRole.stdout), { hit: true, role: 'bot', mode: 'main', context: ['rules', 'protocol', 'glossary'] });
  const multiGloss = (await runAt(['context', 'glossary'], orcafy)).stdout;
  assert.match(multiGloss, /ME_REPLY_BOT/);
  assert.match(multiGloss, /# Groups/);
  assert.match(multiGloss, /- cds:/);
  assert.match(multiGloss, /- ops:/);
  assert.doesNotMatch(multiGloss, /INBOX_CDS|GUIDE_CDS|GUIDE_OPS/);
  assert.equal((await runAt(['context', 'glossary', '--inbox'], orcafy)).stdout, '');
  assert.equal((await runAt(['context', 'protocol', '--part', '2'], orcafy)).stdout, '');

  const revRole = await runAt(['context', 'role'], reviewer);
  assert.equal(revRole.status, 0, revRole.stderr);
  assert.deepEqual(JSON.parse(revRole.stdout), { hit: true, role: 'reviewer', mode: 'worker' });
  assert.equal((await runAt(['context', 'glossary'], reviewer)).stdout, '');
  assert.equal((await runAt(['context', 'protocol', '--part', '1'], reviewer)).stdout, '');
  assert.match((await runAt(['context', 'protocol', '--part', '2'], reviewer)).stdout, /# Group cds guide[\s\S]*GUIDE_CDS/);
  const revRules = (await runAt(['context', 'rules'], reviewer)).stdout;
  assert.match(revRules, /# How I work \(me\.md\)/);
  assert.doesNotMatch(revRules, /## Replies|ME_REPLY_BOT/);

  const outRole = await runAt(['context', 'role'], outside);
  assert.equal(outRole.status, 0, outRole.stderr);
  assert.deepEqual(JSON.parse(outRole.stdout), { hit: false, role: null, mode: 'main' });
  const outGloss = (await runAt(['context', 'glossary'], outside)).stdout;
  assert.match(outGloss, /ME_REPLY_BOT/);
  assert.doesNotMatch(outGloss, /# Groups|INBOX_CDS|GUIDE_CDS/);
  assert.equal((await runAt(['context', 'glossary', '--inbox'], outside)).stdout, '');
  assert.equal((await runAt(['context', 'rules'], outside)).stdout, '');
  assert.match((await runAt(['context', 'protocol', '--part', '1'], outside)).stdout, /# Group memory protocol/);
  assert.equal((await runAt(['context', 'protocol', '--part', '2'], outside)).stdout, '');
});

test('bots: a bot.json-only Orca bot folder resolves to role bot and main mode like a bank-bot.json bot', async () => {
  const base = tmp('ctx-botjson-');
  const home = join(base, 'home'), bank = join(base, 'bank'), repo = mkrepo('ctx-botjson-repo');
  mkdirSync(home, { recursive: true });
  const managed = join(home, '.orca/bots/demo'), plain = join(home, '.orca/bots/plain');
  for (const d of [managed, plain]) mkdirSync(d, { recursive: true });
  writeFileSync(join(managed, 'bank-bot.json'), JSON.stringify({ name: 'Demo', repos: [repo], preset: 'cheap' }));
  writeFileSync(join(plain, 'bot.json'), JSON.stringify({ name: 'Plain' }));
  put(bank, 'me.md', '## Replies\n- ME_REPLY_BOTJSON\n\n## Before acting\n- ME_WORK_BOTJSON\n');
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repo], bots: [managed, plain] }));
  put(bank, 'groups/cds/guide.md', '## Guide\n- GUIDE_BOTJSON\n');
  const env = envOf(home, bank, { ORCA_TERMINAL_HANDLE: '', ORCA_AGENT_SESSION_ID: '', ORCA_USER_DATA_PATH: '', BANK_ORCA_BOTS_DIR: '' });
  const runAt = (args: string[], cwd: string) => runBank(args, { env, cwd });
  for (const cwd of [managed, plain]) {
    const role = await runAt(['context', 'role'], cwd);
    assert.equal(role.status, 0, role.stderr);
    assert.deepEqual(JSON.parse(role.stdout), { hit: true, role: 'bot', mode: 'main', context: ['rules', 'protocol', 'glossary'] });
    assert.match((await runAt(['context', 'glossary'], cwd)).stdout, /# How I work \(me\.md\)[\s\S]*ME_REPLY_BOTJSON/);
    assert.match((await runAt(['context', 'protocol', '--part', '1'], cwd)).stdout, /# Group memory protocol/);
  }
});

test('context lead loads dropped me sections and inbox only for a promoted worker, then persists the lead role', async () => {
  const { base, home, bank, repo } = fixture('ctx-lead-');
  const binDir = join(base, 'bin');
  fakeOrca(binDir, [{ agentTerminalHandle: 'term_promoted_lead', dispatchStatus: 'dispatched' }]);
  put(bank, 'me.md', '## Replies\n- ME_REPLY_LEAD\n\n## Decisions\n- ME_DECISION_LEAD\n\n## Before acting\n- ME_WORK_LEAD\n');
  put(bank, 'groups/cds/guide.md', '## Guide\n- GUIDE_LEAD\n');
  writeFileSync(join(bank, 'groups/cds/inbox.jsonl'), JSON.stringify({ at: '2026-12-23T00:00:00.000Z', text: 'INBOX_LEAD' }) + '\n');
  const env = envOf(home, bank, { PATH: `${binDir}:${process.env.PATH}` });

  writeRoleEntry('term_lead_start', 'lead', { bank });
  const started = await runBank(['context', 'lead'], { env: { ...env, ORCA_TERMINAL_HANDLE: 'term_lead_start', ORCA_AGENT_LAUNCH: 'launch-lead' }, cwd: repo });
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stdout, /^## Role sheet rows\n/m);
  assert.match(started.stdout, /^implementer: feature, refactoring, bug-fix, perf-issue$/m);
  assert.match(started.stdout, /^reviewer: reviewer$/m);
  assert.match(started.stdout, /^## Agy extra model rows\n[\s\S]*^reviewer: \S+[\s\S]*^explore: \S+[\s\S]*^escalation: \S+/m);
  assert.doesNotMatch(started.stdout, /# Group memory protocol|ME_REPLY_LEAD|ME_DECISION_LEAD|INBOX_LEAD|ME_WORK_LEAD|GUIDE_LEAD/);

  const promoted = { ...env, ORCA_TERMINAL_HANDLE: 'term_promoted_lead', ORCA_AGENT_LAUNCH: 'launch-worker-first' };
  const promotedRole = await runBank(['context', 'role'], { env: promoted, cwd: repo });
  assert.equal(promotedRole.status, 0, promotedRole.stderr);
  assert.equal(JSON.parse(promotedRole.stdout).mode, 'worker', promotedRole.stderr);
  const leadPromo = await runBank(['context', 'lead'], { env: promoted, cwd: repo });
  assert.equal(leadPromo.status, 0, leadPromo.stderr);
  assert.match(leadPromo.stdout, /# Group memory protocol/);
  assert.match(leadPromo.stdout, /## Replies\n- ME_REPLY_LEAD/);
  assert.match(leadPromo.stdout, /## Decisions\n- ME_DECISION_LEAD/);
  assert.match(leadPromo.stdout, /## Said today\n- INBOX_LEAD/);
  assert.match(leadPromo.stdout, /## Role sheet rows\n/);
  assert.match(leadPromo.stdout, /## Agy extra model rows\n/);
  assert.doesNotMatch(leadPromo.stdout, /ME_WORK_LEAD|GUIDE_LEAD/);

  const afterRole = JSON.parse((await runBank(['context', 'role'], { env: promoted, cwd: repo })).stdout);
  assert.equal(afterRole.mode, 'main');
  assert.equal(afterRole.role, 'lead');
  assert.match((await runBank(['context', 'glossary'], { env: promoted, cwd: repo })).stdout, /ME_REPLY_LEAD/);
  assert.match((await runBank(['context', 'protocol', '--part', '1'], { env: promoted, cwd: repo })).stdout, /# Group memory protocol/);
  assert.match((await runBank(['context', 'glossary', '--inbox'], { env: promoted, cwd: repo })).stdout, /INBOX_LEAD/);
  const secondLead = await runBank(['context', 'lead'], { env: promoted, cwd: repo });
  assert.match(secondLead.stdout, /^## Role sheet rows\n/m);
  assert.match(secondLead.stdout, /^## Agy extra model rows\n/m);
  assert.doesNotMatch(secondLead.stdout, /# Group memory protocol|ME_REPLY_LEAD|ME_DECISION_LEAD|INBOX_LEAD|ME_WORK_LEAD|GUIDE_LEAD/);
  const orcaLog = join(binDir, 'orca.log');
  assert.ok(existsSync(orcaLog), 'orca calls recorded by fake stub');
  assert.match(readFileSync(orcaLog, 'utf8'), /^orchestration worker-list --limit 100 --full --json$/m);
});

test('context protocol matches a group whose paths start with ~/ and skips a path missing on this machine', async () => {
  const base = tmp('ctx-tilde-');
  const home = join(base, 'home');
  const bank = join(base, 'bank');
  const repo = join(home, 'workspace/proj');
  mkdirSync(repo, { recursive: true });
  g(repo, 'init', '-q');
  g(repo, 'commit', '-q', '--allow-empty', '-m', 'i');
  put(bank, 'groups/demo/group.json', JSON.stringify({ repos: ['~/workspace/proj', '/nonexistent/other-machine/repo'], bots: [] }));
  put(bank, 'groups/demo/guide.md', '## Guide\n- GUIDE_DEMO\n');
  const env = envOf(home, bank, { ORCA_TERMINAL_HANDLE: '', ORCA_AGENT_SESSION_ID: '' });

  const p1 = await runBank(['context', 'protocol', '--part', '1'], { env, cwd: repo });
  assert.equal(p1.status, 0, p1.stderr);
  assert.equal(p1.stderr, '');
  assert.match(p1.stdout, /# Group memory protocol/);
  assert.equal(p1.stdout.split(bank).length - 1, 3, 'all three bank references use the selected bank');
  assert.equal(p1.stdout.includes('${MEMORY_BANK'), false);
  assert.doesNotMatch(p1.stdout, /~\/bank/);

  const p2 = await runBank(['context', 'protocol', '--part', '2'], { env, cwd: repo });
  assert.equal(p2.status, 0, p2.stderr);
  assert.equal(p2.stderr, '');
  assert.match(p2.stdout, /# Group demo guide[\s\S]*GUIDE_DEMO/);
});

test('context protocol keeps a bank path containing $& intact in every substitution', async () => {
  const base = tmp('ctx-dollar-');
  const home = join(base, 'home');
  const oddBank = join(base, 'sm103-$&-bank');
  const repo = join(home, 'workspace/proj');
  mkdirSync(repo, { recursive: true });
  g(repo, 'init', '-q');
  g(repo, 'commit', '-q', '--allow-empty', '-m', 'i');
  put(oddBank, 'groups/demo/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  put(oddBank, 'groups/demo/guide.md', '## Guide\n- GUIDE_DEMO\n');
  const env = envOf(home, oddBank, { ORCA_TERMINAL_HANDLE: '', ORCA_AGENT_SESSION_ID: '' });

  const p1 = await runBank(['context', 'protocol', '--part', '1'], { env, cwd: repo });
  assert.equal(p1.status, 0, p1.stderr);
  assert.equal(p1.stderr, '');
  assert.ok(p1.stdout.includes(`${oddBank}/knowledge/`), 'stdout keeps the bank path with $&');
  assert.equal(p1.stdout.includes('${MEMORY_BANK'), false);
});

test('context rules with no bank explains the fix on stderr only and exits 0', () => {
  const base = tmp('ctx-no-bank-');
  const bank = join(base, 'absent');
  const r = spawnBank(['context', 'rules'], { env: envOf(base, bank), cwd: base });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, `bank: no bank at ${bank}; clone selene-bank there or set MEMORY_BANK\n`);
});
