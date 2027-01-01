import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accessSync, chmodSync, constants, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, statSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { SCRIPT, mkrepo, put, snapshotTree, spawnBank, tmp } from '../../testkit.ts';
import { runBank } from '../../testkit/cli.ts';
import { spawnProc } from '../../testkit/proc.ts';
import { cfg } from '../../infra/config.ts';
import { readOwnerMessages } from '../../entity/owner-messages.ts';
import { readEventsState } from '../../entity/owner-events.ts';
import { learnGroup } from './learn.ts';
import { parseModelSpec } from './learn-model.ts';

function fixture(prefix: string) {
  const base = tmp(prefix);
  const home = join(base, 'home'), bank = join(base, 'bank'), repo = mkrepo(prefix + 'repo');
  mkdirSync(home, { recursive: true });
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  return { base, home, bank, repo };
}
const envOf = (home: string, bank: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ ...process.env, HOME: home, MEMORY_BANK: bank, ...extra });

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

test('group usage and errors: usage without on/off/status, --group name, multi-group, no group', async () => {
  const { home, bank, repo } = fixture('grp-usage-');
  const env = envOf(home, bank);
  for (const args of [[], ['on'], ['off'], ['status']]) {
    const r = await runBank(['group', ...args], { env, cwd: repo });
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /^usage: bank group </);
    assert.doesNotMatch(r.stderr, /on\|off|status/);
    assert.match(r.stderr, /learn/);
  }
  const noText = await runBank(['group', 'inbox'], { env, cwd: repo });
  assert.equal(noText.status, 2);
  assert.match(noText.stderr, /^usage: bank group </);
  const noName = await runBank(['group', 'inbox', '--group'], { env, cwd: repo });
  assert.equal(noName.status, 2);
  assert.match(noName.stderr, /--group needs a name/);

  put(bank, 'groups/ops/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  const multi = await runBank(['group', 'inbox', 'text'], { env, cwd: repo });
  assert.equal(multi.status, 2);
  assert.match(multi.stderr, /belongs to several groups \(cds, ops\); pass --group <name>/);
  const outside = await runBank(['group', 'inbox', 'text'], { env, cwd: tmp('grp-outside-') });
  assert.equal(outside.status, 2);
  assert.match(outside.stderr, /no group for this directory; pass --group <name>/);
});

test('group inbox and drop store the text as given', async () => {
  const { home, bank, repo } = fixture('grp-as-given-');
  const env = envOf(home, bank);
  const text = 'use password="alpha beta", mail a@b.co, id 123456789012';
  put(bank, 'groups/cds/guide.md', `# Guide\n\n- ${text}\n`);
  for (const sub of ['inbox', 'drop']) {
    const r = await runBank(['group', sub, text], { env, cwd: repo });
    assert.equal(r.status, 0, r.stderr);
  }
  const row = (f: string) => JSON.parse(readFileSync(join(bank, 'groups/cds', f), 'utf8'));
  assert.equal(row('inbox.jsonl').text, text);
  assert.equal(row('cases.jsonl').rule, text);
  assert.equal(typeof row('cases.jsonl').date, 'string');
  assert.deepEqual(Object.keys(row('cases.jsonl')).sort(), ['date', 'rule']);
  assert.equal(readFileSync(join(bank, 'groups/cds/guide.md'), 'utf8'), '# Guide\n\n');
});

test('group inbox auto-captures available session and repo metadata without inventing missing fields', async () => {
  const { home, bank, repo } = fixture('grp-inbox-ctx-');
  const env = envOf(home, bank, { CLAUDE_SESSION_ID: 'ses-env-9' });
  const r = await runBank(['group', 'inbox', 'keep commits small'], { env, cwd: repo });
  assert.equal(r.status, 0, r.stderr);
  const row = JSON.parse(readFileSync(join(bank, 'groups/cds/inbox.jsonl'), 'utf8').trim());
  assert.equal(row.text, 'keep commits small');
  assert.equal(row.source, 'inbox');
  assert.equal(row.provenance, 'owner');
  assert.match(row.sourceEventId, /^inbox:/);
  assert.equal(row.session, 'ses-env-9');
  assert.equal(typeof row.repo, 'string');
  assert.ok(row.repo.length > 0);
  assert.equal(row.before, undefined);
  assert.equal(row.sourceLink, undefined);
});

