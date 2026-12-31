import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync, mkdirSync, chmodSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { mkrepo, put, tmp, SCRIPT } from '../../testkit.ts';
import { runBank } from '../../testkit/cli.ts';
import { today } from '../../infra/time.ts';
const BASE = process.env.PATH || '/usr/bin:/bin';

const MOD = new URL('./backlog-sync.ts', import.meta.url).href;
const DAY = 'a-' + today() + '.md';

const fakeGh = () => {
  const bin = join(tmp(), 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), [
    '#!/bin/sh',
    'echo "$PWD $@" >> "$GH_LOG"',
    'if [ "$1" = pr ] && [ "$2" = view ] && [ -n "$GH_PR_VIEW" ]; then printf "%s" "$GH_PR_VIEW"; elif [ "$1" = pr ]; then printf "%s" "$GH_PR"; else printf "%s" "$GH_REPO"; fi',
    'exit "${GH_RC:-0}"',
    '',
  ].join('\n'));
  chmodSync(join(bin, 'gh'), 0o755);
  writeFileSync(join(bin, 'orca'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(bin, 'orca'), 0o755);
  return bin;
};

const SHARED_BANK = tmp('bs-bank-');
process.env.MEMORY_BANK = SHARED_BANK;
const SHARED_REPO = mkrepo('r', 'main');
const SHARED_CD = realpathSync(join(SHARED_REPO, '.git'));
const SHARED_BIN = fakeGh();
const SHARED_HOME = tmp('bs-home-');
const RUNNER = join(tmp('bs-run-'), 'sync.mjs');
writeFileSync(RUNNER, `import { syncBacklog } from ${JSON.stringify(MOD)}; console.log(JSON.stringify(syncBacklog(process.argv[2])));\n`);

const mod = await import('./backlog-sync.ts');
const { syncBacklog } = mod;
const { readActions } = await import('../../entity/action-ledger.ts');

