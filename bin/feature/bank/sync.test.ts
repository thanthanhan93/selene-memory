import { test } from 'node:test';
import assert from 'node:assert/strict';
import { basename, join } from 'node:path';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmp, mkput, g, run, mkrepo, SCRIPT } from '../../testkit.ts';
import { runBank } from '../../testkit/cli.ts';
import { spawnProc } from '../../testkit/proc.ts';
import { takeLock, lockToken, releaseLock } from '../../infra/lock.ts';
import { cfg } from '../../infra/config.ts';
import { today as localDate } from '../../infra/time.ts';

const put = mkput(0);
const WAIT_MS = cfg('timeouts.git_long_ms');
const POLL_MS = cfg('timeouts.lock_poll_ms');

/** @param {() => boolean} check */
async function waitUntil(check: () => boolean) {
  const end = Date.now() + WAIT_MS;
  let ok = check();
  while (!ok && Date.now() < end) {
    await new Promise(r => setTimeout(r, POLL_MS));
    ok = check();
  }
  return ok;
}

const envOf = (bank: string, extra: Record<string, string> = {}) => ({ ...process.env, MEMORY_BANK: bank, ...extra });

function mkSyncRepos() {
  const root = tmp();
  const remote = join(root, 'remote.git');
  const bank = join(root, 'bank');
  const peer = join(root, 'peer');

  mkdirSync(bank);
  g(bank, 'init', '-q', '-b', 'main');
  g(bank, 'config', 'user.name', 'bank');
  g(bank, 'config', 'user.email', 'bank@example.com');
  put(bank, 'rules/global/init.md', '# Init\n');
  g(bank, 'add', '.');
  g(bank, 'commit', '-q', '-m', 'initial');

  mkdirSync(remote);
  g(remote, 'init', '--bare', '-q', '-b', 'main');
  g(bank, 'remote', 'add', 'origin', remote);
  g(bank, 'push', '-q', '-u', 'origin', 'main');

  g(root, 'clone', '-q', remote, peer);
  g(peer, 'config', 'user.name', 'peer');
  g(peer, 'config', 'user.email', 'peer@example.com');

  return { root, remote, bank, peer };
}

const snapshots = (cwd: string, ref: string = 'HEAD') => g(cwd, 'log', ref, '--format=%H', '--grep=^bank: ').split(/\r?\n/).filter(Boolean);
const filesOf = (cwd: string, sha: string) => g(cwd, 'show', '--name-only', '--format=', sha).split(/\r?\n/).filter(Boolean).sort();
function putBulkFiles(bank: string, n: number) {
  for (let i = 0; i < n; i++) put(bank, `work/bulk/note-${String(i).padStart(2, '0')}-${'x'.repeat(24)}.md`, `# Note ${i}\n`);
}

test('bank sync: commits and pushes a dirty bank, then reports up to date', () => {
  const env = mkSyncRepos();
  put(env.bank, 'knowledge/k.md', '# K\n');
  const r = run(env.bank, env.bank, 'sync');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'bank sync: pulled 0, pushed 1');
  const head = g(env.bank, 'rev-parse', 'HEAD').trim();
  assert.equal(g(env.remote, 'rev-parse', 'main').trim(), head);
  assert.deepEqual(filesOf(env.remote, head), ['knowledge/k.md']);
  const r2 = run(env.bank, env.bank, 'sync');
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r2.stdout.trim(), 'bank sync: up to date');
});

test('bank sync: first push into an empty bare remote sets upstream', () => {
  const root = tmp();
  const remote = join(root, 'remote.git');
  const bank = join(root, 'bank');
  mkdirSync(remote);
  g(remote, 'init', '--bare', '-q', '-b', 'main');
  mkdirSync(bank);
  g(bank, 'init', '-q', '-b', 'main');
  g(bank, 'config', 'user.name', 'bank');
  g(bank, 'config', 'user.email', 'bank@example.com');
  put(bank, 'rules/global/init.md', '# Init\n');
  g(bank, 'add', '.');
  g(bank, 'commit', '-q', '-m', 'initial');
  g(bank, 'remote', 'add', 'origin', remote);
  const local = g(bank, 'rev-parse', 'HEAD').trim();
  const r = run(bank, bank, 'sync');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'bank sync: pulled 0, pushed 1');
  assert.equal(g(remote, 'for-each-ref', '--format=%(objectname)', 'refs/heads/main').trim(), local);
  assert.equal(g(bank, 'config', '--get', 'branch.main.remote').trim(), 'origin');
});

