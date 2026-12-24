import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { SCRIPT, mkrepo, put, snapshotTree, spawnBank, tmp } from '../../testkit.mjs';
import { spawnProc } from '../../testkit/proc.mjs';

function fixture(prefix) {
  const base = tmp(prefix);
  const home = join(base, 'home'), bank = join(base, 'bank'), repo = mkrepo(prefix + 'repo');
  mkdirSync(home, { recursive: true });
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  return { base, home, bank, repo };
}
const envOf = (home, bank, extra = {}) => ({ ...process.env, HOME: home, MEMORY_BANK: bank, ...extra });

test('parallel inbox appends lose no line', async t => {
  const { home, bank, repo } = fixture('grp-par-');
  const env = envOf(home, bank);
  const children = Array.from({ length: 16 }, (_, i) =>
    spawnProc(process.execPath, [SCRIPT, 'group', 'inbox', `line ${i}`], { env, cwd: repo, t }));
  const results = await Promise.all(children.map(c => c.done));
  for (const r of results) assert.equal(r.code, 0, r.err);
  const lines = readFileSync(join(bank, 'groups/cds/inbox.jsonl'), 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 16);
  const texts = lines.map(l => JSON.parse(l).text).sort();
  assert.deepEqual(texts, Array.from({ length: 16 }, (_, i) => `line ${i}`).sort());
});

test('group inbox and drop reject an unknown group and do not create it', async () => {
  const { base, home, bank, repo, } = fixture('grp-unknown-');
  put(bank, 'groups/cds/guide.md', '# Guide\n\n- existing lesson\n');
  const env = envOf(home, bank);
  const before = snapshotTree(base);
  for (const sub of ['inbox', 'drop']) {
    const res = spawnBank(['group', sub, '--group', 'cdss', 'owner text'], { env, cwd: repo });
    assert.equal(res.status, 2, `${sub}: ${res.stderr}`);
    assert.match(res.stderr, /unknown group cdss/, sub);
    assert.equal(existsSync(join(bank, 'groups/cdss')), false, sub);
    assert.deepEqual(snapshotTree(base), before, sub);
  }
  const upper = spawnBank(['group', 'inbox', '--group', 'CDS', 'owner text'], { env, cwd: repo });
  assert.equal(upper.status, 2, upper.stderr);
  assert.match(upper.stderr, /unknown group CDS/);
  assert.deepEqual(snapshotTree(base), before);
  const okInbox = spawnBank(['group', 'inbox', '--group', 'cds', 'fresh message'], { env, cwd: repo });
  assert.equal(okInbox.status, 0, okInbox.stderr);
  assert.equal(okInbox.stdout.trim(), 'inbox: appended to cds');
  assert.match(readFileSync(join(bank, 'groups/cds/inbox.jsonl'), 'utf8'), /fresh message/);
  const okDrop = spawnBank(['group', 'drop', '--group', 'cds', 'existing lesson'], { env, cwd: repo });
  assert.equal(okDrop.status, 0, okDrop.stderr);
  assert.equal(okDrop.stdout.trim(), 'dropped: removed 1 line(s) from cds');
  assert.doesNotMatch(readFileSync(join(bank, 'groups/cds/guide.md'), 'utf8'), /existing lesson/);
});

test('group usage and errors: usage without on/off/status/learn, --group name, multi-group, no group', () => {
  const { home, bank, repo } = fixture('grp-usage-');
  const env = envOf(home, bank);
  for (const args of [[], ['on'], ['off'], ['status'], ['learn']]) {
    const r = spawnBank(['group', ...args], { env, cwd: repo });
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /^usage: bank group </);
    assert.doesNotMatch(r.stderr, /on\|off|status|learn/);
  }
  const noText = spawnBank(['group', 'inbox'], { env, cwd: repo });
  assert.equal(noText.status, 2);
  assert.match(noText.stderr, /^usage: bank group </);
  const noName = spawnBank(['group', 'inbox', '--group'], { env, cwd: repo });
  assert.equal(noName.status, 2);
  assert.match(noName.stderr, /--group needs a name/);

  put(bank, 'groups/ops/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  const multi = spawnBank(['group', 'inbox', 'text'], { env, cwd: repo });
  assert.equal(multi.status, 2);
  assert.match(multi.stderr, /belongs to several groups \(cds, ops\); pass --group <name>/);
  const outside = spawnBank(['group', 'inbox', 'text'], { env, cwd: tmp('grp-outside-') });
  assert.equal(outside.status, 2);
  assert.match(outside.stderr, /no group for this directory; pass --group <name>/);
});