const setup = ({ link = true, item = '# a\n\nTodo:\n', cache, isolated = false }: { link?: boolean; item?: string; cache?: Record<string, unknown>; isolated?: boolean } = {}) => {
  const bank = isolated ? tmp() : SHARED_BANK;
  if (!isolated) {
    rmSync(join(bank, 'work/p'), { recursive: true, force: true });
    rmSync(join(bank, '.cache/backlog-sync.json'), { force: true });
  }
  const log = join(tmp(), 'gh.log');
  put(bank, 'work/p/backlog/a.md', item);
  if (link) put(bank, 'work/p/backlog/a.claim', `feat-s\ncheckout: ${SHARED_CD}\nlinked: 2026-11-01T00:00:00.000Z\n`);
  if (cache) put(bank, '.cache/backlog-sync.json', JSON.stringify(cache));
  return { bank, repo: SHARED_REPO, home: SHARED_HOME, bin: SHARED_BIN, log, cd: SHARED_CD };
};
const envOf = (s: ReturnType<typeof setup>, extra: Record<string, string | undefined> = {}) => ({
  ...process.env,
  HOME: s.home,
  MEMORY_BANK: s.bank,
  PATH: `${s.bin}:${BASE}`,
  GH_LOG: s.log,
  GH_REPO: JSON.stringify({ defaultBranchRef: { name: 'main' } }),
  ...extra,
});
const sync = (s: ReturnType<typeof setup>, extra: Record<string, string | undefined> = {}) => {
  const vars: Record<string, string | undefined> = {
    PATH: `${s.bin}:${BASE}`,
    GH_LOG: s.log,
    GH_REPO: JSON.stringify({ defaultBranchRef: { name: 'main' } }),
    GH_PR: undefined,
    GH_PR_VIEW: undefined,
    GH_RC: undefined,
    ...extra,
  };
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = Object.hasOwn(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { return syncBacklog('p'); }
  finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};
const syncRaw = (s: ReturnType<typeof setup>, extra: Record<string, string | undefined> = {}) => spawnSync(process.execPath, [RUNNER, 'p'], { env: envOf(s, extra), cwd: s.repo, encoding: 'utf8' });
const cacheOf = (s: ReturnType<typeof setup>) => JSON.parse(readFileSync(join(s.bank, '.cache/backlog-sync.json'), 'utf8'));
const bdir = (s: ReturnType<typeof setup>) => join(s.bank, 'work/p/backlog');
const pr = (number: number, state: string, base = 'main', mergedAt: string | null = null) => ({ number, state, baseRefName: base, mergedAt });

test('sync: a landing PR merged after link time moves the item to done/ with the Done line and drops link and cache entry', () => {
  const s = setup({ cache: { 'p/a': { pr: 7, prState: 'OPEN', base: 'main', at: 'x', ghOk: true } } });
  const r = sync(s, { GH_PR: JSON.stringify([pr(7, 'MERGED', 'main', '2026-11-05T10:00:00Z')]) });
  assert.deepEqual(r.moved, [{ id: 'a', pr: 7, date: '2026-11-05', branch: 'feat-s', openTodos: 0 }]);
  assert.deepEqual(r.lines, ['moved a: PR 7 merged 2026-11-05, 0 open Todo lines left']);
  assert.equal(existsSync(join(bdir(s), 'a.md')), false);
  assert.equal(existsSync(join(bdir(s), 'a.claim')), false);
  const txt = readFileSync(join(bdir(s), 'done', DAY), 'utf8');
  assert.match(txt, /^status: done$/m);
  assert.ok(txt.endsWith('\nDone: PR 7 merged 2026-11-05, branch feat-s\n'), txt);
  assert.equal('p/a' in cacheOf(s), false);
});

test('sync: a merged item with open Todo lines stays in the backlog with its claim, prints not moved, and stays visible in list without idle release', async () => {
  const s = setup({ item: '# a\n\nTodo:\n- [ ] merge step\n- [ ] other\n- [x] done\n', cache: { 'p/a': { pr: 7, prState: 'OPEN', base: 'main', at: 'x', ghOk: true } } });
  const r = sync(s, { GH_PR: JSON.stringify([pr(7, 'MERGED', 'main', '2026-11-05T10:00:00Z')]) });
  assert.deepEqual(r.moved, []);
  assert.deepEqual(r.lines, ['not moved a: PR 7 merged 2026-11-05; 2 open Todo lines left']);
  assert.ok(existsSync(join(bdir(s), 'a.md')));
  assert.ok(existsSync(join(bdir(s), 'a.claim')));
  assert.equal(existsSync(join(bdir(s), 'done', DAY)), false);
  const e = cacheOf(s)['p/a'];
  assert.equal(e.pr, 7);
  assert.equal(e.prState, 'MERGED');
  assert.equal(e.openTodos, 2);
  assert.equal(e.ghOk, true);
  const listed = await runBank(['backlog', 'list', '--project', 'p'], { env: envOf(s), cwd: s.repo });
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /PR 7 merged, 2 open todos/);
  assert.doesNotMatch(listed.stdout, /idle link: a /);
});

test('sync: a parent with an open child stays open when its PR merges; a later sync after the child is done lands it', () => {
  const s = setup({ item: '# a\nIntent: parent goal\n' });
  put(s.bank, 'work/p/backlog/kid.md', '# kid\nIntent: kid done\nParent: a\n');
  const r = sync(s, { GH_PR: JSON.stringify([pr(7, 'MERGED', 'main', '2026-11-05T10:00:00Z')]) });
  assert.deepEqual(r.moved, []);
  assert.deepEqual(r.lines, ['not moved a: PR 7 merged 2026-11-05; open children: kid']);
  assert.ok(existsSync(join(bdir(s), 'a.md')));
  rmSync(join(bdir(s), 'kid.md'));
  put(s.bank, 'work/p/backlog/done/kid-2026-11-06.md', '# kid\nIntent: kid done\nParent: a\n');
  const r2 = sync(s, { GH_PR: JSON.stringify([pr(7, 'MERGED', 'main', '2026-11-05T10:00:00Z')]) });
  assert.equal(r2.moved.length, 1);
  assert.equal(existsSync(join(bdir(s), 'a.md')), false);
});