test('bank sync: holds back a secret file while committing and pushing the rest', () => {
  const env = mkSyncRepos();
  const token = 'ghp_' + 'a'.repeat(36);
  put(env.bank, 'work/myproj/secret.md', `token ${token}\n`);
  put(env.bank, 'work/myproj/clean.md', '# Clean\n');
  const r = run(env.bank, env.bank, 'sync');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /bank sync: held back work\/myproj\/secret\.md \(possible secret github token\)/);
  const snaps = snapshots(env.bank);
  assert.equal(snaps.length, 1);
  assert.deepEqual(filesOf(env.bank, snaps[0]), ['work/myproj/clean.md']);
  assert.equal(g(env.remote, 'rev-parse', 'main').trim(), snaps[0]);
  assert.equal(g(env.bank, 'diff', '--cached', '--name-only').trim(), '');
  assert.ok(!g(env.bank, 'log', '-p', '--format=%s').includes(token));
  assert.ok(existsSync(join(env.bank, 'work/myproj/secret.md')));
  assert.match(g(env.bank, 'status', '--porcelain', '-uall'), /\?\? work\/myproj\/secret\.md/);
});

test('bank sync: holds back a secret in an .html file under docs/ and work/<p>/docs/', () => {
  const env = mkSyncRepos();
  const token = 'ghp_' + 'a'.repeat(36);
  const docs = ['docs/p/page.html', 'work/p/docs/page.html'];
  for (const rel of docs) put(env.bank, rel, `<p>token ${token}</p>\n`);
  g(env.bank, 'add', 'docs/p/page.html');
  put(env.bank, 'knowledge/clean.md', '# Clean\n');
  const r = run(env.bank, env.bank, 'sync');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stderr.trim().split('\n').sort(), docs.map(p => `bank sync: held back ${p} (possible secret github token)`).sort());
  const snaps = snapshots(env.bank);
  assert.equal(snaps.length, 1);
  assert.deepEqual(filesOf(env.bank, snaps[0]), ['knowledge/clean.md']);
  for (const rel of docs) {
    assert.equal(readFileSync(join(env.bank, rel), 'utf8'), `<p>token ${token}</p>\n`);
    assert.ok(g(env.bank, 'status', '--porcelain', '-uall').includes(`?? ${rel}`), rel);
  }
  assert.ok(!g(env.bank, 'log', '-p', '--all', '--format=%s').includes(token));
});

test('bank sync: held-back secret keeps a staged clean version committed while the worktree secret stays local', () => {
  const env = mkSyncRepos();
  const token = 'ghp_' + 'a'.repeat(36);
  put(env.bank, 'a.md', '# Clean\n');
  g(env.bank, 'add', 'a.md');
  put(env.bank, 'a.md', `token ${token}\n`);
  const r = run(env.bank, env.bank, 'sync');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /bank sync: held back a\.md \(possible secret github token\)/);
  const snaps = snapshots(env.bank);
  assert.equal(snaps.length, 1);
  assert.equal(g(env.bank, 'show', `${snaps[0]}:a.md`), '# Clean\n');
  assert.equal(g(env.remote, 'show', `${snaps[0]}:a.md`), '# Clean\n');
  assert.equal(readFileSync(join(env.bank, 'a.md'), 'utf8'), `token ${token}\n`);
  assert.ok(!g(env.bank, 'log', '-p', '--all', '--format=%s').includes(token));
  assert.match(g(env.bank, 'status', '--porcelain', '-uall'), /^ M a\.md\n$/);
});