test('planted secrets reach no group file while ordinary sentences, dates and 42 survive', async () => {
  const { home, bank, repo } = fixture('grp-red-');
  const groupDir = join(bank, 'groups/cds');
  mkdirSync(join(groupDir, 'howto'), { recursive: true });
  put(bank, 'groups/cds/guide.md', '# Guide\n\n- existing lesson\n');
  put(bank, 'groups/cds/howto/ops.md', '# Ops\n');
  const env = envOf(home, bank);
  const key = 'AKIAABCDEFGHIJKLMNOP';
  const lesson = `Never print ${key} in output`;
  writeFileSync(join(groupDir, 'guide.md'), `# Guide\n\n- ${lesson}\n`);
  const ordinary = `on 2026-12-23 2026-12-24 there were 42 items with password=short123 and id 123456789012`;
  assert.equal(spawnBank(['group', 'inbox', `saw ${key} today; ${ordinary}`], { env, cwd: repo }).status, 0);
  assert.equal(spawnBank(['group', 'drop', lesson], { env, cwd: repo }).status, 0);
  assert.equal(spawnBank(['group', 'inbox', 'mật khẩu là hunter2'], { env, cwd: repo }).status, 0);
  assert.equal(spawnBank(['group', 'drop', 'Keep mật khẩu là hunter2 out of output'], { env, cwd: repo }).status, 0);
  assert.equal(spawnBank(['group', 'inbox', 'pass abc.def.1'], { env, cwd: repo }).status, 0);
  assert.equal(spawnBank(['group', 'drop', 'Keep pass abc.def.1 out'], { env, cwd: repo }).status, 0);
  const files = [
    join(groupDir, 'inbox.jsonl'),
    join(groupDir, 'cases.jsonl'),
    join(groupDir, 'guide.md'),
    join(groupDir, 'howto/ops.md'),
  ];
  for (const f of files) {
    const raw = readFileSync(f, 'utf8');
    for (const value of [key, 'short123', '123456789012', 'hunter2', 'abc.def.1']) assert.ok(!raw.includes(value), `${f} leaks ${value}`);
  }
  const inboxRaw = readFileSync(join(groupDir, 'inbox.jsonl'), 'utf8');
  const texts = inboxRaw.trim().split('\n').map(l => JSON.parse(l).text);
  const first = texts[0];
  assert.match(first, /\[redacted\]/);
  assert.match(first, /2026-12-23 2026-12-24/);
  assert.match(first, /\b42\b/);
});

test('drop removes the line from guide.md and howto and records a dropped case; malformed cases leave files unchanged', () => {
  const { home, bank, repo } = fixture('grp-drop-cli-');
  const groupDir = join(bank, 'groups/cds');
  mkdirSync(join(groupDir, 'howto'), { recursive: true });
  writeFileSync(join(groupDir, 'guide.md'), '# Guide\n\n- old lesson\n- keep me\n');
  writeFileSync(join(groupDir, 'howto/ops.md'), '# Ops\n\n- old lesson\n');
  const env = envOf(home, bank);
  const drop = spawnBank(['group', 'drop', 'old lesson'], { env, cwd: repo });
  assert.equal(drop.status, 0, drop.stderr);
  assert.equal(drop.stdout.trim(), 'dropped: removed 2 line(s) from cds');
  assert.equal(readFileSync(join(groupDir, 'guide.md'), 'utf8'), '# Guide\n\n- keep me\n');
  assert.equal(readFileSync(join(groupDir, 'howto/ops.md'), 'utf8'), '# Ops\n\n');
  const casesRaw = readFileSync(join(groupDir, 'cases.jsonl'), 'utf8').trim().split('\n');
  const entry = JSON.parse(casesRaw.at(-1));
  assert.equal(entry.status, 'dropped');
  assert.equal(entry.text, 'old lesson');

  const bad = fixture('grp-drop-bad-');
  const badDir = join(bad.bank, 'groups/cds');
  writeFileSync(join(badDir, 'guide.md'), '# Guide\n\n- bad lesson\n');
  writeFileSync(join(badDir, 'cases.jsonl'), 'not valid json\n');
  const before = snapshotTree(badDir);
  const badEnv = envOf(bad.home, bad.bank);
  const res = spawnBank(['group', 'drop', 'bad lesson'], { env: badEnv, cwd: bad.repo });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /bank: group drop: /);
  assert.deepEqual(snapshotTree(badDir), before);
});