test('sync: sets status done, clears waits-on, and preserves Notes and Comments', () => {
  const s = setup({ item: '---\ncreated: 2026-11-01\nkind: feat\nstatus: review\nassignee: antigravity\nwaits-on: old-wait\n---\n# a\nIntent: ship\n## Notes\nhandoff\n## Comments\n- 2026-11-01 10:00 antigravity: PR opened\n' });
  const r = sync(s, { GH_PR: JSON.stringify([pr(7, 'MERGED', 'main', '2026-11-05T10:00:00Z')]) });
  assert.equal(r.moved.length, 1);
  const txt = readFileSync(join(bdir(s), 'done', DAY), 'utf8');
  assert.match(txt, /^status: done$/m);
  assert.doesNotMatch(txt, /^waits-on:/m);
  assert.match(txt, /## Notes\nhandoff\n## Comments\n- 2026-11-01 10:00 antigravity: PR opened\n\nDone: PR 7 merged 2026-11-05, branch feat-s\n$/);
});

test('sync: a merged PR from before the link time does not close the item; entry records MERGED', () => {
  const s = setup();
  const r = sync(s, { GH_PR: JSON.stringify([pr(7, 'MERGED', 'main', '2026-10-01T00:00:00Z')]) });
  assert.deepEqual(r.moved, []);
  assert.ok(existsSync(join(bdir(s), 'a.md')));
  const e = cacheOf(s)['p/a'];
  assert.equal(e.prState, 'MERGED'); assert.equal(e.pr, 7); assert.equal(e.ghOk, true);
});

test('sync: an unparsable or empty linked time never lands the item', () => {
  const s = setup();
  put(s.bank, 'work/p/backlog/a.claim', `feat-s\ncheckout: ${s.cd}\nlinked: garbage\n`);
  const r = sync(s, { GH_PR: JSON.stringify([pr(7, 'MERGED', 'main', '2026-11-05T10:00:00Z')]) });
  assert.deepEqual(r.moved, []);
  assert.ok(existsSync(join(bdir(s), 'a.md')));
  const s2 = setup();
  put(s2.bank, 'work/p/backlog/a.claim', `feat-s\ncheckout: ${s2.cd}\n`);
  assert.deepEqual(sync(s2, { GH_PR: JSON.stringify([pr(7, 'MERGED', 'main', '2026-11-05T10:00:00Z')]) }).moved, []);
});

test('sync: an open landing PR keeps the item and caches OPEN with the PR number, even beside an older merged one', () => {
  const s = setup();
  const r = sync(s, { GH_PR: JSON.stringify([pr(7, 'MERGED', 'main', '2026-11-05T10:00:00Z'), pr(9, 'OPEN')]) });
  assert.deepEqual(r.moved, []);
  assert.ok(existsSync(join(bdir(s), 'a.md')));
  const e = cacheOf(s)['p/a'];
  assert.equal(e.pr, 9); assert.equal(e.prState, 'OPEN'); assert.equal(e.base, 'main'); assert.equal(e.ghOk, true);
});

test('sync: a PR into a non-default base does not land; entry has pr null and that base', () => {
  const s = setup();
  const r = sync(s, { GH_PR: JSON.stringify([pr(7, 'MERGED', 'develop', '2026-11-05T10:00:00Z')]) });
  assert.deepEqual(r.moved, []);
  const e = cacheOf(s)['p/a'];
  assert.equal(e.pr, null); assert.equal(e.prState, null); assert.equal(e.base, 'develop');
});

test('sync: gh failure moves nothing, keeps the old entry and sets ghOk false', () => {
  const T0 = '2026-11-02T00:00:00.000Z';
  const s = setup({ cache: { 'p/a': { pr: 7, prState: 'OPEN', base: 'main', at: T0, ghOk: true } } });
  const r = sync(s, { GH_RC: '1' });
  assert.deepEqual(r.moved, []);
  assert.ok(existsSync(join(bdir(s), 'a.md')));
  const e = cacheOf(s)['p/a'];
  assert.equal(e.pr, 7); assert.equal(e.prState, 'OPEN'); assert.equal(e.at, T0); assert.equal(e.ghOk, false);
});

test('sync: gh failure with no prior entry writes a ghOk:false entry', () => {
  const s = setup();
  sync(s, { GH_RC: '1' });
  const e = cacheOf(s)['p/a'];
  assert.equal(e.pr, null); assert.equal(e.prState, null); assert.equal(e.base, null); assert.equal(e.ghOk, false);
  assert.ok(Math.abs(Date.now() - Date.parse(e.at)) < 120000, e.at);
});

test('sync: released item (no link) loses its stale OPEN cache entry and lists open', async () => {
  const s = setup({ link: false, cache: { 'p/a': { pr: 7, prState: 'OPEN', base: 'main', at: new Date().toISOString(), ghOk: true } } });
  sync(s);
  assert.equal('p/a' in cacheOf(s), false);
  const r = await runBank(['backlog', 'list', '--project', 'p'], { env: envOf(s), cwd: s.repo });
  assert.match(r.stdout, /^- a$/m);
  assert.doesNotMatch(r.stdout, /in review/);
});

test('sync: legacy one-line link and missing checkout dir make no gh call', () => {
  const s = setup({ link: false });
  put(s.bank, 'work/p/backlog/old.md', '# old\n');
  put(s.bank, 'work/p/backlog/old.claim', 'feat-old\n');
  put(s.bank, 'work/p/backlog/x.md', '# x\n');
  put(s.bank, 'work/p/backlog/x.claim', 'feat-x\ncheckout: /nonexistent\nlinked: 2026-11-01T00:00:00.000Z\n');
  const r = sync(s, { GH_PR: '[]' });
  assert.deepEqual(r.moved, []);
  assert.ok(!existsSync(s.log) || readFileSync(s.log, 'utf8') === '');
  const c = existsSync(join(s.bank, '.cache/backlog-sync.json')) ? cacheOf(s) : {};
  assert.equal('p/old' in c, false); assert.equal('p/x' in c, false);
});

test('sync: existing done/<id>-<today>.md survives; no second Done line', () => {
  const s = setup();
  put(s.bank, 'work/p/backlog/done/' + DAY, 'MARKER\n');
  sync(s, { GH_PR: JSON.stringify([pr(7, 'MERGED', 'main', '2026-11-05T10:00:00Z')]) });
  const txt = readFileSync(join(bdir(s), 'done', DAY), 'utf8');
  assert.equal(txt, 'MARKER\n');
  assert.ok(!/^Done:/m.test(txt));
});

test('sync: a refused close (done file exists) prints a not-moved line and keeps the cache entry', () => {
  const s = setup({ cache: { 'p/a': { pr: 7, prState: 'OPEN', base: 'main', at: 'x', ghOk: true } } });
  put(s.bank, 'work/p/backlog/done/' + DAY, 'MARKER\n');
  const r = sync(s, { GH_PR: JSON.stringify([pr(7, 'MERGED', 'main', '2026-11-05T10:00:00Z')]) });
  assert.deepEqual(r.moved, []);
  assert.deepEqual(r.lines, ['not moved a: PR 7 merged 2026-11-05; close refused: exists']);
  assert.ok('p/a' in cacheOf(s));
});

test('sync: one failing item does not stop the others', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const s = setup();
  put(s.bank, 'work/p/backlog/b.md', '# b\n');
  put(s.bank, 'work/p/backlog/b.claim', `feat-t\ncheckout: ${s.cd}\nlinked: 2026-11-01T00:00:00.000Z\n`);
  const done = join(bdir(s), 'done');
  mkdirSync(done);
  chmodSync(done, 0o555);
  const origErr = console.error;
  console.error = () => {};
  try {
    const r = sync(s, { GH_PR: JSON.stringify([pr(7, 'MERGED', 'main', '2026-11-05T10:00:00Z')]) });
    assert.deepEqual(r.moved, []);
    assert.ok(existsSync(join(bdir(s), 'a.md')) && existsSync(join(bdir(s), 'b.md')));
  } finally {
    console.error = origErr;
    chmodSync(done, 0o755);
  }
});