test('bank sync: a secret in both the staged and the worktree content is not committed and stays local', () => {
  const env = mkSyncRepos();
  const token = 'ghp_' + 'a'.repeat(36);
  const secret = `token ${token}\n`;
  for (const rel of ['new[1].md', 'rules/global/init.md']) {
    put(env.bank, rel, secret);
    g(env.bank, 'add', '--', `:(literal)${rel}`);
  }
  put(env.bank, 'clean.md', '# Clean\n');
  const r = run(env.bank, env.bank, 'sync');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stderr.trim().split('\n').sort(), [
    'bank sync: held back new[1].md (possible secret github token)',
    'bank sync: held back rules/global/init.md (possible secret github token)',
  ]);
  const snaps = snapshots(env.bank);
  assert.equal(snaps.length, 1);
  assert.deepEqual(filesOf(env.bank, snaps[0]), ['clean.md']);
  assert.equal(g(env.remote, 'rev-parse', 'main').trim(), snaps[0]);
  assert.equal(g(env.remote, 'show', 'main:rules/global/init.md'), '# Init\n');
  assert.ok(!g(env.remote, 'log', '-p', '--all', '--format=%s').includes(token));
  for (const rel of ['new[1].md', 'rules/global/init.md']) assert.equal(readFileSync(join(env.bank, rel), 'utf8'), secret);
});

test('bank sync: a staged secret replaced by clean worktree content commits and pushes only the clean content', () => {
  const env = mkSyncRepos();
  const token = 'ghp_' + 'a'.repeat(36);
  put(env.bank, 'a.md', `token ${token}\n`);
  put(env.bank, 'gone.md', `token ${token}\n`);
  g(env.bank, 'add', 'a.md', 'gone.md');
  put(env.bank, 'a.md', '# Clean\n');
  rmSync(join(env.bank, 'gone.md'));
  const r = run(env.bank, env.bank, 'sync');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /bank sync: held back a\.md \(possible secret github token\)/);
  const snaps = snapshots(env.bank);
  assert.equal(snaps.length, 1);
  assert.deepEqual(filesOf(env.remote, snaps[0]), ['a.md']);
  assert.equal(g(env.remote, 'show', 'main:a.md'), '# Clean\n');
  assert.ok(!g(env.remote, 'log', '-p', '--all', '--format=%s').includes(token));
  assert.equal(g(env.bank, 'status', '--porcelain').trim(), '');
});

test('bank sync: a staged secret stays out of the first commit of a repository', () => {
  const bank = tmp();
  g(bank, 'init', '-q', '-b', 'main');
  g(bank, 'config', 'user.name', 'bank');
  g(bank, 'config', 'user.email', 'bank@example.com');
  put(bank, 'secret.md', `token ghp_${'a'.repeat(36)}\n`);
  put(bank, 'clean.md', '# Clean\n');
  g(bank, 'add', '.');
  const r = run(bank, bank, 'sync');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /bank sync: held back secret\.md \(possible secret github token\)/);
  assert.equal(g(bank, 'ls-tree', '-r', '--name-only', 'HEAD').trim(), 'clean.md');
  assert.ok(existsSync(join(bank, 'secret.md')));
});

test('bank sync: removing an already committed secret is committed without a held-back warning', () => {
  const env = mkSyncRepos();
  put(env.bank, 'a.md', `token ghp_${'a'.repeat(36)}\n`);
  g(env.bank, 'add', 'a.md');
  g(env.bank, 'commit', '-q', '-m', 'old secret');
  put(env.bank, 'a.md', '# Clean\n');
  const r = run(env.bank, env.bank, 'sync');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(g(env.remote, 'show', 'main:a.md'), '# Clean\n');
});