test('group inbox links the owner message when the session is known and learn counts the linked pair once', async () => {
  const { home, bank, repo } = fixture('grp-inbox-link-');
  const now = Date.now();
  const projects = join(home, '.claude', 'projects', 'p');
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, 's.jsonl'), JSON.stringify({
    type: 'user',
    uuid: 'u1',
    sessionId: 'ses-link',
    timestamp: new Date(now - 5000).toISOString(),
    cwd: repo,
    message: { content: 'prefer small focused commits' },
  }) + '\n');
  put(bank, 'groups/cds/guide.md', '# Guide\n\n- older rule\n');
  put(bank, 'groups/cds/cases.jsonl', '');
  put(bank, 'me.md', '# How I work (me.md)\n\n- Keep replies short.\n');
  const env = envOf(home, bank, { CLAUDE_SESSION_ID: 'ses-link' });
  const r = await runBank(['group', 'inbox', 'keep commits small and focused'], { env, cwd: repo });
  assert.equal(r.status, 0, r.stderr);
  const row = JSON.parse(readFileSync(join(bank, 'groups/cds/inbox.jsonl'), 'utf8').trim());
  assert.deepEqual(row.sourceLink, { sourceId: 'claude:ses-link:u1', session: 'ses-link', sourceEventId: 'u1' });
  assert.match(row.sourceEventId, /^inbox:/);

  const scanModel = parseModelSpec(cfg('group_memory.learn_scan_model'), 'group_memory.learn_scan_model').model;
  let scanInput = '';
  let sortInput = '';
  const res = await learnGroup({
    name: 'cds',
    bank,
    nowMs: now + 1000,
    sinceMs: 0,
    reader: opts => readOwnerMessages({
      ...opts,
      claudeRoots: [join(home, '.claude', 'projects')],
      opencodeDb: join(home, 'none.db'),
      agyDirPath: join(home, 'none-agy'),
    }),
    ask: async req => {
      if (req.model === scanModel) {
        scanInput = req.input;
        return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'Linked lesson.', pages: [], repos: [] }), cost: 0 };
      }
      sortInput = req.input;
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['p1'] }],
          points: [{
            id: 'p1', kind: 'proposal', evidenceIds: [], reason: 'Prefer small commits.', op: 'add',
            target: 'guide', before: '', text: 'Prefer small focused commits.', section: 'Rules',
            answers: ['yes', 'yes', 'yes', 'yes'], title: 'Small commits', situation: 'Situation', rule: 'Rule',
            recommendation: 'accept',
          }],
          requests: [],
        }),
        cost: 0,
      };
    },
  });
  assert.equal(res.error, undefined);
  assert.ok(scanInput.includes('prefer small focused commits'), scanInput);
  assert.equal(scanInput.includes('keep commits small and focused'), false);
  assert.equal(sortInput.includes('keep commits small and focused'), false);
  assert.equal(readFileSync(join(bank, 'groups/cds/inbox.jsonl'), 'utf8').trim(), '');
  const state = readEventsState(bank);
  assert.equal(state.events['claude:ses-link:u1'].groups.cds.state, 'applied');
  const inboxKey = Object.keys(state.events).find(k => k.startsWith('inbox:ses-link:inbox:'));
  assert.ok(inboxKey);
  assert.equal(state.events[inboxKey].groups.cds.state, 'skipped');
});