const MERGED = JSON.stringify([pr(7, 'MERGED', 'main', '2026-11-05T10:00:00Z')]);

test('sync: a failing item is reported on stderr with its id; exit stays 0', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const s = setup({ isolated: true });
  const done = join(bdir(s), 'done');
  mkdirSync(done);
  chmodSync(done, 0o555);
  try {
    const r = syncRaw(s, { GH_PR: MERGED });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /^bank: backlog sync: a: /m);
    assert.deepEqual(JSON.parse(r.stdout).moved, []);
  } finally { chmodSync(done, 0o755); }
});

test('sync: an unwritable cache is reported as "cache:" on stderr while moved lines still print', () => {
  const s = setup({ isolated: true });
  put(s.bank, '.cache', 'not a dir\n');
  const r = syncRaw(s, { GH_PR: MERGED });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^bank: backlog sync: cache: /m);
  assert.deepEqual(JSON.parse(r.stdout).lines, ['moved a: PR 7 merged 2026-11-05, 0 open Todo lines left']);
});

test('sync: a merged kind fix item without Cause: adds a warn line; a kind fix item with both stays quiet', () => {
  const fix = '---\nkind: fix\n---\n# a\nTodo:\n';
  const r = sync(setup({ item: fix }), { GH_PR: JSON.stringify([pr(7, 'MERGED', 'main', '2026-11-05T10:00:00Z')]) });
  assert.deepEqual(r.lines, ['moved a: PR 7 merged 2026-11-05, 0 open Todo lines left', 'warn: a is kind fix and closes without Cause: and catchable: yes|no']);
  const ok = sync(setup({ item: fix.replace('Todo:', 'Cause: PR 3\ncatchable: yes\nTodo:') }), { GH_PR: JSON.stringify([pr(7, 'MERGED', 'main', '2026-11-05T10:00:00Z')]) });
  assert.deepEqual(ok.lines, ['moved a: PR 7 merged 2026-11-05, 0 open Todo lines left']);
});