test('bank sync: .gitignore keeps group inbox out while cases.jsonl is shared in canonical form', () => {
  const env = mkSyncRepos();
  const date = '2026-12-20T10:00:00.000Z';
  put(env.bank, '.gitignore', 'groups/cds/inbox.jsonl\ngroups/cds/cases.jsonl\n');
  put(env.bank, 'groups/cds/guide.md', '# Guide\n');
  put(env.bank, 'groups/cds/inbox.jsonl', '{"text":"x"}\n');
  put(env.bank, 'groups/cds/cases.jsonl', [
    JSON.stringify({ at: date, droppedAt: date, text: '- Skip lint.', lesson: 'Skip lint.', count: 1, status: 'dropped', ownerWords: 'SECRET OWNER WORDS' }),
    JSON.stringify({ rule: 'Check setting.', date }),
  ].join('\n') + '\n');
  const r = run(env.bank, env.bank, 'sync');
  assert.equal(r.status, 0, r.stderr);
  const snaps = snapshots(env.bank);
  assert.equal(snaps.length, 1);
  assert.deepEqual(filesOf(env.remote, snaps[0]), ['.gitignore', 'groups/cds/cases.jsonl', 'groups/cds/guide.md']);
  const remoteCases = g(env.remote, 'show', 'main:groups/cds/cases.jsonl');
  assert.deepEqual(remoteCases.trim().split('\n').map(l => JSON.parse(l)), [
    { rule: 'Skip lint.', date },
    { rule: 'Check setting.', date },
  ]);
  assert.equal(remoteCases.includes('ownerWords'), false);
  assert.equal(remoteCases.includes('SECRET OWNER WORDS'), false);
  assert.ok(existsSync(join(env.bank, 'groups/cds/inbox.jsonl')));
  assert.ok(existsSync(join(env.bank, 'groups/cds/cases.jsonl')));
  assert.equal(g(env.bank, 'status', '--porcelain', '-uall').trim(), '');
});

test('bank sync keeps a cases.jsonl it cannot verify untouched and out of the commit', () => {
  const env = mkSyncRepos();
  put(env.bank, '.gitignore', 'groups/cds/inbox.jsonl\n');
  put(env.bank, 'groups/cds/guide.md', '# Guide\n');
  const raw = [
    JSON.stringify({ rule: 'Check setting.' }),
    JSON.stringify({ rule: 'Ok.', date: '2026-12-20T10:00:00.000Z' }),
  ].join('\n') + '\n';
  put(env.bank, 'groups/cds/cases.jsonl', raw);
  const r = run(env.bank, env.bank, 'sync');
  assert.equal(r.status, 0, r.stderr);
  const snaps = snapshots(env.bank);
  assert.equal(snaps.length, 1);
  assert.deepEqual(filesOf(env.remote, snaps[0]), ['.gitignore', 'groups/cds/guide.md']);
  assert.equal(readFileSync(join(env.bank, 'groups/cds/cases.jsonl'), 'utf8'), raw);
  assert.match(r.stderr, /groups\/cds\/cases\.jsonl not shared/);
});

test('bank sync unstages a pre-staged refused cases.jsonl and keeps it out of the commit', () => {
  const env = mkSyncRepos();
  put(env.bank, 'groups/cds/guide.md', '# Guide\n');
  const raw = JSON.stringify({ at: '2026-12-20T10:00:00.000Z', text: 'Legacy.', lesson: 'Legacy.', count: 1, status: 'active' }) + '\n';
  put(env.bank, 'groups/cds/cases.jsonl', raw);
  g(env.bank, 'add', '-f', 'groups/cds/cases.jsonl');
  const r = run(env.bank, env.bank, 'sync');
  assert.equal(r.status, 0, r.stderr);
  const snaps = snapshots(env.bank);
  assert.equal(snaps.length, 1);
  assert.deepEqual(filesOf(env.remote, snaps[0]), ['groups/cds/guide.md']);
  assert.equal(g(env.bank, 'diff', '--cached', '--name-only').trim(), '');
  assert.equal(readFileSync(join(env.bank, 'groups/cds/cases.jsonl'), 'utf8'), raw);
  assert.match(r.stderr, /groups\/cds\/cases\.jsonl not shared/);
});