test('group inbox writes no sourceLink when unrelated text shares a single long word and learn keeps the inbox line', async () => {
  const { home, bank, repo } = fixture('grp-inbox-one-word-');
  const now = Date.now();
  const projects = join(home, '.claude', 'projects', 'p');
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, 's.jsonl'), JSON.stringify({
    type: 'user',
    uuid: 'u1',
    sessionId: 'ses-commit',
    timestamp: new Date(now - 5000).toISOString(),
    cwd: repo,
    message: { content: 'prefer small focused commits' },
  }) + '\n');
  put(bank, 'groups/cds/guide.md', '# Guide\n');
  put(bank, 'groups/cds/cases.jsonl', '');
  put(bank, 'me.md', '# How I work (me.md)\n');
  const env = envOf(home, bank, { CLAUDE_SESSION_ID: 'ses-commit' });
  const r = await runBank(['group', 'inbox', 'keep commit messages short'], { env, cwd: repo });
  assert.equal(r.status, 0, r.stderr);
  const row = JSON.parse(readFileSync(join(bank, 'groups/cds/inbox.jsonl'), 'utf8').trim());
  assert.equal(row.sourceLink, undefined);

  const scanModel = parseModelSpec(cfg('group_memory.learn_scan_model'), 'group_memory.learn_scan_model').model;
  let sortInput = '';
  const res = await learnGroup({
    name: 'cds',
    bank,
    nowMs: now + 1000,
    sinceMs: 0,
    reader: opts => readOwnerMessages({
      ...opts,
      claudeRoots: [join(home, '.claude', 'projects')],
      opencodeDb: join(home, 'none.db'),
      agyDirPath: join(home, 'none-agy'),
    }),
    ask: async req => {
      if (req.model === scanModel) {
        const ids = [...req.input.matchAll(/^\{"id":"([^"]+)"/gm)].map(m => m[1]);
        return { text: ids.map(id => JSON.stringify({ id, result: 'skip', reason: '', pages: [], repos: [] })).join('\n'), cost: 0 };
      }
      sortInput = req.input;
      return { text: JSON.stringify({ events: [], points: [], requests: [] }), cost: 0 };
    },
  });
  assert.equal(res.error, undefined);
  assert.ok(sortInput.includes('keep commit messages short'), sortInput);
});

test('group inbox writes no sourceLink when the latest session message is unrelated to the inbox text', async () => {
  const { home, bank, repo } = fixture('grp-inbox-unrelated-');
  const projects = join(home, '.claude', 'projects', 'p');
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, 's.jsonl'), JSON.stringify({
    type: 'user',
    uuid: 'u1',
    sessionId: 'ses-blue',
    timestamp: new Date(Date.now() - 5000).toISOString(),
    cwd: repo,
    message: { content: 'use blue icons' },
  }) + '\n');
  const env = envOf(home, bank, { CLAUDE_SESSION_ID: 'ses-blue' });
  const r = await runBank(['group', 'inbox', 'Never delete tickets'], { env, cwd: repo });
  assert.equal(r.status, 0, r.stderr);
  const row = JSON.parse(readFileSync(join(bank, 'groups/cds/inbox.jsonl'), 'utf8').trim());
  assert.equal(row.sourceLink, undefined);
  assert.match(row.sourceEventId, /^inbox:/);
});

test('group inbox writes no sourceLink when the latest matching message is unclear', async () => {
  const { home, bank, repo } = fixture('grp-inbox-unclear-');
  const stamp = new Date(Date.now() - 5000).toISOString();
  const projects = join(home, '.claude', 'projects', 'p');
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, 's.jsonl'), [
    JSON.stringify({ type: 'user', uuid: 'a1', sessionId: 'ses-amb', timestamp: stamp, cwd: repo, message: { content: 'first owner words' } }),
    JSON.stringify({ type: 'user', uuid: 'a2', sessionId: 'ses-amb', timestamp: stamp, cwd: repo, message: { content: 'second owner words' } }),
  ].join('\n') + '\n');
  const env = envOf(home, bank, { CLAUDE_SESSION_ID: 'ses-amb' });
  const r = await runBank(['group', 'inbox', 'unclear words'], { env, cwd: repo });
  assert.equal(r.status, 0, r.stderr);
  const row = JSON.parse(readFileSync(join(bank, 'groups/cds/inbox.jsonl'), 'utf8').trim());
  assert.equal(row.sourceLink, undefined);
  assert.match(row.sourceEventId, /^inbox:/);
});