test('sync: concurrent comment while gh runs is preserved in done/ and never leaves a torn item', () => {
  const s = setup({ isolated: true, item: '---\ncreated: 2026-11-01\nkind: feat\nstatus: review\nassignee: antigravity\n---\n# a\nIntent: ship\nTodo:\n## Notes\nhandoff\n' });
  const bin = join(tmp(), 'bin');
  mkdirSync(bin);
  const ready = join(tmp(), 'gh.ready'), done = join(tmp(), 'c.done');
  writeFileSync(join(bin, 'gh'), [
    '#!/bin/sh',
    'if [ "$1" = pr ]; then',
    `  : > '${ready}'`,
    `  i=0; while [ ! -f '${done}' ] && [ $i -lt 200 ]; do sleep 0.01; i=$((i+1)); done`,
    '  printf "%s" "$GH_PR"',
    'else',
    '  printf "%s" "$GH_REPO"',
    'fi',
    '',
  ].join('\n'));
  chmodSync(join(bin, 'gh'), 0o755);
  const env = envOf({ ...s, bin }, { GH_PR: MERGED });
  const outs = tmp();
  const sh = [
    `(node '${RUNNER}' p >'${outs}/sync.out' 2>'${outs}/sync.err'; echo $? >'${outs}/sync.rc') &`,
    `(i=0; while [ ! -f '${ready}' ] && [ $i -lt 200 ]; do sleep 0.01; i=$((i+1)); done; node '${SCRIPT}' backlog comment a "late review note" --project p >'${outs}/c.out' 2>&1; echo $? >'${outs}/c.rc'; : > '${done}') &`,
    'wait',
  ].join(' ');
  spawnSync('sh', ['-c', sh], { env, encoding: 'utf8' });
  assert.equal(Number(readFileSync(join(outs, 'sync.rc'), 'utf8')), 0, readFileSync(join(outs, 'sync.err'), 'utf8'));
  const doneTxt = readFileSync(join(bdir(s), 'done', DAY), 'utf8');
  assert.match(doneTxt, /^status: done$/m);
  assert.match(doneTxt, /^Done: PR 7 merged 2026-11-05, branch feat-s$/m);
  assert.equal(existsSync(join(bdir(s), 'a.md')), false);
  if (Number(readFileSync(join(outs, 'c.rc'), 'utf8')) === 0) {
    assert.match(doneTxt, /user: late review note/);
  }
});