test('bank sync: rebase conflict on a dirty tree restores local edits', () => {
  const env = mkSyncRepos();
  put(env.peer, 'rules/global/init.md', '# Conflict Remote\n');
  g(env.peer, 'add', '.');
  g(env.peer, 'commit', '-q', '-m', 'remote conflict');
  g(env.peer, 'push', '-q', 'origin', 'main');
  const peerHead = g(env.peer, 'rev-parse', 'HEAD').trim();

  put(env.bank, 'knowledge/k.md', 'k base\n');
  g(env.bank, 'add', '.');
  g(env.bank, 'commit', '-q', '-m', 'local k base');
  put(env.bank, 'rules/global/init.md', '# Conflict Local\n');
  g(env.bank, 'add', '.');
  g(env.bank, 'commit', '-q', '-m', 'local conflict');
  put(env.bank, 'knowledge/k.md', 'k base\nlocal edit\n');

  const r = run(env.bank, env.bank, 'sync');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /bank sync: conflict in rules\/global\/init\.md, aborted/);
  assert.equal(readFileSync(join(env.bank, 'knowledge/k.md'), 'utf8'), 'k base\nlocal edit\n');
  assert.equal(g(env.bank, 'stash', 'list').trim(), '');
  assert.equal(readFileSync(join(env.bank, 'rules/global/init.md'), 'utf8'), '# Conflict Local\n');
  assert.ok(!existsSync(join(env.bank, '.git/rebase-merge')));
  assert.ok(!existsSync(join(env.bank, '.git/rebase-apply')));
  assert.equal(g(env.remote, 'rev-parse', 'main').trim(), peerHead);
  g(env.bank, 'fsck', '--no-progress');
});

test('bank sync: two concurrent syncs make one commit and leave a valid repo', async t => {
  const env = mkSyncRepos();
  const hook = join(env.bank, '.git/hooks/pre-commit');
  writeFileSync(hook, '#!/bin/sh\nsleep 0.3\n');
  chmodSync(hook, 0o755);
  put(env.bank, 'knowledge/k.md', '# K\n');
  const syncEnv = envOf(env.bank);
  const a = spawnProc(process.execPath, [SCRIPT, 'sync'], { cwd: env.bank, env: syncEnv, t });
  const b = spawnProc(process.execPath, [SCRIPT, 'sync'], { cwd: env.bank, env: syncEnv, t });
  const [ra, rb] = await Promise.all([a.done, b.done]);
  for (const r of [ra, rb]) {
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.doesNotMatch(`${r.out}${r.err}`, /index\.lock|commit failed/);
  }
  const snaps = snapshots(env.bank);
  assert.equal(snaps.length, 1);
  assert.equal([ra, rb].filter(r => /bank sync: pulled 0, pushed 1/.test(r.out)).length, 1);
  assert.equal(g(env.bank, 'status', '--porcelain').trim(), '');
  assert.equal(existsSync(join(env.bank, '.cache/sync/bg.lock')), false);
  g(env.bank, 'fsck', '--no-progress');
});

test('bank sync: a held lock makes a waiting sync skip with exit 0', async () => {
  const repo = mkrepo('lockwait');
  const dir = join(repo, '.cache/sync');
  put(repo, 'knowledge/k.md', '# K\n');
  const head = g(repo, 'rev-parse', 'HEAD').trim();
  assert.equal(takeLock(dir, Date.now(), process.pid), true);
  const token = lockToken(dir);
  try {
    const r = await runBank(['sync'], { env: envOf(repo, { HOME: tmp('sync-home-'), BANK_LOCK_WAIT_MS: '80', BANK_LOCK_POLL_MS: '10' }), cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /bank sync: another sync is running, skipped/);
    assert.equal(g(repo, 'rev-parse', 'HEAD').trim(), head);
    assert.ok(existsSync(join(dir, 'bg.lock')));
  } finally {
    releaseLock(dir, token);
  }
});

test('bank sync: --msg file is the commit message', () => {
  const repo = mkrepo('msg');
  put(repo, 'knowledge/k.md', '# K\n');
  const mf = join(tmp(), 'm.txt');
  writeFileSync(mf, 'curate: custom msg\n\nbody line\n');
  const r = run(repo, repo, 'sync', '--msg', mf);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(g(repo, 'log', '-1', '--format=%B').trim(), 'curate: custom msg\n\nbody line');
});

test('bank sync: missing or unreadable --msg file exits 1 and commits nothing', () => {
  const repo = mkrepo('msgbad');
  put(repo, 'knowledge/k.md', '# K\n');
  const count = g(repo, 'rev-list', '--count', 'HEAD').trim();
  const dir = tmp();
  for (const args of [['--msg', join(tmp(), 'nope.txt')], ['--msg', dir], ['--msg']]) {
    const r = run(repo, repo, 'sync', ...args);
    assert.equal(r.status, 1, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, /bank sync: cannot read --msg file/);
  }
  assert.equal(g(repo, 'rev-list', '--count', 'HEAD').trim(), count);
});

test('bank sync: no remote commits locally and skips push', () => {
  const repo = mkrepo('noremote-work');
  put(repo, 'work/note.md', '# Note\n');
  const r = run(repo, repo, 'sync');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'bank sync: no remote, push skipped');
  assert.equal(g(repo, 'log', '-1', '--format=%s').trim(), `bank: noremote-work ${localDate()}`);
  assert.equal(g(repo, 'ls-tree', '-r', '--name-only', 'HEAD', '--', 'work/').trim(), 'work/note.md');
});