test('drop removes the line from guide.md and howto and records a dropped case; malformed cases leave files unchanged', async () => {
  const { home, bank, repo } = fixture('grp-drop-cli-');
  const groupDir = join(bank, 'groups/cds');
  mkdirSync(join(groupDir, 'howto'), { recursive: true });
  writeFileSync(join(groupDir, 'guide.md'), '# Guide\n\n- old lesson\n- keep me\n');
  writeFileSync(join(groupDir, 'howto/ops.md'), '# Ops\n\n- old lesson\n');
  const env = envOf(home, bank);
  const drop = await runBank(['group', 'drop', 'old lesson'], { env, cwd: repo });
  assert.equal(drop.status, 0, drop.stderr);
  assert.equal(drop.stdout.trim(), 'dropped: removed 2 line(s) from cds');
  assert.equal(readFileSync(join(groupDir, 'guide.md'), 'utf8'), '# Guide\n\n- keep me\n');
  assert.equal(readFileSync(join(groupDir, 'howto/ops.md'), 'utf8'), '# Ops\n\n');
  const casesRaw = readFileSync(join(groupDir, 'cases.jsonl'), 'utf8').trim().split('\n');
  const lastCase = casesRaw.at(-1);
  assert.ok(lastCase);
  const entry = JSON.parse(lastCase);
  assert.equal(entry.rule, 'old lesson');
  assert.deepEqual(Object.keys(entry).sort(), ['date', 'rule']);

  const bad = fixture('grp-drop-bad-');
  const badDir = join(bad.bank, 'groups/cds');
  writeFileSync(join(badDir, 'guide.md'), '# Guide\n\n- bad lesson\n');
  writeFileSync(join(badDir, 'cases.jsonl'), 'not valid json\n');
  const before = snapshotTree(badDir);
  const badEnv = envOf(bad.home, bad.bank);
  const res = await runBank(['group', 'drop', 'bad lesson'], { env: badEnv, cwd: bad.repo });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /bank: group drop: /);
  assert.deepEqual(snapshotTree(badDir), before);
});

function assertInboxRejected(res: { status: number | null; stderr: string }, inbox: string, reason: RegExp) {
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /^bank: group inbox: /);
  assert.equal((res.stderr.match(/bank: group inbox/g) || []).length, 1, res.stderr);
  assert.ok(res.stderr.includes(inbox), res.stderr);
  assert.match(res.stderr, reason);
}