test('sync: moves a todo item to ready and clears waits-on once its waits-on item is done', () => {
  const s = setup({ link: false, item: '---\ncreated: 2026-11-21\nkind: feat\nstatus: todo\nwaits-on: blocker\n---\n# a\nIntent: ship a\nTodo:\n' });
  put(s.bank, 'work/p/backlog/done/blocker-2026-11-22.md', '---\nstatus: done\n---\n# Blocker\n');
  put(s.bank, 'work/p/backlog/cond.md', '---\ncreated: 2026-11-21\nkind: feat\nstatus: todo\nwaits-on: CI is green\n---\n# Cond\nIntent: ship cond\n');
  put(s.bank, 'work/p/backlog/run.md', '---\ncreated: 2026-11-21\nkind: feat\nstatus: running\nassignee: claude\nwaits-on: blocker\n---\n# Run\nIntent: keep running\n');
  const r = sync(s, { GH_PR: '[]' });
  assert.deepEqual(r.lines, ['a: todo -> ready (blocker done)']);
  const aTxt = readFileSync(join(bdir(s), 'a.md'), 'utf8');
  assert.match(aTxt, /^status: ready$/m);
  assert.doesNotMatch(aTxt, /^waits-on:/m);
  assert.match(readFileSync(join(bdir(s), 'cond.md'), 'utf8'), /^status: todo\nwaits-on: CI is green$/m);
  assert.match(readFileSync(join(bdir(s), 'run.md'), 'utf8'), /^status: running$/m);
});

test('sync: promotes a todo item in the same sync run that lands its waits-on item', () => {
  const s = setup({ item: '---\ncreated: 2026-11-21\nkind: feat\nstatus: running\nassignee: antigravity\n---\n# a\nIntent: finish a\nTodo:\n' });
  put(s.bank, 'work/p/backlog/00-waiter.md', '---\ncreated: 2026-11-21\nkind: feat\nstatus: todo\nwaits-on: a\n---\n# Waiter\nIntent: ship after a\nTodo:\n');
  const r = sync(s, { GH_PR: MERGED });
  assert.equal(r.moved.length, 1);
  assert.deepEqual(r.lines, [
    'moved a: PR 7 merged 2026-11-05, 0 open Todo lines left',
    '00-waiter: todo -> ready (a done)',
  ]);
  const wTxt = readFileSync(join(bdir(s), '00-waiter.md'), 'utf8');
  assert.match(wTxt, /^status: ready$/m);
  assert.doesNotMatch(wTxt, /^waits-on:/m);
});

test('sync: cache write failure logs to stderr, exits 0, and preserves old cache for next read', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const old = { 'p/a': { pr: 7, prState: 'OPEN', base: 'main', at: '2026-11-01T00:00:00Z', ghOk: true } };
  const s = setup({ isolated: true, cache: old });
  const cacheDir = join(s.bank, '.cache');
  chmodSync(cacheDir, 0o555);
  try {
    const r = syncRaw(s, { GH_PR: JSON.stringify([pr(9, 'OPEN')]) });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /^bank: backlog sync: cache: /m);
    assert.deepEqual(cacheOf(s), old);
    const r2 = syncRaw(s, { GH_RC: '1' });
    assert.equal(r2.status, 0);
    assert.equal(cacheOf(s)['p/a'].pr, 7);
  } finally { chmodSync(cacheDir, 0o755); }
});