test('bank sync: not a repository or detached HEAD exits 1', () => {
  const plain = tmp();
  const r1 = run(plain, plain, 'sync');
  assert.equal(r1.status, 1);
  assert.equal(r1.stderr.trim(), 'bank sync: not a git repository');

  const repo = mkrepo('detached');
  g(repo, 'checkout', '-q', '--detach', 'HEAD');
  const r2 = run(repo, repo, 'sync');
  assert.equal(r2.status, 1);
  assert.equal(r2.stderr.trim(), 'bank sync: detached HEAD');
});

test('bank sync: merge in progress and unmerged paths exit 0 and skip', () => {
  const merging = mkrepo('merging');
  writeFileSync(join(merging, '.git/MERGE_HEAD'), g(merging, 'rev-parse', 'HEAD'));
  put(merging, 'knowledge/k.md', '# K\n');
  const mergeHead = g(merging, 'rev-parse', 'HEAD').trim();
  const mr = run(merging, merging, 'sync');
  assert.equal(mr.status, 0, mr.stderr);
  assert.match(mr.stderr, /merge in progress, skipped/);
  assert.equal(g(merging, 'rev-parse', 'HEAD').trim(), mergeHead);

  const repo = mkrepo('unmerged');
  put(repo, 'knowledge/n.md', 'base\n');
  g(repo, 'add', '.');
  g(repo, 'commit', '-q', '-m', 'add n');
  g(repo, 'checkout', '-q', '-b', 'side');
  put(repo, 'knowledge/n.md', 'side\n');
  g(repo, 'commit', '-q', '-am', 'side n');
  g(repo, 'checkout', '-q', '-');
  put(repo, 'knowledge/n.md', 'main\n');
  g(repo, 'commit', '-q', '-am', 'main n');
  assert.throws(() => g(repo, 'merge', 'side'), /./);
  assert.match(g(repo, 'status', '--porcelain'), /^UU knowledge\/n\.md/m);
  const head = g(repo, 'rev-parse', 'HEAD').trim();
  const r = run(repo, repo, 'sync');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /bank sync: unresolved conflict in .*knowledge\/n\.md.*skipped \(resolve by hand\)/);
  assert.equal(g(repo, 'rev-parse', 'HEAD').trim(), head);
  assert.ok(!g(repo, 'log', '-p', '--all', '--format=%s').includes('<<<<<<<'));
});

test('bank sync: fetch failure keeps the local commit and exits 0', () => {
  const repo = mkrepo('offline');
  g(repo, 'remote', 'add', 'origin', join(tmp(), 'does-not-exist.git'));
  put(repo, 'knowledge/k.md', '# K\n');
  const r = run(repo, repo, 'sync');
  assert.equal(r.status, 0);
  assert.equal(r.stderr.trim().split('\n').length, 1, r.stderr);
  assert.match(r.stderr, /^bank sync: /);
  assert.equal(g(repo, 'log', '-1', '--format=%s').trim(), `bank: offline ${localDate()}`);
  assert.equal(g(repo, 'ls-tree', '-r', '--name-only', 'HEAD', '--', 'knowledge/').trim(), 'knowledge/k.md');
});