test('group inbox rejects malformed or unreadable inbox and leaves it byte-identical; missing trailing newline gets a separator', async (t) => {
  const bad = fixture('grp-inbox-bad-');
  const badEnv = envOf(bad.home, bad.bank);
  const badInbox = join(bad.bank, 'groups/cds/inbox.jsonl');
  writeFileSync(badInbox, 'bad-json');
  const badBefore = readFileSync(badInbox, 'utf8');
  const br = await runBank(['group', 'inbox', '--group', 'cds', 'NEW_ENTRY'], { env: badEnv, cwd: bad.repo });
  assertInboxRejected(br, badInbox, /JSON/);
  assert.equal(readFileSync(badInbox, 'utf8'), badBefore);

  const good = JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'existing' });
  for (const [label, badLine, reason] of [
    ['json', 'not json', /JSON/],
    ['shape', JSON.stringify({ at: '2026-12-23T19:00:00.000Z' }), /malformed line/],
  ] as Array<[string, string, RegExp]>) {
    const mixed = fixture(`grp-inbox-mixed-${label}-`);
    const mixedEnv = envOf(mixed.home, mixed.bank);
    const mixedInbox = join(mixed.bank, 'groups/cds/inbox.jsonl');
    writeFileSync(mixedInbox, good + '\n' + badLine + '\n');
    const mixedBefore = readFileSync(mixedInbox, 'utf8');
    const mr = await runBank(['group', 'inbox', '--group', 'cds', 'NEW_ENTRY'], { env: mixedEnv, cwd: mixed.repo });
    assertInboxRejected(mr, mixedInbox, reason);
    assert.equal(readFileSync(mixedInbox, 'utf8'), mixedBefore);
  }

  const ro = fixture('grp-inbox-ro-');
  const roEnv = envOf(ro.home, ro.bank);
  const roInbox = join(ro.bank, 'groups/cds/inbox.jsonl');
  writeFileSync(roInbox, JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'previous' }) + '\n');
  const roBefore = readFileSync(roInbox, 'utf8');
  chmodSync(roInbox, 0o200);
  try {
    let readable = true;
    try { readFileSync(roInbox); } catch { readable = false; }
    if (readable) {
      chmodSync(roInbox, 0o644);
      t.skip('file mode does not deny read');
      return;
    }
    const rr = await runBank(['group', 'inbox', '--group', 'cds', 'NEW_ENTRY'], { env: roEnv, cwd: ro.repo });
    chmodSync(roInbox, 0o644);
    assertInboxRejected(rr, roInbox, /EACCES/);
    assert.equal(readFileSync(roInbox, 'utf8'), roBefore);
  } finally {
    chmodSync(roInbox, 0o644);
  }

  const nl = fixture('grp-inbox-nonl-');
  const nlEnv = envOf(nl.home, nl.bank);
  const nlInbox = join(nl.bank, 'groups/cds/inbox.jsonl');
  const existing = JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'existing' });
  writeFileSync(nlInbox, existing);
  const ok = await runBank(['group', 'inbox', '--group', 'cds', 'NEW_ENTRY'], { env: nlEnv, cwd: nl.repo });
  assert.equal(ok.status, 0, ok.stderr);
  const raw = readFileSync(nlInbox, 'utf8');
  assert.ok(raw.startsWith(existing + '\n'), JSON.stringify(raw));
  const lines = raw.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].text, 'existing');
  assert.equal(lines[1].text, 'NEW_ENTRY');
});

test('group drop rejects unreadable cases.jsonl and leaves cases and guide unchanged', async (t) => {
  const { home, bank, repo } = fixture('grp-drop-cases-');
  const dir = join(bank, 'groups/cds');
  const guideRaw = '# Guide\n\n- target lesson\n';
  writeFileSync(join(dir, 'guide.md'), guideRaw);
  const casesFile = join(dir, 'cases.jsonl');
  const casesRaw = JSON.stringify({ rule: 'old', date: '2026-12-20T00:00:00.000Z' }) + '\n';
  writeFileSync(casesFile, casesRaw);
  chmodSync(casesFile, 0o000);
  try {
    let readable = true;
    try { readFileSync(casesFile); } catch { readable = false; }
    if (readable) {
      chmodSync(casesFile, 0o644);
      t.skip('file mode does not deny read');
      return;
    }
    const r = await runBank(['group', 'drop', 'target lesson'], { env: envOf(home, bank), cwd: repo });
    chmodSync(casesFile, 0o644);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^bank: group drop: /);
    assert.equal(readFileSync(casesFile, 'utf8'), casesRaw);
    assert.equal(readFileSync(join(dir, 'guide.md'), 'utf8'), guideRaw);
  } finally {
    chmodSync(casesFile, 0o644);
  }
});