test('sync: writes one merge ledger line on merged PR and none when no merge', () => {
  const s1 = setup();
  sync(s1, { GH_PR: JSON.stringify([pr(9, 'OPEN')]) });
  assert.deepEqual(readActions({ project: 'p', bank: s1.bank }), []);

  const s2 = setup();
  const r = sync(s2, { GH_PR: JSON.stringify([pr(7, 'MERGED', 'main', '2026-11-05T10:00:00Z')]) });
  assert.equal(r.moved.length, 1);
  const merges = readActions({ project: 'p', bank: s2.bank }).filter(e => e.action === 'merge');
  assert.equal(merges.length, 1);
  assert.equal(merges[0].item, 'a');
  assert.equal(merges[0].branch, 'feat-s');
  assert.equal(merges[0].detail, 'PR 7 merged 2026-11-05');
});

test('sync: writes ci status on OPEN PR cache entry and omits ci when prCi fails', () => {
  const s = setup();
  const viewGreen = JSON.stringify({
    headRefOid: 'deadbeef',
    commits: [{ committedDate: '2026-12-07T10:00:00Z' }],
    statusCheckRollup: [{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-12-07T10:03:00Z' }],
  });
  sync(s, { GH_PR: JSON.stringify([pr(9, 'OPEN')]), GH_PR_VIEW: viewGreen });
  const e = cacheOf(s)['p/a'];
  assert.equal(e.pr, 9);
  assert.equal(e.prState, 'OPEN');
  assert.equal(e.ghOk, true);
  assert.equal(e.ci.state, 'green');
  assert.equal(e.ci.pushAt, '2026-12-07T10:00:00Z');
  assert.equal(e.ci.greenAt, '2026-12-07T10:03:00Z');
  assert.equal(typeof e.ci.at, 'string');

  const s2 = setup();
  sync(s2, { GH_PR: JSON.stringify([pr(9, 'OPEN')]), GH_PR_VIEW: 'not-json' });
  const e2 = cacheOf(s2)['p/a'];
  assert.equal(e2.pr, 9);
  assert.equal(e2.prState, 'OPEN');
  assert.equal(e2.ghOk, true);
  assert.equal('ci' in e2, false);
});

test('sync: records the merge date in the local time zone in the Done line, ledger detail and sync line', () => {
  const s = setup({ isolated: true, cache: { 'p/a': { pr: 7, prState: 'OPEN', base: 'main', at: 'x', ghOk: true } } });
  const r = syncRaw(s, { TZ: 'Pacific/Kiritimati', GH_PR: JSON.stringify([pr(7, 'MERGED', 'main', '2026-11-05T23:30:00Z')]) });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).lines, ['moved a: PR 7 merged 2026-11-06, 0 open Todo lines left']);
  const doneDir = join(bdir(s), 'done');
  const files = readdirSync(doneDir);
  assert.equal(files.length, 1);
  const txt = readFileSync(join(doneDir, files[0]), 'utf8');
  assert.ok(txt.endsWith('\nDone: PR 7 merged 2026-11-06, branch feat-s\n'), txt);
  const merges = readActions({ project: 'p', bank: s.bank }).filter(e => e.action === 'merge');
  assert.equal(merges.length, 1);
  assert.equal(merges[0].detail, 'PR 7 merged 2026-11-06');
});

test('sync: gh failure marks the cache entry and backlog list shows the gh as of flag', async () => {
  const s = setup();
  sync(s, { GH_RC: '1' });
  const r = await runBank(['backlog', 'list', '--project', 'p'], { env: envOf(s), cwd: s.repo });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^- a .*\[gh as of \d+[mhd]\]/m);
});

test('sync: promotes a todo item whose stored waits-on is a key once that item is done', () => {
  const s = setup({ link: false, item: '---\nkey: PP-1\ncreated: 2026-11-21\nkind: feat\nstatus: todo\nwaits-on: PP-2\n---\n# a\nIntent: ship a\nTodo:\n' });
  put(s.bank, 'work/p/backlog/done/blocker-item-2026-11-22.md', '---\nkey: PP-2\nstatus: done\n---\n# Blocker\n');
  const r = sync(s, { GH_PR: '[]' });
  assert.deepEqual(r.lines, ['a: todo -> ready (PP-2 done)']);
  const aTxt = readFileSync(join(bdir(s), 'a.md'), 'utf8');
  assert.match(aTxt, /^status: ready$/m);
  assert.doesNotMatch(aTxt, /^waits-on:/m);
});