test('bank sync: push failure keeps the local commit and exits 0 naming the reason', () => {
  const env = mkSyncRepos();
  const hook = join(env.bank, '.git/hooks/pre-push');
  writeFileSync(hook, '#!/bin/sh\necho "push rejected by hook" >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  put(env.bank, 'knowledge/k.md', '# K\n');
  const remoteBefore = g(env.remote, 'rev-parse', 'main').trim();
  const r = run(env.bank, env.bank, 'sync');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr.trim(), 'bank sync: push rejected by hook');
  assert.equal(g(env.remote, 'rev-parse', 'main').trim(), remoteBefore);
  assert.equal(g(env.bank, 'log', '-1', '--format=%s').trim(), `bank: ${basename(env.bank)} ${localDate()}`);
  assert.equal(g(env.bank, 'ls-tree', '-r', '--name-only', 'HEAD', '--', 'knowledge/').trim(), 'knowledge/k.md');
});

test('bank sync: git status cut by the buffer limit fails closed with one stderr line', async () => {
  const env = mkSyncRepos();
  const token = 'ghp_' + 'a'.repeat(36);
  putBulkFiles(env.bank, 59);
  put(env.bank, 'work/bulk/secret.md', `token ${token}\n`);
  const localBefore = g(env.bank, 'rev-parse', 'HEAD').trim();
  const remoteBefore = g(env.remote, 'rev-parse', 'main').trim();
  const r = await runBank(['sync'], { env: envOf(env.bank, { HOME: tmp('sync-home-'), BANK_SYNC_GIT_MAX_BUFFER_BYTES: '1000' }), cwd: env.bank });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stderr.trimEnd().split('\n').length, 1, r.stderr);
  assert.match(r.stderr, /^bank sync: cannot read git status: /);
  assert.doesNotMatch(r.stderr, /held back|\n\s+at /);
  assert.equal(g(env.bank, 'rev-parse', 'HEAD').trim(), localBefore);
  assert.equal(g(env.remote, 'rev-parse', 'main').trim(), remoteBefore);
  assert.ok(!g(env.remote, 'log', '-p', '--all', '--format=%s').includes(token));
});

test('bank sync: staged git show cut by the buffer limit fails closed with one stderr line', async () => {
  const env = mkSyncRepos();
  const token = 'ghp_' + 'a'.repeat(36);
  put(env.bank, 'work/big.md', `${'x'.repeat(1500)}\ntoken ${token}\n`);
  g(env.bank, 'add', 'work/big.md');
  const localBefore = g(env.bank, 'rev-parse', 'HEAD').trim();
  const remoteBefore = g(env.remote, 'rev-parse', 'main').trim();
  const r = await runBank(['sync'], { env: envOf(env.bank, { HOME: tmp('sync-home-'), BANK_SYNC_GIT_MAX_BUFFER_BYTES: '1000' }), cwd: env.bank });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stderr.trimEnd().split('\n').length, 1, r.stderr);
  assert.match(r.stderr, /^bank sync: cannot read staged work\/big\.md: /);
  assert.doesNotMatch(r.stderr, /held back|\n\s+at /);
  assert.equal(g(env.bank, 'rev-parse', 'HEAD').trim(), localBefore);
  assert.equal(g(env.remote, 'rev-parse', 'main').trim(), remoteBefore);
  assert.ok(!g(env.remote, 'log', '-p', '--all', '--format=%s').includes(token));
});