test('group drop rejects unreadable howto or guide before any write and leaves guide, howto and cases unchanged', async (t) => {
  const guideRaw = '# Guide\n\n- target lesson\n- keep guide\n';
  const howtoRaw = '# Ops\n\n- target lesson\n- keep howto\n';
  for (const [prefix, targetRel] of [['grp-drop-howto-ro-', 'howto/ops.md'], ['grp-drop-guide-ro-', 'guide.md']]) {
    const { home, bank, repo } = fixture(prefix);
    const dir = join(bank, 'groups/cds');
    mkdirSync(join(dir, 'howto'), { recursive: true });
    writeFileSync(join(dir, 'guide.md'), guideRaw);
    writeFileSync(join(dir, 'howto/ops.md'), howtoRaw);
    const target = join(dir, targetRel);
    chmodSync(target, 0o000);
    try {
      let readable = true;
      try { readFileSync(target); } catch { readable = false; }
      if (readable) {
        chmodSync(target, 0o644);
        t.skip('file mode does not deny read');
        return;
      }
      const r = await runBank(['group', 'drop', '--group', 'cds', 'target lesson'], { env: envOf(home, bank), cwd: repo });
      chmodSync(target, 0o644);
      assert.equal(r.status, 1, `${targetRel}: ${r.stderr}`);
      assert.match(r.stderr, new RegExp(`^bank: group drop: .*${targetRel.replaceAll('.', '\\.')}`));
      assert.equal(readFileSync(join(dir, 'guide.md'), 'utf8'), guideRaw);
      assert.equal(readFileSync(join(dir, 'howto/ops.md'), 'utf8'), howtoRaw);
      assert.equal(existsSync(join(dir, 'cases.jsonl')), false);
    } finally {
      chmodSync(target, 0o644);
    }
  }
});

test('group drop changes nothing when the group dir or howto dir refuses writes', async (t) => {
  for (const [prefix, lockedRel, guideLine] of [
    ['grp-drop-dir-ro-', '.', 'target lesson'],
    ['grp-drop-dir-ro-howto-only-', '.', 'other lesson'],
    ['grp-drop-howtodir-ro-', 'howto', 'target lesson'],
  ]) {
    const { home, bank, repo } = fixture(prefix);
    const dir = join(bank, 'groups/cds');
    mkdirSync(join(dir, 'howto'), { recursive: true });
    writeFileSync(join(dir, 'guide.md'), `# Guide\n\n- ${guideLine}\n- keep guide\n`);
    writeFileSync(join(dir, 'howto/x.md'), '# X\n\n- target lesson\n- keep howto\n');
    writeFileSync(join(dir, 'cases.jsonl'), JSON.stringify({ rule: 'old', date: '2026-12-20T00:00:00.000Z' }) + '\n');
    const before = snapshotTree(dir);
    const locked = join(dir, lockedRel);
    chmodSync(locked, 0o500);
    try {
      let writable = true;
      try { accessSync(locked, constants.W_OK); } catch { writable = false; }
      if (writable) {
        t.skip('dir mode does not deny write');
        return;
      }
      const r = await runBank(['group', 'drop', 'target lesson'], { env: envOf(home, bank), cwd: repo });
      assert.equal(r.status, 1, `${prefix}: ${r.stderr}`);
      assert.match(r.stderr, /^bank: group drop: /);
      assert.deepEqual(snapshotTree(dir), before, prefix);
    } finally {
      chmodSync(locked, 0o755);
    }
  }
});

test('group drop rejects a cases.jsonl row that is not a case and leaves guide, howto and cases unchanged', async () => {
  const { home, bank, repo } = fixture('grp-drop-shape-');
  const dir = join(bank, 'groups/cds');
  mkdirSync(join(dir, 'howto'), { recursive: true });
  writeFileSync(join(dir, 'guide.md'), '# Guide\n\n- target lesson\n');
  writeFileSync(join(dir, 'howto/ops.md'), '# Ops\n\n- target lesson\n');
  const valid = JSON.stringify({ rule: 'old', date: '2026-12-20T00:00:00.000Z' });
  const bad: Array<[string, RegExp]> = [
    ['{}', /malformed/],
    ['{"text":1,"lesson":"old"}', /malformed/],
    ['{"text":"old","lesson":["old"]}', /malformed/],
    ['null', /malformed/],
    ['[]', /malformed/],
    ['"old"', /malformed/],
  ];
  for (const [row, expected] of bad) {
    writeFileSync(join(dir, 'cases.jsonl'), `${valid}\n${row}\n`);
    const before = snapshotTree(dir);
    const r = await runBank(['group', 'drop', 'target lesson'], { env: envOf(home, bank), cwd: repo });
    assert.equal(r.status, 1, `${row}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, expected, row);
    assert.deepEqual(snapshotTree(dir), before, row);
  }
  const legacyActive = JSON.stringify({ at: '2026-12-20T00:00:00.000Z', text: 'old', lesson: 'old', count: 1, status: 'active' });
  writeFileSync(join(dir, 'cases.jsonl'), `${valid}\n${legacyActive}\n`);
  const ok = await runBank(['group', 'drop', 'target lesson'], { env: envOf(home, bank), cwd: repo });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), 'dropped: removed 2 line(s) from cds');
  const afterLines = readFileSync(join(dir, 'cases.jsonl'), 'utf8').trim().split('\n');
  assert.equal(afterLines.includes(legacyActive), true);
  assert.equal(afterLines.includes(valid), true);
  assert.equal(afterLines.some(l => l.includes('"rule":"target lesson"')), true);
});

test('group drop keeps the mode of every file it replaces', async () => {
  const { home, bank, repo } = fixture('grp-drop-mode-');
  const dir = join(bank, 'groups/cds');
  mkdirSync(join(dir, 'howto'), { recursive: true });
  writeFileSync(join(dir, 'guide.md'), '# Guide\n\n- target lesson\n');
  writeFileSync(join(dir, 'howto/ops.md'), '# Ops\n\n- target lesson\n');
  writeFileSync(join(dir, 'cases.jsonl'), JSON.stringify({ rule: 'old', date: '2026-01-01T00:00:00.000Z' }) + '\n');
  const files = ['guide.md', 'howto/ops.md', 'cases.jsonl'];
  const env = envOf(home, bank);
  for (const [mode, lesson] of [[0o600, 'target lesson'], [0o666, 'second lesson']] as [number, string][]) {
    for (const f of files.slice(0, 2)) writeFileSync(join(dir, f), `# T\n\n- ${lesson}\n`);
    for (const f of files) chmodSync(join(dir, f), mode);
    const r = await runBank(['group', 'drop', lesson], { env, cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'dropped: removed 2 line(s) from cds');
    assert.match(readFileSync(join(dir, 'cases.jsonl'), 'utf8'), new RegExp(lesson));
    for (const f of files) assert.equal(statSync(join(dir, f)).mode & 0o7777, mode, `${f} ${mode.toString(8)}`);
  }
});

test('group drop refuses a target that is not a regular file and changes nothing', async t => {
  const guideRaw = '# Guide\n\n- target lesson\n';
  const howtoRaw = '# Ops\n\n- target lesson\n';
  const caseRaw = JSON.stringify({ rule: 'old', date: '2026-01-01T00:00:00.000Z' }) + '\n';
  for (const rel of ['cases.jsonl', 'guide.md', 'howto/ops.md']) {
    for (const kind of ['broken symlink', 'live symlink', 'directory']) {
      const label = `${rel} ${kind}`;
      const { base, home, bank, repo } = fixture('grp-drop-irregular-');
      const dir = join(bank, 'groups/cds');
      mkdirSync(join(dir, 'howto'), { recursive: true });
      const raw: Record<string, string> = { 'guide.md': guideRaw, 'howto/ops.md': howtoRaw, 'cases.jsonl': caseRaw };
      for (const [f, text] of Object.entries(raw)) if (f !== rel) writeFileSync(join(dir, f), text);
      const path = join(dir, rel), linkTarget = join(base, 'link-target');
      if (kind === 'directory') mkdirSync(path);
      else {
        if (kind === 'live symlink') writeFileSync(linkTarget, raw[rel]);
        try { symlinkSync(linkTarget, path); }
        catch (e) { t.skip(`cannot create a symlink: ${(e as Error).message}`); return; }
      }
      const before = snapshotTree(dir);
      const r = await runBank(['group', 'drop', 'target lesson'], { env: envOf(home, bank), cwd: repo });
      assert.equal(r.status, 1, `${label}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, new RegExp(`^bank: group drop: .*${rel.replaceAll('.', '\\.')}: not a regular file`), label);
      assert.deepEqual(snapshotTree(dir), before, label);
      if (kind === 'directory') continue;
      assert.ok(lstatSync(path).isSymbolicLink(), label);
      assert.equal(readlinkSync(path), linkTarget, label);
      if (kind === 'live symlink') assert.equal(readFileSync(linkTarget, 'utf8'), raw[rel], label);
      else assert.equal(existsSync(linkTarget), false, label);
    }
  }
});

test('group drop refuses a howto that is a symlink or not a directory and changes nothing', async t => {
  for (const kind of ['broken symlink', 'live symlink', 'file']) {
    const { base, home, bank, repo } = fixture('grp-drop-howto-link-');
    const dir = join(bank, 'groups/cds');
    put(bank, 'groups/cds/guide.md', '# Guide\n\n- target lesson\n');
    put(bank, 'groups/cds/cases.jsonl', JSON.stringify({ rule: 'old', date: '2026-01-01T00:00:00.000Z' }) + '\n');
    const howto = join(dir, 'howto'), outside = join(base, 'outside');
    if (kind === 'file') writeFileSync(howto, '- target lesson\n');
    else {
      if (kind === 'live symlink') put(outside, 'ops.md', '# Ops\n\n- target lesson\n');
      try { symlinkSync(outside, howto); }
      catch (e) { t.skip(`cannot create a symlink: ${(e as Error).message}`); return; }
    }
    const before = snapshotTree(dir);
    const r = await runBank(['group', 'drop', 'target lesson'], { env: envOf(home, bank), cwd: repo });
    assert.equal(r.status, 1, `${kind}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /^bank: group drop: .*howto: not a directory/, kind);
    assert.deepEqual(snapshotTree(dir), before, kind);
    if (kind === 'file') continue;
    assert.equal(readlinkSync(howto), outside, kind);
    if (kind === 'broken symlink') assert.equal(existsSync(outside), false, kind);
    else {
      assert.deepEqual(readdirSync(outside), ['ops.md'], kind);
      assert.equal(readFileSync(join(outside, 'ops.md'), 'utf8'), '# Ops\n\n- target lesson\n', kind);
    }
  }
});

test('group drop refuses a guide or howto file that is not valid UTF-8 and changes nothing', async () => {
  const files = ['guide.md', 'howto/ops.md', 'cases.jsonl'];
  for (const rel of ['guide.md', 'howto/ops.md']) {
    const { home, bank, repo } = fixture('grp-drop-utf8-');
    const dir = join(bank, 'groups/cds');
    put(bank, 'groups/cds/guide.md', '# Guide\n\n- target lesson\n');
    put(bank, 'groups/cds/howto/ops.md', '# Ops\n\n- target lesson\n');
    put(bank, 'groups/cds/cases.jsonl', JSON.stringify({ rule: 'old', date: '2026-01-01T00:00:00.000Z' }) + '\n');
    writeFileSync(join(dir, rel), Buffer.from('# T \xff\xfe\n\n- target lesson\n', 'latin1'));
    const names = readdirSync(dir, { recursive: true }).sort();
    const bytes = files.map(f => readFileSync(join(dir, f)));
    const r = await runBank(['group', 'drop', 'target lesson'], { env: envOf(home, bank), cwd: repo });
    assert.equal(r.status, 1, `${rel}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, new RegExp(`^bank: group drop: .*${rel.replaceAll('.', '\\.')}: not valid UTF-8`), rel);
    assert.deepEqual(files.map(f => readFileSync(join(dir, f))), bytes, rel);
    assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), names, rel);
  }
});