test('bank sync: a large buffer holds back the secret and pushes the other many files', async () => {
  const env = mkSyncRepos();
  const token = 'ghp_' + 'a'.repeat(36);
  putBulkFiles(env.bank, 59);
  put(env.bank, 'work/bulk/secret.md', `token ${token}\n`);
  const remoteBefore = g(env.remote, 'rev-parse', 'main').trim();
  const r = await runBank(['sync'], { env: envOf(env.bank, { HOME: tmp('sync-home-'), BANK_SYNC_GIT_MAX_BUFFER_BYTES: '100000' }), cwd: env.bank });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /bank sync: held back work\/bulk\/secret\.md \(possible secret github token\)/);
  const snaps = snapshots(env.bank);
  assert.equal(snaps.length, 1);
  assert.notEqual(g(env.remote, 'rev-parse', 'main').trim(), remoteBefore);
  assert.equal(g(env.remote, 'rev-parse', 'main').trim(), snaps[0]);
  const names = g(env.remote, 'ls-tree', '-r', '--name-only', 'main').split(/\r?\n/).filter(Boolean);
  assert.equal(names.filter(n => n.startsWith('work/bulk/')).length, 59);
  assert.equal(names.includes('work/bulk/secret.md'), false);
  assert.ok(!g(env.remote, 'log', '-p', '--all', '--format=%s').includes(token));
  assert.ok(existsSync(join(env.bank, 'work/bulk/secret.md')));
});

test('bank sync: stale .git/index.lock is removed and the file committed', () => {
  const repo = mkrepo('stalelock');
  put(repo, 'knowledge/k.md', '# K\n');
  const lock = join(repo, '.git/index.lock');
  writeFileSync(lock, '');
  const old = Date.now() / 1000 - 3600;
  utimesSync(lock, old, old);
  const r = run(repo, repo, 'sync');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^bank sync: removed stale \.git\/index\.lock$/m);
  assert.equal(existsSync(lock), false);
  assert.equal(g(repo, 'ls-tree', '-r', '--name-only', 'HEAD', '--', 'knowledge/').trim(), 'knowledge/k.md');
  assert.equal(g(repo, 'status', '--porcelain').trim(), '');
});

test('bank sync: two in-process syncBank calls wait for the lock and both complete', async t => {
  const repo = mkrepo('inprocsync');
  put(repo, 'knowledge/k.md', '# K\n');
  const syncUrl = new URL('./sync.ts', import.meta.url).href;
  const code = `
    import { syncBank } from ${JSON.stringify(syncUrl)};
    const results = await Promise.all([syncBank(), syncBank()]);
    console.log(JSON.stringify(results));
    if (results.some(r => r.unpushed === 'another sync is running')) process.exit(3);
  `;
  const child = spawnProc(process.execPath, ['--input-type=module', '-e', code], {
    cwd: repo,
    env: envOf(repo, { BANK_LOCK_WAIT_MS: '2000', BANK_LOCK_POLL_MS: '10' }),
    t,
  });
  const r = await child.done;
  assert.equal(r.code, 0, r.out + r.err);
  const lastLine = r.out.trim().split(/\r?\n/).filter(Boolean).pop();
  assert.deepEqual(JSON.parse(lastLine ?? '[]'), [{ code: 0, unpushed: '' }, { code: 0, unpushed: '' }]);
  assert.equal(existsSync(join(repo, '.cache/sync/bg.lock')), false);
  assert.equal(g(repo, 'status', '--porcelain').trim(), '');
  assert.equal(snapshots(repo).length, 1);
  g(repo, 'fsck', '--no-progress');
});

test('bank sync --bg: detached child commits and pushes', async () => {
  const env = mkSyncRepos();
  put(env.bank, 'knowledge/k.md', '# K\n');
  const r = run(env.bank, env.bank, 'sync', '--bg');
  assert.equal(r.status, 0, r.stderr);
  const pushed = await waitUntil(() => {
    try { return g(env.remote, 'ls-tree', '-r', '--name-only', 'main').split('\n').includes('knowledge/k.md'); } catch { return false; }
  });
  assert.equal(pushed, true, 'background sync did not push');
  const released = await waitUntil(() => !existsSync(join(env.bank, '.cache/sync/bg.lock')));
  assert.equal(released, true, 'background sync did not release its lock');
  assert.equal(g(env.remote, 'rev-parse', 'main').trim(), g(env.bank, 'rev-parse', 'HEAD').trim());
  assert.equal(g(env.bank, 'status', '--porcelain').trim(), '');
});
